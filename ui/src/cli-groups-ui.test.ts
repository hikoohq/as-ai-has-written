import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { TerminalSessionInfo } from "@hikoo-core/ai-law-contracts";
import {
  MAX_CLI_GROUP_PANES,
  QUICK_CLI_GROUP_ID,
  appendPaneToGroup,
  applyCliPaneConfigureEdit,
  applyCliPaneLaunchResult,
  applyCliSessionExitToList,
  applyCliSessionKilledToList,
  applyCliSessionStartedToList,
  applyCliSessionStateToList,
  buildPresetLayout,
  canLaunchCliPaneExternally,
  clampCliSplitRatio,
  collectLayoutPaneIds,
  consumeCliNavDedupe,
  createCliGroupOperationCoordinator,
  cycleLayoutPaneId,
  deriveCliPaneRuntime,
  didCliPaneRuntimeConfigChange,
  launchCliPaneSession,
  layoutContainsPane,
  matchSessionForPane,
  reconcileCliPaneEdit,
  reconcileCliSessionsFromList,
  removePaneFromGroup,
  resolveCliPaneHarnessSummary,
  resolveOnboardingCliLaunchRef,
  resolveTargetCliGroupForExternalLaunch,
  splitLayoutPane,
  stripCliNavParamsFromHash,
  summarizeCliGroupRuntime,
  summarizeCliSectionRuntime,
  updateLayoutSplitRatio,
  willCliPaneEditChangeRuntime,
  type CliTerminalExitLedger,
} from "./cli-group-layout.js";
import {
  DEFAULT_SORTABLE_SIDEBAR_SECTIONS,
  findSelectedSidebarSection,
  moveSidebarSection,
  normalizeSidebarSectionOrder,
  reorderSidebarSections,
} from "./sidebar-section-state.js";
import { cliGroupSelection, parseNavFromHash, type CliGroup, type CliGroupPane } from "./types.js";

function makePane(id: string, overrides: Partial<CliGroupPane> = {}): CliGroupPane {
  return {
    id,
    kind: "shell",
    cwd: "/workspace/app",
    workspaceIsolation: false,
    ...overrides,
  };
}

function makeGroup(id: string, panes: CliGroupPane[], overrides: Partial<CliGroup> = {}): CliGroup {
  const layout = buildPresetLayout(
    panes.length >= 4 ? "grid-4" : panes.length >= 2 ? "columns-2" : "single",
    panes.map((p) => p.id),
    (() => {
      let i = 0;
      return () => `split-${++i}`;
    })(),
  );
  return {
    id,
    name: `Group ${id}`,
    defaultCwd: panes[0]?.cwd ?? "/workspace/app",
    layout,
    panes,
    activePaneId: panes[0]?.id,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

function makeSession(terminalId: string, overrides: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo {
  return {
    terminalId,
    kind: "shell",
    title: "Shell",
    cwd: "/workspace/app",
    cols: 80,
    rows: 24,
    status: "running",
    activity: "idle",
    createdAt: "2026-12-23T00:00:00.000Z",
    meta: { workbench: true },
    ...overrides,
  };
}

describe("v0.1.6 sidebar 5-section custom ordering", () => {
  test("normalizes missing, partial, duplicate, legacy 4-section, or invalid sectionOrder safely", () => {
    assert.deepEqual(normalizeSidebarSectionOrder(undefined), DEFAULT_SORTABLE_SIDEBAR_SECTIONS);
    assert.deepEqual(normalizeSidebarSectionOrder([]), ["secretary", "group", "relay", "cli", "external"]);
    assert.deepEqual(
      normalizeSidebarSectionOrder(["cli", "relay", "secretary", "group"]),
      ["cli", "relay", "secretary", "group", "external"],
    );
    assert.deepEqual(
      normalizeSidebarSectionOrder(["cli", "unknown", "cli", "group"]),
      ["cli", "group", "secretary", "relay", "external"],
    );
  });

  test("moves and drag-reorders sections while clamping out-of-bounds moves", () => {
    const start = ["secretary", "group", "relay", "cli", "external"] as const;
    assert.deepEqual(moveSidebarSection(start, "secretary", -1), ["secretary", "group", "relay", "cli", "external"]);
    assert.deepEqual(moveSidebarSection(start, "external", 1), ["secretary", "group", "relay", "cli", "external"]);
    assert.deepEqual(moveSidebarSection(start, "external", -1), ["secretary", "group", "relay", "external", "cli"]);
    assert.deepEqual(moveSidebarSection(start, "cli", -1), ["secretary", "group", "cli", "relay", "external"]);
    assert.deepEqual(reorderSidebarSections(start, "cli", "secretary"), ["cli", "secretary", "group", "relay", "external"]);
    assert.deepEqual(reorderSidebarSections(start, "external", "secretary"), ["external", "secretary", "group", "relay", "cli"]);
    assert.deepEqual(reorderSidebarSections(start, "group", "group"), ["secretary", "group", "relay", "cli", "external"]);
  });

  test("resolves __cli__ selection into cli, pinned, or archived buckets", () => {
    const sel = cliGroupSelection("quick-terminals");
    assert.equal(
      findSelectedSidebarSection(sel, {
        pinned: [],
        secretary: [],
        group: [],
        relay: [],
        cli: [{ selectionId: sel }],
        archived: [],
      }),
      "cli",
    );
    assert.equal(
      findSelectedSidebarSection(sel, {
        pinned: [{ selectionId: sel }],
        secretary: [],
        group: [],
        relay: [],
        cli: [],
        archived: [],
      }),
      "pinned",
    );
  });
});

describe("v0.1.6 Herdr CLI group layout engine & boundaries", () => {
  test("splits, clamps ratio to [0.15, 0.85], cycles panes, and collapses on remove", () => {
    const root = splitLayoutPane({ type: "leaf", paneId: "p1" }, "p1", "p2", "horizontal", "s1");
    assert.equal(root.type, "split");
    assert.deepEqual(collectLayoutPaneIds(root), ["p1", "p2"]);

    const clampedLow = updateLayoutSplitRatio(root, "s1", 0.01);
    assert.equal(clampedLow.type === "split" && clampedLow.ratio, 0.15);
    const clampedHigh = updateLayoutSplitRatio(root, "s1", 0.99);
    assert.equal(clampedHigh.type === "split" && clampedHigh.ratio, 0.85);
    assert.equal(clampCliSplitRatio(Number.NaN), 0.5);

    assert.equal(cycleLayoutPaneId(root, "p1", 1), "p2");
    assert.equal(cycleLayoutPaneId(root, "p1", -1), "p2");

    const grp = makeGroup("g1", [makePane("p1"), makePane("p2")], { layout: root, zoomedPaneId: "p2" });
    const afterRemove = removePaneFromGroup(grp, "p2");
    assert.ok(afterRemove);
    assert.deepEqual(afterRemove.layout, { type: "leaf", paneId: "p1" });
    assert.equal(afterRemove.zoomedPaneId, undefined);
    // Negative case: cannot remove the last remaining pane
    assert.equal(removePaneFromGroup(afterRemove, "p1"), null);
  });

  test("enforces max 8 panes and preserves 1-to-1 leaf mapping across presets including overflow", () => {
    let grp = makeGroup("g-max", [makePane("p1")]);
    for (let i = 2; i <= MAX_CLI_GROUP_PANES; i += 1) {
      const next = appendPaneToGroup(grp, makePane(`p${i}`), { splitId: `s-${i}` });
      assert.ok(next, `pane ${i} should succeed`);
      grp = next;
    }
    assert.equal(grp.panes.length, MAX_CLI_GROUP_PANES);
    assert.equal(collectLayoutPaneIds(grp.layout).length, MAX_CLI_GROUP_PANES);

    // Negative case: 9th pane rejected cleanly
    assert.equal(appendPaneToGroup(grp, makePane("p9")), null);
    // Negative case: duplicate pane ID rejected cleanly
    assert.equal(appendPaneToGroup(makeGroup("g-dup", [makePane("p1")]), makePane("p1")), null);

    // Overflow preset rebuild keeps all 6 panes 1-to-1 without dropping any pane
    const ids6 = ["a1", "a2", "a3", "a4", "a5", "a6"];
    for (const preset of ["single", "columns-2", "rows-2", "grid-4"] as const) {
      const layout = buildPresetLayout(preset, ids6);
      assert.deepEqual(collectLayoutPaneIds(layout), ids6, `preset ${preset} must retain all 6 panes`);
    }
  });
});

describe("v0.1.6 CLI group runtime state, external routing & nav dedupe", () => {
  test("aggregates pane activity with priority error-exit > awaiting-input > working > standby", () => {
    const grp = makeGroup("g-rt", [
      makePane("p-ok", { lastTerminalId: "t-ok" }),
      makePane("p-wait", { lastTerminalId: "t-wait" }),
      makePane("p-err", { lastTerminalId: "t-err" }),
    ]);

    assert.equal(deriveCliPaneRuntime(undefined).activity, "stopped");
    assert.equal(deriveCliPaneRuntime(makeSession("t-ok", { activity: "active" })).tone, "working");
    assert.equal(deriveCliPaneRuntime(makeSession("t-wait", { activity: "awaiting-input" })).needsAttention, true);
    assert.equal(deriveCliPaneRuntime(makeSession("t-clean", { status: "exited", exitCode: 0 })).isErrorExit, false);
    assert.equal(deriveCliPaneRuntime(makeSession("t-err", { status: "exited", exitCode: 1 })).isErrorExit, true);

    const warnSum = summarizeCliGroupRuntime(grp, [
      makeSession("t-ok", { activity: "active" }),
      makeSession("t-wait", { activity: "awaiting-input" }),
    ]);
    assert.equal(warnSum.visualState, "attention");
    assert.equal(warnSum.alertKind, "warn");
    assert.equal(warnSum.runningCount, 2);

    const errSum = summarizeCliGroupRuntime(grp, [
      makeSession("t-ok", { activity: "active" }),
      makeSession("t-wait", { activity: "awaiting-input" }),
      makeSession("t-err", { status: "exited", exitCode: 137 }),
    ]);
    assert.equal(errSum.visualState, "attention");
    assert.equal(errSum.alertKind, "error");
    assert.equal(errSum.errorExitCount, 1);

    const sectionSum = summarizeCliSectionRuntime([grp], [
      makeSession("t-ok", { activity: "active" }),
      makeSession("t-wait", { activity: "awaiting-input" }),
      makeSession("t-err", { status: "exited", exitCode: 1 }),
    ]);
    assert.deepEqual(sectionSum, { runningPanes: 2, awaitingPanes: 1, errorExitPanes: 1 });

    // B13: Pure idle running pane stays standby (runningCount=1, activeCount=0, visualState="standby")
    const idleGroup = makeGroup("g-idle", [makePane("p-idle", { lastTerminalId: "t-idle" })]);
    const idleSum = summarizeCliGroupRuntime(idleGroup, [makeSession("t-idle", { activity: "idle" })]);
    assert.equal(idleSum.runningCount, 1);
    assert.equal(idleSum.activeCount, 0);
    assert.equal(idleSum.visualState, "standby");

    // B13: Sole pane abnormal exit surfaces attention/error
    const soleErrSum = summarizeCliGroupRuntime(idleGroup, [
      makeSession("t-idle", { status: "exited", activity: "exited", exitCode: 1 }),
    ]);
    assert.equal(soleErrSum.runningCount, 0);
    assert.equal(soleErrSum.errorExitCount, 1);
    assert.equal(soleErrSum.visualState, "attention");
    assert.equal(soleErrSum.alertKind, "error");
  });

  test("routes external CLI launches to existing pane, same-cwd group, or quick-terminals while skipping archived/full groups", () => {
    const activeSameCwd = makeGroup("g-app", [makePane("p1", { cwd: "/repo/app/", lastTerminalId: "term-1" })], {
      defaultCwd: "/repo/app",
    });
    const archivedSameCwd = makeGroup("g-arch", [makePane("p-a", { cwd: "/repo/other" })], {
      defaultCwd: "/repo/other",
    });
    const fullSameCwd = makeGroup(
      "g-full",
      Array.from({ length: MAX_CLI_GROUP_PANES }, (_, i) => makePane(`pf-${i}`, { cwd: "/repo/full" })),
      { defaultCwd: "/repo/full" },
    );
    const archivedSet = new Set(["cli:g-arch"]);

    // 1. Existing terminalId focuses existing pane (0 duplicates)
    assert.deepEqual(
      resolveTargetCliGroupForExternalLaunch([activeSameCwd], archivedSet, { terminalId: "term-1", cwd: "/repo/app" }),
      { kind: "existing-pane", groupId: "g-app", paneId: "p1" },
    );

    // 2. Same cwd (ignoring trailing slash) appends to active non-full group
    assert.deepEqual(
      resolveTargetCliGroupForExternalLaunch([activeSameCwd], archivedSet, { terminalId: "term-new", cwd: "/repo/app/" }),
      { kind: "append-group", groupId: "g-app" },
    );

    // 3. Archived or full same-cwd groups are skipped -> creates quick-terminals
    assert.deepEqual(
      resolveTargetCliGroupForExternalLaunch([archivedSameCwd, fullSameCwd], archivedSet, { cwd: "/repo/other" }),
      { kind: "create-group", groupId: QUICK_CLI_GROUP_ID, isQuickGroup: true },
    );
    assert.deepEqual(
      resolveTargetCliGroupForExternalLaunch([archivedSameCwd, fullSameCwd], archivedSet, { cwd: "/repo/full" }),
      { kind: "create-group", groupId: QUICK_CLI_GROUP_ID, isQuickGroup: true },
    );
  });

  test("dedupes back-to-back shell.section + shell.focus cli-groups events and strips one-shot hash params", () => {
    const payload = { section: "chat" as const, tab: "cli-groups", itemId: "term-9", cwd: "/repo/app" };
    const first = consumeCliNavDedupe(null, payload, 1000);
    assert.equal(first.accepted, true);
    const dup = consumeCliNavDedupe(first.record, payload, 1200);
    assert.equal(dup.accepted, false);
    const nextItem = consumeCliNavDedupe(first.record, { ...payload, itemId: "term-10" }, 1200);
    assert.equal(nextItem.accepted, true);
    const afterTtl = consumeCliNavDedupe(first.record, payload, 3000);
    assert.equal(afterTtl.accepted, true);

    const parsed = parseNavFromHash("#embedded?section=chat&tab=cli-groups&itemId=term-9&cwd=%2Frepo%2Fapp");
    assert.equal(parsed.tab, "cli-groups");
    assert.equal(parsed.itemId, "term-9");
    assert.equal(parsed.cwd, "/repo/app");

    assert.equal(
      stripCliNavParamsFromHash("#embedded?section=chat&tab=cli-groups&itemId=term-9&cwd=%2Frepo%2Fapp"),
      "#embedded?section=chat",
    );
    assert.equal(
      stripCliNavParamsFromHash("#embedded?section=chat&tab=cli-groups&action=write-code&selectedHarnessId=codex-cli&cwd=%2Frepo"),
      "#embedded?section=chat",
    );
  });

  test("new CLI group CSS & TSX keep 0 hardcoded #hex, 0 transition:all, 0 bare z-index, 0 native select/confirm, and clean rework invariants", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = existsSync(join(here, "CliGroupWorkspaceView.tsx")) ? here : resolve(here, "../../../ui/src");
    const cssRaw = readFileSync(resolve(uiSrcDir, "styles/cli-groups.css"), "utf8");
    const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, "");
    const sidebarCss = readFileSync(resolve(uiSrcDir, "styles/sidebar-list.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const tsx = readFileSync(resolve(uiSrcDir, "CliGroupWorkspaceView.tsx"), "utf8");
    const listTsx = readFileSync(resolve(uiSrcDir, "GroupListPane.tsx"), "utf8");
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "cli-groups.css must not hardcode #hex colors");
    assert.doesNotMatch(css, /transition\s*:\s*all\b/i, "cli-groups.css must not use transition: all");
    assert.doesNotMatch(css, /z-index\s*:\s*\d+/i, "cli-groups.css must not use bare numeric z-index");
    assert.doesNotMatch(sidebarCss, /#[0-9a-fA-F]{3,8}\b/, "sidebar-list.css must not hardcode #hex colors");
    assert.doesNotMatch(sidebarCss, /transition\s*:\s*all\b/i, "sidebar-list.css must not use transition: all");
    assert.doesNotMatch(tsx, /<select\b/i, "CliGroupWorkspaceView.tsx must not use native <select>");
    assert.doesNotMatch(tsx, /window\.confirm\s*\(/, "CliGroupWorkspaceView.tsx must use ConfirmDialog, not window.confirm");
    assert.doesNotMatch(tsx, /locations\.terminalApps/, "Bear B5: must not probe locations.terminalApps on group switch");
    assert.doesNotMatch(tsx, /clig-footer/, "Bear B3: permanent clig-footer must stay removed");
    assert.doesNotMatch(tsx, /lastSessionTag|shortNativeId/, "Bear B3: bare native session ID badge must stay removed");
    assert.doesNotMatch(tsx, /仅建骨架/, "H3: engineering jargon 仅建骨架 must stay removed");
    assert.doesNotMatch(listTsx, /title="更多操作"/, "M2: GroupListPane must localize more-actions title");
    assert.doesNotMatch(listTsx, /aria-label=\{`更多操作：/, "M2: GroupListPane must localize more-actions aria-label");

    // WB-01: quad-split / narrow panes must allow vertical scrolling to reach skeleton actions without clipping
    const splitBranchBlock = css.match(/\.clig-split-branch\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.doesNotMatch(
      splitBranchBlock,
      /overflow\s*:\s*hidden\b/i,
      "WB-01: .clig-split-branch must not hard-clip split panes with overflow: hidden",
    );
    assert.match(
      splitBranchBlock,
      /overflow\s*:\s*auto\b/i,
      "WB-01: .clig-split-branch must allow scrolling when nested splits exceed allocated space",
    );
    const skeletonBlock = css.match(/\.clig-skeleton\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.match(skeletonBlock, /min-height\s*:\s*0\b/i, "WB-01: .clig-skeleton must set min-height: 0");
    assert.match(skeletonBlock, /overflow-y\s*:\s*auto\b/i, "WB-01: .clig-skeleton must set overflow-y: auto");
    assert.doesNotMatch(
      skeletonBlock,
      /justify-content\s*:\s*center\b/i,
      "WB-01: .clig-skeleton must avoid unsafe justify-content: center top-overflow clipping",
    );
    assert.match(
      css,
      /\.clig-skeleton\s*>\s*:first-child\s*\{[^}]*margin-top\s*:\s*auto/i,
      "WB-01: .clig-skeleton should center via safe margin-top: auto on first child",
    );
    assert.match(
      css,
      /\.clig-skeleton\s*>\s*:last-child\s*\{[^}]*margin-bottom\s*:\s*auto/i,
      "WB-01: .clig-skeleton should center via safe margin-bottom: auto on last child",
    );
  });
});

describe("v0.1.6 Wave 1 rework regressions (B04/B07/B08/B11/B12/B15)", () => {
  test("B04: serializes concurrent pane appends, fences delete during slow launch, and prevents duplicate pane launches", async () => {
    const coord = createCliGroupOperationCoordinator();
    let latest = makeGroup("g1", [makePane("p1")]);

    await Promise.all([
      coord.runSerial("group:g1", async () => {
        await new Promise((r) => setTimeout(r, 15));
        const next = appendPaneToGroup(latest, makePane("pa"), { splitId: "sa" });
        assert.ok(next);
        latest = next;
      }),
      coord.runSerial("group:g1", async () => {
        const next = appendPaneToGroup(latest, makePane("pb"), { splitId: "sb" });
        assert.ok(next);
        latest = next;
      }),
    ]);
    assert.deepEqual(
      latest.panes.map((p) => p.id),
      ["p1", "pa", "pb"],
    );

    // Delete during slow launch marks generation stale
    const gen = coord.getDeleteGeneration("g1");
    assert.equal(coord.isStale("g1", gen), false);
    coord.markDeleted("g1");
    assert.equal(coord.isStale("g1", gen), true);

    // Duplicate launch on same pane is rejected until released
    assert.equal(coord.tryAcquirePaneLaunch("g1", "p1"), true);
    assert.equal(coord.tryAcquirePaneLaunch("g1", "p1"), false);
    coord.releasePaneLaunch("g1", "p1");
    assert.equal(coord.tryAcquirePaneLaunch("g1", "p1"), true);
    coord.releasePaneLaunch("g1", "p1");
  });

  test("B07: clears stale worktree refs on cwd change and clears resume metadata on identity/kind/cwd change or fresh launch", () => {
    const existing = makePane("p1", {
      kind: "tui",
      cwd: "/repo/a",
      identityRef: { identity: "id-a" },
      worktreePath: "/repo/a/.hikoo/wt/p1",
      worktreeBranch: "feat/a",
      lastNativeSessionId: "sess-old",
      lastRecordId: "rec-old",
      lastTerminalId: "term-old",
    });

    // Changing cwd drops stale worktree + resume IDs
    const moved = reconcileCliPaneEdit(existing, {
      id: "p1",
      kind: "tui",
      cwd: "/repo/b",
      identityRef: { identity: "id-a" },
      workspaceIsolation: false,
    });
    assert.equal(moved.worktreePath, undefined);
    assert.equal(moved.worktreeBranch, undefined);
    assert.equal(moved.lastNativeSessionId, undefined);
    assert.equal(moved.lastRecordId, undefined);
    assert.equal(moved.lastTerminalId, undefined);

    // Changing identity on same cwd keeps worktree but clears resume IDs
    const rebound = reconcileCliPaneEdit(existing, {
      id: "p1",
      kind: "tui",
      cwd: "/repo/a",
      identityRef: { identity: "id-b" },
      workspaceIsolation: false,
    });
    assert.equal(rebound.worktreePath, "/repo/a/.hikoo/wt/p1");
    assert.equal(rebound.worktreeBranch, "feat/a");
    assert.equal(rebound.lastNativeSessionId, undefined);
    assert.equal(rebound.lastRecordId, undefined);

    // Explicitly unchecking worktree detaches reference & clears resume IDs (effective cwd changed)
    const detached = reconcileCliPaneEdit(existing, {
      id: "p1",
      kind: "tui",
      cwd: "/repo/a",
      identityRef: { identity: "id-a" },
      workspaceIsolation: false,
      clearWorktree: true,
    });
    assert.equal(detached.worktreePath, undefined);
    assert.equal(detached.worktreeBranch, undefined);
    assert.equal(detached.lastNativeSessionId, undefined);

    // Fresh launch (resume=false) without returned nativeSessionId clears stale nativeSessionId/recordId
    const freshLaunched = applyCliPaneLaunchResult(
      existing,
      { terminalId: "term-new" },
      { resume: false },
    );
    assert.equal(freshLaunched.lastTerminalId, "term-new");
    assert.equal(freshLaunched.lastNativeSessionId, undefined);
    assert.equal(freshLaunched.lastRecordId, undefined);
  });

  test("B08 + B11: refuses external Shell launch when workspaceIsolation=true and routes Windows launches externally", async () => {
    const isolatedShell = makePane("p-iso", { kind: "shell", cwd: "/repo/a", workspaceIsolation: true });
    assert.deepEqual(canLaunchCliPaneExternally(isolatedShell), {
      allowed: false,
      reason: "shell-isolation-unsupported",
    });

    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const bridge = {
      async invoke<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        return {} as T;
      },
    };

    // B08: isolated Shell on Windows / forceExternal MUST throw and NEVER call terminal.openExternal or terminal.open
    await assert.rejects(
      launchCliPaneSession({
        bridge,
        embeddedSupported: false,
        groupId: "g1",
        pane: isolatedShell,
        isolationUnsupportedMessage: "ISOLATION_UNSUPPORTED",
        missingIdentityMessage: "MISSING_ID",
      }),
      /ISOLATION_UNSUPPORTED/,
    );
    assert.equal(calls.length, 0);

    // B11: non-isolated Shell & TUI on Windows (embeddedSupported=false) route strictly to external RPCs
    const plainShell = makePane("p-sh", { kind: "shell", cwd: "/repo/a", workspaceIsolation: false });
    const tuiPane = makePane("p-ai", { kind: "tui", cwd: "/repo/a", identityRef: { harness: "codex" }, workspaceIsolation: false });
    await launchCliPaneSession({
      bridge,
      embeddedSupported: false,
      groupId: "g1",
      pane: plainShell,
      isolationUnsupportedMessage: "ISOLATION_UNSUPPORTED",
      missingIdentityMessage: "MISSING_ID",
    });
    await launchCliPaneSession({
      bridge,
      embeddedSupported: false,
      groupId: "g1",
      pane: tuiPane,
      isolationUnsupportedMessage: "ISOLATION_UNSUPPORTED",
      missingIdentityMessage: "MISSING_ID",
    });
    assert.deepEqual(
      calls.map((c) => c.method),
      ["terminal.openExternal", "sessions.openTuiExternal"],
    );
  });

  test("B12 + B15: locates zoomed pane in nested tree and prioritizes exact default harness over saved identities", () => {
    const layout = buildPresetLayout("grid-4", ["p1", "p2", "p3", "p4"]);
    assert.equal(layoutContainsPane(layout, "p3"), true);
    assert.equal(layoutContainsPane(layout, "missing"), false);

    // B15: saved custom identity with same harnessId listed BEFORE default harness must NOT hijack onboarding selectedHarnessId
    const resolved = resolveOnboardingCliLaunchRef("codex", [
      {
        id: "identity:custom-codex",
        ref: { identity: "custom-codex" },
        name: "My Custom Codex",
        harnessId: "codex",
        targetId: "codex",
        issues: [],
      },
      {
        id: "harness:codex",
        ref: { harness: "codex" },
        name: "Codex (Default)",
        harnessId: "codex",
        targetId: "codex",
        issues: [],
      },
    ]);
    assert.deepEqual(resolved, { harness: "codex" });
  });
});

describe("v0.1.6 CLI group Harness experience, running reconfig safety & Zoom focus transition", () => {
  test("Counterexample 1: running pane title-only edit never kills; runtime change kills old terminal BEFORE commit/launch; kill failure aborts cleanly", async () => {
    const existingShell = makePane("p1", {
      kind: "shell",
      title: "Build Shell",
      cwd: "/repo/app",
      workspaceIsolation: false,
      lastTerminalId: "term-old-1",
    });
    const runningSession = makeSession("term-old-1", {
      status: "running",
      activity: "active",
      meta: { workbench: true, cliGroupId: "g1", cliPaneId: "p1" },
    });

    // 1. Title-only edit: runtime config unchanged -> 0 kill calls, 0 launch calls, keeps lastTerminalId.
    const titleOnlyNext = reconcileCliPaneEdit(existingShell, {
      id: "p1",
      kind: "shell",
      title: "Renamed Shell",
      cwd: "/repo/app/",
      workspaceIsolation: false,
    });
    assert.equal(didCliPaneRuntimeConfigChange(existingShell, titleOnlyNext), false);
    assert.equal(
      willCliPaneEditChangeRuntime(existingShell, {
        kind: "shell",
        cwd: "/repo/app/",
        workspaceIsolation: false,
        willCreateNewWorktree: false,
        willClearWorktree: false,
      }),
      false,
    );

    const titleEvents: string[] = [];
    let savedPane: CliGroupPane | null = null;
    const titleRes = await applyCliPaneConfigureEdit({
      existing: existingShell,
      liveSession: runningSession,
      nextPane: titleOnlyNext,
      launchNow: true,
      killTerminal: async (tid) => { titleEvents.push(`kill:${tid}`); },
      onSessionKilled: (tid) => { titleEvents.push(`killed:${tid}`); },
      commitPane: async (pane) => {
        titleEvents.push(`commit:${pane.title}`);
        savedPane = pane;
        return pane;
      },
      launchPane: async (pane) => { titleEvents.push(`launch:${pane.id}`); },
    });
    assert.equal(titleRes.committed, true);
    assert.equal(titleRes.runtimeChanged, false);
    assert.equal(titleRes.launched, false);
    assert.deepEqual(titleEvents, ["commit:Renamed Shell"]);
    assert.equal(savedPane!.lastTerminalId, "term-old-1");

    // 2. Running Shell -> AI CLI ("Save & Restart"): strictly kills old terminalId BEFORE commit and sessions.openTui launch.
    const toTuiNext = reconcileCliPaneEdit(existingShell, {
      id: "p1",
      kind: "tui",
      title: "Codex Pane",
      cwd: "/repo/app",
      identityRef: { harness: "codex-cli" },
      workspaceIsolation: false,
    });
    assert.equal(didCliPaneRuntimeConfigChange(existingShell, toTuiNext), true);

    const restartOrder: string[] = [];
    let committedRestartPane: CliGroupPane | null = null;
    const restartRes = await applyCliPaneConfigureEdit({
      existing: existingShell,
      liveSession: runningSession,
      nextPane: toTuiNext,
      launchNow: true,
      killTerminal: async (tid) => { restartOrder.push(`kill:${tid}`); },
      onSessionKilled: (tid) => { restartOrder.push(`killed:${tid}`); },
      commitPane: async (pane) => {
        restartOrder.push(`commit:${pane.kind}:${pane.lastTerminalId ?? "none"}`);
        committedRestartPane = pane;
        return pane;
      },
      launchPane: async (pane) => {
        restartOrder.push(`launch:${pane.kind}:${pane.identityRef?.harness}`);
        return true;
      },
    });
    assert.equal(restartRes.committed, true);
    assert.equal(restartRes.runtimeChanged, true);
    assert.equal(restartRes.killedTerminalId, "term-old-1");
    assert.equal(restartRes.launched, true);
    assert.deepEqual(restartOrder, [
      "kill:term-old-1",
      "killed:term-old-1",
      "commit:tui:none",
      "launch:tui:codex-cli",
    ]);
    assert.equal(committedRestartPane!.lastTerminalId, undefined);

    // 3. Injected terminal.kill failure: aborts modification, does NOT commit or launch new session.
    const failOrder: string[] = [];
    await assert.rejects(
      applyCliPaneConfigureEdit({
        existing: existingShell,
        liveSession: runningSession,
        nextPane: toTuiNext,
        launchNow: true,
        killTerminal: async () => {
          failOrder.push("kill-failed");
          throw new Error("PTY kill permission denied");
        },
        onSessionKilled: () => { failOrder.push("killed"); },
        commitPane: async (pane) => {
          failOrder.push("commit");
          return pane;
        },
        launchPane: async () => { failOrder.push("launch"); },
      }),
      /PTY kill permission denied/,
    );
    assert.deepEqual(failOrder, ["kill-failed"]);

    // 4. NOT_FOUND terminal error (already exited concurrently): proceeds safely to commit & launch.
    const notFoundOrder: string[] = [];
    const notFoundRes = await applyCliPaneConfigureEdit({
      existing: existingShell,
      liveSession: runningSession,
      nextPane: toTuiNext,
      launchNow: false,
      killTerminal: async () => {
        notFoundOrder.push("kill-not-found");
        throw { code: "NOT_FOUND", message: "Terminal not found" };
      },
      onSessionKilled: (tid) => { notFoundOrder.push(`killed:${tid}`); },
      commitPane: async (pane) => {
        notFoundOrder.push(`commit:${pane.kind}`);
        return pane;
      },
      launchPane: async () => { notFoundOrder.push("launch"); },
    });
    assert.equal(notFoundRes.committed, true);
    assert.equal(notFoundRes.launched, false);
    assert.deepEqual(notFoundOrder, ["kill-not-found", "killed:term-old-1", "commit:tui"]);
  });

  test("Counterexample 2: unstarted 0-tool native Harness and live multi-tool Harness resolve clean quick-look summaries", () => {
    const unstartedNativePane = makePane("p-native", {
      kind: "tui",
      cwd: "/repo/app",
      identityRef: { harness: "codex-cli" },
    });
    const nativeSummary = resolveCliPaneHarnessSummary({
      pane: unstartedNativePane,
      identities: [
        {
          id: "harness:codex-cli",
          ref: { harness: "codex-cli" },
          name: "Codex",
          default: true,
          targetId: "codex-cli",
          harnessId: "codex-cli",
          resolvedTools: [],
          issues: [],
        },
      ],
      formatEngineLabel: (id) => (id === "codex-cli" ? "Codex" : id),
    });
    assert.equal(nativeSummary.engineLabel, "Codex");
    assert.equal(nativeSummary.supplySummary, "本地默认");
    assert.deepEqual(nativeSummary.tools, []);
    assert.equal(nativeSummary.toolCount, 0);
    assert.equal(nativeSummary.runtimeToolCount, null);
    assert.equal(nativeSummary.configToolCount, 0);
    assert.equal(nativeSummary.toolsDrifted, false);
    assert.equal(nativeSummary.effectiveCwd, "/repo/app");
    assert.equal(nativeSummary.needsIdentityDetails, false);

    // Running pane with session supplySummary + mounted Skill & MCP tools + worktree branch
    const livePane = makePane("p-live", {
      kind: "tui",
      cwd: "/repo/app",
      worktreePath: "/repo/app/.hikoo/wt/p-live",
      worktreeBranch: "feat/cli-ux",
      identityRef: { identity: "coder-pro" },
    });
    const liveSession = makeSession("term-ai-1", {
      kind: "tui",
      meta: {
        workbench: true,
        targetId: "claude-code",
        supplySummary: "Anthropic Gateway · Primary",
        toolCount: 2,
      },
    });
    const liveSummary = resolveCliPaneHarnessSummary({
      pane: livePane,
      session: liveSession,
      identities: [
        {
          id: "identity:coder-pro",
          ref: { identity: "coder-pro" },
          name: "Coder Pro",
          targetId: "claude-code",
          harnessId: "claude-code",
          model: "claude-opus-4-6",
          resolvedTools: [
            { kind: "skill", id: "sk-review", name: "Code Review", targetId: "sk-review", digest: "d1", sources: ["direct"] },
            { kind: "mcp", id: "mcp-gh", name: "GitHub MCP", targetId: "mcp-gh", digest: "d2", sources: ["direct"] },
          ],
          issues: [],
        },
      ],
      formatEngineLabel: (id) => (id === "claude-code" ? "Claude Code" : id),
    });
    assert.equal(liveSummary.engineLabel, "Claude Code");
    assert.equal(liveSummary.model, "claude-opus-4-6");
    assert.equal(liveSummary.supplySummary, "Anthropic Gateway · Primary");
    assert.equal(liveSummary.toolCount, 2);
    assert.equal(liveSummary.runtimeToolCount, 2);
    assert.equal(liveSummary.configToolCount, 2);
    assert.equal(liveSummary.toolsDrifted, false);
    assert.equal(liveSummary.tools.length, 2);
    assert.equal(liveSummary.effectiveCwd, "/repo/app/.hikoo/wt/p-live");
    assert.equal(liveSummary.worktreeBranch, "feat/cli-ux");
  });

  test("BULL-01/04/05 regressions: block in-flight launch reconfigure, isolate exited mismatch, and surface drifted tool snapshots", async () => {
    // BULL-01: substantive reconfigure while launch is in-flight is rejected before kill/commit/launch; failed launch reports launched=false
    const existingShell = makePane("p1", { kind: "shell", cwd: "/repo/app", workspaceIsolation: false });
    const toTuiNext = reconcileCliPaneEdit(existingShell, {
      id: "p1",
      kind: "tui",
      cwd: "/repo/app",
      identityRef: { harness: "codex-cli" },
      workspaceIsolation: true,
    });
    let sideEffects = 0;
    await assert.rejects(
      applyCliPaneConfigureEdit({
        existing: existingShell,
        isLaunching: true,
        nextPane: toTuiNext,
        launchNow: true,
        killTerminal: async () => { sideEffects += 1; },
        onSessionKilled: () => { sideEffects += 1; },
        commitPane: async (pane) => { sideEffects += 1; return pane; },
        launchPane: async () => { sideEffects += 1; return true; },
      }),
      /启动中/,
    );
    assert.equal(sideEffects, 0);

    const skippedLaunchRes = await applyCliPaneConfigureEdit({
      existing: existingShell,
      isLaunching: false,
      nextPane: toTuiNext,
      launchNow: true,
      killTerminal: async () => {},
      onSessionKilled: () => {},
      commitPane: async (pane) => pane,
      launchPane: async () => false,
    });
    assert.equal(skippedLaunchRes.committed, true);
    assert.equal(skippedLaunchRes.launched, false);

    // BULL-04: substantive edit on exited pane releases stale exited session & matchSessionForPane refuses mismatched exited session
    const exitedClaudePane = makePane("p-exit", {
      kind: "tui",
      cwd: "/repo/dir-a",
      identityRef: { harness: "claude-code" },
      lastTerminalId: "term-exited-1",
    });
    const exitedClaudeSession = makeSession("term-exited-1", {
      kind: "tui",
      status: "exited",
      cwd: "/repo/dir-a",
      meta: {
        cliGroupId: "g1",
        cliPaneId: "p-exit",
        targetId: "claude-code",
        harnessId: "claude-code",
        supplySummary: "Old Gateway",
        toolCount: 3,
      },
    });
    const reconfiguredCodexPane = reconcileCliPaneEdit(exitedClaudePane, {
      id: "p-exit",
      kind: "tui",
      cwd: "/repo/dir-b",
      identityRef: { harness: "codex-cli" },
      workspaceIsolation: false,
    });
    const killedIds: string[] = [];
    const savedExitedEdit = await applyCliPaneConfigureEdit({
      existing: exitedClaudePane,
      liveSession: exitedClaudeSession,
      nextPane: reconfiguredCodexPane,
      launchNow: false,
      killTerminal: async (tid) => { killedIds.push(tid); },
      onSessionKilled: (tid) => { killedIds.push(`cb:${tid}`); },
      commitPane: async (pane) => pane,
      launchPane: async () => true,
    });
    assert.deepEqual(killedIds, ["term-exited-1", "cb:term-exited-1"]);
    assert.equal(savedExitedEdit.pane?.lastTerminalId, undefined);
    // Even if exitedClaudeSession remained in memory, matchSessionForPane must NOT bind it to the reconfigured pane!
    assert.equal(matchSessionForPane("g1", savedExitedEdit.pane!, [exitedClaudeSession]), undefined);
    const summaryAfterReconfig = resolveCliPaneHarnessSummary({
      pane: savedExitedEdit.pane!,
      session: matchSessionForPane("g1", savedExitedEdit.pane!, [exitedClaudeSession]),
      identities: [
        {
          id: "harness:codex-cli",
          ref: { harness: "codex-cli" },
          name: "Codex",
          default: true,
          targetId: "codex-cli",
          harnessId: "codex-cli",
          resolvedTools: [],
          issues: [],
        },
      ],
      formatEngineLabel: (id) => (id === "codex-cli" ? "Codex" : id),
    });
    assert.equal(summaryAfterReconfig.engineLabel, "Codex");
    assert.equal(summaryAfterReconfig.effectiveCwd, "/repo/dir-b");
    assert.equal(summaryAfterReconfig.toolCount, 0);

    // Title-only edit on exited pane preserves lastTerminalId and keeps exited history intact.
    const titleOnlyExited = reconcileCliPaneEdit(exitedClaudePane, {
      id: "p-exit",
      kind: "tui",
      title: "Renamed Exited",
      cwd: "/repo/dir-a",
      identityRef: { harness: "claude-code" },
      workspaceIsolation: false,
    });
    const titleOnlyRes = await applyCliPaneConfigureEdit({
      existing: exitedClaudePane,
      liveSession: exitedClaudeSession,
      nextPane: titleOnlyExited,
      launchNow: false,
      killTerminal: async () => { throw new Error("must not kill exited history on title-only edit"); },
      onSessionKilled: () => { throw new Error("must not clear exited session on title-only edit"); },
      commitPane: async (pane) => pane,
      launchPane: async () => true,
    });
    assert.equal(titleOnlyRes.pane?.lastTerminalId, "term-exited-1");

    // BULL-05: running session snapshot toolCount=0 vs updated identity with 1 MCP -> flags drift cleanly!
    const driftedSummary = resolveCliPaneHarnessSummary({
      pane: makePane("p-drift", { kind: "tui", cwd: "/repo/app", identityRef: { identity: "coder-pro" } }),
      session: makeSession("term-drift", {
        kind: "tui",
        status: "running",
        meta: { workbench: true, targetId: "codex-cli", toolCount: 0 },
      }),
      identities: [
        {
          id: "identity:coder-pro",
          ref: { identity: "coder-pro" },
          name: "Coder Pro",
          targetId: "codex-cli",
          harnessId: "codex-cli",
          resolvedTools: [
            { kind: "mcp", id: "mcp-new", name: "New MCP", targetId: "mcp-new", digest: "d9", sources: ["direct"] },
          ],
          issues: [],
        },
      ],
      formatEngineLabel: (id) => (id === "codex-cli" ? "Codex" : id),
    });
    assert.equal(driftedSummary.runtimeToolCount, 0);
    assert.equal(driftedSummary.configToolCount, 1);
    assert.equal(driftedSummary.toolCount, 0);
    assert.equal(driftedSummary.toolsDrifted, true);
  });

  test("W1-3b (#171): exit ledger prevents late terminal.open or slow terminal.list from regressing exited/removed terminals to running", () => {
    const ledger: CliTerminalExitLedger = new Map();
    let sessions: TerminalSessionInfo[] = [];

    // 1. terminal.exit arrives BEFORE terminal.open RPC resolves
    sessions = applyCliSessionExitToList(
      sessions,
      {
        terminalId: "term-fast-exit",
        workbench: true,
        exitCode: 1,
        signal: null,
        exitedAt: "2026-12-24T10:00:01.000Z",
      },
      ledger,
    );
    sessions = applyCliSessionStartedToList(
      sessions,
      makeSession("term-fast-exit", { status: "running", activity: "active" }),
      ledger,
    );
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.status, "exited");
    assert.equal(sessions[0]!.activity, "exited");
    assert.equal(sessions[0]!.exitCode, 1);

    // Late terminal.state for an already-exited terminal must not regress activity
    sessions = applyCliSessionStateToList(
      sessions,
      { terminalId: "term-fast-exit", workbench: true, activity: "active", lastOutputAt: "2026-12-24T10:00:02.000Z" },
      ledger,
    );
    assert.equal(sessions[0]!.activity, "exited");

    // 2. terminal.exit with removed=true arriving before terminal.open ignores the late running snapshot
    sessions = applyCliSessionExitToList(
      sessions,
      { terminalId: "term-removed", workbench: true, exitCode: null, signal: null, removed: true, exitedAt: "2026-12-24T10:00:02.000Z" },
      ledger,
    );
    sessions = applyCliSessionStartedToList(
      sessions,
      makeSession("term-removed", { status: "running" }),
      ledger,
    );
    assert.equal(sessions.some((s) => s.terminalId === "term-removed"), false);

    // 3. Slow terminal.list snapshot returning stale `running` for exited/killed terminals while a new terminal opened in flight
    sessions = applyCliSessionStartedToList(
      sessions,
      makeSession("term-fresh", { status: "running", activity: "active" }),
      ledger,
    );
    sessions = applyCliSessionKilledToList(sessions, "term-killed", ledger);
    const reconciled = reconcileCliSessionsFromList(
      sessions,
      [
        makeSession("term-fast-exit", { status: "running", activity: "idle" }),
        makeSession("term-killed", { status: "running", activity: "idle" }),
      ],
      ledger,
      true,
    );
    const fastExitRow = reconciled.find((s) => s.terminalId === "term-fast-exit");
    assert.equal(fastExitRow?.status, "exited", "stale terminal.list must not regress exited terminal to running");
    assert.equal(fastExitRow?.exitCode, 1);
    assert.equal(reconciled.some((s) => s.terminalId === "term-killed"), false, "stale terminal.list must not resurrect killed terminal");
    assert.equal(reconciled.some((s) => s.terminalId === "term-fresh"), true, "in-flight newly opened terminal must be preserved");
  });

  test("W1-3b B10 & B2: slow terminal.list does not regress awaiting-input/lastOutputAt on running session, keeps reconcile pure, and prunes vanished non-removed exits", async () => {
    const mod = await import("./cli-group-layout.js");
    const ledger: CliTerminalExitLedger = new Map();
    const olderAt = "2026-12-24T10:00:00.000Z";
    const newerAt = "2026-12-24T10:01:00.000Z";
    let sessions: TerminalSessionInfo[] = [
      makeSession("term-wait", { status: "running", activity: "active", lastOutputAt: olderAt }),
      makeSession("term-other", { status: "running", activity: "idle", lastOutputAt: olderAt }),
    ];

    // Live terminal.state advances term-wait to awaiting-input with newer lastOutputAt while terminal.list is in flight
    sessions = applyCliSessionStateToList(
      sessions,
      { terminalId: "term-wait", workbench: true, activity: "awaiting-input", lastOutputAt: newerAt },
      ledger,
    );
    assert.equal(sessions[0]!.activity, "awaiting-input");

    // Slow terminal.list returns older active snapshot for term-wait, plus valid update for term-other
    const reconciled = reconcileCliSessionsFromList(
      sessions,
      [
        makeSession("term-wait", { status: "running", activity: "active", lastOutputAt: olderAt }),
        makeSession("term-other", { status: "running", activity: "active", lastOutputAt: newerAt }),
      ],
      ledger,
      true,
    );
    const waitRow = reconciled.find((s) => s.terminalId === "term-wait");
    const otherRow = reconciled.find((s) => s.terminalId === "term-other");
    assert.equal(waitRow?.activity, "awaiting-input", "B10: slow terminal.list must not regress awaiting-input back to active");
    assert.equal(waitRow?.lastOutputAt, newerAt, "B10: slow terminal.list must not regress lastOutputAt");
    assert.equal(otherRow?.activity, "active", "B10: untouched sessions must still adopt incoming updates");

    // B2: reconcileCliSessionsFromList must remain pure (never mutate ledger inside React updater)
    ledger.set("term-vanished-exit", {
      terminalId: "term-vanished-exit",
      workbench: true,
      exitCode: 0,
      signal: null,
      exitedAt: newerAt,
    });
    const beforeSize = ledger.size;
    reconcileCliSessionsFromList([], [], ledger, false);
    assert.equal(ledger.size, beforeSize, "B2: reconcileCliSessionsFromList must be pure and not mutate exitLedger");
    assert.equal(typeof mod.pruneCliExitLedger, "function", "B2: pruneCliExitLedger helper must handle external cleanup");
    mod.pruneCliExitLedger(ledger, []);
    assert.equal(ledger.has("term-vanished-exit"), false, "B2: vanished non-removed exited entry must be pruned");
  });
});
