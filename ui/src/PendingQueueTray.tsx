import { memo } from "react";
import { Button, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { MessageQuote } from "./types.js";

export interface PendingQueueItem {
  key: string;
  position: number;
  text: string;
  targetLabel?: string;
  canInterrupt: boolean;
}

export interface PendingQueueTrayProps {
  items: readonly PendingQueueItem[];
  busyKey?: string | null;
  disabled?: boolean;
  onPromote: (item: PendingQueueItem) => void;
  onCancelEdit: (item: PendingQueueItem) => void;
}

/**
 * Safely merges restored queue message text back into the composer without overwriting
 * any in-progress draft the user is already typing.
 */
export function mergeRestoredDraftText(currentDraft: string, restoredText: string): string {
  const cur = currentDraft;
  const restored = restoredText.trim();
  if (!restored) return cur;
  if (!cur.trim()) return restored;
  return `${cur.trimEnd()}\n\n${restored}`;
}

/** Converts persisted message quotes back into editable draft quote entries. */
export function buildDraftQuotesFromMessage(
  quotes?: readonly MessageQuote[],
): Array<MessageQuote & { localId: string }> {
  if (!quotes || quotes.length === 0) return [];
  return quotes.map((q, idx) => ({
    ...q,
    localId: `restored-${q.messageId}-${idx}-${Date.now()}`,
  }));
}

export function summarizeQueuedText(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return t("written.queue.mediaOrQuoteSummary", "[引用或附件消息]");
  return singleLine;
}

/**
 * Compact pending-queue tray rendered inside `.written-composer-wrap` directly above
 * `.written-composer-box` across Secretary, Relay, and Group chat.
 * Renders `null` (zero footprint) when no queued messages exist.
 * Strictly exposes 2 lightweight actions per queued item: Promote (interrupt & send) and Cancel/Edit.
 */
export const PendingQueueTray = memo(function PendingQueueTray({
  items,
  busyKey = null,
  disabled = false,
  onPromote,
  onCancelEdit,
}: PendingQueueTrayProps) {
  useUiLocale();
  if (items.length === 0) return null;

  return (
    <div
      className="written-pending-queue"
      role="region"
      aria-label={t("written.queue.trayAria", "待发送队列")}
      data-pending-queue-tray=""
    >
      <div className="written-pending-queue-head">
        <span className="written-pending-queue-title">
          {t("written.queue.trayTitle", "待发送队列 ({count})", { count: items.length })}
        </span>
      </div>
      <div className="written-pending-queue-list" role="list">
        {items.map((item) => {
          const promoteKey = `promote:${item.key}`;
          const cancelKey = `cancel:${item.key}`;
          const isPromoting = busyKey === promoteKey;
          const isCancelling = busyKey === cancelKey;
          const rowBusy = isPromoting || isCancelling;
          const locked = disabled || Boolean(busyKey);
          const summary = summarizeQueuedText(item.text);
          const promoteDisabled = locked || !item.canInterrupt;
          return (
            <div
              key={item.key}
              role="listitem"
              className="written-pending-queue-row"
              data-pending-queue-item={item.key}
              data-queue-position={item.position}
            >
              <div className="written-pending-queue-main">
                <StatusBadge tone="waiting" plain>
                  {t("written.queue.positionBadge", "排队中 #{n}", { n: item.position })}
                </StatusBadge>
                {item.targetLabel && (
                  <span className="written-pending-queue-target" title={item.targetLabel}>
                    @{item.targetLabel}
                  </span>
                )}
                <span className="written-pending-queue-text" title={summary}>
                  {summary}
                </span>
              </div>
              <div className="written-pending-queue-actions">
                <Button
                  size="small"
                  variant="quiet"
                  busy={isPromoting}
                  disabled={promoteDisabled}
                  aria-label={t("written.queue.promoteAria", "打断并立即发送此条")}
                  title={
                    !item.canInterrupt
                      ? t("written.queue.interruptUnsupported", "当前引擎暂不支持中断正在进行的回合")
                      : t("written.queue.promoteAria", "打断并立即发送此条")
                  }
                  data-action="queue-promote"
                  onClick={() => onPromote(item)}
                >
                  {t("written.queue.promoteBtn", "打断并立即发送")}
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  busy={isCancelling}
                  disabled={locked && !rowBusy ? true : isPromoting}
                  aria-label={t("written.queue.cancelEditAria", "撤回编辑")}
                  data-action="queue-cancel-edit"
                  onClick={() => onCancelEdit(item)}
                >
                  {t("written.queue.cancelEditBtn", "撤回编辑")}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
