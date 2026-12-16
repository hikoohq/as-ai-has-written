import { useCallback, useEffect, useState } from "react";
import {
  EVALUATION_FEATURE_MODE,
  isEvaluationFeatureEnabled,
  type EvaluationFeatureMode,
} from "@hikoo-core/ai-law-contracts";
import {
  Button,
  Field,
  LightDialog,
  Notice,
  PaperSegmented,
  focusFormField,
  formatVortexError,
  usePaperToast,
  useUiBridge,
} from "@hikoo-core/ai-weaver-ui/react";

export interface DistillQuoteInput {
  author?: string;
  seq?: number;
  excerpt: string;
  note?: string;
}

export interface DistillTargetContext {
  sourceKind: "secretary-chat" | "group-chat" | "identity-session";
  sourceTitle?: string;
  subjectType?: "identity" | "secretary" | "group";
  subjectId?: string;
}

interface DistilledDraftResponse {
  draft: {
    name: string;
    subjectTypes: Array<"identity" | "secretary" | "team">;
    prompt: string;
    followUpTurns: string[];
    deliverable: string;
    materialFilename: string;
    materialText: string;
    rubric: string;
  };
  privacyFindings: Array<{ kind: string; label: string; count: number; samples: string[] }>;
  usedAi: boolean;
  aiNote?: string;
}

export interface ScenarioDistillDrawerProps {
  open: boolean;
  items: readonly DistillQuoteInput[];
  context?: DistillTargetContext;
  onClose: () => void;
  onSaved?: (saved: { slug: string; name: string }) => void;
  evaluationMode?: EvaluationFeatureMode;
}

export function isEvalDistillActionVisible(
  showEvalDistillActions?: boolean,
  evaluationMode?: EvaluationFeatureMode,
): boolean {
  return isEvaluationFeatureEnabled(evaluationMode) && showEvalDistillActions === true;
}

export function ScenarioDistillDrawer(props: ScenarioDistillDrawerProps) {
  if (!isEvaluationFeatureEnabled(props.evaluationMode)) return null;
  return <ScenarioDistillDrawerEnabled {...props} />;
}

function ScenarioDistillDrawerEnabled({
  open,
  items,
  context,
  onClose,
  onSaved,
  evaluationMode = EVALUATION_FEATURE_MODE,
}: ScenarioDistillDrawerProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [mode, setMode] = useState<"single_turn" | "multi_turn">("single_turn");
  const [name, setName] = useState("");
  const [subjectTypes, setSubjectTypes] = useState<Array<"identity" | "secretary" | "team">>(["secretary", "identity"]);
  const [prompt, setPrompt] = useState("");
  const [followUpText, setFollowUpText] = useState("");
  const [deliverable, setDeliverable] = useState("deliverable.md");
  const [materialFilename, setMaterialFilename] = useState("context.md");
  const [materialText, setMaterialText] = useState("");
  const [rubric, setRubric] = useState("");

  const [privacyFindings, setPrivacyFindings] = useState<DistilledDraftResponse["privacyFindings"]>([]);
  const [distilling, setDistilling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [savedReceipt, setSavedReceipt] = useState<{ slug: string; name: string } | null>(null);

  const applyResponse = useCallback((res: DistilledDraftResponse) => {
    setName(res.draft.name);
    setSubjectTypes(res.draft.subjectTypes);
    setPrompt(res.draft.prompt);
    setFollowUpText(res.draft.followUpTurns.join("\n---\n"));
    setDeliverable(res.draft.deliverable || "deliverable.md");
    setMaterialFilename(res.draft.materialFilename || "context.md");
    setMaterialText(res.draft.materialText);
    setRubric(res.draft.rubric);
    setPrivacyFindings(res.privacyFindings);
    const note = res.usedAi ? "已由本地 AI 提炼题面、追问与采分标准，审阅后即可保存。" : (res.aiNote ?? "");
    if (note) toast.push({ tone: "info", text: note });
  }, [toast]);

  const runDistill = useCallback(
    async (nextMode: "single_turn" | "multi_turn", useAi: boolean) => {
      if (!bridge || items.length === 0) return;
      setDistilling(true);
      try {
        const res = await bridge.invoke<DistilledDraftResponse>("evalScenario.distill", {
          sourceKind: context?.sourceKind ?? "secretary-chat",
          ...(context?.sourceTitle ? { sourceTitle: context.sourceTitle } : {}),
          mode: nextMode,
          items: items.map(item => ({
            ...(item.author ? { author: item.author } : {}),
            ...(item.seq !== undefined ? { seq: item.seq } : {}),
            excerpt: item.excerpt,
            ...(item.note?.trim() ? { note: item.note.trim() } : {}),
          })),
          useAi,
        });
        applyResponse(res);
      } catch (err) {
        toast.push({ tone: "error", text: formatVortexError(err) });
      } finally {
        setDistilling(false);
      }
    },
    [applyResponse, bridge, context?.sourceKind, context?.sourceTitle, items, toast],
  );

  useEffect(() => {
    if (!open || items.length === 0) return;
    setSavedReceipt(null);
    setSubmitAttempted(false);
    const defaultMode = items.length >= 2 ? "multi_turn" : "single_turn";
    setMode(defaultMode);
    void runDistill(defaultMode, false);
  }, [open, items, runDistill]);

  const handleRedact = async () => {
    if (!bridge || distilling || saving) return;
    try {
      const fields = [name, prompt, followUpText, materialText, rubric];
      const res = await bridge.invoke<{ texts: string[] }>("evalScenario.redact", { texts: fields });
      const cleaned = res.texts;
      setName(cleaned[0] ?? name);
      setPrompt(cleaned[1] ?? prompt);
      setFollowUpText(cleaned[2] ?? followUpText);
      setMaterialText(cleaned[3] ?? materialText);
      setRubric(cleaned[4] ?? rubric);
      setPrivacyFindings([]);
      toast.push({ tone: "ok", text: "已将检测到的本机路径、密钥、邮箱或号码替换为安全占位符。", sound: "knock" });
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bridge || saving || distilling) return;
    setSubmitAttempted(true);
    if (!name.trim()) {
      toast.push({ tone: "error", text: "请填写考题名称。" });
      focusFormField("distill-scen-name");
      return;
    }
    if (subjectTypes.length === 0) {
      toast.push({ tone: "error", text: "请至少勾选一种适用受测对象。" });
      focusFormField("distill-scen-subjects");
      return;
    }
    if (!prompt.trim()) {
      toast.push({ tone: "error", text: "请填写首轮题面要求（prompt）。" });
      focusFormField("distill-scen-prompt");
      return;
    }
    if (!rubric.trim()) {
      toast.push({ tone: "error", text: "请填写独立裁判采分标准（rubric.md）。" });
      focusFormField("distill-scen-rubric");
      return;
    }
    setSaving(true);
    try {
      const followUpTurns = followUpText
        .split(/\n-{3,}\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 3);
      const materials = materialText.trim()
        ? [{ filename: materialFilename.trim() || "context.md", text: materialText.trim() }]
        : [];
      const saved = await bridge.invoke<{ slug: string; name: string }>("evalScenario.save", {
        name: name.trim(),
        subjectTypes,
        prompt: prompt.trim(),
        followUpTurns,
        deliverables: [deliverable.trim() || "deliverable.md"],
        materials,
        rubric: rubric.trim(),
        sourceKind: context?.sourceKind ?? "secretary-chat",
        ...(context?.sourceTitle ? { sourceTitle: context.sourceTitle } : {}),
        overwrite: true,
      });
      setSavedReceipt(saved);
      onSaved?.(saved);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleLaunchEval = () => {
    if (!isEvaluationFeatureEnabled(evaluationMode) || !bridge || !savedReceipt) return;
    onClose();
    void bridge
      .invoke("shell.overlay.setEvaluation", {
        open: true,
        request: {
          ...(context?.subjectType ? { action: context.subjectType } : {}),
          ...(context?.subjectId ? { itemId: context.subjectId } : {}),
          intentId: savedReceipt.slug,
          returnPageId: "written-chat",
        },
      })
      .catch(() => undefined);
  };

  const toggleType = (t: "identity" | "secretary" | "team") => {
    setSubjectTypes(prev => (prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]));
  };

  return (
    <LightDialog
      open={open}
      size="lg"
      busy={saving || distilling}
      eyebrow={`从真实聊天抽离考题 · 已选 ${items.length} 段素材`}
      title="提炼为本机评测考题"
      onClose={() => {
        if (!saving && !distilling) onClose();
      }}
    >
      {savedReceipt ? (
        <div className="sp-form" style={{ display: "grid", gap: 12 }}>
          <Notice
            tone="ok"
            title={`已保存到本机私题库：${savedReceipt.name}`}
            text={`考题标识：${savedReceipt.slug}（保存在 ~/.hikoo/market/local-scenarios/，离线也可随时运行）。`}
          />
          <div className="sp-form-actions">
            <Button size="small" onClick={onClose}>
              留在当前聊天
            </Button>
            <Button size="small" variant="primary" onClick={handleLaunchEval}>
              立即用此题去评测
            </Button>
          </div>
        </div>
      ) : (
        <form className="sp-form" noValidate onSubmit={e => void handleSave(e)}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <PaperSegmented
              size="small"
              ariaLabel="考题轮次结构"
              value={mode}
              options={[
                { value: "single_turn", label: "单轮完整题" },
                { value: "multi_turn", label: "多轮追问题" },
              ]}
              onChange={next => {
                const m = next as "single_turn" | "multi_turn";
                setMode(m);
                void runDistill(m, false);
              }}
            />
            <Button
              size="small"
              busy={distilling}
              disabled={saving}
              onClick={() => void runDistill(mode, true)}
            >
              AI 智能精炼题面与采分点
            </Button>
          </div>

          {privacyFindings.length > 0 && (
            <Notice
              tone="warn"
              title="检测到潜在本机敏感信息"
              text={`发现 ${privacyFindings.map(f => `${f.label} (${f.count})`).join("、")}。建议保存前一键脱敏替换。`}
              actions={
                <Button size="small" onClick={() => void handleRedact()}>
                  一键脱敏替换
                </Button>
              }
            />
          )}
          <Field
            label="考题名称"
            required
            htmlFor="distill-scen-name"
            reserveMessageSlot
            error={submitAttempted && !name.trim() ? "请填写考题名称。" : undefined}
          >
            <input
              id="distill-scen-name"
              className="sp-input"
              aria-invalid={submitAttempted && !name.trim() ? "true" : undefined}
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="例如：紧急变更通知与风险回滚方案"
            />
          </Field>

          <Field
            label="适用受测对象"
            required
            reserveMessageSlot
            error={submitAttempted && subjectTypes.length === 0 ? "请至少勾选一种适用受测对象。" : undefined}
          >
            <div id="distill-scen-subjects" style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
              {(
                [
                  ["identity", "本地身份"],
                  ["secretary", "本地秘书"],
                  ["team", "项目组 / 模板"],
                ] as const
              ).map(([val, label]) => (
                <label key={val} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={subjectTypes.includes(val)}
                    onChange={() => toggleType(val)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </Field>

          <Field
            label="首轮题面要求（prompt）"
            required
            htmlFor="distill-scen-prompt"
            reserveMessageSlot
            error={submitAttempted && !prompt.trim() ? "请填写首轮题面要求。" : undefined}
          >
            <textarea
              id="distill-scen-prompt"
              className="sp-input"
              aria-invalid={submitAttempted && !prompt.trim() ? "true" : undefined}
              rows={4}
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
            />
          </Field>

          {mode === "multi_turn" && (
            <Field
              label="自动追问剧本（最多 3 轮，用单独一行 --- 分隔；开考后宿主将自动按序投喂）"
              htmlFor="distill-scen-followup"
            >
              <textarea
                id="distill-scen-followup"
                className="sp-input"
                rows={3}
                value={followUpText}
                onChange={e => setFollowUpText(e.target.value)}
              />
            </Field>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <Field label="期望交付文件名" htmlFor="distill-scen-deliv">
              <input
                id="distill-scen-deliv"
                className="sp-input"
                value={deliverable}
                onChange={e => setDeliverable(e.target.value)}
              />
            </Field>
            <Field label="静态参考材料文件名（选填）" htmlFor="distill-scen-matname">
              <input
                id="distill-scen-matname"
                className="sp-input"
                value={materialFilename}
                onChange={e => setMaterialFilename(e.target.value)}
              />
            </Field>
          </div>

          <Field label="静态参考材料内容（选填，用于冻结背景上下文）" htmlFor="distill-scen-mattext">
            <textarea
              id="distill-scen-mattext"
              className="sp-input"
              rows={3}
              value={materialText}
              onChange={e => setMaterialText(e.target.value)}
              placeholder="如需提供背景材料或记录片段，可在此填写…"
            />
          </Field>

          <Field
            label="独立裁判采分标准（rubric.md · 引用卡片上的批注会自动汇总至此）"
            required
            htmlFor="distill-scen-rubric"
            reserveMessageSlot
            error={submitAttempted && !rubric.trim() ? "请填写独立裁判采分标准。" : undefined}
          >
            <textarea
              id="distill-scen-rubric"
              className="sp-input"
              aria-invalid={submitAttempted && !rubric.trim() ? "true" : undefined}
              rows={5}
              value={rubric}
              onChange={e => setRubric(e.target.value)}
            />
          </Field>

          <div className="sp-form-actions written-sticky-actions">
            <Button size="small" disabled={saving || distilling} onClick={onClose}>
              取消
            </Button>
            <Button size="small" variant="primary" type="submit" busy={saving} disabled={distilling}>
              保存为本机考题
            </Button>
          </div>
        </form>
      )}
    </LightDialog>
  );
}
