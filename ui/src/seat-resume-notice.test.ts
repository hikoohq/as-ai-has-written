import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  clearNoticeIfMatching,
  decideLiveContextReload,
  memberBindingKey,
  type NoticeSnapshot,
} from "./seat-resume-notice.js";

const BUSY_MSG = "席位「Flash」正在 TUI 接管其他会话，请先退出当前接管后再续接目标历史会话。";

test("busy -> refocus same record clears matching detail notice while preserving newer unrelated notice", () => {
  let detailNotice: NoticeSnapshot | null = { tone: "warn", text: BUSY_MSG };
  let ownedBusy: string | null = BUSY_MSG;

  const prevBusy = ownedBusy;
  ownedBusy = null;
  detailNotice = clearNoticeIfMatching(detailNotice, prevBusy);

  assert.equal(detailNotice, null);

  // If a newer unrelated detailNotice had already replaced the busy notice, it is also preserved.
  const unrelatedNotice: NoticeSnapshot = { tone: "error", text: "目录配置异常" };
  assert.deepEqual(clearNoticeIfMatching(unrelatedNotice, BUSY_MSG), unrelatedNotice);
});

test("without prior busy warning, focusing active record leaves existing notice intact", () => {
  const notice: NoticeSnapshot = { tone: "warn", text: "成员状态刷新失败，请手动刷新。" };
  const ownedBusy: string | null = null;

  assert.equal(clearNoticeIfMatching(notice, ownedBusy), notice);
});

test("pure busy -> refocus same record clears detail notice", () => {
  const notice: NoticeSnapshot = { tone: "warn", text: BUSY_MSG };

  assert.equal(clearNoticeIfMatching(notice, BUSY_MSG), null);
});

test("decideLiveContextReload reloads and clears stale liveTurn on identity/harness switch or session disappearance (#A3)", () => {
  const claude = memberBindingKey({ harness: "claude" });
  const codex = memberBindingKey({ harness: "codex" });
  const custom = memberBindingKey({ identity: "dev-codex" });

  // Initial unchanged mount does not double-fetch.
  assert.deepEqual(
    decideLiveContextReload({
      prevSessionId: undefined,
      nextSessionId: undefined,
      prevBindingKey: claude,
      nextBindingKey: claude,
      hasSnapshot: false,
      snapshotHasSession: false,
    }),
    { reload: false },
  );

  // Identity/harness binding changed (even before new sessionId arrives) -> reload + clear stale live turn.
  const onSwitch = decideLiveContextReload({
    prevSessionId: "sess-claude",
    nextSessionId: undefined,
    prevBindingKey: claude,
    nextBindingKey: codex,
    hasSnapshot: true,
    snapshotHasSession: true,
  });
  assert.equal(onSwitch.reload, true);
  assert.equal(onSwitch.clearLiveTurn, true);

  // Old sessionId disappeared (stopped during switch) -> reload + clear live turn so old targetId does not linger.
  assert.deepEqual(
    decideLiveContextReload({
      prevSessionId: "sess-claude",
      nextSessionId: undefined,
      prevBindingKey: codex,
      nextBindingKey: codex,
      hasSnapshot: true,
      snapshotHasSession: true,
    }),
    { reload: true, clearLiveTurn: true },
  );

  // Session rotated to new sessionId -> reload + reconnect note.
  const onRotate = decideLiveContextReload({
    prevSessionId: "sess-1",
    nextSessionId: "sess-2",
    prevBindingKey: custom,
    nextBindingKey: custom,
    hasSnapshot: true,
    snapshotHasSession: true,
  });
  assert.equal(onRotate.reload, true);
  assert.equal(onRotate.clearLiveTurn, true);

  // Cold snapshot receives live session -> reload without wiping turn.
  assert.deepEqual(
    decideLiveContextReload({
      prevSessionId: undefined,
      nextSessionId: "sess-new",
      prevBindingKey: codex,
      nextBindingKey: codex,
      hasSnapshot: true,
      snapshotHasSession: false,
    }),
    { reload: true, clearLiveTurn: false },
  );
});
