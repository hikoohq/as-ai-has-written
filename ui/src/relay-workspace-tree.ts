import { RUNTIME_SORT_RANK, type GroupVisualState } from "./group-runtime-status.js";
import { t } from "./i18n.js";

export const RELAY_WORKSPACE_COLLAPSED_KEY = "written.relay-ws-collapsed";
export const RELAY_WORKSPACE_COLLAPSED_MAX = 200;

export type SessionVisualState = GroupVisualState;

export const SESSION_STATE_RANK: Readonly<Record<SessionVisualState, number>> = RUNTIME_SORT_RANK;

export interface RelayWorkspaceEntryLike {
  workspaceId: string;
  workspaceName?: string;
  selectionId: string;
  state: SessionVisualState;
  alertKind?: "error" | "warn";
  sortTs: number;
  title: string;
}

export interface RelayWorkspaceGroup<T extends RelayWorkspaceEntryLike = RelayWorkspaceEntryLike> {
  workspaceId: string;
  workspaceName: string;
  entries: T[];
  latestActivityTs: number;
  attentionCount: number;
  workingCount: number;
  statusState: "attention" | "working" | null;
  alertKind?: "error" | "warn";
}

export interface RelayWorkspaceCollapseOverride {
  selectionId: string;
  workspaceId: string;
  revealSeq?: number;
}

export interface RelayWorkspaceExpandInput {
  workspaceId: string;
  collapsedIds: ReadonlySet<string>;
  hasQuery: boolean;
  hasSelectedEntry: boolean;
  selectedId?: string | null;
  revealSeq?: number;
  manualCollapseOverride?: RelayWorkspaceCollapseOverride | null;
}

export interface RelayRowSummaryInput {
  identityLabel?: string;
  workspaceName?: string;
  includeWorkspaceName: boolean;
}

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem" | "removeItem">;

function defaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function compareSidebarEntries(
  a: Pick<RelayWorkspaceEntryLike, "state" | "sortTs" | "title"> & { selectionId?: string },
  b: Pick<RelayWorkspaceEntryLike, "state" | "sortTs" | "title"> & { selectionId?: string },
): number {
  const rankDiff = SESSION_STATE_RANK[a.state] - SESSION_STATE_RANK[b.state];
  if (rankDiff !== 0) return rankDiff;
  const tsDiff = b.sortTs - a.sortTs;
  if (tsDiff !== 0) return tsDiff;
  const titleDiff = a.title.localeCompare(b.title, "zh-CN");
  if (titleDiff !== 0) return titleDiff;
  return (a.selectionId ?? "").localeCompare(b.selectionId ?? "");
}

/**
 * Formats the subtitle line for a relay sidebar row.
 * Child rows inside a workspace group omit the redundant workspace name;
 * pinned and archived rows retain it so workspace context is never lost.
 */
export function formatRelayRowSummary(input: RelayRowSummaryInput): string {
  const identity = input.identityLabel?.trim() ?? "";
  const workspace = input.includeWorkspaceName
    ? input.workspaceName?.trim() || t("written.relay.defaultWorkspace", "工作区")
    : "";
  return [identity, workspace].filter(Boolean).join(" · ") || t("written.relay.defaultSubtitle", "多身份接力");
}

function workspaceStatusRank(status: "attention" | "working" | null): number {
  if (status === "attention") return 0;
  if (status === "working") return 1;
  return 2;
}

/**
 * Groups active (unarchived, unpinned) relay entries by workspaceId.
 * - Workspaces with attention or working threads sort ahead of idle workspaces
 *   (attention before working); ties sort by latest thread activity descending.
 * - Threads within each workspace follow the standard sidebar entry ordering.
 */
export function groupRelayEntriesByWorkspace<T extends RelayWorkspaceEntryLike>(
  entries: readonly T[],
): RelayWorkspaceGroup<T>[] {
  if (entries.length === 0) return [];

  const byWorkspace = new Map<
    string,
    {
      workspaceId: string;
      workspaceName: string;
      entries: T[];
      latestActivityTs: number;
      attentionCount: number;
      workingCount: number;
      hasErrorAlert: boolean;
      hasWarnAlert: boolean;
    }
  >();

  for (const entry of entries) {
    const workspaceId = entry.workspaceId.trim();
    const rawName = entry.workspaceName?.trim() ?? "";
    let bucket = byWorkspace.get(workspaceId);
    if (!bucket) {
      bucket = {
        workspaceId,
        workspaceName: rawName,
        entries: [],
        latestActivityTs: entry.sortTs,
        attentionCount: 0,
        workingCount: 0,
        hasErrorAlert: false,
        hasWarnAlert: false,
      };
      byWorkspace.set(workspaceId, bucket);
    } else if (!bucket.workspaceName && rawName) {
      bucket.workspaceName = rawName;
    }

    bucket.entries.push(entry);
    if (entry.sortTs > bucket.latestActivityTs) {
      bucket.latestActivityTs = entry.sortTs;
    }
    if (entry.state === "attention") {
      bucket.attentionCount += 1;
      if (entry.alertKind === "warn") bucket.hasWarnAlert = true;
      else bucket.hasErrorAlert = true;
    } else if (entry.state === "working") {
      bucket.workingCount += 1;
    }
  }

  const groups: RelayWorkspaceGroup<T>[] = [];
  for (const bucket of byWorkspace.values()) {
    bucket.entries.sort(compareSidebarEntries);
    const statusState: "attention" | "working" | null =
      bucket.attentionCount > 0 ? "attention" : bucket.workingCount > 0 ? "working" : null;
    const alertKind: "error" | "warn" | undefined =
      statusState === "attention" ? (bucket.hasErrorAlert ? "error" : "warn") : undefined;

    groups.push({
      workspaceId: bucket.workspaceId,
      workspaceName: bucket.workspaceName || "工作区",
      entries: bucket.entries,
      latestActivityTs: bucket.latestActivityTs,
      attentionCount: bucket.attentionCount,
      workingCount: bucket.workingCount,
      statusState,
      alertKind,
    });
  }

  groups.sort((a, b) => {
    const statusDiff = workspaceStatusRank(a.statusState) - workspaceStatusRank(b.statusState);
    if (statusDiff !== 0) return statusDiff;
    const tsDiff = b.latestActivityTs - a.latestActivityTs;
    if (tsDiff !== 0) return tsDiff;
    const nameDiff = a.workspaceName.localeCompare(b.workspaceName, "zh-CN");
    if (nameDiff !== 0) return nameDiff;
    return a.workspaceId.localeCompare(b.workspaceId);
  });

  return groups;
}

export function describeCollapsedWorkspaceStatus(
  group: Pick<RelayWorkspaceGroup, "statusState" | "attentionCount" | "workingCount">,
): string {
  if (group.statusState === "attention") {
    return `${group.attentionCount} 个线程需关注`;
  }
  if (group.statusState === "working") {
    return `${group.workingCount} 个线程运行中`;
  }
  return "";
}

/**
 * Reads persisted collapsed relay workspace IDs from storage.
 * Defaults to an empty set (all workspaces expanded) when absent, corrupt, or inaccessible.
 */
export function readCollapsedRelayWorkspaces(
  storage: StorageReader | null = defaultStorage(),
): Set<string> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(RELAY_WORKSPACE_COLLAPSED_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const ids = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      ids.add(trimmed);
      if (ids.size >= RELAY_WORKSPACE_COLLAPSED_MAX) break;
    }
    return ids;
  } catch {
    return new Set();
  }
}

export function writeCollapsedRelayWorkspaces(
  collapsedIds: ReadonlySet<string>,
  storage: StorageWriter | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const id of collapsedIds) {
      const trimmed = id.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      normalized.push(trimmed);
      if (normalized.length >= RELAY_WORKSPACE_COLLAPSED_MAX) break;
    }
    if (normalized.length === 0) {
      storage.removeItem(RELAY_WORKSPACE_COLLAPSED_KEY);
      return;
    }
    storage.setItem(RELAY_WORKSPACE_COLLAPSED_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota or security errors.
  }
}

/**
 * Computes effective expanded state for a relay workspace node.
 * - Active search always expands matching workspace groups without mutating persisted prefs.
 * - A workspace containing the currently selected relay thread auto-expands unless
 *   the user explicitly collapsed it for this exact selection.
 * - Otherwise defaults to expanded unless persisted in `collapsedIds`.
 */
export function isRelayWorkspaceExpanded(input: RelayWorkspaceExpandInput): boolean {
  if (input.hasQuery) return true;
  const override = input.manualCollapseOverride;
  const manuallyCollapsedSelected =
    Boolean(input.selectedId) &&
    override != null &&
    override.selectionId === input.selectedId &&
    override.workspaceId === input.workspaceId &&
    (override.revealSeq ?? 0) === (input.revealSeq ?? 0);
  if (input.hasSelectedEntry && !manuallyCollapsedSelected) return true;
  return !input.collapsedIds.has(input.workspaceId);
}

export function toggleRelayWorkspaceCollapse(input: {
  workspaceId: string;
  currentlyExpanded: boolean;
  collapsedIds: ReadonlySet<string>;
  hasSelectedEntry: boolean;
  selectedId: string | null;
  revealSeq?: number;
}): {
  collapsedIds: Set<string>;
  manualCollapseOverride: RelayWorkspaceCollapseOverride | null;
} {
  const next = new Set(input.collapsedIds);
  if (input.currentlyExpanded) {
    next.add(input.workspaceId);
    return {
      collapsedIds: next,
      manualCollapseOverride:
        input.hasSelectedEntry && input.selectedId
          ? {
              selectionId: input.selectedId,
              workspaceId: input.workspaceId,
              ...(input.revealSeq !== undefined ? { revealSeq: input.revealSeq } : {}),
            }
          : null,
    };
  }
  next.delete(input.workspaceId);
  return {
    collapsedIds: next,
    manualCollapseOverride: null,
  };
}
