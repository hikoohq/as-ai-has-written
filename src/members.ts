import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { busy, failedPrecondition, forbidden, HARNESS_STEER_REASONS, HOST_MCP_BY_SCOPE, invalidArgument, isValidQuotaBucket, isVortexError, notFound, notSupported, supportsTuiLaunch, supportsTuiResume, unavailable, VortexError, type HarnessCapabilities, type HarnessOpenDesktopResult, type HarnessRecoverResult, type HarnessRecoveryAction, type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerResult, type HarnessTargetKind, type HarnessTurnEvent, type HarnessTurnResult, type PluginHostBridge, type PluginLogger, type QuotaScopeRef, type TerminalTuiExitedEvent } from '@hikoo-core/ai-law-contracts';
import { legacyPermissionIdentity, parseSessionRoute, readCatalog, readResource, readSessionIndex, resolveEffectivePermissionMode,
  resolveIdentity, resolveSessionRoute, sameSessionRoute, type Catalog, type Document, type Group, type GroupMember, type Harness,
  type Identity, type SessionRecord } from '@hikoo-core/ai-scroll-spec';
import { readJsonValidated, SerialQueue, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { GroupStore, id, isActiveGroup, requireLeadFullControl, sessionRotationSettings, type Project, type ProjectGroup, type ProjectGroupMember } from './store.js';
import { AUTO_ROTATE_HANDOFF, displayLine, isValidRoot, lastHandled, lastValidRoot, loginTerminal, memberDisplayName, memberRef, memberTools, normalizePromptForResume, resolveMemberIdentityName, ROTATION_CONTEXT_HEADER, route, SECRETARY_ID, snapshotAvatar, teamPrompt, USER_INTERRUPT_QUEUED, type Message, type SecretaryAuthor } from './rules.js';
import { readProgress } from './progress.js';
import { fallbackSetupRequired, memberFallbackStatus, runtimeFaultPrecondition, runtimeTurnInterrupted, unavailableFallbackBindings, withCaughtRuntimeError, type RuntimeTurnObservation } from './fallback.js';
import type { FallbackStartGuards, ValidateColdStart } from './member-fallback.js';
import type { AuthorSnapshot, GroupActiveMemberSummary, MemberRestartInput } from './contract.js';
import { deliveryInterruptedMessage, deliveryIssue, deliveryUnverifiedMessage, safeFailureReason, sandboxWriteDenial,
  sandboxWriteDeniedMessage, type DeliveryOutcome, type SandboxWriteDenial } from './delivery-errors.js';
import type { LiveTurnTracker } from './live-turns.js';
import { bucketedTargetsFromAdapters, quotaScopeForRoute, quotaScopeOf, scopedExhausted, scopedQuota, type GatewayQuota } from './quota.js';
import { remoteTui, TuiTakeover, waitForHeadlessIdle, type TuiTakeoverStatus } from './tui-takeover.js';
import type { PrivateCommandMode } from './native-command-policy.js';
import { plainCommandText, PrivateCommands, privateSendCommand } from './private-commands.js';
import { buildRotationContext, handoffPrompt, privateHandoffSummary, type CancelHandoff } from './session-rotation.js';
import { listWorkspaceWorktrees } from './worktree-fallback.js';
import { WorkspaceServices } from './workspace-services.js';
interface Opened extends SessionSummary { recordId: string; quotaScope?: QuotaScopeRef; gatewayId?: string; warnings: { code: string }[] }
export interface SessionSummary { id: string; targetId: string; nativeSessionId: string; status: HarnessSessionStatus; servedModel?: string }
interface AdapterSummary { targetId: string; displayName?: string; kind?: HarnessTargetKind; capabilities?: HarnessCapabilities; loginSharing?: string }
interface MemberWorktree { repoId: string; branch: string; path: string; relativePath: string }
type MemberWorktrees = Record<string, MemberWorktree[]>;
interface StopOptions { disabledOrRemovedOnly?: boolean; removeBy?: string; quotaFallback?: boolean; onStopping?: () => void; knownSessionsOnly?: boolean }
export interface MemberRestartOptions {
  source?: 'user' | 'system';
  expectedSessionId?: string;
  beforeExecute?: (project: Project) => void | Promise<void>;
  secretaryAuthor?: SecretaryAuthor;
  requesterRecordId?: string;
}
type TakeoverTarget = { workspaceId: string; memberId: string; title: string; record: SessionRecord; live?: Opened; capabilities?: HarnessCapabilities };
type TakeoverDelivery = { busy(key: string): boolean; rotating?(workspaceId: string, memberId: string): boolean;
  fallbackBeforeStart?(workspaceId: string, memberId: string, guards?: FallbackStartGuards): Promise<boolean | void> | undefined;
  resetRuntimeFailures?(workspaceId: string, memberId: string): void;
  runtimeTurn?(workspaceId: string, memberId: string, turn: RuntimeTurnObservation): Promise<unknown>;
  onIdle?(workspaceId: string, memberId: string): void;
  kick(workspaceId: string, memberId: string): void };
type BeforeColdStart = (member: ProjectGroupMember) => void;
interface SessionProblem { state: 'exited' | 'error'; reason?: string; warnings?: { code: string }[] }
interface AutoRecovery { attempts: number; timer?: NodeJS.Timeout; stableTimer?: NodeJS.Timeout }
interface EarlySessionClose { intentional: boolean; normal: boolean; reason?: string }
export interface DirectFailure { messageId: string; error: string; ts: string; outcome?: DeliveryOutcome; details?: SandboxWriteDenial }
const directMessageSchema = z.object({ messageId: z.string(), text: z.string(), createdAt: z.string() });
const directQueueSchema = z.object({
  sessionId: z.string(), pending: z.array(directMessageSchema), claimed: directMessageSchema.optional(),
});
type DirectMessage = z.infer<typeof directMessageSchema>;
type DirectQueue = z.infer<typeof directQueueSchema>;
type DirectIssue = { reason: string; outcome: DeliveryOutcome; details?: SandboxWriteDenial };
type DirectTerminal = { sessionId: string; messageId?: string; issue?: DirectIssue };
type DirectDispatch = { sessionId: string; messageId: string; runtime?: RuntimeTurnObservation };
interface MemberLiveStatus {
  session?: Opened;
  warnings: Opened['warnings'];
  status: { state: HarnessSessionStatus['state'] | 'stopped'; nativeSessionId?: string | null; reason?: string };
}
type MemberState = MemberLiveStatus['status']['state'];
type GroupSessionSummary = {
  runningCount: number; onlineCount: number; errorCount: number; activeSince?: string; activeMembers?: GroupActiveMemberSummary[];
};
type MemberSessionEvent = HarnessTurnEvent | { type: 'turn-cancelled'; messageId?: string };
const isRunning = (state?: MemberState) => state === 'starting' || state === 'running';
export const isOnline = (state?: MemberState) => isRunning(state) || state === 'idle';
export function isColdSession(session?: SessionSummary) {
  return !session || session.status.state === 'exited' || session.status.state === 'error';
}
const prepareColdFallback = Symbol('prepare member startup fallback');
export const memberWakeCancelled = Symbol('member automatic wake cancelled');
const worktreesUnavailable = '暂时无法读取';
const tuiUnsupported = 'This member Harness does not support TUI takeover.';
const directFailureFallback = '成员未能接收该条直发消息。';
const cancelledDirectMessage = '成员会话已停止或变更，排队中的消息已取消。';
const AUTO_RECOVER_DELAYS_MS = [3_000, 10_000, 30_000] as const;
const AUTO_RECOVER_STABLE_MS = 60_000;
const STATELESS_IDLE_MS = 2000;
const permanentRecoveryErrors = new Set(['FORBIDDEN', 'NOT_FOUND', 'FAILED_PRECONDITION']);
const isNormalExitReason = (reason?: string) => reason !== undefined && /\(code=0,\s*signal=null\)/i.test(reason);
function directReceiptIssue(receipt: HarnessTurnResult): DirectIssue | undefined {
  if (runtimeTurnInterrupted(receipt.error)) return;
  const details = sandboxWriteDenial(receipt.error);
  if (details) return { reason: sandboxWriteDeniedMessage, outcome: receipt.accepted ? 'follow-up-failed' : 'not-sent', details };
  if (!receipt.accepted) return { reason: safeFailureReason({ code: receipt.error }, directFailureFallback), outcome: 'not-sent' };
  if (receipt.complete === false || receipt.error) return { reason: deliveryInterruptedMessage, outcome: 'follow-up-failed' };
}
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).trim() || undefined;
const runtimeErrorNames = new Set(['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'EvalError', 'URIError', 'AggregateError']);
const problemCode = (error: unknown) => {
  const code = (error as { details?: { code?: unknown } } | null | undefined)?.details?.code;
  return typeof code === 'string' && code ? code : undefined;
};
const engineSetupCodes = new Set(['HARNESS_UNCONFIGURED', 'HARNESS_NOT_FOUND', 'HARNESS_UNAVAILABLE']);
function memberStartFailure(error: unknown, memberId: string) {
  if (!isVortexError(error)) return error;
  const issues = error.details?.issues;
  const setupIssue = Array.isArray(issues) && issues.some(issue => engineSetupCodes.has(issue?.code));
  return setupIssue || engineSetupCodes.has(problemCode(error) ?? '') ? fallbackSetupRequired({ memberId }) : error;
}
const unrecoverableResumeCodes = new Set(['RECORD_NOT_FOUND', 'SESSION_ROUTE_CHANGED', 'LOCATION_REMOVED', 'NATIVE_MODE_CHANGED']);
const binding = (record: SessionRecord) => record['x-vortex'] as {
  extra?: { systemPrompt?: string }; ownerPluginId?: string; route?: unknown; resolvedTools?: unknown; cwd?: string;
  quotaBucket?: unknown; permissionMode?: unknown;
} | undefined;
const quotaBinding = (quotaScope?: QuotaScopeRef) => ({
  quotaScope, gatewayId: quotaScope?.scope === 'gateway' ? quotaScope.id : undefined,
});
function recordQuotaBinding(record: SessionRecord, quotaScope?: QuotaScopeRef) {
  const { route, quotaBucket } = binding(record) ?? {};
  return quotaBinding(quotaScope ?? quotaScopeForRoute(parseSessionRoute(route), record.harnessId,
    isValidQuotaBucket(quotaBucket) ? quotaBucket : undefined));
}
function resolvedBinding(member: GroupMember, catalog: Catalog) {
  const { identity, harness } = resolveIdentity(catalog.resources, memberRef(member), {}, true);
  const permissionMode = resolveEffectivePermissionMode(member.permissionMode, legacyPermissionIdentity(member, catalog.resources)?.permissionMode);
  return { identity: member.identity, harness: member.harness, harnessId: harness?.id, targetId: harness?.targetId,
    route: resolveSessionRoute(identity), permissionMode };
}
type MemberBinding = ReturnType<typeof resolvedBinding>;
function matchesBinding(record: SessionRecord, current: MemberBinding) {
  return record.identity === current.identity && record.harness === current.harness &&
    record.harnessId === current.harnessId && record.targetId === current.targetId &&
    binding(record)?.permissionMode === current.permissionMode &&
    sameSessionRoute(binding(record)?.route ?? { mode: 'native' }, current.route);
}
const memberPrompt = (identityPrompt: string, group: Group, memberId: string, worktrees?: string, identityName?: string, sandboxEnabled = false) =>
  [identityPrompt, teamPrompt(group, memberId, worktrees, identityName, sandboxEnabled)].filter(Boolean).join('\n\n');
const requireMember = (group: ProjectGroup, memberId: string): ProjectGroupMember => {
  const member = group.members.find(m => m.id === memberId);
  if (!member) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
  return member;
};
const requireEnabledMember = (group: ProjectGroup, memberId: string): ProjectGroupMember => {
  const member = requireMember(group, memberId);
  if (member.disabled === true) {
    throw failedPrecondition('Member is disabled. Re-enable this member before starting.', { code: 'MEMBER_DISABLED', memberId });
  }
  return member;
};
const requireLead = (group: Group, callerId: string, targetId: string) => {
  if (callerId !== group.leadMemberId) throw forbidden('Only the group lead can manage members.');
  if (callerId === targetId) throw invalidArgument('The group lead cannot manage its own session with this tool.');
};

export function mergeSessionMetrics(prev: HarnessSessionMetrics | undefined, patch: HarnessSessionMetrics | undefined) {
  if (!patch) return prev;
  const previous = patch.model && prev?.model && patch.model !== prev.model ? undefined : prev;
  const used = patch.contextUsedTokens ?? previous?.contextUsedTokens;
  const window = patch.contextWindowTokens ?? previous?.contextWindowTokens;
  return {
    model: patch.model ?? prev?.model,
    tokensPerSec: patch.tokensPerSec ?? previous?.tokensPerSec,
    speedBasis: patch.tokensPerSec !== undefined ? patch.speedBasis : previous?.speedBasis,
    contextUsedTokens: used,
    contextWindowTokens: window,
    contextPercent: used !== undefined && window !== undefined && Number.isInteger(window) && window > 0
      ? Math.round(Math.min(1, used / window) * 100)
      : patch.contextPercent ?? previous?.contextPercent,
    updatedAt: patch.updatedAt ?? prev?.updatedAt,
  };
}

export function stripSessionSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics) return;
  const { tokensPerSec: _speed, speedBasis: _basis, ...context } = metrics;
  if (context.contextPercent !== undefined || context.contextUsedTokens !== undefined || context.contextWindowTokens !== undefined) return context;
}

export class Members {
  readonly privateCommands = new PrivateCommands(this);
  private readonly sessions = new Map<string, Opened>();
  private readonly liveBindings = new WeakMap<Opened, MemberBinding>();
  private readonly memberMetrics = new Map<string, HarnessSessionMetrics>();
  private readonly sessionVersions = new Map<string, number>();
  private readonly sessionOwners = new Map<string, string>();
  private readonly closedSessions = new Map<string, EarlySessionClose | undefined>();
  private readonly nonMemberSessions = new Set<string>();
  private readonly problems = new Map<string, SessionProblem>();
  private readonly deliveryErrors = new Map<string, { sessionId: string; reason: string; hard: boolean; recoverableOnMcp?: boolean; attemptId?: string }>();
  private readonly activeSince = new Map<string, string>();
  private readonly directFailures = new Map<string, DirectFailure[]>();
  private readonly directTurns = new Map<string, DirectDispatch>();
  private readonly membersWithQueuedMessages = new Set<string>();
  private readonly directQueueWrites = new Set<Promise<void>>();
  private readonly idleReclaims = new Map<string, { timer?: NodeJS.Timeout }>();
  private readonly intentionalCloses = new Set<string>();
  private readonly autoRecoveries = new Map<string, AutoRecovery>();
  private readonly autoRecoveryRuns = new Map<string, Promise<void>>();
  private readonly lifecycle = new Map<string, { queue: SerialQueue; pending: number }>();
  private readonly sandboxInvalidated = new Set<string>();
  private readonly starting = new Map<string, number>();
  private readonly bindingChanges = new Map<string, 'changing' | 'retry'>();
  private readonly worktrees = new Map<string, { root: string; result: Promise<MemberWorktrees | null>; expiresAt: number }>();
  private readonly cancelHandoffs = new Map<string, Set<CancelHandoff>>();
  private disposed = false;
  private readonly tui: TuiTakeover<Document>;
  private readonly takeoverTargets = new Map<string, TakeoverTarget>();
  readonly workspaceServices: WorkspaceServices;
  constructor(readonly store: GroupStore, readonly host: PluginHostBridge, readonly pluginId: string,
    private readonly liveTurns?: LiveTurnTracker, private readonly quota?: GatewayQuota,
    private readonly onDirectFailure?: (failure: DirectFailure & { workspaceId: string; memberId: string }) => void,
    private readonly takeoverDelivery?: TakeoverDelivery, private readonly logger: Pick<PluginLogger, 'warn'> = console,
    private readonly dataDir = join(store.home, 'data', pluginId),
    private readonly options: { statelessIdleMs?: number;
      onSessionProblem?: (workspaceId: string, memberId: string, active: boolean) => void } = {}) {
    this.workspaceServices = new WorkspaceServices(host, logger);
    const remote = remoteTui(host);
    const target = (key: string) => this.takeoverTargets.get(key)!;
    const changed = (key: string) => this.store.changed(target(key).workspaceId);
    this.tui = new TuiTakeover<Document>({
      isRunning: key => this.tuiRunning(key),
      interruptAndWait: async key => {
        const { workspaceId, memberId, live } = target(key);
        if (live) await this.interrupt({ workspaceId, memberId });
        await waitForHeadlessIdle(() => this.tuiRunning(key));
      },
      canAttach: key => {
        const { capabilities, live } = target(key);
        return remote.requireTakeover(capabilities, live?.id, tuiUnsupported);
      },
      stopHeadless: async key => {
        const { live } = target(key);
        if (live) await this.closeSession(live.id);
        this.forgetSession(key);
      },
      prepare: (key, attach) => {
        const { workspaceId, memberId, title, record, live } = target(key);
        return remote.prepare({ workspaceId, memberId, title, recordId: record.id, ...(attach && { sessionId: live?.id }) }, attach);
      },
      openTerminal: remote.openTerminal, closeTerminal: remote.closeTerminal,
      resumeHeadless: async (key, mode) => {
        const { workspaceId, memberId, record, live } = target(key);
        const { group } = await this.store.project(workspaceId);
        requireEnabledMember(group, memberId);
        if (mode === 'attach' && await remote.canAttach(live?.id)) return;
        if (mode === 'attach' && live) await this.closeSession(live.id);
        const resumed = await this.resume(workspaceId, memberId, record).catch(error => {
          this.recordError(workspaceId, memberId, error);
          throw error;
        });
        this.remember(workspaceId, memberId, resumed);
      },
      changed,
      drainQueue: (key, stopped) => {
        const { workspaceId, memberId } = target(key);
        this.takeoverTargets.delete(key);
        this.store.changed(workspaceId);
        if (!stopped) {
          this.takeoverDelivery?.onIdle?.(workspaceId, memberId);
          this.takeoverDelivery?.kick(workspaceId, memberId);
        }
      },
    });
  }
  call<T>(method: string, params: Document = {}) { return this.host.callCapability<T>('harness.runtime', method, params); }
  key(workspaceId: string, memberId: string) { return workspaceId + '/' + memberId; }
  ownerOf(sessionId: string): { workspaceId: string; memberId: string } | undefined {
    const key = this.sessionOwners.get(sessionId);
    if (!key) return undefined;
    const slash = key.indexOf('/');
    return slash > 0 ? { workspaceId: key.slice(0, slash), memberId: key.slice(slash + 1) } : undefined;
  }
  isChanging(workspaceId: string, memberId: string) {
    const key = this.key(workspaceId, memberId);
    return this.lifecycle.has(key) || this.bindingChanges.has(key);
  }
  isStarting(workspaceId: string, memberId: string) {
    return this.starting.has(this.key(workspaceId, memberId));
  }
  hasProblem(workspaceId: string, memberId: string) {
    const key = this.key(workspaceId, memberId);
    return this.problems.has(key) || this.deliveryErrors.has(key);
  }
  hasDirectTurn(workspaceId: string, memberId: string) {
    return this.directTurns.has(this.key(workspaceId, memberId));
  }
  private clearIdleReclaim(key: string) {
    clearTimeout(this.idleReclaims.get(key)?.timer);
    this.idleReclaims.delete(key);
  }
  async scheduleIdleReclaim(workspaceId: string, memberId: string, sessionId: string) {
    if (this.disposed || !this.isCurrentSession(workspaceId, memberId, sessionId)) return;
    if (this.sandboxNeedsRefresh(workspaceId, memberId)) {
      await this.refreshInvalidatedSandbox(workspaceId, memberId);
      return;
    }
    const key = this.key(workspaceId, memberId);
    this.clearIdleReclaim(key);
    const reclaim: { timer?: NodeJS.Timeout } = {};
    this.idleReclaims.set(key, reclaim);
    const current = () => !this.disposed && this.idleReclaims.get(key) === reclaim && this.isCurrentSession(workspaceId, memberId, sessionId);
    const eligible = (project: Project | undefined) => project && isActiveGroup(project) &&
      project.group.members.some(member => member.id === memberId && !member.disabled && member.memoryMode === 'stateless');
    const clear = () => { if (this.idleReclaims.get(key) === reclaim) this.idleReclaims.delete(key); };
    const failed = (error: unknown) => {
      clear();
      this.logger.warn('Could not reclaim an idle member session.', { workspaceId, memberId, reason: errorMessage(error) });
    };
    await this.store.workspaceGroup(workspaceId).then(project => {
      if (!current() || !eligible(project)) return clear();
      reclaim.timer = setTimeout(() => {
        const ready = () => current() && !this.store.isArchiving(workspaceId) && !this.store.isDeleting(workspaceId) &&
          !this.starting.has(key) && !this.bindingChanges.has(key) && !this.tui.isInTui(key) && !this.directTurns.has(key) &&
          !this.takeoverDelivery?.busy(key) && !this.takeoverDelivery?.rotating?.(workspaceId, memberId);
        void this.change(key, () => this.store.queue.run(workspaceId, async () => {
          const latest = await this.store.workspaceGroup(workspaceId);
          if (!latest || !eligible(latest)) return;
          const queued = await this.store.inspectEvents(latest, log => [...log.queuedDeliveries.values()].some(row => row.to === memberId));
          if (queued) return;
          const direct = await this.readDirectQueue(workspaceId, memberId);
          if (direct?.pending.length || direct?.claimed) return;
          await this.find(workspaceId, memberId, undefined, latest.root);
          const session = this.sessions.get(key);
          if (!session || !ready() || this.deliveryStatus(key, session.id, session.status).state !== 'idle') return;
          await this.closeSession(sessionId);
          this.forgetSession(key);
          this.cancelAutoRecovery(key);
          this.setProblem(key);
          this.setMetrics(key, stripSessionSpeed(session.status.metrics ?? this.memberMetrics.get(key)));
          this.reconcileGroupActivity(workspaceId);
          this.store.changed(workspaceId);
        })).then(clear, failed);
      }, this.options.statelessIdleMs ?? STATELESS_IDLE_MS).unref();
    }).catch(failed);
  }
  captureDirectRuntimeTurn(workspaceId: string, memberId: string, turn: RuntimeTurnObservation) {
    const dispatch = this.directTurns.get(this.key(workspaceId, memberId));
    if (dispatch?.sessionId !== turn.sessionId || dispatch.messageId !== turn.messageId) return false;
    dispatch.runtime = turn;
    return true;
  }
  private beginStarting(workspaceId: string, memberId: string) {
    const key = this.key(workspaceId, memberId);
    const count = this.starting.get(key) ?? 0;
    this.starting.set(key, count + 1);
    if (!count) this.store.changed(workspaceId);
    return () => {
      const remaining = this.starting.get(key)! - 1;
      if (remaining > 0) {
        this.starting.set(key, remaining);
      } else {
        this.starting.delete(key);
        this.store.changed(workspaceId);
      }
    };
  }
  currentSessionId(workspaceId: string, memberId: string, recordId?: string) {
    const session = this.sessions.get(this.key(workspaceId, memberId));
    if (session && !this.closedSessions.has(session.id) && (recordId === undefined || session.recordId === recordId)) return session.id;
  }
  isCurrentSession(workspaceId: string, memberId: string, sessionId: string, recordId?: string) {
    return this.currentSessionId(workspaceId, memberId, recordId) === sessionId;
  }
  canDispatchTo(workspaceId: string, memberId: string, sessionId: string) {
    const failure = this.deliveryErrors.get(this.key(workspaceId, memberId));
    return !this.isChanging(workspaceId, memberId) && this.isCurrentSession(workspaceId, memberId, sessionId)
      && !(failure?.sessionId === sessionId && failure.hard);
  }
  isInTui(workspaceId: string, memberId: string) { return this.tui.isInTui(this.key(workspaceId, memberId)); }
  tuiStatus(workspaceId: string, memberId: string): TuiTakeoverStatus | undefined {
    const key = this.key(workspaceId, memberId), status = this.tui.status(key);
    if (status) return { ...status, recordId: this.takeoverTargets.get(key)!.record.id };
  }
  adapters() { return this.call<AdapterSummary[]>('harness.listAdapters'); }

  async adapterCapabilities(targetId?: string) {
    return targetId === undefined ? undefined : (await this.adapters()).find(row => row.targetId === targetId)?.capabilities;
  }

  async requireInteractiveHarness(targetId: string | undefined, adapters?: readonly AdapterSummary[]) {
    if (!targetId) return;
    if ((adapters ?? await this.adapters()).some(row => row.targetId === targetId && row.capabilities?.dispatchOnly === true))
      throw notSupported('此 Harness 仅支持群聊派发，请选择可等待回复的身份。', { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId });
  }

  async requireInteractiveResource(resource: Identity | Harness) {
    const harnessId = resource.kind === 'harness' ? resource.id : resource.harness;
    if (!harnessId) throw failedPrecondition('请先为该身份配置引擎。', { code: 'HARNESS_UNCONFIGURED' });
    const harness = resource.kind === 'harness' ? resource : await readResource(this.store.home, 'harness', harnessId);
    if (harness.kind === 'harness') await this.requireInteractiveHarness(harness.targetId);
    return resource;
  }
  listSessions() { return this.call<SessionSummary[]>('harness.listSessions'); }

  captureVersions() { return new Map(this.sessionVersions); }

  private bumpVersion(key: string) {
    this.sessionVersions.set(key, (this.sessionVersions.get(key) ?? 0) + 1);
  }

  private versionChanged(key: string, snapshot?: ReadonlyMap<string, number>) {
    return snapshot !== undefined && this.sessionVersions.get(key) !== snapshot.get(key);
  }

  private forgetSession(key: string) {
    this.clearIdleReclaim(key);
    this.sessions.delete(key);
    this.deliveryErrors.delete(key);
    this.bumpVersion(key);
  }

  private rememberClosed(sessionId: string, earlyClose?: EarlySessionClose) {
    this.nonMemberSessions.delete(sessionId);
    if (!this.closedSessions.has(sessionId)) this.closedSessions.set(sessionId, earlyClose);
    if (this.closedSessions.size > 512) {
      const oldest = this.closedSessions.keys().next().value;
      if (oldest) this.closedSessions.delete(oldest);
    }
  }

  private trackSession(key: string, opened: Opened) {
    this.nonMemberSessions.delete(opened.id);
    this.deliveryErrors.delete(key);
    this.sessions.set(key, opened);
    this.bumpVersion(key);
    this.sessionOwners.set(opened.id, key);
    if (this.sessionOwners.size > 512) {
      const activeIds = new Set([...this.sessions.values()].map(session => session.id));
      for (const sid of this.sessionOwners.keys()) {
        if (!activeIds.has(sid)) {
          this.sessionOwners.delete(sid);
          break;
        }
      }
    }
  }

  private markIntentionalClose(sessionId: string) {
    this.liveTurns?.clear(sessionId);
    this.sessionOwners.delete(sessionId);
    this.rememberClosed(sessionId, { intentional: true, normal: true });
    this.intentionalCloses.add(sessionId);
    if (this.intentionalCloses.size > 256) {
      const oldest = this.intentionalCloses.values().next().value;
      if (oldest) this.intentionalCloses.delete(oldest);
    }
  }

  private async closeSession(sessionId: string, rollbackHandoff = false) {
    this.intentionalCloses.add(sessionId);
    if (this.intentionalCloses.size > 256) {
      const oldest = this.intentionalCloses.values().next().value;
      if (oldest) this.intentionalCloses.delete(oldest);
    }
    try {
      await this.call('harness.closeSession', { sessionId, ...(rollbackHandoff && { rollbackHandoff }) });
    } catch (error) {
      if (!isVortexError(error) || error.code !== 'NOT_FOUND') {
        this.intentionalCloses.delete(sessionId);
        throw error;
      }
    }
    this.liveTurns?.clear(sessionId);
    this.sessionOwners.delete(sessionId);
    this.rememberClosed(sessionId, { intentional: true, normal: true });
  }

  isIntentionalClose(sessionId: string) {
    return this.intentionalCloses.has(sessionId) || this.closedSessions.get(sessionId)?.intentional === true;
  }

  private setProblem(key: string, problem?: SessionProblem) {
    const previous = this.problems.get(key);
    if (problem) this.problems.set(key, problem);
    else this.problems.delete(key);
    const actionable = (value?: SessionProblem) => value !== undefined &&
      (value.state === 'error' || !isNormalExitReason(value.reason));
    const active = actionable(problem);
    if (active !== actionable(previous)) {
      const [workspaceId, memberId] = key.split('/');
      this.options.onSessionProblem?.(workspaceId, memberId, active);
    }
    return previous !== undefined;
  }

  private setGroupActivity(workspaceId: string, running: boolean) {
    if (!running) {
      this.activeSince.delete(workspaceId);
      return;
    }
    const since = this.activeSince.get(workspaceId) ?? new Date().toISOString();
    this.activeSince.set(workspaceId, since);
    return since;
  }

  private reconcileGroupActivity(workspaceId: string) {
    const prefix = workspaceId + '/';
    this.setGroupActivity(workspaceId, [...this.sessions].some(([key, session]) =>
      key.startsWith(prefix) && isRunning(session.status.state) && !this.closedSessions.has(session.id)));
  }

  private setMetrics(key: string, metrics: HarnessSessionMetrics | undefined) {
    if (metrics) this.memberMetrics.set(key, metrics);
    else this.memberMetrics.delete(key);
  }

  metricsFor(workspaceId: string, memberId: string, { online, disabled, liveMetrics, sessionId }: {
    online: boolean; disabled: boolean; liveMetrics?: HarnessSessionMetrics; sessionId?: string;
  }) {
    const key = this.key(workspaceId, memberId);
    const tracked = sessionId !== undefined && this.sessions.get(key)?.id === sessionId;
    if (liveMetrics && tracked) this.setMetrics(key, liveMetrics);
    const raw = liveMetrics ?? (sessionId === undefined || tracked ? this.memberMetrics.get(key) : undefined);
    return online && !disabled ? raw : stripSessionSpeed(raw);
  }

  forgetWorkspaceMetrics(workspaceId: string) {
    const prefix = workspaceId + '/';
    for (const key of this.memberMetrics.keys()) if (key.startsWith(prefix)) this.memberMetrics.delete(key);
  }

  markDeliveryError(workspaceId: string, memberId: string, sessionId: string, reason: string, hard = false, recoverableOnMcp?: boolean, attemptId?: string) {
    const key = this.key(workspaceId, memberId), current = this.sessions.get(key);
    if (!current || current.id !== sessionId || this.closedSessions.has(sessionId)) return;
    const previous = this.deliveryErrors.get(key);
    if (previous?.sessionId === sessionId && previous.hard &&
      (!hard || (!previous.recoverableOnMcp && recoverableOnMcp))) return;
    this.deliveryErrors.set(key, { sessionId, reason, hard, recoverableOnMcp, attemptId });
    this.setProblem(key, { state: 'error', reason });
    this.bumpVersion(key);
    this.reconcileGroupActivity(workspaceId);
    this.store.changed(workspaceId);
  }

  clearSoftDeliveryError(workspaceId: string, memberId: string, sessionId: string, onMcp = false, attemptId?: string) {
    const key = this.key(workspaceId, memberId), failure = this.deliveryErrors.get(key);
    if (failure?.sessionId !== sessionId || !this.isCurrentSession(workspaceId, memberId, sessionId)
      || (failure.hard && !(onMcp && failure.recoverableOnMcp))
      || (attemptId && failure.attemptId !== attemptId)) return;
    this.deliveryErrors.delete(key);
    this.setProblem(key);
    this.bumpVersion(key);
    this.reconcileGroupActivity(workspaceId);
    this.store.changed(workspaceId);
  }

  private deliveryStatus(key: string, sessionId: string, status: HarnessSessionStatus): HarnessSessionStatus {
    const failure = this.deliveryErrors.get(key);
    return failure?.sessionId === sessionId && (failure.hard || status.state === 'idle' || status.state === 'starting')
      ? { ...status, state: 'error', reason: failure.reason } : status;
  }

  onSessionEvent(payload: { sessionId?: string; event?: MemberSessionEvent }) {
    const { sessionId, event } = payload;
    if (!sessionId || !event) return;
    const closed = event.type === 'session-closed';
    const interrupted = event.type === 'turn-cancelled' ||
      (event.type === 'turn-failed' && runtimeTurnInterrupted(event.error)) ||
      (event.type === 'turn-completed' && runtimeTurnInterrupted(event.result.error));
    if (closed) this.liveTurns?.excludeGroupTurn(sessionId);
    else if (event.type === 'turn-failed' || event.type === 'turn-cancelled') this.liveTurns?.excludeGroupTurn(sessionId, event.messageId);
    const intentional = closed && this.intentionalCloses.delete(sessionId);
    const key = this.sessionOwners.get(sessionId);
    if (closed) {
      this.rememberClosed(sessionId, key && !intentional ? undefined
        : { intentional, normal: isNormalExitReason(event.reason), reason: event.reason });
      this.sessionOwners.delete(sessionId);
    }
    if (!key) return;
    const current = this.sessions.get(key);
    if (current && current.id !== sessionId) return;
    const [workspaceId, memberId] = key.split('/');
    if (closed) {
      void this.change(key, () => this.cancelDirectQueue(workspaceId, memberId, sessionId)).catch(error => this.logDirectQueueError(error));
    } else if (event.type === 'turn-completed') {
      this.kickDirectQueue(workspaceId, memberId, { sessionId, messageId: event.result.messageId, issue: directReceiptIssue(event.result) });
    } else if (event.type === 'turn-failed' || event.type === 'turn-cancelled') {
      this.kickDirectQueue(workspaceId, memberId, { sessionId, messageId: event.messageId,
        ...(interrupted ? {} : { issue: { reason: deliveryInterruptedMessage, outcome: 'follow-up-failed' } }) });
    }
    if (event.type === 'commands' && current) {
      const { workspaceId, memberId } = this.ownerOf(sessionId)!;
      void this.store.project(workspaceId).then(({ root, group }) => {
        const member = group.members.find(row => row.id === memberId);
        if (!member) return;
        this.privateCommands.remember(current.targetId, resolve(root, member.cwd ?? '.'), event.commands);
        this.store.changed(workspaceId);
      }).catch(() => undefined);
    }
    const hard = this.deliveryErrors.get(key)?.hard;
    const recovered = (closed || (!hard && (interrupted || event.type === 'turn-started' || event.type === 'turn-completed'))) && this.deliveryErrors.delete(key);
    if (recovered && !closed) this.setProblem(key);
    if (event.type === 'metrics' || event.type === 'async-reply' || event.type === 'turn-completed' || event.type === 'turn-failed' || closed) {
      const prev = this.memberMetrics.get(key) ?? current?.status.metrics;
      const patch = event.type === 'metrics' ? event.metrics
        : event.type === 'async-reply' ? event.metrics
        : event.type === 'turn-completed' && !event.result.error ? event.result.metrics : undefined;
      if (event.type === 'async-reply' && patch === undefined) return;
      const merged = event.type === 'metrics' && event.resetContext ? patch : mergeSessionMetrics(prev, patch);
      const metrics = event.type === 'metrics' || patch?.tokensPerSec !== undefined ? merged : stripSessionSpeed(merged);
      this.setMetrics(key, metrics);
      if (current && !closed) current.status = { ...current.status, metrics };
      if (event.type === 'metrics' || event.type === 'async-reply') return;
    }
    if (closed) {
      this.forgetSession(key);
      this.setProblem(key, intentional ? undefined : { state: 'exited', reason: event.reason });
      if (intentional || isNormalExitReason(event.reason)) this.cancelAutoRecovery(key);
      else this.scheduleAutoRecovery(workspaceId, memberId);
    } else if (current && event.type === 'turn-started') {
      current.status = { ...current.status, state: 'running', reason: undefined };
      if (!hard) this.setProblem(key);
    } else if (current && event.type === 'turn-failed' && !interrupted) {
      current.status = { ...current.status, state: 'error', reason: event.error };
    } else if (current && (event.type === 'turn-completed' || interrupted)) {
      current.status = { ...current.status, state: 'idle', reason: undefined };
    } else return;
    if (!closed) this.bumpVersion(key);
    this.reconcileGroupActivity(workspaceId);
    if ((event.type === 'turn-completed' || interrupted) &&
        !this.directTurns.has(key) && !this.takeoverDelivery?.busy(key))
      void this.scheduleIdleReclaim(workspaceId, memberId, sessionId);
    if (interrupted) this.takeoverDelivery?.kick(workspaceId, memberId);
    if (recovered || (closed && !intentional)) this.store.changed(workspaceId);
  }

  private async backfillSessions(
    groups: readonly Pick<Project, 'workspaceId' | 'root' | 'group'>[],
    liveSessions: readonly SessionSummary[], unaccounted: Set<string>, versionSnapshot?: ReadonlyMap<string, number>,
  ) {
    const candidates = liveSessions.filter(({ id }) => !this.closedSessions.has(id));
    for (const { workspaceId, root, group } of groups) {
      for (const { id, disabled } of group.members) {
        if (!unaccounted.size) return;
        const key = this.key(workspaceId, id);
        if (disabled === true || this.sessions.has(key)) continue;
        try {
          const record = await this.currentRecord(root, id);
          if (!record?.nativeSessionId) continue;
          const matches = candidates.filter(session =>
            session.targetId === record.targetId && session.nativeSessionId === record.nativeSessionId);
          if (matches.length > 1) {
            for (const match of matches) unaccounted.delete(match.id);
            continue;
          }
          const [match] = matches;
          if (!match || !unaccounted.delete(match.id) || this.sessions.has(key) || this.closedSessions.has(match.id) ||
            this.versionChanged(key, versionSnapshot) || this.isOpeningAutoRecovery(key)) continue;
          this.trackSession(key, { ...match, recordId: record.id, ...recordQuotaBinding(record), warnings: [] });
        } catch { /* An unreadable index does not stop the remaining member lookups. */ }
      }
    }
    for (const sessionId of unaccounted) {
      if (this.closedSessions.has(sessionId) || this.sessionOwners.has(sessionId)) continue;
      this.nonMemberSessions.add(sessionId);
      if (this.nonMemberSessions.size > 512) {
        const oldest = this.nonMemberSessions.values().next().value;
        if (oldest !== undefined) this.nonMemberSessions.delete(oldest);
      }
    }
  }

  async summarizeGroups(
    groups: readonly Pick<Project, 'workspaceId' | 'root' | 'group'>[],
    liveSessions: readonly SessionSummary[] | undefined,
    versionSnapshot?: ReadonlyMap<string, number>,
  ) {
    if (liveSessions?.length) {
      const trackedIds = new Set([...this.sessions.values()].map(({ id }) => id));
      const unaccounted = new Set(liveSessions.filter(({ id, nativeSessionId }) =>
        nativeSessionId && !trackedIds.has(id) && !this.closedSessions.has(id) && !this.nonMemberSessions.has(id))
        .map(({ id }) => id));
      if (unaccounted.size) await this.backfillSessions(groups, liveSessions, unaccounted, versionSnapshot);
    }
    const liveById = liveSessions && new Map(liveSessions.filter(session => !this.closedSessions.has(session.id)).map(session => [session.id, session.status]));
    const summaries = new Map<string, GroupSessionSummary>();
    for (const { workspaceId, group } of groups) {
      let runningCount = 0, onlineCount = 0, errorCount = 0;
      const activeMembers: GroupActiveMemberSummary[] = [];
      for (const { id, disabled, name, overrideName, role, identity, harness } of group.members) {
        if (disabled === true) continue;
        const key = this.key(workspaceId, id), session = this.sessions.get(key);
        const sampled = session && (liveById === undefined || this.versionChanged(key, versionSnapshot)
          ? session.status : liveById.get(session.id));
        const live = session && sampled && this.deliveryStatus(key, session.id, sampled);
        const state = this.isInTui(workspaceId, id) ? 'running'
          : live?.state ?? (this.starting.has(key) ? 'starting' : this.problems.get(key)?.state ?? (session ? 'exited' : undefined));
        if (session && sampled) session.status = sampled;
        if (isRunning(state)) runningCount++;
        if (isOnline(state)) onlineCount++;
        const abnormal = state === 'error' || state === 'exited' || state === 'unknown';
        if (abnormal) errorCount++;
        if (state === 'running' || state === 'starting' || abnormal) {
          activeMembers.push({ memberId: id, name: overrideName?.trim() || name, state,
            ...(role && { role }), ...(identity && { identity }), ...(harness && { harness }) });
        }
      }
      const activeSince = this.setGroupActivity(workspaceId, runningCount > 0);
      summaries.set(workspaceId, { runningCount, onlineCount, errorCount, ...(activeSince && { activeSince }),
        ...(activeMembers.length > 0 && { activeMembers }) });
    }
    return summaries;
  }

  async stoppableMemberIds(workspaceId: string, group: ProjectGroup, onFailure: (memberId: string, error: unknown) => void,
    onEnumerationFailure?: (error: unknown) => void) {
    const versions = this.captureVersions();
    let sessions: SessionSummary[];
    try { sessions = await this.listSessions(); }
    catch (error) {
      if (!onEnumerationFailure) throw error;
      onEnumerationFailure(error);
      const ownedKeys = new Set(this.sessionOwners.values());
      return group.members.filter(({ id, fallbackRun }) => {
        const key = this.key(workspaceId, id);
        if (ownedKeys.has(key) || fallbackRun?.stopped || this.isInTui(workspaceId, id) || this.isStarting(workspaceId, id) ||
            this.lifecycle.has(key)) return true;
        onFailure(id, error);
        return false;
      }).map(member => member.id);
    }
    const { root } = await this.store.location(workspaceId);
    const members = await Promise.all(group.members.map(async ({ id, fallbackRun }) => {
      if (fallbackRun?.stopped || this.isInTui(workspaceId, id) || this.isStarting(workspaceId, id) ||
          this.isChanging(workspaceId, id) || this.hasProblem(workspaceId, id)) return id;
      try {
        const session = await this.findSession(workspaceId, id, sessions, root, versions);
        if (session || this.hasProblem(workspaceId, id) || this.isChanging(workspaceId, id) || this.isStarting(workspaceId, id)) return id;
      } catch (error) {
        onFailure(id, error);
      }
    }));
    return members.filter(id => id !== undefined);
  }

  clearWorkspaceProblems(workspaceId: string, preserve: ReadonlySet<string>) {
    const prefix = workspaceId + '/';
    let changed = false;
    for (const key of new Set([...this.problems.keys(), ...this.deliveryErrors.keys(), ...this.autoRecoveries.keys()])) {
      if (!key.startsWith(prefix)) continue;
      const memberId = key.slice(prefix.length);
      if (preserve.has(memberId) || this.currentSessionId(workspaceId, memberId)) continue;
      if (this.setProblem(key)) changed = true;
      if (this.deliveryErrors.delete(key)) changed = true;
      this.cancelAutoRecovery(key);
    }
    const activeSince = this.activeSince.get(workspaceId);
    this.reconcileGroupActivity(workspaceId);
    if (changed || activeSince !== this.activeSince.get(workspaceId)) this.store.changed(workspaceId);
  }

  markStopFailure(workspaceId: string, memberId: string, reason: string) {
    if (this.hasProblem(workspaceId, memberId)) return;
    const sessionId = this.currentSessionId(workspaceId, memberId);
    if (sessionId) this.markDeliveryError(workspaceId, memberId, sessionId, reason, true);
    else this.recordError(workspaceId, memberId, new Error(reason));
  }

  invalidateWorktrees(workspaceId?: string) {
    if (workspaceId === undefined) this.worktrees.clear();
    else this.worktrees.delete(workspaceId);
  }

  sandboxNeedsRefresh(workspaceId: string, memberId: string) {
    return this.sandboxInvalidated.has(this.key(workspaceId, memberId));
  }

  async invalidateWorkspaceSandbox(workspaceId: string, memberIds?: readonly string[]) {
    const ids = memberIds ?? (await this.store.project(workspaceId)).group.members.map(row => row.id);
    for (const memberId of ids) this.sandboxInvalidated.add(this.key(workspaceId, memberId));
    await Promise.all(ids.map(memberId => this.refreshInvalidatedSandbox(workspaceId, memberId)));
  }

  private async closeInvalidatedSandbox(key: string, session: Opened | undefined) {
    if (!this.sandboxInvalidated.has(key)) return false;
    if (session && (session.status.state !== 'idle' || this.directTurns.has(key) ||
        this.takeoverDelivery?.busy(key) || this.tui.isInTui(key))) return false;
    if (session) {
      await this.closeSession(session.id);
      this.forgetSession(key);
    }
    this.sandboxInvalidated.delete(key);
    return Boolean(session);
  }

  async refreshInvalidatedSandbox(workspaceId: string, memberId: string) {
    const key = this.key(workspaceId, memberId);
    if (!this.sandboxInvalidated.has(key) || this.disposed) return;
    try {
      const closed = await this.change(key, async () => this.closeInvalidatedSandbox(key, await this.find(workspaceId, memberId)));
      if (!closed) return;
      const project = await this.store.workspaceGroup(workspaceId);
      if (!project || !isActiveGroup(project)) return;
      const hasQueuedDelivery = (current: Project) =>
        this.store.inspectEvents(current, log => [...log.queuedDeliveries.values()].some(row => row.to === memberId));
      if (await hasQueuedDelivery(project)) {
        await this.start({ workspaceId, memberId }, { allowRuntimeUnlock: false, retryBinding: true, validateWake: async current => {
          if (this.disposed || !isActiveGroup(current) || !await hasQueuedDelivery(current)) throw memberWakeCancelled;
        } });
      }
      this.store.changed(workspaceId);
      this.takeoverDelivery?.kick(workspaceId, memberId);
    } catch (error) {
      if (error !== memberWakeCancelled)
        this.logger.warn('Could not refresh a member sandbox.', { workspaceId, memberId, reason: errorMessage(error) });
    }
  }

  loadMemberWorktrees(workspaceId: string, root: string) {
    const cached = this.worktrees.get(workspaceId);
    if (cached?.root === root && cached.expiresAt > performance.now()) return cached.result;

    const result = this.readMemberWorktrees(workspaceId, root);
    const entry = { root, result, expiresAt: Infinity };
    this.worktrees.set(workspaceId, entry);
    void result.then(() => { entry.expiresAt = performance.now() + 5_000; });
    return result;
  }

  private async readMemberWorktrees(workspaceId: string, root: string) {
    try {
      const rows = await listWorkspaceWorktrees(this.host, { workspaceId, root });
      const byMember: MemberWorktrees = Object.create(null);
      for (const { memberId, repoId, branch, path } of rows) {
        (byMember[memberId] ??= []).push({ repoId, branch, path, relativePath: relative(root, path).split(sep).join('/') });
      }
      return byMember;
    } catch { return null; }
  }

  private async change<T>(key: string, work: () => Promise<T>): Promise<T> {
    const lane = this.lifecycle.get(key) ?? { queue: new SerialQueue(), pending: 0 };
    this.lifecycle.set(key, lane);
    lane.pending++;
    try { return await lane.queue.run(work); }
    finally { if (--lane.pending === 0) this.lifecycle.delete(key); }
  }

  private async requireFallbackBeforeStart(workspaceId: string, memberId: string, guards?: FallbackStartGuards) {
    if (await this.takeoverDelivery?.fallbackBeforeStart?.(workspaceId, memberId, guards)) {
      const project = await this.store.workspaceGroup(workspaceId);
      const member = project?.group.members.find(row => row.id === memberId);
      if (member?.fallbackRun?.stopped && member.fallbackRun.originRuntimeFault) {
        const catalog = await readCatalog(this.store.home, ['identity', 'harness', 'gateway']);
        const session = this.sessions.get(this.key(workspaceId, memberId));
        if (!await scopedExhausted(this.quota, memberRef(member), catalog, session))
          throw runtimeFaultPrecondition(member.fallbackRun.originRuntimeFault, memberId);
      }
      throw failedPrecondition('该成员额度已耗尽，暂无可用备选身份。', { code: 'QUOTA_EXHAUSTED', memberId });
    }
  }

  private async changeWithColdFallback<T>(workspaceId: string, memberId: string,
    work: (beforeColdStart?: BeforeColdStart, commitOriginRestore?: () => Promise<void>) => Promise<T>,
    validateColdStart: ValidateColdStart = () => {}, allowRuntimeUnlock = false) {
    const key = this.key(workspaceId, memberId);
    const beforeColdStart: BeforeColdStart | undefined = this.takeoverDelivery?.fallbackBeforeStart && (member => {
      if (member.fallbackIdentities?.length || member.fallbackOrigin || member.fallbackRun?.stopped) throw prepareColdFallback;
    });
    try { return await this.change(key, () => work(beforeColdStart)); }
    catch (error) { if (error !== prepareColdFallback) throw error; }
    // The fallback transition acquires the member queue before the original operation continues.
    const run = (commitOriginRestore?: () => Promise<void>) => this.change(key, () => work(undefined, commitOriginRestore));
    let restored: { result: T } | undefined;
    await this.requireFallbackBeforeStart(workspaceId, memberId, { validateColdStart, allowRuntimeUnlock,
      openRestoredOrigin: allowRuntimeUnlock ? async commit => { restored = { result: await run(commit) }; } : undefined,
    });
    return restored ? restored.result : run();
  }

  private cancelAutoRecovery(key: string) {
    const state = this.autoRecoveries.get(key);
    if (!state) return;
    clearTimeout(state.timer);
    clearTimeout(state.stableTimer);
    this.autoRecoveries.delete(key);
  }

  async cancelWorkspaceAutoRecoveries(workspaceId: string) {
    const prefix = workspaceId + '/';
    for (const key of this.autoRecoveries.keys()) {
      if (key.startsWith(prefix)) this.cancelAutoRecovery(key);
    }
    await Promise.allSettled([...this.autoRecoveryRuns].filter(([key]) => key.startsWith(prefix)).map(([, run]) => run));
  }

  private scheduleAutoRecovery(workspaceId: string, memberId: string) {
    if (this.disposed) return;
    const key = this.key(workspaceId, memberId);
    const state: AutoRecovery = this.autoRecoveries.get(key) ?? { attempts: 0 };
    if (state.timer) return;
    clearTimeout(state.stableTimer);
    state.stableTimer = undefined;
    if (state.attempts >= AUTO_RECOVER_DELAYS_MS.length) {
      this.logger.warn('Member automatic recovery attempts exhausted.', { workspaceId, memberId, attempts: state.attempts });
      return;
    }
    state.timer = setTimeout(() => {
      const run = this.change(key, () => this.runAutoRecovery(workspaceId, memberId, key, state)).then(recovered => {
        if (recovered && this.autoRecoveries.get(key) === state) this.takeoverDelivery?.kick(workspaceId, memberId);
      }).catch(error => this.logger.warn('Member automatic recovery failed.', { workspaceId, memberId, reason: errorMessage(error) }))
        .finally(() => { if (this.autoRecoveryRuns.get(key) === run) this.autoRecoveryRuns.delete(key); });
      this.autoRecoveryRuns.set(key, run);
    }, AUTO_RECOVER_DELAYS_MS[state.attempts++]).unref();
    this.autoRecoveries.set(key, state);
  }

  private isOpeningAutoRecovery(key: string) {
    return this.autoRecoveryRuns.has(key) && this.starting.has(key);
  }

  private canAutoRecover(workspaceId: string, memberId: string, key: string, state: AutoRecovery) {
    return !this.disposed && this.autoRecoveries.get(key) === state &&
      !this.store.isDeleting(workspaceId) && !this.store.isArchiving(workspaceId) &&
      !this.tui.isInTui(key) && !this.bindingChanges.has(key) && !this.takeoverDelivery?.rotating?.(workspaceId, memberId) &&
      this.problems.get(key)?.state === 'exited';
  }

  private requireAutoRecoveryTarget(workspaceId: string, memberId: string, project: Project | undefined, state: AutoRecovery) {
    const member = project?.group.members.find(row => row.id === memberId);
    if (!project || project.workspaceArchived || (project.group.lifecycle ?? 'active') !== 'active' ||
        !member || member.disabled === true || member.fallbackRun?.stopped ||
        !this.canAutoRecover(workspaceId, memberId, this.key(workspaceId, memberId), state)) {
      throw failedPrecondition('Member is no longer eligible for automatic recovery.');
    }
    return { project, member };
  }

  private async runAutoRecovery(workspaceId: string, memberId: string, key: string, state: AutoRecovery) {
    if (this.autoRecoveries.get(key) !== state) return;
    state.timer = undefined;
    if (this.store.isArchiving(workspaceId)) {
      state.attempts--;
      this.scheduleAutoRecovery(workspaceId, memberId);
      return;
    }
    if (!this.canAutoRecover(workspaceId, memberId, key, state)) {
      this.cancelAutoRecovery(key);
      return;
    }
    const previousProblem = this.problems.get(key);
    let opened: Opened;
    try {
      opened = await this.ensureStarted(workspaceId, memberId, key, { recovery: state });
    } catch (error) {
      if (this.autoRecoveries.get(key) !== state) return;
      if (isVortexError(error) && permanentRecoveryErrors.has(error.code)) {
        this.cancelAutoRecovery(key);
      } else {
        // An early close can record a status reason before startup rejects.
        const recordedProblem = this.problems.get(key);
        const reason = recordedProblem !== previousProblem ? recordedProblem?.reason?.trim() : undefined;
        this.setProblem(key, { state: 'exited', reason: reason || this.problemReason(workspaceId, memberId, error) });
        this.scheduleAutoRecovery(workspaceId, memberId);
        this.store.changed(workspaceId);
      }
      return;
    }
    if (this.autoRecoveries.get(key) !== state || state.timer || this.problems.has(key)) return;
    state.stableTimer = setTimeout(() => {
      state.stableTimer = undefined;
      const current = this.sessions.get(key);
      if (this.autoRecoveries.get(key) === state && current?.id === opened.id &&
          isOnline(current.status.state) && !this.problems.has(key)) this.autoRecoveries.delete(key);
    }, AUTO_RECOVER_STABLE_MS).unref();
    return true;
  }

  private async currentRecord(root: string, memberId: string) {
    const index = await readSessionIndex(root, memberId);
    return index?.records.find(record => record.id === index.current);
  }

  async ownedRecords(root: string, memberId: string) {
    const index = await readSessionIndex(root, memberId);
    return { current: index?.current, records: index?.records.filter(record => binding(record)?.ownerPluginId === this.pluginId) ?? [] };
  }

  private async authorBinding({ workspaceId, root }: Project, memberId: string, recordId: string) {
    const known = this.sessions.get(this.key(workspaceId, memberId));
    const live = known?.recordId === recordId ? this.liveBindings.get(known) : undefined;
    const record = live ?? (await this.ownedRecords(root, memberId).catch(() => undefined))?.records.find(row => row.id === recordId);
    if (!record) return;
    const { identity, harnessId, targetId } = record;
    return { identity, harnessId, targetId };
  }

  async authorSnapshot(project: Project, memberId: string, recordId: string): Promise<AuthorSnapshot> {
    const member = requireMember(project.group, memberId);
    const binding = await this.authorBinding(project, memberId, recordId);
    const avatar = member.fallbackOrigin ? undefined : snapshotAvatar(member.overrideAvatar);
    const identityName = (member.overrideName?.trim() || member.name).includes('{identity}')
      ? resolveMemberIdentityName(binding ? { identity: binding.identity, harness: binding.harnessId } : member,
        (await readCatalog(this.store.home, ['identity', 'harness'])).resources) : undefined;
    return { name: memberDisplayName(member, identityName), ...binding, ...(avatar && { avatar }) };
  }

  async find(workspaceId: string, memberId: string, liveSessions?: SessionSummary[], root?: string,
    versionSnapshot?: ReadonlyMap<string, number>): Promise<Opened | undefined> {
    const session = await this.findSession(workspaceId, memberId, liveSessions, root, versionSnapshot);
    if (session) return { ...session, status: this.deliveryStatus(this.key(workspaceId, memberId), session.id, session.status) };
  }

  private async findSession(workspaceId: string, memberId: string, liveSessions?: SessionSummary[], root?: string,
    versionSnapshot?: ReadonlyMap<string, number>): Promise<Opened | undefined> {
    const key = this.key(workspaceId, memberId);
    const sampledVersion = versionSnapshot ? versionSnapshot.get(key) : this.sessionVersions.get(key);
    const rawSessions = liveSessions ?? await this.listSessions();
    const known = this.sessions.get(key);
    if (this.sessionVersions.get(key) !== sampledVersion) return known;
    const sessions = rawSessions.filter(s => !this.closedSessions.has(s.id));
    if (known) {
      // The runtime ID is available before the native session is indexed.
      const live = sessions.find(s => s.id === known.id);
      if (live) {
        known.status = live.status;
        this.bumpVersion(key);
        return { ...known, ...live };
      }
      this.forgetSession(key);
      if (!this.intentionalCloses.has(known.id) && !this.closedSessions.has(known.id) &&
          this.problems.get(key)?.state !== 'exited') {
        this.setProblem(key, { state: 'exited', reason: '会话意外退出' });
        this.scheduleAutoRecovery(workspaceId, memberId);
      }
    }
    if (!sessions.length) return;
    const version = this.sessionVersions.get(key);
    const record = await this.currentRecord(root ?? (await this.store.location(workspaceId)).root, memberId);
    if (this.sessionVersions.get(key) !== version) return this.sessions.get(key);
    if (!record) return;
    const matches = sessions.filter(s => !this.closedSessions.has(s.id) && s.targetId === record.targetId && s.nativeSessionId === record.nativeSessionId);
    if (matches.length > 1) throw failedPrecondition('Multiple sessions match this member record.');
    if (!matches.length || this.isOpeningAutoRecovery(key)) return;
    const opened = { ...matches[0], recordId: record.id, ...recordQuotaBinding(record), warnings: [] };
    this.trackSession(key, opened); return opened;
  }
  async start(p: Document, { announceColdStart = false, validateWake, allowRuntimeUnlock = !validateWake, retryBinding = !validateWake }: {
    announceColdStart?: boolean; validateWake?: ValidateColdStart; allowRuntimeUnlock?: boolean; retryBinding?: boolean;
  } = {}): Promise<Opened> {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId), key = this.key(workspaceId, memberId);
    this.cancelAutoRecovery(key);
    const finish = announceColdStart ? this.beginStarting(workspaceId, memberId) : undefined;
    try {
      if (retryBinding && this.bindingChanges.get(key) === 'retry')
        await this.rebind(workspaceId, memberId, { startIfStopped: true, validateWake });
      const run = (commitOriginRestore?: () => Promise<void>) =>
        this.change(key, () => this.ensureStarted(workspaceId, memberId, key, { validateWake, allowRuntimeUnlock, commitOriginRestore }));
      let restored: Opened | undefined;
      await this.requireFallbackBeforeStart(workspaceId, memberId, { validateColdStart: validateWake, validateWake, allowRuntimeUnlock,
        openRestoredOrigin: allowRuntimeUnlock ? async commit => { restored = await run(commit); } : undefined,
      });
      return restored ?? await run();
    } finally {
      finish?.();
    }
  }

  private async ensureStarted(workspaceId: string, memberId: string, key: string,
    { recovery, beforeColdStart, validateWake, allowRuntimeUnlock = false, commitOriginRestore }: {
      recovery?: AutoRecovery; beforeColdStart?: BeforeColdStart; validateWake?: ValidateColdStart; allowRuntimeUnlock?: boolean;
      commitOriginRestore?: () => Promise<void>;
    } = {}) {
    if (this.bindingChanges.has(key)) throw busy('请先完成成员身份切换。');
    if (this.tui.isInTui(key)) throw busy('Member is in TUI takeover.');
    this.store.requireGroupAvailable(workspaceId);
    const project = await this.store.project(workspaceId), member = requireEnabledMember(project.group, memberId);
    if (validateWake) await validateWake(project);
    if (project.workspaceArchived) throw failedPrecondition('请先恢复已归档的工作区。');
    if (recovery) this.requireAutoRecoveryTarget(workspaceId, memberId, project, recovery);
    let existing = await this.find(workspaceId, memberId, undefined, project.root);
    if (await this.closeInvalidatedSandbox(key, existing)) existing = undefined;
    const cold = isColdSession(existing);
    if (cold && !recovery) this.cancelAutoRecovery(key);
    if (!recovery && (cold || member.fallbackRun?.stopped)) beforeColdStart?.(member);
    const current = recovery
      ? this.requireAutoRecoveryTarget(workspaceId, memberId, await this.store.workspaceGroup(workspaceId), recovery)
      : { project, member };
    let opened: Opened;
    if (existing && !cold) {
      if (recovery) this.cancelAutoRecovery(key);
      this.setProblem(key);
      opened = existing;
    } else {
      if (existing) {
        await this.closeSession(existing.id);
        this.forgetSession(key);
      }
      const finish = this.beginStarting(workspaceId, memberId);
      try { opened = await this.open(current.project, current.member, current.member.memoryMode === 'stateless', undefined, { recovery, beforeOpen: validateWake }); }
      finally { finish(); }
    }
    const clearOriginFault = allowRuntimeUnlock && (member.fallbackRun?.stopped || !member.fallbackOrigin);
    if (commitOriginRestore) await this.completeOriginOpen(key, opened, commitOriginRestore);
    else if (member.fallbackRun?.stopped || (clearOriginFault && member.fallbackRun?.originRuntimeFault))
      await this.clearQuotaStop(workspaceId, memberId, clearOriginFault);
    return opened;
  }

  async directSend({ workspaceId, memberId, text, commandMode }: {
    workspaceId: string; memberId: string; text: string; commandMode?: PrivateCommandMode;
  }) {
    const key = this.key(workspaceId, memberId), messageId = randomUUID();
    const command = privateSendCommand(text, commandMode);
    if (command) {
      if (this.isChanging(workspaceId, memberId)) throw busy('成员会话正在变更。');
      const cancellations = command.name === 'handoff' ? new Set<CancelHandoff>() : undefined;
      if (cancellations) this.cancelHandoffs.set(key, cancellations);
      const requireCurrentHandoff = () => {
        if (this.disposed || this.bindingChanges.has(key) || (cancellations && this.cancelHandoffs.get(key) !== cancellations))
          throw failedPrecondition('成员会话已停止，交接摘要已取消。');
      };
      try {
        return await this.changeWithColdFallback(workspaceId, memberId, async beforeColdStart => {
          if (this.tui.isInTui(key) || this.takeoverDelivery?.busy(key) || this.takeoverDelivery?.rotating?.(workspaceId, memberId))
            throw busy('请等待成员会话空闲后执行命令。');
          const project = await this.store.project(workspaceId);
          const member = requireEnabledMember(project.group, memberId);
          const catalog = await readCatalog(this.store.home, ['identity', 'harness', 'gateway']);
          const { identity, harness } = resolveIdentity(catalog.resources, memberRef(member));
          const active = await this.find(workspaceId, memberId, undefined, project.root);
          if (active && member.fallbackRun?.stopped) beforeColdStart?.(member);
          const cwd = resolve(project.root, member.cwd ?? '.');
          const snapshot = await this.privateCommands.snapshot(active?.targetId ?? harness?.targetId, cwd, active?.status,
            resolveSessionRoute(identity).mode === 'native');
          const input = { mode: commandMode };
          let policy = this.privateCommands.select(command, 'member', input, snapshot);
          if (policy.kind === 'local' && !active) throw failedPrecondition('请先启动已有成员会话再换代。');
          const session = active ?? await this.ensureStarted(workspaceId, memberId, key, { beforeColdStart });
          const status = await this.privateCommands.idle(session.id, session.status);
          if (policy.kind === 'local') {
            requireCurrentHandoff();
            const summary = await privateHandoffSummary(this, session.id, command.args, { cancellations });
            requireCurrentHandoff();
            const next = await this.open(project, member, true, catalog, {
              handoff: { previous: session, prompt: handoffPrompt(summary), requireCurrent: requireCurrentHandoff },
            });
            return { sent: true as const, mode: 'send' as const, sessionId: next.id, messageId,
              commandResult: { kind: 'handoff' as const, command: '/handoff', text: summary, recordId: next.recordId,
                previousRecordId: session.recordId, metrics: next.status.metrics } };
          }
          if (!active) policy = this.privateCommands.select(command, 'member', input, await this.privateCommands.withStatus(snapshot, cwd, status));
          const commandResult = await this.privateCommands.run(session, command, policy);
          return { sent: true as const, mode: 'send' as const, sessionId: session.id, messageId, commandResult };
        });
      } finally {
        if (cancellations && this.cancelHandoffs.get(key) === cancellations) this.cancelHandoffs.delete(key);
        this.store.changed(workspaceId);
        this.takeoverDelivery?.kick(workspaceId, memberId);
      }
    }
    if (commandMode === 'text') text = plainCommandText(text);
    const message: DirectMessage = { messageId, text, createdAt: new Date().toISOString() };
    const result = await this.changeWithColdFallback(workspaceId, memberId, async beforeColdStart => {
      if (this.takeoverDelivery?.rotating?.(workspaceId, memberId)) throw busy('Member is rotating its session.');
      const session = await this.ensureStarted(workspaceId, memberId, key, { beforeColdStart });
      const saved = await this.readDirectQueue(workspaceId, memberId);
      if (saved && saved.sessionId !== session.id) await this.cancelDirectQueue(workspaceId, memberId);
      const queue: DirectQueue = saved?.sessionId === session.id ? saved : { sessionId: session.id, pending: [] };
      const waiting = queue.pending.length > 0 || Boolean(queue.claimed);
      const steer = !waiting && session.status.state === 'running' &&
        (await this.adapters()).some(a => a.targetId === session.targetId && a.capabilities?.steer === true);
      this.store.requireGroupAvailable(workspaceId);
      if (this.bindingChanges.has(key)) throw busy('请先完成成员身份切换。');
      if (steer) {
        this.liveTurns?.excludeGroupTurn(session.id);
        const receipt = await this.call<HarnessSteerResult>('harness.steer', { sessionId: session.id, text, messageId })
          .finally(() => { void this.scheduleIdleReclaim(workspaceId, memberId, session.id); });
        if (receipt.accepted) return { mode: 'steer' as const, sessionId: session.id };
        if (receipt.outcome === 'unverified') {
          throw failedPrecondition('Direct steer could not be confirmed.', {
            code: receipt.reason === HARNESS_STEER_REASONS.BRIDGE_UNCONFIRMED
              ? HARNESS_STEER_REASONS.BRIDGE_UNCONFIRMED : HARNESS_STEER_REASONS.UNVERIFIED,
          });
        }
        if (this.bindingChanges.has(key)) throw busy('请先完成成员身份切换。');
      }
      if (waiting || steer || session.status.state !== 'idle' || this.directTurns.has(key) || this.takeoverDelivery?.busy(key)) {
        this.store.requireGroupAvailable(workspaceId);
        await this.writeDirectQueue(workspaceId, memberId, { ...queue, pending: [...queue.pending, message] });
        this.store.changed(workspaceId);
        return { mode: 'queued' as const, sessionId: session.id };
      }
      this.store.requireGroupAvailable(workspaceId);
      const awaitAcceptance = this.dispatchDirect(workspaceId, memberId, session.id, message);
      return { mode: 'send' as const, sessionId: session.id, awaitAcceptance };
    });
    if (result.mode === 'send') await result.awaitAcceptance();
    if (result.mode === 'queued') this.kickDirectQueue(workspaceId, memberId);
    return { sent: true as const, mode: result.mode, sessionId: result.sessionId, messageId };
  }

  private directQueueFile(workspaceId: string, memberId: string) {
    return join(this.dataDir, 'direct-queues', id(workspaceId), id(memberId) + '.json');
  }

  private readDirectQueue(workspaceId: string, memberId: string) {
    return readJsonValidated(this.directQueueFile(workspaceId, memberId), directQueueSchema);
  }

  private async writeDirectQueue(workspaceId: string, memberId: string, queue?: DirectQueue) {
    if (this.disposed) throw failedPrecondition('成员会话服务已关闭。');
    const key = this.key(workspaceId, memberId), file = this.directQueueFile(workspaceId, memberId);
    const write = queue && (queue.pending.length || queue.claimed)
      ? writeJsonAtomic(file, queue, { mode: 0o600 }).then(() => { this.membersWithQueuedMessages.add(key); })
      : rm(file, { force: true }).then(() => { this.membersWithQueuedMessages.delete(key); });
    this.directQueueWrites.add(write);
    try { await write; }
    finally { this.directQueueWrites.delete(write); }
  }

  async queuedMessagesFor(workspaceId: string, memberId: string, session?: SessionSummary): Promise<DirectMessage[]> {
    const queue = await this.readDirectQueue(workspaceId, memberId);
    if (!queue) return [];
    this.membersWithQueuedMessages.add(this.key(workspaceId, memberId));
    if (queue.sessionId !== session?.id || (session.status.state !== 'unknown' && !isRunning(session.status.state)))
      this.kickDirectQueue(workspaceId, memberId);
    return queue.sessionId === session?.id ? [...(queue.claimed ? [queue.claimed] : []), ...queue.pending] : [];
  }

  private logDirectQueueError(error: unknown) {
    this.logger.warn('Could not advance a private member queue.', { code: isVortexError(error) ? error.code : undefined });
  }

  private recordDirectFailure(workspaceId: string, memberId: string, messageId: string, error: string, outcome: DeliveryOutcome,
    details?: SandboxWriteDenial) {
    const key = this.key(workspaceId, memberId), failures = this.directFailures.get(key) ?? [];
    this.directFailures.set(key, failures);
    const failure = { messageId, error, outcome, ts: new Date().toISOString(), ...(details && { details }) };
    failures.push(failure);
    if (failures.length > 5) failures.shift();
    this.onDirectFailure?.({ workspaceId, memberId, ...failure });
  }

  private async cancelDirectQueue(workspaceId: string, memberId: string, sessionId?: string) {
    const queue = await this.readDirectQueue(workspaceId, memberId);
    if (!queue || sessionId !== undefined && sessionId !== queue.sessionId) return;
    this.directTurns.delete(this.key(workspaceId, memberId));
    await this.writeDirectQueue(workspaceId, memberId);
    if (queue.claimed)
      this.recordDirectFailure(workspaceId, memberId, queue.claimed.messageId, deliveryUnverifiedMessage, 'unverified');
    for (const row of queue.pending)
      this.recordDirectFailure(workspaceId, memberId, row.messageId, cancelledDirectMessage, 'not-sent');
    this.store.changed(workspaceId);
  }

  async cancelWorkspaceDirectQueues(workspaceId: string, memberIds: readonly string[]) {
    for (const memberId of memberIds)
      await this.change(this.key(workspaceId, memberId), () => this.cancelDirectQueue(workspaceId, memberId));
  }

  private directDispatchBlocked(workspaceId: string, memberId: string, key: string) {
    return this.disposed || this.store.isArchiving(workspaceId) || this.store.isDeleting(workspaceId) ||
      this.bindingChanges.has(key) || this.tui.isInTui(key) || this.takeoverDelivery?.rotating?.(workspaceId, memberId);
  }

  kickDirectQueue(workspaceId: string, memberId: string, terminal?: DirectTerminal) {
    const key = this.key(workspaceId, memberId);
    if (!this.membersWithQueuedMessages.has(key) || this.disposed) return;
    const blocked = () => this.directDispatchBlocked(workspaceId, memberId, key);
    void this.change(key, async () => {
      if (blocked() || this.directTurns.has(key) || this.takeoverDelivery?.busy(key)) return;
      const queue = await this.readDirectQueue(workspaceId, memberId);
      if (!queue) { this.membersWithQueuedMessages.delete(key); return; }
      const project = await this.store.workspaceGroup(workspaceId);
      const session = project && await this.find(workspaceId, memberId, undefined, project.root);
      const enabled = project?.group.members.some(member => member.id === memberId && member.disabled !== true);
      if (!project || session?.id !== queue.sessionId || !enabled || project.workspaceArchived) {
        await this.cancelDirectQueue(workspaceId, memberId, queue.sessionId);
        return;
      }
      if (session.status.state === 'exited' || session.status.state === 'error') {
        await this.cancelDirectQueue(workspaceId, memberId, queue.sessionId);
        return;
      }
      if (session.status.state !== 'idle' || blocked()) return;
      if (queue.pending.length && this.takeoverDelivery && isActiveGroup(project) &&
        await this.store.inspectEvents(project, log => [...log.queuedDeliveries.values()]
          .some(row => row.to === memberId && row.reason === USER_INTERRUPT_QUEUED))) {
        this.takeoverDelivery.kick(workspaceId, memberId);
        return;
      }
      if (queue.claimed) {
        const issue = terminal?.sessionId === queue.sessionId && terminal.messageId === queue.claimed.messageId
          ? terminal.issue : { reason: deliveryUnverifiedMessage, outcome: 'unverified' as const };
        if (issue) this.recordDirectFailure(workspaceId, memberId, queue.claimed.messageId, issue.reason, issue.outcome);
        delete queue.claimed;
      }
      const [next, ...pending] = queue.pending;
      await this.writeDirectQueue(workspaceId, memberId, { ...queue, pending, claimed: next });
      if (next) {
        if (blocked() || this.takeoverDelivery?.busy(key)) await this.writeDirectQueue(workspaceId, memberId, queue);
        else this.dispatchDirect(workspaceId, memberId, queue.sessionId, next, true);
      }
      this.store.changed(workspaceId);
    }).catch(error => this.logDirectQueueError(error));
  }

  private dispatchDirect(workspaceId: string, memberId: string, sessionId: string, { text, messageId }: DirectMessage, queued = false) {
    const key = this.key(workspaceId, memberId), dispatch: DirectDispatch = { sessionId, messageId };
    this.directTurns.set(key, dispatch);
    let acknowledged = queued;
    let caught: RuntimeTurnObservation | undefined;
    const reportFailure = (reason: string, outcome: DeliveryOutcome, details?: SandboxWriteDenial) => {
      if (this.directTurns.get(key) === dispatch) this.recordDirectFailure(workspaceId, memberId, messageId, reason, outcome, details);
    };
    const release = () => {
      if (this.directTurns.get(key) !== dispatch) return;
      this.directTurns.delete(key);
      void this.scheduleIdleReclaim(workspaceId, memberId, sessionId);
      this.takeoverDelivery?.onIdle?.(workspaceId, memberId);
      this.kickDirectQueue(workspaceId, memberId);
      this.takeoverDelivery?.kick(workspaceId, memberId);
    };
    const send = () => this.call<HarnessTurnResult>('harness.send', { sessionId, text, messageId });
    const delivery = Promise.resolve().then(send).catch(async error => {
      // The terminal event can arrive before the runtime releases its per-session turn.
      if (!queued || !isVortexError(error) || error.code !== 'CONFLICT' || deliveryIssue(error, true).outcome !== 'not-sent') throw error;
      await delay(100);
      const retry = await this.change(key, async () => {
        const allowed = () => this.directTurns.get(key) === dispatch && !this.directDispatchBlocked(workspaceId, memberId, key) &&
          !this.takeoverDelivery?.busy(key);
        if (!allowed()) return;
        const session = await this.find(workspaceId, memberId);
        if (allowed() && session?.id === sessionId && session.status.state === 'idle') return { result: send() };
      });
      if (!retry) throw error;
      return retry.result;
    });
    const confirmation = delivery.then(receipt => {
        const issue = directReceiptIssue(receipt);
        if (!issue) return;
        if (issue.outcome === 'not-sent' && !acknowledged)
          throw issue.details ? forbidden(issue.reason, issue.details) : failedPrecondition(issue.reason);
        reportFailure(issue.reason, issue.outcome, issue.details);
      }, error => {
        caught = withCaughtRuntimeError(sessionId, messageId, error, dispatch.runtime);
        if (runtimeTurnInterrupted(error) || runtimeTurnInterrupted(caught?.error)) return;
        const issue = deliveryIssue(error, true);
        const outcome = issue.outcome === 'not-sent' ? 'not-sent' : 'unverified';
        const reason = outcome === 'not-sent' || issue.details ? issue.reason : deliveryUnverifiedMessage;
        if (!acknowledged) {
          if (issue.details) throw forbidden(reason, issue.details);
          if (isVortexError(error)) throw new VortexError(error.code, reason, error.details);
          throw failedPrecondition(reason);
        }
        reportFailure(reason, outcome, issue.details);
      }).finally(async () => {
        if (this.directTurns.get(key) !== dispatch) return;
        try {
          if (queued) await this.change(key, async () => {
            const queue = await this.readDirectQueue(workspaceId, memberId);
            if (queue?.sessionId === sessionId && queue.claimed?.messageId === messageId) {
              delete queue.claimed;
              await this.writeDirectQueue(workspaceId, memberId, queue);
              this.store.changed(workspaceId);
            }
          });
        } finally {
          const turn = caught ?? dispatch.runtime;
          if (this.directTurns.get(key) === dispatch && turn && this.takeoverDelivery?.runtimeTurn) {
            // Keep receipt completion independent of the fallback decision.
            void this.takeoverDelivery.runtimeTurn(workspaceId, memberId, turn).finally(release).catch(error => this.logDirectQueueError(error));
          } else release();
        }
      });
    if (queued) void confirmation.catch(error => this.logDirectQueueError(error));
    return async () => {
      await Promise.race([confirmation, delay(100)]);
      acknowledged = true;
    };
  }

  directFailuresFor(workspaceId: string, memberId: string): readonly DirectFailure[] {
    return this.directFailures.get(this.key(workspaceId, memberId))?.slice() ?? [];
  }

  private remember(workspaceId: string, memberId: string, opened: Opened, recovery?: AutoRecovery) {
    const key = this.key(workspaceId, memberId);
    if (this.closedSessions.has(opened.id)) {
      const closed = this.closedSessions.get(opened.id);
      this.closedSessions.set(opened.id, undefined);
      const message = 'Member session closed before it could be registered.';
      if (closed && !closed.intentional && !closed.normal) {
        this.setProblem(key, { state: 'exited', reason: closed.reason });
        if (!recovery) this.scheduleAutoRecovery(workspaceId, memberId);
        this.bumpVersion(key);
        this.store.changed(workspaceId);
        throw unavailable(message);
      }
      this.cancelAutoRecovery(key);
      if (!this.sessions.has(key)) this.setProblem(key);
      throw failedPrecondition(message);
    }
    this.setProblem(key);
    this.trackSession(key, opened);
    this.reconcileGroupActivity(workspaceId);
    this.store.changed(workspaceId);
    return opened;
  }

  private async rememberStarted(workspaceId: string, memberId: string, opened: Opened, recovery?: AutoRecovery) {
    if (recovery) {
      try {
        this.requireAutoRecoveryTarget(workspaceId, memberId, await this.store.workspaceGroup(workspaceId), recovery);
      } catch (error) {
        await this.closeSession(opened.id).catch(() => undefined);
        throw error;
      }
    }
    return this.remember(workspaceId, memberId, opened, recovery);
  }

  private problemReason(workspaceId: string, memberId: string, error: unknown) {
    if (error instanceof Error && !isVortexError(error) && runtimeErrorNames.has(error.name)) {
      this.logger.warn('Unexpected member session error.', { workspaceId, memberId, stack: error.stack });
      return '成员会话发生内部错误，请重试。';
    }
    return errorMessage(error);
  }

  private recordError(workspaceId: string, memberId: string, error: unknown) {
    const key = this.key(workspaceId, memberId);
    const reason = this.problemReason(workspaceId, memberId, error);
    const code = problemCode(error);
    this.bumpVersion(key);
    this.setProblem(key, {
      state: 'error',
      ...(reason ? { reason } : {}),
      ...(code === 'LOGIN_REQUIRED' ? { warnings: [{ code }] } : {}),
    });
    this.store.changed(workspaceId);
  }

  private async resume(workspaceId: string, memberId: string, record: SessionRecord) {
    const opened = await this.call<Opened>('sessions.resume', { workspaceId, memberId, recordId: record.id });
    return { ...opened, ...recordQuotaBinding(record, opened.quotaScope) };
  }

  private async resumeForStart(project: Project, memberId: string, record: SessionRecord) {
    const { workspaceId } = project;
    try {
      return await this.resume(workspaceId, memberId, record);
    } catch (error) {
      const code = isVortexError(error) && problemCode(error);
      if (!code || !unrecoverableResumeCodes.has(code)) throw error;
      console.warn('Member session could not be restored; opening a new session.', { workspaceId, memberId, code });
    }
  }

  private canResumeRecord(record: SessionRecord, { group, root }: Project, member: GroupMember, catalog: Catalog) {
    const extension = binding(record);
    if (extension?.ownerPluginId !== this.pluginId || record.identity !== member.identity || record.harness !== member.harness) return false;
    const { identity, harness, tools } = resolveIdentity(catalog.resources, memberRef(member), { tools: memberTools(group, member) });
    if (harness && (record.harnessId !== harness.id || record.targetId !== harness.targetId)) return false;
    if (typeof extension.cwd === 'string' && resolve(root, member.cwd ?? '.') !== resolve(extension.cwd)) return false;
    if (!sameSessionRoute(extension.route, resolveSessionRoute(identity))) return false;
    const identityPrompt = identity?.systemPrompt ?? '';
    const saved = normalizePromptForResume(extension.extra?.systemPrompt, identityPrompt, group, member.id);
    const expected = normalizePromptForResume(memberPrompt(identityPrompt, group, member.id), identityPrompt, group, member.id);
    if (saved !== expected) return false;
    if (extension.resolvedTools === undefined) return !member.tools?.length;
    const resolvedTools = tools.map(({ tool: { kind, targetId, digest } }) => ({ kind, targetId, digest })).sort((a, b) => {
      const left = a.kind + ':' + a.targetId, right = b.kind + ':' + b.targetId;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return isDeepStrictEqual(extension.resolvedTools, resolvedTools);
  }

  private autoStartWorkspaceServices({ workspaceId, group }: Project) {
    if ((group.lifecycle ?? 'active') !== 'active') return;
    this.workspaceServices.autoStart(workspaceId, async () => {
      const current = await this.store.workspaceGroup(workspaceId);
      return Boolean(current && current.workspaceArchived !== true &&
        (current.group.lifecycle ?? 'active') === 'active' && !this.store.isDeleting(workspaceId) && !this.store.isArchiving(workspaceId));
    });
  }

  private async open(project: Project, member: ProjectGroupMember, newSession = false, catalog?: Catalog,
    { handoff, includeRecentContext, predecessorRecordId, recovery, beforeOpen }: {
      handoff?: { previous: Pick<Opened, 'id' | 'recordId'>; prompt: string; requireCurrent(): void };
      includeRecentContext?: boolean; predecessorRecordId?: string;
      recovery?: AutoRecovery;
      beforeOpen?: ValidateColdStart;
    } = {}) {
    const { workspaceId, group, root } = project, memberId = member.id, stateless = member.memoryMode === 'stateless';
    let opened: Opened | undefined;
    try {
      const existing = await this.currentRecord(root, memberId);
      const ownedExisting = existing && binding(existing)?.ownerPluginId === this.pluginId ? existing : undefined;
      catalog ??= await readCatalog(this.store.home);
      if (!newSession && !stateless && ownedExisting && this.canResumeRecord(ownedExisting, project, member, catalog)) {
        if (beforeOpen) await beforeOpen(await this.store.project(workspaceId));
        opened = await this.resumeForStart(project, memberId, ownedExisting);
        if (opened) {
          const remembered = await this.rememberStarted(workspaceId, memberId, opened, recovery);
          this.autoStartWorkspaceServices(project);
          return remembered;
        }
      }
      if (!handoff) this.memberMetrics.delete(this.key(workspaceId, memberId));
      const identity = catalog.resources.find((r): r is Identity => r.kind === 'identity' && r.id === member.identity);
      const worktrees = await this.loadMemberWorktrees(workspaceId, root);
      const mounted = worktrees?.[memberId] ?? [];
      const mountedWorktrees = worktrees === null ? worktreesUnavailable : mounted.length ? mounted.map(w =>
        `${w.repoId}（分支 ${JSON.stringify(w.branch)}）：${JSON.stringify(w.relativePath)}`).join('、') : undefined;
      const identityName = resolveMemberIdentityName(member, catalog.resources);
      let systemPrompt = memberPrompt(identity?.systemPrompt ?? '', group, memberId, mountedWorktrees, identityName,
        process.platform === 'darwin' && project.sandboxEnabled !== false);
      if (!stateless && (includeRecentContext ?? Boolean(ownedExisting && !handoff))) {
        const [history, progress] = await Promise.all([this.store.history(project).catch(() => undefined), readProgress(root).catch(() => undefined)]);
        const context = buildRotationContext(history?.events ?? [], progress?.progress, memberId, group.leadMemberId);
        const predecessor = ownedExisting && `前任会话记录 ID：${ownedExisting.id}（如需回看更早上下文可调用 read_member_context）。`;
        const body = [context, predecessor].filter(Boolean).join('\n\n');
        if (body) systemPrompt += '\n\n' + ROTATION_CONTEXT_HEADER + '\n' + body;
      }
      const title = displayLine(memberDisplayName(member, identityName));
      const predecessor = stateless || handoff ? undefined : predecessorRecordId ?? ownedExisting?.id;
      handoff?.requireCurrent();
      if (newSession || stateless) {
        const key = this.key(workspaceId, memberId);
        this.directFailures.delete(key);
        this.directTurns.delete(key);
        await this.cancelDirectQueue(workspaceId, memberId);
        handoff?.requireCurrent();
      }
      if (beforeOpen) await beforeOpen(await this.store.project(workspaceId));
      opened = await this.call<Opened>('sessions.openMember', {
        workspaceId, memberId, extra: { systemPrompt, title },
        hostMcp: [{ name: HOST_MCP_BY_SCOPE.member }],
        ...(handoff && { handoff: { previousRecordId: handoff.previous.recordId, prompt: handoff.prompt } }),
        ...(predecessor && { predecessorRecordId: predecessor }),
      });
      if (handoff) {
        try { handoff.requireCurrent(); }
        catch (error) {
          await this.closeSession(opened.id, true);
          throw error;
        }
        this.memberMetrics.delete(this.key(workspaceId, memberId));
      }
      const scope = quotaScopeOf(memberRef(member), catalog, opened, this.quota?.bucketedTargets());
      const session = { ...opened, ...quotaBinding(opened.quotaScope ?? scope) };
      this.liveBindings.set(session, resolvedBinding(member, catalog));
      const remembered = await this.rememberStarted(workspaceId, memberId, session, recovery);
      if (handoff) await this.closeSession(handoff.previous.id).catch(() => undefined);
      this.autoStartWorkspaceServices(project);
      return remembered;
    } catch (error) {
      if (error === memberWakeCancelled) throw error;
      const failure = opened ? error : memberStartFailure(error, memberId);
      if (!handoff && (!opened || (!recovery && !this.closedSessions.has(opened.id)))) this.recordError(workspaceId, memberId, failure);
      throw failure;
    }
  }

  async interrupt(p: Document, requesterId?: string) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId), key = this.key(workspaceId, memberId);
    const { group } = await this.store.project(workspaceId), member = requireEnabledMember(group, memberId);
    if (requesterId !== undefined) requireLead(group, requesterId, memberId);
    const adapters = await this.adapters();
    const requireInterrupt = async (session?: Opened) => {
      const targetId = session?.targetId ?? resolveIdentity((await readCatalog(this.store.home, ['identity', 'harness'])).resources, memberRef(member)).harness?.targetId;
      if (!adapters.some(adapter => adapter.targetId === targetId && adapter.capabilities?.interrupt === true))
        throw notSupported('This member adapter does not support interrupting a turn.');
    };
    const cached = this.sessions.get(key);
    let session = cached && !this.closedSessions.has(cached.id) ? cached : undefined;
    if (session) {
      await requireInterrupt(session);
      try {
        session = { ...session, status: await this.call<HarnessSessionStatus>('harness.status', { sessionId: session.id }) };
      } catch (error) {
        if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error;
        if (this.sessions.get(key)?.id === session.id) this.forgetSession(key);
        session = undefined;
      }
    }
    if (!session) {
      session = await this.find(workspaceId, memberId);
      await requireInterrupt(session);
    }
    if (session?.status.state !== 'running') return { memberId, interrupted: false, state: session?.status.state ?? 'stopped' };
    await this.call('harness.interrupt', { sessionId: session.id });
    return { memberId, interrupted: true, sessionId: session.id };
  }

  async recover({ workspaceId, memberId, action, confirmed }: {
    workspaceId: string; memberId: string; action: HarnessRecoveryAction; confirmed?: boolean;
  }) {
    requireEnabledMember((await this.store.project(workspaceId)).group, memberId);
    return this.host.callCapability<HarnessRecoverResult>('hikoo.core', 'locations.recover', {
      workspaceId, memberId, action, ...(confirmed === undefined ? {} : { confirmed }),
    });
  }

  private queueHandoff(workspaceId: string, memberId: string, from: string, text: string,
    { handled, secretaryAuthor, requesterRecordId }: Pick<MemberRestartOptions, 'secretaryAuthor' | 'requesterRecordId'> & { handled?: Message } = {}) {
    return this.store.queue.run(workspaceId, async () => {
      const project = await this.store.project(workspaceId);
      if (from === 'system') return this.store.appendSystemNotice(project, text, memberId, AUTO_ROTATE_HANDOFF);
      const snapshot = await this.store.history(project), messageId = randomUUID();
      const authorSnapshot = requesterRecordId && await this.authorSnapshot(project, from, requesterRecordId);
      const message: Message = {
        type: 'message', id: messageId, seq: 0, ts: '', from: secretaryAuthor ? SECRETARY_ID : from, text, mentions: [memberId],
        rootUserMessageId: handled?.rootUserMessageId ?? messageId, ...(handled ? { handledMessageId: handled.id } : {}),
        ...(secretaryAuthor && { xSecretary: secretaryAuthor }),
        ...(authorSnapshot && { xAuthorSnapshot: authorSnapshot }),
      };
      const { deliveries } = route(snapshot.events, snapshot.group, message);
      const saved = await this.store.append(snapshot, message, messageId) as Message;
      for (const delivery of deliveries) await this.store.append(snapshot, delivery);
      return saved;
    });
  }

  async stageBindingChanges({ workspaceId, root, group: previous }: Project, group: ProjectGroup, catalog?: Catalog,
    target?: { memberId: string; sessionId?: string; requireIdle?: boolean }) {
    let bindings = catalog ? Promise.resolve(catalog) : undefined;
    let live: Promise<SessionSummary[]> | undefined;
    const ids = target ? [target.memberId] : await Promise.all(group.members.map(async member => {
      const old = previous.members.find(row => row.id === member.id);
      if (!old || member.disabled === true) return;
      const key = this.key(workspaceId, member.id);
      if (this.bindingChanges.has(key) || old.identity !== member.identity || old.harness !== member.harness) return member.id;
      if (this.starting.has(key) && old.permissionMode !== member.permissionMode) {
        const catalog = await (bindings ??= readCatalog(this.store.home, ['identity', 'harness', 'gateway']));
        if (resolvedBinding(old, catalog).permissionMode !== resolvedBinding(member, catalog).permissionMode) return member.id;
      }
      const known = this.sessions.get(key), sessionBinding = known && this.liveBindings.get(known);
      if (sessionBinding) {
        const current = resolvedBinding(member, await (bindings ??= readCatalog(this.store.home, ['identity', 'harness', 'gateway'])));
        return isDeepStrictEqual(sessionBinding, current) ? undefined : member.id;
      }
      const record = await this.currentRecord(root, member.id);
      if (record && binding(record)?.ownerPluginId === this.pluginId &&
          !matchesBinding(record, resolvedBinding(member, await (bindings ??= readCatalog(this.store.home, ['identity', 'harness', 'gateway']))))) {
        if (this.sessions.has(key) || this.problems.has(key) || this.tui.isInTui(key)) return member.id;
        if ((await (live ??= this.listSessions())).some(session =>
          session.nativeSessionId === record.nativeSessionId && session.targetId === record.targetId)) return member.id;
      }
    }));
    if (target) {
      const { memberId, sessionId } = target, key = this.key(workspaceId, memberId), session = this.sessions.get(key);
      if (this.lifecycle.has(key) || this.isInTui(workspaceId, memberId) ||
        this.takeoverDelivery?.rotating?.(workspaceId, memberId) || this.takeoverDelivery?.busy(key) ||
        (target.requireIdle && (this.starting.has(key) || this.directTurns.has(key) || this.bindingChanges.has(key) ||
          (session && session.status.state !== 'idle'))) ||
        session?.id !== sessionId || (session && (isRunning(session.status.state) || session.status.state === 'unknown'))) {
        throw busy('成员正在处理消息或切换会话，请稍后重试。', { code: 'MEMBER_TURN_BUSY', memberId });
      }
    }
    const memberIds = ids.filter(id => id !== undefined);
    const added = memberIds.map(id => this.key(workspaceId, id)).filter(key => !this.bindingChanges.has(key));
    for (const key of added) this.bindingChanges.set(key, 'changing');
    return { memberIds, rollback: () => { for (const key of added) this.bindingChanges.delete(key); } };
  }

  async rebind(workspaceId: string, memberId: string, { startIfStopped = false, beforeExecute, deferOpen = false, validateWake, rollbackBeforeClose }: {
    startIfStopped?: boolean; beforeExecute?: ValidateColdStart; deferOpen?: boolean;
    validateWake?: ValidateColdStart; rollbackBeforeClose?: () => Promise<void>;
  } = {}) {
    const key = this.key(workspaceId, memberId);
    if (this.bindingChanges.has(key) && !this.store.isDeleting(workspaceId)) this.cancelMemberHandoff(key);
    return this.change(key, async () => {
      const staged = this.bindingChanges.get(key);
      if (this.store.isDeleting(workspaceId)) {
        if (staged) this.bindingChanges.set(key, 'retry');
        return;
      }
      if (!staged) {
        const validate = beforeExecute ?? validateWake;
        if (validate) await validate(await this.store.project(workspaceId));
        return;
      }
      const retry = staged === 'retry';
      let oldSessionClosed = false;
      let detached = false;
      let rejected = false;
      const verify = beforeExecute && (async (current: Project) => {
        try { await beforeExecute(current); }
        catch (error) { rejected = true; throw error; }
      });
      try {
        const project = await this.store.project(workspaceId);
        if (verify) await verify(project);
        if (validateWake) await validateWake(project);
        const member = project.group.members.find(row => row.id === memberId);
        if (!member || member.disabled === true) {
          this.bindingChanges.delete(key);
          return;
        }
        const running = await this.find(workspaceId, memberId, undefined, project.root);
        this.cancelAutoRecovery(key);
        const takeover = this.isInTui(workspaceId, memberId);
        if (retry && (takeover || this.directTurns.has(key) || this.takeoverDelivery?.busy(key) ||
          (running && (isRunning(running.status.state) || running.status.state === 'unknown')))) {
          throw busy('成员正在处理消息，请稍后重试。', { code: 'MEMBER_TURN_BUSY', memberId });
        }
        const catalog = await readCatalog(this.store.home);
        if (running && !takeover) {
          const known = this.sessions.get(key), sessionBinding = known && this.liveBindings.get(known);
          const current = resolvedBinding(member, catalog);
          const record = sessionBinding ? undefined : await this.currentRecord(project.root, memberId);
          if (sessionBinding ? isDeepStrictEqual(sessionBinding, current) : record?.id === running.recordId && matchesBinding(record, current)) {
            this.bindingChanges.delete(key);
            if (retry) this.setProblem(key);
            return;
          }
        }
        const restart = !deferOpen && Boolean(running || takeover || this.problems.has(key) || startIfStopped);
        if (running) await this.requireActiveRecord(workspaceId, memberId, running.recordId);
        await this.tui.onMemberStop(key);
        if (running) await this.closeSession(running.id);
        this.forgetSession(key);
        oldSessionClosed = Boolean(running || takeover);
        detached = true;
        this.setProblem(key);
        this.directFailures.delete(key);
        this.memberMetrics.delete(key);
        if (restart) {
          const latest = await this.store.workspaceGroup(workspaceId);
          const replacement = latest?.group.members.find(row => row.id === memberId);
          if (latest && replacement && replacement.disabled !== true && !this.store.isDeleting(workspaceId)) {
            if (verify) await verify(latest);
            if (isActiveGroup(latest) && !this.store.isArchiving(workspaceId))
              await this.open(latest, replacement, true, undefined, { includeRecentContext: true, beforeOpen: validateWake });
            else await this.cancelDirectQueue(workspaceId, memberId);
          } else await this.cancelDirectQueue(workspaceId, memberId);
        } else await this.cancelDirectQueue(workspaceId, memberId);
        this.bindingChanges.delete(key);
        this.reconcileGroupActivity(workspaceId);
        this.store.changed(workspaceId);
      } catch (error) {
        if (!oldSessionClosed && rollbackBeforeClose) {
          try {
            await rollbackBeforeClose();
            rejected = true;
          } catch (rollbackError) {
            rejected = false;
            this.logger.warn('Could not restore the previous member binding.', { workspaceId, memberId, reason: errorMessage(rollbackError) });
          }
        }
        if (rejected || detached) this.bindingChanges.delete(key);
        // Keep deliveries blocked until retry can recheck the old session's ownership.
        else this.bindingChanges.set(key, 'retry');
        if (!rejected && error !== memberWakeCancelled) this.recordError(workspaceId, memberId, error);
        throw error;
      }
    });
  }

  private async requireActiveRecord(workspaceId: string, memberId: string, recordId: string) {
    const active = await this.call<{ memberId: string; recordId: string }[]>('sessions.activeInWorkspace', { workspaceId });
    if (!active.some(session => session.memberId === memberId && session.recordId === recordId)) {
      throw failedPrecondition('Could not verify the active session belongs to this member.');
    }
  }

  private async completeOriginOpen(key: string, opened: Opened, commit: () => Promise<void>) {
    try { await commit(); }
    catch (error) {
      try {
        await this.closeSession(opened.id);
        if (this.sessions.get(key)?.id === opened.id) this.forgetSession(key);
      } catch (closeError) {
        this.logger.warn('Could not close the member session after an origin restore failed.', { sessionId: opened.id, reason: errorMessage(closeError) });
      }
      throw error;
    }
  }

  private async clearQuotaStop(workspaceId: string, memberId: string, clearOriginFault = false) {
    await this.store.updateGroup(workspaceId, current => ({
      ...current,
      members: current.members.map(member => {
        if (member.id !== memberId || !member.fallbackRun) return member;
        const run = { ...member.fallbackRun, stopped: undefined,
          originRuntimeFault: clearOriginFault ? undefined : member.fallbackRun.originRuntimeFault };
        const keepRun = member.fallbackOrigin || run.tried.length || run.recoveryNotified || run.switchedAt || run.originRuntimeFault || run.manualOverride;
        return { ...member, fallbackRun: keepRun ? run : undefined };
      }),
    }), undefined, {
      fallbackTransitionMemberId: memberId,
      when: async ({ group }) => group.members.some(member => member.id === memberId &&
        (member.fallbackRun?.stopped || (clearOriginFault && member.fallbackRun?.originRuntimeFault))),
    });
    if (clearOriginFault) this.takeoverDelivery?.resetRuntimeFailures?.(workspaceId, memberId);
  }

  async restart(p: MemberRestartInput, requesterId?: string,
    { source = 'user', expectedSessionId, beforeExecute, secretaryAuthor, requesterRecordId }: MemberRestartOptions = {}) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId), key = this.key(workspaceId, memberId);
    const handoffNote = p.handoffNote?.trim();
    if (handoffNote && Array.from(handoffNote).length > 4000) throw invalidArgument('Handoff note must be at most 4000 characters.');
    if (handoffNote && p.newSession === false) throw invalidArgument('A handoff note requires a new session.');
    const rotate = p.newSession === true || Boolean(handoffNote);
    const automatic = source === 'system';
    const requireRestartTarget = async (project: Project) => {
      this.store.requireGroupAvailable(workspaceId);
      if (beforeExecute) await beforeExecute(project);
      const member = requireEnabledMember(project.group, memberId);
      if (project.workspaceArchived) throw failedPrecondition('请先恢复已归档的工作区。');
      if (this.bindingChanges.has(key)) throw busy('请先完成成员身份切换。');
      if (this.tui.isInTui(key)) throw busy('Member is in TUI takeover.');
      this.store.requireGroupAvailable(workspaceId);
      if (!automatic && requesterId !== undefined) requireLead(project.group, requesterId, memberId);
      return member;
    };
    const ownedRecord = async (project: Project) => {
      const record = await this.currentRecord(project.root, memberId);
      if (record && binding(record)?.ownerPluginId !== this.pluginId) throw forbidden('Member session record belongs to another caller.');
      return record;
    };
    // Guarded restarts wait their turn before affecting an existing handoff.
    if (!beforeExecute && this.cancelHandoffs.has(key)) {
      await requireRestartTarget(await this.store.project(workspaceId));
      this.cancelMemberHandoff(key);
    }
    return this.changeWithColdFallback(workspaceId, memberId, async (beforeColdStart, commitOriginRestore) => {
      const project = await this.store.project(workspaceId);
      const member = await requireRestartTarget(project);
      let handled: Message | undefined;
      if (!automatic && requesterId !== undefined && handoffNote) {
        const { events } = await this.store.history(project);
        handled = lastHandled(events, requesterId) ?? lastValidRoot(events);
        const rootId = handled?.rootUserMessageId;
        if (!rootId || !events.some(event => isValidRoot(event, rootId))) {
          throw invalidArgument('A handled message or group root is required for a handoff.');
        }
      }
      const record = await ownedRecord(project);
      const running = await this.find(workspaceId, memberId);
      if (automatic && (!running || (expectedSessionId !== undefined && running.id !== expectedSessionId)
        || member.memoryMode === 'stateless' || !sessionRotationSettings(project.group).enabled))
        throw failedPrecondition('Member is no longer eligible for session rotation.');
      if (running) await this.requireActiveRecord(workspaceId, memberId, running.recordId);
      this.cancelAutoRecovery(key);
      if (!automatic && (isColdSession(running) || member.fallbackRun?.stopped)) beforeColdStart?.(member);
      const predecessorRecordId = rotate && member.memoryMode !== 'stateless' ? (automatic ? running?.recordId : record?.id) : undefined;
      const previous = predecessorRecordId ? `\n（前任会话记录 recordId=${predecessorRecordId}，可用 read_member_context 回看）` : '';
      const handoffText = handoffNote && `[换代交接] ${handoffNote}${previous}`;
      let handoff: Message | undefined;
      if (running) {
        if (automatic && handoffText) handoff = await this.queueHandoff(workspaceId, memberId, 'system', handoffText);
        await this.closeSession(running.id);
        this.forgetSession(key);
        this.reconcileGroupActivity(workspaceId);
        this.store.changed(workspaceId);
      }
      const catalog = await readCatalog(this.store.home);
      let opened: Opened | undefined;
      if (!rotate && member.memoryMode !== 'stateless' && record && (!running || record.id === running.recordId) && this.canResumeRecord(record, project, member, catalog)) {
        const session = await this.resumeForStart(project, memberId, record).catch(error => {
          this.recordError(workspaceId, memberId, error);
          throw error;
        });
        if (session) {
          opened = this.remember(workspaceId, memberId, session);
          this.autoStartWorkspaceServices(project);
        }
      }
      const resumed = Boolean(opened);
      if (resumed) await this.cancelDirectQueue(workspaceId, memberId);
      opened ??= await this.open(project, member, true, catalog, { includeRecentContext: !automatic, predecessorRecordId });
      const clearOriginFault = !automatic && (member.fallbackRun?.stopped || !member.fallbackOrigin);
      if (commitOriginRestore) {
        await this.completeOriginOpen(key, opened, commitOriginRestore);
      } else if (member.fallbackRun?.stopped || (clearOriginFault && member.fallbackRun?.originRuntimeFault)) {
        await this.clearQuotaStop(workspaceId, memberId, clearOriginFault);
      } else if (!automatic) {
        this.takeoverDelivery?.resetRuntimeFailures?.(workspaceId, memberId);
      }
      if (!automatic && handoffText) {
        handoff = await this.queueHandoff(workspaceId, memberId, requesterId ?? 'user', handoffText, { handled, secretaryAuthor, requesterRecordId });
      }
      return { memberId, restarted: true, resumed, sessionId: opened.id, recordId: opened.recordId, status: opened.status,
        ...(predecessorRecordId ? { predecessorRecordId } : {}), ...(handoff ? { handoffMessageId: handoff.id, handoff } : {}) };
    }, async latest => {
      await requireRestartTarget(latest);
      await ownedRecord(latest);
    }, !automatic);
  }

  private cancelMemberHandoff(key: string) {
    const cancellations = this.cancelHandoffs.get(key);
    this.cancelHandoffs.delete(key);
    if (!cancellations) return;
    for (const cancel of cancellations) cancel(true);
    cancellations.clear();
  }

  async stop(p: Document, options: StopOptions = {}) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId), key = this.key(workspaceId, memberId);
    const guarded = options.disabledOrRemovedOnly || options.removeBy !== undefined;
    const canStop = (group: ProjectGroup) => {
      if (options.disabledOrRemovedOnly && group.members.some(member => member.id === memberId && member.disabled !== true)) return false;
      if (options.removeBy !== undefined) {
        requireLead(group, options.removeBy, memberId);
        requireLeadFullControl(group);
        requireMember(group, memberId);
      }
      return true;
    };
    if (!guarded) options.onStopping?.();
    if (this.cancelHandoffs.has(key)) {
      if (guarded && !canStop((await this.store.project(workspaceId)).group)) return { stopped: false };
      this.cancelMemberHandoff(key);
    }
    return this.change(key, async () => {
      const { group } = await this.store.project(workspaceId);
      if (!canStop(group)) return { stopped: false };
      this.clearIdleReclaim(key);
      if (guarded) options.onStopping?.();
      await this.tui.onMemberStop(key);
      const opened = options.knownSessionsOnly ? this.sessions.get(key) : await this.find(workspaceId, memberId);
      if (opened && !this.closedSessions.has(opened.id)) await this.closeSession(opened.id);
      if (options.knownSessionsOnly) {
        for (const [sessionId, owner] of this.sessionOwners) {
          if (owner === key && !this.closedSessions.has(sessionId)) await this.closeSession(sessionId);
        }
      }
      for (const [sid, mappedKey] of [...this.sessionOwners]) {
        if (mappedKey === key) this.markIntentionalClose(sid);
      }
      this.forgetSession(key);
      this.cancelAutoRecovery(key);
      this.bindingChanges.delete(key);
      this.setProblem(key);
      this.directFailures.delete(key);
      this.directTurns.delete(key);
      await this.cancelDirectQueue(workspaceId, memberId);
      const removed = options.removeBy !== undefined || !group.members.some(member => member.id === memberId);
      this.setMetrics(key, removed ? undefined : stripSessionSpeed(opened?.status.metrics ?? this.memberMetrics.get(key)));
      this.reconcileGroupActivity(workspaceId);
      if (options.removeBy !== undefined) {
        const requester = options.removeBy;
        await this.store.updateGroup(workspaceId, current => {
          requireLead(current, requester, memberId);
          requireLeadFullControl(current);
          return { ...current, members: current.members.filter(member => member.id !== memberId) };
        });
      } else if (!options.quotaFallback && !this.store.isDeleting(workspaceId) && !this.store.isArchiving(workspaceId)) {
        // The workspace write queue sees any quota policy committed while this session was stopping.
        await this.clearQuotaStop(workspaceId, memberId);
      }
      this.store.changed(workspaceId);
      return { stopped: true };
    });
  }
  async openTerminal(p: Document) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId);
    const snapshot = await this.store.snapshot(workspaceId), member = snapshot.group.members.find(m => m.id === memberId);
    if (!member) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
    const targetId = resolveIdentity((await readCatalog(this.store.home)).resources, memberRef(member)).harness?.targetId;
    const adapters = await this.adapters();
    return this.host.callCapability('hikoo.core', 'locations.openTerminal',
      { ...loginTerminal(workspaceId, member, adapters.find(a => a.targetId === targetId)?.loginSharing), ...(p.mode !== undefined && { mode: p.mode }) });
  }

  private async tuiRunning(key: string) {
    const { live } = this.takeoverTargets.get(key)!;
    if (live && !this.closedSessions.has(live.id)) {
      const status = await this.call<HarnessSessionStatus>('harness.status', { sessionId: live.id }).catch(error => {
        if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error;
      });
      if (isRunning(status?.state)) return true;
    }
    return this.takeoverDelivery?.busy(key) ?? false;
  }

  async enterTui({ workspaceId, memberId, recordId, interruptIfRunning }:
    { workspaceId: string; memberId: string; recordId?: string; interruptIfRunning?: boolean }) {
    const key = this.key(workspaceId, memberId);
    if (this.tui.isInTui(key) || this.isChanging(workspaceId, memberId)) throw busy('Member session is changing.');
    return this.change(key, async () => {
      this.store.requireGroupAvailable(workspaceId);
      const project = await this.store.project(workspaceId);
      const member = requireEnabledMember(project.group, memberId);
      const catalog = await readCatalog(this.store.home);
      let live = await this.find(workspaceId, memberId, undefined, project.root);
      let record = recordId
        ? (await this.ownedRecords(project.root, memberId)).records.find(row => row.id === recordId)
        : await this.currentRecord(project.root, memberId);
      if (recordId && !record) throw notFound('Member session record not found.');
      if (recordId && live && live.recordId !== recordId) throw busy('A different session is active in this member seat.');
      const targetId = (recordId ? record?.targetId : live?.targetId) ?? resolveIdentity(catalog.resources, memberRef(member)).harness?.targetId;
      let capabilities = await this.adapterCapabilities(targetId);
      if (!supportsTuiLaunch(capabilities)) throw notSupported(tuiUnsupported);
      if (!live && !supportsTuiResume(capabilities)) throw notSupported(tuiUnsupported, { code: 'TUI_RESUME_UNSUPPORTED' });
      if (!recordId && !live && (!record || !this.canResumeRecord(record, project, member, catalog))) {
        live = await this.open(project, member, false, catalog);
        record = await this.currentRecord(project.root, memberId);
        if (live.targetId !== targetId) capabilities = await this.adapterCapabilities(live.targetId);
      }
      const liveRecordId = live?.recordId;
      if (liveRecordId && record?.id !== liveRecordId)
        record = (await this.ownedRecords(project.root, memberId)).records.find(row => row.id === liveRecordId);
      if (!record?.nativeSessionId) throw failedPrecondition('The member has no native session to take over.');
      this.cancelAutoRecovery(key);
      this.takeoverTargets.set(key, { workspaceId, memberId, title: memberDisplayName(member, resolveMemberIdentityName(member, catalog.resources)), record, live, capabilities });
      return this.tui.enterTui(key, { interruptIfRunning });
    });
  }

  async exitTui({ workspaceId, memberId }: { workspaceId: string; memberId: string }) {
    await this.tui.exitTui(this.key(workspaceId, memberId));
    return { exited: true };
  }
  onTerminalExit({ terminalId, meta: { workspaceId, memberId } }: TerminalTuiExitedEvent) {
    if (workspaceId && memberId) return this.tui.onTerminalExit(terminalId, this.key(workspaceId, memberId));
  }
  async dispose() {
    this.disposed = true;
    for (const { timer } of this.idleReclaims.values()) clearTimeout(timer);
    this.idleReclaims.clear();
    for (const key of this.autoRecoveries.keys()) this.cancelAutoRecovery(key);
    this.directTurns.clear();
    for (const key of this.cancelHandoffs.keys()) this.cancelMemberHandoff(key);
    await Promise.allSettled([...this.directQueueWrites, ...this.autoRecoveryRuns.values()]);
    await Promise.allSettled(this.tui.listActive().map(({ key }) => this.tui.onMemberStop(key)));
  }
  async openDesktop(p: Document) {
    const workspaceId = id(p.workspaceId), memberId = id(p.memberId);
    return this.host.callCapability<HarnessOpenDesktopResult>('hikoo.core', 'locations.openDesktop', { workspaceId, memberId });
  }
  async liveStatus(workspaceId: string, memberId: string, sessions?: SessionSummary[], root?: string,
    versionSnapshot?: ReadonlyMap<string, number>): Promise<MemberLiveStatus> {
    const key = this.key(workspaceId, memberId);
    const session = this.bindingChanges.has(key) ? undefined : await this.findSession(workspaceId, memberId, sessions, root, versionSnapshot);
    if (session && !this.bindingChanges.has(key) && !this.closedSessions.has(session.id)) {
      if (isOnline(session.status.state) && this.deliveryErrors.get(key)?.sessionId !== session.id) {
        this.setProblem(key);
      }
      const { metrics: _metrics, ...status } = this.deliveryStatus(key, session.id, session.status);
      return { session, warnings: session.warnings, status };
    }
    if (this.starting.has(key)) return { warnings: [], status: { state: 'starting' } };
    const problem = this.problems.get(key);
    return { warnings: problem?.warnings ?? [],
      status: problem ? { state: problem.state, ...(problem.reason ? { reason: problem.reason } : {}) } : { state: 'stopped' } };
  }
  async liveStatuses(snapshot: Project, members = snapshot.group.members, liveSessions?: SessionSummary[],
    versionSnapshot: ReadonlyMap<string, number> = this.captureVersions()) {
    const sessions = liveSessions ?? await this.listSessions();
    return Promise.all(members.map(async member => {
      const { session, warnings, status } = await this.liveStatus(snapshot.workspaceId, member.id, sessions, snapshot.root, versionSnapshot);
      return { memberId: member.id, memoryMode: member.memoryMode ?? 'continuous',
        session, sessionId: session?.id, recordId: session?.recordId, warnings, status };
    }));
  }
  async status(p: Document) {
    const snapshot = await this.store.project(p.workspaceId);
    const hasFallbacks = snapshot.group.members.some(member => member.fallbackIdentities?.length || member.fallbackOrigin);
    const [catalog, adapters, states, unavailable] = await Promise.all([
      readCatalog(this.store.home, hasFallbacks ? ['identity', 'harness', 'gateway', 'skill', 'mcp', 'combination'] : ['identity', 'harness', 'gateway']),
      this.adapters(),
      this.liveStatuses(snapshot),
      hasFallbacks ? unavailableFallbackBindings(this.host) : new Set<string>(),
    ]);
    const capabilitiesByTarget = new Map(adapters.map(a => [a.targetId, a.capabilities]));
    const adapterTargets = new Set(capabilitiesByTarget.keys());
    const bucketedTargets = bucketedTargetsFromAdapters(adapters);
    return Promise.all(states.map(async ({ session, ...state }, index) => {
      const member = snapshot.group.members[index];
      const { harness, identity } = resolveIdentity(catalog.resources, memberRef(member));
      const targetId = session?.targetId ?? harness?.targetId;
      const quota = this.quota;
      const projected = quota ? await scopedQuota(quota, memberRef(member), catalog, session, bucketedTargets) : undefined;
      const scope = projected ? projected.scope : quotaScopeOf(memberRef(member), catalog, session, bucketedTargets);
      const fallback = this.quota && await memberFallbackStatus(snapshot.group, member, catalog, adapterTargets, unavailable, this.quota, session, bucketedTargets);
      const capabilities = targetId === undefined ? undefined : capabilitiesByTarget.get(targetId);
      const savedCapabilities = harness && capabilitiesByTarget.get(harness.targetId);
      const openDesktop = savedCapabilities?.openDesktop === true && resolveSessionRoute(identity).mode === 'native';
      const metrics = this.metricsFor(snapshot.workspaceId, member.id, {
        online: isOnline(state.status.state), disabled: member.disabled === true, liveMetrics: session?.status.metrics,
        sessionId: session?.id,
      });
      return {
        ...state,
        ...(metrics ? { metrics } : {}),
        tui: this.tuiStatus(snapshot.workspaceId, member.id),
        gatewayId: scope?.scope === 'gateway' ? scope.id : undefined,
        quotaScope: scope,
        quota: projected?.snapshot,
        ...(projected?.buckets && { quotaBuckets: projected.buckets }),
        ...(fallback && { fallback }),
        capabilities: {
          steer: capabilities?.steer === true,
          interrupt: capabilities?.interrupt === true,
          openTui: capabilities?.openTui,
          tuiResume: capabilities?.tuiResume,
          openDesktop,
          recoveryActions: (savedCapabilities?.recoveryActions ?? []).filter(action => action !== 'reopen-desktop' || openDesktop),
        },
      };
    }));
  }
}
