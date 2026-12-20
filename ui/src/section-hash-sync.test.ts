import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSectionHash, parseNavFromHash, parseSectionFromHash, type MainAppSection } from "./types.js";

describe("URL hash section synchronization (P03-P05 refresh stability)", () => {
  it("preserves #embedded prefix and updates section for every top-level section", () => {
    const sections: readonly MainAppSection[] = ["chat", "secretary", "groups", "templates", "historian", "usage"];
    for (const sec of sections) {
      const next = buildSectionHash("#embedded", sec);
      assert.equal(next, `#embedded?section=${sec}`);
      assert.equal(parseSectionFromHash(next), sec);
    }
  });

  it("keeps deep-link parameters intact when section already matches", () => {
    const raw = "#embedded?section=groups&workspaceId=ws-alpha&tab=members";
    assert.equal(buildSectionHash(raw, "groups"), raw);
    assert.deepEqual(parseNavFromHash(raw), {
      section: "groups",
      workspaceId: "ws-alpha",
      tab: "members",
    });
  });

  it("clears stale cross-section parameters when switching to another section", () => {
    const fromGroups = "#embedded?section=groups&workspaceId=ws-alpha&tab=members&memberId=dev-1";
    const toSecretary = buildSectionHash(fromGroups, "secretary");
    assert.equal(toSecretary, "#embedded?section=secretary");
    assert.deepEqual(parseNavFromHash(toSecretary), { section: "secretary" });

    const standalone = buildSectionHash("", "templates");
    assert.equal(standalone, "#section=templates");
    assert.equal(parseSectionFromHash(standalone), "templates");
  });

  it("clears stale sub-view params within the same section while keeping #embedded and unrelated params", () => {
    const deepMarket = "#embedded?section=templates&tab=market&custom=1";
    const clearedTemplates = buildSectionHash(deepMarket, "templates", { clearSubViewParams: true });
    assert.equal(clearedTemplates, "#embedded?section=templates&custom=1");
    assert.deepEqual(parseNavFromHash(clearedTemplates), { section: "templates" });

    const deepGroups = "#embedded?section=groups&workspaceId=ws-a&tab=members&memberId=lead";
    const clearedGroups = buildSectionHash(deepGroups, "groups", { clearSubViewParams: true });
    assert.equal(clearedGroups, "#embedded?section=groups");
    assert.deepEqual(parseNavFromHash(clearedGroups), { section: "groups" });
  });
});
