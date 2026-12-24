import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import type {
  GatewayQuotaSnapshot,
  HarnessAccountSummary,
  UnifiedQuotaSnapshot,
  UnifiedUsageRow,
} from "@hikoo-core/ai-law-contracts";
import type {
  AdapterCapabilitiesMap,
  Group,
  IdentityOption,
  MemberStatusItem,
  StandardIdentityItem,
} from "./types.js";
import type { QuotaSnapshotMap } from "./identity-options.js";
import {
  buildPrevQuotaCheckedAtMap,
  collectUsageOverviewAutoQuotaTargets,
  collectWorkspaceAutoQuotaDescriptors,
  formatQuotaRefreshFeedback,
  hasAnyPriorQuotaCache,
  hasPriorCacheForWorkspaceRefresh,
  resolveLatestCheckedAt,
  resolveQuotaRefreshOutcome,
  resolveSecretaryAutoQuotaDescriptor,
  resolveUsageRowQuotaSnapshot,
  selectRefreshedWorkspaceQuotaKeys,
  shouldApplySecretaryQuotaUpdate,
} from "./quota-auto-refresh.js";

function makeSnap(
  scope: "account" | "harness" | "gateway",
  scopeId: string,
  overrides: Partial<UnifiedQuotaSnapshot> = {},
): UnifiedQuotaSnapshot {
  return {
    scope,
    scopeId,
    state: "ok",
    source: "adapter-query",
    checkedAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  };
}

function makeAccount(overrides: Partial<HarnessAccountSummary>): HarnessAccountSummary {
  return {
    id: "acc-1",
    targetId: "codex-cli",
    label: "Work",
    rank: 0,
    enabled: true,
    usedBy: [],
    lastAuthState: "logged-in",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeUsageRow(overrides: Partial<UnifiedUsageRow>): UnifiedUsageRow {
  return {
    key: "k",
    label: "L",
    gatewayId: "",
    model: "gpt-5",
    source: "native",
    priceSource: "default",
    requests: 1,
    usageKnownRequests: 1,
    inputTokens: 100,
    freshInputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 50,
    visibleOutputTokens: 50,
    reasoningTokens: 0,
    totalTokens: 150,
    estimatedCostUsd: 0.01,
    unpricedRequests: 0,
    cacheHitRate: 0,
    errors: 0,
    failoverSaves: 0,
    usageUnknownRequests: 0,
    cacheSavedUsd: null,
    reasoningRatio: null,
    ttftP50Ms: null,
    ttftP95Ms: null,
    durationP50Ms: null,
    durationP95Ms: null,
    avgTps: null,
    medianTps: null,
    errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 },
    ...overrides,
  };
}

const CAPS: AdapterCapabilitiesMap = {
  "codex-cli": { mcp: true, skills: true, modelOverride: true, quotaMode: "offline", supportsOfflineQuota: true },
  "gemini-cli": { mcp: true, skills: true, modelOverride: true, quotaMode: "manual-online", supportsOfflineQuota: true },
  "cursor-cli": { mcp: false, skills: false, modelOverride: false, quotaMode: "offline", supportsOfflineQuota: false },
};

describe("As AI Has Written quota auto-refresh frontend helpers", () => {
  it("collectUsageOverviewAutoQuotaTargets deduplicates scopes, respects tiers, and skips ineligible entries", () => {
    const quotaMap: QuotaSnapshotMap = new Map([
      ["account:acc-codex", makeSnap("account", "acc-codex", { remaining: 80, unit: "percent" })],
      ["gateway:gw-ds", makeSnap("gateway", "gw-ds", { remaining: 12.5, unit: "usd" })],
      ["gateway:gw-auth", makeSnap("gateway", "gw-auth", { state: "unknown", errorKind: "auth" })],
    ]);

    const accounts: HarnessAccountSummary[] = [
      makeAccount({ id: "acc-codex", targetId: "codex-cli" }),
      makeAccount({ id: "acc-gemini", targetId: "gemini-cli" }),
      makeAccount({ id: "acc-disabled", targetId: "codex-cli", enabled: false }),
      makeAccount({ id: "acc-logged-out", targetId: "codex-cli", lastAuthState: "logged-out" }),
      makeAccount({ id: "acc-no-quota", targetId: "cursor-cli" }),
    ];

    const identities: IdentityOption[] = [
      { name: "Codex Work", ref: { identity: "id-acc" }, accountId: "acc-codex", targetId: "codex-cli", issues: [] }, // dup of acc-codex
      { name: "DeepSeek", ref: { identity: "id-gw" }, gateway: "gw-ds", issues: [] },
      { name: "Claude", ref: { harness: "h-codex" }, harnessId: "h-codex", targetId: "codex-cli", issues: [] },
      { name: "Cursor", ref: { harness: "h-cursor" }, harnessId: "h-cursor", targetId: "cursor-cli", issues: [] },
    ];

    const summaryRows: UnifiedUsageRow[] = [
      makeUsageRow({ key: "provider:gw-row", label: "OpenRouter", source: "gateway", gatewayId: "gw-row" }),
      makeUsageRow({ key: "provider:gw-ds", label: "DeepSeek", source: "gateway", gatewayId: "gw-ds" }),
    ];

    const targets = collectUsageOverviewAutoQuotaTargets({
      accounts,
      identities,
      quotaMap,
      adapterCapabilities: CAPS,
      summaryRows,
    });

    assert.deepEqual(
      targets.map((t) => ({ key: t.key, tier: t.tier })),
      [
        { key: "account:acc-codex", tier: "offline" },
        { key: "account:acc-gemini", tier: "online" },
        { key: "gateway:gw-ds", tier: "online" },
        { key: "harness:h-codex", tier: "offline" },
        { key: "gateway:gw-row", tier: "online" },
      ],
    );

    const accountsById = new Map(accounts.map((a) => [a.id, a]));
    const harnessIdByTargetId = new Map([["codex-cli", "h-codex"]]);

    assert.equal(
      resolveUsageRowQuotaSnapshot({
        row: makeUsageRow({ accountId: "acc-codex" }),
        groupBy: "account",
        quotaMap,
        accountsById,
        harnessIdByTargetId,
      })?.remaining,
      80,
    );
    assert.equal(
      resolveUsageRowQuotaSnapshot({
        row: makeUsageRow({ source: "gateway", gatewayId: "gw-ds" }),
        groupBy: "provider",
        quotaMap,
        accountsById,
        harnessIdByTargetId,
      })?.remaining,
      12.5,
    );
    assert.equal(
      resolveUsageRowQuotaSnapshot({
        row: makeUsageRow({ model: "gpt-5" }),
        groupBy: "model",
        quotaMap,
        accountsById,
        harnessIdByTargetId,
      }),
      null,
    );
  });

  it("resolveSecretaryAutoQuotaDescriptor resolves single active secretary scope and tier", () => {
    const identities: StandardIdentityItem[] = [
      { id: "id-codex", name: "Codex", harnessId: "h-codex", targetId: "codex-cli", issues: [] },
    ];
    const baseSession = {
      sessionId: "s-1",
      state: "idle" as const,
      targetId: "codex-cli",
      warnings: [],
      busy: false,
      capabilities: { interrupt: false },
    };

    const offline = resolveSecretaryAutoQuotaDescriptor({
      state: {
        config: { id: "default", name: "Sec", enabled: true, identity: "id-codex" },
        session: baseSession,
        quotaScope: { scope: "account", id: "acc-1" },
        quota: makeSnap("account", "acc-1", {
          state: "exhausted",
          resetsAt: "2026-12-16T00:04:00.000Z",
        }),
      },
      identities,
      adapterCapabilities: CAPS,
    });
    assert.deepEqual(offline, {
      key: "account:acc-1",
      scope: { scope: "account", id: "acc-1" },
      tier: "offline",
      checkedAt: "2026-12-16T00:00:00.000Z",
      resetsAt: "2026-12-16T00:04:00.000Z",
    });

    const gateway = resolveSecretaryAutoQuotaDescriptor({
      state: {
        config: { id: "default", name: "Sec", enabled: true },
        session: { ...baseSession, sessionId: "s-2", targetId: undefined },
        quotaScope: { scope: "gateway", id: "gw-1" },
        quota: makeSnap("gateway", "gw-1"),
      },
      identities,
      adapterCapabilities: CAPS,
    });
    assert.equal(gateway?.tier, "online");
    assert.equal(gateway?.key, "gateway:gw-1");

    const skipped = resolveSecretaryAutoQuotaDescriptor({
      state: {
        config: { id: "default", name: "Sec", enabled: true },
        session: baseSession,
        quotaScope: { scope: "account", id: "acc-1" },
        quota: makeSnap("account", "acc-1", { state: "unsupported" }),
      },
      identities,
      adapterCapabilities: CAPS,
    });
    assert.equal(skipped, null);
  });

  it("collectWorkspaceAutoQuotaDescriptors deduplicates shared member scopes and skips disabled/skippable members", () => {
    const group: Group = {
      specVersion: "1",
      id: "g-1",
      workspaceId: "ws-1",
      name: "Demo",
      leadMemberId: "m1",
      rules: "",
      createdAt: "2026-12-01T00:00:00.000Z",
      members: [
        { id: "m1", name: "Lead", role: "lead", identity: "id-codex" },
        { id: "m2", name: "Peer", role: "dev", identity: "id-codex" }, // shares same account:acc-shared
        { id: "m3", name: "Disabled", role: "off", identity: "id-gw", disabled: true },
        { id: "m4", name: "API", role: "api", identity: "id-gw" },
        { id: "m5", name: "AuthErr", role: "err", identity: "id-err" },
      ],
    };

    const statuses = new Map<string, MemberStatusItem>([
      ["m1", { memberId: "m1", status: { state: "idle" }, quotaScope: { scope: "account", id: "acc-shared" } }],
      ["m2", { memberId: "m2", status: { state: "idle" }, quotaScope: { scope: "account", id: "acc-shared" } }],
      ["m3", { memberId: "m3", status: { state: "stopped" }, quotaScope: { scope: "gateway", id: "gw-disabled" } }],
      ["m4", { memberId: "m4", status: { state: "idle" }, quotaScope: { scope: "gateway", id: "gw-active" } }],
      [
        "m5",
        {
          memberId: "m5",
          status: { state: "idle" },
          quotaScope: { scope: "account", id: "acc-err" },
          quota: makeSnap("account", "acc-err", { state: "unknown", errorKind: "auth" }),
        },
      ],
    ]);

    const identities: IdentityOption[] = [
      { name: "Codex", ref: { identity: "id-codex" }, accountId: "acc-shared", targetId: "codex-cli", issues: [] },
      { name: "Gateway", ref: { identity: "id-gw" }, gateway: "gw-active", issues: [] },
      { name: "Err", ref: { identity: "id-err" }, accountId: "acc-err", targetId: "codex-cli", issues: [] },
    ];

    const descriptors = collectWorkspaceAutoQuotaDescriptors({
      group,
      statuses,
      identities,
      adapterCapabilities: CAPS,
      quotaMap: new Map(),
    });

    assert.deepEqual(
      descriptors.map((d) => ({ key: d.key, tier: d.tier })),
      [
        { key: "account:acc-shared", tier: "offline" },
        { key: "gateway:gw-active", tier: "online" },
      ],
    );
  });

  it("rejects stale or cross-binding secretary quota responses and filters workspace refreshed keys strictly", () => {
    const identities: StandardIdentityItem[] = [
      { id: "id-a", name: "A", accountId: "acc-a", targetId: "codex-cli", issues: [] },
      { id: "id-b", name: "B", accountId: "acc-b", targetId: "codex-cli", issues: [] },
    ];
    const t0 = "2026-12-16T00:00:00.000Z";
    const t1 = "2026-12-16T00:05:00.000Z";
    const t2 = "2026-12-16T00:06:00.000Z";

    // Secretary switched binding A -> B: delayed response from A (even with auth error) must NOT apply to B
    assert.equal(
      shouldApplySecretaryQuotaUpdate({
        prev: {
          config: { id: "sec-1", name: "Sec", enabled: true, identity: "id-b" },
          quotaScope: { scope: "account", id: "acc-b" },
          quota: makeSnap("account", "acc-b", { checkedAt: t0 }),
        },
        targetSecId: "sec-1",
        expectedScopeKey: "account:acc-a",
        incoming: makeSnap("account", "acc-a", { checkedAt: t2, state: "unknown", errorKind: "auth" }),
        identities,
      }),
      false,
    );

    // Same scope, older T0 response arriving after T2 event must be rejected
    assert.equal(
      shouldApplySecretaryQuotaUpdate({
        prev: {
          config: { id: "sec-1", name: "Sec", enabled: true, identity: "id-a" },
          quotaScope: { scope: "account", id: "acc-a" },
          quota: makeSnap("account", "acc-a", { checkedAt: t2, remaining: 50 }),
        },
        targetSecId: "sec-1",
        expectedScopeKey: "account:acc-a",
        incoming: makeSnap("account", "acc-a", { checkedAt: t0, remaining: 80 }),
        identities,
      }),
      false,
    );

    // Same secretary + matching scope + newer timestamp is accepted
    assert.equal(
      shouldApplySecretaryQuotaUpdate({
        prev: {
          config: { id: "sec-1", name: "Sec", enabled: true, identity: "id-a" },
          quotaScope: { scope: "account", id: "acc-a" },
          quota: makeSnap("account", "acc-a", { checkedAt: t0, remaining: 80 }),
        },
        targetSecId: "sec-1",
        expectedScopeKey: "account:acc-a",
        incoming: makeSnap("account", "acc-a", { checkedAt: t1, remaining: 77 }),
        identities,
      }),
      true,
    );

    // Workspace manual refresh key filtering: only fresh non-stale non-error snapshots markRefreshed
    const prevByKey = new Map<string, string | null>([
      ["account:acc-fresh", t0],
      ["account:acc-same", t0],
      ["account:acc-stale", t0],
      ["gateway:gw-fresh", t0],
    ]);
    const legacyGwFresh: GatewayQuotaSnapshot = {
      gatewayId: "gw-fresh",
      state: "ok",
      remaining: 10,
      unit: "usd",
      source: "adapter-query",
      checkedAt: t1,
    };
    assert.deepEqual(selectRefreshedWorkspaceQuotaKeys([], prevByKey), []);
    assert.deepEqual(
      selectRefreshedWorkspaceQuotaKeys(
        [
          makeSnap("account", "acc-fresh", { checkedAt: t1 }),
          makeSnap("account", "acc-same", { checkedAt: t0 }),
          makeSnap("account", "acc-stale", { checkedAt: t1, stale: true }),
          makeSnap("account", "acc-err", { checkedAt: t1, errorKind: "transient" }),
          legacyGwFresh,
        ],
        prevByKey,
      ),
      ["account:acc-fresh", "gateway:gw-fresh"],
    );
  });
});

describe("quota refresh feedback cache-aware copy (TODO #AE)", () => {
  it("distinguishes first-time no-cache failures from cached fallbacks in zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      // Never had any cache: must NOT claim a prior cache was kept
      const noCacheMembers = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 1,
        freshCount: 0,
        hasPriorCache: false,
      });
      assert.equal(noCacheMembers.outcome, "no-cache");
      assert.equal(noCacheMembers.error, true);
      assert.equal(noCacheMembers.text, "暂未获取到额度记录，请发起一次对话或稍后再试。");
      assert.equal(noCacheMembers.text.includes("已保留上次缓存"), false);

      const noCacheSec = formatQuotaRefreshFeedback({
        target: "secretary",
        totalSnapshots: 1,
        freshCount: 0,
        hasPriorCache: false,
      });
      assert.equal(noCacheSec.outcome, "no-cache");
      assert.equal(noCacheSec.error, true);
      assert.equal(noCacheSec.text, "暂未获取到额度记录，请发起一次对话或稍后再试。");

      // Prior cache existed: keep the legacy "cached fallback kept" wording
      const cached = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 1,
        freshCount: 0,
        hasPriorCache: true,
      });
      assert.equal(cached.outcome, "kept-cache");
      assert.equal(cached.error, true);
      assert.equal(cached.text, "未取得最新额度，已保留上次缓存。");

      // Fresh data: full success with no error tone
      const fresh = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 2,
        freshCount: 2,
        hasPriorCache: false,
      });
      assert.equal(fresh.outcome, "refreshed");
      assert.equal(fresh.error, false);
      assert.equal(fresh.text, "已刷新成员额度。");
      const freshSec = formatQuotaRefreshFeedback({
        target: "secretary",
        totalSnapshots: 1,
        freshCount: 1,
        hasPriorCache: true,
      });
      assert.equal(freshSec.outcome, "refreshed");
      assert.equal(freshSec.text, "已刷新秘书额度。");

      // Partial success: must report partial warn notice rather than claiming full refresh
      const partial2 = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 2,
        freshCount: 1,
        hasPriorCache: false,
      });
      assert.equal(partial2.outcome, "partial");
      assert.equal(partial2.error, true);
      assert.equal(partial2.text, "成员额度刷新部分完成：1 项成功，1 项未更新。");
      const partial3 = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 3,
        freshCount: 1,
        hasPriorCache: true,
      });
      assert.equal(partial3.outcome, "partial");
      assert.equal(partial3.error, true);
      assert.equal(partial3.text, "成员额度刷新部分完成：1 项成功，2 项未更新。");

      // Zero queryable snapshots for members keeps the dedicated empty message
      const emptyMembers = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 0,
        freshCount: 0,
        hasPriorCache: false,
      });
      assert.equal(emptyMembers.outcome, "empty");
      assert.equal(emptyMembers.text, "当前没有可查询的成员额度。");

      i18n.set("en");
      const enNoCache = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 1,
        freshCount: 0,
        hasPriorCache: false,
      });
      assert.equal(enNoCache.error, true);
      assert.equal(/[\u4e00-\u9fff]/.test(enNoCache.text), false);
      assert.equal(enNoCache.text.includes("cache"), false);
      assert.equal(enNoCache.text, "No quota record available yet. Start a conversation or try again later.");
      const enCached = formatQuotaRefreshFeedback({
        target: "secretary",
        totalSnapshots: 1,
        freshCount: 0,
        hasPriorCache: true,
      });
      assert.equal(enCached.text, "Couldn't fetch the latest quota; kept the last cached record.");
      assert.equal(/[\u4e00-\u9fff]/.test(enCached.text), false);
      const enEmpty = formatQuotaRefreshFeedback({
        target: "secretary",
        totalSnapshots: 1,
        freshCount: 0,
        hasPriorCache: false,
      });
      assert.equal(enEmpty.outcome, "no-cache");
      assert.equal(enEmpty.text, "No quota record available yet. Start a conversation or try again later.");
      const enPartial = formatQuotaRefreshFeedback({
        target: "members",
        totalSnapshots: 3,
        freshCount: 1,
        hasPriorCache: true,
      });
      assert.equal(enPartial.outcome, "partial");
      assert.equal(enPartial.error, true);
      assert.equal(/[\u4e00-\u9fff]/.test(enPartial.text), false);
      assert.equal(enPartial.text, "Member quota refresh partially completed: 1 updated, 2 unchanged.");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("detects prior cache only from non-empty checkedAt stamps and classifies outcomes strictly", () => {
    assert.equal(hasAnyPriorQuotaCache(new Map<string, string | null>()), false);
    assert.equal(
      hasAnyPriorQuotaCache(new Map<string, string | null | undefined>([["account:a", null], ["gateway:g", "  "], ["harness:h", undefined]])),
      false,
    );
    assert.equal(
      hasAnyPriorQuotaCache(new Map<string, string | null>([["account:a", null], ["gateway:g", "2026-12-16T00:00:00.000Z"]])),
      true,
    );

    assert.equal(resolveQuotaRefreshOutcome({ totalSnapshots: 0, freshCount: 0, hasPriorCache: true }), "empty");
    assert.equal(resolveQuotaRefreshOutcome({ totalSnapshots: 3, freshCount: 0, hasPriorCache: false }), "no-cache");
    assert.equal(resolveQuotaRefreshOutcome({ totalSnapshots: 3, freshCount: 0, hasPriorCache: true }), "kept-cache");
    assert.equal(resolveQuotaRefreshOutcome({ totalSnapshots: 3, freshCount: 1, hasPriorCache: false }), "partial");
    assert.equal(resolveQuotaRefreshOutcome({ totalSnapshots: 3, freshCount: 3, hasPriorCache: false }), "refreshed");
  });

  it("wires both workspace and secretary manual refresh callbacks through cache-aware feedback (no unconditional cache claim)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
    const wsSrc = readFileSync(resolve(root, "ui/src/useWorkspaceData.ts"), "utf8");
    const secSrc = readFileSync(resolve(root, "ui/src/SecretaryView.tsx"), "utf8");
    for (const [name, src] of [["useWorkspaceData.ts", wsSrc], ["SecretaryView.tsx", secSrc]] as const) {
      assert.equal(src.includes('"未取得最新额度，已保留上次缓存。"'), false, `${name} must not hardcode cached-fallback copy`);
      assert.equal(src.includes("hasAnyPriorQuotaCache"), true, `${name} must check prior cache before claiming it was kept`);
      assert.equal(src.includes("formatQuotaRefreshFeedback"), true, `${name} must use shared cache-aware feedback`);
    }
  });

  it("seeds previous checkedAt from quotaMap & statuses so unchanged pool/cached scopes never falsely report refreshed", () => {
    const t0 = "2026-12-16T00:00:00.000Z";
    const t1 = "2026-12-16T00:05:00.000Z";
    const quotaMap: QuotaSnapshotMap = new Map([
      ["account:acc-pool-2", makeSnap("account", "acc-pool-2", { checkedAt: t0 })],
    ]);
    const prevMap = buildPrevQuotaCheckedAtMap({
      descriptors: [{ key: "account:acc-pool-1", checkedAt: t0 }],
      statuses: new Map([
        ["m1", { quota: makeSnap("account", "acc-pool-1", { checkedAt: t0 }) }],
      ]),
      quotaMap,
    });
    const unchangedReturned = [makeSnap("account", "acc-pool-2", { checkedAt: t0 })];
    assert.deepEqual(selectRefreshedWorkspaceQuotaKeys(unchangedReturned, prevMap), []);
    assert.equal(hasPriorCacheForWorkspaceRefresh(unchangedReturned, prevMap, false), true);
    const feedback = formatQuotaRefreshFeedback({
      target: "members",
      totalSnapshots: unchangedReturned.length,
      freshCount: 0,
      hasPriorCache: true,
    });
    assert.equal(feedback.outcome, "kept-cache");
    assert.equal(feedback.error, true);

    const freshReturned = [makeSnap("account", "acc-pool-2", { checkedAt: t1 })];
    assert.deepEqual(selectRefreshedWorkspaceQuotaKeys(freshReturned, prevMap), ["account:acc-pool-2"]);

    assert.equal(resolveLatestCheckedAt(null, undefined, t0, t1), t1);
    assert.equal(resolveLatestCheckedAt(undefined, null), null);

    // #170 W1-2c: attemptedKeys & failedCount prevent false all-green and avoid cross-scope cache leakage
    assert.equal(
      hasPriorCacheForWorkspaceRefresh([], prevMap, true, ["account:acc-uncached"]),
      false,
      "must check attemptedKeys against prevMap instead of falling back to unrelated member cache",
    );
    assert.equal(
      hasPriorCacheForWorkspaceRefresh([], prevMap, false, ["account:acc-pool-2"]),
      true,
    );
    const failedOutcome = formatQuotaRefreshFeedback({
      target: "members",
      totalSnapshots: 3,
      freshCount: 1,
      failedCount: 2,
      hasPriorCache: false,
    });
    assert.equal(failedOutcome.outcome, "partial");
    assert.equal(failedOutcome.error, true);
  });
});
