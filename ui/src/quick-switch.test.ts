import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatQuickSwitchBadge,
  isPureQuickSwitchModifierDown,
  isQuickSwitchModifierReleased,
  matchQuickSwitchKeydown,
  resolveLocalQuickSwitchModifier,
} from "./quick-switch.js";

describe("Item 2.4 (UX-SHORTCUT-PREF): cross-platform quick-switch key matching and badges", () => {
  it("resolves macOS vs Windows/Linux modifiers and badge labels across all 4 preferences", () => {
    // macOS
    assert.equal(resolveLocalQuickSwitchModifier(undefined, true), "meta");
    assert.equal(resolveLocalQuickSwitchModifier("default", true), "meta");
    assert.equal(resolveLocalQuickSwitchModifier("alt", true), "alt");
    assert.equal(resolveLocalQuickSwitchModifier("ctrl", true), "ctrl");
    assert.equal(resolveLocalQuickSwitchModifier("off", true), null);

    assert.equal(formatQuickSwitchBadge("meta", true, 1), "⌘1");
    assert.equal(formatQuickSwitchBadge("alt", true, 4), "⌥4");
    assert.equal(formatQuickSwitchBadge("ctrl", true, 9), "⌃9");
    assert.equal(formatQuickSwitchBadge(null, true, 1), null);
    assert.equal(formatQuickSwitchBadge("meta", true, 0), null);
    assert.equal(formatQuickSwitchBadge("meta", true, 10), null);

    // Windows / Linux
    assert.equal(resolveLocalQuickSwitchModifier(undefined, false), "ctrl");
    assert.equal(resolveLocalQuickSwitchModifier("default", false), "ctrl");
    assert.equal(resolveLocalQuickSwitchModifier("ctrl", false), "ctrl");
    assert.equal(resolveLocalQuickSwitchModifier("alt", false), "alt");
    assert.equal(resolveLocalQuickSwitchModifier("off", false), null);

    assert.equal(formatQuickSwitchBadge("ctrl", false, 2), "Ctrl 2");
    assert.equal(formatQuickSwitchBadge("alt", false, 7), "Alt 7");
  });

  it("matches exact physical Digit1-Digit9 only and rejects IME, repeat, extraneous modifiers, Option chars, and off", () => {
    // macOS Option+1 produces e.key="¡" but e.code="Digit1" -> matches index 1!
    assert.equal(
      matchQuickSwitchKeydown({ code: "Digit1", key: "¡", altKey: true }, "alt"),
      1,
    );
    assert.equal(
      matchQuickSwitchKeydown({ code: "Digit9", key: "9", metaKey: true }, "meta"),
      9,
    );
    assert.equal(
      matchQuickSwitchKeydown({ code: "Digit3", key: "3", ctrlKey: true }, "ctrl"),
      3,
    );

    // Rejects Digit0 / Numpad1 / non-digits
    assert.equal(matchQuickSwitchKeydown({ code: "Digit0", key: "0", metaKey: true }, "meta"), null);
    assert.equal(matchQuickSwitchKeydown({ code: "Numpad1", key: "1", metaKey: true }, "meta"), null);
    assert.equal(matchQuickSwitchKeydown({ code: "KeyA", key: "a", metaKey: true }, "meta"), null);

    // Rejects extraneous modifiers
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", metaKey: true, shiftKey: true }, "meta"), null);
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", altKey: true, ctrlKey: true }, "alt"), null);

    // Rejects wrong modifier, off, repeat, and IME composition
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", ctrlKey: true }, "meta"), null);
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", metaKey: true }, null), null);
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", metaKey: true, repeat: true }, "meta"), null);
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", metaKey: true, isComposing: true }, "meta"), null);
    assert.equal(matchQuickSwitchKeydown({ code: "Digit1", key: "1", metaKey: true, keyCode: 229 }, "meta"), null);
  });

  it("detects pure modifier hold and release accurately without triggering on multi-modifier combos", () => {
    assert.equal(isPureQuickSwitchModifierDown({ key: "Meta", metaKey: true }, "meta"), true);
    assert.equal(isPureQuickSwitchModifierDown({ key: "Meta", metaKey: true, shiftKey: true }, "meta"), false);
    assert.equal(isPureQuickSwitchModifierDown({ key: "Alt", altKey: true }, "alt"), true);
    assert.equal(isPureQuickSwitchModifierDown({ key: "Control", ctrlKey: true }, "ctrl"), true);
    assert.equal(isPureQuickSwitchModifierDown({ key: "Meta", metaKey: true }, null), false);

    assert.equal(isQuickSwitchModifierReleased({ key: "Meta", metaKey: false }, "meta"), true);
    assert.equal(isQuickSwitchModifierReleased({ key: "Alt", altKey: false }, "alt"), true);
    assert.equal(isQuickSwitchModifierReleased({ key: "Control", ctrlKey: false }, "ctrl"), true);
  });
});
