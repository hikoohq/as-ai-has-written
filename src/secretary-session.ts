import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  busy, failedPrecondition, forbidden, HOST_MCP_BY_SCOPE, invalidArgument, isVortexError, notSupported, timeoutError,
  type ChannelAttachment, type ChatImageAttachment, type CoreIdentityRef, type ExecutionPermissionMode, type HarnessNativeCommand, type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerResult, type HarnessTurnEvent, type PluginLogger,
  type HistorianFeatureMode, type QuotaScopeRef, type SessionSandboxSpec, type TerminalMode, type TerminalTuiExitedEvent,
} from '@hikoo-core/ai-law-contracts';
import { SerialQueue } from '@hikoo-core/ai-tide-core';
import { readCatalog, resolveEffectivePermissionMode, resolveIdentity, resolveSessionRoute, type Catalog, type Document,
  type Harness, type Identity } from '@hikoo-core/ai-scroll-spec';
import { bindChatImages, formatAttachmentPromptBlock, resolveHarnessImages, storeSecretaryInboundMedia, storeSecretaryOutboundMedia, validateOutboundLocalFile } from './attachments.js';
import { askUserUnavailable, askUserUnsupportedChannel, type AskUserCancelReason, type AskUserCoordinator } from './ask-user.js';
import type { BoundaryApprovalRecord } from './boundary-approvals.js';
import type { Chat } from './chat.js';
import type { BusySendMode, SecretaryToolInput } from './contract.js';
import { deliveryUnverifiedMessage, safeFailureReason, type DeliveryOutcome } from './delivery-errors.js';
import type { Escalation, EscalationDecision, IdleWatcher } from './idle-watch.js';
import { fallbackApprovalPending, fallbackSetupRequired, legacyBindingPermissionMode, type FallbackRun, type RuntimeFallbackOutcome, type RuntimeTurnObservation } from './fallback.js';
import { isOnline, mergeSessionMetrics, stripSessionSpeed, type Members, type SessionSummary } from './members.js';
import { bucketedTargetsFromAdapters, liveQuotaScope, quotaScopeForRoute, scopedExhausted } from './quota.js';
import { chatBody, composePromptWithQuotes, type MessageQuote } from './quotes.js';
import { INTERACTIVE_ASK_USER_RULE, memberDisplayName, NO_BLOCKING_SCHEDULE_RULE, SECRETARY_DISPATCH_ONLY_RULE, SECRETARY_OUTBOUND_FILES_RULE,
  SECRETARY_TOOL_DISCOVERY_RULE, type GroupReplyVia, type Message } from './rules.js';
import { isSecretaryApprovalVisible } from './secretary-actions.js';
import { managedGroupsSnapshot, recentHandoffChat, secretaryColdStartContext, secretaryHandoffPrompt } from './secretary-context.js';
import { requireSecretaryPermission, resolveSecretaryPermissions } from './secretary-permissions.js';
import type { ScheduledTaskRecord } from './scheduled-tasks.js';
import {
  archiveSessionRecord, clearSessionBinding, continuityStartSeq, readSecretaryIdentity, resolveApprovalMode, resolveSecretaryDispatchOnly,
  resolveSecretaryDisplayName, secretaryDisplayName, secretaryIdentityFingerprint, SecretaryItemStore,
  type PersistedTurn, type SecretaryApproval, type SecretaryApprovalMode, type SecretaryChatEntry, type SecretaryConfig,
  type SecretaryDeliveryMode, type SecretaryDispatchSource, type SecretaryMessage, type SecretarySessionInfo, type SecretaryStore,
  type SecretaryChannelSource,
} from './secretary-store.js';
import { idleTimeoutMessage, isOpenTimeout, SecretaryTurns } from './secretary-turns.js';
import { sessionRotationSettings, type Project } from './store.js';
import type { LiveTurnTracker } from './live-turns.js';
import { remoteTui, TuiHistory, TuiTakeover, waitForHeadlessIdle } from './tui-takeover.js';
import type { PrivateCommandMode, PrivateCommandResult } from './native-command-policy.js';
import { plainCommandText, privateSendCommand } from './private-commands.js';
import { privateHandoffSummary, type CancelHandoff } from './session-rotation.js';

interface Opened {
  id: string; recordId: string; targetId: string; warnings: SecretarySessionInfo['warnings'];
  quotaScope?: QuotaScopeRef; status?: HarnessSessionStatus;
}
interface Active extends Opened { fingerprint: string; interrupt: boolean; steer: boolean; cwd: string }
type Attachment = { nativeSessionId: string; cwd?: string };
type FallbackBinding = { ref: CoreIdentityRef; origin?: CoreIdentityRef; run?: FallbackRun; runtimeFailure?: true };
type FallbackTransition = FallbackBinding & { expected: SecretaryConfig };
export type SecretaryFallbackTrigger = 'start' | 'queued' | 'idle';
export type ChannelSecretarySend = { source: SecretaryChannelSource; attachments?: unknown[]; onQueued(id: string): void };
type OpenOptions = { attachment?: Attachment; closing?: Promise<void>; liveSessions?: SessionSummary[]; adoptOnly?: boolean;
  handoff?: { previous?: Active; prompt: string; afterSeq: number; throughSeq: number; temporary?: boolean; automaticBytes?: number;
    fallback?: FallbackTransition } };
type InvalidateOptions = { deferClose?: boolean; emitChanged?: boolean; askUserReason?: AskUserCancelReason; cancelledTurns?: PersistedTurn[] };
type CommandObservation = {
  catalog?: Catalog; status?: HarnessSessionStatus; targetId?: string; adapters?: Awaited<ReturnType<Members['adapters']>>;
};
type SessionView = { info: SecretarySessionInfo; rawStatus?: HarnessSessionStatus };

const idleTimeoutMs = 30_000;
const STATUS_REFRESH_TTL_MS = 3_000;
const idleStatus: HarnessSessionStatus = { state: 'idle', nativeSessionId: null };
const sessionStatusUnavailable = '暂时无法查询秘书会话状态。';
const sessionChangedMessage = '秘书会话已变更，待处理事项已取消。';
const errorCode = (error: unknown) => isVortexError(error) ? error.details?.code ?? error.code : undefined;

function ccPrompt(copies: Awaited<ReturnType<SecretaryItemStore['unreadCc']>>) {
  const rows = copies.map(({ seq, from, text }) => `- #${seq}（${from}）：${text}`);
  return copies.length ? `\n\n【本组未读抄送（共 ${copies.length} 条，供参考，无需逐条回复）】\n${rows.join('\n')}` : '';
}

function withFallbackBinding(config: SecretaryConfig, { ref, origin, run }: FallbackBinding, committed = false): SecretaryConfig {
  const fallbackRun = committed && origin && run ? { ...run, switchedAt: new Date().toISOString() } : run;
  return { ...config, identity: ref.identity, harness: ref.harness, fallbackOrigin: origin, fallbackRun, nativeSessionId: undefined };
}

export class SecretarySlot {
  readonly item: SecretaryItemStore;
  readonly ephemeralActionParams = new Map<string, Record<string, unknown>>();
  private readonly sessionQueue = new SerialQueue();
  private readonly turns: SecretaryTurns;
  private readonly tui: TuiTakeover<Document>;
  private readonly tuiHistory: TuiHistory;
  private privateCommand?: 'user' | 'rotation';
  private fallbackPaused = false;
  private checkingRotation = false;
  private readonly attemptedRecords = new Set<string>();
  private readonly cancelHandoffs = new Set<CancelHandoff>();
  private takeoverSession?: Active;
  private sessionEpoch = 0;
  private openingEpoch?: number;
  private adoptingSessionId?: string;
  private active?: Active;
  private lastStatus?: HarnessSessionStatus;
  private activeCommands?: readonly HarnessNativeCommand[];
  private observationVersion = 0;
  private stateVersion = 0;
  private commandsVersion = 0;
  private statusProbeAt = -Infinity;
  private commandsProbeAt = -Infinity;
  private statusTimeoutAt = -Infinity;
  private statusProbeInFlight?: Promise<void>;
  private sessionMetrics?: HarnessSessionMetrics;
  private metricsRecordId?: string;
  private metricsInitialized = false;
  private turnRunning = false;
  private activityStartedAt?: string;
  private problem?: { state: 'error' | 'exited'; reason?: string; warnings: SecretarySessionInfo['warnings'] };
  private sessionProblemReported = false;
  private disposed = false;
  private bootRecoveryPending = false;
  private sandboxRevision = 0;
  private appliedSandboxRevision = 0;

  constructor(readonly id: string, private readonly registry: SecretaryStore, private readonly chat: Chat,
    private readonly idleWatch: IdleWatcher, private readonly logger: PluginLogger, private readonly liveTurns: LiveTurnTracker,
    private readonly askUser: AskUserCoordinator,
    private readonly onReply?: (text: string, messageId?: string, attachments?: ChannelAttachment[]) =>
      void | Promise<{ deliveredChannels: string[]; warnings: string[] }>, onFailure?: (messageId: string, outcome: DeliveryOutcome) => void,
    private readonly checkFallback?: (trigger: SecretaryFallbackTrigger) => Promise<boolean | void>,
    private readonly historianMode?: HistorianFeatureMode,
    checkRuntime?: (turn: RuntimeTurnObservation, requeue: () => Promise<boolean>) => Promise<RuntimeFallbackOutcome>,
    private readonly onSessionProblem?: (active: boolean) => void,
    private readonly handoffTeamProposal?: (proposalId: string) => Promise<void>) {
    this.item = new SecretaryItemStore(registry, id, logger);
    this.tuiHistory = new TuiHistory(this.store.host, logger);
    this.turns = new SecretaryTurns(this.item, askUser, chat, idleWatch, epoch => this.open(epoch), () => this.changed(),
      error => this.log(error), reason => this.logger.warn('Secretary reply image was skipped.', { secretaryId: this.id, reason }),
      onReply, onFailure, () => !this.disposed && !this.tui.isInTui(id) && !this.privateCommand && !this.fallbackPaused,
      () => this.onIdle(), checkFallback && (turn => checkFallback(turn.dispatchSource && !this.active ? 'start' : 'queued')),
      () => this.disposed, checkRuntime, () => Boolean(this.active), handoffTeamProposal);
    const remote = remoteTui(this.store.host);
    this.tui = new TuiTakeover<Document>({
      isRunning: async () => {
        if (this.privateCommand) throw busy('秘书正在执行私聊命令。');
        const active = await this.open(this.sessionEpoch);
        if (!active) throw failedPrecondition(sessionChangedMessage);
        this.takeoverSession = active;
        return this.tuiRunning();
      },
      interruptAndWait: async () => {
        this.turns.stopQuestions('session_switched');
        const info = await this.tuiSessionInfo();
        if (info.state === 'running') await this.interrupt('session_switched');
        await waitForHeadlessIdle(() => this.tuiRunning());
      },
      canAttach: async () => {
        const active = this.takeoverSession!;
        return remote.requireTakeover(await this.members.adapterCapabilities(active.targetId), active.id, '秘书的 AI 引擎不支持接管终端会话。');
      },
      stopHeadless: () => this.sessionQueue.run(async () => {
        const active = this.takeoverSession!;
        await this.close(active.id);
        if (this.active === active) {
          this.setActive();
          this.sessionMetrics = stripSessionSpeed(this.sessionMetrics);
        }
        this.turnRunning = false;
        this.problem = undefined;
      }),
      prepare: async (_key, attach) => {
        const active = this.takeoverSession!;
        await this.tuiHistory.start(active.recordId);
        const config = await this.config();
        const [title, permissionMode] = await Promise.all([
          resolveSecretaryDisplayName(this.chat.store.home, config), this.effectivePermissionMode(config),
        ]);
        return remote.prepare({ secretaryId: id, recordId: active.recordId, title, permissionMode: permissionMode ?? 'inherit',
          ...(attach && { sessionId: active.id }) }, attach);
      },
      openTerminal: remote.openTerminal, closeTerminal: remote.closeTerminal,
      resumeHeadless: async (_key, mode) => {
        const session = this.takeoverSession;
        if (session) await this.tuiHistory.finish(session.recordId);
        if (mode === 'attach' && await remote.canAttach(session?.id)) return;
        if (this.active === session) {
          await this.close(session?.id);
          this.setActive();
          this.sessionMetrics = stripSessionSpeed(this.sessionMetrics);
        }
        if (!this.disposed) await this.open(this.sessionEpoch);
      },
      changed: () => this.changed(),
      drainQueue: (_key, stopped) => {
        this.takeoverSession = undefined;
        this.changed();
        if (!stopped) {
          this.onIdle();
          this.turns.kick();
        }
      },
    });
  }

  private get store() { return this.chat.store; }
  private get members() { return this.chat.delivery.members; }
  get isDisposed() { return this.disposed; }
  get isTurnInFlight() { return this.turns.inFlight || this.turnRunning; }
  onIdle() {
    const canCheckRotation = !this.checkingRotation;
    if (this.checkFallback) void this.checkFallback('idle').then(stopped => { if (canCheckRotation && !stopped) this.maybeRotate(); });
    else this.maybeRotate();
  }
  get activeRecordId() { return this.active?.recordId ?? this.takeoverSession?.recordId; }
  quotaSession(config: SecretaryConfig, live = this.active ?? this.takeoverSession) {
    return live ? {
      targetId: live.targetId, quotaScope: live.quotaScope ?? config.sessionQuotaScope, status: live.status,
      servedModel: this.metricsRecordId === live.recordId ? this.sessionMetrics?.model : undefined,
    } : { quotaScope: config.sessionQuotaScope };
  }
  get hasSessionActivity() { return Boolean(this.active || this.problem); }
  syncFallbackPause(config: SecretaryConfig) { this.fallbackPaused = config.fallbackRun?.stopped === true; }

  async waitingForFallbackApproval(config: SecretaryConfig) {
    return this.fallbackPaused && !config.fallbackRun?.stopped && this.hasPendingApproval(await this.item.readApprovals());
  }

  async approvalSettled() {
    try {
      const config = await this.config();
      if (await this.waitingForFallbackApproval(config)) return;
      this.syncFallbackPause(config);
      if (this.turns.busy && !this.fallbackPaused) this.turns.kick();
      else this.onIdle();
    } catch (error) { this.log(error); }
  }

  async enqueueApprovalFollowUp(receipt: SecretaryMessage, prompt: string) {
    if (this.disposed) return;
    try {
      const config = await this.config();
      if (!config.enabled || !await readSecretaryIdentity(this.store.home, config).catch(() => undefined)) return;
      await this.turns.enqueue(receipt, prompt, this.sessionEpoch);
    } catch (error) { this.log(error); }
  }
  get runningEscalation() { return this.turns.escalation; }
  get runningPatrol() { return this.turns.isPatrol; }
  get activeSince() { return this.activityStartedAt; }
  private reconcileActivity() {
    if (this.problem || !(this.turnRunning || this.turns.busy)) this.activityStartedAt = undefined;
    else this.activityStartedAt ??= new Date().toISOString();
  }
  private syncSessionProblem() {
    const state = this.problem ?? this.lastStatus;
    const active = state?.state === 'error' ||
      (state?.state === 'exited' && !/\(code=0,\s*signal=null\)/i.test(state.reason ?? ''));
    if (active !== this.sessionProblemReported) {
      this.sessionProblemReported = active;
      this.onSessionProblem?.(active);
    }
  }
  changed() {
    this.reconcileActivity();
    this.syncSessionProblem();
    this.store.changed('', { secretaryChanged: true, secretaryId: this.id });
  }
  private config() { return this.item.requireConfig(); }
  historySupplement(recordId?: string) { return this.tuiHistory.get(recordId); }
  private cwd(config: SecretaryConfig) { return config.cwd || join(this.item.dir, 'workspace'); }
  private current(epoch: number) { return !this.disposed && epoch === this.sessionEpoch; }

  private setActive(active?: Active) {
    this.active = active;
    this.lastStatus = active && (active.status ?? idleStatus);
    this.activeCommands = this.lastStatus?.availableCommands;
    if (active && this.activeCommands) this.members.privateCommands.remember(active.targetId, active.cwd, this.activeCommands);
    this.statusProbeAt = this.commandsProbeAt = this.statusTimeoutAt = -Infinity;
    this.statusProbeInFlight = undefined;
    this.turnRunning = this.lastStatus?.state === 'running';
  }

  private updateStatus(active: Active, status: HarnessSessionStatus) {
    const previous = this.lastStatus, metrics = this.sessionMetrics, wasRunning = this.turnRunning;
    this.lastStatus = active.status = status;
    this.turnRunning = status.state === 'running';
    if (status.metrics && (this.metricsRecordId !== active.recordId || !this.metricsInitialized))
      this.bindMetrics(active.recordId, status.metrics);
    return status.state !== previous?.state || status.reason !== previous?.reason || this.turnRunning !== wasRunning ||
      !isDeepStrictEqual(metrics, this.sessionMetrics);
  }

  private updateCommands(active: Active, commands: readonly HarnessNativeCommand[]) {
    if (isDeepStrictEqual(this.activeCommands, commands)) return false;
    this.activeCommands = commands;
    this.members.privateCommands.remember(active.targetId, active.cwd, commands);
    return true;
  }

  private acceptStatus(active: Active, status: HarnessSessionStatus, version: number) {
    const now = Date.now();
    let changed = false;
    if (version > this.stateVersion) {
      this.stateVersion = version;
      this.statusProbeAt = now;
      changed = this.updateStatus(active, status);
    }
    if (version > this.commandsVersion) {
      this.commandsVersion = version;
      this.commandsProbeAt = now;
      if (status.availableCommands) changed = this.updateCommands(active, status.availableCommands) || changed;
    }
    if (changed) this.changed();
  }

  private bindMetrics(recordId: string, patch?: HarnessSessionMetrics) {
    if (recordId !== this.metricsRecordId) {
      this.metricsRecordId = recordId;
      this.sessionMetrics = undefined;
      this.metricsInitialized = false;
    }
    if (patch !== undefined) {
      this.sessionMetrics = mergeSessionMetrics(this.sessionMetrics, patch);
      this.metricsInitialized = true;
    }
  }

  async append(entry: SecretaryChatEntry) {
    const row = await this.item.withWriteLock(() => this.item.appendChat(entry));
    this.changed();
    return row;
  }

  async sessionInfo(config?: SecretaryConfig): Promise<SecretarySessionInfo> {
    return (await this.sessionInfoWithStatus(config)).info;
  }

  private async probeStatus(active: Active): Promise<{ status: HarnessSessionStatus; failure?: 'timeout' | 'error' }> {
    try { return { status: await this.members.call<HarnessSessionStatus>('harness.status', { sessionId: active.id }) }; }
    catch (error) {
      const fault = error as { code?: unknown; details?: { code?: unknown } } | undefined;
      const timedOut = [fault?.code, fault?.details?.code].some(code => code === 'TIMEOUT' || code === 'DEADLINE_EXCEEDED');
      return {
        status: { state: 'unknown', reason: timedOut ? sessionStatusUnavailable : safeFailureReason(error, sessionStatusUnavailable), nativeSessionId: null },
        failure: timedOut ? 'timeout' : 'error',
      };
    }
  }

  private async controlSessionInfo(active: Active): Promise<SessionView | undefined> {
    if (this.disposed || this.active !== active) return;
    const epoch = this.sessionEpoch, version = ++this.observationVersion;
    const { status, failure } = await this.probeStatus(active);
    if (!this.current(epoch) || this.active !== active) return;
    if (failure !== 'timeout') this.acceptStatus(active, status, version);
    return this.sessionInfoSnapshot(failure ? status : undefined);
  }

  async sessionInfoWithStatus(config?: SecretaryConfig): Promise<SessionView> {
    if (config?.sessionId && this.active?.id !== config.sessionId)
      await this.open(this.sessionEpoch, { adoptOnly: true }).catch(error => this.log(error));
    const active = this.active;
    if (active && !this.disposed) {
      return await this.controlSessionInfo(active) ?? this.sessionInfoWithStatus();
    }
    return this.sessionInfoSnapshot();
  }

  sessionInfoSnapshot(failure?: HarnessSessionStatus): SessionView {
    const active = this.active;
    this.reconcileActivity();
    if (!active) {
      const metrics = stripSessionSpeed(this.sessionMetrics);
      return { info: {
        state: this.openingEpoch === this.sessionEpoch ? 'starting' : this.problem?.state ?? 'stopped',
        reason: this.problem?.reason, warnings: this.problem?.warnings ?? [],
        busy: (!this.fallbackPaused && this.turns.busy) || Boolean(this.privateCommand), running: false,
        capabilities: { interrupt: false, steer: false },
        tui: this.tui.status(this.id),
        ...(metrics && { metrics }),
      } };
    }
    const lastStatus = failure ?? this.lastStatus ?? active.status ?? idleStatus;
    const state = failure?.state ?? (this.turnRunning ? 'running' : lastStatus.state);
    const rawStatus = { ...lastStatus, state, availableCommands: this.activeCommands };
    const metrics = isOnline(state) ? this.sessionMetrics : stripSessionSpeed(this.sessionMetrics);
    return { rawStatus, info: {
      state, reason: rawStatus.reason, sessionId: active.id, recordId: active.recordId, targetId: active.targetId,
      warnings: active.warnings, busy: this.turns.busy || Boolean(this.privateCommand) || state === 'running',
      running: state === 'running' && !this.privateCommand && !this.tui.isInTui(this.id),
      capabilities: { interrupt: active.interrupt, steer: active.steer },
      tui: this.tui.status(this.id),
      ...(metrics && { metrics }),
    } };
  }

  liveTurnSnapshot(sessionId: string | undefined, chat: readonly SecretaryMessage[]) {
    const live = this.liveTurns.snapshot(sessionId, this.turns.runningAnchor(sessionId)).liveTurn;
    if (!live || live.anchorSeq !== undefined) return live;
    const row = chat.find(message => message.id === live.messageId && message.role !== 'secretary');
    if (row) return { ...live, anchorSeq: row.seq, anchorMessageId: row.id };
  }

  scheduleStatusRefresh() {
    const active = this.active, epoch = this.sessionEpoch;
    const now = Date.now();
    if (!active || this.disposed || this.statusProbeInFlight ||
      now - this.statusTimeoutAt < STATUS_REFRESH_TTL_MS ||
      now - Math.min(this.statusProbeAt, this.commandsProbeAt) < STATUS_REFRESH_TTL_MS) return;
    const version = ++this.observationVersion;
    this.statusProbeInFlight = Promise.resolve().then(async () => {
      try {
        if (!this.current(epoch) || this.active !== active) return;
        const { status, failure } = await this.probeStatus(active);
        if (!this.current(epoch) || this.active !== active) return;
        if (failure === 'timeout') {
          if (version > this.stateVersion || version > this.commandsVersion) this.statusTimeoutAt = Date.now();
        } else this.acceptStatus(active, status, version);
      } catch (error) { this.log(error); }
      finally {
        if (this.active === active && epoch === this.sessionEpoch) this.statusProbeInFlight = undefined;
      }
    });
  }

  private async requireIdentity(config: SecretaryConfig) {
    if (!config.enabled || !(config.identity || config.harness)) throw failedPrecondition('请先选择身份并启用秘书。');
    try { return await this.members.requireInteractiveResource(await readSecretaryIdentity(this.store.home, config)); }
    catch (error) {
      const code = errorCode(error);
      if (code === 'IDENTITY_NOT_FOUND' || code === 'HARNESS_UNCONFIGURED' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT') throw fallbackSetupRequired();
      throw error;
    }
  }

  private async close(sessionId: string | undefined) {
    if (!sessionId) return;
    if (this.active?.id === sessionId) this.turns.stopQuestions('session_switched');
    try { await this.members.call('harness.closeSession', { sessionId }); }
    catch (error) {
      if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error;
    } finally {
      this.liveTurns.clear(sessionId);
    }
  }

  private async effectivePermissionMode(config: SecretaryConfig, identity?: Identity | Harness) {
    const current = resolveEffectivePermissionMode(config.permissionMode, identity?.kind === 'identity' ? identity.permissionMode : undefined);
    if (current !== undefined || config.permissionMode !== undefined) return current;
    if ((!identity && config.identity) || config.fallbackOrigin?.identity)
      return legacyBindingPermissionMode(config, (await readCatalog(this.store.home, ['identity'])).resources);
  }

  private async sandboxSpec(config: SecretaryConfig): Promise<SessionSandboxSpec> {
    const ownWorkspaceDir = join(this.item.dir, 'workspace');
    const [{ isChief }, { managedGroupIds, coManagedGroupIds }] = await Promise.all([
      this.registry.requireProfile(this.id), this.store.secretaryGroupBindings(this.id),
      mkdir(ownWorkspaceDir, { recursive: true, mode: 0o700 }),
      mkdir(join(this.item.dir, 'tmp'), { recursive: true, mode: 0o700 }),
    ]);
    return { scope: 'secretary', ownWorkspaceDir, isChief, managedWorkspaceIds: [...managedGroupIds, ...coManagedGroupIds],
      ...(config.sandbox && { policy: config.sandbox }) };
  }

  markSandboxChanged() {
    this.sandboxRevision++;
    this.changed();
  }

  queueState() { return this.turns.queueState(!this.turns.hasRunning || this.active?.interrupt === true); }

  async promoteQueued(messageId: string) {
    const release = this.turns.holdDispatch();
    try {
      const result = await this.turns.promoteQueued(messageId, this.sessionEpoch, this.active?.interrupt === true);
      if (this.turns.hasRunning) await this.interrupt();
      return result;
    } finally { release(); }
  }

  cancelQueued(messageId: string) { return this.turns.cancelQueued(messageId, this.sessionEpoch); }

  private async resume(config: SecretaryConfig, fingerprint: string, permissionMode: ExecutionPermissionMode | undefined, legacyFingerprint?: string) {
    if (!config.sessionRecordId || !config.identityFingerprint ||
        (config.identityFingerprint !== fingerprint && config.identityFingerprint !== legacyFingerprint)) return;
    try { return await this.members.call<Opened>('sessions.resume', {
      recordId: config.sessionRecordId, secretaryId: this.id, permissionMode: permissionMode ?? 'inherit', sandbox: await this.sandboxSpec(config),
    }); }
    catch (error) {
      const code = errorCode(error);
      if (code === 'RECORD_NOT_FOUND') return;
      if (!config.nativeSessionId && (code === 'SESSION_ROUTE_CHANGED' || code === 'LOCATION_REMOVED' || code === 'NATIVE_MODE_CHANGED')) return;
      throw error;
    }
  }

  private async activeSession(opened: Opened, fingerprint: string, cwd: string, quotaScope?: QuotaScopeRef, configuredModel?: string): Promise<Active> {
    const adapters = await this.members.adapters().catch(() => undefined);
    const capabilities = adapters?.find(adapter => adapter.targetId === opened.targetId)?.capabilities;
    const session = { ...opened, quotaScope: opened.quotaScope ?? quotaScope };
    return { ...session, fingerprint, cwd,
      quotaScope: adapters ? liveQuotaScope(session, bucketedTargetsFromAdapters(adapters), configuredModel) : session.quotaScope,
      interrupt: capabilities?.interrupt === true, steer: capabilities?.steer === true };
  }

  adoptLive(liveSessions: SessionSummary[]) {
    if (this.tui.isInTui(this.id)) return Promise.resolve();
    return this.open(this.sessionEpoch, { liveSessions, adoptOnly: true }).catch(error => this.log(error));
  }

  private async coldStartContext(config: SecretaryConfig) {
    const afterSeq = continuityStartSeq(config);
    const { throughSeq, excludeIds } = await this.item.withWriteLock(async () => {
      const throughSeq = await this.item.chatSequence();
      const unsent = (await this.item.readPendingTurns()).filter(turn => !turn.sent);
      return { throughSeq, excludeIds: unsent.length ? new Set(unsent.map(turn => turn.messageId)) : undefined };
    });
    if (throughSeq <= afterSeq) return '';
    const { chat, groupReplies } = await this.readHandoffChat(config, throughSeq, afterSeq, excludeIds);
    const recent = chat.length ? chat : groupReplies;
    if (!recent.length) return '';
    const currentPermissions = async () => resolveSecretaryPermissions(await this.config());
    const groups = (await currentPermissions()).groupOperations
      ? await managedGroupsSnapshot(this.members, this.id).catch(error => { this.log(error); return []; }) : [];
    const permissions = await currentPermissions();
    return secretaryColdStartContext(recent, permissions.groupOperations ? groups : [],
      permissions.selfAndPreferences ? config.sessionRecordId ?? config.previousRecordId : undefined);
  }

  private async open(epoch: number, { attachment, closing, liveSessions, adoptOnly, handoff }: OpenOptions = {}) {
    return this.sessionQueue.run(async (): Promise<Active | undefined> => {
      if (!this.current(epoch)) return;
      if (this.privateCommand === 'rotation' && !handoff && !adoptOnly && !attachment) throw busy('秘书正在换代。');
      let opened: Opened | undefined, newChatAfterSeq: number | undefined;
      try {
        await closing;
        const sandboxRevision = this.sandboxRevision;
        const sandboxChanged = this.appliedSandboxRevision !== sandboxRevision;
        const stored = await this.config(), fallback = handoff?.fallback;
        if (fallback && !this.fallbackCurrent(fallback.expected, stored, epoch)) return;
        if (!adoptOnly && !handoff && !attachment && stored.fallbackRun?.stopped) throw failedPrecondition('秘书因额度耗尽已暂停。');
        const config = fallback ? withFallbackBinding(stored, fallback) : stored;
        if (adoptOnly && (!config.enabled || !(config.identity || config.harness) || !config.sessionId || !config.sessionRecordId)) return;
        const [identity, soul] = await Promise.all([this.requireIdentity(config), this.item.readMarkdown('SOUL.md')]);
        if (!this.current(epoch)) return;
        if (!handoff && this.active && this.active.id !== config.sessionId) {
          this.turns.stopQuestions('session_switched');
          this.setActive();
        }
        const dispatchOnly = resolveSecretaryDispatchOnly(config);
        const permissionMode = await this.effectivePermissionMode(config, identity);
        const fingerprint = secretaryIdentityFingerprint(identity, soul, dispatchOnly, permissionMode), active = this.active;
        // Older fingerprints only qualify for a fresh resume with the effective permission.
        const legacyFingerprint = config.permissionMode === undefined && permissionMode !== undefined
          ? secretaryIdentityFingerprint(identity, soul, dispatchOnly) : undefined;
        if (!this.current(epoch)) return;
        const route = resolveSessionRoute(identity.kind === 'identity' ? identity : undefined);
        const configuredModel = identity.kind === 'identity' ? identity.model : undefined;
        const harnessId = identity.kind === 'identity' ? identity.harness : identity.id;
        const quotaScope = harnessId ? quotaScopeForRoute(route, harnessId) : undefined;
        if (handoff && !fallback && (active !== (handoff.temporary ? undefined : handoff.previous) || handoff.previous?.fingerprint !== fingerprint))
          throw failedPrecondition(sessionChangedMessage);
        if (!attachment && !handoff && active?.fingerprint === fingerprint &&
            (!sandboxChanged || this.turns.hasRunning || this.turnRunning || this.tui.isInTui(this.id))) return active;
        const live = !attachment && !handoff && !active && config.sessionId
          ? liveSessions?.find(row => row.id === config.sessionId) ??
            (await this.members.call<SessionSummary[]>('harness.listSessions').catch(() => [])).find(row => row.id === config.sessionId)
          : undefined;
        if (live && !sandboxChanged && config.sessionRecordId && config.identityFingerprint === fingerprint
          && live.status.state !== 'exited' && live.status.state !== 'error') {
          this.adoptingSessionId = live.id;
          const adopted = await this.activeSession(
            { id: live.id, recordId: config.sessionRecordId, targetId: live.targetId, status: live.status, warnings: [] },
            fingerprint, this.cwd(config), config.sessionQuotaScope ?? quotaScope, configuredModel,
          );
          if (!this.current(epoch)) return;
          const status = await this.members.call<HarnessSessionStatus>('harness.status', { sessionId: live.id })
            .catch((error): HarnessSessionStatus => isVortexError(error) && error.code === 'NOT_FOUND'
              ? { ...live.status, state: 'exited' } : live.status);
          const restored = await this.store.queue.run(async () => {
            if (!this.current(epoch)) return;
            const completion = await this.turns.adopt({ ...live, status }, epoch);
            if (!this.current(epoch)) return { completion };
            this.adoptingSessionId = undefined;
            if (status.state === 'exited' || status.state === 'error') this.problem = { state: status.state, reason: status.reason, warnings: adopted.warnings };
            else {
              adopted.status = { ...status, availableCommands: status.availableCommands ?? live.status.availableCommands };
              this.setActive(adopted);
              this.bindMetrics(adopted.recordId, status.metrics);
              this.statusProbeAt = this.commandsProbeAt = Date.now();
              this.problem = undefined;
              for (const event of this.turns.takeAdoptionEvents()) this.onSessionEvent({ sessionId: live.id, event }, false, completion?.turn);
            }
            return { completion };
          });
          if (!restored) return;
          if (restored.completion) void this.turns.publishAdoption(restored.completion).catch(error => this.log(error));
          if (this.active) return this.active;
        }
        if (adoptOnly || !this.current(epoch)) return;
        if (this.privateCommand === 'rotation' && !handoff && !attachment) throw busy('秘书正在换代。');
        this.openingEpoch = epoch;
        this.turns.stopQuestions('session_switched');
        if (!handoff) {
          this.problem = undefined;
          this.setActive();
        }
        this.changed();
        if (!handoff) await this.close(active?.id ?? live?.id);
        if (!this.current(epoch)) return;
        const defaultCwd = join(this.item.dir, 'workspace');
        const cwd = (attachment ? attachment.cwd : config.cwd) || defaultCwd;
        if (cwd === defaultCwd) await mkdir(cwd, { recursive: true, mode: 0o700 });
        if (!this.current(epoch)) return;
        if (!attachment && !handoff) opened = await this.resume(config, fingerprint, permissionMode, legacyFingerprint);
        if (!opened && this.current(epoch)) {
          if (!handoff) newChatAfterSeq = await this.item.newChatAfterSeq();
          const nativeSessionId = handoff ? undefined : attachment?.nativeSessionId ?? config.nativeSessionId;
          const predecessorRecordId = attachment || nativeSessionId ? undefined : handoff?.previous?.recordId ?? config.sessionRecordId;
          const memory = await this.item.readMarkdown('MEMORY.md');
          const continuity = !handoff && !attachment && !nativeSessionId ? await this.coldStartContext(config) : '';
          const extra: { title: string; systemPrompt: string } = {
            title: secretaryDisplayName(config, identity.kind === 'identity' ? identity.name : identity.label ?? identity.name),
            systemPrompt: [identity.kind === 'identity' && identity.systemPrompt?.trim(), soul ? '# 秘书人格（SOUL.md）\n\n' + soul : '',
              memory ? '# 个人长期记忆（MEMORY.md）\n\n' + memory : '', continuity,
              dispatchOnly && SECRETARY_DISPATCH_ONLY_RULE, SECRETARY_TOOL_DISCOVERY_RULE, INTERACTIVE_ASK_USER_RULE,
              NO_BLOCKING_SCHEDULE_RULE, SECRETARY_OUTBOUND_FILES_RULE].filter(Boolean).join('\n\n'),
          };
          if (handoff?.previous && handoff.automaticBytes !== undefined &&
            !await this.rotationAllowed(await this.config(), epoch, handoff.previous, handoff.automaticBytes)) return;
          if (!this.current(epoch)) return;
          opened = await this.members.call<Opened>('sessions.open', {
            ...(identity.kind === 'identity' ? { identity: identity.id } : { harness: identity.id }),
            cwd, extra, secretaryId: this.id, hostMcp: [{ name: HOST_MCP_BY_SCOPE.secretary }], permissionMode: permissionMode ?? 'inherit',
            sandbox: await this.sandboxSpec(config),
            ...(nativeSessionId ? { nativeSessionId } : {}),
            ...(predecessorRecordId && { predecessorRecordId }),
            ...(handoff && { handoff: { prompt: handoff.prompt, ...(predecessorRecordId && { previousRecordId: predecessorRecordId }) } }),
          });
        }
        if (!opened) return;
        const { id: sessionId, recordId } = opened;
        const session = await this.activeSession(opened, fingerprint, cwd, quotaScope, configuredModel);
        const saved = await this.store.queue.run(async () => {
          if (!this.current(epoch)) return false;
          if (handoff?.previous && handoff.automaticBytes !== undefined &&
            !await this.rotationAllowed(await this.config(), epoch, handoff.previous, handoff.automaticBytes)) return false;
          const committed = await this.item.withWriteLock(async () => {
            const latest = await this.config();
            if (!this.current(epoch)) return false;
            if (fallback && !this.fallbackCurrent(fallback.expected, latest, epoch)) return false;
            const next = { ...(fallback ? withFallbackBinding(latest, fallback, true) : latest), ...attachment,
              sessionId, sessionRecordId: recordId, identityFingerprint: fingerprint, sessionQuotaScope: session.quotaScope };
            if (handoff) {
              if (!fallback && (latest.sessionRecordId !== handoff.previous?.recordId || latest.sessionId !== config.sessionId)) return false;
              if (latest.sessionRecordId) archiveSessionRecord(next, handoff.throughSeq, latest.sessionRecordId, handoff.afterSeq);
              else next.chatAfterSeq = handoff.throughSeq;
              delete next.nativeSessionId;
            } else if (attachment) {
              delete next.previousRecordId;
              next.chatAfterSeq = newChatAfterSeq;
            } else if (newChatAfterSeq !== undefined && latest.sessionRecordId !== recordId) {
              if (latest.sessionRecordId) archiveSessionRecord(next, newChatAfterSeq, latest.sessionRecordId);
              else next.chatAfterSeq = Math.max(latest.chatAfterSeq ?? 0, newChatAfterSeq);
            }
            await this.registry.saveConfig(next);
            return true;
          });
          if (!committed) return false;
          this.appliedSandboxRevision = sandboxRevision;
          this.setActive(session);
          this.problem = undefined;
          this.bindMetrics(session.recordId, session.status?.metrics);
          if (attachment) await this.append({ role: 'system', text: '已绑定原生会话：' + attachment.nativeSessionId }).catch(error => this.log(error));
          return true;
        });
        if (saved) return session;
        await this.close(session.id);
      } catch (error) {
        if (opened) {
          if (this.active?.id === opened.id) this.setActive();
          await this.close(opened.id).catch(closeError => this.log(closeError));
        }
        if (!handoff && this.current(epoch) && !(this.active && isOpenTimeout(error))) {
          const code = errorCode(error);
          this.problem = { state: 'error', reason: safeFailureReason(error, '秘书会话未能启动，请检查对应 AI 引擎状态。'),
            warnings: typeof code === 'string' ? [{ code }] : [] };
        }
        throw error;
      } finally {
        this.adoptingSessionId = undefined;
        this.turns.takeAdoptionEvents();
        if (this.openingEpoch === epoch) this.openingEpoch = undefined;
        this.changed();
      }
    });
  }

  private async state() {
    return { config: await this.config(), session: await this.sessionInfo() };
  }

  async start() {
    if (this.tui.isInTui(this.id)) throw busy('秘书正在终端接管中。');
    if (await this.checkFallback?.('start')) return this.state();
    const previous = this.active;
    try { await this.open(this.sessionEpoch); }
    catch (error) {
      if (!await this.checkFallback?.('idle') && (!this.active || this.active === previous)) throw error;
    }
    return this.state();
  }

  private cancelPendingHandoffs() {
    for (const cancel of this.cancelHandoffs) cancel(true);
    this.cancelHandoffs.clear();
  }

  private clearLocal(clearMetrics: boolean, reason: AskUserCancelReason = 'session_stopped') {
    ++this.sessionEpoch;
    this.turns.stopQuestions(reason);
    this.cancelPendingHandoffs();
    this.setActive();
    this.sessionMetrics = clearMetrics ? undefined : stripSessionSpeed(this.sessionMetrics);
    if (clearMetrics) {
      this.metricsRecordId = undefined;
      this.metricsInitialized = false;
    }
    this.activityStartedAt = undefined;
    this.problem = undefined;
    this.syncSessionProblem();
    this.turns.clearLocal();
  }

  async invalidate(savedId?: string, clearMetrics = false, options?: InvalidateOptions) {
    const sessionId = savedId ?? this.active?.id;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= this.tui.onMemberStop(this.id).finally(() => this.sessionQueue.run(() => this.close(sessionId)));
    this.clearLocal(clearMetrics, options?.askUserReason);
    const epoch = this.sessionEpoch;
    const cancelled = options?.cancelledTurns ?? await this.turns.clearDisk();
    if (options?.emitChanged !== false) this.changed();
    if (!options?.deferClose) void close().catch(() => {});
    return { cancelled, close, epoch };
  }

  retire(sessionId?: string, options?: InvalidateOptions) {
    const stopped = this.invalidate(sessionId, true, options);
    this.disposed = true;
    this.ephemeralActionParams.clear();
    return stopped;
  }

  async finishStop({ cancelled, close, epoch }: Awaited<ReturnType<SecretarySlot['invalidate']>>, reopen = false) {
    await Promise.all([
      close(),
      ...cancelled.map(turn => this.turns.handoff(turn.escalation, sessionChangedMessage)),
      ...cancelled.map(turn => this.turns.handoffReviews(turn)),
      cancelled.length ? this.store.queue.run(async () => {
        if (!this.disposed) await this.append({ role: 'system', text: sessionChangedMessage });
      }) : undefined,
    ]);
    // A settings write can hold the same queue that start() uses for fallback.
    if (reopen) await this.open(epoch);
  }

  async stop(message?: string, deferStop?: (cleanup: () => Promise<void>) => void) {
    const stopped = await this.store.queue.run(async () => {
      const config = await this.config(), sessionId = config.sessionId;
      if (message) {
        await this.item.clearRecovery();
        clearSessionBinding(config);
        config.chatAfterSeq = await this.item.chatSequence();
      } else delete config.sessionId;
      if (message || sessionId) await this.registry.saveConfig(config);
      if (message) await this.append({ role: 'system', text: message });
      return this.invalidate(sessionId, Boolean(message), { deferClose: Boolean(deferStop) });
    });
    if (deferStop) deferStop(() => this.finishStop(stopped));
    else await this.finishStop(stopped);
    return this.state();
  }

  async attach(attachment: Attachment) {
    if (attachment.cwd !== undefined) {
      const directory = await stat(attachment.cwd).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      });
      if (!directory?.isDirectory())
        throw invalidArgument('请选择已存在的工作目录。', { code: 'SECRETARY_ATTACH_CWD_INVALID', field: 'cwd' });
    }
    const { stopped, opening } = await this.store.queue.run(async () => {
      const config = await this.config();
      await this.requireIdentity(config);
      await this.item.clearRecovery();
      const stopped = await this.invalidate(config.sessionId, true, { askUserReason: 'session_switched' });
      return { stopped, opening: this.open(this.sessionEpoch, { attachment, closing: stopped.close() }) };
    });
    const [session] = await Promise.all([opening, this.finishStop(stopped)]);
    if (!session) throw failedPrecondition(sessionChangedMessage);
    return this.state();
  }

  async interrupt(reason: AskUserCancelReason = 'turn_interrupted') {
    const active = this.active;
    if (!active) throw failedPrecondition('秘书会话尚未启动。');
    if (!active.interrupt) throw notSupported('这个身份的 AI 引擎不支持中断。');
    this.turns.stopQuestions(reason);
    await this.members.call('harness.interrupt', { sessionId: active.id });
    return { interrupted: true };
  }

  async openTerminal(mode?: TerminalMode) {
    const config = await this.config();
    if (!(config.identity || config.harness)) throw failedPrecondition('请先选择秘书身份。');
    const resource = await readSecretaryIdentity(this.store.home, config);
    await this.members.requireInteractiveResource(resource);
    const ref = resource.kind === 'identity' ? { identity: resource.id } : { harness: resource.id };
    return this.store.host.callCapability('hikoo.core', 'locations.openTerminal', { ...ref, ...(mode && { mode }) });
  }

  async openDesktop() {
    const config = await this.config();
    const resource = await this.requireIdentity(config);
    const cwd = this.cwd(config);
    if (!config.cwd) await mkdir(cwd, { recursive: true, mode: 0o700 });
    const ref = resource.kind === 'identity' ? { identity: resource.id } : { harness: resource.id };
    return this.store.host.callCapability('hikoo.core', 'locations.openDesktop', { ...ref, cwd });
  }

  async nativeCommands(config: SecretaryConfig, observation: CommandObservation) {
    return (await this.commandContext(config, undefined, observation)).snapshot;
  }

  private async commandContext(config: SecretaryConfig, live: Active | undefined, observation?: CommandObservation) {
    const catalog = observation?.catalog ?? await readCatalog(this.store.home, ['identity', 'harness', 'gateway']);
    const ref = config.identity ? { identity: config.identity } : config.harness ? { harness: config.harness } : undefined;
    const resolved = ref && resolveIdentity(catalog.resources, ref);
    const status = observation ? observation.status : live && (await this.controlSessionInfo(live))?.rawStatus;
    const snapshot = await this.members.privateCommands.snapshot(observation?.targetId ?? live?.targetId ?? resolved?.harness?.targetId,
      this.cwd(config), status, resolveSessionRoute(resolved?.identity).mode === 'native', observation?.adapters, 'read-only');
    return { snapshot, status };
  }

  private async tuiSessionInfo() {
    const status = await this.sessionInfo();
    if (status.state === 'unknown') throw failedPrecondition(sessionStatusUnavailable);
    return status;
  }

  private async tuiRunning() {
    const status = await this.tuiSessionInfo();
    return this.turns.dispatching || status.state === 'running' || status.state === 'starting';
  }
  enterTui(interruptIfRunning?: boolean) {
    return this.tui.enterTui(this.id, { interruptIfRunning });
  }
  async exitTui() { await this.tui.exitTui(this.id); return { exited: true }; }
  onTerminalExit(terminalId: string) { return this.tui.onTerminalExit(terminalId, this.id); }

  onSessionEvent({ sessionId, event }: { sessionId?: string; event?: HarnessTurnEvent }, emitCompletion = true, completedTurn?: PersistedTurn) {
    if (this.disposed || !sessionId || !event) return;
    if (sessionId === this.adoptingSessionId) { this.turns.bufferAdoptionEvent(event); return; }
    const active = this.active;
    if (sessionId !== active?.id) return;
    if (event.type === 'commands') {
      this.commandsVersion = ++this.observationVersion;
      this.commandsProbeAt = Date.now();
      if (this.updateCommands(active, event.commands)) this.changed();
      return;
    }
    if (event.type === 'async-reply') {
      if (event.metrics) {
        this.bindMetrics(active.recordId, event.metrics);
        if (event.metrics.tokensPerSec === undefined) this.sessionMetrics = stripSessionSpeed(this.sessionMetrics);
      }
      this.turns.recordAsyncReply(event, () => !this.disposed && this.active?.id === sessionId, emitCompletion, completedTurn);
      return;
    }
    if (event.type === 'metrics' || event.type === 'turn-completed' || event.type === 'turn-failed' || event.type === 'session-closed') {
      const patch = event.type === 'metrics' ? event.metrics
        : event.type === 'turn-completed' && !event.result.error ? event.result.metrics : undefined;
      this.bindMetrics(active.recordId, patch);
      if (event.type === 'metrics' && event.resetContext) this.sessionMetrics = event.metrics;
      this.metricsInitialized = true;
      if (event.type === 'metrics') return;
      if (patch?.tokensPerSec === undefined) this.sessionMetrics = stripSessionSpeed(this.sessionMetrics);
    }
    this.turns.onSessionEvent(sessionId, event, emitCompletion);
    if (event.type === 'session-closed') {
      this.problem = { state: 'exited', reason: event.reason, warnings: active.warnings };
      this.setActive();
      this.changed();
    } else if (event.type === 'turn-started' || event.type === 'turn-completed' || event.type === 'turn-failed') {
      this.stateVersion = ++this.observationVersion;
      this.statusProbeAt = Date.now();
      this.turnRunning = event.type === 'turn-started';
      this.lastStatus = active.status = { ...(this.lastStatus ?? idleStatus), state: this.turnRunning ? 'running' : 'idle', reason: undefined };
      this.reconcileActivity();
    }
  }

  send(content: string, quotes?: MessageQuote[], images?: ChatImageAttachment[], channel?: ChannelSecretarySend,
    commandMode?: PrivateCommandMode, busyMode: BusySendMode = 'queue') {
    const command = channel ? undefined : privateSendCommand(content, commandMode);
    if (command) return this.sendCommand(command, commandMode, quotes, images);
    return this.sendChat(busyMode, async scope => {
      const inbound = channel?.attachments?.length ? await storeSecretaryInboundMedia(scope, channel.attachments) : undefined;
      const attachments = inbound?.attachments ?? await bindChatImages(this.store.host, scope, images);
      const mediaAttachments = inbound?.mediaAttachments;
      const body = inbound?.notices.length ? [content, ...inbound.notices].filter(part => part.trim()).join('\n\n') : content;
      const { text, ...flags } = chatBody(body, quotes, attachments?.length, mediaAttachments || undefined);
      const prompt = channel || commandMode === 'text' ? plainCommandText(text) : text;
      const entry: SecretaryChatEntry = {
        role: 'user', kind: 'chat', text, ...flags, ...(quotes && { quotes }), ...(attachments && { attachments }),
        ...(mediaAttachments?.length && { mediaAttachments }), ...(channel && { channelSource: channel.source }),
      };
      const task = composePromptWithQuotes(prompt, quotes, flags.xQuoteOnly);
      return { entry, task };
    }, { onQueued: channel?.onQueued });
  }

  dispatch(text: string, busyMode: BusySendMode, dispatchSource: SecretaryDispatchSource, authorize: () => Promise<void>) {
    const task = `【来自秘书长交办 · ${dispatchSource.secretaryName}（${dispatchSource.secretaryId}）】\n以下事项由秘书长交办（非用户直接发话），请直接执行并回复结论：\n\n${plainCommandText(text)}`;
    return this.sendChat(busyMode, () => ({ entry: { role: 'user', kind: 'chat', text, dispatchSource }, task }), { authorize });
  }

  private sendChat(busyMode: BusySendMode,
    prepare: (scope: { root: string; parent: string }) => { entry: SecretaryChatEntry; task: string } | Promise<{ entry: SecretaryChatEntry; task: string }>,
    { authorize, onQueued }: { authorize?: () => Promise<void>; onQueued?: (messageId: string) => void }) {
    const enqueue = () => this.store.queue.run(async () => {
      await authorize?.();
      await this.requireIdentity(await this.config());
      const scope = { root: this.store.home, parent: this.item.dir };
      const { entry, task } = await prepare(scope);
      const active = this.active;
      const running = active && !this.privateCommand && !this.tui.isInTui(this.id) &&
        (this.turns.runningCheck(active.id) ?? (this.turnRunning ? () => this.turnRunning : undefined));
      if (active && running && busyMode !== 'queue') {
        if (busyMode === 'interrupt' && !active.interrupt) throw notSupported('这个身份的 AI 引擎不支持中断。');
        if (active[busyMode]) {
          const release = this.turns.holdDispatch();
          try {
            const epoch = this.sessionEpoch;
            // An interjection is eligible for the normal queue only after the engine confirms it was not sent.
            const message = busyMode === 'steer' ? await this.append(entry) : await this.turns.enqueue(entry, task, epoch, { priority: true });
            const delivery = this.deliverBusyMessage(active, running, busyMode, message, task, epoch, scope).finally(release);
            return { message, delivery };
          } catch (error) {
            release();
            throw error;
          }
        }
      }
      const message = await this.turns.enqueue(entry, task, this.sessionEpoch, { onQueued });
      return { message };
    });
    return enqueue().catch(async error => {
      if (!this.checkFallback || errorCode(error) !== 'HARNESS_UNCONFIGURED') throw error;
      await this.checkFallback('start');
      return enqueue();
    }).then(async ({ message, delivery }) => {
      return { messageId: message.id, seq: message.seq, message, deliveryMode: await delivery ?? 'queued' as const };
    });
  }

  private async deliverBusyMessage(active: Active, running: () => boolean, mode: 'interrupt' | 'steer', message: SecretaryMessage,
    prompt: string, epoch: number, scope: { root: string; parent: string }): Promise<SecretaryDeliveryMode> {
    const current = () => this.current(epoch) && this.active === active && running() && !this.tui.isInTui(this.id);
    try {
      if (mode === 'interrupt') {
        if (!current()) return 'queued';
        await this.interrupt();
        return 'interrupted';
      }
      if (current()) {
        const attachments = await resolveHarnessImages(scope, message.attachments);
        if (current()) {
          const dispatchTurn = message.dispatchSource && this.turns.questionTurn(active.id);
          const receipt = await this.turns.trackPatrolSteer(active.id, () => this.members.call<HarnessSteerResult>('harness.steer', {
            sessionId: active.id, text: prompt + formatAttachmentPromptBlock(attachments), messageId: message.id,
            ...(attachments.length && { attachments }),
          }));
          if (receipt.accepted && receipt.mode === 'native') {
            if (dispatchTurn) await this.turns.markDispatchSteer(active.id, dispatchTurn).catch(error => this.log(error));
            return 'steered';
          }
          if (receipt.accepted) return 'queued';
          if (receipt.outcome !== 'not-sent') return this.recordUnverifiedSteer(message, epoch);
        }
      }
      await this.store.queue.run(async () => {
        if (this.current(epoch)) await this.turns.enqueue(message, prompt, epoch);
      });
      return 'not-sent';
    } catch (error) {
      this.log(error);
      return mode === 'steer' ? this.recordUnverifiedSteer(message, epoch) : 'queued';
    }
  }

  private async recordUnverifiedSteer(message: SecretaryMessage, epoch: number) {
    await this.store.queue.run(async () => {
      if (this.current(epoch)) await this.append({ role: 'system', text: deliveryUnverifiedMessage,
        replyToMessageId: message.id, anchorSeq: message.seq });
    }).catch(error => this.log(error));
    return 'unverified' as const;
  }

  async sendAttachment(recordId: string, { path, caption, ...options }: SecretaryToolInput<'send_attachment'>) {
    const prepared = await this.store.queue.run(async () => {
      const { config } = await this.requireToolSession(recordId);
      requireSecretaryPermission(config, 'selfAndPreferences');
      const turn = this.turns.activeAttachmentTurn;
      const scope = { root: this.store.home, parent: this.item.dir, cwd: config.cwd,
        ...await this.store.secretaryOutboundProjectRoots(this.id) };
      const file = await validateOutboundLocalFile(scope, path, options);
      if (turn?.sentAttachmentPaths.has(file.path)) return;
      const { entry, channelAttachment, attachment } = await storeSecretaryOutboundMedia(scope, file);
      const row = await this.append({
        role: 'secretary', kind: 'chat', replyToMessageId: turn?.messageId,
        ...chatBody(caption, undefined, entry.attachments?.length, entry.mediaAttachments), ...entry,
      });
      turn?.sentAttachmentPaths.add(file.path);
      return { messageId: row.id, replyTo: turn?.messageId, channelAttachment, attachment };
    });
    if (!prepared) return { sent: false, duplicate: true };
    const { messageId, replyTo, channelAttachment, attachment } = prepared;
    const result = await this.onReply?.(caption?.trim() ?? '', replyTo, [channelAttachment]);
    return { sent: true, messageId, attachment, deliveredChannels: result?.deliveredChannels ?? [], warnings: result?.warnings ?? [] };
  }

  private async sendCommand(command: NonNullable<ReturnType<typeof privateSendCommand>>, mode?: PrivateCommandMode,
    quotes?: MessageQuote[], attachments?: ChatImageAttachment[]) {
    const input = { mode, quotes, attachments };
    const config = await this.config(), epoch = this.sessionEpoch;
    if (command.name === 'status') throw notSupported('请在秘书私聊中查看会话状态。');
    const active = this.active, commands = this.members.privateCommands, cwd = this.cwd(config);
    const { snapshot, status } = await this.commandContext(config, active);
    let policy = commands.select(command, 'secretary', input, snapshot);
    if (policy.kind === 'local') {
      const { summary, recordId, previousRecordId, session } = await this.rotate(command.args);
      const commandResult: PrivateCommandResult = { kind: 'handoff', command: '/handoff', text: summary, recordId, previousRecordId,
        metrics: session.metrics };
      const row = await this.append({ role: 'system', text: commandResult.command + '\n' + summary });
      return { messageId: row.id, seq: row.seq, commandResult };
    }
    await this.store.queue.run(async () => {
      if (!this.current(epoch) || this.privateCommand || this.tui.isInTui(this.id) || this.turns.busy || this.turns.dispatching || this.turnRunning)
        throw busy('请等待秘书会话空闲后执行命令。');
      this.privateCommand = 'user';
    });
    try {
      const session = await this.open(epoch);
      if (!session || !this.current(epoch)) throw failedPrecondition(sessionChangedMessage);
      const known = session.id === active?.id ? status : undefined;
      const observed = known ?? (await this.controlSessionInfo(session))?.rawStatus;
      if (!observed) throw failedPrecondition(sessionChangedMessage);
      const liveStatus = await commands.idle(session.id, observed);
      if (!known) policy = commands.select(command, 'secretary', input, await commands.withStatus(snapshot, cwd, liveStatus, 'read-only'));
      const commandResult = await commands.run(session, command, policy);
      const row = await this.append({ role: 'system', text: [commandResult.command, commandResult.text ?? commandResult.notice].join('\n') });
      return { messageId: row.id, seq: row.seq, commandResult };
    } finally {
      this.privateCommand = undefined;
      this.changed();
      this.turns.kick();
    }
  }

  private rotationBusy(epoch: number) {
    return !this.current(epoch) || this.openingEpoch === epoch || this.privateCommand || this.tui.isInTui(this.id) ||
      this.turns.busy || this.turns.dispatching || this.turnRunning;
  }

  private fallbackCurrent(expected: SecretaryConfig, latest: SecretaryConfig, epoch: number) {
    return this.current(epoch) && latest.enabled === expected.enabled && latest.identity === expected.identity &&
      latest.harness === expected.harness && isDeepStrictEqual(latest.fallbackOrigin, expected.fallbackOrigin) &&
      latest.permissionMode === expected.permissionMode &&
      latest.sessionId === expected.sessionId && latest.sessionRecordId === expected.sessionRecordId;
  }

  private hasPendingApproval(approvals: readonly SecretaryApproval[], exceptId?: string) {
    return approvals.some(row => row.status === 'pending' && row.id !== exceptId && isSecretaryApprovalVisible(row, this.historianMode));
  }

  private async withFallbackRotation<T>(expected: SecretaryConfig, task: (epoch: number, throughSeq: number) => Promise<T>,
    { checkApprovals = false, kickOnFailure = true, approvalId, deferForApproval = false }:
    { checkApprovals?: boolean; kickOnFailure?: boolean; approvalId?: string; deferForApproval?: boolean } = {}) {
    const epoch = this.sessionEpoch;
    const throughSeq = await this.store.queue.run(async () => {
      if (!this.fallbackCurrent(expected, await this.config(), epoch)) throw failedPrecondition(sessionChangedMessage);
      const busyNow = () => this.openingEpoch === epoch || this.privateCommand || this.tui.isInTui(this.id) ||
        this.turns.inFlight || (this.turnRunning && !this.turns.isSettlingRuntime);
      if (busyNow()) throw busy('请等待秘书会话空闲后再切换身份。');
      if (checkApprovals && this.hasPendingApproval(await this.item.readApprovals(), approvalId)) {
        if (deferForApproval) {
          this.fallbackPaused = true;
          this.changed();
          throw fallbackApprovalPending;
        }
        throw busy('请等待秘书会话空闲并处理待审批事项后再切换身份。');
      }
      const seq = await this.item.chatSequence();
      if (busyNow()) throw busy('请等待秘书会话空闲后再切换身份。');
      this.privateCommand = 'rotation';
      return Math.min(seq, (this.turns.firstPendingSeq ?? seq + 1) - 1);
    });
    this.changed();
    let completed = false;
    try {
      const result = await task(epoch, throughSeq);
      completed = true;
      return result;
    }
    finally {
      this.privateCommand = undefined;
      this.changed();
      if (completed || kickOnFailure) this.turns.kick();
    }
  }

  private async fallbackSessionStatus(config: SecretaryConfig) {
    if (!config.sessionId) return;
    const live = await this.members.call<HarnessSessionStatus>('harness.status', { sessionId: config.sessionId }).catch(error => {
      if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error;
    });
    if (live && live.state !== 'idle' && live.state !== 'exited' && live.state !== 'error')
      throw busy('请等待秘书会话空闲后再切换身份。');
    return live;
  }

  async switchFallback(config: SecretaryConfig, binding: FallbackBinding, message: string,
    { automatic = false, approvalId, keepStopped = false, noticeKind }: {
      automatic?: boolean; approvalId?: string; keepStopped?: boolean; noticeKind?: 'recovery';
    } = {}) {
    await this.withFallbackRotation(config, async (epoch, throughSeq) => {
      const live = await this.fallbackSessionStatus(config);
      try {
        await this.requireIdentity(withFallbackBinding(config, binding));
        const cold = !automatic && !config.sessionRecordId && !this.problem;
        const transcript = cold && throughSeq > 0 ? await this.readHandoffChat(config, throughSeq) : undefined;
        if ((keepStopped && !live && !config.fallbackRun?.stopped) || (cold && !transcript?.chat.length && !transcript?.groupReplies.length)) {
          await this.store.queue.run(() => this.item.withWriteLock(async () => {
            const latest = await this.config();
            if (!this.fallbackCurrent(config, latest, epoch)) throw failedPrecondition(sessionChangedMessage);
            const next = withFallbackBinding(latest, binding, true);
            delete next.sessionId;
            delete next.sessionQuotaScope;
            delete next.identityFingerprint;
            await this.registry.saveConfig(next);
          }));
          await this.sessionQueue.run(() => this.close(config.sessionId)).catch(error => this.log(error));
        } else {
          let previous = live?.state === 'idle' && this.active?.id === config.sessionId ? this.active : undefined;
          if (!previous && live?.state === 'idle' && config.sessionRecordId)
            previous = await this.open(epoch, { adoptOnly: true }).catch(error => { this.log(error); return undefined; });
          const quotaScope = config.sessionQuotaScope;
          const temporary = !binding.runtimeFailure && !previous && quotaScope && !await this.handoffQuotaExhausted(config)
            ? await this.effectivePermissionMode(config).then(mode => this.resume(config, config.identityFingerprint ?? '', mode))
              .catch(error => { this.log(error); return undefined; })
            : undefined;
          if (temporary) previous = await this.activeSession(temporary, config.identityFingerprint!, this.cwd(config), quotaScope);
          try {
            if (temporary) await this.members.privateCommands.idle(temporary.id);
            await this.replaceSession(epoch, config, previous, throughSeq, { temporary: Boolean(temporary),
              fallback: { ...binding, expected: config }, transcript });
          } catch (error) {
            if (temporary) await this.close(temporary.id).catch(closeError => this.log(closeError));
            throw error;
          }
        }
      } catch (error) {
        const run = binding.run;
        if (automatic && run && (!isVortexError(error) || error.code !== 'BUSY')) {
          await this.store.queue.run(() => this.item.withWriteLock(async () => {
            const latest = await this.config();
            if (this.fallbackCurrent(config, latest, epoch))
              await this.registry.saveConfig({ ...latest, fallbackRun: { ...latest.fallbackRun, ...run, stopped: latest.fallbackRun?.stopped } });
          }));
        }
        throw error;
      }
      this.fallbackPaused = false;
      await this.append({ role: 'system', kind: noticeKind, text: message }).catch(error => this.log(error));
      if (config.fallbackRun?.stopped) await this.queueBootRecovery(epoch).catch(error => this.log(error));
    }, { checkApprovals: true, kickOnFailure: !automatic, approvalId, deferForApproval: automatic && binding.runtimeFailure });
    return this.state();
  }

  async updateFallbackRun(config: SecretaryConfig, run: FallbackRun, message: string, noticeKind?: 'recovery') {
    const stopping = run.stopped === true && !config.fallbackRun?.stopped;
    const commit = async (epoch: number) => {
      if (stopping) await this.fallbackSessionStatus(config);
      await this.store.queue.run(() => this.item.withWriteLock(async () => {
        const latest = await this.config();
        if (!this.fallbackCurrent(config, latest, epoch)) throw failedPrecondition(sessionChangedMessage);
        const next = { ...latest, fallbackRun: run };
        if (stopping) delete next.sessionId;
        await this.registry.saveConfig(next);
        this.syncFallbackPause(next);
        if (stopping) {
          this.turns.stopQuestions('session_stopped');
          this.setActive();
          this.sessionMetrics = stripSessionSpeed(this.sessionMetrics);
          this.problem = undefined;
        }
        await this.item.appendChat({ role: 'system', kind: noticeKind, text: message }).catch(error => this.log(error));
      }));
      this.changed();
      if (stopping) await this.sessionQueue.run(() => this.close(config.sessionId)).catch(error => this.log(error));
    };
    if (stopping) await this.withFallbackRotation(config, commit);
    else {
      await commit(this.sessionEpoch);
      if (config.fallbackRun?.stopped && !run.stopped) {
        await this.queueBootRecovery(this.sessionEpoch).catch(error => this.log(error));
        this.turns.kick();
      }
    }
  }

  async rotate(focus?: string, approvalId?: string) {
    const epoch = this.sessionEpoch;
    const { config, fingerprint, throughSeq, permissionMode, legacyFingerprint } = await this.store.queue.run(async () => {
      if (this.rotationBusy(epoch)) throw busy('请等待秘书会话空闲后再换代。');
      const config = await this.config();
      const [identity, soul, approvals] = await Promise.all([
        this.requireIdentity(config), this.item.readMarkdown('SOUL.md'), this.item.readApprovals(),
      ]);
      if (this.rotationBusy(epoch) || this.hasPendingApproval(approvals, approvalId))
        throw busy('请等待秘书会话空闲并处理待审批事项后再换代。');
      if (!config.sessionRecordId) throw failedPrecondition('没有可用于换代的秘书会话记录。');
      const throughSeq = await this.item.chatSequence();
      const permissionMode = await this.effectivePermissionMode(config, identity), dispatchOnly = resolveSecretaryDispatchOnly(config);
      if (this.rotationBusy(epoch)) throw busy('请等待秘书会话空闲后再换代。');
      this.privateCommand = 'rotation';
      return { config, fingerprint: secretaryIdentityFingerprint(identity, soul, dispatchOnly, permissionMode), throughSeq, permissionMode,
        legacyFingerprint: config.permissionMode === undefined && permissionMode !== undefined
          ? secretaryIdentityFingerprint(identity, soul, dispatchOnly) : undefined };
    });
    this.changed();
    let temporary: Opened | undefined, result: Awaited<ReturnType<SecretarySlot['replaceSession']>>;
    try {
      let previous = this.active?.id === config.sessionId ? this.active : undefined;
      if (!previous && config.sessionId) previous = await this.open(epoch, { adoptOnly: true });
      if (!this.current(epoch)) throw failedPrecondition(sessionChangedMessage);
      if (!previous) {
        temporary = await this.resume(config, fingerprint, permissionMode, legacyFingerprint);
        if (!temporary) throw failedPrecondition('没有可恢复的秘书会话记录。');
        previous = await this.activeSession(temporary, fingerprint, this.cwd(config), config.sessionQuotaScope);
      }
      if (previous.recordId !== config.sessionRecordId || previous.fingerprint !== fingerprint || !this.current(epoch))
        throw failedPrecondition(sessionChangedMessage);
      await this.members.privateCommands.idle(previous.id);
      result = await this.replaceSession(epoch, config, previous, throughSeq, { focus, temporary: Boolean(temporary) });
      temporary = undefined;
    } finally {
      if (temporary) await this.close(temporary.id).catch(error => this.log(error));
      this.privateCommand = undefined;
      this.changed();
      this.turns.kick();
    }
    return { ...await this.state(), ...result };
  }

  private async readHandoffChat(config: SecretaryConfig, throughSeq: number,
    afterSeq = config.chatAfterSeq ?? config.previousSessions?.at(-1)?.throughSeq ?? 0, excludeIds?: ReadonlySet<string>) {
    return await recentHandoffChat(this.item, { afterSeq, throughSeq }, excludeIds)
      .catch(error => { this.log(error); return { chat: [], groupReplies: [] }; });
  }

  private async handoffQuotaExhausted(config: SecretaryConfig, previous?: Active) {
    const quota = this.chat.delivery.quota;
    if (!quota) return false;
    const catalog = await readCatalog(this.store.home, ['identity', 'harness']);
    return scopedExhausted(quota, config, catalog, this.quotaSession(config, previous));
  }

  private async replaceSession(epoch: number, config: SecretaryConfig, previous: Active | undefined, throughSeq: number,
    { focus, temporary, automaticBytes, fallback: transition, transcript }: { focus?: string; temporary?: boolean; automaticBytes?: number;
      fallback?: FallbackTransition; transcript?: Awaited<ReturnType<SecretarySlot['readHandoffChat']>> } = {}) {
    const archiveAfterSeq = config.chatAfterSeq ?? config.previousSessions?.at(-1)?.throughSeq ?? 0;
    const readAfterSeq = config.sessionRecordId ? archiveAfterSeq : continuityStartSeq(config);
    const { chat, groupReplies } = transcript ?? await this.readHandoffChat(config, throughSeq, readAfterSeq);
    const recent = chat.length ? chat : groupReplies;
    const fallback = async () => recent.length ? ['## 交接状态', '自动摘要不可用。以下为最近私聊记录。', ...recent].join('\n')
      : '## 交接状态\n- 自动摘要和近期对话均不可用。\n\n## 下一步\n- 等待用户提供当前任务和未完成事项。';
    const skipModel = transition?.runtimeFailure || (previous && await this.handoffQuotaExhausted(config, previous));
    if (!this.current(epoch)) throw failedPrecondition(sessionChangedMessage);
    const summary = previous ? await privateHandoffSummary(this.members, previous.id, focus, {
      skipModel, fallback,
      cancellations: this.cancelHandoffs,
      summaryFormat: '按「未闭环事项」「已确认结论」「关键约束」三段列出。',
    }) : await fallback();
    if (!this.current(epoch)) throw failedPrecondition(sessionChangedMessage);
    const groupOperationsAllowed = async () => resolveSecretaryPermissions(await this.config()).groupOperations;
    const groups = resolveSecretaryPermissions(config).groupOperations && await groupOperationsAllowed()
      ? await managedGroupsSnapshot(this.members, this.id).catch(error => { this.log(error); return []; }) : undefined;
    const prompt = secretaryHandoffPrompt(summary, chat, groups && await groupOperationsAllowed() ? groups : undefined);
    const next = await this.open(epoch, {
      handoff: { previous, prompt, temporary, afterSeq: archiveAfterSeq, throughSeq, automaticBytes, fallback: transition },
    });
    if (!next) throw failedPrecondition(sessionChangedMessage);
    const previousRecordId = previous?.recordId ?? config.sessionRecordId;
    let nativeArchived: boolean | undefined;
    try {
      await this.close(previous?.id ?? config.sessionId);
      if (previousRecordId && !config.nativeSessionId) {
        const archived = await this.store.host.callCapability<{ archived: boolean; unsupported?: true }>(
          'hikoo.core', 'sessions.archive', { recordId: previousRecordId },
        );
        if (!archived.unsupported && typeof archived.archived === 'boolean') nativeArchived = archived.archived;
      }
    } catch (error) { this.log(error); }
    return { recordId: next.recordId, previousRecordId, summary, ...(nativeArchived !== undefined && { nativeArchived }) };
  }

  maybeRotate() {
    if (this.disposed) return;
    const session = this.active, epoch = this.sessionEpoch;
    if (!session || this.checkingRotation || !this.rotationIdle(epoch, session)) return;
    this.checkingRotation = true;
    void this.rotateWhenIdle(epoch, session).catch(error => this.log(error)).finally(() => { this.checkingRotation = false; });
  }

  private rotationIdle(epoch: number, session: Active) {
    return !this.rotationBusy(epoch) && this.active === session && !this.attemptedRecords.has(session.recordId);
  }

  private async rotationAllowed(config: SecretaryConfig, epoch: number, session: Active, bytes: number) {
    const { enabled, maxBytes } = sessionRotationSettings(config);
    if (!config.enabled || !(config.identity || config.harness) || config.sessionId !== session.id ||
        !enabled || bytes < maxBytes || !this.current(epoch)) return false;
    const [status, approvals] = await Promise.all([
      this.members.call<HarnessSessionStatus>('harness.status', { sessionId: session.id }).catch(() => undefined),
      this.item.readApprovals(),
    ]);
    return this.current(epoch) && this.active === session && !this.turnRunning && !this.tui.isInTui(this.id) &&
      status?.state === 'idle' && !this.hasPendingApproval(approvals);
  }

  private async rotateWhenIdle(epoch: number, session: Active) {
    const config = await this.config(), { enabled, maxBytes } = sessionRotationSettings(config);
    if (!config.enabled || !enabled) return;
    const bytes = await this.members.call<number | null>('harness.sessionFileSize', { sessionId: session.id }).catch(() => null);
    if (typeof bytes !== 'number' || bytes < maxBytes) return;
    const rotation = await this.store.queue.run(async () => {
      if (!this.rotationIdle(epoch, session)) return;
      const latest = await this.config();
      if (!await this.rotationAllowed(latest, epoch, session, bytes)) return;
      const throughSeq = await this.item.chatSequence();
      if (!this.rotationIdle(epoch, session)) return;
      this.privateCommand = 'rotation';
      this.attemptedRecords.add(session.recordId);
      if (this.attemptedRecords.size > 1024) this.attemptedRecords.delete(this.attemptedRecords.values().next().value!);
      return { latest, throughSeq };
    });
    if (!rotation) return;
    try {
      await this.replaceSession(epoch, rotation.latest, session, rotation.throughSeq, { automaticBytes: bytes });
      await this.append({ role: 'system', text: `秘书会话已换代。原会话文件 ${(bytes / 1024 ** 2).toFixed(1)} MB。` });
    } finally {
      this.privateCommand = undefined;
      this.changed();
      this.turns.kick();
    }
  }

  cancelEscalationTurns(workspaceId: string) {
    return this.turns.cancelEscalations(workspaceId);
  }

  beginIntentionalRestart() {
    return this.turns.beginIntentionalRestart();
  }

  private async unreadGroupCc(project: Project, upToSeq?: number) {
    try {
      const { events } = await this.store.history(project);
      return await this.item.unreadCc(project.workspaceId, events, upToSeq);
    } catch (error) {
      this.log(error);
      return [];
    }
  }

  private async advanceCcCursors(sequences: Record<string, number>) {
    if (!this.disposed) await this.item.advanceCcCursors(sequences).catch(error => this.log(error));
  }

  enqueueScheduledTask(task: ScheduledTaskRecord, isFlightActive: () => boolean) {
    return this.store.queue.run(async () => {
      if (this.disposed) return 'inactive';
      const config = await this.config();
      if (!config.enabled || !(config.identity || config.harness)) return 'inactive';
      if (task.scheduleType === 'interval' && (this.turns.busy || this.turnRunning || this.privateCommand || this.fallbackPaused ||
          this.openingEpoch === this.sessionEpoch || this.tui.isInTui(this.id))) return 'busy';
      if (!isFlightActive()) return 'inactive';
      const row = await this.turns.enqueue({ role: 'system', kind: 'scheduled-task', text: task.prompt },
        `【Hikoo 定时任务】${task.label ? task.label + '\n\n' : ''}${task.prompt}`, this.sessionEpoch, { shouldWrite: isFlightActive });
      return row ? 'delivered' : 'inactive';
    });
  }

  async enqueuePatrol(patrolWorkspaceIds: string[], displayText: string, buildPrompt: (mode: SecretaryApprovalMode) => string,
    { requireUnreadCc = false, issueCount }: { requireUnreadCc?: boolean; issueCount?: number } = {}) {
    const epoch = this.sessionEpoch;
    const canEnqueue = () => this.current(epoch) && this.openingEpoch !== this.sessionEpoch &&
      !this.turns.busy && !this.turnRunning && !this.privateCommand && !this.tui.isInTui(this.id);
    const patrolEnabled = (config: SecretaryConfig) => config.enabled && (config.identity || config.harness) && config.patrolIntervalMinutes &&
      resolveSecretaryPermissions(config).groupOperations;
    if (this.disposed || this.tui.isInTui(this.id) || !patrolEnabled(await this.config())) return false;
    const session = await this.sessionInfo();
    if (session.busy || session.state === 'running' || session.state === 'starting' || session.state === 'unknown') return false;
    return this.store.queue.run(async () => {
      const config = await this.config();
      if (!canEnqueue() || !patrolEnabled(config)) return false;
      if (!await this.turns.patrolBindingsActive(patrolWorkspaceIds)) return false;
      const groups = await Promise.all(patrolWorkspaceIds.map(async workspaceId => ({
        workspaceId, copies: await this.unreadGroupCc(await this.store.project(workspaceId)),
      })));
      if (!canEnqueue()) return false;
      const withCopies = groups.filter(({ copies }) => copies.length);
      if (requireUnreadCc && !withCopies.length) return false;
      const prompt = buildPrompt(resolveApprovalMode(config)) +
        withCopies.map(({ workspaceId, copies }) => `\n\n项目组（${workspaceId}）${ccPrompt(copies)}`).join('');
      await this.turns.enqueue({ role: 'system', kind: 'patrol', text: displayText }, prompt, epoch,
        { patrolWorkspaceIds, patrolIssueCount: issueCount });
      await this.advanceCcCursors(Object.fromEntries(withCopies.map(({ workspaceId, copies }) => [workspaceId, copies.at(-1)!.seq])));
      return true;
    });
  }

  async prepareEscalation(info: Escalation): Promise<EscalationDecision> {
    const { workspaceId, groupName, escalatedId, escalateMinutes } = info;
    const escalation = { workspaceId, groupName, escalatedId, escalateMinutes };
    const epoch = this.sessionEpoch, deadline = Date.now() + idleTimeoutMs;
    const config = await this.config();
    if (!this.current(epoch) || this.tui.isInTui(this.id) || !config.enabled ||
      !(config.identity || config.harness) || config.autoEscalateIdle === false || !resolveSecretaryPermissions(config).groupOperations) return { accepted: false };
    let timer: NodeJS.Timeout | undefined;
    const session = await Promise.race([
      this.open(epoch),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(idleTimeoutMessage)), idleTimeoutMs).unref();
      }),
    ]).finally(() => clearTimeout(timer));
    if (!session || !this.current(epoch)) throw failedPrecondition(sessionChangedMessage);
    if (session.warnings.some(warning => warning.code === 'HOST_MCP_NAME_CONFLICT'))
      throw failedPrecondition(`身份工具占用了 ${HOST_MCP_BY_SCOPE.secretary}，秘书无法接管空闲巡检。`);
    return { accepted: true, start: () => {
      void this.store.queue.run(async () => {
        if (!this.current(epoch)) return false;
        const current = await this.config();
        if (current.autoEscalateIdle === false || !resolveSecretaryPermissions(current).groupOperations
          || !(await this.turns.escalationActive(escalation))) return false;
        const blocked = info.blockedSummary ? `（${info.blockedSummary}）` : '';
        const summary = info.stalled ? `项目组「${groupName}」有投递滞留${blocked}，组长未回应，请跟进。`
          : `项目组「${groupName}」全员已空闲 ${escalateMinutes} 分钟${blocked}，已交给秘书巡检。`;
        const copies = await this.unreadGroupCc(await this.store.project(workspaceId));
        if (!this.current(epoch)) return false;
        const prompt = `${summary}\n\n---\n[超时空闲提醒元信息] workspaceId=${workspaceId} escalatedId=${escalatedId} scope=workspaceId:${workspaceId}${ccPrompt(copies)}`;
        await this.turns.enqueue({ role: 'system', kind: 'escalation', escalation, text: summary }, prompt, epoch, { deadline });
        const lastCopy = copies.at(-1);
        if (lastCopy) await this.advanceCcCursors({ [workspaceId]: lastCopy.seq });
        return true;
      }).then(started => started ? undefined : this.turns.handoff(escalation, sessionChangedMessage)).catch(async error => {
        this.log(error);
        await this.turns.handoff(escalation, safeFailureReason(error, '秘书暂时未能接手，请在项目组会话中查看。'));
      });
    } };
  }

  async bootAutoStart(liveSessions: SessionSummary[]) {
    if (this.active) return;
    try {
      await this.open(this.sessionEpoch, { liveSessions, adoptOnly: true });
      const cold = await this.store.queue.run(async () => {
        if (this.active || this.disposed) return;
        const config = await this.config();
        const runnable = config.enabled && Boolean(config.identity || config.harness);
        this.bootRecoveryPending = await this.item.hasRecovery();
        this.syncFallbackPause(config);
        const teamReviews = (await this.item.readApprovals()).filter(row =>
          row.kind === 'team-plan' && row.status === 'pending' && row.userOnly === false);
        const pending = await this.turns.clearDisk({ preserveLocal: true, preserveUnsent: runnable, reviewsOnly: this.fallbackPaused });
        if (this.fallbackPaused) {
          await this.turns.restoreQueued(this.sessionEpoch);
          return { config, pending, runnable, hasRetained: false, teamReviews };
        }
        const hasRetained = runnable && (await this.item.readPendingTurns()).some(turn => !turn.sent && !turn.escalation && !turn.patrol);
        return { config, pending, runnable, hasRetained, teamReviews };
      });
      if (!cold) return;
      const { config, pending, runnable, hasRetained, teamReviews } = cold;
      await Promise.all(teamReviews.map(row => this.handoffTeamProposal?.(row.id)));
      if (config.fallbackRun?.stopped) {
        await this.checkFallback?.('queued');
        return;
      }
      await Promise.all(pending.flatMap(turn => [
        this.turns.handoff(turn.escalation, sessionChangedMessage), this.turns.handoffBoundaryReview(turn),
      ]));
      if (pending.length) await this.store.queue.run(async () => {
        if (!this.disposed) await this.append({ role: 'system', text: sessionChangedMessage });
      });
      if (!this.bootRecoveryPending && !hasRetained && !(runnable && config.autoStart)) return;
      if (await this.checkFallback?.('start')) {
        if (hasRetained) await this.turns.restoreQueued(this.sessionEpoch);
        return;
      }
      const epoch = this.sessionEpoch, opened = await this.open(epoch, { liveSessions });
      if (opened) {
        if (hasRetained && this.current(epoch)) await this.turns.restoreQueued(epoch);
        if (this.bootRecoveryPending) await this.queueBootRecovery(epoch);
        if (hasRetained && this.current(epoch)) this.turns.kick();
      }
    } catch (error) {
      this.log(error);
      if (this.bootRecoveryPending) await this.store.queue.run(async () => {
        if (!this.disposed) await this.append({ role: 'system', kind: 'action-result',
          text: '秘书会话未能恢复。' + safeFailureReason(error, '请检查对应 AI 引擎状态后重试。') });
      }).catch(failure => this.log(failure));
    }
  }

  private async queueBootRecovery(epoch: number) {
    if (!this.bootRecoveryPending) return;
    return this.store.queue.run(async () => {
      if (!this.current(epoch) || this.fallbackPaused || !this.bootRecoveryPending) return;
      const recovery = await this.item.consumeRecovery();
      if (recovery) {
        const { handoffNote, resumeWorkspaces } = recovery;
        const scope = resumeWorkspaces?.length ? '\n\n待恢复项目组：' + resumeWorkspaces.join('、') : '';
        const body = '应用已重启。恢复交接：\n' + handoffNote + scope;
        try { await this.turns.enqueue({ role: 'system', kind: 'recovery', text: body }, body, epoch); }
        catch (error) { await this.item.writeRecovery(recovery); throw error; }
      }
      this.bootRecoveryPending = false;
    });
  }

  async notifyGroupReply(project: Project, message: Message, via: GroupReplyVia) {
    if (this.disposed) return;
    const config = await this.config();
    if (!config.enabled) return;
    const { workspaceId, group } = project;
    const member = group.members.find(member => member.id === message.from);
    const groupReply = {
      workspaceId, groupName: group.name, fromId: message.from,
      fromName: member ? memberDisplayName(member) : message.from,
      messageId: message.id, seq: message.seq,
      ...(via === 'mention' ? { via } : {}),
    };
    const body = message.preamble || message.text;
    const entry: SecretaryChatEntry = { role: 'system', kind: 'group-reply', groupReply, text: body };
    const action = via === 'mention' ? '在群消息中主动 @ 了你' : '直接回复了你的群消息';
    const prompt = `项目组「${group.name}」（${workspaceId}）中的「${groupReply.fromName}」${action}（#${message.seq}）：\n\n${body}`;
    if (config.identity || config.harness) {
      const copies = await this.unreadGroupCc(project, message.seq);
      if (this.disposed) return;
      await this.turns.enqueue(entry, prompt + ccPrompt(copies), this.sessionEpoch);
      if (copies.length || message.xSecretaryCc?.includes(this.id))
        await this.advanceCcCursors({ [workspaceId]: message.seq });
    } else await this.append(entry);
  }

  async notifyTeamProposal({ workspaceId, group }: Project, approval: SecretaryApproval): Promise<boolean> {
    return this.store.queue.run(async () => {
      if (this.disposed || (await this.store.project(workspaceId)).group.secretaryId !== this.id) return false;
      const config = await this.config();
      if (!config.enabled || !(config.identity || config.harness) || !approval.teamPlan) return false;
      const { proposedByName, members } = approval.teamPlan;
      const teamProposal = { workspaceId, groupName: group.name, proposalId: approval.id, proposedByName,
        memberCount: members.length, userOnly: approval.userOnly !== false };
      const text = `项目组「${group.name}」的「${proposedByName}」提交了 ${members.length} 人组队方案（${approval.id}）。`;
      const prompt = text + '\n' + JSON.stringify({ workspaceId, proposalId: approval.id, reason: approval.reason, members });
      await this.turns.enqueue({ role: 'system', kind: 'team-plan', teamProposal, text }, prompt, this.sessionEpoch);
      return true;
    });
  }

  async enqueueBoundaryApproval({ group }: Project, record: BoundaryApprovalRecord) {
    const { workspaceId, id: approvalId, requestedBy, reason, grants } = record;
    const text = `项目组「${group.name}」的「${requestedBy.memberName}」申请调整访问范围。`;
    const prompt = text + '\n' + JSON.stringify({ workspaceId, approvalId, requestedBy, reason, grants }) +
      '\n请审核申请，通过 invoke_hikoo_action 调用 groups.boundaryApprovals.decide，传入 workspaceId、approvalId、decision（approve 或 reject）和可选备注 note。';
    await this.turns.enqueue({ role: 'system', kind: 'boundary-approval', boundaryApproval: { workspaceId, approvalId }, text }, prompt, this.sessionEpoch);
  }

  trackPatrolTool(recordId: string, tool: unknown) {
    const active = this.active;
    if (!this.disposed && active?.recordId === recordId) return this.turns.trackPatrolTool(active.id, tool);
  }

  async requireToolSession(recordId: string) {
    const { items, chiefSecretaryId } = await this.registry.readRegistry();
    const config = items.find(item => item.id === this.id);
    if (!config?.enabled || this.disposed || this.activeRecordId !== recordId || this.turns.blocksTools || this.privateCommand === 'rotation')
      throw forbidden('Active secretary connection required.');
    return { config, isChief: chiefSecretaryId === this.id };
  }

  async askQuestion(recordId: string, input: SecretaryToolInput<'ask_user'>) {
    const questionTurn = () => {
      const active = this.active;
      if (active?.recordId === recordId && !this.disposed && !this.privateCommand && !this.tui.isInTui(this.id))
        return this.turns.questionTurn(active.id);
    };
    const turn = questionTurn();
    if (!turn) return askUserUnavailable('scope_inactive');
    if (turn.dispatchSource || turn.patrol || turn.escalation || turn.groupReplyWorkspaceId || turn.scheduledTask) return askUserUnavailable('background_turn');
    const source = turn.channelSource;
    if (source) return askUserUnsupportedChannel(source);

    // Pending turns saved before channelSource was persisted still have the source in chat.
    const row = turn.foreground === undefined ? await this.item.findChatMessage(turn.messageId) : undefined;
    if (questionTurn() !== turn) return askUserUnavailable('scope_inactive');
    if (row?.dispatchSource) return askUserUnavailable('background_turn');
    if (row?.channelSource) return askUserUnsupportedChannel(row.channelSource);
    if (!(turn.foreground ?? (row?.role === 'user'))) return askUserUnavailable('background_turn');
    if (!(await this.config()).enabled || questionTurn() !== turn) return askUserUnavailable('scope_inactive');
    if (await this.turns.hasDispatchSteer(turn)) return askUserUnavailable('background_turn');
    if (questionTurn() !== turn) return askUserUnavailable('scope_inactive');
    return this.askUser.ask(`secretary:${this.id}`, recordId, input);
  }

  async dispose() {
    this.disposed = true;
    this.turns.stopQuestions('plugin_disposed');
    this.cancelPendingHandoffs();
    this.ephemeralActionParams.clear();
    try { await this.tui.onMemberStop(this.id); }
    finally {
      await this.store.queue.run(async () => {
        try { await this.turns.settleRestartOnDispose(); }
        finally { this.clearLocal(true); }
      });
    }
  }

  private log(error: unknown) {
    this.logger.error('Secretary operation failed.', { secretaryId: this.id, message: error instanceof Error ? error.message : String(error) });
  }
}
