import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DESKTOP_APPROVAL_STALL_CODE } from "@hikoo-core/ai-law-contracts";
import {
  applyLiveTurnEvent,
  createInFlightTurnBuffer,
  reconcileLiveTurnSnapshot,
  recordInFlightTurnEvent,
} from "./live-context.js";
import {
  composeGroupMessageMarkdown,
  resolveSequencedLiveTurnIndex,
  sortSequencedChatByAnchor,
} from "./live-turn-anchor.js";

describe("#7/#12 live-turn anchoring, persisted reply sorting, and group multi-part Markdown", () => {
  it("anchors liveTurn right after anchorSeq so interjection messages stay below it", () => {
    const msgs = [
      { id: "m1", seq: 1 },
      { id: "m2", seq: 2 },
      { id: "m3", seq: 3 },
      { id: "m4", seq: 4 },
    ];
    const info = (m: { id: string; seq: number; anchorSeq?: number }) => ({
      maxSeq: m.seq,
      anchorSeq: m.anchorSeq,
      ids: [m.id],
    });

    // Triggered by seq=2, user interjected at seq=3 and seq=4.
    assert.equal(
      resolveSequencedLiveTurnIndex(msgs, { messageId: "turn-2", anchorSeq: 2, parts: [] }, info),
      2,
    );
    // Anchor precedes all visible messages in window -> falls back to tail (consistent with persisted fallback, B07).
    assert.equal(
      resolveSequencedLiveTurnIndex(msgs, { messageId: "turn-0", anchorSeq: 0, parts: [] }, info),
      4,
    );
    // Falls back to anchorMessageId when anchorSeq is absent.
    assert.equal(
      resolveSequencedLiveTurnIndex(msgs, { messageId: "turn-x", anchorMessageId: "m2", parts: [] }, info),
      2,
    );
    // Falls back to matching messageId (secretary/relay liveTurn before snapshot poll).
    assert.equal(
      resolveSequencedLiveTurnIndex(msgs, { messageId: "m2", parts: [] }, info),
      2,
    );
    // Unanchored pending turn appends at end.
    assert.equal(
      resolveSequencedLiveTurnIndex(msgs, { messageId: "pending", parts: [] }, info),
      4,
    );
  });

  it("keeps streaming, persisted, and reloaded ordering 100% consistent via persisted anchorSeq (incl. out-of-window B07)", () => {
    type Row = { id: string; role: "user" | "assistant"; seq: number; anchorSeq?: number };
    const info = (m: Row) => ({
      maxSeq: m.seq,
      anchorSeq: m.role === "assistant" ? m.anchorSeq : undefined,
      ids: [m.id],
    });

    // Phase 1: Turn 1 streaming for user1(seq=1), user interjects user2(seq=2)
    const duringTurn1: Row[] = [
      { id: "u1", role: "user", seq: 1 },
      { id: "u2", role: "user", seq: 2 },
    ];
    assert.equal(
      resolveSequencedLiveTurnIndex(duringTurn1, { messageId: "t1", anchorSeq: 1, parts: [] }, info),
      1,
    );

    // Phase 2: Turn 1 persists reply1(seq=3, anchorSeq=1) -> reload reads monotonic physical seq [1, 2, 3]
    const persistedAfterReload: Row[] = [
      { id: "u1", role: "user", seq: 1 },
      { id: "u2", role: "user", seq: 2 },
      { id: "a1", role: "assistant", seq: 3, anchorSeq: 1 },
    ];
    const sorted = sortSequencedChatByAnchor(persistedAfterReload, (m) => m.role === "assistant");
    assert.deepEqual(
      sorted.map((m) => m.id),
      ["u1", "a1", "u2"],
    );

    // Phase 3: Turn 2 now streams for user2(seq=2) -> liveTurn must land AFTER u2 (index 3), NOT after a1!
    assert.equal(
      resolveSequencedLiveTurnIndex(sorted, { messageId: "t2", anchorSeq: 2, parts: [] }, info),
      3,
    );

    // Phase 4: User interjects user3(seq=4) during Turn 2 -> liveTurn(anchor=2) stays above u3 (index 3)
    const withInterjection2 = [...sorted, { id: "u3", role: "user" as const, seq: 4 }];
    assert.equal(
      resolveSequencedLiveTurnIndex(withInterjection2, { messageId: "t2", anchorSeq: 2, parts: [] }, info),
      3,
    );

    // Phase 5 (B07): Paginated window [u2, u3] missing trigger seq=1 keeps streaming, completed, and reloaded ALL at tail!
    const partialWindowStreaming: Row[] = [
      { id: "u2", role: "user", seq: 2 },
      { id: "u3", role: "user", seq: 3 },
    ];
    assert.equal(
      resolveSequencedLiveTurnIndex(partialWindowStreaming, { messageId: "t1", anchorSeq: 1, parts: [] }, info),
      2,
    );
    const partialWindowCompleted: Row[] = [
      { id: "u2", role: "user", seq: 2 },
      { id: "u3", role: "user", seq: 3 },
      { id: "a4", role: "assistant", seq: 4, anchorSeq: 1 },
    ];
    assert.deepEqual(
      sortSequencedChatByAnchor(partialWindowCompleted, (m) => m.role === "assistant").map((m) => m.id),
      ["u2", "u3", "a4"],
    );
    // Once older page prepends u1(seq=1), a4 cleanly restores right after u1!
    const afterPrepend: Row[] = [{ id: "u1", role: "user", seq: 1 }, ...partialWindowCompleted];
    assert.deepEqual(
      sortSequencedChatByAnchor(afterPrepend, (m) => m.role === "assistant").map((m) => m.id),
      ["u1", "a4", "u2", "u3"],
    );
  });

  it("keeps relay handoff before same-turn assistant reply and liveTurn after handoff (B08)", () => {
    type RelayRow = { id: string; type: "user" | "handoff" | "assistant"; seq: number; anchorSeq?: number; messageId?: string };
    const rank = (ev: RelayRow) => (ev.type === "assistant" ? 2 : ev.type === "handoff" ? 1 : 0);
    const info = (ev: RelayRow) => ({
      maxSeq: ev.seq,
      anchorSeq: ev.type === "assistant" || ev.type === "handoff" ? ev.anchorSeq : undefined,
      ids: ev.type === "user" && ev.messageId ? [ev.messageId] : undefined,
    });

    // Live turn after U3 and H4(anchorSeq=3) with interjection U6
    const midTurn: RelayRow[] = [
      { id: "u1", type: "user", seq: 1, messageId: "turn-1" },
      { id: "a2", type: "assistant", seq: 2, anchorSeq: 1 },
      { id: "u3", type: "user", seq: 3, messageId: "turn-2" },
      { id: "h4", type: "handoff", seq: 4, anchorSeq: 3 },
      { id: "u6", type: "user", seq: 6, messageId: "turn-3" },
    ];
    const sortedMid = sortSequencedChatByAnchor(midTurn, rank);
    assert.deepEqual(sortedMid.map((e) => e.id), ["u1", "a2", "u3", "h4", "u6"]);
    // Streaming liveTurn (with anchorSeq=3 OR messageId="turn-2") sits right after h4 and BEFORE u6!
    assert.equal(resolveSequencedLiveTurnIndex(sortedMid, { messageId: "turn-2", anchorSeq: 3, parts: [] }, info), 4);
    assert.equal(resolveSequencedLiveTurnIndex(sortedMid, { messageId: "turn-2", parts: [] }, info), 4);

    // Persisted after reload: U1, A2, U3, H4, A5(anchorSeq=3), U6
    const persisted: RelayRow[] = [
      ...midTurn,
      { id: "a5", type: "assistant", seq: 5, anchorSeq: 3 },
    ];
    assert.deepEqual(
      sortSequencedChatByAnchor(persisted, rank).map((e) => e.id),
      ["u1", "a2", "u3", "h4", "a5", "u6"],
    );
  });

  it("composes full Markdown for multi-part group messages preserving indentation and trailing hard breaks (B12)", () => {
    const names = new Map([
      ["alice", "爱丽丝"],
      ["bob", "鲍勃"],
    ]);
    const composed = composeGroupMessageMarkdown(
      {
        text: "legacy fallback",
        preamble: "    indented preamble\nline with break  ",
        parts: [
          { to: ["alice", "alice"], text: "    code1\n    code2" },
          { to: ["bob"], text: "```ts\nconst ok = true;\n```  " },
        ],
      },
      names,
    );
    assert.equal(
      composed,
      "    indented preamble\nline with break  \n\n@爱丽丝\n    code1\n    code2\n\n@鲍勃\n```ts\nconst ok = true;\n```  ",
    );

    assert.equal(composeGroupMessageMarkdown({ text: "plain **md**" }, names), "plain **md**");
  });

  it("ignores stale terminal events from previous turns and preserves local terminal tools during startedEmpty replay (B09 + P1-3)", () => {
    const current = {
      messageId: "turn-next",
      anchorSeq: 2,
      parts: [{ type: "text" as const, text: "streaming reply" }],
      status: "running" as const,
    };
    const lateComplete = applyLiveTurnEvent(current, {
      type: "turn-completed",
      result: { messageId: "turn-prev", nativeSessionId: "s1", accepted: true, complete: true, text: "old" },
    });
    assert.equal(lateComplete.terminal, false);
    assert.equal(lateComplete.liveTurn, current);

    const lateFail = applyLiveTurnEvent(current, {
      type: "turn-failed",
      messageId: "turn-prev",
      error: "stale failure",
    });
    assert.equal(lateFail.terminal, false);
    assert.equal(lateFail.liveTurn, current);

    // P1-3②: startedEmpty replay branch preserves localTurn terminal tool states AND snapshotTurn anchorSeq
    const snapshotTurn = {
      messageId: "turn-1",
      anchorSeq: 7,
      parts: [{ type: "tool" as const, callId: "c1", name: "read", status: "running" as const }],
      status: "running" as const,
    };
    const localTurn = {
      messageId: "turn-1",
      parts: [{ type: "tool" as const, callId: "c1", name: "read", status: "completed" as const, output: "done" }],
      status: "running" as const,
    };
    const buf = createInFlightTurnBuffer(true);
    recordInFlightTurnEvent(buf, { type: "text-delta", messageId: "turn-1", delta: "ok" });
    const reconciled = reconcileLiveTurnSnapshot(snapshotTurn, localTurn, buf);
    assert.equal(reconciled?.anchorSeq, 7);
    const toolPart = reconciled?.parts.find((p) => p.type === "tool" && p.callId === "c1");
    assert.equal(toolPart?.type === "tool" ? toolPart.status : undefined, "completed");
  });

  it("prevents stale desktop stall snapshots from resurrecting over progressed local turns and excludes stall from recent notices", () => {
    const stallPart = {
      type: "notice" as const,
      level: "warn" as const,
      code: DESKTOP_APPROVAL_STALL_CODE,
      text: "Desktop approval dialog may be waiting for confirmation in the native app window.",
    };
    const snapshotTurn = {
      messageId: "turn-stall",
      anchorSeq: 5,
      parts: [stallPart],
      status: "running" as const,
    };
    const localTurn = {
      messageId: "turn-stall",
      parts: [{ type: "text" as const, text: "OK" }],
      status: "running" as const,
    };
    const buf = createInFlightTurnBuffer(false);
    const reconciled = reconcileLiveTurnSnapshot(snapshotTurn, localTurn, buf);
    assert.equal(reconciled?.anchorSeq, 5);
    assert.deepEqual(reconciled?.parts, [{ type: "text", text: "OK" }]);

    // applyLiveTurnEvent & recordInFlightTurnEvent never push DESKTOP_APPROVAL_STALL into recentNotices / buf.notices.
    const stallEvent = {
      type: "notice" as const,
      level: "warn" as const,
      code: DESKTOP_APPROVAL_STALL_CODE,
      messageId: "turn-stall",
      text: stallPart.text,
    };
    const appliedStall = applyLiveTurnEvent(localTurn, stallEvent);
    assert.equal(appliedStall.notice, undefined);
    assert.equal(
      appliedStall.liveTurn?.parts.filter((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE).length,
      1,
    );
    recordInFlightTurnEvent(buf, stallEvent);
    assert.equal(buf.notices.length, 0);

    // session-closed strips any remaining stall part from liveTurn.
    const closed = applyLiveTurnEvent(appliedStall.liveTurn, { type: "session-closed", reason: "eof" });
    assert.equal(closed.terminal, true);
    assert.equal(
      closed.liveTurn?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE),
      false,
    );
  });

  it("pins streaming liveTurn and persisted secretary reply below same-turn action-result receipts (seq 1659 -> 1660..1667 -> 1668)", () => {
    type SecMsg = {
      id: string;
      role: "user" | "system" | "secretary";
      kind?: string;
      seq: number;
      anchorSeq?: number;
    };
    const secRank = (m: SecMsg) =>
      m.role === "secretary" ? 2 : m.role === "system" && typeof m.anchorSeq === "number" ? 1 : 0;
    const secInfo = (m: SecMsg) => ({
      maxSeq: m.seq,
      anchorSeq: m.role === "secretary" || (m.role === "system" && typeof m.anchorSeq === "number") ? m.anchorSeq : undefined,
      ids: [m.id],
      isProcessNotice: m.role !== "user",
    });

    const user1659: SecMsg = { id: "u-1659", role: "user", seq: 1659 };
    const receipts: SecMsg[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `sys-${1660 + idx}`,
      role: "system",
      kind: "action-result",
      seq: 1660 + idx,
    }));
    const reply1668: SecMsg = { id: "sec-1668", role: "secretary", seq: 1668, anchorSeq: 1659 };

    // 1. Incremental streaming: receipts arrive 0..8 one by one; liveTurn stays pinned at the tail (with anchorSeq or first-frame messageId only).
    for (let count = 0; count <= receipts.length; count += 1) {
      const current = [user1659, ...receipts.slice(0, count)];
      assert.equal(
        resolveSequencedLiveTurnIndex(current, { messageId: "u-1659", anchorSeq: 1659, parts: [] }, secInfo),
        current.length,
        `anchorSeq liveTurn must stay pinned at tail with ${count} receipts`,
      );
      assert.equal(
        resolveSequencedLiveTurnIndex(current, { messageId: "u-1659", parts: [] }, secInfo),
        current.length,
        `first-frame messageId-only liveTurn must stay pinned at tail with ${count} receipts`,
      );
    }

    // 2. Folded renderItems view (1 user row + 1 folded 8-item action-batch): liveTurn also lands at tail (index 2).
    const foldedRenderItems = [
      { maxSeq: 1659, ids: ["u-1659"], isProcessNotice: false },
      { maxSeq: 1667, ids: receipts.map((r) => r.id), isProcessNotice: true },
    ];
    assert.equal(
      resolveSequencedLiveTurnIndex(
        foldedRenderItems,
        { messageId: "u-1659", anchorSeq: 1659, parts: [] },
        (item) => item,
        { allPersistedEntries: [user1659, ...receipts].map((m) => ({ seq: m.seq, id: m.id })) },
      ),
      2,
    );

    // 3. Persisted / reloaded order: [1659, 1660..1667, 1668] (zero inversion, zero jump from streaming to persisted).
    const sorted = sortSequencedChatByAnchor([user1659, ...receipts, reply1668], secRank, {
      isUserInterjection: (m) => m.role === "user",
    });
    assert.deepEqual(
      sorted.map((m) => m.seq),
      [1659, 1660, 1661, 1662, 1663, 1664, 1665, 1666, 1667, 1668],
    );
  });

  it("truncates earlier turn strictly above a genuine user interjection and handles out-of-window pagination cleanly", () => {
    type SecMsg = {
      id: string;
      role: "user" | "system" | "secretary";
      kind?: string;
      seq: number;
      anchorSeq?: number;
    };
    const secRank = (m: SecMsg) =>
      m.role === "secretary" ? 2 : m.role === "system" && typeof m.anchorSeq === "number" ? 1 : 0;
    const secInfo = (m: SecMsg) => ({
      maxSeq: m.seq,
      anchorSeq: m.role === "secretary" || (m.role === "system" && typeof m.anchorSeq === "number") ? m.anchorSeq : undefined,
      ids: [m.id],
      isProcessNotice: m.role !== "user",
    });

    // Mid-turn genuine user interjection at seq=1663
    const base: SecMsg[] = [
      { id: "u-1659", role: "user", seq: 1659 },
      { id: "sys-1660", role: "system", kind: "action-result", seq: 1660 },
      { id: "sys-1661", role: "system", kind: "action-result", seq: 1661 },
      { id: "sys-1662", role: "system", kind: "action-result", seq: 1662 },
      { id: "u-1663", role: "user", seq: 1663 },
      { id: "sys-1664", role: "system", kind: "action-result", seq: 1664 },
      { id: "sys-1665", role: "system", kind: "action-result", seq: 1665 },
    ];

    // Turn 1 streaming (anchorSeq=1659 or messageId="u-1659") lands after 1662 and strictly before 1663 user interjection (index 4).
    assert.equal(
      resolveSequencedLiveTurnIndex(base, { messageId: "u-1659", anchorSeq: 1659, parts: [] }, secInfo),
      4,
    );
    assert.equal(
      resolveSequencedLiveTurnIndex(base, { messageId: "u-1659", parts: [] }, secInfo),
      4,
    );

    // Persisted Turn 1 reply (1666, anchorSeq=1659) + anchored system note (1666.5 -> use integer seq 1666/1667) + Turn 2 reply (1668, anchorSeq=1663).
    const persistedBoth: SecMsg[] = [
      ...base,
      { id: "steer-1666", role: "system", kind: "action-result", seq: 1666, anchorSeq: 1659 },
      { id: "sec-1667", role: "secretary", seq: 1667, anchorSeq: 1659 },
    ];
    const sortedAfterTurn1 = sortSequencedChatByAnchor(persistedBoth, secRank, {
      isUserInterjection: (m) => m.role === "user",
    });
    assert.deepEqual(
      sortedAfterTurn1.map((m) => m.id),
      ["u-1659", "sys-1660", "sys-1661", "sys-1662", "steer-1666", "sec-1667", "u-1663", "sys-1664", "sys-1665"],
    );

    // Turn 2 streaming (anchorSeq=1663) lands at tail (after sys-1665, index 9).
    assert.equal(
      resolveSequencedLiveTurnIndex(sortedAfterTurn1, { messageId: "u-1663", anchorSeq: 1663, parts: [] }, secInfo),
      9,
    );

    const withTurn2Reply = sortSequencedChatByAnchor(
      [...persistedBoth, { id: "sec-1668", role: "secretary", seq: 1668, anchorSeq: 1663 }],
      secRank,
      { isUserInterjection: (m) => m.role === "user" },
    );
    assert.deepEqual(
      withTurn2Reply.map((m) => m.id),
      ["u-1659", "sys-1660", "sys-1661", "sys-1662", "steer-1666", "sec-1667", "u-1663", "sys-1664", "sys-1665", "sec-1668"],
    );

    // Out-of-window pagination [1662..1668] missing trigger 1659:
    const partialWindow: SecMsg[] = [
      { id: "sys-1662", role: "system", kind: "action-result", seq: 1662 },
      { id: "u-1663", role: "user", seq: 1663 },
      { id: "sys-1664", role: "system", kind: "action-result", seq: 1664 },
      { id: "sys-1665", role: "system", kind: "action-result", seq: 1665 },
    ];
    // With hasMore=true, out-of-window streaming falls back to tail; with hasMore=false, causal guard blocks (-1).
    assert.equal(
      resolveSequencedLiveTurnIndex(partialWindow, { messageId: "u-1659", anchorSeq: 1659, parts: [] }, secInfo, { hasMore: true }),
      partialWindow.length,
    );
    assert.equal(
      resolveSequencedLiveTurnIndex(partialWindow, { messageId: "u-1659", anchorSeq: 1659, parts: [] }, secInfo, { hasMore: false }),
      -1,
    );
    // Persisted reply 1667 (anchorSeq=1659 < minWindowSeq=1662) stays at tail until older page loads.
    const partialCompleted: SecMsg[] = [
      ...partialWindow,
      { id: "sec-1667", role: "secretary", seq: 1667, anchorSeq: 1659 },
    ];
    assert.deepEqual(
      sortSequencedChatByAnchor(partialCompleted, secRank, { isUserInterjection: (m) => m.role === "user" }).map((m) => m.id),
      ["sys-1662", "u-1663", "sys-1664", "sys-1665", "sec-1667"],
    );
    // Prepending older page [1659..1661] restores sec-1667 cleanly above u-1663.
    const afterLoadOlder: SecMsg[] = [
      { id: "u-1659", role: "user", seq: 1659 },
      { id: "sys-1660", role: "system", kind: "action-result", seq: 1660 },
      { id: "sys-1661", role: "system", kind: "action-result", seq: 1661 },
      ...partialCompleted,
    ];
    assert.deepEqual(
      sortSequencedChatByAnchor(afterLoadOlder, secRank, { isUserInterjection: (m) => m.role === "user" }).map((m) => m.id),
      ["u-1659", "sys-1660", "sys-1661", "sys-1662", "sec-1667", "u-1663", "sys-1664", "sys-1665"],
    );
  });
});
