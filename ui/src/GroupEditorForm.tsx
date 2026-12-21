import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import {
  AiContextIndicator,
  Button,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  deepEqualSlice,
  Field,
  focusFormField,
  Notice,
  PageSaveBar,
  Select,
  usePageDraftState,
  usePaperToast,
  usePersistedSubView,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
  type ConfigSubTabItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  toWorkspaceSelectOption,
  useWrittenIdentityContext,
  WorkspaceSelect,
  type WorkspaceOption,
  type WorkspaceQuickCreateInput,
  type WorkspaceSelectHandle,
} from "./v21-widgets.js";
import { AdvancedConfigDisclosure } from "./AdvancedConfigDisclosure.js";
import { AvatarPickerField, getAvatarUriValidationError } from "./AvatarPickerField.js";
import { t } from "./i18n.js";
function normalizePathForMatch(raw: string): string {
  const trimmed = raw.trim();
  if (/^[/\\]+$/.test(trimmed) || /^[A-Za-z]:[/\\]+$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[/\\]+$/g, "");
}
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import {
  isOrgChartConflictError,
  OrgChartEditorSection,
  useOrgChartDraft,
  type GroupOrgChartUpdateInput,
} from "./OrgChartEditorSection.js";
import type { OrgChartGetResult } from "./org-chart-types.js";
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
import { hasAuthQuotaError } from "./identity-options.js";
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
  clearStaleSubViewHash,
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
const EMPTY_STATUS_MAP: ReadonlyMap<string, MemberStatusItem> = new Map();

export interface GroupUpdateResult {
  orgChart?: OrgChartGetResult;
}

function pickDefaultAvailableWorkspace(list: readonly WorkspaceItem[]): string {
  const active = list.filter((w) => !w.archived);
  const recent = readRecentWorkspaceIds();
  for (const id of recent) {
    if (active.some((w) => w.id === id)) return id;
  }
  return active[0]?.id ?? "";
}

type GroupSubTab = "basic" | "members" | "collab" | "org";
const GROUP_SUB_TABS: readonly GroupSubTab[] = ["basic", "members", "collab", "org"];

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

interface GroupPageDraft {
  basic: GroupBasicSlice;
  members: MemberDraft[];
  collab: GroupCollabSlice;
}

function equalCollabSlice(a: GroupCollabSlice, b: GroupCollabSlice): boolean {
  const { idleLanes: lanesA, ...restA } = a;
  const { idleLanes: lanesB, ...restB } = b;
  return deepEqualSlice(restA, restB) && deepEqualSlice(stripLaneKeys(lanesA), stripLaneKeys(lanesB));
}

function equalGroupDraft(a: GroupPageDraft, b: GroupPageDraft): boolean {
  return (
    deepEqualSlice(a.basic, b.basic) &&
    equalMemberDrafts(a.members, b.members) &&
    equalCollabSlice(a.collab, b.collab)
  );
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
  /** When true in edit mode, mounts the Org Chart sub-tab unified with the bottom PageSaveBar. */
  enableOrgChart?: boolean;
  memberAvatars?: ReadonlyMap<string, string>;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  groups: GroupSummary[];
  workspaces: WorkspaceItem[];
  identities: IdentityOption[];
  toolsCatalog?: ToolCatalog;
  /** True while the catalog snapshot (tools, workspaces, secretaries) is still on its first load. */
  catalogLoading?: boolean;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  secretaries?: SecretarySummary[];
  /** Imperative save hook for parent dirty-navigation dialogs (returns true when saved cleanly). */
  saveRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewChange?: (preview: GroupDraftPreview) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onRefreshCatalog?: () => Promise<void> | void;
  onSubmitCreate: (payload: Record<string, unknown>) => Promise<string>;
  onSubmitUpdate: (
    workspaceId: string,
    group: Group,
    orgChart?: GroupOrgChartUpdateInput,
  ) => Promise<GroupUpdateResult | void>;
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
  enableOrgChart = false,
  memberAvatars,
  statuses,
  groups,
  workspaces,
  identities,
  toolsCatalog,
  catalogLoading = false,
  adapterCapabilities,
  defaultRules = "",
  secretaries = [],
  saveRef,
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
  const [initialTaskTitle, setInitialTaskTitle] = useState("");
  const [initialTaskNote, setInitialTaskNote] = useState("");
  const [createStartMode, setCreateStartMode] = useState<"none" | "lead" | "all">("none");
  const [createStartModeTouched, setCreateStartModeTouched] = useState(false);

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

  const { quotaMap, quotaAccounts } = useWrittenIdentityContext();
  const defaultIdentityRef = useMemo(() => {
    const found =
      identities.find((i) => i.issues.length === 0 && !hasAuthQuotaError(i, quotaMap, quotaAccounts)) ??
      identities.find((i) => i.issues.length === 0) ??
      identities[0];
    return found ? encodeIdentityRef(found.ref) : "";
  }, [identities, quotaMap, quotaAccounts]);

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

  const serverDraft = useMemo<GroupPageDraft>(
    () => ({
      basic: serverBasic,
      members: serverMembers,
      collab: serverCollab,
    }),
    [serverBasic, serverMembers, serverCollab],
  );

  const pageDraft = usePageDraftState<GroupPageDraft>(serverDraft, {
    entityKey,
    isEqual: equalGroupDraft,
  });

  // Create-mode workspace selection state
  const initWsChoice = initialSeed ? "" : pickDefaultAvailableWorkspace(availableWorkspaces);
  const [workspaceChoice, setWorkspaceChoice] = useState(initWsChoice);
  const workspaceSelectRef = useRef<WorkspaceSelectHandle | null>(null);
  const createWsBaselineRef = useRef<{ workspaceChoice: string }>({ workspaceChoice: initWsChoice });
  const consumedPrefillSeqRef = useRef(0);

  const [subTab, setSubTab] = usePersistedSubView<GroupSubTab>(
    "hikoo.subview.written-groups.tab",
    GROUP_SUB_TABS,
    "basic",
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [saving, setSavingState] = useState(false);
  const savingRef = useRef(false);
  const setSaving = (next: boolean) => {
    savingRef.current = next;
    setSavingState(next);
  };
  const [saveError, setSaveError] = useState("");
  const toast = usePaperToast();
  const [basicSubmitAttempted, setBasicSubmitAttempted] = useState(false);
  const [collabSubmitAttempted, setCollabSubmitAttempted] = useState(false);
  const memberOpenSeqRef = useRef(0);
  const [memberModalRequest, setMemberModalRequest] = useState<{
    target: string;
    seq: number;
    focusId?: string;
  } | null>(null);

  const clearSaveError = useCallback(() => setSaveError(""), []);
  const patchBasic = useCallback(
    (patch: Partial<GroupBasicSlice>) => {
      setSaveError("");
      pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, ...patch } }));
    },
    [pageDraft],
  );
  const setBasicDraft = useCallback(
    (updater: GroupBasicSlice | ((prev: GroupBasicSlice) => GroupBasicSlice)) => {
      setSaveError("");
      pageDraft.setDraft((prev) => ({
        ...prev,
        basic: typeof updater === "function" ? updater(prev.basic) : updater,
      }));
    },
    [pageDraft],
  );
  const setMembersDraft = useCallback(
    (updater: MemberDraft[] | ((prev: MemberDraft[]) => MemberDraft[])) => {
      setSaveError("");
      pageDraft.setDraft((prev) => ({
        ...prev,
        members: typeof updater === "function" ? updater(prev.members) : updater,
      }));
    },
    [pageDraft],
  );
  const patchCollab = useCallback(
    (patch: Partial<GroupCollabSlice>) => {
      setSaveError("");
      pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, ...patch } }));
    },
    [pageDraft],
  );
  const setCollabDraft = useCallback(
    (updater: GroupCollabSlice | ((prev: GroupCollabSlice) => GroupCollabSlice)) => {
      setSaveError("");
      pageDraft.setDraft((prev) => ({
        ...prev,
        collab: typeof updater === "function" ? updater(prev.collab) : updater,
      }));
    },
    [pageDraft],
  );

  const reportSaveError = useCallback(
    (text: string, opts?: { fieldId?: string; tab?: GroupSubTab }) => {
      if (!text) return;
      setSaveError(text);
      const fieldId = opts?.fieldId;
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
      if (!isCreate && opts?.tab) setSubTab(opts.tab);
      if (fieldId) {
        if (needsAdvanced || !focusFormField(fieldId)) {
          window.setTimeout(() => focusFormField(fieldId), 0);
        }
      }
    },
    [isCreate],
  );
  const genRef = useRef(0);

  useEffect(() => {
    genRef.current += 1;
    setAdvancedOpen(false);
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
      if (!pageDraft.draft.basic.groupName.trim()) {
        patchBasic({ groupName: matchedWs.name });
      }
      return;
    }
    const seg = norm.split(/[/\\]/).filter(Boolean).pop() ?? "";
    setWorkspaceChoice("");
    setPrefillCreateRoot(rawRoot);
    setOpenCreateSeq((prev) => prev + 1);
    if (seg && !pageDraft.draft.basic.groupName.trim()) {
      patchBasic({ groupName: seg });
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
    setSaveError("");
    pageDraft.setDraft({
      basic: groupToBasicSlice(null),
      members: makeBlankLeadMembers(),
      collab: groupToCollabSlice(null, defaultRules),
    });
    setBasicSubmitAttempted(false);
    setCollabSubmitAttempted(false);
  }, [availableWorkspaces, defaultRules, makeBlankLeadMembers, pageDraft]);

  const applySeed = useCallback(
    (seed: PortableGroupSeed) => {
      setWorkspaceChoice("");
      setPrefillCreateRoot("");
      setSaveError("");
      const seedFb = resolveFallbackDraftValues(seed.fallback);
      pageDraft.setDraft({
        basic: {
          groupName: seed.name,
          avatar: seed.avatar ?? "",
          leadMemberId: seed.leadMemberId,
          lifecycle: "active",
          secretaryId: "",
          coSecretaryIds: [],
          leadFullControl: true,
          leadDispatchOnly: seed.leadDispatchOnly === true,
          allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(seed),
        },
        members:
          seed.members.length > 0
            ? seed.members.map((m) => makeMemberDraft(m, "", identities))
            : makeBlankLeadMembers(),
        collab: {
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
        },
      });
      setBasicSubmitAttempted(false);
      setCollabSubmitAttempted(false);
    },
    [identities, makeBlankLeadMembers, pageDraft],
  );

  // Live preview group for OrgChartEditorSection so adding/disabling members in Tab 2
  // immediately propagates to Tab 4 before the single unified groups.update save.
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
  }, [isCreate, editingGroup, pageDraft.draft.members, pageDraft.draft.basic.groupName, pageDraft.draft.basic.leadMemberId, identityByValue]);

  const showOrgChartTab = Boolean(!isCreate && enableOrgChart && editing && liveGroupForOrgChart);
  const orgChartCtrl = useOrgChartDraft({
    enabled: showOrgChartTab,
    workspaceId: editing?.workspaceId ?? "",
    group: liveGroupForOrgChart,
    onStatus,
  });

  const basicDirty = useMemo(
    () => !deepEqualSlice(pageDraft.draft.basic, pageDraft.baseline.basic),
    [pageDraft.draft.basic, pageDraft.baseline.basic],
  );
  const membersDirty = useMemo(
    () => !equalMemberDrafts(pageDraft.draft.members, pageDraft.baseline.members),
    [pageDraft.draft.members, pageDraft.baseline.members],
  );
  const collabDirty = useMemo(
    () => !equalCollabSlice(pageDraft.draft.collab, pageDraft.baseline.collab),
    [pageDraft.draft.collab, pageDraft.baseline.collab],
  );
  const wsDirty = isCreate && workspaceChoice !== createWsBaselineRef.current.workspaceChoice;
  const anyDirty = Boolean(active && entityKey && (wsDirty || pageDraft.dirty || orgChartCtrl.isDirty));

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (!active || !isCreate || !onPreviewChange) return;
    onPreviewChange({
      name: pageDraft.draft.basic.groupName.trim() || "新建项目组",
      avatar: pageDraft.draft.basic.avatar.trim() || undefined,
      memberCount: pageDraft.draft.members.length,
    });
  }, [active, isCreate, pageDraft.draft.basic.groupName, pageDraft.draft.basic.avatar, pageDraft.draft.members.length, onPreviewChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const referenceMembers = pageDraft.draft.members;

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
      if (!pageDraft.draft.basic.groupName.trim()) {
        patchBasic({ groupName: created.name });
      }
      void Promise.resolve(onRefreshCatalog?.()).catch(() => undefined);
      return toWorkspaceSelectOption(created);
    },
    [bridge, onRefreshCatalog, pageDraft.draft.basic.groupName, patchBasic],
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
    const curSec = pageDraft.draft.basic.secretaryId;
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
  }, [secretaries, pageDraft.draft.basic.secretaryId, identityByValue]);

  const enabledMemberOptions = useMemo(
    () =>
      referenceMembers
        .filter((m) => m.id.trim() && !m.disabled)
        .map((m) => ({
          value: m.id.trim(),
          label: memberDraftDisplayName(m, identityByValue, m.id.trim()),
        })),
    [referenceMembers, identityByValue],
  );
  const isSingleEnabled = enabledMemberOptions.length === 1;
  const effectiveLeadId = isSingleEnabled
    ? enabledMemberOptions[0].value
    : enabledMemberOptions.some((o) => o.value === pageDraft.draft.basic.leadMemberId)
      ? pageDraft.draft.basic.leadMemberId
      : (enabledMemberOptions[0]?.value ?? "");

  const handleLeadChange = (nextLeadId: string) => {
    const prevLeadId = effectiveLeadId;
    patchBasic({ leadMemberId: nextLeadId });
    if (!isCreate || initialSeed || !nextLeadId || nextLeadId === prevLeadId) return;
    setMembersDraft((prev) => {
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
    const pmId = pageDraft.draft.collab.patrolMemberId;
    const assigned = pmId && referenceMembers.find((m) => m.disabled && m.id.trim() === pmId);
    if (assigned) {
      const assignedLabel = memberDraftDisplayName(assigned, identityByValue, pmId);
      options.push({
        value: pmId,
        label: `${assignedLabel} (${pmId})（已停用 · 当前由负责人代班）`,
      });
    }
    return options;
  }, [enabledMemberOptions, referenceMembers, pageDraft.draft.collab.patrolMemberId, identityByValue]);

  const patrolTargetNotice = useMemo(() => {
    if (isCreate || !pageDraft.draft.collab.patrolEnabled || enabledMemberOptions.length <= 1 || !statuses) return null;
    const pmId = pageDraft.draft.collab.patrolMemberId;
    const targetId = pmId && enabledMemberOptions.some((o) => o.value === pmId) ? pmId : effectiveLeadId;
    const state = statuses.get(targetId)?.status.state;
    if (state === "stopped") return "持续巡检已开启 · 目标待命中（不会自动冷启动，请先启动该成员会话）";
    if (state === "error" || state === "exited" || state === "unknown") {
      return "持续巡检已开启 · 目标异常（请检查或重启该成员会话）";
    }
    return null;
  }, [isCreate, pageDraft.draft.collab.patrolEnabled, pageDraft.draft.collab.patrolMemberId, enabledMemberOptions, statuses, effectiveLeadId]);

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
            isLead: memberId === effectiveLeadId,
          };
        }),
    [referenceMembers, identityByValue, effectiveLeadId],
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

  const skillGuard = useMemo(
    () => computeUnsupportedSkillGuard(pageDraft.draft.members, pageDraft.draft.collab.sharedTools),
    [computeUnsupportedSkillGuard, pageDraft.draft.members, pageDraft.draft.collab.sharedTools],
  );

  useEffect(() => {
    if (isCreate && skillGuard?.hasRemovableShared) {
      setAdvancedOpen(true);
    }
  }, [isCreate, skillGuard]);

  const handleQuickRemoveMemberSkills = () => {
    if (!skillGuard || saving || savingRef.current) return;
    if (skillGuard.removableKeys.size > 0) {
      setMembersDraft((prev) =>
        prev.map((m) =>
          skillGuard.removableKeys.has(m.key)
            ? { ...m, tools: m.tools.filter((sel) => sel.kind !== "skill") }
            : m,
        ),
      );
    }
    if (skillGuard.hasRemovableShared) {
      setCollabDraft((prev) => ({
        ...prev,
        sharedTools: prev.sharedTools.filter((sel) => sel.kind !== "skill"),
      }));
    }
  };

  const handleQuickRemoveSharedSkills = () => {
    if (!skillGuard?.hasRemovableShared) return;
    setCollabDraft((prev) => ({
      ...prev,
      sharedTools: prev.sharedTools.filter((sel) => sel.kind !== "skill"),
    }));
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
  };

  // Unified single-submit handler (edit mode: Basic + Members + Collab + OrgChart in one groups.update)
  const handleSaveEdit = async (opts?: { forceOrgOverwrite?: boolean }): Promise<boolean> => {
    if (!editing || !latestServerGroupRef.current || saving || savingRef.current || avatarBusy) return false;
    setBasicSubmitAttempted(true);
    setCollabSubmitAttempted(true);
    const latest = latestServerGroupRef.current;
    const submitted = pageDraft.draft;
    const trimmedName = submitted.basic.groupName.trim();
    if (!trimmedName) {
      reportSaveError(t("written.groups.err.nameRequired", "请填写项目组名称。"), {
        fieldId: "grp-name",
        tab: "basic",
      });
      return false;
    }
    const avatarErr = getAvatarUriValidationError(submitted.basic.avatar);
    if (avatarErr) {
      reportSaveError(avatarErr, { fieldId: "grp-avatar", tab: "basic" });
      return false;
    }
    const parsedMembers = parseMembersSlice(submitted.members);
    if (!Array.isArray(parsedMembers)) {
      reportSaveError(parsedMembers.error, { tab: "members" });
      if (parsedMembers.memberKey) {
        setMemberModalRequest({
          target: parsedMembers.memberKey,
          seq: ++memberOpenSeqRef.current,
          focusId: parsedMembers.focusId,
        });
      }
      return false;
    }
    const enabledList = parsedMembers.filter((m) => !m.disabled);
    const resolvedLead =
      enabledList.length === 1
        ? enabledList[0].id
        : enabledList.some((m) => m.id === submitted.basic.leadMemberId.trim())
          ? submitted.basic.leadMemberId.trim()
          : enabledList[0].id;
    const validIds = new Set(parsedMembers.map((m) => m.id));
    const parsedCollab = parseCollabSlice(submitted.collab, validIds);
    if ("error" in parsedCollab) {
      reportSaveError(parsedCollab.error, { fieldId: parsedCollab.fieldId, tab: "collab" });
      return false;
    }

    const resolvedAvatar = submitted.basic.avatar.trim() || undefined;
    const resolvedSecretaryId = submitted.basic.secretaryId.trim() || undefined;
    const resolvedCoSecretaryIds = normalizeCoSecretaries(
      submitted.basic.coSecretaryIds,
      resolvedSecretaryId ?? "",
    );

    const nextGroup = applyAllowNonLeadSecretaryContact(
      {
        ...latest,
        specVersion: "1" as const,
        name: trimmedName,
        avatar: resolvedAvatar,
        leadMemberId: resolvedLead,
        lifecycle: submitted.basic.lifecycle,
        secretaryId: resolvedSecretaryId,
        coSecretaryIds: resolvedCoSecretaryIds,
        leadFullControl: submitted.basic.leadFullControl,
        leadDispatchOnly: submitted.basic.leadDispatchOnly ? true : undefined,
        rules: parsedCollab.rules,
        sharedTools: parsedCollab.sharedTools,
        idleWatch: parsedCollab.idleWatch,
        patrol: parsedCollab.patrol,
        sessionRotation: parsedCollab.sessionRotation,
        fallback: parsedCollab.fallback,
        members: parsedMembers,
      } as Group,
      submitted.basic.allowNonLeadSecretaryContact,
    );
    if (!resolvedAvatar) delete nextGroup.avatar;
    if (!resolvedSecretaryId) delete nextGroup.secretaryId;
    if (!submitted.basic.leadDispatchOnly) delete nextGroup.leadDispatchOnly;
    if (!parsedCollab.sharedTools?.length) delete nextGroup.sharedTools;
    if (!parsedCollab.patrol) delete nextGroup.patrol;
    if (!parsedCollab.sessionRotation) delete nextGroup.sessionRotation;

    const orgChartPayload = orgChartCtrl.buildUpdatePayload({
      forceOverwrite: opts?.forceOrgOverwrite,
      candidateGroup: nextGroup,
    });

    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const savedMembers = parsedMembers.map((m) =>
      makeMemberDraft(m, defaultIdentityRef, identities, { persistedId: m.id }),
    );
    const savedDraft: GroupPageDraft = {
      basic: {
        groupName: trimmedName,
        avatar: resolvedAvatar ?? "",
        leadMemberId: resolvedLead,
        lifecycle: submitted.basic.lifecycle,
        secretaryId: resolvedSecretaryId ?? "",
        coSecretaryIds: resolvedCoSecretaryIds,
        leadFullControl: submitted.basic.leadFullControl,
        leadDispatchOnly: submitted.basic.leadDispatchOnly,
        allowNonLeadSecretaryContact: submitted.basic.allowNonLeadSecretaryContact,
      },
      members: savedMembers,
      collab: groupToCollabSlice(nextGroup, defaultRules),
    };

    setSaving(true);
    setSaveError("");
    try {
      const res = await onSubmitUpdate(editing.workspaceId, nextGroup, orgChartPayload);
      if (reqId !== genRef.current) return false;
      latestServerGroupRef.current = nextGroup;
      const keyedMembers = savedMembers.map((item, idx) => ({
        ...item,
        key: submitted.members[idx]?.key ?? item.key,
      }));
      const keyedDraft: GroupPageDraft = {
        ...savedDraft,
        members: keyedMembers,
        collab: {
          ...savedDraft.collab,
          idleLanes: savedDraft.collab.idleLanes.map((lane, idx) => ({
            ...lane,
            key: submitted.collab.idleLanes[idx]?.key ?? lane.key,
          })),
        },
      };
      pageDraft.setDraft((cur) => (equalGroupDraft(cur, submitted) ? keyedDraft : cur));
      pageDraft.commit(keyedDraft, submittedKey);
      if (res && res.orgChart) {
        orgChartCtrl.applyServer(res.orgChart);
      } else if (orgChartPayload) {
        void orgChartCtrl.fetchChart({ force: true });
      }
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
  if (saveRef) {
    saveRef.current = mode === "edit" ? () => handleSaveEdit() : null;
  }

  const handleResetEdit = () => {
    setSaveError("");
    setBasicSubmitAttempted(false);
    setCollabSubmitAttempted(false);
    pageDraft.reset();
    orgChartCtrl.resetDraft();
  };

  // Single-submit handler (create mode)
  const handleCreateSubmit = async () => {
    if (saving || savingRef.current || avatarBusy) return;
    setBasicSubmitAttempted(true);
    setCollabSubmitAttempted(true);
    const pendingInlineCreate = Boolean(workspaceSelectRef.current?.isCreateOpen());
    if (!workspaceChoice && !pendingInlineCreate) {
      reportSaveError(
        t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"),
        { fieldId: "grp-ws-select" },
      );
      return;
    }
    if (pendingInlineCreate) {
      const wsErr = workspaceSelectRef.current?.validatePendingCreate();
      if (wsErr) {
        return;
      }
    }
    const trimmedName = pageDraft.draft.basic.groupName.trim();
    if (!trimmedName) {
      reportSaveError(t("written.groups.err.nameRequired", "请填写项目组名称。"), { fieldId: "grp-name" });
      return;
    }
    const avatarErr = getAvatarUriValidationError(pageDraft.draft.basic.avatar);
    if (avatarErr) {
      reportSaveError(avatarErr, { fieldId: "grp-avatar" });
      return;
    }
    const parsedMembers = parseMembersSlice(pageDraft.draft.members);
    if (!Array.isArray(parsedMembers)) {
      reportSaveError(parsedMembers.error);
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
        : enabledList.some((m) => m.id === pageDraft.draft.basic.leadMemberId.trim())
          ? pageDraft.draft.basic.leadMemberId.trim()
          : enabledList[0].id;
    const validIds = new Set(parsedMembers.map((m) => m.id));
    const parsedCollab = parseCollabSlice(pageDraft.draft.collab, validIds);
    if ("error" in parsedCollab) {
      setAdvancedOpen(true);
      reportSaveError(parsedCollab.error, { fieldId: parsedCollab.fieldId });
      return;
    }
    const resolvedAvatar = pageDraft.draft.basic.avatar.trim() || undefined;
    const resolvedSecretaryId = pageDraft.draft.basic.secretaryId.trim() || undefined;
    const resolvedCoSecretaryIds = normalizeCoSecretaries(
      pageDraft.draft.basic.coSecretaryIds,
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
        lifecycle: pageDraft.draft.basic.lifecycle,
        ...(resolvedSecretaryId ? { secretaryId: resolvedSecretaryId } : {}),
        ...(resolvedCoSecretaryIds.length ? { coSecretaryIds: resolvedCoSecretaryIds } : {}),
        leadFullControl: pageDraft.draft.basic.leadFullControl,
        ...(pageDraft.draft.basic.leadDispatchOnly ? { leadDispatchOnly: true } : {}),
        idleWatch: parsedCollab.idleWatch,
        ...(parsedCollab.patrol ? { patrol: parsedCollab.patrol } : {}),
        ...(parsedCollab.sessionRotation ? { sessionRotation: parsedCollab.sessionRotation } : {}),
        ...(parsedCollab.fallback ? { fallback: parsedCollab.fallback } : {}),
        members: parsedMembers,
      } as Group,
      pageDraft.draft.basic.allowNonLeadSecretaryContact,
    );

    const reqId = ++genRef.current;
    setSaving(true);
    setSaveError("");
    try {
      let resolvedWorkspaceId = workspaceChoice;
      if (workspaceSelectRef.current?.isCreateOpen()) {
        const createdId = await workspaceSelectRef.current.commitPendingCreate();
        if (reqId !== genRef.current) return;
        if (!createdId) return;
        resolvedWorkspaceId = createdId;
      }
      if (!resolvedWorkspaceId) {
        reportSaveError(
          t("written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"),
          { fieldId: "grp-ws-select" },
        );
        return;
      }
      const trimmedInitialTaskTitle = initialTaskTitle.trim();
      const trimmedInitialTaskNote = initialTaskNote.trim();
      const isCreateActive = pageDraft.draft.basic.lifecycle === "active";
      const effectiveStartMode = !isCreateActive
        ? "none"
        : trimmedInitialTaskTitle && !createStartModeTouched
          ? "lead"
          : createStartMode;
      const params: Record<string, unknown> = {
        workspaceId: resolvedWorkspaceId,
        group: built,
        ...(trimmedInitialTaskTitle
          ? {
              initialTask: {
                title: trimmedInitialTaskTitle,
                owner: resolvedLead,
                ...(trimmedInitialTaskNote ? { note: trimmedInitialTaskNote } : {}),
              },
            }
          : {}),
        startMode: effectiveStartMode,
      };
      await onSubmitCreate(params);
      recordRecentWorkspace(resolvedWorkspaceId);
      if (reqId !== genRef.current) return;
      setInitialTaskTitle("");
      setInitialTaskNote("");
      setCreateStartMode("none");
      setCreateStartModeTouched(false);
      onDirtyChange?.(false);
      if (closeOnCreate) onCancel?.();
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportSaveError(formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSaving(false);
    }
  };

  const renderSkillGuardBanner = (
    guard: NonNullable<typeof skillGuard> | null,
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
          value={pageDraft.draft.basic.lifecycle}
          onChange={(val) => patchBasic({ lifecycle: val as "active" | "paused" | "completed" })}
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
          value={pageDraft.draft.basic.secretaryId}
          onChange={(val) =>
            setBasicDraft((prev) => ({
              ...prev,
              secretaryId: val,
              coSecretaryIds: val.trim() ? normalizeCoSecretaries(prev.coSecretaryIds, val) : [],
            }))
          }
        />
      </Field>

      {(() => {
        const primaryId = pageDraft.draft.basic.secretaryId.trim();
        const availableCo = secretaries.filter((s) => s.id !== primaryId);
        const knownIds = new Set(secretaries.map((s) => s.id));
        const missingCo = pageDraft.draft.basic.coSecretaryIds.filter((id) => id !== primaryId && !knownIds.has(id));
        const selectedSet = new Set(pageDraft.draft.basic.coSecretaryIds);
        const toggleCoSecretary = (secId: string) => {
          setBasicDraft((prev) => {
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
              {!primaryId && missingCo.length === 0 && pageDraft.draft.basic.coSecretaryIds.length === 0 ? (
                <p className="written-co-sec-empty">
                  {t(
                    "written.groups.coSec.requirePrimaryFirst",
                    "请先在上方指定主秘书，再按需增配协管副秘书。",
                  )}
                </p>
              ) : availableCo.length === 0 && missingCo.length === 0 ? (
                <p
                  className="written-co-sec-empty"
                  role={catalogLoading ? "status" : undefined}
                  aria-busy={catalogLoading || undefined}
                >
                  {catalogLoading
                    ? t("written.groups.coSec.loading", "正在读取秘书列表…")
                    : secretaries.length <= 1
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
                        <span className="written-co-sec-name">{t("written.groups.coSec.missingName", "已移除秘书")}</span>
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
          className={`written-lead-control-tile${pageDraft.draft.basic.leadFullControl ? " is-on" : ""}`}
          data-lead-full-control={pageDraft.draft.basic.leadFullControl ? "true" : "false"}
        >
          <span className="wsc-perm-switch">
            <input
              id="grp-lead-full-control"
              type="checkbox"
              role="switch"
              className="wsc-perm-switch-input"
              checked={pageDraft.draft.basic.leadFullControl}
              onChange={(e) => patchBasic({ leadFullControl: e.target.checked })}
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
            checked={pageDraft.draft.basic.leadDispatchOnly}
            onChange={(leadDispatchOnly) => patchBasic({ leadDispatchOnly })}
          />
        )}
        <label
          className={`written-lead-control-tile${pageDraft.draft.basic.allowNonLeadSecretaryContact ? " is-on" : ""}`}
          data-allow-non-lead-secretary-contact={pageDraft.draft.basic.allowNonLeadSecretaryContact ? "true" : "false"}
        >
          <span className="wsc-perm-switch">
            <input
              id="grp-allow-non-lead-secretary-contact"
              type="checkbox"
              role="switch"
              className="wsc-perm-switch-input"
              checked={pageDraft.draft.basic.allowNonLeadSecretaryContact}
              onChange={(e) => patchBasic({ allowNonLeadSecretaryContact: e.target.checked })}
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
      dirty={!isCreate && basicDirty}
      tone={isCreate ? "highlight" : "default"}
      subtitle={
        isCreate
          ? t("written.groups.secBasic.subCreate", "先选定工作区并填写组名，再配置成员席位即可创建。")
          : t("written.groups.secBasic.subEdit", "调整名称、负责人、项目状态、负责秘书与负责人整组权限；所有页签改动随页面底部「保存」统一生效。")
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
            loading={catalogLoading && availableWorkspaceOptions.length === 0}
            loadingText={t("written.groups.wsLoading", "正在读取工作区…")}
            options={availableWorkspaceOptions}
            allWorkspaces={allWorkspaceOptions}
            value={workspaceChoice}
            placeholder={
              catalogLoading && availableWorkspaceOptions.length === 0
                ? t("written.groups.wsPlaceholderLoading", "正在读取工作区…")
                : availableWorkspaceOptions.length === 0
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
              clearSaveError();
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
              <span
                className="written-workspace-jump-id sp-selectable"
                title={editing.workspaceId}
              >
                {workspaces.find((w) => w.id === editing.workspaceId)?.name || editing.name}
              </span>
              <span className="written-workspace-jump-path sp-selectable" title={editing.rootPath}>
                {editing.rootPath}
              </span>
            </div>
            {onOpenWorkspace && (
              <Button size="small" variant="quiet" onClick={() => onOpenWorkspace(editing.workspaceId)}>
                <Icon name="folder" />
                <span>{t("written.groups.field.openLibrary", "进入工作区管理仓库与分支 ↗")}</span>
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
          basicSubmitAttempted && !pageDraft.draft.basic.groupName.trim()
            ? t("written.groups.err.nameRequired", "请填写项目组名称。")
            : undefined
        }
      >
        <input
          id="grp-name"
          data-drawer-autofocus=""
          className="sp-input"
          aria-invalid={basicSubmitAttempted && !pageDraft.draft.basic.groupName.trim() ? "true" : undefined}
          value={pageDraft.draft.basic.groupName}
          placeholder={t("written.groups.field.namePh", "例如：核心研发组")}
          onChange={(e) => patchBasic({ groupName: e.target.value })}
        />
      </Field>

      <AvatarPickerField
        key={entityKey ?? "create"}
        inputId="grp-avatar"
        label={t("written.groups.field.avatar", "项目组头像（选填）")}
        value={pageDraft.draft.basic.avatar}
        fallbackName={pageDraft.draft.basic.groupName.trim() || t("written.groups.new", "新建项目组")}
        tone="seal"
        onChange={(nextAvatar) => patchBasic({ avatar: nextAvatar })}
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
            "当前为单人项目组，已自动将唯一成员「{label}」设为负责人。",
            { label: enabledMemberOptions[0]?.label ?? "" },
          )}
        </p>
      )}
      {!isCreate && basicAdvancedFields}
    </ConfigSectionCard>
  );

  const membersSection = (
    <GroupMemberFields
      returnPageId="written-groups"
      members={pageDraft.draft.members}
      leadMemberId={effectiveLeadId}
      leadDispatchOnly={pageDraft.draft.basic.leadDispatchOnly}
      showLeadDispatchOnly={!isSingleEnabled}
      onLeadDispatchOnlyChange={(leadDispatchOnly) => patchBasic({ leadDispatchOnly })}
      openMemberId={memberModalRequest?.target}
      openMemberSeq={memberModalRequest?.seq ?? 0}
      openMemberFocusId={memberModalRequest?.focusId}
      saveBusy={saving}
      patrolMemberId={pageDraft.draft.collab.patrolEnabled ? pageDraft.draft.collab.patrolMemberId : undefined}
      workspaceRoot={
        !isCreate
          ? editing?.rootPath
          : effectiveWorkspaces.find((w) => w.id === workspaceChoice)?.rootPath
      }
      identities={identities}
      sharedTools={pageDraft.draft.collab.sharedTools}
      toolsCatalog={toolsCatalog}
      toolsLoading={catalogLoading}
      adapterCapabilities={adapterCapabilities}
      dirty={!isCreate && membersDirty}
      footerNotice={
        <>
          {renderSkillGuardBanner(skillGuard, handleQuickRemoveMemberSkills)}
        </>
      }
      createDraft={() =>
        makeMemberDraft({ id: "", name: "", role: "" }, defaultIdentityRef, identities)
      }
      onCommitAdd={(draft) => setMembersDraft((prev) => [...prev, draft])}
      onUpdate={(key, patch) =>
        setMembersDraft((prev) =>
          prev.map((m) => {
            if (m.key !== key) return m;
            const merged = { ...m, ...patch };
            if (merged.memoryMode !== "stateless") delete merged.memoryMode;
            return merged;
          }),
        )
      }
      onRemove={(key) => setMembersDraft((prev) => (prev.length <= 1 ? prev : prev.filter((m) => m.key !== key)))}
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
    const slice = pageDraft.draft.collab;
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
  }, [collabSubmitAttempted, pageDraft.draft.collab, locale]);

  const collabSection = (
    <ConfigSectionCard
      title={t("written.groups.secCollab.title", "共享工具、协作与规矩")}
      dirty={!isCreate && collabDirty}
      subtitle={t("written.groups.secCollab.sub", "配置全组共享工具、超时空闲监控、持续巡检与组规矩；所有改动随页面底部「保存」统一生效。")}
    >
      <ToolSelectionField
        label={t("written.groups.field.sharedTools", "全组共享工具（选填）")}
        hint={t(
          "written.groups.field.sharedToolsHint",
          "注入本组所有成员会话；若组内混用不支持普通 MCP/Skill 的引擎，可改配到支持该能力的成员岗位层。",
        )}
        toolsCatalog={toolsCatalog}
        loading={catalogLoading}
        value={pageDraft.draft.collab.sharedTools}
        onChange={(sharedTools) => patchCollab({ sharedTools })}
      />

      <BuiltinMcpCard scope="member" />

      {!isCreate && renderSkillGuardBanner(skillGuard, handleQuickRemoveSharedSkills)}

      <IdleWatchSection
        enabled={pageDraft.draft.collab.idleEnabled}
        mode={pageDraft.draft.collab.idleMode}
        leadMinutes={pageDraft.draft.collab.idleMinutes}
        escalateMinutes={pageDraft.draft.collab.escalateMinutes}
        laneRepeatMinutes={pageDraft.draft.collab.laneRepeatMinutes}
        lanes={pageDraft.draft.collab.idleLanes}
        members={idleWatchMembers}
        leadMinutesError={collabFieldErrors.idleLeadError}
        escalateMinutesError={collabFieldErrors.idleEscalateError}
        laneRepeatError={collabFieldErrors.laneRepeatError}
        laneNameErrors={collabFieldErrors.laneNameErrors}
        onEnabledChange={(idleEnabled) => patchCollab({ idleEnabled })}
        onModeChange={(idleMode) => patchCollab({ idleMode })}
        onLeadMinutesChange={(idleMinutes) => patchCollab({ idleMinutes })}
        onEscalateMinutesChange={(escalateMinutes) => patchCollab({ escalateMinutes })}
        onLaneRepeatMinutesChange={(laneRepeatMinutes) => patchCollab({ laneRepeatMinutes })}
        onLanesChange={(idleLanes) => patchCollab({ idleLanes })}
      />

      {!isSingleEnabled && (
        <>
          <label className="written-checkbox-field">
            <input
              type="checkbox"
              checked={pageDraft.draft.collab.patrolEnabled}
              onChange={(e) => patchCollab({ patrolEnabled: e.target.checked })}
            />
            <span>
              {t(
                "written.groups.field.patrolToggle",
                "开启持续巡检（有新消息/成员状态变化时防抖通知，无消息按间隔静默巡检）",
              )}
            </span>
          </label>

          {pageDraft.draft.collab.patrolEnabled && (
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
                    value={pageDraft.draft.collab.patrolInterval}
                    onChange={(e) => patchCollab({ patrolInterval: e.target.value })}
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
                    value={patrolTargetOptions.some((o) => o.value === pageDraft.draft.collab.patrolMemberId) ? pageDraft.draft.collab.patrolMemberId : ""}
                    onChange={(patrolMemberId) => patchCollab({ patrolMemberId })}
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
          value={pageDraft.draft.collab.sessionRotationMb}
          onChange={(e) => patchCollab({ sessionRotationMb: e.target.value })}
        />
      </Field>

      <GroupFallbackPolicySection
        idPrefix="grp"
        maxWaitHours={pageDraft.draft.collab.fallbackMaxWaitHours}
        mode={pageDraft.draft.collab.fallbackMode}
        maxWaitError={
          !parseGroupFallbackInput(pageDraft.draft.collab.fallbackMaxWaitHours, pageDraft.draft.collab.fallbackMode).ok
            ? t(
                "written.fallback.err.maxWaitHours",
                "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
              )
            : undefined
        }
        onMaxWaitHoursChange={(fallbackMaxWaitHours) => patchCollab({ fallbackMaxWaitHours })}
        onModeChange={(fallbackMode) => patchCollab({ fallbackMode })}
      />

      <div className="written-rules-field">
        <div className="written-rules-head">
          <label className="sp-label" htmlFor="grp-rules">
            {t("written.groups.field.rules", "本组规矩（原样注入成员系统提示词末尾）")}
            <AiContextIndicator tooltip={t("written.aiTip.groupRules", "本组规矩会原样注入每位成员的系统提示词末尾")} />
          </label>
          <div className="written-rules-actions">
            {defaultRules && (
              <Button size="small" variant="quiet" onClick={() => patchCollab({ rules: defaultRules })}>
                {t("written.action.resetDefault", "恢复默认")}
              </Button>
            )}
            {pageDraft.draft.collab.rules && (
              <Button size="small" variant="quiet" onClick={() => patchCollab({ rules: "" })}>
                {t("written.action.clear", "清空")}
              </Button>
            )}
          </div>
        </div>
        <textarea
          id="grp-rules"
          className="sp-textarea"
          rows={5}
          value={pageDraft.draft.collab.rules}
          placeholder={t("written.groups.field.rulesPh", "填写协作流程、仓库边界、交付与验收约定…")}
          onChange={(e) => patchCollab({ rules: e.target.value })}
        />
      </div>
    </ConfigSectionCard>
  );

  // Create mode: single contiguous form with unified bottom PageSaveBar
  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    const issues: PageSaveValidationIssue[] = [];
    if (!pageDraft.draft.basic.groupName.trim()) {
      issues.push({
        fieldId: "grp-name",
        label: t("written.groups.field.name", "项目组名称"),
        message: t("written.groups.err.nameRequired", "请填写项目组名称。"),
        tabId: isCreate ? undefined : "basic",
      });
    }
    const parsedMembers = parseMembersSlice(pageDraft.draft.members);
    if (!Array.isArray(parsedMembers)) {
      issues.push({
        fieldId: parsedMembers.focusId ?? "grp-members-card",
        label: t("written.groups.tab.members", "成员配置"),
        message: parsedMembers.error,
        tabId: isCreate ? undefined : "members",
      });
    }
    const validIds = new Set(
      Array.isArray(parsedMembers)
        ? parsedMembers.map((m) => m.id)
        : pageDraft.draft.members.map((m) => m.id.trim()).filter(Boolean),
    );
    const parsedCollab = parseCollabSlice(pageDraft.draft.collab, validIds);
    if ("error" in parsedCollab) {
      issues.push({
        fieldId: parsedCollab.fieldId ?? "grp-collab-card",
        label: t("written.groups.tab.collab", "工具与规矩"),
        message: parsedCollab.error,
        tabId: isCreate ? "advanced" : "collab",
      });
    }
    return issues;
  }, [pageDraft.draft.basic.groupName, pageDraft.draft.members, pageDraft.draft.collab, isCreate, parseMembersSlice, parseCollabSlice, locale]);

  if (isCreate) {
    const createBody = (
      <div className="sp-form written-editor-form">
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
        <div data-field-id="grp-members-card">{membersSection}</div>
        <ConfigSectionCard
          title={t("written.groups.initialTask.cardTitle", "首个任务与自动启动（选填）")}
          subtitle={t(
            "written.groups.initialTask.cardSub",
            "填写首个交办任务后，建组即自动入队并默认唤醒负责人接单开工。",
          )}
        >
          <div className="sp-form-row">
            <Field
              label={t("written.groups.initialTask.titleLabel", "首个任务标题")}
              htmlFor="grp-create-initial-task"
            >
              <input
                id="grp-create-initial-task"
                className="sp-input"
                maxLength={160}
                value={initialTaskTitle}
                placeholder={t("written.groups.initialTask.titlePh", "留空则建组后手动发消息开工")}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setInitialTaskTitle(nextVal);
                  if (!createStartModeTouched && pageDraft.draft.basic.lifecycle === "active") {
                    setCreateStartMode(nextVal.trim() ? "lead" : "none");
                  }
                }}
              />
            </Field>
            <Field
              label={t("written.groups.initialTask.startModeLabel", "建组后启动")}
              htmlFor="grp-create-start-mode"
              hint={
                pageDraft.draft.basic.lifecycle !== "active"
                  ? t(
                      "written.groups.startMode.inactiveHint",
                      "当前项目状态为暂停或已完成，建组后将暂不自动启动成员，恢复为进行中后再启动。",
                    )
                  : undefined
              }
            >
              <Select
                id="grp-create-start-mode"
                disabled={pageDraft.draft.basic.lifecycle !== "active"}
                value={pageDraft.draft.basic.lifecycle === "active" ? createStartMode : "none"}
                options={[
                  { value: "none", label: t("written.groups.startMode.none", "暂不自动启动成员") },
                  { value: "lead", label: t("written.groups.startMode.lead", "仅自动启动负责人") },
                  { value: "all", label: t("written.groups.startMode.all", "自动启动全部已启用成员") },
                ]}
                onChange={(val) => {
                  if (val === "none" || val === "lead" || val === "all") {
                    setCreateStartModeTouched(true);
                    setCreateStartMode(val);
                  }
                }}
              />
            </Field>
          </div>
          {initialTaskTitle.trim() && (
            <Field
              label={t("written.groups.initialTask.noteLabel", "任务补充说明（选填）")}
              htmlFor="grp-create-initial-task-note"
            >
              <input
                id="grp-create-initial-task-note"
                className="sp-input"
                maxLength={240}
                value={initialTaskNote}
                placeholder={t("written.groups.initialTask.notePh", "可补充目标分支、验收标准或参考路径…")}
                onChange={(e) => setInitialTaskNote(e.target.value)}
              />
            </Field>
          )}
        </ConfigSectionCard>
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
          <div data-field-id="grp-collab-card">{collabSection}</div>
        </AdvancedConfigDisclosure>
      </div>
    );

    const createBar = (
      <PageSaveBar
        mode="create"
        dirty={anyDirty}
        saving={saving}
        canSave={!avatarBusy}
        validationIssues={validationIssues}
        onSwitchTab={(tabId) => {
          if (tabId === "advanced") setAdvancedOpen(true);
        }}
        statusText={t("written.groups.footCreate", "创建后立即落盘 .hikoo/group.json 并解锁右侧组织架构图配置。")}
        errorText={saveError || undefined}
        saveLabel={t("written.groups.createSubmit", "创建项目组")}
        cancelLabel={t("written.action.cancel", "取消")}
        changeToken={pageDraft.changeToken}
        onSave={handleCreateSubmit}
        onCancel={onCancel}
      />
    );

    if (framedScroll) {
      return (
        <>
          <div className="paper-scroll-body written-config-scroll">{createBody}</div>
          {createBar}
        </>
      );
    }

    return (
      <>
        {createBody}
        {createBar}
      </>
    );
  }

  // Edit mode: 4 ConfigSubTabs with keepMounted panels & unified bottom PageSaveBar
  const effectiveSubTab: GroupSubTab = subTab === "org" && !showOrgChartTab ? "basic" : subTab;
  const activeEditIssues = anyDirty ? validationIssues : [];
  const countTabIssues = (tab: GroupSubTab) => activeEditIssues.filter((issue) => issue.tabId === tab).length;
  const subTabItems: ConfigSubTabItem<GroupSubTab>[] = [
    {
      id: "basic",
      label: t("written.groups.tab.basic", "基础与归属"),
      dirty: basicDirty,
      ...(countTabIssues("basic") > 0 ? { badge: countTabIssues("basic"), badgeTone: "error" as const } : {}),
    },
    {
      id: "members",
      label: t("written.groups.tab.members", "成员配置"),
      dirty: membersDirty,
      ...(countTabIssues("members") > 0 ? { badge: countTabIssues("members"), badgeTone: "error" as const } : {}),
    },
    {
      id: "collab",
      label: t("written.groups.tab.collab", "工具与规矩"),
      dirty: collabDirty,
      ...(countTabIssues("collab") > 0 ? { badge: countTabIssues("collab"), badgeTone: "error" as const } : {}),
    },
    {
      id: "org",
      label: t("written.groups.tab.org", "组织架构图"),
      dirty: orgChartCtrl.isDirty,
      hidden: !showOrgChartTab,
    },
  ];

  const dirtySections: PageSaveBarDirtySection[] = [];
  if (basicDirty) {
    dirtySections.push({
      id: "basic",
      label: t("written.groups.tab.basic", "基础与归属"),
      onJump: () => setSubTab("basic"),
    });
  }
  if (membersDirty) {
    dirtySections.push({
      id: "members",
      label: t("written.groups.tab.members", "成员配置"),
      onJump: () => setSubTab("members"),
    });
  }
  if (collabDirty) {
    dirtySections.push({
      id: "collab",
      label: t("written.groups.tab.collab", "工具与规矩"),
      onJump: () => setSubTab("collab"),
    });
  }
  if (showOrgChartTab && orgChartCtrl.isDirty) {
    dirtySections.push({
      id: "org",
      label: t("written.groups.tab.org", "组织架构图"),
      onJump: () => setSubTab("org"),
    });
  }

  const panels = (
    <div className="sp-form written-editor-form">
      {headerNotice}
      <ConfigSubTabPanel id="basic" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        {basicSection}
      </ConfigSubTabPanel>
      <ConfigSubTabPanel id="members" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        <div data-field-id="grp-members-card">{membersSection}</div>
      </ConfigSubTabPanel>
      <ConfigSubTabPanel id="collab" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
        <div data-field-id="grp-collab-card">{collabSection}</div>
      </ConfigSubTabPanel>
      {showOrgChartTab && editing && liveGroupForOrgChart && (
        <ConfigSubTabPanel id="org" activeValue={effectiveSubTab} idPrefix="grp" keepMounted>
          <OrgChartEditorSection
            workspaceId={editing.workspaceId}
            group={liveGroupForOrgChart}
            controller={orgChartCtrl}
            statuses={statuses ?? EMPTY_STATUS_MAP}
            memberAvatars={memberAvatars}
            saving={saving}
            onForceOverwriteSave={async () => {
              await handleSaveEdit({ forceOrgOverwrite: true });
            }}
          />
        </ConfigSubTabPanel>
      )}
    </div>
  );

  const editSaveBar = (
    <PageSaveBar
      dirty={anyDirty}
      saving={saving}
      canSave={!avatarBusy && !orgChartCtrl.generating}
      dirtySections={dirtySections}
      validationIssues={activeEditIssues}
      onSwitchTab={(tabId) => setSubTab(tabId as GroupSubTab)}
      errorText={saveError || undefined}
      changeToken={`${pageDraft.changeToken}:${orgChartCtrl.changeToken}`}
      onSave={async () => {
        await handleSaveEdit();
      }}
      onReset={handleResetEdit}
    />
  );

  return (
    <>
      <ConfigSubTabs
        items={subTabItems}
        value={effectiveSubTab}
        onChange={(next) => {
          setSubTab(next);
          clearStaleSubViewHash("groups");
        }}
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
      {editSaveBar}
    </>
  );
}
