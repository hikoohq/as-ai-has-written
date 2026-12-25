import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLI_ROW_COLLAPSED_KEY,
  GROUP_ROW_COLLAPSED_KEY,
  GROUP_ROW_EXPANDED_KEY,
  SIDEBAR_ROW_COLLAPSED_MAX,
  buildArchiveCompletedPlan,
  buildUndoArchivedCompletedItems,
  compareGroupsByRuntime,
  compareGroupsBySortKey,
  DEFAULT_GROUP_CONFIG_SORT,
  deriveGroupRuntimeStatus,
  deriveSidebarIndicator,
  filterVisibleActiveMembers,
  getGroupActivityTs,
  isRowChildrenExpanded,
  readCollapsedRowIds,
  reconcileLatchedWorkspaceId,
  RUNTIME_SORT_RANK,
  toggleCollapsedRowId,
  toggleRowExpandOverride,
  writeCollapsedRowIds,
  type GroupRuntimeInput,
  type GroupRuntimeSortInput,
} from "./group-runtime-status.js";
import type { GroupActiveMemberSummary } from "./types.js";

function makeGroup(patch: Partial<GroupRuntimeInput> = {}): GroupRuntimeInput {
  return {
    workspaceId: "ws-1",
    members: 3,
    lifecycle: "active",
    ...patch,
  };
}

test("deriveGroupRuntimeStatus maps completed to ok + check icon regardless of counts", () => {
  const status = deriveGroupRuntimeStatus(
    makeGroup({ lifecycle: "completed", runningCount: 0, errorCount: 1 }),
  );
  assert.equal(status.visualState, "completed");
  assert.equal(status.tone, "ok");
  assert.equal(status.icon, "check");
  assert.equal(status.cardLabel, "已归档");
});

test("deriveGroupRuntimeStatus prioritizes paused over historical blocked/idle alerts unless real stop errors remain", () => {
  const pausedWithBlocked = deriveGroupRuntimeStatus(
    makeGroup({
      lifecycle: "paused",
      errorCount: 0,
      progress: {
        status: "blocked",
        blockedCount: 2,
      },
    }),
    { workspaceId: "ws-1" },
  );
  assert.equal(pausedWithBlocked.visualState, "paused");
  assert.equal(pausedWithBlocked.tone, "idle");
  assert.equal(pausedWithBlocked.cardLabel, "已暂停");

  const pausedWithStopError = deriveGroupRuntimeStatus(
    makeGroup({
      lifecycle: "paused",
      errorCount: 1,
      progress: {
        status: "blocked",
        blockedCount: 2,
      },
    }),
  );
  assert.equal(pausedWithStopError.visualState, "attention");
  assert.equal(pausedWithStopError.alertKind, "error");
  assert.equal(pausedWithStopError.tone, "error");
  assert.equal(pausedWithStopError.cardLabel, "异常 · 1 人");
});

test("deriveGroupRuntimeStatus prioritizes blocked/error over paused and working", () => {
  const blocked = deriveGroupRuntimeStatus(
    makeGroup({
      runningCount: 2,
      progress: {
        status: "blocked",
        blockedCount: 2,
      },
    }),
  );
  assert.equal(blocked.visualState, "attention");
  assert.equal(blocked.alertKind, "error");
  assert.equal(blocked.tone, "error");
  assert.equal(blocked.cardLabel, "阻塞 · 2 项");

  const errored = deriveGroupRuntimeStatus(makeGroup({ errorCount: 1, runningCount: 1 }));
  assert.equal(errored.visualState, "attention");
  assert.equal(errored.alertKind, "error");
  assert.equal(errored.tone, "error");
  assert.equal(errored.cardLabel, "异常 · 1 人");
});

test("deriveGroupRuntimeStatus maps idle alert exclusively to waiting tone", () => {
  const status = deriveGroupRuntimeStatus(makeGroup({ runningCount: 0 }), { workspaceId: "ws-1" });
  assert.equal(status.visualState, "attention");
  assert.equal(status.alertKind, "warn");
  assert.equal(status.tone, "waiting");
  assert.equal(status.cardLabel, "空闲提醒");
  assert.equal(status.pendingCount, 1);
});

test("deriveGroupRuntimeStatus aggregates pendingBoundaryApprovals with idleAlert while error/paused/completed stay clean", () => {
  const boundaryOnly = deriveGroupRuntimeStatus(makeGroup({ pendingBoundaryApprovals: 2, runningCount: 1 }));
  assert.equal(boundaryOnly.visualState, "attention");
  assert.equal(boundaryOnly.alertKind, "warn");
  assert.equal(boundaryOnly.tone, "waiting");
  assert.equal(boundaryOnly.pendingCount, 2);
  assert.equal(boundaryOnly.cardLabel, "待审批 · 2 项");

  const boundaryPlusIdle = deriveGroupRuntimeStatus(
    makeGroup({ pendingBoundaryApprovals: 2 }),
    { workspaceId: "ws-1" },
  );
  assert.equal(boundaryPlusIdle.visualState, "attention");
  assert.equal(boundaryPlusIdle.alertKind, "warn");
  assert.equal(boundaryPlusIdle.pendingCount, 3);
  assert.equal(boundaryPlusIdle.cardLabel, "待处理 · 3 项");

  const errorBeatsPending = deriveGroupRuntimeStatus(
    makeGroup({ errorCount: 1, pendingBoundaryApprovals: 2 }),
    { workspaceId: "ws-1" },
  );
  assert.equal(errorBeatsPending.visualState, "attention");
  assert.equal(errorBeatsPending.alertKind, "error");
  assert.equal(errorBeatsPending.pendingCount, 0);

  const completed = deriveGroupRuntimeStatus(makeGroup({ lifecycle: "completed", pendingBoundaryApprovals: 3 }));
  assert.equal(completed.visualState, "completed");
  assert.equal(completed.pendingCount, 0);

  const paused = deriveGroupRuntimeStatus(makeGroup({ lifecycle: "paused", pendingBoundaryApprovals: 3 }));
  assert.equal(paused.visualState, "paused");
  assert.equal(paused.pendingCount, 0);
});

test("deriveSidebarIndicator enforces strict 5-level mutually exclusive priority (error > pending > unread > working > idle)", () => {
  // 1. error beats pending + unread + working
  assert.deepEqual(
    deriveSidebarIndicator({ state: "attention", alertKind: "error", pendingCount: 4, unread: true }),
    { kind: "error" },
  );

  // 2. pending beats unread + working, with exact numeric count and 99+ cap
  assert.deepEqual(
    deriveSidebarIndicator({ state: "attention", alertKind: "warn", pendingCount: 2, unread: true }),
    { kind: "pending", count: 2, badgeText: "2" },
  );
  assert.deepEqual(
    deriveSidebarIndicator({ state: "working", pendingCount: 1, unread: true }),
    { kind: "pending", count: 1, badgeText: "1" },
  );
  assert.deepEqual(
    deriveSidebarIndicator({ state: "attention", alertKind: "warn", pendingCount: 0, unread: true }),
    { kind: "pending", count: 1, badgeText: "1" },
  );
  assert.deepEqual(
    deriveSidebarIndicator({ state: "attention", alertKind: "warn", pendingCount: 120, unread: true }),
    { kind: "pending", count: 120, badgeText: "99+" },
  );

  // 3. unread beats working when no error/pending
  assert.deepEqual(
    deriveSidebarIndicator({ state: "working", pendingCount: 0, unread: true }),
    { kind: "unread" },
  );
  assert.deepEqual(
    deriveSidebarIndicator({ state: "standby", unread: true }),
    { kind: "unread" },
  );

  // 4. working when no error/pending/unread
  assert.deepEqual(
    deriveSidebarIndicator({ state: "working", pendingCount: 0, unread: false }),
    { kind: "working" },
  );

  // 5. resting states
  assert.deepEqual(deriveSidebarIndicator({ state: "completed", unread: false }), { kind: "completed" });
  assert.deepEqual(deriveSidebarIndicator({ state: "paused", unread: false }), { kind: "paused" });
  assert.deepEqual(deriveSidebarIndicator({ state: "disabled", unread: false }), { kind: "disabled" });
  assert.deepEqual(deriveSidebarIndicator({ state: "standby", unread: false }), { kind: "standby" });
});

test("deriveGroupRuntimeStatus distinguishes working, standby (info), paused (idle), and empty", () => {
  const working = deriveGroupRuntimeStatus(makeGroup({ runningCount: 2, onlineCount: 3 }));
  assert.equal(working.visualState, "working");
  assert.equal(working.tone, "working");
  assert.equal(working.cardLabel, "运行中 · 2 人");

  const standbyOnline = deriveGroupRuntimeStatus(makeGroup({ runningCount: 0, onlineCount: 2 }));
  assert.equal(standbyOnline.visualState, "standby");
  assert.equal(standbyOnline.tone, "info");
  assert.equal(standbyOnline.cardLabel, "待命 · 2 空闲");

  const standbyCold = deriveGroupRuntimeStatus(makeGroup({ runningCount: 0, onlineCount: 0 }));
  assert.equal(standbyCold.visualState, "standby");
  assert.equal(standbyCold.tone, "info");
  assert.equal(standbyCold.cardLabel, "待命");

  const paused = deriveGroupRuntimeStatus(makeGroup({ lifecycle: "paused" }));
  assert.equal(paused.visualState, "paused");
  assert.equal(paused.tone, "idle");
  assert.equal(paused.cardLabel, "已暂停");

  const empty = deriveGroupRuntimeStatus(makeGroup({ members: 0 }));
  assert.equal(empty.visualState, "disabled");
  assert.equal(empty.tone, "idle");
  assert.equal(empty.cardLabel, "无成员");
});

test("buildArchiveCompletedPlan collects only unarchived completed groups and preserves pinned on undo", () => {
  const groups: GroupRuntimeInput[] = [
    makeGroup({ workspaceId: "ws-active", lifecycle: "active" }),
    makeGroup({ workspaceId: "ws-paused", lifecycle: "paused" }),
    makeGroup({ workspaceId: "ws-done-pinned", lifecycle: "completed" }),
    makeGroup({ workspaceId: "ws-done-plain", lifecycle: "completed" }),
    makeGroup({ workspaceId: "ws-done-archived", lifecycle: "completed" }),
  ];

  const plan = buildArchiveCompletedPlan(groups, {
    pinned: ["group:ws-done-pinned", "group:ws-active"],
    archived: ["group:ws-done-archived"],
  });

  assert.equal(plan.count, 2);
  assert.deepEqual(plan.workspaceIds, ["ws-done-pinned", "ws-done-plain"]);
  assert.deepEqual(plan.archiveItems, [
    { key: "group:ws-done-pinned", archived: true },
    { key: "group:ws-done-plain", archived: true },
  ]);
  assert.deepEqual(plan.undoItems, [
    { key: "group:ws-done-pinned", archived: false, pinned: true },
    { key: "group:ws-done-plain", archived: false },
  ]);
});

function makeSortableGroup(patch: Partial<GroupRuntimeSortInput> = {}): GroupRuntimeSortInput {
  return {
    workspaceId: "ws-1",
    name: "项目组 1",
    members: 3,
    lifecycle: "active",
    ...patch,
  };
}

test("buildUndoArchivedCompletedItems builds exact restore payload from server receipt", () => {
  const undo = buildUndoArchivedCompletedItems([
    { key: "group:ws-1", wasPinned: true },
    { key: "group:ws-2", wasPinned: false },
  ]);
  assert.deepEqual(undo, [
    { key: "group:ws-1", archived: false, pinned: true },
    { key: "group:ws-2", archived: false },
  ]);
});

test("RUNTIME_SORT_RANK and compareGroupsByRuntime order attention -> working -> standby -> disabled -> paused -> completed", () => {
  assert.deepEqual(RUNTIME_SORT_RANK, {
    attention: 0,
    working: 1,
    standby: 2,
    disabled: 3,
    paused: 4,
    completed: 5,
  });

  const alerts = new Map([["ws-idle", { workspaceId: "ws-idle" }]]);
  const groups: GroupRuntimeSortInput[] = [
    makeSortableGroup({ workspaceId: "ws-done", name: "A-已完成", lifecycle: "completed", lastActivityAt: "2026-12-11T09:00:00Z" }),
    makeSortableGroup({ workspaceId: "ws-paused", name: "A-已暂停", lifecycle: "paused", lastActivityAt: "2026-12-11T09:30:00Z" }),
    makeSortableGroup({ workspaceId: "ws-empty", name: "Z-无成员", lifecycle: "active", members: 0, lastActivityAt: "2026-12-01T00:00:00Z" }),
    makeSortableGroup({ workspaceId: "ws-standby", name: "Z-待命", lifecycle: "active", members: 2, runningCount: 0, lastActivityAt: "2026-12-02T00:00:00Z" }),
    makeSortableGroup({ workspaceId: "ws-working", name: "Z-运行中", lifecycle: "active", members: 2, runningCount: 1, lastActivityAt: "2026-12-01T00:00:00Z" }),
    makeSortableGroup({ workspaceId: "ws-idle", name: "Z-空闲提醒", lifecycle: "active", members: 2, runningCount: 0, lastActivityAt: "2026-12-01T00:00:00Z" }),
    makeSortableGroup({ workspaceId: "ws-error", name: "Z-阻塞异常", lifecycle: "active", members: 2, errorCount: 1, lastActivityAt: "2026-12-05T00:00:00Z" }),
  ];

  const ordered = [...groups].sort((a, b) => compareGroupsByRuntime(a, b, alerts));
  assert.deepEqual(
    ordered.map((g) => g.workspaceId),
    ["ws-error", "ws-idle", "ws-working", "ws-standby", "ws-empty", "ws-paused", "ws-done"],
  );
});

test("compareGroupsByRuntime tie-breaks same rank by latest activity desc, then name, then workspaceId", () => {
  const groups: GroupRuntimeSortInput[] = [
    makeSortableGroup({ workspaceId: "ws-b", name: "同时间", members: 2, lastActivityAt: "2026-12-10T10:00:00Z" }),
    makeSortableGroup({ workspaceId: "ws-a", name: "同时间", members: 2, lastActivityAt: "2026-12-10T10:00:00Z" }),
    makeSortableGroup({
      workspaceId: "ws-progress-newer",
      name: "进度更新最新",
      members: 2,
      lastActivityAt: "2026-12-09T10:00:00Z",
      progress: { status: "in_progress", blockedCount: 0, updatedAt: "2026-12-11T08:00:00Z" },
    }),
    makeSortableGroup({
      workspaceId: "ws-active-since",
      name: "刚启动",
      members: 2,
      activeSince: "2026-12-11T07:00:00Z",
    }),
    makeSortableGroup({ workspaceId: "ws-invalid", name: "阿尔法", members: 2, lastActivityAt: "not-a-date" }),
    makeSortableGroup({ workspaceId: "ws-none", name: "贝塔", members: 2 }),
  ];

  assert.equal(getGroupActivityTs(groups[4]), 0);
  const ordered = [...groups].sort((a, b) => compareGroupsByRuntime(a, b));
  assert.deepEqual(
    ordered.map((g) => g.workspaceId),
    ["ws-progress-newer", "ws-active-since", "ws-a", "ws-b", "ws-invalid", "ws-none"],
  );
});

test("compareGroupsBySortKey defaults to runtime status and supports manual name/members switches", () => {
  assert.equal(DEFAULT_GROUP_CONFIG_SORT, "lifecycle");
  const groups: GroupRuntimeSortInput[] = [
    makeSortableGroup({ workspaceId: "ws-paused", name: "Alpha", lifecycle: "paused", members: 8 }),
    makeSortableGroup({ workspaceId: "ws-working", name: "Zulu", lifecycle: "active", runningCount: 1, members: 2 }),
    makeSortableGroup({ workspaceId: "ws-empty", name: "Bravo", lifecycle: "active", members: 0 }),
  ];

  assert.deepEqual(
    [...groups].sort((a, b) => compareGroupsBySortKey(a, b, DEFAULT_GROUP_CONFIG_SORT)).map((g) => g.workspaceId),
    ["ws-working", "ws-empty", "ws-paused"],
  );
  assert.deepEqual(
    [...groups].sort((a, b) => compareGroupsBySortKey(a, b, undefined)).map((g) => g.workspaceId),
    ["ws-working", "ws-empty", "ws-paused"],
  );
  assert.deepEqual(
    [...groups].sort((a, b) => compareGroupsBySortKey(a, b, "name")).map((g) => g.workspaceId),
    ["ws-paused", "ws-empty", "ws-working"],
  );
  assert.deepEqual(
    [...groups].sort((a, b) => compareGroupsBySortKey(a, b, "members")).map((g) => g.workspaceId),
    ["ws-paused", "ws-working", "ws-empty"],
  );
});

test("reconcileLatchedWorkspaceId locks displayed group when clean and protects dirty drafts from re-sort", () => {
  // Initial mount: selectedWsId=null latches to sorted first displayed group "ws-alpha".
  assert.equal(reconcileLatchedWorkspaceId(null, "ws-alpha", false), "ws-alpha");
  // Once latched, staying on the same displayed group is a no-op.
  assert.equal(reconcileLatchedWorkspaceId("ws-alpha", "ws-alpha", false), "ws-alpha");
  // Filter change without dirty draft latches to the fallback displayed group.
  assert.equal(reconcileLatchedWorkspaceId("ws-alpha", "ws-paused", false), "ws-paused");
  // With dirty draft, never overwrite selectedWsId even if displayedWsId differs.
  assert.equal(reconcileLatchedWorkspaceId("ws-alpha", "ws-beta", true), "ws-alpha");
  // Empty list / loading preserves existing selectedWsId until a concrete item is displayed.
  assert.equal(reconcileLatchedWorkspaceId("ws-alpha", null, false), "ws-alpha");
});

test("Option 1 hard guard: filterVisibleActiveMembers keeps ONLY running/starting/error/exited/unknown and strictly drops stopped & idle", () => {
  const mixed = [
    { memberId: "m-run", name: "Runner", state: "running", harness: "codex-cli" },
    { memberId: "m-start", name: "Starter", state: "starting", harness: "claude-code" },
    { memberId: "m-err", name: "Broken", state: "error", identity: "neko" },
    { memberId: "m-exit", name: "Crashed", state: "exited", harness: "codex-cli" },
    { memberId: "m-unk", name: "Unknown", state: "unknown", harness: "codex-cli" },
    // Adversarial/leaked entries that Option 1 MUST NEVER allow through:
    { memberId: "m-idle", name: "IdleSeat", state: "idle" },
    { memberId: "m-stop", name: "StoppedSeat", state: "stopped" },
    { memberId: "   ", name: "BlankId", state: "running" },
  ] as unknown as GroupActiveMemberSummary[];

  const filtered = filterVisibleActiveMembers(mixed);
  assert.deepEqual(
    filtered.map((m) => [m.memberId, m.state]),
    [
      ["m-run", "running"],
      ["m-start", "starting"],
      ["m-err", "error"],
      ["m-exit", "exited"],
      ["m-unk", "unknown"],
    ],
  );
  assert.equal(
    filtered.filter((m) => (m.state as string) === "stopped" || (m.state as string) === "idle").length,
    0,
  );
  assert.deepEqual(filterVisibleActiveMembers(undefined), []);
  assert.deepEqual(filterVisibleActiveMembers([]), []);
});

test("Sidebar row collapse state: 0 children never expands (even under search), toggle persists with LRU 200 cap, search auto-expands non-empty rows", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };

  // 0 active children -> NEVER expanded (neither default nor under search).
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-empty", collapsedIds: new Set(), hasQuery: false, childCount: 0 }),
    false,
  );
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-empty", collapsedIds: new Set(), hasQuery: true, childCount: 0 }),
    false,
  );

  // >= 1 children -> defaults expanded; toggle collapses & persists; search auto-expands without mutating storage.
  let collapsed = readCollapsedRowIds(GROUP_ROW_COLLAPSED_KEY, storage);
  assert.equal(collapsed.size, 0);
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-1", collapsedIds: collapsed, hasQuery: false, childCount: 2 }),
    true,
  );

  collapsed = toggleCollapsedRowId("ws-1", collapsed);
  writeCollapsedRowIds(GROUP_ROW_COLLAPSED_KEY, collapsed, storage);
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-1", collapsedIds: collapsed, hasQuery: false, childCount: 2 }),
    false,
  );
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-1", collapsedIds: collapsed, hasQuery: true, childCount: 2 }),
    true,
  );
  assert.deepEqual([...readCollapsedRowIds(GROUP_ROW_COLLAPSED_KEY, storage)], ["ws-1"]);

  // LRU 200 cap on CLI row persistence.
  const many = new Set<string>();
  for (let i = 0; i < SIDEBAR_ROW_COLLAPSED_MAX + 25; i += 1) {
    many.add(`cli-${i}`);
  }
  writeCollapsedRowIds(CLI_ROW_COLLAPSED_KEY, many, storage);
  const reloaded = readCollapsedRowIds(CLI_ROW_COLLAPSED_KEY, storage);
  assert.equal(reloaded.size, SIDEBAR_ROW_COLLAPSED_MAX);
  assert.equal(reloaded.has("cli-0"), false);
  assert.equal(reloaded.has(`cli-${SIDEBAR_ROW_COLLAPSED_MAX + 24}`), true);
});

test("Item 3 defaultExpanded=false rows default collapsed, expand via expandedIds, and transition cleanly across lifecycles", () => {
  assert.equal(GROUP_ROW_EXPANDED_KEY, "written.group-row-expanded");
  let collapsedIds = new Set<string>();
  let expandedIds = new Set<string>();

  // Paused/completed idle group (defaultExpanded: false) defaults collapsed, expands under search.
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-paused", collapsedIds, expandedIds, defaultExpanded: false, hasQuery: false, childCount: 1 }),
    false,
  );
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-paused", collapsedIds, expandedIds, defaultExpanded: false, hasQuery: true, childCount: 1 }),
    true,
  );

  // Clicking chevron adds to expandedIds; clicking again collapses.
  ({ collapsedIds, expandedIds } = toggleRowExpandOverride({
    rowId: "ws-paused",
    defaultExpanded: false,
    collapsedIds,
    expandedIds,
  }));
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-paused", collapsedIds, expandedIds, defaultExpanded: false, hasQuery: false, childCount: 1 }),
    true,
  );
  // Resuming to active (defaultExpanded: true) and clicking collapse clears expandedIds and records in collapsedIds.
  ({ collapsedIds, expandedIds } = toggleRowExpandOverride({
    rowId: "ws-paused",
    defaultExpanded: true,
    collapsedIds,
    expandedIds,
  }));
  assert.equal(expandedIds.has("ws-paused"), false);
  assert.equal(collapsedIds.has("ws-paused"), true);
  assert.equal(
    isRowChildrenExpanded({ rowId: "ws-paused", collapsedIds, expandedIds, defaultExpanded: true, hasQuery: false, childCount: 1 }),
    false,
  );
});
