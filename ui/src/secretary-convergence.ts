import {
  cliGroupSelection,
  parseRelaySelection,
  relaySelection,
  secretaryListKey,
  secretarySelection,
  selectedCliGroupId,
  selectedSecretaryId as parseSecretaryId,
} from "./types.js";

export interface ConvergeSecretaryLike {
  readonly id: string;
  readonly isChief?: boolean;
}

export interface PendingExplicitChatFocus {
  readonly selectionId: string;
  readonly requestedAtEpoch: number;
}

export function selectionExistsInCatalog(
  selectionId: string | null,
  catalog: {
    readonly groups: readonly { readonly workspaceId: string }[];
    readonly secretaries: readonly { readonly id: string }[];
    readonly relays: readonly { readonly workspaceId: string; readonly id: string }[];
    readonly cliGroups: readonly { readonly id: string }[];
  },
): boolean {
  if (!selectionId) return false;
  const cliId = selectedCliGroupId(selectionId);
  if (cliId) return catalog.cliGroups.some((c) => c.id === cliId);
  const relay = parseRelaySelection(selectionId);
  if (relay) return catalog.relays.some((t) => t.workspaceId === relay.workspaceId && t.id === relay.threadId);
  const secId = parseSecretaryId(selectionId);
  if (secId) return catalog.secretaries.some((s) => s.id === secId);
  return catalog.groups.some((g) => g.workspaceId === selectionId);
}

/**
 * Reconciles the active chat selection against an arriving `groups.list` snapshot while preventing
 * an older in-flight response (`responseEpoch <= pendingFocus.requestedAtEpoch`) from overwriting
 * a newer explicit notification/focus target before the post-focus refresh lands (BULL-4).
 */
export function reconcileCatalogChatSelection(params: {
  readonly prevSelectedId: string | null;
  readonly responseEpoch: number;
  readonly pendingFocus: PendingExplicitChatFocus | null;
  readonly groups: readonly { readonly workspaceId: string }[];
  readonly secretaries: readonly ConvergeSecretaryLike[];
  readonly relays: readonly { readonly workspaceId: string; readonly id: string }[];
  readonly cliGroups: readonly { readonly id: string }[];
  readonly archivedKeys: ReadonlySet<string>;
  readonly selectFirst: boolean;
  readonly firstActiveGroupId?: string;
  readonly firstActiveRelay?: { readonly workspaceId: string; readonly id: string };
  readonly firstActiveCliId?: string;
  readonly pickFallback: () => string | null;
}): { readonly nextSelectedId: string | null; readonly nextPendingFocus: PendingExplicitChatFocus | null } {
  const {
    prevSelectedId,
    responseEpoch,
    pendingFocus,
    groups,
    secretaries,
    relays,
    cliGroups,
    archivedKeys,
    selectFirst,
    firstActiveGroupId,
    firstActiveRelay,
    firstActiveCliId,
    pickFallback,
  } = params;
  const catalog = { groups, secretaries, relays, cliGroups };

  if (pendingFocus) {
    // If the user switched manually to another item, honor the user's current selection and drop the superseded focus intent.
    if (prevSelectedId && prevSelectedId !== pendingFocus.selectionId) {
      return reconcileCatalogChatSelection({
        ...params,
        pendingFocus: null,
      });
    }
    if (selectionExistsInCatalog(pendingFocus.selectionId, catalog)) {
      return { nextSelectedId: pendingFocus.selectionId, nextPendingFocus: null };
    }
    if (responseEpoch <= pendingFocus.requestedAtEpoch) {
      return { nextSelectedId: pendingFocus.selectionId, nextPendingFocus: pendingFocus };
    }
    // Fresh post-focus catalog confirmed target does not exist -> clear intent and fall back cleanly.
    return reconcileCatalogChatSelection({
      ...params,
      prevSelectedId: pendingFocus.selectionId,
      pendingFocus: null,
    });
  }

  const prevCliId = selectedCliGroupId(prevSelectedId);
  if (prevCliId) {
    if (cliGroups.some((c) => c.id === prevCliId)) return { nextSelectedId: prevSelectedId, nextPendingFocus: null };
    if (firstActiveCliId) return { nextSelectedId: cliGroupSelection(firstActiveCliId), nextPendingFocus: null };
    return { nextSelectedId: pickFallback(), nextPendingFocus: null };
  }
  const prevRelay = parseRelaySelection(prevSelectedId);
  if (prevRelay) {
    if (relays.some((t) => t.workspaceId === prevRelay.workspaceId && t.id === prevRelay.threadId)) {
      return { nextSelectedId: prevSelectedId, nextPendingFocus: null };
    }
    if (firstActiveRelay) {
      return { nextSelectedId: relaySelection(firstActiveRelay.workspaceId, firstActiveRelay.id), nextPendingFocus: null };
    }
    return { nextSelectedId: pickFallback(), nextPendingFocus: null };
  }
  const prevSecId = parseSecretaryId(prevSelectedId);
  if (prevSecId) {
    return {
      nextSelectedId: reconcileChatSecretarySelection(prevSelectedId, secretaries, archivedKeys, pickFallback),
      nextPendingFocus: null,
    };
  }
  if (prevSelectedId && groups.some((g) => g.workspaceId === prevSelectedId)) {
    return { nextSelectedId: prevSelectedId, nextPendingFocus: null };
  }
  if (selectFirst && firstActiveGroupId) {
    return { nextSelectedId: firstActiveGroupId, nextPendingFocus: null };
  }
  return { nextSelectedId: pickFallback(), nextPendingFocus: null };
}

export function pickFallbackSecretaryId<T extends ConvergeSecretaryLike>(
  secretaries: readonly T[],
  archivedKeys?: ReadonlySet<string>,
): string | null {
  if (secretaries.length === 0) return null;
  if (archivedKeys) {
    const activeChief = secretaries.find((s) => s.isChief && !archivedKeys.has(secretaryListKey(s.id)));
    if (activeChief) return activeChief.id;
    const firstActive = secretaries.find((s) => !archivedKeys.has(secretaryListKey(s.id)));
    if (firstActive) return firstActive.id;
  }
  return secretaries.find((s) => s.isChief)?.id ?? secretaries[0]?.id ?? null;
}

export function reconcileSecretaryPageSelection<T extends ConvergeSecretaryLike>(
  currentId: string | null,
  secretaries: readonly T[],
): string | null {
  if (currentId && secretaries.some((s) => s.id === currentId)) return currentId;
  return secretaries.find((s) => s.isChief)?.id ?? secretaries[0]?.id ?? null;
}

export function reconcileChatSecretarySelection<T extends ConvergeSecretaryLike>(
  prevSelectedId: string | null,
  secretaries: readonly T[],
  archivedKeys: ReadonlySet<string>,
  pickFallback: () => string | null,
): string | null {
  const prevSecId = parseSecretaryId(prevSelectedId);
  if (!prevSecId) return prevSelectedId;
  if (secretaries.some((s) => s.id === prevSecId)) return prevSelectedId;
  const activeChief = secretaries.find((s) => s.isChief && !archivedKeys.has(secretaryListKey(s.id)));
  if (activeChief) return secretarySelection(activeChief.id);
  const firstActive = secretaries.find((s) => !archivedKeys.has(secretaryListKey(s.id)));
  if (firstActive) return secretarySelection(firstActive.id);
  return pickFallback();
}

export function resolveRemovedSecretaryIds(
  previousIds: Iterable<string>,
  currentSecretaries: readonly { readonly id: string }[],
): string[] {
  const active = new Set(currentSecretaries.map((s) => s.id));
  const removed: string[] = [];
  for (const id of previousIds) {
    if (!active.has(id)) removed.push(id);
  }
  return removed;
}
