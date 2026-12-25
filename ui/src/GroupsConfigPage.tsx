import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  ActionMenu,
  ActionableErrorNotice,
  AvatarBadge,
  Button,
  ConfirmDialog,
  DetailBar,
  EmptyState,
  EMPTY_FILTER_STATE,
  Field,
  FilterBar,
  focusFormField,
  LightDialog,
  ListDetailLayout,
  Notice,
  PaperDraftCard,
  StatusBadge,
  useCardDensity,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  WorkbenchList,
  type ActionMenuItem,
  type FilterField,
  type FilterSortOption,
  type FilterState,
  type ListDetailMode,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import { prefillChatDraft } from "./composer-drafts.js";
import { formatCreateGroupFeedback, resolveCreatedGroupWorkspaceLabel } from "./chat-ux-helpers.js";
import { DirtyNavigationDialog } from "./DirtyNavigationDialog.js";
import {
  GroupEditorForm,
  type GroupDraftPreview,
  type GroupUpdateResult,
} from "./GroupEditorForm.js";
import {
  buildArchiveCompletedPlan,
  buildUndoArchivedCompletedItems,
  compareGroupsBySortKey,
  DEFAULT_GROUP_CONFIG_SORT,
  deriveGroupRuntimeStatus,
  reconcileLatchedWorkspaceId,
} from "./group-runtime-status.js";
import { formatWrittenError as formatVortexError, WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import { useHistorianClosePrompt } from "./HistorianPrompt.js";
import { t } from "./i18n.js";
import { scrollCardKeyIntoView } from "./identity-jump.js";
import type { GroupOrgChartUpdateInput } from "./OrgChartEditorSection.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  clearStaleSubViewHash,
  groupCoSecretaryIds,
  groupHasSecretary,
  groupLifecycle,
  Icon,
  isGroupArchived,
  resolveMemberAvatar,
  type ArchiveCompletedResponse,
  type CatalogResponse,
  type Group,
  type GroupCreatePrefillRequest,
  type GroupDetailResponse,
  type GroupSummary,
  type IdleAlertItem,
  type MainSectionNavPayload,
  type MemberStatusItem,
  type WorkspaceCleanupSummary,
} from "./types.js";

const INNER_LAYER_SELECTOR =
  '.paper-popover, .sp-confirm-backdrop, .sp-menu-list, .sp-drawer-backdrop, [role="dialog"]';

function isReducedMotionActive(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.getAttribute("data-sp-reduced-motion") === "true") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export interface GroupsConfigPageProps {
  catalog: CatalogResponse;
  loaded: boolean;
  guideTrigger?: ReactNode;
  initialWorkspaceId?: string | null;
  initialWorkspaceSeq?: number;
  initialTab?: string | null;
  initialMemberId?: string | null;
  createPrefill?: GroupCreatePrefillRequest | null;
  onCreatePrefillHandled?: (seq: number) => void;
  active?: boolean;
  groupsConfigSignal?: number;
  sectionEpoch: number;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onHandoffToGroup?: (workspaceId: string, task: string, onCommitted?: () => void) => void;
  onRefreshCatalog: (options?: { throwOnError?: boolean; includeQuota?: boolean }) => Promise<void>;
  onStatus: (text: string, error?: boolean) => void;
}

export function GroupsConfigPage({
  catalog,
  loaded,
  guideTrigger,
  initialWorkspaceId,
  initialWorkspaceSeq = 0,
  initialTab = null,
  initialMemberId = null,
  createPrefill = null,
  onCreatePrefillHandled,
  active = true,
  groupsConfigSignal = 0,
  sectionEpoch,
  onNavigateSection,
  onHandoffToGroup,
  onRefreshCatalog,
  onStatus,
}: GroupsConfigPageProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const tier = useViewportTier();
  const toast = usePaperToast();
  const { openScanHarness } = useWrittenIdentityContext();
  const hasAnyIdentity = catalog.identities.length > 0;

  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedWsId, setSelectedWsId] = useState<string | null>(initialWorkspaceId ?? null);
  const [filter, setFilter] = useState<FilterState>(() => ({
    ...EMPTY_FILTER_STATE,
    sort: DEFAULT_GROUP_CONFIG_SORT,
  }));
  const [detail, setDetail] = useState<GroupDetailResponse | null>(null);
  const [statuses, setStatuses] = useState<Map<string, MemberStatusItem>>(new Map());
  const [detailLoading, setDetailLoading] = useState(false);
  const [catalogRefreshing, setCatalogRefreshing] = useState(false);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createExiting, setCreateExiting] = useState(false);
  const [stagedCreatePrefill, setStagedCreatePrefill] = useState<GroupCreatePrefillRequest | null>(null);
  const stagedCreatePrefillRef = useRef<GroupCreatePrefillRequest | null>(null);
  stagedCreatePrefillRef.current = stagedCreatePrefill;
  const consumedCreatePrefillSeqRef = useRef(0);
  const [createDraftPreview, setCreateDraftPreview] = useState<GroupDraftPreview>({
    name: "新建项目组",
    memberCount: 1,
  });
  const [justCreatedWsId, setJustCreatedWsId] = useState<string | null>(null);
  const [discardConfirm, setDiscardConfirm] = useState<{
    title: string;
    text: string;
    confirmLabel: string;
    action: () => void;
  } | null>(null);
  const [tplTarget, setTplTarget] = useState<GroupSummary | null>(null);
  const [tplName, setTplName] = useState("");
  const [tplDesc, setTplDesc] = useState("");
  const [tplSubmitAttempted, setTplSubmitAttempted] = useState(false);
  const [savingTpl, setSavingTpl] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<GroupSummary | null>(null);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [archivingCompleted, setArchivingCompleted] = useState(false);
  const { maybePromptHistorian, historianDialog } = useHistorianClosePrompt(onStatus, onNavigateSection);

  const [editorDirty, setEditorDirty] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [dirtyNavTarget, setDirtyNavTarget] = useState<{
    title: string;
    text: string;
    saveAndGoLabel: string;
    proceed: () => void;
  } | null>(null);
  const [dirtyNavSaving, setDirtyNavSaving] = useState(false);
  const editorSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const loadSeqRef = useRef(0);
  const inFlightWsRef = useRef<string | null>(null);
  const detailDirtyRef = useRef(false);
  const editorDirtyRef = useRef(false);
  const handleEditorDirtyChange = useCallback((dirty: boolean) => {
    editorDirtyRef.current = dirty;
    setEditorDirty(dirty);
  }, []);
  const createSubmittingRef = useRef(createSubmitting);
  createSubmittingRef.current = createSubmitting;
  const createOpenRef = useRef(createOpen);
  createOpenRef.current = createOpen;
  const selectedWsIdRef = useRef(selectedWsId);
  selectedWsIdRef.current = selectedWsId;
  const guardUnsavedThenRef = useRef<(action: () => void) => void>((action) => action());
  const createSeqRef = useRef(0);
  const exitTimerRef = useRef<number | null>(null);
  const justCreatedTimerRef = useRef<number | null>(null);
  const lastSignalRef = useRef(groupsConfigSignal);
  const consumedInitialWsRef = useRef<string | null>(null);
  const groupsRootRef = useRef<HTMLDivElement | null>(null);
  const [scrollToWsRequest, setScrollToWsRequest] = useState<{ id: string; seq: number } | null>(null);
  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(view);

  const secretaries = catalog.secretaries ?? [];
  const secretaryNames = useMemo(() => new Map(secretaries.map((s) => [s.id, s.name])), [secretaries]);
  const alertByWorkspace = useMemo(() => {
    const map = new Map<string, IdleAlertItem>();
    for (const alert of catalog.idleAlerts ?? []) {
      if (!map.has(alert.workspaceId)) map.set(alert.workspaceId, alert);
    }
    return map;
  }, [catalog.idleAlerts]);
  const archiveCompletedPlan = useMemo(
    () => buildArchiveCompletedPlan(catalog.groups, catalog.listPrefs),
    [catalog.groups, catalog.listPrefs],
  );
  const detailMemberAvatars = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of detail?.group.members ?? []) {
      const av = resolveMemberAvatar(m, catalog.identities);
      if (av) map.set(m.id, av);
    }
    return map;
  }, [detail?.group.members, catalog.identities]);

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
      createSeqRef.current += 1;
      setCreateOpen(false);
      setCreateExiting(false);
      editorDirtyRef.current = false;
      setEditorDirty(false);
    }
    setDiscardConfirm(null);
    setDirtyNavTarget(null);
    setTplTarget(null);
    setDeleteTarget(null);
  }, [sectionEpoch]);

  const [createSessionKey, setCreateSessionKey] = useState(0);
  useEffect(() => {
    if (!createPrefill || createPrefill.seq === consumedCreatePrefillSeqRef.current) return;
    consumedCreatePrefillSeqRef.current = createPrefill.seq;
    onCreatePrefillHandled?.(createPrefill.seq);
    const hasPrefillData = Boolean(createPrefill.firstTask?.trim() || createPrefill.rootPath?.trim());
    if (!hasPrefillData && createOpenRef.current && !createExiting) {
      if (mode === "list") setMode("split");
      setMobileView("detail");
      return;
    }
    guardUnsavedThenRef.current(() => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      createSeqRef.current += 1;
      setJustCreatedWsId(null);
      editorDirtyRef.current = false;
      setEditorDirty(false);
      setStagedCreatePrefill(hasPrefillData ? createPrefill : null);
      setCreateSessionKey((k) => k + 1);
      setCreateExiting(false);
      setCreateOpen(true);
      setMode("split");
      setMobileView("detail");
    });
  }, [createPrefill, createExiting, mode, onCreatePrefillHandled]);

  useEffect(
    () => () => {
      createSeqRef.current += 1;
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!initialWorkspaceId) return;
    const token = `${initialWorkspaceSeq}:${initialWorkspaceId}`;
    if (consumedInitialWsRef.current === token) return;
    if (!catalog.groups.some((g) => g.workspaceId === initialWorkspaceId)) return;
    consumedInitialWsRef.current = token;
    const revealGroup = () => {
      setFilter((prev) =>
        prev.query.trim() || Object.keys(prev.values).length > 0
          ? { ...EMPTY_FILTER_STATE, sort: prev.sort }
          : prev,
      );
      setMode((prev) => (prev === "list" ? "split" : prev));
      setMobileView("detail");
      setScrollToWsRequest({ id: initialWorkspaceId, seq: initialWorkspaceSeq });
    };
    if (!createOpenRef.current && initialWorkspaceId === selectedWsIdRef.current) {
      revealGroup();
      return;
    }
    guardUnsavedThenRef.current(() => {
      createSeqRef.current += 1;
      setCreateOpen(false);
      setCreateExiting(false);
      editorDirtyRef.current = false;
      setEditorDirty(false);
      setSelectedWsId(initialWorkspaceId);
      revealGroup();
    });
  }, [initialWorkspaceId, initialWorkspaceSeq, catalog.groups]);

  useEffect(() => {
    if (!scrollToWsRequest) return;
    scrollCardKeyIntoView(groupsRootRef.current, scrollToWsRequest.id);
  }, [scrollToWsRequest, filter, catalog.groups]);

  const closeCreatePane = useCallback((after?: () => void) => {
    createSeqRef.current += 1;
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    const finish = () => {
      setCreateOpen(false);
      setCreateExiting(false);
      setStagedCreatePrefill(null);
      editorDirtyRef.current = false;
      setEditorDirty(false);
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
      if (createOpen && editorDirtyRef.current) {
        setDiscardConfirm({
          title: "放弃新建项目组草稿？",
          text: "当前新建表单中已有未保存内容，离开将放弃草稿，确定继续吗？",
          confirmLabel: "放弃并离开",
          action,
        });
        return;
      }
      if (!createOpen && editorDirtyRef.current) {
        setDiscardConfirm({
          title: "放弃未保存修改？",
          text: "当前项目组存在未保存改动，切换将放弃草稿，确定继续吗？",
          confirmLabel: "放弃并切换",
          action,
        });
        return;
      }
      action();
    },
    [createOpen],
  );
  guardUnsavedThenRef.current = guardUnsavedThen;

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
      setJustCreatedWsId(null);
      setCreateExiting(false);
      setCreateOpen(true);
      if (mode === "list") setMode("split");
      setMobileView("detail");
    });
  }, [createOpen, createExiting, mode, guardUnsavedThen]);

  const requestCancelCreate = useCallback(() => {
    if (!createOpen || createExiting || createSubmittingRef.current) return;
    guardUnsavedThen(() => {
      closeCreatePane(() => {
        if (tier === "mobile") setMobileView("list");
      });
    });
  }, [createOpen, createExiting, guardUnsavedThen, closeCreatePane, tier]);

  const requestCancelCreateRef = useRef(requestCancelCreate);
  requestCancelCreateRef.current = requestCancelCreate;

  useEffect(() => {
    if (!active || !createOpen || createExiting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (createSubmittingRef.current) return;
      if (document.querySelector(INNER_LAYER_SELECTOR)) return;
      event.preventDefault();
      requestCancelCreateRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, createOpen, createExiting]);

  useEffect(() => {
    setSelectedWsId((prev) => {
      if (prev && catalog.groups.some((g) => g.workspaceId === prev)) return prev;
      return null;
    });
  }, [catalog.groups]);

  const loadGroupDetail = useCallback(
    async (workspaceId: string) => {
      if (!bridge) return;
      const seq = ++loadSeqRef.current;
      inFlightWsRef.current = workspaceId;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const [groupRes, statusRows] = await Promise.all([
          bridge.invoke<GroupDetailResponse>("groups.get", { workspaceId, includeWorktrees: false }),
          bridge.invoke<MemberStatusItem[]>("members.status", { workspaceId }).catch(() => [] as MemberStatusItem[]),
        ]);
        if (seq !== loadSeqRef.current) return;
        detailDirtyRef.current = false;
        setDetail(groupRes);
        setStatuses(new Map(statusRows.map((item) => [item.memberId, item])));
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        detailDirtyRef.current = true;
        setDetailError(err);
        toast.push({ tone: "error", text: formatVortexError(err) });
      } finally {
        if (seq === loadSeqRef.current) {
          inFlightWsRef.current = null;
          setDetailLoading(false);
        }
      }
    },
    [bridge, toast],
  );

  const filterFields = useMemo<FilterField[]>(() => {
    const secOptions = [
      { value: "__bound__", label: t("written.filter.boundSec", "已指派秘书") },
      { value: "__none__", label: t("written.filter.noSec", "未指定秘书") },
      ...secretaries.map((s) => ({ value: s.id, label: s.name })),
    ];
    return [
      {
        id: "lifecycle",
        label: t("written.filter.status", "状态"),
        quick: true,
        options: [
          { value: "active", label: t("written.groups.lifecycle.active", "运行中") },
          { value: "paused", label: t("written.groups.lifecycle.paused", "已暂停") },
          { value: "completed", label: t("written.groups.lifecycle.completed", "已归档") },
        ],
      },
      {
        id: "secretary",
        label: t("written.filter.secretary", "负责秘书"),
        options: secOptions,
      },
    ];
  }, [locale, secretaries]);

  const sortOptions = useMemo<FilterSortOption[]>(
    () => [
      { value: "lifecycle", label: t("written.sort.status", "按状态") },
      { value: "name", label: t("written.sort.name", "按名称") },
      { value: "members", label: t("written.sort.members", "按成员数") },
    ],
    [locale],
  );

  const filteredGroups = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const lcFilter = filter.values.lifecycle ?? [];
    const secFilter = filter.values.secretary ?? [];

    const matched = catalog.groups.filter((item) => {
      const lc = groupLifecycle(item);
      if (lcFilter.length > 0 && !lcFilter.includes(lc)) return false;
      if (secFilter.length > 0) {
        const hit = secFilter.some((val) => {
          const coIds = groupCoSecretaryIds(item);
          if (val === "__bound__") return Boolean(item.secretaryId) || coIds.length > 0;
          if (val === "__none__") return !item.secretaryId && coIds.length === 0;
          return groupHasSecretary(item, val);
        });
        if (!hit) return false;
      }
      if (!q) return true;
      const secName = item.secretaryId ? (secretaryNames.get(item.secretaryId) ?? item.secretaryId) : "";
      const coNames = groupCoSecretaryIds(item)
        .map((id) => secretaryNames.get(id) ?? id)
        .join(" ");
      return [item.name, item.workspaceId, item.rootPath, secName, coNames].join(" ").toLowerCase().includes(q);
    });

    return [...matched].sort((a, b) => compareGroupsBySortKey(a, b, filter.sort, alertByWorkspace));
  }, [alertByWorkspace, catalog.groups, filter, secretaryNames]);

  const selectedSummary = useMemo(() => {
    if (selectedWsId) {
      const hit = filteredGroups.find((g) => g.workspaceId === selectedWsId);
      if (hit) return hit;
      if (editorDirty) {
        const dirtyHit = catalog.groups.find((g) => g.workspaceId === selectedWsId);
        if (dirtyHit) return dirtyHit;
      }
    }
    return filteredGroups[0] ?? null;
  }, [filteredGroups, selectedWsId, editorDirty, catalog.groups]);

  const activeWsId = selectedSummary?.workspaceId ?? null;

  useEffect(() => {
    setSelectedWsId((prev) => reconcileLatchedWorkspaceId(prev, activeWsId, editorDirty));
  }, [activeWsId, editorDirty]);

  useEffect(() => {
    if (!activeWsId) {
      setDetail(null);
      setStatuses(new Map());
      detailDirtyRef.current = false;
      return;
    }
    void loadGroupDetail(activeWsId);
  }, [activeWsId, loadGroupDetail]);

  useEffect(() => {
    const signalChanged = groupsConfigSignal !== lastSignalRef.current;
    if (signalChanged) lastSignalRef.current = groupsConfigSignal;
    if (!activeWsId) return;
    if (!active) {
      if (signalChanged) detailDirtyRef.current = true;
      return;
    }
    const summaryStale =
      inFlightWsRef.current !== activeWsId &&
      Boolean(
        selectedSummary &&
          detail &&
          detail.workspaceId === activeWsId &&
          ((selectedSummary.secretaryId ?? "") !== (detail.group.secretaryId ?? "") ||
            groupCoSecretaryIds(selectedSummary).join(",") !== groupCoSecretaryIds(detail.group).join(",") ||
            selectedSummary.name !== detail.group.name ||
            (selectedSummary.avatar ?? "") !== (detail.group.avatar ?? "") ||
            groupLifecycle(selectedSummary) !== groupLifecycle(detail.group)),
      );
    if (signalChanged || detailDirtyRef.current || summaryStale) {
      detailDirtyRef.current = false;
      void loadGroupDetail(activeWsId);
    }
  }, [active, activeWsId, groupsConfigSignal, selectedSummary, detail, loadGroupDetail]);

  const handleCreateGroup = async (payload: Record<string, unknown>): Promise<string> => {
    if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
    const seq = createSeqRef.current;
    setCreateSubmitting(true);
    try {
      const created = await bridge.invoke<import("./types.js").CreateGroupResponse>("groups.create", payload);
      const refreshed = (await onRefreshCatalog()) as CatalogResponse | null | void;
      const latestWorkspaces = refreshed?.workspaces ?? catalogRef.current.workspaces;
      const workspaceLabel = resolveCreatedGroupWorkspaceLabel(created.workspaceId, latestWorkspaces);
      const feedback = formatCreateGroupFeedback(created, undefined, workspaceLabel);
      if (createSeqRef.current !== seq || !createOpenRef.current) {
        onStatus(feedback.text, feedback.hasPartialIssue);
        return created.workspaceId;
      }
      if (filter.query.trim() || Object.keys(filter.values).length > 0) {
        setFilter((prev) => ({ query: "", values: {}, sort: prev.sort }));
      }
      const stagedTask = stagedCreatePrefillRef.current?.firstTask?.trim() ?? "";
      setStagedCreatePrefill(null);
      editorDirtyRef.current = false;
      setEditorDirty(false);
      setCreateExiting(false);
      setCreateOpen(false);
      setSelectedWsId(created.workspaceId);
      setJustCreatedWsId(created.workspaceId);
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
      justCreatedTimerRef.current = window.setTimeout(() => {
        justCreatedTimerRef.current = null;
        setJustCreatedWsId(null);
      }, 550);
      setMode("split");
      setMobileView("detail");
      if (stagedTask && !feedback.hasPartialIssue) {
        prefillChatDraft(created.workspaceId, stagedTask, { clearMentions: true });
        onNavigateSection({ pageId: "written-chat", section: "chat", workspaceId: created.workspaceId });
        onStatus(t("written.sec.handoff.groupPrefilled", "已带入原任务到项目组草稿，按回车即可发送。"));
        return created.workspaceId;
      }
      onStatus(
        feedback.hasPartialIssue ? feedback.text : t("written.groups.createdStatus", "项目组已创建。"),
        feedback.hasPartialIssue,
      );
      toast.push({
        tone: feedback.tone,
        title: feedback.hasPartialIssue ? feedback.title : t("written.groups.createdToastTitle", "项目组已创建"),
        text: feedback.hasPartialIssue || created.startDeferred
          ? feedback.text
          : t("written.groups.createdToastText", "已创建至工作区 {id}，现可进入群聊或继续调整配置", {
              id: workspaceLabel,
            }),
        durationMs: feedback.hasPartialIssue ? 9000 : 5500,
        action: {
          label: t("written.groups.enterChat", "进入群聊"),
          onClick: () =>
            onNavigateSection({ pageId: "written-chat", section: "chat", workspaceId: created.workspaceId }),
        },
      });
      return created.workspaceId;
    } finally {
      setCreateSubmitting(false);
    }
  };

  const handleUpdateGroup = async (
    workspaceId: string,
    group: Group,
    orgChart?: GroupOrgChartUpdateInput,
  ): Promise<GroupUpdateResult> => {
    if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
    const prevLifecycle =
      detail && detail.workspaceId === workspaceId
        ? groupLifecycle(detail.group)
        : groupLifecycle(catalog.groups.find((g) => g.workspaceId === workspaceId));
    const nextLifecycle = groupLifecycle(group);
    const res = await bridge.invoke<GroupUpdateResult>("groups.update", {
      workspaceId,
      group,
      ...(orgChart ? { orgChart } : {}),
    });
    await Promise.all([onRefreshCatalog(), loadGroupDetail(workspaceId)]);
    onStatus(`已保存项目组「${group.name}」长期配置。`);
    if (prevLifecycle === "active" && (nextLifecycle === "paused" || nextLifecycle === "completed")) {
      void maybePromptHistorian(workspaceId, group.name, nextLifecycle);
    }
    if (
      prevLifecycle !== "completed" &&
      nextLifecycle === "completed" &&
      catalog.workspaces.some((w) => w.id === workspaceId)
    ) {
      void bridge
        .invoke<WorkspaceCleanupSummary>("workspaceFiles.cleanupSummary", { workspaceId })
        .then((summary) => {
          if (!summary || (summary.hikooManagedReclaimBytes ?? 0) <= 0) return;
          toast.push({
            tone: "info",
            text: t("written.artifacts.reclaimToastText", "项目组「{name}」已完结，可按需安全回收托管中间产物。", {
              name: group.name,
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
    }
    return res ?? {};
  };

  const openSaveTemplateDrawer = useCallback((item: GroupSummary) => {
    setTplTarget(item);
    setTplName(item.name);
    setTplDesc("");
    setTplSubmitAttempted(false);
  }, []);

  const handleSaveAsTemplate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bridge || !tplTarget || savingTpl) return;
    setTplSubmitAttempted(true);
    const trimmedName = tplName.trim();
    if (!trimmedName) {
      toast.push({ tone: "error", text: "请填写模板名称。" });
      focusFormField("grp-save-tpl-name");
      return;
    }
    setSavingTpl(true);
    try {
      const res = await bridge.invoke<{ id: string; template?: { name?: string } }>("templates.extract", {
        workspaceId: tplTarget.workspaceId,
        name: trimmedName,
        ...(tplDesc.trim() ? { description: tplDesc.trim() } : {}),
      });
      setTplTarget(null);
      const okMsg = `已保存项目组模板「${res.template?.name ?? trimmedName}」（${res.id}），可在「项目组模板」书签查看。`;
      toast.push({ tone: "ok", text: okMsg, sound: "stamp" });
      onStatus(okMsg);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSavingTpl(false);
    }
  };

  const handleArchiveCompleted = useCallback(async () => {
    if (!bridge || archivingCompleted || archiveCompletedPlan.count === 0) return;
    setArchivingCompleted(true);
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
                const undoneMsg = t("written.groups.archiveCompletedUndone", "已撤销归档，恢复 {count} 个已完成项目组。", {
                  count: archived.length,
                });
                onStatus(undoneMsg);
                toast.push({ tone: "ok", text: undoneMsg, sound: "knock" });
              } catch (err) {
                const msg = formatVortexError(err);
                onStatus(msg, true);
                toast.push({ tone: "error", text: msg });
              }
            })();
          },
        },
      });
    } catch (err) {
      const msg = formatVortexError(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setArchivingCompleted(false);
    }
  }, [archiveCompletedPlan.count, archivingCompleted, bridge, onRefreshCatalog, onStatus, toast]);

  const renderCard = (item: GroupSummary): WorkbenchCardProps => {
    const runtime = deriveGroupRuntimeStatus(item, alertByWorkspace.get(item.workspaceId));
    const isArchived = isGroupArchived(item, catalog.listPrefs);
    const secName = item.secretaryId ? (secretaryNames.get(item.secretaryId) ?? item.secretaryId) : "";
    const coIds = groupCoSecretaryIds(item);
    const coTag =
      coIds.length === 1
        ? t("written.groups.card.coSecSingle", "副秘书：{name}", { name: secretaryNames.get(coIds[0]) ?? coIds[0] })
        : coIds.length > 1
          ? t("written.groups.card.coSecCount", "副秘书 +{count}", { count: coIds.length })
          : null;
    const secMetaSuffix =
      secName && coIds.length > 0
        ? ` · ${t("written.groups.card.secMetaBoth", "主秘书 {name} +{count} 协管", { name: secName, count: coIds.length })}`
        : secName
          ? ` · ${t("written.groups.card.secMeta", "主秘书 {name}", { name: secName })}`
          : coIds.length > 0
            ? ` · ${t("written.groups.card.coSecCount", "副秘书 +{count}", { count: coIds.length })}`
            : "";
    const memberRuntimeMetric =
      runtime.runningCount > 0
        ? {
            label: t("written.groups.card.metricRuntime", "成员运行态"),
            value: t("written.groups.card.metricRunning", "{running} 工作中 / {total} 人", {
              running: runtime.runningCount,
              total: item.members,
            }),
          }
        : runtime.onlineCount > 0
          ? {
              label: t("written.groups.card.metricRuntime", "成员运行态"),
              value: t("written.groups.card.metricIdle", "{idle} 空闲 / {total} 人", {
                idle: runtime.onlineCount,
                total: item.members,
              }),
            }
          : {
              label: t("written.groups.card.metricMembers", "团队成员"),
              value: t("written.groups.memberCount", "{n} 名成员", { n: item.members }),
            };
    const wsName = catalog.workspaces.find((w) => w.id === item.workspaceId)?.name?.trim();
    const memberCountMeta = t("written.groups.memberCount", "{n} 名成员", { n: item.members });
    return {
      title: item.name,
      leading: <AvatarBadge src={item.avatar} name={item.name} tone="seal" />,
      meta: `${wsName ? `${wsName} · ` : ""}${memberCountMeta}${secMetaSuffix}`,
      status: { tone: runtime.tone, icon: runtime.icon, label: runtime.cardLabel },
      summary: t("written.groups.card.wsSummary", "工作区：{path}", { path: item.rootPath }),
      tags: [
        ...(isArchived ? [t("written.groups.card.archivedTag", "已归档")] : []),
        secName
          ? t("written.groups.card.primaryTag", "主秘书：{name}", { name: secName })
          : t("written.groups.card.noSecTag", "未指派主秘书"),
        ...(coTag ? [coTag] : []),
        ...(item.disabledMembers
          ? [t("written.groups.card.disabledTag", "{count} 已停用", { count: item.disabledMembers })]
          : []),
      ],
      metrics: [
        memberRuntimeMetric,
        {
          label: t("written.groups.card.metricSec", "负责秘书"),
          value: secName || t("written.groups.card.secUnassigned", "未指定"),
        },
      ],
    };
  };

  const mobileBack = tier === "mobile" ? () => setMobileView("list") : undefined;

  return (
    <div ref={groupsRootRef} className="sp-instrument written-instrument" id="written-groups">
      <ListDetailLayout
        workbench
        persistKey="hikoo.split.groups"
        listTitle={t("written.groups.listTitle", "项目组")}
        listCount={catalog.groups.length}
        listLoading={!loaded}
        detailLoading={!loaded && !createOpen && !selectedSummary}
        splitShare={tier === "tablet" ? 42 : 30}
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
        detailSwapKey={createOpen ? "create" : (activeWsId ?? "empty")}
        listActions={
          <>
            {guideTrigger}
            {archiveCompletedPlan.count > 0 && (
              <Button
                size="small"
                variant="quiet"
                className="written-archive-completed-btn"
                busy={archivingCompleted}
                title={t(
                  "written.groups.archiveCompletedTip",
                  "将 {count} 个已完成项目组收纳到侧栏「已归档」，不删除配置、对话或工作区文件",
                  { count: archiveCompletedPlan.count },
                )}
                onClick={() => void handleArchiveCompleted()}
              >
                <Icon name="archive" />
                <span>
                  {t("written.groups.archiveCompletedBtn", "归档已完成 ({count})", {
                    count: archiveCompletedPlan.count,
                  })}
                </span>
              </Button>
            )}
            <Button
              size="small"
              variant="quiet"
              busy={catalogRefreshing}
              aria-label={t("written.groups.refreshCatalog", "刷新目录")}
              title={t("written.groups.refreshCatalog", "刷新目录")}
              onClick={() => {
                setCatalogRefreshing(true);
                void onRefreshCatalog({ includeQuota: true }).finally(() => setCatalogRefreshing(false));
              }}
            >
              <Icon name="refresh" />
            </Button>
            <Button size="small" variant="primary" onClick={openCreatePane}>
              <Icon name="plus" />
              <span>{t("written.groups.new", "新建项目组")}</span>
            </Button>
          </>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={filterFields}
            sorts={sortOptions}
            searchPlaceholder={t("written.groups.search", "搜索项目组或秘书…")}
            resultCount={filteredGroups.length}
            density={density}
            onDensityChange={setDensity}
          />
        }
        list={
          <WorkbenchList
            items={filteredGroups}
            getKey={(item) => item.workspaceId}
            loading={!loaded}
            loadingLabel={t("written.groups.list.loading", "正在读取项目组…")}
            card={renderCard}
            selectedKey={createOpen ? null : activeWsId}
            density={density}
            justCreatedKey={justCreatedWsId}
            draft={
              createOpen ? (
                <PaperDraftCard
                  title={createDraftPreview.name}
                  leading={
                    <AvatarBadge
                      src={createDraftPreview.avatar}
                      name={createDraftPreview.name || t("written.groups.new", "新建项目组")}
                      tone="seal"
                    />
                  }
                  meta={t("written.groups.draftMeta", "新建项目组 · {count} 名成员", {
                    count: createDraftPreview.memberCount,
                  })}
                  exiting={createExiting}
                />
              ) : undefined
            }
            onOpen={(item) => {
              if (createOpen) {
                if (createSubmittingRef.current) return;
                const stagedTask = stagedCreatePrefillRef.current?.firstTask?.trim() ?? "";
                if (stagedTask) {
                  guardUnsavedThen(() => {
                    if (onHandoffToGroup) {
                      onHandoffToGroup(item.workspaceId, stagedTask, () => closeCreatePane());
                      return;
                    }
                    closeCreatePane(() => {
                      prefillChatDraft(item.workspaceId, stagedTask, { clearMentions: true });
                      onNavigateSection({ pageId: "written-chat", section: "chat", workspaceId: item.workspaceId });
                      onStatus(t("written.sec.handoff.groupPrefilled", "已带入原任务到项目组草稿，按回车即可发送。"));
                    });
                  });
                  return;
                }
                guardUnsavedThen(() => {
                  closeCreatePane(() => {
                    setJustCreatedWsId(null);
                    setSelectedWsId(item.workspaceId);
                    clearStaleSubViewHash("groups");
                    if (mode === "list") setMode("split");
                    setMobileView("detail");
                  });
                });
                return;
              }
              if (item.workspaceId === activeWsId) {
                if (mode === "list") setMode("split");
                setMobileView("detail");
                return;
              }
              guardUnsavedThen(() => {
                setJustCreatedWsId(null);
                setSelectedWsId(item.workspaceId);
                clearStaleSubViewHash("groups");
                if (mode === "list") setMode("split");
                setMobileView("detail");
              });
            }}
            empty={
              createOpen ? (
                <span hidden />
              ) : (
                <EmptyState
                  inline
                  title={
                    catalog.groups.length
                      ? t("written.groups.list.noMatchTitle", "没有匹配的项目组")
                      : t("written.groups.list.emptyTitle", "还没有项目组")
                  }
                  text={
                    catalog.groups.length
                      ? t("written.groups.list.noMatchText", "调整筛选条件或关键词试试。")
                      : t("written.groups.list.emptyText", "点「新建项目组」，可从空白、项目组模板或已有组创建。")
                  }
                />
              )
            }
          />
        }
        detail={
          createOpen ? (
            <div
              className={`paper-create-shell${createExiting ? " is-exiting" : ""}`}
              data-grp-create-pane=""
              data-exiting={createExiting ? "true" : "false"}
            >
              <DetailBar
                className="written-detail-bar"
                onBack={tier === "mobile" ? requestCancelCreate : undefined}
                leading={
                  <AvatarBadge
                    src={createDraftPreview.avatar}
                    name={createDraftPreview.name || t("written.groups.new", "新建项目组")}
                    tone="seal"
                  />
                }
                title={t("written.groups.new", "新建项目组")}
                subtitle={t("written.groups.createSubtitle", "配置工作区、成员岗位与协作规矩后创建")}
                actions={
                  <Button size="small" variant="quiet" disabled={createExiting || createSubmitting} onClick={requestCancelCreate}>
                    {t("written.action.cancel", "取消")}
                  </Button>
                }
              />
              <GroupEditorForm
                key={`create-${createSessionKey}`}
                active
                mode="create"
                framedScroll
                closeOnCreate={false}
                initialRootPath={stagedCreatePrefill?.rootPath}
                initialPrefillSeq={stagedCreatePrefill?.seq ?? 0}
                prefillBanner={
                  stagedCreatePrefill?.firstTask
                    ? t(
                        "written.sec.handoff.createBanner",
                        "已暂存秘书转出的原任务，完成项目组创建后将自动带入群聊输入框（也可从左侧点选已有项目组）。",
                      )
                    : undefined
                }
                editing={null}
                editingGroup={null}
                groups={catalog.groups}
                workspaces={catalog.workspaces}
                identities={catalog.identities}
                onRefreshCatalog={onRefreshCatalog}
                toolsCatalog={catalog.tools}
                catalogLoading={!loaded}
                adapterCapabilities={catalog.adapterCapabilities}
                defaultRules={catalog.defaultRules}
                secretaries={secretaries}
                onCancel={requestCancelCreate}
                onDirtyChange={handleEditorDirtyChange}
                onPreviewChange={setCreateDraftPreview}
                onSubmitCreate={handleCreateGroup}
                onSubmitUpdate={handleUpdateGroup}
                onStatus={onStatus}
              />
            </div>
          ) : selectedSummary ? (
            <>
              <DetailBar
                className="written-detail-bar"
                onBack={mobileBack}
                backLabel={t("written.action.back", "返回")}
                leading={
                  <AvatarBadge
                    src={detail && detail.workspaceId === selectedSummary.workspaceId ? detail.group.avatar : selectedSummary.avatar}
                    name={selectedSummary.name}
                    tone="seal"
                  />
                }
                title={selectedSummary.name}
                subtitle={(() => {
                  const wsName = catalog.workspaces.find((w) => w.id === selectedSummary.workspaceId)?.name?.trim();
                  const countText = t("written.groups.memberCount", "{n} 名成员", { n: selectedSummary.members });
                  return wsName ? `${wsName} · ${countText}` : countText;
                })()}
                meta={(() => {
                  const runtime = deriveGroupRuntimeStatus(
                    selectedSummary,
                    alertByWorkspace.get(selectedSummary.workspaceId),
                  );
                  return <StatusBadge tone={runtime.tone}>{runtime.cardLabel}</StatusBadge>;
                })()}
                actions={
                  <>
                    <Button
                      size="small"
                      variant="primary"
                      onClick={() => {
                        const goChat = () =>
                          onNavigateSection({ section: "chat", workspaceId: selectedSummary.workspaceId });
                        if (editorDirtyRef.current && editorSaveRef.current) {
                          setDirtyNavTarget({
                            title: t("written.groups.dirtyEnterChat.title", "尚未保存项目组修改"),
                            text: t(
                              "written.groups.dirtyEnterChat.text",
                              "当前项目组有未保存的改动（含新增成员或配置调整）。先保存再进入群聊即可立即生效。",
                            ),
                            saveAndGoLabel: t("written.groups.dirtyEnterChat.saveAndGo", "保存并进入群聊"),
                            proceed: goChat,
                          });
                          return;
                        }
                        goChat();
                      }}
                    >
                      <Icon name="send" />
                      <span>{t("written.groups.enterChat", "进入群聊")}</span>
                    </Button>
                    <ActionMenu
                      ariaLabel={t("written.groups.moreConfigActions", "更多项目组配置操作")}
                      items={[
                        ...(isEvaluationFeatureEnabled()
                          ? [
                              {
                                id: "evaluate",
                                label: t("written.groups.evaluate", "评测项目组"),
                                onSelect: () => {
                                  if (!isEvaluationFeatureEnabled() || !bridge) return;
                                  void bridge
                                    .invoke("shell.overlay.setEvaluation", {
                                      open: true,
                                      request: {
                                        action: "group",
                                        itemId: selectedSummary.workspaceId,
                                        returnPageId: "written-groups",
                                      },
                                    })
                                    .catch(() => undefined);
                                },
                              },
                            ]
                          : []),
                        {
                          id: "save-template",
                          label: t("written.groups.saveAsTemplate", "保存为项目组模板"),
                          onSelect: () => openSaveTemplateDrawer(selectedSummary),
                        },
                        {
                          id: "refresh",
                          label: t("written.groups.refreshCatalog", "刷新目录"),
                          icon: <Icon name="refresh" />,
                          disabled: detailLoading || catalogRefreshing,
                          separatorBefore: true,
                          onSelect: () => {
                            setCatalogRefreshing(true);
                            void Promise.all([
                              onRefreshCatalog(),
                              loadGroupDetail(selectedSummary.workspaceId),
                            ]).finally(() => setCatalogRefreshing(false));
                          },
                        },
                        {
                          id: "unbind",
                          label: t("written.groups.unbind", "解绑项目组"),
                          icon: <Icon name="trash" />,
                          danger: true,
                          separatorBefore: true,
                          onSelect: () => setDeleteTarget(selectedSummary),
                        },
                      ] satisfies ActionMenuItem[]}
                    />
                  </>
                }
              />
              {detail && detail.workspaceId === selectedSummary.workspaceId ? (
                <GroupEditorForm
                  key={selectedSummary.workspaceId}
                  active
                  mode="edit"
                  framedScroll
                  initialSubTab={initialTab === "basic" || initialTab === "members" || initialTab === "collab" || initialTab === "org" ? initialTab : undefined}
                  initialFocusMemberId={initialMemberId ?? undefined}
                  initialFocusSeq={initialWorkspaceSeq}
                  justCreated={justCreatedWsId === selectedSummary.workspaceId}
                  editing={selectedSummary}
                  editingGroup={detail.group}
                  enableOrgChart
                  memberAvatars={detailMemberAvatars}
                  statuses={statuses}
                  groups={catalog.groups}
                  workspaces={catalog.workspaces}
                  identities={catalog.identities}
                  onRefreshCatalog={onRefreshCatalog}
                  toolsCatalog={catalog.tools}
                  catalogLoading={!loaded}
                  adapterCapabilities={catalog.adapterCapabilities}
                  defaultRules={catalog.defaultRules}
                  secretaries={secretaries}
                  saveRef={editorSaveRef}
                  onDirtyChange={handleEditorDirtyChange}
                  onOpenWorkspace={(wsId) => {
                    const goWs = () =>
                      onNavigateSection({ pageId: "plugin-hikoo-library-of-ai", workspaceId: wsId });
                    if (editorDirtyRef.current && editorSaveRef.current) {
                      setDirtyNavTarget({
                        title: t("written.groups.dirtyOpenWs.title", "尚未保存项目组修改"),
                        text: t(
                          "written.groups.dirtyOpenWs.text",
                          "当前项目组配置尚未保存。是否先保存再前往工作区？",
                        ),
                        saveAndGoLabel: t("written.dirtyNav.saveAndGo", "保存并前往"),
                        proceed: goWs,
                      });
                      return;
                    }
                    goWs();
                  }}
                  onSubmitCreate={handleCreateGroup}
                  onSubmitUpdate={handleUpdateGroup}
                  onStatus={onStatus}
                />
              ) : (
                <div className="paper-scroll-body written-config-scroll">
                  <div className="written-empty-center">
                    {detailLoading ? (
                      <EmptyState center loading loadingText="正在读取项目组配置…" />
                    ) : detailError != null ? (
                      <ActionableErrorNotice
                        error={detailError}
                        overrides={WRITTEN_ERROR_OVERRIDES}
                        onRetry={() => void loadGroupDetail(selectedSummary.workspaceId)}
                      />
                    ) : (
                      <EmptyState center title="未读取到项目组配置" text={selectedSummary.name} />
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                loading={!loaded}
                loadingText={t("written.groups.empty.loadingTitle", "正在加载项目组…")}
                title={
                  hasAnyIdentity
                    ? t("written.groups.empty.title", "选择一个项目组维护长期配置")
                    : t("written.groups.empty.noEngineTitle", "先连上 AI 工具，再组建项目组")
                }
                text={
                  hasAnyIdentity
                    ? t(
                        "written.groups.empty.text",
                        "在这里配置成员分工、共享工具、组规矩与负责秘书；也可直接套用现成项目组模板快速开干。",
                      )
                    : t(
                        "written.groups.empty.noEngineText",
                        "还没有连上 AI 工具。先扫描电脑上已装的 AI 工具，或者先看看项目组模板，了解团队怎么分工。",
                      )
                }
                actions={
                  loaded ? (
                    hasAnyIdentity ? (
                      <>
                        <Button variant="primary" onClick={openCreatePane}>
                          <Icon name="plus" />
                          <span>{t("written.groups.new", "新建项目组")}</span>
                        </Button>
                        <Button onClick={() => onNavigateSection({ section: "templates", tab: "market" })}>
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
                        <Button onClick={openCreatePane}>
                          <Icon name="plus" />
                          <span>{t("written.groups.new", "新建项目组")}</span>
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

      <DirtyNavigationDialog
        open={Boolean(dirtyNavTarget)}
        title={dirtyNavTarget?.title}
        text={dirtyNavTarget?.text}
        saveAndGoLabel={dirtyNavTarget?.saveAndGoLabel}
        saving={dirtyNavSaving}
        onCancel={() => setDirtyNavTarget(null)}
        onLeaveWithoutSaving={() => {
          const proceed = dirtyNavTarget?.proceed;
          setDirtyNavTarget(null);
          proceed?.();
        }}
        onSaveAndGo={async () => {
          const proceed = dirtyNavTarget?.proceed;
          const save = editorSaveRef.current;
          if (!save || dirtyNavSaving) return;
          setDirtyNavSaving(true);
          try {
            const ok = await save();
            setDirtyNavTarget(null);
            if (ok) proceed?.();
          } finally {
            setDirtyNavSaving(false);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(discardConfirm)}
        title={discardConfirm?.title}
        text={discardConfirm?.text}
        confirmLabel={discardConfirm?.confirmLabel}
        cancelLabel="继续编辑"
        danger
        onConfirm={() => {
          const next = discardConfirm?.action;
          setDiscardConfirm(null);
          next?.();
        }}
        onCancel={() => setDiscardConfirm(null)}
      />

      <LightDialog
        open={Boolean(tplTarget)}
        size="sm"
        busy={savingTpl}
        eyebrow={tplTarget ? `源项目组 · ${tplTarget.workspaceId}` : "保存为项目组模板"}
        title="保存为项目组模板"
        onClose={() => {
          if (!savingTpl) setTplTarget(null);
        }}
      >
        <form className="sp-form" noValidate onSubmit={(e) => void handleSaveAsTemplate(e)}>
          <Notice
            tone="info"
            text="将按该组已保存的成员岗位、共享工具与组规矩生成独立模板蓝图（~/.hikoo/templates/groups/），不绑定当前工作区目录，后续与本项目组双向独立演进。"
          />
          <Field
            label="模板名称"
            required
            htmlFor="grp-save-tpl-name"
            reserveMessageSlot
            error={tplSubmitAttempted && !tplName.trim() ? "请填写模板名称。" : undefined}
          >
            <input
              id="grp-save-tpl-name"
              data-drawer-autofocus=""
              className="sp-input"
              aria-invalid={tplSubmitAttempted && !tplName.trim() ? "true" : undefined}
              value={tplName}
              placeholder="例如：多线研发标准团队"
              onChange={(e) => setTplName(e.target.value)}
            />
          </Field>
          <Field label="模板说明（选填）" htmlFor="grp-save-tpl-desc">
            <input
              id="grp-save-tpl-desc"
              className="sp-input"
              value={tplDesc}
              placeholder="简述该蓝图适用的协作或研发场景"
              onChange={(e) => setTplDesc(e.target.value)}
            />
          </Field>
          <div className="sp-form-actions written-sticky-actions">
            <Button size="small" disabled={savingTpl} onClick={() => setTplTarget(null)}>
              取消
            </Button>
            <Button size="small" variant="primary" type="submit" busy={savingTpl}>
              保存为项目组模板
            </Button>
          </div>
        </form>
      </LightDialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget ? `确认解绑项目组「${deleteTarget.name}」？` : undefined}
        text="仅解绑项目组配置（停止成员会话与自动巡检，并移除工作区 .hikoo/group.json），完整保留工作区目录、文档与代码仓库。"
        confirmLabel="确认解绑"
        cancelLabel="取消"
        danger
        busy={deletingGroup}
        onCancel={() => {
          if (!deletingGroup) setDeleteTarget(null);
        }}
        onConfirm={async () => {
          if (!bridge || !deleteTarget || deletingGroup) return;
          const target = deleteTarget;
          setDeletingGroup(true);
          try {
            await bridge.invoke("groups.delete", { workspaceId: target.workspaceId });
            setDeleteTarget(null);
            if (activeWsId === target.workspaceId) setDetail(null);
            await onRefreshCatalog();
            const okMsg = `已解绑项目组「${target.name}」（保留工作区目录、文档与代码仓库）。`;
            onStatus(okMsg);
            toast.push({ tone: "ok", text: okMsg, sound: "thud" });
          } catch (err) {
            const msg = formatVortexError(err);
            setDeleteTarget(null);
            onStatus(msg, true);
            toast.push({ tone: "error", text: msg });
          } finally {
            setDeletingGroup(false);
          }
        }}
      />
      {historianDialog}
    </div>
  );
}
