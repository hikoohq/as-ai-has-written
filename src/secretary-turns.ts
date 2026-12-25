import { setTimeout as delay } from 'node:timers/promises';
import { conflict, failedPrecondition, HOST_MCP_BY_SCOPE, MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE, MAX_CHANNEL_MESSAGE_MEDIA_BYTES, notSupported,
  SECRETARY_REPLY_COMPLETED_EVENT, type ChannelAttachment, type HarnessSessionStatus, type HarnessSteerResult, type HarnessTurnEvent,
  type HarnessTurnResult, type SerializedVortexError } from '@hikoo-core/ai-law-contracts';
import { extractMarkdownLocalImages, formatAttachmentPromptBlock, resolveHarnessImages, resolveSecretaryMediaForPrompt,
  storeSecretaryOutboundMedia, validateOutboundLocalFile } from './attachments.js';
import type { AskUserCancelReason, AskUserCoordinator } from './ask-user.js';
import type { Chat } from './chat.js';
import { deliveryFollowUpMessage, deliveryInterruptedMessage, deliveryIssue, deliveryUnverifiedMessage, safeFailureReason, type DeliveryOutcome } from './delivery-errors.js';
import { classifyRuntimeTurnError, runtimeResult, runtimeTerminal, runtimeTurnInterrupted, sanitizeRuntimeErrorSummary, withCaughtRuntimeError,
  type RuntimeFallbackOutcome, type RuntimeTurnObservation } from './fallback.js';
import type { IdleWatcher } from './idle-watch.js';
import type { SessionSummary } from './members.js';
import { resolveSecretaryPermissions } from './secretary-permissions.js';
import { escalationChannelNotice, type PersistedTurn, type SecretaryChatEntry, type SecretaryItemStore, type SecretaryMessage } from './secretary-store.js';
import { hasGroupSecretary } from './store.js';

type Turn = PersistedTurn & {
  epoch: number; foreground?: boolean; timer?: NodeJS.Timeout; sentAttachmentPaths?: Set<string>; restartIntent?: RestartIntent;
  patrolNeedsAttention?: boolean;
  patrolSteering?: Promise<void>;
};
type Running = { turn: Turn; sessionId: string; adopted?: boolean; questionsClosed?: true; terminal?: FinishedTurn; streamedText?: string };
type Reply = { entry?: SecretaryChatEntry; attachments?: ChannelAttachment[]; failure?: { message: string; outcome: DeliveryOutcome };
  runtime?: RuntimeTurnObservation; interrupted?: true; reviewRevoked?: true; completed?: boolean;
  persisted?: SecretaryMessage };
type RestartIntent = { confirmed?: boolean; deferred?: Reply };
export type RestartIntentHandle = { commit: () => Promise<void>; rollback: () => Promise<void> };
type FinishedTurn = Extract<HarnessTurnEvent, { type: 'turn-completed' | 'turn-failed' }>;
type TerminalEvent = FinishedTurn | Extract<HarnessTurnEvent, { type: 'session-closed' }>;
type AdoptionCompletion = { turn: PersistedTurn; reply: Reply };
type Session = { id: string; warnings: { code: string }[] };
type EnqueueOptions = { deadline?: number; onQueued?: (id: string) => void; patrolWorkspaceIds?: string[]; patrolIssueCount?: number; priority?: boolean };

export const idleTimeoutMessage = '秘书在 30 秒内未能完成空闲巡检。';
export const COLD_START_OPEN_RETRY_DELAY_MS = 250;
const failedReply = (message: string, outcome: DeliveryOutcome = 'unverified'): Reply =>
  ({ entry: { role: 'system', kind: 'turn-failed', text: message }, failure: { message, outcome } });
const isInternalDispatch = (turn?: PersistedTurn) => Boolean(turn?.dispatchSource || turn?.dispatchSteer);
const isQueuedChat = (turn: PersistedTurn) =>
  !turn.sent && !turn.patrol && !turn.scheduledTask && !turn.escalation && !turn.groupReplyWorkspaceId && !turn.boundaryApproval;
const queueConflict = () => conflict('这条消息已发送或已撤回，请刷新排队状态。');

const absentPatrolIssue = /(?:无|没有|未(?:发现|见|检测到|出现)?)(?:任何)?(?:异常|告警|预警|阻塞|问题|故障|错误|风险)(?:(?:[、/／，,]|以及|和|或|及)(?:异常|告警|预警|阻塞|问题|故障|错误|风险))*|\b(?:no|without) (?:any )?(?:issues?|blockers?|problems?|alerts?|warnings?|failures?|errors?|incidents?)\b/giu;
const patrolWarning = /异常|告警|预警|阻塞|故障|失败|中断|错误|问题|风险|待(?:确认|处理|审批|审阅|核实|跟进)|(?:需(?:要)?|请)(?:确认|处理|审批|介入|核查|检查|跟进)|升级|问询|[?？]|\b(?:issues?|blockers?|blocked|problems?|alerts?|warnings?|fail(?:ed|ures?)|errors?|incidents?|interrupted|pending|needs? (?:attention|confirmation|review))\b/iu;

function isRoutinePatrolReply(turn: PersistedTurn & Pick<Turn, 'patrolNeedsAttention'>, reply: Reply): boolean {
  if (!turn.patrol || turn.patrolIssueCount !== 0 || turn.patrolNeedsAttention !== false ||
      turn.escalation || turn.boundaryApproval || turn.channelSource || turn.dispatchSource || turn.scheduledTask || turn.groupReplyWorkspaceId ||
      !reply.completed || reply.failure || reply.interrupted || reply.runtime?.failed || reply.reviewRevoked ||
      reply.entry?.role !== 'secretary' || reply.entry.attachments?.length || reply.entry.mediaAttachments?.length) return false;
  const text = reply.entry.text.trim();
  if (text.length > 120 || /[\r\n\u2028\u2029]/u.test(text)) return false;
  return /[\p{L}\p{N}]/u.test(text) && !patrolWarning.test(text.replace(absentPatrolIssue, ''));
}
const interruptedMessage = '已中断本轮回复';
const maxStreamedBytes = 256 * 1024;

export function isOpenTimeout(error: unknown) {
  const fault = error as Partial<SerializedVortexError> | null | undefined;
  return [fault?.code, fault?.details?.code, fault?.details?.sysCode].some(code => code === 'TIMEOUT' || code === 'DEADLINE_EXCEEDED');
}

function appendStreamedText(previous: string, delta: string) {
  const remaining = maxStreamedBytes - Buffer.byteLength(previous);
  if (remaining <= 0) return previous;
  if (Buffer.byteLength(delta) <= remaining) return previous + delta;
  return previous + new TextDecoder().decode(Buffer.from(delta).subarray(0, remaining), { stream: true });
}

function interruptedReply(text = '', escalation?: Turn['escalation']): Reply {
  const partial = text.trimEnd();
  const entry: SecretaryChatEntry = partial
    ? { role: 'secretary', kind: 'chat', text: partial + '\n\n（已中断）' }
    : { role: 'system', kind: 'turn-interrupted', text: interruptedMessage };
  return { entry,
    ...(escalation && { failure: { message: interruptedMessage, outcome: 'follow-up-failed' } }) };
}

function turnReply(result: HarnessTurnResult, streamedText?: string, escalation?: Turn['escalation']): Reply {
  if (runtimeTurnInterrupted(result.error)) return interruptedReply(result.text || streamedText, escalation);
  if (!result.accepted) {
    return failedReply(sanitizeRuntimeErrorSummary(result.error ?? '') ||
      '消息没发出，所选 AI 引擎暂未接收请求。请先检查秘书对应的 AI 引擎状态后重试。', 'not-sent');
  }
  if (result.complete === false || result.error) {
    const message = result.complete === false ? sanitizeRuntimeErrorSummary(result.error ?? '') || deliveryInterruptedMessage : deliveryFollowUpMessage;
    const outcome = result.complete === false ? 'unverified' : 'follow-up-failed';
    return result.text ? { entry: { role: 'secretary', kind: 'chat', text: result.text + '\n\n' + message },
      failure: { message, outcome } } : failedReply(message, outcome);
  }
  return result.text?.trim() ? { entry: { role: 'secretary', kind: 'chat', text: result.text }, completed: result.complete === true } : {};
}

const isTerminal = (event: HarnessTurnEvent): event is TerminalEvent =>
  event.type === 'turn-completed' || event.type === 'turn-failed' || event.type === 'session-closed';
const terminalId = (event: TerminalEvent) => event.type === 'turn-completed' ? event.result.messageId
  : event.type === 'turn-failed' ? event.messageId : undefined;
function terminalReply(event: TerminalEvent, streamedText?: string, escalation?: Turn['escalation']) {
  if (event.type === 'turn-completed') return turnReply(event.result, streamedText, escalation);
  const error = event.type === 'turn-failed' ? event.error : event.reason;
  if (runtimeTurnInterrupted(error)) return interruptedReply(streamedText, escalation);
  return failedReply(event.type === 'turn-failed' ? sanitizeRuntimeErrorSummary(event.error) || deliveryUnverifiedMessage : deliveryUnverifiedMessage);
}

export class SecretaryTurns {
  private readonly pending = new Map<string, Turn>();
  private readonly adoptionEvents: HarnessTurnEvent[] = [];
  private adoptionText?: { messageId: string; text: string };
  private readonly seenAsyncReplies = new Set<string>();
  private running?: Running;
  private restartTurn?: Turn;
  private unknownSessionId?: string;
  private pumping = false;
  private checkingDispatch = false;
  private settlingRuntime = false;
  private immediateDeliveries = 0;

  constructor(private readonly item: SecretaryItemStore, private readonly askUser: AskUserCoordinator, private readonly chat: Chat, private readonly idleWatch: IdleWatcher,
    private readonly open: (epoch: number) => Promise<Session | undefined>, private readonly changed: () => void,
    private readonly log: (error: unknown) => void, private readonly warn: (reason: string) => void,
    private readonly onReply?: (text: string, messageId?: string, attachments?: ChannelAttachment[]) => void | Promise<unknown>,
    private readonly onFailure?: (messageId: string, outcome: DeliveryOutcome) => void, private readonly canDispatch = () => true,
    private readonly onIdle?: () => void, private readonly beforeDispatch?: (turn: PersistedTurn) => Promise<boolean | void>,
    private readonly isDisposed = () => false,
    private readonly checkRuntime?: (turn: RuntimeTurnObservation, requeue: () => Promise<boolean>) => Promise<RuntimeFallbackOutcome>,
    private readonly hasActiveSession = () => false,
    private readonly handoffTeamProposal?: (proposalId: string) => Promise<void>) {}

  private get queue() { return this.chat.store.queue; }
  get busy() { return this.pending.size > 0 || !!this.unknownSessionId; }
  get dispatching() {
    return this.immediateDeliveries > 0 || this.settlingRuntime || this.pumping || !!this.running || !!this.unknownSessionId || !!this.restartTurn;
  }
  get inFlight() { return this.pumping && !this.checkingDispatch && !this.settlingRuntime || !!this.running || !!this.unknownSessionId; }
  get isSettlingRuntime() { return this.settlingRuntime; }
  get firstPendingSeq() {
    let seq = Infinity;
    for (const turn of this.pending.values()) if (turn.chatSeq !== undefined) seq = Math.min(seq, turn.chatSeq);
    return Number.isFinite(seq) ? seq : undefined;
  }
  get escalation() { return this.running?.turn.escalation; }
  get isPatrol() { return this.running?.turn.patrol === true; }
  beginIntentionalRestart(): RestartIntentHandle | undefined {
    if (this.restartTurn) throw failedPrecondition('应用已收到重启请求。');
    const turn = this.running?.turn;
    if (!turn) return;
    const intent: RestartIntent = {};
    turn.restartIntent = intent;
    this.restartTurn = turn;
    const settle = async (confirmed: boolean) => {
      intent.confirmed = confirmed;
      if (!confirmed && this.restartTurn === turn) this.restartTurn = undefined;
      const reply = intent.deferred ?? (confirmed && this.isDisposed() ? {} : undefined);
      if (reply) await this.finish(turn, reply).catch(this.log);
      if (!confirmed) this.kick();
    };
    return { commit: () => settle(true), rollback: () => settle(false) };
  }

  async settleRestartOnDispose() {
    const turn = this.restartTurn;
    if (turn?.restartIntent?.confirmed) await this.finalize(turn, {});
  }

  runningAnchor(sessionId?: string) {
    const running = this.running;
    if (running && running.sessionId === sessionId && running.turn.chatSeq !== undefined)
      return { messageId: running.turn.messageId, seq: running.turn.chatSeq };
  }

  runningCheck(sessionId: string) {
    const running = this.running;
    if (running?.sessionId === sessionId && !running.terminal)
      return () => this.running === running && !running.terminal;
    if (this.unknownSessionId === sessionId) return () => this.unknownSessionId === sessionId;
  }

  holdDispatch() {
    this.immediateDeliveries++;
    return () => { this.immediateDeliveries--; this.kick(); };
  }

  get hasRunning() { return Boolean(this.running && !this.running.terminal); }

  async queueState(canInterrupt: boolean) {
    const running = this.running;
    const pending = (await this.item.readPendingTurns()).filter(turn => isQueuedChat(turn) && turn.messageId !== running?.turn.messageId);
    const ids = new Set(pending.map(turn => turn.messageId));
    const messages = new Map<string, SecretaryMessage>();
    if (ids.size) await this.item.withChatRows({ afterSeq: 0, throughSeq: Infinity }, async rows => {
      for await (const row of rows) {
        if (ids.delete(row.id) && row.role === 'user') messages.set(row.id, row);
        if (!ids.size) break;
      }
    });
    const activeTurn = running && !running.terminal ? { messageId: running.turn.messageId, seq: running.turn.chatSeq } : undefined;
    const queuedTurns = pending.flatMap(turn => messages.get(turn.messageId) ?? []).map(({ id, seq, text }, index) =>
      ({ messageId: id, seq, text, position: index + 1, canInterrupt }));
    return { activeTurn, queuedTurns };
  }

  private async queuedChat(messageId: string) {
    const pending = await this.item.readPendingTurns();
    const target = pending.find(turn => turn.messageId === messageId);
    if (!target || !isQueuedChat(target) || this.running?.turn.messageId === messageId) throw queueConflict();
    const message = await this.item.findChatMessage(messageId);
    if (message?.role !== 'user' || message.xCancelled) throw queueConflict();
    return { pending, target, message };
  }

  promoteQueued(messageId: string, epoch: number, canInterrupt: boolean) {
    return this.item.withWriteLock(async () => {
      const { pending, target } = await this.queuedChat(messageId);
      if (this.hasRunning && !canInterrupt) throw notSupported('这个身份的 AI 引擎不支持中断。');
      const queued = pending.filter(turn => turn !== target);
      const head = queued.findIndex(turn => !turn.sent);
      queued.splice(head < 0 ? queued.length : head, 0, { ...target, priority: true });
      await this.item.savePendingTurns(queued);
      this.load(queued, epoch);
      return { promoted: true };
    });
  }

  cancelQueued(messageId: string, epoch: number) {
    return this.item.withWriteLock(async () => {
      const { pending, target, message } = await this.queuedChat(messageId);
      const retained = pending.filter(turn => turn !== target);
      await this.item.savePendingTurns(retained);
      try { await this.item.markChatCancelled(messageId); }
      catch (error) {
        await this.item.savePendingTurns(pending);
        throw error;
      }
      this.load(retained, epoch);
      return { message };
    });
  }

  questionTurn(sessionId: string) {
    const running = this.running;
    if (running?.sessionId === sessionId && !running.questionsClosed && this.pending.has(running.turn.messageId)) return running.turn;
  }

  trackPatrolTool(sessionId: string, tool: unknown) {
    const running = this.running;
    if (running?.sessionId !== sessionId || !running.turn.patrol || !this.pending.has(running.turn.messageId)) return;
    const { turn } = running;
    if (tool === 'ask_user' || tool === 'escalate_to_user') turn.patrolNeedsAttention = true;
    return (result: unknown) => {
      const approval = (result as { approval?: { status?: unknown } } | undefined)?.approval;
      if (approval?.status === 'pending') turn.patrolNeedsAttention = true;
    };
  }

  trackPatrolSteer(sessionId: string, send: () => Promise<HarnessSteerResult>) {
    const running = this.running;
    if (running?.sessionId !== sessionId || !running.turn.patrol) return send();
    const { turn } = running;
    const receipt = send();
    const observed = receipt.then(result => {
      if (result?.accepted && result.mode === 'native') turn.patrolNeedsAttention = true;
    }, () => {});
    turn.patrolSteering = turn.patrolSteering ? Promise.all([turn.patrolSteering, observed]).then(() => {}) : observed;
    return receipt;
  }

  async markDispatchSteer(sessionId: string, turn: PersistedTurn) {
    turn.dispatchSteer = true;
    await this.item.withWriteLock(async () => {
      if ((await this.item.requireConfig()).sessionId !== sessionId) return;
      const pending = await this.item.readPendingTurns();
      const sent = pending.find(row => row.messageId === turn.messageId && row.sent);
      if (!sent || sent.dispatchSteer) return;
      sent.dispatchSteer = true;
      await this.item.savePendingTurns(pending);
    });
  }

  async hasDispatchSteer(turn: PersistedTurn) {
    if (turn.dispatchSteer) return true;
    if (this.running?.turn !== turn || !this.running.adopted) return false;
    return (await this.item.readPendingTurns()).some(row => row.messageId === turn.messageId && row.sent && row.dispatchSteer);
  }

  stopQuestions(reason: AskUserCancelReason) {
    if (this.running) this.running.questionsClosed = true;
    this.askUser.cancelScope(`secretary:${this.item.id}`, reason);
  }

  get activeAttachmentTurn() {
    const turn = this.running?.turn;
    if (turn && this.pending.has(turn.messageId)) {
      return { messageId: turn.messageId, sentAttachmentPaths: turn.sentAttachmentPaths ??= new Set<string>() };
    }
  }
  get blocksTools() {
    return !!this.unknownSessionId || (this.running?.turn.escalation && !this.pending.has(this.running.turn.messageId));
  }

  enqueue(entry: SecretaryChatEntry | SecretaryMessage, prompt: string, epoch: number, options?: EnqueueOptions): Promise<SecretaryMessage>;
  enqueue(entry: SecretaryChatEntry, prompt: string, epoch: number,
    options: EnqueueOptions & { shouldWrite: () => boolean }): Promise<SecretaryMessage | undefined>;
  async enqueue(entry: SecretaryChatEntry | SecretaryMessage, prompt: string, epoch: number,
    { deadline, onQueued, patrolWorkspaceIds, patrolIssueCount, priority, shouldWrite }: EnqueueOptions & { shouldWrite?: () => boolean } = {}) {
    if (this.isDisposed()) throw failedPrecondition('Secretary session has been retired.');
    const row = await this.item.withWriteLock(async () => {
      const pending = await this.item.readPendingTurns();
      const row = 'id' in entry ? entry : await this.item.appendChat(entry, shouldWrite);
      if (!row) return;
      const turn: PersistedTurn = { messageId: row.id, chatSeq: row.seq, prompt, escalation: row.escalation, ...(entry.kind === 'patrol' && { patrol: true }),
        ...(row.role === 'system' && row.kind === 'patrol' && patrolIssueCount !== undefined && { patrolIssueCount }),
        ...(priority && { priority: true }),
        ...(entry.kind === 'scheduled-task' && { scheduledTask: true }),
        ...(patrolWorkspaceIds && { patrolWorkspaceIds }), ...(row.groupReply && { groupReplyWorkspaceId: row.groupReply.workspaceId }),
        ...(row.boundaryApproval && { boundaryApproval: row.boundaryApproval }),
        ...(row.teamProposal && { teamProposal: row.teamProposal }),
        ...(row.channelSource && { channelSource: row.channelSource }),
        ...(row.dispatchSource && { dispatchSource: row.dispatchSource }),
        ...(row.attachments && { attachments: row.attachments }), ...(row.mediaAttachments && { mediaAttachments: row.mediaAttachments }),
        ...(row.xAttachmentOnly && { xAttachmentOnly: true }) };
      const behind = pending.findIndex(other => !other.sent && !other.priority &&
        (priority || (other.chatSeq !== undefined && other.chatSeq > row.seq)));
      pending.splice(behind < 0 ? pending.length : behind, 0, turn);
      await this.item.savePendingTurns(pending);
      const local: Turn = { ...turn, epoch, foreground: row.role === 'user' };
      this.pending.set(row.id, local);
      if (priority || behind >= 0) this.load(pending, epoch);
      if (deadline !== undefined) local.timer = setTimeout(() => {
        void this.finish(local, failedReply(idleTimeoutMessage)).catch(this.log);
      }, Math.max(0, deadline - Date.now())).unref();
      return row;
    });
    if (!row) return;
    onQueued?.(row.id);
    this.changed();
    this.kick();
    return row;
  }

  bufferAdoptionEvent(event: HarnessTurnEvent) {
    if (event.type === 'text-delta') {
      const previous = this.adoptionText?.messageId === event.messageId ? this.adoptionText.text : '';
      this.adoptionText = { messageId: event.messageId, text: appendStreamedText(previous, event.delta) };
      return;
    }
    if (event.type === 'metrics' || event.type === 'async-reply' || event.type === 'turn-started' ||
      event.type === 'commands' || isTerminal(event)) this.adoptionEvents.push(event);
  }

  takeAdoptionEvents() {
    this.adoptionText = undefined;
    return this.adoptionEvents.splice(0);
  }

  async adopt({ id, status }: SessionSummary, epoch: number): Promise<AdoptionCompletion | undefined> {
    if (this.isDisposed()) return;
    this.unknownSessionId = status.state === 'running' ? id : undefined;
    const completion = await this.item.withWriteLock(async () => {
      const pending = await this.item.readPendingTurns();
      const turn = pending[0];
      const terminal = this.adoptionEvents.find((event): event is TerminalEvent =>
        isTerminal(event) && event.type !== 'session-closed' && terminalId(event) === turn?.messageId)
        ?? this.adoptionEvents.find((event): event is TerminalEvent => event.type === 'session-closed');
      const running = status.state === 'running' || Boolean(turn?.sent && this.adoptionEvents.some(event =>
        event.type === 'turn-started' && event.messageId === turn.messageId));
      if (turn?.sent && this.checkRuntime && terminal && terminal.type !== 'session-closed' && runtimeTerminal(id, terminal)?.failed) {
        this.load(pending, epoch);
        this.adoptRunning(turn.messageId, id);
        return;
      }
      if (turn?.sent && (terminal || !running)) {
        pending.shift();
        const text = this.adoptionText?.messageId === turn.messageId ? this.adoptionText.text : undefined;
        const reply = await this.prepareReply(terminal ? terminalReply(terminal, text, turn.escalation) : failedReply(deliveryUnverifiedMessage), this.pending.get(turn.messageId));
        await this.item.savePendingTurns(pending);
        if (reply.entry) await this.item.appendChat(this.replyEntry(turn, reply.entry));
        this.unknownSessionId = undefined;
        this.load(pending, epoch);
        return { turn, reply };
      }
      this.load(pending, epoch);
      if (pending[0]?.sent && running) {
        this.unknownSessionId = id;
        this.adoptRunning(pending[0].messageId, id);
      }
    });
    this.kick();
    return completion;
  }

  private load(turns: PersistedTurn[], epoch: number) {
    const previous = new Map(this.pending);
    this.pending.clear();
    for (const turn of turns) {
      const retained = previous.get(turn.messageId);
      if (retained) {
        retained.sent = turn.sent;
        retained.priority = turn.priority;
        if (turn.dispatchSteer) retained.dispatchSteer = true;
      }
      this.pending.set(turn.messageId, retained ?? { ...turn, epoch });
      previous.delete(turn.messageId);
    }
    for (const turn of previous.values()) clearTimeout(turn.timer);
    this.changed();
  }

  restoreQueued(epoch: number) {
    if (this.isDisposed()) return;
    return this.item.withWriteLock(async () => this.load(await this.item.readPendingTurns(), epoch));
  }

  private adoptRunning(messageId: string, sessionId: string) {
    const turn = this.pending.get(messageId)!;
    clearTimeout(turn.timer);
    this.running = { turn, sessionId, adopted: true,
      streamedText: this.adoptionText?.messageId === messageId ? this.adoptionText.text : undefined };
    this.unknownSessionId = undefined;
  }

  clearLocal() {
    for (const turn of this.pending.values()) clearTimeout(turn.timer);
    this.pending.clear();
    this.running = undefined;
    this.restartTurn = undefined;
    this.unknownSessionId = undefined;
  }

  async clearDisk({ preserveLocal = false, preserveUnsent = false, reviewsOnly = false } = {}) {
    if (this.isDisposed()) return [];
    return this.item.withWriteLock(async () => {
      const pending = await this.item.readPendingTurns();
      const keep = (turn: PersistedTurn) => {
        if (preserveLocal && this.pending.has(turn.messageId)) return true;
        if (turn.teamProposal?.userOnly === false) return false;
        return reviewsOnly || (preserveUnsent && !turn.sent && !turn.escalation && !turn.patrol);
      };
      const retained = pending.filter(keep), discarded = pending.filter(turn => !keep(turn));
      if (discarded.length) await this.item.savePendingTurns(retained);
      return discarded;
    });
  }

  async cancelEscalations(workspaceId: string) {
    if (this.isDisposed()) return;
    await this.item.withWriteLock(async () => {
      const pending = await this.item.readPendingTurns();
      const kept = pending.filter(turn => turn.escalation?.workspaceId !== workspaceId);
      if (kept.length !== pending.length) await this.item.savePendingTurns(kept);
    });
    for (const turn of this.pending.values()) {
      if (turn.escalation?.workspaceId !== workspaceId) continue;
      clearTimeout(turn.timer);
      this.pending.delete(turn.messageId);
    }
    this.changed();
  }

  escalationActive(escalation: NonNullable<Turn['escalation']>) {
    return this.idleWatch.isActiveSecretaryEscalation(escalation.workspaceId, escalation.escalatedId, this.item.id);
  }

  async patrolBindingsActive(workspaceIds: readonly string[]) {
    const groups = await Promise.all(workspaceIds.map(id => this.chat.store.workspaceGroup(id).catch(() => undefined)));
    return groups.length > 0 && groups.every(project => project?.group.secretaryId === this.item.id && (project.group.lifecycle ?? 'active') === 'active');
  }

  private async patrolEnabled() {
    const config = await this.item.requireConfig();
    return config.enabled && (config.patrolIntervalMinutes ?? 0) > 0 && resolveSecretaryPermissions(config).groupOperations;
  }

  private async groupTurnAllowed(turn: Turn) {
    if (turn.patrol) return await this.patrolEnabled() && this.patrolBindingsActive(turn.patrolWorkspaceIds ?? []);
    if (turn.boundaryApproval) {
      const { workspaceId, approvalId } = turn.boundaryApproval;
      return this.chat.boundaryApprovals.canDeliverReview(workspaceId, approvalId, this.item.id);
    }
    if (!turn.groupReplyWorkspaceId) return true;
    const project = await this.chat.store.workspaceGroup(turn.groupReplyWorkspaceId).catch(() => undefined);
    return Boolean(project && hasGroupSecretary(project.group, this.item.id));
  }

  async handoff(escalation: SecretaryMessage['escalation'], summary: string) {
    if (!escalation) return;
    const moved = await this.idleWatch.handoffToUser(escalation.workspaceId, escalation.escalatedId, this.item.id, summary).catch(error => {
      this.log(error);
      return false;
    });
    if (moved === true) this.notifyReply(escalationChannelNotice(escalation.groupName, summary));
  }

  kick() {
    if (!this.canDispatch() || this.dispatching) return;
    const head = this.pending.values().next().value;
    if (!head) return this.onIdle?.();
    this.pumping = true;
    void this.dispatch(head).catch(this.log).finally(() => {
      this.pumping = false;
      this.kick();
    });
  }

  private async dispatch(turn: Turn) {
    if (this.beforeDispatch) {
      this.checkingDispatch = true;
      try { if (await this.beforeDispatch(turn)) return; }
      catch (error) {
        await this.finish(turn, failedReply(safeFailureReason(error, '秘书会话未能启动。'), 'not-sent'));
        return;
      }
      finally { this.checkingDispatch = false; }
    }
    if (this.canDispatch()) await this.run(turn);
  }

  private claim(turn: Turn, sessionId: string) {
    return this.queue.run(async () => {
      if (this.isDisposed()) return false;
      return this.claimPending(turn, sessionId);
    });
  }

  private claimPending(turn: Turn, sessionId: string) {
    return this.item.withWriteLock(async () => {
      if (!this.canDispatch() || this.immediateDeliveries || this.running || this.unknownSessionId || !this.pending.has(turn.messageId)) return false;
      if ((await this.item.requireConfig()).sessionId !== sessionId) return false;
      let pending = await this.item.readPendingTurns();
      const sent = pending[0];
      if (sent?.sent) {
        const status = await this.chat.delivery.members.call<HarnessSessionStatus>('harness.status', { sessionId }).catch(() => undefined);
        if (status?.state === 'running') {
          this.load(pending, turn.epoch);
          this.adoptRunning(sent.messageId, sessionId);
          return false;
        }
        pending = pending.slice(1);
        await this.item.savePendingTurns(pending);
        clearTimeout(this.pending.get(sent.messageId)?.timer);
        this.pending.delete(sent.messageId);
      }
      const head = pending[0];
      if (head?.messageId !== turn.messageId || head.sent) {
        this.load(pending, turn.epoch);
        return false;
      }
      if (!await this.groupTurnAllowed(turn)) return 'revoked' as const;
      head.sent = true;
      await this.item.savePendingTurns(pending);
      turn.sent = true;
      if (turn.patrolIssueCount === 0) turn.patrolNeedsAttention ??= false;
      clearTimeout(turn.timer);
      this.running = { turn, sessionId };
      this.changed();
      return true;
    });
  }

  private async run(turn: Turn) {
    try {
      const reply = await this.send(turn);
      if (reply) await this.finish(turn, reply);
    } finally {
      if (this.running?.turn === turn && !this.running.adopted && !turn.restartIntent?.deferred) this.running = undefined;
    }
  }

  private async send(turn: Turn): Promise<Reply | undefined> {
    let attempted = false;
    let sessionId: string | undefined;
    try {
      if (turn.escalation && !(await this.escalationActive(turn.escalation))) return {};
      if (turn.patrol && !await this.patrolEnabled()) return {};
      if (!this.canDispatch()) return;
      let session: Session | undefined;
      try {
        session = await this.open(turn.epoch);
      } catch (error) {
        if (!isOpenTimeout(error) || turn.sent || this.hasActiveSession()) throw error;
        const canRetryOpen = () => !this.isDisposed() && this.canDispatch() && this.pending.get(turn.messageId) === turn;
        if (!canRetryOpen()) return;
        await delay(COLD_START_OPEN_RETRY_DELAY_MS, undefined, { ref: false });
        if (!canRetryOpen()) return;
        if (turn.escalation && !(await this.escalationActive(turn.escalation))) return {};
        if (turn.patrol && !await this.patrolEnabled()) return {};
        if (!canRetryOpen()) return;
        session = await this.open(turn.epoch);
      }
      if (this.pending.get(turn.messageId) !== turn) return;
      if (!session) {
        clearTimeout(turn.timer);
        this.pending.delete(turn.messageId);
        return;
      }
      if (turn.escalation && !(await this.escalationActive(turn.escalation))) return {};
      if (turn.escalation && session.warnings.some(row => row.code === 'HOST_MCP_NAME_CONFLICT'))
        throw failedPrecondition(`身份工具占用了 ${HOST_MCP_BY_SCOPE.secretary}，秘书无法接管空闲巡检。`);
      const scope = { root: this.chat.store.home, parent: this.item.dir };
      const [images, media] = await Promise.all([
        resolveHarnessImages(scope, turn.attachments), resolveSecretaryMediaForPrompt(scope, turn.mediaAttachments),
      ]);
      images.push(...media.images);
      const claimed = await this.claim(turn, session.id);
      if (claimed === 'revoked') return turn.boundaryApproval ? { reviewRevoked: true } : {};
      if (!claimed) return;
      sessionId = session.id;
      const text = turn.prompt + formatAttachmentPromptBlock(images) + media.prompt;
      attempted = true;
      const result = await this.chat.delivery.members.call<HarnessTurnResult>('harness.send', {
        sessionId: session.id, messageId: turn.messageId, text,
        ...(images.length && { attachments: images }),
      });
      const reported = this.runtimeFromEvent(turn, session.id);
      const response = runtimeResult(session.id, turn.messageId, result);
      const runtime = response?.failed ? response : reported?.failed ? reported : response ?? reported;
      const streamedText = this.running?.turn === turn ? this.running.streamedText : undefined;
      if (runtimeTurnInterrupted(result.error ?? reported?.error))
        return interruptedReply(result.text || streamedText, turn.escalation);
      const reply = runtime?.failed && reported?.failed && !result.error ? failedReply(
        sanitizeRuntimeErrorSummary(reported.error ?? '') || deliveryInterruptedMessage,
      ) : turnReply(result);
      return { ...reply, runtime };
    } catch (error) {
      if (!attempted && this.pending.get(turn.messageId) !== turn) return;
      const { outcome, reason } = deliveryIssue(error, attempted || turn.sent === true);
      const reported = sessionId ? this.runtimeFromEvent(turn, sessionId) : undefined;
      const runtime = attempted && sessionId ? withCaughtRuntimeError(sessionId, turn.messageId, error, reported) : reported;
      if (runtimeTurnInterrupted(error))
        return interruptedReply(this.running?.turn === turn ? this.running.streamedText : undefined, turn.escalation);
      const detail = classifyRuntimeTurnError(runtime?.error ?? (error instanceof Error ? error.message : undefined), runtime?.httpStatus);
      const summary = detail?.summary || (reported?.error && sanitizeRuntimeErrorSummary(reported.error));
      return { ...failedReply(summary || (outcome === 'not-sent' ? '消息没发出，' + reason + '。' : reason), outcome), runtime };
    }
  }

  private runtimeFromEvent(turn: Turn, sessionId: string) {
    const terminal = this.running?.turn === turn ? this.running.terminal : undefined;
    return terminal && runtimeTerminal(sessionId, terminal);
  }

  private async finalize(turn: Turn, reply: Reply) {
    const intent = turn.restartIntent;
    const confirmedRestart = intent?.confirmed === true;
    if (!confirmedRestart && (this.isDisposed() || !this.pending.has(turn.messageId))) return;
    if (intent && reply.failure) {
      const failure = intent.deferred ?? failedReply(reply.failure.message, reply.failure.outcome);
      if (intent.confirmed === undefined) {
        intent.deferred = failure;
        return;
      }
      reply = confirmedRestart ? {} : failure;
    }
    try {
      return await this.item.withWriteLock(async () => {
        if (this.isDisposed() && !confirmedRestart) return;
        const pending = await this.item.readPendingTurns();
        const saved = pending.find(row => row.messageId === turn.messageId);
        if (!saved) return;
        if (saved.dispatchSteer) turn.dispatchSteer = true;
        const rest = pending.filter(row => row.messageId !== turn.messageId);
        let prepared = this.isDisposed() ? {} : await this.prepareReply(reply, turn);
        if (this.isDisposed()) {
          if (!confirmedRestart) return;
          prepared = {};
        }
        const persisted = prepared.entry && await this.item.appendChat(this.replyEntry(turn, prepared.entry));
        await this.item.savePendingTurns(rest);
        return persisted ? { ...prepared, persisted } : prepared;
      });
    } finally {
      if (this.running?.turn === turn) this.running = undefined;
      this.pending.delete(turn.messageId);
      clearTimeout(turn.timer);
      this.changed();
    }
  }

  private replyEntry(turn: PersistedTurn, entry: SecretaryChatEntry): SecretaryChatEntry {
    return entry.role === 'secretary' ? { ...entry, replyToMessageId: turn.messageId, anchorSeq: turn.chatSeq } : entry;
  }

  private async prepareReply(reply: Reply, turn?: Turn): Promise<Reply> {
    const entry = reply.entry;
    if (entry?.role !== 'secretary') return reply;
    const paths = extractMarkdownLocalImages(entry.text);
    if (!paths.length) return reply;
    const store = this.chat.store;
    const config = await this.item.requireConfig().catch(() => undefined);
    if (!config) {
      this.warn('Could not resolve the secretary’s configuration.');
      return reply;
    }
    if (!resolveSecretaryPermissions(config).selfAndPreferences) {
      this.warn('Local reply images require the selfAndPreferences permission.');
      return reply;
    }
    const roots = await store.secretaryOutboundProjectRoots(this.item.id).catch(() => undefined);
    if (!roots) {
      this.warn('Could not resolve the secretary’s allowed workspaces.');
      return reply;
    }
    const scope = { root: store.home, parent: this.item.dir, cwd: config.cwd, ...roots };
    const sent = turn ? (turn.sentAttachmentPaths ??= new Set<string>()) : new Set<string>();
    const attachments: ChannelAttachment[] = [];
    let total = 0;
    for (const path of paths) {
      if (attachments.length >= MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE) {
        this.warn('Reply exceeds the attachment count limit.');
        break;
      }
      try {
        const file = await validateOutboundLocalFile(scope, path, { kind: 'image' });
        if (sent.has(file.path)) continue;
        if (total + file.content.length > MAX_CHANNEL_MESSAGE_MEDIA_BYTES) {
          this.warn('Reply exceeds the attachment byte limit.');
          continue;
        }
        const stored = await storeSecretaryOutboundMedia(scope, file);
        if (stored.entry.attachments) (entry.attachments ??= []).push(...stored.entry.attachments);
        if (stored.entry.mediaAttachments) (entry.mediaAttachments ??= []).push(...stored.entry.mediaAttachments);
        attachments.push(stored.channelAttachment);
        sent.add(file.path);
        total += file.content.length;
      } catch (error) {
        this.warn(safeFailureReason(error, 'Could not send the local image.'));
      }
    }
    return attachments.length ? { ...reply, attachments } : reply;
  }

  private async finish(turn: Turn, reply: Reply, emitCompletion = true) {
    if (this.running?.turn === turn) this.stopQuestions('session_closed');
    if (reply.runtime && this.checkRuntime && this.pending.has(turn.messageId) && !turn.restartIntent) {
      if (!reply.runtime.failed) await this.checkRuntime(reply.runtime, async () => false);
      else if (!this.settlingRuntime) {
        this.settlingRuntime = true;
        if (this.running?.turn === turn) this.running = undefined;
        try {
          const outcome = await this.checkRuntime(reply.runtime, () => this.requeueRuntimeTurn(turn));
          if (outcome === 'switched' || outcome === 'deferred') return;
        } finally { this.settlingRuntime = false; }
      }
    }
    const prepared = await this.queue.run(() => this.finalize(turn, reply));
    if (prepared) await this.publishReply(turn, prepared, emitCompletion);
  }

  private requeueRuntimeTurn(turn: Turn) {
    return this.queue.run(() => this.item.withWriteLock(async () => {
      if (this.isDisposed() || !this.pending.has(turn.messageId)) return false;
      const pending = await this.item.readPendingTurns();
      const head = pending[0];
      if (head?.messageId !== turn.messageId) return false;
      head.sent = false;
      delete head.dispatchSteer;
      await this.item.savePendingTurns(pending);
      turn.sent = false;
      delete turn.dispatchSteer;
      return true;
    }));
  }

  private notifyReply(text: string, messageId?: string, attachments?: ChannelAttachment[]) {
    void Promise.resolve(this.onReply?.(text, messageId, attachments)).catch(this.log);
  }

  async handoffReviews(turn: PersistedTurn, revoked = false) {
    if (turn.teamProposal?.userOnly === false) await this.handoffTeamProposal?.(turn.teamProposal.proposalId).catch(this.log);
    await this.handoffBoundaryReview(turn, revoked);
  }

  async handoffBoundaryReview(turn: PersistedTurn, revoked = false) {
    if (!turn.boundaryApproval) return;
    const { workspaceId, approvalId } = turn.boundaryApproval, approvals = this.chat.boundaryApprovals;
    await (revoked ? approvals.routeReview(workspaceId, approvalId, this.item.id)
      : approvals.handoffToUser(workspaceId, approvalId, this.item.id)).catch(this.log);
  }

  private emitReplyCompleted(row: SecretaryMessage, autoPatrolRoutine = false) {
    if (row.role !== 'secretary' || this.isDisposed()) return;
    this.chat.store.host.emitEvent(SECRETARY_REPLY_COMPLETED_EVENT, {
      secretaryId: this.item.id, secretaryName: row.xAuthorSnapshot?.name ?? '秘书',
      messageId: row.id, seq: row.seq, text: row.text, autoPatrolRoutine,
    });
  }

  private async publishReply(turn: PersistedTurn | Turn, reply: Reply, emitCompletion = true) {
    const { entry, failure, attachments, reviewRevoked, persisted } = reply;
    if (!isInternalDispatch(turn)) {
      if (entry?.role === 'secretary') {
        this.notifyReply(entry.text, turn.messageId, attachments);
        if (emitCompletion && persisted) {
          let autoPatrolRoutine = isRoutinePatrolReply(turn, reply);
          // The engine may complete the turn before the steer response arrives.
          if (autoPatrolRoutine && 'patrolSteering' in turn) {
            await turn.patrolSteering;
            autoPatrolRoutine = turn.patrolNeedsAttention === false;
          }
          this.emitReplyCompleted(persisted, autoPatrolRoutine);
        }
      } else if (failure && !turn.escalation) this.onFailure?.(turn.messageId, failure.outcome);
    }
    if (failure) await this.handoff(turn.escalation, failure.message);
    await this.handoffReviews(turn, reviewRevoked);
  }

  private rememberAsyncReply(replyId: string) {
    this.seenAsyncReplies.add(replyId);
    if (this.seenAsyncReplies.size > 500) {
      const oldest = this.seenAsyncReplies.values().next().value;
      if (oldest !== undefined) this.seenAsyncReplies.delete(oldest);
    }
  }

  recordAsyncReply(event: Extract<HarnessTurnEvent, { type: 'async-reply' }>, isCurrentSession: () => boolean, emitCompletion = true, completedTurn?: PersistedTurn) {
    const replyId = event.replyId.trim();
    const text = event.text.trim();
    if (!replyId || !text || this.seenAsyncReplies.has(replyId)) return;
    this.rememberAsyncReply(replyId);
    const turn = this.running?.turn;
    let wrote = false;
    void this.queue.run(async () => {
      if (this.isDisposed() || !isCurrentSession()) return;
      return this.item.withWriteLock(async () => {
        if (!isCurrentSession() || await this.item.hasAsyncReply(replyId)) return;
        if (turn && await this.hasDispatchSteer(turn)) turn.dispatchSteer = true;
        const reply = await this.prepareReply({ entry: { role: 'secretary', kind: 'chat', text, asyncReplyId: replyId } }, turn);
        const row = await this.item.appendChat(reply.entry!, () => !this.isDisposed() && isCurrentSession());
        if (!row) return;
        wrote = true;
        return { row, attachments: reply.attachments };
      });
    }).then(reply => {
      if (!reply) {
        if (!wrote && !isCurrentSession()) this.seenAsyncReplies.delete(replyId);
        return;
      }
      this.changed();
      if (!isInternalDispatch(completedTurn ?? turn)) {
        this.notifyReply(text, reply.attachments?.length ? turn?.messageId : undefined, reply.attachments);
        if (emitCompletion) this.emitReplyCompleted(reply.row);
      }
    }).catch(error => {
      if (!wrote) this.seenAsyncReplies.delete(replyId);
      this.log(error);
    });
  }

  onSessionEvent(sessionId: string, event: HarnessTurnEvent, emitCompletion = true) {
    const running = this.running;
    if (event.type === 'text-delta' && running?.sessionId === sessionId && running.turn.messageId === event.messageId && !running.terminal) {
      running.streamedText = appendStreamedText(running.streamedText ?? '', event.delta);
    }
    if (!isTerminal(event)) return;
    const matches = running?.sessionId === sessionId && (event.type === 'session-closed' || terminalId(event) === running.turn.messageId);
    if (matches) this.stopQuestions('session_closed');
    if (matches && event.type !== 'session-closed') {
      running.terminal = event;
      if (running.adopted && !running.turn.restartIntent) {
        void this.finish(running.turn, { ...terminalReply(event, running.streamedText, running.turn.escalation), runtime: runtimeTerminal(sessionId, event) }, emitCompletion)
          .catch(this.log).finally(() => this.kick());
        return;
      }
    }
    void this.queue.run(async () => {
      if (this.unknownSessionId === sessionId) {
        this.unknownSessionId = undefined;
        this.changed();
      }
      if (!running || !matches || this.running !== running) return;
      const turn = running.turn;
      if (!running.adopted && !turn.restartIntent) return;
      const terminal = terminalReply(event, running.streamedText, turn.escalation);
      if (!running.adopted && !terminal.failure) return;
      const reply = await this.finalize(turn, terminal);
      if (reply) return { turn, reply };
    }).then(result => {
      if (result) return this.publishReply(result.turn, result.reply, emitCompletion);
    }).catch(this.log).finally(() => this.kick());
  }

  publishAdoption({ turn, reply }: AdoptionCompletion) {
    return this.publishReply(turn, reply, false);
  }
}
