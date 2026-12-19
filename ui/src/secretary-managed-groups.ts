import { groupListKey, isGroupArchived, type ListPrefs } from "./types.js";

export const SECRETARY_GROUPS_COLLAPSED_KEY = "written.sec-groups-collapsed";

export type ManagedGroupLifecycle = "active" | "paused" | "completed" | "archived";

export interface ManagedGroupLike {
  workspaceId: string;
  name: string;
  lifecycle?: string;
  workspaceArchived?: boolean;
  secretaryId?: string;
  coSecretaryIds?: readonly string[];
}

export type ManagedGroupListPrefs = Pick<ListPrefs, "pinned" | "archived"> | null | undefined;

export interface ManagedGroupEntry<T extends ManagedGroupLike = ManagedGroupLike> {
  group: T;
  role: "primary" | "co";
  lifecycle: ManagedGroupLifecycle;
}

export interface PartitionedManagedGroups<T extends ManagedGroupLike = ManagedGroupLike> {
  all: ManagedGroupEntry<T>[];
  active: ManagedGroupEntry<T>[];
  archived: ManagedGroupEntry<T>[];
  allManagedGroupIds: Set<string>;
  activeCount: number;
  archivedCount: number;
  totalCount: number;
}

export interface ArchivedVisibility {
  hasArchived: boolean;
  showArchivedToggle: boolean;
  archivedVisible: boolean;
}

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;

function defaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Reads persisted collapse preference for the secretary top managed-groups bar.
 * Defaults to collapsed (`true`) when unset, invalid, or storage is inaccessible.
 * Only `"0"` expands the bar.
 */
export function readSecretaryGroupsCollapsed(storage: StorageReader | null = defaultStorage()): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(SECRETARY_GROUPS_COLLAPSED_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeSecretaryGroupsCollapsed(
  collapsed: boolean,
  storage: StorageWriter | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SECRETARY_GROUPS_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // Ignore storage quota or security errors.
  }
}

function normalizeLifecycle(lifecycle?: string): ManagedGroupLifecycle {
  return lifecycle === "paused" || lifecycle === "completed" ? lifecycle : "active";
}

function hasCoSecretary(group: ManagedGroupLike, secretaryId: string): boolean {
  const target = secretaryId.trim();
  if (!target) return false;
  const primary = group.secretaryId?.trim() ?? "";
  if (primary === target) return false;
  if (!Array.isArray(group.coSecretaryIds)) return false;
  return group.coSecretaryIds.some((id) => typeof id === "string" && id.trim() === target);
}

/**
 * Classifies a managed group into the active bucket or one of the inactive buckets.
 * Aligns with the global `isGroupArchived` check (workspaceArchived / listPrefs.archived /
 * completed) and also treats `lifecycle === "paused"` as inactive.
 */
export function classifyManagedGroup(
  group: Pick<ManagedGroupLike, "workspaceId" | "lifecycle" | "workspaceArchived">,
  listPrefs?: ManagedGroupListPrefs,
): ManagedGroupLifecycle {
  const raw = normalizeLifecycle(group.lifecycle);
  const normalized: { workspaceId: string; lifecycle: "active" | "paused" | "completed"; workspaceArchived?: boolean } = {
    workspaceId: group.workspaceId,
    lifecycle: raw === "archived" ? "completed" : raw,
    workspaceArchived: group.workspaceArchived,
  };
  if (isGroupArchived(normalized, listPrefs)) {
    const key = groupListKey(group.workspaceId);
    const pinned = Boolean(listPrefs?.pinned?.includes(key));
    const sideArchived = !pinned && Boolean(listPrefs?.archived?.includes(key));
    if (group.workspaceArchived === true || sideArchived) return "archived";
    if (raw === "paused") return "paused";
    return "completed";
  }
  if (raw === "paused") return "paused";
  return "active";
}

/**
 * Deduplicates primary and co-secretary managed groups by workspaceId,
 * orders active groups first (primary before co), then inactive groups
 * (paused before completed, then explicitly archived, primary before co within each tier).
 */
export function partitionManagedGroups<T extends ManagedGroupLike>(
  groups: readonly T[],
  secretaryId: string,
  managedGroupIds?: readonly string[],
  coManagedGroupIds?: readonly string[],
  listPrefs?: ManagedGroupListPrefs,
): PartitionedManagedGroups<T> {
  const primary = new Set(managedGroupIds ?? []);
  const co = new Set(
    coManagedGroupIds ??
      groups
        .filter((g) => hasCoSecretary(g, secretaryId))
        .map((g) => g.workspaceId),
  );

  const seen = new Set<string>();
  const activePrimary: ManagedGroupEntry<T>[] = [];
  const activeCo: ManagedGroupEntry<T>[] = [];
  const pausedPrimary: ManagedGroupEntry<T>[] = [];
  const pausedCo: ManagedGroupEntry<T>[] = [];
  const completedPrimary: ManagedGroupEntry<T>[] = [];
  const completedCo: ManagedGroupEntry<T>[] = [];
  const archivedPrimary: ManagedGroupEntry<T>[] = [];
  const archivedCo: ManagedGroupEntry<T>[] = [];

  for (const g of groups) {
    if (!g.workspaceId || seen.has(g.workspaceId)) continue;
    let role: "primary" | "co" | null = null;
    if (primary.has(g.workspaceId)) role = "primary";
    else if (co.has(g.workspaceId)) role = "co";
    if (!role) continue;

    seen.add(g.workspaceId);
    const lifecycle = classifyManagedGroup(g, listPrefs);
    const entry: ManagedGroupEntry<T> = { group: g, role, lifecycle };

    if (lifecycle === "active") {
      (role === "primary" ? activePrimary : activeCo).push(entry);
    } else if (lifecycle === "paused") {
      (role === "primary" ? pausedPrimary : pausedCo).push(entry);
    } else if (lifecycle === "archived") {
      (role === "primary" ? archivedPrimary : archivedCo).push(entry);
    } else {
      (role === "primary" ? completedPrimary : completedCo).push(entry);
    }
  }

  const active = [...activePrimary, ...activeCo];
  const archived = [
    ...pausedPrimary, ...pausedCo,
    ...completedPrimary, ...completedCo,
    ...archivedPrimary, ...archivedCo,
  ];
  const all = [...active, ...archived];
  const allManagedGroupIds = new Set<string>([...primary, ...co]);

  return {
    all,
    active,
    archived,
    allManagedGroupIds,
    activeCount: active.length,
    archivedCount: archived.length,
    totalCount: all.length,
  };
}

export function resolveArchivedVisibility(
  activeCount: number,
  archivedCount: number,
  showArchivedPref: boolean,
): ArchivedVisibility {
  const hasArchived = archivedCount > 0;
  const showArchivedToggle = activeCount > 0 && hasArchived;
  const archivedVisible = hasArchived && (activeCount === 0 || showArchivedPref);
  return { hasArchived, showArchivedToggle, archivedVisible };
}
