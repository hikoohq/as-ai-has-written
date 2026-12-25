import { isValidHikooId, type ExecutionPermissionMode } from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { formatIdentityDisplayName } from "./identity-jump.js";
import { isIdentityItemReady } from "./pending-setup.js";
import { isInterruptedSecretaryTurnNotice } from "./system-notice-tiers.js";
import { memberDisplayName, type AdapterCapabilitiesMap, type IdentityOption, type MemberMemoryMode, type SecretaryMessage, type StandardIdentityItem } from "./types.js";

/** Max fallback seats rendered inline on a member card before collapsing into "+N". */
export const MEMBER_CARD_INLINE_FALLBACK_LIMIT = 2;

export interface MemberChainIdentityCandidate {
  id?: string;
  name?: string;
  default?: boolean;
  harnessId?: string;
  targetId?: string;
  pendingSetup?: boolean;
  issues?: readonly unknown[];
  ref?: { identity?: string; harness?: string };
}

export interface MemberChainHintLike {
  name?: string;
}

export interface FallbackChainNodeView {
  /** Stable lookup id (never rendered as visible text). */
  id: string;
  role: "primary" | "fallback";
  /** 1-based fallback order; 0 for the primary seat. */
  rank: number;
  /** Human-readable identity display name; never a raw ID. */
  displayName: string;
  pending: boolean;
  active: boolean;
}

export interface MemberFallbackChainSummary {
  primary: FallbackChainNodeView;
  fallbacks: FallbackChainNodeView[];
  /** Inline preview nodes: primary + up to 2 fallbacks. */
  preview: FallbackChainNodeView[];
  /** Fallbacks beyond the inline preview (complete list lives in `tooltip`). */
  hiddenFallbackCount: number;
  /** Complete primary + backup chain detail for hover tooltip. */
  tooltip: string;
}

function parseRefForChain(identityRef: string): { identity?: string; harness?: string } {
  const trimmed = identityRef.trim();
  if (trimmed.startsWith("identity:")) {
    const id = trimmed.slice("identity:".length).trim();
    return id ? { identity: id } : {};
  }
  if (trimmed.startsWith("harness:")) {
    const harness = trimmed.slice("harness:".length).trim();
    return harness ? { harness } : {};
  }
  return {};
}

function cleanChainDisplayName(name: string | null | undefined): string {
  return formatIdentityDisplayName(name).trim();
}

/**
 * Builds the flattened, human-readable fallback chain shown on member cards:
 * 主担当 → 备用 1 → 备用 2 … . Every visible string is a display name (or a
 * localized "pending/unbound" label); raw identity/harness IDs never leak.
 */
/**
 * Resolves the canonical encoded ref (`identity:<id>` or `harness:<id>`) of a seat's ORIGINAL primary identity.
 * When a seat is currently running on a fallback backup, `fallbackOrigin` always takes precedence over the
 * covering `identityRef` (covering both named identities and default harnesses).
 */
export function resolvePrimaryIdentityRef(input: {
  identityRef: string;
  fallbackOrigin?: { identity?: string; harness?: string } | null;
}): string {
  const originIdentity = input.fallbackOrigin?.identity?.trim();
  if (originIdentity) return `identity:${originIdentity}`;
  const originHarness = input.fallbackOrigin?.harness?.trim();
  if (originHarness) return `harness:${originHarness}`;
  return input.identityRef.trim();
}

function findDefaultHarnessCandidate<T extends MemberChainIdentityCandidate>(
  candidates: readonly T[],
  harness: string,
): T | undefined {
  return (
    candidates.find((item) => !item.ref?.identity && item.ref?.harness?.trim() === harness) ??
    candidates.find(
      (item) => item.default === true && (item.ref?.harness?.trim() || item.harnessId?.trim()) === harness,
    ) ??
    candidates.find((item) => (item.ref?.harness?.trim() || item.harnessId?.trim()) === harness)
  );
}

export function resolvePrimaryIdentityCandidate<T extends MemberChainIdentityCandidate>(input: {
  identityRef: string;
  fallbackOrigin?: { identity?: string; harness?: string } | null;
  identities: readonly T[];
}): T | undefined {
  const primaryRef = resolvePrimaryIdentityRef(input);
  const decoded = parseRefForChain(primaryRef);
  if (decoded.identity) {
    return input.identities.find((item) => item.ref?.identity?.trim() === decoded.identity);
  }
  if (decoded.harness) {
    return findDefaultHarnessCandidate(input.identities, decoded.harness);
  }
  return undefined;
}

/**
 * Canonical fallback chain string ID for an identity option (#125):
 * saved identities use `ref.identity`; native default engines use `ref.harness` (or `harnessId`).
 */
export function resolveFallbackCandidateId(item: MemberChainIdentityCandidate): string {
  const named = !item.default ? item.ref?.identity?.trim() : "";
  if (named) return named;
  return item.ref?.harness?.trim() || item.harnessId?.trim() || "";
}

/**
 * Indexes identities by fallback chain string ID (#125):
 * native default engines map to their harness ID; saved identities map to `ref.identity`
 * and take precedence over native default engines with the same ID.
 */
export function indexFallbackIdentityCatalog<T extends MemberChainIdentityCandidate>(
  identities: readonly T[],
): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of identities) {
    if (!item.default && item.ref?.identity?.trim()) continue;
    const harnessId = item.ref?.harness?.trim() || item.harnessId?.trim();
    if (harnessId && !map.has(harnessId)) map.set(harnessId, item);
  }
  for (const item of identities) {
    if (item.default) continue;
    const id = item.ref?.identity?.trim();
    if (id) map.set(id, item);
  }
  return map;
}

/**
 * Canonical primary key for fallback self-exclusion (#125):
 * returns either the primary named identity ID or the primary native harness ID.
 */
export function resolvePrimaryFallbackKey(seat: {
  identityRef?: string;
  identity?: string;
  harness?: string;
  fallbackOrigin?: FallbackOriginRef;
}): string | undefined {
  if (seat.fallbackOrigin) {
    return seat.fallbackOrigin.identity?.trim() || seat.fallbackOrigin.harness?.trim() || undefined;
  }
  if (seat.identity?.trim()) return seat.identity.trim();
  if (seat.harness?.trim()) return seat.harness.trim();
  const ref = seat.identityRef?.trim() ?? "";
  if (ref.startsWith("identity:")) return ref.slice("identity:".length).trim() || undefined;
  if (ref.startsWith("harness:")) return ref.slice("harness:".length).trim() || undefined;
  return undefined;
}

/**
 * Filters eligible backup candidates for `MemberFallbackChainField` (#125):
 * - Allows both trusted native default engines and saved named identities aligned with the primary picker;
 * - Excludes pending-setup, missing-engine, and error-severity broken entries;
 * - Preserves backend precedence when a saved identity shares a harness ID;
 * - Auto-excludes the primary identity/harness and already selected backups;
 * - When `interactiveOnly` is true (secretary), excludes `dispatchOnly` engines.
 */
export function filterFallbackCandidateIdentities<T extends MemberChainIdentityCandidate>(input: {
  identities: readonly T[];
  primaryFallbackKey?: string;
  selectedFallbacks: readonly string[];
  interactiveOnly?: boolean;
  adapterCapabilities?: AdapterCapabilitiesMap;
}): T[] {
  const byFallbackId = indexFallbackIdentityCatalog(input.identities);
  const selectedSet = new Set(input.selectedFallbacks);
  return input.identities.filter((item) => {
    const id = resolveFallbackCandidateId(item);
    if (!id) return false;
    if (byFallbackId.get(id) !== item) return false;
    if (input.primaryFallbackKey && id === input.primaryFallbackKey) return false;
    if (selectedSet.has(id)) return false;
    if (!isIdentityItemReady(item)) return false;
    if (input.interactiveOnly && item.targetId && input.adapterCapabilities?.[item.targetId]?.dispatchOnly === true) {
      return false;
    }
    return true;
  });
}

export function buildMemberFallbackChainSummary(input: {
  identityRef: string;
  fallbackOrigin?: FallbackOriginRef;
  fallbackIdentities: readonly string[];
  fallbackIdentityHints?: Readonly<Record<string, MemberChainHintLike>>;
  identities: readonly MemberChainIdentityCandidate[];
  primaryHint?: MemberChainHintLike;
  primaryPending?: boolean;
}): MemberFallbackChainSummary {
  const pendingLabel = t("written.fallback.chain.pendingNode", "待配身份");
  const unboundLabel = t("written.memberModal.tagUnbound", "未选身份");

  const namedById = new Map<string, MemberChainIdentityCandidate>();
  const harnessCandidates: MemberChainIdentityCandidate[] = [];
  for (const item of input.identities) {
    const identityId = item.ref?.identity?.trim();
    if (identityId && !namedById.has(identityId)) namedById.set(identityId, item);
    const harness = item.ref?.harness?.trim() || item.harnessId?.trim();
    if (harness) harnessCandidates.push(item);
  }
  const fallbackById = indexFallbackIdentityCatalog(input.identities);

  const primaryRef = resolvePrimaryIdentityRef({
    identityRef: input.identityRef,
    fallbackOrigin: input.fallbackOrigin,
  });
  const primaryId = resolvePrimaryIdentityId({
    identityRef: input.identityRef,
    fallbackOrigin: input.fallbackOrigin,
  });
  const primaryFallbackKey = resolvePrimaryFallbackKey({
    identityRef: input.identityRef,
    fallbackOrigin: input.fallbackOrigin,
  });
  let primary: FallbackChainNodeView;
  if (primaryId) {
    const info = namedById.get(primaryId);
    const displayName =
      (info && cleanChainDisplayName(info.name)) ||
      input.primaryHint?.name?.trim() ||
      pendingLabel;
    primary = {
      id: primaryId,
      role: "primary",
      rank: 0,
      displayName,
      pending: Boolean(input.primaryPending) || !info,
      active: false,
    };
  } else {
    const decoded = parseRefForChain(primaryRef);
    if (decoded.harness) {
      const info = findDefaultHarnessCandidate(harnessCandidates, decoded.harness);
      const displayName =
        (info && cleanChainDisplayName(info.name)) ||
        input.primaryHint?.name?.trim() ||
        decoded.harness ||
        pendingLabel;
      primary = {
        id: decoded.harness,
        role: "primary",
        rank: 0,
        displayName,
        pending: Boolean(input.primaryPending) || !info,
        active: false,
      };
    } else {
      primary = {
        id: "",
        role: "primary",
        rank: 0,
        displayName: input.primaryHint?.name?.trim() || unboundLabel,
        pending: true,
        active: false,
      };
    }
  }

  const seen = new Set<string>();
  if (primaryFallbackKey) seen.add(primaryFallbackKey);
  const fallbacks: FallbackChainNodeView[] = [];
  for (const raw of input.fallbackIdentities) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const info = fallbackById.get(id);
    const hintName = input.fallbackIdentityHints?.[id]?.name?.trim();
    const displayName = (info && cleanChainDisplayName(info.name)) || hintName || pendingLabel;
    const rank = fallbacks.length + 1;
    fallbacks.push({
      id,
      role: "fallback",
      rank,
      displayName,
      pending: !info || !isIdentityItemReady(info),
      active: isActiveFallbackCandidate(id, {
        identityRef: input.identityRef,
        fallbackOrigin: input.fallbackOrigin,
      }),
    });
  }

  const preview: FallbackChainNodeView[] = [
    primary,
    ...fallbacks.slice(0, MEMBER_CARD_INLINE_FALLBACK_LIMIT),
  ];

  const pendingSuffix = t("written.fallback.chain.tipPendingSuffix", "（待配）");
  const activeSuffix = t("written.fallback.chain.tipActiveSuffix", "（当前顶班）");
  const describeNode = (node: FallbackChainNodeView): string => {
    const base =
      node.role === "primary"
        ? t("written.fallback.chain.tipPrimary", "主担当：{name}", { name: node.displayName })
        : t("written.fallback.chain.tipFallback", "备用 {n}：{name}", { n: node.rank, name: node.displayName });
    if (node.active) return `${base}${activeSuffix}`;
    if (node.pending) return `${base}${pendingSuffix}`;
    return base;
  };
  const tooltip = [primary, ...fallbacks].map(describeNode).join(" → ");

  return {
    primary,
    fallbacks,
    preview,
    hiddenFallbackCount: Math.max(0, fallbacks.length - MEMBER_CARD_INLINE_FALLBACK_LIMIT),
    tooltip,
  };
}

export const DEFAULT_FALLBACK_MAX_WAIT_HOURS = 10;
export const DEFAULT_FALLBACK_MODE = "prompt" as const;
export const MAX_FALLBACK_IDENTITIES = 8;

export type FallbackMode = "prompt" | "auto";

export interface FallbackPolicyConfig {
  maxWaitHours?: number;
  mode?: FallbackMode;
}

export type FallbackOriginRef =
  | { identity: string; harness?: never }
  | { harness: string; identity?: never };

export interface FallbackDecisionSnapshot {
  decision: "wait" | "fallback" | "none_available";
  reason:
    | "within_threshold"
    | "threshold_exceeded"
    | "primary_unavailable"
    | "no_candidates_configured"
    | "all_candidates_unavailable";
  mode: FallbackMode;
  maxWaitHours: number;
  waitHours: number | null;
  resetsAt: string | null;
  recommendedFallback?: string;
  primaryUnavailable?: true;
}

export const MAX_FALLBACK_MAX_WAIT_HOURS = 720;

export interface FallbackStatusSnapshot {
  active: boolean;
  origin?: FallbackOriginRef;
  originLabel?: string;
  originRecovered?: boolean;
  originAutoRestoreReady?: boolean;
  decision?: FallbackDecisionSnapshot;
  recommendedLabel?: string;
}

export type FallbackPolicyParseResult =
  | { ok: true; config: { maxWaitHours: number; mode: FallbackMode } }
  | { ok: false; code: "INVALID_MAX_WAIT_HOURS" };

export function resolveFallbackDraftValues(config?: FallbackPolicyConfig | null): {
  maxWaitHours: string;
  mode: FallbackMode;
} {
  const hours =
    typeof config?.maxWaitHours === "number" && Number.isFinite(config.maxWaitHours) && config.maxWaitHours >= 0
      ? config.maxWaitHours
      : DEFAULT_FALLBACK_MAX_WAIT_HOURS;
  const mode: FallbackMode = config?.mode === "auto" ? "auto" : DEFAULT_FALLBACK_MODE;
  return { maxWaitHours: String(hours), mode };
}

/**
 * Parses group fallback policy form inputs.
 * Allows finite numbers within 0..720 hours (including 0 and decimals); blank falls back to default 10h.
 */
export function parseGroupFallbackInput(
  maxWaitHoursRaw: string,
  mode: FallbackMode,
): FallbackPolicyParseResult {
  const trimmed = maxWaitHoursRaw.trim();
  const normalizedMode: FallbackMode = mode === "auto" ? "auto" : "prompt";
  if (trimmed === "") {
    return {
      ok: true,
      config: { maxWaitHours: DEFAULT_FALLBACK_MAX_WAIT_HOURS, mode: normalizedMode },
    };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > MAX_FALLBACK_MAX_WAIT_HOURS) {
    return { ok: false, code: "INVALID_MAX_WAIT_HOURS" };
  }
  return {
    ok: true,
    config: { maxWaitHours: num, mode: normalizedMode },
  };
}

/**
 * Resolves the seat's primary identity ID used for self-exclusion in fallbackIdentities:
 * while a seat is temporarily running on a fallback identity, `fallbackOrigin` is its true primary.
 */
export function resolvePrimaryIdentityId(seat: {
  identityRef?: string;
  identity?: string;
  fallbackOrigin?: FallbackOriginRef;
}): string | undefined {
  if (seat.fallbackOrigin) {
    return seat.fallbackOrigin.identity?.trim() || undefined;
  }
  if (seat.identity?.trim()) return seat.identity.trim();
  const ref = seat.identityRef?.trim() ?? "";
  if (ref.startsWith("identity:")) return ref.slice("identity:".length).trim() || undefined;
  return undefined;
}

export function normalizeFallbackIdentities(
  ids: readonly string[] | undefined,
  primaryIdentityId?: string,
): string[] {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const primary = primaryIdentityId?.trim() ?? "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || id === primary || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_FALLBACK_IDENTITIES) break;
  }
  return out;
}

export function appendFallbackIdentity(
  list: readonly string[],
  candidateId: string,
  primaryIdentityId?: string,
): string[] {
  const clean = candidateId.trim();
  const base = normalizeFallbackIdentities(list, primaryIdentityId);
  if (!clean || clean === primaryIdentityId?.trim() || base.includes(clean)) return base;
  if (base.length >= MAX_FALLBACK_IDENTITIES) return base;
  return [...base, clean];
}

export function moveFallbackIdentity(
  list: readonly string[],
  index: number,
  delta: -1 | 1,
): string[] {
  const nextIndex = index + delta;
  if (index < 0 || index >= list.length || nextIndex < 0 || nextIndex >= list.length) {
    return [...list];
  }
  const copy = [...list];
  const [moved] = copy.splice(index, 1);
  copy.splice(nextIndex, 0, moved);
  return copy;
}

export function removeFallbackIdentity(list: readonly string[], index: number): string[] {
  if (index < 0 || index >= list.length) return [...list];
  return list.filter((_, i) => i !== index);
}

export type FallbackChainValidationResult =
  | { ok: true; ids: string[] }
  | {
      ok: false;
      code:
        | "FALLBACK_SELF_IDENTITY"
        | "FALLBACK_INVALID_ID"
        | "FALLBACK_LIMIT_EXCEEDED"
        | "FALLBACK_DISPATCH_ONLY";
      identityId?: string;
    };

/**
 * Validates seat fallback identities:
 * - Allows preserving not-yet-installed fallback IDs (pending until user installs them;
 *   runtime `decideFallback` safely skips `{ exists: false }`).
 * - Still enforces valid hikooId format, self-exclusion, deduplication, <= 8 cap,
 *   and secretary `dispatchOnly` rejection for locally-installed incompatible identities.
 */
export function validateMemberFallbackIdentities(
  ids: readonly string[] | undefined,
  primaryIdentityId: string | undefined,
  _knownIdentityIds?: ReadonlySet<string>,
  disallowedIdentityIds?: ReadonlySet<string>,
): FallbackChainValidationResult {
  if (!Array.isArray(ids) || ids.length === 0) return { ok: true, ids: [] };
  const primary = primaryIdentityId?.trim() ?? "";
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const raw of ids) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id) continue;
    if (!isValidHikooId(id)) {
      return { ok: false, code: "FALLBACK_INVALID_ID", identityId: id };
    }
    if (primary && id === primary) {
      return { ok: false, code: "FALLBACK_SELF_IDENTITY", identityId: id };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    if (disallowedIdentityIds?.has(id)) {
      return { ok: false, code: "FALLBACK_DISPATCH_ONLY", identityId: id };
    }
    normalized.push(id);
    if (normalized.length > MAX_FALLBACK_IDENTITIES) {
      return { ok: false, code: "FALLBACK_LIMIT_EXCEEDED" };
    }
  }
  return { ok: true, ids: normalized };
}

export function formatFallbackHoursCompact(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "0h";
  const rounded = Math.round(hours * 100) / 100;
  if (rounded <= 0) return `${Number(hours.toPrecision(2))}h`;
  return `${rounded}h`;
}

export interface FallbackWaitFormatOptions {
  thresholdHours?: number;
  exceedsThreshold?: boolean;
}

function formatHoursAndMinutes(totalMinutes: number, locale: "zh-CN" | "en"): string {
  const safeMins = Math.max(1, totalMinutes);
  if (safeMins < 60) {
    return locale === "en" ? `~${safeMins}m` : `约 ${safeMins} 分钟`;
  }
  const hours = Math.floor(safeMins / 60);
  const mins = safeMins % 60;
  if (mins === 0) {
    return locale === "en" ? `~${hours}h` : `约 ${hours}h`;
  }
  return locale === "en" ? `~${hours}h ${mins}m` : `约 ${hours}h ${mins}m`;
}

export function formatFallbackWaitHours(
  waitHours: number | null,
  locale: "zh-CN" | "en" = "zh-CN",
  options?: FallbackWaitFormatOptions,
): string {
  if (waitHours === null || !Number.isFinite(waitHours)) {
    return locale === "en" ? "long-term limit" : "长期受限";
  }
  const hasThreshold =
    options?.thresholdHours !== undefined && Number.isFinite(options.thresholdHours) && options.thresholdHours >= 0;
  const thresholdHours = hasThreshold ? options!.thresholdHours! : 0;
  const thresholdText = hasThreshold ? formatFallbackHoursCompact(thresholdHours) : "";
  const effectiveThreshold = hasThreshold ? Math.max(thresholdHours, Number.parseFloat(thresholdText) || 0) : 0;
  const exceeds = Boolean(hasThreshold && options?.exceedsThreshold);

  if (waitHours < 1 / 60) {
    if (exceeds && effectiveThreshold > 0) return `> ${thresholdText}`;
    return locale === "en" ? "< 1m" : "不足 1 分钟";
  }
  if (waitHours < 1) {
    const mins = Math.max(1, Math.min(59, Math.round(waitHours * 60)));
    if (exceeds && mins / 60 <= effectiveThreshold) {
      const ceilMins = Math.ceil(waitHours * 60);
      if (ceilMins / 60 > effectiveThreshold) {
        return formatHoursAndMinutes(ceilMins, locale);
      }
      return `> ${thresholdText}`;
    }
    return locale === "en" ? `~${mins}m` : `约 ${mins} 分钟`;
  }

  const rounded1 = Math.round(waitHours * 10) / 10;
  if (exceeds) {
    if (rounded1 > effectiveThreshold) {
      const compact = `${Number.isInteger(rounded1) ? rounded1 : rounded1.toFixed(1)}h`;
      return locale === "en" ? `~${compact}` : `约 ${compact}`;
    }
    const ceilMins = Math.ceil(waitHours * 60);
    if (ceilMins / 60 > effectiveThreshold) {
      return formatHoursAndMinutes(ceilMins, locale);
    }
    return `> ${thresholdText}`;
  }

  if (hasThreshold && !options?.exceedsThreshold && waitHours < thresholdHours && rounded1 >= thresholdHours) {
    const floorMins = Math.floor(waitHours * 60);
    if (floorMins > 0 && floorMins / 60 < thresholdHours) {
      return formatHoursAndMinutes(floorMins, locale);
    }
  }
  const compact = `${Number.isInteger(rounded1) ? rounded1 : rounded1.toFixed(1)}h`;
  return locale === "en" ? `~${compact}` : `约 ${compact}`;
}

export function isActiveFallbackCandidate(
  candidateId: string,
  seat: { identityRef?: string; fallbackOrigin?: FallbackOriginRef },
): boolean {
  if (!seat.fallbackOrigin) return false;
  const ref = seat.identityRef?.trim() ?? "";
  const currentId = ref.startsWith("identity:")
    ? ref.slice("identity:".length).trim()
    : ref.startsWith("harness:")
      ? ref.slice("harness:".length).trim()
      : "";
  return Boolean(currentId && candidateId.trim() === currentId);
}

export interface FallbackActionGuardResult {
  disabled: boolean;
  reason: "group_inactive" | "member_busy" | null;
}

export function getFallbackActionGuard(opts: {
  groupActive?: boolean;
  groupLifecycle?: "active" | "paused" | "completed";
  action?: "apply" | "restore";
  memberBusy: boolean;
}): FallbackActionGuardResult {
  const allowedByLifecycle =
    opts.groupLifecycle !== undefined
      ? opts.action === "restore"
        ? opts.groupLifecycle === "active" || opts.groupLifecycle === "paused"
        : opts.groupLifecycle === "active"
      : Boolean(opts.groupActive);
  if (!allowedByLifecycle) return { disabled: true, reason: "group_inactive" };
  if (opts.memberBusy) return { disabled: true, reason: "member_busy" };
  return { disabled: false, reason: null };
}

export interface FallbackAvatarSource {
  identity?: string;
  harness?: string;
  overrideAvatar?: string;
  avatar?: string;
  fallbackOrigin?: FallbackOriginRef;
}

export interface FallbackAvatarMeta {
  active: boolean;
  primarySrc?: string;
  primaryName: string;
  originSrc?: string;
  originName: string;
  currentName: string;
  originRecovered: boolean;
  tooltip?: string;
}

export type AvatarIdentityCandidate = Pick<IdentityOption | StandardIdentityItem, "name" | "avatar" | "default"> & {
  id?: string;
  ref?: { identity?: string; harness?: string };
};

export interface SnapshotAvatarRef {
  identity?: string;
  harnessId?: string;
  avatar?: string;
}

export interface PrimarySeatAvatarHint {
  origin?: FallbackOriginRef;
  customAvatar?: string;
}

function findIdentityByRef(
  ref: { identity?: string; harness?: string } | null | undefined,
  identities?: readonly AvatarIdentityCandidate[] | null,
): AvatarIdentityCandidate | undefined {
  if (!ref || (!ref.identity && !ref.harness) || !identities?.length) return undefined;
  const identityId = ref.identity?.trim();
  const harnessId = ref.harness?.trim();
  if (identityId) {
    return (
      identities.find((item) => !item.default && item.ref?.identity === identityId) ??
      identities.find((item) => item.ref?.identity === identityId || item.id === `identity:${identityId}`)
    );
  }
  if (harnessId) {
    return (
      identities.find((item) => item.default && item.ref?.harness === harnessId) ??
      identities.find((item) => !item.ref?.identity && item.ref?.harness === harnessId) ??
      identities.find((item) => item.id === `harness:${harnessId}`)
    );
  }
  return undefined;
}

export function primarySeatAvatarHint(
  seat: { identity?: string; harness?: string; fallbackOrigin?: FallbackOriginRef } | null | undefined,
  customAvatar?: string,
): PrimarySeatAvatarHint | undefined {
  const trimmed = customAvatar?.trim();
  if (!seat || !trimmed) return undefined;
  const origin: FallbackOriginRef | undefined =
    seat.fallbackOrigin ??
    (seat.identity ? { identity: seat.identity } : seat.harness ? { harness: seat.harness } : undefined);
  return origin ? { origin, customAvatar: trimmed } : undefined;
}

function snapshotMatchesPrimaryOrigin(
  snapshot: { identity?: string; harnessId?: string },
  origin: FallbackOriginRef | undefined,
): boolean {
  if (!origin) return false;
  if (origin.identity) return snapshot.identity === origin.identity;
  if (origin.harness) return !snapshot.identity && snapshot.harnessId === origin.harness;
  return false;
}

/**
 * Resolves the historical avatar for a message author snapshot (secretary private chat,
 * group member messages, and group secretary messages):
 * - Missing snapshot (legacy messages): falls back to `legacyFallbackAvatar`.
 * - Snapshot with explicit non-empty `avatar` URI: returns it directly.
 * - Snapshot with `identity` or `harnessId`: looks up the identity catalog; if found,
 *   uses that identity's avatar (or the seat's inline custom avatar when the snapshot
 *   matches the primary seat origin); if deleted/missing, returns `undefined` so
 *   `AvatarBadge` renders the historical snapshot's initial badge rather than leaking
 *   the current covering fallback identity's avatar.
 * - Snapshot without avatar or identity cues: returns `undefined` (snapshot initial).
 */
export function resolveSnapshotAvatar(
  snapshot: SnapshotAvatarRef | null | undefined,
  identities: readonly AvatarIdentityCandidate[] | null | undefined,
  legacyFallbackAvatar?: string,
  primarySeat?: PrimarySeatAvatarHint,
): string | undefined {
  if (!snapshot) return legacyFallbackAvatar || undefined;
  const explicitAvatar = snapshot.avatar?.trim();
  if (explicitAvatar) return explicitAvatar;
  if (snapshot.identity || snapshot.harnessId) {
    const matched = findIdentityByRef({ identity: snapshot.identity, harness: snapshot.harnessId }, identities);
    if (matched) {
      const matchedAvatar = matched.avatar?.trim();
      if (matchedAvatar) return matchedAvatar;
      if (primarySeat?.customAvatar && snapshotMatchesPrimaryOrigin(snapshot, primarySeat.origin)) {
        return primarySeat.customAvatar;
      }
    }
  }
  return undefined;
}

export function resolveSecretaryMessageAuthor(
  msg: Pick<
    SecretaryMessage,
    "role" | "kind" | "escalation" | "groupReply" | "xAuthorSnapshot" | "dispatchSource"
  > & { text?: string },
  secretaryName: string,
): string {
  if (msg.role === "user") {
    if (msg.dispatchSource) {
      return msg.dispatchSource.secretaryName.trim() || t("written.sec.dispatch.chiefFallback", "秘书长");
    }
    return "我";
  }
  if (msg.role === "secretary") {
    const snapName = msg.xAuthorSnapshot?.name?.trim() || secretaryName;
    if (msg.kind === "escalation" && msg.escalation?.groupName) {
      return `${snapName} · ${msg.escalation.groupName}`;
    }
    return snapName;
  }
  if (isInterruptedSecretaryTurnNotice(msg)) return t("written.sn.badge.turnInterrupted", "已中断");
  if (msg.kind === "boundary-approval") return t("written.sec.chat.boundaryApproval", "边界权限申请");
  if (msg.kind === "escalation" && msg.escalation) return `超时空闲提醒 · ${msg.escalation.groupName}`;
  if (msg.kind === "group-reply" && msg.groupReply) return `${msg.groupReply.fromName} · ${msg.groupReply.groupName}`;
  if (msg.kind === "action-result") return "执行回执";
  if (msg.kind === "recovery") return "重启恢复交接";
  if (msg.kind === "patrol") return "定时主动巡检";
  if (msg.kind === "quota-alert") return t("written.quota.alertAuthor", "额度预警");
  if (msg.kind === "channel-delivery-failed") return t("written.channel.deliveryFailedAuthor", "外部渠道回推失败");
  return "系统";
}

export function resolveGroupMessageAvatar(opts: {
  msg: {
    from: string;
    xSecretary?: { id?: string; identity?: string; harnessId?: string; avatar?: string };
    xAuthorSnapshot?: SnapshotAvatarRef;
  };
  identities?: readonly AvatarIdentityCandidate[] | null;
  memberAvatars?: ReadonlyMap<string, string>;
  memberPrimarySeats?: ReadonlyMap<string, PrimarySeatAvatarHint>;
  secretaryAvatars?: ReadonlyMap<string, string>;
  secretaryPrimarySeats?: ReadonlyMap<string, PrimarySeatAvatarHint>;
}): string | undefined {
  const { msg, identities, memberAvatars, memberPrimarySeats, secretaryAvatars, secretaryPrimarySeats } = opts;
  if (msg.from === "secretary") {
    const sec = msg.xSecretary;
    const legacySecAvatar = sec?.id ? secretaryAvatars?.get(sec.id) : undefined;
    const hasSnapshotCue = Boolean(sec?.identity || sec?.harnessId || sec?.avatar);
    return resolveSnapshotAvatar(
      hasSnapshotCue ? sec : undefined,
      identities,
      legacySecAvatar,
      sec?.id ? secretaryPrimarySeats?.get(sec.id) : undefined,
    );
  }
  return resolveSnapshotAvatar(
    msg.xAuthorSnapshot,
    identities,
    memberAvatars?.get(msg.from),
    memberPrimarySeats?.get(msg.from),
  );
}

/**
 * Unified resolver for member and secretary avatars, including fallback duty dual-avatar overlays.
 * During fallback duty, prefers the covering identity's avatar for the main circle/seal to avoid
 * colliding with a seat's custom avatar, and resolves the original identity's avatar & human-readable
 * names for the corner badge and hover tooltip.
 */
export function resolveFallbackAvatarMeta(opts: {
  source?: FallbackAvatarSource | null;
  fallbackStatus?: FallbackStatusSnapshot | null;
  identities?: readonly AvatarIdentityCandidate[] | null;
  displayName: string;
  fallbackPrimarySrc?: string;
}): FallbackAvatarMeta {
  const { source, fallbackStatus, identities, displayName, fallbackPrimarySrc } = opts;
  const origin = fallbackStatus?.origin ?? source?.fallbackOrigin;
  const currentIdentity = findIdentityByRef(
    { identity: source?.identity, harness: source?.harness },
    identities,
  );
  const customAvatar = source?.overrideAvatar?.trim() || source?.avatar?.trim() || undefined;
  const currentIdentityAvatar = currentIdentity?.avatar?.trim() || undefined;
  const cleanCurrentName =
    stripHarnessDisplaySuffix(currentIdentity?.name ?? "").trim() ||
    displayName.trim() ||
    t("written.fallback.avatar.fallbackIdentity", "备选身份");

  if (!origin) {
    return {
      active: false,
      primarySrc: fallbackPrimarySrc?.trim() || customAvatar || currentIdentityAvatar || undefined,
      primaryName: displayName,
      originName: "",
      currentName: cleanCurrentName,
      originRecovered: false,
    };
  }

  const originIdentity = findIdentityByRef(origin, identities);
  const originSrc = originIdentity?.avatar?.trim() || undefined;
  const rawOriginLabel = stripHarnessDisplaySuffix(fallbackStatus?.originLabel ?? "").trim();
  const safeOriginLabel =
    rawOriginLabel && rawOriginLabel !== origin.identity?.trim() && rawOriginLabel !== origin.harness?.trim()
      ? rawOriginLabel
      : "";
  const originName =
    stripHarnessDisplaySuffix(originIdentity?.name ?? "").trim() ||
    safeOriginLabel ||
    t("written.fallback.avatar.originIdentity", "原身份");
  const originRecovered = Boolean(fallbackStatus?.originRecovered);
  const fallbackPrimary = fallbackPrimarySrc?.trim() || undefined;
  const primarySrc = currentIdentity
    ? currentIdentityAvatar
    : (customAvatar && customAvatar !== originSrc ? customAvatar : undefined) ||
      (fallbackPrimary && fallbackPrimary !== originSrc ? fallbackPrimary : undefined);
  const tooltip = originRecovered
    ? t(
        "written.fallback.avatar.recoveredTip",
        "原身份「{origin}」已恢复可用，当前仍由「{current}」顶班",
        { origin: originName, current: cleanCurrentName },
      )
    : t(
        "written.fallback.avatar.activeTip",
        "原身份「{origin}」额度受限/待配，当前由「{current}」顶班",
        { origin: originName, current: cleanCurrentName },
      );

  return {
    active: true,
    primarySrc,
    primaryName: cleanCurrentName || displayName,
    originSrc,
    originName,
    currentName: cleanCurrentName,
    originRecovered,
    tooltip,
  };
}

export interface ReconcileMemberDraftLike {
  key: string;
  id: string;
  name: string;
  overrideName?: string;
  overrideAvatar?: string;
  identityRef: string;
  fallbackIdentities: string[];
  fallbackOrigin?: FallbackOriginRef;
  permissionMode?: ExecutionPermissionMode;
  memoryMode?: MemberMemoryMode;
  role: string;
  instructions: string;
  tools: readonly unknown[];
  cwd: string;
  disabled?: boolean;
}

function sameOriginRef(a?: FallbackOriginRef, b?: FallbackOriginRef): boolean {
  return (a?.identity ?? "") === (b?.identity ?? "") && (a?.harness ?? "") === (b?.harness ?? "");
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameTools(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function findMemberIndexByKeyOrId<T extends { key: string; id: string }>(
  members: readonly T[],
  key: string,
  stableId: string,
): number {
  const byKey = members.findIndex((m) => m.key === key);
  if (byKey >= 0) return byKey;
  const trimmedId = stableId.trim();
  if (!trimmedId) return -1;
  return members.findIndex((m) => m.id.trim() === trimmedId);
}

export function memberDraftContentSignature(member: ReconcileMemberDraftLike): string {
  return JSON.stringify({
    id: member.id,
    name: member.name,
    overrideName: member.overrideName ?? "",
    overrideAvatar: member.overrideAvatar ?? "",
    identityRef: member.identityRef,
    fallbackIdentities: member.fallbackIdentities,
    fallbackOrigin: member.fallbackOrigin ?? null,
    permissionMode: member.permissionMode ?? null,
    memoryMode: member.memoryMode ?? "continuous",
    role: member.role,
    instructions: member.instructions,
    tools: member.tools,
    cwd: member.cwd,
    disabled: Boolean(member.disabled),
  });
}

export type MemberModalReconcileResult<T extends ReconcileMemberDraftLike> =
  | { status: "missing" }
  | { status: "fallback-same-binding"; live: T }
  | { status: "conflict"; live: T; conflictingFields: string[] }
  | { status: "ok"; nextMembers: T[]; merged: T; matchedKey: string };

/**
 * Reconciles a member-edit modal draft against the latest `members` list.
 * Matches by transient `key` first and falls back to the stable original `initial.id`
 * (preventing silent edit loss when background updates regenerate draft keys).
 * Cleanly merges non-overlapping server updates (e.g. automatic fallback updating
 * `identityRef` + `fallbackOrigin` while the user edits other fields) and flags
 * conflicting field edits unless `forceOverwriteConflicts` is explicitly confirmed.
 */
export function reconcileMemberModalEdit<T extends ReconcileMemberDraftLike>(
  members: readonly T[],
  initial: T,
  draft: T,
  options?: { forceOverwriteConflicts?: boolean },
): MemberModalReconcileResult<T> {
  const idx = findMemberIndexByKeyOrId(members, initial.key, initial.id);
  if (idx < 0) return { status: "missing" };

  const live = members[idx];
  const force = options?.forceOverwriteConflicts === true;
  const conflictingFields: string[] = [];

  const userIdentityChanged =
    draft.identityRef !== initial.identityRef || !sameOriginRef(draft.fallbackOrigin, initial.fallbackOrigin);
  // Backend groups.update preserves old.fallbackOrigin whenever binding matches live (sameBinding),
  // so selecting the currently active fallback identity cannot clear fallbackOrigin via modal save.
  if (
    userIdentityChanged &&
    draft.identityRef === live.identityRef &&
    Boolean(live.fallbackOrigin) &&
    !draft.fallbackOrigin
  ) {
    return { status: "fallback-same-binding", live };
  }
  const serverIdentityChanged =
    live.identityRef !== initial.identityRef || !sameOriginRef(live.fallbackOrigin, initial.fallbackOrigin);

  let nextIdentityRef = live.identityRef;
  let nextFallbackOrigin = live.fallbackOrigin ? { ...live.fallbackOrigin } : undefined;
  if (userIdentityChanged && serverIdentityChanged) {
    const sameTarget =
      draft.identityRef === live.identityRef && sameOriginRef(draft.fallbackOrigin, live.fallbackOrigin);
    if (!sameTarget) conflictingFields.push("identityRef");
    if (sameTarget || force) {
      nextIdentityRef = draft.identityRef;
      nextFallbackOrigin = draft.fallbackOrigin ? { ...draft.fallbackOrigin } : undefined;
    }
  } else if (userIdentityChanged) {
    nextIdentityRef = draft.identityRef;
    nextFallbackOrigin = draft.fallbackOrigin ? { ...draft.fallbackOrigin } : undefined;
  }

  const pickField = <V>(
    field: string,
    initVal: V,
    draftVal: V,
    liveVal: V,
    isEq: (a: V, b: V) => boolean,
    ignoreServerChange = false,
  ): V => {
    const uChanged = !isEq(draftVal, initVal);
    const sChanged = !ignoreServerChange && !isEq(liveVal, initVal);
    if (uChanged && sChanged && !isEq(draftVal, liveVal)) {
      conflictingFields.push(field);
      return force ? draftVal : liveVal;
    }
    if (uChanged) return draftVal;
    return liveVal;
  };

  const strEq = (a: string, b: string) => a === b;
  const boolEq = (a: boolean, b: boolean) => a === b;
  const syntheticOverrideFromSwap =
    serverIdentityChanged && !(initial.overrideName ?? "") && (live.overrideName ?? "") === initial.name;

  const nextPermissionMode = pickField(
    "permissionMode",
    initial.permissionMode,
    draft.permissionMode,
    live.permissionMode,
    (a, b) => a === b,
  );
  const nextMemoryMode = pickField(
    "memoryMode",
    initial.memoryMode ?? "continuous",
    draft.memoryMode ?? "continuous",
    live.memoryMode ?? "continuous",
    (a, b) => a === b,
  );

  const merged = {
    ...live,
    key: live.key,
    id: pickField("id", initial.id, draft.id, live.id, strEq),
    name: pickField("name", initial.name, draft.name, live.name, strEq),
    overrideName: pickField(
      "overrideName",
      initial.overrideName ?? "",
      draft.overrideName ?? "",
      live.overrideName ?? "",
      strEq,
      syntheticOverrideFromSwap,
    ),
    overrideAvatar: pickField(
      "overrideAvatar",
      initial.overrideAvatar ?? "",
      draft.overrideAvatar ?? "",
      live.overrideAvatar ?? "",
      strEq,
    ),
    identityRef: nextIdentityRef,
    fallbackIdentities: [
      ...pickField(
        "fallbackIdentities",
        initial.fallbackIdentities,
        draft.fallbackIdentities,
        live.fallbackIdentities,
        sameStringArray,
      ),
    ],
    role: pickField("role", initial.role, draft.role, live.role, strEq),
    instructions: pickField("instructions", initial.instructions, draft.instructions, live.instructions, strEq),
    tools: [...pickField("tools", initial.tools, draft.tools, live.tools, sameTools)],
    cwd: pickField("cwd", initial.cwd, draft.cwd, live.cwd, strEq),
    disabled: pickField("disabled", Boolean(initial.disabled), Boolean(draft.disabled), Boolean(live.disabled), boolEq),
  } as T;

  if (nextPermissionMode !== undefined) {
    merged.permissionMode = nextPermissionMode;
  } else {
    delete merged.permissionMode;
  }
  if (nextMemoryMode === "stateless") {
    merged.memoryMode = "stateless";
  } else {
    delete merged.memoryMode;
  }

  if (nextFallbackOrigin) {
    merged.fallbackOrigin = nextFallbackOrigin;
  } else {
    delete merged.fallbackOrigin;
  }

  if (conflictingFields.length > 0 && !force) {
    return { status: "conflict", live, conflictingFields };
  }

  return {
    status: "ok",
    nextMembers: members.map((m, i) => (i === idx ? merged : m)),
    merged,
    matchedKey: live.key,
  };
}

export interface ChatFallbackAlertItem {
  memberId: string;
  memberName: string;
  kind: "decision" | "recovered";
  status: FallbackStatusSnapshot;
  memberBusy: boolean;
}

export function fallbackOriginDisplayLabel(status?: FallbackStatusSnapshot): string {
  if (!status) return "";
  const rawLabel = stripHarnessDisplaySuffix(status.originLabel ?? "").trim();
  if (!rawLabel) return "";
  const originId = status.origin?.identity?.trim();
  const originHarness = status.origin?.harness?.trim();
  if ((originId && rawLabel === originId) || (originHarness && rawLabel === originHarness)) {
    return "";
  }
  return rawLabel;
}

/**
 * Collects active (non-disabled) group members that require an inline group-chat
 * quota exhaustion decision card or a lightweight origin-recovered restore prompt.
 */
export function collectChatFallbackAlerts(
  members: readonly {
    id: string;
    name: string;
    overrideName?: string;
    identity?: string;
    harness?: string;
    disabled?: boolean;
  }[],
  statuses: ReadonlyMap<string, { status: { state: string }; fallback?: FallbackStatusSnapshot }>,
  identities?: readonly IdentityOption[],
): ChatFallbackAlertItem[] {
  const decisionAlerts: ChatFallbackAlertItem[] = [];
  const recoveredAlerts: ChatFallbackAlertItem[] = [];

  for (const member of members) {
    if (member.disabled === true) continue;
    const live = statuses.get(member.id);
    const fb = live?.fallback;
    if (!fb) continue;
    const memberName = memberDisplayName(member, identities) || member.id;
    const state = live?.status.state ?? "stopped";
    const memberBusy = state === "running" || state === "starting";

    if (fb.decision) {
      decisionAlerts.push({
        memberId: member.id,
        memberName,
        kind: "decision",
        status: fb,
        memberBusy,
      });
    }
    if (fb.active && fb.originRecovered) {
      recoveredAlerts.push({
        memberId: member.id,
        memberName,
        kind: "recovered",
        status: fb,
        memberBusy,
      });
    }
  }

  return [...decisionAlerts, ...recoveredAlerts];
}
