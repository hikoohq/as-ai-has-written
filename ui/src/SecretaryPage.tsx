import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import { stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import {
  MarketPanel,
  AvatarBadge,
  buildOriginFilterField,
  Button,
  ConfirmDialog,
  DualTagStrip,
  EmptyState,
  EMPTY_FILTER_STATE,
  evaluatePermissionModeSupport,
  FilterBar,
  ListDetailLayout,
  openMarketPublishOverlay,
  originBadgeLabel,
  PaperDraftCard,
  PaperTabs,
  PopoverPortal,
  SubPageShell,
  permissionModeBadgeLabel,
  useCardDensity,
  usePaperToast,
  usePersistedSubView,
  useSurfaceScopeActive,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useViewportTier,
  WorkbenchList,
  formatVortexError,
  type FilterField,
  type FilterSortOption,
  type FilterState,
  type ListDetailMode,
  type PaperTabItem,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import { ExternalChannelsTab } from "./ExternalChannelsTab.js";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import { t } from "./i18n.js";
import { formatIdentityDisplayName, scrollCardKeyIntoView } from "./identity-jump.js";
import { inspectSecretarySetup, isSecretaryIdentityReady } from "./pending-setup.js";
import { approvalModeBadge } from "./SecretaryApprovalModeField.js";
import {
  SecretaryCreatePane,
  type SecretaryConfigPayload,
  type SecretaryCreateDraftPreview,
} from "./SecretaryCreatePane.js";
import { SecretaryDetailEditor } from "./SecretaryDetailEditor.js";
import { SecretarySoulPreview } from "./SecretarySoulPreview.js";
import { reconcileSecretaryPageSelection } from "./secretary-convergence.js";
import {
  affectedChannelAccountsForSecretary,
  buildSecretaryDeleteDialogCopy,
  formatSecretaryDeletedStatus,
  resolveDeleteTakeoverSecretary,
  type SecretaryDeleteResponse,
} from "./secretary-delete.js";
import {
  isDispatchOnlyIdentity,
  pickPreferredInteractiveIdentity,
  toInteractiveIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";
import {
  clearStaleSubViewHash,
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  flattenChannelAccounts,
  Icon,
  labelForSecretaryState,
  resolveEffectivePermissionMode,
  resolveSecretaryAvatar,
  secretaryDisplayName,
  secretaryListKey,
  toneForSecretaryState,
  type CatalogResponse,
  type ChannelAccountItem,
  type ChannelListResponse,
  type ChannelPluginGroup,
  type MainSectionNavPayload,
  type NetworkRoutingConfig,
  type OnboardingCreateSecretaryRequest,
  type SecretaryConfig,
  type SecretarySummary,
  type StandardIdentityItem,
} from "./types.js";

interface FlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FlipGhostState {
  name: string;
  avatar: string;
  identityName: string;
  from: FlipRect;
  to: FlipRect;
}

interface PendingFlipState {
  id: string;
  name: string;
  avatar: string;
  identityName: string;
  from: FlipRect;
}

function isReducedMotionActive(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.getAttribute("data-sp-reduced-motion") === "true") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export function formatSecretaryCardCounts(groupCount: number, channelCount: number): string {
  const groupsText =
    groupCount === 1
      ? t("written.sec.card.groupsOne", "{count} 组", { count: groupCount })
      : t("written.sec.card.groupsMany", "{count} 组", { count: groupCount });
  const accountsText =
    channelCount === 1
      ? t("written.sec.card.accountsOne", "{count} 账号", { count: channelCount })
      : t("written.sec.card.accountsMany", "{count} 账号", { count: channelCount });
  return `${groupsText} · ${accountsText}`;
}

export function buildSecretarySortOptions(): FilterSortOption[] {
  return [
    { value: "name", label: t("written.sort.name", "按名称") },
    { value: "groups", label: t("written.sort.groups", "按负责组数") },
    { value: "channels", label: t("written.sort.channels", "按渠道数") },
  ];
}

export interface SecretaryPageProps {
  catalog: CatalogResponse;
  loaded?: boolean;
  guideTrigger?: ReactNode;
  catalogSuccessSeq?: number;
  standardIdentities: StandardIdentityItem[];
  initialSecretaryId?: string | null;
  initialSecretarySeq?: number;
  initialSecretarySubTab?: "basic" | "bindings" | null;
  initialSecretaryFocus?: "identity" | null;
  initialTab?: string | null;
  initialTabSeq?: number;
  onboardingCreateRequest?: OnboardingCreateSecretaryRequest | null;
  onOnboardingCreateHandled?: (seq: number) => void;
  secretarySignal: number;
  sectionEpoch: number;
  active: boolean;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onRefreshCatalog: (options?: { throwOnError?: boolean }) => Promise<void>;
  onSessionDeleted?: (sessionKey: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function SecretaryPage({
  catalog,
  loaded = true,
  guideTrigger,
  catalogSuccessSeq,
  standardIdentities,
  initialSecretaryId,
  initialSecretarySeq = 0,
  initialSecretarySubTab = null,
  initialSecretaryFocus = null,
  initialTab,
  initialTabSeq = 0,
  onboardingCreateRequest = null,
  onOnboardingCreateHandled,
  secretarySignal,
  sectionEpoch,
  active,
  onNavigateSection,
  onRefreshCatalog,
  onSessionDeleted,
  onStatus,
}: SecretaryPageProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const tier = useViewportTier();
  const toast = usePaperToast();

  const [activeTab, setActiveTab] = usePersistedSubView<"mine" | "channels">(
    "hikoo.subview.written-secretary.tab",
    ["mine", "channels"],
    "mine",
  );
  const [marketOpen, setMarketOpen] = usePersistedSubView<"none" | "mine" | "channels">(
    "hikoo.subview.written-secretary.market",
    ["none", "mine", "channels"],
    "none",
  );
  const handledInitialTabSeqRef = useRef(0);
  const guardInitialTabRef = useRef<(action: () => void) => void>((action) => action());
  useEffect(() => {
    if (initialTabSeq <= 0 || initialTabSeq <= handledInitialTabSeqRef.current) return;
    handledInitialTabSeqRef.current = initialTabSeq;
    if (initialTab === "cloudstone" || initialTab === "market") {
      guardInitialTabRef.current(() => {
        setActiveTab("mine");
        setMarketOpen("mine");
      });
    } else if (initialTab === "channels") {
      guardInitialTabRef.current(() => {
        setActiveTab("channels");
        setMarketOpen("none");
      });
    } else if (initialTab === "mine") {
      guardInitialTabRef.current(() => {
        setActiveTab("mine");
        setMarketOpen("none");
      });
    }
  }, [initialTab, initialTabSeq, setActiveTab, setMarketOpen]);
  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedSecId, setSelectedSecId] = useState<string | null>(
    initialSecretaryId ?? catalog.secretaries?.[0]?.id ?? null,
  );
  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE, sort: "name" }));
  const [createOpen, setCreateOpen] = useState(false);
  const [createExiting, setCreateExiting] = useState(false);
  const [createPreferredHarness, setCreatePreferredHarness] = useState<{
    seq: number;
    harnessId?: string;
    requiredCatalogSeq: number;
  } | null>(null);
  const handledOnboardingCreateSeqRef = useRef(0);
  const [createDraftPreview, setCreateDraftPreview] = useState<SecretaryCreateDraftPreview>(() => ({
    name: t("written.sec.previewFallback", "新建秘书"),
    avatar: "",
    identityName: t("written.sec.previewNoIdentity", "未选身份"),
  }));
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [flipGhost, setFlipGhost] = useState<FlipGhostState | null>(null);
  const [discardConfirm, setDiscardConfirm] = useState<{
    title: string;
    text: string;
    confirmLabel: string;
    action: () => void;
  } | null>(null);
  const [chiefTarget, setChiefTarget] = useState<SecretarySummary | null>(null);
  const [chiefBusy, setChiefBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SecretarySummary | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const deleteDialogOpenRef = useRef(false);
  deleteDialogOpenRef.current = deleteDialogOpen;
  const [deleteBusy, setDeleteBusy] = useState(false);

  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const flipGhostRef = useRef<HTMLDivElement | null>(null);
  const pendingFlipRef = useRef<PendingFlipState | null>(null);
  const createSeqRef = useRef(0);
  const createOpenRef = useRef(false);
  createOpenRef.current = createOpen;
  const selectedSecIdRef = useRef<string | null>(selectedSecId);
  selectedSecIdRef.current = selectedSecId;
  const exitTimerRef = useRef<number | null>(null);
  const justCreatedTimerRef = useRef<number | null>(null);
  const createDirtyRef = useRef(false);
  const handleCreateDirtyChange = useCallback((dirty: boolean) => {
    createDirtyRef.current = dirty;
  }, []);

  const [channelGroups, setChannelGroups] = useState<ChannelPluginGroup[]>([]);
  const [channelsLoaded, setChannelsLoaded] = useState(false);
  const [channelsError, setChannelsError] = useState<unknown>(null);
  const [networkRouting, setNetworkRouting] = useState<NetworkRoutingConfig | undefined>(undefined);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [focusChannel, setFocusChannel] = useState<{ key: string; seq: number } | null>(null);
  const [detailReloadTick, setDetailReloadTick] = useState(0);
  const editorDirtyRef = useRef<{ dirty: boolean; labels: string[] }>({ dirty: false, labels: [] });
  const channelDirtyRef = useRef<{ dirty: boolean; labels: string[] }>({ dirty: false, labels: [] });
  const [editorDirty, setEditorDirty] = useState(false);
  const handleEditorDirtyChange = useCallback((dirty: boolean, labels: string[]) => {
    editorDirtyRef.current = { dirty, labels };
    setEditorDirty(dirty);
  }, []);
  const handleChannelDirtyChange = useCallback((dirty: boolean, labels: string[]) => {
    channelDirtyRef.current = { dirty, labels };
  }, []);

  const channelsSeqRef = useRef(0);
  const channelsLoadedRef = useRef(false);
  const channelsDirtyRef = useRef(false);
  const channelsEventVersionRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const scopeActive = useSurfaceScopeActive();
  useEffect(() => {
    if (!scopeActive) setFlipGhost(null);
  }, [scopeActive]);
  const focusChannelSeqRef = useRef(0);
  const consumedInitialSecRef = useRef<string | null>(null);
  const [scrollToSecRequest, setScrollToSecRequest] = useState<{ id: string; seq: number } | null>(null);

  const secretaries = catalog.secretaries ?? [];
  const currentChief = useMemo(() => secretaries.find((s) => s.isChief) ?? null, [secretaries]);
  const totalAccounts = useMemo(() => flattenChannelAccounts(channelGroups).length, [channelGroups]);
  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(view);

  const loadChannels = useCallback(async (options?: string | { expectedPluginId?: string; throwOnError?: boolean }) => {
    const expectedPluginId = typeof options === "string" ? options : options?.expectedPluginId;
    const throwOnError = Boolean(expectedPluginId) || (typeof options === "object" && Boolean(options?.throwOnError));
    if (!bridge) {
      if (throwOnError) throw new Error(t("written.err.noBridge", "未连接到宿主。"));
      return;
    }
    const seq = ++channelsSeqRef.current;
    const startVersion = channelsEventVersionRef.current;
    setChannelsLoading(true);
    try {
      const res = await bridge.invoke<ChannelListResponse | { channels?: unknown[]; networkRouting?: NetworkRoutingConfig }>("channels.list", {});
      const raw = Array.isArray(res?.channels) ? res.channels : [];
      const normalized: ChannelPluginGroup[] = raw.map((item) => {
        const obj = item as ChannelPluginGroup | ChannelAccountItem;
        if ("accounts" in obj && Array.isArray(obj.accounts)) return obj;
        const legacy = obj as ChannelAccountItem;
        return {
          pluginId: legacy.pluginId,
          displayName: legacy.displayName ?? legacy.pluginId,
          accounts: [{ ...legacy, accountId: legacy.accountId || "default" }],
        };
      });
      if (expectedPluginId && !normalized.some(group => group.pluginId === expectedPluginId))
        throw new Error(t("written.channels.notFoundLocal", "本机渠道列表中未找到 {id}", { id: expectedPluginId }));
      if (seq !== channelsSeqRef.current) return;
      setChannelGroups(normalized);
      setNetworkRouting(res && "networkRouting" in res ? res.networkRouting : undefined);
      setChannelsError(null);
      channelsLoadedRef.current = true;
      setChannelsLoaded(true);
      if (channelsEventVersionRef.current === startVersion) {
        channelsDirtyRef.current = false;
      } else {
        channelsDirtyRef.current = true;
        if (activeRef.current) void loadChannels();
      }
    } catch (error) {
      if (throwOnError) throw error;
      if (seq === channelsSeqRef.current) {
        channelsDirtyRef.current = true;
        if (!channelsLoadedRef.current) {
          setChannelsError(error);
        } else {
          toast.push({ tone: "error", text: formatVortexError(error) });
        }
      }
    } finally {
      if (seq === channelsSeqRef.current) setChannelsLoading(false);
    }
  }, [bridge, toast]);

  useEffect(() => {
    if (!active) return;
    if (!channelsLoadedRef.current || channelsDirtyRef.current) void loadChannels();
  }, [active, loadChannels]);

  useUiEvent("hikoo.as-ai-has-written.channels.changed", () => {
    channelsEventVersionRef.current += 1;
    channelsDirtyRef.current = true;
    if (activeRef.current) void loadChannels();
  });

  useUiEvent("throne.reconnected", () => {
    channelsEventVersionRef.current += 1;
    channelsDirtyRef.current = true;
    if (activeRef.current) void loadChannels();
  });

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
      createSeqRef.current += 1;
      pendingFlipRef.current = null;
      setCreateOpen(false);
      setCreateExiting(false);
      setCreatePreferredHarness(null);
      createDirtyRef.current = false;
    }
    setDiscardConfirm(null);
    setFlipGhost(null);
    deleteDialogOpenRef.current = false;
    setDeleteDialogOpen(false);
    setDeleteTarget(null);
  }, [sectionEpoch]);

  useEffect(
    () => () => {
      createSeqRef.current += 1;
      pendingFlipRef.current = null;
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!flipGhost) return;
    const el = flipGhostRef.current?.firstElementChild as HTMLElement | null;
    if (!el || typeof el.animate !== "function") {
      setFlipGhost(null);
      return;
    }
    const dx = flipGhost.to.left - flipGhost.from.left;
    const dy = flipGhost.to.top - flipGhost.from.top;
    const sx = Math.max(0.25, flipGhost.to.width / Math.max(1, flipGhost.from.width));
    const sy = Math.max(0.4, flipGhost.to.height / Math.max(1, flipGhost.from.height));
    const anim = el.animate(
      [
        { transform: "translate3d(0, 0, 0) scale(1, 1)", opacity: 0.96 },
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`, opacity: 0.14 },
      ],
      {
        duration: 300,
        easing: "cubic-bezier(0.23, 1, 0.32, 1)",
        fill: "forwards",
      },
    );
    let cancelled = false;
    void anim.finished.catch(() => undefined).finally(() => {
      if (!cancelled) setFlipGhost(null);
    });
    return () => {
      cancelled = true;
      anim.cancel();
      setFlipGhost(null);
    };
  }, [flipGhost]);

  useEffect(() => {
    if (!initialSecretaryId) return;
    const token = `${initialSecretarySeq}:${initialSecretaryId}`;
    if (consumedInitialSecRef.current === token) return;
    if (secretaries.some((s) => s.id === initialSecretaryId)) {
      consumedInitialSecRef.current = token;
      const applyDeepLink = () => {
        createSeqRef.current += 1;
        pendingFlipRef.current = null;
        setCreateOpen(false);
        setCreateExiting(false);
        setActiveTab("mine");
        setMarketOpen("none");
        setFilter((prev) =>
          prev.query.trim() || Object.keys(prev.values).length > 0
            ? { ...EMPTY_FILTER_STATE, sort: prev.sort }
            : prev,
        );
        setSelectedSecId(initialSecretaryId);
        setMode((prev) => (prev === "list" ? "split" : prev));
        setMobileView("detail");
        setScrollToSecRequest({ id: initialSecretaryId, seq: initialSecretarySeq });
      };
      // #20/#73: switching to the same secretary (e.g. Enable -> basic/identity focus) must never be blocked;
      // switching to a different secretary or leaving a dirty create form goes through the unsaved guard.
      if (!createOpenRef.current && selectedSecIdRef.current === initialSecretaryId) {
        applyDeepLink();
      } else {
        guardInitialTabRef.current(applyDeepLink);
      }
    }
  }, [initialSecretaryId, initialSecretarySeq, secretaries]);

  useEffect(() => {
    if (!scrollToSecRequest || activeTab !== "mine" || marketOpen !== "none") return;
    scrollCardKeyIntoView(listWrapRef.current, scrollToSecRequest.id);
  }, [scrollToSecRequest, activeTab, marketOpen, filter, secretaries]);

  useEffect(() => {
    setSelectedSecId((prev) => reconcileSecretaryPageSelection(prev, secretaries));
    const existingIds = new Set(secretaries.map((s) => s.id));
    setChiefTarget((prev) => (prev && existingIds.has(prev.id) ? prev : null));
    setDeleteTarget((prev) => {
      if (!prev) return null;
      if (!deleteDialogOpenRef.current) return prev;
      const latest = secretaries.find((s) => s.id === prev.id);
      if (!latest || (latest.isChief && secretaries.length > 1)) {
        deleteDialogOpenRef.current = false;
        setDeleteDialogOpen(false);
        return prev;
      }
      return latest;
    });
    if (secretaries.length === 0 && !createOpenRef.current) {
      setMobileView("list");
      setDiscardConfirm(null);
    }
  }, [secretaries]);

  const refreshAll = useCallback(async () => {
    await Promise.all([onRefreshCatalog(), loadChannels()]);
  }, [onRefreshCatalog, loadChannels]);

  const handleEditorDeleted = useCallback(
    (deletedId: string) => {
      onSessionDeleted?.(secretaryListKey(deletedId));
      setSelectedSecId((prev) => (prev === deletedId ? null : prev));
      void refreshAll();
    },
    [onSessionDeleted, refreshAll],
  );

  const closeCreatePane = useCallback((after?: () => void) => {
    createSeqRef.current += 1;
    pendingFlipRef.current = null;
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    const finish = () => {
      setCreateOpen(false);
      setCreateExiting(false);
      setCreatePreferredHarness(null);
      createDirtyRef.current = false;
      after?.();
    };
    if (isReducedMotionActive()) {
      finish();
      return;
    }
    setCreateExiting(true);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      finish();
    }, 150);
  }, []);

  const guardUnsavedThen = useCallback(
    (action: () => void) => {
      if (createOpen && createDirtyRef.current) {
        setDiscardConfirm({
          title: t("written.sec.discardCreate.title", "放弃新建秘书草稿？"),
          text: t("written.sec.discardCreate.text", "当前新建表单中已有未保存内容，离开将放弃草稿，确定继续吗？"),
          confirmLabel: t("written.sec.discardCreate.confirm", "放弃并离开"),
          action,
        });
        return;
      }
      if (!createOpen && editorDirtyRef.current.dirty) {
        const listSep = locale.startsWith("en") ? ", " : "、";
        const areas = editorDirtyRef.current.labels.join(listSep);
        setDiscardConfirm({
          title: t("written.sec.discardEdit.title", "放弃未保存修改？"),
          text: areas
            ? t("written.sec.discardEdit.textWithAreas", "当前秘书存在未保存改动（{areas}），切换将放弃草稿，确定继续吗？", { areas })
            : t("written.sec.discardEdit.text", "当前秘书存在未保存改动，切换将放弃草稿，确定继续吗？"),
          confirmLabel: t("written.sec.discardEdit.confirm", "放弃并切换"),
          action,
        });
        return;
      }
      action();
    },
    [createOpen, locale],
  );

  const guardChannelOrMineLeave = useCallback(
    (action: () => void) => {
      if (marketOpen === "none" && activeTab === "mine") {
        guardUnsavedThen(() => {
          if (createOpen) {
            createSeqRef.current += 1;
            pendingFlipRef.current = null;
            setCreateOpen(false);
            setCreateExiting(false);
            createDirtyRef.current = false;
          }
          action();
        });
        return;
      }
      if (marketOpen === "none" && activeTab === "channels" && channelDirtyRef.current.dirty) {
        const listSep = locale.startsWith("en") ? ", " : "、";
        const areas = channelDirtyRef.current.labels.join(listSep);
        setDiscardConfirm({
          title: t("written.sec.discardEdit.title", "放弃未保存修改？"),
          text: areas
            ? t("written.sec.discardChannel.textWithAreas", "当前外部渠道账号存在未保存改动（{areas}），切换页签将放弃草稿，确定继续吗？", { areas })
            : t("written.sec.discardChannel.text", "当前外部渠道账号存在未保存改动，切换页签将放弃草稿，确定继续吗？"),
          confirmLabel: t("written.sec.discardEdit.confirm", "放弃并切换"),
          action,
        });
        return;
      }
      action();
    },
    [activeTab, createOpen, guardUnsavedThen, locale, marketOpen],
  );
  guardInitialTabRef.current = guardChannelOrMineLeave;

  const openCreatePane = useCallback(() => {
    if (createOpen && !createExiting) {
      if (mode === "list") setMode("split");
      setMobileView("detail");
      return;
    }
    guardUnsavedThen(() => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      createSeqRef.current += 1;
      pendingFlipRef.current = null;
      setJustCreatedId(null);
      setCreatePreferredHarness(null);
      setCreateExiting(false);
      setCreateOpen(true);
      if (mode === "list") setMode("split");
      setMobileView("detail");
    });
  }, [createOpen, createExiting, mode, guardUnsavedThen]);

  useEffect(() => {
    if (!onboardingCreateRequest || onboardingCreateRequest.seq <= handledOnboardingCreateSeqRef.current) return;
    handledOnboardingCreateSeqRef.current = onboardingCreateRequest.seq;
    onOnboardingCreateHandled?.(onboardingCreateRequest.seq);
    const effectiveSeq = catalogSuccessSeq ?? (loaded ? 1 : 0);
    const harnessReadyInCatalog = onboardingCreateRequest.selectedHarnessId
      ? catalog.identities.some(
          (item) => item.ref.harness === onboardingCreateRequest.selectedHarnessId && !item.ref.identity,
        )
      : catalog.identities.length > 0;
    const requiredCatalogSeq =
      effectiveSeq <= 0 ? 1 : harnessReadyInCatalog ? effectiveSeq : effectiveSeq + 1;
    setActiveTab("mine");
    setMarketOpen("none");
    if (createOpen && !createExiting) {
      if (!createDirtyRef.current) {
        setCreatePreferredHarness({
          seq: onboardingCreateRequest.seq,
          harnessId: onboardingCreateRequest.selectedHarnessId,
          requiredCatalogSeq,
        });
      }
      if (mode === "list") setMode("split");
      setMobileView("detail");
      return;
    }
    guardUnsavedThen(() => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      createSeqRef.current += 1;
      pendingFlipRef.current = null;
      setJustCreatedId(null);
      setCreatePreferredHarness({
        seq: onboardingCreateRequest.seq,
        harnessId: onboardingCreateRequest.selectedHarnessId,
        requiredCatalogSeq,
      });
      setCreateExiting(false);
      setCreateOpen(true);
      if (mode === "list") setMode("split");
      setMobileView("detail");
    });
  }, [
    onboardingCreateRequest,
    onOnboardingCreateHandled,
    catalog.identities,
    catalogSuccessSeq,
    loaded,
    createOpen,
    createExiting,
    mode,
    guardUnsavedThen,
  ]);

  const handleOnboardingSecretaryNotice = useCallback(
    (text: string) => {
      toast.push({ tone: "info", text });
    },
    [toast],
  );

  const requestCancelCreate = useCallback(() => {
    if (!createOpen || createExiting) return;
    guardUnsavedThen(() => {
      closeCreatePane(() => {
        if (tier === "mobile") setMobileView("list");
      });
    });
  }, [createOpen, createExiting, guardUnsavedThen, closeCreatePane, tier]);

  const handleCreateSecretary = async (payload: SecretaryConfigPayload, sourceRect: DOMRect | null) => {
    if (!bridge) throw new Error(t("written.err.noBridge", "未连接到宿主。"));
    const seq = createSeqRef.current;
    const identityLabel = createDraftPreview.identityName;
    const created = await bridge.invoke<{ config: SecretaryConfig }>("secretary.create", { ...payload });
    const createdName = secretaryDisplayName(created.config, standardIdentities, created.config.id);
    const stillActive = () => createSeqRef.current === seq && createOpenRef.current;
    if (!stillActive()) {
      await refreshAll();
      onStatus(t("written.sec.createdStatus", "已新建秘书「{name}」。", { name: createdName }));
      return;
    }
    await refreshAll();
    if (!stillActive()) {
      onStatus(t("written.sec.createdStatus", "已新建秘书「{name}」。", { name: createdName }));
      return;
    }
    if (!isReducedMotionActive() && sourceRect && sourceRect.width > 0) {
      pendingFlipRef.current = {
        id: created.config.id,
        name: secretaryDisplayName(created.config, standardIdentities, payload.name || created.config.id),
        avatar: resolveSecretaryAvatar(created.config, standardIdentities) ?? "",
        identityName: identityLabel,
        from: {
          left: sourceRect.left,
          top: sourceRect.top,
          width: sourceRect.width,
          height: Math.min(sourceRect.height, 84),
        },
      };
    }
    if (filter.query.trim() || Object.keys(filter.values).length > 0) {
      setFilter((prev) => ({ query: "", values: {}, sort: prev.sort }));
    }
    createDirtyRef.current = false;
    setCreateExiting(false);
    setCreateOpen(false);
    setSelectedSecId(created.config.id);
    setJustCreatedId(created.config.id);
    if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
    justCreatedTimerRef.current = window.setTimeout(() => {
      justCreatedTimerRef.current = null;
      if (pendingFlipRef.current?.id === created.config.id) pendingFlipRef.current = null;
      setJustCreatedId(null);
    }, 550);
    if (mode === "list") setMode("split");
    setMobileView("detail");
    onStatus(t("written.sec.createdStatus", "已新建秘书「{name}」。", { name: createdName }));
    const createdReady = isSecretaryIdentityReady(created.config, standardIdentities, adapterCapabilities);
    if (createdReady) {
      toast.push({
        tone: "ok",
        title: t("written.sec.createdToastTitle", "秘书已创建"),
        text: t("written.sec.createdToastText", "「{name}」已创建，现可去私聊或继续编辑人格、记忆与关联配置", {
          name: createdName,
        }),
        durationMs: 5500,
        action: {
          label: t("written.sec.openChat", "去私聊"),
          onClick: () =>
            onNavigateSection({ pageId: "written-chat", section: "chat", secretaryId: created.config.id }),
        },
      });
    } else {
      toast.push({
        tone: "info",
        title: t("written.sec.createdDraftToastTitle", "已创建秘书草稿"),
        text: t("written.sec.createdDraftToastText", "已创建秘书草稿「{name}」，绑定可用身份后即可开始对话", {
          name: createdName,
        }),
        durationMs: 5500,
      });
    }
  };

  const { quotaMap, quotaAccounts, adapterCapabilities, openScanHarness } = useWrittenIdentityContext();
  const { options: richIdentityOptions } = useMemo(
    () => toInteractiveIdentityOptions(standardIdentities, quotaMap, adapterCapabilities, undefined, undefined, quotaAccounts),
    [standardIdentities, quotaMap, quotaAccounts, adapterCapabilities],
  );

  const { filterFields, userTagSuggestions } = useMemo(() => {
    const tagSet = new Set<string>();
    let localOriginCount = 0;
    let marketOriginCount = 0;
    for (const sec of secretaries) {
      for (const t of sec.userTags ?? []) if (t.trim()) tagSet.add(t.trim());
      if (sec.fromMarket || sec.market) marketOriginCount += 1;
      else localOriginCount += 1;
    }
    const tags = [...tagSet].sort((a, b) => a.localeCompare(b, locale));
    const originField = buildOriginFilterField(localOriginCount, marketOriginCount);
    const fields: FilterField[] = [
      ...(originField ? [originField] : []),
      {
        id: "status",
        label: t("written.filter.status", "状态"),
        quick: true,
        options: [
          { value: "enabled", label: t("written.filter.enabled", "已启用") },
          { value: "disabled", label: t("written.filter.disabled", "已停用") },
        ],
      },
      {
        id: "channels",
        label: t("written.sec.tabChannels", "外部渠道"),
        options: [
          { value: "bound", label: t("written.filter.channelBound", "已挂渠道") },
          { value: "unbound", label: t("written.filter.channelUnbound", "未挂渠道") },
        ],
      },
    ];
    if (tags.length > 0) {
      fields.push({
        id: "userTag",
        label: t("written.filter.userTags", "我的标签"),
        options: tags.map((value) => ({ value, label: value })),
      });
    }
    return { filterFields: fields, userTagSuggestions: tags };
  }, [secretaries, locale]);

  const sortOptions = useMemo<FilterSortOption[]>(
    () => buildSecretarySortOptions(),
    [locale],
  );

  const filteredSecretaries = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const originFilter = filter.values.origin ?? [];
    const statusFilter = filter.values.status ?? [];
    const chanFilter = filter.values.channels ?? [];
    const tagFilter = filter.values.userTag ?? [];

    const matched = secretaries.filter((sec) => {
      const isMarket = Boolean(sec.fromMarket || sec.market);
      if (originFilter.length > 0 && !originFilter.includes(isMarket ? "market" : "local")) return false;
      if (statusFilter.length > 0) {
        const key = sec.enabled ? "enabled" : "disabled";
        if (!statusFilter.includes(key)) return false;
      }
      const chCount = sec.channelCount ?? 0;
      if (chanFilter.length > 0) {
        const key = chCount > 0 ? "bound" : "unbound";
        if (!chanFilter.includes(key)) return false;
      }
      if (tagFilter.length > 0 && !tagFilter.some((t) => (sec.userTags ?? []).includes(t))) return false;
      if (!q) return true;
      return [
        secretaryDisplayName(sec, standardIdentities),
        sec.name,
        sec.id,
        sec.identity ?? "",
        sec.harness ?? "",
        sec.bio ?? "",
        sec.soulSummary?.title ?? "",
        sec.soulSummary?.persona ?? "",
        ...(sec.soulSummary?.guidelines ?? []),
        ...(sec.marketCategories ?? []),
        ...(sec.userTags ?? []),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });

    return [...matched].sort((a, b) => {
      if (filter.sort === "groups") return b.groupCount - a.groupCount || a.name.localeCompare(b.name);
      if (filter.sort === "channels") return (b.channelCount ?? 0) - (a.channelCount ?? 0) || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
  }, [secretaries, filter]);

  const secretaryNames = useMemo(() => new Map(secretaries.map((s) => [s.id, s.name])), [secretaries]);
  const deleteTargetTakeover = useMemo(
    () => (deleteTarget ? resolveDeleteTakeoverSecretary(secretaries, deleteTarget.id) : null),
    [deleteTarget, secretaries],
  );
  const deleteDialogCopy = useMemo(() => {
    if (!deleteTarget) return null;
    const affected = affectedChannelAccountsForSecretary(channelGroups, deleteTarget.id);
    const channelsIncomplete = !channelsLoaded || channelGroups.some((g) => Boolean(g.error));
    return buildSecretaryDeleteDialogCopy({
      secretaryName: deleteTarget.name?.trim() || deleteTarget.id,
      affectedAccounts: affected,
      fallbackChannelCount: channelsIncomplete ? deleteTarget.channelCount : undefined,
      takeoverSecretary: deleteTargetTakeover,
    });
  }, [deleteTarget, channelGroups, channelsLoaded, deleteTargetTakeover, locale]);

  const renderSecretaryCard = (sec: SecretarySummary): WorkbenchCardProps => {
    const displayName = secretaryDisplayName(sec, standardIdentities);
    const setup = inspectSecretarySetup(sec, standardIdentities, adapterCapabilities);
    const hardBlocked = setup.pending && !setup.hasUsableFallback;
    const tone = hardBlocked
      ? "waiting"
      : sec.enabled
        ? toneForSecretaryState(sec.state, sec.busy)
        : setup.hasUsableFallback
          ? "info"
          : "idle";
    const statusText = hardBlocked
      ? t("written.sec.statusPending", "待配置")
      : !sec.enabled
        ? setup.hasUsableFallback
          ? t("written.sec.statusFallbackReady", "未启用 · 替补可用")
          : t("written.sec.statusDisabled", "已停用")
        : labelForSecretaryState(sec.state, sec.busy);

    const modeBadge = approvalModeBadge(sec);
    const matchedIdentity = sec.identity
      ? standardIdentities.find((item) => !item.default && item.ref?.identity === sec.identity) ??
        standardIdentities.find((item) => item.ref?.identity === sec.identity)
      : sec.harness
        ? standardIdentities.find((item) => item.default && item.ref?.harness === sec.harness) ??
          standardIdentities.find((item) => !item.ref?.identity && item.ref?.harness === sec.harness)
        : undefined;
    const effectiveExecPerm = resolveEffectivePermissionMode(sec);
    const secCap = matchedIdentity?.targetId ? adapterCapabilities?.[matchedIdentity.targetId] : undefined;
    const secPermUnsupported = Boolean(
      effectiveExecPerm &&
        secCap &&
        !evaluatePermissionModeSupport(effectiveExecPerm, { permissionModes: secCap.permissionModes }).supported,
    );
    const execPermBadge = effectiveExecPerm
      ? secPermUnsupported
        ? t("written.perm.badgeUnsupported", "{mode} · 按引擎默认", {
            mode: permissionModeBadgeLabel(effectiveExecPerm),
          })
        : permissionModeBadgeLabel(effectiveExecPerm)
      : null;
    const patrolBadge =
      sec.patrolIntervalMinutes && sec.patrolIntervalMinutes > 0
        ? t("written.sec.card.patrolTag", "巡检 {minutes}m", { minutes: sec.patrolIntervalMinutes })
        : null;
    const hasUserTags = (sec.userTags?.length ?? 0) > 0;
    const isMarket = Boolean(sec.fromMarket || sec.market);
    const chiefBadge = t("written.sec.chief.badge", "秘书长");
    const badge = originBadgeLabel({ fromMarket: isMarket, prefix: sec.isChief ? chiefBadge : undefined });
    const fallbackTag = sec.fallbackStatus?.active
      ? sec.fallbackStatus.originRecovered
        ? t("written.fallback.sec.cardRecoveredTag", "原身份已恢复")
        : t("written.fallback.badge.active", "顶班中")
      : null;
    const hasSoulPreview = Boolean(sec.soulSummary);
    const soulComposition = hasSoulPreview ? <SecretarySoulPreview soul={sec.soulSummary} /> : undefined;
    const runtimeTags = [
      ...(fallbackTag ? [fallbackTag] : []),
      ...(sec.hasMemory ? [t("written.sec.card.memoryTag", "记忆")] : []),
      ...(execPermBadge ? [execPermBadge] : []),
      ...(modeBadge ? [modeBadge] : []),
      ...(patrolBadge ? [patrolBadge] : []),
    ];
    const identityLabel = matchedIdentity
      ? formatIdentityDisplayName(matchedIdentity.name)
      : sec.identity || sec.harness
        ? setup.pending
          ? t("written.sec.card.pendingIdentity", "待配身份")
          : t("written.sec.unknownIdentity", "已配置身份")
        : t("written.sec.card.noIdentity", "未选身份");
    const countsLabel = formatSecretaryCardCounts(sec.groupCount, sec.channelCount ?? 0);

    return {
      title: displayName,
      leading: (
        <FallbackAvatarBadge
          source={{
            identity: sec.identity,
            harness: sec.harness,
            avatar: sec.avatar,
            fallbackOrigin: sec.fallbackOrigin,
          }}
          fallbackStatus={sec.fallbackStatus}
          identities={standardIdentities}
          src={resolveSecretaryAvatar(sec, standardIdentities)}
          name={displayName}
          tone="gold"
        />
      ),
      meta: `${identityLabel}${fallbackTag ? ` · ${fallbackTag}` : ""} · ${countsLabel}${modeBadge ? ` · ${modeBadge}` : ""}${patrolBadge ? ` · ${patrolBadge}` : ""}`,
      badge,
      status: { tone, label: statusText },
      summary: sec.bio?.trim()
        ? sec.bio
        : hasSoulPreview
          ? undefined
          : t("written.sec.defaultSummary", "个人 AI 秘书 · 支持独立 Soul 人格、个人记忆与多外部渠道账号分身"),
      composition: soulComposition,
      tags: hasUserTags ? undefined : runtimeTags,
      footer: hasUserTags ? (
        <DualTagStrip userTags={sec.userTags} max={5} />
      ) : undefined,
      metrics: [
        {
          label: t("written.sec.card.metricGroupsLabel", "负责项目组"),
          value: t("written.sec.card.countUnit", "{count} 个", { count: sec.groupCount }),
        },
        {
          label: t("written.sec.card.metricChannelsLabel", "挂载渠道账号"),
          value: t("written.sec.card.countUnit", "{count} 个", { count: sec.channelCount ?? 0 }),
        },
        ...(sec.pendingApprovals > 0
          ? [
              {
                label: t("written.sec.card.metricApprovalsLabel", "待批复"),
                value: t("written.sec.card.approvalUnit", "{count} 项", { count: sec.pendingApprovals }),
              },
            ]
          : []),
      ],
    };
  };


  const effectiveSelectedSecId = useMemo(() => {
    if (selectedSecId && filteredSecretaries.some((s) => s.id === selectedSecId)) return selectedSecId;
    if (selectedSecId && editorDirty && secretaries.some((s) => s.id === selectedSecId)) return selectedSecId;
    return reconcileSecretaryPageSelection(null, filteredSecretaries);
  }, [filteredSecretaries, selectedSecId, editorDirty, secretaries]);

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current;
    if (!pending || createOpen) return;
    if (selectedSecId !== pending.id) {
      pendingFlipRef.current = null;
      return;
    }
    if (!filteredSecretaries.some((s) => s.id === pending.id)) return;
    pendingFlipRef.current = null;
    if (isReducedMotionActive()) return;
    const wrap = listWrapRef.current;
    if (!wrap) return;
    const cells = wrap.querySelectorAll<HTMLElement>(".paper-cardlist-cell[data-card-key]");
    let cardEl: HTMLElement | null = null;
    for (const cell of Array.from(cells)) {
      if (cell.dataset.cardKey === pending.id) {
        cardEl = cell;
        break;
      }
    }
    if (!cardEl) return;
    const panel = wrap.closest<HTMLElement>(".sld-list-panel") ?? wrap;
    if (panel.getAttribute("aria-hidden") === "true") return;
    const panelRect = panel.getBoundingClientRect();
    const targetRect = cardEl.getBoundingClientRect();
    const visibleInList =
      targetRect.width > 0 &&
      targetRect.height > 0 &&
      panelRect.width > 0 &&
      panelRect.height > 0 &&
      targetRect.bottom > panelRect.top &&
      targetRect.top < panelRect.bottom &&
      targetRect.right > panelRect.left &&
      targetRect.left < panelRect.right;
    if (!visibleInList) return;
    setFlipGhost({
      name: pending.name,
      avatar: pending.avatar,
      identityName: pending.identityName,
      from: pending.from,
      to: {
        left: targetRect.left,
        top: targetRect.top,
        width: targetRect.width,
        height: targetRect.height,
      },
    });
  }, [createOpen, selectedSecId, filteredSecretaries]);

  const mobileBack = tier === "mobile" ? () => setMobileView("list") : undefined;

  const openSecretaryMarket = useCallback(() => {
    guardUnsavedThen(() => {
      if (createOpen) {
        createSeqRef.current += 1;
        pendingFlipRef.current = null;
        setCreateOpen(false);
        setCreateExiting(false);
        createDirtyRef.current = false;
      }
      setMarketOpen("mine");
      clearStaleSubViewHash("secretary");
    });
  }, [createOpen, guardUnsavedThen, setMarketOpen]);

  const mySecretariesContent = (
    <div className="sp-instrument written-instrument" id="written-secretaries">
      <ListDetailLayout
        workbench
        persistKey="hikoo.split.secretary"
        listTitle={t("written.sec.tabMine", "我的秘书")}
        listCount={secretaries.length}
        listLoading={!loaded}
        detailLoading={!loaded && !createOpen && !effectiveSelectedSecId}
        splitShare={tier === "tablet" ? 42 : 30}
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
        detailSwapKey={createOpen ? "create" : effectiveSelectedSecId ?? "empty"}
        listActions={
          <>
            <Button size="small" data-action="open-secretary-market" onClick={openSecretaryMarket}>
              <Icon name="globe" />
              <span>{t("written.market.installFromMarket", "从市场安装")}</span>
            </Button>
            <Button size="small" variant="primary" onClick={openCreatePane}>
              <Icon name="plus" />
              <span>{t("written.sec.new", "新建秘书")}</span>
            </Button>
          </>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={filterFields}
            sorts={sortOptions}
            searchPlaceholder={t("written.sec.searchPh", "搜索秘书或标签…")}
            resultCount={filteredSecretaries.length}
            density={density}
            onDensityChange={setDensity}
          />
        }
        list={
          <div ref={listWrapRef} className="wsc-list-wrap">
            <WorkbenchList
              items={filteredSecretaries}
              getKey={(sec) => sec.id}
              loading={!loaded}
              loadingLabel={t("written.sec.list.loading", "正在读取秘书列表…")}
              card={renderSecretaryCard}
              selectedKey={createOpen ? null : effectiveSelectedSecId}
              density={density}
              justCreatedKey={justCreatedId}
              draft={
                createOpen ? (
                  <PaperDraftCard
                    title={createDraftPreview.name}
                    meta={t("written.sec.draftCardMeta", "新建秘书 · {identity}", {
                      identity: createDraftPreview.identityName,
                    })}
                    leading={
                      <AvatarBadge
                        src={createDraftPreview.avatar || undefined}
                        name={createDraftPreview.name}
                        tone="gold"
                      />
                    }
                    exiting={createExiting}
                  />
                ) : undefined
              }
              onOpen={(sec) => {
                if (createOpen) {
                  guardUnsavedThen(() => {
                    closeCreatePane(() => {
                      setJustCreatedId(null);
                      setSelectedSecId(sec.id);
                      if (mode === "list") setMode("split");
                      setMobileView("detail");
                    });
                  });
                  return;
                }
                if (sec.id === effectiveSelectedSecId) {
                  if (mode === "list") setMode("split");
                  setMobileView("detail");
                  return;
                }
                guardUnsavedThen(() => {
                  setJustCreatedId(null);
                  setSelectedSecId(sec.id);
                  if (mode === "list") setMode("split");
                  setMobileView("detail");
                });
              }}
              empty={
                createOpen ? <span hidden /> : (
                  <EmptyState
                    inline
                    title={
                      secretaries.length
                        ? t("written.sec.list.noMatchTitle", "没有匹配的秘书")
                        : t("written.sec.list.emptyTitle", "还没有配置秘书")
                    }
                    text={
                      secretaries.length
                        ? t("written.sec.list.noMatchText", "调整筛选条件或关键词试试。")
                        : t(
                            "written.sec.list.emptyText",
                            "点上方「新建秘书」，打造专属人格与手机渠道分身，或在右侧直接从市场安装现成模板。",
                          )
                    }
                  />
                )
              }
            />
          </div>
        }
        detail={
          createOpen ? (
            <SecretaryCreatePane
              identities={standardIdentities}
              existingSecretaryIds={secretaries.map((s) => s.id)}
              willBeChief={secretaries.length === 0}
              catalogLoaded={loaded}
              catalogSuccessSeq={catalogSuccessSeq}
              preferredHarnessRequest={createPreferredHarness}
              onOnboardingNotice={handleOnboardingSecretaryNotice}
              active={active && activeTab === "mine" && marketOpen !== "mine"}
              exiting={createExiting}
              onBack={tier === "mobile" ? requestCancelCreate : undefined}
              onCancel={requestCancelCreate}
              onPreviewChange={setCreateDraftPreview}
              onDirtyChange={handleCreateDirtyChange}
              onCreate={handleCreateSecretary}
            />
          ) : effectiveSelectedSecId ? (
            <SecretaryDetailEditor
              key={`${effectiveSelectedSecId}:${detailReloadTick}`}
              secretaryId={effectiveSelectedSecId}
              groups={catalog.groups}
              listPrefs={catalog.listPrefs}
              catalogLoaded={loaded}
              secretaries={secretaries}
              identities={standardIdentities}
              channelGroups={channelGroups}
              refreshSignal={secretarySignal + detailReloadTick}
              justCreated={effectiveSelectedSecId === justCreatedId}
              initialSubTab={effectiveSelectedSecId === initialSecretaryId ? initialSecretarySubTab : null}
              focusTarget={effectiveSelectedSecId === initialSecretaryId ? initialSecretaryFocus : null}
              focusTargetSeq={effectiveSelectedSecId === initialSecretaryId ? initialSecretarySeq : 0}
              userTagSuggestions={userTagSuggestions}
              onBack={mobileBack}
              onRefreshAll={refreshAll}
              onOpenChannelTab={(focusKey) => {
                guardUnsavedThen(() => {
                  if (focusKey) setFocusChannel({ key: focusKey, seq: ++focusChannelSeqRef.current });
                  setMarketOpen("none");
                  setActiveTab("channels");
                  clearStaleSubViewHash("secretary");
                });
              }}
              onOpenEvaluate={
                isEvaluationFeatureEnabled()
                  ? (id) => {
                      if (!isEvaluationFeatureEnabled() || !bridge) return;
                      void bridge
                        .invoke("shell.overlay.setEvaluation", {
                          open: true,
                          request: {
                            action: "secretary",
                            itemId: id,
                            returnPageId: "written-secretary",
                          },
                        })
                        .catch(() => undefined);
                    }
                  : undefined
              }
              onOpenPublish={(detail) => {
                void openMarketPublishOverlay(bridge, {
                  mode: "secretary_template",
                  localId: detail.config.id,
                  allowedTypes: ["secretary_template"],
                  returnPageId: "written-secretary",
                  onFallback: () => {
                    const msg = t("written.market.publishOverlayUnavailable", "官方市场插件未启用，无法打开发布窗口。");
                    onStatus(msg, true);
                    toast.push({ tone: "warn", text: msg });
                  },
                });
              }}
              onDirtyChange={handleEditorDirtyChange}
              onNavigateSection={onNavigateSection}
              onDeleted={handleEditorDeleted}
              onStatus={onStatus}
            />
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                title={
                  richIdentityOptions.length > 0
                    ? t("written.sec.empty.title", "个人秘书与外部渠道")
                    : t("written.sec.empty.noEngineTitle", "先连上一个能聊天的 AI 工具")
                }
                text={
                  richIdentityOptions.length > 0
                    ? t(
                        "written.sec.empty.text",
                        "支持多位独立人格与长期记忆的个人秘书，可按需接入多款外部聊天渠道并统筹负责项目组。",
                      )
                    : t(
                        "written.sec.empty.noEngineText",
                        "还没有能用来和秘书聊天的 AI 工具。先扫描电脑上已装的 AI 工具并确认信任，就能创建私人秘书。",
                      )
                }
                actions={
                  richIdentityOptions.length > 0 ? (
                    <>
                      <Button variant="primary" onClick={openCreatePane}>
                        <Icon name="plus" />
                        <span>{t("written.sec.new", "新建秘书")}</span>
                      </Button>
                      <Button data-action="open-secretary-market" onClick={openSecretaryMarket}>
                        <Icon name="globe" />
                        <span>{t("written.market.installFromMarket", "从市场安装")}</span>
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="primary" onClick={() => openScanHarness(() => false)}>
                        <Icon name="search" />
                        <span>{t("written.empty.scanEngine", "扫描本机 AI 工具")}</span>
                      </Button>
                      <Button onClick={openCreatePane}>
                        <Icon name="plus" />
                        <span>{t("written.sec.new", "新建秘书")}</span>
                      </Button>
                      <Button data-action="open-secretary-market" onClick={openSecretaryMarket}>
                        <Icon name="globe" />
                        <span>{t("written.market.installFromMarket", "从市场安装")}</span>
                      </Button>
                    </>
                  )
                }
              />
            </div>
          )
        }
      />

      <ConfirmDialog
        open={Boolean(chiefTarget)}
        title={t("written.sec.chief.confirmTitle", "将「{name}」设为唯一秘书长？", {
          name: chiefTarget?.name ?? "",
        })}
        text={
          currentChief && chiefTarget && currentChief.id !== chiefTarget.id
            ? t(
                "written.sec.chief.confirmText",
                "全应用仅设 1 位秘书长。移交后，「{name}」将拥有本应用全部管理权限（含全部 6 个权限域、管理其他秘书与自管理）；原秘书长「{prev}」将立即降级为普通秘书（仅管理自身与名下项目组），其队列中未执行的全局待审提案将同步失效。",
                { name: chiefTarget.name, prev: currentChief.name },
              )
            : t(
                "written.sec.chief.confirmTextNoPrev",
                "移交后，「{name}」将作为唯一秘书长拥有本应用全部管理权限（含全部 6 个权限域、管理其他秘书与自管理），其余秘书仅限管理自身设定与名下项目组。",
                { name: chiefTarget?.name ?? "" },
              )
        }
        confirmLabel={t("written.sec.chief.confirmOk", "确认移交秘书长")}
        cancelLabel={t("written.action.cancel", "取消")}
        busy={chiefBusy}
        onConfirm={() => {
          if (!bridge || !chiefTarget || chiefBusy) return;
          const target = chiefTarget;
          setChiefBusy(true);
          void bridge
            .invoke("secretary.setChief", { secretaryId: target.id })
            .then(async () => {
              setChiefTarget(null);
              await refreshAll();
              setDetailReloadTick((n) => n + 1);
              const okMsg = t("written.sec.chief.promoted", "已将「{name}」设为唯一秘书长。", { name: target.name });
              onStatus(okMsg);
              toast.push({ tone: "ok", text: okMsg, sound: "stamp" });
            })
            .catch((err) => {
              const msg = formatVortexError(err);
              onStatus(msg, true);
              toast.push({ tone: "error", text: msg });
            })
            .finally(() => {
              setChiefBusy(false);
            });
        }}
        onCancel={() => {
          if (!chiefBusy) setChiefTarget(null);
        }}
      />

      <ConfirmDialog
        open={deleteDialogOpen && Boolean(deleteTarget)}
        danger
        busy={deleteBusy}
        title={deleteDialogCopy?.title}
        text={deleteDialogCopy?.text}
        confirmLabel={deleteDialogCopy?.confirmLabel}
        cancelLabel={deleteDialogCopy?.cancelLabel}
        onCancel={() => {
          if (deleteBusy) return;
          deleteDialogOpenRef.current = false;
          setDeleteDialogOpen(false);
        }}
        onExited={() => {
          if (!deleteDialogOpenRef.current) setDeleteTarget(null);
        }}
        onConfirm={async () => {
          if (!bridge || !deleteTarget || deleteBusy) return;
          const target = deleteTarget;
          const targetName = target.name?.trim() || target.id;
          const fallbackTakeover = deleteTargetTakeover
            ? deleteTargetTakeover.name?.trim() || deleteTargetTakeover.id
            : null;
          setDeleteBusy(true);
          try {
            const res = await bridge.invoke<SecretaryDeleteResponse>("secretary.delete", {
              secretaryId: target.id,
            });
            deleteDialogOpenRef.current = false;
            setDeleteDialogOpen(false);
            onSessionDeleted?.(secretaryListKey(target.id));
            const settled = await Promise.allSettled([
              onRefreshCatalog({ throwOnError: true }),
              loadChannels({ throwOnError: true }),
            ]);
            const refreshFailed = settled.some((entry) => entry.status === "rejected");
            const statusText = formatSecretaryDeletedStatus(
              targetName,
              res?.unboundChannels,
              fallbackTakeover,
              { refreshFailed, secretaryNames },
            );
            onStatus(statusText, refreshFailed);
            toast.push({ tone: refreshFailed ? "warn" : "ok", text: statusText });
          } catch (err) {
            deleteDialogOpenRef.current = false;
            setDeleteDialogOpen(false);
            const msg = formatVortexError(err);
            onStatus(msg, true);
            toast.push({ tone: "error", text: msg });
          } finally {
            setDeleteBusy(false);
          }
        }}
      />

      {scopeActive && flipGhost && (
        <PopoverPortal>
          <div ref={flipGhostRef} style={{ display: "contents" }}>
            <PaperDraftCard
              ghost
              title={flipGhost.name}
              meta={flipGhost.identityName}
              leading={
                <AvatarBadge
                  src={flipGhost.avatar || undefined}
                  name={flipGhost.name}
                  tone="gold"
                />
              }
              style={{
                left: `${flipGhost.from.left}px`,
                top: `${flipGhost.from.top}px`,
                width: `${flipGhost.from.width}px`,
                height: `${flipGhost.from.height}px`,
              }}
            />
          </div>
        </PopoverPortal>
      )}
    </div>
  );


  const openLocalSecretary = (secId: string) => {
    setMarketOpen("none");
    setSelectedSecId(secId);
    setActiveTab("mine");
    clearStaleSubViewHash("secretary");
    if (mode === "list") setMode("split");
    setMobileView("detail");
  };

  const openLocalChannel = (pluginId?: string) => {
    setMarketOpen("none");
    if (pluginId) setFocusChannel({ key: pluginId, seq: ++focusChannelSeqRef.current });
    setActiveTab("channels");
    clearStaleSubViewHash("secretary");
    void loadChannels();
  };

  const secretaryMarketContent = (
    <SubPageShell
      backLabel={t("written.sec.backToMinePlain", "返回我的秘书")}
      onBack={() => {
        setMarketOpen("none");
        clearStaleSubViewHash("secretary");
      }}
      title={t("written.sec.marketTitle", "秘书市场")}
    >
      <MarketPanel
        bookmark="secretary"
        active={active && marketOpen === "mine"}
        onInstalled={async ({ target }) => {
          if (!bridge) throw new Error(t("written.err.noBridge", "未连接到宿主。"));
          const ids = target.targets.filter((row) => row.kind === "secretary").map((row) => row.id);
          if (!ids.length) throw new Error(t("written.sec.installMissingReceiptId", "采用回执缺少本机秘书 ID。"));
          const { secretaries: listed } = await bridge.invoke<CatalogResponse>("groups.list", {});
          const missing = ids.find((id) => !listed?.some((row) => row.id === id));
          if (missing) throw new Error(t("written.sec.installNotFoundLocal", "本机秘书列表中未找到 {id}", { id: missing }));
          try {
            await onRefreshCatalog({ throwOnError: true });
          } catch {
            const warnText = t("written.sec.installedRefreshWarn", "秘书已安装，但全局目录刷新失败，请稍后手动刷新。");
            onStatus(warnText, true);
            toast.push({ tone: "warn", text: warnText });
          }
        }}
        renderPostInstallActions={(pkg) => {
          const secTargets = pkg.targets.filter((row) => row.kind === "secretary");
          return secTargets.map((row) => (
            <Button
              key={`handoff-${row.id}`}
              size="small"
              variant="primary"
              onClick={() => openLocalSecretary(row.id)}
            >
              {t("written.sec.postInstallConfigure", "前往秘书页配置并启用")}
            </Button>
          ));
        }}
        onViewLocal={(target) => {
          if (target.kind === "secretary") openLocalSecretary(target.id);
        }}
        onUninstallLocal={async (target) => {
          if (!bridge || target.kind !== "secretary") return;
          const summary = secretaries.find((s) => s.id === target.id);
          const targetName = summary?.name?.trim() || target.id;
          const res = await bridge.invoke<{ unboundChannels?: SecretaryDeleteResponse["unboundChannels"] }>("market.uninstall", {
            type: "secretary_template",
            localId: target.id,
          });
          setSelectedSecId((prev) => (prev === target.id ? null : prev));
          onSessionDeleted?.(secretaryListKey(target.id));
          const settled = await Promise.allSettled([
            onRefreshCatalog({ throwOnError: true }),
            loadChannels({ throwOnError: true }),
          ]);
          const failed = settled.some((entry) => entry.status === "rejected");
          const unboundChannels =
            Array.isArray(res?.unboundChannels) && res.unboundChannels.length > 0 ? res.unboundChannels : undefined;
          if (failed || unboundChannels) {
            const takeover = unboundChannels ? resolveDeleteTakeoverSecretary(secretaries, target.id) : null;
            const fallbackTakeover = takeover ? takeover.name?.trim() || takeover.id : null;
            const statusText = formatSecretaryDeletedStatus(
              targetName,
              unboundChannels,
              fallbackTakeover,
              { action: "uninstall", refreshFailed: failed, secretaryNames },
            );
            onStatus(statusText, failed);
            toast.push({ tone: failed ? "warn" : "info", text: statusText });
          }
        }}
      />
    </SubPageShell>
  );

  const channelMarketContent = (
    <SubPageShell
      backLabel={t("written.channels.backToListPlain", "返回外部渠道")}
      onBack={() => {
        setMarketOpen("none");
        clearStaleSubViewHash("secretary");
      }}
      title={t("written.channels.marketTitle", "外部渠道市场")}
    >
      <MarketPanel
        bookmark="channel"
        active={active && marketOpen === "channels"}
        onInstalled={async ({ target }) => {
          if (!target.pluginRelease) {
            throw new Error(t("written.channels.missingPluginReceipt", "渠道回执缺少插件信息。"));
          }
          await loadChannels(target.pluginRelease.pluginId);
          try {
            await onRefreshCatalog({ throwOnError: true });
          } catch {
            const warnText = t("written.channels.installedRefreshWarn", "渠道已安装，但全局目录刷新失败，请稍后手动刷新。");
            onStatus(warnText, true);
            toast.push({ tone: "warn", text: warnText });
          }
        }}
        renderPostInstallActions={(pkg) =>
          pkg.type === "channel" ? (
            <Button size="small" variant="primary" onClick={() => openLocalChannel(pkg.pluginRelease?.pluginId)}>
              {t("written.sec.postInstallChannel", "前往外部渠道配置")}
            </Button>
          ) : null
        }
        onViewLocal={(target) => {
          if (target.kind === "plugin") openLocalChannel(target.id);
        }}
        onUninstallLocal={async (target) => {
          if (!bridge || target.kind !== "plugin") return;
          await bridge.invoke("market.plugin.uninstall", {
            pluginId: target.id,
            expectedType: "channel",
          });
          const settled = await Promise.allSettled([
            loadChannels({ throwOnError: true }),
            onRefreshCatalog({ throwOnError: true }),
          ]);
          if (settled.some((entry) => entry.status === "rejected")) {
            const statusText = t(
              "written.channels.uninstalledRefreshWarn",
              "已卸载渠道插件「{id}」，但列表刷新失败，请手动刷新。",
              { id: target.id },
            );
            onStatus(statusText, true);
            toast.push({ tone: "warn", text: statusText });
          }
        }}
      />
    </SubPageShell>
  );

  const tabs: PaperTabItem[] = [
    {
      id: "mine",
      label: t("written.sec.tabMine", "我的秘书"),
      content: mySecretariesContent,
    },
    {
      id: "channels",
      label: `${t("written.sec.tabChannels", "外部渠道")}${totalAccounts > 0 ? ` (${totalAccounts})` : ""}`,
      content: (
        <ExternalChannelsTab
          channelGroups={channelGroups}
          networkRouting={networkRouting}
          loading={channelsLoading || (!channelsLoaded && channelsError == null)}
          loadError={channelsError}
          secretaries={secretaries}
          active={active && activeTab === "channels"}
          focusChannelKey={focusChannel?.key ?? null}
          focusChannelSeq={focusChannel?.seq ?? 0}
          onDirtyChange={handleChannelDirtyChange}
          onOpenMarket={() => {
            setMarketOpen("channels");
            clearStaleSubViewHash("secretary");
          }}
          onRefresh={loadChannels}
          onStatus={onStatus}
        />
      ),
    },
  ];

  return (
    <>
      {marketOpen === "mine" ? (
        secretaryMarketContent
      ) : marketOpen === "channels" ? (
        channelMarketContent
      ) : (
        <PaperTabs
          className="written-page-tabs"
          surface="embedded"
          tabs={tabs}
          activeId={activeTab}
          trailing={guideTrigger}
          onChange={(nextRaw) => {
            const next = nextRaw as "mine" | "channels";
            if (next === activeTab) return;
            guardChannelOrMineLeave(() => {
              setActiveTab(next);
              clearStaleSubViewHash("secretary");
            });
          }}
          ariaLabel={t("written.sec.navAria", "秘书与外部渠道分区")}
        />
      )}

      <ConfirmDialog
        open={Boolean(discardConfirm)}
        title={discardConfirm?.title}
        text={discardConfirm?.text}
        confirmLabel={discardConfirm?.confirmLabel}
        cancelLabel={t("written.memberModal.keepEditing", "继续编辑")}
        danger
        onConfirm={() => {
          const next = discardConfirm?.action;
          setDiscardConfirm(null);
          next?.();
        }}
        onCancel={() => setDiscardConfirm(null)}
      />
    </>
  );
}
