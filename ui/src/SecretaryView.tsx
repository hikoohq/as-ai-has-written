import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { clampChatImageLimit, quotaScopeKey, type QuotaGetResult } from "@hikoo-core/ai-law-contracts";
import { i18n, stripHarnessDisplaySuffix } from "@hikoo-core/ai-weaver-ui";
import {
  ActionMenu, Button, ConfirmDialog, DetailBar, EmptyState, Notice, Select, StatusBadge,
  isFreshValidQuotaSnapshot, supportsTuiResume, useAutoQuotaRefresh, usePaperToast, useUiBridge, useUiEvent, useUiPreferences, formatVortexError,
  type ActionMenuItem, type AutoQuotaRefreshTarget, type FileLinkTarget, type SessionLiveTurn,
} from "@hikoo-core/ai-weaver-ui/react";
import { EmbeddedTerminalView } from "@hikoo-core/ai-weaver-ui/terminal";
import {
  readQuoteDraft,
  readSecretaryDraft,
  saveQuoteDraft,
  saveSecretaryDraft,
  subscribeDraftPrefill,
} from "./composer-drafts.js";
import { t } from "./i18n.js";
import { formatIdentityDisplayName } from "./identity-jump.js";
import { isSecretaryIdentityReady } from "./pending-setup.js";
import { SecretaryFallbackBanner } from "./GroupFallbackBanner.js";
import { fallbackOriginDisplayLabel, primarySeatAvatarHint } from "./member-fallback.js";
import { secretaryActionTitle } from "./secretary-action-titles.js";
import type { ForwardTargets } from "./ForwardPopover.js";
import {
  applyLiveTurnEvent, applySessionEventMetrics, consumePendingSessionMetrics, createInFlightTurnBuffer,
  createLiveTurnScheduler, isLifecycleSessionEvent, mergeSequencedPages, reconcileLiveTurnSnapshot,
  recordInFlightTurnEvent, recordPendingSessionMetrics,
  type HarnessSessionEventPayload, type InFlightTurnBuffer, type PendingSessionMetrics,
} from "./live-context.js";
import { MemberTelemetryChip } from "./MemberTelemetryChip.js";
import { buildScopedPreviewId } from "./preview-helpers.js";
import { QuotaAlertPill, buildSecretaryQuotaRefreshCall } from "./QuotaAlertPill.js";
import { RightPreviewPane, type RightPreviewTarget } from "./RightPreviewPane.js";
import {
  appendDraftQuote,
  hasAnyQuoteNote,
  toPayloadQuotes,
  type DraftQuoteItem,
} from "./quote-helpers.js";
import {
  APPROVAL_MODE_MAP,
  APPROVAL_MODE_SELECT_OPTIONS,
  isWideningApprovalMode,
  resolveSecretaryApprovalMode,
  SecretaryAutoAllConfirmDialog,
} from "./SecretaryApprovalModeField.js";
import { SecretaryApprovals } from "./SecretaryApprovals.js";
import { SecretaryChatList } from "./SecretaryChatList.js";
import {
  buildDraftQuotesFromMessage,
  checkQueueRestoreCapacity,
  countNewIncomingAttachments,
  formatQueueCapacityError,
  mergeRestoredDraftText,
  type PendingQueueItem,
} from "./PendingQueueTray.js";
import { readDraftAttachmentsForScope, restoreUploadedDraftAttachments } from "./useChatAttachments.js";
import { formatUsageCompactTokens } from "./GroupUsageDrawer.js";
import { SecretaryUsageDrawer } from "./SecretaryUsageDrawer.js";
import { SecretaryManagedGroupsBar } from "./SecretaryManagedGroupsBar.js";
import { partitionManagedGroups } from "./secretary-managed-groups.js";
import { buildGroupInactiveReasons } from "./secretary-archived-filter.js";
import { createChatRefreshRunner } from "./chat-refresh.js";
import {
  resolveBindingQuotaScope,
  shouldRefreshSecretaryForQuotaEvent,
  type SecretaryQuotaChangedPayload,
} from "./secretary-refresh.js";
import {
  formatQuotaRefreshFeedback,
  hasAnyPriorQuotaCache,
  projectIncomingQuotaForIdentity,
  resolveLatestCheckedAt,
  resolveSecretaryAutoQuotaDescriptor,
  shouldApplySecretaryQuotaUpdate,
} from "./quota-auto-refresh.js";
import { resolveFullQuotaSnapshotForProjected } from "./identity-options.js";
import {
  appendMessageToSecretarySnapshot,
  evictSecretarySnapshot,
  isSecretaryRotating,
  MAX_ANCHOR_BACKFILL_PAGES,
  mergeIncomingSecretaryChat,
  readSecretarySnapshot,
  SECRETARY_PAGE_LIMIT,
  setSecretaryRotating,
  shouldSurfaceSecretarySyncError,
  subscribeSecretaryRotating,
  writeSecretarySnapshot,
  type SecretaryViewSnapshot,
} from "./secretary-snapshot.js";
import { resolveRunningSlashCommand } from "./running-command.js";
import { isSecretarySystemNotice } from "./system-notice-pref.js";
import { buildHideSystemNoticesMenuItem, useHideSystemNotices } from "./SystemNoticeToggle.js";
import {
  isPrivateCommandError,
  localizePrivateCommandNotice,
  patchDynamicCommands,
  resolveEffectiveNativeCommands,
  type PrivateSlashAlternativeHandlers,
} from "./usePrivateSlash.js";
import { readChatScrollAnchor, useChatScrollAnchor } from "./useChatScrollAnchor.js";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { isLoginRequiredError, isSecretaryNotFoundError } from "./written-errors.js";
import {
  Icon, isErrorSessionState, labelForSecretaryState, resolveSecretaryAvatar, resolveSecretaryIdentity, resolveTuiCapabilities, secretaryDisplayName, secretaryListKey, shortNativeId, toneForSecretaryState,
  type BusySendMode, type ChatAttachmentItem, type GroupSummary, type HarnessNativeCommand, type HarnessSessionMetrics, type ListPrefs, type PrivateCommandMode, type PrivateCommandResult,
  type SecretaryApproval, type SecretaryApprovalMode, type SecretaryChatPageResponse, type SecretaryHandoffRequest,
  type SecretaryMessage, type SecretaryRotateResponse, type SecretaryStateResponse, type SecretaryUsageResponse, type StandardIdentityItem,
  type TaskOverviewGroup, type TaskOverviewResponse,
} from "./types.js";

const PAGE_LIMIT = SECRETARY_PAGE_LIMIT;

function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export interface SecretaryViewProps {
  secretaryId: string;
  catalogLastCompletedSeq?: number;
  groups: GroupSummary[];
  /** Sidebar list preferences (pinned / archived) used by the global archive check. */
  listPrefs?: Pick<ListPrefs, "pinned" | "archived"> | null;
  identities: StandardIdentityItem[];
  forwardTargets?: ForwardTargets;
  refreshSignal: number;
  visible?: boolean;
  handoffRequest?: SecretaryHandoffRequest | null;
  onHandoffHandled?: (seq: number) => void;
  onBack?: () => void;
  onRefreshList: (options?: { throwOnError?: boolean; includeQuota?: boolean }) => Promise<void>;
  onOpenWorkspace: (workspaceId: string) => void;
  onOpenSecretaryConfig: (
    secretaryId: string,
    options?: { subTab?: "basic" | "bindings"; focus?: "identity" },
  ) => void;
  onStatus: (text: string, error?: boolean) => void;
  onAtBottomChange?: (sessionKey: string, atBottom: boolean) => void;
  onSessionDeleted?: (sessionKey: string) => void;
}

export function SecretaryView({
  secretaryId, catalogLastCompletedSeq, groups, listPrefs, identities, forwardTargets, refreshSignal, visible = true,
  handoffRequest, onHandoffHandled,
  onBack, onRefreshList, onOpenWorkspace, onOpenSecretaryConfig, onStatus, onAtBottomChange, onSessionDeleted,
}: SecretaryViewProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const initialSnapshotRef = useRef<SecretaryViewSnapshot | null | undefined>(undefined);
  if (initialSnapshotRef.current === undefined) {
    initialSnapshotRef.current = readSecretarySnapshot(secretaryId);
  }
  const initialSnapshot = initialSnapshotRef.current;

  const { adapterCapabilities, mergeQuotaSnapshots, quotaMap } = useWrittenIdentityContext();
  const [state, setState] = useState<SecretaryStateResponse | null>(() => initialSnapshot?.state ?? null);
  const [loadedSecretaryId, setLoadedSecretaryId] = useState<string | null>(() =>
    initialSnapshot ? secretaryId : null,
  );
  const [hasFreshState, setHasFreshState] = useState(false);
  const [syncingSnapshot, setSyncingSnapshot] = useState(() => Boolean(initialSnapshot));
  const [syncError, setSyncError] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<SecretaryMessage[]>(
    () => initialSnapshot?.state.chat ?? [],
  );
  const [hasMore, setHasMore] = useState<boolean>(() => initialSnapshot?.hasMore ?? false);
  const [oldestSeq, setOldestSeq] = useState<number | null>(() => initialSnapshot?.oldestSeq ?? null);
  const [restoringAnchor, setRestoringAnchor] = useState<boolean>(() => {
    const saved = readChatScrollAnchor(`secretary:${secretaryId}`);
    if (!saved || saved.atBottom || !saved.anchorId) return false;
    return !initialSnapshot?.state.chat.some((m) => m.id === saved.anchorId);
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const [sending, setSending] = useState(false);
  const [runningCommand, setRunningCommand] = useState<string | null>(null);
  const runningCommandRef = useRef<string | null>(null);
  const [queueBusyKey, setQueueBusyKey] = useState<string | null>(null);
  const [focusComposerSignal, setFocusComposerSignal] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loginRequired, setLoginRequired] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const isRotating = useSyncExternalStore(
    subscribeSecretaryRotating,
    () => isSecretaryRotating(secretaryId),
    () => false,
  );
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [confirmAutoAll, setConfirmAutoAll] = useState(false);
  const [confirmInterruptTui, setConfirmInterruptTui] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [usageDrawerOpen, setUsageDrawerOpen] = useState(false);
  const [usageBadge, setUsageBadge] = useState<{ totalTokens: number | null; requests: number } | null>(null);
  const usageBadgeSeqRef = useRef(0);
  const { preferences, setPreferences } = useUiPreferences();
  const [draft, setDraft] = useState(() => readSecretaryDraft(secretaryId));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const secretaryIdRef = useRef(secretaryId);
  secretaryIdRef.current = secretaryId;
  const [quoteQueue, setQuoteQueue] = useState<DraftQuoteItem[]>(() => readQuoteDraft(`secretary:${secretaryId}`));
  const [focusQuoteId, setFocusQuoteId] = useState<string | null>(null);
  const quoteQueueRef = useRef(quoteQueue);
  quoteQueueRef.current = quoteQueue;
  const [liveTurn, setLiveTurn] = useState<SessionLiveTurn | null>(null);
  const [taskOverview, setTaskOverview] = useState<TaskOverviewGroup[]>([]);
  const [hideSystemNotices, setHideSystemNotices] = useHideSystemNotices();
  const [rightPreview, setRightPreview] = useState<RightPreviewTarget | null>(null);
  const rightPreviewSeqRef = useRef(0);
  const previewSplitRef = useRef<HTMLDivElement | null>(null);

  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const hiddenDirtyRef = useRef({ state: false, tasks: false });
  const lastRefreshSignalRef = useRef(refreshSignal);
  const loadSeqRef = useRef(0);
  const taskOverviewSeqRef = useRef(0);
  const refreshRunner = useMemo(createChatRefreshRunner, []);
  const identitiesRef = useRef(identities);
  identitiesRef.current = identities;
  const notFoundReportedRef = useRef<string | null>(null);
  const stateRef = useRef<SecretaryStateResponse | null>(state);
  const loadedSecretaryIdRef = useRef<string | null>(loadedSecretaryId);
  const hasFreshStateRef = useRef(false);
  const minCommittedSeqRef = useRef(0);
  const catalogLastCompletedSeqRef = useRef<number | undefined>(catalogLastCompletedSeq);
  catalogLastCompletedSeqRef.current = catalogLastCompletedSeq;
  const chatMessagesRef = useRef<SecretaryMessage[]>(chatMessages);
  const hasMoreRef = useRef<boolean>(hasMore);
  const restoringAnchorRef = useRef<boolean>(restoringAnchor);
  const pendingScrollToBottomRef = useRef(false);
  const deletedRef = useRef(false);
  const disconnectedRef = useRef(false);
  const didInitialBackfillRef = useRef(false);
  const userCancelledBackfillRef = useRef(false);
  const backfillTokenRef = useRef(0);
  const liveTurnBuf = useMemo(() => createLiveTurnScheduler(setLiveTurn), []);
  const inFlightRef = useRef<InFlightTurnBuffer | null>(null);
  const metricsPatchVerRef = useRef(0);
  const latestMetricsPatchRef = useRef<{ sessionId: string; metrics: HarnessSessionMetrics | undefined } | null>(null);
  const commandsPatchVerRef = useRef(0);
  const latestCommandsPatchRef = useRef<{ sessionId: string; commands: readonly HarnessNativeCommand[] } | null>(null);
  const pendingMetricsRef = useRef(new Map<string, PendingSessionMetrics>());
  const oldestSeqRef = useRef<number | null>(oldestSeq);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  stateRef.current = state;
  chatMessagesRef.current = chatMessages;
  hasMoreRef.current = hasMore;
  restoringAnchorRef.current = restoringAnchor;
  oldestSeqRef.current = oldestSeq;

  const cancelAnchorBackfill = useCallback(() => {
    userCancelledBackfillRef.current = true;
    backfillTokenRef.current += 1;
    if (restoringAnchorRef.current) {
      restoringAnchorRef.current = false;
      setRestoringAnchor(false);
    }
  }, []);

  const visibleChatMessages = useMemo(
    () => (hideSystemNotices ? chatMessages.filter((m) => !isSecretarySystemNotice(m)) : chatMessages),
    [chatMessages, hideSystemNotices],
  );
  const hiddenSystemCount = hideSystemNotices ? chatMessages.length - visibleChatMessages.length : 0;
  const allMessageKeys = useMemo(() => chatMessages.map((m) => m.id), [chatMessages]);
  const messageKeys = useMemo(() => visibleChatMessages.map((m) => m.id), [visibleChatMessages]);
  const lastMsg = visibleChatMessages[visibleChatMessages.length - 1];
  const [progressiveRenderedCount, setProgressiveRenderedCount] = useState(0);
  const livePartsSig = liveTurn
    ? `${liveTurn.messageId}:${liveTurn.status}:${liveTurn.parts.length}:${liveTurn.parts.reduce((sum, part) => sum + ("text" in part && typeof part.text === "string" ? part.text.length : 1), 0)}`
    : "";
  const liveSignal = `${progressiveRenderedCount}:${lastMsg?.id ?? ""}:${lastMsg?.text.length ?? 0}:${livePartsSig}:${Boolean(state?.session.busy) || sending}`;
  const scrollSessionKey = `secretary:${secretaryId}`;
  const handleAtBottomChange = useCallback(
    (atBottom: boolean) => {
      onAtBottomChange?.(scrollSessionKey, atBottom);
    },
    [onAtBottomChange, scrollSessionKey],
  );
  const scrollAnchor = useChatScrollAnchor({
    sessionKey: scrollSessionKey,
    scrollRef,
    itemKeys: messageKeys,
    allItemKeys: allMessageKeys,
    ready: Boolean(state) && loadedSecretaryId === secretaryId && !state?.session.tui && !restoringAnchor,
    hasMoreOlder: hasMore,
    liveSignal,
    visible,
    active: visible && !confirmAutoAll && !confirmInterruptTui && !confirmRotate && !confirmReset && !usageDrawerOpen,
    modalScope: "background",
    onAtBottomChange: handleAtBottomChange,
  });
  const handleBeforeProgressiveExpand = useCallback(() => {
    if (!scrollAnchor.atBottomRef.current) {
      scrollAnchor.beforePrepend();
    }
  }, [scrollAnchor]);

  useLayoutEffect(() => {
    if (!restoringAnchor && pendingScrollToBottomRef.current) {
      pendingScrollToBottomRef.current = false;
      scrollAnchor.scrollToBottom({ behavior: "auto" });
    }
  }, [restoringAnchor, scrollAnchor]);

  // Any bidirectional user scroll/touch/key input during anchor restore immediately yields control.
  const hasChatContainer = Boolean(state) && !state?.session.tui;
  useEffect(() => {
    if (!restoringAnchor || !hasChatContainer) return;
    const el = scrollRef.current;
    if (!el) return;
    const onUserIntent = () => cancelAnchorBackfill();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "PageUp" || e.key === "PageDown" || e.key === "Home" || e.key === "End" || e.key === " ") {
        cancelAnchorBackfill();
      }
    };
    el.addEventListener("wheel", onUserIntent, { passive: true });
    el.addEventListener("touchstart", onUserIntent, { passive: true });
    el.addEventListener("pointerdown", onUserIntent, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("wheel", onUserIntent);
      el.removeEventListener("touchstart", onUserIntent);
      el.removeEventListener("pointerdown", onUserIntent);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [restoringAnchor, hasChatContainer, cancelAnchorBackfill]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
      taskOverviewSeqRef.current++;
      backfillTokenRef.current++;
      refreshRunner.cancel();
      liveTurnBuf.cancel();
      const curId = secretaryIdRef.current;
      if (
        !deletedRef.current &&
        !disconnectedRef.current &&
        hasFreshStateRef.current &&
        loadedSecretaryIdRef.current === curId &&
        stateRef.current
      ) {
        const savedAnchor = readChatScrollAnchor(`secretary:${curId}`);
        writeSecretarySnapshot(curId, {
          state: stateRef.current,
          chatMessages: chatMessagesRef.current,
          hasMore: hasMoreRef.current,
          oldestSeq: oldestSeqRef.current,
          anchorId: savedAnchor && !savedAnchor.atBottom ? savedAnchor.anchorId : undefined,
        });
      }
    };
  }, [liveTurnBuf, refreshRunner]);

  useEffect(() => {
    taskOverviewSeqRef.current++;
    setRightPreview(null);
    setUsageDrawerOpen(false);
    setUsageBadge(null);
    setQueueBusyKey(null);
    usageBadgeSeqRef.current += 1;
    notFoundReportedRef.current = null;
    deletedRef.current = false;
    minCommittedSeqRef.current = 0;
    return () => {
      backfillTokenRef.current++;
      liveTurnBuf.cancel();
    };
  }, [secretaryId, liveTurnBuf]);

  const fetchSecretaryUsageBadge = useCallback(
    async (targetSecretaryId: string) => {
      if (!bridge || !targetSecretaryId) return;
      const seq = ++usageBadgeSeqRef.current;
      try {
        const res = await bridge.invoke<SecretaryUsageResponse>("secretary.usage.get", {
          secretaryId: targetSecretaryId,
          range: "all",
          includeCurrentSession: false,
        });
        if (!mountedRef.current || seq !== usageBadgeSeqRef.current) return;
        setUsageBadge({
          totalTokens: res.cumulative.totals.totalTokens,
          requests: res.cumulative.totals.requests,
        });
      } catch {
        // Silent degradation on lightweight header badge; full error is surfaced inside SecretaryUsageDrawer.
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!visible || !bridge || !secretaryId) return;
    void fetchSecretaryUsageBadge(secretaryId);
    return () => {
      usageBadgeSeqRef.current += 1;
    };
  }, [visible, bridge, secretaryId, fetchSecretaryUsageBadge]);

  const handleSecretaryUsageSummaryLoaded = useCallback(
    (summary: SecretaryUsageResponse) => {
      if (summary.secretaryId !== secretaryId) return;
      usageBadgeSeqRef.current += 1;
      setUsageBadge({
        totalTokens: summary.cumulative.totals.totalTokens,
        requests: summary.cumulative.totals.requests,
      });
    },
    [secretaryId],
  );

  const handleSecretaryDeleted = useCallback(
    (notifyList = true) => {
      deletedRef.current = true;
      loadSeqRef.current += 1;
      backfillTokenRef.current += 1;
      refreshRunner.cancel();
      liveTurnBuf.cancel();
      evictSecretarySnapshot(secretaryId);
      loadedSecretaryIdRef.current = null;
      hasFreshStateRef.current = false;
      minCommittedSeqRef.current = 0;
      stateRef.current = null;
      chatMessagesRef.current = [];
      hasMoreRef.current = false;
      oldestSeqRef.current = null;
      restoringAnchorRef.current = false;
      setLoadedSecretaryId(null);
      setHasFreshState(false);
      setSyncingSnapshot(false);
      setSyncError(null);
      setState(null);
      setChatMessages([]);
      setHasMore(false);
      setOldestSeq(null);
      setRestoringAnchor(false);
      setConfirmAutoAll(false);
      setConfirmInterruptTui(false);
      setConfirmRotate(false);
      setConfirmReset(false);
      setLoadError(null);
      if (notifyList && notFoundReportedRef.current !== secretaryId) {
        notFoundReportedRef.current = secretaryId;
        onSessionDeleted?.(secretaryListKey(secretaryId));
        void onRefreshList();
      }
    },
    [secretaryId, liveTurnBuf, refreshRunner, onSessionDeleted, onRefreshList],
  );

  const previewWorkspaceId = useMemo(
    () => buildScopedPreviewId("sec", secretaryId),
    [secretaryId],
  );
  const handleOpenFileLink = useCallback((file: FileLinkTarget) => {
    rightPreviewSeqRef.current += 1;
    setRightPreview({ kind: "file", file, seq: rightPreviewSeqRef.current });
  }, []);
  const handleOpenExternalLink = useCallback((url: string) => {
    rightPreviewSeqRef.current += 1;
    setRightPreview({ kind: "web", url, seq: rightPreviewSeqRef.current });
  }, []);
  const handleCloseRightPreview = useCallback(() => setRightPreview(null), []);

  const secretaryName = state ? secretaryDisplayName(state.config, identities) : "秘书";
  const identityLabel = (cfg: { identity?: string; harness?: string }) => {
    const key = cfg.identity ? `identity:${cfg.identity}` : cfg.harness ? `harness:${cfg.harness}` : "";
    if (!key) return t("written.sec.noIdentity", "未绑定身份");
    const found =
      identities.find((i) => i.id === key) ??
      (cfg.identity ? identities.find((i) => i.ref?.identity === cfg.identity) : undefined) ??
      (cfg.harness ? identities.find((i) => !i.ref?.identity && i.ref?.harness === cfg.harness) : undefined);
    if (found) return formatIdentityDisplayName(found.name);
    return identities.length > 0
      ? t("written.sec.card.pendingIdentity", "待配身份")
      : t("written.sec.unknownIdentity", "已配置身份");
  };

  const clearLiveTurn = useCallback(() => {
    liveTurnBuf.flush(null);
  }, [liveTurnBuf]);

  const runRefreshPass = useCallback(
    async (opts: { silent: boolean }): Promise<{ sawTerminal?: boolean }> => {
      if (!bridge) return {};
      const seq = ++loadSeqRef.current;
      const metricsVerBefore = metricsPatchVerRef.current;
      const commandsVerBefore = commandsPatchVerRef.current;
      pendingMetricsRef.current.clear();
      const tracker = createInFlightTurnBuffer(!liveTurnBuf.current);
      inFlightRef.current = tracker;
      const lastDisplayedSeqBefore = chatMessagesRef.current[chatMessagesRef.current.length - 1]?.seq ?? 0;
      const showSyncing =
        stateRef.current !== null &&
        (!hasFreshStateRef.current ||
          !opts.silent ||
          (typeof catalogLastCompletedSeqRef.current === "number" &&
            catalogLastCompletedSeqRef.current > lastDisplayedSeqBefore));
      if (showSyncing) setSyncingSnapshot(true);
      if (!opts.silent) setSyncError(null);
      try {
        const next = await bridge.invoke<SecretaryStateResponse>("secretary.get", { secretaryId, limit: PAGE_LIMIT });
        if (!mountedRef.current || seq !== loadSeqRef.current) return {};
        inFlightRef.current = null;
        deletedRef.current = false;
        notFoundReportedRef.current = null;
        initialSnapshotRef.current = null;
        const prevState = stateRef.current;
        const prevSessionId = prevState?.session.sessionId;
        const pending = consumePendingSessionMetrics(
          pendingMetricsRef.current,
          next.session.sessionId,
          next.session.metrics,
        );
        pendingMetricsRef.current.clear();
        let nextState: SecretaryStateResponse = pending.applied
          ? {
              ...next,
              session: pending.metrics
                ? { ...next.session, metrics: pending.metrics }
                : { ...next.session, metrics: undefined },
            }
          : next;
        if (pending.applied) metricsPatchVerRef.current += 1;

        const nextSid = nextState.session.sessionId;
        if (
          !pending.applied &&
          nextSid &&
          metricsPatchVerRef.current !== metricsVerBefore &&
          latestMetricsPatchRef.current?.sessionId === nextSid
        ) {
          const patchedMetrics = latestMetricsPatchRef.current.metrics;
          nextState = {
            ...nextState,
            session: patchedMetrics
              ? { ...nextState.session, metrics: patchedMetrics }
              : { ...nextState.session, metrics: undefined },
          };
        }
        if (
          nextSid &&
          nextState.nativeCommands &&
          commandsPatchVerRef.current !== commandsVerBefore &&
          latestCommandsPatchRef.current?.sessionId === nextSid
        ) {
          nextState = {
            ...nextState,
            nativeCommands: patchDynamicCommands(nextState.nativeCommands, latestCommandsPatchRef.current.commands),
          };
        }

        const isSameLoadedSecretary = loadedSecretaryIdRef.current === secretaryId;
        const nextChatResult = mergeIncomingSecretaryChat({
          prevMessages: isSameLoadedSecretary ? chatMessagesRef.current : [],
          prevHasMore: hasMoreRef.current,
          prevOldestSeq: oldestSeqRef.current,
          incomingMessages: next.chat,
          incomingHasMore: next.hasMore,
          incomingOldestSeq: next.oldestSeq,
          preserveLoadedOlder: isSameLoadedSecretary,
        });
        const incomingMaxSeq = nextChatResult.messages[nextChatResult.messages.length - 1]?.seq ?? 0;
        const sameSession = !prevSessionId || prevSessionId === nextState.session.sessionId;
        let finalMessages = nextChatResult.messages;
        if (isSameLoadedSecretary && sameSession && minCommittedSeqRef.current > incomingMaxSeq) {
          const newerLocal = chatMessagesRef.current.filter((m) => m.seq > incomingMaxSeq);
          if (newerLocal.length > 0) {
            finalMessages = mergeSequencedPages(finalMessages, newerLocal);
          }
        }
        if (incomingMaxSeq >= minCommittedSeqRef.current) {
          minCommittedSeqRef.current = incomingMaxSeq;
        }

        loadedSecretaryIdRef.current = secretaryId;
        hasFreshStateRef.current = true;
        stateRef.current = nextState;
        chatMessagesRef.current = finalMessages;
        hasMoreRef.current = nextChatResult.hasMore;
        oldestSeqRef.current = finalMessages[0]?.seq ?? nextChatResult.oldestSeq;

        setLoadedSecretaryId(secretaryId);
        setHasFreshState(true);
        setSyncingSnapshot(false);
        setSyncError(null);
        setState(nextState);
        setLoadError(null);
        if (next.session.state === "idle" || next.session.state === "running") setLoginRequired(false);
        const sessionChanged = Boolean(prevSessionId && prevSessionId !== next.session.sessionId);
        const nextRunning = Boolean(next.session.running ?? next.session.state === "running");
        const baseLiveTurn = next.liveTurn ?? (!sessionChanged && nextRunning ? liveTurnBuf.current ?? undefined : undefined);
        const reconciled = reconcileLiveTurnSnapshot(baseLiveTurn, sessionChanged ? null : liveTurnBuf.current, tracker);
        liveTurnBuf.flush(reconciled);
        setChatMessages(finalMessages);
        setHasMore(nextChatResult.hasMore);
        setOldestSeq(oldestSeqRef.current);

        const savedAnchor = readChatScrollAnchor(`secretary:${secretaryId}`);
        writeSecretarySnapshot(secretaryId, {
          state: nextState,
          chatMessages: finalMessages,
          hasMore: nextChatResult.hasMore,
          oldestSeq: oldestSeqRef.current,
          anchorId: savedAnchor && !savedAnchor.atBottom ? savedAnchor.anchorId : undefined,
        });

        if (!didInitialBackfillRef.current) {
          didInitialBackfillRef.current = true;
          const saved = readChatScrollAnchor(`secretary:${secretaryId}`);
          const targetAnchorId =
            !userCancelledBackfillRef.current && saved && !saved.atBottom && saved.anchorId
              ? saved.anchorId
              : null;
          if (
            targetAnchorId &&
            !nextChatResult.messages.some((m) => m.id === targetAnchorId) &&
            nextChatResult.hasMore &&
            nextChatResult.oldestSeq !== null &&
            visibleRef.current
          ) {
            const token = ++backfillTokenRef.current;
            void (async () => {
              let curHasMore = nextChatResult.hasMore;
              let curOldestSeq: number | null = nextChatResult.oldestSeq;
              let pages = 0;
              try {
                while (pages < MAX_ANCHOR_BACKFILL_PAGES && curHasMore && curOldestSeq !== null) {
                  if (pages > 0) await nextFrame();
                  if (!mountedRef.current || deletedRef.current || !visibleRef.current || backfillTokenRef.current !== token) {
                    return;
                  }
                  const expectedOldestSeq = curOldestSeq;
                  let page: SecretaryChatPageResponse;
                  try {
                    page = await bridge.invoke<SecretaryChatPageResponse>("secretary.get", {
                      secretaryId,
                      beforeSeq: expectedOldestSeq,
                      limit: PAGE_LIMIT,
                    });
                  } catch (err) {
                    if (mountedRef.current && backfillTokenRef.current === token && isSecretaryNotFoundError(err)) {
                      handleSecretaryDeleted(true);
                    }
                    return;
                  }
                  if (
                    !mountedRef.current ||
                    deletedRef.current ||
                    !visibleRef.current ||
                    backfillTokenRef.current !== token ||
                    oldestSeqRef.current !== expectedOldestSeq
                  ) {
                    return;
                  }
                  if (page.chat.length === 0) {
                    hasMoreRef.current = false;
                    setHasMore(false);
                    return;
                  }
                  if (page.chat[page.chat.length - 1].seq >= expectedOldestSeq) {
                    return;
                  }
                  pages += 1;
                  const hitTarget = page.chat.some((m) => m.id === targetAnchorId);
                  const merged = mergeSequencedPages(page.chat, chatMessagesRef.current);
                  chatMessagesRef.current = merged;
                  hasMoreRef.current = page.hasMore;
                  oldestSeqRef.current = page.oldestSeq;
                  setChatMessages(merged);
                  setHasMore(page.hasMore);
                  setOldestSeq(page.oldestSeq);
                  if (hitTarget) return;
                  curHasMore = page.hasMore;
                  curOldestSeq = page.oldestSeq;
                  if (curOldestSeq === null || curOldestSeq >= expectedOldestSeq) return;
                }
              } finally {
                if (mountedRef.current && backfillTokenRef.current === token && restoringAnchorRef.current) {
                  restoringAnchorRef.current = false;
                  setRestoringAnchor(false);
                }
              }
            })();
          } else if (restoringAnchorRef.current) {
            restoringAnchorRef.current = false;
            setRestoringAnchor(false);
          }
        }
        return { sawTerminal: tracker.sawTerminal };
      } catch (err) {
        if (mountedRef.current && seq === loadSeqRef.current) {
          inFlightRef.current = null;
          setSyncingSnapshot(false);
          if (isSecretaryNotFoundError(err)) {
            handleSecretaryDeleted(true);
            return {};
          }
          if (restoringAnchorRef.current) {
            restoringAnchorRef.current = false;
            setRestoringAnchor(false);
          }
          const lastDisplayedSeq = chatMessagesRef.current[chatMessagesRef.current.length - 1]?.seq ?? 0;
          if (
            shouldSurfaceSecretarySyncError({
              silent: opts.silent,
              hasFreshState: hasFreshStateRef.current,
              catalogLastCompletedSeq: catalogLastCompletedSeqRef.current,
              lastDisplayedSeq,
            })
          ) {
            const msg = formatVortexError(err);
            if (stateRef.current) {
              setSyncError(msg);
            } else {
              setLoadError(msg);
            }
            onStatus(msg, true);
          }
        }
        return {};
      }
    },
    [bridge, secretaryId, liveTurnBuf, onStatus, handleSecretaryDeleted],
  );

  const refresh = useCallback(
    (opts: { silent?: boolean } = {}) => {
      if (!bridge) return Promise.resolve();
      return refreshRunner.run(secretaryId, opts, runRefreshPass);
    },
    [bridge, secretaryId, refreshRunner, runRefreshPass],
  );

  const inactiveGroupReasons = useMemo(
    () => buildGroupInactiveReasons(groups, listPrefs),
    [groups, listPrefs],
  );

  const managedGroups = useMemo(
    () =>
      partitionManagedGroups(
        groups,
        secretaryId,
        state?.managedGroupIds,
        state?.coManagedGroupIds,
        listPrefs,
      ),
    [groups, secretaryId, state?.managedGroupIds, state?.coManagedGroupIds, listPrefs],
  );

  const isCurrentSecretaryLoaded = Boolean(state) && loadedSecretaryId === secretaryId;
  const managedWorkspaceIds = useMemo(
    () => (isCurrentSecretaryLoaded ? [...managedGroups.allManagedGroupIds].sort() : null),
    [isCurrentSecretaryLoaded, managedGroups.allManagedGroupIds],
  );
  const managedWorkspaceIdsKey = managedWorkspaceIds ? managedWorkspaceIds.join("\0") : null;
  const managedWorkspaceIdsRef = useRef<string[] | null>(null);
  managedWorkspaceIdsRef.current = managedWorkspaceIds;

  const loadTaskOverview = useCallback(async () => {
    if (!bridge) return;
    const workspaceIds = managedWorkspaceIdsRef.current;
    if (workspaceIds === null) return;
    const seq = ++taskOverviewSeqRef.current;
    if (workspaceIds.length === 0) {
      setTaskOverview([]);
      return;
    }
    try {
      const res = await bridge.invoke<TaskOverviewResponse>("tasks.overview", { workspaceIds });
      if (mountedRef.current && seq === taskOverviewSeqRef.current) {
        setTaskOverview(Array.isArray(res?.groups) ? res.groups : []);
      }
    } catch {
      // Non-critical reference picker data.
    }
  }, [bridge]);

  useEffect(() => {
    const savedDraft = readSecretaryDraft(secretaryId);
    draftRef.current = savedDraft;
    setDraft(savedDraft);
    const savedQuotes = readQuoteDraft(`secretary:${secretaryId}`);
    quoteQueueRef.current = savedQuotes;
    setQuoteQueue(savedQuotes);
    setFocusQuoteId(null);
    const unsubPrefill = subscribeDraftPrefill((notice) => {
      if (notice.key !== `secretary:${secretaryId}`) return;
      draftRef.current = notice.text;
      setDraft(notice.text);
    });
    return () => {
      unsubPrefill();
    };
  }, [secretaryId]);

  const prefilledHandoffSeqRef = useRef(0);
  const handledHandoffSeqRef = useRef(0);
  useEffect(() => {
    if (!handoffRequest || handoffRequest.secretaryId !== secretaryId) return;
    if (handoffRequest.seq <= handledHandoffSeqRef.current) return;
    if (handoffRequest.firstTask && handoffRequest.seq > prefilledHandoffSeqRef.current) {
      prefilledHandoffSeqRef.current = handoffRequest.seq;
      draftRef.current = handoffRequest.firstTask;
      setDraft(handoffRequest.firstTask);
      saveSecretaryDraft(secretaryId, handoffRequest.firstTask);
    }
    if (!state || loadedSecretaryId !== secretaryId || !hasFreshState) return;
    handledHandoffSeqRef.current = handoffRequest.seq;
    onHandoffHandled?.(handoffRequest.seq);
    if (!handoffRequest.autoEnable || state.config.enabled) {
      if (handoffRequest.firstTask) {
        onStatus(`已切换到「${secretaryName}」并填入首条任务，按回车即可发送。`);
      }
      return;
    }
    if (!(state.config.identity || state.config.harness)) {
      onStatus(`已填入首条任务；请先为「${secretaryName}」绑定身份后再启用。`, true);
      return;
    }
    if (!bridge) return;
    void (async () => {
      setBusyAction("enable");
      try {
        await bridge.invoke("secretary.configure", { secretaryId, enabled: true });
        await Promise.all([refresh({ silent: true }), onRefreshList()]);
        if (mountedRef.current) {
          onStatus(`已自动启用「${secretaryName}」并填入首条任务，按回车即可发送。`);
        }
      } catch (err) {
        if (mountedRef.current) onStatus(formatVortexError(err), true);
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    })();
  }, [handoffRequest, secretaryId, state, loadedSecretaryId, hasFreshState, bridge, secretaryName, onHandoffHandled, onRefreshList, onStatus, refresh]);

  useEffect(() => {
    const silent = loadedSecretaryIdRef.current === secretaryId;
    void refresh({ silent });
  }, [refresh, secretaryId]);
  useEffect(() => {
    if (managedWorkspaceIdsKey === null) return;
    void loadTaskOverview();
  }, [loadTaskOverview, secretaryId, managedWorkspaceIdsKey]);
  useEffect(() => {
    const signalBumped = refreshSignal !== lastRefreshSignalRef.current;
    if (signalBumped) lastRefreshSignalRef.current = refreshSignal;
    if (!visible) {
      backfillTokenRef.current += 1;
      if (restoringAnchorRef.current) {
        didInitialBackfillRef.current = false;
        hiddenDirtyRef.current.state = true;
      }
      if (signalBumped) {
        hiddenDirtyRef.current.state = true;
        hiddenDirtyRef.current.tasks = true;
      }
      return;
    }
    const dirty = hiddenDirtyRef.current;
    const needState = signalBumped || dirty.state;
    const needTasks = dirty.tasks;
    dirty.state = false;
    dirty.tasks = false;
    if (needState) void refresh({ silent: true });
    if (needTasks) void loadTaskOverview();
  }, [visible, refreshSignal, refresh, loadTaskOverview]);

  useUiEvent<{ workspaceId?: string; progressChanged?: boolean; groupChanged?: boolean }>("hikoo.as-ai-has-written.changed", (payload) => {
    if (payload?.progressChanged || payload?.groupChanged) {
      // Newly assigned groups are picked up by the managedWorkspaceIdsKey effect.
      if (payload.workspaceId && !managedWorkspaceIdsRef.current?.includes(payload.workspaceId)) return;
      if (visibleRef.current) void loadTaskOverview();
      else hiddenDirtyRef.current.tasks = true;
    }
  });

  useUiEvent<SecretaryQuotaChangedPayload>("hikoo.as-ai-has-written.quota.changed", (payload) => {
    if (
      !shouldRefreshSecretaryForQuotaEvent(
        payload,
        stateRef.current,
        loadedSecretaryIdRef.current,
        secretaryIdRef.current,
        identitiesRef.current,
      )
    ) {
      return;
    }
    if (visibleRef.current) void refresh({ silent: true });
    else hiddenDirtyRef.current.state = true;
  });

  const managedTaskOverview = useMemo(() => {
    if (managedGroups.allManagedGroupIds.size === 0) return [];
    return taskOverview.filter((g) => managedGroups.allManagedGroupIds.has(g.workspaceId));
  }, [managedGroups.allManagedGroupIds, taskOverview]);

  useUiEvent<HarnessSessionEventPayload>("harness.session.event", (payload) => {
    const sid = payload?.sessionId;
    const ev = payload?.event;
    if (!sid || !ev) return;
    const activeSessionId = stateRef.current?.session.sessionId;
    const isMetricEvent =
      ev.type === "metrics" ||
      ev.type === "async-reply" ||
      ev.type === "turn-completed" ||
      ev.type === "turn-failed" ||
      ev.type === "session-closed";
    if (!activeSessionId || sid !== activeSessionId) {
      if (inFlightRef.current) {
        if (isMetricEvent) recordPendingSessionMetrics(pendingMetricsRef.current, sid, ev);
      } else if (isMetricEvent) {
        setState((prev) => {
          if (!prev || prev.session.sessionId !== sid) return prev;
          const { changed, metrics } = applySessionEventMetrics(prev.session.metrics, ev);
          if (!changed) return prev;
          metricsPatchVerRef.current += 1;
          return {
            ...prev,
            session: metrics ? { ...prev.session, metrics } : { ...prev.session, metrics: undefined },
          };
        });
      }
      return;
    }
    if (isMetricEvent) {
      const baseMetrics =
        latestMetricsPatchRef.current?.sessionId === activeSessionId
          ? latestMetricsPatchRef.current.metrics
          : stateRef.current?.session.metrics;
      const syncRes = applySessionEventMetrics(baseMetrics, ev);
      if (syncRes.changed) {
        metricsPatchVerRef.current += 1;
        latestMetricsPatchRef.current = { sessionId: activeSessionId, metrics: syncRes.metrics };
      }
      setState((prev) => {
        if (!prev || prev.session.sessionId !== activeSessionId) return prev;
        const { changed, metrics } = applySessionEventMetrics(prev.session.metrics, ev);
        if (!changed) return prev;
        return {
          ...prev,
          session: metrics ? { ...prev.session, metrics } : { ...prev.session, metrics: undefined },
        };
      });
      if (ev.type === "metrics" || ev.type === "async-reply") return;
    }
    if (ev.type === "commands") {
      commandsPatchVerRef.current += 1;
      latestCommandsPatchRef.current = { sessionId: activeSessionId, commands: ev.commands };
      setState((prev) => {
        if (!prev || prev.session.sessionId !== activeSessionId || !prev.nativeCommands) return prev;
        return { ...prev, nativeCommands: patchDynamicCommands(prev.nativeCommands, ev.commands) };
      });
      return;
    }
    const inFlight = inFlightRef.current;
    if (inFlight) recordInFlightTurnEvent(inFlight, ev);
    const applied = applyLiveTurnEvent(liveTurnBuf.current, ev);
    if (isLifecycleSessionEvent(ev.type) || applied.terminal) {
      liveTurnBuf.flush(applied.liveTurn);
    } else {
      liveTurnBuf.schedule(applied.liveTurn);
    }
    if (applied.terminal && !inFlight) void refresh({ silent: true });
  });

  useUiEvent("throne.disconnected", () => {
    disconnectedRef.current = true;
    loadSeqRef.current += 1;
    backfillTokenRef.current += 1;
    refreshRunner.cancel();
  });

  useUiEvent("throne.reconnected", () => {
    disconnectedRef.current = false;
    // App also sends a refresh signal on reconnect.
    hiddenDirtyRef.current.tasks = true;
  });

  const syncBoth = () => Promise.all([refresh({ silent: true }), onRefreshList()]);

  const handleChatScroll = () => {
    scrollAnchor.handleScroll();
    if (!scrollAnchor.isProgrammaticScroll()) {
      cancelAnchorBackfill();
    }
  };

  const handleScrollToBottom = () => {
    if (restoringAnchorRef.current) {
      pendingScrollToBottomRef.current = true;
      cancelAnchorBackfill();
      return;
    }
    cancelAnchorBackfill();
    scrollAnchor.scrollToBottom({ behavior: "smooth" });
  };

  const handleForwarded = useCallback(() => {
    void onRefreshList();
  }, [onRefreshList]);

  const beforePrepend = scrollAnchor.beforePrepend;
  const handleLoadOlder = useCallback(async () => {
    const curOldestSeq = oldestSeqRef.current;
    if (!bridge || !hasMoreRef.current || curOldestSeq === null || loadingMore) return;
    cancelAnchorBackfill();
    const targetSecretaryId = secretaryIdRef.current;
    const expectedOldestSeq = curOldestSeq;
    setLoadingMore(true);
    try {
      const page = await bridge.invoke<SecretaryChatPageResponse>("secretary.get", {
        secretaryId: targetSecretaryId, beforeSeq: expectedOldestSeq, limit: PAGE_LIMIT,
      });
      if (
        !mountedRef.current ||
        deletedRef.current ||
        secretaryIdRef.current !== targetSecretaryId ||
        oldestSeqRef.current !== expectedOldestSeq
      ) {
        return;
      }
      if (page.chat.length === 0) {
        hasMoreRef.current = false;
        setHasMore(false);
        return;
      }
      if (page.chat[page.chat.length - 1].seq >= expectedOldestSeq) return;
      beforePrepend();
      const merged = mergeSequencedPages(page.chat, chatMessagesRef.current);
      chatMessagesRef.current = merged;
      hasMoreRef.current = page.hasMore;
      oldestSeqRef.current = page.oldestSeq;
      setChatMessages(merged);
      setHasMore(page.hasMore);
      setOldestSeq(page.oldestSeq);
    } catch (err) {
      if (mountedRef.current && secretaryIdRef.current === targetSecretaryId) {
        if (isSecretaryNotFoundError(err)) {
          handleSecretaryDeleted(true);
          return;
        }
        onStatus(formatVortexError(err), true);
      }
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  }, [bridge, loadingMore, cancelAnchorBackfill, beforePrepend, handleSecretaryDeleted, onStatus]);

  const updateQuoteQueue = useCallback((updater: (prev: DraftQuoteItem[]) => DraftQuoteItem[]) => {
    const key = `secretary:${secretaryIdRef.current}`;
    const next = updater(quoteQueueRef.current);
    quoteQueueRef.current = next;
    saveQuoteDraft(key, next);
    setQuoteQueue(next);
  }, []);

  const handleAddQuote = useCallback(
    (incoming: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => {
      const res = appendDraftQuote(quoteQueueRef.current, incoming);
      if (res.capped) {
        onStatus("单次最多引用 20 段内容。", true);
        return;
      }
      quoteQueueRef.current = res.list;
      saveQuoteDraft(`secretary:${secretaryIdRef.current}`, res.list);
      setQuoteQueue(res.list);
      if (focusNote && res.targetId) setFocusQuoteId(res.targetId);
    },
    [onStatus],
  );

  const handleUpdateQuoteNote = useCallback((localId: string, note: string) => {
    updateQuoteQueue((prev) => prev.map((item) => (item.localId === localId ? { ...item, note } : item)));
  }, [updateQuoteQueue]);

  const handleRemoveQuote = useCallback((localId: string) => {
    updateQuoteQueue((prev) => prev.filter((item) => item.localId !== localId));
  }, [updateQuoteQueue]);

  const handleClearQuotes = useCallback(() => {
    updateQuoteQueue(() => []);
    setFocusQuoteId(null);
  }, [updateQuoteQueue]);

  const handlePromoteQueued = useCallback(
    async (item: PendingQueueItem) => {
      if (!bridge || queueBusyKey) return;
      const targetSecId = secretaryIdRef.current;
      const busyToken = `promote:${item.key}`;
      setQueueBusyKey(busyToken);
      try {
        await bridge.invoke("secretary.chat.promoteQueued", {
          id: targetSecId,
          messageId: item.key,
        });
        if (!mountedRef.current || secretaryIdRef.current !== targetSecId) return;
        onStatus(t("written.queue.promoteDone", "已打断当前回合，正在优先发送该条消息。"));
        await Promise.all([refresh({ silent: true }), onRefreshList()]);
      } catch (err) {
        if (mountedRef.current) {
          onStatus(formatVortexError(err), true);
          void refresh({ silent: true });
        }
      } finally {
        if (mountedRef.current) setQueueBusyKey((cur) => (cur === busyToken ? null : cur));
      }
    },
    [bridge, queueBusyKey, onStatus, refresh, onRefreshList],
  );

  const handleCancelEditQueued = useCallback(
    async (item: PendingQueueItem) => {
      if (!bridge || queueBusyKey) return;
      const targetSecId = secretaryIdRef.current;
      const queuedMsg = chatMessagesRef.current.find((m) => m.id === item.key);
      const maxAtt = clampChatImageLimit(preferences.chatImageLimit);
      const currentAtts = readDraftAttachmentsForScope({ scope: "secretary", secretaryId: targetSecId });
      const existingAttIds = new Set(
        currentAtts.map((entry) => entry.attachment?.id).filter((id): id is string => Boolean(id)),
      );
      const cap = checkQueueRestoreCapacity({
        currentAttachments: currentAtts.length,
        incomingAttachments: countNewIncomingAttachments(existingAttIds, queuedMsg?.attachments),
        maxAttachments: maxAtt,
        currentQuotes: quoteQueueRef.current.length,
        incomingQuotes: queuedMsg?.quotes?.length ?? 0,
      });
      if (!cap.ok) {
        onStatus(formatQueueCapacityError(cap), true);
        return;
      }
      const busyToken = `cancel:${item.key}`;
      setQueueBusyKey(busyToken);
      try {
        const res = await bridge.invoke<{ message?: SecretaryMessage }>("secretary.chat.cancelQueued", {
          id: targetSecId,
          messageId: item.key,
        });
        if (!mountedRef.current || secretaryIdRef.current !== targetSecId) return;
        const cancelled = res?.message;
        const restoredText = cancelled?.xQuoteOnly || cancelled?.xAttachmentOnly
          ? ""
          : (cancelled?.text ?? item.text);
        const mergedText = mergeRestoredDraftText(draftRef.current, restoredText);
        if (mergedText !== draftRef.current) {
          draftRef.current = mergedText;
          setDraft(mergedText);
          saveSecretaryDraft(targetSecId, mergedText);
        }
        let partialWarn = "";
        const restoredQuotes = buildDraftQuotesFromMessage(cancelled?.quotes);
        if (restoredQuotes.length > 0) {
          if (quoteQueueRef.current.length + restoredQuotes.length > 20) {
            partialWarn = formatQueueCapacityError({
              ok: false,
              reason: "quotes",
              remaining: Math.max(0, 20 - quoteQueueRef.current.length),
              needed: restoredQuotes.length,
              max: 20,
            });
          }
          updateQuoteQueue((prev) => [...prev, ...restoredQuotes].slice(0, 20));
        }
        if (cancelled?.attachments?.length) {
          const beforeAtts = readDraftAttachmentsForScope({ scope: "secretary", secretaryId: targetSecId });
          const neededAtts = countNewIncomingAttachments(
            new Set(beforeAtts.map((e) => e.attachment?.id).filter((id): id is string => Boolean(id))),
            cancelled.attachments,
          );
          const addedAtts = restoreUploadedDraftAttachments(
            { scope: "secretary", secretaryId: targetSecId },
            cancelled.attachments,
            { bridge, maxCount: maxAtt },
          );
          if (addedAtts < neededAtts) {
            partialWarn = formatQueueCapacityError({
              ok: false,
              reason: "attachments",
              remaining: Math.max(0, maxAtt - beforeAtts.length),
              needed: neededAtts,
              max: maxAtt,
            });
          }
        }
        setFocusComposerSignal((n) => n + 1);
        onStatus(
          partialWarn || t("written.queue.cancelRestored", "已撤回排队消息并回填至输入框。"),
          Boolean(partialWarn),
        );
        await Promise.all([refresh({ silent: true }), onRefreshList()]);
      } catch (err) {
        if (mountedRef.current) {
          onStatus(formatVortexError(err), true);
          void refresh({ silent: true });
        }
      } finally {
        if (mountedRef.current) setQueueBusyKey((cur) => (cur === busyToken ? null : cur));
      }
    },
    [bridge, queueBusyKey, preferences.chatImageLimit, onStatus, refresh, onRefreshList, updateQuoteQueue],
  );

  const handleSend = async (
    attachments?: ChatAttachmentItem[],
    commandMode?: PrivateCommandMode,
    overrideText?: string,
    busyMode?: BusySendMode,
  ): Promise<boolean> => {
    if (!bridge || !state || sending || runningCommandRef.current || isSecretaryRotating(secretaryId)) return false;
    const text = overrideText ?? draftRef.current;
    const isSlashExec = overrideText !== undefined && commandMode !== "text";
    const nextRunningCommand = resolveRunningSlashCommand(text, commandMode);
    const activeItems = isSlashExec ? [] : quoteQueueRef.current;
    const activeQuotes = activeItems.length > 0 ? toPayloadQuotes(activeItems) : undefined;
    const canSendQuoteOnly = Boolean(activeQuotes && hasAnyQuoteNote(activeQuotes));
    const hasAttachments = !isSlashExec && Boolean(attachments?.length);
    if (!text.trim() && !canSendQuoteOnly && !hasAttachments) {
      onStatus(activeQuotes ? "请填写批注或输入补充内容。" : "请先输入想对秘书说的内容。");
      return false;
    }
    const sentSecId = secretaryId;
    if (restoringAnchorRef.current) pendingScrollToBottomRef.current = true;
    cancelAnchorBackfill();
    const sentQuoteKey = `secretary:${sentSecId}`;
    const prevDraft = draftRef.current;
    const preserveDifferentDraft =
      overrideText !== undefined && prevDraft.trim().length > 0 && prevDraft.trim() !== overrideText.trim();
    const prevQuotes = !preserveDifferentDraft && activeItems.length > 0 ? [...activeItems] : null;

    // Synchronously clear draft & quotes on submit unless sending an explicit overrideText while user typed a different draft.
    if (!preserveDifferentDraft) {
      draftRef.current = "";
      setDraft("");
      saveSecretaryDraft(sentSecId, "");
      if (prevQuotes) {
        quoteQueueRef.current = [];
        saveQuoteDraft(sentQuoteKey, []);
        setQuoteQueue([]);
        setFocusQuoteId(null);
      }
    }

    setSending(true);
    if (nextRunningCommand) {
      runningCommandRef.current = nextRunningCommand;
      setRunningCommand(nextRunningCommand);
    }
    try {
      const res = await bridge.invoke<{
        messageId?: string;
        seq?: number;
        message?: SecretaryMessage;
        deliveryMode?: "queued" | "steered" | "interrupted" | "not-sent" | "unverified";
        commandResult?: PrivateCommandResult;
      }>("secretary.chat.send", {
        secretaryId: sentSecId,
        ...(text.trim() ? { text } : {}),
        ...(activeQuotes ? { quotes: activeQuotes } : {}),
        ...(hasAttachments ? { attachments } : {}),
        ...(commandMode ? { commandMode } : {}),
        ...(!isSlashExec && busyMode ? { busyMode } : {}),
      });
      if (res?.message) {
        appendMessageToSecretarySnapshot(sentSecId, res.message);
        if (secretaryIdRef.current === sentSecId) {
          // Invalidate any pre-send in-flight secretary.get so an older read cannot roll back the timeline.
          loadSeqRef.current += 1;
          minCommittedSeqRef.current = Math.max(minCommittedSeqRef.current, res.message.seq);
        }
      } else if (res?.commandResult) {
        evictSecretarySnapshot(sentSecId);
        if (secretaryIdRef.current === sentSecId) {
          // Invalidate pre-command reads and revoke unmount snapshot write-back until fresh post-command state settles.
          loadSeqRef.current += 1;
          hasFreshStateRef.current = false;
          minCommittedSeqRef.current = 0;
        }
      }
      if (!mountedRef.current) return true;
      setLoginRequired(false);
      // Merge the real persisted user/system message directly into the timeline before background refresh,
      // ensuring causal order: user message lands first, liveTurn renders strictly after it.
      if (res?.message && secretaryIdRef.current === sentSecId) {
        const merged = mergeSequencedPages(chatMessagesRef.current, [res.message]);
        chatMessagesRef.current = merged;
        if (oldestSeqRef.current === null || res.message.seq < oldestSeqRef.current) {
          oldestSeqRef.current = merged[0]?.seq ?? res.message.seq;
          setOldestSeq(oldestSeqRef.current);
        }
        setChatMessages(merged);
      } else if (res?.commandResult && secretaryIdRef.current === sentSecId) {
        setHasFreshState(false);
      }
      if (res?.commandResult) {
        const cr = res.commandResult;
        onStatus(
          localizePrivateCommandNotice(cr.notice) ||
            (cr.kind === "handoff"
              ? t("written.slash.handoffDoneSecretary", "已完成秘书会话无损换代。")
              : t("written.relay.commandExecuted", "已执行 {cmd}。", {
                  cmd: cr.command.startsWith("/") ? cr.command : `/${cr.command}`,
                })),
        );
      } else if (res?.deliveryMode === "steered") {
        onStatus(t("written.composer.toastSteered", "已中途插话注入当前回合。"));
      } else if (res?.deliveryMode === "interrupted") {
        onStatus(t("written.composer.toastInterruptedSent", "已打断上一回合并立即发送。"));
      } else if (res?.deliveryMode === "not-sent") {
        onStatus(t("written.composer.toastSteerNotSentQueued", "当前未能立即插话，已转入排队等待。"));
      } else if (res?.deliveryMode === "unverified") {
        onStatus(t("written.composer.toastSteerUnverified", "插话已提交但结果待确认（不会自动重发），请留意当前回合状态。"));
      } else if (res?.deliveryMode === "queued" && busyMode === "steer") {
        onStatus(t("written.composer.toastSteerQueuedByEngine", "引擎已接收并排入当前队列等待处理。"));
      }
      scrollAnchor.scrollToBottom({ behavior: "auto" });
      await syncBoth();
      if (mountedRef.current && secretaryIdRef.current === sentSecId) {
        requestAnimationFrame(() => scrollAnchor.scrollToBottom({ behavior: "auto" }));
      }
      return true;
    } catch (err) {
      if (prevDraft && !readSecretaryDraft(sentSecId)) {
        saveSecretaryDraft(sentSecId, prevDraft);
        if (mountedRef.current && secretaryIdRef.current === sentSecId && !draftRef.current) {
          draftRef.current = prevDraft;
          setDraft(prevDraft);
        }
      }
      if (prevQuotes && readQuoteDraft(sentQuoteKey).length === 0) {
        saveQuoteDraft(sentQuoteKey, prevQuotes);
        if (mountedRef.current && secretaryIdRef.current === sentSecId && quoteQueueRef.current.length === 0) {
          quoteQueueRef.current = prevQuotes;
          setQuoteQueue(prevQuotes);
        }
      }
      if (!mountedRef.current) return false;
      if (isPrivateCommandError(err)) throw err;
      const msg = formatVortexError(err);
      if (isLoginRequiredError(err)) setLoginRequired(true);
      onStatus(msg, true);
      return false;
    } finally {
      runningCommandRef.current = null;
      if (mountedRef.current) {
        setSending(false);
        setRunningCommand(null);
      }
    }
  };

  const handleOpenDesktop = useCallback(async () => {
    if (!bridge) return;
    const res = await bridge.invoke<{ opened?: boolean; directoryApplied?: boolean }>("secretary.openDesktop", { secretaryId });
    onStatus(
      res?.directoryApplied === false
        ? "已打开秘书原生桌面端主窗口（该桌面端暂不支持直接定位工作区目录）。"
        : "已在原生桌面端窗口打开秘书工作区。",
    );
  }, [bridge, secretaryId, onStatus]);

  const handleApplyFallback = async (identityId?: string) => {
    if (!bridge) return;
    try {
      await bridge.invoke("secretary.fallback.apply", {
        secretaryId,
        ...(identityId ? { identityId } : {}),
      });
      clearLiveTurn();
      await syncBoth();
      if (mountedRef.current) {
        onStatus(
          t("written.fallback.toast.applied", "已将「{name}」切换至备选身份续跑。", {
            name: secretaryName,
          }),
        );
      }
    } catch (err) {
      if (mountedRef.current) onStatus(formatVortexError(err), true);
    }
  };

  const handleRestoreFallback = async () => {
    if (!bridge) return;
    try {
      await bridge.invoke("secretary.fallback.restore", { secretaryId });
      clearLiveTurn();
      await syncBoth();
      if (mountedRef.current) {
        onStatus(
          t("written.fallback.toast.restored", "已将「{name}」切回原身份。", {
            name: secretaryName,
          }),
        );
      }
    } catch (err) {
      if (mountedRef.current) onStatus(formatVortexError(err), true);
    }
  };

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge || !state || loadedSecretaryId !== secretaryId) return [];
    const desc = resolveSecretaryAutoQuotaDescriptor({ state, identities, adapterCapabilities });
    if (!desc) return [];
    return [
      {
        key: desc.key,
        tier: desc.tier,
        checkedAt: desc.checkedAt,
        resetsAt: desc.resetsAt,
        refresh: async () => {
          const targetSecId = secretaryId;
          const expectedScopeKey = desc.key;
          const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
            scope: desc.scope.scope,
            scopeId: desc.scope.id,
            ...(desc.scope.bucket ? { bucket: desc.scope.bucket } : {}),
            auto: true,
          });
          const snap = res?.snapshot ?? null;
          if (mountedRef.current && snap) {
            mergeQuotaSnapshots?.([snap]);
            if (secretaryIdRef.current === targetSecId) {
              const nowMs = Date.now();
              setState((prev) => {
                if (
                  !shouldApplySecretaryQuotaUpdate({
                    prev,
                    targetSecId,
                    expectedScopeKey,
                    incoming: snap,
                    identities,
                    nowMs,
                  })
                ) {
                  return prev;
                }
                const matchedIdentity = resolveSecretaryIdentity(prev!.config, identities);
                const projected = projectIncomingQuotaForIdentity(snap, matchedIdentity, nowMs);
                const next = { ...prev!, quota: projected };
                stateRef.current = next;
                return next;
              });
            }
          }
          return snap?.checkedAt ?? null;
        },
      },
    ];
  }, [adapterCapabilities, bridge, identities, loadedSecretaryId, mergeQuotaSnapshots, secretaryId, state]);

  const autoQuota = useAutoQuotaRefresh({
    active: visible && Boolean(state) && loadedSecretaryId === secretaryId,
    targets: autoQuotaTargets,
  });

  const runHeaderAction = async (action: string) => {
    if (!bridge || busyAction) return;
    const isSessionAction = action !== "refresh" && action !== "refresh-quota";
    if (isSessionAction && isSecretaryRotating(secretaryId)) return;
    const identityReady = isSecretaryIdentityReady(state?.config, identities, adapterCapabilities);
    if (action === "enable" && !identityReady) {
      onOpenSecretaryConfig(secretaryId, { subTab: "basic", focus: "identity" });
      return;
    }
    if (action === "rotate") {
      const targetSecId = secretaryId;
      const targetSecName = secretaryName;
      setConfirmRotate(false);
      setSecretaryRotating(targetSecId, true);
      if (restoringAnchorRef.current) pendingScrollToBottomRef.current = true;
      cancelAnchorBackfill();
      try {
        const res = await bridge.invoke<SecretaryRotateResponse>("secretary.session.rotate", {
          secretaryId: targetSecId,
        });
        if (mountedRef.current && secretaryIdRef.current === targetSecId) {
          clearLiveTurn();
          scrollAnchor.scrollToBottom({ behavior: "auto" });
          await syncBoth();
        } else {
          void onRefreshList();
        }
        onStatus(
          res?.nativeArchived
            ? t("written.sec.rotate.doneArchived", "已完成「{name}」无损换代，已注入三层上下文并归档旧原生会话。", { name: targetSecName })
            : t("written.sec.rotate.done", "已完成「{name}」无损换代，已注入摘要、近期原文与项目组快照。", { name: targetSecName }),
        );
      } catch (err) {
        const msg = formatVortexError(err);
        if (mountedRef.current && secretaryIdRef.current === targetSecId && isLoginRequiredError(err)) {
          setLoginRequired(true);
        }
        toast.push({ tone: "error", text: msg });
        onStatus(msg, true);
      } finally {
        setSecretaryRotating(targetSecId, false);
      }
      return;
    }
    setBusyAction(action);
    try {
      if (action === "refresh") {
        await Promise.all([refresh({ silent: false }), onRefreshList({ includeQuota: true })]); onStatus("已刷新秘书状态。");
      } else if (action === "enable") {
        await bridge.invoke("secretary.configure", { secretaryId, enabled: true }); await syncBoth(); onStatus(`${secretaryName}已启用。`);
      } else if (action === "start") {
        await bridge.invoke("secretary.session.start", { secretaryId }); setLoginRequired(false); await syncBoth(); onStatus(`${secretaryName}已启动。`);
      } else if (action === "stop") {
        await bridge.invoke("secretary.session.stop", { secretaryId }); clearLiveTurn(); await syncBoth(); onStatus(`${secretaryName}已停止。`);
      } else if (action === "interrupt") {
        await bridge.invoke("secretary.session.interrupt", { secretaryId }); onStatus("已请求中断当前回合。");
      } else if (action === "reset" || action === "detach") {
        if (restoringAnchorRef.current) pendingScrollToBottomRef.current = true;
        cancelAnchorBackfill();
        await bridge.invoke(action === "detach" ? "secretary.session.detach" : "secretary.session.reset", { secretaryId });
        setConfirmReset(false);
        clearLiveTurn();
        scrollAnchor.scrollToBottom({ behavior: "auto" });
        await syncBoth();
        onStatus(action === "detach" ? "已解绑原生会话并开启新对话（原原生历史未受影响）。" : "已清空重开新的秘书对话。");
      } else if (action === "open-terminal") {
        await bridge.invoke("secretary.openTerminal", { secretaryId }); onStatus("已为秘书身份打开 CLI 登录终端。");
      } else if (action === "enter-tui" || action === "enter-tui-force") {
        try {
          await bridge.invoke("secretary.enterTui", {
            secretaryId,
            ...(action === "enter-tui-force" ? { interruptIfRunning: true } : {}),
          });
          setConfirmInterruptTui(false);
          await syncBoth();
          onStatus(`已切入「${secretaryName}」原生 TUI 人工接管，退出后自动恢复后台托管。`);
        } catch (err) {
          const code = (err as { details?: { code?: string } } | null)?.details?.code;
          if (action === "enter-tui" && code === "MEMBER_TURN_RUNNING") {
            setConfirmInterruptTui(true);
            return;
          }
          throw err;
        }
      } else if (action === "exit-tui") {
        await bridge.invoke("secretary.exitTui", { secretaryId });
        await syncBoth();
        onStatus(`已结束「${secretaryName}」TUI 接管并交回后台托管。`);
      } else if (action === "refresh-quota") {
        const curState = stateRef.current;
        const scope = curState?.quotaScope
          ? {
              scope: curState.quotaScope.scope,
              id: curState.quotaScope.id,
              ...(curState.quotaScope.bucket ? { bucket: curState.quotaScope.bucket } : {}),
            }
          : curState?.quota
            ? {
                scope: curState.quota.scope,
                id: curState.quota.scopeId,
                ...(curState.quota.bucket ? { bucket: curState.quota.bucket } : {}),
              }
            : resolveBindingQuotaScope(curState?.config, identities);
        if (scope) {
          const req = buildSecretaryQuotaRefreshCall(scope);
          const scopeKey = quotaScopeKey(scope);
          const prevCacheSnapshot =
            scope.scope === "gateway"
              ? quotaMap.get(scopeKey)
              : (quotaMap.get(scopeKey) ??
                quotaMap.get(`${scope.scope}:${scope.id}`) ??
                (curState?.quota?.state !== "unsupported" ? curState?.quota : undefined));
          const prevCheckedAt = resolveLatestCheckedAt(
            curState?.quota?.checkedAt,
            prevCacheSnapshot?.checkedAt,
          );
          const hasPriorCache = hasAnyPriorQuotaCache(
            new Map([[scopeKey, prevCheckedAt]]),
          );
          const res = await bridge.invoke<QuotaGetResult>(req.method, req.params);
          const snap = res?.snapshot ?? null;
          if (snap) {
            mergeQuotaSnapshots?.([snap]);
          }
          const fresh = isFreshValidQuotaSnapshot(snap, prevCheckedAt);
          if (fresh) {
            autoQuota.markRefreshed(quotaScopeKey(scope));
          }
          await refresh({ silent: true });
          const feedback = formatQuotaRefreshFeedback({
            target: "secretary",
            // A scoped refresh was attempted; `fresh` tells whether a usable snapshot came back.
            totalSnapshots: 1,
            freshCount: fresh ? 1 : 0,
            hasPriorCache,
          });
          onStatus(feedback.text, feedback.error);
          toast.push({ tone: feedback.error ? "warn" : "ok", text: feedback.text });
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatVortexError(err);
      if (isLoginRequiredError(err)) setLoginRequired(true);
      onStatus(msg, true);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleApprove = async (item: SecretaryApproval, editedText?: string) => {
    if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
    const params: Record<string, unknown> = editedText !== undefined ? { secretaryId, id: item.id, text: editedText } : { secretaryId, id: item.id };
    let selfDeleted = false;
    try {
      const { approval: approved } = await bridge.invoke<{ approval: SecretaryApproval }>("secretary.approvals.approve", params);
      if (approved.status === "failed") {
        const rawErr = approved.result?.error?.trim() ?? "";
        const errMsg = !rawErr
          ? t("written.sec.approval.failedFallback", "审批已通过，但未能执行，请检查配置后重新发起。")
          : /^[A-Z][A-Z0-9_]+$/.test(rawErr)
            ? `审批已通过，但未能执行：${formatVortexError({ code: rawErr })}。请根据提示排查后重新发起。`
            : rawErr;
        onStatus(errMsg, true);
        throw new Error(errMsg);
      } else if (approved.kind === "create-group") {
        const wsId = approved.result?.workspaceId || approved.workspaceId;
        const failedCount = approved.result?.failedStarts?.length ?? 0;
        onStatus(
          failedCount > 0
            ? `已创建项目组「${approved.groupName}」（${wsId}），但有 ${failedCount} 位成员启动失败。`
            : `已创建项目组「${approved.groupName}」（${wsId}），可在下方回执一键前往。`,
          failedCount > 0,
        );
      } else if (approved.kind === "team-plan") {
        const added = approved.result?.addedMembers?.length ?? 0;
        const failed = approved.result?.failedMembers?.length ?? 0;
        const failedStarts = approved.result?.failedStarts?.length ?? 0;
        const issues = [failed > 0 ? `${failed} 人入组失败` : "", failedStarts > 0 ? `${failedStarts} 人启动失败` : ""].filter(Boolean);
        onStatus(
          issues.length > 0
            ? `已批准「${approved.groupName}」组队方案：成功入组 ${added} 人（${issues.join("，")}）。`
            : `已批准「${approved.groupName}」组队方案，成功入组 ${added} 人。`,
          issues.length > 0,
        );
      } else if (approved.kind === "progress-update") {
        onStatus(approved.clearProgress ? `已清空「${approved.groupName}」实时进展。` : `已更新「${approved.groupName}」实时进展。`);
      } else if (approved.kind === "governed-action") {
        const actionText =
          secretaryActionTitle(approved.governedAction?.action, approved.summaryText) ||
          t("written.sec.approval.governedBadge", "受控动作");
        const rawData =
          approved.result?.data && typeof approved.result.data === "object"
            ? (approved.result.data as Record<string, unknown>)
            : null;
        if (rawData?.selfDeleted === true) {
          selfDeleted = true;
          handleSecretaryDeleted(false);
          onSessionDeleted?.(secretaryListKey(secretaryId));
          onStatus(t("written.sec.approval.selfDeletedDone", "已批准并执行「删除秘书」，该秘书已移除。"));
        } else {
          let detailText = "";
          if (rawData && Array.isArray(rawData.models)) {
            const isEn = i18n.get() === "en";
            const names = rawData.models
              .slice(0, 3)
              .map((m) => (m && typeof m === "object" ? (m as { name?: unknown; id?: unknown }).name ?? (m as { id?: unknown }).id : undefined))
              .filter((n): n is string => typeof n === "string" && n.trim().length > 0);
            const namesPart = names.length ? (isEn ? ` (${names.join(", ")})` : `（${names.join("、")}）`) : "";
            detailText = t("written.sec.approval.governedModels", "{count} 个模型{names}", {
              count: rawData.models.length,
              names: namesPart,
            });
          } else if (rawData?.ok === true && typeof rawData.latencyMs === "number") {
            detailText = t("written.sec.approval.governedLatency", "网关已连通（{ms} ms）", { ms: rawData.latencyMs });
          } else if (i18n.get() !== "en" && approved.result?.summary && approved.result.summary !== "操作完成。") {
            detailText = approved.result.summary;
          }
          onStatus(
            detailText
              ? t("written.sec.approval.governedDoneDetail", "已批准并执行「{action}」：{detail}", {
                  action: actionText,
                  detail: detailText,
                })
              : t("written.sec.approval.governedDone", "已批准并执行「{action}」。", { action: actionText }),
          );
        }
      } else {
        onStatus(`已发到「${approved.groupName}」${approved.result?.seq ? `（#${approved.result.seq}）` : ""}，待投递。`);
      }
    } finally {
      if (selfDeleted) {
        await onRefreshList().catch(() => undefined);
      } else {
        await syncBoth().catch(() => undefined);
        void loadTaskOverview();
      }
    }
  };

  const handleReject = async (item: SecretaryApproval) => {
    if (!bridge) return;
    await bridge.invoke("secretary.approvals.reject", { secretaryId, id: item.id });
    onStatus(t("written.sec.approval.rejected", "已拒绝该条秘书提案。"));
    await syncBoth();
  };

  const commitApprovalMode = async (next: SecretaryApprovalMode) => {
    if (!bridge || !state || approvalBusy) return;
    const prev = resolveSecretaryApprovalMode(state.config);
    if (next === prev) return;
    setApprovalBusy(true);
    try {
      await bridge.invoke("secretary.configure", {
        secretaryId,
        approvalMode: next,
        autonomousGroupControl: next === "auto-all",
      });
      await syncBoth();
      if (!mountedRef.current) return;
      const modeLabel = APPROVAL_MODE_MAP[next].label;
      const hasPending = state.approvals.some((a) => a.status === "pending");
      onStatus(
        isWideningApprovalMode(prev, next) && hasPending
          ? `已切换为「${modeLabel}」（仅对后续新提案生效，待审批队列中历史草稿仍需手动确认）。`
          : isWideningApprovalMode(prev, next)
            ? `已切换为「${modeLabel}」（仅对后续新提案生效）。`
            : `已切换为「${modeLabel}」。`,
      );
    } catch (err) {
      if (mountedRef.current) onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setApprovalBusy(false);
    }
  };

  const handleRequestApprovalMode = (rawNext: string) => {
    if (!state || approvalBusy) return;
    if (rawNext !== "manual" && rawNext !== "auto-routine" && rawNext !== "auto-all") return;
    const current = resolveSecretaryApprovalMode(state.config);
    if (rawNext === current) return;
    if (rawNext === "auto-all") {
      setConfirmAutoAll(true);
      return;
    }
    void commitApprovalMode(rawNext);
  };

  if (!state) {
    return (
      <div className="written-empty-center">
        <EmptyState center title={loadError ? "未能加载秘书" : "正在加载秘书…"} text={loadError ?? "正在读取私聊记录与负责项目组。"}
          actions={loadError ? <Button size="small" variant="primary" onClick={() => void refresh({ silent: false })}>重试</Button> : undefined}
        />
      </div>
    );
  }

  const { config, session } = state;
  const approvalMode = resolveSecretaryApprovalMode(config);
  const secretaryAvatar = resolveSecretaryAvatar(config, identities);
  const primarySeatAvatar = primarySeatAvatarHint(config, config.avatar);
  const running = ["idle", "running", "starting"].includes(session.state) || Boolean(session.busy);
  const sessionError = isErrorSessionState(session.state);
  const tone = config.enabled ? toneForSecretaryState(session.state, session.busy) : "idle";
  const label = config.enabled ? labelForSecretaryState(session.state, session.busy) : t("written.sec.state.disabled", "未启用");
  const showInterrupt = config.enabled && session.busy && session.capabilities?.interrupt === true;
  const tuiStatus = session.tui;
  const needsLogin = loginRequired || Boolean(session.warnings?.some((w) => w.code === "LOGIN_REQUIRED"));
  const hasConflict = Boolean(session.warnings?.some((w) => w.code === "HOST_MCP_NAME_CONFLICT"));
  const hasSessionError = config.enabled && session.state === "error" && Boolean(session.reason);
  const fallbackStatus = state.fallbackStatus;
  const fallbackOriginLabel = fallbackOriginDisplayLabel(fallbackStatus);

  const matchedIdentity = resolveSecretaryIdentity(config, identities);
  const secretaryTargetId = session.targetId ?? matchedIdentity?.targetId ?? state.nativeCommands?.targetId;
  const effectiveNativeCommands = resolveEffectiveNativeCommands(
    state.nativeCommands,
    secretaryTargetId,
    adapterCapabilities,
  );
  const resolveSecretaryQuotaScope = (): { scope: "gateway" | "account" | "harness"; id: string } | null => {
    if (state.quotaScope) return { scope: state.quotaScope.scope, id: state.quotaScope.id };
    if (state.quota) return { scope: state.quota.scope, id: state.quota.scopeId };
    return resolveBindingQuotaScope(config, identities);
  };
  const canRefreshSecretaryQuota = Boolean(
    resolveSecretaryQuotaScope() && state.quota?.state !== "unsupported",
  );
  const secretaryFullQuotaSnapshot = resolveFullQuotaSnapshotForProjected(state.quota, quotaMap);
  const secretaryTuiCaps = resolveTuiCapabilities(
    secretaryTargetId,
    adapterCapabilities,
    effectiveNativeCommands,
  );
  const canEnterTui = Boolean(
    config.enabled && (config.identity || config.harness) && !tuiStatus && supportsTuiResume(secretaryTuiCaps),
  );
  const hasRotatableSession = Boolean(config.sessionRecordId || session.recordId);
  const hasPendingApprovals = state.approvals.some((a) => a.status === "pending");
  const rotateDisabledReason = isRotating
    ? t("written.sec.rotate.busy", "正在换代…")
    : !config.enabled
    ? t("written.sec.rotate.disabledUnenabled", "请先启用秘书后再无损换代")
    : tuiStatus
      ? t("written.sec.rotate.disabledTui", "原生 TUI 接管期间暂不可换代")
      : session.busy || sending
        ? t("written.sec.rotate.disabledBusy", "请等待当前回合完成后再换代")
        : hasPendingApprovals
          ? t("written.sec.rotate.disabledPendingApprovals", "请先处理待审批提案后再无损换代")
          : !hasRotatableSession
            ? t("written.sec.rotate.disabledNoSession", "尚无可换代的会话记录，请先启动或发起对话")
            : "";
  const canRotate = !rotateDisabledReason && busyAction === null && !isRotating;
  const resetActionKey = config.nativeSessionId ? "detach" : "reset";
  const slashAlternativeActions: PrivateSlashAlternativeHandlers = {
    ...(canEnterTui ? { tui: () => void runHeaderAction("enter-tui") } : {}),
    ...(config.enabled && running ? { stop: () => void runHeaderAction("stop") } : {}),
    config: () => onOpenSecretaryConfig(secretaryId),
  };

  const approvalModeMenuItems: ActionMenuItem[] = (["manual", "auto-routine", "auto-all"] as const).map(
    (modeValue, index) => ({
      id: `approval-${modeValue}`,
      label: `${t("written.sec.more.approvalPrefix", "审批：")}${t(
        `written.sec.approvalMode.${modeValue}.short`,
        modeValue === "manual" ? "手动审批" : modeValue === "auto-routine" ? "常规自动通过" : "全部自动通过",
      )}`,
      checked: approvalMode === modeValue,
      disabled: approvalBusy,
      separatorBefore: index === 0,
      onSelect: () => handleRequestApprovalMode(modeValue),
    }),
  );

  const moreMenuItems: ActionMenuItem[] = [
    {
      id: "rotate",
      label: isRotating ? t("written.sec.rotate.busy", "正在换代…") : t("written.sec.rotate.btn", "无损换代"),
      description: rotateDisabledReason || t("written.sec.rotate.menuHint", "交接摘要、近轮原文与项目组快照"),
      icon: <Icon name="refresh" />,
      disabled: !canRotate,
      hidden: !config.enabled,
      onSelect: () => setConfirmRotate(true),
    },
    {
      id: "config",
      label: t("written.sec.more.config", "秘书配置"),
      icon: <Icon name="settings" />,
      onSelect: () => onOpenSecretaryConfig(secretaryId),
    },
    {
      id: "usage",
      label: t("written.sec.usage.moreMenu", "Token 与额度用量"),
      icon: <Icon name="context" />,
      onSelect: () => setUsageDrawerOpen(true),
    },
    {
      id: "enter-tui",
      label: t("written.sec.more.tui", "原生 TUI"),
      icon: <Icon name="terminal" />,
      disabled: busyAction !== null || isRotating,
      hidden: !canEnterTui,
      onSelect: () => void runHeaderAction("enter-tui"),
    },
    buildHideSystemNoticesMenuItem(
      hideSystemNotices,
      hiddenSystemCount,
      () => setHideSystemNotices((prev) => !prev),
      { separatorBefore: true },
    ),
    {
      id: "toggle-layout",
      label:
        preferences.transcriptLayout === "editorial"
          ? t("written.sec.more.layoutBubble", "切换为气泡排版")
          : t("written.sec.more.layoutEditorial", "切换为 AI 对话流排版"),
      onSelect: () =>
        void setPreferences({
          transcriptLayout: preferences.transcriptLayout === "editorial" ? "bubble" : "editorial",
        }),
    },
    ...approvalModeMenuItems,
    {
      id: "refresh-quota",
      label:
        busyAction === "refresh-quota"
          ? t("written.sec.more.refreshingQuota", "正在刷新额度…")
          : t("written.sec.more.refreshQuota", "刷新额度"),
      icon: <Icon name="refresh" />,
      disabled: busyAction !== null,
      hidden: !canRefreshSecretaryQuota,
      separatorBefore: true,
      onSelect: () => void runHeaderAction("refresh-quota"),
    },
    {
      id: "refresh",
      label: t("written.action.refresh", "刷新"),
      icon: <Icon name="refresh" />,
      disabled: busyAction !== null,
      separatorBefore: !canRefreshSecretaryQuota,
      onSelect: () => void runHeaderAction("refresh"),
    },
    {
      id: "reset",
      label: config.nativeSessionId
        ? t("written.sec.reset.detachMenuLabel", "解绑并清空重开")
        : t("written.sec.reset.menuLabel", "清空重开"),
      icon: <Icon name="trash" />,
      danger: true,
      disabled: busyAction !== null || isRotating,
      hidden: !config.enabled,
      separatorBefore: true,
      onSelect: () => setConfirmReset(true),
    },
  ];

  return (
    <>
      <DetailBar
        className="written-detail-bar written-sec-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        leading={
          <FallbackAvatarBadge
            source={config}
            fallbackStatus={fallbackStatus}
            identities={identities}
            src={secretaryAvatar}
            name={secretaryName}
            tone="gold"
          />
        }
        title={secretaryName}
        subtitle={
          [
            identityLabel(config),
            config.nativeSessionId ? `原生 ${shortNativeId(config.nativeSessionId)}` : "",
          ].filter(Boolean).join(" · ")
        }
        actions={
          tuiStatus ? (
            <Button
              size="small"
              variant="primary"
              busy={busyAction === "exit-tui"}
              disabled={busyAction !== null}
              onClick={() => void runHeaderAction("exit-tui")}
            >
              {busyAction === "exit-tui"
                ? t("written.tui.exiting", "正在退出 TUI…")
                : t("written.tui.returnToChat", "返回对话视图（退出 TUI）")}
            </Button>
          ) : (
            <>
              {showInterrupt && (
                <Button size="small" variant="danger" busy={busyAction === "interrupt"} disabled={isRotating} onClick={() => void runHeaderAction("interrupt")}>
                  {t("written.action.interrupt", "中断")}
                </Button>
              )}
              {(!config.enabled || running || (sessionError && !needsLogin)) && (
                <Button
                  size="small"
                  variant={config.enabled ? "quiet" : "primary"}
                  busy={busyAction === (config.enabled ? (running ? "stop" : "start") : "enable")}
                  disabled={isRotating}
                  onClick={() => void runHeaderAction(config.enabled ? (running ? "stop" : "start") : "enable")}
                >
                  {!config.enabled
                    ? t("written.action.enable", "启用")
                    : running
                      ? t("written.action.stop", "停止")
                      : t("written.action.retryStart", "重试启动")}
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                className="written-usage-entry-btn"
                data-action="open-secretary-usage"
                title={t(
                  "written.sec.usage.entryBtnTitle",
                  "查看秘书本次会话与累计 Token、5h/7d 额度消耗与等效 API 费用",
                )}
                onClick={() => setUsageDrawerOpen(true)}
              >
                <Icon name="context" />
                <span>{t("written.usage.entryBtn", "用量")}</span>
                {usageBadge && ((usageBadge.totalTokens ?? 0) > 0 || usageBadge.requests > 0) && (
                  <span className="written-usage-entry-badge sp-mono">
                    {formatUsageCompactTokens(usageBadge.totalTokens)}
                  </span>
                )}
              </Button>
              <Button
                size="small"
                variant="quiet"
                className="written-sec-config-btn"
                onClick={() => onOpenSecretaryConfig(secretaryId)}
              >
                <Icon name="settings" />
                <span>{t("written.action.config", "配置")}</span>
              </Button>
              <ActionMenu
                ariaLabel={t("written.sec.moreActions", "更多秘书操作")}
                items={moreMenuItems}
              />
            </>
          )
        }
        meta={
          tuiStatus ? (
            <>
              <span className="written-tui-pill">
                <span className="written-tui-dot" aria-hidden="true" />
                {t("written.members.tuiBadge", "TUI 接管中")}
              </span>
              <MemberTelemetryChip
                metrics={session.metrics}
                quota={state.quota}
                fullSnapshot={secretaryFullQuotaSnapshot}
                activeIdentity={matchedIdentity}
                variant="header"
              />
            </>
          ) : (
            <>
              <StatusBadge tone={tone}>{label}</StatusBadge>
              {syncingSnapshot && !syncError && (
                <StatusBadge tone="waiting" plain data-secretary-syncing="true">
                  {t("written.sec.chat.syncing", "同步中…")}
                </StatusBadge>
              )}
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
              <QuotaAlertPill quota={state.quota} fullSnapshot={secretaryFullQuotaSnapshot} />
              <MemberTelemetryChip
                metrics={session.metrics}
                quota={state.quota}
                fullSnapshot={secretaryFullQuotaSnapshot}
                activeIdentity={matchedIdentity}
                variant="header"
                hideInlineAlertQuota
              />
              <Select
                size="small"
                align="end"
                ariaLabel={t("written.sec.approvalMode.aria", "秘书审批模式")}
                className={`written-sec-approval-select is-${approvalMode}`}
                options={APPROVAL_MODE_SELECT_OPTIONS.map((opt) => ({
                  ...opt,
                  label: t(`written.sec.approvalMode.${opt.value}.short`, opt.label),
                }))}
                value={approvalMode}
                disabled={approvalBusy}
                onChange={handleRequestApprovalMode}
              />
            </>
          )
        }
      />

      {!tuiStatus && (
        <SecretaryFallbackBanner
          variant="chat"
          secretaryName={secretaryName}
          enabled={Boolean(config.enabled)}
          busy={Boolean(session.busy) || sending || busyAction !== null || isRotating}
          tuiActive={Boolean(tuiStatus)}
          fallbackStatus={fallbackStatus}
          onApplyFallback={handleApplyFallback}
          onRestoreFallback={handleRestoreFallback}
          onEditIdentity={() => onOpenSecretaryConfig(secretaryId, { subTab: "basic", focus: "identity" })}
        />
      )}

      {!tuiStatus && (isRotating || !config.enabled || hasConflict || needsLogin || hasSessionError || Boolean(syncError)) && (
        <div className="written-notices">
          {syncError && (
            <div data-secretary-sync-error="true">
              <Notice
                tone="error"
                title={
                  typeof catalogLastCompletedSeq === "number" &&
                  catalogLastCompletedSeq > (chatMessages[chatMessages.length - 1]?.seq ?? 0)
                    ? t("written.sec.chat.syncBehindTitle", "有新消息待同步，拉取失败")
                    : t("written.sec.chat.syncFailedTitle", "同步最新消息失败")
                }
                text={syncError}
                actions={
                  <Button
                    size="small"
                    variant="primary"
                    data-action="retry-secretary-sync"
                    onClick={() => void refresh({ silent: false })}
                  >
                    {t("written.action.retry", "重试")}
                  </Button>
                }
              />
            </div>
          )}
          {isRotating && (
            <div data-secretary-rotating="true">
              <Notice
                tone="info"
                title={t("written.sec.rotate.inProgressTitle", "正在为「{name}」无损换代…", { name: secretaryName })}
              />
            </div>
          )}
          {!config.enabled && (
            <Notice
              tone="info"
              text={
                isSecretaryIdentityReady(config, identities, adapterCapabilities)
                  ? t(
                      "written.sec.chat.disabledHint",
                      "该秘书当前已停用；历史记录与项目组绑定已保留，可随时启用。",
                    )
                  : t(
                      "written.sec.chat.unboundHint",
                      "该秘书尚未绑定可用身份，请前往「秘书」配置基础信息并绑定身份后再启用。",
                    )
              }
              actions={
                <Button
                  size="small"
                  variant="primary"
                  onClick={() =>
                    isSecretaryIdentityReady(config, identities, adapterCapabilities)
                      ? void runHeaderAction("enable")
                      : onOpenSecretaryConfig(secretaryId, { subTab: "basic", focus: "identity" })
                  }
                >
                  {isSecretaryIdentityReady(config, identities, adapterCapabilities)
                    ? t("written.action.enable", "启用")
                    : t("written.sec.chat.goConfig", "前往配置")}
                </Button>
              }
            />
          )}
          {hasConflict && (
            <Notice
              tone="warn"
              text={t(
                "written.sec.chat.mcpConflictNotice",
                "当前身份包含名为 hikoo-secretary 的自定义 MCP，底座保留了您的配置，未注入内置秘书工具；空闲自动跟进将直接转交您处理。",
              )}
            />
          )}
          {hasSessionError && !needsLogin && (
            <Notice
              tone="error"
              title={t("written.sec.chat.sessionErrorTitle", "秘书会话异常")}
              text={session.reason!}
              actions={
                <Button size="small" variant="quiet" onClick={() => onOpenSecretaryConfig(secretaryId)}>
                  {t("written.sec.chat.goConfig", "前往配置")}
                </Button>
              }
            />
          )}
          {needsLogin && (
            <Notice
              tone="warn"
              title={t("written.sec.loginNotice.title", "需要先完成 CLI 登录")}
              text={t(
                "written.sec.loginNotice.text",
                "当前秘书绑定的原生订阅身份尚未登录，完成登录后发消息即可自动恢复对话。",
              )}
              actions={
                <Button
                  size="small"
                  variant="primary"
                  data-sec-login-recovery="primary"
                  busy={busyAction === "open-terminal"}
                  onClick={() => void runHeaderAction("open-terminal")}
                >
                  <Icon name="terminal" /><span>{t("written.sec.loginNotice.action", "去登录")}</span>
                </Button>
              }
            />
          )}
        </div>
      )}

      {!tuiStatus && managedGroups.totalCount > 0 && (
        <SecretaryManagedGroupsBar
          secretaryId={secretaryId}
          partitioned={managedGroups}
          onOpenWorkspace={onOpenWorkspace}
          onOpenSecretaryConfig={onOpenSecretaryConfig}
        />
      )}

      <div className="written-sec-shell">
        {tuiStatus ? (
          <div className="written-inline-tui-host">
            {tuiStatus.terminalId ? (
              <EmbeddedTerminalView
                terminalId={tuiStatus.terminalId}
                title={`${secretaryName} · 原生 TUI`}
                subtitle={tuiStatus.mode === "attach" ? "活连接附着" : "无损会话接管"}
                visible={visible}
                onExit={() => void syncBoth()}
                onError={(msg) => onStatus(msg, true)}
              />
            ) : (
              <div className="written-empty-center">
                <EmptyState
                  center
                  title={t("written.sec.chat.tuiEnteringTitle", "正在切入原生 TUI…")}
                  text={t("written.sec.chat.tuiEnteringText", "正在准备秘书隔离终端会话。")}
                />
              </div>
            )}
          </div>
        ) : (
          <div ref={previewSplitRef} className="written-preview-split">
            <div className="written-preview-split-main">
              <SecretaryApprovals
                secretaryId={secretaryId}
                approvals={state.approvals}
                recentApprovals={state.recentApprovals}
                identities={identities}
                managedOverview={managedTaskOverview}
                approvalMode={approvalMode}
                approvalBusy={approvalBusy}
                onQuickChangeApprovalMode={handleRequestApprovalMode}
                onOpenConfig={() => onOpenSecretaryConfig(secretaryId)}
                onApprove={handleApprove}
                onReject={handleReject}
                onOpenWorkspace={onOpenWorkspace}
                onExternalLink={handleOpenExternalLink}
              />
              <SecretaryChatList
                scrollRef={scrollRef}
                secretaryId={secretaryId}
                identityScopeKey={`${config.identity ?? config.harness ?? ""}:${secretaryTargetId ?? ""}`}
                secretaryName={secretaryName}
                secretaryAvatar={secretaryAvatar}
                identities={identities}
                primarySeatAvatar={primarySeatAvatar}
                messages={visibleChatMessages}
                allMessages={chatMessages}
                hideSystemNotices={hideSystemNotices}
                hiddenSystemCount={hiddenSystemCount}
                onShowSystemNotices={() => setHideSystemNotices(false)}
                hasMore={hasMore}
                loadingMore={loadingMore}
                activeBusy={Boolean(session.busy)}
                activeRunning={Boolean(session.running ?? session.state === "running")}
                canSteer={Boolean(session.capabilities?.steer)}
                canInterrupt={Boolean(session.capabilities?.interrupt)}
                activeTurn={state.activeTurn}
                queuedTurns={state.queuedTurns}
                queueBusyKey={queueBusyKey}
                focusComposerSignal={focusComposerSignal}
                liveTurn={liveTurn}
                tuiHistory={state.tuiHistory}
                nativeCommands={effectiveNativeCommands}
                canSend={!isRotating && Boolean(config.enabled && (config.identity || config.harness))}
                sending={sending}
                runningCommand={runningCommand}
                draft={draft}
                quotes={quoteQueue}
                focusQuoteId={focusQuoteId}
                forwardTargets={forwardTargets}
                managedOverview={managedTaskOverview}
                inactiveGroupReasons={inactiveGroupReasons}
                onRefreshOverview={() => void loadTaskOverview()}
                onScroll={handleChatScroll}
                onBeforeProgressiveExpand={handleBeforeProgressiveExpand}
                onProgressiveRenderedCountChange={setProgressiveRenderedCount}
                restoringAnchor={restoringAnchor}
                showScrollButton={scrollAnchor.showButton || restoringAnchor}
                unreadCount={scrollAnchor.unreadCount}
                onScrollToBottom={handleScrollToBottom}
                onLoadOlder={handleLoadOlder}
                onOpenWorkspace={onOpenWorkspace}
                onFileLink={handleOpenFileLink}
                onExternalLink={handleOpenExternalLink}
                onDraftChange={(v) => {
                  draftRef.current = v;
                  setDraft(v);
                  saveSecretaryDraft(secretaryId, v);
                }}
                onQuote={handleAddQuote}
                onUpdateQuoteNote={handleUpdateQuoteNote}
                onRemoveQuote={handleRemoveQuote}
                onClearQuotes={handleClearQuotes}
                onQuoteFocusHandled={() => setFocusQuoteId(null)}
                onPromoteQueued={handlePromoteQueued}
                onCancelEditQueued={handleCancelEditQueued}
                onForwarded={handleForwarded}
                onOpenDesktop={handleOpenDesktop}
                alternativeActions={slashAlternativeActions}
                onSend={(attachments, commandMode, overrideText, busyMode) =>
                  handleSend(attachments, commandMode, overrideText, busyMode)
                }
                onStatus={onStatus}
              />
            </div>
            <RightPreviewPane
              target={rightPreview}
              previewWorkspaceId={previewWorkspaceId}
              active={visible && !tuiStatus}
              containerRef={previewSplitRef}
              onOpenFile={handleOpenFileLink}
              onOpenWeb={handleOpenExternalLink}
              onClose={handleCloseRightPreview}
              onStatus={onStatus}
            />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmRotate}
        title={t("written.sec.rotate.confirmTitle", "无损换代「{name}」会话？", { name: secretaryName })}
        text={t(
          "written.sec.rotate.confirmText",
          "将开启全新底层会话，并自动注入三层上下文（结构化摘要、最近 8–10 轮对话原文、在管项目组实时快照）。旧会话保留且可按需回查，聊天记录不会清空。",
        )}
        confirmLabel={t("written.sec.rotate.confirmBtn", "开始无损换代")}
        cancelLabel={t("written.action.cancel", "取消")}
        onCancel={() => setConfirmRotate(false)}
        onConfirm={() => void runHeaderAction("rotate")}
      />

      <ConfirmDialog
        open={confirmReset}
        danger
        title={
          config.nativeSessionId
            ? t("written.sec.reset.detachConfirmTitle", "解绑并清空重开「{name}」？", { name: secretaryName })
            : t("written.sec.reset.confirmTitle", "清空重开「{name}」对话？", { name: secretaryName })
        }
        text={
          config.nativeSessionId
            ? t(
                "written.sec.reset.detachConfirmText",
                "将解绑当前外部原生会话并开启空白新会话，不交接旧上下文（原原生历史不受影响）；如需保留进展请改用「无损换代」。",
              )
            : t(
                "written.sec.reset.confirmText",
                "将彻底重置并开启空白新会话，不交接旧上下文；如需保留当前进展与近期对话，请改用「无损换代」。",
              )
        }
        confirmLabel={
          config.nativeSessionId
            ? t("written.sec.reset.detachConfirmBtn", "解绑并清空重开")
            : t("written.sec.reset.confirmBtn", "确认清空重开")
        }
        cancelLabel={t("written.action.cancel", "取消")}
        busy={busyAction === resetActionKey}
        onCancel={() => {
          if (busyAction !== resetActionKey) setConfirmReset(false);
        }}
        onConfirm={() => void runHeaderAction(resetActionKey)}
      />

      <ConfirmDialog
        open={confirmInterruptTui}
        title={t("written.sec.chat.interruptTuiTitle", "中断「{name}」当前回合并切入原生 TUI？", {
          name: secretaryName,
        })}
        text={t(
          "written.sec.chat.interruptTuiText",
          "秘书正在执行后台回合。中断后即可在内嵌终端中接管原会话，退出 TUI 后自动恢复后台托管。",
        )}
        confirmLabel={t("written.sec.chat.interruptTuiConfirm", "中断并切入 TUI")}
        cancelLabel={t("written.action.cancel", "取消")}
        busy={busyAction === "enter-tui-force"}
        onCancel={() => {
          if (busyAction !== "enter-tui-force") setConfirmInterruptTui(false);
        }}
        onConfirm={() => void runHeaderAction("enter-tui-force")}
      />

      <SecretaryAutoAllConfirmDialog
        open={confirmAutoAll}
        busy={approvalBusy}
        isChief={Boolean(state.isChief)}
        onConfirm={() => {
          setConfirmAutoAll(false);
          void commitApprovalMode("auto-all");
        }}
        onCancel={() => setConfirmAutoAll(false)}
      />

      <SecretaryUsageDrawer
        open={usageDrawerOpen}
        secretaryId={secretaryId}
        secretaryName={secretaryName}
        onClose={() => setUsageDrawerOpen(false)}
        onSummaryLoaded={handleSecretaryUsageSummaryLoaded}
        onStatus={onStatus}
      />
    </>
  );
}
