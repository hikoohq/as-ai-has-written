import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendMessageToSecretarySnapshot,
  clearSecretarySnapshots,
  evictSecretarySnapshot,
  readSecretarySnapshot,
  shouldSurfaceSecretarySyncError,
  writeSecretarySnapshot,
} from "./secretary-snapshot.js";
import type { SecretaryMessage, SecretaryStateResponse } from "./types.js";

function msg(seq: number, role: "user" | "secretary" = seq % 2 === 1 ? "user" : "secretary"): SecretaryMessage {
  return {
    id: `m-${seq}`,
    seq,
    ts: `2026-12-23T02:00:${String(seq).padStart(2, "0")}.000Z`,
    role,
    text: `message #${seq}`,
  };
}

function makeState(id: string, chat: SecretaryMessage[]): SecretaryStateResponse {
  return {
    config: { id, name: `Secretary ${id}`, enabled: true, identity: "id-1" },
    session: { state: "idle", sessionId: `sess-${id}`, warnings: [], busy: false, capabilities: { interrupt: false } },
    chat,
    hasMore: false,
    oldestSeq: chat[0]?.seq ?? null,
    approvals: [],
    pendingApprovals: 0,
    managedGroupIds: [],
    soul: "",
    memory: "",
  };
}

describe("Issue #149: secretary snapshot anti-overwrite, non-silent sync failure, and cross-unmount send sync", () => {
  beforeEach(() => clearSecretarySnapshots());

  it("Counterexample 1: unmount while stale snapshot refresh is still in flight never overwrites cache; remount gets fresh messages", () => {
    const initialChat = [msg(1), msg(2)];
    writeSecretarySnapshot("sec-1", {
      state: makeState("sec-1", initialChat),
      chatMessages: initialChat,
      hasMore: false,
      oldestSeq: 1,
    });

    // Simulate cache advancing to seq 3 while an earlier view mounted with stale seq 1..2 has not yet received fresh secretary.get.
    appendMessageToSecretarySnapshot("sec-1", msg(3, "user"));
    const beforeUnmount = readSecretarySnapshot("sec-1");
    assert.deepEqual(
      beforeUnmount?.state.chat.map((m) => m.seq),
      [1, 2, 3],
    );

    // Verify SecretaryView unmount effect explicitly gates writeSecretarySnapshot behind canPersistSnapshotRef.current.
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = resolve(here, here.includes(".test-dist") ? "../../../ui/src" : ".");
    const secViewSrc = readFileSync(resolve(uiSrcDir, "SecretaryView.tsx"), "utf8");
    assert.match(
      secViewSrc,
      /!deletedRef\.current\s*&&\s*!disconnectedRef\.current\s*&&\s*canPersistSnapshotRef\.current\s*&&\s*loadedSecretaryIdRef\.current === curId/,
    );
    assert.match(secViewSrc, /canPersistSnapshotRef\.current = true;/);
  });

  it("Counterexample 2: stale snapshot refresh failure never swallows errors silently (including behind-catalog lastCompletedSeq)", () => {
    // Hydrated from old snapshot (hasFreshState=false) + silent=true -> MUST surface error!
    assert.equal(
      shouldSurfaceSecretarySyncError({
        silent: true,
        hasFreshState: false,
        catalogLastCompletedSeq: 2,
        lastDisplayedSeq: 2,
      }),
      true,
    );

    // Already fresh, but sidebar catalog reports newer lastCompletedSeq (4 > 2) -> MUST surface error!
    assert.equal(
      shouldSurfaceSecretarySyncError({
        silent: true,
        hasFreshState: true,
        catalogLastCompletedSeq: 4,
        lastDisplayedSeq: 2,
      }),
      true,
    );

    // Explicit non-silent refresh / retry -> MUST surface error!
    assert.equal(
      shouldSurfaceSecretarySyncError({
        silent: false,
        hasFreshState: true,
        catalogLastCompletedSeq: 2,
        lastDisplayedSeq: 2,
      }),
      true,
    );

    // Already fresh AND up to date with catalog during silent background poll -> remains silent.
    assert.equal(
      shouldSurfaceSecretarySyncError({
        silent: true,
        hasFreshState: true,
        catalogLastCompletedSeq: 2,
        lastDisplayedSeq: 2,
      }),
      false,
    );

    // Verify SecretaryView surfaces syncError in .written-notices with an explicit retry button while preserving messages.
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = resolve(here, here.includes(".test-dist") ? "../../../ui/src" : ".");
    const secViewSrc = readFileSync(resolve(uiSrcDir, "SecretaryView.tsx"), "utf8");
    const workbenchSrc = readFileSync(resolve(uiSrcDir, "ChatWorkbenchPage.tsx"), "utf8");
    assert.match(secViewSrc, /shouldSurfaceSecretarySyncError\(/);
    assert.match(secViewSrc, /data-secretary-sync-error="true"/);
    assert.match(secViewSrc, /data-action="retry-secretary-sync"/);
    assert.match(secViewSrc, /data-secretary-syncing="true"/);
    assert.match(workbenchSrc, /catalogLastCompletedSeq=\{selectedSecretary\.lastCompletedSeq\}/);
  });

  it("Counterexample 3: appendMessageToSecretarySnapshot merges persisted message across unmount, preserves 80-message cap, and commandResult without message evicts stale snapshot", () => {
    const initialChat = [msg(1), msg(2)];
    writeSecretarySnapshot("sec-send", {
      state: makeState("sec-send", initialChat),
      chatMessages: initialChat,
      hasMore: false,
      oldestSeq: 1,
    });

    // User sends message seq 3 and immediately unmounts before secretary.chat.send settles:
    const updated = appendMessageToSecretarySnapshot("sec-send", msg(3, "user"));
    assert.ok(updated);
    assert.deepEqual(
      readSecretarySnapshot("sec-send")?.state.chat.map((m) => m.seq),
      [1, 2, 3],
    );

    // Idempotent duplicate seq/id update does not duplicate message.
    appendMessageToSecretarySnapshot("sec-send", { ...msg(3, "user"), text: "message #3 updated" });
    const afterDup = readSecretarySnapshot("sec-send");
    assert.equal(afterDup?.state.chat.length, 3);
    assert.equal(afterDup?.state.chat[2]?.text, "message #3 updated");

    // Window cap (80 messages) & cursor correction still apply when appending beyond 80.
    const full80 = Array.from({ length: 80 }, (_, idx) => msg(idx + 1));
    writeSecretarySnapshot("sec-cap", {
      state: makeState("sec-cap", full80),
      chatMessages: full80,
      hasMore: false,
      oldestSeq: 1,
    });
    const capped = appendMessageToSecretarySnapshot("sec-cap", msg(81, "user"));
    assert.equal(capped?.state.chat.length, 80);
    assert.equal(capped?.state.chat[0]?.seq, 2);
    assert.equal(capped?.state.chat[79]?.seq, 81);
    assert.equal(capped?.hasMore, true);
    assert.equal(capped?.oldestSeq, 2);

    // Evicting on commandResult without res.message clears stale snapshot.
    evictSecretarySnapshot("sec-send");
    assert.equal(readSecretarySnapshot("sec-send"), null);

    // Verify SecretaryView updates/evicts snapshot BEFORE checking !mountedRef.current in handleSend.
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = resolve(here, here.includes(".test-dist") ? "../../../ui/src" : ".");
    const secViewSrc = readFileSync(resolve(uiSrcDir, "SecretaryView.tsx"), "utf8");
    const appendIdx = secViewSrc.indexOf("appendMessageToSecretarySnapshot(sentSecId, res.message)");
    const evictIdx = secViewSrc.indexOf("evictSecretarySnapshot(sentSecId)");
    const unmountGuardIdx = secViewSrc.indexOf("if (!mountedRef.current) return true;");
    assert.ok(appendIdx > 0 && evictIdx > appendIdx && unmountGuardIdx > evictIdx);
  });
});
