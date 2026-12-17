import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { prioritizeSlotsForHarness } from "./onboarding-nav.js";
import {
  applyTopRecommendations,
  buildSecretaryImportIdentityParams,
  buildTemplateImportResolutions,
  clampRouteReasoningEffort,
  countResolvedSlots,
  createInitialSlotSelections,
  DEFAULT_MISSING_IDENTITY_POLICY,
  formatMarketSlotLabel,
  partitionSlotCandidates,
  previewSeatChainResolution,
  resolutionFromManualKey,
  resolveCandidateLiveView,
  selectCandidateForSlot,
  selectKeepForSlot,
  selectManualForSlot,
  shouldRenderSeatChainAuditPanel,
  summarizePlannedDerivations,
  summarizeSeatChainAudit,
  updateDerivedCandidateModel,
  type IdentityReplacementCandidate,
  type MissingIdentitySlot,
  type SeatChainAudit,
} from "./market-identity-replace.js";

const tier1 = {
  key: "existing:dsh-ds-high",
  tier: 1 as const,
  source: "existing-identity" as const,
  identityId: "dsh-ds-high",
  name: "DeepSeek 高推理",
  harnessId: "dsh",
  targetId: "dsh-cli",
  model: "deepseek-chat",
  reasoningEffort: "high",
  exactEffortMatch: true,
};
const tier2 = {
  key: "harness:opencode:deepseek-chat",
  tier: 2 as const,
  source: "local-harness" as const,
  harnessId: "opencode",
  harnessName: "OpenCode",
  targetId: "opencode-cli",
  model: "deepseek-chat",
  reasoningEffort: "high",
  suggestedIdentityId: "author-ds-opencode",
  suggestedName: "DeepSeek (OpenCode)",
};
const tier3 = {
  key: "gateway:ds-pool:dsh:deepseek-chat",
  tier: 3 as const,
  source: "gateway-harness" as const,
  gatewayId: "ds-pool",
  gatewayName: "万径通 DeepSeek 组",
  gatewayEntryKind: "group" as const,
  protocol: "openai-chat" as const,
  harnessId: "dsh",
  harnessName: "DSH",
  targetId: "dsh-cli",
  model: "deepseek-chat",
  suggestedIdentityId: "author-ds-ds-pool",
  suggestedName: "DeepSeek (万径通)",
};

const sampleSlots: MissingIdentitySlot[] = [
  {
    slotKey: "lead",
    slotLabel: "架构师",
    missingIdentityId: "author-ds",
    hint: { harness: "claude-code-cli", model: "deepseek-chat", reasoningEffort: "high" },
    candidates: [tier1, tier2, tier3],
  },
  {
    slotKey: "dev-a",
    slotLabel: "后端 A",
    missingIdentityId: "author-ds-2",
    hint: { model: "deepseek-chat", reasoningEffort: "high" },
    candidates: [tier2, tier3],
  },
  {
    slotKey: "dev-b",
    slotLabel: "后端 B",
    missingIdentityId: "author-ds-2",
    hint: { model: "deepseek-chat", reasoningEffort: "high" },
    candidates: [tier2],
  },
  { slotKey: "qa", slotLabel: "测试员", missingIdentityId: "unknown-legacy", candidates: [] },
];

describe("market-identity-replace frontend state model", () => {
  it("defaults every missing slot to keep without silently opting into replacement or derivation", () => {
    const initial = createInitialSlotSelections(sampleSlots);
    assert.deepEqual(countResolvedSlots(sampleSlots, initial), { resolved: 0, total: 4 });
    assert.equal(buildTemplateImportResolutions(sampleSlots, initial), undefined);
    assert.deepEqual(summarizePlannedDerivations(sampleSlots, initial), []);
  });

  it("prioritizes a recommended harness within each tier while keeping every slot unchanged by default", () => {
    const claudeCandidate = { ...tier2, key: "harness:claude:chat", harnessId: "claude" };
    const codexCandidate = { ...tier2, key: "harness:codex:chat", harnessId: "codex" };
    const anotherOpenCodeCandidate = { ...tier2, key: "harness:opencode:chat-2" };
    const candidates = [tier1, claudeCandidate, tier2, codexCandidate, anotherOpenCodeCandidate, tier3];
    const slots = [
      {
        ...sampleSlots[0],
        candidates: [...candidates],
      },
      ...sampleSlots.slice(1),
    ];
    const prioritized = prioritizeSlotsForHarness(slots, "opencode", true);
    assert.deepEqual(prioritized[0].candidates, [tier1, tier2, anotherOpenCodeCandidate, claudeCandidate, codexCandidate, tier3]);
    assert.deepEqual(slots[0].candidates, candidates);
    assert.deepEqual(prioritizeSlotsForHarness(slots, "opencode", false), slots);
    assert.deepEqual(prioritizeSlotsForHarness(slots, "missing"), slots);
    assert.deepEqual(prioritizeSlotsForHarness(slots), slots);
    const initial = createInitialSlotSelections(prioritized);
    assert.ok(Object.values(initial).every((entry) => entry.resolution.mode === "keep"));
    assert.equal(buildTemplateImportResolutions(prioritized, initial), undefined);
  });

  it("deduplicates identical planned derivations across seats and maps manual/keep choices", () => {
    let state = applyTopRecommendations(createInitialSlotSelections(sampleSlots), sampleSlots);
    assert.deepEqual(countResolvedSlots(sampleSlots, state), { resolved: 3, total: 4 });
    const derivations = summarizePlannedDerivations(sampleSlots, state);
    assert.equal(derivations.length, 1);
    assert.deepEqual(derivations[0].slotLabels, ["后端 A", "后端 B"]);

    state = selectCandidateForSlot(state, "dev-b", tier3);
    assert.equal(summarizePlannedDerivations(sampleSlots, state).length, 2);

    state = selectManualForSlot(state, "qa", "harness:codex");
    const resolutions = buildTemplateImportResolutions(sampleSlots, state)!;
    assert.deepEqual(resolutions.qa, { mode: "harness", harnessId: "codex" });
    assert.deepEqual(resolutions.lead, { mode: "existing", identityId: "dsh-ds-high" });

    state = selectKeepForSlot(state, "lead");
    assert.equal(state.lead.resolution.mode, "keep");
  });

  it("builds mutually-exclusive secretary import identity params", () => {
    const secSlot: MissingIdentitySlot = {
      slotKey: "secretary",
      slotLabel: "总管",
      missingIdentityId: "remote-sec",
      candidates: [tier3],
    };
    const secState = selectCandidateForSlot(createInitialSlotSelections([secSlot]), "secretary", tier3);
    const params = buildSecretaryImportIdentityParams({
      missingSlot: secSlot,
      slotState: secState.secretary,
      fallbackManualKey: "identity:ignored-when-missing-slot-present",
    });
    assert.equal(params.identity, undefined);
    assert.equal(params.harness, undefined);
    assert.equal(params.identityResolution?.mode, "derive-gateway");

    assert.deepEqual(
      buildSecretaryImportIdentityParams({ missingSlot: null, fallbackManualKey: "identity:local-sec" }),
      { identity: "local-sec", harness: null },
    );
  });

  it("summarizes whole-chain audit in natural zh/en copy and updates when primary is explicitly resolved", () => {
    const founderAudit: SeatChainAudit = {
      slotKey: "lead",
      slotLabel: "架构猫猫",
      entries: [
        { position: 0, role: "primary", templateIdentityId: "opus-main", status: "missing", hint: { model: "claude-opus-4" } },
        { position: 1, role: "fallback", fallbackRank: 1, templateIdentityId: "sonnet-1", status: "exact", resolvedIdentityId: "sonnet-1", resolvedIdentityName: "Sonnet 1" },
        { position: 2, role: "fallback", fallbackRank: 2, templateIdentityId: "gpt-2", status: "missing", hint: { model: "gpt-5.4" } },
        { position: 3, role: "fallback", fallbackRank: 3, templateIdentityId: "gemini-3", status: "matched-existing", resolvedIdentityId: "local-gemini", resolvedIdentityName: "本地 Gemini" },
      ],
      hasMissing: true,
    };

    assert.equal(DEFAULT_MISSING_IDENTITY_POLICY, "keep");

    const zh = summarizeSeatChainAudit(founderAudit, undefined, "zh-CN");
    assert.equal(zh.hasMissing, true);
    assert.deepEqual(zh.missingLabels, ["主身份", "2 号副身份"]);
    assert.deepEqual(zh.availableLabels, ["1 号副身份", "3 号副身份"]);
    assert.equal(zh.promptText, "你没有主身份和2 号副身份，但你有1 号副身份和3 号副身份，是否要清除没有的身份？");

    const en = summarizeSeatChainAudit(founderAudit, undefined, "en");
    assert.equal(
      en.promptText,
      "You are missing primary identity and fallback #2, but you have fallback #1 and fallback #3. Clear the missing identities?",
    );

    // When user explicitly picks a replacement for primary, only fallback #2 remains missing
    const withExplicit = summarizeSeatChainAudit(
      founderAudit,
      { mode: "existing", identityId: "my-custom-main" },
      "zh-CN",
    );
    assert.deepEqual(withExplicit.missingLabels, ["2 号副身份"]);
    assert.deepEqual(withExplicit.availableLabels, ["主身份", "1 号副身份", "3 号副身份"]);
  });

  it("previews 'clear' by removing missing items and shifting remaining available identities forward in order", () => {
    const audit: SeatChainAudit = {
      slotKey: "lead",
      slotLabel: "架构猫猫",
      entries: [
        { position: 0, role: "primary", templateIdentityId: "opus-main", status: "missing", hint: { model: "claude-opus-4" } },
        { position: 1, role: "fallback", fallbackRank: 1, templateIdentityId: "sonnet-1", status: "exact", resolvedIdentityId: "sonnet-1", resolvedIdentityName: "Sonnet 1" },
        { position: 2, role: "fallback", fallbackRank: 2, templateIdentityId: "gpt-2", status: "missing", hint: { model: "gpt-5.4" } },
        { position: 3, role: "fallback", fallbackRank: 3, templateIdentityId: "gemini-3", status: "matched-existing", resolvedIdentityId: "local-gemini", resolvedIdentityName: "本地 Gemini" },
      ],
      hasMissing: true,
    };

    const cleared = previewSeatChainResolution(audit, "clear");
    assert.deepEqual(cleared.primary, {
      id: "sonnet-1",
      label: "Sonnet 1",
      status: "available",
      promotedFromRank: 1,
    });
    assert.deepEqual(cleared.fallbacks, [
      {
        id: "local-gemini",
        label: "本地 Gemini",
        status: "mapped",
        sourceRank: 3,
      },
    ]);

    // When user explicitly replaces primary, fallbacks stay in fallback list (deduped against primary)
    const clearedWithExplicit = previewSeatChainResolution(audit, "clear", {
      mode: "existing",
      identityId: "sonnet-1",
    });
    assert.equal(clearedWithExplicit.primary.id, "sonnet-1");
    assert.equal(clearedWithExplicit.primary.promotedFromRank, undefined);
    assert.deepEqual(
      clearedWithExplicit.fallbacks.map((f) => f.id),
      ["local-gemini"],
    );

    // Entire chain missing under 'clear' yields empty primary and no fallbacks
    const allMissing: SeatChainAudit = {
      slotKey: "qa",
      slotLabel: "测试员",
      entries: [
        { position: 0, role: "primary", templateIdentityId: "missing-0", status: "missing" },
        { position: 1, role: "fallback", fallbackRank: 1, templateIdentityId: "missing-1", status: "missing" },
      ],
      hasMissing: true,
    };
    const emptyClear = previewSeatChainResolution(allMissing, "clear");
    assert.equal(emptyClear.primary.status, "empty");
    assert.deepEqual(emptyClear.fallbacks, []);

    // U1: 'clear' without explicit choice preserves original matched-existing primary instead of silent rebind
    const matchedPrimary: SeatChainAudit = {
      slotKey: "lead",
      slotLabel: "架构猫猫",
      entries: [
        {
          position: 0,
          role: "primary",
          templateIdentityId: "opus-main",
          status: "matched-existing",
          resolvedIdentityId: "local-opus",
          resolvedIdentityName: "本地 Opus",
          hint: { model: "claude-opus-4" },
        },
        {
          position: 1,
          role: "fallback",
          fallbackRank: 1,
          templateIdentityId: "sonnet-1",
          status: "exact",
          resolvedIdentityId: "sonnet-1",
          resolvedIdentityName: "Sonnet 1",
        },
      ],
      hasMissing: false,
    };
    const clearedMatched = previewSeatChainResolution(matchedPrimary, "clear");
    assert.deepEqual(clearedMatched.primary, {
      id: "opus-main",
      label: "opus-main",
      status: "pending",
      hintModel: "claude-opus-4",
    });
    assert.deepEqual(
      clearedMatched.fallbacks.map((f) => f.id),
      ["sonnet-1"],
    );
  });

  it("previews 'keep' by preserving the full ordered chain (including missing IDs & model hints) without silently replacing primary", () => {
    const audit: SeatChainAudit = {
      slotKey: "secretary",
      slotLabel: "总管秘书",
      entries: [
        // Even if primary has matched-existing, 'keep' must NOT silently substitute primary unless user explicitly selects it
        { position: 0, role: "primary", templateIdentityId: "opus-main", status: "matched-existing", resolvedIdentityId: "local-opus", resolvedIdentityName: "本地 Opus", hint: { model: "claude-opus-4" } },
        { position: 1, role: "fallback", fallbackRank: 1, templateIdentityId: "sonnet-1", status: "exact", resolvedIdentityId: "sonnet-1", resolvedIdentityName: "Sonnet 1" },
        { position: 2, role: "fallback", fallbackRank: 2, templateIdentityId: "gpt-2", status: "missing", hint: { model: "gpt-5.4" } },
        { position: 3, role: "fallback", fallbackRank: 3, templateIdentityId: "gemini-3", status: "matched-existing", resolvedIdentityId: "local-gemini", resolvedIdentityName: "本地 Gemini", hint: { model: "gemini-2.5-pro" } },
      ],
      hasMissing: true,
    };

    const kept = previewSeatChainResolution(audit, "keep");
    assert.deepEqual(kept.primary, {
      id: "opus-main",
      label: "opus-main",
      status: "pending",
      hintModel: "claude-opus-4",
    });
    assert.deepEqual(kept.fallbacks, [
      { id: "sonnet-1", label: "Sonnet 1", status: "available", sourceRank: 1 },
      { id: "gpt-2", label: "gpt-2", status: "pending", sourceRank: 2, hintModel: "gpt-5.4" },
      { id: "local-gemini", label: "本地 Gemini", status: "mapped", sourceRank: 3, hintModel: "gemini-2.5-pro" },
    ]);

    // When a matched-existing fallback collides with the chosen primary, 'keep' preserves the raw template ID as pending
    const manualRes = resolutionFromManualKey("identity:local-gemini");
    const keptCollision = previewSeatChainResolution(audit, "keep", manualRes);
    assert.equal(keptCollision.primary.id, "local-gemini");
    assert.equal(keptCollision.fallbacks[2].id, "gemini-3");
    assert.equal(keptCollision.fallbacks[2].status, "pending");
  });

  it("hides seat chain audit panel for healthy single-identity templates without policy and shows when missing, multi-slot, or policy exists", () => {
    const healthySingle: SeatChainAudit = {
      slotKey: "dev",
      slotLabel: "开发",
      entries: [{ position: 0, role: "primary", templateIdentityId: "id-dev", status: "exact", resolvedIdentityId: "id-dev" }],
      hasMissing: false,
    };
    const healthyMulti: SeatChainAudit = {
      slotKey: "arch",
      slotLabel: "架构",
      entries: [
        { position: 0, role: "primary", templateIdentityId: "id-a", status: "exact", resolvedIdentityId: "id-a" },
        { position: 1, role: "fallback", fallbackRank: 1, templateIdentityId: "id-b", status: "exact", resolvedIdentityId: "id-b" },
      ],
      hasMissing: false,
    };
    const missingSingle: SeatChainAudit = {
      slotKey: "qa",
      slotLabel: "测试",
      entries: [{ position: 0, role: "primary", templateIdentityId: "id-missing", status: "missing" }],
      hasMissing: true,
    };

    assert.equal(shouldRenderSeatChainAuditPanel([healthySingle]), false);
    assert.equal(shouldRenderSeatChainAuditPanel([healthySingle], { mode: "prompt", maxWaitHours: 10 }), true);
    assert.equal(shouldRenderSeatChainAuditPanel([healthySingle, healthyMulti]), true);
    assert.equal(shouldRenderSeatChainAuditPanel([healthySingle, missingSingle]), true);
  });

  it("formats market slot labels without leaking {identity} placeholders on hit or missing", () => {
    assert.equal(formatMarketSlotLabel("审核{identity}", "rev", "大圣女"), "审核大圣女");
    assert.equal(formatMarketSlotLabel("审核{identity}", "rev", ""), "审核");
    assert.equal(formatMarketSlotLabel("常识裁判{identity} A", "judge-a"), "常识裁判 A");
    assert.equal(formatMarketSlotLabel("{identity}", "seat-1"), "seat-1");
    assert.equal(formatMarketSlotLabel("方向负责猫猫", "track-neko", "猫猫"), "方向负责猫猫");
  });

  it("clamps route reasoning effort per Contract A, allows free Tier 2/3 substitute model switching, and skips non-same-model in bulk top-pick", () => {
    assert.deepEqual(clampRouteReasoningEffort("max", ["low", "medium", "high"]), {
      value: "high",
      clamped: true,
      reason: "clamped-down",
    });
    assert.deepEqual(clampRouteReasoningEffort("minimal", ["low", "high"]), {
      value: "low",
      clamped: true,
      reason: "clamped-up-lowest",
    });
    assert.deepEqual(clampRouteReasoningEffort("high", []), {
      value: undefined,
      clamped: false,
      reason: "unsupported-empty",
    });

    const substituteTier1: IdentityReplacementCandidate = {
      ...tier1,
      key: "existing:other-model",
      identityId: "other-model",
      model: "qwen3",
      sameModel: false,
      sameEngine: false,
      recommendedHarness: "claude-code",
      recommendedEffort: "max",
      effortDiffers: true,
    };
    const gwCandidate: Extract<IdentityReplacementCandidate, { tier: 3 }> = {
      ...tier3,
      model: "glm-5",
      sameModel: true,
      reasoningEffort: "high",
      requestedReasoningEffort: "max",
      effortClamped: true,
      supportedEfforts: ["low", "medium", "high"],
      availableModels: [
        { id: "glm-5", label: "GLM-5", supportedEfforts: ["low", "medium", "high"] },
        { id: "kimi-k2.5", label: "Kimi K2.5", supportedEfforts: ["low", "medium"] },
        { id: "plain-fast", label: "Plain Fast", supportedEfforts: [] },
      ],
    };

    const slots: MissingIdentitySlot[] = [
      {
        slotKey: "sub-only",
        slotLabel: "平替席",
        missingIdentityId: "author-missing",
        hint: { model: "claude-opus-4-6", reasoningEffort: "max" },
        candidates: [substituteTier1],
      },
      {
        slotKey: "gw-seat",
        slotLabel: "跨网关席",
        missingIdentityId: "author-glm",
        hint: { model: "zhipu/glm-5", reasoningEffort: "max" },
        candidates: [gwCandidate],
      },
    ];

    // applyTopRecommendations only auto-picks same-model candidates and never silently picks unrelated models
    const autoPicked = applyTopRecommendations(createInitialSlotSelections(slots), slots);
    assert.equal(autoPicked["sub-only"].resolution.mode, "keep");
    assert.equal(autoPicked["gw-seat"].resolution.mode, "derive-gateway");

    // User can freely switch the selected gateway route to a substitute model and effort re-clamps per Contract A
    const switchedToKimi = updateDerivedCandidateModel(autoPicked, "gw-seat", gwCandidate, "kimi-k2.5", "max");
    assert.deepEqual(switchedToKimi["gw-seat"].resolution, {
      mode: "derive-gateway",
      gatewayId: "ds-pool",
      harnessId: "dsh",
      model: "kimi-k2.5",
      reasoningEffort: "medium",
      name: "DeepSeek (万径通)",
      id: "author-ds-ds-pool",
    });
    const summary = summarizePlannedDerivations(slots, switchedToKimi);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].model, "kimi-k2.5");
    assert.equal(summary[0].reasoningEffort, "medium");
    assert.equal(summary[0].requestedReasoningEffort, "max");
    assert.equal(summary[0].effortClamped, true);

    // Switching to a model with explicit empty supportedEfforts clears reasoningEffort
    const switchedToPlain = updateDerivedCandidateModel(switchedToKimi, "gw-seat", gwCandidate, "plain-fast", "max");
    assert.equal(
      switchedToPlain["gw-seat"].resolution.mode === "derive-gateway"
        ? switchedToPlain["gw-seat"].resolution.reasoningEffort
        : "unexpected",
      undefined,
    );

    // X1: resolveCandidateLiveView updates activeSameModel live when switching derived route model from glm-5 -> kimi-k2.5
    const beforeSwitchView = resolveCandidateLiveView(gwCandidate, slots[1], autoPicked["gw-seat"]);
    assert.equal(beforeSwitchView.activeSameModel, true);
    assert.equal(beforeSwitchView.isClamped, true);

    const afterSwitchView = resolveCandidateLiveView(gwCandidate, slots[1], switchedToKimi["gw-seat"]);
    assert.equal(afterSwitchView.activeModel, "kimi-k2.5");
    assert.equal(afterSwitchView.activeSameModel, false);
    assert.equal(afterSwitchView.activeEffort, "medium");
    assert.equal(afterSwitchView.isClamped, true);

    const plainView = resolveCandidateLiveView(gwCandidate, slots[1], switchedToPlain["gw-seat"]);
    assert.equal(plainView.activeSameModel, false);
    assert.equal(plainView.isEffortUnsupportedEmpty, true);

    // X2: partitionSlotCandidates places same-model routes ahead of non-same-model Tier 1 substitutes
    const partitioned = partitionSlotCandidates([substituteTier1, gwCandidate]);
    assert.deepEqual(
      partitioned.sameModel.map((c) => c.key),
      [gwCandidate.key],
    );
    assert.deepEqual(
      partitioned.substitutes.map((c) => c.key),
      [substituteTier1.key],
    );
  });
});
