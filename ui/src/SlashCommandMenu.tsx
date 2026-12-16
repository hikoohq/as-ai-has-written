import { useEffect, useRef } from "react";
import { dialogStack } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { SlashCommandSpec } from "./slash-commands.js";

export interface SlashMenuBadge {
  readonly label: string;
  readonly tone: "confirm" | "project" | "skill" | "cached";
}

export interface SlashMenuItem extends SlashCommandSpec {
  readonly tier?: "hikoo" | "allowed" | "confirm";
  readonly cached?: boolean;
  readonly badges?: readonly SlashMenuBadge[];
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

function renderUsage(item: SlashMenuItem) {
  const hasArgSplit =
    item.usage.startsWith(item.name) && item.usage.length > item.name.length;
  if (!hasArgSplit) {
    return (
      <span className="written-slash-usage">
        <span className="written-slash-cmd">{item.usage}</span>
      </span>
    );
  }
  return (
    <span className="written-slash-usage">
      <span className="written-slash-cmd">{item.name}</span>
      <span className="written-slash-arg">{item.usage.slice(item.name.length)}</span>
    </span>
  );
}

export function SlashCommandMenu({
  items,
  sections,
  activeIndex,
  onHover,
  onSelect,
}: SlashCommandMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const lastHoverIdxRef = useRef<number | null>(null);

  const nonEmptySections = sections?.filter((section) => section.items.length > 0) ?? [];
  const hasSections = Boolean(sections && sections.length > 0);
  const hasVisibleMenu = hasSections
    ? nonEmptySections.length > 0
    : Boolean(items && items.length > 0);

  useEffect(() => {
    if (!hasVisibleMenu) return;
    return dialogStack.registerOverlay();
  }, [hasVisibleMenu]);

  useEffect(() => {
    if (!hasVisibleMenu) return;
    if (lastHoverIdxRef.current === activeIndex) {
      lastHoverIdxRef.current = null;
      return;
    }
    lastHoverIdxRef.current = null;
    const container = menuRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-slash-index="${activeIndex}"]`);
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, hasVisibleMenu, nonEmptySections.length, items?.length]);

  if (!hasVisibleMenu) return null;

  const renderItem = (item: SlashMenuItem, idx: number, key: string) => {
    const active = idx === activeIndex;
    const badges = item.badges ?? [];
    return (
      <button
        key={key}
        type="button"
        role="option"
        aria-selected={active}
        data-slash-index={idx}
        className={`written-slash-item${active ? " is-active" : ""}${item.cached ? " is-cached" : ""}`}
        onMouseEnter={() => {
          if (idx !== activeIndex) {
            lastHoverIdxRef.current = idx;
            onHover(idx);
          }
        }}
        onMouseDown={(e) => {
          e.preventDefault();
          onSelect(item);
        }}
      >
        <span className="written-slash-item-top">
          {renderUsage(item)}
          {badges.length > 0 && (
            <span className="written-slash-badges">
              {badges.map((badge, badgeIdx) => (
                <span
                  key={`${badge.tone}:${badge.label}:${badgeIdx}`}
                  className={`written-slash-badge is-${badge.tone}`}
                >
                  {badge.label}
                </span>
              ))}
            </span>
          )}
        </span>
        {item.description && (
          <span className="written-slash-desc" title={item.description}>
            {item.description}
          </span>
        )}
      </button>
    );
  };

  let cursor = 0;
  return (
    <div
      ref={menuRef}
      className={`written-slash-menu${hasSections ? " is-sectioned" : ""}`}
      role="listbox"
      aria-label={t("written.slash.menuAria", "斜杠命令")}
    >
      {hasSections
        ? nonEmptySections.map((section) => (
            <div key={section.id} className="written-slash-section" role="group" aria-label={section.title}>
              <div className="written-slash-section-title">
                <span className="written-slash-section-label">{section.title}</span>
                <span className="written-slash-section-count" aria-hidden="true">
                  {section.items.length}
                </span>
              </div>
              {section.items.map((item) => renderItem(item, cursor++, `${section.id}:${item.name}`))}
            </div>
          ))
        : items!.map((item, idx) => renderItem(item, idx, item.name))}
    </div>
  );
}
