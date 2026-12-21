import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ShellBookmarkPageId } from "@hikoo-core/ai-law-contracts";
import {
  AiContextIndicator,
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  deepEqualSlice,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  PaperTooltip,
  PermissionModeField,
  permissionModeBadgeLabel,
  permissionModeLabel,
  ResourceIdField,
  StatusBadge,
  focusFormField,
  targetLabel,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
} from "@hikoo-core/ai-weaver-ui/react";
import { AvatarPickerField, getAvatarUriValidationError } from "./AvatarPickerField.js";
import { EffectiveToolsSection } from "./EffectiveToolsSection.js";
import { t } from "./i18n.js";
import {
  navigateToLocalIdentity,
  resolveLocalIdentityTarget,
} from "./identity-jump.js";
import { IdentityEffectiveSummary } from "./IdentityEffectiveSummary.js";
import { MemberFallbackChainField } from "./MemberFallbackChainField.js";
import type { MarketIdentityHint } from "./market-identity-replace.js";
import { formatMarketIdentityHintSummary, inspectMemberSeatSetup } from "./pending-setup.js";
import {
  buildMemberFallbackChainSummary,
  findMemberIndexByKeyOrId,
  memberDraftContentSignature,
  normalizeFallbackIdentities,
  reconcileMemberModalEdit,
  resolvePrimaryIdentityCandidate,
  resolvePrimaryIdentityId,
  resolvePrimaryIdentityRef,
} from "./member-fallback.js";
import {
  AvatarBadge,
  EmptyEngineScanBar,
  IdentitySelect,
  makeEmptyScanAction,
  toIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";
import { formatWrittenError } from "./written-errors.js";

export const RESERVED_MEMBER_IDS_ALL = ["user", "system", "secretary"] as const;
export const RESERVED_MEMBER_IDS_LEGACY = ["user", "system"] as const;

export function LeadDispatchOnlySwitch({ id, checked, onChange }: { id: string; checked: boolean; onChange: (next: boolean) => void }) {
  return (
    <label className={`written-lead-control-tile${checked ? " is-on" : ""}`} data-lead-dispatch-only={checked ? "true" : "false"}>
      <span className="wsc-perm-switch">
        <input id={id} type="checkbox" role="switch" className="wsc-perm-switch-input" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="wsc-perm-switch-track" aria-hidden="true"><span className="wsc-perm-switch-thumb" /></span>
      </span>
      <span className="written-lead-control-copy">
        <span className="written-lead-control-title">{t("written.groups.leadDispatchOnly.title", "负责人仅调度验收（不直接执行）")}</span>
        <span className="written-lead-control-sub">{t("written.groups.leadDispatchOnly.sub", "开启后，负责人专注任务拆解、@ 成员派发与成果验收，不亲自修改代码；单人组自动不生效，修改后下次启动或换代生效。")}</span>
      </span>
    </label>
  );
}
import {
  Icon,
  memberDisplayName,
  resolveEffectivePermissionMode,
  type AdapterCapabilitiesMap,
  type ExecutionPermissionMode,
  type GroupMember,
  type IdentityOption,
  type MemberFallbackOrigin,
  type MemberMemoryMode,
  type ToolCatalog,
  type ToolSelection,
} from "./types.js";

export interface MemberDraft {
  key: string;
  /** Original member ID persisted on the server for an existing group (undefined for new/copied/template drafts). */
  persistedId?: string;
  id: string;
  name: string;
  overrideName?: string;
  overrideAvatar?: string;
  identityRef: string;
  identityHint?: MarketIdentityHint;
  recommendedHarness?: string;
  fallbackIdentities: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
  fallbackOrigin?: MemberFallbackOrigin;
  permissionMode?: ExecutionPermissionMode;
  memoryMode?: MemberMemoryMode;
  role: string;
  instructions: string;
  tools: ToolSelection[];
  cwd: string;
  disabled?: boolean;
}

let nextMemberKey = 1;

export function encodeIdentityRef(ref?: { identity?: string; harness?: string }): string {
  if (ref?.identity) return `identity:${ref.identity}`;
  if (ref?.harness) return `harness:${ref.harness}`;
  return "";
}

export function decodeIdentityRef(value: string): { identity?: string; harness?: string } {
  if (value.startsWith("identity:")) return { identity: value.slice("identity:".length) };
  if (value.startsWith("harness:")) return { harness: value.slice("harness:".length) };
  return {};
}

export function makeMemberDraft(
  seed?: Partial<GroupMember>,
  fallbackRef = "",
  identities?: readonly IdentityOption[],
  options?: { persistedId?: string },
): MemberDraft {
  const ref = encodeIdentityRef({ identity: seed?.identity, harness: seed?.harness }) || fallbackRef;
  const matchedIdentity = identities?.find((item) => encodeIdentityRef(item.ref) === ref);
  const idName = matchedIdentity?.name.trim() ?? "";
  const seedOverride = seed?.overrideName?.trim() ?? "";
  const seedName = seed?.name?.trim() ?? "";
  const initialOverride =
    seedOverride || (seedName && (!idName || seedName !== idName) ? seedName : "");

  return {
    key: `member-${nextMemberKey++}`,
    ...(options?.persistedId ? { persistedId: options.persistedId } : {}),
    id: seed?.id ?? "",
    name: seedName,
    overrideName: initialOverride,
    overrideAvatar: seed?.overrideAvatar ?? "",
    identityRef: ref,
    ...(seed?.identityHint ? { identityHint: { ...seed.identityHint } } : {}),
    ...(seed?.recommendedHarness ? { recommendedHarness: seed.recommendedHarness } : {}),
    fallbackIdentities: Array.isArray(seed?.fallbackIdentities) ? [...seed.fallbackIdentities] : [],
    ...(seed?.fallbackIdentityHints ? { fallbackIdentityHints: { ...seed.fallbackIdentityHints } } : {}),
    ...(seed?.fallbackOrigin ? { fallbackOrigin: { ...seed.fallbackOrigin } } : {}),
    ...(seed?.permissionMode !== undefined ? { permissionMode: seed.permissionMode } : {}),
    ...(seed?.memoryMode === "stateless" ? { memoryMode: "stateless" as const } : {}),
    role: seed?.role ?? "",
    instructions: seed?.instructions ?? "",
    tools: seed?.tools ? seed.tools.map((t) => ({ ...t })) : [],
    cwd: seed?.cwd ?? "",
    disabled: seed?.disabled === true,
  };
}

export function memberDraftDisplayName(
  draft: Pick<MemberDraft, "id" | "name" | "overrideName" | "identityRef">,
  identityByValue?: ReadonlyMap<string, IdentityOption>,
  fallback = "成员",
): string {
  const custom = draft.overrideName?.trim();
  const matched = identityByValue?.get(draft.identityRef)?.name.trim();
  const decoded = decodeIdentityRef(draft.identityRef);
  if (custom) {
    return (
      memberDisplayName(
        { id: draft.id.trim() || undefined, name: draft.name, overrideName: custom, ...decoded },
        matched ?? "",
      ) || fallback
    );
  }
  if (matched) return matched;
  if (draft.name.trim()) {
    return (
      memberDisplayName(
        { id: draft.id.trim() || undefined, name: draft.name, ...decoded },
        "",
      ) || fallback
    );
  }
  return draft.id.trim() || fallback;
}

export function resolveMemberNamesForSave(
  draft: Pick<MemberDraft, "name" | "overrideName">,
  identityName?: string,
): { name: string; overrideName?: string } {
  const custom = draft.overrideName?.trim() ?? "";
  const base = identityName?.trim() || draft.name.trim();
  if (custom && base && custom !== base) {
    return { name: base, overrideName: custom };
  }
  return { name: custom || base };
}

function cloneMemberDraft(draft: MemberDraft): MemberDraft {
  return {
    ...draft,
    ...(draft.identityHint ? { identityHint: { ...draft.identityHint } } : {}),
    fallbackIdentities: [...draft.fallbackIdentities],
    ...(draft.fallbackIdentityHints ? { fallbackIdentityHints: { ...draft.fallbackIdentityHints } } : {}),
    ...(draft.fallbackOrigin ? { fallbackOrigin: { ...draft.fallbackOrigin } } : {}),
    tools: draft.tools.map((item) => ({ ...item })),
  };
}

interface MemberModalState {
  mode: "edit" | "add";
  initial: MemberDraft;
  draft: MemberDraft;
  initialLeadDispatchOnly: boolean;
  leadDispatchOnly: boolean;
  conflictAckSig?: string;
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
  /** When true (portable group templates), hides seat disable/enable controls and workspace-local cwd. */
  portable?: boolean;
  returnPageId?: ShellBookmarkPageId;
  workspaceRoot?: string;
  identities: IdentityOption[];
  sharedTools: ToolSelection[];
  toolsCatalog?: ToolCatalog;
  /** True while the tool catalog is still loading its first snapshot. */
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
  const [modal, setModal] = useState<MemberModalState | null>(null);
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
  const handleScanForModal = () =>
    openScanHarness((harnessId) => {
      const nextRef = encodeIdentityRef({ harness: harnessId });
      patchModalDraft({
        identityRef: nextRef,
        fallbackOrigin: undefined,
        fallbackIdentities: normalizeFallbackIdentities(modal?.draft.fallbackIdentities ?? [], harnessId),
      });
      return true;
    });
  const handleScanForCard = () =>
    openScanHarness((harnessId) => {
      const nextRef = encodeIdentityRef({ harness: harnessId });
      const target = members.find((m) => !m.identityRef.trim());
      if (target) {
        onUpdate(target.key, { identityRef: nextRef });
      }
      return true;
    });
  const identityByValue = useMemo(
    () => new Map(identities.map((item) => [encodeIdentityRef(item.ref), item])),
    [identities],
  );
  const richIdentityOptions = useMemo(
    () => toIdentityOptions(identities, quotaMap, (item) => encodeIdentityRef(item.ref), quotaAccounts),
    [identities, quotaMap, quotaAccounts],
  );

  const query = memberSearch.trim().toLowerCase();
  const filteredMembers = useMemo(() => {
    if (!query) return members;
    return members.filter((m) =>
      [
        m.id,
        m.name,
        m.overrideName ?? "",
        memberDraftDisplayName(m, identityByValue, ""),
        m.role,
        identityByValue.get(m.identityRef)?.name ?? "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [members, query, identityByValue]);

  const setModalErr = (text: string) => {
    if (text) toast.push({ tone: "error", text });
  };
  const openModal = (mode: "edit" | "add", member: MemberDraft) => {
    const snap = cloneMemberDraft(member);
    setDiscardConfirmOpen(false);
    setRemoveTarget(null);
    setModalSubmitAttempted(false);
    setModal({ mode, initial: snap, draft: cloneMemberDraft(snap), initialLeadDispatchOnly: leadDispatchOnly, leadDispatchOnly });
  };
  const openEditModal = (member: MemberDraft, focusFieldId?: string) => {
    openModal("edit", member);
    if (focusFieldId) {
      window.setTimeout(() => focusFormField(focusFieldId), 40);
    }
  };
  const handleAddMember = () => openModal("add", createDraft());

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
  const patchModalDraft = (patch: Partial<MemberDraft>) => {
    setModal((prev) => (prev ? { ...prev, draft: { ...prev.draft, ...patch }, conflictAckSig: undefined } : prev));
  };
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
    const reservedForModal =
      modal.mode === "edit" && modal.initial.persistedId === "secretary"
        ? RESERVED_MEMBER_IDS_LEGACY
        : RESERVED_MEMBER_IDS_ALL;
    const idCheck = validateHikooIdInput(nextItem.id, {
      required: true,
      existingIds: otherMemberIds,
      reservedIds: reservedForModal,
    });
    if (!idCheck.valid) {
      setModalErr(idCheck.message);
      focusFormField("member-modal-id");
      return;
    }
    const avatarErr = getAvatarUriValidationError(nextItem.overrideAvatar ?? "");
    if (avatarErr) {
      setModalErr(avatarErr);
      focusFormField("member-modal-avatar");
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
        const originEncoded = originRef ? encodeIdentityRef(originRef) : "";
        const originLabel =
          (originEncoded ? identityByValue.get(originEncoded)?.name : undefined) ||
          originRef?.identity ||
          originRef?.harness ||
          "";
        setModal((prev) => (prev ? { ...prev, conflictAckSig: undefined } : prev));
        setModalErr(
          originLabel
            ? t(
                "written.memberModal.fallbackSameBindingNamed",
                "该席位正在由原身份「{origin}」降级顶班于所选身份，直接保存无法清除顶班记录（草稿已保留）。请先回切原身份「{origin}」或改选其他身份后再保存。",
                { origin: originLabel },
              )
            : t(
                "written.memberModal.fallbackSameBinding",
                "该席位正在降级顶班于所选身份，直接保存无法清除顶班记录（草稿已保留）。请先回切原身份或改选其他身份后再保存。",
              ),
        );
        return;
      }
      if (reconciled.status === "conflict") {
        const liveSig = memberDraftContentSignature(reconciled.live);
        if (modal.conflictAckSig === liveSig) {
          reconciled = reconcileMemberModalEdit(members, modal.initial, nextItem, { forceOverwriteConflicts: true });
        } else {
          setModal((prev) => (prev ? { ...prev, conflictAckSig: liveSig } : prev));
          setModalErr(
            t(
              "written.memberModal.conflictOverwrite",
              "该成员在编辑期间已被更新（例如后台自动降级切换了身份），当前草稿已保留；请核对后关闭重开，或再次点击保存以当前草稿覆盖。",
            ),
          );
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
      onUpdate(matchedKey, {
        ...patch,
        memoryMode: appliedItem.memoryMode === "stateless" ? "stateless" : undefined,
      });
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
      toast.push({
        tone: "info",
        text: t("written.pendingSetup.openPathFallback", "请前往左侧「身份」为该身份配置 AI 引擎。"),
      });
    });
  };

  const renderEditDialog = () => {
    const editingMember = modal?.draft ?? null;
    const seatSetup = editingMember ? inspectMemberSeatSetup(editingMember, identities) : { pending: false };
    const matchedIdentity = editingMember ? identityByValue.get(editingMember.identityRef) : undefined;
    const matchedTargetId = matchedIdentity?.targetId;
    const matchedAdapterCap = matchedTargetId ? adapterCapabilities?.[matchedTargetId] : undefined;
    const permCapability = matchedAdapterCap ? { permissionModes: matchedAdapterCap.permissionModes } : undefined;
    const engineDisplayName = matchedAdapterCap?.displayName?.trim() || (matchedTargetId ? targetLabel(matchedTargetId) : undefined);
    const legacyInheritedMode =
      !portable &&
      editingMember &&
      modal?.mode === "edit" &&
      modal.initial.permissionMode === undefined &&
      editingMember.permissionMode === undefined
        ? resolveEffectivePermissionMode(editingMember, identities)
        : undefined;
    const displayedPermissionMode: ExecutionPermissionMode =
      editingMember?.permissionMode ?? legacyInheritedMode ?? "inherit";
    const missingIdentity = Boolean(editingMember?.identityRef && !matchedIdentity);
    const pendingLocalIdentity = Boolean(
      seatSetup.pending &&
      seatSetup.identityId &&
      seatSetup.matchedIdentity &&
      (seatSetup.reason === "pending-identity" || seatSetup.reason === "missing-harness"),
    );
    const hintSummary = editingMember
      ? formatMarketIdentityHintSummary(editingMember.identityHint, editingMember.recommendedHarness, targetLabel)
      : "";
    const isLead = Boolean(editingMember?.id.trim() && editingMember.id.trim() === leadMemberId);
    const customName = editingMember?.overrideName?.trim() ?? "";
    const inheritedName = matchedIdentity?.name.trim() ?? "";
    const previewName = editingMember ? memberDraftDisplayName(editingMember, identityByValue, "成员") : "";
    const hasNameOverride = Boolean(customName && (!inheritedName || customName !== inheritedName));

    return (
      <LightDialog
        open={Boolean(modal)}
        size="md"
        busy={modalBusy}
        eyebrow={
          editingMember
            ? t("written.memberModal.eyebrow", "成员配置 · {id}", {
                id: editingMember.id.trim() || t("written.memberModal.newMember", "新成员"),
              })
            : undefined
        }
        title={previewName || t("written.memberModal.titleFallback", "编辑成员席位")}
        onClose={requestCloseModal}
        onExited={() => { setDiscardConfirmOpen(false); setModalErr(""); }}
      >
        {editingMember && (
          <div className="sp-form">
            {!portable && isLead && editingMember.disabled && (
              <Notice tone="warn" text={t("written.groups.leadConflict", "请先在「基础与归属」更换负责人后再移除或停用当前负责人。")} />
            )}

            {/* 分区一：岗位定义（名称、职责、权限、记忆模式、手册与工具） */}
            <section className="written-role-modal-sec" data-member-modal-section="role">
              <div className="written-role-modal-sec-head">
                <span className="written-role-modal-sec-title">
                  {t("written.memberModal.secRole", "岗位定义")}
                </span>
                <span className="written-role-modal-sec-sub">
                  {t("written.memberModal.secRoleSub", "先定义本岗位职责、权限边界与记忆模式")}
                </span>
              </div>

              <div className="sp-form-row">
                <Field label={t("written.memberModal.fieldName", "岗位 / 成员名称")}>
                  <input
                    data-drawer-autofocus={modalSubmitAttempted ? undefined : ""}
                    className="sp-input"
                    value={editingMember.overrideName ?? ""}
                    placeholder={inheritedName || t("written.memberModal.fieldNamePh", "输入岗位或成员名称")}
                    onChange={(e) => patchModalDraft({ overrideName: e.target.value })}
                  />
                  <div className="written-inherit-status">
                    {hasNameOverride ? (
                      <>
                        <span className="written-inherit-pill is-overridden">
                          {t("written.memberModal.overridden", "已本岗位覆写")}
                        </span>
                        {customName.includes("{identity}") && previewName && (
                          <span className="written-inherit-pill">
                            {t("written.memberModal.placeholderPreview", "当前渲染：{name}", { name: previewName })}
                          </span>
                        )}
                        {inheritedName && (
                          <button
                            type="button"
                            className="written-inherit-reset"
                            onClick={() => patchModalDraft({ overrideName: "" })}
                          >
                            {t("written.memberModal.resetName", "恢复默认（{name}）", { name: inheritedName })}
                          </button>
                        )}
                      </>
                    ) : inheritedName ? (
                      <span className="written-inherit-pill">
                        {t("written.memberModal.inheritedName", "当前沿用主身份名「{name}」", { name: inheritedName })}
                      </span>
                    ) : (
                      <span className="written-inherit-muted">
                        {t("written.memberModal.inheritedNameEmpty", "留空将自动沿用下方主身份名称")}
                      </span>
                    )}
                  </div>
                </Field>
                <ResourceIdField
                  id="member-modal-id"
                  label={t("written.memberModal.fieldId", "岗位 ID")}
                  value={editingMember.id}
                  onChange={(nextId) => patchModalDraft({ id: nextId })}
                  sourceName={
                    modal?.mode === "add"
                      ? (editingMember.overrideName?.trim() || inheritedName || "")
                      : undefined
                  }
                  fallbackPrefix="member"
                  existingIds={members
                    .filter((m) => m.key !== editingMember.key && (modal?.mode === "add" || m.id.trim() !== modal?.initial.id.trim()))
                    .map((m) => m.id.trim())
                    .filter(Boolean)}
                  reservedIds={
                    modal?.mode === "edit" && modal.initial.persistedId === "secretary"
                      ? RESERVED_MEMBER_IDS_LEGACY
                      : RESERVED_MEMBER_IDS_ALL
                  }
                  required
                  showEmptyError={modalSubmitAttempted}
                  resetKey={`${modal?.mode ?? "closed"}:${editingMember.key}`}
                  placeholder={t("written.memberModal.fieldIdPh", "如 lead / dev1")}
                  hint={t("written.memberModal.fieldIdHint", "群聊 @ 与任务交办使用的唯一标识（仅小写字母、数字和连字符 -）。")}
                />
              </div>

              <AvatarPickerField
                key={editingMember.key}
                inputId="member-modal-avatar"
                label={t("written.memberModal.fieldAvatar", "岗位头像")}
                hint={t(
                  "written.memberModal.fieldAvatarHint",
                  "未覆写时直接沿用主身份头像；支持本地上传（超 512KB 自动压缩，上限 20MB）或 https:// 链接。",
                )}
                value={editingMember.overrideAvatar ?? ""}
                inheritedSrc={matchedIdentity?.avatar ?? ""}
                inheritedLabel={t("written.memberModal.inheritedAvatar", "沿用身份头像")}
                overriddenLabel={t("written.memberModal.overridden", "已本岗位覆写")}
                resetLabel={t("written.action.resetDefault", "恢复默认")}
                fallbackName={previewName}
                tone={isLead ? "seal" : "ink"}
                onChange={(val) => patchModalDraft({ overrideAvatar: val })}
                onBusyChange={setAvatarBusy}
              />

              {portable ? (
                <Field
                  label={
                    <>
                      {t("written.memberModal.fieldRole", "岗位职责短称")}
                      <AiContextIndicator
                        tooltip={t("written.aiTip.memberRole", "岗位职责短称会注入该成员与队友的系统提示词上下文")}
                      />
                    </>
                  }
                >
                  <input
                    className="sp-input"
                    value={editingMember.role}
                    placeholder={t("written.memberModal.fieldRolePh", "例如：主应用前端与公共底座开发")}
                    onChange={(e) => patchModalDraft({ role: e.target.value })}
                  />
                </Field>
              ) : (
                <div className="sp-form-row">
                  <Field
                    label={
                      <>
                        {t("written.memberModal.fieldRole", "岗位职责短称")}
                        <AiContextIndicator
                          tooltip={t("written.aiTip.memberRole", "岗位职责短称会注入该成员与队友的系统提示词上下文")}
                        />
                      </>
                    }
                  >
                    <input
                      className="sp-input"
                      value={editingMember.role}
                      placeholder={t("written.memberModal.fieldRolePh", "例如：主应用前端与公共底座开发")}
                      onChange={(e) => patchModalDraft({ role: e.target.value })}
                    />
                  </Field>
                  <Field label={t("written.memberModal.fieldCwd", "工作目录（选填）")}>
                    <input
                      className="sp-input sp-input--mono"
                      value={editingMember.cwd}
                      placeholder={t("written.memberModal.fieldCwdPh", "默认工作区根目录 .")}
                      onChange={(e) => patchModalDraft({ cwd: e.target.value })}
                    />
                  </Field>
                </div>
              )}

              {!portable && showLeadDispatchOnly && isLead && modal && (
                <LeadDispatchOnlySwitch id="member-modal-lead-dispatch-only" checked={modal.leadDispatchOnly} onChange={(v) => { setModal((prev) => (prev ? { ...prev, leadDispatchOnly: v } : prev)); }} />
              )}

              {/* 岗位执行权限 */}
              <PermissionModeField
                idPrefix="member-modal-perm"
                scope="seat"
                compact
                value={displayedPermissionMode}
                legacyInheritedMode={legacyInheritedMode}
                capability={permCapability}
                engineName={engineDisplayName}
                disabled={modalBusy}
                onChange={(permissionMode) => patchModalDraft({ permissionMode })}
              />

              {/* 岗位级会话记忆模式 */}
              <Field
                label={t("written.memberModal.fieldMemoryMode", "会话记忆模式")}
                hint={
                  editingMember.memoryMode === "stateless"
                    ? t(
                        "written.memberModal.memoryModeStatelessHint",
                        "每次从停机态唤醒接单自动开启全新空白会话（零历史继承），交卷空闲且无排队后自动停机回收；适合独立审查、裁判与单次核验岗位。",
                      )
                    : t(
                        "written.memberModal.memoryModeContinuousHint",
                        "保留连续会话上下文，持续推进多轮协作（默认模式）。",
                      )
                }
              >
                <div className="written-memory-mode-row" data-member-memory-mode={editingMember.memoryMode ?? "continuous"}>
                  <PaperSegmented<MemberMemoryMode>
                    size="small"
                    ariaLabel={t("written.memberModal.fieldMemoryMode", "会话记忆模式")}
                    value={editingMember.memoryMode === "stateless" ? "stateless" : "continuous"}
                    onChange={(nextMode) =>
                      patchModalDraft({ memoryMode: nextMode === "stateless" ? "stateless" : undefined })
                    }
                    options={[
                      { value: "continuous", label: t("written.memberModal.memoryContinuous", "连续记忆") },
                      { value: "stateless", label: t("written.memberModal.memoryStateless", "单次无记忆（自动换代）") },
                    ]}
                  />
                </div>
              </Field>

              <Field
                label={
                  <>
                    {t("written.memberModal.fieldManual", "岗位说明 / 员工手册（选填）")}
                    <AiContextIndicator
                      tooltip={t("written.aiTip.memberManual", "岗位说明 / 员工手册会直接注入该成员的系统提示词")}
                    />
                  </>
                }
                hint={t(
                  "written.memberModal.fieldManualHint",
                  "仅对本岗位生效，留空不注入；修改后下次启动或重启将自动开启新会话。",
                )}
              >
                <textarea
                  className="sp-textarea"
                  rows={4}
                  value={editingMember.instructions}
                  placeholder={t("written.memberModal.fieldManualPh", "填写该岗位的专属工作方式、边界或检查清单…")}
                  onChange={(e) => patchModalDraft({ instructions: e.target.value })}
                />
              </Field>

              <EffectiveToolsSection
                identityTools={matchedIdentity?.resolvedTools}
                identityRawTools={matchedIdentity?.tools}
                sharedTools={sharedTools}
                memberTools={editingMember.tools}
                toolsCatalog={toolsCatalog}
                loading={toolsLoading}
                targetId={matchedIdentity?.targetId}
                adapterCapabilities={adapterCapabilities}
                onChangeMemberTools={(tools) => patchModalDraft({ tools })}
              />
            </section>

            {/* 分区二：身份与降级梯队（主身份 + 串联替补卡片） */}
            <section
              id="member-modal-tier-section"
              tabIndex={-1}
              className="written-role-modal-sec"
              data-member-modal-section="tier"
            >
              <div className="written-role-modal-sec-head">
                <span className="written-role-modal-sec-title">
                  {t("written.memberModal.secTier", "身份与降级梯队")}
                </span>
                <span className="written-role-modal-sec-sub">
                  {t("written.memberModal.secTierSub", "指定本岗位的主身份，并按顺序串联额度耗尽时的替补身份")}
                </span>
              </div>

              <Field
                label={t("written.memberModal.fieldIdentity", "主身份")}
                required
                hint={t(
                  "written.memberModal.fieldIdentityHint",
                  "选定主身份后，未覆写的名称、头像及底层 AI 引擎与自带工具将自动沿用。",
                )}
              >
                <IdentitySelect
                  options={richIdentityOptions}
                  placeholder={t("written.memberModal.fieldIdentityPh", "请选择主身份")}
                  value={editingMember.identityRef}
                  emptyAction={makeEmptyScanAction(handleScanForModal)}
                  onChange={(val) => {
                    if (val === editingMember.identityRef) return;
                    const nextPrimary = resolvePrimaryIdentityId({ identityRef: val });
                    patchModalDraft({
                      identityRef: val,
                      fallbackOrigin: undefined,
                      fallbackIdentities: normalizeFallbackIdentities(editingMember.fallbackIdentities, nextPrimary),
                    });
                  }}
                  footerAction={{
                    label: "+ 快速派生身份",
                    onClick: () =>
                      openQuickDerive((created) => {
                        const nextRef = encodeIdentityRef({ identity: created.id });
                        patchModalDraft({
                          identityRef: nextRef,
                          fallbackOrigin: undefined,
                          fallbackIdentities: normalizeFallbackIdentities(editingMember.fallbackIdentities, created.id),
                        });
                      }),
                  }}
                />
                <EmptyEngineScanBar visible={richIdentityOptions.length === 0} onScan={handleScanForModal} />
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
                      {seatSetup.hasUsableFallback
                        ? t("written.pendingSetup.fallbackReadyBadge", "主待配 · 替补可用")
                        : t("written.pendingSetup.badge", "待配置")}
                    </span>
                    <span>
                      {seatSetup.hasUsableFallback
                        ? t(
                            "written.memberModal.pendingSetupFallbackReady",
                            "主身份「{name}」暂未配齐，但替补链已有可用身份「{fallback}」，运行态将自动顶班；你也可前往「身份」配齐主身份或改选其他身份。",
                            {
                              name: matchedIdentity?.name || seatSetup.identityId,
                              fallback: seatSetup.usableFallbackIdentity?.name || seatSetup.usableFallbackId || "",
                            },
                          )
                        : seatSetup.reason === "missing-harness"
                          ? t(
                              "written.memberModal.missingHarnessIdentity",
                              "当前绑定的身份「{name}」所指向的 AI 引擎已失效或未登记；请前往「身份」重新绑定引擎，或在此改选其他已就绪身份。",
                              { name: matchedIdentity?.name || seatSetup.identityId },
                            )
                          : t(
                              "written.memberModal.pendingSetupIdentity",
                              "当前绑定的身份「{name}」尚未在「身份」配置 AI 引擎；可直接保存稍后配齐，或前往「身份」绑定引擎。",
                              { name: matchedIdentity?.name || seatSetup.identityId },
                            )}
                    </span>
                  </div>
                  {bridge && (
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => openIdentityInPath(seatSetup.identityId!)}
                    >
                      {t("written.pendingSetup.openInPath", "前往身份配置")}
                    </Button>
                  )}
                </div>
              )}

              {missingIdentity && (
                <Notice
                  tone={portable || editingMember.identityRef.startsWith("identity:") || seatSetup.hasUsableFallback ? "info" : "warn"}
                  text={
                    seatSetup.hasUsableFallback
                      ? t(
                          "written.memberModal.missingIdentityFallbackReady",
                          "原主身份「{ref}」本机暂未就绪，但替补链已有可用身份「{fallback}」，运行态将自动由替补顶班；可直接保存或改选其他身份。",
                          {
                            ref: editingMember.identityRef.startsWith("identity:")
                              ? editingMember.identityRef.slice("identity:".length)
                              : editingMember.identityRef,
                            fallback: seatSetup.usableFallbackIdentity?.name || seatSetup.usableFallbackId || "",
                          },
                        )
                      : editingMember.identityRef.startsWith("identity:")
                        ? t(
                            "written.memberModal.pendingIdentity",
                            "原绑定的身份「{ref}」本机暂未安装（待配）；可直接保存稍后配齐，或立即改选其他可用身份。",
                            { ref: editingMember.identityRef.slice("identity:".length) },
                          )
                        : portable
                          ? t(
                              "written.memberModal.pendingHarnessTemplate",
                              "原模板记录的引擎「{ref}」本机暂未登记（待配置）；请改选本机已就绪身份或先扫描登记引擎。",
                              { ref: editingMember.identityRef.slice("harness:".length) || editingMember.identityRef },
                            )
                          : t(
                              "written.memberModal.missingIdentity",
                              "原绑定的身份「{ref}」已不存在，请重新选择可用身份后再保存。",
                              { ref: editingMember.identityRef },
                            )
                  }
                />
              )}

              {(() => {
                const editingLocalTarget = resolveLocalIdentityTarget(editingMember.identityRef, identities);
                return (
                  <IdentityEffectiveSummary
                    identity={matchedIdentity}
                    workspaceRoot={workspaceRoot}
                    memberCwd={editingMember.cwd}
                    onViewIdentity={
                      bridge && editingLocalTarget
                        ? () => openIdentityInPath(editingLocalTarget.itemId)
                        : undefined
                    }
                  />
                );
              })()}

              <MemberFallbackChainField
                identityRef={editingMember.identityRef}
                fallbackOrigin={portable ? undefined : editingMember.fallbackOrigin}
                fallbackIdentities={editingMember.fallbackIdentities}
                fallbackIdentityHints={editingMember.fallbackIdentityHints}
                identities={identities}
                disabled={modalBusy}
                onViewIdentity={bridge ? openIdentityInPath : undefined}
                onChange={(fallbackIdentities) => patchModalDraft({ fallbackIdentities })}
              />
            </section>

            {saveBusy && !modalSaving && <Notice tone="info" text="另一项配置正在保存，请稍候完成后再保存当前改动（草稿已保留）。" />}

            <div className="written-member-drawer-foot">
              <div className="written-inline-actions">
                {!portable && (
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={modalBusy || Boolean(isLead && !editingMember.disabled)}
                    title={isLead && !editingMember.disabled ? t("written.memberModal.disableLeadTip", "请先更换负责人再停用") : undefined}
                    onClick={() => patchModalDraft({ disabled: !editingMember.disabled })}
                  >
                    {editingMember.disabled
                      ? t("written.memberModal.enableSeat", "重新启用")
                      : t("written.memberModal.disableSeat", "停用该席位")}
                  </Button>
                )}
                {modal?.mode === "edit" && (
                  <Button
                    size="small"
                    variant="danger"
                    disabled={modalBusy || members.length <= 1}
                    onClick={() => setRemoveTarget(editingMember)}
                  >
                    {t("written.memberModal.removeSeat", "移除成员")}
                  </Button>
                )}
              </div>
              <div className="written-inline-actions">
                <Button size="small" variant="quiet" disabled={modalBusy} onClick={requestCloseModal}>
                  {t("written.action.cancel", "取消")}
                </Button>
                <Button size="small" variant="primary" busy={modalSaving || saveBusy} disabled={modalBusy} onClick={() => void applyModalAndClose()}>
                  {modal?.mode === "add"
                    ? (directSave ? t("written.memberModal.addSaveDone", "添加并保存") : t("written.memberModal.addDone", "加入成员列表"))
                    : (directSave ? t("written.memberModal.saveDone", "保存改动") : t("written.memberModal.done", "应用改动"))}
                </Button>
              </div>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={discardConfirmOpen}
          title={t("written.memberModal.discardTitle", "放弃未保存的成员改动？")}
          text={t("written.memberModal.discardText", "当前成员表单有尚未应用的编辑，关闭弹窗将丢失这些改动。")}
          confirmLabel={t("written.memberModal.discardOk", "放弃改动")}
          cancelLabel={t("written.memberModal.keepEditing", "继续编辑")}
          danger
          onConfirm={closeModalImmediate}
          onCancel={() => setDiscardConfirmOpen(false)}
        />
      </LightDialog>
    );
  };

  return (
    <ConfigSectionCard
      title={title ?? t("written.groups.secMembers.title", "成员配置")}
      count={members.length}
      dirty={dirty}
      badge={badge}
      subtitle={subtitle ?? t("written.groups.secMembers.sub", "维护各席位身份、职责短称、员工手册与岗位工具，修改后随页面底部「保存」统一生效。")}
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
          <Button size="small" onClick={handleAddMember}>
            <Icon name="plus" />
            <span>{t("written.groups.secMembers.add", "添加成员")}</span>
          </Button>
        </div>
      }
    >
      {identities.length === 0 && (
        <EmptyEngineScanBar visible onScan={handleScanForCard} />
      )}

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
            (portable ||
              seatSetup.reason === "pending-identity" ||
              seatSetup.reason === "missing-identity" ||
              Boolean(seatSetup.reason === "missing-harness" && seatSetup.matchedIdentity));
          const isHardError = !isFallbackReady && !isPendingTone && missingIdentity;
          const isLead = Boolean(member.id.trim() && member.id.trim() === leadMemberId);
          const isPatrol = Boolean(patrolMemberId && member.id.trim() && member.id.trim() === patrolMemberId);
          const isStateless = member.memoryMode === "stateless";
          const effectiveToolCount =
            (matchedIdentity?.resolvedTools?.length ?? matchedIdentity?.tools?.length ?? 0) +
            sharedTools.length +
            member.tools.length;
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
          const tileHintSummary = formatMarketIdentityHintSummary(
            member.identityHint,
            member.recommendedHarness,
            targetLabel,
          );
          const effectiveFallbackOrigin = portable ? undefined : member.fallbackOrigin;
          const primaryIdentityRef = resolvePrimaryIdentityRef({
            identityRef: member.identityRef,
            fallbackOrigin: effectiveFallbackOrigin,
          });
          const primaryIdentityInfo =
            identityByValue.get(primaryIdentityRef) ??
            resolvePrimaryIdentityCandidate({
              identityRef: member.identityRef,
              fallbackOrigin: effectiveFallbackOrigin,
              identities,
            });
          const hasActiveFallback = chain.fallbacks.some((f) => f.active);
          const primaryOnDuty = !member.fallbackOrigin && !hasActiveFallback && !chain.primary.pending;
          const allTierNodes = [chain.primary, ...chain.fallbacks];
          const describeNodeMeta = (nodeId: string, role: "primary" | "fallback") => {
            const ident =
              role === "primary"
                ? primaryIdentityInfo ??
                  identities.find((i) => i.ref?.identity === nodeId || i.ref?.harness === nodeId)
                : identities.find((i) => i.ref?.identity === nodeId);
            if (!ident) return "";
            const engine = ident.targetId
              ? targetLabel(ident.targetId)
              : ident.harnessId
                ? targetLabel(ident.harnessId)
                : "";
            return [engine, ident.model, ident.reasoningEffort].filter(Boolean).join(" · ");
          };
          const localJumpTarget = resolveLocalIdentityTarget(primaryIdentityRef, identities);

          return (
            <div
              key={member.key}
              className={`written-member-tile written-role-card${member.disabled ? " is-disabled" : ""}${isHardError ? " is-error" : isPendingTone ? " is-pending" : ""}`}
              data-member-pending={seatSetup.pending ? "true" : undefined}
              data-member-memory-mode={isStateless ? "stateless" : "continuous"}
            >
              {/* 第一层：岗位分区头 */}
              <div className="written-role-head">
                <button
                  type="button"
                  className="written-role-head-hit"
                  onClick={() => openEditModal(member)}
                >
                  <AvatarBadge
                    src={member.overrideAvatar?.trim() || matchedIdentity?.avatar}
                    name={displayName}
                    size="s"
                    tone={isLead ? "seal" : "ink"}
                  />
                  <div className="written-role-head-copy">
                    <div className="written-role-head-title-row">
                      <span className="written-member-tile-name">{displayName}</span>
                      <span className="written-member-tile-id">
                        {member.id.trim() || t("written.memberModal.noId", "未设 ID")}
                      </span>
                      <StatusBadge
                        tone={
                          isHardError
                            ? "error"
                            : isFallbackReady
                              ? "info"
                              : isPendingTone
                                ? "waiting"
                                : !portable && member.disabled
                                  ? "idle"
                                  : "ok"
                        }
                        plain
                      >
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
                      {effectivePerm && (
                        <span
                          className={`written-tile-tag is-perm is-${effectivePerm}`}
                          title={permissionModeLabel(effectivePerm)}
                        >
                          {permissionModeBadgeLabel(effectivePerm)}
                        </span>
                      )}
                      {isStateless && (
                        <span
                          className="written-tile-tag is-stateless"
                          title={t("written.memberModal.memoryModeStatelessHint", "每次唤醒空白开局，交卷空闲自动停机回收")}
                        >
                          {t("written.memberModal.tagStateless", "单次无记忆")}
                        </span>
                      )}
                      {effectiveToolCount > 0 && (
                        <span className="written-tile-tag">
                          {t("written.memberModal.tagTools", "{n} 工具", { n: effectiveToolCount })}
                        </span>
                      )}
                      {hasManual && <span className="written-tile-tag">{t("written.memberModal.tagManual", "含手册")}</span>}
                    </div>
                  </div>
                </button>
                <div className="written-role-head-ops">
                  <Button size="small" variant="quiet" onClick={() => openEditModal(member)}>
                    {t("written.action.edit", "编辑")}
                  </Button>
                  {!portable && (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={Boolean(isLead && !member.disabled) || saveBusy}
                      onClick={() => {
                        if (!saveBusy) onUpdate(member.key, { disabled: !member.disabled });
                      }}
                    >
                      {member.disabled ? t("written.action.enable", "启用") : t("written.action.disable", "停用")}
                    </Button>
                  )}
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={members.length <= 1 || removing || saveBusy}
                    onClick={() => setRemoveTarget(member)}
                  >
                    {t("written.action.remove", "移除")}
                  </Button>
                </div>
              </div>

              {/* 第二层：岗位下方平铺串联身份梯队卡片 */}
              <div
                className="written-role-tier-wrap"
                data-member-fallback-chain="true"
                data-role-tier-rail="true"
                data-chain-fallback-count={chain.fallbacks.length}
                data-chain-preview-count={chain.preview.length}
              >
                <PaperTooltip label={chain.tooltip} className="written-member-chain-tip-anchor">
                  <div className="written-role-tier-rail" aria-label={chain.tooltip}>
                    {allTierNodes.map((node, nodeIdx) => {
                      const isOnDuty = node.role === "primary" ? primaryOnDuty : node.active;
                      const meta = describeNodeMeta(node.id, node.role);
                      const jumpId =
                        node.role === "primary"
                          ? localJumpTarget?.itemId
                          : !node.pending && node.id
                            ? node.id
                            : undefined;
                      return (
                        <div key={`${node.role}-${node.id}-${node.rank}`} className="written-role-tier-seg">
                          {nodeIdx > 0 && (
                            <span className="written-fb-tier-arrow" aria-hidden="true">→</span>
                          )}
                          <div
                            className={`written-tier-card${node.role === "primary" ? " is-primary" : " is-fallback"}${isOnDuty ? " is-active" : ""}${node.pending ? " is-pending" : ""}`}
                            data-chain-role={node.role}
                            data-tier-active={isOnDuty ? "true" : undefined}
                            onClick={() => openEditModal(member, "member-modal-tier-section")}
                          >
                            <div className="written-tier-card-top">
                              <span className={`written-fb-tier-badge${node.role === "primary" ? " is-primary" : ""}`}>
                                {node.role === "primary"
                                  ? member.fallbackOrigin
                                    ? t("written.fallback.chain.primaryOriginTag", "原身份")
                                    : t("written.fallback.chain.primaryTag", "主身份")
                                  : t("written.fallback.chain.backupRank", "替补 {n}", { n: node.rank })}
                              </span>
                              {isOnDuty && (
                                <span className={node.role === "primary" ? "written-fb-tier-state is-on-duty" : "written-mcompact-fallback-pill"}>
                                  {node.role === "primary"
                                    ? t("written.fallback.chain.tagOnDuty", "在岗")
                                    : t("written.fallback.chain.tagActive", "顶班中")}
                                </span>
                              )}
                              {node.pending && (
                                <span className="written-fb-pending-pill">
                                  {t("written.fallback.chain.pillPending", "待配")}
                                </span>
                              )}
                              {bridge && jumpId && (
                                <button
                                  type="button"
                                  className="written-fb-op-btn is-jump written-fb-tier-head-jump"
                                  data-action={node.role === "primary" ? "view-member-identity" : "view-fallback-identity"}
                                  title={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: node.displayName })}
                                  aria-label={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: node.displayName })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openIdentityInPath(jumpId);
                                  }}
                                >
                                  ↗
                                </button>
                              )}
                            </div>
                            <div className="written-tier-card-name" title={node.displayName}>
                              {node.displayName}
                            </div>
                            {meta && (
                              <div className="written-tier-card-meta" title={meta}>
                                {meta}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    <div className="written-role-tier-seg">
                      <span className="written-fb-tier-arrow" aria-hidden="true">→</span>
                      <button
                        type="button"
                        className="written-tier-card-add"
                        data-action="add-member-fallback"
                        onClick={() => openEditModal(member, "member-modal-tier-section")}
                      >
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
            </div>
          );
        })}
      </div>

      {footerNotice}
      {renderEditDialog()}
      <ConfirmDialog
        open={Boolean(removeTarget)}
        title={removeTarget ? t("written.memberModal.removeTitle", "移除成员「{name}」？", { name: memberDraftDisplayName(removeTarget, identityByValue, "成员") }) : ""}
        text={removeTarget ? (directSave ? t("written.memberModal.removeText", "移除成员「{name}」后，该成员将退出本项目组并停止运行中的会话；历史群聊消息与上下文记录保留。", { name: memberDraftDisplayName(removeTarget, identityByValue, "成员") }) : t("written.memberModal.removeDraftText", "确认后将从当前建组草稿移除成员「{name}」。", { name: memberDraftDisplayName(removeTarget, identityByValue, "成员") })) : ""}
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
