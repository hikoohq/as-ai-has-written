import { memo, useEffect, useRef, useState } from "react";
import {
  ActionMenu,
  Button,
  PaperSegmented,
  StatusBadge,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  type ActionMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import { hasMemberQuotaScope, useWrittenIdentityContext } from "./v21-widgets.js";
import { buildQuotaAuthLoginNavPayload } from "./identity-jump.js";
import { resolveFullQuotaSnapshotForProjected } from "./identity-options.js";
import { t } from "./i18n.js";
import { fallbackOriginDisplayLabel, getFallbackActionGuard } from "./member-fallback.js";
import { MemberTelemetryChip } from "./MemberTelemetryChip.js";
import { OrgChartTreeSidebar } from "./OrgChartTreeSidebar.js";
import { ORG_CHART_VIEW_STORAGE_KEY } from "./org-chart-types.js";
import { QuotaAlertPill } from "./QuotaAlertPill.js";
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
  statusesLoaded?: boolean;
  memberAvatars?: ReadonlyMap<string, string>;
  focusMemberRequest?: { workspaceId: string; memberId: string; seq: number } | null;
  onConsumeFocusMemberRequest?: (seq: number) => void;
  onStartMember: (memberId: string) => Promise<void>;
  onStopMember: (memberId: string, opts?: { reason?: "clear_error" }) => Promise<void>;
  onRefreshQuota?: (memberId?: string) => Promise<void>;
  onRestoreFallback?: (memberId: string) => Promise<void>;
  onOpenMemberContext: (memberId: string) => void;
  onOpenGroupConfig: (workspaceId: string) => void;
  onOpenWorkspace: (workspaceId: string) => void;
}

interface MemberCompactRowProps {
  member: GroupMember;
  avatarSrc?: string;
  isLead: boolean;
  lifecycle: "active" | "paused" | "completed";
  live?: MemberStatusItem;
  statusesLoaded: boolean;
  busy: boolean;
  restoreBusy?: boolean;
  highlighted?: boolean;
  onStart: () => void;
  onStop: () => void;
  onClearError: () => void;
  onRestoreFallback?: () => void;
  onOpenContext: () => void;
}

const MemberCompactRow = memo(function MemberCompactRow({
  member,
  avatarSrc,
  isLead,
  lifecycle,
  live,
  statusesLoaded,
  busy,
  restoreBusy = false,
  highlighted = false,
  onStart,
  onStop,
  onClearError,
  onRestoreFallback,
  onOpenContext,
}: MemberCompactRowProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { identities, quotaMap } = useWrittenIdentityContext();
  const fullQuotaSnapshot = resolveFullQuotaSnapshotForProjected(live?.quota, quotaMap);
  const hasQuotaAuthError = live?.quota?.errorKind === "auth";
  const displayName = memberDisplayName(member, identities);
  const statusPending = !statusesLoaded && !live;
  const state = live?.status.state ?? "stopped";
  const inTui = Boolean(live?.tui);
  const isError = !statusPending && !inTui && isErrorSessionState(state);
  const isOnline = !statusPending && (inTui || state === "idle" || state === "running" || state === "starting");
  const isWorking = !statusPending && (inTui || state === "running" || state === "starting");
  const fallback = live?.fallback;
  const fallbackOrigin = fallbackOriginDisplayLabel(fallback);
  const restoreGuard = getFallbackActionGuard({
    groupLifecycle: lifecycle,
    action: "restore",
    memberBusy: isWorking,
  });

  const effectiveTone = statusPending ? "idle" : inTui ? "working" : statusTone(state);
  const stateText = statusPending
    ? t("written.members.stateLoading", "同步中…")
    : inTui
      ? t("written.members.stateWorking", "工作中")
      : statusLabel(state);
  const errorReason = isError ? live?.status.reason?.trim() || "" : "";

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
      : isOnline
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
      className={`written-mcompact-row${isWorking ? " is-working" : ""}`}
      data-member-id={member.id}
      data-highlighted={highlighted ? "true" : undefined}
    >
      <button
        type="button"
        className="written-mcompact-main"
        aria-label={t("written.members.openContextTip", "打开「{name}」实时上下文与单独对话", { name: displayName })}
        onClick={onOpenContext}
      >
        <FallbackAvatarBadge
          source={member}
          fallbackStatus={fallback}
          identities={identities}
          src={avatarSrc}
          name={displayName}
          size="s"
          tone={memberAvatarTone(member.id, isLead)}
        />
        <span className="written-mcompact-text">
          <span className="written-mcompact-top">
            <span className="written-mcompact-name" title={displayName}>{displayName}</span>
            {isLead && <span className="written-mcompact-lead">{t("written.members.leadBadge", "负责")}</span>}
            {fallback?.active && (
              <span
                className={`written-mcompact-fallback-pill${fallback.originRecovered ? " is-recovered" : ""}`}
                title={
                  fallbackOrigin
                    ? t("written.fallback.badge.activeTip", "当前由备选身份顶班，原身份为「{origin}」", { origin: fallbackOrigin })
                    : t("written.fallback.badge.activeTipPlain", "当前处于备选身份顶班状态")
                }
              >
                {t("written.fallback.badge.active", "顶班中")}
              </span>
            )}
            {inTui && (
              <span className="written-tui-pill" title={t("written.members.tuiTip", "当前由原生 TUI 人工接管，退出后自动恢复后台托管")}>
                <span className="written-tui-dot" aria-hidden="true" />
                {t("written.members.tuiBadge", "TUI 接管中")}
              </span>
            )}
            {live?.quota && (
              <QuotaAlertPill
                quota={live.quota}
                fullSnapshot={fullQuotaSnapshot}
                compact
                alwaysShow
                className="written-mcompact-quota-inline"
              />
            )}
          </span>
          <span className="written-mcompact-sub">
            <span className="sld-dot" data-tone={effectiveTone} aria-hidden="true" />
            <span className="written-mcompact-state" data-tone={effectiveTone}>{stateText}</span>
            {errorReason && (
              <span className="written-mcompact-error-reason" title={errorReason}>
                · {errorReason}
              </span>
            )}
          </span>
          <MemberTelemetryChip
            metrics={live?.metrics}
            quota={live?.quota}
            fullSnapshot={fullQuotaSnapshot}
            activeIdentity={resolveMemberIdentity(member, identities)}
            variant="compact"
          />
        </span>
      </button>

      <div className="written-mcompact-right">
        {hasQuotaAuthError && bridge && (
          <Button
            size="small"
            variant="quiet"
            className="written-mcompact-restore-btn"
            title={t("written.quota.authGoLoginTip", "当前账号凭据异常或已过期，点击前往「身份」重新登录")}
            onClick={(e) => {
              e.stopPropagation();
              const payload = buildQuotaAuthLoginNavPayload(member, identities ?? [], "written-chat");
              void bridge
                .invoke("shell.navigate", payload)
                .catch((err) => toast.push({ tone: "error", text: formatVortexError(err) }));
            }}
          >
            {t("written.quota.goLogin", "去登录")}
          </Button>
        )}
        {fallback?.active && fallback.originRecovered && onRestoreFallback && (
          <Button
            size="small"
            variant="quiet"
            busy={restoreBusy}
            disabled={busy || restoreBusy || restoreGuard.disabled}
            className="written-mcompact-restore-btn"
            title={restoreTip}
            onClick={(e) => {
              e.stopPropagation();
              if (!restoreGuard.disabled) onRestoreFallback();
            }}
          >
            {t("written.fallback.card.restoreShort", "回切")}
          </Button>
        )}
        <ActionMenu
          ariaLabel={t("written.members.moreActions", "更多成员操作：{name}", { name: displayName })}
          title={t("written.members.moreActionsShort", "更多操作")}
          className="written-mcompact-menu-trigger"
          disabled={busy}
          items={menuItems}
        />
      </div>
    </div>
  );
});

export function MembersPane({
  workspaceId,
  group,
  statuses,
  statusesLoaded = true,
  memberAvatars,
  focusMemberRequest,
  onConsumeFocusMemberRequest,
  onStartMember,
  onStopMember,
  onRefreshQuota,
  onRestoreFallback,
  onOpenMemberContext,
  onOpenGroupConfig,
  onOpenWorkspace,
}: MembersPaneProps) {
  const { identities, quotaMap } = useWrittenIdentityContext();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refreshingWorkspaceId, setRefreshingWorkspaceId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [showDisabled, setShowDisabled] = useState(false);
  const [viewMode, setViewMode] = useState<MembersViewMode>(readInitialViewMode);
  const [highlightedMemberId, setHighlightedMemberId] = useState<string | null>(null);
  const lastFocusSeqRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const listBodyRef = useRef<HTMLDivElement | null>(null);
  const refreshingQuota = refreshingWorkspaceId === workspaceId;

  useEffect(() => {
    setHighlightedMemberId(null);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [workspaceId]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!focusMemberRequest || focusMemberRequest.workspaceId !== workspaceId) return;
    if (focusMemberRequest.seq <= lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusMemberRequest.seq;
    const target = group.members.find((m) => m.id === focusMemberRequest.memberId);
    onConsumeFocusMemberRequest?.(focusMemberRequest.seq);
    if (!target) return;
    if (viewMode !== "list") setViewMode("list");
    if (target.disabled === true) setShowDisabled(true);
    setHighlightedMemberId(target.id);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedMemberId((cur) => (cur === target.id ? null : cur));
    }, 2400);
  }, [focusMemberRequest, workspaceId, group.members, viewMode, onConsumeFocusMemberRequest]);

  useEffect(() => {
    if (!highlightedMemberId || viewMode !== "list") return;
    const raf = window.requestAnimationFrame(() => {
      const container = listBodyRef.current;
      if (!container) return;
      const rows = container.querySelectorAll<HTMLElement>("[data-member-id]");
      for (const row of rows) {
        if (row.dataset.memberId === highlightedMemberId) {
          row.scrollIntoView({ block: "nearest", inline: "nearest" });
          break;
        }
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [highlightedMemberId, viewMode, showDisabled]);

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
  const lifecycle = groupLifecycle(group);
  const hasQuotaMember = enabledMembers.some((m) => hasMemberQuotaScope(statuses.get(m.id)));
  let workingCount = 0;
  let idleCount = 0;
  let errorCount = 0;
  for (const m of enabledMembers) {
    const live = statuses.get(m.id);
    const st = live?.status.state;
    const inTui = Boolean(live?.tui);
    if (inTui || st === "running" || st === "starting") workingCount++;
    else if (st === "idle") idleCount++;
    else if (isErrorSessionState(st)) errorCount++;
  }
  const standbyCount = Math.max(0, enabledMembers.length - workingCount - idleCount - errorCount);

  const runMemberOp = (memberId: string, op: (id: string) => Promise<void>) => {
    if (busyId) return;
    setBusyId(memberId);
    void op(memberId).finally(() => setBusyId((cur) => (cur === memberId ? null : cur)));
  };

  const handleRestore = async (memberId: string) => {
    if (!onRestoreFallback || restoringId || lifecycle === "completed") return;
    setRestoringId(memberId);
    try {
      await onRestoreFallback(memberId);
    } finally {
      setRestoringId((cur) => (cur === memberId ? null : cur));
    }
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
            title={t("written.members.openWorkspaceTip", "前往「工作区」查看仓库与工作区")}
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
          statusesLoaded={statusesLoaded}
          memberAvatars={memberAvatars}
          onStartMember={onStartMember}
          onStopMember={onStopMember}
          onRestoreFallback={onRestoreFallback ? handleRestore : undefined}
          onOpenMemberContext={onOpenMemberContext}
          onOpenGroupConfig={onOpenGroupConfig}
        />
      ) : (
      <div ref={listBodyRef} className="written-members-body written-mcompact-body paper-scroll-body">
        <div className="woc-list-summary">
          {!statusesLoaded
            ? t("written.members.statusLoading", "正在同步成员状态…")
            : errorCount > 0
              ? t("written.members.summaryCountsWithError", "工作中 {working} · 空闲 {idle} · 待命 {standby} · 异常 {error}", {
                  working: workingCount,
                  idle: idleCount,
                  standby: standbyCount,
                  error: errorCount,
                })
              : t("written.members.summaryCounts4", "工作中 {working} · 空闲 {idle} · 待命 {standby}", {
                  working: workingCount,
                  idle: idleCount,
                  standby: standbyCount,
                })}
        </div>
        {enabledMembers.map((member) => (
          <MemberCompactRow
            key={member.id}
            member={member}
            avatarSrc={memberAvatars?.get(member.id)}
            isLead={member.id === group.leadMemberId}
            lifecycle={lifecycle}
            live={statuses.get(member.id)}
            statusesLoaded={statusesLoaded}
            busy={busyId === member.id}
            restoreBusy={restoringId === member.id}
            highlighted={highlightedMemberId === member.id}
            onStart={() => runMemberOp(member.id, onStartMember)}
            onStop={() => runMemberOp(member.id, onStopMember)}
            onClearError={() => runMemberOp(member.id, (id) => onStopMember(id, { reason: "clear_error" }))}
            onRestoreFallback={onRestoreFallback ? () => void handleRestore(member.id) : undefined}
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
              <span>{t("written.members.disabledSection", "已停用 ({count})", { count: disabledMembers.length })}</span>
            </button>
            {showDisabled &&
              disabledMembers.map((member) => {
                const displayName = memberDisplayName(member, identities);
                return (
                  <button
                    key={member.id}
                    type="button"
                    className="written-mcompact-row is-disabled"
                    data-member-id={member.id}
                    data-highlighted={highlightedMemberId === member.id ? "true" : undefined}
                    onClick={() => onOpenMemberContext(member.id)}
                  >
                    <FallbackAvatarBadge
                      source={member}
                      fallbackStatus={statuses.get(member.id)?.fallback}
                      identities={identities}
                      src={memberAvatars?.get(member.id)}
                      name={displayName}
                      size="s"
                      tone="ink"
                    />
                    <span className="written-mcompact-text">
                      <span className="written-mcompact-name">{displayName}</span>
                      <MemberTelemetryChip
                        metrics={statuses.get(member.id)?.metrics}
                        quota={statuses.get(member.id)?.quota}
                        fullSnapshot={resolveFullQuotaSnapshotForProjected(statuses.get(member.id)?.quota, quotaMap)}
                        activeIdentity={resolveMemberIdentity(member, identities)}
                        variant="compact"
                      />
                    </span>
                    <StatusBadge tone="idle" plain>
                      {t("written.members.disabledShort", "停用")}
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
