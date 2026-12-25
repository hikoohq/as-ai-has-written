import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import {
  supportsEmbeddedTerminal,
  type TerminalSessionInfo,
} from "@hikoo-core/ai-law-contracts";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  EmptyState,
  ListDetailLayout,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useViewportTier,
  type ListDetailMode,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { ChatPreviews } from "./chat-previews.js";
import { buildForwardTargetsSignature } from "./chat-timeline-memo.js";
import { resolveArchiveStopTargetName } from "./chat-ux-helpers.js";
import {
  QUICK_CLI_GROUP_ID,
  appendPaneToGroup,
  applyCliPaneLaunchResult,
  buildCliPaneIdentityRef,
  createCliGroupOperationCoordinator,
  isCliTerminalMissingError,
  launchCliPaneSession,
  makeCliId,
  matchSessionForPane,
  resolveOnboardingCliLaunchRef,
  resolveTargetCliGroupForExternalLaunch,
  summarizeCliGroupRuntime,
} from "./cli-group-layout.js";
import {
  CliGroupCreateDialog,
  CliGroupWorkspaceView,
  DirtyWorktreeConfirmDialog,
  sanitizeCliGroupForSave,
} from "./CliGroupWorkspaceView.js";
import {
  buildArchiveCompletedPlan,
  buildUndoArchivedCompletedItems,
  formatLifecycleChangeFeedback,
  type GroupSetLifecycleResult,
} from "./group-runtime-status.js";
import { SessionListPane } from "./GroupListPane.js";
import { GroupWorkspaceView } from "./GroupWorkspaceView.js";
import { RelayCreateDrawer } from "./RelayCreateDrawer.js";
import { RelayWorkspaceView } from "./RelayWorkspaceView.js";
import { SecretaryView } from "./SecretaryView.js";
import { clearSecretarySnapshots, isSecretaryRotating, pruneSecretarySnapshots, syncSecretarySnapshotBridge } from "./secretary-snapshot.js";
import { RelayRenameDialog } from "./SidebarMenu.js";
import { TaskAssignDrawer } from "./TaskAssignDrawer.js";
import {
  useWorkbenchUnsavedFileGuard,
  type WorkbenchFileDirtyGuard,
} from "./useWorkbenchUnsavedFileGuard.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { formatWrittenError, WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import {
  cliGroupListKey,
  cliGroupSelection,
  groupListKey,
  Icon,
  isGroupArchived,
  parseRelaySelection,
  relayListKey,
  relaySelection,
  secretaryListKey,
  secretarySelection,
  selectedCliGroupId,
  selectedSecretaryId as parseSecretaryId,
  type ArchiveCompletedResponse,
  type CatalogResponse,
  type CliGroup,
  type CliGroupPane,
  type CliGroupSaveOptions,
  type PendingQuickSwitchFocus,
  type CliGroupSaveResult,
  type CliGroupsNavRequest,
  type GroupDetailResponse,
  type GroupMember,
  type GroupSummary,
  type MainSectionNavPayload,
  type MemberStatusItem,
  type QuickSwitchRequest,
  type RelayThreadSummary,
  type SeatResumeRequest,
  type SecretaryHandoffRequest,
  type SecretarySummary,
  type SidebarSortableSectionId,
  type StandardIdentityItem,
  type TaskAssignResult,
  type WorkspaceCleanupSummary,
  type WorkspaceFilesSignal,
} from "./types.js";

export interface ChatWorkbenchPageProps {
  catalog: CatalogResponse;
  loaded: boolean;
  catalogError?: unknown;
  guideTrigger?: ReactNode;
  selectedId: string | null;
  onSelectId: (id: string | null, opts?: { openDetail?: boolean }) => void;
  standardIdentities: StandardIdentityItem[];
  chatSignal: number;
  groupChangedSignal: number;
  docsSignal: number;
  filesSignal?: WorkspaceFilesSignal;
  progressSignal: number;
  statusSignal: number;
  secretarySignal: number;
  relaySignal: number;
  cliSessions?: readonly TerminalSessionInfo[];
  cliGroupsNavRequest?: CliGroupsNavRequest | null;
  onCliGroupsNavHandled?: (seq: number) => void;
  onCliGroupsReplace?: (cliGroups: CliGroup[]) => void;
  onCliSessionStarted?: (session: TerminalSessionInfo) => void;
  onCliSessionKilled?: (terminalId: string) => void;
  relayCreateRequest?: { workspaceId?: string; seq: number } | null;
  seatResumeRequest?: SeatResumeRequest | null;
  onSeatResumeHandled?: (seq: number) => void;
  secretaryHandoffRequest?: SecretaryHandoffRequest | null;
  onSecretaryHandoffHandled?: (seq: number) => void;
  visible: boolean;
  sectionEpoch: number;
  chatRevealSeq?: number;
  quickSwitchRequest?: QuickSwitchRequest | null;
  onQuickSwitchHandled?: (seq: number) => void;
  unreadKeys?: ReadonlySet<string>;
  onDetailVisibleChange?: (detailVisible: boolean) => void;
  onSessionAtBottomChange?: (sessionKey: string, atBottom: boolean) => void;
  onSessionDeleted?: (sessionKey: string) => void;
  fileDirtyGuardRef?: MutableRefObject<WorkbenchFileDirtyGuard | null>;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onRefreshCatalog: (options?: { throwOnError?: boolean; includeQuota?: boolean }) => Promise<void>;
  onGroupMembersLoaded?: (workspaceId: string, names: ReadonlyMap<string, string>) => void;
  onGroupSessionsLoaded?: (workspaceId: string, sessionIds: readonly string[]) => void;
  onRelaySessionsLoaded?: (workspaceId: string, threadId: string, sessionIds: readonly string[]) => void;
  onStatus: (text: string, error?: boolean) => void;
}

interface AssignTaskTarget {
  workspaceId: string;
  groupName: string;
  members: GroupMember[];
  leadMemberId: string;
  statuses: Map<string, MemberStatusItem>;
}

export function ChatWorkbenchPage({
  catalog,
  loaded,
  catalogError,
  guideTrigger,
  selectedId,
  onSelectId,
  standardIdentities,
  chatSignal,
  groupChangedSignal,
  docsSignal,
  filesSignal,
  progressSignal,
  statusSignal,
  secretarySignal,
  relaySignal,
  cliSessions = [],
  cliGroupsNavRequest,
  onCliGroupsNavHandled,
  onCliGroupsReplace,
  onCliSessionStarted,
  onCliSessionKilled,
  relayCreateRequest,
  seatResumeRequest,
  onSeatResumeHandled,
  secretaryHandoffRequest,
  onSecretaryHandoffHandled,
  visible,
  sectionEpoch,
  chatRevealSeq = 0,
  quickSwitchRequest = null,
  onQuickSwitchHandled,
  unreadKeys,
  onDetailVisibleChange,
  onSessionAtBottomChange,
  onSessionDeleted,
  fileDirtyGuardRef,
  onNavigateSection,
  onRefreshCatalog,
  onGroupMembersLoaded,
  onGroupSessionsLoaded,
  onRelaySessionsLoaded,
  onStatus,
}: ChatWorkbenchPageProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const previews = useMemo(() => new ChatPreviews(), [bridge]);
  const toast = usePaperToast();
  const tier = useViewportTier();
  const { activeFileGuardRef, guardWorkbenchAction } = useWorkbenchUnsavedFileGuard(fileDirtyGuardRef);
  const { openScanHarness } = useWrittenIdentityContext();
  const hasAnyIdentity = catalog.identities.length > 0;
  const [search, setSearch] = useState("");
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">(() =>
    chatRevealSeq > 0 && selectedId ? "detail" : "list",
  );
  const lastChatRevealSeqRef = useRef(chatRevealSeq);
  useEffect(() => {
    if (chatRevealSeq === lastChatRevealSeqRef.current) return;
    lastChatRevealSeqRef.current = chatRevealSeq;
    if (selectedId) setMobileView("detail");
  }, [chatRevealSeq, selectedId]);
  const [localRevealSeq, setLocalRevealSeq] = useState(0);
  const [createRelayOpen, setCreateRelayOpen] = useState(false);
  const [createRelayWsId, setCreateRelayWsId] = useState<string | undefined>(undefined);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [archivingCompleted, setArchivingCompleted] = useState(false);
  const [assignTarget, setAssignTarget] = useState<AssignTaskTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<RelayThreadSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RelayThreadSummary | null>(null);
  const [deletingRelay, setDeletingRelay] = useState(false);
  const [archiveStopTarget, setArchiveStopTarget] = useState<{ key: string; name: string } | null>(null);
  const [archivingStopActive, setArchivingStopActive] = useState(false);
  const [createCliGroupOpen, setCreateCliGroupOpen] = useState(false);
  const [renameCliTarget, setRenameCliTarget] = useState<CliGroup | null>(null);
  const [deleteCliTarget, setDeleteCliTarget] = useState<CliGroup | null>(null);
  const [dirtyCliWorktreesConfirm, setDirtyCliWorktreesConfirm] = useState<
    Array<{ groupId: string; paneId: string; path: string }> | null
  >(null);
  const [forcingDirtyCliWorktrees, setForcingDirtyCliWorktrees] = useState(false);
  const [deletingCliGroup, setDeletingCliGroup] = useState(false);
  const handledCliNavSeqRef = useRef(0);

  useEffect(() => {
    if (!relayCreateRequest?.seq) return;
    setCreateRelayWsId(relayCreateRequest.workspaceId);
    setCreateRelayOpen(true);
  }, [relayCreateRequest]);

  useEffect(() => {
    syncSecretarySnapshotBridge(bridge);
  }, [bridge]);

  useUiEvent("throne.disconnected", () => {
    previews.clear();
    clearSecretarySnapshots();
  });

  useLayoutEffect(() => {
    if (loaded) previews.prune(catalog);
  }, [previews, loaded, catalog]);

  useEffect(() => {
    if (!loaded) return;
    pruneSecretarySnapshots(new Set((catalog.secretaries ?? []).map((s) => s.id)));
  }, [loaded, catalog.secretaries]);

  useEffect(() => {
    setAssignTarget(null);
    setRenameTarget(null);
    setDeleteTarget(null);
    setArchiveStopTarget(null);
    setDirtyCliWorktreesConfirm(null);
  }, [sectionEpoch]);

  const secretaries = catalog.secretaries ?? [];
  const relayThreads = catalog.relayThreads ?? [];
  const cliGroups = catalog.cliGroups ?? [];
  const forwardTargetsSig = buildForwardTargetsSignature({
    groups: catalog.groups,
    secretaries,
    relayThreads,
    loading: !loaded,
  });
  const forwardTargets = useMemo(
    () => ({ groups: catalog.groups, secretaries, relayThreads, loading: !loaded }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [forwardTargetsSig],
  );
  const activeSecretaryId = parseSecretaryId(selectedId);
  const activeRelay = parseRelaySelection(selectedId);
  const activeCliGroupId = selectedCliGroupId(selectedId);
  const selectedSecretary = useMemo<SecretarySummary | null>(
    () => (activeSecretaryId ? (secretaries.find((s) => s.id === activeSecretaryId) ?? null) : null),
    [secretaries, activeSecretaryId],
  );
  const selectedCliGroup = useMemo<CliGroup | null>(
    () => (activeCliGroupId ? (cliGroups.find((g) => g.id === activeCliGroupId) ?? null) : null),
    [cliGroups, activeCliGroupId],
  );

  const selectedGroup = useMemo<GroupSummary | null>(
    () =>
      selectedId && !activeSecretaryId && !activeRelay && !activeCliGroupId
        ? (catalog.groups.find((g) => g.workspaceId === selectedId) ?? null)
        : null,
    [catalog.groups, selectedId, activeSecretaryId, activeRelay, activeCliGroupId],
  );

  const activeListCount = useMemo(() => {
    const archived = new Set(catalog.listPrefs?.archived ?? []);
    let count = 0;
    for (const g of catalog.groups) {
      if (!archived.has(groupListKey(g.workspaceId))) count++;
    }
    for (const s of secretaries) {
      if (!archived.has(secretaryListKey(s.id))) count++;
    }
    for (const t of relayThreads) {
      if (!archived.has(relayListKey(t.workspaceId, t.id))) count++;
    }
    for (const c of cliGroups) {
      if (!archived.has(cliGroupListKey(c.id))) count++;
    }
    return count;
  }, [catalog.groups, secretaries, relayThreads, cliGroups, catalog.listPrefs?.archived]);

  const runKeyAction = useCallback(
    async (key: string, work: () => Promise<void>) => {
      setBusyKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        await work();
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        toast.push({ tone: "error", text: msg });
      } finally {
        setBusyKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [onStatus, toast],
  );

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const prevSelectedIdRef = useRef(selectedId);
  const [pendingQuickSwitchFocus, setPendingQuickSwitchFocus] = useState<PendingQuickSwitchFocus | null>(null);
  const quickSwitchIntentSeqRef = useRef(0);

  const cancelPendingQuickSwitchFocus = useCallback(() => {
    quickSwitchIntentSeqRef.current += 1;
    setPendingQuickSwitchFocus(null);
  }, []);

  const consumeQuickSwitchFocus = useCallback((seq: number) => {
    setPendingQuickSwitchFocus((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  useEffect(() => {
    if (!visible) {
      cancelPendingQuickSwitchFocus();
    }
  }, [visible, cancelPendingQuickSwitchFocus]);

  useEffect(() => {
    const prevSelected = prevSelectedIdRef.current;
    prevSelectedIdRef.current = selectedId;
    if (prevSelected !== selectedId) {
      setPendingQuickSwitchFocus((prev) => (prev && prev.selectionId !== selectedId ? null : prev));
    }
  }, [selectedId]);

  const openWorkspace = useCallback(
    (workspaceId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      if (selectedIdRef.current === workspaceId) {
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const openWorkspaceWithReveal = useCallback(
    (workspaceId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      if (selectedIdRef.current === workspaceId) {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const openSecretary = useCallback(
    (secId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      const nextId = secretarySelection(secId);
      if (selectedIdRef.current === nextId) {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const openSecretaryWithReveal = useCallback(
    (secId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      const nextId = secretarySelection(secId);
      if (selectedIdRef.current === nextId) {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const openRelay = useCallback(
    (workspaceId: string, threadId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      const nextId = relaySelection(workspaceId, threadId);
      if (selectedIdRef.current === nextId) {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const openRelayWithReveal = useCallback(
    (workspaceId: string, threadId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      const nextId = relaySelection(workspaceId, threadId);
      if (selectedIdRef.current === nextId) {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [guardWorkbenchAction, onSelectId],
  );

  const openCreateRelay = useCallback((workspaceId?: string) => {
    setCreateRelayWsId(workspaceId);
    setCreateRelayOpen(true);
  }, []);

  const openCreateSecretary = useCallback(() => {
    onNavigateSection({ pageId: "written-secretary", section: "secretary", action: "new-secretary" });
  }, [onNavigateSection]);

  const openCreateGroup = useCallback(() => {
    onNavigateSection({ pageId: "written-groups", section: "groups", action: "new-group" });
  }, [onNavigateSection]);

  const openManageSecretaries = useCallback(() => {
    onNavigateSection({ pageId: "written-secretary", section: "secretary" });
  }, [onNavigateSection]);

  const openCreateCliGroup = useCallback(() => {
    setCreateCliGroupOpen(true);
  }, []);

  const openSecretaryConfig = useCallback(
    (id: string) => {
      onNavigateSection({ pageId: "written-secretary", section: "secretary", secretaryId: id });
    },
    [onNavigateSection],
  );

  const openGroupConfig = useCallback(
    (wsId: string) => {
      onNavigateSection({ pageId: "written-groups", section: "groups", workspaceId: wsId });
    },
    [onNavigateSection],
  );

  const requestRelayRename = useCallback((thread: RelayThreadSummary) => {
    setRenameTarget(thread);
  }, []);

  const requestRelayDelete = useCallback(
    (thread: RelayThreadSummary) => {
      if (selectedIdRef.current === relaySelection(thread.workspaceId, thread.id)) {
        guardWorkbenchAction(() => setDeleteTarget(thread));
        return;
      }
      setDeleteTarget(thread);
    },
    [guardWorkbenchAction],
  );

  const requestCliGroupRename = useCallback((grp: CliGroup) => {
    setRenameCliTarget(grp);
  }, []);

  const requestCliGroupDelete = useCallback((grp: CliGroup) => {
    setDeleteCliTarget(grp);
  }, []);

  const openCliGroup = useCallback(
    (groupId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      const nextId = cliGroupSelection(groupId);
      if (selectedIdRef.current === nextId) {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const openCliGroupWithReveal = useCallback(
    (groupId: string) => {
      cancelPendingQuickSwitchFocus();
      setGroupMemberFocusRequest(null);
      const nextId = cliGroupSelection(groupId);
      if (selectedIdRef.current === nextId) {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setLocalRevealSeq((n) => n + 1);
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [cancelPendingQuickSwitchFocus, guardWorkbenchAction, onSelectId],
  );

  const cliGroupsRef = useRef<CliGroup[]>(cliGroups);
  cliGroupsRef.current = cliGroups;
  const cliSessionsRef = useRef<readonly TerminalSessionInfo[]>(cliSessions);
  cliSessionsRef.current = cliSessions;
  const cliCoordinatorRef = useRef(createCliGroupOperationCoordinator());
  const [cliFocusRequest, setCliFocusRequest] = useState<{ groupId: string; paneId: string; seq: number } | null>(null);
  const cliFocusSeqRef = useRef(0);
  const [activeCliPanesByGroup, setActiveCliPanesByGroup] = useState<Readonly<Record<string, string>>>({});
  const [groupMemberFocusRequest, setGroupMemberFocusRequest] = useState<{
    workspaceId: string;
    memberId: string;
    seq: number;
  } | null>(null);
  const groupMemberFocusSeqRef = useRef(0);

  const handleActiveCliPaneChange = useCallback((groupId: string, paneId: string) => {
    setActiveCliPanesByGroup((prev) => (prev[groupId] === paneId ? prev : { ...prev, [groupId]: paneId }));
  }, []);

  const consumeGroupMemberFocus = useCallback((seq: number) => {
    setGroupMemberFocusRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const openCliPane = useCallback(
    (groupId: string, paneId: string) => {
      setGroupMemberFocusRequest(null);
      const nextId = cliGroupSelection(groupId);
      const apply = () => {
        setActiveCliPanesByGroup((prev) => (prev[groupId] === paneId ? prev : { ...prev, [groupId]: paneId }));
        setCliFocusRequest({ groupId, paneId, seq: ++cliFocusSeqRef.current });
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      };
      if (selectedIdRef.current === nextId) {
        apply();
        return;
      }
      guardWorkbenchAction(apply);
    },
    [guardWorkbenchAction, onSelectId],
  );

  const openGroupMember = useCallback(
    (workspaceId: string, memberId: string) => {
      const apply = () => {
        setGroupMemberFocusRequest({
          workspaceId,
          memberId,
          seq: ++groupMemberFocusSeqRef.current,
        });
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
      };
      if (selectedIdRef.current === workspaceId) {
        apply();
        return;
      }
      guardWorkbenchAction(apply);
    },
    [guardWorkbenchAction, onSelectId],
  );

  const handleSaveCliGroup = useCallback(
    async (next: CliGroup, options?: CliGroupSaveOptions): Promise<CliGroup | null> => {
      if (!bridge) return null;
      try {
        const res = await bridge.invoke<CliGroupSaveResult>("cliGroups.save", {
          group: sanitizeCliGroupForSave(next),
          ...(options?.requireExisting ? { requireExisting: true } : {}),
        });
        if (Array.isArray(res?.cliGroups)) {
          cliGroupsRef.current = res.cliGroups;
          onCliGroupsReplace?.(res.cliGroups);
        }
        if (res?.skippedDeleted || !res?.group) return null;
        return res.group;
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        toast.push({ tone: "error", text: msg });
        return null;
      }
    },
    [bridge, onCliGroupsReplace, onStatus, toast],
  );

  const handleMutateCliGroup = useCallback(
    async (groupId: string, mutator: (latest: CliGroup) => CliGroup | null): Promise<CliGroup | null> => {
      return cliCoordinatorRef.current.runSerial(`group:${groupId}`, async () => {
        const current = cliGroupsRef.current.find((g) => g.id === groupId);
        if (!current) return null;
        const next = mutator(current);
        if (!next) return null;
        return handleSaveCliGroup(next, { requireExisting: true });
      });
    },
    [handleSaveCliGroup],
  );

  const handleCreateCliGroup = useCallback(
    async (group: CliGroup, autoLaunch: boolean) => {
      const saved = await handleSaveCliGroup(group);
      if (!saved) return;
      openCliGroupWithReveal(saved.id);
      if (!autoLaunch || !bridge) return;
      const coordinator = cliCoordinatorRef.current;
      const deleteGen = coordinator.getDeleteGeneration(saved.id);
      const embeddedSupported = supportsEmbeddedTerminal(bridge.platform);
      for (const pane of saved.panes) {
        if (coordinator.isStale(saved.id, deleteGen)) return;
        if (!coordinator.tryAcquirePaneLaunch(saved.id, pane.id)) continue;
        try {
          const outcome = await launchCliPaneSession({
            bridge,
            embeddedSupported,
            groupId: saved.id,
            pane,
            fallbackCwd: saved.defaultCwd,
            resume: false,
            isolationUnsupportedMessage: t(
              "written.cli.externalShellIsolationUnsupported",
              "已启用工作区写边界沙箱的普通终端无法在外部系统终端中保持隔离，请取消勾选沙箱或在内置终端中启动。",
            ),
            missingIdentityMessage: t("written.cli.identityLabel", "选择 AI 身份"),
          });
          if (outcome.mode === "embedded") {
            if (coordinator.isStale(saved.id, deleteGen)) {
              await bridge.invoke("terminal.kill", { terminalId: outcome.session.terminalId }).catch(() => undefined);
              onCliSessionKilled?.(outcome.session.terminalId);
              return;
            }
            onCliSessionStarted?.(outcome.session);
            const committed = await handleMutateCliGroup(saved.id, (latest) => ({
              ...latest,
              panes: latest.panes.map((p) =>
                p.id === pane.id
                  ? applyCliPaneLaunchResult(
                      p,
                      {
                        terminalId: outcome.session.terminalId,
                        nativeSessionId: outcome.nativeSessionId,
                        recordId: outcome.recordId,
                      },
                      { resume: false },
                    )
                  : p,
              ),
            }));
            if (!committed) {
              await bridge.invoke("terminal.kill", { terminalId: outcome.session.terminalId }).catch(() => undefined);
              onCliSessionKilled?.(outcome.session.terminalId);
              return;
            }
          }
        } catch (err) {
          toast.push({ tone: "error", text: formatVortexError(err) });
        } finally {
          coordinator.releasePaneLaunch(saved.id, pane.id);
        }
      }
    },
    [bridge, handleMutateCliGroup, handleSaveCliGroup, onCliSessionKilled, onCliSessionStarted, openCliGroupWithReveal, toast],
  );

  const handleRenameCliGroupSubmit = useCallback(
    async (nextTitle: string) => {
      if (!renameCliTarget) return;
      const trimmed = nextTitle.trim();
      await handleMutateCliGroup(renameCliTarget.id, (latest) => ({ ...latest, name: trimmed }));
    },
    [handleMutateCliGroup, renameCliTarget],
  );

  const handleDeleteCliGroupConfirm = useCallback(async () => {
    if (!bridge || !deleteCliTarget || deletingCliGroup) return;
    setDeletingCliGroup(true);
    const groupId = deleteCliTarget.id;
    const coordinator = cliCoordinatorRef.current;
    // Fence any in-flight pane launches for this group immediately so late completions kill orphans instead of resurrecting the group.
    coordinator.markDeleted(groupId);
    try {
      const latestGroup = cliGroupsRef.current.find((g) => g.id === groupId) ?? deleteCliTarget;
      const sessionsToRelease = new Map<string, TerminalSessionInfo>();
      for (const pane of latestGroup.panes) {
        const matched = matchSessionForPane(groupId, pane, cliSessionsRef.current);
        if (matched) sessionsToRelease.set(matched.terminalId, matched);
      }
      for (const s of cliSessionsRef.current) {
        if (s.meta?.cliGroupId === groupId) {
          sessionsToRelease.set(s.terminalId, s);
        }
      }
      for (const session of sessionsToRelease.values()) {
        try {
          await bridge.invoke("terminal.kill", { terminalId: session.terminalId });
          onCliSessionKilled?.(session.terminalId);
        } catch (err) {
          if (isCliTerminalMissingError(err)) {
            onCliSessionKilled?.(session.terminalId);
            continue;
          }
          if (session.status === "running") {
            const msg = formatVortexError(err);
            onStatus(msg, true);
            toast.push({ tone: "error", text: msg });
            return;
          }
        }
      }
      const res = await bridge.invoke<{ deleted?: boolean; cliGroups?: CliGroup[] }>("cliGroups.delete", {
        groupId,
      });
      if (Array.isArray(res?.cliGroups)) {
        cliGroupsRef.current = res.cliGroups;
        onCliGroupsReplace?.(res.cliGroups);
      }
      if (selectedId === cliGroupSelection(groupId)) {
        onSelectId(null);
      }
      setDeleteCliTarget(null);
      const dirtyWorktrees: Array<{ groupId: string; paneId: string; path: string }> = [];
      const seenPaths = new Set<string>();
      for (const pane of latestGroup.panes) {
        const wtPath = pane.worktreePath?.trim();
        if (!wtPath || seenPaths.has(wtPath)) continue;
        seenPaths.add(wtPath);
        try {
          const cleanupRes = await bridge.invoke<import("./types.js").CliGroupCleanupWorktreeResult>(
            "cliGroups.cleanupPaneWorktree",
            {
              groupId,
              paneId: pane.id,
              path: wtPath,
            },
          );
          if (cleanupRes?.dirty === true && !cleanupRes.cleaned) {
            dirtyWorktrees.push({ groupId, paneId: pane.id, path: wtPath });
          }
        } catch (cleanupErr) {
          toast.push({ tone: "warn", text: formatVortexError(cleanupErr) });
        }
      }
      if (dirtyWorktrees.length > 0) {
        setDirtyCliWorktreesConfirm(dirtyWorktrees);
      }
    } catch (err) {
      const msg = formatVortexError(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setDeletingCliGroup(false);
    }
  }, [
    bridge,
    deleteCliTarget,
    deletingCliGroup,
    onCliGroupsReplace,
    onCliSessionKilled,
    onSelectId,
    onStatus,
    selectedId,
    toast,
  ]);

  const handleReorderSections = useCallback(
    (nextOrder: SidebarSortableSectionId[]) => {
      if (!bridge) return;
      void bridge
        .invoke("listPrefs.setSectionOrder", { sectionOrder: nextOrder })
        .then(() => onRefreshCatalog())
        .catch((err) => {
          const msg = formatVortexError(err);
          onStatus(msg, true);
          toast.push({ tone: "error", text: msg });
        });
    },
    [bridge, onRefreshCatalog, onStatus, toast],
  );

  // Consume external entry navigation into 主工作台「CLI 组」(serialized & idempotent per seq)
  useEffect(() => {
    if (!loaded || !bridge || !cliGroupsNavRequest) return;
    if (cliGroupsNavRequest.seq <= handledCliNavSeqRef.current) return;
    handledCliNavSeqRef.current = cliGroupsNavRequest.seq;
    const req = cliGroupsNavRequest;
    onCliGroupsNavHandled?.(req.seq);

    void cliCoordinatorRef.current.runSerial("external-nav", async () => {
      const archivedKeys = new Set(catalog.listPrefs?.archived ?? []);
      let liveSessions: readonly TerminalSessionInfo[] = cliSessionsRef.current;
      let matchedSession = req.terminalId
        ? liveSessions.find((s) => s.terminalId === req.terminalId)
        : undefined;
      let listFailed = false;
      if (req.terminalId && !matchedSession) {
        try {
          const listed = await bridge.invoke<{ sessions?: TerminalSessionInfo[] }>("terminal.list", {
            scope: "workbench",
          });
          if (Array.isArray(listed?.sessions)) {
            liveSessions = listed.sessions;
            matchedSession = listed.sessions.find((s) => s.terminalId === req.terminalId);
            if (matchedSession) onCliSessionStarted?.(matchedSession);
          }
        } catch {
          listFailed = true;
        }
      }

      const currentGroups = cliGroupsRef.current;

      // Bare `tab=cli-groups` navigation without a specific terminal or write-code launch:
      if (!req.terminalId && req.action !== "write-code") {
        const preferred =
          currentGroups.find((g) => !archivedKeys.has(cliGroupListKey(g.id))) ?? currentGroups[0];
        if (preferred) {
          openCliGroupWithReveal(preferred.id);
          return;
        }
        const fallbackCwd =
          req.cwd?.trim() ||
          catalog.workspaces.find((w) => !w.archived && !w.rootMissing && w.rootPath?.trim())?.rootPath?.trim() ||
          "/";
        const paneId = makeCliId("pane");
        const now = new Date().toISOString();
        const created = await handleSaveCliGroup({
          id: QUICK_CLI_GROUP_ID,
          name: t("written.cli.quickGroupName", "快速终端组"),
          defaultCwd: fallbackCwd,
          layout: { type: "leaf", paneId },
          panes: [{ id: paneId, kind: "shell", cwd: fallbackCwd, workspaceIsolation: false }],
          activePaneId: paneId,
          createdAt: now,
          updatedAt: now,
        });
        if (created) openCliGroupWithReveal(created.id);
        return;
      }

      const effectiveCwd =
        req.cwd?.trim() ||
        matchedSession?.cwd?.trim() ||
        catalog.workspaces.find((w) => !w.archived && !w.rootMissing && w.rootPath?.trim())?.rootPath?.trim() ||
        "/";
      const resolution = resolveTargetCliGroupForExternalLaunch(currentGroups, archivedKeys, {
        terminalId: req.terminalId,
        cwd: effectiveCwd,
        sessionMeta: matchedSession?.meta,
      });

      if (resolution.kind === "existing-pane") {
        setCliFocusRequest({
          groupId: resolution.groupId,
          paneId: resolution.paneId,
          seq: ++cliFocusSeqRef.current,
        });
        openCliGroupWithReveal(resolution.groupId);
        return;
      }

      // B05: Existing terminalId that cannot be resolved MUST NEVER fall through to launching a new Shell.
      if (req.terminalId && !matchedSession) {
        const msg = listFailed
          ? t("written.cli.externalTerminalLookupFailed", "无法读取终端运行状态，请稍后重试。")
          : t("written.cli.externalTerminalGone", "该终端会话已结束或已关闭。");
        onStatus(msg, listFailed);
        toast.push({ tone: listFailed ? "error" : "warn", text: msg });
        return;
      }

      const paneId = makeCliId("pane");
      const targetGroupId = resolution.groupId;
      const coordinator = cliCoordinatorRef.current;
      const existedBeforeLaunch = resolution.kind === "append-group";
      const targetDeleteGen = coordinator.getDeleteGeneration(targetGroupId);
      const wasTargetGroupDeleted = () =>
        existedBeforeLaunch &&
        (coordinator.isStale(targetGroupId, targetDeleteGen) ||
          !cliGroupsRef.current.some((g) => g.id === targetGroupId));
      const releaseOrphanTerminal = async (terminalId: string) => {
        try {
          await bridge.invoke("terminal.kill", { terminalId });
          onCliSessionKilled?.(terminalId);
        } catch (err) {
          if (isCliTerminalMissingError(err)) {
            onCliSessionKilled?.(terminalId);
            return;
          }
          const msg = formatVortexError(err);
          onStatus(msg, true);
          toast.push({ tone: "error", text: msg });
        }
      };
      let newPane: CliGroupPane;
      let launchedTerminalId: string | null = null;

      if (matchedSession) {
        const ref = buildCliPaneIdentityRef(matchedSession.meta);
        const isTui = matchedSession.kind === "tui" && Boolean(ref);
        newPane = {
          id: paneId,
          kind: isTui ? "tui" : "shell",
          title: matchedSession.meta?.identityName || matchedSession.title || undefined,
          cwd: matchedSession.cwd || effectiveCwd,
          ...(isTui && ref ? { identityRef: ref } : {}),
          workspaceIsolation: Boolean(matchedSession.meta?.workspaceIsolation),
          ...(matchedSession.meta?.nativeSessionId ? { lastNativeSessionId: matchedSession.meta.nativeSessionId } : {}),
          ...(matchedSession.meta?.recordId ? { lastRecordId: matchedSession.meta.recordId } : {}),
          lastTerminalId: matchedSession.terminalId,
        };
      } else {
        // Explicit onboarding `action === "write-code"`: zero-friction direct launch using shared pipeline (B11 + B15 + Bear B4)
        const launchRef = resolveOnboardingCliLaunchRef(
          req.selectedHarnessId,
          standardIdentities,
          catalog.adapterCapabilities,
        );
        const draftPane: CliGroupPane = {
          id: paneId,
          kind: launchRef ? "tui" : "shell",
          cwd: effectiveCwd,
          ...(launchRef ? { identityRef: launchRef } : {}),
          workspaceIsolation: false,
        };
        const embeddedSupported = supportsEmbeddedTerminal(bridge.platform);
        let finalPane = draftPane;
        try {
          const outcome = await launchCliPaneSession({
            bridge,
            embeddedSupported,
            groupId: targetGroupId,
            pane: draftPane,
            fallbackCwd: effectiveCwd,
            resume: false,
            isolationUnsupportedMessage: t(
              "written.cli.externalShellIsolationUnsupported",
              "已启用工作区写边界沙箱的普通终端无法在外部系统终端中保持隔离，请取消勾选沙箱或在内置终端中启动。",
            ),
            missingIdentityMessage: t("written.cli.identityLabel", "选择 AI 身份"),
          });
          if (outcome.mode === "embedded") {
            if (wasTargetGroupDeleted()) {
              await releaseOrphanTerminal(outcome.session.terminalId);
              return;
            }
            launchedTerminalId = outcome.session.terminalId;
            onCliSessionStarted?.(outcome.session);
            finalPane = applyCliPaneLaunchResult(
              draftPane,
              {
                terminalId: outcome.session.terminalId,
                nativeSessionId: outcome.nativeSessionId,
                recordId: outcome.recordId,
              },
              { resume: false },
            );
          }
        } catch (err) {
          if (wasTargetGroupDeleted()) return;
          toast.push({ tone: "error", text: formatVortexError(err) });
        }
        if (wasTargetGroupDeleted()) return;
        newPane = finalPane;
      }

      if (resolution.kind === "append-group") {
        const saved = await handleMutateCliGroup(resolution.groupId, (latest) =>
          appendPaneToGroup(latest, newPane),
        );
        if (saved) {
          setCliFocusRequest({
            groupId: saved.id,
            paneId: newPane.id,
            seq: ++cliFocusSeqRef.current,
          });
          openCliGroupWithReveal(saved.id);
          return;
        }
        // #171: Never fall through to handleSaveCliGroup and resurrect a CLI group that was deleted while awaiting launch/mutation.
        if (wasTargetGroupDeleted()) {
          if (launchedTerminalId) {
            await releaseOrphanTerminal(launchedTerminalId);
          }
          return;
        }
      }

      const now = new Date().toISOString();
      const latestCount = cliGroupsRef.current.length;
      const fallbackGroupId = cliGroupsRef.current.some((g) => g.id === targetGroupId)
        ? makeCliId("cli")
        : targetGroupId;
      const created = await handleSaveCliGroup({
        id: fallbackGroupId,
        name:
          fallbackGroupId === QUICK_CLI_GROUP_ID
            ? t("written.cli.quickGroupName", "快速终端组")
            : `${t("written.cli.quickGroupName", "快速终端组")} · ${latestCount + 1}`,
        defaultCwd: effectiveCwd,
        layout: { type: "leaf", paneId },
        panes: [newPane],
        activePaneId: paneId,
        createdAt: now,
        updatedAt: now,
      });
      if (created) {
        setCliFocusRequest({
          groupId: created.id,
          paneId,
          seq: ++cliFocusSeqRef.current,
        });
        openCliGroupWithReveal(created.id);
      }
    });
  }, [
    bridge,
    catalog.adapterCapabilities,
    catalog.listPrefs?.archived,
    catalog.workspaces,
    cliGroupsNavRequest,
    handleMutateCliGroup,
    handleSaveCliGroup,
    loaded,
    onCliGroupsNavHandled,
    onCliSessionStarted,
    onStatus,
    openCliGroupWithReveal,
    standardIdentities,
    toast,
  ]);

  const handleTogglePin = useCallback(
    (key: string, nextPinned: boolean) => {
      if (!bridge) return;
      void runKeyAction(key, async () => {
        await bridge.invoke("listPrefs.set", { key, pinned: nextPinned });
        await onRefreshCatalog();
        onStatus(nextPinned ? "已置顶至列表顶部。" : "已取消置顶。");
      });
    },
    [bridge, runKeyAction, onRefreshCatalog, onStatus],
  );

  const promptArtifactsCleanupIfReclaimable = useCallback(
    (workspaceId: string, groupName: string) => {
      if (!bridge || !catalog.workspaces.some((w) => w.id === workspaceId)) return;
      void bridge
        .invoke<WorkspaceCleanupSummary>("workspaceFiles.cleanupSummary", { workspaceId })
        .then((summary) => {
          if (!summary || (summary.hikooManagedReclaimBytes ?? 0) <= 0) return;
          toast.push({
            tone: "info",
            text: t("written.artifacts.reclaimToastText", "项目组「{name}」已完结，可按需安全回收托管中间产物。", {
              name: groupName,
            }),
            durationMs: 6500,
            action: {
              label: t("written.artifacts.reclaimHint", "前往结项清理 ↗"),
              onClick: () =>
                onNavigateSection({
                  pageId: "plugin-hikoo-library-of-ai",
                  workspaceId,
                  tab: "cleanup",
                }),
            },
          });
        })
        .catch(() => undefined);
    },
    [bridge, catalog.workspaces, onNavigateSection, toast],
  );

  const handleToggleArchive = useCallback(
    (key: string, nextArchived: boolean) => {
      if (!bridge) return;
      void runKeyAction(key, async () => {
        try {
          await bridge.invoke("listPrefs.set", { key, archived: nextArchived });
          await onRefreshCatalog();
          onStatus(
            nextArchived
              ? t("written.archive.doneCollapsed", "已归档，可在底部「已归档」展开查看或恢复。")
              : t("written.archive.restored", "已取消归档并恢复至主列表。"),
          );
        } catch (err) {
          const code = (err as { details?: { code?: string } } | null)?.details?.code;
          if (nextArchived && (code === "WORKSPACE_ACTIVE_SESSIONS" || code === "RELAY_ACTIVE")) {
            const targetName = resolveArchiveStopTargetName(key, {
              groups: catalog.groups,
              relayThreads,
              workspaces: catalog.workspaces,
            });
            setArchiveStopTarget({ key, name: targetName });
            return;
          }
          throw err;
        }
      });
    },
    [bridge, catalog.groups, catalog.workspaces, relayThreads, runKeyAction, onRefreshCatalog, onStatus],
  );

  const handleConfirmArchiveStopActive = useCallback(async () => {
    if (!bridge || !archiveStopTarget || archivingStopActive) return;
    setArchivingStopActive(true);
    try {
      await bridge.invoke("listPrefs.set", {
        key: archiveStopTarget.key,
        archived: true,
        stopActive: true,
      });
      await onRefreshCatalog();
      setArchiveStopTarget(null);
      onStatus(t("written.archive.doneStoppedAndCollapsed", "已停止活跃会话并归档，可在底部「已归档」展开查看或恢复。"));
    } catch (err) {
      const msg = formatVortexError(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
      setArchiveStopTarget(null);
    } finally {
      setArchivingStopActive(false);
    }
  }, [archiveStopTarget, archivingStopActive, bridge, onRefreshCatalog, onStatus, toast]);

  const handleArchiveCompleted = useCallback(() => {
    if (!bridge || archivingCompleted) return;
    if (buildArchiveCompletedPlan(catalog.groups, catalog.listPrefs).count === 0) return;
    setArchivingCompleted(true);
    void (async () => {
      try {
        const res = await bridge.invoke<ArchiveCompletedResponse>("listPrefs.archiveCompleted", {});
        await onRefreshCatalog();
        const archived = Array.isArray(res?.archived) ? res.archived : [];
        if (archived.length === 0) {
          onStatus(t("written.groups.archiveCompletedNone", "当前没有待归档的已完成项目组。"));
          return;
        }
        const undoItems = buildUndoArchivedCompletedItems(archived);
        const doneText = t("written.groups.archiveCompletedDone", "已归档 {count} 个已完成项目组", {
          count: archived.length,
        });
        onStatus(`${doneText}。`);
        toast.push({
          tone: "ok",
          text: doneText,
          durationMs: 6500,
          action: {
            label: t("written.groups.archiveCompletedUndo", "撤销"),
            onClick: () => {
              void (async () => {
                try {
                  await bridge.invoke("listPrefs.setMany", { items: undoItems });
                  await onRefreshCatalog();
                  onStatus(
                    t("written.groups.archiveCompletedUndone", "已撤销归档，恢复 {count} 个已完成项目组。", {
                      count: archived.length,
                    }),
                  );
                } catch (err) {
                  onStatus(formatVortexError(err), true);
                }
              })();
            },
          },
        });
      } catch (err) {
        onStatus(formatVortexError(err), true);
      } finally {
        setArchivingCompleted(false);
      }
    })();
  }, [archivingCompleted, bridge, catalog.groups, catalog.listPrefs, onRefreshCatalog, onStatus, toast]);

  const handleGroupLifecycle = useCallback(
    (group: GroupSummary, lifecycle: "active" | "paused" | "completed") => {
      if (!bridge) return;
      const key = groupListKey(group.workspaceId);
      void runKeyAction(key, async () => {
        const res = await bridge.invoke<GroupSetLifecycleResult>("groups.setLifecycle", {
          workspaceId: group.workspaceId,
          lifecycle,
        });
        await onRefreshCatalog();
        const feedback = formatLifecycleChangeFeedback(lifecycle, group.name, res);
        onStatus(feedback.text, feedback.isError);
        if (feedback.toastTone === "error") {
          toast.push({ tone: "error", text: feedback.text, durationMs: 6000 });
        } else if (feedback.toastTone === "ok") {
          toast.push({ tone: "ok", text: feedback.text, sound: "knock" });
        }
        if (lifecycle === "completed") {
          promptArtifactsCleanupIfReclaimable(group.workspaceId, group.name);
        }
      });
    },
    [bridge, runKeyAction, onRefreshCatalog, onStatus, toast, promptArtifactsCleanupIfReclaimable],
  );

  const handleGroupAssignTask = useCallback(
    (group: GroupSummary) => {
      if (!bridge) return;
      const key = groupListKey(group.workspaceId);
      void runKeyAction(key, async () => {
        const [detail, statusRows] = await Promise.all([
          bridge.invoke<GroupDetailResponse>("groups.get", {
            workspaceId: group.workspaceId,
            includeWorktrees: false,
          }),
          bridge.invoke<MemberStatusItem[]>("members.status", {
            workspaceId: group.workspaceId,
          }),
        ]);
        setAssignTarget({
          workspaceId: group.workspaceId,
          groupName: detail.group.name || group.name,
          members: detail.group.members,
          leadMemberId: detail.group.leadMemberId,
          statuses: new Map(statusRows.map((row) => [row.memberId, row])),
        });
      });
    },
    [bridge, runKeyAction],
  );

  const handleSubmitAssignTask = useCallback(
    async (input: {
      title: string;
      owner: string;
      note?: string;
      status: "queued" | "in_progress";
      notify: boolean;
    }) => {
      if (!bridge || !assignTarget) return;
      const res = await bridge.invoke<TaskAssignResult>("tasks.assign", {
        workspaceId: assignTarget.workspaceId,
        ...input,
      });
      await onRefreshCatalog();
      onStatus(
        res.needsStart
          ? t("written.tasks.assignStandbyNotice", "已向「{group}」交办任务「{title}」（承接成员待命，@ 或发消息时将自动唤醒）。", {
              group: assignTarget.groupName,
              title: input.title,
            })
          : t("written.tasks.assignDoneNotice", "已向「{group}」交办任务「{title}」。", {
              group: assignTarget.groupName,
              title: input.title,
            }),
      );
    },
    [bridge, assignTarget, onRefreshCatalog, onStatus],
  );

  const handleSecretaryQuickAction = useCallback(
    (sec: SecretarySummary) => {
      if (isSecretaryRotating(sec.id)) return;
      if (!sec.configured) {
        onNavigateSection({ section: "secretary", secretaryId: sec.id });
        return;
      }
      if (!bridge) return;
      const key = secretaryListKey(sec.id);
      const isLiveOrError =
        sec.enabled &&
        (sec.busy ||
          sec.state === "running" ||
          sec.state === "starting" ||
          sec.state === "idle" ||
          sec.state === "error" ||
          sec.state === "exited" ||
          sec.state === "unknown");
      void runKeyAction(key, async () => {
        if (!sec.enabled) {
          await bridge.invoke("secretary.configure", { secretaryId: sec.id, enabled: true });
          await onRefreshCatalog();
          onStatus(t("written.sec.quickActionEnabled", "已启用秘书「{name}」。", { name: sec.name }));
        } else if (isLiveOrError) {
          await bridge.invoke("secretary.session.stop", { secretaryId: sec.id });
          await onRefreshCatalog();
          onStatus(t("written.sec.quickActionStopped", "已停止秘书「{name}」会话。", { name: sec.name }));
        }
      });
    },
    [bridge, onNavigateSection, runKeyAction, onRefreshCatalog, onStatus],
  );

  const handleRelayStop = useCallback(
    (thread: RelayThreadSummary) => {
      if (!bridge) return;
      const key = relayListKey(thread.workspaceId, thread.id);
      void runKeyAction(key, async () => {
        const res = await bridge.invoke<{ stopped?: boolean }>("relay.stop", {
          workspaceId: thread.workspaceId,
          threadId: thread.id,
        });
        await onRefreshCatalog();
        onStatus(
          res?.stopped === false
            ? t("written.relay.stop.noRunningTurn", "「{title}」当前没有运行中的回合。", { title: thread.title })
            : t("written.relay.stop.requestedTitle", "已请求停止接力线程「{title}」。", { title: thread.title }),
        );
      });
    },
    [bridge, runKeyAction, onRefreshCatalog, onStatus],
  );

  const handleRelayRenameSubmit = useCallback(
    async (nextTitle: string) => {
      if (!bridge || !renameTarget) return;
      await bridge.invoke("relay.updatePolicy", {
        workspaceId: renameTarget.workspaceId,
        threadId: renameTarget.id,
        title: nextTitle,
      });
      await onRefreshCatalog();
      onStatus(t("written.relay.rename.success", "已将接力线程重命名为「{title}」。", { title: nextTitle }));
    },
    [bridge, renameTarget, onRefreshCatalog, onStatus],
  );

  const handleRelayDeleteConfirm = useCallback(async () => {
    if (!bridge || !deleteTarget || deletingRelay) return;
    setDeletingRelay(true);
    try {
      await bridge.invoke("relay.delete", {
        workspaceId: deleteTarget.workspaceId,
        threadId: deleteTarget.id,
      });
      onSessionDeleted?.(relayListKey(deleteTarget.workspaceId, deleteTarget.id));
      if (selectedId === relaySelection(deleteTarget.workspaceId, deleteTarget.id)) {
        onSelectId(null);
      }
      const deletedTitle = deleteTarget.title;
      setDeleteTarget(null);
      await onRefreshCatalog();
      onStatus(t("written.relay.delete.successTitle", "已删除接力线程「{title}」。", { title: deletedTitle }));
    } catch (err) {
      const msg = formatWrittenError(err);
      const wsId = deleteTarget.workspaceId;
      toast.push({
        tone: "error",
        text: msg,
        durationMs: 6500,
        action: {
          label: t("written.relay.subagent.viewInLibrary", "前往工作区查看"),
          onClick: () => {
            setDeleteTarget(null);
            onNavigateSection({ pageId: "plugin-hikoo-library-of-ai", workspaceId: wsId, tab: "branches" });
          },
        },
      });
      onStatus(msg, true);
      await onRefreshCatalog().catch(() => undefined);
    } finally {
      setDeletingRelay(false);
    }
  }, [bridge, deleteTarget, deletingRelay, selectedId, onSelectId, onRefreshCatalog, onStatus, onSessionDeleted, onNavigateSection, toast]);

  const detailVisible = tier !== "mobile" || mobileView === "detail";
  useLayoutEffect(() => {
    onDetailVisibleChange?.(detailVisible);
  }, [detailVisible, onDetailVisibleChange]);

  const mobileBack =
    tier === "mobile"
      ? () => {
          cancelPendingQuickSwitchFocus();
          guardWorkbenchAction(() => {
            onDetailVisibleChange?.(false);
            setMobileView("list");
          });
        }
      : undefined;
  const effectiveDesktopMode: ListDetailMode = desktopMode === "list" ? "split" : desktopMode;
  const listVisible =
    visible && (tier === "mobile" ? mobileView === "list" : effectiveDesktopMode !== "detail");
  const sidebarRevealSeq = chatRevealSeq + localRevealSeq;

  const handleQuickSwitchSelectTarget = useCallback(
    (target: { selectionId: string; kind: "group" | "secretary" | "relay" | "cli"; seq: number; onSelect: () => void }) => {
      const intentSeq = ++quickSwitchIntentSeqRef.current;
      setPendingQuickSwitchFocus(null);
      setGroupMemberFocusRequest(null);
      const commit = () => {
        if (quickSwitchIntentSeqRef.current !== intentSeq) return;
        setPendingQuickSwitchFocus({
          selectionId: target.selectionId,
          kind: target.kind,
          seq: target.seq,
        });
        setMobileView("detail");
        onSelectId(target.selectionId, { openDetail: true });
      };
      if (selectedIdRef.current === target.selectionId) {
        commit();
        return;
      }
      guardWorkbenchAction(commit);
    },
    [guardWorkbenchAction, onSelectId],
  );

  return (
    <div className="sp-instrument written-instrument written-chat-workbench" id="written">
      <ListDetailLayout
        workbench
        persistKey="hikoo.split.chat"
        listTitle={t("written.sidebar.title", "对话会话")}
        listCount={activeListCount}
        listLoading={!loaded}
        searchValue={search}
        onSearchChange={setSearch}
        searchPlaceholder={t("written.sidebar.searchPhAll", "搜索项目组、秘书、接力线程、CLI 组…")}
        mode={effectiveDesktopMode}
        onModeChange={(next) => setDesktopMode(next === "list" ? "split" : next)}
        snapDistance={0}
        mobileView={mobileView}
        listActions={
          <>
            {guideTrigger}
            <Button
              size="small"
              variant="quiet"
              onClick={() => onNavigateSection({ pageId: "written-groups", section: "groups" })}
              title={t("written.sidebar.manageGroupsTip", "前往「项目组」管理与新建项目组")}
            >
              <Icon name="settings" />
              <span>{t("written.sidebar.groupSettings", "项目组配置")}</span>
            </Button>
          </>
        }
        list={
          <SessionListPane
            groups={catalog.groups}
            secretaries={secretaries}
            relayThreads={relayThreads}
            cliGroups={cliGroups}
            cliSessions={cliSessions}
            identities={standardIdentities}
            idleAlerts={catalog.idleAlerts ?? []}
            listPrefs={catalog.listPrefs}
            selectedId={selectedId}
            activeCliPanesByGroup={activeCliPanesByGroup}
            search={search}
            visible={visible}
            listVisible={listVisible}
            loaded={loaded}
            revealSeq={sidebarRevealSeq}
            quickSwitchRequest={quickSwitchRequest}
            onQuickSwitchHandled={onQuickSwitchHandled}
            onQuickSwitchSelectTarget={handleQuickSwitchSelectTarget}
            busyKeys={busyKeys}
            unreadKeys={unreadKeys}
            onSelectGroup={openWorkspace}
            onSelectGroupMember={openGroupMember}
            onSelectSecretary={openSecretary}
            onSelectRelay={openRelay}
            onSelectCliGroup={openCliGroup}
            onSelectCliPane={openCliPane}
            onManageSecretaries={openManageSecretaries}
            onCreateSecretary={openCreateSecretary}
            onCreateGroup={openCreateGroup}
            onCreateCliGroup={openCreateCliGroup}
            onOpenSecretaryConfig={openSecretaryConfig}
            onOpenGroupConfig={openGroupConfig}
            onCreateRelay={openCreateRelay}
            onTogglePin={handleTogglePin}
            onToggleArchive={handleToggleArchive}
            onReorderSections={handleReorderSections}
            archivingCompleted={archivingCompleted}
            onArchiveCompleted={handleArchiveCompleted}
            onGroupLifecycle={handleGroupLifecycle}
            onGroupAssignTask={handleGroupAssignTask}
            onSecretaryQuickAction={handleSecretaryQuickAction}
            onRelayStop={handleRelayStop}
            onRelayRename={requestRelayRename}
            onRelayDelete={requestRelayDelete}
            onCliGroupRename={requestCliGroupRename}
            onCliGroupDelete={requestCliGroupDelete}
          />
        }
        detail={
          selectedCliGroup ? (
            <CliGroupWorkspaceView
              key={selectedCliGroup.id}
              group={selectedCliGroup}
              sessions={cliSessions}
              identities={standardIdentities}
              toolsCatalog={catalog.tools}
              adapterCapabilities={catalog.adapterCapabilities}
              visible={visible && detailVisible}
              coordinator={cliCoordinatorRef.current}
              focusPaneRequest={
                cliFocusRequest?.groupId === selectedCliGroup.id ? cliFocusRequest : null
              }
              quickSwitchFocusSeq={
                pendingQuickSwitchFocus?.kind === "cli" &&
                pendingQuickSwitchFocus.selectionId === selectedId
                  ? pendingQuickSwitchFocus.seq
                  : 0
              }
              onQuickSwitchFocusConsumed={consumeQuickSwitchFocus}
              onActivePaneChange={handleActiveCliPaneChange}
              onBack={mobileBack}
              onMutateGroup={handleMutateCliGroup}
              onRenameGroup={requestCliGroupRename}
              onDeleteGroup={requestCliGroupDelete}
              onSessionStarted={(session) => onCliSessionStarted?.(session)}
              onSessionKilled={(tid) => onCliSessionKilled?.(tid)}
              onStatus={onStatus}
            />
          ) : activeRelay ? (
            <RelayWorkspaceView
              key={`${activeRelay.workspaceId}:${activeRelay.threadId}`}
              previews={previews}
              workspaceId={activeRelay.workspaceId}
              threadId={activeRelay.threadId}
              identities={standardIdentities}
              adapterCapabilities={catalog.adapterCapabilities}
              forwardTargets={forwardTargets}
              refreshSignal={relaySignal}
              filesSignal={filesSignal}
              visible={visible}
              fileDirtyGuardRef={activeFileGuardRef}
              quickSwitchFocusSeq={
                pendingQuickSwitchFocus?.kind === "relay" &&
                pendingQuickSwitchFocus.selectionId === selectedId
                  ? pendingQuickSwitchFocus.seq
                  : 0
              }
              onQuickSwitchFocusConsumed={consumeQuickSwitchFocus}
              onBack={mobileBack}
              onOpenWorkspace={(wsId, tab) =>
                onNavigateSection({ pageId: "plugin-hikoo-library-of-ai", workspaceId: wsId, ...(tab ? { tab } : {}) })
              }
              onRefreshCatalog={onRefreshCatalog}
              onDeleted={() => guardWorkbenchAction(() => onSelectId(null))}
              onStatus={onStatus}
              onAtBottomChange={onSessionAtBottomChange}
              onRelaySessionsLoaded={onRelaySessionsLoaded}
            />
          ) : selectedSecretary ? (
            <SecretaryView
              key={selectedSecretary.id}
              secretaryId={selectedSecretary.id}
              catalogLastCompletedSeq={selectedSecretary.lastCompletedSeq}
              groups={catalog.groups}
              listPrefs={catalog.listPrefs}
              identities={standardIdentities}
              forwardTargets={forwardTargets}
              refreshSignal={secretarySignal}
              visible={visible}
              handoffRequest={secretaryHandoffRequest}
              onHandoffHandled={onSecretaryHandoffHandled}
              quickSwitchFocusSeq={
                pendingQuickSwitchFocus?.kind === "secretary" &&
                pendingQuickSwitchFocus.selectionId === selectedId
                  ? pendingQuickSwitchFocus.seq
                  : 0
              }
              onQuickSwitchFocusConsumed={consumeQuickSwitchFocus}
              onBack={mobileBack}
              onRefreshList={onRefreshCatalog}
              onOpenWorkspace={openWorkspaceWithReveal}
              onOpenSecretaryConfig={(id, opts) =>
                onNavigateSection({
                  section: "secretary",
                  secretaryId: id,
                  ...(opts?.subTab ? { tab: opts.subTab } : {}),
                  ...(opts?.focus === "identity" ? { action: "focus-identity" } : {}),
                })
              }
              onStatus={onStatus}
              onAtBottomChange={onSessionAtBottomChange}
              onSessionDeleted={onSessionDeleted}
            />
          ) : selectedGroup ? (
            <GroupWorkspaceView
              key={`${selectedGroup.workspaceId}:${selectedGroup.rootPath}`}
              previews={previews}
              summary={selectedGroup}
              workspaceName={catalog.workspaces.find((w) => w.id === selectedGroup.workspaceId)?.name}
              archived={isGroupArchived(selectedGroup, catalog.listPrefs)}
              groups={catalog.groups}
              secretaries={secretaries}
              forwardTargets={forwardTargets}
              identities={catalog.identities}
              standardIdentities={standardIdentities}
              catalogIssues={catalog.issues}
              chatSignal={chatSignal}
              groupChangedSignal={groupChangedSignal}
              docsSignal={docsSignal}
              filesSignal={filesSignal}
              progressSignal={progressSignal}
              statusSignal={statusSignal}
              seatResumeRequest={seatResumeRequest}
              onSeatResumeHandled={onSeatResumeHandled}
              focusMemberRequest={
                groupMemberFocusRequest?.workspaceId === selectedGroup.workspaceId
                  ? groupMemberFocusRequest
                  : null
              }
              onConsumeFocusMemberRequest={consumeGroupMemberFocus}
              sectionEpoch={sectionEpoch}
              visible={visible}
              fileDirtyGuardRef={activeFileGuardRef}
              quickSwitchFocusSeq={
                pendingQuickSwitchFocus?.kind === "group" &&
                pendingQuickSwitchFocus.selectionId === selectedId
                  ? pendingQuickSwitchFocus.seq
                  : 0
              }
              onQuickSwitchFocusConsumed={consumeQuickSwitchFocus}
              onBack={mobileBack}
              onOpenSecretary={openSecretaryWithReveal}
              onOpenGroupConfig={(wsId) => onNavigateSection({ section: "groups", workspaceId: wsId })}
              onOpenWorkspace={(wsId, tab) =>
                onNavigateSection({ pageId: "plugin-hikoo-library-of-ai", workspaceId: wsId, ...(tab ? { tab } : {}) })
              }
              onNavigateSection={onNavigateSection}
              onRefreshCatalog={onRefreshCatalog}
              onGroupMembersLoaded={onGroupMembersLoaded}
              onGroupSessionsLoaded={onGroupSessionsLoaded}
              onStatus={onStatus}
            />
          ) : catalogError != null &&
            catalog.groups.length === 0 &&
            (catalog.secretaries?.length ?? 0) === 0 &&
            (catalog.relayThreads?.length ?? 0) === 0 &&
            cliGroups.length === 0 ? (
            <div className="written-empty-center">
              <ActionableErrorNotice
                error={catalogError}
                overrides={WRITTEN_ERROR_OVERRIDES}
                onRetry={() => void onRefreshCatalog({ includeQuota: true })}
              />
            </div>
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                loading={!loaded}
                loadingText={t("written.chat.empty.loadingTitle", "正在加载对话会话…")}
                title={
                  hasAnyIdentity
                    ? t("written.chat.empty.title", "选择一个秘书、接力线程或项目组开始对话")
                    : t("written.chat.empty.noEngineTitle", "先连上一个 AI 工具就能开聊")
                }
                text={
                  hasAnyIdentity
                    ? t(
                        "written.chat.empty.text",
                        "在左侧选择秘书私聊、多身份接力或项目组群聊，也可新建接力、套用团队模板或新建秘书。",
                      )
                    : t(
                        "written.chat.empty.noEngineText",
                        "还没有连上 AI 工具。点下方按钮扫描电脑上已装的 AI 工具并确认信任，就能创建项目组、秘书或接力对话。",
                      )
                }
                actions={
                  loaded ? (
                    hasAnyIdentity ? (
                      <>
                        <Button variant="primary" onClick={() => openCreateRelay()}>
                          <Icon name="plus" />
                          <span>{t("written.chat.empty.newRelay", "新建多身份接力")}</span>
                        </Button>
                        <Button onClick={openCreateGroup}>
                          <Icon name="plus" />
                          <span>{t("written.groups.new", "新建项目组")}</span>
                        </Button>
                        <Button onClick={openCreateSecretary}>
                          <Icon name="plus" />
                          <span>{t("written.sec.new", "新建秘书")}</span>
                        </Button>
                        <Button onClick={() => setCreateCliGroupOpen(true)}>
                          <Icon name="terminal" />
                          <span>{t("written.cli.emptyCta", "新建 CLI 组")}</span>
                        </Button>
                        <Button onClick={() => onNavigateSection({ pageId: "written-templates", section: "templates", tab: "market" })}>
                          <Icon name="globe" />
                          <span>{t("written.chat.empty.browseTemplates", "逛项目组模板")}</span>
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button variant="primary" onClick={() => openScanHarness(() => false)}>
                          <Icon name="search" />
                          <span>{t("written.empty.scanEngine", "扫描本机 AI 工具")}</span>
                        </Button>
                        <Button onClick={() => onNavigateSection({ section: "templates", tab: "market" })}>
                          <Icon name="globe" />
                          <span>{t("written.chat.empty.browseTemplates", "逛项目组模板")}</span>
                        </Button>
                      </>
                    )
                  ) : undefined
                }
              />
            </div>
          )
        }
      />

      <RelayCreateDrawer
        open={createRelayOpen}
        defaultWorkspaceId={createRelayWsId}
        workspaces={catalog.workspaces}
        identities={standardIdentities}
        onClose={() => setCreateRelayOpen(false)}
        onRefreshCatalog={onRefreshCatalog}
        onCreated={(meta) => {
          openRelayWithReveal(meta.workspaceId, meta.id);
          void onRefreshCatalog();
          onStatus(t("written.relay.create.success", "已新建多身份接力线程「{title}」。", { title: meta.title }));
        }}
      />

      <TaskAssignDrawer
        open={Boolean(assignTarget)}
        members={assignTarget?.members ?? []}
        leadMemberId={assignTarget?.leadMemberId ?? ""}
        statuses={assignTarget?.statuses ?? new Map()}
        onClose={() => setAssignTarget(null)}
        onSubmit={handleSubmitAssignTask}
      />

      <RelayRenameDialog
        open={Boolean(renameTarget)}
        initialTitle={renameTarget?.title ?? ""}
        onClose={() => setRenameTarget(null)}
        onSubmit={handleRelayRenameSubmit}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("written.relay.delete.dialogTitle", "删除接力线程")}
        text={
          deleteTarget
            ? t(
                "written.relay.delete.confirmText",
                "将移除「{title}」在工作区 .hikoo/relay/ 下的对话账本（不会改动原 Git 仓库）；历史残余工作树将自动安全清理。",
                { title: deleteTarget.title },
              )
            : ""
        }
        confirmLabel={
          deletingRelay
            ? t("written.relay.delete.deletingBtn", "正在清理并删除…")
            : t("written.relay.delete.confirmBtn", "确认删除")
        }
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        busy={deletingRelay}
        onCancel={() => {
          if (!deletingRelay) {
            setDeleteTarget(null);
          }
        }}
        onConfirm={() => void handleRelayDeleteConfirm()}
      />

      <ConfirmDialog
        open={Boolean(archiveStopTarget)}
        title={t("written.archive.stopActiveTitle", "停止活跃会话并归档？")}
        text={
          archiveStopTarget
            ? t(
                "written.archive.stopActiveText",
                "「{name}」当前存在运行中的会话或接力任务。确认后将先停止相关会话与托管服务，再收起至「已归档」（绝不删除磁盘文件）。",
                { name: archiveStopTarget.name },
              )
            : ""
        }
        confirmLabel={t("written.archive.stopActiveConfirm", "停止会话并归档")}
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        busy={archivingStopActive}
        onCancel={() => {
          if (!archivingStopActive) setArchiveStopTarget(null);
        }}
        onConfirm={() => void handleConfirmArchiveStopActive()}
      />

      <CliGroupCreateDialog
        open={createCliGroupOpen}
        workspaces={catalog.workspaces}
        identities={standardIdentities}
        adapterCapabilities={catalog.adapterCapabilities}
        onClose={() => setCreateCliGroupOpen(false)}
        onCreate={handleCreateCliGroup}
      />

      <RelayRenameDialog
        open={Boolean(renameCliTarget)}
        initialTitle={renameCliTarget?.name ?? ""}
        title={t("written.cli.renameTitle", "重命名 CLI 组")}
        fieldLabel={t("written.cli.groupNameLabel", "组名称")}
        placeholder={t("written.cli.renamePlaceholder", "输入新的 CLI 组名称")}
        requiredError={t("written.cli.renameRequiredErr", "请输入 CLI 组名称。")}
        onClose={() => setRenameCliTarget(null)}
        onSubmit={handleRenameCliGroupSubmit}
      />

      <ConfirmDialog
        open={Boolean(deleteCliTarget)}
        title={
          deleteCliTarget
            ? t("written.cli.confirmDeleteGroupTitle", "删除 CLI 组「{name}」？", {
                name: deleteCliTarget.name,
              })
            : ""
        }
        text={(() => {
          if (!deleteCliTarget) return "";
          const runningCount = summarizeCliGroupRuntime(deleteCliTarget, cliSessions).runningCount;
          return runningCount > 0
            ? runningCount === 1
              ? t(
                  "written.cli.confirmDeleteGroupRunningOne",
                  "组内仍有 1 个运行中的终端窗格。删除将先终止该进程并移除组布局配置（不会删除本地代码文件）。",
                )
              : t(
                  "written.cli.confirmDeleteGroupRunning",
                  "组内仍有 {count} 个运行中的终端窗格。删除将先终止这些进程并移除组布局配置（不会删除本地代码文件）。",
                  { count: runningCount },
                )
            : t(
                "written.cli.confirmDeleteGroupIdle",
                "将移除该 CLI 组的分屏布局与元数据（不会删除本地代码文件）。",
              );
        })()}
        confirmLabel={t("written.action.delete", "删除")}
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        busy={deletingCliGroup}
        onCancel={() => {
          if (!deletingCliGroup) setDeleteCliTarget(null);
        }}
        onConfirm={() => void handleDeleteCliGroupConfirm()}
      />

      <DirtyWorktreeConfirmDialog
        open={Boolean(dirtyCliWorktreesConfirm && dirtyCliWorktreesConfirm.length > 0)}
        paths={(dirtyCliWorktreesConfirm ?? []).map((w) => w.path)}
        busy={forcingDirtyCliWorktrees}
        onCancel={() => setDirtyCliWorktreesConfirm(null)}
        onConfirm={() => {
          const items = dirtyCliWorktreesConfirm;
          if (!items || items.length === 0 || !bridge || forcingDirtyCliWorktrees) return;
          setForcingDirtyCliWorktrees(true);
          void (async () => {
            try {
              for (const item of items) {
                await bridge
                  .invoke<import("./types.js").CliGroupCleanupWorktreeResult>("cliGroups.cleanupPaneWorktree", {
                    groupId: item.groupId,
                    paneId: item.paneId,
                    path: item.path,
                    force: true,
                  })
                  .catch((err) => {
                    toast.push({ tone: "error", text: formatVortexError(err) });
                  });
              }
            } finally {
              setForcingDirtyCliWorktrees(false);
              setDirtyCliWorktreesConfirm(null);
            }
          })();
        }}
      />
    </div>
  );
}
