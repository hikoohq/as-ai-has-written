import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPLETION_READ_CURSORS_MAX,
  COMPLETION_READ_CURSORS_STORAGE_KEY,
  computeUnreadKeys,
  createCompletionUnreadTracker,
  extractCatalogCompletionSeqs,
  groupCompletionKey,
  isActivelyViewingSession,
  pruneCompletionReadCursors,
  readCompletionReadCursors,
  relayCompletionKey,
  secretaryCompletionKey,
  selectionIdToCompletionKey,
  totalUnreadCount,
  type StorageLike,
} from "./completion-unread.js";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { dump(): Record<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    dump() {
      return Object.fromEntries(data.entries());
    },
  };
}

test("1. first loaded catalog initializes baseline without marking pre-existing history unread; post-load new sessions do alert", () => {
  const storage = createMemoryStorage();
  const tracker = createCompletionUnreadTracker({
    storage,
    initialContext: {
      viewVisible: true,
      activeSection: "chat",
      selectedId: "ws-group-1",
      documentHidden: false,
    },
  });

  const beforeLoad = tracker.syncCatalog(
    {
      secretaries: [{ id: "sec-1", lastCompletedSeq: 5 }],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 3 }],
    },
    { loaded: false },
  );
  assert.equal(beforeLoad.initialized, false);
  assert.equal(beforeLoad.totalUnreadCount, 0);

  const firstLoad = tracker.syncCatalog(
    {
      secretaries: [{ id: "sec-1", lastCompletedSeq: 5 }],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 3 }],
    },
    { loaded: true },
  );
  assert.equal(firstLoad.initialized, true);
  assert.equal(firstLoad.totalUnreadCount, 0);
  assert.equal(firstLoad.readCursors["secretary:sec-1"], 5);
  assert.equal(firstLoad.readCursors["relay:ws-1:r-1"], 3);

  const afterNewSession = tracker.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 5 },
        { id: "sec-2", lastCompletedSeq: 1 },
      ],
      relayThreads: [
        { workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 3 },
        { workspaceId: "ws-2", id: "r-2", lastCompletedSeq: 2 },
      ],
    },
    { loaded: true },
  );
  assert.equal(afterNewSession.totalUnreadCount, 2);
  assert.equal(afterNewSession.unreadKeys.has("secretary:sec-2"), true);
  assert.equal(afterNewSession.unreadKeys.has("relay:ws-2:r-2"), true);
});

test("2. project groups track direct-reply lastCompletedSeq alongside secretaries & relays while CLI groups stay excluded", () => {
  const storage = createMemoryStorage();
  const seqs = extractCatalogCompletionSeqs({
    groups: [{ workspaceId: "ws-group-1", lastCompletedSeq: 99 }],
    secretaries: [{ id: "sec-1", lastCompletedSeq: 1 }],
  });
  assert.deepEqual(seqs, {
    "secretary:sec-1": 1,
    "group:ws-group-1": 99,
  });

  const tracker = createCompletionUnreadTracker({
    storage,
    initialContext: {
      viewVisible: true,
      activeSection: "chat",
      selectedId: "__secretary__:sec-1",
      documentHidden: false,
      detailVisible: true,
    },
  });
  const initial = tracker.syncCatalog(
    {
      groups: [{ workspaceId: "ws-group-1", lastCompletedSeq: 10 }],
      secretaries: [{ id: "sec-1", lastCompletedSeq: 1 }],
    },
    { loaded: true },
  );
  // First-load baseline starts read.
  assert.equal(initial.totalUnreadCount, 0);
  assert.equal(initial.readCursors[groupCompletionKey("ws-group-1")], 10);

  // Background reply to user in ws-group-1 lights group:ws-group-1 unread.
  const next = tracker.syncCatalog(
    {
      groups: [{ workspaceId: "ws-group-1", lastCompletedSeq: 14 }],
      secretaries: [{ id: "sec-1", lastCompletedSeq: 1 }],
    },
    { loaded: true },
  );
  assert.equal(next.totalUnreadCount, 1);
  assert.equal(next.unreadKeys.has("group:ws-group-1"), true);

  // Selecting the group clears unread immediately and keeps subsequent replies read while viewing.
  const opened = tracker.selectSession("ws-group-1");
  assert.equal(opened.totalUnreadCount, 0);
  assert.equal(opened.readCursors["group:ws-group-1"], 14);
  const liveInGroup = tracker.syncCatalog(
    {
      groups: [{ workspaceId: "ws-group-1", lastCompletedSeq: 18 }],
      secretaries: [{ id: "sec-1", lastCompletedSeq: 1 }],
    },
    { loaded: true },
  );
  assert.equal(liveInGroup.totalUnreadCount, 0);
  assert.equal(liveInGroup.readCursors["group:ws-group-1"], 18);

  // Key mapping: groups, secretaries, relays are managed; CLI groups remain strictly excluded.
  assert.equal(selectionIdToCompletionKey("ws-group-1"), "group:ws-group-1");
  assert.equal(selectionIdToCompletionKey("__secretary__:sec-1"), "secretary:sec-1");
  assert.equal(selectionIdToCompletionKey("__relay__:ws-1:r-1"), "relay:ws-1:r-1");
  assert.equal(selectionIdToCompletionKey("__cli__:cli-1"), null);
  assert.equal(selectionIdToCompletionKey("cli:cli-1"), null);
  assert.equal(totalUnreadCount({ "group:ws-1": 10, "cli:c1": 9 }, {}), 1);
  assert.deepEqual([...computeUnreadKeys({ "group:ws-1": 10, "cli:c1": 9 }, {})], ["group:ws-1"]);
});

test("3. staying inside the active dialog never lights an unread dot regardless of scroll or OS focus", () => {
  const storage = createMemoryStorage();
  const tracker = createCompletionUnreadTracker({
    storage,
    initialContext: {
      viewVisible: true,
      activeSection: "chat",
      selectedId: "__secretary__:sec-1",
      documentHidden: false,
      detailVisible: true,
    },
  });

  tracker.syncCatalog({ secretaries: [{ id: "sec-1", lastCompletedSeq: 1 }] }, { loaded: true });

  // Multiple live completions while staying in the same dialog: cursor advances immediately, zero unread dots.
  let snap = tracker.syncCatalog({ secretaries: [{ id: "sec-1", lastCompletedSeq: 2 }] }, { loaded: true });
  assert.equal(snap.totalUnreadCount, 0);
  assert.equal(snap.readCursors["secretary:sec-1"], 2);

  snap = tracker.syncCatalog({ secretaries: [{ id: "sec-1", lastCompletedSeq: 5 }] }, { loaded: true });
  assert.equal(snap.totalUnreadCount, 0);
  assert.equal(snap.readCursors["secretary:sec-1"], 5);

  // Even a newly created session that is already selected & displayed advances immediately without flashing.
  tracker.selectSession("__relay__:ws-1:r-new");
  snap = tracker.syncCatalog(
    {
      secretaries: [{ id: "sec-1", lastCompletedSeq: 5 }],
      relayThreads: [{ workspaceId: "ws-1", id: "r-new", lastCompletedSeq: 1 }],
    },
    { loaded: true },
  );
  assert.equal(snap.totalUnreadCount, 0);
  assert.equal(snap.readCursors["relay:ws-1:r-new"], 1);
});

test("4. background completions light unread when on another session, another section/bookmark, hidden detail, or hidden document, and clear immediately on return", () => {
  const storage = createMemoryStorage();
  const tracker = createCompletionUnreadTracker({
    storage,
    initialContext: {
      viewVisible: true,
      activeSection: "chat",
      selectedId: "__secretary__:sec-1",
      documentHidden: false,
      detailVisible: true,
    },
  });

  tracker.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 1 },
        { id: "sec-2", lastCompletedSeq: 1 },
      ],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 1 }],
    },
    { loaded: true },
  );

  // (a) Another session finishes while user is looking at sec-1.
  let snap = tracker.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 1 },
        { id: "sec-2", lastCompletedSeq: 2 },
      ],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 2 }],
    },
    { loaded: true },
  );
  assert.equal(snap.totalUnreadCount, 2);
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), true);
  assert.equal(snap.unreadKeys.has("relay:ws-1:r-1"), true);

  // Clicking into sec-2 clears sec-2 immediately and persists.
  snap = tracker.selectSession("__secretary__:sec-2");
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), false);
  assert.equal(snap.totalUnreadCount, 1);
  assert.equal(readCompletionReadCursors(storage)["secretary:sec-2"], 2);

  // (b) Switched to another section / bookmark (!viewVisible or activeSection !== "chat").
  tracker.setViewContext({ activeSection: "groups" });
  snap = tracker.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 1 },
        { id: "sec-2", lastCompletedSeq: 3 },
      ],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 2 }],
    },
    { loaded: true },
  );
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), true);

  // Returning to chat clears the displayed session immediately with zero grace delay.
  snap = tracker.setViewContext({ activeSection: "chat" });
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), false);
  assert.equal(snap.readCursors["secretary:sec-2"], 3);

  // (c) Document hidden / minimized.
  tracker.setViewContext({ documentHidden: true });
  snap = tracker.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 1 },
        { id: "sec-2", lastCompletedSeq: 4 },
      ],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 2 }],
    },
    { loaded: true },
  );
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), true);
  snap = tracker.setViewContext({ documentHidden: false });
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), false);
  assert.equal(snap.readCursors["secretary:sec-2"], 4);

  // (d) Narrow mobile list-only view (detailVisible=false).
  assert.equal(
    isActivelyViewingSession("secretary:sec-2", {
      viewVisible: true,
      activeSection: "chat",
      selectedId: "__secretary__:sec-2",
      documentHidden: false,
      detailVisible: false,
    }),
    false,
  );
  tracker.setViewContext({ detailVisible: false });
  snap = tracker.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 1 },
        { id: "sec-2", lastCompletedSeq: 5 },
      ],
      relayThreads: [{ workspaceId: "ws-1", id: "r-1", lastCompletedSeq: 2 }],
    },
    { loaded: true },
  );
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), true);
  snap = tracker.selectSession("__secretary__:sec-2", { detailVisible: true });
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), false);
  assert.equal(snap.readCursors["secretary:sec-2"], 5);
});

test("5. remount restores persisted cursors cleanly; displayed session stays read while background sessions stay unread; corrupt storage degrades safely", () => {
  const storage = createMemoryStorage();
  const t1 = createCompletionUnreadTracker({
    storage,
    initialContext: { viewVisible: true, activeSection: "chat", selectedId: "ws-group-1", documentHidden: false },
  });
  t1.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 2 },
        { id: "sec-2", lastCompletedSeq: 2 },
      ],
    },
    { loaded: true },
  );

  // Remount directly onto sec-1 while both sec-1 and sec-2 completed in background.
  const t2 = createCompletionUnreadTracker({
    storage,
    initialContext: { viewVisible: true, activeSection: "chat", selectedId: "__secretary__:sec-1", documentHidden: false },
  });
  const snap = t2.syncCatalog(
    {
      secretaries: [
        { id: "sec-1", lastCompletedSeq: 3 },
        { id: "sec-2", lastCompletedSeq: 4 },
      ],
    },
    { loaded: true },
  );
  assert.equal(snap.unreadKeys.has("secretary:sec-1"), false);
  assert.equal(snap.unreadKeys.has("secretary:sec-2"), true);
  assert.equal(snap.totalUnreadCount, 1);

  const corruptStorage = createMemoryStorage({ [COMPLETION_READ_CURSORS_STORAGE_KEY]: "{not-valid-json" });
  const t3 = createCompletionUnreadTracker({ storage: corruptStorage });
  const safeSnap = t3.syncCatalog({ secretaries: [{ id: "sec-1", lastCompletedSeq: 2 }] }, { loaded: true });
  assert.equal(safeSnap.totalUnreadCount, 0);

  const throwingStorage: StorageLike = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  const t4 = createCompletionUnreadTracker({ storage: throwingStorage });
  assert.equal(t4.syncCatalog({ secretaries: [{ id: "sec-1", lastCompletedSeq: 1 }] }, { loaded: true }).totalUnreadCount, 0);
});

test("6. deleted session keys are pruned, forgetSession clears last item, >200 active threads stay read, and unavailable workspaces are preserved", () => {
  const storage = createMemoryStorage();
  const tracker = createCompletionUnreadTracker({ storage });

  const manyRelays = Array.from({ length: COMPLETION_READ_CURSORS_MAX + 25 }, (_, i) => ({
    workspaceId: "ws-many",
    id: `r-${i}`,
    lastCompletedSeq: 3,
  }));
  const first = tracker.syncCatalog({ relayThreads: manyRelays }, { loaded: true });
  assert.equal(first.totalUnreadCount, 0);
  assert.equal(Object.keys(readCompletionReadCursors(storage)).length, COMPLETION_READ_CURSORS_MAX);

  // Temporarily unreachable workspace does not lose its read cursor.
  const degraded = tracker.syncCatalog(
    {
      relayThreads: [
        { workspaceId: "ws-many", id: "r-0", lastCompletedSeq: 3 },
      ],
      issues: [{ workspaceId: "ws-offline", message: "unavailable" }],
    },
    { loaded: true },
  );
  assert.equal(degraded.readCursors[relayCompletionKey("ws-many", "r-0")], 3);
  assert.equal(degraded.readCursors[relayCompletionKey("ws-many", "r-1")], undefined);

  // Explicit forgetSession removes the last remaining item cleanly.
  const afterForget = tracker.forgetSession(relayCompletionKey("ws-many", "r-0"));
  assert.equal(afterForget.readCursors[relayCompletionKey("ws-many", "r-0")], undefined);

  const pruned = pruneCompletionReadCursors(
    { [secretaryCompletionKey("s1")]: 1, [groupCompletionKey("ws-1")]: 4, "cli:bad": 2, "secretary:neg": -1 },
    null,
  );
  assert.deepEqual(pruned, { "secretary:s1": 1, "group:ws-1": 4 });
});
