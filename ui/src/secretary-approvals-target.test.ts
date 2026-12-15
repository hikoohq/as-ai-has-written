import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { formatCreateGroupWorkspaceTarget, formatPlannedRootTarget } from "./SecretaryApprovals.js";

describe("formatCreateGroupWorkspaceTarget", () => {
  it("formats explicit, planned default-dir, fallback, existing, and unspecified targets cleanly in zh-CN and en without undefined", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        formatPlannedRootTarget("/Users/alice/hikoo-workspaces/gov-ws"),
        "默认目录自动创建：/Users/alice/hikoo-workspaces/gov-ws",
      );
      assert.equal(
        formatCreateGroupWorkspaceTarget({ workspaceId: "ws-existing" }),
        "已有工作区 ws-existing",
      );
      assert.equal(
        formatCreateGroupWorkspaceTarget({
          workspace: { id: "demo", name: "演示项目", rootPath: "/Users/alice/work/demo" },
        }),
        "新建「演示项目」（demo · /Users/alice/work/demo）",
      );
      assert.equal(
        formatCreateGroupWorkspaceTarget({
          workspace: { id: "demo", name: "演示项目" },
          plannedRootPath: "/Users/alice/hikoo-workspaces/demo",
        }),
        "新建「演示项目」（demo · 默认目录自动创建：/Users/alice/hikoo-workspaces/demo）",
      );
      const zhFallback = formatCreateGroupWorkspaceTarget({
        workspace: { name: "纯中文组" },
      });
      assert.equal(zhFallback, "新建「纯中文组」（默认工作区目录自动创建）");
      assert.equal(zhFallback.includes("undefined"), false);
      assert.equal(formatCreateGroupWorkspaceTarget({}), "未指定");

      i18n.set("en");
      assert.equal(
        formatPlannedRootTarget("/Users/alice/hikoo-workspaces/gov-ws"),
        "auto in default folder: /Users/alice/hikoo-workspaces/gov-ws",
      );
      assert.equal(
        formatCreateGroupWorkspaceTarget({ workspaceId: "ws-existing" }),
        "Existing workspace ws-existing",
      );
      const enPlanned = formatCreateGroupWorkspaceTarget({
        workspace: { id: "demo", name: "Demo Project" },
        plannedRootPath: "/Users/alice/hikoo-workspaces/demo",
      });
      assert.equal(
        enPlanned,
        'Create "Demo Project" (demo · auto in default folder: /Users/alice/hikoo-workspaces/demo)',
      );
      assert.doesNotMatch(enPlanned, /[\u4e00-\u9fff]/);
      const enFallback = formatCreateGroupWorkspaceTarget({
        workspace: { name: "Demo Project" },
      });
      assert.equal(enFallback, 'Create "Demo Project" (auto in default workspaces folder)');
      assert.equal(enFallback.includes("undefined"), false);
      assert.equal(formatCreateGroupWorkspaceTarget({}), "Unspecified");
    } finally {
      i18n.set(prev);
    }
  });
});
