import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  quotaScopeKey,
  type GatewayQuotaSnapshot,
  type QuotaGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import {
  useAutoQuotaRefresh,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  type AutoQuotaRefreshTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { classifyGroupSteerReceipt, mergeChatEventsBySeq } from "./chat-ux-helpers.js";
import { formatLifecycleChangeFeedback, type GroupSetLifecycleResult } from "./group-runtime-status.js";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  buildPrevQuotaCheckedAtMap,
  collectWorkspaceAutoQuotaDescriptors,
  formatQuotaRefreshFeedback,
  hasAnyPriorQuotaCache,
  hasPriorCacheForWorkspaceRefresh,
  isIncomingQuotaNotOlder,
  projectIncomingQuotaForIdentity,
  selectRefreshedWorkspaceQuotaKeys,
} from "./quota-auto-refresh.js";
import {
  groupLifecycle,
  memberDisplayName,
  type BoundaryApprovalRecord,
  type BusySendMode,
  type ChatListResponse,
  type ChatMessage,
  type DeliveryEvent,
  type Group,
  type GroupEvent,
  type GroupDetailResponse,
  type GroupSummary,
  type HarnessRecoverResult,
  type HarnessRecoveryAction,
  type MemberStatusItem,
  type MessagePart,
  type MessageQuote,
  type ProgressGetResponse,
  type ProgressRecord,
  type ProgressStepStatus,
  type TaskAssignResult,
  type TaskReassignResult,
  type TaskSetStatusResult,
} from "./types.js";
import { applySessionEventMetrics, type HarnessSessionEventPayload } from "./live-context.js";
import {
  sameActiveDeliveries,
  sameBoundaryApprovals,
  sameQueuedDeliveries,
  sameUnreportedTurns,
} from "./system-notice-pref.js";
import { useWorkspaceDocs } from "./useWorkspaceDocs.js";
import { createChatRefreshRunner } from "./chat-refresh.js";

export interface UseWorkspaceDataOptions {
  summary: GroupSummary;
  visible?: boolean;
  docsImmediate?: boolean;
  chatSignal: number;
  groupChangedSignal: number;
  docsSignal: number;
  progressSignal: number;
  statusSignal: number;
  onRefreshCatalog: (options?: { throwOnError?: boolean; includeQuota?: boolean }) => Promise<void>;
  onStatus: (text: string, error?: boolean) => void;
  onNotice: (notice: { tone: "info" | "warn" | "error"; text: string } | null) => void;
}

export function useWorkspaceData({
  summary,
  visible = true,
  docsImmediate = true,
  chatSignal,
  groupChangedSignal,
  docsSignal,
  progressSignal,
  statusSignal,
  onRefreshCatalog,
  onStatus,
  onNotice,
}: UseWorkspaceDataOptions) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { mergeQuotaSnapshots, identities, adapterCapabilities, quotaMap } = useWrittenIdentityContext();
  const workspaceId = summary.workspaceId;
  const [groupDetail, setGroupDetail] = useState<GroupDetailResponse | null>(null);
  const [chat, setChat] = useState<ChatListResponse | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Map<string, MemberStatusItem>>(new Map());
  const [statusesWorkspaceId, setStatusesWorkspaceId] = useState<string | null>(null);
  const [progress, setProgress] = useState<ProgressRecord | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);
  const [scrollSignal, setScrollSignal] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingOlderChat, setLoadingOlderChat] = useState(false);
  const [togglingLifecycle, setTogglingLifecycle] = useState(false);

  const wsLoadSeqRef = useRef(0);
  const chatRunner = useMemo(createChatRefreshRunner, []);
  const statusReqSeqRef = useRef(0);
  const refreshQuotaInFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const metricsPatchVerRef = useRef<Map<string, number>>(new Map());
  const chatRef = useRef<ChatListResponse | null>(null);
  const syncedSeqRef = useRef(0);
  const loadingOlderRef = useRef(false);
  const lastChatSignalsRef = useRef({ chatSignal, groupChangedSignal });
  const lastProgressSignal = useRef(progressSignal);
  const lastStatusSignal = useRef(statusSignal);
  const retryRef = useRef({ group: false, chat: false, fullChat: false, statuses: false, progress: false });

  const group: Group | null = chat?.group ?? groupDetail?.group ?? null;
  const groupRef = useRef(group);
  groupRef.current = group;

  const memberNames = useMemo(
    () => new Map((group?.members ?? []).map((m) => [m.id, memberDisplayName(m, identities)])),
    [group?.members, identities],
  );
  const memberNamesRef = useRef(memberNames);
  memberNamesRef.current = memberNames;

  const loadGroupDetail = useCallback(async () => {
    if (!bridge) return;
    const seq = wsLoadSeqRef.current;
    const data = await bridge.invoke<GroupDetailResponse>("groups.get", { workspaceId, includeWorktrees: false });
    if (seq !== wsLoadSeqRef.current) return;
    setGroupDetail(data);
  }, [bridge, workspaceId]);

  const readChat = useCallback(async ({ full }: { full: boolean }) => {
    if (!bridge) return;
    const seq = wsLoadSeqRef.current;
    const initial = !full && chatRef.current && syncedSeqRef.current > 0 ? chatRef.current : null;
    const requestedAfterSeq = initial ? syncedSeqRef.current : 0;
    let data: ChatListResponse;
    try {
      data = await bridge.invoke<ChatListResponse>(
        "chat.list",
        initial ? { workspaceId, afterSeq: requestedAfterSeq } : { workspaceId, limit: 100 },
      );
    } catch (err) {
      if (seq !== wsLoadSeqRef.current) return;
      if (!chatRef.current) setChatError(formatVortexError(err));
      throw err;
    }
    if (seq !== wsLoadSeqRef.current) return;
    setChatError(null);
    const serverMaxSeq = data.events.reduce((max, e) => (e.seq > max ? e.seq : max), 0);
    const latest = initial ? chatRef.current : null;
    syncedSeqRef.current = latest
      ? Math.max(syncedSeqRef.current, requestedAfterSeq, serverMaxSeq)
      : serverMaxSeq;
    let events = data.events;
    const sameGroup = Boolean(latest && JSON.stringify(latest.group) === JSON.stringify(data.group));
    if (latest) {
      const merged = mergeChatEventsBySeq(latest.events, data.events);
      if (
        !merged.changed &&
        sameGroup &&
        latest.sending.join(",") === data.sending.join(",") &&
        latest.steering.join(",") === data.steering.join(",") &&
        sameUnreportedTurns(latest.unreportedTurns, data.unreportedTurns) &&
        sameActiveDeliveries(latest.activeDeliveries, data.activeDeliveries) &&
        sameQueuedDeliveries(latest.queuedDeliveries, data.queuedDeliveries) &&
        sameBoundaryApprovals(latest.boundaryApprovals, data.boundaryApprovals)
      ) {
        retryRef.current.chat = false;
        return;
      }
      events = merged.events;
    }
    const hasFreshPreviews = Boolean(data.replyPreviews && Object.keys(data.replyPreviews).length > 0);
    const next: ChatListResponse = {
      ...data,
      group: sameGroup ? latest!.group : data.group,
      events,
      hasMore: latest ? latest.hasMore : data.hasMore,
      oldestSeq: latest?.oldestSeq ?? data.oldestSeq,
      totalMessages: data.totalMessages ?? latest?.totalMessages,
      replyPreviews: hasFreshPreviews
        ? { ...(latest?.replyPreviews ?? {}), ...data.replyPreviews }
        : latest?.replyPreviews,
    };
    chatRef.current = next;
    retryRef.current.chat = false;
    if (full) retryRef.current.fullChat = false;
    setChat(next);
  }, [bridge, workspaceId]);

  const loadChat = useCallback(
    (full = false) => chatRunner.run(workspaceId, { full }, readChat),
    [chatRunner, workspaceId, readChat],
  );

  const loadOlderChat = useCallback(async () => {
    if (!bridge || loadingOlderRef.current) return;
    const current = chatRef.current;
    const initialBeforeSeq = current?.oldestSeq ?? current?.events[0]?.seq;
    if (!current?.hasMore || !initialBeforeSeq) return;
    const seq = wsLoadSeqRef.current;
    loadingOlderRef.current = true;
    setLoadingOlderChat(true);
    try {
      let beforeSeq = initialBeforeSeq;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const older = await bridge.invoke<ChatListResponse>("chat.list", {
          workspaceId,
          beforeSeq,
          limit: 100,
        });
        if (seq !== wsLoadSeqRef.current) return;
        const latest = chatRef.current;
        if (!latest) return;
        const currentOldest = latest.oldestSeq ?? latest.events[0]?.seq;
        if (currentOldest !== beforeSeq) {
          // Concurrent full refresh shifted the window cursor (e.g. [101..200] -> [201..300]).
          // Discard mismatched older page so we never stitch a gap and drop the middle page.
          if (attempt === 0 && latest.hasMore && currentOldest) {
            beforeSeq = currentOldest;
            continue;
          }
          return;
        }
        const seen = new Set(latest.events.map((e) => e.seq));
        const prepend = older.events.filter((e) => !seen.has(e.seq) && e.seq < currentOldest);
        const nextOldest =
          older.oldestSeq ?? (prepend.length > 0 ? prepend[0]!.seq : latest.oldestSeq);
        const next: ChatListResponse = {
          ...latest,
          events: prepend.length ? [...prepend, ...latest.events] : latest.events,
          hasMore: Boolean(older.hasMore),
          oldestSeq: nextOldest,
          totalMessages: older.totalMessages ?? latest.totalMessages,
          replyPreviews: latest.replyPreviews || older.replyPreviews
            ? { ...(older.replyPreviews ?? {}), ...(latest.replyPreviews ?? {}) }
            : undefined,
          unreportedTurns: older.unreportedTurns ?? latest.unreportedTurns,
        };
        chatRef.current = next;
        setChat(next);
        return;
      }
    } catch (err) {
      if (seq === wsLoadSeqRef.current) onStatus(formatVortexError(err), true);
    } finally {
      loadingOlderRef.current = false;
      if (seq === wsLoadSeqRef.current) setLoadingOlderChat(false);
    }
  }, [bridge, workspaceId, onStatus]);

  const applyStatusRows = useCallback(
    (list: readonly MemberStatusItem[], patchSnap: ReadonlyMap<string, number>) => {
      setStatuses((prev) => {
        const next = new Map<string, MemberStatusItem>();
        for (const row of list) {
          const cur = prev.get(row.memberId);
          const patched =
            cur !== undefined &&
            Boolean(row.sessionId && cur.sessionId === row.sessionId) &&
            (metricsPatchVerRef.current.get(row.memberId) ?? 0) !== (patchSnap.get(row.memberId) ?? 0);
          next.set(
            row.memberId,
            patched ? (cur.metrics ? { ...row, metrics: cur.metrics } : { ...row, metrics: undefined }) : row,
          );
        }
        return next;
      });
    },
    [],
  );

  const loadStatuses = useCallback(async () => {
    if (!bridge) return;
    const seq = wsLoadSeqRef.current;
    const reqSeq = ++statusReqSeqRef.current;
    const patchSnap = new Map(metricsPatchVerRef.current);
    const rows = await bridge.invoke<MemberStatusItem[]>("members.status", { workspaceId });
    if (seq !== wsLoadSeqRef.current || reqSeq !== statusReqSeqRef.current) return;
    applyStatusRows(Array.isArray(rows) ? rows : [], patchSnap);
    setStatusesWorkspaceId(workspaceId);
  }, [bridge, workspaceId, applyStatusRows]);

  const refreshMemberStatuses = useCallback(() => {
    void loadStatuses().catch(() => onNotice({ tone: "warn", text: "成员状态刷新失败，请手动刷新。" }));
  }, [loadStatuses, onNotice]);

  const loadProgress = useCallback(async () => {
    if (!bridge) return;
    const seq = wsLoadSeqRef.current;
    try {
      const data = await bridge.invoke<ProgressGetResponse>("progress.get", { workspaceId });
      if (seq !== wsLoadSeqRef.current) return;
      setProgress(data.progress ?? null);
      setProgressError(data.error ?? null);
      return data.error ? undefined : data.progress ?? null;
    } catch (err) {
      if (seq !== wsLoadSeqRef.current) return;
      setProgressError(formatVortexError(err));
    }
  }, [bridge, workspaceId]);

  useEffect(() => {
    wsLoadSeqRef.current++;
    statusReqSeqRef.current++;
    metricsPatchVerRef.current.clear();
    loadingOlderRef.current = false;
    retryRef.current = { group: false, chat: false, fullChat: false, statuses: false, progress: false };
    setLoadingOlderChat(false);
    setGroupDetail(null);
    chatRef.current = null;
    syncedSeqRef.current = 0;
    setChat(null);
    setChatError(null);
    setStatuses(new Map());
    setStatusesWorkspaceId(null);
    setProgress(null);
    setProgressError(null);
    onNotice(null);

    void Promise.all([
      loadChat().catch((err) => {
        retryRef.current.chat = true;
        onStatus(formatVortexError(err), true);
        return loadGroupDetail()
          .then(() => { retryRef.current.group = false; })
          .catch(() => { retryRef.current.group = true; });
      }),
      loadStatuses().then(() => { retryRef.current.statuses = false; }).catch(() => { retryRef.current.statuses = true; }),
      loadProgress(),
    ]);
    return () => {
      wsLoadSeqRef.current++;
      chatRunner.cancel();
    };
  }, [workspaceId, loadGroupDetail, loadChat, loadStatuses, loadProgress, onStatus, onNotice, chatRunner]);

  const docs = useWorkspaceDocs(workspaceId, docsSignal, {
    immediate: docsImmediate,
    ready: Boolean(chat),
    delayMs: 120,
  });
  const { loadDocs } = docs;

  useUiEvent("throne.disconnected", () => {
    // A pending read from the old connection must not block the reconnect refresh.
    wsLoadSeqRef.current++;
    chatRunner.cancel();
    loadingOlderRef.current = false;
    setLoadingOlderChat(false);
  });

  useEffect(() => {
    const previous = lastChatSignalsRef.current;
    const full = groupChangedSignal !== previous.groupChangedSignal;
    if (!full && chatSignal === previous.chatSignal) return;
    lastChatSignalsRef.current = { chatSignal, groupChangedSignal };
    if (full) {
      void Promise.all([
        loadGroupDetail().then(() => { retryRef.current.group = false; }).catch((err) => {
          retryRef.current.group = true;
          onStatus(formatVortexError(err), true);
        }),
        loadChat(true).catch((err) => {
          retryRef.current.fullChat = true;
          onStatus(formatVortexError(err), true);
        }),
        loadStatuses().then(() => { retryRef.current.statuses = false; }).catch(() => { retryRef.current.statuses = true; }),
      ]);
    } else {
      void loadChat(false).catch((err) => {
        retryRef.current.chat = true;
        onStatus(formatVortexError(err), true);
      });
    }
  }, [chatSignal, groupChangedSignal, loadGroupDetail, loadChat, loadStatuses, onStatus]);

  useEffect(() => {
    if (lastProgressSignal.current === progressSignal) return;
    lastProgressSignal.current = progressSignal;
    void loadProgress().then((res) => {
      retryRef.current.progress = res === undefined;
    });
  }, [progressSignal, loadProgress]);

  useEffect(() => {
    if (lastStatusSignal.current === statusSignal) return;
    lastStatusSignal.current = statusSignal;
    void loadStatuses().then(() => { retryRef.current.statuses = false; }).catch(() => { retryRef.current.statuses = true; });
  }, [statusSignal, loadStatuses]);

  useUiEvent<HarnessSessionEventPayload>("harness.session.event", (payload) => {
    const sid = payload?.sessionId;
    const event = payload?.event;
    if (!sid || !event) return;
    if (
      event.type !== "metrics" &&
      event.type !== "turn-completed" &&
      event.type !== "turn-failed" &&
      event.type !== "session-closed"
    ) {
      return;
    }
    setStatuses((prev) => {
      for (const [memberId, item] of prev) {
        if (item.sessionId !== sid) continue;
        const { changed, metrics } = applySessionEventMetrics(item.metrics, event);
        if (!changed) return prev;
        metricsPatchVerRef.current.set(memberId, (metricsPatchVerRef.current.get(memberId) ?? 0) + 1);
        const next = new Map(prev);
        next.set(memberId, metrics ? { ...item, metrics } : { ...item, metrics: undefined });
        return next;
      }
      return prev;
    });
  });

  useUiEvent<{ visible?: boolean }>("shell.visibility", (payload) => {
    if (payload?.visible === false) return;
    const pending = retryRef.current;
    if (pending.group) {
      pending.group = false;
      void loadGroupDetail().catch((err) => {
        retryRef.current.group = true;
        onStatus(formatVortexError(err), true);
      });
    }
    if (pending.fullChat) {
      pending.fullChat = false;
      pending.chat = false;
      void loadChat(true).catch((err) => {
        retryRef.current.fullChat = true;
        onStatus(formatVortexError(err), true);
      });
    } else if (pending.chat) {
      pending.chat = false;
      void loadChat(false).catch((err) => {
        retryRef.current.chat = true;
        onStatus(formatVortexError(err), true);
      });
    }
    if (pending.statuses) {
      pending.statuses = false;
      void loadStatuses().catch(() => { retryRef.current.statuses = true; });
    }
    if (pending.progress) {
      pending.progress = false;
      void loadProgress().then((res) => {
        retryRef.current.progress = res === undefined;
      });
    }
  });

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadGroupDetail(), loadChat(true), loadStatuses(), loadDocs(), loadProgress(), onRefreshCatalog({ includeQuota: true })]);
      onStatus("已刷新项目组状态。");
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setRefreshing(false);
    }
  }, [loadGroupDetail, loadChat, loadStatuses, loadDocs, loadProgress, onRefreshCatalog, onStatus]);

  const toggleLifecycle = useCallback(async (): Promise<"active" | "paused" | null> => {
    if (!bridge || !groupRef.current) return null;
    const currentGroup = groupRef.current;
    const nextLifecycle = groupLifecycle(currentGroup) === "active" ? "paused" : "active";
    setTogglingLifecycle(true);
    try {
      const res = await bridge.invoke<GroupSetLifecycleResult>("groups.setLifecycle", {
        workspaceId,
        lifecycle: nextLifecycle,
      });
      await Promise.all([loadGroupDetail(), loadStatuses(), loadChat(), onRefreshCatalog()]);
      const feedback = formatLifecycleChangeFeedback(
        nextLifecycle,
        currentGroup.name || workspaceId,
        res,
      );
      onStatus(feedback.text, feedback.isError);
      return nextLifecycle;
    } catch (err) {
      onStatus(formatVortexError(err), true);
      return null;
    } finally {
      setTogglingLifecycle(false);
    }
  }, [bridge, workspaceId, loadGroupDetail, loadStatuses, loadChat, onRefreshCatalog, onStatus]);

  const checkSteerAlive = useCallback(
    async (memberId: string): Promise<boolean> => {
      if (!bridge) return false;
      try {
        const seq = wsLoadSeqRef.current;
        const reqSeq = ++statusReqSeqRef.current;
        const patchSnap = new Map(metricsPatchVerRef.current);
        const rows = await bridge.invoke<MemberStatusItem[]>("members.status", { workspaceId });
        const list = Array.isArray(rows) ? rows : [];
        if (seq === wsLoadSeqRef.current && reqSeq === statusReqSeqRef.current) {
          applyStatusRows(list, patchSnap);
        }
        return list.find((m) => m.memberId === memberId)?.status.state === "running";
      } catch {
        return true;
      }
    },
    [bridge, workspaceId, applyStatusRows],
  );

  const mergePersistedEvents = useCallback((incoming: readonly GroupEvent[]) => {
    const valid = incoming.filter((e): e is GroupEvent => Boolean(e && typeof e.seq === "number"));
    if (valid.length === 0) return;
    const latest = chatRef.current;
    if (!latest) return;
    const seen = new Set(latest.events.map((e) => e.seq));
    const merged = mergeChatEventsBySeq(latest.events, valid);
    if (!merged.changed) return;
    const addedMsgCount = valid.filter((e) => e.type === "message" && !seen.has(e.seq)).length;
    const next: ChatListResponse = {
      ...latest,
      events: merged.events,
      oldestSeq: latest.oldestSeq ?? merged.events[0]?.seq,
      ...(typeof latest.totalMessages === "number"
        ? { totalMessages: latest.totalMessages + addedMsgCount }
        : {}),
    };
    chatRef.current = next;
    setChat(next);
  }, []);

  const sendChat = useCallback(
    async (
      text: string,
      mentions: string[],
      replyTo?: string,
      parts?: MessagePart[],
      quotes?: MessageQuote[],
      attachments?: import("./types.js").ChatAttachmentItem[],
      options?: { busyMode?: BusySendMode; interruptMemberId?: string },
    ) => {
      if (!bridge) return;
      const hasQuotes = Boolean(quotes?.length);
      let res: {
        messageId?: string;
        seq?: number;
        message?: ChatMessage;
        deliveries?: DeliveryEvent[];
        interruptedMemberIds?: string[];
      } | undefined;
      try {
        res = await bridge.invoke("chat.send", {
          workspaceId,
          ...(text.trim() ? { text } : {}),
          ...(parts?.length ? { parts } : {}),
          mentions,
          ...(hasQuotes ? { quotes } : replyTo ? { replyTo } : {}),
          ...(attachments?.length ? { attachments } : {}),
          ...(options?.busyMode ? { busyMode: options.busyMode } : {}),
          ...(options?.interruptMemberId ? { interruptMemberId: options.interruptMemberId } : {}),
        });
      } catch (err) {
        onStatus(formatVortexError(err), true);
        throw err;
      }
      if (res?.message) {
        mergePersistedEvents([res.message, ...(res.deliveries ?? [])]);
      }
      if (options?.busyMode === "interrupt" && res?.interruptedMemberIds?.length) {
        onStatus(t("written.composer.toastInterruptedSent", "已打断上一回合并立即发送。"));
      }
      setScrollSignal((n) => n + 1);
      await Promise.all([
        loadChat().catch((err) => onStatus(formatVortexError(err), true)),
        loadStatuses().catch(() => undefined),
      ]);
    },
    [bridge, workspaceId, loadChat, loadStatuses, mergePersistedEvents, onStatus],
  );

  const steerChat = useCallback(
    async (memberId: string, text: string) => {
      if (!bridge) return;
      let res: { messageId?: string; seq?: number; message?: ChatMessage; deliveries?: DeliveryEvent[] } | undefined;
      try {
        res = await bridge.invoke("chat.steer", { workspaceId, memberId, text });
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        onNotice({ tone: "warn", text: msg });
        throw err;
      }
      if (res?.message) {
        mergePersistedEvents([res.message, ...(res.deliveries ?? [])]);
      }
      const receiptKind = classifyGroupSteerReceipt(res?.deliveries?.[0]);
      if (receiptKind === "steered") {
        onStatus(t("written.composer.toastSteered", "已中途插话注入当前回合。"));
      } else if (receiptKind === "submitting") {
        onStatus(t("written.composer.toastSteerSubmitting", "已提交插话请求，正在等待引擎回执…"));
      } else if (receiptKind === "unverified") {
        onStatus(t("written.composer.toastSteerUnverified", "插话已提交但结果待确认（不会自动重发），请留意当前回合状态。"));
      } else if (receiptKind === "queued") {
        onStatus(t("written.composer.toastSteerNotSentQueued", "当前未能立即插话，已转入排队等待。"));
      }
      setScrollSignal((n) => n + 1);
      await Promise.all([
        loadChat().catch((err) => onStatus(formatVortexError(err), true)),
        loadStatuses().catch(() => undefined),
      ]);
    },
    [bridge, workspaceId, loadChat, loadStatuses, mergePersistedEvents, onStatus, onNotice],
  );

  const resendMessage = useCallback(
    async (messageId: string, to: string, confirmUncertain?: boolean) => {
      if (!bridge) return;
      try {
        await bridge.invoke("chat.resend", { workspaceId, messageId, to, ...(confirmUncertain ? { confirmUncertain: true } : {}) });
        await loadChat();
        onStatus("已加入重发队列。");
      } catch (err) {
        onStatus(formatVortexError(err), true);
      }
    },
    [bridge, workspaceId, loadChat, onStatus],
  );

  const promoteQueuedChat = useCallback(
    async (messageId: string, to?: string) => {
      if (!bridge) return;
      try {
        const res = await bridge.invoke<{ promoted?: boolean; interrupted?: boolean }>("chat.promoteQueued", {
          workspaceId,
          messageId,
          ...(to ? { to } : {}),
        });
        onStatus(
          res?.interrupted === true
            ? t("written.queue.promoteDone", "已打断当前回合，正在优先发送该条消息。")
            : t("written.queue.promoteQueuedHead", "已将该条消息提至队首，当前回合结束后将优先发送。"),
        );
        await Promise.all([
          loadChat().catch(() => undefined),
          loadStatuses().catch(() => undefined),
        ]);
      } catch (err) {
        onStatus(formatVortexError(err), true);
        void loadChat().catch(() => undefined);
      }
    },
    [bridge, workspaceId, loadChat, loadStatuses, onStatus],
  );

  const cancelQueuedChat = useCallback(
    async (messageId: string, to?: string): Promise<ChatMessage | null> => {
      if (!bridge) return null;
      try {
        const res = await bridge.invoke<{ message?: ChatMessage }>("chat.cancelQueued", {
          workspaceId,
          messageId,
          ...(to ? { to } : {}),
        });
        await loadChat().catch(() => undefined);
        return res?.message ?? null;
      } catch (err) {
        onStatus(formatVortexError(err), true);
        void loadChat().catch(() => undefined);
        return null;
      }
    },
    [bridge, workspaceId, loadChat, onStatus],
  );

  const decideBoundaryApproval = useCallback(
    async (approvalId: string, decision: "approve" | "reject") => {
      if (!bridge) return;
      try {
        await bridge.invoke<{ item?: BoundaryApprovalRecord }>("groups.boundaryApprovals.decide", {
          workspaceId,
          approvalId,
          decision,
        });
        onStatus(
          decision === "approve"
            ? t("written.boundary.approvedToast", "已批准跨界权限申请，已更新工作区策略并通知成员继续。")
            : t("written.boundary.rejectedToast", "已拒绝该条跨界权限申请。"),
        );
        await Promise.all([
          loadGroupDetail().catch(() => undefined),
          loadChat(true).catch(() => undefined),
          loadStatuses().catch(() => undefined),
          onRefreshCatalog().catch(() => undefined),
        ]);
      } catch (err) {
        onStatus(formatVortexError(err), true);
        void loadChat(true).catch(() => undefined);
      }
    },
    [bridge, workspaceId, loadGroupDetail, loadChat, loadStatuses, onRefreshCatalog, onStatus],
  );

  const startMember = useCallback(
    async (memberId: string): Promise<boolean> => {
      if (!bridge) return false;
      try {
        await bridge.invoke("members.start", { workspaceId, memberId });
        await loadStatuses();
        onStatus(
          t("written.members.toastStarted", "已启动成员「{name}」。", {
            name: memberNamesRef.current.get(memberId) ?? memberId,
          }),
        );
        return true;
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        onNotice({ tone: "error", text: msg });
        return false;
      }
    },
    [bridge, workspaceId, loadStatuses, onStatus, onNotice],
  );

  const stopMember = useCallback(
    async (memberId: string, opts?: { reason?: "clear_error" }) => {
      if (!bridge) return;
      try {
        await bridge.invoke("members.stop", { workspaceId, memberId });
        await loadStatuses();
        const name = memberNamesRef.current.get(memberId) ?? memberId;
        if (opts?.reason === "clear_error") {
          onStatus(
            t("written.members.toastErrorCleared", "已清除「{name}」的异常，成员已回到待命。", {
              name,
            }),
          );
        } else {
          onStatus(t("written.members.toastStopped", "已停止成员「{name}」。", { name }));
        }
      } catch (err) {
        onStatus(formatVortexError(err), true);
      }
    },
    [bridge, workspaceId, loadStatuses, onStatus],
  );

  const interruptMember = useCallback(
    async (memberId: string) => {
      if (!bridge) return;
      const label = memberNamesRef.current.get(memberId) ?? memberId;
      try {
        const res = await bridge.invoke<{ interrupted?: boolean }>("members.interrupt", { workspaceId, memberId });
        onStatus(res?.interrupted ? `已向「${label}」发送急停中断请求。` : `「${label}」当前未在运行，无需中断。`);
        refreshMemberStatuses();
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        onNotice({ tone: "warn", text: msg });
      }
    },
    [bridge, workspaceId, refreshMemberStatuses, onStatus, onNotice],
  );

  const recoverMember = useCallback(
    async (memberId: string, action: HarnessRecoveryAction, confirmed?: boolean): Promise<HarnessRecoverResult | null> => {
      if (!bridge) return null;
      const label = memberNamesRef.current.get(memberId) ?? memberId;
      try {
        const res = await bridge.invoke<HarnessRecoverResult>("members.recover", {
          workspaceId,
          memberId,
          action,
          ...(confirmed === undefined ? {} : { confirmed }),
        });
        if (res.recovered) {
          onStatus(
            action === "reopen-desktop"
              ? `已温和重开「${label}」原生桌面端并尝试重连。`
              : `已为「${label}」重载工具连接。`,
          );
        } else {
          const rawTool = (res as unknown as { toolName?: unknown }).toolName;
          const conflictTool = typeof rawTool === "string" ? rawTool.trim() : "";
          const reasonMap: Record<string, string> = {
            BRIDGE_DISCONNECTED: `「${label}」桌面桥接尚未连接，请确认重开原生桌面端恢复。`,
            BRIDGE_RECONNECT_PENDING: `「${label}」桌面端已重新拉起，桥接仍在重连中，请稍候刷新状态。`,
            HOST_MCP_NAME_CONFLICT: conflictTool
              ? `「${label}」的工具没能重新载入，因为有两个 MCP 工具都叫「${conflictTool}」。请到该成员的工具设置和「工具」中检查同名项，改名或停用一个后再重载。`
              : `「${label}」的工具没能重新载入，因为存在同名 MCP 工具冲突。请到该成员的工具设置和「工具」中检查同名项，改名或停用一个后再重载。`,
          };
          const text =
            (res.reason && reasonMap[res.reason]) ||
            `「${label}」未能自动恢复。请打开成员面板查看当前状态，必要时手动重启该成员。`;
          onStatus(text, true);
          if (!res.suggestedAction) onNotice({ tone: "warn", text });
        }
        refreshMemberStatuses();
        return res;
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        onNotice({ tone: "error", text: msg });
        return null;
      }
    },
    [bridge, workspaceId, refreshMemberStatuses, onStatus, onNotice],
  );

  const restartMember = useCallback(
    async (memberId: string, opts: { newSession?: boolean; handoffNote?: string }) => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      const label = memberNamesRef.current.get(memberId) ?? memberId;
      const note = opts.handoffNote?.trim();
      const res = await bridge.invoke<{ resumed?: boolean; handoffMessageId?: string }>("members.restart", {
        workspaceId,
        memberId,
        ...(opts.newSession ? { newSession: true } : {}),
        ...(note ? { handoffNote: note } : {}),
      });
      onStatus(
        res?.handoffMessageId
          ? `已换代重启「${label}」，交接事项已加入群聊投递队列。`
          : res?.resumed
            ? `已原位重启「${label}」并续接原会话。`
            : `已换代重启「${label}」并开启新会话。`,
      );
      refreshMemberStatuses();
      if (res?.handoffMessageId) {
        void loadChat().catch(() => onNotice({ tone: "warn", text: "群聊刷新失败，请手动刷新。" }));
      }
    },
    [bridge, workspaceId, refreshMemberStatuses, loadChat, onStatus, onNotice],
  );

  const setMemberDisabled = useCallback(
    async (memberId: string, disabled: boolean) => {
      if (!bridge) return;
      try {
        await bridge.invoke("members.setDisabled", { workspaceId, memberId, disabled });
        await Promise.all([loadGroupDetail(), loadChat(), loadStatuses(), onRefreshCatalog()]);
        const label = memberNamesRef.current.get(memberId) ?? memberId;
        onStatus(disabled ? `已停用成员「${label}」并收纳至已停用区。` : `已重新启用成员「${label}」。`);
      } catch (err) {
        onStatus(formatVortexError(err), true);
      }
    },
    [bridge, workspaceId, loadGroupDetail, loadChat, loadStatuses, onRefreshCatalog, onStatus],
  );

  const removeMember = useCallback(
    async (memberId: string) => {
      if (!bridge || !groupRef.current) return;
      const current = groupRef.current;
      try {
        await bridge.invoke("groups.update", {
          workspaceId,
          group: { ...current, members: current.members.filter((m) => m.id !== memberId) },
        });
        await Promise.all([loadGroupDetail(), loadChat(), loadStatuses(), onRefreshCatalog()]);
        onStatus(`已彻底移出成员「${memberNamesRef.current.get(memberId) ?? memberId}」（已保留磁盘 worktree）。`);
      } catch (err) {
        onStatus(formatVortexError(err), true);
      }
    },
    [bridge, workspaceId, loadGroupDetail, loadChat, loadStatuses, onRefreshCatalog, onStatus],
  );

  const openDesktop = useCallback(async (memberId: string) => {
    if (!bridge) return;
    try {
      const res = await bridge.invoke<{ opened?: boolean; directoryApplied?: boolean }>("members.openDesktop", { workspaceId, memberId });
      const name = memberNamesRef.current.get(memberId) ?? memberId;
      onStatus(
        res?.directoryApplied === false
          ? `已打开「${name}」原生桌面端主窗口（该桌面端暂不支持直接定位工作区目录）。`
          : `已打开「${name}」原生桌面端。`,
      );
    }
    catch (err) { onStatus(formatVortexError(err), true); }
  }, [bridge, workspaceId, onStatus]);

  const openTerminal = useCallback(async (memberId: string, mode?: "embedded" | "external") => {
    if (!bridge) return;
    try {
      await bridge.invoke("members.openTerminal", { workspaceId, memberId, ...(mode ? { mode } : {}) });
      onStatus(
        mode === "external"
          ? `已在外部终端打开「${memberNamesRef.current.get(memberId) ?? memberId}」。`
          : `已打开「${memberNamesRef.current.get(memberId) ?? memberId}」内嵌终端。`,
      );
    } catch (err) {
      onStatus(formatVortexError(err), true);
    }
  }, [bridge, workspaceId, onStatus]);

  const enterTui = useCallback(
    async (
      memberId: string,
      interruptIfRunning = false,
      recordId?: string,
    ): Promise<{ needInterruptConfirm?: boolean }> => {
      if (!bridge) return {};
      try {
        await bridge.invoke("members.enterTui", {
          workspaceId,
          memberId,
          ...(interruptIfRunning ? { interruptIfRunning: true } : {}),
          ...(recordId ? { recordId } : {}),
        });
        await loadStatuses();
        onStatus(`已切入「${memberNamesRef.current.get(memberId) ?? memberId}」原生 TUI 人工接管，退出后自动恢复后台托管。`);
        return {};
      } catch (err) {
        const code = (err as { details?: { code?: string } } | null)?.details?.code;
        if (!interruptIfRunning && code === "MEMBER_TURN_RUNNING") {
          return { needInterruptConfirm: true };
        }
        onStatus(formatVortexError(err), true);
        return {};
      }
    },
    [bridge, workspaceId, loadStatuses, onStatus],
  );

  const exitTui = useCallback(
    async (memberId: string) => {
      if (!bridge) return;
      try {
        await bridge.invoke("members.exitTui", { workspaceId, memberId });
        await loadStatuses();
        onStatus(`已结束「${memberNamesRef.current.get(memberId) ?? memberId}」TUI 接管并交回后台托管。`);
      } catch (err) {
        onStatus(formatVortexError(err), true);
      }
    },
    [bridge, workspaceId, loadStatuses, onStatus],
  );

  const autoQuotaTargets = useMemo<AutoQuotaRefreshTarget[]>(() => {
    if (!bridge) return [];
    const descriptors = collectWorkspaceAutoQuotaDescriptors({
      group,
      statuses,
      identities,
      adapterCapabilities,
      quotaMap,
    });
    return descriptors.map((desc) => ({
      key: desc.key,
      tier: desc.tier,
      checkedAt: desc.checkedAt,
      resetsAt: desc.resetsAt,
      refresh: async () => {
        const seq = wsLoadSeqRef.current;
        const res = await bridge.invoke<QuotaGetResult>("quota.refresh", {
          scope: desc.scope.scope,
          scopeId: desc.scope.id,
          ...(desc.scope.bucket ? { bucket: desc.scope.bucket } : {}),
          auto: true,
        });
        const snap = res?.snapshot ?? null;
        if (snap) {
          mergeQuotaSnapshots?.([snap]);
          if (seq === wsLoadSeqRef.current) {
            const membersById = new Map((group?.members ?? []).map((m) => [m.id, m]));
            const nowMs = Date.now();
            setStatuses((prev) => {
              let changed = false;
              const next = new Map(prev);
              for (const [mId, item] of prev) {
                const matchScope =
                  item.quotaScope?.scope === desc.scope.scope &&
                  item.quotaScope?.id === desc.scope.id &&
                  (item.quotaScope?.bucket ?? undefined) === (desc.scope.bucket ?? undefined);
                const matchGateway =
                  desc.scope.scope === "gateway" && item.gatewayId === desc.scope.id;
                if (!matchScope && !matchGateway) continue;
                const member = membersById.get(mId);
                const matchedIdentity = member
                  ? identities?.find(
                      (idItem) =>
                        (member.identity && !idItem.default && idItem.ref?.identity === member.identity) ||
                        (!member.identity &&
                          member.harness &&
                          (idItem.ref?.harness === member.harness || idItem.harnessId === member.harness)),
                    )
                  : undefined;
                const projected = projectIncomingQuotaForIdentity(snap, matchedIdentity, nowMs);
                if (!isIncomingQuotaNotOlder(item.quota?.checkedAt, projected.checkedAt)) continue;
                if (
                  item.quota?.checkedAt === projected.checkedAt &&
                  item.quota?.state === projected.state &&
                  (item.quota?.windows?.length ?? 0) === (projected.windows?.length ?? 0)
                ) {
                  continue;
                }
                next.set(mId, { ...item, quota: projected });
                changed = true;
              }
              return changed ? next : prev;
            });
          }
        }
        return snap?.checkedAt ?? null;
      },
    }));
  }, [adapterCapabilities, bridge, group, identities, mergeQuotaSnapshots, quotaMap, statuses]);

  const autoQuota = useAutoQuotaRefresh({
    active: visible && Boolean(group),
    targets: autoQuotaTargets,
  });

  const refreshQuota = useCallback(
    async (memberId?: string) => {
      if (!bridge) return;
      const key = `${workspaceId}:${memberId ?? "*"}`;
      const active =
        refreshQuotaInFlightRef.current.get(key) ??
        (memberId ? refreshQuotaInFlightRef.current.get(`${workspaceId}:*`) : undefined);
      if (active) return active;
      const seq = wsLoadSeqRef.current;
      const task: Promise<void> = (async () => {
        try {
          const descriptors = collectWorkspaceAutoQuotaDescriptors({
            group,
            statuses,
            identities,
            adapterCapabilities,
            quotaMap,
          });
          const prevCheckedAtByKey = buildPrevQuotaCheckedAtMap({
            descriptors,
            statuses,
            quotaMap,
          });
          const descriptorCheckedAt = new Map(descriptors.map((desc) => [desc.key, desc.checkedAt]));
          const fallbackHasPriorCache = hasAnyPriorQuotaCache(descriptorCheckedAt);
          const res = await bridge.invoke<{
            snapshots?: (UnifiedQuotaSnapshot | GatewayQuotaSnapshot)[];
            attemptedKeys?: string[];
            failedKeys?: string[];
          }>(
            "members.quota.refresh",
            {
              workspaceId,
              ...(memberId ? { memberId } : {}),
            },
          );
          const attemptedKeys = Array.isArray(res?.attemptedKeys) ? res.attemptedKeys : null;
          const failedKeySet = new Set(Array.isArray(res?.failedKeys) ? res.failedKeys : []);
          let freshCount = 0;
          if (Array.isArray(res?.snapshots) && res.snapshots.length > 0) {
            mergeQuotaSnapshots?.(res.snapshots);
            const refreshedKeys = selectRefreshedWorkspaceQuotaKeys(res.snapshots, prevCheckedAtByKey).filter(
              (refreshedKey) => !failedKeySet.has(refreshedKey),
            );
            freshCount = refreshedKeys.length;
            for (const refreshedKey of refreshedKeys) {
              autoQuota.markRefreshed(refreshedKey);
            }
          }
          if (seq !== wsLoadSeqRef.current) return;
          await loadStatuses();
          if (seq !== wsLoadSeqRef.current) return;
          const total = attemptedKeys
            ? attemptedKeys.length
            : Array.isArray(res?.snapshots)
              ? res.snapshots.length
              : 0;
          const hasPriorCache = hasPriorCacheForWorkspaceRefresh(
            res?.snapshots,
            prevCheckedAtByKey,
            fallbackHasPriorCache,
            attemptedKeys ?? undefined,
          );
          const feedback = formatQuotaRefreshFeedback({
            target: "members",
            totalSnapshots: total,
            freshCount,
            failedCount: failedKeySet.size,
            hasPriorCache,
          });
          onStatus(feedback.text, feedback.error);
          toast.push({ tone: feedback.error ? "warn" : "ok", text: feedback.text });
        } catch (err) {
          if (seq === wsLoadSeqRef.current) {
            const msg = formatVortexError(err);
            onStatus(msg, true);
            toast.push({ tone: "error", text: msg });
          }
        }
      })().finally(() => {
        if (refreshQuotaInFlightRef.current.get(key) === task) {
          refreshQuotaInFlightRef.current.delete(key);
        }
      });
      refreshQuotaInFlightRef.current.set(key, task);
      return task;
    },
    [adapterCapabilities, autoQuota, bridge, group, identities, loadStatuses, mergeQuotaSnapshots, onStatus, quotaMap, statuses, toast, workspaceId],
  );

  const applyMemberFallback = useCallback(
    async (memberId: string, identityId?: string) => {
      if (!bridge) return;
      const label = memberNamesRef.current.get(memberId) ?? memberId;
      try {
        await bridge.invoke("members.fallback.apply", {
          workspaceId,
          memberId,
          ...(identityId ? { identityId } : {}),
        });
        await Promise.all([loadGroupDetail(), loadChat(), loadStatuses(), onRefreshCatalog()]);
        onStatus(t("written.fallback.toast.applied", "已将「{name}」切换至备选身份续跑。", { name: label }));
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        onNotice({ tone: "warn", text: msg });
        void loadStatuses().catch(() => undefined);
      }
    },
    [bridge, workspaceId, loadGroupDetail, loadChat, loadStatuses, onRefreshCatalog, onStatus, onNotice],
  );

  const restoreMemberFallback = useCallback(
    async (memberId: string) => {
      if (!bridge) return;
      const label = memberNamesRef.current.get(memberId) ?? memberId;
      try {
        await bridge.invoke("members.fallback.restore", { workspaceId, memberId });
        await Promise.all([loadGroupDetail(), loadChat(), loadStatuses(), onRefreshCatalog()]);
        onStatus(t("written.fallback.toast.restored", "已将「{name}」切回原身份。", { name: label }));
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        onNotice({ tone: "warn", text: msg });
        void loadStatuses().catch(() => undefined);
      }
    },
    [bridge, workspaceId, loadGroupDetail, loadChat, loadStatuses, onRefreshCatalog, onStatus, onNotice],
  );

  const saveProgress = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!bridge) return;
      const res = await bridge.invoke<{ progress: ProgressRecord }>("progress.set", { workspaceId, progress: patch });
      setProgress(res.progress);
      setProgressError(null);
      onStatus("项目实时进展已保存。");
    },
    [bridge, workspaceId, onStatus],
  );

  const clearProgress = useCallback(async () => {
    if (!bridge) return;
    try {
      await bridge.invoke("progress.clear", { workspaceId });
      setProgress(null);
      setProgressError(null);
      onStatus("已清空项目组实时进展。");
    } catch (err) {
      onStatus(formatVortexError(err), true);
    }
  }, [bridge, workspaceId, onStatus]);

  const assignTask = useCallback(
    async (input: { title: string; owner: string; note?: string; doc?: string; status?: "queued" | "in_progress"; notify?: boolean }) => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      const res = await bridge.invoke<TaskAssignResult>("tasks.assign", { workspaceId, ...input });
      setProgress(res.progress);
      setProgressError(null);
      const ownerLabel = memberNamesRef.current.get(input.owner) ?? input.owner;
      onStatus(
        res.message
          ? `已交办任务 #${res.step.id}「${res.step.title}」给「${ownerLabel}」。`
          : `已添加任务 #${res.step.id}「${res.step.title}」到进展栏。`,
      );
      refreshMemberStatuses();
      if (res.message) {
        setScrollSignal((n) => n + 1);
        void loadChat().catch(() => onNotice({ tone: "warn", text: "群聊刷新失败，请手动刷新。" }));
      }
      return res;
    },
    [bridge, workspaceId, refreshMemberStatuses, loadChat, onStatus, onNotice],
  );

  const reassignTask = useCallback(
    async (input: { stepId: string; owner: string; note?: string; notify?: boolean }) => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      const res = await bridge.invoke<TaskReassignResult>("tasks.reassign", { workspaceId, ...input });
      setProgress(res.progress);
      setProgressError(null);
      const ownerLabel = memberNamesRef.current.get(input.owner) ?? input.owner;
      onStatus(`已将任务 #${res.step.id}「${res.step.title}」改派给「${ownerLabel}」。`);
      refreshMemberStatuses();
      if (res.message) {
        setScrollSignal((n) => n + 1);
        void loadChat().catch(() => onNotice({ tone: "warn", text: "群聊刷新失败，请手动刷新。" }));
      }
      return res;
    },
    [bridge, workspaceId, refreshMemberStatuses, loadChat, onStatus, onNotice],
  );

  const setTaskStatus = useCallback(
    async (input: { stepId: string; status?: ProgressStepStatus; note?: string; startOwner?: boolean; expectedOwner?: string }) => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      const res = await bridge.invoke<TaskSetStatusResult>("tasks.setStatus", { workspaceId, ...input });
      setProgress(res.progress);
      setProgressError(null);
      onStatus(
        res.started
          ? `已启动负责人并将任务 #${res.step.id}「${res.step.title}」标为进行中。`
          : `已更新任务 #${res.step.id}「${res.step.title}」状态。`,
      );
      if (res.started) refreshMemberStatuses();
      return res;
    },
    [bridge, workspaceId, refreshMemberStatuses, onStatus],
  );

  const directSendMember = useCallback(
    async (
      memberId: string,
      text: string,
      commandMode?: import("./types.js").PrivateCommandMode,
    ): Promise<{
      sent: boolean;
      mode?: "steer" | "send" | "queued";
      sessionId?: string;
      messageId?: string;
      commandResult?: import("./types.js").PrivateCommandResult;
    }> => {
      if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
      const res = await bridge.invoke<{
        sent: boolean;
        mode?: "steer" | "send" | "queued";
        sessionId?: string;
        messageId?: string;
        commandResult?: import("./types.js").PrivateCommandResult;
      }>("members.directSend", {
        workspaceId,
        memberId,
        text,
        ...(commandMode ? { commandMode } : {}),
      });
      refreshMemberStatuses();
      return res;
    },
    [bridge, workspaceId, refreshMemberStatuses],
  );

  const updateGroup = useCallback(
    async (wsId: string, nextGroup: Group) => {
      if (!bridge) return;
      await bridge.invoke("groups.update", { workspaceId: wsId, group: nextGroup });
      await Promise.all([loadGroupDetail(), loadChat(), loadStatuses(), onRefreshCatalog()]);
      onStatus("项目组设置已保存。");
    },
    [bridge, loadGroupDetail, loadChat, loadStatuses, onRefreshCatalog, onStatus],
  );

  const boundaryApprovals = useMemo<BoundaryApprovalRecord[]>(
    () => chat?.boundaryApprovals ?? [],
    [chat?.boundaryApprovals],
  );

  const statusesLoaded = statusesWorkspaceId === workspaceId;

  return useMemo(
    () => ({
      group, memberNames, chat, chatError, boundaryApprovals, statuses, statusesLoaded,
      ...docs,
      progress, progressError, scrollSignal, refreshing, loadingOlderChat, togglingLifecycle,
      loadOlderChat, loadProgress, refreshMemberStatuses, refreshAll, toggleLifecycle,
      checkSteerAlive, sendChat, steerChat, directSendMember, resendMessage, promoteQueuedChat, cancelQueuedChat, decideBoundaryApproval, startMember, stopMember, interruptMember, recoverMember, restartMember, setMemberDisabled, removeMember,
      openDesktop, openTerminal, enterTui, exitTui, refreshQuota, applyMemberFallback, restoreMemberFallback, saveProgress, clearProgress, assignTask, reassignTask, setTaskStatus, updateGroup,
    }),
    [
      group, memberNames, chat, chatError, boundaryApprovals, statuses, statusesLoaded,
      docs,
      progress, progressError, scrollSignal, refreshing, loadingOlderChat, togglingLifecycle,
      loadOlderChat, loadProgress, refreshMemberStatuses, refreshAll, toggleLifecycle,
      checkSteerAlive, sendChat, steerChat, directSendMember, resendMessage, promoteQueuedChat, cancelQueuedChat, decideBoundaryApproval, startMember, stopMember, interruptMember, recoverMember, restartMember, setMemberDisabled, removeMember,
      openDesktop, openTerminal, enterTui, exitTui, refreshQuota, applyMemberFallback, restoreMemberFallback, saveProgress, clearProgress, assignTask, reassignTask, setTaskStatus, updateGroup,
    ],
  );
}
