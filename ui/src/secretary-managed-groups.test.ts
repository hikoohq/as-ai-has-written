import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  partitionManagedGroups,
  readSecretaryGroupsCollapsed,
  resolveArchivedVisibility,
  SECRETARY_GROUPS_COLLAPSED_KEY,
  writeSecretaryGroupsCollapsed,
  type ManagedGroupLike,
} from "./secretary-managed-groups.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe("secretary managed groups bar preference (#4)", () => {
  it("defaults to collapsed (true) when absent, invalid, or storage throws; expands only on '0'", () => {
    assert.equal(SECRETARY_GROUPS_COLLAPSED_KEY, "written.sec-groups-collapsed");
    assert.equal(readSecretaryGroupsCollapsed(memoryStorage()), true);
    assert.equal(readSecretaryGroupsCollapsed(memoryStorage({ [SECRETARY_GROUPS_COLLAPSED_KEY]: "1" })), true);
    assert.equal(readSecretaryGroupsCollapsed(memoryStorage({ [SECRETARY_GROUPS_COLLAPSED_KEY]: "unexpected" })), true);
    assert.equal(readSecretaryGroupsCollapsed(memoryStorage({ [SECRETARY_GROUPS_COLLAPSED_KEY]: "0" })), false);
    assert.equal(readSecretaryGroupsCollapsed(null), true);
    assert.equal(
      readSecretaryGroupsCollapsed({
        getItem() {
          throw new Error("SecurityError");
        },
      }),
      true,
    );
  });

  it("persists collapsed and expanded state across remount reads and tolerates write errors", () => {
    const store = memoryStorage();
    writeSecretaryGroupsCollapsed(false, store);
    assert.equal(readSecretaryGroupsCollapsed(store), false);
    assert.equal(store.dump()[SECRETARY_GROUPS_COLLAPSED_KEY], "0");

    writeSecretaryGroupsCollapsed(true, store);
    assert.equal(readSecretaryGroupsCollapsed(store), true);
    assert.equal(store.dump()[SECRETARY_GROUPS_COLLAPSED_KEY], "1");

    assert.doesNotThrow(() =>
      writeSecretaryGroupsCollapsed(false, {
        setItem() {
          throw new Error("QuotaExceededError");
        },
      }),
    );
  });
});

describe("partitionManagedGroups (#4)", () => {
  const sampleGroups: ManagedGroupLike[] = [
    { workspaceId: "ws-done-1", name: "已归档组 A", lifecycle: "completed", secretaryId: "sec-chief" },
    { workspaceId: "ws-co-active", name: "协管活跃组", lifecycle: "active", secretaryId: "sec-other", coSecretaryIds: ["sec-chief"] },
    { workspaceId: "ws-paused-1", name: "暂停主责组", lifecycle: "paused", secretaryId: "sec-chief" },
    { workspaceId: "ws-active-1", name: "主责活跃组 1", lifecycle: "active", secretaryId: "sec-chief" },
    { workspaceId: "ws-co-done", name: "协管完成组", lifecycle: "completed", secretaryId: "sec-other", coSecretaryIds: ["sec-chief"] },
    { workspaceId: "ws-unrelated", name: "无关组", lifecycle: "active", secretaryId: "sec-other" },
    { workspaceId: "ws-active-2", name: "主责活跃组 2", secretaryId: "sec-chief" },
  ];

  it("deduplicates primary + co overlap and duplicate group records while counting only visible groups", () => {
    const duplicated: ManagedGroupLike[] = [
      ...sampleGroups,
      { workspaceId: "ws-active-1", name: "重复记录", lifecycle: "active", secretaryId: "sec-chief" },
    ];
    const result = partitionManagedGroups(
      duplicated,
      "sec-chief",
      ["ws-done-1", "ws-paused-1", "ws-active-1", "ws-active-2", "ws-stale-missing"],
      ["ws-active-1", "ws-co-active", "ws-co-done"],
    );

    assert.equal(result.totalCount, 6);
    assert.equal(result.activeCount, 3);
    assert.equal(result.archivedCount, 3);

    // Active groups come first: primary before co, preserving original order.
    assert.deepEqual(
      result.active.map((e) => [e.group.workspaceId, e.role, e.lifecycle]),
      [
        ["ws-active-1", "primary", "active"],
        ["ws-active-2", "primary", "active"],
        ["ws-co-active", "co", "active"],
      ],
    );

    // Archived groups follow: paused before completed, primary before co within each tier.
    assert.deepEqual(
      result.archived.map((e) => [e.group.workspaceId, e.role, e.lifecycle]),
      [
        ["ws-paused-1", "primary", "paused"],
        ["ws-done-1", "primary", "completed"],
        ["ws-co-done", "co", "completed"],
      ],
    );

    // allManagedGroupIds keeps full id union (including backend-reported ids) for task overview filtering.
    assert.equal(result.allManagedGroupIds.has("ws-active-1"), true);
    assert.equal(result.allManagedGroupIds.has("ws-co-active"), true);
    assert.equal(result.allManagedGroupIds.has("ws-stale-missing"), true);
    assert.equal(result.allManagedGroupIds.has("ws-unrelated"), false);
  });

  it("derives co-managed groups from group.coSecretaryIds when coManagedGroupIds is omitted", () => {
    const result = partitionManagedGroups(sampleGroups, "sec-chief", ["ws-active-1"]);
    assert.deepEqual(
      result.all.map((e) => [e.group.workspaceId, e.role]),
      [
        ["ws-active-1", "primary"],
        ["ws-co-active", "co"],
        ["ws-co-done", "co"],
      ],
    );
    assert.equal(result.activeCount, 2);
    assert.equal(result.archivedCount, 1);
  });

  it("handles empty managed group sets cleanly", () => {
    const result = partitionManagedGroups(sampleGroups, "sec-nobody", [], []);
    assert.equal(result.totalCount, 0);
    assert.equal(result.activeCount, 0);
    assert.equal(result.archivedCount, 0);
    assert.deepEqual(result.all, []);
  });

  it("moves workspaceArchived and sidebar-archived groups into the inactive bucket (#AH)", () => {
    const groupsWithArchived: ManagedGroupLike[] = [
      { workspaceId: "ws-active", name: "活跃组", lifecycle: "active", secretaryId: "sec-chief" },
      { workspaceId: "ws-ws-archived", name: "工作区归档组", lifecycle: "active", workspaceArchived: true, secretaryId: "sec-chief" },
      { workspaceId: "ws-side-archived", name: "侧栏归档组", lifecycle: "active", secretaryId: "sec-chief" },
      { workspaceId: "ws-pinned", name: "置顶覆盖侧栏归档", lifecycle: "active", secretaryId: "sec-chief" },
      { workspaceId: "ws-co-side", name: "协管侧栏归档", lifecycle: "active", secretaryId: "sec-other", coSecretaryIds: ["sec-chief"] },
    ];
    const listPrefs = {
      pinned: ["group:ws-pinned"],
      archived: ["group:ws-side-archived", "group:ws-pinned", "group:ws-co-side"],
    };
    const result = partitionManagedGroups(
      groupsWithArchived,
      "sec-chief",
      ["ws-active", "ws-ws-archived", "ws-side-archived", "ws-pinned"],
      ["ws-co-side"],
      listPrefs,
    );
    assert.equal(result.activeCount, 2);
    assert.equal(result.archivedCount, 3);
    assert.deepEqual(result.active.map((e) => [e.group.workspaceId, e.lifecycle]), [
      ["ws-active", "active"],
      ["ws-pinned", "active"],
    ]);
    assert.deepEqual(result.archived.map((e) => [e.group.workspaceId, e.lifecycle]), [
      ["ws-ws-archived", "archived"],
      ["ws-side-archived", "archived"],
      ["ws-co-side", "archived"],
    ]);
    assert.equal(result.totalCount, 5);
  });

  it("respects workspaceArchived=false overriding legacy completed lifecycle when unpinned", () => {
    const groupsOverride: ManagedGroupLike[] = [
      { workspaceId: "ws-restored", name: "已恢复组", lifecycle: "completed", workspaceArchived: false, secretaryId: "sec-chief" },
      { workspaceId: "ws-completed", name: "已完成组", lifecycle: "completed", secretaryId: "sec-chief" },
    ];
    const result = partitionManagedGroups(groupsOverride, "sec-chief", ["ws-restored", "ws-completed"]);
    assert.deepEqual(result.active.map((e) => [e.group.workspaceId, e.lifecycle]), [["ws-restored", "active"]]);
    assert.deepEqual(result.archived.map((e) => [e.group.workspaceId, e.lifecycle]), [["ws-completed", "completed"]]);
  });
});

describe("resolveArchivedVisibility (#4)", () => {
  it("keeps archived sub-section collapsed behind a toggle when both active and archived groups exist", () => {
    assert.deepEqual(resolveArchivedVisibility(2, 17, false), {
      hasArchived: true,
      showArchivedToggle: true,
      archivedVisible: false,
    });
    assert.deepEqual(resolveArchivedVisibility(2, 17, true), {
      hasArchived: true,
      showArchivedToggle: true,
      archivedVisible: true,
    });
  });

  it("shows archived groups directly without an extra toggle when no active groups exist", () => {
    assert.deepEqual(resolveArchivedVisibility(0, 5, false), {
      hasArchived: true,
      showArchivedToggle: false,
      archivedVisible: true,
    });
  });

  it("hides archived controls when all managed groups are active or list is empty", () => {
    assert.deepEqual(resolveArchivedVisibility(3, 0, false), {
      hasArchived: false,
      showArchivedToggle: false,
      archivedVisible: false,
    });
    assert.deepEqual(resolveArchivedVisibility(0, 0, false), {
      hasArchived: false,
      showArchivedToggle: false,
      archivedVisible: false,
    });
  });
});
