import type { AdvancedSummaryItem } from "@hikoo-core/ai-weaver-ui/react";
import {
  groupToCollabSlice,
  normalizeCoSecretaries,
  selectionCarriesSkill,
  type GroupBasicSlice,
  type GroupCollabSlice,
} from "./group-editor-draft.js";
import { memberDraftDisplayName, type MemberDraft } from "./group-member-validation.js";
import { t } from "./i18n.js";
import {
  applyAllowNonLeadSecretaryContact,
  type AdapterCapabilitiesMap,
  type Group,
  type GroupMember,
  type IdentityOption,
  type ToolCatalog,
  type ToolSelection,
} from "./types.js";

export function computeUnsupportedSkillGuard(
  memberList: readonly MemberDraft[],
  sharedList: readonly ToolSelection[],
  identityByValue: ReadonlyMap<string, IdentityOption>,
  adapterCapabilities?: AdapterCapabilitiesMap,
  toolsCatalog?: ToolCatalog,
) {
  if (!adapterCapabilities) return null;
  const comboMap = new Map((toolsCatalog?.combinations ?? []).map((combo) => [combo.id, combo]));
  const summaries: string[] = [];
  const removableKeys = new Set<string>();
  const sharedSkills = sharedList.filter((selection) => selection.kind === "skill").map((selection) => selection.id);
  let hasRemovableShared = false;
  let hasCombo = false;

  for (const member of memberList) {
    if (member.disabled) continue;
    const identity = identityByValue.get(member.identityRef);
    if (!identity?.targetId || adapterCapabilities[identity.targetId]?.skills !== false) continue;
    const targetId = identity.targetId;

    const memberSkills = member.tools.filter((selection) => selection.kind === "skill").map((selection) => selection.id);
    const comboSkills = [...member.tools, ...sharedList]
      .filter((selection) => selection.kind === "combination" && selectionCarriesSkill(selection, comboMap))
      .map((selection) => selection.id);
    const identitySkills = (identity.resolvedTools ?? []).filter((tool) => tool.kind === "skill").map((tool) => tool.id);
    const skills = new Set([...memberSkills, ...sharedSkills, ...comboSkills, ...identitySkills]);
    if (skills.size === 0) continue;

    if (memberSkills.length) removableKeys.add(member.key);
    hasRemovableShared ||= sharedSkills.length > 0;
    hasCombo ||= comboSkills.length > 0;
    const label = memberDraftDisplayName(member, identityByValue, member.id.trim() || "成员");
    summaries.push(`${label}（${targetId} · ${[...skills].join("、")}）`);
  }

  if (summaries.length === 0) return null;
  return {
    summary: summaries.join("；"),
    canQuickRemove: removableKeys.size > 0 || hasRemovableShared,
    removableKeys,
    hasRemovableShared,
    hasCombo,
  };
}

export function buildGroupPayload(params: {
  baseGroup?: Group | null;
  basic: GroupBasicSlice;
  parsedMembers: GroupMember[];
  parsedCollab: Pick<Group, "sharedTools" | "idleWatch" | "patrol" | "sessionRotation" | "fallback" | "rules">;
}) {
  const { baseGroup, basic, parsedMembers, parsedCollab } = params;
  const enabled = parsedMembers.filter((member) => !member.disabled);
  const requestedLead = basic.leadMemberId.trim();
  const resolvedLead = enabled.some((member) => member.id === requestedLead) ? requestedLead : enabled[0].id;
  const resolvedAvatar = basic.avatar.trim() || undefined;
  const resolvedSecretaryId = basic.secretaryId.trim() || undefined;
  const resolvedCoSecretaryIds = normalizeCoSecretaries(basic.coSecretaryIds, resolvedSecretaryId ?? "");

  const group = applyAllowNonLeadSecretaryContact<Group>({
    ...baseGroup,
    specVersion: "1",
    name: basic.groupName.trim(),
    avatar: resolvedAvatar,
    leadMemberId: resolvedLead,
    lifecycle: basic.lifecycle,
    secretaryId: resolvedSecretaryId,
    coSecretaryIds: resolvedCoSecretaryIds,
    leadFullControl: basic.leadFullControl,
    leadDispatchOnly: basic.leadDispatchOnly ? true : undefined,
    rules: parsedCollab.rules,
    sharedTools: parsedCollab.sharedTools,
    idleWatch: parsedCollab.idleWatch,
    patrol: parsedCollab.patrol,
    sessionRotation: parsedCollab.sessionRotation,
    fallback: parsedCollab.fallback,
    members: parsedMembers,
  }, basic.allowNonLeadSecretaryContact);
  if (!resolvedAvatar) delete group.avatar;
  if (!resolvedSecretaryId) delete group.secretaryId;
  if (!baseGroup && resolvedCoSecretaryIds.length === 0) delete group.coSecretaryIds;
  if (!basic.leadDispatchOnly) delete group.leadDispatchOnly;
  if (!parsedCollab.sharedTools?.length) delete group.sharedTools;
  if (!parsedCollab.patrol) delete group.patrol;
  if (!parsedCollab.sessionRotation) delete group.sessionRotation;
  if (!baseGroup && !parsedCollab.fallback) delete group.fallback;

  return { group, resolvedLead, resolvedAvatar, resolvedSecretaryId, resolvedCoSecretaryIds };
}

export function buildBasicGovernanceSummary(
  basic: GroupBasicSlice,
  options?: { includeLifecycle?: boolean; isSingleEnabled?: boolean },
): AdvancedSummaryItem[] {
  const items: AdvancedSummaryItem[] = [];
  if (options?.includeLifecycle && basic.lifecycle !== "active") {
    items.push({
      key: "lifecycle",
      label: basic.lifecycle === "paused"
        ? t("written.adv.sum.paused", "已暂停")
        : t("written.adv.sum.completed", "已完成"),
      tone: "warn",
    });
  }
  if (basic.secretaryId.trim()) items.push({ key: "primarySec", label: t("written.adv.sum.primarySec", "主秘已设") });
  if (basic.coSecretaryIds.length) {
    items.push({ key: "coSec", label: t("written.adv.sum.coSec", "副秘 {count}", { count: basic.coSecretaryIds.length }) });
  }
  if (!basic.leadFullControl) items.push({ key: "leadLock", label: t("written.adv.sum.leadLock", "禁管配置"), tone: "warn" });
  if (!options?.isSingleEnabled && basic.leadDispatchOnly) {
    items.push({ key: "dispatchOnly", label: t("written.adv.sum.dispatchOnly", "仅调度") });
  }
  if (basic.allowNonLeadSecretaryContact) {
    items.push({ key: "nonLeadSec", label: t("written.adv.sum.nonLeadSec", "全员联秘"), tone: "warn" });
  }
  return items;
}

const collabDefaults = groupToCollabSlice(null, "");

export function buildCollabAdvancedSummary(
  collab: GroupCollabSlice,
  options?: { includePrimary?: boolean; defaultRules?: string; isSingleEnabled?: boolean },
): AdvancedSummaryItem[] {
  const items: AdvancedSummaryItem[] = [];
  if (options?.includePrimary) {
    if (collab.sharedTools.length) {
      items.push({ key: "tools", label: t("written.adv.sum.tools", "工具 {count}", { count: collab.sharedTools.length }) });
    }
    const rules = collab.rules.trim();
    if (rules !== (options.defaultRules ?? "").trim()) {
      items.push(rules
        ? { key: "rules", label: t("written.adv.sum.rules", "组规矩") }
        : { key: "rulesCleared", label: t("written.adv.sum.rulesCleared", "无规矩"), tone: "warn" });
    }
  }
  if (!collab.idleEnabled) {
    items.push({ key: "idleOff", label: t("written.adv.sum.idleOff", "空闲关"), tone: "warn" });
  } else if (collab.idleMode === "lanes") {
    items.push({ key: "idleLanes", label: t("written.adv.sum.idleLanes", "分线 {count}组", { count: collab.idleLanes.length }) });
  } else {
    const lead = collab.idleMinutes.trim() || collabDefaults.idleMinutes;
    const esc = collab.escalateMinutes.trim() || collabDefaults.escalateMinutes;
    if (lead !== collabDefaults.idleMinutes || esc !== collabDefaults.escalateMinutes) {
      items.push({ key: "idle", label: t("written.adv.sum.idleRange", "空闲 {lead}/{esc}m", { lead, esc }) });
    }
  }
  if (!options?.isSingleEnabled && collab.patrolEnabled) {
    const min = collab.patrolInterval.trim() || collabDefaults.patrolInterval;
    items.push({ key: "patrol", label: t("written.adv.sum.patrol", "巡检 {min}m", { min }) });
  }
  const rotateMb = collab.sessionRotationMb.trim();
  if (rotateMb === "0") {
    items.push({ key: "rotOff", label: t("written.adv.sum.rotOff", "轮转关"), tone: "warn" });
  } else if (rotateMb && rotateMb !== collabDefaults.sessionRotationMb) {
    items.push({ key: "rot", label: t("written.adv.sum.rotMb", "轮转 {mb}M", { mb: rotateMb }) });
  }
  if (collab.fallbackMode === "auto") items.push({ key: "fbAuto", label: t("written.adv.sum.fbAuto", "替补自动") });
  const hours = collab.fallbackMaxWaitHours.trim();
  if (hours && hours !== collabDefaults.fallbackMaxWaitHours) {
    items.push({ key: "fbWait", label: t("written.adv.sum.fbWait", "降级 {hours}h", { hours }) });
  }
  return items;
}
