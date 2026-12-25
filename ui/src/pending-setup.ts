import { t } from "./i18n.js";
import type { MarketIdentityHint } from "./market-identity-replace.js";
import { indexFallbackIdentityCatalog } from "./member-fallback.js";
import type { AdapterCapabilitiesMap, IdentityOption, SecretaryConfig, StandardIdentityItem } from "./types.js";

export type IdentitySetupItem = {
  id?: string;
  ref?: { identity?: string; harness?: string };
  name?: string;
  default?: boolean;
  harnessId?: string;
  targetId?: string;
  pendingSetup?: boolean;
  issues?: readonly unknown[];
};

export type SeatPendingReason =
  | "unbound"
  | "pending-identity"
  | "missing-identity"
  | "missing-harness";

export interface SeatSetupInspection<T extends IdentitySetupItem = IdentitySetupItem> {
  pending: boolean;
  reason?: SeatPendingReason;
  identityId?: string;
  harnessId?: string;
  matchedIdentity?: T;
  /** True when the primary identity is pending/missing but at least one fallback identity in the chain is locally ready. */
  hasUsableFallback?: true;
  /** First locally-ready fallback identity ID in order. */
  usableFallbackId?: string;
  /** Matched catalog identity item for `usableFallbackId`. */
  usableFallbackIdentity?: T;
}

export interface TemplatePendingSetupSummary {
  pendingCount: number;
  hasPending: boolean;
  pendingIdentityIds: string[];
  /** Seats whose primary and entire fallback chain have 0 ready local identities. */
  blockedCount: number;
  /** Seats whose primary is pending/missing but have at least one ready local fallback identity. */
  fallbackReadyCount: number;
  hasBlocked: boolean;
}

function decodeRef(ref: string): { identity?: string; harness?: string } {
  const trimmed = ref.trim();
  if (trimmed.startsWith("identity:") && trimmed.length > "identity:".length) {
    return { identity: trimmed.slice("identity:".length).trim() || undefined };
  }
  if (trimmed.startsWith("harness:") && trimmed.length > "harness:".length) {
    return { harness: trimmed.slice("harness:".length).trim() || undefined };
  }
  return {};
}

function hasIssueCode(issues: readonly unknown[] | undefined, code: string): boolean {
  if (!Array.isArray(issues) || issues.length === 0) return false;
  return issues.some(
    (issue) =>
      typeof issue === "object" &&
      issue !== null &&
      "code" in issue &&
      (issue as { code?: unknown }).code === code,
  );
}

function hasErrorSeverityIssue(issues: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(issues) || issues.length === 0) return false;
  return issues.some(
    (issue) =>
      typeof issue === "object" &&
      issue !== null &&
      "severity" in issue &&
      (issue as { severity?: unknown }).severity === "error",
  );
}

/**
 * Checks whether a local identity item is in the downloaded-but-unconfigured
 * `pendingSetup` state (no engine bound yet).
 */
export function isIdentityItemPendingSetup(
  item?: Pick<IdentitySetupItem, "pendingSetup" | "harnessId" | "targetId" | "default" | "issues"> | null,
): boolean {
  if (!item) return false;
  if (item.pendingSetup === true) return true;
  if (hasIssueCode(item.issues, "HARNESS_UNCONFIGURED")) return true;
  if (!item.default && !item.harnessId?.trim() && !item.targetId?.trim()) return true;
  return false;
}

/**
 * Checks whether an identity's bound engine has been removed / unregistered (`HARNESS_NOT_FOUND`).
 */
export function isIdentityItemHarnessMissing(
  item?: Pick<IdentitySetupItem, "issues"> | null,
): boolean {
  return Boolean(item && hasIssueCode(item.issues, "HARNESS_NOT_FOUND"));
}

/**
 * Checks whether a catalog identity or native engine entry is locally ready
 * to be selected as a fallback backup (not pending setup, missing engine, or error-severity broken).
 */
export function isIdentityItemReady(
  item?: Pick<IdentitySetupItem, "pendingSetup" | "harnessId" | "targetId" | "default" | "issues"> | null,
): boolean {
  if (!item) return false;
  return !isIdentityItemPendingSetup(item) && !isIdentityItemHarnessMissing(item) && !hasErrorSeverityIssue(item.issues);
}

function findMatchingIdentity<T extends IdentitySetupItem>(
  identities: readonly T[],
  ref: { identity?: string; harness?: string },
): T | undefined {
  if (ref.identity) {
    const key = `identity:${ref.identity}`;
    return identities.find((item) => item.ref?.identity === ref.identity || item.id === key);
  }
  if (ref.harness) {
    const key = `harness:${ref.harness}`;
    return identities.find(
      (item) => (!item.ref?.identity && item.ref?.harness === ref.harness) || item.id === key,
    );
  }
  return undefined;
}

function findFirstUsableFallback<T extends IdentitySetupItem>(
  fallbackIdentities: readonly string[] | null | undefined,
  primaryFallbackKey: string | undefined,
  identities: readonly T[],
  options?: { interactiveOnly?: boolean; adapterCapabilities?: AdapterCapabilitiesMap },
): { id: string; identity: T } | undefined {
  if (!Array.isArray(fallbackIdentities) || fallbackIdentities.length === 0 || identities.length === 0) {
    return undefined;
  }
  const primary = primaryFallbackKey?.trim() ?? "";
  const indexed = indexFallbackIdentityCatalog(identities);
  for (const raw of fallbackIdentities) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || id === primary) continue;
    const matched = indexed.get(id);
    if (!matched || !isIdentityItemReady(matched)) {
      continue;
    }
    if (options?.interactiveOnly && options.adapterCapabilities && matched.targetId) {
      if (options.adapterCapabilities[matched.targetId]?.dispatchOnly === true) continue;
    }
    return { id, identity: matched };
  }
  return undefined;
}

function attachUsableFallback<T extends IdentitySetupItem>(
  inspection: SeatSetupInspection<T>,
  fallbackIdentities: readonly string[] | null | undefined,
  identities: readonly T[],
  options?: { interactiveOnly?: boolean; adapterCapabilities?: AdapterCapabilitiesMap },
): SeatSetupInspection<T> {
  if (!inspection.pending) return inspection;
  const usable = findFirstUsableFallback(
    fallbackIdentities,
    inspection.identityId ?? inspection.harnessId,
    identities,
    options,
  );
  if (!usable) return inspection;
  return {
    ...inspection,
    hasUsableFallback: true,
    usableFallbackId: usable.id,
    usableFallbackIdentity: usable.identity,
  };
}

/**
 * Inspects a group/template member seat to determine whether it needs local
 * identity/engine setup or re-binding before running.
 */
export function inspectMemberSeatSetup<T extends IdentitySetupItem>(
  seat: {
    identityRef?: string;
    identity?: string | null;
    harness?: string | null;
    fallbackIdentities?: readonly string[] | null;
    disabled?: boolean;
  },
  identities: readonly T[],
): SeatSetupInspection<T> {
  if (seat.disabled === true) return { pending: false };
  const ref =
    seat.identityRef !== undefined
      ? decodeRef(seat.identityRef)
      : {
          identity: seat.identity?.trim() || undefined,
          harness: seat.identity?.trim() ? undefined : seat.harness?.trim() || undefined,
        };

  if (!ref.identity && !ref.harness) {
    return { pending: true, reason: "unbound" };
  }

  const matched = findMatchingIdentity(identities, ref);
  if (ref.identity) {
    if (!matched) {
      return attachUsableFallback(
        { pending: true, reason: "missing-identity", identityId: ref.identity },
        seat.fallbackIdentities,
        identities,
      );
    }
    if (isIdentityItemPendingSetup(matched)) {
      return attachUsableFallback(
        {
          pending: true,
          reason: "pending-identity",
          identityId: ref.identity,
          matchedIdentity: matched,
        },
        seat.fallbackIdentities,
        identities,
      );
    }
    if (isIdentityItemHarnessMissing(matched)) {
      return attachUsableFallback(
        {
          pending: true,
          reason: "missing-harness",
          identityId: ref.identity,
          harnessId: matched.harnessId,
          matchedIdentity: matched,
        },
        seat.fallbackIdentities,
        identities,
      );
    }
    if (hasErrorSeverityIssue(matched.issues)) {
      return attachUsableFallback(
        {
          pending: true,
          reason: "pending-identity",
          identityId: ref.identity,
          matchedIdentity: matched,
        },
        seat.fallbackIdentities,
        identities,
      );
    }
    return { pending: false, identityId: ref.identity, matchedIdentity: matched };
  }

  if (!matched || isIdentityItemHarnessMissing(matched)) {
    return attachUsableFallback(
      { pending: true, reason: "missing-harness", harnessId: ref.harness, ...(matched ? { matchedIdentity: matched } : {}) },
      seat.fallbackIdentities,
      identities,
    );
  }
  if (isIdentityItemPendingSetup(matched) || hasErrorSeverityIssue(matched.issues)) {
    return attachUsableFallback(
      { pending: true, reason: "pending-identity", harnessId: ref.harness, matchedIdentity: matched },
      seat.fallbackIdentities,
      identities,
    );
  }
  return { pending: false, harnessId: ref.harness, matchedIdentity: matched };
}

/**
 * Summarizes pending/broken setup seats across a template's (or group's) member list.
 */
export function inspectTemplatePendingSetup(
  members: readonly {
    identityRef?: string;
    identity?: string | null;
    harness?: string | null;
    fallbackIdentities?: readonly string[] | null;
    disabled?: boolean;
  }[],
  identities: readonly (IdentityOption | StandardIdentityItem)[],
): TemplatePendingSetupSummary {
  let pendingCount = 0;
  let blockedCount = 0;
  let fallbackReadyCount = 0;
  const pendingIdentityIds: string[] = [];
  const seenIdentityIds = new Set<string>();

  for (const member of members) {
    const res = inspectMemberSeatSetup(member, identities);
    if (!res.pending) continue;
    pendingCount += 1;
    if (res.hasUsableFallback) fallbackReadyCount += 1;
    else blockedCount += 1;
    if (
      (res.reason === "pending-identity" || res.reason === "missing-harness") &&
      res.identityId &&
      res.matchedIdentity &&
      !seenIdentityIds.has(res.identityId)
    ) {
      seenIdentityIds.add(res.identityId);
      pendingIdentityIds.push(res.identityId);
    }
  }

  return {
    pendingCount,
    hasPending: pendingCount > 0,
    pendingIdentityIds,
    blockedCount,
    fallbackReadyCount,
    hasBlocked: blockedCount > 0,
  };
}

/**
 * Single source of truth for whether a secretary is ready for interactive chat (#73):
 * unbound or Pending Setup (without a usable fallback identity) is NOT ready.
 */
export function isSecretaryIdentityReady<T extends IdentitySetupItem>(
  secretary: {
    identity?: string | null;
    harness?: string | null;
    fallbackIdentities?: readonly string[] | null;
    pendingSetup?: boolean;
  } | null | undefined,
  identities: readonly T[],
  adapterCapabilities?: AdapterCapabilitiesMap,
): boolean {
  if (!secretary) return false;
  const setup = inspectSecretarySetup(secretary, identities, adapterCapabilities);
  return !setup.pending || Boolean(setup.hasUsableFallback);
}

/**
 * Inspects a secretary's bound identity/harness state, preferring live catalog
 * identities when loaded and falling back to server-computed `pendingSetup`.
 */
export function inspectSecretarySetup<T extends IdentitySetupItem>(
  secretary: {
    identity?: string | null;
    harness?: string | null;
    fallbackIdentities?: readonly string[] | null;
    pendingSetup?: boolean;
  },
  identities: readonly T[],
  adapterCapabilities?: AdapterCapabilitiesMap,
): SeatSetupInspection<T> {
  const identity = secretary.identity?.trim() || undefined;
  const harness = identity ? undefined : secretary.harness?.trim() || undefined;
  if (!identity && !harness) {
    return { pending: true, reason: "unbound" };
  }

  const fbOpts = { interactiveOnly: true, adapterCapabilities };
  const serverBlocked = secretary.pendingSetup === true;
  const withFallback = (base: SeatSetupInspection<T>): SeatSetupInspection<T> =>
    serverBlocked ? base : attachUsableFallback(base, secretary.fallbackIdentities, identities, fbOpts);
  const matched = findMatchingIdentity(identities, { identity, harness });
  if (matched) {
    if (isIdentityItemPendingSetup(matched)) {
      return withFallback({
        pending: true,
        reason: "pending-identity",
        identityId: identity,
        matchedIdentity: matched,
      });
    }
    if (isIdentityItemHarnessMissing(matched)) {
      return withFallback({
        pending: true,
        reason: "missing-harness",
        identityId: identity,
        harnessId: matched.harnessId ?? harness,
        matchedIdentity: matched,
      });
    }
    if (hasErrorSeverityIssue(matched.issues)) {
      return withFallback({
        pending: true,
        reason: "pending-identity",
        identityId: identity,
        matchedIdentity: matched,
      });
    }
    return { pending: false, identityId: identity, harnessId: harness, matchedIdentity: matched };
  }

  if (identities.length > 0) {
    return withFallback(
      identity
        ? { pending: true, reason: "missing-identity", identityId: identity }
        : { pending: true, reason: "missing-harness", harnessId: harness },
    );
  }

  if (serverBlocked) {
    return identity
      ? { pending: true, reason: "pending-identity", identityId: identity }
      : { pending: true, reason: "missing-harness", harnessId: harness };
  }

  return { pending: false, identityId: identity, harnessId: harness };
}

/**
 * Formats a concise human-readable «模板推荐：…» summary from `identityHint`
 * and optional seat-level `recommendedHarness`.
 */
export function formatMarketIdentityHintSummary(
  hint?: MarketIdentityHint | null,
  recommendedHarness?: string | null,
  formatHarness: (id: string) => string = (id) => id,
): string {
  const parts: string[] = [];
  const name = hint?.name?.trim();
  const harnessId = hint?.harness?.trim() || recommendedHarness?.trim() || "";
  const model = hint?.model?.trim();
  const effort = hint?.reasoningEffort?.trim();

  if (name) parts.push(name);
  if (harnessId) parts.push(formatHarness(harnessId));
  if (model) {
    parts.push(effort ? `${model} (${effort})` : model);
  } else if (effort) {
    parts.push(effort);
  }
  return parts.join(" · ");
}

/**
 * Formats optional market-recommended secretary governance hints.
 */
export function formatRecommendedGovernanceSummary(
  gov?: (SecretaryConfig["recommendedGovernance"] & { permissionMode?: "read-only" | "edits" | "full-access" }) | null,
): string {
  if (!gov) return "";
  const parts: string[] = [];
  if (gov.permissionMode === "read-only") {
    parts.push(t("written.sec.recGov.permReadOnly", "执行权限：只读"));
  } else if (gov.permissionMode === "edits") {
    parts.push(t("written.sec.recGov.permEdits", "执行权限：改文件"));
  } else if (gov.permissionMode === "full-access") {
    parts.push(t("written.sec.recGov.permFullAccess", "执行权限：完全自主"));
  }
  if (gov.approvalMode === "manual") {
    parts.push(t("written.sec.recGov.manual", "人工审批"));
  } else if (gov.approvalMode === "auto-routine") {
    parts.push(t("written.sec.recGov.autoRoutine", "常规操作自动审批"));
  } else if (gov.approvalMode === "auto-all") {
    parts.push(t("written.sec.recGov.autoAll", "全自动审批"));
  }
  const perms: string[] = [];
  if (gov.permissions?.workspaceAndRepos) {
    perms.push(t("written.sec.recGov.permWorkspace", "工作区与仓库"));
  }
  if (gov.permissions?.groupOperations) {
    perms.push(t("written.sec.recGov.permGroups", "项目组协作"));
  }
  if (gov.permissions?.channelsAndPlugins) {
    perms.push(t("written.sec.recGov.permChannels", "外部渠道与插件"));
  }
  if (perms.length > 0) {
    parts.push(perms.join(" / "));
  }
  return parts.join(" · ");
}
