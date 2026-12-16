import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AiContextIndicator,
  Button,
  CardSaveBar,
  ConfirmDialog,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  DetailBar,
  EmptyState,
  Field,
  MarketCategoryList,
  SaveBoundaryPill,
  StatusBadge,
  targetLabel,
  UserTagEditor,
  focusFormField,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  type ActionMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  formatMarketIdentityHintSummary,
  formatRecommendedGovernanceSummary,
  inspectSecretarySetup,
} from "./pending-setup.js";
import { AvatarPickerField } from "./AvatarPickerField.js";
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
import {
  isWideningApprovalMode,
  resolveSecretaryApprovalMode,
  resolveSecretaryDispatchOnly,
  SecretaryApprovalModeField,
  SecretaryDispatchOnlyField,
  SecretaryPatrolIntervalField,
} from "./SecretaryApprovalModeField.js";
import { SecretaryBindingsSections } from "./SecretaryBindingsSections.js";
import { SecretaryPermissionsField, secretaryPermissionsEqual } from "./SecretaryPermissionsField.js";
import { isSecretaryNotFoundError } from "./written-errors.js";
import {
  AvatarBadge,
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
  Icon,
  labelForSecretaryState,
  resolveSecretaryAvatar,
  resolveSecretaryPermissions,
  secretaryDisplayName as formatSecretaryDisplayName,
  toneForSecretaryState,
  type ChannelPluginGroup,
  type GroupFallbackMode,
  type GroupSummary,
  type MainSectionNavPayload,
  type SecretaryApprovalMode,
  type SecretaryPermissions,
  type SecretaryStateResponse,
  type SecretarySummary,
  type StandardIdentityItem,
} from "./types.js";

type DetailSubTab = "basic" | "persona" | "bindings";
type BasicField =
  | "name"
  | "avatar"
  | "bio"
  | "identity"
  | "enabled"
  | "dispatchOnly"
  | "autoEscalateIdle"
  | "autoStart"
  | "patrolIntervalMinutes"
  | "sessionRotation"
  | "fallbackIdentities"
  | "fallback";

const DEFAULT_SECRETARY_ROTATION_MB = 20;

function fallbackChainKey(ids?: readonly string[]): string {
  return Array.isArray(ids) && ids.length > 0 ? ids.join("\0") : "";
}

function fallbackPolicyKey(maxWaitHours: string, mode: GroupFallbackMode): string {
  return `${mode}:${maxWaitHours.trim()}`;
}

function serverFallbackPolicyKey(cfg: SecretaryStateResponse["config"]): string {
  const resolved = resolveFallbackDraftValues(cfg.fallback);
  return fallbackPolicyKey(resolved.maxWaitHours, resolved.mode);
}

function resolveServerRotationMb(cfg: SecretaryStateResponse["config"]): number {
  const raw = cfg.sessionRotation?.maxFileSizeMb;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : DEFAULT_SECRETARY_ROTATION_MB;
}

function rotationKey(enabled: boolean, mbInput: string): string {
  return enabled ? `on:${mbInput.trim()}` : "off";
}

function serverRotationKey(cfg: SecretaryStateResponse["config"]): string {
  const mb = resolveServerRotationMb(cfg);
  return mb > 0 ? `on:${mb}` : "off";
}

export interface SecretaryDetailEditorProps {
  secretaryId: string;
  groups: GroupSummary[];
  secretaries: SecretarySummary[];
  identities: StandardIdentityItem[];
  channelGroups: ChannelPluginGroup[];
  refreshSignal: number;
  justCreated?: boolean;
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
  onLoaded: (next: SecretaryStateResponse, opts: { hydrate?: boolean; preserveDirty?: boolean }) => void;
  onDeleted: (secretaryId: string) => void;
}) {
  const { bridge, secretaryId, refreshSignal, onHydrateReset, onLoaded, onDeleted } = params;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const loadSeqRef = useRef(0);
  const deletedReportedRef = useRef<string | null>(null);
  const onHydrateResetRef = useRef(onHydrateReset);
  onHydrateResetRef.current = onHydrateReset;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;

  const loadDetail = useCallback(
    async (opts: { hydrate?: boolean; preserveDirty?: boolean } = {}) => {
      if (!bridge) return;
      const seq = ++loadSeqRef.current;
      if (opts.hydrate) setLoading(true);
      try {
        const next = await bridge.invoke<SecretaryStateResponse>("secretary.get", { secretaryId, limit: 1 });
        if (seq !== loadSeqRef.current) return;
        setLoadError("");
        onLoadedRef.current(next, opts);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        if (isSecretaryNotFoundError(err)) {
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
      }
    },
    [bridge, secretaryId],
  );

  const loadDetailRef = useRef(loadDetail);
  loadDetailRef.current = loadDetail;
  const lastRefreshSignal = useRef(refreshSignal);

  useEffect(() => {
    deletedReportedRef.current = null;
    onHydrateResetRef.current();
    void loadDetailRef.current({ hydrate: true });
  }, [secretaryId, bridge]);

  useEffect(() => {
    if (lastRefreshSignal.current === refreshSignal) return;
    lastRefreshSignal.current = refreshSignal;
    void loadDetailRef.current();
  }, [refreshSignal]);

  return { loading, loadError, loadDetail };
}

export function SecretaryDetailEditor({
  secretaryId,
  groups,
  secretaries,
  identities,
  channelGroups,
  refreshSignal,
  justCreated = false,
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

  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [bio, setBio] = useState("");
  const [userTags, setUserTags] = useState<string[]>([]);
  const [identity, setIdentity] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [dispatchOnly, setDispatchOnly] = useState(true);
  const [autoEscalateIdle, setAutoEscalateIdle] = useState(true);
  const [autoStart, setAutoStart] = useState(false);
  const [patrolIntervalMinutes, setPatrolIntervalMinutes] = useState(0);
  const [rotationEnabled, setRotationEnabled] = useState(true);
  const [rotationMbInput, setRotationMbInput] = useState(String(DEFAULT_SECRETARY_ROTATION_MB));
  const [fallbackIdentities, setFallbackIdentities] = useState<string[]>([]);
  const [fallbackMaxWaitHours, setFallbackMaxWaitHours] = useState("10");
  const [fallbackMode, setFallbackMode] = useState<GroupFallbackMode>("prompt");
  const lastNonZeroRotationMbRef = useRef(DEFAULT_SECRETARY_ROTATION_MB);
  const identityFieldRef = useRef<HTMLDivElement | null>(null);
  const [savingBasic, setSavingBasic] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [basicSubmitAttempted, setBasicSubmitAttempted] = useState(false);
  const toast = usePaperToast();

  const [permissions, setPermissions] = useState<SecretaryPermissions>(() => ({ ...DEFAULT_SECRETARY_PERMISSIONS }));
  const [approvalMode, setApprovalMode] = useState<SecretaryApprovalMode>("manual");
  const [savingPermissions, setSavingPermissions] = useState(false);

  const [soul, setSoul] = useState("");
  const [memory, setMemory] = useState("");
  const [savingSoul, setSavingSoul] = useState(false);
  const [savingMemory, setSavingMemory] = useState(false);
  const [groupsDirty, setGroupsDirty] = useState(false);
  const [headerBusy, setHeaderBusy] = useState<string | null>(null);
  const [confirmSetChief, setConfirmSetChief] = useState(false);
  const [chiefBusy, setChiefBusy] = useState(false);

  const basicTouchedRef = useRef<Set<BasicField>>(new Set());
  const basicValuesRef = useRef({
    name: "",
    avatar: "",
    bio: "",
    identity: "",
    enabled: false,
    dispatchOnly: true,
    autoEscalateIdle: true,
    autoStart: false,
    patrolIntervalMinutes: 0,
    sessionRotation: `on:${DEFAULT_SECRETARY_ROTATION_MB}`,
    fallbackIdentities: "",
    fallback: "prompt:10",
  });
  basicValuesRef.current = {
    name,
    avatar,
    bio,
    identity,
    enabled,
    dispatchOnly,
    autoEscalateIdle,
    autoStart,
    patrolIntervalMinutes,
    sessionRotation: rotationKey(rotationEnabled, rotationMbInput),
    fallbackIdentities: fallbackChainKey(fallbackIdentities),
    fallback: fallbackPolicyKey(fallbackMaxWaitHours, fallbackMode),
  };
  const permissionsDirtyRef = useRef(false);
  const soulDirtyRef = useRef(false);
  const memoryDirtyRef = useRef(false);
  const soulValRef = useRef("");
  const memoryValRef = useRef("");
  soulValRef.current = soul;
  memoryValRef.current = memory;

  const hydratedIdRef = useRef<string | null>(null);

  const syncBasicFromConfig = useCallback((cfg: SecretaryStateResponse["config"], resetTouched: boolean) => {
    if (resetTouched) basicTouchedRef.current.clear();
    const touched = basicTouchedRef.current;
    if (resetTouched || !touched.has("name")) setName(cfg.name ?? "秘书");
    if (resetTouched || !touched.has("avatar")) setAvatar(cfg.avatar ?? "");
    if (resetTouched || !touched.has("bio")) setBio(cfg.bio ?? "");
    if (resetTouched || !touched.has("identity")) setIdentity(encodeSecretaryIdentityKey(cfg));
    if (resetTouched || !touched.has("enabled")) setEnabled(Boolean(cfg.enabled));
    if (resetTouched || !touched.has("dispatchOnly")) setDispatchOnly(resolveSecretaryDispatchOnly(cfg));
    if (resetTouched || !touched.has("autoEscalateIdle")) setAutoEscalateIdle(cfg.autoEscalateIdle !== false);
    if (resetTouched || !touched.has("autoStart")) setAutoStart(Boolean(cfg.autoStart));
    if (resetTouched || !touched.has("patrolIntervalMinutes")) setPatrolIntervalMinutes(cfg.patrolIntervalMinutes ?? 0);
    if (resetTouched || !touched.has("sessionRotation")) {
      const mb = resolveServerRotationMb(cfg);
      if (mb > 0) {
        lastNonZeroRotationMbRef.current = mb;
        setRotationEnabled(true);
        setRotationMbInput(String(mb));
      } else {
        setRotationEnabled(false);
        if (resetTouched) {
          lastNonZeroRotationMbRef.current = DEFAULT_SECRETARY_ROTATION_MB;
          setRotationMbInput(String(DEFAULT_SECRETARY_ROTATION_MB));
        }
      }
    }
    if (resetTouched || !touched.has("fallbackIdentities")) {
      setFallbackIdentities(Array.isArray(cfg.fallbackIdentities) ? [...cfg.fallbackIdentities] : []);
    }
    if (resetTouched || !touched.has("fallback")) {
      const fb = resolveFallbackDraftValues(cfg.fallback);
      setFallbackMaxWaitHours(fb.maxWaitHours);
      setFallbackMode(fb.mode);
    }
  }, []);

  const { loading, loadError, loadDetail } = useSecretaryDetailLoader({
    bridge,
    secretaryId,
    refreshSignal,
    onHydrateReset: () => {
      hydratedIdRef.current = null;
      setSubTab("basic");
      setGroupsDirty(false);
    },
    onLoaded: (next, opts) => {
      setState(next);
      const sameSecretary = hydratedIdRef.current === secretaryId;
      if (opts.hydrate || !sameSecretary) {
        const keepDirty = Boolean(opts.preserveDirty && sameSecretary);
        hydratedIdRef.current = secretaryId;
        syncBasicFromConfig(next.config, !keepDirty);
        if (!keepDirty) setBasicSubmitAttempted(false);
        if (!keepDirty || !permissionsDirtyRef.current) {
          setPermissions(resolveSecretaryPermissions(next.config));
          setApprovalMode(resolveSecretaryApprovalMode(next.config));
        }
        setUserTags(next.userTags ? [...next.userTags] : []);
        if (!keepDirty || !soulDirtyRef.current) {
          soulDirtyRef.current = false;
          setSoul(next.soul ?? "");
        }
        if (!keepDirty || !memoryDirtyRef.current) {
          memoryDirtyRef.current = false;
          setMemory(next.memory ?? "");
        }
      } else {
        syncBasicFromConfig(next.config, false);
        if (!permissionsDirtyRef.current) {
          setPermissions(resolveSecretaryPermissions(next.config));
          setApprovalMode(resolveSecretaryApprovalMode(next.config));
        }
        setUserTags(next.userTags ? [...next.userTags] : []);
        if (!soulDirtyRef.current) setSoul(next.soul ?? "");
        if (!memoryDirtyRef.current) setMemory(next.memory ?? "");
      }
    },
    onDeleted,
  });

  useUiEvent("hikoo.as-ai-has-written.quota.changed", () => {
    void loadDetail();
  });

  const isHydrated = Boolean(state && hydratedIdRef.current === secretaryId);
  const basicDirty = useMemo(() => {
    if (!state || !isHydrated) return false;
    const cfg = state.config;
    return (
      name !== (cfg.name ?? "秘书") ||
      avatar !== (cfg.avatar ?? "") ||
      bio !== (cfg.bio ?? "") ||
      identity !== encodeSecretaryIdentityKey(cfg) ||
      enabled !== Boolean(cfg.enabled) ||
      dispatchOnly !== resolveSecretaryDispatchOnly(cfg) ||
      autoEscalateIdle !== (cfg.autoEscalateIdle !== false) ||
      autoStart !== Boolean(cfg.autoStart) ||
      patrolIntervalMinutes !== (cfg.patrolIntervalMinutes ?? 0) ||
      rotationKey(rotationEnabled, rotationMbInput) !== serverRotationKey(cfg) ||
      fallbackChainKey(fallbackIdentities) !== fallbackChainKey(cfg.fallbackIdentities) ||
      fallbackPolicyKey(fallbackMaxWaitHours, fallbackMode) !== serverFallbackPolicyKey(cfg)
    );
  }, [
    state,
    isHydrated,
    name,
    avatar,
    bio,
    identity,
    enabled,
    dispatchOnly,
    autoEscalateIdle,
    autoStart,
    patrolIntervalMinutes,
    rotationEnabled,
    rotationMbInput,
    fallbackIdentities,
    fallbackMaxWaitHours,
    fallbackMode,
  ]);
  const permissionsDirty = useMemo(() => {
    if (!state || !isHydrated) return false;
    const cfg = state.config;
    return (
      approvalMode !== resolveSecretaryApprovalMode(cfg) ||
      !secretaryPermissionsEqual(permissions, resolveSecretaryPermissions(cfg))
    );
  }, [state, isHydrated, approvalMode, permissions]);
  const soulDirty = isHydrated && soul !== (state?.soul ?? "");
  const memoryDirty = isHydrated && memory !== (state?.memory ?? "");
  permissionsDirtyRef.current = permissionsDirty;
  soulDirtyRef.current = soulDirty;
  memoryDirtyRef.current = memoryDirty;

  const dirtyLabels = useMemo(() => {
    const labels: string[] = [];
    if (basicDirty) labels.push(t("written.sec.cardBasic.title", "基础信息与运行"));
    if (permissionsDirty) labels.push(t("written.sec.cardPerms.title", "授权权限与审批"));
    if (soulDirty) labels.push("SOUL.md");
    if (memoryDirty) labels.push("MEMORY.md");
    if (groupsDirty) labels.push("负责项目组");
    return labels;
  }, [locale, basicDirty, permissionsDirty, soulDirty, memoryDirty, groupsDirty]);

  useEffect(() => {
    onDirtyChange?.(dirtyLabels.length > 0, dirtyLabels);
  }, [dirtyLabels, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false, []), [onDirtyChange]);

  const subTabItems = useMemo(
    () => [
      { id: "basic" as const, label: t("written.sec.subtabBasic", "基础与权限"), dirty: basicDirty || permissionsDirty },
      { id: "persona" as const, label: t("written.sec.subtabPersona", "人格与记忆"), dirty: soulDirty || memoryDirty },
      { id: "bindings" as const, label: t("written.sec.subtabBindings", "关联与高级"), dirty: groupsDirty },
    ],
    [locale, basicDirty, permissionsDirty, soulDirty, memoryDirty, groupsDirty],
  );

  const matchedIdentity = useMemo(
    () => (identity ? identities.find((item) => item.id === identity) ?? null : null),
    [identities, identity],
  );

  const { quotaMap, adapterCapabilities, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const persistedIdentityKey = encodeSecretaryIdentityKey(state?.config);
  const { options: richIdentityOptions, incompatibleCurrentKeys } = useMemo(
    () => toInteractiveIdentityOptions(identities, quotaMap, adapterCapabilities, persistedIdentityKey),
    [identities, quotaMap, adapterCapabilities, persistedIdentityKey],
  );
  const isBoundDispatchOnly = Boolean(identity && incompatibleCurrentKeys.has(identity));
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
    state?.config && identity === persistedIdentityKey ? state.config.fallbackOrigin : undefined;

  const markBasicField = <K extends BasicField>(
    field: K,
    nextValue: (typeof basicValuesRef.current)[K],
    serverValue: (typeof basicValuesRef.current)[K],
  ) => {
    if (nextValue === serverValue) basicTouchedRef.current.delete(field);
    else basicTouchedRef.current.add(field);
  };

  const handleSaveBasic = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!bridge || savingBasic || avatarBusy) return;
    setBasicSubmitAttempted(true);
    const cfg = state?.config;
    const touched = basicTouchedRef.current;
    const include = (field: BasicField) => !cfg || touched.has(field);
    const trimmedName = name.trim() || matchedIdentity?.name.trim() || "";
    if (include("name") && !trimmedName) {
      toast.push({ tone: "error", text: t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。") });
      focusFormField("sec-edit-name");
      return;
    }
    const decoded = decodeSecretaryIdentityKey(identity);
    const saveSetup = inspectSecretarySetup(
      {
        identity: decoded.identity,
        harness: decoded.harness,
        pendingSetup: identity === persistedIdentityKey ? state?.pendingSetup : undefined,
      },
      identities,
    );
    if ((include("enabled") || include("identity")) && enabled && saveSetup.pending) {
      toast.push({
        tone: "error",
        text:
          saveSetup.reason === "unbound"
            ? t("written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。")
            : saveSetup.reason === "missing-harness"
              ? t(
                  "written.sec.err.identityHarnessMissing",
                  "当前所选身份绑定的 AI 引擎已失效或未登记，请先前往「命途」重新绑定引擎或改选已就绪身份后再启用秘书。",
                )
              : t(
                  "written.sec.err.identityPendingSetup",
                  "当前所选身份尚未在「命途」配置 AI 引擎（待配置），请先前往「命途」配齐引擎或改选已就绪身份后再启用秘书。",
                ),
      });
      focusFormField(identityFieldRef.current);
      return;
    }
    const submittedName = name;
    const submittedAvatar = avatar;
    const submittedBio = bio;
    const trimmedAvatar = submittedAvatar.trim();
    const trimmedBio = submittedBio.trim();
    const payload: Record<string, unknown> = { secretaryId };
    const submitted: Partial<typeof basicValuesRef.current> = {};
    if (include("name")) {
      payload.name = trimmedName;
      submitted.name = submittedName;
    }
    if (include("avatar")) {
      payload.avatar = trimmedAvatar || null;
      submitted.avatar = submittedAvatar;
    }
    if (include("bio")) {
      payload.bio = trimmedBio || null;
      submitted.bio = submittedBio;
    }
    if (include("identity")) {
      payload.identity = decoded.identity;
      payload.harness = decoded.harness;
      submitted.identity = identity;
    }
    if (include("enabled")) {
      payload.enabled = enabled;
      submitted.enabled = enabled;
    }
    if (include("dispatchOnly")) {
      payload.dispatchOnly = dispatchOnly;
      submitted.dispatchOnly = dispatchOnly;
    }
    if (include("autoEscalateIdle")) {
      payload.autoEscalateIdle = autoEscalateIdle;
      submitted.autoEscalateIdle = autoEscalateIdle;
    }
    if (include("autoStart")) {
      payload.autoStart = autoStart;
      submitted.autoStart = autoStart;
    }
    if (include("patrolIntervalMinutes")) {
      payload.patrolIntervalMinutes = patrolIntervalMinutes;
      submitted.patrolIntervalMinutes = patrolIntervalMinutes;
    }
    if (include("sessionRotation")) {
      if (!rotationEnabled) {
        payload.sessionRotation = { maxFileSizeMb: 0 };
        submitted.sessionRotation = "off";
      } else {
        const rawMb = rotationMbInput.trim();
        const parsedMb = Number.parseInt(rawMb, 10);
        if (!/^\d+$/.test(rawMb) || !Number.isSafeInteger(parsedMb) || parsedMb < 1 || parsedMb > 1024) {
          toast.push({
            tone: "error",
            text: t("written.sec.err.sessionRotateMb", "单次会话记录上限需为 1～1024 的整数（如需关闭请取消勾选开关）。"),
          });
          focusFormField("sec-edit-rotate-mb");
          return;
        }
        lastNonZeroRotationMbRef.current = parsedMb;
        payload.sessionRotation = { maxFileSizeMb: parsedMb };
        submitted.sessionRotation = `on:${parsedMb}`;
      }
    }
    if (include("fallback")) {
      const parsedFallback = parseGroupFallbackInput(fallbackMaxWaitHours, fallbackMode);
      if (!parsedFallback.ok) {
        toast.push({
          tone: "error",
          text: t(
            "written.fallback.err.maxWaitHours",
            "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
          ),
        });
        focusFormField(`sec-detail-${secretaryId}-fallback-hours`);
        return;
      }
      payload.fallback = parsedFallback.config;
      submitted.fallback = fallbackPolicyKey(fallbackMaxWaitHours, fallbackMode);
    }
    if (include("fallbackIdentities") || include("identity")) {
      const primaryId = resolvePrimaryIdentityId({
        identityRef: identity,
        fallbackOrigin: effectiveFallbackOrigin,
      });
      const fbCheck = validateMemberFallbackIdentities(
        fallbackIdentities,
        primaryId,
        knownNamedIdentityIds,
        dispatchOnlyNamedIds,
      );
      if (!fbCheck.ok) {
        if (fbCheck.code === "FALLBACK_SELF_IDENTITY") {
          toast.push({
            tone: "error",
            text: t("written.fallback.err.secSelfIdentity", "秘书的备选身份链不能包含自身主身份。"),
          });
          return;
        }
        if (fbCheck.code === "FALLBACK_DISPATCH_ONLY") {
          toast.push({
            tone: "error",
            text: t("written.fallback.err.secDispatchOnly", "备选身份「{id}」仅支持群聊派发，不可用于秘书，请移除后重试。", {
              id: fbCheck.identityId ?? "",
            }),
          });
          return;
        }
        if (fbCheck.code === "FALLBACK_INVALID_ID") {
          toast.push({
            tone: "error",
            text: t("written.fallback.err.secInvalidId", "备选身份 ID「{id}」格式无效，请移除后重试。", {
              id: fbCheck.identityId ?? "",
            }),
          });
          return;
        }
        toast.push({
          tone: "error",
          text: t("written.fallback.err.secLimitExceeded", "秘书的备选身份最多可配置 8 项。"),
        });
        return;
      }
      if (include("fallbackIdentities")) {
        payload.fallbackIdentities = fbCheck.ids;
        submitted.fallbackIdentities = fallbackChainKey(fallbackIdentities);
      }
    }

    setSavingBasic(true);
    try {
      if (Object.keys(payload).length > 1) {
        await bridge.invoke("secretary.configure", payload);
        if (Object.hasOwn(submitted, "name")) setName((cur) => (cur === submittedName ? trimmedName : cur));
        if (Object.hasOwn(submitted, "avatar")) setAvatar((cur) => (cur === submittedAvatar ? trimmedAvatar : cur));
        if (Object.hasOwn(submitted, "bio")) setBio((cur) => (cur === submittedBio ? trimmedBio : cur));
        for (const field of Object.keys(submitted) as BasicField[]) {
          if (basicValuesRef.current[field] === submitted[field]) {
            basicTouchedRef.current.delete(field);
          }
        }
      }
      await Promise.all([loadDetail(), onRefreshAll()]);
      setBasicSubmitAttempted(false);
      const savedMsg = t("written.sec.cardBasic.saved", "基础信息与运行配置已保存。");
      toast.push({ tone: "ok", text: savedMsg, sound: "knock" });
      onStatus(savedMsg);
    } catch (err) {
      const msg = formatVortexError(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSavingBasic(false);
    }
  };

  const handleSavePermissions = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!bridge || savingPermissions) return;
    setSavingPermissions(true);
    try {
      const prevMode = state ? resolveSecretaryApprovalMode(state.config) : "manual";
      const widenedWithPending =
        isWideningApprovalMode(prevMode, approvalMode) && (state?.pendingApprovals ?? 0) > 0;
      await bridge.invoke("secretary.configure", {
        secretaryId,
        permissions,
        approvalMode,
        autonomousGroupControl: approvalMode === "auto-all",
      });
      permissionsDirtyRef.current = false;
      await Promise.all([loadDetail(), onRefreshAll()]);
      const savedMsg = widenedWithPending
        ? t(
            "written.sec.cardPerms.savedWidened",
            "授权权限与审批设置已保存（调宽审批模式仅对后续新提案生效，队列中历史草稿仍需手动确认）。",
          )
        : t("written.sec.cardPerms.saved", "授权权限与审批设置已保存。");
      toast.push({ tone: "ok", text: savedMsg, sound: "knock" });
      onStatus(savedMsg);
    } catch (err) {
      const msg = formatVortexError(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSavingPermissions(false);
    }
  };

  const handleSaveSoul = async () => {
    if (!bridge || savingSoul) return;
    if (!soulDirty) {
      toast.push({ tone: "info", text: "SOUL.md 当前无未保存改动。" });
      return;
    }
    const savedSoul = soul;
    setSavingSoul(true);
    try {
      await bridge.invoke("secretary.configure", { secretaryId, soul: savedSoul });
      if (soulValRef.current === savedSoul) soulDirtyRef.current = false;
      await Promise.all([loadDetail(), onRefreshAll()]);
      const msg = "SOUL.md 已保存（下次新会话按新人格启动；若会话正在运行将自动重置）。";
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus(msg);
    } catch (err) {
      const msg = formatVortexError(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSavingSoul(false);
    }
  };

  const handleSaveMemory = async () => {
    if (!bridge || savingMemory) return;
    if (!memoryDirty) {
      toast.push({ tone: "info", text: "MEMORY.md 当前无未保存改动。" });
      return;
    }
    const savedMemory = memory;
    setSavingMemory(true);
    try {
      await bridge.invoke("secretary.configure", { secretaryId, memory: savedMemory });
      if (memoryValRef.current === savedMemory) memoryDirtyRef.current = false;
      await Promise.all([loadDetail(), onRefreshAll()]);
      const msg = "MEMORY.md 已保存（立即生效，不打断当前活会话）。";
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus(msg);
    } catch (err) {
      const msg = formatVortexError(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSavingMemory(false);
    }
  };

  const handleHeaderAction = async (action: "start" | "stop" | "refresh") => {
    if (!bridge || headerBusy) return;
    setHeaderBusy(action);
    try {
      if (action === "refresh") {
        await Promise.all([loadDetail({ hydrate: true, preserveDirty: true }), onRefreshAll()]);
      } else if (action === "start") {
        await bridge.invoke("secretary.session.start", { secretaryId });
        await Promise.all([loadDetail(), onRefreshAll()]);
        onStatus("秘书会话已启动。");
      } else {
        await bridge.invoke("secretary.session.stop", { secretaryId });
        await Promise.all([loadDetail(), onRefreshAll()]);
        onStatus("秘书会话已停止。");
      }
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setHeaderBusy(null);
    }
  };

  const handleSaveUserTags = async (next: string[]) => {
    if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
    const saved = await bridge.invoke<string[]>("secretary.setUserTags", {
      secretaryId,
      tags: next,
    });
    const list = Array.isArray(saved) ? saved : next;
    setUserTags(list);
    await onRefreshAll();
    onStatus("已更新秘书「我的标签」（即时生效，仅本机生效）。");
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
          title={loading ? "正在加载秘书配置…" : "未能读取秘书配置"}
          text={loadError || "正在读取 Soul、记忆与渠道绑定信息。"}
        />
      </div>
    );
  }

  const { config, session } = state;
  const isChief = Boolean(state.isChief);
  const currentChief = secretaries.find((s) => s.isChief && s.id !== secretaryId);
  const secretaryDisplayName = formatSecretaryDisplayName(config, identities);
  const decodedDraftIdentity = decodeSecretaryIdentityKey(identity);
  const draftNamePreview = name.includes("{identity}")
    ? formatSecretaryDisplayName(
        { id: secretaryId, name, identity: decodedDraftIdentity.identity ?? undefined, harness: decodedDraftIdentity.harness ?? undefined },
        matchedIdentity?.name ?? identities,
      )
    : "";
  const marketProvenance = state.market ?? config["x-hikoo-market"];
  const marketCategories = state.marketCategories ?? marketProvenance?.marketCategories ?? [];
  const running = ["idle", "running", "starting", "unknown"].includes(session.state);
  const savedSetup = inspectSecretarySetup(
    { identity: config.identity, harness: config.harness, pendingSetup: state.pendingSetup },
    identities,
  );
  const draftSetup = inspectSecretarySetup(
    {
      identity: decodedDraftIdentity.identity,
      harness: decodedDraftIdentity.harness,
      pendingSetup: identity === persistedIdentityKey ? state.pendingSetup : undefined,
    },
    identities,
  );
  const identityHintSummary = formatMarketIdentityHintSummary(config.identityHint, undefined, targetLabel);
  const govHintSummary = formatRecommendedGovernanceSummary(config.recommendedGovernance);
  const tone = savedSetup.pending
    ? "waiting"
    : config.enabled
      ? toneForSecretaryState(session.state, session.busy)
      : "idle";
  const stateLabel = savedSetup.pending
    ? t("written.sec.statusPending", "待配置")
    : config.enabled
      ? labelForSecretaryState(session.state, session.busy)
      : t("written.sec.statusNotEnabled", "未启用");
  const openIdentityInPath = (identityId: string) => {
    if (!bridge || !identityId.trim()) return;
    void bridge
      .invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai", itemId: identityId.trim() })
      .catch(() => {
        toast.push({
          tone: "info",
          text: t("written.pendingSetup.openPathFallback", "请前往左侧「命途」为该身份配置 AI 引擎。"),
        });
      });
  };
  const fallbackStatus = state.fallbackStatus;
  const fallbackOriginLabel = fallbackOriginDisplayLabel(fallbackStatus);

  const applyIdentityChange = (nextVal: string) => {
    markBasicField("identity", nextVal, encodeSecretaryIdentityKey(config));
    setIdentity(nextVal);
    const nextOrigin = nextVal === persistedIdentityKey ? config.fallbackOrigin : undefined;
    const nextPrimary = resolvePrimaryIdentityId({ identityRef: nextVal, fallbackOrigin: nextOrigin });
    const nextChain = normalizeFallbackIdentities(fallbackIdentities, nextPrimary);
    if (fallbackChainKey(nextChain) !== fallbackChainKey(fallbackIdentities)) {
      markBasicField("fallbackIdentities", fallbackChainKey(nextChain), fallbackChainKey(config.fallbackIdentities));
      setFallbackIdentities(nextChain);
    }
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
          <AvatarBadge
            src={resolveSecretaryAvatar(config, identities)}
            name={secretaryDisplayName}
            tone="gold"
          />
        }
        title={secretaryDisplayName}
        subtitle={
          matchedIdentity
            ? [matchedIdentity.name, matchedIdentity.model].filter(Boolean).join(" · ")
            : config.identity || config.harness || "未绑定身份"
        }
        actions={
          <>
            <Button size="small" variant="primary" onClick={() => onNavigateSection({ section: "chat", secretaryId })}>
              <Icon name="send" /><span>{t("written.sec.openChat", "去私聊")}</span>
            </Button>
            {config.enabled && (
              <Button
                size="small"
                variant="quiet"
                busy={headerBusy === (running ? "stop" : "start")}
                onClick={() => void handleHeaderAction(running ? "stop" : "start")}
              >
                {running ? t("written.action.stop", "停止") : t("written.action.start", "启动")}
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
                <span className="written-pending-banner-pill">{t("written.pendingSetup.badge", "待配置")}</span>
                <span>
                  {savedSetup.reason === "pending-identity"
                    ? t(
                        "written.sec.pendingBannerIdentity",
                        "当前绑定的身份「{name}」尚未配置 AI 引擎（待配置）。请先前往「命途」为该身份绑定引擎，或在下方改选已就绪身份后再启用秘书。",
                        { name: savedSetup.matchedIdentity?.name || savedSetup.identityId || "" },
                      )
                    : savedSetup.reason === "missing-harness" && savedSetup.identityId
                      ? t(
                          "written.sec.pendingBannerMissingHarness",
                          "当前绑定的身份「{name}」所指向的 AI 引擎已失效或未登记。请先前往「命途」重新绑定引擎，或在下方改选已就绪身份后再启用秘书。",
                          { name: savedSetup.matchedIdentity?.name || savedSetup.identityId },
                        )
                      : t(
                          "written.sec.pendingBannerUnbound",
                          "该秘书尚未绑定可用的本机身份或引擎（待配置）。请先在「基础信息与运行」中绑定已就绪身份后再启用。",
                        )}
                </span>
              </div>
              <div className="written-pending-banner-actions">
                {bridge &&
                  (savedSetup.reason === "pending-identity" || savedSetup.reason === "missing-harness") &&
                  savedSetup.identityId && (
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => openIdentityInPath(savedSetup.identityId!)}
                  >
                    {t("written.pendingSetup.openInPathShort", "前往命途配置身份")}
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
            busy={Boolean(session.busy) || headerBusy !== null || savingBasic}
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
                  badge={<SaveBoundaryPill state={basicDirty ? "dirty" : "active"} />}
                  subtitle={t("written.sec.cardBasic.sub", "包含绑定身份、名称、头像、简介、巡检频率与运行开关，点击底部按钮统一保存。")}
                  ariaLabel={t("written.sec.cardBasic.title", "基础信息与运行")}
                  footHint={
                    basicDirty
                      ? t("written.sec.cardBasic.footDirty", "本区有未保存改动，保存不影响下方权限草稿、人格记忆与项目组配置。")
                      : t("written.sec.cardBasic.footClean", "当前基础与运行配置已是最新已保存状态。")
                  }
                  footActions={
                    <CardSaveBar
                      dirty={basicDirty}
                      saving={savingBasic}
                      canSave={!avatarBusy}
                      saveLabel={t("written.sec.cardBasic.save", "保存基础信息")}
                      changeToken={`${name}|${avatar}|${bio}|${identity}|${enabled}|${dispatchOnly}|${autoEscalateIdle}|${autoStart}|${patrolIntervalMinutes}|${rotationKey(rotationEnabled, rotationMbInput)}|${fallbackChainKey(fallbackIdentities)}|${fallbackPolicyKey(fallbackMaxWaitHours, fallbackMode)}`}
                      onSave={() => handleSaveBasic()}
                      onReset={() => {
                        syncBasicFromConfig(config, true);
                        setBasicSubmitAttempted(false);
                      }}
                    />
                  }
                >
                  <div ref={identityFieldRef}>
                    <Field
                      label="绑定标准 Hikoo 身份"
                      required={enabled}
                      reserveMessageSlot
                      error={
                        basicSubmitAttempted && enabled && !decodedDraftIdentity.identity && !decodedDraftIdentity.harness
                          ? t("written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。")
                          : undefined
                      }
                      hint={
                        isBoundDispatchOnly
                          ? "当前绑定的身份属于「仅群聊派发」桌面适配器，不支持直连秘书，请改绑其他身份或停用。"
                          : "先选定标准身份，名称、头像、AI 引擎、模型与自带工具将自动沿用，可在此按需覆写。"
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
                            <IdentitySelect
                              options={richIdentityOptions}
                              value={identity}
                              allowEmpty
                              emptyLabel="（暂不绑定身份）"
                              placeholder="请选择本机原生引擎或自定义身份"
                              preferredTags={["秘书"]}
                              emptyAction={makeEmptyScanAction(handleScanIdentity)}
                              onChange={applyIdentityChange}
                              footerAction={{
                                label: "+ 快速派生身份",
                                onClick: () =>
                                  openQuickDerive((created) => {
                                    const nextVal = resolveQuickDeriveInteractiveKey(created, adapterCapabilities);
                                    if (!nextVal) {
                                      toast.push({
                                        tone: "error",
                                        text: "刚派生的身份属于「仅群聊派发」桌面适配器，不支持直连秘书；身份已创建但未换绑。",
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
                            {identity !== persistedIdentityKey &&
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
                                        "当前所选身份尚未在「命途」配置 AI 引擎，配齐前暂不可启用秘书。",
                                      )}
                                </span>
                                {bridge && (
                                  <button
                                    type="button"
                                    className="written-inherit-reset"
                                    onClick={() => openIdentityInPath(draftSetup.identityId!)}
                                  >
                                    {t("written.pendingSetup.openInPath", "前往命途配置该身份")}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </Field>
                  </div>

                  <IdentityEffectiveSummary identity={matchedIdentity} showTools />

                  <MemberFallbackChainField
                    identityRef={identity}
                    fallbackOrigin={effectiveFallbackOrigin}
                    fallbackIdentities={fallbackIdentities}
                    fallbackIdentityHints={config.fallbackIdentityHints}
                    identities={identities}
                    interactiveOnly
                    disabled={savingBasic}
                    onChange={(next) => {
                      markBasicField("fallbackIdentities", fallbackChainKey(next), fallbackChainKey(config.fallbackIdentities));
                      setFallbackIdentities(next);
                    }}
                  />

                  <GroupFallbackPolicySection
                    idPrefix={`sec-detail-${secretaryId}`}
                    scope="secretary"
                    maxWaitHours={fallbackMaxWaitHours}
                    mode={fallbackMode}
                    maxWaitError={
                      !parseGroupFallbackInput(fallbackMaxWaitHours, fallbackMode).ok
                        ? t(
                            "written.fallback.err.maxWaitHours",
                            "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
                          )
                        : undefined
                    }
                    onMaxWaitHoursChange={(nextHours) => {
                      markBasicField("fallback", fallbackPolicyKey(nextHours, fallbackMode), serverFallbackPolicyKey(config));
                      setFallbackMaxWaitHours(nextHours);
                    }}
                    onModeChange={(nextMode) => {
                      markBasicField("fallback", fallbackPolicyKey(fallbackMaxWaitHours, nextMode), serverFallbackPolicyKey(config));
                      setFallbackMode(nextMode);
                    }}
                  />

                  <Field
                    label="秘书名称"
                    htmlFor="sec-edit-name"
                    className="written-compact-field"
                    reserveMessageSlot
                    error={
                      basicSubmitAttempted && !(name.trim() || matchedIdentity?.name.trim())
                        ? t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。")
                        : undefined
                    }
                  >
                    <input
                      id="sec-edit-name"
                      className="sp-input"
                      aria-invalid={basicSubmitAttempted && !(name.trim() || matchedIdentity?.name.trim()) ? "true" : undefined}
                      value={name}
                      placeholder={matchedIdentity?.name || "例如：主研发秘书"}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        markBasicField("name", nextVal, config.name ?? "秘书");
                        setName(nextVal);
                      }}
                    />
                    <div className="written-inherit-status">
                      {matchedIdentity?.name ? (
                        !name.trim() || name.trim() === matchedIdentity.name ? (
                          <span className="written-inherit-pill">当前沿用身份名「{matchedIdentity.name}」</span>
                        ) : (
                          <>
                            <span className="written-inherit-pill is-overridden">已自定义秘书名</span>
                            {name.includes("{identity}") && draftNamePreview && (
                              <span className="written-inherit-pill">
                                {t("written.memberModal.placeholderPreview", "当前渲染：{name}", { name: draftNamePreview })}
                              </span>
                            )}
                            <button
                              type="button"
                              className="written-inherit-reset"
                              onClick={() => {
                                markBasicField("name", "", config.name ?? "秘书");
                                setName("");
                              }}
                            >
                              恢复默认（{matchedIdentity.name}）
                            </button>
                          </>
                        )
                      ) : name.includes("{identity}") && draftNamePreview ? (
                        <span className="written-inherit-pill">
                          {t("written.memberModal.placeholderPreview", "当前渲染：{name}", { name: draftNamePreview })}
                        </span>
                      ) : (
                        <span className="written-inherit-muted">选定身份后可留空直接沿用身份名</span>
                      )}
                    </div>
                  </Field>

                  <AvatarPickerField
                    key={secretaryId}
                    label="秘书头像"
                    hint={t("written.memberModal.fieldAvatarHint", "未覆写时直接沿用所选身份头像；支持本地上传（超 512KB 自动压缩，上限 20MB）或 https:// 链接。")}
                    value={avatar}
                    inheritedSrc={matchedIdentity?.avatar ?? ""}
                    inheritedLabel="沿用身份头像"
                    overriddenLabel="已自定义头像"
                    resetLabel="恢复默认"
                    fallbackName={draftNamePreview || name.trim() || matchedIdentity?.name || "秘书"}
                    tone="gold"
                    onChange={(nextVal) => {
                      markBasicField("avatar", nextVal, config.avatar ?? "");
                      setAvatar(nextVal);
                    }}
                    onBusyChange={setAvatarBusy}
                  />

                  <Field label="一句话人设简介（展示在卡片摘要）" htmlFor="sec-edit-bio">
                    <input
                      id="sec-edit-bio"
                      className="sp-input"
                      value={bio}
                      maxLength={160}
                      placeholder="例如：冷静务实的研发总管，偏爱结论先行"
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        markBasicField("bio", nextVal, config.bio ?? "");
                        setBio(nextVal);
                      }}
                    />
                  </Field>

                  <SecretaryPatrolIntervalField
                    value={patrolIntervalMinutes}
                    approvalMode={approvalMode}
                    onChange={(nextVal) => {
                      markBasicField("patrolIntervalMinutes", nextVal, config.patrolIntervalMinutes ?? 0);
                      setPatrolIntervalMinutes(nextVal);
                    }}
                  />

                  <SecretaryDispatchOnlyField
                    id={`sec-edit-dispatch-only-${secretaryId}`}
                    checked={dispatchOnly}
                    disabled={savingBasic}
                    showSessionResetHint
                    onChange={(nextVal) => {
                      markBasicField("dispatchOnly", nextVal, resolveSecretaryDispatchOnly(config));
                      setDispatchOnly(nextVal);
                    }}
                  />

                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={draftSetup.pending && !enabled}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        markBasicField("enabled", nextVal, Boolean(config.enabled));
                        setEnabled(nextVal);
                      }}
                    />
                    <span>{t("written.sec.field.enabledToggle", "启用该秘书（停用会立即关闭会话并保留历史与项目组绑定）")}</span>
                  </label>
                  {draftSetup.pending && !enabled && (
                    <div className="written-sec-pending-hint" role="status">
                      {draftSetup.reason === "missing-harness"
                        ? t(
                            "written.sec.enableBlockedMissingHarness",
                            "绑定身份指向的 AI 引擎已失效，请前往「命途」重新绑定引擎或改选已就绪身份后再启用。",
                          )
                        : t(
                            "written.sec.enableBlockedHint",
                            "请先前往「命途」为绑定身份配置 AI 引擎，或改选已就绪身份后再启用。",
                          )}
                    </div>
                  )}
                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={autoEscalateIdle}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        markBasicField("autoEscalateIdle", nextVal, config.autoEscalateIdle !== false);
                        setAutoEscalateIdle(nextVal);
                      }}
                    />
                    <span>自动处理所负责项目组的超时空闲提醒</span>
                  </label>
                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={autoStart}
                      onChange={(e) => {
                        const nextVal = e.target.checked;
                        markBasicField("autoStart", nextVal, Boolean(config.autoStart));
                        setAutoStart(nextVal);
                      }}
                    />
                    <span>随应用启动自动拉起并续接原会话</span>
                  </label>

                  <div className="wsc-rotation-box" data-wsc-rotation="">
                    <label className="written-sec-checkbox">
                      <input
                        id="sec-edit-rotate-enabled"
                        type="checkbox"
                        checked={rotationEnabled}
                        onChange={(e) => {
                          const nextOn = e.target.checked;
                          const trimmed = rotationMbInput.trim();
                          const validCur = /^\d+$/.test(trimmed) && Number.parseInt(trimmed, 10) >= 1 && Number.parseInt(trimmed, 10) <= 1024;
                          const nextMbInput = nextOn
                            ? validCur
                              ? trimmed
                              : String(lastNonZeroRotationMbRef.current)
                            : rotationMbInput;
                          setRotationEnabled(nextOn);
                          if (nextOn && nextMbInput !== rotationMbInput) setRotationMbInput(nextMbInput);
                          markBasicField("sessionRotation", rotationKey(nextOn, nextMbInput), serverRotationKey(config));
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
                    {rotationEnabled && (() => {
                      const rawMb = rotationMbInput.trim();
                      const parsedMb = Number.parseInt(rawMb, 10);
                      const rotationMbError =
                        basicSubmitAttempted &&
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
                              value={rotationMbInput}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                const trimmed = nextVal.trim();
                                const parsed = Number.parseInt(trimmed, 10);
                                if (/^\d+$/.test(trimmed) && parsed >= 1 && parsed <= 1024) {
                                  lastNonZeroRotationMbRef.current = parsed;
                                }
                                setRotationMbInput(nextVal);
                                markBasicField("sessionRotation", rotationKey(true, nextVal), serverRotationKey(config));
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
                  badge={<SaveBoundaryPill state={permissionsDirty ? "dirty" : "active"} />}
                  subtitle={t("written.sec.cardPerms.sub", "先选择秘书可触达的业务域，再设定写操作审批级别；与上方基础信息独立保存。")}
                  ariaLabel={t("written.sec.cardPerms.title", "授权权限与审批")}
                  footHint={
                    permissionsDirty
                      ? t("written.sec.cardPerms.footDirty", "权限或审批级别有未保存改动，点击右侧按钮后生效。")
                      : t("written.sec.cardPerms.footClean", "当前授权权限与审批配置已保存生效。")
                  }
                  footActions={
                    <CardSaveBar
                      dirty={permissionsDirty}
                      saving={savingPermissions}
                      saveLabel={t("written.sec.cardPerms.save", "保存权限设置")}
                      changeToken={`${JSON.stringify(permissions)}|${approvalMode}`}
                      onSave={() => handleSavePermissions()}
                      onReset={() => {
                        permissionsDirtyRef.current = false;
                        setPermissions(resolveSecretaryPermissions(config));
                        setApprovalMode(resolveSecretaryApprovalMode(config));
                      }}
                    />
                  }
                >
                  {govHintSummary && (
                    <div className="written-rec-hint" data-secretary-gov-hint="">
                      <span className="written-rec-hint-label">{t("written.sec.recGov.prefix", "模板推荐治理：")}</span>
                      <span className="written-rec-hint-value">{govHintSummary}</span>
                    </div>
                  )}
                  <SecretaryPermissionsField
                    value={permissions}
                    approvalMode={approvalMode}
                    onChange={setPermissions}
                    disabled={savingPermissions}
                    isChief={isChief}
                    onPromoteToChief={!isChief ? () => setConfirmSetChief(true) : undefined}
                  />

                  <SecretaryApprovalModeField
                    value={approvalMode}
                    effectiveValue={resolveSecretaryApprovalMode(config)}
                    isChief={isChief}
                    onChange={setApprovalMode}
                    disabled={savingPermissions}
                    idPrefix={`sec-detail-approval-${secretaryId}`}
                  />

                  <BuiltinMcpCard scope="secretary" />
                </ConfigSectionCard>
              </div>
            </div>

            <ConfigSectionCard
              title={t("written.sec.cardTags.title", "我的标签")}
              badge={<SaveBoundaryPill state="instant" />}
              subtitle={t("written.sec.cardTags.sub", "仅用于本机归类与筛选，增删后立即保存生效，无需点击「保存基础与权限」。")}
              ariaLabel="我的标签"
            >
              {marketProvenance && (
                <MarketCategoryList
                  categories={marketCategories}
                  sourceLabel="市场"
                  version={marketProvenance.baseVersion}
                  hideWhenEmpty
                />
              )}
              <UserTagEditor
                itemKey={secretaryId}
                userTags={userTags}
                suggestions={userTagSuggestions}
                onSave={handleSaveUserTags}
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
                  badge={<SaveBoundaryPill state={soulDirty ? "dirty" : "active"} />}
                  subtitle={t(
                    "written.sec.cardSoul.sub",
                    "落盘于 ~/.hikoo/secretary/items/{id}/SOUL.md。保存后若当前会话在运行将自动重置，下次新会话按新人格启动。",
                    { id: secretaryId },
                  )}
                  ariaLabel="SOUL.md"
                  footHint={t("written.sec.cardSoul.foot", "保存仅写入 SOUL.md，下次新会话生效。")}
                  footActions={
                    <CardSaveBar
                      dirty={soulDirty}
                      saving={savingSoul}
                      saveLabel={t("written.sec.cardSoul.save", "保存 SOUL.md")}
                      changeToken={soul}
                      onSave={handleSaveSoul}
                      onReset={() => {
                        soulDirtyRef.current = false;
                        setSoul(state.soul ?? "");
                      }}
                    />
                  }
                >
                  <textarea
                    id="sec-soul-md"
                    className="sp-textarea wsc-md-textarea"
                    rows={12}
                    value={soul}
                    placeholder={t("written.sec.cardSoul.ph", "描述这位秘书的性格底色、对你的称呼、说话风格、沟通节奏与边界…")}
                    onChange={(e) => {
                      soulDirtyRef.current = true;
                      setSoul(e.target.value);
                    }}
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
                  badge={
                    memoryDirty ? (
                      <SaveBoundaryPill state="dirty" />
                    ) : (
                      <SaveBoundaryPill state="active" label={t("written.pill.instantMemory", "立即生效 · 不打断活会话")} />
                    )
                  }
                  subtitle={t(
                    "written.sec.cardMemory.sub",
                    "落盘于 ~/.hikoo/secretary/items/{id}/MEMORY.md。保存立即生效且绝不打断正在运行的会话，秘书亦可在私聊中读写记忆。",
                    { id: secretaryId },
                  )}
                  ariaLabel="MEMORY.md"
                  footHint={t("written.sec.cardMemory.foot", "保存仅写入 MEMORY.md，立即生效不打断活会话。")}
                  footActions={
                    <CardSaveBar
                      dirty={memoryDirty}
                      saving={savingMemory}
                      saveLabel={t("written.sec.cardMemory.save", "保存 MEMORY.md")}
                      changeToken={memory}
                      onSave={handleSaveMemory}
                      onReset={() => {
                        memoryDirtyRef.current = false;
                        setMemory(state.memory ?? "");
                      }}
                    />
                  }
                >
                  <textarea
                    id="sec-memory-md"
                    className="sp-textarea wsc-md-textarea"
                    rows={12}
                    value={memory}
                    placeholder={t("written.sec.cardMemory.ph", "记录长期有效的个人偏好、常用项目背景、作息习惯与重要约定…")}
                    onChange={(e) => {
                      memoryDirtyRef.current = true;
                      setMemory(e.target.value);
                    }}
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
              managedGroupIds={state.managedGroupIds ?? []}
              coManagedGroupIds={state.coManagedGroupIds}
              groups={groups}
              secretaries={secretaries}
              channelGroups={channelGroups}
              onRefresh={() => Promise.all([loadDetail(), onRefreshAll()]).then(() => undefined)}
              onOpenChannelTab={onOpenChannelTab}
              onNavigateSection={onNavigateSection}
              onGroupsDirtyChange={setGroupsDirty}
              onDeleted={onDeleted}
              onStatus={onStatus}
            />
          </ConfigSubTabPanel>
        </div>
      </div>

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
    </>
  );
}
