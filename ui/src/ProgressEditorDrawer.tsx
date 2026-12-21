import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Field,
  LightDialog,
  Notice,
  Select,
  focusFormField,
  formatVortexError,
  usePaperToast,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  Icon,
  memberDisplayName,
  type GroupMember,
  type ProgressRecord,
  type ProgressStatus,
  type ProgressStepStatus,
} from "./types.js";

export const PROGRESS_MAX_TITLE_CHARS = 160;
export const PROGRESS_MAX_SUMMARY_CHARS = 400;
export const PROGRESS_MAX_STEP_TITLE_CHARS = 160;
export const PROGRESS_MAX_STEP_OWNER_CHARS = 64;
export const PROGRESS_MAX_STEP_NOTE_CHARS = 240;
export const PROGRESS_MAX_STEPS = 30;

export function unicodeCharLength(value: string): number {
  return Array.from(value).length;
}

/**
 * Mirrors backend `src/progress.ts` (`optionalDocName` + `isDocName` in `src/primitives.ts`):
 * accepts a single-level lowercase `.md` filename (optionally prefixed with `docs/`),
 * rejecting uppercase `.MD`, path separators, control chars, and `..`.
 */
export function normalizeProgressDocName(raw: string): string | null {
  const trimmed = raw.trim().replace(/^docs\//, "");
  if (!trimmed) return null;
  if (!trimmed.endsWith(".md") || /[\\/\p{Cc}]/u.test(trimmed) || trimmed.includes("..")) {
    return null;
  }
  return trimmed;
}

export function getProgressErrorFieldLabels(): Record<string, string> {
  return {
    "progress.title": t("written.progress.field.title", "进展标题"),
    title: t("written.progress.field.title", "进展标题"),
    "progress.status": t("written.progress.field.status", "总体状态"),
    status: t("written.progress.field.status", "总体状态"),
    "progress.summary": t("written.progress.field.summary", "一句话摘要"),
    summary: t("written.progress.field.summary", "一句话摘要"),
    "progress.steps": t("written.progress.field.steps", "执行步骤"),
    steps: t("written.progress.field.steps", "执行步骤"),
    "step.id": t("written.progress.field.stepId", "步骤编号"),
    "step.title": t("written.progress.field.stepTitle", "步骤标题"),
    "step.status": t("written.progress.field.stepStatus", "步骤状态"),
    "step.owner": t("written.progress.field.stepOwner", "步骤负责人"),
    "step.doc": t("written.progress.field.stepDoc", "关联文档"),
    "step.note": t("written.progress.field.stepNote", "步骤备注"),
  };
}

/**
 * Maps both top-level (`progress.title`) and indexed step paths (`progress.steps.0.doc`, `steps.2.title`)
 * to localized labels for `formatVortexError(..., { fieldLabels })` (#81).
 */
export function resolveProgressErrorFieldLabel(path: string): string | undefined {
  const labels = getProgressErrorFieldLabels();
  if (Object.hasOwn(labels, path)) return labels[path];
  const stepFieldMatch = /^(?:progress\.)?steps\.(\d+)\.(id|title|status|owner|doc|note)$/.exec(path);
  if (stepFieldMatch) {
    const n = Number.parseInt(stepFieldMatch[1], 10) + 1;
    const field = labels[`step.${stepFieldMatch[2]}`] ?? stepFieldMatch[2];
    return t("written.progress.field.stepIndexed", "第 {n} 项步骤 · {field}", { n, field });
  }
  const stepRowMatch = /^(?:progress\.)?steps\.(\d+)$/.exec(path);
  if (stepRowMatch) {
    const n = Number.parseInt(stepRowMatch[1], 10) + 1;
    return t("written.progress.field.stepN", "第 {n} 项步骤", { n });
  }
  return undefined;
}

export function validateProgressTitle(raw: string, required: boolean): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return required ? t("written.progress.err.titleRequired", "请填写项目进展标题。") : undefined;
  }
  if (/[\x00\r\n]/.test(trimmed)) {
    return t("written.progress.err.titleSingleLine", "项目进展标题须为单行文本。");
  }
  if (unicodeCharLength(trimmed) > PROGRESS_MAX_TITLE_CHARS) {
    return t("written.progress.err.titleTooLong", "项目进展标题不能超过 {max} 字。", {
      max: PROGRESS_MAX_TITLE_CHARS,
    });
  }
  return undefined;
}

export function validateProgressSummary(raw: string): string | undefined {
  if (raw.includes("\0")) {
    return t("written.progress.err.summaryInvalid", "摘要包含不支持的控制字符。");
  }
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (unicodeCharLength(normalized) > PROGRESS_MAX_SUMMARY_CHARS) {
    return t("written.progress.err.summaryTooLong", "一句话摘要不能超过 {max} 字。", {
      max: PROGRESS_MAX_SUMMARY_CHARS,
    });
  }
  return undefined;
}

export function validateProgressStepRow(
  row: { title: string; owner: string; doc: string; note: string },
  index: number,
  required: boolean,
): { titleErr?: string; ownerErr?: string; docErr?: string; noteErr?: string } {
  const n = index + 1;
  const trimmedTitle = row.title.trim();
  let titleErr: string | undefined;
  if (!trimmedTitle) {
    if (required) {
      titleErr = t("written.progress.err.stepTitleRequired", "第 {n} 项步骤缺少标题。", { n });
    }
  } else if (/[\x00\r\n]/.test(trimmedTitle)) {
    titleErr = t("written.progress.err.stepTitleSingleLine", "第 {n} 项步骤标题须为单行文本。", { n });
  } else if (unicodeCharLength(trimmedTitle) > PROGRESS_MAX_STEP_TITLE_CHARS) {
    titleErr = t("written.progress.err.stepTitleTooLong", "第 {n} 项步骤标题不能超过 {max} 字。", {
      n,
      max: PROGRESS_MAX_STEP_TITLE_CHARS,
    });
  }

  const trimmedOwner = row.owner.trim();
  let ownerErr: string | undefined;
  if (trimmedOwner) {
    if (/[\x00\r\n]/.test(trimmedOwner)) {
      ownerErr = t("written.progress.err.stepOwnerSingleLine", "第 {n} 项步骤负责人须为单行文本。", { n });
    } else if (unicodeCharLength(trimmedOwner) > PROGRESS_MAX_STEP_OWNER_CHARS) {
      ownerErr = t("written.progress.err.stepOwnerTooLong", "第 {n} 项步骤负责人不能超过 {max} 字。", {
        n,
        max: PROGRESS_MAX_STEP_OWNER_CHARS,
      });
    }
  }

  const trimmedDoc = row.doc.trim();
  let docErr: string | undefined;
  if (trimmedDoc && !normalizeProgressDocName(trimmedDoc)) {
    docErr = t(
      "written.progress.err.stepDocInvalid",
      "第 {n} 项步骤的文档名不合法（仅支持 docs/ 下的单层小写 .md 文件名）。",
      { n },
    );
  }

  const trimmedNote = row.note.trim();
  let noteErr: string | undefined;
  if (trimmedNote) {
    if (/[\x00\r\n]/.test(trimmedNote)) {
      noteErr = t("written.progress.err.stepNoteSingleLine", "第 {n} 项步骤备注须为单行文本。", { n });
    } else if (unicodeCharLength(trimmedNote) > PROGRESS_MAX_STEP_NOTE_CHARS) {
      noteErr = t("written.progress.err.stepNoteTooLong", "第 {n} 项步骤备注不能超过 {max} 字。", {
        n,
        max: PROGRESS_MAX_STEP_NOTE_CHARS,
      });
    }
  }

  return { titleErr, ownerErr, docErr, noteErr };
}

interface DraftStep {
  key: string;
  id?: string;
  title: string;
  status: ProgressStepStatus;
  owner: string;
  doc: string;
  note: string;
}

let nextStepKey = 1;

function toDraftSteps(progress: ProgressRecord | null): DraftStep[] {
  if (!progress) return [];
  return progress.steps.map((s) => ({
    key: `step-${nextStepKey++}`,
    id: s.id,
    title: s.title,
    status: s.status,
    owner: s.owner ?? "",
    doc: s.doc ?? "",
    note: s.note ?? "",
  }));
}

function serializeSteps(steps: DraftStep[]): string {
  return JSON.stringify(
    steps.map((s) => ({
      id: s.id ?? "",
      title: s.title.trim(),
      status: s.status,
      owner: s.owner.trim(),
      doc: s.doc.trim(),
      note: s.note.trim(),
    })),
  );
}

export interface ProgressEditorDrawerProps {
  open: boolean;
  progress: ProgressRecord | null;
  members?: GroupMember[];
  onClose: () => void;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
}

export function ProgressEditorDrawer({
  open,
  progress,
  members = [],
  onClose,
  onSave,
}: ProgressEditorDrawerProps) {
  const locale = useUiLocale();
  const { identities } = useWrittenIdentityContext();
  const toast = usePaperToast();
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState<ProgressStatus>("in_progress");
  const [summary, setSummary] = useState("");
  const [steps, setSteps] = useState<DraftStep[]>([]);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [remoteUpdated, setRemoteUpdated] = useState(false);

  const progressStatusOptions = useMemo(
    () => [
      { value: "in_progress", label: t("written.progress.status.inProgress", "进行中") },
      { value: "waiting", label: t("written.progress.status.waiting", "等待中") },
      { value: "blocked", label: t("written.progress.status.blocked", "阻塞") },
      { value: "paused", label: t("written.progress.status.paused", "已暂停") },
      { value: "completed", label: t("written.progress.status.completed", "已完成") },
    ],
    [locale],
  );

  const stepStatusOptions = useMemo(
    () => [
      { value: "queued", label: t("written.progress.stepStatus.queued", "排队中") },
      { value: "in_progress", label: t("written.progress.stepStatus.inProgress", "进行中") },
      { value: "done", label: t("written.progress.stepStatus.done", "已完成") },
      { value: "blocked", label: t("written.progress.stepStatus.blocked", "阻塞") },
    ],
    [locale],
  );

  const memberOwnerOptions = useMemo(() => {
    const names = members.map((m) => memberDisplayName(m, identities));
    const nameCounts = new Map<string, number>();
    for (const name of names) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    return [
      { value: "", label: t("written.progress.ownerUnassigned", "未指派负责人") },
      ...members.map((m, index) => {
        const name = names[index] || m.name;
        const role = m.role?.trim();
        const disambiguator = (nameCounts.get(name) ?? 0) > 1 && role ? ` · ${role}` : "";
        return {
          value: m.id,
          label: `${name}${disambiguator}${m.disabled ? ` · ${t("written.members.disabledBadge", "已停用")}` : ""}`,
        };
      }),
    ];
  }, [members, identities, locale]);

  const openedStampRef = useRef<string | null>(null);
  const initialRef = useRef<{
    exists: boolean;
    title: string;
    status: ProgressStatus;
    summary: string;
    stepsSig: string;
  }>({ exists: false, title: "", status: "in_progress", summary: "", stepsSig: "[]" });
  const genRef = useRef(0);

  const loadFromProgress = (rec: ProgressRecord | null) => {
    const nextSteps = toDraftSteps(rec);
    const nextTitle = rec?.title ?? "";
    const nextStatus: ProgressStatus = rec?.status ?? "in_progress";
    const nextSummary = rec?.summary ?? "";
    setTitle(nextTitle);
    setStatus(nextStatus);
    setSummary(nextSummary);
    setSteps(nextSteps);
    setSubmitAttempted(false);
    setRemoteUpdated(false);
    openedStampRef.current = rec?.updatedAt ?? null;
    initialRef.current = {
      exists: Boolean(rec),
      title: nextTitle,
      status: nextStatus,
      summary: nextSummary,
      stepsSig: serializeSteps(nextSteps),
    };
  };

  useEffect(() => {
    if (!open) {
      genRef.current++;
      setSaving(false);
      setSubmitAttempted(false);
      setRemoteUpdated(false);
      return;
    }
    loadFromProgress(progress);
    // Only reset form when drawer transitions open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const stamp = progress?.updatedAt ?? null;
    if (stamp !== openedStampRef.current) {
      setRemoteUpdated(true);
    }
  }, [open, progress?.updatedAt]);

  const updateStep = (key: string, patch: Partial<DraftStep>) => {
    setSteps((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    setSteps((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeStep = (key: string) => {
    setSteps((prev) => prev.filter((s) => s.key !== key));
  };

  const addStep = () => {
    if (steps.length >= PROGRESS_MAX_STEPS) return;
    setSteps((prev) => [
      ...prev,
      { key: `step-${nextStepKey++}`, title: "", status: "queued", owner: "", doc: "", note: "" },
    ]);
  };

  const titleCount = unicodeCharLength(title.trim());
  const summaryCount = unicodeCharLength(summary.replace(/\r\n?/g, "\n").trim());
  const titleError = validateProgressTitle(title, submitAttempted);
  const summaryError = validateProgressSummary(summary);
  const stepsLimitError =
    steps.length > PROGRESS_MAX_STEPS
      ? t("written.progress.err.tooManySteps", "执行步骤最多保留 {max} 项。", { max: PROGRESS_MAX_STEPS })
      : undefined;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSubmitAttempted(true);

    const submitTitleErr = validateProgressTitle(title, true);
    if (submitTitleErr) {
      toast.push({ tone: "error", text: submitTitleErr });
      focusFormField("prog-title");
      return;
    }

    const submitSummaryErr = validateProgressSummary(summary);
    if (submitSummaryErr) {
      toast.push({ tone: "error", text: submitSummaryErr });
      focusFormField("prog-summary");
      return;
    }

    if (steps.length > PROGRESS_MAX_STEPS) {
      toast.push({
        tone: "error",
        text: t("written.progress.err.tooManySteps", "执行步骤最多保留 {max} 项。", {
          max: PROGRESS_MAX_STEPS,
        }),
      });
      return;
    }

    const trimmedTitle = title.trim();
    const trimmedSummary = summary.replace(/\r\n?/g, "\n").trim();

    const parsedSteps: Array<Record<string, string>> = [];
    for (let i = 0; i < steps.length; i++) {
      const row = steps[i];
      const errs = validateProgressStepRow(row, i, true);
      if (errs.titleErr) {
        toast.push({ tone: "error", text: errs.titleErr });
        focusFormField(`prog-step-title-${row.key}`);
        return;
      }
      if (errs.ownerErr) {
        toast.push({ tone: "error", text: errs.ownerErr });
        focusFormField(`prog-step-owner-${row.key}`);
        return;
      }
      if (errs.docErr) {
        toast.push({ tone: "error", text: errs.docErr });
        focusFormField(`prog-step-doc-${row.key}`);
        return;
      }
      if (errs.noteErr) {
        toast.push({ tone: "error", text: errs.noteErr });
        focusFormField(`prog-step-note-${row.key}`);
        return;
      }
      const docRaw = row.doc.trim();
      const safeDoc = docRaw ? normalizeProgressDocName(docRaw) ?? undefined : undefined;
      const out: Record<string, string> = { title: row.title.trim(), status: row.status };
      if (row.id) out.id = row.id;
      if (row.owner.trim()) out.owner = row.owner.trim();
      if (safeDoc) out.doc = safeDoc;
      if (row.note.trim()) out.note = row.note.trim();
      parsedSteps.push(out);
    }

    const init = initialRef.current;
    const patch: Record<string, unknown> = {};
    if (!init.exists) {
      patch.title = trimmedTitle;
      patch.status = status;
      if (trimmedSummary) patch.summary = trimmedSummary;
      if (parsedSteps.length > 0) patch.steps = parsedSteps;
    } else {
      if (trimmedTitle !== init.title) patch.title = trimmedTitle;
      if (status !== init.status) patch.status = status;
      if (trimmedSummary !== init.summary) patch.summary = trimmedSummary;
      if (serializeSteps(steps) !== init.stepsSig) patch.steps = parsedSteps;
      if (Object.keys(patch).length === 0) {
        onClose();
        return;
      }
    }

    const reqId = ++genRef.current;
    setSaving(true);
    try {
      await onSave(patch);
      if (reqId !== genRef.current) return;
      onClose();
    } catch (err) {
      if (reqId !== genRef.current) return;
      toast.push({
        tone: "error",
        text: formatVortexError(err, undefined, { fieldLabels: resolveProgressErrorFieldLabel }),
      });
    } finally {
      if (reqId === genRef.current) setSaving(false);
    }
  };

  return (
    <LightDialog
      open={open}
      size="md"
      busy={saving}
      onClose={onClose}
      eyebrow={t("written.progress.eyebrow", "项目组实时进展 · .hikoo/progress.json")}
      title={progress ? t("written.progress.editTitle", "编辑实时进展") : t("written.progress.createTitle", "记录项目实时进展")}
    >
      <div className="written-drawer-form">
        {remoteUpdated && (
          <Notice
            tone="warn"
            text={t(
              "written.progress.remoteUpdated",
              "进展已在后台更新，可重新加载最新内容，或继续保存你修改过的字段。",
            )}
            actions={
              <Button size="small" onClick={() => loadFromProgress(progress)}>
                {t("written.progress.reload", "重新加载")}
              </Button>
            }
          />
        )}
        <form className="sp-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <div className="sp-form-row written-progress-head-row">
            <Field
              label={t("written.progress.titleLabel", "当前主题 / 目标（{count}/{max}）", {
                count: titleCount,
                max: PROGRESS_MAX_TITLE_CHARS,
              })}
              required
              htmlFor="prog-title"
              reserveMessageSlot
              error={titleError}
            >
              <input
                id="prog-title"
                data-drawer-autofocus=""
                className="sp-input"
                aria-invalid={titleError ? "true" : undefined}
                value={title}
                placeholder={t("written.progress.titlePh", "例如：Q3 发布前资料核对与验收")}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>

            <Field label={t("written.progress.statusLabel", "总体状态")} required htmlFor="prog-status" reserveMessageSlot>
              <Select
                id="prog-status"
                options={progressStatusOptions}
                value={status}
                onChange={(val) => setStatus(val as ProgressStatus)}
              />
            </Field>
          </div>

          <Field
            label={t("written.progress.summaryLabel", "一句话摘要（选填，留空即清除 · {count}/{max}）", {
              count: summaryCount,
              max: PROGRESS_MAX_SUMMARY_CHARS,
            })}
            htmlFor="prog-summary"
            reserveMessageSlot={Boolean(summaryError)}
            error={summaryError}
          >
            <textarea
              id="prog-summary"
              className="sp-textarea written-progress-summary-input"
              rows={2}
              aria-invalid={summaryError ? "true" : undefined}
              value={summary}
              placeholder={t("written.progress.summaryPh", "概述当前进度、风险或待决事项")}
              onChange={(e) => setSummary(e.target.value)}
            />
          </Field>

          <div className="sp-field">
            <span className="sp-field-label">
              {t("written.progress.stepsLabel", "执行步骤（{count}/{max}）", {
                count: steps.length,
                max: PROGRESS_MAX_STEPS,
              })}
            </span>
            {stepsLimitError && (
              <div className="sp-field-slot" role="alert">
                <span className="sp-field-error">{stepsLimitError}</span>
              </div>
            )}
            <div className="written-progress-steps-editor">
              {steps.map((step, index) => {
                const errs = validateProgressStepRow(step, index, submitAttempted);
                const stepErr = errs.titleErr ?? errs.ownerErr ?? errs.docErr ?? errs.noteErr;
                const stepTitleCount = unicodeCharLength(step.title.trim());
                const stepNoteCount = unicodeCharLength(step.note.trim());
                return (
                <div key={step.key} className="written-progress-step-edit">
                  <div className="written-progress-step-edit-row">
                    <input
                      id={`prog-step-title-${step.key}`}
                      className="sp-input"
                      aria-invalid={errs.titleErr ? "true" : undefined}
                      value={step.title}
                      placeholder={t("written.progress.stepTitlePh", "步骤 {n} 标题（≤{max} 字）", {
                        n: index + 1,
                        max: PROGRESS_MAX_STEP_TITLE_CHARS,
                      })}
                      aria-label={t("written.progress.stepTitleAria", "步骤 {n} 标题（{count}/{max}）", {
                        n: index + 1,
                        count: stepTitleCount,
                        max: PROGRESS_MAX_STEP_TITLE_CHARS,
                      })}
                      onChange={(e) => updateStep(step.key, { title: e.target.value })}
                    />
                    <Select
                      options={stepStatusOptions}
                      value={step.status}
                      ariaLabel={t("written.progress.stepStatusAria", "步骤 {n} 状态", { n: index + 1 })}
                      onChange={(val) => updateStep(step.key, { status: val as ProgressStepStatus })}
                    />
                    <div className="written-progress-step-controls">
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={index === 0}
                        title={t("written.action.moveUp", "上移")}
                        onClick={() => moveStep(index, -1)}
                      >
                        ↑
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={index === steps.length - 1}
                        title={t("written.action.moveDown", "下移")}
                        onClick={() => moveStep(index, 1)}
                      >
                        ↓
                      </Button>
                      <Button
                        size="small"
                        variant="danger"
                        title={t("written.progress.deleteStep", "删除步骤")}
                        onClick={() => removeStep(step.key)}
                      >
                        {t("written.action.delete", "删除")}
                      </Button>
                    </div>
                  </div>
                  <div className="written-progress-step-edit-meta">
                    {members.length > 0 ? (
                      <Select
                        id={`prog-step-owner-${step.key}`}
                        options={
                          step.owner && !memberOwnerOptions.some((o) => o.value === step.owner)
                            ? [
                                ...memberOwnerOptions,
                                {
                                  value: step.owner,
                                  label: t("written.progress.ownerLegacy", "{owner}（原记录）", {
                                    owner: step.owner,
                                  }),
                                },
                              ]
                            : memberOwnerOptions
                        }
                        value={step.owner}
                        ariaLabel={t("written.progress.stepOwnerAria", "步骤 {n} 负责人", { n: index + 1 })}
                        onChange={(val) => updateStep(step.key, { owner: val })}
                      />
                    ) : (
                      <input
                        id={`prog-step-owner-${step.key}`}
                        className="sp-input"
                        aria-invalid={errs.ownerErr ? "true" : undefined}
                        value={step.owner}
                        placeholder={t("written.progress.stepOwnerPh", "负责人（选填，≤{max} 字）", {
                          max: PROGRESS_MAX_STEP_OWNER_CHARS,
                        })}
                        onChange={(e) => updateStep(step.key, { owner: e.target.value })}
                      />
                    )}
                    <input
                      id={`prog-step-doc-${step.key}`}
                      className="sp-input"
                      aria-invalid={errs.docErr ? "true" : undefined}
                      value={step.doc}
                      placeholder={t("written.progress.stepDocPh", "关联 docs/ 文件名（选填）")}
                      onChange={(e) => updateStep(step.key, { doc: e.target.value })}
                    />
                    <input
                      id={`prog-step-note-${step.key}`}
                      className="sp-input"
                      aria-invalid={errs.noteErr ? "true" : undefined}
                      value={step.note}
                      placeholder={t("written.progress.stepNotePh", "简短备注（选填，≤{max} 字）", {
                        max: PROGRESS_MAX_STEP_NOTE_CHARS,
                      })}
                      aria-label={t("written.progress.stepNoteAria", "步骤 {n} 备注（{count}/{max}）", {
                        n: index + 1,
                        count: stepNoteCount,
                        max: PROGRESS_MAX_STEP_NOTE_CHARS,
                      })}
                      onChange={(e) => updateStep(step.key, { note: e.target.value })}
                    />
                  </div>
                  <div className="sp-field-slot" role={stepErr ? "alert" : undefined}>
                    {stepErr ? <span className="sp-field-error">{stepErr}</span> : null}
                  </div>
                </div>
                );
              })}
            </div>
            <div className="written-progress-steps-add">
              <Button
                size="small"
                disabled={steps.length >= PROGRESS_MAX_STEPS}
                title={
                  steps.length >= PROGRESS_MAX_STEPS
                    ? t("written.progress.err.tooManySteps", "执行步骤最多保留 {max} 项。", {
                        max: PROGRESS_MAX_STEPS,
                      })
                    : undefined
                }
                onClick={addStep}
              >
                <Icon name="plus" />
                <span>{t("written.progress.addStep", "添加步骤")}</span>
              </Button>
            </div>
          </div>

          <div className="sp-form-actions written-sticky-actions">
            <Button size="small" disabled={saving} onClick={onClose}>
              {t("written.action.cancel", "取消")}
            </Button>
            <Button size="small" variant="primary" type="submit" busy={saving}>
              {t("written.progress.save", "保存进展")}
            </Button>
          </div>
        </form>
      </div>
    </LightDialog>
  );
}
