import { classifyQuotaState, failedPrecondition, projectQuotaForBuckets, type CoreIdentityRef, type IdentitiesListResult, type PluginHostBridge, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { legacyPermissionIdentity, resolveIdentity, type Catalog, type Resource, type Selection } from '@hikoo-core/ai-scroll-spec';
import { hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { fallbackConfigSchema, type GroupFallbackConfig } from './contract.js';
import { isBlockingExhaustion, quotaBucketLabel, quotaWarning, scopedQuota, type GatewayQuota } from './quota.js';
import { memberRef, memberTools } from './rules.js';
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
export const fallbackRunSchema = z.object({
  tried: z.array(hikooIdSchema),
  recoveryNotified: z.literal(true).optional(),
  stopped: z.literal(true).optional(),
  switchedAt: z.string().optional(),
});
export type FallbackRun = z.output<typeof fallbackRunSchema>;

export type FallbackDecision = {
  mode: GroupFallbackConfig['mode'];
  maxWaitHours: number;
  waitHours: number | null;
  resetsAt: string | null;
} & (
  { decision: 'wait'; reason: 'within_threshold' } |
  { decision: 'fallback'; reason: 'threshold_exceeded' | 'primary_unavailable'; recommendedFallback: string } |
  { decision: 'none_available'; reason: 'no_candidates_configured' | 'all_candidates_unavailable'; primaryUnavailable?: true }
);

type ChainSlot = { identity?: string; harness?: string; fallbackOrigin?: CoreIdentityRef; fallbackIdentities?: readonly string[] };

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

export async function unavailableFallbackBindings(host: PluginHostBridge) {
  const [{ identities }, engines] = await Promise.all([
    host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true }),
    host.callCapability<{ harnesses: { id: string; available: boolean; granted?: boolean }[] }>(
      'hikoo.core', 'harnesses.list', {}).catch(() => undefined),
  ]);
  const unavailable = new Set(identities.filter(item => item.pendingSetup || item.issues.some(issue => issue.severity === 'error'))
    .map(item => identityKey(item.ref)));
  for (const engine of engines?.harnesses ?? []) {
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
  const firstAvailableFallback = slot.fallbackIdentities?.find(identity => identity !== slot.identity &&
    identity !== slot.fallbackOrigin?.identity && !bindingUnavailableReason({ identity }, catalog, adapterTargets, unavailable, tools));
  return { currentAvailable: !currentReason, ...(currentReason && { currentReason }),
    ...(firstAvailableFallback && { firstAvailableFallback }), anyAvailable: !currentReason || Boolean(firstAvailableFallback) };
}

export function fallbackSetupRequired(details?: { memberId: string }) {
  return failedPrecondition('请先为当前身份或备选身份配置可用引擎。', { code: 'HARNESS_UNCONFIGURED', ...details });
}

export async function memberFallbackStatus(group: ProjectGroup, member: ProjectGroupMember, catalog: Catalog,
  adapterTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session?: Parameters<typeof scopedQuota>[3], bucketedTargets = quota.bucketedTargets()): Promise<MemberFallbackStatus | undefined> {
  if (member.disabled) return;
  return bindingFallbackStatus(member, group.fallback, memberRef(member), catalog, adapterTargets, unavailable, quota, session, bucketedTargets,
    member.fallbackRun?.stopped ? [] : member.fallbackRun?.tried, memberTools(group, member));
}

export async function secretaryFallbackStatus(config: SecretaryConfig, catalog: Catalog,
  interactiveTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session?: Parameters<typeof scopedQuota>[3], bucketedTargets = quota.bucketedTargets()): Promise<MemberFallbackStatus | undefined> {
  if (!config.enabled) return;
  return bindingFallbackStatus(config, config.fallback, config, catalog, interactiveTargets, unavailable, quota, session,
    bucketedTargets, config.fallbackRun?.tried);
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
  triedIdentities?: readonly string[], tools?: Selection[]): Promise<MemberFallbackStatus | undefined> {
  const { fallbackOrigin: origin } = slot;
  const primaryUnavailable = !resolveChainUsability(current, catalog, adapterTargets, unavailable).currentAvailable;
  if (!primaryUnavailable && !origin && !slot.fallbackIdentities?.length && !policy) return;
  const { scope, snapshot: currentQuota } = primaryUnavailable ? {} : await scopedQuota(quota, current, catalog, session, bucketedTargets);
  const available = (ref: CoreIdentityRef) => !bindingUnavailableReason(ref, catalog, adapterTargets, unavailable, tools);
  const candidates = new Map(await Promise.all((primaryUnavailable || isBlockingExhaustion(currentQuota) ? slot.fallbackIdentities ?? [] : []).map(async identity => {
    const ref = { identity };
    const exists = available(ref);
    const projected = exists ? await scopedQuota(quota, ref, catalog, undefined, bucketedTargets) : undefined;
    return [identity, { exists: exists && !projected?.poolExhausted, quota: projected?.snapshot }] as const;
  })));
  const decision = decideFallback({
    nowMs: Date.now(), groupFallback: policy, member: slot, currentQuota,
    triedIdentities, primaryUnavailable,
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
  const originAutoRestoreReady = originRecovered && (autoQuota
    ? !autoQuota.stale && !autoQuota.errorKind && quotaCoversModel(autoQuota, originBuckets) && (autoQuota.state === 'unsupported' ||
      (autoQuota.state === 'ok' && quotaWarning(autoQuota, false) === undefined))
    : !originTracksQuota);
  const blockingBucket = scope?.bucket ?? quotaWarning(currentQuota, false)?.bucket;
  const recommendedLabel = decision?.decision === 'fallback'
    ? catalog.resources.find(resource => resource.kind === 'identity' && resource.id === decision.recommendedFallback)?.name
    : undefined;
  return {
    active: Boolean(origin),
    ...(blockingBucket && { currentBucket: blockingBucket }),
    ...(decision && { decision }),
    ...(recommendedLabel && { recommendedLabel }),
    ...(origin && original && { origin, originLabel: original.identity?.name ?? original.harness?.name ?? origin.identity ?? origin.harness,
      originRecovered, originAutoRestoreReady }),
  };
}

export function fallbackWaitNotice({ waitHours, maxWaitHours }: FallbackDecision, bucket?: string) {
  const quota = bucket ? `的 ${quotaBucketLabel(bucket)} 模型额度` : '的额度';
  if (waitHours === null) return quota + '恢复时间未定';
  const wait = `预计等待 ${waitHours.toFixed(1)} 小时（阈值 ${maxWaitHours} 小时）`;
  return bucket ? `${quota}耗尽，${wait}` : wait;
}

export function fallbackSwitchNotice(name: string, label: string, decision: Extract<FallbackDecision, { decision: 'fallback' }>, bucket?: string) {
  const reason = decision.reason === 'primary_unavailable' ? '当前身份未配置或不可用' : fallbackWaitNotice(decision, bucket);
  return `${name} ${reason}，已切换至备选身份 ${label} 续跑。`;
}

export function decideFallback({ nowMs, groupFallback, member, currentQuota, resolveCandidate, triedIdentities = [], primaryUnavailable = false }: {
  nowMs: number; groupFallback?: Partial<GroupFallbackConfig>;
  member: { identity?: string; fallbackOrigin?: CoreIdentityRef; fallbackIdentities?: readonly string[] };
  currentQuota?: UnifiedQuotaSnapshot;
  resolveCandidate: (id: string) => { exists: boolean; quota?: UnifiedQuotaSnapshot };
  triedIdentities?: readonly string[];
  primaryUnavailable?: boolean;
}): FallbackDecision | undefined {
  if (!primaryUnavailable && !isBlockingExhaustion(currentQuota, nowMs)) return;
  const blockedQuota = primaryUnavailable ? undefined : currentQuota;
  const windows = blockedQuota?.windows?.filter(window => classifyQuotaState({ windows: [window] }) === 'exhausted') ?? [];
  const reset = windows.length ? Math.max(...windows.map(window => Date.parse(window.resetsAt ?? '')))
    : Date.parse(blockedQuota?.resetsAt ?? '');
  const resetsAt = Number.isFinite(reset) ? new Date(reset).toISOString() : null;
  const waitHours = resetsAt === null ? null : Math.max(0, (reset - nowMs) / 3_600_000);
  const maxWaitHours = groupFallback?.maxWaitHours ?? defaultFallbackConfig.maxWaitHours;
  const mode = groupFallback?.mode ?? defaultFallbackConfig.mode;
  const timing = { waitHours, resetsAt, maxWaitHours, mode };
  if (waitHours !== null && waitHours <= maxWaitHours) return { ...timing, decision: 'wait', reason: 'within_threshold' };
  const { fallbackIdentities = [], fallbackOrigin, identity: current } = member;
  const recommendedFallback = fallbackIdentities.find(id => {
    if (id === current || id === fallbackOrigin?.identity || triedIdentities.includes(id)) return false;
    const { exists, quota } = resolveCandidate(id);
    return exists && !isBlockingExhaustion(quota, nowMs);
  });
  return recommendedFallback ? { ...timing, decision: 'fallback', reason: primaryUnavailable ? 'primary_unavailable' : 'threshold_exceeded', recommendedFallback }
    : { ...timing, decision: 'none_available', reason: fallbackIdentities.length ? 'all_candidates_unavailable' : 'no_candidates_configured',
      ...(primaryUnavailable && { primaryUnavailable: true }) };
}
