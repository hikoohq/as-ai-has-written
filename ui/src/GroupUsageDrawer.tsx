import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  AnimatedCollapse,
  Button,
  CountUpMetric,
  EmptyState,
  LightDialog,
  Notice,
  PaperSegmented,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { formatWrittenError, WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import { t } from "./i18n.js";
import { AvatarBadge } from "./v21-widgets.js";
import {
  Icon,
  memberAvatarTone,
  type GroupMemberIdentityUsage,
  type GroupMemberUsage,
  type GroupUsageCoverageNote,
  type GroupUsageRange,
  type GroupUsageResponse,
  type MainSectionNavPayload,
} from "./types.js";

export interface GroupUsageDrawerProps {
  open: boolean;
  workspaceId: string;
  groupName: string;
  leadMemberId?: string;
  memberAvatars?: ReadonlyMap<string, string>;
  onClose: () => void;
  onNavigateSection?: (payload: MainSectionNavPayload) => void;
  onSummaryLoaded?: (summary: GroupUsageResponse) => void;
  onStatus?: (text: string, error?: boolean) => void;
}

const UNATTRIBUTED_SENTINEL = "__unattributed__";

export function formatUsageCompactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

function formatExactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString();
}

function formatUsd(value: number | null | undefined, unpricedCount = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  let formatted: string;
  if (value === 0) formatted = "$0.00";
  else if (value < 0.01) formatted = `$${value.toFixed(4)}`;
  else if (value < 10) formatted = `$${value.toFixed(3)}`;
  else formatted = `$${value.toFixed(2)}`;
  return unpricedCount > 0 ? `${formatted}*` : formatted;
}

function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(digits)}%`;
}

function roleBadgeTone(role: GroupMemberIdentityUsage["role"]): StatusTone {
  switch (role) {
    case "primary":
      return "ok";
    case "fallback":
      return "working";
    case "historical":
      return "waiting";
    case "unattributed":
    default:
      return "idle";
  }
}

function roleLabel(role: GroupMemberIdentityUsage["role"]): string {
  switch (role) {
    case "primary":
      return t("written.usage.role.primary", "主身份");
    case "fallback":
      return t("written.usage.role.fallback", "候补顶班");
    case "historical":
      return t("written.usage.role.historical", "历史身份");
    case "unattributed":
    default:
      return t("written.usage.role.unattributed", "未归因");
  }
}

function sourceLabel(source: GroupMemberIdentityUsage["source"]): string {
  switch (source) {
    case "gateway":
      return t("written.usage.source.gateway", "网关");
    case "account-pool":
      return t("written.usage.source.accountPool", "官方账号池");
    case "native":
      return t("written.usage.source.native", "原生");
    case "mixed":
    default:
      return t("written.usage.source.mixed", "混合");
  }
}

function sourceBadgeTone(source: GroupMemberIdentityUsage["source"]): StatusTone {
  switch (source) {
    case "gateway":
      return "working";
    case "account-pool":
      return "info";
    case "mixed":
      return "waiting";
    case "native":
    default:
      return "idle";
  }
}

function displayIdentityName(item: GroupMemberIdentityUsage): string {
  if (
    item.role === "unattributed" ||
    !item.identityName ||
    item.identityName === UNATTRIBUTED_SENTINEL
  ) {
    return t("written.usage.identity.unattributed", "未归因（外部或历史会话）");
  }
  return item.identityName;
}

function displaySeatName(seat: GroupMemberUsage): string {
  if (seat.memberId === UNATTRIBUTED_SENTINEL || !seat.memberName || seat.memberName === UNATTRIBUTED_SENTINEL) {
    return t("written.usage.seat.unattributed", "未归属席位");
  }
  return seat.memberName;
}

function coverageNoteCopy(note: GroupUsageCoverageNote): string {
  switch (note) {
    case "window_90d":
      return t("written.usage.note.window_90d", "统计窗口保留近 90 天内记录。");
    case "gateway_offline_degraded":
      return t(
        "written.usage.note.gateway_offline_degraded",
        "万径通 未启用：当前已完整统计本机离线日志、官方账号池与运行时消耗；网关实流与 USD 费用需万径通在线。",
      );
    case "history_boundary":
      return t(
        "written.usage.note.history_boundary",
        "实时归因自 0.3.23 起采集；更早记录依赖本机离线日志，不含无离线日志或未上报用量的历史会话。",
      );
    case "subscription_or_unpriced":
      return t(
        "written.usage.note.subscription_or_unpriced",
        "官方订阅按账号账单计费，未定价模型金额显示为 —；API 费用按本地参考价估算。",
      );
  }
}

function priceBadgeForIdentity(item: GroupMemberIdentityUsage): string | null {
  if (item.estimatedCostUsd === null && item.unpricedRequests > 0) {
    return t("written.usage.priceSrc.unpriced", "未定价");
  }
  return null;
}

export function GroupUsageDrawer({
  open,
  workspaceId,
  groupName,
  leadMemberId,
  memberAvatars,
  onClose,
  onNavigateSection,
  onSummaryLoaded,
  onStatus,
}: GroupUsageDrawerProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [range, setRange] = useState<GroupUsageRange>("all");
  const [data, setData] = useState<GroupUsageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const reqSeqRef = useRef(0);
  const dataRef = useRef<GroupUsageResponse | null>(null);
  dataRef.current = data;

  const rangeOptions = useMemo<ReadonlyArray<{ value: GroupUsageRange; label: string }>>(
    () => [
      { value: "today", label: t("written.usage.range.today", "今日") },
      { value: "7d", label: t("written.usage.range.7d", "近 7 天") },
      { value: "30d", label: t("written.usage.range.30d", "近 30 天") },
      { value: "all", label: t("written.usage.range.all", "全部（近 90 天）") },
    ],
    [locale],
  );

  useEffect(() => {
    setRange("all");
    setData(null);
    setError(null);
    setExpandedOverrides({});
  }, [workspaceId]);

  const loadUsage = useCallback(
    async (targetRange: GroupUsageRange) => {
      if (!bridge || !workspaceId) return;
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await bridge.invoke<GroupUsageResponse>("groups.usage.get", {
          workspaceId,
          range: targetRange,
        });
        if (seq !== reqSeqRef.current) return;
        setData(res);
        if (targetRange === "all") onSummaryLoaded?.(res);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        const msg = formatWrittenError(err);
        const hasVisibleData = Boolean(
          dataRef.current && dataRef.current.workspaceId === workspaceId && dataRef.current.range === targetRange,
        );
        if (hasVisibleData) {
          toast.push({ tone: "error", text: msg });
        } else {
          setError(err);
        }
        onStatus?.(msg, true);
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [bridge, workspaceId, onSummaryLoaded, onStatus, toast],
  );

  useEffect(() => {
    if (!open) return;
    void loadUsage(range);
    return () => {
      reqSeqRef.current += 1;
    };
  }, [open, range, loadUsage]);

  const handleOpenGlobalUsage = useCallback(() => {
    const targetRange = range === "all" ? "90d" : range;
    const payload: MainSectionNavPayload = {
      pageId: "written-usage",
      section: "usage",
      workspaceId,
      action: `range:${targetRange}`,
    };
    if (onNavigateSection) {
      onNavigateSection(payload);
      onClose();
      return;
    }
    if (!bridge) return;
    void bridge
      .invoke("shell.navigate", {
        pageId: "written-usage",
        section: "usage",
        workspaceId,
        action: `range:${targetRange}`,
      })
      .then(() => onClose())
      .catch((err) => {
        onStatus?.(formatWrittenError(err), true);
      });
  }, [bridge, workspaceId, range, onNavigateSection, onClose, onStatus]);

  const toggleSeat = useCallback((seatKey: string, defaultExpanded: boolean) => {
    setExpandedOverrides((prev) => {
      const current = prev[seatKey] ?? defaultExpanded;
      return { ...prev, [seatKey]: !current };
    });
  }, []);

  const scopedData = data && data.workspaceId === workspaceId && data.range === range ? data : null;
  const totals = scopedData?.totals;
  const seats = scopedData?.members ?? [];
  const footnoteCodes = useMemo(
    () => (scopedData?.coverageNotes ?? []).filter((code) => code !== "gateway_offline_degraded"),
    [scopedData?.coverageNotes],
  );

  const hasTokens = Boolean(totals && ((totals.totalTokens ?? 0) > 0 || totals.requests > 0));

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="lg"
      className="wgu-dialog"
      eyebrow={t("written.usage.eyebrow", "项目组 Token 统计")}
      title={t("written.usage.title", "{name} · Token 用量", { name: groupName })}
      footer={
        <div className="wgu-footer">
          <span className="wgu-footer-window sp-meta sp-mono">
            {scopedData
              ? t("written.usage.windowDates", "统计区间：{from} 至 {to}", {
                  from: scopedData.fromDate,
                  to: scopedData.toDate,
                })
              : ""}
          </span>
          <div className="wgu-footer-actions">
            <Button
              size="small"
              variant="primary"
              data-action="open-global-usage"
              disabled={!onNavigateSection && !bridge}
              title={t("written.usage.openGlobalTitle", "前往主应用「用量」总账查看本组趋势、热力图与脱敏明细")}
              onClick={handleOpenGlobalUsage}
            >
              <Icon name="external" />
              <span>{t("written.usage.openGlobal", "在全局用量中查看")}</span>
            </Button>
            <Button size="small" onClick={onClose}>
              {t("written.usage.close", "关闭")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="wgu-root" data-testid="group-usage-drawer">
        <div className="wgu-toolbar">
          <PaperSegmented<GroupUsageRange>
            role="group"
            size="small"
            overflow="wrap"
            ariaLabel={t("written.usage.rangeAria", "统计时间范围")}
            options={rangeOptions}
            value={range}
            onChange={setRange}
          />
          <div className="wgu-toolbar-actions">
            <Button
              size="small"
              variant="quiet"
              busy={loading}
              data-action="refresh-group-usage"
              onClick={() => void loadUsage(range)}
            >
              <Icon name="refresh" />
              <span>{t("written.action.refresh", "刷新")}</span>
            </Button>
          </div>
        </div>

        {error != null && !scopedData && (
          <ActionableErrorNotice
            error={error}
            title={t("written.usage.loadFailed", "加载本组 Token 统计失败")}
            overrides={WRITTEN_ERROR_OVERRIDES}
            onRetry={() => void loadUsage(range)}
          />
        )}

        {scopedData && (scopedData.dataMode === "local-only" || !scopedData.gatewayAvailable) && (
          <Notice
            tone="info"
            title={t("written.usage.degradedTitle", "万径通 未在线")}
            text={t(
              "written.usage.note.gateway_offline_degraded",
              "万径通 未启用：当前已完整统计本机离线日志、官方账号池与运行时消耗；网关实流与 USD 费用需万径通在线。",
            )}
          />
        )}

        {loading && !scopedData && (
          <div className="wgu-loading sp-meta">{t("written.usage.loading", "正在加载本组 Token 统计…")}</div>
        )}

        {scopedData && totals && (
          <>
            <div className="wgu-kpis" data-testid="group-usage-kpis">
              <div className="wgu-kpi">
                <span className="wgu-kpi-label">{t("written.usage.kpi.total", "总 Token")}</span>
                <strong className="wgu-kpi-val sp-mono" title={formatExactTokens(totals.totalTokens)}>
                  <CountUpMetric
                    value={totals.totalTokens}
                    format={(n) => formatUsageCompactTokens(Math.round(n))}
                    fallback="—"
                  />
                </strong>
                <span className="wgu-kpi-sub sp-mono">
                  {t("written.usage.kpi.turns", "{count} 次回合/请求", {
                    count: totals.requests.toLocaleString(),
                  })}
                </span>
              </div>

              <div className="wgu-kpi">
                <span className="wgu-kpi-label">{t("written.usage.kpi.input", "输入 Token")}</span>
                <strong className="wgu-kpi-val sp-mono" title={formatExactTokens(totals.inputTokens)}>
                  <CountUpMetric
                    value={totals.inputTokens}
                    format={(n) => formatUsageCompactTokens(Math.round(n))}
                    fallback="—"
                  />
                </strong>
                <span className="wgu-kpi-sub sp-mono">
                  {totals.cacheReadTokens !== null && totals.cacheReadTokens > 0
                    ? t("written.usage.kpi.inputSub", "新鲜 {fresh} · 缓存读 {cache}", {
                        fresh: formatUsageCompactTokens(totals.freshInputTokens),
                        cache: formatUsageCompactTokens(totals.cacheReadTokens),
                      })
                    : t("written.usage.kpi.inputFreshOnly", "新鲜输入 {fresh}", {
                        fresh: formatUsageCompactTokens(totals.freshInputTokens),
                      })}
                </span>
                {totals.cacheHitRate !== null && totals.cacheReadTokens !== null && totals.cacheReadTokens > 0 && (
                  <span className="wgu-kpi-sub sp-mono">
                    {t("written.usage.kpi.cacheHit", "缓存命中 {rate}", {
                      rate: formatPercent(totals.cacheHitRate),
                    })}
                  </span>
                )}
              </div>

              <div className="wgu-kpi">
                <span className="wgu-kpi-label">{t("written.usage.kpi.output", "输出 Token")}</span>
                <strong className="wgu-kpi-val sp-mono" title={formatExactTokens(totals.outputTokens)}>
                  <CountUpMetric
                    value={totals.outputTokens}
                    format={(n) => formatUsageCompactTokens(Math.round(n))}
                    fallback="—"
                  />
                </strong>
                <span className="wgu-kpi-sub sp-mono">
                  {totals.reasoningTokens !== null && totals.reasoningTokens > 0
                    ? t("written.usage.kpi.outputSub", "可见 {visible} · 思考 {reasoning}", {
                        visible: formatUsageCompactTokens(totals.visibleOutputTokens),
                        reasoning: formatUsageCompactTokens(totals.reasoningTokens),
                      })
                    : t("written.usage.kpi.outputVisibleOnly", "可见输出 {visible}", {
                        visible: formatUsageCompactTokens(totals.visibleOutputTokens),
                      })}
                </span>
              </div>

              <div className="wgu-kpi">
                <span className="wgu-kpi-label">{t("written.usage.kpi.cost", "估算费用")}</span>
                <strong className="wgu-kpi-val sp-mono">
                  {formatUsd(totals.estimatedCostUsd, totals.unpricedRequests)}
                </strong>
                <span className="wgu-kpi-sub">
                  {totals.estimatedCostUsd !== null
                    ? totals.unpricedRequests > 0
                      ? t("written.usage.kpi.costUnpriced", "另含 {count} 次未定价", {
                          count: totals.unpricedRequests.toLocaleString(),
                        })
                      : t("written.usage.kpi.costEstimate", "API 参考价估算")
                    : t("written.usage.kpi.costSubOrUnpriced", "订阅计费或未定价")}
                </span>
              </div>
            </div>

            {hasTokens && seats.length > 0 ? (
              <section className="wgu-section" aria-label={t("written.usage.seatsHeading", "成员席位 × 身份明细")}>
                <div className="wgu-section-head">
                  <h3 className="wgu-section-title">{t("written.usage.seatsHeading", "成员席位 × 身份明细")}</h3>
                  <span className="sp-meta sp-mono">
                    {t("written.usage.seatsCount", "{count} 个席位", { count: seats.length })}
                  </span>
                </div>

                <div className="wgu-seats" data-testid="group-usage-seats">
                  {seats.map((seat) => {
                    const seatKey = seat.memberId;
                    const seatLabel = displaySeatName(seat);
                    const isUnassigned = seat.memberId === UNATTRIBUTED_SENTINEL;
                    const isMulti = seat.identities.length >= 2;
                    const singleIdentity = seat.identities.length === 1 ? seat.identities[0] : null;
                    const defaultExpanded = isMulti;
                    const expanded = expandedOverrides[seatKey] ?? defaultExpanded;
                    const sharePct = seat.shareRatio !== null ? Math.max(0, Math.min(100, seat.shareRatio * 100)) : 0;
                    const seatTotalTokens = seat.totals.totalTokens ?? 0;

                    return (
                      <div
                        key={seatKey}
                        className={`wgu-seat-card${seat.removed || isUnassigned ? " is-muted" : ""}${expanded ? " is-expanded" : ""}`}
                        data-member-id={seat.memberId}
                      >
                        <button
                          type="button"
                          className="wgu-seat-head"
                          aria-expanded={expanded}
                          aria-label={`${seatLabel} · ${expanded ? t("written.usage.row.collapse", "收起身份与明细") : t("written.usage.row.expand", "展开身份与明细")}`}
                          onClick={() => toggleSeat(seatKey, defaultExpanded)}
                        >
                          <div className="wgu-seat-who">
                            <AvatarBadge
                              src={isUnassigned ? undefined : memberAvatars?.get(seat.memberId)}
                              name={seatLabel}
                              size="s"
                              tone={isUnassigned ? "ink" : memberAvatarTone(seat.memberId, seat.memberId === leadMemberId)}
                            />
                            <div className="wgu-seat-title-col">
                              <div className="wgu-seat-title-row">
                                <span className="wgu-seat-name" title={seatLabel}>
                                  {seatLabel}
                                </span>
                                {isMulti && (
                                  <StatusBadge tone="working" plain>
                                    {t("written.usage.multiIdentity", "{count} 身份", {
                                      count: seat.identities.length,
                                    })}
                                  </StatusBadge>
                                )}
                                {seat.removed && (
                                  <StatusBadge tone="idle" plain>
                                    {t("written.usage.seat.removed", "已移除")}
                                  </StatusBadge>
                                )}
                                {!seat.removed && seat.disabled && (
                                  <StatusBadge tone="idle" plain>
                                    {t("written.usage.seat.disabled", "已停用")}
                                  </StatusBadge>
                                )}
                              </div>
                              <div className="wgu-seat-sub">
                                {seat.memberRole && (
                                  <span className="wgu-seat-role" title={seat.memberRole}>
                                    {seat.memberRole}
                                  </span>
                                )}
                                {singleIdentity && (
                                  <span className="wgu-seat-inline-id">
                                    {seat.memberRole && <span aria-hidden="true">·</span>}
                                    <span title={displayIdentityName(singleIdentity)}>
                                      {displayIdentityName(singleIdentity)}
                                    </span>
                                    <StatusBadge tone={roleBadgeTone(singleIdentity.role)} plain>
                                      {roleLabel(singleIdentity.role)}
                                    </StatusBadge>
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="wgu-seat-metrics">
                            <div className="wgu-seat-metric-main">
                              <strong className="sp-mono" title={formatExactTokens(seat.totals.totalTokens)}>
                                {formatUsageCompactTokens(seat.totals.totalTokens)}
                              </strong>
                              {seat.shareRatio !== null && (
                                <span className="wgu-seat-share sp-mono">
                                  {formatPercent(seat.shareRatio, 0)}
                                </span>
                              )}
                            </div>
                            <div className="wgu-seat-metric-sub sp-mono">
                              <span>
                                {t("written.usage.row.inOut", "入 {in} / 出 {out}", {
                                  in: formatUsageCompactTokens(seat.totals.inputTokens),
                                  out: formatUsageCompactTokens(seat.totals.outputTokens),
                                })}
                              </span>
                              {seat.totals.estimatedCostUsd !== null && (
                                <span>· {formatUsd(seat.totals.estimatedCostUsd, seat.totals.unpricedRequests)}</span>
                              )}
                            </div>
                          </div>

                          <span className={`wgu-seat-chevron${expanded ? " is-open" : ""}`} aria-hidden="true">
                            <Icon name="chevron-down" />
                          </span>
                        </button>

                        <div className="wgu-share-track" aria-hidden="true">
                          <span
                            className="wgu-share-fill"
                            style={{ width: `${sharePct > 0 ? Math.max(2, sharePct) : 0}%` }}
                          />
                        </div>

                        <AnimatedCollapse open={expanded}>
                          <div className="wgu-identities">
                            {seat.identities.map((ident, idx) => {
                              const idName = displayIdentityName(ident);
                              const identTokens = ident.totalTokens ?? 0;
                              const seatShare =
                                seatTotalTokens > 0 && identTokens >= 0
                                  ? Math.min(1, identTokens / seatTotalTokens)
                                  : null;
                              const priceTag = priceBadgeForIdentity(ident);
                              const key = `${ident.identityId ?? "unattributed"}-${ident.role}-${idx}`;

                              return (
                                <div className="wgu-id-row" key={key} data-identity-role={ident.role}>
                                  <div className="wgu-id-head">
                                    <div className="wgu-id-who">
                                      <span className="wgu-id-name" title={idName}>
                                        {idName}
                                      </span>
                                      <StatusBadge tone={roleBadgeTone(ident.role)} plain>
                                        {roleLabel(ident.role)}
                                      </StatusBadge>
                                      <StatusBadge tone={sourceBadgeTone(ident.source)} plain>
                                        {sourceLabel(ident.source)}
                                      </StatusBadge>
                                    </div>
                                    <div className="wgu-id-nums sp-mono">
                                      <strong title={formatExactTokens(ident.totalTokens)}>
                                        {formatUsageCompactTokens(ident.totalTokens)}
                                      </strong>
                                      {isMulti && seatShare !== null && (
                                        <span className="wgu-id-share">
                                          {t("written.usage.row.seatShare", "席位内 {pct}", {
                                            pct: formatPercent(seatShare, 0),
                                          })}
                                        </span>
                                      )}
                                      <span className="wgu-id-cost">
                                        {ident.priceSource === "subscription"
                                          ? `— · ${t("written.usage.priceSrc.subscription", "订阅计费")}`
                                          : ident.estimatedCostUsd !== null
                                            ? `${formatUsd(ident.estimatedCostUsd, ident.unpricedRequests)}${
                                                ident.priceSource === "native"
                                                  ? ` · ${t("written.usage.priceSrc.native", "原生估算")}`
                                                  : ""
                                              }`
                                            : priceTag
                                              ? `— · ${priceTag}`
                                              : "—"}
                                      </span>
                                    </div>
                                  </div>

                                  {isMulti && seatShare !== null && (
                                    <div className="wgu-id-track" aria-hidden="true">
                                      <span
                                        className={`wgu-id-fill is-${ident.role}`}
                                        style={{ width: `${seatShare > 0 ? Math.max(3, seatShare * 100) : 0}%` }}
                                      />
                                    </div>
                                  )}

                                  <div className="wgu-id-detail sp-mono">
                                    <span>
                                      {t("written.usage.row.inOut", "入 {in} / 出 {out}", {
                                        in: formatUsageCompactTokens(ident.inputTokens),
                                        out: formatUsageCompactTokens(ident.outputTokens),
                                      })}
                                    </span>
                                    {ident.cacheReadTokens !== null && ident.cacheReadTokens > 0 && (
                                      <span>
                                        {t("written.usage.row.cacheRead", "缓存读 {v}", {
                                          v: formatUsageCompactTokens(ident.cacheReadTokens),
                                        })}
                                      </span>
                                    )}
                                    {ident.cacheWriteTokens !== null && ident.cacheWriteTokens > 0 && (
                                      <span>
                                        {t("written.usage.row.cacheWrite", "缓存写 {v}", {
                                          v: formatUsageCompactTokens(ident.cacheWriteTokens),
                                        })}
                                      </span>
                                    )}
                                    {ident.reasoningTokens !== null && ident.reasoningTokens > 0 && (
                                      <span>
                                        {t("written.usage.row.reasoning", "思考 {v}", {
                                          v: formatUsageCompactTokens(ident.reasoningTokens),
                                        })}
                                      </span>
                                    )}
                                    <span>
                                      {t("written.usage.kpi.turns", "{count} 次回合/请求", {
                                        count: ident.requests.toLocaleString(),
                                      })}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </AnimatedCollapse>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : (
              <EmptyState
                inline
                title={t("written.usage.emptyTitle", "所选时段暂无 Token 消耗记录")}
                text={t(
                  "written.usage.emptyText",
                  "成员完成对话回合或经由万径通 发起模型请求后，将在此按席位与实际执行身份汇总展示。",
                )}
              />
            )}

            {footnoteCodes.length > 0 && (
              <ul className="wgu-footnotes">
                {footnoteCodes.map((code) => (
                  <li key={code}>{coverageNoteCopy(code)}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </LightDialog>
  );
}
