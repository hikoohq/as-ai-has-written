import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type MutableRefObject, type ReactNode } from "react";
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
  groupListKey,
  Icon,
  isGroupArchived,
  parseRelaySelection,
  relayListKey,
  relaySelection,
  secretaryListKey,
  secretarySelection,
  selectedSecretaryId as parseSecretaryId,
  type ArchiveCompletedResponse,
  type CatalogResponse,
  type GroupDetailResponse,
  type GroupMember,
  type GroupSummary,
  type MainSectionNavPayload,
  type MemberStatusItem,
  type RelayThreadSummary,
  type SeatResumeRequest,
  type SecretaryHandoffRequest,
  type SecretarySummary,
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
  relayCreateRequest?: { workspaceId?: string; seq: number } | null;
  seatResumeRequest?: SeatResumeRequest | null;
  onSeatResumeHandled?: (seq: number) => void;
  secretaryHandoffRequest?: SecretaryHandoffRequest | null;
  onSecretaryHandoffHandled?: (seq: number) => void;
  visible: boolean;
  sectionEpoch: number;
  chatRevealSeq?: number;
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
  relayCreateRequest,
  seatResumeRequest,
  onSeatResumeHandled,
  secretaryHandoffRequest,
  onSecretaryHandoffHandled,
  visible,
  sectionEpoch,
  chatRevealSeq = 0,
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
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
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
  }, [sectionEpoch]);

  const secretaries = catalog.secretaries ?? [];
  const relayThreads = catalog.relayThreads ?? [];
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
  const selectedSecretary = useMemo<SecretarySummary | null>(
    () => (activeSecretaryId ? (secretaries.find((s) => s.id === activeSecretaryId) ?? null) : null),
    [secretaries, activeSecretaryId],
  );

  const selectedGroup = useMemo<GroupSummary | null>(
    () =>
      selectedId && !activeSecretaryId && !activeRelay
        ? (catalog.groups.find((g) => g.workspaceId === selectedId) ?? null)
        : null,
    [catalog.groups, selectedId, activeSecretaryId, activeRelay],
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
    return count;
  }, [catalog.groups, secretaries, relayThreads, catalog.listPrefs?.archived]);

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

  const openWorkspace = useCallback(
    (workspaceId: string) => {
      if (selectedId === workspaceId) {
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(workspaceId, { openDetail: true });
      });
    },
    [guardWorkbenchAction, onSelectId, selectedId],
  );

  const openWorkspaceWithReveal = useCallback(
    (workspaceId: string) => {
      if (selectedId === workspaceId) {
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
    [guardWorkbenchAction, onSelectId, selectedId],
  );

  const openSecretary = useCallback(
    (secId: string) => {
      const nextId = secretarySelection(secId);
      if (selectedId === nextId) {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [guardWorkbenchAction, onSelectId, selectedId],
  );

  const openSecretaryWithReveal = useCallback(
    (secId: string) => {
      const nextId = secretarySelection(secId);
      if (selectedId === nextId) {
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
    [guardWorkbenchAction, onSelectId, selectedId],
  );

  const openRelay = useCallback(
    (workspaceId: string, threadId: string) => {
      const nextId = relaySelection(workspaceId, threadId);
      if (selectedId === nextId) {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
        return;
      }
      guardWorkbenchAction(() => {
        setMobileView("detail");
        onSelectId(nextId, { openDetail: true });
      });
    },
    [guardWorkbenchAction, onSelectId, selectedId],
  );

  const openRelayWithReveal = useCallback(
    (workspaceId: string, threadId: string) => {
      const nextId = relaySelection(workspaceId, threadId);
      if (selectedId === nextId) {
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
    [guardWorkbenchAction, onSelectId, selectedId],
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
            const wsId = key.startsWith("group:") ? key.slice("group:".length) : "";
            const groupName = catalog.groups.find((g) => g.workspaceId === wsId)?.name ?? wsId;
            setArchiveStopTarget({ key, name: groupName || key });
            return;
          }
          throw err;
        }
      });
    },
    [bridge, catalog.groups, runKeyAction, onRefreshCatalog, onStatus],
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
        searchPlaceholder={t("written.sidebar.searchPh", "搜索项目组、秘书、接力线程…")}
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
            identities={standardIdentities}
            idleAlerts={catalog.idleAlerts ?? []}
            listPrefs={catalog.listPrefs}
            selectedId={selectedId}
            search={search}
            visible={visible}
            listVisible={listVisible}
            revealSeq={sidebarRevealSeq}
            busyKeys={busyKeys}
            unreadKeys={unreadKeys}
            onSelectGroup={openWorkspace}
            onSelectSecretary={openSecretary}
            onSelectRelay={openRelay}
            onManageSecretaries={() => onNavigateSection({ pageId: "written-secretary", section: "secretary" })}
            onCreateSecretary={openCreateSecretary}
            onCreateGroup={openCreateGroup}
            onOpenSecretaryConfig={(id) => onNavigateSection({ pageId: "written-secretary", section: "secretary", secretaryId: id })}
            onOpenGroupConfig={(wsId) => onNavigateSection({ pageId: "written-groups", section: "groups", workspaceId: wsId })}
            onCreateRelay={openCreateRelay}
            onTogglePin={handleTogglePin}
            onToggleArchive={handleToggleArchive}
            archivingCompleted={archivingCompleted}
            onArchiveCompleted={handleArchiveCompleted}
            onGroupLifecycle={handleGroupLifecycle}
            onGroupAssignTask={handleGroupAssignTask}
            onSecretaryQuickAction={handleSecretaryQuickAction}
            onRelayStop={handleRelayStop}
            onRelayRename={(thread) => setRenameTarget(thread)}
            onRelayDelete={(thread) => {
              if (selectedId === relaySelection(thread.workspaceId, thread.id)) {
                guardWorkbenchAction(() => setDeleteTarget(thread));
                return;
              }
              setDeleteTarget(thread);
            }}
          />
        }
        detail={
          activeRelay ? (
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
              sectionEpoch={sectionEpoch}
              visible={visible}
              fileDirtyGuardRef={activeFileGuardRef}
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
            (catalog.relayThreads?.length ?? 0) === 0 ? (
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
    </div>
  );
}
