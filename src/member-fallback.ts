import { isDeepStrictEqual } from 'node:util';
import { busy, failedPrecondition, isVortexError, notFound, type CoreIdentityRef } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readWorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import type { KeyedSerialQueue } from '@hikoo-core/ai-tide-core';
import type { DeliveryQueue } from './delivery.js';
import { AutoRestoreCooldown, bindingConfigFingerprint, defaultFallbackConfig, fallbackSetupRequired, fallbackSwitchNotice, memberFallbackStatus,
  resolveChainUsability, resolveFallbackRef, resolveManualFallbackTarget, runtimeFallbackPaused, runtimeTurnInterrupted, RuntimeFailures, unavailableFallbackBindings,
  type RuntimeFallbackFault, type RuntimeFallbackOutcome, type RuntimeTurnObservation } from './fallback.js';
import { isColdSession } from './members.js';
import { bucketedTargetsFromAdapters, quotaBucketLabel, scopedExhausted, type GatewayQuota } from './quota.js';
import { memberDisplayName, memberRef, memberTools, resolveMemberIdentityName } from './rules.js';
import { isActiveGroup, type Project, type ProjectGroup, type ProjectGroupMember } from './store.js';

type Target = { workspaceId: string; memberId: string; identityId?: string };
export type FallbackTrigger = 'start' | 'queued';
export type ValidateColdStart = (project: Project) => void | Promise<void>;
export type FallbackStartGuards = {
  validateColdStart?: ValidateColdStart; validateWake?: ValidateColdStart; allowRuntimeUnlock?: boolean;
  openRestoredOrigin?: (commit: () => Promise<void>) => Promise<void>;
};
type Change = { kind: 'switch' | 'stop' | 'notice'; member: ProjectGroupMember; message: string;
  startIfStopped?: boolean; pausedRestore?: boolean; autoRestore?: boolean; switchedToBackup?: boolean;
  openRestoredOrigin?: FallbackStartGuards['openRestoredOrigin'] };
type RuntimeChange = { sessionId: string; fault: RuntimeFallbackFault; requeue?: () => Promise<void> };
const fallbackMemberInactive = (memberId: string) =>
  failedPrecondition('请先启用成员并恢复项目组。', { code: 'FALLBACK_MEMBER_INACTIVE', memberId });

function isMissingWorkspaceError(error: unknown) {
  return isVortexError(error) && error.details?.code === 'WORKSPACE_NOT_FOUND';
}

class OriginRestoreFailed extends Error {
  constructor(cause: unknown) { super('Could not open the paused member on its original identity.', { cause }); }
}

export class MemberFallback {
  private scanning?: Promise<void>;
  private scanAgain = false;
  private closed = false;
  private readonly cooldown: AutoRestoreCooldown;
  private readonly runtime = new RuntimeFailures();

  constructor(private readonly delivery: DeliveryQueue, private readonly quota: GatewayQuota, private readonly queue: KeyedSerialQueue, cooldownMs?: number) {
    this.cooldown = new AutoRestoreCooldown(cooldownMs);
  }

  close() { this.closed = true; this.cooldown.close(); }

  resetRuntime(workspaceId: string, memberId: string) {
    this.runtime.reset(this.delivery.members.key(workspaceId, memberId));
  }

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
      for (const entry of resources) {
        if (this.closed) return;
        const { id } = entry;
        if (entry.kind !== 'workspace' || store.isDeleting(id) || store.isArchiving(id) ||
            entry.document.archived === true) continue;
        try {
          if ((await readWorkspaceFile(entry.rootPath))?.archived === true) continue;
        } catch (error) {
          if (error instanceof SyntaxError || (isVortexError(error) && error.code === 'INVALID_ARGUMENT')) {
            this.log(error, id);
            continue;
          }
        }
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
        && (member.fallbackIdentities?.length || member.fallbackOrigin || member.fallbackRun?.stopped));
      if (!targets.length) return;
      const context = await this.context();
      let stopped = false;
      for (const member of targets) {
        if (this.closed) return;
        const result = await this.change({ workspaceId, memberId: member.id }, 'auto', context, { trigger, ...guards }).catch(error => {
          if (error instanceof OriginRestoreFailed || guards.validateColdStart || guards.validateWake) throw error;
          if (!isMissingWorkspaceError(error) && (!isVortexError(error) || error.code !== 'BUSY')) this.log(error, workspaceId);
        });
        if (trigger === 'start' && result?.kind === 'unconfigured') throw fallbackSetupRequired({ memberId: member.id });
        if (result?.kind === 'stop') stopped = true;
      }
      return stopped;
    }).catch(error => {
      if (error instanceof OriginRestoreFailed) throw error.cause;
      if (guards.validateColdStart || guards.validateWake || (isVortexError(error) && error.details?.code === 'HARNESS_UNCONFIGURED')) throw error;
      if (!isMissingWorkspaceError(error)) this.log(error, workspaceId);
    });
  }

  act(input: Target, action: 'apply' | 'restore', authorize?: (group: ProjectGroup) => void | Promise<void>) {
    return this.queue.run('group-settings:' + input.workspaceId, async () => {
      const result = await this.change(input, action, await this.context(), { authorize });
      return result && { memberId: input.memberId, member: result.member };
    });
  }

  runtimeTurn(workspaceId: string, memberId: string, turn: RuntimeTurnObservation, requeue?: () => Promise<void>): Promise<RuntimeFallbackOutcome> {
    return this.queue.run('group-settings:' + workspaceId, async () => {
      const { members, store } = this.delivery, key = members.key(workspaceId, memberId);
      if (this.closed || store.isDeleting(workspaceId) || !members.isCurrentSession(workspaceId, memberId, turn.sessionId)) return;
      if (!turn.failed) { this.runtime.observe(key, turn); return; }
      if (runtimeTurnInterrupted(turn.error)) return;
      const project = await store.workspaceGroup(workspaceId);
      const member = project?.group.members.find(row => row.id === memberId && !row.disabled);
      if (!project || !isActiveGroup(project) || !member ||
          !(project.group.fallback || member.fallbackIdentities?.length || member.fallbackOrigin)) return;
      const context = await this.context();
      const fault = this.runtime.observe(key, turn, bindingConfigFingerprint(memberRef(member), context.catalog));
      if (!fault) return;
      const result = await this.change({ workspaceId, memberId }, 'auto', context, { runtime: { sessionId: turn.sessionId, fault, requeue } });
      if (result?.kind === 'switch') return 'switched';
      if (result?.kind === 'stop') return 'stopped';
    }).catch(error => {
      if (!isMissingWorkspaceError(error) && (!isVortexError(error) || error.code !== 'BUSY')) this.log(error, workspaceId);
      return undefined;
    });
  }

  private async change({ workspaceId, memberId, identityId }: Target, action: 'apply' | 'restore' | 'auto',
    { catalog, adapterTargets, unavailable, bucketedTargets }: Awaited<ReturnType<MemberFallback['context']>>,
    { authorize, trigger, validateColdStart, validateWake, allowRuntimeUnlock, openRestoredOrigin, runtime }: FallbackStartGuards & {
      authorize?: (group: ProjectGroup) => void | Promise<void>; trigger?: FallbackTrigger; runtime?: RuntimeChange }) {
    const { store, members } = this.delivery;
    const key = members.key(workspaceId, memberId);
    const retry = () => { void this.reconcile(workspaceId, memberId); };
    let change: Change | undefined;
    let runtimeBackup: ((member: ProjectGroupMember, identity: string) => Change) | undefined;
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
        if (validateColdStart && !isColdSession(session) && !member.fallbackRun?.stopped) return false;
        await validateColdStart?.(project);
        if (validateWake !== validateColdStart) await validateWake?.(project);
        previous = member;
        sessionId = session?.id;
        if (runtime && (runtime.sessionId !== sessionId || bindingConfigFingerprint(memberRef(member), catalog) !== runtime.fault.identityFingerprint))
          return false;
        const status = await memberFallbackStatus(group, member, catalog, adapterTargets, unavailable, this.quota, session, bucketedTargets, runtime?.fault);
        const name = memberDisplayName(member, resolveMemberIdentityName(member, catalog.resources));
        if (action === 'restore') {
          if (!status?.origin || !status.originRecovered)
            throw failedPrecondition('原身份尚未恢复可用。', { code: 'FALLBACK_ORIGIN_UNAVAILABLE', memberId });
          change = { kind: 'switch', member: withBinding(member, status.origin),
            startIfStopped: !pausedRestore && member.fallbackRun?.stopped, pausedRestore, message: `${name} 已切回原身份 ${status.originLabel}。` };
          return true;
        }
        const mode = group.fallback?.mode ?? defaultFallbackConfig.mode;
        const decision = status?.decision;
        if (action === 'auto' && !runtime && allowRuntimeUnlock && member.fallbackRun?.stopped && decision?.decision === 'wait') {
          alreadyStopped = true;
          return false;
        }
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
        const bucket = status?.currentBucket;
        const startStopped = trigger === 'start' || (trigger === 'queued' && member.fallbackRun?.stopped === true);
        if (action === 'auto' && !runtime && runtimeFallbackPaused(member, memberRef(member), catalog)) {
          if (!allowRuntimeUnlock) {
            alreadyStopped = true;
            return false;
          }
          if (status?.origin && status.originRecovered && openRestoredOrigin) {
            change = { kind: 'switch', member: { ...withBinding(member, status.origin), fallbackRun: member.fallbackRun }, openRestoredOrigin,
              message: `${name} 已清除运行时暂停状态并切回原身份 ${status.originLabel}。` };
            return true;
          }
          if (decision?.decision === 'none_available' && decision.primaryUnavailable) {
            unconfigured = resolveChainUsability(member, catalog, adapterTargets, unavailable, memberTools(group, member))
              .currentReason === 'unconfigured';
            if (unconfigured) return false;
          }
          if (decision?.decision !== 'fallback') {
            alreadyStopped = decision?.decision === 'none_available' && (!decision.primaryUnavailable ||
              await scopedExhausted(this.quota, memberRef(member), catalog, session, bucketedTargets));
            if (!alreadyStopped) this.runtime.reset(key);
            return false;
          }
        }
        const auto = decision?.mode === 'auto' && Boolean(runtime || member.fallbackIdentities?.length || member.fallbackOrigin || member.fallbackRun?.stopped) &&
          Boolean(sessionId || state.status.state === 'error' || startStopped);
        const recommendation = decision?.decision === 'fallback' ? decision : undefined;
        const identity = action === 'apply' ? await resolveManualFallbackTarget({
          slot: member, requestedIdentityId: identityId, decision, catalog, adapterTargets, unavailable, quota: this.quota,
          bucketedTargets, tools: memberTools(group, member),
        }) : recommendation && (auto || (recommendation.reason === 'primary_unavailable' && (sessionId || state.status.state === 'error' || trigger)))
          ? recommendation.recommendedFallback : undefined;
        if (action === 'apply' && !identity)
          throw failedPrecondition('额度或备选身份状态已变化，请刷新后重试。', { code: 'FALLBACK_RECOMMENDATION_CHANGED', memberId });
        if (identity) {
          const manual = action === 'apply' && identity !== recommendation?.recommendedFallback;
          const backup = (from: ProjectGroupMember, identity: string): Change => {
            const ref = resolveFallbackRef(catalog.resources, identity);
            const label = resolveMemberIdentityName(ref, catalog.resources) ?? identity;
            const originFault = from.fallbackRun?.originRuntimeFault ?? (from.fallbackOrigin ? undefined : runtime?.fault);
            return { kind: 'switch', switchedToBackup: true, startIfStopped: true, member: {
              ...withBinding(from, ref), fallbackOrigin: from.fallbackOrigin ?? memberRef(from),
              fallbackRun: { ...from.fallbackRun, tried: [...new Set([...(from.fallbackRun?.tried ?? []), identity])], stopped: undefined,
                ...(originFault && { originRuntimeFault: originFault }), ...(manual && { manualOverride: true }) },
            }, message: manual || !recommendation ? `${name} 已手动切换至备选身份 ${label} 续跑。`
              : fallbackSwitchNotice(name, label, recommendation, bucket) };
          };
          if (runtime) runtimeBackup = backup;
          change = backup(member, identity);
        } else if (decision?.decision === 'none_available' && decision.primaryUnavailable) {
          unconfigured = true;
        } else if (decision?.decision === 'none_available' && auto) {
          if (member.fallbackRun?.stopped && !sessionId) { alreadyStopped = true; return false; }
          const quota = bucket ? `${quotaBucketLabel(bucket)} 模型额度` : '额度';
          change = { kind: 'stop', member: { ...member, fallbackRun: { ...member.fallbackRun, tried: runtime ? member.fallbackRun?.tried ?? [] : [], stopped: true,
            ...(runtime && { originRuntimeFault: member.fallbackRun?.originRuntimeFault ?? runtime.fault }) } },
          message: runtime ? `${name} 运行时出错（${runtime.fault.summary}），且暂无可用备选身份，已暂停运行。请检查模型或身份配置后重试。`
            : `${name} ${quota}耗尽，暂无可用备选身份，已暂停运行。待额度恢复后可继续处理排队消息。` };
        } else if (runtime && mode === 'prompt' && recommendation && this.runtime.shouldPrompt(key, runtime.sessionId)) {
          change = { kind: 'notice', member,
            message: `${name} 运行时出错（${runtime.fault.summary}），建议切换至备选身份 ${status?.recommendedLabel ?? recommendation.recommendedFallback} 续跑。` };
          return false;
        } else if (startStopped && member.fallbackRun?.stopped && !decision && group.fallback?.mode === 'auto') {
          change = { kind: 'switch', startIfStopped: true, member: {
            ...member, fallbackRun: { ...member.fallbackRun, stopped: undefined },
          }, message: member.fallbackRun.originRuntimeFault ? `${name} 的运行时配置已更新，继续处理排队消息。`
            : `${name} 当前身份额度已恢复，继续处理排队消息。` };
        } else if (mode === 'prompt' && status?.originRecovered && !member.fallbackRun?.recoveryNotified) {
          change = { kind: 'notice', member: { ...member, fallbackRun: { tried: [], ...member.fallbackRun, recoveryNotified: true } },
            message: `${name} 的原身份 ${status.originLabel} 已恢复，可切回原身份。` };
        }
        return Boolean(change);
      },
      stageBindings: async (project, group) => {
        if (change!.kind === 'notice') return () => undefined;
        await (validateWake ?? validateColdStart)?.(project);
        // The failed turn owns the old session until it can requeue its delivery batch.
        if (action === 'auto' && !runtime && this.delivery.isSettlingRuntimeTurn(key))
          throw busy('成员正在处理消息或切换会话，请稍后重试。', { code: 'MEMBER_TURN_BUSY', memberId });
        const { rollback } = await members.stageBindingChanges(project, group, catalog, { memberId, sessionId, requireIdle: change!.autoRestore });
        try {
          if (change!.kind === 'switch') await runtime?.requeue?.();
        } catch (error) {
          rollback();
          throw error;
        }
        return rollback;
      },
    });
    if (!change) {
      if (unconfigured) return { kind: 'unconfigured' as const };
      return alreadyStopped ? { kind: 'stop' as const } : undefined;
    }
    let savedMember = saved.group.members.find(row => row.id === memberId);
    if (change.kind === 'switch' && change.openRestoredOrigin) {
      savedMember = await this.restoreRuntimeOrigin(workspaceId, memberId, previous!, savedMember!, change.openRestoredOrigin);
    } else if (change.kind === 'switch') {
      this.runtime.reset(key);
      const original = previous!;
      const rollbackBeforeClose = change.autoRestore || validateWake ? async () => {
        await this.updateBinding(workspaceId, memberId, row => ({ ...row, identity: original.identity, harness: original.harness,
          fallbackOrigin: original.fallbackOrigin, fallbackRun: original.fallbackRun }));
      } : undefined;
      for (;;) {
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
          break;
        } catch (error) {
          if (change.autoRestore && !this.closed) this.cooldown.failed(key, retry);
          const failedIdentity = savedMember?.identity ?? savedMember?.harness;
          if (!runtimeBackup || !savedMember || !failedIdentity || members.isChanging(workspaceId, memberId) ||
              (isVortexError(error) && error.code === 'BUSY')) throw error;
          const backup = runtimeBackup, failedMember = savedMember;
          let next: Change | undefined;
          const result = await store.updateGroup(workspaceId, group => ({
            ...group, members: group.members.map(member => member.id === memberId ? next!.member : member),
          }), undefined, {
            fallbackTransitionMemberId: memberId,
            when: async project => {
              const { group } = project, member = group.members.find(row => row.id === memberId);
              if (!isActiveGroup(project) || !member || member.disabled ||
                  member.identity !== failedMember.identity || member.harness !== failedMember.harness) return false;
              const chain = member.fallbackIdentities ?? [];
              const remaining = chain.slice(chain.indexOf(failedIdentity) + 1).filter(id => !member.fallbackRun?.tried.includes(id));
              const identity = await resolveManualFallbackTarget({
                slot: { ...member, fallbackIdentities: remaining },
                catalog, adapterTargets, unavailable, quota: this.quota, bucketedTargets, tools: memberTools(group, member),
              });
              if (!identity) return false;
              next = backup(member, identity);
              return true;
            },
            stageBindings: async (project, group) => (await members.stageBindingChanges(project, group, catalog, { memberId })).rollback,
          });
          if (!next) throw error;
          this.log(error, workspaceId);
          change = next;
          savedMember = result.group.members.find(row => row.id === memberId);
        }
      }
      if (change.switchedToBackup) {
        savedMember = await this.updateBinding(workspaceId, memberId, row => ({
          ...row, fallbackRun: { ...row.fallbackRun!, switchedAt: new Date().toISOString() },
        }));
      } else this.cooldown.clear(key);
    } else if (change.kind === 'stop') {
      await this.delivery.stop({ workspaceId, memberId }, { quotaFallback: true });
    }
    if (change.kind === 'switch' && !validateColdStart && !change.pausedRestore) {
      const latest = await store.workspaceGroup(workspaceId);
      if (latest && isActiveGroup(latest)) this.delivery.kick(workspaceId, memberId);
    }
    if (!this.closed && !store.isDeleting(workspaceId)) {
      await store.queue.run(workspaceId, async () => {
        const project = await store.workspaceGroup(workspaceId);
        if (project) await store.appendSystemNotice(project, change!.message);
      });
    }
    if (runtime && change.kind === 'notice') this.runtime.prompted(key, runtime.sessionId);
    return { kind: change.kind, member: savedMember };
  }

  private async restoreRuntimeOrigin(workspaceId: string, memberId: string, previous: ProjectGroupMember, staged: ProjectGroupMember,
    open: NonNullable<FallbackStartGuards['openRestoredOrigin']>) {
    const isStaged = (row: ProjectGroupMember) => row.identity === staged.identity && row.harness === staged.harness &&
      !row.fallbackOrigin && isDeepStrictEqual(row.fallbackRun, staged.fallbackRun);
    const rollback = async () => {
      await this.updateBinding(workspaceId, memberId, row => ({ ...row, identity: previous.identity, harness: previous.harness,
        fallbackOrigin: previous.fallbackOrigin, fallbackRun: previous.fallbackRun }), isStaged);
    };
    let restored: ProjectGroupMember | undefined;
    try {
      await this.delivery.members.rebind(workspaceId, memberId, { deferOpen: true, rollbackBeforeClose: rollback });
      await open(async () => {
        const member = await this.updateBinding(workspaceId, memberId, row => ({ ...row, fallbackRun: undefined }), isStaged);
        if (!member) throw busy('成员身份已变化，请刷新后重试。', { code: 'MEMBER_TURN_BUSY', memberId });
        restored = member;
        this.resetRuntime(workspaceId, memberId);
        this.cooldown.clear(this.delivery.members.key(workspaceId, memberId));
      });
      return restored;
    } catch (error) {
      if (!restored) await rollback().catch(rollbackError => this.log(rollbackError, workspaceId));
      throw new OriginRestoreFailed(error);
    }
  }

  private async updateBinding(workspaceId: string, memberId: string, update: (member: ProjectGroupMember) => ProjectGroupMember,
    matches?: (member: ProjectGroupMember) => boolean) {
    let updated = false;
    const { group } = await this.delivery.store.updateGroup(workspaceId, current => ({
      ...current, members: current.members.map(member => {
        if (member.id !== memberId) return member;
        updated = true;
        return update(member);
      }),
    }), undefined, { fallbackTransitionMemberId: memberId,
      when: matches && (async ({ group }) => group.members.some(member => member.id === memberId && matches(member))),
    });
    return updated ? group.members.find(row => row.id === memberId) : undefined;
  }
}

function withBinding(member: ProjectGroupMember, ref: CoreIdentityRef): ProjectGroupMember {
  return { ...member, identity: ref.identity, harness: ref.harness, fallbackOrigin: undefined, fallbackRun: undefined };
}
