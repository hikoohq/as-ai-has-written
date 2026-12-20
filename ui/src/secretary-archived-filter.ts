import {
  isGroupArchived,
  memberDisplayName,
  type GroupSummary,
  type IdentityOption,
  type ListPrefs,
  type TaskOverviewGroup,
  type TaskOverviewStep,
} from "./types.js";

export type ArchiveListPrefs = Pick<ListPrefs, "pinned" | "archived"> | null | undefined;

export type GroupInactiveReason = "archived" | "paused";

export type ArchiveableGroup = Pick<GroupSummary, "workspaceId" | "lifecycle" | "workspaceArchived">;

/**
 * Unified inactivity check for managed groups:
 * - `isGroupArchived` (workspaceArchived / listPrefs.archived / completed)
 * - plus `lifecycle === "paused"` as an inactive (non-active) state.
 */
export function groupInactiveReason(
  group: { workspaceId: string; lifecycle?: string; workspaceArchived?: boolean },
  listPrefs?: ArchiveListPrefs,
): GroupInactiveReason | null {
  const lifecycle =
    group.lifecycle === "active" || group.lifecycle === "paused" || group.lifecycle === "completed"
      ? group.lifecycle
      : undefined;
  if (isGroupArchived({ workspaceId: group.workspaceId, lifecycle, workspaceArchived: group.workspaceArchived }, listPrefs)) {
    return "archived";
  }
  if (group.lifecycle === "paused") return "paused";
  return null;
}

export function buildGroupInactiveReasons(
  groups: readonly ArchiveableGroup[],
  listPrefs?: ArchiveListPrefs,
): ReadonlyMap<string, GroupInactiveReason> {
  const reasons = new Map<string, GroupInactiveReason>();
  for (const group of groups) {
    if (!group?.workspaceId) continue;
    const reason = groupInactiveReason(group, listPrefs);
    if (reason) reasons.set(group.workspaceId, reason);
  }
  return reasons;
}

export interface RankedOverviewGroup {
  group: TaskOverviewGroup;
  inactive: boolean;
  reason: GroupInactiveReason | null;
}

function reasonFor(
  workspaceId: string,
  reasons?: ReadonlyMap<string, GroupInactiveReason>,
): GroupInactiveReason | null {
  return reasons?.get(workspaceId) ?? null;
}

/** Active groups first (original order), inactive groups after (original order). */
export function rankOverviewGroupsByActivity(
  overview: readonly TaskOverviewGroup[],
  reasons?: ReadonlyMap<string, GroupInactiveReason>,
): RankedOverviewGroup[] {
  const active: RankedOverviewGroup[] = [];
  const inactive: RankedOverviewGroup[] = [];
  for (const group of overview) {
    const reason = reasonFor(group.workspaceId, reasons);
    const row: RankedOverviewGroup = { group, inactive: reason !== null, reason };
    if (reason) inactive.push(row);
    else active.push(row);
  }
  return [...active, ...inactive];
}

export interface MentionProjectRow {
  group: TaskOverviewGroup;
  inactive: boolean;
  reason: GroupInactiveReason | null;
}

export interface MentionTaskRow {
  group: TaskOverviewGroup;
  step: TaskOverviewStep;
  inactive: boolean;
  reason: GroupInactiveReason | null;
}

export interface MentionMemberRow {
  workspaceId: string;
  groupName: string;
  id: string;
  name: string;
  identity?: string;
  harness?: string;
  inactive: boolean;
  reason: GroupInactiveReason | null;
}

export interface MentionPickerData {
  query: string;
  searching: boolean;
  projects: MentionProjectRow[];
  tasks: MentionTaskRow[];
  members: MentionMemberRow[];
  activeGroupCount: number;
  inactiveGroupCount: number;
  hasResults: boolean;
  /** No search term, no active groups, but archived/paused groups exist. */
  showAllArchivedHint: boolean;
}

function matchesQuery(q: string, ...values: Array<string | undefined>): boolean {
  return values.some((value) => Boolean(value) && value!.toLowerCase().includes(q));
}

/**
 * Resolves the secretary @ reference picker:
 * - Empty query: only active (non-archived, non-paused) managed groups and their tasks/members.
 * - Non-empty query: searches active and inactive groups; active first, inactive after.
 */
export function resolveMentionPickerData(
  overview: readonly TaskOverviewGroup[],
  rawQuery: string,
  reasons?: ReadonlyMap<string, GroupInactiveReason>,
  identities?: readonly IdentityOption[],
): MentionPickerData {
  const q = rawQuery.trim().toLowerCase();
  const searching = q.length > 0;
  const ranked = rankOverviewGroupsByActivity(overview, reasons);
  const activeGroupCount = ranked.filter((row) => !row.inactive).length;
  const inactiveGroupCount = ranked.length - activeGroupCount;
  const candidates = searching ? ranked : ranked.filter((row) => !row.inactive);

  const projects: MentionProjectRow[] = [];
  const tasks: MentionTaskRow[] = [];
  const members: MentionMemberRow[] = [];

  for (const row of candidates) {
    const { group, inactive, reason } = row;
    const groupMatches = !searching || matchesQuery(q, group.groupName, group.workspaceId);
    if (groupMatches) projects.push({ group, inactive, reason });

    for (const step of group.steps) {
      if (
        !searching
        || groupMatches
        || matchesQuery(q, step.id, step.title, step.owner)
      ) {
        tasks.push({ group, step, inactive, reason });
      }
    }

    for (const member of group.members ?? []) {
      const displayName = memberDisplayName(member, identities);
      if (
        !searching
        || groupMatches
        || matchesQuery(q, member.id, member.name, displayName)
      ) {
        members.push({
          workspaceId: group.workspaceId,
          groupName: group.groupName,
          id: member.id,
          name: displayName,
          ...(member.identity ? { identity: member.identity } : {}),
          ...(member.harness ? { harness: member.harness } : {}),
          inactive,
          reason,
        });
      }
    }
  }

  return {
    query: rawQuery,
    searching,
    projects,
    tasks,
    members,
    activeGroupCount,
    inactiveGroupCount,
    hasResults: projects.length > 0 || tasks.length > 0 || members.length > 0,
    showAllArchivedHint: !searching && activeGroupCount === 0 && inactiveGroupCount > 0,
  };
}

export type StatusOverviewEmptyReason = "no-bindings" | "no-active" | "no-match" | null;

export interface StatusOverviewData {
  query: string;
  searching: boolean;
  groups: RankedOverviewGroup[];
  emptyReason: StatusOverviewEmptyReason;
  inactiveGroupCount: number;
}

/**
 * Resolves the local `/status` progress card:
 * - Empty query: only active groups.
 * - Query present: searches active and inactive groups; active listed first.
 */
export function resolveStatusOverview(
  overview: readonly TaskOverviewGroup[],
  rawQuery: string,
  reasons?: ReadonlyMap<string, GroupInactiveReason>,
): StatusOverviewData {
  const trimmed = rawQuery.trim();
  const q = trimmed.toLowerCase();
  const searching = q.length > 0;
  const ranked = rankOverviewGroupsByActivity(overview, reasons);
  const inactiveGroupCount = ranked.filter((row) => row.inactive).length;
  const base = searching ? ranked : ranked.filter((row) => !row.inactive);

  let groups: RankedOverviewGroup[];
  if (!searching) {
    groups = base;
  } else {
    const [, groupName, stepId] = /^「([^」]+)」(?:#([^（(]+)(?:[（(].*)?)?$/.exec(trimmed) ?? [];
    groups = [];
    for (const row of base) {
      const { group } = row;
      if (groupName) {
        if (group.groupName !== groupName) continue;
        const steps = stepId ? group.steps.filter((s) => s.id === stepId.trim()) : group.steps;
        if (stepId && steps.length === 0) continue;
        groups.push({ ...row, group: stepId ? { ...group, steps } : group });
        continue;
      }
      const groupMatches = matchesQuery(q, group.groupName, group.workspaceId);
      const steps = groupMatches
        ? group.steps
        : group.steps.filter((s) => matchesQuery(q, s.id, s.title, s.owner));
      if (groupMatches || steps.length > 0) {
        groups.push({ ...row, group: groupMatches ? group : { ...group, steps } });
      }
    }
  }

  let emptyReason: StatusOverviewEmptyReason = null;
  if (groups.length === 0) {
    if (overview.length === 0) emptyReason = "no-bindings";
    else if (!searching && inactiveGroupCount > 0) emptyReason = "no-active";
    else emptyReason = "no-match";
  }

  return { query: rawQuery, searching, groups, emptyReason, inactiveGroupCount };
}

export interface BindableGroupRow {
  group: GroupSummary;
  archived: boolean;
}

export interface BindableGroupsView {
  searching: boolean;
  visible: BindableGroupRow[];
  activeCount: number;
  archivedCount: number;
  matchedArchivedCount: number;
  /** Archived rows hidden only because the section is collapsed (not searching). */
  hiddenArchivedCount: number;
  showArchivedToggle: boolean;
}

/**
 * Resolves the secretary config "Managed Groups" binding list:
 * - Empty query: active groups only; archived groups collapse behind a toggle.
 * - Non-empty query: searches group name across active + archived; matched archived rows
 *   are shown automatically with an archived badge (active rows first).
 */
export function resolveBindableGroups(
  groups: readonly GroupSummary[],
  listPrefs: ArchiveListPrefs,
  rawQuery: string,
  showArchived: boolean,
): BindableGroupsView {
  const q = rawQuery.trim().toLowerCase();
  const searching = q.length > 0;
  const active: BindableGroupRow[] = [];
  const archived: BindableGroupRow[] = [];
  for (const group of groups) {
    if (isGroupArchived(group, listPrefs)) archived.push({ group, archived: true });
    else active.push({ group, archived: false });
  }

  if (searching) {
    const matchedActive = active.filter((row) => row.group.name.toLowerCase().includes(q));
    const matchedArchived = archived.filter((row) => row.group.name.toLowerCase().includes(q));
    return {
      searching: true,
      visible: [...matchedActive, ...matchedArchived],
      activeCount: active.length,
      archivedCount: archived.length,
      matchedArchivedCount: matchedArchived.length,
      hiddenArchivedCount: 0,
      showArchivedToggle: false,
    };
  }

  const visible = showArchived ? [...active, ...archived] : [...active];
  return {
    searching: false,
    visible,
    activeCount: active.length,
    archivedCount: archived.length,
    matchedArchivedCount: 0,
    hiddenArchivedCount: showArchived ? 0 : archived.length,
    showArchivedToggle: archived.length > 0,
  };
}
