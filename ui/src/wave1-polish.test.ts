import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { formatVortexError } from "@hikoo-core/ai-weaver-ui/react";
import { findDocRefMatches } from "./doc-refs.js";
import { matchesChannelStateFilter } from "./ExternalChannelsTab.js";
import { buildQuotaAuthLoginNavPayload } from "./identity-jump.js";
import {
  hasAuthQuotaError,
  pickPreferredInteractiveIdentity,
  toIdentityOption,
  type QuotaPoolAccountSummary,
} from "./identity-options.js";
import {
  buildMemberTelemetryDisplay,
  resolveEffectiveModelEffort,
  resolveRelayHeaderTelemetry,
} from "./MemberTelemetryChip.js";
import { isSecretaryIdentityReady } from "./pending-setup.js";
import { resolveProgressErrorFieldLabel } from "./ProgressEditorDrawer.js";
import { formatMemberQuotaPill } from "./quota-alert-model.js";
import { INTERNAL_DELIVERY_REASONS, type StandardIdentityItem } from "./types.js";

const HAN_RE = /[\u4e00-\u9fff]/;

describe("Wave 1 Track 1 polish regressions (as-ai-has-written)", () => {
  it("U-4: INTERNAL_DELIVERY_REASONS covers normal queued delivery codes", () => {
    for (const code of [
      "SENDING",
      "STEER_SENDING",
      "STEER_INJECTED",
      "STEER_QUEUED",
      "STEER_FALLBACK_QUEUED",
      "USER_QUEUED",
      "USER_INTERRUPT_QUEUED",
      "READ_ACKNOWLEDGED",
      "USER_REQUESTED_RESEND",
      "IDLE_WATCH_LEAD",
      "MEMBER_CONFIRMED",
    ]) {
      assert.equal(INTERNAL_DELIVERY_REASONS.has(code), true, `missing internal reason: ${code}`);
    }
    assert.equal(INTERNAL_DELIVERY_REASONS.has("SESSION_CRASHED"), false);
  });

  it("U-5: resolveEffectiveModelEffort applies precedence and MemberTelemetryChip renders standby model+effort", () => {
    assert.deepEqual(resolveEffectiveModelEffort({}), {});

    assert.deepEqual(
      resolveEffectiveModelEffort({
        activeIdentity: { model: "claude-sonnet-4-6", reasoningEffort: "high" },
      }),
      {
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
        label: "claude-sonnet-4-6 (high)",
      },
    );

    assert.deepEqual(
      resolveEffectiveModelEffort({
        metrics: { model: "claude-opus-4-6" },
        activeIdentity: { model: "claude-sonnet-4-6", reasoningEffort: "medium" },
      }),
      {
        model: "claude-opus-4-6",
        reasoningEffort: "medium",
        label: "claude-opus-4-6 (medium)",
      },
    );

    assert.deepEqual(
      resolveEffectiveModelEffort({
        overrideModel: "gpt-5.4",
        overrideEffort: "xhigh",
        metrics: { model: "claude-opus-4-6" },
        activeIdentity: { model: "claude-sonnet-4-6", reasoningEffort: "low" },
      }),
      {
        model: "gpt-5.4",
        reasoningEffort: "xhigh",
        label: "gpt-5.4 (xhigh)",
      },
    );

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const emptyDisplay = buildMemberTelemetryDisplay({ variant: "compact" });
      assert.equal(emptyDisplay, null);

      const compactDisplay = buildMemberTelemetryDisplay({
        variant: "compact",
        activeIdentity: { model: "gpt-5.4", reasoningEffort: "high" },
      });
      assert.ok(compactDisplay);
      assert.equal(compactDisplay.effectiveModel.label, "gpt-5.4 (high)");
      assert.match(compactDisplay.tooltipLabel, /gpt-5\.4/);
      assert.match(compactDisplay.tooltipLabel, /high/);

      i18n.set("en");
      const headerEn = buildMemberTelemetryDisplay({
        variant: "header",
        activeIdentity: { model: "claude-opus-4-6", reasoningEffort: "high" },
      });
      assert.ok(headerEn);
      assert.equal(headerEn.effectiveModel.label, "claude-opus-4-6 (high)");
      assert.match(headerEn.tooltipLabel, /Model claude-opus-4-6/);
      assert.match(headerEn.tooltipLabel, /Effort high/);
      assert.equal(HAN_RE.test(headerEn.tooltipLabel), false, `EN telemetry tooltip leaked Han: ${headerEn.tooltipLabel}`);
    } finally {
      i18n.set(prevLocale);
    }

    // Relay header must not mix active running turn A's model with composer pre-selected identity B's effort
    const activeA = { model: "claude-opus-4-6", reasoningEffort: "low" };
    const nextB = { model: "gpt-5.4", reasoningEffort: "xhigh" };
    const runningTelemetry = resolveRelayHeaderTelemetry({
      isActiveTurn: true,
      activeMetrics: { model: "claude-opus-4-6" },
      persistedIdentityKey: "identity:a",
      persistedIdentity: activeA,
      persistedOverride: { reasoningEffort: "medium" },
      selectedIdentityKey: "identity:b",
      selectedIdentity: nextB,
      selectedOverride: { model: "gpt-5.4", reasoningEffort: "xhigh" },
    });
    assert.deepEqual(resolveEffectiveModelEffort(runningTelemetry), {
      model: "claude-opus-4-6",
      reasoningEffort: "medium",
      label: "claude-opus-4-6 (medium)",
    });

    // When idle and composer pre-selected B != last persisted A, drop A's stale metrics so B renders cleanly
    const idleSwitchedTelemetry = resolveRelayHeaderTelemetry({
      isActiveTurn: false,
      activeMetrics: { model: "claude-opus-4-6" },
      persistedIdentityKey: "identity:a",
      persistedIdentity: activeA,
      selectedIdentityKey: "identity:b",
      selectedIdentity: nextB,
      selectedOverride: { reasoningEffort: "xhigh" },
    });
    assert.equal(idleSwitchedTelemetry.metrics, undefined);
    assert.deepEqual(resolveEffectiveModelEffort(idleSwitchedTelemetry), {
      model: "gpt-5.4",
      reasoningEffort: "xhigh",
      label: "gpt-5.4 (xhigh)",
    });
  });

  it("recognizes document references in message text", () => {
    const knownDocNames = new Set(["001-plan.md", "001-plan-v2.md", "notes.md"]);
    const text = "See `docs/001-plan-v2.md`, ./docs/001-plan.md, and notes.md for details.";
    const first = findDocRefMatches(text, knownDocNames);
    const second = findDocRefMatches(text, knownDocNames);
    assert.deepEqual(second, first);
    assert.deepEqual(
      first.map((span) => span.docName),
      ["001-plan-v2.md", "001-plan.md", "notes.md"],
    );
  });

  it("#19: propagates auth quota errors cleanly and avoids picking auth-broken default identities", () => {
    const now = Date.parse("2026-06-01T00:00:00.000Z");
    const authQuota: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-auth",
      state: "unknown",
      source: "adapter-query",
      checkedAt: "2026-06-01T00:00:00.000Z",
      errorKind: "auth",
      message: "Token expired",
    };
    const exhaustedQuota: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-ex",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: "2026-06-01T00:00:00.000Z",
      resetsAt: "2026-06-01T05:00:00.000Z",
    };

    const accounts: QuotaPoolAccountSummary[] = [
      { id: "acc-auth", targetId: "codex", enabled: true, priority: 1, lastAuthState: "logged-out", quota: authQuota },
      { id: "acc-ex", targetId: "codex", enabled: true, priority: 2, lastAuthState: "logged-in", quota: exhaustedQuota },
    ];
    const poolIdentity = {
      id: "identity:codex-pool",
      ref: { identity: "codex-pool" },
      name: "Codex Pool",
      targetId: "codex",
      accountPool: true,
      issues: [],
    };
    const healthyIdentity = {
      id: "identity:claude-ok",
      ref: { identity: "claude-ok" },
      name: "Claude OK",
      targetId: "claude-code",
      issues: [],
    };

    const opt = toIdentityOption(poolIdentity, undefined, undefined, accounts, now);
    assert.equal(opt.quotaState, undefined);
    assert.equal(opt.hasIssue, true);
    assert.equal(opt.quota?.errorKind, "auth");
    assert.equal(hasAuthQuotaError(poolIdentity, undefined, accounts, now), true);

    const picked = pickPreferredInteractiveIdentity([poolIdentity, healthyIdentity], undefined, {
      quotaAccounts: accounts,
      nowMs: now,
    });
    assert.equal(picked, "identity:claude-ok");

    const pill = formatMemberQuotaPill(authQuota, null, now);
    assert.ok(pill);
    assert.equal(pill.level, "auth");

    const authLoginNav = buildQuotaAuthLoginNavPayload(
      { identity: "codex-pool" },
      [{ ref: { identity: "codex-pool" }, name: "Codex Pool", default: false }],
      "written-chat",
    );
    assert.deepEqual(authLoginNav, {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: "codex-pool",
      action: "login",
      returnPageId: "written-chat",
    });
    assert.equal("section" in authLoginNav, false, "shell.navigate to path-of-ai must never pass invalid section");

    const fallbackLoginNav = buildQuotaAuthLoginNavPayload({ identity: "unknown" }, [], "written-chat");
    assert.deepEqual(fallbackLoginNav, {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      returnPageId: "written-chat",
    });
  });

  it("#73: isSecretaryIdentityReady distinguishes draft/pending vs ready identities", () => {
    const pendingIdent = {
      id: "identity:draft-id",
      ref: { identity: "draft-id" },
      name: "Draft ID",
      pendingSetup: true,
      issues: [],
    } as unknown as StandardIdentityItem;
    const readyIdent = {
      id: "identity:ready-id",
      ref: { identity: "ready-id" },
      name: "Ready ID",
      targetId: "codex",
      issues: [],
    } as unknown as StandardIdentityItem;

    assert.equal(isSecretaryIdentityReady({ identity: null, harness: null }, [readyIdent]), false);
    assert.equal(isSecretaryIdentityReady({ identity: "draft-id" }, [pendingIdent, readyIdent]), false);
    assert.equal(isSecretaryIdentityReady({ identity: "ready-id" }, [pendingIdent, readyIdent]), true);
    assert.equal(
      isSecretaryIdentityReady(
        { identity: "draft-id", fallbackIdentities: ["ready-id"] },
        [pendingIdent, readyIdent],
      ),
      true,
    );
  });

  it("#81: maps progress error field labels", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhMsg = formatVortexError(
        {
          code: "INVALID_ARGUMENT",
          message: "Invalid input",
          details: {
            issues: [
              { path: ["progress", "title"], message: "too long" },
              { path: ["progress", "steps", 0, "doc"], message: "invalid" },
            ],
          },
        },
        undefined,
        { fieldLabels: resolveProgressErrorFieldLabel },
      );
      assert.match(zhMsg, /进展标题/);
      assert.match(zhMsg, /第 1 项步骤 · 关联文档/);
      assert.equal(zhMsg.includes("progress.steps.0.doc"), false, `raw indexed path leaked: ${zhMsg}`);

      i18n.set("en");
      const enMsg = formatVortexError(
        {
          code: "INVALID_ARGUMENT",
          message: "Invalid input",
          details: {
            issues: [
              { path: ["progress", "title"], message: "too long" },
              { path: ["progress", "steps", 0, "doc"], message: "invalid" },
            ],
          },
        },
        undefined,
        { fieldLabels: resolveProgressErrorFieldLabel },
      );
      assert.match(enMsg, /Progress Title/);
      assert.match(enMsg, /Step 1 · Linked Doc/);
      assert.equal(enMsg.includes("progress.steps.0.doc"), false, `raw indexed path leaked in EN: ${enMsg}`);
      assert.equal(HAN_RE.test(enMsg), false, `EN fieldLabels leaked Han: ${enMsg}`);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#102: matchesChannelStateFilter includes reconnecting accounts with lastError under error filter", () => {
    assert.equal(matchesChannelStateFilter({ state: "error" }, ["error"]), true);
    assert.equal(
      matchesChannelStateFilter({ state: "reconnecting", lastError: "401 Unauthorized" }, ["error"]),
      true,
    );
    assert.equal(matchesChannelStateFilter({ state: "reconnecting", lastError: "  " }, ["error"]), false);
    assert.equal(matchesChannelStateFilter({ state: "connected", lastError: "old" }, ["error"]), false);
    assert.equal(matchesChannelStateFilter({ state: "stopped" }, []), true);
  });
});
