import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  filterInteractiveIdentities,
  isDispatchOnlyIdentity,
  pickPreferredInteractiveIdentity,
  reconcileUntouchedInteractiveIdentity,
  resolveQuickDeriveInteractiveKey,
  toInteractiveIdentityOptions,
  type IdentityOptionSource,
  type InteractiveAdapterCapabilitiesMap,
} from "./identity-options.js";
import { formatWrittenError } from "./written-errors.js";

const CAPS: InteractiveAdapterCapabilitiesMap = {
  "claude-code-cli": {},
  "antigravity-desktop": { dispatchOnly: false },
  "workbuddy-desktop": { dispatchOnly: true },
  "traework-desktop": { dispatchOnly: true },
};

const IDENTITIES: IdentityOptionSource[] = [
  { id: "identity:claude", name: "Claude", targetId: "claude-code-cli", default: true },
  { id: "identity:ag", name: "Antigravity", targetId: "antigravity-desktop" },
  { id: "identity:wb", name: "WorkBuddy", targetId: "workbuddy-desktop" },
  { id: "identity:tw", name: "TraeWork", targetId: "traework-desktop", description: "桌面协作" },
  { id: "identity:unknown", name: "Unknown", targetId: "custom-adapter" },
];

describe("Phase 2A-1 dispatchOnly interactive identity filtering", () => {
  it("treats only strict dispatchOnly === true adapters as non-interactive", () => {
    assert.equal(isDispatchOnlyIdentity({ targetId: "workbuddy-desktop" }, CAPS), true);
    assert.equal(isDispatchOnlyIdentity({ targetId: "antigravity-desktop" }, CAPS), false);
    assert.equal(isDispatchOnlyIdentity({ targetId: "claude-code-cli" }, CAPS), false);
    assert.equal(isDispatchOnlyIdentity({ targetId: "custom-adapter" }, CAPS), false);
    assert.equal(isDispatchOnlyIdentity({ targetId: "workbuddy-desktop" }, undefined), false);
  });

  it("filters dispatchOnly identities for new selections while keeping Antigravity and unknown capabilities", () => {
    const { items, incompatibleCurrentKeys } = filterInteractiveIdentities(IDENTITIES, CAPS);
    assert.deepEqual(
      items.map((item) => item.id),
      ["identity:claude", "identity:ag", "identity:unknown"],
    );
    assert.equal(incompatibleCurrentKeys.size, 0);
  });

  it("preserves legacy bound dispatchOnly identities and marks them for rebinding", () => {
    const single = toInteractiveIdentityOptions(IDENTITIES, undefined, CAPS, "identity:wb");
    assert.deepEqual(
      single.options.map((opt) => opt.id),
      ["identity:claude", "identity:ag", "identity:wb", "identity:unknown"],
    );
    assert.equal(single.incompatibleCurrentKeys.has("identity:wb"), true);
    const wb = single.options.find((opt) => opt.id === "identity:wb");
    assert.equal(wb?.hasIssue, true);
    assert.match(wb?.description ?? "", /仅群聊派发/);

    const multi = toInteractiveIdentityOptions(IDENTITIES, undefined, CAPS, ["identity:wb", "identity:tw"]);
    assert.deepEqual([...multi.incompatibleCurrentKeys].sort(), ["identity:tw", "identity:wb"]);
    const tw = multi.options.find((opt) => opt.id === "identity:tw");
    assert.equal(tw?.hasIssue, true);
    assert.equal(tw?.description, "仅群聊派发 · 桌面协作");
  });

  it("does not drop any identity when adapterCapabilities are unavailable", () => {
    const { items, incompatibleCurrentKeys } = filterInteractiveIdentities(IDENTITIES, undefined, "identity:wb");
    assert.equal(items.length, IDENTITIES.length);
    assert.equal(incompatibleCurrentKeys.size, 0);
  });

  it("formats DISPATCH_ONLY_UNSUPPORTED error clearly in both zh-CN and en without subagent wording", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zh = formatWrittenError({ code: "FAILED_PRECONDITION", details: { code: "DISPATCH_ONLY_UNSUPPORTED" } });
      assert.match(zh, /仅群聊派发/);
      assert.match(zh, /接力工作台/);
      assert.equal(zh.includes("子 Agent"), false);

      i18n.set("en");
      const en = formatWrittenError({ code: "FAILED_PRECONDITION", details: { code: "DISPATCH_ONLY_UNSUPPORTED" } });
      assert.match(en, /group-dispatch-only/i);
      assert.match(en, /Relay/);
      assert.equal(/[\u4e00-\u9fff]/.test(en), false);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("skips dispatchOnly suggested, tagged, or default identities in creation defaults and leaves blank if none interactive", () => {
    const withDispatchOnlyDefault: IdentityOptionSource[] = [
      { id: "identity:wb", name: "WorkBuddy", targetId: "workbuddy-desktop", default: true, userTags: ["秘书"] },
      { id: "identity:tw", name: "TraeWork", targetId: "traework-desktop" },
      { id: "identity:ag", name: "Antigravity", targetId: "antigravity-desktop" },
    ];
    // Suggested identity points to a dispatch-only desktop adapter -> falls back to interactive Antigravity
    assert.equal(
      pickPreferredInteractiveIdentity(withDispatchOnlyDefault, CAPS, {
        suggestedKey: "identity:wb",
        preferredTag: "秘书",
      }),
      "identity:ag",
    );
    // Default and "秘书"-tagged identity is dispatch-only -> skips it and chooses interactive fallback
    assert.equal(
      pickPreferredInteractiveIdentity(withDispatchOnlyDefault, CAPS, { preferredTag: "秘书" }),
      "identity:ag",
    );
    // Suggested interactive identity is preserved
    assert.equal(
      pickPreferredInteractiveIdentity(IDENTITIES, CAPS, {
        suggestedKey: "identity:ag",
        preferredTag: "秘书",
      }),
      "identity:ag",
    );
    // All identities are dispatch-only -> leaves empty so import stays unbound rather than failing
    const dispatchOnlyAll: IdentityOptionSource[] = [
      { id: "identity:wb", name: "WorkBuddy", targetId: "workbuddy-desktop", default: true, userTags: ["秘书"] },
      { id: "identity:tw", name: "TraeWork", targetId: "traework-desktop" },
    ];
    assert.equal(
      pickPreferredInteractiveIdentity(dispatchOnlyAll, CAPS, {
        suggestedKey: "identity:wb",
        preferredTag: "秘书",
      }),
      "",
    );
    // Creation options (no currentKeys) never re-inject dispatch-only identities
    const creationOpts = toInteractiveIdentityOptions(withDispatchOnlyDefault, undefined, CAPS);
    assert.deepEqual(
      creationOpts.options.map((opt) => opt.id),
      ["identity:ag"],
    );
    assert.equal(creationOpts.incompatibleCurrentKeys.size, 0);
  });

  it("rejects quick-derive auto-fill for dispatchOnly targets while allowing interactive targets", () => {
    assert.equal(resolveQuickDeriveInteractiveKey({ id: "wb-sec", targetId: "workbuddy-desktop" }, CAPS), null);
    assert.equal(resolveQuickDeriveInteractiveKey({ id: "tw-sec", targetId: "traework-desktop" }, CAPS), null);
    assert.equal(
      resolveQuickDeriveInteractiveKey({ id: "ag-sec", targetId: "antigravity-desktop" }, CAPS),
      "identity:ag-sec",
    );
    assert.equal(
      resolveQuickDeriveInteractiveKey({ id: "claude-sec", targetId: "claude-code-cli" }, CAPS),
      "identity:claude-sec",
    );
    assert.equal(
      resolveQuickDeriveInteractiveKey({ id: "unknown-sec", targetId: "workbuddy-desktop" }, undefined),
      "identity:unknown-sec",
    );
  });

  it("reconciles untouched creation default when adapterCapabilities arrive late", () => {
    const withDispatchOnlyDefault: IdentityOptionSource[] = [
      { id: "identity:wb", name: "WorkBuddy", targetId: "workbuddy-desktop", default: true, userTags: ["秘书"] },
      { id: "identity:ag", name: "Antigravity", targetId: "antigravity-desktop" },
    ];
    // Before capabilities load, WorkBuddy may be picked as initial default
    const initial = pickPreferredInteractiveIdentity(withDispatchOnlyDefault, undefined, {
      preferredTag: "秘书",
      allowWithIssues: true,
    });
    assert.equal(initial, "identity:wb");

    // Once capabilities load, untouched selection falls back to interactive Antigravity
    const reconciled = reconcileUntouchedInteractiveIdentity(initial, withDispatchOnlyDefault, CAPS, {
      preferredTag: "秘书",
      allowWithIssues: true,
    });
    assert.deepEqual(reconciled, { changed: true, nextKey: "identity:ag" });

    // Already-interactive selection stays unchanged
    assert.deepEqual(
      reconcileUntouchedInteractiveIdentity("identity:ag", withDispatchOnlyDefault, CAPS, {
        preferredTag: "秘书",
        allowWithIssues: true,
      }),
      { changed: false, nextKey: "identity:ag" },
    );

    // If all identities turn out to be dispatch-only, untouched selection clears to empty string
    const dispatchOnlyAll: IdentityOptionSource[] = [
      { id: "identity:wb", name: "WorkBuddy", targetId: "workbuddy-desktop", default: true, userTags: ["秘书"] },
      { id: "identity:tw", name: "TraeWork", targetId: "traework-desktop" },
    ];
    assert.deepEqual(
      reconcileUntouchedInteractiveIdentity("identity:wb", dispatchOnlyAll, CAPS, {
        preferredTag: "秘书",
        allowWithIssues: true,
      }),
      { changed: true, nextKey: "" },
    );
  });
});
