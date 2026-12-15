import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HISTORIAN_FEATURE_MODE,
  isHistorianFeatureEnabled,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { getHistorianComingSoonContent, HistorianComingSoon } from "./HistorianComingSoon.js";
import { HistorianPage } from "./HistorianPage.js";
import { fetchHistorianClosePromptConfig } from "./HistorianPrompt.js";
import { secretaryDomainLabel } from "./SecretaryPermissionsField.js";

describe("Historian feature flag & Coming Soon frontend gating (R5)", () => {
  it("defaults to coming-soon and supports explicit enabled mode", () => {
    assert.equal(HISTORIAN_FEATURE_MODE, "coming-soon");
    assert.equal(isHistorianFeatureEnabled(), false);
    assert.equal(isHistorianFeatureEnabled("coming-soon"), false);
    assert.equal(isHistorianFeatureEnabled("enabled"), true);
  });

  it("routes HistorianPage to HistorianComingSoon by default and restores full page when enabled", () => {
    const baseProps = {
      active: true,
      historianSignal: 0,
      jobsSignal: 0,
      knowledgeSignal: 0,
      onStatus: () => {},
    };

    const comingSoonEl = HistorianPage(baseProps);
    assert.equal(comingSoonEl.type, HistorianComingSoon);

    const explicitComingSoonEl = HistorianPage({ ...baseProps, historianMode: "coming-soon" });
    assert.equal(explicitComingSoonEl.type, HistorianComingSoon);

    const enabledEl = HistorianPage({ ...baseProps, historianMode: "enabled" });
    assert.notEqual(enabledEl.type, HistorianComingSoon);
    assert.equal(typeof enabledEl.type, "function");
  });

  it("provides complete bilingual Coming Soon folio copy in zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zh = getHistorianComingSoonContent();
      assert.equal(zh.title, "知识库");
      assert.ok(zh.badge.includes("Coming Soon"));
      assert.equal(zh.pillars.length, 3);
      assert.ok(zh.pillars.some((p) => p.title.includes("三层开放知识库")));
      assert.ok(zh.pillars.some((p) => p.title.includes("既有笔记完好保留")));
      assert.ok(zh.footNote.includes("零额外额度消耗"));

      i18n.set("en");
      const en = getHistorianComingSoonContent();
      assert.equal(en.title, "Knowledge");
      assert.equal(en.badge, "Coming Soon");
      assert.equal(en.pillars.length, 3);
      assert.ok(en.pillars.some((p) => p.title.includes("Three-Tier Open Knowledge")));
      assert.ok(en.pillars.some((p) => p.title.includes("Local Notes Preserved")));
      assert.ok(en.footNote.toLowerCase().includes("zero token"));
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("short-circuits Historian close prompt RPCs in coming-soon mode and restores them when enabled", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const fakeBridge = {
      async invoke<T = unknown>(method: string, params?: unknown): Promise<T> {
        calls.push({ method, params });
        return {
          mode: "inherit",
          enabled: true,
          promptOnClose: true,
          missingIdentity: false,
          effectiveConfig: {
            enabled: true,
            promptOnClose: true,
            autoIntervalMinutes: 0,
            identityId: "id-hist",
          },
        } as T;
      },
    };

    const defaultResult = await fetchHistorianClosePromptConfig(fakeBridge, "ws-alpha");
    assert.equal(defaultResult, null);
    assert.equal(calls.length, 0);

    const comingSoonResult = await fetchHistorianClosePromptConfig(fakeBridge, "ws-alpha", "coming-soon");
    assert.equal(comingSoonResult, null);
    assert.equal(calls.length, 0);

    const enabledResult = await fetchHistorianClosePromptConfig(fakeBridge, "ws-alpha", "enabled");
    assert.ok(enabledResult);
    assert.equal(enabledResult.enabled, true);
    assert.equal(enabledResult.promptOnClose, true);
    assert.deepEqual(calls, [{ method: "groups.historian.get", params: { workspaceId: "ws-alpha" } }]);
  });

  it("converges secretary knowledgeAndArchive domain label to Echoes-only when coming-soon and restores when enabled", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(secretaryDomainLabel("knowledgeAndArchive"), "会话回响");
      assert.equal(secretaryDomainLabel("knowledgeAndArchive", "coming-soon"), "会话回响");
      assert.equal(secretaryDomainLabel("knowledgeAndArchive", "enabled"), "忆庭归档与会话回响");

      i18n.set("en");
      assert.equal(secretaryDomainLabel("knowledgeAndArchive"), "Session Echoes");
      assert.equal(secretaryDomainLabel("knowledgeAndArchive", "coming-soon"), "Session Echoes");
      assert.equal(secretaryDomainLabel("knowledgeAndArchive", "enabled"), "Knowledge & Echoes");
    } finally {
      i18n.set(prevLocale);
    }
  });
});
