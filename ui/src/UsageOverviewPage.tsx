import { useEffect, useMemo, useRef, useState } from "react";
import {
  UsageDashboard,
  useUiBridge,
  useUiLocale,
  type UnifiedUsageFilters,
  type UnifiedUsageLedgerResult,
  type UnifiedUsageNativeMeta,
  type UnifiedUsageRange,
  type UnifiedUsageSummary,
  type UsageDashboardDataSource,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface UsageFocusRequest {
  workspaceId?: string;
  range?: UnifiedUsageRange;
  seq: number;
}

export interface UsageJumpDedupe {
  key: string;
  at: number;
}

export interface UsageOverviewPageProps {
  active: boolean;
  focusRequest?: UsageFocusRequest | null;
  onStatus: (text: string, error?: boolean) => void;
}

export function parseUsageRangeFromAction(action?: string): UnifiedUsageRange | undefined {
  const match = action?.trim().match(/^range:(today|24h|7d|30d|90d)$/);
  return match ? (match[1] as UnifiedUsageRange) : undefined;
}

export function resolveNextUsageFocus(
  payload: { workspaceId?: string; action?: string },
  prevDedupe: UsageJumpDedupe | null,
  now: number,
  nextSeq: () => number,
): { focus: UsageFocusRequest | null; dedupe: UsageJumpDedupe } {
  const targetWorkspaceId = payload.workspaceId?.trim() || undefined;
  const targetRange = parseUsageRangeFromAction(payload.action);
  const key = `${targetWorkspaceId ?? ""}|${targetRange ?? ""}`;
  if (prevDedupe && prevDedupe.key === key && now - prevDedupe.at <= 600) {
    return { focus: null, dedupe: prevDedupe };
  }
  return {
    focus: {
      ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
      ...(targetRange ? { range: targetRange } : {}),
      seq: nextSeq(),
    },
    dedupe: { key, at: now },
  };
}

export function UsageOverviewPage({
  active,
  focusRequest,
  onStatus,
}: UsageOverviewPageProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [refreshSeq, setRefreshSeq] = useState(0);
  const wasActiveRef = useRef(active);
  const lastFocusSeqRef = useRef(focusRequest?.seq ?? 0);

  useEffect(() => {
    const prevActive = wasActiveRef.current;
    wasActiveRef.current = active;
    const focusSeq = focusRequest?.seq ?? 0;
    const focusChanged = focusSeq !== lastFocusSeqRef.current;
    lastFocusSeqRef.current = focusSeq;
    if (!prevActive && active && !focusChanged) {
      setRefreshSeq((n) => n + 1);
    }
  }, [active, focusRequest?.seq]);

  const dataSource = useMemo<UsageDashboardDataSource<UnifiedUsageSummary>>(
    () => ({
      fetchSummary: async (query) => {
        if (!bridge) throw new Error(t("written.usage.page.noBridge", "宿主通信桥未就绪。"));
        return bridge.invoke<UnifiedUsageSummary>("usage.unified.summary", { ...query });
      },
      fetchLedger: async (query) => {
        if (!bridge) throw new Error(t("written.usage.page.noBridge", "宿主通信桥未就绪。"));
        return bridge.invoke<UnifiedUsageLedgerResult>("usage.unified.ledger", { ...query });
      },
      refreshNative: async () => {
        if (!bridge) return undefined;
        return bridge.invoke<UnifiedUsageNativeMeta>("usage.unified.refresh", {});
      },
    }),
    [bridge],
  );

  const initialFilters = useMemo<UnifiedUsageFilters | undefined>(
    () => (focusRequest?.workspaceId ? { workspaceId: focusRequest.workspaceId } : undefined),
    [focusRequest?.workspaceId],
  );

  const initialRange: UnifiedUsageRange = focusRequest?.range ?? (focusRequest?.workspaceId ? "90d" : "7d");
  const initialGroupBy = focusRequest?.workspaceId ? "member" : "workspace";

  return (
    <div className="paper-scroll-body written-usage-page" data-section="usage" data-testid="written-usage-page">
      <div className="written-usage-inner">
        <header className="written-usage-header">
          <div className="written-usage-header-copy">
            <h1 className="written-usage-title">
              {t("written.usage.page.title", "全站用量总账")}
            </h1>
            <p className="written-usage-subtitle">
              {t(
                "written.usage.page.subtitle",
                "汇总万径通网关、官方账号池与本机原生 CLI 的全站 Token 消耗，支持按项目组 × 成员 / 身份 / 账号 / 引擎 / 模型交叉筛选与明细下钻；卸载万径通仍完整可用。",
              )}
            </p>
          </div>
        </header>

        <UsageDashboard
          perspective="global"
          dataSource={dataSource}
          initialSource="all"
          initialRange={initialRange}
          initialGroupBy={initialGroupBy}
          initialFilters={initialFilters}
          jumpSeq={focusRequest?.seq ?? 0}
          refreshSeq={refreshSeq}
          onStatus={onStatus}
        />
      </div>
    </div>
  );
}
