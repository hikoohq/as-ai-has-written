import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  Field,
  HistorianSessionPicker,
  IdentitySelect,
  KnowledgeBrowser,
  LightDialog,
  Notice,
  PaperSegmented,
  PaperTabs,
  Select,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type HistorianSessionPickerItem,
  type HistorianTierOption,
  type PaperSegmentedOption,
  type PaperTabItem,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  isHistorianFeatureEnabled,
  type HistorianFeatureMode,
} from "@hikoo-core/ai-law-contracts";
import { HistorianComingSoon } from "./HistorianComingSoon.js";
import { HistorianConfigTab } from "./HistorianConfigTab.js";
import { HistorianJobsTab } from "./HistorianJobsTab.js";
import {
  buildHistorianEnqueueEchoesPayload,
  resolveSharedEchoWorkspace,
} from "./historian-echoes-submit.js";
import { t } from "./i18n.js";
import {
  makeEmptyScanAction,
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  toIdentityOptions,
  useWrittenIdentityContext,
  WorkspaceSelect,
  type WorkspaceOption,
} from "./v21-widgets.js";
import {
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  formatCompactRelativeTime,
  repoDisplayName,
  type HistorianConfigStateResponse,
  type HistorianEchoSessionItem,
  type HistorianEchoesListResponse,
  type HistorianJobSnapshot,
  type HistorianJobStarted,
  type HistorianJobSummary,
  type HistorianJobsListResponse,
  type HistorianKnowledgeListResponse,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeTier,
  type KnowledgeWriteMode,
} from "./types.js";

export type HistorianSubTabId = "knowledge" | "config" | "jobs";
type DistillSourceMode = "workspace" | "echoes";

const MAX_ECHOES_DISTILL = 20;

function echoSourceLabel(kind: HistorianEchoSessionItem["sourceKind"]): string {
  switch (kind) {
    case "workspace":
      return t("written.historian.echoSourceWorkspace", "项目组");
    case "relay":
      return t("written.historian.echoSourceRelay", "接力");
    case "standalone":
      return t("written.historian.echoSourceStandalone", "工作台");
    case "native":
      return t("written.historian.echoSourceNative", "原生");
  }
}

export interface HistorianFocusRequest {
  tab?: string;
  workspaceId?: string;
  itemId?: string;
  seq: number;
}

export interface HistorianPageProps {
  active: boolean;
  historianSignal: number;
  jobsSignal: number;
  knowledgeSignal: number;
  liveJobEvent?: Omit<HistorianJobSnapshot, "draft"> | null;
  focusRequest?: HistorianFocusRequest | null;
  historianMode?: HistorianFeatureMode;
  onStatus: (text: string, error?: boolean) => void;
}

function isSubTab(value: string | undefined): value is HistorianSubTabId {
  return value === "knowledge" || value === "config" || value === "jobs";
}

export function HistorianPage(props: HistorianPageProps) {
  if (!isHistorianFeatureEnabled(props.historianMode)) {
    return <HistorianComingSoon />;
  }
  return <HistorianPageEnabled {...props} />;
}

function HistorianPageEnabled({
  active,
  historianSignal,
  jobsSignal,
  knowledgeSignal,
  liveJobEvent,
  focusRequest,
  onStatus,
}: HistorianPageProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const locale = useUiLocale();
  const drawerId = useId();

  const [activeTab, setActiveTab] = useState<HistorianSubTabId>("knowledge");
  const [config, setConfig] = useState<HistorianConfigStateResponse | null>(null);
  const [configLoading, setConfigLoading] = useState(false);

  const [entries, setEntries] = useState<KnowledgeEntrySummary[]>([]);
  const [workspaceNames, setWorkspaceNames] = useState<Record<string, string>>({});
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [highlight, setHighlight] = useState<{
    tier?: KnowledgeTier;
    workspaceId?: string;
    repoId?: string;
    relativePath: string;
  } | null>(null);

  const [jobs, setJobs] = useState<HistorianJobSummary[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [configFocus, setConfigFocus] = useState<{ workspaceId?: string; seq: number }>({ seq: 0 });
  const [jobFocus, setJobFocus] = useState<{ jobId?: string; seq: number }>({ seq: 0 });

  // Manual distill drawer state
  const [distillOpen, setDistillOpen] = useState(false);
  const [distillSourceMode, setDistillSourceMode] = useState<DistillSourceMode>("workspace");
  const [distillWsId, setDistillWsId] = useState("");
  const [distillTier, setDistillTier] = useState<KnowledgeTier>("workspace");
  const [distillRepoId, setDistillRepoId] = useState("");
  const [distillIdentityKey, setDistillIdentityKey] = useState("");
  const [distillTopic, setDistillTopic] = useState("");
  const [distillInstruction, setDistillInstruction] = useState("");
  const [distillInstructionEdited, setDistillInstructionEdited] = useState(false);
  const [distillSubmitting, setDistillSubmitting] = useState(false);
  const [echoesSessions, setEchoesSessions] = useState<HistorianEchoSessionItem[]>([]);
  const [echoesLoading, setEchoesLoading] = useState(false);
  const [echoesError, setEchoesError] = useState<string | null>(null);
  const [selectedEchoIds, setSelectedEchoIds] = useState<string[]>([]);

  const loadedOnceRef = useRef(false);
  const lastFocusSeqRef = useRef(0);
  const echoesSeqRef = useRef(0);

  const loadConfig = useCallback(async () => {
    if (!bridge) return;
    setConfigLoading(true);
    try {
      const next = await bridge.invoke<HistorianConfigStateResponse>("historian.config.get", {});
      setConfig(next);
      setWorkspaceNames((prev) => {
        const merged = { ...prev };
        for (const ws of next.workspaces) merged[ws.workspaceId] = ws.name;
        return merged;
      });
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setConfigLoading(false);
    }
  }, [bridge, onStatus]);

  const loadKnowledge = useCallback(async () => {
    if (!bridge) return;
    setKnowledgeLoading(true);
    try {
      const res = await bridge.invoke<HistorianKnowledgeListResponse>("historian.knowledge.list", {});
      setEntries(res.entries);
      if (res.workspaceNames) setWorkspaceNames((prev) => ({ ...prev, ...res.workspaceNames }));
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setKnowledgeLoading(false);
    }
  }, [bridge, onStatus]);

  const loadJobs = useCallback(async () => {
    if (!bridge) return;
    setJobsLoading(true);
    try {
      const res = await bridge.invoke<HistorianJobsListResponse>("historian.jobs.list", {});
      setJobs(res.jobs);
      if (res.workspaceNames) setWorkspaceNames((prev) => ({ ...prev, ...res.workspaceNames }));
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setJobsLoading(false);
    }
  }, [bridge, onStatus]);

  useEffect(() => {
    if (!active && !loadedOnceRef.current) return;
    loadedOnceRef.current = true;
    void Promise.all([loadConfig(), loadKnowledge(), loadJobs()]);
  }, [active, loadConfig, loadJobs, loadKnowledge]);

  useEffect(() => {
    if (!loadedOnceRef.current || !historianSignal) return;
    void loadConfig();
  }, [historianSignal, loadConfig]);

  useEffect(() => {
    if (!loadedOnceRef.current || !jobsSignal) return;
    void loadJobs();
  }, [jobsSignal, loadJobs]);

  useEffect(() => {
    if (!loadedOnceRef.current || !knowledgeSignal) return;
    void loadKnowledge();
  }, [knowledgeSignal, loadKnowledge]);

  useEffect(() => {
    if (!focusRequest || focusRequest.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusRequest.seq;
    const nextTab: HistorianSubTabId = isSubTab(focusRequest.tab) ? focusRequest.tab : "knowledge";
    setActiveTab(nextTab);
    if (nextTab === "config") {
      setConfigFocus({ workspaceId: focusRequest.workspaceId, seq: focusRequest.seq });
      void loadConfig();
    } else if (nextTab === "jobs") {
      setJobFocus({ jobId: focusRequest.itemId, seq: focusRequest.seq });
      void loadJobs();
    } else if (nextTab === "knowledge") {
      if (focusRequest.itemId) {
        setHighlight({
          relativePath: focusRequest.itemId,
          workspaceId: focusRequest.workspaceId,
        });
      }
      void loadKnowledge();
    }
  }, [focusRequest, loadConfig, loadJobs, loadKnowledge]);

  const knowledgeTiers = useMemo<HistorianTierOption[]>(() => {
    const out: HistorianTierOption[] = [
      {
        tier: "global",
        label: t("written.historian.tier.global", "全局知识库 (L1)"),
        pathPrefix: "~/.hikoo/knowledge",
      },
    ];
    for (const ws of config?.workspaces ?? []) {
      if (ws.rootMissing) continue;
      out.push({
        tier: "workspace",
        workspaceId: ws.workspaceId,
        label: `${t("written.historian.tier.workspace", "工作区纪要 (L3)")} · ${ws.name}`,
        pathPrefix: `${ws.name}/.hikoo/chronicle`,
      });
      const customRel = ws.effective.config.repoDocsRelPath?.trim();
      for (const repo of ws.repos) {
        out.push({
          tier: "repo",
          workspaceId: ws.workspaceId,
          repoId: repo.id,
          label: `${t("written.historian.tier.repo", "仓库知识 (L2)")} · ${ws.name}/${repoDisplayName(repo)}`,
          pathPrefix: customRel ? `${repo.id}/${customRel}` : `${ws.name}/.hikoo/repo-knowledge/${repo.id}`,
        });
      }
    }
    return out;
  }, [config?.workspaces, locale]);

  const handleReadKnowledge = useCallback(
    async (entry: KnowledgeEntrySummary): Promise<KnowledgeEntryDetail> => {
      if (!bridge) throw new Error("UI bridge unavailable.");
      return bridge.invoke<KnowledgeEntryDetail>("historian.knowledge.read", {
        tier: entry.tier,
        ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
        ...(entry.repoId ? { repoId: entry.repoId } : {}),
        relativePath: entry.relativePath,
      });
    },
    [bridge],
  );

  const handleSaveKnowledge = useCallback(
    async (params: {
      tier: KnowledgeTier;
      workspaceId?: string;
      repoId?: string;
      relativePath: string;
      mode: KnowledgeWriteMode;
      content: string;
    }): Promise<KnowledgeEntryDetail> => {
      if (!bridge) throw new Error("UI bridge unavailable.");
      const saved = await bridge.invoke<KnowledgeEntryDetail>("historian.knowledge.save", {
        tier: params.tier,
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        ...(params.repoId ? { repoId: params.repoId } : {}),
        relativePath: params.relativePath,
        mode: params.mode,
        content: params.content,
      });
      toast.push({
        tone: "ok",
        title: t("written.historian.savedDraftToast", "草稿已入库"),
        text: saved.relativePath,
        sound: "stamp",
      });
      return saved;
    },
    [bridge, toast],
  );

  const loadEchoesSessions = useCallback(async () => {
    if (!bridge) return;
    const seq = ++echoesSeqRef.current;
    setEchoesLoading(true);
    setEchoesError(null);
    try {
      const res = await bridge.invoke<HistorianEchoesListResponse>("historian.echoes.list", {});
      if (seq !== echoesSeqRef.current) return;
      setEchoesSessions(res.items ?? []);
    } catch (err) {
      if (seq !== echoesSeqRef.current) return;
      setEchoesError(formatVortexError(err));
    } finally {
      if (seq === echoesSeqRef.current) setEchoesLoading(false);
    }
  }, [bridge]);

  const activeWorkspaces = useMemo(
    () => (config?.workspaces ?? []).filter((w) => !w.rootMissing),
    [config?.workspaces],
  );

  const openDistillDrawer = useCallback(() => {
    const nonArchived = activeWorkspaces.filter((w) => !w.archived);
    const recent = readRecentWorkspaceIds();
    const recentMatch = recent
      .map((id) => nonArchived.find((w) => w.workspaceId === id))
      .find(Boolean);
    const targetWs =
      activeWorkspaces.find((w) => w.workspaceId === distillWsId) ??
      recentMatch ??
      nonArchived[0] ??
      activeWorkspaces[0];
    setDistillSourceMode("workspace");
    setDistillWsId(targetWs?.workspaceId ?? "");
    setDistillTier(targetWs ? "workspace" : "global");
    setDistillRepoId(targetWs?.repos[0]?.id ?? "");
    setDistillIdentityKey("");
    setDistillTopic("");
    setDistillInstruction(
      (targetWs ? targetWs.effective.config.defaultInstruction : config?.global.defaultInstruction) ?? "",
    );
    setDistillInstructionEdited(false);
    setSelectedEchoIds([]);
    setEchoesError(null);
    setDistillOpen(true);
  }, [activeWorkspaces, config?.global.defaultInstruction, distillWsId]);

  useEffect(() => {
    if (distillOpen && distillSourceMode === "echoes") {
      void loadEchoesSessions();
    }
  }, [distillOpen, distillSourceMode, loadEchoesSessions]);

  const echoesById = useMemo(
    () => new Map(echoesSessions.map((item) => [item.echoKey, item])),
    [echoesSessions],
  );

  const selectedEchoItems = useMemo(
    () =>
      selectedEchoIds
        .map((id) => echoesById.get(id))
        .filter((item): item is HistorianEchoSessionItem => Boolean(item)),
    [echoesById, selectedEchoIds],
  );

  const sharedEchoWorkspace = useMemo(
    () => resolveSharedEchoWorkspace(selectedEchoItems, activeWorkspaces),
    [activeWorkspaces, selectedEchoItems],
  );

  const selectedDistillWs = useMemo(() => {
    if (distillSourceMode === "echoes") return sharedEchoWorkspace;
    return activeWorkspaces.find((w) => w.workspaceId === distillWsId) ?? null;
  }, [activeWorkspaces, distillSourceMode, distillWsId, sharedEchoWorkspace]);

  // Keep target tier & repo valid when switching source mode or changing selected sessions.
  useEffect(() => {
    if (!selectedDistillWs) {
      if (distillTier !== "global") setDistillTier("global");
      if (distillRepoId) setDistillRepoId("");
      return;
    }
    if (distillTier === "repo") {
      if (selectedDistillWs.repos.length === 0) {
        setDistillTier("workspace");
        setDistillRepoId("");
      } else if (!selectedDistillWs.repos.some((r) => r.id === distillRepoId)) {
        setDistillRepoId(selectedDistillWs.repos[0].id);
      }
    }
  }, [distillRepoId, distillTier, selectedDistillWs]);

  const sourceModeOptions = useMemo<readonly PaperSegmentedOption<DistillSourceMode>[]>(
    () => [
      { value: "workspace", label: t("written.historian.sourceWorkspace", "工作区群聊与文档") },
      { value: "echoes", label: t("written.historian.sourceEchoes", "历史会话（多选）") },
    ],
    [locale],
  );

  const echoesPickerItems = useMemo<HistorianSessionPickerItem[]>(
    () =>
      echoesSessions.map((item) => ({
        id: item.echoKey,
        title: item.title?.trim() || item.nativeSessionId || item.echoKey,
        sourceKind: item.sourceKind,
        sourceLabel: echoSourceLabel(item.sourceKind),
        workspaceId: item.workspaceId,
        workspaceName: item.workspaceName ?? (item.workspaceId ? workspaceNames[item.workspaceId] : undefined),
        targetId: item.targetId,
        updatedAt: item.updatedAt ?? item.createdAt,
        subtitle: item.note || item.snippet || item.cwd,
      })),
    [echoesSessions, locale, workspaceNames],
  );

  const handleToggleEchoId = useCallback((id: string) => {
    setSelectedEchoIds((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= MAX_ECHOES_DISTILL) return prev;
      return [...prev, id];
    });
  }, []);

  const handleClearEchoIds = useCallback(() => {
    setSelectedEchoIds([]);
  }, []);

  const distillMissingIdentity = useMemo(() => {
    if (distillIdentityKey) return false;
    if (selectedDistillWs) {
      const cfg = selectedDistillWs.effective.config;
      return selectedDistillWs.missingIdentity || !(cfg.identityId || cfg.harnessId);
    }
    if (!config) return true;
    return config.globalMissingIdentity || !(config.global.identityId || config.global.harnessId);
  }, [config, distillIdentityKey, selectedDistillWs]);

  const { quotaMap, quotaAccounts, openScanHarness } = useWrittenIdentityContext();
  const distillIdentityOptions = useMemo(() => {
    if (!config) return [];
    const sorted = [...config.identities].sort((a, b) => Number(Boolean(b.default)) - Number(Boolean(a.default)));
    return toIdentityOptions(sorted, quotaMap, (item) => encodeSecretaryIdentityKey(item.ref), quotaAccounts);
  }, [config, quotaMap, quotaAccounts]);

  const workspaceSelectOptions = useMemo<WorkspaceOption[]>(
    () =>
      activeWorkspaces.map((ws) => ({
        id: ws.workspaceId,
        name: ws.name,
        rootPath: ws.rootPath,
        userTags: ws.userTags,
        archived: ws.archived,
        hasGroup: ws.hasGroup,
        groupName: ws.groupName,
        groupLifecycle: ws.groupLifecycle,
      })),
    [activeWorkspaces],
  );

  const distillTierOptions = useMemo<SelectOptionItem[]>(() => {
    const out: SelectOptionItem[] = [
      { value: "global", label: t("written.historian.tier.global", "全局知识库 (L1)"), description: "~/.hikoo/knowledge" },
    ];
    if (selectedDistillWs) {
      out.push({
        value: "workspace",
        label: t("written.historian.tier.workspace", "工作区纪要 (L3)"),
        description: `${selectedDistillWs.name}/.hikoo/chronicle`,
      });
      if (selectedDistillWs.repos.length > 0) {
        out.push({
          value: "repo",
          label: t("written.historian.tier.repo", "仓库知识 (L2)"),
          description: selectedDistillWs.effective.config.repoDocsRelPath || ".hikoo/repo-knowledge/<repoId>",
        });
      }
    }
    return out;
  }, [locale, selectedDistillWs]);

  const distillRepoOptions = useMemo<SelectOptionItem[]>(
    () => (selectedDistillWs?.repos ?? []).map((r) => ({ value: r.id, label: repoDisplayName(r) })),
    [selectedDistillWs],
  );

  const handleStartManualDistill = useCallback(async () => {
    if (!bridge || distillSubmitting) return;
    if (distillSourceMode === "workspace" && !distillWsId) return;
    if (distillSourceMode === "echoes" && selectedEchoItems.length === 0) return;
    setDistillSubmitting(true);
    try {
      const ref = distillIdentityKey ? decodeSecretaryIdentityKey(distillIdentityKey) : null;
      let started: HistorianJobStarted;
      if (distillSourceMode === "echoes") {
        const payload = buildHistorianEnqueueEchoesPayload({
          selectedItems: selectedEchoItems,
          sharedWorkspaceId: sharedEchoWorkspace?.workspaceId ?? null,
          targetTier: distillTier,
          repoId: distillRepoId,
          identityRef: ref,
          topic: distillTopic,
          instruction: distillInstruction,
        });
        started = await bridge.invoke<HistorianJobStarted>("historian.jobs.enqueueEchoes", {
          ...payload,
        });
      } else {
        started = await bridge.invoke<HistorianJobStarted>("historian.jobs.start", {
          workspaceId: distillWsId,
          targetTier: distillTier,
          ...(distillTier === "repo" && distillRepoId ? { repoId: distillRepoId } : {}),
          ...(ref?.identity ? { identityId: ref.identity } : {}),
          ...(ref?.harness ? { harnessId: ref.harness } : {}),
          ...(distillTopic.trim() ? { topic: distillTopic.trim() } : {}),
          ...(distillInstruction.trim() ? { instruction: distillInstruction.trim() } : {}),
        });
        recordRecentWorkspace(distillWsId);
      }
      setDistillOpen(false);
      setActiveTab("jobs");
      setJobFocus({ jobId: started.jobId, seq: Date.now() });
      void loadJobs();
      toast.push({
        tone: "ok",
        title: t("written.historian.queuedJobToast", "已加入知识提炼队列"),
        text:
          distillTopic.trim() ||
          (distillSourceMode === "echoes"
            ? t("written.historian.echoesSelectedSummary", "已选 {count} 条历史会话", {
                count: selectedEchoItems.length,
              })
            : selectedDistillWs?.name) ||
          started.jobId,
        sound: "stamp",
      });
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setDistillSubmitting(false);
    }
  }, [
    bridge,
    distillIdentityKey,
    distillInstruction,
    distillRepoId,
    distillSourceMode,
    distillSubmitting,
    distillTier,
    distillTopic,
    distillWsId,
    loadJobs,
    selectedDistillWs?.name,
    selectedEchoItems,
    sharedEchoWorkspace,
    toast,
  ]);

  const handleDraftSaved = useCallback(
    (saved: KnowledgeEntryDetail) => {
      setHighlight({
        tier: saved.tier,
        workspaceId: saved.workspaceId,
        repoId: saved.repoId,
        relativePath: saved.relativePath,
      });
      setActiveTab("knowledge");
      void loadKnowledge();
    },
    [loadKnowledge],
  );

  const tabs = useMemo<PaperTabItem[]>(
    () => [
      {
        id: "knowledge",
        label: t("written.historian.tabKnowledge", "知识库"),
        content: (
          <div className="written-historian-tab-body">
            <div className="written-historian-knowledge-wrap">
              <KnowledgeBrowser
                entries={entries}
                tiers={knowledgeTiers}
                workspaceNames={workspaceNames}
                loading={knowledgeLoading}
                highlightPath={highlight?.relativePath}
                highlightTier={highlight?.tier}
                highlightWorkspaceId={highlight?.workspaceId}
                highlightRepoId={highlight?.repoId}
                onRead={handleReadKnowledge}
                onSave={handleSaveKnowledge}
                onRefresh={() => void loadKnowledge()}
                onTriggerDistill={openDistillDrawer}
                distillButtonLabel={t("written.historian.distillAction", "+ 发起提炼")}
              />
            </div>
          </div>
        ),
      },
      {
        id: "config",
        label: t("written.historian.tabConfig", "知识库配置"),
        content: (
          <HistorianConfigTab
            config={config}
            loading={configLoading}
            focusWorkspaceId={configFocus.workspaceId}
            focusSeq={configFocus.seq}
            onConfigUpdated={setConfig}
            onRefresh={() => void loadConfig()}
            onStatus={onStatus}
          />
        ),
      },
      {
        id: "jobs",
        label: t("written.historian.tabJobs", "提炼任务"),
        content: (
          <HistorianJobsTab
            jobs={jobs}
            jobsLoading={jobsLoading}
            workspaceNames={workspaceNames}
            config={config}
            focusJobId={jobFocus.jobId}
            focusSeq={jobFocus.seq}
            liveJobEvent={liveJobEvent}
            onRefreshJobs={() => void loadJobs()}
            onOpenDistillDrawer={openDistillDrawer}
            onDraftSaved={handleDraftSaved}
            onStatus={onStatus}
          />
        ),
      },
    ],
    [
      config,
      configFocus.seq,
      configFocus.workspaceId,
      configLoading,
      entries,
      handleDraftSaved,
      handleReadKnowledge,
      handleSaveKnowledge,
      highlight?.relativePath,
      highlight?.repoId,
      highlight?.tier,
      highlight?.workspaceId,
      jobFocus.jobId,
      jobFocus.seq,
      jobs,
      jobsLoading,
      knowledgeLoading,
      knowledgeTiers,
      liveJobEvent,
      loadConfig,
      loadJobs,
      loadKnowledge,
      locale,
      onStatus,
      openDistillDrawer,
      workspaceNames,
    ],
  );

  return (
    <div className="written-historian-page" data-section="historian">
      <PaperTabs
        className="written-historian-tabs"
        surface="embedded"
        tabs={tabs}
        activeId={activeTab}
        onChange={(id) => setActiveTab(id as HistorianSubTabId)}
        ariaLabel={t("written.historian.tabsAria", "知识库功能分区")}
      />

      <LightDialog
        open={distillOpen}
        size="lg"
        busy={distillSubmitting}
        onClose={() => !distillSubmitting && setDistillOpen(false)}
        title={t("written.historian.drawerTitle", "发起知识提炼")}
        eyebrow={t("written.historian.drawerEyebrow", "统一入队 · 生成草稿后人工审阅落盘")}
      >
        <div className="sp-form">
          {distillMissingIdentity && (
            <div className="written-historian-missing-banner" role="status">
              <span className="written-historian-missing-banner-text">
                {t("written.historian.missingIdBanner", "尚未配置知识库底层身份。请先在下方选择一个自定义身份或本机原生引擎，保存后即可启动知识提炼。")}
              </span>
              <Button
                size="small"
                variant="primary"
                onClick={() => {
                  setDistillOpen(false);
                  setActiveTab("config");
                  setConfigFocus({ workspaceId: selectedDistillWs?.workspaceId || undefined, seq: Date.now() });
                }}
              >
                {t("written.historian.goConfigIdentity", "去知识库配置选择身份 →")}
              </Button>
            </div>
          )}

          <Field label={t("written.historian.drawerSourceMode", "素材来源")}>
            <PaperSegmented<DistillSourceMode>
              idPrefix={`${drawerId}-src-mode`}
              fullWidth
              ariaLabel={t("written.historian.drawerSourceMode", "素材来源")}
              options={sourceModeOptions}
              value={distillSourceMode}
              onChange={(nextMode) => {
                setDistillSourceMode(nextMode);
                if (nextMode === "echoes") {
                  if (!sharedEchoWorkspace) {
                    setDistillTier("global");
                    setDistillRepoId("");
                  }
                  if (!distillInstructionEdited) {
                    setDistillInstruction(
                      (sharedEchoWorkspace
                        ? sharedEchoWorkspace.effective.config.defaultInstruction
                        : config?.global.defaultInstruction) ?? "",
                    );
                  }
                } else {
                  const found = activeWorkspaces.find((w) => w.workspaceId === distillWsId) ?? activeWorkspaces[0];
                  if (found) {
                    setDistillWsId(found.workspaceId);
                    setDistillTier("workspace");
                    setDistillRepoId(found.repos[0]?.id ?? "");
                    if (!distillInstructionEdited) {
                      setDistillInstruction(found.effective.config.defaultInstruction ?? "");
                    }
                  }
                }
              }}
            />
          </Field>

          {distillSourceMode === "workspace" ? (
            <Field label={t("written.historian.drawerWorkspace", "来源工作区")}>
              <WorkspaceSelect
                aria-label={t("written.historian.drawerWorkspace", "来源工作区")}
                loading={configLoading && !config}
                options={workspaceSelectOptions}
                value={distillWsId}
                placeholder={t("written.historian.drawerWorkspacePh", "选择要提炼群聊与文档的工作区…")}
                onChange={(nextWs) => {
                  setDistillWsId(nextWs);
                  if (nextWs) recordRecentWorkspace(nextWs);
                  const found = activeWorkspaces.find((w) => w.workspaceId === nextWs);
                  setDistillRepoId(found?.repos[0]?.id ?? "");
                  if (distillTier === "repo" && !found?.repos.length) setDistillTier("workspace");
                  if (!distillInstructionEdited) {
                    setDistillInstruction(
                      (found ? found.effective.config.defaultInstruction : config?.global.defaultInstruction) ?? "",
                    );
                  }
                }}
              />
            </Field>
          ) : (
            <HistorianSessionPicker
              items={echoesPickerItems}
              selectedIds={selectedEchoIds}
              onToggle={handleToggleEchoId}
              onClear={handleClearEchoIds}
              maxSelect={MAX_ECHOES_DISTILL}
              loading={echoesLoading}
              error={echoesError}
              disabled={distillSubmitting}
              formatTime={formatCompactRelativeTime}
              onRefresh={() => void loadEchoesSessions()}
            />
          )}

          <div className="written-historian-field-grid">
            <Field label={t("written.historian.drawerTier", "预期落盘层级")}>
              <Select
                ariaLabel={t("written.historian.drawerTier", "预期落盘层级")}
                options={distillTierOptions}
                value={distillTier}
                onChange={(val) => setDistillTier(val as KnowledgeTier)}
              />
            </Field>
            {distillTier === "repo" && (
              <Field label={t("written.historian.drawerRepo", "目标仓库")}>
                <Select
                  ariaLabel={t("written.historian.drawerRepo", "目标仓库")}
                  options={distillRepoOptions}
                  value={distillRepoId}
                  onChange={setDistillRepoId}
                />
              </Field>
            )}
          </div>

          <Field label={t("written.historian.drawerIdentity", "执行身份（留空则沿用生效策略）")}>
            <IdentitySelect
              label={t("written.historian.drawerIdentity", "执行身份（留空则沿用生效策略）")}
              options={distillIdentityOptions}
              value={distillIdentityKey}
              onChange={setDistillIdentityKey}
              allowEmpty
              emptyLabel={t("written.historian.modeInherit", "继承全局")}
              emptyAction={makeEmptyScanAction(() =>
                openScanHarness((harnessId) => {
                  setDistillIdentityKey(`harness:${harnessId}`);
                  return true;
                }),
              )}
              placeholder={
                selectedDistillWs?.effectiveIdentityName ||
                config?.globalIdentityName ||
                t("written.historian.identityPlaceholder", "选择用于执行提炼的身份或原生引擎…")
              }
            />
          </Field>

          <Field label={t("written.historian.drawerTopic", "主题标签（可选）")} htmlFor={`${drawerId}-topic`}>
            <input
              id={`${drawerId}-topic`}
              className="sp-input"
              maxLength={160}
              value={distillTopic}
              placeholder={t("written.historian.drawerTopicPh", "例如：架构评审纪要、发布复盘")}
              onChange={(e) => setDistillTopic(e.target.value)}
            />
          </Field>

          <Field label={t("written.historian.drawerInstruction", "提炼要求")} htmlFor={`${drawerId}-inst`}>
            <textarea
              id={`${drawerId}-inst`}
              className="sp-textarea"
              rows={4}
              value={distillInstruction}
              placeholder={t("written.historian.defaultInstructionPh", "例如：提炼架构决策、避坑经验与待跟进项，保留来源引用。")}
              onChange={(e) => {
                setDistillInstructionEdited(true);
                setDistillInstruction(e.target.value);
              }}
            />
          </Field>

          <div className="written-historian-prompt-actions">
            <Button size="small" variant="quiet" disabled={distillSubmitting} onClick={() => setDistillOpen(false)}>
              {t("written.action.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              busy={distillSubmitting}
              disabled={
                (distillSourceMode === "workspace" ? !distillWsId : selectedEchoItems.length === 0) ||
                distillMissingIdentity ||
                (distillTier === "repo" && !distillRepoId)
              }
              onClick={() => void handleStartManualDistill()}
            >
              {t("written.historian.drawerStart", "入队开始提炼")}
            </Button>
          </div>
        </div>
      </LightDialog>
    </div>
  );
}
