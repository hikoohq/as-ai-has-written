import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { supportsTuiResume } from "@hikoo-core/ai-law-contracts";
import { resolveTuiCapabilities, type TuiCapabilitiesMap } from "./tui-capabilities.js";

const CAPS: TuiCapabilitiesMap = {
  "kimi-cli": { openTui: true, tuiResume: true },
  "cursor-cli": { openTui: true, tuiResume: true },
  "auggie-cli": { openTui: true, tuiResume: false },
  "trae-cli": { openTui: false, tuiResume: false },
  "cursor-desktop": { openTui: false },
};

describe("capability-driven TUI takeover resolution", () => {
  it("enables takeover for any engine declaring openTui + tuiResume without hardcoded allowlists", () => {
    assert.equal(supportsTuiResume(resolveTuiCapabilities("kimi-cli", CAPS)), true);
    assert.equal(supportsTuiResume(resolveTuiCapabilities("cursor-cli", CAPS)), true);
  });

  it("blocks takeover when openTui is true but tuiResume is false or omitted", () => {
    assert.equal(supportsTuiResume(resolveTuiCapabilities("auggie-cli", CAPS)), false);
    assert.equal(supportsTuiResume(resolveTuiCapabilities("trae-cli", CAPS)), false);
    assert.equal(supportsTuiResume(resolveTuiCapabilities("cursor-desktop", CAPS)), false);
    assert.equal(supportsTuiResume(resolveTuiCapabilities("unknown-engine", CAPS)), false);
    assert.equal(supportsTuiResume(resolveTuiCapabilities(undefined, CAPS)), false);
  });

  it("prefers live status/snapshot overrides over catalog capabilities", () => {
    assert.deepEqual(
      resolveTuiCapabilities("kimi-cli", CAPS, { openTui: true, tuiResume: false }),
      { openTui: true, tuiResume: false },
    );
    assert.equal(
      supportsTuiResume(resolveTuiCapabilities("kimi-cli", CAPS, { openTui: true, tuiResume: false })),
      false,
    );
    assert.equal(
      supportsTuiResume(resolveTuiCapabilities("unknown-engine", CAPS, undefined, { openTui: true, tuiResume: true })),
      true,
    );
  });
});
