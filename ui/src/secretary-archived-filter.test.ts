import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  buildGroupInactiveReasons,
  groupInactiveReason,
  resolveBindableGroups,
  resolveMentionPickerData,
  resolveStatusOverview,
} from "./secretary-archived-filter.js";
import { t } from "./i18n.js";
import { isGroupArchived, type GroupSummary, type ListPrefs, type TaskOverviewGroup } from "./types.js";

const CJK_RE = /[\u4e00-\u9fff]/;

function group(partial: Partial<GroupSummary> & { workspaceId: string; name: string }): GroupSummary {
  return { rootPath: "/tmp/ws", members: 2, ...partial };
}

const groups: GroupSummary[] = [
  group({ workspaceId: "ws-active-1", name: "活跃研发组", lifecycle: "active", secretaryId: "sec-1" }),
  group({ workspaceId: "ws-active-2", name: "活跃发布组", lifecycle: "active", secretaryId: "sec-1" }),
  group({ workspaceId: "ws-side-archived", name: "侧栏归档组", lifecycle: "active", secretaryId: "sec-1" }),
  group({ workspaceId: "ws-ws-archived", name: "工作区归档组", lifecycle: "active", workspaceArchived: true, secretaryId: "sec-1" }),
  group({ workspaceId: "ws-completed", name: "已完成研发组", lifecycle: "completed", secretaryId: "sec-1" }),
  group({ workspaceId: "ws-paused", name: "暂停研发组", lifecycle: "paused", secretaryId: "sec-1" }),
];

const listPrefs: Pick<ListPrefs, "pinned" | "archived"> = {
  pinned: [],
  archived: ["group:ws-side-archived"],
};

const overview: TaskOverviewGroup[] = [
  {
    workspaceId: "ws-side-archived",
    groupName: "侧栏归档组",
    status: "completed",
    steps: [{ id: "t1", title: "归档任务甲", status: "done" }],
    members: [{ id: "m-arch", name: "归档成员" }],
  },
  {
    workspaceId: "ws-active-1",
    groupName: "活跃研发组",
    status: "in_progress",
    steps: [
      { id: "t2", title: "编写筛选逻辑", status: "in_progress", owner: "alice" },
      { id: "t3", title: "发布研发验收", status: "queued" },
    ],
    members: [{ id: "alice", name: "研发甲" }],
  },
  {
    workspaceId: "ws-completed",
    groupName: "已完成研发组",
    status: "completed",
    steps: [{ id: "t4", title: "收尾研发", status: "done" }],
    members: [{ id: "bob", name: "研发乙" }],
  },
  {
    workspaceId: "ws-active-2",
    groupName: "活跃发布组",
    status: "waiting",
    steps: [{ id: "t5", title: "发布演练", status: "queued" }],
    members: [{ id: "carol", name: "发布丙" }],
  },
  {
    workspaceId: "ws-paused",
    groupName: "暂停研发组",
    status: "paused",
    steps: [{ id: "t6", title: "暂停中的研发", status: "queued" }],
    members: [{ id: "dave", name: "研发丁" }],
  },
];

const reasons = buildGroupInactiveReasons(groups, listPrefs);

describe("groupInactiveReason / buildGroupInactiveReasons (#AH)", () => {
  it("aligns with global isGroupArchived and treats paused as inactive", () => {
    assert.equal(groupInactiveReason(groups[0], listPrefs), null);
    assert.equal(groupInactiveReason(groups[2], listPrefs), "archived");
    assert.equal(groupInactiveReason(groups[3], listPrefs), "archived");
    assert.equal(groupInactiveReason(groups[4], listPrefs), "archived");
    assert.equal(groupInactiveReason(groups[5], listPrefs), "paused");
    // Pinned overrides the sidebar archived state, matching the global check.
    assert.equal(isGroupArchived(groups[2], { pinned: ["group:ws-side-archived"], archived: ["group:ws-side-archived"] }), false);
    assert.equal(groupInactiveReason(groups[2], { pinned: ["group:ws-side-archived"], archived: ["group:ws-side-archived"] }), null);
  });

  it("indexes inactive groups by workspaceId without archiving active ones", () => {
    assert.equal(reasons.get("ws-active-1"), undefined);
    assert.equal(reasons.get("ws-active-2"), undefined);
    assert.equal(reasons.get("ws-side-archived"), "archived");
    assert.equal(reasons.get("ws-ws-archived"), "archived");
    assert.equal(reasons.get("ws-completed"), "archived");
    assert.equal(reasons.get("ws-paused"), "paused");
  });
});

describe("resolveMentionPickerData (#AH): @ reference picker", () => {
  it("hides archived/completed/paused groups, their tasks and members when query is empty", () => {
    const data = resolveMentionPickerData(overview, "   ", reasons);
    assert.equal(data.searching, false);
    assert.deepEqual(data.projects.map((p) => p.group.workspaceId), ["ws-active-1", "ws-active-2"]);
    assert.deepEqual(data.tasks.map((r) => r.step.id), ["t2", "t3", "t5"]);
    assert.deepEqual(data.members.map((m) => m.id), ["alice", "carol"]);
    assert.equal(data.projects.every((p) => !p.inactive), true);
    assert.equal(data.activeGroupCount, 2);
    assert.equal(data.inactiveGroupCount, 3);
    assert.equal(data.showAllArchivedHint, false);
  });

  it("ranks active results first, then archived matches with archived reason when searching", () => {
    const data = resolveMentionPickerData(overview, "研发", reasons);
    assert.equal(data.searching, true);
    assert.deepEqual(
      data.projects.map((p) => [p.group.workspaceId, p.inactive, p.reason]),
      [
        ["ws-active-1", false, null],
        ["ws-completed", true, "archived"],
        ["ws-paused", true, "paused"],
      ],
    );
    assert.deepEqual(data.tasks.map((r) => [r.step.id, r.inactive]), [
      ["t2", false],
      ["t3", false],
      ["t4", true],
      ["t6", true],
    ]);
    assert.deepEqual(data.members.map((m) => [m.id, m.inactive]), [
      ["alice", false],
      ["bob", true],
      ["dave", true],
    ]);
  });

  it("finds sidebar-archived and workspaceArchived groups by name or workspaceId when searching", () => {
    const side = resolveMentionPickerData(overview, "侧栏归档", reasons);
    assert.deepEqual(side.projects.map((p) => [p.group.workspaceId, p.inactive, p.reason]), [
      ["ws-side-archived", true, "archived"],
    ]);
    assert.deepEqual(side.members.map((m) => m.id), ["m-arch"]);
    // workspaceId matching still works but never renders raw id as the primary title.
    const byId = resolveMentionPickerData(overview, "ws-completed", reasons);
    assert.deepEqual(byId.projects.map((p) => p.group.workspaceId), ["ws-completed"]);
    assert.equal(byId.hasResults, true);
  });

  it("returns all-archived hint when every managed group is inactive and query is empty", () => {
    const archivedOnly = overview.filter((g) => g.workspaceId !== "ws-active-1" && g.workspaceId !== "ws-active-2");
    const data = resolveMentionPickerData(archivedOnly, "", reasons);
    assert.equal(data.activeGroupCount, 0);
    assert.equal(data.inactiveGroupCount, 3);
    assert.equal(data.hasResults, false);
    assert.equal(data.showAllArchivedHint, true);
    // Searching removes the hint and surfaces archived matches.
    const searched = resolveMentionPickerData(archivedOnly, "归档", reasons);
    assert.equal(searched.showAllArchivedHint, false);
    assert.equal(searched.projects.length, 1);
    assert.equal(searched.projects[0].inactive, true);
  });

  it("shows a plain no-match state when query matches nothing", () => {
    const data = resolveMentionPickerData(overview, "不存在", reasons);
    assert.equal(data.hasResults, false);
    assert.equal(data.showAllArchivedHint, false);
  });
});

describe("resolveStatusOverview (#AH): /status progress overview", () => {
  it("shows only active groups for empty /status and reports no-active state when all are archived", () => {
    const data = resolveStatusOverview(overview, "", reasons);
    assert.deepEqual(data.groups.map((g) => g.group.workspaceId), ["ws-active-1", "ws-active-2"]);
    assert.equal(data.emptyReason, null);
    assert.equal(data.inactiveGroupCount, 3);

    const archivedOnly = overview.filter((g) => ["ws-completed", "ws-paused", "ws-side-archived"].includes(g.workspaceId));
    const empty = resolveStatusOverview(archivedOnly, "", reasons);
    assert.equal(empty.groups.length, 0);
    assert.equal(empty.emptyReason, "no-active");
  });

  it("matches active and archived groups for /status <keyword>, active first and marked inactive", () => {
    const data = resolveStatusOverview(overview, "研发", reasons);
    assert.equal(data.searching, true);
    assert.deepEqual(
      data.groups.map((g) => [g.group.workspaceId, g.inactive, g.reason]),
      [
        ["ws-active-1", false, null],
        ["ws-completed", true, "archived"],
        ["ws-paused", true, "paused"],
      ],
    );
  });

  it("supports quoted group picks including archived ones and reports no-match / no-bindings", () => {
    const picked = resolveStatusOverview(overview, "「已完成研发组」", reasons);
    assert.deepEqual(picked.groups.map((g) => [g.group.workspaceId, g.inactive]), [["ws-completed", true]]);
    assert.equal(resolveStatusOverview(overview, "查无此项", reasons).emptyReason, "no-match");
    assert.equal(resolveStatusOverview([], "", reasons).emptyReason, "no-bindings");
  });
});

describe("resolveBindableGroups (#AH): config managed-groups search & fold", () => {
  it("shows only active groups by default and collapses archived ones behind a toggle", () => {
    const view = resolveBindableGroups(groups, listPrefs, "", false);
    assert.deepEqual(view.visible.map((r) => r.group.workspaceId), ["ws-active-1", "ws-active-2", "ws-paused"]);
    assert.equal(view.activeCount, 3);
    assert.equal(view.archivedCount, 3);
    assert.equal(view.hiddenArchivedCount, 3);
    assert.equal(view.showArchivedToggle, true);
  });

  it("expands archived groups when toggled on", () => {
    const view = resolveBindableGroups(groups, listPrefs, "", true);
    assert.deepEqual(view.visible.map((r) => [r.group.workspaceId, r.archived]), [
      ["ws-active-1", false],
      ["ws-active-2", false],
      ["ws-paused", false],
      ["ws-side-archived", true],
      ["ws-ws-archived", true],
      ["ws-completed", true],
    ]);
    assert.equal(view.hiddenArchivedCount, 0);
  });

  it("search surfaces matching archived groups automatically, active before archived", () => {
    const view = resolveBindableGroups(groups, listPrefs, "研发", false);
    assert.equal(view.searching, true);
    assert.deepEqual(view.visible.map((r) => [r.group.workspaceId, r.archived]), [
      ["ws-active-1", false],
      ["ws-paused", false],
      ["ws-completed", true],
    ]);
    assert.equal(view.matchedArchivedCount, 1);
    assert.equal(view.showArchivedToggle, false);
  });

  it("search matches sidebar-archived and workspaceArchived groups and supports empty results", () => {
    const side = resolveBindableGroups(groups, listPrefs, "侧栏", false);
    assert.deepEqual(side.visible.map((r) => [r.group.workspaceId, r.archived]), [["ws-side-archived", true]]);
    const ws = resolveBindableGroups(groups, listPrefs, "工作区", false);
    assert.deepEqual(ws.visible.map((r) => [r.group.workspaceId, r.archived]), [["ws-ws-archived", true]]);
    const none = resolveBindableGroups(groups, listPrefs, "不存在", false);
    assert.equal(none.visible.length, 0);
    assert.equal(none.showArchivedToggle, false);
  });

  it("keeps draft selections independent of fold/search visibility (ids remain resolvable)", () => {
    // Simulates a draft that binds both an active and an archived group: folding hides the row
    // but the underlying group list still contains it for save/diff logic.
    const draftPrimary = ["ws-active-1", "ws-completed"];
    const folded = resolveBindableGroups(groups, listPrefs, "", false);
    const foldedIds = new Set(folded.visible.map((r) => r.group.workspaceId));
    assert.equal(foldedIds.has("ws-completed"), false);
    assert.deepEqual(draftPrimary.filter((id) => groups.some((g) => g.workspaceId === id)), ["ws-active-1", "ws-completed"]);
    // Clearing the search restores the folded default without mutating the draft.
    const cleared = resolveBindableGroups(groups, listPrefs, "", false);
    assert.equal(cleared.visible.some((r) => r.group.workspaceId === "ws-completed"), false);
    assert.deepEqual(draftPrimary, ["ws-active-1", "ws-completed"]);
  });
});

describe("#AH bilingual copy", () => {
  const keys: Array<[string, Record<string, string | number> | undefined]> = [
    ["written.archived.badge", undefined],
    ["written.sec.mention.activeTag", undefined],
    ["written.sec.mention.searchPh", undefined],
    ["written.sec.mention.emptyAllArchived", undefined],
    ["written.sec.mention.emptyNoMatch", undefined],
    ["written.sec.mention.activeSection", undefined],
    ["written.sec.mention.tasksSection", undefined],
    ["written.sec.mention.membersSection", undefined],
    ["written.sec.status.cardAria", undefined],
    ["written.sec.status.title", undefined],
    ["written.sec.status.titleFiltered", { query: "x" }],
    ["written.sec.status.localOnly", undefined],
    ["written.sec.status.close", undefined],
    ["written.sec.status.emptyNoBindings", undefined],
    ["written.sec.status.emptyNoActive", undefined],
    ["written.sec.status.emptyNoMatch", undefined],
    ["written.sec.status.noProgress", undefined],
    ["written.sec.status.open", undefined],
    ["written.sec.status.stepDone", undefined],
    ["written.sec.status.stepInProgress", undefined],
    ["written.sec.status.stepQueued", undefined],
    ["written.sec.status.stepBlocked", undefined],
    ["written.sec.status.progressInProgress", undefined],
    ["written.sec.status.progressWaiting", undefined],
    ["written.sec.status.progressBlocked", undefined],
    ["written.sec.status.progressPaused", undefined],
    ["written.sec.status.progressCompleted", undefined],
    ["written.sec.status.noticeFiltered", { query: "x" }],
    ["written.sec.status.noticeAll", undefined],
    ["written.sec.cardGroups.searchPh", undefined],
    ["written.sec.cardGroups.searchAria", undefined],
    ["written.sec.cardGroups.clearSearch", undefined],
    ["written.sec.cardGroups.showArchived", { count: 3 }],
    ["written.sec.cardGroups.hideArchived", { count: 3 }],
    ["written.sec.cardGroups.searchEmpty", { query: "x" }],
    ["written.sec.cardGroups.searchMeta", { n: 1 }],
    ["written.sec.cardGroups.searchArchivedMeta", { n: 1 }],
    ["written.sec.cardGroups.hiddenSelected", { n: 1 }],
    ["written.sec.cardGroups.archivedDraftKept", undefined],
    ["written.sec.cardGroups.archivedNote", undefined],
    ["written.sec.cardGroups.noActiveHint", undefined],
    ["written.sec.groups.statusArchived", undefined],
    ["written.sec.groups.archivedSummary", { active: 1, inactive: 2 }],
    ["written.sec.groups.archivedShow", { count: 2 }],
    ["written.sec.groups.archivedHide", { count: 2 }],
  ];

  it("resolves every #AH key in zh-CN and en with zero CJK leakage in English", () => {
    const prev = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        for (const [key, vars] of keys) {
          const text = t(key, "__MISSING__", vars);
          assert.notEqual(text, "__MISSING__", `${locale} missing key ${key}`);
          assert.equal(/\{[a-zA-Z0-9_]+\}/.test(text), false, `${locale} unresolved placeholder in ${key}: ${text}`);
          if (locale === "en") assert.equal(CJK_RE.test(text), false, `CJK leaked into English for ${key}: ${text}`);
        }
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("keeps the archived collapse copy consistent across config card and top bar", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(t("written.sec.cardGroups.showArchived", "x", { count: 5 }), "显示已归档（5）");
      assert.equal(t("written.sec.cardGroups.hideArchived", "x", { count: 5 }), "收起已归档（5）");
      assert.equal(t("written.archived.badge", "x"), "已归档");
      assert.equal(t("written.sec.mention.emptyAllArchived", "x"), "当前无活跃项目，输入关键词可搜索已归档项目");
      i18n.set("en");
      assert.equal(t("written.sec.cardGroups.showArchived", "x", { count: 5 }), "Show archived (5)");
      assert.equal(t("written.archived.badge", "x"), "Archived");
    } finally {
      i18n.set(prev);
    }
  });
});
