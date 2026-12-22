import { useEffect, useState, type MutableRefObject } from "react";
import type { SandboxFileScope } from "@hikoo-core/ai-law-contracts";
import {
  AdvancedSection,
  Button,
  ConfigSectionCard,
  Field,
  HelpTip,
  PaperSegmented,
  Select,
  useUiLocale,
  type PaperSegmentedOption,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { AvatarPickerField } from "./AvatarPickerField.js";
import { LeadDispatchOnlySwitch } from "./GroupMemberFields.js";
import { normalizeCoSecretaries, type GroupBasicSlice } from "./group-editor-draft.js";
import { buildBasicGovernanceSummary } from "./group-editor-model.js";
import { t } from "./i18n.js";
import { Icon, type GroupSummary, type IdentityOption, type SecretarySummary, type WorkspaceItem } from "./types.js";

export function buildSecretarySelectOptions(
  secretaries: readonly SecretarySummary[],
  curSec: string,
  identityByValue: ReadonlyMap<string, IdentityOption>,
): SelectOptionItem[] {
  const unconfiguredLabel = t("written.groups.coSec.unconfigured", "未配身份");
  const disabledLabel = t("written.groups.coSec.disabled", "已停用");
  const enabledLabel = t("written.sec.status.enabled", "已启用");
  const secDesc = (s: SecretarySummary) => {
    const refKey = s.identity ? `identity:${s.identity}` : s.harness ? `harness:${s.harness}` : "";
    const idObj = refKey ? identityByValue.get(refKey) : undefined;
    return [
      idObj?.name || s.identity || s.harness || unconfiguredLabel,
      idObj?.model,
      !s.configured ? unconfiguredLabel : !s.enabled ? disabledLabel : enabledLabel,
    ].filter(Boolean).join(" · ");
  };
  const opts: SelectOptionItem[] = [
    { value: "", label: t("written.groups.secOpt.none", "暂不指定秘书（全员空闲超时直接提醒您）") },
    ...secretaries.map((s) => ({ value: s.id, label: s.name, description: secDesc(s) })),
  ];
  if (curSec && !secretaries.some((s) => s.id === curSec)) {
    opts.push({ value: curSec, label: t("written.groups.secOpt.missing", "原绑定秘书（已不存在，请重新选择）") });
  }
  return opts;
}
import {
  AvatarBadge,
  recordRecentWorkspace,
  WorkspaceSelect,
  type WorkspaceOption,
  type WorkspaceQuickCreateInput,
  type WorkspaceSelectHandle,
} from "./v21-widgets.js";

export interface GroupGovernanceFieldsProps {
  basic: GroupBasicSlice;
  showLifecycle?: boolean;
  isSingleEnabled: boolean;
  lifecycleOptions: readonly SelectOptionItem[];
  secretaryOptions: readonly SelectOptionItem[];
  secretaries: readonly SecretarySummary[];
  identityByValue: ReadonlyMap<string, IdentityOption>;
  catalogLoading: boolean;
  onPatchBasic: (patch: Partial<GroupBasicSlice>) => void;
  onSetBasic: (updater: GroupBasicSlice | ((prev: GroupBasicSlice) => GroupBasicSlice)) => void;
}

export function GroupGovernanceFields({
  basic,
  showLifecycle = false,
  isSingleEnabled,
  lifecycleOptions,
  secretaryOptions,
  secretaries,
  identityByValue,
  catalogLoading,
  onPatchBasic,
  onSetBasic,
}: GroupGovernanceFieldsProps) {
  useUiLocale();
  const primaryId = basic.secretaryId.trim();
  const availableCo = secretaries.filter((s) => s.id !== primaryId);
  const knownIds = new Set(secretaries.map((s) => s.id));
  const missingCo = basic.coSecretaryIds.filter((id) => id !== primaryId && !knownIds.has(id));
  const selectedSet = new Set(basic.coSecretaryIds);

  const toggleCoSecretary = (secId: string) => {
    onSetBasic((prev) => {
      const next = prev.coSecretaryIds.includes(secId)
        ? prev.coSecretaryIds.filter((id) => id !== secId)
        : [...prev.coSecretaryIds, secId];
      return { ...prev, coSecretaryIds: normalizeCoSecretaries(next, prev.secretaryId) };
    });
  };

  return (
    <>
      {showLifecycle && (
        <Field label={t("written.groups.field.status", "项目状态")} htmlFor="grp-lifecycle">
          <Select
            id="grp-lifecycle"
            options={lifecycleOptions}
            value={basic.lifecycle}
            onChange={(val) => onPatchBasic({ lifecycle: val as "active" | "paused" | "completed" })}
          />
        </Field>
      )}

      <Field
        label={t("written.groups.field.primarySecShort", "主秘书")}
        helpTip={
          <HelpTip
            fieldLabel={t("written.groups.field.primarySecShort", "主秘书")}
            content={t("written.tip.group.primarySecretary", "唯一主秘书独占定时巡检、全员空闲超时升级与调整本组秘书名单权限。")}
          />
        }
        htmlFor="grp-secretary"
      >
        <Select
          id="grp-secretary"
          options={secretaryOptions}
          value={basic.secretaryId}
          onChange={(val) =>
            onSetBasic((prev) => ({
              ...prev,
              secretaryId: val,
              coSecretaryIds: val.trim() ? normalizeCoSecretaries(prev.coSecretaryIds, val) : [],
            }))
          }
        />
      </Field>

      <Field
        label={t("written.groups.field.coSecretariesShort", "协管副秘书")}
        helpTip={
          <HelpTip
            fieldLabel={t("written.groups.field.coSecretariesShort", "协管副秘书")}
            content={t("written.tip.group.coSecretaries", "副秘书可阅读、发消息、管理成员与审批；回复精准回推该副秘书，但不重复巡检或改秘书名单。")}
          />
        }
      >
        <div className="written-co-sec-wrap" data-co-secretaries-section="">
          {!primaryId && missingCo.length === 0 && basic.coSecretaryIds.length === 0 ? (
            <p className="written-co-sec-empty">{t("written.groups.coSec.requirePrimaryFirst", "请先在上方指定主秘书，再按需增配协管副秘书。")}</p>
          ) : availableCo.length === 0 && missingCo.length === 0 ? (
            <p className="written-co-sec-empty" role={catalogLoading ? "status" : undefined} aria-busy={catalogLoading || undefined}>
              {catalogLoading
                ? t("written.groups.coSec.loading", "正在读取秘书列表…")
                : secretaries.length <= 1
                  ? t("written.groups.coSec.emptyOnlyOne", "当前暂无其他可协管秘书。")
                  : t("written.groups.coSec.emptyNone", "暂无可选协管副秘书。")}
            </p>
          ) : (
            <div className="written-co-sec-grid" role="group" aria-label={t("written.groups.field.coSecretariesShort", "协管副秘书")}>
              {availableCo.map((sec) => {
                const checked = selectedSet.has(sec.id);
                const stateTag = !sec.configured ? t("written.groups.coSec.unconfigured", "未配身份") : !sec.enabled ? t("written.groups.coSec.disabled", "已停用") : null;
                const coRef = sec.identity ? `identity:${sec.identity}` : sec.harness ? `harness:${sec.harness}` : "";
                const coIdentity = coRef ? identityByValue.get(coRef) : undefined;
                const coSub = [coIdentity?.name || sec.identity || sec.harness || t("written.groups.coSec.unconfigured", "未配身份"), coIdentity?.model].filter(Boolean).join(" · ");
                return (
                  <label key={sec.id} className={`written-co-sec-item${checked ? " is-checked" : ""}`} data-co-secretary-id={sec.id} title={`${sec.name} · ${coSub}`}>
                    <input type="checkbox" className="written-co-sec-check" checked={checked} onChange={() => toggleCoSecretary(sec.id)} />
                    <span className="written-co-sec-copy">
                      <span className="written-co-sec-name">{sec.name}</span>
                      <span className="written-co-sec-id">{coSub}</span>
                    </span>
                    {stateTag && <span className="written-co-sec-tag">{stateTag}</span>}
                  </label>
                );
              })}
              {missingCo.map((id) => (
                <label key={id} className="written-co-sec-item is-checked is-missing" data-co-secretary-id={id} title={id}>
                  <input type="checkbox" className="written-co-sec-check" checked onChange={() => toggleCoSecretary(id)} />
                  <span className="written-co-sec-copy">
                    <span className="written-co-sec-name">{t("written.groups.coSec.missingName", "已移除秘书")}</span>
                    <span className="written-co-sec-id">{t("written.groups.coSec.missing", "已不存在，取消勾选可清理")}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
      </Field>

      <div className="written-lead-control-box">
        <div className={`written-lead-control-tile${basic.leadFullControl ? " is-on" : ""}`} data-lead-full-control={basic.leadFullControl ? "true" : "false"}>
          <label className="written-lead-control-label" htmlFor="grp-lead-full-control">
            <span className="wsc-perm-switch">
              <input id="grp-lead-full-control" type="checkbox" role="switch" className="wsc-perm-switch-input" checked={basic.leadFullControl} onChange={(e) => onPatchBasic({ leadFullControl: e.target.checked })} />
              <span className="wsc-perm-switch-track" aria-hidden="true"><span className="wsc-perm-switch-thumb" /></span>
            </span>
            <span className="written-lead-control-copy">
              <span className="written-lead-control-title">
                {t("written.groups.leadControl.title", "允许负责人管理整组配置")}
              </span>
            </span>
          </label>
          <HelpTip
            fieldLabel={t("written.groups.leadControl.title", "允许负责人管理整组配置")}
            content={t("written.tip.group.leadFullControl", "开启后负责人可通过 MCP 改组名、规矩、工具、巡检与成员启停；不可停删自身或改本开关。")}
          />
        </div>

        {!isSingleEnabled && (
          <LeadDispatchOnlySwitch id="grp-lead-dispatch-only" checked={basic.leadDispatchOnly} onChange={(leadDispatchOnly) => onPatchBasic({ leadDispatchOnly })} />
        )}

        <div className={`written-lead-control-tile${basic.allowNonLeadSecretaryContact ? " is-on" : ""}`} data-allow-non-lead-secretary-contact={basic.allowNonLeadSecretaryContact ? "true" : "false"}>
          <label className="written-lead-control-label" htmlFor="grp-allow-non-lead-secretary-contact">
            <span className="wsc-perm-switch">
              <input id="grp-allow-non-lead-secretary-contact" type="checkbox" role="switch" className="wsc-perm-switch-input" checked={basic.allowNonLeadSecretaryContact} onChange={(e) => onPatchBasic({ allowNonLeadSecretaryContact: e.target.checked })} />
              <span className="wsc-perm-switch-track" aria-hidden="true"><span className="wsc-perm-switch-thumb" /></span>
            </span>
            <span className="written-lead-control-copy">
              <span className="written-lead-control-title">
                {t("written.groups.allowNonLeadSecretaryContact.title", "允许普通成员联系秘书")}
              </span>
            </span>
          </label>
          <HelpTip
            fieldLabel={t("written.groups.allowNonLeadSecretaryContact.title", "允许普通成员联系秘书")}
            content={t("written.tip.group.allowNonLeadSecretary", "默认仅负责人可 @ 唤醒或抄送秘书；开启后普通成员也可在群内直联本组秘书。")}
          />
        </div>
      </div>
    </>
  );
}

export interface GroupBasicGovernanceSectionProps extends Omit<GroupGovernanceFieldsProps, "showLifecycle"> {
  entityKey: string | null;
  isCreate: boolean;
  editing: GroupSummary | null;
  basicDirty: boolean;
  govDirty?: boolean;
  basicSubmitAttempted: boolean;
  workspaceChoice: string;
  workspaceSelectRef: MutableRefObject<WorkspaceSelectHandle | null>;
  availableWorkspaceOptions: readonly WorkspaceOption[];
  allWorkspaceOptions: readonly WorkspaceOption[];
  workspaces: readonly WorkspaceItem[];
  relayWorkspaceIds: ReadonlySet<string>;
  prefillCreateRoot: string;
  openCreateSeq: number;
  enabledMemberOptions: readonly SelectOptionItem[];
  effectiveLeadId: string;
  hasBridge: boolean;
  onWorkspaceChoiceChange: (nextId: string) => void;
  createFileScope?: SandboxFileScope;
  onCreateFileScopeChange?: (scope: SandboxFileScope) => void;
  onQuickCreateWorkspace?: (input: WorkspaceQuickCreateInput) => Promise<WorkspaceOption>;
  onUnarchiveWorkspace?: (workspaceId: string) => Promise<void>;
  onOpenWorkspace?: (workspaceId: string) => void;
  onLeadChange: (nextLeadId: string) => void;
  onAvatarBusyChange: (busy: boolean) => void;
}

export function GroupBasicGovernanceSection(props: GroupBasicGovernanceSectionProps) {
  useUiLocale();
  const {
    entityKey, isCreate, editing, basic, basicDirty, govDirty = false, basicSubmitAttempted,
    workspaceChoice, workspaceSelectRef, availableWorkspaceOptions, allWorkspaceOptions,
    workspaces, relayWorkspaceIds, prefillCreateRoot, openCreateSeq, catalogLoading,
    isSingleEnabled, enabledMemberOptions, effectiveLeadId, lifecycleOptions,
    secretaryOptions, secretaries, identityByValue, hasBridge,
    onWorkspaceChoiceChange, createFileScope = "workspace", onCreateFileScopeChange,
    onQuickCreateWorkspace, onUnarchiveWorkspace,
    onOpenWorkspace, onLeadChange, onPatchBasic, onSetBasic, onAvatarBusyChange,
  } = props;

  const [avatarOpen, setAvatarOpen] = useState(false);
  const [avatarMounted, setAvatarMounted] = useState(false);
  const [avatarBusyLocal, setAvatarBusyLocal] = useState(false);

  useEffect(() => {
    setAvatarOpen(false);
    setAvatarMounted(false);
    setAvatarBusyLocal(false);
  }, [entityKey]);

  const showAvatarEditor = avatarOpen || avatarBusyLocal;
  const keepAvatarMounted = avatarMounted || showAvatarEditor;
  const handleAvatarBusyChange = (busy: boolean) => {
    setAvatarBusyLocal(busy);
    onAvatarBusyChange(busy);
  };
  const fallbackName = basic.groupName.trim() || t("written.groups.new", "新建项目组");
  const avatarPreviewSrc = basic.avatar.trim() || undefined;
  const editGovSummary = buildBasicGovernanceSummary(basic, { includeLifecycle: false, isSingleEnabled });

  return (
    <>
      <ConfigSectionCard title={t("written.groups.secBasic.title", "基本信息与归属")} dirty={!isCreate && basicDirty} tone={isCreate ? "highlight" : "default"}>
        {isCreate ? (
          <Field
            label={t("written.groups.field.workspaceSelect", "所属工作区")}
            required
            htmlFor="grp-ws-select"
            reserveMessageSlot
            error={
              basicSubmitAttempted && !workspaceChoice && !workspaceSelectRef.current?.isCreateOpen()
                ? t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。")
                : undefined
            }
          >
            <WorkspaceSelect
              id="grp-ws-select"
              actionRef={workspaceSelectRef}
              loading={catalogLoading && availableWorkspaceOptions.length === 0}
              loadingText={t("written.groups.wsLoading", "正在读取工作区…")}
              options={[...availableWorkspaceOptions]}
              allWorkspaces={[...allWorkspaceOptions]}
              value={workspaceChoice}
              placeholder={
                catalogLoading && availableWorkspaceOptions.length === 0
                  ? t("written.groups.wsPlaceholderLoading", "正在读取工作区…")
                  : availableWorkspaceOptions.length === 0
                    ? t("written.groups.wsPlaceholderEmpty", "暂无可用工作区，可快速新建…")
                    : t("written.groups.wsPlaceholder", "选择工作区或新建…")
              }
              emptyHint={
                allWorkspaceOptions.length > 0
                  ? t("written.groups.wsEmptyAllBound", "已有工作区均已绑定，请新建其他工作区。")
                  : t("written.groups.wsEmptyNone", "输入名称即可快速新建工作区。")
              }
              onChange={(nextId) => {
                onWorkspaceChoiceChange(nextId);
                if (nextId) recordRecentWorkspace(nextId);
              }}
              onCreateWorkspace={hasBridge ? onQuickCreateWorkspace : undefined}
              onUnarchiveWorkspace={hasBridge ? onUnarchiveWorkspace : undefined}
              initialCreateRootPath={prefillCreateRoot || undefined}
              openCreateSeq={openCreateSeq}
              duplicateUnavailableHint={(existing) =>
                relayWorkspaceIds.has(existing.id)
                  ? t("written.groups.wsDuplicateRelay", "工作区「{name}」已用于接力工作台，请改选其他目录。", { name: existing.name })
                  : t("written.groups.wsDuplicateBound", "工作区「{name}」已绑定现有项目组，请改选其他目录。", { name: existing.name })
              }
            />
          </Field>
        ) : (
          editing && (
            <div className="written-workspace-jump-card">
              <div className="written-workspace-jump-info">
                <span className="written-workspace-jump-label">{t("written.groups.field.workspace", "关联工作区")}</span>
                <span className="written-workspace-jump-id sp-selectable" title={editing.workspaceId}>
                  {workspaces.find((w) => w.id === editing.workspaceId)?.name || editing.name}
                </span>
                <span className="written-workspace-jump-path sp-selectable" title={editing.rootPath}>{editing.rootPath}</span>
              </div>
              {onOpenWorkspace && (
                <Button size="small" variant="quiet" onClick={() => onOpenWorkspace(editing.workspaceId)}>
                  <Icon name="folder" />
                  <span>{t("written.groups.field.openLibraryShort", "管理工作区 ↗")}</span>
                </Button>
              )}
            </div>
          )
        )}

        {isCreate && onCreateFileScopeChange && (
          <Field
            label={t("written.groups.field.fileScope", "文件访问范围")}
            htmlFor="grp-create-file-scope-workspace"
            helpTip={
              <HelpTip
                fieldLabel={t("written.groups.field.fileScope", "文件访问范围")}
                content={t(
                  "written.groups.field.fileScopeHint",
                  "默认仅限当前工作区及内部 worktree；如需跨目录或整机读写可在此直接放开，创建后也可在工作区页或一键审批卡调整。",
                )}
              />
            }
          >
            <PaperSegmented<SandboxFileScope>
              idPrefix="grp-create-file-scope"
              fullWidth
              overflow="wrap"
              ariaLabel={t("written.groups.field.fileScope", "文件访问范围")}
              options={
                [
                  { value: "workspace", label: t("written.groups.fileScope.workspace", "仅当前工作区（默认）") },
                  { value: "workspace-plus", label: t("written.groups.fileScope.workspacePlus", "工作区 + 指定目录") },
                  { value: "full-machine", label: t("written.groups.fileScope.fullMachine", "允许整机文件") },
                ] satisfies readonly PaperSegmentedOption<SandboxFileScope>[]
              }
              value={createFileScope}
              onChange={onCreateFileScopeChange}
            />
          </Field>
        )}

        <Field
          label={t("written.groups.field.name", "项目组名称")}
          required
          htmlFor="grp-name"
          reserveMessageSlot={1}
          error={basicSubmitAttempted && !basic.groupName.trim() ? t("written.groups.err.nameRequired", "请填写项目组名称。") : undefined}
        >
          <div className="written-name-avatar-row">
            <input
              id="grp-name"
              data-drawer-autofocus=""
              className="sp-input"
              aria-invalid={basicSubmitAttempted && !basic.groupName.trim() ? "true" : undefined}
              value={basic.groupName}
              placeholder={t("written.groups.field.namePh", "例如：核心研发组")}
              onChange={(e) => onPatchBasic({ groupName: e.target.value })}
            />
            <button
              type="button"
              className="written-inline-avatar-btn"
              disabled={avatarBusyLocal && showAvatarEditor}
              aria-expanded={showAvatarEditor}
              aria-label={t("written.groups.field.avatarToggle", "头像")}
              onClick={() => {
                if (avatarBusyLocal && showAvatarEditor) return;
                setAvatarMounted(true);
                setAvatarOpen((v) => !v);
              }}
            >
              <AvatarBadge src={avatarPreviewSrc} name={fallbackName} size="xs" tone="seal" />
              <span>{t("written.groups.field.avatarToggle", "头像")}</span>
            </button>
          </div>
          {keepAvatarMounted && (
            <div className="written-inline-avatar-panel" hidden={!showAvatarEditor}>
              <AvatarPickerField
                key={entityKey ?? "create"}
                inputId="grp-avatar"
                label={t("written.groups.field.avatarToggle", "头像")}
                hint=""
                value={basic.avatar}
                fallbackName={fallbackName}
                tone="seal"
                onChange={(nextAvatar) => onPatchBasic({ avatar: nextAvatar })}
                onBusyChange={handleAvatarBusyChange}
              />
            </div>
          )}
        </Field>

        {!isCreate ? (
          <div className="sp-form-row">
            {!isSingleEnabled ? (
              <Field label={t("written.groups.field.lead", "项目组负责人")} required htmlFor="grp-lead">
                <Select id="grp-lead" options={enabledMemberOptions} value={effectiveLeadId} onChange={onLeadChange} />
              </Field>
            ) : (
              <Field label={t("written.groups.field.lead", "项目组负责人")}>
                <span className="written-single-lead-hint">{enabledMemberOptions[0]?.label ?? ""}</span>
              </Field>
            )}
            <Field label={t("written.groups.field.status", "项目状态")} htmlFor="grp-lifecycle">
              <Select id="grp-lifecycle" options={lifecycleOptions} value={basic.lifecycle} onChange={(val) => onPatchBasic({ lifecycle: val as "active" | "paused" | "completed" })} />
            </Field>
          </div>
        ) : !isSingleEnabled ? (
          <Field label={t("written.groups.field.lead", "项目组负责人")} required htmlFor="grp-lead">
            <Select id="grp-lead" options={enabledMemberOptions} value={effectiveLeadId} onChange={onLeadChange} />
          </Field>
        ) : null}
      </ConfigSectionCard>

      {!isCreate && (
        <AdvancedSection id="grp-basic-advanced" title={t("written.adv.groupGovernance", "秘书委派与负责人权限")} summaryItems={editGovSummary} dirty={govDirty}>
          <GroupGovernanceFields
            basic={basic}
            showLifecycle={false}
            isSingleEnabled={isSingleEnabled}
            lifecycleOptions={lifecycleOptions}
            secretaryOptions={secretaryOptions}
            secretaries={secretaries}
            identityByValue={identityByValue}
            catalogLoading={catalogLoading}
            onPatchBasic={onPatchBasic}
            onSetBasic={onSetBasic}
          />
        </AdvancedSection>
      )}
    </>
  );
}
