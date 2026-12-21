import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  EmptyState,
  LightDialog,
  Notice,
  PaperSegmented,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  coverageNoteCopy,
  UsageIdentityRowCard,
  UsageKpiCards,
  UsageQuotaConsumptionStrip,
} from "./GroupUsageDrawer.js";
import { t } from "./i18n.js";
import {
  Icon,
  type SecretaryUsageRange,
  type SecretaryUsageResponse,
} from "./types.js";
import { formatWrittenError, WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";

export interface SecretaryUsageDrawerProps {
  open: boolean;
  secretaryId: string;
  secretaryName: string;
  onClose: () => void;
  onSummaryLoaded?: (summary: SecretaryUsageResponse) => void;
  onStatus?: (text: string, error?: boolean) => void;
}

export function SecretaryUsageBody({ scopedData }: { scopedData: SecretaryUsageResponse }) {
  const { currentSession, cumulative } = scopedData;
  const hasCurrent = (currentSession.totals.totalTokens ?? 0) > 0 || currentSession.totals.requests > 0;
  const hasCumulative = (cumulative.totals.totalTokens ?? 0) > 0 || cumulative.totals.requests > 0;
  const cumulativeTotalTokens = cumulative.totals.totalTokens ?? 0;
  const footnoteCodes = scopedData.coverageNotes.filter((code) => code !== "gateway_offline_degraded");

  return (
    <>
      {(scopedData.dataMode === "local-only" || !scopedData.gatewayAvailable) && (
        <Notice
          tone="info"
          title={t("written.usage.degradedTitle", "网关未在线")}
          text={coverageNoteCopy("gateway_offline_degraded")}
        />
      )}

      <section
        className="wgu-session-panel"
        aria-label={t("written.sec.usage.currentHeading", "本次会话")}
        data-testid="secretary-usage-current"
      >
        <div className="wgu-section-head">
          <h3 className="wgu-section-title">{t("written.sec.usage.currentHeading", "本次会话")}</h3>
          {scopedData.currentSessionRecordId && (
            <span className="sp-meta sp-mono">
              {scopedData.currentSessionRecordId.slice(0, 8)}
            </span>
          )}
        </div>
        {hasCurrent ? (
          <>
            <UsageKpiCards totals={currentSession.totals} testId="secretary-usage-current-kpis" />
            <UsageQuotaConsumptionStrip
              quotaConsumption={currentSession.quotaConsumption}
              testId="secretary-usage-current-quota"
            />
          </>
        ) : (
          <p className="wgu-session-empty">
            {scopedData.currentSessionRecordId
              ? t(
                  "written.sec.usage.currentEmpty",
                  "当前会话尚无已落盘的 Token 消耗记录；发送消息并完成回合后将实时统计。",
                )
              : t(
                  "written.sec.usage.noActiveSession",
                  "尚未启动活跃会话，下方仍可查看该秘书的累计用量。",
                )}
          </p>
        )}
      </section>

      <section
        className="wgu-section"
        aria-label={t("written.sec.usage.cumulativeHeading", "累计统计")}
        data-testid="secretary-usage-cumulative"
      >
        <div className="wgu-section-head">
          <h3 className="wgu-section-title">{t("written.sec.usage.cumulativeHeading", "累计统计")}</h3>
        </div>

        <UsageKpiCards totals={cumulative.totals} testId="secretary-usage-cumulative-kpis" />
        <UsageQuotaConsumptionStrip
          quotaConsumption={cumulative.quotaConsumption}
          testId="secretary-usage-cumulative-quota"
        />

        {hasCumulative && cumulative.identities.length > 0 ? (
          <div className="wgu-section" data-testid="secretary-usage-identities">
            <div className="wgu-section-head">
              <h4 className="wgu-section-title">{t("written.sec.usage.identitiesHeading", "主备身份执行明细")}</h4>
              <span className="sp-meta sp-mono">
                {t("written.sec.usage.identitiesCount", "{count} 个身份", {
                  count: cumulative.identities.length,
                })}
              </span>
            </div>
            <div className="wgu-seats">
              {cumulative.identities.map((ident, idx) => (
                <UsageIdentityRowCard
                  key={`${ident.identityId ?? "unattributed"}-${ident.role}-${idx}`}
                  item={ident}
                  totalTokensScope={cumulativeTotalTokens}
                  showShare={cumulative.identities.length >= 2}
                />
              ))}
            </div>
          </div>
        ) : (
          <EmptyState
            inline
            title={t("written.sec.usage.emptyTitle", "所选时段暂无秘书用量记录")}
            text={t(
              "written.sec.usage.emptyText",
              "与秘书完成私聊回合后，将在此汇总 Token、5h/7d 额度消耗与等效 API 费用。",
            )}
          />
        )}
      </section>

      {footnoteCodes.length > 0 && (
        <ul className="wgu-footnotes">
          {footnoteCodes.map((code) => (
            <li key={code}>{coverageNoteCopy(code)}</li>
          ))}
        </ul>
      )}
    </>
  );
}

export function SecretaryUsageDrawer({
  open,
  secretaryId,
  secretaryName,
  onClose,
  onSummaryLoaded,
  onStatus,
}: SecretaryUsageDrawerProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [range, setRange] = useState<SecretaryUsageRange>("all");
  const [data, setData] = useState<SecretaryUsageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const reqSeqRef = useRef(0);
  const dataRef = useRef<SecretaryUsageResponse | null>(null);
  dataRef.current = data;
  const onSummaryLoadedRef = useRef(onSummaryLoaded);
  onSummaryLoadedRef.current = onSummaryLoaded;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const rangeOptions = useMemo<ReadonlyArray<{ value: SecretaryUsageRange; label: string }>>(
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
  }, [secretaryId]);

  const loadUsage = useCallback(
    async (targetRange: SecretaryUsageRange) => {
      if (!bridge || !secretaryId) return;
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await bridge.invoke<SecretaryUsageResponse>("secretary.usage.get", {
          secretaryId,
          range: targetRange,
        });
        if (seq !== reqSeqRef.current) return;
        setData(res);
        if (targetRange === "all") onSummaryLoadedRef.current?.(res);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        const msg = formatWrittenError(err);
        const hasVisibleData = Boolean(
          dataRef.current && dataRef.current.secretaryId === secretaryId && dataRef.current.range === targetRange,
        );
        if (hasVisibleData) {
          toast.push({ tone: "error", text: msg });
        } else {
          setError(err);
        }
        onStatusRef.current?.(msg, true);
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [bridge, secretaryId, toast],
  );

  useEffect(() => {
    if (!open) return;
    void loadUsage(range);
    return () => {
      reqSeqRef.current += 1;
    };
  }, [open, range, loadUsage]);

  const handleOpenGlobalUsage = useCallback(() => {
    if (!bridge) return;
    const targetRange = range === "all" ? "90d" : range;
    void bridge
      .invoke("shell.navigate", {
        pageId: "written-usage",
        section: "usage",
        secretaryId,
        action: `range:${targetRange}`,
      })
      .then(() => onClose())
      .catch((err) => {
        onStatus?.(formatWrittenError(err), true);
      });
  }, [bridge, secretaryId, range, onClose, onStatus]);

  const scopedData = data && data.secretaryId === secretaryId && data.range === range ? data : null;

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="lg"
      className="wgu-dialog"
      eyebrow={t("written.sec.usage.eyebrow", "秘书私聊用量统计")}
      title={t("written.sec.usage.title", "{name} · Token 与额度用量", { name: secretaryName })}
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
              disabled={!bridge}
              title={t("written.sec.usage.openGlobalTitle", "前往「用量」查看该秘书趋势、热力图与脱敏明细")}
              onClick={handleOpenGlobalUsage}
            >
              <Icon name="external" />
              <span>{t("written.usage.openGlobal", "前往「用量」查看")}</span>
            </Button>
            <Button size="small" onClick={onClose}>
              {t("written.usage.close", "关闭")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="wgu-root" data-testid="secretary-usage-drawer">
        <div className="wgu-toolbar">
          <PaperSegmented<SecretaryUsageRange>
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
              data-action="refresh-secretary-usage"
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
            title={t("written.sec.usage.loadFailed", "加载秘书用量统计失败")}
            overrides={WRITTEN_ERROR_OVERRIDES}
            onRetry={() => void loadUsage(range)}
          />
        )}

        {loading && !scopedData && (
          <div className="wgu-loading sp-meta">{t("written.sec.usage.loading", "正在加载秘书用量统计…")}</div>
        )}

        {scopedData && <SecretaryUsageBody scopedData={scopedData} />}
      </div>
    </LightDialog>
  );
}
