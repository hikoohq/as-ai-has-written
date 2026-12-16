import { useEffect, useState } from "react";
import { Button, Field, LightDialog, Select, focusFormField, formatVortexError, usePaperToast } from "@hikoo-core/ai-weaver-ui/react";
import type { GroupMember, MemberStatusItem } from "./types.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { memberDisplayName, statusLabel } from "./types.js";

export interface TaskAssignDrawerProps {
  open: boolean;
  members: readonly GroupMember[];
  leadMemberId: string;
  statuses: ReadonlyMap<string, MemberStatusItem>;
  onClose: () => void;
  onSubmit: (input: {
    title: string;
    owner: string;
    note?: string;
    status: "queued" | "in_progress";
    notify: boolean;
  }) => Promise<void>;
}

export function TaskAssignDrawer({
  open,
  members,
  leadMemberId,
  statuses,
  onClose,
  onSubmit,
}: TaskAssignDrawerProps) {
  const { identities } = useWrittenIdentityContext();
  const enabledMembers = members.filter((m) => m.disabled !== true);
  const defaultOwner = enabledMembers.find((m) => m.id === leadMemberId)?.id ?? enabledMembers[0]?.id ?? "";

  const toast = usePaperToast();
  const [title, setTitle] = useState("");
  const [owner, setOwner] = useState(defaultOwner);
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<"queued" | "in_progress">("queued");
  const [notify, setNotify] = useState(true);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setSubmitAttempted(false);
      setSubmitting(false);
      return;
    }
    setTitle("");
    setOwner(defaultOwner);
    setNote("");
    setStatus("queued");
    setNotify(true);
    setSubmitAttempted(false);
    setSubmitting(false);
  }, [open, defaultOwner]);

  const titleError = (() => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return submitAttempted ? "请填写任务标题。" : undefined;
    if (/[\r\n]/.test(cleanTitle) || Array.from(cleanTitle).length > 160) return "任务标题须为单行且不超过 160 字。";
    return undefined;
  })();
  const noteError = (() => {
    const cleanNote = note.trim();
    if (cleanNote && (/[\r\n]/.test(cleanNote) || Array.from(cleanNote).length > 240)) {
      return "任务说明须为单行且不超过 240 字。";
    }
    return undefined;
  })();

  const ownerOptions = enabledMembers.map((m) => {
    const st = statuses.get(m.id)?.status.state ?? "stopped";
    const suffix = m.id === leadMemberId ? "负责人" : m.id;
    return { value: m.id, label: `${memberDisplayName(m, identities)}（${suffix} · ${statusLabel(st)}）` };
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitAttempted(true);
    const cleanTitle = title.trim();
    const cleanNote = note.trim();
    if (!cleanTitle) {
      toast.push({ tone: "error", text: "请填写任务标题。" });
      focusFormField("task-assign-title");
      return;
    }
    if (/[\r\n]/.test(cleanTitle) || Array.from(cleanTitle).length > 160) {
      toast.push({ tone: "error", text: "任务标题须为单行且不超过 160 字。" });
      focusFormField("task-assign-title");
      return;
    }
    if (!owner) {
      toast.push({ tone: "error", text: "请选择承接成员。" });
      return;
    }
    if (cleanNote && (/[\r\n]/.test(cleanNote) || Array.from(cleanNote).length > 240)) {
      toast.push({ tone: "error", text: "任务说明须为单行且不超过 240 字。" });
      focusFormField("task-assign-note");
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        title: cleanTitle,
        owner,
        ...(cleanNote ? { note: cleanNote } : {}),
        status,
        notify,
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
      open={open}
      size="md"
      busy={submitting}
      onClose={() => {
        if (!submitting) onClose();
      }}
      eyebrow="任务交办 · 同步进展栏"
      title="交办新任务"
    >
      <div className="written-drawer-form">
        <form className="sp-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <Field label="任务标题" htmlFor="task-assign-title" required reserveMessageSlot error={titleError}>
            <input
              id="task-assign-title"
              data-drawer-autofocus=""
              className="sp-input"
              aria-invalid={titleError ? "true" : undefined}
              value={title}
              maxLength={160}
              placeholder="例如：联调登录回调并补充验证"
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>

          <Field label="承接成员" htmlFor="task-assign-owner" required>
            <Select
              ariaLabel="选择承接成员"
              options={ownerOptions}
              value={owner}
              onChange={setOwner}
            />
          </Field>

          <Field label="初始状态" htmlFor="task-assign-status">
            <Select
              ariaLabel="选择任务初始状态"
              options={[
                { value: "queued", label: "排队中" },
                { value: "in_progress", label: "进行中" },
              ]}
              value={status}
              onChange={(val) => setStatus(val === "in_progress" ? "in_progress" : "queued")}
            />
          </Field>

          <Field
            label="补充说明（选填）"
            htmlFor="task-assign-note"
            reserveMessageSlot
            error={noteError}
            hint="单行 ≤240 字，将写入进展步骤并在勾选通知时附在群聊交办中。"
          >
            <input
              id="task-assign-note"
              className="sp-input"
              aria-invalid={noteError ? "true" : undefined}
              value={note}
              maxLength={240}
              placeholder="例如：优先覆盖错误回执与空态"
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>

          <label className="written-check-line">
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            <span>同步发群聊定向交办消息提醒该成员</span>
          </label>

          <div className="sp-form-actions">
            <Button size="small" disabled={submitting} onClick={onClose}>取消</Button>
            <Button size="small" variant="primary" type="submit" busy={submitting} disabled={enabledMembers.length === 0}>
              确认交办
            </Button>
          </div>
        </form>
      </div>
    </LightDialog>
  );
}
