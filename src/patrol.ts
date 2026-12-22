import type { HarnessTurnEvent, PluginLogger } from '@hikoo-core/ai-law-contracts';
import { readCatalog } from '@hikoo-core/ai-scroll-spec';
import type { DeliveryQueue } from './delivery.js';
import { deliveries, displayLine, idleWatchNotice, isIdleReminderCancelled, lastValidRoot, memberDisplayName, pair, secretaryAuthor, USER_QUEUE_CANCELLED,
  type Delivery, type Message } from './rules.js';
import { enabledMembers, patrolSettings, type GroupStore, type Project, type Snapshot } from './store.js';

const MINUTE = 60_000;
const DEBOUNCE_MS = 1_540;
const MAX_ITEMS = 10;
const MAX_SNIPPET = 200;

interface LiveMemberState {
  memberId: string;
  status: { state: string; reason?: string };
}

type PatrolEvent = Extract<HarnessTurnEvent, { type: 'turn-completed' | 'turn-failed' | 'session-closed' }>;

interface WorkspacePatrolState {
  initialized: boolean;
  lastSeenSeq: number;
  lastNotifiedAt: number;
  lastPatrolDeliveredAt: number;
  dirty: boolean;
  reasons: Set<string>;
  debounceTimer?: NodeJS.Timeout;
  intervalTimer?: NodeJS.Timeout;
  prevStates: Map<string, string>;
  suppressedByL2: boolean;
  activeTargetId?: string;
}

const STATE_LABELS: Record<string, string> = {
  starting: '启动中', running: '运行中', idle: '空闲',
  unknown: '状态待确认', exited: '已退出', error: '出错了', stopped: '未启动',
};

function clip(value: string, max = MAX_SNIPPET): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

const isAbnormalState = (state?: string) => state === 'exited' || state === 'error' || state === 'unknown';

export function patrolDeliveryIssues(snapshot: Project & Pick<Snapshot, 'events'>, delivery: DeliveryQueue,
  latest: ReadonlyMap<string, Delivery>, sinceSeq = 0) {
  const enabled = new Set(enabledMembers(snapshot.group).map(member => member.id));
  const failures = [...latest.values()].filter(row => {
    if (row.seq <= sinceSeq || !enabled.has(row.to) || isIdleReminderCancelled(row.reason)
      || row.reason === 'TASK_SUPERSEDED' || row.reason === 'MEMBER_DISABLED' || row.reason === USER_QUEUE_CANCELLED) return false;
    if (row.status === 'failed') return true;
    if (row.status !== 'unverified') return false;
    const key = delivery.members.key(snapshot.workspaceId, row.to);
    if (row.reason === 'SENDING') return !delivery.sending.has(key) || delivery.activePatrolDelivery.has(key);
    if (row.reason === 'STEER_SENDING') return !delivery.steering.has(key);
    return true;
  });
  if (!failures.length) return [];
  const messageSeq = new Map(snapshot.events.flatMap(row => row.type === 'message' ? [[row.id, row.seq] as const] : []));
  return failures.sort((a, b) => a.seq - b.seq).map(({ to: memberId, messageId, seq: receiptSeq, status, reason }) =>
    ({ memberId, messageId, messageSeq: messageSeq.get(messageId), receiptSeq, status, reason }));
}

type PatrolDeliveryIssue = ReturnType<typeof patrolDeliveryIssues>[number];
export function patrolDeliveryIssueLine(issue: PatrolDeliveryIssue, memberName = issue.memberId) {
  const source = issue.messageSeq === undefined ? `id=${issue.messageId}` : `#${issue.messageSeq}`;
  const status = issue.status === 'failed' ? '投递失败' : '投递待核实';
  return `${memberName} ${source} ${status}${issue.reason ? '：' + clip(issue.reason, 80) : ''}`;
}

function hasPatrolSignal(snapshot: Snapshot, targetId: string, liveStates: readonly LiveMemberState[], sinceSeq: number,
  latest: ReadonlyMap<string, Delivery>, failedDeliveries: readonly PatrolDeliveryIssue[]) {
  if (failedDeliveries.length) return true;
  const enabled = new Set(enabledMembers(snapshot.group).map(member => member.id));
  const states = new Map(liveStates.map(row => [row.memberId, row.status.state]));
  if (liveStates.some(row => enabled.has(row.memberId) && isAbnormalState(row.status.state))) return true;
  for (const row of latest.values()) {
    const state = states.get(row.to), busy = state === 'running' || state === 'starting';
    if (row.status === 'queued' && enabled.has(row.to) && !busy) return true;
  }
  return snapshot.events.some(event => event.seq > sinceSeq && event.type === 'message' && idleWatchNotice(event)?.level === 1
    && !latest.has(pair(event.id, targetId)));
}

export class PatrolCoordinator {
  private readonly states = new Map<string, WorkspacePatrolState>();
  private closed = false;
  private readonly debounceMs: number;
  private readonly minuteMs: number;
  private readonly now: () => number;

  constructor(
    private readonly store: GroupStore,
    private readonly delivery: DeliveryQueue,
    private readonly logger: PluginLogger,
    options: { debounceMs?: number; minuteMs?: number; now?: () => number } = {},
  ) {
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    this.minuteMs = options.minuteMs ?? MINUTE;
    this.now = options.now ?? (() => Date.now());
    void this.syncAll().catch(error => this.log(error));
  }

  close() {
    this.closed = true;
    for (const state of this.states.values()) {
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
      if (state.intervalTimer) clearTimeout(state.intervalTimer);
    }
    this.states.clear();
  }

  private log(error: unknown, workspaceId?: string) {
    if (!this.closed) this.logger.error('Patrol check failed.', { workspaceId, message: String(error) });
  }

  private entry(workspaceId: string): WorkspacePatrolState {
    let state = this.states.get(workspaceId);
    if (!state) {
      state = {
        initialized: false,
        lastSeenSeq: 0,
        lastNotifiedAt: this.now(),
        lastPatrolDeliveredAt: 0,
        dirty: false,
        reasons: new Set(),
        prevStates: new Map(),
        suppressedByL2: false,
      };
      this.states.set(workspaceId, state);
    }
    return state;
  }

  wasPatrolDeliveredSince(workspaceId: string, sinceMs: number): boolean {
    return (this.states.get(workspaceId)?.lastPatrolDeliveredAt ?? 0) >= sinceMs;
  }

  private clearTimers(state: WorkspacePatrolState) {
    if (state.debounceTimer) { clearTimeout(state.debounceTimer); state.debounceTimer = undefined; }
    if (state.intervalTimer) { clearTimeout(state.intervalTimer); state.intervalTimer = undefined; }
  }

  forget(workspaceId: string) {
    const state = this.states.get(workspaceId);
    if (state) this.clearTimers(state);
    this.states.delete(workspaceId);
  }

  async syncAll() {
    if (this.closed) return;
    const { resources } = await readCatalog(this.store.home, ['workspace']).catch(() => ({ resources: [] }));
    for (const { id: workspaceId } of resources) {
      await this.onGroupChanged(workspaceId).catch(error => this.log(error, workspaceId));
    }
  }

  async onGroupChanged(workspaceId: string) {
    if (this.closed || this.store.isDeleting(workspaceId)) return;
    const project = await this.store.workspaceGroup(workspaceId).catch(() => undefined);
    if (!project) {
      this.forget(workspaceId);
      return;
    }
    const state = this.entry(workspaceId);
    const patrol = patrolSettings(project.group);
    if (!patrol.active) {
      this.clearTimers(state);
      state.initialized = false;
      state.dirty = false;
      state.reasons.clear();
      state.activeTargetId = undefined;
      return;
    }
    if (!state.initialized || state.activeTargetId !== patrol.targetId) {
      state.lastSeenSeq = await this.store.lastEventSeq(project);
      state.lastNotifiedAt = this.now();
      state.dirty = false;
      state.reasons.clear();
      state.suppressedByL2 = false;
      state.initialized = true;
      state.activeTargetId = patrol.targetId;
    }
    this.schedulePeriodic(workspaceId, patrol.intervalMinutes);
  }

  private pausePeriodic(state: WorkspacePatrolState) {
    if (state.intervalTimer) { clearTimeout(state.intervalTimer); state.intervalTimer = undefined; }
  }

  private schedulePeriodic(workspaceId: string, intervalMinutes: number, fromNow = false) {
    if (this.closed || this.store.isDeleting(workspaceId)) return;
    const state = this.entry(workspaceId);
    this.pausePeriodic(state);
    if (state.suppressedByL2) return;
    const fullMs = intervalMinutes * this.minuteMs;
    const remaining = fullMs - (this.now() - state.lastNotifiedAt);
    const waitMs = fromNow || remaining <= 0 ? fullMs : remaining;
    state.intervalTimer = setTimeout(() => {
      state.intervalTimer = undefined;
      void this.trigger(workspaceId, '定时巡检', true).catch(error => this.log(error, workspaceId));
    }, waitMs);
    state.intervalTimer.unref();
  }

  private scheduleDebounce(workspaceId: string, reason?: string) {
    if (this.closed) return;
    const state = this.entry(workspaceId);
    state.dirty = true;
    if (reason) state.reasons.add(reason);
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = undefined;
      if (!state.dirty) return;
      void this.trigger(workspaceId, '事件合并', false).catch(error => this.log(error, workspaceId));
    }, this.debounceMs);
    state.debounceTimer.unref();
  }

  async onGroupMessage(workspaceId: string, message: Message) {
    if (this.closed) return;
    const notice = idleWatchNotice(message);
    if (notice?.level === 2) return;
    const project = await this.store.workspaceGroup(workspaceId).catch(() => undefined);
    if (!project) return;
    const patrol = patrolSettings(project.group);
    if (!patrol.active) return;
    const state = this.entry(workspaceId);
    if (!state.initialized || state.activeTargetId !== patrol.targetId) {
      await this.onGroupChanged(workspaceId);
    }
    state.suppressedByL2 = false;
    if (message.from === patrol.targetId) {
      state.lastNotifiedAt = this.now();
      this.schedulePeriodic(workspaceId, patrol.intervalMinutes, true);
      return;
    }
    const history = await this.store.history(project);
    const directlyRouted = history.events.some(event => event.type === 'delivery' && event.messageId === message.id && event.to === patrol.targetId);
    if (directlyRouted) {
      // Direct @ delivery refreshes timer but never swallows buffered dirty events or advances unseen cursor past other messages.
      state.lastNotifiedAt = this.now();
      this.schedulePeriodic(workspaceId, patrol.intervalMinutes, true);
      return;
    }
    if (!state.intervalTimer) this.schedulePeriodic(workspaceId, patrol.intervalMinutes, true);
    if (notice?.level === 1) this.scheduleDebounce(workspaceId, '空闲巡检提醒');
  }

  onSessionEvent(payload: { sessionId?: string; event?: HarnessTurnEvent }) {
    if (this.closed || !payload.sessionId || !payload.event) return;
    const type = payload.event.type;
    if (type !== 'turn-completed' && type !== 'turn-failed' && type !== 'session-closed') return;
    const owner = this.delivery.members.ownerOf(payload.sessionId);
    if (!owner) return;
    void this.handleMemberEvent(owner.workspaceId, owner.memberId, payload.event).catch(error => this.log(error, owner.workspaceId));
  }

  private async handleMemberEvent(workspaceId: string, memberId: string, event: PatrolEvent) {
    const project = await this.store.workspaceGroup(workspaceId).catch(() => undefined);
    if (!project) return;
    const patrol = patrolSettings(project.group);
    if (!patrol.active) return;
    const state = this.entry(workspaceId);
    if (!state.initialized || state.activeTargetId !== patrol.targetId) {
      await this.onGroupChanged(workspaceId);
    }
    if (memberId === patrol.targetId) {
      const key = this.delivery.members.key(workspaceId, memberId);
      if (event.type !== 'session-closed' && state.dirty && !this.delivery.activePatrolDelivery.has(key)) {
        this.scheduleDebounce(workspaceId, '回合结束补发');
      }
      return;
    }
    const member = project.group.members.find(m => m.id === memberId);
    if (!member || member.disabled === true || event.type === 'turn-completed') return;
    if (event.type === 'session-closed' && !event.reason?.trim()) {
      const live = await this.delivery.members.liveStatus(workspaceId, memberId, undefined, project.root).catch(() => undefined);
      if (!isAbnormalState(live?.status.state)) return;
    }
    state.suppressedByL2 = false;
    if (!state.intervalTimer) this.schedulePeriodic(workspaceId, patrol.intervalMinutes, true);
    this.scheduleDebounce(workspaceId, '成员状态变化');
  }

  onSnapshot(snapshot: Project & { endSeq: number; lastNonL2Seq: number }, liveStates: readonly LiveMemberState[], escalatedToL2: boolean) {
    if (this.closed) return;
    const patrol = patrolSettings(snapshot.group);
    const state = this.entry(snapshot.workspaceId);
    if (!patrol.active) {
      this.clearTimers(state);
      return;
    }
    if (!state.initialized || state.activeTargetId !== patrol.targetId) {
      state.lastSeenSeq = snapshot.endSeq;
      state.lastNotifiedAt = this.now();
      state.initialized = true;
      state.activeTargetId = patrol.targetId;
      this.schedulePeriodic(snapshot.workspaceId, patrol.intervalMinutes);
    }
    const enabled = enabledMembers(snapshot.group);
    const byId = new Map(liveStates.map(row => [row.memberId, row.status.state]));
    let changed = false;
    for (const member of enabled) {
      const next = byId.get(member.id) ?? 'stopped';
      const prev = state.prevStates.get(member.id);
      state.prevStates.set(member.id, next);
      if (member.id === patrol.targetId || prev === undefined || prev === next) continue;
      if (isAbnormalState(next)) changed = true;
    }
    if (changed) {
      state.suppressedByL2 = false;
      if (!state.intervalTimer) this.schedulePeriodic(snapshot.workspaceId, patrol.intervalMinutes, true);
      this.scheduleDebounce(snapshot.workspaceId, '成员状态变化');
    } else if (escalatedToL2 && !state.dirty && snapshot.lastNonL2Seq <= state.lastSeenSeq) {
      state.suppressedByL2 = true;
      this.pausePeriodic(state);
    } else if (!escalatedToL2 && state.suppressedByL2) {
      state.suppressedByL2 = false;
      this.schedulePeriodic(snapshot.workspaceId, patrol.intervalMinutes, true);
    }
  }

  async trigger(workspaceId: string, fallbackReason: string, periodic: boolean): Promise<boolean> {
    if (this.closed) return false;
    const project = await this.store.workspaceGroup(workspaceId).catch(() => undefined);
    if (!project) return false;
    const patrol = patrolSettings(project.group);
    const state = this.entry(workspaceId);
    if (!patrol.active) {
      this.clearTimers(state);
      return false;
    }
    if (!periodic && !state.dirty) return false;
    if (periodic) {
      if (state.suppressedByL2) {
        this.pausePeriodic(state);
        return false;
      }
      if (this.now() - state.lastNotifiedAt < patrol.intervalMinutes * this.minuteMs - 50) {
        this.schedulePeriodic(workspaceId, patrol.intervalMinutes, false);
        return false;
      }
    }
    let consumed: { dirty: boolean; reasons: string[] } | undefined;
    const result = await this.delivery.dispatchPatrol(workspaceId, patrol.targetId, async (snapshot) => {
      const liveStates = await this.delivery.members.liveStatuses(snapshot).catch(() => undefined);
      if (!liveStates || (!periodic && !state.dirty)) return null;
      const latest = deliveries(snapshot.events);
      const failedDeliveries = patrolDeliveryIssues(snapshot, this.delivery, latest, state.lastSeenSeq);
      if (periodic && !state.dirty && !hasPatrolSignal(snapshot, patrol.targetId, liveStates, state.lastSeenSeq, latest, failedDeliveries)) return null;
      const batchReasons = state.reasons.size ? [...state.reasons] : [fallbackReason];
      consumed = { dirty: state.dirty, reasons: [...state.reasons] };
      state.dirty = false;
      state.reasons.clear();
      clearTimeout(state.debounceTimer);
      state.debounceTimer = undefined;
      return this.formatBriefing(snapshot, patrol.targetId, batchReasons, liveStates, state.lastSeenSeq, latest, failedDeliveries);
    });
    if (result.outcome === 'delivered') {
      state.lastNotifiedAt = this.now();
      state.lastPatrolDeliveredAt = state.lastNotifiedAt;
      if (result.maxSeq !== undefined) state.lastSeenSeq = Math.max(state.lastSeenSeq, result.maxSeq);
      this.schedulePeriodic(workspaceId, patrol.intervalMinutes, true);
      if (state.dirty && !state.debounceTimer) this.scheduleDebounce(workspaceId);
      return true;
    }
    if (consumed) {
      if (consumed.dirty) state.dirty = true;
      for (const reason of consumed.reasons) state.reasons.add(reason);
    }
    this.schedulePeriodic(workspaceId, patrol.intervalMinutes, periodic);
    return false;
  }

  private formatBriefing(
    snapshot: Snapshot,
    targetId: string,
    reasons: string[],
    liveStates: readonly LiveMemberState[],
    sinceSeq: number,
    latestDel: ReadonlyMap<string, Delivery>,
    failedDeliveries: readonly PatrolDeliveryIssue[],
  ): { text: string; maxSeq: number } {
    const { group, events } = snapshot;
    const nameOf = (memberId: string) => {
      const member = group.members.find(m => m.id === memberId);
      return displayLine(member ? memberDisplayName(member) : memberId);
    };
    const senderOf = (msg: Message) => {
      if (secretaryAuthor(msg)) return '秘书';
      return msg.from === 'user' ? '用户' : msg.from === 'system' ? '系统' : nameOf(msg.from);
    };
    const enabled = enabledMembers(group);
    const disabledCount = group.members.length - enabled.length;
    const stateMap = new Map(liveStates.map(row => [row.memberId, row.status]));
    const queuedByMember = new Map<string, number>();
    for (const row of latestDel.values()) {
      if (row.status === 'queued') queuedByMember.set(row.to, (queuedByMember.get(row.to) ?? 0) + 1);
    }

    const memberLines = enabled.map(member => {
      const st = stateMap.get(member.id) ?? { state: 'stopped' };
      const queued = queuedByMember.get(member.id) ?? 0;
      const bits = [STATE_LABELS[st.state] ?? st.state];
      if (queued > 0) bits.push(`${queued} 条待投递`);
      if (st.reason) bits.push(clip(st.reason, 80));
      return `- ${displayLine(memberDisplayName(member))}（${member.id}）：${bits.join('，')}`;
    });

    const unseen = events.filter((e): e is Message =>
      e.type === 'message'
      && e.seq > sinceSeq
      && e.from !== targetId
      && !(e.from === 'system' && idleWatchNotice(e)?.level === 2)
      && !latestDel.has(pair(e.id, targetId)),
    );
    const shown = unseen.slice(-MAX_ITEMS);
    const msgHeader = unseen.length > shown.length
      ? `[未直达你的新群消息（展示最近 ${shown.length} / 共 ${unseen.length} 条）]`
      : `[未直达你的新群消息（共 ${unseen.length} 条）]`;
    const msgLines = shown.map(m => `- #${m.seq} id=${m.id} 来自 ${senderOf(m)}：${clip(m.text)}`);

    const validRoot = lastValidRoot(events);
    const rootHint = validRoot
      ? `最新可用 handledMessageId=${validRoot.id}（#seq=${validRoot.seq}）`
      : '当前尚无有效根消息，仅可执行读/进展/启停操作';

    const notices = this.delivery.liveTurns?.noticesFor(snapshot.workspaceId);
    const summaries = new Map<string, string>();
    if (notices?.length) {
      const latestMessageByMember = new Map(events.flatMap(event => event.type === 'message' ? [[event.from, event.seq] as const] : []));
      for (const notice of notices.reverse()) {
        if (notice.memberId === targetId || summaries.has(notice.memberId)
          || (latestMessageByMember.get(notice.memberId) ?? 0) > notice.afterSeq) continue;
        const preview = clip(notice.preview, 160);
        if (preview) summaries.set(notice.memberId, `- ${nameOf(notice.memberId)}：${preview}`);
        if (summaries.size === 5) break;
      }
    }

    const sections = [
      `${nameOf(targetId)} · ${displayLine(group.name)}｜静默巡检（触发原因：${reasons.join('、')}）`,
      `[在岗成员状态（共 ${enabled.length} 人${disabledCount > 0 ? `，另有 ${disabledCount} 人已停用` : ''}）]\n${memberLines.join('\n')}`,
      shown.length > 0 ? `${msgHeader}\n${msgLines.join('\n')}` : `${msgHeader}\n（无）`,
      ...(failedDeliveries.length ? ['[投递失败与待核实]\n' + failedDeliveries.slice(-MAX_ITEMS)
        .map(issue => '- ' + patrolDeliveryIssueLine(issue, nameOf(issue.memberId))).join('\n')] : []),
      ...(summaries.size ? ['[成员最近未入群尾句摘要]\n' + [...summaries.values()].join('\n')] : []),
      `---\n[巡检元信息] ${rootHint}。此通知未写入群聊。`,
    ];
    return { text: sections.join('\n\n'), maxSeq: events.at(-1)?.seq ?? sinceSeq };
  }
}
