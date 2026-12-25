import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Button,
  MarkdownContent,
  SessionTranscriptView,
  StatusBadge,
  TranscriptMessage,
  TranscriptQuoteList,
  TranscriptStream,
  formatVortexError,
  useUiBridge,
  useUiLocale,
  type FileLinkTarget,
  type SessionLiveTurn,
} from "@hikoo-core/ai-weaver-ui/react";
import { AskUserTray } from "./AskUserCard.js";
import type { ForwardTargets } from "./ForwardPopover.js";
import { ScopedAttachmentGallery, ScopedImageLightbox } from "./ChatAttachmentTray.js";
import type { AttachmentScope } from "./attachment-cache.js";
import { t } from "./i18n.js";
import {
  resolveSecretaryMessageAuthor,
  resolveSnapshotAvatar,
  type PrimarySeatAvatarHint,
} from "./member-fallback.js";
import { MessageActionsBar } from "./MessageActionsBar.js";
import { resolveSequencedLiveTurnIndex, sortSequencedChatByAnchor } from "./live-turn-anchor.js";
import { formatLocalizedQuotaAlertBody } from "./QuotaAlertPill.js";
import {
  clearTransientQuoteHighlight,
  findMessageElement,
  highlightQuotedTarget,
  type DraftQuoteItem,
} from "./quote-helpers.js";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";
import { SecretaryComposer } from "./SecretaryComposer.js";
import type { PendingQueueItem } from "./PendingQueueTray.js";
import {
  formatMediaFilename,
  formatMediaMeta,
  hasVisibleAttachments,
  isTranscriptLong,
} from "./secretary-media.js";
import type { PrivateSlashAlternativeHandlers } from "./usePrivateSlash.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import {
  linkifyActionResultText,
  type SecretaryAudienceBadgeTone,
} from "./secretary-system-tone.js";
import {
  formatLocalizedChannelDeliveryBody,
  isLongNoticeBody,
  LEGACY_TEAM_PLAN_RE,
  parsePatrolMessage,
  resolveSecretaryNoticeHideCategory,
  segmentSecretaryTimelineItems,
  summarizeActionBatchCategories,
  truncateSingleLine,
  type SecretaryNoticeClassification,
} from "./system-notice-tiers.js";
import {
  SystemNoticeTier1Strip,
  SystemNoticeTier2Card,
  SystemNoticeTier3AlertCard,
  SystemNoticeTier4QuietStrip,
  type NoticeGotoAction,
  type Tier1DrawerEntry,
} from "./SystemNoticeCards.js";
import {
  buildSystemNoticeHideAction,
  formatHiddenSystemNoticesSummary,
} from "./SystemNoticeToggle.js";
import type { SystemNoticeHideCategory } from "./system-notice-pref.js";
import { TuiHistoryCard } from "./TuiHistoryCard.js";
import { readChatScrollAnchor, resolveVisibleAnchorId } from "./useChatScrollAnchor.js";
import {
  DEFAULT_CHAT_FIRST_PAINT_COUNT,
  useProgressiveChatWindow,
} from "./useProgressiveChatWindow.js";
import { useStableCallback } from "./useStableCallback.js";
import {
  formatDay,
  formatTime,
  type BusySendMode,
  type ChatAttachmentItem,
  type MessageQuote,
  type PrivateCommandMode,
  type PrivateNativeCommandsSnapshot,
  type SecretaryActiveTurn,
  type SecretaryMediaAttachment,
  type SecretaryMessage,
  type SecretaryQueuedTurn,
  type StandardIdentityItem,
  type TaskOverviewGroup,
  type TuiHistorySupplement,
} from "./types.js";
import { AvatarBadge, useWrittenIdentityContext } from "./v21-widgets.js";

const MAX_JUMP_LOAD_STEPS = 5;
const BOUNDARY_GROUP_NAME_RE = /^项目组「([^」]+)」/;

export interface SecretaryChatListProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  secretaryId: string;
  identityScopeKey?: string;
  secretaryName: string;
  secretaryAvatar?: string;
  identities?: readonly StandardIdentityItem[];
  primarySeatAvatar?: PrimarySeatAvatarHint;
  messages: SecretaryMessage[];
  /** Unfiltered persisted messages (including hidden system notices) for causal liveTurn guarding. */
  allMessages?: readonly SecretaryMessage[];
  hideSystemNotices?: boolean;
  hiddenSystemCount?: number;
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
  onShowSystemNotices?: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  activeBusy: boolean;
  activeRunning?: boolean;
  canSteer?: boolean;
  canInterrupt?: boolean;
  activeTurn?: SecretaryActiveTurn;
  queuedTurns?: readonly SecretaryQueuedTurn[];
  queueBusyKey?: string | null;
  focusComposerSignal?: number;
  liveTurn: SessionLiveTurn | null;
  tuiHistory?: TuiHistorySupplement;
  nativeCommands?: PrivateNativeCommandsSnapshot;
  canSend: boolean;
  sending: boolean;
  runningCommand?: string | null;
  draft: string;
  quotes?: readonly DraftQuoteItem[];
  focusQuoteId?: string | null;
  forwardTargets?: ForwardTargets;
  managedOverview: readonly TaskOverviewGroup[];
  /** workspaceId → inactive reason (archived / paused) computed from groups + listPrefs. */
  inactiveGroupReasons?: ReadonlyMap<string, import("./secretary-archived-filter.js").GroupInactiveReason>;
  onRefreshOverview: () => void;
  onScroll: () => void;
  /** Called right before progressive rAF expansion commits so upper `useChatScrollAnchor` can preserve scroll offset. */
  onBeforeProgressiveExpand?: () => void;
  /** Reports rendered message count so upper `useChatScrollAnchor` pins bottom cleanly while hydrating. */
  onProgressiveRenderedCountChange?: (count: number) => void;
  restoringAnchor?: boolean;
  showScrollButton?: boolean;
  unreadCount?: number;
  onScrollToBottom?: () => void;
  onLoadOlder: () => void;
  onOpenWorkspace: (workspaceId: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onDraftChange: (value: string) => void;
  onQuote?: (quote: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => void;
  onUpdateQuoteNote?: (localId: string, note: string) => void;
  onRemoveQuote?: (localId: string) => void;
  onClearQuotes?: () => void;
  onQuoteFocusHandled?: () => void;
  onPromoteQueued?: (item: PendingQueueItem) => void;
  onCancelEditQueued?: (item: PendingQueueItem) => void;
  onForwarded?: () => void;
  onOpenDesktop?: () => Promise<void>;
  alternativeActions?: PrivateSlashAlternativeHandlers;
  onSend: (
    attachments?: ChatAttachmentItem[],
    commandMode?: PrivateCommandMode,
    overrideText?: string,
    busyMode?: BusySendMode,
  ) => Promise<boolean> | boolean | void;
  onStatus: (text: string, error?: boolean) => void;
}

function MediaKindIcon({ kind }: { kind: SecretaryMediaAttachment["kind"] }) {
  if (kind === "audio") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <path d="M3 6.5v3" />
        <path d="M6.25 4v8" />
        <path d="M9.75 5.25v5.5" />
        <path d="M13 6.5v3" />
      </svg>
    );
  }
  if (kind === "image") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="2.75" width="12" height="10.5" rx="1.75" />
        <circle cx="5.75" cy="6.25" r="1" />
        <path d="m14 10.6-3.1-3.1L5.4 13" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2.25h5.25L12.5 5.5v8.25H4z" />
      <path d="M9 2.25V5.75h3.5" />
    </svg>
  );
}

const SecretaryMediaItemRow = memo(function SecretaryMediaItemRow({
  item,
  onFileLink,
}: {
  item: SecretaryMediaAttachment;
  onFileLink?: (file: FileLinkTarget) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { full, display } = useMemo(
    () => formatMediaFilename(item),
    [item.kind, item.filename],
  );
  const meta = useMemo(
    () => formatMediaMeta(item),
    [item.kind, item.filename, item.mimeType, item.bytes, item.durationSec, item.width, item.height],
  );
  const transcript = item.transcript?.trim() ?? "";
  const longTranscript = useMemo(() => isTranscriptLong(transcript), [transcript]);
  const canPreview = Boolean(item.path && onFileLink);

  const headerContent = (
    <>
      <span className="wsp-media-icon" data-kind={item.kind} aria-hidden="true">
        <MediaKindIcon kind={item.kind} />
      </span>
      <span className="wsp-media-main">
        <span className="wsp-media-name" title={full}>
          {display}
        </span>
        {(meta.badge || meta.details.length > 0) && (
          <span className="wsp-media-meta">
            {meta.badge && <span className="wsp-media-badge">{meta.badge}</span>}
            {meta.details.map((part, idx) => (
              <span key={`${part}-${idx}`} className="wsp-media-meta-item">
                {part}
              </span>
            ))}
          </span>
        )}
      </span>
      {canPreview && (
        <span className="wsp-media-cue" aria-hidden="true">
          <span>{t("written.media.preview", "预览")}</span>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 4l4 4-4 4" />
          </svg>
        </span>
      )}
    </>
  );

  return (
    <div className="wsp-media-item" role="listitem" data-kind={item.kind}>
      {canPreview ? (
        <button
          type="button"
          className="wsp-media-card is-clickable"
          data-kind={item.kind}
          aria-label={`预览 ${full}`}
          onClick={() => onFileLink!({ path: item.path!, label: full })}
        >
          {headerContent}
        </button>
      ) : (
        <div className="wsp-media-card" data-kind={item.kind}>
          {headerContent}
        </div>
      )}
      {transcript && (
        <div className="wsp-media-transcript" data-expanded={expanded ? "true" : "false"}>
          <span className="wsp-media-transcript-label">{t("written.media.transcript", "语音转文字")}</span>
          <p className={`wsp-media-transcript-text${longTranscript && !expanded ? " is-clamped" : ""}`}>
            {transcript}
          </p>
          {longTranscript && (
            <button
              type="button"
              className="wsp-media-transcript-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? t("written.action.collapse", "收起") : t("written.media.expandAll", "展开全文")}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

const SecretaryMediaStrip = memo(function SecretaryMediaStrip({
  items,
  onFileLink,
}: {
  items: readonly SecretaryMediaAttachment[];
  onFileLink?: (file: FileLinkTarget) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="wsp-media-strip" role="list" aria-label="媒体与文件附件">
      {items.map((item, idx) => (
        <SecretaryMediaItemRow key={`${item.id}:${idx}`} item={item} onFileLink={onFileLink} />
      ))}
    </div>
  );
});

function buildGotoAction(
  workspaceId: string | undefined,
  groupName: string | undefined,
  onOpenWorkspace: (workspaceId: string) => void,
): NoticeGotoAction | undefined {
  if (!workspaceId) return undefined;
  return {
    workspaceId,
    label: t("written.sec.chat.gotoGroup", "前往「{name}」", { name: groupName || workspaceId }),
    onOpen: onOpenWorkspace,
  };
}

const SecretaryPatrolRunCard = memo(function SecretaryPatrolRunCard({
  day,
  older,
  latest,
  quoteFlashed,
  onHideNoticeCategory,
}: {
  day?: string;
  older: readonly SecretaryMessage[];
  latest: SecretaryMessage;
  quoteFlashed: boolean;
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
}) {
  const locale = useUiLocale();
  const parsed = useMemo(() => parsePatrolMessage(latest.text), [latest.text, locale]);
  const olderEntries = useMemo<Tier1DrawerEntry[]>(
    () =>
      older.map((item) => ({
        id: item.id,
        msgId: item.id,
        ts: item.ts,
        text: parsePatrolMessage(item.text).summary,
      })),
    [older, locale],
  );
  const detailDrawer = useMemo(
    () =>
      parsed.detailText
        ? {
            entries: [
              {
                id: `${latest.id}:detail`,
                ts: latest.ts,
                text: parsed.detailText,
                rawPre: true,
              },
            ],
            collapsedLabel: t("written.sec.chat.showDetail", "查看详情"),
            expandedLabel: t("written.sec.chat.hideDetail", "收起详情"),
          }
        : undefined,
    [latest.id, latest.ts, parsed.detailText, locale],
  );

  return (
    <SystemNoticeTier1Strip
      msgId={older.length === 0 ? latest.id : undefined}
      scrollAnchorId={older.length > 0 ? latest.id : undefined}
      day={day}
      subtype="patrol"
      styleVariant={parsed.tone === "warn" ? "warn-hint" : "default"}
      icon={parsed.tone === "warn" ? "dot-warn" : "dot"}
      summary={parsed.summary}
      secondaryBadge={{
        label: t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉"),
        tone: "muted",
      }}
      ts={latest.ts}
      highlighted={quoteFlashed}
      olderSection={
        older.length > 0
          ? {
              count: older.length,
              collapsedLabel: t("written.sec.chat.showOlderPatrols", "已收纳 {count} 条较早巡检", {
                count: older.length,
              }),
              expandedLabel: t("written.sec.chat.hideOlderPatrols", "收起较早巡检（{count} 条）", {
                count: older.length,
              }),
              entries: olderEntries,
            }
          : undefined
      }
      drawer={detailDrawer}
      hideAction={buildSystemNoticeHideAction("routine", onHideNoticeCategory)}
    />
  );
});

const SecretaryActionBatchCard = memo(function SecretaryActionBatchCard({
  day,
  items,
  latest,
  quoteFlashed,
  onOpenWorkspace,
  onFileLink,
  onExternalLink,
  onHideNoticeCategory,
}: {
  day?: string;
  items: readonly SecretaryMessage[];
  latest: SecretaryMessage;
  quoteFlashed: boolean;
  onOpenWorkspace: (workspaceId: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
}) {
  const locale = useUiLocale();
  const subSummary = useMemo(() => summarizeActionBatchCategories(items), [items, locale]);
  const entries = useMemo<Tier1DrawerEntry[]>(
    () =>
      items.map((item) => ({
        id: item.id,
        msgId: item.id,
        ts: item.ts,
        text: linkifyActionResultText(item.text),
        goto: buildGotoAction(item.actionResult?.workspaceId, item.actionResult?.groupName, onOpenWorkspace),
      })),
    [items, onOpenWorkspace, locale],
  );

  return (
    <SystemNoticeTier1Strip
      scrollAnchorId={latest.id}
      day={day}
      subtype="action-auto-batch"
      styleVariant="default"
      icon="check"
      summary={t("written.sn.autoFoldTitle", "已自动执行 {count} 项操作", { count: items.length })}
      subSummary={subSummary}
      ts={latest.ts}
      highlighted={quoteFlashed}
      drawer={{
        entries,
        collapsedLabel: t("written.sn.viewDetail", "展开明细"),
        expandedLabel: t("written.sn.hideDetail", "收起明细"),
        wholeStripInteractive: true,
        numbered: true,
      }}
      markdown={{ onFileLink, onExternalLink }}
      hideAction={buildSystemNoticeHideAction("collab", onHideNoticeCategory)}
    />
  );
});

const SecretaryScheduledRunCard = memo(function SecretaryScheduledRunCard({
  day,
  items,
  latest,
  quoteFlashed,
  onFileLink,
  onExternalLink,
  onHideNoticeCategory,
}: {
  day?: string;
  items: readonly SecretaryMessage[];
  latest: SecretaryMessage;
  quoteFlashed: boolean;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
}) {
  useUiLocale();
  const entries = useMemo<Tier1DrawerEntry[]>(
    () =>
      items.map((item) => ({
        id: item.id,
        msgId: item.id,
        ts: item.ts,
        text: item.text,
      })),
    [items],
  );

  return (
    <SystemNoticeTier1Strip
      scrollAnchorId={latest.id}
      day={day}
      subtype="scheduled-task-batch"
      styleVariant="schedule"
      icon="clock"
      badge={{ label: t("written.sn.badge.scheduledTask", "定时任务"), tone: "info" }}
      summary={t("written.sn.scheduledFoldTitle", "已触发 {count} 次定时任务", { count: items.length })}
      ts={latest.ts}
      highlighted={quoteFlashed}
      drawer={{
        entries,
        collapsedLabel: t("written.sn.viewDetail", "展开明细"),
        expandedLabel: t("written.sn.hideDetail", "收起明细"),
        wholeStripInteractive: true,
        numbered: true,
      }}
      markdown={{ onFileLink, onExternalLink }}
      hideAction={buildSystemNoticeHideAction("routine", onHideNoticeCategory)}
    />
  );
});

const SecretarySystemNoticeCard = memo(function SecretarySystemNoticeCard({
  msg,
  classification,
  attachmentScope,
  day,
  quoteFlashed,
  onOpenWorkspace,
  onFileLink,
  onExternalLink,
  onOpenLightbox,
  onHideNoticeCategory,
}: {
  msg: SecretaryMessage;
  classification: SecretaryNoticeClassification;
  attachmentScope: AttachmentScope;
  day?: string;
  quoteFlashed: boolean;
  onOpenWorkspace: (workspaceId: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onOpenLightbox: (images: readonly ChatAttachmentItem[], index: number) => void;
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
}) {
  useUiLocale();
  const hideAction = buildSystemNoticeHideAction(
    resolveSecretaryNoticeHideCategory(classification),
    onHideNoticeCategory,
  );
  const markdown = useMemo(
    () => ({ onFileLink, onExternalLink }),
    [onFileLink, onExternalLink],
  );
  const mediaChildren =
    (msg.attachments && msg.attachments.length > 0) || (msg.mediaAttachments && msg.mediaAttachments.length > 0) ? (
      <>
        {msg.attachments && msg.attachments.length > 0 && (
          <ScopedAttachmentGallery
            scope={attachmentScope}
            attachments={msg.attachments}
            onOpenLightbox={onOpenLightbox}
          />
        )}
        {msg.mediaAttachments && msg.mediaAttachments.length > 0 && (
          <SecretaryMediaStrip items={msg.mediaAttachments} onFileLink={onFileLink} />
        )}
      </>
    ) : null;

  // Tier 1 · Single process trace strips (single auto-action, manual-action, single scheduled-task)
  if (classification.tier === 1) {
    if (classification.subtype === "scheduled-task") {
      const summary = truncateSingleLine(msg.text, 64) || t("written.sn.badge.scheduledTask", "定时任务");
      return (
        <SystemNoticeTier1Strip
          msgId={msg.id}
          day={day}
          subtype="scheduled-task"
          styleVariant="schedule"
          icon="clock"
          badge={{ label: t("written.sn.badge.scheduledTask", "定时任务"), tone: "info" }}
          summary={summary}
          ts={msg.ts}
          highlighted={quoteFlashed}
          drawer={
            msg.text.trim().length > 0
              ? {
                  entries: [{ id: `${msg.id}:prompt`, ts: msg.ts, text: msg.text }],
                  collapsedLabel: t("written.sn.viewDetail", "展开明细"),
                  expandedLabel: t("written.sn.hideDetail", "收起明细"),
                  wholeStripInteractive: true,
                }
              : undefined
          }
          hideAction={hideAction}
          markdown={markdown}
        />
      );
    }

    const isManual = classification.subtype === "action-manual";
    const linked = linkifyActionResultText(msg.text);
    const needsDetail = Array.from(msg.text.trim()).length > 76 || msg.text.includes("\n");
    const goto = buildGotoAction(msg.actionResult?.workspaceId, msg.actionResult?.groupName, onOpenWorkspace);

    return (
      <SystemNoticeTier1Strip
        msgId={msg.id}
        day={day}
        subtype={classification.subtype}
        styleVariant={isManual ? "manual-ok" : "default"}
        icon="check"
        badge={
          isManual
            ? { label: t("written.sn.badge.manualApproved", "已手动批准执行"), tone: "ok" }
            : undefined
        }
        summary={
          needsDetail ? (
            truncateSingleLine(msg.text, 72)
          ) : (
            <MarkdownContent
              text={linked}
              variant="chat"
              className="sn-t1-inline-md"
              onFileLink={onFileLink}
              onExternalLink={onExternalLink}
            />
          )
        }
        ts={msg.ts}
        highlighted={quoteFlashed}
        goto={goto}
        hideAction={hideAction}
        drawer={
          needsDetail
            ? {
                entries: [{ id: `${msg.id}:detail`, ts: msg.ts, text: linked }],
                collapsedLabel: t("written.sn.viewDetail", "展开明细"),
                expandedLabel: t("written.sn.hideDetail", "收起明细"),
              }
            : undefined
        }
        markdown={markdown}
      />
    );
  }

  // Tier 2 · Collaboration & Handoff Light Cards (Fixed width min(100%, 40rem))
  if (classification.tier === 2) {
    let source = t("written.sn.genericSystem", "系统提示");
    let seat: string | undefined;
    let badge: { label: string; tone: "gold" | "info" | "muted" } | undefined;
    let goto: NoticeGotoAction | undefined;

    if (classification.subtype === "group-reply") {
      source = msg.groupReply?.groupName || t("written.sec.chat.groupReply", "群消息回复");
      seat = msg.groupReply?.fromName;
      badge =
        msg.groupReply?.via === "mention"
          ? { label: t("written.sec.groupMentionBadge", "群聊 @ 你"), tone: "gold" }
          : { label: t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉"), tone: "muted" };
      goto = buildGotoAction(msg.groupReply?.workspaceId, msg.groupReply?.groupName, onOpenWorkspace);
    } else if (classification.subtype === "team-plan") {
      const legacyMatch = !msg.kind ? LEGACY_TEAM_PLAN_RE.exec(msg.text.trim()) : null;
      const groupName = msg.teamProposal?.groupName ?? legacyMatch?.[1];
      source = groupName
        ? t("written.sec.chat.teamPlanWithGroup", "组队方案 · {group}", { group: groupName })
        : t("written.sec.chat.teamPlan", "组队方案");
      seat = msg.teamProposal?.proposedByName
        ? msg.teamProposal.memberCount
          ? `${msg.teamProposal.proposedByName} · ${t("written.groups.memberCount", "{n} 名成员", { n: msg.teamProposal.memberCount })}`
          : msg.teamProposal.proposedByName
        : undefined;
      badge = { label: t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉"), tone: "gold" };
      goto = buildGotoAction(msg.teamProposal?.workspaceId, msg.teamProposal?.groupName, onOpenWorkspace);
    } else if (classification.subtype === "boundary-approval") {
      const groupName = BOUNDARY_GROUP_NAME_RE.exec(msg.text.trim())?.[1];
      source = groupName
        ? t("written.sec.chat.boundaryApprovalWithGroup", "边界权限申请 · {group}", { group: groupName })
        : t("written.sec.chat.boundaryApproval", "边界权限申请");
      badge = { label: t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉"), tone: "gold" };
      goto = msg.boundaryApproval?.workspaceId
        ? buildGotoAction(
            msg.boundaryApproval.workspaceId,
            groupName || t("written.relay.defaultWorkspace", "工作区"),
            onOpenWorkspace,
          )
        : undefined;
    } else if (classification.subtype === "recovery") {
      source = t("written.sec.chat.recovery", "重启恢复交接");
      badge = { label: t("written.sec.chat.recoveryTag", "运行时交接"), tone: "info" };
    }

    return (
      <SystemNoticeTier2Card
        msgId={msg.id}
        day={day}
        variant={classification.variant === "handoff" ? "handoff" : "collab"}
        subtype={classification.subtype}
        source={source}
        seat={seat}
        badge={badge}
        ts={msg.ts}
        bodyText={msg.text}
        collapsible={isLongNoticeBody(msg.text)}
        highlighted={quoteFlashed}
        goto={goto}
        hideAction={hideAction}
        markdown={markdown}
      >
        {mediaChildren}
      </SystemNoticeTier2Card>
    );
  }

  // Tier 3 · Alert & Error Highlight Cards (NEVER folded)
  if (classification.tier === 3) {
    const level: "warn" | "error" = classification.variant === "warn" ? "warn" : "error";
    let badge = t("written.sec.chat.actionStatusFailed", "执行失败");
    let title = t("written.sec.chat.actionResult", "执行回执");
    let bodyText = msg.text;
    let goto: NoticeGotoAction | undefined;

    if (classification.subtype === "action-failed") {
      badge = t("written.sec.chat.actionStatusFailed", "执行失败");
      title = msg.actionResult?.groupName
        ? `${t("written.sec.chat.actionResult", "执行回执")} · ${msg.actionResult.groupName}`
        : t("written.sec.chat.actionResult", "执行回执");
      bodyText = linkifyActionResultText(msg.text);
      goto = buildGotoAction(msg.actionResult?.workspaceId, msg.actionResult?.groupName, onOpenWorkspace);
    } else if (classification.subtype === "turn-failed") {
      badge = t("written.sn.badge.turnFailed", "回合失败");
      title = t("written.sn.turnFailedTitle", "回合执行失败 · 秘书会话异常中断");
    } else if (classification.subtype === "channel-delivery-failed") {
      badge = t("written.channel.deliveryFailedTag", "回推失败");
      title = t("written.channel.deliveryFailedAuthor", "外部渠道回推失败");
      bodyText = formatLocalizedChannelDeliveryBody(msg);
    } else if (classification.subtype === "channel-delivery-warning") {
      badge = t("written.channel.deliveryWarningTag", "回推提示");
      title = t("written.channel.deliveryWarningAuthor", "外部渠道回推提示");
      bodyText = formatLocalizedChannelDeliveryBody(msg);
    } else if (classification.subtype === "escalation") {
      badge = t("written.sn.badge.escalation", "超时升级");
      title = msg.escalation?.groupName
        ? t("written.sec.chat.escalationWithGroup", "超时空闲提醒 · {group}", {
            group: msg.escalation.groupName,
          })
        : t("written.sec.chat.escalation", "超时空闲提醒");
      goto = buildGotoAction(msg.escalation?.workspaceId, msg.escalation?.groupName, onOpenWorkspace);
    } else if (classification.subtype === "quota-low" || classification.subtype === "quota-exhausted") {
      const exhausted = classification.subtype === "quota-exhausted";
      badge = exhausted
        ? t("written.quota.alertTagExhausted", "额度耗尽告警")
        : t("written.quota.alertTagLow", "低额度提醒");
      title = t("written.quota.alertAuthor", "额度预警");
      bodyText = msg.quotaAlert ? formatLocalizedQuotaAlertBody(msg.quotaAlert) : msg.text;
    }

    return (
      <SystemNoticeTier3AlertCard
        msgId={msg.id}
        day={day}
        level={level}
        subtype={classification.subtype}
        badge={badge}
        title={title}
        ts={msg.ts}
        bodyText={bodyText}
        highlighted={quoteFlashed}
        goto={goto}
        hideAction={hideAction}
        markdown={markdown}
      >
        {mediaChildren}
      </SystemNoticeTier3AlertCard>
    );
  }

  // Tier 4 · Rejected / Cancelled / Interrupted Quiet Dashed Strip
  const isInterrupted = classification.subtype === "turn-interrupted";
  const goto = isInterrupted
    ? undefined
    : buildGotoAction(msg.actionResult?.workspaceId, msg.actionResult?.groupName, onOpenWorkspace);
  return (
    <SystemNoticeTier4QuietStrip
      msgId={msg.id}
      day={day}
      subtype={classification.subtype}
      badge={
        isInterrupted
          ? t("written.sn.badge.turnInterrupted", "已中断")
          : t("written.sec.chat.actionStatusRejected", "已拒绝")
      }
      ts={msg.ts}
      bodyText={isInterrupted ? msg.text : linkifyActionResultText(msg.text)}
      highlighted={quoteFlashed}
      goto={goto}
      markdown={markdown}
    />
  );
});

interface SecretaryMessageRowProps {
  msg: SecretaryMessage;
  attachmentScope: AttachmentScope;
  day?: string;
  secretaryName: string;
  secretaryAvatar?: string;
  queueBadgeTone?: "working" | "waiting";
  queueBadgeLabel?: string;
  quoteFlashed: boolean;
  actionsOpen: boolean;
  canReply: boolean;
  forwardTargets?: ForwardTargets;
  onOpenWorkspace: (workspaceId: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onQuote?: (quote: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => void;
  onJumpToQuote: (quote: MessageQuote) => void;
  onForwardOpenChange: (messageId: string, open: boolean) => void;
  onForwarded?: () => void;
  onStatus: (text: string, error?: boolean) => void;
  onOpenLightbox: (images: readonly ChatAttachmentItem[], index: number) => void;
}

const SecretaryMessageRow = memo(function SecretaryMessageRow({
  msg,
  attachmentScope,
  day,
  secretaryName,
  secretaryAvatar,
  queueBadgeTone,
  queueBadgeLabel,
  quoteFlashed,
  actionsOpen,
  canReply,
  forwardTargets,
  onOpenWorkspace,
  onFileLink,
  onExternalLink,
  onQuote,
  onJumpToQuote,
  onForwardOpenChange,
  onForwarded,
  onStatus,
  onOpenLightbox,
}: SecretaryMessageRowProps) {
  useUiLocale();
  const isUser = msg.role === "user";
  const role = isUser ? "user" : "assistant";
  const author = resolveSecretaryMessageAuthor(msg, secretaryName);
  let gotoWs: { id: string; name: string } | null = null;
  let audienceBadge: {
    label: string;
    tone: SecretaryAudienceBadgeTone;
  } | null = null;
  const channelSourceBadge = (() => {
    if (!isUser || !msg.channelSource) return null;
    const src = msg.channelSource;
    const account = src.accountLabel?.trim();
    const label = account
      ? t("written.channel.sourceFromAccount", "来自 {channel} · {account}", {
          channel: src.channelName,
          account,
        })
      : t("written.channel.sourceFrom", "来自 {channel}", { channel: src.channelName });
    const title = [
      label,
      src.senderName?.trim()
        ? t("written.channel.senderTitle", "发送者：{sender}", { sender: src.senderName.trim() })
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return { label, title };
  })();
  const dispatchSourceBadge = (() => {
    if (!isUser || !msg.dispatchSource) return null;
    const src = msg.dispatchSource;
    const name = src.secretaryName.trim() || t("written.sec.dispatch.chiefFallback", "秘书长");
    const label = t("written.sec.dispatch.fromChiefTag", "来自秘书长交办");
    const title = t("written.sec.dispatch.fromChiefTitle", "来自秘书长交办 · {name}", { name });
    return { label, title };
  })();

  if (!isUser && msg.kind === "escalation") {
    if (msg.escalation?.workspaceId) {
      gotoWs = { id: msg.escalation.workspaceId, name: msg.escalation.groupName };
    }
    audienceBadge = { label: t("written.sec.chat.needAttention", "需您关注"), tone: "user-action" };
  }

  return (
    <TranscriptMessage
      role={role}
      day={day}
      showByline
      dataMsgId={msg.id}
      quoteFlashed={quoteFlashed}
      actionsOpen={actionsOpen}
      avatar={
        !isUser ? (
          <AvatarBadge src={secretaryAvatar} name={secretaryName} size="m" tone="gold" className="spt-avatar" />
        ) : undefined
      }
      author={author}
      meta={
        <>
          {queueBadgeTone && queueBadgeLabel && (
            <StatusBadge tone={queueBadgeTone} plain>
              {queueBadgeLabel}
            </StatusBadge>
          )}
          {channelSourceBadge && (
            <span className="wsp-channel-source-tag" title={channelSourceBadge.title}>
              {channelSourceBadge.label}
            </span>
          )}
          {dispatchSourceBadge && (
            <span className="wsp-channel-source-tag" title={dispatchSourceBadge.title}>
              {dispatchSourceBadge.label}
            </span>
          )}
          {audienceBadge && (
            <span className={`wsp-audience-tag is-${audienceBadge.tone}`}>
              {audienceBadge.label}
            </span>
          )}
          <time className="spt-time" dateTime={msg.ts}>
            {formatTime(msg.ts)}
          </time>
        </>
      }
      beforeBody={
        msg.quotes?.length ? (
          <TranscriptQuoteList quotes={msg.quotes} onJump={onJumpToQuote} />
        ) : undefined
      }
      actions={
        <MessageActionsBar
          source={{
            author,
            originLabel: `秘书「${secretaryName}」`,
            seq: msg.seq,
            text: msg.text,
            quotes: msg.quotes,
            quoteOnly: msg.xQuoteOnly,
          }}
          rawText={msg.text}
          forwardTargets={forwardTargets}
          canReply={canReply && Boolean(onQuote)}
          onReply={
            onQuote
              ? () =>
                  onQuote(
                    {
                      messageId: msg.id,
                      seq: msg.seq,
                      author,
                      excerpt: msg.text,
                      whole: true,
                    },
                    false,
                  )
              : undefined
          }
          onForwardOpenChange={(open) => onForwardOpenChange(msg.id, open)}
          onForwarded={onForwarded}
          onStatus={onStatus}
        />
      }
      footer={
        gotoWs ? (
          <div className="written-msg-footer wsp-msg-footer">
            <Button
              size="small"
              variant="quiet"
              className="wsp-goto-btn"
              title={t("written.sec.chat.gotoGroup", "前往「{name}」", { name: gotoWs.name || gotoWs.id })}
              onClick={() => onOpenWorkspace(gotoWs.id)}
            >
              <span className="wsp-goto-label">
                {t("written.sec.chat.gotoGroup", "前往「{name}」", { name: gotoWs.name || gotoWs.id })}
              </span>
            </Button>
          </div>
        ) : undefined
      }
    >
      {!(msg.xQuoteOnly && msg.quotes?.length) &&
        !(msg.xAttachmentOnly && hasVisibleAttachments(msg)) &&
        (msg.text.trim().length > 0 || !hasVisibleAttachments(msg)) && (
        <MarkdownContent
          text={msg.text}
          variant="chat"
          className="spt-text"
          onFileLink={onFileLink}
          onExternalLink={onExternalLink}
        />
      )}
      {msg.attachments && msg.attachments.length > 0 && (
        <ScopedAttachmentGallery
          scope={attachmentScope}
          attachments={msg.attachments}
          onOpenLightbox={onOpenLightbox}
        />
      )}
      {msg.mediaAttachments && msg.mediaAttachments.length > 0 && (
        <SecretaryMediaStrip
          items={msg.mediaAttachments}
          onFileLink={onFileLink}
        />
      )}
    </TranscriptMessage>
  );
});

export function SecretaryChatList({
  scrollRef,
  secretaryId,
  identityScopeKey,
  secretaryName,
  secretaryAvatar,
  identities,
  primarySeatAvatar,
  messages,
  allMessages,
  hideSystemNotices = true,
  hiddenSystemCount = 0,
  onHideNoticeCategory,
  onShowSystemNotices,
  hasMore,
  loadingMore,
  activeBusy,
  activeRunning = false,
  canSteer = false,
  canInterrupt = false,
  activeTurn,
  queuedTurns = [],
  queueBusyKey = null,
  focusComposerSignal = 0,
  liveTurn,
  tuiHistory,
  nativeCommands,
  canSend,
  sending,
  runningCommand,
  draft,
  quotes = [],
  focusQuoteId = null,
  forwardTargets,
  managedOverview,
  inactiveGroupReasons,
  onRefreshOverview,
  onScroll,
  onBeforeProgressiveExpand,
  onProgressiveRenderedCountChange,
  restoringAnchor = false,
  showScrollButton = false,
  unreadCount = 0,
  onScrollToBottom,
  onLoadOlder,
  onOpenWorkspace,
  onFileLink,
  onExternalLink,
  onDraftChange,
  onQuote,
  onUpdateQuoteNote,
  onRemoveQuote,
  onClearQuotes,
  onQuoteFocusHandled,
  onPromoteQueued,
  onCancelEditQueued,
  onForwarded,
  onOpenDesktop,
  alternativeActions,
  onSend,
  onStatus,
}: SecretaryChatListProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const { identities: ctxIdentities } = useWrittenIdentityContext();
  const effectiveIdentities = identities ?? ctxIdentities;
  const orderedMessages = useMemo(
    () =>
      sortSequencedChatByAnchor(
        messages,
        (m) => (m.role === "secretary" ? 2 : m.role === "system" && typeof m.anchorSeq === "number" ? 1 : 0),
        { isUserInterjection: (m) => m.role === "user" },
      ),
    [messages],
  );
  const sessionKey = `secretary:${secretaryId}`;
  const effectiveLiveTurn: SessionLiveTurn | null =
    liveTurn ?? (activeRunning && !sending ? { messageId: "pending", role: "assistant", parts: [], status: "running" } : null);

  const minRequiredCount = useMemo(() => {
    if (orderedMessages.length === 0) return 0;
    let needed = 0;
    const saved = readChatScrollAnchor(sessionKey);
    if (saved && !saved.atBottom && saved.anchorId) {
      const visibleIds = orderedMessages.map((m) => m.id);
      const allIds = (allMessages ?? messages).map((m) => m.id);
      const activeAnchorId = resolveVisibleAnchorId(saved.anchorId, visibleIds, allIds);
      if (activeAnchorId) {
        const idx = orderedMessages.findIndex((m) => m.id === activeAnchorId);
        if (idx >= 0) needed = Math.max(needed, orderedMessages.length - idx + 6);
      }
    }
    if (typeof effectiveLiveTurn?.anchorSeq === "number" && Number.isFinite(effectiveLiveTurn.anchorSeq)) {
      const idx = orderedMessages.findIndex((m) => m.seq >= effectiveLiveTurn.anchorSeq!);
      if (idx >= 0) needed = Math.max(needed, orderedMessages.length - idx + 2);
    }
    return needed;
  }, [orderedMessages, allMessages, messages, sessionKey, effectiveLiveTurn?.anchorSeq]);

  const progressive = useProgressiveChatWindow({
    sessionKey,
    totalCount: orderedMessages.length,
    oldestItemKey: orderedMessages[0]?.id ?? null,
    firstPaintCount: DEFAULT_CHAT_FIRST_PAINT_COUNT,
    steadyCount: Infinity,
    minRequiredCount,
    itemChars: (index) => orderedMessages[orderedMessages.length - 1 - index].text.length,
    scrollRef,
    onBeforeExpand: onBeforeProgressiveExpand,
  });

  const renderedMessages = useMemo(() => {
    const start = Math.max(0, orderedMessages.length - progressive.visibleCount);
    return start === 0 ? orderedMessages : orderedMessages.slice(start);
  }, [orderedMessages, progressive.visibleCount]);

  useEffect(() => {
    onProgressiveRenderedCountChange?.(renderedMessages.length);
  }, [renderedMessages.length, onProgressiveRenderedCountChange]);

  const renderItems = useMemo(
    () => segmentSecretaryTimelineItems(renderedMessages, formatDay),
    [renderedMessages, locale],
  );
  const queuedPosByMsgId = useMemo(() => {
    const map = new Map<string, number>();
    for (const q of queuedTurns) map.set(q.messageId, q.position);
    return map;
  }, [queuedTurns]);
  const pendingQueueItems = useMemo<PendingQueueItem[]>(
    () =>
      queuedTurns.map((q) => ({
        key: q.messageId,
        position: q.position,
        text: q.text,
        canInterrupt: q.canInterrupt,
      })),
    [queuedTurns],
  );
  const [quoteFlashedId, setQuoteFlashedId] = useState<string | null>(null);
  const [openActionsMsgId, setOpenActionsMsgId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ images: readonly ChatAttachmentItem[]; index: number } | null>(null);
  useEffect(() => {
    setLightbox(null);
  }, [secretaryId]);
  const attachmentScope = useMemo<AttachmentScope>(() => ({ scope: "secretary", secretaryId }), [secretaryId]);
  const handleOpenLightbox = useCallback((images: readonly ChatAttachmentItem[], index: number) => {
    setLightbox({ images, index });
  }, []);
  const flashTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<{ quote: MessageQuote; stepsLeft: number } | null>(null);

  useEffect(() => () => {
    clearTransientQuoteHighlight();
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const msgById = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  const resolveSelectionMessage = useCallback(
    (messageId: string) => {
      const m = msgById.get(messageId);
      if (!m || m.role === "system") return null;
      return { seq: m.seq, author: resolveSecretaryMessageAuthor(m, secretaryName) };
    },
    [msgById, secretaryName],
  );

  const handleForwardOpenChange = useCallback((messageId: string, open: boolean) => {
    setOpenActionsMsgId((cur) => (open ? messageId : cur === messageId ? null : cur));
  }, []);

  const jumpToQuote = useStableCallback((quote: MessageQuote) => {
    const index = orderedMessages.findIndex((m) => m.id === quote.messageId);
    if (index >= 0 && !progressive.showItem(index)) {
      pendingJumpRef.current = { quote, stepsLeft: 1 };
      return;
    }
    const existing = findMessageElement(scrollRef.current, quote.messageId);
    if (existing) {
      pendingJumpRef.current = null;
      highlightQuotedTarget(existing, quote, flashTimerRef, setQuoteFlashedId);
      return;
    }
    if (hasMore && !loadingMore) {
      pendingJumpRef.current = { quote, stepsLeft: MAX_JUMP_LOAD_STEPS };
      onLoadOlder();
      return;
    }
    onStatus("原消息已不在当前记录中。");
  });

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || loadingMore) return;
    const index = orderedMessages.findIndex((m) => m.id === pending.quote.messageId);
    if (index >= 0 && !progressive.showItem(index)) return;
    const found = findMessageElement(scrollRef.current, pending.quote.messageId);
    if (found) {
      pendingJumpRef.current = null;
      highlightQuotedTarget(found, pending.quote, flashTimerRef, setQuoteFlashedId);
      return;
    }
    if (pending.stepsLeft > 1 && hasMore) {
      pendingJumpRef.current = { quote: pending.quote, stepsLeft: pending.stepsLeft - 1 };
      onLoadOlder();
      return;
    }
    pendingJumpRef.current = null;
    onStatus("未找到对应原消息（可能超出历史加载范围）。");
  }, [renderedMessages.length, orderedMessages, progressive, loadingMore, hasMore, scrollRef, onLoadOlder, onStatus]);

  const causalGuardOptions = useMemo(() => {
    const source = allMessages ?? messages;
    return {
      allPersistedEntries: source.map((m) => ({ seq: m.seq, id: m.id })),
      hasMore: hasMore || progressive.visibleCount < orderedMessages.length,
      submitting: sending,
      hasActiveRun: activeRunning,
    };
  }, [allMessages, messages, hasMore, progressive.visibleCount, orderedMessages.length, sending, activeRunning]);

  const liveInsertIndex = useMemo(
    () =>
      resolveSequencedLiveTurnIndex(
        renderItems,
        effectiveLiveTurn,
        (item) => {
          if (item.type === "message") {
            return {
              maxSeq: item.msg.seq,
              anchorSeq: item.msg.role === "secretary" ? item.msg.anchorSeq : undefined,
              ids: item.ids,
              isProcessNotice: item.msg.role !== "user",
            };
          }
          if (item.type === "system-notice") {
            return {
              maxSeq: item.msg.seq,
              anchorSeq: typeof item.msg.anchorSeq === "number" ? item.msg.anchorSeq : undefined,
              ids: item.ids,
              isProcessNotice: true,
            };
          }
          return {
            maxSeq: item.maxSeq,
            ids: item.ids,
            isProcessNotice: true,
          };
        },
        causalGuardOptions,
      ),
    [renderItems, effectiveLiveTurn, causalGuardOptions],
  );

  const liveTurnHost = effectiveLiveTurn && liveInsertIndex >= 0 ? (
    <div
      key="live-turn"
      className="written-sec-stream-host"
      id="secretary-stream-box"
      data-live-turn-anchored="true"
    >
      <SessionTranscriptView
        key={`sec-live:${secretaryId}`}
        mode="chat"
        messages={[]}
        liveTurn={effectiveLiveTurn}
        liveAvatar={
          <AvatarBadge
            src={secretaryAvatar}
            name={secretaryName}
            size="m"
            tone="gold"
            className="spt-avatar"
          />
        }
        roleLabels={{ assistant: secretaryName }}
        onOpenDesktop={
          nativeCommands?.openDesktop && onOpenDesktop
            ? async () => {
                try {
                  await onOpenDesktop();
                } catch (err) {
                  onStatus(formatVortexError(err), true);
                }
              }
            : undefined
        }
        onInterrupt={
          activeRunning || activeBusy
            ? canInterrupt && bridge
              ? async () => {
                  try {
                    await bridge.invoke("secretary.session.interrupt", { secretaryId });
                    onStatus("已请求中断当前回合。");
                  } catch (err) {
                    onStatus(formatVortexError(err), true);
                  }
                }
              : alternativeActions?.stop
                ? async () => {
                    try {
                      await alternativeActions.stop!();
                    } catch (err) {
                      onStatus(formatVortexError(err), true);
                    }
                  }
                : undefined
            : undefined
        }
      />
    </div>
  ) : null;

  return (
    <>
      <div className="cs-stage">
        <div
          ref={scrollRef}
          className="written-messages-scroll paper-scroll-body"
          id="secretary-scroll"
          onScroll={onScroll}
        >
        {hasMore && (
          <div className="written-sec-load-more">
            <Button size="small" variant="quiet" disabled={loadingMore} onClick={onLoadOlder}>
              {loadingMore ? t("written.action.loading", "加载中…") : t("written.chat.loadOlder", "加载更早消息")}
            </Button>
          </div>
        )}

        <TranscriptStream
          id="secretary-messages"
          ariaLabel={t("written.sec.chat.streamAria", "秘书私聊消息")}
          className="written-transcript"
        >
          {renderItems.length === 0 && !liveTurnHost ? (
            hideSystemNotices && hiddenSystemCount > 0 ? (
              <div className="written-sys-hidden-empty" data-system-notices-empty="">
                <span>{formatHiddenSystemNoticesSummary(hiddenSystemCount)}</span>
                {onShowSystemNotices && (
                  <Button size="small" variant="quiet" onClick={onShowSystemNotices}>
                    {t("written.chat.showSystemNotices", "显示系统提示")}
                  </Button>
                )}
              </div>
            ) : (
              <p className="spt-empty">
                {t(
                  "written.sec.chat.empty",
                  "这里是你与秘书的独立私聊空间。可直接询问任意项目组进展、文档或让秘书起草群消息。",
                )}
              </p>
            )
          ) : (
            (() => {
              const rows: ReactNode[] = renderItems.map((item) => {
                if (item.type === "patrol-run") {
                  return (
                    <SecretaryPatrolRunCard
                      key={item.key}
                      day={item.day}
                      older={item.older}
                      latest={item.latest}
                      quoteFlashed={Boolean(quoteFlashedId && item.ids.includes(quoteFlashedId))}
                      onHideNoticeCategory={onHideNoticeCategory}
                    />
                  );
                }
                if (item.type === "action-batch") {
                  return (
                    <SecretaryActionBatchCard
                      key={item.key}
                      day={item.day}
                      items={item.items}
                      latest={item.latest}
                      quoteFlashed={Boolean(quoteFlashedId && item.ids.includes(quoteFlashedId))}
                      onOpenWorkspace={onOpenWorkspace}
                      onFileLink={onFileLink}
                      onExternalLink={onExternalLink}
                      onHideNoticeCategory={onHideNoticeCategory}
                    />
                  );
                }
                if (item.type === "scheduled-run") {
                  return (
                    <SecretaryScheduledRunCard
                      key={item.key}
                      day={item.day}
                      items={item.items}
                      latest={item.latest}
                      quoteFlashed={Boolean(quoteFlashedId && item.ids.includes(quoteFlashedId))}
                      onFileLink={onFileLink}
                      onExternalLink={onExternalLink}
                      onHideNoticeCategory={onHideNoticeCategory}
                    />
                  );
                }
                if (item.type === "system-notice") {
                  return (
                    <SecretarySystemNoticeCard
                      key={item.key}
                      msg={item.msg}
                      classification={item.classification}
                      attachmentScope={attachmentScope}
                      day={item.day}
                      quoteFlashed={quoteFlashedId === item.msg.id}
                      onOpenWorkspace={onOpenWorkspace}
                      onFileLink={onFileLink}
                      onExternalLink={onExternalLink}
                      onOpenLightbox={handleOpenLightbox}
                      onHideNoticeCategory={onHideNoticeCategory}
                    />
                  );
                }
                const isSecretaryRow = item.msg.role === "secretary";
                const rowSecretaryName = isSecretaryRow
                  ? item.msg.xAuthorSnapshot?.name?.trim() || secretaryName
                  : secretaryName;
                const rowAvatar = isSecretaryRow
                  ? resolveSnapshotAvatar(
                      item.msg.xAuthorSnapshot,
                      effectiveIdentities,
                      secretaryAvatar,
                      primarySeatAvatar,
                    )
                  : undefined;
                const isUserRow = item.msg.role === "user";
                const isRowActive = isUserRow && Boolean(activeTurn?.messageId && activeTurn.messageId === item.msg.id);
                const rowQueuePos = isUserRow && !isRowActive ? queuedPosByMsgId.get(item.msg.id) : undefined;
                const queueBadgeTone = isRowActive ? "working" : rowQueuePos ? "waiting" : undefined;
                const queueBadgeLabel = isRowActive
                  ? t("written.queue.replyingBadge", "正在回复")
                  : rowQueuePos
                    ? t("written.queue.positionBadge", "排队中 #{n}", { n: rowQueuePos })
                    : undefined;
                return (
                  <SecretaryMessageRow
                    key={item.key}
                    msg={item.msg}
                    attachmentScope={attachmentScope}
                    day={item.day}
                    secretaryName={rowSecretaryName}
                    secretaryAvatar={rowAvatar}
                    queueBadgeTone={queueBadgeTone}
                    queueBadgeLabel={queueBadgeLabel}
                    quoteFlashed={quoteFlashedId === item.msg.id}
                    actionsOpen={openActionsMsgId === item.msg.id}
                    canReply={canSend}
                    forwardTargets={forwardTargets}
                    onOpenWorkspace={onOpenWorkspace}
                    onFileLink={onFileLink}
                    onExternalLink={onExternalLink}
                    onQuote={onQuote}
                    onJumpToQuote={jumpToQuote}
                    onForwardOpenChange={handleForwardOpenChange}
                    onForwarded={onForwarded}
                    onStatus={onStatus}
                    onOpenLightbox={handleOpenLightbox}
                  />
                );
              });
              if (liveTurnHost) {
                const insertAt = Math.max(0, Math.min(liveInsertIndex, rows.length));
                rows.splice(insertAt, 0, liveTurnHost);
              }
              return rows;
            })()
          )}
        </TranscriptStream>

        {onQuote && (
          <SelectionQuoteBar
            containerRef={scrollRef}
            disabled={!canSend}
            resolveMessage={resolveSelectionMessage}
            onQuote={(q) => onQuote(q, true)}
            onStatus={onStatus}
          />
        )}

        {tuiHistory && tuiHistory.messages.length > 0 && (
          <TuiHistoryCard history={tuiHistory} assistantLabel={secretaryName} />
        )}
        </div>
        {restoringAnchor && (
          <div
            role="status"
            aria-live="polite"
            style={{
              position: "absolute",
              top: "10px",
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 4,
              pointerEvents: "none",
              padding: "4px 10px",
              borderRadius: "999px",
              background: "var(--sp-paper-raised)",
              border: "1px solid var(--sp-line-strong)",
              color: "var(--sp-ink-2)",
              fontSize: "12px",
            }}
          >
            <span>{locale === "en" ? "Restoring reading position…" : "正在恢复上次阅读位置…"}</span>
          </div>
        )}
        {onScrollToBottom && (
          <ScrollToBottomButton
            visible={showScrollButton}
            unreadCount={unreadCount}
            onClick={onScrollToBottom}
          />
        )}
      </div>

      <ScopedImageLightbox
        scope={attachmentScope}
        state={lightbox}
        onIndexChange={(nextIndex) => setLightbox((cur) => (cur ? { ...cur, index: nextIndex } : null))}
        onClose={() => setLightbox(null)}
      />

      <AskUserTray scope={`secretary:${secretaryId}`} onStatus={onStatus} />

      <SecretaryComposer
        secretaryId={secretaryId}
        identityScopeKey={identityScopeKey}
        canSend={canSend}
        busy={activeBusy}
        canSteer={canSteer}
        canInterrupt={canInterrupt}
        sending={sending}
        runningCommand={runningCommand}
        draft={draft}
        nativeCommands={nativeCommands}
        quotes={quotes}
        focusQuoteId={focusQuoteId}
        pendingQueue={pendingQueueItems}
        queueBusyKey={queueBusyKey}
        focusComposerSignal={focusComposerSignal}
        managedOverview={managedOverview}
        inactiveGroupReasons={inactiveGroupReasons}
        onRefreshOverview={onRefreshOverview}
        onOpenWorkspace={onOpenWorkspace}
        onDraftChange={onDraftChange}
        onUpdateQuoteNote={onUpdateQuoteNote}
        onRemoveQuote={onRemoveQuote}
        onClearQuotes={onClearQuotes}
        onQuoteFocusHandled={onQuoteFocusHandled}
        onPromoteQueued={onPromoteQueued}
        onCancelEditQueued={onCancelEditQueued}
        onOpenDesktop={onOpenDesktop}
        alternativeActions={alternativeActions}
        onSend={onSend}
        onStatus={onStatus}
      />
    </>
  );
}
