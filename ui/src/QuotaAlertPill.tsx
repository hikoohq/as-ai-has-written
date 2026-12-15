import { memo } from "react";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { PaperTooltip, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import {
  formatQuotaAlertSummary,
  isQuotaAlertState,
} from "./quota-alert-model.js";

export * from "./quota-alert-model.js";

export interface QuotaAlertPillProps {
  quota?: UnifiedQuotaSnapshot | null;
  compact?: boolean;
  className?: string;
}

/** Restrained quota alert pill: renders strictly on `low` / `exhausted`, zero footprint otherwise. */
export const QuotaAlertPill = memo(function QuotaAlertPill({
  quota,
  compact = false,
  className = "",
}: QuotaAlertPillProps) {
  useUiLocale();
  if (!isQuotaAlertState(quota)) return null;
  const { shortLabel, compactLabel, tooltip } = formatQuotaAlertSummary(quota);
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
