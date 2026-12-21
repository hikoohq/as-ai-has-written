import { memo, useMemo, useRef, useState } from "react";
import { ActionMenu, Button, EmptyState, PaperTooltip, type ActionMenuItem } from "@hikoo-core/ai-weaver-ui/react";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { t } from "./i18n.js";
import { fallbackOriginDisplayLabel, getFallbackActionGuard } from "./member-fallback.js";
import { MemberTelemetryChip } from "./MemberTelemetryChip.js";
import {
  groupLifecycle,
  Icon,
  isErrorSessionState,
  memberAvatarTone,
  memberDisplayName,
  resolveMemberIdentity,
  statusLabel,
  statusTone,
  type Group,
  type GroupMember,
} from "./types.js";
import {
  isMemberRunningSession,
  isMemberWorkingOrTui,
  memberLiveBadge,
  useOrgChartData,
  type LiveMemberStatus,
} from "./org-chart-types.js";
import { OrgChartModal } from "./OrgChartModal.js";

export interface OrgChartTreeSidebarProps {
  workspaceId: string;
  group: Group;
  statuses: ReadonlyMap<string, LiveMemberStatus>;
  statusesLoaded?: boolean;
  memberAvatars?: ReadonlyMap<string, string>;
  onStartMember: (memberId: string) => Promise<void>;
  onStopMember: (memberId: string, opts?: { reason?: "clear_error" }) => Promise<void>;
  onRestoreFallback?: (memberId: string) => Promise<void>;
  onOpenMemberContext: (memberId: string) => void;
  onOpenGroupConfig?: (workspaceId: string) => void;
}

interface TreeRowProps {
  member: GroupMember;
  avatarSrc?: string;
  isLead: boolean;
  lifecycle: "active" | "paused" | "completed";
  live?: LiveMemberStatus;
  statusesLoaded: boolean;
  tierTag?: string;
  standby?: boolean;
  busy: boolean;
  restoreBusy?: boolean;
  onStart: () => void;
  onStop: () => void;
  onClearError: () => void;
  onRestoreFallback?: () => void;
  onOpenContext: () => void;
}

const OrgTreeSidebarRow = memo(function OrgTreeSidebarRow({
  member,
  avatarSrc,
  isLead,
  lifecycle,
  live,
  statusesLoaded,
  tierTag,
  standby = false,
  busy,
  restoreBusy = false,
  onStart,
  onStop,
  onClearError,
  onRestoreFallback,
  onOpenContext,
}: TreeRowProps) {
  const { identities } = useWrittenIdentityContext();
  const name = memberDisplayName(member, identities);
  const statusPending = !standby && !statusesLoaded && !live;
  const badge = memberLiveBadge(live);
  const state = live?.status.state ?? "stopped";
  const running = !statusPending && isMemberRunningSession(live);
  const isError = !statusPending && !badge.inTui && isErrorSessionState(state);
  const isWorking = !statusPending && isMemberWorkingOrTui(live);
  const effectiveTone = statusPending ? "idle" : badge.inTui ? "working" : statusTone(state);
  const stateText = statusPending
    ? t("written.members.stateLoading", "同步中…")
    : badge.inTui
      ? t("written.members.stateWorking", "工作中")
      : statusLabel(state);
  const errorReason = isError ? live?.status.reason?.trim() || "" : "";
  const fallback = live?.fallback;
  const fallbackOrigin = fallbackOriginDisplayLabel(fallback);
  const hasFallbackOrigin = Boolean(fallback?.origin || member.fallbackOrigin);
  const restoreGuard = getFallbackActionGuard({
    groupLifecycle: lifecycle,
    action: "restore",
    memberBusy: isWorking,
  });

  const restoreTip =
    restoreGuard.reason === "group_inactive"
      ? t("written.fallback.card.groupArchivedRestoreTip", "项目组已归档，无法切回原身份")
      : restoreGuard.reason === "member_busy"
        ? t("written.fallback.card.restoreBusyTip", "该成员正在执行回合，空闲后可切回原身份")
        : fallbackOrigin
          ? t("written.fallback.card.restoreNamedTip", "原身份「{origin}」已恢复，点击切回", { origin: fallbackOrigin })
          : t("written.fallback.card.restoreBtn", "切回原身份");

  const menuItems: ActionMenuItem[] = [
    {
      id: "context",
      label: t("written.members.menuContext", "查看上下文与私聊"),
      icon: <Icon name="context" />,
      onSelect: onOpenContext,
    },
    ...(fallback?.active && fallback.originRecovered && onRestoreFallback
      ? [
          {
            id: "restore-fallback",
            label: t("written.fallback.card.restoreBtn", "切回原身份"),
            icon: <Icon name="refresh" />,
            disabled: busy || restoreBusy || restoreGuard.disabled,
            onSelect: () => {
              if (!restoreGuard.disabled) onRestoreFallback();
            },
          },
        ]
      : []),
    ...(statusPending
      ? []
      : running
        ? [
            {
              id: "stop",
              label: t("written.members.menuStop", "停止会话（省额度）"),
              icon: <Icon name="stop" />,
              disabled: busy,
              separatorBefore: true,
              onSelect: onStop,
            },
          ]
        : isError
          ? [
              {
                id: "retry-start",
                label: t("written.action.retryStart", "重试启动"),
                icon: <Icon name="play" />,
                disabled: busy,
                separatorBefore: true,
                onSelect: onStart,
              },
              {
                id: "clear-error",
                label: t("written.members.menuClearError", "清除异常"),
                icon: <Icon name="close" />,
                disabled: busy,
                onSelect: onClearError,
              },
            ]
          : [
              {
                id: "manual-start",
                label: t("written.members.menuManualStart", "手动启动"),
                icon: <Icon name="play" />,
                disabled: busy,
                separatorBefore: true,
                onSelect: onStart,
              },
            ]),
  ];

  return (
    <div
      className={`woc-tree-row${standby ? " is-standby" : ""}${isWorking ? " is-working" : ""}${isError ? " is-error" : ""}`}
      data-org-tree-row={member.id}
      data-standby={standby ? "true" : undefined}
    >
      <button
        type="button"
        className="woc-tree-row-main"
        onClick={onOpenContext}
        aria-label={t("written.members.openContextTip", "打开「{name}」实时上下文与单独对话", { name })}
      >
        <div className={`woc-tree-row-avatar${hasFallbackOrigin ? " has-fallback-origin" : ""}`}>
          <FallbackAvatarBadge
            source={member}
            fallbackStatus={fallback}
            identities={identities}
            name={name}
            src={avatarSrc}
            size="s"
            tone={memberAvatarTone(member.id, isLead)}
          />
        </div>
        <div className="woc-tree-row-body">
          <div className="woc-tree-row-top">
            <span className="woc-tree-row-name">{name}</span>
            {tierTag && <span className="woc-tier-chip">{tierTag}</span>}
            {!standby && fallback?.active && !(fallback.originRecovered && onRestoreFallback) && (
              <span
                className="written-mcompact-fallback-pill"
                title={
                  fallbackOrigin
                    ? t("written.fallback.badge.activeTip", "当前由备选身份顶班，原身份为「{origin}」", { origin: fallbackOrigin })
                    : t("written.fallback.badge.activeTipPlain", "当前处于备选身份顶班状态")
                }
              >
                {t("written.fallback.badge.active", "顶班中")}
              </span>
            )}
            {!standby && badge.inTui && (
              <span className="woc-tui-chip" data-org-tui-badge="">
                {t("written.members.tuiBadge", "TUI 接管中")}
              </span>
            )}
            {standby && <span className="woc-standby-chip">{t("written.members.disabledBadge", "已停用")}</span>}
          </div>
          {!standby && (
            <div className="woc-tree-row-sub">
              <span className="sld-dot" data-tone={effectiveTone} aria-hidden="true" />
              <span className="written-mcompact-state" data-tone={effectiveTone}>{stateText}</span>
              {errorReason && (
                <span className="written-mcompact-error-reason" title={errorReason}>
                  · {errorReason}
                </span>
              )}
            </div>
          )}
          <MemberTelemetryChip
            metrics={live?.metrics}
            activeIdentity={resolveMemberIdentity(member, identities)}
            variant="compact"
          />
        </div>
      </button>
      {!standby && (
        <div className="woc-tree-row-actions">
          {fallback?.active && fallback.originRecovered && onRestoreFallback && (
            <Button
              size="small"
              variant="quiet"
              busy={restoreBusy}
              disabled={busy || restoreBusy || restoreGuard.disabled}
              className="written-mcompact-restore-btn"
              title={restoreTip}
              onClick={(event) => {
                event.stopPropagation();
                if (!restoreGuard.disabled) onRestoreFallback();
              }}
            >
              {t("written.fallback.card.restoreShort", "回切")}
            </Button>
          )}
          <ActionMenu
            ariaLabel={t("written.members.moreActions", "更多成员操作：{name}", { name })}
            title={t("written.members.moreActionsShort", "更多操作")}
            className="written-mcompact-menu-trigger"
            disabled={busy}
            items={menuItems}
          />
        </div>
      )}
    </div>
  );
});

export function OrgChartTreeSidebar({
  workspaceId,
  group,
  statuses,
  statusesLoaded = true,
  memberAvatars,
  onStartMember,
  onStopMember,
  onRestoreFallback,
  onOpenMemberContext,
  onOpenGroupConfig,
}: OrgChartTreeSidebarProps) {
  const { result, loading, error, reload } = useOrgChartData(workspaceId, true);
  const [filterMode, setFilterMode] = useState<"all" | "working">("all");
  const [collapsedSquads, setCollapsedSquads] = useState<ReadonlySet<string>>(() => new Set());
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [restoringMemberId, setRestoringMemberId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const lifecycle = groupLifecycle(group);

  const memberById = useMemo(
    () => new Map(group.members.map((m) => [m.id, m])),
    [group.members],
  );
  const chart = result?.chart ?? null;

  const counts = useMemo(() => {
    let totalActive = 0;
    let working = 0;
    let idle = 0;
    let errorCount = 0;
    for (const m of group.members) {
      if (m.disabled === true) continue;
      totalActive += 1;
      const live = statuses.get(m.id);
      const st = live?.status.state;
      const inTui = Boolean(live?.tui);
      if (inTui || st === "running" || st === "starting") working += 1;
      else if (st === "idle") idle += 1;
      else if (isErrorSessionState(st)) errorCount += 1;
    }
    const standby = Math.max(0, totalActive - working - idle - errorCount);
    return { totalActive, working, idle, standby, error: errorCount };
  }, [group.members, statuses]);

  const runMemberAction = async (memberId: string, fn: (id: string) => Promise<void>) => {
    if (busyMemberId) return;
    setBusyMemberId(memberId);
    try {
      await fn(memberId);
    } finally {
      setBusyMemberId(null);
    }
  };

  const handleRestore = async (memberId: string) => {
    if (!onRestoreFallback || restoringMemberId || lifecycle === "completed") return;
    setRestoringMemberId(memberId);
    try {
      await onRestoreFallback(memberId);
    } finally {
      setRestoringMemberId(null);
    }
  };

  const toggleSquad = (squadId: string) => {
    setCollapsedSquads((prev) => {
      const next = new Set(prev);
      if (next.has(squadId)) next.delete(squadId);
      else next.add(squadId);
      return next;
    });
  };

  const matchesFilter = (memberId: string, standby = false): boolean => {
    if (filterMode === "all") return true;
    if (standby) return false;
    return isMemberWorkingOrTui(statuses.get(memberId));
  };

  const renderRow = (memberId: string, opts?: { tierTag?: string; standby?: boolean }) => {
    const member = memberById.get(memberId);
    if (!member) return null;
    return (
      <OrgTreeSidebarRow
        key={memberId}
        member={member}
        avatarSrc={memberAvatars?.get(memberId)}
        isLead={member.id === group.leadMemberId}
        lifecycle={lifecycle}
        live={statuses.get(memberId)}
        statusesLoaded={statusesLoaded}
        tierTag={opts?.tierTag}
        standby={opts?.standby}
        busy={busyMemberId === memberId}
        restoreBusy={restoringMemberId === memberId}
        onStart={() => void runMemberAction(memberId, onStartMember)}
        onStop={() => void runMemberAction(memberId, onStopMember)}
        onClearError={() => void runMemberAction(memberId, (id) => onStopMember(id, { reason: "clear_error" }))}
        onRestoreFallback={onRestoreFallback ? () => void handleRestore(memberId) : undefined}
        onOpenContext={() => onOpenMemberContext(memberId)}
      />
    );
  };

  const visibleLead = chart?.top.leadId && matchesFilter(chart.top.leadId) ? chart.top.leadId : null;
  const visibleStaff = (chart?.top.staffIds ?? []).filter((id) => matchesFilter(id));
  const visibleSquads = (chart?.squads ?? []).map((sq) => {
    const activeIds = sq.memberIds.filter((id) => matchesFilter(id));
    const standbyIds = (sq.standbyIds ?? []).filter((id) => matchesFilter(id, true));
    const workingCount = sq.memberIds.filter((id) => isMemberWorkingOrTui(statuses.get(id))).length;
    return { sq, activeIds, standbyIds, workingCount };
  }).filter((item) => item.activeIds.length > 0 || item.standbyIds.length > 0);

  const hasVisibleRows = Boolean(visibleLead) || visibleStaff.length > 0 || visibleSquads.length > 0;

  return (
    <div className="woc-sidebar" data-org-tree-sidebar="">
      <div className="woc-sidebar-toolbar">
        <div className="woc-filter-pills" role="group" aria-label={t("written.org.filterAria", "成员活跃筛选")}>
          <button
            type="button"
            className={`woc-filter-pill${filterMode === "all" ? " is-active" : ""}`}
            data-org-filter="all"
            aria-pressed={filterMode === "all"}
            onClick={() => setFilterMode("all")}
          >
            {t("written.org.filterAll", "全部")} <span>{counts.totalActive}</span>
          </button>
          <button
            type="button"
            className={`woc-filter-pill${filterMode === "working" ? " is-active" : ""}`}
            data-org-filter="working"
            aria-pressed={filterMode === "working"}
            onClick={() => setFilterMode("working")}
          >
            {t("written.org.filterWorking", "工作中")} <span>{statusesLoaded ? counts.working : "…"}</span>
          </button>
        </div>
        <PaperTooltip label={t("written.org.expandTip", "展开全屏组织架构图")}>
          <button
            ref={expandBtnRef}
            type="button"
            className="woc-expand-btn"
            data-org-expand-modal=""
            disabled={!chart}
            onClick={() => setModalOpen(true)}
            aria-label={t("written.org.expandAria", "全屏架构图")}
          >
            <Icon name="maximize" />
            <span>{t("written.org.expandShort", "全屏")}</span>
          </button>
        </PaperTooltip>
      </div>

      <div className="woc-list-summary woc-sidebar-summary">
        {!statusesLoaded
          ? t("written.members.statusLoading", "正在同步成员状态…")
          : counts.error > 0
            ? t("written.members.summaryCountsWithError", "工作中 {working} · 空闲 {idle} · 待命 {standby} · 异常 {error}", {
                working: counts.working,
                idle: counts.idle,
                standby: counts.standby,
                error: counts.error,
              })
            : t("written.members.summaryCounts4", "工作中 {working} · 空闲 {idle} · 待命 {standby}", {
                working: counts.working,
                idle: counts.idle,
                standby: counts.standby,
              })}
      </div>

      {(result?.warning || result?.stale) && (
        <div className="woc-sidebar-hint">
          <span>{result.warning ?? t("written.org.staleHint", "成员变动，建议在配置页微调架构")}</span>
          {onOpenGroupConfig && (
            <button
              type="button"
              className="woc-link-btn"
              onClick={() => onOpenGroupConfig(workspaceId)}
            >
              {t("written.org.configShort", "配置")}
            </button>
          )}
        </div>
      )}

      <div className="woc-sidebar-scroll">
        {loading && !chart ? (
          <div className="woc-sidebar-state">{t("written.org.loading", "正在读取组织架构…")}</div>
        ) : error && !chart ? (
          <div className="woc-sidebar-state is-error">
            <span>{error}</span>
            <Button size="small" variant="quiet" onClick={() => void reload()}>
              {t("written.action.retry", "重试")}
            </Button>
          </div>
        ) : !hasVisibleRows ? (
          <EmptyState
            inline
            title={
              filterMode === "working"
                ? t("written.org.emptyWorkingTitle", "暂无工作中成员")
                : t("written.org.emptyAllTitle", "暂无架构成员")
            }
            text={
              filterMode === "working"
                ? t("written.org.emptyWorkingText", "运行中或 TUI 接管的成员会在此显示。")
                : t("written.org.emptyAllText", "在项目组配置中添加成员即可查看。")
            }
          />
        ) : (
          <div className="woc-tree-root">
            {(visibleLead || visibleStaff.length > 0) && (
              <section className="woc-tree-top" aria-label={t("written.org.sectionTopAria", "顶层统筹与旁挂")}>
                {visibleLead && renderRow(visibleLead, { tierTag: t("written.org.tierLead", "统筹") })}
                {visibleStaff.length > 0 && (
                  <div className="woc-tree-branch woc-tree-branch--staff">
                    {visibleStaff.map((id) => renderRow(id, { tierTag: t("written.org.tierStaff", "旁挂") }))}
                  </div>
                )}
              </section>
            )}

            {visibleSquads.map(({ sq, activeIds, standbyIds, workingCount }) => {
              const collapsed = collapsedSquads.has(sq.id);
              const singleFlat = (chart?.squads.length ?? 0) <= 1;
              return (
                <section key={sq.id} className="woc-tree-group" data-org-tree-squad={sq.id}>
                  {!singleFlat && (
                    <button
                      type="button"
                      className="woc-tree-group-head"
                      aria-expanded={!collapsed}
                      onClick={() => toggleSquad(sq.id)}
                    >
                      <Icon name={collapsed ? "chevron-right" : "chevron-down"} className="woc-tree-chev" />
                      <span className="woc-tree-group-name">{sq.name}</span>
                      {workingCount > 0 && (
                        <span className="woc-tree-working-badge">
                          {t("written.org.squadWorking", "{count} 工作中", { count: workingCount })}
                        </span>
                      )}
                      <span className="woc-tree-group-count">{activeIds.length}</span>
                    </button>
                  )}
                  {(!collapsed || singleFlat) && (
                    <div className="woc-tree-branch">
                      {activeIds.map((id) => renderRow(id))}
                      {standbyIds.length > 0 && (
                        <div className="woc-tree-standby-block">
                          <div className="woc-tree-standby-label">{t("written.org.disabledGroup", "停用 / 交棒")}</div>
                          {standbyIds.map((id) => renderRow(id, { standby: true }))}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {modalOpen && chart && (
        <OrgChartModal
          open={modalOpen}
          workspaceId={workspaceId}
          group={group}
          chart={chart}
          stale={Boolean(result?.stale)}
          warning={result?.warning}
          statuses={statuses}
          memberAvatars={memberAvatars}
          returnFocusTo={expandBtnRef.current}
          onClose={() => setModalOpen(false)}
          onStartMember={onStartMember}
          onStopMember={onStopMember}
          onOpenMemberContext={onOpenMemberContext}
          onOpenGroupConfig={onOpenGroupConfig}
        />
      )}
    </div>
  );
}
