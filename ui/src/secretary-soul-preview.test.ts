import * as assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import { summarizeSecretarySoul } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { SecretarySoulPreview } from "./SecretarySoulPreview.js";

const CJK_RE = /[\u4e00-\u9fff]/;

describe("SecretarySoulPreview rendering & bilingual secretary/template labels", () => {
  it("renders title, persona, and up to 3 guidelines using shared .market-card-soul* classes", () => {
    const soul = summarizeSecretarySoul(
      "# 守望助手\n\n专注交付验收与风险把关。\n\n- 先核对证据\n- 拒绝过度设计\n- 保持最小改动\n- 留存验证记录",
      "",
    );
    const html = renderToStaticMarkup(createElement(SecretarySoulPreview, { soul }));
    assert.match(html, /class="market-card-soul wsc-card-soul"/);
    assert.match(html, /class="market-card-soul-title"[^>]*>守望助手</);
    assert.match(html, /class="market-card-soul-persona"[^>]*>专注交付验收与风险把关。/);
    const tags = html.match(/class="market-card-soul-tag"/g) ?? [];
    assert.equal(tags.length, 3);
    assert.match(html, /先核对证据/);
    assert.doesNotMatch(html, /留存验证记录/);
  });

  it("renders guidelines for list-only SOUL and MEMORY-only fallback, and omits block when empty", () => {
    const listOnly = summarizeSecretarySoul("- 先核对证据\n- 记录关键决定", "");
    const listHtml = renderToStaticMarkup(createElement(SecretarySoulPreview, { soul: listOnly }));
    assert.match(listHtml, /class="market-card-soul-tag"[^>]*>先核对证据</);
    assert.match(listHtml, /class="market-card-soul-tag"[^>]*>记录关键决定</);
    assert.doesNotMatch(listHtml, /class="market-card-soul-title"/);
    assert.doesNotMatch(listHtml, /class="market-card-soul-persona"/);

    const memoryOnly = summarizeSecretarySoul("", "- 始终先跑隔离测试");
    assert.equal(memoryOnly?.source, "memory");
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const memoryHtmlZh = renderToStaticMarkup(createElement(SecretarySoulPreview, { soul: memoryOnly }));
      assert.match(memoryHtmlZh, /data-soul-source="memory"/);
      assert.match(memoryHtmlZh, /class="wsc-card-soul-eyebrow"[^>]*>记忆</);
      assert.match(memoryHtmlZh, /class="market-card-soul-tag"[^>]*>始终先跑隔离测试</);

      i18n.set("en");
      const memoryHtmlEn = renderToStaticMarkup(createElement(SecretarySoulPreview, { soul: memoryOnly }));
      assert.match(memoryHtmlEn, /data-soul-source="memory"/);
      assert.match(memoryHtmlEn, /class="wsc-card-soul-eyebrow"[^>]*>MEMORY</);

      const soulPriority = summarizeSecretarySoul("- 先核对证据", "- 记住偏好");
      assert.equal(soulPriority?.source, "soul");
      const soulHtml = renderToStaticMarkup(createElement(SecretarySoulPreview, { soul: soulPriority }));
      assert.match(soulHtml, /data-soul-source="soul"/);
      assert.match(soulHtml, /class="wsc-card-soul-eyebrow"[^>]*>SOUL</);
    } finally {
      i18n.set(prevLocale);
    }

    const empty = summarizeSecretarySoul("", "");
    assert.equal(empty, undefined);
    assert.equal(renderToStaticMarkup(createElement(SecretarySoulPreview, { soul: empty })), "");
  });

  it("renders English secretary & template labels without leaked Chinese characters or raw placeholders", () => {
    const prev = i18n.get();
    const cases: Array<[string, Record<string, string | number> | undefined]> = [
      ["written.market.installFromMarket", undefined],
      ["written.sec.backToMinePlain", undefined],
      ["written.sec.marketTitle", undefined],
      ["written.sec.soulSummaryAria", undefined],
      ["written.sec.defaultSummary", undefined],
      ["written.sec.card.noIdentity", undefined],
      ["written.sec.card.defaultHarness", { harness: "claude-code" }],
      ["written.sec.card.memoryTag", undefined],
      ["written.sec.card.patrolTag", { minutes: 15 }],
      ["written.sec.card.counts", { groups: 2, channels: 3 }],
      ["written.sec.card.metricGroupsLabel", undefined],
      ["written.sec.card.metricChannelsLabel", undefined],
      ["written.sec.card.metricApprovalsLabel", undefined],
      ["written.sec.card.countUnit", { count: 2 }],
      ["written.sec.card.approvalUnit", { count: 1 }],
      ["written.sec.list.noMatchTitle", undefined],
      ["written.sec.list.noMatchText", undefined],
      ["written.sec.list.emptyTitle", undefined],
      ["written.sec.list.emptyText", undefined],
      ["written.sec.installedRefreshWarn", undefined],
      ["written.channels.backToListPlain", undefined],
      ["written.channels.marketTitle", undefined],
      ["written.channels.emptyNoPluginsTitle", undefined],
      ["written.channels.emptyNoPluginsText", undefined],
      ["written.channels.emptyNoAccountsTitle", undefined],
      ["written.channels.emptyNoAccountsText", undefined],
      ["written.channels.uninstalledRefreshWarn", { id: "telegram" }],
      ["written.templates.backToMinePlain", undefined],
      ["written.templates.marketTitle", undefined],
      ["written.templates.list.loadingTitle", undefined],
      ["written.templates.list.noMatchTitle", undefined],
      ["written.templates.list.noMatchText", undefined],
      ["written.templates.list.emptyTitle", undefined],
      ["written.templates.list.emptyText", undefined],
      ["written.templates.installedRefreshWarn", undefined],
      ["written.templates.uninstalledRefreshWarn", { id: "tpl-demo" }],
    ];

    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        for (const [key, vars] of cases) {
          const text = t(key, "__MISSING__", vars);
          assert.notEqual(text, "__MISSING__", `${locale} missing key ${key}`);
          assert.equal(/\{[a-zA-Z0-9_]+\}/.test(text), false, `${locale} unresolved placeholder in ${key}: ${text}`);
          if (locale === "en") {
            assert.equal(CJK_RE.test(text), false, `English locale leaked Chinese in ${key}: ${text}`);
          }
        }
      }
    } finally {
      i18n.set(prev);
    }
  });
});
