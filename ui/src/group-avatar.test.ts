import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { extractPortableSeed } from "./GroupSourceBar.js";
import { t } from "./i18n.js";

describe("group avatar portable seed & bilingual copy", () => {
  it("preserves trimmed group avatar in portable seeds and omits blank values", () => {
    const base = {
      name: "核心研发组",
      leadMemberId: "lead",
      rules: "rules",
      members: [{ id: "lead", name: "负责人", role: "统筹", identity: "id-lead" }],
    };
    const withAvatar = extractPortableSeed({ ...base, avatar: "  avatar://team-01.png  " });
    assert.equal(withAvatar.avatar, "avatar://team-01.png");

    const copied = extractPortableSeed({ ...base, avatar: "https://example.invalid/team.webp" }, true);
    assert.equal(copied.name, "核心研发组（副本）");
    assert.equal(copied.avatar, "https://example.invalid/team.webp");

    const blank = extractPortableSeed({ ...base, avatar: "   " });
    assert.equal("avatar" in blank, false);
  });

  it("provides bilingual zh-CN and en labels for group and template avatar pickers", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(t("written.groups.field.avatar", ""), "项目组头像（选填）");
      assert.equal(t("written.templates.field.avatar", ""), "模板头像（选填）");

      i18n.set("en");
      assert.equal(t("written.groups.field.avatar", ""), "Group Avatar (Optional)");
      assert.equal(t("written.templates.field.avatar", ""), "Template Avatar (Optional)");
    } finally {
      i18n.set(prev);
    }
  });
});
