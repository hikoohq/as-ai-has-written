import { useId, type ReactNode } from "react";
import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface AdvancedConfigDisclosureProps {
  open: boolean;
  onToggle: (next: boolean) => void;
  summary?: string;
  children: ReactNode;
}

export function AdvancedConfigDisclosure({
  open,
  onToggle,
  summary,
  children,
}: AdvancedConfigDisclosureProps) {
  useUiLocale();
  const panelId = useId();

  return (
    <div className="written-adv-fold">
      <button
        type="button"
        className="written-adv-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onToggle(!open)}
      >
        <span className="written-adv-title">{t("written.form.advancedOptional", "高级配置（可选）")}</span>
        {summary && <span className="written-adv-summary">{summary}</span>}
        <svg className="written-adv-chevron" viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <div
        id={panelId}
        className="written-adv-body"
        data-open={open ? "true" : "false"}
        hidden={!open}
      >
        <div className="written-adv-content">{children}</div>
      </div>
    </div>
  );
}
