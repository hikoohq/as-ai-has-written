import * as assert from "node:assert/strict";
import { test } from "node:test";
import { groupToBasicSlice, groupToCollabSlice } from "./group-editor-draft.js";
import {
  buildBasicGovernanceSummary,
  buildCollabAdvancedSummary,
  buildGroupPayload,
  computeUnsupportedSkillGuard,
} from "./group-editor-model.js";
import { parseGroupCollabSlice, parseGroupMembersSlice } from "./group-editor-validators.js";
import { makeMemberDraft } from "./group-member-validation.js";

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
