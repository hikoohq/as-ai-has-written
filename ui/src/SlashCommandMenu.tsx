import { useMemo } from "react";
import {
  CommandMenuPopover,
  type CommandMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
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
  anchorEl: HTMLElement | null;
  items?: readonly SlashCommandSpec[];
  sections?: readonly SlashMenuSection[];
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (command: SlashMenuItem) => void;
  onClose?: (restoreFocus?: boolean) => void;
}

function renderUsage(item: SlashMenuItem) {
  const hasArgSplit =
    item.usage.startsWith(item.name) && item.usage.length > item.name.length;
  if (!hasArgSplit) {
    return (
      <span className={`written-slash-usage${item.cached ? " is-cached" : ""}`}>
        <span className="written-slash-cmd">{item.usage}</span>
      </span>
    );
  }
  return (
    <span className={`written-slash-usage${item.cached ? " is-cached" : ""}`}>
      <span className="written-slash-cmd">{item.name}</span>
      <span className="written-slash-arg">{item.usage.slice(item.name.length)}</span>
    </span>
  );
}

function renderBadges(badges?: readonly SlashMenuBadge[]) {
  if (!badges || badges.length === 0) return undefined;
  return (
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
  );
}

export function buildSlashCommandMenuItems(
  items?: readonly SlashCommandSpec[],
  sections?: readonly SlashMenuSection[],
): { commandItems: CommandMenuItem[]; itemById: Map<string, SlashMenuItem> } {
  const commandItems: CommandMenuItem[] = [];
  const itemById = new Map<string, SlashMenuItem>();

  if (sections && sections.length > 0) {
    for (const section of sections) {
      if (section.items.length === 0) continue;
      for (const item of section.items) {
        const id = `${section.id}:${item.name}`;
        itemById.set(id, item);
        commandItems.push({
          id,
          group: section.title,
          label: renderUsage(item),
          subtitle: item.description || undefined,
          badge: renderBadges(item.badges),
        });
      }
    }
    return { commandItems, itemById };
  }

  for (const item of items ?? []) {
    const id = item.name;
    itemById.set(id, item);
    commandItems.push({
      id,
      label: renderUsage(item),
      subtitle: item.description || undefined,
    });
  }
  return { commandItems, itemById };
}

export function SlashCommandMenu({
  anchorEl,
  items,
  sections,
  activeIndex,
  onHover,
  onSelect,
  onClose,
}: SlashCommandMenuProps) {
  const { commandItems, itemById } = useMemo(
    () => buildSlashCommandMenuItems(items, sections),
    [items, sections],
  );

  return (
    <CommandMenuPopover
      open={commandItems.length > 0 && Boolean(anchorEl)}
      anchorEl={anchorEl}
      items={commandItems}
      activeIndex={activeIndex}
      onActiveIndexChange={onHover}
      onSelect={(picked) => {
        const match = itemById.get(picked.id);
        if (match) onSelect(match);
      }}
      onClose={(restoreFocus) => {
        onClose?.(restoreFocus);
      }}
      ariaLabel={t("written.slash.menuAria", "斜杠命令")}
      maxWidth={560}
      className="written-slash-popover"
    />
  );
}
