import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  fmtEquivUsd,
  formatQuotaWindowConsumption,
  formatRowQuotaConsumption,
  quotaAttributionLabel,
  quotaAttributionTip,
  quotaAttributionTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { coverageNoteCopy, formatUsageCompactTokens } from "./GroupUsageDrawer.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = existsSync(join(HERE, "GroupUsageDrawer.tsx"))
  ? HERE
  : resolve(HERE, "../../../ui/src");

describe("Group & Secretary usage drawer helpers and guardrails", () => {
  it("formats compact tokens and coverage notes consistently across zh-CN and en", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(formatUsageCompactTokens(null), "—");
      assert.equal(formatUsageCompactTokens(42_500), "42.5K");
      assert.equal(formatUsageCompactTokens(1_500_000), "1.50M");
      assert.ok(coverageNoteCopy("gateway_offline_degraded").includes("内置主流模型参考价"));
      assert.ok(coverageNoteCopy("subscription_or_unpriced").includes("不代表实际扣款"));
      assert.ok(coverageNoteCopy("quota_apportioned").includes("加权分摊"));

      assert.equal(fmtEquivUsd(1.42), "约 $1.420");
      assert.equal(
        formatQuotaWindowConsumption({ windowKey: "5h", windowKind: "5h", windowLabel: "5h", consumedPercent: 14.5 }),
        "5h 消耗 14.5%",
      );
      assert.equal(
        formatQuotaWindowConsumption({ windowKey: "7d-opus", windowKind: "7d", windowLabel: "7d-opus", consumedPercent: 5 }),
        "7d-opus 消耗 5%",
      );
      assert.equal(quotaAttributionLabel("exact"), "独用实测");
      assert.equal(quotaAttributionLabel("apportioned"), "共享池估算");
      assert.equal(quotaAttributionTone("exact"), "ok");
      assert.equal(quotaAttributionTone("apportioned"), "waiting");
      assert.ok(quotaAttributionTip("apportioned").includes("分摊"));

      i18n.set("en");
      assert.equal(fmtEquivUsd(1.42), "~$1.420");
      assert.equal(
        formatQuotaWindowConsumption({ windowKey: "5h", windowKind: "5h", windowLabel: "5h", consumedPercent: 14.5 }),
        "5h 14.5% used",
      );
      assert.equal(
        formatQuotaWindowConsumption({ windowKey: "7d-opus", windowKind: "7d", windowLabel: "7d-opus", consumedPercent: 5 }),
        "7d-opus 5% used",
      );
      assert.equal(
        formatRowQuotaConsumption({ fiveHourPercent: 6.5, sevenDayPercent: 2, attributionMode: "exact" }),
        "5h 6.5% used · 7d 2% used",
      );
      assert.ok(!formatQuotaWindowConsumption({ windowKey: "5h", windowKind: "5h", consumedPercent: 20.5 }).includes("-"));
    } finally {
      i18n.set(prev);
    }
  });

  it("keeps GroupUsageDrawer free of test-only window guards and keeps Secretary usage callbacks stable (C2 & C3)", () => {
    const groupSrc = readFileSync(join(UI_SRC_DIR, "GroupUsageDrawer.tsx"), "utf8");
    assert.ok(!groupSrc.includes('typeof window === "undefined"'), "GroupUsageDrawer must not branch on typeof window for tests");

    const secViewSrc = readFileSync(join(UI_SRC_DIR, "SecretaryView.tsx"), "utf8");
    assert.ok(secViewSrc.includes("onSummaryLoaded={handleSecretaryUsageSummaryLoaded}"));
    assert.ok(
      secViewSrc.includes("includeCurrentSession: false"),
      "SecretaryView header badge must pass includeCurrentSession: false to skip current-session report",
    );
    assert.ok(
      !secViewSrc.includes("chatMessages.length, fetchSecretaryUsageBadge"),
      "SecretaryView badge effect must not re-fetch on every chat message",
    );

    const secDrawerSrc = readFileSync(join(UI_SRC_DIR, "SecretaryUsageDrawer.tsx"), "utf8");
    assert.ok(!secDrawerSrc.includes("includeCurrentSession: false"), "SecretaryUsageDrawer must keep full default report");
    assert.ok(secDrawerSrc.includes("onSummaryLoadedRef.current?.(res)"));
    assert.ok(
      secDrawerSrc.includes("[bridge, secretaryId, toast]"),
      "SecretaryUsageDrawer loadUsage must not depend on parent callback identity",
    );
    assert.ok(secDrawerSrc.includes("written.sec.usage.openGlobalTitle"));
  });
});
