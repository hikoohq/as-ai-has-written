import type {
  SecretaryMessage,
  SecretaryStateResponse,
} from "./types.js";

export const SECRETARY_PAGE_LIMIT = 80;
export const MAX_CACHED_SECRETARIES = 6;
export const MAX_CACHED_MESSAGES = SECRETARY_PAGE_LIMIT;
export const MAX_ANCHOR_BACKFILL_PAGES = 5;
export const MAX_ANCHOR_CACHED_MESSAGES = SECRETARY_PAGE_LIMIT * (MAX_ANCHOR_BACKFILL_PAGES + 1);

export interface SecretaryViewSnapshot {
  state: SecretaryStateResponse;
  hasMore: boolean;
  oldestSeq: number | null;
}

const secretarySnapshotCache = new Map<string, SecretaryViewSnapshot>();
let snapshotCacheBridge: unknown = null;
const rotatingSecretaries = new Set<string>();
let rotatingSnapshot: ReadonlySet<string> = new Set();
const rotatingListeners = new Set<() => void>();

function notifyRotatingListeners(): void {
  for (const listener of rotatingListeners) listener();
}

export function isSecretaryRotating(secretaryId: string): boolean {
  return rotatingSecretaries.has(secretaryId);
}

export function getSecretaryRotatingSnapshot(): ReadonlySet<string> {
  return rotatingSnapshot;
}

export function setSecretaryRotating(secretaryId: string, active: boolean): void {
  const had = rotatingSecretaries.has(secretaryId);
  if (active === had) return;
  if (active) rotatingSecretaries.add(secretaryId);
  else rotatingSecretaries.delete(secretaryId);
  rotatingSnapshot = new Set(rotatingSecretaries);
  notifyRotatingListeners();
}

export function subscribeSecretaryRotating(listener: () => void): () => void {
  rotatingListeners.add(listener);
  return () => {
    rotatingListeners.delete(listener);
  };
}

export function syncSecretarySnapshotBridge(bridge: unknown): void {
  if (!bridge) {
    if (snapshotCacheBridge !== null || secretarySnapshotCache.size > 0) {
      secretarySnapshotCache.clear();
      snapshotCacheBridge = null;
    }
    return;
  }
  if (snapshotCacheBridge !== null && snapshotCacheBridge !== bridge) {
    secretarySnapshotCache.clear();
  }
  snapshotCacheBridge = bridge;
}

export function readSecretarySnapshot(secretaryId: string): SecretaryViewSnapshot | null {
  const hit = secretarySnapshotCache.get(secretaryId);
  if (!hit) return null;
  secretarySnapshotCache.delete(secretaryId);
  secretarySnapshotCache.set(secretaryId, hit);
  return hit;
}

export function writeSecretarySnapshot(
  secretaryId: string,
  input: {
    state: SecretaryStateResponse;
    chatMessages: SecretaryMessage[];
    hasMore: boolean;
    oldestSeq: number | null;
    anchorId?: string;
  },
): SecretaryViewSnapshot {
  const total = input.chatMessages.length;
  let startIdx = Math.max(0, total - MAX_CACHED_MESSAGES);
  if (input.anchorId && total > MAX_CACHED_MESSAGES) {
    const anchorIdx = input.chatMessages.findIndex((m) => m.id === input.anchorId);
    if (anchorIdx >= 0 && anchorIdx < startIdx) {
      const boundedFloor = Math.max(0, total - MAX_ANCHOR_CACHED_MESSAGES);
      startIdx = Math.max(boundedFloor, anchorIdx - 16);
    }
  }
  const truncated = startIdx > 0;
  const trimmedMessages = truncated ? input.chatMessages.slice(startIdx) : input.chatMessages;
  const nextHasMore = truncated ? true : input.hasMore;
  const nextOldestSeq = truncated ? (trimmedMessages[0]?.seq ?? null) : input.oldestSeq;
  const slimState: SecretaryStateResponse = {
    ...input.state,
    soul: "",
    memory: "",
    liveTurn: undefined,
    tuiHistory: undefined,
    chat: trimmedMessages,
    hasMore: nextHasMore,
    oldestSeq: nextOldestSeq,
  };
  const normalized: SecretaryViewSnapshot = {
    state: slimState,
    hasMore: nextHasMore,
    oldestSeq: nextOldestSeq,
  };
  if (secretarySnapshotCache.has(secretaryId)) {
    secretarySnapshotCache.delete(secretaryId);
  }
  secretarySnapshotCache.set(secretaryId, normalized);
  while (secretarySnapshotCache.size > MAX_CACHED_SECRETARIES) {
    const oldestKey = secretarySnapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    secretarySnapshotCache.delete(oldestKey);
  }
  return normalized;
}

export function evictSecretarySnapshot(secretaryId: string): void {
  secretarySnapshotCache.delete(secretaryId);
}

export function appendMessageToSecretarySnapshot(
  secretaryId: string,
  message: SecretaryMessage,
): SecretaryViewSnapshot | null {
  const hit = secretarySnapshotCache.get(secretaryId);
  if (!hit) return null;
  const byId = new Map<string, SecretaryMessage>();
  for (const item of hit.state.chat) {
    if (item.seq === message.seq && item.id !== message.id) continue;
    byId.set(item.id, item);
  }
  byId.set(message.id, message);
  const merged = [...byId.values()].sort((a, b) => a.seq - b.seq);
  const nextOldestSeq =
    hit.oldestSeq !== null
      ? Math.min(hit.oldestSeq, merged[0]?.seq ?? hit.oldestSeq)
      : (merged[0]?.seq ?? null);
  return writeSecretarySnapshot(secretaryId, {
    state: hit.state,
    chatMessages: merged,
    hasMore: hit.hasMore,
    oldestSeq: nextOldestSeq,
  });
}

export function shouldSurfaceSecretarySyncError(opts: {
  silent: boolean;
  hasFreshState: boolean;
  catalogLastCompletedSeq?: number;
  lastDisplayedSeq?: number;
}): boolean {
  if (!opts.silent) return true;
  if (!opts.hasFreshState) return true;
  if (
    typeof opts.catalogLastCompletedSeq === "number" &&
    opts.catalogLastCompletedSeq > (opts.lastDisplayedSeq ?? 0)
  ) {
    return true;
  }
  return false;
}

export function pruneSecretarySnapshots(validIds: ReadonlySet<string>): void {
  for (const key of Array.from(secretarySnapshotCache.keys())) {
    if (!validIds.has(key)) secretarySnapshotCache.delete(key);
  }
}

export function clearSecretarySnapshots(): void {
  secretarySnapshotCache.clear();
  snapshotCacheBridge = null;
  if (rotatingSecretaries.size > 0) {
    rotatingSecretaries.clear();
    notifyRotatingListeners();
  }
}

function sameMessage(a: SecretaryMessage, b: SecretaryMessage): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.seq !== b.seq ||
    a.ts !== b.ts ||
    a.role !== b.role ||
    a.text !== b.text ||
    a.kind !== b.kind
  ) {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export function reconcileChatMessages(
  prev: SecretaryMessage[],
  incoming: SecretaryMessage[],
): SecretaryMessage[] {
  if (prev === incoming) return prev;
  if (prev.length === 0) return incoming.length === 0 ? prev : incoming;
  if (incoming.length === 0) return incoming;

  const prevById = new Map<string, SecretaryMessage>();
  for (const msg of prev) prevById.set(msg.id, msg);

  let identical = prev.length === incoming.length;
  const next = new Array<SecretaryMessage>(incoming.length);
  for (let i = 0; i < incoming.length; i++) {
    const item = incoming[i];
    const hit = prevById.get(item.id);
    if (hit && sameMessage(hit, item)) {
      next[i] = hit;
      if (identical && prev[i] !== hit) identical = false;
    } else {
      next[i] = item;
      identical = false;
    }
  }
  return identical ? prev : next;
}

export function mergeIncomingSecretaryChat(params: {
  prevMessages: SecretaryMessage[];
  prevHasMore: boolean;
  prevOldestSeq: number | null;
  incomingMessages: SecretaryMessage[];
  incomingHasMore: boolean;
  incomingOldestSeq: number | null;
  preserveLoadedOlder: boolean;
}): { messages: SecretaryMessage[]; hasMore: boolean; oldestSeq: number | null } {
  const {
    prevMessages,
    prevHasMore,
    prevOldestSeq,
    incomingMessages,
    incomingHasMore,
    incomingOldestSeq,
    preserveLoadedOlder,
  } = params;

  if (
    preserveLoadedOlder &&
    prevMessages.length > 0 &&
    incomingMessages.length > 0 &&
    prevOldestSeq !== null &&
    prevOldestSeq < incomingMessages[0].seq
  ) {
    const firstIncomingSeq = incomingMessages[0].seq;
    const prevLastSeq = prevMessages[prevMessages.length - 1].seq;
    // Keep older prefix only when pages are contiguous/overlapping and overlap seq->id matches.
    if (firstIncomingSeq <= prevLastSeq + 1) {
      let splitIdx = prevMessages.length;
      const overlapIdBySeq = new Map<number, string>();
      for (let i = 0; i < prevMessages.length; i++) {
        if (prevMessages[i].seq >= firstIncomingSeq) {
          if (splitIdx === prevMessages.length) splitIdx = i;
          overlapIdBySeq.set(prevMessages[i].seq, prevMessages[i].id);
        }
      }
      let sameHistory = true;
      for (const item of incomingMessages) {
        const prevId = overlapIdBySeq.get(item.seq);
        if (prevId !== undefined && prevId !== item.id) {
          sameHistory = false;
          break;
        }
      }
      if (sameHistory) {
        const reconciledTail = reconcileChatMessages(prevMessages, incomingMessages);
        if (
          splitIdx + reconciledTail.length === prevMessages.length &&
          reconciledTail.every((msg, idx) => msg === prevMessages[splitIdx + idx])
        ) {
          return { messages: prevMessages, hasMore: prevHasMore, oldestSeq: prevOldestSeq };
        }
        return {
          messages: [...prevMessages.slice(0, splitIdx), ...reconciledTail],
          hasMore: prevHasMore,
          oldestSeq: prevOldestSeq,
        };
      }
    }
  }

  return {
    messages: reconcileChatMessages(prevMessages, incomingMessages),
    hasMore: incomingHasMore,
    oldestSeq: incomingOldestSeq,
  };
}
