import type { SidebarSortableSectionId } from "./types.js";

export type { SidebarSortableSectionId };
export type SidebarSectionId = "pinned" | SidebarSortableSectionId | "archived";

export type SidebarOpenSections = Record<SidebarSectionId, boolean>;

export const DEFAULT_SORTABLE_SIDEBAR_SECTIONS: readonly SidebarSortableSectionId[] = [
  "secretary",
  "group",
  "relay",
  "cli",
  "external",
];

export const DEFAULT_SIDEBAR_OPEN_SECTIONS: Readonly<SidebarOpenSections> = {
  pinned: true,
  secretary: true,
  group: true,
  relay: true,
  cli: true,
  external: true,
  archived: false,
};

export interface SidebarSectionCollapseOverride {
  section: SidebarSectionId;
  selectionId: string;
  revealSeq?: number;
}

export interface SidebarSectionBuckets {
  pinned: readonly { selectionId: string }[];
  secretary: readonly { selectionId: string }[];
  relay: readonly { selectionId: string }[];
  group: readonly { selectionId: string }[];
  cli?: readonly { selectionId: string }[];
  external?: readonly { selectionId: string }[];
  archived: readonly { selectionId: string }[];
}

export interface SidebarSectionExpandInput {
  section: SidebarSectionId;
  openSections: Readonly<SidebarOpenSections>;
  hasQuery: boolean;
  hasSelectedEntry: boolean;
  selectedId?: string | null;
  revealSeq?: number;
  manualCollapseOverride?: SidebarSectionCollapseOverride | null;
}

export const SIDEBAR_SECTION_ORDER: readonly SidebarSectionId[] = [
  "pinned",
  "secretary",
  "group",
  "relay",
  "cli",
  "external",
  "archived",
];

export function isSortableSidebarSectionId(value: unknown): value is SidebarSortableSectionId {
  return (
    value === "secretary" ||
    value === "group" ||
    value === "relay" ||
    value === "cli" ||
    value === "external"
  );
}

/**
 * Normalizes a persisted or incoming sidebar section order into a complete,
 * duplicate-free permutation of the 5 sortable middle sections.
 */
export function normalizeSidebarSectionOrder(
  order?: readonly string[] | null,
): SidebarSortableSectionId[] {
  const seen = new Set<SidebarSortableSectionId>();
  const normalized: SidebarSortableSectionId[] = [];
  if (Array.isArray(order)) {
    for (const item of order) {
      if (isSortableSidebarSectionId(item) && !seen.has(item)) {
        seen.add(item);
        normalized.push(item);
      }
    }
  }
  for (const fallback of DEFAULT_SORTABLE_SIDEBAR_SECTIONS) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      normalized.push(fallback);
    }
  }
  return normalized;
}

export function moveSidebarSection(
  order: readonly SidebarSortableSectionId[],
  section: SidebarSortableSectionId,
  delta: -1 | 1,
): SidebarSortableSectionId[] {
  const next = normalizeSidebarSectionOrder(order);
  const idx = next.indexOf(section);
  if (idx < 0) return next;
  const target = idx + delta;
  if (target < 0 || target >= next.length) return next;
  const [moved] = next.splice(idx, 1);
  next.splice(target, 0, moved!);
  return next;
}

export function reorderSidebarSections(
  order: readonly SidebarSortableSectionId[],
  source: SidebarSortableSectionId,
  target: SidebarSortableSectionId,
): SidebarSortableSectionId[] {
  const next = normalizeSidebarSectionOrder(order);
  if (source === target) return next;
  const fromIdx = next.indexOf(source);
  const toIdx = next.indexOf(target);
  if (fromIdx < 0 || toIdx < 0) return next;
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved!);
  return next;
}

/**
 * Resolves which mutually-exclusive sidebar section currently owns `selectedId`.
 */
export function findSelectedSidebarSection(
  selectedId: string | null,
  buckets: SidebarSectionBuckets,
): SidebarSectionId | null {
  if (!selectedId) return null;
  for (const section of SIDEBAR_SECTION_ORDER) {
    const entries = buckets[section];
    if (entries && entries.some((entry) => entry.selectionId === selectedId)) {
      return section;
    }
  }
  return null;
}

/**
 * Computes effective expanded state for a collapsible sidebar section.
 * - Active search always expands matching sections without mutating user prefs.
 * - A section containing the currently selected session auto-expands unless
 *   the user explicitly collapsed it for this exact selection and reveal epoch.
 * - Otherwise honors the user's openSections preference (with `archived` defaulting to false).
 */
export function isSidebarSectionExpanded(input: SidebarSectionExpandInput): boolean {
  if (input.hasQuery) return true;
  const override = input.manualCollapseOverride;
  const manuallyCollapsedSelected =
    Boolean(input.selectedId) &&
    override != null &&
    override.section === input.section &&
    override.selectionId === input.selectedId &&
    (override.revealSeq ?? 0) === (input.revealSeq ?? 0);
  if (input.hasSelectedEntry && !manuallyCollapsedSelected) return true;
  return input.openSections[input.section];
}

/**
 * Toggles a sidebar section while recording a single-selection manual collapse
 * override when collapsing the section that owns the active selection.
 */
export function toggleSidebarSectionCollapse(input: {
  section: SidebarSectionId;
  currentlyExpanded: boolean;
  openSections: Readonly<SidebarOpenSections>;
  hasSelectedEntry: boolean;
  selectedId: string | null;
  revealSeq?: number;
  manualCollapseOverride: SidebarSectionCollapseOverride | null;
}): {
  openSections: SidebarOpenSections;
  manualCollapseOverride: SidebarSectionCollapseOverride | null;
} {
  const nextOpenSections: SidebarOpenSections = {
    ...input.openSections,
    [input.section]: !input.currentlyExpanded,
  };
  if (input.currentlyExpanded) {
    return {
      openSections: nextOpenSections,
      manualCollapseOverride:
        input.hasSelectedEntry && input.selectedId
          ? {
              section: input.section,
              selectionId: input.selectedId,
              ...(input.revealSeq !== undefined ? { revealSeq: input.revealSeq } : {}),
            }
          : input.manualCollapseOverride?.section === input.section
            ? null
            : input.manualCollapseOverride,
    };
  }
  return {
    openSections: nextOpenSections,
    manualCollapseOverride:
      input.manualCollapseOverride?.section === input.section
        ? null
        : input.manualCollapseOverride,
  };
}

/**
 * Clears stale manual collapse overrides when selection changes, the selected
 * item moves to a different section (e.g. archived/unarchived), or an explicit
 * reveal jump targets the selection again.
 */
export function reconcileSectionCollapseOverride(
  prev: SidebarSectionCollapseOverride | null,
  selectedId: string | null,
  selectedSection: SidebarSectionId | null,
  revealSeq = 0,
): SidebarSectionCollapseOverride | null {
  if (!prev) return null;
  if (!selectedId || prev.selectionId !== selectedId) return null;
  if ((prev.revealSeq ?? 0) !== revealSeq) return null;
  if (selectedSection !== null && prev.section !== selectedSection) return null;
  return prev;
}

/**
 * Respects both OS reduced-motion media preference and the app's explicit
 * `data-sp-reduced-motion="true"` attribute.
 */
export function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined") {
    if (document.documentElement?.getAttribute("data-sp-reduced-motion") === "true") {
      return true;
    }
  }
  if (typeof window !== "undefined") {
    return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  }
  return false;
}
