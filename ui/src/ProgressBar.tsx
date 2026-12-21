import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Button,
  ConfirmDialog,
  CountUpMetric,
  Notice,
  PaperTooltip,
  PopoverPortal,
  Select,
  StatusBadge,
  dialogStack,
  useAnchoredPopover,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { normalizeDocName } from "./doc-refs.js";
import { t } from "./i18n.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  formatRelativeTime,
  Icon,
  memberDisplayName,
  statusLabel,
  statusTone,
  type GroupMember,
  type MemberStatusItem,
  type ProgressRecord,
  type ProgressStatus,
  type ProgressStep,
  type ProgressStepStatus,
} from "./types.js";
import { useFloatingPanel } from "./useFloatingPanel.js";

function getProgressStatusMeta(status: ProgressStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case "in_progress":
      return { label: t("written.progress.status.in_progress", "进行中"), tone: "working" };
    case "waiting":
      return { label: t("written.progress.status.waiting", "等待中"), tone: "waiting" };
    case "blocked":
      return { label: t("written.progress.status.blocked", "阻塞"), tone: "error" };
    case "paused":
      return { label: t("written.progress.status.paused", "已暂停"), tone: "idle" };
    case "completed":
      return { label: t("written.progress.status.completed", "已完成"), tone: "ok" };
    default:
      return { label: status, tone: "idle" };
  }
}

function getStepStatusOptions(): { value: ProgressStepStatus; label: string }[] {
  return [
    { value: "queued", label: t("written.progress.step.queued", "排队中") },
    { value: "in_progress", label: t("written.progress.step.in_progress", "进行中") },
    { value: "blocked", label: t("written.progress.step.blocked", "阻塞") },
    { value: "done", label: t("written.progress.step.done", "已完成") },
  ];
}

const DONE_CHECK_SVG = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.5 8.2 6.6 11.2 12.5 4.8" />
  </svg>
);

const CHEVRON_SVG = (open: boolean, className: string) => (
  <svg
    className={className}
    data-open={open ? "true" : "false"}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M6 3.5 10.5 8 6 12.5" />
  </svg>
);

function summarizeSteps(steps: ProgressStep[]): {
  done: number;
  total: number;
  highlight: { cls: string; text: string } | null;
} {
  const total = steps.length;
  const done = steps.filter((s) => s.status === "done").length;
  const blocked = steps.find((s) => s.status === "blocked");
  if (blocked) {
    return {
      done,
      total,
      highlight: {
        cls: "is-blocked",
        text: t("written.progress.highlightBlocked", "阻塞：{title}", { title: blocked.title }),
      },
    };
  }
  const active = steps.find((s) => s.status === "in_progress");
  if (active) {
    return {
      done,
      total,
      highlight: {
        cls: "is-active",
        text: t("written.progress.highlightActive", "进行中：{title}", { title: active.title }),
      },
    };
  }
  const next = steps.find((s) => s.status === "queued");
  if (next) {
    return {
      done,
      total,
      highlight: {
        cls: "is-next",
        text: t("written.progress.highlightNext", "下一步：{title}", { title: next.title }),
      },
    };
  }
  return { done, total, highlight: null };
}

function needsStartState(state: string | undefined): boolean {
  return !state || state === "stopped" || state === "exited" || state === "error";
}

export interface ProgressBarProps {
  workspaceId: string;
  progress: ProgressRecord | null;
  error: string | null;
  members: readonly GroupMember[];
  statuses: ReadonlyMap<string, MemberStatusItem>;
  memberNames: ReadonlyMap<string, string>;
  focusFilter: { query: string; seq: number } | null;
  onClearFocusFilter: () => void;
  onOpenEditor: () => void;
  onOpenAssignTask: () => void;
  onReassignStep: (stepId: string, owner: string) => Promise<void>;
  onSetStepStatus: (stepId: string, status: ProgressStepStatus) => Promise<void>;
  onRequestStartStep: (step: ProgressStep) => void;
  onReload: () => void;
  onClear: () => Promise<void>;
  onOpenDoc: (docName: string) => void;
  /** Close floating panel when opening a doc in overlay drawer mode (compact/mobile). */
  closeOnOpenDoc?: boolean;
}

export function ProgressBar({
  workspaceId,
  progress,
  error,
  members,
  statuses,
  memberNames,
  focusFilter,
  onClearFocusFilter,
  onOpenEditor,
  onOpenAssignTask,
  onReassignStep,
  onSetStepStatus,
  onRequestStartStep,
  onReload,
  onClear,
  onOpenDoc,
  closeOnOpenDoc = false,
}: ProgressBarProps) {
  const { identities } = useWrittenIdentityContext();
  const [open, setOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null);
  const [interveneStepId, setInterveneStepId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [reassigningId, setReassigningId] = useState<string | null>(null);
  const [reassignOwner, setReassignOwner] = useState("");
  const [busyStepKey, setBusyStepKey] = useState<string | null>(null);

  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const keyboardOpenRef = useRef(false);

  const enabledMembers = useMemo(() => members.filter((m) => m.disabled !== true), [members]);
  const enabledMemberOptions = useMemo(() => {
    const names = enabledMembers.map((m) => memberDisplayName(m, identities));
    const nameCounts = new Map<string, number>();
    for (const name of names) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    return enabledMembers.map((m, index) => {
      const name = names[index] || m.name;
      const role = m.role?.trim();
      const disambiguator = (nameCounts.get(name) ?? 0) > 1 && role ? ` · ${role}` : "";
      return { value: m.id, label: `${name}${disambiguator}` };
    });
  }, [enabledMembers, identities]);
  const enabledMemberMap = useMemo(() => new Map(enabledMembers.map((m) => [m.id, m])), [enabledMembers]);

  useEffect(() => {
    setOpen(false);
    setZoomed(false);
    setExpandedStepId(null);
    setInterveneStepId(null);
    setMenuOpen(false);
    setConfirmClear(false);
    setClearing(false);
    setReassigningId(null);
    setBusyStepKey(null);
  }, [workspaceId]);

  useEffect(() => {
    if (!focusFilter) return;
    setOpen(true);
  }, [focusFilter]);

  useEffect(() => {
    if (!open) return;
    const closeIfModalOpened = () => {
      if (dialogStack.topLayer()) {
        setMenuOpen(false);
        setOpen(false);
        setZoomed(false);
      }
    };
    closeIfModalOpened();
    return dialogStack.subscribe(closeIfModalOpened);
  }, [open]);

  const closeOpsMenu = (restore: boolean) => {
    setMenuOpen(false);
    if (restore) menuAnchorRef.current?.focus();
  };

  const { anchorRef: menuAnchorRef, popoverRef: menuPopoverRef } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >(menuOpen, closeOpsMenu, { align: "end", offset: 6, matchWidth: false });

  useEffect(() => {
    if (!menuOpen) return;
    const raf = window.requestAnimationFrame(() => {
      const first = menuPopoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      first?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [menuOpen, menuPopoverRef]);

  const closePanel = (restoreFocus: boolean) => {
    setMenuOpen(false);
    setOpen(false);
    setZoomed(false);
    setExpandedStepId(null);
    setInterveneStepId(null);
    setReassigningId(null);
    if (restoreFocus) toggleBtnRef.current?.focus();
  };

  const { anchorRef: hostAnchorRef, popoverRef: panelPopoverRef } = useFloatingPanel<
    HTMLDivElement,
    HTMLDivElement
  >({
    open: open && Boolean(progress),
    onClose: closePanel,
    align: "start",
    offset: 6,
    matchExactWidth: !zoomed,
    centered: zoomed,
    suspended: menuOpen || confirmClear,
    focusOnOpenRef: keyboardOpenRef,
  });

  const matchedMember = useMemo(() => {
    const q = focusFilter?.query.trim().toLowerCase();
    if (!q) return null;
    return members.find((m) => m.id.toLowerCase() === q || m.name.toLowerCase().includes(q)) ?? null;
  }, [focusFilter, members]);

  const stepMatchesFocus = (step: ProgressStep): boolean => {
    const q = focusFilter?.query.trim().toLowerCase();
    if (!q) return false;
    const ownerName = step.owner ? (memberNames.get(step.owner) ?? step.owner).toLowerCase() : "";
    return (
      step.id.toLowerCase().includes(q)
      || step.title.toLowerCase().includes(q)
      || (step.owner ? step.owner.toLowerCase().includes(q) : false)
      || ownerName.includes(q)
    );
  };

  const handleOpsMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      menuAnchorRef.current?.focus();
      setMenuOpen(false);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      menuPopoverRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (!items.length) return;
    event.preventDefault();
    const cur = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") items[0]?.focus();
    else if (event.key === "End") items[items.length - 1]?.focus();
    else if (event.key === "ArrowDown") items[(cur + 1 + items.length) % items.length]?.focus();
    else if (event.key === "ArrowUp") items[(cur - 1 + items.length) % items.length]?.focus();
  };

  if (!progress && !error && !focusFilter) return null;

  const resolveActor = (actor: string) => {
    if (actor === "user") return "用户";
    if (actor === "secretary") return "秘书";
    return memberNames.get(actor) ?? actor;
  };

  if (error) {
    return (
      <div className="written-progress-host">
        <Notice
          tone="error"
          title="进展文件读取失败"
          text={error}
          actions={
            <>
              <Button size="small" onClick={onReload}>重试</Button>
              <Button size="small" variant="primary" onClick={onOpenEditor}>重新编辑</Button>
            </>
          }
        />
      </div>
    );
  }

  if (!progress && focusFilter) {
    const mState = matchedMember ? (statuses.get(matchedMember.id)?.status.state ?? "stopped") : null;
    return (
      <div className="written-progress-host">
        <div className="written-progress-focus-bar">
          <span className="written-progress-focus-text">
            当前项目组尚未建立进展记录
            {matchedMember && mState && (
              <>
                {" · "}成员「{matchedMember.name}」：
                <StatusBadge tone={statusTone(mState)}>{statusLabel(mState)}</StatusBadge>
              </>
            )}
          </span>
          <div className="written-progress-actions">
            <Button size="small" variant="primary" onClick={onOpenAssignTask}>
              <Icon name="plus" />
              <span>交办任务</span>
            </Button>
            <Button size="small" variant="quiet" onClick={onClearFocusFilter}>关闭</Button>
          </div>
        </div>
      </div>
    );
  }

  if (!progress) return null;

  const statusMeta = getProgressStatusMeta(progress.status);
  const summaryStats = summarizeSteps(progress.steps);
  const completionPct =
    summaryStats.total > 0
      ? Math.min(100, Math.max(0, Math.round((summaryStats.done / summaryStats.total) * 100)))
      : 0;
  const updatedLabel = formatRelativeTime(progress.updatedAt);
  const focusQuery = focusFilter?.query.trim() ?? "";
  const focusMatchCount = focusQuery ? progress.steps.filter(stepMatchesFocus).length : 0;
  const matchedMemberState = matchedMember ? (statuses.get(matchedMember.id)?.status.state ?? "stopped") : null;
  const hasBlockedStep = progress.steps.some((s) => s.status === "blocked");
  const meterToneClass =
    progress.status === "blocked" || hasBlockedStep
      ? " is-blocked"
      : summaryStats.total > 0 && summaryStats.done === summaryStats.total
        ? " is-done"
        : "";

  const toggleStepRow = (stepId: string) => {
    setExpandedStepId((cur) => {
      if (cur === stepId) {
        setInterveneStepId((prev) => (prev === stepId ? null : prev));
        setReassigningId((prev) => (prev === stepId ? null : prev));
        return null;
      }
      return stepId;
    });
  };

  return (
    <div ref={hostAnchorRef} className="written-progress-host">
      <button
        ref={toggleBtnRef}
        type="button"
        className="written-progress-bar"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(event) => {
          if (open) {
            closePanel(false);
          } else {
            keyboardOpenRef.current = event.detail === 0;
            setMenuOpen(false);
            setOpen(true);
          }
        }}
      >
        {CHEVRON_SVG(open, "sp-fold-chevron")}
        <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
        <span className="written-progress-title" title={progress.title}>
          {progress.title}
        </span>
        {summaryStats.total > 0 && (
          <span className="written-progress-overview">
            <span className="written-progress-count">
              <CountUpMetric value={summaryStats.done} />/<CountUpMetric value={summaryStats.total} />
            </span>
            {summaryStats.highlight && (
              <span
                className={`written-progress-chip ${summaryStats.highlight.cls}`}
                title={summaryStats.highlight.text}
              >
                {summaryStats.highlight.text}
              </span>
            )}
          </span>
        )}
        {updatedLabel && (
          <span className="written-progress-updated" title={progress.updatedAt}>
            {updatedLabel}
          </span>
        )}
      </button>

      {open && (
        <PopoverPortal>
          <div
            ref={panelPopoverRef}
            className={`written-floating-panel written-prog-popover${zoomed ? " is-zoomed" : ""}`}
            role="dialog"
            aria-modal="false"
            aria-label={`${progress.title} · 实时进展`}
          >
            <div className="written-prog-pop-head">
              <div className="written-prog-pop-title-row">
                <div className="written-prog-pop-title-main">
                  <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                  <h3 className="written-prog-pop-title">{progress.title}</h3>
                </div>
                <div className="written-prog-pop-tools">
                  <PaperTooltip label={zoomed ? "还原浮窗尺寸" : "放大纵览进展"}>
                    <Button
                      size="small"
                      variant="quiet"
                      iconOnly
                      className="written-prog-icon-btn"
                      aria-label={zoomed ? "还原浮窗尺寸" : "放大纵览进展"}
                      onClick={() => {
                        setMenuOpen(false);
                        setZoomed((v) => !v);
                      }}
                    >
                      <Icon name={zoomed ? "minimize" : "maximize"} />
                    </Button>
                  </PaperTooltip>
                  <PaperTooltip label={menuOpen ? "" : "更多进展操作"}>
                    <button
                      ref={menuAnchorRef}
                      type="button"
                      className="sp-button sp-button--quiet sp-button--small sp-button--icon written-prog-icon-btn"
                      aria-label="更多进展操作"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={() => setMenuOpen((v) => !v)}
                    >
                      <Icon name="more" />
                    </button>
                  </PaperTooltip>
                </div>
              </div>

              <div className="written-prog-meter-row">
                <div
                  className="written-prog-meter-track"
                  role="progressbar"
                  aria-valuenow={completionPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label="任务完成进度"
                >
                  <div
                    className={`written-prog-meter-fill${meterToneClass}`}
                    style={{ width: `${completionPct}%` }}
                  />
                </div>
                <span className="written-prog-meter-label">
                  {summaryStats.total > 0 ? `${summaryStats.done}/${summaryStats.total} · ${completionPct}%` : "暂无步骤"}
                </span>
                <span className="written-prog-meta-byline" title={progress.updatedAt}>
                  由 {resolveActor(progress.updatedBy)} 更新{updatedLabel ? ` · ${updatedLabel}` : ""}
                </span>
              </div>
            </div>

            <div className="written-prog-pop-body paper-scroll-body" data-floating-focus="">
              {progress.summary && <p className="written-prog-summary">{progress.summary}</p>}
              {focusFilter && (
                <div className="written-progress-focus-bar">
                  <span className="written-progress-focus-text">
                    {focusQuery
                      ? `状态查看「${focusQuery}」：匹配 ${focusMatchCount} 项任务`
                      : `当前状态概览：已完成 ${summaryStats.done}/${summaryStats.total}`}
                    {matchedMember && matchedMemberState && (
                      <>
                        {" · "}成员「{matchedMember.name}」
                        <StatusBadge tone={statusTone(matchedMemberState)}>{statusLabel(matchedMemberState)}</StatusBadge>
                      </>
                    )}
                  </span>
                  <Button size="small" variant="quiet" onClick={onClearFocusFilter}>
                    清除查看
                  </Button>
                </div>
              )}

              {progress.steps.length === 0 ? (
                <p className="written-prog-empty">还没有记录具体步骤，团队同步进展后将自动显示在此。</p>
              ) : (
                <ol className="written-prog-timeline">
                  {progress.steps.map((step) => {
                    const safeDoc = step.doc ? normalizeDocName(step.doc) : null;
                    const ownerMember = step.owner ? enabledMemberMap.get(step.owner) : undefined;
                    const ownerState = ownerMember ? statuses.get(ownerMember.id)?.status.state : undefined;
                    const canStartOwner = Boolean(ownerMember && step.status !== "done" && needsStartState(ownerState));
                    const highlighted = Boolean(focusQuery && stepMatchesFocus(step));
                    const isStepOpen = expandedStepId === step.id;
                    const showIntervene = isStepOpen && interveneStepId === step.id;
                    const isReassigning = showIntervene && reassigningId === step.id;
                    const statusBusy = busyStepKey === `status:${step.id}`;
                    const reassignBusy = busyStepKey === `reassign:${step.id}`;

                    return (
                      <li
                        key={step.id}
                        className={`written-prog-step is-${step.status}${highlighted ? " is-highlighted" : ""}`}
                        data-step-id={step.id}
                      >
                        <span className={`written-prog-node is-${step.status}`} aria-hidden="true">
                          {step.status === "done" ? DONE_CHECK_SVG : step.status === "blocked" ? "!" : null}
                        </span>

                        <div className="written-prog-step-col">
                          <div className="written-prog-step-row">
                            <button
                              type="button"
                              className="written-prog-step-trigger"
                              aria-expanded={isStepOpen}
                              onClick={() => toggleStepRow(step.id)}
                            >
                              <span className="written-prog-step-id">#{step.id}</span>
                              <span className="written-prog-step-title">{step.title}</span>
                              <span className="written-prog-step-tail">
                                {step.owner && (
                                  <span
                                    className="written-prog-step-owner"
                                    title={
                                      ownerMember && ownerState
                                        ? `${resolveActor(step.owner)} · ${statusLabel(ownerState)}`
                                        : resolveActor(step.owner)
                                    }
                                  >
                                    {resolveActor(step.owner)}
                                  </span>
                                )}
                                {CHEVRON_SVG(isStepOpen, "written-prog-step-chev")}
                              </span>
                            </button>

                            {safeDoc && (
                              <button
                                type="button"
                                className="written-doc-chip"
                                title={`在右侧栏阅读 docs/${safeDoc}`}
                                onClick={() => {
                                  if (closeOnOpenDoc) closePanel(false);
                                  onOpenDoc(safeDoc);
                                }}
                              >
                                <span className="written-doc-chip-icon">
                                  <Icon name="doc" />
                                </span>
                                <span className="written-doc-chip-label">{safeDoc}</span>
                              </button>
                            )}
                          </div>

                          {isStepOpen && (
                            <div className="written-prog-step-detail">
                              <p className={`written-prog-step-note sp-selectable${step.note ? "" : " is-empty"}`}>
                                {step.note || "暂无备注说明"}
                              </p>
                              <div className="written-prog-step-detail-foot">
                                <button
                                  type="button"
                                  className="written-prog-intervene-btn"
                                  aria-expanded={showIntervene}
                                  onClick={() => {
                                    setInterveneStepId((cur) => {
                                      const next = cur === step.id ? null : step.id;
                                      if (next !== step.id) setReassigningId(null);
                                      return next;
                                    });
                                  }}
                                >
                                  <span>{showIntervene ? "收起手动干预 ▴" : "手动干预 ▾"}</span>
                                </button>
                              </div>

                              {showIntervene && (
                                <div className="written-prog-intervene-panel">
                                  <Select
                                    ariaLabel={`${t("written.progress.changeStepStatusAria", "修改任务 {title} 状态", { title: step.title })}`}
                                    size="small"
                                    className="written-step-status-select"
                                    options={getStepStatusOptions()}
                                    value={step.status}
                                    disabled={statusBusy || reassignBusy}
                                    onChange={(val) => {
                                      const nextStatus = val as ProgressStepStatus;
                                      if (!nextStatus || nextStatus === step.status) return;
                                      setBusyStepKey(`status:${step.id}`);
                                      void onSetStepStatus(step.id, nextStatus).finally(() => setBusyStepKey(null));
                                    }}
                                  />

                                  {enabledMembers.length > 0 && !isReassigning && (
                                    <Button
                                      size="small"
                                      variant="quiet"
                                      disabled={statusBusy || reassignBusy}
                                      onClick={() => {
                                        setReassigningId(step.id);
                                        setReassignOwner(ownerMember?.id ?? enabledMembers[0]?.id ?? "");
                                      }}
                                    >
                                      改派负责人
                                    </Button>
                                  )}

                                  {canStartOwner && !isReassigning && (
                                    <Button
                                      size="small"
                                      variant="default"
                                      disabled={statusBusy || reassignBusy}
                                      onClick={() => onRequestStartStep(step)}
                                    >
                                      启动成员
                                    </Button>
                                  )}

                                  {isReassigning && (
                                    <div className="written-step-reassign-inline">
                                      <Select
                                        ariaLabel={`${t("written.progress.reassignStepAria", "改派任务 {title} 负责人", { title: step.title })}`}
                                        size="small"
                                        className="written-step-status-select"
                                        options={enabledMemberOptions}
                                        value={reassignOwner}
                                        disabled={reassignBusy}
                                        onChange={(val) => {
                                          if (val) setReassignOwner(val);
                                        }}
                                      />
                                      <Button
                                        size="small"
                                        variant="primary"
                                        busy={reassignBusy}
                                        disabled={!reassignOwner}
                                        onClick={() => {
                                          if (!reassignOwner) return;
                                          setBusyStepKey(`reassign:${step.id}`);
                                          void onReassignStep(step.id, reassignOwner)
                                            .then(() => setReassigningId(null))
                                            .finally(() => setBusyStepKey(null));
                                        }}
                                      >
                                        确认改派
                                      </Button>
                                      <Button
                                        size="small"
                                        variant="quiet"
                                        disabled={reassignBusy}
                                        onClick={() => setReassigningId(null)}
                                      >
                                        取消
                                      </Button>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </div>
        </PopoverPortal>
      )}

      {menuOpen && (
        <PopoverPortal>
          <div
            ref={menuPopoverRef}
            className="paper-popover written-prog-ops-menu"
            role="menu"
            aria-label="进展更多操作"
            onKeyDown={handleOpsMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              className="written-prog-ops-item"
              onClick={() => {
                setMenuOpen(false);
                setOpen(false);
                onOpenAssignTask();
              }}
            >
              <Icon name="plus" />
              <span>交办任务</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="written-prog-ops-item"
              onClick={() => {
                setMenuOpen(false);
                setOpen(false);
                onOpenEditor();
              }}
            >
              <Icon name="edit" />
              <span>编辑进展</span>
            </button>
            <div className="written-prog-ops-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="written-prog-ops-item is-danger"
              onClick={() => {
                setMenuOpen(false);
                setConfirmClear(true);
              }}
            >
              <Icon name="trash" />
              <span>清空进展</span>
            </button>
          </div>
        </PopoverPortal>
      )}

      <ConfirmDialog
        open={confirmClear}
        title="清空项目组实时进展"
        text="将删除当前工作区的 .hikoo/progress.json，不会影响聊天记录或文档。确认清空？"
        confirmLabel="确认清空"
        danger
        busy={clearing}
        onCancel={() => {
          if (!clearing) {
            setConfirmClear(false);
            menuAnchorRef.current?.focus();
          }
        }}
        onConfirm={() => {
          setClearing(true);
          void onClear().finally(() => {
            setClearing(false);
            setConfirmClear(false);
            closePanel(true);
          });
        }}
      />
    </div>
  );
}
