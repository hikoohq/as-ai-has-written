import { Button, LightDialog, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface DirtyNavigationDialogProps {
  open: boolean;
  title?: string;
  text?: string;
  saveAndGoLabel?: string;
  leaveWithoutSavingLabel?: string;
  keepEditingLabel?: string;
  saving?: boolean;
  onSaveAndGo: () => void | Promise<void>;
  onLeaveWithoutSaving: () => void;
  onCancel: () => void;
}

export function DirtyNavigationDialog({
  open,
  title,
  text,
  saveAndGoLabel,
  leaveWithoutSavingLabel,
  keepEditingLabel,
  saving = false,
  onSaveAndGo,
  onLeaveWithoutSaving,
  onCancel,
}: DirtyNavigationDialogProps) {
  useUiLocale();
  return (
    <LightDialog
      open={open}
      size="sm"
      busy={saving}
      title={title ?? t("written.dirtyNav.title", "当前配置尚未保存")}
      onClose={() => {
        if (!saving) onCancel();
      }}
      footer={
        <>
          <Button size="small" variant="quiet" disabled={saving} onClick={onCancel}>
            {keepEditingLabel ?? t("written.dirtyNav.keepEditing", "继续编辑")}
          </Button>
          <Button size="small" disabled={saving} onClick={onLeaveWithoutSaving}>
            {leaveWithoutSavingLabel ?? t("written.dirtyNav.leaveWithoutSaving", "暂不保存直接前往")}
          </Button>
          <Button size="small" variant="primary" busy={saving} onClick={() => void onSaveAndGo()}>
            {saveAndGoLabel ?? t("written.dirtyNav.saveAndGo", "保存并前往")}
          </Button>
        </>
      }
    >
      <p className="sp-dialog-text">
        {text ??
          t(
            "written.dirtyNav.text",
            "页面上有尚未保存的修改。是否先保存配置再前往目标页面？",
          )}
      </p>
    </LightDialog>
  );
}
