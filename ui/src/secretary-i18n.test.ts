import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { buildSecretarySortOptions, formatSecretaryCardCounts } from "./SecretaryPage.js";

const CJK_RE = /[\u4e00-\u9fff]/;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("Secretary page & detail editor English copy polish", () => {
  it("formats singular and plural group/account counts accurately in English and Chinese", () => {
    const prev = i18n.get();
    try {
      i18n.set("en");
      assert.equal(formatSecretaryCardCounts(0, 0), "0 groups · 0 accounts");
      assert.equal(formatSecretaryCardCounts(1, 0), "1 group · 0 accounts");
      assert.equal(formatSecretaryCardCounts(0, 1), "0 groups · 1 account");
      assert.equal(formatSecretaryCardCounts(1, 1), "1 group · 1 account");
      assert.equal(formatSecretaryCardCounts(2, 1), "2 groups · 1 account");
      assert.equal(formatSecretaryCardCounts(1, 3), "1 group · 3 accounts");
      assert.equal(formatSecretaryCardCounts(3, 2), "3 groups · 2 accounts");

      i18n.set("zh-CN");
      assert.equal(formatSecretaryCardCounts(0, 0), "0 组 · 0 账号");
      assert.equal(formatSecretaryCardCounts(1, 1), "1 组 · 1 账号");
      assert.equal(formatSecretaryCardCounts(3, 2), "3 组 · 2 账号");
    } finally {
      i18n.set(prev);
    }
  });

  it("localizes secretary list sort options without leaking Chinese in English mode", () => {
    const prev = i18n.get();
    try {
      i18n.set("en");
      const enSorts = buildSecretarySortOptions();
      assert.deepEqual(
        enSorts.map((o) => [o.value, o.label]),
        [
          ["name", "By Name"],
          ["groups", "By Groups"],
          ["channels", "By Channels"],
        ],
      );
      for (const opt of enSorts) {
        assert.equal(CJK_RE.test(opt.label), false, `English sort option leaked Chinese: ${opt.label}`);
      }

      i18n.set("zh-CN");
      const zhSorts = buildSecretarySortOptions();
      assert.deepEqual(
        zhSorts.map((o) => [o.value, o.label]),
        [
          ["name", "按名称"],
          ["groups", "按负责组数"],
          ["channels", "按渠道数"],
        ],
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("resolves all secretary detail & page i18n keys cleanly in English without Chinese leaks", () => {
    const prev = i18n.get();
    const cases: Array<[string, Record<string, string | number> | undefined]> = [
      ["written.sort.name", undefined],
      ["written.sort.groups", undefined],
      ["written.sort.channels", undefined],
      ["written.sec.card.groupsOne", { count: 1 }],
      ["written.sec.card.groupsMany", { count: 2 }],
      ["written.sec.card.accountsOne", { count: 1 }],
      ["written.sec.card.accountsMany", { count: 2 }],
      ["written.err.noBridge", undefined],
      ["written.channels.notFoundLocal", { id: "hikoo.channel-telegram" }],
      ["written.sec.installMissingReceiptId", undefined],
      ["written.sec.installNotFoundLocal", { id: "sec-1" }],
      ["written.sec.draftCardMeta", { identity: "Neko" }],
      ["written.sec.discardCreate.title", undefined],
      ["written.sec.discardCreate.text", undefined],
      ["written.sec.discardCreate.confirm", undefined],
      ["written.sec.discardEdit.title", undefined],
      ["written.sec.discardEdit.text", undefined],
      ["written.sec.discardEdit.textWithAreas", { areas: "Basics & Runtime" }],
      ["written.sec.discardEdit.confirm", undefined],
      ["written.sec.discardChannel.text", undefined],
      ["written.sec.discardChannel.textWithAreas", { areas: "Telegram" }],
      ["written.sec.sessionStarted", undefined],
      ["written.sec.sessionStopped", undefined],
      ["written.sec.loadingTitle", undefined],
      ["written.sec.loadFailedTitle", undefined],
      ["written.sec.loadingText", undefined],
      ["written.sec.unboundIdentity", undefined],
      ["written.sec.detail.fieldIdentity", undefined],
      ["written.sec.detail.fieldIdentityHint", undefined],
      ["written.sec.detail.fieldIdentityDispatchOnlyHint", undefined],
      ["written.sec.err.quickDeriveDispatchOnlyEdit", undefined],
      ["written.sec.detail.fieldBio", undefined],
      ["written.sec.detail.fieldBioPh", undefined],
      ["written.sec.detail.autoStartToggle", undefined],
      ["written.sec.marketSourceLabel", undefined],
      ["written.sec.defaultName", undefined],
      ["written.sec.field.identityEmpty", undefined],
      ["written.sec.field.identityPh", undefined],
      ["written.sec.field.quickDerive", undefined],
      ["written.sec.field.name", undefined],
      ["written.sec.field.namePh", undefined],
      ["written.sec.field.nameInherited", { name: "Neko" }],
      ["written.sec.field.nameOverridden", undefined],
      ["written.sec.field.nameReset", { name: "Neko" }],
      ["written.sec.field.nameInheritedEmpty", undefined],
      ["written.sec.field.avatar", undefined],
      ["written.sec.field.avatarInherited", undefined],
      ["written.sec.field.avatarOverridden", undefined],
      ["written.sec.field.autoEscalateToggle", undefined],
      ["written.action.resetDefault", undefined],
      ["written.memberModal.keepEditing", undefined],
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

  it("keeps SecretaryDetailEditor and SecretaryPage free of hardcoded Chinese labels for identity binding and sorting", () => {
    const detailSrc = readFileSync(resolve(repoRoot, "ui/src/SecretaryDetailEditor.tsx"), "utf8");
    const pageSrc = readFileSync(resolve(repoRoot, "ui/src/SecretaryPage.tsx"), "utf8");
    assert.equal(detailSrc.includes('label="绑定标准 Hikoo 身份"'), false);
    assert.equal(detailSrc.includes('label="秘书名称"'), false);
    assert.equal(detailSrc.includes('label="秘书头像"'), false);
    assert.equal(detailSrc.includes('label="一句话人设简介（展示在卡片摘要）"'), false);
    assert.equal(pageSrc.includes('label: "按名称"'), false);
    assert.equal(pageSrc.includes('label: "按负责组数"'), false);
    assert.equal(pageSrc.includes('label: "按渠道数"'), false);
  });
});
