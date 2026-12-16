import {
  primaryQuotaWindowKey,
  type GatewayQuotaSnapshot,
  type QuotaScopeRef,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import type { IdentityOption as RichIdentityOption } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { isIdentityItemPendingSetup } from "./pending-setup.js";
import { formatQuotaUnitValue, windowRemainingPercent } from "./quota-alert-model.js";

export type InteractiveAdapterCapabilitiesMap = Record<string, { dispatchOnly?: boolean }>;

function encodeIdentityKey(ref?: { identity?: string; harness?: string }): string {
  if (ref?.identity?.trim()) return `identity:${ref.identity.trim()}`;
  if (ref?.harness?.trim()) return `harness:${ref.harness.trim()}`;
  return "";
}

function primaryWindowRemainingText(quota?: UnifiedQuotaSnapshot): string | undefined {
  if (!quota?.windows?.length) return undefined;
  const primaryKey = primaryQuotaWindowKey(quota);
  const primaryWin = quota.windows.find((w) => w.key === primaryKey) ?? quota.windows[0];
  if (!primaryWin) return undefined;
  const remPct = windowRemainingPercent(primaryWin);
  if (remPct === undefined) return undefined;
  const label = primaryWin.label?.trim() || primaryWin.key;
  return label && label !== "balance" ? `${label} ${remPct}%` : `${remPct}%`;
}

function briefQuota(quota?: UnifiedQuotaSnapshot): string | undefined {
  if (!quota || (quota.state !== "exhausted" && quota.state !== "low")) return undefined;
  if (quota.state === "exhausted") return t("written.quota.exhausted", "已耗尽");
  if (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) {
    const val = formatQuotaUnitValue(quota.remaining, quota.unit);
    return quota.unit === "percent"
      ? t("written.quota.lowValue", "额度偏低 {value}", { value: val })
      : t("written.quota.lowBalanceValue", "余额偏低 {value}", { value: val });
  }
  const winText = primaryWindowRemainingText(quota);
  if (winText) return t("written.quota.lowValue", "额度偏低 {value}", { value: winText });
  return t("written.quota.low", "额度偏低");
}

function briefOkQuota(quota?: UnifiedQuotaSnapshot): string | undefined {
  if (!quota || quota.state !== "ok") return undefined;
  if (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) {
    if (quota.unit === "percent") return `${Math.round(quota.remaining)}%`;
    return t("written.quota.okBalanceValue", "额度正常 · 剩余 {value}", {
      value: formatQuotaUnitValue(quota.remaining, quota.unit),
    });
  }
  const winText = primaryWindowRemainingText(quota);
  if (winText) {
    return t("written.quota.okBalanceValue", "额度正常 · 剩余 {value}", { value: winText });
  }
  return undefined;
}

export type QuotaSnapshotMap = ReadonlyMap<string, UnifiedQuotaSnapshot>;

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
  gateway?: string;
  gatewayName?: string;
  accountId?: string;
  accountLabel?: string;
  tools?: readonly { kind: string; id: string }[];
  resolvedTools?: readonly { kind: string; id: string }[];
  pendingSetup?: boolean;
  issues?: readonly unknown[];
}

export function resolveIdentityQuotaScope(item: IdentityOptionSource): QuotaScopeRef | null {
  if (item.gateway?.trim()) return { scope: "gateway", id: item.gateway.trim() };
  if (item.accountId?.trim()) return { scope: "account", id: item.accountId.trim() };
  const harnessId = item.harnessId?.trim() || item.ref?.harness?.trim();
  return harnessId ? { scope: "harness", id: harnessId } : null;
}

export function mergeQuotaSnapshot(
  prev: QuotaSnapshotMap,
  scope: string | undefined,
  scopeId: string | undefined,
  snapshot: UnifiedQuotaSnapshot | GatewayQuotaSnapshot | undefined,
): QuotaSnapshotMap {
  if (!snapshot || !scope || !scopeId || typeof snapshot.checkedAt !== "string") return prev;
  let unified: UnifiedQuotaSnapshot | null = null;
  if (scope === "gateway" && "gatewayId" in snapshot) {
    if (snapshot.gatewayId === scopeId) unified = { ...snapshot, scope: "gateway", scopeId };
  } else if ("scope" in snapshot && snapshot.scope === scope && snapshot.scopeId === scopeId) {
    unified = snapshot as UnifiedQuotaSnapshot;
  }
  if (!unified) return prev;
  const key = `${unified.scope}:${unified.scopeId}`;
  const existing = prev.get(key);
  if (existing) {
    const prevMs = Date.parse(existing.checkedAt);
    const nextMs = Date.parse(unified.checkedAt);
    if (Number.isFinite(prevMs) && (!Number.isFinite(nextMs) || nextMs <= prevMs)) return prev;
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

export function toIdentityOption(item: IdentityOptionSource, quotaMap?: QuotaSnapshotMap, idOverride?: string): RichIdentityOption {
  const scope = resolveIdentityQuotaScope(item);
  const rawSnap = scope ? quotaMap?.get(`${scope.scope}:${scope.id}`) : undefined;
  const snap = rawSnap && scope && rawSnap.scope === scope.scope && rawSnap.scopeId === scope.id ? rawSnap : undefined;
  const quotaState = snap && (snap.state === "ok" || snap.state === "low" || snap.state === "exhausted") ? snap.state : undefined;
  const quotaText =
    quotaState === "ok"
      ? briefOkQuota(snap)
      : quotaState ? briefQuota(snap) : undefined;
  const resolved = item.resolvedTools ?? item.tools ?? [];
  const combo = (item.tools ?? []).find((x) => x.kind === "combination")?.id;
  const mcps = resolved.filter((x) => x.kind === "mcp").length;
  const skills = resolved.filter((x) => x.kind === "skill").length;
  const toolSummary = [combo, mcps ? `${mcps} MCP` : "", skills ? `${skills} Skill` : ""].filter(Boolean).join(" · ") || undefined;
  const pendingSetup = isIdentityItemPendingSetup(item);
  return {
    id: idOverride ?? item.id ?? encodeIdentityKey(item.ref),
    name: stripHarnessDisplaySuffix(item.name),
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
    hasIssue: Boolean(item.issues?.length || pendingSetup),
    quotaState,
    quotaText,
  };
}

export const toIdentityOptions = (
  items: readonly IdentityOptionSource[],
  quotaMap?: QuotaSnapshotMap,
  idOf?: (item: IdentityOptionSource) => string,
): RichIdentityOption[] => items.map((item) => toIdentityOption(item, quotaMap, idOf ? idOf(item) : undefined));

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
    const base = toIdentityOption(item, quotaMap, idOf ? idOf(item) : undefined);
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
  },
): string {
  const keyOf = (item: T) => (options?.idOf ? options.idOf(item) : item.id ?? encodeIdentityKey(item.ref));
  const interactive = filterInteractiveIdentities(items, adapterCapabilities, null, options?.idOf).items;
  const suggestedKey = options?.suggestedKey?.trim();
  if (suggestedKey && interactive.some((item) => keyOf(item) === suggestedKey)) {
    return suggestedKey;
  }
  const isHealthy = (item: T) => !item.issues?.length && !isIdentityItemPendingSetup(item);
  const tag = options?.preferredTag?.trim();
  const picked =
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
