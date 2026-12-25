import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { inspectTemplatePendingSetup } from "./pending-setup.js";
import { formatTemplateCardOverview, summarizeTemplateCardModels } from "./template-draft-helpers.js";
import type { GroupMember, IdentityOption } from "./types.js";

describe("local group template card model summary & plain fallback (#100 / BULL-8 / BULL-9 / BEAR-3 / BEAR-7)", () => {
  const identities: IdentityOption[] = [
    { name: "大肥鱼", harnessId: "claude", targetId: "claude-code-cli", model: "claude-opus-4-6", ref: { identity: "whale" }, issues: [] },
    { name: "猫猫", harnessId: "ag", targetId: "antigravity-cli", model: "gemini-2.5-pro", ref: { identity: "neko" }, issues: [] },
    { name: "大龙女", harnessId: "codex", targetId: "codex-cli", model: "gpt-5.2", ref: { identity: "dragon" }, issues: [] },
  ];

  const members: GroupMember[] = [
    { id: "lead", name: "项目调度", role: "调度统筹", identity: "whale" },
    { id: "frontend", name: "前端开发", role: "前端实现", identity: "neko" },
    { id: "backend", name: "后端开发", role: "后端实现", identity: "dragon" },
    { id: "reviewer", name: "独立审查", role: "代码审查", identity: "missing-id", identityHint: { model: "claude-sonnet-4-6" } },
  ];

  it("extracts deduplicated models from local bindings and identityHint with +N overflow", () => {
    const models = summarizeTemplateCardModels(members, identities, 3);
    assert.deepEqual(models, ["claude-opus-4-6", "gemini-2.5-pro", "gpt-5.2", "+1"]);
  });

  it("indexes native harness seats separately from named identities sharing harnessId in both input orders (BULL-8)", () => {
    const namedOnCodex: IdentityOption = {
      name: "自定义龙女",
      harnessId: "codex",
      targetId: "codex-cli",
      model: "custom-model",
      ref: { identity: "custom-dragon" },
      issues: [],
    };
    const nativeCodex: IdentityOption = {
      name: "Codex 原生",
      default: true,
      harnessId: "codex",
      targetId: "codex-cli",
      model: "native-default",
      ref: { harness: "codex" },
      issues: [],
    };
    const nativeOnlySeat: GroupMember[] = [
      { id: "dev", name: "开发", role: "开发", harness: "codex" },
    ];
    // Named first, native second (matches runtime identities.list ordering)
    assert.deepEqual(summarizeTemplateCardModels(nativeOnlySeat, [namedOnCodex, nativeCodex]), ["native-default"]);
    // Reversed order
    assert.deepEqual(summarizeTemplateCardModels(nativeOnlySeat, [nativeCodex, namedOnCodex]), ["native-default"]);
    // Named seat still gets its own custom model
    assert.deepEqual(
      summarizeTemplateCardModels([{ id: "dev", name: "开发", role: "开发", identity: "custom-dragon" }], [namedOnCodex, nativeCodex]),
      ["custom-model"],
    );
    // Search-index parity: native-only seat matches native-default, never custom-model
    const nativeSearchHaystack = summarizeTemplateCardModels(nativeOnlySeat, [namedOnCodex, nativeCodex], 6).join(" ").toLowerCase();
    assert.equal(nativeSearchHaystack.includes("native-default"), true);
    assert.equal(nativeSearchHaystack.includes("custom-model"), false);
  });

  it("avoids nicknames, keeps seat status single-sourced in status badge (BULL-9/BEAR-3), and splits +N overflow (BEAR-7)", () => {
    // Mixed pending state: seat 1 missing with usable fallback, seat 2 missing with no fallback (pendingCount=2, blockedCount=1, fallbackReadyCount=1)
    const mixedMembers: GroupMember[] = [
      { id: "lead", name: "调度", role: "调度", identity: "missing-a", fallbackIdentities: ["whale"], identityHint: { model: "claude-opus-4-6" } },
      { id: "dev", name: "开发", role: "开发", identity: "missing-b", identityHint: { model: "gemini-2.5-pro" } },
      { id: "qa", name: "测试", role: "测试", identity: "dragon" },
      { id: "ux", name: "走查", role: "走查", identity: "missing-c", identityHint: { model: "claude-sonnet-4-6" } },
    ];
    const mixedPending = inspectTemplatePendingSetup(mixedMembers, identities);
    assert.equal(mixedPending.pendingCount, 3);
    assert.equal(mixedPending.blockedCount, 2);
    assert.equal(mixedPending.fallbackReadyCount, 1);

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zh = formatTemplateCardOverview({
        description: "",
        members: mixedMembers,
        identities,
        pendingSetup: mixedPending,
        en: false,
      });
      assert.equal(zh.summary, "包含 4 个协作岗位，可直接实例化为独立项目组。");
      assert.equal(zh.summary.includes("大肥鱼"), false);
      assert.equal(zh.summary.includes("大龙女"), false);
      assert.equal(zh.modelText, "模型：claude-opus-4-6 / gemini-2.5-pro / gpt-5.2");
      assert.equal(zh.overflowCount, "+1");
      assert.equal(zh.compositionText, "模型：claude-opus-4-6 / gemini-2.5-pro / gpt-5.2 +1");
      assert.equal(zh.compositionText?.includes("待配"), false, "seat status must stay solely in card status badge");
      assert.equal(zh.compositionText?.includes("替补就绪"), false);

      i18n.set("en");
      const en = formatTemplateCardOverview({
        description: "Plain task description.",
        members: members.slice(0, 2),
        identities,
        pendingSetup: inspectTemplatePendingSetup(members.slice(0, 2), identities),
        en: true,
      });
      assert.equal(en.summary, "Plain task description.");
      assert.equal(en.modelText, "Models: claude-opus-4-6 / gemini-2.5-pro");
      assert.equal(en.overflowCount, undefined);
      assert.equal(en.compositionText, "Models: claude-opus-4-6 / gemini-2.5-pro");
    } finally {
      i18n.set(prevLocale);
    }
  });
});
