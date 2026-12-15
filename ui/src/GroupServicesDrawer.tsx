import { useCallback, useEffect, useState } from "react";
import {
  Button,
  ConfirmDialog,
  LightDialog,
  WorkspaceServicesPanel,
  useUiLocale,
  type WorkspaceServicesSummary,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { Icon } from "./types.js";

export interface GroupServicesDrawerProps {
  open: boolean;
  workspaceId: string;
  groupName: string;
  onClose: () => void;
  onOpenPreviewUrl: (url: string) => void;
  onOpenWorkspaceServices?: () => void;
  onSummaryChange?: (summary: WorkspaceServicesSummary) => void;
  onStatus?: (text: string, error?: boolean) => void;
}

export function GroupServicesDrawer({
  open,
  workspaceId,
  groupName,
  onClose,
  onOpenPreviewUrl,
  onOpenWorkspaceServices,
  onSummaryChange,
  onStatus,
}: GroupServicesDrawerProps) {
  useUiLocale();
  const [dirty, setDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);

  useEffect(() => {
    if (!open) {
      setDirty(false);
      setPendingAction(null);
    }
  }, [open, workspaceId]);

  const runWithDirtyGuard = useCallback(
    (action: () => void) => {
      if (!dirty) {
        action();
        return;
      }
      setPendingAction(() => action);
    },
    [dirty],
  );

  const handleRequestClose = useCallback(() => {
    runWithDirtyGuard(onClose);
  }, [onClose, runWithDirtyGuard]);

  const handleOpenUrl = useCallback(
    (url: string) => {
      const trimmed = url.trim();
      if (!trimmed) return;
      // Close LightDialog first so PreviewPanel is not hidden by dialogStack overlay detection.
      runWithDirtyGuard(() => {
        onClose();
        onOpenPreviewUrl(trimmed);
      });
    },
    [onClose, onOpenPreviewUrl, runWithDirtyGuard],
  );

  const handleOpenGlobalServices = useCallback(() => {
    if (!onOpenWorkspaceServices) return;
    runWithDirtyGuard(() => {
      onClose();
      onOpenWorkspaceServices();
    });
  }, [onClose, onOpenWorkspaceServices, runWithDirtyGuard]);

  return (
    <>
      <LightDialog
        open={open}
        onClose={handleRequestClose}
        size="lg"
        eyebrow={t("written.services.eyebrow", "工作区托管服务与端口")}
        title={t("written.services.title", "{name} · 服务与端口", { name: groupName })}
        footer={
          <div className="wgs-footer">
            <span className="wgs-footer-meta sp-meta sp-mono" title={workspaceId}>
              {workspaceId}
            </span>
            <div className="wgs-footer-actions">
              {onOpenWorkspaceServices && (
                <Button
                  size="small"
                  variant="quiet"
                  data-action="open-workspace-services"
                  title={t(
                    "written.services.openGlobalTitle",
                    "前往友AI之馆查看本工作区完整服务配置与跨工作区全局端口占用",
                  )}
                  onClick={handleOpenGlobalServices}
                >
                  <Icon name="external" />
                  <span>{t("written.services.openGlobal", "在友AI之馆管理")}</span>
                </Button>
              )}
              <Button size="small" onClick={handleRequestClose}>
                {t("written.services.close", "关闭")}
              </Button>
            </div>
          </div>
        }
      >
        <div data-testid="group-services-drawer">
          <WorkspaceServicesPanel
            workspaceId={workspaceId}
            mode="drawer"
            active={open}
            onSummaryChange={open ? onSummaryChange : undefined}
            onDirtyChange={setDirty}
            onOpenUrl={handleOpenUrl}
            onStatus={onStatus}
          />
        </div>
      </LightDialog>

      <ConfirmDialog
        open={Boolean(pendingAction)}
        title={t("written.services.dirty.title", "放弃未保存的服务或端口修改？")}
        text={t(
          "written.services.dirty.text",
          "当前有尚未保存的服务声明或端口段修改，关闭抽屉后草稿将丢失。",
        )}
        confirmLabel={t("written.services.dirty.confirm", "放弃并继续")}
        cancelLabel={t("written.services.dirty.cancel", "继续编辑")}
        danger
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          const next = pendingAction;
          setPendingAction(null);
          setDirty(false);
          next?.();
        }}
      />
    </>
  );
}
