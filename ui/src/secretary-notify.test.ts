import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  createSecretaryReplyDeduper,
  evaluateSecretaryNotifyDecision,
  formatSecretaryNotificationBody,
  formatSecretaryNotificationTitle,
  type SecretaryNotifyPreferences,
  type SecretaryReplyCompletedPayload,
  type WindowFocusStateSnapshot,
} from "./secretary-notify.js";

describe("Item 7 (UX-SECRETARY-NOTIFY): anti-disturbance matrix, legacy defaults, dedupe & Markdown summary", () => {
  it("defaults all 4 missing legacy preference fields to true and respects explicit false", () => {
    const payload: SecretaryReplyCompletedPayload = {
      secretaryId: "sec-1",
      messageId: "m-1",
      seq: 1,
      text: "已完成整理。",
      autoPatrolRoutine: false,
    };
    const unfocused: WindowFocusStateSnapshot = { focused: false, visible: true, viewVisible: true };

    // Legacy config missing all 4 fields -> both sound and notification enabled.
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload,
        preferences: {},
        focusState: unfocused,
        activeSection: "chat",
        selectedSecretaryId: "sec-1",
      }),
      { playSound: true, sendNotification: true },
    );

    // Explicit false disables each channel independently or both together.
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload,
        preferences: { secretaryCompleteSound: false, secretaryCompleteNotification: true },
        focusState: unfocused,
        activeSection: "chat",
        selectedSecretaryId: "sec-1",
      }),
      { playSound: false, sendNotification: true },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload,
        preferences: { secretaryCompleteSound: true, secretaryCompleteNotification: false },
        focusState: unfocused,
        activeSection: "chat",
        selectedSecretaryId: "sec-1",
      }),
      { playSound: true, sendNotification: false },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload,
        preferences: { secretaryCompleteSound: false, secretaryCompleteNotification: false },
        focusState: unfocused,
        activeSection: "chat",
        selectedSecretaryId: "sec-1",
      }),
      { playSound: false, sendNotification: false, skipReason: "disabled" },
    );
  });

  it("enforces full (focus x view x reply-kind x anti-disturb toggles) matrix", () => {
    const focusSameSec: WindowFocusStateSnapshot = { focused: true, visible: true, viewVisible: true };
    const focusOtherPage: WindowFocusStateSnapshot = { focused: true, visible: true, viewVisible: false };
    const windowBlurred: WindowFocusStateSnapshot = { focused: false, visible: true, viewVisible: true };

    const normalReply: SecretaryReplyCompletedPayload = {
      secretaryId: "sec-a",
      text: "任务已完成",
      autoPatrolRoutine: false,
    };
    const routinePatrol: SecretaryReplyCompletedPayload = {
      secretaryId: "sec-a",
      text: "巡检正常：2 个项目组均运行健康。",
      autoPatrolRoutine: true,
    };
    const blockedPatrol: SecretaryReplyCompletedPayload = {
      secretaryId: "sec-a",
      text: "阻塞告警：组 A 编译失败需拍板。",
      autoPatrolRoutine: false,
    };

    const allOn: SecretaryNotifyPreferences = {
      secretaryCompleteSound: true,
      secretaryCompleteNotification: true,
      secretaryNotifyOnlyWhenUnfocused: true,
      secretaryNotifySkipAutoPatrol: true,
    };

    // 1. Focused on SAME secretary chat -> suppressed when onlyWhenUnfocused=true; fires when false.
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: allOn,
        focusState: focusSameSec,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: false, sendNotification: false, skipReason: "focused-same-secretary" },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: { ...allOn, secretaryNotifyOnlyWhenUnfocused: false },
        focusState: focusSameSec,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: true, sendNotification: true },
    );

    // 2. Focused on ANOTHER group / another secretary / Settings / Market -> fires even when onlyWhenUnfocused=true!
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: allOn,
        focusState: focusSameSec,
        activeSection: "chat",
        selectedSecretaryId: "sec-b",
      }),
      { playSound: true, sendNotification: true },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: allOn,
        focusState: focusSameSec,
        activeSection: "chat",
        selectedSecretaryId: null,
      }),
      { playSound: true, sendNotification: true },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: allOn,
        focusState: focusOtherPage,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: true, sendNotification: true },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: allOn,
        focusState: focusSameSec,
        activeSection: "templates",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: true, sendNotification: true },
    );

    // 3. Window unfocused -> normal & blocked patrol fire; routine auto-patrol respects skipAutoPatrol toggle.
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: normalReply,
        preferences: allOn,
        focusState: windowBlurred,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: true, sendNotification: true },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: routinePatrol,
        preferences: allOn,
        focusState: windowBlurred,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: false, sendNotification: false, skipReason: "auto-patrol" },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: routinePatrol,
        preferences: { ...allOn, secretaryNotifySkipAutoPatrol: false },
        focusState: windowBlurred,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: true, sendNotification: true },
    );
    assert.deepEqual(
      evaluateSecretaryNotifyDecision({
        payload: blockedPatrol,
        preferences: allOn,
        focusState: windowBlurred,
        activeSection: "chat",
        selectedSecretaryId: "sec-a",
      }),
      { playSound: true, sendNotification: true },
    );
  });

  it("strips Markdown noise to a clean single-line summary and falls back cleanly for attachment-only replies", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        formatSecretaryNotificationBody("### **阶段汇报**：已完成 [PR #180](https://example.com) 的 `vortex` 验证\n第二行详情"),
        "阶段汇报：已完成 PR #180 的 vortex 验证",
      );
      assert.equal(
        formatSecretaryNotificationBody("```ts\nconst ok = true;\n```"),
        "const ok = true;",
      );
      assert.equal(formatSecretaryNotificationBody("   \n\n  "), "[图片/附件回复]");
      const longText = "一".repeat(120);
      const truncated = formatSecretaryNotificationBody(longText, 20);
      assert.equal(Array.from(truncated).length, 20);
      assert.ok(truncated.endsWith("…"));

      i18n.set("en");
      assert.equal(formatSecretaryNotificationBody(""), "[Image/Attachment reply]");
      assert.equal(formatSecretaryNotificationTitle("秘书\u2028猫猫\t\x00测试", "秘书"), "秘书 猫猫 测试");
      const emojiTitle = formatSecretaryNotificationTitle("🐱".repeat(60), "秘书");
      assert.ok(emojiTitle.length <= 80, `title UTF-16 length must stay <= 80, got ${emojiTitle.length}`);
      assert.ok(emojiTitle.endsWith("…"));
    } finally {
      i18n.set(prev);
    }
  });

  it("deduplicates repeated secretary reply events by messageId/seq within bounded LRU capacity", () => {
    const deduper = createSecretaryReplyDeduper(3);
    assert.equal(deduper.markIfNew({ secretaryId: "s1", messageId: "m1", seq: 1 }), true);
    assert.equal(deduper.markIfNew({ secretaryId: "s1", messageId: "m1", seq: 1 }), false);
    assert.equal(deduper.markIfNew({ secretaryId: "s1", seq: 2 }), true);
    assert.equal(deduper.markIfNew({ secretaryId: "s1", seq: 2 }), false);
    assert.equal(deduper.markIfNew({ secretaryId: "s2", messageId: "m1" }), true);
  });
});
