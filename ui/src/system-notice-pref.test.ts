import { test } from "node:test";
import * as assert from "node:assert/strict";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES,
  HIDE_SYSTEM_NOTICES_STORAGE_KEY,
  HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY,
  SYSTEM_NOTICE_HIDE_CATEGORIES,
  bucketUnreportedTurns,
  computeTailUnread,
  hideSystemNoticeCategory,
  isGroupSystemNotice,
  isGroupSystemNoticeHidden,
  isSecretarySystemNotice,
  isSecretarySystemNoticeHidden,
  readHideSystemNotices,
  readHiddenSystemNoticeCategories,
  resolveVisibleAnchorId,
  sameUnreportedTurns,
  setHideSystemNotices,
  setHiddenSystemNoticeCategories,
  subscribeHideSystemNotices,
  subscribeHiddenSystemNoticeCategories,
  toggleHiddenSystemNoticeCategory,
  writeHideSystemNotices,
  writeHiddenSystemNoticeCategories,
} from "./system-notice-pref.js";
import {
  buildHideSystemNoticesMenuItem,
  buildSystemNoticeHideAction,
  formatHiddenSystemNoticesSummary,
  GROUP_NOTICE_HIDE_CATEGORIES,
} from "./SystemNoticeToggle.js";
import {
  classifySecretarySystemNotice,
  formatLocalizedChannelDeliveryBody,
} from "./system-notice-tiers.js";

function createMemoryStorage() {
  const map = new Map<string, string>();
  let removeCalls = 0;
  return {
    get removeCalls() {
      return removeCalls;
    },
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, String(value));
    },
    removeItem(key: string): void {
      removeCalls += 1;
      map.delete(key);
    },
    clear(): void {
      map.clear();
    },
  };
}

test("hide-system-notices preference defaults to true and persists explicit false without rebound", () => {
  const storage = createMemoryStorage();

  // Null storage, throwing storage, and unset key all default to true.
  assert.equal(readHideSystemNotices(null), true);
  assert.equal(
    readHideSystemNotices({
      getItem() {
        throw new Error("storage blocked");
      },
    }),
    true,
  );
  assert.equal(readHideSystemNotices(storage), true);

  // Explicit false writes "0" (never removeItem) so subsequent reads / reloads stay false.
  writeHideSystemNotices(false, storage);
  assert.equal(storage.getItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY), "0");
  assert.equal(storage.removeCalls, 0);
  assert.equal(readHideSystemNotices(storage), false);

  // Legacy "false" string is also respected as false.
  storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, "false");
  assert.equal(readHideSystemNotices(storage), false);

  // Explicit true writes "1" and reads back true.
  writeHideSystemNotices(true, storage);
  assert.equal(storage.getItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY), "1");
  assert.equal(readHideSystemNotices(storage), true);

  // Legacy "true" string and empty / invalid values all fall back to default true.
  for (const raw of ["true", "", "yes", "2", "invalid"]) {
    storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, raw);
    assert.equal(readHideSystemNotices(storage), true, `expected ${JSON.stringify(raw)} to resolve to true`);
  }

  // Null / throwing setItem is safely ignored.
  assert.doesNotThrow(() => writeHideSystemNotices(false, null));
  assert.doesNotThrow(() =>
    writeHideSystemNotices(false, {
      setItem() {
        throw new Error("quota exceeded");
      },
    }),
  );
});

test("hide-system-notices syncs across subscribers and cross-window storage events including clear", () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const storage = createMemoryStorage();
  const storageHandlers: Array<(event: { key: string | null }) => void> = [];
  (globalThis as { window?: unknown }).window = {
    localStorage: storage,
    addEventListener(type: string, handler: (event: { key: string | null }) => void) {
      if (type === "storage") storageHandlers.push(handler);
    },
  };

  const received: boolean[] = [];
  const unsubscribe = subscribeHideSystemNotices((hidden) => {
    received.push(hidden);
  });

  try {
    assert.equal(readHideSystemNotices(), true);

    setHideSystemNotices(false);
    assert.equal(storage.getItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY), "0");
    assert.deepEqual(received, [false]);

    setHideSystemNotices(true);
    assert.equal(storage.getItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY), "1");
    assert.deepEqual(received, [false, true]);

    // Simulated update from another window: set "0" -> notifies false.
    storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, "0");
    for (const fn of storageHandlers) fn({ key: HIDE_SYSTEM_NOTICES_STORAGE_KEY });
    assert.deepEqual(received, [false, true, false]);

    // Unrelated storage key is ignored.
    for (const fn of storageHandlers) fn({ key: "unrelated.key" });
    assert.deepEqual(received, [false, true, false]);

    // Storage clear (event.key === null) restores default true.
    storage.clear();
    for (const fn of storageHandlers) fn({ key: null });
    assert.deepEqual(received, [false, true, false, true]);
  } finally {
    unsubscribe();
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test("hide-system-notices shared menu item exposes checked state, hidden count, and bilingual copy", () => {
  const prevLocale = i18n.get();
  let toggled = 0;
  try {
    i18n.set("zh-CN");
    const checkedZh = buildHideSystemNoticesMenuItem(true, 3, () => {
      toggled += 1;
    }, { separatorBefore: true });
    assert.equal(checkedZh.id, "toggle-sys");
    assert.equal(checkedZh.checked, true);
    assert.equal(checkedZh.separatorBefore, true);
    assert.equal(checkedZh.label, "隐藏系统提示");
    assert.equal(checkedZh.description, "当前已隐藏 3 条系统提示");
    checkedZh.onSelect();
    assert.equal(toggled, 1);

    const checkedZeroZh = buildHideSystemNoticesMenuItem(true, 0, () => undefined);
    assert.equal(checkedZeroZh.checked, true);
    assert.equal(checkedZeroZh.description, undefined);

    const uncheckedZh = buildHideSystemNoticesMenuItem(false, 3, () => undefined);
    assert.equal(uncheckedZh.checked, false);
    assert.equal(uncheckedZh.description, undefined);

    i18n.set("en");
    const checkedOneEn = buildHideSystemNoticesMenuItem(true, 1, () => undefined);
    assert.equal(checkedOneEn.label, "Hide system notices");
    assert.equal(checkedOneEn.description, "1 system notice is currently hidden");
    assert.equal(formatHiddenSystemNoticesSummary(3), "3 system notices are currently hidden");
    assert.equal(/[\u4e00-\u9fff]/.test(String(checkedOneEn.label)), false);
    assert.equal(/[\u4e00-\u9fff]/.test(String(checkedOneEn.description)), false);
  } finally {
    i18n.set(prevLocale);
  }
});

test("secretary hide predicate uses noise whitelist and preserves action receipts, group replies, escalations, and approvals", () => {
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "patrol", text: "巡检正常" }), true);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "scheduled-task", text: "每日 17:40 汇总进展" }), true);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "quota-alert", text: "低额度" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "channel-delivery-failed", text: "回推失败" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "turn-failed", text: "回合执行失败" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "action-result", text: "执行回执" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", text: "定时巡检：[{\"id\":\"ws\"}]" }), true);

  assert.equal(isSecretarySystemNotice({ role: "system", kind: "group-reply", text: "成员真实回复" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "escalation", text: "超时空闲升级" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "team-plan", text: "组队方案" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "recovery", text: "重启交接" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", kind: "unknown-kind", text: "未知提示" }), false);
  assert.equal(isSecretarySystemNotice({ role: "system", text: "普通无 kind 系统消息" }), false);
  assert.equal(isSecretarySystemNotice({ role: "user", kind: "chat", text: "用户消息" }), false);
  assert.equal(isSecretarySystemNotice({ role: "secretary", kind: "escalation", text: "需您关注" }), false);

  // Project group chat: only low-noise Tier 1 (scheduled wake / Level-1 routine idle) is hideable;
  // Tier 2/3/4 and unknown system notices remain visible.
  assert.equal(isGroupSystemNotice({ from: "system", text: "定时巡检唤醒 · 核对进展" }), true);
  assert.equal(isGroupSystemNotice({ from: "system", text: "【Hikoo 定时任务】巡检状态" }), true);
  assert.equal(isGroupSystemNotice({ from: "system", text: "空闲提醒 · 泳道空闲 15 分钟", xIdleWatch: { level: 1, idleMinutes: 15 } }), true);
  assert.equal(isGroupSystemNotice({ from: "system", text: "已自动切换至备选身份 猫猫（Carbon） 续跑" }), false);
  assert.equal(isGroupSystemNotice({ from: "system", text: "超时空闲提醒 · 严重停滞", xIdleWatch: { level: 2, idleMinutes: 30 } }), false);
  assert.equal(isGroupSystemNotice({ from: "system", text: "写入路径被工作区沙箱拦截 SANDBOX_WRITE_DENIED" }), false);
  assert.equal(isGroupSystemNotice({ from: "system", text: "用户已拒绝权限申请" }), false);
  assert.equal(isGroupSystemNotice({ from: "system" }), false);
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

test("category-based system notice preference migrates legacy boolean values cleanly and syncs cross-window", () => {
  const storage = createMemoryStorage();

  // Default with empty storage hides only routine.
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), ["routine"]);

  // Legacy "0" / "false" migrates to [] (show all).
  storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, "0");
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), []);
  storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, "false");
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), []);

  // Legacy "1" migrates to ["routine"].
  storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, "1");
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), ["routine"]);

  // Explicit new key [] overrides legacy "1" without rebounding.
  storage.setItem(HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY, "[]");
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), []);

  // Malformed new key falls back smoothly to legacy boolean.
  storage.setItem(HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY, "{broken");
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), ["routine"]);

  // Write normalizes duplicates, drops unknown keys, and preserves canonical order.
  const written = writeHiddenSystemNoticeCategories(
    ["collab", "routine", "collab", "channel-delivery"],
    storage,
  );
  assert.deepEqual(written, ["routine", "channel-delivery", "collab"]);
  assert.deepEqual(readHiddenSystemNoticeCategories(storage), ["routine", "channel-delivery", "collab"]);

  // Live toggle/hide + cross-window storage event sync.
  const prevWindow = (globalThis as { window?: unknown }).window;
  const winStorage = createMemoryStorage();
  const handlers: Array<(event: { key: string | null }) => void> = [];
  (globalThis as { window?: unknown }).window = {
    localStorage: winStorage,
    addEventListener(type: string, fn: (event: { key: string | null }) => void) {
      if (type === "storage") handlers.push(fn);
    },
  };
  const updates: string[][] = [];
  const off = subscribeHiddenSystemNoticeCategories((cats) => updates.push(cats));
  try {
    assert.deepEqual(hideSystemNoticeCategory("channel-delivery"), ["routine", "channel-delivery"]);
    assert.deepEqual(toggleHiddenSystemNoticeCategory("routine"), ["channel-delivery"]);
    assert.deepEqual(setHiddenSystemNoticeCategories([]), []);
    winStorage.setItem(HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY, JSON.stringify(["handoff"]));
    for (const fn of handlers) fn({ key: HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY });
    assert.deepEqual(updates, [
      ["routine", "channel-delivery"],
      ["channel-delivery"],
      [],
      ["handoff"],
    ]);
  } finally {
    off();
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test("category hiding filters only the 4 hideable categories and never hides approvals, blocking errors, generic notices, or real chat", () => {
  const allHidden = new Set(SYSTEM_NOTICE_HIDE_CATEGORIES);

  // Default hidden ["routine"] keeps channel-delivery, handoff, and collab visible.
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "patrol", text: "巡检正常" }, DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES), true);
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "channel-delivery-failed", text: "微信 2 小时回复窗口已失效" }, DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES), false);
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "recovery", text: "会话已换代" }, DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES), false);
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "action-result", text: "自动执行回执" }, DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES), false);

  // Enabling each category hides its matching notices.
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "channel-delivery-failed", text: "微信 2 小时回复窗口已失效" }, ["channel-delivery"]), true);
  // BULL-6: structured channel-delivery-warning classifies as Tier 3 warn & maps to channel-delivery
  const warnClass = classifySecretarySystemNotice({ role: "system", kind: "channel-delivery-warning", text: "Slack 附件分享提示" });
  assert.equal(warnClass?.tier, 3);
  assert.equal(warnClass?.variant, "warn");
  assert.equal(warnClass?.subtype, "channel-delivery-warning");
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "channel-delivery-warning", text: "Slack 附件分享提示" }, ["channel-delivery"]), true);
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "channel-delivery-warning", text: "Slack 附件分享提示" }, DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES), false);
  // BULL-7: structured recovery auto-restore notice hides under handoff
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "recovery", text: "小安 的原身份 dragon 额度已恢复健康，已自动切回原身份。" }, ["handoff"]), true);
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "recovery", text: "会话已换代" }, ["handoff"]), true);
  assert.equal(isSecretarySystemNoticeHidden({ role: "system", kind: "action-result", text: "自动执行回执" }, ["collab"]), true);
  assert.equal(isGroupSystemNoticeHidden({ from: "system", text: "已自动切换至备选身份 猫猫" }, ["handoff"]), true);
  assert.equal(isGroupSystemNoticeHidden({ from: "system", text: "项目进度已完成，成员均已停机，项目组已自动收口。" }, ["collab"]), true);
  // BEAR-5: fabricated non-existent group strings must NOT be matched as hideable collab, and group toggle omits channel-delivery
  assert.equal(isGroupSystemNoticeHidden({ from: "system", text: "成员小猫已更新工作区权限" }, ["collab"]), false);
  assert.deepEqual(GROUP_NOTICE_HIDE_CATEGORIES, ["routine", "handoff", "collab"]);

  // Negative invariants: even with ALL 4 categories hidden, critical/approval/unknown/real messages stay visible!
  const neverHideSecretary = [
    { role: "system", kind: "action-result", text: "已批准", actionResult: { workspaceId: "ws", groupName: "G", status: "approved" as const } },
    { role: "system", kind: "action-result", text: "执行失败", actionResult: { workspaceId: "ws", groupName: "G", status: "failed" as const } },
    { role: "system", kind: "action-result", text: "已拒绝", actionResult: { workspaceId: "ws", groupName: "G", status: "rejected" as const } },
    { role: "system", kind: "team-plan", text: "组队方案" },
    { role: "system", kind: "group-reply", text: "成员回复" },
    { role: "system", kind: "turn-failed", text: "回合失败" },
    { role: "system", kind: "escalation", text: "超时升级" },
    { role: "system", kind: "quota-alert", text: "额度耗尽", quotaAlert: { level: "exhausted" as const, scope: "harness" as const, scopeId: "h", windowKey: "primary" } },
    { role: "system", kind: "unknown-future", text: "未知系统通知" },
    { role: "user", text: "你好" },
    { role: "secretary", text: "收到" },
  ];
  for (const msg of neverHideSecretary) {
    assert.equal(isSecretarySystemNoticeHidden(msg, allHidden), false, `must never hide secretary msg: ${JSON.stringify(msg)}`);
  }

  const neverHideGroup = [
    { from: "system", text: "写入路径被工作区沙箱拦截 SANDBOX_WRITE_DENIED" },
    { from: "system", text: "消息未能送达（目标不可用）" },
    { from: "system", text: "超时空闲提醒 · 泳道受阻", xIdleWatch: { level: 2, idleMinutes: 30 } },
    { from: "system", text: "用户已拒绝权限申请" },
    { from: "system", text: "用户已批准权限申请" },
    { from: "system", text: "组队方案：新增前端席位已生效" },
    { from: "system", text: "未命中的未来新型系统通知" },
    { from: "user", text: "开工" },
    { from: "lead", text: "收到" },
  ];
  for (const msg of neverHideGroup) {
    assert.equal(isGroupSystemNoticeHidden(msg, allHidden), false, `must never hide group msg: ${JSON.stringify(msg)}`);
  }

  // Quick hide action helper returns localized ZH/EN labels for hideable categories and undefined for null.
  const prevLocale = i18n.get();
  try {
    i18n.set("zh-CN");
    const zhAct = buildSystemNoticeHideAction("channel-delivery", () => undefined);
    assert.equal(zhAct?.label, "隐藏此类提示");
    assert.match(zhAct?.title ?? "", /外部渠道回推告警/);
    assert.equal(buildSystemNoticeHideAction(null, () => undefined), undefined);

    i18n.set("en");
    const enAct = buildSystemNoticeHideAction("channel-delivery", () => undefined);
    assert.equal(enAct?.label, "Hide this type");
    assert.match(enAct?.title ?? "", /Channel delivery alerts/);
    assert.equal(/[\u4e00-\u9fff]/.test(`${enAct?.label ?? ""} ${enAct?.title ?? ""}`), false);

    // BULL-10: structured channelDelivery localizes WeChat 2h & session-expired guidance cleanly in EN without CJK leak
    const enWindow = formatLocalizedChannelDeliveryBody({
      text: "旧中文兜底文案",
      channelDelivery: { code: "WECHAT_REPLY_WINDOW_EXPIRED", channelName: "WeChat", accountLabel: "ops", muted: true },
    });
    assert.match(enWindow, /Reply window expired/);
    assert.match(enWindow, /WeChat · ops/);
    assert.equal(/[\u4e00-\u9fff]/.test(enWindow), false, `EN WeChat guidance must not leak CJK: ${enWindow}`);

    const enSession = formatLocalizedChannelDeliveryBody({
      text: "旧中文登录过期",
      channelDelivery: { code: "WECHAT_SESSION_EXPIRED", channelName: "微信", muted: true },
    });
    assert.match(enSession, /Sign-in expired/);
    assert.match(enSession, /WeChat/);
    assert.equal(/[\u4e00-\u9fff]/.test(enSession), false, `EN session guidance must not leak CJK: ${enSession}`);

    // Unverified / partial-delivery / warning payloads without code & muted keep original text verbatim
    assert.equal(
      formatLocalizedChannelDeliveryBody({
        text: "Slack · attachment warning",
        channelDelivery: { channelName: "Slack", reason: "Slack · attachment warning", muted: false },
      }),
      "Slack · attachment warning",
    );

    // ZH localizes "WeChat" channel label naturally
    i18n.set("zh-CN");
    const zhWindow = formatLocalizedChannelDeliveryBody({
      text: "fallback",
      channelDelivery: { code: "WECHAT_REPLY_WINDOW_EXPIRED", channelName: "WeChat", accountLabel: "ops", muted: true },
    });
    assert.match(zhWindow, /「微信 · ops」超过 2 小时/);

    // Legacy message without structured channelDelivery keeps original text verbatim
    assert.equal(formatLocalizedChannelDeliveryBody({ text: "Legacy notice" }), "Legacy notice");
  } finally {
    i18n.set(prevLocale);
  }
});
