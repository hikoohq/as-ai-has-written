import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  formatRunningCommandBadgeLabel,
  formatRunningCommandLabel,
  resolveRunningSlashCommand,
} from "./running-command.js";
import { resolveRelayActivityState } from "./relay-presentation.js";
import {
  formatApprovalDecisionRecord,
  selectRecentDecidedApprovals,
} from "./SecretaryApprovals.js";
import {
  linkifyActionResultText,
  resolveSecretarySystemPresentation,
} from "./secretary-system-tone.js";
import { isSecretarySystemNotice } from "./system-notice-pref.js";
import type { SecretaryApproval } from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = existsSync(join(HERE, "App.tsx"))
  ? HERE
  : resolve(HERE, "../../../ui/src");

const CJK_RE = /[\u4e00-\u9fff]/;

describe("T3-A/B/C/D: permanent action receipts, recent handled approvals, universal runningCommand, and 4-level system styles", () => {
  it("keeps action-result permanently visible and linkifies bare https URLs cleanly (T3-A)", () => {
    assert.equal(
      isSecretarySystemNotice({ role: "system", kind: "action-result", text: "提交反馈 Issue #148 https://github.com/hikoohq/hikoo/issues/148" }),
      false,
    );

    assert.equal(
      linkifyActionResultText("「反馈」提交反馈 已完成：Issue #148 https://github.com/hikoohq/hikoo/issues/148。"),
      "「反馈」提交反馈 已完成：Issue #148 <https://github.com/hikoohq/hikoo/issues/148>。",
    );
    assert.equal(
      linkifyActionResultText("已包含 <https://example.com/a> 与 [文档](https://example.com/b)"),
      "已包含 <https://example.com/a> 与 [文档](https://example.com/b)",
    );
  });

  it("selects and formats recent decided approvals across approved, rejected, and failed states in zh-CN and en (T3-A)", () => {
    const sampleApprovals: SecretaryApproval[] = [
      {
        id: "p1",
        kind: "group-message",
        status: "pending",
        workspaceId: "ws-1",
        groupName: "项目甲",
        createdAt: "2026-12-22T10:00:00Z",
        text: "hello",
      },
      {
        id: "d1",
        kind: "governed-action",
        status: "approved",
        workspaceId: "",
        groupName: "意见反馈",
        createdAt: "2026-12-22T09:50:00Z",
        decidedAt: "2026-12-22T09:51:00Z",
        summaryText: "提交反馈",
        governedAction: {
          action: "feedback.submit",
          domain: "selfAndPreferences",
          level: "routine",
          paramsPreview: "{}",
        },
        result: {
          summary: "Issue #148 https://github.com/hikoohq/hikoo/issues/148",
        },
      },
      {
        id: "d2",
        kind: "group-message",
        status: "rejected",
        workspaceId: "ws-1",
        groupName: "项目甲",
        createdAt: "2026-12-22T09:40:00Z",
        decidedAt: "2026-12-22T09:41:00Z",
        result: { summary: "用户已拒绝" },
      },
      {
        id: "d3",
        kind: "governed-action",
        status: "failed",
        workspaceId: "",
        groupName: "网关测试",
        createdAt: "2026-12-22T09:30:00Z",
        decidedAt: "2026-12-22T09:31:00Z",
        summaryText: "测试网关连通性",
        governedAction: {
          action: "gateway.test",
          domain: "aiInfraAndTooling",
          level: "routine",
          paramsPreview: "{}",
        },
        result: { error: "TIMEOUT：连接超时" },
      },
    ];

    const selected = selectRecentDecidedApprovals(sampleApprovals, [sampleApprovals[1], sampleApprovals[2], sampleApprovals[3]]);
    assert.deepEqual(selected.map((x) => x.id), ["d1", "d2", "d3"]);

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const [r1, r2, r3] = selected.map(formatApprovalDecisionRecord);
      assert.equal(r1.status, "approved");
      assert.equal(r1.statusLabel, "已批准");
      assert.ok(r1.summary.includes("https://github.com/hikoohq/hikoo/issues/148"));
      assert.equal(r2.status, "rejected");
      assert.equal(r2.statusLabel, "已拒绝");
      assert.equal(r3.status, "failed");
      assert.equal(r3.statusLabel, "执行失败");
      assert.equal(r3.summary, "TIMEOUT：连接超时");

      i18n.set("en");
      for (const rec of selected.map(formatApprovalDecisionRecord)) {
        assert.equal(CJK_RE.test(rec.statusLabel), false, `CJK leaked in statusLabel: ${rec.statusLabel}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("recognizes /compact, /handoff, and arbitrary slash commands across all 3 views with bilingual labels (T3-B)", () => {
    assert.equal(resolveRunningSlashCommand("/compact"), "compact");
    assert.equal(resolveRunningSlashCommand("/compact preserve bug details"), "compact");
    assert.equal(resolveRunningSlashCommand("/handoff focus on auth"), "handoff");
    assert.equal(resolveRunningSlashCommand("/review src/app.ts"), "review");
    assert.equal(resolveRunningSlashCommand("/skill:perf-audit"), "skill:perf-audit");
    assert.equal(resolveRunningSlashCommand("/prompts:triage"), "prompts:triage");
    assert.equal(resolveRunningSlashCommand("/compact", "confirm"), "compact");
    assert.equal(resolveRunningSlashCommand("/compact", "text"), null);
    assert.equal(resolveRunningSlashCommand("hello world"), null);

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(formatRunningCommandLabel("compact"), "正在压缩上下文…");
      assert.equal(formatRunningCommandLabel("handoff"), "正在生成交接摘要…");
      assert.equal(formatRunningCommandLabel("review"), "正在执行 /review…");
      assert.equal(formatRunningCommandLabel("skill:foo"), "正在执行 /skill:foo…");
      assert.equal(formatRunningCommandBadgeLabel("compact"), "压缩上下文中");
      assert.equal(formatRunningCommandBadgeLabel("review"), "执行命令中");
      assert.deepEqual(
        resolveRelayActivityState({ isRunning: false, handoffPending: false, runningCommand: "compact" }),
        { isStoppable: false, badgeTone: "working", badgeLabel: "压缩上下文中" },
      );

      i18n.set("en");
      for (const text of [
        formatRunningCommandLabel("compact"),
        formatRunningCommandLabel("handoff"),
        formatRunningCommandLabel("review"),
        formatRunningCommandLabel("skill:foo"),
        formatRunningCommandBadgeLabel("compact"),
        formatRunningCommandBadgeLabel("review"),
      ]) {
        assert.equal(CJK_RE.test(text), false, `CJK leaked in EN running command label: ${text}`);
      }
    } finally {
      i18n.set(prevLocale);
    }

    // Verify all 3 chat views wire runningCommand cleanly with finally cleanup & duplicate-submit guard.
    for (const file of ["SecretaryView.tsx", "RelayWorkspaceView.tsx", "MemberContextPanel.tsx"]) {
      const src = readFileSync(join(UI_SRC_DIR, file), "utf8");
      assert.ok(src.includes("resolveRunningSlashCommand("), `${file} missing resolveRunningSlashCommand`);
      assert.ok(src.includes("runningCommandRef.current"), `${file} missing runningCommandRef duplicate guard`);
      assert.ok(src.includes("setRunningCommand(null)"), `${file} missing runningCommand finally reset`);
    }
    assert.ok(readFileSync(join(UI_SRC_DIR, "SecretaryComposer.tsx"), "utf8").includes("<RunningCommandBar command={runningCommand}"));
    assert.ok(readFileSync(join(UI_SRC_DIR, "MemberContextPanel.tsx"), "utf8").includes("<RunningCommandBar command={runningCommand}"));
    assert.ok(readFileSync(join(UI_SRC_DIR, "RelayWorkspaceView.tsx"), "utf8").includes("data-running-command={runningCommand ?? undefined}"));
  });

  it("maps all 4 system message semantic tiers accurately and uses zero hardcoded hex in CSS (T3-C)", () => {
    const approved = resolveSecretarySystemPresentation({
      role: "system",
      kind: "action-result",
      text: "「反馈」提交反馈 已完成",
      actionResult: { workspaceId: "", groupName: "反馈", status: "approved" },
    });
    assert.equal(approved.tone, "action-approved");
    assert.ok(approved.className.includes("wsp-sys-action-approved"));
    assert.equal(approved.badge?.tone, "action-approved");

    const rejected = resolveSecretarySystemPresentation({
      role: "system",
      kind: "action-result",
      text: "「项目甲」发群消息 已拒绝",
      actionResult: { workspaceId: "ws-1", groupName: "项目甲", status: "rejected" },
    });
    assert.equal(rejected.tone, "action-rejected");
    assert.ok(rejected.className.includes("wsp-sys-action-rejected"));
    assert.equal(rejected.badge?.tone, "action-rejected");

    const failed = resolveSecretarySystemPresentation({
      role: "system",
      kind: "action-result",
      text: "「网关」测试连通性 执行失败",
      actionResult: { workspaceId: "", groupName: "网关", status: "failed" },
    });
    assert.equal(failed.tone, "action-failed");
    assert.ok(failed.className.includes("wsp-sys-action-failed"));
    assert.equal(failed.badge?.tone, "action-failed");

    for (const kind of ["team-plan", "group-reply", "boundary-approval"] as const) {
      const res = resolveSecretarySystemPresentation({ role: "system", kind, text: "collab notice" });
      assert.equal(res.tone, "collab", kind);
      assert.ok(res.className.includes("wsp-sys-collab"), kind);
    }

    const escalation = resolveSecretarySystemPresentation({ role: "system", kind: "escalation", text: "超时空闲提醒" });
    assert.equal(escalation.tone, "alert-low");
    assert.ok(escalation.className.includes("wsp-sys-alert-low"));

    // Task 5: user-initiated turn interruption (new kind + legacy turn-failed with exact text) maps to neutral action-rejected,
    // while genuine turn-failed keeps red alert-error.
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      for (const interrupted of [
        { role: "system" as const, kind: "turn-interrupted" as const, text: "已中断本轮回复" },
        { role: "system" as const, kind: "turn-failed" as const, text: "已中断本轮回复" },
      ]) {
        const res = resolveSecretarySystemPresentation(interrupted);
        assert.equal(res.tone, "action-rejected");
        assert.ok(res.className.includes("wsp-sys-action-rejected"));
        assert.equal(res.badge?.tone, "action-rejected");
        assert.equal(res.badge?.label, "已中断");
      }
      i18n.set("en");
      const enInterrupted = resolveSecretarySystemPresentation({
        role: "system",
        kind: "turn-interrupted",
        text: "已中断本轮回复",
      });
      assert.equal(enInterrupted.tone, "action-rejected");
      assert.equal(enInterrupted.badge?.label, "Interrupted");
      assert.equal(CJK_RE.test(enInterrupted.badge?.label ?? ""), false);
    } finally {
      i18n.set(prevLocale);
    }

    const turnFailed = resolveSecretarySystemPresentation({ role: "system", kind: "turn-failed", text: "回合执行失败" });
    assert.equal(turnFailed.tone, "alert-error");
    assert.ok(turnFailed.className.includes("wsp-sys-alert-error"));

    const scheduledTask = resolveSecretarySystemPresentation({ role: "system", kind: "scheduled-task", text: "每日巡检汇总" });
    assert.equal(scheduledTask.tone, "patrol");
    assert.ok(scheduledTask.className.includes("wsp-sys-patrol"));

    const quotaLow = resolveSecretarySystemPresentation({
      role: "system",
      kind: "quota-alert",
      text: "低额度",
      quotaAlert: { scope: "harness", scopeId: "codex-cli", scopeName: "Codex CLI", level: "low", windowKey: "5h", usedPercent: 90 },
    });
    assert.equal(quotaLow.tone, "alert-low");
    assert.ok(quotaLow.className.includes("wsp-sys-alert-low"));

    const quotaExhausted = resolveSecretarySystemPresentation({
      role: "system",
      kind: "quota-alert",
      text: "耗尽",
      quotaAlert: { scope: "harness", scopeId: "codex-cli", scopeName: "Codex CLI", level: "exhausted", windowKey: "5h", usedPercent: 100 },
    });
    assert.equal(quotaExhausted.tone, "alert-error");
    assert.ok(quotaExhausted.className.includes("wsp-sys-alert-error"));

    const deliveryFailed = resolveSecretarySystemPresentation({
      role: "system",
      kind: "channel-delivery-failed",
      text: "渠道回推失败",
    });
    assert.equal(deliveryFailed.tone, "alert-error");
    assert.ok(deliveryFailed.className.includes("wsp-sys-alert-error"));
    assert.ok(deliveryFailed.className.includes("wsp-delivery-failed-msg"));

    const patrol = resolveSecretarySystemPresentation({ role: "system", kind: "patrol", text: "巡检正常" });
    assert.equal(patrol.tone, "patrol");
    assert.ok(patrol.className.includes("wsp-sys-patrol"));

    const recovery = resolveSecretarySystemPresentation({ role: "system", kind: "recovery", text: "重启交接" });
    assert.equal(recovery.tone, "runtime");
    assert.ok(recovery.className.includes("wsp-sys-runtime"));
    assert.equal(recovery.badge?.tone, "runtime");

    // Verify CSS defines all semantic tier rules & running command bar with 0 hardcoded hex colors.
    const patrolCss = readFileSync(join(UI_SRC_DIR, "styles/secretary-patrol.css"), "utf8");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(patrolCss), false, "Hardcoded hex color found in secretary-patrol.css");
    for (const selector of [
      ".wsp-sys-action-approved",
      ".wsp-sys-action-rejected",
      ".wsp-sys-action-failed",
      ".wsp-sys-collab",
      ".wsp-sys-alert-low",
      ".wsp-sys-alert-error",
      ".wsp-sys-patrol",
      ".wsp-sys-runtime",
      ".written-slash-running-bar",
      ".written-slash-spinner",
      ".written-sec-recent-section",
    ]) {
      assert.ok(patrolCss.includes(selector), `Missing semantic CSS rule: ${selector}`);
    }
  });
});
