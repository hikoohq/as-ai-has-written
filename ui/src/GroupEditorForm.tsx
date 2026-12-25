import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SandboxFileScope } from "@hikoo-core/ai-law-contracts";
import {
  AdvancedSection,
  ConfigSubTabPanel,
  ConfigSubTabs,
  deepEqualSlice,
  focusFormField,
  Notice,
  PageSaveBar,
  usePageDraftState,
  usePaperToast,
  usePersistedSubView,
  useUiBridge,
  useUiLocale,
  type ConfigSubTabItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import { buildSecretarySelectOptions, GroupBasicGovernanceSection, GroupGovernanceFields } from "./GroupBasicGovernanceSection.js";
import {
  buildIdleWatchMemberItems,
  buildPatrolTargetNoticeText,
  buildPatrolTargetSelectOptions,
  GroupCollabAdvancedFields,
  GroupCollabPolicySection,
  GroupCollabPrimaryFields,
  SkillGuardBanner,
} from "./GroupCollabPolicySection.js";
import { GroupCreateInitialTaskRow, resolveEffectiveCreateStartMode } from "./GroupCreateInitialTaskRow.js";
import {
  decodeIdentityRef,
  encodeIdentityRef,
  GroupMemberFields,
  makeMemberDraft,
  memberDraftDisplayName,
  resolveMemberNamesForSave,
  type MemberDraft,
} from "./GroupMemberFields.js";
import { computeCollabFieldErrors, parseGroupCollabSlice, parseGroupMembersSlice } from "./group-editor-validators.js";
import { GroupSourceBar, type PortableGroupSeed } from "./GroupSourceBar.js";
import {
  equalCollabSlice,
  equalGroupDraft,
  equalMemberDrafts,
  GROUP_SUB_TABS,
  groupToBasicSlice,
  groupToCollabSlice,
  normalizePathForMatch,
  pickDefaultAvailableWorkspace,
  pickDefaultEnabledSecretaryId,
  resolveLocalizedDefaultRules,
  seedToBasicSlice,
  seedToCollabSlice,
  type GroupBasicSlice,
  type GroupCollabSlice,
  type GroupDraftPreview,
  type GroupPageDraft,
  type GroupSubTab,
  type GroupUpdateResult,
} from "./group-editor-draft.js";
import {
  buildBasicGovernanceSummary,
  buildCollabAdvancedSummary,
  buildGroupPayload,
  computeUnsupportedSkillGuard,
} from "./group-editor-model.js";
import { t } from "./i18n.js";
import { hasAuthQuotaError } from "./identity-options.js";
import {
  resolveInlineWorkspaceForSubmit,
  validateInlineWorkspaceBeforeSubmit,
} from "./inline-workspace-submit.js";
import {
  isOrgChartConflictError,
  OrgChartEditorSection,
  useOrgChartDraft,
  type GroupOrgChartUpdateInput,
} from "./OrgChartEditorSection.js";
import {
  clearStaleSubViewHash,
  type AdapterCapabilitiesMap,
  type Group,
  type GroupMember,
  type GroupSummary,
  type IdentityOption,
  type MemberStatusItem,
  type SecretarySummary,
  type ToolCatalog,
  type ToolSelection,
  type WorkspaceItem,
} from "./types.js";
import {
  recordRecentWorkspace,
  toWorkspaceSelectOption,
  useWrittenIdentityContext,
  type WorkspaceOption,
  type WorkspaceQuickCreateInput,
  type WorkspaceSelectHandle,
} from "./v21-widgets.js";
import { formatWrittenError as formatVortexError } from "./written-errors.js";

export type { GroupDraftPreview, GroupUpdateResult };

const OFFICIAL_LEAD_SKILL_ID = "hikoo-group-lead";
const EMPTY_STATUS_MAP: ReadonlyMap<string, MemberStatusItem> = new Map();

export interface GroupEditorFormProps {
  active: boolean;
  mode: "create" | "edit";
  editing: GroupSummary | null;
  editingGroup: Group | null;
  initialSeed?: PortableGroupSeed | null;
  initialSeedLabel?: string;
  initialRootPath?: string;
  initialPrefillSeq?: number;
  prefillBanner?: string;
  closeOnCreate?: boolean;
  framedScroll?: boolean;
  initialSubTab?: GroupSubTab;
  initialFocusMemberId?: string;
  initialFocusSeq?: number;
  justCreated?: boolean;
  headerNotice?: ReactNode;
  enableOrgChart?: boolean;
  memberAvatars?: ReadonlyMap<string, string>;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  groups: GroupSummary[];
  workspaces: WorkspaceItem[];
  identities: IdentityOption[];
  toolsCatalog?: ToolCatalog;
  catalogLoading?: boolean;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  secretaries?: SecretarySummary[];
  saveRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewChange?: (preview: GroupDraftPreview) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onRefreshCatalog?: () => Promise<unknown> | void;
  onSubmitCreate: (payload: Record<string, unknown>) => Promise<string>;
  onSubmitUpdate: (workspaceId: string, group: Group, orgChart?: GroupOrgChartUpdateInput) => Promise<GroupUpdateResult | void>;
  onStatus?: (text: string, error?: boolean) => void;
}

export function GroupEditorForm(props: GroupEditorFormProps) {
  const {
    active, mode, editing, editingGroup, initialSeed = null, initialSeedLabel, initialRootPath,
    initialPrefillSeq = 0, prefillBanner, closeOnCreate = true, framedScroll = false, initialSubTab,
    initialFocusMemberId, initialFocusSeq = 0, justCreated = false, headerNotice, enableOrgChart = false,
    memberAvatars, statuses, groups, workspaces, identities, toolsCatalog, catalogLoading = false,
    adapterCapabilities, defaultRules = "", secretaries = [], saveRef, onCancel, onDirtyChange,
    onPreviewChange, onOpenWorkspace, onRefreshCatalog, onSubmitCreate, onSubmitUpdate, onStatus,
  } = props;

  const bridge = useUiBridge();
  const locale = useUiLocale();
  const toast = usePaperToast();
  const isCreate = mode === "create";

  const [localCreatedWorkspaces, setLocalCreatedWorkspaces] = useState<WorkspaceItem[]>([]);
  const [unarchivedWorkspaceIds, setUnarchivedWorkspaceIds] = useState<string[]>([]);
  const [prefillCreateRoot, setPrefillCreateRoot] = useState("");
  const [openCreateSeq, setOpenCreateSeq] = useState(0);
  const [initialTaskTitle, setInitialTaskTitle] = useState("");
  const [initialTaskNote, setInitialTaskNote] = useState("");
  const [createStartMode, setCreateStartMode] = useState<"none" | "lead" | "all">("none");
  const [createStartModeTouched, setCreateStartModeTouched] = useState(false);
  const [createFileScope, setCreateFileScope] = useState<SandboxFileScope>("workspace");

  const lifecycleOptions = useMemo(
    () => [
      { value: "active", label: t("written.groups.lifecycle.active", "进行中") },
      { value: "paused", label: t("written.groups.lifecycle.paused", "已暂停") },
      { value: "completed", label: t("written.groups.lifecycle.completed", "已完成") },
    ],
    [locale],
  );

  const effectiveWorkspaces = useMemo(() => {
    const unarchivedSet = new Set(unarchivedWorkspaceIds);
    const known = new Set(workspaces.map((w) => w.id));
    const merged = [...localCreatedWorkspaces.filter((w) => !known.has(w.id)), ...workspaces];
    return unarchivedSet.size === 0 ? merged : merged.map((w) => (unarchivedSet.has(w.id) ? { ...w, archived: false } : w));
  }, [localCreatedWorkspaces, unarchivedWorkspaceIds, workspaces]);

  const relayWorkspaceIds = useMemo(() => new Set(effectiveWorkspaces.filter((w) => w.hasRelay).map((w) => w.id)), [effectiveWorkspaces]);
  const availableWorkspaces = useMemo(() => {
    const used = new Set(groups.map((g) => g.workspaceId));
    return effectiveWorkspaces.filter((w) => !used.has(w.id) && !w.hasRelay);
  }, [effectiveWorkspaces, groups]);

  const { quotaMap, quotaAccounts } = useWrittenIdentityContext();
  const defaultIdentityRef = useMemo(() => {
    const found =
      identities.find((i) => i.issues.length === 0 && !hasAuthQuotaError(i, quotaMap, quotaAccounts)) ??
      identities.find((i) => i.issues.length === 0) ??
      identities[0];
    return found ? encodeIdentityRef(found.ref) : "";
  }, [identities, quotaMap, quotaAccounts]);

  const knownIdentityRefs = useMemo(() => new Set(identities.map((i) => encodeIdentityRef(i.ref))), [identities]);
  const knownNamedIdentityIds = useMemo(
    () => new Set(identities.map((i) => i.ref.identity?.trim()).filter((id): id is string => Boolean(id))),
    [identities],
  );
  const identityByValue = useMemo(() => new Map(identities.map((i) => [encodeIdentityRef(i.ref), i])), [identities]);

  const makeBlankLeadMembers = useCallback((): MemberDraft[] => {
    const hasLeadSkill = Boolean(toolsCatalog?.skills.some((s) => s.id === OFFICIAL_LEAD_SKILL_ID));
    const defaultTarget = identityByValue.get(defaultIdentityRef)?.targetId;
    const defaultLeadTools: ToolSelection[] =
      hasLeadSkill && (!defaultTarget || adapterCapabilities?.[defaultTarget]?.skills !== false)
        ? [{ kind: "skill", id: OFFICIAL_LEAD_SKILL_ID }]
        : [];
    return [makeMemberDraft({ id: "lead", name: "", role: t("written.groups.defaultLeadRole", "统筹推进"), tools: defaultLeadTools }, defaultIdentityRef, identities)];
  }, [adapterCapabilities, defaultIdentityRef, identities, identityByValue, locale, toolsCatalog?.skills]);

  const entityKey = useMemo(() => {
    if (!active) return null;
    if (mode === "edit") return editing && editingGroup ? `edit:${editing.workspaceId}` : null;
    return initialSeed ? `create:seed:${initialSeedLabel ?? initialSeed.name}` : "create:blank";
  }, [active, mode, editing?.workspaceId, Boolean(editingGroup), initialSeed, initialSeedLabel]);

  const latestServerGroupRef = useRef<Group | null>(editingGroup);
  if (mode === "edit" && editingGroup) latestServerGroupRef.current = editingGroup;

  const defaultSecretaryId = useMemo(() => pickDefaultEnabledSecretaryId(secretaries), [secretaries]);
  const effectiveDefaultRules = useMemo(
    () => resolveLocalizedDefaultRules(locale, defaultRules),
    [locale, defaultRules],
  );

  const serverDraft = useMemo<GroupPageDraft>(() => {
    if (mode === "edit" && editingGroup) {
      return {
        basic: groupToBasicSlice(editingGroup),
        members: editingGroup.members.map((m) => makeMemberDraft(m, defaultIdentityRef, identities, { persistedId: m.id })),
        collab: groupToCollabSlice(editingGroup),
      };
    }
    if (initialSeed) {
      return {
        basic: seedToBasicSlice(initialSeed, defaultSecretaryId),
        members: initialSeed.members.length > 0 ? initialSeed.members.map((m) => makeMemberDraft(m, "", identities)) : makeBlankLeadMembers(),
        collab: seedToCollabSlice(initialSeed),
      };
    }
    return {
      basic: groupToBasicSlice(null, "lead", defaultSecretaryId),
      members: makeBlankLeadMembers(),
      collab: groupToCollabSlice(null, effectiveDefaultRules),
    };
  }, [mode, editingGroup, initialSeed, defaultSecretaryId, defaultIdentityRef, identities, effectiveDefaultRules, makeBlankLeadMembers]);

  const pageDraft = usePageDraftState<GroupPageDraft>(serverDraft, { entityKey, isEqual: equalGroupDraft });

  const initWsChoice = initialSeed ? "" : pickDefaultAvailableWorkspace(availableWorkspaces);
  const [workspaceChoice, setWorkspaceChoice] = useState(initWsChoice);
  const workspaceSelectRef = useRef<WorkspaceSelectHandle | null>(null);
  const createWsBaselineRef = useRef({ workspaceChoice: initWsChoice });
  const consumedPrefillSeqRef = useRef(0);
  const consumedFocusSeqRef = useRef(0);

  const [subTab, setSubTab] = usePersistedSubView<GroupSubTab>("hikoo.subview.written-groups.tab", GROUP_SUB_TABS, "basic");
  const [createGovOpen, setCreateGovOpen] = useState(false);
  const [createCollabOpen, setCreateCollabOpen] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [saving, setSavingState] = useState(false);
  const savingRef = useRef(false);
  const setSaving = (next: boolean) => { savingRef.current = next; setSavingState(next); };
  const [saveError, setSaveError] = useState("");
  const [basicSubmitAttempted, setBasicSubmitAttempted] = useState(false);
  const [collabSubmitAttempted, setCollabSubmitAttempted] = useState(false);
  const memberOpenSeqRef = useRef(0);
  const [memberModalRequest, setMemberModalRequest] = useState<{ target: string; seq: number; focusId?: string } | null>(null);
  const genRef = useRef(0);

  const clearSaveError = useCallback(() => setSaveError(""), []);
  const patchBasic = useCallback((patch: Partial<GroupBasicSlice>) => {
    setSaveError("");
    pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, ...patch } }));
  }, [pageDraft]);
  const setBasicDraft = useCallback((updater: GroupBasicSlice | ((prev: GroupBasicSlice) => GroupBasicSlice)) => {
    setSaveError("");
    pageDraft.setDraft((prev) => ({ ...prev, basic: typeof updater === "function" ? updater(prev.basic) : updater }));
  }, [pageDraft]);
  const setMembersDraft = useCallback((updater: MemberDraft[] | ((prev: MemberDraft[]) => MemberDraft[])) => {
    setSaveError("");
    pageDraft.setDraft((prev) => ({ ...prev, members: typeof updater === "function" ? updater(prev.members) : updater }));
  }, [pageDraft]);
  const patchCollab = useCallback((patch: Partial<GroupCollabSlice>) => {
    setSaveError("");
    pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, ...patch } }));
  }, [pageDraft]);
  const setCollabDraft = useCallback((updater: GroupCollabSlice | ((prev: GroupCollabSlice) => GroupCollabSlice)) => {
    setSaveError("");
    pageDraft.setDraft((prev) => ({ ...prev, collab: typeof updater === "function" ? updater(prev.collab) : updater }));
  }, [pageDraft]);

  const reportSaveError = useCallback(
    (text: string, opts?: { fieldId?: string; tab?: GroupSubTab }) => {
      if (!text) return;
      setSaveError(text);
      const fieldId = opts?.fieldId;
      if (isCreate && fieldId) {
        if (fieldId === "grp-lifecycle" || fieldId === "grp-secretary" || fieldId.startsWith("grp-lead-")) setCreateGovOpen(true);
        if (fieldId === "grp-session-rotate-mb" || fieldId === "grp-rules" || fieldId.startsWith("grp-idle") || fieldId.startsWith("grp-lane") || fieldId.startsWith("grp-patrol") || fieldId.startsWith("grp-fallback")) {
          setCreateCollabOpen(true);
        }
      }
      if (!isCreate && opts?.tab) setSubTab(opts.tab);
      if (fieldId && !focusFormField(fieldId)) window.setTimeout(() => focusFormField(fieldId), 0);
    },
    [isCreate, setSubTab],
  );

  useEffect(() => {
    genRef.current += 1;
    setCreateGovOpen(false);
    setCreateCollabOpen(false);
    setAvatarBusy(false);
    setSaving(false);
    setSaveError("");
    setBasicSubmitAttempted(false);
    setCollabSubmitAttempted(false);
    setMemberModalRequest(null);
    if (isCreate) {
      const nextWs = initialSeed ? "" : pickDefaultAvailableWorkspace(availableWorkspaces);
      setWorkspaceChoice(nextWs);
      setLocalCreatedWorkspaces([]);
      setUnarchivedWorkspaceIds([]);
      setPrefillCreateRoot("");
      createWsBaselineRef.current = { workspaceChoice: nextWs };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityKey]);

  useEffect(() => {
    if (!isCreate || !initialPrefillSeq || initialPrefillSeq === consumedPrefillSeqRef.current) return;
    consumedPrefillSeqRef.current = initialPrefillSeq;
    const rawRoot = initialRootPath?.trim() ?? "";
    if (!rawRoot) return;
    const norm = normalizePathForMatch(rawRoot);
    const matchedWs = availableWorkspaces.find((w) => normalizePathForMatch(w.rootPath) === norm);
    if (matchedWs) {
      setWorkspaceChoice(matchedWs.id);
      setPrefillCreateRoot("");
      if (!pageDraft.draft.basic.groupName.trim()) patchBasic({ groupName: matchedWs.name });
      return;
    }
    const seg = norm.split(/[/\\]/).filter(Boolean).pop() ?? "";
    setWorkspaceChoice("");
    setPrefillCreateRoot(rawRoot);
    setOpenCreateSeq((prev) => prev + 1);
    if (seg && !pageDraft.draft.basic.groupName.trim()) patchBasic({ groupName: seg });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCreate, initialPrefillSeq, initialRootPath, availableWorkspaces]);

  useEffect(() => {
    if (!active || isCreate || !editingGroup || !initialFocusSeq || consumedFocusSeqRef.current === initialFocusSeq) return;
    consumedFocusSeqRef.current = initialFocusSeq;
    if (initialSubTab || initialFocusMemberId) setSubTab(initialSubTab ?? "members");
    if (initialFocusMemberId) setMemberModalRequest({ target: initialFocusMemberId, seq: ++memberOpenSeqRef.current });
  }, [active, isCreate, editingGroup, initialFocusSeq, initialSubTab, initialFocusMemberId, setSubTab]);

  const resetBlankCreate = useCallback(() => {
    setWorkspaceChoice(pickDefaultAvailableWorkspace(availableWorkspaces));
    setPrefillCreateRoot("");
    setSaveError("");
    pageDraft.setDraft({
      basic: groupToBasicSlice(null, "lead", defaultSecretaryId),
      members: makeBlankLeadMembers(),
      collab: groupToCollabSlice(null, effectiveDefaultRules),
    });
    setBasicSubmitAttempted(false);
    setCollabSubmitAttempted(false);
  }, [availableWorkspaces, effectiveDefaultRules, defaultSecretaryId, makeBlankLeadMembers, pageDraft]);

  const applySeed = useCallback((seed: PortableGroupSeed) => {
    setWorkspaceChoice("");
    setPrefillCreateRoot("");
    setSaveError("");
    pageDraft.setDraft({
      basic: seedToBasicSlice(seed, defaultSecretaryId),
      members: seed.members.length > 0 ? seed.members.map((m) => makeMemberDraft(m, "", identities)) : makeBlankLeadMembers(),
      collab: seedToCollabSlice(seed),
    });
    setBasicSubmitAttempted(false);
    setCollabSubmitAttempted(false);
  }, [defaultSecretaryId, identities, makeBlankLeadMembers, pageDraft]);

  const liveGroupForOrgChart = useMemo<Group | null>(() => {
    if (isCreate || !editingGroup) return null;
    const seen = new Set<string>();
    const draftMembers: GroupMember[] = [];
    for (const m of pageDraft.draft.members) {
      const mId = m.id.trim();
      if (!mId || seen.has(mId)) continue;
      seen.add(mId);
      const decoded = decodeIdentityRef(m.identityRef);
      const matchedIdentity = identityByValue.get(m.identityRef);
      const resolvedNames = resolveMemberNamesForSave(m, matchedIdentity?.name);
      draftMembers.push({
        id: mId,
        name: resolvedNames.name || mId,
        ...(resolvedNames.overrideName ? { overrideName: resolvedNames.overrideName } : {}),
        ...(m.overrideAvatar?.trim() ? { overrideAvatar: m.overrideAvatar.trim() } : {}),
        role: m.role.trim(),
        ...decoded,
        ...(m.disabled ? { disabled: true } : {}),
      });
    }
    const membersToUse = draftMembers.length > 0 ? draftMembers : editingGroup.members;
    const activeIds = membersToUse.filter((m) => !m.disabled).map((m) => m.id);
    const leadId = activeIds.includes(pageDraft.draft.basic.leadMemberId)
      ? pageDraft.draft.basic.leadMemberId
      : (activeIds[0] ?? editingGroup.leadMemberId);
    return {
      ...editingGroup,
      name: pageDraft.draft.basic.groupName.trim() || editingGroup.name,
      leadMemberId: leadId,
      members: membersToUse,
    };
  }, [isCreate, editingGroup, pageDraft.draft.basic, pageDraft.draft.members, identityByValue]);

  const showOrgChartTab = Boolean(!isCreate && enableOrgChart && editing && liveGroupForOrgChart);
  const orgChartCtrl = useOrgChartDraft({ enabled: showOrgChartTab, workspaceId: editing?.workspaceId ?? "", group: liveGroupForOrgChart, onStatus });

  const basicDirty = useMemo(() => !deepEqualSlice(pageDraft.draft.basic, pageDraft.baseline.basic), [pageDraft.draft.basic, pageDraft.baseline.basic]);
  const govDirty = useMemo(() => {
    const a = pageDraft.draft.basic;
    const b = pageDraft.baseline.basic;
    return a.secretaryId !== b.secretaryId || !deepEqualSlice(a.coSecretaryIds, b.coSecretaryIds) || a.leadFullControl !== b.leadFullControl || a.leadDispatchOnly !== b.leadDispatchOnly || a.allowNonLeadSecretaryContact !== b.allowNonLeadSecretaryContact;
  }, [pageDraft.draft.basic, pageDraft.baseline.basic]);
  const membersDirty = useMemo(() => !equalMemberDrafts(pageDraft.draft.members, pageDraft.baseline.members), [pageDraft.draft.members, pageDraft.baseline.members]);
  const collabDirty = useMemo(() => !equalCollabSlice(pageDraft.draft.collab, pageDraft.baseline.collab), [pageDraft.draft.collab, pageDraft.baseline.collab]);
  const collabAdvDirty = useMemo(() => {
    const { sharedTools: _sa, rules: _ra, ...advA } = pageDraft.draft.collab;
    const { sharedTools: _sb, rules: _rb, ...advB } = pageDraft.baseline.collab;
    return !equalCollabSlice({ ...advA, sharedTools: [], rules: "" }, { ...advB, sharedTools: [], rules: "" });
  }, [pageDraft.draft.collab, pageDraft.baseline.collab]);
  const wsDirty = isCreate && workspaceChoice !== createWsBaselineRef.current.workspaceChoice;
  const anyDirty = Boolean(active && entityKey && (wsDirty || pageDraft.dirty || orgChartCtrl.isDirty));

  useEffect(() => { onDirtyChange?.(anyDirty); }, [anyDirty, onDirtyChange]);
  useEffect(() => {
    if (!active || !isCreate || !onPreviewChange) return;
    onPreviewChange({ name: pageDraft.draft.basic.groupName.trim() || t("written.groups.createTitle", "新建项目组"), avatar: pageDraft.draft.basic.avatar.trim() || undefined, memberCount: pageDraft.draft.members.length });
  }, [active, isCreate, locale, pageDraft.draft.basic.groupName, pageDraft.draft.basic.avatar, pageDraft.draft.members.length, onPreviewChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const availableWorkspaceOptions = useMemo<WorkspaceOption[]>(
    () =>
      availableWorkspaces.map((ws) => ({
        ...toWorkspaceSelectOption(ws),
        ...(ws.rootMissing ? { disabled: true } : {}),
      })),
    [availableWorkspaces],
  );
  const allWorkspaceOptions = useMemo<WorkspaceOption[]>(() => effectiveWorkspaces.map(toWorkspaceSelectOption), [effectiveWorkspaces]);

  const handleQuickCreateWorkspace = useCallback(async (input: WorkspaceQuickCreateInput): Promise<WorkspaceOption> => {
    if (!bridge) throw new Error(t("written.err.bridgeUnavailable", "暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。"));
    const created = await bridge.invoke<WorkspaceItem>("workspaces.quickCreate", {
      name: input.name,
      ...(input.rootPath?.trim() ? { rootPath: input.rootPath.trim() } : {}),
      ...(input.id ? { id: input.id } : {}),
      ...(input.targets?.length ? { targets: input.targets, ...(input.targetMode ? { targetMode: input.targetMode } : {}) } : {}),
      ...(input.storageParentDir?.trim() ? { storageParentDir: input.storageParentDir.trim() } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
    });
    setLocalCreatedWorkspaces((prev) => [created, ...prev.filter((w) => w.id !== created.id)]);
    setWorkspaceChoice(created.id);
    if (!pageDraft.draft.basic.groupName.trim()) patchBasic({ groupName: created.name });
    void Promise.resolve(onRefreshCatalog?.()).catch(() => undefined);
    return toWorkspaceSelectOption(created);
  }, [bridge, onRefreshCatalog, pageDraft.draft.basic.groupName, patchBasic]);

  const handleUnarchiveWorkspace = useCallback(async (targetWorkspaceId: string) => {
    if (!bridge) throw new Error(t("written.err.bridgeUnavailable", "暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。"));
    await bridge.invoke("workspaces.setArchived", { workspaceId: targetWorkspaceId, archived: false });
    setUnarchivedWorkspaceIds((prev) => (prev.includes(targetWorkspaceId) ? prev : [...prev, targetWorkspaceId]));
    void Promise.resolve(onRefreshCatalog?.()).catch(() => undefined);
  }, [bridge, onRefreshCatalog]);

  const secretaryOptions = useMemo(() => buildSecretarySelectOptions(secretaries, pageDraft.draft.basic.secretaryId, identityByValue), [locale, secretaries, pageDraft.draft.basic.secretaryId, identityByValue]);
  const enabledMemberOptions = useMemo(
    () => pageDraft.draft.members.filter((m) => m.id.trim() && !m.disabled).map((m) => ({ value: m.id.trim(), label: memberDraftDisplayName(m, identityByValue, m.id.trim()) })),
    [pageDraft.draft.members, identityByValue],
  );
  const isSingleEnabled = enabledMemberOptions.length === 1;
  const effectiveLeadId = isSingleEnabled ? enabledMemberOptions[0].value : enabledMemberOptions.some((o) => o.value === pageDraft.draft.basic.leadMemberId) ? pageDraft.draft.basic.leadMemberId : (enabledMemberOptions[0]?.value ?? "");

  const handleLeadChange = (nextLeadId: string) => {
    const prevLeadId = effectiveLeadId;
    patchBasic({ leadMemberId: nextLeadId });
    if (!isCreate || initialSeed || !nextLeadId || nextLeadId === prevLeadId) return;
    setMembersDraft((prev) => {
      const prevLead = prev.find((m) => m.id.trim() === prevLeadId);
      const nextLead = prev.find((m) => m.id.trim() === nextLeadId);
      if (!prevLead || !nextLead) return prev;
      const isOnlyDefault = prevLead.tools.length === 1 && prevLead.tools[0].kind === "skill" && prevLead.tools[0].id === OFFICIAL_LEAD_SKILL_ID;
      if (!isOnlyDefault || nextLead.tools.length > 0) return prev;
      const nextTarget = identityByValue.get(nextLead.identityRef)?.targetId;
      if (nextTarget && adapterCapabilities?.[nextTarget]?.skills === false) return prev;
      return prev.map((m) => (m.key === prevLead.key ? { ...m, tools: [] } : m.key === nextLead.key ? { ...m, tools: [{ kind: "skill", id: OFFICIAL_LEAD_SKILL_ID }] } : m));
    });
  };

  const patrolTargetOptions = useMemo(() => buildPatrolTargetSelectOptions(enabledMemberOptions, pageDraft.draft.members, pageDraft.draft.collab.patrolMemberId, identityByValue), [locale, enabledMemberOptions, pageDraft.draft.members, pageDraft.draft.collab.patrolMemberId, identityByValue]);
  const patrolTargetNotice = useMemo(() => buildPatrolTargetNoticeText(isCreate, pageDraft.draft.collab, enabledMemberOptions, statuses, effectiveLeadId), [locale, isCreate, pageDraft.draft.collab, enabledMemberOptions, statuses, effectiveLeadId]);
  const idleWatchMembers = useMemo(() => buildIdleWatchMemberItems(pageDraft.draft.members, identityByValue, effectiveLeadId), [pageDraft.draft.members, identityByValue, effectiveLeadId]);

  const skillGuard = useMemo(
    () => computeUnsupportedSkillGuard(pageDraft.draft.members, pageDraft.draft.collab.sharedTools, identityByValue, adapterCapabilities, toolsCatalog),
    [pageDraft.draft.members, pageDraft.draft.collab.sharedTools, identityByValue, adapterCapabilities, toolsCatalog],
  );
  useEffect(() => { if (isCreate && skillGuard?.hasRemovableShared) setCreateCollabOpen(true); }, [isCreate, skillGuard]);

  const handleQuickRemoveMemberSkills = () => {
    if (!skillGuard || saving || savingRef.current) return;
    if (skillGuard.removableKeys.size > 0) setMembersDraft((prev) => prev.map((m) => (skillGuard.removableKeys.has(m.key) ? { ...m, tools: m.tools.filter((s) => s.kind !== "skill") } : m)));
    if (skillGuard.hasRemovableShared) setCollabDraft((prev) => ({ ...prev, sharedTools: prev.sharedTools.filter((s) => s.kind !== "skill") }));
  };
  const handleQuickRemoveSharedSkills = () => {
    if (skillGuard?.hasRemovableShared) setCollabDraft((prev) => ({ ...prev, sharedTools: prev.sharedTools.filter((s) => s.kind !== "skill") }));
  };

  const latestServerGroupSnapshot = mode === "edit" ? (editingGroup ?? latestServerGroupRef.current) : null;
  const parseMembers = useCallback(
    (draftList: readonly MemberDraft[]) =>
      parseGroupMembersSlice({
        draftList,
        isCreate,
        identities,
        identityByValue,
        knownIdentityRefs,
        knownNamedIdentityIds,
        latestServerGroup: latestServerGroupSnapshot,
      }),
    [isCreate, identities, identityByValue, knownIdentityRefs, knownNamedIdentityIds, latestServerGroupSnapshot],
  );

  const validateAndBuildGroup = (submitted: GroupPageDraft, baseGroup: Group | null) => {
    if (!submitted.basic.groupName.trim()) {
      reportSaveError(t("written.groups.err.nameRequired", "请填写项目组名称。"), { fieldId: "grp-name", tab: "basic" });
      return null;
    }
    const parsedMembers = parseMembers(submitted.members);
    if (!Array.isArray(parsedMembers)) {
      reportSaveError(parsedMembers.error, { tab: "members" });
      if (parsedMembers.memberKey) setMemberModalRequest({ target: parsedMembers.memberKey, seq: ++memberOpenSeqRef.current, focusId: parsedMembers.focusId });
      return null;
    }
    const parsedCollab = parseGroupCollabSlice(submitted.collab, new Set(parsedMembers.map((m) => m.id)));
    if ("error" in parsedCollab) {
      if (isCreate) setCreateCollabOpen(true);
      reportSaveError(parsedCollab.error, { fieldId: parsedCollab.fieldId, tab: "collab" });
      return null;
    }
    return { parsedMembers, ...buildGroupPayload({ baseGroup, basic: submitted.basic, parsedMembers, parsedCollab }) };
  };

  const handleSaveEdit = async (opts?: { forceOrgOverwrite?: boolean }): Promise<boolean> => {
    if (!editing || !latestServerGroupRef.current || saving || savingRef.current || avatarBusy) return false;
    setBasicSubmitAttempted(true);
    setCollabSubmitAttempted(true);
    const submitted = pageDraft.draft;
    const built = validateAndBuildGroup(submitted, latestServerGroupRef.current);
    if (!built) return false;

    const orgChartPayload = orgChartCtrl.buildUpdatePayload({ forceOverwrite: opts?.forceOrgOverwrite, candidateGroup: built.group });
    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const savedMembers = built.parsedMembers.map((m) => makeMemberDraft(m, defaultIdentityRef, identities, { persistedId: m.id }));
    const savedDraft: GroupPageDraft = {
      basic: { ...submitted.basic, groupName: built.group.name, avatar: built.resolvedAvatar ?? "", leadMemberId: built.resolvedLead, secretaryId: built.resolvedSecretaryId ?? "", coSecretaryIds: built.resolvedCoSecretaryIds },
      members: savedMembers,
      collab: groupToCollabSlice(built.group),
    };

    setSaving(true);
    setSaveError("");
    try {
      const res = await onSubmitUpdate(editing.workspaceId, built.group, orgChartPayload);
      if (reqId !== genRef.current) return false;
      latestServerGroupRef.current = built.group;
      const keyedDraft: GroupPageDraft = {
        ...savedDraft,
        members: savedMembers.map((item, idx) => ({ ...item, key: submitted.members[idx]?.key ?? item.key })),
        collab: { ...savedDraft.collab, idleLanes: savedDraft.collab.idleLanes.map((lane, idx) => ({ ...lane, key: submitted.collab.idleLanes[idx]?.key ?? lane.key })) },
      };
      pageDraft.setDraft((cur) => (equalGroupDraft(cur, submitted) ? keyedDraft : cur));
      pageDraft.commit(keyedDraft, submittedKey);
      if (res?.orgChart) orgChartCtrl.applyServer(res.orgChart);
      else if (orgChartPayload) void orgChartCtrl.fetchChart({ force: true });
      setBasicSubmitAttempted(false);
      setCollabSubmitAttempted(false);
      const msg = t("written.groups.savedAll", "项目组配置已保存。");
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus?.(msg);
      return true;
    } catch (err) {
      if (reqId !== genRef.current) return false;
      if (isOrgChartConflictError(err)) {
        orgChartCtrl.setConflict(true);
        setSubTab("org");
        const conflictMsg = t("written.org.conflictToast", "盘上组织架构图已被更新，已保留本地草稿。");
        setSaveError(conflictMsg);
        onStatus?.(conflictMsg, true);
      } else {
        reportSaveError(formatVortexError(err));
      }
      return false;
    } finally {
      if (reqId === genRef.current) setSaving(false);
    }
  };
  if (saveRef) saveRef.current = mode === "edit" ? () => handleSaveEdit() : null;

  const handleResetEdit = () => { setSaveError(""); setBasicSubmitAttempted(false); setCollabSubmitAttempted(false); pageDraft.reset(); orgChartCtrl.resetDraft(); };

  const handleCreateSubmit = async () => {
    if (saving || savingRef.current || avatarBusy) return;
    setBasicSubmitAttempted(true);
    setCollabSubmitAttempted(true);
    const wsPreflight = validateInlineWorkspaceBeforeSubmit(workspaceSelectRef.current, workspaceChoice);
    if (!wsPreflight.ok) {
      if (wsPreflight.reason === "missing-workspace") {
        reportSaveError(t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"), { fieldId: "grp-ws-select" });
      }
      return;
    }
    const built = validateAndBuildGroup(pageDraft.draft, null);
    if (!built) return;

    const reqId = ++genRef.current;
    setSaving(true);
    setSaveError("");
    try {
      const wsResolved = await resolveInlineWorkspaceForSubmit(workspaceSelectRef.current, workspaceChoice);
      if (reqId !== genRef.current) return;
      if (!wsResolved.ok) {
        if (wsResolved.reason === "missing-workspace") {
          reportSaveError(t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"), { fieldId: "grp-ws-select" });
        }
        return;
      }
      const resolvedWorkspaceId = wsResolved.workspaceId;
      const trimmedTitle = initialTaskTitle.trim();
      const trimmedNote = initialTaskNote.trim();
      const effectiveStartMode = resolveEffectiveCreateStartMode(pageDraft.draft.basic.lifecycle, trimmedTitle, createStartMode, createStartModeTouched);
      await onSubmitCreate({
        workspaceId: resolvedWorkspaceId,
        group: built.group,
        fileScope: createFileScope,
        ...(trimmedTitle ? { initialTask: { title: trimmedTitle, owner: built.resolvedLead, ...(trimmedNote ? { note: trimmedNote } : {}) } } : {}),
        startMode: effectiveStartMode,
      });
      recordRecentWorkspace(resolvedWorkspaceId);
      if (reqId !== genRef.current) return;
      setInitialTaskTitle("");
      setInitialTaskNote("");
      setCreateStartMode("none");
      setCreateStartModeTouched(false);
      setCreateFileScope("workspace");
      onDirtyChange?.(false);
      if (closeOnCreate) onCancel?.();
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportSaveError(formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSaving(false);
    }
  };

  const collabFieldErrors = useMemo(() => computeCollabFieldErrors(pageDraft.draft.collab, collabSubmitAttempted), [pageDraft.draft.collab, collabSubmitAttempted, locale]);
  const hasCollabError = Boolean(
    collabFieldErrors.idleLeadError || collabFieldErrors.idleEscalateError || collabFieldErrors.laneRepeatError || collabFieldErrors.laneNameErrors.size > 0 || collabFieldErrors.patrolIntervalError || collabFieldErrors.sessionRotateMbError || collabFieldErrors.fallbackMaxWaitError,
  );

  const openMemberValidationModalIfNeeded = useCallback(() => {
    const parsed = parseMembers(pageDraft.draft.members);
    if (Array.isArray(parsed) || !parsed.memberKey) return false;
    setMemberModalRequest({ target: parsed.memberKey, seq: ++memberOpenSeqRef.current, focusId: parsed.focusId });
    return true;
  }, [pageDraft.draft.members, parseMembers]);

  const handleValidationBlocked = useCallback(() => {
    setBasicSubmitAttempted(true);
    setCollabSubmitAttempted(true);
    if (pageDraft.draft.basic.groupName.trim() && openMemberValidationModalIfNeeded() && !isCreate) setSubTab("members");
  }, [isCreate, openMemberValidationModalIfNeeded, pageDraft.draft.basic.groupName, setSubTab]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    const issues: PageSaveValidationIssue[] = [];
    if (!pageDraft.draft.basic.groupName.trim()) {
      issues.push({ fieldId: "grp-name", label: t("written.groups.field.name", "项目组名称"), message: t("written.groups.err.nameRequired", "请填写项目组名称。"), tabId: isCreate ? undefined : "basic" });
    }
    const parsedMembers = parseMembers(pageDraft.draft.members);
    if (!Array.isArray(parsedMembers)) {
      issues.push({ fieldId: parsedMembers.focusId ?? "grp-members-card", label: t("written.groups.tab.members", "成员配置"), message: parsedMembers.error, tabId: isCreate ? undefined : "members" });
    }
    const validIds = new Set(Array.isArray(parsedMembers) ? parsedMembers.map((m) => m.id) : pageDraft.draft.members.map((m) => m.id.trim()).filter(Boolean));
    const parsedCollab = parseGroupCollabSlice(pageDraft.draft.collab, validIds);
    if ("error" in parsedCollab) {
      issues.push({ fieldId: parsedCollab.fieldId ?? "grp-collab-card", label: t("written.groups.tab.collab", "工具与规矩"), message: parsedCollab.error, tabId: isCreate ? "advanced-collab" : "collab" });
    }
    return issues.map((issue) => ({ ...issue, message: issue.message.replace(/[。.]$/, "") }));
  }, [pageDraft.draft.basic.groupName, pageDraft.draft.members, pageDraft.draft.collab, isCreate, parseMembers, locale]);

  const basicSection = (
    <GroupBasicGovernanceSection
      entityKey={entityKey} isCreate={isCreate} editing={editing} basic={pageDraft.draft.basic}
      basicDirty={basicDirty} govDirty={govDirty} basicSubmitAttempted={basicSubmitAttempted}
      workspaceChoice={workspaceChoice} workspaceSelectRef={workspaceSelectRef}
      availableWorkspaceOptions={availableWorkspaceOptions} allWorkspaceOptions={allWorkspaceOptions}
      workspaces={workspaces} relayWorkspaceIds={relayWorkspaceIds} prefillCreateRoot={prefillCreateRoot}
      openCreateSeq={openCreateSeq} catalogLoading={catalogLoading} isSingleEnabled={isSingleEnabled}
      enabledMemberOptions={enabledMemberOptions} effectiveLeadId={effectiveLeadId}
      lifecycleOptions={lifecycleOptions} secretaryOptions={secretaryOptions} secretaries={secretaries}
      identityByValue={identityByValue} hasBridge={Boolean(bridge)}
      onWorkspaceChoiceChange={(nextId) => { clearSaveError(); setWorkspaceChoice(nextId); }}
      createFileScope={createFileScope}
      onCreateFileScopeChange={setCreateFileScope}
      onQuickCreateWorkspace={handleQuickCreateWorkspace} onUnarchiveWorkspace={handleUnarchiveWorkspace}
      onOpenWorkspace={onOpenWorkspace} onLeadChange={handleLeadChange}
      onPatchBasic={patchBasic} onSetBasic={setBasicDraft} onAvatarBusyChange={setAvatarBusy}
    />
  );

  const membersSection = (
    <GroupMemberFields
      returnPageId="written-groups" members={pageDraft.draft.members} leadMemberId={effectiveLeadId}
      leadDispatchOnly={pageDraft.draft.basic.leadDispatchOnly} showLeadDispatchOnly={!isSingleEnabled}
      onLeadDispatchOnlyChange={(leadDispatchOnly) => patchBasic({ leadDispatchOnly })}
      openMemberId={memberModalRequest?.target} openMemberSeq={memberModalRequest?.seq ?? 0}
      openMemberFocusId={memberModalRequest?.focusId} saveBusy={saving}
      patrolMemberId={pageDraft.draft.collab.patrolEnabled ? pageDraft.draft.collab.patrolMemberId : undefined}
      workspaceRoot={!isCreate ? editing?.rootPath : effectiveWorkspaces.find((w) => w.id === workspaceChoice)?.rootPath}
      identities={identities} sharedTools={pageDraft.draft.collab.sharedTools} toolsCatalog={toolsCatalog}
      toolsLoading={catalogLoading} adapterCapabilities={adapterCapabilities} dirty={!isCreate && membersDirty}
      footerNotice={<SkillGuardBanner guard={skillGuard} scope="members" onQuickRemove={handleQuickRemoveMemberSkills} />}
      createDraft={() => makeMemberDraft({ id: "", name: "", role: "" }, defaultIdentityRef, identities)}
      onCommitAdd={(draft) => setMembersDraft((prev) => [...prev, draft])}
      onUpdate={(key, patch) => setMembersDraft((prev) => prev.map((m) => {
        if (m.key !== key) return m;
        const merged = { ...m, ...patch };
        if (merged.memoryMode !== "stateless") delete merged.memoryMode;
        return merged;
      }))}
      onRemove={(key) => setMembersDraft((prev) => (prev.length <= 1 ? prev : prev.filter((m) => m.key !== key)))}
    />
  );

  if (isCreate) {
    const createGovSummary = buildBasicGovernanceSummary(pageDraft.draft.basic, { includeLifecycle: true, isSingleEnabled });
    const createCollabSummary = buildCollabAdvancedSummary(pageDraft.draft.collab, { includePrimary: true, defaultRules: effectiveDefaultRules, isSingleEnabled });
    const createBody = (
      <div className="sp-form written-editor-form">
        {prefillBanner && <Notice tone="info" text={prefillBanner} />}
        {initialSeed ? (
          <Notice tone="info" title={initialSeedLabel ? t("written.groups.templateNoticeTitleNamed", "按模板「{name}」新建项目组", { name: initialSeedLabel }) : t("written.groups.templateNoticeTitle", "按模板新建项目组")} text={t("written.groups.templateNoticeText", "创建后与原模板双向独立演进。")} />
        ) : (
          <GroupSourceBar open={active} groups={groups} onResetBlank={resetBlankCreate} onApplySeed={applySeed} onStatus={onStatus} />
        )}
        {basicSection}
        <div data-field-id="grp-members-card">{membersSection}</div>
        <GroupCreateInitialTaskRow
          lifecycle={pageDraft.draft.basic.lifecycle} initialTaskTitle={initialTaskTitle} initialTaskNote={initialTaskNote}
          createStartMode={createStartMode} createStartModeTouched={createStartModeTouched}
          onInitialTaskTitleChange={setInitialTaskTitle} onInitialTaskNoteChange={setInitialTaskNote}
          onCreateStartModeChange={(nextMode, touched) => { setCreateStartMode(nextMode); if (touched) setCreateStartModeTouched(true); }}
        />
        <AdvancedSection id="grp-create-governance-adv" title={t("written.adv.groupGovernance", "秘书委派与负责人权限")} summaryItems={createGovSummary} open={createGovOpen} onOpenChange={setCreateGovOpen}>
          <GroupGovernanceFields basic={pageDraft.draft.basic} showLifecycle isSingleEnabled={isSingleEnabled} lifecycleOptions={lifecycleOptions} secretaryOptions={secretaryOptions} secretaries={secretaries} identityByValue={identityByValue} catalogLoading={catalogLoading} onPatchBasic={patchBasic} onSetBasic={setBasicDraft} />
        </AdvancedSection>
        <div data-field-id="grp-collab-card">
          <AdvancedSection id="grp-create-collab-adv" title={t("written.adv.groupCreateCollab", "协作工具、巡检与本组规矩")} summaryItems={createCollabSummary} open={createCollabOpen} onOpenChange={setCreateCollabOpen} hasError={hasCollabError}>
            <GroupCollabPrimaryFields collab={pageDraft.draft.collab} toolsCatalog={toolsCatalog} catalogLoading={catalogLoading} defaultRules={effectiveDefaultRules} onPatchCollab={patchCollab} />
            <GroupCollabAdvancedFields collab={pageDraft.draft.collab} isSingleEnabled={isSingleEnabled} idleWatchMembers={idleWatchMembers} patrolTargetOptions={patrolTargetOptions} patrolTargetNotice={patrolTargetNotice} fieldErrors={collabFieldErrors} onPatchCollab={patchCollab} />
          </AdvancedSection>
        </div>
      </div>
    );
    const createBar = (
      <PageSaveBar
        mode="create" dirty={anyDirty} saving={saving} canSave={!avatarBusy} validationIssues={validationIssues}
        onValidationBlocked={handleValidationBlocked}
        onSwitchTab={(tabId) => { if (tabId === "advanced-collab") setCreateCollabOpen(true); else if (tabId === "members") openMemberValidationModalIfNeeded(); }}
        errorText={saveError || undefined} saveLabel={t("written.groups.createSubmit", "创建项目组")}
        cancelLabel={t("written.action.cancel", "取消")} changeToken={pageDraft.changeToken} onSave={handleCreateSubmit} onCancel={onCancel}
      />
    );
    return framedScroll ? (<><div className="paper-scroll-body written-config-scroll">{createBody}</div>{createBar}</>) : (<>{createBody}{createBar}</>);
  }

  const effectiveSubTab: GroupSubTab = subTab === "org" && !showOrgChartTab ? "basic" : subTab;
  const activeEditIssues = anyDirty ? validationIssues : [];
  const countTabIssues = (tab: GroupSubTab) => activeEditIssues.filter((issue) => issue.tabId === tab).length;
  const subTabItems: ConfigSubTabItem<GroupSubTab>[] = [
    { id: "basic", label: t("written.groups.tab.basic", "基础与归属"), dirty: basicDirty, ...(countTabIssues("basic") > 0 ? { badge: countTabIssues("basic"), badgeTone: "error" as const } : {}) },
    { id: "members", label: t("written.groups.tab.members", "成员配置"), dirty: membersDirty, ...(countTabIssues("members") > 0 ? { badge: countTabIssues("members"), badgeTone: "error" as const } : {}) },
    { id: "collab", label: t("written.groups.tab.collab", "工具与规矩"), dirty: collabDirty, ...(countTabIssues("collab") > 0 ? { badge: countTabIssues("collab"), badgeTone: "error" as const } : {}) },
    { id: "org", label: t("written.groups.tab.org", "组织架构图"), dirty: orgChartCtrl.isDirty, hidden: !showOrgChartTab },
  ];
  const dirtySections: PageSaveBarDirtySection[] = [];
  if (basicDirty) dirtySections.push({ id: "basic", label: t("written.groups.tab.basic", "基础与归属"), onJump: () => setSubTab("basic") });
  if (membersDirty) dirtySections.push({ id: "members", label: t("written.groups.tab.members", "成员配置"), onJump: () => setSubTab("members") });
  if (collabDirty) dirtySections.push({ id: "collab", label: t("written.groups.tab.collab", "工具与规矩"), onJump: () => setSubTab("collab") });
  if (showOrgChartTab && orgChartCtrl.isDirty) dirtySections.push({ id: "org", label: t("written.groups.tab.org", "组织架构图"), onJump: () => setSubTab("org") });

  const panels = (
    <div className="sp-form written-editor-form">
      {headerNotice}
      <ConfigSubTabPanel id="basic" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>{basicSection}</ConfigSubTabPanel>
      <ConfigSubTabPanel id="members" activeValue={effectiveSubTab} idPrefix="grp" keepMounted><div data-field-id="grp-members-card">{membersSection}</div></ConfigSubTabPanel>
      <ConfigSubTabPanel id="collab" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        <div data-field-id="grp-collab-card">
          <GroupCollabPolicySection
            collab={pageDraft.draft.collab} collabDirty={collabDirty} collabAdvDirty={collabAdvDirty}
            isSingleEnabled={isSingleEnabled} toolsCatalog={toolsCatalog} catalogLoading={catalogLoading}
            defaultRules={effectiveDefaultRules} idleWatchMembers={idleWatchMembers} patrolTargetOptions={patrolTargetOptions}
            patrolTargetNotice={patrolTargetNotice} fieldErrors={collabFieldErrors}
            skillGuardBanner={<SkillGuardBanner guard={skillGuard} scope="collab" onQuickRemove={handleQuickRemoveSharedSkills} />} onPatchCollab={patchCollab}
          />
        </div>
      </ConfigSubTabPanel>
      {showOrgChartTab && editing && liveGroupForOrgChart && (
        <ConfigSubTabPanel id="org" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
          <OrgChartEditorSection workspaceId={editing.workspaceId} group={liveGroupForOrgChart} controller={orgChartCtrl} statuses={statuses ?? EMPTY_STATUS_MAP} memberAvatars={memberAvatars} saving={saving} onForceOverwriteSave={async () => { await handleSaveEdit({ forceOrgOverwrite: true }); }} />
        </ConfigSubTabPanel>
      )}
    </div>
  );

  const editSaveBar = (
    <PageSaveBar
      dirty={anyDirty} saving={saving} canSave={!avatarBusy && !orgChartCtrl.generating} dirtySections={dirtySections}
      validationIssues={activeEditIssues} onValidationBlocked={handleValidationBlocked}
      onSwitchTab={(tabId) => { setSubTab(tabId as GroupSubTab); if (tabId === "members") openMemberValidationModalIfNeeded(); }}
      errorText={saveError || undefined} changeToken={`${pageDraft.changeToken}:${orgChartCtrl.changeToken}`}
      onSave={async () => { await handleSaveEdit(); }} onReset={handleResetEdit}
    />
  );

  return (
    <>
      <ConfigSubTabs items={subTabItems} value={effectiveSubTab} onChange={(next) => { setSubTab(next); clearStaleSubViewHash("groups"); }} idPrefix="grp" ariaLabel={t("written.groups.tab.aria", "项目组配置分区")} dirtyLabel={t("written.pill.unsavedChanges", "有未保存改动")} />
      {framedScroll ? (<div className={`paper-scroll-body written-config-scroll${justCreated ? " spc-unlock-enter" : ""}`}>{panels}</div>) : panels}
      {editSaveBar}
    </>
  );
}
