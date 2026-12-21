import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { parseNavFromHash, parseSectionFromHash } from "./types.js";
import { parseUsageRangeFromAction, resolveNextUsageFocus } from "./UsageOverviewPage.js";

describe("written-usage deep-link hash & action parsing", () => {
  it("recognizes section=usage from hash and preserves workspaceId/action", () => {
    assert.equal(parseSectionFromHash("#section=usage"), "usage");
    assert.equal(parseSectionFromHash("#embedded=1&section=usage&workspaceId=ws-1"), "usage");

    const nav = parseNavFromHash("#embedded=1&section=usage&workspaceId=ws-alpha&action=range:30d");
    assert.equal(nav.section, "usage");
    assert.equal(nav.workspaceId, "ws-alpha");
    assert.equal(nav.action, "range:30d");
    assert.equal(parseUsageRangeFromAction(nav.action), "30d");
  });

  it("accepts valid range actions and ignores invalid or custom actions", () => {
    assert.equal(parseUsageRangeFromAction("range:today"), "today");
    assert.equal(parseUsageRangeFromAction("range:24h"), "24h");
    assert.equal(parseUsageRangeFromAction("range:7d"), "7d");
    assert.equal(parseUsageRangeFromAction("range:90d"), "90d");
    assert.equal(parseUsageRangeFromAction("range:custom"), undefined);
    assert.equal(parseUsageRangeFromAction("range:all"), undefined);
    assert.equal(parseUsageRangeFromAction("new-group"), undefined);
    assert.equal(parseUsageRangeFromAction(undefined), undefined);
  });

  it("preserves scoped jump across bare shell activation echoes and resets on later explicit global jumps", () => {
    let seq = 0;
    const nextSeq = () => ++seq;

    const scoped = resolveNextUsageFocus({ workspaceId: "ws-alpha", action: "range:30d" }, null, 1000, nextSeq);
    assert.deepEqual(scoped.focus, { workspaceId: "ws-alpha", range: "30d", seq: 1 });

    // Immediate identical echo from shell.focus is debounced without changing seq
    const echo = resolveNextUsageFocus({ workspaceId: "ws-alpha", action: "range:30d" }, scoped.dedupe, 1200, nextSeq);
    assert.equal(echo.focus, null);
    assert.equal(seq, 1);

    // Bare shell activation arriving right after a scoped deep-link must NOT wipe workspaceId/range (#22)
    const bareActivation = resolveNextUsageFocus({}, echo.dedupe, 1300, nextSeq);
    assert.equal(bareActivation.focus, null);
    assert.equal(seq, 1);

    // Explicit later unscoped global jump clears workspaceId & range and increments seq
    const globalJump = resolveNextUsageFocus({}, bareActivation.dedupe, 3000, nextSeq);
    assert.deepEqual(globalJump.focus, { seq: 2 });
    assert.equal(globalJump.focus?.workspaceId, undefined);
    assert.equal(globalJump.focus?.secretaryId, undefined);
    assert.equal(globalJump.focus?.range, undefined);

    // Secretary-scoped deep-link preserves secretaryId and range (#22)
    const secScoped = resolveNextUsageFocus({ secretaryId: "sec-chief", action: "range:90d" }, globalJump.dedupe, 3500, nextSeq);
    assert.deepEqual(secScoped.focus, { secretaryId: "sec-chief", range: "90d", seq: 3 });
    const secBareEcho = resolveNextUsageFocus({}, secScoped.dedupe, 3700, nextSeq);
    assert.equal(secBareEcho.focus, null);
    assert.equal(seq, 3);

    // Subsequent scoped deep-link re-applies target workspace & range cleanly
    const reScoped = resolveNextUsageFocus({ workspaceId: "ws-beta", action: "range:90d" }, secBareEcho.dedupe, 4000, nextSeq);
    assert.deepEqual(reScoped.focus, { workspaceId: "ws-beta", range: "90d", seq: 4 });
  });
});
