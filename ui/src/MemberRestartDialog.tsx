import { useEffect, useState } from "react";
import { Button, Field, LightDialog, focusFormField, usePaperToast } from "@hikoo-core/ai-weaver-ui/react";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import type { GroupMember } from "./types.js";

export interface MemberRestartDialogProps {
  member: GroupMember | null;
  onClose: () => void;
  onConfirm: (memberId: string, opts: { newSession: boolean; handoffNote?: string }) => Promise<void>;
}

export function MemberRestartDialog({ member, onClose, onConfirm }: MemberRestartDialogProps) {
  const toast = usePaperToast();
  const [mode, setMode] = useState<"refresh" | "rotate">("rotate");
  const [handoffNote, setHandoffNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!member) {
      setSubmitting(false);
      return;
    }
    setMode("rotate");
    setHandoffNote("");
    setSubmitting(false);
  }, [member?.id]);

  const noteTooLong = mode === "rotate" && Array.from(handoffNote.trim()).length > 4000;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!member || submitting) return;
    const note = mode === "rotate" ? handoffNote.trim() : "";
    if (Array.from(note).length > 4000) {
      toast.push({ tone: "error", text: "交接事项不能超过 4000 字。" });
      focusFormField("member-handoff-note");
      return;
    }
    setSubmitting(true);
    try {
      await onConfirm(member.id, {
        newSession: mode === "rotate",
        ...(note ? { handoffNote: note } : {}),
      });
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <LightDialog
      open={Boolean(member)}
      size="sm"
      busy={submitting}
      onClose={() => {
        if (!submitting) onClose();
      }}
      eyebrow={member ? `成员 ${member.name} · 会话控制` : "重启成员"}
      title={member ? `重启「${member.name}」` : "重启成员"}
    >
      <div className="written-drawer-form">
        <form className="sp-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <div className="written-restart-modes" role="radiogroup" aria-label="重启方式">
            <label className={`written-restart-option${mode === "rotate" ? " is-selected" : ""}`}>
              <input
                type="radio"
                name="restart-mode"
                checked={mode === "rotate"}
                onChange={() => setMode("rotate")}
              />
              <div className="written-restart-option-body">
                <span className="written-restart-option-title">换代新会话（推荐用于换代/清上下文）</span>
                <span className="written-restart-option-desc">
                  开启全新会话并自动附带近期群聊关键消息与当前任务状态；前任记录原样保留，可在「上下文」面板随时回看。
                </span>
              </div>
            </label>
            <label className={`written-restart-option${mode === "refresh" ? " is-selected" : ""}`}>
              <input
                type="radio"
                name="restart-mode"
                checked={mode === "refresh"}
                onChange={() => setMode("refresh")}
              />
              <div className="written-restart-option-body">
                <span className="written-restart-option-title">原位重启刷新（尽量续接原会话）</span>
                <span className="written-restart-option-desc">
                  仅重启进程与 MCP 连接，配置未变时继续复用当前会话上下文。
                </span>
              </div>
            </label>
          </div>

          {mode === "rotate" && (
            <Field
              label="额外交接重点（选填）"
              htmlFor="member-handoff-note"
              reserveMessageSlot
              error={noteTooLong ? "交接事项不能超过 4000 字。" : undefined}
              hint="换代已自动附带近期群聊与任务承接，此处仅需补充额外交接重点；填写后会作为群聊定向交接消息持久投递给新会话。"
            >
              <textarea
                id="member-handoff-note"
                data-drawer-autofocus=""
                className="sp-textarea"
                aria-invalid={noteTooLong ? "true" : undefined}
                rows={5}
                value={handoffNote}
                placeholder="例如：已完成前两步接口联调，下一步继续修单测并回报负责人…"
                onChange={(e) => setHandoffNote(e.target.value)}
              />
            </Field>
          )}

          <div className="sp-form-actions">
            <Button size="small" disabled={submitting} onClick={onClose}>取消</Button>
            <Button size="small" variant="primary" type="submit" busy={submitting}>
              {mode === "rotate" ? "确认换代重启" : "确认原位重启"}
            </Button>
          </div>
        </form>
      </div>
    </LightDialog>
  );
}
