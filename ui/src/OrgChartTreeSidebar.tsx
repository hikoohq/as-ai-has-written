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
  type Group,
  type GroupMember,
} from "./types.js";
import {
  isMemberRunningSession,
  isMemberWorkingOrTui,
  memberLiveBadge,
  useOrgChartData,
  type LiveMemberStatus,
  type OrgChartRole,
} from "./org-chart-types.js";
import { OrgChartModal } from "./OrgChartModal.js";

export interface OrgChartTreeSidebarProps {
  workspaceId: string;
  group: Group;
  statuses: ReadonlyMap<string, LiveMemberStatus>;
  memberAvatars?: ReadonlyMap<string, string>;
  onStartMember: (memberId: string) => Promise<void>;
  onStopMember: (memberId: string) => Promise<void>;
  onRestoreFallback?: (memberId: string) => Promise<void>;
  onOpenMemberContext: (memberId: string) => void;
  onOpenGroupConfig?: (workspaceId: string) => void;
}

interface TreeRowProps {
  member: GroupMember;
  avatarSrc?: string;
  isLead: boolean;
  lifecycle: "active" | "paused" | "completed";
  role?: OrgChartRole;
  duty?: string;
  live?: LiveMemberStatus;
  tierTag?: string;
  standby?: boolean;
  busy: boolean;
  restoreBusy?: boolean;
  onStart: () => void;
  onStop: () => void;
  onRestoreFallback?: () => void;
  onOpenContext: () => void;
}

const OrgTreeSidebarRow = memo(function OrgTreeSidebarRow({
  member,
  avatarSrc,
  isLead,
  lifecycle,
  role,
  duty,
  live,
  tierTag,
  standby = false,
  busy,
  restoreBusy = false,
  onStart,
  onStop,
  onRestoreFallback,
  onOpenContext,
}: TreeRowProps) {
  const { identities } = useWrittenIdentityContext();
  const name = memberDisplayName(member, identities);
  const badge = memberLiveBadge(live);
  const state = live?.status.state ?? "stopped";
  const running = isMemberRunningSession(live);
  const isError = !badge.inTui && isErrorSessionState(state);
  const isWorking = isMemberWorkingOrTui(live);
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
    ...(running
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
              onSelect: onStop,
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
      className={`woc-tree-row${standby ? " is-standby" : ""}${badge.tone === "working" ? " is-working" : ""}${badge.tone === "error" ? " is-error" : ""}`}
      data-org-tree-row={member.id}
      data-standby={standby ? "true" : undefined}
    >
      <button
        type="button"
        className="woc-tree-row-main"
        onClick={onOpenContext}
        aria-label={`查看 ${name} 实时上下文`}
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
          {!standby && (
            <span
              className={`woc-live-dot is-${badge.tone}`}
              title={badge.label}
              aria-hidden="true"
            />
          )}
        </div>
        <div className="woc-tree-row-body">
          <div className="woc-tree-row-top">
            <span className="woc-tree-row-name">{name}</span>
            {tierTag && <span className="woc-tier-chip">{tierTag}</span>}
            {badge.inTui && (
              <span className="woc-tui-chip" data-org-tui-badge="">
                {t("written.members.tuiBadge", "TUI 接管中")}
              </span>
            )}
            {standby && <span className="woc-standby-chip">{t("written.members.disabledBadge", "已停用")}</span>}
          </div>
          <div className="woc-tree-row-sub">
            {role && (
              <span className="woc-role-tag" data-role-tone={role.tone}>
                {role.label}
              </span>
            )}
            {duty && <span className="woc-tree-row-duty">{duty}</span>}
          </div>
          <MemberTelemetryChip metrics={live?.metrics} variant="compact" />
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
  const roleById = useMemo(
    () => new Map((chart?.roles ?? []).map((r) => [r.id, r])),
    [chart?.roles],
  );

  const counts = useMemo(() => {
    let totalActive = 0;
    let working = 0;
    for (const m of group.members) {
      if (m.disabled === true) continue;
      totalActive += 1;
      if (isMemberWorkingOrTui(statuses.get(m.id))) working += 1;
    }
    return { totalActive, working };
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
    const node = chart?.nodes[memberId];
    const role = node?.roleId ? roleById.get(node.roleId) : undefined;
    return (
      <OrgTreeSidebarRow
        key={memberId}
        member={member}
        avatarSrc={memberAvatars?.get(memberId)}
        isLead={member.id === group.leadMemberId}
        lifecycle={lifecycle}
        role={role}
        duty={node?.duty}
        live={statuses.get(memberId)}
        tierTag={opts?.tierTag}
        standby={opts?.standby}
        busy={busyMemberId === memberId}
        restoreBusy={restoringMemberId === memberId}
        onStart={() => void runMemberAction(memberId, onStartMember)}
        onStop={() => void runMemberAction(memberId, onStopMember)}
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
        <div className="woc-filter-pills" role="group" aria-label="成员活跃筛选">
          <button
            type="button"
            className={`woc-filter-pill${filterMode === "all" ? " is-active" : ""}`}
            data-org-filter="all"
            aria-pressed={filterMode === "all"}
            onClick={() => setFilterMode("all")}
          >
            全部 <span>{counts.totalActive}</span>
          </button>
          <button
            type="button"
            className={`woc-filter-pill${filterMode === "working" ? " is-active" : ""}`}
            data-org-filter="working"
            aria-pressed={filterMode === "working"}
            onClick={() => setFilterMode("working")}
          >
            工作中 <span>{counts.working}</span>
          </button>
        </div>
        <PaperTooltip label="展开全屏组织架构图">
          <button
            ref={expandBtnRef}
            type="button"
            className="woc-expand-btn"
            data-org-expand-modal=""
            disabled={!chart}
            onClick={() => setModalOpen(true)}
            aria-label="全屏架构图"
          >
            <Icon name="maximize" />
            <span>全屏</span>
          </button>
        </PaperTooltip>
      </div>

      {(result?.warning || result?.stale) && (
        <div className="woc-sidebar-hint">
          <span>{result.warning ?? "成员变动，建议在配置页微调架构"}</span>
          {onOpenGroupConfig && (
            <button
              type="button"
              className="woc-link-btn"
              onClick={() => onOpenGroupConfig(workspaceId)}
            >
              配置
            </button>
          )}
        </div>
      )}

      <div className="woc-sidebar-scroll">
        {loading && !chart ? (
          <div className="woc-sidebar-state">正在读取组织架构…</div>
        ) : error && !chart ? (
          <div className="woc-sidebar-state is-error">
            <span>{error}</span>
            <Button size="small" variant="quiet" onClick={() => void reload()}>
              重试
            </Button>
          </div>
        ) : !hasVisibleRows ? (
          <EmptyState
            inline
            title={filterMode === "working" ? "暂无工作中成员" : "暂无架构成员"}
            text={filterMode === "working" ? "运行中或 TUI 接管的成员会在此显示。" : "在项目组配置中添加成员即可查看。"}
          />
        ) : (
          <div className="woc-tree-root">
            {(visibleLead || visibleStaff.length > 0) && (
              <section className="woc-tree-top" aria-label="顶层统筹与旁挂">
                {visibleLead && renderRow(visibleLead, { tierTag: "统筹" })}
                {visibleStaff.length > 0 && (
                  <div className="woc-tree-branch woc-tree-branch--staff">
                    {visibleStaff.map((id) => renderRow(id, { tierTag: "旁挂" }))}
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
                        <span className="woc-tree-working-badge">{workingCount} 工作中</span>
                      )}
                      <span className="woc-tree-group-count">{activeIds.length}</span>
                    </button>
                  )}
                  {(!collapsed || singleFlat) && (
                    <div className="woc-tree-branch">
                      {activeIds.map((id) => renderRow(id))}
                      {standbyIds.length > 0 && (
                        <div className="woc-tree-standby-block">
                          <div className="woc-tree-standby-label">停用 / 交棒</div>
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
