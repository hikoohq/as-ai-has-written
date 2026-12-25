import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { inspectTemplatePendingSetup } from "./pending-setup.js";
import { formatTemplateCardOverview, summarizeTemplateCardModels } from "./template-draft-helpers.js";
import type { GroupMember, IdentityOption } from "./types.js";

describe("local group template card model summary & plain fallback (#100)", () => {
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

  it("avoids concatenating internal nicknames when summary is empty and renders model + seat status in ZH/EN", () => {
    const pendingSetup = inspectTemplatePendingSetup(members, identities);
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zh = formatTemplateCardOverview({
        description: "",
        members,
        identities,
        pendingSetup,
        en: false,
      });
      assert.equal(zh.summary, "包含 4 个协作岗位，可直接实例化为独立项目组。");
      assert.equal(zh.summary.includes("大肥鱼"), false);
      assert.equal(zh.summary.includes("大龙女"), false);
      assert.equal(zh.compositionText, "模型：claude-opus-4-6 / gemini-2.5-pro / gpt-5.2 / +1 · 待配 1 席");

      i18n.set("en");
      const en = formatTemplateCardOverview({
        description: "Plain task description.",
        members: members.slice(0, 2),
        identities,
        pendingSetup: inspectTemplatePendingSetup(members.slice(0, 2), identities),
        en: true,
      });
      assert.equal(en.summary, "Plain task description.");
      assert.equal(en.compositionText, "Models: claude-opus-4-6 / gemini-2.5-pro");
    } finally {
      i18n.set(prevLocale);
    }
  });
});
