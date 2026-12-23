import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { formatWrittenError } from "./written-errors.js";
import {
  buildRelayPermissionOptions,
  classifyHandoffEvent,
  formatCheckpointAnchor,
  formatCheckpointCardTitle,
  formatCheckpointFocus,
  formatHandoffDividerText,
  formatSummarizingHint,
  formatSyncModeBrief,
  resolveHistoricalSubagentRun,
  resolveHistoricalSubagentStatus,
  resolveRelayActivityState,
  resolveRelayPermissionMode,
  shouldShowCommandReceipt,
  shouldSuppressAssistantSyncChip,
} from "./relay-presentation.js";
import type { RelaySubagentRun } from "./types.js";

const CJK_RE = /[\u4e00-\u9fff]/;

describe("relay-presentation: 3-state handoff, syncMode, bilingual copy & orphan history", () => {
  it("classifies checkpoint, echo seed, and divider handoff events deterministically", () => {
    assert.equal(
      classifyHandoffEvent({ summary: "## Summary\n- Ready", note: "ignored", toDisplayName: "Codex" }),
      "checkpoint",
    );
    assert.equal(
      classifyHandoffEvent({ summary: "   ", note: "Seed transcript", toDisplayName: undefined }),
      "seed",
    );
    assert.equal(
      classifyHandoffEvent({ note: "Echo context", toDisplayName: undefined }),
      "seed",
    );
    assert.equal(
      classifyHandoffEvent({ toDisplayName: "Codex" }),
      "divider",
    );
    assert.equal(
      classifyHandoffEvent({ note: "Should not be seed when toDisplayName is set", toDisplayName: "Codex" }),
      "divider",
    );
  });

  it("formats all 5 syncMode values in both zh-CN and en with zero CJK leakage in English", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(formatSyncModeBrief("reuse"), "复用原生会话");
      assert.equal(formatSyncModeBrief("delta", 5), "同步 5 条增量上下文");
      assert.equal(formatSyncModeBrief("delta"), "增量上下文同步");
      assert.equal(formatSyncModeBrief("full"), "已同步交接上下文");
      assert.equal(formatSyncModeBrief("rebuild"), "已重建上下文");
      assert.equal(formatSyncModeBrief("fallback-full"), "原会话不可恢复 · 已重建上下文");
      assert.equal(formatSyncModeBrief(undefined), "");

      i18n.set("en");
      const enCases = [
        [formatSyncModeBrief("reuse"), "Reused native session"],
        [formatSyncModeBrief("delta", 5), "Synced 5 delta events"],
        [formatSyncModeBrief("delta"), "Synced delta context"],
        [formatSyncModeBrief("full"), "Synced handoff context"],
        [formatSyncModeBrief("rebuild"), "Rebuilt context"],
        [formatSyncModeBrief("fallback-full"), "Session unavailable · Rebuilt context"],
      ] as const;
      for (const [actual, expected] of enCases) {
        assert.equal(actual, expected);
        assert.equal(CJK_RE.test(actual), false, `CJK leaked into English syncMode: ${actual}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders dynamic identity names, #seq anchor, focus, summarizing bar, and delete/stop copy in zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        formatCheckpointCardTitle({ source: "handoff", fromDisplayName: "Claude", toDisplayName: "Claude" }),
        "交接检查点（/handoff）· Claude",
      );
      assert.equal(
        formatCheckpointCardTitle({ source: "handoff", fromDisplayName: "Claude", toDisplayName: "Codex" }),
        "交接检查点（/handoff）· Claude → Codex",
      );
      assert.equal(
        formatCheckpointCardTitle({ source: "auto-switch", fromDisplayName: "Claude", toDisplayName: "Codex" }),
        "Claude 交棒给 Codex · 交接检查点",
      );
      assert.equal(formatCheckpointAnchor(14), "覆盖至 #14");
      assert.equal(formatCheckpointFocus("性能瓶颈"), "焦点：性能瓶颈");
      assert.equal(formatCheckpointFocus("   "), "");
      assert.equal(formatSummarizingHint("Claude"), "正在向「Claude」收集交接摘要…");
      assert.equal(
        formatHandoffDividerText({ fromDisplayName: "Claude", toDisplayName: "Codex", syncMode: "delta", syncedDeltaCount: 3 }),
        "已由 Claude 交棒给 Codex · 同步 3 条增量上下文",
      );

      i18n.set("en");
      const enStrings = [
        formatCheckpointCardTitle({ source: "handoff", fromDisplayName: "Claude", toDisplayName: "Claude" }),
        formatCheckpointCardTitle({ source: "handoff", fromDisplayName: "Claude", toDisplayName: "Codex" }),
        formatCheckpointCardTitle({ source: "auto-switch", fromDisplayName: "Claude", toDisplayName: "Codex" }),
        formatCheckpointAnchor(14),
        formatCheckpointFocus("latency budget"),
        formatSummarizingHint("Claude"),
        formatHandoffDividerText({ fromDisplayName: "Claude", toDisplayName: "Codex", syncMode: "rebuild" }),
        t("written.relay.header.rename", "__MISSING__"),
        t("written.relay.handoff.success", "__MISSING__"),
        t("written.relay.stop.noRunningTurn", "__MISSING__", { title: "Thread A" }),
        t("written.relay.delete.confirmText", "__MISSING__", { title: "Thread A" }),
        t("written.relay.delete.residualWorktrees", "__MISSING__", { paths: "/repo/wt-1" }),
      ];
      assert.equal(enStrings[0], "Handoff Checkpoint (/handoff) · Claude");
      assert.equal(enStrings[1], "Handoff Checkpoint (/handoff) · Claude → Codex");
      assert.equal(enStrings[2], "Claude handed off to Codex · Checkpoint");
      assert.equal(enStrings[3], "Through #14");
      assert.equal(enStrings[4], "Focus: latency budget");
      assert.equal(enStrings[5], "Collecting handoff summary from “Claude”…");
      assert.equal(enStrings[6], "Handed off from Claude to Codex · Rebuilt context");
      for (const str of enStrings) {
        assert.notEqual(str, "__MISSING__");
        assert.equal(CJK_RE.test(str), false, `CJK leaked into English copy: ${str}`);
        assert.equal(/\{[a-z]+\}/i.test(str), false, `Unresolved placeholder in: ${str}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("suppresses duplicate sync chip on assistant bubble right after a handoff event with syncMode", () => {
    const timeline = [
      { type: "user" },
      { type: "handoff", fromDisplayName: "A", toDisplayName: "B", syncMode: "rebuild", summary: "cp" },
      { type: "assistant", syncMode: "rebuild" },
      { type: "user" },
      { type: "assistant", syncMode: "reuse" },
      { type: "handoff", note: "Echo seed", syncMode: "full" },
      { type: "assistant", syncMode: "full" },
      { type: "handoff", fromDisplayName: "B", toDisplayName: "A", syncMode: "delta", syncedDeltaCount: 2 },
      { type: "assistant", syncMode: "delta", syncedDeltaCount: 2 },
    ];
    assert.equal(shouldSuppressAssistantSyncChip(timeline, 2), true);
    assert.equal(shouldSuppressAssistantSyncChip(timeline, 4), false);
    assert.equal(shouldSuppressAssistantSyncChip(timeline, 6), false);
    assert.equal(shouldSuppressAssistantSyncChip(timeline, 8), true);
  });

  it("hides successful /handoff top command receipt while keeping native and error receipts visible", () => {
    assert.equal(
      shouldShowCommandReceipt({ id: "r1", kind: "handoff", status: "ok", command: "/handoff" }, null),
      false,
    );
    assert.equal(
      shouldShowCommandReceipt({ id: "r2", kind: "handoff", status: "error", command: "/handoff", notice: "failed" }, null),
      true,
    );
    assert.equal(
      shouldShowCommandReceipt({ id: "r2", kind: "handoff", status: "error", command: "/handoff" }, "r2"),
      false,
    );
    assert.equal(
      shouldShowCommandReceipt({ id: "r3", kind: "native", status: "ok", command: "/compact" }, null),
      true,
    );
  });

  it("gates Stop turn strictly on server-confirmed running/summarizing state while keeping summarizing badge for handoffPending", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.deepEqual(
        resolveRelayActivityState({ isRunning: false, summarizingFrom: "", handoffPending: true }),
        { isStoppable: false, badgeTone: "working", badgeLabel: "交接摘要中" },
      );
      assert.deepEqual(
        resolveRelayActivityState({ isRunning: false, summarizingFrom: "Claude", handoffPending: false }),
        { isStoppable: true, badgeTone: "working", badgeLabel: "交接摘要中" },
      );
      assert.deepEqual(
        resolveRelayActivityState({ isRunning: true, summarizingFrom: "", handoffPending: false }),
        { isStoppable: true, badgeTone: "working", badgeLabel: "回复中" },
      );
      assert.deepEqual(
        resolveRelayActivityState({ isRunning: false, summarizingFrom: "", handoffPending: false }),
        { isStoppable: false, badgeTone: "ok", badgeLabel: "就绪" },
      );

      i18n.set("en");
      const enPending = resolveRelayActivityState({ isRunning: false, summarizingFrom: "", handoffPending: true });
      assert.deepEqual(enPending, { isStoppable: false, badgeTone: "working", badgeLabel: "Summarizing" });
      assert.equal(CJK_RE.test(enPending.badgeLabel), false);

      const enConfirmed = resolveRelayActivityState({ isRunning: false, summarizingFrom: "Claude", handoffPending: true });
      assert.deepEqual(enConfirmed, { isStoppable: true, badgeTone: "working", badgeLabel: "Summarizing" });
      assert.equal(CJK_RE.test(enConfirmed.badgeLabel), false);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("formats RELAY_WORKTREE_CLEANUP_FAILED with full multiline local paths and zero CJK leakage in English", () => {
    const prevLocale = i18n.get();
    const paths = [
      "/Users/alice/demo/.hikoo/members/subagent-a/worktrees/repo1",
      "/Users/alice/demo/.hikoo/members/subagent-b/worktrees/repo2",
    ];
    const err = {
      code: "FAILED_PRECONDITION",
      message: `存在无法自动清理的历史残余工作树：\n${paths.join("\n")}`,
      details: { code: "RELAY_WORKTREE_CLEANUP_FAILED", paths },
    };
    try {
      i18n.set("zh-CN");
      const zh = formatWrittenError(err);
      assert.match(zh, /工作区/);
      assert.ok(zh.includes(`${paths[0]}\n${paths[1]}`), `Expected full multiline paths in zh: ${zh}`);

      i18n.set("en");
      const en = formatWrittenError(err);
      assert.match(en, /Workspaces/);
      assert.ok(en.includes(`${paths[0]}\n${paths[1]}`), `Expected full multiline paths in en: ${en}`);
      assert.equal(CJK_RE.test(en), false, `CJK leaked in EN delete error: ${en}`);

      const createEn = t("written.relay.create.success", "__MISSING__", { title: "Thread X" });
      assert.equal(createEn, "Created relay thread “Thread X”.");
      assert.equal(CJK_RE.test(createEn), false);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("maps historical subagent statuses cleanly and synthesizes orphan subagent-start/done events without losing conclusions", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.deepEqual(resolveHistoricalSubagentStatus("completed"), { label: "已完成", tone: "ok" });
      assert.deepEqual(resolveHistoricalSubagentStatus("failed"), { label: "失败", tone: "error" });
      assert.deepEqual(resolveHistoricalSubagentStatus("running"), { label: "历史记录 · 已结束", tone: "idle" });
      assert.deepEqual(resolveHistoricalSubagentStatus("queued"), { label: "历史记录 · 已结束", tone: "idle" });
      assert.deepEqual(resolveHistoricalSubagentStatus("stopped"), { label: "历史记录 · 已结束", tone: "idle" });

      i18n.set("en");
      assert.deepEqual(resolveHistoricalSubagentStatus("completed"), { label: "Completed", tone: "ok" });
      assert.deepEqual(resolveHistoricalSubagentStatus("failed"), { label: "Failed", tone: "error" });
      assert.deepEqual(resolveHistoricalSubagentStatus("running"), { label: "Historical · Ended", tone: "idle" });
    } finally {
      i18n.set(prevLocale);
    }

    const ledgerRow: RelaySubagentRun = {
      id: "sa-ledger",
      threadId: "t1",
      workspaceId: "ws1",
      role: "Researcher",
      task: "Check logs",
      identityRef: { identity: "claude" },
      displayName: "Claude",
      mode: "worktree",
      repoId: "repo-a",
      worktreePath: "/tmp/wt/repo-a",
      status: "stopped",
      summary: "Ledger summary",
      createdAt: "2026-12-10T01:00:00Z",
      updatedAt: "2026-12-10T01:05:00Z",
    };
    const subagentMap = new Map<string, RelaySubagentRun>([[ledgerRow.id, ledgerRow]]);
    const events = [
      {
        type: "subagent-start",
        seq: 1,
        ts: "2026-12-10T01:00:00Z",
        subagentId: "sa-orphan",
        role: "Auditor",
        identityRef: { identity: "codex" },
        displayName: "Codex",
        mode: "readonly",
        status: "running",
      },
      {
        type: "subagent-done",
        seq: 2,
        ts: "2026-12-10T01:03:00Z",
        subagentId: "sa-orphan",
        role: "Auditor",
        identityRef: { identity: "codex" },
        displayName: "Codex",
        mode: "readonly",
        status: "completed",
        summary: "Found root cause in parser.ts",
        changedFiles: ["src/parser.ts"],
      },
      {
        type: "subagent-done",
        seq: 3,
        ts: "2026-12-10T01:04:00Z",
        subagentId: "sa-done-only",
        role: "Verifier",
        identityRef: { harness: "claude-code-cli" },
        displayName: "Claude CLI",
        mode: "worktree",
        repoId: "app",
        branch: "fix/verify",
        status: "failed",
        error: "Build timed out",
      },
    ];

    // 1) Ledger row wins when present
    assert.equal(resolveHistoricalSubagentRun("sa-ledger", subagentMap, events, "ws1", "t1"), ledgerRow);

    // 2) Orphan start+done merges and preserves conclusion even when looked up at subagent-start
    const orphanMerged = resolveHistoricalSubagentRun("sa-orphan", subagentMap, events, "ws1", "t1");
    assert.ok(orphanMerged);
    assert.equal(orphanMerged.status, "completed");
    assert.equal(orphanMerged.summary, "Found root cause in parser.ts");
    assert.deepEqual(orphanMerged.changedFiles, ["src/parser.ts"]);
    assert.equal(orphanMerged.createdAt, "2026-12-10T01:00:00Z");
    assert.equal(orphanMerged.updatedAt, "2026-12-10T01:03:00Z");

    // 3) Standalone orphan subagent-done preserves error & worktree metadata
    const doneOnly = resolveHistoricalSubagentRun("sa-done-only", subagentMap, events, "ws1", "t1");
    assert.ok(doneOnly);
    assert.equal(doneOnly.status, "failed");
    assert.equal(doneOnly.error, "Build timed out");
    assert.equal(doneOnly.mode, "worktree");
    assert.equal(doneOnly.repoId, "app");
    assert.equal(doneOnly.branch, "fix/verify");

    // 4) Unknown id safely returns null
    assert.equal(resolveHistoricalSubagentRun("sa-missing", subagentMap, events, "ws1", "t1"), null);
  });

  it("keeps RelaySubagentCard stateless read-only with zero active subagent RPCs or controls", () => {
    const cardSrc = fs.readFileSync(path.resolve(process.cwd(), "ui/src/RelaySubagentCard.tsx"), "utf8");
    const viewSrc = fs.readFileSync(path.resolve(process.cwd(), "ui/src/RelayWorkspaceView.tsx"), "utf8");
    const timelineSrc = fs.readFileSync(path.resolve(process.cwd(), "ui/src/RelayTimeline.tsx"), "utf8");
    const drawerSrc = fs.readFileSync(path.resolve(process.cwd(), "ui/src/RelayCreateDrawer.tsx"), "utf8");

    assert.equal(/["']relay\.subagent\./.test(cardSrc), false);
    assert.equal(cardSrc.includes("useState"), false);
    assert.equal(cardSrc.includes("useEffect"), false);
    assert.match(cardSrc, /<details\b/);
    assert.match(cardSrc, /cleanupStatus !== "cleaned"/);

    assert.equal(/["']relay\.subagent\./.test(viewSrc + timelineSrc), false);
    assert.equal(viewSrc.includes("subagentMcpNotice"), false);
    assert.equal(viewSrc.includes("subagentPolicy"), false);
    assert.match(viewSrc, /<RelayRenameDialog\b/);
    assert.match(timelineSrc, /relay-seed-card is-checkpoint/);
    assert.match(viewSrc, /relay-summarizing-bar/);

    assert.equal(drawerSrc.includes("subagentPolicy"), false);
    assert.equal(drawerSrc.includes("SUBAGENT_MODE_OPTIONS"), false);
    assert.equal(drawerSrc.includes("子 Agent"), false);
    assert.match(drawerSrc, /footer=\{/);
    assert.match(drawerSrc, /form="relay-create-form"/);
  });

  it("enforces zero hardcoded hex, zero transition:all, removed dead classes, and 390px responsive rules in relay CSS", () => {
    const cssPath = path.resolve(process.cwd(), "ui/src/styles.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const start = css.indexOf("/* Multi-Identity Relay Workbench");
    const end = css.indexOf("/* Narrow viewports (e.g. 360px)");
    assert.ok(start >= 0 && end > start, "Relay CSS section markers not found");
    const relayCss = css.slice(start, end);

    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(relayCss), false, "Hardcoded hex found in relay CSS");
    assert.equal(/transition\s*:[^;]*\ball\b/.test(relayCss), false, "transition:all found in relay CSS");

    for (const removed of [
      ".relay-policy-quick",
      ".relay-mode-select",
      ".relay-nonmcp-hint",
      ".relay-mcp-note",
      ".relay-subagent-transcript",
      ".relay-subagent-loading",
      '.relay-subagent-card[data-status="running"]',
    ]) {
      assert.equal(relayCss.includes(removed), false, `Dead relay CSS selector still present: ${removed}`);
    }

    for (const required of [
      ".relay-seed-card.is-checkpoint",
      ".relay-summarizing-bar",
      ".relay-delete-error",
      ".relay-permission-select",
      ".paper-select-popover:has(.paper-select-option-desc)",
      ".paper-select-option-desc",
      "white-space: normal",
      "@media (max-width: 44rem)",
      "overflow-wrap: anywhere",
      "overflow-x: auto",
    ]) {
      assert.ok(relayCss.includes(required), `Missing required relay CSS rule: ${required}`);
    }
    assert.ok(css.includes(".written-detail-bar .relay-permission-select"), "Missing narrow-bar hide rule for relay permission select");
  });

  it("normalizes relay permission mode to full-access and builds bilingual options without raw enum labels", () => {
    assert.equal(resolveRelayPermissionMode(undefined), "full-access");
    assert.equal(resolveRelayPermissionMode("invalid"), "full-access");
    for (const mode of ["inherit", "read-only", "edits", "full-access"] as const) {
      assert.equal(resolveRelayPermissionMode(mode), mode);
    }

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhOpts = buildRelayPermissionOptions();
      assert.deepEqual(
        zhOpts.map((opt) => [opt.value, opt.label]),
        [
          ["inherit", "跟随引擎默认"],
          ["read-only", "只读分析"],
          ["edits", "允许改文件"],
          ["full-access", "完全自主执行"],
        ],
      );
      for (const opt of zhOpts) {
        assert.ok(opt.description && opt.description.length > 0);
        assert.notEqual(opt.label, opt.value);
      }

      i18n.set("en");
      const enOpts = buildRelayPermissionOptions();
      assert.deepEqual(
        enOpts.map((opt) => [opt.value, opt.label]),
        [
          ["inherit", "Engine Default"],
          ["read-only", "Read-Only"],
          ["edits", "Allow File Edits"],
          ["full-access", "Full Autonomous"],
        ],
      );
      for (const opt of enOpts) {
        assert.equal(CJK_RE.test(opt.label), false, `Chinese leaked in English label: ${opt.label}`);
        assert.equal(CJK_RE.test(opt.description ?? ""), false, `Chinese leaked in English desc: ${opt.description}`);
        assert.notEqual(opt.label, opt.value);
      }

      for (const [key, vars] of [
        ["written.relay.permission.label", undefined],
        ["written.relay.permission.aria", undefined],
        ["written.relay.permission.createHint", undefined],
        ["written.relay.permission.morePrefix", undefined],
        ["written.relay.permission.titleIdle", { mode: "Full Autonomous" }],
        ["written.relay.permission.disabledRunning", undefined],
        ["written.relay.permission.disabledTui", undefined],
        ["written.relay.permission.switching", undefined],
        ["written.relay.permission.changed", { mode: "Read-Only" }],
      ] as const) {
        const rendered = t(key, "", vars);
        assert.ok(rendered.length > 0, `Empty English translation for ${key}`);
        assert.equal(CJK_RE.test(rendered), false, `Chinese leaked in ${key}: ${rendered}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });
});
