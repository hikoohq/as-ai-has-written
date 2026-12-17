import type { SecretarySoulSummary } from "@hikoo-core/ai-law-contracts";
import { t } from "./i18n.js";

/**
 * Renders the local secretary card's SOUL.md persona & guidelines preview,
 * reusing shared `.market-card-soul*` styles from `@hikoo-core/ai-weaver-ui/styles/market.css`.
 */
export function SecretarySoulPreview({ soul }: { soul?: SecretarySoulSummary }) {
  if (!soul) return null;
  const visibleGuidelines = soul.guidelines.slice(0, 3);
  return (
    <div
      className="market-card-soul wsc-card-soul"
      data-secretary-soul-summary=""
      aria-label={t("written.sec.soulSummaryAria", "秘书人格与工作准则摘要")}
    >
      <div className="wsc-card-soul-head">
        <span className="wsc-card-soul-eyebrow">SOUL</span>
        {soul.title && (
          <strong className="market-card-soul-title" title={soul.title}>
            {soul.title}
          </strong>
        )}
      </div>
      {soul.persona && <p className="market-card-soul-persona">{soul.persona}</p>}
      {visibleGuidelines.length > 0 && (
        <div className="market-card-soul-tags">
          {visibleGuidelines.map((item, idx) => (
            <span key={idx} className="market-card-soul-tag" title={item}>
              {item}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
