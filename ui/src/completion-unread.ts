export const COMPLETION_READ_CURSORS_STORAGE_KEY = "written.completion-read-cursors";
export const COMPLETION_READ_CURSORS_MAX = 200;

const SECRETARY_SELECTION_PREFIX = "__secretary__:";
const RELAY_SELECTION_PREFIX = "__relay__:";
const CLI_SELECTION_PREFIX = "__cli__:";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface CompletionCursorFields {
  lastCompletedSeq?: number;
  lastCompletedAt?: string;
}

export interface CompletionSecretaryEntry extends CompletionCursorFields {
  id: string;
}

export interface CompletionRelayEntry extends CompletionCursorFields {
  workspaceId: string;
  id: string;
}

export interface CompletionCatalogIssue {
  workspaceId?: string;
  file?: string;
  message?: string;
}

export interface CompletionCatalogSlice {
  secretaries?: readonly CompletionSecretaryEntry[];
  relayThreads?: readonly CompletionRelayEntry[];
  /** Optional catalog issues used to avoid pruning relays/groups from temporarily unavailable workspaces. */
  issues?: readonly CompletionCatalogIssue[];
  /** Project groups tracked via direct-reply `lastCompletedSeq` alongside secretaries and relays. */
  groups?: readonly { workspaceId: string; lastCompletedSeq?: number; lastCompletedAt?: string }[];
}

export interface ActiveViewContext {
  viewVisible: boolean;
  activeSection: string;
  selectedId: string | null;
  documentHidden: boolean;
  /** False when the chat detail pane is hidden (e.g. narrow/mobile list-only view). Defaults to true. */
  detailVisible?: boolean;
}

export interface CompletionUnreadSnapshot {
  readonly initialized: boolean;
  readonly readCursors: Readonly<Record<string, number>>;
  readonly latestSeqs: Readonly<Record<string, number>>;
  readonly unreadKeys: ReadonlySet<string>;
  readonly totalUnreadCount: number;
}

export interface CreateCompletionUnreadTrackerOptions {
  storage?: StorageLike | null;
  initialContext?: Partial<ActiveViewContext>;
  onChange?: (snapshot: CompletionUnreadSnapshot) => void;
}

export interface CompletionUnreadTracker {
  getSnapshot(): CompletionUnreadSnapshot;
  syncCatalog(
    catalog: CompletionCatalogSlice,
    opts: { loaded: boolean },
  ): CompletionUnreadSnapshot;
  setViewContext(patch: Partial<ActiveViewContext>): CompletionUnreadSnapshot;
  selectSession(
    selectionId: string | null,
    contextOverride?: Partial<Omit<ActiveViewContext, "selectedId">>,
  ): CompletionUnreadSnapshot;
  forgetSession(sessionKey: string): CompletionUnreadSnapshot;
}

export function secretaryCompletionKey(secretaryId: string): string {
  return `secretary:${secretaryId}`;
}

export function relayCompletionKey(workspaceId: string, threadId: string): string {
  return `relay:${workspaceId}:${threadId}`;
}

export function groupCompletionKey(workspaceId: string): string {
  return `group:${workspaceId}`;
}

export function isManagedCompletionKey(key: string): boolean {
  if (key.startsWith("secretary:")) {
    return key.length > "secretary:".length;
  }
  if (key.startsWith("group:")) {
    return key.length > "group:".length;
  }
  if (key.startsWith("relay:")) {
    const rest = key.slice("relay:".length);
    const sep = rest.indexOf(":");
    return sep > 0 && sep < rest.length - 1;
  }
  return false;
}

function groupWorkspaceIdFromKey(key: string): string | null {
  if (!key.startsWith("group:")) return null;
  const wsId = key.slice("group:".length);
  return wsId ? wsId : null;
}

function relayWorkspaceIdFromKey(key: string): string | null {
  if (!key.startsWith("relay:")) return null;
  const rest = key.slice("relay:".length);
  const sep = rest.indexOf(":");
  return sep > 0 && sep < rest.length - 1 ? rest.slice(0, sep) : null;
}

export function selectionIdToCompletionKey(selectionId: string | null | undefined): string | null {
  if (!selectionId) return null;
  if (selectionId.startsWith(CLI_SELECTION_PREFIX) || selectionId.startsWith("cli:")) {
    return null;
  }
  if (selectionId.startsWith(SECRETARY_SELECTION_PREFIX)) {
    const id = selectionId.slice(SECRETARY_SELECTION_PREFIX.length);
    return id ? secretaryCompletionKey(id) : null;
  }
  if (selectionId.startsWith(RELAY_SELECTION_PREFIX)) {
    const rest = selectionId.slice(RELAY_SELECTION_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep >= rest.length - 1) return null;
    return relayCompletionKey(rest.slice(0, sep), rest.slice(sep + 1));
  }
  if (isManagedCompletionKey(selectionId)) return selectionId;
  return groupCompletionKey(selectionId);
}

export function isActivelyViewingSession(key: string, ctx: ActiveViewContext): boolean {
  if (!isManagedCompletionKey(key)) return false;
  if (
    !ctx.viewVisible ||
    ctx.activeSection !== "chat" ||
    ctx.detailVisible === false ||
    ctx.documentHidden
  ) {
    return false;
  }
  return selectionIdToCompletionKey(ctx.selectedId) === key;
}

function normalizeSeq(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function pruneCompletionReadCursors(
  cursors: Readonly<Record<string, number>>,
  activeKeys: ReadonlySet<string> | null,
  maxEntries = COMPLETION_READ_CURSORS_MAX,
): Record<string, number> {
  const limit = Math.max(0, Math.floor(maxEntries));
  const entries: Array<[string, number]> = [];
  for (const [key, raw] of Object.entries(cursors)) {
    if (!isManagedCompletionKey(key)) continue;
    if (activeKeys !== null && !activeKeys.has(key)) continue;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) continue;
    entries.push([key, raw]);
  }
  const kept = entries.length > limit ? entries.slice(entries.length - limit) : entries;
  const out: Record<string, number> = {};
  for (const [key, seq] of kept) {
    out[key] = seq;
  }
  return out;
}

export function readCompletionReadCursors(storage?: StorageLike | null): Record<string, number> {
  const store = resolveStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(COMPLETION_READ_CURSORS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return pruneCompletionReadCursors(parsed as Record<string, number>, null, COMPLETION_READ_CURSORS_MAX);
  } catch {
    return {};
  }
}

export function writeCompletionReadCursors(
  cursors: Readonly<Record<string, number>>,
  activeKeys: ReadonlySet<string> | null,
  storage?: StorageLike | null,
): Record<string, number> {
  const pruned = pruneCompletionReadCursors(cursors, activeKeys, COMPLETION_READ_CURSORS_MAX);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(COMPLETION_READ_CURSORS_STORAGE_KEY, JSON.stringify(pruned));
    } catch {
      // Ignore quota / security errors; keep in-memory state working cleanly.
    }
  }
  return pruned;
}

export function extractCatalogCompletionSeqs(catalog: CompletionCatalogSlice): Record<string, number> {
  const seqs: Record<string, number> = {};
  for (const sec of catalog.secretaries ?? []) {
    if (!sec?.id) continue;
    seqs[secretaryCompletionKey(sec.id)] = normalizeSeq(sec.lastCompletedSeq);
  }
  for (const thread of catalog.relayThreads ?? []) {
    if (!thread?.workspaceId || !thread?.id) continue;
    seqs[relayCompletionKey(thread.workspaceId, thread.id)] = normalizeSeq(thread.lastCompletedSeq);
  }
  for (const group of catalog.groups ?? []) {
    if (!group?.workspaceId) continue;
    seqs[groupCompletionKey(group.workspaceId)] = normalizeSeq(group.lastCompletedSeq);
  }
  return seqs;
}

export function computeUnreadKeys(
  latestSeqs: Readonly<Record<string, number>>,
  readCursors: Readonly<Record<string, number>>,
): Set<string> {
  const unread = new Set<string>();
  for (const [key, latest] of Object.entries(latestSeqs)) {
    if (!isManagedCompletionKey(key)) continue;
    const cursor = readCursors[key] ?? 0;
    if (latest > cursor) unread.add(key);
  }
  return unread;
}

export function totalUnreadCount(
  latestSeqs: Readonly<Record<string, number>>,
  readCursors: Readonly<Record<string, number>>,
): number {
  return computeUnreadKeys(latestSeqs, readCursors).size;
}

function recordsEqual(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

export function createCompletionUnreadTracker(
  options: CreateCompletionUnreadTrackerOptions = {},
): CompletionUnreadTracker {
  const storage = options.storage;
  const onChange = options.onChange;

  let initialized = false;
  // In-memory baseline covers the entire live catalog without 200-item eviction;
  // localStorage persistence separately enforces COMPLETION_READ_CURSORS_MAX (200).
  let readCursors: Record<string, number> = readCompletionReadCursors(storage);
  let lastPersistedCursors: Record<string, number> = { ...readCursors };
  let latestSeqs: Record<string, number> = {};
  let ctx: ActiveViewContext = {
    viewVisible: options.initialContext?.viewVisible ?? true,
    activeSection: options.initialContext?.activeSection ?? "chat",
    selectedId: options.initialContext?.selectedId ?? null,
    documentHidden: options.initialContext?.documentHidden ?? false,
    detailVisible: options.initialContext?.detailVisible ?? true,
  };

  const buildSnapshot = (): CompletionUnreadSnapshot => {
    const unreadKeys = initialized ? computeUnreadKeys(latestSeqs, readCursors) : new Set<string>();
    return {
      initialized,
      readCursors: { ...readCursors },
      latestSeqs: { ...latestSeqs },
      unreadKeys,
      totalUnreadCount: unreadKeys.size,
    };
  };

  let snapshot: CompletionUnreadSnapshot = buildSnapshot();

  const emitIfChanged = (): CompletionUnreadSnapshot => {
    const next = buildSnapshot();
    if (
      next.initialized !== snapshot.initialized ||
      !setsEqual(next.unreadKeys, snapshot.unreadKeys) ||
      !recordsEqual(next.readCursors, snapshot.readCursors) ||
      !recordsEqual(next.latestSeqs, snapshot.latestSeqs)
    ) {
      snapshot = next;
      onChange?.(snapshot);
    }
    return snapshot;
  };

  const hasUnreadKey = (key: string): boolean => {
    if (!initialized || !isManagedCompletionKey(key)) return false;
    return (latestSeqs[key] ?? 0) > (readCursors[key] ?? 0);
  };

  const persistCursors = (nextInMemory: Record<string, number>, forceWrite = false): void => {
    readCursors = { ...nextInMemory };
    const persistedCandidate = pruneCompletionReadCursors(readCursors, null, COMPLETION_READ_CURSORS_MAX);
    if (forceWrite || !recordsEqual(lastPersistedCursors, persistedCandidate)) {
      lastPersistedCursors = writeCompletionReadCursors(readCursors, null, storage);
    }
  };

  const markKeyRead = (key: string): boolean => {
    if (!initialized || !isManagedCompletionKey(key)) return false;
    const latest = latestSeqs[key] ?? 0;
    const prev = readCursors[key] ?? 0;
    if (latest <= prev) return false;
    const nextCursors = { ...readCursors };
    delete nextCursors[key];
    nextCursors[key] = latest;
    persistCursors(nextCursors, true);
    return true;
  };

  const syncCatalog = (
    catalog: CompletionCatalogSlice,
    opts: { loaded: boolean },
  ): CompletionUnreadSnapshot => {
    if (!opts.loaded) return snapshot;
    const nextLatest = extractCatalogCompletionSeqs(catalog);
    const nextActiveKeys = new Set(Object.keys(nextLatest));

    const hasSecretaries = (catalog.secretaries?.length ?? 0) > 0;
    const hasRelays = (catalog.relayThreads?.length ?? 0) > 0;
    const hasGroups = (catalog.groups?.length ?? 0) > 0;
    const unavailableWorkspaces = new Set<string>();
    for (const issue of catalog.issues ?? []) {
      if (issue?.workspaceId) unavailableWorkspaces.add(issue.workspaceId);
    }

    const activeKey = selectionIdToCompletionKey(ctx.selectedId);
    const activeNow = activeKey !== null && isActivelyViewingSession(activeKey, ctx);
    const nextCursors: Record<string, number> = { ...readCursors };

    if (!initialized) {
      initialized = true;
      for (const [key, latestSeq] of Object.entries(nextLatest)) {
        if (!(key in nextCursors) || (activeNow && key === activeKey) || latestSeq < nextCursors[key]) {
          // First-load baseline starts read; currently displayed session also stays read immediately.
          nextCursors[key] = latestSeq;
        }
      }
    } else {
      for (const [key, latestSeq] of Object.entries(nextLatest)) {
        if (activeNow && key === activeKey) {
          // Never show an unread dot on the dialog currently displayed to the user.
          nextCursors[key] = latestSeq;
        } else if (!(key in nextCursors)) {
          nextCursors[key] = 0;
        } else if (latestSeq < nextCursors[key]) {
          nextCursors[key] = latestSeq;
        }
      }
    }

    // Prune deleted keys ONLY when their section is non-empty and their workspace is healthy;
    // never prune on empty catalog responses or temporarily unreachable workspaces.
    const shouldPreserveMissingKey = (key: string): boolean => {
      if (!hasSecretaries && !hasRelays && !hasGroups) return true;
      if (key.startsWith("secretary:")) return !hasSecretaries;
      if (key.startsWith("group:")) {
        if (!hasGroups) return true;
        const wsId = groupWorkspaceIdFromKey(key);
        return Boolean(wsId && unavailableWorkspaces.has(wsId));
      }
      if (key.startsWith("relay:")) {
        if (!hasRelays) return true;
        const wsId = relayWorkspaceIdFromKey(key);
        return Boolean(wsId && unavailableWorkspaces.has(wsId));
      }
      return false;
    };

    const prunedInMemory: Record<string, number> = {};
    for (const [key, seq] of Object.entries(nextCursors)) {
      if (!isManagedCompletionKey(key)) continue;
      if (nextActiveKeys.has(key) || shouldPreserveMissingKey(key)) {
        prunedInMemory[key] = seq;
      }
    }

    latestSeqs = nextLatest;
    persistCursors(prunedInMemory, false);
    return emitIfChanged();
  };

  const clearCurrentIfViewing = (): void => {
    const key = selectionIdToCompletionKey(ctx.selectedId);
    if (key && isActivelyViewingSession(key, ctx) && hasUnreadKey(key)) {
      markKeyRead(key);
    }
  };

  const setViewContext = (patch: Partial<ActiveViewContext>): CompletionUnreadSnapshot => {
    ctx = { ...ctx, ...patch };
    clearCurrentIfViewing();
    return emitIfChanged();
  };

  const selectSession = (
    selectionId: string | null,
    contextOverride?: Partial<Omit<ActiveViewContext, "selectedId">>,
  ): CompletionUnreadSnapshot => {
    ctx = contextOverride ? { ...ctx, ...contextOverride, selectedId: selectionId } : { ...ctx, selectedId: selectionId };
    clearCurrentIfViewing();
    return emitIfChanged();
  };

  const forgetSession = (sessionKey: string): CompletionUnreadSnapshot => {
    if (!isManagedCompletionKey(sessionKey)) return snapshot;
    const existed = sessionKey in readCursors || sessionKey in latestSeqs;
    if (!existed) return snapshot;
    const nextCursors = { ...readCursors };
    delete nextCursors[sessionKey];
    const nextLatest = { ...latestSeqs };
    delete nextLatest[sessionKey];
    latestSeqs = nextLatest;
    persistCursors(nextCursors, true);
    return emitIfChanged();
  };

  return {
    getSnapshot: () => snapshot,
    syncCatalog,
    setViewContext,
    selectSession,
    forgetSession,
  };
}
