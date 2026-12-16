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
  mergeSecretaryServerRefresh,
  type SecretaryPageDraft,
} from "./SecretaryDetailEditor.js";
import { pickPreservedTemplateGroupFlags } from "./TemplateEditorPane.js";
import type { OrgChartDocument } from "./org-chart-types.js";
import {
  DEFAULT_SECRETARY_PERMISSIONS,
  type ChannelConfigField,
  type Group,
} from "./types.js";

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
