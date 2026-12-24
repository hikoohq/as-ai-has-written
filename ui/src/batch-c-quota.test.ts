import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { GatewayQuotaSnapshot, UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { i18n, stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  applyGatewayQuotaEvent,
  applyQuotaAccountsFromRefresh,
  hasMemberQuotaScope,
  isExplicitGatewayInvalidation,
  mergeQuotaSnapshot,
  mergeQuotaSnapshots,
  reconcileQuotaMapFromRefresh,
  removeQuotaSnapshot,
  resolveIdentityQuotaScope,
  resolveTemplatesTabNav,
  toIdentityOption,
  type QuotaPoolAccountSummary,
} from "./identity-options.js";
import {
  projectIncomingQuotaForIdentity,
  shouldApplySecretaryQuotaUpdate,
} from "./quota-auto-refresh.js";
import {
  buildSecretaryQuotaRefreshCall,
  formatLocalizedQuotaAlertBody,
  formatQuotaAlertSummary,
  formatQuotaTelemetrySnippet,
  formatQuotaUnitValue,
  isQuotaAlertState,
  windowRemainingPercent,
} from "./quota-alert-model.js";
import { formatQuotaBrief } from "./types.js";

const snap = (
  scope: "gateway" | "account" | "harness",
  scopeId: string,
  state: UnifiedQuotaSnapshot["state"],
  remaining?: number,
  checkedAt = "2026-12-06T12:00:00.000Z",
): UnifiedQuotaSnapshot => ({
  scope,
  scopeId,
  state,
  source: "adapter-query",
  checkedAt,
  ...(remaining !== undefined ? { remaining, unit: "percent" as const } : {}),
});

describe("Batch C #C10 identity quota isolation and #C4 display helpers", () => {
  it("isolates gateway, account, and harness scopes sharing the same ID text", () => {
    let map = mergeQuotaSnapshot(new Map(), "gateway", "shared-id", snap("gateway", "shared-id", "exhausted", 0));
    map = mergeQuotaSnapshot(map, "account", "shared-id", snap("account", "shared-id", "low", 12));
    map = mergeQuotaSnapshot(map, "harness", "shared-id", snap("harness", "shared-id", "ok", 88));

    const gwOpt = toIdentityOption({ id: "i-gw", name: "GW", gateway: "shared-id", harnessId: "shared-id" }, map);
    const accOpt = toIdentityOption({ id: "i-acc", name: "ACC", accountId: "shared-id", harnessId: "shared-id" }, map);
    const natOpt = toIdentityOption({ id: "i-nat", name: "Claude (Desktop / CLI)", harnessId: "shared-id", default: true }, map);

    assert.equal(gwOpt.quotaState, "exhausted");
    assert.equal(accOpt.quotaState, "low");
    assert.equal(natOpt.quotaState, "ok");
    assert.equal(natOpt.quotaText, "88%");
    assert.equal(natOpt.name, "Claude");
    assert.equal(natOpt.isNativeDefault, true);
  });

  it("keeps unsampled or legacy identities empty and rejects mismatched scope events", () => {
    const base = mergeQuotaSnapshot(new Map(), "account", "acc-a", snap("account", "acc-a", "ok", 90));
    const afterMismatch = mergeQuotaSnapshot(base, "gateway", "acc-a", snap("account", "acc-a", "exhausted", 0));
    assert.equal(afterMismatch.get("account:acc-a")?.state, "ok");
    assert.equal(afterMismatch.get("gateway:acc-a"), undefined);

    const unsampled = toIdentityOption({ id: "legacy", name: "Legacy" }, afterMismatch);
    assert.equal(resolveIdentityQuotaScope({ id: "legacy", name: "Legacy" }), null);
    assert.equal(unsampled.quotaState, undefined);
    assert.equal(unsampled.quotaText, undefined);
  });

  it("cleans default display suffix cleanly", () => {
    assert.equal(stripHarnessDisplaySuffix("Codex (Desktop / CLI)"), "Codex");
    assert.equal(stripHarnessDisplaySuffix("Claude (CLI / Desktop)"), "Claude");
  });

  it("ignores stale older checkedAt snapshots for the same scope while accepting newer ones", () => {
    let map = mergeQuotaSnapshot(new Map(), "account", "acc-race", snap("account", "acc-race", "exhausted", 0, "2026-12-06T12:05:00.000Z"));
    // Delayed older catalog response must NOT overwrite newer exhausted state
    map = mergeQuotaSnapshot(map, "account", "acc-race", snap("account", "acc-race", "ok", 95, "2026-12-06T12:00:00.000Z"));
    assert.equal(map.get("account:acc-race")?.state, "exhausted");
    // Equal checkedAt delayed response must ALSO preserve existing exhausted state (strictly newer only)
    map = mergeQuotaSnapshot(map, "account", "acc-race", snap("account", "acc-race", "ok", 95, "2026-12-06T12:05:00.000Z"));
    assert.equal(map.get("account:acc-race")?.state, "exhausted");
    // Unparseable checkedAt must NOT overwrite dated snapshot
    map = mergeQuotaSnapshot(map, "account", "acc-race", snap("account", "acc-race", "ok", 95, "not-a-date"));
    assert.equal(map.get("account:acc-race")?.state, "exhausted");
    // Newer recovery snapshot updates cleanly
    map = mergeQuotaSnapshot(map, "account", "acc-race", snap("account", "acc-race", "ok", 100, "2026-12-06T12:06:00.000Z"));
    assert.equal(map.get("account:acc-race")?.state, "ok");
    assert.equal(map.get("account:acc-race")?.remaining, 100);
  });

  it("B07: allows same-checkedAt authoritative degradation (ok -> auth/exhausted) while blocking equal-checkedAt recovery regression", async () => {
    const { formatSidebarQuotaPill } = await import("./quota-alert-model.js");
    const ts = "2026-12-24T01:00:00.000Z";
    let map = mergeQuotaSnapshot(
      new Map(),
      "gateway",
      "g1",
      { scope: "gateway", scopeId: "g1", state: "ok", remaining: 12.5, unit: "usd", source: "adapter-query", checkedAt: ts },
    );
    // Gate deterministic auth error reuses last successful checkedAt -> must replace ok so sidebar shows auth error, never stale $12.50 ok
    map = mergeQuotaSnapshot(
      map,
      "gateway",
      "g1",
      { scope: "gateway", scopeId: "g1", state: "unknown", errorKind: "auth", message: "401 expired", source: "adapter-query", checkedAt: ts },
    );
    assert.equal(map.get("gateway:g1")?.errorKind, "auth", "B07: equal-checkedAt deterministic auth error must replace ok");
    const opt = toIdentityOption({ id: "m-gw", name: "GW", gateway: "g1" }, map);
    const pill = formatSidebarQuotaPill(opt.quota, opt.quotaFullSnapshot);
    assert.equal(pill?.level, "auth", "B07: sidebar pill must show auth level instead of stale ok balance");

    // Equal-checkedAt stale transient or late ok must NEVER downgrade deterministic auth error
    map = mergeQuotaSnapshot(
      map,
      "gateway",
      "g1",
      { scope: "gateway", scopeId: "g1", state: "ok", remaining: 12.5, unit: "usd", stale: true, errorKind: "transient", source: "adapter-query", checkedAt: ts },
    );
    assert.equal(map.get("gateway:g1")?.errorKind, "auth", "B07: equal-checkedAt stale transient must not replace deterministic auth");
    map = mergeQuotaSnapshot(
      map,
      "gateway",
      "g1",
      { scope: "gateway", scopeId: "g1", state: "ok", remaining: 12.5, unit: "usd", source: "adapter-query", checkedAt: ts },
    );
    assert.equal(map.get("gateway:g1")?.errorKind, "auth", "B07: late equal-checkedAt ok must not overwrite auth");

    // Equal-checkedAt ok -> exhausted is allowed; exhausted -> ok is rejected
    let exMap = mergeQuotaSnapshot(
      new Map(),
      "gateway",
      "g2",
      { scope: "gateway", scopeId: "g2", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: ts },
    );
    exMap = mergeQuotaSnapshot(
      exMap,
      "gateway",
      "g2",
      { scope: "gateway", scopeId: "g2", state: "exhausted", remaining: 0, unit: "usd", source: "adapter-query", checkedAt: ts },
    );
    assert.equal(exMap.get("gateway:g2")?.state, "exhausted");
    exMap = mergeQuotaSnapshot(
      exMap,
      "gateway",
      "g2",
      { scope: "gateway", scopeId: "g2", state: "ok", remaining: 10, unit: "usd", source: "adapter-query", checkedAt: ts },
    );
    assert.equal(exMap.get("gateway:g2")?.state, "exhausted");
  });

  it("maps templates deep-link tabs cleanly including legacy cloudstone -> market", () => {
    assert.deepEqual(resolveTemplatesTabNav("cloudstone"), { tab: "market" });
    assert.deepEqual(resolveTemplatesTabNav("market"), { tab: "market" });
    assert.deepEqual(resolveTemplatesTabNav("mine"), { tab: "mine" });
    assert.equal(resolveTemplatesTabNav("unknown"), null);
    assert.equal(resolveTemplatesTabNav(undefined), null);
  });

  it("recognizes refreshable member quota across gateway, account, harness, snapshot, and legacy gatewayId", () => {
    assert.equal(hasMemberQuotaScope(undefined), false);
    assert.equal(hasMemberQuotaScope({}), false);
    assert.equal(hasMemberQuotaScope({ gatewayId: "gw-1" }), true);
    assert.equal(hasMemberQuotaScope({ quotaScope: { scope: "gateway", id: "gw-1" } }), true);
    assert.equal(hasMemberQuotaScope({ quotaScope: { scope: "account", id: "acc-1" } }), true);
    assert.equal(hasMemberQuotaScope({ quotaScope: { scope: "harness", id: "claude-code" } }), true);
    assert.equal(hasMemberQuotaScope({ quota: snap("harness", "claude-code", "exhausted", 0) }), true);
  });

  it("merges mixed UnifiedQuotaSnapshot and legacy GatewayQuotaSnapshot batches without field loss or stale regression", () => {
    const legacyGw: GatewayQuotaSnapshot = {
      gatewayId: "gw-1",
      state: "low",
      remaining: 5.5,
      unit: "usd",
      source: "adapter-query",
      checkedAt: "2026-12-06T12:05:00.000Z",
    };
    const base = mergeQuotaSnapshots(new Map(), [
      legacyGw,
      snap("account", "acc-1", "exhausted", 0, "2026-12-06T12:05:00.000Z"),
      snap("harness", "claude-code", "ok", 75, "2026-12-06T12:05:00.000Z"),
    ]);
    assert.equal(base.get("gateway:gw-1")?.remaining, 5.5);
    assert.equal(base.get("gateway:gw-1")?.unit, "usd");
    assert.equal(base.get("account:acc-1")?.state, "exhausted");
    assert.equal(base.get("harness:claude-code")?.remaining, 75);

    const afterStaleAndFresh = mergeQuotaSnapshots(base, [
      snap("account", "acc-1", "ok", 100, "2026-12-06T12:04:00.000Z"),
      snap("account", "acc-1", "ok", 100, "2026-12-06T12:05:00.000Z"),
      snap("harness", "claude-code", "low", 10, "2026-12-06T12:06:00.000Z"),
    ]);
    assert.equal(afterStaleAndFresh.get("account:acc-1")?.state, "exhausted");
    assert.equal(afterStaleAndFresh.get("harness:claude-code")?.state, "low");
    assert.equal(afterStaleAndFresh.get("harness:claude-code")?.remaining, 10);
  });

  it("0.3.12 enforces 264px compact remaining % formatting, zero footprint on ok/unsupported/unknown, and header telemetry quota snippet", () => {
    assert.equal(windowRemainingPercent({ key: "5h", usedPercent: 86 }), 14);
    assert.equal(windowRemainingPercent({ key: "5h", remaining: 25, limit: 100 }), 25);
    assert.equal(windowRemainingPercent({ key: "5h", usedPercent: 140 }), 0);

    // Zero inline pill footprint for ok / unsupported / unknown
    assert.equal(isQuotaAlertState(snap("account", "a1", "ok", 80)), false);
    assert.equal(isQuotaAlertState(snap("account", "a1", "unsupported")), false);
    assert.equal(isQuotaAlertState(snap("account", "a1", "unknown")), false);
    assert.equal(isQuotaAlertState(snap("account", "a1", "low", 14)), true);
    assert.equal(isQuotaAlertState(snap("account", "a1", "exhausted", 0)), true);

    // Compact alert pill uses ultra-compact remaining % (fits <=56px)
    const lowWindowSnap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-codex",
      state: "low",
      windows: [
        { key: "5h", usedPercent: 86, resetsAt: "2026-12-06T16:00:00.000Z" },
        { key: "7d", usedPercent: 30 },
      ],
      source: "adapter-query",
      checkedAt: "2026-12-06T12:00:00.000Z",
    };
    const lowSummary = formatQuotaAlertSummary(lowWindowSnap);
    assert.equal(lowSummary.compactLabel, "5h 14%");
    assert.match(lowSummary.shortLabel, /5h 剩 14%/);

    const exhaustedSnap: UnifiedQuotaSnapshot = {
      ...lowWindowSnap,
      state: "exhausted",
      windows: [{ key: "5h", usedPercent: 100 }],
    };
    assert.equal(formatQuotaAlertSummary(exhaustedSnap).compactLabel, "耗尽");

    // Telemetry header/popover snippet: null for unsupported or data-less unknown, populated for ok/low/exhausted
    assert.equal(formatQuotaTelemetrySnippet(snap("harness", "h1", "unsupported")), null);
    assert.equal(formatQuotaTelemetrySnippet(snap("harness", "h1", "unknown")), null);

    const okSnippet = formatQuotaTelemetrySnippet({
      scope: "gateway",
      scopeId: "gw-ds",
      state: "ok",
      remaining: 18.4,
      unit: "cny",
      burnRate: { percentPerHour: 8.5, confidence: "high" },
      source: "adapter-query",
      checkedAt: "2026-12-06T12:00:00.000Z",
    });
    assert.ok(okSnippet);
    assert.equal(okSnippet.inlineValue, "¥18.40");
    assert.equal(okSnippet.tone, "normal");
    assert.match(okSnippet.tooltip, /¥18\.40/);
    assert.match(okSnippet.tooltip, /8\.5%\/h/);

    // Secretary manual quota refresh sends exact Core `{ scope, scopeId }` for account & harness (P2 #7)
    const accCall = buildSecretaryQuotaRefreshCall({ scope: "account", id: "acc-1" });
    assert.equal(accCall.method, "quota.refresh");
    assert.deepEqual(accCall.params, { scope: "account", scopeId: "acc-1" });
    assert.equal("id" in accCall.params, false);

    const harnessCall = buildSecretaryQuotaRefreshCall({ scope: "harness", id: "claude-code" });
    assert.equal(harnessCall.method, "quota.refresh");
    assert.deepEqual(harnessCall.params, { scope: "harness", scopeId: "claude-code" });
    assert.equal("id" in harnessCall.params, false);

    const gwCall = buildSecretaryQuotaRefreshCall({ scope: "gateway", id: "gw-or" });
    assert.equal(gwCall.method, "quota.refresh");
    assert.deepEqual(gwCall.params, { scope: "gateway", scopeId: "gw-or" });
    assert.equal("id" in gwCall.params, false);
  });

  it("formats credits, tokens, currency, and percentages cleanly without raw 8-decimal floats in identity options and brief quota", () => {
    assert.equal(formatQuotaUnitValue(31721.54824525, "credits"), "31,721.55 credits");
    assert.equal(formatQuotaUnitValue(31688.5960815, "credits"), "31,688.6 credits");
    assert.equal(formatQuotaUnitValue(50000, "tokens"), "50,000 tokens");
    assert.equal(formatQuotaUnitValue(1.2, "usd"), "$1.20");
    assert.equal(formatQuotaUnitValue(1234.5, "cny"), "¥1,234.50");
    assert.equal(formatQuotaUnitValue(18.4, "percent"), "18%");
    assert.equal(formatQuotaUnitValue(0.0045, "credits"), "0.0045 credits");

    const lowCreditsSnap: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-cli",
      state: "low",
      remaining: 31721.54824525,
      unit: "credits",
      source: "adapter-query",
      checkedAt: "2026-12-16T12:00:00.000Z",
    };
    const lowPctSnap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-pct",
      state: "low",
      remaining: 18,
      unit: "percent",
      source: "adapter-query",
      checkedAt: "2026-12-16T12:00:00.000Z",
    };
    const okUsdSnap: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-ok",
      state: "ok",
      remaining: 42.5,
      unit: "usd",
      source: "adapter-query",
      checkedAt: "2026-12-16T12:00:00.000Z",
    };
    const okWinSnap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-win",
      state: "ok",
      windows: [{ key: "5h", usedPercent: 25 }],
      source: "adapter-query",
      checkedAt: "2026-12-16T12:00:00.000Z",
    };

    const map = mergeQuotaSnapshots(new Map(), [lowCreditsSnap, lowPctSnap, okUsdSnap, okWinSnap]);
    const lowCreditsOpt = toIdentityOption({ id: "i-cred", name: "Codex", harnessId: "codex-cli" }, map);
    const lowPctOpt = toIdentityOption({ id: "i-pct", name: "Claude", accountId: "acc-pct" }, map);
    const okUsdOpt = toIdentityOption({ id: "i-usd", name: "OpenRouter", gateway: "gw-ok" }, map);
    const okWinOpt = toIdentityOption({ id: "i-win", name: "Team Pro", accountId: "acc-win" }, map);

    assert.equal(lowCreditsOpt.quotaState, "low");
    assert.equal(lowCreditsOpt.quotaText, "余额偏低 31,721.55 credits");
    assert.doesNotMatch(lowCreditsOpt.quotaText ?? "", /54824525/);
    assert.equal(lowPctOpt.quotaText, "额度偏低 18%");
    assert.equal(okUsdOpt.quotaState, "ok");
    assert.equal(okUsdOpt.quotaText, "额度正常 · 剩余 $42.50");
    assert.equal(okWinOpt.quotaState, "ok");
    assert.equal(okWinOpt.quotaText, "额度正常 · 剩余 5h 75%");

    assert.equal(formatQuotaBrief(lowCreditsSnap), "余额偏低 31,721.55 credits");
    assert.equal(formatQuotaBrief(lowPctSnap), "额度偏低 18%");
  });

  it("TODO #C projects multi-bucket identity options with independent per-window resetsAt and removes 5-char truncation in alert/telemetry models", () => {
    const H = 3_600_000;
    const D = 24 * H;
    const nowMs = Date.now();
    const rGem5h = new Date(nowMs + 4 * H + 15 * 60_000).toISOString();
    const rGem7d = new Date(nowMs + 6 * D + 2 * H).toISOString();
    const rArgon7d = new Date(nowMs + 5 * D + 14 * H).toISOString();
    const r3p5h = new Date(nowMs + 2 * H + 5 * 60_000).toISOString();
    const r3p7d = new Date(nowMs + 4 * D + 8 * H).toISOString();

    const agySnap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-agy-1",
      state: "exhausted",
      resetsAt: r3p5h,
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 18, resetsAt: rGem5h },
        { key: "gemini-weekly", label: "Gemini 7d", bucket: "gemini", usedPercent: 30, resetsAt: rGem7d },
        { key: "gemini-argon-wtu-weekly", label: "Gemini Argon 7d", bucket: "gemini-argon", usedPercent: 40, resetsAt: rArgon7d },
        { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 100, resetsAt: r3p5h },
        { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 88, resetsAt: r3p7d },
      ],
    };
    const ccSnap: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "cc-main",
      state: "low",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "5h", label: "5h", usedPercent: 20, resetsAt: new Date(nowMs + 3 * H).toISOString() },
        { key: "7d", label: "7d", usedPercent: 25, resetsAt: new Date(nowMs + 5 * D).toISOString() },
        { key: "7d-opus", label: "Opus 7d", bucket: "opus", usedPercent: 90, resetsAt: new Date(nowMs + 2 * D + 4 * H).toISOString() },
        { key: "7d-sonnet", label: "Sonnet 7d", bucket: "sonnet", usedPercent: 15, resetsAt: new Date(nowMs + 6 * D + 1 * H).toISOString() },
      ],
    };
    const codexSnap: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-main",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "5h", label: "5h", usedPercent: 10, resetsAt: new Date(nowMs + 4 * H).toISOString() },
        { key: "7d", label: "7d", usedPercent: 12, resetsAt: new Date(nowMs + 6 * D).toISOString() },
        { key: "spark-5h", label: "Spark 5h", bucket: "spark", usedPercent: 100, resetsAt: new Date(nowMs + 1 * H + 30 * 60_000).toISOString() },
        { key: "spark-7d", label: "Spark 7d", bucket: "spark", usedPercent: 85, resetsAt: new Date(nowMs + 3 * D + 6 * H).toISOString() },
      ],
    };
    const map = mergeQuotaSnapshots(new Map(), [agySnap, ccSnap, codexSnap]);

    // Antigravity derived identities isolate buckets & independent resetsAt
    // Single-bucket projections omit redundant bucket prefixes (3p → 5h/7d, gemini → 5h/7d, gemini-argon → 7d)
    const claudeOpt = toIdentityOption({ id: "i-claude", name: "Claude", accountId: "acc-agy-1", quotaBuckets: ["3p"] }, map);
    assert.equal(claudeOpt.quotaState, "exhausted");
    assert.match(claudeOpt.quotaText ?? "", /5h 0%（2 小时/);
    assert.match(claudeOpt.quotaText ?? "", /7d 12%（4 天/);
    assert.doesNotMatch(claudeOpt.quotaText ?? "", /Claude|Gemini/);

    const geminiOpt = toIdentityOption({ id: "i-gem", name: "Gemini", accountId: "acc-agy-1", quotaBuckets: ["gemini"] }, map);
    assert.equal(geminiOpt.quotaState, "ok");
    assert.match(geminiOpt.quotaText ?? "", /5h 82%（4 小时/);
    assert.match(geminiOpt.quotaText ?? "", /7d 70%（6 天/);
    assert.doesNotMatch(geminiOpt.quotaText ?? "", /Claude|Argon|Gemini/);

    const argonOpt = toIdentityOption({ id: "i-argon", name: "Argon", accountId: "acc-agy-1", quotaBuckets: ["gemini-argon"] }, map);
    assert.equal(argonOpt.quotaState, "ok");
    assert.match(argonOpt.quotaText ?? "", /7d 60%（5 天/);
    assert.doesNotMatch(argonOpt.quotaText ?? "", /Claude|Gemini|Argon/);

    // Claude Code: Opus sees Opus 7d (low), Sonnet sees Sonnet 7d (ok), Haiku sees shared 5h/7d only (ok)
    const opusOpt = toIdentityOption({ id: "i-opus", name: "Opus", harnessId: "cc-main", quotaBuckets: ["opus"] }, map);
    assert.equal(opusOpt.quotaState, "low");
    assert.match(opusOpt.quotaText ?? "", /Opus 7d 10%/);
    assert.doesNotMatch(opusOpt.quotaText ?? "", /Sonnet/);

    const sonnetOpt = toIdentityOption({ id: "i-sonnet", name: "Sonnet", harnessId: "cc-main", quotaBuckets: ["sonnet"] }, map);
    assert.equal(sonnetOpt.quotaState, "ok");
    assert.match(sonnetOpt.quotaText ?? "", /Sonnet 7d 85%/);
    assert.doesNotMatch(sonnetOpt.quotaText ?? "", /Opus/);

    const haikuOpt = toIdentityOption({ id: "i-haiku", name: "Haiku", harnessId: "cc-main", quotaBuckets: ["haiku"] }, map);
    assert.equal(haikuOpt.quotaState, "ok");
    assert.doesNotMatch(haikuOpt.quotaText ?? "", /Opus|Sonnet/);

    // Codex: regular hides Spark (ok), Spark shows Spark 5h/7d (exhausted)
    const regularCodexOpt = toIdentityOption({ id: "i-codex", name: "Codex", harnessId: "codex-main", quotaBuckets: ["codex"] }, map);
    assert.equal(regularCodexOpt.quotaState, "ok");
    assert.doesNotMatch(regularCodexOpt.quotaText ?? "", /Spark/);

    const sparkCodexOpt = toIdentityOption({ id: "i-spark", name: "Spark", harnessId: "codex-main", quotaBuckets: ["spark"] }, map);
    assert.equal(sparkCodexOpt.quotaState, "exhausted");
    assert.match(sparkCodexOpt.quotaText ?? "", /Spark 5h 0%/);

    // No 5-char truncation & per-window independent resetsAt in telemetry snippet and alert summary
    const claudeLowSnap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-agy-1",
      state: "low",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 88, resetsAt: r3p5h },
        { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 45, resetsAt: r3p7d },
      ],
    };
    const snippet = formatQuotaTelemetrySnippet(claudeLowSnap)!;
    assert.equal(snippet.inlineLabel, "5h");
    assert.doesNotMatch(snippet.inlineLabel, /^Claud$/);
    assert.equal(snippet.inlineValue, "12%");
    assert.match(snippet.tooltip, /5h 剩 12%（2 小时/);
    assert.match(snippet.tooltip, /7d 剩 55%（4 天/);

    const alertSummary = formatQuotaAlertSummary(claudeLowSnap);
    assert.equal(alertSummary.compactLabel, "5h 12%");
    assert.match(alertSummary.shortLabel, /5h 剩 12%/);
    assert.match(alertSummary.tooltip, /5h 剩 12%（2 小时/);
    assert.match(alertSummary.tooltip, /7d 剩 55%（4 天/);

    // Hover tooltip full-bucket expansion: projected 3p (5h/7d) + full account snapshot (5 buckets)
    // keeps full prefixes for every bucket and tags the current consumption windows first.
    const fullSnippet = formatQuotaTelemetrySnippet(claudeLowSnap, agySnap, nowMs)!;
    assert.equal(fullSnippet.inlineLabel, "5h");
    assert.match(fullSnippet.tooltip, /Claude 5h 剩 0%（2 小时[^·]*（当前消耗）/);
    assert.match(fullSnippet.tooltip, /Claude 7d 剩 12%（4 天[^·]*（当前消耗）/);
    assert.match(fullSnippet.tooltip, /Gemini 5h 剩 82%/);
    assert.match(fullSnippet.tooltip, /Gemini 7d 剩 70%/);
    assert.match(fullSnippet.tooltip, /Gemini Argon 7d 剩 60%/);
    assert.ok(
      fullSnippet.tooltip.indexOf("Claude 5h") < fullSnippet.tooltip.indexOf("Gemini 5h"),
      "active consumption buckets must be pinned before other provider buckets",
    );
    const fullAlert = formatQuotaAlertSummary(claudeLowSnap, agySnap, nowMs);
    assert.equal(fullAlert.compactLabel, "5h 12%");
    assert.match(fullAlert.tooltip, /Gemini Argon 7d 剩 60%/);
    assert.match(fullAlert.tooltip, /Claude 5h 剩 0%（2 小时[^·]*（当前消耗）/);
    assert.match(fullAlert.tooltip, /Claude 7d 剩 12%（4 天[^·]*（当前消耗）/);

    // Identity option carries projected quota + untrimmed full snapshot for component hover tooltips
    assert.equal(claudeOpt.quota?.windows?.length, 2);
    assert.equal(claudeOpt.quotaFullSnapshot?.windows?.length, 5);
    assert.equal(geminiOpt.quota?.windows?.length, 2);
    assert.equal(argonOpt.quota?.windows?.length, 1);

    // P2-2: bare 3p-5h without explicit Claude label falls back to neutral 第三方 5h, while explicit Claude/GPT labels stay intact
    const claudeAlertBody = formatLocalizedQuotaAlertBody({
      scope: "account",
      scopeId: "acc-agy-1",
      scopeName: "AGY #1",
      level: "exhausted",
      windowKey: "3p-5h",
      windowLabel: "Claude 5h",
      usedPercent: 100,
      resetsAt: r3p5h,
    });
    assert.match(claudeAlertBody, /Claude 5h 已用 100%/);
    const neutral3pAlertBody = formatLocalizedQuotaAlertBody({
      scope: "account",
      scopeId: "acc-agy-1",
      scopeName: "AGY #1",
      level: "exhausted",
      windowKey: "3p-5h",
      usedPercent: 100,
      resetsAt: r3p5h,
    });
    assert.match(neutral3pAlertBody, /第三方 5h 已用 100%/);
    assert.doesNotMatch(neutral3pAlertBody, /Claude/);
  });

  it("TODO #C fix round: accountPool resolution (P1-2), English i18n (P1-4), auto-refresh re-projection (P1-5), 429 family isolation (P1-9), balance/reset-only details (P2-3), and same-checkedAt expiry (P2-4)", () => {
    const H = 3_600_000;
    const D = 24 * H;
    const nowMs = Date.now();
    const r1Gem = new Date(nowMs + 4 * H + 30 * 60_000).toISOString();
    const r13p = new Date(nowMs + 2 * H + 15 * 60_000).toISOString();
    const r2Gem = new Date(nowMs + 1 * H + 10 * 60_000).toISOString();
    const r23p5h = new Date(nowMs + 3 * H + 40 * 60_000).toISOString();
    const r23p7d = new Date(nowMs + 6 * D + 5 * H).toISOString();

    const agy1Snap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-agy-1",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 18, resetsAt: r1Gem },
        { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 100, resetsAt: r13p },
      ],
    };
    const agy2Snap: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-agy-2",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 100, resetsAt: r2Gem },
        { key: "3p-5h", label: "Claude 5h", bucket: "3p", usedPercent: 25, resetsAt: r23p5h },
        { key: "3p-weekly", label: "Claude 7d", bucket: "3p", usedPercent: 15, resetsAt: r23p7d },
      ],
    };
    const agyHarnessSnap: UnifiedQuotaSnapshot = { ...agy1Snap, scope: "harness", scopeId: "antigravity-main" };
    const quotaMap = mergeQuotaSnapshots(new Map(), [agy1Snap, agy2Snap, agyHarnessSnap]);
    const quotaAccounts: QuotaPoolAccountSummary[] = [
      { id: "acc-agy-1", targetId: "antigravity-cli", label: "AGY #1", enabled: true, priority: 1, lastAuthState: "logged-in", quota: agy1Snap },
      { id: "acc-agy-2", targetId: "antigravity-cli", label: "AGY #2", enabled: true, priority: 2, lastAuthState: "logged-in", quota: agy2Snap },
    ];

    // P1-2: accountPool identity selects #2 for Claude (ok 75%/85%), #1 for Gemini (ok 82%), exhausted for unknown, and NEVER falls back to harness #1
    const claudePool = toIdentityOption(
      { id: "agy-claude", name: "AGY · Claude 池", targetId: "antigravity-cli", harnessId: "antigravity-main", accountPool: true, quotaBuckets: ["3p"] },
      quotaMap,
      undefined,
      quotaAccounts,
      nowMs,
    );
    assert.equal(claudePool.quotaState, "ok");
    assert.match(claudePool.quotaText ?? "", /5h 75%/);
    assert.match(claudePool.quotaText ?? "", /7d 85%/);
    assert.doesNotMatch(claudePool.quotaText ?? "", /Claude/);
    assert.equal(claudePool.quotaFullSnapshot?.windows?.length, 3);

    const unknownPool = toIdentityOption(
      { id: "agy-unknown", name: "AGY · 自定义未知模型", targetId: "antigravity-cli", harnessId: "antigravity-main", accountPool: true },
      quotaMap,
      undefined,
      quotaAccounts,
      nowMs,
    );
    assert.equal(unknownPool.quotaState, "exhausted");
    // Multi-bucket (no declared buckets / unknown model fallback) keeps full bucket prefixes
    assert.match(unknownPool.quotaText ?? "", /Gemini 5h 82%/);
    assert.match(unknownPool.quotaText ?? "", /Claude 5h 0%/);

    const noAccountsPool = toIdentityOption(
      { id: "agy-claude", name: "AGY · Claude 池", targetId: "antigravity-cli", harnessId: "antigravity-main", accountPool: true, quotaBuckets: ["3p"] },
      quotaMap,
    );
    assert.equal(noAccountsPool.quotaState, undefined, "pool identity must never fall back to harness #1 snapshot");

    // P1-4: English locale has zero Chinese fallback for quota pills & verified group chat/members strings
    const prevLocale = i18n.get();
    try {
      i18n.set("en");
      const exhaustedSummary = formatQuotaAlertSummary(agy1Snap);
      assert.equal(exhaustedSummary.compactLabel, "Exhausted");
      assert.equal(t("written.members.viewList", "列表"), "List");
      assert.equal(t("written.members.viewOrg", "架构"), "Org");
      assert.equal(t("written.members.refreshQuota", "刷额度"), "Quota");
      assert.equal(t("written.quota.okShort", "正常"), "OK");
      assert.equal(t("written.quota.lowShort", "偏低"), "Low");
      assert.equal(t("written.quota.paidCompactShort", "付费"), "Paid");
      assert.doesNotMatch(t("written.chat.emptyGroup", "还没有消息"), /[\u4e00-\u9fff]/);
    } finally {
      i18n.set(prevLocale);
    }

    // P1-5: auto-refresh raw full-bucket Codex snapshot re-projects cleanly for regular Codex secretary (no false Spark pollution)
    const codexCheckedAt = new Date(nowMs).toISOString();
    const codexRaw: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-main",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: codexCheckedAt,
      windows: [
        { key: "5h", label: "5h", usedPercent: 14, resetsAt: r1Gem },
        { key: "spark-5h", label: "Spark 5h", bucket: "spark", usedPercent: 100, resetsAt: r13p },
      ],
    };
    const regularId = {
      id: "identity:codex-regular",
      ref: { identity: "codex-regular" },
      name: "Codex Regular",
      harnessId: "codex-main",
      targetId: "codex-cli",
      model: "gpt-5.4",
      quotaBuckets: ["codex"] as readonly string[],
      issues: [] as unknown[],
    };
    const regularProjected = projectIncomingQuotaForIdentity(codexRaw, regularId, nowMs);
    assert.equal(regularProjected.state, "ok");
    assert.equal(regularProjected.windows?.some((w) => w.key === "spark-5h"), false);
    assert.equal(
      shouldApplySecretaryQuotaUpdate({
        prev: {
          config: { id: "sec-codex", enabled: true, identity: "codex-regular" },
          quota: regularProjected,
          quotaScope: { scope: "harness", id: "codex-main" },
        },
        targetSecId: "sec-codex",
        expectedScopeKey: "harness:codex-main",
        incoming: codexRaw,
        identities: [regularId],
        nowMs,
      }),
      false,
      "same checkedAt raw full-bucket refresh must not flip projected healthy secretary to exhausted",
    );

    // P1-9: Desktop 429 bucketed runtime-error stays isolated per model family
    const deskBase: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "agy-desk",
      state: "ok",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [{ key: "gemini-5h", label: "Gemini 5h", bucket: "gemini", usedPercent: 10, resetsAt: r1Gem }],
    };
    const deskClaude429: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "agy-desk",
      bucket: "claude",
      state: "exhausted",
      source: "runtime-error",
      rateLimited: true,
      checkedAt: new Date(nowMs + 1000).toISOString(),
      resetsAt: new Date(nowMs + 30 * 60_000).toISOString(),
    };
    const deskMap = mergeQuotaSnapshots(new Map(), [deskBase, deskClaude429]);
    const deskClaudeOpt = toIdentityOption({ id: "d-claude", name: "Desk Claude", harnessId: "agy-desk", model: "claude-sonnet-4-6" }, deskMap, undefined, undefined, nowMs);
    const deskGeminiOpt = toIdentityOption({ id: "d-gem", name: "Desk Gemini", harnessId: "agy-desk", model: "gemini-4-neon" }, deskMap, undefined, undefined, nowMs);
    assert.equal(deskClaudeOpt.quotaState, "exhausted");
    assert.equal(deskGeminiOpt.quotaState, "ok");

    // P2-3: balance + windows keeps window breakdown; reset-only window displays its own reset countdown
    const resetOnlyAndPct: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-credits",
      state: "low",
      remaining: 120,
      unit: "credits",
      source: "adapter-query",
      checkedAt: new Date(nowMs).toISOString(),
      windows: [
        { key: "5h", label: "5h", usedPercent: 20 },
        { key: "spark-5h", label: "Spark 5h", bucket: "spark", resetsAt: r13p },
      ],
    };
    const balanceWinOpt = toIdentityOption({ id: "i-bal-win", name: "Credits+Win", harnessId: "codex-credits" }, mergeQuotaSnapshots(new Map(), [resetOnlyAndPct]), undefined, undefined, nowMs);
    assert.match(balanceWinOpt.quotaText ?? "", /120 credits/);
    assert.match(balanceWinOpt.quotaText ?? "", /Spark 5h（2 小时/);
    const alertMixed = formatQuotaAlertSummary(resetOnlyAndPct);
    assert.match(alertMixed.tooltip, /Spark 5h（2 小时/);

    // P2-4: expired Spark window projects back to ok at nowMs even without a newer checkedAt, while stale/equal checkedAt guard stays intact
    const pastReset = new Date(nowMs - 5 * 60_000).toISOString();
    const expiredSpark: UnifiedQuotaSnapshot = {
      scope: "harness",
      scopeId: "codex-exp",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: new Date(nowMs - 2 * H).toISOString(),
      windows: [{ key: "spark-5h", label: "Spark 5h", bucket: "spark", usedPercent: 100, resetsAt: pastReset }],
    };
    const m1 = mergeQuotaSnapshot(new Map(), "harness", "codex-exp", expiredSpark);
    // Before expiry -> exhausted; after expiry (same checkedAt, no new sample) -> ok!
    const optBeforeExpiry = toIdentityOption({ id: "exp-spark", name: "Spark", harnessId: "codex-exp", quotaBuckets: ["spark"] }, m1, undefined, undefined, nowMs - 10 * 60_000);
    assert.equal(optBeforeExpiry.quotaState, "exhausted");
    const optAfterExpiry = toIdentityOption({ id: "exp-spark", name: "Spark", harnessId: "codex-exp", quotaBuckets: ["spark"] }, m1, undefined, undefined, nowMs);
    assert.equal(optAfterExpiry.quotaState, "ok");
  });

  it("CA-05 + CA-06 + QUOTA-AUTO: clears snapshots on null event/logout/removal, merges persisted gateway balances on cold start, and disables overlapping client auto-refresh timers", () => {
    const base = mergeQuotaSnapshots(new Map(), [
      snap("account", "acc-logout", "ok", 72, "2026-12-24T12:00:00.000Z"),
      {
        ...snap("harness", "agy", "ok", 80, "2026-12-24T12:00:00.000Z"),
        bucket: "gemini",
      },
      {
        ...snap("harness", "agy", "low", 10, "2026-12-24T12:00:00.000Z"),
        bucket: "claude",
      },
      snap("account", "acc-stay", "ok", 95, "2026-12-24T12:00:00.000Z"),
    ]);

    // 1. CA-05: removeQuotaSnapshot removes exact bucket or entire scope + all sub-buckets
    const singleBucketRemoved = removeQuotaSnapshot(base, "harness", "agy", "claude");
    assert.equal(singleBucketRemoved.has("harness:agy:claude"), false);
    assert.equal(singleBucketRemoved.has("harness:agy:gemini"), true);
    const allBucketsRemoved = removeQuotaSnapshot(base, "harness", "agy");
    assert.equal(allBucketsRemoved.has("harness:agy:gemini"), false);
    assert.equal(allBucketsRemoved.has("harness:agy:claude"), false);
    assert.equal(allBucketsRemoved.has("account:acc-stay"), true);
    assert.equal(removeQuotaSnapshot(base, "account", "missing-id"), base);

    // 2. CA-05 + CA-06: refresh reconciliation clears logged-out/removed accounts and absent core entries while merging persisted gateway balances
    const persistedGateway: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-cold",
      state: "ok",
      remaining: 42.5,
      unit: "usd",
      source: "adapter-query",
      checkedAt: "2026-12-24T11:30:00.000Z",
    };
    const accountsAfterLogout: QuotaPoolAccountSummary[] = [
      { id: "acc-logout", targetId: "codex", lastAuthState: "logged-out", quota: null },
      { id: "acc-stay", targetId: "codex", lastAuthState: "logged-in", quota: snap("account", "acc-stay", "ok", 95, "2026-12-24T12:00:00.000Z") },
    ];
    const reconciled = reconcileQuotaMapFromRefresh(base, {
      coreItems: [snap("account", "acc-stay", "ok", 95, "2026-12-24T12:00:00.000Z")],
      gatewayItems: [persistedGateway],
      accounts: accountsAfterLogout,
    });
    assert.equal(reconciled.has("account:acc-logout"), false, "CA-05: logged-out account must be cleared from quotaMap");
    assert.equal(reconciled.has("harness:agy:gemini"), false, "CA-05: cleared harness bucket must be pruned from quotaMap");
    assert.equal(reconciled.get("account:acc-stay")?.remaining, 95);
    assert.equal(reconciled.get("gateway:gw-cold")?.remaining, 42.5, "CA-06: cold-start gateway persisted balance must merge into quotaMap");

    const loggedOutOpt = toIdentityOption({ id: "id-out", name: "Logged Out", accountId: "acc-logout" }, reconciled, undefined, accountsAfterLogout);
    assert.equal(loggedOutOpt.quota, undefined, "CA-05: sidebar identity must not display stale quota after logout");
    assert.equal(loggedOutOpt.quotaText, undefined);

    const coldGwOpt = toIdentityOption({ id: "id-gw", name: "Cold Gateway", gateway: "gw-cold" }, reconciled);
    assert.equal(coldGwOpt.quotaState, "ok", "CA-06: inactive gateway identity shows persisted balance on cold start");
    assert.match(coldGwOpt.quotaText ?? "", /42\.50/);

    // Even when coreItems is empty ([]), stale accounts are still cleared
    const emptied = reconcileQuotaMapFromRefresh(reconciled, { coreItems: [], accounts: [] });
    assert.equal(emptied.has("account:acc-stay"), false, "CA-05: removed account must be cleared when coreItems/accounts are empty");
    assert.equal(emptied.get("gateway:gw-cold")?.remaining, 42.5, "gateway balance stays intact when gatewayItems not replaced");

    // 3. QUOTA-AUTO + CA-05 source wiring: no client-side useAutoQuotaRefresh loops in the 3 views; App.tsx handles null snapshot clearing
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = existsSync(join(here, "App.tsx")) ? here : resolve(here, "../../../ui/src");
    for (const file of ["UsageOverviewPage.tsx", "useWorkspaceData.ts", "SecretaryView.tsx"]) {
      const src = readFileSync(join(uiSrcDir, file), "utf8");
      assert.doesNotMatch(src, /\buseAutoQuotaRefresh\b/, `QUOTA-AUTO: ${file} must rely on daemon background polling instead of mounting client useAutoQuotaRefresh`);
    }
    const appSrc = readFileSync(join(uiSrcDir, "App.tsx"), "utf8");
    assert.match(appSrc, /snapshot === null/, "CA-05: App.tsx must handle null snapshot clear events");
    assert.match(appSrc, /removeQuotaSnapshot\(/, "CA-05: App.tsx must clear quotaMap via removeQuotaSnapshot");
    assert.match(appSrc, /reconcileQuotaMapFromRefresh\(/, "CA-05/CA-06: App.tsx must reconcile quotaMap on refresh");
  });

  it("B06 + B09 + B10: guards out-of-order refresh against post-logout clear, keeps core snapshots when accounts RPC rejects, and clears invalidated gateways without wiping on []", () => {
    const accSnap72 = snap("account", "acc-1", "ok", 72, "2026-12-24T12:00:00.000Z");
    const gwSnap42: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-1",
      state: "ok",
      remaining: 42.5,
      unit: "usd",
      source: "adapter-query",
      checkedAt: "2026-12-24T12:00:00.000Z",
    };

    // 1. B06: Mid-flight clear/live event protects scope from stale refresh refill (both quotaMap and quotaAccounts)
    const afterClear = removeQuotaSnapshot(
      mergeQuotaSnapshots(new Map(), [accSnap72, gwSnap42]),
      "account",
      "acc-1",
    );
    const protectedKeys = new Set(["account:acc-1"]);
    const staleAccounts: QuotaPoolAccountSummary[] = [
      { id: "acc-1", targetId: "codex", lastAuthState: "logged-in", quota: accSnap72 },
    ];
    const afterStaleRefresh = reconcileQuotaMapFromRefresh(afterClear, {
      coreItems: [accSnap72],
      gatewayItems: [gwSnap42],
      accounts: staleAccounts,
      protectedScopeKeys: protectedKeys,
    });
    assert.equal(afterStaleRefresh.has("account:acc-1"), false, "B06: stale refresh must not restore cleared account snapshot");
    const guardedAccounts = applyQuotaAccountsFromRefresh(
      [{ id: "acc-1", targetId: "codex", lastAuthState: "logged-in", quota: null }],
      staleAccounts,
      protectedKeys,
    );
    assert.equal(guardedAccounts[0]?.quota, null, "B06: stale accounts response must not restore cleared account quota");

    // 2. B09 (frontend): when accounts RPC fails (accounts: undefined), core snapshots stay intact; genuine empty accounts: [] clears removed accounts
    const withCoreOnly = reconcileQuotaMapFromRefresh(new Map(), {
      coreItems: [accSnap72],
      gatewayItems: [gwSnap42],
      accounts: undefined,
    });
    assert.equal(withCoreOnly.get("account:acc-1")?.remaining, 72, "B09: rejected accounts RPC (undefined) must preserve fulfilled core snapshots");
    const withGenuineEmptyAccounts = reconcileQuotaMapFromRefresh(withCoreOnly, {
      coreItems: [],
      accounts: [],
    });
    assert.equal(withGenuineEmptyAccounts.has("account:acc-1"), false, "B09: genuine empty accounts list must still prune removed accounts");

    // 3. B10: Gate explicit invalidation (unknown/unsupported + checkedAt === "") clears stale $42.50 on both live event and reconnect list, while [] does NOT clear and newer live event stays protected
    const invalidatedGw: GatewayQuotaSnapshot = {
      gatewayId: "gw-1",
      state: "unknown",
      source: "adapter-query",
      checkedAt: "",
    };
    const invalidatedUnified: UnifiedQuotaSnapshot = {
      scope: "gateway",
      scopeId: "gw-1",
      state: "unsupported",
      source: "adapter-query",
      checkedAt: "",
    };
    assert.equal(isExplicitGatewayInvalidation(invalidatedGw), true);
    assert.equal(isExplicitGatewayInvalidation(invalidatedUnified), true);
    assert.equal(isExplicitGatewayInvalidation(gwSnap42), false);

    // Live gateway invalidation event clears $42.50
    const afterLiveInvalidation = applyGatewayQuotaEvent(withCoreOnly, "gw-1", invalidatedGw);
    assert.equal(afterLiveInvalidation.has("gateway:gw-1"), false, "B10: live gateway invalidation event must clear stale $42.50");
    assert.equal(toIdentityOption({ id: "i-gw", name: "GW", gateway: "gw-1" }, afterLiveInvalidation).quotaState, undefined);

    // Reconnect list containing explicit invalidation clears $42.50
    const afterReconnectInvalidation = reconcileQuotaMapFromRefresh(withCoreOnly, {
      gatewayItems: [invalidatedUnified],
    });
    assert.equal(afterReconnectInvalidation.has("gateway:gw-1"), false, "B10: reconnect gateway list invalidation must clear stale $42.50");

    // Empty gateway list [] (e.g. Gate query failure) must NOT wipe existing gateway balances
    const afterEmptyGwList = reconcileQuotaMapFromRefresh(withCoreOnly, {
      gatewayItems: [],
    });
    assert.equal(afterEmptyGwList.get("gateway:gw-1")?.remaining, 42.5, "B10: empty gatewayItems [] must not wipe cached gateway balances");

    // Reconnect stale invalidation must NOT overwrite a newer live gateway event in protectedScopeKeys
    const gwSnapNew: UnifiedQuotaSnapshot = { ...gwSnap42, remaining: 99, checkedAt: "2026-12-24T12:05:00.000Z" };
    const afterLiveNew = applyGatewayQuotaEvent(afterLiveInvalidation, "gw-1", gwSnapNew);
    const afterStaleReconnect = reconcileQuotaMapFromRefresh(afterLiveNew, {
      gatewayItems: [invalidatedUnified],
      protectedScopeKeys: new Set(["gateway:gw-1"]),
    });
    assert.equal(afterStaleReconnect.get("gateway:gw-1")?.remaining, 99, "B10: protected newer live gateway event must beat stale reconnect invalidation");

    // Source-wiring assertions for App.tsx & UsageOverviewPage.tsx B06/B10 sequence guards
    const here = dirname(fileURLToPath(import.meta.url));
    const uiSrcDir = existsSync(join(here, "App.tsx")) ? here : resolve(here, "../../../ui/src");
    const appSrc = readFileSync(join(uiSrcDir, "App.tsx"), "utf8");
    const usageSrc = readFileSync(join(uiSrcDir, "UsageOverviewPage.tsx"), "utf8");
    assert.match(appSrc, /reqRefreshSeq !== quotaRefreshSeqRef\.current/, "B06: App.tsx must drop superseded in-flight refreshQuotaState");
    assert.match(appSrc, /applyGatewayQuotaEvent\(/, "B10: App.tsx must route gate-of-ai quota events through applyGatewayQuotaEvent");
    assert.match(usageSrc, /reqFetchSeq !== accountsFetchSeqRef\.current/, "B06: UsageOverviewPage must guard stale async list responses");
  });
});
