import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import { alreadyExists, busy, conflict, failedPrecondition, forbidden, fromJsonRpcError, invalidArgument, isVortexError, notFound, notSupported,
  toJsonRpcError, VortexError, type CoreIdentityItem, type HarnessCapabilities, type IdentitiesListResult, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { readCatalog, resolveEffectivePermissionMode, resolveIdentity, writeGroup, type Document, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { parseWithSchema } from '@hikoo-core/ai-tide-core';
import { bindChatImages, groupImageScope } from './attachments.js';
import { BoundaryApprovals } from './boundary-approvals.js';
import { chatSendSchema, isElevatedExecutionPermission, memberIdsSchema, parseGroupTool, type GroupToolInput, type IdleWatchLane, type MemberRestartInput, type TeamPlanMemberSpec } from './contract.js';
import { callEchoesReadMemberContext, callEchoesSearchWorkspace } from './context.js';
import { deliveryKey, type ChatWindowInput } from './chat-events.js';
import { canContactSecretary, enabledMembers, GroupStore, hasGroupSecretary, id, idleSettings, isActiveGroup, patrolSettings, requireLeadFullControl, text, validateMemberResources,
  validateWorktreeRepos, type GroupHistory, type InactiveGroupSaved, type Project, type ProjectGroup, type ProjectGroupMember, type Snapshot } from './store.js';
import { DeliveryQueue } from './delivery.js';
import { legacyBindingPermissionMode, resolveChainUsability, unavailableFallbackBindings, type FallbackHarness } from './fallback.js';
import { listDocs, readDoc, writeDoc } from './docs.js';
import { clearProgress, readProgress, writeProgressPatch } from './progress.js';
import type { IdleWatcher } from './idle-watch.js';
import type { LiveTurnTracker } from './live-turns.js';
import type { MemberFallback } from './member-fallback.js';
import type { ScheduledTaskRecord, ScheduledTasksService } from './scheduled-tasks.js';
import { isColdSession, memberWakeCancelled, type MemberRestartOptions } from './members.js';
import { scopedExhausted } from './quota.js';
import { createWorkspaceWorktree, listWorkspaceWorktrees, removeWorkspaceWorktree } from './worktree-fallback.js';
import { composeMessage, deliveries, isIdleReminderCancelled, isValidRoot, lastHandled, lastValidRoot, memberDisplayName, memberRef, memberTools, messageMemberIds,
  mustDeliverBehindCursor, pair, pendingBatch, projectMessageText, readWindow, resolveFallbackRef, resolveMemberIdentityName, route, SCHEDULED_TASK, SECRETARY_ID, SECRETARY_MENTION_PREFIX, secretaryAuthor,
  USER_INTERRUPT_QUEUED, USER_QUEUE_CANCELLED, USER_QUEUED,
  type Delivery, type GroupReplyVia, type Message, type SecretaryAuthor } from './rules.js';

type MemberPatch = Partial<Pick<ProjectGroupMember, 'name' | 'role' | 'instructions' | 'tools' | 'disabled' | 'fallbackIdentities' | 'permissionMode' | 'memoryMode' | 'identity' | 'harness'>>;
type ListedHarness = FallbackHarness & {
  name: string; targetId: string; defaultModel?: string; defaultReasoningEffort?: string; capabilities?: HarnessCapabilities;
};
type ListedIdentity = Pick<CoreIdentityItem, 'ref' | 'id' | 'name' | 'default' | 'harnessId' | 'targetId' | 'model' | 'reasoningEffort' | 'pendingSetup' | 'issues'>;
function patchGroupMember(group: ProjectGroup, memberId: string, patch: MemberPatch): ProjectGroup {
  if (!group.members.some(row => row.id === memberId)) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
  return { ...group, members: group.members.map(row => row.id === memberId ? { ...row, ...patch } : row) };
}
type AutoStart = { workspaceId: string; memberId: string; messageId: string; retryErrors: boolean;
  checking?: boolean; deferred?: boolean; retryRequested?: boolean };
export type AfterGroupReceipt = (cleanup: () => Promise<void>) => void;
export type GroupStopResult = { stopped: string[]; failed: { memberId: string; memberName: string; message: string }[]; pendingStop?: string };
type ApplyGroupUpdate = <T extends { group: ProjectGroup }>(workspaceId: string,
  save: (onInactiveSaved?: InactiveGroupSaved) => Promise<T>,
  caller: { memberId: string; afterReceipt: AfterGroupReceipt }) => Promise<T & GroupStopResult>;

function validateLaneMembers(group: ProjectGroup, lanes: IdleWatchLane[]) {
  const members = new Set(group.members.map(member => member.id));
  for (const lane of lanes) for (const memberId of lane.memberIds) {
    if (!members.has(memberId)) throw invalidArgument('Idle-watch lane member does not exist.', { memberId });
  }
}

function parseGroupTargets(tokens: string[] | undefined, group: ProjectGroup, field: 'mentions' | 'cc', from: string) {
  const memberIds: string[] = [], secretaryIds = new Set<string>();
  for (const token of tokens ?? []) {
    if (token !== SECRETARY_ID && !token.startsWith(SECRETARY_MENTION_PREFIX)) {
      memberIds.push(token);
      continue;
    }
    if (!canContactSecretary(group, from)) {
      throw forbidden('Only the group lead can mention or CC secretaries while allowNonLeadSecretaryContact is disabled. Report to the group lead instead.',
        { code: 'SECRETARY_CONTACT_RESTRICTED', field, leadMemberId: group.leadMemberId });
    }
    const secretaryId = token === SECRETARY_ID ? group.secretaryId : token.slice(SECRETARY_MENTION_PREFIX.length);
    if (!secretaryId || !hasGroupSecretary(group, secretaryId)) {
      throw invalidArgument('Mentioned secretary is not bound to this group.', { mention: token });
    }
    secretaryIds.add(secretaryId);
  }
  return { memberIds: messageMemberIds(memberIds, group.members, field), secretaryIds: [...secretaryIds] };
}

export class Chat {
  private readonly automaticStarts = new Map<string, AutoStart>();
  readonly boundaryApprovals: BoundaryApprovals;

  constructor(
    readonly store: GroupStore, readonly delivery: DeliveryQueue, readonly pluginId: string, readonly idleWatch?: IdleWatcher,
    private readonly onSecretaryReply?: (workspaceId: string, message: Message, targetSecretaryId?: string, via?: GroupReplyVia) => Promise<void>,
    private readonly onGroupMessage?: (workspaceId: string, message: Message) => Promise<void>,
    private readonly onGroupChanged?: (workspaceId: string) => void,
    private readonly onTeamPlan?: (workspaceId: string, leadId: string, input: GroupToolInput<'propose_team_plan'>) => Promise<unknown>,
    private readonly listSecretaries?: (group: ProjectGroup) => Promise<{
      id: string; name: string; mention: string; primary: boolean; enabled: boolean;
    }[]>,
    private readonly liveTurns?: LiveTurnTracker,
    private readonly fallback?: MemberFallback,
    private readonly applyGroupUpdate?: ApplyGroupUpdate,
    readonly scheduledTasks?: ScheduledTasksService,
  ) {
    this.boundaryApprovals = new BoundaryApprovals(store, delivery, (project, memberId, patch) => this.applyMemberPatch(project, memberId, patch));
  }

  async syncScheduledTasks(workspaceId: string, completed = false) {
    const schedules = this.scheduledTasks;
    if (!schedules) return;
    const host = { kind: 'group', workspaceId } as const;
    try {
      const project = await this.store.workspaceGroup(workspaceId);
      if (!project) schedules.disarmHost(host);
      else if (completed && project.group.lifecycle === 'completed') await schedules.cancelHost(host);
      else if (!isActiveGroup(project) || this.store.isArchiving(workspaceId) || this.store.isDeleting(workspaceId)) schedules.disarmHost(host);
      else await schedules.reloadHost(host);
    } catch (error) {
      this.delivery.logger.error('Could not synchronize group schedules.', { workspaceId, message: String(error) });
    }
  }

  async deliverScheduledTask(workspaceId: string, task: ScheduledTaskRecord, isFlightActive: () => boolean) {
    const queued = await this.store.queue.run(workspaceId, async () => {
      if (this.store.isDeleting(workspaceId) || this.store.isArchiving(workspaceId)) return 'busy' as const;
      const project = await this.store.workspaceGroup(workspaceId);
      if (!project || !isActiveGroup(project)) return;
      const members = enabledMembers(project.group);
      const target = members.find(member => member.id === (task.targetMemberId ?? task.createdBy)) ??
        members.find(member => member.id === project.group.leadMemberId);
      if (!target) return;
      if (task.scheduleType === 'interval') {
        const { members, sending, steering } = this.delivery;
        const key = members.key(workspaceId, target.id);
        const state = (await members.find(workspaceId, target.id, undefined, project.root))?.status.state;
        if (state === 'running' || state === 'starting' || sending.has(key) || steering.has(key) ||
            members.hasDirectTurn(workspaceId, target.id) || members.isInTui(workspaceId, target.id)) return 'busy' as const;
      }
      if (!isFlightActive()) return;
      const message = await this.store.appendSystemNotice(project,
        `@${target.id} 【Hikoo 定时任务】${task.label ? task.label + '\n\n' : ''}${task.prompt}`, target.id, SCHEDULED_TASK, isFlightActive);
      if (!message) return;
      const starts = this.queueAutoStarts(project, message, [{
        type: 'delivery', messageId: message.id, to: target.id, auto: false, status: 'queued',
      }]);
      return { message, starts, targetId: target.id };
    });
    if (queued === 'busy') return 'busy';
    if (!queued) return 'inactive';
    void this.finishUserActivity(workspaceId, queued.message, queued.targetId)
      .then(() => this.autoStartMembers(queued.starts))
      .catch(error => this.delivery.logger.error('Could not wake a scheduled group member.', { workspaceId, message: String(error) }));
    return 'delivered';
  }
  async list({ workspaceId, ...input }: ChatWindowInput & { workspaceId: string }, includeApprovals = true) {
    const page = await this.store.chatPage(workspaceId, input);
    const unreportedTurns = this.liveTurns?.noticesFor(workspaceId);
    const boundaryApprovals = includeApprovals ? (await this.boundaryApprovals.list(workspaceId)).items : undefined;
    return { ...page, ...(unreportedTurns && { unreportedTurns }), ...(boundaryApprovals && { boundaryApprovals }),
      queuedDeliveries: page.queuedDeliveries.map(row => ({ ...row, canInterrupt: !this.delivery.members.isInTui(workspaceId, row.to) })),
      sending: page.group.members.filter(m => this.delivery.sending.has(this.delivery.members.key(workspaceId, m.id))).map(m => m.id),
      steering: page.group.members.filter(m => this.delivery.steering.has(this.delivery.members.key(workspaceId, m.id))).map(m => m.id) };
  }
  mentions(value: unknown, { group }: Project): string[] {
    return messageMemberIds(parseWithSchema(memberIdsSchema.optional(), value, 'mentions'), group.members, 'mentions');
  }
  private replyTarget(value: string | undefined, snapshot: Snapshot): Message | undefined {
    if (value === undefined) return undefined;
    const target = snapshot.events.find((e): e is Message => e.type === 'message' && e.id === value);
    if (!target) throw notFound('Referenced message not found.');
    return target;
  }
  async send(input: unknown) {
    const p = parseWithSchema(chatSendSchema, input, 'chat.send');
    const { workspaceId } = p;
    const { message, deliveries, interrupts, starts, target } = await this.store.queue.run(workspaceId, async () => {
      const snapshot = await this.store.snapshot(workspaceId), eventId = randomUUID();
      const target = p.quotes ? undefined : this.replyTarget(p.replyTo, snapshot);
      const { content, preamble, parts, partTargets, ...flags } = composeMessage(p, snapshot.group.members);
      const attachments = await bindChatImages(this.store.host, groupImageScope(snapshot.root), p.attachments);
      const mentions = [...new Set([...messageMemberIds(p.mentions, snapshot.group.members, 'mentions'), ...partTargets])];
      const draft: Message = {
        type: 'message', seq: 0, id: eventId, ts: '', from: 'user', text: content,
        mentions,
        ...(preamble ? { preamble } : {}),
        ...(parts ? { parts } : {}),
        ...(target ? { replyTo: target.id } : {}),
        ...(p.quotes ? { quotes: p.quotes } : {}),
        ...flags,
        ...(attachments && { attachments }),
        rootUserMessageId: eventId,
      };
      const intents = route(snapshot.events, snapshot.group, draft).deliveries;
      const save = async (interruptTargets: { memberId: string; sessionId: string }[] = []) => {
        if (p.busyMode === 'queue' || p.busyMode === 'interrupt') {
          const priority = new Set(interruptTargets.map(row => row.memberId));
          for (const intent of intents) intent.reason = priority.has(intent.to) ? USER_INTERRUPT_QUEUED : USER_QUEUED;
        }
        const saved = await this.appendMessage(snapshot, draft, undefined, intents);
        return { ...saved, target, starts: this.queueAutoStarts(snapshot, saved.message, intents, true),
          interrupts: interruptTargets.map(({ memberId, sessionId }) => this.delivery.interruptQueuedTurn(workspaceId, memberId, sessionId)) };
      };
      return p.busyMode === 'interrupt'
        ? this.delivery.withInterruptTargets(snapshot, intents.map(intent => intent.to), p.interruptMemberId, save)
        : save();
    });
    await this.finishUserActivity(workspaceId, message);
    if (target?.from === SECRETARY_ID) await this.onSecretaryReply?.(workspaceId, message, secretaryAuthor(target)?.id);
    await this.autoStartMembers(starts);
    const interruptedMemberIds = (await Promise.all(interrupts)).filter(memberId => memberId !== undefined);
    return { messageId: message.id, seq: message.seq, message, deliveries,
      ...(interruptedMemberIds.length && { interruptedMemberIds }) };
  }
  cancelDeferredLeadStart(workspaceId: string, memberId: string) {
    this.automaticStarts.delete(this.delivery.members.key(workspaceId, memberId));
  }
  cancelWorkspaceDeferredStarts(workspaceId: string) {
    for (const [key, start] of this.automaticStarts) if (start.workspaceId === workspaceId) this.automaticStarts.delete(key);
  }
  resumeDeferredLeadStarts(workspaces?: ReadonlySet<string>) {
    for (const start of this.automaticStarts.values()) {
      if ((workspaces && !workspaces.has(start.workspaceId)) || this.store.isArchiving(start.workspaceId)) continue;
      if (start.checking) start.retryRequested = true;
      else if (start.deferred) void this.autoStartMember(start);
    }
  }
  private queueAutoStarts(project: Project, message: Message, intents: ReturnType<typeof route>['deliveries'], retryErrors = false) {
    const starts: AutoStart[] = [];
    if (!isActiveGroup(project) || this.store.isDeleting(project.workspaceId)) return starts;
    const { workspaceId } = project;
    for (const { to: memberId, status } of intents) {
      if (status !== 'queued' || (!retryErrors && !message.mentions.includes(memberId))) continue;
      const key = this.delivery.members.key(workspaceId, memberId), previous = this.automaticStarts.get(key);
      if (previous && (!previous.deferred || previous.checking)) {
        previous.messageId = message.id;
        previous.retryErrors ||= retryErrors;
        continue;
      }
      const start = { workspaceId, memberId, messageId: message.id, retryErrors };
      this.automaticStarts.set(key, start);
      starts.push(start);
    }
    return starts;
  }
  private async autoStartMembers(starts: readonly AutoStart[]) {
    await Promise.all(starts.map(start => this.autoStartMember(start)));
  }
  private async autoStartMember(start: AutoStart) {
    const { workspaceId, memberId } = start;
    const { members, quota, logger } = this.delivery;
    const key = members.key(workspaceId, memberId);
    // A stop invalidates this intent, including quota checks already in flight.
    const current = () => this.automaticStarts.get(key) === start;
    if (!current() || start.checking) return;
    if (this.store.isArchiving(workspaceId)) {
      start.deferred = true;
      return;
    }
    start.checking = true;
    start.deferred = false;
    const finish = (defer = false) => {
      if (!current()) return;
      start.checking = false;
      if (!defer) this.automaticStarts.delete(key);
      else if (start.retryRequested) {
        start.retryRequested = false;
        void this.autoStartMember(start);
      }
    };
    const postponeDuringArchive = () => {
      if (!current() || !this.store.isArchiving(workspaceId)) return false;
      start.deferred = true;
      finish(true);
      return true;
    };
    const fail = (error: unknown) => {
      if (postponeDuringArchive()) return;
      if (current() && error !== memberWakeCancelled)
        logger.warn('Could not auto-start a group member.', { workspaceId, memberId, error: String(error) });
      finish();
    };
    const eligible = async (project: Project) => {
      if (!current() || !isActiveGroup(project) || this.store.isArchiving(workspaceId) || this.store.isDeleting(workspaceId)) return;
      const member = project.group.members.find(row => row.id === memberId);
      if (!member || member.disabled || member.fallbackRun?.stopped || (!start.retryErrors && members.hasProblem(workspaceId, memberId))) return;
      if (await this.store.inspectEvents(project, log => log.queuedDeliveries.has(deliveryKey(start.messageId, memberId))) && current()) return member;
    };
    const validateWake = async (project: Project) => {
      if (!await eligible(project)) throw memberWakeCancelled;
    };
    const busyMember = () => members.isInTui(workspaceId, memberId) || members.isChanging(workspaceId, memberId) || members.isStarting(workspaceId, memberId);
    if (busyMember()) return finish();
    try {
      const existing = await members.find(workspaceId, memberId).catch(() => null);
      if (existing === null || (start.retryErrors ? !isColdSession(existing) : existing || members.hasProblem(workspaceId, memberId))) return finish();
      const member = await eligible(await this.store.project(workspaceId));
      if (!member) {
        if (!postponeDuringArchive()) finish();
        return;
      }
      const exhausted = quota && await scopedExhausted(quota, memberRef(member), await readCatalog(this.store.home, ['identity', 'harness']), existing);
      await validateWake(await this.store.project(workspaceId));
      if (busyMember() || (!start.retryErrors && members.hasProblem(workspaceId, memberId))) return finish();
      if (exhausted) {
        start.deferred = true;
        if ((member.fallbackIdentities?.length || member.fallbackOrigin) && this.fallback) {
          void this.fallback.reconcile(workspaceId, memberId, 'start', { validateWake }).then(() => finish(true), fail);
        } else finish(true);
        return;
      }
      void members.start({ workspaceId, memberId }, { announceColdStart: true, validateWake }).then(() => {
        if (current()) this.delivery.kick(workspaceId, memberId);
        finish();
      }, fail);
    } catch (error) {
      fail(error);
    }
  }
  async finishUserActivity(workspaceId: string, queued?: Message, memberId?: string, activityMemberId = memberId) {
    await this.idleWatch?.notifyActivity(workspaceId, queued, activityMemberId ? [activityMemberId] : undefined);
    if (queued || memberId) this.delivery.kick(workspaceId, memberId);
    if (queued) void this.onGroupMessage?.(workspaceId, queued);
  }
  // The caller owns the store queue while this writes the message and delivery intents.
  async sendAsSecretary(snapshot: GroupHistory, author: SecretaryAuthor, content: string, mentions: string[], eventId: string) {
    const existing = snapshot.events.find((event): event is Message => event.type === 'message' && event.id === eventId && !!secretaryAuthor(event));
    const draft: Message = existing ?? {
      type: 'message', seq: 0, id: eventId, ts: '', from: SECRETARY_ID, text: content,
      mentions: this.mentions(mentions, snapshot), rootUserMessageId: eventId, xSecretary: author,
    };
    const intents = route(snapshot.events, snapshot.group, draft).deliveries;
    const { message } = await this.appendMessage(snapshot, draft, existing, intents);
    const starts = this.queueAutoStarts(snapshot, message, intents);
    if (intents.length) {
      // Queue release is independent of the caller's approval and history writes.
      void this.store.queue.run(snapshot.workspaceId, async () => {}).then(() => {
        this.delivery.kick(snapshot.workspaceId);
        return this.autoStartMembers(starts);
      }).catch(error => {
        for (const start of starts) {
          const key = this.delivery.members.key(start.workspaceId, start.memberId);
          if (this.automaticStarts.get(key) === start) this.automaticStarts.delete(key);
        }
        this.delivery.logger.error('Could not dispatch the secretary group message.', { workspaceId: snapshot.workspaceId, message: String(error) });
      });
    }
    if (!existing) void this.onGroupMessage?.(snapshot.workspaceId, message);
    return message;
  }
  async steer(p: Document, author?: SecretaryAuthor) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId), content = text(p.text, 'text');
    const project = await this.store.project(workspaceId), { group } = project;
    if (!isActiveGroup(project)) throw failedPrecondition('请先恢复项目组再调整当前回合。');
    const member = group.members.find(m => m.id === memberId);
    if (!member) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
    if (member.disabled === true) throw failedPrecondition('Member is disabled.', { code: 'MEMBER_DISABLED', memberId });
    const session = await this.delivery.requireSteerSession(workspaceId, memberId);
    const { message, delivery } = await this.store.queue.run(workspaceId, async () => {
      const snapshot = await this.store.snapshot(workspaceId);
      if (!isActiveGroup(snapshot)) throw failedPrecondition('请先恢复项目组再调整当前回合。');
      const currentMember = snapshot.group.members.find(m => m.id === memberId);
      if (!currentMember) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
      if (currentMember.disabled === true) throw failedPrecondition('Member is disabled.', { code: 'MEMBER_DISABLED', memberId });
      const messageId = randomUUID();
      const message = await this.store.append(snapshot, {
        type: 'message', from: author ? SECRETARY_ID : 'user', text: content, mentions: [memberId],
        ...(author ? { xSecretary: author } : {}), rootUserMessageId: messageId, kind: 'steer',
      }, messageId) as Message;
      const delivery = await this.store.append(snapshot, {
        type: 'delivery', messageId, to: memberId, status: 'unverified', auto: false, reason: 'STEER_SENDING',
        xSteerSessionId: session.id,
      }) as Delivery;
      this.delivery.enqueueSteer(workspaceId, memberId, session, { message, delivery, group: snapshot.group });
      return { message, delivery };
    });
    await this.idleWatch?.notifyActivity(workspaceId, message);
    void this.onGroupMessage?.(workspaceId, message);
    return { messageId: message.id, seq: message.seq, message, deliveries: [delivery] };
  }
  // Caller holds the store queue while writing the message and its delivery intents.
  async appendMessage(snapshot: GroupHistory, message: Message, existing?: Message,
    intents = route(snapshot.events, snapshot.group, message).deliveries) {
    const author = secretaryAuthor(message);
    const saved = existing ?? await this.store.append(snapshot, {
      type: 'message', from: message.from, text: message.text, mentions: message.mentions,
      ...(message.cc?.length ? { cc: message.cc } : {}),
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      ...(message.preamble ? { preamble: message.preamble } : {}),
      ...(message.parts?.length ? { parts: message.parts } : {}),
      ...(message.quotes?.length ? { quotes: message.quotes } : {}),
      ...(message.xQuoteOnly ? { xQuoteOnly: message.xQuoteOnly } : {}),
      ...(message.attachments?.length && { attachments: message.attachments }),
      ...(message.xAttachmentOnly && { xAttachmentOnly: true }),
      rootUserMessageId: message.rootUserMessageId,
      ...(message.handledMessageId ? { handledMessageId: message.handledMessageId } : {}),
      ...(author ? { xSecretary: author } : {}),
      ...(message.xSecretaryMentions?.length ? { xSecretaryMentions: message.xSecretaryMentions } : {}),
      ...(message.xSecretaryCc?.length ? { xSecretaryCc: message.xSecretaryCc } : {}),
      ...(message.xTask ? { xTask: message.xTask } : {}),
      ...(message.xAuthorSnapshot && { xAuthorSnapshot: message.xAuthorSnapshot }),
    }, message.id) as Message;
    const deliveries: Delivery[] = [];
    for (const intent of intents) deliveries.push(await this.store.append(snapshot, intent) as Delivery);
    return { message: saved, deliveries };
  }
  private memberCaller(c: RpcCallContext | undefined) {
    if (c?.callerKind !== 'member' || c.member?.ownerPluginId !== this.pluginId || c.member.scope === 'secretary')
      throw forbidden('Only an authenticated member connection can use group tools.');
    return c.member;
  }
  async member(c: RpcCallContext | undefined) {
    const { workspaceId, memberId, recordId } = this.memberCaller(c);
    const snapshot = await this.store.snapshot(workspaceId);
    const member = snapshot.group.members.find(m => m.id === memberId);
    if (!member) throw forbidden('This member has been removed.');
    if (member.disabled === true) throw forbidden('This member has been disabled.');
    return { snapshot, memberId, recordId };
  }
  async tool(name: unknown, args: unknown, c: RpcCallContext | undefined, afterReceipt?: AfterGroupReceipt): Promise<unknown> {
    const { name: tool, input } = parseGroupTool(name, args);
    if (tool === 'schedule_task' || tool === 'list_scheduled_tasks' || tool === 'cancel_scheduled_task') {
      const schedules = this.scheduledTasks;
      if (!schedules) throw failedPrecondition('定时任务服务暂不可用。');
      const { workspaceId } = this.memberCaller(c);
      const actor = await this.store.queue.run(workspaceId, async () => {
        const { snapshot, memberId } = await this.member(c);
        if (tool === 'schedule_task' && (!isActiveGroup(snapshot) || this.store.isArchiving(workspaceId) || this.store.isDeleting(workspaceId)))
          throw failedPrecondition('请先恢复项目组再创建定时任务。');
        return { actorId: memberId, isLead: memberId === snapshot.group.leadMemberId,
          validMemberIds: new Set(enabledMembers(snapshot.group).map(member => member.id)) };
      });
      const host = { kind: 'group', workspaceId } as const;
      if (tool === 'list_scheduled_tasks') return schedules.list(host, input.includeInactive);
      if (tool === 'cancel_scheduled_task') return schedules.cancel(host, input.taskId, actor);
      return schedules.schedule(host, input, actor);
    }
    if (tool === 'list_members') return this.listMembers(c);
    if (tool === 'list_identities') return this.listIdentities(c);
    if (tool === 'list_services' || tool === 'manage_service' || tool === 'manage_port') {
      const { snapshot: { workspaceId } } = await this.member(c);
      const services = this.delivery.members.workspaceServices;
      if (tool === 'list_services') return services.list(workspaceId);
      if (tool === 'manage_service') return services.manageService(workspaceId, input);
      return services.managePort(workspaceId, input);
    }
    if (tool === 'read_member_context' || tool === 'search_member_context') {
      const { snapshot: { workspaceId, group }, memberId } = await this.member(c);
      const own = memberId !== group.leadMemberId;
      if (own && input.memberId && input.memberId !== memberId) throw forbidden('Members can only read their own session context.');
      const scope = { workspaceId, ...(own ? { memberId } : {}) };
      return tool === 'read_member_context' ? callEchoesReadMemberContext(this.store.host, { ...input, ...scope }, this.store.home)
        : callEchoesSearchWorkspace(this.store.host, { ...input, ...scope }, this.store.home);
    }
    if (tool === 'add_member') return this.addMember(input, c);
    if (tool === 'configure_group') return this.configureGroup(input, c, afterReceipt);
    if (tool === 'configure_member') return this.configureMember(input, c);
    if (tool === 'propose_team_plan') {
      const { snapshot: { workspaceId }, memberId } = await this.lead(c);
      if (!this.onTeamPlan) throw failedPrecondition('Bind an enabled secretary before proposing a team.', { code: 'SECRETARY_NOT_BOUND' });
      return this.onTeamPlan(workspaceId, memberId, input);
    }
    if (tool === 'start_member') return this.startMember(input, c);
    if (tool === 'fallback_member') {
      const { snapshot: { workspaceId }, memberId } = await this.lead(c);
      return this.fallback?.act({ workspaceId, memberId: input.memberId, identityId: input.identityId }, input.action,
        group => this.requireLeadConfiguration(group, memberId));
    }
    if (tool === 'stop_member') return this.stopMember(input, c);
    if (tool === 'set_idle_watch_lanes') return this.setIdleWatchLanes(input, c);
    if (tool === 'interrupt_member' || tool === 'restart_member') {
      const { snapshot: { workspaceId }, memberId, recordId } = await this.lead(c);
      const target = { workspaceId, ...input };
      return tool === 'interrupt_member' ? this.delivery.members.interrupt(target, memberId)
        : this.restart(target, memberId, { requesterRecordId: recordId });
    }
    if (tool === 'list_docs' || tool === 'read_doc') {
      const { snapshot: { root, group } } = await this.member(c);
      return tool === 'list_docs' ? listDocs(root, group) : readDoc(root, group, input.name);
    }
    const caller = this.memberCaller(c), { workspaceId } = caller;
    if (tool === 'manage_worktree') return this.manageWorktree(input, c);
    if (tool === 'request_boundary_access') return this.store.queue.run(workspaceId, async () => {
      const { snapshot, memberId } = await this.member(c);
      return this.boundaryApprovals.request(snapshot, memberId, input);
    });
    if (tool === 'write_doc') {
      const { doc, memberId } = await this.store.queue.run(workspaceId, async () => {
        const { snapshot, memberId } = await this.member(c);
        const doc = await writeDoc(snapshot.root, snapshot.group, memberId, input);
        return { doc, memberId };
      });
      await this.idleWatch?.notifyActivity(workspaceId, undefined, [memberId]);
      this.store.changed(workspaceId, { docsChanged: true });
      return doc;
    }
    if (tool === 'get_progress') {
      const { snapshot } = await this.member(c);
      return readProgress(snapshot.root);
    }
    if (tool === 'update_progress') {
      if (input.clear === true) {
        const { memberId, cleared } = await this.store.queue.run(workspaceId, async () => {
          const { snapshot, memberId } = await this.member(c);
          return { memberId, ...(await clearProgress(snapshot.root)) };
        });
        if (cleared) {
          await this.idleWatch?.notifyActivity(workspaceId, undefined, [memberId]);
          this.store.changed(workspaceId, { progressChanged: true });
        }
        return { progress: null, cleared };
      }
      const { clear: _ignoredClear, ...patch } = input;
      const { memberId, progress } = await this.store.queue.run(workspaceId, async () => {
        const { snapshot, memberId } = await this.member(c);
        const progress = await writeProgressPatch(snapshot.root, patch, memberId);
        return { memberId, progress };
      });
      if (progress.status === 'completed') {
        await this.boundaryApprovals.closePending(workspaceId);
        await this.idleWatch?.finishCompletedGroup(workspaceId);
      }
      await this.idleWatch?.notifyActivity(workspaceId, undefined, [memberId]);
      this.store.changed(workspaceId, { progressChanged: true });
      return { progress };
    }
    let event: GroupEvent | undefined;
    let secretaryReplies: Map<string, GroupReplyVia> | undefined;
    let confirmedMember: string | undefined;
    let starts: AutoStart[] = [];
    const result = await this.store.queue.run(workspaceId, async () => {
      const { snapshot, memberId } = await this.member(c);
      if (tool === 'send_message') {
        const saved = await this.memberMessage(snapshot, memberId, caller.recordId, input);
        const { message } = saved;
        starts = saved.starts;
        this.liveTurns?.markReported(caller);
        event = message;
        secretaryReplies = new Map((message.xSecretaryMentions ?? []).map(id => [id, 'mention']));
        const handled = snapshot.events.find(row => row.id === message.handledMessageId);
        const replied = message.replyTo
          ? snapshot.events.find(row => row.type === 'message' && row.id === message.replyTo)
          : undefined;
        const mayReplyToHandled = !message.mentions.length && !message.xSecretaryCc?.length &&
          (input.handledMessageId !== undefined || (!secretaryReplies.size && !message.cc?.length));
        const original = replied ?? (mayReplyToHandled ? handled : undefined);
        const author = original && secretaryAuthor(original);
        if (author) {
          const id = author.id ?? snapshot.group.secretaryId;
          if (id && hasGroupSecretary(snapshot.group, id) && !secretaryReplies.has(id)) secretaryReplies.set(id, 'reply');
        }
        return { messageId: message.id, seq: message.seq };
      }
      if (tool === 'ack_message') {
        const { messageId } = input;
        if (!snapshot.events.some(e => e.type === 'message' && e.id === messageId)) throw notFound('Message not found.');
        const sessionId = this.activeMemberSession(snapshot, memberId, caller.recordId);
        if (await this.confirmUnverified(snapshot, messageId, memberId, sessionId) || sessionId) confirmedMember = memberId;
        if (!snapshot.events.some(e => e.type === 'ack' && e.messageId === messageId && e.from === memberId))
          event = await this.store.append(snapshot, { type: 'ack', from: memberId, messageId });
        return { ok: true };
      }
      const beforeCursor = snapshot.cursors[memberId] ?? 0;
      const window = readWindow(snapshot.events, beforeCursor, input.ackSeq, memberId);
      const result = { messages: window.messages, endSeq: window.endSeq };
      if (input.ackSeq === undefined) return result;
      const sessionId = this.delivery.members.currentSessionId(workspaceId, memberId, caller.recordId);
      const messages = new Map(snapshot.events.filter((row): row is Message => row.type === 'message').map(row => [row.id, row]));
      const allDeliveries = [...deliveries(snapshot.events).values()];
      const mustDispatch = (d: Delivery, message: Message) =>
        d.status === 'queued' && (mustDeliverBehindCursor(d.reason) || Boolean(message.attachments?.length));
      let firstBlockedSeq = Infinity;
      for (const d of allDeliveries) {
        const message = messages.get(d.messageId);
        if (d.to === memberId && message && message.seq > beforeCursor && mustDispatch(d, message))
          firstBlockedSeq = Math.min(firstBlockedSeq, message.seq);
      }
      const steerReceipts: Delivery[] = [];
      for (const d of allDeliveries) {
        const message = messages.get(d.messageId);
        if (d.to !== memberId || !message) continue;
        if (d.xSteerSessionId) {
          if (d.status === 'unverified' && d.reason !== 'STEER_SENDING' && d.xSteerSessionId === sessionId
            && message.seq > beforeCursor && message.seq <= window.cursor) steerReceipts.push(d);
          continue;
        }
        if (message.seq <= beforeCursor || message.seq > window.cursor) continue;
        if (d.status !== 'queued' && d.status !== 'unverified') continue;
        if (mustDispatch(d, message)) continue;
        if (d.status === 'unverified' && (d.reason === 'SENDING' || d.reason === 'STEER_SENDING')) continue;
        await this.store.append(snapshot, {
          type: 'delivery', messageId: d.messageId, to: memberId, auto: d.auto, status: 'delivered',
          reason: message.seq > firstBlockedSeq ? 'MEMBER_CONFIRMED' : 'READ_ACKNOWLEDGED',
        });
      }
      if (sessionId && steerReceipts.length) {
        this.delivery.members.clearSoftDeliveryError(workspaceId, memberId, sessionId);
        await this.delivery.confirmSteerReceipts(snapshot, memberId, steerReceipts, 'MEMBER_CONFIRMED');
        confirmedMember = memberId;
      }
      await this.delivery.advanceCursorSafely(snapshot, memberId, window.cursor);
      return result;
    });
    if (confirmedMember) this.delivery.kick(workspaceId, confirmedMember);
    if (event?.type === 'message' || event?.type === 'ack') await this.idleWatch?.notifyActivity(workspaceId, event);
    if (tool === 'send_message') {
      this.delivery.kick(workspaceId);
      if (event?.type === 'message') {
        await this.autoStartMembers(starts);
        void this.onGroupMessage?.(workspaceId, event);
        for (const [id, via] of secretaryReplies ?? []) await this.onSecretaryReply?.(workspaceId, event, id, via);
      }
    }
    return result;
  }
  private async lead(c: RpcCallContext | undefined) {
    const context = await this.member(c);
    if (context.memberId !== context.snapshot.group.leadMemberId) throw forbidden('Only the group lead can manage members.');
    return context;
  }
  private requireLeadConfiguration(group: ProjectGroup, leadId: string) {
    if (group.leadMemberId !== leadId) throw forbidden('Only the group lead can configure this group.');
    requireLeadFullControl(group);
  }

  private async identityBindings() {
    const [{ identities }, { harnesses }, adapters] = await Promise.all([
      this.store.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true }),
      this.store.host.callCapability<{ harnesses: ListedHarness[] }>('hikoo.core', 'harnesses.list', {}),
      this.delivery.members.adapters(),
    ]);
    return { identities, harnesses, adapters };
  }

  private async listIdentities(c: RpcCallContext | undefined) {
    await this.lead(c);
    const { identities, harnesses, adapters } = await this.identityBindings();
    const knownHarnesses = new Map(harnesses.map(harness => [harness.id, harness]));
    const knownAdapters = new Map(adapters.map(adapter => [adapter.targetId, adapter]));
    const savedIds = new Set(identities.flatMap(({ ref }) => ref.identity ? [ref.identity] : []));
    const defaultIds = new Set(identities.flatMap(({ ref }) => ref.harness ? [ref.harness] : []));
    const defaults: ListedIdentity[] = harnesses.filter(({ id }) => !defaultIds.has(id)).map(harness => ({
      id: harness.id, ref: { harness: harness.id }, name: harness.name, default: true, harnessId: harness.id,
      targetId: harness.targetId, model: harness.defaultModel, reasoningEffort: harness.defaultReasoningEffort, issues: [],
    }));
    return { identities: [...identities, ...defaults].map(item => {
      const { id, name, model, reasoningEffort, harnessId } = item;
      const kind = item.ref.harness ? 'harness' : 'identity';
      const harness = harnessId ? knownHarnesses.get(harnessId) : undefined;
      const targetId = harness?.targetId ?? item.targetId;
      const adapter = targetId ? knownAdapters.get(targetId) : undefined;
      const capabilities = adapter && (harness?.capabilities ?? adapter.capabilities);
      const unavailableReason = kind === 'harness' && savedIds.has(id) ? 'A saved identity already uses this ID.'
        : item.pendingSetup || !harnessId ? 'This identity needs a configured harness.'
        : item.issues.some(issue => issue.severity === 'error') ? 'This identity has a configuration error.'
        : !harness?.available || harness.granted === false ? 'The harness is unavailable or unapproved.'
        : !adapter ? 'The harness adapter is inactive.' : undefined;
      return {
        id, kind, default: kind === 'harness', name, harnessId, targetId, model, reasoningEffort,
        available: unavailableReason === undefined, ...(unavailableReason && { unavailableReason }),
        capabilities: { streaming: capabilities?.launch === true && capabilities.dispatchOnly !== true,
          steering: capabilities?.steer === true, openTui: capabilities?.openTui === true, mcp: capabilities?.mcp === true },
      };
    }) };
  }

  private async configureGroup({ patrol, idleWatch, sessionRotation, ...patch }: GroupToolInput<'configure_group'>, c: RpcCallContext | undefined,
    afterReceipt?: AfterGroupReceipt) {
    const { snapshot: { workspaceId }, memberId } = await this.lead(c);
    const save = (onInactiveSaved?: InactiveGroupSaved) => this.store.updateGroup(workspaceId, current => {
      this.requireLeadConfiguration(current, memberId);
      const next = { ...current, ...patch };
      if (patrol) {
        const { memberId: targetId, ...settings } = patrol;
        if (targetId != null && !enabledMembers(current).some(member => member.id === targetId))
          throw invalidArgument('Patrol member must be an enabled group member.', { memberId: targetId });
        next.patrol = { ...current.patrol, ...settings };
        if (targetId !== undefined) next.patrol.memberId = targetId ?? undefined;
      }
      if (idleWatch) {
        if (idleWatch.lanes) validateLaneMembers(current, idleWatch.lanes);
        next.idleWatch = { ...current.idleWatch, ...idleWatch };
      }
      if (sessionRotation) next.sessionRotation = { ...current.sessionRotation, ...sessionRotation };
      return next;
    }, undefined, {
      ...(patch.lifecycle === 'active' && { resumeProgressBy: memberId }),
      beforeWrite: patch.sharedTools === undefined ? undefined : async catalog => validateMemberResources(catalog, { tools: patch.sharedTools }),
      onInactiveSaved,
    });
    const result: Awaited<ReturnType<typeof save>> & Partial<GroupStopResult> = this.applyGroupUpdate && patch.lifecycle && afterReceipt
      ? await this.applyGroupUpdate(workspaceId, save, { memberId, afterReceipt })
      : await save();
    const { group, idleActivityMembers, stopped, failed, pendingStop } = result;
    if (patch.lifecycle && !(this.applyGroupUpdate && afterReceipt)) await this.syncScheduledTasks(workspaceId, patch.lifecycle === 'completed');
    await this.idleWatch?.notifyActivity(workspaceId, undefined, idleActivityMembers);
    this.onGroupChanged?.(workspaceId);
    if (patch.lifecycle === 'active') {
      this.delivery.kick(workspaceId);
      void this.fallback?.reconcile(workspaceId);
    }
    return { workspaceId, group, ...(stopped && { stopped, failed }), ...(pendingStop && { pendingStop }) };
  }

  private async configureMember({ memberId, remove, instructions, permissionMode, identity, ...patch }: GroupToolInput<'configure_member'>, c: RpcCallContext | undefined) {
    const { snapshot: { workspaceId, group }, memberId: leadId } = await this.lead(c);
    requireLeadFullControl(group);
    if (identity !== undefined && memberId === leadId) throw forbidden('组长不能换绑自身席位。');
    if (remove && patch.disabled) throw invalidArgument('remove and disabled are mutually exclusive.');
    if (remove && identity !== undefined) throw invalidArgument('remove and identity are mutually exclusive.');
    if (!remove) {
      return this.updateMember(workspaceId, memberId, { ...patch,
        ...(instructions !== undefined && { instructions: instructions ?? undefined }),
        ...(permissionMode !== undefined && { permissionMode: permissionMode ?? 'inherit' }),
        ...(identity !== undefined && { identity }),
      }, leadId);
    }
    if (memberId === leadId) throw invalidArgument('The group lead cannot remove itself.');
    if (!group.members.some(member => member.id === memberId)) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
    const { stopped } = await this.delivery.stop({ workspaceId, memberId }, { removeBy: leadId });
    await this.idleWatch?.notifyActivity(workspaceId, undefined, [memberId]);
    this.onGroupChanged?.(workspaceId);
    return { memberId, stopped, removed: true };
  }

  private async setIdleWatchLanes({ mode, lanes }: GroupToolInput<'set_idle_watch_lanes'>, c: RpcCallContext | undefined) {
    const { snapshot: { workspaceId }, memberId } = await this.lead(c);
    const { group, idleActivity, idleActivityMembers } = await this.store.updateGroup(workspaceId, current => {
      if (current.leadMemberId !== memberId) throw forbidden('Only the group lead can configure idle-watch lanes.');
      validateLaneMembers(current, lanes);
      const idleWatch = { ...current.idleWatch };
      if (mode !== undefined) idleWatch.mode = mode;
      if (lanes.length) idleWatch.lanes = lanes;
      else delete idleWatch.lanes;
      return { ...current, idleWatch };
    });
    if (idleActivity) await this.idleWatch?.notifyActivity(workspaceId, undefined, idleActivityMembers);
    return { idleWatch: group.idleWatch };
  }

  private async listMembers(c: RpcCallContext | undefined) {
    const { snapshot, memberId } = await this.member(c);
    const hasFallbacks = snapshot.group.fallback || snapshot.group.members.some(member => member.fallbackIdentities?.length || member.fallbackOrigin);
    const [{ workspace }, statuses, worktrees, generations, secretaries, catalog] = await Promise.all([
      this.store.location(snapshot.workspaceId),
      (hasFallbacks ? this.delivery.members.status({ workspaceId: snapshot.workspaceId }) : this.delivery.members.liveStatuses(snapshot)).catch(() =>
        snapshot.group.members.map(m => ({ memberId: m.id, sessionId: undefined, recordId: undefined, warnings: [],
          status: { state: 'unknown' as const, reason: '无法获取实时状态' } }))),
      this.delivery.members.loadMemberWorktrees(snapshot.workspaceId, snapshot.root),
      Promise.all(snapshot.group.members.map(m => this.delivery.members.ownedRecords(snapshot.root, m.id).catch(() => undefined))),
      this.listSecretaries?.(snapshot.group) ?? [],
      snapshot.group.members.some(member => (member.overrideName?.trim() || member.name).includes('{identity}') ||
        (member.permissionMode === undefined && (member.identity || member.fallbackOrigin?.identity)))
        ? readCatalog(this.store.home, ['identity', 'harness']) : undefined,
    ]);
    const byId = new Map(statuses.map(s => [s.memberId, s]));
    const { active: _active, ...idleWatch } = idleSettings(snapshot.group);
    return {
      leadMemberId: snapshot.group.leadMemberId,
      allowNonLeadSecretaryContact: snapshot.group.allowNonLeadSecretaryContact === true,
      secretaries: canContactSecretary(snapshot.group, memberId) ? secretaries
        : secretaries.map(({ mention: _mention, ...secretary }) => ({ ...secretary, contactAllowed: false })),
      idleWatch,
      workspaceRoot: snapshot.root,
      repos: workspace.repos,
      ...(worktrees === null ? { worktreesError: '暂时无法读取挂载 worktree' } : {}),
      members: snapshot.group.members.map((m, index) => {
        const live = byId.get(m.id);
        const state = live?.status.state ?? 'stopped';
        const legacyPermissionMode = m.permissionMode === undefined ? legacyBindingPermissionMode(m, catalog?.resources ?? []) : undefined;
        const history = generations[index];
        const currentIndex = history?.records.findIndex(record => record.id === (live?.recordId ?? history.current)) ?? -1;
        const predecessorRecordId = history && (live?.recordId && currentIndex === -1
          ? history.records.find(record => record.id === history.current)?.id ?? history.records.at(-1)?.id
          : history.records[currentIndex - 1]?.id);
        return {
          id: m.id, name: memberDisplayName(m, resolveMemberIdentityName(m, catalog?.resources ?? [])), role: m.role,
          disabled: m.disabled === true,
          memoryMode: m.memoryMode ?? 'continuous',
          ...(m.identity ? { identity: m.identity } : { harness: m.harness }),
          ...(m.permissionMode !== undefined && { permissionMode: m.permissionMode }),
          ...(legacyPermissionMode !== undefined && { legacyPermissionMode }),
          cwd: m.cwd ?? '.',
          worktrees: worktrees === null ? null : worktrees[m.id] ?? [],
          state,
          active: state === 'starting' || state === 'idle' || state === 'running',
          ...(live && 'fallback' in live && live.fallback ? { fallback: live.fallback } : {}),
          ...(predecessorRecordId ? { predecessorRecordId } : {}),
          ...(live?.status.reason ? { reason: live.status.reason } : {}),
          queued: pendingBatch(snapshot.events, m.id, snapshot.cursors[m.id] ?? 0).pending.length,
        };
      }),
    };
  }
  private async addMember(input: GroupToolInput<'add_member'>, c: RpcCallContext | undefined) {
    const { snapshot: { workspaceId }, memberId: leadId } = await this.lead(c);
    if (isElevatedExecutionPermission(input.permissionMode)) throw forbidden('请由用户审批后授予该执行权限。');
    return this.addMemberInternal(workspaceId, input, current => {
      if (current.leadMemberId !== leadId) throw forbidden('Only the group lead can manage members.');
    });
  }

  async addMemberInternal(workspaceId: string, input: TeamPlanMemberSpec, authorize: (group: ProjectGroup) => void) {
    const { id: newId, name, identity, harness, role, cwd, instructions, tools, fallbackIdentities, permissionMode, memoryMode, worktrees = [] } = input;
    const newMember: ProjectGroupMember = { id: newId, name, identity, harness, role, cwd, instructions, tools, fallbackIdentities, permissionMode, memoryMode };
    const createdWorktrees: { repoId: string; branch: string; path: string }[] = [];
    const { group } = await this.store.updateGroup(workspaceId, current => {
      authorize(current);
      if (current.members.some(m => m.id === newId)) throw alreadyExists('Member ID already exists.');
      return { ...current, members: [...current.members, newMember] };
    }, undefined, {
      beforeWrite: async catalog => {
        validateMemberResources(catalog, newMember);
        if (!worktrees.length) return;
        const { root, workspace } = await this.store.location(workspaceId);
        validateWorktreeRepos(workspace.repos, worktrees);
        const mounted = await listWorkspaceWorktrees(this.store.host, { workspaceId, root });
        for (const { repoId, branch, from } of worktrees) {
          const existing = mounted.find(tree => tree.memberId === newId && tree.repoId === repoId);
          try {
            if (existing) {
              if (existing.branch !== branch) throw failedPrecondition(`工作树已挂载其他分支「${existing.branch}」。`);
              createdWorktrees.push({ repoId, branch, path: existing.path });
              continue;
            }
            const repo = workspace.repos.find(row => row.id === repoId)!;
            const { path } = await createWorkspaceWorktree(this.store.host, {
              workspaceId, root, repo, memberId: newId, branch, from,
            });
            createdWorktrees.push({ repoId, branch, path });
            this.delivery.members.invalidateWorktrees(workspaceId);
          } catch (error) {
            this.delivery.logger.error('Could not prepare a member worktree.', { workspaceId, memberId: newId, repoId, message: String(error) });
            const kept = createdWorktrees.map(tree => tree.repoId).join('、');
            const reason = existing ? `工作树已挂载其他分支「${existing.branch}」` : '未能准备工作树';
            const message = `仓库「${repoId}」的分支「${branch}」${reason}${kept ? `（已保留工作树：${kept}）` : ''}。`;
            const fault = isVortexError(error) ? error : fromJsonRpcError(toJsonRpcError(error));
            throw new VortexError(fault.code, message, fault.details);
          }
        }
      },
    });
    await this.idleWatch?.notifyActivity(workspaceId, undefined, [newId]);
    this.onGroupChanged?.(workspaceId);
    let started: { id: string; status: unknown } | undefined;
    if (input.start !== false) {
      const opened = await this.delivery.members.start({ workspaceId, memberId: newId });
      this.delivery.kick(workspaceId);
      started = { id: opened.id, status: opened.status };
    }
    return { member: group.members.find(m => m.id === newId)!, worktrees: createdWorktrees, started: Boolean(started), ...(started ? { session: started } : {}) };
  }
  private async updateMember(workspaceId: string, memberId: string, { identity, ...patch }: Omit<MemberPatch, 'harness'>, leadId?: string) {
    let bindingChanges: string[] = [];
    const reassign = identity !== undefined;
    const result = await this.store.updateGroup(
      workspaceId,
      async current => {
        if (leadId !== undefined) this.requireLeadConfiguration(current, leadId);
        const target = current.members.find(m => m.id === memberId);
        if (!target) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
        if (leadId !== undefined && patch.permissionMode !== undefined) {
          if (memberId === leadId) throw forbidden('组长不能修改自身席位的执行权限。');
          if (isElevatedExecutionPermission(patch.permissionMode)) throw forbidden('请由用户审批后授予该执行权限。');
        }
        if (patch.disabled && memberId === current.leadMemberId) {
          throw invalidArgument('The group lead cannot be disabled.');
        }
        if (identity === undefined) return patchGroupMember(current, memberId, patch);
        if (memberId === current.leadMemberId) throw forbidden('组长不能换绑自身席位。');
        if (patch.fallbackIdentities?.includes(identity)) {
          throw invalidArgument('备选身份不能包含席位的原身份。', { code: 'FALLBACK_SELF_IDENTITY', memberId, identity });
        }
        const { resources } = await readCatalog(this.store.home, ['identity', 'harness']);
        const ref = resolveFallbackRef(resources, identity);
        return patchGroupMember(current, memberId, { ...patch, identity: ref.identity, harness: ref.harness,
          permissionMode: patch.permissionMode ?? target.permissionMode ?? legacyBindingPermissionMode(target, resources) ?? 'inherit',
          fallbackIdentities: patch.fallbackIdentities ?? target.fallbackIdentities?.filter(id => id !== identity),
        });
      },
      patch.disabled !== true ? undefined : async ({ snapshot, newlyDisabled }) => {
        if (newlyDisabled.includes(memberId)) {
          await this.delivery.failQueuedForMember(snapshot, memberId, 'MEMBER_DISABLED');
        }
      },
      {
        clearFallbackMemberIds: reassign ? new Set([memberId]) : undefined,
        beforeWrite: reassign || (leadId !== undefined && (patch.disabled === false || patch.tools !== undefined))
          ? async (catalog, group) => {
            const member = group.members.find(m => m.id === memberId)!;
            validateMemberResources(catalog, member);
            if (identity === undefined) return;
            const ref = resolveFallbackRef(catalog.resources, identity);
            if (ref.identity !== member.identity || ref.harness !== member.harness)
              throw conflict('身份目录已变更，请重新选择身份。');
            const { identities, harnesses, adapters } = await this.identityBindings();
            const unavailable = await unavailableFallbackBindings(this.store.host, identities, harnesses);
            const adapterTargets = new Set(adapters.map(adapter => adapter.targetId));
            const { harness } = resolveIdentity(catalog.resources, ref, {}, true);
            const selectedTools = memberTools(group, member);
            const listedIdentity = ref.harness !== undefined || identities.some(row => row.ref.identity === identity && row.harnessId === harness?.id);
            if (!listedIdentity || !harness || !harnesses.some(row => row.id === harness.id && row.targetId === harness.targetId) ||
                !resolveChainUsability(member, catalog, adapterTargets, unavailable, selectedTools).currentAvailable) {
              throw failedPrecondition('所选身份或引擎不可用。');
            }
            if (adapters.find(row => row.targetId === harness.targetId)?.capabilities?.mcp !== true) {
              const { tools } = resolveIdentity(catalog.resources, ref, { tools: selectedTools });
              const mcpTools = tools.flatMap(({ tool }) => tool.kind === 'mcp' ? [tool.targetId] : []);
              if (mcpTools.length) throw notSupported(`引擎 ${harness.targetId} 不支持 MCP 服务。`, {
                code: 'ADAPTER_MCP_UNSUPPORTED', targetId: harness.targetId, tools: mcpTools,
              });
            }
          } : undefined,
        stageBindings: !reassign && patch.permissionMode === undefined ? undefined : async (project, group, catalog) => {
          const members = this.delivery.members;
          const session = reassign ? await members.find(workspaceId, memberId, undefined, project.root) : undefined;
          const target = reassign ? { memberId, sessionId: session?.id, requireIdle: true } : undefined;
          const { memberIds, rollback } = await members.stageBindingChanges(project, group, catalog, target);
          bindingChanges = memberIds;
          return rollback;
        },
      },
    );
    const stopped = patch.disabled === true && (await this.delivery.stop({ workspaceId, memberId }, { disabledOrRemovedOnly: true })).stopped;
    for (const memberId of bindingChanges) {
      await this.delivery.members.rebind(workspaceId, memberId);
      this.delivery.kick(workspaceId, memberId);
    }
    if (result.idleActivity) await this.idleWatch?.notifyActivity(workspaceId, undefined, result.idleActivityMembers);
    this.onGroupChanged?.(workspaceId);
    if (patch.fallbackIdentities !== undefined) void this.fallback?.reconcile(workspaceId, memberId);
    return { member: result.group.members.find(m => m.id === memberId)!, stopped };
  }

  async setMemberDisabled(workspaceId: string, memberId: string, disabled: boolean) {
    const { stopped } = await this.updateMember(workspaceId, memberId, { disabled });
    return { memberId, disabled, stopped };
  }
  async applyMemberPatch(project: Project, memberId: string, patch: Pick<MemberPatch, 'permissionMode'>) {
    const group = patchGroupMember(project.group, memberId, patch);
    await writeGroup(project.root, group);
    this.store.invalidateGroupBindings();
    this.store.changed(project.workspaceId, { groupChanged: true });
  }

  private async manageWorktree(input: GroupToolInput<'manage_worktree'>, caller: RpcCallContext | undefined) {
    const { snapshot, memberId } = await this.member(caller);
    const { workspaceId, root } = snapshot;
    const location = { workspaceId, root };
    const targetId = input.memberId ?? memberId;
    if (targetId !== memberId && memberId !== snapshot.group.leadMemberId)
      throw forbidden('只有项目组负责人可以操作其他成员的工作树。');
    if (!snapshot.group.members.some(member => member.id === targetId))
      throw notFound('未找到指定成员。', { code: 'MEMBER_NOT_FOUND' });
    if (input.action === 'list') {
      const worktrees = (await listWorkspaceWorktrees(this.store.host, location))
        .filter(row => targetId === row.memberId && (!input.repoId || input.repoId === row.repoId))
        .map(row => ({ memberId: row.memberId, repoId: row.repoId, branch: row.branch, path: row.path,
          relativePath: relative(root, row.path), changes: row.changes.length }));
      return { action: 'list', worktrees };
    }
    const actor = snapshot.group.members.find(member => member.id === memberId)!;
    const { resources } = await readCatalog(this.store.home, ['identity', 'harness']);
    if (resolveEffectivePermissionMode(actor.permissionMode, legacyBindingPermissionMode(actor, resources)) === 'read-only')
      throw forbidden('只读席位仅可查看工作树。');
    const { workspace } = await this.store.location(workspaceId);
    const repo = workspace.repos.find(repo => repo.id === input.repoId);
    if (!repo) throw notFound('未找到指定工作区仓库。');
    this.store.requireGroupAvailable(workspaceId);
    const result = await (input.action === 'create'
      ? createWorkspaceWorktree(this.store.host, { ...location, repo, memberId: targetId, branch: input.branch,
        from: input.from, clonePaths: workspace.defaultClonePaths })
      : removeWorkspaceWorktree(this.store.host, location, targetId, repo.id));
    this.delivery.members.invalidateWorktrees(workspaceId);
    this.store.changed(workspaceId, { groupChanged: true });
    return 'path' in result ? { action: 'create', worktree: { path: result.path, memberId: targetId, repoId: repo.id,
      branch: input.action === 'create' ? input.branch : undefined, relativePath: relative(root, result.path) } }
      : { action: 'remove', removed: true, memberId: targetId, repoId: repo.id };
  }
  private async startMember(input: GroupToolInput<'start_member'>, c: RpcCallContext | undefined) {
    const { snapshot, memberId: leadId } = await this.lead(c);
    const targetId = input.memberId;
    const target = snapshot.group.members.find(m => m.id === targetId);
    if (!target) throw notFound('Member not found.');
    if (target.disabled === true) {
      if (input.enable !== true) {
        throw failedPrecondition('Member is disabled. Pass enable: true to re-enable and start.', { code: 'MEMBER_DISABLED', memberId: targetId });
      }
      await this.updateMember(snapshot.workspaceId, targetId, { disabled: false }, leadId);
    }
    await this.idleWatch?.notifyActivity(snapshot.workspaceId, undefined, [targetId]);
    this.cancelDeferredLeadStart(snapshot.workspaceId, targetId);
    const opened = await this.delivery.members.start({ workspaceId: snapshot.workspaceId, memberId: targetId });
    this.delivery.kick(snapshot.workspaceId);
    return { memberId: targetId, sessionId: opened.id, status: opened.status, ...(target.disabled === true ? { enabled: true } : {}) };
  }
  private async stopMember(input: GroupToolInput<'stop_member'>, c: RpcCallContext | undefined) {
    const { snapshot, memberId: leadId } = await this.lead(c);
    const targetId = input.memberId;
    if (input.remove === true && input.disable === true) throw invalidArgument('remove and disable are mutually exclusive.');
    if (targetId === snapshot.group.leadMemberId) {
      throw invalidArgument(input.disable === true ? 'The group lead cannot be disabled.' : 'The group lead cannot stop or remove itself.');
    }
    if (!snapshot.group.members.some(m => m.id === targetId)) throw notFound('Member not found.');
    if (input.disable === true) {
      await this.updateMember(snapshot.workspaceId, targetId, { disabled: true }, leadId);
      return { memberId: targetId, stopped: true, disabled: true, removed: false };
    }
    await this.delivery.stop({ workspaceId: snapshot.workspaceId, memberId: targetId }, input.remove === true ? { removeBy: leadId } : undefined);
    await this.idleWatch?.notifyActivity(snapshot.workspaceId, undefined, [targetId]);
    if (input.remove === true) this.onGroupChanged?.(snapshot.workspaceId);
    return { memberId: targetId, stopped: true, removed: input.remove === true };
  }
  async restart(input: MemberRestartInput, requesterId?: string, options?: MemberRestartOptions) {
    const { handoff, ...result } = await this.delivery.members.restart(input, requesterId, options);
    if (handoff) void this.onGroupMessage?.(input.workspaceId, handoff);
    await this.idleWatch?.notifyActivity(input.workspaceId, undefined, [input.memberId]);
    this.delivery.kick(input.workspaceId, input.memberId);
    return result;
  }
  private activeMemberSession(snapshot: Snapshot, memberId: string, recordId: string) {
    const { workspaceId } = snapshot, { members } = this.delivery;
    const sessionId = members.currentSessionId(workspaceId, memberId, recordId);
    if (sessionId) members.clearSoftDeliveryError(workspaceId, memberId, sessionId, true);
    return sessionId;
  }

  private async confirmUnverified(snapshot: Snapshot, messageId: string, memberId: string, sessionId?: string) {
    const previous = deliveries(snapshot.events).get(pair(messageId, memberId));
    if (previous?.status !== 'unverified') return;
    if (previous.xSteerSessionId) {
      if (previous.xSteerSessionId !== sessionId) return;
      await this.delivery.confirmSteerReceipts(snapshot, memberId, [previous], 'MEMBER_CONFIRMED');
      return true;
    }
    await this.store.append(snapshot, {
      type: 'delivery', messageId, to: memberId, auto: previous.auto, status: 'delivered', reason: 'MEMBER_CONFIRMED',
    });
    return true;
  }
  private async memberMessage(snapshot: Snapshot, from: string, recordId: string, p: GroupToolInput<'send_message'>) {
    const { group } = snapshot;
    const mentionTargets = parseGroupTargets(p.mentions, group, 'mentions', from);
    const ccTargets = parseGroupTargets(p.cc, group, 'cc', from);
    const { content, preamble, parts, partTargets } = composeMessage(p, snapshot.group.members);
    const explicitHandled = p.handledMessageId !== undefined;
    const patrol = patrolSettings(snapshot.group);
    const handled = !explicitHandled
      ? (lastHandled(snapshot.events, from) ?? (patrol.enabled && patrol.targetId === from ? lastValidRoot(snapshot.events) : undefined))
      : snapshot.events.find((e): e is Message => e.type === 'message' && e.id === p.handledMessageId);
    if (!handled || !snapshot.events.some(e => isValidRoot(e, handled.rootUserMessageId)))
      throw invalidArgument('A handled user message or idle reminder is required.');
    const target = this.replyTarget(p.replyTo, snapshot);
    const { memberIds, secretaryIds } = mentionTargets;
    const mentions = [...new Set([...memberIds, ...partTargets])];
    const deliveredSet = new Set(mentions);
    if (target && !secretaryAuthor(target) && target.from !== from && snapshot.group.members.some(m => m.id === target.from && m.disabled !== true)) {
      deliveredSet.add(target.from);
    }
    const cc = ccTargets.memberIds.filter(memberId => memberId !== from && !deliveredSet.has(memberId));
    const secretaryCc = ccTargets.secretaryIds.filter(id => !secretaryIds.includes(id));
    const xAuthorSnapshot = await this.delivery.members.authorSnapshot(snapshot, from, recordId);
    const sessionId = this.activeMemberSession(snapshot, from, recordId);
    if (explicitHandled) await this.confirmUnverified(snapshot, handled.id, from, sessionId);
    else if (sessionId) await this.delivery.advanceUnverifiedSteerCursor(snapshot, from, sessionId);
    const draft: Message = {
      type: 'message', id: randomUUID(), seq: 0, ts: '', from, text: content, mentions,
      xAuthorSnapshot,
      ...(secretaryIds.length ? { xSecretaryMentions: secretaryIds } : {}),
      ...(secretaryCc.length ? { xSecretaryCc: secretaryCc } : {}),
      ...(cc.length ? { cc } : {}),
      ...(target ? { replyTo: target.id } : {}),
      ...(preamble ? { preamble } : {}),
      ...(parts ? { parts } : {}),
      rootUserMessageId: handled.rootUserMessageId, handledMessageId: handled.id,
    };
    const intents = route(snapshot.events, snapshot.group, draft).deliveries;
    const { message } = await this.appendMessage(snapshot, draft, undefined, intents);
    return { message, starts: this.queueAutoStarts(snapshot, message, intents) };
  }
  async resend(p: Document) {
    const workspaceId = id(p.workspaceId), to = id(p.to), messageId = text(p.messageId, 'messageId');
    const result = await this.store.queue.run(workspaceId, async () => {
      const snapshot = await this.store.snapshot(workspaceId), previous = deliveries(snapshot.events).get(pair(messageId, to));
      const message = snapshot.events.find(row => row.type === 'message' && row.id === messageId);
      const retryable = previous?.status === 'failed' && message?.kind !== 'steer' && !isIdleReminderCancelled(previous.reason)
        && ![USER_QUEUE_CANCELLED, 'MEMBER_DISABLED', 'STEER_TURN_ENDED', 'STEER_UNSUPPORTED'].includes(previous.reason ?? '');
      if (!message || !previous || (previous.status !== 'unverified' && !retryable))
        throw invalidArgument('This delivery cannot be resent.');
      const target = snapshot.group.members.find(m => m.id === to);
      if (!target) throw notFound('Member not found.');
      if (target.disabled === true) throw failedPrecondition('Member is disabled.', { code: 'MEMBER_DISABLED', memberId: to });
      const uncertain = previous.status === 'unverified' || previous.xTurnId
        || previous.reason === 'Turn interrupted.' || previous.reason?.endsWith(': 无法确认送达');
      if (uncertain && p.confirmUncertain !== true)
        throw failedPrecondition('该消息可能已送达。请确认重复执行风险后再发送。', { code: 'RESEND_CONFIRMATION_REQUIRED' });
      const { quota, members } = this.delivery;
      if (quota) {
        const [catalog, session] = await Promise.all([readCatalog(this.store.home, ['identity', 'harness', 'gateway']),
          members.find(workspaceId, to, undefined, snapshot.root).catch(() => undefined)]);
        if (await scopedExhausted(quota, memberRef(target), catalog, session, quota.bucketedTargets()))
          throw failedPrecondition('该成员当前额度已耗尽，请更换身份或等待额度恢复后再重试。', { code: 'QUOTA_EXHAUSTED' });
      }
      const key = members.key(workspaceId, to);
      if (this.delivery.sending.has(key) || this.delivery.steering.has(key)) throw busy('Delivery is still in progress.');
      await this.store.append(snapshot, { type: 'delivery', messageId, to, auto: previous.auto, status: 'queued', reason: 'USER_REQUESTED_RESEND' });
      return { queued: true };
    });
    await this.idleWatch?.notifyActivity(workspaceId, undefined, [to]);
    this.delivery.kick(workspaceId); return result;
  }

  private async queuedUserMessage({ workspaceId, messageId, to }: { workspaceId: string; messageId: string; to?: string }) {
    const snapshot = await this.store.snapshot(workspaceId);
    const message = snapshot.events.find((event): event is Message => event.type === 'message' && event.id === messageId);
    if (message?.from !== 'user') throw conflict('这条消息无法从用户队列操作。');
    const latest = [...deliveries(snapshot.events).values()];
    const recipients = latest.filter(row => row.messageId === messageId && (to === undefined || row.to === to) && row.status === 'queued');
    if (!recipients.length) throw conflict('这条消息已发送或已撤回，请刷新排队状态。');
    return { snapshot, message, latest, recipients };
  }

  async promoteQueued(input: { workspaceId: string; messageId: string; to?: string }) {
    const { workspaceId, messageId } = input;
    const { receipts, starts } = await this.store.queue.run(workspaceId, async () => {
      const { snapshot, message, latest, recipients } = await this.queuedUserMessage(input);
      if (!isActiveGroup(snapshot)) throw failedPrecondition('请先恢复项目组再发送排队消息。');
      return this.delivery.withInterruptTargets(snapshot, recipients.map(row => row.to), undefined, async targets => {
        const recipientIds = new Set(recipients.map(row => row.to));
        for (const row of latest) if (recipientIds.has(row.to) && row.status === 'queued' && row.reason === USER_INTERRUPT_QUEUED && row.messageId !== messageId)
          await this.store.append(snapshot, { type: 'delivery', messageId: row.messageId, to: row.to, auto: row.auto, status: 'queued', reason: USER_QUEUED });
        for (const row of recipients)
          await this.store.append(snapshot, { type: 'delivery', messageId, to: row.to, auto: row.auto, status: 'queued', reason: USER_INTERRUPT_QUEUED });
        this.store.changed(workspaceId, { chatChanged: true });
        return { starts: this.queueAutoStarts(snapshot, message, recipients, true),
          receipts: targets.map(({ memberId, sessionId }) => this.delivery.interruptQueuedTurn(workspaceId, memberId, sessionId)) };
      });
    });
    await this.autoStartMembers(starts);
    const interrupted = (await Promise.all(receipts)).some(memberId => memberId !== undefined);
    return { promoted: true, interrupted };
  }

  cancelQueued(input: { workspaceId: string; messageId: string; to?: string }) {
    return this.store.queue.run(input.workspaceId, async () => {
      const { snapshot, message, recipients } = await this.queuedUserMessage(input);
      const mentions = recipients.map(row => row.to);
      const affected = new Set(mentions);
      for (const row of recipients)
        await this.store.append(snapshot, { type: 'delivery', messageId: message.id, to: row.to, auto: false, status: 'failed', reason: USER_QUEUE_CANCELLED });
      this.store.changed(input.workspaceId, { chatChanged: true });
      const recipientParts = message.parts?.flatMap(part => {
        const to = part.to.filter(id => affected.has(id));
        return to.length ? [{ ...part, to }] : [];
      });
      const parts = recipientParts?.length ? recipientParts : undefined;
      const reply = snapshot.events.find((event): event is Message => event.type === 'message' && event.id === message.replyTo);
      const outsideReply = reply && snapshot.group.members.some(member => member.id === reply.from) && !affected.has(reply.from);
      const excerpt = outsideReply ? reply.text.trim().slice(0, 2000) : '';
      return { message: { ...message, mentions, parts, replyTo: outsideReply ? undefined : message.replyTo,
        ...(outsideReply && excerpt && !message.quotes?.length && { quotes: [{ messageId: reply.id, seq: reply.seq, author: reply.from, excerpt }] }),
        text: parts ? message.preamble ?? '' : message.xAttachmentOnly || message.xQuoteOnly ? '' : projectMessageText(message, mentions[0]) } };
    });
  }
}
