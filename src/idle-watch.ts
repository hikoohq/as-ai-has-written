import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isVortexError, notFound, type PluginLogger } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readGroup, workspacePaths, type Document, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { readJsonFile, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { deliveryKey, type ChatEventLog, type IndexedEvent, type ReadChatEvent } from './chat-events.js';
import { DeliveryQueue } from './delivery.js';
import { isOnline } from './members.js';
import { readProgress, type ProgressDocument } from './progress.js';
import { scopedExhausted, scopedQuota } from './quota.js';
import { decideFallback } from './fallback.js';
import { IDLE_REMINDER_CANCELLED, IDLE_WATCH_LEAD, idleWatchNotice, isIdleReminderCancelled, memberDisplayName, memberRef, type Message } from './rules.js';
import { GroupStore, enabledMembers, groupDocument, id, idleSettings, patrolSettings, text, type EventInput, type Project, type ProjectGroupMember } from './store.js';

const MINUTE = 60_000;
type Recipient = 'user' | 'secretary';
type IdleAlertSource = 'unconfigured' | 'secretary-failed' | 'secretary-escalated';
type AlertDetails = { source?: IdleAlertSource; summary?: string; blockedSummary?: string; secretaryId?: string };
type ActivityEvent = Message | Extract<GroupEvent, { type: 'ack' }>;
type DeliveryRow = Extract<IndexedEvent, { type: 'delivery' }>;
type IdleSnapshot = Project & { endSeq: number; lastNonL2Seq: number };
type SessionSample = {
  sessions: Awaited<ReturnType<DeliveryQueue['members']['listSessions']>>;
  versions: ReadonlyMap<string, number>;
};
type MemberStates = Awaited<ReturnType<DeliveryQueue['members']['liveStatuses']>>;
interface IdleClock {
  cycleId: string;
  idleSinceMs: number;
  startSeq: number;
}
interface Cycle extends IdleClock, AlertDetails {
  leadReminderId: string | null;
  leadNotifiedAt: number | null;
  escalatedId: string | null;
  escalatedAt: number | null;
  recipient: Recipient | null;
  userAlertDismissedAt: number | null;
}
export interface Escalation {
  workspaceId: string;
  groupName: string;
  escalatedId: string;
  idleSinceMs: number;
  escalateMinutes: number;
  blockedSummary?: string;
  stalled?: boolean;
  secretaryId?: string;
}
export interface IdleAlert extends Escalation, AlertDetails { escalatedAt: number }
export type EscalationDecision = { accepted: false } | { accepted: true; start: () => void };
type EscalationNotice = { groupName: string; escalatedId: string; summary?: string; secretaryId?: string };
interface Options {
  intervalMs?: number;
  stalledMinutes?: number;
  onEscalateToSecretary?: (escalation: Escalation) => Promise<EscalationDecision>;
  wasPatrolDeliveredSince?: (workspaceId: string, sinceMs: number) => boolean;
  onSnapshot?: (snapshot: IdleSnapshot, states: ReadonlyArray<{ memberId: string; status: { state: string; reason?: string } }>, escalatedToL2: boolean) => void;
  onCompleted?: (workspaceId: string) => Promise<void>;
  onUserAlert?: (workspaceId: string, alert?: EscalationNotice, scope?: string) => void;
}
type Stalled = { sinceMs: number; highestQueuedSeq: number; leadNotifiedSeq?: number; leadNotifiedAt?: number;
  escalatedSeq?: number; escalatedId?: string; secretaryId?: string; summary?: string; escalatedToUser?: true;
  leadAlert?: { seq: number; summary: string } };
type LaneCycle = IdleClock & { memberIds: string[]; reminderCount?: number; lastRemindedAt?: number };
type LaneCycles = Record<string, LaneCycle>;
type LaneScan = { root: string; since: number; endSeq: number; global: number; byMember: Map<string, number>; groupKey: string };
type IdleState = { cycle: Cycle | null; stalled: Record<string, Stalled>; lanes: LaneCycles };

function activeSecretaryStall(stalled: IdleState['stalled'], escalatedId: string, secretaryId: string) {
  return Object.values(stalled).find(item => item.escalatedId === escalatedId &&
    item.escalatedSeq === item.highestQueuedSeq && item.secretaryId === secretaryId);
}
type StalledEscalation = { memberId: string; highest: number; reminderId: string; escalation: Escalation & { blockedSummary: string } };
type CheckAction = { completed?: boolean; kick?: boolean; escalation?: Escalation; cycleId?: string; stalledEscalations?: StalledEscalation[] };

function stalledReminderInput(reminderId: string, summary: string, to?: string): EventInput {
  return { type: 'message', from: 'system',
    text: `成员投递滞留 · ${summary}。${to ? '请组长拉起该成员或接棒处理。' : '请启动负责人或更换承接成员。'}`, mentions: to ? [to] : [],
    rootUserMessageId: reminderId, xIdleWatch: { cycleId: reminderId, level: 1 } };
}

const BLOCKED_STATE_LABELS: Record<string, string> = {
  exited: '已退出',
  error: '出错了',
  unknown: '状态待确认',
  stopped: '未启动',
};

function clipReason(reason: string | undefined): string | undefined {
  const clean = reason?.replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > 80 ? clean.slice(0, 80) + '…' : clean;
}

function formatBlockedSummary(
  members: readonly ProjectGroupMember[],
  byId: ReadonlyMap<string, { status: { state: string; reason?: string } }>,
  queuedCounts: ReadonlyMap<string, number>,
  quotaExhaustedIds: ReadonlySet<string>,
): string | undefined {
  const items: string[] = [];
  for (const member of members) {
    const status = byId.get(member.id)?.status;
    if (!status) continue;
    const queued = queuedCounts.get(member.id) ?? 0;
    const isAbnormal = status.state === 'exited' || status.state === 'error' || status.state === 'unknown';
    const isStoppedBlocked = status.state === 'stopped' && queued > 0;
    const exhausted = quotaExhaustedIds.has(member.id);
    if (!isAbnormal && !isStoppedBlocked && !exhausted) continue;
    const parts = [exhausted ? '额度耗尽' : BLOCKED_STATE_LABELS[status.state] ?? status.state];
    if (queued > 0) parts.push(`${queued} 条待投递`);
    const reason = isAbnormal ? clipReason(status.reason) : undefined;
    if (reason) parts.push(reason);
    items.push(`${memberDisplayName(member)}（${parts.join('，')}）`);
  }
  return items.length ? `异常/受阻成员：${items.join('、')}` : undefined;
}

const file = (root: string) => join(dirname(workspacePaths(root).events), 'idle-watch.json');
async function readIdleState(root: string): Promise<IdleState> {
  const { stalled = {}, lanes = {}, ...cycle } =
    await readJsonFile<(Partial<Cycle> & Partial<Omit<IdleState, 'cycle'>>) | null>(file(root), null) ?? {};
  return { cycle: cycle.cycleId ? cycle as Cycle : null, stalled, lanes };
}
// Keep the existing flat cycle fields on disk. Every update runs in the store queue.
async function saveIdleState(root: string, patch: Partial<IdleState>) {
  const { cycle, stalled, lanes } = { ...await readIdleState(root), ...patch };
  const state = { ...cycle, ...(Object.keys(stalled).length ? { stalled } : {}), ...(Object.keys(lanes).length ? { lanes } : {}) };
  await writeJsonAtomic(file(root), Object.keys(state).length ? state : null);
}
const laneReminderId = (lane: LaneCycle, round = 1) => lane.cycleId + '-lead' + (round === 1 ? '' : '-' + round);

function laneReminderState(log: ChatEventLog<IndexedEvent>, lane: LaneCycle, lead: string, activeReminders?: ReadonlySet<string>) {
  let sentCount = 0, latestReceived = false, latestPending = false, latestTs: number | undefined;
  for (;;) {
    const messageId = laneReminderId(lane, sentCount + 1), message = log.messageHeader(messageId);
    if (!message) break;
    const receipt = log.latestDeliveries.get(deliveryKey(messageId, lead));
    sentCount++;
    latestReceived = receipt !== undefined;
    latestPending = receipt?.status === 'queued' || (receipt?.status === 'unverified' && receipt.reason === 'SENDING')
      || activeReminders?.has(messageId) === true;
    const ts = Date.parse(message.ts ?? '');
    latestTs = Number.isFinite(ts) ? ts : undefined;
  }
  return { sentCount, latestReceived, latestPending, latestTs };
}

function configuredLanes(settings: ReturnType<typeof idleSettings>, members: readonly ProjectGroupMember[]) {
  const enabled = new Set(members.map(member => member.id));
  return new Map((settings.active && settings.mode === 'lanes' ? settings.lanes : []).map(lane =>
    [lane.id, { ...lane, memberIds: lane.memberIds.filter(memberId => enabled.has(memberId)).sort() }]));
}

function idleEvents(log: ChatEventLog<IndexedEvent>, read: ReadChatEvent) {
  const message = async (messageId: string) => {
    const row = log.messageHeader(messageId);
    if (row) return await read(row) as Message;
  };
  const readNotice = async (row: IndexedEvent) => {
    const message = await read(row) as Message;
    const notice = idleWatchNotice(message);
    if (notice) return { message, notice };
  };
  const notices = new Map<string, ReturnType<typeof readNotice>>();
  const notice = (messageId: string) => {
    const cached = notices.get(messageId);
    if (cached) return cached;
    const row = log.messageHeader(messageId);
    if (row?.from !== 'system') return;
    const pending = readNotice(row);
    notices.set(messageId, pending);
    return pending;
  };
  return { log, message, notice, read };
}

type IdleEvents = ReturnType<typeof idleEvents>;

async function pureAcknowledgement(events: IdleEvents, event: IndexedEvent | ActivityEvent,
  reminderId: string | undefined, lead: string) {
  if (!reminderId || event.type === 'delivery' || event.from !== lead) return false;
  if (event.type === 'ack') return event.messageId === reminderId;
  if (event.handledMessageId !== reminderId) return false;
  const message = 'mentions' in event ? event as Message : await events.message(event.id);
  return message?.mentions.length === 0 && !message.xSecretaryMentions?.length && (message.replyTo === undefined || message.replyTo === reminderId);
}

async function isReminderEvent(events: IdleEvents, event: IndexedEvent | ActivityEvent, lead: string) {
  if (event.type === 'delivery') return event.reason !== 'USER_REQUESTED_RESEND' && Boolean(await events.notice(event.messageId));
  if (event.type === 'message' && await events.notice(event.id)) return true;
  const handled = event.type === 'ack' ? event.messageId : event.handledMessageId;
  return handled !== undefined && Boolean(await events.notice(handled)) && await pureAcknowledgement(events, event, handled, lead);
}

function laneTargets(project: Project, event: Message | { type: 'ack'; from: string }, events: IdleEvents,
  memberIds: readonly string[] = []) {
  if (event.type === 'ack') return [event.from, ...memberIds];
  const targets = [...memberIds, ...event.mentions, ...(event.parts?.flatMap(part => part.to) ?? [])];
  const replyAuthor = event.replyTo && events.log.messageHeader(event.replyTo)?.from;
  if (replyAuthor && project.group.members.some(member => member.id === replyAuthor && member.disabled !== true)) targets.push(replyAuthor);
  if (event.from === 'user') return targets.length ? targets : undefined;
  return [event.from, ...targets];
}

async function inspectNotices(project: Project, cycle: Cycle | null, events: IdleEvents, laneMode: boolean) {
  const recent = cycle ? events.log.after(cycle.startSeq) : [];
  let lead: Message | undefined, escalated: { message: Message; recipient: Recipient; secretaryId?: string } | undefined;
  for (const row of recent) {
    if (row.type !== 'message' || row.from !== 'system') continue;
    const result = await events.notice(row.id);
    if (!result || result.notice.cycleId !== cycle?.cycleId) continue;
    const { message, notice } = result;
    if (notice.level === 1) lead = message;
    else escalated = { message, recipient: notice.recipient, secretaryId: notice.secretaryId };
  }
  const { leadMemberId } = project.group;
  const leadDelivery = lead && events.log.latestDeliveries.get(deliveryKey(lead.id, lead.mentions[0] ?? leadMemberId));
  let didWork = !!(lead && lead.mentions[0] !== leadMemberId) || isIdleReminderCancelled(leadDelivery?.reason);
  for (const row of recent) {
    if (didWork) break;
    if (row.id === lead?.id || row.id === escalated?.message.id) continue;
    if (laneMode && await isReminderEvent(events, row, leadMemberId)) continue;
    didWork = row.type === 'delivery'
      ? row.messageId !== lead?.id || row.to !== leadMemberId || row.reason === 'USER_REQUESTED_RESEND'
      : !await pureAcknowledgement(events, row, lead?.id, leadMemberId);
  }
  return { lead, escalated, leadDelivery, didWork };
}

async function snapshotOf(project: Project, events: IdleEvents, readPatrolTail: boolean): Promise<IdleSnapshot> {
  const rows = events.log.events, endSeq = rows.at(-1)?.seq ?? 0;
  let index = rows.length - 1;
  if (readPatrolTail) {
    while (index >= 0) {
      const row = rows[index];
      if (row.type !== 'message' || row.from !== 'system' || (await events.notice(row.id))?.notice.level !== 2) break;
      index--;
    }
  }
  return { ...project, endSeq, lastNonL2Seq: rows[index]?.seq ?? 0 };
}

export class IdleWatcher {
  private readonly inFlight = new Set<string>();
  private readonly laneScans = new Map<string, LaneScan>();
  private readonly userAlerts = new Map<string, string>();
  private readonly additionalAlerts = new Map<string, Map<string, EscalationNotice>>();
  private readonly lastErrors = new Map<string | undefined, { message: string; seenDuringCheck: boolean }>();
  private readonly timer: NodeJS.Timeout;
  private closed = false;

  constructor(readonly store: GroupStore, readonly delivery: DeliveryQueue, readonly logger: PluginLogger, private readonly options: Options = {}) {
    this.timer = setInterval(() => this.sweep(), options.intervalMs ?? 15_000);
    this.timer.unref();
    this.sweep();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.laneScans.clear();
    this.lastErrors.clear();
  }

  forget(workspaceId: string) {
    this.lastErrors.delete(workspaceId);
    this.clearScan(workspaceId);
  }

  private clearScan(workspaceId: string) {
    this.laneScans.delete(workspaceId);
    if (this.userAlerts.delete(workspaceId)) this.options.onUserAlert?.(workspaceId);
    for (const scope of this.additionalAlerts.get(workspaceId)?.keys() ?? []) this.setAdditionalAlert(workspaceId, scope);
  }

  private syncUserAlert({ workspaceId, group }: Pick<Project, 'workspaceId' | 'group'>, cycle: Cycle | null) {
    const escalatedId = cycle?.recipient && cycle.userAlertDismissedAt === null ? cycle.escalatedId : null;
    if (escalatedId && cycle) {
      const secretaryId = cycle.source === 'secretary-escalated' ? cycle.secretaryId : undefined;
      const fingerprint = secretaryId ? escalatedId + ':secretary' : escalatedId;
      if (this.userAlerts.get(workspaceId) === fingerprint) return;
      this.userAlerts.set(workspaceId, fingerprint);
      this.options.onUserAlert?.(workspaceId, { groupName: group.name, escalatedId, summary: cycle.summary ?? cycle.blockedSummary,
        ...(secretaryId && { secretaryId }) });
    } else if (this.userAlerts.delete(workspaceId)) this.options.onUserAlert?.(workspaceId);
  }

  private setAdditionalAlert(workspaceId: string, scope: string, alert?: EscalationNotice) {
    const notices = this.additionalAlerts.get(workspaceId) ?? new Map<string, EscalationNotice>();
    if (alert) {
      if (isDeepStrictEqual(alert, notices.get(scope))) return;
      notices.set(scope, alert);
      this.additionalAlerts.set(workspaceId, notices);
    } else {
      if (!notices.delete(scope)) return;
      if (!notices.size) this.additionalAlerts.delete(workspaceId);
    }
    this.options.onUserAlert?.(workspaceId, alert, scope);
  }

  private syncStalledAlerts({ workspaceId, group }: Pick<Project, 'workspaceId' | 'group'>, stalled: IdleState['stalled']) {
    const active = new Set<string>();
    for (const [memberId, item] of Object.entries(stalled)) {
      const scope = 'stalled:' + memberId;
      if (item.escalatedId && item.highestQueuedSeq === item.escalatedSeq && item.secretaryId === group.secretaryId) {
        this.setAdditionalAlert(workspaceId, scope, { groupName: group.name, escalatedId: item.escalatedId, summary: item.summary,
          ...(item.escalatedToUser && { secretaryId: item.secretaryId }) });
      } else if (memberId === group.leadMemberId && item.leadAlert?.seq === item.highestQueuedSeq) {
        this.setAdditionalAlert(workspaceId, scope, { groupName: group.name, escalatedId: `stalled-${memberId}-${item.highestQueuedSeq}`, summary: item.leadAlert.summary });
      } else continue;
      active.add(scope);
    }
    for (const scope of this.additionalAlerts.get(workspaceId)?.keys() ?? []) {
      if (scope.startsWith('stalled:') && !active.has(scope)) this.setAdditionalAlert(workspaceId, scope);
    }
  }

  notifySecretaryEscalation(workspaceId: string, secretaryId: string, escalatedId: string, summary: string) {
    return this.store.queue.run(workspaceId, async () => {
      if (this.closed || this.store.isDeleting(workspaceId)) return;
      const project = await this.store.workspaceGroup(workspaceId);
      if (project && !project.workspaceArchived && (project.group.lifecycle ?? 'active') === 'active')
        this.setAdditionalAlert(workspaceId, 'secretary:' + secretaryId, { groupName: project.group.name, escalatedId, summary, secretaryId });
    }).catch(error => this.log(error, workspaceId));
  }

  clearSecretaryNotices(secretaryId: string) {
    for (const workspaceId of this.additionalAlerts.keys()) this.setAdditionalAlert(workspaceId, 'secretary:' + secretaryId);
  }

  private log(error: unknown, workspaceId?: string) {
    if (this.closed) return;
    const message = String(error);
    const previous = this.lastErrors.get(workspaceId);
    if (previous?.message === message) {
      previous.seenDuringCheck = true;
      return;
    }
    this.lastErrors.set(workspaceId, { message, seenDuringCheck: true });
    if (workspaceId && isVortexError(error) && error.details?.code === 'WORKSPACE_NOT_FOUND') this.clearScan(workspaceId);
    this.logger.error('Idle watch could not check the project group.', { workspaceId, message });
  }

  completedAndStopped({ workspaceId, group }: Project, progress: ProgressDocument | null, states: MemberStates) {
    const { members, sending, steering } = this.delivery;
    return progress?.status === 'completed' && states.length === group.members.length &&
      states.every(({ memberId, session, status }) => {
        const key = members.key(workspaceId, memberId);
        return !session && status.state === 'stopped' && !sending.has(key) && !steering.has(key) &&
          !this.delivery.isRotating(workspaceId, memberId) && !members.isChanging(workspaceId, memberId) &&
          !members.isStarting(workspaceId, memberId) && !members.isInTui(workspaceId, memberId);
      });
  }

  async finishCompletedGroup(workspaceId: string) {
    if (this.closed || this.store.isDeleting(workspaceId)) return;
    try {
      const { idleActivity } = await this.store.updateGroup(workspaceId, group => ({ ...group, lifecycle: 'completed' }),
        async ({ snapshot }) => {
          await this.store.appendSystemNotice(snapshot, '项目进度已完成，成员均已停机，项目组已自动收口。');
          await this.observe(workspaceId);
        },
        { when: async project => {
          if ((project.group.lifecycle ?? 'active') !== 'active') return false;
          const { progress } = await readProgress(project.root);
          return progress?.status === 'completed' &&
            this.completedAndStopped(project, progress, await this.delivery.members.liveStatuses(project));
        } });
      if (idleActivity) await this.options.onCompleted?.(workspaceId);
    } catch (error) { this.log(error, workspaceId); }
  }

  private sweep() {
    void readCatalog(this.store.home, ['workspace']).then(({ resources }) => {
      if (this.closed) return;
      this.lastErrors.delete(undefined);
      const workspaceIds = new Set(resources.map(({ id }) => id));
      for (const cache of [this.laneScans, this.userAlerts, this.additionalAlerts, this.lastErrors]) {
        for (const workspaceId of cache.keys()) {
          if (workspaceId !== undefined && !workspaceIds.has(workspaceId)) this.forget(workspaceId);
        }
      }
      let sample: Promise<SessionSample | undefined> | undefined;
      const sessions = () => {
        if (sample) return sample;
        const { members } = this.delivery, versions = members.captureVersions();
        return sample = members.listSessions().then(sessions => ({ sessions, versions }), () => undefined);
      };
      for (const workspaceId of workspaceIds) {
        if (this.inFlight.has(workspaceId)) continue;
        this.inFlight.add(workspaceId);
        void this.checkWorkspace(workspaceId, sessions);
      }
    }).catch(error => this.log(error));
  }

  private async checkWorkspace(workspaceId: string, sessions: () => Promise<SessionSample | undefined>) {
    const previous = this.lastErrors.get(workspaceId);
    if (previous) previous.seenDuringCheck = false;
    try {
      await this.check(workspaceId, sessions);
      // Some steps log errors and continue. Only clear the fingerprint after an error-free check.
      if (!this.lastErrors.get(workspaceId)?.seenDuringCheck) this.lastErrors.delete(workspaceId);
    } catch (error) {
      this.log(error, workspaceId);
    } finally {
      this.inFlight.delete(workspaceId);
    }
  }

  private async append(snapshot: IdleSnapshot, input: EventInput, eventId?: string) {
    const event = await this.store.appendEvent(snapshot, input, eventId);
    snapshot.endSeq = event.seq;
    if (idleWatchNotice(event)?.level !== 2) snapshot.lastNonL2Seq = event.seq;
    return event;
  }

  private async cancelReminder(snapshot: IdleSnapshot, reminder?: DeliveryRow) {
    if (reminder?.status === 'queued') {
      await this.append(snapshot, {
        type: 'delivery', messageId: reminder.messageId, to: reminder.to, auto: false, status: 'failed', reason: IDLE_REMINDER_CANCELLED,
      });
    }
  }

  private async resetCycle(snapshot: IdleSnapshot, cycle: Cycle | null, reminder?: DeliveryRow) {
    if (!cycle) return;
    await this.cancelReminder(snapshot, reminder);
    await saveIdleState(snapshot.root, { cycle: null });
    this.syncUserAlert(snapshot, null);
    if (cycle.recipient === 'user' && cycle.escalatedId !== null && cycle.userAlertDismissedAt === null)
      this.store.changed(snapshot.workspaceId, { idleAlert: false });
  }

  private async keepLanes(snapshot: IdleSnapshot, lanes: LaneCycles, queued: readonly DeliveryRow[],
    keep: (laneId: string, lane: LaneCycle) => boolean) {
    const removed = new Set<string>();
    const kept = Object.fromEntries(Object.entries(lanes).filter(([laneId, lane]) => {
      if (keep(laneId, lane)) return true;
      removed.add(laneReminderId(lane));
      return false;
    }));
    if (!removed.size) return lanes;
    for (const receipt of queued) {
      if ([...removed].some(id => receipt.messageId === id || receipt.messageId.startsWith(id + '-')))
        await this.cancelReminder(snapshot, receipt);
    }
    await saveIdleState(snapshot.root, { lanes: kept });
    return kept;
  }

  notifyActivity(workspaceId: string, event?: ActivityEvent, memberIds?: readonly string[]) {
    return this.store.queue.run(workspaceId, async () => {
      if (this.closed) return;
      const project = await this.store.project(workspaceId);
      const { cycle, lanes, stalled } = await readIdleState(project.root);
      const inactive = project.workspaceArchived || (project.group.lifecycle ?? 'active') !== 'active';
      if (inactive) this.clearScan(workspaceId);
      const hasLanes = Object.keys(lanes).length > 0, hasStalled = Object.keys(stalled).length > 0;
      if (!cycle && !hasLanes && !hasStalled && !this.additionalAlerts.has(workspaceId)) return;
      const current = await this.store.inspectEvents(project, async (log, read) => {
        const events = idleEvents(log, read), lead = project.group.leadMemberId;
        if (event && hasLanes && await isReminderEvent(events, event, lead)) return;
        const notices = await inspectNotices(project, cycle, events, hasLanes);
        if (event && await pureAcknowledgement(events, event, notices.lead?.id, lead)) return;
        return { snapshot: await snapshotOf(project, events, false), leadDelivery: notices.leadDelivery,
          queued: [...log.queuedDeliveries.values()], targets: event ? laneTargets(project, event, events, memberIds) : memberIds };
      });
      if (!current) return;
      const { snapshot, targets } = current;
      if (event || !memberIds) {
        for (const scope of this.additionalAlerts.get(workspaceId)?.keys() ?? []) {
          if (scope.startsWith('secretary:')) this.setAdditionalAlert(workspaceId, scope);
        }
      }
      if (!inactive && hasStalled) {
        const queuedMembers = new Set(current.queued.map(row => row.to));
        const remaining = Object.fromEntries(enabledMembers(snapshot.group).flatMap(member =>
          queuedMembers.has(member.id) && Object.hasOwn(stalled, member.id) ? [[member.id, stalled[member.id]]] : []));
        if (Object.keys(remaining).length !== Object.keys(stalled).length) await saveIdleState(project.root, { stalled: remaining });
        this.syncStalledAlerts(snapshot, remaining);
      }
      if (hasLanes) {
        const configured = configuredLanes(idleSettings(snapshot.group), enabledMembers(snapshot.group));
        await this.keepLanes(snapshot, lanes, current.queued, (laneId, lane) =>
          isDeepStrictEqual(lane.memberIds, configured.get(laneId)?.memberIds)
          && ((event !== undefined && event.seq <= lane.startSeq)
            || (targets !== undefined && !targets.some(memberId => lane.memberIds.includes(memberId)))));
      }
      if (!event || (cycle && event.seq > cycle.startSeq)) await this.resetCycle(snapshot, cycle, current.leadDelivery);
    }).catch(error => this.log(error, workspaceId));
  }

  private async recentLaneActivity(project: Project, lanes: LaneCycles, events: IdleEvents, members: ProjectGroupMember[]) {
    const { workspaceId, root, group: { leadMemberId } } = project;
    const since = Math.min(...Object.values(lanes).map(lane => lane.startSeq));
    const endSeq = events.log.events.at(-1)?.seq ?? 0;
    const groupKey = JSON.stringify([leadMemberId, members.map(member => member.id).sort()]);
    const cached = this.laneScans.get(workspaceId);
    const scan = cached?.root === root && cached.groupKey === groupKey && since >= cached.since && endSeq >= cached.endSeq
      ? cached : { root, since, endSeq: 0, global: 0, byMember: new Map<string, number>(), groupKey };
    // Publish the updated scan only after all selected rows have been read.
    this.laneScans.delete(workspaceId);
    for (const row of events.log.after(Math.max(since, scan.endSeq))) {
      if (await isReminderEvent(events, row, leadMemberId)) continue;
      const targets = row.type === 'delivery' ? (row.reason === 'USER_REQUESTED_RESEND' ? [row.to] : [])
        : laneTargets(project, row.type === 'message' ? await events.read(row) as Message : row, events);
      if (!targets) { scan.global = row.seq; scan.byMember.clear(); }
      else for (const memberId of targets) scan.byMember.set(memberId, row.seq);
    }
    scan.since = since;
    scan.endSeq = endSeq;
    if (!this.closed) this.laneScans.set(workspaceId, scan);
    return scan;
  }

  private async observe(workspaceId: string, readPatrolTail = false) {
    if (this.closed) return;
    const project = this.store.isDeleting(workspaceId) ? undefined : await this.store.workspaceGroup(workspaceId);
    if (!project) { this.forget(workspaceId); return; }
    const { group, root } = project;
    const { cycle, lanes: previousLanes, stalled } = await readIdleState(root);
    if (group.lifecycle === 'completed' && Object.keys(stalled).length) await saveIdleState(root, { stalled: {} });
    const settings = idleSettings(group), patrol = patrolSettings(group);
    const activeMembers = enabledMembers(group);
    const active = !project.workspaceArchived && (group.lifecycle ?? 'active') === 'active';
    if (!active) this.clearScan(workspaceId);
    const canStalled = active && activeMembers.length > 0;
    if (!canStalled) this.syncStalledAlerts(project, {});
    const canIdle = active && settings.active && activeMembers.length > 0;
    const configured = configuredLanes(settings, activeMembers);
    const laneMode = canIdle && configured.size > 0;
    const hadLanes = Object.keys(previousLanes).length > 0;
    if (!laneMode || !hadLanes) this.laneScans.delete(workspaceId);
    if (!cycle && !hadLanes && !patrol.active && !canStalled) return;
    const leadKey = this.delivery.members.key(workspaceId, group.leadMemberId);
    const { snapshot, notices, queued, activity, laneNotices } = await this.store.inspectEvents(project, async (log, read) => {
      const events = idleEvents(log, read);
      const activeReminders = this.delivery.activeReminderDelivery.get(leadKey);
      const laneNotices = new Map(Object.values(previousLanes).map(lane =>
        [lane.cycleId, laneReminderState(log, lane, group.leadMemberId, activeReminders)] as const));
      return { snapshot: await snapshotOf(project, events, readPatrolTail), notices: await inspectNotices(project, cycle, events, laneMode),
        queued: [...log.queuedDeliveries.values()],
        activity: laneMode && hadLanes ? await this.recentLaneActivity(project, previousLanes, events, activeMembers) : undefined,
        laneNotices };
    });
    const lanes = await this.keepLanes(snapshot, previousLanes, queued, (laneId, lane) =>
      isDeepStrictEqual(lane.memberIds, configured.get(laneId)?.memberIds)
      && (!activity || (activity.global <= lane.startSeq && lane.memberIds.every(memberId => (activity.byMember.get(memberId) ?? 0) <= lane.startSeq))));

    const patrolKey = this.delivery.members.key(workspaceId, patrol.targetId);
    const isQueuedReminder = (row: DeliveryRow) => row.reason === IDLE_WATCH_LEAD && (laneMode || row.id === notices.leadDelivery?.id);
    const leadQueue = queued.filter(row => row.to === group.leadMemberId);
    const queuedReminderOnly = leadQueue.length > 0 && leadQueue.every(isQueuedReminder);
    const sendingPatrol = this.delivery.activePatrolDelivery.has(patrolKey);
    const isBackgroundSend = (key: string) => {
      const reminders = this.delivery.activeReminderDelivery.get(key);
      return (reminders && (laneMode || (notices.lead && reminders.has(notices.lead.id)))) || (key === patrolKey && sendingPatrol);
    };
    const busyMembers = new Set(activeMembers.filter(({ id }) => {
      const key = this.delivery.members.key(workspaceId, id);
      return this.delivery.isRotating(workspaceId, id) || this.delivery.members.isChanging(workspaceId, id) || this.delivery.steering.has(key)
        || (this.delivery.sending.has(key) && !isBackgroundSend(key) && !(key === leadKey && queuedReminderOnly));
    }).map(member => member.id));
    const teamBlocked = !canIdle || busyMembers.size > 0 || notices.didWork || (!laneMode && hadLanes);
    if (teamBlocked) await this.resetCycle(snapshot, cycle, notices.leadDelivery);
    else this.syncUserAlert(snapshot, cycle);
    if (teamBlocked && !patrol.active && !canStalled) return;
    const coldCandidate = !cycle && !hadLanes && !Object.keys(stalled).length && !patrol.active && !queued.length && !busyMembers.size;
    return { snapshot, cycle: teamBlocked ? null : cycle, settings, notices, queued, sendingPatrol, patrol, busyMembers,
      isBackgroundSend, patrolOnly: !canIdle || (!laneMode && teamBlocked), laneMode, configured, lanes, laneNotices,
      stalled, coldCandidate, activeMembers };
  }

  private async checkStalled(
    { snapshot, queued, settings, stalled: prior, activeMembers }: NonNullable<Awaited<ReturnType<IdleWatcher['observe']>>>,
    states: ReadonlyArray<{ memberId: string; status: { state: string } }>,
    waitingForQuota: ReadonlySet<string>,
  ) {
    const { root, group, workspaceId } = snapshot;
    const stalled: Record<string, Stalled> = Object.create(null);
    const now = Date.now(), escalations: StalledEscalation[] = [];
    const reminders = queued.length && !snapshot.workspaceArchived && (group.lifecycle ?? 'active') === 'active'
      ? await this.store.inspectEvents(snapshot, async (log, read) => {
        const events = idleEvents(log, read);
        const leads: { item: Stalled; reminderId: string; summary: string; existing?: Message; to?: string; received: boolean }[] = [];
        const pending = new Map<string, { count: number; highest: number; sinceMs: number }>();
        for (const row of queued) {
          const message = log.messageHeader(row.messageId);
          if (!message || await events.notice(row.messageId)) continue;
          const ts = Date.parse(row.ts ?? '');
          const sinceMs = Number.isFinite(ts) ? ts : now;
          const entry = pending.get(row.to) ?? { count: 0, highest: 0, sinceMs };
          entry.count++;
          entry.highest = Math.max(entry.highest, message.seq);
          entry.sinceMs = Math.min(entry.sinceMs, sinceMs);
          pending.set(row.to, entry);
        }
        for (const member of activeMembers) {
          if (waitingForQuota.has(member.id)) continue;
          const work = pending.get(member.id);
          if (!work) continue;
          const live = states.find(row => row.memberId === member.id)?.status.state;
          const old = Object.hasOwn(prior, member.id) ? prior[member.id] : undefined;
          if (this.delivery.isRotating(workspaceId, member.id) || this.delivery.members.isChanging(workspaceId, member.id) || !live) {
            if (old) stalled[member.id] = old;
            continue;
          }
          if (live !== 'stopped' && live !== 'error' && live !== 'exited') continue;
          const { highest, sinceMs, count } = work;
          const item = stalled[member.id] = { ...old,
            sinceMs: old?.highestQueuedSeq === highest ? Math.min(old.sinceMs, sinceMs) : sinceMs, highestQueuedSeq: highest };
          const summary = `${memberDisplayName(member)}（${BLOCKED_STATE_LABELS[live]}，${count} 条待投递）`;
          const reminderId = `stalled-${member.id}-${highest}`, reminder = log.messageHeader(reminderId), lead = group.leadMemberId;
          const self = member.id === lead, toSecretary = self && !!group.secretaryId;
          const stalledDue = now - item.sinceMs >= (this.options.stalledMinutes ?? 3) * MINUTE;
          if (self && !toSecretary && stalledDue) item.leadAlert = { seq: highest, summary };
          if (!toSecretary && item.leadNotifiedSeq !== highest && stalledDue) {
            leads.push({ item, reminderId, summary, existing: await events.message(reminderId),
              to: self ? undefined : lead, received: log.latestDeliveries.has(deliveryKey(reminderId, lead)) });
          } else if (group.secretaryId && item.escalatedSeq !== highest && (toSecretary ? stalledDue :
            reminder && item.leadNotifiedSeq === highest && now - (item.leadNotifiedAt ?? now) >= settings.escalateMinutes * MINUTE &&
            !log.after(reminder.seq).some(row => row.type !== 'delivery' && row.from === lead &&
              (row.type === 'ack' ? row.messageId === reminderId : row.replyTo === reminderId || row.handledMessageId === reminderId)))) {
            escalations.push({ memberId: member.id, highest, reminderId, escalation: {
              workspaceId, groupName: group.name, escalatedId: reminderId + '-escalation', secretaryId: group.secretaryId,
              idleSinceMs: item.sinceMs, escalateMinutes: settings.escalateMinutes, blockedSummary: summary, stalled: true,
            } });
          }
        }
        return leads;
      }) : [];
    for (const { item, reminderId, summary, existing, to, received } of reminders) {
      const reminder = existing ?? await this.append(snapshot, stalledReminderInput(reminderId, summary, to), reminderId);
      if (to && !received) await this.append(snapshot, { type: 'delivery', messageId: reminderId, to, auto: false, status: 'queued', reason: IDLE_WATCH_LEAD });
      Object.assign(item, { leadNotifiedSeq: item.highestQueuedSeq, leadNotifiedAt: Date.parse(reminder.ts) });
    }
    if (JSON.stringify(prior) !== JSON.stringify(stalled))
      await saveIdleState(root, { stalled });
    this.syncStalledAlerts(snapshot, stalled);
    return { kick: reminders.length > 0, escalations };
  }

  private async checkLanes(
    { snapshot, settings, lanes, configured, queued, laneNotices, cycle, notices, activeMembers }: NonNullable<Awaited<ReturnType<IdleWatcher['observe']>>>,
    busy: ReadonlySet<string>, stopped: ReadonlySet<string>, blocked: (laneId: string) => boolean,
    blockedSummaryFor: (members: readonly ProjectGroupMember[]) => string | undefined, now: number,
  ) {
    const eligible = (laneId: string, memberIds: readonly string[]) =>
      !blocked(laneId) && memberIds.some(memberId => !stopped.has(memberId)) && !memberIds.some(memberId => busy.has(memberId));
    const next = { ...await this.keepLanes(snapshot, lanes, queued, (laneId, lane) => eligible(laneId, lane.memberIds)) };
    const repeatMinutes = settings.laneRepeatMinutes ?? settings.leadMinutes;
    const escalating = !busy.size && stopped.size < activeMembers.length
      && (notices.escalated || (cycle && now - cycle.idleSinceMs >= settings.escalateMinutes * MINUTE));
    let kick = false, reminded = false, changed = false;
    for (const [laneId, { name, memberIds }] of configured) {
      if (!eligible(laneId, memberIds)) continue;
      if (!Object.hasOwn(next, laneId)) {
        next[laneId] = { cycleId: randomUUID(), idleSinceMs: now, startSeq: snapshot.endSeq, memberIds };
        changed = true;
        continue;
      }
      const lane = next[laneId], existing = laneNotices.get(lane.cycleId);
      const sentCount = existing?.sentCount ?? 0, elapsedMinutes = Math.floor((now - lane.idleSinceMs) / MINUTE);
      let lastRemindedAt = lane.reminderCount === sentCount
        ? (lane.lastRemindedAt ?? existing?.latestTs)
        : existing?.latestTs;
      if (!sentCount && elapsedMinutes < settings.leadMinutes) continue;
      const repeated = sentCount > 0 && existing?.latestReceived && !existing.latestPending && repeatMinutes > 0 && !escalating
        && now - (lastRemindedAt ?? lane.idleSinceMs) >= repeatMinutes * MINUTE;
      const newReminder = sentCount === 0 || repeated, reminderCount = sentCount + (newReminder ? 1 : 0);
      const messageId = laneReminderId(lane, reminderCount);
      const lead = snapshot.group.leadMemberId;
      if (newReminder) {
        const members = snapshot.group.members.filter(member => memberIds.includes(member.id));
        const names = members.filter(member => !stopped.has(member.id)).map(member => memberDisplayName(member)).join('、');
        const blocked = blockedSummaryFor(members);
        await this.append(snapshot, {
          type: 'message', from: 'system', mentions: [lead], rootUserMessageId: messageId,
          text: (repeated ? `空闲复提醒 · 「${name}」仍无进展（已连续 ${elapsedMinutes} 分钟，第 ${reminderCount} 次提醒）。`
            : `空闲提醒 · 「${name}」已连续 ${settings.leadMinutes} 分钟无进展。`) +
            `在岗成员：${names}。${blocked ? blocked + '。' : ''}`,
          xIdleWatch: { cycleId: lane.cycleId, level: 1, laneId },
        }, messageId);
        lastRemindedAt = now;
      }
      if (newReminder || !existing?.latestReceived) {
        await this.append(snapshot, { type: 'delivery', messageId, to: lead, auto: false, status: 'queued', reason: IDLE_WATCH_LEAD });
        kick = true;
      }
      if (lane.reminderCount !== reminderCount || lane.lastRemindedAt !== lastRemindedAt) {
        next[laneId] = { ...lane, reminderCount, lastRemindedAt };
        changed = true;
      }
      reminded = true;
    }
    if (changed) await saveIdleState(snapshot.root, { lanes: next });
    return { kick, reminded };
  }

  private async check(workspaceId: string, liveSample: () => Promise<SessionSample | undefined>) {
    const sample = await this.store.queue.run(workspaceId, () => this.observe(workspaceId));
    if (!sample) return;
    const live = await liveSample();
    if (!live) return;
    const states = await this.delivery.members.liveStatuses(sample.snapshot, undefined, live.sessions, live.versions).catch(() => undefined);
    if (!states) return;
    const cold = sample.coldCandidate && sample.activeMembers.every(({ id }) => states.some(row =>
      row.memberId === id && row.status.state === 'stopped' && !row.session && !this.delivery.members.isInTui(workspaceId, id)));
    const quota = this.delivery.quota;
    const catalog = quota && (!sample.patrolOnly || sample.snapshot.group.fallback ||
      sample.activeMembers.some(member => member.fallbackIdentities?.length || member.fallbackOrigin))
      ? await readCatalog(this.store.home, ['identity', 'harness']) : undefined;
    const action = await this.store.queue.run<CheckAction | undefined>(workspaceId, async () => {
      if (!states.some(row => isOnline(row.session?.status.state))) {
        const { progress } = await readProgress(sample.snapshot.root);
        if (this.completedAndStopped(sample.snapshot, progress, states)) return { completed: true };
      }
      if (cold) return;
      const current = await this.observe(workspaceId, !!this.options.onSnapshot);
      if (!current || current.laneMode !== sample.laneMode || (!current.laneMode &&
        (current.cycle?.cycleId !== sample.cycle?.cycleId || current.snapshot.endSeq !== sample.snapshot.endSeq))) return;
      this.options.onSnapshot?.(current.snapshot, states, !current.patrolOnly && Boolean(current.notices.escalated));
      const byId = new Map(states.map(row => [row.memberId, row]));
      const bucketedTargets = quota?.bucketedTargets();
      const waitingForQuota = new Set<string>();
      if (catalog && quota) for (const member of current.activeMembers) {
        if (!current.snapshot.group.fallback && !member.fallbackIdentities?.length && !member.fallbackOrigin) continue;
        const decision = decideFallback({
          nowMs: Date.now(), groupFallback: current.snapshot.group.fallback, member,
          currentQuota: (await scopedQuota(quota, memberRef(member), catalog, byId.get(member.id)?.session, bucketedTargets)).snapshot,
          resolveCandidate: () => ({ exists: false }),
        });
        if (decision?.decision === 'wait' || member.fallbackRun?.stopped) waitingForQuota.add(member.id);
      }
      const stalled = await this.checkStalled(current, states, waitingForQuota);
      const action: CheckAction = { kick: stalled.kick, stalledEscalations: stalled.escalations };
      if (current.patrolOnly) return action;
      const { snapshot, cycle, settings, notices, isBackgroundSend, sendingPatrol, patrol, busyMembers } = current;
      const { root, group } = snapshot;
      if (states.length !== group.members.length) return action;
      const { activeMembers } = current;
      if (activeMembers.some(member => !byId.has(member.id))) return action;
      const activeIds = new Set(activeMembers.map(member => member.id));
      const exhaustedList = catalog ? await Promise.all(activeMembers.map(member =>
        quota ? scopedExhausted(quota, memberRef(member), catalog, byId.get(member.id)?.session, bucketedTargets) : false)) : [];
      const quotaExhaustedIds = new Set(activeMembers.filter((_, index) => exhaustedList[index]).map(member => member.id));

      const stopped = new Set<string>();
      for (const { id } of activeMembers) {
        const state = byId.get(id)!.status.state, key = this.delivery.members.key(workspaceId, id);
        if (state === 'stopped') stopped.add(id);
        if (state === 'starting' || (state === 'running' && !isBackgroundSend(key))) busyMembers.add(id);
      }
      const queuedCounts = new Map<string, number>();
      for (const row of current.queued) {
        if (row.reason === IDLE_WATCH_LEAD) continue;
        queuedCounts.set(row.to, (queuedCounts.get(row.to) ?? 0) + 1);
        if (!activeIds.has(row.to) || quotaExhaustedIds.has(row.to)) continue;
        const state = byId.get(row.to)!.status.state;
        if (state === 'starting' || state === 'idle' || state === 'running') busyMembers.add(row.to);
      }
      const blockedSummaryFor = (members: readonly ProjectGroupMember[]) =>
        formatBlockedSummary(members.filter(member => !waitingForQuota.has(member.id)), byId, queuedCounts, quotaExhaustedIds);
      const knownBlocked = (id: string) => group.members.some(member => member.id === id && member.disabled === true)
        || stopped.has(id) || quotaExhaustedIds.has(id);
      const leadBlocked = knownBlocked(group.leadMemberId);
      const allQueuedBlocked = (targets: Iterable<string>) => {
        const pending = [...targets].filter(id => queuedCounts.has(id));
        return pending.length > 0 && pending.every(knownBlocked);
      };
      const now = Date.now();
      const lane = current.laneMode && await this.checkLanes(current, busyMembers, stopped,
        laneId => leadBlocked || allQueuedBlocked(settings.lanes.find(lane => lane.id === laneId)?.memberIds ?? []), blockedSummaryFor, now);
      if (lane && lane.kick) action.kick = true;
      if (leadBlocked || allQueuedBlocked(queuedCounts.keys()) || stopped.size === activeMembers.length || busyMembers.size) {
        await this.resetCycle(snapshot, cycle, notices.leadDelivery);
        return action;
      }

      const blockedSummary = blockedSummaryFor(activeMembers);
      if (!cycle) {
        await saveIdleState(root, { cycle: { cycleId: randomUUID(), idleSinceMs: now, startSeq: snapshot.endSeq, leadReminderId: null,
          leadNotifiedAt: null, escalatedId: null, escalatedAt: null, recipient: null, userAlertDismissedAt: null,
          ...(blockedSummary ? { blockedSummary } : {}) } });
        return action;
      }
      if (notices.escalated) {
        const { message, recipient, secretaryId } = notices.escalated;
        // A handoff can only move the notice toward the user, even if the original event named the secretary.
        if (cycle.escalatedId === message.id && cycle.recipient === 'user') return action;
        const owner = cycle.secretaryId ?? secretaryId;
        if (recipient === 'secretary' && (!owner || group.secretaryId !== owner)) {
          await this.saveEscalation(snapshot, cycle, message, 'user', { secretaryId: owner, source: 'unconfigured', blockedSummary });
        } else if (cycle.escalatedId !== message.id || cycle.recipient !== recipient) {
          await this.saveEscalation(snapshot, cycle, message, recipient, { secretaryId: owner, blockedSummary });
        }
        return action;
      }
      const elapsed = now - cycle.idleSinceMs;
      const patrolCoveredLead = patrol.active
        && patrol.targetId === group.leadMemberId
        && patrol.intervalMinutes <= settings.leadMinutes
        && (sendingPatrol || Boolean(this.options.wasPatrolDeliveredSince?.(workspaceId, cycle.idleSinceMs)));
      const laneCoveredLead = Boolean(lane && lane.reminded);
      if (!laneCoveredLead && !patrolCoveredLead &&
        ((!notices.lead && elapsed >= settings.leadMinutes * MINUTE) || (notices.lead && (!notices.leadDelivery || !cycle.leadReminderId)))) {
        const lead = notices.lead ?? await this.noticeLead(snapshot, cycle, settings.leadMinutes, blockedSummary);
        if (!notices.leadDelivery) await this.append(snapshot, { type: 'delivery', messageId: lead.id, to: group.leadMemberId,
          auto: false, status: 'queued', reason: IDLE_WATCH_LEAD });
        const nextCycle: Cycle = { ...cycle, leadReminderId: lead.id, leadNotifiedAt: Date.parse(lead.ts) };
        if (blockedSummary) nextCycle.blockedSummary = blockedSummary;
        else delete nextCycle.blockedSummary;
        await saveIdleState(root, { cycle: nextCycle });
        action.kick ||= !notices.leadDelivery || notices.leadDelivery.status === 'queued';
        return action;
      }
      if ((!notices.lead && !laneCoveredLead && !patrolCoveredLead) || elapsed < settings.escalateMinutes * MINUTE) return action;
      const escalation: Escalation = {
        workspaceId, groupName: group.name, escalatedId: cycle.cycleId + '-escalation', idleSinceMs: cycle.idleSinceMs,
        escalateMinutes: settings.escalateMinutes, secretaryId: group.secretaryId,
        ...(blockedSummary ? { blockedSummary } : {}),
      };
      return { ...action, escalation, cycleId: cycle.cycleId };
    });
    if (action?.completed) {
      await this.finishCompletedGroup(workspaceId);
      return;
    }
    if (action?.kick) this.delivery.kick(workspaceId);
    for (const { memberId, highest, reminderId, escalation } of action?.stalledEscalations ?? []) {
      try {
        const decision = await this.options.onEscalateToSecretary?.(escalation);
        if (!decision) continue;
        const saved = await this.store.queue.run(workspaceId, async () => {
          const project = await this.store.workspaceGroup(workspaceId);
          if (!project || project.workspaceArchived || (project.group.lifecycle ?? 'active') !== 'active' ||
            project.group.secretaryId !== escalation.secretaryId) return false;
          const { stalled } = await readIdleState(project.root), item = stalled[memberId];
          if (!item || item.highestQueuedSeq !== highest || (item.escalatedSeq === highest && item.secretaryId === escalation.secretaryId))
            return false;
          const stillQueued = await this.store.inspectEvents(project, log => [...log.queuedDeliveries.values()].some(row =>
            row.to === memberId && log.messageHeader(row.messageId)?.seq === highest));
          if (!stillQueued) return false;
          if (!decision.accepted) {
            if (memberId !== project.group.leadMemberId) return false;
            if (!await this.store.inspectEvents(project, log => log.messageHeader(reminderId)))
              await this.store.appendEvent(project, stalledReminderInput(reminderId, escalation.blockedSummary), reminderId);
            const leadAlert = { seq: highest, summary: escalation.blockedSummary };
            if (isDeepStrictEqual(item.leadAlert, leadAlert)) return false;
            item.leadAlert = leadAlert;
            await saveIdleState(project.root, { stalled });
            this.syncStalledAlerts(project, stalled);
            return false;
          }
          delete item.leadAlert;
          Object.assign(item, { escalatedSeq: highest, escalatedId: escalation.escalatedId, secretaryId: escalation.secretaryId,
            summary: escalation.blockedSummary, escalatedToUser: undefined });
          await saveIdleState(project.root, { stalled });
          this.syncStalledAlerts(project, stalled);
          return true;
        });
        if (saved && decision.accepted) decision.start();
      } catch (error) { this.log(error, workspaceId); }
    }
    if (!action?.escalation) return;
    const escalation = action.escalation;
    let decision: EscalationDecision = { accepted: false };
    let details: AlertDetails = { source: 'unconfigured' };
    try {
      if (escalation.secretaryId && this.options.onEscalateToSecretary) decision = await this.options.onEscalateToSecretary(escalation);
    } catch (error) {
      details = { source: 'secretary-failed', summary: error instanceof Error ? error.message : String(error) };
    }
    const saved = await this.store.queue.run(workspaceId, async () => {
      const current = await this.observe(workspaceId);
      if (!current?.cycle || current.cycle.cycleId !== action.cycleId || current.notices.escalated
        || current.snapshot.group.secretaryId !== escalation.secretaryId) return false;
      const blocked = escalation.blockedSummary;
      await this.escalate(current.snapshot, current.cycle, escalation, decision.accepted ? 'secretary' : 'user',
        decision.accepted ? { blockedSummary: blocked } : { ...details, blockedSummary: blocked });
      return true;
    });
    if (saved && decision.accepted) decision.start();
  }

  private noticeLead(snapshot: IdleSnapshot, cycle: Cycle, minutes: number, blockedSummary?: string) {
    const reminderId = randomUUID();
    const suffix = blockedSummary ? `（${blockedSummary}）` : '';
    return this.append(snapshot, {
      type: 'message', from: 'system', text: `项目组全员已空闲 ${minutes} 分钟，请确认进展或安排后续工作${suffix}。`,
      mentions: [snapshot.group.leadMemberId], rootUserMessageId: reminderId, xIdleWatch: { cycleId: cycle.cycleId, level: 1 },
    }, reminderId);
  }

  private async escalate(snapshot: IdleSnapshot, cycle: Cycle, info: Escalation, recipient: Recipient, details?: AlertDetails) {
    const suffix = info.blockedSummary ? `（${info.blockedSummary}）` : '';
    const message = await this.append(snapshot, {
      type: 'message', from: 'system',
      text: recipient === 'user' ? `超时空闲提醒 · 项目组全员已空闲 ${info.escalateMinutes} 分钟${suffix}，请确认下一步或暂停、结项。`
        : `超时空闲提醒 · 项目组全员已空闲 ${info.escalateMinutes} 分钟${suffix}，已交给秘书跟进。`,
      mentions: [], rootUserMessageId: info.escalatedId,
      xIdleWatch: { cycleId: cycle.cycleId, level: 2, recipient, secretaryId: info.secretaryId },
    }, info.escalatedId);
    await this.saveEscalation(snapshot, cycle, message, recipient, { ...details, secretaryId: info.secretaryId });
  }

  private async saveEscalation(snapshot: IdleSnapshot, cycle: Cycle, message: GroupEvent, recipient: Recipient, details?: AlertDetails) {
    const next: Cycle = { ...cycle, escalatedId: message.id, escalatedAt: Date.parse(message.ts), recipient, ...details };
    if (!next.blockedSummary) delete next.blockedSummary;
    await saveIdleState(snapshot.root, { cycle: next });
    this.syncUserAlert(snapshot, next);
    this.store.changed(snapshot.workspaceId, { idleAlert: recipient === 'user', secretaryId: next.secretaryId });
  }

  async isActiveSecretaryEscalation(workspaceId: string, escalatedId: string, secretaryId: string): Promise<boolean> {
    try {
      const project = await this.store.workspaceGroup(workspaceId);
      if (!project || project.workspaceArchived || project.group.secretaryId !== secretaryId) return false;
      const { cycle, stalled } = await readIdleState(project.root), groupActive = (project.group.lifecycle ?? 'active') === 'active';
      return (idleSettings(project.group).active && cycle?.escalatedId === escalatedId && cycle.recipient === 'secretary' && cycle.secretaryId === secretaryId) ||
        (groupActive && Boolean(activeSecretaryStall(stalled, escalatedId, secretaryId)));
    } catch { return false; }
  }

  // Binding and configuration changes call this while holding the store queue.
  async handoffSecretaryCycles(workspaceIds: readonly string[], summary: string, source: IdleAlertSource = 'secretary-failed') {
    for (const workspaceId of workspaceIds) {
      const current = await this.observe(workspaceId);
      const cycle = current?.cycle;
      if (!current || !cycle?.escalatedId || cycle.recipient !== 'secretary') continue;
      const next: Cycle = { ...cycle, recipient: 'user', source, summary };
      await saveIdleState(current.snapshot.root, { cycle: next });
      this.syncUserAlert(current.snapshot, next);
      this.store.changed(workspaceId, { idleAlert: true, secretaryId: cycle.secretaryId });
    }
  }

  handoffToUser(workspaceId: string, escalatedId: string, secretaryId: string, summary?: string, source: IdleAlertSource = 'secretary-failed') {
    return this.store.queue.run(workspaceId, async () => {
      if (!await this.isActiveSecretaryEscalation(workspaceId, escalatedId, secretaryId)) return false;
      const current = await this.observe(workspaceId);
      if (!current || current.snapshot.group.secretaryId !== secretaryId) return false;
      const { cycle, stalled, snapshot } = current;
      if (cycle?.escalatedId !== escalatedId || cycle.recipient !== 'secretary' || cycle.secretaryId !== secretaryId) {
        const item = activeSecretaryStall(stalled, escalatedId, secretaryId);
        if (!item) return false;
        if (source === 'secretary-escalated') {
          Object.assign(item, { summary, escalatedToUser: true });
          await saveIdleState(snapshot.root, { stalled });
          this.syncStalledAlerts(snapshot, stalled);
        }
        return 'stalled' as const;
      }
      const next: Cycle = { ...cycle, recipient: 'user', source, summary };
      await saveIdleState(snapshot.root, { cycle: next });
      this.syncUserAlert(snapshot, next);
      this.store.changed(workspaceId, { idleAlert: true, secretaryId: cycle.secretaryId });
      return true;
    });
  }

  async alerts(groups: { workspaceId: string; name: string; rootPath: string }[]) {
    const alerts = await Promise.all(groups.map(async ({ workspaceId, name, rootPath }): Promise<IdleAlert | undefined> => {
      try {
        const { cycle } = await readIdleState(rootPath);
        if (!cycle?.escalatedId || cycle.escalatedAt === null || cycle.recipient !== 'user' || cycle.userAlertDismissedAt !== null) return;
        const { active, escalateMinutes } = idleSettings(groupDocument(await readGroup(rootPath), 'stored'));
        if (!active) return;
        return { workspaceId, groupName: name, escalatedId: cycle.escalatedId, idleSinceMs: cycle.idleSinceMs,
          escalatedAt: cycle.escalatedAt, escalateMinutes, source: cycle.source, summary: cycle.summary, secretaryId: cycle.secretaryId,
          ...(cycle.blockedSummary ? { blockedSummary: cycle.blockedSummary } : {}) };
      } catch (error) { this.log(error, workspaceId); }
    }));
    return alerts.filter(alert => alert !== undefined);
  }

  dismiss(p: Document) {
    const workspaceId = id(p.workspaceId), escalatedId = text(p.escalatedId, 'escalatedId');
    return this.store.queue.run(workspaceId, async () => {
      const { root, group } = await this.store.project(workspaceId), { cycle } = await readIdleState(root);
      if (!idleSettings(group).active || cycle?.recipient !== 'user' || cycle.escalatedId !== escalatedId)
        throw notFound('Idle alert not found.');
      if (cycle.userAlertDismissedAt === null) {
        await saveIdleState(root, { cycle: { ...cycle, userAlertDismissedAt: Date.now() } });
        this.syncUserAlert({ workspaceId, group }, null);
        this.store.changed(workspaceId, { idleAlert: false });
      }
      return { dismissed: true };
    });
  }
}
