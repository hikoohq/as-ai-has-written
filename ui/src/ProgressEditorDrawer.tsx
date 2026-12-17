import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Field, LightDialog, Notice, Select, focusFormField, formatVortexError, usePaperToast } from "@hikoo-core/ai-weaver-ui/react";
import { normalizeDocName } from "./doc-refs.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  Icon,
  memberDisplayName,
  type GroupMember,
  type ProgressRecord,
  type ProgressStatus,
  type ProgressStepStatus,
} from "./types.js";

interface DraftStep {
  key: string;
  id?: string;
  title: string;
  status: ProgressStepStatus;
  owner: string;
  doc: string;
  note: string;
}

const PROGRESS_STATUS_OPTIONS = [
  { value: "in_progress", label: "进行中" },
  { value: "waiting", label: "等待中" },
  { value: "blocked", label: "阻塞" },
  { value: "paused", label: "已暂停" },
  { value: "completed", label: "已完成" },
];

const STEP_STATUS_OPTIONS = [
  { value: "queued", label: "排队中" },
  { value: "in_progress", label: "进行中" },
  { value: "done", label: "已完成" },
  { value: "blocked", label: "阻塞" },
];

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
  const { identities } = useWrittenIdentityContext();
  const toast = usePaperToast();
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState<ProgressStatus>("in_progress");
  const [summary, setSummary] = useState("");
  const [steps, setSteps] = useState<DraftStep[]>([]);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [remoteUpdated, setRemoteUpdated] = useState(false);

  const memberOwnerOptions = useMemo(() => {
    const names = members.map((m) => memberDisplayName(m, identities));
    const nameCounts = new Map<string, number>();
    for (const name of names) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    return [
      { value: "", label: "未指派负责人" },
      ...members.map((m, index) => {
        const name = names[index] || m.name;
        const role = m.role?.trim();
        const disambiguator = (nameCounts.get(name) ?? 0) > 1 && role ? ` · ${role}` : "";
        return {
          value: m.id,
          label: `${name}${disambiguator}${m.disabled ? " · 已停用" : ""}`,
        };
      }),
    ];
  }, [members, identities]);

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
    setSteps((prev) => [
      ...prev,
      { key: `step-${nextStepKey++}`, title: "", status: "queued", owner: "", doc: "", note: "" },
    ]);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSubmitAttempted(true);
    const trimmedTitle = title.trim();
    const trimmedSummary = summary.trim();
    if (!trimmedTitle) {
      toast.push({ tone: "error", text: "请填写项目进展标题。" });
      focusFormField("prog-title");
      return;
    }

    const parsedSteps: Array<Record<string, string>> = [];
    for (let i = 0; i < steps.length; i++) {
      const row = steps[i];
      const stTitle = row.title.trim();
      if (!stTitle) {
        toast.push({ tone: "error", text: `第 ${i + 1} 项步骤缺少标题。` });
        focusFormField(`prog-step-title-${row.key}`);
        return;
      }
      const docRaw = row.doc.trim();
      let safeDoc: string | undefined;
      if (docRaw) {
        const normalized = normalizeDocName(docRaw);
        if (!normalized) {
          toast.push({ tone: "error", text: `第 ${i + 1} 项步骤的文档名不合法（仅支持 docs/ 下的 .md 文件名）。` });
          focusFormField(`prog-step-doc-${row.key}`);
          return;
        }
        safeDoc = normalized;
      }
      const out: Record<string, string> = { title: stTitle, status: row.status };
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
      toast.push({ tone: "error", text: formatVortexError(err) });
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
      eyebrow="项目组实时进展 · .hikoo/progress.json"
      title={progress ? "编辑实时进展" : "记录项目实时进展"}
    >
      <div className="written-drawer-form">
        {remoteUpdated && (
          <Notice
            tone="warn"
            text="进展已在后台更新，可重新加载最新内容，或继续保存你修改过的字段。"
            actions={
              <Button size="small" onClick={() => loadFromProgress(progress)}>
                重新加载
              </Button>
            }
          />
        )}
        <form className="sp-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <div className="sp-form-row written-progress-head-row">
            <Field
              label="当前主题 / 目标"
              required
              htmlFor="prog-title"
              reserveMessageSlot
              error={submitAttempted && !title.trim() ? "请填写项目进展标题。" : undefined}
            >
              <input
                id="prog-title"
                data-drawer-autofocus=""
                className="sp-input"
                aria-invalid={submitAttempted && !title.trim() ? "true" : undefined}
                value={title}
                placeholder="例如：Q3 发布前资料核对与验收"
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>

            <Field label="总体状态" required htmlFor="prog-status" reserveMessageSlot>
              <Select
                id="prog-status"
                options={PROGRESS_STATUS_OPTIONS}
                value={status}
                onChange={(val) => setStatus(val as ProgressStatus)}
              />
            </Field>
          </div>

          <Field label="一句话摘要（选填，留空即清除）" htmlFor="prog-summary">
            <textarea
              id="prog-summary"
              className="sp-textarea written-progress-summary-input"
              rows={2}
              value={summary}
              placeholder="概述当前进度、风险或待决事项"
              onChange={(e) => setSummary(e.target.value)}
            />
          </Field>

          <div className="sp-field">
            <span className="sp-field-label">执行步骤（{steps.length}）</span>
            <div className="written-progress-steps-editor">
              {steps.map((step, index) => {
                const stepTitleErr = submitAttempted && !step.title.trim() ? `步骤 ${index + 1} 缺少标题。` : undefined;
                const stepDocErr =
                  submitAttempted && Boolean(step.doc.trim()) && !normalizeDocName(step.doc.trim())
                    ? `步骤 ${index + 1} 的文档名仅支持 docs/ 下的单层文件名（不能含路径分隔符）。`
                    : undefined;
                const stepErr = stepTitleErr ?? stepDocErr;
                return (
                <div key={step.key} className="written-progress-step-edit">
                  <div className="written-progress-step-edit-row">
                    <input
                      id={`prog-step-title-${step.key}`}
                      className="sp-input"
                      aria-invalid={stepTitleErr ? "true" : undefined}
                      value={step.title}
                      placeholder={`步骤 ${index + 1} 标题`}
                      aria-label={`步骤 ${index + 1} 标题`}
                      onChange={(e) => updateStep(step.key, { title: e.target.value })}
                    />
                    <Select
                      options={STEP_STATUS_OPTIONS}
                      value={step.status}
                      ariaLabel={`步骤 ${index + 1} 状态`}
                      onChange={(val) => updateStep(step.key, { status: val as ProgressStepStatus })}
                    />
                    <div className="written-progress-step-controls">
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={index === 0}
                        title="上移"
                        onClick={() => moveStep(index, -1)}
                      >
                        ↑
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={index === steps.length - 1}
                        title="下移"
                        onClick={() => moveStep(index, 1)}
                      >
                        ↓
                      </Button>
                      <Button
                        size="small"
                        variant="danger"
                        title="删除步骤"
                        onClick={() => removeStep(step.key)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                  <div className="written-progress-step-edit-meta">
                    {members.length > 0 ? (
                      <Select
                        options={
                          step.owner && !memberOwnerOptions.some((o) => o.value === step.owner)
                            ? [...memberOwnerOptions, { value: step.owner, label: `${step.owner}（原记录）` }]
                            : memberOwnerOptions
                        }
                        value={step.owner}
                        ariaLabel={`步骤 ${index + 1} 负责人`}
                        onChange={(val) => updateStep(step.key, { owner: val })}
                      />
                    ) : (
                      <input
                        className="sp-input"
                        value={step.owner}
                        placeholder="负责人（选填）"
                        onChange={(e) => updateStep(step.key, { owner: e.target.value })}
                      />
                    )}
                    <input
                      id={`prog-step-doc-${step.key}`}
                      className="sp-input"
                      aria-invalid={stepDocErr ? "true" : undefined}
                      value={step.doc}
                      placeholder="关联 docs/ 文件名（选填）"
                      onChange={(e) => updateStep(step.key, { doc: e.target.value })}
                    />
                    <input
                      className="sp-input"
                      value={step.note}
                      placeholder="简短备注（选填）"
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
              <Button size="small" onClick={addStep}>
                <Icon name="plus" />
                <span>添加步骤</span>
              </Button>
            </div>
          </div>

          <div className="sp-form-actions written-sticky-actions">
            <Button size="small" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button size="small" variant="primary" type="submit" busy={saving}>
              保存进展
            </Button>
          </div>
        </form>
      </div>
    </LightDialog>
  );
}
