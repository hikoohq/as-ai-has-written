import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import {
  AiContextIndicator,
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  deepEqualSlice,
  Field,
  focusFormField,
  mergeCardPatch,
  Notice,
  SaveBoundaryPill,
  Select,
  usePaperToast,
  useSectionCardState,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
  type ConfigSubTabItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  toWorkspaceSelectOption,
  WorkspaceSelect,
  type WorkspaceOption,
  type WorkspaceQuickCreateInput,
  type WorkspaceSelectHandle,
} from "./v21-widgets.js";
import { AdvancedConfigDisclosure } from "./AdvancedConfigDisclosure.js";
import { AvatarPickerField } from "./AvatarPickerField.js";
import { t } from "./i18n.js";
function normalizePathForMatch(raw: string): string {
  const trimmed = raw.trim();
  if (/^[/\\]+$/.test(trimmed) || /^[A-Za-z]:[/\\]+$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[/\\]+$/g, "");
}
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import { reconcileSavedDraft } from "./system-notice-pref.js";
import {
  decodeIdentityRef,
  encodeIdentityRef,
  GroupMemberFields,
  LeadDispatchOnlySwitch,
  makeMemberDraft,
  memberDraftDisplayName,
  RESERVED_MEMBER_IDS_ALL,
  RESERVED_MEMBER_IDS_LEGACY,
  resolveMemberNamesForSave,
  type MemberDraft,
} from "./GroupMemberFields.js";
import { GroupSourceBar, type PortableGroupSeed } from "./GroupSourceBar.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import {
  parseGroupFallbackInput,
  resolveFallbackDraftValues,
  resolvePrimaryIdentityId,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import {
  IdleWatchSection,
  makeLaneDraft,
  type IdleWatchLaneDraft,
  type IdleWatchMemberItem,
} from "./IdleWatchSection.js";
import { BuiltinMcpCard } from "./BuiltinMcpCard.js";
import { ToolSelectionField } from "./ToolSelectionField.js";
import {
  applyAllowNonLeadSecretaryContact,
  groupAllowsNonLeadSecretaryContact,
  groupLifecycle,
  Icon,
  memberDisplayName,
  type AdapterCapabilitiesMap,
  type Group,
  type GroupFallbackMode,
  type GroupMember,
  type GroupSummary,
  type IdentityOption,
  type IdleWatchLane,
  type IdleWatchMode,
  type MemberStatusItem,
  type SecretarySummary,
  type ToolCatalog,
  type ToolSelection,
  type WorkspaceItem,
} from "./types.js";

const OFFICIAL_LEAD_SKILL_ID = "hikoo-group-lead";

function pickDefaultAvailableWorkspace(list: readonly WorkspaceItem[]): string {
  const active = list.filter((w) => !w.archived);
  const recent = readRecentWorkspaceIds();
  for (const id of recent) {
    if (active.some((w) => w.id === id)) return id;
  }
  return active[0]?.id ?? "";
}

type GroupSubTab = "basic" | "members" | "collab" | "org";
type GroupCardKey = "basic" | "members" | "collab";

interface GroupBasicSlice {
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

function normalizeCoSecretaries(ids: readonly string[] | undefined, primaryId: string): string[] {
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

interface GroupCollabSlice {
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

function selectionCarriesSkill(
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

function equalMemberDrafts(a: readonly MemberDraft[], b: readonly MemberDraft[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqualSlice(stripMemberKey(a[i]), stripMemberKey(b[i]))) return false;
  }
  return true;
}

function stripLaneKeys(list: readonly IdleWatchLaneDraft[]): IdleWatchLane[] {
  return list.map(({ id, name, memberIds }) => ({ id, name, memberIds: [...memberIds] }));
}

function equalCollabSlice(a: GroupCollabSlice, b: GroupCollabSlice): boolean {
  const { idleLanes: lanesA, ...restA } = a;
  const { idleLanes: lanesB, ...restB } = b;
  return deepEqualSlice(restA, restB) && deepEqualSlice(stripLaneKeys(lanesA), stripLaneKeys(lanesB));
}

function groupToBasicSlice(g: Group | null, fallbackLead = "lead"): GroupBasicSlice {
  if (!g) {
    return {
      groupName: "",
      avatar: "",
      leadMemberId: fallbackLead,
      lifecycle: "active",
      secretaryId: "",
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

function groupToCollabSlice(g: Group | null, defaultRules: string): GroupCollabSlice {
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

export interface GroupDraftPreview {
  name: string;
  avatar?: string;
  memberCount: number;
}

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
  /** When true in edit mode, pins ConfigSubTabs above its own scroll container (used in GroupsConfigPage). */
  framedScroll?: boolean;
  initialSubTab?: GroupSubTab;
  initialFocusMemberId?: string;
  initialFocusSeq?: number;
  justCreated?: boolean;
  headerNotice?: ReactNode;
  orgChartDirty?: boolean;
  orgChartSlot?: ReactNode;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  groups: GroupSummary[];
  workspaces: WorkspaceItem[];
  identities: IdentityOption[];
  toolsCatalog?: ToolCatalog;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  secretaries?: SecretarySummary[];
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewChange?: (preview: GroupDraftPreview) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onRefreshCatalog?: () => Promise<void> | void;
  onSubmitCreate: (payload: Record<string, unknown>) => Promise<string>;
  onSubmitUpdate: (workspaceId: string, group: Group) => Promise<void>;
  onStatus?: (text: string, error?: boolean) => void;
}

export function GroupEditorForm({
  active,
  mode,
  editing,
  editingGroup,
  initialSeed = null,
  initialSeedLabel,
  initialRootPath,
  initialPrefillSeq = 0,
  prefillBanner,
  closeOnCreate = true,
  framedScroll = false,
  initialSubTab,
  initialFocusMemberId,
  initialFocusSeq = 0,
  justCreated = false,
  headerNotice,
  orgChartDirty = false,
  orgChartSlot,
  statuses,
  groups,
  workspaces,
  identities,
  toolsCatalog,
  adapterCapabilities,
  defaultRules = "",
  secretaries = [],
  onCancel,
  onDirtyChange,
  onPreviewChange,
  onOpenWorkspace,
  onRefreshCatalog,
  onSubmitCreate,
  onSubmitUpdate,
  onStatus,
}: GroupEditorFormProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const isCreate = mode === "create";

  const [localCreatedWorkspaces, setLocalCreatedWorkspaces] = useState<WorkspaceItem[]>([]);
  const [unarchivedWorkspaceIds, setUnarchivedWorkspaceIds] = useState<string[]>([]);
  const [prefillCreateRoot, setPrefillCreateRoot] = useState("");
  const [openCreateSeq, setOpenCreateSeq] = useState(0);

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
    const merged = [
      ...localCreatedWorkspaces.filter((w) => !known.has(w.id)),
      ...workspaces,
    ];
    if (unarchivedSet.size === 0) return merged;
    return merged.map((w) => (unarchivedSet.has(w.id) ? { ...w, archived: false } : w));
  }, [localCreatedWorkspaces, unarchivedWorkspaceIds, workspaces]);

  const relayWorkspaceIds = useMemo(
    () => new Set(effectiveWorkspaces.filter((w) => w.hasRelay).map((w) => w.id)),
    [effectiveWorkspaces],
  );

  const availableWorkspaces = useMemo(() => {
    const used = new Set(groups.map((g) => g.workspaceId));
    return effectiveWorkspaces.filter((w) => !used.has(w.id) && !w.hasRelay);
  }, [effectiveWorkspaces, groups]);

  const defaultIdentityRef = useMemo(() => {
    const found = identities.find((i) => i.issues.length === 0) ?? identities[0];
    return found ? encodeIdentityRef(found.ref) : "";
  }, [identities]);

  const knownIdentityRefs = useMemo(
    () => new Set(identities.map((i) => encodeIdentityRef(i.ref))),
    [identities],
  );
  const knownNamedIdentityIds = useMemo(
    () => new Set(identities.map((i) => i.ref.identity?.trim()).filter((id): id is string => Boolean(id))),
    [identities],
  );
  const identityByValue = useMemo(
    () => new Map(identities.map((i) => [encodeIdentityRef(i.ref), i])),
    [identities],
  );

  const makeBlankLeadMembers = useCallback((): MemberDraft[] => {
    const hasLeadSkill = Boolean(toolsCatalog?.skills.some((s) => s.id === OFFICIAL_LEAD_SKILL_ID));
    const defaultTarget = identityByValue.get(defaultIdentityRef)?.targetId;
    const defaultSupportsSkills = !defaultTarget || adapterCapabilities?.[defaultTarget]?.skills !== false;
    const defaultLeadTools: ToolSelection[] =
      hasLeadSkill && defaultSupportsSkills ? [{ kind: "skill", id: OFFICIAL_LEAD_SKILL_ID }] : [];
    return [
      makeMemberDraft(
        { id: "lead", name: "", role: t("written.groups.defaultLeadRole", "统筹推进"), tools: defaultLeadTools },
        defaultIdentityRef,
        identities,
      ),
    ];
  }, [adapterCapabilities, defaultIdentityRef, identities, identityByValue, locale, toolsCatalog?.skills]);

  const entityKey = useMemo(() => {
    if (!active) return null;
    if (mode === "edit") return editing && editingGroup ? `edit:${editing.workspaceId}` : null;
    return initialSeed ? `create:seed:${initialSeedLabel ?? initialSeed.name}` : "create:blank";
  }, [active, mode, editing?.workspaceId, Boolean(editingGroup), initialSeed, initialSeedLabel]);

  const latestServerGroupRef = useRef<Group | null>(editingGroup);
  if (mode === "edit" && editingGroup) {
    latestServerGroupRef.current = editingGroup;
  }

  const serverBasic = useMemo<GroupBasicSlice>(() => {
    if (mode === "edit" && editingGroup) return groupToBasicSlice(editingGroup);
    if (initialSeed) {
      return {
        groupName: initialSeed.name,
        avatar: initialSeed.avatar ?? "",
        leadMemberId: initialSeed.leadMemberId,
        lifecycle: "active",
        secretaryId: "",
        coSecretaryIds: [],
        leadFullControl: true,
        leadDispatchOnly: initialSeed.leadDispatchOnly === true,
        allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(initialSeed),
      };
    }
    return groupToBasicSlice(null);
  }, [mode, editingGroup, initialSeed]);

  const serverMembers = useMemo<MemberDraft[]>(() => {
    if (mode === "edit" && editingGroup) {
      return editingGroup.members.map((m) =>
        makeMemberDraft(m, defaultIdentityRef, identities, { persistedId: m.id }),
      );
    }
    if (initialSeed) {
      return initialSeed.members.length > 0
        ? initialSeed.members.map((m) => makeMemberDraft(m, "", identities))
        : makeBlankLeadMembers();
    }
    return makeBlankLeadMembers();
  }, [mode, editingGroup, initialSeed, defaultIdentityRef, identities, makeBlankLeadMembers]);

  const serverCollab = useMemo<GroupCollabSlice>(() => {
    if (mode === "edit" && editingGroup) return groupToCollabSlice(editingGroup, defaultRules);
    if (initialSeed) {
      const seedFb = resolveFallbackDraftValues(initialSeed.fallback);
      return {
        sharedTools: initialSeed.sharedTools ? initialSeed.sharedTools.map((item) => ({ ...item })) : [],
        idleEnabled: initialSeed.idleWatch?.enabled !== false,
        idleMode: initialSeed.idleWatch?.mode === "lanes" ? "lanes" : "team",
        idleMinutes: String(initialSeed.idleWatch?.leadMinutes ?? 2),
        escalateMinutes: String(initialSeed.idleWatch?.escalateMinutes ?? 10),
        laneRepeatMinutes:
          initialSeed.idleWatch?.laneRepeatMinutes !== undefined
            ? String(initialSeed.idleWatch.laneRepeatMinutes)
            : "",
        idleLanes: (initialSeed.idleWatch?.lanes ?? []).map((lane) => makeLaneDraft(lane)),
        patrolEnabled: initialSeed.patrol?.enabled === true,
        patrolInterval: String(initialSeed.patrol?.intervalMinutes ?? 2),
        patrolMemberId: initialSeed.patrol?.memberId ?? "",
        sessionRotationMb: "20",
        fallbackMaxWaitHours: seedFb.maxWaitHours,
        fallbackMode: seedFb.mode,
        rules: initialSeed.rules ?? "",
      };
    }
    return groupToCollabSlice(null, defaultRules);
  }, [mode, editingGroup, initialSeed, defaultRules]);

  const basicCard = useSectionCardState(serverBasic, { entityKey });
  const membersCard = useSectionCardState(serverMembers, { entityKey, isEqual: equalMemberDrafts });
  const collabCard = useSectionCardState(serverCollab, { entityKey, isEqual: equalCollabSlice });

  // Create-mode workspace selection state
  const initWsChoice = initialSeed ? "" : pickDefaultAvailableWorkspace(availableWorkspaces);
  const [workspaceChoice, setWorkspaceChoice] = useState(initWsChoice);
  const workspaceSelectRef = useRef<WorkspaceSelectHandle | null>(null);
  const createWsBaselineRef = useRef<{ workspaceChoice: string }>({ workspaceChoice: initWsChoice });
  const consumedPrefillSeqRef = useRef(0);

  const [subTab, setSubTab] = useState<GroupSubTab>("basic");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [savingCard, setSavingCard] = useState<GroupCardKey | "create" | null>(null);
  const savingCardRef = useRef<GroupCardKey | "create" | null>(null);
  const setSaving = (next: GroupCardKey | "create" | null) => { savingCardRef.current = next; setSavingCard(next); };
  const toast = usePaperToast();
  const [basicSubmitAttempted, setBasicSubmitAttempted] = useState(false);
  const [collabSubmitAttempted, setCollabSubmitAttempted] = useState(false);
  const memberOpenSeqRef = useRef(0);
  const [memberModalRequest, setMemberModalRequest] = useState<{
    target: string;
    seq: number;
    focusId?: string;
  } | null>(null);
  const reportCardError = useCallback((_key: GroupCardKey | "create", text: string, fieldId?: string) => {
    if (!text) return;
    const needsAdvanced = Boolean(
      isCreate &&
        fieldId &&
        (fieldId === "grp-lifecycle" ||
          fieldId === "grp-secretary" ||
          fieldId === "grp-lead-full-control" ||
          fieldId === "grp-lead-dispatch-only" ||
          fieldId === "grp-session-rotate-mb" ||
          fieldId === "grp-rules" ||
          fieldId.startsWith("grp-idle") ||
          fieldId.startsWith("grp-lane") ||
          fieldId.startsWith("grp-patrol") ||
          fieldId.startsWith("grp-fallback")),
    );
    if (needsAdvanced) setAdvancedOpen(true);
    toast.push({ tone: "error", text });
    if (fieldId) {
      if (needsAdvanced || !focusFormField(fieldId)) {
        window.setTimeout(() => focusFormField(fieldId), 0);
      }
    }
  }, [isCreate, toast]);
  const genRef = useRef(0);

  const clearCardNotice = useCallback((_card: GroupCardKey) => {}, []);

  useEffect(() => {
    genRef.current += 1;
    setSubTab("basic");
    setAdvancedOpen(false);
    setAvatarBusy(false);
    setSaving(null);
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
      if (!basicCard.draft.groupName.trim()) {
        basicCard.patchDraft({ groupName: matchedWs.name });
      }
      return;
    }
    const seg = norm.split(/[/\\]/).filter(Boolean).pop() ?? "";
    setWorkspaceChoice("");
    setPrefillCreateRoot(rawRoot);
    setOpenCreateSeq((prev) => prev + 1);
    if (seg && !basicCard.draft.groupName.trim()) {
      basicCard.patchDraft({ groupName: seg });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCreate, initialPrefillSeq, initialRootPath, availableWorkspaces]);

  const consumedFocusSeqRef = useRef(0);
  useEffect(() => {
    if (!active || isCreate || !editingGroup || !initialFocusSeq || consumedFocusSeqRef.current === initialFocusSeq) return;
    consumedFocusSeqRef.current = initialFocusSeq;
    if (initialSubTab || initialFocusMemberId) setSubTab(initialSubTab ?? "members");
    if (initialFocusMemberId) {
      setMemberModalRequest({ target: initialFocusMemberId, seq: ++memberOpenSeqRef.current });
    }
  }, [active, isCreate, editingGroup, initialFocusSeq, initialSubTab, initialFocusMemberId]);

  const resetBlankCreate = useCallback(() => {
    const initWs = pickDefaultAvailableWorkspace(availableWorkspaces);
    setWorkspaceChoice(initWs);
    setPrefillCreateRoot("");
    basicCard.setDraft(groupToBasicSlice(null));
    membersCard.setDraft(makeBlankLeadMembers());
    collabCard.setDraft(groupToCollabSlice(null, defaultRules));
    setBasicSubmitAttempted(false);
    setCollabSubmitAttempted(false);
  }, [availableWorkspaces, basicCard, collabCard, defaultRules, makeBlankLeadMembers, membersCard]);

  const applySeed = useCallback(
    (seed: PortableGroupSeed) => {
      setWorkspaceChoice("");
      setPrefillCreateRoot("");
      basicCard.setDraft({
        groupName: seed.name,
        avatar: seed.avatar ?? "",
        leadMemberId: seed.leadMemberId,
        lifecycle: "active",
        secretaryId: "",
        coSecretaryIds: [],
        leadFullControl: true,
        leadDispatchOnly: seed.leadDispatchOnly === true,
        allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(seed),
      });
      membersCard.setDraft(
        seed.members.length > 0
          ? seed.members.map((m) => makeMemberDraft(m, "", identities))
          : makeBlankLeadMembers(),
      );
      const seedFb = resolveFallbackDraftValues(seed.fallback);
      collabCard.setDraft({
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
      });
      setBasicSubmitAttempted(false);
      setCollabSubmitAttempted(false);
    },
    [basicCard, collabCard, identities, makeBlankLeadMembers, membersCard],
  );

  const wsDirty = isCreate && workspaceChoice !== createWsBaselineRef.current.workspaceChoice;

  const anyDirty = Boolean(active && entityKey && (wsDirty || basicCard.dirty || membersCard.dirty || collabCard.dirty));

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (!active || !isCreate || !onPreviewChange) return;
    onPreviewChange({
      name: basicCard.draft.groupName.trim() || "新建项目组",
      avatar: basicCard.draft.avatar.trim() || undefined,
      memberCount: membersCard.draft.length,
    });
  }, [active, isCreate, basicCard.draft.groupName, basicCard.draft.avatar, membersCard.draft.length, onPreviewChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // In edit mode, Card 1 (basic) and Card 3 (collab) read saved members (baseline) so saving Card 1/3
  // never references unsaved member drafts from Card 2. In create mode, all cards read live draft.
  const referenceMembers = isCreate ? membersCard.draft : membersCard.baseline;

  const availableWorkspaceOptions = useMemo<WorkspaceOption[]>(
    () => availableWorkspaces.map(toWorkspaceSelectOption),
    [availableWorkspaces],
  );
  const allWorkspaceOptions = useMemo<WorkspaceOption[]>(
    () => effectiveWorkspaces.map(toWorkspaceSelectOption),
    [effectiveWorkspaces],
  );

  const handleQuickCreateWorkspace = useCallback(
    async (input: WorkspaceQuickCreateInput): Promise<WorkspaceOption> => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      const explicitRoot = input.rootPath?.trim();
      const storageParentDir = input.storageParentDir?.trim();
      const created = await bridge.invoke<WorkspaceItem>("workspaces.quickCreate", {
        name: input.name,
        ...(explicitRoot ? { rootPath: explicitRoot } : {}),
        ...(input.id ? { id: input.id } : {}),
        ...(input.targets?.length ? { targets: input.targets, ...(input.targetMode ? { targetMode: input.targetMode } : {}) } : {}),
        ...(storageParentDir ? { storageParentDir } : {}),
        ...(input.tags?.length ? { tags: input.tags } : {}),
      });
      setLocalCreatedWorkspaces((prev) => [created, ...prev.filter((w) => w.id !== created.id)]);
      setWorkspaceChoice(created.id);
      if (!basicCard.draft.groupName.trim()) {
        basicCard.patchDraft({ groupName: created.name });
      }
      void Promise.resolve(onRefreshCatalog?.()).catch(() => undefined);
      return toWorkspaceSelectOption(created);
    },
    [basicCard, bridge, onRefreshCatalog],
  );

  const handleUnarchiveWorkspace = useCallback(
    async (targetWorkspaceId: string) => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      await bridge.invoke("workspaces.setArchived", { workspaceId: targetWorkspaceId, archived: false });
      setUnarchivedWorkspaceIds((prev) => (prev.includes(targetWorkspaceId) ? prev : [...prev, targetWorkspaceId]));
      void Promise.resolve(onRefreshCatalog?.()).catch(() => undefined);
    },
    [bridge, onRefreshCatalog],
  );

  const secretaryOptions = useMemo(() => {
    const curSec = basicCard.draft.secretaryId;
    const secDesc = (s: (typeof secretaries)[number]) => {
      const refKey = s.identity ? `identity:${s.identity}` : s.harness ? `harness:${s.harness}` : "";
      const idObj = refKey ? identityByValue.get(refKey) : undefined;
      return [
        idObj?.name || s.identity || s.harness || "未配身份",
        idObj?.model,
        !s.configured ? "未配身份" : !s.enabled ? "已停用" : "已启用",
      ].filter(Boolean).join(" · ");
    };
    const opts = [
      { value: "", label: "暂不指定秘书（全员空闲超时直接提醒您）" },
      ...secretaries.map((s) => ({
        value: s.id,
        label: s.name,
        description: secDesc(s),
      })),
    ];
    if (curSec && !secretaries.some((s) => s.id === curSec)) {
      opts.push({ value: curSec, label: "原绑定秘书（已不存在，请重新选择）" });
    }
    return opts;
  }, [secretaries, basicCard.draft.secretaryId, identityByValue]);

  const enabledMemberOptions = useMemo(
    () =>
      referenceMembers
        .filter((m) => m.id.trim() && !m.disabled)
        .map((m) => ({
          value: m.id.trim(),
          label: `${memberDraftDisplayName(m, identityByValue, m.id.trim())} (${m.id.trim()})`,
        })),
    [referenceMembers, identityByValue],
  );
  const isSingleEnabled = enabledMemberOptions.length === 1;
  const effectiveLeadId = isSingleEnabled
    ? enabledMemberOptions[0].value
    : enabledMemberOptions.some((o) => o.value === basicCard.draft.leadMemberId)
      ? basicCard.draft.leadMemberId
      : (enabledMemberOptions[0]?.value ?? "");

  // In edit mode, the persisted lead ID (from latestServerGroup) governs Member Card conflict display.
  const activeSavedLeadId = isCreate ? effectiveLeadId : (editingGroup?.leadMemberId ?? effectiveLeadId);

  const handleLeadChange = (nextLeadId: string) => {
    const prevLeadId = effectiveLeadId;
    clearCardNotice("basic");
    basicCard.patchDraft({ leadMemberId: nextLeadId });
    if (!isCreate || initialSeed || !nextLeadId || nextLeadId === prevLeadId) return;
    membersCard.setDraft((prev) => {
      const prevLead = prev.find((m) => m.id.trim() === prevLeadId);
      const nextLead = prev.find((m) => m.id.trim() === nextLeadId);
      if (!prevLead || !nextLead) return prev;
      const isOnlyDefaultLeadSkill =
        prevLead.tools.length === 1 &&
        prevLead.tools[0].kind === "skill" &&
        prevLead.tools[0].id === OFFICIAL_LEAD_SKILL_ID;
      if (!isOnlyDefaultLeadSkill || nextLead.tools.length > 0) return prev;
      const nextTarget = identityByValue.get(nextLead.identityRef)?.targetId;
      if (nextTarget && adapterCapabilities?.[nextTarget]?.skills === false) return prev;
      return prev.map((m) =>
        m.key === prevLead.key
          ? { ...m, tools: [] }
          : m.key === nextLead.key
            ? { ...m, tools: [{ kind: "skill", id: OFFICIAL_LEAD_SKILL_ID }] }
            : m,
      );
    });
  };

  const patrolTargetOptions = useMemo(() => {
    const options = [{ value: "", label: "跟随现任负责人（默认）" }, ...enabledMemberOptions];
    const pmId = collabCard.draft.patrolMemberId;
    const assigned = pmId && referenceMembers.find((m) => m.disabled && m.id.trim() === pmId);
    if (assigned) {
      const assignedLabel = memberDraftDisplayName(assigned, identityByValue, pmId);
      options.push({
        value: pmId,
        label: `${assignedLabel} (${pmId})（已停用 · 当前由负责人代班）`,
      });
    }
    return options;
  }, [enabledMemberOptions, referenceMembers, collabCard.draft.patrolMemberId, identityByValue]);

  const patrolTargetNotice = useMemo(() => {
    if (isCreate || !collabCard.draft.patrolEnabled || enabledMemberOptions.length <= 1 || !statuses) return null;
    const pmId = collabCard.draft.patrolMemberId;
    const targetId = pmId && enabledMemberOptions.some((o) => o.value === pmId) ? pmId : activeSavedLeadId;
    const state = statuses.get(targetId)?.status.state;
    if (state === "stopped") return "持续巡检已开启 · 目标未启动（不会自动冷启动，请先启动该成员会话）";
    if (state === "error" || state === "exited" || state === "unknown") {
      return "持续巡检已开启 · 目标异常（请检查或重启该成员会话）";
    }
    return null;
  }, [isCreate, collabCard.draft.patrolEnabled, collabCard.draft.patrolMemberId, enabledMemberOptions, statuses, activeSavedLeadId]);

  const idleWatchMembers = useMemo<IdleWatchMemberItem[]>(
    () =>
      referenceMembers
        .filter((m) => m.id.trim().length > 0)
        .map((m) => {
          const memberId = m.id.trim();
          return {
            id: memberId,
            label: memberDraftDisplayName(m, identityByValue, memberId),
            role: m.role.trim() || undefined,
            disabled: m.disabled === true,
            isLead: memberId === activeSavedLeadId,
          };
        }),
    [referenceMembers, identityByValue, activeSavedLeadId],
  );

  const computeUnsupportedSkillGuard = useCallback(
    (memberList: readonly MemberDraft[], sharedList: readonly ToolSelection[]) => {
      if (!adapterCapabilities) return null;
      const comboMap = new Map((toolsCatalog?.combinations ?? []).map((c) => [c.id, c]));
      const hits: {
        memberKey: string;
        memberLabel: string;
        targetId: string;
        removableMemberSkills: string[];
        removableSharedSkills: string[];
        comboSkills: string[];
        identitySkills: string[];
      }[] = [];

      for (const m of memberList) {
        if (m.disabled) continue;
        const identity = identityByValue.get(m.identityRef);
        const targetId = identity?.targetId;
        if (!targetId || adapterCapabilities[targetId]?.skills !== false) continue;

        const removableMemberSkills = m.tools.filter((sel) => sel.kind === "skill").map((sel) => sel.id);
        const removableSharedSkills = sharedList.filter((sel) => sel.kind === "skill").map((sel) => sel.id);
        const comboSkills = [...m.tools, ...sharedList]
          .filter((sel) => sel.kind === "combination" && selectionCarriesSkill(sel, comboMap))
          .map((sel) => sel.id);
        const identitySkills = (identity?.resolvedTools ?? []).filter((item) => item.kind === "skill").map((item) => item.id);

        if (removableMemberSkills.length || removableSharedSkills.length || comboSkills.length || identitySkills.length) {
          hits.push({
            memberKey: m.key,
            memberLabel: memberDraftDisplayName(m, identityByValue, m.id.trim() || "成员"),
            targetId,
            removableMemberSkills: [...new Set(removableMemberSkills)],
            removableSharedSkills: [...new Set(removableSharedSkills)],
            comboSkills: [...new Set(comboSkills)],
            identitySkills: [...new Set(identitySkills)],
          });
        }
      }
      if (hits.length === 0) return null;

      const removableKeys = new Set(hits.filter((h) => h.removableMemberSkills.length > 0).map((h) => h.memberKey));
      const hasRemovableShared = hits.some((h) => h.removableSharedSkills.length > 0);
      const hasCombo = hits.some((h) => h.comboSkills.length > 0);
      const summary = hits
        .map((h) => {
          const names = [...new Set([...h.removableMemberSkills, ...h.removableSharedSkills, ...h.comboSkills, ...h.identitySkills])];
          return `${h.memberLabel}（${h.targetId} · ${names.join("、")}）`;
        })
        .join("；");
      return {
        summary,
        canQuickRemove: removableKeys.size > 0 || hasRemovableShared,
        removableKeys,
        hasRemovableShared,
        hasCombo,
      };
    },
    [adapterCapabilities, identityByValue, toolsCatalog],
  );

  const membersSkillGuard = useMemo(
    () => computeUnsupportedSkillGuard(membersCard.draft, isCreate ? collabCard.draft.sharedTools : collabCard.baseline.sharedTools),
    [computeUnsupportedSkillGuard, membersCard.draft, isCreate, collabCard.draft.sharedTools, collabCard.baseline.sharedTools],
  );

  const collabSkillGuard = useMemo(
    () => (isCreate ? null : computeUnsupportedSkillGuard(membersCard.baseline, collabCard.draft.sharedTools)),
    [computeUnsupportedSkillGuard, isCreate, membersCard.baseline, collabCard.draft.sharedTools],
  );

  useEffect(() => {
    if (isCreate && (collabSkillGuard || membersSkillGuard?.hasRemovableShared)) {
      setAdvancedOpen(true);
    }
  }, [isCreate, collabSkillGuard, membersSkillGuard]);

  const handleQuickRemoveMemberSkills = () => {
    if (!membersSkillGuard || savingCard || savingCardRef.current) return;
    if (membersSkillGuard.removableKeys.size > 0) {
      clearCardNotice("members");
      membersCard.setDraft((prev) =>
        prev.map((m) =>
          membersSkillGuard.removableKeys.has(m.key)
            ? { ...m, tools: m.tools.filter((sel) => sel.kind !== "skill") }
            : m,
        ),
      );
    }
    if (isCreate && membersSkillGuard.hasRemovableShared) {
      collabCard.patchDraft({ sharedTools: collabCard.draft.sharedTools.filter((sel) => sel.kind !== "skill") });
    }
  };

  const handleQuickRemoveSharedSkills = () => {
    if (!collabSkillGuard?.hasRemovableShared) return;
    clearCardNotice("collab");
    collabCard.patchDraft({ sharedTools: collabCard.draft.sharedTools.filter((sel) => sel.kind !== "skill") });
  };

  // Validators for each slice
  const parseMembersSlice = (
    draftList: readonly MemberDraft[],
  ): GroupMember[] | { error: string; memberKey?: string; focusId?: string } => {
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
          m.identityRef !== encodeIdentityRef(latestServerGroupRef.current?.members.find((orig) => orig.id === mId)))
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
      const primaryId = resolvePrimaryIdentityId({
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
      return { error: t("written.groups.err.membersActiveMinOne", "至少需要 1 名在岗成员。") };
    }
    return parsedMembers;
  };

  const parseCollabSlice = (
    slice: GroupCollabSlice,
    validMemberIds: ReadonlySet<string>,
  ):
    | Pick<Group, "sharedTools" | "idleWatch" | "patrol" | "sessionRotation" | "fallback" | "rules">
    | { error: string; fieldId?: string } => {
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
        error: t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。"),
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
  };

  // Independent partial-merge save handlers (edit mode)
  const handleSaveBasic = async () => {
    if (!editing || !latestServerGroupRef.current || savingCard || savingCardRef.current || avatarBusy) return;
    const latest = latestServerGroupRef.current;
    const trimmedName = basicCard.draft.groupName.trim();
    if (!trimmedName) {
      setBasicSubmitAttempted(true);
      reportCardError("basic", t("written.groups.err.nameRequired", "请填写项目组名称。"), "grp-name");
      return;
    }
    const resolvedAvatar = basicCard.draft.avatar.trim() || undefined;
    const enabledSaved = latest.members.filter((m) => !m.disabled);
    const resolvedLead =
      enabledSaved.length === 1
        ? enabledSaved[0].id
        : enabledSaved.some((m) => m.id === basicCard.draft.leadMemberId.trim())
          ? basicCard.draft.leadMemberId.trim()
          : (enabledSaved[0]?.id ?? latest.leadMemberId);
    const resolvedSecretaryId = basicCard.draft.secretaryId.trim() || undefined;
    const resolvedCoSecretaryIds = normalizeCoSecretaries(
      basicCard.draft.coSecretaryIds,
      resolvedSecretaryId ?? "",
    );

    const merged = applyAllowNonLeadSecretaryContact(
      mergeCardPatch(latest as Group & Record<string, unknown>, {
        name: trimmedName,
        avatar: resolvedAvatar,
        leadMemberId: resolvedLead,
        lifecycle: basicCard.draft.lifecycle,
        secretaryId: resolvedSecretaryId,
        coSecretaryIds: resolvedCoSecretaryIds,
        leadFullControl: basicCard.draft.leadFullControl,
        leadDispatchOnly: basicCard.draft.leadDispatchOnly ? true : undefined,
      }) as Group,
      basicCard.draft.allowNonLeadSecretaryContact,
    );
    if (!resolvedAvatar) delete merged.avatar;
    if (!resolvedSecretaryId) delete merged.secretaryId;
    if (!basicCard.draft.leadDispatchOnly) delete merged.leadDispatchOnly;

    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const submittedDraft = basicCard.draft;
    const savedSlice: GroupBasicSlice = {
      groupName: trimmedName,
      avatar: resolvedAvatar ?? "",
      leadMemberId: resolvedLead,
      lifecycle: basicCard.draft.lifecycle,
      secretaryId: resolvedSecretaryId ?? "",
      coSecretaryIds: resolvedCoSecretaryIds,
      leadFullControl: basicCard.draft.leadFullControl,
      leadDispatchOnly: basicCard.draft.leadDispatchOnly,
      allowNonLeadSecretaryContact: basicCard.draft.allowNonLeadSecretaryContact,
    };
    setSaving("basic");
    clearCardNotice("basic");
    try {
      await onSubmitUpdate(editing.workspaceId, merged);
      if (reqId !== genRef.current) return;
      latestServerGroupRef.current = merged;
      basicCard.setDraft((cur) => (deepEqualSlice(cur, submittedDraft) ? savedSlice : cur));
      basicCard.commit(savedSlice, submittedKey);
      const msg = t("written.groups.savedBasic", "已保存项目组基础与归属配置。");
      setBasicSubmitAttempted(false);
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus?.(msg);
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportCardError("basic", formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSaving(null);
    }
  };

  const saveMembersDirect = async (submittedDrafts: MemberDraft[], nextLeadDispatchOnly?: boolean, surfaceCardError = false): Promise<void> => {
    if (!editing || !latestServerGroupRef.current) {
      throw new Error(t("written.groups.err.configLoading", "项目组配置尚未加载完成，请稍后再试。"));
    }
    if (savingCard || savingCardRef.current) {
      const msg = t("written.groups.err.anotherSaving", "当前有其他配置正在保存，请等待完成后再重试。");
      if (surfaceCardError) reportCardError("members", msg);
      throw new Error(msg);
    }
    const latest = latestServerGroupRef.current;
    const parsed = parseMembersSlice(submittedDrafts);
    if (!Array.isArray(parsed)) {
      if (surfaceCardError) {
        reportCardError("members", parsed.error);
        if (parsed.memberKey) {
          setMemberModalRequest({
            target: parsed.memberKey,
            seq: ++memberOpenSeqRef.current,
            focusId: parsed.focusId,
          });
        }
      }
      throw new Error(parsed.error);
    }
    if (!parsed.some((m) => m.id === latest.leadMemberId && !m.disabled)) {
      const msg = t("written.groups.leadConflict", "请先在「基础与归属」更换负责人后再移除或停用当前负责人。");
      if (surfaceCardError) reportCardError("members", msg);
      throw new Error(msg);
    }
    const patch: Record<string, unknown> = { members: parsed, ...(nextLeadDispatchOnly !== undefined ? { leadDispatchOnly: nextLeadDispatchOnly || undefined } : {}) };
    const merged = mergeCardPatch(latest as Group & Record<string, unknown>, patch) as Group;
    if (nextLeadDispatchOnly === false) delete merged.leadDispatchOnly;
    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const baseDraft = membersCard.draft;
    const savedDrafts = parsed.map((m) =>
      makeMemberDraft(m, defaultIdentityRef, identities, { persistedId: m.id }),
    );
    setSaving("members");
    clearCardNotice("members");
    try {
      await onSubmitUpdate(editing.workspaceId, merged);
      if (reqId !== genRef.current) return;
      latestServerGroupRef.current = merged;
      const keyed = savedDrafts.map((item, idx) => ({ ...item, key: submittedDrafts[idx]?.key ?? item.key }));
      membersCard.setDraft((cur) => reconcileSavedDraft(cur, baseDraft, keyed, equalMemberDrafts));
      membersCard.commit(keyed, submittedKey);
      if (nextLeadDispatchOnly !== undefined) {
        basicCard.setDraft((cur) => ({ ...cur, leadDispatchOnly: nextLeadDispatchOnly }));
        basicCard.commit({ ...basicCard.baseline, leadDispatchOnly: nextLeadDispatchOnly }, submittedKey);
      }
      const msg = t("written.groups.savedMembers", "已保存项目组成员配置。");
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus?.(msg);
    } catch (err) {
      if (reqId !== genRef.current) return;
      const msg = formatVortexError(err);
      if (surfaceCardError) reportCardError("members", msg);
      throw new Error(msg);
    } finally {
      if (reqId === genRef.current) setSaving(null);
    }
  };
  const handleSaveMembers = () => saveMembersDirect(membersCard.draft, undefined, true).catch(() => undefined);

  const handleSaveCollab = async () => {
    if (!editing || !latestServerGroupRef.current || savingCard || savingCardRef.current) return;
    setCollabSubmitAttempted(true);
    const latest = latestServerGroupRef.current;
    const validIds = new Set(latest.members.map((m) => m.id));
    const submittedDraft = collabCard.draft;
    const parsed = parseCollabSlice(submittedDraft, validIds);
    if ("error" in parsed) {
      reportCardError("collab", parsed.error, parsed.fieldId);
      return;
    }

    const merged = mergeCardPatch(latest as Group & Record<string, unknown>, parsed) as Group;
    if (!parsed.sharedTools?.length) delete merged.sharedTools;
    if (!parsed.patrol) delete merged.patrol;
    if (!parsed.sessionRotation) delete merged.sessionRotation;

    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const savedSlice = groupToCollabSlice(merged, defaultRules);
    setSaving("collab");
    clearCardNotice("collab");
    try {
      await onSubmitUpdate(editing.workspaceId, merged);
      if (reqId !== genRef.current) return;
      latestServerGroupRef.current = merged;
      collabCard.setDraft((cur) =>
        equalCollabSlice(cur, submittedDraft)
          ? {
              ...savedSlice,
              idleLanes: savedSlice.idleLanes.map((lane, idx) => ({ ...lane, key: cur.idleLanes[idx]?.key ?? lane.key })),
            }
          : cur,
      );
      collabCard.commit(savedSlice, submittedKey);
      setCollabSubmitAttempted(false);
      const msg = t("written.groups.savedCollab", "已保存共享工具、协作与规矩配置。");
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus?.(msg);
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportCardError("collab", formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSaving(null);
    }
  };

  // Single-submit handler (create mode)
  const handleCreateSubmit = async () => {
    if (savingCard || savingCardRef.current || avatarBusy) return;
    setBasicSubmitAttempted(true);
    setCollabSubmitAttempted(true);
    const pendingInlineCreate = !workspaceChoice && Boolean(workspaceSelectRef.current?.isCreateOpen());
    if (!workspaceChoice && !pendingInlineCreate) {
      reportCardError(
        "create",
        t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"),
        "grp-ws-select",
      );
      return;
    }
    if (pendingInlineCreate) {
      const wsErr = workspaceSelectRef.current?.validatePendingCreate();
      if (wsErr) {
        return;
      }
    }
    const trimmedName = basicCard.draft.groupName.trim();
    if (!trimmedName) {
      reportCardError("create", t("written.groups.err.nameRequired", "请填写项目组名称。"), "grp-name");
      return;
    }
    const parsedMembers = parseMembersSlice(membersCard.draft);
    if (!Array.isArray(parsedMembers)) {
      reportCardError("create", parsedMembers.error);
      if (parsedMembers.memberKey) {
        setMemberModalRequest({
          target: parsedMembers.memberKey,
          seq: ++memberOpenSeqRef.current,
          focusId: parsedMembers.focusId,
        });
      }
      return;
    }
    const enabledList = parsedMembers.filter((m) => !m.disabled);
    const resolvedLead =
      enabledList.length === 1
        ? enabledList[0].id
        : enabledList.some((m) => m.id === basicCard.draft.leadMemberId.trim())
          ? basicCard.draft.leadMemberId.trim()
          : enabledList[0].id;
    const validIds = new Set(parsedMembers.map((m) => m.id));
    const parsedCollab = parseCollabSlice(collabCard.draft, validIds);
    if ("error" in parsedCollab) {
      setAdvancedOpen(true);
      reportCardError("create", parsedCollab.error, parsedCollab.fieldId);
      return;
    }
    const resolvedAvatar = basicCard.draft.avatar.trim() || undefined;
    const resolvedSecretaryId = basicCard.draft.secretaryId.trim() || undefined;
    const resolvedCoSecretaryIds = normalizeCoSecretaries(
      basicCard.draft.coSecretaryIds,
      resolvedSecretaryId ?? "",
    );
    const built = applyAllowNonLeadSecretaryContact(
      {
        specVersion: "1" as const,
        name: trimmedName,
        ...(resolvedAvatar ? { avatar: resolvedAvatar } : {}),
        leadMemberId: resolvedLead,
        rules: parsedCollab.rules,
        ...(parsedCollab.sharedTools?.length ? { sharedTools: parsedCollab.sharedTools } : {}),
        lifecycle: basicCard.draft.lifecycle,
        ...(resolvedSecretaryId ? { secretaryId: resolvedSecretaryId } : {}),
        ...(resolvedCoSecretaryIds.length ? { coSecretaryIds: resolvedCoSecretaryIds } : {}),
        leadFullControl: basicCard.draft.leadFullControl,
        ...(basicCard.draft.leadDispatchOnly ? { leadDispatchOnly: true } : {}),
        idleWatch: parsedCollab.idleWatch,
        ...(parsedCollab.patrol ? { patrol: parsedCollab.patrol } : {}),
        ...(parsedCollab.sessionRotation ? { sessionRotation: parsedCollab.sessionRotation } : {}),
        ...(parsedCollab.fallback ? { fallback: parsedCollab.fallback } : {}),
        members: parsedMembers,
      } as Group,
      basicCard.draft.allowNonLeadSecretaryContact,
    );

    const reqId = ++genRef.current;
    setSaving("create");
    try {
      let resolvedWorkspaceId = workspaceChoice;
      if (!resolvedWorkspaceId && workspaceSelectRef.current?.isCreateOpen()) {
        const createdId = await workspaceSelectRef.current.commitPendingCreate();
        if (reqId !== genRef.current) return;
        if (!createdId) return;
        resolvedWorkspaceId = createdId;
      }
      if (!resolvedWorkspaceId) {
        reportCardError(
          "create",
          t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"),
          "grp-ws-select",
        );
        return;
      }
      const params: Record<string, unknown> = { workspaceId: resolvedWorkspaceId, group: built };
      await onSubmitCreate(params);
      recordRecentWorkspace(resolvedWorkspaceId);
      if (reqId !== genRef.current) return;
      onDirtyChange?.(false);
      if (closeOnCreate) onCancel?.();
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportCardError("create", formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSaving(null);
    }
  };

  const renderSkillGuardBanner = (
    guard: NonNullable<typeof membersSkillGuard> | null,
    onQuickRemove: () => void,
  ) =>
    guard ? (
      <div className="iw-adapter-guard" role="status">
        <div className="iw-adapter-guard-head">
          <div className="iw-adapter-guard-copy">
            <Icon name="alert" />
            <span>
              当前 AI 引擎暂不支持直接挂载 Skill：{guard.summary}。为避免启动成员受阻，
              {guard.canQuickRemove
                ? guard.hasCombo
                  ? "可一键移除独立挂载的不兼容 Skill，含 Skill 的工具组合保留不变、请在工具编辑器中调整（不影响保存，也可改换支持 Skill 的引擎）。"
                  : "可一键移除不兼容 Skill（不影响保存，也可改换支持 Skill 的引擎）。"
                : guard.hasCombo
                  ? "含 Skill 的工具组合保留不变，请在工具编辑器中调整（不影响保存，也可改换支持 Skill 的引擎）。"
                  : "请在身份配置中调整或改换支持 Skill 的引擎（不影响保存）。"}
            </span>
          </div>
          {guard.canQuickRemove && (
            <Button size="small" variant="quiet" onClick={onQuickRemove}>
              一键移除不兼容 Skill
            </Button>
          )}
        </div>
      </div>
    ) : null;

  const basicAdvancedFields = (
    <>
      <Field label={t("written.groups.field.status", "项目状态")} htmlFor="grp-lifecycle">
        <Select
          id="grp-lifecycle"
          options={lifecycleOptions}
          value={basicCard.draft.lifecycle}
          onChange={(val) => {
            clearCardNotice("basic");
            basicCard.patchDraft({ lifecycle: val as "active" | "paused" | "completed" });
          }}
        />
      </Field>

      <Field
        label={t("written.groups.field.primarySecretary", "主秘书（1 位单选，选填）")}
        htmlFor="grp-secretary"
        hint={t(
          "written.groups.field.primarySecretaryHint",
          "唯一主秘书独占定时主动巡检、空闲提醒全员超时升级与修改本组秘书名单的权限。",
        )}
      >
        <Select
          id="grp-secretary"
          options={secretaryOptions}
          value={basicCard.draft.secretaryId}
          onChange={(val) => {
            clearCardNotice("basic");
            basicCard.setDraft((prev) => ({
              ...prev,
              secretaryId: val,
              coSecretaryIds: normalizeCoSecretaries(prev.coSecretaryIds, val),
            }));
          }}
        />
      </Field>

      {(() => {
        const primaryId = basicCard.draft.secretaryId.trim();
        const availableCo = secretaries.filter((s) => s.id !== primaryId);
        const knownIds = new Set(secretaries.map((s) => s.id));
        const missingCo = basicCard.draft.coSecretaryIds.filter((id) => id !== primaryId && !knownIds.has(id));
        const selectedSet = new Set(basicCard.draft.coSecretaryIds);
        const toggleCoSecretary = (secId: string) => {
          clearCardNotice("basic");
          basicCard.setDraft((prev) => {
            const exists = prev.coSecretaryIds.includes(secId);
            const next = exists
              ? prev.coSecretaryIds.filter((id) => id !== secId)
              : [...prev.coSecretaryIds, secId];
            return { ...prev, coSecretaryIds: normalizeCoSecretaries(next, prev.secretaryId) };
          });
        };
        return (
          <Field
            label={t("written.groups.field.coSecretaries", "协管副秘书（可多选）")}
            hint={t(
              "written.groups.field.coSecretariesHint",
              "副秘书拥有本群阅读、发群消息、成员管理与审批等受控权限；群内回复副秘书消息将精准回推给该副秘书。定时巡检、空闲提醒超时升级与调整秘书名单仍独占主秘书。",
            )}
          >
            <div className="written-co-sec-wrap" data-co-secretaries-section="">
              {availableCo.length === 0 && missingCo.length === 0 ? (
                <p className="written-co-sec-empty">
                  {secretaries.length <= 1
                    ? t("written.groups.coSec.emptyOnlyOne", "当前暂无其他可协管秘书；可在「秘书」书签新增更多秘书后勾选。")
                    : t("written.groups.coSec.emptyNone", "暂无可选协管副秘书。")}
                </p>
              ) : (
                <div
                  className="written-co-sec-grid"
                  role="group"
                  aria-label={t("written.groups.field.coSecretaries", "协管副秘书（可多选）")}
                >
                  {availableCo.map((sec) => {
                    const checked = selectedSet.has(sec.id);
                    const stateTag = !sec.configured
                      ? t("written.groups.coSec.unconfigured", "未配身份")
                      : !sec.enabled
                        ? t("written.groups.coSec.disabled", "已停用")
                        : null;
                    const coRef = sec.identity ? `identity:${sec.identity}` : sec.harness ? `harness:${sec.harness}` : "";
                    const coIdentity = coRef ? identityByValue.get(coRef) : undefined;
                    const coSub = [coIdentity?.name || sec.identity || sec.harness || "未配身份", coIdentity?.model].filter(Boolean).join(" · ");
                    return (
                      <label
                        key={sec.id}
                        className={`written-co-sec-item${checked ? " is-checked" : ""}`}
                        data-co-secretary-id={sec.id}
                        title={`${sec.name} · ${coSub}`}
                      >
                        <input
                          type="checkbox"
                          className="written-co-sec-check"
                          checked={checked}
                          onChange={() => toggleCoSecretary(sec.id)}
                        />
                        <span className="written-co-sec-copy">
                          <span className="written-co-sec-name">{sec.name}</span>
                          <span className="written-co-sec-id">{coSub}</span>
                        </span>
                        {stateTag && <span className="written-co-sec-tag">{stateTag}</span>}
                      </label>
                    );
                  })}
                  {missingCo.map((id) => (
                    <label
                      key={id}
                      className="written-co-sec-item is-checked is-missing"
                      data-co-secretary-id={id}
                      title={id}
                    >
                      <input
                        type="checkbox"
                        className="written-co-sec-check"
                        checked
                        onChange={() => toggleCoSecretary(id)}
                      />
                      <span className="written-co-sec-copy">
                        <span className="written-co-sec-name">{id}</span>
                        <span className="written-co-sec-id">
                          {t("written.groups.coSec.missing", "已不存在，取消勾选可清理")}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
              <div className="written-co-sec-boundary">
                <Icon name="alert" />
                <span>
                  {t(
                    "written.groups.coSec.boundaryNote",
                    "巡检与空闲提醒升级仅触发主秘书，副秘书不会重复巡检；副秘书不可修改本组主/副秘书绑定名单。",
                  )}
                </span>
              </div>
            </div>
          </Field>
        );
      })()}

      <div className="written-lead-control-box">
        <label
          className={`written-lead-control-tile${basicCard.draft.leadFullControl ? " is-on" : ""}`}
          data-lead-full-control={basicCard.draft.leadFullControl ? "true" : "false"}
        >
          <span className="wsc-perm-switch">
            <input
              id="grp-lead-full-control"
              type="checkbox"
              role="switch"
              className="wsc-perm-switch-input"
              checked={basicCard.draft.leadFullControl}
              onChange={(e) => {
                clearCardNotice("basic");
                basicCard.patchDraft({ leadFullControl: e.target.checked });
              }}
            />
            <span className="wsc-perm-switch-track" aria-hidden="true">
              <span className="wsc-perm-switch-thumb" />
            </span>
          </span>
          <span className="written-lead-control-copy">
            <span className="written-lead-control-title">
              {t("written.groups.leadControl.title", "允许负责人管理整组配置")}
            </span>
            <span className="written-lead-control-sub">
              {t(
                "written.groups.leadControl.sub",
                "开启后，负责人可通过 MCP 调整本组名称、规矩、共享工具、巡检与空闲监控、生命周期及成员岗位与启停（默认开启）。",
              )}
            </span>
          </span>
        </label>
        <p className="wsc-perms-lock">
          {t(
            "written.groups.leadControl.lock",
            "锁死本组范围且禁停/删负责人自身；「整组管理开关 / 指定负责人 / 负责秘书」仅限您在此页面调整。",
          )}
        </p>
        {!isSingleEnabled && (
          <LeadDispatchOnlySwitch
            id="grp-lead-dispatch-only"
            checked={basicCard.draft.leadDispatchOnly}
            onChange={(leadDispatchOnly) => { clearCardNotice("basic"); basicCard.patchDraft({ leadDispatchOnly }); }}
          />
        )}
        <label
          className={`written-lead-control-tile${basicCard.draft.allowNonLeadSecretaryContact ? " is-on" : ""}`}
          data-allow-non-lead-secretary-contact={basicCard.draft.allowNonLeadSecretaryContact ? "true" : "false"}
        >
          <span className="wsc-perm-switch">
            <input
              id="grp-allow-non-lead-secretary-contact"
              type="checkbox"
              role="switch"
              className="wsc-perm-switch-input"
              checked={basicCard.draft.allowNonLeadSecretaryContact}
              onChange={(e) => {
                clearCardNotice("basic");
                basicCard.patchDraft({ allowNonLeadSecretaryContact: e.target.checked });
              }}
            />
            <span className="wsc-perm-switch-track" aria-hidden="true">
              <span className="wsc-perm-switch-thumb" />
            </span>
          </span>
          <span className="written-lead-control-copy">
            <span className="written-lead-control-title">
              {t("written.groups.allowNonLeadSecretaryContact.title", "允许普通成员联系秘书")}
            </span>
            <span className="written-lead-control-sub">
              {t(
                "written.groups.allowNonLeadSecretaryContact.sub",
                "默认关闭，仅负责人可 @ 唤醒或抄送秘书；开启后普通成员也可在群聊中直接联系或抄送本组秘书。",
              )}
            </span>
          </span>
        </label>
      </div>
    </>
  );

  const basicSection = (
    <ConfigSectionCard
      title={t("written.groups.secBasic.title", "基本信息与归属")}
      dirty={!isCreate && basicCard.dirty}
      tone={isCreate ? "highlight" : "default"}
      badge={isCreate ? <SaveBoundaryPill state="pending" /> : <SaveBoundaryPill state={basicCard.dirty ? "dirty" : "active"} />}
      subtitle={
        isCreate
          ? t("written.groups.secBasic.subCreate", "先选定工作区并填写组名，再配置成员席位即可创建。")
          : t("written.groups.secBasic.subEdit", "调整名称、负责人、项目状态、负责秘书与负责人整组权限；独立保存，不影响其他卡片草稿。")
      }
      footHint={
        !isCreate
          ? basicCard.dirty
            ? t("written.groups.footDirty", "当前表单存在未保存改动，保存后同步写入工作区 .hikoo/group.json。")
            : t("written.groups.footClean", "当前配置已与工作区 .hikoo/group.json 一致，独立保存不影响其他页签草稿。")
          : undefined
      }
      footActions={
        !isCreate ? (
          <CardSaveBar
            dirty={basicCard.dirty}
            saving={savingCard === "basic"}
            canSave={!avatarBusy}
            confirmBeforeSave={false}
            changeToken={basicCard.changeToken}
            onSave={handleSaveBasic}
            onReset={() => {
              basicCard.reset();
              clearCardNotice("basic");
            }}
          />
        ) : undefined
      }
    >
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
            options={availableWorkspaceOptions}
            allWorkspaces={allWorkspaceOptions}
            value={workspaceChoice}
            placeholder={
              availableWorkspaceOptions.length === 0
                ? t("written.groups.wsPlaceholderEmpty", "暂无可用工作区，请在下方输入名称快速新建…")
                : t("written.groups.wsPlaceholder", "请选择目标工作区，或点击右侧「+ 新建工作区」…")
            }
            emptyHint={
              allWorkspaceOptions.length > 0
                ? t(
                    "written.groups.wsEmptyAllBound",
                    "已有工作区均已绑定项目组或接力工作台，请点击「+ 新建工作区」输入名称自动创建。",
                  )
                : t(
                    "written.groups.wsEmptyNone",
                    "尚未登记工作区，输入名称即可在默认工作区目录自动创建，或手动选择本地目录。",
                  )
            }
            onChange={(nextId) => {
              setWorkspaceChoice(nextId);
              if (nextId) recordRecentWorkspace(nextId);
            }}
            onCreateWorkspace={bridge ? handleQuickCreateWorkspace : undefined}
            onUnarchiveWorkspace={bridge ? handleUnarchiveWorkspace : undefined}
            initialCreateRootPath={prefillCreateRoot || undefined}
            openCreateSeq={openCreateSeq}
            duplicateUnavailableHint={(existing) =>
              relayWorkspaceIds.has(existing.id)
                ? t(
                    "written.groups.wsDuplicateRelay",
                    "工作区「{name}」已用于多身份接力工作台，无法绑定为项目组，请改选或新建其他目录。",
                    { name: existing.name },
                  )
                : t(
                    "written.groups.wsDuplicateBound",
                    "工作区「{name}」已绑定现有项目组，无法重复创建项目组，请改选其他目录。",
                    { name: existing.name },
                  )
            }
          />
        </Field>
      ) : (
        editing && (
          <div className="written-workspace-jump-card">
            <div className="written-workspace-jump-info">
              <span className="written-workspace-jump-label">{t("written.groups.field.workspace", "关联工作区")}</span>
              <span className="written-workspace-jump-id sp-selectable">{editing.workspaceId}</span>
              <span className="written-workspace-jump-path sp-selectable" title={editing.rootPath}>
                {editing.rootPath}
              </span>
            </div>
            {onOpenWorkspace && (
              <Button size="small" variant="quiet" onClick={() => onOpenWorkspace(editing.workspaceId)}>
                <Icon name="folder" />
                <span>{t("written.groups.field.openLibrary", "进入友AI之馆管理仓库与分支 ↗")}</span>
              </Button>
            )}
          </div>
        )
      )}

      <Field
        label={t("written.groups.field.name", "项目组名称")}
        required
        htmlFor="grp-name"
        reserveMessageSlot
        error={
          basicSubmitAttempted && !basicCard.draft.groupName.trim()
            ? t("written.groups.err.nameRequired", "请填写项目组名称。")
            : undefined
        }
      >
        <input
          id="grp-name"
          data-drawer-autofocus=""
          className="sp-input"
          aria-invalid={basicSubmitAttempted && !basicCard.draft.groupName.trim() ? "true" : undefined}
          value={basicCard.draft.groupName}
          placeholder={t("written.groups.field.namePh", "例如：核心研发组")}
          onChange={(e) => {
            clearCardNotice("basic");
            basicCard.patchDraft({ groupName: e.target.value });
          }}
        />
      </Field>

      <AvatarPickerField
        key={entityKey ?? "create"}
        label={t("written.groups.field.avatar", "项目组头像（选填）")}
        value={basicCard.draft.avatar}
        fallbackName={basicCard.draft.groupName.trim() || t("written.groups.new", "新建项目组")}
        tone="seal"
        onChange={(nextAvatar) => {
          clearCardNotice("basic");
          basicCard.patchDraft({ avatar: nextAvatar });
        }}
        onBusyChange={setAvatarBusy}
      />

      {!isSingleEnabled ? (
        <Field label={t("written.groups.field.lead", "项目组负责人")} required htmlFor="grp-lead">
          <Select id="grp-lead" options={enabledMemberOptions} value={effectiveLeadId} onChange={handleLeadChange} />
        </Field>
      ) : (
        <p className="written-single-lead-hint">
          {t(
            "written.groups.field.singleLeadHint",
            "当前为单人项目组，已自动将唯一在岗成员「{label}」设为负责人。",
            { label: enabledMemberOptions[0]?.label ?? "" },
          )}
        </p>
      )}
      {!isCreate && basicAdvancedFields}
    </ConfigSectionCard>
  );

  const membersSection = (
    <GroupMemberFields
      members={membersCard.draft}
      leadMemberId={activeSavedLeadId}
      leadDispatchOnly={basicCard.draft.leadDispatchOnly}
      showLeadDispatchOnly={!isSingleEnabled}
      onLeadDispatchOnlyChange={isCreate ? (leadDispatchOnly) => { clearCardNotice("basic"); basicCard.patchDraft({ leadDispatchOnly }); } : undefined}
      openMemberId={memberModalRequest?.target}
      openMemberSeq={memberModalRequest?.seq ?? 0}
      openMemberFocusId={memberModalRequest?.focusId}
      saveBusy={savingCard !== null}
      onSaveMembers={!isCreate ? saveMembersDirect : undefined}
      patrolMemberId={collabCard.baseline.patrolEnabled ? collabCard.baseline.patrolMemberId : undefined}
      workspaceRoot={
        !isCreate
          ? editing?.rootPath
          : effectiveWorkspaces.find((w) => w.id === workspaceChoice)?.rootPath
      }
      identities={identities}
      sharedTools={isCreate ? collabCard.draft.sharedTools : collabCard.baseline.sharedTools}
      toolsCatalog={toolsCatalog}
      adapterCapabilities={adapterCapabilities}
      dirty={!isCreate && membersCard.dirty}
      badge={isCreate ? <SaveBoundaryPill state="pending" /> : <SaveBoundaryPill state={membersCard.dirty ? "dirty" : "active"} />}
      footHint={
        !isCreate
          ? membersCard.dirty
            ? t("written.groups.footDirty", "当前表单存在未保存改动，保存后同步写入工作区 .hikoo/group.json。")
            : t("written.groups.footClean", "当前配置已与工作区 .hikoo/group.json 一致，独立保存不影响其他页签草稿。")
          : undefined
      }
      footActions={
        !isCreate ? (
          <CardSaveBar
            dirty={membersCard.dirty}
            saving={savingCard === "members"}
            confirmBeforeSave={false}
            changeToken={membersCard.changeToken}
            onSave={handleSaveMembers}
            onReset={() => {
              membersCard.reset();
              clearCardNotice("members");
            }}
          />
        ) : undefined
      }
      footerNotice={
        <>
          {renderSkillGuardBanner(membersSkillGuard, handleQuickRemoveMemberSkills)}
        </>
      }
      createDraft={() =>
        makeMemberDraft({ id: "", name: "", role: "" }, defaultIdentityRef, identities)
      }
      onCommitAdd={(draft) => {
        clearCardNotice("members");
        membersCard.setDraft((prev) => [...prev, draft]);
      }}
      onUpdate={(key, patch) => {
        clearCardNotice("members");
        membersCard.setDraft((prev) => prev.map((m) => (m.key === key ? { ...m, ...patch } : m)));
      }}
      onRemove={(key) => {
        clearCardNotice("members");
        membersCard.setDraft((prev) => (prev.length <= 1 ? prev : prev.filter((m) => m.key !== key)));
      }}
    />
  );

  const collabFieldErrors = useMemo(() => {
    const laneNameErrors = new Map<string, string>();
    if (!collabSubmitAttempted) {
      return {
        idleLeadError: undefined as string | undefined,
        idleEscalateError: undefined as string | undefined,
        laneRepeatError: undefined as string | undefined,
        laneNameErrors,
        patrolIntervalError: undefined as string | undefined,
        sessionRotateMbError: undefined as string | undefined,
      };
    }
    const slice = collabCard.draft;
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
    };
  }, [collabSubmitAttempted, collabCard.draft, locale]);

  const collabSection = (
    <ConfigSectionCard
      title={t("written.groups.secCollab.title", "共享工具、协作与规矩")}
      dirty={!isCreate && collabCard.dirty}
      badge={isCreate ? <SaveBoundaryPill state="pending" /> : <SaveBoundaryPill state={collabCard.dirty ? "dirty" : "active"} />}
      subtitle={t("written.groups.secCollab.sub", "配置全组共享工具、超时空闲监控、持续巡检与组规矩；独立保存，不影响其他卡片草稿。")}
      footHint={
        isCreate
          ? t("written.groups.footCreate", "创建后立即落盘 .hikoo/group.json 并解锁右侧组织架构图配置。")
          : collabCard.dirty
            ? t("written.groups.footDirty", "当前表单存在未保存改动，保存后同步写入工作区 .hikoo/group.json。")
            : t("written.groups.footClean", "当前配置已与工作区 .hikoo/group.json 一致，独立保存不影响其他页签草稿。")
      }
      footActions={
        !isCreate ? (
          <CardSaveBar
            dirty={collabCard.dirty}
            saving={savingCard === "collab"}
            confirmBeforeSave={false}
            changeToken={collabCard.changeToken}
            onSave={handleSaveCollab}
            onReset={() => {
              collabCard.reset();
              setCollabSubmitAttempted(false);
              clearCardNotice("collab");
            }}
          />
        ) : undefined
      }
    >
      <ToolSelectionField
        label={t("written.groups.field.sharedTools", "全组共享工具（选填）")}
        hint={t(
          "written.groups.field.sharedToolsHint",
          "注入本组所有成员会话；若组内混用不支持普通 MCP/Skill 的引擎，可改配到支持该能力的成员岗位层。",
        )}
        toolsCatalog={toolsCatalog}
        value={collabCard.draft.sharedTools}
        onChange={(sharedTools) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ sharedTools });
        }}
      />

      <BuiltinMcpCard scope="member" />

      {!isCreate && renderSkillGuardBanner(collabSkillGuard, handleQuickRemoveSharedSkills)}

      <IdleWatchSection
        enabled={collabCard.draft.idleEnabled}
        mode={collabCard.draft.idleMode}
        leadMinutes={collabCard.draft.idleMinutes}
        escalateMinutes={collabCard.draft.escalateMinutes}
        laneRepeatMinutes={collabCard.draft.laneRepeatMinutes}
        lanes={collabCard.draft.idleLanes}
        members={idleWatchMembers}
        leadMinutesError={collabFieldErrors.idleLeadError}
        escalateMinutesError={collabFieldErrors.idleEscalateError}
        laneRepeatError={collabFieldErrors.laneRepeatError}
        laneNameErrors={collabFieldErrors.laneNameErrors}
        onEnabledChange={(idleEnabled) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ idleEnabled });
        }}
        onModeChange={(idleMode) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ idleMode });
        }}
        onLeadMinutesChange={(idleMinutes) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ idleMinutes });
        }}
        onEscalateMinutesChange={(escalateMinutes) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ escalateMinutes });
        }}
        onLaneRepeatMinutesChange={(laneRepeatMinutes) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ laneRepeatMinutes });
        }}
        onLanesChange={(idleLanes) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ idleLanes });
        }}
      />

      {!isSingleEnabled && (
        <>
          <label className="written-checkbox-field">
            <input
              type="checkbox"
              checked={collabCard.draft.patrolEnabled}
              onChange={(e) => {
                clearCardNotice("collab");
                collabCard.patchDraft({ patrolEnabled: e.target.checked });
              }}
            />
            <span>
              {t(
                "written.groups.field.patrolToggle",
                "开启持续巡检（有新消息/成员状态变化时防抖通知，无消息按间隔静默巡检）",
              )}
            </span>
          </label>

          {collabCard.draft.patrolEnabled && (
            <>
              <div className="sp-form-row written-patrol-row">
                <Field
                  label={t("written.groups.field.patrolInterval", "巡检间隔（分钟）")}
                  htmlFor="grp-patrol-min"
                  reserveMessageSlot
                  error={collabFieldErrors.patrolIntervalError}
                >
                  <input
                    id="grp-patrol-min"
                    type="number"
                    min={1}
                    max={60}
                    aria-invalid={collabFieldErrors.patrolIntervalError ? "true" : undefined}
                    className="sp-input"
                    value={collabCard.draft.patrolInterval}
                    onChange={(e) => {
                      clearCardNotice("collab");
                      collabCard.patchDraft({ patrolInterval: e.target.value });
                    }}
                  />
                </Field>
                <Field
                  label={t("written.groups.field.patrolTarget", "巡检目标席位")}
                  htmlFor="grp-patrol-target"
                  reserveMessageSlot
                >
                  <Select
                    id="grp-patrol-target"
                    options={patrolTargetOptions}
                    value={patrolTargetOptions.some((o) => o.value === collabCard.draft.patrolMemberId) ? collabCard.draft.patrolMemberId : ""}
                    onChange={(patrolMemberId) => {
                      clearCardNotice("collab");
                      collabCard.patchDraft({ patrolMemberId });
                    }}
                  />
                </Field>
              </div>
              {patrolTargetNotice && <Notice tone="warn" text={patrolTargetNotice} />}
            </>
          )}
        </>
      )}

      <Field
        label={t("written.groups.field.sessionRotateMb", "单次会话记录上限（MB）")}
        htmlFor="grp-session-rotate-mb"
        reserveMessageSlot
        error={collabFieldErrors.sessionRotateMbError}
        hint={t(
          "written.groups.field.sessionRotateMbHint",
          "对话文件超过该大小时自动开启新会话并延续近期上下文；默认 20 MB，填 0 关闭（1～1024）。",
        )}
      >
        <input
          id="grp-session-rotate-mb"
          type="number"
          min={0}
          max={1024}
          aria-invalid={collabFieldErrors.sessionRotateMbError ? "true" : undefined}
          className="sp-input iw-num-input"
          placeholder="20"
          value={collabCard.draft.sessionRotationMb}
          onChange={(e) => {
            clearCardNotice("collab");
            collabCard.patchDraft({ sessionRotationMb: e.target.value });
          }}
        />
      </Field>

      <GroupFallbackPolicySection
        idPrefix="grp"
        maxWaitHours={collabCard.draft.fallbackMaxWaitHours}
        mode={collabCard.draft.fallbackMode}
        maxWaitError={
          !parseGroupFallbackInput(collabCard.draft.fallbackMaxWaitHours, collabCard.draft.fallbackMode).ok
            ? t(
                "written.fallback.err.maxWaitHours",
                "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
              )
            : undefined
        }
        onMaxWaitHoursChange={(fallbackMaxWaitHours) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ fallbackMaxWaitHours });
        }}
        onModeChange={(fallbackMode) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ fallbackMode });
        }}
      />

      <div className="written-rules-field">
        <div className="written-rules-head">
          <label className="sp-label" htmlFor="grp-rules">
            {t("written.groups.field.rules", "本组规矩（原样注入成员系统提示词末尾）")}
            <AiContextIndicator tooltip={t("written.aiTip.groupRules", "本组规矩会原样注入每位成员的系统提示词末尾")} />
          </label>
          <div className="written-rules-actions">
            {defaultRules && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  clearCardNotice("collab");
                  collabCard.patchDraft({ rules: defaultRules });
                }}
              >
                {t("written.action.resetDefault", "恢复默认")}
              </Button>
            )}
            {collabCard.draft.rules && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  clearCardNotice("collab");
                  collabCard.patchDraft({ rules: "" });
                }}
              >
                {t("written.action.clear", "清空")}
              </Button>
            )}
          </div>
        </div>
        <textarea
          id="grp-rules"
          className="sp-textarea"
          rows={5}
          value={collabCard.draft.rules}
          placeholder={t("written.groups.field.rulesPh", "填写协作流程、仓库边界、交付与验收约定…")}
          onChange={(e) => {
            clearCardNotice("collab");
            collabCard.patchDraft({ rules: e.target.value });
          }}
        />
      </div>
    </ConfigSectionCard>
  );

  // Create mode: single contiguous form without sub-tabs
  if (isCreate) {
    return (
      <form
        className="sp-form written-editor-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleCreateSubmit();
        }}
      >
        {prefillBanner && <Notice tone="info" text={prefillBanner} />}
        {initialSeed ? (
          <Notice
            tone="info"
            title={
              initialSeedLabel
                ? t("written.groups.templateNoticeTitleNamed", "按模板「{name}」实例化新建项目组", {
                    name: initialSeedLabel,
                  })
                : t("written.groups.templateNoticeTitle", "按模板实例化新建项目组")
            }
            text={t(
              "written.groups.templateNoticeText",
              "按模板建组是一次性实例化：创建后新项目组与原模板双向独立演进、互不影响。",
            )}
          />
        ) : (
          <GroupSourceBar
            open={active}
            groups={groups}
            onResetBlank={resetBlankCreate}
            onApplySeed={applySeed}
            onStatus={onStatus}
          />
        )}

        {basicSection}
        {membersSection}
        <AdvancedConfigDisclosure
          open={advancedOpen}
          onToggle={setAdvancedOpen}
          summary={
            initialSeed
              ? t("written.form.groupTemplateSummary", "已沿用模板协作与规矩配置，展开可微调")
              : t("written.form.groupDefaultSummary", "项目状态、负责秘书、共享工具、巡检与本组规矩")
          }
        >
          <ConfigSectionCard
            title={t("written.form.groupAdvCardTitle", "状态、负责秘书与负责人权限")}
            subtitle={t("written.form.groupAdvCardSub", "按需指定项目状态、归口主/副秘书与负责人管理边界。")}
          >
            {basicAdvancedFields}
          </ConfigSectionCard>
          {collabSection}
        </AdvancedConfigDisclosure>

        <div className="sp-form-actions written-sticky-actions">
          <CardSaveBar
            mode="create"
            dirty
            saving={savingCard === "create"}
            canSave={!avatarBusy}
            saveLabel={t("written.groups.createSubmit", "创建项目组")}
            cancelLabel={t("written.action.cancel", "取消")}
            onSave={handleCreateSubmit}
            onCancel={onCancel}
          />
        </div>
      </form>
    );
  }

  // Edit mode: 4 ConfigSubTabs with keepMounted panels & per-card independent save
  const effectiveSubTab: GroupSubTab = subTab === "org" && !orgChartSlot ? "basic" : subTab;
  const subTabItems: ConfigSubTabItem<GroupSubTab>[] = [
    { id: "basic", label: t("written.groups.tab.basic", "基础与归属"), dirty: basicCard.dirty },
    { id: "members", label: t("written.groups.tab.members", "成员配置"), dirty: membersCard.dirty },
    { id: "collab", label: t("written.groups.tab.collab", "工具与规矩"), dirty: collabCard.dirty },
    {
      id: "org",
      label: t("written.groups.tab.org", "组织架构图"),
      dirty: orgChartDirty,
      hidden: !orgChartSlot,
    },
  ];

  const panels = (
    <div className="sp-form written-editor-form">
      {headerNotice}
      <ConfigSubTabPanel id="basic" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        {basicSection}
      </ConfigSubTabPanel>
      <ConfigSubTabPanel id="members" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        {membersSection}
      </ConfigSubTabPanel>
      <ConfigSubTabPanel id="collab" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        {collabSection}
      </ConfigSubTabPanel>
      {orgChartSlot && (
        <ConfigSubTabPanel id="org" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
          {orgChartSlot}
        </ConfigSubTabPanel>
      )}
    </div>
  );

  return (
    <>
      <ConfigSubTabs
        items={subTabItems}
        value={effectiveSubTab}
        onChange={setSubTab}
        idPrefix="grp"
        ariaLabel={t("written.groups.tab.aria", "项目组配置分区")}
        dirtyLabel={t("written.pill.unsavedChanges", "有未保存改动")}
      />
      {framedScroll ? (
        <div className={`paper-scroll-body written-config-scroll${justCreated ? " spc-unlock-enter" : ""}`}>
          {panels}
        </div>
      ) : (
        panels
      )}
    </>
  );
}
