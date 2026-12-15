import { classifyQuotaState, type CoreIdentityRef, type IdentitiesListResult, type PluginHostBridge, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { resolveIdentity, type Catalog, type Selection } from '@hikoo-core/ai-scroll-spec';
import { hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { fallbackConfigSchema, type GroupFallbackConfig } from './contract.js';
import { isBlockingExhaustion, quotaBucketLabel, quotaScopeOf, type GatewayQuota } from './quota.js';
import { memberRef, memberTools } from './rules.js';
import type { SecretaryConfig } from './secretary-store.js';
import type { ProjectGroup, ProjectGroupMember } from './store.js';

export const defaultFallbackConfig = fallbackConfigSchema.parse({});

export const fallbackOriginSchema = z.union([z.strictObject({ identity: hikooIdSchema }), z.strictObject({ harness: hikooIdSchema })]);
export const fallbackRunSchema = z.object({
  tried: z.array(hikooIdSchema),
  recoveryNotified: z.literal(true).optional(),
  stopped: z.literal(true).optional(),
});
export type FallbackRun = z.output<typeof fallbackRunSchema>;

export type FallbackDecision = {
  mode: GroupFallbackConfig['mode'];
  maxWaitHours: number;
  waitHours: number | null;
  resetsAt: string | null;
} & (
  { decision: 'wait'; reason: 'within_threshold' } |
  { decision: 'fallback'; reason: 'threshold_exceeded'; recommendedFallback: string } |
  { decision: 'none_available'; reason: 'no_candidates_configured' | 'all_candidates_unavailable' }
);

export interface MemberFallbackStatus {
  active: boolean;
  origin?: CoreIdentityRef;
  originLabel?: string;
  originRecovered?: boolean;
  currentBucket?: string;
  decision?: FallbackDecision;
  recommendedLabel?: string;
}

const identityKey = (ref: CoreIdentityRef) => ref.identity ? 'identity:' + ref.identity : 'harness:' + ref.harness;

export async function unavailableFallbackBindings(host: PluginHostBridge) {
  const { identities } = await host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true });
  return new Set(identities.filter(item => item.issues.some(issue => issue.severity === 'error')).map(item => identityKey(item.ref)));
}

export function memberFallbackStatus(group: ProjectGroup, member: ProjectGroupMember, catalog: Catalog,
  adapterTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session?: Parameters<typeof quotaScopeOf>[2], bucketedTargets = quota.bucketedTargets()): MemberFallbackStatus | undefined {
  if (member.disabled) return;
  return bindingFallbackStatus(member, group.fallback, memberRef(member), catalog, adapterTargets, unavailable, quota, session, bucketedTargets,
    member.fallbackRun?.stopped ? [] : member.fallbackRun?.tried, memberTools(group, member));
}

export function secretaryFallbackStatus(config: SecretaryConfig, catalog: Catalog,
  interactiveTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session?: Parameters<typeof quotaScopeOf>[2], bucketedTargets = quota.bucketedTargets()): MemberFallbackStatus | undefined {
  if (!config.enabled) return;
  return bindingFallbackStatus(config, config.fallback, config, catalog, interactiveTargets, unavailable, quota, session,
    bucketedTargets, config.fallbackRun?.tried);
}

function bindingFallbackStatus(slot: { identity?: string; fallbackOrigin?: CoreIdentityRef; fallbackIdentities?: readonly string[]; fallbackRun?: FallbackRun },
  policy: Partial<GroupFallbackConfig> | undefined, current: { identity?: string; harness?: string }, catalog: Catalog,
  adapterTargets: ReadonlySet<string>, unavailable: ReadonlySet<string>, quota: GatewayQuota,
  session: Parameters<typeof quotaScopeOf>[2], bucketedTargets: ReadonlySet<string>,
  triedIdentities?: readonly string[], tools?: Selection[]): MemberFallbackStatus | undefined {
  const { fallbackOrigin: origin } = slot;
  if (!origin && !slot.fallbackIdentities?.length && !policy) return;
  const scope = quotaScopeOf(current, catalog, session, bucketedTargets);
  const binding = (ref: CoreIdentityRef) => resolveIdentity(catalog.resources, ref, { tools }, tools === undefined);
  const available = (ref: CoreIdentityRef, { harness, issues }: ReturnType<typeof binding>) =>
    Boolean(harness && adapterTargets.has(harness.targetId) && !unavailable.has(identityKey(ref)) && !issues.some(issue => issue.severity === 'error'));
  const decision = decideFallback({
    nowMs: Date.now(), groupFallback: policy, member: slot, currentQuota: quota.getScope(scope),
    triedIdentities,
    resolveCandidate: identity => {
      const ref = { identity };
      return { exists: available(ref, binding(ref)), quota: quota.getScope(quotaScopeOf(ref, catalog, undefined, bucketedTargets)) };
    },
  });
  if (!origin && !decision) return;
  const original = origin && binding(origin);
  const recommendedLabel = decision?.decision === 'fallback'
    ? catalog.resources.find(resource => resource.kind === 'identity' && resource.id === decision.recommendedFallback)?.name
    : undefined;
  return {
    active: Boolean(origin),
    ...(scope?.bucket && { currentBucket: scope.bucket }),
    ...(decision && { decision }),
    ...(recommendedLabel && { recommendedLabel }),
    ...(origin && original && { origin, originLabel: original.identity?.name ?? original.harness?.name ?? origin.identity ?? origin.harness,
      originRecovered: available(origin, original) && !quota.isScopeExhausted(quotaScopeOf(origin, catalog, undefined, bucketedTargets)) }),
  };
}

export function fallbackWaitNotice({ waitHours, maxWaitHours }: FallbackDecision, bucket?: string) {
  const quota = bucket ? `的 ${quotaBucketLabel(bucket)} 模型额度` : '的额度';
  if (waitHours === null) return quota + '恢复时间未定';
  const wait = `预计等待 ${waitHours.toFixed(1)} 小时（阈值 ${maxWaitHours} 小时）`;
  return bucket ? `${quota}耗尽，${wait}` : wait;
}

export function decideFallback({ nowMs, groupFallback, member, currentQuota, resolveCandidate, triedIdentities = [] }: {
  nowMs: number; groupFallback?: Partial<GroupFallbackConfig>;
  member: { identity?: string; fallbackOrigin?: CoreIdentityRef; fallbackIdentities?: readonly string[] };
  currentQuota?: UnifiedQuotaSnapshot;
  resolveCandidate: (id: string) => { exists: boolean; quota?: UnifiedQuotaSnapshot };
  triedIdentities?: readonly string[];
}): FallbackDecision | undefined {
  if (!currentQuota || !isBlockingExhaustion(currentQuota, nowMs)) return;
  const windows = currentQuota.windows?.filter(window => classifyQuotaState({ windows: [window] }) === 'exhausted') ?? [];
  const reset = windows.length ? Math.max(...windows.map(window => Date.parse(window.resetsAt ?? '')))
    : Date.parse(currentQuota.resetsAt ?? '');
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
  return recommendedFallback ? { ...timing, decision: 'fallback', reason: 'threshold_exceeded', recommendedFallback }
    : { ...timing, decision: 'none_available', reason: fallbackIdentities.length ? 'all_candidates_unavailable' : 'no_candidates_configured' };
}
