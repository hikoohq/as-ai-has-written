import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  classifyGroupSystemNotice,
  classifySecretarySystemNotice,
  isInterruptedSecretaryTurnNotice,
  LEGACY_INTERRUPTED_TURN_TEXT,
  segmentGroupTimelineItems,
  segmentSecretaryTimelineItems,
  summarizeActionBatchCategories,
} from "./system-notice-tiers.js";
import type { SecretaryMessage } from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = existsSync(join(HERE, "App.tsx"))
  ? HERE
  : resolve(HERE, "../../../ui/src");

const CJK_RE = /[\u4e00-\u9fff]/;

function makeSecMsg(
  seq: number,
  overrides: Partial<SecretaryMessage> = {},
): SecretaryMessage {
  return {
    id: `m-${seq}`,
    seq,
    ts: `2026-12-23T09:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    role: "system",
    text: `notice ${seq}`,
    ...overrides,
  };
}

const dayOf = (ts: string) => ts.slice(0, 10);

describe("v0.1.6 4-Tier System Notice Classification, Auto-Folding & Failure Breakout", () => {
  it("classifies all 10 secretary system notice types accurately across tiers 1-4", () => {
    // 1a. Auto-executed action-result (status undefined) -> Tier 1 foldable
    const autoAct = classifySecretarySystemNotice({
      role: "system",
      kind: "action-result",
      text: "「测试组」创建项目组 已完成",
      actionResult: { workspaceId: "ws-1", groupName: "测试组" },
    });
    assert.deepEqual(autoAct, {
      tier: 1,
      variant: "auto-action",
      subtype: "action-auto",
      foldGroup: "auto-action",
      lowNoiseHideable: false,
      neverFold: false,
    });

    // 1b. Manually approved action-result (explicit status === "approved") -> Tier 1 standalone green badge, NOT folded with auto
    const manualAct = classifySecretarySystemNotice({
      role: "system",
      kind: "action-result",
      text: "「测试组」发群消息 已发送",
      actionResult: { workspaceId: "ws-1", groupName: "测试组", status: "approved" },
    });
    assert.equal(manualAct?.tier, 1);
    assert.equal(manualAct?.variant, "manual-action");
    assert.equal(manualAct?.foldGroup, null);
    assert.equal(manualAct?.lowNoiseHideable, false);

    // 1c. Failed action-result (explicit status OR failure text keyword) -> Tier 3 vermilion, NEVER folded
    for (const failedMsg of [
      { role: "system" as const, kind: "action-result" as const, text: "「网关」测试连通性", actionResult: { workspaceId: "", groupName: "网关", status: "failed" as const } },
      { role: "system" as const, kind: "action-result" as const, text: "「工作区」更新沙箱配置 执行失败" },
      { role: "system" as const, kind: "action-result" as const, text: "秘书会话未能恢复。请重试。" },
    ]) {
      const res = classifySecretarySystemNotice(failedMsg);
      assert.equal(res?.tier, 3);
      assert.equal(res?.variant, "error");
      assert.equal(res?.foldGroup, null);
      assert.equal(res?.neverFold, true);
      assert.equal(res?.lowNoiseHideable, false);
    }

    // 1d. Rejected action-result -> Tier 4 dashed quiet strip
    const rejAct = classifySecretarySystemNotice({
      role: "system",
      kind: "action-result",
      text: "「旧工作区」删除工作区 已拒绝",
      actionResult: { workspaceId: "ws-old", groupName: "旧工作区", status: "rejected" },
    });
    assert.equal(rejAct?.tier, 4);
    assert.equal(rejAct?.variant, "rejected");
    assert.equal(rejAct?.lowNoiseHideable, false);

    // 2. Patrol (kind="patrol" & legacy patrol JSON) -> Tier 1 low-noise hideable
    assert.equal(classifySecretarySystemNotice({ role: "system", kind: "patrol", text: "巡检正常" })?.lowNoiseHideable, true);
    const legacyPatrol = classifySecretarySystemNotice({ role: "system", text: '定时巡检：[{"id":"ws"}]' });
    assert.equal(legacyPatrol?.tier, 1);
    assert.equal(legacyPatrol?.variant, "patrol");
    assert.equal(legacyPatrol?.lowNoiseHideable, true);

    // 3. Scheduled task (newly covered) -> Tier 1 low-noise hideable
    const sched = classifySecretarySystemNotice({ role: "system", kind: "scheduled-task", text: "每日 17:40 汇总进展" });
    assert.equal(sched?.tier, 1);
    assert.equal(sched?.variant, "scheduled-task");
    assert.equal(sched?.foldGroup, "scheduled-task");
    assert.equal(sched?.lowNoiseHideable, true);

    // 4-6. Tier 2 Collab & Handoff cards
    assert.equal(classifySecretarySystemNotice({ role: "system", kind: "group-reply", text: "进展同步" })?.variant, "collab");
    assert.equal(classifySecretarySystemNotice({ role: "system", kind: "team-plan", text: "9 席方案" })?.variant, "collab");
    const boundaryNotice = classifySecretarySystemNotice({
      role: "system",
      kind: "boundary-approval",
      text: "项目组「研发组」的「后端」申请调整访问范围。",
    });
    assert.deepEqual(boundaryNotice, {
      tier: 2,
      variant: "collab",
      subtype: "boundary-approval",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
    });
    assert.equal(
      classifySecretarySystemNotice({ role: "system", text: "项目组「研发组」的组长提交了 4 人组队方案" })?.subtype,
      "team-plan",
    );
    assert.equal(classifySecretarySystemNotice({ role: "system", kind: "recovery", text: "应用已重启" })?.variant, "handoff");
    assert.equal(classifySecretarySystemNotice({ role: "system", text: "/handoff 已完成交接" })?.variant, "handoff");

    // Task 5: user-initiated turn interruption (new kind + legacy turn-failed with exact text) -> Tier 4 neutral quiet strip
    for (const interrupted of [
      { role: "system" as const, kind: "turn-interrupted", text: LEGACY_INTERRUPTED_TURN_TEXT },
      { role: "system" as const, kind: "turn-failed", text: LEGACY_INTERRUPTED_TURN_TEXT },
      { role: "system" as const, kind: "turn-failed", text: `  ${LEGACY_INTERRUPTED_TURN_TEXT}\n` },
    ]) {
      assert.equal(isInterruptedSecretaryTurnNotice(interrupted), true);
      assert.deepEqual(classifySecretarySystemNotice(interrupted), {
        tier: 4,
        variant: "rejected",
        subtype: "turn-interrupted",
        foldGroup: null,
        lowNoiseHideable: false,
        neverFold: false,
      });
    }

    // 7-10. Tier 3 Alerts (real turn-failed, channel-delivery-failed, escalation, quota-alert low/exhausted)
    assert.equal(isInterruptedSecretaryTurnNotice({ kind: "turn-failed", text: "上游断连" }), false);
    const turnFailed = classifySecretarySystemNotice({ role: "system", kind: "turn-failed", text: "上游断连" });
    assert.equal(turnFailed?.tier, 3);
    assert.equal(turnFailed?.variant, "error");
    assert.equal(turnFailed?.neverFold, true);
    assert.equal(turnFailed?.lowNoiseHideable, false);

    assert.equal(classifySecretarySystemNotice({ role: "system", kind: "channel-delivery-failed", text: "HTTP 401" })?.variant, "error");
    assert.equal(classifySecretarySystemNotice({ role: "system", kind: "escalation", text: "超时空闲 30 分钟" })?.variant, "warn");
    assert.equal(
      classifySecretarySystemNotice({
        role: "system",
        kind: "quota-alert",
        text: "低额度",
        quotaAlert: { scope: "harness", scopeId: "h", scopeName: "H", level: "low", windowKey: "5h", usedPercent: 90 },
      })?.variant,
      "warn",
    );
    assert.equal(
      classifySecretarySystemNotice({
        role: "system",
        kind: "quota-alert",
        text: "耗尽",
        quotaAlert: { scope: "harness", scopeId: "h", scopeName: "H", level: "exhausted", windowKey: "5h", usedPercent: 100 },
      })?.variant,
      "error",
    );

    // Non-system role returns null
    assert.equal(classifySecretarySystemNotice({ role: "user", text: "hi" }), null);
    assert.equal(classifySecretarySystemNotice({ role: "secretary", kind: "escalation", text: "需您关注" }), null);
  });

  it("enforces folding thresholds, isolates manual approvals, and splits batches to expose failures at index 5, first, last, and consecutive", () => {
    // 1. Single auto-action must NOT create a redundant fold header
    const single = segmentSecretaryTimelineItems(
      [makeSecMsg(1, { kind: "action-result", text: "「组A」查询状态 已完成" })],
      dayOf,
    );
    assert.equal(single.length, 1);
    assert.equal(single[0].type, "system-notice");

    // 2. 8 consecutive same-day auto-actions fold into 1 batch, while an adjacent manual approval stays standalone
    const eightAuto = Array.from({ length: 8 }, (_, idx) =>
      makeSecMsg(10 + idx, {
        kind: "action-result",
        text: idx < 2 ? "「组」创建项目组 已完成" : "「组」查询状态 已完成",
        actionResult: { workspaceId: "ws-1", groupName: "组" },
      }),
    );
    const manual = makeSecMsg(18, {
      kind: "action-result",
      text: "「组」发群消息 已发送",
      actionResult: { workspaceId: "ws-1", groupName: "组", status: "approved" },
    });
    const segmentedWithManual = segmentSecretaryTimelineItems([...eightAuto, manual], dayOf);
    assert.equal(segmentedWithManual.length, 2);
    assert.equal(segmentedWithManual[0].type, "action-batch");
    if (segmentedWithManual[0].type === "action-batch") {
      assert.equal(segmentedWithManual[0].items.length, 8);
      assert.equal(segmentedWithManual[0].key, "auto-action:m-10");
    }
    assert.equal(segmentedWithManual[1].type, "system-notice");
    if (segmentedWithManual[1].type === "system-notice") {
      assert.equal(segmentedWithManual[1].classification.variant, "manual-action");
    }

    // 3. Cross-day auto-actions do NOT merge across natural day boundaries
    const crossDay = segmentSecretaryTimelineItems(
      [
        makeSecMsg(20, { kind: "action-result", ts: "2026-12-22T23:59:00.000Z", text: "「组」查状态" }),
        makeSecMsg(21, { kind: "action-result", ts: "2026-12-23T00:01:00.000Z", text: "「组」查状态" }),
      ],
      dayOf,
    );
    assert.equal(crossDay.length, 2);
    assert.equal(crossDay[0].type, "system-notice");
    assert.equal(crossDay[1].type, "system-notice");

    // 4. Mandatory counterexample: 5th of 8 action-results fails (explicit status="failed" AND text-inferred "执行失败")
    // Must strictly output: [action-batch(4)] -> [Tier 3 error card(#5)] -> [action-batch(3)]
    for (const failVariant of [
      makeSecMsg(34, {
        kind: "action-result",
        text: "「release-qa」更新工作区策略",
        actionResult: { workspaceId: "ws-qa", groupName: "release-qa", status: "failed" },
      }),
      makeSecMsg(34, {
        kind: "action-result",
        text: "「release-qa」更新工作区策略 执行失败：SANDBOX_WRITE_DENIED",
      }),
    ]) {
      const mixed8 = [
        ...Array.from({ length: 4 }, (_, i) => makeSecMsg(30 + i, { kind: "action-result", text: `自动操作 ${i + 1}` })),
        failVariant,
        ...Array.from({ length: 3 }, (_, i) => makeSecMsg(35 + i, { kind: "action-result", text: `自动操作 ${i + 6}` })),
      ];
      const out = segmentSecretaryTimelineItems(mixed8, dayOf);
      assert.equal(out.length, 3);
      assert.equal(out[0].type, "action-batch");
      assert.equal(out[0].type === "action-batch" ? out[0].items.length : -1, 4);
      assert.equal(out[1].type, "system-notice");
      if (out[1].type === "system-notice") {
        assert.equal(out[1].msg.seq, 34);
        assert.equal(out[1].classification.tier, 3);
        assert.equal(out[1].classification.variant, "error");
        assert.equal(out[1].classification.neverFold, true);
      }
      assert.equal(out[2].type, "action-batch");
      assert.equal(out[2].type === "action-batch" ? out[2].items.length : -1, 3);
    }

    // 5. First failure, last failure, and consecutive failures all render exposed individually
    const edgeFails = [
      makeSecMsg(40, { kind: "action-result", text: "首条执行失败" }),
      makeSecMsg(41, { kind: "action-result", text: "正常操作 A" }),
      makeSecMsg(42, { kind: "action-result", text: "正常操作 B" }),
      makeSecMsg(43, { kind: "action-result", text: "连败 1", actionResult: { workspaceId: "", groupName: "G", status: "failed" } }),
      makeSecMsg(44, { kind: "action-result", text: "连败 2", actionResult: { workspaceId: "", groupName: "G", status: "failed" } }),
    ];
    const edgeOut = segmentSecretaryTimelineItems(edgeFails, dayOf);
    assert.deepEqual(
      edgeOut.map((item) =>
        item.type === "action-batch"
          ? `batch:${item.items.length}`
          : item.type === "system-notice"
            ? `tier${item.classification.tier}:${item.msg.seq}`
            : item.type,
      ),
      ["tier3:40", "batch:2", "tier3:43", "tier3:44"],
    );
  });

  it("classifies all 5 project group system notice categories (G1-G5b) and folds only low-noise Tier 1 rows", () => {
    // G1: scheduled wake / scheduled task (delivery hint or template)
    const g1ByDelivery = classifyGroupSystemNotice(
      { from: "system", text: "例行推进检查" },
      [{ reason: "SCHEDULED_TASK", status: "delivered" }],
    );
    assert.equal(g1ByDelivery?.tier, 1);
    assert.equal(g1ByDelivery?.subtype, "scheduled-wake");
    assert.equal(g1ByDelivery?.lowNoiseHideable, true);

    const g1ByText = classifyGroupSystemNotice({ from: "system", text: "定时巡检唤醒 · 请 @lead 核对进度" });
    assert.equal(g1ByText?.tier, 1);
    assert.equal(g1ByText?.lowNoiseHideable, true);

    // G2: Level-1 routine idle reminder
    const g2ByField = classifyGroupSystemNotice({ from: "system", text: "空闲提醒", xIdleWatch: { level: 1, idleMinutes: 15 } });
    assert.equal(g2ByField?.tier, 1);
    assert.equal(g2ByField?.variant, "idle-routine");
    assert.equal(g2ByField?.lowNoiseHideable, true);

    // G3: fallback switch / origin restore / session rotation (excluding no-fallback halt)
    for (const text of [
      "架构圣女 额度耗尽，已自动切换至备选身份 猫猫（Carbon） 续跑",
      "原身份 架构圣女 已恢复，已自动切回原身份",
      "成员会话已换代 · 已生成交接上下文",
    ]) {
      const g3 = classifyGroupSystemNotice({ from: "system", text });
      assert.equal(g3?.tier, 2, text);
      assert.equal(g3?.variant, "handoff", text);
      assert.equal(g3?.lowNoiseHideable, false, text);
    }
    const g3ByDelivery = classifyGroupSystemNotice(
      { from: "system", text: "继续当前任务" },
      [{ reason: "AUTO_ROTATE_HANDOFF", status: "delivered" }],
    );
    assert.equal(g3ByDelivery?.tier, 2);
    assert.equal(g3ByDelivery?.variant, "handoff");

    // G4: auto-close / lifecycle / collab & unknown fallback
    for (const text of [
      "项目组已自动收口并暂停闲置成员",
      "组队方案：新增前端席位已生效",
      "用户已批准权限申请",
      "未命中的未来新型系统通知",
    ]) {
      const g4 = classifyGroupSystemNotice({ from: "system", text });
      assert.equal(g4?.tier, 2, text);
      assert.equal(g4?.variant, "collab", text);
      assert.equal(g4?.lowNoiseHideable, false, text);
    }

    // G5a warn: L2 stall / lag
    const g5Warn = classifyGroupSystemNotice({ from: "system", text: "超时空闲提醒 · 泳道受阻", xIdleWatch: { level: 2, idleMinutes: 30 } });
    assert.equal(g5Warn?.tier, 3);
    assert.equal(g5Warn?.variant, "warn");
    assert.equal(g5Warn?.neverFold, true);
    assert.equal(g5Warn?.lowNoiseHideable, false);

    // G5a error: sandbox denial / delivery error / no-fallback halt
    const g5SandboxByDelivery = classifyGroupSystemNotice(
      { from: "system", text: "执行受限" },
      [{ status: "failed", xDeliveryError: { code: "SANDBOX_WRITE_DENIED", path: "/etc/hosts" } }],
    );
    assert.equal(g5SandboxByDelivery?.tier, 3);
    assert.equal(g5SandboxByDelivery?.variant, "error");
    assert.equal(g5SandboxByDelivery?.sandboxDenied, true);

    const g5NoFallback = classifyGroupSystemNotice({
      from: "system",
      text: "成员额度耗尽，暂无可用备选身份，已暂停运行",
    });
    assert.equal(g5NoFallback?.tier, 3);
    assert.equal(g5NoFallback?.variant, "error");

    // #172 W1-4c: scheduled task with unrecovered failed delivery elevates to Tier 3 error (neverFold, not lowNoiseHideable)
    const g5ScheduledFailed = classifyGroupSystemNotice(
      { from: "system", text: "【Hikoo 定时任务】请 @backend 巡检" },
      [{ to: "backend", reason: "SCHEDULED_TASK", status: "failed", xDeliveryError: { code: "MEMBER_DISABLED" } }],
    );
    assert.equal(g5ScheduledFailed?.tier, 3);
    assert.equal(g5ScheduledFailed?.variant, "error");
    assert.equal(g5ScheduledFailed?.subtype, "delivery-error");
    assert.equal(g5ScheduledFailed?.neverFold, true);
    assert.equal(g5ScheduledFailed?.lowNoiseHideable, false);
    assert.equal(g5ScheduledFailed?.sandboxDenied, false);

    // #172 W1-4c: bare status === "failed" without xDeliveryError also elevates scheduled wake to Tier 3
    const g5ScheduledBareFailed = classifyGroupSystemNotice(
      { from: "system", text: "定时巡检唤醒 · 例行检查" },
      [{ to: "lead", reason: "SCHEDULED_TASK", status: "failed" }],
    );
    assert.equal(g5ScheduledBareFailed?.tier, 3);
    assert.equal(g5ScheduledBareFailed?.variant, "error");
    assert.equal(g5ScheduledBareFailed?.neverFold, true);
    assert.equal(g5ScheduledBareFailed?.lowNoiseHideable, false);

    // #172 W1-4c: earlier failed delivery later recovered for the same target stays Tier 1
    const g1Recovered = classifyGroupSystemNotice(
      { from: "system", text: "【Hikoo 定时任务】请 @backend 巡检" },
      [
        { to: "backend", reason: "SCHEDULED_TASK", status: "failed", xDeliveryError: { code: "MEMBER_DISABLED" } },
        { to: "backend", reason: "SCHEDULED_TASK", status: "delivered" },
      ],
    );
    assert.equal(g1Recovered?.tier, 1);
    assert.equal(g1Recovered?.lowNoiseHideable, true);

    // G5b: rejected / cancelled boundary or team-plan (user & secretary deciders, with/without note,
    // including B13 notes mentioning sandbox/blocked/delivery keywords without actual SANDBOX_WRITE_DENIED delivery)
    for (const text of [
      "用户已拒绝权限申请",
      "@backend 用户已拒绝权限申请（超出范围），请在现有访问范围内调整方案。",
      "@backend 秘书已拒绝权限申请，请在现有访问范围内调整方案。",
      "@backend 秘书「秘书猫猫」已拒绝权限申请（路径不在工作区白名单），请在现有访问范围内调整方案。",
      "@lead 秘书「Ops」已拒绝权限申请（沙箱拒绝该目录写入），请在现有访问范围内调整方案。",
      "@lead 秘书「Ops」已拒绝权限申请（写入被拦截，请缩小范围），请在现有访问范围内调整方案。",
      "@lead 用户已拒绝权限申请（未能送达（模拟备注）），请在现有访问范围内调整方案。",
      "已取消边界权限申请 · 端口 9222",
      "组队方案已拒绝",
    ]) {
      const g5b = classifyGroupSystemNotice({ from: "system", text });
      assert.equal(g5b?.tier, 4, text);
      assert.equal(g5b?.variant, "rejected", text);
      assert.equal(g5b?.subtype, "boundary-rejected", text);
      assert.equal(g5b?.sandboxDenied, false, text);
      assert.equal(g5b?.lowNoiseHideable, false, text);
    }

    // Group timeline segmentation preserves regular rows and folds consecutive G1 wakes only
    const blocks = segmentGroupTimelineItems([
      { msg: { id: "u1", seq: 1, from: "user", text: "开工" }, day: "今天", showDay: true },
      { msg: { id: "s2", seq: 2, from: "system", text: "定时巡检唤醒 · 第 1 次" }, day: "今天", showDay: false },
      { msg: { id: "s3", seq: 3, from: "system", text: "定时巡检唤醒 · 第 2 次" }, day: "今天", showDay: false },
      { msg: { id: "s4", seq: 4, from: "system", text: "写入路径被工作区沙箱拦截 SANDBOX_WRITE_DENIED" }, day: "今天", showDay: false },
      { msg: { id: "m5", seq: 5, from: "lead", text: "收到" }, day: "今天", showDay: false },
    ]);
    assert.deepEqual(
      blocks.map((b) => (b.type === "system-batch" ? `batch:${b.foldGroup}:${b.items.length}` : `${b.type}:${b.maxSeq}`)),
      ["row:1", "batch:scheduled-wake:2", "system-single:4", "row:5"],
    );
  });

  it("provides clean bilingual zh-CN/en copy with zero Chinese leaks in English and passes CSS static gates", () => {
    const keys: Array<[string, Record<string, string | number> | undefined]> = [
      ["written.sn.viewDetail", undefined],
      ["written.sn.hideDetail", undefined],
      ["written.sn.subSummaryWrap", { text: "Create ×2" }],
      ["written.sn.autoFoldTitle", { count: 8 }],
      ["written.sn.scheduledFoldTitle", { count: 3 }],
      ["written.sn.genericSystem", undefined],
      ["written.sn.turnFailedTitle", undefined],
      ["written.sn.groupIdleFoldTitle", { count: 2 }],
      ["written.sn.groupWakeFoldTitle", { count: 2 }],
      ["written.sn.badge.manualApproved", undefined],
      ["written.sn.badge.scheduledTask", undefined],
      ["written.sn.badge.turnFailed", undefined],
      ["written.sn.badge.turnInterrupted", undefined],
      ["written.sn.badge.escalation", undefined],
      ["written.sn.badge.idleRoutine", undefined],
      ["written.sn.badge.sessionRotated", undefined],
      ["written.sn.badge.originRestored", undefined],
      ["written.sn.badge.autoFallback", undefined],
      ["written.sn.badge.autoClose", undefined],
      ["written.sn.badge.sandboxDenied", undefined],
      ["written.sn.badge.stalledWarn", undefined],
      ["written.sn.badge.noFallbackHalt", undefined],
      ["written.sn.badge.deliveryError", undefined],
      ["written.sn.badge.cancelled", undefined],
      ["written.sn.group.sessionRotated", undefined],
      ["written.sn.group.originRestored", undefined],
      ["written.sn.group.fallbackSwitch", undefined],
      ["written.sn.group.lifecycle", undefined],
      ["written.sn.group.collabNotice", undefined],
      ["written.sn.group.sandboxTitle", undefined],
      ["written.sn.group.stalledTitle", undefined],
      ["written.sn.group.noFallbackTitle", undefined],
      ["written.sn.group.deliveryErrorTitle", undefined],
      ["written.sn.patrol.legacyEmpty", undefined],
      ["written.sn.patrol.legacyIssue", { count: 2 }],
      ["written.sn.patrol.legacyOk", { count: 4 }],
      ["written.sn.patrol.legacyWarn", undefined],
      ["written.sn.patrol.legacyDetail", undefined],
      ["written.sn.patrol.defaultTitle", undefined],
    ];

    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        assert.equal(
          t("written.sn.neverFold", "__REMOVED__"),
          "__REMOVED__",
          `W1-8: written.sn.neverFold must be completely removed in ${locale}`,
        );
        for (const [key, vars] of keys) {
          const val = t(key, "__MISSING__", vars);
          assert.notEqual(val, "__MISSING__", `${locale} missing i18n key ${key}`);
          assert.equal(/\{[a-zA-Z0-9_]+\}/.test(val), false, `${locale} unresolved placeholder in ${key}: ${val}`);
          if (locale === "en") {
            assert.equal(CJK_RE.test(val), false, `CJK leaked into EN copy for ${key}: ${val}`);
          }
        }
        const cats = summarizeActionBatchCategories([
          { text: "创建项目组「A」" },
          { text: "发送消息给 @lead" },
          { text: "更新工作区白名单" },
        ]);
        if (locale === "en") {
          assert.equal(CJK_RE.test(cats), false, `CJK leaked into EN category summary: ${cats}`);
        }
      }
    } finally {
      i18n.set(prevLocale);
    }

    // CSS static gates: 0 hardcoded #hex, 0 transition:all, fixed 40rem Tier-2 width + min-width:0 + dual reduced motion
    const css = readFileSync(join(UI_SRC_DIR, "styles/system-notices.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stripped), false, "Hardcoded hex found in system-notices.css");
    assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(stripped), false, "transition: all found in system-notices.css");
    // W1-8: zero .sn-never-fold-tag CSS and zero Demo spec-term remnants in SystemNoticeCards.tsx
    assert.equal(/sn-never-fold-tag/.test(stripped), false, "W1-8: .sn-never-fold-tag CSS must be removed");
    const cardsSrc = readFileSync(join(UI_SRC_DIR, "SystemNoticeCards.tsx"), "utf8");
    assert.equal(/showNeverFoldTag|sn-never-fold-tag|绝不折叠|Never folded/.test(cardsSrc), false, "W1-8: SystemNoticeCards.tsx must contain zero neverFoldTag/demo spec terms");
    assert.ok(stripped.includes("--sn-card-width: 40rem"), "Missing --sn-card-width: 40rem token");
    assert.ok(stripped.includes("width: min(100%, var(--sn-card-width, 40rem))"), "Missing fixed card width rule");
    assert.ok(stripped.includes("min-width: 0"), "Missing min-width: 0 overflow guard");
    assert.ok(stripped.includes("@media (hover: hover) and (pointer: fine)"), "Missing fine-pointer hover guard");
    assert.ok(stripped.includes("@media (prefers-reduced-motion: reduce)"), "Missing OS reduced-motion guard");
    assert.ok(stripped.includes(':root[data-sp-reduced-motion="true"]'), "Missing app reduced-motion guard");
  });

  it("UX-2: SCHEDULED_TASK delivery reason never leaks raw enum string in zh-CN or en", async () => {
    const { formatFriendlyDeliveryReason } = await import("./system-notice-pref.js");
    const { friendlyDeliveryReason } = await import("./types.js");
    const prevLocale = i18n.get();
    try {
      const pureLabel = formatFriendlyDeliveryReason("SCHEDULED_TASK");
      assert.notEqual(pureLabel, "SCHEDULED_TASK");
      assert.ok(pureLabel.length > 0);
      i18n.set("zh-CN");
      const zhLabel = friendlyDeliveryReason("SCHEDULED_TASK");
      assert.doesNotMatch(zhLabel, /SCHEDULED_TASK/);
      i18n.set("en");
      const enLabel = friendlyDeliveryReason("SCHEDULED_TASK");
      assert.doesNotMatch(enLabel, /SCHEDULED_TASK/);
      assert.notEqual(enLabel, zhLabel);
    } finally {
      i18n.set(prevLocale);
    }
  });
});
