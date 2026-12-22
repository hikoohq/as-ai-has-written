import { memo } from "react";
import { Button, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { ChatAttachmentItem, MessageQuote } from "./types.js";

export const MAX_DRAFT_QUOTES = 20;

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

export function countNewIncomingAttachments(
  currentAttachmentIds: ReadonlySet<string>,
  incoming: readonly ChatAttachmentItem[] | undefined,
): number {
  if (!incoming || incoming.length === 0) return 0;
  const seen = new Set<string>(currentAttachmentIds);
  let added = 0;
  for (const att of incoming) {
    if (!att?.id || seen.has(att.id)) continue;
    seen.add(att.id);
    added += 1;
  }
  return added;
}

export interface QueueRestoreCapacityInput {
  currentAttachments: number;
  incomingAttachments: number;
  maxAttachments: number;
  currentQuotes: number;
  incomingQuotes: number;
  maxQuotes?: number;
}

export type QueueRestoreCapacityResult =
  | { ok: true }
  | { ok: false; reason: "attachments"; remaining: number; needed: number; max: number }
  | { ok: false; reason: "quotes"; remaining: number; needed: number; max: number };

/** Pre-flight capacity guard so cancelling a queued message never silently drops attachments or quotes. */
export function checkQueueRestoreCapacity(input: QueueRestoreCapacityInput): QueueRestoreCapacityResult {
  const maxQuotes = input.maxQuotes ?? MAX_DRAFT_QUOTES;
  if (input.incomingAttachments > 0 && input.currentAttachments + input.incomingAttachments > input.maxAttachments) {
    return {
      ok: false,
      reason: "attachments",
      remaining: Math.max(0, input.maxAttachments - input.currentAttachments),
      needed: input.incomingAttachments,
      max: input.maxAttachments,
    };
  }
  if (input.incomingQuotes > 0 && input.currentQuotes + input.incomingQuotes > maxQuotes) {
    return {
      ok: false,
      reason: "quotes",
      remaining: Math.max(0, maxQuotes - input.currentQuotes),
      needed: input.incomingQuotes,
      max: maxQuotes,
    };
  }
  return { ok: true };
}

export function formatQueueCapacityError(res: Exclude<QueueRestoreCapacityResult, { ok: true }>): string {
  if (res.reason === "attachments") {
    return t(
      "written.queue.cancelAttachLimit",
      "当前草稿剩余图片位不足（需 {needed} 张，剩余 {remaining}/{max}），已保留原排队消息；请先发送或清理草稿图片后再撤回。",
      { needed: res.needed, remaining: res.remaining, max: res.max },
    );
  }
  return t(
    "written.queue.cancelQuoteLimit",
    "当前草稿剩余引用位不足（需 {needed} 段，剩余 {remaining}/{max}），已保留原排队消息；请先发送或清理草稿引用后再撤回。",
    { needed: res.needed, remaining: res.remaining, max: res.max },
  );
}

export interface GroupQueueCancelConflictInput {
  draftText: string;
  draftMentions: readonly string[];
  draftQuoteCount: number;
  draftAttachmentCount: number;
  replyTargetId?: string | null;
  replyTargetFrom?: string | null;
  cancelTargetId: string;
  cancelReplyTo?: string | null;
  enabledMemberCount: number;
  leadMemberId: string;
}

export type GroupQueueCancelConflictResult =
  | { ok: true }
  | { ok: false; reason: "target-conflict" | "reply-conflict" };

/**
 * Prevents cancelling a queued delivery to member B from merging into an existing composer draft
 * targeted at another member A (or an incompatible replyTo target), preserving both intact.
 */
export function checkGroupQueueCancelConflict(
  input: GroupQueueCancelConflictInput,
): GroupQueueCancelConflictResult {
  if (input.enabledMemberCount <= 1) return { ok: true };
  const hasDraftContent =
    input.draftText.trim().length > 0 ||
    input.draftMentions.length > 0 ||
    input.draftQuoteCount > 0 ||
    input.draftAttachmentCount > 0 ||
    Boolean(input.replyTargetId);
  if (!hasDraftContent) return { ok: true };

  if (input.replyTargetId && input.cancelReplyTo && input.replyTargetId !== input.cancelReplyTo) {
    return { ok: false, reason: "reply-conflict" };
  }

  const existingTargets = new Set<string>();
  for (const id of input.draftMentions) existingTargets.add(id);
  if (
    existingTargets.size === 0 &&
    input.replyTargetFrom &&
    input.replyTargetFrom !== "user" &&
    input.replyTargetFrom !== "system" &&
    input.replyTargetFrom !== "secretary"
  ) {
    existingTargets.add(input.replyTargetFrom);
  }
  if (
    existingTargets.size === 0 &&
    (input.draftText.trim().length > 0 || input.draftAttachmentCount > 0) &&
    input.leadMemberId
  ) {
    existingTargets.add(input.leadMemberId);
  }

  for (const target of existingTargets) {
    if (target !== input.cancelTargetId) {
      return { ok: false, reason: "target-conflict" };
    }
  }
  return { ok: true };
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
                <StatusBadge
                  tone="waiting"
                  plain
                  className="written-pending-queue-badge"
                >
                  <span
                    title={
                      item.targetLabel
                        ? t("written.queue.positionBadgeFor", "排队中 #{n} · {target}", {
                            n: item.position,
                            target: item.targetLabel,
                          })
                        : t("written.queue.positionBadge", "排队中 #{n}", { n: item.position })
                    }
                  >
                    {item.targetLabel
                      ? t("written.queue.positionBadgeFor", "排队中 #{n} · {target}", {
                          n: item.position,
                          target: item.targetLabel,
                        })
                      : t("written.queue.positionBadge", "排队中 #{n}", { n: item.position })}
                  </span>
                </StatusBadge>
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
