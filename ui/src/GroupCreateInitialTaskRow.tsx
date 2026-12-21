import { Field, Notice, Select, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface GroupCreateInitialTaskRowProps {
  lifecycle: "active" | "paused" | "completed";
  initialTaskTitle: string;
  initialTaskNote: string;
  createStartMode: "none" | "lead" | "all";
  createStartModeTouched: boolean;
  onInitialTaskTitleChange: (title: string) => void;
  onInitialTaskNoteChange: (note: string) => void;
  onCreateStartModeChange: (mode: "none" | "lead" | "all", touched: boolean) => void;
}

export function resolveEffectiveCreateStartMode(
  lifecycle: "active" | "paused" | "completed",
  initialTaskTitle: string,
  createStartMode: "none" | "lead" | "all",
  createStartModeTouched: boolean,
): "none" | "lead" | "all" {
  if (lifecycle !== "active") return "none";
  if (createStartModeTouched) return createStartMode;
  return initialTaskTitle.trim() ? "lead" : "none";
}

export function GroupCreateInitialTaskRow({
  lifecycle,
  initialTaskTitle,
  initialTaskNote,
  createStartMode,
  createStartModeTouched,
  onInitialTaskTitleChange,
  onInitialTaskNoteChange,
  onCreateStartModeChange,
}: GroupCreateInitialTaskRowProps) {
  useUiLocale();
  const isActive = lifecycle === "active";
  const effectiveStartMode = resolveEffectiveCreateStartMode(
    lifecycle,
    initialTaskTitle,
    createStartMode,
    createStartModeTouched,
  );

  return (
    <section className="written-initial-task-bar" aria-label={t("written.groups.initialTask.cardTitle", "首个任务与启动")}>
      <div className="sp-form-row">
        <Field
          label={t("written.groups.initialTask.titleLabelShort", "首个任务标题")}
          htmlFor="grp-create-initial-task"
        >
          <input
            id="grp-create-initial-task"
            className="sp-input"
            maxLength={160}
            value={initialTaskTitle}
            placeholder={t("written.groups.initialTask.titlePh", "留空则建组后手动发消息")}
            onChange={(e) => {
              const nextVal = e.target.value;
              onInitialTaskTitleChange(nextVal);
              if (!createStartModeTouched && isActive) {
                onCreateStartModeChange(nextVal.trim() ? "lead" : "none", false);
              }
            }}
          />
        </Field>

        <Field
          label={t("written.groups.initialTask.startModeLabel", "建组后启动")}
          htmlFor="grp-create-start-mode"
        >
          <Select
            id="grp-create-start-mode"
            disabled={!isActive}
            value={effectiveStartMode}
            options={[
              { value: "none", label: t("written.groups.startMode.none", "暂不自动启动") },
              { value: "lead", label: t("written.groups.startMode.lead", "仅启动负责人") },
              { value: "all", label: t("written.groups.startMode.all", "启动全部启用成员") },
            ]}
            onChange={(val) => {
              if (val === "none" || val === "lead" || val === "all") {
                onCreateStartModeChange(val, true);
              }
            }}
          />
        </Field>
      </div>

      {!isActive && (
        <Notice
          tone="info"
          text={t("written.groups.startMode.inactiveHint", "当前项目状态为暂停或归档，建组后不自动启动成员。")}
        />
      )}

      {initialTaskTitle.trim() && (
        <Field
          label={t("written.groups.initialTask.noteLabelShort", "任务补充说明")}
          htmlFor="grp-create-initial-task-note"
        >
          <input
            id="grp-create-initial-task-note"
            className="sp-input"
            maxLength={240}
            value={initialTaskNote}
            placeholder={t("written.groups.initialTask.notePh", "可补充目标分支、验收标准或路径…")}
            onChange={(e) => onInitialTaskNoteChange(e.target.value)}
          />
        </Field>
      )}
    </section>
  );
}
