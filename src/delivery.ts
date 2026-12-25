import { randomUUID } from 'node:crypto';
import { busy, failedPrecondition, HARNESS_STEER_REASONS, invalidArgument, notSupported, type HarnessImageAttachment, type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult, type PluginLogger, type SerializedVortexError } from '@hikoo-core/ai-law-contracts';
import { readCatalog, resolveIdentity, writeCursors, type Document, type Group } from '@hikoo-core/ai-scroll-spec';
import { SerialQueue } from '@hikoo-core/ai-tide-core';
import { formatAttachmentPromptBlock, groupImageScope, resolveHarnessImages } from './attachments.js';
import { deliveryFollowUpMessage, deliveryInterruptedMessage, deliveryIssue, deliveryUnverifiedMessage,
  sandboxWriteDenial, sandboxWriteDeniedMessage } from './delivery-errors.js';
import { classifyRuntimeTurnError, runtimeResult, runtimeTerminal, runtimeTurnInterrupted, sanitizeRuntimeErrorSummary, withCaughtRuntimeError,
  type RuntimeFallbackOutcome, type RuntimeTurnObservation } from './fallback.js';
import { GroupStore, id, idleSettings, isActiveGroup, type GroupHistory, type Project, type Snapshot } from './store.js';
import { Members, type SessionSummary } from './members.js';
import { effectiveModelBuckets, isBlockingExhaustion, liveQuotaScope, quotaBucketLabel, quotaWarning, type GatewayQuota } from './quota.js';
import type { FallbackTrigger } from './member-fallback.js';
import { composePromptWithQuotes } from './quotes.js';
import { AUTO_ROTATE_HANDOFF, canDispatch, ccContext, deliveries, deliveryResult, displayLine, groupDeliveryPriority, IDLE_WATCH_LEAD, isIdleReminderCancelled, memberDisplayName, memberRef, mustDeliverBehindCursor, pair, pendingBatch, projectMessageText, RUNTIME_FALLBACK_REQUEUE, SCHEDULED_TASK, secretaryAuthor, USER_INTERRUPT_QUEUED, USER_QUEUED, type Delivery, type DeliveryIntent, type Message } from './rules.js';
import type { SessionAutoRotator } from './session-rotation.js';
import type { LiveTurnTracker } from './live-turns.js';

const FALLBACK = 'STEER_FALLBACK_QUEUED';
const waitsForIdle = (reason?: string) =>
  reason === FALLBACK || reason === IDLE_WATCH_LEAD || reason === AUTO_ROTATE_HANDOFF || reason === SCHEDULED_TASK ||
  reason === USER_QUEUED || reason === USER_INTERRUPT_QUEUED;
const UNSUPPORTED = 'STEER_UNSUPPORTED';
const RECHECK_MS = 1500;
const steerStateUnknown = () => failedPrecondition('Member run state could not be confirmed.', { code: HARNESS_STEER_REASONS.STATE_UNKNOWN });
const REPLY_QUOTE_MAX = 4000;
type Attempt = { message: Message; delivery: Delivery; previousReason?: string; replyTarget?: Message };
type CcContext = { messages: Message[]; total: number };
type Batch = { attempts: Attempt[]; group: Group; cc: CcContext; quoteTargets?: ReadonlyMap<string, Message> };
const NO_CC: CcContext = { messages: [], total: 0 };
type ExplicitAttempt = Attempt & { group: Group };
type Receipt = Pick<DeliveryIntent, 'status' | 'reason' | 'xTurnId' | 'xSteerSessionId' | 'xDeliveryError'>;
type DeliveryFailure = ReturnType<typeof deliveryIssue> & { sessionId: string; hard?: boolean };
type FinishOptions = { advanceCursor?: boolean; failure?: DeliveryFailure; targetId?: string };
type AfterSend = 'drain' | 'recheck' | 'check-rotation';
type FinishedTurn = Extract<HarnessTurnEvent, { type: 'turn-completed' | 'turn-failed' }>;
type SteerSession = Pick<SessionSummary, 'id' | 'targetId'>;
type GroupSession = SteerSession & { recordId: string };

const finishedTurnId = (event: FinishedTurn) => event.type === 'turn-failed' ? event.messageId : event.result.messageId;
const sendTurnKey = (sessionId: string, turnId: string) => `${sessionId}\0${turnId}`;

const hardDeliveryCodes = new Set(['UNAVAILABLE', 'UNAUTHORIZED', 'FORBIDDEN', 'LOGIN_REQUIRED',
  'QUOTA_EXHAUSTED', 'GATEWAY_QUOTA_EXHAUSTED', 'HARNESS_UNAVAILABLE']);
const hardDeliveryFailure = ({ code, detailCode }: ReturnType<typeof deliveryIssue>) =>
  hardDeliveryCodes.has(code) || (detailCode !== undefined && hardDeliveryCodes.has(detailCode));
const sessionClosedError = /(?:session is closed|transport closed)\.?$/i;

function sendReceipt(result?: HarnessTurnResult): Receipt {
  const denied = sandboxWriteDenial(result?.error);
  if (denied) return { status: 'failed', reason: sandboxWriteDeniedMessage, xDeliveryError: denied };
  if (runtimeTurnInterrupted(result?.error)) return { status: 'delivered', reason: deliveryInterruptedMessage };
  if (result?.error && result.complete !== true)
    return { status: 'failed', reason: sanitizeRuntimeErrorSummary(result.error) || deliveryInterruptedMessage };
  const status = deliveryResult(result);
  const reason = status === 'failed' ? deliveryIssue(undefined, false).reason
    : status === 'unverified' ? deliveryUnverifiedMessage
    : result?.complete === false ? deliveryInterruptedMessage : result?.error ? deliveryFollowUpMessage : undefined;
  return { status, reason };
}

function clipReplyQuote(text: string): string {
  if (text.length <= REPLY_QUOTE_MAX) return text;
  const chars = Array.from(text);
  return chars.length > REPLY_QUOTE_MAX ? `${chars.slice(0, REPLY_QUOTE_MAX).join('')}…` : text;
}

function formatQuote(text: string): string {
  return clipReplyQuote(text).split(/\r?\n/).map(line => `> ${line}`).join('\n');
}

function deliveryText({ attempts, group, cc, quoteTargets }: Batch, memberId: string, mode: 'send' | 'steer',
  images?: ReadonlyMap<string, HarnessImageAttachment[]>) {
  const nameOf = (id: string) => {
    const member = group.members.find(m => m.id === id);
    return displayLine(member ? memberDisplayName(member) : id);
  };
  const sender = (message: Message) => {
    if (secretaryAuthor(message)) return '秘书';
    return message.from === 'user' ? '用户' : message.from === 'system' ? '系统' : nameOf(message.from);
  };
  const destination = `${nameOf(memberId)} · ${displayLine(group.name)}`;
  const marker = mode === 'steer' ? ' mode=steer' : '';
  const metadata = ({ message }: Attempt) =>
    `seq=${message.seq} id=${message.id} from=${message.from}${!message.quotes?.length && message.replyTo ? ` replyTo=${message.replyTo}` : ''}${marker}`;
  const textOf = (message: Message) => {
    const quotes = message.quotes?.map(quote => {
      const original = quote.whole === true ? quoteTargets?.get(quote.messageId) : undefined;
      return original ? { ...quote, excerpt: clipReplyQuote(projectMessageText(original, memberId, '')) } : quote;
    });
    return composePromptWithQuotes(projectMessageText(message, memberId), quotes, message.xQuoteOnly) +
      formatAttachmentPromptBlock(images?.get(message.id) ?? []);
  };
  let ccBlock = '';
  if (cc.messages.length > 0) {
    const header = cc.total > cc.messages.length
      ? `[抄送给你的上文（展示最近 ${cc.messages.length} / 共 ${cc.total} 条，仅供参考）]`
      : `[抄送给你的上文（共 ${cc.total} 条，仅供参考）]`;
    const items = cc.messages.map(m => `- seq=${m.seq}（来自 ${sender(m)}）：${projectMessageText(m, memberId, '')}`).join('\n');
    ccBlock = `\n\n${header}\n${items}`;
  }
  if (attempts.length === 1) {
    const [attempt] = attempts, { message, replyTarget } = attempt;
    const text = textOf(message);
    const header = replyTarget
      ? `${destination}｜来自 ${sender(message)}（回复 #${replyTarget.seq} ${sender(replyTarget)}）：\n${formatQuote(projectMessageText(replyTarget, memberId, ''))}\n\n`
      : `${destination}｜来自 ${sender(message)}：`;
    return `${header}${text}${ccBlock}\n\n---\n[群聊元信息] ${metadata(attempt)}`;
  }
  const body = attempts.map(({ message, replyTarget }, index) => {
    const text = textOf(message);
    return replyTarget
      ? `#${index + 1}（来自 ${sender(message)}，回复 #${replyTarget.seq} ${sender(replyTarget)}）：\n${formatQuote(projectMessageText(replyTarget, memberId, ''))}\n\n${text}`
      : `#${index + 1}（来自 ${sender(message)}）：${text}`;
  }).join('\n\n');
  const rows = attempts.map((attempt, index) => `- #${index + 1}: ${metadata(attempt)}`).join('\n');
  return `${destination}｜共 ${attempts.length} 条群消息\n${body}${ccBlock}\n\n---\n[群聊元信息]\n${rows}`;
}

function steerReceipt(result: HarnessSteerResult, explicit: boolean, failure?: DeliveryFailure): Receipt {
  if (result.accepted) return { status: 'delivered', reason: result.mode === 'native' ? 'STEER_INJECTED' : 'STEER_QUEUED' };
  if (failure) return { status: 'failed', reason: failure.reason };
  if (!explicit) return { status: 'queued', reason: FALLBACK };
  const nonRetryable = result.reason === HARNESS_STEER_REASONS.TURN_ENDED || result.reason === UNSUPPORTED;
  return { status: 'failed', reason: nonRetryable ? result.reason : '消息没能插入当前回合，请先查看成员会话状态。' };
}

export class DeliveryQueue {
  readonly sending = new Set<string>();
  readonly steering = new Set<string>();
  readonly activeReminderDelivery = new Map<string, Set<string>>();
  readonly activePatrolDelivery = new Set<string>();
  private readonly checks = new Map<string, { again: boolean }>();
  private readonly steerQueues = new Map<string, { queue: SerialQueue; pending: number }>();
  private readonly interruptWrites = new Set<string>();
  private readonly interrupts = new Map<string, { sessionId: string; receipt: Promise<string | undefined> }>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly failureNotices = new Map<string, number>();
  private readonly pendingTurns = new Set<string>();
  private readonly settledTurns = new Map<string, FinishedTurn>();
  private readonly runtimeSettling = new Set<string>();
  private sessionRotator?: Pick<SessionAutoRotator, 'checkAndRotate' | 'isRotating'>;
  private closed = false;

  constructor(readonly store: GroupStore, readonly members: Members, readonly logger: PluginLogger, readonly quota?: GatewayQuota,
    private readonly options: { failureCooldownMs?: number; onMemberStopping?: (workspaceId: string, memberId: string) => void;
      onMemberStopped?: (workspaceId: string) => Promise<void>;
      onFallbackCheck?: (workspaceId: string, memberId: string, trigger?: FallbackTrigger) => Promise<boolean | void>;
      onRuntimeTurn?: (workspaceId: string, memberId: string, turn: RuntimeTurnObservation, requeue?: () => Promise<void>) => Promise<RuntimeFallbackOutcome>;
      liveTurns?: LiveTurnTracker } = {}) {}

  get liveTurns() { return this.options.liveTurns; }
  isInterrupting(key: string) { return this.interruptWrites.has(key) || this.interrupts.has(key); }
  isSettlingRuntimeTurn(key: string) { return this.runtimeSettling.has(key); }

  private async memberBuckets(workspaceId: string, memberId: string, session: Awaited<ReturnType<Members['find']>> | null): Promise<readonly string[] | undefined> {
    const quota = this.quota;
    if (!quota || !session?.quotaScope || session.quotaScope.scope === 'gateway') return undefined;
    const resolve = (target?: string, model?: string) => quota.resolveModelBuckets(target, model);
    if (session.servedModel?.trim() || session.status.metrics?.model?.trim()) return effectiveModelBuckets(undefined, undefined, session, resolve);
    const [catalog, group] = await Promise.all([
      readCatalog(this.store.home, ['identity', 'harness']),
      this.store.workspaceGroup(workspaceId).then(project => project?.group).catch(() => undefined),
    ]);
    const member = group?.members.find(row => row.id === memberId);
    return member && effectiveModelBuckets(memberRef(member), catalog, session, resolve);
  }

  reconcileFallback(workspaceId: string, memberId: string, trigger?: FallbackTrigger) {
    return this.options.onFallbackCheck?.(workspaceId, memberId, trigger);
  }

  async reconcileRuntimeTurn(workspaceId: string, memberId: string, turn?: RuntimeTurnObservation, requeue?: () => Promise<void>) {
    if (!turn || !this.options.onRuntimeTurn) return;
    const key = this.members.key(workspaceId, memberId);
    if (!turn.failed) return this.options.onRuntimeTurn(workspaceId, memberId, turn);
    if (this.runtimeSettling.has(key)) return;
    this.runtimeSettling.add(key);
    const wasSending = this.sending.delete(key);
    try { return await this.options.onRuntimeTurn(workspaceId, memberId, turn, requeue); }
    finally {
      if (wasSending) this.sending.add(key);
      this.runtimeSettling.delete(key);
    }
  }

  setSessionRotator(rotator: Pick<SessionAutoRotator, 'checkAndRotate' | 'isRotating'>) { this.sessionRotator = rotator; }
  isRotating(workspaceId: string, memberId: string) { return this.sessionRotator?.isRotating(workspaceId, memberId) ?? false; }

  close() {
    this.closed = true;
    this.checks.clear();
    this.failureNotices.clear();
    this.pendingTurns.clear();
    this.settledTurns.clear();
    this.runtimeSettling.clear();
    this.interruptWrites.clear();
    this.interrupts.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
  }

  async stop(p: Document, options?: Parameters<Members['stop']>[1]) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId), key = this.members.key(workspaceId, memberId);
    const stopped = await this.members.stop(p, { ...options,
      onStopping: options?.quotaFallback ? undefined : () => this.options.onMemberStopping?.(workspaceId, memberId),
    });
    if (stopped.stopped) {
      this.checks.delete(key);
      this.clearRecheck(key);
      await this.options.onMemberStopped?.(workspaceId);
    }
    return stopped;
  }

  kick(workspaceId: string, memberId?: string) {
    void this.pump(workspaceId, memberId).catch(error => {
      if (!this.closed) this.logger.error('Group delivery failed.', { workspaceId, message: String(error) });
    });
  }

  // The workspace queue serializes group sends. Reserve the members while writing so their private queues also wait.
  async withInterruptTargets<T>(project: Project, recipients: readonly string[], requested: string | undefined,
    write: (targets: { memberId: string; sessionId: string }[]) => Promise<T>) {
    if (requested && !recipients.includes(requested)) throw invalidArgument('The member to interrupt must receive the message.');
    if (!isActiveGroup(project) || !recipients.length) return write([]);
    const { workspaceId } = project;
    const targets = requested ? [requested] : recipients;
    for (const memberId of targets) this.interruptWrites.add(this.members.key(workspaceId, memberId));
    try {
      return await write(await this.interruptTargets(project, targets, requested));
    } finally {
      for (const memberId of targets) {
        const key = this.members.key(workspaceId, memberId);
        this.interruptWrites.delete(key);
        if (!this.interrupts.has(key)) {
          this.kick(workspaceId, memberId);
          this.members.kickDirectQueue(workspaceId, memberId);
        }
      }
    }
  }

  private async interruptTargets({ workspaceId, root, group }: Project, targets: readonly string[], requested?: string) {
    const [adapters, sessions] = await Promise.all([
      this.members.adapters().catch(error => { if (requested) throw error; return []; }),
      Promise.all(targets.map(memberId => this.members.find(workspaceId, memberId, undefined, root).catch(() => undefined))),
    ]);
    const result: { memberId: string; sessionId: string }[] = [];
    for (const [index, memberId] of targets.entries()) {
      const session = sessions[index];
      if (!requested && session?.status.state !== 'running') continue;
      let adapterId = session?.targetId;
      if (!adapterId && requested) {
        const member = group.members.find(row => row.id === memberId)!;
        const { resources } = await readCatalog(this.store.home, ['identity', 'harness']);
        adapterId = resolveIdentity(resources, memberRef(member)).harness?.targetId;
      }
      if (!adapters.some(adapter => adapter.targetId === adapterId && adapter.capabilities?.interrupt === true)) {
        if (requested) throw notSupported('This member adapter does not support interrupting a turn.');
        continue;
      }
      if (session?.status.state === 'running' && !this.members.isInTui(workspaceId, memberId))
        result.push({ memberId, sessionId: session.id });
    }
    return result;
  }

  // Called with the workspace queue held, after the message and its delivery are durable.
  interruptQueuedTurn(workspaceId: string, memberId: string, sessionId: string) {
    const key = this.members.key(workspaceId, memberId);
    if (this.closed || this.store.isArchiving(workspaceId) || this.store.isDeleting(workspaceId) ||
        !this.members.isCurrentSession(workspaceId, memberId, sessionId) || this.members.isInTui(workspaceId, memberId)) return;
    const previous = this.interrupts.get(key);
    if (previous?.sessionId === sessionId) return previous.receipt;
    const receipt = Promise.resolve().then(() => this.members.call('harness.interrupt', { sessionId })).then(() => memberId).catch(error => {
      this.logger.warn('Could not interrupt a member turn. The new message remains queued.', { workspaceId, memberId, message: String(error) });
      return undefined;
    }).finally(() => {
      if (this.interrupts.get(key)?.receipt !== receipt) return;
      this.interrupts.delete(key);
      void this.members.scheduleIdleReclaim(workspaceId, memberId, sessionId);
      this.kick(workspaceId, memberId);
      this.members.kickDirectQueue(workspaceId, memberId);
    });
    this.interrupts.set(key, { sessionId, receipt });
    return receipt;
  }

  async all(recovery?: { sessionId: string; event: FinishedTurn }) {
    if (this.closed) return;
    const owner = recovery && this.members.ownerOf(recovery.sessionId);
    let turn = recovery?.event;
    if (recovery && owner) {
      const key = sendTurnKey(recovery.sessionId, finishedTurnId(recovery.event));
      if (this.pendingTurns.has(key)) {
        this.settledTurns.set(key, recovery.event);
        if (this.settledTurns.size > 256) this.settledTurns.delete(this.settledTurns.keys().next().value!);
        turn = undefined;
      } else {
        const observation = runtimeTerminal(recovery.sessionId, recovery.event);
        if (observation && this.members.captureDirectRuntimeTurn(owner.workspaceId, owner.memberId, observation)) turn = undefined;
      }
    }
    if (owner && recovery?.event.type === 'turn-completed' && recovery.event.result.accepted && !recovery.event.result.error) {
      const { workspaceId, memberId } = owner;
      await this.store.queue.run(workspaceId, async () => {
        if (this.closed) return;
        const snapshot = await this.store.snapshot(workspaceId);
        await this.advanceUnverifiedSteerCursor(snapshot, memberId, recovery.sessionId);
      }).catch(error => {
        if (!this.closed) this.logger.error('Could not advance group steering cursor.', { workspaceId, message: String(error) });
      });
    }
    const { resources } = await readCatalog(this.store.home, ['workspace']);
    for (const { id: workspaceId } of resources) {
      const project = await this.store.workspaceGroup(workspaceId).catch(() => undefined);
      if (!project) continue;
      const active = isActiveGroup(project);
      if (turn && recovery && (owner ? owner.workspaceId === workspaceId : active)) {
        await this.recoverTurn(workspaceId, recovery.sessionId, turn, owner?.memberId).catch(error => {
          if (!this.closed) this.logger.error('Could not recover a group delivery receipt.', { workspaceId, message: String(error) });
        });
      }
      if (active) this.kick(workspaceId);
    }
  }

  async advanceCursorSafely(snapshot: Snapshot, memberId: string, targetSeq: number) {
    const before = snapshot.cursors[memberId] ?? 0;
    if (targetSeq <= before) return;
    const next = pendingBatch(snapshot.events, memberId, before).messages.find(message => message.seq > before);
    const cursor = next ? Math.min(targetSeq, next.seq - 1) : targetSeq;
    if (cursor <= before) return;
    snapshot.cursors[memberId] = cursor;
    await writeCursors(snapshot.root, snapshot.cursors);
  }

  private advanceReceiptCursor(snapshot: Snapshot, memberId: string, receipts: Delivery[]) {
    if (!receipts.length) return;
    const messageIds = new Set(receipts.map(receipt => receipt.messageId));
    for (let i = snapshot.events.length - 1; i >= 0; i--) {
      const row = snapshot.events[i];
      if (row.type === 'message' && messageIds.has(row.id)) return this.advanceCursorSafely(snapshot, memberId, row.seq);
    }
  }

  advanceUnverifiedSteerCursor(snapshot: Snapshot, memberId: string, sessionId: string) {
    if (!this.members.isCurrentSession(snapshot.workspaceId, memberId, sessionId)) return;
    return this.advanceReceiptCursor(snapshot, memberId, [...deliveries(snapshot.events).values()].filter(receipt =>
      receipt.to === memberId && receipt.status === 'unverified' && receipt.xSteerSessionId === sessionId && receipt.reason !== 'STEER_SENDING'));
  }

  async confirmSteerReceipts(snapshot: Snapshot, memberId: string, receipts: Delivery[], reason: 'STEER_INJECTED' | 'MEMBER_CONFIRMED') {
    for (const { messageId, auto } of receipts)
      await this.store.append(snapshot, { type: 'delivery', messageId, to: memberId, auto, status: 'delivered', reason });
    await this.advanceReceiptCursor(snapshot, memberId, receipts);
  }

  async onSteerAccepted(sessionId: string, attemptId: string) {
    const owner = this.members.ownerOf(sessionId);
    if (this.closed || !owner) return;
    const { workspaceId, memberId } = owner;
    const confirm = () => this.store.queue.run(workspaceId, async () => {
      const snapshot = await this.store.snapshot(workspaceId);
      if (this.closed || !this.members.isCurrentSession(workspaceId, memberId, sessionId)
        || !snapshot.group.members.some(member => member.id === memberId && member.disabled !== true)) return;
      const receipts = [...deliveries(snapshot.events).values()].filter(receipt =>
        receipt.to === memberId && receipt.status === 'unverified' && receipt.xSteerSessionId === sessionId
        && (receipt.xTurnId ?? receipt.id) === attemptId);
      if (!receipts.length) return false;
      this.members.clearSoftDeliveryError(workspaceId, memberId, sessionId, true, attemptId);
      await this.confirmSteerReceipts(snapshot, memberId, receipts, 'STEER_INJECTED');
      return true;
    });
    const lane = this.steerQueues.get(this.members.key(workspaceId, memberId));
    const confirmed = await (lane ? lane.queue.run(confirm) : confirm());
    if (confirmed) this.kick(workspaceId, memberId);
  }

  private async recoverTurn(workspaceId: string, sessionId: string, event: FinishedTurn, ownerId?: string) {
    if (this.closed) return;
    const turnId = finishedTurnId(event);
    const batch = await this.store.queue.run(workspaceId, async () => {
      const { events } = await this.store.snapshot(workspaceId);
      const first = events.find((row): row is Delivery => row.type === 'delivery' && row.id === turnId
        && row.status === 'unverified' && row.reason === 'SENDING');
      if (!first || (ownerId !== undefined && first.to !== ownerId)) return;
      const confirmed = event.type === 'turn-completed' && event.result.accepted && !event.result.error;
      const messages = new Map(events.filter((row): row is Message => row.type === 'message').map(row => [row.id, row]));
      const attempts: Attempt[] = [];
      for (const delivery of deliveries(events).values()) {
        const linked = delivery.xTurnId === turnId;
        if (delivery.to !== first.to || (delivery.id !== turnId && !linked)) continue;
        const sending = delivery.status === 'unverified' && delivery.reason === 'SENDING';
        if (!sending && !(confirmed && linked && delivery.status === 'failed')) continue;
        const message = messages.get(delivery.messageId);
        if (message) attempts.push({ message, delivery });
      }
      return { attempts, memberId: first.to };
    });
    const observation = runtimeTerminal(sessionId, event);
    if (ownerId) {
      const outcome = await this.reconcileRuntimeTurn(workspaceId, ownerId, observation,
        batch?.attempts.length ? () => this.requeueRuntimeBatch(workspaceId, ownerId, turnId, batch.attempts) : undefined);
      if (outcome === 'switched') return;
      void this.reconcileFallback(workspaceId, ownerId);
    }
    if (batch?.attempts.length) {
      const receipt: Receipt = event.type === 'turn-failed'
        ? runtimeTurnInterrupted(event.error) ? { status: 'delivered', reason: deliveryInterruptedMessage }
          : { status: 'failed', reason: sanitizeRuntimeErrorSummary(event.error) || deliveryUnverifiedMessage, xTurnId: turnId }
        : sendReceipt(event.result);
      await this.finishQueued(workspaceId, batch.memberId, batch.attempts, () => receipt, { advanceCursor: true });
    }
  }

  async pump(workspaceId: string, memberId?: string) {
    if (this.closed || this.store.isArchiving(workspaceId)) return;
    const snapshot = await this.store.snapshot(workspaceId);
    if (!isActiveGroup(snapshot)) return;
    const members = memberId === undefined ? snapshot.group.members : snapshot.group.members.filter(m => m.id === memberId);
    if (memberId !== undefined && !members.length) this.clearRecheck(this.members.key(workspaceId, memberId));
    const queued = new Map<string, boolean>(), imageTargets = new Set<string>();
    const images = new Set(snapshot.events.filter((event): event is Message => event.type === 'message' && !!(event as Message).attachments?.length).map(event => event.id));
    const idleWatchActive = idleSettings(snapshot.group).active;
    for (const d of deliveries(snapshot.events).values()) {
      if (d.reason === IDLE_WATCH_LEAD && !idleWatchActive) continue;
      if (d.status === 'queued' && images.has(d.messageId)) imageTargets.add(d.to);
      if (d.status === 'queued') queued.set(d.to, queued.get(d.to) === true || !waitsForIdle(d.reason));
    }
    for (const member of members) {
      const key = this.members.key(workspaceId, member.id);
      if (member.disabled === true) { this.clearRecheck(key); continue; }
      const steerable = queued.get(member.id);
      if (steerable === undefined) { this.clearRecheck(key); continue; }
      if (member.fallbackRun?.stopped) {
        void this.reconcileFallback(workspaceId, member.id, 'queued');
        continue;
      }
      void this.dispatch(workspaceId, member.id, steerable && !imageTargets.has(member.id))
        .catch(error => this.logger.error('Member delivery failed.', { workspaceId, memberId: member.id, message: String(error) }));
    }
  }

  async failQueuedForMember(snapshot: GroupHistory, memberId: string, reason = 'MEMBER_DISABLED') {
    const member = snapshot.group.members.find(row => row.id === memberId);
    for (const d of deliveries(snapshot.events).values()) {
      if (d.to === memberId && d.status === 'queued') {
        await this.store.append(snapshot, { type: 'delivery', messageId: d.messageId, to: memberId, auto: d.auto, status: 'failed', reason,
          ...(!isIdleReminderCancelled(reason) && { xTargetSnapshot: { name: member ? memberDisplayName(member) : memberId } }) });
      }
    }
  }

  async dispatchPatrol(
    workspaceId: string,
    memberId: string,
    buildPrompt: (snapshot: Snapshot) => Promise<{ text: string; maxSeq: number } | null>,
  ): Promise<{ outcome: 'delivered' | 'busy' | 'skipped'; maxSeq?: number }> {
    const key = this.members.key(workspaceId, memberId);
    if (this.closed || this.isRotating(workspaceId, memberId) || this.steering.has(key) || this.sending.has(key) || this.checks.has(key) ||
      this.members.isChanging(workspaceId, memberId) || this.members.isInTui(workspaceId, memberId)) {
      return { outcome: 'busy' };
    }
    const check = { again: false };
    this.checks.set(key, check);
    this.sending.add(key);
    this.activePatrolDelivery.add(key);
    let sendStarted = false;
    let sessionId: string | undefined;
    const releaseCheck = () => {
      if (this.checks.get(key) === check) {
        this.checks.delete(key);
        if (check.again) this.kick(workspaceId, memberId);
      }
    };
    const releaseAll = () => {
      this.activePatrolDelivery.delete(key);
      this.sending.delete(key);
      releaseCheck();
      if (sessionId) void this.members.scheduleIdleReclaim(workspaceId, memberId, sessionId);
      if (sendStarted && !this.closed) this.kick(workspaceId, memberId);
    };
    try {
      const snapshot = await this.store.snapshot(workspaceId);
      const target = snapshot.group.members.find(m => m.id === memberId);
      if (!isActiveGroup(snapshot) || !target || target.disabled === true) return { outcome: 'skipped' };
      const pending = pendingBatch(snapshot.events, memberId, snapshot.cursors[memberId] ?? 0);
      if (pending.pending.length > 0) {
        check.again = true;
        return { outcome: 'skipped' };
      }
      const session = await this.members.find(workspaceId, memberId).catch(() => null);
      sessionId = session?.id;
      const scope = liveQuotaScope(session ?? undefined, this.quota?.bucketedTargets());
      const buckets = await this.memberBuckets(workspaceId, memberId, session);
      if (!session || this.quota?.isScopeExhaustedForBuckets(scope, buckets)) return { outcome: 'skipped' };
      if (session.status.state === 'running' || session.status.state === 'starting') return { outcome: 'busy' };
      if (!canDispatch(session.status.state)) return { outcome: 'skipped' };
      const built = await buildPrompt(snapshot);
      if (this.members.isInTui(workspaceId, memberId) || this.members.isChanging(workspaceId, memberId)) return { outcome: 'busy' };
      if (!built || this.closed || this.quota?.isScopeExhaustedForBuckets(scope, buckets)) return { outcome: 'skipped' };
      const send = await this.submitWhileActive(workspaceId, memberId, () => {
        if (!this.members.canDispatchTo(workspaceId, memberId, session.id) || this.members.isInTui(workspaceId, memberId) ||
            this.quota?.isScopeExhaustedForBuckets(scope, buckets)) return;
        sendStarted = true;
        return this.members.call<HarnessTurnResult>('harness.send', { sessionId: session.id, text: built.text, messageId: randomUUID() });
      });
      if (!send) return { outcome: 'skipped' };
      releaseCheck();
      const result = await send.receipt;
      const hasError = typeof result?.error === 'string' && result.error.trim().length > 0;
      return result?.accepted && !hasError ? { outcome: 'delivered', maxSeq: built.maxSeq } : { outcome: 'skipped' };
    } catch (error) {
      const err = error as Partial<SerializedVortexError> | undefined | null;
      if (err?.code === 'BUSY' || err?.code === 'CONFLICT') return { outcome: 'busy' };
      this.logger.error('Patrol delivery failed.', { workspaceId, memberId, message: String(error) });
      return { outcome: 'skipped' };
    } finally {
      releaseAll();
    }
  }

  private clearRecheck(key: string) {
    const timer = this.retryTimers.get(key);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(key);
  }

  private scheduleRecheck(workspaceId: string, memberId: string) {
    const key = this.members.key(workspaceId, memberId);
    if (this.closed || this.isRotating(workspaceId, memberId) || this.sending.has(key) || this.steering.has(key) || this.retryTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      this.kick(workspaceId, memberId);
    }, RECHECK_MS);
    timer.unref();
    this.retryTimers.set(key, timer);
  }

  private async dispatch(workspaceId: string, memberId: string, steerable: boolean) {
    const key = this.members.key(workspaceId, memberId);
    if (this.closed || this.isInterrupting(key) || this.store.isArchiving(workspaceId) || this.isRotating(workspaceId, memberId) || this.members.isInTui(workspaceId, memberId) ||
      this.runtimeSettling.has(key) || this.steering.has(key) || (this.sending.has(key) && !steerable)) return;
    if (this.members.isChanging(workspaceId, memberId)) { this.scheduleRecheck(workspaceId, memberId); return; }
    if (this.members.sandboxNeedsRefresh(workspaceId, memberId)) {
      await this.members.refreshInvalidatedSandbox(workspaceId, memberId);
      if (this.members.sandboxNeedsRefresh(workspaceId, memberId)) this.scheduleRecheck(workspaceId, memberId);
      return;
    }
    const previous = this.checks.get(key);
    if (previous) { previous.again = true; return; }
    const check = { again: false };
    this.checks.set(key, check);
    try {
      // A failed session lookup leaves the target unconfirmed. A successful empty lookup means it stopped.
      const session = await this.members.find(workspaceId, memberId).catch(() => null);
      const scope = liveQuotaScope(session ?? undefined, this.quota?.bucketedTargets());
      const buckets = await this.memberBuckets(workspaceId, memberId, session);
      if (this.quota?.isScopeExhaustedForBuckets(scope, buckets)) {
        this.clearRecheck(key);
        void this.reconcileFallback(workspaceId, memberId);
        return;
      }
      const current = () => this.checks.get(key) === check && !this.closed && !this.store.isArchiving(workspaceId)
        && !this.isRotating(workspaceId, memberId) && !this.members.isChanging(workspaceId, memberId)
        && !this.members.isInTui(workspaceId, memberId) && !this.quota?.isScopeExhaustedForBuckets(scope, buckets);
      if (!current() || this.steering.has(key)) return;
      const state = session === null ? 'unknown' : session?.status.state;
      if (!state || state === 'exited' || state === 'error') { this.clearRecheck(key); return; }
      if (session && canDispatch(state) && !this.sending.has(key) && !this.members.hasDirectTurn(workspaceId, memberId)) {
        await this.beginSend(workspaceId, memberId, session, current);
        return;
      }
      if (session && steerable && state !== 'unknown' && state !== 'starting' && (state === 'running' || this.sending.has(key))) {
        const supported = await this.supportsSteer(session.targetId);
        if (!current() || this.steering.has(key)) return;
        if (supported) { this.enqueueSteer(workspaceId, memberId, session); return; }
      }
      this.scheduleRecheck(workspaceId, memberId);
    } finally {
      if (this.checks.get(key) === check) {
        this.checks.delete(key);
        if (check.again) this.kick(workspaceId, memberId);
      }
    }
  }

  private async supportsSteer(targetId: string) {
    return this.members.adapters().then(adapters => adapters.some(a => a.targetId === targetId && a.capabilities?.steer === true)).catch(() => undefined);
  }

  async requireSteerSession(workspaceId: string, memberId: string): Promise<SteerSession> {
    if (this.isRotating(workspaceId, memberId)) throw busy('Member is rotating its session.');
    if (this.members.isInTui(workspaceId, memberId)) throw busy('Member is in TUI takeover.');
    const session = await this.members.find(workspaceId, memberId).catch(() => { throw steerStateUnknown(); });
    const ended = () => failedPrecondition('Member turn has ended.', { code: HARNESS_STEER_REASONS.TURN_ENDED });
    if (!session) throw ended();
    const scope = liveQuotaScope(session, this.quota?.bucketedTargets());
    const buckets = scope ? await this.memberBuckets(workspaceId, memberId, session) : undefined;
    const snapshot = this.quota?.getScopeForBuckets(scope, buckets);
    if (scope && isBlockingExhaustion(snapshot)) {
      const bucket = quotaWarning(snapshot, true)?.bucket ?? scope.bucket;
      if (scope.scope === 'gateway') throw failedPrecondition(
        '该成员会话绑定的模型网关额度已耗尽，请在「网关」恢复额度，或切换身份并重启成员后重试。',
        { code: 'GATEWAY_QUOTA_EXHAUSTED', gatewayId: scope.id },
      );
      if (scope.scope === 'harness' && bucket) throw failedPrecondition(
        `该成员会话当前的 ${quotaBucketLabel(bucket)} 模型额度已耗尽，请在额度恢复后重试。`,
        { code: 'QUOTA_EXHAUSTED', scope: scope.scope, scopeId: scope.id, bucket },
      );
      const label = scope.scope === 'account' ? '托管账号' : '本机 AI 引擎';
      throw failedPrecondition(`该成员会话绑定的${label}额度已耗尽，请在额度恢复后重试。`,
        { code: 'QUOTA_EXHAUSTED', scope: scope.scope, scopeId: scope.id });
    }
    const supported = await this.supportsSteer(session.targetId);
    if (!this.members.isCurrentSession(workspaceId, memberId, session.id)) throw ended();
    if (this.isRotating(workspaceId, memberId)) throw busy('Member is rotating its session.');
    if (supported === false) throw notSupported('This harness does not support steering.', { code: UNSUPPORTED });
    if (supported === undefined || session.status.state === 'unknown') throw steerStateUnknown();
    if (session.status.state !== 'running') throw ended();
    return session;
  }

  enqueueSteer(workspaceId: string, memberId: string, session: SteerSession, explicit?: ExplicitAttempt) {
    const key = this.members.key(workspaceId, memberId);
    const lane = this.steerQueues.get(key) ?? { queue: new SerialQueue(), pending: 0 };
    lane.pending++;
    this.steerQueues.set(key, lane);
    this.steering.add(key);
    this.clearRecheck(key);
    let next: 'drain' | 'fallback' | undefined;
    void lane.queue.run(() => this.steerDeliver(workspaceId, memberId, session, explicit))
      .then(result => { next = result; })
      .catch(error => this.logger.error('Member steering failed.', { workspaceId, memberId, message: String(error) }))
      .finally(() => {
        if (--lane.pending) return;
        this.steerQueues.delete(key);
        this.steering.delete(key);
        void this.members.scheduleIdleReclaim(workspaceId, memberId, session.id);
        this.members.kickDirectQueue(workspaceId, memberId);
        void this.reconcileFallback(workspaceId, memberId);
        this.store.changed(workspaceId, { chatChanged: true });
        if (next === 'drain' || (next === 'fallback' && !this.sending.has(key))) this.kick(workspaceId, memberId);
      });
  }

  private async prepare(workspaceId: string, memberId: string, mode: 'send' | 'steer', sessionId: string): Promise<(Batch & { root: string }) | undefined> {
    return this.store.queue.run(workspaceId, async () => {
      const blocked = () => this.closed || this.isRotating(workspaceId, memberId)
        || this.members.isChanging(workspaceId, memberId) || this.members.isInTui(workspaceId, memberId);
      if (blocked()) return;
      const snapshot = await this.store.snapshot(workspaceId);
      if (blocked() || !isActiveGroup(snapshot)) return;
      const target = snapshot.group.members.find(m => m.id === memberId);
      if (!target || target.disabled === true) return;
      if (mode === 'send' && this.steering.has(this.members.key(workspaceId, memberId))) return;
      if (mode === 'send') await this.advanceUnverifiedSteerCursor(snapshot, memberId, sessionId);
      const cursor = snapshot.cursors[memberId] ?? 0;
      const batch = pendingBatch(snapshot.events, memberId, cursor);
      if (mode === 'steer' && batch.messages.some(message => message.attachments?.length)) return;
      const messages = new Map(batch.messages.map(m => [m.id, m]));
      const allMessages = new Map<string, Message>();
      for (const e of snapshot.events) if (e.type === 'message') allMessages.set(e.id, e);
      const attempts: Attempt[] = [];
      let quoteTargets: Map<string, Message> | undefined;
      const idleWatchActive = idleSettings(snapshot.group).active;
      const pending = batch.pending.sort((a, b) => groupDeliveryPriority(a.reason) - groupDeliveryPriority(b.reason) ||
        (messages.get(a.messageId)?.seq ?? 0) - (messages.get(b.messageId)?.seq ?? 0));
      const interrupt = mode === 'send' && pending.find(row => row.reason === USER_INTERRUPT_QUEUED);
      for (const previous of interrupt ? [interrupt] : pending) {
        if (mode === 'steer' && waitsForIdle(previous.reason)) continue;
        if (previous.reason === IDLE_WATCH_LEAD && !idleWatchActive) continue;
        const message = messages.get(previous.messageId);
        if (!message) {
          if (!allMessages.has(previous.messageId)) throw failedPrecondition('Delivery references a missing message.');
          await this.store.append(snapshot, { type: 'delivery', messageId: previous.messageId, to: memberId, status: 'delivered', auto: previous.auto, reason: 'READ_ACKNOWLEDGED' });
          continue;
        }
        const delivery = await this.store.append(snapshot, { type: 'delivery', messageId: message.id, to: memberId,
          status: 'unverified', auto: previous.auto, reason: mode === 'steer' ? 'STEER_SENDING' : 'SENDING',
          ...(attempts.length ? { xTurnId: attempts[0].delivery.id } : {}),
          ...(mode === 'steer' && { xSteerSessionId: sessionId }) }) as Delivery;
        const replyTarget = !message.quotes?.length && message.replyTo ? allMessages.get(message.replyTo) : undefined;
        attempts.push({ message, delivery, previousReason: previous.reason, ...(replyTarget ? { replyTarget } : {}) });
        for (const quote of message.quotes ?? []) {
          if (quote.whole !== true) continue;
          const original = allMessages.get(quote.messageId);
          if (original) (quoteTargets ??= new Map()).set(quote.messageId, original);
        }
      }
      if (mode === 'send' && attempts.length > 0 && attempts.every(a => a.previousReason === IDLE_WATCH_LEAD))
        this.activeReminderDelivery.set(this.members.key(workspaceId, memberId), new Set(attempts.map(a => a.message.id)));
      return { attempts, root: snapshot.root, group: snapshot.group, cc: ccContext(snapshot.events, memberId, cursor, attempts), quoteTargets };
    });
  }

  private finishQueued(workspaceId: string, memberId: string, attempts: Attempt[], receipt: (attempt: Attempt) => Receipt, options?: FinishOptions) {
    return this.store.queue.run(workspaceId, async () => {
      const snapshot = await this.store.snapshot(workspaceId);
      return this.finish(snapshot, memberId, attempts, receipt, options);
    });
  }

  // The fallback controller holds the workspace queue while staging the new binding.
  private async requeueRuntimeBatch(workspaceId: string, memberId: string, turnId: string, attempts: Attempt[]) {
    const snapshot = await this.store.snapshot(workspaceId);
    await this.finish(snapshot, memberId, attempts, ({ previousReason }) => ({ status: 'queued', xTurnId: turnId,
      reason: previousReason === USER_QUEUED || previousReason === USER_INTERRUPT_QUEUED ? previousReason : RUNTIME_FALLBACK_REQUEUE }));
  }

  private submitWhileActive<T>(workspaceId: string, memberId: string, send: () => Promise<T> | undefined) {
    return this.store.queue.run(workspaceId, async () => {
      const project = await this.store.workspaceGroup(workspaceId);
      if (this.closed || this.isInterrupting(this.members.key(workspaceId, memberId)) || this.store.isArchiving(workspaceId) ||
          this.store.isDeleting(workspaceId) || !project || !isActiveGroup(project) ||
          !project.group.members.some(member => member.id === memberId && member.disabled !== true)) return;
      // Serialize submission with the lifecycle write, then release the queue before waiting for the turn.
      const receipt = send();
      return receipt && { receipt };
    });
  }

  private async finish(snapshot: Snapshot, memberId: string, attempts: Attempt[], receipt: (attempt: Attempt) => Receipt,
    { advanceCursor = false, failure, targetId }: FinishOptions = {}) {
    if (this.closed) return false;
    const member = snapshot.group.members.find(m => m.id === memberId);
    const latest = deliveries(snapshot.events);
    const before = snapshot.cursors[memberId] ?? 0;
    let cursor = before, fallback = false;
    let failedMessage: Message | undefined;
    const recoverableOnMcp = failure?.detailCode === 'DELIVERY_UNCONFIRMED'
      || (!failure?.hard && failure?.code === HARNESS_STEER_REASONS.UNVERIFIED);
    if (failure?.hard && !recoverableOnMcp) this.members.markDeliveryError(snapshot.workspaceId, memberId, failure.sessionId,
      failure.reason, true);
    for (const attempt of attempts) {
      const { delivery, message } = attempt;
      const current = latest.get(pair(message.id, memberId));
      const raw = receipt(attempt);
      const result: Receipt = member?.disabled === true && raw.status === 'queued'
        ? { status: 'failed', reason: 'MEMBER_DISABLED' }
        : raw;
      const confirmedDuringSend = advanceCursor && result.status === 'delivered'
        && current?.status === 'delivered' && current.reason === 'MEMBER_CONFIRMED';
      if (current?.id !== delivery.id && !confirmedDuringSend) continue;
      if (failure && result.status === 'failed' && !failedMessage) {
        failedMessage = message;
        if (!failure.hard || recoverableOnMcp) this.members.markDeliveryError(snapshot.workspaceId, memberId, failure.sessionId,
          failure.reason, failure.hard, recoverableOnMcp, attempts[0]?.delivery.id);
      }
      const snapshotTarget = (result.status === 'failed' || result.status === 'unverified') && !isIdleReminderCancelled(result.reason);
      await this.store.append(snapshot, { type: 'delivery', messageId: message.id, to: memberId, auto: delivery.auto, ...result,
        ...(snapshotTarget && failure?.details && { xDeliveryError: failure.details }),
        ...(snapshotTarget && { xTargetSnapshot: { name: member ? memberDisplayName(member) : memberId, targetId } }) });
      if (advanceCursor && result.status === 'delivered') cursor = Math.max(cursor, message.seq);
      if (result.reason === FALLBACK) fallback = true;
    }
    await this.advanceCursorSafely(snapshot, memberId, cursor);
    if (failedMessage && failure) await this.reportFailure(snapshot, memberId, failedMessage, failure);
    return fallback;
  }

  private async reportFailure(snapshot: Snapshot, memberId: string, message: Message, failure: DeliveryFailure) {
    const { workspaceId, group } = snapshot;
    const now = Date.now(), key = this.members.key(workspaceId, memberId) + ':' + failure.code;
    for (const [entry, expires] of this.failureNotices) if (expires <= now) this.failureNotices.delete(entry);
    if (this.failureNotices.has(key)) return;
    const member = group.members.find(row => row.id === memberId);
    const lead = group.leadMemberId === memberId ? undefined : group.leadMemberId;
    const name = member ? memberDisplayName(member) : memberId;
    const destination = `发给 ${name} 的消息 #${message.seq}`;
    const notice = failure.outcome === 'unverified'
      ? `${destination} 未收到确认，可能已送达。请先查看该成员会话确认，再决定是否核实后重发。`
      : `${destination} 未能送达（${failure.reason}）。可在成员面板检查状态或重启该成员。`;
    await this.store.appendSystemNotice(snapshot, notice, lead);
    this.failureNotices.set(key, now + (this.options.failureCooldownMs ?? 60_000));
    if (lead) this.kick(workspaceId, lead);
  }

  private async beginSend(workspaceId: string, memberId: string, session: GroupSession, current: () => boolean) {
    const key = this.members.key(workspaceId, memberId);
    this.sending.add(key);
    this.clearRecheck(key);
    const release = (next?: AfterSend) => {
      this.activeReminderDelivery.delete(key);
      this.sending.delete(key);
      this.members.kickDirectQueue(workspaceId, memberId);
      const rotating = next === 'check-rotation' && this.sessionRotator?.checkAndRotate(workspaceId, memberId, session.id);
      void this.members.scheduleIdleReclaim(workspaceId, memberId, session.id);
      void this.reconcileFallback(workspaceId, memberId);
      this.store.changed(workspaceId, { chatChanged: true });
      if (next === 'recheck') this.scheduleRecheck(workspaceId, memberId);
      if (!rotating && (next === 'drain' || next === 'check-rotation')) this.kick(workspaceId, memberId);
    };
    try {
      const batch = await this.prepare(workspaceId, memberId, 'send', session.id);
      if (!current()) {
        if (batch?.attempts.length) await this.finishQueued(workspaceId, memberId, batch.attempts, ({ previousReason }) => ({ status: 'queued', reason: previousReason }));
        release('drain');
        return;
      }
      if (!batch?.attempts.length) { release('drain'); return; }
      let next: AfterSend | undefined;
      void this.deliver(workspaceId, memberId, session, batch).then(result => { next = result; })
        .catch(error => this.logger.error('Member delivery failed.', { workspaceId, memberId, message: String(error) }))
        .finally(() => release(next));
    } catch (error) {
      release();
      throw error;
    }
  }

  private async deliver(workspaceId: string, memberId: string, { id: sessionId, recordId, targetId }: GroupSession, batch: Batch & { root: string }): Promise<AfterSend> {
    const messageId = batch.attempts[0].delivery.id, turnKey = sendTurnKey(sessionId, messageId);
    let result: HarnessTurnResult | undefined, queuedReason: string | undefined, attempted = false;
    let failure: DeliveryFailure | undefined;
    let caught: RuntimeTurnObservation | undefined;
    let endTurn: (() => void) | undefined;
    try {
      const images = new Map<string, HarnessImageAttachment[]>(), recent = new Map<string, HarnessImageAttachment>();
      for (const { message } of batch.attempts) {
        if (!message.attachments?.length) continue;
        const resolved = await resolveHarnessImages(groupImageScope(batch.root), message.attachments);
        images.set(message.id, resolved);
        for (const image of resolved) {
          recent.delete(image.path);
          recent.set(image.path, image);
        }
      }
      const send = await this.submitWhileActive(workspaceId, memberId, () => {
        if (!this.members.canDispatchTo(workspaceId, memberId, sessionId) || this.members.sandboxNeedsRefresh(workspaceId, memberId)) return;
        this.pendingTurns.add(turnKey);
        const member = batch.group.members.find(row => row.id === memberId), anchor = batch.attempts[0].message;
        endTurn = this.options.liveTurns?.groupTurn(sessionId, { workspaceId, memberId, recordId, messageId,
          memberName: member && memberDisplayName(member), anchor: { messageId: anchor.id, seq: anchor.seq },
          reported: batch.attempts.some(({ previousReason }) => previousReason === IDLE_WATCH_LEAD || previousReason === AUTO_ROTATE_HANDOFF) });
        const text = deliveryText(batch, memberId, 'send', images);
        attempted = true;
        return this.members.call<HarnessTurnResult>('harness.send', {
          sessionId, text, messageId,
          ...(recent.size && { attachments: [...recent.values()].slice(-4) }),
        });
      });
      if (!send) {
        await this.finishQueued(workspaceId, memberId, batch.attempts, attempt => ({ status: 'queued', reason: attempt.previousReason }));
        return 'recheck';
      }
      result = await send.receipt;
    } catch (error) {
      const err = error as Partial<SerializedVortexError> | undefined | null;
      const issue = deliveryIssue(error, attempted);
      const terminal = this.settledTurns.get(turnKey);
      if (attempted) caught = withCaughtRuntimeError(sessionId, messageId, error, terminal && runtimeTerminal(sessionId, terminal));
      const retryable = issue.outcome === 'not-sent' && caught?.httpStatus !== 429
        && (err?.code === 'BUSY' || err?.code === 'CONFLICT' || (err?.code === 'UNAVAILABLE' && err.details?.code === 'NOT_SENT'));
      if (retryable) queuedReason = issue.reason;
      else {
        const detail = classifyRuntimeTurnError(caught?.error ?? err?.message, caught?.httpStatus);
        failure = { sessionId, ...issue, ...(detail && { reason: detail.summary }), hard: attempted && hardDeliveryFailure(issue) };
      }
    }
    try {
      const terminal = this.settledTurns.get(turnKey);
      const reported = terminal && runtimeTerminal(sessionId, terminal);
      const response = runtimeResult(sessionId, messageId, result);
      const outcome = response?.failed ? response : reported?.failed ? reported : response ?? reported;
      const interrupted = [caught?.error, response?.error, reported?.error].some(runtimeTurnInterrupted);
      if (interrupted) {
        failure = undefined;
        queuedReason = undefined;
      }
      const stopped = this.members.isIntentionalClose(sessionId) &&
        sessionClosedError.test(caught?.error ?? outcome?.error ?? '');
      let requeued = false;
      const runtime = !interrupted && !stopped && queuedReason === undefined ? await this.reconcileRuntimeTurn(workspaceId, memberId, caught ?? outcome, async () => {
        await this.requeueRuntimeBatch(workspaceId, memberId, messageId, batch.attempts);
        requeued = true;
      }) : undefined;
      if (runtime === 'switched') {
        endTurn?.();
        endTurn = undefined;
        return 'drain';
      }
      if (requeued) return 'recheck';
      await this.store.queue.run(workspaceId, async () => {
        if (this.closed) return;
        const snapshot = await this.store.snapshot(workspaceId);
        // After this point, late events reconcile behind this write in the same workspace queue.
        const settled = this.settledTurns.get(turnKey);
        this.pendingTurns.delete(turnKey);
        this.settledTurns.delete(turnKey);
        if (stopped) {
          const latest = deliveries(snapshot.events);
          const replies = new Map<string, number>();
          for (const row of snapshot.events) {
            if (row.type === 'message' && row.from === memberId && row.handledMessageId) replies.set(row.handledMessageId, row.seq);
          }
          let allConfirmed = true;
          for (const { message, delivery } of batch.attempts) {
            const current = latest.get(pair(message.id, memberId));
            if (current?.status === 'delivered') continue;
            if (current?.id === delivery.id && (replies.get(message.id) ?? 0) > delivery.seq) {
              await this.store.append(snapshot, { type: 'delivery', messageId: message.id, to: memberId,
                status: 'delivered', reason: 'MEMBER_CONFIRMED', auto: delivery.auto });
            } else allConfirmed = false;
          }
          if (allConfirmed) {
            failure = undefined;
            return;
          }
        }
        if (settled?.type === 'turn-completed' && settled.result.accepted && !outcome?.failed) {
          result = settled.result;
          queuedReason = undefined;
          failure = undefined;
        }
        if (!interrupted && result && !result.accepted) failure = { sessionId, ...deliveryIssue(undefined, false, 'DELIVERY_REJECTED') };
        await this.finish(snapshot, memberId, batch.attempts, ({ previousReason }) => {
          if (interrupted) return { status: 'delivered', reason: deliveryInterruptedMessage };
          if (queuedReason) return { status: 'queued', reason: mustDeliverBehindCursor(previousReason) || waitsForIdle(previousReason)
            ? previousReason : queuedReason };
          if (outcome?.failed && outcome.error && !runtimeTurnInterrupted(outcome.error) && !result?.error) {
            const denied = sandboxWriteDenial(outcome.error);
            return denied ? { status: 'failed', reason: sandboxWriteDeniedMessage, xDeliveryError: denied }
              : { status: 'failed', reason: sanitizeRuntimeErrorSummary(outcome.error) || deliveryInterruptedMessage };
          }
          if (!failure) return sendReceipt(result);
          const unverified = failure.outcome === 'unverified';
          return { status: failure.outcome === 'follow-up-failed' ? 'delivered' : 'failed', reason: failure.reason,
            ...(unverified && { xTurnId: messageId }) };
        }, { advanceCursor: true, failure, targetId });
      });
    } finally {
      if (failure?.outcome !== 'unverified') endTurn?.();
      this.pendingTurns.delete(turnKey);
      this.settledTurns.delete(turnKey);
    }
    if (queuedReason) return 'recheck';
    return result?.accepted === true && !result.error && batch.attempts.some(attempt => attempt.previousReason !== AUTO_ROTATE_HANDOFF)
      ? 'check-rotation' : 'drain';
  }

  private async steerDeliver(workspaceId: string, memberId: string, session: SteerSession, explicit?: ExplicitAttempt) {
    if (this.closed) return;
    const batch = explicit ? { attempts: [explicit], group: explicit.group, cc: NO_CC } : await this.prepare(workspaceId, memberId, 'steer', session.id);
    if (!batch?.attempts.length || this.closed) return 'drain' as const;
    const explicitSteer = explicit?.message.kind === 'steer';
    const attemptId = batch.attempts[0].delivery.id;
    let result: HarnessSteerResult, failure: DeliveryFailure | undefined;
    let rotating = false, sessionEnded = false;
    try {
      const send = await this.submitWhileActive(workspaceId, memberId, () => {
        rotating = this.isRotating(workspaceId, memberId) || this.members.isInTui(workspaceId, memberId);
        sessionEnded = !this.members.canDispatchTo(workspaceId, memberId, session.id);
        if (rotating || sessionEnded) return;
        return this.members.call<HarnessSteerResult>('harness.steer', {
          sessionId: session.id, text: deliveryText(batch, memberId, 'steer'), messageId: attemptId,
        });
      });
      if (!send) {
        const fallback = sessionEnded && !rotating;
        await this.finishQueued(workspaceId, memberId, batch.attempts, attempt => {
          if (explicitSteer && (rotating || sessionEnded)) return { status: 'failed', reason: HARNESS_STEER_REASONS.TURN_ENDED };
          return { status: 'queued', reason: attempt.previousReason ?? (explicitSteer || fallback ? FALLBACK : undefined) };
        });
        if (rotating && !explicitSteer) return;
        return fallback && !explicitSteer ? 'fallback' as const : 'drain' as const;
      }
      result = await send.receipt;
    } catch (error) {
      const err = error as Partial<SerializedVortexError> | null | undefined;
      const issue = deliveryIssue(error, true, 'STEER_UNCONFIRMED');
      if (issue.outcome === 'not-sent' && err?.code === 'UNAVAILABLE' && err.details?.code === 'NOT_SENT') {
        result = { accepted: false, outcome: 'not-sent', reason: issue.code };
      } else if (hardDeliveryFailure(issue)) {
        result = { accepted: false, outcome: issue.outcome === 'not-sent' ? 'not-sent' : 'unverified', reason: issue.code };
        failure = { sessionId: session.id, ...issue, hard: true };
      } else if (issue.outcome === 'not-sent' && err?.code === 'NOT_SUPPORTED') {
        result = { accepted: false, outcome: 'not-sent', reason: UNSUPPORTED };
      } else if (issue.outcome === 'not-sent' &&
          (err?.code === 'NOT_FOUND' || (err?.code === 'FAILED_PRECONDITION' && err.details?.code === 'TURN_NOT_ACTIVE'))) {
        result = { accepted: false, outcome: 'not-sent', reason: HARNESS_STEER_REASONS.TURN_ENDED };
      } else {
        result = { accepted: false, outcome: 'unverified', reason: HARNESS_STEER_REASONS.UNVERIFIED };
        failure = { sessionId: session.id, ...issue, outcome: 'unverified', reason: deliveryUnverifiedMessage };
      }
    }
    const unverified = !failure && !result.accepted && result.outcome === 'unverified' && result.reason === HARNESS_STEER_REASONS.UNVERIFIED;
    if (!unverified && !result.accepted && result.outcome === 'unverified')
      failure ??= { sessionId: session.id, ...deliveryIssue(undefined, true, result.reason ?? 'STEER_UNCONFIRMED') };
    const receipt: Receipt = unverified
      ? { status: 'unverified', reason: deliveryUnverifiedMessage, xTurnId: attemptId, xSteerSessionId: session.id }
      : steerReceipt(result, explicitSteer, failure);
    if (failure?.outcome === 'unverified') receipt.xTurnId = attemptId;
    const fallback = await this.finishQueued(workspaceId, memberId, batch.attempts, () => receipt, { failure, targetId: session.targetId });
    return fallback ? 'fallback' as const : 'drain' as const;
  }
}
