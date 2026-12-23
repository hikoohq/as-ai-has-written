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
  buildPresetLayout,
  clampCliSplitRatio,
  collectLayoutPaneIds,
  consumeCliNavDedupe,
  cycleLayoutPaneId,
  deriveCliPaneRuntime,
  removePaneFromGroup,
  resolveTargetCliGroupForExternalLaunch,
  splitLayoutPane,
  stripCliNavParamsFromHash,
  summarizeCliGroupRuntime,
  summarizeCliSectionRuntime,
  updateLayoutSplitRatio,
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

describe("v0.1.6 sidebar 4-section custom ordering", () => {
  test("normalizes missing, partial, duplicate, or invalid legacy sectionOrder safely", () => {
    assert.deepEqual(normalizeSidebarSectionOrder(undefined), DEFAULT_SORTABLE_SIDEBAR_SECTIONS);
    assert.deepEqual(normalizeSidebarSectionOrder([]), ["secretary", "group", "relay", "cli"]);
    assert.deepEqual(
      normalizeSidebarSectionOrder(["cli", "unknown", "cli", "group"]),
      ["cli", "group", "secretary", "relay"],
    );
  });

  test("moves and drag-reorders sections while clamping out-of-bounds moves", () => {
    const start = ["secretary", "group", "relay", "cli"] as const;
    assert.deepEqual(moveSidebarSection(start, "secretary", -1), ["secretary", "group", "relay", "cli"]);
    assert.deepEqual(moveSidebarSection(start, "cli", 1), ["secretary", "group", "relay", "cli"]);
    assert.deepEqual(moveSidebarSection(start, "cli", -1), ["secretary", "group", "cli", "relay"]);
    assert.deepEqual(reorderSidebarSections(start, "cli", "secretary"), ["cli", "secretary", "group", "relay"]);
    assert.deepEqual(reorderSidebarSections(start, "group", "group"), ["secretary", "group", "relay", "cli"]);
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

  test("new CLI group CSS & TSX keep 0 hardcoded #hex, 0 transition:all, 0 bare z-index, and 0 native select/confirm", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = existsSync(join(here, "CliGroupWorkspaceView.tsx")) ? here : resolve(here, "../../../ui/src");
    const cssRaw = readFileSync(resolve(uiSrcDir, "styles/cli-groups.css"), "utf8");
    const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, "");
    const tsx = readFileSync(resolve(uiSrcDir, "CliGroupWorkspaceView.tsx"), "utf8");
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "cli-groups.css must not hardcode #hex colors");
    assert.doesNotMatch(css, /transition\s*:\s*all\b/i, "cli-groups.css must not use transition: all");
    assert.doesNotMatch(css, /z-index\s*:\s*\d+/i, "cli-groups.css must not use bare numeric z-index");
    assert.doesNotMatch(tsx, /<select\b/i, "CliGroupWorkspaceView.tsx must not use native <select>");
    assert.doesNotMatch(tsx, /window\.confirm\s*\(/, "CliGroupWorkspaceView.tsx must use ConfirmDialog, not window.confirm");
  });
});
