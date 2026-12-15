import * as assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  clearSecretarySnapshots,
  evictSecretarySnapshot,
  mergeIncomingSecretaryChat,
  pruneSecretarySnapshots,
  readSecretarySnapshot,
  reconcileChatMessages,
  syncSecretarySnapshotBridge,
  writeSecretarySnapshot,
} from "./secretary-snapshot.js";
import type { SecretaryMessage, SecretaryStateResponse } from "./types.js";

function msg(seq: number, overrides: Partial<SecretaryMessage> = {}): SecretaryMessage {
  return {
    id: `msg-${seq}`,
    seq,
    ts: `2026-12-14T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    role: seq % 2 === 0 ? "secretary" : "user",
    text: `body #${seq}`,
    ...overrides,
  };
}

function makeState(
  id: string,
  chat: SecretaryMessage[],
  overrides: Partial<SecretaryStateResponse> = {},
): SecretaryStateResponse {
  return {
    config: { id, name: `Secretary ${id}`, enabled: true, identity: "id-1" },
    session: { state: "idle", sessionId: `sess-${id}`, warnings: [], busy: false, capabilities: { interrupt: false } },
    chat,
    hasMore: false,
    oldestSeq: chat[0]?.seq ?? null,
    approvals: [],
    pendingApprovals: 0,
    managedGroupIds: [],
    soul: "S".repeat(512),
    memory: "M".repeat(50 * 1024),
    liveTurn: { messageId: "live-1", role: "assistant", parts: [], status: "running" },
    ...overrides,
  };
}

describe("secretary-snapshot LRU cache", () => {
  beforeEach(() => clearSecretarySnapshots());

  it("evicts least-recently-used secretary beyond 6 entries and refreshes order on read/write", () => {
    for (let i = 1; i <= 6; i++) {
      const chat = [msg(i)];
      writeSecretarySnapshot(`sec-${i}`, { state: makeState(`sec-${i}`, chat), chatMessages: chat, hasMore: false, oldestSeq: i });
    }
    assert.ok(readSecretarySnapshot("sec-1"));
    const chat7 = [msg(7)];
    writeSecretarySnapshot("sec-7", { state: makeState("sec-7", chat7), chatMessages: chat7, hasMore: false, oldestSeq: 7 });
    assert.equal(readSecretarySnapshot("sec-2"), null);
    assert.ok(readSecretarySnapshot("sec-1"));
    assert.ok(readSecretarySnapshot("sec-7"));
  });

  it("truncates snapshots over 80 messages, fixes cursor, strips heavy fields, and avoids mutating inputs", () => {
    const messages = Array.from({ length: 125 }, (_, i) => msg(i + 1));
    const source = makeState("sec-heavy", messages, { hasMore: false, oldestSeq: 1 });
    const snap = writeSecretarySnapshot("sec-heavy", {
      state: source,
      chatMessages: messages,
      hasMore: false,
      oldestSeq: 1,
    });

    assert.equal(snap.state.chat.length, 80);
    assert.equal(snap.state.chat[0].seq, 46);
    assert.equal(snap.hasMore, true);
    assert.equal(snap.oldestSeq, 46);
    assert.equal(snap.state.soul, "");
    assert.equal(snap.state.memory, "");
    assert.equal(snap.state.liveTurn, undefined);
    assert.equal(snap.state.tuiHistory, undefined);
    assert.equal(source.memory?.length, 50 * 1024);

    const short = Array.from({ length: 10 }, (_, i) => msg(i + 1));
    const shortSnap = writeSecretarySnapshot("sec-short", {
      state: makeState("sec-short", short),
      chatMessages: short,
      hasMore: false,
      oldestSeq: 1,
    });
    assert.equal(shortSnap.hasMore, false);
    assert.equal(shortSnap.oldestSeq, 1);

    // Non-bottom deep anchor keeps bounded contiguous tail including anchor (up to 480 messages).
    const deep = Array.from({ length: 260 }, (_, i) => msg(i + 1));
    const deepSnap = writeSecretarySnapshot("sec-deep", {
      state: makeState("sec-deep", deep, { hasMore: false, oldestSeq: 1 }),
      chatMessages: deep,
      hasMore: false,
      oldestSeq: 1,
      anchorId: "msg-50",
    });
    assert.equal(deepSnap.state.chat.some((m) => m.id === "msg-50"), true);
    assert.equal(deepSnap.state.chat[0].seq, 34);
    assert.equal(deepSnap.state.chat.at(-1)?.seq, 260);
    assert.equal(deepSnap.hasMore, true);
    assert.equal(deepSnap.oldestSeq, 34);

    // Extremely deep history still obeys hard 480-message cap.
    const huge = Array.from({ length: 700 }, (_, i) => msg(i + 1));
    const hugeSnap = writeSecretarySnapshot("sec-huge", {
      state: makeState("sec-huge", huge, { hasMore: false, oldestSeq: 1 }),
      chatMessages: huge,
      hasMore: false,
      oldestSeq: 1,
      anchorId: "msg-10",
    });
    assert.equal(hugeSnap.state.chat.length, 480);
    assert.equal(hugeSnap.oldestSeq, 221);
    assert.equal(hugeSnap.hasMore, true);
  });

  it("clears snapshots on evict, catalog prune, bridge switch, and disconnect", () => {
    const bridgeA = { id: "A" };
    const bridgeB = { id: "B" };
    syncSecretarySnapshotBridge(bridgeA);
    for (const id of ["a", "b", "c"]) {
      const chat = [msg(1)];
      writeSecretarySnapshot(id, { state: makeState(id, chat), chatMessages: chat, hasMore: false, oldestSeq: 1 });
    }
    evictSecretarySnapshot("a");
    pruneSecretarySnapshots(new Set(["b"]));
    assert.equal(readSecretarySnapshot("a"), null);
    assert.ok(readSecretarySnapshot("b"));
    assert.equal(readSecretarySnapshot("c"), null);

    syncSecretarySnapshotBridge(bridgeB);
    assert.equal(readSecretarySnapshot("b"), null);

    const chatB = [msg(2)];
    writeSecretarySnapshot("b", { state: makeState("b", chatB), chatMessages: chatB, hasMore: false, oldestSeq: 2 });
    syncSecretarySnapshotBridge(null);
    assert.equal(readSecretarySnapshot("b"), null);
  });
});

describe("secretary-snapshot reconciliation & continuity guard (P0-1 / B03)", () => {
  it("reuses exact prev array when unchanged and preserves untouched message objects on partial updates", () => {
    const prev = [
      msg(1),
      msg(2, { mediaAttachments: [{ id: "m1", kind: "file", mimeType: "application/pdf", bytes: 10, path: "/tmp/a.pdf" }] }),
      msg(3),
    ];
    const same = [
      msg(1),
      msg(2, { mediaAttachments: [{ id: "m1", kind: "file", mimeType: "application/pdf", bytes: 10, path: "/tmp/a.pdf" }] }),
      msg(3),
    ];
    assert.equal(reconcileChatMessages(prev, same), prev);

    const updated = [
      msg(1),
      msg(2, { mediaAttachments: [{ id: "m1", kind: "file", mimeType: "application/pdf", bytes: 10, path: "/tmp/b.pdf" }] }),
      msg(3),
      msg(4),
    ];
    const res = reconcileChatMessages(prev, updated);
    assert.notEqual(res, prev);
    assert.equal(res[0], prev[0]);
    assert.notEqual(res[1], prev[1]);
    assert.equal(res[2], prev[2]);
    assert.equal(res[3].seq, 4);
  });

  it("preserves contiguous older prefix, drops gapped or mismatched-id history, and handles reset", () => {
    const loaded = Array.from({ length: 160 }, (_, i) => msg(i + 1));

    // Contiguous unchanged refresh returns exact prev array reference.
    const unchanged = mergeIncomingSecretaryChat({
      prevMessages: loaded,
      prevHasMore: true,
      prevOldestSeq: 1,
      incomingMessages: Array.from({ length: 80 }, (_, i) => msg(i + 81)),
      incomingHasMore: true,
      incomingOldestSeq: 81,
      preserveLoadedOlder: true,
    });
    assert.equal(unchanged.messages, loaded);
    assert.equal(unchanged.oldestSeq, 1);

    // Contiguous append keeps older prefix + reuses existing references.
    const appended = mergeIncomingSecretaryChat({
      prevMessages: loaded,
      prevHasMore: true,
      prevOldestSeq: 1,
      incomingMessages: Array.from({ length: 80 }, (_, i) => msg(i + 82)),
      incomingHasMore: true,
      incomingOldestSeq: 82,
      preserveLoadedOlder: true,
    });
    assert.equal(appended.messages.length, 161);
    assert.equal(appended.messages[0], loaded[0]);
    assert.equal(appended.messages[159], loaded[159]);
    assert.equal(appended.oldestSeq, 1);

    // B03 gap: prev 1..80, incoming 122..201 -> must NOT splice a gap; adopt incoming cursor.
    const prev80 = Array.from({ length: 80 }, (_, i) => msg(i + 1));
    const gapped = mergeIncomingSecretaryChat({
      prevMessages: prev80,
      prevHasMore: false,
      prevOldestSeq: 1,
      incomingMessages: Array.from({ length: 80 }, (_, i) => msg(i + 122)),
      incomingHasMore: true,
      incomingOldestSeq: 122,
      preserveLoadedOlder: true,
    });
    assert.equal(gapped.messages.length, 80);
    assert.equal(gapped.messages[0].seq, 122);
    assert.equal(gapped.hasMore, true);
    assert.equal(gapped.oldestSeq, 122);

    // B03 overlap with different message id at same seq -> rebuilt history, adopt incoming.
    const rebuilt = mergeIncomingSecretaryChat({
      prevMessages: prev80,
      prevHasMore: false,
      prevOldestSeq: 1,
      incomingMessages: Array.from({ length: 80 }, (_, i) => msg(i + 2, { id: `new-msg-${i + 2}` })),
      incomingHasMore: true,
      incomingOldestSeq: 2,
      preserveLoadedOlder: true,
    });
    assert.equal(rebuilt.messages.length, 80);
    assert.equal(rebuilt.messages[0].id, "new-msg-2");
    assert.equal(rebuilt.oldestSeq, 2);

    // Empty incoming resets cleanly.
    const reset = mergeIncomingSecretaryChat({
      prevMessages: loaded,
      prevHasMore: true,
      prevOldestSeq: 1,
      incomingMessages: [],
      incomingHasMore: false,
      incomingOldestSeq: null,
      preserveLoadedOlder: true,
    });
    assert.deepEqual(reset.messages, []);
    assert.equal(reset.hasMore, false);
    assert.equal(reset.oldestSeq, null);
  });
});
