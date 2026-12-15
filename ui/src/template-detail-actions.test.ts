import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { buildTemplateDetailActionItems } from "./TemplateEditorPane.js";
import type { GroupTemplateItem } from "./types.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const SAMPLE_TEMPLATE: GroupTemplateItem = {
  specVersion: "1",
  id: "tpl-demo",
  name: "多线研发标准团队",
  leadMemberId: "lead",
  rules: "",
  members: [{ id: "lead", name: "负责人", role: "统筹", identity: "id-lead" }],
  updatedAt: "2026-12-11T00:00:00.000Z",
};

describe("TemplateEditorPane detail ActionMenu clone & delete actions", () => {
  it("exposes clone and destructive separated delete actions with bilingual labels and callbacks", () => {
    const prev = i18n.get();
    try {
      const cloned: string[] = [];
      const deleted: string[] = [];

      i18n.set("zh-CN");
      const zhItems = buildTemplateDetailActionItems({
        template: SAMPLE_TEMPLATE,
        onOpenEvaluate: () => {},
        onOpenPublish: () => {},
        onClone: (tpl) => cloned.push(tpl.id),
        onRequestDelete: (tpl) => deleted.push(tpl.id),
      });
      const cloneItem = zhItems.find((item) => item.id === "clone");
      const deleteItem = zhItems.find((item) => item.id === "delete");
      assert.ok(cloneItem && deleteItem);
      assert.equal(cloneItem.label, "克隆模板");
      assert.equal(cloneItem.hidden, false);
      assert.equal(deleteItem.label, "删除模板");
      assert.equal(deleteItem.danger, true);
      assert.equal(deleteItem.separatorBefore, true);
      assert.equal(deleteItem.hidden, false);

      cloneItem.onSelect();
      deleteItem.onSelect();
      assert.deepEqual(cloned, ["tpl-demo"]);
      assert.deepEqual(deleted, ["tpl-demo"]);

      assert.equal(
        t("written.templates.deleteConfirmTitle", "删除模板「{name}」？", { name: "Demo" }),
        "删除模板「Demo」？",
      );

      i18n.set("en");
      const enItems = buildTemplateDetailActionItems({
        template: SAMPLE_TEMPLATE,
        onClone: () => {},
        onRequestDelete: () => {},
      });
      assert.equal(enItems.find((item) => item.id === "clone")?.label, "Clone template");
      assert.equal(enItems.find((item) => item.id === "delete")?.label, "Delete template");
      assert.equal(enItems.find((item) => item.id === "evaluate")?.hidden, true);
      assert.equal(
        t("written.templates.deleteConfirmTitle", "删除模板「{name}」？", { name: "Demo" }),
        'Delete template "Demo"?',
      );
      assert.equal(t("written.templates.deleteConfirmBtn", "确认删除"), "Delete");
    } finally {
      i18n.set(prev);
    }
  });

  it("removes legacy PaperCardAction and .paper-card-confirm styles from as-ai-has-written UI", () => {
    const uiFiles = [
      "ui/src/TemplatesPage.tsx",
      "ui/src/SecretaryPage.tsx",
      "ui/src/GroupsConfigPage.tsx",
      "ui/src/ExternalChannelsTab.tsx",
      "ui/src/styles.css",
    ];
    for (const rel of uiFiles) {
      const content = readFileSync(resolve(repoRoot, rel), "utf8");
      assert.doesNotMatch(content, /\bPaperCardAction\b/, `${rel} must not reference PaperCardAction`);
      assert.doesNotMatch(content, /paper-card-confirm/, `${rel} must not keep legacy .paper-card-confirm styles`);
    }
  });
});
