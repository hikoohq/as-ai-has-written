import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  QUICK_SWITCH_HINT_DELAY_MS,
  collectVisibleQuickSwitchEntries,
  focusActiveCliPaneElement,
  isMacShortcutPlatform,
  isQuickSwitchModifierKey,
  matchQuickSwitchDigitEvent,
  shouldConsumePendingQuickSwitchFocus,
} from "./types.js";

function resolveUiSrcDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  if (existsSync(join(here, "styles.css"))) return here;
  return resolve(here, "../../../ui/src");
}

describe("V18-40 & V18-41: SystemNoticeToggle popover positioning and undefined CSS token cleanup", () => {
  it("V18-40: .written-sn-filter-popover defines fixed positioning, popover z-index, vertical scroll, and --sp-shadow-pop", () => {
    const uiSrcDir = resolveUiSrcDir();
    const patrolCss = readFileSync(join(uiSrcDir, "styles/secretary-patrol.css"), "utf8");
    const match = /\.written-sn-filter-popover\s*\{([^}]*)\}/.exec(patrolCss);
    assert.ok(match, "expected .written-sn-filter-popover rule");
    const body = match?.[1] ?? "";
    assert.match(body, /position\s*:\s*fixed\s*;/);
    assert.match(body, /z-index\s*:\s*var\(--sp-z-popover\)\s*;/);
    assert.match(body, /overflow-y\s*:\s*auto\s*;/);
    assert.match(body, /box-shadow\s*:\s*var\(--sp-shadow-pop\)\s*;/);
    assert.doesNotMatch(body, /--sp-shadow-m\b/);
    assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b/);
  });

  it("V18-41: all 5 audited CSS files eliminate the 10 bare undefined --sp-* tokens, hardcoded hex in touched rules, and transition: all", () => {
    const uiSrcDir = resolveUiSrcDir();
    const files = [
      "styles.css",
      "styles/secretary-patrol.css",
      "styles/cli-groups.css",
      "styles/sidebar-list.css",
      "styles/market-identity-replace.css",
    ];
    const bareUndefinedRe =
      /var\(--sp-(bg|surface|surface-2|line-2|radius-pill|ease-out|text-body-small|shadow-xs|shadow-sm|shadow-m)\)/;
    for (const rel of files) {
      const css = readFileSync(join(uiSrcDir, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const hit = bareUndefinedRe.exec(css);
      assert.equal(hit, null, `${rel} still contains bare undefined token: ${hit?.[0]}`);
      assert.doesNotMatch(css, /transition\s*:\s*all\b/i, `${rel} must not use transition: all`);
    }
    const sidebarCss = readFileSync(join(uiSrcDir, "styles/sidebar-list.css"), "utf8");
    const quickBadgeRule = /\.wsl-quick-index\s*\{([^}]*)\}/.exec(sidebarCss);
    assert.ok(quickBadgeRule, "expected .wsl-quick-index badge rule in sidebar-list.css");
    const quickBadgeBody = quickBadgeRule?.[1] ?? "";
    assert.doesNotMatch(quickBadgeBody, /#[0-9a-fA-F]{3,8}\b/, ".wsl-quick-index must not hardcode hex");
    assert.doesNotMatch(quickBadgeBody, /--sp-radius-xs\b/, "BEAR-07: .wsl-quick-index must not reference undefined --sp-radius-xs");
    assert.match(quickBadgeBody, /border-radius\s*:\s*var\(--sp-radius-s\)/);
  });

  it("BEAR-07: governedDispatchUnverified localizes cleanly through i18n in zh-CN and en", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        t("written.sec.approval.governedDispatchUnverified", "送达尚未确认。请先查看专项秘书会话，确认未收到后再决定是否重发。"),
        /送达尚未确认/,
      );
      i18n.set("en");
      const enText = t(
        "written.sec.approval.governedDispatchUnverified",
        "送达尚未确认。请先查看专项秘书会话，确认未收到后再决定是否重发。",
      );
      assert.match(enText, /Delivery unverified/i);
      assert.doesNotMatch(enText, /[\u4e00-\u9fff「」（）。]/);
    } finally {
      i18n.set(prev);
    }
  });
});

describe("UX-CMD-DIGIT: workbench Cmd/Ctrl+1~9 shortcut matching and visible sidebar ordering", () => {
  const mkKey = (patch: Partial<Parameters<typeof matchQuickSwitchDigitEvent>[0]>) => ({
    type: "keydown",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    code: "Digit1",
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
    keyCode: 49,
    ...patch,
  });

  it("matches Cmd+1..9 on macOS and Ctrl+1..9 on Windows/Linux without hijacking IME, Shift, Alt, repeat, or Digit0", () => {
    assert.equal(QUICK_SWITCH_HINT_DELAY_MS, 150);
    assert.equal(isMacShortcutPlatform("MacIntel"), true);
    assert.equal(isMacShortcutPlatform("darwin"), true);
    assert.equal(isMacShortcutPlatform("Win32"), false);
    assert.equal(isMacShortcutPlatform("Linux x86_64"), false);

    for (let digit = 1; digit <= 9; digit += 1) {
      assert.equal(
        matchQuickSwitchDigitEvent(mkKey({ metaKey: true, code: `Digit${digit}` }), "MacIntel"),
        digit,
      );
      assert.equal(
        matchQuickSwitchDigitEvent(mkKey({ ctrlKey: true, code: `Digit${digit}` }), "Win32"),
        digit,
      );
      assert.equal(
        matchQuickSwitchDigitEvent(mkKey({ ctrlKey: true, code: `Digit${digit}` }), "Linux"),
        digit,
      );
    }

    // Negative / non-hijack counterexamples
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, shiftKey: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, altKey: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, ctrlKey: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ ctrlKey: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true }), "Win32"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, code: "Digit0" }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, code: "Numpad1" }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, isComposing: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, keyCode: 229 }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, repeat: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ metaKey: true, defaultPrevented: true }), "MacIntel"), null);
    assert.equal(matchQuickSwitchDigitEvent(mkKey({ type: "keyup", metaKey: true }), "MacIntel"), null);

    // Long-press modifier key recognition
    assert.equal(
      isQuickSwitchModifierKey({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, "MacIntel"),
      true,
    );
    assert.equal(
      isQuickSwitchModifierKey({ key: "Control", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, "MacIntel"),
      false,
    );
    assert.equal(
      isQuickSwitchModifierKey({ key: "Control", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, "Win32"),
      true,
    );
    assert.equal(
      isQuickSwitchModifierKey({ key: "Meta", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }, "MacIntel"),
      false,
    );
  });

  it("collects top 9 visible sessions in exact rendered order honoring custom sortableOrder and collapse state", () => {
    const visible = collectVisibleQuickSwitchEntries({
      pinned: ["pin-1", "pin-2"],
      secretary: ["sec-1", "sec-2"],
      group: ["grp-1", "grp-2"],
      relayWorkspaceGroups: [
        { expanded: false, entries: ["rel-hidden-1", "rel-hidden-2"] },
        { expanded: true, entries: ["rel-vis-1", "rel-vis-2"] },
      ],
      cli: ["cli-1", "cli-2"],
      external: ["ext-1"],
      archived: ["arc-1", "arc-2"],
      sortableOrder: ["cli", "relay", "group", "secretary", "external"],
      sectionOpen: {
        pinned: true,
        cli: true,
        relay: true,
        group: false, // collapsed -> skipped
        secretary: true,
        external: true,
        archived: true,
      },
    });
    // Expected order: pinned (2) -> cli (2) -> expanded relay (2) -> skipped collapsed group -> secretary (2) -> external (1) = 9 (archived capped out)
    assert.deepEqual(visible, [
      "pin-1",
      "pin-2",
      "cli-1",
      "cli-2",
      "rel-vis-1",
      "rel-vis-2",
      "sec-1",
      "sec-2",
      "ext-1",
    ]);

    // When pinned is collapsed and fewer than 9 active items exist, expanded archived entries fill remaining slots.
    const withArchived = collectVisibleQuickSwitchEntries({
      pinned: ["pin-1"],
      secretary: ["sec-1"],
      group: [],
      relayWorkspaceGroups: [],
      cli: [],
      external: [],
      archived: ["arc-1", "arc-2"],
      sortableOrder: ["secretary", "group", "relay", "cli", "external"],
      sectionOpen: {
        pinned: false,
        secretary: true,
        group: true,
        relay: true,
        cli: true,
        external: true,
        archived: true,
      },
    });
    assert.deepEqual(withArchived, ["sec-1", "arc-1", "arc-2"]);
  });

  it("B07: focusActiveCliPaneElement focuses only the active pane terminal and never falls back to another pane", () => {
    const events: string[] = [];
    const makePane = (paneId: string, hasTerminal: boolean) => ({
      dataset: { paneId },
      querySelector(selector: string) {
        if (selector !== ".xterm-helper-textarea" || !hasTerminal) return null;
        return {
          focus(opts?: { preventScroll?: boolean }) {
            events.push(`focus:${paneId}:${Boolean(opts?.preventScroll)}`);
          },
        };
      },
      scrollIntoView() {
        events.push(`scroll:${paneId}`);
      },
    });
    const dualTerminalRoot = {
      querySelectorAll: () => [makePane("pane-1", true), makePane("pane-2", true)],
    } as unknown as ParentNode;

    // Second pane active -> focuses pane-2 ONLY, never pane-1
    assert.equal(focusActiveCliPaneElement(dualTerminalRoot, "pane-2"), "focused-terminal");
    assert.deepEqual(events, ["focus:pane-2:true"]);

    // Active pane without terminal -> scrolls active pane, never falls back to pane-1 terminal
    events.length = 0;
    const mixedRoot = {
      querySelectorAll: () => [makePane("pane-1", true), makePane("pane-2", false)],
    } as unknown as ParentNode;
    assert.equal(focusActiveCliPaneElement(mixedRoot, "pane-2"), "scrolled-pane");
    assert.deepEqual(events, ["scroll:pane-2"]);

    // Missing pane -> no-op
    assert.equal(focusActiveCliPaneElement(mixedRoot, "pane-missing"), "none");
  });

  it("B08 & BEAR-02: controlled pending focus waits for target selection, readiness, and zero blocking modals", () => {
    const pending = { selectionId: "secretary:sec-1", kind: "secretary" as const, seq: 7 };
    // Blocked while still loading (ready=false), modal open, hidden, or different selectedId
    assert.equal(
      shouldConsumePendingQuickSwitchFocus({ pending, selectedId: "secretary:sec-1", visible: true, modalOpen: false, ready: false }),
      false,
    );
    assert.equal(
      shouldConsumePendingQuickSwitchFocus({ pending, selectedId: "secretary:sec-1", visible: true, modalOpen: true, ready: true }),
      false,
    );
    assert.equal(
      shouldConsumePendingQuickSwitchFocus({ pending, selectedId: "secretary:sec-2", visible: true, modalOpen: false, ready: true }),
      false,
    );
    assert.equal(
      shouldConsumePendingQuickSwitchFocus({ pending, selectedId: "secretary:sec-1", visible: false, modalOpen: false, ready: true }),
      false,
    );
    // Consumes once target is selected, ready, visible, and dialogStack is empty
    assert.equal(
      shouldConsumePendingQuickSwitchFocus({ pending, selectedId: "secretary:sec-1", visible: true, modalOpen: false, ready: true }),
      true,
    );
  });
});
