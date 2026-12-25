import type { StatusTone } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { GroupActiveMemberState, GroupActiveMemberSummary } from "./types.js";

export const CLI_ROW_COLLAPSED_KEY = "written.cli-row-collapsed";
export const GROUP_ROW_COLLAPSED_KEY = "written.group-row-collapsed";
export const GROUP_ROW_EXPANDED_KEY = "written.group-row-expanded";
export const SIDEBAR_ROW_COLLAPSED_MAX = 200;

const ALLOWED_ACTIVE_MEMBER_STATES: ReadonlySet<string> = new Set<GroupActiveMemberState>([
  "running",
  "starting",
  "error",
  "exited",
  "unknown",
]);

/**
 * Frontend secondary defense for Option 1:
 * Strictly permits ONLY `running` / `starting` / abnormal (`error` / `exited` / `unknown`) members.
 * `stopped` and `idle` members MUST NEVER pass through.
 */
export function filterVisibleActiveMembers(
  members?: readonly GroupActiveMemberSummary[] | null,
): GroupActiveMemberSummary[] {
  if (!Array.isArray(members) || members.length === 0) return [];
  const out: GroupActiveMemberSummary[] = [];
  for (const member of members) {
    if (!member || typeof member.memberId !== "string" || !member.memberId.trim()) continue;
    if (!ALLOWED_ACTIVE_MEMBER_STATES.has(member.state)) continue;
    out.push(member);
  }
  return out;
}

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem" | "removeItem">;

function defaultPersistedSetStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Shared localStorage reader for bounded collapsed-ID sets in the sidebar. */
export function readPersistedIdSet(
  storageKey: string,
  maxItems = SIDEBAR_ROW_COLLAPSED_MAX,
  storage: StorageReader | null = defaultPersistedSetStorage(),
): Set<string> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const ids = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      ids.add(trimmed);
      if (ids.size >= maxItems) break;
    }
    return ids;
  } catch {
    return new Set();
  }
}

/** Shared localStorage writer for bounded collapsed-ID sets in the sidebar. */
export function writePersistedIdSet(
  storageKey: string,
  collapsedIds: ReadonlySet<string>,
  maxItems = SIDEBAR_ROW_COLLAPSED_MAX,
  storage: StorageWriter | null = defaultPersistedSetStorage(),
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
    }
    const bounded = normalized.slice(-maxItems);
    if (bounded.length === 0) {
      storage.removeItem(storageKey);
      return;
    }
    storage.setItem(storageKey, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota or security errors.
  }
}

export function readCollapsedRowIds(
  storageKey: string,
  storage?: StorageReader | null,
): Set<string> {
  return readPersistedIdSet(storageKey, SIDEBAR_ROW_COLLAPSED_MAX, storage);
}

export function writeCollapsedRowIds(
  storageKey: string,
  collapsedIds: ReadonlySet<string>,
  storage?: StorageWriter | null,
): void {
  writePersistedIdSet(storageKey, collapsedIds, SIDEBAR_ROW_COLLAPSED_MAX, storage);
}

export function toggleCollapsedRowId(rowId: string, collapsedIds: ReadonlySet<string>): Set<string> {
  const next = new Set(collapsedIds);
  if (next.has(rowId)) {
    next.delete(rowId);
  } else {
    next.add(rowId);
    while (next.size > SIDEBAR_ROW_COLLAPSED_MAX) {
      const oldest = next.values().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
  }
  return next;
}

export function isRowChildrenExpanded(input: {
  rowId: string;
  collapsedIds: ReadonlySet<string>;
  expandedIds?: ReadonlySet<string>;
  defaultExpanded?: boolean;
  hasQuery: boolean;
  childCount: number;
}): boolean {
  if (input.childCount <= 0) return false;
  if (input.hasQuery) return true;
  if (input.defaultExpanded === false) {
    return Boolean(input.expandedIds?.has(input.rowId));
  }
  return !input.collapsedIds.has(input.rowId);
}

export function toggleRowExpandOverride(input: {
  rowId: string;
  defaultExpanded: boolean;
  collapsedIds: ReadonlySet<string>;
  expandedIds: ReadonlySet<string>;
}): { collapsedIds: Set<string>; expandedIds: Set<string> } {
  const { rowId, defaultExpanded } = input;
  const collapsedIds = new Set(input.collapsedIds);
  const expandedIds = new Set(input.expandedIds);
  if (defaultExpanded) {
    expandedIds.delete(rowId);
    if (collapsedIds.has(rowId)) {
      collapsedIds.delete(rowId);
    } else {
      collapsedIds.add(rowId);
      while (collapsedIds.size > SIDEBAR_ROW_COLLAPSED_MAX) {
        const oldest = collapsedIds.values().next().value;
        if (oldest === undefined) break;
        collapsedIds.delete(oldest);
      }
    }
  } else {
    collapsedIds.delete(rowId);
    if (expandedIds.has(rowId)) {
      expandedIds.delete(rowId);
    } else {
      expandedIds.add(rowId);
      while (expandedIds.size > SIDEBAR_ROW_COLLAPSED_MAX) {
        const oldest = expandedIds.values().next().value;
        if (oldest === undefined) break;
        expandedIds.delete(oldest);
      }
    }
  }
  return { collapsedIds, expandedIds };
}

export type GroupLifecycle = "active" | "paused" | "completed";

export interface GroupRuntimeInput {
  workspaceId: string;
  members: number;
  lifecycle?: GroupLifecycle;
  runningCount?: number;
  onlineCount?: number;
  errorCount?: number;
  pendingBoundaryApprovals?: number;
  progress?: {
    status: string;
    blockedCount: number;
    updatedAt?: string;
  };
}

export interface GroupRuntimeSortInput extends GroupRuntimeInput {
  name: string;
  activeSince?: string;
  lastActivityAt?: string;
}

export type GroupConfigSortKey = "lifecycle" | "name" | "members";

export const DEFAULT_GROUP_CONFIG_SORT: GroupConfigSortKey = "lifecycle";

export interface GroupRuntimeAlertInput {
  workspaceId: string;
}

export interface GroupListPrefsInput {
  pinned?: readonly string[];
  archived?: readonly string[];
}

export interface GroupListPrefsBatchItem {
  key: string;
  pinned?: boolean;
  archived?: boolean;
}

function resolveLifecycle(group?: Pick<GroupRuntimeInput, "lifecycle"> | null): GroupLifecycle {
  return group?.lifecycle === "paused" || group?.lifecycle === "completed" ? group.lifecycle : "active";
}

function listKeyForGroup(workspaceId: string): string {
  return `group:${workspaceId}`;
}

export type GroupVisualState =
  | "attention"
  | "working"
  | "standby"
  | "paused"
  | "completed"
  | "disabled";

export interface DerivedGroupRuntimeStatus {
  visualState: GroupVisualState;
  alertKind?: "error" | "warn";
  tone: StatusTone;
  icon: "dot" | "check";
  cardLabel: string;
  sortRank: number;
  runningCount: number;
  onlineCount: number;
  errorCount: number;
  blockedCount: number;
  isProgressBlocked: boolean;
  pendingCount: number;
}

export type SidebarIndicatorKind =
  | "error"
  | "pending"
  | "unread"
  | "working"
  | "completed"
  | "paused"
  | "disabled"
  | "standby";

export interface SidebarIndicator {
  kind: SidebarIndicatorKind;
  count?: number;
  badgeText?: string;
}

export interface SidebarIndicatorInput {
  state: GroupVisualState;
  alertKind?: "error" | "warn";
  pendingCount?: number;
  unread?: boolean;
}

/**
 * Unified single-indicator resolver for all sidebar rows (secretary, group, relay, external, CLI).
 * Strict 5-level mutually exclusive priority:
 * 1. error / blocked -> red dot
 * 2. pending user action -> numeric pill (1..99 / 99+)
 * 3. unread new reply -> soft accent dot
 * 4. working -> blue dot
 * 5. completed / paused / disabled / standby
 */
export function deriveSidebarIndicator(input: SidebarIndicatorInput): SidebarIndicator {
  const { state, alertKind, unread } = input;
  const rawPending =
    typeof input.pendingCount === "number" && Number.isFinite(input.pendingCount)
      ? Math.max(0, Math.floor(input.pendingCount))
      : 0;

  if (state === "attention" && alertKind === "error") {
    return { kind: "error" };
  }

  if (rawPending > 0 || (state === "attention" && alertKind === "warn")) {
    const count = Math.max(1, rawPending);
    return {
      kind: "pending",
      count,
      badgeText: count > 99 ? "99+" : String(count),
    };
  }

  if (unread) {
    return { kind: "unread" };
  }

  if (state === "working") {
    return { kind: "working" };
  }

  if (state === "completed") return { kind: "completed" };
  if (state === "paused") return { kind: "paused" };
  if (state === "disabled") return { kind: "disabled" };
  return { kind: "standby" };
}

export const RUNTIME_SORT_RANK: Readonly<Record<GroupVisualState, number>> = {
  attention: 0,
  working: 1,
  standby: 2,
  disabled: 3,
  paused: 4,
  completed: 5,
};

function parseActivityTs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function getGroupActivityTs(
  group: Pick<GroupRuntimeSortInput, "lastActivityAt" | "activeSince" | "progress">,
): number {
  return Math.max(
    parseActivityTs(group.lastActivityAt),
    parseActivityTs(group.progress?.updatedAt),
    parseActivityTs(group.activeSince),
  );
}

/**
 * Default project group ordering shared between `GroupsConfigPage` and the chat sidebar:
 * `attention -> working -> standby -> disabled (no members) -> paused -> completed`,
 * tie-broken by latest activity descending, then Chinese locale name, then `workspaceId`.
 */
export function compareGroupsByRuntime(
  a: GroupRuntimeSortInput,
  b: GroupRuntimeSortInput,
  alertByWorkspace?: ReadonlyMap<string, GroupRuntimeAlertInput> | null,
): number {
  const ra = deriveGroupRuntimeStatus(a, alertByWorkspace?.get(a.workspaceId)).sortRank;
  const rb = deriveGroupRuntimeStatus(b, alertByWorkspace?.get(b.workspaceId)).sortRank;
  if (ra !== rb) return ra - rb;
  const tsDiff = getGroupActivityTs(b) - getGroupActivityTs(a);
  if (tsDiff !== 0) return tsDiff;
  const nameA = a.name.trim() || a.workspaceId;
  const nameB = b.name.trim() || b.workspaceId;
  const nameDiff = nameA.localeCompare(nameB, "zh-CN");
  if (nameDiff !== 0) return nameDiff;
  return a.workspaceId.localeCompare(b.workspaceId);
}

export function compareGroupsBySortKey(
  a: GroupRuntimeSortInput,
  b: GroupRuntimeSortInput,
  sort: string | undefined,
  alertByWorkspace?: ReadonlyMap<string, GroupRuntimeAlertInput> | null,
): number {
  if (sort === "members") {
    return (
      b.members - a.members ||
      a.name.localeCompare(b.name, "zh-CN") ||
      a.workspaceId.localeCompare(b.workspaceId)
    );
  }
  if (sort === "name") {
    return a.name.localeCompare(b.name, "zh-CN") || a.workspaceId.localeCompare(b.workspaceId);
  }
  return compareGroupsByRuntime(a, b, alertByWorkspace);
}

/**
 * Latches the currently displayed project group ID into explicit selection state whenever
 * no unsaved draft is open, preventing background runtime re-sorting from unmounting the
 * active editor form while still allowing the list itself to reorder live.
 */
export function reconcileLatchedWorkspaceId(
  selectedWsId: string | null,
  displayedWsId: string | null,
  hasDirtyDraft: boolean,
): string | null {
  if (hasDirtyDraft || !displayedWsId || selectedWsId === displayedWsId) return selectedWsId;
  return displayedWsId;
}

/**
 * Single source of truth for deriving a project group's real-time aggregated status,
 * shared by both the chat sidebar (`GroupListPane`) and group cards (`GroupsConfigPage`).
 */
export function deriveGroupRuntimeStatus(
  group: GroupRuntimeInput,
  alert?: GroupRuntimeAlertInput | null,
): DerivedGroupRuntimeStatus {
  const lifecycle = resolveLifecycle(group);
  const runningCount = Math.max(0, group.runningCount ?? 0);
  const onlineCount = Math.max(runningCount, group.onlineCount ?? runningCount);
  const errorCount = Math.max(0, group.errorCount ?? 0);
  const blockedCount = Math.max(0, group.progress?.blockedCount ?? 0);
  const isProgressBlocked = group.progress?.status === "blocked";
  const hasHardError = blockedCount > 0 || isProgressBlocked || errorCount > 0;
  const hasIdleAlert = Boolean(alert);
  const pendingBoundary = Math.max(0, group.pendingBoundaryApprovals ?? 0);

  if (lifecycle === "completed") {
    return {
      visualState: "completed",
      tone: "ok",
      icon: "check",
      cardLabel: t("written.groups.runtime.completed", "已归档"),
      sortRank: RUNTIME_SORT_RANK.completed,
      runningCount,
      onlineCount,
      errorCount,
      blockedCount,
      isProgressBlocked,
      pendingCount: 0,
    };
  }

  if (lifecycle === "paused") {
    if (errorCount > 0) {
      return {
        visualState: "attention",
        alertKind: "error",
        tone: "error",
        icon: "dot",
        cardLabel: t("written.groups.runtime.errorCount", "异常 · {count} 人", { count: errorCount }),
        sortRank: RUNTIME_SORT_RANK.attention,
        runningCount,
        onlineCount,
        errorCount,
        blockedCount,
        isProgressBlocked,
        pendingCount: 0,
      };
    }
    return {
      visualState: "paused",
      tone: "idle",
      icon: "dot",
      cardLabel: t("written.groups.runtime.paused", "已暂停"),
      sortRank: RUNTIME_SORT_RANK.paused,
      runningCount,
      onlineCount,
      errorCount,
      blockedCount,
      isProgressBlocked,
      pendingCount: 0,
    };
  }

  if (hasHardError) {
    const cardLabel =
      blockedCount > 1
        ? t("written.groups.runtime.blockedCount", "阻塞 · {count} 项", { count: blockedCount })
        : blockedCount === 1 || isProgressBlocked
          ? t("written.groups.runtime.blocked", "阻塞")
          : t("written.groups.runtime.errorCount", "异常 · {count} 人", { count: errorCount });
    return {
      visualState: "attention",
      alertKind: "error",
      tone: "error",
      icon: "dot",
      cardLabel,
      sortRank: RUNTIME_SORT_RANK.attention,
      runningCount,
      onlineCount,
      errorCount,
      blockedCount,
      isProgressBlocked,
      pendingCount: 0,
    };
  }

  const pendingCount = pendingBoundary + (hasIdleAlert ? 1 : 0);
  if (pendingCount > 0) {
    return {
      visualState: "attention",
      alertKind: "warn",
      tone: "waiting",
      icon: "dot",
      cardLabel:
        pendingBoundary > 0 && hasIdleAlert
          ? t("written.groups.runtime.pendingItemsCount", "待处理 · {count} 项", { count: pendingCount })
          : pendingBoundary > 0
            ? t("written.groups.runtime.pendingCount", "待审批 · {count} 项", { count: pendingCount })
            : t("written.groups.runtime.idleAlert", "空闲提醒"),
      sortRank: RUNTIME_SORT_RANK.attention,
      runningCount,
      onlineCount,
      errorCount,
      blockedCount,
      isProgressBlocked,
      pendingCount,
    };
  }

  if (runningCount > 0) {
    return {
      visualState: "working",
      tone: "working",
      icon: "dot",
      cardLabel: t("written.groups.runtime.workingCount", "运行中 · {count} 人", { count: runningCount }),
      sortRank: RUNTIME_SORT_RANK.working,
      runningCount,
      onlineCount,
      errorCount,
      blockedCount,
      isProgressBlocked,
      pendingCount: 0,
    };
  }

  if (group.members === 0) {
    return {
      visualState: "disabled",
      tone: "idle",
      icon: "dot",
      cardLabel: t("written.groups.runtime.noMembers", "无成员"),
      sortRank: RUNTIME_SORT_RANK.disabled,
      runningCount,
      onlineCount,
      errorCount,
      blockedCount,
      isProgressBlocked,
      pendingCount: 0,
    };
  }

  return {
    visualState: "standby",
    tone: "info",
    icon: "dot",
    cardLabel:
      onlineCount > 0
        ? t("written.groups.runtime.standbyIdle", "待命 · {count} 空闲", { count: onlineCount })
        : t("written.groups.runtime.standby", "待命"),
    sortRank: RUNTIME_SORT_RANK.standby,
    runningCount,
    onlineCount,
    errorCount,
    blockedCount,
    isProgressBlocked,
    pendingCount: 0,
  };
}

export interface ArchivedCompletedRecord {
  key: string;
  wasPinned: boolean;
}

/**
 * Builds the exact `listPrefs.setMany` undo payload from the server's authoritative
 * `listPrefs.archiveCompleted` receipt, restoring each item's previous `pinned` state.
 */
export function buildUndoArchivedCompletedItems(
  archived: readonly ArchivedCompletedRecord[],
): GroupListPrefsBatchItem[] {
  return archived.map(({ key, wasPinned }) =>
    wasPinned ? { key, archived: false, pinned: true } : { key, archived: false },
  );
}

export interface ArchiveCompletedPlan {
  count: number;
  workspaceIds: string[];
  archiveItems: GroupListPrefsBatchItem[];
  undoItems: GroupListPrefsBatchItem[];
}

/**
 * Computes the atomic batch archive payload and exact undo payload (preserving prior
 * `pinned` state for each completed group) without touching active or paused groups.
 */
export function buildArchiveCompletedPlan(
  groups: readonly Pick<GroupRuntimeInput, "workspaceId" | "lifecycle">[],
  listPrefs?: GroupListPrefsInput | null,
): ArchiveCompletedPlan {
  const archivedSet = new Set(listPrefs?.archived ?? []);
  const pinnedSet = new Set(listPrefs?.pinned ?? []);
  const seenKeys = new Set<string>();
  const workspaceIds: string[] = [];
  const archiveItems: GroupListPrefsBatchItem[] = [];
  const undoItems: GroupListPrefsBatchItem[] = [];

  for (const group of groups) {
    if (resolveLifecycle(group) !== "completed") continue;
    const key = listKeyForGroup(group.workspaceId);
    if (archivedSet.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    workspaceIds.push(group.workspaceId);
    archiveItems.push({ key, archived: true });
    undoItems.push(
      pinnedSet.has(key)
        ? { key, archived: false, pinned: true }
        : { key, archived: false },
    );
  }

  return {
    count: archiveItems.length,
    workspaceIds,
    archiveItems,
    undoItems,
  };
}

export interface GroupSetLifecycleResult {
  workspaceId: string;
  lifecycle: GroupLifecycle;
  stopped?: string[];
  failed?: { memberId: string; memberName?: string; message: string }[];
}

export interface GroupLifecycleFeedback {
  text: string;
  isError: boolean;
  toastTone?: "ok" | "error";
}

/**
 * Formats bilingual user-facing feedback for `groups.setLifecycle` results,
 * shared across the left sidebar (`ChatWorkbenchPage`) and workspace detail (`useWorkspaceData`).
 */
export function formatLifecycleChangeFeedback(
  lifecycle: GroupLifecycle,
  groupName: string,
  res?: Pick<GroupSetLifecycleResult, "stopped" | "failed"> | null,
): GroupLifecycleFeedback {
  const name = groupName.trim() || t("written.groups.unnamed", "未命名项目组");
  if (lifecycle === "paused") {
    const failed = Array.isArray(res?.failed) ? res.failed : [];
    const stoppedCount = Array.isArray(res?.stopped) ? res.stopped.length : 0;
    if (failed.length > 0) {
      const first = failed[0];
      const firstName = first.memberName?.trim() || first.memberId;
      const firstReason = first.message?.trim() || t("written.groups.pauseFailedFallback", "停机未能完成");
      const more =
        failed.length > 1
          ? t("written.groups.pauseFailedMore", " 等 {count} 人", { count: failed.length })
          : "";
      return {
        text: t(
          "written.groups.pausePartialFailed",
          "已暂停项目组「{name}」，但部分成员未能停止（{member}：{reason}{more}）。请打开成员面板查看并重试。",
          { name, member: firstName, reason: firstReason, more },
        ),
        isError: true,
        toastTone: "error",
      };
    }
    if (stoppedCount > 0) {
      return {
        text: t(
          "written.groups.pauseStoppedCount",
          "已暂停项目组「{name}」（已停止 {count} 位成员省额度）。",
          { name, count: stoppedCount },
        ),
        isError: false,
        toastTone: "ok",
      };
    }
    return {
      text: t("written.groups.pauseDone", "已暂停项目组「{name}」。", { name }),
      isError: false,
    };
  }
  if (lifecycle === "completed") {
    return {
      text: t("written.groups.archiveDone", "已归档项目组「{name}」。", { name }),
      isError: false,
    };
  }
  return {
    text: t("written.groups.resumeDone", "已恢复项目组「{name}」。", { name }),
    isError: false,
  };
}
