import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GatewayQuotaSnapshot, UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import {
  hasMemberQuotaScope,
  mergeQuotaSnapshot,
  mergeQuotaSnapshots,
  resolveIdentityQuotaScope,
  resolveTemplatesTabNav,
  toIdentityOption,
} from "./identity-options.js";
import {
  buildSecretaryQuotaRefreshCall,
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
});
