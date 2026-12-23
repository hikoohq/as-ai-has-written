import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  DetailBar,
  EmptyState,
  Field,
  ListDetailLayout,
  Notice,
  PageSaveBar,
  PaperSegmented,
  Select,
  StatusBadge,
  formatVortexError,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type ListDetailMode,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
  type PaperSegmentedOption,
  type SelectOptionItem,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  formatCompactRelativeTime,
  repoDisplayName,
  type HistorianConfigStateResponse,
  type HistorianJobSnapshot,
  type HistorianJobState,
  type HistorianJobSummary,
  type HistorianSourceKind,
  type KnowledgeEntryDetail,
  type KnowledgeTier,
  type KnowledgeWriteMode,
} from "./types.js";

function jobStateMeta(state: HistorianJobState): { label: string; tone: StatusTone } {
  if (state === "running") return { label: t("written.historian.jobState.running", "提炼中"), tone: "working" };
  if (state === "ready") return { label: t("written.historian.jobState.ready", "草稿待审"), tone: "ok" };
  if (state === "failed") return { label: t("written.historian.jobState.failed", "失败"), tone: "error" };
  return { label: t("written.historian.jobState.cancelled", "已取消"), tone: "idle" };
}

function sourceKindLabel(kind?: HistorianSourceKind): string {
  if (kind === "echoes") return t("written.historian.sourceKind.echoes", "回响会话");
  if (kind === "workspace") return t("written.historian.sourceKind.workspace", "项目组");
  return t("written.historian.sourceKind.manual", "手动提炼");
}

function tierLabel(tier?: KnowledgeTier): string {
  if (tier === "workspace") return t("written.historian.tier.workspace", "工作区纪要 (L3)");
  if (tier === "repo") return t("written.historian.tier.repo", "仓库知识 (L2)");
  return t("written.historian.tier.global", "全局知识库 (L1)");
}

interface TargetOption {
  key: string;
  tier: KnowledgeTier;
  workspaceId?: string;
  repoId?: string;
  label: string;
  pathPrefix: string;
}

interface HistorianJobDraft {
  targetKey: string;
  relativePath: string;
  writeMode: KnowledgeWriteMode;
  draftContent: string;
}

function buildJobDraft(snapshot: HistorianJobSnapshot | null): HistorianJobDraft {
  if (!snapshot) {
    return { targetKey: "global::", relativePath: "", writeMode: "create", draftContent: "" };
  }
  const wsId = snapshot.workspaceId ?? "";
  const repoId = snapshot.repoId ?? "";
  const initTier = snapshot.targetTier ?? "global";
  return {
    targetKey: `${initTier}:${initTier === "global" ? "" : wsId}:${initTier === "repo" ? repoId : ""}`,
    relativePath: snapshot.draft?.suggestedFileName || "historian.md",
    writeMode: "create",
    draftContent: snapshot.draft?.markdown ?? "",
  };
}

export interface HistorianJobsTabProps {
  jobs: readonly HistorianJobSummary[];
  jobsLoading?: boolean;
  workspaceNames: Readonly<Record<string, string>>;
  config: HistorianConfigStateResponse | null;
  focusJobId?: string | null;
  focusSeq?: number;
  liveJobEvent?: Omit<HistorianJobSnapshot, "draft"> | null;
  onRefreshJobs: () => void;
  onOpenDistillDrawer: () => void;
  onDraftSaved: (saved: KnowledgeEntryDetail) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function HistorianJobsTab({
  jobs,
  jobsLoading = false,
  workspaceNames,
  config,
  focusJobId,
  focusSeq = 0,
  liveJobEvent,
  onRefreshJobs,
  onOpenDistillDrawer,
  onDraftSaved,
  onStatus,
}: HistorianJobsTabProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const locale = useUiLocale();
  const tier = useViewportTier();
  const fieldId = useId();

  const [selectedJobId, setSelectedJobId] = useState<string>("");
  const selectedJobIdRef = useRef(selectedJobId);
  selectedJobIdRef.current = selectedJobId;
  const snapshotSeqRef = useRef(0);
  const [snapshot, setSnapshot] = useState<HistorianJobSnapshot | null>(null);
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [pendingJobId, setPendingJobId] = useState<string | null>(null);
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");

  const snapshotMatchesSelection = Boolean(snapshot && snapshot.jobId === selectedJobId);
  const serverDraft = useMemo(
    () => buildJobDraft(snapshotMatchesSelection ? snapshot : null),
    [snapshot, snapshotMatchesSelection],
  );
  const draftState = usePageDraftState<HistorianJobDraft>(serverDraft, {
    entityKey: snapshotMatchesSelection && snapshot?.state === "ready" && snapshot.draft ? snapshot.jobId : "",
  });
  const { targetKey, relativePath, writeMode, draftContent } = draftState.draft;

  useEffect(() => {
    setSaveError("");
  }, [selectedJobId]);

  const loadSnapshot = useCallback(
    async (jobId: string) => {
      if (!bridge || !jobId) return;
      const seq = ++snapshotSeqRef.current;
      setLoadingSnapshot(true);
      try {
        const next = await bridge.invoke<HistorianJobSnapshot>("historian.jobs.get", { jobId });
        if (seq !== snapshotSeqRef.current || selectedJobIdRef.current !== jobId) return;
        setSnapshot(next);
      } catch (err) {
        if (seq === snapshotSeqRef.current && selectedJobIdRef.current === jobId) {
          onStatus(formatVortexError(err), true);
        }
      } finally {
        if (seq === snapshotSeqRef.current) setLoadingSnapshot(false);
      }
    },
    [bridge, onStatus],
  );

  useEffect(() => {
    if (!focusSeq || !focusJobId) return;
    selectedJobIdRef.current = focusJobId;
    setSelectedJobId(focusJobId);
    if (tier === "mobile") setMobileView("detail");
    void loadSnapshot(focusJobId);
  }, [focusJobId, focusSeq, loadSnapshot, tier]);

  useEffect(() => {
    if (!selectedJobId && !selectedJobIdRef.current && !(focusSeq && focusJobId) && jobs.length > 0) {
      selectedJobIdRef.current = jobs[0].jobId;
      setSelectedJobId(jobs[0].jobId);
      void loadSnapshot(jobs[0].jobId);
    }
  }, [focusJobId, focusSeq, jobs, loadSnapshot, selectedJobId]);

  useEffect(() => {
    if (!liveJobEvent || !selectedJobId || liveJobEvent.jobId !== selectedJobId) return;
    if (liveJobEvent.state === "ready") {
      void loadSnapshot(selectedJobId);
    } else {
      setSnapshot((prev) => (prev && prev.jobId === liveJobEvent.jobId ? { ...prev, ...liveJobEvent } : { ...liveJobEvent }));
    }
  }, [liveJobEvent, loadSnapshot, selectedJobId]);

  // Live events are missed while the page is hidden or the daemon restarts; the list tells.
  const listedState = jobs.find((job) => job.jobId === selectedJobId)?.state;
  const shownState = snapshotMatchesSelection ? snapshot?.state : undefined;
  const shownStateRef = useRef(shownState);
  shownStateRef.current = shownState;
  useEffect(() => {
    if (listedState && shownStateRef.current && listedState !== shownStateRef.current) void loadSnapshot(selectedJobId);
  }, [jobs, listedState, loadSnapshot, selectedJobId]);

  const targetOptions = useMemo<TargetOption[]>(() => {
    const out: TargetOption[] = [
      {
        key: "global::",
        tier: "global",
        label: t("written.historian.tier.global", "全局知识库 (L1)"),
        pathPrefix: "~/.hikoo/knowledge",
      },
    ];
    for (const ws of config?.workspaces ?? []) {
      if (ws.rootMissing) continue;
      out.push({
        key: `workspace:${ws.workspaceId}:`,
        tier: "workspace",
        workspaceId: ws.workspaceId,
        label: `${t("written.historian.tier.workspace", "工作区纪要 (L3)")} · ${ws.name}`,
        pathPrefix: `${ws.name}/.hikoo/chronicle`,
      });
      const customRel = ws.effective.config.repoDocsRelPath?.trim();
      for (const repo of ws.repos) {
        out.push({
          key: `repo:${ws.workspaceId}:${repo.id}`,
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

  const targetSelectOptions = useMemo<SelectOptionItem[]>(
    () =>
      targetOptions.map((opt) => ({
        value: opt.key,
        label: opt.label,
        description: opt.pathPrefix,
      })),
    [targetOptions],
  );

  const selectedTarget = useMemo(
    () => targetOptions.find((opt) => opt.key === targetKey) ?? null,
    [targetKey, targetOptions],
  );
  const targetInvalid = Boolean(snapshotMatchesSelection && snapshot?.state === "ready" && snapshot.draft && !selectedTarget);
  const canSaveDraft = Boolean(
    snapshotMatchesSelection &&
      !loadingSnapshot &&
      snapshot?.state === "ready" &&
      snapshot.draft,
  );
  const draftValidationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (!canSaveDraft) return [];
    const issues: PageSaveValidationIssue[] = [];
    if (!selectedTarget) {
      issues.push({
        fieldId: `${fieldId}-target`,
        label: t("written.historian.drawerTier", "预期落盘层级"),
        message: t("written.historian.targetSelectPh", "请选择落盘层级…"),
      });
    }
    if (!relativePath.trim()) {
      issues.push({
        fieldId: `${fieldId}-path`,
        label: "Markdown (.md)",
        message: t("written.historian.errPathRequired", "请填写落盘相对路径与 .md 文件名。"),
      });
    }
    return issues;
  }, [canSaveDraft, selectedTarget, relativePath, fieldId, locale]);
  const targetMetaDirty =
    draftState.draft.targetKey !== draftState.baseline.targetKey ||
    draftState.draft.relativePath !== draftState.baseline.relativePath ||
    draftState.draft.writeMode !== draftState.baseline.writeMode;
  const bodyDirty = draftState.draft.draftContent !== draftState.baseline.draftContent;
  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    const out: PageSaveBarDirtySection[] = [];
    if (targetMetaDirty) out.push({ id: "target", label: t("written.historian.draftTargetCard", "落盘层级与文件名") });
    if (bodyDirty) out.push({ id: "body", label: t("written.historian.draftBodyCard", "草稿审阅与微调") });
    return out;
  }, [bodyDirty, locale, targetMetaDirty]);

  const writeModeOptions = useMemo<PaperSegmentedOption<KnowledgeWriteMode>[]>(
    () => [
      { value: "create", label: t("written.historian.writeMode.create", "新建（防覆盖）") },
      { value: "overwrite", label: t("written.historian.writeMode.overwrite", "覆盖已有") },
      { value: "append", label: t("written.historian.writeMode.append", "追加末尾") },
    ],
    [locale],
  );

  const applySelectJob = useCallback(
    (jobId: string) => {
      setPendingJobId(null);
      selectedJobIdRef.current = jobId;
      setSelectedJobId(jobId);
      if (tier === "mobile") setMobileView("detail");
      void loadSnapshot(jobId);
    },
    [loadSnapshot, tier],
  );

  const handleSelectJob = useCallback(
    (jobId: string) => {
      if (jobId === selectedJobId) {
        if (tier === "mobile") setMobileView("detail");
        return;
      }
      if (draftState.dirty) {
        setPendingJobId(jobId);
        return;
      }
      applySelectJob(jobId);
    },
    [applySelectJob, draftState.dirty, selectedJobId, tier],
  );

  const handleCancelJob = useCallback(
    async (jobId: string) => {
      if (!bridge || cancellingId) return;
      setCancellingId(jobId);
      try {
        const res = await bridge.invoke<HistorianJobSnapshot>("historian.jobs.cancel", { jobId });
        if (selectedJobIdRef.current === jobId) setSnapshot(res);
        onStatus(t("written.historian.cancelledJob", "已取消提炼任务。"));
        onRefreshJobs();
      } catch (err) {
        onStatus(formatVortexError(err), true);
      } finally {
        setCancellingId(null);
      }
    },
    [bridge, cancellingId, onRefreshJobs, onStatus],
  );

  const handleSaveDraft = useCallback(async () => {
    if (!bridge || !snapshot || !selectedTarget || savingDraft || snapshot.jobId !== selectedJobIdRef.current) return;
    const rawPath = relativePath.trim();
    if (!rawPath) return;
    const finalPath = /\.md$/i.test(rawPath) ? rawPath : `${rawPath}.md`;
    setSavingDraft(true);
    setSaveError("");
    try {
      const saved = await bridge.invoke<KnowledgeEntryDetail>("historian.jobs.saveDraft", {
        jobId: snapshot.jobId,
        tier: selectedTarget.tier,
        ...(selectedTarget.workspaceId ? { workspaceId: selectedTarget.workspaceId } : {}),
        ...(selectedTarget.repoId ? { repoId: selectedTarget.repoId } : {}),
        relativePath: finalPath,
        content: draftContent,
        mode: writeMode,
      });
      draftState.commit(draftState.draft, snapshot.jobId);
      toast.push({
        tone: "ok",
        title: t("written.historian.savedDraftToast", "草稿已入库"),
        text: saved.relativePath,
        sound: "stamp",
        action: {
          label: t("written.historian.openInKnowledge", "去知识库查看 →"),
          onClick: () => onDraftSaved(saved),
        },
      });
      onStatus(`${t("written.historian.savedDraftToast", "草稿已入库")}：${saved.relativePath}`);
    } catch (err) {
      const msg = formatVortexError(err);
      setSaveError(msg);
      onStatus(msg, true);
    } finally {
      setSavingDraft(false);
    }
  }, [bridge, draftContent, draftState, onDraftSaved, onStatus, relativePath, savingDraft, selectedTarget, snapshot, toast, writeMode]);

  const listPane =
    jobsLoading && jobs.length === 0 ? (
      <div className="written-empty-center">
        <EmptyState
          inline
          loading
          loadingText={t("written.historian.jobsLoading", "正在读取提炼任务…")}
        />
      </div>
    ) : jobs.length === 0 ? (
      <div className="written-empty-center">
        <EmptyState
          inline
          title={t("written.historian.jobsEmptyTitle", "暂无提炼任务")}
          text={t("written.historian.jobsEmptyText", "来自「历史会话」多选提炼、项目组结项归档与手动发起的提炼任务都会统一排队显示在此。")}
          actions={
            <Button size="small" variant="primary" onClick={onOpenDistillDrawer}>
              {t("written.historian.distillAction", "+ 发起提炼")}
            </Button>
          }
        />
      </div>
    ) : (
      <div className="written-historian-list" role="listbox" aria-label={t("written.historian.jobsListAria", "知识提炼任务列表")}>
        {jobs.map((job) => {
          const active = job.jobId === selectedJobId;
          const st = jobStateMeta(job.state);
          const title = job.draftTitle || job.topic || `${sourceKindLabel(job.sourceKind)} · ${tierLabel(job.targetTier)}`;
          const wsName = job.workspaceId ? workspaceNames[job.workspaceId] || job.workspaceId : "";
          return (
            <button
              key={job.jobId}
              type="button"
              role="option"
              aria-selected={active}
              className={`written-historian-list-row${active ? " is-selected" : ""}`}
              onClick={() => handleSelectJob(job.jobId)}
            >
              <div className="written-historian-row-top">
                <span className="written-historian-row-title">{title}</span>
                <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
              </div>
              <div className="written-historian-row-badges">
                <span className="sp-tag sp-tag--category">{sourceKindLabel(job.sourceKind)}</span>
                {wsName && <span className="written-historian-row-sub">{wsName}</span>}
                <span className="written-historian-row-sub">{formatCompactRelativeTime(job.startedAt)}</span>
              </div>
            </button>
          );
        })}
      </div>
    );

  const activeState = snapshot ? jobStateMeta(snapshot.state) : null;

  const detailPane = loadingSnapshot ? (
    <div className="written-empty-center">
      <EmptyState
        center
        loading
        loadingText={t("written.historian.jobDetailLoading", "正在读取任务详情…")}
      />
    </div>
  ) : !snapshot || !snapshotMatchesSelection ? (
    <div className="written-empty-center">
      <EmptyState
        center
        title={t("written.historian.jobsSelectTitle", "选择一条任务查看进度或审阅草稿")}
        text={t("written.historian.jobsSelectText", "进行中的任务支持实时进度查看与取消；就绪草稿可编辑 Markdown 并确认落盘层级与文件名。")}
        actions={
          <Button size="small" variant="primary" onClick={onOpenDistillDrawer}>
            {t("written.historian.distillAction", "+ 发起提炼")}
          </Button>
        }
      />
    </div>
  ) : (
    <>
      <DetailBar
        className="written-detail-bar"
        title={snapshot.draft?.title || snapshot.topic || `${sourceKindLabel(snapshot.sourceKind)} · ${tierLabel(snapshot.targetTier)}`}
        subtitle={
          snapshot.workspaceId
            ? (workspaceNames[snapshot.workspaceId] || t("written.historian.unknownWorkspace", "未知工作区"))
            : t("written.historian.untitledJob", "未命名提炼任务")
        }
        onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
        backLabel={t("written.historian.jobsListTitle", "提炼任务")}
        meta={activeState ? <StatusBadge tone={activeState.tone}>{activeState.label}</StatusBadge> : undefined}
        actions={
          snapshot.state === "running" ? (
            <Button
              size="small"
              variant="danger"
              busy={cancellingId === snapshot.jobId}
              onClick={() => void handleCancelJob(snapshot.jobId)}
            >
              {t("written.historian.cancelJob", "取消任务")}
            </Button>
          ) : undefined
        }
      />
      <div className="written-historian-detail-scroll">
        <div className="written-historian-job-meta">
          <span className="sp-tag sp-tag--category" title={sourceKindLabel(snapshot.sourceKind)}>
            {sourceKindLabel(snapshot.sourceKind)}
          </span>
          <span className="sp-tag sp-tag--category" title={tierLabel(snapshot.targetTier)}>
            {tierLabel(snapshot.targetTier)}
          </span>
          {snapshot.workspaceId && (
            <span
              className="sp-tag sp-tag--category"
              title={snapshot.workspaceId}
            >
              {workspaceNames[snapshot.workspaceId] || t("written.historian.unknownWorkspace", "未知工作区")}
            </span>
          )}
          {snapshot.repoId && (
            <span className="sp-tag sp-tag--category" title={snapshot.repoId}>
              {t("written.historian.repoTag", "仓库知识")}
            </span>
          )}
        </div>

        {snapshot.state === "running" && (
          <div className="sp-historian-progress" role="status">
            <div className="sp-historian-progress-text">
              <StatusBadge tone="working">{t("written.historian.jobState.running", "提炼中")}</StatusBadge>
              <span>
                {snapshot.progress
                  ? `${snapshot.progress.phase === "extracting" ? t("written.historian.phase.extracting", "提取证据") : t("written.historian.phase.synthesizing", "汇总草稿")} (${snapshot.progress.batchIndex}/${snapshot.progress.batchCount})`
                  : t("written.historian.jobState.running", "提炼中")}
              </span>
            </div>
            <Button
              size="small"
              variant="quiet"
              busy={cancellingId === snapshot.jobId}
              onClick={() => void handleCancelJob(snapshot.jobId)}
            >
              {t("written.historian.cancelJob", "取消任务")}
            </Button>
          </div>
        )}

        {snapshot.state === "failed" && (
          <Notice tone="error" text={snapshot.error || t("written.historian.jobState.failed", "失败")} />
        )}

        {snapshot.state === "cancelled" && (
          <Notice tone="info" text={t("written.historian.cancelledJob", "已取消提炼任务。")} />
        )}

        {snapshot.state === "ready" && snapshot.draft && (
          <>
            <ConfigSectionCard
              title={t("written.historian.draftTargetCard", "落盘层级与文件名")}
              subtitle={t("written.historian.draftTargetSub", "确认目标知识层、相对路径（.md）与写入模式，保存前不会修改磁盘文件。")}
              dirty={targetMetaDirty}
            >
              {targetInvalid && (
                <Notice
                  tone="warn"
                  text={t("written.historian.targetInvalid", "原目标工作区或仓库已失效，请在下方重新选择落盘层级后再保存入库。")}
                />
              )}
              <div className="written-historian-field-grid">
                <Field fieldId={`${fieldId}-target`} label={t("written.historian.drawerTier", "预期落盘层级")}>
                  <Select
                    ariaLabel={t("written.historian.drawerTier", "预期落盘层级")}
                    options={targetSelectOptions}
                    value={selectedTarget ? selectedTarget.key : ""}
                    placeholder={t("written.historian.targetSelectPh", "请选择落盘层级…")}
                    onChange={(nextKey) => {
                      setSaveError("");
                      draftState.patchDraft({ targetKey: nextKey });
                    }}
                  />
                </Field>
                <Field
                  label="Markdown (.md)"
                  htmlFor={`${fieldId}-path`}
                  hint={selectedTarget ? `${selectedTarget.pathPrefix}/${relativePath.trim() || "..."}` : undefined}
                >
                  <input
                    id={`${fieldId}-path`}
                    className="sp-input sp-input--mono"
                    value={relativePath}
                    onChange={(e) => {
                      setSaveError("");
                      draftState.patchDraft({ relativePath: e.target.value });
                    }}
                  />
                </Field>
              </div>
              <PaperSegmented
                fullWidth
                size="small"
                overflow="wrap"
                ariaLabel={t("written.historian.draftTargetCard", "落盘层级与文件名")}
                options={writeModeOptions}
                value={writeMode}
                onChange={(nextMode) => {
                  setSaveError("");
                  draftState.patchDraft({ writeMode: nextMode });
                }}
              />
            </ConfigSectionCard>

            <ConfigSectionCard
              title={t("written.historian.draftBodyCard", "草稿审阅与微调")}
              subtitle={t("written.historian.draftBodySub", "可直接编辑 Markdown 正文与 frontmatter，确认后在底部点击「保存入库」落盘。")}
              dirty={bodyDirty}
            >
              <textarea
                className="sp-textarea written-historian-draft-editor"
                rows={16}
                value={draftContent}
                onChange={(e) => {
                  setSaveError("");
                  draftState.patchDraft({ draftContent: e.target.value });
                }}
              />
            </ConfigSectionCard>
          </>
        )}
      </div>
      {snapshot.state === "ready" && snapshot.draft && (
        <PageSaveBar
          mode="create"
          dirty={draftState.dirty}
          saving={savingDraft}
          canSave={canSaveDraft}
          dirtySections={dirtySections}
          validationIssues={draftValidationIssues}
          statusText={t("written.historian.draftPendingStatus", "草稿尚未入库，确认后点击「保存入库」写入知识库")}
          errorText={saveError || undefined}
          saveLabel={t("written.historian.saveDraft", "保存入库")}
          cancelLabel={t("written.historian.resetDraft", "还原草稿")}
          changeToken={draftState.changeToken}
          onSave={handleSaveDraft}
          onCancel={
            draftState.dirty
              ? () => {
                  setSaveError("");
                  draftState.reset();
                }
              : undefined
          }
        />
      )}
    </>
  );

  return (
    <div className="written-historian-tab-body">
      <ListDetailLayout
        className="written-historian-instrument"
        persistKey="written.historian.jobs"
        listTitle={t("written.historian.jobsListTitle", "提炼任务")}
        listCount={jobs.length}
        resizable
        splitShare={tier === "tablet" ? 40 : 32}
        mode={desktopMode}
        onModeChange={setDesktopMode}
        mobileView={mobileView}
        listActions={
          <>
            <Button size="small" variant="primary" onClick={onOpenDistillDrawer}>
              {t("written.historian.distillAction", "+ 发起提炼")}
            </Button>
            <Button size="small" variant="quiet" onClick={onRefreshJobs}>
              {t("written.action.refresh", "刷新")}
            </Button>
          </>
        }
        list={listPane}
        detailSwapKey={selectedJobId || "empty"}
        detail={detailPane}
      />

      <ConfirmDialog
        open={Boolean(pendingJobId)}
        title={t("written.historian.unsavedDraftTitle", "放弃未入库的草稿修改？")}
        text={t("written.historian.unsavedDraftText", "当前草稿存在未入库的手动修改，切换任务将丢失这些编辑。")}
        confirmLabel={t("written.historian.discardSwitch", "放弃并切换")}
        cancelLabel={t("written.historian.stayHere", "留在当前")}
        danger
        onCancel={() => setPendingJobId(null)}
        onConfirm={() => {
          if (pendingJobId) applySelectJob(pendingJobId);
        }}
      />
    </div>
  );
}
