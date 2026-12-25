import { isDeepStrictEqual } from 'node:util';
import {
  classifyQuotaState, CORE_QUOTA_CHANGED_EVENT, HARNESS_ACCOUNTS_CHANGED_EVENT, isRuntimeQuotaCooldown, isValidQuotaBucket, isValidHikooId,
  normalizeModelFamilyBucket, normalizeQuotaBuckets, primaryQuotaWindowKey, projectQuotaForModel, projectQuotaSnapshot, quotaScopeKey, resolveHarnessAccountPool,
  type GatewayQuotaSnapshot, type HarnessAccountsChangedEvent, type HarnessAccountsListResult, type HarnessCapabilities, type HarnessModelQuotaResolution, type PluginHostBridge, type QuotaAlertLevel, type QuotaChangedEvent,
  type QuotaGetResult, type QuotaListResult, type QuotaScopeRef, type QuotaState, type QuotaWindow, type UnifiedQuotaSnapshot,
} from '@hikoo-core/ai-law-contracts';
import { resolveIdentity, resolveSessionRoute, type Catalog, type GroupMember, type SessionRoute } from '@hikoo-core/ai-scroll-spec';
import type { PluginEventBus } from '@hikoo-core/ai-tide-core/plugin';

const GATEWAY_CAPABILITY = 'gateway';
const GATEWAY_PLUGIN_ID = 'hikoo.gate-of-ai';
const QUOTA_STATES: QuotaState[] = ['ok', 'low', 'exhausted', 'unknown', 'unsupported'];
export const isBlockingExhaustion = (snapshot?: UnifiedQuotaSnapshot, now = Date.now()): boolean => snapshot?.state === 'exhausted'
  && !snapshot.stale && !snapshot.errorKind
  && (snapshot.source !== 'runtime-error' || Date.parse(snapshot.resetsAt ?? '') > now)
  && (snapshot.source !== 'response-header'
    || (typeof snapshot.remaining === 'number' && Number.isFinite(snapshot.remaining) && snapshot.remaining <= 0));
const scopeKey = quotaScopeKey;
const snapshotScope = ({ scope, scopeId, bucket }: Pick<UnifiedQuotaSnapshot, 'scope' | 'scopeId' | 'bucket'>): QuotaScopeRef =>
  ({ scope, id: scopeId, ...(bucket && { bucket }) });
export const quotaAlertCooldownMs = 60 * 60_000;
const NON_URGENT_COOLDOWN_MS = 5 * 60_000;

function remainingPercent({ usedPercent, remaining, limit }: Pick<QuotaWindow, 'usedPercent' | 'remaining' | 'limit'>) {
  if (typeof remaining === 'number' && Number.isFinite(remaining) && typeof limit === 'number' && limit > 0 && Number.isFinite(limit))
    return Math.min(100, Math.max(0, remaining / limit * 100));
  if (typeof usedPercent === 'number' && Number.isFinite(usedPercent)) return Math.min(100, Math.max(0, 100 - usedPercent));
}

export function quotaWarning(snapshot: UnifiedQuotaSnapshot | undefined, active: boolean, now = Date.now()) {
  if (!snapshot || snapshot.stale || snapshot.errorKind || snapshot.state === 'unsupported') return;
  const windows = snapshot.windows?.filter(window => !window.resetsAt || Date.parse(window.resetsAt) > now);
  const primaryKey = primaryQuotaWindowKey({ windows });
  const primary = windows?.find(window => window.key === primaryKey);
  const windowPercent = primary && remainingPercent(primary);
  const balancePercent = remainingPercent(snapshot);
  const useBalance = !primary?.status && balancePercent !== undefined && (windowPercent === undefined || balancePercent < windowPercent);
  const percent = useBalance ? balancePercent : windowPercent;
  const window = useBalance ? undefined : primary;
  const bucket = window?.bucket || snapshot.bucket;
  const resetsAt = window && !isRuntimeQuotaCooldown(snapshot) ? window.resetsAt : snapshot.resetsAt;
  const exhausted = snapshot.state === 'exhausted' && (!resetsAt || Date.parse(resetsAt) > now);
  if (!exhausted && window?.status !== 'low' && (percent === undefined ? snapshot.state !== 'low' : percent > 20)) return;
  return {
    state: exhausted ? 'exhausted' as const : 'low' as const,
    ...(bucket && { bucket }),
    priority: exhausted || (active && percent !== undefined && percent <= 10) ? 'high' as const : 'summary' as const,
    windowKey: useBalance ? 'balance' : primaryKey,
    ...(percent !== undefined && { remainingPercent: percent }),
    ...(resetsAt && Date.parse(resetsAt) > now && { resetsAt }),
    ...(snapshot.burnRate?.projectedExhaustedAt && Date.parse(snapshot.burnRate.projectedExhaustedAt) > now &&
      { predictedExhaustionAt: snapshot.burnRate.projectedExhaustedAt }),
  };
}

type QuotaAlertCycle = Pick<UnifiedQuotaSnapshot, 'scope' | 'scopeId' | 'bucket' | 'resetsAt'> & {
  level: QuotaAlertLevel;
  windowKey?: string;
};

export function isSameQuotaAlertCycle(a: QuotaAlertCycle, b: QuotaAlertCycle) {
  return a.scope === b.scope && a.scopeId === b.scopeId && a.bucket === b.bucket && a.level === b.level &&
    (a.windowKey || 'balance') === (b.windowKey || 'balance') &&
    (a.resetsAt && b.resetsAt ? Math.abs(Date.parse(a.resetsAt) - Date.parse(b.resetsAt)) <= 5 * 60_000 : !a.resetsAt && !b.resetsAt);
}

type QuotaAdapter = { targetId: string; capabilities?: Pick<HarnessCapabilities, 'quotaBuckets'> };
export function bucketedTargetsFromAdapters(adapters: readonly QuotaAdapter[]): ReadonlySet<string> {
  return new Set(adapters.filter(adapter => adapter.capabilities?.quotaBuckets === 'model-family').map(adapter => adapter.targetId));
}

const bucketLabels = new Map([
  ['gemini', 'Gemini'], ['gemini-argon', 'Gemini Argon'], ['claude', 'Claude'], ['3p', '第三方'],
  ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['spark', 'Spark'], ['codex', 'Codex'],
  ['openai', 'OpenAI'], ['deepseek', 'DeepSeek'], ['other', '其他'],
]);
export function quotaBucketLabel(bucket: string) { return bucketLabels.get(bucket) ?? bucket; }

type SessionQuota = {
  quotaScope?: QuotaScopeRef; gatewayId?: string; targetId?: string; servedModel?: string;
  status?: { metrics?: { model?: string } };
};
export type QuotaBucketsResolver = (targetId?: string, model?: string) =>
  readonly string[] | undefined | Promise<readonly string[] | undefined>;

function resolveQuotaIdentity(ref: { identity?: string; harness?: string } | undefined, catalog?: Catalog) {
  const identityRef = ref?.identity ? { identity: ref.identity } : ref?.harness ? { harness: ref.harness } : undefined;
  return identityRef && catalog && resolveIdentity(catalog.resources, identityRef, {}, true);
}

function quotaPoolOf(ref: { identity?: string; harness?: string }, catalog: Catalog) {
  const resolved = resolveQuotaIdentity(ref, catalog);
  if (resolved?.harness && resolveSessionRoute(resolved.identity).mode === 'account-pool') {
    return { targetId: resolved.harness.targetId, model: resolved.options.model };
  }
}

/** Resolves the declared quota buckets for a member/secretary identity's effective model. */
export async function effectiveModelBuckets(ref: { identity?: string; harness?: string } | undefined,
  catalog: Catalog | undefined, session: SessionQuota | undefined, resolve: QuotaBucketsResolver): Promise<readonly string[] | undefined> {
  const liveModel = session?.servedModel?.trim() || session?.status?.metrics?.model?.trim();
  if (liveModel && session?.targetId) return resolve(session.targetId, liveModel);
  const resolved = resolveQuotaIdentity(ref, catalog);
  const targetId = session?.targetId ?? resolved?.harness?.targetId;
  return resolve(targetId, liveModel || resolved?.options.model);
}

async function resolveScopedBuckets(
  quota: GatewayQuota, ref: { identity?: string; harness?: string }, catalog: Catalog,
  session?: SessionQuota, bucketedTargets = quota.bucketedTargets(),
): Promise<{ scope?: QuotaScopeRef; buckets?: readonly string[]; poolExhausted?: true; poolSnapshot?: UnifiedQuotaSnapshot }> {
  const scope = quotaScopeOf(ref, catalog, session, bucketedTargets);
  const pool = scope ? undefined : quotaPoolOf(ref, catalog);
  if (pool) {
    const { targetId, model } = pool;
    const buckets = await quota.resolveModelBuckets(targetId, model);
    return { buckets, ...await quota.resolvePoolScope(targetId, buckets) };
  }
  const buckets = scope && scope.scope !== 'gateway'
    ? await effectiveModelBuckets(ref, catalog, session, (target, model) => quota.resolveModelBuckets(target, model)) : undefined;
  return { scope, buckets };
}

/** Projects native and managed-account quota using the effective model. */
export async function scopedQuota(quota: GatewayQuota, ref: { identity?: string; harness?: string },
  catalog: Catalog, session?: SessionQuota, bucketedTargets = quota.bucketedTargets()) {
  const { scope, buckets, poolSnapshot, poolExhausted } = await resolveScopedBuckets(quota, ref, catalog, session, bucketedTargets);
  return { scope, buckets, poolExhausted, snapshot: poolSnapshot ?? quota.getScopeForBuckets(scope, buckets) };
}

export async function scopedExhausted(quota: GatewayQuota | undefined, ref: { identity?: string; harness?: string },
  catalog: Catalog, session?: SessionQuota, bucketedTargets = quota?.bucketedTargets()): Promise<boolean> {
  if (!quota) return false;
  const { scope, buckets, poolExhausted } = await resolveScopedBuckets(quota, ref, catalog, session, bucketedTargets);
  return poolExhausted === true || quota.isScopeExhaustedForBuckets(scope, buckets);
}
export function liveQuotaScope(session?: SessionQuota, bucketedTargets?: ReadonlySet<string>, configuredModel?: string): QuotaScopeRef | undefined {
  const scope = session?.quotaScope ?? (session?.gatewayId ? { scope: 'gateway', id: session.gatewayId } as const : undefined);
  if (scope?.scope !== 'harness') return scope;
  const { bucket: plannedBucket, ...shared } = scope;
  const bucket = session?.targetId && bucketedTargets?.has(session.targetId)
    ? normalizeModelFamilyBucket(session.servedModel?.trim() || session.status?.metrics?.model) ?? plannedBucket
      ?? normalizeModelFamilyBucket(configuredModel) : undefined;
  return bucket ? { ...shared, bucket } : shared;
}

export function quotaScopeForRoute(route: SessionRoute | null, harnessId?: string, bucket?: string): QuotaScopeRef | undefined {
  if (route?.mode === 'gateway') return { scope: 'gateway', id: route.gatewayId };
  if (route?.mode === 'account') return { scope: 'account', id: route.accountId };
  if (route?.mode === 'native' && harnessId) return { scope: 'harness', id: harnessId, ...(bucket && { bucket }) };
}

export function quotaScopeOf(ref: { identity?: string; harness?: string }, catalog: Catalog, session?: SessionQuota,
  bucketedTargets?: ReadonlySet<string>): QuotaScopeRef | undefined {
  const live = session?.quotaScope ?? liveQuotaScope(session);
  if (live && live.scope !== 'harness') return live;
  const resolved = resolveQuotaIdentity(ref, catalog);
  const quotaScope = live ?? quotaScopeForRoute(resolveSessionRoute(resolved?.identity), resolved?.harness?.id ?? ref.harness);
  return liveQuotaScope({ ...session, quotaScope, targetId: session?.targetId ?? resolved?.harness?.targetId },
    bucketedTargets, resolved?.options.model);
}

export function gatewayIdOf(member: GroupMember, catalog: Catalog, session?: SessionQuota): string | undefined {
  const scope = session ? liveQuotaScope(session) : quotaScopeOf(member, catalog);
  return scope?.scope === 'gateway' ? scope.id : undefined;
}

type GatewayQuotaReport = Omit<GatewayQuotaSnapshot, 'state'> & { state: QuotaState | 'rate_limited' };
const gatewaySnapshot = (snapshot: GatewayQuotaReport): GatewayQuotaSnapshot & UnifiedQuotaSnapshot =>
  ({ ...snapshot, state: snapshot.state === 'rate_limited' ? 'unknown' : snapshot.state,
    scope: 'gateway', scopeId: snapshot.gatewayId });
const validSnapshot = (snapshot: UnifiedQuotaSnapshot | undefined): snapshot is UnifiedQuotaSnapshot =>
  Boolean(snapshot && isValidHikooId(snapshot.scopeId) && QUOTA_STATES.includes(snapshot.state) && typeof snapshot.checkedAt === 'string'
    && (snapshot.bucket === undefined || isValidQuotaBucket(snapshot.bucket)));

export interface QuotaRefreshBatchResult {
  snapshots: UnifiedQuotaSnapshot[];
  attemptedKeys: string[];
  failedKeys: string[];
}

function isOutdatedQuotaRefresh(current: UnifiedQuotaSnapshot, incoming: UnifiedQuotaSnapshot) {
  const currentMs = Date.parse(current.checkedAt), incomingMs = Date.parse(incoming.checkedAt);
  if (Number.isFinite(currentMs) && (!Number.isFinite(incomingMs) || incomingMs < currentMs)) return true;
  if (incomingMs !== currentMs || incoming.stale || incoming.errorKind || incoming.state === 'exhausted') return false;
  return isBlockingExhaustion(current) || Boolean(current.errorKind && current.errorKind !== 'transient' && !current.stale);
}

export type QuotaAlertMeta = { level: QuotaAlertLevel; windowKey: string; resetsAt?: string; clearedAtMs?: number };
type QuotaAlertHandler = (snapshot: UnifiedQuotaSnapshot, alert: QuotaAlertMeta) => Promise<boolean>;
type SnapshotGroup = 'gateway' | 'core';
const snapshotGroup = (snapshot: UnifiedQuotaSnapshot): SnapshotGroup => snapshot.scope === 'gateway' ? 'gateway' : 'core';

export class GatewayQuota {
  private readonly snapshots = new Map<string, UnifiedQuotaSnapshot>();
  private readonly modelBuckets = new Map<string, readonly string[]>();
  private readonly modelBucketFlights = new Map<string, Promise<readonly string[] | undefined>>();
  private accountsRead?: Promise<HarnessAccountsListResult['accounts'] | undefined>;
  private readonly alertedCycles = new Set<QuotaAlertCycle & { expiresAt: number }>();
  private readonly clearedAt = new Map<string, number>();
  private readonly resetTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly idVersions = new Map<string, number>();
  private readonly clearVersions = new Map<string, number>();
  private readonly fullVersions: Record<SnapshotGroup, number> = { gateway: 0, core: 0 };
  private modelFamilyTargets: ReadonlySet<string> = new Set();
  private adaptersVersion = 0;
  private seq = 0;
  private clearedGatewayVersion = 0;
  private activeCount = 0;
  private disposed = false;
  private onQuotaAlert?: QuotaAlertHandler;
  private onChanged?: () => void;
  private readonly unsubscribe: (() => void)[];

  constructor(private readonly host: PluginHostBridge, private readonly events: PluginEventBus, private readonly resumeDeliveries: () => void) {
    const isGateway = (payload: unknown) => (payload as { pluginId?: string } | null)?.pluginId === GATEWAY_PLUGIN_ID;
    this.unsubscribe = [
      events.onTopic(`${GATEWAY_PLUGIN_ID}.quota.changed`, payload => {
        const { gatewayId, snapshot } = (payload as { gatewayId?: string; snapshot?: GatewayQuotaReport } | null) ?? {};
        if (!isValidHikooId(gatewayId) || snapshot?.gatewayId !== gatewayId
          || (snapshot.source !== 'adapter-query' && snapshot.source !== 'runtime-error' && snapshot.source !== 'response-header')) return;
        const unified = gatewaySnapshot(snapshot);
        if (!validSnapshot(unified)) return;
        this.activeCount = Math.max(this.activeCount, 1);
        this.consume(unified, { gatewayId });
      }),
      events.onTopic(CORE_QUOTA_CHANGED_EVENT, payload => {
        const { scope, scopeId, bucket, snapshot } = (payload as Partial<QuotaChangedEvent> | null) ?? {};
        if ((scope !== 'gateway' && scope !== 'account' && scope !== 'harness') || !isValidHikooId(scopeId)
          || (bucket !== undefined && !isValidQuotaBucket(bucket))) return;
        if (snapshot === null) this.clearScope({ scope, id: scopeId, bucket });
        else if (validSnapshot(snapshot) && snapshot.scope === scope && snapshot.scopeId === scopeId && snapshot.bucket === bucket)
          this.consume(snapshot);
      }),
      events.onTopic('opendata.changed', payload => {
        const kind = (payload as { kind?: string } | null)?.kind;
        if (kind === 'gateway') void this.syncGateways();
        if (kind === 'harness' || kind === 'account') void this.syncCore();
        if (kind === 'identity') {
          this.changed({ identityChanged: true });
          this.resumeDeliveries();
        }
      }),
      events.onTopic(HARNESS_ACCOUNTS_CHANGED_EVENT, payload => {
        const event = payload as HarnessAccountsChangedEvent | undefined;
        this.accountsRead = undefined;
        const refresh = event?.action === 'removed' || event?.action === 'auth-changed' ? this.syncCore() : Promise.resolve();
        void refresh.then(() => {
          if (this.disposed) return;
          this.changed({ accountsChanged: true });
          this.resumeDeliveries();
        });
      }),
      events.onTopic('throne.reconnected', () => this.reload()),
      events.onTopic('throne.registry.changed', () => this.reload()),
      events.onTopic('throne.plugin.updated', payload => { if (isGateway(payload)) void this.syncGateways(); }),
      events.onTopic('throne.plugin.started', payload => {
        if (!isGateway(payload)) return;
        this.activeCount++;
        void this.syncGateways();
      }),
      events.onTopic('throne.plugin.stopped', payload => {
        if (!isGateway(payload)) return;
        this.activeCount = Math.max(0, this.activeCount - 1);
        if (this.activeCount) void this.syncGateways();
        else this.clearGateways();
      }),
      events.onTopic('throne.worker.exited', payload => { if (isGateway(payload)) this.clearGateways(); }),
    ];
  }

  setAlertHandler(handler: QuotaAlertHandler) { this.onQuotaAlert = handler; }
  setChangeHandler(handler: () => void) { this.onChanged = handler; }
  bucketedTargets(): ReadonlySet<string> { return this.modelFamilyTargets; }

  private reload() {
    this.modelBuckets.clear();
    this.modelBucketFlights.clear();
    this.accountsRead = undefined;
    void this.syncAll();
  }

  /** Cached lookup of the harness adapter's declared bucket IDs for a model via `hikoo.core`. */
  resolveModelBuckets(targetId?: string, model?: string): Promise<readonly string[] | undefined> {
    const target = targetId?.trim(), name = model?.trim();
    if (this.disposed || !target || !name) return Promise.resolve(undefined);
    const key = `${target}\0${name.toLowerCase()}`;
    if (this.modelBuckets.has(key)) return Promise.resolve(this.modelBuckets.get(key));
    const existing = this.modelBucketFlights.get(key);
    if (existing) return existing;
    const flight = this.host.callCapability<HarnessModelQuotaResolution>(
      'hikoo.core', 'harnesses.resolveModelQuotaBuckets', { targetId: target, model: name }, { pluginId: 'vortex.core' },
    ).then(result => {
      const buckets = normalizeQuotaBuckets(result?.quotaBuckets);
      if (buckets && this.modelBucketFlights.get(key) === flight) {
        if (this.modelBuckets.size >= 512) this.modelBuckets.delete(this.modelBuckets.keys().next().value!);
        this.modelBuckets.set(key, buckets);
      }
      return buckets;
    }).catch(() => undefined).finally(() => {
      if (this.modelBucketFlights.get(key) === flight) this.modelBucketFlights.delete(key);
    });
    this.modelBucketFlights.set(key, flight);
    return flight;
  }

  private readAccounts(): Promise<HarnessAccountsListResult['accounts'] | undefined> {
    if (this.accountsRead) return this.accountsRead;
    const read = this.host.callCapability<HarnessAccountsListResult>('hikoo.core', 'harnessAccounts.list', {}, { pluginId: 'vortex.core' })
      .then(result => Array.isArray(result?.accounts) ? result.accounts : undefined).catch(() => undefined)
      .then(accounts => {
        if (this.disposed) return;
        if (this.accountsRead !== read) return this.readAccounts();
        if (!accounts) this.accountsRead = undefined;
        return accounts;
      });
    return this.accountsRead = read;
  }

  private async poolAccounts(targetId: string) {
    return (await this.readAccounts())?.filter(account => account.targetId === targetId);
  }

  async resolvePoolScope(targetId: string, buckets?: readonly string[]) {
    const accounts = await this.poolAccounts(targetId);
    if (!accounts) return {};
    const rows = accounts.map(account => {
      const scope: QuotaScopeRef = { scope: 'account', id: account.id };
      const quota = this.getScope(scope) ?? account.quota;
      return { ...account, quota };
    });
    const now = Date.now();
    const { selectedAccountId, earliestResetAt, candidates } = resolveHarnessAccountPool(targetId, rows, now, buckets);
    if (selectedAccountId) {
      const scope: QuotaScopeRef = { scope: 'account', id: selectedAccountId };
      const snapshot = rows.find(row => row.id === selectedAccountId)?.quota;
      return { scope, ...(snapshot && { poolSnapshot: projectQuotaForModel(projectQuotaSnapshot(snapshot, now), buckets) }) };
    }
    const enabled = candidates.filter(candidate => candidate.enabled);
    if (!enabled.length) return {};
    const checkedAt = new Date(now).toISOString();
    if (enabled.every(candidate => candidate.tier === 'exhausted' || candidate.tier === 'cooldown')) {
      const first = enabled.find(candidate => candidate.resetsAt === earliestResetAt) ?? enabled[0];
      const poolSnapshot: UnifiedQuotaSnapshot = { scope: 'account', scopeId: first.accountId,
        state: 'exhausted', source: 'adapter-query', checkedAt, ...(earliestResetAt && { resetsAt: earliestResetAt }) };
      return { poolExhausted: true as const, poolSnapshot };
    }
    const authSnapshot = rows.find(row => row.enabled !== false && row.quota?.errorKind === 'auth')?.quota;
    if (authSnapshot) {
      return { poolSnapshot: authSnapshot.state === 'exhausted' ? { ...authSnapshot, state: 'unknown' as const } : authSnapshot };
    }
    const authCandidate = enabled.find(candidate => candidate.tier === 'unavailable' &&
      (candidate.reason === 'auth' || candidate.reason === 'logged-out'));
    if (!authCandidate) return {};
    const poolSnapshot: UnifiedQuotaSnapshot = { scope: 'account', scopeId: authCandidate.accountId,
      state: 'unknown', source: 'adapter-query', checkedAt, errorKind: 'auth' };
    return { poolSnapshot };
  }

  async resolveRefreshScopes(ref: { identity?: string; harness?: string }, catalog: Catalog, session?: SessionQuota, auto?: boolean): Promise<QuotaScopeRef[]> {
    const scope = quotaScopeOf(ref, catalog, session, this.bucketedTargets());
    if (scope) return [scope];
    const pool = quotaPoolOf(ref, catalog);
    if (!pool) return [];
    const accounts = await this.poolAccounts(pool.targetId) ?? [];
    return accounts.filter(account => account.enabled !== false &&
      (account.lastAuthState !== 'logged-out' || (auto !== true && account.isNative !== true)))
      .map(({ id }) => ({ scope: 'account', id }));
  }

  getScopeForBuckets(scope?: QuotaScopeRef, buckets?: readonly string[] | null): UnifiedQuotaSnapshot | undefined {
    const snapshot = this.getScope(scope);
    return snapshot && scope?.scope !== 'gateway' ? projectQuotaForModel(snapshot, buckets) : snapshot;
  }

  isScopeExhaustedForBuckets(scope?: QuotaScopeRef, buckets?: readonly string[] | null): boolean {
    return buckets?.length ? isBlockingExhaustion(this.getScopeForBuckets(scope, buckets)) : this.isScopeExhausted(scope, []);
  }

  private changed(payload: unknown) {
    this.events.emit('quota.changed', payload);
    this.onChanged?.();
  }

  getScope(scope?: QuotaScopeRef) {
    if (!scope) return undefined;
    const now = Date.now();
    const exact = this.snapshots.get(scopeKey(scope));
    const shared = scope.scope === 'harness' && scope.bucket ? this.snapshots.get(scopeKey({ scope: scope.scope, id: scope.id })) : undefined;
    const snapshot = shared && (!exact || (isRuntimeQuotaCooldown(exact) && Date.parse(exact.resetsAt ?? '') <= now)) ? shared : exact;
    if (snapshot?.source !== 'runtime-error' && snapshot?.windows?.some(window => window.bucket)) {
      return projectQuotaSnapshot(snapshot, now);
    }
    if (snapshot?.source !== 'runtime-error' || snapshot.state !== 'exhausted' || Date.parse(snapshot.resetsAt ?? '') > now) return snapshot;
    const { windows, resetsAt, message, remaining, ...rest } = snapshot;
    const active = windows?.filter(window => Date.parse(window.resetsAt ?? '') > now);
    const balance = remaining === 0 ? undefined : remaining;
    const state = active?.length || balance !== undefined ? classifyQuotaState({ remaining: balance, limit: rest.limit, windows: active }) : 'ok';
    const reset = active?.flatMap(window => window.resetsAt ?? []).sort()[0];
    return { ...rest, state, ...(active?.length && { windows: active }),
      ...(reset && { resetsAt: reset }), ...(balance !== undefined && { remaining: balance }) };
  }

  isScopeExhausted(scope?: QuotaScopeRef, modelBuckets?: readonly string[]): boolean {
    const snapshot = modelBuckets === undefined ? this.getScope(scope) : this.getScopeForBuckets(scope, modelBuckets);
    return isBlockingExhaustion(snapshot);
  }

  get(gatewayId?: string): GatewayQuotaSnapshot | undefined {
    const snapshot = this.getScope(gatewayId ? { scope: 'gateway', id: gatewayId } : undefined);
    if (snapshot && snapshot.source !== 'harness-event') return { ...snapshot, scope: 'gateway', gatewayId: snapshot.scopeId, source: snapshot.source };
  }

  isExhausted(gatewayId?: string) { return this.isScopeExhausted(gatewayId ? { scope: 'gateway', id: gatewayId } : undefined); }

  private clearAlerts(id: string) {
    for (const cycle of this.alertedCycles) if (scopeKey(snapshotScope(cycle)) === id) this.alertedCycles.delete(cycle);
  }

  private scheduleReset(key: string, scope?: QuotaScopeRef, readAt = -Infinity) {
    clearTimeout(this.resetTimers.get(key));
    this.resetTimers.delete(key);
    const snapshot = this.getScope(scope);
    if (!snapshot || !isBlockingExhaustion(snapshot)) return;
    const windowResets = snapshot.windows?.filter(window => classifyQuotaState({ windows: [window] }) === 'exhausted')
      .map(window => window.resetsAt) ?? [];
    const targetMs = Math.min(...[...windowResets, snapshot.resetsAt]
      .map(reset => Date.parse(reset ?? '')).filter(time => time > readAt));
    if (!Number.isFinite(targetMs)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, targetMs - Date.now()) + 50);
    const timer = setTimeout(() => {
      this.resetTimers.delete(key);
      const now = Date.now();
      // Preserve the next window's check even if this read fails.
      this.scheduleReset(key, scope, now);
      if (now >= targetMs) {
        this.changed({ scope: snapshot.scope, scopeId: snapshot.scopeId, ...(snapshot.bucket && { bucket: snapshot.bucket }) });
        if (snapshot.windows?.some(window => window.bucket) || (snapshot.source === 'runtime-error' && !this.isScopeExhausted(scope))) {
          this.resumeDeliveries();
        }
        void (snapshot.scope === 'gateway' ? this.syncGateways() : this.syncCore());
      }
    }, delay);
    timer.unref?.();
    this.resetTimers.set(key, timer);
  }

  private setSnapshot(key: string, snapshot?: UnifiedQuotaSnapshot, readAt?: number) {
    const previous = this.snapshots.get(key);
    const recovered = ((this.resetTimers.has(key) || isBlockingExhaustion(previous)) && !isBlockingExhaustion(snapshot))
      || (previous && snapshot && previous.windows?.some(({ bucket }) => bucket
        && isBlockingExhaustion(projectQuotaForModel(previous, [bucket]))
        && !isBlockingExhaustion(projectQuotaForModel(snapshot, [bucket]))));
    const percents = snapshot ? [remainingPercent(snapshot), ...(snapshot.windows ?? []).map(remainingPercent)]
      .filter((value): value is number => value !== undefined) : [];
    if (!snapshot || (!snapshot.stale && !snapshot.errorKind && snapshot.state === 'ok' && percents.every(value => value > 30))) {
      this.clearAlerts(key);
      this.clearedAt.set(key, Date.now());
    }
    if (snapshot) this.snapshots.set(key, snapshot);
    else this.snapshots.delete(key);
    this.scheduleReset(key, snapshot && snapshotScope(snapshot), readAt);
    return recovered;
  }

  private update(snapshot: UnifiedQuotaSnapshot) {
    const key = scopeKey(snapshotScope(snapshot));
    this.idVersions.set(key, ++this.seq);
    return this.setSnapshot(key, snapshot);
  }

  private clearScope(ref: QuotaScopeRef) {
    const { scope, id, bucket } = ref, key = scopeKey(ref);
    this.clearVersions.set(key, ++this.seq);
    if (scope === 'account') this.accountsRead = undefined;
    let recovered = false;
    for (const candidate of this.snapshots.keys()) {
      if (candidate !== key && (bucket !== undefined || !candidate.startsWith(key + ':'))) continue;
      if (this.setSnapshot(candidate)) recovered = true;
      this.idVersions.delete(candidate);
    }
    this.changed({ scope, scopeId: id, ...(bucket && { bucket }), snapshot: null });
    if (recovered) this.resumeDeliveries();
  }

  private clearedSince({ scope, scopeId: id, bucket }: UnifiedQuotaSnapshot, version: number) {
    return (this.clearVersions.get(scopeKey({ scope, id })) ?? 0) > version
      || (bucket !== undefined && (this.clearVersions.get(scopeKey({ scope, id, bucket })) ?? 0) > version);
  }

  private consume(snapshot: UnifiedQuotaSnapshot, legacy?: { gatewayId: string }) {
    const recovered = this.update(snapshot);
    this.changed({ scope: snapshot.scope, scopeId: snapshot.scopeId, ...(snapshot.bucket && { bucket: snapshot.bucket }), ...legacy });
    void this.alert(snapshot);
    if (recovered) this.resumeDeliveries();
  }

  private async alert(snapshot: UnifiedQuotaSnapshot) {
    const handler = this.onQuotaAlert;
    const now = Date.now();
    const warning = quotaWarning(snapshot, true, now);
    if (!handler || warning?.priority !== 'high') return;
    const { state: level, windowKey, resetsAt } = warning;
    const resetTime = resetsAt ? Date.parse(resetsAt) : NaN;
    const expiresAt = Number.isFinite(resetTime) ? resetTime : now + quotaAlertCooldownMs;
    if (expiresAt <= now) return;
    const { scope, scopeId, bucket } = snapshot;
    const entry = { scope, scopeId, bucket, windowKey, resetsAt, level, expiresAt };
    for (const cycle of this.alertedCycles) {
      if (cycle.expiresAt <= now) this.alertedCycles.delete(cycle);
      else if (isSameQuotaAlertCycle(cycle, entry)) return;
    }
    this.alertedCycles.add(entry);
    try {
      const handled = await handler(snapshot, { level, windowKey, resetsAt, clearedAtMs: this.clearedAt.get(scopeKey(snapshotScope(snapshot))) });
      if (!handled) entry.expiresAt = Math.min(entry.expiresAt, Date.now() + NON_URGENT_COOLDOWN_MS);
    } catch {
      this.alertedCycles.delete(entry);
    }
  }

  private hasProvider() {
    return this.host.listCapabilityProviders(GATEWAY_CAPABILITY).some(p => p.pluginId === GATEWAY_PLUGIN_ID);
  }

  private async query(input: { refresh: boolean; ids?: string[]; auto?: boolean }) {
    const clearedVersion = this.clearedGatewayVersion;
    const result = await this.host.callCapability<{ snapshots: GatewayQuotaReport[] }>(
      GATEWAY_CAPABILITY, 'gateways.quota.get', input, { pluginId: GATEWAY_PLUGIN_ID },
    );
    if (clearedVersion === this.clearedGatewayVersion) this.activeCount = Math.max(this.activeCount, 1);
    return result;
  }

  private merge(group: SnapshotGroup, version: number, snapshots: UnifiedQuotaSnapshot[], readAt: number) {
    if (this.disposed || this.fullVersions[group] > version) return;
    const incoming = new Map(snapshots.filter(validSnapshot).map(snapshot => [scopeKey(snapshotScope(snapshot)), snapshot]));
    const previous = [...this.snapshots].filter(([, snapshot]) => snapshotGroup(snapshot) === group).map(([key]) => key);
    let changed = false, recovered = false;
    for (const key of new Set([...previous, ...incoming.keys()])) {
      if ((this.idVersions.get(key) ?? 0) > version) continue;
      const snapshot = incoming.get(key);
      if (snapshot && this.clearedSince(snapshot, version)) continue;
      if (!isDeepStrictEqual(this.snapshots.get(key), snapshot)) changed = true;
      if (this.setSnapshot(key, snapshot, readAt)) recovered = true;
      if (!snapshot) this.idVersions.delete(key);
    }
    this.fullVersions[group] = version;
    if (changed) this.changed({ full: true });
    if (recovered) this.resumeDeliveries();
  }

  private async syncGateways() {
    const version = ++this.seq, clearedVersion = this.clearedGatewayVersion, readAt = Date.now();
    const result = this.hasProvider() ? await this.query({ refresh: false }).catch(() => undefined) : { snapshots: [] };
    if (Array.isArray(result?.snapshots) && clearedVersion === this.clearedGatewayVersion)
      this.merge('gateway', version, result.snapshots.map(gatewaySnapshot), readAt);
  }

  private async syncCore() {
    const version = ++this.seq, readAt = Date.now();
    const [result, adapters] = await Promise.all([
      this.host.callCapability<QuotaListResult>('hikoo.core', 'quota.list', {}).catch(() => undefined),
      this.host.callCapability<QuotaAdapter[]>('harness.runtime', 'harness.listAdapters', {}).catch(() => undefined),
    ]);
    if (!this.disposed && Array.isArray(adapters) && version > this.adaptersVersion) {
      this.modelFamilyTargets = bucketedTargetsFromAdapters(adapters);
      this.adaptersVersion = version;
    }
    if (Array.isArray(result?.items))
      this.merge('core', version, result.items.filter(snapshot => snapshot?.scope === 'account' || snapshot?.scope === 'harness'), readAt);
  }

  async syncAll() { await Promise.all([this.syncGateways(), this.syncCore()]); }

  private applyRefreshedSnapshots(snapshots: UnifiedQuotaSnapshot[], payload: unknown, notify = false) {
    let changed = notify, recovered = false;
    for (const snapshot of snapshots) {
      const current = this.snapshots.get(scopeKey(snapshotScope(snapshot)));
      if (current && (isOutdatedQuotaRefresh(current, snapshot) || isDeepStrictEqual(current, snapshot))) continue;
      if (this.update(snapshot) && !snapshot.stale && !snapshot.errorKind) recovered = true;
      changed = true;
    }
    if (changed) this.changed(payload);
    if (recovered) this.resumeDeliveries();
  }

  private quotaRefreshResult(attemptedKeys: string[], replies: UnifiedQuotaSnapshot[]): QuotaRefreshBatchResult {
    const replied = new Set(replies.map(snapshot => scopeKey(snapshotScope(snapshot))));
    const snapshots: UnifiedQuotaSnapshot[] = [], failedKeys: string[] = [];
    for (const key of attemptedKeys) {
      const snapshot = replied.has(key) ? this.snapshots.get(key) : undefined;
      if (snapshot) snapshots.push(snapshot);
      if (!snapshot || (snapshot.errorKind && !snapshot.stale)) failedKeys.push(key);
    }
    return { snapshots, attemptedKeys, failedKeys };
  }

  async refreshIds(rawIds: string[], { auto }: { auto?: boolean } = {}): Promise<QuotaRefreshBatchResult> {
    const ids = [...new Set(rawIds.filter(isValidHikooId))].slice(0, 200);
    if (!ids.length || !this.hasProvider()) return this.quotaRefreshResult([], []);
    const attemptedKeys = ids.map(id => scopeKey({ scope: 'gateway', id }));
    const version = this.seq, clearedVersion = this.clearedGatewayVersion;
    const response = await this.query({ ids, refresh: true, ...(auto && { auto: true }) }).catch(() => undefined);
    if (this.disposed || clearedVersion !== this.clearedGatewayVersion || !Array.isArray(response?.snapshots))
      return this.quotaRefreshResult(attemptedKeys, []);
    const requested = new Set(ids);
    const snapshots: UnifiedQuotaSnapshot[] = response.snapshots
      .filter(report => requested.has(report?.gatewayId)).map(gatewaySnapshot).filter(validSnapshot)
      .filter(snapshot => !this.clearedSince(snapshot, version));
    this.applyRefreshedSnapshots(snapshots, { ids }, !auto);
    return this.quotaRefreshResult(attemptedKeys, snapshots);
  }

  async refreshScopes(rawScopes: readonly QuotaScopeRef[], { auto }: { auto?: boolean } = {}): Promise<QuotaRefreshBatchResult> {
    const gatewayIds: string[] = [];
    const coreScopes = new Map<string, QuotaScopeRef>();
    for (const scope of rawScopes) {
      if (!isValidHikooId(scope.id) || (scope.bucket !== undefined && !isValidQuotaBucket(scope.bucket))) continue;
      if (scope.scope === 'gateway') gatewayIds.push(scope.id);
      else if (scope.scope === 'account' || scope.scope === 'harness') {
        const key = scopeKey(scope);
        if (!coreScopes.has(key) && coreScopes.size < 200) coreScopes.set(key, scope);
      }
    }
    const version = this.seq;
    const [gatewayResult, coreResults] = await Promise.all([
      this.refreshIds(gatewayIds, { auto }),
      Promise.all([...coreScopes].map(async ([key, scope]) => {
        try {
          const result = await this.host.callCapability<QuotaGetResult>('hikoo.core', 'quota.refresh', {
            scope: scope.scope, scopeId: scope.id, ...(scope.bucket && { bucket: scope.bucket }),
            ...(auto && { auto: true }),
          });
          const snapshot = result?.snapshot ?? undefined;
          return validSnapshot(snapshot) && scopeKey(snapshotScope(snapshot)) === key ? snapshot : undefined;
        } catch { return undefined; }
      })),
    ]);
    const coreSnapshots = coreResults.filter((snapshot): snapshot is UnifiedQuotaSnapshot =>
      snapshot !== undefined && !this.clearedSince(snapshot, version));
    if (!this.disposed) this.applyRefreshedSnapshots(coreSnapshots, { scopes: coreSnapshots.map(snapshotScope) });
    return this.quotaRefreshResult(
      [...gatewayResult.attemptedKeys, ...coreScopes.keys()],
      [...gatewayResult.snapshots, ...coreSnapshots],
    );
  }

  private clearGateways() {
    this.clearedGatewayVersion = ++this.seq;
    this.activeCount = 0;
    let recovered = false;
    for (const [key, snapshot] of this.snapshots) {
      if (snapshot.scope !== 'gateway') continue;
      if (this.setSnapshot(key)) recovered = true;
      this.idVersions.delete(key);
    }
    this.changed({ cleared: true });
    if (recovered) this.resumeDeliveries();
  }

  dispose() {
    this.disposed = true;
    for (const off of this.unsubscribe) off();
    for (const timer of this.resetTimers.values()) clearTimeout(timer);
    this.resetTimers.clear();
    this.snapshots.clear();
    this.idVersions.clear();
    this.clearVersions.clear();
    this.alertedCycles.clear();
    this.clearedAt.clear();
    this.modelBuckets.clear();
    this.modelBucketFlights.clear();
    this.accountsRead = undefined;
  }
}
