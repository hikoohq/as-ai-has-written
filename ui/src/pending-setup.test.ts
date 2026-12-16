import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  formatMarketIdentityHintSummary,
  formatRecommendedGovernanceSummary,
  inspectMemberSeatSetup,
  inspectSecretarySetup,
  inspectTemplatePendingSetup,
  isIdentityItemHarnessMissing,
  isIdentityItemPendingSetup,
} from "./pending-setup.js";
import type { IdentityOption } from "./types.js";

function makeIdentity(partial: Partial<IdentityOption> & { name: string }): IdentityOption {
  return {
    ref: { identity: "dev" },
    issues: [],
    ...partial,
  };
}

describe("pending-setup helpers", () => {
  it("detects pendingSetup vs removed-harness identities accurately", () => {
    assert.equal(isIdentityItemPendingSetup({ pendingSetup: true, issues: [] }), true);
    assert.equal(
      isIdentityItemPendingSetup({ issues: [{ code: "HARNESS_UNCONFIGURED" }] }),
      true,
    );
    assert.equal(isIdentityItemPendingSetup({ issues: [] }), true);
    assert.equal(isIdentityItemPendingSetup({ default: true, issues: [] }), false);
    assert.equal(
      isIdentityItemPendingSetup({ harnessId: "claude-code", targetId: "claude-code", issues: [] }),
      false,
    );
    assert.equal(
      isIdentityItemHarnessMissing({ issues: [{ code: "HARNESS_NOT_FOUND", severity: "error" }] }),
      true,
    );
    assert.equal(isIdentityItemHarnessMissing({ issues: [] }), false);
  });

  it("inspects template member seats including pending identity, removed harness, and ready seats", () => {
    const identities: IdentityOption[] = [
      makeIdentity({ ref: { identity: "ready-id" }, name: "Ready", harnessId: "codex", targetId: "codex" }),
      makeIdentity({ ref: { identity: "pending-id" }, name: "Downloaded", pendingSetup: true }),
      makeIdentity({
        ref: { identity: "removed-engine-id" },
        name: "Broken Engine",
        harnessId: "removed-cli",
        pendingSetup: false,
        issues: [{ code: "HARNESS_NOT_FOUND", severity: "error" }],
      }),
      makeIdentity({ ref: { harness: "claude-code" }, name: "Claude Code", default: true, harnessId: "claude-code", targetId: "claude-code" }),
    ];

    assert.equal(inspectMemberSeatSetup({ identity: "ready-id" }, identities).pending, false);

    const pendingSeat = inspectMemberSeatSetup({ identity: "pending-id" }, identities);
    assert.equal(pendingSeat.pending, true);
    assert.equal(pendingSeat.reason, "pending-identity");
    assert.equal(pendingSeat.identityId, "pending-id");

    const brokenSeat = inspectMemberSeatSetup({ identity: "removed-engine-id" }, identities);
    assert.equal(brokenSeat.pending, true);
    assert.equal(brokenSeat.reason, "missing-harness");
    assert.equal(brokenSeat.identityId, "removed-engine-id");
    assert.equal(brokenSeat.harnessId, "removed-cli");

    const missingSeat = inspectMemberSeatSetup({ identity: "not-installed" }, identities);
    assert.equal(missingSeat.pending, true);
    assert.equal(missingSeat.reason, "missing-identity");

    const missingHarness = inspectMemberSeatSetup({ harness: "gemini" }, identities);
    assert.equal(missingHarness.pending, true);
    assert.equal(missingHarness.reason, "missing-harness");

    assert.equal(inspectMemberSeatSetup({ harness: "claude-code" }, identities).pending, false);
    assert.equal(inspectMemberSeatSetup({ identity: "pending-id", disabled: true }, identities).pending, false);

    const summary = inspectTemplatePendingSetup(
      [
        { identity: "ready-id" },
        { identity: "pending-id" },
        { identity: "removed-engine-id" },
        { identity: "not-installed" },
        { harness: "gemini" },
        { identity: "pending-id", disabled: true },
      ],
      identities,
    );
    assert.equal(summary.hasPending, true);
    assert.equal(summary.pendingCount, 4);
    assert.deepEqual(summary.pendingIdentityIds, ["pending-id", "removed-engine-id"]);
  });

  it("inspects secretary setup for pending, removed-harness, ready draft switch, and loading fallback", () => {
    const identities: IdentityOption[] = [
      makeIdentity({ ref: { identity: "sec-pending" }, name: "Sec Pending", pendingSetup: true }),
      makeIdentity({
        ref: { identity: "sec-broken" },
        name: "Sec Broken",
        harnessId: "removed-cli",
        pendingSetup: false,
        issues: [{ code: "HARNESS_NOT_FOUND", severity: "error" }],
      }),
      makeIdentity({ ref: { identity: "sec-ready" }, name: "Sec Ready", harnessId: "codex", targetId: "codex" }),
    ];

    assert.deepEqual(inspectSecretarySetup({ identity: undefined, harness: undefined }, identities), {
      pending: true,
      reason: "unbound",
    });

    const pendingRes = inspectSecretarySetup({ identity: "sec-pending", pendingSetup: true }, identities);
    assert.equal(pendingRes.pending, true);
    assert.equal(pendingRes.reason, "pending-identity");

    // Removed harness (HARNESS_NOT_FOUND) MUST NOT appear ready even when harnessId is non-empty
    const brokenRes = inspectSecretarySetup({ identity: "sec-broken", pendingSetup: true }, identities);
    assert.equal(brokenRes.pending, true);
    assert.equal(brokenRes.reason, "missing-harness");

    // Switching draft to a ready identity immediately recovers even if server pendingSetup was true
    const readyRes = inspectSecretarySetup({ identity: "sec-ready", pendingSetup: true }, identities);
    assert.equal(readyRes.pending, false);

    // Before catalog loads, respect server-provided pendingSetup flag
    const loadingRes = inspectSecretarySetup({ identity: "sec-pending", pendingSetup: true }, []);
    assert.equal(loadingRes.pending, true);
    assert.equal(loadingRes.reason, "pending-identity");
  });

  it("formats market identity hints and governance recommendations cleanly", () => {
    assert.equal(
      formatMarketIdentityHintSummary(
        { name: "架构猫", harness: "claude-code", model: "claude-sonnet-4-6", reasoningEffort: "high" },
        undefined,
        (id) => (id === "claude-code" ? "Claude Code" : id),
      ),
      "架构猫 · Claude Code · claude-sonnet-4-6 (high)",
    );
    assert.equal(formatMarketIdentityHintSummary(undefined, "codex"), "codex");
    assert.equal(formatMarketIdentityHintSummary(undefined, undefined), "");

    const gov = formatRecommendedGovernanceSummary({
      approvalMode: "auto-routine",
      permissions: { groupOperations: true, workspaceAndRepos: false },
    });
    assert.ok(gov.length > 0);
    assert.equal(formatRecommendedGovernanceSummary(undefined), "");
  });

  it("keeps SecretaryPage & TemplatesPage market handoffs on local config pages and routes installed channel plugins to channels tab (RV-1 / RV-2)", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const secSrc = readFileSync(resolve(repoRoot, "ui/src/SecretaryPage.tsx"), "utf8");
    const tplSrc = readFileSync(resolve(repoRoot, "ui/src/TemplatesPage.tsx"), "utf8");

    // RV-1: SecretaryPage onViewLocal handles installed channel plugins -> channels tab
    assert.match(secSrc, /target\.kind === "plugin"\)\s*openLocalChannel\(target\.id\)/);

    // RV-2: SecretaryPage & TemplatesPage market post-install never auto-enable/chat or auto-instantiate
    assert.doesNotMatch(secSrc, /enable-and-chat/);
    assert.doesNotMatch(secSrc, /written\.sec\.postInstallEnableChat/);
    assert.doesNotMatch(tplSrc, /written\.templates\.postInstallTry/);

    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(t("written.sec.postInstallConfigure", ""), "前往秘书页配置并启用");
      assert.equal(t("written.sec.postInstallChannel", ""), "前往外部渠道配置");
      assert.equal(t("written.templates.postInstallConfigure", ""), "前往模板页查看与配置");
      i18n.set("en");
      assert.equal(t("written.sec.postInstallConfigure", ""), "Configure & Enable Secretary");
      assert.equal(t("written.sec.postInstallChannel", ""), "Configure External Channel");
      assert.equal(t("written.templates.postInstallConfigure", ""), "View & Configure in Templates");
    } finally {
      i18n.set(prev);
    }
  });
});
