import * as assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_SIDEBAR_OPEN_SECTIONS,
  SIDEBAR_SECTION_ORDER,
  findSelectedSidebarSection,
  isSidebarSectionExpanded,
  reconcileSectionCollapseOverride,
  toggleSidebarSectionCollapse,
} from "./sidebar-section-state.js";

describe("sidebar section auto-expand & manual collapse override", () => {
  test("orders sidebar sections as pinned -> secretary -> group -> relay -> cli -> external -> archived", () => {
    assert.deepEqual(SIDEBAR_SECTION_ORDER, [
      "pinned",
      "secretary",
      "group",
      "relay",
      "cli",
      "external",
      "archived",
    ]);
  });

  test("resolves the mutually exclusive section containing selectedId including external", () => {
    const buckets = {
      pinned: [{ selectionId: "ws-pin" }],
      secretary: [{ selectionId: "__secretary__:sec-1" }],
      relay: [{ selectionId: "__relay__:ws-r:t-1" }],
      group: [{ selectionId: "ws-active" }],
      external: [{ selectionId: "__relay__:ws-ext:t-ext" }],
      archived: [
        { selectionId: "ws-arch-1" },
        { selectionId: "__secretary__:sec-arch" },
        { selectionId: "__relay__:ws-arch:t-arch" },
      ],
    };

    assert.equal(findSelectedSidebarSection(null, buckets), null);
    assert.equal(findSelectedSidebarSection("ws-missing", buckets), null);
    assert.equal(findSelectedSidebarSection("ws-pin", buckets), "pinned");
    assert.equal(findSelectedSidebarSection("__secretary__:sec-1", buckets), "secretary");
    assert.equal(findSelectedSidebarSection("__relay__:ws-r:t-1", buckets), "relay");
    assert.equal(findSelectedSidebarSection("ws-active", buckets), "group");
    assert.equal(findSelectedSidebarSection("__relay__:ws-ext:t-ext", buckets), "external");
    assert.equal(findSelectedSidebarSection("ws-arch-1", buckets), "archived");
    assert.equal(findSelectedSidebarSection("__secretary__:sec-arch", buckets), "archived");
    assert.equal(findSelectedSidebarSection("__relay__:ws-arch:t-arch", buckets), "archived");
  });

  test("auto-expands archived and other collapsed sections when selectedId hits them, while defaulting archived to collapsed", () => {
    // Archived defaults collapsed when selection is elsewhere
    assert.equal(
      isSidebarSectionExpanded({
        section: "archived",
        openSections: DEFAULT_SIDEBAR_OPEN_SECTIONS,
        hasQuery: false,
        hasSelectedEntry: false,
        selectedId: "ws-active",
      }),
      false,
    );

    // Archived auto-expands when selectedId hits an archived entry
    assert.equal(
      isSidebarSectionExpanded({
        section: "archived",
        openSections: DEFAULT_SIDEBAR_OPEN_SECTIONS,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "ws-arch-1",
      }),
      true,
    );

    // Symmetrical: a manually collapsed regular section also auto-expands when selection jumps into it
    const collapsedGroup = { ...DEFAULT_SIDEBAR_OPEN_SECTIONS, group: false };
    assert.equal(
      isSidebarSectionExpanded({
        section: "group",
        openSections: collapsedGroup,
        hasQuery: false,
        hasSelectedEntry: false,
        selectedId: "__secretary__:sec-1",
      }),
      false,
    );
    assert.equal(
      isSidebarSectionExpanded({
        section: "group",
        openSections: collapsedGroup,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "ws-active",
      }),
      true,
    );
  });

  test("respects manual collapse for the active selection without bouncing back, then re-expands on selection change or re-enter reveal", () => {
    // User enters archived group ws-arch-1 (revealSeq=1) and manually collapses "archived"
    const collapsed = toggleSidebarSectionCollapse({
      section: "archived",
      currentlyExpanded: true,
      openSections: DEFAULT_SIDEBAR_OPEN_SECTIONS,
      hasSelectedEntry: true,
      selectedId: "ws-arch-1",
      revealSeq: 1,
      manualCollapseOverride: null,
    });

    assert.equal(collapsed.openSections.archived, false);
    assert.deepEqual(collapsed.manualCollapseOverride, {
      section: "archived",
      selectionId: "ws-arch-1",
      revealSeq: 1,
    });

    // Staying on ws-arch-1 with revealSeq=1 keeps archived collapsed
    assert.equal(
      isSidebarSectionExpanded({
        section: "archived",
        openSections: collapsed.openSections,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "ws-arch-1",
        revealSeq: 1,
        manualCollapseOverride: collapsed.manualCollapseOverride,
      }),
      false,
    );

    // Active search still expands without discarding manual collapse once cleared
    assert.equal(
      isSidebarSectionExpanded({
        section: "archived",
        openSections: collapsed.openSections,
        hasQuery: true,
        hasSelectedEntry: true,
        selectedId: "ws-arch-1",
        revealSeq: 1,
        manualCollapseOverride: collapsed.manualCollapseOverride,
      }),
      true,
    );

    // Switching to another archived item auto-expands archived again
    assert.equal(
      isSidebarSectionExpanded({
        section: "archived",
        openSections: collapsed.openSections,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "ws-arch-2",
        revealSeq: 1,
        manualCollapseOverride: collapsed.manualCollapseOverride,
      }),
      true,
    );

    // Re-entering the SAME archived group from "项目组" bumps revealSeq -> auto-expands again
    assert.equal(
      isSidebarSectionExpanded({
        section: "archived",
        openSections: collapsed.openSections,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "ws-arch-1",
        revealSeq: 2,
        manualCollapseOverride: collapsed.manualCollapseOverride,
      }),
      true,
    );

    // Clicking archived header again to expand restores openSections.archived=true and clears override
    const reopened = toggleSidebarSectionCollapse({
      section: "archived",
      currentlyExpanded: false,
      openSections: collapsed.openSections,
      hasSelectedEntry: true,
      selectedId: "ws-arch-1",
      revealSeq: 1,
      manualCollapseOverride: collapsed.manualCollapseOverride,
    });
    assert.equal(reopened.openSections.archived, true);
    assert.equal(reopened.manualCollapseOverride, null);
  });

  test("reconcileSectionCollapseOverride clears override on selection, section, or revealSeq change while tolerating transient search filtering", () => {
    const override = { section: "archived" as const, selectionId: "ws-arch-1", revealSeq: 1 };

    // Same selection + same section + same revealSeq -> keep override
    assert.deepEqual(
      reconcileSectionCollapseOverride(override, "ws-arch-1", "archived", 1),
      override,
    );

    // Filtered out temporarily during search (selectedSection === null) -> keep override
    assert.deepEqual(
      reconcileSectionCollapseOverride(override, "ws-arch-1", null, 1),
      override,
    );

    // Item unarchived and moved to "group" -> clear stale override
    assert.equal(reconcileSectionCollapseOverride(override, "ws-arch-1", "group", 1), null);

    // Selection changed -> clear override
    assert.equal(reconcileSectionCollapseOverride(override, "ws-arch-2", "archived", 1), null);

    // Explicit re-enter reveal jump for same selection -> clear override
    assert.equal(reconcileSectionCollapseOverride(override, "ws-arch-1", "archived", 2), null);
  });

  test("auto-expands and manually collapses the external dispatch section cleanly", () => {
    assert.equal(DEFAULT_SIDEBAR_OPEN_SECTIONS.external, true);
    const collapsed = toggleSidebarSectionCollapse({
      section: "external",
      currentlyExpanded: true,
      openSections: DEFAULT_SIDEBAR_OPEN_SECTIONS,
      hasSelectedEntry: true,
      selectedId: "__relay__:ws-ext:t-ext",
      revealSeq: 1,
      manualCollapseOverride: null,
    });
    assert.equal(collapsed.openSections.external, false);
    assert.equal(
      isSidebarSectionExpanded({
        section: "external",
        openSections: collapsed.openSections,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "__relay__:ws-ext:t-ext",
        revealSeq: 1,
        manualCollapseOverride: collapsed.manualCollapseOverride,
      }),
      false,
    );
    assert.equal(
      isSidebarSectionExpanded({
        section: "external",
        openSections: collapsed.openSections,
        hasQuery: false,
        hasSelectedEntry: true,
        selectedId: "__relay__:ws-ext:t-ext",
        revealSeq: 2,
        manualCollapseOverride: collapsed.manualCollapseOverride,
      }),
      true,
    );
  });
});
