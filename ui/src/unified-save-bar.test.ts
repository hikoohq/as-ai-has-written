import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  mergeChannelServerRefresh,
  normalizeSecretDrafts,
  validateChannelSaveDraft,
  type ChannelPageDraft,
} from "./ChannelDetailPane.js";
import {
  buildOrgChartSavePayload,
  isOrgChartConflictError,
} from "./OrgChartEditorSection.js";
import {
  buildSecretarySandboxPatch,
  countSecretaryVisiblePermissionDomains,
  mergeSecretaryServerRefresh,
  reconcileSavedSecretarySandbox,
  type SecretaryPageDraft,
} from "./SecretaryDetailEditor.js";
import { pickPreservedTemplateGroupFlags } from "./TemplateEditorPane.js";
import type { OrgChartDocument } from "./org-chart-types.js";
import { extractPortableSeed } from "./GroupSourceBar.js";
import { makeMemberDraft } from "./GroupMemberFields.js";
import {
  DEFAULT_SECRETARY_PERMISSIONS,
  resolveEffectivePermissionMode,
  type ChannelConfigField,
  type Group,
  type IdentityOption,
} from "./types.js";
import { reconcileMemberModalEdit, type ReconcileMemberDraftLike } from "./member-fallback.js";

function makeSecretaryDraft(overrides: Partial<SecretaryPageDraft> = {}): SecretaryPageDraft {
  return {
    name: "Chief",
    avatar: "",
    bio: "Original bio",
    identity: "identity:id-1",
    enabled: true,
    dispatchOnly: true,
    autoEscalateIdle: true,
    autoStart: false,
    patrolIntervalMinutes: 10,
    rotationEnabled: true,
    rotationMbInput: "20",
    fallbackIdentities: [],
    fallbackMaxWaitHours: "10",
    fallbackMode: "prompt",
    permissions: { ...DEFAULT_SECRETARY_PERMISSIONS },
    approvalMode: "manual",
    sandboxFileScope: "workspace",
    sandboxExtraWritePaths: [],
    sandboxLocalPortMode: "all-local",
    userTags: ["core"],
    soul: "old soul",
    memory: "old memory",
    primaryGroupIds: ["ws-alpha"],
    coGroupIds: [],
    ...overrides,
  };
}

describe("Track 2 unified save bar behavioral logic", () => {
  it("merges concurrent secretary memory and group-binding updates without clobbering untouched slices (B1)", () => {
    const prevBase = makeSecretaryDraft();
    const userDraft = makeSecretaryDraft({ name: "Chief Renamed" });
    const nextBase = makeSecretaryDraft({
      memory: "old memory\n- async appended entry",
      primaryGroupIds: ["ws-alpha", "ws-beta"],
    });

    const merged = mergeSecretaryServerRefresh(userDraft, prevBase, nextBase);
    assert.equal(merged.name, "Chief Renamed");
    assert.equal(merged.memory, "old memory\n- async appended entry");
    assert.deepEqual(merged.primaryGroupIds, ["ws-alpha", "ws-beta"]);

    // Explicitly edited memory is preserved even if server also changed memory
    const userEditedMemory = makeSecretaryDraft({ memory: "user custom memory" });
    const conflictMerged = mergeSecretaryServerRefresh(userEditedMemory, prevBase, nextBase);
    assert.equal(conflictMerged.memory, "user custom memory");
    assert.deepEqual(conflictMerged.primaryGroupIds, ["ws-alpha", "ws-beta"]);

    // 3-way merge preserves untouched server permissionMode updates and user permissionMode edits
    const nextWithPerm = makeSecretaryDraft({ permissionMode: "read-only" });
    assert.equal(mergeSecretaryServerRefresh(userDraft, prevBase, nextWithPerm).permissionMode, "read-only");
    const userSetInherit = makeSecretaryDraft({ permissionMode: "inherit" });
    assert.equal(mergeSecretaryServerRefresh(userSetInherit, prevBase, nextWithPerm).permissionMode, "inherit");

    // 3-way merge preserves untouched server sandbox updates and user sandbox edits
    const nextWithSandbox = makeSecretaryDraft({ sandboxFileScope: "full-machine", sandboxLocalPortMode: "restricted" });
    const mergedSandbox = mergeSecretaryServerRefresh(userDraft, prevBase, nextWithSandbox);
    assert.equal(mergedSandbox.sandboxFileScope, "full-machine");
    assert.equal(mergedSandbox.sandboxLocalPortMode, "restricted");
    const userEditedSandbox = makeSecretaryDraft({ sandboxFileScope: "workspace-plus", sandboxExtraWritePaths: ["/tmp/out"] });
    const conflictSandbox = mergeSecretaryServerRefresh(userEditedSandbox, prevBase, nextWithSandbox);
    assert.equal(conflictSandbox.sandboxFileScope, "workspace-plus");
    assert.deepEqual(conflictSandbox.sandboxExtraWritePaths, ["/tmp/out"]);
    assert.equal(conflictSandbox.sandboxLocalPortMode, "restricted");
  });

  it("submits sandbox file-scope and local-port slices independently and reconciles persisted sandbox (W1-B01)", () => {
    const base = makeSecretaryDraft({
      sandboxFileScope: "workspace",
      sandboxExtraWritePaths: [],
      sandboxLocalPortMode: "all-local",
    });

    // Unchanged sandbox produces no patch.
    assert.equal(buildSecretarySandboxPatch(base, base), undefined);

    // Order 1: stale draft edits ONLY fileScope/extraWritePaths -> omits localPortMode so concurrent `restricted` survives.
    const editedDirs = makeSecretaryDraft({
      sandboxFileScope: "workspace-plus",
      sandboxExtraWritePaths: ["/tmp/docs"],
      sandboxLocalPortMode: "all-local",
    });
    const dirPatch = buildSecretarySandboxPatch(editedDirs, base);
    assert.deepEqual(dirPatch, {
      fileScope: "workspace-plus",
      extraWritePaths: ["/tmp/docs"],
    });
    assert.equal("enabled" in dirPatch, false);
    assert.equal("localPortMode" in dirPatch, false);

    const serverAfterDirMerge = {
      sandbox: { localPortMode: "restricted" as const, ...dirPatch },
    };
    const reconciledAfterDir = reconcileSavedSecretarySandbox(editedDirs, serverAfterDirMerge, false);
    assert.equal(reconciledAfterDir.sandboxFileScope, "workspace-plus");
    assert.deepEqual(reconciledAfterDir.sandboxExtraWritePaths, ["/tmp/docs"]);
    assert.equal(reconciledAfterDir.sandboxLocalPortMode, "restricted");

    // Order 2: stale draft edits ONLY localPortMode -> omits fileScope/extraWritePaths so concurrent dirs survive.
    const editedPort = makeSecretaryDraft({
      sandboxFileScope: "workspace",
      sandboxExtraWritePaths: [],
      sandboxLocalPortMode: "restricted",
    });
    const portPatch = buildSecretarySandboxPatch(editedPort, base);
    assert.deepEqual(portPatch, { localPortMode: "restricted" });
    assert.equal("fileScope" in portPatch, false);
    assert.equal("extraWritePaths" in portPatch, false);

    const serverAfterPortMerge = {
      sandbox: { fileScope: "workspace-plus" as const, extraWritePaths: ["/tmp/docs"], ...portPatch },
    };
    const reconciledAfterPort = reconcileSavedSecretarySandbox(editedPort, serverAfterPortMerge, false);
    assert.equal(reconciledAfterPort.sandboxFileScope, "workspace-plus");
    assert.deepEqual(reconciledAfterPort.sandboxExtraWritePaths, ["/tmp/docs"]);
    assert.equal(reconciledAfterPort.sandboxLocalPortMode, "restricted");

    // Switching from workspace-plus back to workspace explicitly sends extraWritePaths: [] while omitting untouched localPortMode.
    const plusBase = makeSecretaryDraft({
      sandboxFileScope: "workspace-plus",
      sandboxExtraWritePaths: ["/tmp/docs"],
      sandboxLocalPortMode: "all-local",
    });
    const backToWorkspace = makeSecretaryDraft({
      sandboxFileScope: "workspace",
      sandboxExtraWritePaths: ["/tmp/docs"],
      sandboxLocalPortMode: "all-local",
    });
    const resetDirPatch = buildSecretarySandboxPatch(backToWorkspace, plusBase);
    assert.deepEqual(resetDirPatch, {
      fileScope: "workspace",
      extraWritePaths: [],
    });
    assert.equal("localPortMode" in resetDirPatch, false);

    // Absent server config preserves client savedDraft cleanly.
    assert.equal(reconcileSavedSecretarySandbox(editedPort, undefined, false), editedPort);
  });

  it("counts visible permission domains by role so specialist collapsed header matches expanded 5-domain card (UX-P1)", () => {
    const defaultPerms = { ...DEFAULT_SECRETARY_PERMISSIONS };
    assert.deepEqual(countSecretaryVisiblePermissionDomains(defaultPerms, false), { enabled: 3, total: 5 });
    assert.deepEqual(countSecretaryVisiblePermissionDomains(defaultPerms, true), { enabled: 3, total: 6 });

    const allScopedEnabled = {
      ...defaultPerms,
      workspaceAndRepos: true,
      aiInfraAndTooling: true,
      channelsAndPlugins: false,
    };
    assert.deepEqual(countSecretaryVisiblePermissionDomains(allScopedEnabled, false), { enabled: 5, total: 5 });
    assert.deepEqual(countSecretaryVisiblePermissionDomains(allScopedEnabled, true), { enabled: 5, total: 6 });

    const allChiefEnabled = { ...allScopedEnabled, channelsAndPlugins: true };
    assert.deepEqual(countSecretaryVisiblePermissionDomains(allChiefEnabled, true), { enabled: 6, total: 6 });
  });

  it("resolves effective permissionMode via single helper, preserves portable seed permissions, and reconciles modal edits", () => {
    const legacyIdent = {
      ref: { identity: "old-dev" },
      name: "Old Dev",
      legacyPermissionMode: "full-access",
      issues: [],
    } as unknown as IdentityOption;
    const cleanIdent = {
      ref: { identity: "new-dev" },
      name: "New Dev",
      issues: [],
    } as unknown as IdentityOption;

    // 1. Explicit permissionMode always wins (and "inherit" stops legacy fallback)
    assert.equal(
      resolveEffectivePermissionMode({ identity: "old-dev", permissionMode: "read-only" }, [legacyIdent]),
      "read-only",
    );
    assert.equal(
      resolveEffectivePermissionMode({ identity: "old-dev", permissionMode: "inherit" }, [legacyIdent]),
      undefined,
    );

    // 2. Undefined falls back to bound legacy identity, fallbackOrigin, or direct legacyPermissionMode (secretary summary)
    assert.equal(resolveEffectivePermissionMode({ identity: "old-dev" }, [legacyIdent]), "full-access");
    assert.equal(
      resolveEffectivePermissionMode(
        { identity: "new-dev", fallbackOrigin: { identity: "old-dev" } },
        [legacyIdent, cleanIdent],
      ),
      "full-access",
    );
    assert.equal(resolveEffectivePermissionMode({ legacyPermissionMode: "full-access" }), "full-access");
    // Portable templates omit identities to disable legacy fallback
    assert.equal(resolveEffectivePermissionMode({ identity: "old-dev" }), undefined);

    // 3. R7: extractPortableSeed -> makeMemberDraft preserves explicit read-only/edits/full-access and omits inherit
    const portableSeed = extractPortableSeed({
      name: "Dual Seats",
      leadMemberId: "reviewer",
      rules: "",
      members: [
        { id: "reviewer", name: "Reviewer", role: "Review", identity: "new-dev", permissionMode: "read-only" },
        { id: "editor", name: "Editor", role: "Edit", identity: "new-dev", permissionMode: "edits" },
        { id: "builder", name: "Builder", role: "Build", identity: "new-dev", permissionMode: "full-access" },
        { id: "observer", name: "Observer", role: "Watch", identity: "new-dev", permissionMode: "inherit" },
      ],
    });
    assert.deepEqual(
      portableSeed.members.map((m) => m.permissionMode),
      ["read-only", "edits", "full-access", undefined],
    );
    const drafts = portableSeed.members.map((m) => makeMemberDraft(m, "", [cleanIdent]));
    assert.deepEqual(
      drafts.map((d) => d.permissionMode),
      ["read-only", "edits", "full-access", undefined],
    );

    // 4. Member modal 3-way reconciliation preserves user permissionMode edits cleanly
    const baseMember: ReconcileMemberDraftLike = {
      key: "m-1",
      id: "dev",
      name: "Dev",
      identityRef: "identity:old-dev",
      fallbackIdentities: [],
      role: "Builder",
      instructions: "",
      tools: [],
      cwd: "",
    };
    const userCleared: ReconcileMemberDraftLike = { ...baseMember, permissionMode: "inherit" };
    const liveRebound: ReconcileMemberDraftLike = {
      ...baseMember,
      identityRef: "identity:new-dev",
      fallbackOrigin: { identity: "old-dev" },
    };
    const rec = reconcileMemberModalEdit([liveRebound], baseMember, userCleared);
    assert.equal(rec.status, "ok");
    if (rec.status === "ok") {
      assert.equal(rec.merged.permissionMode, "inherit");
      assert.equal(rec.merged.identityRef, "identity:new-dev");
    }
  });

  it("merges concurrent channel auto-enable and field refreshes without reverting enabled state (B1)", () => {
    const prevBase: ChannelPageDraft = {
      label: "Bot A",
      secretaryId: "sec-1",
      egressNodeId: "",
      enabled: false,
      fields: { username: "bot_a", timeout: "30" },
      secrets: {},
    };
    const userDraft: ChannelPageDraft = {
      ...prevBase,
      label: "Bot A Edited",
      secrets: { botToken: "new-token" },
    };
    const nextBase: ChannelPageDraft = {
      ...prevBase,
      enabled: true,
      fields: { username: "bot_a_live", timeout: "30" },
    };

    const merged = mergeChannelServerRefresh(userDraft, prevBase, nextBase);
    assert.equal(merged.label, "Bot A Edited");
    assert.equal(merged.enabled, true);
    assert.equal(merged.fields.username, "bot_a_live");
    assert.deepEqual(merged.secrets, { botToken: "new-token" });
  });

  it("preserves template leadDispatchOnly and allowNonLeadSecretaryContact flags when editing (B2)", () => {
    assert.deepEqual(
      pickPreservedTemplateGroupFlags({ leadDispatchOnly: true, allowNonLeadSecretaryContact: true }),
      { leadDispatchOnly: true, allowNonLeadSecretaryContact: true },
    );
    assert.deepEqual(
      pickPreservedTemplateGroupFlags({ leadDispatchOnly: undefined, allowNonLeadSecretaryContact: undefined }),
      {},
    );
    assert.deepEqual(pickPreservedTemplateGroupFlags(null), {});
  });

  it("prunes org chart against candidate nextGroup before saving in either edit order (B4)", () => {
    const draft: OrgChartDocument = {
      specVersion: "1",
      source: "ai",
      updatedAt: "2026-12-16T00:00:00.000Z",
      summary: "Edited summary",
      top: { leadId: "lead", staffIds: [] },
      squads: [{ id: "sq-1", name: "Core", memberIds: ["dev-a", "dev-b"] }],
      roles: [{ id: "r-dev", label: "Dev", tone: "working" }],
      nodes: {
        "dev-a": { roleId: "r-dev", duty: "Frontend" },
        "dev-b": { roleId: "r-dev", duty: "Backend" },
      },
      relations: [{ from: "dev-a", to: "dev-b", kind: "flow" }],
    };
    const candidateGroup: Group = {
      specVersion: "1",
      name: "Team",
      leadMemberId: "lead",
      rules: "",
      members: [
        { id: "lead", name: "Lead", role: "Lead", identity: "id-1" },
        { id: "dev-a", name: "Dev A", role: "Dev", identity: "id-1" },
        { id: "dev-b", name: "Dev B", role: "Dev", identity: "id-1", disabled: true },
      ],
    };

    const payload = buildOrgChartSavePayload(draft, candidateGroup, {
      baseUpdatedAt: "2026-12-16T00:00:00.000Z",
    });
    assert.equal(payload.action, "save");
    assert.equal(payload.source, "ai");
    assert.equal(payload.baseUpdatedAt, "2026-12-16T00:00:00.000Z");
    assert.deepEqual(payload.chart.squads[0]?.memberIds, ["dev-a"]);
    assert.equal(payload.chart.relations.length, 0);

    const forced = buildOrgChartSavePayload(draft, candidateGroup, {
      baseUpdatedAt: "2026-12-16T00:00:00.000Z",
      forceOverwrite: true,
    });
    assert.equal("baseUpdatedAt" in forced, false);
  });

  it("blocks clearing or omitting required channel secrets/fields while enabled, and allows clearing when disabled (UX2-1)", () => {
    const secretFields: ChannelConfigField[] = [
      { key: "botToken", label: "Bot Token", kind: "secret", required: true, configured: true },
    ];
    const regularFields: ChannelConfigField[] = [
      { key: "botUsername", label: "Bot Username", kind: "text", required: true, value: "demo_bot" },
      { key: "pollTimeout", label: "Poll Timeout", kind: "number", value: 30 },
    ];

    // Enabled + clearing required secret -> blocked
    assert.deepEqual(
      validateChannelSaveDraft({
        enabled: true,
        secretFields,
        regularFields,
        fields: { botUsername: "demo_bot", pollTimeout: "30" },
        normalizedSecrets: normalizeSecretDrafts({ botToken: null }),
      }),
      { tab: "secrets", fieldKey: "botToken", label: "Bot Token", kind: "secret" },
    );

    // Disabled + clearing required secret -> allowed
    assert.equal(
      validateChannelSaveDraft({
        enabled: false,
        secretFields,
        regularFields,
        fields: { botUsername: "", pollTimeout: "30" },
        normalizedSecrets: normalizeSecretDrafts({ botToken: null }),
      }),
      null,
    );

    // Enabled + blank required text field -> blocked
    assert.deepEqual(
      validateChannelSaveDraft({
        enabled: true,
        secretFields,
        regularFields,
        fields: { botUsername: "   ", pollTimeout: "30" },
        normalizedSecrets: {},
      }),
      { tab: "params", fieldKey: "botUsername", label: "Bot Username", kind: "required" },
    );

    // Invalid number -> blocked regardless of enabled
    assert.deepEqual(
      validateChannelSaveDraft({
        enabled: false,
        secretFields,
        regularFields,
        fields: { botUsername: "demo_bot", pollTimeout: "abc" },
        normalizedSecrets: {},
      }),
      { tab: "params", fieldKey: "pollTimeout", label: "Poll Timeout", kind: "number" },
    );
  });

  it("detects ORG_CHART_CONFLICT errors and formats bilingual template/channel messages (UX2-3)", () => {
    assert.equal(isOrgChartConflictError({ code: "ORG_CHART_CONFLICT" }), true);
    assert.equal(isOrgChartConflictError({ details: { code: "ORG_CHART_CONFLICT" } }), true);
    assert.equal(isOrgChartConflictError(new Error("ORG_CHART_CONFLICT: stale version")), true);
    assert.equal(isOrgChartConflictError(new Error("network timeout")), false);
    assert.equal(isOrgChartConflictError(null), false);

    const prev = i18n.get();
    try {
      i18n.set("en");
      assert.equal(t("written.templates.createdTitle", ""), "Template Created");
      assert.match(t("written.templates.createdText", "", { name: "Demo" }), /"Demo" saved/);
      assert.match(t("written.channels.requiredSecret", "", { label: "Bot Token" }), /Bot Token/);

      i18n.set("zh-CN");
      assert.equal(t("written.templates.createdTitle", ""), "模板已创建");
      assert.match(t("written.templates.createdText", "", { name: "演示" }), /「演示」已落盘/);
    } finally {
      i18n.set(prev);
    }
  });
});
