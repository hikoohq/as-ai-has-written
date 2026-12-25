import { classifyQuotaState, failedPrecondition, isVortexError, projectQuotaForBuckets, type CoreIdentityItem, type CoreIdentityRef, type HarnessTurnEvent, type HarnessTurnResult,
  type IdentitiesListResult, type PluginHostBridge, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { configDigest, gatewayDestinationDigest, legacyPermissionIdentity, resolveIdentity, type Catalog, type Gateway, type Resource,
  type Selection } from '@hikoo-core/ai-scroll-spec';
import { hikooIdSchema, redactLogText, z } from '@hikoo-core/ai-tide-core';
import { fallbackConfigSchema, type GroupFallbackConfig } from './contract.js';
import { isBlockingExhaustion, quotaBucketLabel, quotaWarning, scopedQuota, type GatewayQuota } from './quota.js';
import { memberRef, memberTools, resolveFallbackRef, resolveMemberIdentityName } from './rules.js';
import type { SecretaryConfig } from './secretary-store.js';
import type { ProjectGroup, ProjectGroupMember } from './store.js';

export const defaultFallbackConfig = fallbackConfigSchema.parse({});
const AUTO_RESTORE_COOLDOWN_MS = 60_000;

export class AutoRestoreCooldown {
  private readonly failedAt = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly cooldownMs = AUTO_RESTORE_COOLDOWN_MS) {}

  ready(key: string, switchedAt: string | undefined, retry: () => void) {
    if (this.closed) return false;
    const switched = switchedAt && Date.parse(switchedAt);
    const delay = Math.max(switched || 0, this.failedAt.get(key) ?? 0) + this.cooldownMs - Date.now();
    if (delay <= 0) return true;
    if (!this.timers.has(key)) this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      retry();
    }, delay).unref());
    return false;
  }

  failed(key: string, retry: () => void) {
    if (this.closed) return;
    this.failedAt.set(key, Date.now());
    this.ready(key, undefined, retry);
  }

  clear(key: string) {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.failedAt.delete(key);
  }

  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.failedAt.clear();
  }
}

export const fallbackOriginSchema = z.union([z.strictObject({ identity: hikooIdSchema }), z.strictObject({ harness: hikooIdSchema })]);
const runtimeFaultSchema = z.object({
  kind: z.enum(['model_unsupported', 'auth_failed', 'rate_limited', 'consecutive_failures']),
  summary: z.string().max(160),
  identityFingerprint: z.string(),
  at: z.string(),
});
export type RuntimeFallbackFault = z.output<typeof runtimeFaultSchema>;
export type RuntimeFallbackErrorKind = RuntimeFallbackFault['kind'];

export function runtimeFaultPrecondition(fault: RuntimeFallbackFault, memberId: string) {
  switch (fault.kind) {
    case 'auth_failed':
      return failedPrecondition('该成员身份认证失败（如登录失效或密钥无效），且暂无可用备选身份。请检查身份登录或凭据配置后重试。', {
        code: 'MEMBER_RUNTIME_AUTH_FAILED', memberId, localized: true,
      });
    case 'model_unsupported':
      return failedPrecondition('该成员当前配置的模型不受支持或不可用，且暂无可用备选身份。请在「身份」或「网关」更换可用模型后重试。', {
        code: 'MEMBER_RUNTIME_MODEL_UNSUPPORTED', memberId, localized: true,
      });
    case 'rate_limited':
      return failedPrecondition('该成员触发上游请求限流，且暂无可用备选身份。请稍后重试或切换可用身份。', {
        code: 'MEMBER_RUNTIME_RATE_LIMITED', memberId, localized: true,
      });
    case 'consecutive_failures':
      return failedPrecondition('该成员连续运行时出错，且暂无可用备选身份，已暂停自动运行。请检查模型或身份状态后重试。', {
        code: 'MEMBER_RUNTIME_FAULT_PAUSED', memberId, localized: true,
      });
  }
}

export type RuntimeTurnObservation = {
  sessionId: string; messageId: string; failed: boolean; error?: string;
  code?: string; detailCode?: string; sysCode?: string; httpStatus?: number;
};
export type RuntimeFallbackOutcome = 'switched' | 'stopped' | 'deferred' | undefined;
export const RUNTIME_FAILURE_THRESHOLD = 2;
export const fallbackApprovalPending = Symbol('fallback approval pending');

export function sanitizeRuntimeErrorSummary(raw: string): string {
  const text = raw.replace(/\u001b\[[\d;]*[A-Za-z]/g, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return redactLogText(text).replace(/\b(?:sk|rk|ghp|github_pat|xox[baprs])[-_][a-z0-9_-]{6,}/gi, '[REDACTED]')
    .replace(/(?<![\w:/])(?:\/(?:Users|home|private|Volumes|tmp|var)\/)[^\s"']+/g, '[REDACTED]').slice(0, 160);
}

export function runtimeTurnInterrupted(error: unknown) {
  const fault = isVortexError(error) ? error : undefined;
  const code = fault?.code ?? (error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined);
  if (code === 'UNAVAILABLE' || localTurnDetails.has(code ?? '') || localSystemCodes.has(code ?? '') ||
      localTurnDetails.has(String(fault?.details?.code ?? '')) ||
      localSystemCodes.has(String(fault?.details?.sysCode ?? ''))) return false;
  const message = typeof error === 'string' ? error : fault?.message ?? (error instanceof Error ? error.message : undefined);
  return message !== undefined &&
    /^(?:(?:the )?turn (?:was )?(?:interrupted(?: before dispatch)?|cancelled|canceled)|aborted|cancelled|canceled)\.?$/i.test(message.trim());
}

export function classifyRuntimeTurnError(errorText = '', httpStatus?: number): {
  kind: Exclude<RuntimeFallbackErrorKind, 'consecutive_failures'>; summary: string;
} | undefined {
  if (runtimeTurnInterrupted(errorText)) return;
  const summary = sanitizeRuntimeErrorSummary(errorText) || (httpStatus === undefined ? '' : `HTTP ${httpStatus}`);
  if (/\bmodel[_ -]not[_ -]found\b|\bmodel\b[^\r\n]{0,200}(?:isn['’]t included|not (?:included|found|supported|available)|does not exist|unsupported)|\bunsupported model\b/i.test(errorText))
    return { kind: 'model_unsupported', summary };
  if (httpStatus === 401 || httpStatus === 403 ||
      /\b(?:401|403)\b|\b(?:unauthorized|forbidden|authentication[_ -](?:failed|error)|invalid[_ -]api[_ -]key|incorrect api key)\b/i.test(errorText))
    return { kind: 'auth_failed', summary };
  if (httpStatus === 429 || /\b429\b|\brate[_ -]limit(?:ed| exceeded|_error)?\b|\btoo many requests\b|\bquota[_ -](?:exhausted|reached|exceeded)\b/i.test(errorText))
    return { kind: 'rate_limited', summary };
}

const localTurnCodes = new Set(['TIMEOUT', 'BUSY', 'CONFLICT']);
const localTurnDetails = new Set(['TIMEOUT', 'DEADLINE_EXCEEDED', 'TEXT_COMPLETE_TIMEOUT', 'TURN_NOT_ACTIVE',
  'DAEMON_STOPPED', 'DAEMON_STOPPING', 'DAEMON_START_FAILED', 'NOT_SENT', 'MACOS_PERMISSION_DENIED']);
const localSystemCodes = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']);
const localTurnMessages = new Set(['JSON-RPC transport closed.', 'JSON-RPC peer is closed.', 'Adapter process exited.',
  'write EPIPE', 'read ECONNRESET', 'read ETIMEDOUT']);

function isLocalTransientTurnFailure({ error = '', code = '', detailCode = '', sysCode = '', httpStatus }: RuntimeTurnObservation) {
  if (httpStatus !== undefined || classifyRuntimeTurnError(error)) return false;
  const message = error.trim();
  return localTurnCodes.has(code) || localTurnDetails.has(detailCode) || localSystemCodes.has(sysCode)
    || message.startsWith('JSON-RPC method timed out:') || localTurnMessages.has(message);
}

export function withCaughtRuntimeError(sessionId: string, messageId: string, error: unknown,
  observed?: RuntimeTurnObservation): RuntimeTurnObservation | undefined {
  if (observed?.failed === false) return observed;
  if (!isVortexError(error)) {
    return observed ?? (error instanceof Error ? { sessionId, messageId, failed: true, error: error.message } : undefined);
  }
  const { code, message, details } = error;
  return { sessionId, messageId, failed: true, error: message || observed?.error, code, detailCode: details?.code,
    sysCode: typeof details?.sysCode === 'string' ? details.sysCode : undefined,
    httpStatus: typeof details?.status === 'number' ? details.status : undefined };
}

export function runtimeResult(sessionId: string, messageId: string, result?: HarnessTurnResult): RuntimeTurnObservation | undefined {
  if (result?.error) return result.complete === true ? undefined : { sessionId, messageId, failed: true, error: result.error };
  if (result?.accepted && result.complete !== false) return { sessionId, messageId, failed: false };
}

export function runtimeTerminal(sessionId: string, event: Extract<HarnessTurnEvent, { type: 'turn-failed' | 'turn-completed' }>) {
  return event.type === 'turn-failed' ? { sessionId, messageId: event.messageId, failed: true, error: event.error }
    : runtimeResult(sessionId, event.result.messageId, event.result);
}

export class RuntimeFailures {
  private readonly seats = new Map<string, { fingerprint: string; streak: number; seen: Set<string>; prompted?: string }>();

  observe(key: string, turn: RuntimeTurnObservation, fingerprint?: string): RuntimeFallbackFault | undefined {
    let state = this.seats.get(key);
    if (fingerprint !== undefined && state?.fingerprint !== fingerprint) {
      state = { fingerprint, streak: 0, seen: new Set() };
      this.seats.set(key, state);
    }
    if (!state) return;
    if (turn.failed && (runtimeTurnInterrupted(turn.error) || isLocalTransientTurnFailure(turn))) return;
    const id = turn.sessionId + '\0' + turn.messageId;
    if (state.seen.has(id)) return;
    state.seen.add(id);
    if (state.seen.size > 128) state.seen.delete(state.seen.values().next().value!);
    if (!turn.failed) { state.streak = 0; return; }
    state.streak += 1;
    const fault = classifyRuntimeTurnError(turn.error, turn.httpStatus) ?? (state.streak >= RUNTIME_FAILURE_THRESHOLD
      ? { kind: 'consecutive_failures' as const, summary: sanitizeRuntimeErrorSummary(turn.error ?? '') || '连续两次回合失败' } : undefined);
    return fault && { ...fault, identityFingerprint: state.fingerprint, at: new Date().toISOString() };
  }

  shouldPrompt(key: string, sessionId: string) { return this.seats.get(key)?.prompted !== sessionId; }
  allowRetry(key: string, { sessionId, messageId }: RuntimeTurnObservation) {
    this.seats.get(key)?.seen.delete(sessionId + '\0' + messageId);
  }
  prompted(key: string, sessionId: string) {
    const state = this.seats.get(key);
    if (state) state.prompted = sessionId;
  }
  reset(key: string) { this.seats.delete(key); }
}

export function bindingConfigFingerprint(ref: CoreIdentityRef, catalog: Catalog) {
  const { identity, harness } = resolveIdentity(catalog.resources, ref, {}, true);
  const gateway = identity?.gateway && catalog.resources.find((row): row is Gateway => row.kind === 'gateway' && row.id === identity.gateway);
  return configDigest({ identity: ref.identity, harness: harness && { id: harness.id, targetId: harness.targetId, entryPath: harness.entryPath },
    model: identity?.model ?? harness?.defaultModel, reasoningEffort: identity?.reasoningEffort ?? harness?.defaultReasoningEffort,
    gateway: identity?.gateway, gatewayDestination: gateway ? gatewayDestinationDigest(gateway) : undefined,
    accountId: identity?.accountId, accountPool: identity?.accountPool });
}

export const fallbackRunSchema = z.object({
  tried: z.array(hikooIdSchema),
  recoveryNotified: z.literal(true).optional(),
  stopped: z.literal(true).optional(),
  switchedAt: z.string().optional(),
  originRuntimeFault: runtimeFaultSchema.optional(),
  manualOverride: z.literal(true).optional(),
});
export type FallbackRun = z.output<typeof fallbackRunSchema>;

export type FallbackDecision = {
  mode: GroupFallbackConfig['mode'];
  maxWaitHours: number;
  waitHours: number | null;
  resetsAt: string | null;
  runtimeFault?: RuntimeFallbackFault;
} & (
  { decision: 'wait'; reason: 'within_threshold' } |
  { decision: 'fallback'; reason: 'threshold_exceeded' | 'primary_unavailable' | 'runtime_error'; recommendedFallback: string } |
  { decision: 'none_available'; reason: 'no_candidates_configured' | 'all_candidates_unavailable'; primaryUnavailable?: true }
);

type ChainSlot = { identity?: string; harness?: string; fallbackOrigin?: CoreIdentityRef; fallbackIdentities?: readonly string[]; fallbackRun?: FallbackRun };

export function runtimeFallbackPaused(slot: ChainSlot, ref: CoreIdentityRef, catalog: Catalog) {
  const fault = slot.fallbackRun?.stopped && slot.fallbackRun.originRuntimeFault;
  return Boolean(fault && [ref, slot.fallbackOrigin].some(binding => binding &&
    bindingConfigFingerprint(binding, catalog) === fault.identityFingerprint));
}

export function legacyBindingPermissionMode(slot: Pick<ChainSlot, 'identity' | 'fallbackOrigin'>, resources: readonly Resource[]) {
  return legacyPermissionIdentity(slot, resources)?.permissionMode;
}

export interface MemberFallbackStatus {
  active: boolean;
  origin?: CoreIdentityRef;
  originLabel?: string;
  originRecovered?: boolean;
  originAutoRestoreReady?: boolean;
  currentBucket?: string;
  decision?: FallbackDecision;
  recommendedLabel?: string;
}

const identityKey = (ref: CoreIdentityRef) => ref.identity ? 'identity:' + ref.identity : 'harness:' + ref.harness;

export { resolveFallbackRef } from './rules.js';

function fallbackCandidateRef(slot: ChainSlot, id: string, catalog: Catalog): CoreIdentityRef | undefined {
  const ref = resolveFallbackRef(catalog.resources, id);
  const same = ref.identity !== undefined ? ref.identity === slot.identity || ref.identity === slot.fallbackOrigin?.identity
    : ref.harness === slot.harness || ref.harness === slot.fallbackOrigin?.harness;
  return same ? undefined : ref;
}

export type FallbackIdentity = Pick<CoreIdentityItem, 'ref' | 'pendingSetup' | 'issues'>;
export type FallbackHarness = { id: string; available: boolean; granted?: boolean };

export async function unavailableFallbackBindings(host: PluginHostBridge, identities?: readonly FallbackIdentity[], harnesses?: readonly FallbackHarness[]) {
  const [items, engines] = await Promise.all([
    identities ?? host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true })
      .then(result => result.identities),
    harnesses ?? host.callCapability<{ harnesses: FallbackHarness[] }>('hikoo.core', 'harnesses.list', {})
      .then(result => result.harnesses).catch(() => undefined),
  ]);
  const unavailable = new Set(items.filter(item => item.pendingSetup || item.issues.some(issue => issue.severity === 'error'))
    .map(item => identityKey(item.ref)));
  for (const engine of engines ?? []) {
    if (!engine.available || engine.granted === false) unavailable.add(identityKey({ harness: engine.id }));
  }
  return unavailable;
}

function bindingUnavailableReason(ref: CoreIdentityRef, catalog: Catalog, adapterTargets: ReadonlySet<string>,
  unavailable: ReadonlySet<string>, tools?: Selection[]): 'unconfigured' | 'unavailable' | undefined {
  const { harness, issues } = resolveIdentity(catalog.resources, ref, { tools }, tools === undefined);
  if (!harness) return 'unconfigured';
  if (!adapterTargets.has(harness.targetId) || unavailable.has(identityKey({ harness: harness.id })) || unavailable.has(identityKey(ref)) ||
    issues.some(issue => issue.severity === 'error')) return 'unavailable';
}

export function resolveChainUsability(slot: ChainSlot, catalog: Catalog, adapterTargets: ReadonlySet<string>,
  unavailable: ReadonlySet<string>, tools?: Selection[]) {
  const ref = slot.identity ? { identity: slot.identity } : { harness: slot.harness! };
  const currentReason = bindingUnavailableReason(ref, catalog, adapterTargets, unavailable, tools);
  const firstAvailableFallback = slot.fallbackIdentities?.find(id => {
    const candidate = fallbackCandidateRef(slot, id, catalog);
    return candidate && !bindingUnavailableReason(candidate, catalog, adapterTargets, unavailable, tools);
  });
  return { currentAvailable: !currentReason, ...(currentReason && { currentReason }),
    ...(firstAvailableFallback && { firstAvailableFallback }), anyAvailable: !currentReason || Boolean(firstAvailableFallback) };
}

export function fallbackSetupRequired(details?: { memberId: string }) {
  return failedPrecondition('请先为当前身份或备选身份配置可用引擎。', { code: 'HARNESS_UNCONFIGURED', ...details });
}

export async function memberFallbackStatus(group: ProjectGroup, member: ProjectGroupMember, catalog: Catalog,
  adapterTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session?: Parameters<typeof scopedQuota>[3], bucketedTargets = quota.bucketedTargets(),
  runtimeFault?: RuntimeFallbackFault): Promise<MemberFallbackStatus | undefined> {
  if (member.disabled) return;
  return bindingFallbackStatus(member, group.fallback, memberRef(member), catalog, adapterTargets, unavailable, quota, session, bucketedTargets,
    member.fallbackRun?.stopped && !runtimeFault ? [] : member.fallbackRun?.tried, memberTools(group, member), runtimeFault);
}

export async function secretaryFallbackStatus(config: SecretaryConfig, catalog: Catalog,
  interactiveTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session?: Parameters<typeof scopedQuota>[3], bucketedTargets = quota.bucketedTargets(),
  runtimeFault?: RuntimeFallbackFault): Promise<MemberFallbackStatus | undefined> {
  if (!config.enabled) return;
  return bindingFallbackStatus(config, config.fallback, config, catalog, interactiveTargets, unavailable, quota, session,
    bucketedTargets, config.fallbackRun?.tried, undefined, runtimeFault);
}

function quotaCoversModel(snapshot: UnifiedQuotaSnapshot, buckets?: readonly string[]) {
  if (!buckets?.length) return true;
  if (snapshot.bucket) return buckets.includes(snapshot.bucket);
  if (snapshot.state === 'unsupported' || (typeof snapshot.remaining === 'number' && snapshot.remaining > 0)) return true;
  return snapshot.windows?.some(window => !window.bucket || buckets.includes(window.bucket)) === true;
}

async function bindingFallbackStatus(slot: ChainSlot,
  policy: Partial<GroupFallbackConfig> | undefined, current: { identity?: string; harness?: string }, catalog: Catalog,
  adapterTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session: Parameters<typeof scopedQuota>[3], bucketedTargets: ReadonlySet<string>,
  triedIdentities?: readonly string[], tools?: Selection[], runtimeFault?: RuntimeFallbackFault): Promise<MemberFallbackStatus | undefined> {
  const { fallbackOrigin: origin } = slot;
  const primaryUnavailable = !resolveChainUsability(current, catalog, adapterTargets, unavailable).currentAvailable;
  if (!runtimeFault && !primaryUnavailable && !origin && !slot.fallbackIdentities?.length && !policy) return;
  const { scope, snapshot: currentQuota } = primaryUnavailable ? {} : await scopedQuota(quota, current, catalog, session, bucketedTargets);
  const available = (ref: CoreIdentityRef) => !bindingUnavailableReason(ref, catalog, adapterTargets, unavailable, tools);
  const candidates = new Map(await Promise.all((runtimeFault || primaryUnavailable || isBlockingExhaustion(currentQuota) ? slot.fallbackIdentities ?? [] : []).map(async identity => {
    const ref = fallbackCandidateRef(slot, identity, catalog);
    const projected = ref && available(ref) ? await scopedQuota(quota, ref, catalog, undefined, bucketedTargets) : undefined;
    return [identity, { exists: Boolean(projected && !projected.poolExhausted), quota: projected?.snapshot }] as const;
  })));
  const decision = decideFallback({
    nowMs: Date.now(), groupFallback: policy, member: slot, currentQuota,
    triedIdentities, primaryUnavailable, runtimeFault,
    resolveCandidate: identity => candidates.get(identity) ?? { exists: false },
  });
  if (!origin && !decision) return;
  const original = origin && resolveIdentity(catalog.resources, origin, {}, true);
  const originProjected = origin && await scopedQuota(quota, origin, catalog, undefined, bucketedTargets);
  const originQuota = originProjected?.snapshot;
  const originRecovered = Boolean(origin && available(origin) && !originProjected?.poolExhausted && !isBlockingExhaustion(originQuota));
  const originTracksQuota = Boolean(originProjected?.scope || original?.identity?.accountPool);
  const originBucket = originProjected?.scope?.bucket;
  const originBuckets = originProjected?.buckets ?? (originBucket ? [originBucket] : undefined);
  const autoQuota = originQuota && projectQuotaForBuckets(originQuota, originBuckets);
  const blockedOrigin = origin && slot.fallbackRun?.originRuntimeFault?.identityFingerprint === bindingConfigFingerprint(origin, catalog);
  const originAutoRestoreReady = !runtimeFault && !blockedOrigin && !slot.fallbackRun?.manualOverride && originRecovered && (autoQuota
    ? !autoQuota.stale && !autoQuota.errorKind && quotaCoversModel(autoQuota, originBuckets) && (autoQuota.state === 'unsupported' ||
      (autoQuota.state === 'ok' && quotaWarning(autoQuota, false) === undefined))
    : !originTracksQuota);
  const blockingBucket = scope?.bucket ?? quotaWarning(currentQuota, false)?.bucket;
  const recommended = decision?.decision === 'fallback' && resolveFallbackRef(catalog.resources, decision.recommendedFallback);
  const recommendedLabel = recommended ? resolveMemberIdentityName(recommended, catalog.resources) : undefined;
  return {
    active: Boolean(origin),
    ...(blockingBucket && { currentBucket: blockingBucket }),
    ...(decision && { decision }),
    ...(recommendedLabel && { recommendedLabel }),
    ...(origin && original && { origin, originLabel: original.identity?.name ?? original.harness?.name ?? origin.identity ?? origin.harness,
      originRecovered, originAutoRestoreReady }),
  };
}

export async function resolveManualFallbackTarget({ slot, requestedIdentityId, decision, catalog, adapterTargets, unavailable, quota, bucketedTargets,
  tools }: {
  slot: ChainSlot; requestedIdentityId?: string; decision?: FallbackDecision; catalog: Catalog; adapterTargets: ReadonlySet<string>;
  unavailable: ReadonlySet<string>; quota: GatewayQuota; bucketedTargets: ReadonlySet<string>; tools?: Selection[];
}) {
  const configured = slot.fallbackIdentities ?? [];
  if (requestedIdentityId !== undefined && !configured.includes(requestedIdentityId)) return;
  const recommended = decision?.decision === 'fallback' ? decision.recommendedFallback : undefined;
  const candidates = requestedIdentityId ? [requestedIdentityId] : recommended ? [...new Set([recommended, ...configured])] : configured;
  for (const identity of candidates) {
    const ref = fallbackCandidateRef(slot, identity, catalog);
    if (!ref || bindingUnavailableReason(ref, catalog, adapterTargets, unavailable, tools)) continue;
    const projected = await scopedQuota(quota, ref, catalog, undefined, bucketedTargets);
    if (!projected.poolExhausted && !isBlockingExhaustion(projected.snapshot)) return identity;
  }
}

export function fallbackWaitNotice({ waitHours, maxWaitHours }: FallbackDecision, bucket?: string) {
  const quota = bucket ? `的 ${quotaBucketLabel(bucket)} 模型额度` : '的额度';
  if (waitHours === null) return quota + '恢复时间未定';
  const wait = `预计等待 ${waitHours.toFixed(1)} 小时（阈值 ${maxWaitHours} 小时）`;
  return bucket ? `${quota}耗尽，${wait}` : wait;
}

export function fallbackSwitchNotice(name: string, label: string, decision: Extract<FallbackDecision, { decision: 'fallback' }>, bucket?: string) {
  const reason = decision.runtimeFault ? `运行时出错（${decision.runtimeFault.summary}）`
    : decision.reason === 'primary_unavailable' ? '当前身份未配置或不可用' : fallbackWaitNotice(decision, bucket);
  return `${name} ${reason}，已切换至备选身份 ${label} 续跑。`;
}

export function decideFallback({ nowMs, groupFallback, member, currentQuota, resolveCandidate, triedIdentities = [], primaryUnavailable = false, runtimeFault }: {
  nowMs: number; groupFallback?: Partial<GroupFallbackConfig>;
  member: { identity?: string; fallbackOrigin?: CoreIdentityRef; fallbackIdentities?: readonly string[] };
  currentQuota?: UnifiedQuotaSnapshot;
  resolveCandidate: (id: string) => { exists: boolean; quota?: UnifiedQuotaSnapshot };
  triedIdentities?: readonly string[];
  primaryUnavailable?: boolean;
  runtimeFault?: RuntimeFallbackFault;
}): FallbackDecision | undefined {
  if (!runtimeFault && !primaryUnavailable && !isBlockingExhaustion(currentQuota, nowMs)) return;
  const blockedQuota = runtimeFault || primaryUnavailable ? undefined : currentQuota;
  const windows = blockedQuota?.windows?.filter(window => classifyQuotaState({ windows: [window] }) === 'exhausted') ?? [];
  const reset = windows.length ? Math.max(...windows.map(window => Date.parse(window.resetsAt ?? '')))
    : Date.parse(blockedQuota?.resetsAt ?? '');
  const resetsAt = Number.isFinite(reset) ? new Date(reset).toISOString() : null;
  const waitHours = resetsAt === null ? null : Math.max(0, (reset - nowMs) / 3_600_000);
  const maxWaitHours = groupFallback?.maxWaitHours ?? defaultFallbackConfig.maxWaitHours;
  const mode = groupFallback?.mode ?? defaultFallbackConfig.mode;
  const timing = { waitHours, resetsAt, maxWaitHours, mode, ...(runtimeFault && { runtimeFault }) };
  if (waitHours !== null && waitHours <= maxWaitHours) return { ...timing, decision: 'wait', reason: 'within_threshold' };
  const { fallbackIdentities = [], fallbackOrigin, identity: current } = member;
  const recommendedFallback = fallbackIdentities.find(id => {
    if (id === current || id === fallbackOrigin?.identity || triedIdentities.includes(id)) return false;
    const { exists, quota } = resolveCandidate(id);
    return exists && !isBlockingExhaustion(quota, nowMs);
  });
  return recommendedFallback ? { ...timing, decision: 'fallback',
    reason: runtimeFault ? 'runtime_error' : primaryUnavailable ? 'primary_unavailable' : 'threshold_exceeded', recommendedFallback }
    : { ...timing, decision: 'none_available', reason: fallbackIdentities.length ? 'all_candidates_unavailable' : 'no_candidates_configured',
      ...(!runtimeFault && primaryUnavailable && { primaryUnavailable: true }) };
}
