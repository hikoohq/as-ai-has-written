import { useEffect, useRef, useState } from "react";
import { Button, PopoverPortal, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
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
    return summary
      ? t("written.idleAlert.escalatedWithSummary", "项目组「{group}」已由秘书转交您处理：{summary}", {
          group: alert.groupName,
          summary,
        })
      : t("written.idleAlert.escalated", "项目组「{group}」已由秘书转交您处理。", {
          group: alert.groupName,
        });
  }
  if (alert.source === "secretary-failed") {
    return summary
      ? t(
          "written.idleAlert.secFailedWithSummary",
          "项目组「{group}」全员已空闲 {minutes} 分钟，秘书未能完成处理（{summary}），请您介入。",
          { group: alert.groupName, minutes: alert.escalateMinutes, summary },
        )
      : t(
          "written.idleAlert.secFailed",
          "项目组「{group}」全员已空闲 {minutes} 分钟，秘书未能完成处理，请您介入。",
          { group: alert.groupName, minutes: alert.escalateMinutes },
        );
  }
  return t(
    "written.idleAlert.idle",
    "项目组「{group}」全员已空闲 {minutes} 分钟，请确认是否继续推进、暂停或标记完成。",
    { group: alert.groupName, minutes: alert.escalateMinutes },
  );
}

export function IdleAlertsBar({
  alerts,
  onOpenSecretary,
  onOpenWorkspace,
  onDismiss,
}: IdleAlertsBarProps) {
  useUiLocale();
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
    return (
      <div
        className="written-global-alerts"
        id="idle-alerts"
        role="region"
        aria-label={t("written.idleAlert.regionAria", "项目组空闲提醒")}
      />
    );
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
  const firstSecretaryLabel =
    first.source === "secretary-failed"
      ? t("written.idleAlert.configSecretary", "配置秘书")
      : t("written.idleAlert.openSecretary", "前往秘书");
  const isMulti = alerts.length > 1;
  const needsDetailPopover = isMulti || Boolean(firstBlocked);

  return (
    <div
      className="written-global-alerts"
      id="idle-alerts"
      role="region"
      aria-label={t("written.idleAlert.regionAria", "项目组空闲提醒")}
    >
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
          {isMulti && (
            <span className="written-idle-count-pill">
              {t("written.idleAlert.countPill", "共 {count} 条", { count: alerts.length })}
            </span>
          )}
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
              {isMulti
                ? open
                  ? t("written.idleAlert.collapseList", "收起列表")
                  : t("written.idleAlert.viewAll", "查看全部")
                : open
                  ? t("written.idleAlert.collapseDetail", "收起详情")
                  : t("written.idleAlert.blockedDetail", "受阻详情")}
            </button>
          )}
          {!isMulti && firstShowSecretary && (
            <Button size="small" onClick={() => onOpenSecretary(first.secretaryId)}>
              {firstSecretaryLabel}
            </Button>
          )}
          {!isMulti && (
            <Button size="small" variant="primary" onClick={() => onOpenWorkspace(first.workspaceId)}>
              {t("written.idleAlert.openGroup", "前往该组")}
            </Button>
          )}
          {!isMulti && (
            <Button
              size="small"
              variant="quiet"
              busy={Boolean(dismissing[firstKey])}
              onClick={() => handleDismiss(first)}
            >
              {t("written.idleAlert.dismiss", "知道了")}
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
            aria-label={
              isMulti
                ? t("written.idleAlert.popoverMultiAria", "项目组空闲与受阻提醒（共 {count} 条）", {
                    count: alerts.length,
                  })
                : t("written.idleAlert.popoverDetailTitle", "异常与受阻队列详情")
            }
          >
            <div className="written-idle-popover-head">
              <span>
                {isMulti
                  ? t("written.idleAlert.popoverMultiTitle", "项目组空闲与受阻提醒（{count}）", {
                      count: alerts.length,
                    })
                  : t("written.idleAlert.popoverDetailTitle", "异常与受阻队列详情")}
              </span>
              <Button size="small" variant="quiet" onClick={() => closePopover(true)}>
                {t("written.action.collapse", "收起")}
              </Button>
            </div>
            <div className="written-idle-popover-list paper-scroll-body" data-floating-focus="">
              {alerts.map((alert) => {
                const key = `${alert.workspaceId}:${alert.escalatedId}`;
                const blocked = alert.blockedSummary?.trim() ?? "";
                const showSec = alert.source === "secretary-escalated" || alert.source === "secretary-failed";
                const secLabel =
                  alert.source === "secretary-failed"
                    ? t("written.idleAlert.configSecretary", "配置秘书")
                    : t("written.idleAlert.openSecretary", "前往秘书");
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
                        {t("written.idleAlert.openGroup", "前往该组")}
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        busy={Boolean(dismissing[key])}
                        onClick={() => handleDismiss(alert)}
                      >
                        {t("written.idleAlert.dismiss", "知道了")}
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
