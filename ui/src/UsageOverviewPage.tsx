import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type QuotaGetResult,
  type QuotaListResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import {
  hasVisibleQuota,
  QuotaInlineBadge,
  quotaToDisplaySnapshot,
  UsageDashboard,
  useAutoQuotaRefresh,
  useUiBridge,
  useUiLocale,
  type AutoQuotaRefreshTarget,
  type UnifiedUsageFilters,
  type UnifiedUsageLedgerResult,
  type UnifiedUsageNativeMeta,
  type UnifiedUsageRange,
  type UnifiedUsageRow,
  type UnifiedUsageSummary,
  type UsageDashboardDataSource,
  type UsageDimensionGroupBy,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  collectUsageOverviewAutoQuotaTargets,
  resolveUsageRowQuotaSnapshot,
  type UsageQuotaAccountSummary,
} from "./quota-auto-refresh.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";

export interface UsageFocusRequest {
  workspaceId?: string;
  secretaryId?: string;
  range?: UnifiedUsageRange;
  seq: number;
}

export interface UsageJumpDedupe {
  key: string;
  scoped: boolean;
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

const BARE_USAGE_ACTIVATION_GRACE_MS = 1200;

export function resolveNextUsageFocus(
  payload: { workspaceId?: string; secretaryId?: string; action?: string },
  prevDedupe: UsageJumpDedupe | null,
  now: number,
  nextSeq: () => number,
): { focus: UsageFocusRequest | null; dedupe: UsageJumpDedupe } {
  const targetWorkspaceId = payload.workspaceId?.trim() || undefined;
  const targetSecretaryId = payload.secretaryId?.trim() || undefined;
  const targetRange = parseUsageRangeFromAction(payload.action);
  const scoped = Boolean(targetWorkspaceId || targetSecretaryId || targetRange);
  const key = `${targetWorkspaceId ?? ""}|${targetSecretaryId ?? ""}|${targetRange ?? ""}`;
  if (prevDedupe && prevDedupe.key === key && now - prevDedupe.at <= 600) {
    return { focus: null, dedupe: prevDedupe };
  }
  // Bare shell activation arriving shortly after a scoped deep-link must preserve the active scope.
  if (!scoped && prevDedupe?.scoped && now - prevDedupe.at <= BARE_USAGE_ACTIVATION_GRACE_MS) {
    return { focus: null, dedupe: prevDedupe };
  }
  return {
    focus: {
      ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
      ...(targetSecretaryId ? { secretaryId: targetSecretaryId } : {}),
      ...(targetRange ? { range: targetRange } : {}),
      seq: nextSeq(),
    },
    dedupe: { key, scoped, at: now },
  };
}

export function UsageOverviewPage({
  active,
  focusRequest,
  onStatus,
}: UsageOverviewPageProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const { quotaMap, adapterCapabilities, identities, mergeQuotaSnapshots } = useWrittenIdentityContext();
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [accounts, setAccounts] = useState<UsageQuotaAccountSummary[]>([]);
  const [summary, setSummary] = useState<UnifiedUsageSummary | null>(null);
  const mountedRef = useRef(true);
  const wasActiveRef = useRef(active);
  const lastFocusSeqRef = useRef(focusRequest?.seq ?? 0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  useEffect(() => {
    if (!active || !bridge) return;
    let alive = true;
    void bridge
      .invoke<{ accounts?: UsageQuotaAccountSummary[] }>("usage.quotaAccounts", {})
      .then((res) => {
        if (!alive) return;
        const list = res?.accounts ?? [];
        setAccounts(list);
        const snaps = list
          .map((acc) => acc.quota)
          .filter((s): s is UnifiedQuotaSnapshot => Boolean(s));
        if (snaps.length > 0) mergeQuotaSnapshots?.(snaps);
      })
      .catch(() => undefined);
    void bridge
      .invoke<QuotaListResult>("quota.list", {})
      .then((res) => {
        if (!alive || !res?.items?.length) return;
        mergeQuotaSnapshots?.(res.items);
      })
      .catch(() => undefined);
    void bridge
      .invoke<QuotaListResult>("quota.list", { scope: "gateway" })
      .then((res) => {
        if (!alive || !res?.items?.length) return;
        mergeQuotaSnapshots?.(res.items);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [active, bridge, mergeQuotaSnapshots]);

  const accountsById = useMemo(() => {
    const map = new Map<string, UsageQuotaAccountSummary>();
    for (const acc of accounts) map.set(acc.id, acc);
    return map;
  }, [accounts]);

  const harnessIdByTargetId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of identities ?? []) {
      const targetId = item.targetId?.trim();
      const harnessId = item.harnessId?.trim() || item.ref?.harness?.trim();
      if (targetId && harnessId && !map.has(targetId)) {
        map.set(targetId, harnessId);
      }
    }
    return map;
  }, [identities]);

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge) return [];
    const descriptors = collectUsageOverviewAutoQuotaTargets({
      accounts,
      identities,
      quotaMap,
      adapterCapabilities,
      summaryRows: summary?.rows,
    });
    return descriptors.map((desc) => ({
      key: desc.key,
      tier: desc.tier,
      checkedAt: desc.checkedAt,
      resetsAt: desc.resetsAt,
      refresh: async () => {
        const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
          scope: desc.scope,
          scopeId: desc.scopeId,
          ...(desc.bucket ? { bucket: desc.bucket } : {}),
          auto: true,
        });
        const snap = res?.snapshot ?? null;
        if (mountedRef.current && snap) {
          mergeQuotaSnapshots?.([snap]);
          if (desc.scope === "account") {
            setAccounts((prev) =>
              prev.some((acc) => acc.id === desc.scopeId && (acc.quota?.checkedAt !== snap.checkedAt || acc.quota?.state !== snap.state))
                ? prev.map((acc) => (acc.id === desc.scopeId ? { ...acc, quota: snap } : acc))
                : prev,
            );
          }
        }
        return snap?.checkedAt ?? null;
      },
    }));
  }, [accounts, adapterCapabilities, bridge, identities, mergeQuotaSnapshots, quotaMap, summary?.rows]);

  useAutoQuotaRefresh({
    active,
    targets: autoQuotaTargets,
  });

  const renderRowExtra = useCallback(
    (row: UnifiedUsageRow, ctx: { groupBy: UsageDimensionGroupBy }) => {
      const snap = resolveUsageRowQuotaSnapshot({
        row,
        groupBy: ctx.groupBy,
        quotaMap,
        accountsById,
        harnessIdByTargetId,
      });
      if (!hasVisibleQuota(snap)) return null;
      return (
        <QuotaInlineBadge
          mode="single"
          snapshot={quotaToDisplaySnapshot(snap)}
          hideWhenEmpty
          hoverSummaryTitle={row.label}
        />
      );
    },
    [accountsById, harnessIdByTargetId, quotaMap],
  );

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

  const initialFilters = useMemo<UnifiedUsageFilters | undefined>(() => {
    if (!focusRequest?.workspaceId && !focusRequest?.secretaryId) return undefined;
    return {
      ...(focusRequest.workspaceId ? { workspaceId: focusRequest.workspaceId } : {}),
      ...(focusRequest.secretaryId ? { secretaryId: focusRequest.secretaryId } : {}),
    };
  }, [focusRequest?.workspaceId, focusRequest?.secretaryId]);

  const initialRange: UnifiedUsageRange =
    focusRequest?.range ?? (focusRequest?.workspaceId || focusRequest?.secretaryId ? "90d" : "7d");
  const initialGroupBy: UsageDimensionGroupBy = focusRequest?.workspaceId
    ? "member"
    : focusRequest?.secretaryId
      ? "secretary"
      : "workspace";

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
                "汇总网关、官方账号池与本机原生 CLI 的全站 Token、等效 API 费用与 5h/7d 周期额度消耗，支持多维交叉筛选与明细下钻；卸载网关仍按内置参考价完整可用。",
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
          renderRowExtra={renderRowExtra}
          onSummaryLoaded={setSummary}
          onStatus={onStatus}
        />
      </div>
    </div>
  );
}
