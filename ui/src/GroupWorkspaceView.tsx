import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  clampChatImageLimit,
  WORKSPACE_SERVICES_CHANGED_EVENT,
  type WorkspaceServicesChangedEvent,
  type WorkspaceServicesRpc,
} from "@hikoo-core/ai-law-contracts";
import {
  ActionMenu,
  AvatarBadge,
  Button,
  ConfirmDialog,
  DetailBar,
  EmptyState,
  Notice,
  dialogStack,
  summarizeWorkspaceServices,
  useSlidingIndicator,
  useUiBridge,
  useUiEvent,
  useUiPreferences,
  useViewportTier,
  type ActionMenuItem,
  type FileLinkTarget,
  type VortexErrorLike,
  type WorkspaceServicesSummary,
} from "@hikoo-core/ai-weaver-ui/react";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import { buildInlineMentionTargets, formatMentionsToDisplayNames } from "./chat-mentions.js";
import { ChatTimeline } from "./ChatTimeline.js";
import { buildStringEntriesSignature } from "./chat-timeline-memo.js";
import { Composer, type ComposerDraftSnapshot, type ComposerRestorePayload } from "./Composer.js";
import { DocsPanel } from "./DocsPanel.js";
import { GroupBoundaryBanner } from "./GroupBoundaryBanner.js";
import { GroupFallbackBanner } from "./GroupFallbackBanner.js";
import {
  buildDraftQuotesFromMessage,
  checkGroupQueueCancelConflict,
  checkQueueRestoreCapacity,
  countNewIncomingAttachments,
  formatQueueCapacityError,
  type PendingQueueItem,
} from "./PendingQueueTray.js";
import { readDraftAttachmentsForScope, restoreUploadedDraftAttachments } from "./useChatAttachments.js";
import { primarySeatAvatarHint, type PrimarySeatAvatarHint } from "./member-fallback.js";
import { GroupServicesDrawer } from "./GroupServicesDrawer.js";
import { formatUsageCompactTokens, GroupUsageDrawer } from "./GroupUsageDrawer.js";
import type { ForwardTargets } from "./ForwardPopover.js";
import { useHistorianClosePrompt } from "./HistorianPrompt.js";
import { LocalFileReader } from "./LocalFileReader.js";
import { MemberContextPanel } from "./MemberContextPanel.js";
import { MemberRestartDialog } from "./MemberRestartDialog.js";
import { MembersPane } from "./MembersPane.js";
import { PreviewPanel, type PreviewNavigationRequest } from "./PreviewPanel.js";
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel.js";
import {
  extractRecentLocalhostUrls,
  matchWorkspaceDocName,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from "./preview-helpers.js";
import {
  useRegisterWorkbenchFileGuard,
  type WorkbenchFileDirtyGuard,
} from "./useWorkbenchUnsavedFileGuard.js";
import { clearNoticeIfMatching } from "./seat-resume-notice.js";
import { ProgressBar } from "./ProgressBar.js";
import { ProgressEditorDrawer } from "./ProgressEditorDrawer.js";
import {
  collectFullyCancelledMessageIds,
  getGroupSystemNoticeHideCategory,
  HIDDEN_DELIVERY_REASONS,
  type SystemNoticeHideCategory,
} from "./system-notice-pref.js";
import {
  GROUP_NOTICE_HIDE_CATEGORIES,
  SystemNoticeToggle,
  useHiddenSystemNoticeCategories,
} from "./SystemNoticeToggle.js";
import { t } from "./i18n.js";
import { readQuoteDraft, saveQuoteDraft } from "./composer-drafts.js";
import { appendDraftQuote, type DraftQuoteItem } from "./quote-helpers.js";
import type { ParsedSlashCommand } from "./slash-commands.js";
import { TaskAssignDrawer } from "./TaskAssignDrawer.js";
import {
  groupCoSecretaryIds,
  groupLifecycle,
  groupListKey,
  Icon,
  memberDisplayName,
  resolveMemberAvatar,
  resolveSecretaryAvatar,
  type ChatMessage,
  type GroupMember,
  type GroupSummary,
  type GroupUsageResponse,
  type IdentityOption,
  type MessagePart,
  type MessageQuote,
  type ProgressStep,
  type ProgressStepStatus,
  type SeatResumeRequest,
  type SecretarySummary,
  type StandardIdentityItem,
  type StartConfirmRequest,
  type WorkspaceFilesSignal,
} from "./types.js";
import { useStableCallback } from "./useStableCallback.js";
import { useWorkspaceData } from "./useWorkspaceData.js";
import type { ChatPreviews } from "./chat-previews.js";

const SIDEBAR_WIDTH_NORMAL_KEY = "written.sidebar-width.normal";
const SIDEBAR_WIDTH_READING_KEY = "written.sidebar-width.reading";
const SIDEBAR_MIN_NORMAL = 220;
const SIDEBAR_MIN_READING = 320;
const CHAT_MAIN_MIN_WIDTH = 320;
const SIDEBAR_KEY_STEP = 24;

export interface GroupWorkspaceViewProps {
  previews: ChatPreviews;
  summary: GroupSummary;
  workspaceName?: string;
  archived?: boolean;
  groups: GroupSummary[];
  secretaries: SecretarySummary[];
  forwardTargets?: ForwardTargets;
  identities?: readonly IdentityOption[];
  standardIdentities?: readonly StandardIdentityItem[];
  catalogIssues: { kind?: string; workspaceId?: string; file?: string; message?: string }[];
  chatSignal: number;
  groupChangedSignal: number;
  docsSignal: number;
  filesSignal?: WorkspaceFilesSignal;
  progressSignal: number;
  statusSignal: number;
  seatResumeRequest?: SeatResumeRequest | null;
  onSeatResumeHandled?: (seq: number) => void;
  focusMemberRequest?: { workspaceId: string; memberId: string; seq: number } | null;
  onConsumeFocusMemberRequest?: (seq: number) => void;
  sectionEpoch: number;
  visible?: boolean;
  fileDirtyGuardRef?: MutableRefObject<WorkbenchFileDirtyGuard | null>;
  quickSwitchFocusSeq?: number;
  onQuickSwitchFocusConsumed?: (seq: number) => void;
  onBack?: () => void;
  onOpenSecretary: (secretaryId: string) => void;
  onOpenGroupConfig: (workspaceId: string) => void;
  onOpenWorkspace: (workspaceId: string, tab?: string) => void;
  onNavigateSection?: (payload: import("./types.js").MainSectionNavPayload) => void;
  onRefreshCatalog: (options?: { throwOnError?: boolean; includeQuota?: boolean }) => Promise<void>;
  onGroupMembersLoaded?: (workspaceId: string, names: ReadonlyMap<string, string>) => void;
  onGroupSessionsLoaded?: (workspaceId: string, sessionIds: readonly string[]) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function GroupWorkspaceView({
  previews,
  summary,
  workspaceName,
  archived: _archived = false,
  groups,
  secretaries,
  forwardTargets,
  identities = [],
  standardIdentities = [],
  catalogIssues,
  chatSignal,
  groupChangedSignal,
  docsSignal,
  filesSignal,
  progressSignal,
  statusSignal,
  seatResumeRequest,
  onSeatResumeHandled,
  focusMemberRequest,
  onConsumeFocusMemberRequest,
  sectionEpoch,
  visible = true,
  fileDirtyGuardRef,
  quickSwitchFocusSeq = 0,
  onQuickSwitchFocusConsumed,
  onBack,
  onOpenSecretary,
  onOpenGroupConfig,
  onOpenWorkspace,
  onNavigateSection,
  onRefreshCatalog,
  onGroupMembersLoaded,
  onGroupSessionsLoaded,
  onStatus,
}: GroupWorkspaceViewProps) {
  const tier = useViewportTier();
  const bridge = useUiBridge();
  const tierRef = useRef(tier);
  tierRef.current = tier;
  const { preferences, setPreferences } = useUiPreferences();
  const workspaceId = summary.workspaceId;
  const relevantCatalogIssues = useMemo(
    () =>
      catalogIssues.filter(
        (issue) =>
          issue.workspaceId === workspaceId ||
          (issue.kind === "workspace" && issue.file === workspaceId),
      ),
    [catalogIssues, workspaceId],
  );

  const [activeTab, setActiveTab] = useState<"members" | "docs" | "files" | "preview">("members");
  const [filesReading, setFilesReading] = useState(false);
  const filesDirtyGuardRef = useRef<WorkbenchFileDirtyGuard | null>(null);
  const guardFilesTabThen = useRegisterWorkbenchFileGuard(fileDirtyGuardRef, filesDirtyGuardRef);
  const [localFileTarget, setLocalFileTarget] = useState<{ file: FileLinkTarget; seq: number } | null>(null);
  const [previewNavRequest, setPreviewNavRequest] = useState<PreviewNavigationRequest | null>(null);
  const previewNavSeqRef = useRef(0);
  const attachComposerFilesRef = useRef<((files: readonly File[]) => number) | null>(null);
  const restoreComposerDraftRef = useRef<((payload: ComposerRestorePayload) => void) | null>(null);
  const inspectComposerDraftRef = useRef<(() => ComposerDraftSnapshot) | null>(null);
  const [focusComposerSignal, setFocusComposerSignal] = useState(0);
  const lastQuickSwitchFocusSeqRef = useRef(0);
  const [queueBusyKey, setQueueBusyKey] = useState<string | null>(null);
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
  const [contextMemberId, setContextMemberId] = useState<string | null>(null);
  const [pendingTuiConfirm, setPendingTuiConfirm] = useState<{ memberId: string; recordId: string; seq: number } | null>(null);
  const [restartTarget, setRestartTarget] = useState<GroupMember | null>(null);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [detailNotice, setDetailNotice] = useState<{ tone: "info" | "warn" | "error"; text: string } | null>(null);
  const [progressDrawerOpen, setProgressDrawerOpen] = useState(false);
  const [assignDrawerOpen, setAssignDrawerOpen] = useState(false);
  const [usageDrawerOpen, setUsageDrawerOpen] = useState(false);
  const [usageBadge, setUsageBadge] = useState<{ totalTokens: number | null; requests: number } | null>(null);
  const usageBadgeSeqRef = useRef(0);
  const [servicesDrawerOpen, setServicesDrawerOpen] = useState(false);
  const [servicesSummary, setServicesSummary] = useState<WorkspaceServicesSummary | null>(null);
  const servicesSummarySeqRef = useRef(0);
  const [progressFocus, setProgressFocus] = useState<{ query: string; seq: number } | null>(null);
  const [startConfirm, setStartConfirm] = useState<StartConfirmRequest | null>(null);
  const [confirmingStart, setConfirmingStart] = useState(false);
  const {
    hiddenCategories: hiddenNoticeCategories,
    hiddenSet: hiddenNoticeCategorySet,
    toggleCategory: toggleHiddenNoticeCategory,
    hideCategory: hideNoticeCategory,
    showAll: showAllSystemNotices,
  } = useHiddenSystemNoticeCategories();
  const { maybePromptHistorian, historianDialog } = useHistorianClosePrompt(onStatus, onNavigateSection);

  const data = useWorkspaceData({
    summary,
    visible,
    docsImmediate: activeTab === "docs",
    chatSignal,
    groupChangedSignal,
    docsSignal,
    progressSignal,
    statusSignal,
    onRefreshCatalog,
    onStatus,
    onNotice: setDetailNotice,
  });

  const preview = data.chat || data.chatError ? null : previews.group(summary);
  const timelineChat = data.chat ?? preview;
  const chatReady = Boolean(data.chat);
  const groupComposerReady = Boolean(data.group);
  useEffect(() => {
    if (!quickSwitchFocusSeq || quickSwitchFocusSeq === lastQuickSwitchFocusSeqRef.current) return;
    if (!groupComposerReady || !visible || dialogStack.size() > 0) return;
    lastQuickSwitchFocusSeqRef.current = quickSwitchFocusSeq;
    setFocusComposerSignal((n) => n + 1);
    onQuickSwitchFocusConsumed?.(quickSwitchFocusSeq);
  }, [quickSwitchFocusSeq, groupComposerReady, visible, onQuickSwitchFocusConsumed]);
  useEffect(() => {
    if (data.chatError) previews.forget(groupListKey(workspaceId));
    else if (data.chat) previews.saveGroup({ workspaceId, rootPath: summary.rootPath }, data.chat);
  }, [previews, workspaceId, summary.rootPath, data.chat, data.chatError]);

  useEffect(() => {
    if (data.group) onGroupMembersLoaded?.(workspaceId, data.memberNames);
  }, [workspaceId, data.group, data.memberNames, onGroupMembersLoaded]);

  useEffect(() => {
    if (!data.statusesLoaded || !onGroupSessionsLoaded) return;
    const sessionIds: string[] = [];
    for (const row of data.statuses.values()) {
      if (row.sessionId) sessionIds.push(row.sessionId);
    }
    onGroupSessionsLoaded(workspaceId, sessionIds);
  }, [workspaceId, data.statusesLoaded, data.statuses, onGroupSessionsLoaded]);

  const seatResumeBusyNoticeRef = useRef<string | null>(null);
  const clearSeatResumeBusyNotice = useCallback(() => {
    const prevMsg = seatResumeBusyNoticeRef.current;
    if (!prevMsg) return;
    seatResumeBusyNoticeRef.current = null;
    setDetailNotice((cur) => clearNoticeIfMatching(cur, prevMsg));
  }, []);

  useEffect(() => {
    seatResumeBusyNoticeRef.current = null;
    setContextMemberId(null);
    setPendingTuiConfirm(null);
    setRestartTarget(null);
    setReplyTarget(null);
    setProgressDrawerOpen(false);
    setAssignDrawerOpen(false);
    setUsageDrawerOpen(false);
    setUsageBadge(null);
    setServicesDrawerOpen(false);
    setServicesSummary(null);
    servicesSummarySeqRef.current += 1;
    setProgressFocus(null);
    setStartConfirm(null);
    setConfirmingStart(false);
    setSidebarOverlayOpen(false);
    setLocalFileTarget(null);
    setPreviewNavRequest(null);
    setFilesReading(false);
    setQueueBusyKey(null);
  }, [workspaceId]);

  useEffect(() => {
    setContextMemberId(null);
    setPendingTuiConfirm(null);
    setRestartTarget(null);
    setProgressDrawerOpen(false);
    setAssignDrawerOpen(false);
    setUsageDrawerOpen(false);
    setServicesDrawerOpen(false);
    setStartConfirm(null);
    setSidebarOverlayOpen(false);
    setLocalFileTarget(null);
  }, [sectionEpoch]);

  const {
    readDoc, closeReader, sendChat, steerChat, promoteQueuedChat, cancelQueuedChat, startMember, stopMember, enterTui,
    assignTask, reassignTask, setTaskStatus,
  } = data;

  const fetchUsageBadge = useCallback(async (targetWorkspaceId: string) => {
    if (!bridge || !targetWorkspaceId) return;
    const seq = ++usageBadgeSeqRef.current;
    try {
      const res = await bridge.invoke<GroupUsageResponse>("groups.usage.get", {
        workspaceId: targetWorkspaceId,
        range: "all",
      });
      if (seq !== usageBadgeSeqRef.current) return;
      if (res && res.workspaceId === targetWorkspaceId) {
        setUsageBadge({
          totalTokens: res.totals.totalTokens,
          requests: res.totals.requests,
        });
      }
    } catch {
      // Silent degradation on lightweight header badge; full error is surfaced inside GroupUsageDrawer.
    }
  }, [bridge]);

  useEffect(() => {
    if (!visible || !workspaceId || !chatReady) return;
    // The badge aggregates usage across all sources. Skip it on transient selections.
    const seq = usageBadgeSeqRef.current;
    const timer = window.setTimeout(() => {
      if (seq === usageBadgeSeqRef.current) void fetchUsageBadge(workspaceId);
    }, 350);
    return () => {
      window.clearTimeout(timer);
      usageBadgeSeqRef.current += 1;
    };
  }, [workspaceId, visible, chatReady, fetchUsageBadge]);

  const handleUsageSummaryLoaded = useCallback(
    (res: GroupUsageResponse) => {
      if (res.workspaceId !== workspaceId) return;
      usageBadgeSeqRef.current += 1;
      setUsageBadge({
        totalTokens: res.totals.totalTokens,
        requests: res.totals.requests,
      });
    },
    [workspaceId],
  );

  const fetchServicesSummary = useCallback(
    async (targetWorkspaceId: string) => {
      if (!bridge || !targetWorkspaceId) return;
      const seq = ++servicesSummarySeqRef.current;
      try {
        const res = await bridge.invoke<WorkspaceServicesRpc["workspace.services.list"]["result"]>(
          "workspace.services.list",
          { workspaceId: targetWorkspaceId },
        );
        if (seq !== servicesSummarySeqRef.current) return;
        if (res && res.workspaceId === targetWorkspaceId) {
          setServicesSummary(summarizeWorkspaceServices(targetWorkspaceId, res.services, res.ports));
        }
      } catch {
        // Silent degradation on lightweight header badge; full error is surfaced inside WorkspaceServicesPanel.
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!visible || !workspaceId) return;
    if (servicesDrawerOpen) {
      void fetchServicesSummary(workspaceId);
      return () => {
        servicesSummarySeqRef.current += 1;
      };
    }
    if (!chatReady) return;
    const seq = servicesSummarySeqRef.current;
    const timer = window.setTimeout(() => {
      if (seq === servicesSummarySeqRef.current) void fetchServicesSummary(workspaceId);
    }, 200);
    return () => {
      window.clearTimeout(timer);
      servicesSummarySeqRef.current += 1;
    };
  }, [workspaceId, visible, chatReady, servicesDrawerOpen, fetchServicesSummary]);

  const lastFocusMemberSeqRef = useRef(0);
  useEffect(() => {
    if (!focusMemberRequest || focusMemberRequest.workspaceId !== workspaceId) return;
    if (focusMemberRequest.seq <= lastFocusMemberSeqRef.current) return;
    lastFocusMemberSeqRef.current = focusMemberRequest.seq;
    setActiveTab("members");
    if (tierRef.current !== "desktop") setSidebarOverlayOpen(true);
  }, [focusMemberRequest, workspaceId]);

  useUiEvent<WorkspaceServicesChangedEvent>(WORKSPACE_SERVICES_CHANGED_EVENT, (ev) => {
    if (!visible || !workspaceId || servicesDrawerOpen) return;
    if (ev?.workspaceId && ev.workspaceId !== workspaceId) return;
    void fetchServicesSummary(workspaceId);
  });

  useUiEvent("throne.reconnected", () => {
    if (!visible || !workspaceId || servicesDrawerOpen) return;
    void fetchServicesSummary(workspaceId);
  });

  const handleServicesSummaryChange = useCallback(
    (next: WorkspaceServicesSummary) => {
      if (next.workspaceId !== workspaceId) return;
      servicesSummarySeqRef.current += 1;
      setServicesSummary(next);
    },
    [workspaceId],
  );

  const lastSeatResumeSeqRef = useRef(0);
  useEffect(() => {
    if (!seatResumeRequest || seatResumeRequest.workspaceId !== workspaceId) return;
    if (lastSeatResumeSeqRef.current === seatResumeRequest.seq) return;
    if (!data.group) return;
    if (seatResumeRequest.recordId && !data.statusesLoaded) return;
    const targetMember = data.group.members.find((m) => m.id === seatResumeRequest.memberId);
    lastSeatResumeSeqRef.current = seatResumeRequest.seq;
    onSeatResumeHandled?.(seatResumeRequest.seq);
    if (!targetMember) {
      onStatus(
        t("written.seatResume.missing", "项目组中未找到成员席位「{memberId}」。", {
          memberId: seatResumeRequest.memberId,
        }),
        true,
      );
      return;
    }
    setActiveTab("members");
    setContextMemberId(targetMember.id);
    if (tierRef.current !== "desktop") setSidebarOverlayOpen(true);
    if (!seatResumeRequest.recordId) {
      clearSeatResumeBusyNotice();
      return;
    }
    const targetRecordId = seatResumeRequest.recordId;
    const liveStatus = data.statuses.get(targetMember.id);
    if (liveStatus?.tui) {
      const activeTuiRecordId =
        liveStatus.tui.recordId ?? (liveStatus.tui.mode === "attach" ? liveStatus.recordId : undefined);
      if (!activeTuiRecordId || activeTuiRecordId !== targetRecordId) {
        const msg = t(
          "written.seatResume.busyOtherTui",
          "席位「{name}」正在 TUI 接管其他会话，请先退出当前接管后再续接目标历史会话。",
          { name: memberDisplayName(targetMember, identities) },
        );
        seatResumeBusyNoticeRef.current = msg;
        onStatus(msg, true);
        setDetailNotice({ tone: "warn", text: msg });
      } else {
        clearSeatResumeBusyNotice();
      }
      return;
    }
    clearSeatResumeBusyNotice();
    void enterTui(targetMember.id, false, targetRecordId).then((res) => {
      if (res?.needInterruptConfirm) {
        setPendingTuiConfirm({ memberId: targetMember.id, recordId: targetRecordId, seq: seatResumeRequest.seq });
        onStatus(
          t(
            "written.seatResume.busy",
            "席位「{name}」当前回合运行中，请在上方面板确认中断后再切入 TUI 接管。",
            { name: memberDisplayName(targetMember, identities) },
          ),
        );
      }
    });
  }, [
    seatResumeRequest,
    workspaceId,
    data.group,
    data.statuses,
    data.statusesLoaded,
    enterTui,
    onSeatResumeHandled,
    onStatus,
    clearSeatResumeBusyNotice,
    identities,
  ]);

  const openStartConfirm = useCallback(
    (memberId: string, step?: { id: string; title: string }) => {
      const member = data.group?.members.find((m) => m.id === memberId);
      if (!member) return;
      const live = data.statuses.get(memberId);
      const idLabel = member.identity ? `身份 ${member.identity}` : member.harness ? `本机原生 · ${member.harness}` : member.id;
      setStartConfirm({
        memberId: member.id,
        memberName: memberDisplayName(member, identities),
        identityLabel: idLabel,
        ...(step ? { stepId: step.id, taskTitle: step.title } : {}),
        quotaExhausted: live?.quota?.state === "exhausted",
      });
    },
    [data.group?.members, data.statuses, identities],
  );

  const handleAssignTask = useCallback(
    async (input: { title: string; owner: string; note?: string; status?: "queued" | "in_progress"; notify?: boolean }) => {
      const res = await assignTask(input);
      if (res.needsStart) openStartConfirm(input.owner, { id: res.step.id, title: res.step.title });
    },
    [assignTask, openStartConfirm],
  );

  const handleReassignStep = useCallback(
    async (stepId: string, owner: string, note?: string) => {
      try {
        const res = await reassignTask({ stepId, owner, ...(note ? { note } : {}) });
        if (res.needsStart) openStartConfirm(owner, { id: res.step.id, title: res.step.title });
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        setDetailNotice({ tone: "error", text: msg });
        throw err;
      }
    },
    [reassignTask, openStartConfirm, onStatus],
  );

  const handleSetStepStatus = useCallback(
    async (stepId: string, status: ProgressStepStatus, note?: string) => {
      try {
        await setTaskStatus({ stepId, status, ...(note ? { note } : {}) });
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        setDetailNotice({ tone: "error", text: msg });
        throw err;
      }
    },
    [setTaskStatus, onStatus],
  );

  const handleRequestStartStep = useCallback(
    (step: ProgressStep) => {
      if (!step.owner) return;
      openStartConfirm(step.owner, { id: step.id, title: step.title });
    },
    [openStartConfirm],
  );

  const handleSlashCommand = useCallback(
    async (cmd: ParsedSlashCommand) => {
      if (cmd.kind === "status") {
        setProgressFocus({ query: cmd.query, seq: Date.now() });
        onStatus(cmd.query ? `已在进展栏高亮「${cmd.query}」相关状态。` : "已展开当前项目进展与成员状态。");
        return;
      }
      if (cmd.kind === "start") {
        const st = data.statuses.get(cmd.memberId)?.status.state;
        const memberName = data.memberNames.get(cmd.memberId) ?? cmd.memberId;
        if (!cmd.stepId && (st === "idle" || st === "running" || st === "starting")) {
          onStatus(`「${memberName}」当前已在运行（${st}），无需重复启动。`);
          return;
        }
        openStartConfirm(cmd.memberId, cmd.stepId && cmd.taskTitle ? { id: cmd.stepId, title: cmd.taskTitle } : undefined);
        return;
      }
      if (cmd.kind === "assign") {
        try {
          await handleAssignTask({ title: cmd.title, owner: cmd.owner, ...(cmd.note ? { note: cmd.note } : {}) });
        } catch (err) {
          const msg = formatVortexError(err);
          onStatus(msg, true);
          setDetailNotice({ tone: "error", text: msg });
          throw err;
        }
        return;
      }
      if (cmd.kind === "reassign") {
        await handleReassignStep(cmd.stepId, cmd.owner, cmd.note);
        return;
      }
      await handleSetStepStatus(cmd.stepId, cmd.status, cmd.note);
    },
    [data.statuses, data.memberNames, openStartConfirm, handleAssignTask, handleReassignStep, handleSetStepStatus, onStatus],
  );

  const otherProjects = useMemo(
    () => groups.filter((g) => g.workspaceId !== workspaceId),
    [groups, workspaceId],
  );

  const { hiddenSystemCount, noticeCategoryCounts } = useMemo(() => {
    const events = timelineChat?.events ?? [];
    const latestDelivery = new Map<string, Extract<(typeof events)[number], { type: "delivery" }>>();
    for (const ev of events) {
      if (ev.type === "delivery") latestDelivery.set(`${ev.messageId}\0${ev.to}`, ev);
    }
    const cancelledIds = collectFullyCancelledMessageIds(latestDelivery.values());
    const byMsg = new Map<string, Array<Extract<(typeof events)[number], { type: "delivery" }>>>();
    for (const del of latestDelivery.values()) {
      if (del.reason && HIDDEN_DELIVERY_REASONS.has(del.reason)) continue;
      const list = byMsg.get(del.messageId) ?? [];
      list.push(del);
      byMsg.set(del.messageId, list);
    }
    const counts: Partial<Record<SystemNoticeHideCategory, number>> = {};
    let hiddenCount = 0;
    for (const ev of events) {
      if (ev.type !== "message" || cancelledIds.has(ev.id)) continue;
      const cat = getGroupSystemNoticeHideCategory(ev, byMsg.get(ev.id));
      if (!cat) continue;
      counts[cat] = (counts[cat] ?? 0) + 1;
      if (hiddenNoticeCategorySet.has(cat)) hiddenCount += 1;
    }
    return { hiddenSystemCount: hiddenCount, noticeCategoryCounts: counts };
  }, [timelineChat?.events, hiddenNoticeCategorySet]);

  const openMemberContext = useCallback((memberId: string) => {
    clearSeatResumeBusyNotice();
    setActiveTab("members");
    setContextMemberId(memberId);
    if (tierRef.current !== "desktop") setSidebarOverlayOpen(true);
  }, [clearSeatResumeBusyNotice]);

  const handleEditMemberIdentity = useCallback(
    (memberId: string) => { setContextMemberId(null); onNavigateSection?.({ section: "groups", workspaceId, tab: "members", memberId }); },
    [onNavigateSection, workspaceId],
  );

  const handleOpenWorkspaceSettings = useStableCallback(() => onOpenWorkspace(workspaceId, "overview"));

  const openDoc = useCallback(
    (docName: string) => {
      setLocalFileTarget(null);
      setActiveTab("docs");
      if (tierRef.current !== "desktop") setSidebarOverlayOpen(true);
      readDoc(docName);
    },
    [readDoc],
  );

  const handleOpenFileLink = useCallback(
    (file: FileLinkTarget) => {
      const workspaceDoc = matchWorkspaceDocName(file.path, summary.rootPath);
      if (workspaceDoc) {
        openDoc(workspaceDoc);
        return;
      }
      closeReader();
      previewNavSeqRef.current += 1;
      setLocalFileTarget({ file, seq: previewNavSeqRef.current });
      setActiveTab("docs");
      if (tierRef.current !== "desktop") setSidebarOverlayOpen(true);
    },
    [summary.rootPath, openDoc, closeReader],
  );

  const handleOpenExternalLink = useCallback((url: string) => {
    previewNavSeqRef.current += 1;
    setPreviewNavRequest({ url, seq: previewNavSeqRef.current });
    setActiveTab("preview");
    if (tierRef.current !== "desktop") setSidebarOverlayOpen(true);
  }, []);

  const quoteDraftKey = `group:${workspaceId}`;
  const quoteDraftKeyRef = useRef(quoteDraftKey);
  quoteDraftKeyRef.current = quoteDraftKey;
  const [quoteQueue, setQuoteQueue] = useState<DraftQuoteItem[]>(() => readQuoteDraft(`group:${workspaceId}`));
  const [focusQuoteId, setFocusQuoteId] = useState<string | null>(null);
  const quoteQueueRef = useRef(quoteQueue);
  quoteQueueRef.current = quoteQueue;
  const replyTargetRef = useRef(replyTarget);
  replyTargetRef.current = replyTarget;

  useEffect(() => {
    const saved = readQuoteDraft(`group:${workspaceId}`);
    quoteQueueRef.current = saved;
    setQuoteQueue(saved);
    setFocusQuoteId(null);
  }, [workspaceId]);

  const updateQuoteQueue = useCallback((updater: (prev: DraftQuoteItem[]) => DraftQuoteItem[]) => {
    const key = quoteDraftKeyRef.current;
    const next = updater(quoteQueueRef.current);
    quoteQueueRef.current = next;
    saveQuoteDraft(key, next);
    setQuoteQueue(next);
  }, []);

  const handleSendChat = useCallback(
    async (
      text: string,
      mentions: string[],
      replyTo?: string,
      parts?: MessagePart[],
      quotes?: MessageQuote[],
      attachments?: import("./types.js").ChatAttachmentItem[],
      options?: { busyMode?: import("./types.js").BusySendMode; interruptMemberId?: string },
    ) => {
      const sentKey = quoteDraftKeyRef.current;
      const sentQuotes = quotes?.length ? [...quoteQueueRef.current] : null;
      const sentReply = replyTo && replyTargetRef.current?.id === replyTo ? replyTargetRef.current : null;
      if (sentQuotes) {
        quoteQueueRef.current = [];
        saveQuoteDraft(sentKey, []);
        setQuoteQueue([]);
        setFocusQuoteId(null);
      }
      if (sentReply) {
        replyTargetRef.current = null;
        setReplyTarget(null);
      }
      try {
        await sendChat(text, mentions, replyTo, parts, quotes, attachments, options);
      } catch (err) {
        if (sentQuotes && readQuoteDraft(sentKey).length === 0) {
          saveQuoteDraft(sentKey, sentQuotes);
          if (quoteDraftKeyRef.current === sentKey && quoteQueueRef.current.length === 0) {
            quoteQueueRef.current = sentQuotes;
            setQuoteQueue(sentQuotes);
          }
        }
        if (sentReply && quoteDraftKeyRef.current === sentKey && !replyTargetRef.current) {
          replyTargetRef.current = sentReply;
          setReplyTarget(sentReply);
        }
        throw err;
      }
    },
    [sendChat],
  );

  const handleForwarded = useCallback(() => {
    void onRefreshCatalog();
  }, [onRefreshCatalog]);

  const handleAddQuote = useCallback(
    (incoming: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => {
      setReplyTarget(null);
      const res = appendDraftQuote(quoteQueueRef.current, incoming);
      if (res.capped) {
        onStatus("单次最多引用 20 段内容。", true);
        return;
      }
      quoteQueueRef.current = res.list;
      saveQuoteDraft(quoteDraftKeyRef.current, res.list);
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

  const handleQuoteFocusHandled = useCallback(() => setFocusQuoteId(null), []);

  const handleReplyMessage = useCallback((msg: ChatMessage) => {
    updateQuoteQueue(() => []);
    setFocusQuoteId(null);
    setReplyTarget(msg);
  }, [updateQuoteQueue]);

  const handleCancelReply = useCallback(() => setReplyTarget(null), []);
  const handleNoopExitSteer = useCallback(() => undefined, []);

  const enabledMemberCount = useMemo(
    () => (data.group ? data.group.members.filter((m) => m.disabled !== true).length : summary.members),
    [data.group, summary.members],
  );

  const handlePromoteQueued = useCallback(
    async (item: PendingQueueItem) => {
      if (queueBusyKey) return;
      const sep = item.key.indexOf("\0");
      if (sep <= 0) return;
      const messageId = item.key.slice(0, sep);
      const to = item.key.slice(sep + 1);
      const busyToken = `promote:${item.key}`;
      setQueueBusyKey(busyToken);
      try {
        await promoteQueuedChat(messageId, to);
      } finally {
        setQueueBusyKey((cur) => (cur === busyToken ? null : cur));
      }
    },
    [queueBusyKey, promoteQueuedChat],
  );

  const handleCancelEditQueued = useCallback(
    async (item: PendingQueueItem) => {
      if (queueBusyKey) return;
      const sep = item.key.indexOf("\0");
      if (sep <= 0) return;
      const messageId = item.key.slice(0, sep);
      const to = item.key.slice(sep + 1);
      const queuedMsg = data.chat?.events.find(
        (ev): ev is ChatMessage => ev.type === "message" && ev.id === messageId,
      );
      const currentDraft = inspectComposerDraftRef.current?.() ?? { text: "", mentions: [], sendAsWhole: false };
      const currentDraftAttachments = readDraftAttachmentsForScope({ scope: "group", workspaceId });
      const conflict = checkGroupQueueCancelConflict({
        draftText: currentDraft.text,
        draftMentions: currentDraft.mentions,
        draftQuoteCount: quoteQueueRef.current.length,
        draftAttachmentCount: currentDraftAttachments.length,
        replyTargetId: replyTargetRef.current?.id ?? null,
        replyTargetFrom: replyTargetRef.current?.from ?? null,
        cancelTargetId: to,
        cancelReplyTo: queuedMsg?.replyTo ?? null,
        enabledMemberCount,
        leadMemberId: data.group?.leadMemberId ?? "",
      });
      if (!conflict.ok) {
        onStatus(
          conflict.reason === "reply-conflict"
            ? t(
                "written.queue.cancelReplyConflict",
                "输入框正在回复另一条消息，已保留原草稿与排队消息；请先发送或取消当前回复后再撤回此条。",
              )
            : t(
                "written.queue.cancelTargetConflict",
                "输入框已有面向其他成员的草稿，已保留原草稿与排队消息；请先发送或清空当前草稿后再撤回此条。",
              ),
          true,
        );
        return;
      }
      const existingAttachIds = new Set(
        currentDraftAttachments
          .map((entry) => entry.attachment?.id)
          .filter((id): id is string => Boolean(id)),
      );
      const cap = checkQueueRestoreCapacity({
        currentAttachments: currentDraftAttachments.length,
        incomingAttachments: countNewIncomingAttachments(existingAttachIds, queuedMsg?.attachments),
        maxAttachments: clampChatImageLimit(preferences.chatImageLimit),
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
        const cancelled = await cancelQueuedChat(messageId, to);
        if (!cancelled) return;
        let restoredText = "";
        let restoredMentions: string[] = [];
        let forceSendAsWhole = false;
        if (cancelled.parts && cancelled.parts.length > 0) {
          if (cancelled.parts.length === 1) {
            restoredText = [cancelled.preamble?.trim(), cancelled.parts[0].text.trim()]
              .filter(Boolean)
              .join("\n\n");
            restoredMentions = cancelled.mentions ?? [];
          } else {
            const body = cancelled.parts
              .map((part) => {
                const targets = part.to.map((id) => `@${data.memberNames.get(id) ?? id}`).join(" ");
                return `${targets}\n${part.text.trim()}`;
              })
              .join("\n\n");
            restoredText = [cancelled.preamble?.trim(), body].filter(Boolean).join("\n\n");
          }
        } else {
          restoredText = cancelled.xQuoteOnly || cancelled.xAttachmentOnly ? "" : cancelled.text;
          restoredMentions = cancelled.mentions ?? [];
          if (enabledMemberCount > 1 && restoredText.includes("@") && restoredMentions.length > 0) {
            forceSendAsWhole = true;
          }
        }
        let partialWarn = "";
        const restoredQuotes = buildDraftQuotesFromMessage(cancelled.quotes);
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
          setReplyTarget(null);
          updateQuoteQueue((prev) => [...prev, ...restoredQuotes].slice(0, 20));
        } else if (cancelled.replyTo && !replyTargetRef.current && quoteQueueRef.current.length === 0) {
          const foundReply = data.chat?.events.find(
            (ev): ev is ChatMessage => ev.type === "message" && ev.id === cancelled.replyTo,
          );
          if (foundReply) setReplyTarget(foundReply);
        }
        if (cancelled.attachments?.length) {
          const maxAtt = clampChatImageLimit(preferences.chatImageLimit);
          const beforeAtts = readDraftAttachmentsForScope({ scope: "group", workspaceId });
          const neededAtts = countNewIncomingAttachments(
            new Set(beforeAtts.map((e) => e.attachment?.id).filter((id): id is string => Boolean(id))),
            cancelled.attachments,
          );
          const addedAtts = restoreUploadedDraftAttachments(
            { scope: "group", workspaceId },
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
        restoreComposerDraftRef.current?.({
          text: restoredText,
          mentions: enabledMemberCount > 1 ? restoredMentions : [],
          ...(forceSendAsWhole ? { sendAsWhole: true } : {}),
        });
        onStatus(
          partialWarn || t("written.queue.cancelRestored", "已撤回排队消息并回填至输入框。"),
          Boolean(partialWarn),
        );
      } finally {
        setQueueBusyKey((cur) => (cur === busyToken ? null : cur));
      }
    },
    [bridge, workspaceId, preferences.chatImageLimit, queueBusyKey, cancelQueuedChat, data.group?.leadMemberId, data.memberNames, data.chat?.events, enabledMemberCount, updateQuoteQueue, onStatus],
  );

  const lifecycle = groupLifecycle(data.group ?? summary);

  const groupTitle = data.group?.name ?? summary.name;
  const assignedSecId = data.group?.secretaryId ?? summary.secretaryId;
  const assignedSecretary = useMemo(
    () => (assignedSecId ? secretaries.find((s) => s.id === assignedSecId) ?? null : null),
    [secretaries, assignedSecId],
  );
  const coSecretaryIds = useMemo(
    () => groupCoSecretaryIds(data.group ?? summary),
    [data.group, summary],
  );
  const coSecretaries = useMemo(
    () =>
      coSecretaryIds
        .map((id) => secretaries.find((s) => s.id === id) ?? null)
        .filter((s): s is SecretarySummary => Boolean(s)),
    [coSecretaryIds, secretaries],
  );
  const contextMember = useMemo<GroupMember | null>(
    () => (contextMemberId ? (data.group?.members.find((m) => m.id === contextMemberId) ?? null) : null),
    [data.group?.members, contextMemberId],
  );
  const memberAvatars = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of data.group?.members ?? []) {
      const av = resolveMemberAvatar(m, identities);
      if (av) map.set(m.id, av);
    }
    return map;
  }, [data.group?.members, identities]);
  const secretaryAvatars = useMemo(() => {
    const map = new Map<string, string>();
    for (const sec of secretaries) {
      const av = resolveSecretaryAvatar(sec, standardIdentities);
      if (av) map.set(sec.id, av);
    }
    return map;
  }, [secretaries, standardIdentities]);
  const secretaryPrimarySeats = useMemo(() => {
    const map = new Map<string, PrimarySeatAvatarHint>();
    for (const sec of secretaries) {
      const hint = primarySeatAvatarHint(sec, sec.avatar);
      if (hint) map.set(sec.id, hint);
    }
    return map;
  }, [secretaries]);
  const secretaryNameEntries = secretaries
    .map((sec) => [sec.id, sec.name.trim()] as const)
    .filter(([, name]) => Boolean(name));
  const secretaryNamesSig = buildStringEntriesSignature(secretaryNameEntries);
  const secretaryNames = useMemo(
    () => new Map(secretaryNameEntries),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [secretaryNamesSig],
  );
  const queueMentionTargets = useMemo(
    () =>
      buildInlineMentionTargets({
        memberNames: data.memberNames,
        secretaryNames,
        primarySecretaryId: assignedSecId,
        coSecretaryIds,
        secretaryFallback: t("written.chat.secretaryFallback", "秘书"),
      }),
    [data.memberNames, secretaryNames, assignedSecId, coSecretaryIds],
  );
  const pendingQueueItems = useMemo<PendingQueueItem[]>(() => {
    const queued = data.chat?.queuedDeliveries ?? [];
    return queued.map((row) => ({
      key: `${row.messageId}\0${row.to}`,
      position: row.position,
      text: formatMentionsToDisplayNames(row.text, queueMentionTargets),
      ...(enabledMemberCount > 1 ? { targetLabel: data.memberNames.get(row.to) ?? row.to } : {}),
      canInterrupt: row.canInterrupt,
    }));
  }, [data.chat?.queuedDeliveries, data.memberNames, enabledMemberCount, queueMentionTargets]);
  const handleCapturePreviewToChat = useCallback(
    (file: File): number => attachComposerFilesRef.current?.([file]) ?? 0,
    [],
  );

  const detectedPreviewLinks = useMemo(
    () => extractRecentLocalhostUrls(data.chat?.events),
    [data.chat?.events],
  );

  const memberCount = data.group ? data.group.members.filter((m) => m.disabled !== true).length : summary.members;
  const docCount = data.knownDocNames.size;
  const isPreviewOpen = activeTab === "preview";
  const isInspectorWide =
    (activeTab === "docs" && (Boolean(data.readingName) || Boolean(localFileTarget))) ||
    (activeTab === "files" && filesReading) ||
    isPreviewOpen;
  const isCompactTier = tier !== "desktop";
  const chatGridRef = useRef<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const [normalSidebarW, setNormalSidebarW] = useState<number | null>(() =>
    readStoredSidebarWidth(SIDEBAR_WIDTH_NORMAL_KEY, SIDEBAR_MIN_NORMAL),
  );
  const [readingSidebarW, setReadingSidebarW] = useState<number | null>(() =>
    readStoredSidebarWidth(SIDEBAR_WIDTH_READING_KEY, SIDEBAR_MIN_READING),
  );

  const sidebarBounds = useCallback(
    (reading: boolean) => {
      const gridW = chatGridRef.current?.clientWidth ?? 0;
      const min = reading ? SIDEBAR_MIN_READING : SIDEBAR_MIN_NORMAL;
      const maxRatio = reading ? 0.72 : 0.55;
      const max =
        gridW > 0
          ? Math.max(min, Math.min(Math.floor(gridW * maxRatio), gridW - CHAT_MAIN_MIN_WIDTH))
          : reading
            ? 720
            : 520;
      return { min, max };
    },
    [],
  );

  const commitSidebarWidth = useCallback(
    (reading: boolean, next: number | null) => {
      if (reading) {
        setReadingSidebarW(next);
        writeStoredSidebarWidth(SIDEBAR_WIDTH_READING_KEY, next);
      } else {
        setNormalSidebarW(next);
        writeStoredSidebarWidth(SIDEBAR_WIDTH_NORMAL_KEY, next);
      }
    },
    [],
  );

  const handleSidebarResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const grid = chatGridRef.current;
      if (isCompactTier || !grid || event.button !== 0) return;
      event.preventDefault();
      const target = event.currentTarget;
      target.setPointerCapture(event.pointerId);
      const reading = isInspectorWide;
      const cssVar = reading ? "--written-sidebar-reading-w" : "--written-sidebar-w";
      const rect = grid.getBoundingClientRect();
      const { min, max } = sidebarBounds(reading);
      let latest = Math.round(
        sidebarRef.current?.getBoundingClientRect().width ?? (reading ? 420 : 264),
      );
      const apply = (clientX: number) => {
        const raw = Math.round(rect.right - clientX);
        latest = Math.min(max, Math.max(min, raw));
        grid.style.setProperty(cssVar, `${latest}px`);
      };
      const onMove = (e: globalThis.PointerEvent) => apply(e.clientX);
      const onUp = (e: globalThis.PointerEvent) => {
        target.removeEventListener("pointermove", onMove);
        target.removeEventListener("pointerup", onUp);
        target.removeEventListener("pointercancel", onUp);
        if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
        delete grid.dataset.writtenResizing;
        commitSidebarWidth(reading, latest);
      };
      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", onUp);
      target.addEventListener("pointercancel", onUp);
      grid.dataset.writtenResizing = "true";
      apply(event.clientX);
    },
    [isCompactTier, isInspectorWide, sidebarBounds, commitSidebarWidth],
  );

  const handleSidebarResizeReset = useCallback(() => {
    if (isCompactTier) return;
    const grid = chatGridRef.current;
    const cssVar = isInspectorWide ? "--written-sidebar-reading-w" : "--written-sidebar-w";
    grid?.style.removeProperty(cssVar);
    commitSidebarWidth(isInspectorWide, null);
  }, [isCompactTier, isInspectorWide, commitSidebarWidth]);

  const handleSidebarResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isCompactTier) return;
      const reading = isInspectorWide;
      const { min, max } = sidebarBounds(reading);
      const current = Math.round(
        sidebarRef.current?.getBoundingClientRect().width ??
          (reading ? (readingSidebarW ?? 420) : (normalSidebarW ?? 264)),
      );
      let next: number | null | undefined;
      if (event.key === "ArrowLeft") next = Math.min(max, Math.max(min, current + SIDEBAR_KEY_STEP));
      else if (event.key === "ArrowRight") next = Math.min(max, Math.max(min, current - SIDEBAR_KEY_STEP));
      else if (event.key === "Home") next = min;
      else if (event.key === "End") next = max;
      else if (event.key === "Enter") next = null;
      if (next === undefined) return;
      event.preventDefault();
      const grid = chatGridRef.current;
      const cssVar = reading ? "--written-sidebar-reading-w" : "--written-sidebar-w";
      if (next === null) grid?.style.removeProperty(cssVar);
      else grid?.style.setProperty(cssVar, `${next}px`);
      commitSidebarWidth(reading, next);
    },
    [isCompactTier, isInspectorWide, sidebarBounds, readingSidebarW, normalSidebarW, commitSidebarWidth],
  );

  const chatGridStyle = useMemo(() => {
    const vars: Record<string, string> = {};
    if (normalSidebarW !== null) vars["--written-sidebar-w"] = `${normalSidebarW}px`;
    if (readingSidebarW !== null) vars["--written-sidebar-reading-w"] = `${readingSidebarW}px`;
    return vars as CSSProperties;
  }, [normalSidebarW, readingSidebarW]);
  const activeSidebarBounds = sidebarBounds(isInspectorWide);
  const rawSidebarVal = isInspectorWide ? (readingSidebarW ?? 420) : (normalSidebarW ?? 264);
  const activeSidebarVal = Math.min(activeSidebarBounds.max, Math.max(activeSidebarBounds.min, rawSidebarVal));

  const sidebarTabsRef = useRef<HTMLDivElement | null>(null);
  useSlidingIndicator(sidebarTabsRef, activeTab, [isCompactTier, sidebarOverlayOpen, memberCount, docCount], {
    inset: 8,
  });
  const sidebarClass = [
    "written-sidebar",
    isCompactTier ? (sidebarOverlayOpen ? "sp-responsive-aside" : "is-overlay-closed") : "",
  ]
    .filter(Boolean)
    .join(" ");

  const servicesRunningCount = servicesSummary?.runningCount ?? 0;
  const servicesErrorCount = lifecycle === "active" ? (servicesSummary?.errorCount ?? 0) : 0;
  const servicesBadgeTone: "ok" | "error" | null =
    servicesRunningCount > 0 ? "ok" : servicesErrorCount > 0 ? "error" : null;
  const servicesBadgeCount = servicesRunningCount > 0 ? servicesRunningCount : servicesErrorCount;
  const servicesEntryTitle =
    servicesRunningCount > 0
      ? t("written.services.entryBtnTitleRunning", "查看与管理本工作区服务与端口（{count} 个运行中）", {
          count: servicesRunningCount,
        })
      : servicesErrorCount > 0
        ? t("written.services.entryBtnTitleError", "查看与管理本工作区服务与端口（{count} 个异常）", {
            count: servicesErrorCount,
          })
        : t("written.services.entryBtnTitle", "查看与管理本工作区托管服务与端口注册");

  const hasGroupMeta = lifecycle !== "active" || Boolean(assignedSecretary) || coSecretaries.length > 0;
  const showEmptyProgressActions = !data.progress && !data.progressError;
  const groupMoreItems: ActionMenuItem[] = [
    ...(assignedSecretary
      ? [
          {
            id: "primary-sec",
            label:
              (coSecretaries.length > 0
                ? t("written.groups.bar.primarySec", "主秘书：{name}", { name: assignedSecretary.name })
                : t("written.groups.bar.sec", "秘书：{name}", { name: assignedSecretary.name })) +
              (!assignedSecretary.enabled ? t("written.groups.bar.disabledSuffix", "（停用）") : ""),
            icon: <Icon name="secretary" />,
            onSelect: () => onOpenSecretary(assignedSecretary.id),
          },
        ]
      : []),
    ...(coSecretaries.length > 0
      ? [
          {
            id: "co-sec",
            label:
              coSecretaries.length === 1
                ? t("written.groups.bar.coSecSingle", "副秘书：{name}", { name: coSecretaries[0].name })
                : t("written.groups.bar.coSecCount", "+{count} 副秘书", { count: coSecretaries.length }),
            icon: <Icon name="secretary" />,
            onSelect: () =>
              coSecretaries.length === 1
                ? onOpenSecretary(coSecretaries[0].id)
                : onOpenGroupConfig(workspaceId),
          },
        ]
      : []),
    {
      id: "assign-task",
      label: t("written.groups.more.assignTask", "交办任务"),
      icon: <Icon name="plus" />,
      hidden: !showEmptyProgressActions,
      separatorBefore: Boolean(assignedSecretary || coSecretaries.length > 0),
      onSelect: () => setAssignDrawerOpen(true),
    },
    {
      id: "record-progress",
      label: t("written.groups.more.recordProgress", "记录进展"),
      icon: <Icon name="edit" />,
      hidden: !showEmptyProgressActions,
      onSelect: () => setProgressDrawerOpen(true),
    },
    {
      id: "services",
      label:
        servicesSummary && servicesSummary.runningCount > 0
          ? t("written.services.moreMenuRunning", "服务与端口（{count} 运行中）", {
              count: servicesSummary.runningCount,
            })
          : t("written.services.moreMenu", "服务与端口"),
      icon: <Icon name="terminal" />,
      separatorBefore: Boolean(assignedSecretary || coSecretaries.length > 0 || showEmptyProgressActions),
      onSelect: () => setServicesDrawerOpen(true),
    },
    {
      id: "usage",
      label: t("written.usage.moreMenu", "Token 用量"),
      icon: <Icon name="context" />,
      onSelect: () => setUsageDrawerOpen(true),
    },
    {
      id: "config",
      label: t("written.groups.more.config", "项目组配置"),
      icon: <Icon name="settings" />,
      onSelect: () => onOpenGroupConfig(workspaceId),
    },
    {
      id: "toggle-layout",
      label:
        preferences.transcriptLayout === "editorial"
          ? t("written.sec.more.layoutBubble", "切换为气泡排版")
          : t("written.sec.more.layoutEditorial", "切换为 AI 对话流排版"),
      separatorBefore: true,
      onSelect: () =>
        void setPreferences({
          transcriptLayout: preferences.transcriptLayout === "editorial" ? "bubble" : "editorial",
        }),
    },
    {
      id: "refresh",
      label: t("written.action.refresh", "刷新"),
      icon: <Icon name="refresh" />,
      disabled: data.refreshing,
      separatorBefore: true,
      onSelect: () => void data.refreshAll(),
    },
  ];

  return (
    <>
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        leading={<AvatarBadge src={data.group ? data.group.avatar : summary.avatar} name={groupTitle} tone="seal" />}
        title={groupTitle}
        subtitle={workspaceName?.trim() || workspaceId}
        actions={
          <>
            {isCompactTier && (
              <Button
                size="small"
                variant={sidebarOverlayOpen ? "primary" : "default"}
                aria-label={t("written.sidebar.compactToggleAria", "展开成员、文档、文件与预览侧栏")}
                onClick={() => setSidebarOverlayOpen((v) => !v)}
              >
                <Icon
                  name={
                    activeTab === "docs"
                      ? "doc"
                      : activeTab === "files"
                        ? "folder"
                        : activeTab === "preview"
                          ? "globe"
                          : "users"
                  }
                />
                <span>
                  {activeTab === "docs"
                    ? t("written.sidebar.tabDocs", "文档")
                    : activeTab === "files"
                      ? t("written.sidebar.tabFiles", "文件")
                      : activeTab === "preview"
                        ? t("written.sidebar.tabPreview", "预览")
                        : t("written.sidebar.tabMembersShort", "成员")}
                </span>
              </Button>
            )}
            <Button
              size="small"
              variant="quiet"
              className="written-services-entry-btn"
              data-testid="group-services-entry-btn"
              data-action="open-group-services"
              aria-label={servicesEntryTitle}
              title={servicesEntryTitle}
              onClick={() => setServicesDrawerOpen(true)}
            >
              <Icon name="terminal" />
              <span className="written-services-entry-label">{t("written.services.entryBtn", "服务")}</span>
              {servicesBadgeTone && (
                <span
                  className="sp-ws-pill sp-ws-pill--mono written-services-entry-pill"
                  data-tone={servicesBadgeTone}
                  data-testid="group-services-entry-badge"
                >
                  <span className="sp-ws-pill-dot" aria-hidden="true" />
                  <span>{servicesBadgeCount}</span>
                </span>
              )}
            </Button>
            <Button
              size="small"
              variant="quiet"
              className="written-usage-entry-btn"
              title={t("written.usage.entryBtnTitle", "查看本组与各成员/身份 Token 消耗")}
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
              busy={data.togglingLifecycle}
              onClick={() =>
                void data.toggleLifecycle().then((next) => {
                  if (next === "paused") void maybePromptHistorian(workspaceId, groupTitle, "paused");
                })
              }
            >
              {lifecycle === "active"
                ? t("written.action.pause", "暂停")
                : t("written.action.resume", "恢复进行")}
            </Button>
            <SystemNoticeToggle
              hiddenCategories={hiddenNoticeCategories}
              categories={GROUP_NOTICE_HIDE_CATEGORIES}
              hiddenCount={hiddenSystemCount}
              categoryCounts={noticeCategoryCounts}
              onToggleCategory={toggleHiddenNoticeCategory}
              onShowAll={showAllSystemNotices}
            />
            <ActionMenu
              ariaLabel={t("written.groups.moreActions", "更多项目组操作")}
              items={groupMoreItems}
            />
          </>
        }
        meta={
          hasGroupMeta ? (
            <>
              {lifecycle !== "active" && (
                <span className={`written-lifecycle-pill ${lifecycle === "paused" ? "is-paused" : "is-completed"}`}>
                  {lifecycle === "paused"
                    ? t("written.lifecycle.paused", "已暂停")
                    : t("written.lifecycle.completed", "已归档")}
                </span>
              )}
              {assignedSecretary && (
                <button
                  type="button"
                  className="written-group-sec-pill"
                  onClick={() => onOpenSecretary(assignedSecretary.id)}
                  title={
                    coSecretaries.length > 0
                      ? t("written.groups.bar.primarySecTitle", "主秘书（独占巡检与 IdleWatch 升级）：{name}", { name: assignedSecretary.name })
                      : t("written.groups.bar.secTitle", "查看并管理该负责秘书")
                  }
                >
                  <Icon name="secretary" />
                  <span>
                    {coSecretaries.length > 0
                      ? t("written.groups.bar.primarySec", "主秘书：{name}", { name: assignedSecretary.name })
                      : t("written.groups.bar.sec", "秘书：{name}", { name: assignedSecretary.name })}
                    {!assignedSecretary.enabled ? t("written.groups.bar.disabledSuffix", "（停用）") : ""}
                  </span>
                </button>
              )}
              {coSecretaries.length > 0 && (
                <button
                  type="button"
                  className="written-group-sec-pill written-co-sec-bar-btn"
                  onClick={() =>
                    coSecretaries.length === 1
                      ? onOpenSecretary(coSecretaries[0].id)
                      : onOpenGroupConfig(workspaceId)
                  }
                  title={t("written.groups.bar.coSecTitle", "协管副秘书：{names}", {
                    names: coSecretaries.map((s) => s.name).join("、"),
                  })}
                >
                  <span>
                    {coSecretaries.length === 1
                      ? t("written.groups.bar.coSecSingle", "副秘书：{name}", { name: coSecretaries[0].name })
                      : t("written.groups.bar.coSecCount", "+{count} 副秘书", { count: coSecretaries.length })}
                  </span>
                </button>
              )}
            </>
          ) : undefined
        }
      />

      {(detailNotice || relevantCatalogIssues.length > 0) && (
        <div className="written-notices">
          {detailNotice && (
            <Notice
              tone={detailNotice.tone}
              text={detailNotice.text}
              actions={
                <Button size="small" variant="quiet" onClick={() => setDetailNotice(null)}>
                  关闭
                </Button>
              }
            />
          )}
          {relevantCatalogIssues.length > 0 && (
            <Notice
              tone="warn"
              text={`当前工作区发现 ${relevantCatalogIssues.length} 处配置告警（${relevantCatalogIssues[0]?.message ? formatVortexError(relevantCatalogIssues[0].message) : (relevantCatalogIssues[0]?.file ?? "请检查配置")}）。`}
            />
          )}
        </div>
      )}

      <div
        ref={chatGridRef}
        className={`written-chat-grid${isInspectorWide ? " is-doc-reading" : ""}${isPreviewOpen ? " is-preview-open" : ""}`}
        style={chatGridStyle}
      >
        <div className="written-chat-main">
          <ProgressBar
            workspaceId={workspaceId}
            progress={data.progress}
            error={data.progressError}
            members={data.group?.members ?? []}
            statuses={data.statuses}
            memberNames={data.memberNames}
            focusFilter={progressFocus}
            onClearFocusFilter={() => setProgressFocus(null)}
            onOpenEditor={() => setProgressDrawerOpen(true)}
            onOpenAssignTask={() => setAssignDrawerOpen(true)}
            onReassignStep={(stepId, owner) => handleReassignStep(stepId, owner).catch(() => undefined)}
            onSetStepStatus={(stepId, status) => handleSetStepStatus(stepId, status).catch(() => undefined)}
            onRequestStartStep={handleRequestStartStep}
            onReload={() => void data.loadProgress()}
            onClear={data.clearProgress}
            onOpenDoc={openDoc}
            closeOnOpenDoc={isCompactTier}
          />
          {data.group && (
            <GroupFallbackBanner
              members={data.group.members}
              statuses={data.statuses}
              identities={identities}
              groupActive={lifecycle === "active"}
              groupLifecycle={lifecycle}
              onApplyFallback={data.applyMemberFallback}
              onRestoreFallback={data.restoreMemberFallback}
              onEditMemberIdentity={handleEditMemberIdentity}
            />
          )}
          {data.boundaryApprovals.length > 0 && (
            <GroupBoundaryBanner
              items={data.boundaryApprovals}
              memberNames={data.memberNames}
              onDecide={data.decideBoundaryApproval}
            />
          )}
          {timelineChat ? (
            <ChatTimeline
              workspaceId={workspaceId}
              group={timelineChat.group}
              chat={timelineChat}
              previewing={Boolean(preview)}
              statuses={data.statuses}
              hiddenNoticeCategories={hiddenNoticeCategories}
              onHideNoticeCategory={hideNoticeCategory}
              onShowSystemNotices={showAllSystemNotices}
              memberAvatars={memberAvatars}
              secretaryAvatars={secretaryAvatars}
              secretaryPrimarySeats={secretaryPrimarySeats}
              secretaryNames={secretaryNames}
              knownDocNames={data.knownDocNames}
              forwardTargets={forwardTargets}
              scrollSignal={data.scrollSignal}
              visible={visible}
              shortcutsActive={
                visible &&
                !contextMember &&
                !restartTarget &&
                !progressDrawerOpen &&
                !assignDrawerOpen &&
                !usageDrawerOpen &&
                !servicesDrawerOpen &&
                !startConfirm
              }
              loadingOlder={data.loadingOlderChat}
              onLoadOlder={data.loadOlderChat}
              onOpenDoc={openDoc}
              onFileLink={handleOpenFileLink}
              onExternalLink={handleOpenExternalLink}
              onOpenMemberContext={setContextMemberId}
              onStartMember={data.startMember}
              onApplyFallback={data.applyMemberFallback}
              onEditMemberIdentity={handleEditMemberIdentity}
              onOpenWorkspaceSettings={handleOpenWorkspaceSettings}
              onQuote={handleAddQuote}
              onReplyMessage={handleReplyMessage}
              onResend={data.resendMessage}
              onForwarded={handleForwarded}
              onStatus={onStatus}
            />
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                title={
                  data.chatError
                    ? t("written.chat.loadFailed", "未能加载群聊消息")
                    : t("written.chat.loadingGroup", "正在加载项目组…")
                }
                text={data.chatError ?? summary.name}
                actions={
                  data.chatError ? (
                    <Button size="small" busy={data.refreshing} onClick={() => void data.refreshAll()}>
                      {t("written.action.retry", "重试")}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          )}
          {data.group && (
            <Composer
              workspaceId={workspaceId}
              members={data.group.members}
              statuses={data.statuses}
              leadMemberId={data.group.leadMemberId}
              lifecycle={groupLifecycle(data.group)}
              steps={data.progress?.steps ?? []}
              otherProjects={otherProjects}
              steerTarget={null}
              replyTarget={replyTarget}
              quotes={quoteQueue}
              focusQuoteId={focusQuoteId}
              pendingQueue={pendingQueueItems}
              queueBusyKey={queueBusyKey}
              onUpdateQuoteNote={handleUpdateQuoteNote}
              onRemoveQuote={handleRemoveQuote}
              onClearQuotes={handleClearQuotes}
              onQuoteFocusHandled={handleQuoteFocusHandled}
              onPromoteQueued={(item) => void handlePromoteQueued(item)}
              onCancelEditQueued={(item) => void handleCancelEditQueued(item)}
              onExitSteer={handleNoopExitSteer}
              onCancelReply={handleCancelReply}
              onCheckSteerAlive={data.checkSteerAlive}
              onSend={handleSendChat}
              onSteer={steerChat}
              onSlashCommand={handleSlashCommand}
              onStatus={onStatus}
              attachFilesRef={attachComposerFilesRef}
              restoreDraftRef={restoreComposerDraftRef}
              inspectDraftRef={inspectComposerDraftRef}
              focusComposerSignal={focusComposerSignal}
            />
          )}
        </div>

        {!isCompactTier && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={isInspectorWide ? "调整文档阅读栏宽度" : "调整右侧成员与文档栏宽度"}
            aria-valuemin={activeSidebarBounds.min}
            aria-valuemax={activeSidebarBounds.max}
            aria-valuenow={activeSidebarVal}
            tabIndex={0}
            className="written-sidebar-resizer"
            title="拖动调整侧栏宽度，双击恢复默认"
            onPointerDown={handleSidebarResizeStart}
            onDoubleClick={handleSidebarResizeReset}
            onKeyDown={handleSidebarResizeKeyDown}
          />
        )}

        {isCompactTier && sidebarOverlayOpen && (
          <div
            className="written-sidebar-backdrop"
            aria-hidden="true"
            onClick={() => guardFilesTabThen(() => setSidebarOverlayOpen(false))}
          />
        )}

        <aside ref={sidebarRef} className={sidebarClass} aria-label="成员与交流文档">
          <div
            ref={sidebarTabsRef}
            className={`paper-tablist written-sidebar-tabs${isCompactTier ? " has-overlay-close" : ""}`}
            role="tablist"
          >
            <button
              type="button"
              role="tab"
              data-indicator-key="members"
              aria-selected={activeTab === "members"}
              title={t("written.sidebar.tabMembers", "成员 ({count})", { count: memberCount })}
              className={`written-sidebar-tab${activeTab === "members" ? " is-active" : ""}`}
              onClick={() => {
                if (activeTab === "members") return;
                guardFilesTabThen(() => setActiveTab("members"));
              }}
            >
              <Icon name="users" />
              <span>{t("written.sidebar.tabMembersShort", "成员")}</span>
              {memberCount > 0 && <span className="written-sidebar-tab-count sp-mono">{memberCount}</span>}
            </button>
            <button
              type="button"
              role="tab"
              data-indicator-key="docs"
              aria-selected={activeTab === "docs"}
              title={
                data.docsList
                  ? t("written.sidebar.tabDocsCount", "文档 ({count})", { count: docCount })
                  : t("written.sidebar.tabDocs", "文档")
              }
              className={`written-sidebar-tab${activeTab === "docs" ? " is-active" : ""}`}
              onClick={() => {
                if (activeTab === "docs") return;
                guardFilesTabThen(() => setActiveTab("docs"));
              }}
            >
              <Icon name="doc" />
              <span>{t("written.sidebar.tabDocs", "文档")}</span>
              {data.docsList && docCount > 0 && (
                <span className="written-sidebar-tab-count sp-mono">{docCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              data-indicator-key="files"
              data-sidebar-tab="files"
              aria-selected={activeTab === "files"}
              title={t("written.sidebar.tabFiles", "文件")}
              className={`written-sidebar-tab${activeTab === "files" ? " is-active" : ""}`}
              onClick={() => setActiveTab("files")}
            >
              <Icon name="folder" />
              <span>{t("written.sidebar.tabFiles", "文件")}</span>
            </button>
            <button
              type="button"
              role="tab"
              data-indicator-key="preview"
              data-sidebar-tab="preview"
              aria-selected={activeTab === "preview"}
              title={t("written.sidebar.tabPreview", "预览")}
              className={`written-sidebar-tab${activeTab === "preview" ? " is-active" : ""}`}
              onClick={() => {
                if (activeTab === "preview") return;
                guardFilesTabThen(() => setActiveTab("preview"));
              }}
            >
              <Icon name="globe" />
              <span>{t("written.sidebar.tabPreview", "预览")}</span>
            </button>
            {isCompactTier && (
              <button
                type="button"
                className="written-sidebar-overlay-close"
                aria-label="收起侧栏"
                onClick={() => guardFilesTabThen(() => setSidebarOverlayOpen(false))}
              >
                <Icon name="close" />
              </button>
            )}
            <span className="paper-tab-ink" aria-hidden="true" />
          </div>

          <div className="written-sidebar-pane" hidden={activeTab !== "members"}>
            {data.group && (
              <MembersPane
                workspaceId={workspaceId}
                group={data.group}
                statuses={data.statuses}
                statusesLoaded={data.statusesLoaded}
                memberAvatars={memberAvatars}
                focusMemberRequest={focusMemberRequest}
                onConsumeFocusMemberRequest={onConsumeFocusMemberRequest}
                onStartMember={async (id) => { await data.startMember(id); }}
                onStopMember={stopMember}
                onRefreshQuota={data.refreshQuota}
                onRestoreFallback={data.restoreMemberFallback}
                onOpenMemberContext={openMemberContext}
                onOpenGroupConfig={onOpenGroupConfig}
                onOpenWorkspace={onOpenWorkspace}
              />
            )}
          </div>

          <div className="written-sidebar-pane" hidden={activeTab !== "docs"}>
            {localFileTarget ? (
              <LocalFileReader
                file={localFileTarget.file}
                openSeq={localFileTarget.seq}
                backLabel="返回目录"
                onBack={() => setLocalFileTarget(null)}
                onClose={() => setLocalFileTarget(null)}
                onFileLink={handleOpenFileLink}
                onExternalLink={handleOpenExternalLink}
                onStatus={onStatus}
              />
            ) : (
              <DocsPanel
                docsList={data.docsList}
                listError={data.docsError}
                readingDoc={data.readingDoc}
                readingName={data.readingName}
                readingLoading={data.readingLoading}
                readingError={data.readingError}
                memberNames={data.memberNames}
                onRefreshList={data.loadDocs}
                onOpenDoc={openDoc}
                onFileLink={handleOpenFileLink}
                onExternalLink={handleOpenExternalLink}
                onCloseReader={data.closeReader}
              />
            )}
          </div>

          <div className="written-sidebar-pane" hidden={activeTab !== "files"}>
            <WorkspaceFilesPanel
              workspaceId={workspaceId}
              active={visible && activeTab === "files" && (!isCompactTier || sidebarOverlayOpen)}
              filesSignal={filesSignal}
              dirtyGuardRef={filesDirtyGuardRef}
              onReadingChange={setFilesReading}
              onOpenCleanup={() => onOpenWorkspace(workspaceId, "cleanup")}
              onStatus={onStatus}
            />
          </div>

          <div className="written-sidebar-pane" hidden={activeTab !== "preview"}>
            <PreviewPanel
              workspaceId={workspaceId}
              active={visible && activeTab === "preview" && (!isCompactTier || sidebarOverlayOpen)}
              detectedLinks={detectedPreviewLinks}
              onCaptureToChat={handleCapturePreviewToChat}
              onStatus={onStatus}
              navigationRequest={previewNavRequest}
            />
          </div>
        </aside>
      </div>

      {data.group && contextMember && (
        <MemberContextPanel
          key={`${workspaceId}:${contextMember.id}`}
          workspaceId={workspaceId}
          visible={visible}
          groupActive={lifecycle === "active"}
          groupLifecycle={lifecycle}
          member={contextMember}
          memberAvatar={memberAvatars.get(contextMember.id)}
          members={data.group.members}
          statuses={data.statuses}
          onSelectMember={setContextMemberId}
          onClose={() => setContextMemberId(null)}
          onStartMember={data.startMember}
          onStopMember={stopMember}
          onInterruptMember={data.interruptMember}
          onRestartMember={setRestartTarget}
          onEditMemberIdentity={handleEditMemberIdentity}
          onApplyFallback={data.applyMemberFallback}
          onRestoreFallback={data.restoreMemberFallback}
          onRecoverMember={data.recoverMember}
          onRefreshQuota={data.refreshQuota}
          onDirectSend={data.directSendMember}
          onOpenDesktop={data.openDesktop}
          onOpenTerminal={data.openTerminal}
          onOpenWorkspaceSettings={() => onOpenWorkspace(workspaceId, "overview")}
          onEnterTui={data.enterTui}
          onExitTui={data.exitTui}
          pendingTuiInterrupt={
            pendingTuiConfirm && pendingTuiConfirm.memberId === contextMember.id
              ? { recordId: pendingTuiConfirm.recordId, seq: pendingTuiConfirm.seq }
              : null
          }
          onClearPendingTuiInterrupt={() => setPendingTuiConfirm(null)}
          onStatus={onStatus}
        />
      )}

      <MemberRestartDialog
        member={restartTarget}
        onClose={() => setRestartTarget(null)}
        onConfirm={data.restartMember}
      />

      <ProgressEditorDrawer
        open={progressDrawerOpen}
        progress={data.progress}
        members={data.group?.members ?? []}
        onClose={() => setProgressDrawerOpen(false)}
        onSave={data.saveProgress}
      />

      <TaskAssignDrawer
        open={assignDrawerOpen}
        members={data.group?.members ?? []}
        leadMemberId={data.group?.leadMemberId ?? ""}
        statuses={data.statuses}
        onClose={() => setAssignDrawerOpen(false)}
        onSubmit={handleAssignTask}
      />

      <GroupServicesDrawer
        open={servicesDrawerOpen}
        workspaceId={workspaceId}
        groupName={groupTitle}
        onClose={() => setServicesDrawerOpen(false)}
        onOpenPreviewUrl={handleOpenExternalLink}
        onOpenWorkspaceServices={() => onOpenWorkspace(workspaceId, "services")}
        onSummaryChange={handleServicesSummaryChange}
        onStatus={onStatus}
      />

      <GroupUsageDrawer
        open={usageDrawerOpen}
        workspaceId={workspaceId}
        groupName={groupTitle}
        leadMemberId={data.group?.leadMemberId}
        memberAvatars={memberAvatars}
        onClose={() => setUsageDrawerOpen(false)}
        onNavigateSection={onNavigateSection}
        onSummaryLoaded={handleUsageSummaryLoaded}
        onStatus={onStatus}
      />

      <ConfirmDialog
        open={Boolean(startConfirm)}
        title={startConfirm ? `确认启动成员「${startConfirm.memberName}」` : "确认启动成员"}
        text={
          startConfirm
            ? [
                `成员：${startConfirm.memberName}（${startConfirm.identityLabel}）`,
                startConfirm.taskTitle ? `关联任务：#${startConfirm.stepId} ${startConfirm.taskTitle}（启动成功后将标为进行中）` : null,
                startConfirm.quotaExhausted ? "注意：该成员当前额度已耗尽，启动后将暂缓自动投递。" : "启动后将接管该成员待投递队列。",
              ]
                .filter(Boolean)
                .join("\n")
            : ""
        }
        confirmLabel="确认启动"
        busy={confirmingStart}
        onCancel={() => {
          if (!confirmingStart) setStartConfirm(null);
        }}
        onConfirm={() => {
          if (!startConfirm) return;
          const req = startConfirm;
          setConfirmingStart(true);
          const run = req.stepId
            ? setTaskStatus({ stepId: req.stepId, status: "in_progress", startOwner: true, expectedOwner: req.memberId })
            : startMember(req.memberId);
          void run
            .then(() => setStartConfirm(null))
            .catch(async (err) => {
              const msg = formatVortexError(err);
              onStatus(msg, true);
              setDetailNotice({ tone: "error", text: msg });
              if (!req.stepId) return;
              // The renderer may receive only the error message across the preload bridge.
              const latest = await data.loadProgress();
              if ((err as VortexErrorLike | null)?.details?.code === "TASK_OWNER_CHANGED"
                || (latest && latest.steps.find((step) => step.id === req.stepId)?.owner !== req.memberId)) {
                setStartConfirm(null);
                data.refreshMemberStatuses();
              }
            })
            .finally(() => setConfirmingStart(false));
        }}
      />
      {historianDialog}
    </>
  );
}
