import { useCallback, useState } from "react";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { PaperTooltip, PopoverPortal, useAnchoredPopover, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { formatQuotaTelemetrySnippet } from "./QuotaAlertPill.js";
import type { HarnessSessionMetrics } from "./types.js";

export interface MemberTelemetryChipProps {
  metrics?: HarnessSessionMetrics;
  quota?: UnifiedQuotaSnapshot | null;
  /** Untrimmed provider/account snapshot; hover tooltip expands every bucket with active ones pinned. */
  fullSnapshot?: UnifiedQuotaSnapshot | null;
  variant?: "compact" | "header";
  /** When a dedicated QuotaAlertPill is adjacent, suppress duplicate inline low/exhausted text in header chip while keeping tooltip partition. */
  hideInlineAlertQuota?: boolean;
}

type TelemetryTone = "normal" | "warn" | "error";

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(tokens));
}

function formatCompactSpeed(rate: number): string {
  return rate >= 10 ? String(Math.round(rate)) : rate.toFixed(1).replace(/\.0$/, "");
}

function formatPreciseSpeed(rate: number): string {
  return rate.toFixed(1).replace(/\.0$/, "");
}

export function MemberTelemetryChip({
  metrics,
  quota,
  fullSnapshot,
  variant = "compact",
  hideInlineAlertQuota = false,
}: MemberTelemetryChipProps) {
  useUiLocale();
  const isHeader = variant === "header";
  const [tapTipOpen, setTapTipOpen] = useState(false);
  const closeTapTip = useCallback(() => setTapTipOpen(false), []);
  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    isHeader && tapTipOpen,
    closeTapTip,
    { align: "start", offset: 6, matchWidth: false },
  );

  const pct =
    metrics && typeof metrics.contextPercent === "number" && Number.isFinite(metrics.contextPercent)
      ? Math.max(0, Math.min(100, Math.round(metrics.contextPercent)))
      : undefined;
  const used =
    metrics &&
    typeof metrics.contextUsedTokens === "number" &&
    Number.isFinite(metrics.contextUsedTokens) &&
    metrics.contextUsedTokens >= 0
      ? Math.trunc(metrics.contextUsedTokens)
      : undefined;
  const win =
    metrics &&
    typeof metrics.contextWindowTokens === "number" &&
    Number.isFinite(metrics.contextWindowTokens) &&
    metrics.contextWindowTokens > 0
      ? Math.trunc(metrics.contextWindowTokens)
      : undefined;
  const rate =
    metrics &&
    typeof metrics.tokensPerSec === "number" &&
    Number.isFinite(metrics.tokensPerSec) &&
    metrics.tokensPerSec >= 0.1
      ? metrics.tokensPerSec
      : undefined;

  const hasContext = pct !== undefined || (used !== undefined && used > 0);
  const hasMetrics = hasContext || rate !== undefined;

  const quotaSnippet = formatQuotaTelemetrySnippet(quota, fullSnapshot);
  const showInlineQuota =
    isHeader &&
    Boolean(quotaSnippet) &&
    !(hideInlineAlertQuota && (quota?.state === "low" || quota?.state === "exhausted"));

  // 264px compact sidebar strictly keeps ZERO extra inline footprint when no live metrics exist.
  if (!hasMetrics && !showInlineQuota) return null;

  const metricsTone: TelemetryTone =
    pct !== undefined && pct >= 90 ? "error" : pct !== undefined && pct >= 80 ? "warn" : "normal";
  const tone: TelemetryTone =
    metricsTone === "error" || (showInlineQuota && quotaSnippet?.tone === "error")
      ? "error"
      : metricsTone === "warn" || (showInlineQuota && quotaSnippet?.tone === "warn")
        ? "warn"
        : "normal";

  const usedText = used !== undefined ? formatCompactTokens(used) : undefined;
  const winText = win !== undefined ? formatCompactTokens(win) : undefined;

  let ctxPctLabel: string | null = null;
  let ctxDetailLabel: string | null = null;
  if (pct !== undefined) {
    ctxPctLabel = t("written.metrics.ctxPct", "上下文 {pct}%", { pct });
    if (isHeader && usedText && winText) {
      ctxDetailLabel = `\u00a0(${usedText}/${winText})`;
    }
  } else if (usedText) {
    ctxPctLabel = t("written.metrics.ctxUsed", "上下文 {used}", { used: usedText });
  }

  const speedLabel =
    rate !== undefined
      ? t("written.metrics.speed", "{rate} tok/s", {
          rate: isHeader ? formatPreciseSpeed(rate) : formatCompactSpeed(rate),
        })
      : null;

  const tipParts: string[] = [];
  if (pct !== undefined && usedText && winText) {
    tipParts.push(
      t("written.metrics.tipCtxDetail", "上下文 {pct}%（{used} / {window} tokens）", {
        pct,
        used: usedText,
        window: winText,
      }),
    );
  } else if (pct !== undefined) {
    tipParts.push(t("written.metrics.tipCtxPct", "上下文 {pct}%", { pct }));
  } else if (usedText) {
    tipParts.push(t("written.metrics.tipCtxUsed", "上下文 {used} tokens", { used: usedText }));
  }
  if (pct !== undefined && pct >= 90) {
    tipParts.push(t("written.metrics.tipNearLimit", "接近上限，建议换代"));
  }
  if (rate !== undefined && metrics) {
    const precise = formatPreciseSpeed(rate);
    if (metrics.speedBasis === "stream" || metrics.speedBasis === "turn") {
      const basis =
        metrics.speedBasis === "stream"
          ? t("written.metrics.basisStream", "流式生成")
          : t("written.metrics.basisTurn", "单步均值");
      tipParts.push(t("written.metrics.tipSpeedBasis", "速度 {rate} tok/s（{basis}）", { rate: precise, basis }));
    } else {
      tipParts.push(t("written.metrics.tipSpeed", "速度 {rate} tok/s", { rate: precise }));
    }
  }
  if (metrics?.model?.trim()) {
    tipParts.push(t("written.metrics.tipModel", "模型 {model}", { model: metrics.model.trim() }));
  }

  const tooltipLabel = [tipParts.join(" · "), quotaSnippet?.tooltip].filter(Boolean).join(" | ");

  const chipBody = (
    <>
      {ctxPctLabel && (
        <span className="written-telemetry-ctx">
          <span className="written-telemetry-ctx-pct">{ctxPctLabel}</span>
          {ctxDetailLabel && <span className="written-telemetry-ctx-detail">{ctxDetailLabel}</span>}
        </span>
      )}
      {ctxPctLabel && speedLabel && (
        <span className="written-telemetry-sep written-telemetry-sep--speed" aria-hidden="true">
          ·
        </span>
      )}
      {speedLabel && <span className="written-telemetry-speed">{speedLabel}</span>}
      {showInlineQuota && quotaSnippet && (
        <>
          {(ctxPctLabel || speedLabel) && (
            <span className="written-telemetry-sep written-telemetry-sep--quota" aria-hidden="true">
              ·
            </span>
          )}
          <span className="written-telemetry-quota">
            <span className="written-telemetry-quota-label">{quotaSnippet.inlineLabel}</span>
            <span className="written-telemetry-quota-val" data-qtone={quotaSnippet.tone}>
              {quotaSnippet.inlineValue}
            </span>
          </span>
        </>
      )}
    </>
  );

  if (isHeader) {
    return (
      <PaperTooltip
        label={tapTipOpen ? "" : tooltipLabel}
        placement="bottom"
        className="written-ctx-metrics-tip"
      >
        <button
          ref={anchorRef}
          type="button"
          className="written-telemetry-chip written-telemetry-chip--header"
          data-telemetry-variant={variant}
          data-tone={tone}
          aria-label={tooltipLabel}
          aria-expanded={tapTipOpen}
          title=""
          onClick={() => {
            if (!tooltipLabel) return;
            setTapTipOpen((prev) => !prev);
          }}
        >
          {chipBody}
        </button>
        {tapTipOpen && tooltipLabel && (
          <PopoverPortal>
            <div ref={popoverRef} role="tooltip" className="sp-tooltip written-telemetry-tap-tip">
              {tooltipLabel}
            </div>
          </PopoverPortal>
        )}
      </PaperTooltip>
    );
  }

  return (
    <PaperTooltip
      label={tooltipLabel}
      placement="top"
      className="written-mcompact-metrics-tip"
    >
      <span
        className="written-mcompact-metrics written-telemetry-chip written-telemetry-chip--compact"
        data-telemetry-variant={variant}
        data-tone={tone}
        aria-label={tooltipLabel}
        title=""
      >
        {chipBody}
      </span>
    </PaperTooltip>
  );
}
