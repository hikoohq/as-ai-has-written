import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, PaperTooltip, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { AvatarBadge, useWrittenIdentityContext } from "./v21-widgets.js";
import { Icon, memberDisplayName, type Group, type GroupMember } from "./types.js";
import { t } from "./i18n.js";
import {
  isMemberRunningSession, memberLiveBadge, orgRelationLabel,
  type LiveMemberStatus, type OrgChartDocument, type OrgChartRelationKind, type OrgChartRole,
} from "./org-chart-types.js";
import { computeOrgTreeLayout, computeSpotlightPaths, type LayoutNode } from "./org-chart-layout.js";

export interface OrgChartCanvasProps {
  group: Group;
  chart: OrgChartDocument;
  statuses: ReadonlyMap<string, LiveMemberStatus>;
  memberAvatars?: ReadonlyMap<string, string>;
  mode?: "modal" | "embedded";
  warning?: string;
  onStartMember?: (memberId: string) => Promise<void>;
  onStopMember?: (memberId: string) => Promise<void>;
  onOpenMemberContext?: (memberId: string) => void;
}

const clampScale = (v: number) => Math.max(0.25, Math.min(1.6, Math.round(v * 100) / 100));

interface OrgTreeCardProps {
  node: LayoutNode;
  member: GroupMember;
  avatarSrc?: string;
  role?: OrgChartRole;
  duty?: string;
  live?: LiveMemberStatus;
  selected: boolean;
  related: boolean;
  dimmed: boolean;
  busy: boolean;
  canControlRun: boolean;
  onHover: (memberId: string | null) => void;
  onSelect: (memberId: string) => void;
  onToggleRun: (memberId: string) => void;
}

const OrgTreeCard = memo(function OrgTreeCard(p: OrgTreeCardProps) {
  useUiLocale();
  const { identities } = useWrittenIdentityContext();
  const name = memberDisplayName(p.member, identities);
  const badge = memberLiveBadge(p.live);
  const standby = p.node.tier === "standby";
  const running = isMemberRunningSession(p.live);
  const runLabel = running
    ? t("written.org.stopMember", "停止 {name}", { name })
    : t("written.org.startMember", "启动 {name}", { name });
  const dutyText = p.duty?.trim() || t("written.org.defaultDuty", "协同成员");
  const cls = [
    "woc-card", `is-tier-${p.node.tier}`,
    !standby && badge.tone === "working" && "is-working",
    !standby && badge.tone === "error" && "is-error",
    p.selected && "is-selected", p.related && "is-related", p.dimmed && "is-dimmed",
  ].filter(Boolean).join(" ");

  return (
    <div
      role="button"
      tabIndex={0}
      className={cls}
      data-org-card={p.member.id}
      data-org-tier={p.node.tier}
      data-role-id={p.role?.id ?? ""}
      aria-pressed={p.selected}
      style={{ left: p.node.rect.x, top: p.node.rect.y, width: p.node.rect.w, height: p.node.rect.h }}
      onMouseEnter={() => p.onHover(p.member.id)}
      onMouseLeave={() => p.onHover(null)}
      onClick={(e) => { e.stopPropagation(); p.onSelect(p.member.id); }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); p.onSelect(p.member.id); }
      }}
    >
      {standby ? (
        <div className="woc-card-standby-inner">
          <AvatarBadge name={name} src={p.avatarSrc} size="s" />
          <span className="woc-card-name" title={name}>{name}</span>
          {p.role && (
            <span className="woc-role-tag" data-role-tone={p.role.tone} title={p.role.label}>
              {p.role.label}
            </span>
          )}
          <span className="woc-standby-chip">{t("written.org.standby", "已停用")}</span>
        </div>
      ) : (
        <>
          <div className="woc-card-head">
            <div className="woc-card-id">
              <div className="woc-card-avatar">
                <AvatarBadge name={name} src={p.avatarSrc} size="s" />
                <span className={`woc-live-dot is-${badge.tone}`} title={badge.label} aria-hidden="true" />
              </div>
              <span className="woc-card-name" title={name}>{name}</span>
              {p.node.tier === "lead" && <span className="woc-tier-chip">{t("written.org.tierLead", "统筹")}</span>}
              {p.node.tier === "staff" && <span className="woc-tier-chip">{t("written.org.tierStaff", "旁挂")}</span>}
              {badge.inTui && (
                <span className="woc-tui-chip" data-org-tui-badge="">
                  {t("written.org.tuiChip", "TUI 接管")}
                </span>
              )}
            </div>
            {p.canControlRun && (
              <PaperTooltip label={runLabel} className="woc-card-run-wrap">
                <button
                  type="button"
                  className={`woc-icon-btn woc-card-run-btn${running ? " is-stop" : " is-start"}`}
                  aria-label={runLabel}
                  disabled={p.busy}
                  onClick={(e) => { e.stopPropagation(); p.onToggleRun(p.member.id); }}
                >
                  <Icon name={running ? "stop" : "play"} />
                </button>
              </PaperTooltip>
            )}
          </div>
          <div className="woc-card-meta">
            {p.role && (
              <span className="woc-role-tag" data-role-tone={p.role.tone} title={p.role.label}>
                {p.role.label}
              </span>
            )}
            {dutyText && dutyText.trim() !== (p.role?.label ?? "").trim() && (
              <span className="woc-card-duty" title={dutyText}>{dutyText}</span>
            )}
          </div>
        </>
      )}
    </div>
  );
});

export function OrgChartCanvas({
  group,
  chart,
  statuses,
  memberAvatars,
  mode = "modal",
  warning,
  onStartMember,
  onStopMember,
  onOpenMemberContext,
}: OrgChartCanvasProps) {
  const locale = useUiLocale();
  const { identities } = useWrittenIdentityContext();
  const rawId = useId();
  const markerPrefix = useMemo(() => `woc-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    x: number;
    y: number;
    panX: number;
    panY: number;
    curX: number;
    curY: number;
    moved: boolean;
  } | null>(null);

  const [roleFilter, setRoleFilter] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [busyId, setBusyId] = useState<string | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  const memberById = useMemo(() => new Map(group.members.map((m) => [m.id, m])), [group.members]);
  const roleById = useMemo(() => new Map(chart.roles.map((r) => [r.id, r])), [chart.roles]);
  const layout = useMemo(() => computeOrgTreeLayout(chart), [chart]);

  const roleFilters = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of layout.nodes) {
      if (n.tier === "standby") continue;
      const rid = chart.nodes[n.memberId]?.roleId;
      if (rid) counts.set(rid, (counts.get(rid) ?? 0) + 1);
    }
    return chart.roles.map((role) => ({ role, count: counts.get(role.id) ?? 0 })).filter((x) => x.count > 0);
  }, [chart.roles, chart.nodes, layout.nodes]);

  const activeRoleFilter = useMemo(
    () => (roleFilter && roleFilters.some((x) => x.role.id === roleFilter) ? roleFilter : null),
    [roleFilter, roleFilters],
  );
  const activePinnedId = pinnedId && memberById.has(pinnedId) ? pinnedId : null;
  const activeHoverId = hoverId && memberById.has(hoverId) ? hoverId : null;

  const activeTotal = useMemo(() => layout.nodes.filter((n) => n.tier !== "standby").length, [layout.nodes]);
  const focusId = activePinnedId ?? activeHoverId;
  const spotlightPaths = useMemo(
    () => computeSpotlightPaths(layout, chart.relations, focusId),
    [layout, chart.relations, focusId],
  );
  const relatedSet = useMemo(() => {
    const set = new Set<string>();
    if (!focusId) return set;
    set.add(focusId);
    for (const p of spotlightPaths) { set.add(p.relation.from); set.add(p.relation.to); }
    return set;
  }, [focusId, spotlightPaths]);

  const fitToViewport = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp || vp.clientWidth <= 0 || vp.clientHeight <= 0) return;
    const pad = mode === "embedded" ? 20 : 32;
    const fit = clampScale(Math.min((vp.clientWidth - pad) / layout.width, (vp.clientHeight - pad) / layout.height, 1));
    setScale(fit);
    setPan({
      x: Math.round((vp.clientWidth - layout.width * fit) / 2),
      y: Math.max(mode === "embedded" ? 10 : 16, Math.round((vp.clientHeight - layout.height * fit) / 2)),
    });
  }, [layout.width, layout.height, mode]);

  useEffect(() => {
    fitToViewport();
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fitToViewport);
    });
    ro.observe(vp);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [fitToViewport]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      if (mode === "embedded" && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setScale((s) => clampScale(s + (e.deltaY < 0 ? 0.1 : -0.1)));
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, [mode]);

  const handleToggleRun = useCallback(async (memberId: string) => {
    if (busyId || !onStartMember || !onStopMember) return;
    setBusyId(memberId);
    try {
      if (isMemberRunningSession(statuses.get(memberId))) await onStopMember(memberId);
      else await onStartMember(memberId);
    } finally { setBusyId(null); }
  }, [busyId, onStartMember, onStopMember, statuses]);

  const handleSelectCard = useCallback((id: string) => setPinnedId((p) => (p === id ? null : id)), []);
  const handleJumpPeer = useCallback((id: string) => { setPinnedId(id); setHoverId(null); }, []);

  const focusMember = focusId ? memberById.get(focusId) : undefined;
  const focusRole = focusId && chart.nodes[focusId]?.roleId ? roleById.get(chart.nodes[focusId].roleId!) : undefined;
  const focusLive = focusId ? statuses.get(focusId) : undefined;
  const focusBadge = memberLiveBadge(focusLive);

  const focusPeers = useMemo(() => {
    if (!focusId) return [];
    const list: Array<{ key: string; peerId: string; dir: "in" | "out"; kind: OrgChartRelationKind; label: string }> = [];
    for (const p of spotlightPaths) {
      const isOut = p.relation.from === focusId;
      const peerId = isOut ? p.relation.to : p.relation.from;
      if (!memberById.has(peerId)) continue;
      list.push({
        key: p.id,
        peerId,
        dir: isOut ? "out" : "in",
        kind: p.kind,
        label: p.relation.label?.trim() || orgRelationLabel(p.kind),
      });
    }
    return list;
  }, [focusId, spotlightPaths, memberById, locale]);

  const canControlRun = Boolean(onStartMember && onStopMember);
  const trimmedSummary = chart.summary?.trim() || "";

  return (
    <div className={`woc-canvas-shell is-mode-${mode}`} data-org-canvas="" data-org-canvas-mode={mode}>
      {mode === "embedded" && trimmedSummary && (
        <div className="woc-embed-summary" title={trimmedSummary}>
          {trimmedSummary}
        </div>
      )}

      <div className="woc-canvas-bar">
        {roleFilters.length > 0 ? (
          <div className="woc-role-bar" role="toolbar" aria-label={t("written.org.filterByRole", "按岗位筛选")}>
            <button
              type="button"
              className={`woc-role-chip${activeRoleFilter === null ? " is-active" : ""}`}
              data-org-role-filter="all"
              aria-pressed={activeRoleFilter === null}
              onClick={() => setRoleFilter(null)}
            >
              <span>{t("written.org.filterAll", "全部")}</span>
              <span className="woc-role-chip-count">{activeTotal}</span>
            </button>
            {roleFilters.map(({ role, count }) => (
              <button
                key={role.id}
                type="button"
                className={`woc-role-chip${activeRoleFilter === role.id ? " is-active" : ""}`}
                data-org-role-filter={role.id}
                data-role-tone={role.tone}
                aria-pressed={activeRoleFilter === role.id}
                title={role.label}
                onClick={() => setRoleFilter((prev) => (prev === role.id ? null : role.id))}
              >
                <span className="woc-role-dot" data-role-tone={role.tone} aria-hidden="true" />
                <span className="woc-role-chip-label">{role.label}</span>
                <span className="woc-role-chip-count">{count}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="woc-role-bar-spacer" />
        )}

        <div className="woc-zoom-group" role="group" aria-label={t("written.org.zoomAria", "缩放控制")}>
          <button
            type="button"
            className="woc-zoom-btn"
            aria-label={t("written.org.zoomOut", "缩小")}
            onClick={() => setScale((s) => clampScale(s - 0.15))}
          >
            −
          </button>
          <span className="woc-zoom-pct">{Math.round(scale * 100)}%</span>
          <button
            type="button"
            className="woc-zoom-btn"
            aria-label={t("written.org.zoomIn", "放大")}
            onClick={() => setScale((s) => clampScale(s + 0.15))}
          >
            +
          </button>
          <button type="button" className="woc-zoom-btn woc-zoom-fit" onClick={fitToViewport}>
            {t("written.org.zoomFit", "适配")}
          </button>
        </div>
      </div>

      {warning && <div className="woc-modal-warning">{warning}</div>}

      <div
        ref={viewportRef}
        className="woc-canvas-viewport"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("[data-org-card], button")) return;
          dragRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y, curX: pan.x, curY: pan.y, moved: false };
          e.currentTarget.classList.add("is-dragging");
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) d.moved = true;
          d.curX = Math.round(d.panX + dx);
          d.curY = Math.round(d.panY + dy);
          if (stageRef.current) {
            stageRef.current.style.transform = `translate3d(${d.curX}px, ${d.curY}px, 0) scale(${scaleRef.current})`;
          }
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          dragRef.current = null;
          e.currentTarget.classList.remove("is-dragging");
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (!d) return;
          if (d.moved) {
            setPan((prev) => (prev.x === d.curX && prev.y === d.curY ? prev : { x: d.curX, y: d.curY }));
          } else {
            setPinnedId(null);
          }
        }}
        onPointerCancel={(e) => {
          const d = dragRef.current;
          dragRef.current = null;
          e.currentTarget.classList.remove("is-dragging");
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (d?.moved) {
            setPan((prev) => (prev.x === d.curX && prev.y === d.curY ? prev : { x: d.curX, y: d.curY }));
          }
        }}
      >
        {layout.nodes.length === 0 ? (
          <div className="woc-canvas-empty">
            {t("written.org.emptyCanvas", "暂无可展示的架构成员，请在「成员配置」添加成员。")}
          </div>
        ) : (
          <div
            ref={stageRef}
            className="woc-canvas-stage"
            style={{ width: layout.width, height: layout.height, transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})` }}
          >
            {layout.squads.map((sq) =>
              sq.boxed ? (
                <section
                  key={sq.squadId}
                  className="woc-squad-box"
                  data-org-squad-box={sq.squadId}
                  style={{ left: sq.rect.x, top: sq.rect.y, width: sq.rect.w, height: sq.rect.h }}
                >
                  <div className="woc-squad-head">
                    <span className="woc-squad-name" title={sq.name}>{sq.name}</span>
                    {sq.focus && <span className="woc-squad-focus" title={sq.focus}>{sq.focus}</span>}
                    <span className="woc-squad-count">{sq.activeCount}</span>
                  </div>
                  {sq.standbyDividerY !== undefined && (
                    <div className="woc-standby-divider" style={{ top: sq.standbyDividerY - sq.rect.y }}>
                      <span>{t("written.org.standbyDivider", "停用 / 交棒")}</span>
                    </div>
                  )}
                </section>
              ) : sq.standbyDividerY !== undefined ? (
                <div
                  key={`${sq.squadId}-standby`}
                  className="woc-standby-divider woc-standby-divider--flat"
                  style={{ left: sq.rect.x, top: sq.standbyDividerY, width: sq.rect.w }}
                >
                  <span>{t("written.org.standbyDivider", "停用 / 交棒")}</span>
                </div>
              ) : null,
            )}

            <svg
              className={`woc-svg-layer woc-svg-base${focusId ? " is-dimmed" : ""}`}
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              {layout.baseSegments.map((seg) => (
                <path key={seg.id} d={seg.d} className={`woc-tree-path${seg.dashed ? " is-dashed" : ""}`} />
              ))}
            </svg>

            {layout.nodes.map((node) => {
              const member = memberById.get(node.memberId);
              if (!member) return null;
              const meta = chart.nodes[node.memberId];
              const role = meta?.roleId ? roleById.get(meta.roleId) : undefined;
              const roleDimmed = Boolean(activeRoleFilter && (node.tier === "standby" || role?.id !== activeRoleFilter));
              const spotDimmed = Boolean(focusId && !relatedSet.has(node.memberId));
              return (
                <OrgTreeCard
                  key={node.memberId}
                  node={node}
                  member={member}
                  avatarSrc={memberAvatars?.get(node.memberId)}
                  role={role}
                  duty={meta?.duty}
                  live={statuses.get(node.memberId)}
                  selected={focusId === node.memberId}
                  related={Boolean(focusId && focusId !== node.memberId && relatedSet.has(node.memberId))}
                  dimmed={roleDimmed || spotDimmed}
                  busy={busyId === node.memberId}
                  canControlRun={canControlRun}
                  onHover={setHoverId}
                  onSelect={handleSelectCard}
                  onToggleRun={handleToggleRun}
                />
              );
            })}

            {spotlightPaths.length > 0 && (
              <svg
                className="woc-svg-layer woc-svg-spot"
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                aria-hidden="true"
              >
                <defs>
                  {(["flow", "review", "pair"] as const).map((kind) => (
                    <marker
                      key={kind}
                      id={`${markerPrefix}-arrow-${kind}`}
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 1 1.5 L 9 5 L 1 8.5 z" className={`woc-spot-arrow is-${kind}`} />
                    </marker>
                  ))}
                </defs>
                {spotlightPaths.map((sp) => (
                  <g key={sp.id} className={`woc-spot-group is-${sp.kind}`}>
                    <path
                      d={sp.d}
                      className={`woc-spot-path is-${sp.kind}`}
                      markerEnd={`url(#${markerPrefix}-arrow-${sp.kind})`}
                    />
                    {sp.label && (
                      <g transform={`translate(${sp.labelX}, ${sp.labelY})`}>
                        <rect x={-sp.labelW / 2} y={-10} width={sp.labelW} height={20} rx={10} className={`woc-spot-pill-bg is-${sp.kind}`} />
                        <text x={0} y={4} textAnchor="middle" className={`woc-spot-pill-text is-${sp.kind}`}>{sp.label}</text>
                      </g>
                    )}
                  </g>
                ))}
              </svg>
            )}
          </div>
        )}
      </div>

      <footer className="woc-collab-strip" data-org-collab-strip="">
        {focusMember && focusId ? (
          <>
            <div className="woc-collab-focus">
              <AvatarBadge name={memberDisplayName(focusMember, identities)} src={memberAvatars?.get(focusId)} size="s" />
              <span className="woc-collab-name" title={memberDisplayName(focusMember, identities)}>{memberDisplayName(focusMember, identities)}</span>
              {focusRole && (
                <span className="woc-role-tag" data-role-tone={focusRole.tone} title={focusRole.label}>
                  {focusRole.label}
                </span>
              )}
              <span className={`woc-live-pill is-${focusBadge.tone}`}>{focusBadge.label}</span>
            </div>
            <div className="woc-collab-peers" role="list" aria-label={t("written.org.collabPeersAria", "协作关联成员")}>
              {focusPeers.length > 0 ? (
                focusPeers.map((peer) => {
                  const pm = memberById.get(peer.peerId);
                  if (!pm) return null;
                  const peerName = memberDisplayName(pm, identities);
                  return (
                    <button
                      key={peer.key}
                      type="button"
                      className={`woc-peer-chip is-${peer.kind}`}
                      data-org-peer-chip={peer.peerId}
                      title={`${peer.dir === "out" ? "→" : "←"} ${peerName} · ${peer.label}`}
                      onClick={() => handleJumpPeer(peer.peerId)}
                    >
                      <span className="woc-peer-dir">{peer.dir === "out" ? "→" : "←"}</span>
                      <span className="woc-peer-name">{peerName}</span>
                      <span className="woc-peer-rel">{peer.label}</span>
                    </button>
                  );
                })
              ) : (
                <span
                  className="woc-collab-empty"
                  title={t("written.org.collabEmpty", "暂无已标注跨位连线（点击其他成员或在下方配置补充脉络）")}
                >
                  {t("written.org.collabEmpty", "暂无已标注跨位连线（点击其他成员或在下方配置补充脉络）")}
                </span>
              )}
            </div>
            <div className="woc-collab-actions">
              {onOpenMemberContext && (
                <Button size="small" variant="quiet" onClick={() => onOpenMemberContext(focusId)}>
                  <Icon name="context" /><span>{t("written.org.liveContext", "实时上下文")}</span>
                </Button>
              )}
              {canControlRun && focusMember.disabled !== true && (
                <Button
                  size="small"
                  variant={isMemberRunningSession(focusLive) ? "quiet" : "primary"}
                  busy={busyId === focusId}
                  onClick={() => void handleToggleRun(focusId)}
                >
                  <Icon name={isMemberRunningSession(focusLive) ? "stop" : "play"} />
                  <span>{isMemberRunningSession(focusLive) ? t("written.org.stop", "停止") : t("written.org.start", "启动")}</span>
                </Button>
              )}
              {activePinnedId && (
                <Button size="small" variant="quiet" onClick={() => setPinnedId(null)}>
                  {t("written.org.unfocus", "取消聚焦")}
                </Button>
              )}
            </div>
          </>
        ) : (
          <div className="woc-collab-idle">
            <span
              className="woc-collab-idle-hint"
              title={
                mode === "embedded"
                  ? t("written.org.collabIdleEmbed", "悬停或点击成员查看协作脉络；拖拽平移，⌘/Ctrl+滚轮或工具栏按钮缩放。")
                  : t("written.org.collabIdleModal", "悬停或点击任意成员查看正交协作脉络与上下游芯片；滚轮缩放、拖拽平移画布。")
              }
            >
              {mode === "embedded"
                ? t("written.org.collabIdleEmbed", "悬停或点击成员查看协作脉络；拖拽平移，⌘/Ctrl+滚轮或工具栏按钮缩放。")
                : t("written.org.collabIdleModal", "悬停或点击任意成员查看正交协作脉络与上下游芯片；滚轮缩放、拖拽平移画布。")}
            </span>
            <div className="woc-legend" aria-hidden="true">
              <span className="woc-legend-item is-flow">{orgRelationLabel("flow")}</span>
              <span className="woc-legend-item is-review">{orgRelationLabel("review")}</span>
              <span className="woc-legend-item is-pair">{orgRelationLabel("pair")}</span>
            </div>
          </div>
        )}
      </footer>
    </div>
  );
}
