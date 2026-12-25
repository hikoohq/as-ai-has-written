import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  QUICK_SWITCH_HINT_DELAY_MS,
  collectVisibleQuickSwitchEntries,
  isMacShortcutPlatform,
  isQuickSwitchModifierKey,
  matchQuickSwitchDigitEvent,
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
    assert.doesNotMatch(quickBadgeRule?.[1] ?? "", /#[0-9a-fA-F]{3,8}\b/, ".wsl-quick-index must not hardcode hex");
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
});
