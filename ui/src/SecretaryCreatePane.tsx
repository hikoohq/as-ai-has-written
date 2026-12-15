import { useEffect, useMemo, useRef, useState } from "react";
import {
  AvatarBadge,
  Button,
  CardSaveBar,
  ConfigSectionCard,
  CreateGuideBanner,
  DetailBar,
  Field,
  LockedPreviewGrid,
  Notice,
  SaveBoundaryPill,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { AdvancedConfigDisclosure } from "./AdvancedConfigDisclosure.js";
import { AvatarPickerField } from "./AvatarPickerField.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import { ErrorNotice, formatWrittenError as formatVortexError } from "./written-errors.js";
import { t } from "./i18n.js";
import { IdentityEffectiveSummary } from "./IdentityEffectiveSummary.js";
import {
  DEFAULT_FALLBACK_MAX_WAIT_HOURS,
  DEFAULT_FALLBACK_MODE,
  normalizeFallbackIdentities,
  parseGroupFallbackInput,
  resolvePrimaryIdentityId,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import { MemberFallbackChainField } from "./MemberFallbackChainField.js";
import { resolveOnboardingSecretaryHarness } from "./onboarding-nav.js";
import {
  SecretaryApprovalModeField,
  SecretaryDispatchOnlyField,
  SecretaryPatrolIntervalField,
} from "./SecretaryApprovalModeField.js";
import {
  decodeSecretaryIdentityKey,
  secretaryDisplayName,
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

export function SecretaryCreatePane({
  identities,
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
  const { quotaMap, adapterCapabilities, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const effectiveCatalogSeq = catalogSuccessSeq ?? (catalogLoaded ? 1 : 0);
  const requiredCatalogSeq = preferredHarnessRequest?.requiredCatalogSeq ?? 1;
  const catalogReadyForOnboarding = !bridge || effectiveCatalogSeq >= requiredCatalogSeq;

  const [baseline, setBaseline] = useState(() => {
    if (preferredHarnessRequest && !catalogReadyForOnboarding) {
      return { identity: "", enabled: false };
    }
    const id =
      catalogLoaded && preferredHarnessRequest
        ? resolveOnboardingSecretaryHarness(identities, adapterCapabilities, preferredHarnessRequest.harnessId).identityKey
        : pickPreferredInteractiveIdentity(identities, adapterCapabilities, {
            preferredTag: "秘书",
            allowWithIssues: true,
          });
    return { identity: id, enabled: Boolean(id) };
  });
  const initialIdentity = baseline.identity;
  const initialEnabled = baseline.enabled;

  const [customId, setCustomId] = useState("");
  const [enabled, setEnabled] = useState(initialEnabled);
  const [identityKey, setIdentityKey] = useState(initialIdentity);
  const [identityTouched, setIdentityTouched] = useState(false);
  const identityTouchedRef = useRef(false);
  const enabledTouchedRef = useRef(false);
  const appliedPreferredSeqRef = useRef(0);
  const pendingOnboardingResolve = Boolean(
    preferredHarnessRequest && !catalogReadyForOnboarding && !identityTouched,
  );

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
    setIdentityKey(resolved.identityKey);
    if (!enabledTouchedRef.current) {
      const nextEnabled = Boolean(resolved.identityKey);
      setEnabled(nextEnabled);
      setBaseline({ identity: resolved.identityKey, enabled: nextEnabled });
    } else {
      setBaseline((prev) => ({ ...prev, identity: resolved.identityKey }));
    }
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
      setIdentityKey(nextKey);
      if (!enabledTouchedRef.current) {
        setEnabled(true);
        setBaseline({ identity: nextKey, enabled: true });
      } else {
        setBaseline((prev) => ({ ...prev, identity: nextKey }));
      }
      return;
    }
    const { changed, nextKey } = reconcileUntouchedInteractiveIdentity(identityKey, identities, adapterCapabilities, {
      preferredTag: "秘书",
      allowWithIssues: true,
    });
    if (!changed) return;
    setIdentityKey(nextKey);
    if (!enabledTouchedRef.current) {
      const nextEnabled = Boolean(nextKey);
      setEnabled(nextEnabled);
      setBaseline({ identity: nextKey, enabled: nextEnabled });
    } else {
      setBaseline((prev) => ({ ...prev, identity: nextKey }));
    }
  }, [catalogLoaded, identities, adapterCapabilities, identityKey, preferredHarnessRequest, pendingOnboardingResolve]);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [bio, setBio] = useState("");
  const [dispatchOnly, setDispatchOnly] = useState(true);
  const [autoEscalateIdle, setAutoEscalateIdle] = useState(true);
  const [autoStart, setAutoStart] = useState(false);
  const [approvalMode, setApprovalMode] = useState<SecretaryApprovalMode>("manual");
  const [patrolIntervalMinutes, setPatrolIntervalMinutes] = useState(0);
  const [fallbackIdentities, setFallbackIdentities] = useState<string[]>([]);
  const [fallbackMaxWaitHours, setFallbackMaxWaitHours] = useState(String(DEFAULT_FALLBACK_MAX_WAIT_HOURS));
  const [fallbackMode, setFallbackMode] = useState<GroupFallbackMode>(DEFAULT_FALLBACK_MODE);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [error, setError] = useState("");
  const [errorSeq, setErrorSeq] = useState(0);
  const fail = (msg: string) => { setError(msg); setErrorSeq((n) => n + 1); };
  const [saving, setSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);

  const basicCardRef = useRef<HTMLDivElement | null>(null);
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

  const { options: richIdentityOptions } = useMemo(
    () => toInteractiveIdentityOptions(identities, quotaMap, adapterCapabilities),
    [identities, quotaMap, adapterCapabilities],
  );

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

  const dirty =
    customId.trim() !== "" ||
    name.trim() !== "" ||
    avatar.trim() !== "" ||
    bio.trim() !== "" ||
    identityKey !== initialIdentity ||
    enabled !== initialEnabled ||
    dispatchOnly !== true ||
    autoEscalateIdle !== true ||
    autoStart !== false ||
    approvalMode !== "manual" ||
    patrolIntervalMinutes !== 0 ||
    fallbackIdentities.length > 0 ||
    fallbackMaxWaitHours.trim() !== String(DEFAULT_FALLBACK_MAX_WAIT_HOURS) ||
    fallbackMode !== DEFAULT_FALLBACK_MODE;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const decodedDraftIdentity = decodeSecretaryIdentityKey(identityKey);
  const previewName = name.includes("{identity}")
    ? secretaryDisplayName(
        { name, identity: decodedDraftIdentity.identity ?? undefined, harness: decodedDraftIdentity.harness ?? undefined },
        matchedIdentity?.name ?? identities,
        "新建秘书",
      )
    : name.trim() || matchedIdentity?.name?.trim() || "新建秘书";

  useEffect(() => {
    onPreviewChange({
      name: previewName,
      avatar: avatar.trim() || matchedIdentity?.avatar || "",
      identityName: matchedIdentity?.name || "未选身份",
    });
  }, [previewName, avatar, matchedIdentity, onPreviewChange]);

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

  const handleSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (saving || avatarBusy || exiting) return;
    if (pendingOnboardingResolve) {
      return fail(t("written.onboarding.secLoadingEngines", "正在读取本机引擎目录，请稍候再保存。"));
    }
    setError("");
    const trimmedName = name.trim() || matchedIdentity?.name.trim() || "";
    if (!trimmedName) return fail("请先选择身份或填写秘书名称。");
    const decoded = decodeSecretaryIdentityKey(identityKey);
    if (enabled && !decoded.identity && !decoded.harness) {
      setAdvancedOpen(true);
      return fail("启用秘书前请先选择一个默认或自定义身份。");
    }
    const parsedFallback = parseGroupFallbackInput(fallbackMaxWaitHours, fallbackMode);
    if (!parsedFallback.ok) {
      setAdvancedOpen(true);
      return fail(
        t(
          "written.fallback.err.maxWaitHours",
          "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
        ),
      );
    }
    const primaryId = resolvePrimaryIdentityId({ identityRef: identityKey });
    const fbCheck = validateMemberFallbackIdentities(
      fallbackIdentities,
      primaryId,
      knownNamedIdentityIds,
      dispatchOnlyNamedIds,
    );
    if (!fbCheck.ok) {
      setAdvancedOpen(true);
      if (fbCheck.code === "FALLBACK_SELF_IDENTITY") {
        return fail(t("written.fallback.err.secSelfIdentity", "秘书的备选身份链不能包含自身主身份。"));
      }
      if (fbCheck.code === "FALLBACK_DISPATCH_ONLY") {
        return fail(
          t("written.fallback.err.secDispatchOnly", "备选身份「{id}」仅支持群聊派发，不可用于秘书，请移除后重试。", {
            id: fbCheck.identityId ?? "",
          }),
        );
      }
      if (fbCheck.code === "FALLBACK_INVALID_ID") {
        return fail(
          t("written.fallback.err.secInvalidId", "备选身份 ID「{id}」格式无效，请移除后重试。", {
            id: fbCheck.identityId ?? "",
          }),
        );
      }
      return fail(t("written.fallback.err.secLimitExceeded", "秘书的备选身份最多可配置 8 项。"));
    }
    const includeFallbackPolicy =
      fbCheck.ids.length > 0 ||
      parsedFallback.config.mode !== DEFAULT_FALLBACK_MODE ||
      parsedFallback.config.maxWaitHours !== DEFAULT_FALLBACK_MAX_WAIT_HOURS;
    setSaving(true);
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
          autonomousGroupControl: approvalMode === "auto-all",
          patrolIntervalMinutes,
          ...(includeFallbackPolicy ? { fallback: parsedFallback.config } : {}),
          ...(fbCheck.ids.length > 0 ? { fallbackIdentities: fbCheck.ids } : {}),
        },
        sourceRect,
      );
    } catch (err) {
      if (aliveRef.current) {
        const msg = formatVortexError(err);
        if (customId.trim() || /id|标识|已存在|exists|冲突|patrol|巡检|头像|avatar/i.test(msg)) {
          setAdvancedOpen(true);
        }
        fail(msg);
      }
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const applySelectedIdentity = (nextVal: string) => {
    identityTouchedRef.current = true;
    setIdentityTouched(true);
    setIdentityKey(nextVal);
    const nextPrimary = resolvePrimaryIdentityId({ identityRef: nextVal });
    setFallbackIdentities((prev) => normalizeFallbackIdentities(prev, nextPrimary));
    if (!enabledTouchedRef.current) {
      setEnabled(Boolean(nextVal));
    }
  };

  const handleScanHarness = makeInteractiveScanHandler(
    openScanHarness,
    (key) => {
      applySelectedIdentity(key);
      setError("");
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
        title={
          <span className="written-bar-title-with-avatar">
            <span className="wsc-bar-title">{t("written.sec.createTitle", "新建秘书")}</span>
            <SaveBoundaryPill state="pending" />
          </span>
        }
        subtitle={matchedIdentity ? `绑定身份：${matchedIdentity.name}` : "填写基础信息并创建"}
        actions={
          <Button size="small" variant="quiet" disabled={saving || exiting} onClick={onCancel}>
            {t("written.action.cancel", "取消")}
          </Button>
        }
      />

      <div className="paper-scroll-body written-config-scroll">
        <div className="sp-form">
          <form className="sp-form" onSubmit={(e) => void handleSubmit(e)}>
            <div ref={basicCardRef} data-wsc-create-basic="">
              <ConfigSectionCard
                title={t("written.sec.cardBasic.title", "基础信息与权限")}
                tone="highlight"
                badge={<SaveBoundaryPill state="pending" label={t("written.pill.step1", "基础必填")} />}
                ariaLabel="新建秘书基础信息"
                footHint={t("written.sec.createFootHint", "创建后将自动定位到新秘书并解锁扩展配置。")}
                footActions={
                  <CardSaveBar
                    mode="create"
                    dirty
                    saving={saving}
                    canSave={!((busyAny && !saving) || exiting || pendingOnboardingResolve)}
                    saveLabel={t("written.sec.createSubmit", "保存并创建")}
                    cancelLabel={t("written.action.cancel", "取消")}
                    onSave={() => handleSubmit()}
                    onCancel={onCancel}
                  />
                }
              >
                <CreateGuideBanner>
                  {willBeChief
                    ? t(
                        "written.sec.createGuideChief",
                        "当前尚无秘书，创建后将自动成为首位秘书长；创建后将自动解锁人格、记忆、渠道与负责项目组等扩展配置。",
                      )
                    : t("written.sec.createGuide", "填写基础信息并创建，创建后将自动解锁人格、记忆、渠道与负责项目组等扩展配置。")}
                </CreateGuideBanner>

                <Field
                  label="绑定身份（支持本机原生引擎或自定义身份）"
                  required={enabled}
                  hint="未装「命途」时可直接选用本机原生引擎（默认）；名称、头像与工具将自动沿用。"
                >
                  <IdentitySelect
                    options={richIdentityOptions}
                    value={identityKey}
                    allowEmpty
                    emptyLabel="（暂不绑定身份）"
                    placeholder="请选择本机原生引擎或自定义身份"
                    preferredTags={["秘书"]}
                    emptyAction={makeEmptyScanAction(handleScanHarness)}
                    onChange={(nextVal) => applySelectedIdentity(nextVal)}
                    footerAction={{
                      label: "+ 快速派生身份",
                      onClick: () =>
                        openQuickDerive((created) => {
                          const nextKey = resolveQuickDeriveInteractiveKey(created, adapterCapabilities);
                          if (!nextKey) {
                            fail("刚派生的身份属于「仅群聊派发」桌面适配器，不能用于秘书；身份已创建但未自动填入。");
                            return;
                          }
                          applySelectedIdentity(nextKey);
                        }),
                    }}
                  />
                  <EmptyEngineScanBar visible={richIdentityOptions.length === 0} onScan={handleScanHarness} />
                </Field>

                <IdentityEffectiveSummary identity={matchedIdentity} showTools />

                <Field label="秘书名称" htmlFor="sec-create-name">
                  <input
                    ref={nameInputRef}
                    id="sec-create-name"
                    className="sp-input"
                    value={name}
                    placeholder={matchedIdentity?.name || "例如：主研发秘书"}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <div className="written-inherit-status">
                    {matchedIdentity?.name ? (
                      !name.trim() || name.trim() === matchedIdentity.name ? (
                        <span className="written-inherit-pill">当前沿用身份名「{matchedIdentity.name}」</span>
                      ) : (
                        <>
                          <span className="written-inherit-pill is-overridden">已自定义秘书名</span>
                          <button
                            type="button"
                            className="written-inherit-reset"
                            onClick={() => setName("")}
                          >
                            恢复默认（{matchedIdentity.name}）
                          </button>
                        </>
                      )
                    ) : (
                      <span className="written-inherit-muted">选定身份后留空即可沿用身份名</span>
                    )}
                  </div>
                </Field>

                <Field label="一句话人设简介（选填）" htmlFor="sec-create-bio">
                  <input
                    id="sec-create-bio"
                    className="sp-input"
                    value={bio}
                    maxLength={160}
                    placeholder={t(
                      "written.sec.bioPlaceholder",
                      "例如：冷静务实的研发总管，创建后可在下方继续完善性格与记忆",
                    )}
                    onChange={(e) => setBio(e.target.value)}
                  />
                </Field>

                <SecretaryDispatchOnlyField
                  id="sec-create-dispatch-only"
                  checked={dispatchOnly}
                  disabled={saving}
                  onChange={setDispatchOnly}
                />

                <AdvancedConfigDisclosure
                  open={advancedOpen}
                  onToggle={setAdvancedOpen}
                  summary={advancedSummary}
                >
                  <Field label="秘书 ID（选填）" htmlFor="sec-create-id">
                    <input
                      id="sec-create-id"
                      className="sp-input sp-input--mono"
                      value={customId}
                      placeholder="留空自动生成，如 dev-sec"
                      onChange={(e) => setCustomId(e.target.value)}
                    />
                  </Field>

                  <AvatarPickerField
                    label="秘书头像"
                    hint={t("written.memberModal.fieldAvatarHint", "未覆写时直接沿用所选身份头像；支持本地上传（超 512KB 自动压缩，上限 20MB）或 https:// 链接。")}
                    value={avatar}
                    inheritedSrc={matchedIdentity?.avatar ?? ""}
                    inheritedLabel="沿用身份头像"
                    overriddenLabel="已自定义头像"
                    resetLabel="恢复默认"
                    fallbackName={previewName === "新建秘书" ? "秘书" : previewName}
                    tone="gold"
                    onChange={setAvatar}
                    onBusyChange={setAvatarBusy}
                  />

                  <SecretaryApprovalModeField
                    value={approvalMode}
                    isChief={willBeChief}
                    onChange={setApprovalMode}
                    idPrefix="sec-create-approval"
                  />

                  <SecretaryPatrolIntervalField
                    value={patrolIntervalMinutes}
                    approvalMode={approvalMode}
                    onChange={setPatrolIntervalMinutes}
                  />

                  <MemberFallbackChainField
                    identityRef={identityKey}
                    fallbackIdentities={fallbackIdentities}
                    identities={identities}
                    interactiveOnly
                    disabled={saving}
                    onChange={setFallbackIdentities}
                  />

                  <GroupFallbackPolicySection
                    idPrefix="sec-create"
                    scope="secretary"
                    maxWaitHours={fallbackMaxWaitHours}
                    mode={fallbackMode}
                    onMaxWaitHoursChange={setFallbackMaxWaitHours}
                    onModeChange={setFallbackMode}
                  />

                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => {
                        enabledTouchedRef.current = true;
                        setEnabled(e.target.checked);
                      }}
                    />
                    <span>启用该秘书（停用会立即关闭会话并保留历史与项目组绑定）</span>
                  </label>

                  <label className="written-sec-checkbox">
                    <input
                      type="checkbox"
                      checked={autoEscalateIdle}
                      onChange={(e) => setAutoEscalateIdle(e.target.checked)}
                    />
                    <span>自动处理所负责项目组的超时空闲提醒</span>
                  </label>

                  <label className="written-sec-checkbox">
                    <input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />
                    <span>随应用启动自动拉起并续接原会话（仅就绪至空闲态，不耗模型额度）</span>
                  </label>
                </AdvancedConfigDisclosure>

                <ErrorNotice message={error} seq={errorSeq} />
              </ConfigSectionCard>
            </div>
          </form>

          <div data-wsc-locked-preview="">
            <LockedPreviewGrid
              items={lockedPreviewItems}
              lockedLabel={t("written.pill.locked", "保存后解锁")}
              ariaLabel={t("written.sec.locked.aria", "保存后解锁的扩展配置预览")}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
