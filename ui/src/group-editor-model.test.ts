import * as assert from "node:assert/strict";
import { test } from "node:test";
import { groupToBasicSlice, groupToCollabSlice, pickDefaultAvailableWorkspace, resolveLocalizedDefaultRules, type GroupCollabSlice } from "./group-editor-draft.js";
import {
  buildBasicGovernanceSummary,
  buildCollabAdvancedSummary,
  buildGroupPayload,
  computeUnsupportedSkillGuard,
} from "./group-editor-model.js";
import { computeCollabFieldErrors, parseGroupCollabSlice, parseGroupMembersSlice } from "./group-editor-validators.js";
import { makeMemberDraft } from "./group-member-validation.js";
import { DEFAULT_GROUP_RULES_EN } from "./i18n.js";
import type { Group } from "./types.js";

test("new groups skip missing and archived workspaces", () => {
  const missing = { id: "missing", name: "Missing", rootPath: "/Users/alex/Projects/moved", rootMissing: true };
  const archived = { id: "archived", name: "Archived", rootPath: "/Users/alex/Projects/old", archived: true };
  const healthy = { id: "healthy", name: "Healthy", rootPath: "/Users/alex/Projects/current" };
  assert.deepEqual([pickDefaultAvailableWorkspace([missing, archived, healthy]), pickDefaultAvailableWorkspace([missing, archived])],
    ["healthy", ""]);
});

test("group rule defaults follow the locale and preserve saved rules", () => {
  const defaults = resolveLocalizedDefaultRules("en-US", "服务器默认规则");
  assert.deepEqual([defaults, defaults.split("\n").length], [DEFAULT_GROUP_RULES_EN, 4]);
  assert.deepEqual([resolveLocalizedDefaultRules("zh-CN", "  服务器默认规则  "), resolveLocalizedDefaultRules("zh-CN", " "),
    resolveLocalizedDefaultRules("zh-CN")], ["服务器默认规则", "", ""]);
  const saved: Group = { specVersion: "1", name: "Existing Group", leadMemberId: "lead", members: [], rules: "Review changes" };
  assert.deepEqual([groupToCollabSlice(null, defaults).rules, groupToCollabSlice(saved).rules], [defaults, saved.rules]);
});

test("group save preserves member data and removes cleared governance fields from an existing group", () => {
  const member = makeMemberDraft({
    id: "dev", name: "Dev", identity: "dev", cwd: "/Users/demo/Projects/app", permissionMode: "read-only",
  });
  const parsedMembers = parseGroupMembersSlice({
    draftList: [member],
    isCreate: true,
    identities: [],
    identityByValue: new Map(),
    knownIdentityRefs: new Set([member.identityRef]),
    knownNamedIdentityIds: new Set(["dev"]),
    latestServerGroup: null,
  });
  const parsedCollab = parseGroupCollabSlice(groupToCollabSlice(null, "Review changes"), new Set(["dev"]));
  assert.ok(Array.isArray(parsedMembers));
  assert.ok(!("error" in parsedCollab));

  const basic = {
    ...groupToBasicSlice(null), groupName: " Local project ", avatar: " old-avatar ",
    secretaryId: "primary", coSecretaryIds: ["primary", " alternate ", "alternate"],
    leadDispatchOnly: true, allowNonLeadSecretaryContact: true,
  };
  const { group } = buildGroupPayload({ basic, parsedMembers, parsedCollab });
  assert.equal(group.name, "Local project");
  assert.equal(group.leadMemberId, "dev");
  assert.equal(group.members[0].cwd, "/Users/demo/Projects/app");
  assert.equal(group.members[0].permissionMode, "read-only");
  assert.deepEqual(group.coSecretaryIds, ["alternate"]);
  assert.equal(group.allowNonLeadSecretaryContact, true);

  const { group: edited } = buildGroupPayload({
    baseGroup: group,
    basic: {
      ...basic, avatar: "", secretaryId: "", coSecretaryIds: [],
      leadDispatchOnly: false, allowNonLeadSecretaryContact: false,
    },
    parsedMembers,
    parsedCollab,
  });
  assert.deepEqual(edited.coSecretaryIds, []);
  for (const cleared of ["avatar", "secretaryId", "leadDispatchOnly", "allowNonLeadSecretaryContact"]) {
    assert.ok(!Object.hasOwn(edited, cleared), `${cleared} must be removed on edit`);
  }
});

test("group advanced summaries show changed settings only", () => {
  const basic = groupToBasicSlice(null);
  const collab = groupToCollabSlice(null, "Review changes");
  assert.deepEqual(buildBasicGovernanceSummary(basic), []);
  assert.deepEqual(buildCollabAdvancedSummary(collab, { includePrimary: true, defaultRules: collab.rules }), []);
  assert.deepEqual(buildBasicGovernanceSummary({ ...basic, secretaryId: "primary", leadDispatchOnly: true })
    .map(({ key }) => key), ["primarySec", "dispatchOnly"]);
  assert.deepEqual(buildCollabAdvancedSummary({ ...collab, patrolEnabled: true, sessionRotationMb: "0" })
    .map(({ key }) => key), ["patrol", "rotOff"]);
});

test("the skill guard identifies removable tools only on unsupported enabled seats", () => {
  const member = makeMemberDraft({ id: "dev", name: "Dev", identity: "dev", tools: [{ kind: "skill", id: "lint" }] });
  const identities = new Map([[member.identityRef, { ref: { identity: "dev" }, name: "Dev", targetId: "legacy", issues: [] }]]);
  const capabilities = { legacy: { mcp: false, skills: false, modelOverride: false } };
  const guard = computeUnsupportedSkillGuard([member], [{ kind: "skill", id: "review" }], identities, capabilities);
  assert.ok(guard);
  assert.deepEqual([...guard.removableKeys], [member.key]);
  assert.equal(guard.hasRemovableShared, true);
  assert.match(guard.summary, /lint.*review/);
  assert.equal(computeUnsupportedSkillGuard([{ ...member, disabled: true }], [], identities, capabilities), null);
});

test("collaboration settings share inline errors and the first save error", () => {
  const draft: GroupCollabSlice = {
    ...groupToCollabSlice(null, ""),
    idleMode: "lanes",
    idleLanes: [{ key: "triage", id: "triage", name: " ", memberIds: [] }],
    patrolEnabled: true,
    patrolInterval: "61",
    fallbackMaxWaitHours: "721",
  };
  const initial = computeCollabFieldErrors(draft, false);
  assert.equal(initial.laneNameErrors.size, 0);
  assert.equal(initial.patrolIntervalError, undefined);
  assert.equal(initial.patrolHasInvalidValue, true);
  assert.ok(initial.fallbackMaxWaitError);

  const submitted = computeCollabFieldErrors(draft, true);
  const nameError = submitted.laneNameErrors.get("triage");
  assert.ok(nameError && submitted.patrolIntervalError);
  assert.deepEqual(parseGroupCollabSlice(draft, new Set()), { fieldId: "grp-idle-lane-triage", error: nameError });

  const invalidTiming = { ...draft, idleMinutes: "0", escalateMinutes: "0" };
  const timingErrors = computeCollabFieldErrors(invalidTiming, true);
  assert.ok(timingErrors.idleLeadError);
  assert.equal(timingErrors.idleEscalateError, undefined);
  assert.deepEqual(parseGroupCollabSlice(invalidTiming, new Set()), {
    fieldId: "grp-idle-min", error: timingErrors.idleLeadError,
  });
});

test("collaboration save keeps normalized lanes and explicit disabled limits", () => {
  const draft: GroupCollabSlice = {
    ...groupToCollabSlice(null, ""),
    idleMode: "lanes",
    idleLanes: [{ key: "triage", id: "triage", name: " On\nCall ", memberIds: ["lead", "old", "lead"] }],
    laneRepeatMinutes: "0",
    sessionRotationMb: "0",
  };
  const parsed = parseGroupCollabSlice(draft, new Set(["lead"]));
  assert.ok(!("error" in parsed));
  assert.deepEqual(parsed.idleWatch?.lanes, [{ id: "triage", name: "On Call", memberIds: ["lead"] }]);
  assert.equal(parsed.idleWatch?.laneRepeatMinutes, 0);
  assert.equal(parsed.sessionRotation?.maxFileSizeMb, 0);
});
