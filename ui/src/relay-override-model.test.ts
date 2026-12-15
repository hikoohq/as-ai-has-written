import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  CONTEXT_WINDOW_PRESETS,
  areRelayOverridesEqual,
  buildContextWindowComboboxOptions,
  createRelayOverrideSaveQueue,
  formatExactContextWindowTokens,
  isRelayOverridePendingNextTurn,
  normalizeRelayOverride,
  parseContextWindowInput,
  resolveIdentitySupplyMode,
  resolveMergedRelayCapabilities,
  resolveRelayDefaultContextWindow,
  toRelayModelComboboxOptions,
} from "./relay-override-model.js";

describe("relay temporary override model", () => {
  it("strictly parses and formats context window presets and custom positive integers", () => {
    assert.deepEqual(
      CONTEXT_WINDOW_PRESETS.map((p) => [p.label, p.tokens]),
      [
        ["128K", 128_000],
        ["200K", 200_000],
        ["256K", 256_000],
        ["512K", 512_000],
        ["1M", 1_000_000],
      ],
    );

    assert.equal(formatExactContextWindowTokens(128_000), "128K");
    assert.equal(formatExactContextWindowTokens(1_000_000), "1M");
    assert.equal(formatExactContextWindowTokens(272_128), "272128");
    assert.equal(formatExactContextWindowTokens(0), "");
    assert.equal(formatExactContextWindowTokens(undefined), "");

    assert.deepEqual(parseContextWindowInput(""), { ok: true, tokens: null });
    assert.deepEqual(parseContextWindowInput("   "), { ok: true, tokens: null });
    assert.deepEqual(parseContextWindowInput("256K"), { ok: true, tokens: 256_000 });
    assert.deepEqual(parseContextWindowInput("200 k"), { ok: true, tokens: 200_000 });
    assert.deepEqual(parseContextWindowInput("1.5K"), { ok: true, tokens: 1_500 });
    assert.deepEqual(parseContextWindowInput("1M"), { ok: true, tokens: 1_000_000 });
    assert.deepEqual(parseContextWindowInput("1.5m"), { ok: true, tokens: 1_500_000 });
    assert.deepEqual(parseContextWindowInput("300000"), { ok: true, tokens: 300_000 });
    assert.deepEqual(parseContextWindowInput("300,000"), { ok: true, tokens: 300_000 });
    assert.deepEqual(parseContextWindowInput("1,000,000"), { ok: true, tokens: 1_000_000 });

    for (const bad of [
      ",",
      "_",
      "1,5M",
      "1.0000009M",
      "1.0001K",
      "30,00",
      "512_000",
      "0",
      "-128000",
      "0K",
      "0M",
      "0.0M",
      "abc",
      "128MB",
      "12 34",
    ]) {
      assert.deepEqual(parseContextWindowInput(bad), { ok: false }, `expected invalid for "${bad}"`);
    }
  });

  it("normalizes, compares, and detects next-turn rebuild requirements", () => {
    assert.equal(normalizeRelayOverride(undefined), undefined);
    assert.equal(normalizeRelayOverride({ model: "   ", reasoningEffort: "" }), undefined);
    assert.deepEqual(
      normalizeRelayOverride({ model: " gpt-5.4 ", reasoningEffort: " high ", contextWindowTokens: 1_000_000 }),
      { model: "gpt-5.4", reasoningEffort: "high", contextWindowTokens: 1_000_000 },
    );
    assert.equal(areRelayOverridesEqual({ model: "a" }, { model: " a " }), true);
    assert.equal(areRelayOverridesEqual({ model: "a" }, { model: "b" }), false);

    assert.equal(isRelayOverridePendingNextTurn({ model: "gpt-5.4" }, undefined), false);
    assert.equal(
      isRelayOverridePendingNextTurn({ model: "gpt-5.4" }, { recordId: "rec-1", appliedOverride: { model: "gpt-5.4" } }),
      false,
    );
    assert.equal(isRelayOverridePendingNextTurn({ model: "gpt-5.4" }, { recordId: "rec-1" }), true);
    assert.equal(
      isRelayOverridePendingNextTurn(undefined, { recordId: "rec-1", appliedOverride: { model: "gpt-5.4" } }),
      true,
    );
    assert.equal(isRelayOverridePendingNextTurn(undefined, { recordId: "rec-1" }), false);
  });

  it("serializes override saves in order, waits before send, and stops dirty tail on failure", async () => {
    const queue = createRelayOverrideSaveQueue();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // Rapid select model -> reset -> waitForSettled before send
    const p1 = queue.enqueue(async () => {
      order.push("start:select-a");
      await firstGate;
      order.push("done:select-a");
    });
    const p2 = queue.enqueue(async () => {
      order.push("start:reset");
      order.push("done:reset");
    });
    const settledBeforeSend = queue.waitForSettled().then((ok) => {
      order.push(`send:${ok}`);
      return ok;
    });

    await Promise.resolve();
    releaseFirst();
    const [ok1, ok2, sendOk] = await Promise.all([p1, p2, settledBeforeSend]);
    assert.deepEqual([ok1, ok2, sendOk], [true, true, true]);
    assert.deepEqual(order, ["start:select-a", "done:select-a", "start:reset", "done:reset", "send:true"]);

    // Failure in earlier save aborts queued dirty write and blocks send until a fresh action succeeds
    const failLog: string[] = [];
    const errors: unknown[] = [];
    const f1 = queue.enqueue(
      async () => {
        failLog.push("run:bad");
        throw new Error("save failed");
      },
      (err) => errors.push(err),
    );
    const f2 = queue.enqueue(async () => {
      failLog.push("should-not-run");
    });
    const [r1, r2, afterFail] = await Promise.all([f1, f2, queue.waitForSettled()]);
    assert.deepEqual([r1, r2, afterFail], [false, false, false]);
    assert.deepEqual(failLog, ["run:bad"]);
    assert.equal(errors.length, 1);

    // Subsequent new save after failure recovers cleanly
    const recovered = await queue.enqueue(async () => {
      failLog.push("run:recover");
    });
    assert.equal(recovered, true);
    assert.equal(await queue.waitForSettled(), true);
  });

  it("prioritizes identity contextWindowTokens over model candidates and resolves supply/capabilities", () => {
    assert.equal(resolveIdentitySupplyMode({ gateway: "gw-1" }), "gateway");
    assert.equal(resolveIdentitySupplyMode({ accountId: "acc-1" }), "account");
    assert.equal(resolveIdentitySupplyMode({}), "native");

    const merged = resolveMergedRelayCapabilities(
      "codex",
      { codex: { modelOverride: true, contextWindowOverride: true } },
      { codex: { reasoningEfforts: ["low", "medium", "high"], supportedModelProtocols: ["openai-responses"] } },
    );
    assert.deepEqual(merged, {
      modelOverride: true,
      contextWindowOverride: true,
      reasoningEfforts: ["low", "medium", "high"],
      supportedModelProtocols: ["openai-responses"],
    });

    const candidates = [
      { id: "deepseek-v4", contextLength: 1_000_000, protocol: "openai-chat" as const },
      { id: "gpt-5.4", contextWindowTokens: 256_000 },
    ];
    // Identity 512K takes precedence over 1M model candidate
    assert.equal(
      resolveRelayDefaultContextWindow({
        identity: { model: "deepseek-v4", contextWindowTokens: 512_000 },
        effectiveModel: "deepseek-v4",
        candidates,
      }),
      512_000,
    );
    // Unconfigured identity falls back to matched candidate contextLength
    assert.equal(
      resolveRelayDefaultContextWindow({
        identity: { model: "deepseek-v4" },
        effectiveModel: "deepseek-v4",
        candidates,
      }),
      1_000_000,
    );
    assert.equal(
      resolveRelayDefaultContextWindow({
        identity: {},
        effectiveModel: "gpt-5.4",
        candidates,
      }),
      256_000,
    );

    const modelOpts = toRelayModelComboboxOptions(candidates, "deepseek-v4");
    assert.equal(modelOpts.length, 2);
    assert.match(modelOpts[0].description ?? "", /1M/);
    assert.match(modelOpts[1].description ?? "", /256K/);

    const ctxOpts = buildContextWindowComboboxOptions(200_000);
    assert.equal(ctxOpts.length, 5);
    assert.equal(ctxOpts[1].value, "200K");
    assert.match(ctxOpts[1].description ?? "", /200,000/);
  });

  it("ships complete zh-CN and en copy for composers and relay override controls", () => {
    const prevLocale = i18n.get();
    const keys = [
      "written.composer.expandInput",
      "written.composer.collapseInput",
      "written.composer.btnSend",
      "written.composer.btnExec",
      "written.composer.btnSteer",
      "written.composer.hintSteer",
      "written.composer.hintSlash",
      "written.composer.placeholderSteer",
      "written.composer.placeholderQuoteNotes",
      "written.composer.placeholderQuoteReply",
      "written.composer.placeholderSingle",
      "written.composer.placeholderGroup",
      "written.sec.composer.placeholder",
      "written.sec.composer.hint",
      "written.relay.override.modelLabel",
      "written.relay.override.modelAria",
      "written.relay.override.effortLabel",
      "written.relay.override.effortAria",
      "written.relay.override.contextLabel",
      "written.relay.override.contextAria",
      "written.relay.override.default",
      "written.relay.override.defaultTag",
      "written.relay.override.probing",
      "written.relay.override.clearModel",
      "written.relay.override.clearEffort",
      "written.relay.override.clearContext",
      "written.relay.override.effortUnsupportedCurrent",
      "written.relay.override.reset",
      "written.relay.override.nextTurnBadge",
      "written.relay.override.nextTurnTitle",
      "written.relay.override.scopeNote",
      "written.relay.override.scopeTip",
      "written.relay.override.allUnsupported",
      "written.relay.override.contextInvalid",
    ] as const;
    try {
      i18n.set("zh-CN");
      for (const key of keys) {
        assert.notEqual(t(key, "__MISSING__"), "__MISSING__", `missing zh-CN for ${key}`);
      }
      i18n.set("en");
      for (const key of keys) {
        const val = t(key, "__MISSING__");
        assert.notEqual(val, "__MISSING__", `missing en for ${key}`);
        assert.equal(/[\u4e00-\u9fff]/.test(val), false, `Chinese char leaked in en for ${key}: ${val}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });
});
