import * as assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  RELAY_WORKSPACE_COLLAPSED_KEY,
  RELAY_WORKSPACE_COLLAPSED_MAX,
  SESSION_STATE_RANK,
  compareSidebarEntries,
  describeCollapsedWorkspaceStatus,
  formatRelayRowSummary,
  groupRelayEntriesByWorkspace,
  isRelayWorkspaceExpanded,
  readCollapsedRelayWorkspaces,
  toggleRelayWorkspaceCollapse,
  writeCollapsedRelayWorkspaces,
  type RelayWorkspaceEntryLike,
} from "./relay-workspace-tree.js";
import { RUNTIME_SORT_RANK } from "./group-runtime-status.js";

function makeRelayEntry(patch: Partial<RelayWorkspaceEntryLike> = {}): RelayWorkspaceEntryLike {
  const workspaceId = patch.workspaceId ?? "ws-alpha";
  const title = patch.title ?? "线程 A";
  return {
    workspaceId,
    workspaceName: "Alpha",
    selectionId: `__relay__:${workspaceId}:${title}`,
    state: "standby",
    sortTs: 1_000,
    title,
    ...patch,
  };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

describe("groupRelayEntriesByWorkspace", () => {
  test("returns empty array for empty input and groups only workspaces with active entries", () => {
    assert.deepEqual(groupRelayEntriesByWorkspace([]), []);

    const groups = groupRelayEntriesByWorkspace([
      makeRelayEntry({ workspaceId: "ws-a", workspaceName: "工程 A", title: "T1", sortTs: 100 }),
      makeRelayEntry({ workspaceId: "ws-b", workspaceName: "工程 B", title: "T2", sortTs: 200 }),
      makeRelayEntry({ workspaceId: "ws-a", workspaceName: "工程 A", title: "T3", sortTs: 300 }),
    ]);

    assert.equal(groups.length, 2);
    assert.deepEqual(
      groups.map((g) => [g.workspaceId, g.workspaceName, g.entries.length]),
      [
        ["ws-a", "工程 A", 2],
        ["ws-b", "工程 B", 1],
      ],
    );
  });

  test("prioritizes attention, then working, then latest activity descending, and preserves compareEntries inside groups", () => {
    const groups = groupRelayEntriesByWorkspace([
      // Standby workspace with newest timestamp overall — must still rank after attention & working
      makeRelayEntry({ workspaceId: "ws-idle-new", workspaceName: "最新待命", state: "standby", sortTs: 9_000, title: "Idle New" }),
      // Standby workspace with older timestamp
      makeRelayEntry({ workspaceId: "ws-idle-old", workspaceName: "较早待命", state: "standby", sortTs: 2_000, title: "Idle Old" }),
      // Working workspace (older ts than idle-new)
      makeRelayEntry({ workspaceId: "ws-work-old", workspaceName: "运行较早", state: "working", sortTs: 3_000, title: "Work A" }),
      // Working workspace (newer ts than work-old) with mixed states inside
      makeRelayEntry({ workspaceId: "ws-work-new", workspaceName: "运行较新", state: "standby", sortTs: 7_000, title: "Standby Newer" }),
      makeRelayEntry({ workspaceId: "ws-work-new", workspaceName: "运行较新", state: "working", sortTs: 4_000, title: "Work B" }),
      makeRelayEntry({ workspaceId: "ws-work-new", workspaceName: "运行较新", state: "working", sortTs: 5_000, title: "Work A" }),
      // Attention workspace (oldest ts overall — must rank first)
      makeRelayEntry({ workspaceId: "ws-attn", workspaceName: "异常工作区", state: "attention", alertKind: "warn", sortTs: 1_000, title: "Warn Thread" }),
      makeRelayEntry({ workspaceId: "ws-attn", workspaceName: "异常工作区", state: "attention", alertKind: "error", sortTs: 900, title: "Error Thread" }),
      makeRelayEntry({ workspaceId: "ws-attn", workspaceName: "异常工作区", state: "working", sortTs: 1_200, title: "Working Sibling" }),
    ]);

    assert.deepEqual(
      groups.map((g) => g.workspaceId),
      ["ws-attn", "ws-work-new", "ws-work-old", "ws-idle-new", "ws-idle-old"],
    );

    // Attention group aggregates error over warn and tracks counts
    const attnGroup = groups[0];
    assert.equal(attnGroup.statusState, "attention");
    assert.equal(attnGroup.alertKind, "error");
    assert.equal(attnGroup.attentionCount, 2);
    assert.equal(attnGroup.workingCount, 1);
    assert.equal(describeCollapsedWorkspaceStatus(attnGroup), "2 个线程需关注");

    // Within ws-work-new, working threads sort before standby even when standby has newer sortTs,
    // and among working threads newer sortTs comes first.
    const workNewGroup = groups[1];
    assert.equal(workNewGroup.statusState, "working");
    assert.equal(workNewGroup.alertKind, undefined);
    assert.equal(workNewGroup.workingCount, 2);
    assert.equal(workNewGroup.latestActivityTs, 7_000);
    assert.equal(describeCollapsedWorkspaceStatus(workNewGroup), "2 个线程运行中");
    assert.deepEqual(
      workNewGroup.entries.map((e) => e.title),
      ["Work A", "Work B", "Standby Newer"],
    );

    // Idle groups report null status indicator
    assert.equal(groups[3].statusState, null);
    assert.equal(describeCollapsedWorkspaceStatus(groups[3]), "");
  });

  test("resolves workspaceName from non-empty sibling or falls back to 工作区 and tie-breaks deterministically", () => {
    const groups = groupRelayEntriesByWorkspace([
      makeRelayEntry({ workspaceId: "ws-2", workspaceName: "   ", sortTs: 500, title: "T1" }),
      makeRelayEntry({ workspaceId: "ws-2", workspaceName: "回填名称", sortTs: 500, title: "T2" }),
      makeRelayEntry({ workspaceId: "ws-1", workspaceName: "", sortTs: 500, title: "T3" }),
    ]);

    assert.deepEqual(
      groups.map((g) => [g.workspaceId, g.workspaceName]),
      [
        ["ws-1", "工作区"],
        ["ws-2", "回填名称"],
      ],
    );
  });
});

describe("collapsed relay workspace persistence", () => {
  test("defaults to empty set (all expanded) when unset, corrupt, or inaccessible", () => {
    const storage = makeMemoryStorage();
    assert.equal(readCollapsedRelayWorkspaces(null).size, 0);
    assert.equal(readCollapsedRelayWorkspaces(storage).size, 0);

    storage.setItem(RELAY_WORKSPACE_COLLAPSED_KEY, "{broken-json");
    assert.equal(readCollapsedRelayWorkspaces(storage).size, 0);

    storage.setItem(RELAY_WORKSPACE_COLLAPSED_KEY, JSON.stringify({ ws: true }));
    assert.equal(readCollapsedRelayWorkspaces(storage).size, 0);

    const throwingStorage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
      removeItem() {
        throw new Error("denied");
      },
    };
    assert.equal(readCollapsedRelayWorkspaces(throwingStorage).size, 0);
    assert.doesNotThrow(() => writeCollapsedRelayWorkspaces(new Set(["ws-a"]), throwingStorage));
    assert.doesNotThrow(() => writeCollapsedRelayWorkspaces(new Set(), throwingStorage));
  });

  test("round-trips collapsed IDs, filters invalid values, removes key when empty, and enforces max cap", () => {
    const storage = makeMemoryStorage();
    writeCollapsedRelayWorkspaces(new Set(["ws-a", " ws-b ", "", "ws-a"]), storage);
    assert.deepEqual(
      Array.from(readCollapsedRelayWorkspaces(storage)),
      ["ws-a", "ws-b"],
    );

    // Tolerates mixed garbage array stored externally
    storage.setItem(RELAY_WORKSPACE_COLLAPSED_KEY, JSON.stringify(["ws-x", 42, null, "  ", "ws-y", "ws-x"]));
    assert.deepEqual(Array.from(readCollapsedRelayWorkspaces(storage)), ["ws-x", "ws-y"]);

    // Clears storage key when all workspaces are expanded again
    writeCollapsedRelayWorkspaces(new Set(), storage);
    assert.equal(storage.getItem(RELAY_WORKSPACE_COLLAPSED_KEY), null);

    // Caps large sets cleanly
    const huge = new Set<string>();
    for (let i = 0; i < RELAY_WORKSPACE_COLLAPSED_MAX + 25; i += 1) {
      huge.add(`ws-${i}`);
    }
    writeCollapsedRelayWorkspaces(huge, storage);
    assert.equal(readCollapsedRelayWorkspaces(storage).size, RELAY_WORKSPACE_COLLAPSED_MAX);
  });
});

describe("isRelayWorkspaceExpanded & toggleRelayWorkspaceCollapse", () => {
  test("defaults expanded, honors persisted collapse, and auto-expands on search or selected thread", () => {
    const collapsed = new Set(["ws-a"]);

    // Default expanded for uncollapsed workspace
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-b",
        collapsedIds: collapsed,
        hasQuery: false,
        hasSelectedEntry: false,
      }),
      true,
    );

    // Collapsed when persisted and neither searching nor containing selected thread
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-a",
        collapsedIds: collapsed,
        hasQuery: false,
        hasSelectedEntry: false,
      }),
      false,
    );

    // Search forces expanded without mutating persisted set
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-a",
        collapsedIds: collapsed,
        hasQuery: true,
        hasSelectedEntry: false,
      }),
      true,
    );
    assert.equal(collapsed.has("ws-a"), true);

    // Selected relay thread inside collapsed workspace auto-expands it
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-a",
        collapsedIds: collapsed,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "__relay__:ws-a:t1",
      }),
      true,
    );
  });

  test("allows manually collapsing the currently selected workspace, then auto-expands again when selection changes", () => {
    const initial = new Set<string>();
    const sel1 = "__relay__:ws-a:t1";
    const sel2 = "__relay__:ws-a:t2";

    // Collapse ws-a while t1 inside it is selected
    const collapsedRes = toggleRelayWorkspaceCollapse({
      workspaceId: "ws-a",
      currentlyExpanded: true,
      collapsedIds: initial,
      hasSelectedEntry: true,
      selectedId: sel1,
    });
    assert.equal(collapsedRes.collapsedIds.has("ws-a"), true);
    assert.deepEqual(collapsedRes.manualCollapseOverride, {
      selectionId: sel1,
      workspaceId: "ws-a",
    });

    // While still on t1, ws-a stays collapsed as requested
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-a",
        collapsedIds: collapsedRes.collapsedIds,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: sel1,
        manualCollapseOverride: collapsedRes.manualCollapseOverride,
      }),
      false,
    );

    // Search still overrides manual collapse
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-a",
        collapsedIds: collapsedRes.collapsedIds,
        hasQuery: true,
        hasSelectedEntry: true,
        selectedId: sel1,
        manualCollapseOverride: collapsedRes.manualCollapseOverride,
      }),
      true,
    );

    // Selecting (or creating) a different thread t2 in ws-a automatically expands ws-a again
    assert.equal(
      isRelayWorkspaceExpanded({
        workspaceId: "ws-a",
        collapsedIds: collapsedRes.collapsedIds,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: sel2,
        manualCollapseOverride: collapsedRes.manualCollapseOverride,
      }),
      true,
    );

    // Clicking again to expand removes ws-a from collapsedIds and clears override
    const expandedRes = toggleRelayWorkspaceCollapse({
      workspaceId: "ws-a",
      currentlyExpanded: false,
      collapsedIds: collapsedRes.collapsedIds,
      hasSelectedEntry: true,
      selectedId: sel1,
    });
    assert.equal(expandedRes.collapsedIds.has("ws-a"), false);
    assert.equal(expandedRes.manualCollapseOverride, null);
  });
});

describe("formatRelayRowSummary", () => {
  test("omits workspace name for grouped child rows while preserving identity fallback", () => {
    assert.equal(
      formatRelayRowSummary({
        identityLabel: "Claude Code",
        workspaceName: "Hikoo",
        includeWorkspaceName: false,
      }),
      "Claude Code",
    );
    assert.equal(
      formatRelayRowSummary({
        identityLabel: "   ",
        workspaceName: "Hikoo",
        includeWorkspaceName: false,
      }),
      "多身份接力",
    );
  });

  test("retains workspace name for pinned and archived rows with fallback when missing", () => {
    assert.equal(
      formatRelayRowSummary({
        identityLabel: "Codex",
        workspaceName: "Vortex",
        includeWorkspaceName: true,
      }),
      "Codex · Vortex",
    );
    assert.equal(
      formatRelayRowSummary({
        identityLabel: "",
        workspaceName: "",
        includeWorkspaceName: true,
      }),
      "工作区",
    );
  });
});

describe("compareSidebarEntries runtime rank alignment", () => {
  test("shares RUNTIME_SORT_RANK with GroupsConfigPage so disabled/no-members precedes paused and completed", () => {
    assert.equal(SESSION_STATE_RANK, RUNTIME_SORT_RANK);
    const entries = [
      { state: "completed" as const, sortTs: 9_000, title: "A-已完成", selectionId: "ws-done" },
      { state: "paused" as const, sortTs: 8_000, title: "A-已暂停", selectionId: "ws-paused" },
      { state: "disabled" as const, sortTs: 1_000, title: "Z-无成员", selectionId: "ws-empty" },
      { state: "standby" as const, sortTs: 2_000, title: "Z-待命", selectionId: "ws-standby" },
      { state: "working" as const, sortTs: 1_500, title: "Z-运行中", selectionId: "ws-working" },
      { state: "attention" as const, sortTs: 500, title: "Z-需关注", selectionId: "ws-attn" },
    ];
    assert.deepEqual(
      [...entries].sort(compareSidebarEntries).map((e) => e.state),
      ["attention", "working", "standby", "disabled", "paused", "completed"],
    );
  });

  test("tie-breaks identical state, activity timestamp, and title deterministically by selectionId", () => {
    const entries = [
      { state: "standby" as const, sortTs: 5_000, title: "同名项目组", selectionId: "demo-extra" },
      { state: "standby" as const, sortTs: 5_000, title: "同名项目组", selectionId: "demo" },
    ];
    assert.deepEqual(
      [...entries].sort(compareSidebarEntries).map((e) => e.selectionId),
      ["demo", "demo-extra"],
    );
  });
});
