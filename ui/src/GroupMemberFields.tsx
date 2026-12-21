import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ShellBookmarkPageId } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  deepEqualSlice,
  focusFormField,
  HelpTip,
  PaperTooltip,
  permissionModeBadgeLabel,
  permissionModeLabel,
  StatusBadge,
  targetLabel,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  cloneMemberDraft,
  decodeIdentityRef,
  encodeIdentityRef,
  makeMemberDraft,
  memberDraftDisplayName,
  resolveMemberNamesForSave,
  type MemberDraft,
} from "./group-member-validation.js";
export {
  decodeIdentityRef,
  encodeIdentityRef,
  makeMemberDraft,
  memberDraftDisplayName,
  resolveMemberNamesForSave,
  type MemberDraft,
};
import { GroupMemberSeatModal, type MemberSeatModalState } from "./GroupMemberSeatModal.js";
import { t } from "./i18n.js";
import { navigateToLocalIdentity, resolveLocalIdentityTarget } from "./identity-jump.js";
import { formatMarketIdentityHintSummary, inspectMemberSeatSetup } from "./pending-setup.js";
import {
  buildMemberFallbackChainSummary,
  findMemberIndexByKeyOrId,
  memberDraftContentSignature,
  normalizeFallbackIdentities,
  reconcileMemberModalEdit,
  resolvePrimaryIdentityCandidate,
  resolvePrimaryIdentityRef,
} from "./member-fallback.js";
import {
  AvatarBadge,
  EmptyEngineScanBar,
  toIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";
import { formatWrittenError } from "./written-errors.js";
import {
  Icon,
  resolveEffectivePermissionMode,
  type AdapterCapabilitiesMap,
  type IdentityOption,
  type ToolCatalog,
  type ToolSelection,
} from "./types.js";

export const RESERVED_MEMBER_IDS_ALL = ["user", "system", "secretary"] as const;
export const RESERVED_MEMBER_IDS_LEGACY = ["user", "system"] as const;

export function LeadDispatchOnlySwitch({ id, checked, onChange }: { id: string; checked: boolean; onChange: (next: boolean) => void }) {
  const titleText = t("written.groups.leadDispatchOnly.titleShort", "负责人仅调度验收");
  return (
    <div className={`written-lead-control-tile${checked ? " is-on" : ""}`} data-lead-dispatch-only={checked ? "true" : "false"}>
      <label className="written-lead-control-label" htmlFor={id}>
        <span className="wsc-perm-switch">
          <input id={id} type="checkbox" role="switch" className="wsc-perm-switch-input" checked={checked} onChange={(e) => onChange(e.target.checked)} />
          <span className="wsc-perm-switch-track" aria-hidden="true"><span className="wsc-perm-switch-thumb" /></span>
        </span>
        <span className="written-lead-control-copy">
          <span className="written-lead-control-title">{titleText}</span>
        </span>
      </label>
      <HelpTip
        fieldLabel={titleText}
        content={t(
          "written.tip.group.leadDispatchOnly",
          "开启后负责人专注任务拆解、派发与验收，不亲自改代码；单人组自动不生效，下次启动生效。",
        )}
      />
    </div>
  );
}

export interface GroupMemberFieldsProps {
  members: MemberDraft[];
  leadMemberId: string;
  leadDispatchOnly?: boolean;
  showLeadDispatchOnly?: boolean;
  onLeadDispatchOnlyChange?: (next: boolean) => void;
  openMemberId?: string;
  openMemberSeq?: number;
  openMemberFocusId?: string;
  saveBusy?: boolean;
  onSaveMembers?: (nextMembers: MemberDraft[], leadDispatchOnly?: boolean, surfaceCardError?: boolean) => Promise<void>;
  patrolMemberId?: string;
  portable?: boolean;
  returnPageId?: ShellBookmarkPageId;
  workspaceRoot?: string;
  identities: IdentityOption[];
  sharedTools: ToolSelection[];
  toolsCatalog?: ToolCatalog;
  toolsLoading?: boolean;
  adapterCapabilities?: AdapterCapabilitiesMap;
  title?: ReactNode;
  dirty?: boolean;
  badge?: ReactNode;
  subtitle?: ReactNode;
  footHint?: ReactNode;
  footActions?: ReactNode;
  footerNotice?: ReactNode;
  createDraft: () => MemberDraft;
  onCommitAdd: (draft: MemberDraft) => void;
  onUpdate: (key: string, patch: Partial<MemberDraft>) => void;
  onRemove: (key: string) => void;
}

export function GroupMemberFields({
  members,
  leadMemberId,
  leadDispatchOnly = false,
  showLeadDispatchOnly = false,
  onLeadDispatchOnlyChange,
  openMemberId,
  openMemberSeq = 0,
  openMemberFocusId,
  saveBusy = false,
  onSaveMembers,
  patrolMemberId,
  portable = false,
  returnPageId,
  workspaceRoot,
  identities,
  sharedTools,
  toolsCatalog,
  toolsLoading = false,
  adapterCapabilities,
  title,
  dirty,
  badge,
  subtitle,
  footHint,
  footActions,
  footerNotice,
  createDraft,
  onCommitAdd,
  onUpdate,
  onRemove,
}: GroupMemberFieldsProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [modal, setModal] = useState<MemberSeatModalState | null>(null);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<MemberDraft | null>(null);
  const [removing, setRemoving] = useState(false);
  const [modalSaving, setModalSaving] = useState(false);
  const [modalSubmitAttempted, setModalSubmitAttempted] = useState(false);
  const [memberSearch, setMemberSearch] = useState("");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const directSave = Boolean(onSaveMembers);
  const consumedOpenSeqRef = useRef(0);

  const { quotaMap, quotaAccounts, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const patchModalDraft = (patch: Partial<MemberDraft>) => {
    setModal((prev) => (prev ? { ...prev, draft: { ...prev.draft, ...patch }, conflictAckSig: undefined } : prev));
  };
  const handleScanForModal = () =>
    openScanHarness((harnessId) => {
      patchModalDraft({
        identityRef: encodeIdentityRef({ harness: harnessId }),
        fallbackOrigin: undefined,
        fallbackIdentities: normalizeFallbackIdentities(modal?.draft.fallbackIdentities ?? [], harnessId),
      });
      return true;
    });
  const handleQuickDeriveForModal = () =>
    openQuickDerive((created) => {
      patchModalDraft({
        identityRef: encodeIdentityRef({ identity: created.id }),
        fallbackOrigin: undefined,
        fallbackIdentities: normalizeFallbackIdentities(modal?.draft.fallbackIdentities ?? [], created.id),
      });
    });
  const handleScanForCard = () =>
    openScanHarness((harnessId) => {
      const target = members.find((m) => !m.identityRef.trim());
      if (target) onUpdate(target.key, { identityRef: encodeIdentityRef({ harness: harnessId }) });
      return true;
    });

  const identityByValue = useMemo(() => new Map(identities.map((item) => [encodeIdentityRef(item.ref), item])), [identities]);
  const richIdentityOptions = useMemo(
    () => toIdentityOptions(identities, quotaMap, (item) => encodeIdentityRef(item.ref), quotaAccounts),
    [identities, quotaMap, quotaAccounts],
  );
  const query = memberSearch.trim().toLowerCase();
  const filteredMembers = useMemo(() => {
    if (!query) return members;
    return members.filter((m) =>
      [m.id, m.name, m.overrideName ?? "", memberDraftDisplayName(m, identityByValue, ""), m.role, identityByValue.get(m.identityRef)?.name ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [members, query, identityByValue]);

  const setModalErr = (text: string) => { if (text) toast.push({ tone: "error", text }); };
  const openModal = (mode: "edit" | "add", member: MemberDraft) => {
    const snap = cloneMemberDraft(member);
    setDiscardConfirmOpen(false);
    setRemoveTarget(null);
    setModalSubmitAttempted(false);
    setModal({ mode, initial: snap, draft: cloneMemberDraft(snap), initialLeadDispatchOnly: leadDispatchOnly, leadDispatchOnly });
  };
  const openEditModal = (member: MemberDraft, focusFieldId?: string) => {
    openModal("edit", member);
    if (focusFieldId) window.setTimeout(() => focusFormField(focusFieldId), 40);
  };

  useEffect(() => {
    if (!openMemberId || !openMemberSeq || consumedOpenSeqRef.current === openMemberSeq) return;
    const target = members.find((m) => m.key === openMemberId || m.id.trim() === openMemberId);
    if (!target) return;
    consumedOpenSeqRef.current = openMemberSeq;
    openModal("edit", target);
    if (openMemberFocusId) {
      setModalSubmitAttempted(true);
      window.setTimeout(() => focusFormField(openMemberFocusId), 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openMemberId, openMemberSeq, openMemberFocusId, members]);

  const modalDirty = Boolean(modal && (!deepEqualSlice(modal.draft, modal.initial) || modal.leadDispatchOnly !== modal.initialLeadDispatchOnly));
  const modalBusy = avatarBusy || modalSaving || saveBusy;
  const closeModalImmediate = () => { setDiscardConfirmOpen(false); setRemoveTarget(null); setModalSubmitAttempted(false); setModal(null); };
  const requestCloseModal = () => { if (!modalBusy) modalDirty ? setDiscardConfirmOpen(true) : closeModalImmediate(); };

  const applyModalAndClose = async () => {
    if (!modal || modalBusy) return;
    setModalSubmitAttempted(true);
    const nextItem = cloneMemberDraft(modal.draft);
    if (!portable && modal.mode === "edit" && modal.initial.permissionMode === undefined && nextItem.permissionMode === undefined) {
      const legacyMode = resolveEffectivePermissionMode(nextItem, identities);
      if (legacyMode) nextItem.permissionMode = legacyMode;
    }
    const otherMemberIds = members
      .filter((m) => m.key !== nextItem.key && (modal.mode === "add" || m.id.trim() !== modal.initial.id.trim()))
      .map((m) => m.id.trim())
      .filter(Boolean);
    const reservedForModal = modal.mode === "edit" && modal.initial.persistedId === "secretary" ? RESERVED_MEMBER_IDS_LEGACY : RESERVED_MEMBER_IDS_ALL;
    const idCheck = validateHikooIdInput(nextItem.id, { required: true, existingIds: otherMemberIds, reservedIds: reservedForModal });
    if (!idCheck.valid) {
      setModalErr(idCheck.message);
      focusFormField("member-modal-id");
      return;
    }
    let nextMembers: MemberDraft[];
    let appliedItem = nextItem;
    let matchedKey = nextItem.key;
    if (modal.mode === "add") {
      nextMembers = [...members, nextItem];
    } else {
      let reconciled = reconcileMemberModalEdit(members, modal.initial, nextItem);
      if (reconciled.status === "missing") {
        setModalErr(t("written.memberModal.memberRemoved", "该成员已从项目组中移除，无法保存当前修改（草稿已保留）。"));
        return;
      }
      if (reconciled.status === "fallback-same-binding") {
        const originRef = reconciled.live.fallbackOrigin;
        const originLabel = (originRef ? identityByValue.get(encodeIdentityRef(originRef))?.name : undefined) || originRef?.identity || originRef?.harness || "";
        setModal((prev) => (prev ? { ...prev, conflictAckSig: undefined } : prev));
        setModalErr(
          originLabel
            ? t("written.memberModal.fallbackSameBindingNamed", "该席位正在由原身份「{origin}」降级顶班于所选身份，请先回切原身份或改选其他身份。", { origin: originLabel })
            : t("written.memberModal.fallbackSameBinding", "该席位正在降级顶班于所选身份，请先回切原身份或改选其他身份。"),
        );
        return;
      }
      if (reconciled.status === "conflict") {
        const liveSig = memberDraftContentSignature(reconciled.live);
        if (modal.conflictAckSig === liveSig) {
          reconciled = reconcileMemberModalEdit(members, modal.initial, nextItem, { forceOverwriteConflicts: true });
        } else {
          setModal((prev) => (prev ? { ...prev, conflictAckSig: liveSig } : prev));
          setModalErr(t("written.memberModal.conflictOverwrite", "该成员在编辑期间已被更新，当前草稿已保留；再次点击保存将以当前草稿覆盖。"));
          return;
        }
      }
      if (reconciled.status !== "ok") return;
      nextMembers = reconciled.nextMembers;
      appliedItem = reconciled.merged;
      matchedKey = reconciled.matchedKey;
    }

    const isEditingLead = Boolean(appliedItem.id.trim() && appliedItem.id.trim() === leadMemberId);
    if (onSaveMembers) {
      setModalSaving(true);
      try {
        await onSaveMembers(nextMembers, showLeadDispatchOnly && isEditingLead ? modal.leadDispatchOnly : undefined, false);
        closeModalImmediate();
      } catch (err) {
        setModalErr(formatWrittenError(err));
      } finally {
        setModalSaving(false);
      }
      return;
    }
    if (modal.mode === "add" && onCommitAdd) onCommitAdd(appliedItem);
    else {
      const { key: _dropKey, ...patch } = appliedItem;
      onUpdate(matchedKey, { ...patch, memoryMode: appliedItem.memoryMode === "stateless" ? "stateless" : undefined });
    }
    if (showLeadDispatchOnly && isEditingLead && modal.leadDispatchOnly !== modal.initialLeadDispatchOnly) onLeadDispatchOnlyChange?.(modal.leadDispatchOnly);
    closeModalImmediate();
  };

  const confirmRemoveMember = async () => {
    if (!removeTarget || removing || saveBusy) return;
    const target = removeTarget;
    const stableId = modal?.mode === "edit" && modal.draft.key === target.key ? modal.initial.id : target.id;
    const targetIdx = findMemberIndexByKeyOrId(members, target.key, stableId);
    if (targetIdx < 0) {
      setRemoveTarget(null);
      if (modal?.draft.key === target.key) closeModalImmediate();
      return;
    }
    const matchedKey = members[targetIdx].key;
    if (!onSaveMembers) {
      setRemoveTarget(null);
      if (modal?.draft.key === target.key) closeModalImmediate();
      onRemove(matchedKey);
      return;
    }
    setRemoving(true);
    try {
      await onSaveMembers(members.filter((_, idx) => idx !== targetIdx), undefined, !modal);
      setRemoveTarget(null);
      if (modal?.draft.key === target.key) closeModalImmediate();
    } catch (err) {
      setRemoveTarget(null);
      if (modal) setModalErr(formatWrittenError(err));
    } finally {
      setRemoving(false);
    }
  };

  const effectiveReturnPageId: ShellBookmarkPageId = returnPageId ?? (portable ? "written-templates" : "written-groups");
  const openIdentityInPath = (identityId: string) => {
    navigateToLocalIdentity(bridge, identityId, effectiveReturnPageId, () => {
      toast.push({ tone: "info", text: t("written.pendingSetup.openPathFallback", "请前往左侧「身份」为该身份配置 AI 引擎。") });
    });
  };

  const modalPreviewName = modal ? memberDraftDisplayName(modal.draft, identityByValue, "成员") : "";

  return (
    <ConfigSectionCard
      title={title ?? t("written.groups.secMembers.title", "成员配置")}
      count={members.length}
      dirty={dirty}
      badge={badge}
      subtitle={subtitle}
      footHint={footHint}
      footActions={footActions}
      actions={
        <div className="written-inline-actions">
          {members.length > 6 && (
            <input
              type="search"
              className="sp-input written-member-grid-search"
              value={memberSearch}
              placeholder={t("written.memberModal.filterPh", "筛选成员…")}
              onChange={(e) => setMemberSearch(e.target.value)}
            />
          )}
          <Button size="small" onClick={() => openModal("add", createDraft())}>
            <Icon name="plus" />
            <span>{t("written.groups.secMembers.add", "添加成员")}</span>
          </Button>
        </div>
      }
    >
      {identities.length === 0 && <EmptyEngineScanBar visible onScan={handleScanForCard} />}

      <div className="written-role-list" data-role-first-layout="true">
        {filteredMembers.map((member, index) => {
          const matchedIdentity = identityByValue.get(member.identityRef);
          const seatSetup = inspectMemberSeatSetup(member, identities);
          const displayName = memberDraftDisplayName(member, identityByValue, `成员 ${index + 1}`);
          const missingIdentity = Boolean(member.identityRef && !matchedIdentity);
          const isFallbackReady = Boolean(seatSetup.pending && seatSetup.hasUsableFallback);
          const isPendingTone =
            !isFallbackReady &&
            seatSetup.pending &&
            (portable || seatSetup.reason === "pending-identity" || seatSetup.reason === "missing-identity" || Boolean(seatSetup.reason === "missing-harness" && seatSetup.matchedIdentity));
          const isHardError = !isFallbackReady && !isPendingTone && missingIdentity;
          const isLead = Boolean(member.id.trim() && member.id.trim() === leadMemberId);
          const isPatrol = Boolean(patrolMemberId && member.id.trim() && member.id.trim() === patrolMemberId);
          const isStateless = member.memoryMode === "stateless";
          const effectiveToolCount = (matchedIdentity?.resolvedTools?.length ?? matchedIdentity?.tools?.length ?? 0) + sharedTools.length + member.tools.length;
          const hasManual = Boolean(member.instructions.trim());
          const effectivePerm = resolveEffectivePermissionMode(member, portable ? undefined : identities);
          const chain = buildMemberFallbackChainSummary({
            identityRef: member.identityRef,
            fallbackOrigin: portable ? undefined : member.fallbackOrigin,
            fallbackIdentities: member.fallbackIdentities,
            fallbackIdentityHints: member.fallbackIdentityHints,
            identities,
            primaryHint: member.identityHint,
            primaryPending: seatSetup.pending,
          });
          const tileHintSummary = formatMarketIdentityHintSummary(member.identityHint, member.recommendedHarness, targetLabel);
          const effectiveFallbackOrigin = portable ? undefined : member.fallbackOrigin;
          const primaryIdentityRef = resolvePrimaryIdentityRef({ identityRef: member.identityRef, fallbackOrigin: effectiveFallbackOrigin });
          const primaryIdentityInfo =
            identityByValue.get(primaryIdentityRef) ??
            resolvePrimaryIdentityCandidate({ identityRef: member.identityRef, fallbackOrigin: effectiveFallbackOrigin, identities });
          const hasActiveFallback = chain.fallbacks.some((f) => f.active);
          const primaryOnDuty = !member.fallbackOrigin && !hasActiveFallback && !chain.primary.pending;
          const allTierNodes = [chain.primary, ...chain.fallbacks];
          const describeNodeMeta = (nodeId: string, role: "primary" | "fallback") => {
            const ident =
              role === "primary"
                ? primaryIdentityInfo ?? identities.find((i) => i.ref?.identity === nodeId || i.ref?.harness === nodeId)
                : identities.find((i) => i.ref?.identity === nodeId);
            if (!ident) return "";
            const engine = ident.targetId ? targetLabel(ident.targetId) : ident.harnessId ? targetLabel(ident.harnessId) : "";
            return [engine, ident.model, ident.reasoningEffort].filter(Boolean).join(" · ");
          };
          const localJumpTarget = resolveLocalIdentityTarget(primaryIdentityRef, identities);
          const showFullTierRail = chain.fallbacks.length > 0 || Boolean(member.fallbackOrigin) || seatSetup.pending;
          const primaryMeta = describeNodeMeta(chain.primary.id, "primary");

          return (
            <div
              key={member.key}
              className={`written-member-tile written-role-card${member.disabled ? " is-disabled" : ""}${isHardError ? " is-error" : isPendingTone ? " is-pending" : ""}`}
              data-member-pending={seatSetup.pending ? "true" : undefined}
              data-member-memory-mode={isStateless ? "stateless" : "continuous"}
            >
              <div className="written-role-head">
                <button type="button" className="written-role-head-hit" onClick={() => openEditModal(member)}>
                  <AvatarBadge src={member.overrideAvatar?.trim() || matchedIdentity?.avatar} name={displayName} size="s" tone={isLead ? "seal" : "ink"} />
                  <div className="written-role-head-copy">
                    <div className="written-role-head-title-row">
                      <span className="written-member-tile-name">{displayName}</span>
                      <span className="written-member-tile-id">{member.id.trim() || t("written.memberModal.noId", "未设 ID")}</span>
                      <StatusBadge tone={isHardError ? "error" : isFallbackReady ? "info" : isPendingTone ? "waiting" : !portable && member.disabled ? "idle" : "ok"} plain>
                        {isHardError
                          ? t("written.memberModal.stateMissingId", "身份缺失")
                          : isFallbackReady
                            ? t("written.pendingSetup.fallbackReadyBadge", "主待配 · 替补可用")
                            : isPendingTone
                              ? t("written.pendingSetup.badge", "待配置")
                              : !portable && member.disabled
                                ? t("written.memberModal.stateDisabled", "已停用")
                                : t("written.memberModal.stateActive", "已启用")}
                      </StatusBadge>
                    </div>
                    {member.role && <div className="written-member-tile-role">{member.role}</div>}
                    <div className="written-member-tile-tags">
                      {isLead && <span className="written-tile-tag is-lead">{t("written.memberModal.tagLead", "负责人")}</span>}
                      {isPatrol && <span className="written-tile-tag">{t("written.memberModal.tagPatrol", "巡检")}</span>}
                      {effectivePerm && <span className={`written-tile-tag is-perm is-${effectivePerm}`} title={permissionModeLabel(effectivePerm)}>{permissionModeBadgeLabel(effectivePerm)}</span>}
                      {isStateless && <span className="written-tile-tag is-stateless">{t("written.memberModal.tagStateless", "单次无记忆")}</span>}
                      {effectiveToolCount > 0 && <span className="written-tile-tag">{t("written.memberModal.tagTools", "{n} 工具", { n: effectiveToolCount })}</span>}
                      {hasManual && <span className="written-tile-tag">{t("written.memberModal.tagManual", "含手册")}</span>}
                    </div>
                  </div>
                </button>
                <div className="written-role-head-ops">
                  <Button size="small" variant="quiet" onClick={() => openEditModal(member)}>{t("written.action.edit", "编辑")}</Button>
                  {!portable && (
                    <Button size="small" variant="quiet" disabled={Boolean(isLead && !member.disabled) || saveBusy} onClick={() => { if (!saveBusy) onUpdate(member.key, { disabled: !member.disabled }); }}>
                      {member.disabled ? t("written.action.enable", "启用") : t("written.action.disable", "停用")}
                    </Button>
                  )}
                  <Button size="small" variant="quiet" disabled={members.length <= 1 || removing || saveBusy} onClick={() => setRemoveTarget(member)}>{t("written.action.remove", "移除")}</Button>
                </div>
              </div>

              {showFullTierRail ? (
                <div className="written-role-tier-wrap" data-member-fallback-chain="true" data-role-tier-rail="true" data-chain-fallback-count={chain.fallbacks.length} data-chain-preview-count={chain.preview.length}>
                  <PaperTooltip label={chain.tooltip} className="written-member-chain-tip-anchor">
                    <div className="written-role-tier-rail" aria-label={chain.tooltip}>
                      {allTierNodes.map((node, nodeIdx) => {
                        const isOnDuty = node.role === "primary" ? primaryOnDuty : node.active;
                        const meta = describeNodeMeta(node.id, node.role);
                        const jumpId = node.role === "primary" ? localJumpTarget?.itemId : !node.pending && node.id ? node.id : undefined;
                        return (
                          <div key={`${node.role}-${node.id}-${node.rank}`} className="written-role-tier-seg">
                            {nodeIdx > 0 && <span className="written-fb-tier-arrow" aria-hidden="true">→</span>}
                            <div
                              className={`written-tier-card${node.role === "primary" ? " is-primary" : " is-fallback"}${isOnDuty ? " is-active" : ""}${node.pending ? " is-pending" : ""}`}
                              data-chain-role={node.role}
                              data-tier-active={isOnDuty ? "true" : undefined}
                              onClick={() => openEditModal(member, "member-modal-tier-section")}
                            >
                              <div className="written-tier-card-top">
                                <span className={`written-fb-tier-badge${node.role === "primary" ? " is-primary" : ""}`}>
                                  {node.role === "primary"
                                    ? member.fallbackOrigin ? t("written.fallback.chain.primaryOriginTag", "原身份") : t("written.fallback.chain.primaryTag", "主身份")
                                    : t("written.fallback.chain.backupRank", "替补 {n}", { n: node.rank })}
                                </span>
                                {isOnDuty && (
                                  <span className={node.role === "primary" ? "written-fb-tier-state is-on-duty" : "written-mcompact-fallback-pill"}>
                                    {node.role === "primary" ? t("written.fallback.chain.tagOnDuty", "在岗") : t("written.fallback.chain.tagActive", "顶班中")}
                                  </span>
                                )}
                                {node.pending && <span className="written-fb-pending-pill">{t("written.fallback.chain.pillPending", "待配")}</span>}
                                {bridge && jumpId && (
                                  <button
                                    type="button"
                                    className="written-fb-op-btn is-jump written-fb-tier-head-jump"
                                    data-action={node.role === "primary" ? "view-member-identity" : "view-fallback-identity"}
                                    title={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: node.displayName })}
                                    aria-label={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: node.displayName })}
                                    onClick={(e) => { e.stopPropagation(); openIdentityInPath(jumpId); }}
                                  >
                                    ↗
                                  </button>
                                )}
                              </div>
                              <div className="written-tier-card-name" title={node.displayName}>{node.displayName}</div>
                              {meta && <div className="written-tier-card-meta" title={meta}>{meta}</div>}
                            </div>
                          </div>
                        );
                      })}
                      <div className="written-role-tier-seg">
                        <span className="written-fb-tier-arrow" aria-hidden="true">→</span>
                        <button type="button" className="written-tier-card-add" data-action="add-member-fallback" onClick={() => openEditModal(member, "member-modal-tier-section")}>
                          <span>{t("written.fallback.chain.addBackupCard", "+ 添加替补")}</span>
                        </button>
                      </div>
                    </div>
                  </PaperTooltip>
                  {tileHintSummary && seatSetup.pending && (
                    <div className="written-member-tile-rec" title={`${t("written.pendingSetup.recPrefix", "模板推荐：")}${tileHintSummary}`}>
                      {t("written.pendingSetup.recInline", "模板推荐：{summary}", { summary: tileHintSummary })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="written-member-primary-strip" data-member-fallback-chain="true" data-chain-fallback-count={0}>
                  <div className="written-member-primary-info">
                    <span className="written-fb-tier-badge is-primary">{t("written.fallback.chain.primaryTag", "主身份")}</span>
                    <span className="written-member-primary-name">{chain.primary.displayName}</span>
                    {primaryMeta && <span className="written-member-primary-meta">{primaryMeta}</span>}
                  </div>
                  <div className="written-member-primary-ops">
                    {bridge && localJumpTarget?.itemId && (
                      <button
                        type="button"
                        className="written-fb-op-btn is-jump"
                        data-action="view-member-identity"
                        title={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: chain.primary.displayName })}
                        aria-label={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: chain.primary.displayName })}
                        onClick={() => openIdentityInPath(localJumpTarget.itemId)}
                      >
                        ↗
                      </button>
                    )}
                    <button
                      type="button"
                      className="written-member-add-backup-link"
                      data-action="add-member-fallback"
                      onClick={() => openEditModal(member, "member-modal-tier-section")}
                    >
                      {t("written.fallback.chain.addBackupCard", "+ 替补")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {footerNotice}
      <GroupMemberSeatModal
        modal={modal}
        members={members}
        leadMemberId={leadMemberId}
        showLeadDispatchOnly={showLeadDispatchOnly}
        portable={portable}
        workspaceRoot={workspaceRoot}
        identities={identities}
        identityByValue={identityByValue}
        richIdentityOptions={richIdentityOptions}
        sharedTools={sharedTools}
        toolsCatalog={toolsCatalog}
        toolsLoading={toolsLoading}
        adapterCapabilities={adapterCapabilities}
        directSave={directSave}
        modalBusy={modalBusy}
        modalSaving={modalSaving}
        saveBusy={saveBusy}
        modalSubmitAttempted={modalSubmitAttempted}
        discardConfirmOpen={discardConfirmOpen}
        hasBridge={Boolean(bridge)}
        previewName={modalPreviewName}
        onPatchDraft={patchModalDraft}
        onLeadDispatchOnlyChange={(v) => setModal((prev) => (prev ? { ...prev, leadDispatchOnly: v } : prev))}
        onAvatarBusyChange={setAvatarBusy}
        onRequestClose={requestCloseModal}
        onCloseImmediate={closeModalImmediate}
        onCancelDiscard={() => setDiscardConfirmOpen(false)}
        onExited={() => { setDiscardConfirmOpen(false); setModalErr(""); }}
        onApply={() => void applyModalAndClose()}
        onRequestRemove={setRemoveTarget}
        onOpenIdentityInPath={openIdentityInPath}
        onScanForModal={handleScanForModal}
        onQuickDeriveForModal={handleQuickDeriveForModal}
      />
      <ConfirmDialog
        open={Boolean(removeTarget)}
        title={removeTarget ? t("written.memberModal.removeTitle", "移除成员「{name}」？", { name: memberDraftDisplayName(removeTarget, identityByValue, "成员") }) : ""}
        text={
          removeTarget
            ? directSave
              ? t("written.memberModal.removeText", "移除成员「{name}」后，该成员将退出本项目组并停止运行中的会话；历史群聊消息与上下文记录保留。", { name: memberDraftDisplayName(removeTarget, identityByValue, "成员") })
              : t("written.memberModal.removeDraftText", "确认后将从当前建组草稿移除成员「{name}」。", { name: memberDraftDisplayName(removeTarget, identityByValue, "成员") })
            : ""
        }
        confirmLabel={t("written.memberModal.removeOk", "确认移除")}
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        busy={removing || saveBusy}
        onConfirm={() => void confirmRemoveMember()}
        onCancel={() => { if (!removing && !saveBusy) setRemoveTarget(null); }}
      />
    </ConfigSectionCard>
  );
}
