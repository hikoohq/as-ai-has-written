import { memo } from "react";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { PaperTooltip, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import {
  formatMemberQuotaPill,
  formatQuotaAlertSummary,
  isQuotaAlertState,
  isQuotaAuthError,
} from "./quota-alert-model.js";

export * from "./quota-alert-model.js";

export interface QuotaAlertPillProps {
  quota?: UnifiedQuotaSnapshot | null;
  /** Untrimmed provider/account snapshot; hover tooltip expands every bucket with active ones pinned. */
  fullSnapshot?: UnifiedQuotaSnapshot | null;
  compact?: boolean;
  /** When true, also renders a neutral remaining-quota pill in `ok` state (returns null if engine has no quota data). */
  alwaysShow?: boolean;
  className?: string;
}

/**
 * Quota pill:
 * - Default (`alwaysShow=false`): renders on `low` / `exhausted` / `errorKind="auth"`, zero footprint otherwise.
 * - Persistent (`alwaysShow=true`): shows remaining quota (`剩 82%` / balance) in `ok` state and highlights on `low` / `exhausted` / `auth`; zero footprint when engine reports no quota.
 */
export const QuotaAlertPill = memo(function QuotaAlertPill({
  quota,
  fullSnapshot,
  compact = false,
  alwaysShow = false,
  className = "",
}: QuotaAlertPillProps) {
  useUiLocale();
  if (alwaysShow || isQuotaAuthError(quota)) {
    const pill = formatMemberQuotaPill(quota, fullSnapshot);
    if (!pill) return null;
    const label = compact ? pill.compactLabel : pill.shortLabel;
    const isAlert = pill.level === "low" || pill.level === "exhausted" || pill.level === "auth";
    return (
      <PaperTooltip label={pill.tooltip}>
        <span
          className={`written-quota-alert-pill${className ? ` ${className}` : ""}`}
          data-level={pill.level}
          data-compact={compact ? "true" : undefined}
          data-quota-persistent={alwaysShow ? "true" : undefined}
          role={isAlert ? "status" : undefined}
        >
          {isAlert && <span className="written-quota-alert-dot" aria-hidden="true" />}
          <span className="written-quota-alert-text">{label}</span>
        </span>
      </PaperTooltip>
    );
  }
  if (!isQuotaAlertState(quota)) return null;
  const { shortLabel, compactLabel, tooltip } = formatQuotaAlertSummary(quota, fullSnapshot);
  const label = compact ? compactLabel : shortLabel;
  return (
    <PaperTooltip label={tooltip}>
      <span
        className={`written-quota-alert-pill${className ? ` ${className}` : ""}`}
        data-level={quota.state}
        data-compact={compact ? "true" : undefined}
        role="status"
      >
        <span className="written-quota-alert-dot" aria-hidden="true" />
        <span className="written-quota-alert-text">{label}</span>
      </span>
    </PaperTooltip>
  );
});
