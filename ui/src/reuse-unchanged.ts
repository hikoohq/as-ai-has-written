import { deepEqualSlice } from "@hikoo-core/ai-weaver-ui/react";
import type { CatalogResponse } from "./types.js";

/**
 * Keeps the previous object for every item whose content did not change, and the previous array when
 * nothing changed at all, so re-reading a list does not re-render rows that look the same.
 */
export function reuseUnchanged<T extends object>(
  prev: readonly T[],
  next: T[],
  keyOf: (item: T) => string | number,
): T[] {
  if (prev === next || prev.length === 0) return next;
  const prevByKey = new Map(prev.map((item) => [keyOf(item), item]));
  let identical = prev.length === next.length;
  const merged = next.map((item, index) => {
    const before = prevByKey.get(keyOf(item));
    const kept = before && deepEqualSlice(before, item) ? before : item;
    if (kept !== prev[index]) identical = false;
    return kept;
  });
  return identical ? (prev as T[]) : merged;
}

/**
 * The whole catalog is re-read after almost every event. Keeping the parts that did not change lets
 * the page skip them, and returning `prev` when nothing changed skips the redraw altogether.
 */
export function reuseUnchangedCatalog(prev: CatalogResponse, next: CatalogResponse): CatalogResponse {
  const merged: CatalogResponse = {
    ...next,
    groups: reuseUnchanged(prev.groups, next.groups, (group) => group.workspaceId),
    secretaries: reuseUnchanged(prev.secretaries ?? [], next.secretaries ?? [], (sec) => sec.id),
    relayThreads: reuseUnchanged(prev.relayThreads ?? [], next.relayThreads ?? [], (thread) => `${thread.workspaceId}:${thread.id}`),
    cliGroups: reuseUnchanged(prev.cliGroups ?? [], next.cliGroups ?? [], (group) => group.id),
  };
  const keys = new Set([...Object.keys(prev), ...Object.keys(merged)] as (keyof CatalogResponse)[]);
  let identical = true;
  for (const key of keys) {
    if (merged[key] === prev[key]) continue;
    if (deepEqualSlice(prev[key], merged[key])) Object.assign(merged, { [key]: prev[key] });
    else identical = false;
  }
  return identical ? prev : merged;
}

/**
 * Compares plain data by content and treats any two functions as equal. Only for props whose handlers
 * are looked up again when they run; otherwise a skipped render would keep an outdated closure.
 */
export function sameExceptHandlers(a: unknown, b: unknown): boolean {
  if (Object.is(a, b) || (typeof a === "function" && typeof b === "function")) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => key in b && sameExceptHandlers(a[key as keyof typeof a], b[key as keyof typeof b]));
}
