import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import {
  EXECUTION_PERMISSION_MODES,
  isExecutionPermissionMode,
  type ExecutionPermissionMode,
} from "@hikoo-core/ai-law-contracts";
import {
  ActionMenu,
  Button,
  ConfirmDialog,
  DetailBar,
  EmptyState,
  MarkdownContent,
  Notice,
  Select,
  SessionTranscriptView,
  StatusBadge,
  TranscriptMessage,
  TranscriptQuoteList,
  TranscriptStream,
  formatVortexError,
  permissionModeLabel,
  supportsTuiResume,
  targetLabel,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  type ActionMenuItem,
  type DeriveCatalogResponse,
  type FileLinkTarget,
  type SessionLiveTurn,
} from "@hikoo-core/ai-weaver-ui/react";
import { EmbeddedTerminalView } from "@hikoo-core/ai-weaver-ui/terminal";
import { AskUserTray } from "./AskUserCard.js";
import type { ForwardTargets } from "./ForwardPopover.js";
import {
  applyLiveTurnEvent,
  applySessionEventMetrics,
  createInFlightTurnBuffer,
  createLiveTurnScheduler,
  isLifecycleSessionEvent,
  reconcileLiveTurnSnapshot,
  recordInFlightTurnEvent,
  type HarnessSessionEventPayload,
  type InFlightTurnBuffer,
} from "./live-context.js";
import { MemberTelemetryChip, resolveRelayHeaderTelemetry } from "./MemberTelemetryChip.js";
import { MessageActionsBar } from "./MessageActionsBar.js";
import { resolveSequencedLiveTurnIndex, sortSequencedChatByAnchor } from "./live-turn-anchor.js";
import { readQuoteDraft, readRelayDraft, saveQuoteDraft, saveRelayDraft } from "./composer-drafts.js";
import {
  appendDraftQuote,
  clearTransientQuoteHighlight,
  findMessageElement,
  hasAnyQuoteNote,
  highlightQuotedTarget,
  toPayloadQuotes,
  type DraftQuoteItem,
} from "./quote-helpers.js";
import { QuoteQueueTray } from "./QuoteQueueTray.js";
import {
  PendingQueueTray,
  buildDraftQuotesFromMessage,
  checkQueueRestoreCapacity,
  countNewIncomingAttachments,
  formatQueueCapacityError,
  mergeRestoredDraftText,
  type PendingQueueItem,
} from "./PendingQueueTray.js";
import { ComposerExpandButton } from "./ComposerExpandButton.js";
import { RelayOverrideBar, type RelayOverrideBeforeSendResult } from "./RelayOverrideBar.js";
import {
  createRelayOverrideSaveQueue,
  normalizeRelayOverride,
  resolveMergedRelayCapabilities,
  type RelayIdentityOverride,
  type RelayIdentityOverridePatch,
} from "./relay-override-model.js";
import { AttachImageButton, ChatAttachmentTray, ScopedAttachmentGallery, ScopedImageLightbox } from "./ChatAttachmentTray.js";
import type { AttachmentScope } from "./attachment-cache.js";
import { useChatAttachments } from "./useChatAttachments.js";
import { t } from "./i18n.js";
import { buildScopedPreviewId } from "./preview-helpers.js";
import {
  buildRelayPermissionOptions,
  classifyHandoffEvent,
  decodeRelayIdentityRefFromKey,
  formatCheckpointAnchor,
  formatCheckpointCardTitle,
  formatCheckpointFocus,
  formatHandoffDividerText,
  formatSummarizingHint,
  formatSyncModeBrief,
  indexRelaySubagents,
  resolveHistoricalSubagentRun,
  resolveRelayActivityState,
  resolveRelayPermissionMode,
  shouldShowCommandReceipt,
  shouldSuppressAssistantSyncChip,
} from "./relay-presentation.js";
import { RelaySubagentCard } from "./RelaySubagentCard.js";
import { RightPreviewPane, type RightPreviewTarget } from "./RightPreviewPane.js";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import { RelayRenameDialog } from "./SidebarMenu.js";
import { formatRunningCommandLabel, resolveRunningSlashCommand } from "./running-command.js";
import { SlashCommandMenu } from "./SlashCommandMenu.js";
import { TuiHistoryCard } from "./TuiHistoryCard.js";
import {
  isPrivateCommandError,
  localizePrivateCommandNotice,
  patchDynamicCommands,
  PrivateSlashFeedback,
  resolveEffectiveNativeCommands,
  usePrivateSlash,
} from "./usePrivateSlash.js";
import {
  useRegisterWorkbenchFileGuard,
  type WorkbenchFileDirtyGuard,
} from "./useWorkbenchUnsavedFileGuard.js";
import { readChatScrollAnchor, useChatScrollAnchor } from "./useChatScrollAnchor.js";
import {
  DEFAULT_CHAT_FIRST_PAINT_COUNT,
  useProgressiveChatWindow,
} from "./useProgressiveChatWindow.js";
import {
  AvatarBadge,
  IdentitySelect,
  makeEmptyScanAction,
  makeInteractiveScanHandler,
  pickPreferredInteractiveIdentity,
  resolveQuickDeriveInteractiveKey,
  toInteractiveIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";
import { formatWrittenError } from "./written-errors.js";
import { createChatRefreshRunner } from "./chat-refresh.js";
import type { ChatPreviews } from "./chat-previews.js";
import {
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  formatDay,
  formatTime,
  Icon,
  isSendShortcutTriggered,
  resolveTuiCapabilities,
  sendShortcutHintPair,
  sendShortcutLabel,
  type AdapterCapabilitiesMap,
  type ChatAttachmentItem,
  type MessageQuote,
  type PrivateCommandMode,
  type PrivateCommandResult,
  type PrivateNativeCommandsSnapshot,
  type RelayEvent,
  type RelayIdentityRef,
  type RelayThreadDetailResponse,
  type RelayThreadMeta,
  type StandardIdentityItem,
  type WorkspaceFilesSignal,
} from "./types.js";

const RELAY_INITIAL_EVENT_LIMIT = 300;
const RELAY_MAX_EVENT_LIMIT = 500;
const refFromKey = decodeRelayIdentityRefFromKey;

export interface RelayWorkspaceViewProps {
  previews: ChatPreviews;
  workspaceId: string;
  threadId: string;
  identities: readonly StandardIdentityItem[];
  adapterCapabilities?: AdapterCapabilitiesMap;
  forwardTargets?: ForwardTargets;
  refreshSignal: number;
  filesSignal?: WorkspaceFilesSignal;
  visible: boolean;
  fileDirtyGuardRef?: MutableRefObject<WorkbenchFileDirtyGuard | null>;
  onBack?: () => void;
  onOpenWorkspace: (workspaceId: string, tab?: string) => void;
  onRefreshCatalog: (options?: { throwOnError?: boolean; includeQuota?: boolean }) => Promise<void>;
  onDeleted: () => void;
  onStatus: (text: string, error?: boolean) => void;
  onAtBottomChange?: (sessionKey: string, atBottom: boolean) => void;
  onRelaySessionsLoaded?: (workspaceId: string, threadId: string, sessionIds: readonly string[]) => void;
}

export function RelayWorkspaceView({
  previews,
  workspaceId,
  threadId,
  identities,
  adapterCapabilities,
  forwardTargets,
  refreshSignal,
  filesSignal,
  visible,
  fileDirtyGuardRef,
  onBack,
  onOpenWorkspace,
  onRefreshCatalog,
  onDeleted,
  onStatus,
  onAtBottomChange,
  onRelaySessionsLoaded,
}: RelayWorkspaceViewProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const { preferences, setPreferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const sendKeyLabel = sendShortcutLabel(sendShortcut);
  const sendHintPair = sendShortcutHintPair(sendShortcut);

  const [freshDetail, setDetail] = useState<RelayThreadDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const detail = freshDetail ?? (loading ? previews.relay(workspaceId, threadId) : null);
  const previewing = !freshDetail && Boolean(detail);
  const [selectedIdentityKey, setSelectedIdentityKey] = useState("");
  const relayQuoteKey = `relay:${workspaceId}:${threadId}`;
  const relayScopeRef = useRef({ workspaceId, threadId, quoteKey: relayQuoteKey });
  relayScopeRef.current = { workspaceId, threadId, quoteKey: relayQuoteKey };
  const [draft, setDraft] = useState(() => readRelayDraft(workspaceId, threadId));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [quoteQueue, setQuoteQueue] = useState<DraftQuoteItem[]>(() => readQuoteDraft(relayQuoteKey));
  const [focusQuoteId, setFocusQuoteId] = useState<string | null>(null);
  const quoteQueueRef = useRef(quoteQueue);
  quoteQueueRef.current = quoteQueue;

  const updateDraft = useCallback((next: string) => {
    const { workspaceId: ws, threadId: tid } = relayScopeRef.current;
    draftRef.current = next;
    setDraft(next);
    saveRelayDraft(ws, tid, next);
  }, []);

  const updateQuoteQueue = useCallback((updater: (prev: DraftQuoteItem[]) => DraftQuoteItem[]) => {
    const key = relayScopeRef.current.quoteKey;
    const next = updater(quoteQueueRef.current);
    quoteQueueRef.current = next;
    saveQuoteDraft(key, next);
    setQuoteQueue(next);
  }, []);
  const [quoteFlashedId, setQuoteFlashedId] = useState<string | null>(null);
  const [openActionsMsgId, setOpenActionsMsgId] = useState<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const [sending, setSending] = useState(false);
  const [runningCommand, setRunningCommand] = useState<string | null>(null);
  const runningCommandRef = useRef<string | null>(null);
  const handoffPending = runningCommand === "handoff";
  const [stopping, setStopping] = useState(false);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [isolationBusy, setIsolationBusy] = useState(false);
  const [queueBusyKey, setQueueBusyKey] = useState<string | null>(null);
  const [tuiBusy, setTuiBusy] = useState<"enter" | "exit" | null>(null);
  const [confirmInterruptTui, setConfirmInterruptTui] = useState(false);
  const [dismissedReceiptId, setDismissedReceiptId] = useState<string | null>(null);
  const [liveTurn, setLiveTurn] = useState<SessionLiveTurn | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const toast = usePaperToast();
  const [rightPreview, setRightPreview] = useState<RightPreviewTarget | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [deriveCatalog, setDeriveCatalog] = useState<DeriveCatalogResponse | null>(null);
  const [overrideRollbackSeq, setOverrideRollbackSeq] = useState(0);
  const [restoredSendDraft, setRestoredSendDraft] = useState<{
    identityRef: RelayIdentityRef;
    identityKey: string;
    override?: RelayIdentityOverride;
  } | null>(null);
  const restoredSendDraftRef = useRef(restoredSendDraft);
  restoredSendDraftRef.current = restoredSendDraft;
  const [switchedNativeCommands, setSwitchedNativeCommands] = useState<{
    key: string;
    snapshot: PrivateNativeCommandsSnapshot;
  } | null>(null);
  const overrideSaveQueueRef = useRef(createRelayOverrideSaveQueue());
  const overrideBeforeSendRef = useRef<(() => RelayOverrideBeforeSendResult) | null>(null);
  const rightPreviewSeqRef = useRef(0);
  const nativeCommandsSeqRef = useRef(0);
  const previewSplitRef = useRef<HTMLDivElement | null>(null);

  const mountedRef = useRef(true);
  const hiddenDirtyRef = useRef(false);
  const lastSignalRef = useRef(refreshSignal);
  const loadSeqRef = useRef(0);
  const refreshRunner = useMemo(createChatRefreshRunner, []);
  const detailRef = useRef<RelayThreadDetailResponse | null>(null);
  detailRef.current = freshDetail;
  const liveTurnBuf = useMemo(() => createLiveTurnScheduler(setLiveTurn), []);
  const inFlightRef = useRef<InFlightTurnBuffer | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const userSelectedIdentityRef = useRef(false);
  const eventLimitRef = useRef(RELAY_INITIAL_EVENT_LIMIT);
  const pendingJumpRef = useRef<MessageQuote | null>(null);
  const expandingJumpRef = useRef(false);

  const subagentMap = useMemo(() => indexRelaySubagents(detail?.subagents), [detail?.subagents]);

  const cancelledUserSeqs = useMemo(() => {
    const set = new Set<number>();
    for (const ev of detail?.events ?? []) {
      if (ev.type === "error" && ev.code === "USER_QUEUE_CANCELLED" && typeof ev.cancelledUserSeq === "number") {
        set.add(ev.cancelledUserSeq);
      }
    }
    return set;
  }, [detail?.events]);

  const visibleEvents = useMemo(
    () =>
      (detail?.events ?? []).filter((ev) => {
        if (ev.type === "error" && ev.code === "USER_QUEUE_CANCELLED") return false;
        if (ev.type === "user" && cancelledUserSeqs.has(ev.seq)) return false;
        return true;
      }),
    [detail?.events, cancelledUserSeqs],
  );

  const orderedEvents = useMemo(
    () =>
      sortSequencedChatByAnchor(visibleEvents, (ev) =>
        ev.type === "assistant" ? 2 : ev.type === "handoff" ? 1 : 0,
      ),
    [visibleEvents],
  );

  const scrollSessionKey = `relay:${workspaceId}:${threadId}`;
  const minRequiredEventCount = useMemo(() => {
    if (orderedEvents.length === 0) return 0;
    let needed = 0;
    const saved = readChatScrollAnchor(scrollSessionKey);
    if (saved && !saved.atBottom && saved.anchorId) {
      const idx = orderedEvents.findIndex((ev) => `seq:${ev.seq}` === saved.anchorId);
      if (idx >= 0) needed = Math.max(needed, orderedEvents.length - idx + 6);
    }
    if (typeof liveTurn?.anchorSeq === "number" && Number.isFinite(liveTurn.anchorSeq)) {
      const idx = orderedEvents.findIndex((ev) => ev.seq >= liveTurn.anchorSeq!);
      if (idx >= 0) needed = Math.max(needed, orderedEvents.length - idx + 2);
    }
    return needed;
  }, [orderedEvents, scrollSessionKey, liveTurn?.anchorSeq]);

  const progressive = useProgressiveChatWindow({
    sessionKey: scrollSessionKey,
    totalCount: orderedEvents.length,
    firstPaintCount: DEFAULT_CHAT_FIRST_PAINT_COUNT,
    steadyCount: Infinity,
    minRequiredCount: minRequiredEventCount,
    onBeforeExpand: () => {
      if (!scrollAnchorRef.current.atBottomRef.current) {
        scrollAnchorRef.current.beforePrepend();
      }
    },
  });

  const renderedEvents = useMemo(() => {
    const start = Math.max(0, orderedEvents.length - progressive.visibleCount);
    return start === 0 ? orderedEvents : orderedEvents.slice(start);
  }, [orderedEvents, progressive.visibleCount]);

  const itemKeys = useMemo(() => {
    const keys: string[] = [];
    for (const ev of visibleEvents) {
      if (ev.type === "user" || ev.type === "assistant" || ev.type === "handoff" || ev.type === "error") {
        keys.push(`seq:${ev.seq}`);
      }
    }
    return keys;
  }, [visibleEvents]);

  const liveSignal = useMemo(() => {
    const lastEv = detail?.events[detail.events.length - 1];
    const lastLen = lastEv && "text" in lastEv && typeof lastEv.text === "string" ? lastEv.text.length : 0;
    const liveLen = liveTurn
      ? liveTurn.parts.reduce((sum, p) => sum + ("text" in p && typeof p.text === "string" ? p.text.length : 1), 0)
      : 0;
    return `${renderedEvents.length}:${lastEv?.seq ?? 0}:${lastLen}:${liveTurn?.status ?? ""}:${liveLen}:${detail?.summarizingFrom ?? ""}:${runningCommand ?? ""}:${detail?.meta.status === "active" || Boolean(detail?.meta.activeTurnId)}`;
  }, [renderedEvents.length, detail?.events, liveTurn, detail?.summarizingFrom, runningCommand, detail?.meta.status, detail?.meta.activeTurnId]);

  const handleAtBottomChange = useCallback(
    (atBottom: boolean) => onAtBottomChange?.(scrollSessionKey, atBottom),
    [onAtBottomChange, scrollSessionKey],
  );
  const scrollAnchor = useChatScrollAnchor({
    sessionKey: scrollSessionKey,
    scrollRef,
    itemKeys,
    ready: Boolean(detail),
    hasMoreOlder: Boolean(detail && detail.events.length > 0 && detail.events[0].seq > 1),
    liveSignal,
    visible,
    active: visible && !previewing && !renameOpen && !confirmDelete,
    modalScope: "background",
    onAtBottomChange: handleAtBottomChange,
  });
  const scrollAnchorRef = useRef(scrollAnchor);
  scrollAnchorRef.current = scrollAnchor;
  const attachmentScope = useMemo<AttachmentScope>(
    () => ({ scope: "relay", workspaceId, threadId }),
    [workspaceId, threadId],
  );
  const relayRunning = detail?.meta.status === "active" || Boolean(detail?.meta.activeTurnId);
  const attachments = useChatAttachments({
    scope: attachmentScope,
    disabled: !freshDetail || previewing || sending,
    onStatus,
  });
  const [lightbox, setLightbox] = useState<{ images: readonly ChatAttachmentItem[]; index: number } | null>(null);
  const handleOpenLightbox = useCallback((images: readonly ChatAttachmentItem[], index: number) => {
    setLightbox({ images, index });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    userSelectedIdentityRef.current = false;
    eventLimitRef.current = RELAY_INITIAL_EVENT_LIMIT;
    pendingJumpRef.current = null;
    expandingJumpRef.current = false;
    const savedDraft = readRelayDraft(workspaceId, threadId);
    draftRef.current = savedDraft;
    setDraft(savedDraft);
    const savedQuotes = readQuoteDraft(`relay:${workspaceId}:${threadId}`);
    quoteQueueRef.current = savedQuotes;
    setQuoteQueue(savedQuotes);
    setFocusQuoteId(null);
    setQuoteFlashedId(null);
    setOpenActionsMsgId(null);
    setLightbox(null);
    setRightPreview(null);
    setRenameOpen(false);
    setConfirmDelete(false);
    runningCommandRef.current = null;
    setRunningCommand(null);
    setPermissionBusy(false);
    setIsolationBusy(false);
    setQueueBusyKey(null);
    setRestoredSendDraft(null);
    restoredSendDraftRef.current = null;
    setComposerExpanded(false);
    setSwitchedNativeCommands(null);
    nativeCommandsSeqRef.current++;
    overrideSaveQueueRef.current.reset();
    clearTransientQuoteHighlight();
    return () => {
      mountedRef.current = false;
      nativeCommandsSeqRef.current++;
      liveTurnBuf.cancel();
      clearTransientQuoteHighlight();
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, [workspaceId, threadId, liveTurnBuf]);

  const previewWorkspaceId = useMemo(
    () => buildScopedPreviewId("relay", threadId),
    [threadId],
  );
  const rightDrawerGuardRef = useRef<WorkbenchFileDirtyGuard | null>(null);
  const guardDrawerThen = useRegisterWorkbenchFileGuard(fileDirtyGuardRef, rightDrawerGuardRef);
  const handleOpenFileLink = useCallback(
    (file: FileLinkTarget) => {
      guardDrawerThen(() => {
        rightPreviewSeqRef.current += 1;
        setRightPreview({ kind: "file", file, seq: rightPreviewSeqRef.current });
      });
    },
    [guardDrawerThen],
  );
  const handleOpenExternalLink = useCallback(
    (url: string) => {
      guardDrawerThen(() => {
        rightPreviewSeqRef.current += 1;
        setRightPreview({ kind: "web", url, seq: rightPreviewSeqRef.current });
      });
    },
    [guardDrawerThen],
  );
  const handleToggleFilesDrawer = useCallback(() => {
    if (rightPreview?.kind === "files") {
      guardDrawerThen(() => setRightPreview(null));
      return;
    }
    rightPreviewSeqRef.current += 1;
    setRightPreview({ kind: "files", seq: rightPreviewSeqRef.current });
  }, [guardDrawerThen, rightPreview?.kind]);
  const handleOpenFilesTab = useCallback(() => {
    setRightPreview((prev) => {
      if (prev?.kind === "files") return prev;
      rightPreviewSeqRef.current += 1;
      return { kind: "files", seq: rightPreviewSeqRef.current };
    });
  }, []);
  const handleOpenPreviewTab = useCallback(() => {
    setRightPreview((prev) => {
      if (prev && prev.kind !== "files") return prev;
      rightPreviewSeqRef.current += 1;
      return { kind: "preview", seq: rightPreviewSeqRef.current };
    });
  }, []);
  const handleCloseRightPreview = useCallback(() => setRightPreview(null), []);

  const { quotaMap, quotaAccounts, adapterCapabilities: ctxAdapterCapabilities, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const effectiveAdapterCapabilities = adapterCapabilities ?? ctxAdapterCapabilities;
  const persistedIdentityKey = useMemo(
    () => encodeSecretaryIdentityKey(detail?.meta.currentIdentityRef),
    [detail?.meta.currentIdentityRef],
  );
  const { options: richIdentityOptions } = useMemo(
    () =>
      toInteractiveIdentityOptions(
        identities,
        quotaMap,
        effectiveAdapterCapabilities,
        persistedIdentityKey,
        undefined,
        quotaAccounts,
      ),
    [identities, quotaMap, quotaAccounts, effectiveAdapterCapabilities, persistedIdentityKey],
  );

  const identityByKey = useMemo(
    () => new Map(identities.map((item) => [item.id, item])),
    [identities],
  );

  const deriveCatalogFingerprint = useMemo(
    () =>
      identities
        .map((item) => `${item.id}:${item.gateway ?? ""}:${item.targetId ?? ""}`)
        .sort()
        .join("|"),
    [identities],
  );

  const readThread = useCallback(
    async (opts: { silent: boolean }) => {
      if (!bridge) return;
      const seq = ++loadSeqRef.current;
      const wasExpanding = expandingJumpRef.current;
      const tracker = createInFlightTurnBuffer(!liveTurnBuf.current);
      inFlightRef.current = tracker;
      if (!opts.silent) setLoading(true);
      try {
        const next = await bridge.invoke<RelayThreadDetailResponse>("relay.get", {
          workspaceId,
          threadId,
          limit: eventLimitRef.current,
        });
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        inFlightRef.current = null;
        if (wasExpanding) expandingJumpRef.current = false;
        const prevSessionId = detailRef.current?.activeSessionId;
        const sessionChanged = Boolean(prevSessionId && prevSessionId !== next.activeSessionId);
        if (wasExpanding) scrollAnchorRef.current.beforePrepend();
        previews.saveRelay(next);
        detailRef.current = next;
        setDetail(next);
        setLoadError(null);
        const reconciled = reconcileLiveTurnSnapshot(
          next.liveTurn ?? (!sessionChanged && next.meta.status === "active" && !next.summarizingFrom ? liveTurnBuf.current ?? undefined : undefined),
          sessionChanged ? null : liveTurnBuf.current,
          tracker,
        );
        liveTurnBuf.flush(reconciled);
        const metaKey = encodeSecretaryIdentityKey(next.meta.currentIdentityRef);
        if (!userSelectedIdentityRef.current && metaKey) setSelectedIdentityKey(metaKey);
        return { sawTerminal: tracker.sawTerminal };
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        inFlightRef.current = null;
        if (wasExpanding) expandingJumpRef.current = false;
        const msg = formatVortexError(err);
        if (wasExpanding && pendingJumpRef.current) {
          pendingJumpRef.current = null;
          onStatus(t("written.relay.quote.notFound", "原消息已不在当前接力记录中。"));
        } else if (!opts.silent || !detailRef.current) {
          if (!detailRef.current) previews.forget(relayQuoteKey);
          setLoadError(msg);
          onStatus(msg, true);
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [bridge, liveTurnBuf, onStatus, threadId, workspaceId, previews, relayQuoteKey],
  );

  const refresh = useCallback(
    (opts: { silent?: boolean } = {}) => refreshRunner.run(relayQuoteKey, opts, readThread),
    [refreshRunner, relayQuoteKey, readThread],
  );

  useEffect(() => {
    void refresh({ silent: false });
    return () => {
      loadSeqRef.current++;
      refreshRunner.cancel();
    };
  }, [refresh, refreshRunner]);

  // The sidebar catalog may arrive after the thread or be replaced during a
  // read. Choosing a default identity should never restart that read.
  const threadReady = Boolean(freshDetail);
  useEffect(() => {
    if (!freshDetail || !onRelaySessionsLoaded) return;
    const sessionIds: string[] = [];
    if (freshDetail.activeSessionId) sessionIds.push(freshDetail.activeSessionId);
    for (const sub of freshDetail.subagents ?? []) {
      if (sub.sessionId) sessionIds.push(sub.sessionId);
    }
    onRelaySessionsLoaded(workspaceId, threadId, sessionIds);
  }, [workspaceId, threadId, freshDetail, onRelaySessionsLoaded]);
  useEffect(() => {
    if (!threadReady || selectedIdentityKey || userSelectedIdentityRef.current) return;
    const fallback = pickPreferredInteractiveIdentity(identities, effectiveAdapterCapabilities, { allowWithIssues: true });
    if (fallback) setSelectedIdentityKey(fallback);
  }, [threadReady, selectedIdentityKey, identities, effectiveAdapterCapabilities]);

  useEffect(() => {
    if (!bridge || !threadReady) return;
    let alive = true;
    void bridge
      .invoke<DeriveCatalogResponse>("core.identities.deriveCatalog", {})
      .then((res) => {
        if (alive && res) setDeriveCatalog(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge, threadReady, deriveCatalogFingerprint]);

  useEffect(() => {
    const bumped = refreshSignal !== lastSignalRef.current;
    if (bumped) lastSignalRef.current = refreshSignal;
    if (!visible) {
      if (bumped) hiddenDirtyRef.current = true;
      return;
    }
    if (bumped || hiddenDirtyRef.current) {
      hiddenDirtyRef.current = false;
      void refresh({ silent: true });
    }
  }, [visible, refreshSignal, refresh]);

  useUiEvent("throne.disconnected", () => {
    loadSeqRef.current++;
    refreshRunner.cancel();
    inFlightRef.current = null;
  });

  useUiEvent<HarnessSessionEventPayload>("harness.session.event", (payload) => {
    if (!payload?.sessionId || !payload.event) return;
    const current = detailRef.current;
    if (!current) return;
    if (current.activeSessionId && payload.sessionId === current.activeSessionId) {
      const ev = payload.event;
      if (ev.type === "commands") {
        setDetail((prev) => {
          if (!prev || prev.activeSessionId !== payload.sessionId || !prev.nativeCommands) return prev;
          return { ...prev, nativeCommands: patchDynamicCommands(prev.nativeCommands, ev.commands) };
        });
        return;
      }
      if (
        ev.type === "metrics" ||
        ev.type === "async-reply" ||
        ev.type === "turn-completed" ||
        ev.type === "turn-failed" ||
        ev.type === "session-closed"
      ) {
        setDetail((prev) => {
          if (!prev || prev.activeSessionId !== payload.sessionId) return prev;
          const { changed, metrics } = applySessionEventMetrics(prev.activeMetrics, ev);
          if (!changed) return prev;
          return metrics ? { ...prev, activeMetrics: metrics } : { ...prev, activeMetrics: undefined };
        });
        if (ev.type === "metrics" || ev.type === "async-reply") return;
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
    }
  });

  const prevQuoteCountRef = useRef(quoteQueue.length);
  useEffect(() => {
    if (quoteQueue.length > prevQuoteCountRef.current && !focusQuoteId) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
    prevQuoteCountRef.current = quoteQueue.length;
  }, [quoteQueue.length, focusQuoteId]);

  const handleSelectIdentity = (nextKey: string) => {
    userSelectedIdentityRef.current = true;
    restoredSendDraftRef.current = null;
    setRestoredSendDraft(null);
    setSelectedIdentityKey(nextKey);
  };

  const handleAddQuote = useCallback(
    (incoming: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => {
      const res = appendDraftQuote(quoteQueueRef.current, incoming);
      if (res.capped) {
        onStatus(t("written.relay.quote.capped", "单次最多引用 20 段内容。"), true);
        return;
      }
      quoteQueueRef.current = res.list;
      saveQuoteDraft(relayScopeRef.current.quoteKey, res.list);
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

  const resolveSelectionMessage = useCallback((messageId: string) => {
    const m = /^seq:(\d+)$/.exec(messageId);
    if (!m) return null;
    const seq = Number.parseInt(m[1], 10);
    const ev = detailRef.current?.events.find((row) => row.seq === seq);
    if (!ev) return null;
    if (ev.type === "user") return { seq: ev.seq, author: t("written.relay.me", "我") };
    if (ev.type === "assistant") return { seq: ev.seq, author: ev.displayName };
    return null;
  }, []);

  const handleForwardOpenChange = useCallback((messageId: string, open: boolean) => {
    setOpenActionsMsgId((cur) => (open ? messageId : cur === messageId ? null : cur));
  }, []);

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || !detail || expandingJumpRef.current) return;
    const targetEl = findMessageElement(scrollRef.current, pending.messageId);
    if (targetEl) {
      pendingJumpRef.current = null;
      highlightQuotedTarget(targetEl, pending, flashTimerRef, setQuoteFlashedId);
      return;
    }
    const inLoaded = orderedEvents.some((ev) => `seq:${ev.seq}` === pending.messageId);
    if (inLoaded && renderedEvents.length < orderedEvents.length) {
      progressive.expandToCount(orderedEvents.length);
      return;
    }
    if (eventLimitRef.current >= RELAY_MAX_EVENT_LIMIT) {
      pendingJumpRef.current = null;
      onStatus(t("written.relay.quote.notFound", "原消息已不在当前接力记录中。"));
    }
  }, [detail, orderedEvents, renderedEvents.length, progressive, onStatus]);

  const jumpToQuote = useCallback(
    (quote: MessageQuote) => {
      const targetEl = findMessageElement(scrollRef.current, quote.messageId);
      if (targetEl) {
        pendingJumpRef.current = null;
        highlightQuotedTarget(targetEl, quote, flashTimerRef, setQuoteFlashedId);
        return;
      }
      if (orderedEvents.some((ev) => `seq:${ev.seq}` === quote.messageId)) {
        pendingJumpRef.current = quote;
        progressive.expandToCount(orderedEvents.length);
        return;
      }
      if (expandingJumpRef.current) {
        pendingJumpRef.current = quote;
        return;
      }
      const cur = detailRef.current;
      const canExpand =
        Boolean(cur) &&
        eventLimitRef.current < RELAY_MAX_EVENT_LIMIT &&
        (cur!.events.length < cur!.meta.lastSeq || (cur!.events[0]?.seq ?? 1) > 1);
      if (canExpand) {
        eventLimitRef.current = RELAY_MAX_EVENT_LIMIT;
        pendingJumpRef.current = quote;
        expandingJumpRef.current = true;
        void refresh({ silent: true });
        return;
      }
      pendingJumpRef.current = null;
      onStatus(t("written.relay.quote.notFound", "原消息已不在当前接力记录中。"));
    },
    [orderedEvents, progressive, onStatus, refresh],
  );

  const handleSend = async (commandMode?: PrivateCommandMode, overrideText?: string) => {
    if (!bridge || !freshDetail || previewing || sending || runningCommandRef.current) return;
    if (!commandMode && overrideText === undefined) {
      if (await slash.interceptSubmit()) return;
    }
    const isSlashExec = overrideText !== undefined && commandMode !== "text";
    const preserveDifferentDraft =
      overrideText !== undefined && draftRef.current.trim() !== overrideText.trim();
    const isDetachedOverride = isSlashExec || preserveDifferentDraft;
    if (!isDetachedOverride && attachments.hasPending) {
      onStatus(t("written.attach.waitUpload", "图片正在处理或上传，请稍候再发送。"));
      return;
    }
    if (!isDetachedOverride && attachments.hasErrors) {
      onStatus(t("written.attach.fixFailed", "存在上传失败的图片，请先重试或移除后再发送。"), true);
      return;
    }
    const text = (overrideText ?? draftRef.current).trim();
    const activeItems = isDetachedOverride ? [] : quoteQueueRef.current;
    const activeQuotes = activeItems.length > 0 ? toPayloadQuotes(activeItems) : undefined;
    const canSendQuoteOnly = Boolean(activeQuotes && hasAnyQuoteNote(activeQuotes));
    const activeAttachments = !isDetachedOverride && attachments.readyAttachments.length > 0 ? attachments.readyAttachments : undefined;
    if (!text && !canSendQuoteOnly && !activeAttachments) return;
    const boundDraft = !isDetachedOverride ? restoredSendDraftRef.current : null;
    if (boundDraft) {
      const boundOption = richIdentityOptions.find((opt) => opt.id === boundDraft.identityKey);
      if (!boundOption || boundOption.disabled) {
        onStatus(
          t(
            "written.relay.queue.restoreTargetUnavailable",
            "原目标身份当前不可用，已阻止发送以防错发；请清除定向或等待空闲后切换身份再重试。",
          ),
          true,
        );
        return;
      }
    }
    const identityRef = boundDraft?.identityRef ?? refFromKey(selectedIdentityKey) ?? freshDetail.meta.currentIdentityRef;
    if (!identityRef) {
      onStatus(t("written.relay.composer.pickIdentityFirst", "请先在底部选择一个执笔身份。"), true);
      return;
    }
    const targetIdentityKey = encodeSecretaryIdentityKey(identityRef);
    if (overrideBeforeSendRef.current && targetIdentityKey === selectedIdentityKey && !boundDraft?.override) {
      const check = overrideBeforeSendRef.current();
      if (!check.ok) {
        onStatus(check.error, true);
        return;
      }
    }
    const nextRunningCommand = resolveRunningSlashCommand(text, commandMode);
    const isHandoffCommand = nextRunningCommand === "handoff";
    const sentWsId = workspaceId;
    const sentThreadId = threadId;
    const sentQuoteKey = `relay:${sentWsId}:${sentThreadId}`;
    const prevDraft = preserveDifferentDraft ? "" : draftRef.current;
    const prevQuotes = !preserveDifferentDraft && activeItems.length > 0 ? [...activeItems] : null;

    setSending(true);
    const overridesReady = await overrideSaveQueueRef.current.waitForSettled();
    if (
      !overridesReady ||
      !mountedRef.current ||
      relayScopeRef.current.workspaceId !== sentWsId ||
      relayScopeRef.current.threadId !== sentThreadId
    ) {
      if (mountedRef.current) setSending(false);
      return;
    }

    const detached = activeAttachments ? attachments.detachForSubmit() : null;

    // Synchronously clear draft, quotes & attachments at submit time (never clear a different user draft).
    if (!preserveDifferentDraft) {
      draftRef.current = "";
      setDraft("");
      saveRelayDraft(sentWsId, sentThreadId, "");
    }
    if (prevQuotes) {
      quoteQueueRef.current = [];
      saveQuoteDraft(sentQuoteKey, []);
      setQuoteQueue([]);
      setFocusQuoteId(null);
    }

    const activeRestoredOverride =
      boundDraft?.identityKey === targetIdentityKey ? boundDraft.override : undefined;

    if (nextRunningCommand) {
      runningCommandRef.current = nextRunningCommand;
      setRunningCommand(nextRunningCommand);
    }
    try {
      const res = await bridge.invoke<{
        accepted?: boolean;
        queued?: boolean;
        meta?: RelayThreadDetailResponse["meta"];
        userEvent?: RelayEvent;
        commandResult?: PrivateCommandResult;
      }>("relay.send", {
        workspaceId: sentWsId,
        threadId: sentThreadId,
        ...(text ? { text } : {}),
        ...(activeQuotes ? { quotes: activeQuotes } : {}),
        ...(activeAttachments ? { attachments: activeAttachments } : {}),
        ...(commandMode ? { commandMode } : {}),
        ...(activeRestoredOverride?.model ? { model: activeRestoredOverride.model } : {}),
        ...(activeRestoredOverride?.reasoningEffort
          ? { reasoningEffort: activeRestoredOverride.reasoningEffort }
          : {}),
        ...(activeRestoredOverride?.contextWindowTokens !== undefined
          ? { contextWindowTokens: activeRestoredOverride.contextWindowTokens }
          : {}),
        identityRef,
      });
      if (detached) attachments.commitSubmit(detached);
      if (boundDraft) {
        restoredSendDraftRef.current = null;
        setRestoredSendDraft(null);
      }
      if (
        (res?.userEvent || res?.meta) &&
        mountedRef.current &&
        relayScopeRef.current.workspaceId === sentWsId &&
        relayScopeRef.current.threadId === sentThreadId
      ) {
        setDetail((prev) => {
          if (!prev) return prev;
          const nextEvents =
            res.userEvent && !prev.events.some((ev) => ev.seq === res.userEvent!.seq)
              ? [...prev.events, res.userEvent].sort((a, b) => a.seq - b.seq)
              : prev.events;
          return {
            ...prev,
            ...(res.meta ? { meta: res.meta } : {}),
            events: nextEvents,
          };
        });
      }
      if (res?.commandResult) {
        const cr = res.commandResult;
        setDismissedReceiptId(null);
        onStatus(
          cr.kind === "handoff"
            ? t("written.relay.handoff.success", "已生成交接检查点并切换至新会话。")
            : localizePrivateCommandNotice(cr.notice) ||
              t("written.relay.commandExecuted", "已执行 {cmd}。", {
                cmd: cr.command.startsWith("/") ? cr.command : `/${cr.command}`,
              }),
        );
      } else if (res?.queued) {
        onStatus(t("written.relay.queued", "已加入队列，当前回合结束后将自动继续。"));
      }
      if (res?.accepted !== false) {
        scrollAnchor.scrollToBottom({ behavior: "auto" });
      }
      await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
      if (
        res?.accepted !== false &&
        mountedRef.current &&
        relayScopeRef.current.workspaceId === sentWsId &&
        relayScopeRef.current.threadId === sentThreadId
      ) {
        requestAnimationFrame(() => scrollAnchor.scrollToBottom({ behavior: "auto" }));
      }
    } catch (err) {
      if (prevDraft && !readRelayDraft(sentWsId, sentThreadId)) {
        saveRelayDraft(sentWsId, sentThreadId, prevDraft);
        if (
          mountedRef.current &&
          relayScopeRef.current.workspaceId === sentWsId &&
          relayScopeRef.current.threadId === sentThreadId &&
          !draftRef.current
        ) {
          draftRef.current = prevDraft;
          setDraft(prevDraft);
        }
      }
      if (prevQuotes && readQuoteDraft(sentQuoteKey).length === 0) {
        saveQuoteDraft(sentQuoteKey, prevQuotes);
        if (
          mountedRef.current &&
          relayScopeRef.current.quoteKey === sentQuoteKey &&
          quoteQueueRef.current.length === 0
        ) {
          quoteQueueRef.current = prevQuotes;
          setQuoteQueue(prevQuotes);
        }
      }
      if (detached) attachments.restoreSubmitIfEmpty(detached);
      if (isHandoffCommand) {
        setDismissedReceiptId(null);
        void refresh({ silent: true });
      }
      if (isPrivateCommandError(err)) throw err;
      onStatus(formatVortexError(err), true);
    } finally {
      runningCommandRef.current = null;
      if (mountedRef.current) {
        setSending(false);
        setRunningCommand(null);
      }
    }
  };

  const handleEnterTui = async (interruptIfRunning = false) => {
    if (!bridge || !freshDetail || previewing || tuiBusy) return;
    const identityRef = refFromKey(selectedIdentityKey) ?? freshDetail.meta.currentIdentityRef;
    setTuiBusy("enter");
    try {
      await bridge.invoke("relay.enterTui", {
        workspaceId,
        threadId,
        ...(identityRef ? { identityRef } : {}),
        ...(interruptIfRunning ? { interruptIfRunning: true } : {}),
      });
      setConfirmInterruptTui(false);
      await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
      onStatus(t("written.relay.tui.entered", "已切入接力线程原生 TUI 人工接管，退出后自动恢复对话视图。"));
    } catch (err) {
      const code = (err as { details?: { code?: string } } | null)?.details?.code;
      if (!interruptIfRunning && code === "MEMBER_TURN_RUNNING") {
        setConfirmInterruptTui(true);
        return;
      }
      onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setTuiBusy(null);
    }
  };

  const handleExitTui = async () => {
    if (!bridge || tuiBusy) return;
    setTuiBusy("exit");
    try {
      await bridge.invoke("relay.exitTui", { workspaceId, threadId });
      await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
      onStatus(t("written.relay.tui.exited", "已退出原生 TUI 并恢复接力对话视图。"));
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setTuiBusy(null);
    }
  };

  const handleOpenDesktop = useCallback(async () => {
    if (!bridge || !detailRef.current) return;
    const identityRef = refFromKey(selectedIdentityKey) ?? detailRef.current.meta.currentIdentityRef;
    const res = await bridge.invoke<{ opened?: boolean; directoryApplied?: boolean }>("relay.openDesktop", {
      workspaceId,
      threadId,
      ...(identityRef ? { identityRef } : {}),
    });
    onStatus(
      res?.directoryApplied === false
        ? t("written.relay.desktop.openedNoDir", "已打开原生桌面端主窗口（该桌面端暂不支持直接定位接力工作区目录）。")
        : t("written.relay.desktop.opened", "已在原生桌面端窗口打开接力工作区。"),
    );
  }, [bridge, selectedIdentityKey, workspaceId, threadId, onStatus]);

  const selectedIdentityForHooks = selectedIdentityKey ? identityByKey.get(selectedIdentityKey) : undefined;
  const selectedGateway = useMemo(
    () =>
      selectedIdentityForHooks?.gateway
        ? deriveCatalog?.gateways.find((g) => g.id === selectedIdentityForHooks.gateway) ?? null
        : null,
    [deriveCatalog, selectedIdentityForHooks?.gateway],
  );
  const selectedCapabilities = useMemo(
    () =>
      resolveMergedRelayCapabilities(
        selectedIdentityForHooks?.targetId,
        deriveCatalog?.adapterCapabilities,
        effectiveAdapterCapabilities,
      ),
    [selectedIdentityForHooks?.targetId, deriveCatalog?.adapterCapabilities, effectiveAdapterCapabilities],
  );

  const persistIdentityOverride = useCallback(
    (patch: RelayIdentityOverridePatch): Promise<boolean> => {
      const identityRef = selectedIdentityKey ? refFromKey(selectedIdentityKey) : undefined;
      if (!bridge || !identityRef) return Promise.resolve(false);
      const targetWs = workspaceId;
      const targetTid = threadId;
      restoredSendDraftRef.current = null;
      setRestoredSendDraft(null);

      return overrideSaveQueueRef.current.enqueue(
        async () => {
          const nextMeta = await bridge.invoke<RelayThreadDetailResponse["meta"]>("relay.updatePolicy", {
            workspaceId: targetWs,
            threadId: targetTid,
            identityOverride: {
              identityRef,
              ...patch,
            },
          });
          if (
            mountedRef.current &&
            relayScopeRef.current.workspaceId === targetWs &&
            relayScopeRef.current.threadId === targetTid &&
            nextMeta
          ) {
            setDetail((prev) => (prev ? { ...prev, meta: nextMeta } : prev));
          }
        },
        (err) => {
          if (
            mountedRef.current &&
            relayScopeRef.current.workspaceId === targetWs &&
            relayScopeRef.current.threadId === targetTid
          ) {
            onStatus(formatVortexError(err), true);
            setOverrideRollbackSeq((seq) => seq + 1);
            void refresh({ silent: true });
          }
        },
      );
    },
    [bridge, selectedIdentityKey, workspaceId, threadId, onStatus, refresh],
  );

  const handleResetIdentityOverride = useCallback(
    () => persistIdentityOverride({ model: null, reasoningEffort: null, contextWindowTokens: null }),
    [persistIdentityOverride],
  );

  const relayNativeCommandsKey = selectedIdentityKey
    ? `${workspaceId}:${threadId}:${selectedIdentityKey}`
    : "";
  const matchesPersistedDetail = Boolean(
    detail?.nativeCommands && (!selectedIdentityKey || selectedIdentityKey === persistedIdentityKey),
  );

  useEffect(() => {
    if (!bridge || !threadReady || !selectedIdentityKey || matchesPersistedDetail) {
      nativeCommandsSeqRef.current++;
      return;
    }
    const identityRef = refFromKey(selectedIdentityKey);
    if (!identityRef) return;
    const seq = ++nativeCommandsSeqRef.current;
    const requestKey = `${workspaceId}:${threadId}:${selectedIdentityKey}`;
    void bridge
      .invoke<{ nativeCommands?: PrivateNativeCommandsSnapshot }>("relay.nativeCommands", {
        workspaceId,
        threadId,
        identityRef,
      })
      .then((res) => {
        if (!mountedRef.current || seq !== nativeCommandsSeqRef.current) return;
        if (res?.nativeCommands) {
          setSwitchedNativeCommands({ key: requestKey, snapshot: res.nativeCommands });
        }
      })
      .catch(() => undefined);
    return () => {
      nativeCommandsSeqRef.current++;
    };
  }, [bridge, threadReady, workspaceId, threadId, selectedIdentityKey, matchesPersistedDetail, refreshSignal]);

  const effectiveNativeCommands = useMemo<PrivateNativeCommandsSnapshot | undefined>(() => {
    const selTarget = selectedIdentityForHooks?.targetId;
    const fetched =
      switchedNativeCommands && switchedNativeCommands.key === relayNativeCommandsKey
        ? switchedNativeCommands.snapshot
        : undefined;
    const primary = matchesPersistedDetail ? detail?.nativeCommands : fetched;
    return resolveEffectiveNativeCommands(primary, selTarget, effectiveAdapterCapabilities);
  }, [
    detail?.nativeCommands,
    effectiveAdapterCapabilities,
    matchesPersistedDetail,
    relayNativeCommandsKey,
    selectedIdentityForHooks?.targetId,
    switchedNativeCommands,
  ]);

  const relayTargetId = selectedIdentityForHooks?.targetId ?? effectiveNativeCommands?.targetId;
  const relayTuiCaps = resolveTuiCapabilities(
    relayTargetId,
    effectiveAdapterCapabilities,
    effectiveNativeCommands,
  );
  const canEnterRelayTui = Boolean(
    detail &&
      !detail.tui &&
      supportsTuiResume(relayTuiCaps),
  );

  const [composerBoxEl, setComposerBoxEl] = useState<HTMLDivElement | null>(null);
  const slash = usePrivateSlash({
    scope: "relay",
    scopeKey: `${workspaceId}:${threadId}:${selectedIdentityKey}`,
    draft,
    snapshot: effectiveNativeCommands,
    busy: previewing || relayRunning || sending || Boolean(runningCommand) || Boolean(detail?.tui),
    hasQuotesOrAttachments: quoteQueue.length > 0 || attachments.items.length > 0,
    onDraftChange: updateDraft,
    textareaRef,
    onExecuteCommand: async (rawText, mode) => {
      await handleSend(mode, rawText);
    },
    onOpenDesktop: handleOpenDesktop,
    alternativeActions: canEnterRelayTui ? { tui: () => void handleEnterTui(false) } : undefined,
    onStatus,
  });

  const handleStop = async () => {
    if (!bridge || !freshDetail || previewing || stopping) return;
    setStopping(true);
    try {
      const res = await bridge.invoke<{ stopped?: boolean }>("relay.stop", { workspaceId, threadId });
      onStatus(
        res?.stopped === false
          ? t("written.relay.stop.noRunningTurn", "「{title}」当前没有运行中的回合。", {
              title: detailRef.current?.meta.title ?? "",
            })
          : t("written.relay.stop.requested", "已请求停止当前接力回合。"),
      );
      await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  };

  const handleRenameThread = async (nextTitle: string) => {
    if (!bridge) return;
    await bridge.invoke("relay.updatePolicy", {
      workspaceId,
      threadId,
      title: nextTitle,
    });
    await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
    onStatus(t("written.relay.rename.success", "已将接力线程重命名为「{title}」。", { title: nextTitle }));
  };

  const handleChangePermissionMode = async (next: ExecutionPermissionMode) => {
    if (!bridge || !freshDetail || previewing || permissionBusy) return;
    const currentMode = resolveRelayPermissionMode(freshDetail.meta.permissionMode);
    if (next === currentMode) return;
    const targetWs = workspaceId;
    const targetTid = threadId;
    setPermissionBusy(true);
    try {
      const nextMeta = await bridge.invoke<RelayThreadMeta>("relay.updatePolicy", {
        workspaceId: targetWs,
        threadId: targetTid,
        permissionMode: next,
      });
      if (
        mountedRef.current &&
        relayScopeRef.current.workspaceId === targetWs &&
        relayScopeRef.current.threadId === targetTid
      ) {
        if (nextMeta) {
          setDetail((prev) => {
            if (!prev) return prev;
            const updated = { ...prev, meta: nextMeta };
            previews.saveRelay(updated);
            return updated;
          });
        }
        onStatus(
          t("written.relay.permission.changed", "已将执行权限切换为「{mode}」，下一次发言时生效。", {
            mode: permissionModeLabel(next),
          }),
        );
        void onRefreshCatalog();
      }
    } catch (err) {
      if (
        mountedRef.current &&
        relayScopeRef.current.workspaceId === targetWs &&
        relayScopeRef.current.threadId === targetTid
      ) {
        onStatus(formatVortexError(err), true);
        void refresh({ silent: true });
      }
    } finally {
      if (
        mountedRef.current &&
        relayScopeRef.current.workspaceId === targetWs &&
        relayScopeRef.current.threadId === targetTid
      ) {
        setPermissionBusy(false);
      }
    }
  };

  const handleToggleWorkspaceIsolation = async (next: boolean) => {
    if (!bridge || !freshDetail || previewing || isolationBusy) return;
    if (Boolean(freshDetail.meta.workspaceIsolation) === next) return;
    const targetWs = workspaceId;
    const targetTid = threadId;
    setIsolationBusy(true);
    try {
      const nextMeta = await bridge.invoke<RelayThreadMeta>("relay.updatePolicy", {
        workspaceId: targetWs,
        threadId: targetTid,
        workspaceIsolation: next,
      });
      if (
        mountedRef.current &&
        relayScopeRef.current.workspaceId === targetWs &&
        relayScopeRef.current.threadId === targetTid
      ) {
        if (nextMeta) {
          setDetail((prev) => {
            if (!prev) return prev;
            const updated = { ...prev, meta: nextMeta };
            previews.saveRelay(updated);
            return updated;
          });
        }
        onStatus(
          next
            ? t("written.relay.isolation.enabledToast", "已开启工作区隔离，下一次发言时生效。")
            : t("written.relay.isolation.disabledToast", "已关闭工作区隔离，下一次发言时生效。"),
        );
        void onRefreshCatalog();
      }
    } catch (err) {
      if (
        mountedRef.current &&
        relayScopeRef.current.workspaceId === targetWs &&
        relayScopeRef.current.threadId === targetTid
      ) {
        onStatus(formatVortexError(err), true);
        void refresh({ silent: true });
      }
    } finally {
      if (
        mountedRef.current &&
        relayScopeRef.current.workspaceId === targetWs &&
        relayScopeRef.current.threadId === targetTid
      ) {
        setIsolationBusy(false);
      }
    }
  };

  const handlePromoteQueued = useCallback(
    async (item: PendingQueueItem) => {
      if (!bridge || previewing || queueBusyKey) return;
      const seq = Number.parseInt(item.key, 10);
      if (!Number.isFinite(seq)) return;
      const targetWs = workspaceId;
      const targetTid = threadId;
      const busyToken = `promote:${item.key}`;
      setQueueBusyKey(busyToken);
      try {
        await bridge.invoke("relay.promoteQueued", {
          workspaceId: targetWs,
          threadId: targetTid,
          seq,
        });
        if (
          !mountedRef.current ||
          relayScopeRef.current.workspaceId !== targetWs ||
          relayScopeRef.current.threadId !== targetTid
        ) {
          return;
        }
        onStatus(t("written.queue.promoteDone", "已打断当前回合，正在优先发送该条消息。"));
        await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
      } catch (err) {
        if (mountedRef.current) {
          onStatus(formatVortexError(err), true);
          void refresh({ silent: true });
        }
      } finally {
        if (mountedRef.current) setQueueBusyKey((cur) => (cur === busyToken ? null : cur));
      }
    },
    [bridge, previewing, queueBusyKey, workspaceId, threadId, onStatus, refresh, onRefreshCatalog],
  );

  const handleCancelEditQueued = useCallback(
    async (item: PendingQueueItem) => {
      if (!bridge || previewing || queueBusyKey) return;
      const seq = Number.parseInt(item.key, 10);
      if (!Number.isFinite(seq)) return;
      const queuedEv = detailRef.current?.events.find(
        (ev): ev is Extract<RelayEvent, { type: "user" }> => ev.type === "user" && ev.seq === seq,
      );
      const existingAttIds = new Set(
        attachments.items
          .map((entry) => entry.attachment?.id)
          .filter((id): id is string => Boolean(id)),
      );
      const cap = checkQueueRestoreCapacity({
        currentAttachments: attachments.items.length,
        incomingAttachments: countNewIncomingAttachments(existingAttIds, queuedEv?.attachments),
        maxAttachments: attachments.maxCount,
        currentQuotes: quoteQueueRef.current.length,
        incomingQuotes: queuedEv?.quotes?.length ?? 0,
      });
      if (!cap.ok) {
        onStatus(formatQueueCapacityError(cap), true);
        return;
      }
      const targetWs = workspaceId;
      const targetTid = threadId;
      const busyToken = `cancel:${item.key}`;
      setQueueBusyKey(busyToken);
      try {
        const res = await bridge.invoke<{
          userEvent?: Extract<RelayEvent, { type: "user" }>;
        }>("relay.cancelQueued", {
          workspaceId: targetWs,
          threadId: targetTid,
          seq,
        });
        if (
          !mountedRef.current ||
          relayScopeRef.current.workspaceId !== targetWs ||
          relayScopeRef.current.threadId !== targetTid
        ) {
          return;
        }
        const cancelled = res?.userEvent;
        const restoredText = cancelled?.xQuoteOnly || cancelled?.xAttachmentOnly
          ? ""
          : (cancelled?.text ?? item.text);
        const mergedText = mergeRestoredDraftText(draftRef.current, restoredText);
        if (mergedText !== draftRef.current) updateDraft(mergedText);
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
          const neededAtts = countNewIncomingAttachments(
            new Set(attachments.items.map((e) => e.attachment?.id).filter((id): id is string => Boolean(id))),
            cancelled.attachments,
          );
          const addedAtts = attachments.restoreAttachments(cancelled.attachments);
          if (addedAtts < neededAtts) {
            partialWarn = formatQueueCapacityError({
              ok: false,
              reason: "attachments",
              remaining: Math.max(0, attachments.maxCount - attachments.items.length),
              needed: neededAtts,
              max: attachments.maxCount,
            });
          }
        }
        const curMeta = detailRef.current?.meta;
        const isCurrentlyRunning =
          curMeta?.status === "active" || Boolean(curMeta?.activeTurnId);
        const targetRef = cancelled?.targetIdentityRef ?? curMeta?.currentIdentityRef;
        const targetIdentityKey = encodeSecretaryIdentityKey(targetRef);
        const restoredOverride = normalizeRelayOverride(cancelled?.queued?.override);
        if (!isCurrentlyRunning && targetIdentityKey) {
          handleSelectIdentity(targetIdentityKey);
          if (restoredOverride && targetRef) {
            const held = { identityRef: targetRef, identityKey: targetIdentityKey, override: restoredOverride };
            restoredSendDraftRef.current = held;
            setRestoredSendDraft(held);
            setOverrideRollbackSeq((n) => n + 1);
          }
        } else if (isCurrentlyRunning && targetRef && targetIdentityKey) {
          const held = {
            identityRef: targetRef,
            identityKey: targetIdentityKey,
            ...(restoredOverride ? { override: restoredOverride } : {}),
          };
          restoredSendDraftRef.current = held;
          setRestoredSendDraft(held);
          setOverrideRollbackSeq((n) => n + 1);
        }
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          const end = el.value.length;
          el.setSelectionRange(end, end);
        });
        onStatus(
          partialWarn || t("written.queue.cancelRestored", "已撤回排队消息并回填至输入框。"),
          Boolean(partialWarn),
        );
        await Promise.all([refresh({ silent: true }), onRefreshCatalog()]);
      } catch (err) {
        if (mountedRef.current) {
          onStatus(formatVortexError(err), true);
          void refresh({ silent: true });
        }
      } finally {
        if (mountedRef.current) setQueueBusyKey((cur) => (cur === busyToken ? null : cur));
      }
    },
    [bridge, previewing, queueBusyKey, workspaceId, threadId, updateDraft, updateQuoteQueue, attachments, onStatus, refresh, onRefreshCatalog],
  );

  const handleDeleteThread = async () => {
    if (!bridge || deleting) return;
    setDeleting(true);
    try {
      await bridge.invoke("relay.delete", { workspaceId, threadId });
      setConfirmDelete(false);
      onStatus(t("written.relay.delete.success", "已删除该多身份接力线程。"));
      await onRefreshCatalog();
      onDeleted();
    } catch (err) {
      const msg = formatWrittenError(err);
      toast.push({
        tone: "error",
        text: msg,
        durationMs: 6500,
        action: {
          label: t("written.relay.subagent.viewInLibrary", "前往工作区查看"),
          onClick: () => {
            setConfirmDelete(false);
            onOpenWorkspace(workspaceId, "branches");
          },
        },
      });
      onStatus(msg, true);
      await Promise.all([refresh({ silent: true }), onRefreshCatalog()]).catch(() => undefined);
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  };

  const participantItems = useMemo(() => {
    if (!detail) return [];
    const keys = Object.keys(detail.meta.participantSessions ?? {});
    return keys.map((key) => {
      const info = identityByKey.get(key);
      const sess = detail.meta.participantSessions[key];
      return {
        key,
        name: info?.name ?? key.replace(/^(identity|harness):/, ""),
        avatar: info?.avatar,
        targetId: info?.targetId ?? sess?.targetId,
      };
    });
  }, [detail, identityByKey]);

  if (!detail) {
    return (
      <div className="written-empty-center">
        <EmptyState
          center
          title={
            loading
              ? t("written.relay.loadingTitle", "正在加载多身份接力线程…")
              : t("written.relay.loadErrorTitle", "无法打开接力线程")
          }
          text={loadError || t("written.relay.loadingText", "正在读取工作区统一接力账本与参与者上下文游标。")}
          actions={
            !loading ? (
              <Button size="small" onClick={() => void refresh({ silent: false })}>
                {t("written.relay.retry", "重试")}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const { meta, events, subagents } = detail;
  const tuiStatus = detail.tui;
  const lastReceipt = shouldShowCommandReceipt(meta.lastCommandReceipt, dismissedReceiptId)
    ? meta.lastCommandReceipt ?? null
    : null;
  const isRunning = meta.status === "active" || Boolean(meta.activeTurnId);
  const summarizingFrom = detail.summarizingFrom?.trim() || "";
  const activity = resolveRelayActivityState({ isRunning, summarizingFrom, handoffPending, runningCommand });
  const isStoppable = activity.isStoppable;
  const selectedIdentity = selectedIdentityKey ? identityByKey.get(selectedIdentityKey) : undefined;
  const persistedIdentity = persistedIdentityKey ? identityByKey.get(persistedIdentityKey) : undefined;
  const activeIdentityName = selectedIdentity?.name || "AI";
  const selectedIdentityOverride =
    restoredSendDraft && restoredSendDraft.identityKey === selectedIdentityKey && restoredSendDraft.override
      ? restoredSendDraft.override
      : selectedIdentityKey
        ? meta.identityOverrides?.[selectedIdentityKey]
        : undefined;
  const persistedIdentityOverride = persistedIdentityKey
    ? meta.identityOverrides?.[persistedIdentityKey]
    : undefined;
  const headerTelemetry = resolveRelayHeaderTelemetry({
    isActiveTurn: isRunning || Boolean(tuiStatus),
    activeMetrics: detail.activeMetrics,
    persistedIdentityKey: persistedIdentityKey || undefined,
    persistedIdentity,
    persistedOverride: persistedIdentityOverride,
    selectedIdentityKey: selectedIdentityKey || undefined,
    selectedIdentity,
    selectedOverride: selectedIdentityOverride,
  });
  const selectedParticipant = selectedIdentityKey
    ? meta.participantSessions?.[selectedIdentityKey]
    : undefined;

  const renderedSubagentIds = new Set<string>();
  let lastDay = "";
  const summarizingBarText = summarizingFrom
    ? formatSummarizingHint(summarizingFrom)
    : runningCommand
      ? formatRunningCommandLabel(runningCommand)
      : "";
  const effectiveLiveTurn: SessionLiveTurn | null =
    liveTurn ??
    (isRunning && !summarizingFrom && !sending
      ? { messageId: meta.activeTurnId ?? "pending", role: "assistant", parts: [], status: "running" }
      : null);

  const queuedTurns = detail.queuedTurns ?? [];
  const queuedPosBySeq = new Map<number, number>();
  for (const q of queuedTurns) queuedPosBySeq.set(q.seq, q.position);
  const pendingQueueItems: PendingQueueItem[] = queuedTurns.map((q) => ({
    key: String(q.seq),
    position: q.position,
    text: q.text,
    canInterrupt: q.canInterrupt,
  }));
  const activeUserSeq = (() => {
    if (!isRunning) return null;
    const liveAnchor = (effectiveLiveTurn as { anchorSeq?: number } | null)?.anchorSeq;
    if (typeof liveAnchor === "number" && !queuedPosBySeq.has(liveAnchor)) return liveAnchor;
    const completedSeq = meta.lastCompletedSeq ?? 0;
    for (let i = visibleEvents.length - 1; i >= 0; i -= 1) {
      const ev = visibleEvents[i];
      if (ev.type === "user" && !queuedPosBySeq.has(ev.seq) && ev.seq > completedSeq) {
        return ev.seq;
      }
    }
    return null;
  })();

  const threadPermissionMode = resolveRelayPermissionMode(meta.permissionMode);
  const permissionOptions = buildRelayPermissionOptions();
  const hasQueuedTurns = Boolean(meta.queuedUserSeqs?.length || queuedTurns.length);
  const permissionDisabledReason = tuiStatus
    ? t("written.relay.permission.disabledTui", "TUI 接管中不可切换执行权限，请先退出 TUI")
    : isRunning || Boolean(runningCommand) || hasQueuedTurns || sending || stopping
      ? t("written.relay.permission.disabledRunning", "运行中不可切换执行权限，请先停止当前回合")
      : permissionBusy
        ? t("written.relay.permission.switching", "正在切换执行权限…")
        : "";
  const permissionDisabled = previewing || Boolean(permissionDisabledReason);
  const isolationEnabled = Boolean(meta.workspaceIsolation);
  const isolationDisabledReason = tuiStatus
    ? t("written.relay.isolation.disabledTui", "TUI 接管中不可切换工作区隔离，请先退出 TUI")
    : isRunning || Boolean(runningCommand) || hasQueuedTurns || sending || stopping
      ? t("written.relay.isolation.disabledRunning", "运行或排队中不可切换工作区隔离，请先停止当前回合")
      : isolationBusy
        ? t("written.relay.isolation.switching", "正在更新工作区隔离…")
        : "";
  const isolationDisabled = previewing || Boolean(isolationDisabledReason);
  const permissionSelectTitle =
    permissionDisabledReason ||
    t("written.relay.permission.titleIdle", "执行权限：{mode}（切换后将在下一次发言时生效）", {
      mode: permissionModeLabel(threadPermissionMode),
    });

  const permissionMenuItems: ActionMenuItem[] = EXECUTION_PERMISSION_MODES.map((modeValue, index) => ({
    id: `permission-${modeValue}`,
    label: `${t("written.relay.permission.morePrefix", "执行权限：")}${permissionModeLabel(modeValue)}`,
    description: permissionDisabledReason || undefined,
    checked: threadPermissionMode === modeValue,
    disabled: permissionDisabled,
    separatorBefore: index === 0,
    onSelect: () => void handleChangePermissionMode(modeValue),
  }));

  const relayMoreItems: ActionMenuItem[] = [
    {
      id: "enter-tui",
      label: t("written.sec.more.tui", "原生 TUI"),
      icon: <Icon name="terminal" />,
      disabled: tuiBusy !== null,
      hidden: !canEnterRelayTui,
      onSelect: () => void handleEnterTui(false),
    },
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
    ...permissionMenuItems,
    {
      id: "workspace-isolation",
      label: t("written.relay.isolation.menuLabel", "工作区隔离"),
      description:
        isolationDisabledReason ||
        t("written.relay.isolation.menuDesc", "套用当前工作区的安全策略，下一次发言时生效"),
      checked: isolationEnabled,
      disabled: isolationDisabled,
      separatorBefore: true,
      onSelect: () => void handleToggleWorkspaceIsolation(!isolationEnabled),
    },
    {
      id: "refresh",
      label: t("written.relay.more.refresh", "刷新线程"),
      icon: <Icon name="refresh" />,
      separatorBefore: true,
      onSelect: () => void Promise.all([refresh({ silent: false }), onRefreshCatalog({ includeQuota: true })]),
    },
    {
      id: "delete",
      label: t("written.relay.more.delete", "删除该接力线程"),
      icon: <Icon name="trash" />,
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        setConfirmDelete(true);
      },
    },
  ];

  return (
    <div className="written-workspace relay-workspace">
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        title={meta.title}
        actions={
          previewing ? undefined : tuiStatus ? (
            <Button
              size="small"
              variant="primary"
              busy={tuiBusy === "exit"}
              disabled={tuiBusy !== null}
              onClick={() => void handleExitTui()}
            >
              {tuiBusy === "exit"
                ? t("written.tui.exiting", "正在退出 TUI…")
                : t("written.tui.returnToChat", "返回对话视图（退出 TUI）")}
            </Button>
          ) : (
            <>
              <Button
                size="small"
                variant={rightPreview?.kind === "files" ? "primary" : "quiet"}
                data-action="relay-files-drawer"
                title={t("written.relay.header.filesTitle", "展开或收起工作区文件抽屉")}
                onClick={handleToggleFilesDrawer}
              >
                <Icon name="folder" />
                <span>{t("written.relay.header.files", "文件")}</span>
              </Button>
              <Button size="small" variant="quiet" onClick={() => setRenameOpen(true)}>
                <Icon name="edit" />
                <span>{t("written.relay.header.rename", "重命名")}</span>
              </Button>
              <ActionMenu
                ariaLabel={t("written.relay.moreActions", "更多接力操作")}
                items={relayMoreItems}
              />
            </>
          )
        }
        meta={
          tuiStatus ? (
            <>
              <span className="written-tui-pill">
                <span className="written-tui-dot" aria-hidden="true" />
                {t("written.relay.header.tuiActive", "TUI 接管中")}
              </span>
              <MemberTelemetryChip
                metrics={headerTelemetry.metrics}
                activeIdentity={headerTelemetry.activeIdentity}
                overrideModel={headerTelemetry.overrideModel}
                overrideEffort={headerTelemetry.overrideEffort}
                variant="header"
              />
            </>
          ) : (
            <>
              <button
                type="button"
                className="relay-workspace-pill"
                title={t("written.relay.header.openWorkspaceTitle", "打开工作区「{name}」", {
                  name: detail.workspaceName ?? workspaceId,
                })}
                onClick={() => onOpenWorkspace(workspaceId)}
              >
                <Icon name="branch" className="icon relay-chip-icon" />
                <span>{detail.workspaceName ?? workspaceId}</span>
              </button>
              {participantItems.length > 0 && (
                <span
                  className="relay-participants"
                  title={t("written.relay.header.participantsTitle", "参与身份：{names}", {
                    names: participantItems.map((p) => p.name).join("、"),
                  })}
                >
                  {participantItems.slice(0, 4).map((p) => (
                    <AvatarBadge key={p.key} src={p.avatar} name={p.name} size="xs" tone="gold" />
                  ))}
                  {participantItems.length > 4 && (
                    <span className="relay-participants-more">+{participantItems.length - 4}</span>
                  )}
                </span>
              )}
              <StatusBadge tone={activity.badgeTone}>{activity.badgeLabel}</StatusBadge>
              <MemberTelemetryChip
                metrics={headerTelemetry.metrics}
                activeIdentity={headerTelemetry.activeIdentity}
                overrideModel={headerTelemetry.overrideModel}
                overrideEffort={headerTelemetry.overrideEffort}
                variant="header"
              />
              <span
                className={`relay-permission-select-wrap${permissionDisabled ? " is-disabled" : ""}`}
                title={permissionSelectTitle}
              >
                <Select
                  size="small"
                  align="end"
                  ariaLabel={t("written.relay.permission.aria", "线程执行权限")}
                  className="relay-permission-select"
                  options={permissionOptions}
                  value={threadPermissionMode}
                  disabled={permissionDisabled}
                  onChange={(next) => {
                    if (isExecutionPermissionMode(next)) void handleChangePermissionMode(next);
                  }}
                />
              </span>
              <button
                type="button"
                className={`relay-isolation-meta-btn${isolationEnabled ? " is-on" : ""}`}
                aria-pressed={isolationEnabled}
                disabled={isolationDisabled}
                data-action="relay-toggle-isolation"
                title={
                  isolationDisabledReason ||
                  (isolationEnabled
                    ? t("written.relay.isolation.pillTitleOn", "工作区隔离已开启：已套用工作区策略，点击关闭")
                    : t("written.relay.isolation.pillTitleOff", "默认不隔离：点击开启工作区隔离"))
                }
                onClick={() => void handleToggleWorkspaceIsolation(!isolationEnabled)}
              >
                <span className="relay-isolation-dot" aria-hidden="true" />
                <span>
                  {isolationEnabled
                    ? t("written.relay.isolation.pillOn", "工作区隔离")
                    : t("written.relay.isolation.pillOff", "未隔离")}
                </span>
              </button>
            </>
          )
        }
      />

      {tuiStatus ? (
        <div className="written-inline-tui-host">
          {tuiStatus.terminalId ? (
            <EmbeddedTerminalView
              terminalId={tuiStatus.terminalId}
              title={`${meta.title} · ${t("written.relay.header.nativeTui", "原生 TUI")}`}
              subtitle={
                tuiStatus.mode === "attach"
                  ? t("written.relay.tui.attachMode", "活连接附着")
                  : t("written.relay.tui.takeoverMode", "无损会话接管")
              }
              visible={visible}
              onExit={() => void Promise.all([refresh({ silent: true }), onRefreshCatalog()])}
              onError={(msg) => onStatus(msg, true)}
            />
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                title={t("written.relay.tui.enteringTitle", "正在切入原生 TUI…")}
                text={t("written.relay.tui.enteringText", "正在准备多身份接力隔离终端会话。")}
              />
            </div>
          )}
        </div>
      ) : (
        <div ref={previewSplitRef} className="written-preview-split" inert={previewing} aria-busy={previewing || undefined}>
          <div className="written-preview-split-main">
          {lastReceipt && (
            <div
              className={`relay-command-receipt${lastReceipt.status === "error" ? " is-error" : ""}`}
              role={lastReceipt.status === "error" ? "alert" : "status"}
              data-receipt-id={lastReceipt.id}
            >
              <div className="relay-command-receipt-main">
                <span className="relay-command-receipt-badge">
                  {lastReceipt.kind === "handoff"
                    ? t("written.relay.receipt.handoffBadge", "会话换代")
                    : t("written.relay.receipt.commandBadge", "命令回执")}
                </span>
                <code className="relay-command-receipt-cmd">
                  {lastReceipt.command.startsWith("/") ? lastReceipt.command : `/${lastReceipt.command}`}
                </code>
                <span className="relay-command-receipt-text sp-selectable">
                  {localizePrivateCommandNotice(lastReceipt.notice) ||
                    lastReceipt.text ||
                    (lastReceipt.status === "ok"
                      ? t("written.relay.receipt.done", "执行完成。")
                      : t("written.relay.receipt.failed", "执行失败。"))}
                </span>
              </div>
              <Button
                size="small"
                variant="quiet"
                onClick={() => setDismissedReceiptId(lastReceipt.id)}
              >
                {t("written.relay.receipt.dismiss", "收起")}
              </Button>
            </div>
          )}

          <div className="cs-stage">
        <div
          ref={scrollRef}
          className="written-messages-scroll paper-scroll-body"
          id="relay-scroll"
          onScroll={scrollAnchor.handleScroll}
        >
        <TranscriptStream
          id="relay-messages"
          ariaLabel={t("written.relay.streamAria", "多身份接力对话流")}
          className="written-transcript relay-transcript"
        >
          {visibleEvents.length === 0 && subagents.length === 0 && !effectiveLiveTurn ? (
            <div className="relay-welcome">
              <EmptyState
                center
                title={t("written.relay.welcome.title", "工作区多身份接力工作台")}
                text={t(
                  "written.relay.welcome.text",
                  "在同一对话流中随时切换不同 AI 身份或原生引擎：同身份连发自动复用原生会话与缓存，跨身份切换自动通过统一检查点与增量原文衔接上下文，也可随时输入 /handoff [焦点] 生成交接检查点并开启纯净新会话。",
                )}
              />
            </div>
          ) : (
            (() => {
              const allPersistedEntries = visibleEvents.map((ev) => ({
                seq: ev.seq,
                id: ev.type === "user" && ev.messageId ? ev.messageId : undefined,
              }));
              const liveInsertIndex = resolveSequencedLiveTurnIndex(
                renderedEvents,
                effectiveLiveTurn,
                (ev) => ({
                  maxSeq: ev.seq,
                  anchorSeq:
                    ev.type === "assistant" || ev.type === "handoff"
                      ? (ev as { anchorSeq?: number }).anchorSeq
                      : undefined,
                  ids: ev.type === "user" && ev.messageId ? [ev.messageId] : undefined,
                }),
                {
                  allPersistedEntries,
                  hasMore: Boolean(
                    (events.length > 0 && events[0]!.seq > 1) ||
                      renderedEvents.length < orderedEvents.length,
                  ),
                  submitting: sending,
                  hasActiveRun: isRunning,
                },
              );
              const liveHost = effectiveLiveTurn && liveInsertIndex >= 0 ? (
                <div
                  key="live-turn"
                  className="written-sec-stream-host"
                  id="relay-stream-box"
                  data-live-turn-anchored="true"
                >
                  <SessionTranscriptView
                    key={`relay-live:${threadId}`}
                    mode="chat"
                    messages={[]}
                    liveTurn={effectiveLiveTurn}
                    liveAvatar={
                      <AvatarBadge
                        src={selectedIdentity?.avatar}
                        name={activeIdentityName}
                        size="m"
                        tone="gold"
                        className="spt-avatar"
                      />
                    }
                    roleLabels={{ assistant: activeIdentityName }}
                    onOpenDesktop={
                      (effectiveNativeCommands?.openDesktop ??
                        (relayTargetId
                          ? Boolean(
                              deriveCatalog?.adapterCapabilities?.[relayTargetId]?.openDesktop ||
                                effectiveAdapterCapabilities?.[relayTargetId]?.openDesktop,
                            )
                          : false))
                        ? async () => {
                            try {
                              await handleOpenDesktop();
                            } catch (err) {
                              onStatus(formatVortexError(err), true);
                            }
                          }
                        : undefined
                    }
                    onInterrupt={isRunning && !previewing ? handleStop : undefined}
                  />
                </div>
              ) : null;
              const rows: ReactNode[] = [];
              let liveInserted = false;
              for (let idx = 0; idx < renderedEvents.length; idx += 1) {
                if (liveHost && !liveInserted && idx === liveInsertIndex) {
                  rows.push(liveHost);
                  liveInserted = true;
                }
                const ev = renderedEvents[idx];
                const day = formatDay(ev.ts);
                const showDay = Boolean(day && day !== lastDay);
                if (day) lastDay = day;

                if (ev.type === "user") {
                  const msgId = `seq:${ev.seq}`;
                  const meLabel = t("written.relay.me", "我");
                  const isRowActive = activeUserSeq === ev.seq;
                  const rowQueuePos = !isRowActive ? queuedPosBySeq.get(ev.seq) : undefined;
                  rows.push(
                    <TranscriptMessage
                      key={ev.seq}
                      role="user"
                      day={showDay ? day : undefined}
                      dataMsgId={msgId}
                      quoteFlashed={quoteFlashedId === msgId}
                      actionsOpen={openActionsMsgId === msgId}
                      author={meLabel}
                      meta={
                        <>
                          {isRowActive ? (
                            <StatusBadge tone="working" plain>
                              {t("written.queue.replyingBadge", "正在回复")}
                            </StatusBadge>
                          ) : rowQueuePos ? (
                            <StatusBadge tone="waiting" plain>
                              {t("written.queue.positionBadge", "排队中 #{n}", { n: rowQueuePos })}
                            </StatusBadge>
                          ) : null}
                          <time className="spt-time" dateTime={ev.ts}>
                            {formatTime(ev.ts)}
                          </time>
                        </>
                      }
                      beforeBody={
                        ev.quotes?.length ? (
                          <TranscriptQuoteList quotes={ev.quotes} onJump={jumpToQuote} />
                        ) : undefined
                      }
                      actions={
                        <MessageActionsBar
                          source={{
                            author: meLabel,
                            originLabel: t("written.relay.originLabel", "接力「{title}」", { title: meta.title }),
                            seq: ev.seq,
                            text: ev.text,
                            quotes: ev.quotes,
                            quoteOnly: ev.xQuoteOnly,
                          }}
                          rawText={ev.text}
                          forwardTargets={forwardTargets}
                          canReply={!previewing}
                          onReply={() =>
                            handleAddQuote(
                              {
                                messageId: msgId,
                                seq: ev.seq,
                                author: meLabel,
                                excerpt: ev.text,
                                whole: true,
                              },
                              false,
                            )
                          }
                          onForwardOpenChange={(open) => handleForwardOpenChange(msgId, open)}
                          onForwarded={() => void onRefreshCatalog()}
                          onStatus={onStatus}
                        />
                      }
                    >
                      {!(ev.xQuoteOnly && ev.quotes?.length) && !(ev.xAttachmentOnly && ev.attachments?.length) && (
                        <MarkdownContent
                          text={ev.text}
                          variant="chat"
                          className="spt-text"
                          onFileLink={handleOpenFileLink}
                          onExternalLink={handleOpenExternalLink}
                        />
                      )}
                      {ev.attachments && ev.attachments.length > 0 && (
                        <ScopedAttachmentGallery
                          scope={attachmentScope}
                          attachments={ev.attachments}
                          onOpenLightbox={handleOpenLightbox}
                        />
                      )}
                    </TranscriptMessage>,
                  );
                  continue;
                }

                if (ev.type === "handoff") {
                  const handoffKind = classifyHandoffEvent(ev);
                  if (handoffKind === "checkpoint" && ev.summary) {
                    const throughSeq = ev.throughSeq ?? ev.seq;
                    const cardTitle = formatCheckpointCardTitle(ev);
                    const focusText = formatCheckpointFocus(ev.focus);
                    const anchorText = formatCheckpointAnchor(throughSeq);
                    const syncText = formatSyncModeBrief(ev.syncMode, ev.syncedDeltaCount);
                    const fullSummaryTitle = focusText ? `${cardTitle} · ${focusText}` : cardTitle;
                    rows.push(
                      <Fragment key={ev.seq}>
                        {showDay && (
                          <div className="spt-day">
                            <span className="spt-day-label">{day}</span>
                          </div>
                        )}
                        <details
                          className="relay-seed-card is-checkpoint"
                          data-checkpoint-source={ev.source ?? "handoff"}
                          data-scroll-anchor={`seq:${ev.seq}`}
                        >
                          <summary className="relay-seed-summary">
                            <span className="relay-seed-main">
                              <Icon name="branch" className="icon relay-checkpoint-icon" />
                              <span className="relay-seed-title" title={fullSummaryTitle}>
                                {cardTitle}
                                {focusText && <span className="relay-checkpoint-focus-inline"> · {focusText}</span>}
                              </span>
                            </span>
                            <span className="relay-seed-meta">
                              {syncText && <span className="relay-checkpoint-sync">{syncText}</span>}
                              <span className="relay-checkpoint-anchor">{anchorText}</span>
                              <time className="relay-checkpoint-time" dateTime={ev.ts}>
                                {formatTime(ev.ts)}
                              </time>
                            </span>
                            <Icon name="chevron-down" className="icon relay-chevron relay-seed-chevron" />
                          </summary>
                          <div className="relay-seed-body relay-checkpoint-body sp-selectable">
                            {focusText && <div className="relay-checkpoint-focus-full">{focusText}</div>}
                            <MarkdownContent
                              text={ev.summary}
                              variant="chat"
                              className="spt-text relay-md relay-checkpoint-md"
                              onFileLink={handleOpenFileLink}
                              onExternalLink={handleOpenExternalLink}
                            />
                          </div>
                        </details>
                      </Fragment>,
                    );
                    continue;
                  }

                  if (handoffKind === "seed") {
                    rows.push(
                      <Fragment key={ev.seq}>
                        {showDay && (
                          <div className="spt-day">
                            <span className="spt-day-label">{day}</span>
                          </div>
                        )}
                        <details className="relay-seed-card" data-scroll-anchor={`seq:${ev.seq}`}>
                          <summary className="relay-seed-summary">
                            <span className="relay-seed-title">
                              {meta.sourceEchoKey
                                ? t("written.relay.seed.titleEcho", "已预载历史上下文（来自历史会话）")
                                : t("written.relay.seed.title", "已预载历史上下文")}
                            </span>
                            <span className="relay-seed-meta">
                              {t("written.relay.seed.expandHint", "{time} · 点击展开原文", {
                                time: formatTime(ev.ts),
                              })}
                            </span>
                          </summary>
                          <div className="relay-seed-body sp-selectable">{ev.note}</div>
                        </details>
                      </Fragment>,
                    );
                    continue;
                  }

                  rows.push(
                    <Fragment key={ev.seq}>
                      {showDay && (
                        <div className="spt-day">
                          <span className="spt-day-label">{day}</span>
                        </div>
                      )}
                      <div className="relay-handoff-divider" role="separator" data-scroll-anchor={`seq:${ev.seq}`}>
                        <span className="relay-handoff-pill">{formatHandoffDividerText(ev)}</span>
                      </div>
                    </Fragment>,
                  );
                  continue;
                }

                if (ev.type === "subagent-start" || ev.type === "subagent-done") {
                  if (renderedSubagentIds.has(ev.subagentId)) continue;
                  renderedSubagentIds.add(ev.subagentId);
                  const resolvedSub = resolveHistoricalSubagentRun(
                    ev.subagentId,
                    subagentMap,
                    events,
                    workspaceId,
                    threadId,
                  );
                  if (!resolvedSub) continue;
                  rows.push(
                    <Fragment key={`sub:${ev.subagentId}`}>
                      {showDay && (
                        <div className="spt-day">
                          <span className="spt-day-label">{day}</span>
                        </div>
                      )}
                      <RelaySubagentCard
                        subagent={resolvedSub}
                        identities={identities}
                        onOpenWorkspaceBranches={(wsId) => onOpenWorkspace(wsId, "branches")}
                        onFileLink={handleOpenFileLink}
                        onExternalLink={handleOpenExternalLink}
                      />
                    </Fragment>,
                  );
                  continue;
                }

                if (ev.type === "error") {
                  rows.push(
                    <Fragment key={ev.seq}>
                      {showDay && (
                        <div className="spt-day">
                          <span className="spt-day-label">{day}</span>
                        </div>
                      )}
                      <div className="relay-error-row" data-scroll-anchor={`seq:${ev.seq}`}>
                        <Notice tone="error" text={ev.message} />
                      </div>
                    </Fragment>,
                  );
                  continue;
                }

                if (ev.type !== "assistant") continue;
                const msgId = `seq:${ev.seq}`;
                const key = encodeSecretaryIdentityKey(ev.identityRef);
                const info = identityByKey.get(key);
                const suppressSyncChip = shouldSuppressAssistantSyncChip(renderedEvents, idx);
                const syncChip = suppressSyncChip ? "" : formatSyncModeBrief(ev.syncMode, ev.syncedDeltaCount);
                rows.push(
                  <TranscriptMessage
                    key={ev.seq}
                    role="assistant"
                    day={showDay ? day : undefined}
                    dataMsgId={msgId}
                    quoteFlashed={quoteFlashedId === msgId}
                    actionsOpen={openActionsMsgId === msgId}
                    avatar={
                      <AvatarBadge
                        src={info?.avatar}
                        name={ev.displayName}
                        size="m"
                        tone="gold"
                        className="spt-avatar"
                      />
                    }
                    author={ev.displayName}
                    bylineClassName="relay-byline"
                    bubbleClassName="relay-assistant-bubble"
                    meta={
                      <>
                        {ev.targetId && (
                          <span className="relay-meta-chip" title={ev.targetId}>
                            {targetLabel(ev.targetId)}
                          </span>
                        )}
                        {ev.model && <span className="relay-meta-chip">{ev.model}</span>}
                        {syncChip && <span className="relay-sync-chip">{syncChip}</span>}
                        <time className="spt-time" dateTime={ev.ts}>
                          {formatTime(ev.ts)}
                        </time>
                      </>
                    }
                    actions={
                      <MessageActionsBar
                        source={{
                          author: ev.displayName,
                          originLabel: t("written.relay.originLabel", "接力「{title}」", { title: meta.title }),
                          seq: ev.seq,
                          text: ev.text,
                        }}
                        rawText={ev.text}
                        forwardTargets={forwardTargets}
                        canReply={!previewing}
                        onReply={() =>
                          handleAddQuote(
                            {
                              messageId: msgId,
                              seq: ev.seq,
                              author: ev.displayName,
                              excerpt: ev.text,
                              whole: true,
                            },
                            false,
                          )
                        }
                        onForwardOpenChange={(open) => handleForwardOpenChange(msgId, open)}
                        onForwarded={() => void onRefreshCatalog()}
                        onStatus={onStatus}
                      />
                    }
                    beforeBody={
                      ev.thinking ? (
                        <details className="relay-thinking">
                          <summary>{t("written.relay.thinking", "思考过程")}</summary>
                          <div className="relay-thinking-body">{ev.thinking}</div>
                        </details>
                      ) : undefined
                    }
                    afterBody={
                      (ev.tools && ev.tools.length > 0) ||
                      (ev.changedFiles && ev.changedFiles.length > 0) ? (
                        <>
                          {ev.tools && ev.tools.length > 0 && (
                            <div className="relay-tools-strip">
                              {ev.tools.map((tool, toolIdx) => (
                                <span key={`${tool.callId ?? tool.name}-${toolIdx}`} className="relay-meta-chip">
                                  {tool.name}
                                  {tool.title ? ` · ${tool.title}` : ""}
                                </span>
                              ))}
                            </div>
                          )}
                          {ev.changedFiles && ev.changedFiles.length > 0 && (
                            <div className="relay-files-list">
                              {ev.changedFiles.map((file) => (
                                <code key={file} className="relay-file-chip">
                                  {file}
                                </code>
                              ))}
                            </div>
                          )}
                        </>
                      ) : undefined
                    }
                  >
                    <MarkdownContent
                      text={ev.text}
                      variant="chat"
                      className="spt-text relay-md"
                      onFileLink={handleOpenFileLink}
                      onExternalLink={handleOpenExternalLink}
                    />
                  </TranscriptMessage>,
                );
              }
              if (liveHost && !liveInserted) {
                rows.push(liveHost);
              }
              return rows;
            })()
          )}

          {subagents
            .filter((sub) => Boolean(sub && typeof sub.id === "string" && sub.id && !renderedSubagentIds.has(sub.id)))
            .map((sub) => (
              <RelaySubagentCard
                key={`sub-tail:${sub.id}`}
                subagent={sub}
                identities={identities}
                onOpenWorkspaceBranches={(wsId) => onOpenWorkspace(wsId, "branches")}
                onFileLink={handleOpenFileLink}
                onExternalLink={handleOpenExternalLink}
              />
            ))}
        </TranscriptStream>

        <SelectionQuoteBar
          containerRef={scrollRef}
          disabled={previewing}
          resolveMessage={resolveSelectionMessage}
          onQuote={(q) => handleAddQuote(q, true)}
          onStatus={onStatus}
        />

        {detail.tuiHistory && detail.tuiHistory.messages.length > 0 && (
          <TuiHistoryCard history={detail.tuiHistory} assistantLabel={activeIdentityName} />
        )}

        {summarizingBarText && (Boolean(runningCommand) || !liveTurn) && (
          <div
            className="relay-summarizing-bar"
            role="status"
            aria-live="polite"
            data-running-command={runningCommand ?? undefined}
          >
            {runningCommand ? (
              <span className="written-slash-spinner" aria-hidden="true" />
            ) : (
              <span className="relay-summarizing-dot" aria-hidden="true" />
            )}
            <span className="relay-summarizing-text">{summarizingBarText}</span>
          </div>
        )}
        </div>
        <ScrollToBottomButton
          visible={scrollAnchor.showButton}
          unreadCount={scrollAnchor.unreadCount}
          onClick={() => scrollAnchor.scrollToBottom({ behavior: "smooth" })}
        />
      </div>

      {freshDetail && <AskUserTray scope={`relay:${workspaceId}:${threadId}`} onStatus={onStatus} />}

      <div className="written-composer-wrap relay-composer-wrap">
        <div className="relay-composer-controls">
          <RelayOverrideBar
            key={`${workspaceId}:${threadId}:${selectedIdentityKey}:${overrideRollbackSeq}`}
            leading={
              <div className="relay-identity-picker">
                <IdentitySelect
                  size="small"
                  label={t("written.relay.composer.pickerLabel", "下一轮执笔身份")}
                  options={richIdentityOptions}
                  value={selectedIdentityKey}
                  placeholder={t("written.relay.composer.pickerPlaceholder", "选择下一轮执笔身份…")}
                  disabled={previewing || isRunning || Boolean(runningCommand)}
                  emptyAction={makeEmptyScanAction(
                    makeInteractiveScanHandler(
                      openScanHarness,
                      handleSelectIdentity,
                      (msg) => onStatus(msg, true),
                    ),
                  )}
                  onChange={handleSelectIdentity}
                  footerAction={{
                    label: t("written.relay.composer.quickDerive", "+ 快速派生身份"),
                    onClick: () =>
                      openQuickDerive((created) => {
                        const nextKey = resolveQuickDeriveInteractiveKey(created, effectiveAdapterCapabilities);
                        if (!nextKey) {
                          onStatus(
                            t(
                              "written.relay.composer.quickDeriveDispatchOnly",
                              "刚派生的身份属于「仅群聊派发」桌面适配器，不支持用于接力；身份已创建但未换绑。",
                            ),
                            true,
                          );
                          return;
                        }
                        handleSelectIdentity(nextKey);
                      }),
                  }}
                />
              </div>
            }
            identity={selectedIdentity}
            gateway={selectedGateway}
            capabilities={selectedCapabilities}
            override={selectedIdentityOverride}
            participant={selectedParticipant}
            disabled={previewing || isRunning || Boolean(runningCommand)}
            onPatch={persistIdentityOverride}
            onReset={handleResetIdentityOverride}
            beforeSendRef={overrideBeforeSendRef}
          />
        </div>

        {pendingQueueItems.length > 0 && (
          <PendingQueueTray
            items={pendingQueueItems}
            busyKey={queueBusyKey}
            disabled={previewing || sending}
            onPromote={(item) => void handlePromoteQueued(item)}
            onCancelEdit={(item) => void handleCancelEditQueued(item)}
          />
        )}

        {restoredSendDraft && restoredSendDraft.identityKey !== selectedIdentityKey && (
          <div className="relay-restored-target-banner" role="status">
            <span>
              {t("written.relay.queue.restoredTargetBanner", "撤回草稿将发往：{name}", {
                name:
                  identityByKey.get(restoredSendDraft.identityKey)?.name ||
                  restoredSendDraft.identityRef.identity ||
                  restoredSendDraft.identityRef.harness ||
                  restoredSendDraft.identityKey,
              })}
              {restoredSendDraft.override?.model ? ` · ${restoredSendDraft.override.model}` : ""}
            </span>
            <Button
              size="small"
              variant="quiet"
              onClick={() => {
                restoredSendDraftRef.current = null;
                setRestoredSendDraft(null);
              }}
            >
              {t("written.relay.queue.restoredTargetClear", "清除定向")}
            </Button>
          </div>
        )}

        <div
          ref={setComposerBoxEl}
          className={`written-composer-box${attachments.isDragging ? " is-dragging" : ""}`}
          {...attachments.dragProps}
        >
          {slash.hasMenu && (
            <SlashCommandMenu
              anchorEl={composerBoxEl}
              sections={slash.sections}
              activeIndex={slash.activeIndex}
              onHover={slash.setActiveIndex}
              onSelect={slash.applyMenuItem}
              onClose={slash.dismissMenu}
            />
          )}
          {quoteQueue.length > 0 && (
            <QuoteQueueTray
              items={quoteQueue}
              focusQuoteId={focusQuoteId}
              disabled={previewing || sending}
              distillContext={{
                sourceKind: "identity-session",
                sourceTitle: detail?.meta.title || threadId,
                ...(detail?.meta.currentIdentityRef?.identity
                  ? { subjectType: "identity", subjectId: detail.meta.currentIdentityRef.identity }
                  : {}),
              }}
              onUpdateNote={handleUpdateQuoteNote}
              onRemove={handleRemoveQuote}
              onClearAll={handleClearQuotes}
              onSubmitShortcut={() => {
                if (!previewing && !sending) void handleSend();
              }}
              onFocusHandled={() => setFocusQuoteId(null)}
            />
          )}
          <ChatAttachmentTray
            items={attachments.items}
            maxCount={attachments.maxCount}
            disabled={previewing || sending}
            isDragging={attachments.isDragging}
            fileInputRef={attachments.fileInputRef}
            onFileInputChange={attachments.handleFileInputChange}
            onRetry={attachments.retryItem}
            onRemove={attachments.removeItem}
          />
          <textarea
            ref={textareaRef}
            id="relay-composer"
            className={`written-composer-input${composerExpanded ? " is-expanded" : ""}`}
            rows={4}
            value={draft}
            placeholder={
              quoteQueue.length > 0
                ? hasAnyQuoteNote(quoteQueue)
                  ? t(
                      "written.relay.composer.placeholderQuoteNotes",
                      "整体补充说明（选填，不填将直接发出以上批注；{key} 发送）",
                      { key: sendKeyLabel },
                    )
                  : t(
                      "written.relay.composer.placeholderQuoteReply",
                      "输入回复内容或上方填单条批注…（{key} 发送）",
                      { key: sendKeyLabel },
                    )
                : selectedIdentity
                  ? t(
                      "written.relay.composer.placeholderIdentity",
                      "给「{name}」发指令，或输入 / 使用 /handoff 与引擎原生能力…",
                      { name: selectedIdentity.name },
                    )
                  : t("written.relay.composer.placeholderEmpty", "先在上方选择执笔身份，然后输入指令…")
            }
            onChange={(e) => {
              updateDraft(e.target.value);
              slash.notifyDraftChanged();
            }}
            onPaste={attachments.handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (slash.handleKeyDown(e)) return;
              if (isSendShortcutTriggered(e, sendShortcut)) {
                e.preventDefault();
                if (!previewing && !sending) void handleSend();
              }
            }}
          />
          <PrivateSlashFeedback controller={slash} />
          <div className="written-composer-foot">
            <div className="written-composer-foot-start">
              <AttachImageButton
                count={attachments.items.length}
                maxCount={attachments.maxCount}
                disabled={!attachments.canAddMore}
                onClick={attachments.openPicker}
              />
              <span className="written-composer-hint">
                {slash.isSlashDraft
                  ? t("written.slash.execHint", "{key} 执行斜杠命令", { key: sendKeyLabel })
                  : t("written.relay.composer.ledgerHint", "{pair} · 账本自动落盘至 .hikoo/relay/", {
                      pair: sendHintPair,
                    })}
              </span>
            </div>
            <div className="relay-composer-actions">
              <ComposerExpandButton
                expanded={composerExpanded}
                controlsId="relay-composer"
                onToggle={() => setComposerExpanded((prev) => !prev)}
              />
              {isStoppable && !previewing && (
                <Button size="small" variant="danger" busy={stopping} onClick={() => void handleStop()}>
                  {t("written.relay.composer.stopTurn", "停止本轮")}
                </Button>
              )}
              <Button
                size="small"
                variant="primary"
                busy={sending}
                disabled={
                  previewing
                  || Boolean(runningCommand)
                  || (!draft.trim() && !hasAnyQuoteNote(quoteQueue) && attachments.readyAttachments.length === 0)
                  || attachments.hasPending
                  || attachments.hasErrors
                  || (!selectedIdentityKey && !meta.currentIdentityRef)
                }
                onClick={() => void handleSend()}
                title={t("written.relay.composer.sendTitle", "发送（{key}）", { key: sendKeyLabel })}
              >
                <Icon name="send" />
                <span>
                  {slash.isSlashDraft
                    ? t("written.slash.execBtn", "执行")
                    : t("written.relay.composer.send", "发送")}
                </span>
              </Button>
            </div>
          </div>
        </div>
      </div>
          </div>
          <RightPreviewPane
            target={rightPreview}
            previewWorkspaceId={previewWorkspaceId}
            filesWorkspaceId={workspaceId}
            filesSignal={filesSignal}
            active={visible && !tuiStatus}
            containerRef={previewSplitRef}
            drawerGuardRef={rightDrawerGuardRef}
            onOpenFile={handleOpenFileLink}
            onOpenWeb={handleOpenExternalLink}
            onOpenFiles={handleOpenFilesTab}
            onOpenPreview={handleOpenPreviewTab}
            onOpenCleanup={() => onOpenWorkspace(workspaceId, "cleanup")}
            onClose={handleCloseRightPreview}
            onStatus={onStatus}
          />
        </div>
      )}

      <ScopedImageLightbox
        scope={attachmentScope}
        state={lightbox}
        onIndexChange={(nextIndex) => setLightbox((cur) => (cur ? { ...cur, index: nextIndex } : null))}
        onClose={() => setLightbox(null)}
      />

      <RelayRenameDialog
        open={renameOpen}
        initialTitle={meta.title}
        onClose={() => setRenameOpen(false)}
        onSubmit={handleRenameThread}
      />

      <ConfirmDialog
        open={confirmInterruptTui}
        title={t("written.relay.tui.interruptTitle", "中断「{title}」当前回合并切入原生 TUI？", { title: meta.title })}
        text={t(
          "written.relay.tui.interruptText",
          "当前接力线程正在执行后台回合。中断后即可在内嵌终端中接管原会话，退出 TUI 后自动恢复对话视图。",
        )}
        confirmLabel={t("written.relay.tui.interruptConfirm", "中断并切入 TUI")}
        cancelLabel={t("written.action.cancel", "取消")}
        busy={tuiBusy === "enter"}
        onCancel={() => {
          if (tuiBusy !== "enter") setConfirmInterruptTui(false);
        }}
        onConfirm={() => void handleEnterTui(true)}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t("written.relay.delete.title", "确认删除接力线程「{title}」？", { title: meta.title })}
        text={t(
          "written.relay.delete.confirmText",
          "将移除「{title}」在工作区 .hikoo/relay/ 下的对话账本（不会改动原 Git 仓库）；历史残余工作树将自动安全清理。",
          { title: meta.title },
        )}
        confirmLabel={
          deleting
            ? t("written.relay.delete.deletingBtn", "正在清理并删除…")
            : t("written.relay.delete.confirmBtn", "确认删除")
        }
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) {
            setConfirmDelete(false);
          }
        }}
        onConfirm={() => void handleDeleteThread()}
      />
    </div>
  );
}
