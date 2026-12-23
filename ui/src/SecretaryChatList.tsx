import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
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
  resolveSecretarySystemPresentation,
  type SecretaryAudienceBadgeTone,
} from "./secretary-system-tone.js";
import { LEGACY_PATROL_JSON_RE } from "./system-notice-pref.js";
import { formatHiddenSystemNoticesSummary } from "./SystemNoticeToggle.js";
import { TuiHistoryCard } from "./TuiHistoryCard.js";
import { readChatScrollAnchor, resolveVisibleAnchorId } from "./useChatScrollAnchor.js";
import {
  DEFAULT_CHAT_FIRST_PAINT_COUNT,
  useProgressiveChatWindow,
} from "./useProgressiveChatWindow.js";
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

interface ParsedPatrol {
  summary: string;
  tone: "neutral" | "warn";
  detailText: string | null;
}

const LEGACY_TEAM_PLAN_RE = /^项目组「([^」]+)」.*提交了\s*\d+\s*人组队方案/;
const SYSTEM_TO_SECRETARY_KINDS = new Set<SecretaryMessage["kind"]>([
  "patrol",
  "group-reply",
  "team-plan",
  "escalation",
  "recovery",
]);

function parsePatrolMessage(rawText: string): ParsedPatrol {
  const trimmed = rawText.trim();
  const legacyMatch = LEGACY_PATROL_JSON_RE.exec(trimmed);
  if (legacyMatch) {
    const rawJson = legacyMatch[1];
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        const total = parsed.length;
        const issueCount = parsed.filter((row) => {
          if (!row || typeof row !== "object") return false;
          const item = row as Record<string, unknown>;
          const progress = item.progress as Record<string, unknown> | undefined;
          return Boolean(
            item.error ||
              (Array.isArray(item.problems) && item.problems.length > 0) ||
              (Array.isArray(item.blocked) && item.blocked.length > 0) ||
              progress?.status === "blocked",
          );
        }).length;
        const summary =
          total === 0
            ? "定时巡检 · 无待跟进组（历史记录）"
            : issueCount > 0
              ? `定时巡检 · ${issueCount} 组异常/阻塞（历史记录）`
              : `定时巡检 · ${total} 个项目组正常（历史记录）`;
        return {
          summary,
          tone: issueCount > 0 ? "warn" : "neutral",
          detailText: JSON.stringify(parsed, null, 2),
        };
      }
    } catch {
      // Fallback safely when legacy JSON is truncated or malformed.
    }
    const looksWarn = /"status"\s*:\s*"blocked"|"error"\s*:\s*"|"blocked"\s*:\s*\[\s*"|"problems"\s*:\s*\[\s*\{/.test(rawJson);
    return {
      summary: looksWarn ? "定时巡检 · 发现异常/阻塞（历史记录）" : "定时巡检 · 历史详情记录",
      tone: looksWarn ? "warn" : "neutral",
      detailText: rawJson,
    };
  }

  const chars = Array.from(trimmed);
  const isLong = chars.length > 80 || trimmed.includes("\n");
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() || "定时巡检";
  const summary =
    Array.from(firstLine).length > 60
      ? `${Array.from(firstLine).slice(0, 60).join("")}…`
      : firstLine;
  const tone = /异常|阻塞|失败/.test(trimmed) ? "warn" : "neutral";
  return { summary, tone, detailText: isLong ? trimmed : null };
}

function FoldChevron() {
  return (
    <span className="wsp-chevron" aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <path d="M4 6L8 10L12 6" />
      </svg>
    </span>
  );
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

const PatrolPill = memo(function PatrolPill({ msg }: { msg: SecretaryMessage }) {
  const [detailOpen, setDetailOpen] = useState(false);
  const parsed = useMemo(() => parsePatrolMessage(msg.text), [msg.text]);

  return (
    <div className="wsp-patrol-row" data-tone={parsed.tone} data-patrol-id={msg.id} data-scroll-anchor={msg.id}>
      <div className="wsp-patrol-line">
        <span className="wsp-patrol-rule" aria-hidden="true" />
        <div className="wsp-patrol-pill">
          <span className="wsp-patrol-dot" aria-hidden="true" />
          <span className="wsp-patrol-text" title={parsed.summary}>
            {parsed.summary}
          </span>
          <span className="wsp-audience-tag is-to-secretary">
            {t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉")}
          </span>
          <time className="wsp-patrol-time" dateTime={msg.ts}>
            {formatTime(msg.ts)}
          </time>
          {parsed.detailText && (
            <button
              type="button"
              className="wsp-fold-trigger is-inline"
              aria-expanded={detailOpen}
              onClick={() => setDetailOpen((v) => !v)}
            >
              <span>
                {detailOpen
                  ? t("written.sec.chat.hideDetail", "收起详情")
                  : t("written.sec.chat.showDetail", "查看详情")}
              </span>
              <FoldChevron />
            </button>
          )}
        </div>
        <span className="wsp-patrol-rule" aria-hidden="true" />
      </div>

      {parsed.detailText && (
        <div
          className="wsp-fold-body"
          data-open={detailOpen ? "true" : "false"}
          inert={!detailOpen}
        >
          <div className="wsp-fold-inner">
            <div className="wsp-patrol-raw-wrap">
              <pre className="wsp-patrol-raw">{parsed.detailText}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

const PatrolRunBlock = memo(function PatrolRunBlock({
  day,
  older,
  latest,
}: {
  day?: string;
  older: readonly SecretaryMessage[];
  latest: SecretaryMessage;
}) {
  const [olderOpen, setOlderOpen] = useState(false);

  return (
    <div className="wsp-patrol-block" data-patrol-run-count={older.length + 1}>
      {day && (
        <div className="spt-day" role="separator">
          <span className="spt-day-label">{day}</span>
        </div>
      )}
      {older.length > 0 && (
        <div className="wsp-patrol-row" data-tone="neutral">
          <div className="wsp-patrol-line">
            <span className="wsp-patrol-rule" aria-hidden="true" />
            <button
              type="button"
              className="wsp-fold-trigger"
              aria-expanded={olderOpen}
              onClick={() => setOlderOpen((v) => !v)}
            >
              <span>
                {olderOpen
                  ? t("written.sec.chat.hideOlderPatrols", "收起较早巡检（{count} 条）", { count: older.length })
                  : t("written.sec.chat.showOlderPatrols", "已收纳 {count} 条较早巡检", { count: older.length })}
              </span>
              <FoldChevron />
            </button>
            <span className="wsp-patrol-rule" aria-hidden="true" />
          </div>
          <div
            className="wsp-fold-body"
            data-open={olderOpen ? "true" : "false"}
            inert={!olderOpen}
          >
            <div className="wsp-fold-inner">
              <div className="wsp-patrol-older-list">
                {older.map((item) => (
                  <PatrolPill key={item.id} msg={item} />
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
      <PatrolPill key={latest.id} msg={latest} />
    </div>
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
  const isSystem = msg.role === "system";
  const role = isUser ? "user" : isSystem ? "system" : "assistant";
  let author = resolveSecretaryMessageAuthor(msg, secretaryName);
  let gotoWs: { id: string; name: string } | null = null;
  let audienceBadge: {
    label: string;
    tone: SecretaryAudienceBadgeTone;
  } | null = null;
  const systemPresentation = isSystem ? resolveSecretarySystemPresentation(msg) : null;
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

  if (!isUser && !isSystem && msg.kind === "escalation") {
    if (msg.escalation?.workspaceId) {
      gotoWs = { id: msg.escalation.workspaceId, name: msg.escalation.groupName };
    }
    audienceBadge = { label: t("written.sec.chat.needAttention", "需您关注"), tone: "user-action" };
  } else if (isSystem) {
    if (msg.kind === "escalation") {
      author = msg.escalation?.groupName
        ? t("written.sec.chat.escalationWithGroup", "超时空闲提醒 · {group}", { group: msg.escalation.groupName })
        : t("written.sec.chat.escalation", "超时空闲提醒");
      if (msg.escalation?.workspaceId) {
        gotoWs = { id: msg.escalation.workspaceId, name: msg.escalation.groupName };
      }
    } else if (msg.kind === "group-reply") {
      author = msg.groupReply
        ? `${msg.groupReply.fromName} · ${msg.groupReply.groupName}`
        : t("written.sec.chat.groupReply", "群消息回复");
      if (msg.groupReply?.workspaceId) {
        gotoWs = { id: msg.groupReply.workspaceId, name: msg.groupReply.groupName };
      }
      if (msg.groupReply?.via === "mention") {
        audienceBadge = {
          label: t("written.sec.groupMentionBadge", "群聊 @ 你"),
          tone: "to-secretary",
        };
      }
    } else if (msg.kind === "team-plan") {
      author = msg.teamProposal?.groupName
        ? t("written.sec.chat.teamPlanWithGroup", "组队方案 · {group}", { group: msg.teamProposal.groupName })
        : t("written.sec.chat.teamPlan", "组队方案");
      if (msg.teamProposal?.workspaceId) {
        gotoWs = { id: msg.teamProposal.workspaceId, name: msg.teamProposal.groupName };
      }
    } else if (msg.kind === "action-result") {
      author = t("written.sec.chat.actionResult", "执行回执");
      if (msg.actionResult?.workspaceId) {
        gotoWs = { id: msg.actionResult.workspaceId, name: msg.actionResult.groupName };
      }
      if (systemPresentation?.badge) {
        audienceBadge = systemPresentation.badge;
      }
    } else if (msg.kind === "recovery") {
      author = t("written.sec.chat.recovery", "重启恢复交接");
      if (systemPresentation?.badge) {
        audienceBadge = systemPresentation.badge;
      }
    } else if (msg.kind === "quota-alert") {
      author = t("written.quota.alertAuthor", "额度预警");
      const exhausted = msg.quotaAlert?.level === "exhausted";
      audienceBadge = {
        label: exhausted
          ? t("written.quota.alertTagExhausted", "额度耗尽告警")
          : t("written.quota.alertTagLow", "低额度提醒"),
        tone: exhausted ? "quota-exhausted" : "quota-low",
      };
    } else if (msg.kind === "channel-delivery-failed") {
      author = t("written.channel.deliveryFailedAuthor", "外部渠道回推失败");
      audienceBadge = {
        label: t("written.channel.deliveryFailedTag", "回推失败"),
        tone: "delivery-failed",
      };
    } else {
      const legacyTeam = !msg.kind ? LEGACY_TEAM_PLAN_RE.exec(msg.text.trim()) : null;
      if (legacyTeam) {
        author = t("written.sec.chat.teamPlanWithGroup", "组队方案 · {group}", { group: legacyTeam[1] });
        audienceBadge = { label: t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉"), tone: "to-secretary" };
      }
    }

    if (!audienceBadge && SYSTEM_TO_SECRETARY_KINDS.has(msg.kind)) {
      audienceBadge = { label: t("written.sec.chat.toSecretaryTag", "发给秘书 · 同步知悉"), tone: "to-secretary" };
    }
  }

  return (
    <TranscriptMessage
      role={role}
      day={day}
      showByline
      className={systemPresentation ? systemPresentation.className : undefined}
      dataMsgId={msg.id}
      quoteFlashed={quoteFlashed}
      actionsOpen={actionsOpen}
      avatar={
        !isUser && !isSystem ? (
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
        !isSystem ? (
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
        ) : undefined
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
          text={
            msg.kind === "quota-alert" && msg.quotaAlert
              ? formatLocalizedQuotaAlertBody(msg.quotaAlert)
              : msg.kind === "action-result"
                ? linkifyActionResultText(msg.text)
                : msg.text
          }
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

type RenderChatItem =
  | { type: "message"; key: string; msg: SecretaryMessage; day?: string }
  | { type: "patrol-run"; key: string; day?: string; older: SecretaryMessage[]; latest: SecretaryMessage };

function isPatrolMessage(msg: SecretaryMessage): boolean {
  return (
    msg.kind === "patrol" ||
    (msg.role === "system" && !msg.kind && LEGACY_PATROL_JSON_RE.test(msg.text.trim()))
  );
}

function groupChatItems(messages: readonly SecretaryMessage[]): RenderChatItem[] {
  const items: RenderChatItem[] = [];
  let lastDay = "";
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];
    const day = formatDay(msg.ts);
    const showDay = Boolean(day && day !== lastDay);
    if (day) lastDay = day;

    if (isPatrolMessage(msg)) {
      const run: SecretaryMessage[] = [msg];
      let j = i + 1;
      while (j < messages.length && isPatrolMessage(messages[j]) && formatDay(messages[j].ts) === day) {
        run.push(messages[j]);
        j++;
      }
      const latest = run[run.length - 1];
      items.push({
        type: "patrol-run",
        key: `patrol:${run[0].id}`,
        day: showDay ? day : undefined,
        older: run.slice(0, -1),
        latest,
      });
      i = j;
      continue;
    }

    items.push({
      type: "message",
      key: msg.id,
      msg,
      day: showDay ? day : undefined,
    });
    i++;
  }

  return items;
}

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
    () => sortSequencedChatByAnchor(messages, (m) => m.role === "secretary"),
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

  const expandScrollSnapRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    wasAtBottom: boolean;
  } | null>(null);

  const progressive = useProgressiveChatWindow({
    sessionKey,
    totalCount: orderedMessages.length,
    firstPaintCount: DEFAULT_CHAT_FIRST_PAINT_COUNT,
    steadyCount: Infinity,
    minRequiredCount,
    onBeforeExpand: () => {
      const el = scrollRef.current;
      if (!el || el.clientHeight <= 0) return;
      const dist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
      expandScrollSnapRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        wasAtBottom: dist <= 24,
      };
    },
  });

  const renderedMessages = useMemo(() => {
    const start = Math.max(0, orderedMessages.length - progressive.visibleCount);
    return start === 0 ? orderedMessages : orderedMessages.slice(start);
  }, [orderedMessages, progressive.visibleCount]);

  useLayoutEffect(() => {
    const snap = expandScrollSnapRef.current;
    if (!snap) return;
    expandScrollSnapRef.current = null;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0) return;
    if (snap.wasAtBottom) {
      el.scrollTop = el.scrollHeight;
    } else {
      const delta = el.scrollHeight - snap.scrollHeight;
      if (delta > 0) el.scrollTop = snap.scrollTop + delta;
    }
  }, [renderedMessages.length, sessionKey, scrollRef]);

  const renderItems = useMemo(() => groupChatItems(renderedMessages), [renderedMessages, locale]);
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

  const jumpToQuote = useCallback(
    (quote: MessageQuote) => {
      const existing = findMessageElement(scrollRef.current, quote.messageId);
      if (existing) {
        pendingJumpRef.current = null;
        highlightQuotedTarget(existing, quote, flashTimerRef, setQuoteFlashedId);
        return;
      }
      if (msgById.has(quote.messageId)) {
        pendingJumpRef.current = { quote, stepsLeft: 1 };
        progressive.expandToCount(orderedMessages.length);
        return;
      }
      if (hasMore && !loadingMore) {
        pendingJumpRef.current = { quote, stepsLeft: MAX_JUMP_LOAD_STEPS };
        onLoadOlder();
        return;
      }
      onStatus("原消息已不在当前记录中。");
    },
    [scrollRef, msgById, orderedMessages.length, progressive, hasMore, loadingMore, onLoadOlder, onStatus],
  );

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || loadingMore) return;
    const found = findMessageElement(scrollRef.current, pending.quote.messageId);
    if (found) {
      pendingJumpRef.current = null;
      highlightQuotedTarget(found, pending.quote, flashTimerRef, setQuoteFlashedId);
      return;
    }
    if (msgById.has(pending.quote.messageId) && renderedMessages.length < orderedMessages.length) {
      progressive.expandToCount(orderedMessages.length);
      return;
    }
    if (pending.stepsLeft > 1 && hasMore) {
      pendingJumpRef.current = { quote: pending.quote, stepsLeft: pending.stepsLeft - 1 };
      onLoadOlder();
      return;
    }
    pendingJumpRef.current = null;
    onStatus("未找到对应原消息（可能超出历史加载范围）。");
  }, [messages.length, renderedMessages.length, orderedMessages.length, msgById, progressive, loadingMore, hasMore, scrollRef, onLoadOlder, onStatus]);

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
        (item) =>
          item.type === "patrol-run"
            ? {
                maxSeq: item.latest.seq,
                ids: [...item.older.map((m) => m.id), item.latest.id],
              }
            : {
                maxSeq: item.msg.seq,
                anchorSeq: item.msg.role === "secretary" ? item.msg.anchorSeq : undefined,
                ids: [item.msg.id],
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
                    <PatrolRunBlock
                      key={item.key}
                      day={item.day}
                      older={item.older}
                      latest={item.latest}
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
