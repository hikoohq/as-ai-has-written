import type { ReactNode } from "react";
import {
  AdvancedSection,
  AiContextIndicator,
  Button,
  ConfigSectionCard,
  Field,
  HelpTip,
  Notice,
  Select,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { BuiltinMcpCard } from "./BuiltinMcpCard.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import { memberDraftDisplayName, type MemberDraft } from "./GroupMemberFields.js";
import { IdleWatchSection, type IdleWatchMemberItem } from "./IdleWatchSection.js";
import { ToolSelectionField } from "./ToolSelectionField.js";
import type { GroupCollabSlice } from "./group-editor-draft.js";
import { buildCollabAdvancedSummary } from "./group-editor-model.js";
import { t } from "./i18n.js";
import { parseGroupFallbackInput } from "./member-fallback.js";
import { Icon, type IdentityOption, type MemberStatusItem, type SecretarySummary, type ToolCatalog } from "./types.js";

export function buildSecretarySelectOptions(
  secretaries: readonly SecretarySummary[],
  curSec: string,
  identityByValue: ReadonlyMap<string, IdentityOption>,
): SelectOptionItem[] {
  const secDesc = (s: SecretarySummary) => {
    const refKey = s.identity ? `identity:${s.identity}` : s.harness ? `harness:${s.harness}` : "";
    const idObj = refKey ? identityByValue.get(refKey) : undefined;
    return [
      idObj?.name || s.identity || s.harness || "未配身份",
      idObj?.model,
      !s.configured ? "未配身份" : !s.enabled ? "已停用" : "已启用",
    ].filter(Boolean).join(" · ");
  };
  const opts: SelectOptionItem[] = [
    { value: "", label: "暂不指定秘书（全员空闲超时直接提醒您）" },
    ...secretaries.map((s) => ({ value: s.id, label: s.name, description: secDesc(s) })),
  ];
  if (curSec && !secretaries.some((s) => s.id === curSec)) {
    opts.push({ value: curSec, label: "原绑定秘书（已不存在，请重新选择）" });
  }
  return opts;
}

export function buildPatrolTargetSelectOptions(
  enabledMemberOptions: readonly SelectOptionItem[],
  members: readonly MemberDraft[],
  patrolMemberId: string,
  identityByValue: ReadonlyMap<string, IdentityOption>,
): SelectOptionItem[] {
  const options: SelectOptionItem[] = [{ value: "", label: "跟随现任负责人（默认）" }, ...enabledMemberOptions];
  const assigned = patrolMemberId && members.find((m) => m.disabled && m.id.trim() === patrolMemberId);
  if (assigned) {
    const assignedLabel = memberDraftDisplayName(assigned, identityByValue, patrolMemberId);
    options.push({ value: patrolMemberId, label: `${assignedLabel} (${patrolMemberId})（已停用 · 当前由负责人代班）` });
  }
  return options;
}

export function buildPatrolTargetNoticeText(
  isCreate: boolean,
  collab: GroupCollabSlice,
  enabledMemberOptions: readonly SelectOptionItem[],
  statuses: ReadonlyMap<string, MemberStatusItem> | undefined,
  effectiveLeadId: string,
): string | null {
  if (isCreate || !collab.patrolEnabled || enabledMemberOptions.length <= 1 || !statuses) return null;
  const targetId = collab.patrolMemberId && enabledMemberOptions.some((o) => o.value === collab.patrolMemberId) ? collab.patrolMemberId : effectiveLeadId;
  const state = statuses.get(targetId)?.status.state;
  if (state === "stopped") return "持续巡检已开启 · 目标待命中（不会自动冷启动，请先启动该成员会话）";
  if (state === "error" || state === "exited" || state === "unknown") return "持续巡检已开启 · 目标异常（请检查或重启该成员会话）";
  return null;
}

export function buildIdleWatchMemberItems(
  members: readonly MemberDraft[],
  identityByValue: ReadonlyMap<string, IdentityOption>,
  effectiveLeadId: string,
): IdleWatchMemberItem[] {
  return members
    .filter((m) => m.id.trim().length > 0)
    .map((m) => {
      const memberId = m.id.trim();
      return {
        id: memberId,
        label: memberDraftDisplayName(m, identityByValue, memberId),
        role: m.role.trim() || undefined,
        disabled: m.disabled === true,
        isLead: memberId === effectiveLeadId,
      };
    });
}

export function SkillGuardBanner({
  guard,
  scope,
  onQuickRemove,
}: {
  guard: { summary: string; canQuickRemove: boolean; hasRemovableShared: boolean; hasCombo: boolean } | null;
  scope: "members" | "collab";
  onQuickRemove: () => void;
}) {
  useUiLocale();
  if (!guard) return null;
  const actionAvailable = scope === "collab" ? guard.hasRemovableShared : guard.canQuickRemove;
  const actionDetail = !actionAvailable
    ? t("written.skillGuard.manualOnly", "含 Skill 的组合或身份绑定需手动调整（不影响保存）。")
    : scope === "collab"
      ? t("written.skillGuard.canRemoveSharedOnly", "可一键移除共享层的独立不兼容 Skill，其余组合或岗位绑定需手动调整（不影响保存）。")
      : guard.hasCombo
        ? t("written.skillGuard.canRemoveWithCombo", "可一键移除独立 Skill，但含 Skill 的组合或身份绑定需手动调整（不影响保存）。")
        : t("written.skillGuard.canRemoveOnly", "可一键移除独立的共享与岗位不兼容 Skill（不影响保存）。");
  const btnText =
    scope === "collab"
      ? t("written.skillGuard.btnRemoveShared", "移除共享独立 Skill")
      : t("written.skillGuard.btnRemoveStandalone", "移除独立不兼容 Skill");
  return (
    <div className="iw-adapter-guard" role="status">
      <div className="iw-adapter-guard-head">
        <div className="iw-adapter-guard-copy">
          <Icon name="alert" />
          <span>
            {t("written.skillGuard.prefix", "当前 AI 引擎不支持直接挂载 Skill（启动该席位时可能受阻）：{summary}。", { summary: guard.summary })}
            {actionDetail}
          </span>
        </div>
        {actionAvailable && <Button size="small" variant="quiet" onClick={onQuickRemove}>{btnText}</Button>}
      </div>
    </div>
  );
}

export interface CollabFieldErrors {
  idleLeadError?: string;
  idleEscalateError?: string;
  laneRepeatError?: string;
  laneNameErrors: Map<string, string>;
  patrolIntervalError?: string;
  sessionRotateMbError?: string;
  fallbackMaxWaitError?: string;
}

export function computeCollabFieldErrors(slice: GroupCollabSlice, submitted: boolean): CollabFieldErrors {
  const laneNameErrors = new Map<string, string>();
  const fallbackMaxWaitError = !parseGroupFallbackInput(slice.fallbackMaxWaitHours, slice.fallbackMode).ok
    ? t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为 0～720 之间的数字（0 表示遇阻断耗尽立即降级）。")
    : undefined;
  if (!submitted) {
    return { laneNameErrors, fallbackMaxWaitError };
  }
  const idleMinNum = Number.parseInt(slice.idleMinutes, 10);
  const escalateMinNum = Number.parseInt(slice.escalateMinutes, 10);
  const idleLeadError =
    slice.idleEnabled && (!Number.isSafeInteger(idleMinNum) || idleMinNum < 1 || idleMinNum > 1440)
      ? t("written.groups.err.idleMin", "空闲提醒负责人间隔需为 1～1440 分钟。")
      : undefined;
  const idleEscalateError =
    slice.idleEnabled &&
    !idleLeadError &&
    (!Number.isSafeInteger(escalateMinNum) || escalateMinNum <= idleMinNum || escalateMinNum > 1440)
      ? t("written.groups.err.escalateMin", "转交提醒时间需大于提醒负责人间隔（且 ≤ 1440 分钟）。")
      : undefined;
  const rawLaneRepeat = slice.laneRepeatMinutes.trim();
  const laneRepeatNum = Number.parseInt(rawLaneRepeat, 10);
  const laneRepeatError =
    rawLaneRepeat !== "" &&
    (!/^\d+$/.test(rawLaneRepeat) || !Number.isSafeInteger(laneRepeatNum) || laneRepeatNum < 0 || laneRepeatNum > 1440)
      ? t("written.groups.err.laneRepeat", "角色组复提醒间隔需为 0～1440 的整数（0 关闭，留空同首报间隔）。")
      : undefined;
  for (let i = 0; i < slice.idleLanes.length; i += 1) {
    const raw = slice.idleLanes[i];
    const laneName = raw.name.replace(/[\r\n]+/g, " ").trim();
    if (!laneName) {
      if (slice.idleEnabled && slice.idleMode === "lanes") {
        laneNameErrors.set(
          raw.key,
          t("written.groups.err.laneNameRequired", "请为第 {index} 个角色组填写名称。", { index: i + 1 }),
        );
      }
    } else if (Array.from(laneName).length > 60) {
      laneNameErrors.set(
        raw.key,
        t("written.groups.err.laneNameTooLong", "角色组「{prefix}…」名称需在 60 字以内。", {
          prefix: laneName.slice(0, 12),
        }),
      );
    }
  }
  const patrolMinNum = Number.parseInt(slice.patrolInterval, 10);
  const patrolIntervalError =
    slice.patrolEnabled && (!Number.isSafeInteger(patrolMinNum) || patrolMinNum < 1 || patrolMinNum > 60)
      ? t("written.groups.err.patrolInterval", "持续巡检间隔需为 1～60 分钟。")
      : undefined;
  const rawRotateMb = slice.sessionRotationMb.trim();
  const rotateMbNum = Number.parseInt(rawRotateMb, 10);
  const sessionRotateMbError =
    rawRotateMb !== "" &&
    (!/^\d+$/.test(rawRotateMb) || !Number.isSafeInteger(rotateMbNum) || rotateMbNum < 0 || rotateMbNum > 1024)
      ? t("written.groups.err.sessionRotateMb", "单次会话记录上限需为 0～1024 的整数（0 表示关闭）。")
      : undefined;
  return {
    idleLeadError,
    idleEscalateError,
    laneRepeatError,
    laneNameErrors,
    patrolIntervalError,
    sessionRotateMbError,
    fallbackMaxWaitError,
  };
}

export interface GroupCollabPrimaryFieldsProps {
  collab: GroupCollabSlice;
  toolsCatalog?: ToolCatalog;
  catalogLoading: boolean;
  defaultRules: string;
  skillGuardBanner?: ReactNode;
  onPatchCollab: (patch: Partial<GroupCollabSlice>) => void;
}

export function GroupCollabPrimaryFields({
  collab,
  toolsCatalog,
  catalogLoading,
  defaultRules,
  skillGuardBanner,
  onPatchCollab,
}: GroupCollabPrimaryFieldsProps) {
  useUiLocale();
  return (
    <>
      <ToolSelectionField
        label={t("written.groups.field.sharedToolsShort", "全组共享工具")}
        helpTip={
          <HelpTip
            fieldLabel={t("written.groups.field.sharedToolsShort", "全组共享工具")}
            content={t(
              "written.tip.group.sharedTools",
              "自动注入全组成员会话；若混用不支持 Skill/MCP 的引擎，请改配到对应成员岗位层。",
            )}
          />
        }
        toolsCatalog={toolsCatalog}
        loading={catalogLoading}
        value={collab.sharedTools}
        onChange={(sharedTools) => onPatchCollab({ sharedTools })}
      />

      {skillGuardBanner}

      <div className="written-rules-field">
        <div className="written-rules-head">
          <label className="sp-label" htmlFor="grp-rules">
            {t("written.groups.field.rulesShort", "本组规矩")}
            <AiContextIndicator
              tooltip={t("written.aiTip.groupRules", "本组规矩会原样注入每位成员的系统提示词末尾")}
            />
          </label>
          <div className="written-rules-actions">
            {defaultRules && (
              <Button size="small" variant="quiet" onClick={() => onPatchCollab({ rules: defaultRules })}>
                {t("written.action.resetDefault", "恢复默认")}
              </Button>
            )}
            {collab.rules && (
              <Button size="small" variant="quiet" onClick={() => onPatchCollab({ rules: "" })}>
                {t("written.action.clear", "清空")}
              </Button>
            )}
          </div>
        </div>
        <textarea
          id="grp-rules"
          className="sp-textarea"
          rows={5}
          value={collab.rules}
          placeholder={t("written.groups.field.rulesPh", "填写协作流程、仓库边界、交付与验收约定…")}
          onChange={(e) => onPatchCollab({ rules: e.target.value })}
        />
      </div>
    </>
  );
}

export interface GroupCollabAdvancedFieldsProps {
  collab: GroupCollabSlice;
  isSingleEnabled: boolean;
  idleWatchMembers: IdleWatchMemberItem[];
  patrolTargetOptions: readonly SelectOptionItem[];
  patrolTargetNotice: string | null;
  fieldErrors: CollabFieldErrors;
  onPatchCollab: (patch: Partial<GroupCollabSlice>) => void;
}

export function GroupCollabAdvancedFields({
  collab,
  isSingleEnabled,
  idleWatchMembers,
  patrolTargetOptions,
  patrolTargetNotice,
  fieldErrors,
  onPatchCollab,
}: GroupCollabAdvancedFieldsProps) {
  useUiLocale();
  const patrolHasInvalidValue =
    collab.patrolEnabled && Boolean(computeCollabFieldErrors(collab, true).patrolIntervalError);
  const showPatrolBlock = !isSingleEnabled || patrolHasInvalidValue || Boolean(fieldErrors.patrolIntervalError);
  return (
    <>
      <IdleWatchSection
        enabled={collab.idleEnabled}
        mode={collab.idleMode}
        leadMinutes={collab.idleMinutes}
        escalateMinutes={collab.escalateMinutes}
        laneRepeatMinutes={collab.laneRepeatMinutes}
        lanes={collab.idleLanes}
        members={idleWatchMembers}
        leadMinutesError={fieldErrors.idleLeadError}
        escalateMinutesError={fieldErrors.idleEscalateError}
        laneRepeatError={fieldErrors.laneRepeatError}
        laneNameErrors={fieldErrors.laneNameErrors}
        onEnabledChange={(idleEnabled) => onPatchCollab({ idleEnabled })}
        onModeChange={(idleMode) => onPatchCollab({ idleMode })}
        onLeadMinutesChange={(idleMinutes) => onPatchCollab({ idleMinutes })}
        onEscalateMinutesChange={(escalateMinutes) => onPatchCollab({ escalateMinutes })}
        onLaneRepeatMinutesChange={(laneRepeatMinutes) => onPatchCollab({ laneRepeatMinutes })}
        onLanesChange={(idleLanes) => onPatchCollab({ idleLanes })}
      />

      {showPatrolBlock && (
        <>
          <div className="written-toggle-row">
            <label className="written-checkbox-field">
              <input
                type="checkbox"
                checked={collab.patrolEnabled}
                onChange={(e) => onPatchCollab({ patrolEnabled: e.target.checked })}
              />
              <span>{t("written.groups.field.patrolToggleShort", "启用持续巡检")}</span>
            </label>
            <HelpTip
              fieldLabel={t("written.groups.field.patrolToggleShort", "启用持续巡检")}
              content={t(
                "written.tip.group.patrol",
                "有新消息或状态变化时防抖通知，静默期间按间隔自动唤醒巡检。",
              )}
            />
          </div>

          {collab.patrolEnabled && (
            <>
              <div className="sp-form-row written-patrol-row">
                <Field
                  label={t("written.groups.field.patrolInterval", "巡检间隔（分钟）")}
                  htmlFor="grp-patrol-min"
                  reserveMessageSlot
                  error={fieldErrors.patrolIntervalError}
                >
                  <input
                    id="grp-patrol-min"
                    type="number"
                    min={1}
                    max={60}
                    aria-invalid={fieldErrors.patrolIntervalError ? "true" : undefined}
                    className="sp-input"
                    value={collab.patrolInterval}
                    onChange={(e) => onPatchCollab({ patrolInterval: e.target.value })}
                  />
                </Field>
                {!isSingleEnabled && (
                  <Field
                    label={t("written.groups.field.patrolTarget", "巡检目标席位")}
                    htmlFor="grp-patrol-target"
                    reserveMessageSlot
                  >
                    <Select
                      id="grp-patrol-target"
                      options={patrolTargetOptions}
                      value={
                        patrolTargetOptions.some((o) => o.value === collab.patrolMemberId)
                          ? collab.patrolMemberId
                          : ""
                      }
                      onChange={(patrolMemberId) => onPatchCollab({ patrolMemberId })}
                    />
                  </Field>
                )}
              </div>
              {patrolTargetNotice && <Notice tone="warn" text={patrolTargetNotice} />}
            </>
          )}
        </>
      )}

      <Field
        label={t("written.groups.field.sessionRotateMbShort", "会话记录上限 (MB)")}
        helpTip={
          <HelpTip
            fieldLabel={t("written.groups.field.sessionRotateMbShort", "会话记录上限 (MB)")}
            content={t(
              "written.tip.group.sessionRotate",
              "单成员会话记录超限时自动交接并开启新会话；默认 20 MB，填 0 关闭（1–1024）。",
            )}
          />
        }
        htmlFor="grp-session-rotate-mb"
        reserveMessageSlot
        error={fieldErrors.sessionRotateMbError}
      >
        <input
          id="grp-session-rotate-mb"
          type="number"
          min={0}
          max={1024}
          aria-invalid={fieldErrors.sessionRotateMbError ? "true" : undefined}
          className="sp-input iw-num-input"
          placeholder="20"
          value={collab.sessionRotationMb}
          onChange={(e) => onPatchCollab({ sessionRotationMb: e.target.value })}
        />
      </Field>

      <GroupFallbackPolicySection
        idPrefix="grp"
        maxWaitHours={collab.fallbackMaxWaitHours}
        mode={collab.fallbackMode}
        maxWaitError={fieldErrors.fallbackMaxWaitError}
        onMaxWaitHoursChange={(fallbackMaxWaitHours) => onPatchCollab({ fallbackMaxWaitHours })}
        onModeChange={(fallbackMode) => onPatchCollab({ fallbackMode })}
      />

      <BuiltinMcpCard scope="member" />
    </>
  );
}

export interface GroupCollabPolicySectionProps {
  collab: GroupCollabSlice;
  collabDirty: boolean;
  collabAdvDirty?: boolean;
  isSingleEnabled: boolean;
  toolsCatalog?: ToolCatalog;
  catalogLoading: boolean;
  defaultRules: string;
  idleWatchMembers: IdleWatchMemberItem[];
  patrolTargetOptions: readonly SelectOptionItem[];
  patrolTargetNotice: string | null;
  fieldErrors: CollabFieldErrors;
  skillGuardBanner?: ReactNode;
  onPatchCollab: (patch: Partial<GroupCollabSlice>) => void;
}

export function GroupCollabPolicySection({
  collab,
  collabDirty,
  collabAdvDirty = false,
  isSingleEnabled,
  toolsCatalog,
  catalogLoading,
  defaultRules,
  idleWatchMembers,
  patrolTargetOptions,
  patrolTargetNotice,
  fieldErrors,
  skillGuardBanner,
  onPatchCollab,
}: GroupCollabPolicySectionProps) {
  useUiLocale();
  const advSummary = buildCollabAdvancedSummary(collab, { includePrimary: false, isSingleEnabled });
  const hasAdvError = Boolean(
    fieldErrors.idleLeadError ||
      fieldErrors.idleEscalateError ||
      fieldErrors.laneRepeatError ||
      fieldErrors.laneNameErrors.size > 0 ||
      fieldErrors.patrolIntervalError ||
      fieldErrors.sessionRotateMbError ||
      fieldErrors.fallbackMaxWaitError,
  );

  return (
    <>
      <ConfigSectionCard
        title={t("written.groups.secCollab.title", "共享工具、协作与规矩")}
        dirty={collabDirty}
      >
        <GroupCollabPrimaryFields
          collab={collab}
          toolsCatalog={toolsCatalog}
          catalogLoading={catalogLoading}
          defaultRules={defaultRules}
          skillGuardBanner={skillGuardBanner}
          onPatchCollab={onPatchCollab}
        />
      </ConfigSectionCard>

      <AdvancedSection
        id="grp-collab-advanced"
        title={t("written.adv.groupCollab", "巡检、日志轮转与故障降级")}
        summaryItems={advSummary}
        dirty={collabAdvDirty}
        hasError={hasAdvError}
      >
        <GroupCollabAdvancedFields
          collab={collab}
          isSingleEnabled={isSingleEnabled}
          idleWatchMembers={idleWatchMembers}
          patrolTargetOptions={patrolTargetOptions}
          patrolTargetNotice={patrolTargetNotice}
          fieldErrors={fieldErrors}
          onPatchCollab={onPatchCollab}
        />
      </AdvancedSection>
    </>
  );
}
