import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  bucketUnreportedTurns,
  computeTailUnread,
  isGroupSystemNotice,
  isSecretarySystemNotice,
  resolveVisibleAnchorId,
  sameUnreportedTurns,
} from "./system-notice-pref.js";

test("secretary hide predicate uses noise whitelist and preserves group replies, escalations, and approvals", () => {
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "patrol", text: "巡检正常" }), true);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "quota-alert", text: "低额度" }), true);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "channel-delivery-failed", text: "回推失败" }), true);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "action-result", text: "执行回执" }), true);
  assert.equal(isSecretarySystemNotice({ role: "system", text: "定时巡检：[{\"id\":\"ws\"}]" }), true);

  assert.equal(isSecretarySystemNotice({ role: "system", kind: "group-reply", text: "成员真实回复" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "escalation", text: "超时空闲升级" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "team-plan", text: "组队方案" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "recovery", text: "重启交接" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "unknown-kind", text: "未知提示" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", text: "普通无 kind 系统消息" }), false);
  assert.equal(isSecretarySystemNotice({ role: "user", kind: "chat", text: "用户消息" }), false);
  assert.equal(isSecretarySystemNotice({ role: "secretary", kind: "escalation", text: "需您关注" }), false);

  assert.equal(isGroupSystemNotice({ from: "system" }), true);
  assert.equal(isGroupSystemNotice({ from: "user" }), false);
  assert.equal(isGroupSystemNotice({ from: "secretary" }), false);
  assert.equal(isGroupSystemNotice({ from: "lead" }), false);
});

test("scroll anchor maps hidden system keys for both tail unread count and anchor restoration", () => {
  const all = ["u1", "sys1", "m1", "sys2", "m2", "sys3"];
  const visible = ["u1", "m1", "m2"];

  // Hidden tail message with hasMoreOlder=true must NOT explode to 100 / 99+.
  assert.equal(computeTailUnread(visible, "sys3", true, all), 0);
  // Hidden mid-stream message followed by 2 real visible messages returns exact 2 regardless of hasMoreOlder.
  assert.equal(computeTailUnread(visible, "sys1", false, all), 2);
  assert.equal(computeTailUnread(visible, "sys1", true, all), 2);
  // Genuinely evicted key outside allItemKeys still respects hasMoreOlder.
  assert.equal(computeTailUnread(visible, "evicted-old", true, all), 100);
  assert.equal(computeTailUnread(visible, "evicted-old", false, all), 0);

  // Hidden anchor maps forward to adjacent visible message, or backward when at tail.
  assert.equal(resolveVisibleAnchorId("sys1", visible, all), "m1");
  assert.equal(resolveVisibleAnchorId("sys2", visible, all), "m2");
  assert.equal(resolveVisibleAnchorId("sys3", visible, all), "m2");
  assert.equal(resolveVisibleAnchorId("m1", visible, all), "m1");
});

test("unreported turn cards dedupe, survive hidden system notices, and bypass empty-event short-circuit (#A4)", () => {
  const t1 = {
    id: "s1:m1",
    afterSeq: 2,
    ts: "2026-12-06T12:00:00.000Z",
    memberId: "dev",
    memberName: "小开",
    preview: "已补齐 --help 参数",
    text: "已补齐 --help 参数并自测通过。",
  };
  const t0 = {
    id: "s1:m0",
    afterSeq: 0,
    ts: "2026-12-06T11:59:00.000Z",
    memberId: "dev",
    preview: "初始化完成",
    text: "初始化完成",
  };
  assert.equal(sameUnreportedTurns([], [t1]), false);
  assert.equal(sameUnreportedTurns([t1], [{ ...t1 }]), true);
  assert.equal(sameUnreportedTurns([t1], [{ ...t1, text: "已修改" }]), false);

  const ordered = [t0, { ...t1, preview: "最新预览" }];

  // When seq=2 was a hidden system notice (only visible seqs are [1, 5]), afterSeq=2 still anchors after seq=1!
  const withHiddenMid = bucketUnreportedTurns([1, 5], ordered, false);
  assert.deepEqual(withHiddenMid.leading.map((x) => x.id), ["s1:m0"]);
  assert.deepEqual(withHiddenMid.afterRow.get(0)?.map((x) => x.id), ["s1:m1"]);
  assert.equal(withHiddenMid.afterRow.get(1), undefined);

  // Empty visible rows (e.g. only hidden system notices) still display unreported turn cards.
  const emptyRows = bucketUnreportedTurns([], ordered, false);
  assert.deepEqual(emptyRows.leading.map((x) => x.id), ["s1:m0", "s1:m1"]);

  // Windowed list with canLoadOlder=true does not surface pre-window cards prematurely.
  const windowed = bucketUnreportedTurns([5, 8], ordered, true);
  assert.deepEqual(windowed.leading, []);
  assert.equal(windowed.afterRow.size, 0);

  // S1: card anchored on hidden system msg seq=101 in the loaded page (first visible seq=105, hasMore=true)
  // must render before seq=105, while older unloaded seq=50 stays deferred until older page loads.
  const tHiddenSys = { ...t1, id: "s1:sys101", afterSeq: 101 };
  const tUnloaded = { ...t0, id: "s1:old50", afterSeq: 50 };
  const hiddenLead = bucketUnreportedTurns([105, 110], [tUnloaded, tHiddenSys], true, 101);
  assert.deepEqual(hiddenLead.leading.map((x) => x.id), ["s1:sys101"]);
  assert.equal(hiddenLead.afterRow.size, 0);
});
