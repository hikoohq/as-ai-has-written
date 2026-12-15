import { secretaryListKey, secretarySelection, selectedSecretaryId as parseSecretaryId } from "./types.js";

export interface ConvergeSecretaryLike {
  readonly id: string;
  readonly isChief?: boolean;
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
