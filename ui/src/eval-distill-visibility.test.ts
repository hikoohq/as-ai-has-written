import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_UI_PREFERENCES,
  EVALUATION_FEATURE_MODE,
  isEvaluationFeatureEnabled,
  sanitizeUiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { isEvalDistillActionVisible, ScenarioDistillDrawer } from "./ScenarioDistillDrawer.js";
import { buildTemplateDetailActionItems } from "./TemplateEditorPane.js";

const uiSrcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../ui/src");

describe("Evaluation feature flag & chat/page entry visibility", () => {
  it("preserves showEvalDistillActions preference contract while gating visibility behind evaluation mode", () => {
    assert.equal(EVALUATION_FEATURE_MODE, "coming-soon");
    assert.equal(isEvaluationFeatureEnabled(), false);
    assert.equal(DEFAULT_UI_PREFERENCES.showEvalDistillActions, false);
    assert.equal(sanitizeUiPreferences({}).showEvalDistillActions, false);
    assert.equal(sanitizeUiPreferences({ showEvalDistillActions: true }).showEvalDistillActions, true);
    assert.equal(
      sanitizeUiPreferences({ showEvalDistillActions: "true" as unknown as boolean }).showEvalDistillActions,
      false,
    );

    // Coming-soon hides chat/quote-tray distill actions even when user preference is true.
    assert.equal(isEvalDistillActionVisible(true), false);
    assert.equal(isEvalDistillActionVisible(true, "coming-soon"), false);
    assert.equal(isEvalDistillActionVisible(false, "enabled"), false);
    assert.equal(isEvalDistillActionVisible(undefined, "enabled"), false);
    assert.equal(isEvalDistillActionVisible(true, "enabled"), true);

    for (const file of ["MessageActionsBar.tsx", "QuoteQueueTray.tsx"]) {
      const src = readFileSync(resolve(uiSrcDir, file), "utf8");
      assert.equal(
        src.includes("isEvalDistillActionVisible(preferences.showEvalDistillActions)"),
        true,
        `${file} must gate distill visibility through isEvalDistillActionVisible`,
      );
    }
  });

  it("short-circuits ScenarioDistillDrawer in coming-soon and restores it when enabled", () => {
    const baseProps = {
      open: true,
      items: [{ author: "秘书", excerpt: "需要评估的真实消息" }],
      onClose: () => {},
    };
    assert.equal(ScenarioDistillDrawer(baseProps), null);
    assert.equal(ScenarioDistillDrawer({ ...baseProps, evaluationMode: "coming-soon" }), null);

    const enabledEl = ScenarioDistillDrawer({ ...baseProps, evaluationMode: "enabled" });
    assert.ok(enabledEl && typeof enabledEl.type === "function");
  });

  it("hides evaluate actions across Groups, Secretary, and Templates when disabled and restores when enabled", () => {
    const sampleTemplate = {
      specVersion: "1" as const,
      id: "tpl-eval-check",
      name: "模板",
      leadMemberId: "lead",
      rules: "",
      members: [{ id: "lead", name: "负责人", role: "统筹", identity: "id-lead" }],
      updatedAt: "2026-12-13T00:00:00.000Z",
    };
    const hiddenItems = buildTemplateDetailActionItems({
      template: sampleTemplate,
      onOpenEvaluate: undefined,
      onOpenPublish: () => {},
    });
    assert.equal(hiddenItems.find((item) => item.id === "evaluate")?.hidden, true);
    assert.equal(hiddenItems.find((item) => item.id === "publish")?.hidden, false);

    const enabledItems = buildTemplateDetailActionItems({
      template: sampleTemplate,
      onOpenEvaluate: () => {},
      onOpenPublish: () => {},
    });
    assert.equal(enabledItems.find((item) => item.id === "evaluate")?.hidden, false);

    for (const file of ["GroupsConfigPage.tsx", "SecretaryPage.tsx", "TemplatesPage.tsx"]) {
      const src = readFileSync(resolve(uiSrcDir, file), "utf8");
      assert.equal(src.includes("isEvaluationFeatureEnabled()"), true, `${file} must gate evaluation entry`);
    }
  });
});
