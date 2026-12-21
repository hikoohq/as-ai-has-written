import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AiContextIndicator,
  Button,
  ConfirmDialog,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  deepEqualSlice,
  DetailBar,
  EmptyState,
  Field,
  MarketCategoryList,
  PageSaveBar,
  PermissionModeField,
  StatusBadge,
  targetLabel,
  UserTagEditor,
  focusFormField,
  formatVortexError,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  type ActionMenuItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  formatIdentityDisplayName,
  navigateToLocalIdentity,
  resolveLocalIdentityTarget,
} from "./identity-jump.js";
import {
  formatMarketIdentityHintSummary,
  formatRecommendedGovernanceSummary,
  inspectSecretarySetup,
  isSecretaryIdentityReady,
} from "./pending-setup.js";
import { AvatarPickerField, getAvatarUriValidationError } from "./AvatarPickerField.js";
import { DirtyNavigationDialog } from "./DirtyNavigationDialog.js";
import { BuiltinMcpCard } from "./BuiltinMcpCard.js";
import { SecretaryFallbackBanner } from "./GroupFallbackBanner.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import { IdentityEffectiveSummary } from "./IdentityEffectiveSummary.js";
import {
  fallbackOriginDisplayLabel,
  normalizeFallbackIdentities,
  parseGroupFallbackInput,
  resolveFallbackDraftValues,
  resolvePrimaryIdentityId,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import { MemberFallbackChainField } from "./MemberFallbackChainField.js";
import { SeatQuickReplaceDialog } from "./MarketIdentityReplacePanel.js";
import {
  isWideningApprovalMode,
  resolveSecretaryApprovalMode,
  resolveSecretaryDispatchOnly,
  SecretaryApprovalModeField,
  SecretaryDispatchOnlyField,
  SecretaryPatrolIntervalField,
} from "./SecretaryApprovalModeField.js";
import {
  SecretaryBindingsSections,
  type SecretaryGroupRoleValue,
} from "./SecretaryBindingsSections.js";
import { SecretaryPermissionsField, secretaryPermissionsEqual } from "./SecretaryPermissionsField.js";
import { isSecretaryNotFoundError } from "./written-errors.js";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import {
  EmptyEngineScanBar,
  IdentitySelect,
  isDispatchOnlyIdentity,
  makeEmptyScanAction,
  makeInteractiveScanHandler,
  resolveQuickDeriveInteractiveKey,
  toInteractiveIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";
import {
  DEFAULT_SECRETARY_PERMISSIONS,
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  groupCoSecretaryIds,
  Icon,
  isErrorSessionState,
  labelForSecretaryState,
  resolveEffectivePermissionMode,
  resolveSecretaryAvatar,
  resolveSecretaryPermissions,
  secretaryDisplayName as formatSecretaryDisplayName,
  toneForSecretaryState,
  type ChannelPluginGroup,
  type ExecutionPermissionMode,
  type GroupFallbackMode,
  type GroupSummary,
  type ListPrefs,
  type MainSectionNavPayload,
  type SecretaryApprovalMode,
  type SecretaryPermissions,
  type SecretaryStateResponse,
  type SecretarySummary,
  type StandardIdentityItem,
} from "./types.js";

type DetailSubTab = "basic" | "persona" | "bindings";

const DEFAULT_SECRETARY_ROTATION_MB = 20;

export interface SecretaryPageDraft {
  name: string;
  avatar: string;
  bio: string;
  identity: string;
  enabled: boolean;
  dispatchOnly: boolean;
  autoEscalateIdle: boolean;
  autoStart: boolean;
  patrolIntervalMinutes: number;
  rotationEnabled: boolean;
  rotationMbInput: string;
  fallbackIdentities: string[];
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
  permissions: SecretaryPermissions;
  approvalMode: SecretaryApprovalMode;
  permissionMode?: ExecutionPermissionMode;
  userTags: string[];
  soul: string;
  memory: string;
  primaryGroupIds: string[];
  coGroupIds: string[];
}

function fallbackChainKey(ids?: readonly string[]): string {
  return Array.isArray(ids) && ids.length > 0 ? ids.join("\0") : "";
}

function fallbackPolicyKey(maxWaitHours: string, mode: GroupFallbackMode): string {
  return `${mode}:${maxWaitHours.trim()}`;
}

function resolveServerRotationMb(cfg: SecretaryStateResponse["config"]): number {
  const raw = cfg.sessionRotation?.maxFileSizeMb;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : DEFAULT_SECRETARY_ROTATION_MB;
}

function rotationKey(enabled: boolean, mbInput: string): string {
  return enabled ? `on:${mbInput.trim()}` : "off";
}

function groupSetKey(ids: readonly string[]): string {
  return [...new Set(ids)].sort().join("\0");
}

function groupBindingsKey(primaryIds: readonly string[], coIds: readonly string[]): string {
  return `${groupSetKey(primaryIds)}\u0001${groupSetKey(coIds)}`;
}

function emptySecretaryDraft(): SecretaryPageDraft {
  return {
    name: "",
    avatar: "",
    bio: "",
    identity: "",
    enabled: false,
    dispatchOnly: true,
    autoEscalateIdle: true,
    autoStart: false,
    patrolIntervalMinutes: 0,
    rotationEnabled: true,
    rotationMbInput: String(DEFAULT_SECRETARY_ROTATION_MB),
    fallbackIdentities: [],
    fallbackMaxWaitHours: "10",
    fallbackMode: "prompt",
    permissions: { ...DEFAULT_SECRETARY_PERMISSIONS },
    approvalMode: "manual",
    permissionMode: undefined,
    userTags: [],
    soul: "",
    memory: "",
    primaryGroupIds: [],
    coGroupIds: [],
  };
}

function buildServerSecretaryDraft(
  state: SecretaryStateResponse | null,
  groups: readonly GroupSummary[],
): SecretaryPageDraft {
  if (!state) return emptySecretaryDraft();
  const cfg = state.config;
  const mb = resolveServerRotationMb(cfg);
  const fb = resolveFallbackDraftValues(cfg.fallback);
  const primaryGroupIds = [...new Set(state.managedGroupIds ?? [])];
  const primarySet = new Set(primaryGroupIds);
  const coSource =
    state.coManagedGroupIds ??
    groups.filter((g) => groupCoSecretaryIds(g).includes(cfg.id)).map((g) => g.workspaceId);
  const coGroupIds = [...new Set(coSource)].filter((id) => !primarySet.has(id));
  return {
    name: cfg.name ?? "秘书",
    avatar: cfg.avatar ?? "",
    bio: cfg.bio ?? "",
    identity: encodeSecretaryIdentityKey(cfg),
    enabled: Boolean(cfg.enabled),
    dispatchOnly: resolveSecretaryDispatchOnly(cfg),
    autoEscalateIdle: cfg.autoEscalateIdle !== false,
    autoStart: Boolean(cfg.autoStart),
    patrolIntervalMinutes: cfg.patrolIntervalMinutes ?? 0,
    rotationEnabled: mb > 0,
    rotationMbInput: String(mb > 0 ? mb : DEFAULT_SECRETARY_ROTATION_MB),
    fallbackIdentities: Array.isArray(cfg.fallbackIdentities) ? [...cfg.fallbackIdentities] : [],
    fallbackMaxWaitHours: fb.maxWaitHours,
    fallbackMode: fb.mode,
    permissions: resolveSecretaryPermissions(cfg),
    approvalMode: resolveSecretaryApprovalMode(cfg),
    permissionMode: cfg.permissionMode,
    userTags: state.userTags ? [...state.userTags] : [],
    soul: state.soul ?? "",
    memory: state.memory ?? "",
    primaryGroupIds,
    coGroupIds,
  };
}

function isBasicDraftDirty(draft: SecretaryPageDraft, baseline: SecretaryPageDraft): boolean {
  return (
    draft.name !== baseline.name ||
    draft.avatar !== baseline.avatar ||
    draft.bio !== baseline.bio ||
    draft.identity !== baseline.identity ||
    draft.enabled !== baseline.enabled ||
    draft.dispatchOnly !== baseline.dispatchOnly ||
    draft.autoEscalateIdle !== baseline.autoEscalateIdle ||
    draft.autoStart !== baseline.autoStart ||
    draft.patrolIntervalMinutes !== baseline.patrolIntervalMinutes ||
    rotationKey(draft.rotationEnabled, draft.rotationMbInput) !==
      rotationKey(baseline.rotationEnabled, baseline.rotationMbInput) ||
    fallbackChainKey(draft.fallbackIdentities) !== fallbackChainKey(baseline.fallbackIdentities) ||
    fallbackPolicyKey(draft.fallbackMaxWaitHours, draft.fallbackMode) !==
      fallbackPolicyKey(baseline.fallbackMaxWaitHours, baseline.fallbackMode)
  );
}

function equalSecretaryDraft(a: SecretaryPageDraft, b: SecretaryPageDraft): boolean {
  return (
    !isBasicDraftDirty(a, b) &&
    a.approvalMode === b.approvalMode &&
    a.permissionMode === b.permissionMode &&
    secretaryPermissionsEqual(a.permissions, b.permissions) &&
    deepEqualSlice(a.userTags, b.userTags) &&
    a.soul === b.soul &&
    a.memory === b.memory &&
    groupBindingsKey(a.primaryGroupIds, a.coGroupIds) === groupBindingsKey(b.primaryGroupIds, b.coGroupIds)
  );
}

/**
 * 3-way server refresh merge: fields/slices untouched by the user (draft === prevBaseline)
 * absorb fresh server values so partial edits never clobber concurrent memory/binding updates.
 */
export function mergeSecretaryServerRefresh(
  draft: SecretaryPageDraft,
  prevBaseline: SecretaryPageDraft,
  nextBaseline: SecretaryPageDraft,
): SecretaryPageDraft {
  const rotationUnchanged =
    rotationKey(draft.rotationEnabled, draft.rotationMbInput) ===
    rotationKey(prevBaseline.rotationEnabled, prevBaseline.rotationMbInput);
  const fallbackPolicyUnchanged =
    fallbackPolicyKey(draft.fallbackMaxWaitHours, draft.fallbackMode) ===
    fallbackPolicyKey(prevBaseline.fallbackMaxWaitHours, prevBaseline.fallbackMode);
  const groupsUnchanged =
    groupBindingsKey(draft.primaryGroupIds, draft.coGroupIds) ===
    groupBindingsKey(prevBaseline.primaryGroupIds, prevBaseline.coGroupIds);
  return {
    name: draft.name === prevBaseline.name ? nextBaseline.name : draft.name,
    avatar: draft.avatar === prevBaseline.avatar ? nextBaseline.avatar : draft.avatar,
    bio: draft.bio === prevBaseline.bio ? nextBaseline.bio : draft.bio,
    identity: draft.identity === prevBaseline.identity ? nextBaseline.identity : draft.identity,
    enabled: draft.enabled === prevBaseline.enabled ? nextBaseline.enabled : draft.enabled,
    dispatchOnly: draft.dispatchOnly === prevBaseline.dispatchOnly ? nextBaseline.dispatchOnly : draft.dispatchOnly,
    autoEscalateIdle:
      draft.autoEscalateIdle === prevBaseline.autoEscalateIdle
        ? nextBaseline.autoEscalateIdle
        : draft.autoEscalateIdle,
    autoStart: draft.autoStart === prevBaseline.autoStart ? nextBaseline.autoStart : draft.autoStart,
    patrolIntervalMinutes:
      draft.patrolIntervalMinutes === prevBaseline.patrolIntervalMinutes
        ? nextBaseline.patrolIntervalMinutes
        : draft.patrolIntervalMinutes,
    rotationEnabled: rotationUnchanged ? nextBaseline.rotationEnabled : draft.rotationEnabled,
    rotationMbInput: rotationUnchanged ? nextBaseline.rotationMbInput : draft.rotationMbInput,
    fallbackIdentities:
      fallbackChainKey(draft.fallbackIdentities) === fallbackChainKey(prevBaseline.fallbackIdentities)
        ? nextBaseline.fallbackIdentities
        : draft.fallbackIdentities,
    fallbackMaxWaitHours: fallbackPolicyUnchanged ? nextBaseline.fallbackMaxWaitHours : draft.fallbackMaxWaitHours,
    fallbackMode: fallbackPolicyUnchanged ? nextBaseline.fallbackMode : draft.fallbackMode,
    permissions: secretaryPermissionsEqual(draft.permissions, prevBaseline.permissions)
      ? nextBaseline.permissions
      : draft.permissions,
    approvalMode: draft.approvalMode === prevBaseline.approvalMode ? nextBaseline.approvalMode : draft.approvalMode,
    permissionMode:
      draft.permissionMode === prevBaseline.permissionMode ? nextBaseline.permissionMode : draft.permissionMode,
    userTags: deepEqualSlice(draft.userTags, prevBaseline.userTags) ? nextBaseline.userTags : draft.userTags,
    soul: draft.soul === prevBaseline.soul ? nextBaseline.soul : draft.soul,
    memory: draft.memory === prevBaseline.memory ? nextBaseline.memory : draft.memory,
    primaryGroupIds: groupsUnchanged ? nextBaseline.primaryGroupIds : draft.primaryGroupIds,
    coGroupIds: groupsUnchanged ? nextBaseline.coGroupIds : draft.coGroupIds,
  };
}

export interface SecretaryDetailEditorProps {
  secretaryId: string;
  groups: GroupSummary[];
  /** Sidebar list prefs (pinned / archived) used by the global `isGroupArchived` check. */
  listPrefs?: Pick<ListPrefs, "pinned" | "archived"> | null;
  /** False while the group catalog is still loading its first snapshot. */
  catalogLoaded?: boolean;
  secretaries: SecretarySummary[];
  identities: StandardIdentityItem[];
  channelGroups: ChannelPluginGroup[];
  refreshSignal: number;
  justCreated?: boolean;
  initialSubTab?: "basic" | "bindings" | null;
  focusTarget?: "identity" | null;
  focusTargetSeq?: number;
  userTagSuggestions?: readonly string[];
  onBack?: () => void;
  onRefreshAll: () => Promise<void>;
  onOpenChannelTab: (focusKey?: string) => void;
  onOpenEvaluate?: (secretaryId: string) => void;
  onOpenPublish?: (state: SecretaryStateResponse) => void;
  onDirtyChange?: (dirty: boolean, dirtyLabels: string[]) => void;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onDeleted: (secretaryId: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function useSecretaryDetailLoader(params: {
  bridge: { invoke: <T = unknown>(method: string, args?: Record<string, unknown>) => Promise<T> } | null;
  secretaryId: string;
  refreshSignal: number;
  onHydrateReset: () => void;
  onLoaded: (next: SecretaryStateResponse, opts: { hydrate?: boolean }) => void;
  onDeleted: (secretaryId: string) => void;
}) {
  const { bridge, secretaryId, refreshSignal, onHydrateReset, onLoaded, onDeleted } = params;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const loadSeqRef = useRef(0);
  const inFlightRef = useRef<{ seq: number; promise: Promise<void> } | null>(null);
  const pendingTrailingRef = useRef(false);
  const deletedReportedRef = useRef<string | null>(null);
  const onHydrateResetRef = useRef(onHydrateReset);
  onHydrateResetRef.current = onHydrateReset;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;

  const loadDetail = useCallback(
    (opts: { hydrate?: boolean } = {}): Promise<void> => {
      if (!bridge) return Promise.resolve();
      if (!opts.hydrate && inFlightRef.current) {
        pendingTrailingRef.current = true;
        return inFlightRef.current.promise;
      }
      const seq = ++loadSeqRef.current;
      pendingTrailingRef.current = false;
      if (opts.hydrate) setLoading(true);
      const promise = (async () => {
        try {
          const next = await bridge.invoke<SecretaryStateResponse>("secretary.get", { secretaryId, limit: 1 });
          if (seq !== loadSeqRef.current) return;
          setLoadError("");
          onLoadedRef.current(next, opts);
        } catch (err) {
          if (seq !== loadSeqRef.current) return;
          if (isSecretaryNotFoundError(err)) {
            pendingTrailingRef.current = false;
            setLoadError("");
            if (deletedReportedRef.current !== secretaryId) {
              deletedReportedRef.current = secretaryId;
              onDeletedRef.current(secretaryId);
            }
            return;
          }
          setLoadError(formatVortexError(err));
        } finally {
          if (seq === loadSeqRef.current) setLoading(false);
          if (inFlightRef.current?.seq === seq) inFlightRef.current = null;
          if (pendingTrailingRef.current && seq === loadSeqRef.current) {
            pendingTrailingRef.current = false;
            void loadDetailRef.current();
          }
        }
      })();
      inFlightRef.current = { seq, promise };
      return promise;
    },
    [bridge, secretaryId],
  );

  const loadDetailRef = useRef(loadDetail);
  loadDetailRef.current = loadDetail;
  const lastRefreshSignal = useRef(refreshSignal);

  const invalidateReads = useCallback(() => {
    const hadPending = pendingTrailingRef.current;
    loadSeqRef.current += 1;
    inFlightRef.current = null;
    pendingTrailingRef.current = false;
    if (hadPending) void loadDetailRef.current();
  }, []);

  useEffect(() => {
    deletedReportedRef.current = null;
    inFlightRef.current = null;
    pendingTrailingRef.current = false;
    onHydrateResetRef.current();
    void loadDetailRef.current({ hydrate: true });
  }, [secretaryId, bridge]);

  useEffect(() => {
    if (lastRefreshSignal.current === refreshSignal) return;
    lastRefreshSignal.current = refreshSignal;
    void loadDetailRef.current();
  }, [refreshSignal]);

  return { loading, loadError, loadDetail, invalidateReads };
}

export function SecretaryDetailEditor({
  secretaryId,
  groups,
  listPrefs,
  catalogLoaded = true,
  secretaries,
  identities,
  channelGroups,
  refreshSignal,
  justCreated = false,
  initialSubTab = null,
  focusTarget = null,
  focusTargetSeq = 0,
  userTagSuggestions = [],
  onBack,
  onRefreshAll,
  onOpenChannelTab,
  onOpenEvaluate,
  onOpenPublish,
  onDirtyChange,
  onNavigateSection,
  onDeleted,
  onStatus,
}: SecretaryDetailEditorProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const [state, setState] = useState<SecretaryStateResponse | null>(null);
  const [subTab, setSubTab] = useState<DetailSubTab>("basic");
  const pendingIssueFocusRef = useRef<string | null>(null);
  const [issueFocusSeq, setIssueFocusSeq] = useState(0);
  const lastNonZeroRotationMbRef = useRef(DEFAULT_SECRETARY_ROTATION_MB);
  const identityFieldRef = useRef<HTMLDivElement | null>(null);
  const [savingAll, setSavingAll] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [confirmReassignSave, setConfirmReassignSave] = useState(false);
  const toast = usePaperToast();
  const [headerBusy, setHeaderBusy] = useState<string | null>(null);
  const [confirmSetChief, setConfirmSetChief] = useState(false);
  const [chiefBusy, setChiefBusy] = useState(false);
  const [quickReplaceOpen, setQuickReplaceOpen] = useState(false);
  const [dirtyChatOpen, setDirtyChatOpen] = useState(false);
  const [dirtyChatSaving, setDirtyChatSaving] = useState(false);
  const pendingAfterSaveRef = useRef<(() => void) | null>(null);
  const [identityFocusHint, setIdentityFocusHint] = useState(false);
  const handledFocusTargetSeqRef = useRef(0);

  const { loading, loadError, loadDetail, invalidateReads } = useSecretaryDetailLoader({
    bridge,
    secretaryId,
    refreshSignal,
    onHydrateReset: () => {
      setSubTab("basic");
      setSaveError("");
      setSubmitAttempted(false);
      setConfirmReassignSave(false);
      pendingAfterSaveRef.current = null;
      setQuickReplaceOpen(false);
    },
    onLoaded: (next) => {
      const mb = resolveServerRotationMb(next.config);
      if (mb > 0) lastNonZeroRotationMbRef.current = mb;
      setState(next);
    },
    onDeleted,
  });

  useUiEvent("hikoo.as-ai-has-written.quota.changed", () => {
    void loadDetail();
  });

  const hasDetail = Boolean(state);
  useEffect(() => {
    if (loading || !hasDetail) return;
    if (!focusTargetSeq || focusTargetSeq <= handledFocusTargetSeqRef.current) return;
    if (!initialSubTab && !focusTarget) return;
    handledFocusTargetSeqRef.current = focusTargetSeq;
    if (initialSubTab) setSubTab(initialSubTab);
    if (focusTarget === "identity") {
      setSubTab("basic");
      setIdentityFocusHint(true);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (identityFieldRef.current) focusFormField(identityFieldRef.current);
        });
      });
    }
  }, [focusTarget, focusTargetSeq, initialSubTab, loading, hasDetail]);

  useEffect(() => {
    const targetId = pendingIssueFocusRef.current;
    if (!targetId) return;
    pendingIssueFocusRef.current = null;
    let cancelled = false;
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (cancelled) return;
        const el =
          document.getElementById(targetId) ??
          document.querySelector<HTMLElement>(`[data-field-id="${targetId}"]`);
        if (el) {
          const rect = el.getBoundingClientRect();
          const active = document.activeElement;
          const alreadyFocused = Boolean(active && (active === el || el.contains(active)));
          const inView = rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight;
          if (alreadyFocused && inView) return;
        }
        focusFormField(targetId);
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [subTab, issueFocusSeq]);

  const serverDraft = useMemo(() => buildServerSecretaryDraft(state, groups), [state, groups]);
  const draftEntityKey = state ? state.config.id : null;
  const pageDraft = usePageDraftState<SecretaryPageDraft>(serverDraft, {
    entityKey: draftEntityKey,
    isEqual: equalSecretaryDraft,
  });
  const syncedBaselineRef = useRef<{ key: string | null; snapshot: SecretaryPageDraft }>({
    key: draftEntityKey,
    snapshot: serverDraft,
  });
  useLayoutEffect(() => {
    const prev = syncedBaselineRef.current;
    if (prev.key !== draftEntityKey) {
      syncedBaselineRef.current = { key: draftEntityKey, snapshot: serverDraft };
      return;
    }
    if (!equalSecretaryDraft(prev.snapshot, serverDraft)) {
      const prevBase = prev.snapshot;
      syncedBaselineRef.current = { key: draftEntityKey, snapshot: serverDraft };
      pageDraft.setDraft((cur) => {
        const merged = mergeSecretaryServerRefresh(cur, prevBase, serverDraft);
        return equalSecretaryDraft(cur, merged) ? cur : merged;
      });
    }
  }, [draftEntityKey, serverDraft, pageDraft.setDraft]);
  const isHydrated = Boolean(state && state.config.id === secretaryId);
  const d = pageDraft.draft;
  const b = pageDraft.baseline;

  const patchDraft = useCallback(
    (patch: Partial<SecretaryPageDraft>) => {
      setSaveError("");
      pageDraft.patchDraft(patch);
    },
    [pageDraft],
  );

  const basicDirty = useMemo(() => (isHydrated ? isBasicDraftDirty(d, b) : false), [isHydrated, d, b]);
  const permissionsDirty = useMemo(
    () =>
      isHydrated &&
      (d.approvalMode !== b.approvalMode ||
        d.permissionMode !== b.permissionMode ||
        !secretaryPermissionsEqual(d.permissions, b.permissions)),
    [isHydrated, d.approvalMode, b.approvalMode, d.permissionMode, b.permissionMode, d.permissions, b.permissions],
  );
  const tagsDirty = useMemo(
    () => isHydrated && !deepEqualSlice(d.userTags, b.userTags),
    [isHydrated, d.userTags, b.userTags],
  );
  const soulDirty = isHydrated && d.soul !== b.soul;
  const memoryDirty = isHydrated && d.memory !== b.memory;
  const groupsDirty = useMemo(
    () =>
      isHydrated &&
      groupBindingsKey(d.primaryGroupIds, d.coGroupIds) !== groupBindingsKey(b.primaryGroupIds, b.coGroupIds),
    [isHydrated, d.primaryGroupIds, d.coGroupIds, b.primaryGroupIds, b.coGroupIds],
  );
  const anyDirty = isHydrated && pageDraft.dirty;

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    const out: PageSaveBarDirtySection[] = [];
    if (basicDirty) {
      out.push({
        id: "basic",
        label: t("written.sec.cardBasic.title", "基础信息与运行"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (permissionsDirty) {
      out.push({
        id: "permissions",
        label: t("written.sec.cardPerms.title", "授权权限与审批"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (tagsDirty) {
      out.push({
        id: "tags",
        label: t("written.sec.cardTags.title", "我的标签"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (soulDirty) {
      out.push({
        id: "soul",
        label: "SOUL.md",
        onJump: () => setSubTab("persona"),
      });
    }
    if (memoryDirty) {
      out.push({
        id: "memory",
        label: "MEMORY.md",
        onJump: () => setSubTab("persona"),
      });
    }
    if (groupsDirty) {
      out.push({
        id: "groups",
        label: t("written.sec.cardGroups.title", "负责项目组"),
        onJump: () => setSubTab("bindings"),
      });
    }
    return out;
  }, [locale, basicDirty, permissionsDirty, tagsDirty, soulDirty, memoryDirty, groupsDirty]);

  const dirtyLabels = useMemo(() => dirtySections.map((s) => s.label), [dirtySections]);

  useEffect(() => {
    onDirtyChange?.(anyDirty, dirtyLabels);
  }, [anyDirty, dirtyLabels, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false, []), [onDirtyChange]);

  const matchedIdentity = useMemo(
    () => (d.identity ? identities.find((item) => item.id === d.identity) ?? null : null),
    [identities, d.identity],
  );

  const { quotaMap, quotaAccounts, adapterCapabilities, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const persistedIdentityKey = encodeSecretaryIdentityKey(state?.config);
  const { options: richIdentityOptions, incompatibleCurrentKeys } = useMemo(
    () =>
      toInteractiveIdentityOptions(
        identities,
        quotaMap,
        adapterCapabilities,
        persistedIdentityKey,
        undefined,
        quotaAccounts,
      ),
    [identities, quotaMap, quotaAccounts, adapterCapabilities, persistedIdentityKey],
  );
  const isBoundDispatchOnly = Boolean(d.identity && incompatibleCurrentKeys.has(d.identity));
  const { knownNamedIdentityIds, dispatchOnlyNamedIds } = useMemo(() => {
    const known = new Set<string>();
    const dispatchOnly = new Set<string>();
    for (const item of identities) {
      if (item.default) continue;
      const id = item.ref?.identity?.trim();
      if (!id) continue;
      known.add(id);
      if (isDispatchOnlyIdentity(item, adapterCapabilities)) dispatchOnly.add(id);
    }
    return { knownNamedIdentityIds: known, dispatchOnlyNamedIds: dispatchOnly };
  }, [identities, adapterCapabilities]);

  const effectiveFallbackOrigin =
    state?.config && d.identity === persistedIdentityKey ? state.config.fallbackOrigin : undefined;

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (!anyDirty) return [];
    const submitted = pageDraft.draft;
    const base = pageDraft.baseline;
    const issues: PageSaveValidationIssue[] = [];
    const trimmedName = submitted.name.trim() || matchedIdentity?.name.trim() || "";
    if (submitted.name !== base.name && !trimmedName) {
      issues.push({
        fieldId: "sec-edit-name",
        label: t("written.sec.field.name", "秘书名称"),
        message: t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。"),
        tabId: "basic",
      });
    }
    const identityChanged = submitted.identity !== base.identity;
    const enabledChanged = submitted.enabled !== base.enabled;
    const decoded = decodeSecretaryIdentityKey(submitted.identity);
    const saveSetup = inspectSecretarySetup(
      {
        identity: decoded.identity,
        harness: decoded.harness,
        fallbackIdentities: submitted.fallbackIdentities,
        pendingSetup:
          submitted.identity === persistedIdentityKey &&
          fallbackChainKey(submitted.fallbackIdentities) === fallbackChainKey(base.fallbackIdentities)
            ? state?.pendingSetup
            : undefined,
      },
      identities,
      adapterCapabilities,
    );
    if ((enabledChanged || identityChanged) && submitted.enabled && saveSetup.pending && !saveSetup.hasUsableFallback) {
      const msg =
        saveSetup.reason === "unbound"
          ? t("written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。")
          : saveSetup.reason === "missing-harness"
            ? t(
                "written.sec.err.identityHarnessMissing",
                "当前所选身份绑定的 AI 引擎已失效或未登记，请先前往「身份」重新绑定引擎或改选已就绪身份后再启用秘书。",
              )
            : t(
                "written.sec.err.identityPendingSetup",
                "当前所选身份尚未在「身份」配置 AI 引擎（待配置），请先前往「身份」配齐引擎或改选已就绪身份后再启用秘书。",
              );
      issues.push({
        fieldId: `sec-detail-${secretaryId}-identity`,
        label: t("written.sec.field.identityShort", "绑定身份"),
        message: msg,
        tabId: "basic",
      });
    }
    if (
      submitted.rotationEnabled &&
      rotationKey(submitted.rotationEnabled, submitted.rotationMbInput) !==
        rotationKey(base.rotationEnabled, base.rotationMbInput)
    ) {
      const rawMb = submitted.rotationMbInput.trim();
      const parsedMb = Number.parseInt(rawMb, 10);
      if (!/^\d+$/.test(rawMb) || !Number.isSafeInteger(parsedMb) || parsedMb < 1 || parsedMb > 1024) {
        issues.push({
          fieldId: "sec-edit-rotate-mb",
          label: t("written.sec.field.sessionRotate", "单次会话记录上限"),
          message: t("written.sec.err.sessionRotateMb", "单次会话记录上限需为 1～1024 的整数（如需关闭请取消勾选开关）。"),
          tabId: "basic",
        });
      }
    }
    if (
      fallbackPolicyKey(submitted.fallbackMaxWaitHours, submitted.fallbackMode) !==
      fallbackPolicyKey(base.fallbackMaxWaitHours, base.fallbackMode)
    ) {
      const parsedFallback = parseGroupFallbackInput(submitted.fallbackMaxWaitHours, submitted.fallbackMode);
      if (!parsedFallback.ok) {
        issues.push({
          fieldId: `sec-detail-${secretaryId}-fallback-hours`,
          label: t("written.fallback.field.maxWaitLabel", "最大等待恢复时长"),
          message: t(
            "written.fallback.err.maxWaitHours",
            "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
          ),
          tabId: "basic",
        });
      }
    }
    const fallbackIdsChanged =
      fallbackChainKey(submitted.fallbackIdentities) !== fallbackChainKey(base.fallbackIdentities);
    if (fallbackIdsChanged || identityChanged) {
      const primaryId = resolvePrimaryIdentityId({
        identityRef: submitted.identity,
        fallbackOrigin: effectiveFallbackOrigin,
      });
      const fbCheck = validateMemberFallbackIdentities(
        submitted.fallbackIdentities,
        primaryId,
        knownNamedIdentityIds,
        dispatchOnlyNamedIds,
      );
      if (!fbCheck.ok) {
        const msg =
          fbCheck.code === "FALLBACK_SELF_IDENTITY"
            ? t("written.fallback.err.secSelfIdentity", "秘书的备选身份链不能包含自身主身份。")
            : fbCheck.code === "FALLBACK_DISPATCH_ONLY"
              ? t("written.fallback.err.secDispatchOnly", "备选身份「{id}」仅支持群聊派发，不可用于秘书，请移除后重试。", {
                  id: fbCheck.identityId ?? "",
                })
              : fbCheck.code === "FALLBACK_INVALID_ID"
                ? t("written.fallback.err.secInvalidId", "备选身份 ID「{id}」格式无效，请移除后重试。", {
                    id: fbCheck.identityId ?? "",
                  })
                : t("written.fallback.err.secLimitExceeded", "秘书的备选身份最多可配置 8 项。");
        issues.push({
          fieldId: `sec-detail-${secretaryId}-fallback-chain`,
          label: t("written.fallback.chain.label", "备选身份链"),
          message: msg,
          tabId: "basic",
        });
      }
    }
    return issues;
  }, [
    anyDirty,
    pageDraft.draft,
    pageDraft.baseline,
    matchedIdentity,
    persistedIdentityKey,
    state?.pendingSetup,
    identities,
    adapterCapabilities,
    secretaryId,
    effectiveFallbackOrigin,
    knownNamedIdentityIds,
    dispatchOnlyNamedIds,
    locale,
  ]);

  const subTabItems = useMemo(() => {
    const basicIssueCount = validationIssues.filter((i) => i.tabId === "basic").length;
    return [
      {
        id: "basic" as const,
        label: t("written.sec.subtabBasic", "基础与权限"),
        dirty: basicDirty || permissionsDirty || tagsDirty,
        ...(basicIssueCount > 0 ? { badge: basicIssueCount, badgeTone: "error" as const } : {}),
      },
      { id: "persona" as const, label: t("written.sec.subtabPersona", "人格与记忆"), dirty: soulDirty || memoryDirty },
      { id: "bindings" as const, label: t("written.sec.subtabBindings", "关联与高级"), dirty: groupsDirty },
    ];
  }, [locale, basicDirty, permissionsDirty, tagsDirty, soulDirty, memoryDirty, groupsDirty, validationIssues]);

  const matchedTargetId = matchedIdentity?.targetId;
  const matchedAdapterCap = matchedTargetId ? adapterCapabilities?.[matchedTargetId] : undefined;
  const permCapability = matchedAdapterCap ? { permissionModes: matchedAdapterCap.permissionModes } : undefined;
  const engineDisplayName =
    matchedAdapterCap?.displayName?.trim() || (matchedTargetId ? targetLabel(matchedTargetId) : undefined);
  const legacyPermissionMode = useMemo(() => {
    if (!state || state.config.permissionMode !== undefined) return undefined;
    if (d.identity !== persistedIdentityKey) {
      return resolveEffectivePermissionMode({ identityRef: d.identity }, identities);
    }
    return state.legacyPermissionMode;
  }, [state, d.identity, persistedIdentityKey, identities]);
  const displayedPermissionMode: ExecutionPermissionMode =
    d.permissionMode ?? legacyPermissionMode ?? "inherit";

  const reassigningGroups = useMemo(() => {
    const primarySet = new Set(d.primaryGroupIds);
    return groups.filter((g) => primarySet.has(g.workspaceId) && g.secretaryId && g.secretaryId !== secretaryId);
  }, [groups, d.primaryGroupIds, secretaryId]);

  const handleChangeGroupRole = useCallback(
    (workspaceId: string, role: SecretaryGroupRoleValue) => {
      setSaveError("");
      pageDraft.setDraft((prev) => {
        const nextPrimary = prev.primaryGroupIds.filter((id) => id !== workspaceId);
        const nextCo = prev.coGroupIds.filter((id) => id !== workspaceId);
        if (role === "primary") nextPrimary.push(workspaceId);
        else if (role === "co") nextCo.push(workspaceId);
        return { ...prev, primaryGroupIds: nextPrimary, coGroupIds: nextCo };
      });
    },
    [pageDraft],
  );

  const reportSaveError = (msg: string, opts?: { tab?: DetailSubTab; focusTarget?: string | HTMLElement | null }) => {
    setSaveError(msg);
    onStatus(msg, true);
    if (opts?.tab) setSubTab(opts.tab);
    if (opts?.focusTarget) {
      if (!focusFormField(opts.focusTarget)) {
        window.setTimeout(() => focusFormField(opts.focusTarget!), 0);
      }
    }
  };

  const buildValidatedSaveRequest = (): {
    payload: Record<string, unknown>;
    savedDraft: SecretaryPageDraft;
    widenedWithPending: boolean;
  } | null => {
    const submitted = pageDraft.draft;
    const base = pageDraft.baseline;
    const payload: Record<string, unknown> = { secretaryId };
    const savedDraft: SecretaryPageDraft = { ...submitted };

    const nameChanged = submitted.name !== base.name;
    const trimmedName = submitted.name.trim() || matchedIdentity?.name.trim() || "";
    if (nameChanged) {
      if (!trimmedName) {
        reportSaveError(t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。"), {
          tab: "basic",
          focusTarget: "sec-edit-name",
        });
        return null;
      }
      payload.name = trimmedName;
      savedDraft.name = trimmedName;
    }

    if (submitted.avatar !== base.avatar) {
      const trimmedAvatar = submitted.avatar.trim();
      const avatarErr = getAvatarUriValidationError(trimmedAvatar);
      if (avatarErr) {
        reportSaveError(avatarErr, { tab: "basic", focusTarget: "sec-edit-avatar" });
        return null;
      }
      payload.avatar = trimmedAvatar || null;
      savedDraft.avatar = trimmedAvatar;
    }
    if (submitted.bio !== base.bio) {
      const trimmedBio = submitted.bio.trim();
      payload.bio = trimmedBio || null;
      savedDraft.bio = trimmedBio;
    }

    const identityChanged = submitted.identity !== base.identity;
    const enabledChanged = submitted.enabled !== base.enabled;
    const decoded = decodeSecretaryIdentityKey(submitted.identity);
    const saveSetup = inspectSecretarySetup(
      {
        identity: decoded.identity,
        harness: decoded.harness,
        fallbackIdentities: submitted.fallbackIdentities,
        pendingSetup:
          submitted.identity === persistedIdentityKey &&
          fallbackChainKey(submitted.fallbackIdentities) === fallbackChainKey(base.fallbackIdentities)
            ? state?.pendingSetup
            : undefined,
      },
      identities,
      adapterCapabilities,
    );
    if ((enabledChanged || identityChanged) && submitted.enabled && saveSetup.pending && !saveSetup.hasUsableFallback) {
      const msg =
        saveSetup.reason === "unbound"
          ? t("written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。")
          : saveSetup.reason === "missing-harness"
            ? t(
                "written.sec.err.identityHarnessMissing",
                "当前所选身份绑定的 AI 引擎已失效或未登记，请先前往「身份」重新绑定引擎或改选已就绪身份后再启用秘书。",
              )
            : t(
                "written.sec.err.identityPendingSetup",
                "当前所选身份尚未在「身份」配置 AI 引擎（待配置），请先前往「身份」配齐引擎或改选已就绪身份后再启用秘书。",
              );
      reportSaveError(msg, { tab: "basic", focusTarget: identityFieldRef.current });
      return null;
    }
    if (identityChanged) {
      payload.identity = decoded.identity;
      payload.harness = decoded.harness;
    }
    if (enabledChanged) payload.enabled = submitted.enabled;
    if (submitted.dispatchOnly !== base.dispatchOnly) payload.dispatchOnly = submitted.dispatchOnly;
    if (submitted.autoEscalateIdle !== base.autoEscalateIdle) payload.autoEscalateIdle = submitted.autoEscalateIdle;
    if (submitted.autoStart !== base.autoStart) payload.autoStart = submitted.autoStart;
    if (submitted.patrolIntervalMinutes !== base.patrolIntervalMinutes) {
      payload.patrolIntervalMinutes = submitted.patrolIntervalMinutes;
    }

    if (
      rotationKey(submitted.rotationEnabled, submitted.rotationMbInput) !==
      rotationKey(base.rotationEnabled, base.rotationMbInput)
    ) {
      if (!submitted.rotationEnabled) {
        payload.sessionRotation = { maxFileSizeMb: 0 };
      } else {
        const rawMb = submitted.rotationMbInput.trim();
        const parsedMb = Number.parseInt(rawMb, 10);
        if (!/^\d+$/.test(rawMb) || !Number.isSafeInteger(parsedMb) || parsedMb < 1 || parsedMb > 1024) {
          reportSaveError(
            t("written.sec.err.sessionRotateMb", "单次会话记录上限需为 1～1024 的整数（如需关闭请取消勾选开关）。"),
            { tab: "basic", focusTarget: "sec-edit-rotate-mb" },
          );
          return null;
        }
        lastNonZeroRotationMbRef.current = parsedMb;
        payload.sessionRotation = { maxFileSizeMb: parsedMb };
        savedDraft.rotationMbInput = String(parsedMb);
      }
    }

    if (
      fallbackPolicyKey(submitted.fallbackMaxWaitHours, submitted.fallbackMode) !==
      fallbackPolicyKey(base.fallbackMaxWaitHours, base.fallbackMode)
    ) {
      const parsedFallback = parseGroupFallbackInput(submitted.fallbackMaxWaitHours, submitted.fallbackMode);
      if (!parsedFallback.ok) {
        reportSaveError(
          t(
            "written.fallback.err.maxWaitHours",
            "最大等待恢复时长需为 0～720 之间的数字（0 表示遇阻断耗尽立即降级）。",
          ),
          { tab: "basic", focusTarget: `sec-detail-${secretaryId}-fallback-hours` },
        );
        return null;
      }
      payload.fallback = parsedFallback.config;
      const savedFb = resolveFallbackDraftValues(parsedFallback.config);
      savedDraft.fallbackMaxWaitHours = savedFb.maxWaitHours;
      savedDraft.fallbackMode = savedFb.mode;
    }

    const fallbackIdsChanged =
      fallbackChainKey(submitted.fallbackIdentities) !== fallbackChainKey(base.fallbackIdentities);
    if (fallbackIdsChanged || identityChanged) {
      const primaryId = resolvePrimaryIdentityId({
        identityRef: submitted.identity,
        fallbackOrigin: effectiveFallbackOrigin,
      });
      const fbCheck = validateMemberFallbackIdentities(
        submitted.fallbackIdentities,
        primaryId,
        knownNamedIdentityIds,
        dispatchOnlyNamedIds,
      );
      if (!fbCheck.ok) {
        const msg =
          fbCheck.code === "FALLBACK_SELF_IDENTITY"
            ? t("written.fallback.err.secSelfIdentity", "秘书的备选身份链不能包含自身主身份。")
            : fbCheck.code === "FALLBACK_DISPATCH_ONLY"
              ? t("written.fallback.err.secDispatchOnly", "备选身份「{id}」仅支持群聊派发，不可用于秘书，请移除后重试。", {
                  id: fbCheck.identityId ?? "",
                })
              : fbCheck.code === "FALLBACK_INVALID_ID"
                ? t("written.fallback.err.secInvalidId", "备选身份 ID「{id}」格式无效，请移除后重试。", {
                    id: fbCheck.identityId ?? "",
                  })
                : t("written.fallback.err.secLimitExceeded", "秘书的备选身份最多可配置 8 项。");
        reportSaveError(msg, { tab: "basic" });
        return null;
      }
      if (fallbackIdsChanged) {
        payload.fallbackIdentities = fbCheck.ids;
        savedDraft.fallbackIdentities = [...fbCheck.ids];
      }
    }

    let widenedWithPending = false;
    const permissionsOrApprovalChanged =
      submitted.approvalMode !== base.approvalMode || !secretaryPermissionsEqual(submitted.permissions, base.permissions);
    if (permissionsOrApprovalChanged) {
      const prevMode = state ? resolveSecretaryApprovalMode(state.config) : "manual";
      widenedWithPending =
        isWideningApprovalMode(prevMode, submitted.approvalMode) && (state?.pendingApprovals ?? 0) > 0;
      payload.permissions = submitted.permissions;
      payload.approvalMode = submitted.approvalMode;
      payload.autonomousGroupControl = submitted.approvalMode === "auto-all";
    }
    if (submitted.permissionMode !== base.permissionMode) {
      payload.permissionMode = submitted.permissionMode ?? "inherit";
      savedDraft.permissionMode = submitted.permissionMode ?? "inherit";
    } else if (submitted.permissionMode === undefined && legacyPermissionMode) {
      payload.permissionMode = legacyPermissionMode;
      savedDraft.permissionMode = legacyPermissionMode;
    }

    if (tagsDirty) {
      if (submitted.userTags.length > 32) {
        reportSaveError(t("written.tags.overLimit", "「我的标签」最多保存 32 项，请先删减至上限内。"), {
          tab: "basic",
        });
        return null;
      }
      if (submitted.userTags.some((tag) => tag.length > 40)) {
        reportSaveError(t("written.tags.tooLong", "「我的标签」存在超过 40 字的条目，请先移除。"), {
          tab: "basic",
        });
        return null;
      }
      payload.userTags = [...submitted.userTags];
    }

    if (soulDirty) {
      if (new TextEncoder().encode(submitted.soul).length > 32 * 1024) {
        reportSaveError(t("written.sec.err.soulTooLarge", "SOUL.md 内容不能超过 32 KiB。"), {
          tab: "persona",
          focusTarget: "sec-soul-md",
        });
        return null;
      }
      payload.soul = submitted.soul;
    }

    if (memoryDirty) {
      payload.memory = submitted.memory;
    }

    if (groupsDirty) {
      const savedPrimary = [...new Set(submitted.primaryGroupIds)];
      const primarySet = new Set(savedPrimary);
      const savedCo = [...new Set(submitted.coGroupIds)].filter((id) => !primarySet.has(id));
      payload.groupBindings = {
        workspaceIds: savedPrimary,
        coWorkspaceIds: savedCo,
      };
      savedDraft.primaryGroupIds = savedPrimary;
      savedDraft.coGroupIds = savedCo;
    }

    return { payload, savedDraft, widenedWithPending };
  };

  const performSaveAll = async (preValidated?: ReturnType<typeof buildValidatedSaveRequest>): Promise<boolean> => {
    if (!bridge || savingAll || avatarBusy) return false;
    setSubmitAttempted(true);
    const validated = preValidated ?? buildValidatedSaveRequest();
    if (!validated) return false;
    const submittedSnapshot = pageDraft.draft;
    const submittedKey = draftEntityKey;

    setSavingAll(true);
    setSaveError("");
    try {
      if (Object.keys(validated.payload).length > 1) {
        await bridge.invoke("secretary.configure", validated.payload);
      }
      setConfirmReassignSave(false);
      invalidateReads();
      syncedBaselineRef.current = { key: submittedKey, snapshot: validated.savedDraft };
      pageDraft.setDraft((cur) => (equalSecretaryDraft(cur, submittedSnapshot) ? validated.savedDraft : cur));
      pageDraft.commit(validated.savedDraft, submittedKey);
      setSubmitAttempted(false);
      setIdentityFocusHint(false);
      const savedMsg = validated.widenedWithPending
        ? t(
            "written.sec.cardPerms.savedWidened",
            "秘书配置已保存（调宽审批模式仅对后续新提案生效，队列中历史草稿仍需手动确认）。",
          )
        : t("written.sec.savedAll", "秘书配置已保存。");
      toast.push({ tone: "ok", text: savedMsg, sound: "knock" });
      onStatus(savedMsg);
      return true;
    } catch (err) {
      const msg = formatVortexError(err);
      setSaveError(msg);
      onStatus(msg, true);
      return false;
    } finally {
      setSavingAll(false);
    }
  };

  const handleSaveAll = async (): Promise<"saved" | "confirm-reassign" | "failed"> => {
    if (!bridge || savingAll || avatarBusy) return "failed";
    setSubmitAttempted(true);
    const validated = buildValidatedSaveRequest();
    if (!validated) return "failed";
    if (groupsDirty && reassigningGroups.length > 0) {
      setConfirmReassignSave(true);
      return "confirm-reassign";
    }
    return (await performSaveAll(validated)) ? "saved" : "failed";
  };

  const handleResetAll = () => {
    setSaveError("");
    setSubmitAttempted(false);
    setConfirmReassignSave(false);
    pendingAfterSaveRef.current = null;
    pageDraft.reset();
  };

  const handleHeaderAction = async (action: "start" | "stop" | "refresh") => {
    if (!bridge || headerBusy) return;
    setHeaderBusy(action);
    try {
      if (action === "refresh") {
        await Promise.all([loadDetail({ hydrate: true }), onRefreshAll()]);
      } else if (action === "start") {
        await bridge.invoke("secretary.session.start", { secretaryId });
        await Promise.all([loadDetail(), onRefreshAll()]);
        onStatus(t("written.sec.sessionStarted", "秘书会话已启动。"));
      } else {
        await bridge.invoke("secretary.session.stop", { secretaryId });
        await Promise.all([loadDetail(), onRefreshAll()]);
        onStatus(t("written.sec.sessionStopped", "秘书会话已停止。"));
      }
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setHeaderBusy(null);
    }
  };

  const handleConfirmSetChief = async () => {
    if (!bridge || chiefBusy) return;
    setChiefBusy(true);
    try {
      await bridge.invoke("secretary.setChief", { secretaryId });
      setConfirmSetChief(false);
      await Promise.all([loadDetail(), onRefreshAll()]);
      onStatus(
        t("written.sec.chief.promoted", "已将「{name}」设为唯一秘书长。", {
          name: state ? formatSecretaryDisplayName(state.config, identities, secretaryId) : secretaryId,
        }),
      );
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setChiefBusy(false);
    }
  };

  const handleApplyFallback = async (identityId?: string) => {
    if (!bridge) return;
    try {
      await bridge.invoke("secretary.fallback.apply", {
        secretaryId,
        ...(identityId ? { identityId } : {}),
      });
      await Promise.all([loadDetail(), onRefreshAll()]);
      onStatus(
        t("written.fallback.toast.applied", "已将「{name}」切换至备选身份续跑。", {
          name: state ? formatSecretaryDisplayName(state.config, identities, secretaryId) : secretaryId,
        }),
      );
    } catch (err) {
      onStatus(formatVortexError(err), true);
    }
  };

  const handleRestoreFallback = async () => {
    if (!bridge) return;
    try {
      await bridge.invoke("secretary.fallback.restore", { secretaryId });
      await Promise.all([loadDetail(), onRefreshAll()]);
      onStatus(
        t("written.fallback.toast.restored", "已将「{name}」切回原身份。", {
          name: state ? formatSecretaryDisplayName(state.config, identities, secretaryId) : secretaryId,
        }),
      );
    } catch (err) {
      onStatus(formatVortexError(err), true);
    }
  };

  const focusIdentityField = () => {
    setSubTab("basic");
    requestAnimationFrame(() => {
      identityFieldRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  };

  if (!state) {
    return (
      <div className="written-empty-center">
        <EmptyState
          center
          title={
            loading
              ? t("written.sec.loadingTitle", "正在加载秘书配置…")
              : t("written.sec.loadFailedTitle", "未能读取秘书配置")
          }
          text={loadError || t("written.sec.loadingText", "正在读取 Soul、记忆与渠道绑定信息。")}
        />
      </div>
    );
  }

  const { config, session } = state;
  const isChief = Boolean(state.isChief);
  const currentChief = secretaries.find((s) => s.isChief && s.id !== secretaryId);
  const secretaryDisplayName = formatSecretaryDisplayName(config, identities);
  const decodedDraftIdentity = decodeSecretaryIdentityKey(d.identity);
  const draftNamePreview = d.name.includes("{identity}")
    ? formatSecretaryDisplayName(
        { id: secretaryId, name: d.name, identity: decodedDraftIdentity.identity ?? undefined, harness: decodedDraftIdentity.harness ?? undefined },
        matchedIdentity?.name ?? identities,
      )
    : "";
  const marketProvenance = state.market ?? config["x-hikoo-market"];
  const marketCategories = state.marketCategories ?? marketProvenance?.marketCategories ?? [];
  const running = ["idle", "running", "starting"].includes(session.state) || Boolean(session.busy);
  const sessionError = isErrorSessionState(session.state);
  const savedSetup = inspectSecretarySetup(
    {
      identity: config.identity,
      harness: config.harness,
      fallbackIdentities: config.fallbackIdentities,
      pendingSetup: state.pendingSetup,
    },
    identities,
    adapterCapabilities,
  );
  const draftSetup = inspectSecretarySetup(
    {
      identity: decodedDraftIdentity.identity,
      harness: decodedDraftIdentity.harness,
      fallbackIdentities: d.fallbackIdentities,
      pendingSetup:
        d.identity === persistedIdentityKey &&
        fallbackChainKey(d.fallbackIdentities) === fallbackChainKey(b.fallbackIdentities)
          ? state.pendingSetup
          : undefined,
    },
    identities,
    adapterCapabilities,
  );
  const identityHintSummary = formatMarketIdentityHintSummary(config.identityHint, undefined, targetLabel);
  const govHintSummary = formatRecommendedGovernanceSummary(config.recommendedGovernance);
  const savedHardBlocked = savedSetup.pending && !savedSetup.hasUsableFallback;
  const savedFallbackName =
    savedSetup.usableFallbackIdentity?.name || savedSetup.usableFallbackId || "";
  const draftFallbackName =
    draftSetup.usableFallbackIdentity?.name || draftSetup.usableFallbackId || "";
  const tone = savedHardBlocked
    ? "waiting"
    : config.enabled
      ? toneForSecretaryState(session.state, session.busy)
      : savedSetup.hasUsableFallback
        ? "info"
        : "idle";
  const stateLabel = savedHardBlocked
    ? t("written.sec.statusPending", "待配置")
    : config.enabled
      ? labelForSecretaryState(session.state, session.busy)
      : savedSetup.hasUsableFallback
        ? t("written.sec.statusFallbackReady", "未启用 · 替补可用")
        : t("written.sec.statusNotEnabled", "未启用");
  const openSecretaryQuickReplace = () => {
    const identityOrFallbackDirty =
      d.identity !== b.identity ||
      fallbackChainKey(d.fallbackIdentities) !== fallbackChainKey(b.fallbackIdentities);
    if (identityOrFallbackDirty) {
      toast.push({
        tone: "info",
        text: t(
          "written.market.idReplace.saveSecDraftFirst",
          "请先保存或撤销当前身份与替补链的未保存改动，再执行快捷匹配替换。",
        ),
      });
      return;
    }
    setQuickReplaceOpen(true);
  };
  const openIdentityInPath = (identityId: string) => {
    navigateToLocalIdentity(bridge, identityId, "written-secretary", () => {
      toast.push({
        tone: "info",
        text: t("written.pendingSetup.openPathFallback", "请前往左侧「身份」为该身份配置 AI 引擎。"),
      });
    });
  };
  const localBoundIdentityTarget = resolveLocalIdentityTarget(d.identity, identities);
  const fallbackStatus = state.fallbackStatus;
  const fallbackOriginLabel = fallbackOriginDisplayLabel(fallbackStatus);

  const applyIdentityChange = (nextVal: string) => {
    const nextOrigin = nextVal === persistedIdentityKey ? config.fallbackOrigin : undefined;
    const nextPrimary = resolvePrimaryIdentityId({ identityRef: nextVal, fallbackOrigin: nextOrigin });
    const nextChain = normalizeFallbackIdentities(d.fallbackIdentities, nextPrimary);
    patchDraft({
      identity: nextVal,
      ...(fallbackChainKey(nextChain) !== fallbackChainKey(d.fallbackIdentities)
        ? { fallbackIdentities: nextChain }
        : {}),
    });
  };

  const detailMoreItems: ActionMenuItem[] = [
    {
      id: "make-chief",
      label: t("written.sec.chief.makeBtn", "设为秘书长"),
      disabled: chiefBusy,
      hidden: isChief,
      onSelect: () => setConfirmSetChief(true),
    },
    {
      id: "evaluate",
      label: t("written.sec.evaluate", "评测"),
      hidden: !onOpenEvaluate,
      onSelect: () => onOpenEvaluate?.(secretaryId),
    },
    {
      id: "publish",
      label: t("written.sec.publishMarket", "发布到市场"),
      hidden: !onOpenPublish,
      onSelect: () => onOpenPublish?.(state),
    },
    {
      id: "refresh",
      label: t("written.action.refresh", "刷新"),
      icon: <Icon name="refresh" />,
      disabled: headerBusy === "refresh",
      separatorBefore: Boolean(!isChief || onOpenEvaluate || onOpenPublish),
      onSelect: () => void handleHeaderAction("refresh"),
    },
  ];

  return (
    <>
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        leading={
          <FallbackAvatarBadge
            source={config}
            fallbackStatus={fallbackStatus}
            identities={identities}
            src={resolveSecretaryAvatar(config, identities)}
            name={secretaryDisplayName}
            tone="gold"
          />
        }
        title={secretaryDisplayName}
        subtitle={
          matchedIdentity
            ? [formatIdentityDisplayName(matchedIdentity.name), matchedIdentity.model].filter(Boolean).join(" · ")
            : config.identity || config.harness
              ? config.identityHint?.name?.trim() || t("written.sec.pendingIdentity", "待匹配本机身份")
              : t("written.sec.unboundIdentity", "未绑定身份")
        }
        actions={
          <>
            {(() => {
              const identityReady = isSecretaryIdentityReady(config, identities, adapterCapabilities);
              return (
                <Button
                  size="small"
                  variant={identityReady ? "primary" : "quiet"}
                  title={
                    identityReady
                      ? undefined
                      : t("written.sec.openChatNeedIdentity", "请先绑定可用身份后再开始私聊")
                  }
                  onClick={() => {
                    if (anyDirty) {
                      setDirtyChatOpen(true);
                      return;
                    }
                    onNavigateSection({ section: "chat", secretaryId });
                  }}
                >
                  <Icon name="send" /><span>{t("written.sec.openChat", "去私聊")}</span>
                </Button>
              );
            })()}
            {config.enabled && (running || sessionError) && (
              <Button
                size="small"
                variant="quiet"
                busy={headerBusy === (running ? "stop" : "start")}
                onClick={() => void handleHeaderAction(running ? "stop" : "start")}
              >
                {running ? t("written.action.stop", "停止") : t("written.action.retryStart", "重试启动")}
              </Button>
            )}
            <ActionMenu
              ariaLabel={t("written.sec.moreConfigActions", "更多秘书配置操作")}
              items={detailMoreItems}
            />
          </>
        }
        meta={
          <>
            {isChief && (
              <span className="wsc-chief-badge" data-chief-badge="">
                {t("written.sec.chief.badge", "秘书长")}
              </span>
            )}
            <StatusBadge tone={tone}>{stateLabel}</StatusBadge>
            {fallbackStatus?.active && (
              <span
                className={`written-ctx-fallback-pill${fallbackStatus.originRecovered ? " is-recovered" : ""}`}
                title={
                  fallbackOriginLabel
                    ? t("written.fallback.badge.activeTip", "当前由原身份「{origin}」降级顶班中", {
                        origin: fallbackOriginLabel,
                      })
                    : t("written.fallback.badge.activeTipPlain", "当前处于备选身份顶班状态")
                }
              >
                {fallbackOriginLabel
                  ? t("written.fallback.badge.activeWithOrigin", "顶班中 · 原：{origin}", {
                      origin: fallbackOriginLabel,
                    })
                  : t("written.fallback.badge.active", "顶班中")}
              </span>
            )}
          </>
        }
      />

      <ConfigSubTabs
        items={subTabItems}
        value={subTab}
        onChange={setSubTab}
        idPrefix="wsc"
        ariaLabel={t("written.sec.subtabAria", "秘书配置分区")}
        dirtyLabel={t("written.pill.unsavedChanges", "有未保存改动")}
      />

      <div className={`paper-scroll-body written-config-scroll${justCreated ? " spc-unlock-enter" : ""}`}>
        <div className="sp-form">
          {savedSetup.pending && (
            <div className="written-pending-banner" role="status" data-secretary-pending-notice="true">
              <div className="written-pending-banner-copy">
                <span className="written-pending-banner-pill">
                  {savedSetup.hasUsableFallback
                    ? t("written.pendingSetup.fallbackReadyBadge", "主待配 · 替补可用")
                    : t("written.pendingSetup.badge", "待配置")}
                </span>
                <span>
                  {savedSetup.hasUsableFallback
                    ? t(
                        "written.sec.pendingBannerFallbackReady",
                        "主身份「{name}」当前待配置，但替补链已有可用身份「{fallback}」；启用或启动秘书时将自动由替补顶班运行。你也可一键快捷匹配替换，或前往「身份」配齐主身份。",
                        {
                          name: savedSetup.matchedIdentity?.name || savedSetup.identityId || savedSetup.harnessId || "",
                          fallback: savedFallbackName,
                        },
                      )
                    : savedSetup.reason === "pending-identity"
                      ? t(
                          "written.sec.pendingBannerIdentity",
                          "当前绑定的身份「{name}」尚未配置 AI 引擎（待配置）。请先前往「身份」为该身份绑定引擎，或在下方改选已就绪身份后再启用秘书。",
                          { name: savedSetup.matchedIdentity?.name || savedSetup.identityId || "" },
                        )
                      : savedSetup.reason === "missing-harness" && savedSetup.identityId
                        ? t(
                            "written.sec.pendingBannerMissingHarness",
                            "当前绑定的身份「{name}」所指向的 AI 引擎已失效或未登记。请先前往「身份」重新绑定引擎，或在下方改选已就绪身份后再启用秘书。",
                            { name: savedSetup.matchedIdentity?.name || savedSetup.identityId },
                          )
                        : t(
                            "written.sec.pendingBannerUnbound",
                            "该秘书尚未绑定可用的本机身份或引擎（待配置）。请先在「基础信息与运行」中绑定已就绪身份后再启用。",
                          )}
                </span>
              </div>
              <div className="written-pending-banner-actions">
                {bridge && Boolean(config.identity) && (
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="open-secretary-quick-replace"
                    onClick={openSecretaryQuickReplace}
                  >
                    {t("written.market.idReplace.quickOpenBtn", "快捷匹配/替换待配身份")}
                  </Button>
                )}
                {bridge &&
                  (savedSetup.reason === "pending-identity" || savedSetup.reason === "missing-harness") &&
                  savedSetup.identityId && (
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => openIdentityInPath(savedSetup.identityId!)}
                  >
                    {t("written.pendingSetup.openInPathShort", "前往「身份」配置")}
                  </Button>
                )}
                {subTab !== "basic" && (
                  <Button size="small" variant="quiet" onClick={focusIdentityField}>
                    {t("written.sec.goSelectIdentity", "去绑定身份")}
                  </Button>
                )}
              </div>
            </div>
          )}

          <SecretaryFallbackBanner
            variant="config"
            secretaryName={secretaryDisplayName}
            enabled={Boolean(config.enabled)}
            busy={Boolean(session.busy) || headerBusy !== null || savingAll}
            tuiActive={Boolean(session.tui)}
            fallbackStatus={fallbackStatus}
            onApplyFallback={handleApplyFallback}
            onRestoreFallback={handleRestoreFallback}
            onEditIdentity={focusIdentityField}
          />

          {/* Tab 1: 基础与权限 */}
          <ConfigSubTabPanel id="basic" activeValue={subTab} idPrefix="wsc" keepMounted>
            <div className="sp-form">
              <div data-wsc-section="basic">
                <ConfigSectionCard
                  title={t("written.sec.cardBasic.title", "基础信息与运行")}
                  dirty={basicDirty}
                  subtitle={t("written.sec.cardBasic.sub", "包含绑定身份、名称、头像、简介、巡检频率与运行开关，所有页签改动随页面底部「保存」统一生效。")}
                  ariaLabel={t("written.sec.cardBasic.title", "基础信息与运行")}
                >
                  <div ref={identityFieldRef}>
                    <Field
                      fieldId={`sec-detail-${secretaryId}-identity`}
                      label={t("written.sec.detail.fieldIdentity", "绑定标准 Hikoo 身份")}
                      required={d.enabled}
                      reserveMessageSlot
                      error={
                        submitAttempted && d.enabled && !decodedDraftIdentity.identity && !decodedDraftIdentity.harness
                          ? t("written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。")
                          : undefined
                      }
                      hint={
                        isBoundDispatchOnly
                          ? t(
                              "written.sec.detail.fieldIdentityDispatchOnlyHint",
                              "当前绑定的身份属于「仅群聊派发」桌面适配器，不支持直连秘书，请改绑其他身份或停用。",
                            )
                          : t(
                              "written.sec.detail.fieldIdentityHint",
                              "先选定标准身份，名称、头像、AI 引擎、模型与自带工具将自动沿用，可在此按需覆写。",
                            )
                      }
                    >
                      {(() => {
                        const handleScanIdentity = makeInteractiveScanHandler(
                          openScanHarness,
                          (key) => {
                            applyIdentityChange(key);
                          },
                          (text) => toast.push({ tone: "error", text }),
                        );
                        return (
                          <>
                            {identityFocusHint && !isSecretaryIdentityReady(config, identities, adapterCapabilities) && (
                              <div className="written-rec-hint is-pending" data-secretary-focus-identity-hint="">
                                <span>
                                  {t(
                                    "written.sec.focusIdentityGuide",
                                    "请在此为秘书绑定可用的 AI 引擎身份，保存并启用后即可开始私聊。",
                                  )}
                                </span>
                              </div>
                            )}
                            <IdentitySelect
                              options={richIdentityOptions}
                              value={d.identity}
                              allowEmpty
                              emptyLabel={t("written.sec.field.identityEmpty", "（暂不绑定身份）")}
                              placeholder={t("written.sec.field.identityPh", "请选择本机原生引擎或自定义身份")}
                              preferredTags={["秘书"]}
                              emptyAction={makeEmptyScanAction(handleScanIdentity)}
                              onChange={applyIdentityChange}
                              footerAction={{
                                label: t("written.sec.field.quickDerive", "+ 快速派生身份"),
                                onClick: () =>
                                  openQuickDerive((created) => {
                                    const nextVal = resolveQuickDeriveInteractiveKey(created, adapterCapabilities);
                                    if (!nextVal) {
                                      toast.push({
                                        tone: "error",
                                        text: t(
                                          "written.sec.err.quickDeriveDispatchOnlyEdit",
                                          "刚派生的身份属于「仅群聊派发」桌面适配器，不支持直连秘书；身份已创建但未换绑。",
                                        ),
                                      });
                                      return;
                                    }
                                    applyIdentityChange(nextVal);
                                  }),
                              }}
                            />
                            <EmptyEngineScanBar visible={richIdentityOptions.length === 0} onScan={handleScanIdentity} />
                            {identityHintSummary && (
                              <div className="written-rec-hint" data-secretary-identity-hint="">
                                <span className="written-rec-hint-label">{t("written.pendingSetup.recPrefix", "模板推荐：")}</span>
                                <span className="written-rec-hint-value">{identityHintSummary}</span>
                              </div>
                            )}
                            {d.identity !== persistedIdentityKey &&
                              !draftSetup.hasUsableFallback &&
                              (draftSetup.reason === "pending-identity" || draftSetup.reason === "missing-harness") &&
                              draftSetup.identityId && (
                              <div className="written-rec-hint is-pending" data-secretary-draft-pending="">
                                <span>
                                  {draftSetup.reason === "missing-harness"
                                    ? t(
                                        "written.sec.draftIdentityMissingHarness",
                                        "所选身份绑定的 AI 引擎已失效或未登记，重新绑定前暂不可启用秘书。",
                                      )
                                    : t(
                                        "written.sec.draftIdentityPending",
                                        "当前所选身份尚未在「身份」配置 AI 引擎，配齐前暂不可启用秘书。",
                                      )}
                                </span>
                                {bridge && (
                                  <button
                                    type="button"
                                    className="written-inherit-reset"
                                    onClick={() => openIdentityInPath(draftSetup.identityId!)}
                                  >
                                    {t("written.pendingSetup.openInPath", "前往「身份」配置该身份")}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </Field>
                  </div>

                  <IdentityEffectiveSummary
                    identity={matchedIdentity}
                    showTools
                    onViewIdentity={
                      bridge && localBoundIdentityTarget
                        ? () => openIdentityInPath(localBoundIdentityTarget.itemId)
                        : undefined
                    }
                  />

                  <div data-field-id={`sec-detail-${secretaryId}-fallback-chain`}>
                    <MemberFallbackChainField
                      identityRef={d.identity}
                      fallbackOrigin={effectiveFallbackOrigin}
                      fallbackIdentities={d.fallbackIdentities}
                      fallbackIdentityHints={config.fallbackIdentityHints}
                      identities={identities}
                      interactiveOnly
                      disabled={savingAll}
                      onViewIdentity={bridge ? openIdentityInPath : undefined}
                      onChange={(next) => patchDraft({ fallbackIdentities: next })}
                    />
                  </div>

                  <GroupFallbackPolicySection
                    idPrefix={`sec-detail-${secretaryId}`}
                    scope="secretary"
                    maxWaitHours={d.fallbackMaxWaitHours}
                    mode={d.fallbackMode}
                    maxWaitError={
                      !parseGroupFallbackInput(d.fallbackMaxWaitHours, d.fallbackMode).ok
                        ? t(
                            "written.fallback.err.maxWaitHours",
                            "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
                          )
                        : undefined
                    }
                    onMaxWaitHoursChange={(fallbackMaxWaitHours) => patchDraft({ fallbackMaxWaitHours })}
                    onModeChange={(fallbackMode) => patchDraft({ fallbackMode })}
                  />

                  <Field
                    label={t("written.sec.field.name", "秘书名称")}
                    htmlFor="sec-edit-name"
                    className="written-compact-field"
                    reserveMessageSlot
                    error={
                      submitAttempted && !(d.name.trim() || matchedIdentity?.name.trim())
                        ? t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。")
                        : undefined
                    }
                  >
                    <input
                      id="sec-edit-name"
                      className="sp-input"
                      aria-invalid={submitAttempted && !(d.name.trim() || matchedIdentity?.name.trim()) ? "true" : undefined}
                      value={d.name}
                      placeholder={matchedIdentity?.name || t("written.sec.field.namePh", "例如：主研发秘书")}
                      onChange={(e) => patchDraft({ name: e.target.value })}
                    />
                    <div className="written-inherit-status">
                      {matchedIdentity?.name ? (
                        !d.name.trim() || d.name.trim() === matchedIdentity.name ? (
                          <span className="written-inherit-pill">
                            {t("written.sec.field.nameInherited", "当前沿用身份名「{name}」", {
                              name: matchedIdentity.name,
                            })}
                          </span>
                        ) : (
                          <>
                            <span className="written-inherit-pill is-overridden">
                              {t("written.sec.field.nameOverridden", "已自定义秘书名")}
                            </span>
                            {d.name.includes("{identity}") && draftNamePreview && (
                              <span className="written-inherit-pill">
                                {t("written.memberModal.placeholderPreview", "当前渲染：{name}", { name: draftNamePreview })}
                              </span>
                            )}
                            <button
                              type="button"
                              className="written-inherit-reset"
                              onClick={() => patchDraft({ name: "" })}
                            >
                              {t("written.sec.field.nameReset", "恢复默认（{name}）", {
                                name: matchedIdentity.name,
                              })}
                            </button>
                          </>
                        )
                      ) : d.name.includes("{identity}") && draftNamePreview ? (
                        <span className="written-inherit-pill">
                          {t("written.memberModal.placeholderPreview", "当前渲染：{name}", { name: draftNamePreview })}
                        </span>
                      ) : (
                        <span className="written-inherit-muted">
                          {t("written.sec.field.nameInheritedEmpty", "选定身份后留空即可沿用身份名")}
                        </span>
                      )}
                    </div>
                  </Field>

                  <AvatarPickerField
                    key={secretaryId}
                    inputId="sec-edit-avatar"
                    label={t("written.sec.field.avatar", "秘书头像")}
                    hint={t("written.memberModal.fieldAvatarHint", "未覆写时直接沿用所选身份头像；支持本地上传（超 512KB 自动压缩，上限 20MB）或 https:// 链接。")}
                    value={d.avatar}
                    inheritedSrc={matchedIdentity?.avatar ?? ""}
                    inheritedLabel={t("written.sec.field.avatarInherited", "沿用身份头像")}
                    overriddenLabel={t("written.sec.field.avatarOverridden", "已自定义头像")}
                    resetLabel={t("written.action.resetDefault", "恢复默认")}
                    fallbackName={draftNamePreview || d.name.trim() || matchedIdentity?.name || t("written.sec.defaultName", "秘书")}
                    tone="gold"
                    onChange={(nextVal) => patchDraft({ avatar: nextVal })}
                    onBusyChange={setAvatarBusy}
                  />

                  <Field
                    label={t("written.sec.detail.fieldBio", "一句话人设简介（展示在卡片摘要）")}
                    htmlFor="sec-edit-bio"
                  >
                    <input
                      id="sec-edit-bio"
                      className="sp-input"
                      value={d.bio}
                      maxLength={160}
                      placeholder={t("written.sec.detail.fieldBioPh", "例如：冷静务实的研发总管，偏爱结论先行")}
                      onChange={(e) => patchDraft({ bio: e.target.value })}
                    />
                  </Field>

                  <SecretaryPatrolIntervalField
                    value={d.patrolIntervalMinutes}
                    approvalMode={d.approvalMode}
                    onChange={(patrolIntervalMinutes) => patchDraft({ patrolIntervalMinutes })}
                  />

                  <SecretaryDispatchOnlyField
                    id={`sec-edit-dispatch-only-${secretaryId}`}
                    checked={d.dispatchOnly}
                    disabled={savingAll}
                    showSessionResetHint
                    onChange={(dispatchOnly) => patchDraft({ dispatchOnly })}
                  />

                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={d.enabled}
                      disabled={draftSetup.pending && !draftSetup.hasUsableFallback && !d.enabled}
                      onChange={(e) => patchDraft({ enabled: e.target.checked })}
                    />
                    <span>{t("written.sec.field.enabledToggle", "启用该秘书（停用会立即关闭会话并保留历史与项目组绑定）")}</span>
                  </label>
                  {draftSetup.pending && draftSetup.hasUsableFallback && (
                    <div className="written-sec-pending-hint" role="status" data-secretary-fallback-ready="true">
                      {t(
                        "written.sec.enableFallbackReadyHint",
                        "主身份当前待配置，启用后将自动由首个可用备选身份「{fallback}」顶班运行。",
                        { fallback: draftFallbackName },
                      )}
                    </div>
                  )}
                  {draftSetup.pending && !draftSetup.hasUsableFallback && !d.enabled && (
                    <div className="written-sec-pending-hint" role="status">
                      {draftSetup.reason === "missing-harness"
                        ? t(
                            "written.sec.enableBlockedMissingHarness",
                            "绑定身份指向的 AI 引擎已失效，请前往「身份」重新绑定引擎或改选已就绪身份后再启用。",
                          )
                        : t(
                            "written.sec.enableBlockedHint",
                            "请先前往「身份」为绑定身份配置 AI 引擎，或改选已就绪身份后再启用。",
                          )}
                    </div>
                  )}
                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={d.autoEscalateIdle}
                      onChange={(e) => patchDraft({ autoEscalateIdle: e.target.checked })}
                    />
                    <span>{t("written.sec.field.autoEscalateToggle", "自动处理所负责项目组的超时空闲提醒")}</span>
                  </label>
                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={d.autoStart}
                      onChange={(e) => patchDraft({ autoStart: e.target.checked })}
                    />
                    <span>{t("written.sec.detail.autoStartToggle", "随应用启动自动拉起并续接原会话")}</span>
                  </label>

                  <div className="wsc-rotation-box" data-wsc-rotation="">
                    <label className="written-sec-checkbox">
                      <input
                        id="sec-edit-rotate-enabled"
                        type="checkbox"
                        checked={d.rotationEnabled}
                        onChange={(e) => {
                          const nextOn = e.target.checked;
                          const trimmed = d.rotationMbInput.trim();
                          const validCur =
                            /^\d+$/.test(trimmed) &&
                            Number.parseInt(trimmed, 10) >= 1 &&
                            Number.parseInt(trimmed, 10) <= 1024;
                          const nextMbInput = nextOn
                            ? validCur
                              ? trimmed
                              : String(lastNonZeroRotationMbRef.current)
                            : d.rotationMbInput;
                          patchDraft({ rotationEnabled: nextOn, rotationMbInput: nextMbInput });
                        }}
                      />
                      <span>{t("written.sec.rotation.toggle", "开启单次会话记录上限（超限自动开启新会话）")}</span>
                    </label>
                    <p className="wsc-rotation-hint">
                      {t(
                        "written.sec.rotation.hint",
                        "对话文件超过设定上限时自动开启新会话并延续近期上下文（完整保留人格、记忆与历史记录）。",
                      )}
                    </p>
                    {d.rotationEnabled && (() => {
                      const rawMb = d.rotationMbInput.trim();
                      const parsedMb = Number.parseInt(rawMb, 10);
                      const rotationMbError =
                        submitAttempted &&
                        (!/^\d+$/.test(rawMb) || !Number.isSafeInteger(parsedMb) || parsedMb < 1 || parsedMb > 1024)
                          ? t(
                              "written.sec.err.sessionRotateMb",
                              "单次会话记录上限需为 1～1024 的整数（如需关闭请取消勾选开关）。",
                            )
                          : undefined;
                      return (
                        <>
                          <div className="wsc-rotation-threshold">
                            <label htmlFor="sec-edit-rotate-mb" className="wsc-rotation-label">
                              {t("written.sec.rotation.thresholdLabel", "单次会话记录上限")}
                            </label>
                            <input
                              id="sec-edit-rotate-mb"
                              type="number"
                              min={1}
                              max={1024}
                              aria-invalid={rotationMbError ? "true" : undefined}
                              className="sp-input iw-num-input wsc-rotation-input"
                              placeholder={String(DEFAULT_SECRETARY_ROTATION_MB)}
                              value={d.rotationMbInput}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                const trimmed = nextVal.trim();
                                const parsed = Number.parseInt(trimmed, 10);
                                if (/^\d+$/.test(trimmed) && parsed >= 1 && parsed <= 1024) {
                                  lastNonZeroRotationMbRef.current = parsed;
                                }
                                patchDraft({ rotationMbInput: nextVal });
                              }}
                            />
                            <span className="wsc-rotation-unit">
                              {t("written.sec.rotation.thresholdUnit", "MB（默认 20，范围 1～1024）")}
                            </span>
                          </div>
                          <div className="sp-field-slot" role={rotationMbError ? "alert" : undefined} aria-live="polite">
                            {rotationMbError ? <span className="sp-field-error">{rotationMbError}</span> : null}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </ConfigSectionCard>
              </div>
            </div>

            <div className="sp-form">
              <div data-wsc-section="permissions">
                <ConfigSectionCard
                  title={t("written.sec.cardPerms.title", "授权权限与审批")}
                  dirty={permissionsDirty}
                  subtitle={t("written.sec.cardPerms.sub", "统一配置秘书可触达的业务域、写操作审批级别与底层 AI 引擎执行权限；修改后随页面底部「保存」统一生效。")}
                  ariaLabel={t("written.sec.cardPerms.title", "授权权限与审批")}
                >
                  {govHintSummary && (
                    <div className="written-rec-hint" data-secretary-gov-hint="">
                      <span className="written-rec-hint-label">{t("written.sec.recGov.prefix", "模板推荐治理：")}</span>
                      <span className="written-rec-hint-value">{govHintSummary}</span>
                    </div>
                  )}
                  <SecretaryPermissionsField
                    value={d.permissions}
                    approvalMode={d.approvalMode}
                    onChange={(permissions) => patchDraft({ permissions })}
                    disabled={savingAll}
                    isChief={isChief}
                    onPromoteToChief={!isChief ? () => setConfirmSetChief(true) : undefined}
                  />

                  <SecretaryApprovalModeField
                    value={d.approvalMode}
                    effectiveValue={resolveSecretaryApprovalMode(config)}
                    isChief={isChief}
                    onChange={(approvalMode) => patchDraft({ approvalMode })}
                    disabled={savingAll}
                    idPrefix={`sec-detail-approval-${secretaryId}`}
                  />

                  <PermissionModeField
                    idPrefix={`sec-detail-perm-${secretaryId}`}
                    scope="secretary"
                    value={displayedPermissionMode}
                    legacyInheritedMode={d.permissionMode === undefined ? legacyPermissionMode : undefined}
                    capability={permCapability}
                    engineName={engineDisplayName}
                    disabled={savingAll}
                    onChange={(permissionMode) => patchDraft({ permissionMode })}
                  />

                  <BuiltinMcpCard scope="secretary" />
                </ConfigSectionCard>
              </div>
            </div>

            <ConfigSectionCard
              title={t("written.sec.cardTags.title", "我的标签")}
              dirty={tagsDirty}
              subtitle={t("written.sec.cardTags.sub", "仅用于本机归类与筛选，增删改动随页面底部「保存」一并落盘本机。")}
              ariaLabel={t("written.sec.cardTags.title", "我的标签")}
            >
              {marketProvenance && (
                <MarketCategoryList
                  categories={marketCategories}
                  sourceLabel={t("written.sec.marketSourceLabel", "市场")}
                  version={marketProvenance.baseVersion}
                  hideWhenEmpty
                />
              )}
              <UserTagEditor
                itemKey={secretaryId}
                userTags={d.userTags}
                suggestions={userTagSuggestions}
                onChange={(userTags) => patchDraft({ userTags })}
              />
            </ConfigSectionCard>
          </ConfigSubTabPanel>

          {/* Tab 2: 人格与记忆 */}
          <ConfigSubTabPanel id="persona" activeValue={subTab} idPrefix="wsc" keepMounted>
            <div className="wsc-md-grid">
              <div data-wsc-section="soul">
                <ConfigSectionCard
                  title={
                    <label htmlFor="sec-soul-md">
                      {t("written.sec.cardSoul.title", "SOUL.md · 性格与风格")}
                      <AiContextIndicator
                        tooltip={t("written.aiTip.soul", "SOUL.md 内容会作为秘书人格系统提示词注入 AI 上下文")}
                      />
                    </label>
                  }
                  dirty={soulDirty}
                  subtitle={t(
                    "written.sec.cardSoul.sub",
                    "落盘于 ~/.hikoo/secretary/items/{id}/SOUL.md。保存后若当前会话在运行将自动重置，下次新会话按新人格启动。",
                    { id: secretaryId },
                  )}
                  ariaLabel="SOUL.md"
                >
                  <textarea
                    id="sec-soul-md"
                    className="sp-textarea wsc-md-textarea"
                    rows={12}
                    value={d.soul}
                    placeholder={t("written.sec.cardSoul.ph", "描述这位秘书的性格底色、对你的称呼、说话风格、沟通节奏与边界…")}
                    onChange={(e) => patchDraft({ soul: e.target.value })}
                  />
                </ConfigSectionCard>
              </div>

              <div data-wsc-section="memory">
                <ConfigSectionCard
                  title={
                    <label htmlFor="sec-memory-md">
                      {t("written.sec.cardMemory.title", "MEMORY.md · 个人长期记忆")}
                      <AiContextIndicator
                        tooltip={t("written.aiTip.memory", "MEMORY.md 长期记忆会随会话提供给秘书 AI 阅读与维护")}
                      />
                    </label>
                  }
                  dirty={memoryDirty}
                  subtitle={t(
                    "written.sec.cardMemory.sub",
                    "落盘于 ~/.hikoo/secretary/items/{id}/MEMORY.md。仅改动记忆时保存不打断正在运行的会话，秘书亦可在私聊中读写记忆。",
                    { id: secretaryId },
                  )}
                  ariaLabel="MEMORY.md"
                >
                  <textarea
                    id="sec-memory-md"
                    className="sp-textarea wsc-md-textarea"
                    rows={12}
                    value={d.memory}
                    placeholder={t("written.sec.cardMemory.ph", "记录长期有效的个人偏好、常用项目背景、作息习惯与重要约定…")}
                    onChange={(e) => patchDraft({ memory: e.target.value })}
                  />
                </ConfigSectionCard>
              </div>
            </div>
          </ConfigSubTabPanel>

          {/* Tab 3: 关联与高级 */}
          <ConfigSubTabPanel id="bindings" activeValue={subTab} idPrefix="wsc" keepMounted>
            <SecretaryBindingsSections
              secretaryId={secretaryId}
              config={config}
              displayName={secretaryDisplayName}
              chiefDeleteBlocked={isChief && secretaries.length > 1}
              selectedPrimaryGroups={d.primaryGroupIds}
              selectedCoGroups={d.coGroupIds}
              groupsDirty={groupsDirty}
              savingAll={savingAll}
              groups={groups}
              listPrefs={listPrefs}
              catalogLoaded={catalogLoaded}
              secretaries={secretaries}
              channelGroups={channelGroups}
              onChangeGroupRole={handleChangeGroupRole}
              onRefresh={() => Promise.all([loadDetail(), onRefreshAll()]).then(() => undefined)}
              onOpenChannelTab={onOpenChannelTab}
              onNavigateSection={onNavigateSection}
              onDeleted={onDeleted}
              onStatus={onStatus}
            />
          </ConfigSubTabPanel>
        </div>
      </div>

      <PageSaveBar
        dirty={anyDirty}
        saving={savingAll}
        canSave={!avatarBusy}
        dirtySections={dirtySections}
        validationIssues={validationIssues}
        onSwitchTab={(tabId) => {
          const nextTab = tabId as DetailSubTab;
          const target = validationIssues.find((issue) => issue.tabId === nextTab) ?? validationIssues[0];
          pendingIssueFocusRef.current = target?.fieldId ?? null;
          setSubTab(nextTab);
          setIssueFocusSeq((n) => n + 1);
        }}
        errorText={saveError || undefined}
        changeToken={pageDraft.changeToken}
        onSave={async () => {
          await handleSaveAll();
        }}
        onReset={handleResetAll}
      />

      <DirtyNavigationDialog
        open={dirtyChatOpen}
        title={t("written.sec.dirtyOpenChat.title", "尚未保存秘书配置")}
        text={t(
          "written.sec.dirtyOpenChat.text",
          "当前秘书有尚未保存的配置修改。是否先保存再前往私聊？",
        )}
        saveAndGoLabel={t("written.sec.dirtyOpenChat.saveAndGo", "保存并去私聊")}
        saving={dirtyChatSaving}
        onCancel={() => setDirtyChatOpen(false)}
        onLeaveWithoutSaving={() => {
          setDirtyChatOpen(false);
          onNavigateSection({ section: "chat", secretaryId });
        }}
        onSaveAndGo={async () => {
          if (dirtyChatSaving) return;
          setDirtyChatSaving(true);
          const goChat = () => onNavigateSection({ section: "chat", secretaryId });
          pendingAfterSaveRef.current = goChat;
          try {
            const outcome = await handleSaveAll();
            setDirtyChatOpen(false);
            if (outcome === "saved") {
              pendingAfterSaveRef.current = null;
              goChat();
            } else if (outcome !== "confirm-reassign") {
              pendingAfterSaveRef.current = null;
            }
          } finally {
            setDirtyChatSaving(false);
          }
        }}
      />

      <ConfirmDialog
        open={confirmReassignSave}
        title={t("written.sec.cardGroups.reassignWarnTitle", "保存将改派项目组负责秘书")}
        text={t(
          "written.sec.cardGroups.reassignDialogText",
          "以下项目组当前由其他秘书负责：{names}。确认后将一并保存本页全部修改并改派给「{target}」。",
          {
            names: reassigningGroups
              .map((g) => (locale.startsWith("en") ? `"${g.name}"` : `「${g.name}」`))
              .join(locale.startsWith("en") ? ", " : "、"),
            target: secretaryDisplayName,
          },
        )}
        confirmLabel={t("written.sec.cardGroups.confirmReassign", "确认改派并保存")}
        cancelLabel={t("written.action.cancel", "取消")}
        busy={savingAll}
        onConfirm={() => {
          void performSaveAll().then((ok) => {
            const next = pendingAfterSaveRef.current;
            pendingAfterSaveRef.current = null;
            if (ok) next?.();
          });
        }}
        onCancel={() => {
          if (!savingAll) {
            setConfirmReassignSave(false);
            pendingAfterSaveRef.current = null;
          }
        }}
      />

      <ConfirmDialog
        open={confirmSetChief}
        title={t("written.sec.chief.confirmTitle", "将「{name}」设为唯一秘书长？", {
          name: secretaryDisplayName,
        })}
        text={
          currentChief
            ? t(
                "written.sec.chief.confirmText",
                "全应用仅设 1 位秘书长。移交后，「{name}」将拥有本应用全部管理权限（含全部 6 个权限域、管理其他秘书与自管理）；原秘书长「{prev}」将立即降级为普通秘书（仅管理自身与名下项目组），其队列中未执行的全局待审提案批准时将按新身份重新校验。",
                { name: secretaryDisplayName, prev: currentChief.name },
              )
            : t(
                "written.sec.chief.confirmTextNoPrev",
                "移交后，「{name}」将作为唯一秘书长拥有本应用全部管理权限（含全部 6 个权限域、管理其他秘书与自管理），其余秘书仅限管理自身设定与名下项目组。",
                { name: secretaryDisplayName },
              )
        }
        confirmLabel={t("written.sec.chief.confirmOk", "确认移交秘书长")}
        cancelLabel={t("written.action.cancel", "取消")}
        busy={chiefBusy}
        onConfirm={() => void handleConfirmSetChief()}
        onCancel={() => {
          if (!chiefBusy) setConfirmSetChief(false);
        }}
      />
      <SeatQuickReplaceDialog
        open={quickReplaceOpen}
        kind="secretary-template"
        targetId={secretaryId}
        targetName={secretaryDisplayName}
        localIdentityOptions={richIdentityOptions}
        onClose={() => setQuickReplaceOpen(false)}
        onApplied={async () => {
          await Promise.all([loadDetail(), onRefreshAll()]);
        }}
      />
    </>
  );
}
