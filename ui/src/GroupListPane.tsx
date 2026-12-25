import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from "react";
import { resolveQuickSwitchModifier, type TerminalSessionInfo } from "@hikoo-core/ai-law-contracts";
import { Button, EmptyState, dialogStack, targetLabel, useUiBridge, useUiLocale, useUiPreferences } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  QUICK_SWITCH_BADGE_DELAY_MS,
  formatQuickSwitchBadge,
  hasBlockingModalOpen,
  isPureQuickSwitchModifierDown,
  isQuickSwitchModifierReleased,
  matchQuickSwitchKeydown,
} from "./quick-switch.js";
import {
  collectLayoutPaneIds,
  deriveCliPaneRuntime,
  matchSessionForPane,
  shortCwdLabel,
  summarizeCliGroupRuntime,
  summarizeCliSectionRuntime,
} from "./cli-group-layout.js";
import {
  CLI_ROW_COLLAPSED_KEY,
  GROUP_ROW_COLLAPSED_KEY,
  GROUP_ROW_EXPANDED_KEY,
  buildArchiveCompletedPlan,
  deriveGroupRuntimeStatus,
  deriveSidebarIndicator,
  filterVisibleActiveMembers,
  getGroupActivityTs,
  isRowChildrenExpanded,
  readCollapsedRowIds,
  toggleCollapsedRowId,
  toggleRowExpandOverride,
  writeCollapsedRowIds,
  type GroupLifecycle,
} from "./group-runtime-status.js";
import {
  toIdentityOption,
  type IdentityOptionSource,
  type QuotaPoolAccountSummary,
  type QuotaSnapshotMap,
} from "./identity-options.js";
import { formatSidebarQuotaPill } from "./quota-alert-model.js";
import {
  compareSidebarEntries,
  describeCollapsedWorkspaceStatus,
  formatRelayRowSummary,
  groupRelayEntriesByWorkspace,
  isRelayWorkspaceExpanded,
  readCollapsedRelayWorkspaces,
  toggleRelayWorkspaceCollapse,
  writeCollapsedRelayWorkspaces,
  type RelayWorkspaceCollapseOverride,
  type SessionVisualState,
} from "./relay-workspace-tree.js";
import {
  DEFAULT_SIDEBAR_OPEN_SECTIONS,
  findSelectedSidebarSection,
  isSidebarSectionExpanded,
  isSortableSidebarSectionId,
  moveSidebarSection,
  normalizeSidebarSectionOrder,
  prefersReducedMotion,
  reconcileSectionCollapseOverride,
  reorderSidebarSections,
  toggleSidebarSectionCollapse,
  type SidebarOpenSections,
  type SidebarSectionCollapseOverride,
  type SidebarSectionId,
  type SidebarSortableSectionId,
} from "./sidebar-section-state.js";
import { SidebarFloatingMenu, type SidebarMenuAction } from "./SidebarMenu.js";
import { getSecretaryRotatingSnapshot, subscribeSecretaryRotating } from "./secretary-snapshot.js";
import { sameExceptHandlers } from "./reuse-unchanged.js";
import { useStableCallback } from "./useStableCallback.js";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import type { FallbackAvatarSource, FallbackStatusSnapshot } from "./member-fallback.js";
import { formatMemberQuotaPill } from "./QuotaAlertPill.js";
import { AvatarBadge, useWrittenIdentityContext } from "./v21-widgets.js";
import {
  cliGroupListKey,
  cliGroupSelection,
  encodeSecretaryIdentityKey,
  formatCompactRelativeTime,
  formatRunDuration,
  groupCoSecretaryIds,
  groupLifecycle,
  groupListKey,
  Icon,
  isErrorSessionState,
  isGroupArchived,
  labelForSecretaryState,
  memberDisplayName,
  relayListKey,
  relaySelection,
  resolveMemberIdentity,
  resolveSecretaryAvatar,
  resolveSecretaryIdentity,
  secretaryDisplayName,
  secretaryListKey,
  secretarySelection,
  type CliGroup,
  type GroupSummary,
  type IdleAlertItem,
  type ListPrefs,
  type QuickSwitchRequest,
  type RelayThreadSummary,
  type SecretarySummary,
  type StandardIdentityItem,
} from "./types.js";

export type { SessionVisualState };

function visualStateLabel(state: SessionVisualState): string {
  switch (state) {
    case "attention":
      return t("written.sidebar.stateAttention", "需关注");
    case "working":
      return t("written.sidebar.stateRunning", "运行中");
    case "standby":
      return t("written.status.stopped", "待命");
    case "paused":
      return t("written.lifecycle.paused", "已暂停");
    case "completed":
      return t("written.lifecycle.completed", "已归档");
    case "disabled":
      return t("written.sec.state.disabled", "已停用");
  }
}

interface SidebarQuotaBadge {
  text: string;
  tone: "ok" | "low" | "exhausted" | "auth";
  tooltip: string;
}

function resolveSidebarQuotaBadge(
  source: IdentityOptionSource | null | undefined,
  quotaMap: QuotaSnapshotMap | undefined,
  quotaAccounts: readonly QuotaPoolAccountSummary[] | undefined,
): SidebarQuotaBadge | undefined {
  if (!source) return undefined;
  const option = toIdentityOption(source, quotaMap, undefined, quotaAccounts);
  const pill = formatSidebarQuotaPill(option.quota, option.quotaFullSnapshot);
  if (!pill) return undefined;
  return {
    text: pill.compactLabel,
    tone: pill.level,
    tooltip: pill.tooltip,
  };
}

interface SidebarSubItem {
  id: string;
  label: string;
  tag?: string;
  quotaBadge?: SidebarQuotaBadge;
  tone: "working" | "ok" | "warn" | "error" | "idle";
  stateTitle: string;
  subKind: "cli-pane" | "group-member";
  onSelect: () => void;
}

interface SidebarIdleStatusSubRow {
  lifecycle: GroupLifecycle;
  prefixText: string;
  handoffPrefix?: string;
  secretaryId?: string;
  secretaryName?: string;
  onSelectSecretary?: () => void;
}

interface SidebarEntry {
  key: string;
  kind: "group" | "secretary" | "relay" | "cli";
  selectionId: string;
  state: SessionVisualState;
  stateLabel?: string;
  alertKind?: "error" | "warn";
  alertBadge?: string;
  pendingCount?: number;
  title: string;
  avatar?: string;
  fallbackSource?: FallbackAvatarSource;
  fallbackStatus?: FallbackStatusSnapshot;
  summary: string;
  summaryTone?: "error" | "warn";
  clientTag?: string;
  quotaBadge?: SidebarQuotaBadge;
  activeSince?: string;
  lastActivityAt?: string;
  sortTs: number;
  progress?: {
    done: number;
    total: number;
    ratio: number;
    tone: "working" | "ok" | "error";
    metaText: string;
  };
  pinned: boolean;
  archived: boolean;
  quickAction?: { icon: string; label: string; onClick: () => void };
  menuActions: SidebarMenuAction[];
  onSelect: () => void;
  subItems?: SidebarSubItem[];
  idleStatusSubRow?: SidebarIdleStatusSubRow;
  defaultExpanded?: boolean;
  collapseRowId?: string;
  toggleAriaLabel?: string;
  subListAriaLabel?: string;
  defaultActiveSubId?: string;
  dataWsId?: string;
  dataSecId?: string;
  dataRelayId?: string;
  dataCliId?: string;
  workspaceId?: string;
  workspaceName?: string;
  isExternal?: boolean;
}

type RelaySidebarEntry = SidebarEntry & {
  workspaceId: string;
  workspaceName: string;
};

export interface SessionListPaneProps {
  groups: readonly GroupSummary[];
  secretaries: readonly SecretarySummary[];
  relayThreads: readonly RelayThreadSummary[];
  cliGroups?: readonly CliGroup[];
  cliSessions?: readonly TerminalSessionInfo[];
  identities: readonly StandardIdentityItem[];
  idleAlerts: readonly IdleAlertItem[];
  listPrefs?: ListPrefs;
  selectedId: string | null;
  activeCliPanesByGroup?: Readonly<Record<string, string>>;
  search: string;
  visible: boolean;
  listVisible?: boolean;
  loaded?: boolean;
  revealSeq?: number;
  quickSwitchRequest?: QuickSwitchRequest | null;
  onQuickSwitchHandled?: (seq: number) => void;
  onQuickSwitchSelectTarget?: (target: {
    selectionId: string;
    kind: SidebarEntry["kind"];
    seq: number;
    onSelect: () => void;
  }) => void;
  busyKeys: ReadonlySet<string>;
  unreadKeys?: ReadonlySet<string>;
  onSelectGroup: (workspaceId: string) => void;
  onSelectGroupMember?: (workspaceId: string, memberId: string) => void;
  onSelectSecretary: (secretaryId: string) => void;
  onSelectRelay: (workspaceId: string, threadId: string) => void;
  onSelectCliGroup?: (groupId: string) => void;
  onSelectCliPane?: (groupId: string, paneId: string) => void;
  onManageSecretaries: () => void;
  onCreateSecretary: () => void;
  onCreateGroup: () => void;
  onCreateCliGroup?: () => void;
  onOpenSecretaryConfig: (secretaryId: string) => void;
  onOpenGroupConfig: (workspaceId: string) => void;
  onCreateRelay: (workspaceId?: string) => void;
  onTogglePin: (key: string, nextPinned: boolean) => void;
  onToggleArchive: (key: string, nextArchived: boolean) => void;
  onReorderSections?: (nextOrder: SidebarSortableSectionId[]) => void;
  archivingCompleted?: boolean;
  onArchiveCompleted?: () => void;
  onGroupLifecycle: (group: GroupSummary, lifecycle: "active" | "paused" | "completed") => void;
  onGroupAssignTask: (group: GroupSummary) => void;
  onSecretaryQuickAction: (sec: SecretarySummary) => void;
  onRelayStop: (thread: RelayThreadSummary) => void;
  onRelayRename: (thread: RelayThreadSummary) => void;
  onRelayDelete: (thread: RelayThreadSummary) => void;
  onCliGroupRename?: (group: CliGroup) => void;
  onCliGroupDelete?: (group: CliGroup) => void;
}

function parseTs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function AccordionChevron() {
  return (
    <span className="wsl-section-chevron" aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <path d="M4 6L8 10L12 6" />
      </svg>
    </span>
  );
}

function WorkspaceTreeChevron() {
  return (
    <span className="wsl-ws-chevron" aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <path d="M6 4.5L10 8L6 11.5" />
      </svg>
    </span>
  );
}

function WorkspaceFolderIcon() {
  return (
    <span className="wsl-ws-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <path d="M4.8 5.5h5l2 2h7.4a1.8 1.8 0 0 1 1.8 1.8v7.9a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 17.2V7.3a1.8 1.8 0 0 1 1.8-1.8Z" />
      </svg>
    </span>
  );
}

function CollapsibleSection({
  sectionId,
  open,
  hasSelected = false,
  empty = false,
  onToggle,
  title,
  count,
  statusPill,
  extraClass = "",
  pinGlyph = false,
  sectionIcon,
  action,
  ariaLabel,
  sortable,
  children,
}: {
  sectionId: SidebarSectionId;
  open: boolean;
  hasSelected?: boolean;
  empty?: boolean;
  onToggle: () => void;
  title: string;
  count: number;
  statusPill?: { text: string; tone?: "working" | "warn" | "error" };
  extraClass?: string;
  pinGlyph?: boolean;
  sectionIcon?: string;
  action?: ReactNode;
  ariaLabel: string;
  sortable?: {
    canMoveUp: boolean;
    canMoveDown: boolean;
    dragging: boolean;
    dropTarget: boolean;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onDragStart: (e: DragEvent<HTMLElement>) => void;
    onDragEnter: (e: DragEvent<HTMLElement>) => void;
    onDragOver: (e: DragEvent<HTMLElement>) => void;
    onDragLeave: () => void;
    onDrop: (e: DragEvent<HTMLElement>) => void;
    onDragEnd: () => void;
  };
  children: ReactNode;
}) {
  return (
    <section
      className={`wsl-section${extraClass ? ` ${extraClass}` : ""}`}
      data-section={sectionId}
      data-open={open ? "true" : "false"}
      data-empty={empty ? "true" : undefined}
      data-has-selected={hasSelected ? "true" : undefined}
      data-dragging={sortable?.dragging ? "true" : undefined}
      data-drop-target={sortable?.dropTarget ? "true" : undefined}
      aria-label={ariaLabel}
      onDragEnter={sortable?.onDragEnter}
      onDragOver={sortable?.onDragOver}
      onDragLeave={sortable?.onDragLeave}
      onDrop={sortable?.onDrop}
    >
      <div className="wsl-section-head">
        <div className="wsl-section-main" data-sortable={sortable ? "true" : undefined}>
          <button
            type="button"
            className="wsl-section-toggle"
            aria-expanded={open}
            onClick={onToggle}
          >
            <AccordionChevron />
            {pinGlyph && <Icon name="pin" className="icon wsl-section-pin-glyph" />}
            {!pinGlyph && sectionIcon && <Icon name={sectionIcon} className="icon wsl-section-icon" />}
            <span className="wsl-section-label" title={title}>{title}</span>
            <span className="wsl-section-count">{count}</span>
            {statusPill && (
              <span className="wsl-section-status-pill" data-tone={statusPill.tone}>
                {statusPill.text}
              </span>
            )}
          </button>
          {sortable && (
            <div className="wsl-section-reorder">
              <span
                className="wsl-section-drag-grip"
                draggable
                title={t("written.sidebar.dragSectionTip", "拖拽调整分区顺序，或点击上下箭头调序")}
                onDragStart={sortable.onDragStart}
                onDragEnd={sortable.onDragEnd}
              >
                ⋮⋮
              </span>
              <span className="wsl-section-move-btns">
                <button
                  type="button"
                  className="wsl-section-move-btn"
                  data-wsl-move="up"
                  disabled={!sortable.canMoveUp}
                  title={t("written.sidebar.moveSectionUp", "上移分区")}
                  aria-label={`${title} ${t("written.sidebar.moveSectionUp", "上移分区")}`}
                  onClick={sortable.onMoveUp}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="wsl-section-move-btn"
                  data-wsl-move="down"
                  disabled={!sortable.canMoveDown}
                  title={t("written.sidebar.moveSectionDown", "下移分区")}
                  aria-label={`${title} ${t("written.sidebar.moveSectionDown", "下移分区")}`}
                  onClick={sortable.onMoveDown}
                >
                  ↓
                </button>
              </span>
            </div>
          )}
        </div>
        {action && <div className="wsl-section-action">{action}</div>}
      </div>
      <div className="wsl-section-body" inert={!open}>
        <div className="wsl-section-inner">
          <div className="wsl-section-list" role="list" aria-label={ariaLabel}>
            {children}
          </div>
        </div>
      </div>
    </section>
  );
}

/** Handlers inside `entry` are never called from here: the list looks the row up by key when it is clicked. */
const SessionRow = memo(function SessionRow({
  entry,
  identities,
  selected,
  busy,
  unread,
  menuOpen,
  showKindGlyph,
  nested = false,
  expanded = false,
  activeSubId,
  panelId,
  quickSwitchBadge,
  onToggleExpand,
  timeText,
  onSelect,
  onSelectHandoffSecretary,
  onQuickAction,
  onOpenMenu,
}: {
  entry: SidebarEntry;
  identities: readonly StandardIdentityItem[];
  selected: boolean;
  busy: boolean;
  unread: boolean;
  menuOpen: boolean;
  showKindGlyph: boolean;
  nested?: boolean;
  expanded?: boolean;
  activeSubId?: string;
  panelId?: string;
  quickSwitchBadge?: string;
  onToggleExpand?: (rowId: string, defaultExpanded: boolean) => void;
  timeText: string;
  onSelect: (key: string, subId?: string) => void;
  onSelectHandoffSecretary?: (key: string) => void;
  onQuickAction: (key: string) => void;
  onOpenMenu: (key: string, anchor: HTMLElement) => void;
}) {
  useUiLocale();
  const workingTime = entry.state === "working" && Boolean(entry.activeSince && timeText);
  const badgeTone = entry.summaryTone ?? entry.alertKind;
  const stateLabel = entry.stateLabel ?? visualStateLabel(entry.state);
  const indicator = deriveSidebarIndicator({
    state: entry.state,
    alertKind: entry.alertKind,
    pendingCount: entry.pendingCount,
    unread,
  });
  const indicatorLabel =
    indicator.kind === "pending"
      ? t("written.sidebar.pendingIndicatorAria", "{count} 项待你处理", {
          count: indicator.count ?? 1,
        })
      : indicator.kind === "unread"
        ? t("written.sidebar.unreadCompleted", "有新完成的回复")
        : stateLabel;
  const hasFallbackOrigin =
    entry.kind === "secretary" &&
    Boolean(entry.fallbackStatus?.origin || entry.fallbackSource?.fallbackOrigin);
  const alertBadgeNode = entry.alertBadge && badgeTone && (
    <span className="wsl-alert-badge" data-tone={badgeTone}>
      {entry.alertBadge}
    </span>
  );
  const hasSubItems = Boolean(
    entry.collapseRowId &&
      onToggleExpand &&
      ((entry.subItems && entry.subItems.length > 0) || entry.idleStatusSubRow),
  );

  const rowNode = (
    <div
      className={`${nested ? "wsl-row wsl-row--nested" : "wsl-row"}${hasSubItems ? " wsl-row--expandable" : ""}`}
      role={hasSubItems ? undefined : "listitem"}
      data-state={entry.state}
      data-alert-kind={entry.alertKind}
      data-selected={selected ? "true" : undefined}
      data-unread={indicator.kind === "unread" ? "true" : undefined}
      data-archived={entry.archived ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      data-quick-switch-badge={quickSwitchBadge || undefined}
      data-kind={entry.kind}
      data-ws-id={entry.dataWsId}
      data-sec-id={entry.dataSecId}
      data-relay-id={entry.dataRelayId}
      data-cli-id={entry.dataCliId}
    >
      {hasSubItems && (
        <button
          type="button"
          className="wsl-row-chevron-btn"
          data-open={expanded ? "true" : "false"}
          aria-expanded={expanded}
          aria-controls={panelId}
          title={entry.toggleAriaLabel}
          aria-label={entry.toggleAriaLabel}
          onClick={(event) => {
            event.stopPropagation();
            onToggleExpand!(entry.collapseRowId!, entry.defaultExpanded ?? true);
          }}
        >
          <WorkspaceTreeChevron />
        </button>
      )}
      <button
        type="button"
        className="wsl-row-main"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(entry.key)}
      >
        {entry.kind === "secretary" || entry.kind === "group" ? (
          <span className="wsl-media-row">
            <span className={`wsl-avatar-wrap${hasFallbackOrigin ? " has-fallback-origin" : ""}`}>
              {entry.kind === "secretary" ? (
                <FallbackAvatarBadge
                  source={entry.fallbackSource}
                  fallbackStatus={entry.fallbackStatus}
                  identities={identities}
                  src={entry.avatar}
                  name={entry.title}
                  size={34}
                  tone="gold"
                />
              ) : (
                <AvatarBadge
                  src={entry.avatar}
                  name={entry.title}
                  size={34}
                  tone="seal"
                />
              )}
              <span
                className="wsl-dot wsl-dot--corner"
                data-indicator={indicator.kind}
                title={indicatorLabel}
                aria-label={indicatorLabel}
              >
                {indicator.kind === "completed" ? (
                  <Icon name="check" className="icon wsl-dot-check" />
                ) : indicator.kind === "pending" ? (
                  <span className="wsl-dot-count" aria-hidden="true">
                    {indicator.badgeText}
                  </span>
                ) : (
                  <span className="wsl-dot-core" aria-hidden="true" />
                )}
              </span>
            </span>
            <span className="wsl-media-body">
              <span className="wsl-line1">
                <span className="wsl-title" title={entry.title}>
                  {entry.title}
                </span>
                {entry.pinned && (
                  <span
                    className="wsl-pin-badge"
                    title={t("written.sidebar.pinned", "已置顶")}
                    aria-label={t("written.sidebar.pinned", "已置顶")}
                  >
                    <Icon name="pin" />
                  </span>
                )}
                {timeText && (
                  <span className={`wsl-time-slot${workingTime ? " is-working" : ""}`}>
                    {timeText}
                  </span>
                )}
              </span>
              <span className="wsl-line2" data-tone={entry.summaryTone}>
                {alertBadgeNode}
                <span className="wsl-summary" title={entry.summary}>
                  {entry.summary}
                </span>
              </span>
              {entry.kind === "secretary" && (entry.clientTag || entry.quotaBadge) && (
                <span className="wsl-sec-meta">
                  {entry.clientTag && <span className="wsl-subrow-tag">{entry.clientTag}</span>}
                  {entry.quotaBadge && (
                    <span
                      className="wsl-subrow-quota"
                      data-tone={entry.quotaBadge.tone}
                      title={entry.quotaBadge.tooltip}
                    >
                      {entry.quotaBadge.text}
                    </span>
                  )}
                </span>
              )}
              {entry.progress && (
                <span className="wsl-line3">
                  <span
                    className="wsl-progress-track"
                    role="progressbar"
                    aria-label={`进展 ${entry.progress.metaText}`}
                    aria-valuenow={entry.progress.done}
                    aria-valuemin={0}
                    aria-valuemax={entry.progress.total}
                  >
                    <span
                      className="wsl-progress-fill"
                      data-tone={entry.progress.tone}
                      style={{ transform: `scaleX(${entry.progress.ratio})` }}
                    />
                  </span>
                  <span className="wsl-progress-meta">{entry.progress.metaText}</span>
                </span>
              )}
            </span>
          </span>
        ) : (
          <>
            <span className="wsl-line1">
              <span
                className="wsl-dot"
                data-indicator={indicator.kind}
                title={indicatorLabel}
                aria-label={indicatorLabel}
              >
                {indicator.kind === "completed" ? (
                  <Icon name="check" className="icon wsl-dot-check" />
                ) : indicator.kind === "pending" ? (
                  <span className="wsl-dot-count" aria-hidden="true">
                    {indicator.badgeText}
                  </span>
                ) : (
                  <span className="wsl-dot-core" aria-hidden="true" />
                )}
              </span>
              {showKindGlyph && entry.kind === "relay" && (
                <Icon name="branch" className="icon wsl-kind-glyph" />
              )}
              {entry.kind === "cli" && (
                <Icon name="terminal" className="icon wsl-kind-glyph" />
              )}
              <span className="wsl-title" title={entry.title}>
                {entry.title}
              </span>
              {entry.pinned && (
                <span
                  className="wsl-pin-badge"
                  title={t("written.sidebar.pinned", "已置顶")}
                  aria-label={t("written.sidebar.pinned", "已置顶")}
                >
                  <Icon name="pin" />
                </span>
              )}
              {timeText && (
                <span className={`wsl-time-slot${workingTime ? " is-working" : ""}`}>
                  {timeText}
                </span>
              )}
            </span>

            <span className="wsl-line2" data-tone={entry.summaryTone}>
              {alertBadgeNode}
              <span className="wsl-summary" title={entry.summary}>
                {entry.summary}
              </span>
            </span>
          </>
        )}
      </button>

      {quickSwitchBadge && (
        <kbd className="wsl-quick-switch-badge" aria-hidden="true">
          {quickSwitchBadge}
        </kbd>
      )}
      <div className="wsl-actions">
        {entry.quickAction && (
          <button
            type="button"
            className="wsl-icon-btn"
            disabled={busy}
            title={entry.quickAction.label}
            aria-label={entry.quickAction.label}
            onClick={(event) => {
              event.stopPropagation();
              onQuickAction(entry.key);
            }}
          >
            <Icon name={entry.quickAction.icon} />
          </button>
        )}
        <button
          type="button"
          className="wsl-icon-btn"
          disabled={busy}
          title={t("written.sidebar.moreActions", "更多操作")}
          aria-label={t("written.sidebar.moreActionsFor", "更多操作：{title}", { title: entry.title })}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(event) => {
            event.stopPropagation();
            onOpenMenu(entry.key, event.currentTarget);
          }}
        >
          <Icon name="more" />
        </button>
      </div>
    </div>
  );

  if (!hasSubItems) return rowNode;

  return (
    <div
      className="wsl-expandable-item"
      role="listitem"
      data-open={expanded ? "true" : "false"}
      data-kind={entry.kind}
      data-has-selected={selected ? "true" : undefined}
    >
      {rowNode}
      <div id={panelId} className="wsl-ws-body wsl-row-subbody" inert={!expanded}>
        <div className="wsl-ws-inner">
          <div className="wsl-ws-children wsl-sublist" role="list" aria-label={entry.subListAriaLabel}>
            {entry.subItems && entry.subItems.length > 0 ? (
              entry.subItems.map((sub) => {
                const isSubActive = Boolean(activeSubId && sub.id === activeSubId);
                return (
                <div key={sub.id} role="listitem" className="wsl-subrow-item">
                  <button
                    type="button"
                    className="wsl-subrow"
                    data-subkind={sub.subKind}
                    data-sub-id={sub.id}
                    data-tone={sub.tone}
                    data-active={isSubActive ? "true" : undefined}
                    aria-current={isSubActive ? "true" : undefined}
                    title={[sub.label, sub.stateTitle, sub.tag, sub.quotaBadge?.tooltip ?? sub.quotaBadge?.text].filter(Boolean).join(" · ")}
                    onClick={() => onSelect(entry.key, sub.id)}
                  >
                    <span className="wsl-subrow-dot" data-tone={sub.tone} aria-hidden="true" />
                    <span className="wsl-subrow-name">{sub.label}</span>
                    {sub.tag && <span className="wsl-subrow-tag">{sub.tag}</span>}
                    {sub.quotaBadge && (
                      <span
                        className="wsl-subrow-quota"
                        data-tone={sub.quotaBadge.tone}
                        title={sub.quotaBadge.tooltip}
                      >
                        {sub.quotaBadge.text}
                      </span>
                    )}
                  </button>
                </div>
                );
              })
            ) : entry.idleStatusSubRow ? (
              <div role="listitem" className="wsl-subrow-item">
                <div
                  className={
                    entry.idleStatusSubRow.secretaryId && entry.idleStatusSubRow.secretaryName
                      ? "wsl-idle-subrow wsl-idle-subrow--handoff"
                      : "wsl-idle-subrow"
                  }
                  data-subkind="group-idle"
                  data-lifecycle={entry.idleStatusSubRow.lifecycle}
                  title={
                    entry.idleStatusSubRow.secretaryId && entry.idleStatusSubRow.secretaryName
                      ? `${entry.idleStatusSubRow.prefixText} · ${entry.idleStatusSubRow.handoffPrefix ?? ""} ${entry.idleStatusSubRow.secretaryName}`.trim()
                      : entry.idleStatusSubRow.prefixText
                  }
                  onClick={() => onSelect(entry.key)}
                >
                  <span className="wsl-idle-subrow-copy">
                    {entry.idleStatusSubRow.secretaryId && entry.idleStatusSubRow.secretaryName ? (
                      <>
                        <span className="wsl-idle-subrow-status">
                          {entry.idleStatusSubRow.prefixText}
                          {" · "}
                        </span>
                        <span className="wsl-idle-subrow-handoff">
                          {entry.idleStatusSubRow.handoffPrefix ?? ""}
                        </span>
                      </>
                    ) : (
                      entry.idleStatusSubRow.prefixText
                    )}
                  </span>
                  {entry.idleStatusSubRow.secretaryId && entry.idleStatusSubRow.secretaryName && (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="wsl-idle-subrow-sec-link"
                        data-action="select-handoff-secretary"
                        data-sec-id={entry.idleStatusSubRow.secretaryId}
                        title={t("written.sidebar.openSecretaryTip", "前往与「{name}」对话", {
                          name: entry.idleStatusSubRow.secretaryName,
                        })}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSelectHandoffSecretary?.(entry.key);
                        }}
                      >
                        {entry.idleStatusSubRow.secretaryName}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}, sameExceptHandlers);

export function SessionListPane({
  groups,
  secretaries,
  relayThreads,
  cliGroups = [],
  cliSessions = [],
  identities,
  idleAlerts,
  listPrefs,
  selectedId,
  activeCliPanesByGroup,
  search,
  visible,
  listVisible,
  loaded = true,
  revealSeq = 0,
  quickSwitchRequest = null,
  onQuickSwitchHandled,
  onQuickSwitchSelectTarget,
  busyKeys,
  unreadKeys,
  onSelectGroup,
  onSelectGroupMember,
  onSelectSecretary,
  onSelectRelay,
  onSelectCliGroup,
  onSelectCliPane,
  onManageSecretaries,
  onCreateSecretary,
  onCreateGroup,
  onCreateCliGroup,
  onOpenSecretaryConfig,
  onOpenGroupConfig,
  onCreateRelay,
  onTogglePin,
  onToggleArchive,
  onReorderSections,
  archivingCompleted = false,
  onArchiveCompleted,
  onGroupLifecycle,
  onGroupAssignTask,
  onSecretaryQuickAction,
  onRelayStop,
  onRelayRename,
  onRelayDelete,
  onCliGroupRename,
  onCliGroupDelete,
}: SessionListPaneProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const { quotaMap, quotaAccounts } = useWrittenIdentityContext();
  const isMac = bridge?.platform
    ? bridge.platform === "darwin"
    : typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const quickSwitchModifier = resolveQuickSwitchModifier(preferences.quickSwitchShortcut, isMac);
  const [showQuickSwitchBadges, setShowQuickSwitchBadges] = useState(false);
  const quickSwitchBadgeTimerRef = useRef<number | null>(null);
  const showQuickSwitchBadgesRef = useRef(false);
  showQuickSwitchBadgesRef.current = showQuickSwitchBadges;
  const handledQuickSwitchSeqRef = useRef(0);
  const wsPanelIdPrefix = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [openSections, setOpenSections] = useState<SidebarOpenSections>(() => ({
    ...DEFAULT_SIDEBAR_OPEN_SECTIONS,
  }));
  const [externalEmptyExpanded, setExternalEmptyExpanded] = useState(false);
  const [manualSectionCollapse, setManualSectionCollapse] =
    useState<SidebarSectionCollapseOverride | null>(null);
  const [draggingSection, setDraggingSection] = useState<SidebarSortableSectionId | null>(null);
  const draggingSectionRef = useRef<SidebarSortableSectionId | null>(null);
  const [dropTargetSection, setDropTargetSection] = useState<SidebarSortableSectionId | null>(null);
  const [collapsedRelayWorkspaces, setCollapsedRelayWorkspaces] = useState<ReadonlySet<string>>(() =>
    readCollapsedRelayWorkspaces(),
  );
  const [collapsedCliRows, setCollapsedCliRows] = useState<ReadonlySet<string>>(() =>
    readCollapsedRowIds(CLI_ROW_COLLAPSED_KEY),
  );
  const [collapsedGroupRows, setCollapsedGroupRows] = useState<ReadonlySet<string>>(() =>
    readCollapsedRowIds(GROUP_ROW_COLLAPSED_KEY),
  );
  const [expandedGroupRows, setExpandedGroupRows] = useState<ReadonlySet<string>>(() =>
    readCollapsedRowIds(GROUP_ROW_EXPANDED_KEY),
  );
  const collapsedGroupRowsRef = useRef(collapsedGroupRows);
  collapsedGroupRowsRef.current = collapsedGroupRows;
  const expandedGroupRowsRef = useRef(expandedGroupRows);
  expandedGroupRowsRef.current = expandedGroupRows;
  const [manualRelayCollapse, setManualRelayCollapse] =
    useState<RelayWorkspaceCollapseOverride | null>(null);
  const [menuState, setMenuState] = useState<{ key: string; anchorEl: HTMLElement } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setManualRelayCollapse((prev) =>
      prev && (prev.selectionId !== selectedId || (prev.revealSeq ?? 0) !== revealSeq)
        ? null
        : prev,
    );
  }, [selectedId, revealSeq]);

  const pinnedSet = useMemo(() => new Set(listPrefs?.pinned ?? []), [listPrefs?.pinned]);
  const archivedSet = useMemo(() => new Set(listPrefs?.archived ?? []), [listPrefs?.archived]);
  const secretaryNames = useMemo(
    () => new Map(secretaries.map((s) => [s.id, secretaryDisplayName(s, identities)])),
    [secretaries, identities],
  );
  const identityById = useMemo(
    () => new Map(identities.map((i) => [i.id, i])),
    [identities],
  );
  const alertByWorkspace = useMemo(() => {
    const map = new Map<string, IdleAlertItem>();
    for (const alert of idleAlerts) {
      if (!map.has(alert.workspaceId)) map.set(alert.workspaceId, alert);
    }
    return map;
  }, [idleAlerts]);

  const activeGroupsBySecretary = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of groups) {
      if (groupLifecycle(g) !== "active") continue;
      const secIds = new Set<string>();
      if (g.secretaryId) secIds.add(g.secretaryId);
      for (const coId of groupCoSecretaryIds(g)) secIds.add(coId);
      for (const id of secIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [groups]);

  const query = search.trim().toLowerCase();
  const hasQuery = query.length > 0;
  const rotatingSecretaries = useSyncExternalStore(
    subscribeSecretaryRotating,
    getSecretaryRotatingSnapshot,
    getSecretaryRotatingSnapshot,
  );

  const allEntries = useMemo<SidebarEntry[]>(() => {
    const list: SidebarEntry[] = [];

    for (const sec of secretaries) {
      const key = secretaryListKey(sec.id);
      const archived = archivedSet.has(key);
      const pinned = !archived && pinnedSet.has(key);
      const pendingApprovals = Math.max(0, sec.pendingApprovals ?? 0);
      const pendingQuestions = Math.max(0, sec.pendingQuestions ?? 0);
      const pending = pendingApprovals + pendingQuestions;
      const isRotating = rotatingSecretaries.has(sec.id);
      const isLive = sec.enabled && (sec.state === "running" || sec.state === "starting" || sec.state === "idle");
      const isWorking = isRotating || (sec.enabled && (sec.busy || sec.state === "running" || sec.state === "starting"));
      const isError = !isRotating && sec.enabled && isErrorSessionState(sec.state);
      const activeGroupCount = activeGroupsBySecretary.get(sec.id) ?? 0;

      let state: SessionVisualState;
      let stateLabel: string | undefined;
      let alertKind: "error" | "warn" | undefined;
      if (isError || pending > 0) {
        state = "attention";
        alertKind = isError ? "error" : "warn";
      } else if (isWorking) {
        state = "working";
      } else if (!sec.configured || !sec.enabled || sec.state === "disabled") {
        state = "disabled";
        stateLabel = t("written.sec.state.disabled", "已停用");
      } else if (sec.state === "stopped") {
        state = "standby";
        stateLabel = t("written.status.stopped", "待命");
      } else {
        state = "standby";
        stateLabel = t("written.status.idle", "空闲");
      }

      let summary: string;
      let summaryTone: "error" | "warn" | undefined;
      let alertBadge: string | undefined;
      if (isRotating) {
        summary = t("written.sec.rotate.busy", "正在换代…");
      } else if (isError) {
        alertBadge = t("written.status.error", "异常");
        summary = t("written.sec.state.errorSummary", "会话异常");
        summaryTone = "error";
      } else if (pending > 0) {
        alertBadge = t("written.sidebar.alertPending", "待处理");
        summary =
          pendingQuestions > 0
            ? t("written.sidebar.pendingItems", "{count} 项待处理", { count: pending })
            : t("written.sidebar.pendingApprovals", "{count} 项待审批", { count: pendingApprovals });
        summaryTone = "warn";
      } else if (!sec.configured) {
        summary = t("written.sidebar.secPendingIdentity", "待选身份");
      } else if (!sec.enabled) {
        summary = t("written.sec.statusDisabled", "已停用");
      } else if (isWorking) {
        summary = activeGroupCount > 0
          ? t("written.sidebar.secWorkingWithGroups", "工作中 · 跟进 {count} 个活跃组", { count: activeGroupCount })
          : t("written.sec.state.working", "工作中");
      } else if (activeGroupCount > 0) {
        summary = t("written.sidebar.secStateWithGroups", "{state} · 跟进 {count} 个活跃组", {
          state: labelForSecretaryState(sec.state, false),
          count: activeGroupCount,
        });
      } else if (sec.groupCount > 0) {
        summary = t("written.sidebar.secStateGroupCount", "{state} · {count} 组", {
          state: labelForSecretaryState(sec.state, false),
          count: sec.groupCount,
        });
      } else {
        summary = labelForSecretaryState(sec.state, false);
      }

      if (hasQuery) {
        const hay = [secretaryDisplayName(sec, identities), sec.name, sec.bio ?? "", alertBadge ?? "", summary].join(" ").toLowerCase();
        if (!hay.includes(query)) continue;
      }

      const secQuickSpec: { icon: string; label: string } | null = isRotating
        ? null
        : !sec.configured
          ? { icon: "settings", label: t("written.sidebar.secActionConfig", "配置身份") }
          : !sec.enabled
            ? { icon: "play", label: t("written.sidebar.secActionEnable", "启用秘书") }
            : isLive || sec.busy || isError
              ? { icon: "stop", label: t("written.sidebar.secActionStop", "停止会话") }
              : null;

      const quickAction = archived
        ? { icon: "unarchive", label: t("written.sidebar.unarchive", "取消归档"), onClick: () => onToggleArchive(key, false) }
        : secQuickSpec
          ? { icon: secQuickSpec.icon, label: secQuickSpec.label, onClick: () => onSecretaryQuickAction(sec) }
          : undefined;

      const menuActions: SidebarMenuAction[] = [
        {
          id: "pin",
          label: pinned ? t("written.sidebar.unpin", "取消置顶") : t("written.sidebar.pin", "置顶"),
          icon: "pin",
          onSelect: () => onTogglePin(key, !pinned),
        },
        ...(secQuickSpec
          ? [
              {
                id: "sec-toggle",
                label: secQuickSpec.label,
                icon: secQuickSpec.icon,
                onSelect: () => onSecretaryQuickAction(sec),
              },
            ]
          : []),
        {
          id: "archive",
          label: archived ? t("written.sidebar.unarchive", "取消归档") : t("written.sidebar.archive", "归档"),
          icon: archived ? "unarchive" : "archive",
          dividerBefore: true,
          onSelect: () => onToggleArchive(key, !archived),
        },
        {
          id: "config",
          label: t("written.sidebar.secConfig", "秘书配置"),
          icon: "settings",
          onSelect: () => onOpenSecretaryConfig(sec.id),
        },
      ];

      const secActiveIdentity = resolveSecretaryIdentity(sec, identities);
      const secRawEngine =
        secActiveIdentity?.targetId ||
        secActiveIdentity?.harnessId ||
        sec.harness?.trim() ||
        undefined;
      const secClientTag = secRawEngine ? targetLabel(secRawEngine) : undefined;
      const secQuotaSource: IdentityOptionSource | undefined =
        secActiveIdentity ??
        (secRawEngine
          ? {
              name: secretaryDisplayName(sec, identities, "未命名秘书"),
              ref: { harness: secRawEngine },
              harnessId: secRawEngine,
              targetId: secRawEngine,
            }
          : undefined);
      const secQuotaBadge = resolveSidebarQuotaBadge(secQuotaSource, quotaMap, quotaAccounts);

      list.push({
        key,
        kind: "secretary",
        selectionId: secretarySelection(sec.id),
        state,
        stateLabel,
        alertKind,
        alertBadge,
        pendingCount: pending,
        title: secretaryDisplayName(sec, identities, "未命名秘书"),
        avatar: resolveSecretaryAvatar(sec, identities),
        fallbackSource: {
          identity: sec.identity,
          harness: sec.harness,
          avatar: sec.avatar,
          fallbackOrigin: sec.fallbackOrigin,
        },
        fallbackStatus: sec.fallbackStatus,
        summary,
        summaryTone,
        clientTag: secClientTag,
        quotaBadge: secQuotaBadge,
        activeSince: sec.activeSince,
        lastActivityAt: sec.lastActivityAt,
        sortTs: Math.max(parseTs(sec.lastActivityAt), parseTs(sec.activeSince)),
        pinned,
        archived,
        quickAction,
        menuActions,
        onSelect: () => onSelectSecretary(sec.id),
        dataSecId: sec.id,
      });
    }

    for (const thread of relayThreads) {
      const key = relayListKey(thread.workspaceId, thread.id);
      const archived = archivedSet.has(key);
      const pinned = !archived && pinnedSet.has(key);
      const isExternal = Boolean(thread.externalSource);
      const pendingCount = Math.max(0, thread.pendingQuestions ?? (thread.waitingApproval ? 1 : 0));
      const waitingApproval = pendingCount > 0 || Boolean(thread.waitingApproval);
      const isWorking =
        thread.status === "active" ||
        Boolean(thread.activeTurnId);
      const canStopMainTurn =
        thread.stoppable ?? (thread.status === "active" || Boolean(thread.activeTurnId));
      const state: SessionVisualState = waitingApproval
        ? "attention"
        : isWorking
          ? "working"
          : "standby";
      const alertKind: "error" | "warn" | undefined = waitingApproval ? "warn" : undefined;
      const alertBadge = waitingApproval
        ? t("written.sidebar.externalWaitingApproval", "待审批")
        : undefined;
      const summaryTone: "error" | "warn" | undefined = waitingApproval ? "warn" : undefined;
      const currentKey = encodeSecretaryIdentityKey(thread.currentIdentityRef);
      const matchedIdentity = currentKey ? identityById.get(currentKey) : undefined;
      const identityLabel = currentKey
        ? (matchedIdentity?.name ?? currentKey.replace(/^(identity|harness):/, ""))
        : "";
      const workspaceName = thread.workspaceName?.trim() || t("written.relay.defaultWorkspace", "工作区");
      const externalLabel = isExternal
        ? (thread.externalSource?.clientName?.trim() || t("written.relay.externalBadge", "外部派发"))
        : "";
      let quotaLabel = "";
      if (isExternal && matchedIdentity) {
        const opt = toIdentityOption(matchedIdentity, quotaMap, undefined, quotaAccounts);
        const pill = formatMemberQuotaPill(opt.quota, opt.quotaFullSnapshot);
        if (pill?.compactLabel) quotaLabel = pill.compactLabel;
      }
      const summary = isExternal
        ? [externalLabel, identityLabel, quotaLabel, pinned || archived ? workspaceName : ""]
            .filter(Boolean)
            .join(" · ")
        : formatRelayRowSummary({
            identityLabel,
            workspaceName,
            includeWorkspaceName: pinned || archived,
          });
      const title = thread.title?.trim() || t("written.relay.untitled", "未命名接力");

      if (hasQuery) {
        const hay = [
          title,
          thread.workspaceName ?? "",
          identityLabel,
          externalLabel,
          isExternal ? t("written.relay.externalBadge", "外部派发") : "",
          summary,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(query)) continue;
      }

      const quickAction = archived
        ? { icon: "unarchive", label: t("written.sidebar.unarchive", "取消归档"), onClick: () => onToggleArchive(key, false) }
        : canStopMainTurn
          ? { icon: "stop", label: t("written.sidebar.stopCurrentTurn", "停止当前回合"), onClick: () => onRelayStop(thread) }
          : undefined;

      const menuActions: SidebarMenuAction[] = [
        {
          id: "pin",
          label: pinned ? t("written.sidebar.unpin", "取消置顶") : t("written.sidebar.pin", "置顶"),
          icon: "pin",
          onSelect: () => onTogglePin(key, !pinned),
        },
        {
          id: "rename",
          label: t("written.action.rename", "重命名"),
          icon: "edit",
          onSelect: () => onRelayRename(thread),
        },
        {
          id: "archive",
          label: archived ? t("written.sidebar.unarchive", "取消归档") : t("written.sidebar.archive", "归档"),
          icon: archived ? "unarchive" : "archive",
          dividerBefore: true,
          onSelect: () => onToggleArchive(key, !archived),
        },
        {
          id: "delete",
          label: t("written.action.delete", "删除"),
          icon: "trash",
          danger: true,
          disabled: isWorking,
          onSelect: () => onRelayDelete(thread),
        },
      ];

      list.push({
        key,
        kind: "relay",
        selectionId: relaySelection(thread.workspaceId, thread.id),
        state,
        alertKind,
        alertBadge,
        pendingCount,
        title,
        summary,
        summaryTone,
        activeSince: thread.activeSince,
        lastActivityAt: thread.updatedAt,
        sortTs: Math.max(parseTs(thread.updatedAt), parseTs(thread.activeSince)),
        pinned,
        archived,
        quickAction,
        menuActions,
        onSelect: () => onSelectRelay(thread.workspaceId, thread.id),
        workspaceId: thread.workspaceId,
        workspaceName,
        isExternal,
        dataRelayId: `${thread.workspaceId}:${thread.id}`,
      });
    }

    for (const group of groups) {
      const key = groupListKey(group.workspaceId);
      const archived = isGroupArchived(group, listPrefs);
      const pinned = !archived && pinnedSet.has(key);
      const lifecycle = groupLifecycle(group);
      const alert = alertByWorkspace.get(group.workspaceId);
      const runtime = deriveGroupRuntimeStatus(group, alert);
      const running = runtime.runningCount;
      const online = runtime.onlineCount;
      const errors = runtime.errorCount;
      const blockedCount = runtime.blockedCount;
      const isProgressBlocked = runtime.isProgressBlocked;
      const secName = group.secretaryId ? (secretaryNames.get(group.secretaryId) ?? "") : "";
      const state: SessionVisualState = runtime.visualState;
      const alertKind = runtime.alertKind;
      const pendingBoundary = Math.max(0, group.pendingBoundaryApprovals ?? 0);

      let summary: string;
      let summaryTone: "error" | "warn" | undefined;
      let alertBadge: string | undefined;
      if (state === "attention") {
        if (lifecycle === "paused" && errors > 0) {
          alertBadge = t("written.status.error", "异常");
          summary = errors === 1
            ? t("written.sidebar.groupErrorsOne", "1 位成员异常或断连")
            : t("written.sidebar.groupErrors", "{count} 位成员异常或断连", { count: errors });
          summaryTone = "error";
        } else if (blockedCount > 0 || isProgressBlocked) {
          alertBadge = t("written.sidebar.alertBlocked", "阻塞");
          const blockedVal = blockedCount || 1;
          summary = group.progress?.blockedTitle || (blockedVal === 1
            ? t("written.sidebar.blockedStepsOne", "1 项步骤受阻")
            : t("written.sidebar.blockedSteps", "{count} 项步骤受阻", { count: blockedVal }));
          summaryTone = "error";
        } else if (errors > 0) {
          alertBadge = t("written.status.error", "异常");
          summary = errors === 1
            ? t("written.sidebar.groupErrorsOne", "1 位成员异常或断连")
            : t("written.sidebar.groupErrors", "{count} 位成员异常或断连", { count: errors });
          summaryTone = "error";
        } else {
          alertBadge = t("written.sidebar.alertPending", "待处理");
          summary =
            pendingBoundary > 0 && alert
              ? t("written.sidebar.pendingItems", "{count} 项待处理", { count: runtime.pendingCount })
              : pendingBoundary > 0
                ? t("written.sidebar.pendingBoundaryApprovals", "{count} 项权限申请待审批", {
                    count: pendingBoundary,
                  })
                : alert?.blockedSummary || alert?.summary || t("written.sidebar.idleAlertSummary", "空闲提醒 · 待决策");
          summaryTone = "warn";
        }
      } else if (lifecycle === "completed") {
        summary = group.progress?.total
          ? t("written.sidebar.groupArchivedSteps", "已归档 · 共 {total} 步", { total: group.progress.total })
          : t("written.lifecycle.completed", "已归档");
      } else if (lifecycle === "paused") {
        summary = t("written.lifecycle.paused", "已暂停");
      } else if (group.progress?.activeStepTitle) {
        summary = group.progress.activeStepTitle;
      } else if (running > 0) {
        summary = running === 1
          ? t("written.sidebar.groupWorkingMembersOne", "1 位成员工作中")
          : t("written.sidebar.groupWorkingMembers", "{count} 位成员工作中", { count: running });
      } else if (group.members === 0) {
        summary = t("written.sidebar.groupNoMembers", "暂无可用成员");
      } else if (online > 0) {
        summary = online === 1
          ? t("written.sidebar.groupIdleMembersOne", "1 位成员空闲")
          : t("written.sidebar.groupIdleMembers", "{count} 位成员空闲", { count: online });
      } else {
        summary = group.members === 1
          ? t("written.sidebar.groupStandbyMembersOne", "1 位成员待命")
          : t("written.sidebar.groupStandbyMembers", "{count} 位成员待命", { count: group.members });
      }

      const title = group.name?.trim() || "未命名项目组";
      const visibleActiveMembers = filterVisibleActiveMembers(group.activeMembers);
      const groupSubItems: SidebarSubItem[] | undefined =
        visibleActiveMembers.length > 0
          ? visibleActiveMembers.map((m) => {
              const displayName = memberDisplayName(
                { id: m.memberId, name: m.name, identity: m.identity, harness: m.harness },
                identities,
              );
              const matched = resolveMemberIdentity(
                { identity: m.identity, harness: m.harness },
                identities,
              );
              const rawEngine = matched?.targetId || matched?.harnessId || m.harness;
              const tag = rawEngine ? targetLabel(rawEngine) : undefined;
              const memberQuotaSource: IdentityOptionSource | undefined =
                matched ??
                (m.harness?.trim()
                  ? {
                      name: displayName,
                      ref: { harness: m.harness.trim() },
                      harnessId: m.harness.trim(),
                      targetId: m.harness.trim(),
                    }
                  : undefined);
              const quotaBadge = resolveSidebarQuotaBadge(memberQuotaSource, quotaMap, quotaAccounts);
              const tone: SidebarSubItem["tone"] =
                m.state === "running" || m.state === "starting" ? "working" : "error";
              const stateTitle =
                m.state === "running"
                  ? t("written.sidebar.memberStateRunning", "工作中")
                  : m.state === "starting"
                    ? t("written.sidebar.memberStateStarting", "启动中")
                    : t("written.sidebar.memberStateError", "异常");
              return {
                id: m.memberId,
                label: displayName,
                tag,
                quotaBadge,
                tone,
                stateTitle,
                subKind: "group-member",
                onSelect: () =>
                  onSelectGroupMember
                    ? onSelectGroupMember(group.workspaceId, m.memberId)
                    : onSelectGroup(group.workspaceId),
              };
            })
          : undefined;

      if (hasQuery) {
        const hay = [
          title,
          group.workspaceId,
          group.rootPath,
          secName,
          alertBadge ?? "",
          summary,
          group.progress?.activeStepTitle ?? "",
          group.progress?.blockedTitle ?? "",
          ...(groupSubItems ?? []).map((s) => `${s.label} ${s.tag ?? ""}`),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(query)) continue;
      }

      let progressView: SidebarEntry["progress"];
      if (group.progress && group.progress.total > 0) {
        const total = group.progress.total;
        const done = Math.max(0, Math.min(total, group.progress.done));
        const ratio = Math.max(0, Math.min(1, done / total));
        const tone: "working" | "ok" | "error" =
          blockedCount > 0 || isProgressBlocked
            ? "error"
            : lifecycle === "completed" || done >= total
              ? "ok"
              : "working";
        const runPart = running > 0
          ? t("written.sidebar.progressWorkingPart", " · {running}/{total} 工作中", {
              running,
              total: Math.max(group.members, running),
            })
          : "";
        progressView = {
          done,
          total,
          ratio,
          tone,
          metaText: `${t("written.sidebar.progressSteps", "{done}/{total} 步", { done, total })}${runPart}`,
        };
      }

      let quickAction: SidebarEntry["quickAction"];
      if (archived) {
        quickAction = {
          icon: "unarchive",
          label: t("written.sidebar.unarchive", "取消归档"),
          onClick: () => onToggleArchive(key, false),
        };
      } else if (lifecycle === "active") {
        quickAction = {
          icon: "pause",
          label: t("written.sidebar.pauseGroupTip", "暂停项目组（全停省额度）"),
          onClick: () => onGroupLifecycle(group, "paused"),
        };
      } else if (lifecycle === "paused") {
        quickAction = {
          icon: "play",
          label: t("written.action.resume", "恢复进行"),
          onClick: () => onGroupLifecycle(group, "active"),
        };
      } else if (lifecycle === "completed") {
        quickAction = {
          icon: "archive",
          label: t("written.sidebar.archive", "归档"),
          onClick: () => onToggleArchive(key, true),
        };
      }

      const menuActions: SidebarMenuAction[] = [
        {
          id: "pin",
          label: pinned ? t("written.sidebar.unpin", "取消置顶") : t("written.sidebar.pin", "置顶"),
          icon: "pin",
          onSelect: () => onTogglePin(key, !pinned),
        },
        {
          id: "assign",
          label: t("written.groups.more.assignTask", "交办任务"),
          icon: "plus",
          onSelect: () => onGroupAssignTask(group),
        },
        {
          id: "lifecycle",
          label: lifecycle === "active"
            ? t("written.sidebar.pauseGroupMenu", "暂停（全停省额度）")
            : t("written.action.resume", "恢复进行"),
          icon: lifecycle === "active" ? "pause" : "play",
          onSelect: () => onGroupLifecycle(group, lifecycle === "active" ? "paused" : "active"),
        },
        {
          id: "archive",
          label: archived ? t("written.sidebar.unarchive", "取消归档") : t("written.sidebar.archive", "归档"),
          icon: archived ? "unarchive" : "archive",
          dividerBefore: true,
          onSelect: () => onToggleArchive(key, !archived),
        },
        {
          id: "config",
          label: t("written.groups.more.config", "项目组配置"),
          icon: "settings",
          onSelect: () => onOpenGroupConfig(group.workspaceId),
        },
      ];

      const handoffSecretaryId =
        typeof group.secretaryId === "string" && group.secretaryId.trim() && secName.trim()
          ? group.secretaryId.trim()
          : undefined;
      const idleStatusSubRow: SidebarIdleStatusSubRow | undefined =
        !groupSubItems
          ? {
              lifecycle,
              prefixText:
                lifecycle === "completed"
                  ? t("written.sidebar.idleGroupCompleted", "已结项")
                  : lifecycle === "paused"
                    ? t("written.lifecycle.paused", "已暂停")
                    : t("written.sidebar.idleGroupNoActive", "当前无工作中成员"),
              ...(handoffSecretaryId
                ? {
                    handoffPrefix:
                      lifecycle === "paused"
                        ? t("written.sidebar.idleGroupPausedSecPrefix", "秘书")
                        : t("written.sidebar.idleGroupHandoffPrefix", "已交接秘书"),
                    secretaryId: handoffSecretaryId,
                    secretaryName: secName.trim(),
                    onSelectSecretary: () => onSelectSecretary(handoffSecretaryId),
                  }
                : {}),
            }
          : undefined;

      list.push({
        key,
        kind: "group",
        selectionId: group.workspaceId,
        state,
        alertKind,
        alertBadge,
        pendingCount: runtime.pendingCount,
        title,
        avatar: group.avatar,
        summary,
        summaryTone,
        activeSince: group.activeSince,
        lastActivityAt: group.lastActivityAt ?? group.progress?.updatedAt,
        sortTs: getGroupActivityTs(group),
        progress: progressView,
        pinned,
        archived,
        quickAction,
        menuActions,
        onSelect: () => onSelectGroup(group.workspaceId),
        ...(groupSubItems
          ? {
              subItems: groupSubItems,
              defaultExpanded: true,
              collapseRowId: group.workspaceId,
              toggleAriaLabel: t("written.sidebar.toggleGroupActiveMembers", "展开或收起运行中与异常席位"),
              subListAriaLabel: t("written.sidebar.groupActiveMembersAria", "{name} 运行中与异常席位", {
                name: title,
              }),
            }
          : {
              idleStatusSubRow,
              defaultExpanded: lifecycle === "active",
              collapseRowId: group.workspaceId,
              toggleAriaLabel: t("written.sidebar.toggleGroupStatus", "展开或收起项目组状态与交接秘书"),
              subListAriaLabel: t("written.sidebar.groupStatusSublistAria", "{name} 状态与交接秘书", {
                name: title,
              }),
            }),
        dataWsId: group.workspaceId,
      });
    }

    for (const cliGroup of cliGroups) {
      const key = cliGroupListKey(cliGroup.id);
      const archived = archivedSet.has(key);
      const pinned = !archived && pinnedSet.has(key);
      const rt = summarizeCliGroupRuntime(cliGroup, cliSessions);
      const cwdShort = shortCwdLabel(cliGroup.defaultCwd || cliGroup.panes[0]?.cwd);
      const title = cliGroup.name?.trim() || t("written.cli.quickGroupName", "快速终端组");
      const paneById = new Map(cliGroup.panes.map((p) => [p.id, p]));
      const orderedIds = collectLayoutPaneIds(cliGroup.layout);
      const orderedPanes = [
        ...orderedIds.map((id) => paneById.get(id)).filter((p): p is NonNullable<typeof p> => Boolean(p)),
        ...cliGroup.panes.filter((p) => !orderedIds.includes(p.id)),
      ];
      const cliSubItems: SidebarSubItem[] | undefined =
        orderedPanes.length > 0
          ? orderedPanes.map((pane) => {
              const sess = matchSessionForPane(cliGroup.id, pane, cliSessions);
              const badge = deriveCliPaneRuntime(sess);
              const matched =
                pane.kind === "tui" && pane.identityRef
                  ? resolveMemberIdentity(pane.identityRef, identities)
                  : undefined;
              const paneLabel =
                pane.title?.trim() ||
                (pane.kind === "tui"
                  ? matched?.name?.trim() ||
                    pane.identityRef?.identity ||
                    (pane.identityRef?.harness ? targetLabel(pane.identityRef.harness) : "") ||
                    t("written.cli.kindTuiShort", "AI CLI")
                  : shortCwdLabel(pane.cwd || pane.worktreePath) || t("written.cli.kindShellShort", "终端"));
              const rawEngine =
                pane.kind === "tui"
                  ? (sess?.status === "running"
                      ? sess?.meta?.targetId || sess?.meta?.harnessId
                      : undefined) ||
                    matched?.targetId ||
                    matched?.harnessId ||
                    pane.identityRef?.harness
                  : undefined;
              const tag =
                pane.kind === "tui"
                  ? rawEngine
                    ? targetLabel(rawEngine)
                    : t("written.cli.kindTuiShort", "AI CLI")
                  : t("written.cli.kindShellShort", "终端");
              const cliQuotaSource: IdentityOptionSource | undefined =
                pane.kind === "tui"
                  ? (matched ??
                    (rawEngine
                      ? {
                          name: paneLabel,
                          ref: pane.identityRef ?? { harness: rawEngine },
                          harnessId: sess?.meta?.harnessId || pane.identityRef?.harness || rawEngine,
                          targetId: sess?.meta?.targetId || rawEngine,
                        }
                      : undefined))
                  : undefined;
              const quotaBadge =
                pane.kind === "tui"
                  ? resolveSidebarQuotaBadge(cliQuotaSource, quotaMap, quotaAccounts)
                  : undefined;
              const stateTitle =
                badge.activity === "starting"
                  ? t("written.cli.stateStarting", "启动中")
                  : badge.activity === "active"
                    ? t("written.cli.stateActive", "活跃输出中")
                    : badge.activity === "idle"
                      ? t("written.cli.stateIdle", "静默待命")
                      : badge.activity === "awaiting-input"
                        ? t("written.cli.stateAwaiting", "疑似等待输入")
                        : badge.activity === "exited"
                          ? t("written.cli.stateExited", "已退出")
                          : t("written.cli.stateStopped", "未启动");
              return {
                id: pane.id,
                label: paneLabel,
                tag,
                quotaBadge,
                tone: badge.tone,
                stateTitle,
                subKind: "cli-pane",
                onSelect: () =>
                  onSelectCliPane ? onSelectCliPane(cliGroup.id, pane.id) : onSelectCliGroup?.(cliGroup.id),
              };
            })
          : undefined;

      let alertBadge: string | undefined;
      let summaryTone: "error" | "warn" | undefined;
      let summary: string;
      if (rt.errorExitCount > 0) {
        alertBadge = t("written.sidebar.cliErrorBadge", "异常退出");
        summaryTone = "error";
        summary = t("written.sidebar.cliSummaryError", "{count} 格异常退出 · 共 {total} 格", {
          count: rt.errorExitCount,
          total: rt.paneCount,
        });
      } else if (rt.awaitingCount > 0) {
        alertBadge = t("written.sidebar.cliAttentionBadge", "待输入");
        summaryTone = "warn";
        summary = t("written.sidebar.cliSummaryAwaiting", "{count} 格等待输入 · 共 {total} 格", {
          count: rt.awaitingCount,
          total: rt.paneCount,
        });
      } else if (rt.runningCount > 0) {
        summary = [
          t("written.sidebar.cliSummaryRunning", "{running}/{total} 格运行中", {
            running: rt.runningCount,
            total: rt.paneCount,
          }),
          cwdShort,
        ]
          .filter(Boolean)
          .join(" · ");
      } else {
        summary = [
          rt.paneCount === 1
            ? t("written.sidebar.cliSummaryStandbyOne", "1 个窗格 · 未启动")
            : t("written.sidebar.cliSummaryStandby", "{total} 个窗格 · 未启动", {
                total: rt.paneCount,
              }),
          cwdShort,
        ]
          .filter(Boolean)
          .join(" · ");
      }

      if (hasQuery) {
        const hay = [
          title,
          cliGroup.id,
          cliGroup.defaultCwd ?? "",
          ...cliGroup.panes.map((p) => `${p.title ?? ""} ${p.cwd} ${p.worktreeBranch ?? ""}`),
          ...(cliSubItems ?? []).map((s) => `${s.label} ${s.tag ?? ""}`),
          summary,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(query)) continue;
      }

      const menuActions: SidebarMenuAction[] = [
        {
          id: "pin",
          label: pinned ? t("written.sidebar.unpin", "取消置顶") : t("written.sidebar.pin", "置顶"),
          icon: "pin",
          onSelect: () => onTogglePin(key, !pinned),
        },
        ...(onCliGroupRename
          ? [
              {
                id: "rename",
                label: t("written.cli.renameTitle", "重命名"),
                icon: "edit",
                onSelect: () => onCliGroupRename(cliGroup),
              },
            ]
          : []),
        {
          id: "archive",
          label: archived ? t("written.sidebar.unarchive", "取消归档") : t("written.sidebar.archive", "归档"),
          icon: archived ? "unarchive" : "archive",
          dividerBefore: true,
          onSelect: () => onToggleArchive(key, !archived),
        },
        ...(onCliGroupDelete
          ? [
              {
                id: "delete",
                label: t("written.action.delete", "删除"),
                icon: "trash",
                danger: true,
                onSelect: () => onCliGroupDelete(cliGroup),
              },
            ]
          : []),
      ];

      list.push({
        key,
        kind: "cli",
        selectionId: cliGroupSelection(cliGroup.id),
        state: rt.visualState,
        alertKind: rt.alertKind,
        alertBadge,
        pendingCount: rt.awaitingCount,
        title,
        summary,
        summaryTone,
        lastActivityAt: cliGroup.updatedAt,
        sortTs: parseTs(cliGroup.updatedAt),
        pinned,
        archived,
        quickAction: archived
          ? {
              icon: "unarchive",
              label: t("written.sidebar.unarchive", "取消归档"),
              onClick: () => onToggleArchive(key, false),
            }
          : undefined,
        menuActions,
        onSelect: () => onSelectCliGroup?.(cliGroup.id),
        ...(cliSubItems
          ? {
              subItems: cliSubItems,
              collapseRowId: cliGroup.id,
              toggleAriaLabel: t("written.sidebar.toggleCliPanes", "展开或收起 CLI 组窗格"),
              subListAriaLabel: t("written.sidebar.cliPanesListAria", "{name} 窗格列表", {
                name: title,
              }),
              defaultActiveSubId: cliGroup.activePaneId || orderedPanes[0]?.id,
            }
          : {}),
        dataCliId: cliGroup.id,
      });
    }

    return list;
  }, [
    secretaries,
    rotatingSecretaries,
    relayThreads,
    groups,
    cliGroups,
    cliSessions,
    identities,
    quotaMap,
    quotaAccounts,
    listPrefs,
    pinnedSet,
    archivedSet,
    secretaryNames,
    identityById,
    quotaMap,
    quotaAccounts,
    alertByWorkspace,
    activeGroupsBySecretary,
    hasQuery,
    query,
    locale,
    onSelectGroup,
    onSelectGroupMember,
    onSelectSecretary,
    onSelectRelay,
    onSelectCliGroup,
    onSelectCliPane,
    onOpenSecretaryConfig,
    onOpenGroupConfig,
    onTogglePin,
    onToggleArchive,
    onGroupLifecycle,
    onGroupAssignTask,
    onSecretaryQuickAction,
    onRelayStop,
    onRelayRename,
    onRelayDelete,
    onCliGroupRename,
    onCliGroupDelete,
  ]);

  const hasEntries = visible && allEntries.length > 0;

  useEffect(() => {
    if (visible) setNowMs(Date.now());
  }, [visible, groups, secretaries, relayThreads]);

  useEffect(() => {
    if (!hasEntries) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [hasEntries]);

  const entryByKey = useMemo(() => new Map(allEntries.map((e) => [e.key, e])), [allEntries]);

  useEffect(() => {
    if (menuState && !entryByKey.has(menuState.key)) {
      setMenuState(null);
    }
  }, [menuState, entryByKey]);

  const { pinnedItems, archivedItems, secretaryItems, relayItems, externalItems, groupItems, cliItems } = useMemo(() => {
    const pinned: SidebarEntry[] = [];
    const archived: SidebarEntry[] = [];
    const sec: SidebarEntry[] = [];
    const rel: RelaySidebarEntry[] = [];
    const ext: RelaySidebarEntry[] = [];
    const grp: SidebarEntry[] = [];
    const cli: SidebarEntry[] = [];
    for (const entry of allEntries) {
      if (entry.archived) archived.push(entry);
      else if (entry.pinned) pinned.push(entry);
      else if (entry.kind === "secretary") sec.push(entry);
      else if (entry.kind === "cli") cli.push(entry);
      else if (entry.kind === "relay") {
        const relayEntry: RelaySidebarEntry = {
          ...entry,
          workspaceId: entry.workspaceId ?? "",
          workspaceName: entry.workspaceName ?? "工作区",
        };
        if (entry.isExternal) ext.push(relayEntry);
        else rel.push(relayEntry);
      } else grp.push(entry);
    }
    pinned.sort(compareSidebarEntries);
    archived.sort(compareSidebarEntries);
    sec.sort(compareSidebarEntries);
    rel.sort(compareSidebarEntries);
    ext.sort(compareSidebarEntries);
    grp.sort(compareSidebarEntries);
    cli.sort(compareSidebarEntries);
    return {
      pinnedItems: pinned,
      archivedItems: archived,
      secretaryItems: sec,
      relayItems: rel,
      externalItems: ext,
      groupItems: grp,
      cliItems: cli,
    };
  }, [allEntries]);

  const manualRelayCount = useMemo(
    () => relayThreads.filter((thread) => !thread.externalSource).length,
    [relayThreads],
  );
  const externalThreadCount = useMemo(
    () => relayThreads.filter((thread) => Boolean(thread.externalSource)).length,
    [relayThreads],
  );

  const cliSectionGroups = useMemo(() => {
    if (hasQuery) {
      const visibleIds = new Set(cliItems.map((item) => item.dataCliId).filter(Boolean));
      return cliGroups.filter((g) => visibleIds.has(g.id));
    }
    return cliGroups.filter((g) => !archivedSet.has(cliGroupListKey(g.id)));
  }, [archivedSet, cliGroups, cliItems, hasQuery]);

  const cliSectionSummary = useMemo(
    () => summarizeCliSectionRuntime(cliSectionGroups, cliSessions),
    [cliSectionGroups, cliSessions],
  );

  const sortableOrder = useMemo(
    () => normalizeSidebarSectionOrder(listPrefs?.sectionOrder),
    [listPrefs?.sectionOrder],
  );

  const relayWorkspaceGroups = useMemo(
    () => groupRelayEntriesByWorkspace(relayItems),
    [relayItems],
  );

  const unarchivedCompletedCount = useMemo(
    () => buildArchiveCompletedPlan(groups, listPrefs).count,
    [groups, listPrefs],
  );

  const selectedSection = useMemo(
    () =>
      findSelectedSidebarSection(selectedId, {
        pinned: pinnedItems,
        secretary: secretaryItems,
        relay: relayItems,
        group: groupItems,
        cli: cliItems,
        external: externalItems,
        archived: archivedItems,
      }),
    [selectedId, pinnedItems, secretaryItems, relayItems, groupItems, cliItems, externalItems, archivedItems],
  );

  useEffect(() => {
    setManualSectionCollapse((prev) =>
      reconcileSectionCollapseOverride(prev, selectedId, selectedSection, revealSeq),
    );
  }, [selectedId, selectedSection, revealSeq]);

  const sectionOpen = useMemo<SidebarOpenSections>(
    () => ({
      pinned: isSidebarSectionExpanded({
        section: "pinned",
        openSections,
        hasQuery,
        hasSelectedEntry: selectedSection === "pinned",
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      }),
      secretary: isSidebarSectionExpanded({
        section: "secretary",
        openSections,
        hasQuery,
        hasSelectedEntry: selectedSection === "secretary",
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      }),
      relay: isSidebarSectionExpanded({
        section: "relay",
        openSections,
        hasQuery,
        hasSelectedEntry: selectedSection === "relay",
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      }),
      group: isSidebarSectionExpanded({
        section: "group",
        openSections,
        hasQuery,
        hasSelectedEntry: selectedSection === "group",
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      }),
      cli: isSidebarSectionExpanded({
        section: "cli",
        openSections,
        hasQuery,
        hasSelectedEntry: selectedSection === "cli",
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      }),
      external:
        externalItems.length === 0 && !hasQuery
          ? externalEmptyExpanded
          : isSidebarSectionExpanded({
              section: "external",
              openSections,
              hasQuery,
              hasSelectedEntry: selectedSection === "external",
              selectedId,
              revealSeq,
              manualCollapseOverride: manualSectionCollapse,
            }),
      archived: isSidebarSectionExpanded({
        section: "archived",
        openSections,
        hasQuery,
        hasSelectedEntry: selectedSection === "archived",
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      }),
    }),
    [openSections, hasQuery, selectedSection, selectedId, revealSeq, manualSectionCollapse, externalItems.length, externalEmptyExpanded],
  );

  const selectedRelayWorkspaceId = useMemo(() => {
    if (selectedSection !== "relay" || !selectedId) return null;
    const hit = relayWorkspaceGroups.find((g) => g.entries.some((e) => e.selectionId === selectedId));
    return hit ? hit.workspaceId : null;
  }, [selectedSection, selectedId, relayWorkspaceGroups]);

  const selectedRelayWorkspaceExpanded =
    selectedRelayWorkspaceId === null
      ? true
      : isRelayWorkspaceExpanded({
          workspaceId: selectedRelayWorkspaceId,
          collapsedIds: collapsedRelayWorkspaces,
          hasQuery,
          hasSelectedEntry: true,
          selectedId,
          revealSeq,
          manualCollapseOverride: manualRelayCollapse,
        });

  const selectedSectionExpanded =
    selectedSection !== null &&
    sectionOpen[selectedSection] &&
    (selectedSection !== "relay" || selectedRelayWorkspaceExpanded);

  const effectiveListVisible = listVisible ?? visible;
  const revealTargetKey =
    selectedId && selectedSection ? `${selectedId}::${selectedSection}::${revealSeq}` : null;
  const lastScrolledKeyRef = useRef<string | null>(null);
  const prevRenderedOpenRef = useRef<Partial<Record<SidebarSectionId, boolean>>>({});
  const prevRelayWsOpenRef = useRef<Record<string, boolean>>({});

  useEffect(() => {
    if (!revealTargetKey || !effectiveListVisible || !selectedSectionExpanded) return;
    if (lastScrolledKeyRef.current === revealTargetKey) return;
    lastScrolledKeyRef.current = revealTargetKey;

    const prevSectionOpen = selectedSection ? prevRenderedOpenRef.current[selectedSection] : undefined;
    const prevRelayWsOpen =
      selectedRelayWorkspaceId !== null ? prevRelayWsOpenRef.current[selectedRelayWorkspaceId] : undefined;
    const justExpanded =
      prevSectionOpen === false || (selectedSection === "relay" && prevRelayWsOpen === false);
    const reduced = prefersReducedMotion();

    const scrollSelectedRow = () => {
      const root = rootRef.current;
      if (!root) return;
      const row = root.querySelector<HTMLElement>('.wsl-row[data-selected="true"]');
      if (row && typeof row.scrollIntoView === "function") {
        row.scrollIntoView({
          block: "nearest",
          inline: "nearest",
          behavior: reduced ? "auto" : "smooth",
        });
      }
    };

    let rafId = 0;
    let timerId: number | null = null;
    const listeners: Array<{ el: HTMLElement; fn: (e: TransitionEvent) => void }> = [];

    const cleanupDeferred = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      for (const { el, fn } of listeners) {
        el.removeEventListener("transitionend", fn);
      }
      listeners.length = 0;
    };

    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      scrollSelectedRow();
      if (!justExpanded || reduced) return;

      const root = rootRef.current;
      const row = root?.querySelector<HTMLElement>('.wsl-row[data-selected="true"]') ?? null;
      const settle = () => {
        cleanupDeferred();
        scrollSelectedRow();
      };
      const bodies = [
        row?.closest<HTMLElement>(".wsl-section-body") ?? null,
        row?.closest<HTMLElement>(".wsl-ws-body") ?? null,
      ].filter((el): el is HTMLElement => el !== null);

      for (const body of bodies) {
        const onEnd = (e: TransitionEvent) => {
          if (e.target === body && e.propertyName === "grid-template-rows") {
            settle();
          }
        };
        body.addEventListener("transitionend", onEnd);
        listeners.push({ el: body, fn: onEnd });
      }
      timerId = window.setTimeout(settle, 240);
    });

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      cleanupDeferred();
    };
  }, [
    revealTargetKey,
    effectiveListVisible,
    selectedSection,
    selectedSectionExpanded,
    selectedRelayWorkspaceId,
  ]);

  useEffect(() => {
    const nextRenderedOpen: Partial<Record<SidebarSectionId, boolean>> = {};
    if (pinnedItems.length > 0) nextRenderedOpen.pinned = sectionOpen.pinned;
    if (!hasQuery || secretaryItems.length > 0) nextRenderedOpen.secretary = sectionOpen.secretary;
    if (!hasQuery || groupItems.length > 0) nextRenderedOpen.group = sectionOpen.group;
    if (!hasQuery || relayItems.length > 0) nextRenderedOpen.relay = sectionOpen.relay;
    if (!hasQuery || cliItems.length > 0) nextRenderedOpen.cli = sectionOpen.cli;
    if (!hasQuery || externalItems.length > 0) nextRenderedOpen.external = sectionOpen.external;
    if (archivedItems.length > 0) nextRenderedOpen.archived = sectionOpen.archived;
    prevRenderedOpenRef.current = nextRenderedOpen;

    const nextRelayWsOpen: Record<string, boolean> = {};
    for (const group of relayWorkspaceGroups) {
      const hasSel = selectedId !== null && group.entries.some((e) => e.selectionId === selectedId);
      nextRelayWsOpen[group.workspaceId] = isRelayWorkspaceExpanded({
        workspaceId: group.workspaceId,
        collapsedIds: collapsedRelayWorkspaces,
        hasQuery,
        hasSelectedEntry: hasSel,
        selectedId,
        revealSeq,
        manualCollapseOverride: manualRelayCollapse,
      });
    }
    prevRelayWsOpenRef.current = nextRelayWsOpen;
  }, [
    sectionOpen,
    pinnedItems.length,
    secretaryItems.length,
    relayItems.length,
    groupItems.length,
    cliItems.length,
    externalItems.length,
    archivedItems.length,
    relayWorkspaceGroups,
    collapsedRelayWorkspaces,
    manualRelayCollapse,
    hasQuery,
    selectedId,
    revealSeq,
  ]);

  const toggleSection = useCallback(
    (section: SidebarSectionId) => {
      if (hasQuery) return;
      if (section === "external" && externalItems.length === 0) {
        setExternalEmptyExpanded((prev) => !prev);
        return;
      }
      const result = toggleSidebarSectionCollapse({
        section,
        currentlyExpanded: sectionOpen[section],
        openSections,
        hasSelectedEntry: selectedSection === section,
        selectedId,
        revealSeq,
        manualCollapseOverride: manualSectionCollapse,
      });
      setOpenSections(result.openSections);
      setManualSectionCollapse(result.manualCollapseOverride);
    },
    [hasQuery, externalItems.length, sectionOpen, openSections, selectedSection, selectedId, revealSeq, manualSectionCollapse],
  );

  const handleToggleRelayWorkspace = useCallback(
    (workspaceId: string, currentlyExpanded: boolean, hasSelectedEntry: boolean) => {
      if (hasQuery) return;
      const result = toggleRelayWorkspaceCollapse({
        workspaceId,
        currentlyExpanded,
        collapsedIds: collapsedRelayWorkspaces,
        hasSelectedEntry,
        selectedId,
        revealSeq,
      });
      setCollapsedRelayWorkspaces(result.collapsedIds);
      setManualRelayCollapse(result.manualCollapseOverride);
      writeCollapsedRelayWorkspaces(result.collapsedIds);
    },
    [hasQuery, collapsedRelayWorkspaces, selectedId, revealSeq],
  );

  const handleToggleCliRow = useCallback((cliGroupId: string) => {
    setCollapsedCliRows((prev) => {
      const next = toggleCollapsedRowId(cliGroupId, prev);
      writeCollapsedRowIds(CLI_ROW_COLLAPSED_KEY, next);
      return next;
    });
  }, []);

  const handleToggleGroupRow = useCallback((workspaceId: string, defaultExpanded = true) => {
    const next = toggleRowExpandOverride({
      rowId: workspaceId,
      defaultExpanded,
      collapsedIds: collapsedGroupRowsRef.current,
      expandedIds: expandedGroupRowsRef.current,
    });
    collapsedGroupRowsRef.current = next.collapsedIds;
    expandedGroupRowsRef.current = next.expandedIds;
    setCollapsedGroupRows(next.collapsedIds);
    setExpandedGroupRows(next.expandedIds);
    writeCollapsedRowIds(GROUP_ROW_COLLAPSED_KEY, next.collapsedIds);
    writeCollapsedRowIds(GROUP_ROW_EXPANDED_KEY, next.expandedIds);
  }, []);

  const handleSelect = useStableCallback((key: string, subId?: string) => {
    const entry = entryByKey.get(key);
    const target = subId === undefined ? entry : entry?.subItems?.find((sub) => sub.id === subId);
    target?.onSelect();
  });

  const handleSelectHandoffSecretary = useStableCallback((key: string) => {
    entryByKey.get(key)?.idleStatusSubRow?.onSelectSecretary?.();
  });

  const handleQuickAction = useStableCallback((key: string) => entryByKey.get(key)?.quickAction?.onClick());

  const handleOpenMenu = useCallback((key: string, anchorEl: HTMLElement) => {
    setMenuState((prev) => (prev?.key === key ? null : { key, anchorEl }));
  }, []);

  const visibleTopEntries = useMemo<SidebarEntry[]>(() => {
    const out: SidebarEntry[] = [];
    if (pinnedItems.length > 0 && sectionOpen.pinned) {
      out.push(...pinnedItems);
    }
    for (const section of sortableOrder) {
      if (section === "secretary") {
        if (sectionOpen.secretary && (!hasQuery || secretaryItems.length > 0)) out.push(...secretaryItems);
      } else if (section === "group") {
        if (sectionOpen.group && (!hasQuery || groupItems.length > 0)) out.push(...groupItems);
      } else if (section === "relay") {
        if (sectionOpen.relay && (!hasQuery || relayItems.length > 0)) {
          for (const wsGroup of relayWorkspaceGroups) {
            const hasSel = selectedId !== null && wsGroup.entries.some((e) => e.selectionId === selectedId);
            const wsExpanded = isRelayWorkspaceExpanded({
              workspaceId: wsGroup.workspaceId,
              collapsedIds: collapsedRelayWorkspaces,
              hasQuery,
              hasSelectedEntry: hasSel,
              selectedId,
              revealSeq,
              manualCollapseOverride: manualRelayCollapse,
            });
            if (wsExpanded) out.push(...wsGroup.entries);
          }
        }
      } else if (section === "cli") {
        if (sectionOpen.cli && (!hasQuery || cliItems.length > 0)) out.push(...cliItems);
      } else if (section === "external") {
        if (sectionOpen.external && (!hasQuery || externalItems.length > 0)) out.push(...externalItems);
      }
    }
    if (archivedItems.length > 0 && sectionOpen.archived) {
      out.push(...archivedItems);
    }
    return out;
  }, [
    pinnedItems,
    sortableOrder,
    sectionOpen,
    hasQuery,
    secretaryItems,
    groupItems,
    relayItems,
    relayWorkspaceGroups,
    collapsedRelayWorkspaces,
    manualRelayCollapse,
    selectedId,
    revealSeq,
    cliItems,
    externalItems,
    archivedItems,
  ]);

  const visibleTopEntriesRef = useRef(visibleTopEntries);
  visibleTopEntriesRef.current = visibleTopEntries;
  const effectiveListVisibleRef = useRef(effectiveListVisible);
  effectiveListVisibleRef.current = effectiveListVisible;

  const quickSwitchIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    const max = Math.min(9, visibleTopEntries.length);
    for (let i = 0; i < max; i += 1) {
      map.set(visibleTopEntries[i]!.key, i + 1);
    }
    return map;
  }, [visibleTopEntries]);

  const clearQuickSwitchBadges = useCallback(() => {
    if (quickSwitchBadgeTimerRef.current !== null) {
      window.clearTimeout(quickSwitchBadgeTimerRef.current);
      quickSwitchBadgeTimerRef.current = null;
    }
    if (showQuickSwitchBadgesRef.current) {
      showQuickSwitchBadgesRef.current = false;
      setShowQuickSwitchBadges(false);
    }
  }, []);

  const localQuickSwitchSeqRef = useRef(0);
  const triggerQuickSwitchTarget = useCallback(
    (target: SidebarEntry, seq?: number) => {
      if (onQuickSwitchSelectTarget) {
        onQuickSwitchSelectTarget({
          selectionId: target.selectionId,
          kind: target.kind,
          seq: seq ?? ++localQuickSwitchSeqRef.current,
          onSelect: () => handleSelect(target.key),
        });
      } else {
        handleSelect(target.key);
      }
    },
    [handleSelect, onQuickSwitchSelectTarget],
  );

  useEffect(() => {
    if (!quickSwitchRequest || !loaded) return;
    if (quickSwitchRequest.seq <= handledQuickSwitchSeqRef.current) return;
    handledQuickSwitchSeqRef.current = quickSwitchRequest.seq;
    onQuickSwitchHandled?.(quickSwitchRequest.seq);
    clearQuickSwitchBadges();
    const target = visibleTopEntries[quickSwitchRequest.index - 1];
    if (target) triggerQuickSwitchTarget(target, quickSwitchRequest.seq);
  }, [quickSwitchRequest, loaded, visibleTopEntries, triggerQuickSwitchTarget, onQuickSwitchHandled, clearQuickSwitchBadges]);

  useEffect(() => {
    if (!visible || !quickSwitchModifier) {
      clearQuickSwitchBadges();
      return;
    }
    const isBlocked = () => hasBlockingModalOpen() || dialogStack.size() > 0;
    const onKeyDown = (event: KeyboardEvent) => {
      const idx = matchQuickSwitchKeydown(event, quickSwitchModifier);
      if (idx !== null) {
        if (isBlocked()) return;
        event.preventDefault();
        clearQuickSwitchBadges();
        const target = visibleTopEntriesRef.current[idx - 1];
        if (target) triggerQuickSwitchTarget(target);
        return;
      }
      if (isPureQuickSwitchModifierDown(event, quickSwitchModifier)) {
        if (isBlocked() || !effectiveListVisibleRef.current) {
          clearQuickSwitchBadges();
          return;
        }
        if (!event.repeat && quickSwitchBadgeTimerRef.current === null && !showQuickSwitchBadgesRef.current) {
          quickSwitchBadgeTimerRef.current = window.setTimeout(() => {
            quickSwitchBadgeTimerRef.current = null;
            if (!effectiveListVisibleRef.current || isBlocked()) return;
            showQuickSwitchBadgesRef.current = true;
            setShowQuickSwitchBadges(true);
          }, QUICK_SWITCH_BADGE_DELAY_MS);
        }
        return;
      }
      clearQuickSwitchBadges();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (isQuickSwitchModifierReleased(event, quickSwitchModifier)) {
        clearQuickSwitchBadges();
      }
    };
    const onBlur = () => clearQuickSwitchBadges();
    const onVisibility = () => {
      if (document.hidden) clearQuickSwitchBadges();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      clearQuickSwitchBadges();
    };
  }, [visible, quickSwitchModifier, triggerQuickSwitchTarget, clearQuickSwitchBadges]);

  const activeMenuEntry = menuState ? (entryByKey.get(menuState.key) ?? null) : null;

  const renderRow = (entry: SidebarEntry, showKindGlyph = false, nested = false) => {
    const childCount = (entry.subItems?.length ?? 0) + (entry.idleStatusSubRow ? 1 : 0);
    const hasSubItems = Boolean(childCount > 0 && entry.collapseRowId);
    const expanded = hasSubItems
      ? isRowChildrenExpanded({
          rowId: entry.collapseRowId!,
          collapsedIds: entry.kind === "cli" ? collapsedCliRows : collapsedGroupRows,
          expandedIds: entry.kind === "cli" ? undefined : expandedGroupRows,
          defaultExpanded: entry.defaultExpanded ?? true,
          hasQuery,
          childCount,
        })
      : false;
    const onToggleExpand = hasSubItems
      ? entry.kind === "cli"
        ? handleToggleCliRow
        : handleToggleGroupRow
      : undefined;
    const panelId = hasSubItems ? `${wsPanelIdPrefix}-row-${entry.key}` : undefined;
    const isSelectedRow = selectedId === entry.selectionId;
    const activeSubId =
      entry.kind === "cli" && isSelectedRow && entry.collapseRowId
        ? activeCliPanesByGroup?.[entry.collapseRowId] || entry.defaultActiveSubId
        : undefined;
    const quickSwitchIdx = showQuickSwitchBadges ? quickSwitchIndexByKey.get(entry.key) : undefined;
    const quickSwitchBadge =
      quickSwitchIdx !== undefined
        ? (formatQuickSwitchBadge(quickSwitchModifier, isMac, quickSwitchIdx) ?? undefined)
        : undefined;
    return (
      <SessionRow
        key={entry.key}
        entry={entry}
        identities={identities}
        selected={isSelectedRow}
        busy={busyKeys.has(entry.key)}
        unread={Boolean(unreadKeys?.has(entry.key))}
        menuOpen={menuState?.key === entry.key}
        showKindGlyph={showKindGlyph}
        nested={nested}
        expanded={expanded}
        activeSubId={activeSubId}
        panelId={panelId}
        quickSwitchBadge={quickSwitchBadge}
        onToggleExpand={onToggleExpand}
        timeText={
          entry.state === "working" && entry.activeSince
            ? formatRunDuration(entry.activeSince, nowMs)
            : formatCompactRelativeTime(entry.lastActivityAt, nowMs)
        }
        onSelect={handleSelect}
        onSelectHandoffSecretary={handleSelectHandoffSecretary}
        onQuickAction={handleQuickAction}
        onOpenMenu={handleOpenMenu}
      />
    );
  };

  if (hasQuery && allEntries.length === 0) {
    return (
      <div className="wsl-root">
        <EmptyState
          inline
          title={t("written.sidebar.noMatchTitle", "没有匹配的会话")}
          text={t("written.sidebar.noMatchText", "换个关键词试试，或清空搜索条件。")}
        />
      </div>
    );
  }

  const parseSortableSectionId = (raw: string | null | undefined): SidebarSortableSectionId | null => {
    const clean = raw?.trim();
    return clean && isSortableSidebarSectionId(clean) ? clean : null;
  };

  const readDraggedSection = (e: DragEvent<HTMLElement>): SidebarSortableSectionId | null => {
    if (draggingSectionRef.current) return draggingSectionRef.current;
    try {
      const dt = e.dataTransfer;
      if (!dt) return null;
      return (
        parseSortableSectionId(dt.getData("application/x-hikoo-section")) ??
        parseSortableSectionId(dt.getData("text/plain"))
      );
    } catch {
      return null;
    }
  };

  const hasSectionDragPayload = (e: DragEvent<HTMLElement>): boolean => {
    if (draggingSectionRef.current) return true;
    const types = e.dataTransfer?.types;
    if (!types) return false;
    const list = Array.from(types);
    return list.includes("application/x-hikoo-section") || list.includes("text/plain");
  };

  const buildSortableProps = (section: SidebarSortableSectionId, idx: number) => {
    if (hasQuery || !onReorderSections) return undefined;
    const handleDragOverOrEnter = (e: DragEvent<HTMLElement>) => {
      const source = readDraggedSection(e);
      if (source === section) return;
      if (!source && !hasSectionDragPayload(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (dropTargetSection !== section) setDropTargetSection(section);
    };
    return {
      canMoveUp: idx > 0,
      canMoveDown: idx < sortableOrder.length - 1,
      dragging: draggingSection === section,
      dropTarget: dropTargetSection === section && draggingSection !== section,
      onMoveUp: () => {
        const next = moveSidebarSection(sortableOrder, section, -1);
        if (next.some((id, i) => id !== sortableOrder[i])) onReorderSections(next);
      },
      onMoveDown: () => {
        const next = moveSidebarSection(sortableOrder, section, 1);
        if (next.some((id, i) => id !== sortableOrder[i])) onReorderSections(next);
      },
      onDragStart: (e: DragEvent<HTMLElement>) => {
        draggingSectionRef.current = section;
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("application/x-hikoo-section", section);
          e.dataTransfer.setData("text/plain", section);
        }
        window.requestAnimationFrame(() => {
          if (draggingSectionRef.current === section) setDraggingSection(section);
        });
      },
      onDragEnter: handleDragOverOrEnter,
      onDragOver: handleDragOverOrEnter,
      onDragLeave: () => {
        if (dropTargetSection === section) setDropTargetSection(null);
      },
      onDrop: (e: DragEvent<HTMLElement>) => {
        e.preventDefault();
        const source = readDraggedSection(e);
        draggingSectionRef.current = null;
        setDraggingSection(null);
        setDropTargetSection(null);
        if (!source || source === section) return;
        const next = reorderSidebarSections(sortableOrder, source, section);
        if (next.some((id, i) => id !== sortableOrder[i])) onReorderSections(next);
      },
      onDragEnd: () => {
        draggingSectionRef.current = null;
        setDraggingSection(null);
        setDropTargetSection(null);
      },
    };
  };

  // M5 + B13: Never let one group's error/awaiting state hide running count of sibling groups.
  const cliHeaderPill = (() => {
    const { runningPanes, awaitingPanes, errorExitPanes } = cliSectionSummary;
    if (errorExitPanes > 0 && runningPanes > 0) {
      return {
        text: t("written.sidebar.cliRunningErrorPill", "{running} 运行 · {err} 异常", {
          running: runningPanes,
          err: errorExitPanes,
        }),
        tone: "error" as const,
      };
    }
    if (errorExitPanes > 0) {
      return { text: t("written.sidebar.cliErrorBadge", "异常退出"), tone: "error" as const };
    }
    if (awaitingPanes > 0 && runningPanes > 0) {
      return {
        text: t("written.sidebar.cliRunningAttentionPill", "{running} 运行 · {wait} 待输入", {
          running: runningPanes,
          wait: awaitingPanes,
        }),
        tone: "warn" as const,
      };
    }
    if (awaitingPanes > 0) {
      return { text: t("written.sidebar.cliAttentionBadge", "待输入"), tone: "warn" as const };
    }
    if (runningPanes > 0) {
      return {
        text: t("written.sidebar.cliRunningPill", "{count} 运行", {
          count: runningPanes,
        }),
        tone: "working" as const,
      };
    }
    return undefined;
  })();

  const externalHeaderPill = (() => {
    let waitingCount = 0;
    let workingCount = 0;
    for (const item of externalItems) {
      if (item.state === "attention") waitingCount += 1;
      else if (item.state === "working") workingCount += 1;
    }
    if (waitingCount > 0) {
      return {
        text: t("written.sidebar.externalApprovalPill", "{count} 待审批", { count: waitingCount }),
        tone: "warn" as const,
      };
    }
    if (workingCount > 0) {
      return {
        text: t("written.sidebar.externalRunningPill", "{count} 运行", { count: workingCount }),
        tone: "working" as const,
      };
    }
    return undefined;
  })();

  const renderSortableSection = (section: SidebarSortableSectionId, idx: number) => {
    const sortable = buildSortableProps(section, idx);
    if (section === "secretary") {
      if (hasQuery && secretaryItems.length === 0) return null;
      return (
        <CollapsibleSection
          key="secretary"
          sectionId="secretary"
          open={sectionOpen.secretary}
          hasSelected={selectedSection === "secretary"}
          onToggle={() => toggleSection("secretary")}
          title={t("written.sidebar.sectionSecretary", "秘书")}
          count={secretaryItems.length}
          sectionIcon="secretary"
          ariaLabel={t("written.sidebar.sectionSecretaryAria", "秘书列表")}
          sortable={sortable}
          action={
            <>
              <Button
                size="small"
                variant="quiet"
                className="wsl-section-secondary-btn wsl-section-manage-btn"
                data-wsl-action="manage-secretaries"
                title={t("written.sidebar.manageSecretariesTip", "管理秘书配置与渠道")}
                aria-label={t("written.sidebar.manageSecretariesTip", "管理秘书配置与渠道")}
                onClick={onManageSecretaries}
              >
                <Icon name="settings" />
                <span className="wsl-section-manage-label">{t("written.sidebar.manage", "管理")}</span>
              </Button>
              <Button
                size="small"
                variant="quiet"
                className="wsl-section-add-btn"
                data-wsl-action="new-secretary"
                title={t("written.sec.new", "新建秘书")}
                aria-label={t("written.sec.new", "新建秘书")}
                onClick={onCreateSecretary}
              >
                <Icon name="plus" />
                <span>{t("written.sidebar.newShort", "新建")}</span>
              </Button>
            </>
          }
        >
          {secretaries.length === 0 ? (
            <button
              type="button"
              className="wsl-cta-row"
              data-wsl-cta="new-secretary"
              onClick={onCreateSecretary}
            >
              <Icon name="plus" />
              <span className="wsl-cta-copy">{t("written.sidebar.ctaNewSecretary", "新建首位秘书")}</span>
            </button>
          ) : secretaryItems.length === 0 ? (
            <p className="wsl-empty-hint">
              {t("written.sidebar.allSecretariesMoved", "全部秘书已在置顶或已归档中")}
            </p>
          ) : (
            secretaryItems.map((entry) => renderRow(entry))
          )}
        </CollapsibleSection>
      );
    }

    if (section === "group") {
      if (hasQuery && groupItems.length === 0) return null;
      return (
        <CollapsibleSection
          key="group"
          sectionId="group"
          open={sectionOpen.group}
          hasSelected={selectedSection === "group"}
          onToggle={() => toggleSection("group")}
          title={t("written.sidebar.sectionGroups", "项目组")}
          count={groupItems.length}
          sectionIcon="users"
          ariaLabel={t("written.sidebar.sectionGroupsAria", "项目组列表")}
          sortable={sortable}
          action={
            <>
              {unarchivedCompletedCount > 0 && onArchiveCompleted && (
                <Button
                  size="small"
                  variant="quiet"
                  className="wsl-section-secondary-btn wsl-archive-completed-btn"
                  data-wsl-action="archive-completed"
                  busy={archivingCompleted}
                  title={t(
                    "written.groups.archiveCompletedTip",
                    "将 {count} 个已完成项目组收纳到侧栏「已归档」，不删除配置、对话或工作区文件",
                    { count: unarchivedCompletedCount },
                  )}
                  aria-label={t("written.groups.archiveCompletedBtn", "归档已完成 ({count})", {
                    count: unarchivedCompletedCount,
                  })}
                  onClick={onArchiveCompleted}
                >
                  <Icon name="archive" />
                  <span className="wsl-archive-completed-full">
                    {t("written.groups.archiveCompletedBtn", "归档已完成 ({count})", {
                      count: unarchivedCompletedCount,
                    })}
                  </span>
                  <span className="wsl-archive-completed-compact" aria-hidden="true">
                    {unarchivedCompletedCount}
                  </span>
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                className="wsl-section-add-btn"
                data-wsl-action="new-group"
                title={t("written.groups.new", "新建项目组")}
                aria-label={t("written.groups.new", "新建项目组")}
                onClick={onCreateGroup}
              >
                <Icon name="plus" />
                <span>{t("written.sidebar.newShort", "新建")}</span>
              </Button>
            </>
          }
        >
          {groups.length === 0 ? (
            <button
              type="button"
              className="wsl-cta-row"
              data-wsl-cta="new-group"
              onClick={onCreateGroup}
            >
              <Icon name="plus" />
              <span className="wsl-cta-copy">{t("written.groups.new", "新建项目组")}</span>
            </button>
          ) : groupItems.length === 0 ? (
            <p className="wsl-empty-hint">
              {t("written.sidebar.allGroupsMoved", "全部项目组已在置顶或已归档中")}
            </p>
          ) : (
            groupItems.map((entry) => renderRow(entry))
          )}
        </CollapsibleSection>
      );
    }

    if (section === "relay") {
      if (hasQuery && relayItems.length === 0) return null;
      return (
        <CollapsibleSection
          key="relay"
          sectionId="relay"
          open={sectionOpen.relay}
          hasSelected={selectedSection === "relay"}
          onToggle={() => toggleSection("relay")}
          title={t("written.sidebar.sectionRelay", "多身份工作台")}
          count={relayItems.length}
          sectionIcon="branch"
          ariaLabel={t("written.sidebar.sectionRelayAria", "多身份接力线程列表")}
          sortable={sortable}
          action={
            <Button
              size="small"
              variant="quiet"
              className="wsl-section-add-btn"
              data-wsl-action="new-relay"
              title={t("written.relay.create.title", "新建多身份接力线程")}
              aria-label={t("written.relay.create.title", "新建多身份接力线程")}
              onClick={() => onCreateRelay()}
            >
              <Icon name="plus" />
              <span>{t("written.sidebar.newShort", "新建")}</span>
            </Button>
          }
        >
          {manualRelayCount === 0 ? (
            <button
              type="button"
              className="wsl-cta-row"
              data-wsl-cta="new-relay"
              onClick={() => onCreateRelay()}
            >
              <Icon name="plus" />
              <span className="wsl-cta-copy">{t("written.relay.create.title", "新建多身份接力线程")}</span>
            </button>
          ) : relayItems.length === 0 ? (
            <p className="wsl-empty-hint">
              {t("written.sidebar.allRelaysMoved", "全部接力线程已在置顶或已归档中")}
            </p>
          ) : (
            relayWorkspaceGroups.map((group, groupIndex) => {
              const hasSelectedEntry =
                selectedId !== null && group.entries.some((entry) => entry.selectionId === selectedId);
              const isExpanded = isRelayWorkspaceExpanded({
                workspaceId: group.workspaceId,
                collapsedIds: collapsedRelayWorkspaces,
                hasQuery,
                hasSelectedEntry,
                selectedId,
                revealSeq,
                manualCollapseOverride: manualRelayCollapse,
              });
              const collapsedStatusLabel = !isExpanded
                ? describeCollapsedWorkspaceStatus(group)
                : "";
              const panelId = `${wsPanelIdPrefix}-ws-${groupIndex}`;

              return (
                <div
                  key={group.workspaceId || "__default__"}
                  className="wsl-ws-group"
                  role="listitem"
                  data-open={isExpanded ? "true" : "false"}
                  data-ws-id={group.workspaceId}
                  data-status={group.statusState ?? undefined}
                  data-alert-kind={group.alertKind}
                  data-has-selected={hasSelectedEntry ? "true" : undefined}
                >
                  <div className="wsl-ws-head">
                    <button
                      type="button"
                      className="wsl-ws-toggle"
                      aria-expanded={isExpanded}
                      aria-controls={panelId}
                      onClick={() =>
                        handleToggleRelayWorkspace(group.workspaceId, isExpanded, hasSelectedEntry)
                      }
                    >
                      <WorkspaceTreeChevron />
                      <WorkspaceFolderIcon />
                      <span className="wsl-ws-name" title={group.workspaceName}>
                        {group.workspaceName}
                      </span>
                      {!isExpanded && group.statusState && (
                        <span
                          className="wsl-dot wsl-ws-dot"
                          data-state={group.statusState}
                          data-alert-kind={group.alertKind}
                          title={collapsedStatusLabel}
                          aria-label={collapsedStatusLabel}
                        >
                          <span className="wsl-dot-core" aria-hidden="true" />
                        </span>
                      )}
                      <span
                        className="wsl-ws-count"
                        aria-label={t("written.sidebar.workspaceRelayCount", "{count} 个接力线程", {
                          count: group.entries.length,
                        })}
                      >
                        {group.entries.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="wsl-icon-btn wsl-ws-add-btn"
                      title={t("written.sidebar.newRelayInWorkspace", "在「{name}」新建接力线程", {
                        name: group.workspaceName,
                      })}
                      aria-label={t("written.sidebar.newRelayInWorkspace", "在「{name}」新建接力线程", {
                        name: group.workspaceName,
                      })}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCreateRelay(group.workspaceId || undefined);
                      }}
                    >
                      <Icon name="plus" />
                    </button>
                  </div>
                  <div id={panelId} className="wsl-ws-body" inert={!isExpanded}>
                    <div className="wsl-ws-inner">
                      <div
                        className="wsl-ws-children"
                        role="list"
                        aria-label={`${group.workspaceName} ${t("written.sidebar.sectionRelay", "多身份工作台")}`}
                      >
                        {group.entries.map((entry) => renderRow(entry, false, true))}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </CollapsibleSection>
      );
    }

    if (section === "cli") {
      if (hasQuery && cliItems.length === 0) return null;
      return (
        <CollapsibleSection
          key="cli"
          sectionId="cli"
          open={sectionOpen.cli}
          hasSelected={selectedSection === "cli"}
          onToggle={() => toggleSection("cli")}
          title={t("written.sidebar.sectionCli", "CLI 组")}
          count={cliItems.length}
          sectionIcon="terminal"
          statusPill={cliHeaderPill}
          ariaLabel={t("written.sidebar.sectionCliAria", "CLI 组列表")}
          sortable={sortable}
          action={
            onCreateCliGroup && (
              <Button
                size="small"
                variant="quiet"
                className="wsl-section-add-btn"
                data-wsl-action="new-cli"
                title={t("written.sidebar.ctaNewCli", "新建 CLI 组")}
                aria-label={t("written.sidebar.ctaNewCli", "新建 CLI 组")}
                onClick={onCreateCliGroup}
              >
                <Icon name="plus" />
                <span>{t("written.sidebar.newShort", "新建")}</span>
              </Button>
            )
          }
        >
          {cliGroups.length === 0 ? (
            onCreateCliGroup ? (
              <button
                type="button"
                className="wsl-cta-row"
                data-wsl-cta="new-cli"
                onClick={onCreateCliGroup}
              >
                <Icon name="plus" />
                <span className="wsl-cta-copy">{t("written.sidebar.ctaNewCli", "新建 CLI 组")}</span>
              </button>
            ) : null
          ) : cliItems.length === 0 ? (
            <p className="wsl-empty-hint">
              {t("written.sidebar.allCliMoved", "全部 CLI 组已在置顶或已归档中")}
            </p>
          ) : (
            cliItems.map((entry) => renderRow(entry))
          )}
        </CollapsibleSection>
      );
    }

    // section === "external"
    if (hasQuery && externalItems.length === 0) return null;
    return (
      <CollapsibleSection
        key="external"
        sectionId="external"
        open={sectionOpen.external}
        hasSelected={selectedSection === "external"}
        empty={externalItems.length === 0}
        onToggle={() => toggleSection("external")}
        title={t("written.sidebar.sectionExternal", "外部派发")}
        count={externalItems.length}
        sectionIcon="external"
        statusPill={externalHeaderPill}
        extraClass="wsl-section--external"
        ariaLabel={t("written.sidebar.sectionExternalAria", "外部派发任务列表")}
        sortable={sortable}
      >
        {externalThreadCount === 0 ? (
          <p className="wsl-external-empty">
            {t("written.sidebar.externalEmpty", "暂无外部客户端派发任务")}
          </p>
        ) : externalItems.length === 0 ? (
          <p className="wsl-external-empty">
            {t("written.sidebar.allExternalMoved", "全部外部派发任务已在置顶或已归档中")}
          </p>
        ) : (
          externalItems.map((entry) => renderRow(entry))
        )}
      </CollapsibleSection>
    );
  };

  return (
    <div className="wsl-root" ref={rootRef}>
      {pinnedItems.length > 0 && (
        <CollapsibleSection
          sectionId="pinned"
          open={sectionOpen.pinned}
          hasSelected={selectedSection === "pinned"}
          onToggle={() => toggleSection("pinned")}
          title={t("written.sidebar.sectionPinned", "置顶")}
          count={pinnedItems.length}
          extraClass="wsl-section--pinned"
          pinGlyph
          ariaLabel={t("written.sidebar.sectionPinnedAria", "置顶会话")}
        >
          {pinnedItems.map((entry) => renderRow(entry, true))}
        </CollapsibleSection>
      )}

      {sortableOrder.map((section, idx) => renderSortableSection(section, idx))}

      {archivedItems.length > 0 && (
        <CollapsibleSection
          sectionId="archived"
          open={sectionOpen.archived}
          hasSelected={selectedSection === "archived"}
          onToggle={() => toggleSection("archived")}
          title={t("written.sidebar.sectionArchived", "已归档")}
          count={archivedItems.length}
          extraClass="wsl-section--archived"
          ariaLabel={t("written.sidebar.sectionArchivedAria", "已归档会话")}
        >
          {archivedItems.map((entry) => renderRow(entry, true))}
        </CollapsibleSection>
      )}

      <SidebarFloatingMenu
        open={Boolean(menuState && activeMenuEntry)}
        anchorEl={menuState?.anchorEl ?? null}
        ariaLabel={
          activeMenuEntry
            ? t("written.sidebar.moreActionsFor", "更多操作：{title}", { title: activeMenuEntry.title })
            : t("written.sidebar.moreActions", "更多操作")
        }
        actions={activeMenuEntry?.menuActions ?? []}
        onClose={() => setMenuState(null)}
      />
    </div>
  );
}
