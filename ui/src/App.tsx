import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sound } from "@hikoo-core/ai-weaver-ui";
import {
  ConfirmDialog,
  GuideTriggerButton,
  HostMcpReloadBanner,
  ProgressiveGuidePanel,
  SurfaceScopeProvider,
  dialogStack,
  usePaperToast,
  useProgressiveGuideState,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  formatVortexError,
  type GuideStep,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  CORE_QUOTA_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  isHistorianFeatureEnabled,
  isValidHikooId,
  type GatewayQuotaSnapshot,
  type QuotaChangedEvent,
  type QuotaListResult,
  type ShellBookmarkPageId,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
  type TerminalSessionInfo,
  type TerminalStateEvent,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { t } from "./i18n.js";
import { ChatWorkbenchPage } from "./ChatWorkbenchPage.js";
import {
  applyCliSessionExitToList,
  applyCliSessionKilledToList,
  applyCliSessionStartedToList,
  applyCliSessionStateToList,
  consumeCliNavDedupe,
  pruneCliExitLedger,
  reconcileCliSessionsFromList,
  recordCliSessionExit,
  recordCliSessionKilled,
  stripCliNavParamsFromHash,
  type CliNavDedupeRecord,
} from "./cli-group-layout.js";
import {
  runWorkbenchFileGuard,
  shouldGuardChatFileOnSectionNav,
  type WorkbenchFileDirtyGuard,
} from "./useWorkbenchUnsavedFileGuard.js";
import {
  createCompletionUnreadTracker,
  type CompletionUnreadSnapshot,
  type CompletionUnreadTracker,
} from "./completion-unread.js";
import { compareGroupsByRuntime } from "./group-runtime-status.js";
import { GroupsConfigPage } from "./GroupsConfigPage.js";
import { HistorianPage, type HistorianFocusRequest } from "./HistorianPage.js";
import { IdleAlertsBar } from "./IdleAlertsBar.js";
import {
  applySessionEventMetrics,
  consumePendingSessionMetrics,
  isLifecycleSessionEvent,
  recordPendingSessionMetrics,
  type DirectFailedEventPayload,
  type HarnessSessionEventPayload,
  type PendingSessionMetrics,
} from "./live-context.js";
import {
  consumeOnboardingIntentDedupe,
  isWrittenOneShotNavAction,
  resolveBrowseTemplatesTarget,
  stripOnboardingParamsFromHash,
  type OnboardingIntentDedupeRecord,
} from "./onboarding-nav.js";
import { SecretaryPage } from "./SecretaryPage.js";
import { SectionHost } from "./SectionHost.js";
import {
  pickFallbackSecretaryId,
  reconcileCatalogChatSelection,
  resolveRemovedSecretaryIds,
  type PendingExplicitChatFocus,
} from "./secretary-convergence.js";
import { TemplatesPage } from "./TemplatesPage.js";
import {
  parseUsageRangeFromAction,
  resolveNextUsageFocus,
  UsageOverviewPage,
  type UsageFocusRequest,
  type UsageJumpDedupe,
} from "./UsageOverviewPage.js";
import {
  SECRETARY_REPLY_COMPLETED_EVENT,
  createSecretaryReplyDeduper,
  evaluateSecretaryNotifyDecision,
  formatSecretaryNotificationBody,
  formatSecretaryNotificationTitle,
  type SecretaryReplyCompletedPayload,
  type WindowFocusStateSnapshot,
} from "./secretary-notify.js";
import {
  buildSectionHash,
  cliGroupListKey,
  cliGroupSelection,
  isGroupArchived,
  matchQuickSwitchDigitEvent,
  parseNavFromHash,
  parseRelaySelection,
  parseSectionFromHash,
  relayListKey,
  relaySelection,
  secretaryDisplayName,
  secretaryListKey,
  secretarySelection,
  selectedCliGroupId,
  selectedSecretaryId as parseSecretaryId,
  type CatalogResponse,
  type CliGroupsNavRequest,
  type GroupCreatePrefillRequest,
  type HistorianJobSnapshot,
  type IdleAlertItem,
  type MainAppSection,
  type MainSectionNavPayload,
  type OnboardingBrowseTemplatesRequest,
  type OnboardingCreateSecretaryRequest,
  type QuickSwitchRequest,
  type SeatResumeRequest,
  type SecretaryHandoffRequest,
  type StandardIdentityItem,
  type TemplateHandoffRequest,
  type WorkspaceFilesSignal,
  type WrittenChangedPayload,
} from "./types.js";
import { prefillChatDraft, prefillSecretaryDraft, readChatDraft } from "./composer-drafts.js";
import { reuseUnchangedCatalog } from "./reuse-unchanged.js";
import { readChatScrollAnchor } from "./useChatScrollAnchor.js";
import { useRestoreInputFocus } from "./useRestoreInputFocus.js";
import {
  mergeQuotaSnapshot,
  mergeQuotaSnapshots,
  QuickDeriveIdentityDialog,
  WrittenIdentityContext,
  type DerivedIdentityResult,
  type QuotaSnapshotMap,
  type ScanHarnessTrustedHandler,
} from "./v21-widgets.js";
import {
  applyGatewayQuotaEvent,
  applyQuotaAccountsFromRefresh,
  reconcileQuotaMapFromRefresh,
  removeQuotaSnapshot,
} from "./identity-options.js";
import { formatDirectFailureToast } from "./written-errors.js";
import { createCatalogQuotaGate, isQuotaRelevantOpenDataKind } from "./catalog-quota-gate.js";
import {
  indexIdentityHeavyDetails,
  isIdentityDetailOpenDataKind,
  mergeIdentityDetails,
  replaceSessionOwnersForScope,
  shouldRefreshCatalogOnDocumentVisible,
  shouldRefreshCurrentGroupStatusForSessionEvent,
  shouldReuseInFlightCatalogOnVisible,
  type IdentityHeavyDetail,
  type IdentityHeavyDetailResponse,
} from "./written-perf-model.js";

const CATALOG_OPENDATA_KINDS = new Set([
  "workspace",
  "identity",
  "harness",
  "combination",
  "skill",
  "mcp",
  "gateway",
  "user-tags",
]);

function stripResumeSeatFromHash(): void {
  const raw = window.location.hash;
  if (!raw) return;
  const qIdx = raw.indexOf("?");
  const prefix = qIdx >= 0 ? raw.slice(0, qIdx) : "";
  const query = qIdx >= 0 ? raw.slice(qIdx + 1) : raw.replace(/^#/, "");
  if (!query.includes("=")) return;
  const params = new URLSearchParams(query);
  if (params.get("tab") !== "resume-seat" && !params.has("intentId")) return;
  const memberId = params.get("itemId");
  params.delete("tab");
  params.delete("itemId");
  params.delete("intentId");
  if (memberId && !params.has("memberId")) params.set("memberId", memberId);
  if (!params.get("section")) params.set("section", "chat");
  const nextQuery = params.toString();
  const nextHash = prefix ? (nextQuery ? `${prefix}?${nextQuery}` : prefix) : nextQuery ? `#${nextQuery}` : "";
  if (nextHash !== raw) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
  }
}

function stripOnboardingHashParams(): void {
  const raw = window.location.hash;
  if (!raw) return;
  const nextHash = stripCliNavParamsFromHash(stripOnboardingParamsFromHash(raw));
  if (nextHash !== raw) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
  }
}

function syncSectionToHash(section: MainAppSection): void {
  const raw = window.location.hash;
  const nextHash = buildSectionHash(raw, section);
  if (nextHash !== raw) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
  }
}

export function App() {
  const historianEnabled = isHistorianFeatureEnabled();
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const { preferences, preferencesReady } = useUiPreferences();
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const preferencesReadyRef = useRef(preferencesReady);
  preferencesReadyRef.current = preferencesReady;
  const replyDeduperRef = useRef(createSecretaryReplyDeduper(200));
  const toast = usePaperToast();
  useRestoreInputFocus();

  const [activeSection, setActiveSection] = useState<MainAppSection>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.tab === "resume-seat" && initialNav.workspaceId && initialNav.itemId) return "chat";
    if (initialNav.tab === "cli-groups" || initialNav.action === "write-code") return "chat";
    if (initialNav.action === "new-secretary") return "secretary";
    if (initialNav.action === "new-group") return "groups";
    if (initialNav.action === "browse-templates") return "templates";
    return parseSectionFromHash(window.location.hash);
  });
  const [mountedSections, setMountedSections] = useState<ReadonlySet<MainAppSection>>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    const initialSec: MainAppSection =
      initialNav.tab === "resume-seat" && initialNav.workspaceId && initialNav.itemId
        ? "chat"
        : initialNav.tab === "cli-groups" || initialNav.action === "write-code"
          ? "chat"
          : initialNav.action === "new-secretary"
            ? "secretary"
            : initialNav.action === "new-group"
              ? "groups"
              : initialNav.action === "browse-templates"
                ? "templates"
                : parseSectionFromHash(window.location.hash);
    return new Set([initialSec]);
  });
  const [viewVisible, setViewVisible] = useState(true);
  const [chatDetailVisible, setChatDetailVisible] = useState(true);
  const [documentHidden, setDocumentHidden] = useState<boolean>(() =>
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );
  const [sectionEpoch, setSectionEpoch] = useState(0);
  const [focusWorkspace, setFocusWorkspace] = useState<{ id: string; tab?: string; memberId?: string; seq: number } | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    return initialNav.section === "groups" && initialNav.workspaceId
      ? { id: initialNav.workspaceId, tab: initialNav.tab, memberId: initialNav.memberId, seq: 1 }
      : null;
  });
  const [focusSecretary, setFocusSecretary] = useState<{
    id: string;
    subTab?: "basic" | "bindings";
    focus?: "identity";
    seq: number;
  } | null>(null);
  const [focusSecretaryTab, setFocusSecretaryTab] = useState<{ tab: string; seq: number } | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    return initialNav.section === "secretary" && initialNav.tab ? { tab: initialNav.tab, seq: 1 } : null;
  });
  const [focusTemplatesTab, setFocusTemplatesTab] = useState<{ tab: string; seq: number } | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.action === "browse-templates") {
      const target = resolveBrowseTemplatesTarget(initialNav.tab);
      return { tab: target.source === "cloudstone" ? "cloudstone" : "market", seq: 1 };
    }
    return initialNav.section === "templates" && initialNav.tab ? { tab: initialNav.tab, seq: 1 } : null;
  });
  const [focusHistorian, setFocusHistorian] = useState<HistorianFocusRequest | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.section === "historian" && (initialNav.tab || initialNav.workspaceId || initialNav.itemId)) {
      return {
        tab: initialNav.tab,
        workspaceId: initialNav.workspaceId,
        itemId: initialNav.itemId,
        seq: 1,
      };
    }
    return null;
  });
  const [focusUsage, setFocusUsage] = useState<UsageFocusRequest | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    const range = parseUsageRangeFromAction(initialNav.action);
    if (initialNav.section === "usage" && (initialNav.workspaceId || initialNav.secretaryId || range)) {
      return {
        ...(initialNav.workspaceId ? { workspaceId: initialNav.workspaceId } : {}),
        ...(initialNav.secretaryId ? { secretaryId: initialNav.secretaryId } : {}),
        ...(range ? { range } : {}),
        seq: 1,
      };
    }
    return null;
  });
  const lastUsageJumpRef = useRef<UsageJumpDedupe | null>(null);
  const [relayCreateRequest, setRelayCreateRequest] = useState<{ workspaceId?: string; seq: number } | null>(null);
  const [quickSwitchRequest, setQuickSwitchRequest] = useState<QuickSwitchRequest | null>(null);
  const [secretaryHandoffRequest, setSecretaryHandoffRequest] = useState<SecretaryHandoffRequest | null>(null);
  const [templateHandoffRequest, setTemplateHandoffRequest] = useState<TemplateHandoffRequest | null>(null);
  const [groupCreatePrefill, setGroupCreatePrefill] = useState<GroupCreatePrefillRequest | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.action !== "new-group") return null;
    return {
      seq: 1,
      ...(initialNav.firstTask ? { firstTask: initialNav.firstTask } : {}),
      ...(initialNav.cwd ? { rootPath: initialNav.cwd } : {}),
    };
  });
  const [onboardingCreateSecretary, setOnboardingCreateSecretary] = useState<OnboardingCreateSecretaryRequest | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.action !== "new-secretary") return null;
    return {
      seq: 1,
      ...(initialNav.selectedHarnessId ? { selectedHarnessId: initialNav.selectedHarnessId } : {}),
    };
  });
  const [onboardingBrowseTemplates, setOnboardingBrowseTemplates] = useState<OnboardingBrowseTemplatesRequest | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.action !== "browse-templates") return null;
    const target = resolveBrowseTemplatesTarget(initialNav.tab);
    return {
      seq: 1,
      tab: target.source === "cloudstone" ? "cloudstone" : "market",
      ...(initialNav.selectedHarnessId ? { selectedHarnessId: initialNav.selectedHarnessId } : {}),
    };
  });
  const lastOnboardingIntentRef = useRef<OnboardingIntentDedupeRecord | null>(
    (() => {
      const initialNav = parseNavFromHash(window.location.hash);
      return isWrittenOneShotNavAction(initialNav.action)
        ? consumeOnboardingIntentDedupe(null, initialNav).record
        : null;
    })(),
  );
  const [seatResumeRequest, setSeatResumeRequest] = useState<SeatResumeRequest | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.tab === "resume-seat" && initialNav.workspaceId && initialNav.itemId) {
      return {
        workspaceId: initialNav.workspaceId,
        memberId: initialNav.itemId,
        ...(initialNav.intentId ? { recordId: initialNav.intentId } : {}),
        seq: 1,
      };
    }
    if ((initialNav.section ?? "chat") === "chat" && initialNav.workspaceId && initialNav.memberId) {
      return {
        workspaceId: initialNav.workspaceId,
        memberId: initialNav.memberId,
        seq: 1,
      };
    }
    return null;
  });
  const lastSeatResumeRef = useRef<{ key: string; at: number } | null>(
    (() => {
      const initialNav = parseNavFromHash(window.location.hash);
      if (initialNav.tab === "resume-seat" && initialNav.workspaceId && initialNav.itemId && initialNav.intentId) {
        return {
          key: `${initialNav.workspaceId}:${initialNav.itemId}:${initialNav.intentId}`,
          at: Date.now(),
        };
      }
      return null;
    })(),
  );
  const [cliGroupsNavQueue, setCliGroupsNavQueue] = useState<CliGroupsNavRequest[]>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.tab !== "cli-groups" && initialNav.action !== "write-code") return [];
    return [
      {
        seq: 1,
        ...(initialNav.itemId ? { terminalId: initialNav.itemId } : {}),
        ...(initialNav.cwd ? { cwd: initialNav.cwd } : {}),
        ...(initialNav.selectedHarnessId ? { selectedHarnessId: initialNav.selectedHarnessId } : {}),
        ...(initialNav.action ? { action: initialNav.action } : {}),
      },
    ];
  });
  const lastCliNavRef = useRef<CliNavDedupeRecord | null>(
    (() => {
      const initialNav = parseNavFromHash(window.location.hash);
      return initialNav.tab === "cli-groups" || initialNav.action === "write-code"
        ? consumeCliNavDedupe(null, initialNav).record
        : null;
    })(),
  );
  const [cliSessions, setCliSessions] = useState<TerminalSessionInfo[]>([]);
  const navSeqRef = useRef(1);

  const [catalog, setCatalog] = useState<CatalogResponse>({
    groups: [],
    workspaces: [],
    identities: [],
    issues: [],
    idleAlerts: [],
    secretaries: [],
    relayThreads: [],
  });
  const [identityDetailMap, setIdentityDetailMap] = useState<ReadonlyMap<string, IdentityHeavyDetail>>(() => new Map());
  const [identityDetailsLoading, setIdentityDetailsLoading] = useState(false);
  const [identityDetailsError, setIdentityDetailsError] = useState(false);
  const identityDetailLoadedRef = useRef(false);
  const identityDetailSeqRef = useRef(0);
  const identityDetailInFlightRef = useRef<Promise<void> | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [catalogSuccessSeq, setCatalogSuccessSeq] = useState(0);
  const [chatSelectedId, setChatSelectedId] = useState<string | null>(() => {
    const initialNav = parseNavFromHash(window.location.hash);
    if (initialNav.tab === "resume-seat" && initialNav.workspaceId && initialNav.itemId) {
      return initialNav.workspaceId;
    }
    const sec = initialNav.section ?? "chat";
    if (sec !== "chat") return null;
    if (initialNav.tab === "relay") {
      if (initialNav.workspaceId && initialNav.itemId) {
        return relaySelection(initialNav.workspaceId, initialNav.itemId);
      }
      return null;
    }
    if (initialNav.secretaryId) return secretarySelection(initialNav.secretaryId);
    if (initialNav.workspaceId) return initialNav.workspaceId;
    return null;
  });
  const pendingRelayNavRef = useRef<{ workspaceId?: string; itemId?: string } | null>(
    (() => {
      const initialNav = parseNavFromHash(window.location.hash);
      if ((initialNav.section ?? "chat") === "chat" && initialNav.tab === "relay" && !(initialNav.workspaceId && initialNav.itemId)) {
        return { workspaceId: initialNav.workspaceId, itemId: initialNav.itemId };
      }
      return null;
    })(),
  );
  const [quotaMap, setQuotaMap] = useState<QuotaSnapshotMap>(() => new Map());
  const [quotaAccounts, setQuotaAccounts] = useState<readonly import("./v21-widgets.js").QuotaPoolAccountSummary[]>([]);
  const quotaRefreshSeqRef = useRef(0);
  const quotaEventClockRef = useRef(0);
  const quotaScopeEventSeqRef = useRef<Map<string, number>>(new Map());
  const accountClearSeqRef = useRef(0);
  const [deriveModal, setDeriveModal] = useState<{ open: boolean; onPicked: ((c: DerivedIdentityResult) => void) | null }>({ open: false, onPicked: null });
  const [deriveRefresh, setDeriveRefresh] = useState<{ seq: number; preferredHarnessId: string | null }>({
    seq: 0,
    preferredHarnessId: null,
  });
  const deriveRefreshSeqRef = useRef(0);
  const pendingScanRef = useRef<{
    returnPageId: ShellBookmarkPageId;
    onTrusted: ScanHarnessTrustedHandler;
  } | null>(null);

  const [chatSignal, setChatSignal] = useState(0);
  const [chatRevealSeq, setChatRevealSeq] = useState(0);
  const [groupChangedSignal, setGroupChangedSignal] = useState(0);
  const [groupsConfigSignal, setGroupsConfigSignal] = useState(0);
  const [docsSignal, setDocsSignal] = useState(0);
  const [filesSignal, setFilesSignal] = useState<WorkspaceFilesSignal>({ seq: 0 });
  const [progressSignal, setProgressSignal] = useState(0);
  const [statusSignal, setStatusSignal] = useState(0);
  const [secretarySignal, setSecretarySignal] = useState(0);
  const [secretaryEditorSignal, setSecretaryEditorSignal] = useState(0);
  const [relaySignal, setRelaySignal] = useState(0);
  const [historianSignal, setHistorianSignal] = useState(0);
  const [historianJobsSignal, setHistorianJobsSignal] = useState(0);
  const [knowledgeSignal, setKnowledgeSignal] = useState(0);
  const [liveDistillJob, setLiveDistillJob] = useState<Omit<HistorianJobSnapshot, "draft"> | null>(null);

  const activeSectionRef = useRef<MainAppSection>(activeSection);
  activeSectionRef.current = activeSection;
  const viewVisibleRef = useRef(viewVisible);
  const documentHiddenRef = useRef(documentHidden);
  documentHiddenRef.current = documentHidden;
  const chatDetailVisibleRef = useRef(chatDetailVisible);
  chatDetailVisibleRef.current = chatDetailVisible;
  const chatSelectedIdRef = useRef<string | null>(chatSelectedId);
  chatSelectedIdRef.current = chatSelectedId;
  const signalSecretaryChange = useCallback((id?: string) => {
    // The configuration page can have a different secretary selected.
    setSecretaryEditorSignal((n) => n + 1);
    if (!id || id === parseSecretaryId(chatSelectedIdRef.current)) {
      setSecretarySignal((n) => n + 1);
    }
  }, []);
  const catalogRef = useRef<CatalogResponse>(catalog);
  catalogRef.current = catalog;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const refreshCatalogRef = useRef<((opts?: { selectFirst?: boolean; includeQuota?: boolean }) => Promise<CatalogResponse | null>) | null>(null);
  const catalogInFlightRef = useRef<Promise<CatalogResponse | null> | null>(null);
  const catalogTrailingRef = useRef({ pending: false, selectFirst: false, includeQuota: false });
  const quotaGateRef = useRef(createCatalogQuotaGate());
  const statusTimerRef = useRef<number | null>(null);
  const catalogTimerRef = useRef<number | null>(null);
  const latestActivityRef = useRef(new Map<string, { at: string; ts: number }>());
  const secMetricsPatchVerRef = useRef(new Map<string, number>());
  const pendingSecMetricsRef = useRef(new Map<string, PendingSessionMetrics>());
  const catalogFailedRef = useRef(false);
  const hiddenDirtyRef = useRef({
    catalog: false,
    chat: false,
    group: false,
    groupsConfig: false,
    docs: false,
    files: false,
    filesWorkspaceId: undefined as string | undefined,
    progress: false,
    status: false,
    secretary: false,
    relay: false,
    historian: false,
    historianJobs: false,
    knowledge: false,
  });

  const setUnreadSnapshotRef = useRef<((next: CompletionUnreadSnapshot) => void) | null>(null);
  const unreadTrackerRef = useRef<CompletionUnreadTracker | null>(null);
  if (!unreadTrackerRef.current) {
    unreadTrackerRef.current = createCompletionUnreadTracker({
      initialContext: {
        viewVisible,
        activeSection,
        selectedId: chatSelectedId,
        documentHidden,
        detailVisible: chatDetailVisible,
      },
      onChange: (next) => setUnreadSnapshotRef.current?.(next),
    });
  }
  const [unreadSnapshot, setUnreadSnapshot] = useState<CompletionUnreadSnapshot>(() =>
    unreadTrackerRef.current!.getSnapshot(),
  );
  setUnreadSnapshotRef.current = setUnreadSnapshot;

  const handleChatDetailVisibleChange = useCallback((nextVisible: boolean) => {
    chatDetailVisibleRef.current = nextVisible;
    setChatDetailVisible(nextVisible);
    unreadTrackerRef.current?.setViewContext({ detailVisible: nextVisible });
  }, []);

  const catalogFetchEpochRef = useRef(0);
  const pendingExplicitChatFocusRef = useRef<PendingExplicitChatFocus | null>(null);
  const handleUserSelectChatId = useCallback((nextId: string | null, opts?: { openDetail?: boolean; reveal?: boolean }) => {
    pendingExplicitChatFocusRef.current = null;
    setChatSelectedId(nextId);
    if (opts?.reveal) setChatRevealSeq((n) => n + 1);
    const nextDetailVisible = opts?.openDetail ? true : chatDetailVisibleRef.current;
    if (opts?.openDetail) {
      chatDetailVisibleRef.current = true;
      setChatDetailVisible(true);
    }
    // Explicit user click inside the visible chat view proves active viewing even on occluded macOS/CDP windows (UX-03).
    const effectiveHidden = viewVisibleRef.current ? false : Boolean(documentHiddenRef.current);
    if (viewVisibleRef.current && documentHiddenRef.current) {
      documentHiddenRef.current = false;
      setDocumentHidden(false);
    }
    unreadTrackerRef.current?.selectSession(nextId, {
      viewVisible: viewVisibleRef.current,
      activeSection: activeSectionRef.current,
      detailVisible: nextDetailVisible,
      documentHidden: effectiveHidden,
    });
  }, []);

  const handleSessionDeleted = useCallback((sessionKey: string) => {
    unreadTrackerRef.current?.forgetSession(sessionKey);
  }, []);
  const setStatus = useCallback((_text: string, _error = false) => {}, []);

  const applySectionNav = useCallback((payload: MainSectionNavPayload) => {
    const pageSection =
      payload.pageId === "written-chat" ||
      payload.pageId === "written-secretary" ||
      payload.pageId === "written-groups" ||
      payload.pageId === "written-templates" ||
      payload.pageId === "written-historian" ||
      payload.pageId === "written-usage"
        ? (payload.pageId.slice("written-".length) as MainAppSection)
        : undefined;
    if (payload.action === "scan-complete" && payload.selectedHarnessId) {
      const targetSection = payload.section ?? pageSection ?? activeSectionRef.current;
      if (targetSection !== activeSectionRef.current) {
        activeSectionRef.current = targetSection;
        setActiveSection(targetSection);
      }
      const pending = pendingScanRef.current;
      if (pending && payload.returnPageId && pending.returnPageId !== payload.returnPageId) {
        void refreshCatalogRef.current?.();
        return;
      }
      const selectedHarnessId = payload.selectedHarnessId;
      void (async () => {
        const latest = (await refreshCatalogRef.current?.()) ?? null;
        if (!pending || pendingScanRef.current !== pending) return;
        pendingScanRef.current = null;
        if (!latest || !latest.identities.some((item) => item.ref.harness === selectedHarnessId && !item.ref.identity)) {
          const msg = t(
            "written.scan.refreshFailed",
            "未能刷新最新引擎目录，你的草稿已保留，请稍后刷新重试或手动选择该引擎。",
          );
          setStatus(msg, true);
          toast.push({ tone: "error", text: msg });
          return;
        }
        const accepted = pending.onTrusted(selectedHarnessId, latest);
        if (accepted !== false) {
          const msg = t("written.scan.autoSelectedToast", "已完成本机 AI 引擎登记与信任签认，已自动为你选中。");
          setStatus(msg);
          toast.push({ tone: "ok", text: msg });
        }
      })();
      return;
    }
    const isResumeSeat = payload.tab === "resume-seat" && Boolean(payload.workspaceId && payload.itemId);
    const isCliGroupsNav = payload.tab === "cli-groups" || payload.action === "write-code";
    const quickSwitchIdx =
      typeof payload.quickSwitchIndex === "number" &&
      Number.isInteger(payload.quickSwitchIndex) &&
      payload.quickSwitchIndex >= 1 &&
      payload.quickSwitchIndex <= 9
        ? payload.quickSwitchIndex
        : undefined;
    const oneShotAction = isWrittenOneShotNavAction(payload.action) ? payload.action : undefined;
    const actionSection: MainAppSection | undefined =
      oneShotAction === "new-secretary"
        ? "secretary"
        : oneShotAction === "new-group"
          ? "groups"
          : oneShotAction === "browse-templates"
            ? "templates"
            : undefined;
    const nextSection: MainAppSection =
      isResumeSeat || isCliGroupsNav || quickSwitchIdx !== undefined
        ? "chat"
        : (payload.section ?? pageSection ?? actionSection ?? activeSectionRef.current);
    if (oneShotAction) {
      stripOnboardingHashParams();
      const dedupe = consumeOnboardingIntentDedupe(lastOnboardingIntentRef.current, payload);
      lastOnboardingIntentRef.current = dedupe.record;
      if (!dedupe.accepted) return;
      if (nextSection !== activeSectionRef.current) {
        activeSectionRef.current = nextSection;
        setActiveSection(nextSection);
        setSectionEpoch((n) => n + 1);
      }
      const validHarnessId = isValidHikooId(payload.selectedHarnessId) ? payload.selectedHarnessId : undefined;
      if (oneShotAction === "new-secretary") {
        setFocusSecretary(null);
        setOnboardingCreateSecretary({
          seq: ++navSeqRef.current,
          ...(validHarnessId ? { selectedHarnessId: validHarnessId } : {}),
        });
        void refreshCatalogRef.current?.();
      } else if (oneShotAction === "new-group") {
        setFocusWorkspace(null);
        setGroupCreatePrefill({
          seq: ++navSeqRef.current,
          ...(payload.firstTask ? { firstTask: payload.firstTask } : {}),
          ...(payload.cwd ? { rootPath: payload.cwd } : {}),
        });
        void refreshCatalogRef.current?.();
      } else if (oneShotAction === "browse-templates") {
        const target = resolveBrowseTemplatesTarget(payload.tab);
        setOnboardingBrowseTemplates({
          seq: ++navSeqRef.current,
          tab: target.source === "cloudstone" ? "cloudstone" : "market",
          ...(validHarnessId ? { selectedHarnessId: validHarnessId } : {}),
        });
        void refreshCatalogRef.current?.();
      }
      return;
    }
    if (nextSection !== activeSectionRef.current) {
      lastOnboardingIntentRef.current = null;
      const returningToChat = nextSection === "chat" && activeSectionRef.current !== "chat";
      activeSectionRef.current = nextSection;
      setActiveSection(nextSection);
      setSectionEpoch((n) => n + 1);
      if (returningToChat && catalogInFlightRef.current !== null) {
        void refreshCatalogRef.current?.();
      }
    }
    if (isResumeSeat && payload.workspaceId && payload.itemId) {
      pendingExplicitChatFocusRef.current = {
        selectionId: payload.workspaceId,
        requestedAtEpoch: catalogFetchEpochRef.current,
      };
      setChatSelectedId(payload.workspaceId);
      setChatRevealSeq((n) => n + 1);
      stripResumeSeatFromHash();
      if (payload.intentId) {
        const key = `${payload.workspaceId}:${payload.itemId}:${payload.intentId}`;
        const now = Date.now();
        const prev = lastSeatResumeRef.current;
        if (!prev || prev.key !== key || now - prev.at > 1500) {
          lastSeatResumeRef.current = { key, at: now };
          setSeatResumeRequest({
            workspaceId: payload.workspaceId,
            memberId: payload.itemId,
            recordId: payload.intentId,
            seq: ++navSeqRef.current,
          });
        }
      } else {
        setSeatResumeRequest({
          workspaceId: payload.workspaceId,
          memberId: payload.itemId,
          seq: ++navSeqRef.current,
        });
      }
      void refreshCatalogRef.current?.();
      return;
    }
    if (nextSection === "chat") {
      if (quickSwitchIdx !== undefined) {
        setChatRevealSeq((n) => n + 1);
        setQuickSwitchRequest({ index: quickSwitchIdx, seq: ++navSeqRef.current });
        return;
      }
      if (isCliGroupsNav) {
        setQuickSwitchRequest(null);
        stripOnboardingHashParams();
        const dedupe = consumeCliNavDedupe(lastCliNavRef.current, payload);
        lastCliNavRef.current = dedupe.record;
        if (!dedupe.accepted) return;
        setChatRevealSeq((n) => n + 1);
        const nextReq: CliGroupsNavRequest = {
          seq: ++navSeqRef.current,
          ...(payload.itemId ? { terminalId: payload.itemId } : {}),
          ...(payload.cwd ? { cwd: payload.cwd } : {}),
          ...(isValidHikooId(payload.selectedHarnessId) ? { selectedHarnessId: payload.selectedHarnessId } : {}),
          ...(payload.action ? { action: payload.action } : {}),
        };
        setCliGroupsNavQueue((prev) => [...prev, nextReq]);
        void refreshCatalogRef.current?.();
      } else if (payload.tab === "relay") {
        setQuickSwitchRequest(null);
        if (payload.workspaceId && payload.itemId) {
          pendingRelayNavRef.current = null;
          const nextRelayId = relaySelection(payload.workspaceId, payload.itemId);
          pendingExplicitChatFocusRef.current = {
            selectionId: nextRelayId,
            requestedAtEpoch: catalogFetchEpochRef.current,
          };
          setChatSelectedId(nextRelayId);
          setChatRevealSeq((n) => n + 1);
          setRelaySignal((n) => n + 1);
          void refreshCatalogRef.current?.();
        } else {
          const threads = catalogRef.current.relayThreads ?? [];
          const matched = payload.workspaceId
            ? threads.find((t) => t.workspaceId === payload.workspaceId)
            : threads[0];
          if (matched) {
            pendingRelayNavRef.current = null;
            const nextRelayId = relaySelection(matched.workspaceId, matched.id);
            pendingExplicitChatFocusRef.current = {
              selectionId: nextRelayId,
              requestedAtEpoch: catalogFetchEpochRef.current,
            };
            setChatSelectedId(nextRelayId);
            setChatRevealSeq((n) => n + 1);
            setRelaySignal((n) => n + 1);
          } else if (loadedRef.current) {
            pendingRelayNavRef.current = null;
            setRelayCreateRequest({ workspaceId: payload.workspaceId, seq: ++navSeqRef.current });
          } else {
            pendingRelayNavRef.current = { workspaceId: payload.workspaceId, itemId: payload.itemId };
          }
        }
      } else if (payload.secretaryId) {
        setQuickSwitchRequest(null);
        const nextSecSelection = secretarySelection(payload.secretaryId);
        pendingExplicitChatFocusRef.current = {
          selectionId: nextSecSelection,
          requestedAtEpoch: catalogFetchEpochRef.current,
        };
        setChatSelectedId(nextSecSelection);
        setChatRevealSeq((n) => n + 1);
        if (payload.firstTask) {
          prefillSecretaryDraft(payload.secretaryId, payload.firstTask);
        }
        if (payload.action === "enable-and-chat" || payload.firstTask) {
          setSecretaryHandoffRequest({
            secretaryId: payload.secretaryId,
            autoEnable: payload.action === "enable-and-chat",
            ...(payload.firstTask ? { firstTask: payload.firstTask } : {}),
            seq: ++navSeqRef.current,
          });
          void refreshCatalogRef.current?.();
        } else if (!catalogRef.current.secretaries?.some((s) => s.id === payload.secretaryId)) {
          void refreshCatalogRef.current?.();
        }
      } else if (payload.workspaceId) {
        setQuickSwitchRequest(null);
        pendingExplicitChatFocusRef.current = {
          selectionId: payload.workspaceId,
          requestedAtEpoch: catalogFetchEpochRef.current,
        };
        setChatSelectedId(payload.workspaceId);
        setChatRevealSeq((n) => n + 1);
        if (payload.firstTask) {
          prefillChatDraft(payload.workspaceId, payload.firstTask);
        }
        if (payload.memberId) {
          setSeatResumeRequest({
            workspaceId: payload.workspaceId,
            memberId: payload.memberId,
            seq: ++navSeqRef.current,
          });
        }
        if (!catalogRef.current.groups.some((g) => g.workspaceId === payload.workspaceId)) {
          void refreshCatalogRef.current?.();
        }
      }
    } else if (nextSection === "secretary") {
      if (payload.secretaryId) {
        const subTab = payload.tab === "basic" || payload.tab === "bindings" ? payload.tab : undefined;
        const focus = payload.action === "focus-identity" ? "identity" : undefined;
        setFocusSecretary({
          id: payload.secretaryId,
          ...(subTab ? { subTab } : {}),
          ...(focus ? { focus } : {}),
          seq: ++navSeqRef.current,
        });
      }
      if (payload.tab && payload.tab !== "basic" && payload.tab !== "bindings") {
        setFocusSecretaryTab({ tab: payload.tab, seq: ++navSeqRef.current });
      }
    } else if (nextSection === "groups") {
      if (payload.workspaceId) {
        const memberId = payload.memberId ?? (payload.tab === "members" ? payload.itemId : undefined);
        setFocusWorkspace({ id: payload.workspaceId, tab: payload.tab, memberId, seq: ++navSeqRef.current });
      }
    } else if (nextSection === "templates") {
      if (payload.tab) setFocusTemplatesTab({ tab: payload.tab, seq: ++navSeqRef.current });
      if (payload.itemId) {
        setTemplateHandoffRequest({
          templateId: payload.itemId,
          instantiate: payload.action === "instantiate-template",
          ...(payload.firstTask ? { firstTask: payload.firstTask } : {}),
          seq: ++navSeqRef.current,
        });
      }
    } else if (nextSection === "historian") {
      if (payload.tab || payload.workspaceId || payload.itemId) {
        setFocusHistorian({
          tab: payload.tab,
          workspaceId: payload.workspaceId,
          itemId: payload.itemId,
          seq: ++navSeqRef.current,
        });
      }
    } else if (nextSection === "usage") {
      const resolved = resolveNextUsageFocus(
        payload,
        lastUsageJumpRef.current,
        Date.now(),
        () => ++navSeqRef.current,
      );
      lastUsageJumpRef.current = resolved.dedupe;
      if (resolved.focus) setFocusUsage(resolved.focus);
    }
  }, []);

  useEffect(() => {
    stripResumeSeatFromHash();
    stripOnboardingHashParams();
  }, []);

  useEffect(() => {
    syncSectionToHash(activeSection);
  }, [activeSection]);

  const chatFileGuardRef = useRef<WorkbenchFileDirtyGuard | null>(null);

  const guardApplySectionNav = useCallback(
    (payload: MainSectionNavPayload) => {
      if (shouldGuardChatFileOnSectionNav(activeSectionRef.current, chatSelectedIdRef.current, payload)) {
        runWorkbenchFileGuard(chatFileGuardRef, () => applySectionNav(payload));
        return;
      }
      applySectionNav(payload);
    },
    [applySectionNav],
  );

  useEffect(() => {
    const onHash = () => {
      const parsed = parseNavFromHash(window.location.hash);
      const nextSec = parsed.section ?? parseSectionFromHash(window.location.hash);
      if (
        nextSec !== activeSectionRef.current ||
        parsed.tab ||
        parsed.workspaceId ||
        parsed.secretaryId ||
        parsed.itemId ||
        parsed.memberId ||
        parsed.intentId ||
        parsed.action ||
        parsed.selectedHarnessId
      ) {
        guardApplySectionNav({ ...parsed, section: nextSec });
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [guardApplySectionNav]);

  const navigateSection = useCallback(
    (payload: MainSectionNavPayload) => {
      const execute = () => {
        if (payload.section) applySectionNav(payload);
        if (!bridge) return;
        void bridge
          .invoke("shell.navigate", {
            ...(payload.pageId ? { pageId: payload.pageId } : {}),
            ...(payload.section ? { section: payload.section } : {}),
            ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
            ...(payload.secretaryId ? { secretaryId: payload.secretaryId } : {}),
            ...(payload.tab ? { tab: payload.tab } : {}),
            ...(payload.itemId ? { itemId: payload.itemId } : payload.memberId ? { itemId: payload.memberId } : {}),
            ...(payload.action ? { action: payload.action } : {}),
            ...(payload.returnPageId ? { returnPageId: payload.returnPageId } : {}),
            ...(payload.selectedHarnessId ? { selectedHarnessId: payload.selectedHarnessId } : {}),
            ...(payload.cwd ? { cwd: payload.cwd } : {}),
            ...(payload.firstTask ? { firstTask: payload.firstTask } : {}),
          })
          .catch(() => undefined);
      };
      if (shouldGuardChatFileOnSectionNav(activeSectionRef.current, chatSelectedIdRef.current, payload)) {
        runWorkbenchFileGuard(chatFileGuardRef, execute);
        return;
      }
      execute();
    },
    [bridge, applySectionNav],
  );

  const refreshQuotaState = useCallback(() => {
    if (!bridge) return;
    if (!viewVisibleRef.current) {
      quotaGateRef.current.markDirty();
      return;
    }
    const reqRefreshSeq = ++quotaRefreshSeqRef.current;
    const reqEventSeq = quotaEventClockRef.current;
    const reqAccountClearSeq = accountClearSeqRef.current;
    void Promise.allSettled([
      bridge.invoke<QuotaListResult>("quota.list", {}),
      bridge.invoke<QuotaListResult>("quota.list", { scope: "gateway" }),
      bridge.invoke<{ accounts?: import("./v21-widgets.js").QuotaPoolAccountSummary[] }>("usage.quotaAccounts", {}),
    ]).then(([quotaRes, gatewayQuotaRes, accountsRes]) => {
      if (reqRefreshSeq !== quotaRefreshSeqRef.current) {
        return;
      }
      if (!viewVisibleRef.current) {
        quotaGateRef.current.markDirty();
        return;
      }
      const protectedScopeKeys = new Set<string>();
      for (const [key, evSeq] of quotaScopeEventSeqRef.current) {
        if (evSeq > reqEventSeq) protectedScopeKeys.add(key);
      }
      const coreItems =
        quotaRes.status === "fulfilled"
          ? Array.isArray(quotaRes.value?.items)
            ? quotaRes.value.items
            : []
          : undefined;
      const gatewayItems =
        gatewayQuotaRes.status === "fulfilled"
          ? Array.isArray(gatewayQuotaRes.value?.items)
            ? gatewayQuotaRes.value.items
            : []
          : undefined;
      const accounts =
        accountsRes.status === "fulfilled"
          ? Array.isArray(accountsRes.value?.accounts)
            ? accountsRes.value.accounts
            : []
          : undefined;
      if (accounts !== undefined) {
        setQuotaAccounts((prev) => applyQuotaAccountsFromRefresh(prev, accounts, protectedScopeKeys));
      }
      if (coreItems !== undefined || gatewayItems !== undefined || accounts !== undefined) {
        setQuotaMap((prev) =>
          reconcileQuotaMapFromRefresh(prev, {
            ...(coreItems !== undefined ? { coreItems } : {}),
            ...(gatewayItems !== undefined ? { gatewayItems } : {}),
            ...(accounts !== undefined ? { accounts } : {}),
            ...(protectedScopeKeys.size > 0 ? { protectedScopeKeys } : {}),
          }),
        );
      }
      const accountClearedMidFlight = accountClearSeqRef.current > reqAccountClearSeq;
      if (
        quotaRes.status === "fulfilled" &&
        gatewayQuotaRes.status === "fulfilled" &&
        accountsRes.status === "fulfilled" &&
        !accountClearedMidFlight
      ) {
        quotaGateRef.current.onQuotaRefreshDispatched();
      } else {
        quotaGateRef.current.markDirty();
      }
    });
  }, [bridge]);

  const refreshCatalog = useCallback(
    async (opts: { selectFirst?: boolean; includeQuota?: boolean } = {}): Promise<CatalogResponse | null> => {
      if (!bridge) return null;
      if (catalogTimerRef.current !== null) {
        window.clearTimeout(catalogTimerRef.current);
        catalogTimerRef.current = null;
      }
      if (catalogInFlightRef.current) {
        catalogTrailingRef.current.pending = true;
        if (opts.selectFirst) catalogTrailingRef.current.selectFirst = true;
        if (opts.includeQuota) catalogTrailingRef.current.includeQuota = true;
        let latest = await catalogInFlightRef.current;
        if (catalogInFlightRef.current) latest = await catalogInFlightRef.current;
        return latest;
      }
      let selectFirst = Boolean(opts.selectFirst);
      let includeQuota = Boolean(opts.includeQuota);
      const task = (async (): Promise<CatalogResponse | null> => {
        let latestResult: CatalogResponse | null = null;
        for (;;) {
          try {
            const responseEpoch = ++catalogFetchEpochRef.current;
            const secMetricsVerBefore = new Map(secMetricsPatchVerRef.current);
            pendingSecMetricsRef.current.clear();
            const next = await bridge.invoke<CatalogResponse>("groups.list", {});
            if (quotaGateRef.current.shouldRefreshQuota(includeQuota)) {
              if (viewVisibleRef.current) {
                refreshQuotaState();
              } else {
                quotaGateRef.current.markDirty();
              }
            }
            includeQuota = false;
            catalogFailedRef.current = false;
            const secs = next.secretaries ?? [];
            const relays = next.relayThreads ?? [];
            const latest = latestActivityRef.current;
            const activeIds = new Set(next.groups.map((g) => g.workspaceId));
            for (const id of latest.keys()) if (!activeIds.has(id)) latest.delete(id);
            const groups = next.groups.map((g) => {
              const newer = latest.get(g.workspaceId);
              if (!newer) return g;
              const respTs = Date.parse(g.lastActivityAt ?? "");
              if (!Number.isFinite(respTs) || newer.ts > respTs) return { ...g, lastActivityAt: newer.at };
              latest.delete(g.workspaceId);
              return g;
            });
            const pendingAppliedIds = new Set<string>();
            const resolvedSecs = secs.map((sec) => {
              const pending = consumePendingSessionMetrics(pendingSecMetricsRef.current, sec.sessionId, sec.metrics);
              if (!pending.applied) return sec;
              pendingAppliedIds.add(sec.id);
              secMetricsPatchVerRef.current.set(sec.id, (secMetricsPatchVerRef.current.get(sec.id) ?? 0) + 1);
              return pending.metrics ? { ...sec, metrics: pending.metrics } : { ...sec, metrics: undefined };
            });
            pendingSecMetricsRef.current.clear();
            const prevSecs = new Map((catalogRef.current.secretaries ?? []).map((s) => [s.id, s]));
            const mergedSecs = resolvedSecs.map((sec) => {
              if (pendingAppliedIds.has(sec.id)) return sec;
              if (secMetricsPatchVerRef.current.get(sec.id) === secMetricsVerBefore.get(sec.id)) return sec;
              const prior = prevSecs.get(sec.id);
              if (!prior?.sessionId || prior.sessionId !== sec.sessionId) return sec;
              return prior.metrics ? { ...sec, metrics: prior.metrics } : { ...sec, metrics: undefined };
            });
            const nextCatalog = reuseUnchangedCatalog(catalogRef.current, {
              ...next,
              workspaces: Array.isArray(next.workspaces) ? next.workspaces : [],
              groups,
              secretaries: mergedSecs,
              relayThreads: relays,
              cliGroups: Array.isArray(next.cliGroups) ? next.cliGroups : [],
            });
            catalogRef.current = nextCatalog;
            latestResult = nextCatalog;
            setCatalog(nextCatalog);
            setCatalogError(null);
            setLoaded(true);
            setCatalogSuccessSeq((n) => n + 1);
            unreadTrackerRef.current?.syncCatalog(
              { groups, secretaries: resolvedSecs, relayThreads: relays, issues: next.issues },
              { loaded: true },
            );
            if (loadedRef.current && prevSecs.size > 0 && resolvedSecs.length === 0) {
              for (const removedId of resolveRemovedSecretaryIds(prevSecs.keys(), resolvedSecs)) {
                unreadTrackerRef.current?.forgetSession(secretaryListKey(removedId));
              }
            }
            const pendingRelay = pendingRelayNavRef.current;
            let handledRelayNav = false;
            if (pendingRelay) {
              pendingRelayNavRef.current = null;
              const matched = pendingRelay.workspaceId
                ? relays.find((t) => t.workspaceId === pendingRelay.workspaceId)
                : relays[0];
              if (matched) {
                setChatSelectedId(relaySelection(matched.workspaceId, matched.id));
                setChatRevealSeq((n) => n + 1);
                handledRelayNav = true;
              } else {
                setRelayCreateRequest({ workspaceId: pendingRelay.workspaceId, seq: ++navSeqRef.current });
              }
            }
            if (!handledRelayNav) {
              const archivedKeys = new Set(next.listPrefs?.archived ?? []);
              const alertByWorkspace = new Map<string, IdleAlertItem>();
              for (const alert of next.idleAlerts ?? []) {
                if (!alertByWorkspace.has(alert.workspaceId)) alertByWorkspace.set(alert.workspaceId, alert);
              }
              const sortedGroups = [...groups].sort((a, b) => compareGroupsByRuntime(a, b, alertByWorkspace));
              const firstActiveGroup = sortedGroups.find((g) => !isGroupArchived(g, next.listPrefs));
              const firstActiveRelay = relays.find((t) => !archivedKeys.has(relayListKey(t.workspaceId, t.id)));
              const fallbackSecId = pickFallbackSecretaryId(secs, archivedKeys);
              const firstActiveSecId =
                secs.find((s) => s.isChief && !archivedKeys.has(secretaryListKey(s.id)))?.id ??
                secs.find((s) => !archivedKeys.has(secretaryListKey(s.id)))?.id ??
                null;
              const cliList = nextCatalog.cliGroups ?? [];
              const firstActiveCli = cliList.find((c) => !archivedKeys.has(cliGroupListKey(c.id)));
              const pickFallback = () =>
                firstActiveGroup?.workspaceId ??
                (firstActiveRelay ? relaySelection(firstActiveRelay.workspaceId, firstActiveRelay.id) : null) ??
                (firstActiveSecId ? secretarySelection(firstActiveSecId) : null) ??
                (firstActiveCli ? cliGroupSelection(firstActiveCli.id) : null) ??
                sortedGroups[0]?.workspaceId ??
                (relays[0] ? relaySelection(relays[0].workspaceId, relays[0].id) : null) ??
                (fallbackSecId ? secretarySelection(fallbackSecId) : null) ??
                (cliList[0] ? cliGroupSelection(cliList[0].id) : null);

              setChatSelectedId((prev) => {
                const outcome = reconcileCatalogChatSelection({
                  prevSelectedId: prev,
                  responseEpoch,
                  pendingFocus: pendingExplicitChatFocusRef.current,
                  groups: next.groups,
                  secretaries: secs,
                  relays,
                  cliGroups: cliList,
                  archivedKeys,
                  selectFirst,
                  firstActiveGroupId: firstActiveGroup?.workspaceId,
                  firstActiveRelay,
                  firstActiveCliId: firstActiveCli?.id,
                  pickFallback,
                });
                pendingExplicitChatFocusRef.current = outcome.nextPendingFocus;
                return outcome.nextSelectedId;
              });
            }
          } catch (err) {
            latestResult = null;
            catalogFailedRef.current = true;
            hiddenDirtyRef.current.catalog = true;
            if (includeQuota || catalogTrailingRef.current.includeQuota) {
              quotaGateRef.current.markDirty();
            }
            setCatalogError(err);
            setLoaded(true);
            if (loadedRef.current) {
              toast.push({ tone: "error", text: formatVortexError(err) });
            }
            catalogTrailingRef.current.pending = false;
            catalogTrailingRef.current.selectFirst = false;
            catalogTrailingRef.current.includeQuota = false;
            break;
          }
          if (!catalogTrailingRef.current.pending) break;
          selectFirst = catalogTrailingRef.current.selectFirst;
          includeQuota = catalogTrailingRef.current.includeQuota;
          catalogTrailingRef.current.pending = false;
          catalogTrailingRef.current.selectFirst = false;
          catalogTrailingRef.current.includeQuota = false;
          if (!viewVisibleRef.current) {
            hiddenDirtyRef.current.catalog = true;
            if (includeQuota) quotaGateRef.current.markDirty();
            break;
          }
        }
        return latestResult;
      })();
      catalogInFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (catalogInFlightRef.current === task) catalogInFlightRef.current = null;
      }
    },
    [bridge, refreshQuotaState, toast],
  );
  refreshCatalogRef.current = (opts) => refreshCatalog(opts);
  const refreshCatalogVoid = useCallback(async (options?: { throwOnError?: boolean; includeQuota?: boolean }) => {
    const next = await refreshCatalog({ includeQuota: Boolean(options?.includeQuota) });
    if (!next && options?.throwOnError) throw new Error("catalog_refresh_failed");
  }, [refreshCatalog]);
  const refreshCatalogWithResult = useCallback(
    async (options?: { throwOnError?: boolean; includeQuota?: boolean }): Promise<CatalogResponse | null> => {
      const next = await refreshCatalog({ includeQuota: Boolean(options?.includeQuota) });
      if (!next && options?.throwOnError) throw new Error("catalog_refresh_failed");
      return next;
    },
    [refreshCatalog],
  );

  const scheduleCatalogRefresh = useCallback(() => {
    if (!viewVisibleRef.current) {
      hiddenDirtyRef.current.catalog = true;
      return;
    }
    if (catalogTimerRef.current !== null) return;
    catalogTimerRef.current = window.setTimeout(() => {
      catalogTimerRef.current = null;
      if (!viewVisibleRef.current) {
        hiddenDirtyRef.current.catalog = true;
        return;
      }
      void refreshCatalog();
    }, 400);
  }, [refreshCatalog]);

  const setVisibleState = useCallback(
    (next: boolean) => {
      const wasHidden = !viewVisibleRef.current;
      viewVisibleRef.current = next;
      setViewVisible(next);
      if (!next) {
        if (catalogTimerRef.current !== null) {
          window.clearTimeout(catalogTimerRef.current);
          catalogTimerRef.current = null;
          hiddenDirtyRef.current.catalog = true;
        }
        if (statusTimerRef.current !== null) {
          window.clearTimeout(statusTimerRef.current);
          statusTimerRef.current = null;
          hiddenDirtyRef.current.status = true;
        }
        return;
      }
      if (!wasHidden) return;
      const dirty = hiddenDirtyRef.current;
      const snapshot = { ...dirty };
      dirty.catalog = false;
      dirty.chat = false;
      dirty.group = false;
      dirty.groupsConfig = false;
      dirty.docs = false;
      dirty.files = false;
      dirty.filesWorkspaceId = undefined;
      dirty.progress = false;
      dirty.status = false;
      dirty.secretary = false;
      dirty.relay = false;
      dirty.historian = false;
      dirty.historianJobs = false;
      dirty.knowledge = false;
      if (
        !shouldReuseInFlightCatalogOnVisible({
          inFlight: catalogInFlightRef.current !== null,
          hiddenCatalogDirty: snapshot.catalog,
          catalogFailed: catalogFailedRef.current,
        })
      ) {
        void refreshCatalog();
      }
      if (snapshot.secretary) signalSecretaryChange();
      if (snapshot.relay) setRelaySignal((n) => n + 1);
      if (historianEnabled) {
        if (snapshot.historian) setHistorianSignal((n) => n + 1);
        if (snapshot.historianJobs) setHistorianJobsSignal((n) => n + 1);
        if (snapshot.knowledge) setKnowledgeSignal((n) => n + 1);
      }
      if (snapshot.groupsConfig) setGroupsConfigSignal((n) => n + 1);
      if (snapshot.docs) setDocsSignal((n) => n + 1);
      if (snapshot.files) {
        setFilesSignal((prev) => ({ seq: prev.seq + 1, workspaceId: snapshot.filesWorkspaceId }));
      }
      if (snapshot.progress) setProgressSignal((n) => n + 1);
      if (snapshot.group) setGroupChangedSignal((n) => n + 1);
      else if (snapshot.chat) setChatSignal((n) => n + 1);
      if (snapshot.status && !snapshot.group) setStatusSignal((n) => n + 1);
    },
    [refreshCatalog, signalSecretaryChange],
  );

  useUiEvent<MainSectionNavPayload>("shell.section", (payload) => {
    if (!payload?.section) return;
    setVisibleState(true);
    guardApplySectionNav(payload);
  });

  useUiEvent<MainSectionNavPayload>("shell.focus", (payload) => {
    if (!payload) return;
    if (payload.pageId && !String(payload.pageId).startsWith("written-") && !payload.section) return;
    setVisibleState(true);
    guardApplySectionNav(payload);
  });

  useUiEvent<{ visible?: boolean }>("shell.visibility", (payload) => {
    setVisibleState(payload?.visible !== false);
  });

  useEffect(() => {
    if (!viewVisible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const digit = matchQuickSwitchDigitEvent(event);
      if (digit === null) return;
      if (dialogStack.size() > 0) return;
      event.preventDefault();
      if (activeSectionRef.current !== "chat") {
        guardApplySectionNav({ pageId: "written-chat", section: "chat", quickSwitchIndex: digit });
      } else {
        setQuickSwitchRequest({ index: digit, seq: ++navSeqRef.current });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewVisible, guardApplySectionNav]);

  useEffect(() => {
    setMountedSections((prev) => (prev.has(activeSection) ? prev : new Set(prev).add(activeSection)));
  }, [activeSection]);

  const cliExitLedgerRef = useRef<Map<string, TerminalExitEvent>>(new Map());
  const cliStateEpochByIdRef = useRef<Map<string, number>>(new Map());
  const cliListSeqRef = useRef(0);
  const cliMutationEpochRef = useRef(0);

  const refreshCliSessions = useCallback(() => {
    if (!bridge) return;
    const reqSeq = ++cliListSeqRef.current;
    const startEpoch = cliMutationEpochRef.current;
    void bridge
      .invoke<{ sessions?: TerminalSessionInfo[] }>("terminal.list", { scope: "workbench" })
      .then((res) => {
        if (reqSeq !== cliListSeqRef.current) return;
        if (!Array.isArray(res?.sessions)) return;
        const mutatedInFlight = cliMutationEpochRef.current !== startEpoch;
        const exitLedgerSnapshot = new Map(cliExitLedgerRef.current);
        let stateMutatedIds: Set<string> | undefined;
        if (mutatedInFlight) {
          stateMutatedIds = new Set<string>();
          for (const [id, epoch] of cliStateEpochByIdRef.current.entries()) {
            if (epoch > startEpoch) stateMutatedIds.add(id);
          }
        } else {
          pruneCliExitLedger(cliExitLedgerRef.current, res.sessions);
          cliStateEpochByIdRef.current.clear();
        }
        setCliSessions((prev) =>
          reconcileCliSessionsFromList(prev, res.sessions!, exitLedgerSnapshot, mutatedInFlight, stateMutatedIds),
        );
      })
      .catch(() => undefined);
  }, [bridge]);

  const handleCliSessionStarted = useCallback((session: TerminalSessionInfo) => {
    if (session.meta?.workbench !== true) return;
    cliMutationEpochRef.current += 1;
    const exitLedgerSnapshot = new Map(cliExitLedgerRef.current);
    setCliSessions((prev) => applyCliSessionStartedToList(prev, session, exitLedgerSnapshot));
  }, []);

  const handleCliSessionKilled = useCallback((terminalId: string) => {
    if (!terminalId) return;
    recordCliSessionKilled(cliExitLedgerRef.current, terminalId);
    cliStateEpochByIdRef.current.delete(terminalId);
    cliMutationEpochRef.current += 1;
    setCliSessions((prev) => applyCliSessionKilledToList(prev, terminalId));
  }, []);

  useEffect(() => {
    refreshCliSessions();
  }, [refreshCliSessions]);

  useUiEvent<TerminalOpenedEvent>("terminal.opened", (ev) => {
    if (!ev?.session) return;
    handleCliSessionStarted(ev.session);
  });

  useUiEvent<TerminalStateEvent>("terminal.state", (ev) => {
    if (!ev?.terminalId || ev.workbench !== true) return;
    const epoch = ++cliMutationEpochRef.current;
    cliStateEpochByIdRef.current.set(ev.terminalId, epoch);
    const exitLedgerSnapshot = new Map(cliExitLedgerRef.current);
    setCliSessions((prev) => applyCliSessionStateToList(prev, ev, exitLedgerSnapshot));
  });

  useUiEvent<TerminalExitEvent>("terminal.exit", (ev) => {
    if (!ev?.terminalId || ev.workbench !== true) return;
    recordCliSessionExit(cliExitLedgerRef.current, ev);
    cliStateEpochByIdRef.current.delete(ev.terminalId);
    cliMutationEpochRef.current += 1;
    setCliSessions((prev) => applyCliSessionExitToList(prev, ev));
  });

  useEffect(() => {
    void refreshCatalog({ selectFirst: true });
  }, [refreshCatalog]);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
      if (catalogTimerRef.current !== null) window.clearTimeout(catalogTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      const hidden = Boolean(document.hidden);
      documentHiddenRef.current = hidden;
      setDocumentHidden(hidden);
      if (
        shouldRefreshCatalogOnDocumentVisible({
          documentHidden: hidden,
          viewVisible: viewVisibleRef.current,
          hiddenCatalogDirty: hiddenDirtyRef.current.catalog,
          catalogFailed: catalogFailedRef.current,
        })
      ) {
        hiddenDirtyRef.current.catalog = false;
        void refreshCatalogRef.current?.();
      }
    };
    const onUserInteraction = () => {
      if (viewVisibleRef.current && documentHiddenRef.current) {
        documentHiddenRef.current = false;
        setDocumentHidden(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onUserInteraction, { capture: true, passive: true });
    window.addEventListener("keydown", onUserInteraction, { capture: true, passive: true });
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onUserInteraction, true);
      window.removeEventListener("keydown", onUserInteraction, true);
    };
  }, []);

  const ensureIdentityDetails = useCallback(
    async (opts?: { force?: boolean }): Promise<void> => {
      if (!bridge) return;
      if (!opts?.force) {
        if (identityDetailLoadedRef.current) return;
        if (identityDetailInFlightRef.current) {
          await identityDetailInFlightRef.current;
          return;
        }
      }
      const seq = ++identityDetailSeqRef.current;
      setIdentityDetailsLoading(true);
      setIdentityDetailsError(false);
      const task = (async () => {
        try {
          const res = await bridge.invoke<IdentityHeavyDetailResponse>("groups.identities.detail", {});
          if (seq !== identityDetailSeqRef.current) return;
          identityDetailLoadedRef.current = true;
          setIdentityDetailsError(false);
          setIdentityDetailMap(indexIdentityHeavyDetails(res?.identities));
        } catch {
          if (seq === identityDetailSeqRef.current) {
            identityDetailLoadedRef.current = false;
            setIdentityDetailsError(true);
          }
        } finally {
          if (identityDetailSeqRef.current === seq) {
            identityDetailInFlightRef.current = null;
            setIdentityDetailsLoading(false);
          }
        }
      })();
      identityDetailInFlightRef.current = task;
      await task;
    },
    [bridge],
  );

  const invalidateIdentityDetails = useCallback(() => {
    identityDetailSeqRef.current += 1;
    identityDetailLoadedRef.current = false;
    identityDetailInFlightRef.current = null;
    setIdentityDetailMap(new Map());
    setIdentityDetailsError(false);
    setIdentityDetailsLoading(false);
    if (
      viewVisibleRef.current &&
      (activeSectionRef.current === "groups" ||
        activeSectionRef.current === "secretary" ||
        activeSectionRef.current === "templates")
    ) {
      void ensureIdentityDetails({ force: true });
    }
  }, [ensureIdentityDetails]);

  useEffect(() => {
    if (!viewVisible) return;
    if (activeSection === "groups" || activeSection === "secretary" || activeSection === "templates") {
      void ensureIdentityDetails();
    }
  }, [activeSection, viewVisible, ensureIdentityDetails]);

  useEffect(() => {
    unreadTrackerRef.current?.setViewContext({
      viewVisible,
      activeSection,
      selectedId: chatSelectedId,
      detailVisible: chatDetailVisible,
      documentHidden,
    });
  }, [viewVisible, activeSection, chatSelectedId, chatDetailVisible, documentHidden]);

  useUiEvent<WrittenChangedPayload>("hikoo.as-ai-has-written.changed", (payload) => {
    const data = payload ?? {};
    const current = chatSelectedIdRef.current;
    const activeSecId = parseSecretaryId(current);
    const activeRelaySel = parseRelaySelection(current);
    const visible = viewVisibleRef.current;
    const dirty = hiddenDirtyRef.current;
    if (data.filesChanged) {
      if (visible) {
        setFilesSignal((prev) => ({ seq: prev.seq + 1, workspaceId: data.workspaceId }));
      } else {
        dirty.files = true;
        dirty.filesWorkspaceId =
          dirty.filesWorkspaceId && dirty.filesWorkspaceId !== data.workspaceId
            ? undefined
            : data.workspaceId;
      }
      if (
        !data.groupChanged &&
        !data.chatChanged &&
        !data.docsChanged &&
        !data.progressChanged &&
        !data.secretaryChanged &&
        !data.relayChanged &&
        !data.listPrefsChanged &&
        !data.cliGroupsChanged &&
        !data.historianChanged &&
        !data.knowledgeChanged &&
        !data.distillJob &&
        !data.orgChartChanged &&
        data.idleAlert === undefined
      ) {
        return;
      }
    }
    if (data.historianChanged || data.knowledgeChanged || data.distillJob) {
      if (historianEnabled) {
        if (data.distillJob) setLiveDistillJob(data.distillJob);
        if (visible) {
          if (data.historianChanged) setHistorianSignal((n) => n + 1);
          if (data.distillJob) setHistorianJobsSignal((n) => n + 1);
          if (data.knowledgeChanged) setKnowledgeSignal((n) => n + 1);
        } else {
          if (data.historianChanged) dirty.historian = true;
          if (data.distillJob) dirty.historianJobs = true;
          if (data.knowledgeChanged) dirty.knowledge = true;
        }
      }
      if (!data.groupChanged && !data.secretaryChanged && !data.relayChanged && !data.docsChanged && !data.progressChanged) {
        return;
      }
    }
    if (data.orgChartChanged && !data.groupChanged && !data.secretaryChanged && !data.relayChanged && !data.docsChanged && !data.progressChanged) {
      return;
    }
    if (data.listPrefsChanged || data.cliGroupsChanged) {
      if (visible) scheduleCatalogRefresh();
      else dirty.catalog = true;
      if (!data.groupChanged && !data.secretaryChanged && !data.relayChanged && !data.docsChanged && !data.progressChanged && !data.workspaceId) return;
    }
    if (data.relayChanged) {
      const affectsSelection = activeRelaySel &&
        (!data.workspaceId || data.workspaceId === activeRelaySel.workspaceId) &&
        (!data.threadId || data.threadId === activeRelaySel.threadId);
      if (visible) {
        if (affectsSelection) setRelaySignal((n) => n + 1);
        scheduleCatalogRefresh();
      } else {
        if (affectsSelection) dirty.relay = true;
        dirty.catalog = true;
      }
      if (!data.groupChanged && !data.secretaryChanged && !data.docsChanged && !data.progressChanged) return;
    }
    if (data.secretaryChanged) {
      if (visible) {
        signalSecretaryChange(data.secretaryId);
        setGroupsConfigSignal((n) => n + 1);
        scheduleCatalogRefresh();
      } else {
        dirty.secretary = true;
        dirty.groupsConfig = true;
        dirty.catalog = true;
      }
      if (!data.workspaceId) return;
    }
    if (data.idleAlert !== undefined || data.progressChanged) {
      if (visible) scheduleCatalogRefresh();
      else dirty.catalog = true;
    }
    if (!data.workspaceId) {
      if (visible) {
        scheduleCatalogRefresh();
        setGroupsConfigSignal((n) => n + 1);
        if (current && !activeSecId && !activeRelaySel) setChatSignal((n) => n + 1);
      } else {
        dirty.catalog = true;
        dirty.groupsConfig = true;
        if (current && !activeSecId && !activeRelaySel) dirty.chat = true;
      }
      return;
    }
    if (data.groupChanged) {
      if (visible) {
        signalSecretaryChange();
        setGroupsConfigSignal((n) => n + 1);
        scheduleCatalogRefresh();
      } else {
        dirty.secretary = true;
        dirty.groupsConfig = true;
        dirty.catalog = true;
      }
    } else if (data.chatChanged) {
      const nextActivityAt = data.lastActivityAt;
      const nextTs = nextActivityAt ? Date.parse(nextActivityAt) : Number.NaN;
      if (nextActivityAt && Number.isFinite(nextTs)) {
        const wsId = data.workspaceId;
        const known = latestActivityRef.current.get(wsId);
        if (!known || nextTs > known.ts) latestActivityRef.current.set(wsId, { at: nextActivityAt, ts: nextTs });
        setCatalog((prev) => {
          const idx = prev.groups.findIndex((g) => g.workspaceId === wsId);
          if (idx < 0) return prev;
          const prevTs = Date.parse(prev.groups[idx].lastActivityAt ?? "");
          if (Number.isFinite(prevTs) && nextTs <= prevTs) return prev;
          const groups = prev.groups.slice();
          groups[idx] = { ...groups[idx], lastActivityAt: nextActivityAt };
          return { ...prev, groups };
        });
      }
      if (catalogFailedRef.current && !catalogInFlightRef.current && catalogTimerRef.current === null) {
        if (visible) scheduleCatalogRefresh();
        else dirty.catalog = true;
      }
    } else if (!data.docsChanged) {
      if (visible) scheduleCatalogRefresh();
      else dirty.catalog = true;
    }
    if (data.workspaceId === current) {
      const memberStatusChanged = !data.groupChanged && !data.chatChanged && !data.docsChanged && !data.progressChanged && data.idleAlert === undefined;
      if (visible) {
        if (data.docsChanged) setDocsSignal((n) => n + 1);
        if (data.progressChanged) setProgressSignal((n) => n + 1);
        if (memberStatusChanged) setStatusSignal((n) => n + 1);
        if (data.groupChanged) {
          setGroupChangedSignal((n) => n + 1);
        } else if (!data.docsChanged && !data.progressChanged) {
          setChatSignal((n) => n + 1);
        }
      } else {
        if (data.docsChanged) dirty.docs = true;
        if (data.progressChanged) dirty.progress = true;
        if (memberStatusChanged) dirty.status = true;
        if (data.groupChanged) dirty.group = true;
        else if (!data.docsChanged && !data.progressChanged) dirty.chat = true;
      }
    }
  });

  useUiEvent<HarnessSessionEventPayload>("harness.session.event", (payload) => {
    const sid = payload?.sessionId;
    const ev = payload?.event;
    if (
      sid &&
      ev &&
      (ev.type === "metrics" ||
        ev.type === "turn-completed" ||
        ev.type === "turn-failed" ||
        ev.type === "session-closed")
    ) {
      const known = catalogRef.current.secretaries?.some((s) => s.sessionId === sid);
      if (!known && catalogInFlightRef.current) {
        recordPendingSessionMetrics(pendingSecMetricsRef.current, sid, ev);
      } else {
        setCatalog((prev) => {
          const list = prev.secretaries;
          if (!list?.length) return prev;
          const idx = list.findIndex((s) => s.sessionId === sid);
          if (idx < 0) return prev;
          const current = list[idx];
          const { changed, metrics } = applySessionEventMetrics(current.metrics, ev);
          if (!changed) return prev;
          secMetricsPatchVerRef.current.set(current.id, (secMetricsPatchVerRef.current.get(current.id) ?? 0) + 1);
          const secretaries = list.slice();
          secretaries[idx] = metrics ? { ...current, metrics } : { ...current, metrics: undefined };
          return { ...prev, secretaries };
        });
      }
    }
    if (!isLifecycleSessionEvent(ev?.type)) return;
    if (viewVisibleRef.current) {
      scheduleCatalogRefresh();
    } else {
      hiddenDirtyRef.current.catalog = true;
    }
    const current = chatSelectedIdRef.current;
    if (
      activeSectionRef.current === "chat" &&
      current &&
      !parseSecretaryId(current) &&
      !parseRelaySelection(current) &&
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: sid,
        currentWorkspaceId: current,
        secretaries: catalogRef.current.secretaries,
        sessionOwnerById: sessionOwnerByIdRef.current,
      })
    ) {
      if (!viewVisibleRef.current) {
        hiddenDirtyRef.current.status = true;
        return;
      }
      if (statusTimerRef.current !== null) return;
      statusTimerRef.current = window.setTimeout(() => {
        statusTimerRef.current = null;
        if (!viewVisibleRef.current) {
          hiddenDirtyRef.current.status = true;
          return;
        }
        setStatusSignal((n) => n + 1);
      }, 250);
    }
  });

  useUiEvent<{ kind?: string }>("opendata.changed", (payload) => {
    if (payload?.kind && !CATALOG_OPENDATA_KINDS.has(payload.kind)) return;
    if (isIdentityDetailOpenDataKind(payload?.kind)) {
      invalidateIdentityDetails();
    }
    const quotaAffected = isQuotaRelevantOpenDataKind(payload?.kind);
    const updateRelay = parseRelaySelection(chatSelectedIdRef.current) &&
      (!payload?.kind || ["identity", "harness", "gateway", "workspace"].includes(payload.kind));
    if (quotaAffected) quotaGateRef.current.markDirty();
    if (viewVisibleRef.current) {
      if (updateRelay) setRelaySignal((n) => n + 1);
      scheduleCatalogRefresh();
    } else {
      if (updateRelay) hiddenDirtyRef.current.relay = true;
      hiddenDirtyRef.current.catalog = true;
    }
  });

  useUiEvent("throne.reconnected", () => {
    invalidateIdentityDetails();
    const hasActiveWorkspace = Boolean(
      chatSelectedIdRef.current && !parseSecretaryId(chatSelectedIdRef.current) && !parseRelaySelection(chatSelectedIdRef.current),
    );
    if (!viewVisibleRef.current) {
      const dirty = hiddenDirtyRef.current;
      dirty.catalog = true;
      quotaGateRef.current.markDirty();
      dirty.secretary = true;
      dirty.relay = true;
      if (historianEnabled) {
        dirty.historian = true;
        dirty.historianJobs = true;
        dirty.knowledge = true;
      }
      dirty.groupsConfig = true;
      if (hasActiveWorkspace) {
        dirty.group = true;
        dirty.docs = true;
        dirty.progress = true;
        dirty.status = true;
      }
      return;
    }
    void refreshCatalog({ includeQuota: true });
    refreshCliSessions();
    signalSecretaryChange();
    setRelaySignal((n) => n + 1);
    if (historianEnabled) {
      setHistorianSignal((n) => n + 1);
      setHistorianJobsSignal((n) => n + 1);
      setKnowledgeSignal((n) => n + 1);
    }
    setGroupsConfigSignal((n) => n + 1);
    if (hasActiveWorkspace) {
      setGroupChangedSignal((n) => n + 1);
      setDocsSignal((n) => n + 1);
      setProgressSignal((n) => n + 1);
    }
  });

  useUiEvent("hikoo.as-ai-has-written.quota.changed", () => {
    if (
      activeSectionRef.current === "chat" &&
      chatSelectedIdRef.current &&
      !parseSecretaryId(chatSelectedIdRef.current) &&
      !parseRelaySelection(chatSelectedIdRef.current)
    ) {
      if (!viewVisibleRef.current) {
        hiddenDirtyRef.current.status = true;
        return;
      }
      setStatusSignal((n) => n + 1);
    }
  });

  useUiEvent<Partial<QuotaChangedEvent>>(CORE_QUOTA_CHANGED_EVENT, (payload) => {
    const scope = payload?.scope;
    const scopeId = payload?.scopeId;
    const snapshot = payload?.snapshot;
    if (scope && scopeId) {
      const evSeq = ++quotaEventClockRef.current;
      const bucket = (payload?.bucket ?? (snapshot && "bucket" in snapshot ? snapshot.bucket : undefined))?.trim();
      const key = bucket ? `${scope}:${scopeId}:${bucket}` : `${scope}:${scopeId}`;
      quotaScopeEventSeqRef.current.set(key, evSeq);
    }
    if (snapshot === null) {
      setQuotaMap((prev) => removeQuotaSnapshot(prev, scope, scopeId, payload?.bucket));
      if (scope === "account" && scopeId) {
        accountClearSeqRef.current = quotaEventClockRef.current;
        const clearedId = scopeId;
        setQuotaAccounts((prev) =>
          prev.some((acc) => acc.id === clearedId && acc.quota)
            ? prev.map((acc) => (acc.id === clearedId ? { ...acc, quota: null } : acc))
            : prev,
        );
      }
      return;
    }
    if (!snapshot) return;
    setQuotaMap((prev) => mergeQuotaSnapshot(prev, scope, scopeId, snapshot));
  });

  useUiEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, () => {
    quotaRefreshSeqRef.current += 1;
    if (!viewVisibleRef.current) {
      quotaGateRef.current.markDirty();
      return;
    }
    refreshQuotaState();
  });

  useUiEvent<{ gatewayId?: string; snapshot?: GatewayQuotaSnapshot | null }>("hikoo.gate-of-ai.quota.changed", (payload) => {
    if (payload?.gatewayId) {
      const evSeq = ++quotaEventClockRef.current;
      quotaScopeEventSeqRef.current.set(`gateway:${payload.gatewayId}`, evSeq);
    }
    setQuotaMap((prev) => applyGatewayQuotaEvent(prev, payload?.gatewayId, payload?.snapshot));
  });

  const memberNamesByWorkspaceRef = useRef<Map<string, ReadonlyMap<string, string>>>(new Map());
  const sessionOwnerByIdRef = useRef<Map<string, string>>(new Map());
  const handleGroupMembersLoaded = useCallback((workspaceId: string, names: ReadonlyMap<string, string>) => {
    memberNamesByWorkspaceRef.current.set(workspaceId, new Map(names));
  }, []);
  const handleGroupSessionsLoaded = useCallback((workspaceId: string, sessionIds: readonly string[]) => {
    replaceSessionOwnersForScope(sessionOwnerByIdRef.current, workspaceId, sessionIds);
  }, []);
  const handleRelaySessionsLoaded = useCallback(
    (workspaceId: string, threadId: string, sessionIds: readonly string[]) => {
      replaceSessionOwnersForScope(sessionOwnerByIdRef.current, relaySelection(workspaceId, threadId), sessionIds);
    },
    [],
  );

  useUiEvent<DirectFailedEventPayload>("hikoo.as-ai-has-written.direct.failed", (payload) => {
    const msg = formatDirectFailureToast(payload, (wsId, memberId) => {
      if (wsId) return memberNamesByWorkspaceRef.current.get(wsId)?.get(memberId);
      for (const names of memberNamesByWorkspaceRef.current.values()) {
        const hit = names.get(memberId);
        if (hit) return hit;
      }
      return undefined;
    });
    if (msg) toast.push({ tone: "error", text: msg });
  });

  const standardIdentitiesRef = useRef<readonly StandardIdentityItem[]>([]);

  useUiEvent<SecretaryReplyCompletedPayload>(SECRETARY_REPLY_COMPLETED_EVENT, (payload) => {
    if (!payload || typeof payload.secretaryId !== "string" || !payload.secretaryId.trim()) return;
    if (!preferencesReadyRef.current) return;
    if (!replyDeduperRef.current.markIfNew(payload)) return;
    const initialPrefs = preferencesRef.current;
    if (initialPrefs.secretaryCompleteSound === false && initialPrefs.secretaryCompleteNotification === false) return;
    if (initialPrefs.secretaryNotifySkipAutoPatrol !== false && payload.autoPatrolRoutine === true) return;
    void (async () => {
      let focusState: WindowFocusStateSnapshot;
      if (initialPrefs.secretaryNotifyOnlyWhenUnfocused === false) {
        focusState = { focused: false, visible: false, viewVisible: false };
      } else {
        const hostFocus = bridge
          ? await bridge.invoke<WindowFocusStateSnapshot>("shell.windowFocusState", {}).catch(() => null)
          : null;
        if (hostFocus && typeof hostFocus.focused === "boolean" && typeof hostFocus.visible === "boolean") {
          focusState = hostFocus;
        } else {
          const docVisible = typeof document !== "undefined" ? document.visibilityState === "visible" : false;
          const docFocused =
            typeof document !== "undefined" && typeof document.hasFocus === "function" ? document.hasFocus() : docVisible;
          focusState = {
            focused: docVisible && docFocused,
            visible: docVisible,
            viewVisible: viewVisibleRef.current,
          };
        }
      }
      if (!preferencesReadyRef.current) return;
      const latestPrefs = preferencesRef.current;
      const decision = evaluateSecretaryNotifyDecision({
        payload,
        preferences: latestPrefs,
        focusState,
        activeSection: activeSectionRef.current,
        selectedSecretaryId: parseSecretaryId(chatSelectedIdRef.current),
        detailVisible: chatDetailVisibleRef.current,
      });
      if (decision.playSound) {
        sound.play("chime", { enabled: true });
      }
      if (decision.sendNotification && bridge) {
        const secRecord = catalogRef.current.secretaries?.find((s) => s.id === payload.secretaryId);
        const title = formatSecretaryNotificationTitle(
          payload.secretaryName?.trim() ||
            (secRecord ? secretaryDisplayName(secRecord, standardIdentitiesRef.current) : ""),
          t("written.sec.genericName", "秘书"),
        );
        const body = formatSecretaryNotificationBody(payload.text);
        await bridge
          .invoke("shell.nativeNotify", {
            title,
            body,
            navigate: { pageId: "written-chat", section: "chat", secretaryId: payload.secretaryId },
          })
          .catch(() => undefined);
      }
    })();
  });

  useEffect(() => {
    if (!bridge || !preferencesReady) return;
    void bridge.invoke("shell.secretaryNotifyReady", { ready: true }).catch(() => undefined);
    return () => {
      void bridge.invoke("shell.secretaryNotifyReady", { ready: false }).catch(() => undefined);
    };
  }, [bridge, preferencesReady]);

  const enrichedCatalog = useMemo<CatalogResponse>(
    () =>
      identityDetailMap.size === 0
        ? catalog
        : { ...catalog, identities: mergeIdentityDetails(catalog.identities, identityDetailMap) },
    [catalog, identityDetailMap],
  );

  const secretaries = enrichedCatalog.secretaries ?? [];
  const relayThreads = enrichedCatalog.relayThreads ?? [];

  const standardIdentities = useMemo(
    () =>
      enrichedCatalog.identities
        .filter((i) => typeof i.ref.identity === "string" || typeof i.ref.harness === "string")
        .map((i) => ({
          id: i.ref.identity ? `identity:${i.ref.identity}` : `harness:${i.ref.harness!}`,
          ref: i.ref,
          default: i.default,
          name: i.name,
          avatar: i.avatar,
          description: i.description,
          accountId: i.accountId,
          accountPool: i.accountPool,
          tags: i.tags,
          userTags: i.userTags,
          fromMarket: i.fromMarket,
          marketCategories: i.marketCategories,
          targetId: i.targetId,
          harnessId: i.harnessId,
          model: i.model,
          quotaBuckets: i.quotaBuckets,
          quotaScopeBucket: i.quotaScopeBucket,
          contextWindowTokens: i.contextWindowTokens,
          gateway: i.gateway,
          gatewayName: i.gatewayName,
          reasoningEffort: i.reasoningEffort,
          systemPrompt: i.systemPrompt,
          tools: i.tools,
          resolvedTools: i.resolvedTools,
          pendingSetup: i.pendingSetup,
          issues: i.issues,
        })),
    [enrichedCatalog.identities],
  );
  standardIdentitiesRef.current = standardIdentities;

  const handleDismissAlert = useCallback(
    async (workspaceId: string, escalatedId: string) => {
      if (!bridge) return;
      try {
        await bridge.invoke("idle.dismiss", { workspaceId, escalatedId });
        await refreshCatalog();
      } catch (err) {
        toast.push({ tone: "error", text: formatVortexError(err) });
      }
    },
    [bridge, refreshCatalog, toast],
  );

  const writtenEmpty = loaded && catalog.groups.length === 0 && secretaries.length === 0 && relayThreads.length === 0;
  const guide = useProgressiveGuideState("hikoo.guide.written", writtenEmpty);
  const hasChannel = secretaries.some((s) => (s.channelCount ?? 0) > 0);

  const [handoffDraftConfirm, setHandoffDraftConfirm] = useState<{
    workspaceId: string;
    groupName: string;
    task: string;
    onCommitted?: () => void;
  } | null>(null);

  const handoffTaskToExistingGroup = useCallback(
    (workspaceId: string, sourceTask: string, onCommitted?: () => void) => {
      const task = sourceTask.trim();
      if (!task) {
        onCommitted?.();
        navigateSection({ pageId: "written-chat", section: "chat", workspaceId });
        return;
      }
      if (readChatDraft(workspaceId).text.trim()) {
        const groupName =
          catalogRef.current.groups.find((g) => g.workspaceId === workspaceId)?.name || workspaceId;
        setHandoffDraftConfirm({ workspaceId, groupName, task, onCommitted });
        return;
      }
      prefillChatDraft(workspaceId, task, { clearMentions: true });
      onCommitted?.();
      navigateSection({ pageId: "written-chat", section: "chat", workspaceId });
      setStatus(t("written.sec.handoff.groupPrefilled", "已带入原任务到项目组草稿，按回车即可发送。"));
    },
    [navigateSection, setStatus],
  );

  const openQuickDerive = useCallback((onPicked: (created: DerivedIdentityResult) => void) => setDeriveModal({ open: true, onPicked }), []);
  const openScanHarness = useCallback(
    (onTrusted: ScanHarnessTrustedHandler) => {
      const returnPageId = `written-${activeSectionRef.current}` as ShellBookmarkPageId;
      pendingScanRef.current = { returnPageId, onTrusted };
      if (!bridge) {
        setStatus(t("written.scan.standaloneHint", "请在主窗口或「身份」中扫描并信任本机 AI 引擎后返回刷新。"), true);
        return;
      }
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-path-of-ai",
          action: "scan",
          returnPageId,
        })
        .catch(() => {
          setStatus(t("written.scan.standaloneHint", "请在主窗口或「身份」中扫描并信任本机 AI 引擎后返回刷新。"), true);
        });
    },
    [bridge, setStatus],
  );

  const guideSteps = useMemo<GuideStep[]>(
    () => [
      {
        id: "engine",
        title: t("written.guide.s.engineTitle", "先连上一个 AI 工具"),
        detail: t(
          "written.guide.s.engineDetail",
          "项目组、秘书和接力都靠你电脑上的 AI 工具（比如 Claude Code、Codex）来干活，先扫描并确认信任一个。",
        ),
        status: catalog.identities.length > 0 ? "ready" : "pending",
        actionLabel: t("written.guide.s.engineAction", "扫描本机 AI 工具"),
        onAction: () => openScanHarness(() => false),
      },
      {
        id: "group",
        title: t("written.guide.s.groupTitle", "建项目组，或套用团队模板"),
        detail: t(
          "written.guide.s.groupDetail",
          "选一个代码文件夹，让几个 AI 分工写代码；也可以直接套用现成的团队模板。",
        ),
        status: catalog.groups.length > 0 ? "ready" : "pending",
        actionLabel: t("written.guide.s.groupAction", "逛项目组模板"),
        onAction: () => navigateSection({ pageId: "written-templates", section: "templates", tab: "market" }),
      },
      {
        id: "secretary",
        title: t("written.guide.s.secretaryTitle", "建一个私人秘书"),
        detail: t(
          "written.guide.s.secretaryDetail",
          "选一个 AI 工具、起个名字就能聊；以后还能在「外部渠道」里接上手机聊天软件。",
        ),
        status: secretaries.length > 0 || hasChannel ? "ready" : "pending",
        actionLabel: t("written.guide.s.secretaryAction", "新建个人秘书"),
        onAction: () => navigateSection({ pageId: "written-secretary", section: "secretary", action: "new-secretary" }),
      },
      {
        id: "relay",
        title: t("written.guide.s.relayTitle", "让几个 AI 轮流接手一段对话"),
        detail: t(
          "written.guide.s.relayDetail",
          "在同一个对话里随时换另一个 AI 继续，前面的内容会自动带上。",
        ),
        status: relayThreads.length > 0 ? "ready" : "pending",
        actionLabel: t("written.guide.s.relayAction", "发起接力对话"),
        onAction: () => {
          navigateSection({ pageId: "written-chat", section: "chat" });
          setRelayCreateRequest({ seq: ++navSeqRef.current });
        },
      },
    ],
    [catalog.groups.length, catalog.identities.length, hasChannel, locale, navigateSection, openScanHarness, relayThreads.length, secretaries.length],
  );
  const handleQuickDeriveCreated = useCallback((created: DerivedIdentityResult) => {
    setCatalog((prev) =>
      prev.identities.some((item) => item.ref.identity === created.id)
        ? prev
        : { ...prev, identities: [...prev.identities, { ...created, ref: { identity: created.id }, issues: [] }] },
    );
    invalidateIdentityDetails();
    deriveModal.onPicked?.(created);
  }, [deriveModal, invalidateIdentityDetails]);
  const applyQuotaSnapshots = useCallback(
    (snapshots: readonly (import("@hikoo-core/ai-law-contracts").UnifiedQuotaSnapshot | GatewayQuotaSnapshot)[]) => {
      setQuotaMap((prev) => mergeQuotaSnapshots(prev, snapshots));
    },
    [],
  );
  const identityCtxValue = useMemo(
    () => ({
      quotaMap,
      quotaAccounts,
      adapterCapabilities: enrichedCatalog.adapterCapabilities,
      identities: enrichedCatalog.identities,
      identityDetailsLoading,
      identityDetailsError,
      ensureIdentityDetails,
      openQuickDerive,
      openScanHarness,
      mergeQuotaSnapshots: applyQuotaSnapshots,
    }),
    [
      quotaMap,
      quotaAccounts,
      enrichedCatalog.adapterCapabilities,
      enrichedCatalog.identities,
      identityDetailsLoading,
      identityDetailsError,
      ensureIdentityDetails,
      openQuickDerive,
      openScanHarness,
      applyQuotaSnapshots,
    ],
  );

  const guideTrigger = (
    <GuideTriggerButton open={guide.open} onToggle={guide.toggle} attention={guide.needsAttention} />
  );

  return (
    <WrittenIdentityContext.Provider value={identityCtxValue}>
    <main
      className="written-root"
      id="written-page"
      data-section={activeSection}
      data-unread-count={unreadSnapshot.totalUnreadCount || undefined}
      data-dialog-inert-root=""
    >
      <section className="paper-tabpanel written-panel" id="panel">
        <div className="written-panel-body">
              {(activeSection === "chat" || activeSection === "secretary" || activeSection === "groups") && (
                <HostMcpReloadBanner className="written-host-mcp-banner" />
              )}
              {guide.open && (
                <ProgressiveGuidePanel
                  storageKey="hikoo.guide.written"
                  title={t("written.guide.title", "如AI所书 · 速查指引")}
                  subtitle={t(
                    "written.guide.sub",
                    "按要做的事选：项目组让几个 AI 合作写代码，秘书帮你统筹和答疑，接力让不同 AI 轮流接手同一段对话。",
                  )}
                  open={guide.open}
                  onOpenChange={guide.setOpen}
                  compact
                  hideCollapsedBar
                  questions={[]}
                  steps={guideSteps}
                />
              )}
              {activeSection === "chat" && (
                <SurfaceScopeProvider active={activeSection === "chat" && viewVisible}>
                  <IdleAlertsBar
                    alerts={catalog.idleAlerts ?? []}
                    onOpenSecretary={(secId) => {
                      const targetId =
                        secId && secretaries.some((s) => s.id === secId)
                          ? secId
                          : pickFallbackSecretaryId(secretaries);
                      if (targetId) {
                        const nextSel = secretarySelection(targetId);
                        if (chatSelectedId === nextSel) {
                          handleUserSelectChatId(nextSel, { reveal: true });
                        } else {
                          runWorkbenchFileGuard(chatFileGuardRef, () => handleUserSelectChatId(nextSel, { reveal: true }));
                        }
                      } else {
                        navigateSection({ section: "secretary" });
                      }
                    }}
                    onOpenWorkspace={(wsId) => {
                      if (chatSelectedId === wsId) {
                        handleUserSelectChatId(wsId, { reveal: true });
                      } else {
                        runWorkbenchFileGuard(chatFileGuardRef, () => handleUserSelectChatId(wsId, { reveal: true }));
                      }
                    }}
                    onDismiss={handleDismissAlert}
                  />
                  <ChatWorkbenchPage
                    catalog={enrichedCatalog}
                    loaded={loaded}
                    catalogError={catalogError}
                    guideTrigger={guideTrigger}
                    selectedId={chatSelectedId}
                    onSelectId={handleUserSelectChatId}
                    fileDirtyGuardRef={chatFileGuardRef}
                    standardIdentities={standardIdentities}
                    chatSignal={chatSignal}
                    chatRevealSeq={chatRevealSeq}
                    quickSwitchRequest={quickSwitchRequest}
                    onQuickSwitchHandled={(seq) => {
                      setQuickSwitchRequest((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    groupChangedSignal={groupChangedSignal}
                    docsSignal={docsSignal}
                    filesSignal={filesSignal}
                    progressSignal={progressSignal}
                    statusSignal={statusSignal}
                    secretarySignal={secretarySignal}
                    relaySignal={relaySignal}
                    cliSessions={cliSessions}
                    cliGroupsNavRequest={cliGroupsNavQueue[0] ?? null}
                    onCliGroupsNavHandled={(seq) => {
                      setCliGroupsNavQueue((prev) => prev.filter((item) => item.seq !== seq));
                    }}
                    onCliGroupsReplace={(nextGroups) => {
                      setCatalog((prev) => ({ ...prev, cliGroups: nextGroups }));
                    }}
                    onCliSessionStarted={handleCliSessionStarted}
                    onCliSessionKilled={handleCliSessionKilled}
                    relayCreateRequest={relayCreateRequest}
                    seatResumeRequest={seatResumeRequest}
                    onSeatResumeHandled={(seq) => {
                      stripResumeSeatFromHash();
                      setSeatResumeRequest((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    secretaryHandoffRequest={secretaryHandoffRequest}
                    onSecretaryHandoffHandled={(seq) => {
                      setSecretaryHandoffRequest((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    visible={viewVisible}
                    sectionEpoch={sectionEpoch}
                    unreadKeys={unreadSnapshot.unreadKeys}
                    onDetailVisibleChange={handleChatDetailVisibleChange}
                    onSessionDeleted={handleSessionDeleted}
                    onNavigateSection={navigateSection}
                    onRefreshCatalog={refreshCatalogVoid}
                    onGroupMembersLoaded={handleGroupMembersLoaded}
                    onGroupSessionsLoaded={handleGroupSessionsLoaded}
                    onRelaySessionsLoaded={handleRelaySessionsLoaded}
                    onStatus={setStatus}
                  />
                </SurfaceScopeProvider>
              )}

              {(activeSection === "secretary" || mountedSections.has("secretary")) && (
                <SectionHost active={activeSection === "secretary"} visible={viewVisible}>
                  <SecretaryPage
                    catalog={enrichedCatalog}
                    loaded={loaded}
                    guideTrigger={guideTrigger}
                    catalogSuccessSeq={catalogSuccessSeq}
                    standardIdentities={standardIdentities}
                    initialSecretaryId={focusSecretary?.id ?? null}
                    initialSecretarySeq={focusSecretary?.seq ?? 0}
                    initialSecretarySubTab={focusSecretary?.subTab ?? null}
                    initialSecretaryFocus={focusSecretary?.focus ?? null}
                    initialTab={focusSecretaryTab?.tab ?? null}
                    initialTabSeq={focusSecretaryTab?.seq ?? 0}
                    onboardingCreateRequest={onboardingCreateSecretary}
                    onOnboardingCreateHandled={(seq) => {
                      setOnboardingCreateSecretary((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    secretarySignal={secretaryEditorSignal}
                    sectionEpoch={sectionEpoch}
                    active={activeSection === "secretary" && viewVisible}
                    onNavigateSection={navigateSection}
                    onRefreshCatalog={refreshCatalogVoid}
                    onSessionDeleted={handleSessionDeleted}
                    onStatus={setStatus}
                  />
                </SectionHost>
              )}

              {(activeSection === "groups" || mountedSections.has("groups")) && (
                <SectionHost active={activeSection === "groups"} visible={viewVisible}>
                  <GroupsConfigPage
                    catalog={enrichedCatalog}
                    loaded={loaded}
                    guideTrigger={guideTrigger}
                    initialWorkspaceId={focusWorkspace?.id ?? null}
                    initialWorkspaceSeq={focusWorkspace?.seq ?? 0}
                    initialTab={focusWorkspace?.tab ?? null}
                    initialMemberId={focusWorkspace?.memberId ?? null}
                    createPrefill={groupCreatePrefill}
                    onCreatePrefillHandled={(seq) => {
                      setGroupCreatePrefill((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    active={activeSection === "groups" && viewVisible}
                    groupsConfigSignal={groupsConfigSignal}
                    sectionEpoch={sectionEpoch}
                    onNavigateSection={navigateSection}
                    onHandoffToGroup={handoffTaskToExistingGroup}
                    onRefreshCatalog={refreshCatalogWithResult}
                    onStatus={setStatus}
                  />
                </SectionHost>
              )}

              {(activeSection === "templates" || mountedSections.has("templates")) && (
                <SectionHost active={activeSection === "templates"} visible={viewVisible}>
                  <TemplatesPage
                    catalog={enrichedCatalog}
                    loaded={loaded}
                    guideTrigger={guideTrigger}
                    initialTab={focusTemplatesTab?.tab}
                    initialTabSeq={focusTemplatesTab?.seq ?? 0}
                    handoffRequest={templateHandoffRequest}
                    onHandoffHandled={(seq) => {
                      setTemplateHandoffRequest((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    onboardingBrowseRequest={onboardingBrowseTemplates}
                    onOnboardingBrowseHandled={(seq) => {
                      setOnboardingBrowseTemplates((prev) => (prev?.seq === seq ? null : prev));
                    }}
                    sectionEpoch={sectionEpoch}
                    active={activeSection === "templates" && viewVisible}
                    onNavigateSection={navigateSection}
                    onRefreshCatalog={refreshCatalogVoid}
                    onStatus={setStatus}
                  />
                </SectionHost>
              )}

              {(activeSection === "historian" || mountedSections.has("historian")) && (
                <SectionHost active={activeSection === "historian"} visible={viewVisible}>
                  <HistorianPage
                    active={activeSection === "historian" && viewVisible}
                    historianSignal={historianSignal}
                    jobsSignal={historianJobsSignal}
                    knowledgeSignal={knowledgeSignal}
                    liveJobEvent={liveDistillJob}
                    focusRequest={focusHistorian}
                    onStatus={setStatus}
                  />
                </SectionHost>
              )}

              {(activeSection === "usage" || mountedSections.has("usage")) && (
                <SectionHost active={activeSection === "usage"} visible={viewVisible}>
                  <UsageOverviewPage
                    active={activeSection === "usage" && viewVisible}
                    focusRequest={focusUsage}
                    onStatus={setStatus}
                  />
                </SectionHost>
              )}
            </div>
      </section>
      <QuickDeriveIdentityDialog
        open={deriveModal.open}
        onClose={() => setDeriveModal((prev) => ({ ...prev, open: false }))}
        onCreated={handleQuickDeriveCreated}
        onRefreshCatalog={refreshCatalogVoid}
        onScanHarness={() =>
          openScanHarness((harnessId) => {
            setDeriveRefresh({ seq: ++deriveRefreshSeqRef.current, preferredHarnessId: harnessId });
          })
        }
        catalogRefreshSeq={deriveRefresh.seq}
        preferredHarnessId={deriveRefresh.preferredHarnessId}
      />
      <ConfirmDialog
        open={Boolean(handoffDraftConfirm)}
        title={t("written.sec.handoff.replaceDraftTitle", "目标项目组已有未发送草稿")}
        text={t(
          "written.sec.handoff.replaceDraftText",
          "「{name}」输入框中已有未发送草稿。替换转入将清空原草稿与 @ 提及并填入本次任务；取消则保留原草稿。",
          { name: handoffDraftConfirm?.groupName ?? "" },
        )}
        confirmLabel={t("written.sec.handoff.replaceDraftConfirm", "替换原草稿转入")}
        cancelLabel={t("written.sec.handoff.replaceDraftCancel", "取消保留原稿")}
        onCancel={() => setHandoffDraftConfirm(null)}
        onConfirm={() => {
          const pending = handoffDraftConfirm;
          setHandoffDraftConfirm(null);
          if (!pending) return;
          prefillChatDraft(pending.workspaceId, pending.task, { clearMentions: true });
          pending.onCommitted?.();
          navigateSection({ pageId: "written-chat", section: "chat", workspaceId: pending.workspaceId });
          setStatus(t("written.sec.handoff.groupPrefilled", "已带入原任务到项目组草稿，按回车即可发送。"));
        }}
      />
    </main>
    </WrittenIdentityContext.Provider>
  );
}
