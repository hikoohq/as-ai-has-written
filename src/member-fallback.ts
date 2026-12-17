import { failedPrecondition, isVortexError, notFound, type CoreIdentityRef } from '@hikoo-core/ai-law-contracts';
import { readCatalog } from '@hikoo-core/ai-scroll-spec';
import type { KeyedSerialQueue } from '@hikoo-core/ai-tide-core';
import type { DeliveryQueue } from './delivery.js';
import { AutoRestoreCooldown, defaultFallbackConfig, fallbackSetupRequired, fallbackSwitchNotice, memberFallbackStatus, unavailableFallbackBindings } from './fallback.js';
import { isColdSession } from './members.js';
import { bucketedTargetsFromAdapters, quotaBucketLabel, type GatewayQuota } from './quota.js';
import { memberDisplayName, memberRef, resolveMemberIdentityName } from './rules.js';
import { isActiveGroup, type Project, type ProjectGroup, type ProjectGroupMember } from './store.js';

type Target = { workspaceId: string; memberId: string; identityId?: string };
export type FallbackTrigger = 'start' | 'queued';
export type ValidateColdStart = (project: Project) => void | Promise<void>;
export type FallbackStartGuards = { validateColdStart?: ValidateColdStart; validateWake?: ValidateColdStart };
type Change = { kind: 'switch' | 'stop' | 'notice'; member: ProjectGroupMember; message: string;
  startIfStopped?: boolean; pausedRestore?: boolean; autoRestore?: boolean; switchedToBackup?: boolean };
const fallbackMemberInactive = (memberId: string) =>
  failedPrecondition('请先启用成员并恢复项目组。', { code: 'FALLBACK_MEMBER_INACTIVE', memberId });

export class MemberFallback {
  private scanning?: Promise<void>;
  private scanAgain = false;
  private closed = false;
  private readonly cooldown: AutoRestoreCooldown;

  constructor(private readonly delivery: DeliveryQueue, private readonly quota: GatewayQuota, private readonly queue: KeyedSerialQueue, cooldownMs?: number) {
    this.cooldown = new AutoRestoreCooldown(cooldownMs);
  }

  close() { this.closed = true; this.cooldown.close(); }

  private log(error: unknown, workspaceId?: string) {
    this.delivery.logger.error('Could not update a project member identity fallback.', { workspaceId, message: String(error) });
  }

  quotaChanged() {
    this.scanAgain = true;
    if (this.scanning || this.closed) return;
    this.scanning = this.scanWorkspaces().catch(error => this.log(error)).finally(() => {
      this.scanning = undefined;
      if (this.scanAgain && !this.closed) this.quotaChanged();
    });
  }

  private async scanWorkspaces() {
    const { store } = this.delivery;
    while (this.scanAgain && !this.closed) {
      this.scanAgain = false;
      const { resources } = await readCatalog(store.home, ['workspace']);
      for (const { id } of resources) {
        if (this.closed) return;
        await this.reconcile(id);
      }
    }
  }

  private async context() {
    const { store, members } = this.delivery;
    const [catalog, adapters, unavailable] = await Promise.all([
      readCatalog(store.home), members.adapters(), unavailableFallbackBindings(store.host),
    ]);
    return { catalog, adapterTargets: new Set(adapters.map(adapter => adapter.targetId)), unavailable,
      bucketedTargets: bucketedTargetsFromAdapters(adapters) };
  }

  reconcile(workspaceId: string, memberId?: string, trigger?: FallbackTrigger, guards: FallbackStartGuards = {}) {
    return this.queue.run('group-settings:' + workspaceId, async () => {
      const { store } = this.delivery;
      if (this.closed || store.isDeleting(workspaceId)) return;
      const project = await store.workspaceGroup(workspaceId);
      if (!project || !isActiveGroup(project)) return;
      const targets = project.group.members.filter(member => !member.disabled && (!memberId || member.id === memberId)
        && (member.fallbackIdentities?.length || member.fallbackOrigin));
      if (!targets.length) return;
      const context = await this.context();
      let stopped = false;
      for (const member of targets) {
        if (this.closed) return;
        const result = await this.change({ workspaceId, memberId: member.id }, 'auto', context, { trigger, ...guards }).catch(error => {
          if (guards.validateColdStart || guards.validateWake) throw error;
          if (!isVortexError(error) || error.code !== 'BUSY') this.log(error, workspaceId);
        });
        if (trigger === 'start' && result?.kind === 'unconfigured') throw fallbackSetupRequired({ memberId: member.id });
        if (result?.kind === 'stop') stopped = true;
      }
      return stopped;
    }).catch(error => {
      if (guards.validateColdStart || guards.validateWake || (isVortexError(error) && error.details?.code === 'HARNESS_UNCONFIGURED')) throw error;
      this.log(error, workspaceId);
    });
  }

  act(input: Target, action: 'apply' | 'restore', authorize?: (group: ProjectGroup) => void | Promise<void>) {
    return this.queue.run('group-settings:' + input.workspaceId, async () => {
      const result = await this.change(input, action, await this.context(), { authorize });
      return result && { memberId: input.memberId, member: result.member };
    });
  }

  private async change({ workspaceId, memberId, identityId }: Target, action: 'apply' | 'restore' | 'auto',
    { catalog, adapterTargets, unavailable, bucketedTargets }: Awaited<ReturnType<MemberFallback['context']>>,
    { authorize, trigger, validateColdStart, validateWake }: FallbackStartGuards & {
      authorize?: (group: ProjectGroup) => void | Promise<void>; trigger?: FallbackTrigger }) {
    const { store, members } = this.delivery;
    const key = members.key(workspaceId, memberId);
    const retry = () => { void this.reconcile(workspaceId, memberId); };
    let change: Change | undefined;
    let previous: ProjectGroupMember | undefined;
    let alreadyStopped = false;
    let unconfigured = false;
    let sessionId: string | undefined;
    const saved = await store.updateGroup(workspaceId, group => ({
      ...group, members: group.members.map(member => member.id === memberId ? change!.member : member),
    }), undefined, {
      fallbackTransitionMemberId: memberId,
      when: async project => {
        const { group } = project;
        await authorize?.(group);
        const member = group.members.find(row => row.id === memberId);
        if (!member) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
        const pausedRestore = action === 'restore' && group.lifecycle === 'paused' && !project.workspaceArchived;
        if (member.disabled || (!isActiveGroup(project) && !pausedRestore)) {
          if (action === 'auto') return false;
          throw fallbackMemberInactive(memberId);
        }
        const [state] = await members.liveStatuses(project, [member]);
        const session = state.session ?? (members.isChanging(workspaceId, memberId)
          ? await members.find(workspaceId, memberId, undefined, project.root) : undefined);
        if (validateColdStart && !isColdSession(session)) return false;
        await validateColdStart?.(project);
        if (validateWake !== validateColdStart) await validateWake?.(project);
        previous = member;
        sessionId = session?.id;
        const status = await memberFallbackStatus(group, member, catalog, adapterTargets, unavailable, this.quota, session, bucketedTargets);
        const name = memberDisplayName(member, resolveMemberIdentityName(member, catalog.resources));
        if (action === 'restore') {
          if (!status?.origin || !status.originRecovered)
            throw failedPrecondition('原身份尚未恢复可用。', { code: 'FALLBACK_ORIGIN_UNAVAILABLE', memberId });
          change = { kind: 'switch', member: withBinding(member, status.origin),
            startIfStopped: !pausedRestore && member.fallbackRun?.stopped, pausedRestore, message: `${name} 已切回原身份 ${status.originLabel}。` };
          return true;
        }
        const mode = group.fallback?.mode ?? defaultFallbackConfig.mode;
        if (action === 'auto' && mode === 'auto' && status?.origin && status.originAutoRestoreReady &&
            (state.status.state === 'idle' || state.status.state === 'stopped') &&
            !members.isChanging(workspaceId, memberId) && !members.isStarting(workspaceId, memberId) &&
            !members.isInTui(workspaceId, memberId) && !members.hasDirectTurn(workspaceId, memberId) &&
            !this.delivery.sending.has(key) && !this.delivery.steering.has(key) && !this.delivery.isRotating(workspaceId, memberId) &&
            this.cooldown.ready(key, member.fallbackRun?.switchedAt, retry)) {
          const wakeRequested = trigger === 'start' && validateWake !== undefined;
          change = { kind: 'switch', autoRestore: true, member: withBinding(member, status.origin),
            startIfStopped: wakeRequested || member.fallbackRun?.stopped,
            message: `${name} 的原身份 ${status.originLabel} 额度已恢复健康，已自动切回原身份。` };
          return true;
        }
        const decision = status?.decision;
        const bucket = status?.currentBucket;
        if (action === 'apply' && (decision?.decision !== 'fallback' || (identityId && identityId !== decision.recommendedFallback))) {
          throw failedPrecondition('额度或备选身份状态已变化，请刷新后重试。', { code: 'FALLBACK_RECOMMENDATION_CHANGED', memberId });
        }
        const startStopped = trigger === 'start' || (trigger === 'queued' && member.fallbackRun?.stopped === true);
        const auto = decision?.mode === 'auto' && Boolean(member.fallbackIdentities?.length || member.fallbackOrigin) &&
          (sessionId || state.status.state === 'error' || startStopped);
        if (decision?.decision === 'none_available' && decision.primaryUnavailable) {
          unconfigured = true;
        } else if (decision?.decision === 'fallback' && (action === 'apply' || auto ||
          (decision.reason === 'primary_unavailable' && (sessionId || state.status.state === 'error' || trigger)))) {
          const { recommendedFallback: identity } = decision;
          const origin = member.fallbackOrigin ?? memberRef(member);
          change = { kind: 'switch', switchedToBackup: true, startIfStopped: true, member: {
            ...withBinding(member, { identity }), fallbackOrigin: origin,
            fallbackRun: { tried: [...(member.fallbackRun?.tried ?? []), identity], switchedAt: member.fallbackRun?.switchedAt,
              ...(member.fallbackRun?.recoveryNotified && { recoveryNotified: true }) },
          }, message: fallbackSwitchNotice(name, status?.recommendedLabel ?? identity, decision, bucket) };
        } else if (decision?.decision === 'none_available' && auto) {
          if (member.fallbackRun?.stopped && !sessionId) { alreadyStopped = true; return false; }
          const quota = bucket ? `${quotaBucketLabel(bucket)} 模型额度` : '额度';
          change = { kind: 'stop', member: { ...member, fallbackRun: { ...member.fallbackRun, tried: [], stopped: true } },
            message: `${name} ${quota}耗尽，暂无可用备选身份，已暂停运行。待额度恢复后可继续处理排队消息。` };
        } else if (startStopped && member.fallbackRun?.stopped && !decision && group.fallback?.mode === 'auto') {
          change = { kind: 'switch', startIfStopped: true, member: {
            ...member, fallbackRun: { ...member.fallbackRun, stopped: undefined },
          }, message: `${name} 当前身份额度已恢复，继续处理排队消息。` };
        } else if (mode === 'prompt' && status?.originRecovered && !member.fallbackRun?.recoveryNotified) {
          change = { kind: 'notice', member: { ...member, fallbackRun: { tried: [], ...member.fallbackRun, recoveryNotified: true } },
            message: `${name} 的原身份 ${status.originLabel} 已恢复，可切回原身份。` };
        }
        return Boolean(change);
      },
      stageBindings: async (project, group) => {
        if (change!.kind === 'notice') return () => undefined;
        await (validateWake ?? validateColdStart)?.(project);
        const { rollback } = await members.stageBindingChanges(project, group, catalog, { memberId, sessionId, requireIdle: change!.autoRestore });
        return rollback;
      },
    });
    if (!change) {
      if (unconfigured) return { kind: 'unconfigured' as const };
      return alreadyStopped ? { kind: 'stop' as const } : undefined;
    }
    let savedMember = saved.group.members.find(row => row.id === memberId);
    if (change.kind === 'switch') {
      const original = previous!;
      const rollbackBeforeClose = change.autoRestore || validateWake ? async () => {
        await this.updateBinding(workspaceId, memberId, row => ({ ...row, identity: original.identity, harness: original.harness,
          fallbackOrigin: original.fallbackOrigin, fallbackRun: original.fallbackRun }));
      } : undefined;
      try {
        await members.rebind(workspaceId, memberId, {
          startIfStopped: change.startIfStopped,
          deferOpen: change.pausedRestore || Boolean(validateColdStart),
          validateWake,
          rollbackBeforeClose,
          beforeExecute: action === 'auto' ? undefined : latest => {
            if (!isActiveGroup(latest) && (action !== 'restore' || latest.workspaceArchived || latest.group.lifecycle !== 'paused'))
              throw fallbackMemberInactive(memberId);
          },
        });
      } catch (error) {
        if (change.autoRestore && !this.closed) this.cooldown.failed(key, retry);
        throw error;
      }
      if (change.switchedToBackup) {
        savedMember = await this.updateBinding(workspaceId, memberId, row => ({
          ...row, fallbackRun: { ...row.fallbackRun!, switchedAt: new Date().toISOString() },
        }));
      } else this.cooldown.clear(key);
      if (!validateColdStart && !change.pausedRestore) {
        const latest = await store.workspaceGroup(workspaceId);
        if (latest && isActiveGroup(latest)) this.delivery.kick(workspaceId, memberId);
      }
    } else if (change.kind === 'stop') {
      await this.delivery.stop({ workspaceId, memberId }, { quotaFallback: true });
    }
    if (!this.closed && !store.isDeleting(workspaceId)) {
      await store.queue.run(workspaceId, async () => {
        const project = await store.workspaceGroup(workspaceId);
        if (project) await store.appendSystemNotice(project, change!.message);
      });
    }
    return { kind: change.kind, member: savedMember };
  }

  private async updateBinding(workspaceId: string, memberId: string, update: (member: ProjectGroupMember) => ProjectGroupMember) {
    const { group } = await this.delivery.store.updateGroup(workspaceId, current => ({
      ...current, members: current.members.map(member => member.id === memberId ? update(member) : member),
    }), undefined, { fallbackTransitionMemberId: memberId });
    return group.members.find(row => row.id === memberId);
  }
}

function withBinding(member: ProjectGroupMember, ref: CoreIdentityRef): ProjectGroupMember {
  return { ...member, identity: ref.identity, harness: ref.harness, fallbackOrigin: undefined, fallbackRun: undefined };
}
