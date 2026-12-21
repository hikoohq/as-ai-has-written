import { Button, LightDialog, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface UnsavedActionConfirmDialogProps {
  open: boolean;
  title?: string;
  text?: string;
  saveAndContinueLabel?: string;
  continueWithoutSavingLabel?: string;
  keepEditingLabel?: string;
  saving?: boolean;
  onSaveAndContinue: () => void | Promise<void>;
  onContinueWithoutSaving: () => void;
  onCancel: () => void;
}

export function UnsavedActionConfirmDialog({
  open,
  title,
  text,
  saveAndContinueLabel,
  continueWithoutSavingLabel,
  keepEditingLabel,
  saving = false,
  onSaveAndContinue,
  onContinueWithoutSaving,
  onCancel,
}: UnsavedActionConfirmDialogProps) {
  useUiLocale();
  return (
    <LightDialog
      open={open}
      size="sm"
      busy={saving}
      title={title ?? t("written.unsavedAction.title", "当前配置尚未保存")}
      onClose={() => {
        if (!saving) onCancel();
      }}
      footer={
        <>
          <Button size="small" variant="quiet" disabled={saving} onClick={onCancel}>
            {keepEditingLabel ?? t("written.unsavedAction.keepEditing", "继续编辑")}
          </Button>
          <Button size="small" disabled={saving} onClick={onContinueWithoutSaving}>
            {continueWithoutSavingLabel ?? t("written.unsavedAction.continueWithoutSaving", "不保存直接继续")}
          </Button>
          <Button size="small" variant="primary" busy={saving} onClick={() => void onSaveAndContinue()}>
            {saveAndContinueLabel ?? t("written.unsavedAction.saveAndContinue", "保存并继续")}
          </Button>
        </>
      }
    >
      <p className="sp-dialog-text">
        {text ??
          t(
            "written.unsavedAction.text",
            "当前有尚未保存的配置修改。是否先保存再继续？",
          )}
      </p>
    </LightDialog>
  );
}
