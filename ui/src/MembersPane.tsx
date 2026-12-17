import { memo, useState } from "react";
import { Button, PaperSegmented, PaperTooltip, StatusBadge } from "@hikoo-core/ai-weaver-ui/react";
import { AvatarBadge, hasMemberQuotaScope, useWrittenIdentityContext } from "./v21-widgets.js";
import { resolveFullQuotaSnapshotForProjected } from "./identity-options.js";
import { t } from "./i18n.js";
import { formatUsageCompactTokens } from "./GroupUsageDrawer.js";
import { fallbackOriginDisplayLabel, getFallbackActionGuard } from "./member-fallback.js";
import { MemberTelemetryChip } from "./MemberTelemetryChip.js";
import { OrgChartTreeSidebar } from "./OrgChartTreeSidebar.js";
import { ORG_CHART_VIEW_STORAGE_KEY } from "./org-chart-types.js";
import { QuotaAlertPill } from "./QuotaAlertPill.js";
import {
  groupLifecycle,
  Icon,
  memberAvatarTone,
  memberDisplayName,
  statusLabel,
  statusTone,
  type Group,
  type GroupMember,
  type MemberStatusItem,
} from "./types.js";

type MembersViewMode = "list" | "org";

function readInitialViewMode(): MembersViewMode {
  try {
    return window.localStorage.getItem(ORG_CHART_VIEW_STORAGE_KEY) === "org" ? "org" : "list";
  } catch {
    return "list";
  }
}

export interface MembersPaneProps {
  workspaceId: string;
  group: Group;
  statuses: ReadonlyMap<string, MemberStatusItem>;
  memberAvatars?: ReadonlyMap<string, string>;
  onStartMember: (memberId: string) => Promise<void>;
  onStopMember: (memberId: string) => Promise<void>;
  onRefreshQuota?: (memberId?: string) => Promise<void>;
  onRestoreFallback?: (memberId: string) => Promise<void>;
  onOpenMemberContext: (memberId: string) => void;
  onOpenGroupConfig: (workspaceId: string) => void;
  onOpenWorkspace: (workspaceId: string) => void;
  groupUsageSummary?: { totalTokens: number | null; requests: number } | null;
  onOpenGroupUsage?: () => void;
}

interface MemberCompactRowProps {
  member: GroupMember;
  avatarSrc?: string;
  isLead: boolean;
  groupActive: boolean;
  live?: MemberStatusItem;
  busy: boolean;
  restoreBusy?: boolean;
  onToggleRun: () => void;
  onRestoreFallback?: () => void;
  onOpenContext: () => void;
}

const MemberCompactRow = memo(function MemberCompactRow({
  member,
  avatarSrc,
  isLead,
  groupActive,
  live,
  busy,
  restoreBusy = false,
  onToggleRun,
  onRestoreFallback,
  onOpenContext,
}: MemberCompactRowProps) {
  const { identities, quotaMap } = useWrittenIdentityContext();
  const fullQuotaSnapshot = resolveFullQuotaSnapshotForProjected(live?.quota, quotaMap);
  const displayName = memberDisplayName(member, identities);
  const state = live?.status.state ?? "stopped";
  const inTui = Boolean(live?.tui);
  const isOnline = inTui || state === "idle" || state === "running" || state === "starting" || state === "unknown";
  const isWorking = inTui || state === "running" || state === "starting";
  const fallback = live?.fallback;
  const fallbackOrigin = fallbackOriginDisplayLabel(fallback);
  const restoreGuard = getFallbackActionGuard({ groupActive, memberBusy: isWorking });

  const stateText = inTui
    ? t("written.members.stateTui", "TUI 接管")
    : isWorking
      ? t("written.members.stateWorking", "工作中")
      : state === "idle"
        ? t("written.members.stateIdle", "空闲")
        : statusLabel(state);
  const toggleTip = isOnline ? `停止 ${displayName}（省额度）` : `启动 ${displayName}`;
  const contextTip = `查看「${displayName}」上下文并单独交流`;

  return (
    <div className={`written-mcompact-row${isWorking ? " is-working" : ""}`}>
      <button
        type="button"
        className="written-mcompact-main"
        title={`打开「${displayName}」实时上下文与单独对话`}
        onClick={onOpenContext}
      >
        <AvatarBadge src={avatarSrc} name={displayName} size="s" tone={memberAvatarTone(member.id, isLead)} />
        <span className="written-mcompact-text">
          <span className="written-mcompact-top">
            <span className="written-mcompact-name" title={displayName}>{displayName}</span>
            {isLead && <span className="written-mcompact-lead">{t("written.members.leadBadge", "负责")}</span>}
            {fallback?.active && (
              <span
                className={`written-mcompact-fallback-pill${fallback.originRecovered ? " is-recovered" : ""}`}
                title={
                  fallbackOrigin
                    ? t("written.fallback.badge.activeTip", "当前由原身份「{origin}」降级顶班中", { origin: fallbackOrigin })
                    : t("written.fallback.badge.activeTipPlain", "当前处于备选身份顶班状态")
                }
              >
                {t("written.fallback.badge.active", "顶班中")}
              </span>
            )}
            {inTui && (
              <span className="written-tui-pill" title="当前由原生 TUI 人工接管，退出后自动恢复后台托管">
                <span className="written-tui-dot" aria-hidden="true" />
                {t("written.members.tuiBadge", "TUI 接管中")}
              </span>
            )}
            {live?.quota && (live.quota.state === "low" || live.quota.state === "exhausted") && (
              <QuotaAlertPill quota={live.quota} fullSnapshot={fullQuotaSnapshot} compact className="written-mcompact-quota-inline" />
            )}
          </span>
          <span className="written-mcompact-sub">
            <span className="sld-dot" data-tone={statusTone(state)} aria-hidden="true" />
            <span className="written-mcompact-state">{stateText}</span>
            {member.role && <span className="written-mcompact-role">· {member.role}</span>}
          </span>
          <MemberTelemetryChip metrics={live?.metrics} quota={live?.quota} fullSnapshot={fullQuotaSnapshot} variant="compact" />
        </span>
      </button>

      <div className="written-mcompact-right">
        {fallback?.active && fallback.originRecovered && onRestoreFallback && (
          <Button
            size="small"
            variant="quiet"
            busy={restoreBusy}
            disabled={busy || restoreBusy || restoreGuard.disabled}
            className="written-mcompact-restore-btn"
            title={
              restoreGuard.reason === "group_inactive"
                ? t("written.fallback.card.groupInactiveRestoreTip", "项目组未处于进行中，请先恢复项目组后再切回原身份")
                : restoreGuard.reason === "member_busy"
                  ? t("written.fallback.card.restoreBusyTip", "该成员正在执行回合，空闲后可切回原身份")
                  : fallbackOrigin
                    ? t("written.fallback.card.restoreNamedTip", "原身份「{origin}」已恢复，点击切回", { origin: fallbackOrigin })
                    : t("written.fallback.card.restoreBtn", "切回原身份")
            }
            onClick={(e) => {
              e.stopPropagation();
              if (!restoreGuard.disabled) onRestoreFallback();
            }}
          >
            {t("written.fallback.card.restoreShort", "回切")}
          </Button>
        )}
        <PaperTooltip label={toggleTip}>
          <Button
            size="small"
            variant="quiet"
            iconOnly
            busy={busy}
            className={`written-mcompact-icon-btn${isOnline ? " is-stop" : " is-start"}`}
            aria-label={toggleTip}
            onClick={onToggleRun}
          >
            <Icon name={isOnline ? "stop" : "play"} />
          </Button>
        </PaperTooltip>
        <PaperTooltip label={contextTip}>
          <Button
            size="small"
            variant="quiet"
            iconOnly
            className="written-mcompact-icon-btn"
            aria-label={contextTip}
            onClick={onOpenContext}
          >
            <Icon name="context" />
          </Button>
        </PaperTooltip>
      </div>
    </div>
  );
});

export function MembersPane({
  workspaceId,
  group,
  statuses,
  memberAvatars,
  onStartMember,
  onStopMember,
  onRefreshQuota,
  onRestoreFallback,
  onOpenMemberContext,
  onOpenGroupConfig,
  onOpenWorkspace,
  groupUsageSummary,
  onOpenGroupUsage,
}: MembersPaneProps) {
  const { identities, quotaMap } = useWrittenIdentityContext();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refreshingWorkspaceId, setRefreshingWorkspaceId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [showDisabled, setShowDisabled] = useState(false);
  const [viewMode, setViewMode] = useState<MembersViewMode>(readInitialViewMode);
  const refreshingQuota = refreshingWorkspaceId === workspaceId;

  const switchViewMode = (next: MembersViewMode) => {
    setViewMode(next);
    try {
      window.localStorage.setItem(ORG_CHART_VIEW_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota / privacy errors.
    }
  };

  const enabledMembers = group.members.filter((m) => m.disabled !== true);
  const disabledMembers = group.members.filter((m) => m.disabled === true);
  const groupActive = groupLifecycle(group) === "active";
  const hasQuotaMember = enabledMembers.some((m) => hasMemberQuotaScope(statuses.get(m.id)));
  let workingCount = 0;
  let onlineCount = 0;
  for (const m of enabledMembers) {
    const live = statuses.get(m.id);
    const st = live?.status.state;
    const inTui = Boolean(live?.tui);
    if (inTui || st === "running" || st === "starting") workingCount++;
    if (inTui || st === "idle" || st === "running" || st === "starting") onlineCount++;
  }

  const toggleRun = (member: GroupMember) => {
    if (busyId) return;
    const live = statuses.get(member.id);
    const state = live?.status.state ?? "stopped";
    const isOnline = Boolean(live?.tui) || state === "idle" || state === "running" || state === "starting" || state === "unknown";
    setBusyId(member.id);
    const run = isOnline ? onStopMember(member.id) : onStartMember(member.id);
    void run.finally(() => setBusyId((cur) => (cur === member.id ? null : cur)));
  };

  const handleRestore = (memberId: string) => {
    if (!onRestoreFallback || restoringId || !groupActive) return;
    setRestoringId(memberId);
    void onRestoreFallback(memberId).finally(() =>
      setRestoringId((cur) => (cur === memberId ? null : cur)),
    );
  };

  return (
    <>
      <div className="written-members-head written-mcompact-head written-mcompact-head--dual">
        <PaperSegmented<MembersViewMode>
          size="small"
          overflow="wrap"
          ariaLabel={t("written.members.viewAria", "成员视图切换")}
          value={viewMode}
          onChange={switchViewMode}
          options={[
            { value: "list", label: t("written.members.viewList", "列表") },
            { value: "org", label: t("written.members.viewOrg", "架构") },
          ]}
        />
        <div className="written-mcompact-links">
          {onRefreshQuota && hasQuotaMember && viewMode === "list" && (
            <button
              type="button"
              className="written-mcompact-link"
              disabled={refreshingQuota}
              title={t("written.members.refreshQuotaTip", "刷新组内成员额度")}
              onClick={() => {
                if (refreshingQuota) return;
                const targetWs = workspaceId;
                setRefreshingWorkspaceId(targetWs);
                void onRefreshQuota().finally(() =>
                  setRefreshingWorkspaceId((cur) => (cur === targetWs ? null : cur)),
                );
              }}
            >
              <span>{refreshingQuota ? t("written.members.refreshingQuota", "刷新中…") : t("written.members.refreshQuota", "刷额度")}</span>
            </button>
          )}
          <button
            type="button"
            className="written-mcompact-link"
            title={t("written.members.openConfigTip", "前往「项目组」配置成员、工具与规矩")}
            onClick={() => onOpenGroupConfig(workspaceId)}
          >
            <span>{t("written.members.openConfig", "配置 ↗")}</span>
          </button>
          <button
            type="button"
            className="written-mcompact-link"
            title={t("written.members.openWorkspaceTip", "前往「友AI之馆」查看仓库与工作区")}
            onClick={() => onOpenWorkspace(workspaceId)}
          >
            <span>{t("written.members.openWorkspace", "工作区 ↗")}</span>
          </button>
        </div>
      </div>

      {viewMode === "org" ? (
        <OrgChartTreeSidebar
          workspaceId={workspaceId}
          group={group}
          statuses={statuses}
          memberAvatars={memberAvatars}
          onStartMember={onStartMember}
          onStopMember={onStopMember}
          onOpenMemberContext={onOpenMemberContext}
          onOpenGroupConfig={onOpenGroupConfig}
        />
      ) : (
      <div className="written-members-body written-mcompact-body paper-scroll-body">
        <div className="woc-list-summary">
          {t("written.members.summaryCounts", "在岗 {enabled} · 工作中 {working} · 在线 {online}", {
            enabled: enabledMembers.length,
            working: workingCount,
            online: onlineCount,
          })}
        </div>
        {onOpenGroupUsage && (
          <button
            type="button"
            className="written-usage-strip"
            title={t("written.usage.stripTitle", "查看本组近 90 天 Token 汇总与成员/身份明细")}
            onClick={onOpenGroupUsage}
          >
            <span className="written-usage-strip-left">
              <Icon name="context" />
              <span className="written-usage-strip-label">
                {t("written.usage.stripLabel", "本组 Token")}
              </span>
            </span>
            <span
              className={`written-usage-strip-right sp-mono${
                !groupUsageSummary || ((groupUsageSummary.totalTokens ?? 0) <= 0 && groupUsageSummary.requests <= 0)
                  ? " is-empty"
                  : ""
              }`}
            >
              {groupUsageSummary && ((groupUsageSummary.totalTokens ?? 0) > 0 || groupUsageSummary.requests > 0)
                ? formatUsageCompactTokens(groupUsageSummary.totalTokens)
                : t("written.usage.stripEmpty", "暂无消耗")}
              <Icon name="chevron-right" />
            </span>
          </button>
        )}
        {enabledMembers.map((member) => (
          <MemberCompactRow
            key={member.id}
            member={member}
            avatarSrc={memberAvatars?.get(member.id)}
            isLead={member.id === group.leadMemberId}
            groupActive={groupActive}
            live={statuses.get(member.id)}
            busy={busyId === member.id}
            restoreBusy={restoringId === member.id}
            onToggleRun={() => toggleRun(member)}
            onRestoreFallback={onRestoreFallback ? () => handleRestore(member.id) : undefined}
            onOpenContext={() => onOpenMemberContext(member.id)}
          />
        ))}

        {disabledMembers.length > 0 && (
          <div className="written-mcompact-disabled-wrap">
            <button
              type="button"
              className="written-mcompact-disabled-toggle"
              onClick={() => setShowDisabled((v) => !v)}
            >
              <Icon name={showDisabled ? "chevron-down" : "chevron-right"} />
              <span>已停用 ({disabledMembers.length})</span>
            </button>
            {showDisabled &&
              disabledMembers.map((member) => {
                const displayName = memberDisplayName(member, identities);
                return (
                  <button
                    key={member.id}
                    type="button"
                    className="written-mcompact-row is-disabled"
                    onClick={() => onOpenMemberContext(member.id)}
                  >
                    <AvatarBadge src={memberAvatars?.get(member.id)} name={displayName} size="s" tone="ink" />
                    <span className="written-mcompact-text">
                      <span className="written-mcompact-name">{displayName}</span>
                      {member.role && <span className="written-mcompact-role">{member.role}</span>}
                      <MemberTelemetryChip metrics={statuses.get(member.id)?.metrics} quota={statuses.get(member.id)?.quota} fullSnapshot={resolveFullQuotaSnapshotForProjected(statuses.get(member.id)?.quota, quotaMap)} variant="compact" />
                    </span>
                    <StatusBadge tone="idle" plain>
                      停用
                    </StatusBadge>
                  </button>
                );
              })}
          </div>
        )}
      </div>
      )}
    </>
  );
}
