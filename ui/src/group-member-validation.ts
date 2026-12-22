import { formatIdentityDisplayName } from "./identity-jump.js";
import type { MarketIdentityHint } from "./market-identity-replace.js";
import {
  memberDisplayName,
  type ExecutionPermissionMode,
  type GroupMember,
  type IdentityOption,
  type MemberFallbackOrigin,
  type MemberMemoryMode,
  type ToolSelection,
} from "./types.js";

export interface MemberDraft {
  key: string;
  /** Original member ID persisted on the server for an existing group (undefined for new/copied/template drafts). */
  persistedId?: string;
  id: string;
  name: string;
  overrideName?: string;
  overrideAvatar?: string;
  identityRef: string;
  identityHint?: MarketIdentityHint;
  recommendedHarness?: string;
  fallbackIdentities: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
  fallbackOrigin?: MemberFallbackOrigin;
  permissionMode?: ExecutionPermissionMode;
  memoryMode?: MemberMemoryMode;
  role: string;
  instructions: string;
  tools: ToolSelection[];
  cwd: string;
  disabled?: boolean;
}

let nextMemberKey = 1;

export function encodeIdentityRef(ref?: { identity?: string; harness?: string }): string {
  if (ref?.identity) return `identity:${ref.identity}`;
  if (ref?.harness) return `harness:${ref.harness}`;
  return "";
}

export function decodeIdentityRef(value: string): { identity?: string; harness?: string } {
  if (value.startsWith("identity:")) return { identity: value.slice("identity:".length) };
  if (value.startsWith("harness:")) return { harness: value.slice("harness:".length) };
  return {};
}

export function makeMemberDraft(
  seed?: Partial<GroupMember>,
  fallbackRef = "",
  identities?: readonly IdentityOption[],
  options?: { persistedId?: string },
): MemberDraft {
  const ref = encodeIdentityRef({ identity: seed?.identity, harness: seed?.harness }) || fallbackRef;
  const matchedIdentity = identities?.find((item) => encodeIdentityRef(item.ref) === ref);
  const idName = matchedIdentity?.name.trim() ?? "";
  const seedOverride = seed?.overrideName?.trim() ?? "";
  const seedName = seed?.name?.trim() ?? "";
  const initialOverride =
    seedOverride || (seedName && (!idName || seedName !== idName) ? seedName : "");

  return {
    key: `member-${nextMemberKey++}`,
    ...(options?.persistedId ? { persistedId: options.persistedId } : {}),
    id: seed?.id ?? "",
    name: seedName,
    overrideName: initialOverride,
    overrideAvatar: seed?.overrideAvatar ?? "",
    identityRef: ref,
    ...(seed?.identityHint ? { identityHint: { ...seed.identityHint } } : {}),
    ...(seed?.recommendedHarness ? { recommendedHarness: seed.recommendedHarness } : {}),
    fallbackIdentities: Array.isArray(seed?.fallbackIdentities) ? [...seed.fallbackIdentities] : [],
    ...(seed?.fallbackIdentityHints ? { fallbackIdentityHints: { ...seed.fallbackIdentityHints } } : {}),
    ...(seed?.fallbackOrigin ? { fallbackOrigin: { ...seed.fallbackOrigin } } : {}),
    ...(seed?.permissionMode !== undefined ? { permissionMode: seed.permissionMode } : {}),
    ...(seed?.memoryMode === "stateless" ? { memoryMode: "stateless" as const } : {}),
    role: seed?.role ?? "",
    instructions: seed?.instructions ?? "",
    tools: seed?.tools ? seed.tools.map((item) => ({ ...item })) : [],
    cwd: seed?.cwd ?? "",
    disabled: seed?.disabled === true,
  };
}

export function memberDraftDisplayName(
  draft: Pick<MemberDraft, "id" | "name" | "overrideName" | "identityRef">,
  identityByValue?: ReadonlyMap<string, IdentityOption>,
  fallback = "成员",
): string {
  const custom = draft.overrideName?.trim();
  const matched = formatIdentityDisplayName(identityByValue?.get(draft.identityRef)?.name).trim();
  const decoded = decodeIdentityRef(draft.identityRef);
  if (custom) {
    return (
      memberDisplayName(
        { id: draft.id.trim() || undefined, name: draft.name, overrideName: custom, ...decoded },
        matched,
      ) || fallback
    );
  }
  if (matched) return matched;
  if (draft.name.trim()) {
    return (
      memberDisplayName(
        { id: draft.id.trim() || undefined, name: draft.name, ...decoded },
        "",
      ) || fallback
    );
  }
  return draft.id.trim() || fallback;
}

export function resolveMemberNamesForSave(
  draft: Pick<MemberDraft, "name" | "overrideName">,
  identityName?: string,
): { name: string; overrideName?: string } {
  const custom = draft.overrideName?.trim() ?? "";
  const base = identityName?.trim() || draft.name.trim();
  if (custom && base && custom !== base) {
    return { name: base, overrideName: custom };
  }
  return { name: custom || base };
}

export function cloneMemberDraft(draft: MemberDraft): MemberDraft {
  return {
    ...draft,
    ...(draft.identityHint ? { identityHint: { ...draft.identityHint } } : {}),
    fallbackIdentities: [...draft.fallbackIdentities],
    ...(draft.fallbackIdentityHints ? { fallbackIdentityHints: { ...draft.fallbackIdentityHints } } : {}),
    ...(draft.fallbackOrigin ? { fallbackOrigin: { ...draft.fallbackOrigin } } : {}),
    tools: draft.tools.map((item) => ({ ...item })),
  };
}
