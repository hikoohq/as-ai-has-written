import * as assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  formatChannelError,
  resolveChannelErrorFieldLabel,
  resolveChannelFieldPlaceholder,
  resolveChannelTestSendDisabledReason,
  validateChannelAppId,
  validateChannelChatId,
  validateChannelCustomBaseUrl,
  validateChannelSenderId,
} from "./channel-field-validation.js";
import { validateChannelSaveDraft } from "./ChannelDetailPane.js";
import {
  parseGroupMembersSlice,
  pickDefaultEnabledSecretaryId,
} from "./group-editor-draft.js";
import {
  makeMemberDraft,
  RESERVED_MEMBER_IDS_ALL,
  RESERVED_MEMBER_IDS_LEGACY,
  validateMemberCwdInput,
} from "./group-member-validation.js";
import {
  resolveInlineWorkspaceForSubmit,
  validateInlineWorkspaceBeforeSubmit,
} from "./inline-workspace-submit.js";
import {
  formatMemberSourceBadge,
  resolveMemberContextSubtitle,
} from "./member-context-format.js";
import {
  applySavedSecretaryDraftToState,
  applySecretaryGroupRoleChange,
  buildServerSecretaryDraft,
  isBasicDraftDirty,
  validateSecretaryAttachCwd,
  validateSecretaryAttachSessionId,
} from "./secretary-draft-sync.js";
import {
  runWorkbenchFileGuard,
  shouldGuardChatFileOnSectionNav,
} from "./useWorkbenchUnsavedFileGuard.js";
import { mergeSavedTemplateItem } from "./template-draft-helpers.js";
import { formatFileError, isWorkspaceFileNotFoundError } from "./workspace-file-errors.js";
import { formatWrittenError } from "./written-errors.js";
import type { ChannelAccountItem, ChannelConfigField, IdentityOption, SecretaryStateResponse } from "./types.js";

describe("v0.1.4 Slice 2 Wave 1 UI modules (as-ai-has-written)", () => {
  it("#111: inline-workspace-submit prioritizes open inline create even when an older workspace is selected", async () => {
    const preflightInvalid = validateInlineWorkspaceBeforeSubmit(
      {
        isCreateOpen: () => true,
        validatePendingCreate: () => "请填写工作区名称。",
      },
      "ws-old",
    );
    assert.deepEqual(preflightInvalid, {
      ok: false,
      reason: "pending-invalid",
      message: "请填写工作区名称。",
    });

    const preflightOpenOk = validateInlineWorkspaceBeforeSubmit(
      {
        isCreateOpen: () => true,
        validatePendingCreate: () => null,
      },
      "ws-old",
    );
    assert.deepEqual(preflightOpenOk, { ok: true, pendingCreate: true });

    let committed = false;
    const commitNew = await resolveInlineWorkspaceForSubmit(
      {
        isCreateOpen: () => true,
        commitPendingCreate: async () => {
          committed = true;
          return "ws-new";
        },
      },
      "ws-old",
    );
    assert.equal(committed, true);
    assert.deepEqual(commitNew, { ok: true, workspaceId: "ws-new", createdInline: true });

    const commitFailed = await resolveInlineWorkspaceForSubmit(
      {
        isCreateOpen: () => true,
        commitPendingCreate: async () => null,
      },
      "ws-old",
    );
    assert.deepEqual(commitFailed, { ok: false, reason: "create-failed" });

    const closedExisting = await resolveInlineWorkspaceForSubmit(
      {
        isCreateOpen: () => false,
        commitPendingCreate: async () => "should-not-run",
      },
      "ws-old",
    );
    assert.deepEqual(closedExisting, { ok: true, workspaceId: "ws-old", createdInline: false });
  });

  it("#112: runWorkbenchFileGuard intercepts navigation when active guard blocks and proceeds when clear", () => {
    let proceeded = 0;
    let deferred: (() => void) | null = null;
    const guardRef = {
      current: (proceed: () => void) => {
        deferred = proceed;
      },
    };
    runWorkbenchFileGuard(guardRef, () => {
      proceeded += 1;
    });
    assert.equal(proceeded, 0);
    assert.ok(deferred);
    (deferred as () => void)();
    assert.equal(proceeded, 1);

    runWorkbenchFileGuard({ current: null }, () => {
      proceeded += 1;
    });
    assert.equal(proceeded, 2);

    assert.equal(shouldGuardChatFileOnSectionNav("chat", "ws-1", { section: "groups" }), true);
    assert.equal(shouldGuardChatFileOnSectionNav("chat", "ws-1", { section: "chat", workspaceId: "ws-1" }), false);
    assert.equal(shouldGuardChatFileOnSectionNav("chat", "ws-1", { section: "chat", workspaceId: "ws-2" }), true);
    assert.equal(shouldGuardChatFileOnSectionNav("groups", "ws-1", { section: "templates" }), false);

    const savedTpl = mergeSavedTemplateItem(
      undefined,
      {
        description: "desc",
        group: { specVersion: "1", name: "Draft Name", leadMemberId: "lead", rules: "", members: [] },
      },
      { id: "tpl-1", template: { name: "Server Name", updatedAt: "2026-12-21T00:00:00Z" } },
    );
    assert.equal(savedTpl.id, "tpl-1");
    assert.equal(savedTpl.name, "Server Name");
  });

  it("#113: workspace-file-errors flags WORKSPACE_FILE_NOT_FOUND with refresh guidance only on save errors", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const err = {
        code: "NOT_FOUND",
        message: "File missing",
        details: { code: "WORKSPACE_FILE_NOT_FOUND", path: "README.md" },
      };
      assert.equal(isWorkspaceFileNotFoundError(err), true);
      assert.match(formatFileError(err, "save"), /移动或删除/);
      assert.doesNotMatch(formatFileError(err, "general"), /复制保留/);

      const generic = {
        code: "INTERNAL",
        message: "disk full",
      };
      assert.equal(isWorkspaceFileNotFoundError(generic), false);
    } finally {
      i18n.set(prev);
    }
  });

  it("#116: reserves member ID 'all' and validates workspace-relative cwd in both modal and group slice parser", () => {
    assert.equal((RESERVED_MEMBER_IDS_ALL as readonly string[]).includes("all"), true);
    assert.equal((RESERVED_MEMBER_IDS_LEGACY as readonly string[]).includes("all"), true);

    assert.equal(validateMemberCwdInput(""), null);
    assert.equal(validateMemberCwdInput("."), null);
    assert.equal(validateMemberCwdInput("apps/web"), null);
    assert.ok(validateMemberCwdInput("../outside"));
    assert.ok(validateMemberCwdInput("/etc"));
    assert.ok(validateMemberCwdInput(".hikoo/tmp"));

    const ident = {
      ref: { harness: "claude-code-cli" },
      name: "Claude Code",
      issues: [],
    } as unknown as IdentityOption;
    const identityByValue = new Map([["harness:claude-code-cli", ident]]);
    const knownIdentityRefs = new Set(["harness:claude-code-cli"]);

    const allRejected = parseGroupMembersSlice({
      draftList: [makeMemberDraft({ id: "all", name: "Broadcast", harness: "claude-code-cli" }, "", [ident])],
      isCreate: true,
      identities: [ident],
      identityByValue,
      knownIdentityRefs,
      knownNamedIdentityIds: new Set(),
      latestServerGroup: null,
    });
    assert.equal(Array.isArray(allRejected), false);

    const cwdRejected = parseGroupMembersSlice({
      draftList: [makeMemberDraft({ id: "dev", name: "Dev", harness: "claude-code-cli", cwd: "../../etc" }, "", [ident])],
      isCreate: true,
      identities: [ident],
      identityByValue,
      knownIdentityRefs,
      knownNamedIdentityIds: new Set(),
      latestServerGroup: null,
    });
    assert.equal(Array.isArray(cwdRejected), false);
    if (!Array.isArray(cwdRejected)) {
      assert.equal(cwdRejected.focusId, "member-modal-cwd");
    }
  });

  it("#117: validates Lark customBaseUrl/senderId/chatId, maps field labels, and disables test-send when off or unconfigured", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(validateChannelCustomBaseUrl(""), null);
      assert.equal(validateChannelCustomBaseUrl("https://open.feishu.cn"), null);
      assert.equal(validateChannelCustomBaseUrl("http://127.0.0.1:8080"), null);
      assert.ok(validateChannelCustomBaseUrl("http://open.feishu.cn"));
      assert.ok(validateChannelCustomBaseUrl("https://user:pass@open.feishu.cn"));
      assert.ok(validateChannelCustomBaseUrl("not-a-url"));

      assert.equal(validateChannelAppId("hikoo.channel-lark", "cli_a1b2c3d4"), null);
      assert.ok(validateChannelAppId("hikoo.channel-lark", "bad"));
      assert.equal(validateChannelSenderId("hikoo.channel-lark", "ou_12345678"), null);
      assert.ok(validateChannelSenderId("hikoo.channel-lark", "user_12345678"));
      assert.equal(validateChannelChatId("hikoo.channel-lark", "oc_12345678"), null);
      assert.ok(validateChannelChatId("hikoo.channel-lark", "chat_12345678"));

      assert.equal(
        resolveChannelFieldPlaceholder("hikoo.channel-lark", { key: "customBaseUrl" }),
        "https://open.feishu.cn",
      );

      const secretFields: ChannelConfigField[] = [
        { key: "appSecret", label: "App Secret", kind: "secret", required: true, configured: false },
      ];
      const regularFields: ChannelConfigField[] = [
        { key: "customBaseUrl", label: "自定义接口地址", kind: "text", required: false, value: "" },
      ];
      const badUrlIssue = validateChannelSaveDraft({
        pluginId: "hikoo.channel-lark",
        enabled: false,
        secretFields,
        regularFields,
        fields: { customBaseUrl: "ftp://bad.example" },
        normalizedSecrets: {},
      });
      assert.equal(badUrlIssue?.kind, "format");
      assert.equal(badUrlIssue?.fieldKey, "customBaseUrl");

      const disabledAccount: Pick<ChannelAccountItem, "enabled" | "fields"> = {
        enabled: false,
        fields: [{ key: "appSecret", label: "App Secret", kind: "secret", required: true, configured: true }],
      };
      assert.match(resolveChannelTestSendDisabledReason(disabledAccount) ?? "", /启用/);

      const missingCredAccount: Pick<ChannelAccountItem, "enabled" | "fields"> = {
        enabled: true,
        fields: [{ key: "appSecret", label: "App Secret", kind: "secret", required: true, configured: false }],
      };
      assert.match(resolveChannelTestSendDisabledReason(missingCredAccount) ?? "", /凭据/);

      const readyAccount: Pick<ChannelAccountItem, "enabled" | "fields"> = {
        enabled: true,
        fields: [{ key: "appSecret", label: "App Secret", kind: "secret", required: true, configured: true }],
      };
      assert.equal(resolveChannelTestSendDisabledReason(readyAccount), null);

      assert.equal(resolveChannelErrorFieldLabel("fields.customBaseUrl"), "自定义接口地址");
      assert.equal(resolveChannelErrorFieldLabel("binding.externalChatId"), "外部会话 ID");
      assert.match(
        formatChannelError({
          code: "FAILED_PRECONDITION",
          message: "Account disabled",
          details: { code: "LARK_ACCOUNT_DISABLED" },
        }),
        /未启用/,
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("#120/#128: formats title length and CLI login-required messages cleanly in Chinese", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        formatWrittenError({ code: "INVALID_ARGUMENT", message: "title: String must contain at most 120 character(s)" }),
        /标题不超过 120 字/,
      );
      assert.match(
        formatWrittenError({ code: "FAILED_PRECONDITION", message: "Log in with the CLI before sharing credentials." }),
        /完成登录/,
      );
      assert.deepEqual(
        resolveMemberContextSubtitle({
          identityName: "Codex",
          targetId: "codex-cli",
        }),
        { primaryLabel: "Codex", engineLabel: null },
      );
      assert.deepEqual(
        resolveMemberContextSubtitle({
          identityName: "大龙女",
          targetId: "codex-cli",
        }),
        { primaryLabel: "大龙女", engineLabel: "Codex" },
      );
      assert.equal(
        formatMemberSourceBadge({ isViewingPredecessor: false, origin: "in-app", activeViewMode: "live" }),
        "应用内会话 · 实时流",
      );
      assert.equal(
        formatMemberSourceBadge({ isViewingPredecessor: false, origin: "in-app", activeViewMode: "history" }),
        "应用内会话 · 历史转述",
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("#129: secretary group-role toggle does not dirty basic slice, attach inputs validate, and chief secretary pre-selects on create", () => {
    const state = {
      config: {
        id: "chief",
        name: "首席秘书",
        enabled: true,
        identity: "neko",
        permissions: {},
      },
      userTags: [],
      soul: "calm",
      memory: "notes",
      managedGroupIds: ["ws-a"],
      coManagedGroupIds: [],
    } as unknown as SecretaryStateResponse;

    const baseline = buildServerSecretaryDraft(state, []);
    const afterToggle = applySecretaryGroupRoleChange(baseline, "ws-b", "primary");
    assert.equal(isBasicDraftDirty(afterToggle, baseline), false);
    assert.deepEqual(afterToggle.primaryGroupIds, ["ws-a", "ws-b"]);

    const updatedState = applySavedSecretaryDraftToState(state, afterToggle);
    assert.ok(updatedState);
    const nextServerDraft = buildServerSecretaryDraft(updatedState, []);
    assert.deepEqual(nextServerDraft.primaryGroupIds, ["ws-a", "ws-b"]);
    assert.equal(isBasicDraftDirty(afterToggle, nextServerDraft), false);

    assert.equal(validateSecretaryAttachSessionId("sess-1234"), null);
    assert.ok(validateSecretaryAttachSessionId(""));
    assert.ok(validateSecretaryAttachSessionId("../escape"));
    assert.equal(validateSecretaryAttachCwd(""), null);
    assert.equal(validateSecretaryAttachCwd(resolve("work")), null);
    assert.ok(validateSecretaryAttachCwd("relative/dir"));

    assert.equal(
      pickDefaultEnabledSecretaryId([
        { id: "sec-1", isChief: false, enabled: true },
        { id: "chief", isChief: true, enabled: true },
      ]),
      "chief",
    );
    assert.equal(
      pickDefaultEnabledSecretaryId([
        { id: "chief", isChief: true, enabled: false },
        { id: "sec-1", isChief: false, enabled: true },
      ]),
      "",
    );
  });
});
