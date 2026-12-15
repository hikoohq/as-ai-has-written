import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  buildOnboardingDedupeKey,
  consumeOnboardingIntentDedupe,
  hasAvailableHarness,
  isWrittenOnboardingAction,
  isWrittenOneShotNavAction,
  prioritizeLocalIdentitiesForHarness,
  resolveBrowseTemplatesTarget,
  resolveOnboardingSecretaryHarness,
  stripOnboardingParamsFromHash,
} from "./onboarding-nav.js";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { parseNavFromHash } from "./types.js";

const identities = [
  { ref: { harness: "claude" }, name: "Claude", targetId: "claude-cli", default: true },
  { ref: { identity: "assistant" }, name: "Assistant", harnessId: "codex", userTags: ["秘书"] },
  { ref: { harness: "codex" }, name: "Codex", targetId: "codex-cli" },
  { ref: { harness: "workbuddy" }, name: "WorkBuddy", targetId: "workbuddy-desktop" },
];
const capabilities = { "workbuddy-desktop": { dispatchOnly: true } };

describe("onboarding navigation", () => {
  it("parses the action and only accepts valid, non-reserved harness IDs", () => {
    assert.deepEqual(
      parseNavFromHash("#embedded?section=templates&tab=cloudstone&action=browse-templates&selectedHarnessId=codex-2"),
      { section: "templates", tab: "cloudstone", action: "browse-templates", selectedHarnessId: "codex-2" },
    );
    for (const invalid of ["", "Codex", "foo%2Fbar", "con", "lpt1"]) {
      assert.deepEqual(
        parseNavFromHash(`#section=secretary&action=new-secretary&selectedHarnessId=${invalid}`),
        { section: "secretary", action: "new-secretary" },
      );
    }
    assert.deepEqual(parseNavFromHash("#section=chat&action=scan-complete&selectedHarnessId=codex"), {
      section: "chat", action: "scan-complete", selectedHarnessId: "codex",
    });
  });

  it("removes one-time parameters and preserves the other hash data verbatim", () => {
    const embedded = "#embedded?section=templates&tab=cloudstone&note=a%20b&note=a+b";
    const cleaned = stripOnboardingParamsFromHash(`${embedded}&action=browse-templates&selectedHarnessId=codex`);
    assert.equal(cleaned, embedded);
    assert.equal(stripOnboardingParamsFromHash(cleaned), embedded);
    assert.equal(stripOnboardingParamsFromHash("#embedded?action=new-secretary"), "#embedded");
    assert.equal(stripOnboardingParamsFromHash("#section=secretary&action=new-secretary"), "#section=secretary");
    assert.equal(stripOnboardingParamsFromHash("#embedded?section=secretary&selectedHarnessId=codex"),
      "#embedded?section=secretary");
    const scanComplete = "#embedded?selectedHarnessId=codex&action=scan-complete";
    assert.equal(stripOnboardingParamsFromHash(scanComplete), scanComplete);
    assert.equal(
      stripOnboardingParamsFromHash("#embedded?section=groups&action=new-group"),
      "#embedded?section=groups",
    );
    assert.equal(stripOnboardingParamsFromHash("#section=groups&action=new-group"), "#section=groups");
    assert.equal(stripOnboardingParamsFromHash("#action=new-group"), "");
  });

  it("deduplicates cold hash and hot focus until the original 1500 ms expires", () => {
    const cold = parseNavFromHash("#embedded?section=templates&action=browse-templates&selectedHarnessId=codex");
    const hot = { ...cold, pageId: "written-templates", tab: "market" };
    assert.equal(buildOnboardingDedupeKey(cold), buildOnboardingDedupeKey(hot));
    const first = consumeOnboardingIntentDedupe(null, cold, 1000);
    assert.equal(first.accepted, true);
    const duplicate = consumeOnboardingIntentDedupe(first.record, hot, 2499);
    assert.deepEqual(duplicate, { accepted: false, record: first.record });
    assert.equal(consumeOnboardingIntentDedupe(duplicate.record, hot, 2500).accepted, true);
    assert.equal(consumeOnboardingIntentDedupe(first.record, { ...hot, tab: "cloudstone" }, 1200).accepted, false);
    for (const next of [
      { ...hot, selectedHarnessId: "claude" },
      { ...hot, action: "new-secretary" },
    ]) {
      assert.equal(consumeOnboardingIntentDedupe(first.record, next, 1200).accepted, true);
    }
    assert.equal(
      buildOnboardingDedupeKey({ action: "new-secretary", selectedHarnessId: "con" }),
      buildOnboardingDedupeKey({ action: "new-secretary" }),
    );
  });

  it("recognizes onboarding and quick-create one-shot actions distinctly", () => {
    assert.equal(isWrittenOnboardingAction("new-secretary"), true);
    assert.equal(isWrittenOnboardingAction("browse-templates"), true);
    assert.equal(isWrittenOnboardingAction("new-group"), false);
    assert.equal(isWrittenOnboardingAction("write-code"), false);
    assert.equal(isWrittenOnboardingAction("scan-complete"), false);
    assert.equal(isWrittenOneShotNavAction("new-secretary"), true);
    assert.equal(isWrittenOneShotNavAction("browse-templates"), true);
    assert.equal(isWrittenOneShotNavAction("new-group"), true);
    assert.equal(isWrittenOneShotNavAction("scan-complete"), false);
    for (const tab of [undefined, "cloudstone", "market", "mine"]) {
      assert.deepEqual(resolveBrowseTemplatesTarget(tab), { tab: "market", source: "cloudstone" });
    }
  });

  it("parses and deduplicates sidebar quick-create new-group deep links", () => {
    const parsed = parseNavFromHash("#embedded?section=groups&action=new-group");
    assert.deepEqual(parsed, { section: "groups", action: "new-group" });
    const first = consumeOnboardingIntentDedupe(null, parsed, 1000);
    assert.equal(first.accepted, true);
    assert.equal(consumeOnboardingIntentDedupe(first.record, { pageId: "written-groups", ...parsed }, 1200).accepted, false);
    assert.equal(consumeOnboardingIntentDedupe(first.record, { section: "secretary", action: "new-secretary" }, 1200).accepted, true);
    assert.equal(consumeOnboardingIntentDedupe(first.record, parsed, 2500).accepted, true);
  });

  it("ships complete zh-CN and en copy for sidebar quick-create entries and creation toasts", () => {
    const prevLocale = i18n.get();
    const keys = [
      "written.sidebar.title",
      "written.sidebar.searchPh",
      "written.sidebar.groupSettings",
      "written.sidebar.sectionSecretary",
      "written.sidebar.sectionRelay",
      "written.sidebar.sectionGroups",
      "written.sidebar.manage",
      "written.sidebar.newShort",
      "written.sidebar.ctaNewSecretary",
      "written.groups.new",
      "written.sec.new",
      "written.groups.createdToastTitle",
      "written.sec.createdToastTitle",
    ] as const;
    try {
      i18n.set("zh-CN");
      for (const key of keys) {
        const zh = t(key, "__MISSING__");
        assert.notEqual(zh, "__MISSING__", `missing zh-CN for ${key}`);
        assert.ok(zh.trim().length > 0);
      }
      i18n.set("en");
      for (const key of keys) {
        const en = t(key, "__MISSING__");
        assert.notEqual(en, "__MISSING__", `missing en for ${key}`);
        assert.ok(en.trim().length > 0);
        assert.equal(/[\u4e00-\u9fff]/.test(en), false, `Chinese char leaked in en for ${key}: ${en}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("preselects a native interactive harness over the secretary default", () => {
    assert.deepEqual(resolveOnboardingSecretaryHarness(identities, capabilities, "codex"), {
      identityKey: "harness:codex", matched: true, fallbackReason: "matched",
    });
  });

  it("uses the existing interactive default for absent, missing and dispatch-only recommendations", () => {
    for (const [id, fallbackReason] of [
      [undefined, "not-requested"],
      ["missing", "not-found"],
      ["workbuddy", "dispatch-only"],
    ] as const) {
      assert.deepEqual(resolveOnboardingSecretaryHarness(identities, capabilities, id), {
        identityKey: "identity:assistant", matched: false, fallbackReason,
      });
    }
    assert.deepEqual(resolveOnboardingSecretaryHarness([], capabilities, "codex"), {
      identityKey: "", matched: false, fallbackReason: "no-engines",
    });
  });

  it("leaves the secretary identity unselected when fallback would choose a faulty identity", () => {
    const faulty = { ...identities[1], issues: [{ message: "Harness unavailable" }] };
    assert.deepEqual(resolveOnboardingSecretaryHarness([faulty], capabilities, "missing"), {
      identityKey: "", matched: false, fallbackReason: "no-engines",
    });
    assert.deepEqual(resolveOnboardingSecretaryHarness([faulty, identities[0]], capabilities, "missing"), {
      identityKey: "harness:claude", matched: false, fallbackReason: "not-found",
    });
  });

  it("moves only the available harness and its derived identities to the top of manual options", () => {
    const options = [
      { id: "harness:claude" },
      { id: "identity:assistant" },
      { id: "harness:workbuddy" },
      { id: "harness:codex" },
    ];
    assert.equal(hasAvailableHarness(identities, "codex"), true);
    const prioritized = prioritizeLocalIdentitiesForHarness(options, identities, "codex");
    assert.deepEqual(prioritized.options, [options[1], options[3], options[0], options[2]]);
    assert.deepEqual(prioritized.preferredOptionIds, new Set(["identity:assistant", "harness:codex"]));

    const withoutCodex = identities.filter(({ ref }) => ref.harness !== "codex");
    assert.equal(hasAvailableHarness(withoutCodex, "codex"), false);
    const unavailable = prioritizeLocalIdentitiesForHarness(options, withoutCodex, "codex");
    assert.deepEqual(unavailable.options, options);
    assert.equal(unavailable.preferredOptionIds.size, 0);
  });
});
