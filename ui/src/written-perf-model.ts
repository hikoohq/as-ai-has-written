import type { IdentityOption, ResolvedIdentityTool, SecretarySummary } from "./types.js";

export interface IdentityHeavyDetail {
  ref: { identity?: string; harness?: string };
  systemPrompt?: string;
  resolvedTools?: ResolvedIdentityTool[];
}

export interface IdentityHeavyDetailResponse {
  identities?: IdentityHeavyDetail[];
}

const IDENTITY_DETAIL_OPENDATA_KINDS = new Set([
  "identity",
  "harness",
  "skill",
  "mcp",
  "combination",
]);

export function identityRefDetailKey(ref: { identity?: string; harness?: string } | null | undefined): string | null {
  if (!ref) return null;
  if (typeof ref.identity === "string" && ref.identity) return `identity:${ref.identity}`;
  if (typeof ref.harness === "string" && ref.harness) return `harness:${ref.harness}`;
  return null;
}

export function isIdentityDetailOpenDataKind(kind?: string): boolean {
  return !kind || IDENTITY_DETAIL_OPENDATA_KINDS.has(kind);
}

export function indexIdentityHeavyDetails(
  items: readonly IdentityHeavyDetail[] | null | undefined,
): Map<string, IdentityHeavyDetail> {
  const map = new Map<string, IdentityHeavyDetail>();
  if (!Array.isArray(items)) return map;
  for (const item of items) {
    const key = identityRefDetailKey(item?.ref);
    if (!key) continue;
    map.set(key, item);
  }
  return map;
}

export function mergeIdentityDetails(
  identities: readonly IdentityOption[],
  details: ReadonlyMap<string, IdentityHeavyDetail>,
): IdentityOption[] {
  if (details.size === 0 || identities.length === 0) return identities as IdentityOption[];
  let changed = false;
  const next = identities.map((item) => {
    const key = identityRefDetailKey(item.ref);
    if (!key) return item;
    const detail = details.get(key);
    if (!detail) return item;
    const nextPrompt = detail.systemPrompt;
    const nextResolvedTools = detail.resolvedTools ?? [];
    if (item.systemPrompt === nextPrompt && item.resolvedTools === nextResolvedTools) return item;
    changed = true;
    return {
      ...item,
      systemPrompt: nextPrompt,
      resolvedTools: nextResolvedTools,
    };
  });
  return changed ? next : (identities as IdentityOption[]);
}

export function shouldReuseInFlightCatalogOnVisible(opts: {
  inFlight: boolean;
  hiddenCatalogDirty: boolean;
  catalogFailed: boolean;
}): boolean {
  return opts.inFlight && !opts.hiddenCatalogDirty && !opts.catalogFailed;
}

export function shouldRefreshCatalogOnDocumentVisible(opts: {
  documentHidden: boolean;
  viewVisible: boolean;
  hiddenCatalogDirty: boolean;
  catalogFailed: boolean;
}): boolean {
  return !opts.documentHidden && opts.viewVisible && (opts.hiddenCatalogDirty || opts.catalogFailed);
}

export function shouldRefreshCurrentGroupStatusForSessionEvent(opts: {
  sessionId?: string | null;
  currentWorkspaceId?: string | null;
  secretaries?: readonly Pick<SecretarySummary, "sessionId">[];
  sessionOwnerById?: ReadonlyMap<string, string>;
}): boolean {
  const currentWorkspaceId = opts.currentWorkspaceId?.trim();
  if (!currentWorkspaceId) return false;
  const sid = opts.sessionId?.trim();
  if (!sid) return true;
  if (opts.secretaries?.some((sec) => sec.sessionId === sid)) return false;
  const owner = opts.sessionOwnerById?.get(sid);
  if (owner !== undefined) return owner === currentWorkspaceId;
  return true;
}

export function replaceSessionOwnersForScope(
  ownerMap: Map<string, string>,
  ownerKey: string,
  sessionIds: readonly string[],
): void {
  for (const [sid, existingOwner] of ownerMap) {
    if (existingOwner === ownerKey) ownerMap.delete(sid);
  }
  for (const sid of sessionIds) {
    if (sid) ownerMap.set(sid, ownerKey);
  }
}
