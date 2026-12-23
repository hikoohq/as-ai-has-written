import { useEffect } from "react";
import {
  AdvancedSection,
  AiContextIndicator,
  Button,
  ConfirmDialog,
  Field,
  HelpTip,
  LightDialog,
  Notice,
  PaperSegmented,
  PermissionModeField,
  ResourceIdField,
  permissionModeBadgeLabel,
  targetLabel,
  useUiLocale,
  type AdvancedSummaryItem,
  type IdentitySelectProps,
} from "@hikoo-core/ai-weaver-ui/react";
import { AvatarPickerField } from "./AvatarPickerField.js";
import { EffectiveToolsSection } from "./EffectiveToolsSection.js";
import {
  LeadDispatchOnlySwitch,
  RESERVED_MEMBER_IDS_ALL,
  RESERVED_MEMBER_IDS_LEGACY,
  type MemberDraft,
} from "./GroupMemberFields.js";
import { IdentityEffectiveSummary } from "./IdentityEffectiveSummary.js";
import { MemberFallbackChainField } from "./MemberFallbackChainField.js";
import { t } from "./i18n.js";
import { resolveLocalIdentityTarget } from "./identity-jump.js";
import { formatMarketIdentityHintSummary, inspectMemberSeatSetup } from "./pending-setup.js";
import { normalizeFallbackIdentities, resolvePrimaryIdentityId } from "./member-fallback.js";
import {
  resolveEffectivePermissionMode,
  type AdapterCapabilitiesMap,
  type ExecutionPermissionMode,
  type IdentityOption,
  type MemberMemoryMode,
  type ToolCatalog,
  type ToolSelection,
} from "./types.js";
import { EmptyEngineScanBar, IdentitySelect, makeEmptyScanAction, useWrittenIdentityContext } from "./v21-widgets.js";

export interface MemberSeatModalState {
  mode: "edit" | "add";
  initial: MemberDraft;
  draft: MemberDraft;
  initialLeadDispatchOnly: boolean;
  leadDispatchOnly: boolean;
  conflictAckSig?: string;
}

export interface GroupMemberSeatModalProps {
  modal: MemberSeatModalState | null;
  members: readonly MemberDraft[];
  leadMemberId: string;
  showLeadDispatchOnly: boolean;
  portable: boolean;
  workspaceRoot?: string;
  identities: readonly IdentityOption[];
  identityByValue: ReadonlyMap<string, IdentityOption>;
  richIdentityOptions: IdentitySelectProps["options"];
  sharedTools: readonly ToolSelection[];
  toolsCatalog?: ToolCatalog;
  toolsLoading: boolean;
  adapterCapabilities?: AdapterCapabilitiesMap;
  directSave: boolean;
  modalBusy: boolean;
  modalSaving: boolean;
  saveBusy: boolean;
  modalSubmitAttempted: boolean;
  discardConfirmOpen: boolean;
  hasBridge: boolean;
  previewName: string;
  onPatchDraft: (patch: Partial<MemberDraft>) => void;
  onLeadDispatchOnlyChange: (next: boolean) => void;
  onAvatarBusyChange: (busy: boolean) => void;
  onRequestClose: () => void;
  onCloseImmediate: () => void;
  onCancelDiscard: () => void;
  onExited: () => void;
  onApply: () => void;
  onRequestRemove: (member: MemberDraft) => void;
  onOpenIdentityInPath: (identityId: string) => void;
  onScanForModal: () => void;
  onQuickDeriveForModal: () => void;
}

export function buildMemberAdvancedSummary(
  member: MemberDraft,
  displayedPerm: ExecutionPermissionMode,
  portable: boolean,
  leadDispatchOnly = false,
): AdvancedSummaryItem[] {
  const items: AdvancedSummaryItem[] = [];
  if (leadDispatchOnly) {
    items.push({ key: "dispatchOnly", label: t("written.adv.sum.dispatchOnly", "仅调度"), tone: "warn" });
  }
  if (displayedPerm !== "inherit") {
    items.push({ key: "perm", label: permissionModeBadgeLabel(displayedPerm), tone: displayedPerm === "full-access" ? "warn" : "active" });
  }
  if (member.fallbackIdentities.length > 0) {
    items.push({ key: "backups", label: t("written.adv.sum.backups", "替补 {count}席", { count: member.fallbackIdentities.length }) });
  }
  if (member.memoryMode === "stateless") {
    items.push({ key: "memory", label: t("written.adv.sum.stateless", "无记忆") });
  }
  if (member.tools.length > 0) {
    items.push({ key: "tools", label: t("written.adv.sum.tools", "工具 {count}", { count: member.tools.length }) });
  }
  if (!portable && member.cwd.trim()) {
    items.push({ key: "cwd", label: t("written.adv.sum.cwd", "专属目录") });
  }
  if (member.overrideAvatar?.trim()) {
    items.push({ key: "avatar", label: t("written.adv.sum.avatar", "自定头像") });
  }
  return items;
}

export function GroupMemberSeatModal(props: GroupMemberSeatModalProps) {
  useUiLocale();
  const { identityDetailsLoading, ensureIdentityDetails } = useWrittenIdentityContext();
  const {
    modal, members, leadMemberId, showLeadDispatchOnly, portable, workspaceRoot,
    identities, identityByValue, richIdentityOptions, sharedTools, toolsCatalog, toolsLoading,
    adapterCapabilities, directSave, modalBusy, modalSaving, saveBusy, modalSubmitAttempted,
    discardConfirmOpen, hasBridge, previewName, onPatchDraft, onLeadDispatchOnlyChange,
    onAvatarBusyChange, onRequestClose, onCloseImmediate, onCancelDiscard, onExited, onApply,
    onRequestRemove, onOpenIdentityInPath, onScanForModal, onQuickDeriveForModal,
  } = props;

  useEffect(() => {
    if (modal) void ensureIdentityDetails?.();
  }, [modal, ensureIdentityDetails]);

  const editingMember = modal?.draft ?? null;
  const seatSetup = editingMember ? inspectMemberSeatSetup(editingMember, identities) : { pending: false };
  const matchedIdentity = editingMember ? identityByValue.get(editingMember.identityRef) : undefined;
  const matchedTargetId = matchedIdentity?.targetId;
  const matchedAdapterCap = matchedTargetId ? adapterCapabilities?.[matchedTargetId] : undefined;
  const permCapability = matchedAdapterCap ? { permissionModes: matchedAdapterCap.permissionModes } : undefined;
  const engineDisplayName = matchedAdapterCap?.displayName?.trim() || (matchedTargetId ? targetLabel(matchedTargetId) : undefined);
  const legacyInheritedMode =
    !portable && editingMember && modal?.mode === "edit" && modal.initial.permissionMode === undefined && editingMember.permissionMode === undefined
      ? resolveEffectivePermissionMode(editingMember, identities)
      : undefined;
  const displayedPerm: ExecutionPermissionMode = editingMember?.permissionMode ?? legacyInheritedMode ?? "inherit";
  const missingIdentity = Boolean(editingMember?.identityRef && !matchedIdentity);
  const pendingLocalIdentity = Boolean(
    seatSetup.pending && seatSetup.identityId && seatSetup.matchedIdentity &&
      (seatSetup.reason === "pending-identity" || seatSetup.reason === "missing-harness"),
  );
  const hintSummary = editingMember ? formatMarketIdentityHintSummary(editingMember.identityHint, editingMember.recommendedHarness, targetLabel) : "";
  const isLead = Boolean(editingMember?.id.trim() && editingMember.id.trim() === leadMemberId);
  const customName = editingMember?.overrideName?.trim() ?? "";
  const inheritedName = matchedIdentity?.name.trim() ?? "";
  const hasNameOverride = Boolean(customName && (!inheritedName || customName !== inheritedName));
  const editingLocalTarget = editingMember ? resolveLocalIdentityTarget(editingMember.identityRef, identities) : null;
  const showModalDispatchSwitch = Boolean(!portable && showLeadDispatchOnly && isLead && modal);
  const advSummary = editingMember
    ? buildMemberAdvancedSummary(editingMember, displayedPerm, portable, Boolean(showModalDispatchSwitch && modal?.leadDispatchOnly))
    : [];

  const pendingCopy = seatSetup.hasUsableFallback
    ? t("written.memberModal.pendingSetupFallbackReady", "主身份「{name}」暂未配齐，运行态将由「{fallback}」顶班。", {
        name: matchedIdentity?.name || seatSetup.identityId || "",
        fallback: seatSetup.usableFallbackIdentity?.name || seatSetup.usableFallbackId || "",
      })
    : seatSetup.reason === "missing-harness"
      ? t("written.memberModal.missingHarnessIdentity", "身份「{name}」指向的 AI 引擎已失效，请前往重新绑定或改选身份。", { name: matchedIdentity?.name || seatSetup.identityId || "" })
      : t("written.memberModal.pendingSetupIdentity", "身份「{name}」尚未绑定 AI 引擎，可保存后前往配齐。", { name: matchedIdentity?.name || seatSetup.identityId || "" });

  const missingCopy = editingMember
    ? seatSetup.hasUsableFallback
      ? t("written.memberModal.missingIdentityFallbackReady", "原主身份「{ref}」本机暂未就绪，将由替补「{fallback}」顶班。", {
          ref: editingMember.identityRef.replace(/^(identity|harness):/, ""),
          fallback: seatSetup.usableFallbackIdentity?.name || seatSetup.usableFallbackId || "",
        })
      : editingMember.identityRef.startsWith("identity:")
        ? t("written.memberModal.pendingIdentity", "身份「{ref}」本机暂未安装（待配），可保存或改选其他身份。", { ref: editingMember.identityRef.slice("identity:".length) })
        : t("written.memberModal.missingIdentity", "原绑定身份「{ref}」已不存在，请重新选择。", { ref: editingMember.identityRef.replace(/^(identity|harness):/, "") })
    : "";

  return (
    <LightDialog
      open={Boolean(modal)}
      size="md"
      busy={modalBusy}
      eyebrow={editingMember ? t("written.memberModal.eyebrow", "成员配置 · {id}", { id: editingMember.id.trim() || t("written.memberModal.newMember", "新成员") }) : undefined}
      title={previewName || t("written.memberModal.titleFallback", "编辑成员席位")}
      footer={
        editingMember ? (
          <div className="written-member-drawer-foot">
            <div className="written-inline-actions">
              {!portable && (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={modalBusy || Boolean(isLead && !editingMember.disabled)}
                  title={isLead && !editingMember.disabled ? t("written.memberModal.disableLeadTip", "请先更换负责人再停用") : undefined}
                  onClick={() => onPatchDraft({ disabled: !editingMember.disabled })}
                >
                  {editingMember.disabled ? t("written.memberModal.enableSeat", "重新启用") : t("written.memberModal.disableSeat", "停用该席位")}
                </Button>
              )}
              {modal?.mode === "edit" && (
                <Button size="small" variant="danger" disabled={modalBusy || members.length <= 1} onClick={() => onRequestRemove(editingMember)}>
                  {t("written.memberModal.removeSeat", "移除成员")}
                </Button>
              )}
            </div>
            <div className="written-inline-actions">
              <Button size="small" variant="quiet" disabled={modalBusy} onClick={onRequestClose}>
                {t("written.action.cancel", "取消")}
              </Button>
              <Button size="small" variant="primary" busy={modalSaving || saveBusy} disabled={modalBusy} onClick={onApply}>
                {modal?.mode === "add"
                  ? directSave ? t("written.memberModal.addSaveDone", "添加并保存") : t("written.memberModal.addDone", "加入成员列表")
                  : directSave ? t("written.memberModal.saveDone", "保存改动") : t("written.memberModal.done", "应用改动")}
              </Button>
            </div>
          </div>
        ) : undefined
      }
      onClose={onRequestClose}
      onExited={onExited}
    >
      {editingMember && (
        <div className="sp-form">
          {!portable && isLead && editingMember.disabled && (
            <Notice tone="warn" text={t("written.groups.leadConflict", "请先在「基础与归属」更换负责人后再移除或停用当前负责人。")} />
          )}

          {/* 首屏核心 4 项：岗位名+ID、主身份、岗位职责、员工手册 */}
          <section className="written-role-modal-sec" data-member-modal-section="role">
            <div className="sp-form-row">
              <Field label={t("written.memberModal.fieldName", "岗位 / 成员名称")}>
                <input
                  data-drawer-autofocus={modalSubmitAttempted ? undefined : ""}
                  className="sp-input"
                  value={editingMember.overrideName ?? ""}
                  placeholder={inheritedName || t("written.memberModal.fieldNamePh", "留空沿用主身份名称")}
                  onChange={(e) => onPatchDraft({ overrideName: e.target.value })}
                />
                {hasNameOverride && inheritedName && (
                  <div className="written-inherit-status">
                    <button type="button" className="written-inherit-reset" onClick={() => onPatchDraft({ overrideName: "" })}>
                      {t("written.memberModal.resetName", "恢复默认（{name}）", { name: inheritedName })}
                    </button>
                  </div>
                )}
              </Field>
              <ResourceIdField
                id="member-modal-id"
                label={t("written.memberModal.fieldId", "岗位 ID")}
                value={editingMember.id}
                onChange={(nextId) => onPatchDraft({ id: nextId })}
                sourceName={modal?.mode === "add" ? (editingMember.overrideName?.trim() || inheritedName || "") : undefined}
                fallbackPrefix="member"
                existingIds={members
                  .filter((m) => m.key !== editingMember.key && (modal?.mode === "add" || m.id.trim() !== modal?.initial.id.trim()))
                  .map((m) => m.id.trim())
                  .filter(Boolean)}
                reservedIds={modal?.mode === "edit" && modal.initial.persistedId === "secretary" ? RESERVED_MEMBER_IDS_LEGACY : RESERVED_MEMBER_IDS_ALL}
                required
                showEmptyError={modalSubmitAttempted}
                resetKey={`${modal?.mode ?? "closed"}:${editingMember.key}`}
                placeholder={t("written.memberModal.fieldIdPh", "如 lead / dev1")}
                hint=""
              />
            </div>

            <Field label={t("written.memberModal.fieldIdentityShort", "主身份")} required>
              <IdentitySelect
                options={[...richIdentityOptions]}
                placeholder={t("written.memberModal.fieldIdentityPh", "请选择主身份")}
                value={editingMember.identityRef}
                emptyAction={makeEmptyScanAction(onScanForModal)}
                onChange={(val) => {
                  if (val === editingMember.identityRef) return;
                  const nextPrimary = resolvePrimaryIdentityId({ identityRef: val });
                  onPatchDraft({
                    identityRef: val,
                    fallbackOrigin: undefined,
                    fallbackIdentities: normalizeFallbackIdentities(editingMember.fallbackIdentities, nextPrimary),
                  });
                }}
                footerAction={{ label: t("written.sec.field.quickDerive", "+ 快速派生身份"), onClick: onQuickDeriveForModal }}
              />
              <EmptyEngineScanBar visible={richIdentityOptions.length === 0} onScan={onScanForModal} />
              {hintSummary && (
                <div className="written-rec-hint" data-member-identity-hint="">
                  <span className="written-rec-hint-label">{t("written.pendingSetup.recPrefix", "模板推荐：")}</span>
                  <span className="written-rec-hint-value">{hintSummary}</span>
                </div>
              )}
            </Field>

            {pendingLocalIdentity && seatSetup.identityId && (
              <div className="written-pending-banner" role="status" data-member-pending-identity="true">
                <div className="written-pending-banner-copy">
                  <span className="written-pending-banner-pill">
                    {seatSetup.hasUsableFallback ? t("written.pendingSetup.fallbackReadyBadge", "主待配 · 替补可用") : t("written.pendingSetup.badge", "待配置")}
                  </span>
                  <span>{pendingCopy}</span>
                </div>
                {hasBridge && (
                  <Button size="small" variant="quiet" onClick={() => onOpenIdentityInPath(seatSetup.identityId!)}>
                    {t("written.pendingSetup.openInPath", "前往身份配置")}
                  </Button>
                )}
              </div>
            )}

            {missingIdentity && (
              <Notice tone={portable || editingMember.identityRef.startsWith("identity:") || seatSetup.hasUsableFallback ? "info" : "warn"} text={missingCopy} />
            )}

            <Field label={<>{t("written.memberModal.fieldRole", "岗位职责短称")}<AiContextIndicator tooltip={t("written.aiTip.memberRole", "岗位职责短称会注入该成员与队友的系统提示词上下文")} /></>}>
              <input className="sp-input" value={editingMember.role} placeholder={t("written.memberModal.fieldRolePh", "例如：前端与公共底座开发")} onChange={(e) => onPatchDraft({ role: e.target.value })} />
            </Field>

            <Field label={<>{t("written.memberModal.fieldManualShort", "员工手册")}<AiContextIndicator tooltip={t("written.aiTip.memberManual", "员工手册会直接注入该成员的系统提示词")} /></>}>
              <textarea className="sp-textarea" rows={4} value={editingMember.instructions} placeholder={t("written.memberModal.fieldManualPh", "填写该岗位的专属工作方式、边界或检查清单…")} onChange={(e) => onPatchDraft({ instructions: e.target.value })} />
            </Field>
          </section>

          <AdvancedSection id="member-modal-advanced" title={t("written.adv.memberSeat", "执行边界、工具与备选身份")} summaryItems={advSummary}>
            {showModalDispatchSwitch && modal && (
              <LeadDispatchOnlySwitch
                id="member-modal-lead-dispatch-only"
                checked={modal.leadDispatchOnly}
                onChange={onLeadDispatchOnlyChange}
              />
            )}

            <AvatarPickerField
              key={editingMember.key}
              inputId="member-modal-avatar"
              label={t("written.memberModal.fieldAvatar", "岗位头像")}
              hint=""
              value={editingMember.overrideAvatar ?? ""}
              inheritedSrc={matchedIdentity?.avatar ?? ""}
              inheritedLabel={t("written.memberModal.inheritedAvatar", "沿用身份头像")}
              overriddenLabel={t("written.memberModal.overridden", "已本岗位覆写")}
              resetLabel={t("written.action.resetDefault", "恢复默认")}
              fallbackName={previewName}
              tone={isLead ? "seal" : "ink"}
              onChange={(val) => onPatchDraft({ overrideAvatar: val })}
              onBusyChange={onAvatarBusyChange}
            />

            {!portable && (
              <Field label={t("written.memberModal.fieldCwdShort", "工作目录")}>
                <input className="sp-input sp-input--mono" value={editingMember.cwd} placeholder={t("written.memberModal.fieldCwdPh", "默认工作区根目录 .")} onChange={(e) => onPatchDraft({ cwd: e.target.value })} />
              </Field>
            )}

            <PermissionModeField
              idPrefix="member-modal-perm"
              scope="seat"
              compact
              value={displayedPerm}
              legacyInheritedMode={legacyInheritedMode}
              capability={permCapability}
              engineName={engineDisplayName}
              disabled={modalBusy}
              onChange={(permissionMode) => onPatchDraft({ permissionMode })}
            />

            <Field
              label={t("written.memberModal.fieldMemoryMode", "会话记忆模式")}
              helpTip={
                <HelpTip
                  fieldLabel={t("written.memberModal.fieldMemoryMode", "会话记忆模式")}
                  content={t("written.tip.member.memoryMode", "连续记忆保留多轮上下文；单次无记忆每次唤醒空白开局，交卷空闲自动停机回收。")}
                />
              }
            >
              <div className="written-memory-mode-row" data-member-memory-mode={editingMember.memoryMode ?? "continuous"}>
                <PaperSegmented<MemberMemoryMode>
                  size="small"
                  ariaLabel={t("written.memberModal.fieldMemoryMode", "会话记忆模式")}
                  value={editingMember.memoryMode === "stateless" ? "stateless" : "continuous"}
                  onChange={(nextMode) => onPatchDraft({ memoryMode: nextMode === "stateless" ? "stateless" : undefined })}
                  options={[
                    { value: "continuous", label: t("written.memberModal.memoryContinuous", "连续记忆") },
                    { value: "stateless", label: t("written.memberModal.memoryStateless", "单次无记忆") },
                  ]}
                />
              </div>
            </Field>

            <EffectiveToolsSection
              identityTools={matchedIdentity?.resolvedTools}
              identityRawTools={matchedIdentity?.tools}
              sharedTools={sharedTools}
              memberTools={editingMember.tools}
              toolsCatalog={toolsCatalog}
              loading={toolsLoading || Boolean(identityDetailsLoading && matchedIdentity && matchedIdentity.resolvedTools === undefined)}
              targetId={matchedIdentity?.targetId}
              adapterCapabilities={adapterCapabilities}
              onChangeMemberTools={(tools) => onPatchDraft({ tools })}
            />

            <div id="member-modal-tier-section" tabIndex={-1} data-member-modal-section="tier">
              <IdentityEffectiveSummary
                identity={matchedIdentity}
                workspaceRoot={workspaceRoot}
                memberCwd={editingMember.cwd}
                onViewIdentity={hasBridge && editingLocalTarget ? () => onOpenIdentityInPath(editingLocalTarget.itemId) : undefined}
              />
              <MemberFallbackChainField
                identityRef={editingMember.identityRef}
                fallbackOrigin={portable ? undefined : editingMember.fallbackOrigin}
                fallbackIdentities={editingMember.fallbackIdentities}
                fallbackIdentityHints={editingMember.fallbackIdentityHints}
                identities={[...identities]}
                disabled={modalBusy}
                onViewIdentity={hasBridge ? onOpenIdentityInPath : undefined}
                onChange={(fallbackIdentities) => onPatchDraft({ fallbackIdentities })}
              />
            </div>
          </AdvancedSection>

          {saveBusy && !modalSaving && (
            <Notice
              tone="info"
              text={t("written.memberModal.otherSavingNotice", "另一项配置正在保存，请稍候完成后再保存当前改动（草稿已保留）。")}
            />
          )}
        </div>
      )}

      <ConfirmDialog
        open={discardConfirmOpen}
        title={t("written.memberModal.discardTitle", "放弃未保存的成员改动？")}
        text={t("written.memberModal.discardText", "当前成员表单有尚未应用的编辑，关闭弹窗将丢失这些改动。")}
        confirmLabel={t("written.memberModal.discardOk", "放弃改动")}
        cancelLabel={t("written.memberModal.keepEditing", "继续编辑")}
        danger
        onConfirm={onCloseImmediate}
        onCancel={onCancelDiscard}
      />
    </LightDialog>
  );
}
