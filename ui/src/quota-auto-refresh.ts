import {
  projectQuotaForBuckets,
  projectQuotaSnapshot,
  quotaScopeKey,
  type GatewayQuotaSnapshot,
  type QuotaScopeKind,
  type QuotaScopeRef,
  type UnifiedQuotaSnapshot,
  type UnifiedUsageRow,
} from "@hikoo-core/ai-law-contracts";
import {
  isFreshValidQuotaSnapshot,
  isSnapshotAutoRefreshSkippable,
  resolveAutoRefreshResetsAt,
  resolveHarnessAutoRefreshTier,
  type QuotaAutoRefreshTier,
  type UsageDimensionGroupBy,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  resolveIdentityQuotaScope,
  type QuotaSnapshotMap,
} from "./identity-options.js";
import { t } from "./i18n.js";
import { resolveBindingQuotaScope } from "./secretary-refresh.js";
import {
  resolveSecretaryIdentity,
  type AdapterCapabilitiesMap,
  type Group,
  type IdentityOption,
  type MemberStatusItem,
  type SecretaryStateResponse,
  type StandardIdentityItem,
} from "./types.js";

export interface UsageQuotaAccountSummary {
  id: string;
  targetId: string;
  label?: string;
  enabled?: boolean;
  lastAuthState?: string;
  quota?: UnifiedQuotaSnapshot | null;
}

export interface UsageQuotaAutoRefreshDescriptor {
  key: string;
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  tier: QuotaAutoRefreshTier;
  checkedAt: string | null;
  resetsAt: string | null;
}

export function collectUsageOverviewAutoQuotaTargets(input: {
  accounts: readonly UsageQuotaAccountSummary[];
  identities?: readonly IdentityOption[];
  quotaMap: QuotaSnapshotMap;
  adapterCapabilities?: AdapterCapabilitiesMap;
  summaryRows?: readonly UnifiedUsageRow[];
}): UsageQuotaAutoRefreshDescriptor[] {
  const out: UsageQuotaAutoRefreshDescriptor[] = [];
  const seen = new Set<string>();
  const accountsById = new Map<string, UsageQuotaAccountSummary>();
  for (const acc of input.accounts) accountsById.set(acc.id, acc);

  const pushTarget = (
    scope: QuotaScopeKind,
    scopeId: string,
    tier: QuotaAutoRefreshTier | null,
    snapshot: UnifiedQuotaSnapshot | null | undefined,
    bucket?: string,
  ) => {
    if (!scopeId || !tier) return;
    const key = quotaScopeKey({ scope, id: scopeId, ...(bucket ? { bucket } : {}) });
    if (seen.has(key)) return;
    if (isSnapshotAutoRefreshSkippable(snapshot)) return;
    seen.add(key);
    out.push({
      key,
      scope,
      scopeId,
      ...(bucket ? { bucket } : {}),
      tier,
      checkedAt: snapshot?.checkedAt ?? null,
      resetsAt: resolveAutoRefreshResetsAt(snapshot),
    });
  };

  for (const acc of input.accounts) {
    if (acc.enabled === false || acc.lastAuthState === "logged-out") continue;
    const tier = resolveHarnessAutoRefreshTier(input.adapterCapabilities?.[acc.targetId]);
    const snap = input.quotaMap.get(`account:${acc.id}`) ?? acc.quota ?? null;
    pushTarget("account", acc.id, tier, snap);
  }

  for (const item of input.identities ?? []) {
    const scopeRef = resolveIdentityQuotaScope(item);
    if (!scopeRef) continue;
    if (scopeRef.scope === "gateway") {
      pushTarget("gateway", scopeRef.id, "online", input.quotaMap.get(`gateway:${scopeRef.id}`), scopeRef.bucket);
      continue;
    }
    if (scopeRef.scope === "account") {
      const known = accountsById.get(scopeRef.id);
      if (known && (known.enabled === false || known.lastAuthState === "logged-out")) continue;
    }
    const tier = resolveHarnessAutoRefreshTier(item.targetId ? input.adapterCapabilities?.[item.targetId] : null);
    pushTarget(
      scopeRef.scope,
      scopeRef.id,
      tier,
      input.quotaMap.get(`${scopeRef.scope}:${scopeRef.id}`),
      scopeRef.bucket,
    );
  }

  for (const row of input.summaryRows ?? []) {
    const gwId = row.gatewayId?.trim();
    if (gwId && row.source === "gateway") {
      pushTarget("gateway", gwId, "online", input.quotaMap.get(`gateway:${gwId}`));
    }
  }

  for (const snap of input.quotaMap.values()) {
    if (snap.scope === "gateway") {
      pushTarget("gateway", snap.scopeId, "online", snap, snap.bucket);
    }
  }

  return out;
}

export function resolveUsageRowQuotaSnapshot(input: {
  row: UnifiedUsageRow;
  groupBy: UsageDimensionGroupBy;
  quotaMap: QuotaSnapshotMap;
  accountsById: ReadonlyMap<string, UsageQuotaAccountSummary>;
  harnessIdByTargetId: ReadonlyMap<string, string>;
}): UnifiedQuotaSnapshot | null {
  const { row, groupBy, quotaMap, accountsById, harnessIdByTargetId } = input;
  if (groupBy === "account" && row.accountId) {
    return quotaMap.get(`account:${row.accountId}`) ?? accountsById.get(row.accountId)?.quota ?? null;
  }
  if (groupBy === "target" && row.targetId) {
    const harnessId = harnessIdByTargetId.get(row.targetId) ?? row.targetId;
    return quotaMap.get(`harness:${harnessId}`) ?? quotaMap.get(`harness:${row.targetId}`) ?? null;
  }
  if (groupBy === "provider" && row.gatewayId) {
    return quotaMap.get(`gateway:${row.gatewayId}`) ?? null;
  }
  return null;
}

export interface SecretaryAutoQuotaDescriptor {
  key: string;
  scope: QuotaScopeRef;
  tier: QuotaAutoRefreshTier;
  checkedAt: string | null;
  resetsAt: string | null;
}

export function resolveSecretaryAutoQuotaDescriptor(input: {
  state: Pick<SecretaryStateResponse, "config" | "session" | "quota" | "quotaScope" | "nativeCommands"> | null;
  identities: readonly StandardIdentityItem[];
  adapterCapabilities?: AdapterCapabilitiesMap;
}): SecretaryAutoQuotaDescriptor | null {
  const { state, identities, adapterCapabilities } = input;
  if (!state) return null;
  if (isSnapshotAutoRefreshSkippable(state.quota)) return null;
  const scope: QuotaScopeRef | null = state.quotaScope
    ? { scope: state.quotaScope.scope, id: state.quotaScope.id, ...(state.quotaScope.bucket ? { bucket: state.quotaScope.bucket } : {}) }
    : state.quota
      ? { scope: state.quota.scope, id: state.quota.scopeId, ...(state.quota.bucket ? { bucket: state.quota.bucket } : {}) }
      : resolveBindingQuotaScope(state.config, identities);
  if (!scope) return null;

  let tier: QuotaAutoRefreshTier | null = null;
  if (scope.scope === "gateway") {
    tier = "online";
  } else {
    const matchedIdentity = resolveSecretaryIdentity(state.config, identities);
    const targetId = state.session.targetId ?? state.nativeCommands?.targetId ?? matchedIdentity?.targetId;
    tier = resolveHarnessAutoRefreshTier(targetId ? adapterCapabilities?.[targetId] : null);
  }
  if (!tier) return null;

  return {
    key: quotaScopeKey(scope),
    scope,
    tier,
    checkedAt: state.quota?.checkedAt ?? null,
    resetsAt: resolveAutoRefreshResetsAt(state.quota),
  };
}

export interface WorkspaceAutoQuotaDescriptor {
  key: string;
  scope: QuotaScopeRef;
  tier: QuotaAutoRefreshTier;
  checkedAt: string | null;
  resetsAt: string | null;
}

export function collectWorkspaceAutoQuotaDescriptors(input: {
  group: Group | null;
  statuses: ReadonlyMap<string, MemberStatusItem>;
  identities?: readonly IdentityOption[];
  adapterCapabilities?: AdapterCapabilitiesMap;
  quotaMap: QuotaSnapshotMap;
}): WorkspaceAutoQuotaDescriptor[] {
  const { group, statuses, identities, adapterCapabilities, quotaMap } = input;
  if (!group) return [];
  const out: WorkspaceAutoQuotaDescriptor[] = [];
  const seen = new Set<string>();

  for (const member of group.members) {
    if (member.disabled === true) continue;
    const status = statuses.get(member.id);
    const matchedIdentity = identities?.find(
      (item) =>
        (member.identity && !item.default && item.ref?.identity === member.identity) ||
        (!member.identity && member.harness && (item.ref?.harness === member.harness || item.harnessId === member.harness)),
    );
    const scope: QuotaScopeRef | null =
      status?.quotaScope ??
      (status?.quota
        ? {
            scope: status.quota.scope,
            id: status.quota.scopeId,
            ...(status.quota.bucket ? { bucket: status.quota.bucket } : {}),
          }
        : status?.gatewayId
          ? { scope: "gateway", id: status.gatewayId }
          : matchedIdentity
            ? resolveIdentityQuotaScope(matchedIdentity)
            : member.harness
              ? { scope: "harness", id: member.harness }
              : null);
    if (!scope) continue;

    const key = quotaScopeKey(scope);
    if (seen.has(key)) continue;

    const snapshot = status?.quota ?? quotaMap.get(key) ?? quotaMap.get(`${scope.scope}:${scope.id}`) ?? null;
    if (isSnapshotAutoRefreshSkippable(snapshot)) continue;

    const targetId =
      matchedIdentity?.targetId ??
      (scope.scope === "harness"
        ? identities?.find((item) => item.harnessId === scope.id || item.ref?.harness === scope.id)?.targetId
        : undefined);
    const tier: QuotaAutoRefreshTier | null =
      scope.scope === "gateway"
        ? "online"
        : resolveHarnessAutoRefreshTier(targetId ? adapterCapabilities?.[targetId] : null);
    if (!tier) continue;

    seen.add(key);
    out.push({
      key,
      scope,
      tier,
      checkedAt: snapshot?.checkedAt ?? null,
      resetsAt: resolveAutoRefreshResetsAt(snapshot),
    });
  }

  return out;
}

export function resolveCurrentSecretaryQuotaScopeKey(
  state: Pick<SecretaryStateResponse, "config" | "quota" | "quotaScope"> | null,
  identities: readonly StandardIdentityItem[],
): string | null {
  if (!state) return null;
  const scope: QuotaScopeRef | null = state.quotaScope
    ? {
        scope: state.quotaScope.scope,
        id: state.quotaScope.id,
        ...(state.quotaScope.bucket ? { bucket: state.quotaScope.bucket } : {}),
      }
    : state.quota
      ? {
          scope: state.quota.scope,
          id: state.quota.scopeId,
          ...(state.quota.bucket ? { bucket: state.quota.bucket } : {}),
        }
      : resolveBindingQuotaScope(state.config, identities);
  return scope ? quotaScopeKey(scope) : null;
}

export function isIncomingQuotaNotOlder(
  currentCheckedAt: string | undefined,
  incomingCheckedAt: string | undefined,
): boolean {
  if (!currentCheckedAt || !incomingCheckedAt) return true;
  const curMs = Date.parse(currentCheckedAt);
  const nextMs = Date.parse(incomingCheckedAt);
  if (Number.isNaN(curMs) || Number.isNaN(nextMs)) return true;
  return nextMs >= curMs;
}

export function projectIncomingQuotaForIdentity(
  incoming: UnifiedQuotaSnapshot,
  identity?: Pick<{ gateway?: string; quotaBuckets?: readonly string[] }, "gateway" | "quotaBuckets"> | null,
  nowMs = Date.now(),
): UnifiedQuotaSnapshot {
  const timeProjected = projectQuotaSnapshot(incoming, nowMs);
  const buckets = identity?.gateway?.trim() ? undefined : identity?.quotaBuckets;
  return projectQuotaForBuckets(timeProjected, buckets);
}

export function shouldApplySecretaryQuotaUpdate(input: {
  prev: Pick<SecretaryStateResponse, "config" | "quota" | "quotaScope"> | null;
  targetSecId: string;
  expectedScopeKey: string;
  incoming: UnifiedQuotaSnapshot;
  identities: readonly StandardIdentityItem[];
  nowMs?: number;
}): boolean {
  const { prev, targetSecId, expectedScopeKey, incoming, identities, nowMs = Date.now() } = input;
  if (!prev || prev.config.id !== targetSecId) return false;
  const currentScopeKey = resolveCurrentSecretaryQuotaScopeKey(prev, identities);
  if (currentScopeKey !== expectedScopeKey) return false;
  const incomingKey = quotaScopeKey({
    scope: incoming.scope,
    id: incoming.scopeId,
    ...(incoming.bucket ? { bucket: incoming.bucket } : {}),
  });
  if (incomingKey !== expectedScopeKey) return false;
  if (!isIncomingQuotaNotOlder(prev.quota?.checkedAt, incoming.checkedAt)) return false;
  const matchedIdentity = resolveSecretaryIdentity(prev.config, identities);
  const projected = projectIncomingQuotaForIdentity(incoming, matchedIdentity, nowMs);
  return (
    prev.quota?.checkedAt !== projected.checkedAt ||
    prev.quota?.state !== projected.state ||
    (prev.quota?.windows?.length ?? 0) !== (projected.windows?.length ?? 0)
  );
}

export function resolveLatestCheckedAt(
  ...candidates: readonly (string | null | undefined)[]
): string | null {
  let latestMs = -Infinity;
  let latestIso: string | null = null;
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      if (latestIso === null) latestIso = raw;
      continue;
    }
    if (ms > latestMs) {
      latestMs = ms;
      latestIso = raw;
    }
  }
  return latestIso;
}

export function buildPrevQuotaCheckedAtMap(input: {
  descriptors?: readonly Pick<WorkspaceAutoQuotaDescriptor, "key" | "checkedAt">[];
  statuses?: ReadonlyMap<string, Pick<MemberStatusItem, "quota" | "quotaScope" | "gatewayId">>;
  quotaMap?: QuotaSnapshotMap;
}): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const record = (key: string, checkedAt: string | null | undefined) => {
    if (!key) return;
    const merged = resolveLatestCheckedAt(out.get(key), checkedAt);
    out.set(key, merged);
  };
  for (const [key, snap] of input.quotaMap ?? []) {
    record(key, snap?.checkedAt);
  }
  for (const item of input.statuses?.values() ?? []) {
    const q = item.quota;
    if (q) {
      record(quotaScopeKey({ scope: q.scope, id: q.scopeId, ...(q.bucket ? { bucket: q.bucket } : {}) }), q.checkedAt);
    }
    if (item.quotaScope) {
      record(quotaScopeKey(item.quotaScope), q?.checkedAt ?? null);
    } else if (item.gatewayId) {
      record(`gateway:${item.gatewayId}`, q?.checkedAt ?? null);
    }
  }
  for (const desc of input.descriptors ?? []) {
    record(desc.key, desc.checkedAt);
  }
  return out;
}

export function hasPriorCacheForWorkspaceRefresh(
  snapshots: readonly (UnifiedQuotaSnapshot | GatewayQuotaSnapshot)[] | undefined,
  prevCheckedAtByKey: ReadonlyMap<string, string | null>,
  fallbackHasPriorCache: boolean,
  attemptedKeys?: readonly string[],
): boolean {
  if (Array.isArray(attemptedKeys) && attemptedKeys.length > 0) {
    for (const key of attemptedKeys) {
      if (typeof prevCheckedAtByKey.get(key) === "string" && prevCheckedAtByKey.get(key)!.trim()) {
        return true;
      }
    }
    if (Array.isArray(snapshots)) {
      for (const snap of snapshots) {
        if ("stale" in snap && snap.stale === true) return true;
      }
    }
    return false;
  }
  if (!Array.isArray(snapshots) || snapshots.length === 0) return fallbackHasPriorCache;
  for (const snap of snapshots) {
    if ("stale" in snap && snap.stale === true) return true;
    const key =
      "scope" in snap && snap.scope && snap.scopeId
        ? quotaScopeKey({
            scope: snap.scope,
            id: snap.scopeId,
            ...("bucket" in snap && typeof snap.bucket === "string" ? { bucket: snap.bucket } : {}),
          })
        : "gatewayId" in snap && snap.gatewayId
          ? `gateway:${snap.gatewayId}`
          : null;
    if (key && typeof prevCheckedAtByKey.get(key) === "string" && prevCheckedAtByKey.get(key)!.trim()) {
      return true;
    }
  }
  return false;
}

export function selectRefreshedWorkspaceQuotaKeys(
  snapshots: readonly (UnifiedQuotaSnapshot | GatewayQuotaSnapshot)[] | undefined,
  prevCheckedAtByKey: ReadonlyMap<string, string | null>,
): string[] {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
  const keys: string[] = [];
  for (const snap of snapshots) {
    let key: string | null = null;
    if ("scope" in snap && snap.scope && snap.scopeId) {
      const bucket = "bucket" in snap && typeof snap.bucket === "string" ? snap.bucket : undefined;
      key = quotaScopeKey({ scope: snap.scope, id: snap.scopeId, ...(bucket ? { bucket } : {}) });
    } else if ("gatewayId" in snap && snap.gatewayId) {
      key = `gateway:${snap.gatewayId}`;
    }
    if (!key) continue;
    const prevCheckedAt = prevCheckedAtByKey.get(key) ?? null;
    if (isFreshValidQuotaSnapshot(snap, prevCheckedAt)) {
      keys.push(key);
    }
  }
  return keys;
}

export type QuotaRefreshOutcome = "refreshed" | "partial" | "kept-cache" | "no-cache" | "empty";

/**
 * Classifies the manual quota refresh result:
 * - `refreshed`: every queried snapshot came back fresh and valid.
 * - `partial`: some snapshots came back fresh, while others stayed cached/failed/empty.
 * - `kept-cache`: nothing fresher than before, and a prior cached snapshot existed.
 * - `no-cache`: nothing fresher and no cached snapshot was ever held (first query failed / empty record).
 * - `empty`: the backend reported zero queryable snapshots.
 */
export function resolveQuotaRefreshOutcome(input: {
  totalSnapshots: number;
  freshCount: number;
  failedCount?: number;
  hasPriorCache: boolean;
}): QuotaRefreshOutcome {
  if (input.totalSnapshots === 0) return "empty";
  if (input.freshCount >= input.totalSnapshots && (input.failedCount ?? 0) === 0) return "refreshed";
  if (input.freshCount > 0) return "partial";
  return input.hasPriorCache ? "kept-cache" : "no-cache";
}

/** Whether any cached (non-empty `checkedAt`) quota snapshot was held before the manual refresh. */
export function hasAnyPriorQuotaCache(checkedAtByKey: ReadonlyMap<string, string | null | undefined>): boolean {
  for (const checkedAt of checkedAtByKey.values()) {
    if (typeof checkedAt === "string" && checkedAt.trim()) return true;
  }
  return false;
}

export function formatQuotaRefreshFeedback(input: {
  target: "members" | "secretary";
  totalSnapshots: number;
  freshCount: number;
  failedCount?: number;
  hasPriorCache: boolean;
}): { text: string; error: boolean; outcome: QuotaRefreshOutcome } {
  const outcome = resolveQuotaRefreshOutcome(input);
  if (outcome === "refreshed") {
    return {
      outcome,
      error: false,
      text:
        input.target === "secretary"
          ? t("written.quota.refreshSecretaryDone", "已刷新秘书额度。")
          : t("written.quota.refreshMembersDone", "已刷新成员额度。"),
    };
  }
  if (outcome === "partial") {
    const rest = Math.max(input.failedCount ?? 0, Math.max(0, input.totalSnapshots - input.freshCount));
    return {
      outcome,
      error: true,
      text: t(
        "written.quota.refreshMembersPartial",
        "成员额度刷新部分完成：{fresh} 项成功，{rest} 项未更新。",
        { fresh: input.freshCount, rest },
      ),
    };
  }
  if (outcome === "kept-cache") {
    return {
      outcome,
      error: true,
      text: t("written.quota.refreshPendingWithCache", "未取得最新额度，已保留上次缓存。"),
    };
  }
  if (outcome === "empty" && input.target === "members") {
    return {
      outcome,
      error: false,
      text: t("written.quota.refreshMembersNone", "当前没有可查询的成员额度。"),
    };
  }
  return {
    outcome,
    error: true,
    text: t(
      "written.quota.refreshPendingNoCache",
      "暂未获取到额度记录，请发起一次对话或稍后再试。",
    ),
  };
}
