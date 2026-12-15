import { useEffect, useRef, useState } from "react";
import { Button, PopoverPortal } from "@hikoo-core/ai-weaver-ui/react";
import { Icon, type IdleAlertItem } from "./types.js";
import { useFloatingPanel } from "./useFloatingPanel.js";

export interface IdleAlertsBarProps {
  alerts: IdleAlertItem[];
  onOpenSecretary: (secretaryId?: string) => void;
  onOpenWorkspace: (workspaceId: string) => void;
  onDismiss: (workspaceId: string, escalatedId: string) => Promise<void>;
}

function alertHeadline(alert: IdleAlertItem): string {
  const summary = alert.summary?.trim() ?? "";
  if (alert.source === "secretary-escalated") {
    return `项目组「${alert.groupName}」已由秘书转交您处理${summary ? `：${summary}` : "。"}`;
  }
  if (alert.source === "secretary-failed") {
    return `项目组「${alert.groupName}」全员已空闲 ${alert.escalateMinutes} 分钟，秘书未能完成处理${summary ? `（${summary}）` : ""}，请您介入。`;
  }
  return `项目组「${alert.groupName}」全员已空闲 ${alert.escalateMinutes} 分钟，请确认是否继续推进、暂停或标记完成。`;
}

export function IdleAlertsBar({
  alerts,
  onOpenSecretary,
  onOpenWorkspace,
  onDismiss,
}: IdleAlertsBarProps) {
  const [dismissing, setDismissing] = useState<Record<string, boolean>>({});
  const [open, setOpen] = useState(false);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const keyboardOpenRef = useRef(false);

  useEffect(() => {
    if (alerts.length === 0) setOpen(false);
  }, [alerts.length]);

  const closePopover = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerBtnRef.current?.focus();
  };

  const { anchorRef, popoverRef } = useFloatingPanel<HTMLDivElement, HTMLDivElement>({
    open: open && alerts.length > 0,
    onClose: closePopover,
    align: "end",
    offset: 6,
    focusOnOpenRef: keyboardOpenRef,
  });

  if (alerts.length === 0) {
    return <div className="written-global-alerts" id="idle-alerts" role="region" aria-label="项目组空闲提醒" />;
  }

  const handleDismiss = (alert: IdleAlertItem) => {
    const key = `${alert.workspaceId}:${alert.escalatedId}`;
    setDismissing((prev) => ({ ...prev, [key]: true }));
    void onDismiss(alert.workspaceId, alert.escalatedId).finally(() => {
      setDismissing((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    });
  };

  const first = alerts[0];
  const firstKey = `${first.workspaceId}:${first.escalatedId}`;
  const firstBlocked = first.blockedSummary?.trim() ?? "";
  const firstShowSecretary = first.source === "secretary-escalated" || first.source === "secretary-failed";
  const firstSecretaryLabel = first.source === "secretary-failed" ? "配置秘书" : "前往秘书";
  const isMulti = alerts.length > 1;
  const needsDetailPopover = isMulti || Boolean(firstBlocked);

  return (
    <div className="written-global-alerts" id="idle-alerts" role="region" aria-label="项目组空闲提醒">
      <div
        ref={anchorRef}
        className="written-idle-bar"
        data-alert-ws={first.workspaceId}
        data-alert-id={first.escalatedId}
      >
        <div className="written-idle-bar-main">
          <Icon name="alert" />
          <span className="written-idle-bar-headline" title={alertHeadline(first)}>
            {alertHeadline(first)}
          </span>
          {isMulti && <span className="written-idle-count-pill">共 {alerts.length} 条</span>}
        </div>
        <div className="written-idle-alert-actions">
          {needsDetailPopover && (
            <button
              ref={triggerBtnRef}
              type="button"
              className="sp-button sp-button--quiet sp-button--small"
              aria-expanded={open}
              aria-haspopup="dialog"
              onClick={(event) => {
                if (!open) keyboardOpenRef.current = event.detail === 0;
                setOpen((v) => !v);
              }}
            >
              {isMulti ? (open ? "收起列表" : "查看全部") : open ? "收起详情" : "受阻详情"}
            </button>
          )}
          {!isMulti && firstShowSecretary && (
            <Button size="small" onClick={() => onOpenSecretary(first.secretaryId)}>
              {firstSecretaryLabel}
            </Button>
          )}
          {!isMulti && (
            <Button size="small" variant="primary" onClick={() => onOpenWorkspace(first.workspaceId)}>
              前往该组
            </Button>
          )}
          {!isMulti && (
            <Button
              size="small"
              variant="quiet"
              busy={Boolean(dismissing[firstKey])}
              onClick={() => handleDismiss(first)}
            >
              知道了
            </Button>
          )}
        </div>
      </div>

      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="written-floating-panel written-idle-popover"
            role="dialog"
            aria-modal="false"
            aria-label={isMulti ? `项目组空闲与受阻提醒（共 ${alerts.length} 条）` : "异常与受阻队列详情"}
          >
            <div className="written-idle-popover-head">
              <span>{isMulti ? `项目组空闲与受阻提醒（${alerts.length}）` : "异常与受阻队列详情"}</span>
              <Button size="small" variant="quiet" onClick={() => closePopover(true)}>
                收起
              </Button>
            </div>
            <div className="written-idle-popover-list paper-scroll-body" data-floating-focus="">
              {alerts.map((alert) => {
                const key = `${alert.workspaceId}:${alert.escalatedId}`;
                const blocked = alert.blockedSummary?.trim() ?? "";
                const showSec = alert.source === "secretary-escalated" || alert.source === "secretary-failed";
                const secLabel = alert.source === "secretary-failed" ? "配置秘书" : "前往秘书";
                return (
                  <div
                    key={key}
                    className="written-idle-popover-item"
                    data-alert-ws={alert.workspaceId}
                    data-alert-id={alert.escalatedId}
                  >
                    <div className="written-idle-popover-item-head">{alertHeadline(alert)}</div>
                    {blocked && <div className="written-idle-popover-blocked">{blocked}</div>}
                    <div className="written-idle-popover-actions">
                      {showSec && (
                        <Button
                          size="small"
                          onClick={() => {
                            setOpen(false);
                            onOpenSecretary(alert.secretaryId);
                          }}
                        >
                          {secLabel}
                        </Button>
                      )}
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => {
                          setOpen(false);
                          onOpenWorkspace(alert.workspaceId);
                        }}
                      >
                        前往该组
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        busy={Boolean(dismissing[key])}
                        onClick={() => handleDismiss(alert)}
                      >
                        知道了
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
