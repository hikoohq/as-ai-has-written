import { useEffect } from "react";
import { dialogStack } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { SlashCommandSpec } from "./slash-commands.js";

export interface SlashMenuItem extends SlashCommandSpec {
  readonly tier?: "hikoo" | "allowed" | "confirm";
  readonly cached?: boolean;
  readonly badge?: string;
}

export interface SlashMenuSection {
  readonly id: string;
  readonly title: string;
  readonly items: readonly SlashMenuItem[];
}

export interface SlashCommandMenuProps {
  items?: readonly SlashCommandSpec[];
  sections?: readonly SlashMenuSection[];
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (command: SlashMenuItem) => void;
}

export function SlashCommandMenu({
  items,
  sections,
  activeIndex,
  onHover,
  onSelect,
}: SlashCommandMenuProps) {
  const nonEmptySections = sections?.filter((section) => section.items.length > 0) ?? [];
  const hasVisibleMenu = nonEmptySections.length > 0 || Boolean(items && items.length > 0);

  useEffect(() => {
    if (!hasVisibleMenu) return;
    return dialogStack.registerOverlay();
  }, [hasVisibleMenu]);
  const renderItem = (item: SlashMenuItem, idx: number, key: string) => {
    const active = idx === activeIndex;
    return (
      <button
        key={key}
        type="button"
        role="option"
        aria-selected={active}
        className={`written-slash-item${active ? " is-active" : ""}${item.cached ? " is-cached" : ""}`}
        onMouseEnter={() => onHover(idx)}
        onMouseDown={(e) => {
          e.preventDefault();
          onSelect(item);
        }}
      >
        {item.badge ? (
          <span className="written-slash-item-head">
            <span className="written-slash-usage">{item.usage}</span>
            <span
              className={`written-slash-badge${
                item.tier === "confirm" ? " is-confirm" : item.cached ? " is-cached" : ""
              }`}
            >
              {item.badge}
            </span>
          </span>
        ) : (
          <span className="written-slash-usage">{item.usage}</span>
        )}
        {item.description && <span className="written-slash-desc">{item.description}</span>}
      </button>
    );
  };

  if (sections && sections.length > 0) {
    const nonEmpty = sections.filter((section) => section.items.length > 0);
    if (nonEmpty.length === 0) return null;
    let cursor = 0;
    return (
      <div className="written-slash-menu" role="listbox" aria-label={t("written.slash.menuAria", "斜杠命令")}>
        {nonEmpty.map((section) => (
          <div key={section.id} className="written-slash-section" role="group" aria-label={section.title}>
            <div className="written-slash-section-title">{section.title}</div>
            {section.items.map((item) => renderItem(item, cursor++, `${section.id}:${item.name}`))}
          </div>
        ))}
      </div>
    );
  }

  if (!items || items.length === 0) return null;
  return (
    <div className="written-slash-menu" role="listbox" aria-label={t("written.slash.menuAria", "斜杠命令")}>
      {items.map((item, idx) => renderItem(item, idx, item.name))}
    </div>
  );
}
