import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  affectedChannelAccountsForSecretary,
  buildSecretaryDeleteDialogCopy,
  formatSecretaryDeletedStatus,
  resolveDeleteTakeoverSecretary,
  type DeleteTakeoverCandidate,
} from "./secretary-delete.js";
import type { ChannelAccountItem, ChannelPluginGroup } from "./types.js";

function makeAccount(
  overrides: Partial<ChannelAccountItem> & Pick<ChannelAccountItem, "pluginId" | "accountId">,
): ChannelAccountItem {
  return {
    displayName: "Lark / 飞书",
    nodeId: "local",
    enabled: true,
    state: "connected",
    fields: [],
    bindings: [],
    ...overrides,
  };
}

function makeSecretary(
  overrides: Partial<DeleteTakeoverCandidate> & Pick<DeleteTakeoverCandidate, "id" | "name">,
): DeleteTakeoverCandidate {
  return {
    isChief: false,
    enabled: true,
    configured: true,
    ...overrides,
  };
}

function withLocale(locale: "zh-CN" | "en", fn: () => void) {
  const prev = i18n.get();
  try {
    i18n.set(locale);
    fn();
  } finally {
    i18n.set(prev);
  }
}

function assertNoUnresolvedPlaceholders(value: string, label: string) {
  assert.equal(/\{[a-zA-Z0-9_]+\}/.test(value), false, `Unresolved placeholder in ${label}: ${value}`);
}

describe("secretary-delete helpers (F1)", () => {
  it("extracts account-level and chat-level affected channel accounts with deduplication", () => {
    const groups: ChannelPluginGroup[] = [
      {
        pluginId: "hikoo.channel-lark",
        displayName: "Lark / 飞书",
        accounts: [
          makeAccount({
            pluginId: "hikoo.channel-lark",
            accountId: "default",
            displayName: "",
            label: "工作号",
            secretaryId: "sec-del",
            bindings: [
              { externalChatId: "chat-1", target: { kind: "secretary", secretaryId: "sec-del" } },
              { externalChatId: "chat-2", target: { kind: "secretary", secretaryId: "sec-del" } },
            ],
          }),
          makeAccount({
            pluginId: "hikoo.channel-lark",
            accountId: "other-owned",
            displayName: "Lark / 飞书",
            label: "客服号",
            secretaryId: "sec-chief",
            bindings: [
              { externalChatId: "chat-3", target: { kind: "secretary", secretaryId: "sec-del" } },
            ],
          }),
          makeAccount({
            pluginId: "hikoo.channel-lark",
            accountId: "unrelated",
            displayName: "Lark / 飞书",
            secretaryId: "sec-chief",
            bindings: [
              { externalChatId: "chat-4", target: { kind: "secretary", secretaryId: "sec-chief" } },
            ],
          }),
        ],
      },
      {
        pluginId: "hikoo.channel-telegram",
        displayName: "Telegram",
        accounts: [
          makeAccount({
            pluginId: "hikoo.channel-telegram",
            accountId: "ops-bot",
            displayName: "Telegram",
            secretaryId: null,
            bindings: [
              { externalChatId: "12345", target: { kind: "secretary", secretaryId: "sec-del" } },
            ],
          }),
          // Duplicate key to verify deduplication merges cleanly.
          makeAccount({
            pluginId: "hikoo.channel-lark",
            accountId: "default",
            displayName: "Lark / 飞书",
            label: "工作号",
            secretaryId: "sec-del",
          }),
        ],
      },
    ];

    const affected = affectedChannelAccountsForSecretary(groups, "sec-del");
    assert.equal(affected.length, 3);
    assert.deepEqual(
      affected.map((item) => ({
        key: item.key,
        title: item.title,
        accountBound: item.accountBound,
        chatBindingCount: item.chatBindingCount,
      })),
      [
        {
          key: "hikoo.channel-lark:default",
          title: "Lark / 飞书 · 工作号",
          accountBound: true,
          chatBindingCount: 2,
        },
        {
          key: "hikoo.channel-lark:other-owned",
          title: "Lark / 飞书 · 客服号",
          accountBound: false,
          chatBindingCount: 1,
        },
        {
          key: "hikoo.channel-telegram:ops-bot",
          title: "Telegram · ops-bot",
          accountBound: false,
          chatBindingCount: 1,
        },
      ],
    );
    assert.deepEqual(affectedChannelAccountsForSecretary(groups, "   "), []);
  });

  it("resolves takeover secretary consistently with backend fallback rules", () => {
    const chiefReady = makeSecretary({ id: "chief", name: "首席猫猫", isChief: true });
    const chiefDisabled = makeSecretary({ id: "chief", name: "停用首席", isChief: true, enabled: false });
    const defaultReady = makeSecretary({ id: "default", name: "默认小秘" });
    const deputyReady = makeSecretary({ id: "deputy", name: "副秘小鲸" });
    const thirdReady = makeSecretary({ id: "third", name: "三号秘" });

    // Ready remaining chief wins.
    assert.equal(resolveDeleteTakeoverSecretary([chiefReady, deputyReady], "deputy")?.id, "chief");

    // Disabled chief falls back to sole ready remaining secretary.
    assert.equal(resolveDeleteTakeoverSecretary([chiefDisabled, deputyReady, thirdReady], "third")?.id, "deputy");

    // Disabled chief with multiple ready remaining secretaries picks ready "default".
    assert.equal(
      resolveDeleteTakeoverSecretary([chiefDisabled, defaultReady, deputyReady, thirdReady], "third")?.id,
      "default",
    );

    // Disabled chief with multiple ready non-default secretaries picks first ready remaining secretary (not disabled chief).
    assert.equal(
      resolveDeleteTakeoverSecretary([chiefDisabled, deputyReady, thirdReady, makeSecretary({ id: "del", name: "待删" })], "del")?.id,
      "deputy",
    );

    // When all remaining secretaries are disabled, fall back to remaining chief.
    assert.equal(
      resolveDeleteTakeoverSecretary(
        [
          chiefDisabled,
          makeSecretary({ id: "deputy", name: "停用副秘", enabled: false }),
          makeSecretary({ id: "del", name: "待删" }),
        ],
        "del",
      )?.id,
      "chief",
    );

    // Deleting the last secretary returns null.
    assert.equal(resolveDeleteTakeoverSecretary([chiefReady], "chief"), null);

    // Explicit nextChiefId overrides default chief lookup.
    assert.equal(resolveDeleteTakeoverSecretary([chiefReady, deputyReady, thirdReady], "chief", "third")?.id, "third");
  });

  it("builds bilingual zh-CN/en dialog copy for 0, 1, many, truncated, takeover, last-secretary, and channelCount fallback cases", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      withLocale(locale, () => {
        // 0 affected channels
        const none = buildSecretaryDeleteDialogCopy({
          secretaryName: "Aster",
          affectedAccounts: [],
          takeoverSecretary: makeSecretary({ id: "chief", name: "Chief Cat", isChief: true }),
        });
        assert.ok(none.title.includes("Aster"));
        assertNoUnresolvedPlaceholders(none.title, `${locale}:none.title`);
        assertNoUnresolvedPlaceholders(none.text, `${locale}:none.text`);
        assert.equal(none.confirmLabel, locale === "en" ? "Delete Permanently" : "确认永久删除");

        // 1 affected account + remaining Chief Secretary
        const oneTakeover = buildSecretaryDeleteDialogCopy({
          secretaryName: "Deputy",
          affectedAccounts: [{ title: "Lark / 飞书 · 默认账号" }],
          takeoverSecretary: makeSecretary({ id: "chief", name: "总秘猫猫", isChief: true }),
        });
        assertNoUnresolvedPlaceholders(oneTakeover.text, `${locale}:oneTakeover`);
        assert.ok(oneTakeover.text.includes("Lark / 飞书 · 默认账号"));
        assert.ok(oneTakeover.text.includes("总秘猫猫"));
        assert.equal(oneTakeover.confirmLabel, locale === "en" ? "Unbind & Delete" : "解绑并永久删除");
        if (locale === "en") {
          assert.ok(
            oneTakeover.text.startsWith(
              "This permanently removes the secretary's configuration, memory, and chat history; workspace files are unaffected. ",
            ),
          );
          assert.ok(oneTakeover.text.includes("1 external channel account:"));
          assert.equal(oneTakeover.text.includes("1 external channel accounts"), false);
          assert.ok(oneTakeover.text.includes('default Chief Secretary "总秘猫猫"'));
          assert.ok(oneTakeover.text.includes("preserved"));
        } else {
          assert.ok(oneTakeover.text.startsWith("删除后将永久移除该秘书的配置、记忆与对话记录，不影响工作区文件；"));
          assert.ok(oneTakeover.text.includes("默认秘书长「总秘猫猫」接管"));
          assert.ok(oneTakeover.text.includes("凭据配置均会保留"));
        }

        // Non-chief default takeover uses default secretary wording
        const defaultFallback = buildSecretaryDeleteDialogCopy({
          secretaryName: "Deputy",
          affectedAccounts: [{ title: "Telegram · Ops" }],
          takeoverSecretary: makeSecretary({ id: "default", name: "默认助手", isChief: false }),
        });
        assertNoUnresolvedPlaceholders(defaultFallback.text, `${locale}:defaultFallback`);
        if (locale === "en") {
          assert.ok(defaultFallback.text.includes('default secretary "默认助手"'));
        } else {
          assert.ok(defaultFallback.text.includes("默认秘书「默认助手」接管"));
        }

        // Unnamed generic takeover fallback
        const genericTakeover = buildSecretaryDeleteDialogCopy({
          secretaryName: "Deputy",
          affectedAccounts: [{ title: "Telegram · Ops" }],
          takeoverSecretary: null,
          hasRemainingSecretaries: true,
        });
        assertNoUnresolvedPlaceholders(genericTakeover.text, `${locale}:genericTakeover`);
        if (locale === "en") {
          assert.ok(genericTakeover.text.includes("the default Chief Secretary"));
        } else {
          assert.ok(genericTakeover.text.includes("交由默认秘书长接管"));
        }

        // Exact 5 accounts boundary: no truncation
        const five = buildSecretaryDeleteDialogCopy({
          secretaryName: "Ops",
          affectedAccounts: [1, 2, 3, 4, 5].map((i) => ({ title: `Slack · Bot-${i}` })),
          takeoverSecretary: makeSecretary({ id: "chief", name: "Chief", isChief: true }),
        });
        assert.ok(five.text.includes("Slack · Bot-5"));
        assert.equal(five.text.includes("more"), false);
        assert.equal(five.text.includes("等共"), false);

        // 7 accounts: truncates after 5 with total count
        const seven = buildSecretaryDeleteDialogCopy({
          secretaryName: "Ops",
          affectedAccounts: [1, 2, 3, 4, 5, 6, 7].map((i) => ({ title: `Telegram · Acc-${i}` })),
          takeoverSecretary: makeSecretary({ id: "chief", name: "Chief", isChief: true }),
        });
        assertNoUnresolvedPlaceholders(seven.text, `${locale}:seven`);
        assert.ok(seven.text.includes("Telegram · Acc-5"));
        assert.equal(seven.text.includes("Telegram · Acc-6"), false);
        if (locale === "en") {
          assert.ok(seven.text.includes("7 external channel accounts:"));
          assert.ok(seven.text.includes("and 2 more (7 total)"));
        } else {
          assert.ok(seven.text.includes("7 个外部渠道账号"));
          assert.ok(seven.text.includes("等共 7 个账号"));
        }

        // Last secretary deleted: explicitly mentions unbound/unassigned state
        const lastSec = buildSecretaryDeleteDialogCopy({
          secretaryName: "Solo",
          affectedAccounts: [{ title: "WeChat · 主号" }, { title: "Lark · 备用号" }],
          takeoverSecretary: null,
        });
        assertNoUnresolvedPlaceholders(lastSec.text, `${locale}:lastSec`);
        assert.ok(lastSec.text.includes("WeChat · 主号"));
        assert.ok(lastSec.text.includes("Lark · 备用号"));
        if (locale === "en") {
          assert.ok(
            lastSec.text.startsWith(
              "This permanently removes the secretary's configuration, memory, and chat history; workspace files are unaffected. ",
            ),
          );
          assert.ok(lastSec.text.includes("left unassigned"));
          assert.ok(lastSec.text.includes("preserved"));
        } else {
          assert.ok(lastSec.text.startsWith("删除后将永久移除该秘书的配置、记忆与对话记录，不影响工作区文件；"));
          assert.ok(lastSec.text.includes("转为未绑定状态"));
          assert.ok(lastSec.text.includes("凭据配置均会保留"));
        }

        // channels.list not loaded yet: falls back cleanly to SecretarySummary.channelCount
        const fallbackTakeover = buildSecretaryDeleteDialogCopy({
          secretaryName: "Deputy",
          affectedAccounts: [],
          fallbackChannelCount: 3,
          takeoverSecretary: makeSecretary({ id: "chief", name: "Chief", isChief: true }),
        });
        assertNoUnresolvedPlaceholders(fallbackTakeover.text, `${locale}:fallbackTakeover`);
        assert.ok(fallbackTakeover.text.includes("3"));
        assert.ok(fallbackTakeover.text.includes("Chief"));

        const fallbackLastOne = buildSecretaryDeleteDialogCopy({
          secretaryName: "Solo",
          affectedAccounts: [],
          fallbackChannelCount: 1,
          takeoverSecretary: null,
        });
        assertNoUnresolvedPlaceholders(fallbackLastOne.text, `${locale}:fallbackLastOne`);
        if (locale === "en") {
          assert.ok(fallbackLastOne.text.includes("1 external channel account."));
          assert.ok(fallbackLastOne.text.includes("left unassigned"));
        } else {
          assert.ok(fallbackLastOne.text.includes("1 个外部渠道账号。"));
          assert.ok(fallbackLastOne.text.includes("转为未绑定状态"));
        }

        // Guard malformed fallback counts & empty secretaryName
        const guarded = buildSecretaryDeleteDialogCopy({
          secretaryName: "   ",
          affectedAccounts: [],
          fallbackChannelCount: Number.NaN,
          takeoverSecretary: null,
        });
        assert.ok(guarded.title.includes("secretary"));
        assert.equal(guarded.confirmLabel, locale === "en" ? "Delete Permanently" : "确认永久删除");
      });
    }
  });

  it("formats delete and market-uninstall status messages for takeover, unbound, chat-only, and refresh-failure states", () => {
    const names = new Map([["chief", "秘书猫猫"]]);

    for (const locale of ["zh-CN", "en"] as const) {
      withLocale(locale, () => {
        const plain = formatSecretaryDeletedStatus("小秘", []);
        assertNoUnresolvedPlaceholders(plain, `${locale}:plain`);
        assert.ok(plain.includes("小秘"));

        const takeoverReceipt = formatSecretaryDeletedStatus(
          "副秘",
          [
            { pluginId: "hikoo.channel-lark", accountId: "default", reassignedToSecretaryId: "chief" },
            { pluginId: "hikoo.channel-telegram", accountId: "ops", reassignedToSecretaryId: "chief" },
          ],
          undefined,
          { secretaryNames: names },
        );
        assertNoUnresolvedPlaceholders(takeoverReceipt, `${locale}:takeoverReceipt`);
        assert.ok(takeoverReceipt.includes("2"));
        assert.ok(takeoverReceipt.includes("秘书猫猫"));
        if (locale === "en") {
          assert.ok(takeoverReceipt.includes("2 external channel accounts"));
          assert.ok(takeoverReceipt.includes("handed them over"));
        } else {
          assert.ok(takeoverReceipt.includes("交由「秘书猫猫」接管"));
        }

        const lastUnbound = formatSecretaryDeletedStatus(
          "唯一秘书",
          [{ pluginId: "hikoo.channel-wechat", accountId: "default", reassignedToSecretaryId: null }],
          null,
        );
        assertNoUnresolvedPlaceholders(lastUnbound, `${locale}:lastUnbound`);
        if (locale === "en") {
          assert.ok(lastUnbound.includes("1 external channel account"));
          assert.ok(lastUnbound.includes("left it unassigned"));
        } else {
          assert.ok(lastUnbound.includes("转为未绑定状态"));
        }

        const chatOnlyOnOtherOwner = formatSecretaryDeletedStatus(
          "副秘",
          [{ pluginId: "hikoo.channel-lark", accountId: "shared", reassignedToSecretaryId: null }],
          "秘书猫猫",
        );
        assertNoUnresolvedPlaceholders(chatOnlyOnOtherOwner, `${locale}:chatOnlyOnOtherOwner`);
        if (locale === "en") {
          assert.ok(chatOnlyOnOtherOwner.includes("Cleared linked bindings on 1 external channel account"));
        } else {
          assert.ok(chatOnlyOnOtherOwner.includes("关联绑定"));
          assert.equal(chatOnlyOnOtherOwner.includes("转为未绑定状态"), false);
        }

        const marketUninstall = formatSecretaryDeletedStatus(
          "市集秘",
          [{ pluginId: "hikoo.channel-lark", accountId: "a1", reassignedToSecretaryId: "chief" }],
          "秘书猫猫",
          { action: "uninstall", refreshFailed: true, secretaryNames: names },
        );
        assertNoUnresolvedPlaceholders(marketUninstall, `${locale}:marketUninstall`);
        assert.ok(marketUninstall.includes("市集秘"));
        assert.ok(marketUninstall.includes("秘书猫猫"));
        if (locale === "en") {
          assert.ok(marketUninstall.includes("Uninstalled secretary"));
          assert.ok(marketUninstall.includes("List refresh failed"));
        } else {
          assert.ok(marketUninstall.includes("已卸载秘书"));
          assert.ok(marketUninstall.includes("列表刷新失败"));
        }
      });
    }
  });
});
