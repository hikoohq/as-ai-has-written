import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { classifyNativeCommand, type PrivateNativeCommandsSnapshot } from "../../src/native-command-policy.js";
import { t } from "./i18n.js";
import { buildSlashCommandMenuItems } from "./SlashCommandMenu.js";
import type { AdapterCapabilitiesMap } from "./types.js";
import {
  buildPrivateSlashSections,
  describeNativeCommand,
  formatPrivateCommandError,
  localizeNativeArgHint,
  localizePrivateCommandNotice,
  matchSlashQuery,
  patchDynamicCommands,
  resolveEffectiveNativeCommands,
  resolveSlashMenuKeyAction,
  shouldSubmitExactSlashOnEnter,
} from "./usePrivateSlash.js";

const CJK_RE = /[\u4e00-\u9fff]/;

const SAMPLE_CAPS: AdapterCapabilitiesMap = {
  "claude-code-cli": {
    displayName: "Claude Code",
    mcp: true,
    skills: true,
    modelOverride: true,
    openTui: true,
    tuiResume: true,
    nativeCommands: [
      { name: "compact", description: "Compact conversation history", dispatch: "prompt", source: "builtin" },
      { name: "review", argHint: "[target]", dispatch: "prompt", source: "builtin" },
      { name: "security-review", dispatch: "prompt", source: "builtin" },
      { name: "doctor", dispatch: "prompt", source: "builtin" },
    ],
  },
  "codex-cli": {
    displayName: "Codex",
    mcp: true,
    skills: true,
    modelOverride: true,
    openTui: true,
    tuiResume: true,
    nativeCommands: [
      { name: "compact", description: "Compact Codex context", dispatch: "rpc", source: "builtin" },
      { name: "review", description: "Review working tree", dispatch: "rpc", source: "builtin" },
    ],
  },
  "antigravity-desktop": {
    displayName: "Antigravity",
    mcp: true,
    skills: true,
    modelOverride: false,
    openDesktop: true,
    nativeCommands: [],
  },
};

describe("resolveEffectiveNativeCommands (identity switch & cold start fallback)", () => {
  it("returns matching backend snapshot and enriches missing displayName", () => {
    const backend: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      sessionActive: true,
      staticCommands: [{ name: "compact", dispatch: "prompt" }],
      projectCommands: [{ name: "deploy", description: "Deploy staging", dispatch: "prompt", source: "project" }],
      dynamicCommands: [{ name: "doctor", dispatch: "prompt" }],
      dynamicCached: false,
    };
    const resolved = resolveEffectiveNativeCommands(backend, "claude-code-cli", SAMPLE_CAPS);
    assert.ok(resolved);
    assert.equal(resolved.displayName, "Claude Code");
    assert.equal(resolved.sessionActive, true);
    assert.equal(resolved.projectCommands?.length, 1);
    assert.equal(resolved.dynamicCommands.length, 1);
  });

  it("synthesizes immediate fallback snapshot when targetId differs from stale snapshot (relay identity switch)", () => {
    const staleClaude: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      displayName: "Claude Code",
      sessionActive: true,
      staticCommands: SAMPLE_CAPS["claude-code-cli"].nativeCommands ?? [],
      dynamicCommands: [{ name: "btw", dispatch: "prompt" }],
      dynamicCached: false,
    };
    const switched = resolveEffectiveNativeCommands(staleClaude, "codex-cli", SAMPLE_CAPS);
    assert.ok(switched);
    assert.equal(switched.targetId, "codex-cli");
    assert.equal(switched.displayName, "Codex");
    assert.equal(switched.sessionActive, false);
    assert.deepEqual(
      switched.staticCommands.map((c) => c.name),
      ["compact", "review"],
    );
    assert.deepEqual(switched.dynamicCommands, []);
  });

  it("synthesizes cold-start fallback when backend snapshot is missing or untargeted", () => {
    const cold = resolveEffectiveNativeCommands(undefined, "codex-cli", SAMPLE_CAPS);
    assert.ok(cold);
    assert.equal(cold.targetId, "codex-cli");
    assert.equal(cold.displayName, "Codex");
    assert.equal(cold.staticCommands.length, 2);

    const untargeted: PrivateNativeCommandsSnapshot = {
      sessionActive: false,
      staticCommands: [],
      dynamicCommands: [],
      dynamicCached: false,
    };
    const upgraded = resolveEffectiveNativeCommands(untargeted, "antigravity-desktop", SAMPLE_CAPS);
    assert.ok(upgraded);
    assert.equal(upgraded.targetId, "antigravity-desktop");
    assert.equal(upgraded.openDesktop, true);

    assert.equal(resolveEffectiveNativeCommands(undefined, undefined, SAMPLE_CAPS), undefined);
  });

  it("patchDynamicCommands preserves projectCommands when live session reports commands", () => {
    const base: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      sessionActive: false,
      staticCommands: [{ name: "compact", dispatch: "prompt" }],
      projectCommands: [{ name: "release", dispatch: "prompt", source: "project" }],
      dynamicCommands: [],
      dynamicCached: false,
    };
    const patched = patchDynamicCommands(base, [{ name: "doctor", dispatch: "prompt" }]);
    assert.ok(patched);
    assert.equal(patched.sessionActive, true);
    assert.equal(patched.dynamicCached, false);
    assert.equal(patched.projectCommands?.length, 1);
    assert.equal(patched.dynamicCommands[0]?.name, "doctor");
  });
});

describe("matchSlashQuery & buildPrivateSlashSections (3 sections, badges, ranking, R2 cold-start RPC)", () => {
  it("ranks prefix matches above segment matches above substring matches", () => {
    assert.equal(matchSlashQuery("review", ""), 3);
    assert.equal(matchSlashQuery("review", "rev"), 3);
    assert.equal(matchSlashQuery("security-review", "rev"), 2);
    assert.equal(matchSlashQuery("prompts:review", "rev"), 2);
    assert.equal(matchSlashQuery("skill:pr-review", "rev"), 2);
    assert.equal(matchSlashQuery("preview", "rev"), 1);
    assert.equal(matchSlashQuery("compact", "rev"), 0);
  });

  it("ignores file paths and drafts containing whitespace", () => {
    const snap = resolveEffectiveNativeCommands(undefined, "claude-code-cli", SAMPLE_CAPS);
    assert.deepEqual(buildPrivateSlashSections("/usr/local", "relay", snap), []);
    assert.deepEqual(buildPrivateSlashSections("//comment", "relay", snap), []);
    assert.deepEqual(buildPrivateSlashSections("/review main", "relay", snap), []);
    assert.deepEqual(buildPrivateSlashSections("hello /review", "relay", snap), []);
  });

  it("groups Hikoo, Engine Native, and Project & Skill commands with badges and filters blocked items", () => {
    const snapshot: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      displayName: "Claude Code",
      sessionActive: false,
      staticCommands: [
        { name: "compact", dispatch: "prompt", source: "builtin" },
        { name: "review", argHint: "[branch]", dispatch: "prompt", source: "builtin" },
        { name: "security-review", dispatch: "prompt", source: "builtin" },
        { name: "yolo", dispatch: "prompt", source: "builtin" },
      ],
      projectCommands: [
        { name: "prompts:review", description: "Run local review checklist", dispatch: "prompt", source: "project" },
        { name: "skill:pr-review", description: "Review pull request", dispatch: "prompt", source: "skill" },
      ],
      dynamicCommands: [
        { name: "doctor", dispatch: "prompt" },
        { name: "clear", dispatch: "prompt" },
        { name: "settings", dispatch: "prompt" },
        { name: "drop", dispatch: "prompt" },
      ],
      dynamicCached: true,
    };

    const secSections = buildPrivateSlashSections("/", "secretary", snapshot);
    assert.deepEqual(
      secSections.map((s) => s.id),
      ["hikoo", "native", "project"],
    );
    assert.deepEqual(
      secSections[0].items.map((i) => i.name),
      ["/status", "/handoff"],
    );

    const nativeNames = secSections[1].items.map((i) => i.name);
    assert.equal(nativeNames.includes("/doctor"), true);
    assert.equal(nativeNames.includes("/security-review"), true);
    assert.equal(nativeNames.includes("/drop"), true);
    assert.equal(nativeNames.includes("/clear"), false);
    assert.equal(nativeNames.includes("/settings"), false);

    const doctorItem = secSections[1].items.find((i) => i.name === "/doctor");
    assert.equal(doctorItem?.cached, true);
    assert.equal(doctorItem?.badges?.some((b) => b.tone === "cached"), true);

    const compactItem = secSections[1].items.find((i) => i.name === "/compact");
    assert.equal(compactItem?.cached, false);
    assert.equal(compactItem?.badges, undefined);

    const dropItem = secSections[1].items.find((i) => i.name === "/drop");
    assert.equal(dropItem?.tier, "confirm");
    assert.equal(dropItem?.badges?.some((b) => b.tone === "confirm"), true);
    assert.equal(dropItem?.badges?.some((b) => b.tone === "cached"), true);

    const projectItems = secSections[2].items;
    assert.deepEqual(
      projectItems.map((i) => i.name),
      ["/prompts:review", "/skill:pr-review"],
    );
    assert.equal(projectItems[0].badges?.[0]?.tone, "project");
    assert.equal(projectItems[1].badges?.[0]?.tone, "skill");

    const relayFiltered = buildPrivateSlashSections("/rev", "relay", snapshot);
    assert.deepEqual(
      relayFiltered.map((s) => s.id),
      ["native", "project"],
    );
    assert.deepEqual(
      relayFiltered[0].items.map((i) => i.name),
      ["/review", "/security-review"],
    );
    assert.deepEqual(
      relayFiltered[1].items.map((i) => i.name),
      ["/prompts:review", "/skill:pr-review"],
    );
  });

  it("merges dynamic over project over static preserving lower-layer description and source", () => {
    const snapshot: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      displayName: "Claude Code",
      sessionActive: true,
      staticCommands: [
        { name: "review", description: "Static review desc", argHint: "[ref]", dispatch: "prompt", source: "builtin" },
      ],
      projectCommands: [
        { name: "deploy", description: "Deploy to staging", dispatch: "prompt", source: "project" },
      ],
      dynamicCommands: [
        { name: "review", dispatch: "rpc" },
        { name: "deploy", dispatch: "prompt" },
      ],
      dynamicCached: false,
    };

    const prev = i18n.get();
    try {
      i18n.set("en");
      const sections = buildPrivateSlashSections("/", "member", snapshot);
      const nativeReview = sections.find((s) => s.id === "native")?.items.find((i) => i.name === "/review");
      assert.equal(nativeReview?.usage, "/review [ref]");

      const projectDeploy = sections.find((s) => s.id === "project")?.items.find((i) => i.name === "/deploy");
      assert.ok(projectDeploy);
      assert.equal(projectDeploy.description, "Deploy to staging");
      assert.equal(projectDeploy.badges?.[0]?.tone, "project");
    } finally {
      i18n.set(prev);
    }
  });

  it("marks cold-start project RPC candidates as active-after-launch and hides unconfirmed RPC once session is active (R2)", () => {
    const cold: PrivateNativeCommandsSnapshot = {
      targetId: "codex-cli",
      displayName: "Codex",
      sessionActive: false,
      staticCommands: [{ name: "compact", dispatch: "rpc", source: "builtin" }],
      projectCommands: [{ name: "skill:brief", description: "Local brief skill", dispatch: "rpc", source: "skill" }],
      dynamicCommands: [],
      dynamicCached: false,
    };
    const coldSections = buildPrivateSlashSections("/", "relay", cold);
    const coldSkill = coldSections.find((s) => s.id === "project")?.items.find((i) => i.name === "/skill:brief");
    assert.ok(coldSkill);
    assert.equal(coldSkill.cached, true);
    assert.equal(coldSkill.badges?.some((b) => b.tone === "cached"), true);

    // Once session becomes active with empty dynamicCommands via patchDynamicCommands, unconfirmed project RPC is hidden
    const activeEmpty = patchDynamicCommands(cold, []);
    const activeSections = buildPrivateSlashSections("/", "relay", activeEmpty);
    assert.equal(activeSections.find((s) => s.id === "project"), undefined);
  });
});

describe("R3 exact-command Enter behavior vs menu completion", () => {
  const snapshot: PrivateNativeCommandsSnapshot = {
    targetId: "claude-code-cli",
    displayName: "Claude Code",
    sessionActive: true,
    staticCommands: [
      { name: "security-review", dispatch: "prompt", source: "builtin" },
      { name: "clear-cache", dispatch: "prompt", source: "builtin" },
      { name: "yolo", dispatch: "prompt", source: "builtin" },
    ],
    projectCommands: [
      { name: "review", description: "Project review", dispatch: "prompt", source: "project" },
    ],
    dynamicCommands: [],
    dynamicCached: false,
  };

  it("lets unmodified Enter submit exact complete commands (allowed/confirm/blocked/local/desktop-only) when not navigated", () => {
    assert.equal(shouldSubmitExactSlashOnEnter("/review", "relay", snapshot, false, "enter"), true);
    assert.equal(shouldSubmitExactSlashOnEnter("/clear", "relay", snapshot, false, "enter"), true);
    assert.equal(shouldSubmitExactSlashOnEnter("/yolo", "relay", snapshot, false, "enter"), true);
    assert.equal(shouldSubmitExactSlashOnEnter("/status", "secretary", snapshot, false, "enter"), true);
    assert.equal(shouldSubmitExactSlashOnEnter("/handoff", "relay", snapshot, false, "enter"), true);

    const agSnap: PrivateNativeCommandsSnapshot = {
      targetId: "antigravity-desktop",
      sessionActive: false,
      staticCommands: [],
      dynamicCommands: [],
      dynamicCached: false,
    };
    assert.equal(shouldSubmitExactSlashOnEnter("/compact", "relay", agSnap, false, "enter"), true);

    // Partial input still completes on Enter
    assert.equal(shouldSubmitExactSlashOnEnter("/rev", "relay", snapshot, false, "enter"), false);
    // Navigated menu selection still picks the highlighted item on Enter
    assert.equal(shouldSubmitExactSlashOnEnter("/review", "relay", snapshot, true, "enter"), false);
    // mod-enter preference lets bare Enter pick menu item (Cmd/Ctrl+Enter submits)
    assert.equal(shouldSubmitExactSlashOnEnter("/review", "relay", snapshot, false, "mod-enter"), false);
  });

  it("routes exact /review, /clear (with /clear-cache), /yolo through resolveSlashMenuKeyAction without rewriting while keeping Tab, /rev, ArrowDown, and mod-enter", () => {
    const flatFor = (draft: string) =>
      buildPrivateSlashSections(draft, "relay", snapshot).flatMap((sec) => sec.items);

    // Exact /review with /security-review ahead in native section -> Enter yields "none" (falls through to submit /review)
    const reviewItems = flatFor("/review");
    assert.deepEqual(
      reviewItems.map((i) => i.name),
      ["/security-review", "/review"],
    );
    assert.deepEqual(
      resolveSlashMenuKeyAction({
        key: "Enter",
        flatItems: reviewItems,
        activeIndex: 0,
        draft: "/review",
        scope: "relay",
        snapshot,
        navigated: false,
        sendShortcut: "enter",
      }),
      { kind: "none" },
    );
    assert.equal(classifyNativeCommand("review", "relay", snapshot).kind, "allowed");

    // Exact /clear while /clear-cache is in menu -> Enter yields "none" so submit blocks /clear instead of rewriting to /clear-cache
    const clearItems = flatFor("/clear");
    assert.deepEqual(
      clearItems.map((i) => i.name),
      ["/clear-cache"],
    );
    assert.deepEqual(
      resolveSlashMenuKeyAction({
        key: "Enter",
        flatItems: clearItems,
        activeIndex: 0,
        draft: "/clear",
        scope: "relay",
        snapshot,
        navigated: false,
        sendShortcut: "enter",
      }),
      { kind: "none" },
    );
    assert.equal(classifyNativeCommand("clear", "relay", snapshot).kind, "blocked");

    // Single candidate /yolo -> first Enter yields "none" so submit opens ConfirmDialog immediately
    const yoloItems = flatFor("/yolo");
    assert.equal(yoloItems.length, 1);
    assert.deepEqual(
      resolveSlashMenuKeyAction({
        key: "Enter",
        flatItems: yoloItems,
        activeIndex: 0,
        draft: "/yolo",
        scope: "relay",
        snapshot,
        navigated: false,
        sendShortcut: "enter",
      }),
      { kind: "none" },
    );
    assert.equal(classifyNativeCommand("yolo", "relay", snapshot).kind, "confirm");

    // Tab on exact /yolo STILL completes
    const tabRes = resolveSlashMenuKeyAction({
      key: "Tab",
      flatItems: yoloItems,
      activeIndex: 0,
      draft: "/yolo",
      scope: "relay",
      snapshot,
      navigated: false,
      sendShortcut: "enter",
    });
    assert.equal(tabRes.kind, "apply");
    if (tabRes.kind === "apply") assert.equal(tabRes.item.name, "/yolo");

    // Partial /rev -> Enter completes first candidate
    const revItems = flatFor("/rev");
    const revEnter = resolveSlashMenuKeyAction({
      key: "Enter",
      flatItems: revItems,
      activeIndex: 0,
      draft: "/rev",
      scope: "relay",
      snapshot,
      navigated: false,
      sendShortcut: "enter",
    });
    assert.equal(revEnter.kind, "apply");
    if (revEnter.kind === "apply") assert.equal(revEnter.item.name, "/security-review");

    // After explicit ArrowDown (navigated=true), Enter picks the highlighted item
    const moved = resolveSlashMenuKeyAction({
      key: "ArrowDown",
      flatItems: reviewItems,
      activeIndex: 0,
      draft: "/review",
      scope: "relay",
      snapshot,
      navigated: false,
      sendShortcut: "enter",
    });
    assert.deepEqual(moved, { kind: "move", nextIndex: 1 });
    const afterMove = resolveSlashMenuKeyAction({
      key: "Enter",
      flatItems: reviewItems,
      activeIndex: 1,
      draft: "/review",
      scope: "relay",
      snapshot,
      navigated: true,
      sendShortcut: "enter",
    });
    assert.equal(afterMove.kind, "apply");
    if (afterMove.kind === "apply") assert.equal(afterMove.item.name, "/review");

    // mod-enter preference: bare Enter selects candidate, Cmd/Ctrl+Enter passes through to submit
    const modBareEnter = resolveSlashMenuKeyAction({
      key: "Enter",
      flatItems: yoloItems,
      activeIndex: 0,
      draft: "/yolo",
      scope: "relay",
      snapshot,
      navigated: false,
      sendShortcut: "mod-enter",
    });
    assert.equal(modBareEnter.kind, "apply");
    assert.deepEqual(
      resolveSlashMenuKeyAction({
        key: "Enter",
        metaKey: true,
        flatItems: yoloItems,
        activeIndex: 0,
        draft: "/yolo",
        scope: "relay",
        snapshot,
        navigated: false,
        sendShortcut: "mod-enter",
      }),
      { kind: "none" },
    );
  });
});

describe("R4 bilingual builtin localization & zero CJK leakage in English locale", () => {
  it("localizes Chinese adapter builtin descriptions and argHints in English locale while preserving user project/skill text", () => {
    const realisticAdapterSnapshot: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      displayName: "Claude Code",
      sessionActive: false,
      staticCommands: [
        { name: "compact", description: "压缩当前 Claude Code 会话", argHint: "[保留焦点]", dispatch: "prompt", source: "builtin" },
        { name: "review", description: "让 Codex 审查工作区改动", argHint: "[审阅要求]", dispatch: "rpc", source: "builtin" },
        { name: "yolo", description: "切换自动放行权限模式（高危操作将自动批准）", dispatch: "prompt", source: "builtin" },
        { name: "mystery-builtin", description: "未知的中文内置描述", argHint: "[中文参数]", dispatch: "prompt", source: "builtin" },
      ],
      projectCommands: [
        { name: "deploy", description: "发布当前构建至预发集群", argHint: "[环境]", dispatch: "prompt", source: "project" },
        { name: "skill:pr-review", description: "按团队规范审查 PR", dispatch: "prompt", source: "skill" },
      ],
      dynamicCommands: [],
      dynamicCached: false,
    };

    const prevLocale = i18n.get();
    try {
      i18n.set("en");
      const enSections = buildPrivateSlashSections("/", "relay", realisticAdapterSnapshot);
      const nativeItems = enSections.find((s) => s.id === "native")?.items ?? [];
      assert.equal(nativeItems.length, 4);
      for (const item of nativeItems) {
        assert.equal(CJK_RE.test(item.usage), false, `CJK leaked in English usage for ${item.name}: ${item.usage}`);
        assert.equal(CJK_RE.test(item.description), false, `CJK leaked in English desc for ${item.name}: ${item.description}`);
        for (const badge of item.badges ?? []) {
          assert.equal(CJK_RE.test(badge.label), false, `CJK leaked in English badge for ${item.name}: ${badge.label}`);
        }
      }
      const reviewEn = nativeItems.find((i) => i.name === "/review");
      assert.equal(reviewEn?.usage, "/review [review focus]");
      const yoloEn = nativeItems.find((i) => i.name === "/yolo");
      assert.match(yoloEn?.description ?? "", /auto-approve|high-risk/i);
      const mysteryEn = nativeItems.find((i) => i.name === "/mystery-builtin");
      assert.equal(mysteryEn?.usage, "/mystery-builtin");
      assert.equal(mysteryEn?.description, "");

      // Confirm dialog description in English for /yolo has zero CJK
      const yoloConfirmDesc = describeNativeCommand("yolo", "切换自动放行权限模式（高危操作将自动批准）", true);
      assert.ok(yoloConfirmDesc);
      assert.equal(CJK_RE.test(yoloConfirmDesc), false);
      assert.equal(localizeNativeArgHint("review", "[审阅要求]", true), "[review focus]");

      // Project/skill custom Chinese descriptions stay untouched in English locale
      const projectItems = enSections.find((s) => s.id === "project")?.items ?? [];
      assert.equal(projectItems.find((i) => i.name === "/deploy")?.description, "发布当前构建至预发集群");
      assert.equal(projectItems.find((i) => i.name === "/deploy")?.usage, "/deploy [环境]");
      assert.equal(projectItems.find((i) => i.name === "/skill:pr-review")?.description, "按团队规范审查 PR");

      // Chinese locale preserves rich Chinese explicit descriptions and Chinese argHints
      i18n.set("zh-CN");
      const zhSections = buildPrivateSlashSections("/", "relay", realisticAdapterSnapshot);
      const zhNative = zhSections.find((s) => s.id === "native")?.items ?? [];
      assert.equal(zhNative.find((i) => i.name === "/compact")?.description, "压缩当前 Claude Code 会话");
      assert.equal(zhNative.find((i) => i.name === "/review")?.usage, "/review [审阅要求]");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("provides complete bilingual copy across every written.slash.* key in i18n.ts with zero CJK leakage in English", () => {
    const i18nSrc = fs.readFileSync(path.resolve(process.cwd(), "ui/src/i18n.ts"), "utf8");
    const slashKeys = [...i18nSrc.matchAll(/"(written\.slash\.[^"]+)"\s*:/g)].map((m) => m[1]);
    assert.ok(slashKeys.length >= 90, `expected >= 90 written.slash.* keys, got ${slashKeys.length}`);

    const sampleVars: Record<string, string | number> = {
      engine: "Claude Code",
      key: "Enter",
      command: "/yolo",
      description: "Toggle auto-approve mode",
      alternative: "New or handoff session",
      name: "Claude",
    };

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      for (const key of slashKeys) {
        const val = t(key, "__MISSING__", sampleVars);
        assert.notEqual(val, "__MISSING__", `missing zh-CN key: ${key}`);
      }
      i18n.set("en");
      for (const key of slashKeys) {
        const val = t(key, "__MISSING__", sampleVars);
        assert.notEqual(val, "__MISSING__", `missing en key: ${key}`);
        assert.equal(CJK_RE.test(val), false, `CJK leaked into English for ${key}: ${val}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("localizes COMMAND_RELAY_REUSE_REQUIRED, COMMAND_HAS_ATTACHMENTS, and native command notices cleanly in English and Chinese", () => {
    const prevLocale = i18n.get();
    try {
      const reuseErr = {
        code: "FAILED_PRECONDITION",
        message: "请先让当前执笔身份续接并完成一个正常回合。",
        details: { code: "COMMAND_RELAY_REUSE_REQUIRED" },
      };
      const mismatchErr = {
        code: "FAILED_PRECONDITION",
        message: "当前原生会话与接力记录不一致。",
        details: { code: "COMMAND_RELAY_REUSE_REQUIRED" },
      };
      const attachErr = {
        code: "INVALID_ARGUMENT",
        message: "命令不能同时携带引用或图片。",
        details: { code: "COMMAND_HAS_ATTACHMENTS" },
      };

      i18n.set("en");
      const enReuse = formatPrivateCommandError(reuseErr);
      assert.equal(CJK_RE.test(enReuse), false, `CJK leaked in en reuse error: ${enReuse}`);
      assert.match(enReuse, /normal message/i);

      const enMismatch = formatPrivateCommandError(mismatchErr);
      assert.equal(CJK_RE.test(enMismatch), false, `CJK leaked in en mismatch error: ${enMismatch}`);
      assert.match(enMismatch, /does not match/i);

      const enAttach = formatPrivateCommandError(attachErr);
      assert.equal(CJK_RE.test(enAttach), false, `CJK leaked in en attachment error: ${enAttach}`);

      assert.equal(localizePrivateCommandNotice("原生命令已完成。"), "Native command completed.");
      assert.equal(localizePrivateCommandNotice("原生命令未完成。"), "Native command did not complete.");
      assert.equal(localizePrivateCommandNotice("接力命令未完成。"), "Native command did not complete.");
      assert.equal(localizePrivateCommandNotice("Custom output"), "Custom output");
      assert.equal(localizePrivateCommandNotice(""), undefined);

      i18n.set("zh-CN");
      assert.match(formatPrivateCommandError(reuseErr), /续接并完成一个正常回合/);
      assert.match(formatPrivateCommandError(mismatchErr), /接力记录不一致/);
      assert.equal(localizePrivateCommandNotice("原生命令已完成。"), "原生命令已完成。");
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("SlashCommandMenu CommandMenuPopover item mapping", () => {
  it("maps grouped sections with badges and flat command specs into CommandMenuItem entries", () => {
    const snapshot: PrivateNativeCommandsSnapshot = {
      targetId: "claude-code-cli",
      displayName: "Claude Code",
      sessionActive: false,
      staticCommands: [
        { name: "compact", dispatch: "prompt", source: "builtin" },
        { name: "yolo", dispatch: "prompt", source: "builtin" },
      ],
      projectCommands: [
        { name: "deploy", description: "Deploy staging", dispatch: "prompt", source: "project" },
      ],
      dynamicCommands: [],
      dynamicCached: false,
    };
    const sections = buildPrivateSlashSections("/", "secretary", snapshot);
    const { commandItems, itemById } = buildSlashCommandMenuItems(undefined, sections);

    assert.ok(commandItems.length >= 4);
    const groups = new Set(commandItems.map((item) => item.group));
    assert.equal(groups.size, sections.length);

    const deployEntry = commandItems.find((item) => item.id === "project:/deploy");
    assert.ok(deployEntry);
    assert.equal(deployEntry.subtitle, "Deploy staging");
    assert.ok(deployEntry.badge);
    assert.equal(itemById.get(deployEntry.id)?.name, "/deploy");

    const flat = buildSlashCommandMenuItems([
      { name: "/task", usage: "/task <标题>", description: "创建任务", insert: "/task " },
    ]);
    assert.equal(flat.commandItems.length, 1);
    assert.equal(flat.commandItems[0].id, "/task");
    assert.equal(flat.commandItems[0].group, undefined);
    assert.equal(flat.commandItems[0].subtitle, "创建任务");
    assert.equal(flat.itemById.get("/task")?.insert, "/task ");
  });
});
