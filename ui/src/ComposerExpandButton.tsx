import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface ComposerExpandButtonProps {
  expanded: boolean;
  onToggle: () => void;
  controlsId?: string;
  disabled?: boolean;
}

/**
 * Compact up-arrow button that expands a fixed 4-line chat composer to a taller
 * editing view and flips vertically into a down-arrow to collapse back.
 */
export function ComposerExpandButton({
  expanded,
  onToggle,
  controlsId,
  disabled = false,
}: ComposerExpandButtonProps) {
  useUiLocale();
  const label = expanded
    ? t("written.composer.collapseInput", "收起输入框")
    : t("written.composer.expandInput", "放大输入框");

  return (
    <button
      type="button"
      className={`written-composer-expand-btn${expanded ? " is-expanded" : ""}`}
      aria-expanded={expanded}
      aria-controls={controlsId}
      aria-label={label}
      title={label}
      disabled={disabled}
      data-composer-expand="true"
      data-expanded={expanded ? "true" : "false"}
      onClick={onToggle}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" className="written-composer-expand-icon">
        <path d="M8 12.5V3.5" vectorEffect="non-scaling-stroke" />
        <path d="M4.5 7L8 3.5L11.5 7" vectorEffect="non-scaling-stroke" />
      </svg>
    </button>
  );
}
