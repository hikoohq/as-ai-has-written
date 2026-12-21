import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { deepEqualSlice, validateHikooIdInput } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  decodeIdentityRef,
  encodeIdentityRef,
  RESERVED_MEMBER_IDS_ALL,
  RESERVED_MEMBER_IDS_LEGACY,
  resolveMemberNamesForSave,
  validateMemberCwdInput,
  type MemberDraft,
} from "./group-member-validation.js";
import type { PortableGroupSeed } from "./GroupSourceBar.js";
import { makeLaneDraft, type IdleWatchLaneDraft } from "./IdleWatchSection.js";
import {
  parseGroupFallbackInput,
  resolveFallbackDraftValues,
  resolvePrimaryFallbackKey,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import type { OrgChartGetResult } from "./org-chart-types.js";
import { readRecentWorkspaceIds } from "./v21-widgets.js";
import {
  groupAllowsNonLeadSecretaryContact,
  groupLifecycle,
  memberDisplayName,
  type Group,
  type GroupFallbackMode,
  type GroupMember,
  type IdentityOption,
  type IdleWatchLane,
  type IdleWatchMode,
  type SecretarySummary,
  type ToolSelection,
  type WorkspaceItem,
} from "./types.js";

export type GroupSubTab = "basic" | "members" | "collab" | "org";
export const GROUP_SUB_TABS: readonly GroupSubTab[] = ["basic", "members", "collab", "org"];

export interface GroupUpdateResult {
  orgChart?: OrgChartGetResult;
}

export interface GroupBasicSlice {
  groupName: string;
  avatar: string;
  leadMemberId: string;
  lifecycle: "active" | "paused" | "completed";
  secretaryId: string;
  coSecretaryIds: string[];
  leadFullControl: boolean;
  leadDispatchOnly: boolean;
  allowNonLeadSecretaryContact: boolean;
}

export interface GroupCollabSlice {
  sharedTools: ToolSelection[];
  idleEnabled: boolean;
  idleMode: IdleWatchMode;
  idleMinutes: string;
  escalateMinutes: string;
  laneRepeatMinutes: string;
  idleLanes: IdleWatchLaneDraft[];
  patrolEnabled: boolean;
  patrolInterval: string;
  patrolMemberId: string;
  sessionRotationMb: string;
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
  rules: string;
}

export interface GroupPageDraft {
  basic: GroupBasicSlice;
  members: MemberDraft[];
  collab: GroupCollabSlice;
}

export interface GroupDraftPreview {
  name: string;
  avatar?: string;
  memberCount: number;
}

export function normalizePathForMatch(raw: string): string {
  const trimmed = raw.trim();
  if (/^[/\\]+$/.test(trimmed) || /^[A-Za-z]:[/\\]+$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[/\\]+$/g, "");
}

export function pickDefaultAvailableWorkspace(list: readonly WorkspaceItem[]): string {
  const active = list.filter((w) => !w.archived);
  const recent = readRecentWorkspaceIds();
  for (const id of recent) {
    if (active.some((w) => w.id === id)) return id;
  }
  return active[0]?.id ?? "";
}

/**
 * Selects the default primary secretary for newly created project groups:
 * prefers the active (`enabled !== false`) chief secretary when one exists;
 * returns `""` otherwise so the user stays in full control.
 */
export function pickDefaultEnabledSecretaryId(
  secretaries: readonly Pick<SecretarySummary, "id" | "isChief" | "enabled">[],
): string {
  const chief = secretaries.find((s) => s.isChief && s.enabled !== false);
  return chief?.id ?? "";
}

export function normalizeCoSecretaries(ids: readonly string[] | undefined, primaryId: string): string[] {
  const primary = primaryId.trim();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids ?? []) {
    const id = raw.trim();
    if (!id || id === primary || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function selectionCarriesSkill(
  sel: ToolSelection,
  comboMap: ReadonlyMap<string, { items: { kind: string; id: string }[] }>,
): boolean {
  if (sel.kind === "skill") return true;
  if (sel.kind === "combination") return Boolean(comboMap.get(sel.id)?.items.some((item) => item.kind === "skill"));
  return false;
}

function stripMemberKey(m: MemberDraft) {
  const { key: _key, persistedId: _persistedId, ...rest } = m;
  return rest;
}

export function equalMemberDrafts(a: readonly MemberDraft[], b: readonly MemberDraft[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqualSlice(stripMemberKey(a[i]), stripMemberKey(b[i]))) return false;
  }
  return true;
}

export function stripLaneKeys(list: readonly IdleWatchLaneDraft[]): IdleWatchLane[] {
  return list.map(({ id, name, memberIds }) => ({ id, name, memberIds: [...memberIds] }));
}

export function equalCollabSlice(a: GroupCollabSlice, b: GroupCollabSlice): boolean {
  const { idleLanes: lanesA, ...restA } = a;
  const { idleLanes: lanesB, ...restB } = b;
  return deepEqualSlice(restA, restB) && deepEqualSlice(stripLaneKeys(lanesA), stripLaneKeys(lanesB));
}

export function equalGroupDraft(a: GroupPageDraft, b: GroupPageDraft): boolean {
  return (
    deepEqualSlice(a.basic, b.basic) &&
    equalMemberDrafts(a.members, b.members) &&
    equalCollabSlice(a.collab, b.collab)
  );
}

export function groupToBasicSlice(
  g: Group | null,
  fallbackLead = "lead",
  defaultSecretaryId = "",
): GroupBasicSlice {
  if (!g) {
    return {
      groupName: "",
      avatar: "",
      leadMemberId: fallbackLead,
      lifecycle: "active",
      secretaryId: defaultSecretaryId,
      coSecretaryIds: [],
      leadFullControl: true,
      leadDispatchOnly: false,
      allowNonLeadSecretaryContact: false,
    };
  }
  const primary = g.secretaryId ?? "";
  const rawCo = (g as Group & { coSecretaryIds?: readonly string[] }).coSecretaryIds;
  return {
    groupName: g.name,
    avatar: g.avatar ?? "",
    leadMemberId: g.leadMemberId,
    lifecycle: groupLifecycle(g),
    secretaryId: primary,
    coSecretaryIds: normalizeCoSecretaries(rawCo, primary),
    leadFullControl: g.leadFullControl !== false,
    leadDispatchOnly: g.leadDispatchOnly === true,
    allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(g),
  };
}

export function seedToBasicSlice(seed: PortableGroupSeed, defaultSecretaryId = ""): GroupBasicSlice {
  return {
    groupName: seed.name,
    avatar: seed.avatar ?? "",
    leadMemberId: seed.leadMemberId,
    lifecycle: "active",
    secretaryId: defaultSecretaryId,
    coSecretaryIds: [],
    leadFullControl: true,
    leadDispatchOnly: seed.leadDispatchOnly === true,
    allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(seed),
  };
}

export function groupToCollabSlice(g: Group | null, defaultRules: string): GroupCollabSlice {
  const fb = resolveFallbackDraftValues(g?.fallback);
  if (!g) {
    return {
      sharedTools: [],
      idleEnabled: true,
      idleMode: "team",
      idleMinutes: "2",
      escalateMinutes: "10",
      laneRepeatMinutes: "",
      idleLanes: [],
      patrolEnabled: false,
      patrolInterval: "2",
      patrolMemberId: "",
      sessionRotationMb: "20",
      fallbackMaxWaitHours: fb.maxWaitHours,
      fallbackMode: fb.mode,
      rules: defaultRules,
    };
  }
  return {
    sharedTools: g.sharedTools ? g.sharedTools.map((item) => ({ ...item })) : [],
    idleEnabled: g.idleWatch?.enabled !== false,
    idleMode: g.idleWatch?.mode === "lanes" ? "lanes" : "team",
    idleMinutes: String(g.idleWatch?.leadMinutes ?? 2),
    escalateMinutes: String(g.idleWatch?.escalateMinutes ?? 10),
    laneRepeatMinutes: g.idleWatch?.laneRepeatMinutes !== undefined ? String(g.idleWatch.laneRepeatMinutes) : "",
    idleLanes: (g.idleWatch?.lanes ?? []).map((lane) => makeLaneDraft(lane)),
    patrolEnabled: g.patrol?.enabled === true,
    patrolInterval: String(g.patrol?.intervalMinutes ?? 2),
    patrolMemberId: g.patrol?.memberId ?? "",
    sessionRotationMb: String(g.sessionRotation?.maxFileSizeMb ?? 20),
    fallbackMaxWaitHours: fb.maxWaitHours,
    fallbackMode: fb.mode,
    rules: g.rules ?? "",
  };
}

export function seedToCollabSlice(seed: PortableGroupSeed): GroupCollabSlice {
  const seedFb = resolveFallbackDraftValues(seed.fallback);
  return {
    sharedTools: seed.sharedTools ? seed.sharedTools.map((item) => ({ ...item })) : [],
    idleEnabled: seed.idleWatch?.enabled !== false,
    idleMode: seed.idleWatch?.mode === "lanes" ? "lanes" : "team",
    idleMinutes: String(seed.idleWatch?.leadMinutes ?? 2),
    escalateMinutes: String(seed.idleWatch?.escalateMinutes ?? 10),
    laneRepeatMinutes:
      seed.idleWatch?.laneRepeatMinutes !== undefined ? String(seed.idleWatch.laneRepeatMinutes) : "",
    idleLanes: (seed.idleWatch?.lanes ?? []).map((lane) => makeLaneDraft(lane)),
    patrolEnabled: seed.patrol?.enabled === true,
    patrolInterval: String(seed.patrol?.intervalMinutes ?? 2),
    patrolMemberId: seed.patrol?.memberId ?? "",
    sessionRotationMb: "20",
    fallbackMaxWaitHours: seedFb.maxWaitHours,
    fallbackMode: seedFb.mode,
    rules: seed.rules ?? "",
  };
}

export function parseGroupMembersSlice(params: {
  draftList: readonly MemberDraft[];
  isCreate: boolean;
  identities: readonly IdentityOption[];
  identityByValue: ReadonlyMap<string, IdentityOption>;
  knownIdentityRefs: ReadonlySet<string>;
  knownNamedIdentityIds: ReadonlySet<string>;
  latestServerGroup: Group | null;
}): GroupMember[] | { error: string; memberKey?: string; focusId?: string } {
  const {
    draftList,
    isCreate,
    identities,
    identityByValue,
    knownIdentityRefs,
    knownNamedIdentityIds,
    latestServerGroup,
  } = params;
  if (draftList.length === 0) {
    return { error: t("written.groups.err.membersMinOne", "至少需要 1 名成员。") };
  }
  const seenIds = new Map<string, number>();
  const parsedMembers: GroupMember[] = [];
  for (let i = 0; i < draftList.length; i += 1) {
    const m = draftList[i];
    const mId = m.id.trim();
    if (!mId) {
      return {
        error: t("written.groups.err.memberIdMissing", "第 {index} 位成员缺少 ID。", { index: i + 1 }),
        memberKey: m.key,
        focusId: "member-modal-id",
      };
    }
    const prevIdx = seenIds.get(mId);
    if (prevIdx !== undefined) {
      return {
        error: t(
          "written.groups.err.memberIdDuplicate",
          "项目组没能保存，第 {first} 位和第 {second} 位成员使用了相同的 ID「{id}」。请修改其中一个后再保存。",
          { first: prevIdx, second: i + 1, id: mId },
        ),
        memberKey: m.key,
        focusId: "member-modal-id",
      };
    }
    const reservedForMember =
      !isCreate && m.persistedId === "secretary" && mId === "secretary"
        ? RESERVED_MEMBER_IDS_LEGACY
        : RESERVED_MEMBER_IDS_ALL;
    const idCheck = validateHikooIdInput(mId, {
      required: true,
      reservedIds: reservedForMember,
    });
    if (!idCheck.valid) {
      return {
        error: idCheck.message,
        memberKey: m.key,
        focusId: "member-modal-id",
      };
    }
    seenIds.set(mId, i + 1);
    const cwdErr = validateMemberCwdInput(m.cwd);
    if (cwdErr) {
      return {
        error: cwdErr,
        memberKey: m.key,
        focusId: "member-modal-cwd",
      };
    }
    const decoded = decodeIdentityRef(m.identityRef);
    const matchedIdentity = identityByValue.get(m.identityRef);
    const resolvedNames = resolveMemberNamesForSave(m, matchedIdentity?.name);
    const displayLabel =
      memberDisplayName(
        { id: mId, name: resolvedNames.name, overrideName: resolvedNames.overrideName, ...decoded },
        identities,
      ) || mId;
    if (!decoded.identity && !decoded.harness) {
      return {
        error: t("written.groups.err.memberIdentityRequired", "成员「{name}」需要选择一个底层身份。", {
          name: displayLabel,
        }),
        memberKey: m.key,
      };
    }
    const isPendingNamedIdentity = Boolean(decoded.identity && isValidHikooId(decoded.identity));
    if (
      !knownIdentityRefs.has(m.identityRef) &&
      !isPendingNamedIdentity &&
      (!m.disabled ||
        m.identityRef !== encodeIdentityRef(latestServerGroup?.members.find((orig) => orig.id === mId)))
    ) {
      return {
        error: t(
          "written.groups.err.memberIdentityMissing",
          "成员「{name}」绑定的身份已不存在，请重新选择可用身份。",
          { name: displayLabel },
        ),
        memberKey: m.key,
      };
    }
    if (!resolvedNames.name) {
      return {
        error: t("written.groups.err.memberNameRequired", "成员「{id}」缺少显示名称。", { id: mId }),
        memberKey: m.key,
      };
    }
    const primaryId = resolvePrimaryFallbackKey({
      identityRef: m.identityRef,
      fallbackOrigin: m.fallbackOrigin,
    });
    const fbCheck = validateMemberFallbackIdentities(m.fallbackIdentities, primaryId, knownNamedIdentityIds);
    if (!fbCheck.ok) {
      if (fbCheck.code === "FALLBACK_SELF_IDENTITY") {
        return {
          error: t("written.fallback.err.selfIdentity", "成员「{name}」的备选身份链不能包含自身主身份。", {
            name: displayLabel,
          }),
          memberKey: m.key,
        };
      }
      if (fbCheck.code === "FALLBACK_INVALID_ID") {
        return {
          error: t("written.fallback.err.invalidId", "成员「{name}」的备选身份 ID「{id}」格式无效。", {
            name: displayLabel,
            id: fbCheck.identityId ?? "",
          }),
          memberKey: m.key,
        };
      }
      return {
        error: t("written.fallback.err.limitExceeded", "成员「{name}」的备选身份最多可配置 8 项。", {
          name: displayLabel,
        }),
        memberKey: m.key,
      };
    }
    const keptHints =
      m.fallbackIdentityHints && fbCheck.ids.length > 0
        ? Object.fromEntries(
            Object.entries(m.fallbackIdentityHints).filter(([k]) => fbCheck.ids.includes(k)),
          )
        : undefined;
    const row: GroupMember = {
      id: mId,
      name: resolvedNames.name,
      ...(resolvedNames.overrideName ? { overrideName: resolvedNames.overrideName } : {}),
      ...(m.overrideAvatar?.trim() ? { overrideAvatar: m.overrideAvatar.trim() } : {}),
      role: m.role.trim(),
      ...decoded,
      ...(m.permissionMode !== undefined ? { permissionMode: m.permissionMode } : {}),
      ...(m.memoryMode === "stateless" ? { memoryMode: "stateless" as const } : {}),
      ...(m.identityHint ? { identityHint: { ...m.identityHint } } : {}),
      ...(m.recommendedHarness ? { recommendedHarness: m.recommendedHarness } : {}),
      ...(fbCheck.ids.length > 0 ? { fallbackIdentities: fbCheck.ids } : !isCreate ? { fallbackIdentities: [] } : {}),
      ...(keptHints && Object.keys(keptHints).length > 0 ? { fallbackIdentityHints: keptHints } : {}),
      ...(m.fallbackOrigin ? { fallbackOrigin: { ...m.fallbackOrigin } } : {}),
      ...(m.disabled ? { disabled: true } : {}),
    };
    if (m.instructions.trim()) row.instructions = m.instructions;
    if (m.tools.length > 0) row.tools = m.tools.map((item) => ({ ...item }));
    if (m.cwd.trim()) row.cwd = m.cwd.trim();
    parsedMembers.push(row);
  }
  if (!parsedMembers.some((m) => !m.disabled)) {
    return { error: t("written.groups.err.membersActiveMinOne", "至少需要 1 名已启用成员。") };
  }
  return parsedMembers;
}

export function parseGroupCollabSlice(
  slice: GroupCollabSlice,
  validMemberIds: ReadonlySet<string>,
):
  | Pick<Group, "sharedTools" | "idleWatch" | "patrol" | "sessionRotation" | "fallback" | "rules">
  | { error: string; fieldId?: string } {
  const idleMinNum = Number.parseInt(slice.idleMinutes, 10);
  const escalateMinNum = Number.parseInt(slice.escalateMinutes, 10);
  if (slice.idleEnabled) {
    if (!Number.isSafeInteger(idleMinNum) || idleMinNum < 1 || idleMinNum > 1440) {
      return {
        error: t("written.groups.err.idleMin", "空闲提醒负责人间隔需为 1～1440 分钟。"),
        fieldId: "grp-idle-min",
      };
    }
    if (!Number.isSafeInteger(escalateMinNum) || escalateMinNum <= idleMinNum || escalateMinNum > 1440) {
      return {
        error: t("written.groups.err.escalateMin", "转交提醒时间需大于提醒负责人间隔（且 ≤ 1440 分钟）。"),
        fieldId: "grp-esc-min",
      };
    }
  }
  const rawLaneRepeat = slice.laneRepeatMinutes.trim();
  let laneRepeatNum: number | undefined;
  if (rawLaneRepeat !== "") {
    laneRepeatNum = Number.parseInt(rawLaneRepeat, 10);
    if (!/^\d+$/.test(rawLaneRepeat) || !Number.isSafeInteger(laneRepeatNum) || laneRepeatNum < 0 || laneRepeatNum > 1440) {
      return {
        error: t("written.groups.err.laneRepeat", "角色组复提醒间隔需为 0～1440 的整数（0 关闭，留空同首报间隔）。"),
        fieldId: "grp-lane-repeat-min",
      };
    }
  }
  const rawRotateMb = slice.sessionRotationMb.trim();
  let rotateMbNum: number | undefined;
  if (rawRotateMb !== "") {
    rotateMbNum = Number.parseInt(rawRotateMb, 10);
    if (!/^\d+$/.test(rawRotateMb) || !Number.isSafeInteger(rotateMbNum) || rotateMbNum < 0 || rotateMbNum > 1024) {
      return {
        error: t("written.groups.err.sessionRotateMb", "单次会话记录上限需为 0～1024 的整数（0 表示关闭）。"),
        fieldId: "grp-session-rotate-mb",
      };
    }
  }
  const normalizedLanes: IdleWatchLane[] = [];
  const usedLaneIds = new Set<string>();
  for (let i = 0; i < slice.idleLanes.length; i += 1) {
    const raw = slice.idleLanes[i];
    const laneName = raw.name.replace(/[\r\n]+/g, " ").trim();
    if (!laneName) {
      if (slice.idleEnabled && slice.idleMode === "lanes") {
        return {
          error: t("written.groups.err.laneNameRequired", "请为第 {index} 个角色组填写名称。", { index: i + 1 }),
          fieldId: `grp-idle-lane-${raw.key}`,
        };
      }
      continue;
    }
    if (Array.from(laneName).length > 60) {
      return {
        error: t("written.groups.err.laneNameTooLong", "角色组「{prefix}…」名称需在 60 字以内。", {
          prefix: laneName.slice(0, 12),
        }),
        fieldId: `grp-idle-lane-${raw.key}`,
      };
    }
    let laneId = raw.id.trim();
    if (!laneId || usedLaneIds.has(laneId)) {
      let n = i + 1;
      while (usedLaneIds.has(`lane-${n}`)) n += 1;
      laneId = `lane-${n}`;
    }
    usedLaneIds.add(laneId);
    const memberIds = [...new Set(raw.memberIds.filter((mid) => validMemberIds.has(mid)))];
    normalizedLanes.push({ id: laneId, name: laneName, memberIds });
  }
  const patrolMinNum = Number.parseInt(slice.patrolInterval, 10);
  if (slice.patrolEnabled && (!Number.isSafeInteger(patrolMinNum) || patrolMinNum < 1 || patrolMinNum > 60)) {
    return {
      error: t("written.groups.err.patrolInterval", "持续巡检间隔需为 1～60 分钟。"),
      fieldId: "grp-patrol-min",
    };
  }
  const parsedFallback = parseGroupFallbackInput(slice.fallbackMaxWaitHours, slice.fallbackMode);
  if (!parsedFallback.ok) {
    return {
      error: t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为 0～720 之间的数字（0 表示遇阻断耗尽立即降级）。"),
      fieldId: "grp-fallback-hours",
    };
  }
  const validPatrolTarget = validMemberIds.has(slice.patrolMemberId) ? slice.patrolMemberId : undefined;
  return {
    ...(slice.sharedTools.length > 0 ? { sharedTools: slice.sharedTools.map((item) => ({ ...item })) } : { sharedTools: undefined }),
    idleWatch: slice.idleEnabled
      ? {
          enabled: true,
          ...(slice.idleMode === "lanes" ? { mode: "lanes" as const } : {}),
          leadMinutes: idleMinNum,
          escalateMinutes: escalateMinNum,
          ...(laneRepeatNum !== undefined ? { laneRepeatMinutes: laneRepeatNum } : {}),
          ...(normalizedLanes.length > 0 ? { lanes: normalizedLanes } : {}),
        }
      : {
          enabled: false,
          ...(slice.idleMode === "lanes" ? { mode: "lanes" as const } : {}),
          ...(Number.isFinite(idleMinNum) && idleMinNum >= 1 ? { leadMinutes: idleMinNum } : {}),
          ...(Number.isFinite(escalateMinNum) && escalateMinNum >= 1 ? { escalateMinutes: escalateMinNum } : {}),
          ...(laneRepeatNum !== undefined ? { laneRepeatMinutes: laneRepeatNum } : {}),
          ...(normalizedLanes.length > 0 ? { lanes: normalizedLanes } : {}),
        },
    ...(slice.patrolEnabled
      ? {
          patrol: {
            enabled: true,
            intervalMinutes: patrolMinNum,
            ...(validPatrolTarget ? { memberId: validPatrolTarget } : {}),
          },
        }
      : { patrol: undefined }),
    ...(rotateMbNum !== undefined ? { sessionRotation: { maxFileSizeMb: rotateMbNum } } : { sessionRotation: undefined }),
    fallback: parsedFallback.config,
    rules: slice.rules,
  };
}
