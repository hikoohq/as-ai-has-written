import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { HarnessMessage, HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  EmptyState,
  Notice,
  PaperTooltip,
  PopoverPortal,
  Select,
  SessionTranscriptView,
  StatusBadge,
  TranscriptLayoutToggle,
  dialogStack,
  formatTargetDisplayLabel,
  formatVortexError,
  supportsTuiResume,
  useAnchoredPopover,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  type SessionLiveTurn,
} from "@hikoo-core/ai-weaver-ui/react";
import { EmbeddedTerminalView } from "@hikoo-core/ai-weaver-ui/terminal";
import { readDirectDraft, saveDirectDraft } from "./composer-drafts.js";
import { formatFallbackDecisionCopy, isPrimaryUnavailableDecision } from "./GroupFallbackBanner.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import { t } from "./i18n.js";
import { fallbackOriginDisplayLabel, getFallbackActionGuard } from "./member-fallback.js";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";
import { SlashCommandMenu } from "./SlashCommandMenu.js";
import {
  isPrivateCommandError,
  localizePrivateCommandNotice,
  patchDynamicCommands,
  PrivateSlashFeedback,
  resolveEffectiveNativeCommands,
  usePrivateSlash,
} from "./usePrivateSlash.js";
import { useChatScrollAnchor, type UseChatScrollAnchorResult } from "./useChatScrollAnchor.js";
import { FallbackAvatarBadge } from "./FallbackAvatarBadge.js";
import { hasMemberQuotaScope, useWrittenIdentityContext } from "./v21-widgets.js";
import { resolveFullQuotaSnapshotForProjected } from "./identity-options.js";
import {
  formatDirectFailureReason,
  mergeNormalizedDirectFailures,
  normalizeDirectFailure,
  resolveDirectFailurePresentation,
  type DirectFailureOutcome,
} from "./written-errors.js";
import { MemberTelemetryChip } from "./MemberTelemetryChip.js";
import { QuotaAlertPill } from "./QuotaAlertPill.js";
import { decideLiveContextReload, memberBindingKey } from "./seat-resume-notice.js";
import {
  appendRecentNotice,
  applyLiveTurnEvent,
  applySessionEventMetrics,
  createInFlightTurnBuffer,
  createLiveTurnScheduler,
  isLifecycleSessionEvent,
  mergeContextMessages,
  noticePresentation,
  reconcileLiveTurnSnapshot,
  recordInFlightTurnEvent,
  type ContextNotice,
  type DirectFailedEventPayload,
  type DirectFailureRecord,
  type HarnessSessionEventPayload,
  type InFlightTurnBuffer,
  type MemberContextResponse,
  type MemberQueuedMessage,
} from "./live-context.js";
import {
  formatDocTime,
  Icon,
  isSendShortcutTriggered,
  memberDisplayName,
  resolveTuiCapabilities,
  sendShortcutHintPair,
  statusLabel,
  statusTone,
  type GroupMember,
  type HarnessRecoverResult,
  type HarnessRecoveryAction,
  type MemberStatusItem,
  type PrivateCommandMode,
  type PrivateCommandResult,
} from "./types.js";

const PAGE_LIMIT = 40;
const MAX_DIRECT_FAILURES = 5;

interface OptimisticDirectMessage {
  localId: string;
  messageId?: string;
  text: string;
  createdAt: string;
  baselineIds: ReadonlySet<string>;
  failedReason?: string;
  failedOutcome?: DirectFailureOutcome;
}

function mergeDirectFailures(
  prev: readonly DirectFailureRecord[],
  incoming: readonly DirectFailureRecord[],
): DirectFailureRecord[] {
  return mergeNormalizedDirectFailures(prev, incoming, MAX_DIRECT_FAILURES);
}

export interface MemberContextPanelProps {
  workspaceId: string;
  visible?: boolean;
  groupActive?: boolean;
  groupLifecycle?: "active" | "paused" | "completed";
  member: GroupMember;
  memberAvatar?: string;
  members: readonly GroupMember[];
  statuses: ReadonlyMap<string, MemberStatusItem>;
  onSelectMember: (memberId: string) => void;
  onClose: () => void;
  onStartMember: (memberId: string) => Promise<boolean | void>;
  onStopMember: (memberId: string) => Promise<void>;
  onInterruptMember: (memberId: string) => Promise<void>;
  onRestartMember?: (member: GroupMember) => void;
  onEditMemberIdentity?: (memberId: string) => void;
  onApplyFallback?: (memberId: string, identityId?: string) => Promise<void>;
  onRestoreFallback?: (memberId: string) => Promise<void>;
  onRecoverMember?: (
    memberId: string,
    action: HarnessRecoveryAction,
    confirmed?: boolean,
  ) => Promise<HarnessRecoverResult | null>;
  onRefreshQuota?: (memberId: string) => Promise<void>;
  onDirectSend: (
    memberId: string,
    text: string,
    commandMode?: PrivateCommandMode,
  ) => Promise<{
    sent: boolean;
    mode?: "steer" | "send" | "queued";
    sessionId?: string;
    messageId?: string;
    commandResult?: PrivateCommandResult;
  }>;
  onOpenDesktop?: (memberId: string) => Promise<void>;
  onOpenTerminal?: (memberId: string, mode?: "embedded" | "external") => Promise<void>;
  onEnterTui?: (memberId: string, interruptIfRunning?: boolean, recordId?: string) => Promise<{ needInterruptConfirm?: boolean }>;
  onExitTui?: (memberId: string) => Promise<void>;
  pendingTuiInterrupt?: { recordId: string; seq: number } | null;
  onClearPendingTuiInterrupt?: () => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function MemberContextPanel({
  workspaceId,
  visible = true,
  groupActive = true,
  groupLifecycle,
  member,
  memberAvatar,
  members,
  statuses,
  onSelectMember,
  onClose,
  onStartMember,
  onStopMember,
  onInterruptMember,
  onRestartMember,
  onEditMemberIdentity,
  onApplyFallback,
  onRestoreFallback,
  onRecoverMember,
  onRefreshQuota,
  onDirectSend,
  onOpenDesktop,
  onOpenTerminal,
  onEnterTui,
  onExitTui,
  pendingTuiInterrupt,
  onClearPendingTuiInterrupt,
  onStatus,
}: MemberContextPanelProps) {
  const bridge = useUiBridge();
  const { adapterCapabilities, identities, quotaMap } = useWrittenIdentityContext();
  const rawLocale = useUiLocale();
  const locale: "zh-CN" | "en" = rawLocale === "en" ? "en" : "zh-CN";
  const { preferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const displayName = memberDisplayName(member, identities);

  const [selectedRecord, setSelectedRecord] = useState<{ key: string; recordId: string } | null>(null);
  const [viewMode, setViewMode] = useState<"auto" | "live" | "history">("auto");
  const memberKey = `${workspaceId}:${member.id}`;
  const selectedRecordId = selectedRecord?.key === memberKey ? selectedRecord.recordId : null;

  const [snapshot, setSnapshot] = useState<MemberContextResponse | null>(null);
  const [loadedSessionKey, setLoadedSessionKey] = useState<string | null>(null);
  const [messages, setMessages] = useState<HarnessMessage[]>([]);
  const [optimisticState, setOptimisticState] = useState<{
    items: OptimisticDirectMessage[];
    consumedIds: ReadonlySet<string>;
  }>({ items: [], consumedIds: new Set() });
  const optimisticMessages = optimisticState.items;
  const [directFailures, setDirectFailures] = useState<DirectFailureRecord[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<MemberQueuedMessage[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [oldestId, setOldestId] = useState<string | undefined>(undefined);
  const [liveTurn, setLiveTurn] = useState<SessionLiveTurn | null>(null);
  const [recentNotices, setRecentNotices] = useState<ContextNotice[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const toast = usePaperToast();
  const [busyAction, setBusyAction] = useState<
    "start" | "stop" | "interrupt" | "reload-mcp" | "reopen-desktop" | "quota" | "fallback-apply" | "fallback-restore" | "enter-tui" | "exit-tui" | null
  >(null);
  const [confirmReopenDesktop, setConfirmReopenDesktop] = useState(false);
  const [confirmInterruptTui, setConfirmInterruptTui] = useState(false);
  const pendingTuiRecordIdRef = useRef<string | undefined>(undefined);
  const lastPendingTuiSeqRef = useRef(0);
  const [roleOpen, setRoleOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const directScopeRef = useRef({ workspaceId, memberId: member.id });
  directScopeRef.current = { workspaceId, memberId: member.id };
  const [draft, setDraft] = useState(() => readDirectDraft(workspaceId, member.id));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [sendingDirect, setSendingDirect] = useState(false);
  const directTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const updateDraft = useCallback((next: string) => {
    const { workspaceId: ws, memberId: mid } = directScopeRef.current;
    draftRef.current = next;
    setDraft(next);
    saveDirectDraft(ws, mid, next);
  }, []);

  useEffect(() => dialogStack.registerOverlay(), []);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const selectedRecordRef = useRef<string | null>(null);
  selectedRecordRef.current = selectedRecordId;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const sessionIdRef = useRef<string | undefined>(undefined);
  const snapshotRef = useRef<MemberContextResponse | null>(null);
  const liveTurnBuf = useMemo(() => createLiveTurnScheduler(setLiveTurn), []);
  const inFlightRef = useRef<InFlightTurnBuffer | null>(null);
  const pendingUnknownRef = useRef<Map<string, HarnessTurnEvent[]> | null>(null);
  const messagesRef = useRef<HarnessMessage[]>([]);
  const directFailuresRef = useRef<DirectFailureRecord[]>([]);
  const oldestIdRef = useRef<string | undefined>(undefined);
  const truncatedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollAnchorRef = useRef<UseChatScrollAnchorResult | null>(null);

  const liveStatus = statuses.get(member.id);
  const liveTurnSessionIdRef = useRef<string | undefined>(undefined);
  const scopedSnapshotSessionId =
    snapshot && snapshot.workspaceId === workspaceId && snapshot.memberId === member.id
      ? snapshot.sessionId
      : undefined;
  sessionIdRef.current = liveStatus?.sessionId ?? scopedSnapshotSessionId;
  snapshotRef.current = snapshot;
  messagesRef.current = messages;
  directFailuresRef.current = directFailures;
  oldestIdRef.current = oldestId;
  truncatedRef.current = truncated;

  const dismissBackdropPointerRef = useRef(false);
  const clearOutsideDismissRef = useRef<(() => void) | null>(null);
  const markOutsideDismiss = () => {
    clearOutsideDismissRef.current?.();
    dismissBackdropPointerRef.current = true;
    const clear = () => {
      dismissBackdropPointerRef.current = false;
      window.removeEventListener("pointerup", clear, true);
      window.removeEventListener("pointercancel", clear, true);
      if (clearOutsideDismissRef.current === clear) clearOutsideDismissRef.current = null;
    };
    clearOutsideDismissRef.current = clear;
    window.addEventListener("pointerup", clear, true);
    window.addEventListener("pointercancel", clear, true);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
      liveTurnBuf.cancel();
      clearOutsideDismissRef.current?.();
    };
  }, [liveTurnBuf]);

  const closeRole = (restore: boolean) => {
    if (!restore) markOutsideDismiss();
    setRoleOpen(false);
    if (restore) roleAnchorRef.current?.focus();
  };
  const { anchorRef: roleAnchorRef, popoverRef: rolePopoverRef } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >(roleOpen, closeRole, { align: "start", offset: 6, matchWidth: false });

  const closeMenu = (restore: boolean) => {
    if (!restore) markOutsideDismiss();
    setMenuOpen(false);
    if (restore) menuAnchorRef.current?.focus();
  };
  const { anchorRef: menuAnchorRef, popoverRef: menuPopoverRef } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >(menuOpen, closeMenu, { align: "end", offset: 6, matchWidth: false });

  useEffect(() => {
    if (!menuOpen) return;
    const raf = window.requestAnimationFrame(() => {
      const first = menuPopoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      first?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [menuOpen, menuPopoverRef]);

  const tuiStatus = liveStatus?.tui ?? snapshot?.tui;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || confirmReopenDesktop || confirmInterruptTui || roleOpen || menuOpen || Boolean(tuiStatus)) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, confirmReopenDesktop, confirmInterruptTui, roleOpen, menuOpen, tuiStatus]);

  useEffect(() => {
    liveTurnBuf.cancel();
    setViewMode("auto");
    setLoadedSessionKey(null);
    setRoleOpen(false);
    setMenuOpen(false);
    setConfirmReopenDesktop(false);
    setOptimisticState({ items: [], consumedIds: new Set() });
    setDirectFailures([]);
    directFailuresRef.current = [];
    const savedDirect = readDirectDraft(workspaceId, member.id);
    draftRef.current = savedDirect;
    setDraft(savedDirect);
  }, [workspaceId, member.id, liveTurnBuf]);

  const loadContext = useCallback(
    async (opts: { silent?: boolean; note?: string; reset?: boolean; recordId?: string | null; mode?: "auto" | "live" | "history" } = {}) => {
      if (!bridge) return;
      const targetRecordId = opts.recordId !== undefined ? opts.recordId : selectedRecordRef.current;
      const targetMode = opts.mode ?? viewModeRef.current;
      const isHistorical = Boolean(targetRecordId) || targetMode === "history";
      const seq = ++loadSeqRef.current;
      const tracker = isHistorical ? null : createInFlightTurnBuffer(Boolean(opts.reset) || !liveTurnBuf.current);
      const pendingUnknown = isHistorical ? null : new Map<string, HarnessTurnEvent[]>();
      inFlightRef.current = tracker;
      pendingUnknownRef.current = pendingUnknown;
      if (!opts.silent) setLoading(true);
      if (opts.reset) {
        setSnapshot(null);
        setLoadedSessionKey(null);
        setMessages([]);
        setTruncated(false);
        setOldestId(undefined);
        liveTurnBuf.flush(null);
        liveTurnSessionIdRef.current = undefined;
        setRecentNotices([]);
        setError(null);
        messagesRef.current = [];
        oldestIdRef.current = undefined;
        truncatedRef.current = false;
      }
      try {
        const res = await bridge.invoke<MemberContextResponse>("members.context", {
          workspaceId,
          memberId: member.id,
          limit: PAGE_LIMIT,
          ...(targetRecordId ? { recordId: targetRecordId } : {}),
          ...(targetMode !== "auto" ? { viewMode: targetMode } : {}),
        });
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        inFlightRef.current = null;
        pendingUnknownRef.current = null;
        const prevRecordId = snapshotRef.current?.recordId;
        const resetMessages = Boolean(opts.reset) || Boolean(prevRecordId && res.recordId && res.recordId !== prevRecordId);
        sessionIdRef.current = res.sessionId;
        const resolvedMode =
          res.activeViewMode ?? (targetMode === "history" || res.origin === "desktop" ? "history" : "live");
        setLoadedSessionKey(
          `member-ctx:${workspaceId}:${member.id}:${targetRecordId ?? "current"}${
            resolvedMode === "history" ? ":history" : ""
          }`,
        );
        setSnapshot(res);
        setError(null);
        if (opts.note) toast.push({ tone: "info", text: opts.note });
        const merged = mergeContextMessages(resetMessages ? [] : messagesRef.current, res.messages ?? [], {
          prepend: false,
          prevOldestId: resetMessages ? undefined : oldestIdRef.current,
          prevTruncated: resetMessages ? undefined : truncatedRef.current,
          nextOldestId: res.oldestId,
          nextTruncated: Boolean(res.truncated),
        });
        setMessages(merged.messages);
        const incomingFailures = isHistorical ? [] : (res.directFailures ?? []).map(normalizeDirectFailure);
        const nextFailures = resetMessages
          ? incomingFailures
          : mergeDirectFailures(directFailuresRef.current, incomingFailures);
        directFailuresRef.current = nextFailures;
        setDirectFailures(nextFailures);
        setQueuedMessages(isHistorical ? [] : (res.queuedMessages ?? []));
        if (resetMessages) {
          setOptimisticState({ items: [], consumedIds: new Set() });
        } else {
          const failureById = new Map(nextFailures.map((f) => [f.messageId, f]));
          setOptimisticState((prev) => {
            if (!prev.items.length) return prev;
            const nextConsumed = new Set(prev.consumedIds);
            const nextItems = prev.items.flatMap((opt) => {
              const matchedFailure = opt.messageId ? failureById.get(opt.messageId) : undefined;
              const failedReason = opt.failedReason ?? matchedFailure?.error;
              const failedOutcome = opt.failedOutcome ?? matchedFailure?.outcome;
              if (failedReason) return [{ ...opt, failedReason, ...(failedOutcome ? { failedOutcome } : {}) }];
              if (opt.messageId && merged.messages.some((m) => m.role === "user" && m.id === opt.messageId)) {
                nextConsumed.add(opt.messageId);
                return [];
              }
              const matchedNew = merged.messages.find(
                (m) =>
                  m.role === "user" &&
                  !opt.baselineIds.has(m.id) &&
                  !nextConsumed.has(m.id) &&
                  m.parts.map((p) => ("text" in p ? p.text : "")).join("").trim() === opt.text,
              );
              if (matchedNew) {
                nextConsumed.add(matchedNew.id);
                return [];
              }
              return [opt];
            });
            return { items: nextItems, consumedIds: nextConsumed };
          });
        }
        setOldestId(merged.oldestId);
        setTruncated(merged.truncated);

        if (isHistorical) {
          liveTurnBuf.flush(null);
          liveTurnSessionIdRef.current = undefined;
          setRecentNotices([]);
        } else {
          let localTurn = liveTurnBuf.current;
          const bufferedUnknown = res.sessionId ? pendingUnknown?.get(res.sessionId) : undefined;
          if (bufferedUnknown?.length) {
            for (const ev of bufferedUnknown) {
              recordInFlightTurnEvent(tracker!, ev);
              const applied = applyLiveTurnEvent(localTurn, ev);
              localTurn = applied.liveTurn;
              if (localTurn) liveTurnSessionIdRef.current = res.sessionId;
            }
          }
          const sameSession =
            !liveTurnSessionIdRef.current ||
            !res.sessionId ||
            liveTurnSessionIdRef.current === res.sessionId;
          const nextLive = reconcileLiveTurnSnapshot(
            res.liveTurn,
            sameSession ? localTurn : null,
            sameSession ? tracker! : createInFlightTurnBuffer(true),
          );
          liveTurnBuf.flush(nextLive);
          liveTurnSessionIdRef.current = nextLive ? res.sessionId : undefined;
          let notices = res.recentNotices ?? [];
          if (sameSession) {
            for (const extra of tracker!.notices) notices = appendRecentNotice(notices, extra);
          }
          setRecentNotices(notices);
          if (sameSession && tracker!.sawTerminal) {
            void loadContext({ silent: true });
          }
        }
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        inFlightRef.current = null;
        pendingUnknownRef.current = null;
        const msg = formatVortexError(err);
        if (!snapshotRef.current) {
          setError(err);
        } else if (!opts.silent) {
          toast.push({ tone: "error", text: msg });
        }
        if (!opts.silent) onStatus(msg, true);
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [bridge, workspaceId, member.id, onStatus, toast],
  );

  useEffect(() => {
    void loadContext({ silent: false, reset: true, recordId: selectedRecordId, mode: viewMode });
  }, [loadContext, selectedRecordId, viewMode]);

  const bindingKey = memberBindingKey(member);
  const observedSessionRef = useRef<string | undefined>(undefined);
  const observedBindingRef = useRef<string>(bindingKey);
  useEffect(() => {
    observedSessionRef.current = undefined;
    observedBindingRef.current = bindingKey;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, member.id]);

  useEffect(() => {
    const nextSid = liveStatus?.sessionId;
    const prevSid = observedSessionRef.current;
    const prevBinding = observedBindingRef.current;
    observedSessionRef.current = nextSid;
    observedBindingRef.current = bindingKey;
    if (selectedRecordRef.current || viewModeRef.current === "history") return;
    const decision = decideLiveContextReload({
      prevSessionId: prevSid,
      nextSessionId: nextSid,
      prevBindingKey: prevBinding,
      nextBindingKey: bindingKey,
      hasSnapshot: Boolean(snapshotRef.current),
      snapshotHasSession: Boolean(snapshotRef.current?.sessionId),
    });
    if (!decision.reload) return;
    if (decision.clearLiveTurn) {
      sessionIdRef.current = nextSid;
      liveTurnBuf.flush(null);
      liveTurnSessionIdRef.current = undefined;
    }
    void loadContext({ silent: true, ...(decision.note ? { note: decision.note } : {}) });
  }, [liveStatus?.sessionId, bindingKey, loadContext, liveTurnBuf]);

  useUiEvent<HarnessSessionEventPayload>("harness.session.event", (payload) => {
    if (selectedRecordRef.current || viewModeRef.current === "history") return;
    if (!payload?.sessionId || !payload.event) return;
    const sid = sessionIdRef.current;
    if (!sid) {
      const unknown = pendingUnknownRef.current;
      if (unknown) {
        const list = unknown.get(payload.sessionId) ?? [];
        list.push(payload.event);
        unknown.set(payload.sessionId, list);
      }
      return;
    }
    if (payload.sessionId !== sid) return;
    if (payload.event.type === "commands") {
      const nextCommands = payload.event.commands;
      setSnapshot((prev) => {
        if (!prev || prev.workspaceId !== workspaceId || prev.memberId !== member.id || !prev.nativeCommands) return prev;
        return { ...prev, nativeCommands: patchDynamicCommands(prev.nativeCommands, nextCommands) };
      });
      return;
    }
    if (
      payload.event.type === "metrics" ||
      payload.event.type === "turn-completed" ||
      payload.event.type === "turn-failed" ||
      payload.event.type === "session-closed"
    ) {
      const ev = payload.event;
      setSnapshot((prev) => {
        if (!prev || prev.workspaceId !== workspaceId || prev.memberId !== member.id) return prev;
        if (prev.sessionId && prev.sessionId !== sid) return prev;
        const { changed, metrics } = applySessionEventMetrics(prev.metrics, ev);
        if (!changed) return prev;
        return metrics ? { ...prev, metrics } : { ...prev, metrics: undefined };
      });
      if (ev.type === "metrics") return;
    }
    const inFlight = inFlightRef.current;
    if (inFlight) recordInFlightTurnEvent(inFlight, payload.event);
    const applied = applyLiveTurnEvent(liveTurnBuf.current, payload.event);
    liveTurnSessionIdRef.current = applied.liveTurn ? sid : undefined;
    if (isLifecycleSessionEvent(payload.event.type) || applied.terminal) {
      liveTurnBuf.flush(applied.liveTurn);
    } else {
      liveTurnBuf.schedule(applied.liveTurn);
    }
    if (applied.notice && !inFlight) {
      const captured = applied.notice;
      setRecentNotices((prev) => appendRecentNotice(prev, captured));
    }
    if (applied.terminal && !inFlight) {
      void loadContext({ silent: true });
    }
  });

  useUiEvent("throne.reconnected", () => {
    if (selectedRecordRef.current) return;
    void loadContext({ silent: true, note: "连接已恢复，已重新同步最新上下文。" });
  });

  useUiEvent<DirectFailedEventPayload>("hikoo.as-ai-has-written.direct.failed", (payload) => {
    if (!payload || payload.workspaceId !== workspaceId || payload.memberId !== member.id) return;
    const messageId = payload.messageId?.trim();
    const reasonText = formatDirectFailureReason(payload) || "成员未能接收该条直发消息。";
    const item: DirectFailureRecord = {
      messageId: messageId || `direct-failed-${Date.now()}`,
      error: reasonText,
      ts: payload.ts || new Date().toISOString(),
      ...(payload.outcome ? { outcome: payload.outcome } : {}),
    };
    const nextFailures = mergeDirectFailures(directFailuresRef.current, [item]);
    directFailuresRef.current = nextFailures;
    setDirectFailures(nextFailures);
    if (messageId) {
      setOptimisticState((prev) => ({
        ...prev,
        items: prev.items.map((opt) =>
          opt.messageId === messageId
            ? { ...opt, failedReason: reasonText, ...(payload.outcome ? { failedOutcome: payload.outcome } : {}) }
            : opt,
        ),
      }));
    }
  });

  const handleLoadOlder = async () => {
    if (!bridge || !truncated || !oldestId || loadingOlder) return;
    setLoadingOlder(true);
    const seq = loadSeqRef.current;
    try {
      const page = await bridge.invoke<MemberContextResponse>("members.context", {
        workspaceId,
        memberId: member.id,
        limit: PAGE_LIMIT,
        beforeId: oldestId,
        ...(selectedRecordRef.current ? { recordId: selectedRecordRef.current } : {}),
        ...(viewModeRef.current !== "auto" ? { viewMode: viewModeRef.current } : {}),
      });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const merged = mergeContextMessages(messagesRef.current, page.messages ?? [], {
        prepend: true,
        nextOldestId: page.oldestId,
        nextTruncated: Boolean(page.truncated),
      });
      scrollAnchorRef.current?.beforePrepend();
      setMessages(merged.messages);
      setOldestId(merged.oldestId);
      setTruncated(merged.truncated);
    } catch (err) {
      if (mountedRef.current) onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setLoadingOlder(false);
    }
  };

  const runMemberAction = async (kind: "start" | "stop" | "interrupt") => {
    if (busyAction) return;
    setBusyAction(kind);
    try {
      if (kind === "start") await onStartMember(member.id);
      else if (kind === "interrupt") await onInterruptMember(member.id);
      else await onStopMember(member.id);
      if (mountedRef.current && !selectedRecordRef.current) await loadContext({ silent: true });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const executeDirectCommand = async (rawText: string, commandMode?: PrivateCommandMode) => {
    const text = rawText.trim();
    if (!text || sendingDirect || member.disabled === true) return;
    const sentWsId = workspaceId;
    const sentMemberId = member.id;
    const preserveDifferentDraft = draftRef.current.trim() !== text;
    const prevDraft = preserveDifferentDraft ? "" : draftRef.current;
    if (!preserveDifferentDraft) {
      draftRef.current = "";
      setDraft("");
      saveDirectDraft(sentWsId, sentMemberId, "");
    }
    setSendingDirect(true);
    try {
      const res = await onDirectSend(sentMemberId, text, commandMode);
      if (!mountedRef.current) return;
      if (res.sessionId) sessionIdRef.current = res.sessionId;
      if (res.commandResult) {
        const cr = res.commandResult;
        onStatus(
          localizePrivateCommandNotice(cr.notice) ||
            (cr.kind === "handoff"
              ? t("written.slash.handoffDoneMember", "已完成「{name}」会话无损换代。", { name: displayName })
              : t("written.relay.commandExecuted", "已执行 {cmd}。", {
                  cmd: cr.command.startsWith("/") ? cr.command : `/${cr.command}`,
                })),
        );
        if (cr.kind === "handoff") {
          setSelectedRecord(null);
          await loadContext({ silent: true, reset: true });
        } else {
          await loadContext({ silent: true });
        }
      } else {
        onStatus(`已派发给「${displayName}」（未写入群聊，回复将实时呈现）。`);
        if (viewModeRef.current === "history") setViewMode("live");
        else void loadContext({ silent: true });
      }
    } catch (err) {
      if (prevDraft && !readDirectDraft(sentWsId, sentMemberId)) {
        saveDirectDraft(sentWsId, sentMemberId, prevDraft);
        if (
          mountedRef.current &&
          directScopeRef.current.workspaceId === sentWsId &&
          directScopeRef.current.memberId === sentMemberId &&
          !draftRef.current
        ) {
          draftRef.current = prevDraft;
          setDraft(prevDraft);
        }
      }
      if (!mountedRef.current) return;
      if (isPrivateCommandError(err)) throw err;
      onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setSendingDirect(false);
    }
  };

  const handleDirectSubmit = async (overrideText?: string) => {
    if (overrideText === undefined && (await slash.interceptSubmit())) return;
    const text = (overrideText ?? draftRef.current).trim();
    if (!text || sendingDirect || member.disabled === true) return;
    const sentWsId = workspaceId;
    const sentMemberId = member.id;
    const prevDraft = overrideText === undefined ? draftRef.current : "";
    setSendingDirect(true);
    if (overrideText === undefined) {
      draftRef.current = "";
      setDraft("");
      saveDirectDraft(sentWsId, sentMemberId, "");
    }
    const localId = `local-direct-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const liveCreatedMs = liveTurnBuf.current?.createdAt ? Date.parse(liveTurnBuf.current.createdAt) : Number.NaN;
    const optimisticMs = Number.isFinite(liveCreatedMs) ? Math.max(Date.now(), liveCreatedMs + 1) : Date.now();
    const optimistic: OptimisticDirectMessage = {
      localId,
      text,
      createdAt: new Date(optimisticMs).toISOString(),
      baselineIds: new Set(messagesRef.current.map((m) => m.id)),
    };
    setOptimisticState((prev) => ({ ...prev, items: [...prev.items, optimistic] }));
    scrollAnchorRef.current?.scrollToBottom({ behavior: "auto" });
    requestAnimationFrame(() => scrollAnchorRef.current?.scrollToBottom({ behavior: "auto" }));
    try {
      const res = await onDirectSend(sentMemberId, text);
      if (!mountedRef.current) return;
      if (res.sessionId) sessionIdRef.current = res.sessionId;
      if (res.messageId) {
        const earlyFailure = directFailuresRef.current.find((f) => f.messageId === res.messageId);
        setOptimisticState((prev) => ({
          ...prev,
          items: prev.items.map((opt) =>
            opt.localId === localId
              ? {
                  ...opt,
                  messageId: res.messageId,
                  ...(earlyFailure
                    ? {
                        failedReason: earlyFailure.error,
                        ...(earlyFailure.outcome ? { failedOutcome: earlyFailure.outcome } : {}),
                      }
                    : {}),
                }
              : opt,
          ),
        }));
      }
      onStatus(
        res.mode === "steer"
          ? `已向「${displayName}」实时插话。`
          : res.mode === "queued"
            ? t(
                "written.member.directQueued",
                "已排队，当前回合结束后将自动发送给「{name}」（未写入群聊）。",
                { name: displayName },
              )
            : `已派发给「${displayName}」（未写入群聊，回复将实时呈现）。`,
      );
      if (viewModeRef.current === "history") {
        setViewMode("live");
      } else {
        void loadContext({ silent: true });
      }
    } catch (err) {
      if (overrideText === undefined && prevDraft && !readDirectDraft(sentWsId, sentMemberId)) {
        saveDirectDraft(sentWsId, sentMemberId, prevDraft);
        if (
          mountedRef.current &&
          directScopeRef.current.workspaceId === sentWsId &&
          directScopeRef.current.memberId === sentMemberId &&
          !draftRef.current
        ) {
          draftRef.current = prevDraft;
          setDraft(prevDraft);
        }
      }
      if (!mountedRef.current) return;
      setOptimisticState((prev) => ({ ...prev, items: prev.items.filter((m) => m.localId !== localId) }));
      onStatus(formatVortexError(err), true);
    } finally {
      if (mountedRef.current) setSendingDirect(false);
    }
  };

  const state = liveStatus?.status.state ?? snapshot?.state ?? "stopped";
  const reason = liveStatus?.status.reason ?? snapshot?.reason;
  const isOnline = state === "idle" || state === "running" || state === "starting";
  const isViewingPredecessor = Boolean(selectedRecordId);
  const canOperateMember = !isViewingPredecessor && member.disabled !== true;
  const memberTurnRunning = state === "running" || state === "starting";
  const resolvedLifecycle: "active" | "paused" | "completed" =
    groupLifecycle ?? (groupActive ? "active" : "paused");
  const applyFallbackGuard = getFallbackActionGuard({
    groupLifecycle: resolvedLifecycle,
    action: "apply",
    memberBusy: memberTurnRunning,
  });
  const restoreFallbackGuard = getFallbackActionGuard({
    groupLifecycle: resolvedLifecycle,
    action: "restore",
    memberBusy: memberTurnRunning,
  });
  const canInterrupt =
    canOperateMember &&
    state === "running" &&
    (liveStatus?.capabilities?.interrupt === true || snapshot?.capabilities.interrupt === true);
  const canDesktop = Boolean(liveStatus?.capabilities?.openDesktop);
  const recoveryActions = liveStatus?.capabilities?.recoveryActions ?? [];
  const canReloadMcp = recoveryActions.includes("reload-mcp");
  const canReopenDesktop = recoveryActions.includes("reopen-desktop");
  const hasQuotaScope = hasMemberQuotaScope(liveStatus);
  const snapshotMatchesLive =
    snapshot !== null &&
    snapshot.workspaceId === workspaceId &&
    snapshot.memberId === member.id &&
    (!liveStatus?.sessionId || !snapshot.sessionId || snapshot.sessionId === liveStatus.sessionId);
  const activeMetrics = isViewingPredecessor
    ? undefined
    : liveStatus !== undefined
      ? liveStatus.metrics
      : snapshotMatchesLive
        ? snapshot.metrics
        : undefined;

  const handleRecover = async (action: HarnessRecoveryAction, confirmed?: boolean) => {
    if (!onRecoverMember || busyAction) return;
    setBusyAction(action);
    try {
      const res = await onRecoverMember(member.id, action, confirmed);
      if (action === "reload-mcp" && res && !res.recovered && res.suggestedAction === "reopen-desktop" && canReopenDesktop) {
        setConfirmReopenDesktop(true);
      }
      if (action === "reopen-desktop") setConfirmReopenDesktop(false);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleRefreshQuota = async () => {
    if (!onRefreshQuota || busyAction) return;
    setBusyAction("quota");
    try {
      await onRefreshQuota(member.id);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleApplyFallback = async (identityId?: string) => {
    if (!onApplyFallback || busyAction || applyFallbackGuard.disabled) return;
    setBusyAction("fallback-apply");
    try {
      await onApplyFallback(member.id, identityId);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleRestoreFallback = async () => {
    if (!onRestoreFallback || busyAction || restoreFallbackGuard.disabled) return;
    setBusyAction("fallback-restore");
    try {
      await onRestoreFallback(member.id);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  useEffect(() => {
    if (!pendingTuiInterrupt || pendingTuiInterrupt.seq === lastPendingTuiSeqRef.current) return;
    lastPendingTuiSeqRef.current = pendingTuiInterrupt.seq;
    pendingTuiRecordIdRef.current = pendingTuiInterrupt.recordId;
    setSelectedRecord({ key: memberKey, recordId: pendingTuiInterrupt.recordId });
    setConfirmInterruptTui(true);
  }, [pendingTuiInterrupt, memberKey]);

  const handleEnterTui = async (interruptIfRunning = false) => {
    if (!onEnterTui || busyAction) return;
    const targetRecordId =
      (interruptIfRunning ? pendingTuiRecordIdRef.current : undefined) ?? selectedRecordId ?? undefined;
    if (!interruptIfRunning) {
      pendingTuiRecordIdRef.current = targetRecordId;
    }
    setBusyAction("enter-tui");
    try {
      const res = await onEnterTui(member.id, interruptIfRunning, targetRecordId);
      if (mountedRef.current && res?.needInterruptConfirm) {
        setConfirmInterruptTui(true);
      } else if (mountedRef.current) {
        pendingTuiRecordIdRef.current = undefined;
        setConfirmInterruptTui(false);
        onClearPendingTuiInterrupt?.();
        void loadContext({ silent: true });
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleExitTui = async () => {
    if (!onExitTui || busyAction) return;
    setBusyAction("exit-tui");
    try {
      await onExitTui(member.id);
      if (mountedRef.current) void loadContext({ silent: true });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const scopedSnapshot =
    snapshot && snapshot.workspaceId === workspaceId && snapshot.memberId === member.id
      ? snapshot
      : null;
  const matchedMemberIdentity = useMemo(
    () =>
      identities?.find(
        (item) =>
          (member.identity && item.ref.identity === member.identity) ||
          (!member.identity && member.harness && item.ref.harness === member.harness),
      ),
    [identities, member.identity, member.harness],
  );
  const memberTargetId =
    scopedSnapshot?.targetId ?? scopedSnapshot?.nativeCommands?.targetId ?? matchedMemberIdentity?.targetId;
  const effectiveNativeCommands = useMemo(
    () => resolveEffectiveNativeCommands(scopedSnapshot?.nativeCommands, memberTargetId, adapterCapabilities),
    [scopedSnapshot?.nativeCommands, memberTargetId, adapterCapabilities],
  );
  const memberTuiCaps = resolveTuiCapabilities(
    memberTargetId,
    adapterCapabilities,
    liveStatus?.capabilities,
    effectiveNativeCommands,
  );
  const canEnterMemberTui = Boolean(
    canOperateMember && onEnterTui && !tuiStatus && supportsTuiResume(memberTuiCaps),
  );

  const [directComposerEl, setDirectComposerEl] = useState<HTMLDivElement | null>(null);
  const slash = usePrivateSlash({
    scope: "member",
    scopeKey: `${memberKey}:${member.identity ?? member.harness ?? ""}:${memberTargetId ?? ""}`,
    draft,
    snapshot: effectiveNativeCommands,
    busy: state === "running" || sendingDirect || Boolean(tuiStatus),
    hasQuotesOrAttachments: false,
    onDraftChange: updateDraft,
    textareaRef: directTextareaRef,
    onExecuteCommand: executeDirectCommand,
    onOpenDesktop: (canDesktop || effectiveNativeCommands?.openDesktop) && onOpenDesktop ? () => onOpenDesktop(member.id) : undefined,
    alternativeActions: {
      ...(canEnterMemberTui ? { tui: () => void handleEnterTui(false) } : {}),
      ...(canOperateMember && isOnline ? { stop: () => void runMemberAction("stop") } : {}),
      ...(onEditMemberIdentity ? { config: () => onEditMemberIdentity(member.id) } : {}),
    },
    onStatus,
  });
  const origin = snapshot?.origin ?? (canDesktop ? "desktop" : "client");
  const activeViewMode = snapshot?.activeViewMode ?? (viewMode === "history" || origin === "desktop" ? "history" : "live");
  const canToggleSource = !isViewingPredecessor && origin === "client";

  const sourceBadge = isViewingPredecessor
    ? "历史前任 · 离线转述"
    : origin === "desktop"
      ? "原生桌面端 · 历史转述"
      : activeViewMode === "history"
        ? "应用内 Client · 历史转述"
        : "应用内 Client · 实时流";

  const memberOptions = useMemo(
    () =>
      members.map((item) => ({
        value: item.id,
        label: `${memberDisplayName(item, identities)}${item.disabled ? "（已停用）" : ""}`,
      })),
    [members],
  );

  const roleText = member.role?.trim() ?? "";
  const opsBusy = busyAction === "reload-mcp" || busyAction === "reopen-desktop" || busyAction === "quota";
  const opsItems: Array<{
    key: string;
    group: "ops" | "external";
    icon: string;
    label: string;
    disabled: boolean;
    onSelect: () => void;
  }> = [];
  if (canOperateMember && onRestartMember) {
    opsItems.push({
      key: "restart",
      group: "ops",
      icon: "refresh",
      label: "重启…",
      disabled: busyAction !== null,
      onSelect: () => {
        setMenuOpen(false);
        onRestartMember(member);
      },
    });
  }
  if (canOperateMember && onRecoverMember && canReloadMcp) {
    opsItems.push({
      key: "reload-mcp",
      group: "ops",
      icon: "settings",
      label: busyAction === "reload-mcp" ? "正在重载 MCP…" : "重载 MCP",
      disabled: busyAction !== null,
      onSelect: () => {
        setMenuOpen(false);
        void handleRecover("reload-mcp");
      },
    });
  }
  if (canOperateMember && onRecoverMember && canReopenDesktop) {
    opsItems.push({
      key: "reopen-desktop",
      group: "ops",
      icon: "desktop",
      label: busyAction === "reopen-desktop" ? "正在重开桌面端…" : "重开桌面端",
      disabled: busyAction !== null,
      onSelect: () => {
        setMenuOpen(false);
        setConfirmReopenDesktop(true);
      },
    });
  }
  if (canOperateMember && hasQuotaScope && liveStatus?.quota?.state !== "unsupported" && onRefreshQuota) {
    opsItems.push({
      key: "quota",
      group: "ops",
      icon: "refresh",
      label: busyAction === "quota" ? "正在刷新额度…" : "刷新额度",
      disabled: busyAction !== null,
      onSelect: () => {
        setMenuOpen(false);
        void handleRefreshQuota();
      },
    });
  }
  if (canOperateMember && canDesktop && onOpenDesktop) {
    opsItems.push({
      key: "open-desktop",
      group: "external",
      icon: "desktop",
      label: "桌面端",
      disabled: false,
      onSelect: () => {
        setMenuOpen(false);
        void onOpenDesktop(member.id);
      },
    });
  }
  if (canOperateMember && onOpenTerminal) {
    opsItems.push({
      key: "open-terminal",
      group: "external",
      icon: "terminal",
      label: "内嵌终端",
      disabled: false,
      onSelect: () => {
        setMenuOpen(false);
        void onOpenTerminal(member.id, "embedded");
      },
    });
    opsItems.push({
      key: "open-terminal-external",
      group: "external",
      icon: "terminal",
      label: "在外部终端打开",
      disabled: false,
      onSelect: () => {
        setMenuOpen(false);
        void onOpenTerminal(member.id, "external");
      },
    });
  }

  useEffect(() => {
    if (opsItems.length === 0 && menuOpen) setMenuOpen(false);
  }, [opsItems.length, menuOpen]);

  const handleOpsMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      menuAnchorRef.current?.focus();
      setMenuOpen(false);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(
      menuPopoverRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (!buttons.length) return;
    event.preventDefault();
    const cur = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") {
      buttons[0]?.focus();
    } else if (event.key === "End") {
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === "ArrowDown") {
      buttons[(cur + 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "ArrowUp") {
      buttons[(cur - 1 + buttons.length) % buttons.length]?.focus();
    }
  };

  const records = snapshot?.records ?? [];
  const recordOptions = useMemo(() => {
    let predecessorIndex = 0;
    return records.map((rec) => {
      const stamp = formatDocTime(rec.createdAt);
      if (rec.isCurrent) return { value: "", label: `当前会话${stamp ? ` · ${stamp}` : ""}` };
      predecessorIndex++;
      return { value: rec.id, label: `前任 #${predecessorIndex}${stamp ? ` · ${stamp}` : ""} (${rec.id.slice(0, 8)})` };
    });
  }, [records]);

  const latestNotice = recentNotices[recentNotices.length - 1];
  const latestNoticeMeta = latestNotice ? noticePresentation(latestNotice) : null;
  const fallbackStatus = liveStatus?.fallback;
  const fallbackOriginLabel = fallbackOriginDisplayLabel(fallbackStatus);
  const fallbackDecision = fallbackStatus?.decision;
  const isPrimaryUnavailable = canOperateMember && isPrimaryUnavailableDecision(fallbackDecision);
  const isQuotaExhausted =
    canOperateMember && !isPrimaryUnavailable && (liveStatus?.quota?.state === "exhausted" || Boolean(fallbackDecision));
  const showFallbackNotice = isQuotaExhausted || isPrimaryUnavailable;
  const showOriginRecovered = canOperateMember && Boolean(fallbackStatus?.active && fallbackStatus.originRecovered && onRestoreFallback);
  const latestNoticeRetryable = Boolean(latestNoticeMeta && (latestNoticeMeta.title === "运行异常（可重试）" || latestNoticeMeta.title === "同步提醒（可重试）"));
  const changeIdentityBtn = canOperateMember && onEditMemberIdentity
    ? <Button size="small" variant="quiet" onClick={() => onEditMemberIdentity(member.id)}>{showFallbackNotice ? t("written.fallback.card.changeOtherBtn", "更换其他身份") : "更换身份"}</Button>
    : null;
  const latestDirectFailure = !isViewingPredecessor ? directFailures[directFailures.length - 1] : undefined;
  const latestDirectPresentation = latestDirectFailure
    ? resolveDirectFailurePresentation(latestDirectFailure.outcome)
    : null;
  const latestFailedText = latestDirectFailure
    ? optimisticMessages.find((opt) => opt.messageId === latestDirectFailure.messageId)?.text
    : undefined;
  const latestDirectFailureText = latestDirectFailure && latestDirectPresentation
    ? (() => {
        const prefix = latestFailedText
          ? `「${latestFailedText.length > 36 ? `${latestFailedText.slice(0, 36)}…` : latestFailedText}」${latestDirectPresentation.summaryPrefix}：`
          : `消息 #${latestDirectFailure.messageId.slice(0, 8)} ${latestDirectPresentation.summaryPrefix}：`;
        const extraGuidance =
          latestDirectPresentation.guidance && !latestDirectFailure.error.includes("查看")
            ? ` ${latestDirectPresentation.guidance}`
            : "";
        return `${prefix}${latestDirectFailure.error}${extraGuidance}`;
      })()
    : null;
  const mergedMessages = useMemo(() => {
    const base =
      liveTurn && !isViewingPredecessor && activeViewMode === "live"
        ? messages.filter((m) => !(m.role === "assistant" && m.id === liveTurn.messageId))
        : messages;
    const seenUserIds = new Set(base.filter((m) => m.role === "user").map((m) => m.id));
    const optBubbles: HarnessMessage[] = optimisticMessages.map((opt) => {
      const pres = opt.failedReason ? resolveDirectFailurePresentation(opt.failedOutcome) : null;
      if (opt.messageId) seenUserIds.add(opt.messageId);
      return {
        id: opt.messageId ?? opt.localId,
        role: "user",
        createdAt: opt.createdAt,
        parts: opt.failedReason && pres
          ? [
              { type: "text", text: opt.text },
              { type: "notice", level: pres.bubbleLevel, code: "DIRECT_SEND_FAILED", text: `${pres.bubblePrefix}：${opt.failedReason}` },
            ]
          : [{ type: "text", text: opt.text }],
      };
    });
    const liveCreatedMs =
      liveTurn && !isViewingPredecessor && activeViewMode === "live" && liveTurn.createdAt
        ? Date.parse(liveTurn.createdAt)
        : Number.NaN;
    const queuedBubbles: HarnessMessage[] = !isViewingPredecessor && activeViewMode === "live"
      ? queuedMessages
          .filter((q) => !seenUserIds.has(q.messageId))
          .map((q, idx) => {
            const parsedMs = Date.parse(q.createdAt);
            const safeMs = Number.isFinite(liveCreatedMs)
              ? Math.max(Number.isFinite(parsedMs) ? parsedMs : liveCreatedMs, liveCreatedMs + 1 + idx)
              : Number.isFinite(parsedMs)
                ? parsedMs
                : Date.now() + idx;
            return {
              id: q.messageId,
              role: "user",
              createdAt: new Date(safeMs).toISOString(),
              parts: [{ type: "text", text: q.text }],
            };
          })
      : [];
    if (!optBubbles.length && !queuedBubbles.length) return base;
    return [...base, ...queuedBubbles, ...optBubbles];
  }, [messages, optimisticMessages, queuedMessages, liveTurn, isViewingPredecessor, activeViewMode]);

  const itemKeys = useMemo(() => mergedMessages.map((m) => m.id), [mergedMessages]);
  const activeLiveTurn = !isViewingPredecessor && activeViewMode === "live" ? liveTurn : null;
  const lastMerged = mergedMessages[mergedMessages.length - 1];
  const lastMergedLen = lastMerged
    ? lastMerged.parts.reduce((sum, p) => sum + ("text" in p && typeof p.text === "string" ? p.text.length : 1), 0)
    : 0;
  const activeLiveLen = activeLiveTurn
    ? activeLiveTurn.parts.reduce((sum, p) => sum + ("text" in p && typeof p.text === "string" ? p.text.length : 1), 0)
    : 0;
  const sessionKey = `member-ctx:${workspaceId}:${member.id}:${selectedRecordId ?? "current"}${
    activeViewMode === "history" ? ":history" : ""
  }`;
  const scrollAnchor = useChatScrollAnchor({
    sessionKey,
    scrollRef,
    itemKeys,
    ready: Boolean(snapshot) && !loading && loadedSessionKey === sessionKey,
    hasMoreOlder: truncated,
    liveSignal: `${lastMerged?.id ?? ""}:${lastMergedLen}:${activeLiveTurn?.status ?? ""}:${activeLiveLen}`,
    visible,
    active: visible && !roleOpen && !menuOpen && !confirmReopenDesktop && !confirmInterruptTui,
    modalScope: "dialog",
  });
  scrollAnchorRef.current = scrollAnchor;

  return (
    <div
      className="written-ctx-modal-backdrop"
      role="presentation"
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (dismissBackdropPointerRef.current) {
          clearOutsideDismissRef.current?.();
          return;
        }
        if (!roleOpen && !menuOpen) onClose();
      }}
    >
      <div
        className="written-ctx-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${displayName} 上下文与单独交流`}
      >
        <div className="written-ctx-modal-head">
          <div className="written-ctx-modal-identity">
            <FallbackAvatarBadge
              source={member}
              fallbackStatus={fallbackStatus}
              identities={identities}
              src={memberAvatar}
              name={displayName}
              size="m"
              tone="ink"
            />
            <div className="written-ctx-modal-titles">
              <div className="written-ctx-title-row">
                <h3 className="written-ctx-title">{displayName}</h3>
                <StatusBadge tone={statusTone(state)}>{statusLabel(state)}</StatusBadge>
                {tuiStatus && (
                  <span className="written-tui-pill">
                    <span className="written-tui-dot" aria-hidden="true" />
                    TUI 人工接管中
                  </span>
                )}
                {fallbackStatus?.active && (
                  <span
                    className={`written-ctx-fallback-pill${fallbackStatus.originRecovered ? " is-recovered" : ""}`}
                    title={
                      fallbackOriginLabel
                        ? t("written.fallback.badge.activeTip", "当前由原身份「{origin}」降级顶班中", { origin: fallbackOriginLabel })
                        : t("written.fallback.badge.activeTipPlain", "当前处于备选身份顶班状态")
                    }
                  >
                    {fallbackOriginLabel
                      ? t("written.fallback.badge.activeWithOrigin", "顶班中 · 原：{origin}", { origin: fallbackOriginLabel })
                      : t("written.fallback.badge.active", "顶班中")}
                  </span>
                )}
                <span className={`written-ctx-mode${activeViewMode === "live" && !isViewingPredecessor ? " is-live" : ""}`}>
                  {sourceBadge}
                </span>
                {member.disabled === true && <span className="written-disabled-pill">已停用</span>}
              </div>
              <div className="written-ctx-sub">
                <span className="written-ctx-meta-id" title={member.id}>
                  {matchedMemberIdentity?.name || t("written.memberCtx.memberRole", "席位成员")}
                </span>
                {snapshot?.targetId && (
                  <span className="written-ctx-meta-item" title={snapshot.targetId}>
                    · {formatTargetDisplayLabel(snapshot.targetId, matchedMemberIdentity?.name, t("written.identity.unnamedEngine", "未知引擎"))}
                  </span>
                )}
                <QuotaAlertPill quota={liveStatus?.quota} fullSnapshot={resolveFullQuotaSnapshotForProjected(liveStatus?.quota, quotaMap)} />
                {roleText && (
                  <>
                    <span className="written-ctx-role-snippet">· {roleText}</span>
                    <button
                      ref={roleAnchorRef}
                      type="button"
                      className="written-ctx-role-btn"
                      aria-expanded={roleOpen}
                      aria-haspopup="dialog"
                      onKeyDown={(e) => {
                        if (e.key === "Tab" && roleOpen) setRoleOpen(false);
                      }}
                      onClick={() => {
                        setMenuOpen(false);
                        setRoleOpen((v) => !v);
                      }}
                    >
                      职责
                    </button>
                  </>
                )}
                {(activeMetrics || liveStatus?.quota) && (
                  <MemberTelemetryChip
                    metrics={activeMetrics}
                    quota={liveStatus?.quota}
                    fullSnapshot={resolveFullQuotaSnapshotForProjected(liveStatus?.quota, quotaMap)}
                    variant="header"
                    hideInlineAlertQuota
                  />
                )}
              </div>
            </div>
          </div>

          <div className="written-ctx-modal-controls">
            {tuiStatus ? (
              <>
                {onExitTui && (
                  <Button
                    size="small"
                    variant="primary"
                    busy={busyAction === "exit-tui"}
                    disabled={busyAction !== null}
                    onClick={() => void handleExitTui()}
                  >
                    {busyAction === "exit-tui"
                      ? t("written.tui.exiting", "正在退出 TUI…")
                      : t("written.tui.returnToChat", "返回对话视图（退出 TUI）")}
                  </Button>
                )}
                <PaperTooltip label="关闭窗口">
                  <Button
                    size="small"
                    variant="quiet"
                    iconOnly
                    className="written-ctx-icon-btn"
                    aria-label="关闭窗口"
                    onClick={onClose}
                  >
                    <Icon name="close" />
                  </Button>
                </PaperTooltip>
              </>
            ) : (
              <>
                {members.length > 1 && (
                  <div className="written-ctx-switcher-select">
                    <Select
                      ariaLabel="切换成员"
                      options={memberOptions}
                      value={member.id}
                      onChange={(val) => {
                        setRoleOpen(false);
                        setMenuOpen(false);
                        onSelectMember(val);
                      }}
                    />
                  </div>
                )}

                {canToggleSource && (
                  <div className="written-ctx-source-toggle" role="group" aria-label="上下文来源">
                    <button
                      type="button"
                      className={activeViewMode === "live" ? "is-active" : undefined}
                      onClick={() => setViewMode("live")}
                    >
                      实时流
                    </button>
                    <button
                      type="button"
                      className={activeViewMode === "history" ? "is-active" : undefined}
                      onClick={() => setViewMode("history")}
                    >
                      历史转述
                    </button>
                  </div>
                )}

                {records.length > 1 && (
                  <div className="written-ctx-record-select">
                    <Select
                      ariaLabel="切换会话代际"
                      options={recordOptions}
                      value={selectedRecordId ?? ""}
                      onChange={(val) => setSelectedRecord(val ? { key: memberKey, recordId: val } : null)}
                    />
                  </div>
                )}

                <TranscriptLayoutToggle />

                {!isViewingPredecessor && member.disabled !== true && (
                  isOnline ? (
                    <Button size="small" variant="quiet" busy={busyAction === "stop"} onClick={() => void runMemberAction("stop")}>
                      停止
                    </Button>
                  ) : (
                    <Button size="small" variant="primary" busy={busyAction === "start"} onClick={() => void runMemberAction("start")}>
                      {state === "error" || state === "exited" || state === "unknown"
                        ? t("written.action.retryStart", "重试启动")
                        : t("written.action.start", "启动")}
                    </Button>
                  )
                )}
                {canInterrupt && (
                  <Button size="small" variant="danger" busy={busyAction === "interrupt"} onClick={() => void runMemberAction("interrupt")}>
                    急停
                  </Button>
                )}
                {canEnterMemberTui && (
                  <Button
                    size="small"
                    variant="quiet"
                    busy={busyAction === "enter-tui"}
                    disabled={busyAction !== null}
                    onClick={() => void handleEnterTui(false)}
                  >
                    <Icon name="terminal" />
                    <span>原生 TUI</span>
                  </Button>
                )}

                {opsItems.length > 0 && (
                  <PaperTooltip label={menuOpen ? "" : opsBusy ? "正在执行运维操作…" : "更多运维与入口"}>
                    <button
                      ref={menuAnchorRef}
                      type="button"
                      className="sp-button sp-button--quiet sp-button--small sp-button--icon written-ctx-icon-btn"
                      aria-label="更多运维与入口"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      aria-busy={opsBusy || undefined}
                      disabled={opsBusy}
                      onClick={() => {
                        setRoleOpen(false);
                        setMenuOpen((v) => !v);
                      }}
                    >
                      <Icon name="more" />
                    </button>
                  </PaperTooltip>
                )}

                <PaperTooltip label="刷新上下文">
                  <Button
                    size="small"
                    variant="quiet"
                    iconOnly
                    busy={loading}
                    className="written-ctx-icon-btn"
                    aria-label="刷新上下文"
                    onClick={() => void loadContext({ silent: false })}
                  >
                    <Icon name="refresh" />
                  </Button>
                </PaperTooltip>
                <PaperTooltip label="关闭（Esc）">
                  <Button
                    size="small"
                    variant="quiet"
                    iconOnly
                    className="written-ctx-icon-btn"
                    aria-label="关闭（Esc）"
                    onClick={onClose}
                  >
                    <Icon name="close" />
                  </Button>
                </PaperTooltip>
              </>
            )}
          </div>
        </div>

        {roleOpen && roleText && (
          <PopoverPortal>
            <div
              ref={rolePopoverRef}
              className="paper-popover written-ctx-role-popover"
              role="dialog"
              aria-label={`${displayName} 职责说明`}
            >
              <div className="written-ctx-role-popover-head">
                <span className="written-ctx-role-popover-title">{displayName} · 职责说明</span>
                <button
                  type="button"
                  className="written-ctx-role-popover-close"
                  aria-label="关闭职责说明"
                  onClick={() => closeRole(true)}
                >
                  <Icon name="close" />
                </button>
              </div>
              <p className="written-ctx-role-popover-body">{roleText}</p>
            </div>
          </PopoverPortal>
        )}

        {menuOpen && opsItems.length > 0 && (
          <PopoverPortal>
            <div
              ref={menuPopoverRef}
              className="paper-popover written-ctx-ops-menu"
              role="menu"
              aria-label={`${displayName} 运维与入口`}
              onKeyDown={handleOpsMenuKeyDown}
            >
              {opsItems.map((item, idx) => {
                const prev = idx > 0 ? opsItems[idx - 1] : null;
                const showSep = Boolean(prev && prev.group !== item.group);
                return (
                  <div key={item.key} role="none">
                    {showSep && <div className="written-ctx-ops-sep" role="separator" />}
                    <button
                      type="button"
                      role="menuitem"
                      className="written-ctx-ops-item"
                      disabled={item.disabled}
                      onClick={item.onSelect}
                    >
                      <Icon name={item.icon} />
                      <span>{item.label}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </PopoverPortal>
        )}

        {tuiStatus ? (
          <div className="written-inline-tui-host">
            {tuiStatus.terminalId ? (
              <EmbeddedTerminalView
                terminalId={tuiStatus.terminalId}
                title={`${displayName} · 原生 TUI`}
                subtitle={tuiStatus.mode === "attach" ? "活连接附着 · Esc 透传至终端" : "无损会话接管 · Esc 透传至终端"}
                visible={visible}
                onExit={() => void loadContext({ silent: true })}
                onError={(msg) => onStatus(msg, true)}
              />
            ) : (
              <div className="written-empty-center">
                <EmptyState center title="正在切入原生 TUI…" text={`正在准备「${displayName}」隔离终端会话。`} />
              </div>
            )}
          </div>
        ) : (
          <>
            {(error != null || showFallbackNotice || showOriginRecovered || reason || latestNotice || latestDirectFailureText || (snapshot?.historyNote && messages.length > 0)) && (
              <div className="written-ctx-notices">
                {error != null && !snapshot && (
                  <ActionableErrorNotice
                    error={error}
                    title="无法读取上下文"
                    overrides={WRITTEN_ERROR_OVERRIDES}
                    onRetry={() => void loadContext({ silent: false, reset: true, recordId: selectedRecordId, mode: viewMode })}
                  />
                )}
                {showFallbackNotice && (
                  <Notice
                    tone="warn"
                    title={
                      isPrimaryUnavailable
                        ? t("written.fallback.card.primaryUnavailableBadge", "主身份待配置")
                        : t("written.fallback.ctx.exhaustedTitle", "当前额度已耗尽")
                    }
                    text={(() => {
                      const base =
                        fallbackStatus && fallbackDecision
                          ? formatFallbackDecisionCopy(fallbackStatus, locale)
                          : t("written.fallback.ctx.exhaustedDefault", "该成员当前额度已用尽，可更换身份或等待额度重置后再继续。");
                      return applyFallbackGuard.reason !== "group_inactive"
                        ? base
                        : `${base} · ${t("written.fallback.card.groupInactiveShort", "请先恢复项目组后操作")}`;
                    })()}
                    actions={
                      <>
                        {fallbackDecision?.decision === "fallback" && fallbackDecision.recommendedFallback && onApplyFallback && (
                          <Button
                            size="small"
                            variant="primary"
                            busy={busyAction === "fallback-apply"}
                            disabled={busyAction !== null || applyFallbackGuard.disabled}
                            title={
                              applyFallbackGuard.reason === "group_inactive"
                                ? t("written.fallback.card.groupInactiveTip", "项目组未处于进行中，请先恢复项目组后再切换身份")
                                : applyFallbackGuard.reason === "member_busy"
                                  ? t("written.fallback.card.applyBusyTip", "该成员正在执行回合，空闲后可切换至备选身份")
                                  : undefined
                            }
                            onClick={() => void handleApplyFallback(fallbackDecision.recommendedFallback)}
                          >
                            {t("written.fallback.card.switchToBtn", "切换至 {target} 续跑", {
                              target: fallbackStatus?.recommendedLabel?.trim() || fallbackDecision.recommendedFallback,
                            })}
                          </Button>
                        )}
                        {changeIdentityBtn}
                        {hasQuotaScope && onRefreshQuota && (
                          <Button size="small" variant="quiet" busy={busyAction === "quota"} disabled={busyAction !== null} onClick={() => void handleRefreshQuota()}>
                            刷新额度
                          </Button>
                        )}
                      </>
                    }
                  />
                )}
                {showOriginRecovered && (
                  <Notice
                    tone="info"
                    title={t("written.fallback.ctx.recoveredTitle", "原身份额度已恢复")}
                    text={(() => {
                      const base = fallbackOriginLabel
                        ? t("written.fallback.ctx.recoveredNamed", "原身份「{origin}」当前可用，可随时切回原身份（不打断进行中的回合）。", {
                            origin: fallbackOriginLabel,
                          })
                        : t("written.fallback.ctx.recoveredPlain", "原身份当前可用，可随时切回原身份（不打断进行中的回合）。");
                      return restoreFallbackGuard.reason !== "group_inactive"
                        ? base
                        : `${base} · ${t("written.fallback.card.groupArchivedShort", "项目组已归档，无法操作")}`;
                    })()}
                    actions={
                      <Button
                        size="small"
                        variant="quiet"
                        busy={busyAction === "fallback-restore"}
                        disabled={busyAction !== null || restoreFallbackGuard.disabled}
                        title={
                          restoreFallbackGuard.reason === "group_inactive"
                            ? t("written.fallback.card.groupArchivedRestoreTip", "项目组已归档，无法切回原身份")
                            : restoreFallbackGuard.reason === "member_busy"
                              ? t("written.fallback.card.restoreBusyTip", "该成员正在执行回合，空闲后可切回原身份")
                              : undefined
                        }
                        onClick={() => void handleRestoreFallback()}
                      >
                        {t("written.fallback.card.restoreBtn", "切回原身份")}
                      </Button>
                    }
                  />
                )}
                {latestDirectFailureText && latestDirectPresentation && (
                  <Notice
                    tone={latestDirectPresentation.tone}
                    title={latestDirectPresentation.title}
                    text={latestDirectFailureText}
                    actions={
                      canOperateMember && ((latestDirectPresentation.allowRetry && latestFailedText && !isQuotaExhausted) || changeIdentityBtn)
                        ? (
                          <>
                            {latestDirectPresentation.allowRetry && latestFailedText && !isQuotaExhausted && (
                              <Button size="small" variant="quiet" busy={sendingDirect} disabled={sendingDirect} onClick={() => void handleDirectSubmit(latestFailedText)}>重试发送</Button>
                            )}
                            {changeIdentityBtn}
                          </>
                        )
                        : undefined
                    }
                  />
                )}
                {reason && (
                  <Notice
                    tone={state === "error" ? "error" : "warn"}
                    title={state === "error" ? "会话异常" : "状态提示"}
                    text={reason}
                    actions={canOperateMember && state === "error" ? <>{!isQuotaExhausted && <Button size="small" variant="quiet" busy={busyAction === "start"} disabled={busyAction !== null} onClick={() => void runMemberAction("start")}>重试启动</Button>}{changeIdentityBtn}</> : undefined}
                  />
                )}
                {latestNotice && latestNoticeMeta && (
                  <Notice
                    tone={latestNoticeMeta.tone}
                    title={latestNoticeMeta.title}
                    text={latestNotice.code ? `${latestNotice.text}（${latestNotice.code}）` : latestNotice.text}
                    actions={canOperateMember && (latestNoticeRetryable || latestNoticeMeta.title === "需用户处理") ? (
                      <>
                        {latestNoticeRetryable && !isQuotaExhausted && (
                          <Button size="small" variant="quiet" busy={busyAction === "start" || sendingDirect} disabled={busyAction !== null || sendingDirect} onClick={() => { if (!isOnline) void runMemberAction("start"); else if (latestDirectPresentation?.allowRetry && latestFailedText) void handleDirectSubmit(latestFailedText); else void loadContext({ silent: false }); }}>重试</Button>
                        )}
                        {changeIdentityBtn}
                      </>
                    ) : undefined}
                  />
                )}
                {snapshot?.historyNote && messages.length > 0 && <Notice tone="info" text={snapshot.historyNote} />}
              </div>
            )}

            <div className="cs-stage">
              <div
                ref={scrollRef}
                className="written-ctx-body paper-scroll-body"
                id="member-context-scroll"
                onScroll={scrollAnchor.handleScroll}
              >
                {loading && !snapshot ? (
                  <EmptyState center loading loadingText={`${t("written.memberCtx.loading", "正在加载成员上下文…")} ${displayName}`} />
                ) : (
                  <SessionTranscriptView
                    key={`${workspaceId}:${member.id}:${selectedRecordId ?? "current"}:${activeViewMode}`}
                    mode="history"
                    messages={mergedMessages}
                    liveTurn={activeLiveTurn}
                    hasOlder={truncated && Boolean(oldestId)}
                    loadingOlder={loadingOlder}
                    onLoadOlder={() => void handleLoadOlder()}
                    emptyText={snapshot?.historyNote || t("written.memberCtx.emptyHistory", "暂无会话上下文记录。下方可直接发起单独交流。")}
                    roleLabels={{ user: "单独发送 / 派发", assistant: displayName, system: "系统" }}
                    onOpenDesktop={
                      (canDesktop || effectiveNativeCommands?.openDesktop) && onOpenDesktop
                        ? async () => {
                            try {
                              await onOpenDesktop(member.id);
                            } catch (err) {
                              onStatus(formatVortexError(err), true);
                            }
                          }
                        : undefined
                    }
                    onInterrupt={
                      canOperateMember &&
                      (state === "running" ||
                        Boolean(activeLiveTurn && activeLiveTurn.status !== "error" && !activeLiveTurn.settled))
                        ? async () => {
                            try {
                              await runMemberAction(canInterrupt ? "interrupt" : "stop");
                            } catch (err) {
                              onStatus(formatVortexError(err), true);
                            }
                          }
                        : undefined
                    }
                  />
                )}
              </div>
              <ScrollToBottomButton
                visible={scrollAnchor.showButton}
                unreadCount={scrollAnchor.unreadCount}
                onClick={() => scrollAnchor.scrollToBottom({ behavior: "smooth" })}
              />
            </div>

            {!isViewingPredecessor && member.disabled !== true && (
              <div ref={setDirectComposerEl} className="written-ctx-composer">
                {slash.hasMenu && (
                  <SlashCommandMenu
                    anchorEl={directComposerEl}
                    sections={slash.sections}
                    activeIndex={slash.activeIndex}
                    onHover={slash.setActiveIndex}
                    onSelect={slash.applyMenuItem}
                    onClose={slash.dismissMenu}
                  />
                )}
                <textarea
                  ref={directTextareaRef}
                  className="written-ctx-input"
                  rows={2}
                  value={draft}
                  placeholder={`单独向「${displayName}」发消息（不发往群聊），或输入 / 使用换代与引擎原生能力…`}
                  onChange={(e) => {
                    updateDraft(e.target.value);
                    slash.notifyDraftChanged();
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (slash.handleKeyDown(e)) return;
                    if (isSendShortcutTriggered(e, sendShortcut)) {
                      e.preventDefault();
                      void handleDirectSubmit();
                    }
                  }}
                />
                <PrivateSlashFeedback controller={slash} />
                <div className="written-ctx-composer-foot">
                  <span className="written-ctx-composer-hint">
                    {slash.isSlashDraft
                      ? t("written.slash.execHint", "{key} 执行斜杠命令", { key: sendShortcutHintPair(sendShortcut) })
                      : `仅与「${displayName}」单独对话，不写入群聊记录 · ${sendShortcutHintPair(sendShortcut)}`}
                  </span>
                  <Button
                    size="small"
                    variant="primary"
                    busy={sendingDirect}
                    disabled={!draft.trim()}
                    onClick={() => void handleDirectSubmit()}
                  >
                    <Icon name="send" />
                    <span>{slash.isSlashDraft ? t("written.slash.execBtn", "执行") : "单独发送"}</span>
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmInterruptTui}
        title={`中断「${displayName}」当前回合并切入原生 TUI？`}
        text="该成员正在执行后台回合。中断当前回合后即可在内嵌终端中接管原会话，期间新消息将自动排队，退出 TUI 后自动恢复后台托管。"
        confirmLabel="中断并切入 TUI"
        cancelLabel="取消"
        busy={busyAction === "enter-tui"}
        onCancel={() => {
          if (busyAction !== "enter-tui") {
            pendingTuiRecordIdRef.current = undefined;
            setConfirmInterruptTui(false);
            onClearPendingTuiInterrupt?.();
          }
        }}
        onConfirm={() => void handleEnterTui(true)}
      />

      <ConfirmDialog
        open={confirmReopenDesktop}
        title={`确认重开「${displayName}」原生桌面端？`}
        text="将温和退出并重新启动对应的原生桌面应用以恢复工具连接，请确保桌面端中无未保存操作。"
        confirmLabel="确认重开"
        cancelLabel="取消"
        busy={busyAction === "reopen-desktop"}
        onCancel={() => {
          if (busyAction !== "reopen-desktop") setConfirmReopenDesktop(false);
        }}
        onConfirm={() => void handleRecover("reopen-desktop", true)}
      />
    </div>
  );
}
