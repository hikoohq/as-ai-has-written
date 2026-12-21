import { useEffect, useMemo, useRef, useState } from "react";
import {
  AvatarBadge,
  Button,
  ConfigSectionCard,
  CreateGuideBanner,
  DetailBar,
  Field,
  LockedPreviewGrid,
  PageSaveBar,
  PermissionModeField,
  permissionModeBadgeLabel,
  ResourceIdField,
  targetLabel,
  focusFormField,
  usePageDraftState,
  useUiBridge,
  useUiLocale,
  validateHikooIdInput,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import { AdvancedConfigDisclosure } from "./AdvancedConfigDisclosure.js";
import { AvatarPickerField, getAvatarUriValidationError } from "./AvatarPickerField.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import { t } from "./i18n.js";
import { IdentityEffectiveSummary } from "./IdentityEffectiveSummary.js";
import {
  DEFAULT_FALLBACK_MAX_WAIT_HOURS,
  DEFAULT_FALLBACK_MODE,
  indexFallbackIdentityCatalog,
  normalizeFallbackIdentities,
  parseGroupFallbackInput,
  resolvePrimaryFallbackKey,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import { MemberFallbackChainField } from "./MemberFallbackChainField.js";
import { resolveOnboardingSecretaryHarness } from "./onboarding-nav.js";
import { inspectMemberSeatSetup } from "./pending-setup.js";
import {
  SecretaryApprovalModeField,
  SecretaryDispatchOnlyField,
  SecretaryPatrolIntervalField,
} from "./SecretaryApprovalModeField.js";
import {
  decodeSecretaryIdentityKey,
  secretaryDisplayName,
  type ExecutionPermissionMode,
  type GroupFallbackConfig,
  type GroupFallbackMode,
  type SecretaryApprovalMode,
  type StandardIdentityItem,
} from "./types.js";
import {
  EmptyEngineScanBar,
  IdentitySelect,
  isDispatchOnlyIdentity,
  makeEmptyScanAction,
  makeInteractiveScanHandler,
  pickPreferredInteractiveIdentity,
  reconcileUntouchedInteractiveIdentity,
  resolveQuickDeriveInteractiveKey,
  toInteractiveIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";

export interface SecretaryConfigPayload {
  id?: string;
  enabled: boolean;
  identity: string | null;
  harness: string | null;
  name: string;
  avatar?: string | null;
  bio?: string | null;
  dispatchOnly: boolean;
  autoEscalateIdle: boolean;
  autoStart: boolean;
  approvalMode: SecretaryApprovalMode;
  permissionMode?: ExecutionPermissionMode;
  autonomousGroupControl: boolean;
  patrolIntervalMinutes?: number;
  fallback?: GroupFallbackConfig;
  fallbackIdentities?: string[];
}

export interface SecretaryCreateDraftPreview {
  name: string;
  avatar: string;
  identityName: string;
}

export interface SecretaryCreatePaneProps {
  identities: StandardIdentityItem[];
  existingSecretaryIds?: readonly string[];
  willBeChief?: boolean;
  catalogLoaded?: boolean;
  catalogSuccessSeq?: number;
  preferredHarnessRequest?: { seq: number; harnessId?: string; requiredCatalogSeq?: number } | null;
  onOnboardingNotice?: (text: string) => void;
  active?: boolean;
  exiting: boolean;
  onBack?: () => void;
  onCancel: () => void;
  onPreviewChange: (preview: SecretaryCreateDraftPreview) => void;
  onDirtyChange: (dirty: boolean) => void;
  onCreate: (payload: SecretaryConfigPayload, sourceRect: DOMRect | null) => Promise<void>;
}

const INNER_LAYER_SELECTOR =
  '.paper-popover, .sp-confirm-backdrop, .sp-menu-list, .sp-drawer-backdrop, [role="dialog"]';

interface SecretaryCreateDraft {
  customId: string;
  enabled: boolean;
  identityKey: string;
  name: string;
  avatar: string;
  bio: string;
  dispatchOnly: boolean;
  autoEscalateIdle: boolean;
  autoStart: boolean;
  approvalMode: SecretaryApprovalMode;
  permissionMode: ExecutionPermissionMode;
  patrolIntervalMinutes: number;
  fallbackIdentities: string[];
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
}

function makeSecretaryCreateDraft(identityKey: string, enabled: boolean): SecretaryCreateDraft {
  return {
    customId: "",
    enabled,
    identityKey,
    name: "",
    avatar: "",
    bio: "",
    dispatchOnly: true,
    autoEscalateIdle: true,
    autoStart: false,
    approvalMode: "manual",
    permissionMode: "inherit",
    patrolIntervalMinutes: 0,
    fallbackIdentities: [],
    fallbackMaxWaitHours: String(DEFAULT_FALLBACK_MAX_WAIT_HOURS),
    fallbackMode: DEFAULT_FALLBACK_MODE,
  };
}

export function SecretaryCreatePane({
  identities,
  existingSecretaryIds = [],
  willBeChief = false,
  catalogLoaded = true,
  catalogSuccessSeq,
  preferredHarnessRequest = null,
  onOnboardingNotice,
  active = true,
  exiting,
  onBack,
  onCancel,
  onPreviewChange,
  onDirtyChange,
  onCreate,
}: SecretaryCreatePaneProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const { quotaMap, quotaAccounts, adapterCapabilities, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const effectiveCatalogSeq = catalogSuccessSeq ?? (catalogLoaded ? 1 : 0);
  const requiredCatalogSeq = preferredHarnessRequest?.requiredCatalogSeq ?? 1;
  const catalogReadyForOnboarding = !bridge || effectiveCatalogSeq >= requiredCatalogSeq;

  const [initialSnapshot] = useState<SecretaryCreateDraft>(() => {
    if (preferredHarnessRequest && !catalogReadyForOnboarding) {
      return makeSecretaryCreateDraft("", false);
    }
    const id =
      catalogLoaded && preferredHarnessRequest
        ? resolveOnboardingSecretaryHarness(identities, adapterCapabilities, preferredHarnessRequest.harnessId).identityKey
        : pickPreferredInteractiveIdentity(identities, adapterCapabilities, {
            preferredTag: "秘书",
            allowWithIssues: true,
            quotaMap,
            quotaAccounts,
          });
    return makeSecretaryCreateDraft(id, Boolean(id));
  });

  const pageDraft = usePageDraftState(initialSnapshot);
  const { draft, dirty, changeToken, patchDraft, setDraft, replace, commit } = pageDraft;
  const {
    customId,
    enabled,
    identityKey,
    name,
    avatar,
    bio,
    dispatchOnly,
    autoEscalateIdle,
    autoStart,
    approvalMode,
    permissionMode,
    patrolIntervalMinutes,
    fallbackIdentities,
    fallbackMaxWaitHours,
    fallbackMode,
  } = draft;
  const pageDraftRef = useRef(pageDraft);
  pageDraftRef.current = pageDraft;

  const [identityTouched, setIdentityTouched] = useState(false);
  const [nameTouched, setNameTouched] = useState(false);
  const identityTouchedRef = useRef(false);
  const enabledTouchedRef = useRef(false);
  const appliedPreferredSeqRef = useRef(0);
  const pendingOnboardingResolve = Boolean(
    preferredHarnessRequest && !catalogReadyForOnboarding && !identityTouched,
  );

  const syncUntouchedIdentity = (nextKey: string) => {
    const cur = pageDraftRef.current;
    const nextEnabled = enabledTouchedRef.current ? cur.draft.enabled : Boolean(nextKey);
    if (!cur.dirty) {
      cur.replace({ ...cur.draft, identityKey: nextKey, enabled: nextEnabled });
    } else {
      cur.patchDraft({
        identityKey: nextKey,
        ...(enabledTouchedRef.current ? {} : { enabled: nextEnabled }),
      });
      cur.commit({
        ...cur.baseline,
        identityKey: nextKey,
        ...(enabledTouchedRef.current ? {} : { enabled: nextEnabled }),
      });
    }
  };

  const lockedPreviewItems = useMemo(
    () => [
      {
        id: "soul",
        title: t("written.sec.locked.soulTitle", "性格与沟通风格"),
        description: t(
          "written.sec.locked.soulDesc",
          "定义这位秘书的说话风格、工作节奏、汇报习惯与决策边界。",
        ),
      },
      {
        id: "memory",
        title: t("written.sec.locked.memoryTitle", "个人长期记忆"),
        description: t(
          "written.sec.locked.memoryDesc",
          "记录长期偏好与常用背景，保存立即生效且不打断当前活会话。",
        ),
      },
      {
        id: "channels",
        title: t("written.sec.locked.channelsTitle", "外部聊天渠道"),
        description: t(
          "written.sec.locked.channelsDesc",
          "按需接入手机端常用聊天软件，外出随时给秘书发消息、查进展与批提案。",
        ),
      },
      {
        id: "groups",
        title: t("written.sec.locked.groupsTitle", "负责项目组"),
        description: t(
          "written.sec.locked.groupsDesc",
          "勾选归口负责的项目组，统一接管巡检、超时空闲提醒与组队审批。",
        ),
      },
    ],
    [locale],
  );

  useEffect(() => {
    if (!preferredHarnessRequest || !catalogReadyForOnboarding) return;
    if (preferredHarnessRequest.seq <= appliedPreferredSeqRef.current) return;
    appliedPreferredSeqRef.current = preferredHarnessRequest.seq;
    nameInputRef.current?.focus({ preventScroll: true });
    if (identityTouchedRef.current) return;
    const resolved = resolveOnboardingSecretaryHarness(
      identities,
      adapterCapabilities,
      preferredHarnessRequest.harnessId,
    );
    syncUntouchedIdentity(resolved.identityKey);
    if (resolved.fallbackReason === "dispatch-only") {
      onOnboardingNotice?.(
        resolved.identityKey
          ? t(
              "written.onboarding.secFallbackDispatchOnly",
              "刚启用的引擎仅支持项目组/CLI，已自动切换为默认可用对话引擎。",
            )
          : t("written.onboarding.secNoEngines", "暂未检测到可用于秘书的本机引擎，请先点击下方「扫描本机 AI 引擎」。"),
      );
    } else if (resolved.fallbackReason === "not-found" && resolved.identityKey) {
      onOnboardingNotice?.(
        t("written.onboarding.secFallbackMissing", "未找到引导指定的引擎，已自动切换为默认可用对话引擎。"),
      );
    }
  }, [catalogReadyForOnboarding, preferredHarnessRequest, identities, adapterCapabilities, onOnboardingNotice]);

  useEffect(() => {
    if (!catalogLoaded || identityTouchedRef.current || pendingOnboardingResolve) return;
    if (!identityKey && !preferredHarnessRequest && identities.length > 0) {
      const nextKey = pickPreferredInteractiveIdentity(identities, adapterCapabilities, {
        preferredTag: "秘书",
        allowWithIssues: true,
      });
      if (!nextKey) return;
      syncUntouchedIdentity(nextKey);
      return;
    }
    const { changed, nextKey } = reconcileUntouchedInteractiveIdentity(identityKey, identities, adapterCapabilities, {
      preferredTag: "秘书",
      allowWithIssues: true,
      quotaMap,
      quotaAccounts,
    });
    if (!changed) return;
    syncUntouchedIdentity(nextKey);
  }, [catalogLoaded, identities, adapterCapabilities, identityKey, preferredHarnessRequest, pendingOnboardingResolve]);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [serverIdentityError, setServerIdentityError] = useState("");
  const fail = (msg: string, focusTarget?: string | HTMLElement | null, openAdv = false) => {
    setSaveError(msg);
    if (openAdv) setAdvancedOpen(true);
    if (focusTarget) {
      if (openAdv || !focusFormField(focusTarget)) {
        window.setTimeout(() => focusFormField(focusTarget), 0);
      }
    }
  };
  const [saving, setSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);

  const basicCardRef = useRef<HTMLDivElement | null>(null);
  const identityFieldRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    nameInputRef.current?.focus({ preventScroll: true });
    return () => {
      aliveRef.current = false;
      onDirtyChange(false);
    };
  }, [onDirtyChange]);

  const matchedIdentity = useMemo(
    () => (identityKey ? identities.find((item) => item.id === identityKey) ?? null : null),
    [identities, identityKey],
  );
  const matchedTargetId = matchedIdentity?.targetId;
  const matchedAdapterCap = matchedTargetId ? adapterCapabilities?.[matchedTargetId] : undefined;
  const permCapability = matchedAdapterCap ? { permissionModes: matchedAdapterCap.permissionModes } : undefined;
  const engineDisplayName =
    matchedAdapterCap?.displayName?.trim() || (matchedTargetId ? targetLabel(matchedTargetId) : undefined);

  const { options: richIdentityOptions } = useMemo(
    () => toInteractiveIdentityOptions(identities, quotaMap, adapterCapabilities, undefined, undefined, quotaAccounts),
    [identities, quotaMap, quotaAccounts, adapterCapabilities],
  );

  const { knownNamedIdentityIds, dispatchOnlyNamedIds } = useMemo(() => {
    const indexed = indexFallbackIdentityCatalog(identities);
    const known = new Set<string>();
    const dispatchOnly = new Set<string>();
    for (const [id, item] of indexed.entries()) {
      known.add(id);
      if (isDispatchOnlyIdentity(item, adapterCapabilities)) dispatchOnly.add(id);
    }
    return { knownNamedIdentityIds: known, dispatchOnlyNamedIds: dispatchOnly };
  }, [identities, adapterCapabilities]);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const decodedDraftIdentity = decodeSecretaryIdentityKey(identityKey);
  const fallbackPreviewName = t("written.sec.previewFallback", "新建秘书");
  const previewName = name.includes("{identity}")
    ? secretaryDisplayName(
        { name, identity: decodedDraftIdentity.identity ?? undefined, harness: decodedDraftIdentity.harness ?? undefined },
        matchedIdentity?.name ?? identities,
        fallbackPreviewName,
      )
    : name.trim() || matchedIdentity?.name?.trim() || fallbackPreviewName;

  useEffect(() => {
    onPreviewChange({
      name: previewName,
      avatar: avatar.trim() || matchedIdentity?.avatar || "",
      identityName: matchedIdentity?.name || t("written.sec.previewNoIdentity", "未选身份"),
    });
  }, [previewName, avatar, matchedIdentity, onPreviewChange, locale]);

  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const savingRef = useRef(saving);
  savingRef.current = saving;

  useEffect(() => {
    if (!active || exiting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (savingRef.current) return;
      if (document.querySelector(INNER_LAYER_SELECTOR)) return;
      event.preventDefault();
      onCancelRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, exiting]);

  const parsedFallbackLive = useMemo(
    () => parseGroupFallbackInput(fallbackMaxWaitHours, fallbackMode),
    [fallbackMaxWaitHours, fallbackMode],
  );
  const maxWaitError = !parsedFallbackLive.ok
    ? t(
        "written.fallback.err.maxWaitHours",
        "最大等待恢复时长需为 0～720 之间的数字（0 表示遇阻断耗尽立即降级）。",
      )
    : undefined;
  const avatarError = getAvatarUriValidationError(avatar);

  const draftIdentitySetup = useMemo(
    () =>
      enabled && (decodedDraftIdentity.identity || decodedDraftIdentity.harness)
        ? inspectMemberSeatSetup(
            {
              identityRef: identityKey,
              identity: decodedDraftIdentity.identity,
              harness: decodedDraftIdentity.harness,
              fallbackIdentities,
            },
            identities,
          )
        : { pending: false as const },
    [
      enabled,
      decodedDraftIdentity.identity,
      decodedDraftIdentity.harness,
      identityKey,
      fallbackIdentities,
      identities,
    ],
  );

  const identityUnreadyMessage = useMemo(() => {
    if (!enabled) return undefined;
    if (!decodedDraftIdentity.identity && !decodedDraftIdentity.harness) {
      return t("written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。");
    }
    if (draftIdentitySetup.pending && !draftIdentitySetup.hasUsableFallback) {
      return draftIdentitySetup.reason === "missing-harness"
        ? t(
            "written.sec.err.identityHarnessMissing",
            "当前所选身份绑定的 AI 引擎已失效或未登记，请先前往「身份」重新绑定引擎或改选已就绪身份后再启用秘书。",
          )
        : t(
            "written.sec.err.identityPendingSetup",
            "当前所选身份尚未在「身份」配置 AI 引擎（待配置），请先前往「身份」配齐引擎或改选已就绪身份后再启用秘书。",
          );
    }
    if (
      matchedIdentity?.targetId &&
      adapterCapabilities &&
      Object.keys(adapterCapabilities).length > 0 &&
      !adapterCapabilities[matchedIdentity.targetId] &&
      !draftIdentitySetup.hasUsableFallback
    ) {
      return t(
        "written.err.harnessUnconfigured",
        "所选身份尚未在「身份」配置 AI 引擎（待配置），请先前往「身份」绑定引擎或改选已就绪身份后再试。",
      );
    }
    if (matchedIdentity && isDispatchOnlyIdentity(matchedIdentity, adapterCapabilities)) {
      return t(
        "written.err.dispatchOnlyUnsupported",
        "所选身份属于「仅群聊派发」桌面适配器，不支持直连秘书或接力工作台，请改绑其他身份。",
      );
    }
    return undefined;
  }, [
    enabled,
    decodedDraftIdentity.identity,
    decodedDraftIdentity.harness,
    draftIdentitySetup,
    matchedIdentity,
    adapterCapabilities,
    locale,
  ]);

  const effectiveIdentityError = identityUnreadyMessage || serverIdentityError || undefined;

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (pendingOnboardingResolve) return [];
    const issues: PageSaveValidationIssue[] = [];
    if (effectiveIdentityError) {
      issues.push({
        fieldId: "sec-create-identity",
        label: t("written.sec.field.identityShort", "绑定身份"),
        message: effectiveIdentityError,
      });
    }
    if (!(name.trim() || matchedIdentity?.name.trim())) {
      issues.push({
        fieldId: "sec-create-name",
        label: t("written.sec.field.name", "秘书名称"),
        message: t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。"),
      });
    }
    const idCheck = validateHikooIdInput(customId, {
      required: false,
      existingIds: existingSecretaryIds,
    });
    if (!idCheck.valid) {
      issues.push({
        fieldId: "sec-create-id",
        label: t("written.sec.field.idShort", "秘书 ID"),
        message: idCheck.message,
        tabId: "advanced",
      });
    }
    if (maxWaitError) {
      issues.push({
        fieldId: "sec-create-fallback-hours",
        label: t("written.fallback.field.maxWaitLabel", "最大等待恢复时长"),
        message: maxWaitError,
        tabId: "advanced",
      });
    }
    const primaryId = resolvePrimaryFallbackKey({ identityRef: identityKey });
    const fbCheck = validateMemberFallbackIdentities(
      fallbackIdentities,
      primaryId,
      knownNamedIdentityIds,
      dispatchOnlyNamedIds,
    );
    if (!fbCheck.ok) {
      const fbMsg =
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
        fieldId: "sec-create-fallback-chain",
        label: t("written.fallback.chain.label", "备选身份链"),
        message: fbMsg,
        tabId: "advanced",
      });
    }
    if (avatarError) {
      issues.push({
        fieldId: "sec-create-avatar",
        label: t("written.sec.field.avatar", "秘书头像"),
        message: avatarError,
        tabId: "advanced",
      });
    }
    return issues;
  }, [
    pendingOnboardingResolve,
    effectiveIdentityError,
    name,
    matchedIdentity,
    customId,
    existingSecretaryIds,
    maxWaitError,
    avatarError,
    identityKey,
    fallbackIdentities,
    knownNamedIdentityIds,
    dispatchOnlyNamedIds,
    locale,
  ]);

  const handleSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (saving || avatarBusy || exiting) return;
    setSubmitAttempted(true);
    if (pendingOnboardingResolve) {
      return fail(t("written.onboarding.secLoadingEngines", "正在读取本机引擎目录，请稍候再保存。"));
    }
    if (validationIssues[0]) {
      const issue = validationIssues[0];
      return fail(issue.message, issue.fieldId, issue.tabId === "advanced");
    }
    const trimmedName = name.trim() || matchedIdentity?.name.trim() || "";
    const decoded = decodeSecretaryIdentityKey(identityKey);
    const parsedFallback = parseGroupFallbackInput(fallbackMaxWaitHours, fallbackMode);
    if (!parsedFallback.ok) return;
    const fbIds = normalizeFallbackIdentities(fallbackIdentities);
    const includeFallbackPolicy =
      fbIds.length > 0 ||
      parsedFallback.config.mode !== DEFAULT_FALLBACK_MODE ||
      parsedFallback.config.maxWaitHours !== DEFAULT_FALLBACK_MAX_WAIT_HOURS;
    setSaving(true);
    setSaveError("");
    setServerIdentityError("");
    try {
      const sourceRect = basicCardRef.current?.getBoundingClientRect() ?? null;
      await onCreate(
        {
          ...(customId.trim() ? { id: customId.trim() } : {}),
          enabled,
          identity: decoded.identity,
          harness: decoded.harness,
          name: trimmedName,
          ...(avatar.trim() ? { avatar: avatar.trim() } : {}),
          ...(bio.trim() ? { bio: bio.trim() } : {}),
          dispatchOnly,
          autoEscalateIdle,
          autoStart,
          approvalMode,
          permissionMode,
          autonomousGroupControl: approvalMode === "auto-all",
          patrolIntervalMinutes,
          ...(includeFallbackPolicy ? { fallback: parsedFallback.config } : {}),
          ...(fbIds.length > 0 ? { fallbackIdentities: fbIds } : {}),
        },
        sourceRect,
      );
    } catch (err) {
      if (aliveRef.current) {
        const msg = formatVortexError(err);
        const errCode = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
        const detailCode =
          typeof (err as { details?: { code?: unknown } })?.details?.code === "string"
            ? (err as { details: { code: string } }).details.code
            : "";
        const isSecretaryIdErr =
          errCode === "ALREADY_EXISTS" ||
          detailCode === "SECRETARY_ID_EXISTS" ||
          detailCode === "INVALID_RESOURCE_ID";
        const isIdentityErr =
          detailCode === "HARNESS_UNCONFIGURED" ||
          detailCode === "HARNESS_NOT_FOUND" ||
          detailCode === "HARNESS_UNAVAILABLE" ||
          detailCode === "IDENTITY_NOT_FOUND" ||
          detailCode === "DISPATCH_ONLY_UNSUPPORTED";
        const isFallbackErr = detailCode.startsWith("FALLBACK_");
        if (isIdentityErr) setServerIdentityError(msg);
        fail(
          msg,
          isSecretaryIdErr ? "sec-create-id" : isIdentityErr ? "sec-create-identity" : isFallbackErr ? "sec-create-fallback-chain" : undefined,
          isSecretaryIdErr || isFallbackErr,
        );
      }
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const applySelectedIdentity = (nextVal: string) => {
    identityTouchedRef.current = true;
    setIdentityTouched(true);
    setServerIdentityError("");
    const nextPrimary = resolvePrimaryFallbackKey({ identityRef: nextVal });
    setDraft((prev) => ({
      ...prev,
      identityKey: nextVal,
      fallbackIdentities: normalizeFallbackIdentities(prev.fallbackIdentities, nextPrimary),
      enabled: enabledTouchedRef.current ? prev.enabled : Boolean(nextVal),
    }));
  };

  const handleScanHarness = makeInteractiveScanHandler(
    openScanHarness,
    (key) => {
      applySelectedIdentity(key);
    },
    fail,
  );

  const approvalSummaryLabel =
    approvalMode === "auto-all"
      ? t("written.sec.approvalMode.auto-all.short", "全部自动通过")
      : approvalMode === "auto-routine"
        ? t("written.sec.approvalMode.auto-routine.short", "常规自动通过")
        : t("written.sec.approvalMode.manual.short", "手动审批");
  const advancedSummary = [
    enabled
      ? t("written.form.secSummaryEnabled", "默认启用")
      : t("written.form.secSummaryDisabled", "暂不启用"),
    approvalSummaryLabel,
    ...(permissionMode !== "inherit" ? [permissionModeBadgeLabel(permissionMode)] : []),
    patrolIntervalMinutes > 0
      ? t("written.form.secSummaryPatrolOn", "每 {m} 分钟巡检", { m: patrolIntervalMinutes })
      : t("written.form.secSummaryPatrolOff", "不巡检"),
    ...(fallbackIdentities.length > 0
      ? [t("written.fallback.chain.tileTag", "备选 {n}", { n: fallbackIdentities.length })]
      : []),
  ].join(" · ");

  const busyAny = saving || avatarBusy;

  return (
    <div
      className={`paper-create-shell${exiting ? " is-exiting" : ""}`}
      data-wsc-create-pane=""
      data-exiting={exiting ? "true" : "false"}
    >
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        leading={
          <AvatarBadge
            src={avatar.trim() || matchedIdentity?.avatar || undefined}
            name={previewName}
            tone="gold"
          />
        }
        title={t("written.sec.createTitle", "新建秘书")}
        subtitle={
          matchedIdentity
            ? t("written.sec.createSubtitleBound", "绑定身份：{name}", { name: matchedIdentity.name })
            : t("written.sec.createSubtitleEmpty", "填写基础信息并创建")
        }
        actions={
          <Button size="small" variant="quiet" disabled={saving || exiting} onClick={onCancel}>
            {t("written.action.cancel", "取消")}
          </Button>
        }
      />

      <div className="paper-scroll-body written-config-scroll">
        <div className="sp-form">
          <div ref={basicCardRef} data-wsc-create-basic="">
            <ConfigSectionCard
              title={t("written.sec.cardBasic.title", "基础信息与权限")}
              tone="highlight"
              ariaLabel={t("written.sec.createBasicAria", "新建秘书基础信息")}
            >
                <CreateGuideBanner>
                  {willBeChief
                    ? t(
                        "written.sec.createGuideChief",
                        "当前尚无秘书，创建后将自动成为首位秘书长；创建后将自动解锁人格、记忆、渠道与负责项目组等扩展配置。",
                      )
                    : t("written.sec.createGuide", "填写基础信息并创建，创建后将自动解锁人格、记忆、渠道与负责项目组等扩展配置。")}
                </CreateGuideBanner>

                <div ref={identityFieldRef}>
                  <Field
                    fieldId="sec-create-identity"
                    label={t("written.sec.field.identity", "绑定身份（支持本机原生引擎或自定义身份）")}
                    required={enabled}
                    reserveMessageSlot
                    error={
                      (submitAttempted || identityTouched || dirty || Boolean(serverIdentityError) || Boolean(identityKey && identityUnreadyMessage)) &&
                      effectiveIdentityError
                        ? effectiveIdentityError
                        : undefined
                    }
                    hint={t(
                      "written.sec.field.identityHint",
                      "未在「身份」自定义时可直接选用本机原生引擎（默认）；名称、头像与工具将自动沿用。",
                    )}
                  >
                    <div
                      aria-invalid={
                        (submitAttempted || identityTouched || dirty || Boolean(serverIdentityError) || Boolean(identityKey && identityUnreadyMessage)) &&
                        effectiveIdentityError
                          ? "true"
                          : undefined
                      }
                    >
                      <IdentitySelect
                        options={richIdentityOptions}
                        value={identityKey}
                        allowEmpty
                        emptyLabel={t("written.sec.field.identityEmpty", "（暂不绑定身份）")}
                        placeholder={t("written.sec.field.identityPh", "请选择本机原生引擎或自定义身份")}
                        preferredTags={["秘书"]}
                        emptyAction={makeEmptyScanAction(handleScanHarness)}
                        onChange={(nextVal) => applySelectedIdentity(nextVal)}
                        footerAction={{
                          label: t("written.sec.field.quickDerive", "+ 快速派生身份"),
                          onClick: () =>
                            openQuickDerive((created) => {
                              const nextKey = resolveQuickDeriveInteractiveKey(created, adapterCapabilities);
                              if (!nextKey) {
                                fail(
                                  t(
                                    "written.sec.err.quickDeriveDispatchOnly",
                                    "刚派生的身份属于「仅群聊派发」桌面适配器，不能用于秘书；身份已创建但未自动填入。",
                                  ),
                                );
                                return;
                              }
                              applySelectedIdentity(nextKey);
                            }),
                        }}
                      />
                    </div>
                    <EmptyEngineScanBar visible={richIdentityOptions.length === 0} onScan={handleScanHarness} />
                  </Field>
                </div>

                <IdentityEffectiveSummary identity={matchedIdentity} showTools />

                <Field
                  fieldId="sec-create-name"
                  label={t("written.sec.field.name", "秘书名称")}
                  htmlFor="sec-create-name"
                  reserveMessageSlot
                  error={
                    (submitAttempted || nameTouched || dirty) && !(name.trim() || matchedIdentity?.name.trim())
                      ? t("written.sec.err.nameRequired", "请先选择身份或填写秘书名称。")
                      : undefined
                  }
                >
                  <input
                    ref={nameInputRef}
                    id="sec-create-name"
                    className="sp-input"
                    aria-invalid={(submitAttempted || nameTouched || dirty) && !(name.trim() || matchedIdentity?.name.trim()) ? "true" : undefined}
                    value={name}
                    placeholder={matchedIdentity?.name || t("written.sec.field.namePh", "例如：主研发秘书")}
                    onBlur={() => setNameTouched(true)}
                    onChange={(e) => patchDraft({ name: e.target.value })}
                  />
                  <div className="written-inherit-status">
                    {matchedIdentity?.name ? (
                      !name.trim() || name.trim() === matchedIdentity.name ? (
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
                          <button
                            type="button"
                            className="written-inherit-reset"
                            onClick={() => patchDraft({ name: "" })}
                          >
                            {t("written.sec.field.nameReset", "恢复默认（{name}）", { name: matchedIdentity.name })}
                          </button>
                        </>
                      )
                    ) : (
                      <span className="written-inherit-muted">
                        {t("written.sec.field.nameInheritedEmpty", "选定身份后留空即可沿用身份名")}
                      </span>
                    )}
                  </div>
                </Field>

                <Field label={t("written.sec.field.bio", "一句话人设简介（选填）")} htmlFor="sec-create-bio">
                  <input
                    id="sec-create-bio"
                    className="sp-input"
                    value={bio}
                    maxLength={160}
                    placeholder={t(
                      "written.sec.bioPlaceholder",
                      "例如：冷静务实的研发总管，创建后可在下方继续完善性格与记忆",
                    )}
                    onChange={(e) => patchDraft({ bio: e.target.value })}
                  />
                </Field>

                <SecretaryDispatchOnlyField
                  id="sec-create-dispatch-only"
                  checked={dispatchOnly}
                  disabled={saving}
                  onChange={(next) => patchDraft({ dispatchOnly: next })}
                />

                <AdvancedConfigDisclosure
                  open={advancedOpen}
                  onToggle={setAdvancedOpen}
                  summary={advancedSummary}
                >
                  <ResourceIdField
                    id="sec-create-id"
                    label={t("written.sec.field.id", "秘书 ID（选填）")}
                    value={customId}
                    onChange={(next) => patchDraft({ customId: next })}
                    sourceName={name}
                    fallbackPrefix="secretary"
                    existingIds={existingSecretaryIds}
                    required={false}
                    disabled={saving}
                    placeholder={t("written.sec.field.idPh", "留空自动生成，如 dev-sec")}
                    hint={t("written.sec.field.idHint", "仅小写字母、数字与连字符 -，留空或随名称自动生成。")}
                  />

                  <AvatarPickerField
                    inputId="sec-create-avatar"
                    label={t("written.sec.field.avatar", "秘书头像")}
                    hint={t("written.memberModal.fieldAvatarHint", "未覆写时直接沿用所选身份头像；支持本地上传（超 512KB 自动压缩，上限 20MB）或 https:// 链接。")}
                    value={avatar}
                    inheritedSrc={matchedIdentity?.avatar ?? ""}
                    inheritedLabel={t("written.sec.field.avatarInherited", "沿用身份头像")}
                    overriddenLabel={t("written.sec.field.avatarOverridden", "已自定义头像")}
                    resetLabel={t("written.action.resetDefault", "恢复默认")}
                    fallbackName={previewName === fallbackPreviewName ? t("written.sec.cardBasic.title", "秘书") : previewName}
                    tone="gold"
                    onChange={(next) => patchDraft({ avatar: next })}
                    onBusyChange={setAvatarBusy}
                  />

                  <SecretaryApprovalModeField
                    value={approvalMode}
                    isChief={willBeChief}
                    onChange={(next) => patchDraft({ approvalMode: next })}
                    idPrefix="sec-create-approval"
                  />

                  <PermissionModeField
                    idPrefix="sec-create-perm"
                    scope="secretary"
                    compact
                    value={permissionMode}
                    capability={permCapability}
                    engineName={engineDisplayName}
                    disabled={saving}
                    onChange={(next) => patchDraft({ permissionMode: next })}
                  />

                  <SecretaryPatrolIntervalField
                    value={patrolIntervalMinutes}
                    approvalMode={approvalMode}
                    onChange={(next) => patchDraft({ patrolIntervalMinutes: next })}
                  />

                  <div data-field-id="sec-create-fallback-chain">
                    <MemberFallbackChainField
                      identityRef={identityKey}
                      fallbackIdentities={fallbackIdentities}
                      identities={identities}
                      interactiveOnly
                      disabled={saving}
                      onChange={(next) => patchDraft({ fallbackIdentities: next })}
                    />
                  </div>

                  <GroupFallbackPolicySection
                    idPrefix="sec-create"
                    scope="secretary"
                    maxWaitHours={fallbackMaxWaitHours}
                    mode={fallbackMode}
                    maxWaitError={maxWaitError}
                    onMaxWaitHoursChange={(next) => patchDraft({ fallbackMaxWaitHours: next })}
                    onModeChange={(next) => patchDraft({ fallbackMode: next })}
                  />

                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => {
                        enabledTouchedRef.current = true;
                        patchDraft({ enabled: e.target.checked });
                      }}
                    />
                    <span>{t("written.sec.field.enabledToggle", "启用该秘书（停用会立即关闭会话并保留历史与项目组绑定）")}</span>
                  </label>

                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={autoEscalateIdle}
                      onChange={(e) => patchDraft({ autoEscalateIdle: e.target.checked })}
                    />
                    <span>{t("written.sec.field.autoEscalateToggle", "自动处理所负责项目组的超时空闲提醒")}</span>
                  </label>

                  <label className="written-sec-checkbox">
                    <input type="checkbox" checked={autoStart} onChange={(e) => patchDraft({ autoStart: e.target.checked })} />
                    <span>{t("written.sec.field.autoStartToggle", "随应用启动自动拉起并续接原会话（仅就绪至空闲态，不耗模型额度）")}</span>
                  </label>
                </AdvancedConfigDisclosure>
              </ConfigSectionCard>
            </div>

          <div data-wsc-locked-preview="">
            <LockedPreviewGrid
              items={lockedPreviewItems}
              lockedLabel={t("written.pill.locked", "保存后解锁")}
              ariaLabel={t("written.sec.locked.aria", "保存后解锁的扩展配置预览")}
            />
          </div>
        </div>
      </div>

      <PageSaveBar
        mode="create"
        dirty={dirty}
        saving={saving}
        canSave={!((busyAny && !saving) || exiting || pendingOnboardingResolve)}
        changeToken={changeToken}
        validationIssues={validationIssues}
        onSwitchTab={(tabId) => {
          if (tabId === "advanced") setAdvancedOpen(true);
        }}
        statusText={t("written.sec.createFootHint", "创建后将自动定位到新秘书并解锁扩展配置。")}
        errorText={saveError || undefined}
        saveLabel={t("written.sec.createSubmit", "保存并创建")}
        cancelLabel={t("written.action.cancel", "取消")}
        onSave={() => handleSubmit()}
        onCancel={onCancel}
      />
    </div>
  );
}
