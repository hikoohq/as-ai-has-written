import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { validateHikooIdInput } from "@hikoo-core/ai-weaver-ui/react";
import type { GroupCollabSlice } from "./group-editor-draft.js";
import {
  decodeIdentityRef,
  encodeIdentityRef,
  resolveMemberNamesForSave,
  type MemberDraft,
} from "./group-member-validation.js";
import { t } from "./i18n.js";
import {
  parseGroupFallbackInput,
  resolvePrimaryFallbackKey,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import { memberDisplayName, type Group, type GroupMember, type IdentityOption, type IdleWatchLane } from "./types.js";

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
    const idCheck = validateHikooIdInput(mId, { required: true });
    if (!idCheck.valid) {
      return {
        error: idCheck.message,
        memberKey: m.key,
        focusId: "member-modal-id",
      };
    }
    seenIds.set(mId, i + 1);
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

const idleLaneFieldPrefix = "grp-idle-lane-";

function readGroupCollabFields(slice: GroupCollabSlice) {
  const errors = new Map<string, string>();
  const idleMinNum = Number.parseInt(slice.idleMinutes, 10);
  const escalateMinNum = Number.parseInt(slice.escalateMinutes, 10);
  if (slice.idleEnabled) {
    if (!Number.isSafeInteger(idleMinNum) || idleMinNum < 1 || idleMinNum > 1440) {
      errors.set("grp-idle-min", t("written.groups.err.idleMin", "空闲提醒负责人间隔需为 1～1440 分钟。"));
    } else if (!Number.isSafeInteger(escalateMinNum) || escalateMinNum <= idleMinNum || escalateMinNum > 1440) {
      errors.set(
        "grp-esc-min",
        t("written.groups.err.escalateMin", "转交提醒时间需大于提醒负责人间隔（且 ≤ 1440 分钟）。"),
      );
    }
  }
  const rawLaneRepeat = slice.laneRepeatMinutes.trim();
  const laneRepeatNum = rawLaneRepeat ? Number.parseInt(rawLaneRepeat, 10) : undefined;
  if (
    laneRepeatNum !== undefined &&
    (!/^\d+$/.test(rawLaneRepeat) || !Number.isSafeInteger(laneRepeatNum) || laneRepeatNum < 0 || laneRepeatNum > 1440)
  ) {
    errors.set(
      "grp-lane-repeat-min",
      t("written.groups.err.laneRepeat", "角色组复提醒间隔需为 0～1440 的整数（0 关闭，留空同首报间隔）。"),
    );
  }
  const rawRotateMb = slice.sessionRotationMb.trim();
  const rotateMbNum = rawRotateMb ? Number.parseInt(rawRotateMb, 10) : undefined;
  if (
    rotateMbNum !== undefined &&
    (!/^\d+$/.test(rawRotateMb) || !Number.isSafeInteger(rotateMbNum) || rotateMbNum < 0 || rotateMbNum > 1024)
  ) {
    errors.set(
      "grp-session-rotate-mb",
      t("written.groups.err.sessionRotateMb", "单次会话记录上限需为 0～1024 的整数（0 表示关闭）。"),
    );
  }
  const laneNames = slice.idleLanes.map((lane, i) => {
    const name = lane.name.replace(/[\r\n]+/g, " ").trim();
    const fieldId = `${idleLaneFieldPrefix}${lane.key}`;
    if (!name && slice.idleEnabled && slice.idleMode === "lanes") {
      errors.set(fieldId, t("written.groups.err.laneNameRequired", "请为第 {index} 个角色组填写名称。", { index: i + 1 }));
    } else if (Array.from(name).length > 60) {
      errors.set(fieldId, t("written.groups.err.laneNameTooLong", "角色组「{prefix}…」名称需在 60 字以内。", {
        prefix: name.slice(0, 12),
      }));
    }
    return name;
  });
  const patrolMinNum = Number.parseInt(slice.patrolInterval, 10);
  if (slice.patrolEnabled && (!Number.isSafeInteger(patrolMinNum) || patrolMinNum < 1 || patrolMinNum > 60)) {
    errors.set("grp-patrol-min", t("written.groups.err.patrolInterval", "持续巡检间隔需为 1～60 分钟。"));
  }
  const parsedFallback = parseGroupFallbackInput(slice.fallbackMaxWaitHours, slice.fallbackMode);
  const fallback = parsedFallback.ok ? parsedFallback.config : undefined;
  if (!fallback) {
    errors.set(
      "grp-fallback-hours",
      t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为 0～720 之间的数字（0 表示遇阻断耗尽立即降级）。"),
    );
  }
  return { errors, idleMinNum, escalateMinNum, laneRepeatNum, rotateMbNum, laneNames, patrolMinNum, fallback };
}

export interface CollabFieldErrors {
  idleLeadError?: string;
  idleEscalateError?: string;
  laneRepeatError?: string;
  laneNameErrors: Map<string, string>;
  patrolIntervalError?: string;
  patrolHasInvalidValue: boolean;
  sessionRotateMbError?: string;
  fallbackMaxWaitError?: string;
}

export function computeCollabFieldErrors(slice: GroupCollabSlice, submitted: boolean): CollabFieldErrors {
  const { errors } = readGroupCollabFields(slice);
  const patrolIntervalError = errors.get("grp-patrol-min");
  const result = {
    laneNameErrors: new Map<string, string>(),
    patrolHasInvalidValue: Boolean(patrolIntervalError),
    fallbackMaxWaitError: errors.get("grp-fallback-hours"),
  };
  if (!submitted) return result;
  for (const [fieldId, message] of errors) {
    if (fieldId.startsWith(idleLaneFieldPrefix)) {
      result.laneNameErrors.set(fieldId.slice(idleLaneFieldPrefix.length), message);
    }
  }
  return {
    ...result,
    idleLeadError: errors.get("grp-idle-min"),
    idleEscalateError: errors.get("grp-esc-min"),
    laneRepeatError: errors.get("grp-lane-repeat-min"),
    patrolIntervalError,
    sessionRotateMbError: errors.get("grp-session-rotate-mb"),
  };
}

export function parseGroupCollabSlice(
  slice: GroupCollabSlice,
  validMemberIds: ReadonlySet<string>,
):
  | Pick<Group, "sharedTools" | "idleWatch" | "patrol" | "sessionRotation" | "fallback" | "rules">
  | { error: string; fieldId?: string } {
  const { errors, idleMinNum, escalateMinNum, laneRepeatNum, rotateMbNum, laneNames, patrolMinNum, fallback } =
    readGroupCollabFields(slice);
  const [firstIssue] = errors;
  if (firstIssue) {
    const [fieldId, error] = firstIssue;
    return { fieldId, error };
  }

  const normalizedLanes: IdleWatchLane[] = [];
  const usedLaneIds = new Set<string>();
  for (let i = 0; i < slice.idleLanes.length; i += 1) {
    const raw = slice.idleLanes[i];
    const laneName = laneNames[i];
    if (!laneName) continue;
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
    fallback,
    rules: slice.rules,
  };
}
