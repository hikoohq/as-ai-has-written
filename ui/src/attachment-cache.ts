import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  formatVortexError,
  useUiBridge,
  type ChatAttachmentItem,
  type ChatAttachmentSourceState,
} from "@hikoo-core/ai-weaver-ui/react";

export type AttachmentScope =
  | { readonly scope: "group"; readonly workspaceId: string }
  | { readonly scope: "secretary"; readonly secretaryId: string }
  | { readonly scope: "relay"; readonly workspaceId: string; readonly threadId: string };

interface ReadAttachmentResponse {
  id: string;
  mimeType: string;
  bytes: number;
  dataBase64: string;
}

type CacheEntry =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly url: string }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly message?: string };

const MAX_OBJECT_URLS = 64;
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<void>>();
const pinnedCounts = new Map<string, number>();
const scopeRefs = new Map<string, number>();
const scopeEpochs = new Map<string, number>();
const listeners = new Set<() => void>();
let cacheVersion = 0;

function emitChange() {
  cacheVersion += 1;
  for (const fn of [...listeners]) fn();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersion(): number {
  return cacheVersion;
}

function revokeUrlSafe(url: string): void {
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors on detached environments.
  }
}

export function attachmentScopeKey(scope: AttachmentScope): string {
  if (scope.scope === "group") return `group:${scope.workspaceId}`;
  if (scope.scope === "secretary") return `secretary:${scope.secretaryId}`;
  return `relay:${scope.workspaceId}:${scope.threadId}`;
}

function cacheKey(scope: AttachmentScope, id: string): string {
  return `${attachmentScopeKey(scope)}:${id}`;
}

function countReadyEntries(): number {
  let count = 0;
  for (const entry of cache.values()) {
    if (entry.status === "ready") count += 1;
  }
  return count;
}

/** Evicts oldest unpinned ready ObjectURLs above MAX_OBJECT_URLS (never evicts visible/pinned tiles). */
function evictOverflow() {
  let readyCount = countReadyEntries();
  if (readyCount <= MAX_OBJECT_URLS) return;
  for (const [key, entry] of cache.entries()) {
    if (readyCount <= MAX_OBJECT_URLS) break;
    if (entry.status !== "ready") continue;
    if ((pinnedCounts.get(key) ?? 0) > 0) continue;
    cache.delete(key);
    revokeUrlSafe(entry.url);
    readyCount -= 1;
  }
}

/** Revokes and clears every cached entry belonging to a scope once its last subscriber unmounts. */
function releaseScopeCache(scopeKey: string): void {
  const prefix = `${scopeKey}:`;
  scopeEpochs.set(scopeKey, (scopeEpochs.get(scopeKey) ?? 0) + 1);
  let changed = false;
  for (const [key, entry] of cache.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (entry.status === "ready") revokeUrlSafe(entry.url);
    cache.delete(key);
    changed = true;
  }
  for (const key of [...inFlight.keys()]) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
  for (const key of [...pinnedCounts.keys()]) {
    if (key.startsWith(prefix)) pinnedCounts.delete(key);
  }
  if (changed && listeners.size > 0) emitChange();
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; details?: { code?: unknown }; message?: unknown };
  if (rec.code === "NOT_FOUND" || rec.details?.code === "NOT_FOUND") return true;
  if (typeof rec.message === "string" && /\bNOT_FOUND\b|\bENOENT\b/i.test(rec.message)) return true;
  return false;
}

/**
 * Seeds the LRU cache immediately after upload so freshly sent messages display
 * without waiting for an `attachments.read` roundtrip (only when the scope is active).
 */
export function primeAttachmentBlob(scope: AttachmentScope, id: string, blob: Blob): void {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  const scopeKey = attachmentScopeKey(scope);
  if ((scopeRefs.get(scopeKey) ?? 0) <= 0) return;
  const key = cacheKey(scope, id);
  const existing = cache.get(key);
  if (existing?.status === "ready") {
    cache.delete(key);
    cache.set(key, existing);
    return;
  }
  const url = URL.createObjectURL(blob);
  cache.set(key, { status: "ready", url });
  evictOverflow();
  emitChange();
}

/** Revokes every cached ObjectURL (useful for cleanup / tests). */
export function clearAttachmentCache(): void {
  for (const key of scopeEpochs.keys()) {
    scopeEpochs.set(key, (scopeEpochs.get(key) ?? 0) + 1);
  }
  for (const entry of cache.values()) {
    if (entry.status === "ready") revokeUrlSafe(entry.url);
  }
  cache.clear();
  inFlight.clear();
  pinnedCounts.clear();
  emitChange();
}

function buildRpcScope(scope: AttachmentScope): Record<string, string> {
  if (scope.scope === "group") return { scope: "group", workspaceId: scope.workspaceId };
  if (scope.scope === "secretary") return { scope: "secretary", secretaryId: scope.secretaryId };
  return { scope: "relay", workspaceId: scope.workspaceId, threadId: scope.threadId };
}

/**
 * Returns a pure read-only `resolveSrc`, effect-driven `ensureLoaded`, `pinAttachment`, and `retry`
 * backed by the module-level LRU ObjectURL cache (max 64 cold entries; scope URLs auto-revoked on unmount).
 */
export function useAttachmentSourceResolver(scope: AttachmentScope): {
  resolveSrc: (attachment: ChatAttachmentItem) => ChatAttachmentSourceState;
  ensureLoaded: (attachment: ChatAttachmentItem) => void;
  pinAttachment: (attachment: ChatAttachmentItem) => () => void;
  retry: (attachment: ChatAttachmentItem) => void;
} {
  const bridge = useUiBridge();
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const scopeKey = attachmentScopeKey(scope);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  useEffect(() => {
    scopeRefs.set(scopeKey, (scopeRefs.get(scopeKey) ?? 0) + 1);
    return () => {
      const next = (scopeRefs.get(scopeKey) ?? 1) - 1;
      if (next <= 0) {
        scopeRefs.delete(scopeKey);
        releaseScopeCache(scopeKey);
      } else {
        scopeRefs.set(scopeKey, next);
      }
    };
  }, [scopeKey]);

  const loadAttachment = useCallback((att: ChatAttachmentItem, force = false) => {
    const activeBridge = bridgeRef.current;
    const activeScope = scopeRef.current;
    if (!activeBridge) return;
    const reqScopeKey = attachmentScopeKey(activeScope);
    if ((scopeRefs.get(reqScopeKey) ?? 0) <= 0) return;
    const reqEpoch = scopeEpochs.get(reqScopeKey) ?? 0;
    const key = cacheKey(activeScope, att.id);
    if (!force && (cache.has(key) || inFlight.has(key))) return;

    cache.set(key, { status: "loading" });
    if (force) emitChange();

    const isScopeAlive = () =>
      (scopeRefs.get(reqScopeKey) ?? 0) > 0 && (scopeEpochs.get(reqScopeKey) ?? 0) === reqEpoch;

    const task = activeBridge
      .invoke<ReadAttachmentResponse>("attachments.read", {
        ...buildRpcScope(activeScope),
        id: att.id,
      })
      .then((res) => {
        if (!isScopeAlive()) return;
        if (!res?.dataBase64) {
          cache.set(key, { status: "error", message: "Empty attachment payload" });
          return;
        }
        const blob = base64ToBlob(res.dataBase64, res.mimeType || att.mimeType);
        const url = URL.createObjectURL(blob);
        const prev = cache.get(key);
        if (prev?.status === "ready" && prev.url !== url) {
          revokeUrlSafe(prev.url);
        }
        cache.delete(key);
        cache.set(key, { status: "ready", url });
        evictOverflow();
      })
      .catch((err) => {
        if (!isScopeAlive()) return;
        if (isNotFoundError(err)) {
          cache.set(key, { status: "missing" });
        } else {
          cache.set(key, { status: "error", message: formatVortexError(err) });
        }
      })
      .finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key);
        if (isScopeAlive()) emitChange();
      });

    inFlight.set(key, task);
  }, []);

  const ensureLoaded = useCallback(
    (att: ChatAttachmentItem) => {
      loadAttachment(att, false);
    },
    [loadAttachment],
  );

  const pinAttachment = useCallback((att: ChatAttachmentItem): (() => void) => {
    const key = cacheKey(scopeRef.current, att.id);
    pinnedCounts.set(key, (pinnedCounts.get(key) ?? 0) + 1);
    return () => {
      const next = (pinnedCounts.get(key) ?? 1) - 1;
      if (next <= 0) {
        pinnedCounts.delete(key);
        evictOverflow();
      } else {
        pinnedCounts.set(key, next);
      }
    };
  }, []);

  const resolveSrc = useCallback(
    (att: ChatAttachmentItem): ChatAttachmentSourceState => {
      const key = cacheKey(scopeRef.current, att.id);
      const entry = cache.get(key);
      if (entry) {
        if (entry.status === "ready") {
          cache.delete(key);
          cache.set(key, entry);
          return { status: "ready", src: entry.url };
        }
        return entry;
      }
      return { status: "loading" };
    },
    [],
  );

  const retry = useCallback(
    (att: ChatAttachmentItem) => {
      const key = cacheKey(scopeRef.current, att.id);
      const existing = cache.get(key);
      if (existing?.status === "ready") revokeUrlSafe(existing.url);
      cache.delete(key);
      loadAttachment(att, true);
    },
    [loadAttachment],
  );

  return { resolveSrc, ensureLoaded, pinAttachment, retry };
}
