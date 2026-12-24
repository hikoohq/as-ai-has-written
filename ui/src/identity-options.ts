import {
  isRuntimeQuotaCooldown,
  normalizeModelFamilyBucket,
  projectQuotaForBuckets,
  projectQuotaSnapshot,
  resolveHarnessAccountPool,
  runtimeQuotaCooldownEndsAt,
  type GatewayQuotaSnapshot,
  type HarnessAuthState,
  type QuotaScopeRef,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import {
  formatQuotaWindowLabel,
  shouldOmitQuotaBucketPrefix,
  type IdentityOption as RichIdentityOption,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { formatIdentityDisplayName } from "./identity-jump.js";
import { isIdentityItemPendingSetup } from "./pending-setup.js";
import {
  formatQuotaResetCountdown,
  formatQuotaUnitValue,
  windowRemainingPercent,
} from "./quota-alert-model.js";

export type InteractiveAdapterCapabilitiesMap = Record<string, { dispatchOnly?: boolean }>;

function encodeIdentityKey(ref?: { identity?: string; harness?: string }): string {
  if (ref?.identity?.trim()) return `identity:${ref.identity.trim()}`;
  if (ref?.harness?.trim()) return `harness:${ref.harness.trim()}`;
  return "";
}

function formatWindowRemainingSummary(quota?: UnifiedQuotaSnapshot, nowMs = Date.now()): string | undefined {
  if (!quota?.windows?.length) return undefined;
  const omitBucketPrefix = shouldOmitQuotaBucketPrefix(quota.windows);
  const parts = quota.windows
    .map((win) => {
      const remPct = windowRemainingPercent(win);
      const rawKey = win.key.trim();
      const rawLabel = win.label?.trim();
      const isBalance =
        (!rawLabel && rawKey.toLowerCase() === "balance") ||
        rawLabel?.toLowerCase() === "balance";
      const label = isBalance ? "" : formatQuotaWindowLabel(win, { omitBucketPrefix }).trim();
      const resetText = formatQuotaResetCountdown(win.resetsAt, nowMs);
      let metric: string | null = null;
      if (remPct !== undefined) {
        metric = label ? `${label} ${remPct}%` : `${remPct}%`;
      } else if (typeof win.remaining === "number" && Number.isFinite(win.remaining)) {
        const val = formatQuotaUnitValue(win.remaining, win.unit);
        metric = label ? `${label} ${val}` : val;
      }
      if (!metric) {
        if (!resetText) return null;
        return label
          ? t("written.quota.windowWithReset", "{metric}（{reset}）", { metric: label, reset: resetText })
          : resetText;
      }
      return resetText
        ? t("written.quota.windowWithReset", "{metric}（{reset}）", { metric, reset: resetText })
        : metric;
    })
    .filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function briefQuota(quota?: UnifiedQuotaSnapshot, nowMs = Date.now()): string | undefined {
  if (!quota || (quota.state !== "exhausted" && quota.state !== "low")) return undefined;
  const winText = formatWindowRemainingSummary(quota, nowMs);
  if (quota.state === "exhausted") {
    return winText
      ? t("written.quota.exhaustedValue", "已耗尽 · {value}", { value: winText })
      : t("written.quota.exhausted", "已耗尽");
  }
  if (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) {
    const val = formatQuotaUnitValue(quota.remaining, quota.unit);
    const base = quota.unit === "percent"
      ? t("written.quota.lowValue", "额度偏低 {value}", { value: val })
      : t("written.quota.lowBalanceValue", "余额偏低 {value}", { value: val });
    return winText ? `${base} · ${winText}` : base;
  }
  if (winText) return t("written.quota.lowValue", "额度偏低 {value}", { value: winText });
  return t("written.quota.low", "额度偏低");
}

function briefOkQuota(quota?: UnifiedQuotaSnapshot, nowMs = Date.now()): string | undefined {
  if (!quota || quota.state !== "ok") return undefined;
  const winText = formatWindowRemainingSummary(quota, nowMs);
  if (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) {
    if (quota.unit === "percent") return winText ? `${Math.round(quota.remaining)}% · ${winText}` : `${Math.round(quota.remaining)}%`;
    const base = t("written.quota.okBalanceValue", "额度正常 · 剩余 {value}", {
      value: formatQuotaUnitValue(quota.remaining, quota.unit),
    });
    return winText ? `${base} · ${winText}` : base;
  }
  if (winText) {
    return t("written.quota.okBalanceValue", "额度正常 · 剩余 {value}", { value: winText });
  }
  return undefined;
}

export type QuotaSnapshotMap = ReadonlyMap<string, UnifiedQuotaSnapshot>;

/**
 * Resolves the untrimmed provider/account snapshot from `quotaMap` for a projected identity quota,
 * so hover tooltips can expand every bucket while the inline capsule stays on the projected window.
 */
export function resolveFullQuotaSnapshotForProjected(
  projected: UnifiedQuotaSnapshot | null | undefined,
  quotaMap: QuotaSnapshotMap | ReadonlyMap<string, UnifiedQuotaSnapshot> | null | undefined,
): UnifiedQuotaSnapshot | null {
  if (!projected || !quotaMap) return null;
  const shared = quotaMap.get(`${projected.scope}:${projected.scopeId}`);
  if (!shared || shared === projected) return null;
  return shared;
}

export interface QuotaPoolAccountSummary {
  id: string;
  targetId: string;
  label?: string;
  enabled?: boolean;
  priority?: number;
  lastAuthState?: HarnessAuthState;
  quota?: UnifiedQuotaSnapshot | null;
}

export interface IdentityOptionSource {
  id?: string;
  ref?: { identity?: string; harness?: string };
  default?: boolean;
  name: string;
  avatar?: string | null;
  description?: string;
  userTags?: readonly string[];
  targetId?: string;
  harnessId?: string;
  harness?: string;
  model?: string;
  reasoningEffort?: string;
  quotaBuckets?: readonly string[];
  quotaScopeBucket?: string;
  gateway?: string;
  gatewayName?: string;
  accountId?: string;
  accountPool?: boolean;
  accountLabel?: string;
  tools?: readonly { kind: string; id: string }[];
  resolvedTools?: readonly { kind: string; id: string }[];
  pendingSetup?: boolean;
  issues?: readonly unknown[];
}

function quotaMapKey(scope: string, scopeId: string, bucket?: string): string {
  const b = bucket?.trim();
  return b ? `${scope}:${scopeId}:${b}` : `${scope}:${scopeId}`;
}

function resolveAccountPoolSnapshot(
  item: IdentityOptionSource,
  quotaMap: QuotaSnapshotMap | undefined,
  quotaAccounts: readonly QuotaPoolAccountSummary[] | undefined,
  buckets: readonly string[] | undefined,
  nowMs: number,
): {
  quotaState?: "ok" | "low" | "exhausted";
  quotaText?: string;
  activeAccountId?: string;
  quota?: UnifiedQuotaSnapshot;
  quotaFullSnapshot?: UnifiedQuotaSnapshot;
  authError?: boolean;
} {
  const targetId = item.targetId?.trim();
  if (!targetId || !quotaAccounts?.length) return {};
  const targetAccounts = quotaAccounts
    .filter((acc) => acc.targetId === targetId)
    .map((acc, idx) => {
      const fromMap = quotaMap?.get(quotaMapKey("account", acc.id));
      let quota = acc.quota ?? null;
      if (fromMap && fromMap.scope === "account" && fromMap.scopeId === acc.id) {
        const curMs = quota ? Date.parse(quota.checkedAt) : -Infinity;
        const mapMs = Date.parse(fromMap.checkedAt);
        if (!quota || !Number.isFinite(curMs) || (Number.isFinite(mapMs) && mapMs >= curMs)) {
          quota = fromMap;
        }
      }
      return {
        id: acc.id,
        targetId: acc.targetId,
        label: acc.label ?? acc.id,
        enabled: acc.enabled !== false,
        priority: acc.priority ?? idx + 1,
        lastAuthState: acc.lastAuthState ?? "unknown",
        createdAt: "",
        updatedAt: "",
        quota,
      };
    });
  if (targetAccounts.length === 0) return {};

  const decision = resolveHarnessAccountPool(targetId, targetAccounts, nowMs, buckets);
  if (decision.selectedAccountId) {
    const winner = targetAccounts.find((acc) => acc.id === decision.selectedAccountId);
    const winnerFull = winner?.quota ? projectQuotaSnapshot(winner.quota, nowMs) : undefined;
    const snap = winnerFull ? projectQuotaForBuckets(winnerFull, buckets) : undefined;
    const quotaState =
      snap && (snap.state === "ok" || snap.state === "low" || snap.state === "exhausted") ? snap.state : undefined;
    const quotaText =
      quotaState === "ok" ? briefOkQuota(snap, nowMs) : quotaState ? briefQuota(snap, nowMs) : undefined;
    return {
      quotaState,
      quotaText,
      activeAccountId: decision.selectedAccountId,
      ...(snap ? { quota: snap } : {}),
      ...(winnerFull ? { quotaFullSnapshot: winnerFull } : {}),
    };
  }

  const enabledAccounts = targetAccounts.filter((acc) => acc.enabled);
  const enabledAuthAccount = enabledAccounts.find(
    (acc) => acc.quota?.errorKind === "auth" || acc.lastAuthState === "logged-out",
  );
  const enabledCandidates = decision.candidates.filter((cand) => cand.enabled);
  const allEnabledExhausted =
    enabledCandidates.length > 0 &&
    enabledCandidates.every((cand) => cand.tier === "exhausted" || cand.tier === "cooldown");

  // Mixed auth + exhausted or pure auth-error pool: propagate auth error instead of swallowing to {} or mislabeling exhausted (#19).
  if (enabledAuthAccount && !allEnabledExhausted) {
    const rawAuthQuota = enabledAuthAccount.quota ?? {
      scope: "account" as const,
      scopeId: enabledAuthAccount.id,
      state: "unknown" as const,
      source: "adapter-query" as const,
      checkedAt: new Date(nowMs).toISOString(),
      errorKind: "auth" as const,
    };
    const authFull = projectQuotaSnapshot(rawAuthQuota, nowMs);
    const authSnap = projectQuotaForBuckets(authFull, buckets);
    return {
      quotaText: t("written.quota.authRequired", "凭据异常 · 需登录"),
      quota: authSnap,
      quotaFullSnapshot: authFull,
      authError: true,
    };
  }

  if (!allEnabledExhausted) return {};

  const firstEnabled = enabledAccounts.find((acc) => acc.quota);
  const fallbackFull = firstEnabled?.quota ? projectQuotaSnapshot(firstEnabled.quota, nowMs) : undefined;
  const fallbackSnap = fallbackFull ? projectQuotaForBuckets(fallbackFull, buckets) : undefined;
  const winText = formatWindowRemainingSummary(fallbackSnap, nowMs);
  const resetText = formatQuotaResetCountdown(decision.earliestResetAt, nowMs);
  const quotaText = winText
    ? t("written.quota.exhaustedValue", "已耗尽 · {value}", { value: winText })
    : resetText
      ? t("written.quota.poolExhaustedReset", "顺序池已耗尽（{reset}）", { reset: resetText })
      : t("written.quota.poolExhausted", "顺序池已耗尽");
  return {
    quotaState: "exhausted",
    quotaText,
    ...(fallbackSnap ? { quota: fallbackSnap } : {}),
    ...(fallbackFull ? { quotaFullSnapshot: fallbackFull } : {}),
  };
}

export function hasAuthQuotaError(
  item: IdentityOptionSource,
  quotaMap?: QuotaSnapshotMap,
  quotaAccounts?: readonly QuotaPoolAccountSummary[],
  nowMs = Date.now(),
): boolean {
  const buckets = item.gateway?.trim() ? undefined : item.quotaBuckets;
  if (item.accountPool && !item.gateway?.trim() && !item.accountId?.trim()) {
    const poolRes = resolveAccountPoolSnapshot(item, quotaMap, quotaAccounts, buckets, nowMs);
    return Boolean(poolRes.authError || poolRes.quota?.errorKind === "auth");
  }
  const scope = resolveIdentityQuotaScope(item, quotaMap, quotaAccounts, nowMs);
  if (!scope) return false;
  let snap: UnifiedQuotaSnapshot | undefined;
  if (scope.scope === "harness") {
    const family = item.quotaScopeBucket?.trim() || normalizeModelFamilyBucket(item.model);
    snap =
      (family ? quotaMap?.get(quotaMapKey("harness", scope.id, family)) : undefined) ??
      quotaMap?.get(quotaMapKey("harness", scope.id));
  } else {
    snap = quotaMap?.get(quotaMapKey(scope.scope, scope.id));
  }
  if (snap?.errorKind === "auth") return true;
  if (scope.scope === "account" && quotaAccounts?.length) {
    const acc = quotaAccounts.find((a) => a.id === scope.id);
    if (acc?.quota?.errorKind === "auth" || acc?.lastAuthState === "logged-out") return true;
  }
  return false;
}

export function resolveIdentityQuotaScope(
  item: IdentityOptionSource,
  quotaMap?: QuotaSnapshotMap,
  quotaAccounts?: readonly QuotaPoolAccountSummary[],
  nowMs = Date.now(),
): QuotaScopeRef | null {
  if (item.gateway?.trim()) return { scope: "gateway", id: item.gateway.trim() };
  if (item.accountId?.trim()) return { scope: "account", id: item.accountId.trim() };
  if (item.accountPool) {
    const resolved = resolveAccountPoolSnapshot(item, quotaMap, quotaAccounts, item.quotaBuckets, nowMs);
    return resolved.activeAccountId ? { scope: "account", id: resolved.activeAccountId } : null;
  }
  const harnessId = item.harnessId?.trim() || item.ref?.harness?.trim();
  return harnessId ? { scope: "harness", id: harnessId } : null;
}

function quotaSnapshotDegradationRank(snapshot: UnifiedQuotaSnapshot): number {
  if (snapshot.errorKind && !snapshot.stale && snapshot.errorKind !== "transient") return 3;
  if (snapshot.state === "exhausted") return 2;
  if (snapshot.stale || snapshot.errorKind === "transient") return 1;
  return 0;
}

export function mergeQuotaSnapshot(
  prev: QuotaSnapshotMap,
  scope: string | undefined,
  scopeId: string | undefined,
  snapshot: UnifiedQuotaSnapshot | GatewayQuotaSnapshot | null | undefined,
): QuotaSnapshotMap {
  if (!snapshot || !scope || !scopeId || typeof snapshot.checkedAt !== "string") return prev;
  let unified: UnifiedQuotaSnapshot | null = null;
  if (scope === "gateway" && "gatewayId" in snapshot) {
    if (snapshot.gatewayId === scopeId) unified = { ...snapshot, scope: "gateway", scopeId };
  } else if ("scope" in snapshot && snapshot.scope === scope && snapshot.scopeId === scopeId) {
    unified = snapshot as UnifiedQuotaSnapshot;
  }
  if (!unified) return prev;
  const key = quotaMapKey(unified.scope, unified.scopeId, unified.bucket);
  const existing = prev.get(key);
  if (existing) {
    const prevMs = Date.parse(existing.checkedAt);
    const nextMs = Date.parse(unified.checkedAt);
    if (Number.isFinite(prevMs)) {
      if (!Number.isFinite(nextMs) || nextMs < prevMs) return prev;
      if (nextMs === prevMs) {
        // #170: allow one-way authoritative degradation on equal checkedAt
        // (deterministic error > exhausted > stale/transient > ok/low), never late ok regression.
        const prevRank = quotaSnapshotDegradationRank(existing);
        const nextRank = quotaSnapshotDegradationRank(unified);
        const allowEqualTs =
          nextRank > prevRank || (nextRank === 3 && prevRank === 3 && unified.errorKind !== existing.errorKind);
        if (!allowEqualTs) return prev;
      }
    }
  }
  const next = new Map(prev);
  next.set(key, unified);
  return next;
}

export function mergeQuotaSnapshots(
  prev: QuotaSnapshotMap,
  snapshots: readonly (UnifiedQuotaSnapshot | GatewayQuotaSnapshot)[] | undefined,
): QuotaSnapshotMap {
  if (!snapshots?.length) return prev;
  return snapshots.reduce((acc, snapshot) => {
    if (!snapshot) return acc;
    const scope = "scope" in snapshot && snapshot.scope ? snapshot.scope : "gatewayId" in snapshot ? "gateway" : undefined;
    const scopeId = "scopeId" in snapshot && snapshot.scopeId ? snapshot.scopeId : "gatewayId" in snapshot ? snapshot.gatewayId : undefined;
    return mergeQuotaSnapshot(acc, scope, scopeId, snapshot);
  }, prev);
}

export function removeQuotaSnapshot(
  prev: QuotaSnapshotMap,
  scope: string | undefined,
  scopeId: string | undefined,
  bucket?: string,
): QuotaSnapshotMap {
  if (!scope || !scopeId || prev.size === 0) return prev;
  const trimmedBucket = bucket?.trim();
  if (trimmedBucket) {
    const key = quotaMapKey(scope, scopeId, trimmedBucket);
    if (!prev.has(key)) return prev;
    const next = new Map(prev);
    next.delete(key);
    return next;
  }
  const baseKey = quotaMapKey(scope, scopeId);
  const bucketPrefix = `${baseKey}:`;
  let removed = false;
  for (const key of prev.keys()) {
    if (key === baseKey || key.startsWith(bucketPrefix)) {
      removed = true;
      break;
    }
  }
  if (!removed) return prev;
  const next = new Map(prev);
  for (const key of next.keys()) {
    if (key === baseKey || key.startsWith(bucketPrefix)) next.delete(key);
  }
  return next;
}

export function isExplicitGatewayInvalidation(
  snapshot: UnifiedQuotaSnapshot | GatewayQuotaSnapshot | null | undefined,
): boolean {
  if (!snapshot) return false;
  const isGateway =
    ("scope" in snapshot && snapshot.scope === "gateway") ||
    ("gatewayId" in snapshot && typeof snapshot.gatewayId === "string");
  if (!isGateway) return false;
  return (
    snapshot.checkedAt === "" &&
    (snapshot.state === "unknown" || snapshot.state === "unsupported") &&
    snapshot.remaining === undefined &&
    snapshot.limit === undefined &&
    (!snapshot.windows || snapshot.windows.length === 0) &&
    snapshot.errorKind === undefined
  );
}

export function applyGatewayQuotaEvent(
  prev: QuotaSnapshotMap,
  gatewayId: string | undefined,
  snapshot: GatewayQuotaSnapshot | UnifiedQuotaSnapshot | null | undefined,
): QuotaSnapshotMap {
  if (!gatewayId) return prev;
  if (snapshot === null || isExplicitGatewayInvalidation(snapshot)) {
    return removeQuotaSnapshot(prev, "gateway", gatewayId);
  }
  return mergeQuotaSnapshot(prev, "gateway", gatewayId, snapshot);
}

function isQuotaScopeProtected(
  protectedScopeKeys: ReadonlySet<string> | undefined,
  scope: string,
  scopeId: string,
  bucket?: string,
): boolean {
  if (!protectedScopeKeys || protectedScopeKeys.size === 0) return false;
  if (protectedScopeKeys.has(quotaMapKey(scope, scopeId))) return true;
  return Boolean(bucket?.trim() && protectedScopeKeys.has(quotaMapKey(scope, scopeId, bucket)));
}

export function applyQuotaAccountsFromRefresh<T extends Pick<QuotaPoolAccountSummary, "id" | "quota">>(
  prevAccounts: readonly T[],
  incomingAccounts: readonly T[],
  protectedScopeKeys?: ReadonlySet<string>,
): T[] {
  if (!protectedScopeKeys || protectedScopeKeys.size === 0) return [...incomingAccounts];
  const prevById = new Map(prevAccounts.map((acc) => [acc.id, acc]));
  return incomingAccounts.map((acc) => {
    if (!isQuotaScopeProtected(protectedScopeKeys, "account", acc.id)) return acc;
    const prior = prevById.get(acc.id);
    return { ...acc, quota: prior ? (prior.quota ?? null) : null };
  });
}

export function reconcileQuotaMapFromRefresh(
  prev: QuotaSnapshotMap,
  input: {
    coreItems?: readonly UnifiedQuotaSnapshot[];
    gatewayItems?: readonly UnifiedQuotaSnapshot[];
    accounts?: readonly QuotaPoolAccountSummary[];
    protectedScopeKeys?: ReadonlySet<string>;
  },
): QuotaSnapshotMap {
  let next = prev;
  const protectedKeys = input.protectedScopeKeys;
  if (input.coreItems !== undefined) {
    const presentCoreKeys = new Set(
      input.coreItems.map((snap) => quotaMapKey(snap.scope, snap.scopeId, snap.bucket)),
    );
    let pruned: Map<string, UnifiedQuotaSnapshot> | null = null;
    for (const [key, snap] of next) {
      if (
        (snap.scope === "account" || snap.scope === "harness") &&
        !presentCoreKeys.has(key) &&
        !isQuotaScopeProtected(protectedKeys, snap.scope, snap.scopeId, snap.bucket)
      ) {
        pruned ??= new Map(next);
        pruned.delete(key);
      }
    }
    if (pruned) next = pruned;
    const mergeableCore = protectedKeys?.size
      ? input.coreItems.filter((snap) => !isQuotaScopeProtected(protectedKeys, snap.scope, snap.scopeId, snap.bucket))
      : input.coreItems;
    next = mergeQuotaSnapshots(next, mergeableCore);
  }
  if (input.accounts !== undefined) {
    const knownAccountIds = new Set(input.accounts.map((acc) => acc.id));
    for (const acc of input.accounts) {
      if (isQuotaScopeProtected(protectedKeys, "account", acc.id)) continue;
      if (acc.lastAuthState === "logged-out" || !acc.quota) {
        next = removeQuotaSnapshot(next, "account", acc.id);
      }
    }
    let prunedRemoved: Map<string, UnifiedQuotaSnapshot> | null = null;
    for (const [key, snap] of next) {
      if (
        snap.scope === "account" &&
        !knownAccountIds.has(snap.scopeId) &&
        !isQuotaScopeProtected(protectedKeys, "account", snap.scopeId, snap.bucket)
      ) {
        prunedRemoved ??= new Map(next);
        prunedRemoved.delete(key);
      }
    }
    if (prunedRemoved) next = prunedRemoved;
    const activeAccSnaps = input.accounts
      .filter(
        (acc) =>
          !isQuotaScopeProtected(protectedKeys, "account", acc.id) &&
          acc.lastAuthState !== "logged-out" &&
          Boolean(acc.quota),
      )
      .map((acc) => acc.quota!);
    if (activeAccSnaps.length > 0) {
      next = mergeQuotaSnapshots(next, activeAccSnaps);
    }
  }
  if (input.gatewayItems !== undefined && input.gatewayItems.length > 0) {
    for (const snap of input.gatewayItems) {
      if (isQuotaScopeProtected(protectedKeys, "gateway", snap.scopeId, snap.bucket)) continue;
      if (isExplicitGatewayInvalidation(snap)) {
        next = removeQuotaSnapshot(next, "gateway", snap.scopeId, snap.bucket);
      } else {
        next = mergeQuotaSnapshot(next, "gateway", snap.scopeId, snap);
      }
    }
  }
  return next;
}

export function hasMemberQuotaScope(
  status?: { quotaScope?: QuotaScopeRef; quota?: UnifiedQuotaSnapshot; gatewayId?: string } | null,
): boolean {
  return Boolean(status?.quotaScope || status?.quota || status?.gatewayId);
}

export function resolveTemplatesTabNav(tab?: string | null): { tab: "mine" | "market" } | null {
  if (tab === "cloudstone" || tab === "market") return { tab: "market" };
  if (tab === "mine") return { tab: "mine" };
  return null;
}

export function toIdentityOption(
  item: IdentityOptionSource,
  quotaMap?: QuotaSnapshotMap,
  idOverride?: string,
  quotaAccounts?: readonly QuotaPoolAccountSummary[],
  nowMs = Date.now(),
): RichIdentityOption {
  const buckets = item.gateway?.trim() ? undefined : item.quotaBuckets;
  let quotaState: "ok" | "low" | "exhausted" | undefined;
  let quotaText: string | undefined;
  let quotaSnap: UnifiedQuotaSnapshot | undefined;
  let quotaFullSnap: UnifiedQuotaSnapshot | undefined;
  let quotaAuthError = false;

  if (item.accountPool && !item.gateway?.trim() && !item.accountId?.trim()) {
    const poolResult = resolveAccountPoolSnapshot(item, quotaMap, quotaAccounts, buckets, nowMs);
    quotaState = poolResult.quotaState;
    quotaText = poolResult.quotaText;
    quotaSnap = poolResult.quota;
    quotaFullSnap = poolResult.quotaFullSnapshot;
    quotaAuthError = Boolean(poolResult.authError || poolResult.quota?.errorKind === "auth");
  } else {
    const scope = resolveIdentityQuotaScope(item, quotaMap, quotaAccounts, nowMs);
    let rawSnap: UnifiedQuotaSnapshot | undefined;
    if (scope) {
      if (scope.scope === "harness") {
        const family = item.quotaScopeBucket?.trim() || normalizeModelFamilyBucket(item.model);
        const bucketed = family ? quotaMap?.get(quotaMapKey("harness", scope.id, family)) : undefined;
        if (bucketed) {
          if (bucketed.source === "runtime-error") {
            const proj = projectQuotaSnapshot(bucketed, nowMs);
            const cooldownActive = isRuntimeQuotaCooldown(proj) && runtimeQuotaCooldownEndsAt(proj) > nowMs;
            if (cooldownActive || proj.state === "exhausted" || proj.state === "low") {
              rawSnap = bucketed;
            }
          } else {
            rawSnap = bucketed;
          }
        }
        if (!rawSnap) {
          const base = quotaMap?.get(quotaMapKey("harness", scope.id));
          if (base && !base.bucket) rawSnap = base;
        }
      } else {
        rawSnap = quotaMap?.get(quotaMapKey(scope.scope, scope.id));
      }
    }
    const scopedSnap =
      rawSnap && scope && rawSnap.scope === scope.scope && rawSnap.scopeId === scope.id ? rawSnap : undefined;
    const fullSnap = scopedSnap ? projectQuotaSnapshot(scopedSnap, nowMs) : undefined;
    const snap = fullSnap ? projectQuotaForBuckets(fullSnap, buckets) : undefined;
    quotaSnap = snap;
    quotaFullSnap = fullSnap;
    quotaAuthError = snap?.errorKind === "auth";
    quotaState =
      !quotaAuthError && snap && (snap.state === "ok" || snap.state === "low" || snap.state === "exhausted")
        ? snap.state
        : undefined;
    quotaText = quotaAuthError
      ? t("written.quota.authRequired", "凭据异常 · 需登录")
      : quotaState === "ok"
        ? briefOkQuota(snap, nowMs)
        : quotaState
          ? briefQuota(snap, nowMs)
          : undefined;
  }
  const resolved = item.resolvedTools ?? item.tools ?? [];
  const combo = (item.tools ?? []).find((x) => x.kind === "combination")?.id;
  const mcps = resolved.filter((x) => x.kind === "mcp").length;
  const skills = resolved.filter((x) => x.kind === "skill").length;
  const toolSummary = [combo, mcps ? `${mcps} MCP` : "", skills ? `${skills} Skill` : ""].filter(Boolean).join(" · ") || undefined;
  const pendingSetup = isIdentityItemPendingSetup(item);
  return {
    id: idOverride ?? item.id ?? encodeIdentityKey(item.ref),
    name: formatIdentityDisplayName(item.name),
    avatar: item.avatar,
    description: item.description,
    userTags: item.userTags,
    harness:
      item.targetId ||
      item.harness ||
      (pendingSetup ? t("written.identity.pendingSetupTag", "待配置引擎") : undefined),
    model: item.model,
    reasoningEffort: item.reasoningEffort,
    gateway: item.gatewayName || item.gateway,
    accountLabel: item.accountLabel || (item.accountId ? t("written.quota.scopeAccount", "官方账号") : undefined),
    toolSummary,
    isNativeDefault: Boolean(item.default),
    hasIssue: Boolean(item.issues?.length || pendingSetup || quotaAuthError),
    quotaState,
    quotaText,
    ...(quotaSnap ? { quota: quotaSnap } : {}),
    ...(quotaFullSnap ? { quotaFullSnapshot: quotaFullSnap } : {}),
  };
}

export const toIdentityOptions = (
  items: readonly IdentityOptionSource[],
  quotaMap?: QuotaSnapshotMap,
  idOf?: (item: IdentityOptionSource) => string,
  quotaAccounts?: readonly QuotaPoolAccountSummary[],
  nowMs = Date.now(),
): RichIdentityOption[] =>
  items.map((item) => toIdentityOption(item, quotaMap, idOf ? idOf(item) : undefined, quotaAccounts, nowMs));

export function isDispatchOnlyIdentity(
  item: Pick<IdentityOptionSource, "targetId">,
  adapterCapabilities?: InteractiveAdapterCapabilitiesMap,
): boolean {
  const targetId = item.targetId?.trim();
  return Boolean(targetId && adapterCapabilities?.[targetId]?.dispatchOnly === true);
}

export function filterInteractiveIdentities<T extends IdentityOptionSource>(
  items: readonly T[],
  adapterCapabilities?: InteractiveAdapterCapabilitiesMap,
  currentKeys?: string | ReadonlySet<string> | readonly string[] | null,
  idOf?: (item: T) => string,
): { items: T[]; incompatibleCurrentKeys: ReadonlySet<string> } {
  const currentSet =
    typeof currentKeys === "string"
      ? currentKeys.trim()
        ? new Set([currentKeys.trim()])
        : null
      : currentKeys instanceof Set
        ? currentKeys
        : Array.isArray(currentKeys)
          ? new Set(currentKeys.map((k) => k.trim()).filter(Boolean))
          : null;
  const incompatibleCurrentKeys = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    const key = idOf ? idOf(item) : item.id ?? encodeIdentityKey(item.ref);
    if (!isDispatchOnlyIdentity(item, adapterCapabilities)) {
      kept.push(item);
      continue;
    }
    if (currentSet?.has(key)) {
      incompatibleCurrentKeys.add(key);
      kept.push(item);
    }
  }
  return { items: kept, incompatibleCurrentKeys };
}

export function toInteractiveIdentityOptions(
  items: readonly IdentityOptionSource[],
  quotaMap: QuotaSnapshotMap | undefined,
  adapterCapabilities: InteractiveAdapterCapabilitiesMap | undefined,
  currentKeys?: string | ReadonlySet<string> | readonly string[] | null,
  idOf?: (item: IdentityOptionSource) => string,
  quotaAccounts?: readonly QuotaPoolAccountSummary[],
  nowMs = Date.now(),
): { options: RichIdentityOption[]; incompatibleCurrentKeys: ReadonlySet<string> } {
  const { items: filtered, incompatibleCurrentKeys } = filterInteractiveIdentities(
    items,
    adapterCapabilities,
    currentKeys,
    idOf,
  );
  const tag = t("written.identity.dispatchOnlyTag", "仅群聊派发");
  const fallbackDesc = t("written.identity.dispatchOnlyDesc", "仅群聊派发 · 不支持直连秘书或接力，请改绑其他身份");
  const options = filtered.map((item) => {
    const base = toIdentityOption(item, quotaMap, idOf ? idOf(item) : undefined, quotaAccounts, nowMs);
    if (!incompatibleCurrentKeys.has(base.id)) return base;
    return {
      ...base,
      hasIssue: true,
      description: base.description ? `${tag} · ${base.description}` : fallbackDesc,
    };
  });
  return { options, incompatibleCurrentKeys };
}

export function pickPreferredInteractiveIdentity<T extends IdentityOptionSource>(
  items: readonly T[],
  adapterCapabilities: InteractiveAdapterCapabilitiesMap | undefined,
  options?: {
    suggestedKey?: string;
    preferredTag?: string;
    allowWithIssues?: boolean;
    idOf?: (item: T) => string;
    quotaMap?: QuotaSnapshotMap;
    quotaAccounts?: readonly QuotaPoolAccountSummary[];
    nowMs?: number;
  },
): string {
  const keyOf = (item: T) => (options?.idOf ? options.idOf(item) : item.id ?? encodeIdentityKey(item.ref));
  const interactive = filterInteractiveIdentities(items, adapterCapabilities, null, options?.idOf).items;
  const suggestedKey = options?.suggestedKey?.trim();
  if (suggestedKey && interactive.some((item) => keyOf(item) === suggestedKey)) {
    return suggestedKey;
  }
  const isHealthy = (item: T) => !item.issues?.length && !isIdentityItemPendingSetup(item);
  const isReadyWithoutAuthError = (item: T) =>
    isHealthy(item) && !hasAuthQuotaError(item, options?.quotaMap, options?.quotaAccounts, options?.nowMs);
  const tag = options?.preferredTag?.trim();
  const picked =
    (tag ? interactive.find((item) => isReadyWithoutAuthError(item) && item.userTags?.includes(tag)) : undefined) ??
    interactive.find((item) => isReadyWithoutAuthError(item) && item.default) ??
    interactive.find(isReadyWithoutAuthError) ??
    (tag ? interactive.find((item) => isHealthy(item) && item.userTags?.includes(tag)) : undefined) ??
    interactive.find((item) => isHealthy(item) && item.default) ??
    interactive.find(isHealthy) ??
    (options?.allowWithIssues ? interactive[0] : undefined);
  return picked ? keyOf(picked) : "";
}

export function resolveQuickDeriveInteractiveKey(
  created: { id: string; targetId?: string },
  adapterCapabilities?: InteractiveAdapterCapabilitiesMap,
): string | null {
  if (isDispatchOnlyIdentity(created, adapterCapabilities)) return null;
  return encodeIdentityKey({ identity: created.id }) || null;
}

export function reconcileUntouchedInteractiveIdentity<T extends IdentityOptionSource>(
  currentKey: string,
  items: readonly T[],
  adapterCapabilities: InteractiveAdapterCapabilitiesMap | undefined,
  options?: {
    suggestedKey?: string;
    preferredTag?: string;
    allowWithIssues?: boolean;
    idOf?: (item: T) => string;
    quotaMap?: QuotaSnapshotMap;
    quotaAccounts?: readonly QuotaPoolAccountSummary[];
  },
): { changed: boolean; nextKey: string } {
  if (!currentKey) return { changed: false, nextKey: "" };
  const keyOf = (item: T) => (options?.idOf ? options.idOf(item) : item.id ?? encodeIdentityKey(item.ref));
  const matched = items.find((item) => keyOf(item) === currentKey);
  if (!matched || !isDispatchOnlyIdentity(matched, adapterCapabilities)) {
    return { changed: false, nextKey: currentKey };
  }
  const nextKey = pickPreferredInteractiveIdentity(items, adapterCapabilities, options);
  return { changed: nextKey !== currentKey, nextKey };
}
