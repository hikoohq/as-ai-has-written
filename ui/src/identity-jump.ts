import type { ShellBookmarkPageId, UiBridge } from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import type { IdentityOption, StandardIdentityItem } from "./types.js";

const NATIVE_DEFAULT_SUFFIX = /\s*·\s*本机原生(?:\s*[（(]默认[)）])?$/;

export function formatIdentityDisplayName(name: string | null | undefined): string {
  const raw = name?.trim() ?? "";
  if (!raw) return "";
  const stripped = stripHarnessDisplaySuffix(raw).trim() || raw;
  if (NATIVE_DEFAULT_SUFFIX.test(stripped)) {
    return stripped.replace(NATIVE_DEFAULT_SUFFIX, ` · ${t("written.identity.nativeSuffix", "本机原生")}`);
  }
  return stripped;
}

export interface LocalIdentityJumpTarget {
  itemId: string;
  name: string;
  kind: "identity" | "harness";
}

type IdentityCandidate = Pick<IdentityOption, "ref" | "name" | "default"> | Pick<StandardIdentityItem, "ref" | "name" | "default">;

/**
 * Resolves a bound identity reference (`"identity:<id>"`, `"harness:<id>"`, or a raw derived identity ID)
 * against the local catalog so shortcut buttons only appear for identities that actually exist on this machine.
 */
export function resolveLocalIdentityTarget(
  rawRef: string | { identity?: string | null; harness?: string | null } | null | undefined,
  identities: readonly IdentityCandidate[],
): LocalIdentityJumpTarget | null {
  if (!rawRef || identities.length === 0) return null;

  let identityId = "";
  let harnessId = "";
  if (typeof rawRef === "string") {
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("identity:")) identityId = trimmed.slice("identity:".length).trim();
    else if (trimmed.startsWith("harness:")) harnessId = trimmed.slice("harness:".length).trim();
    else identityId = trimmed;
  } else {
    identityId = rawRef.identity?.trim() ?? "";
    harnessId = !identityId ? (rawRef.harness?.trim() ?? "") : "";
  }

  if (identityId) {
    const found = identities.find((item) => !item.default && item.ref?.identity?.trim() === identityId);
    if (!found) return null;
    return { itemId: identityId, name: formatIdentityDisplayName(found.name) || identityId, kind: "identity" };
  }

  if (harnessId) {
    const found = identities.find((item) => Boolean(item.default) && item.ref?.harness?.trim() === harnessId);
    if (!found) return null;
    return { itemId: harnessId, name: formatIdentityDisplayName(found.name) || harnessId, kind: "harness" };
  }

  return null;
}

export function buildNavigateToLocalIdentityPayload(
  itemId: string,
  returnPageId?: ShellBookmarkPageId,
) {
  return {
    pageId: "plugin-hikoo-path-of-ai" as const,
    tab: "identities" as const,
    itemId: itemId.trim(),
    ...(returnPageId ? { returnPageId } : {}),
  };
}

/**
 * Builds a legal `shell.navigate` payload for jumping from an auth-error quota badge to
 * Identities login/accounts without passing invalid `section` fields (#19).
 */
export function buildQuotaAuthLoginNavPayload(
  rawRef: string | { identity?: string | null; harness?: string | null } | null | undefined,
  identities: readonly IdentityCandidate[],
  returnPageId?: ShellBookmarkPageId,
) {
  const target = resolveLocalIdentityTarget(rawRef, identities);
  const fallbackHarness =
    !target && rawRef && typeof rawRef === "object" ? (rawRef.harness?.trim() ?? "") : "";
  const itemId = target?.itemId || fallbackHarness;
  return {
    pageId: "plugin-hikoo-path-of-ai" as const,
    tab: "identities" as const,
    ...(itemId ? { itemId, action: "login" as const } : {}),
    ...(returnPageId ? { returnPageId } : {}),
  };
}

export function navigateToLocalIdentity(
  bridge: UiBridge | null | undefined,
  itemId: string,
  returnPageId?: ShellBookmarkPageId,
  onFallback?: () => void,
): void {
  const cleanId = itemId.trim();
  if (!bridge || !cleanId) return;
  void bridge
    .invoke("shell.navigate", buildNavigateToLocalIdentityPayload(cleanId, returnPageId))
    .catch(() => {
      onFallback?.();
    });
}

export function scrollCardKeyIntoView(root: HTMLElement | null | undefined, key: string | null | undefined): void {
  if (!root || !key) return;
  const cells = root.querySelectorAll<HTMLElement>("[data-card-key]");
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (cell?.getAttribute("data-card-key") === key) {
      if (typeof cell.scrollIntoView === "function") {
        cell.scrollIntoView({ block: "nearest", behavior: "auto" });
      }
      break;
    }
  }
}
