import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  ConfirmDialog,
  MarkdownContent,
  StatusBadge,
  TranscriptMessage,
  TranscriptQuoteList,
  TranscriptStream,
  useUiLocale,
  type FileLinkTarget,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  areChatRowPropsEqual,
  buildStringEntriesSignature,
  type DeliveryQueueState,
} from "./chat-timeline-memo.js";
import { extractDocRefs, findDocRefMatches } from "./doc-refs.js";
import {
  buildInlineMentionTargets,
  buildTopMentionBadges,
  findInlineMentionMatches,
  formatMentionsToDisplayNames,
  normalizeBacktickMentionsInMarkdown,
  stripLeadingMentionPrefix,
  type InlineMentionTarget,
} from "./chat-mentions.js";
import { ScopedAttachmentGallery, ScopedImageLightbox } from "./ChatAttachmentTray.js";
import type { AttachmentScope } from "./attachment-cache.js";
import type { ForwardTargets } from "./ForwardPopover.js";
import { MessageActionsBar } from "./MessageActionsBar.js";
import { composeGroupMessageMarkdown } from "./live-turn-anchor.js";
import {
  clearTransientQuoteHighlight,
  findMessageElement,
  highlightQuotedTarget,
  type DraftQuoteItem,
} from "./quote-helpers.js";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";
import { SelectionQuoteBar } from "./SelectionQuoteBar.js";
import { t } from "./i18n.js";
import {
  getFallbackActionGuard,
  primarySeatAvatarHint,
  resolveGroupMessageAvatar,
  type PrimarySeatAvatarHint,
} from "./member-fallback.js";
import {
  authorSnapshotEngineTag,
  bucketUnreportedTurns,
  canConfirmResendDelivery,
  collectFullyCancelledMessageIds,
  DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES,
  deliveryResendButtonLabel,
  HIDDEN_DELIVERY_REASONS,
  isDeliveryRetryable,
  isGroupSystemNoticeHidden,
  isUncertainDelivery,
  messageSenderKey,
  resolveDeliveryStatusInfo,
  type SystemNoticeHideCategory,
} from "./system-notice-pref.js";
import {
  isLongNoticeBody,
  resolveGroupNoticeHideCategory,
  segmentGroupTimelineItems,
  truncateSingleLine,
  type GroupNoticeClassification,
  type GroupRenderBlock,
} from "./system-notice-tiers.js";
import {
  SystemNoticeTier1Strip,
  SystemNoticeTier2Card,
  SystemNoticeTier3AlertCard,
  SystemNoticeTier4QuietStrip,
  type Tier1DrawerEntry,
} from "./SystemNoticeCards.js";
import {
  buildSystemNoticeHideAction,
  formatHiddenSystemNoticesSummary,
} from "./SystemNoticeToggle.js";
import {
  readChatScrollAnchor,
  resolveVisibleAnchorId,
  useChatScrollAnchor,
  type UseChatScrollAnchorResult,
} from "./useChatScrollAnchor.js";
import {
  DEFAULT_CHAT_FIRST_PAINT_COUNT,
  useProgressiveChatWindow,
} from "./useProgressiveChatWindow.js";
import { useStableCallback } from "./useStableCallback.js";
import { AvatarBadge, useWrittenIdentityContext } from "./v21-widgets.js";
import { formatWrittenError } from "./written-errors.js";
import {
  formatDay,
  formatTime,
  friendlyDeliveryReason,
  groupCoSecretaryIds,
  groupLifecycle,
  Icon,
  INTERNAL_DELIVERY_REASONS,
  memberAvatarTone,
  memberDisplayName,
  messageAuthorLabel,
  messagePreview,
  type AckEvent,
  type ChatAttachmentItem,
  type ChatListResponse,
  type ChatMessage,
  type DeliveryEvent,
  type Group,
  type MemberStatusItem,
  type MessageQuote,
  type ReplyPreview,
  type UnreportedTurnNotice,
} from "./types.js";

const INITIAL_RENDER_WINDOW = 60;
const RENDER_STEP = 60;
const MAX_JUMP_LOAD_STEPS = 5;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_DELIVERIES: DeliveryEvent[] = [];
const EMPTY_ACKS: string[] = [];
const EMPTY_UNREPORTED: readonly UnreportedTurnNotice[] = [];

function useStableBySignature<T>(sig: string, build: () => T): T {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(build, [sig]);
}

const deliveryTargetLabel = (del: DeliveryEvent, memberNames: ReadonlyMap<string, string>) =>
  del.xTargetSnapshot?.name?.trim() || memberNames.get(del.to) || del.to;

function appendInlineMentions(
  parent: Node,
  text: string,
  targets: readonly InlineMentionTarget[],
  rangeStart: number,
  rangeEnd: number,
): void {
  if (rangeEnd <= rangeStart) return;
  if (targets.length === 0) {
    parent.appendChild(document.createTextNode(text.slice(rangeStart, rangeEnd)));
    return;
  }
  const matches = findInlineMentionMatches(text, targets, rangeStart, rangeEnd);
  if (matches.length === 0) {
    parent.appendChild(document.createTextNode(text.slice(rangeStart, rangeEnd)));
    return;
  }
  let cursor = rangeStart;
  for (const span of matches) {
    if (span.start > cursor) {
      parent.appendChild(document.createTextNode(text.slice(cursor, span.start)));
    }
    const el = document.createElement("span");
    el.className = span.isSecretary ? "written-mention-inline is-secretary" : "written-mention-inline";
    el.title = span.title;
    el.textContent = `@${span.label}`;
    parent.appendChild(el);
    cursor = span.end;
  }
  if (cursor < rangeEnd) {
    parent.appendChild(document.createTextNode(text.slice(cursor, rangeEnd)));
  }
}

function appendInlineDocAndMentionRefs(
  parent: Node,
  text: string,
  knownDocs: ReadonlySet<string>,
  mentionTargets: readonly InlineMentionTarget[],
): void {
  const matches = findDocRefMatches(text, knownDocs, { includeBacktick: false });
  if (matches.length === 0) {
    appendInlineMentions(parent, text, mentionTargets, 0, text.length);
    return;
  }
  let cursor = 0;
  for (const span of matches) {
    if (span.start > cursor) {
      appendInlineMentions(parent, text, mentionTargets, cursor, span.start);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = knownDocs.has(span.docName) ? "written-doc-inline" : "written-doc-inline is-unindexed";
    btn.dataset.docLink = span.docName;
    btn.title = `在右侧栏阅读 ${span.docName}`;
    btn.textContent = span.label;
    parent.appendChild(btn);
    cursor = span.end;
  }
  if (cursor < text.length) {
    appendInlineMentions(parent, text, mentionTargets, cursor, text.length);
  }
}

function deliveryStatusInfo(
  delivery: DeliveryEvent,
  memberName: string,
  sendingSet: ReadonlySet<string>,
  steeringSet: ReadonlySet<string>,
  queueState?: DeliveryQueueState,
): { tone: StatusTone; label: string; canResend: boolean } {
  return resolveDeliveryStatusInfo(delivery, memberName, sendingSet, steeringSet, queueState);
}

interface ChatRowItem {
  msg: ChatMessage;
  day: string;
  showDay: boolean;
  continued: boolean;
  replyTarget?: ReplyPreview;
  replyInWindow: boolean;
  deliveries: DeliveryEvent[];
  acks: string[];
  queueMetaSignature?: string;
  deliveryQueueStates?: Readonly<Record<string, DeliveryQueueState>>;
}

interface ChatMessageRowProps {
  item: ChatRowItem;
  attachmentScope: AttachmentScope;
  groupName: string;
  groupActive: boolean;
  leadMemberId: string;
  memberNames: ReadonlyMap<string, string>;
  activeMemberIds: ReadonlySet<string>;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  busyDeliveryKeys: ReadonlySet<string>;
  secretaryNames?: ReadonlyMap<string, string>;
  primarySecretaryId?: string;
  coSecretaryIds?: readonly string[];
  secretaryRoleLabel?: string;
  avatarSrc?: string;
  knownDocNames: ReadonlySet<string>;
  forwardTargets?: ForwardTargets;
  sendingSet: ReadonlySet<string>;
  steeringSet: ReadonlySet<string>;
  highlighted: boolean;
  quoteFlashed: boolean;
  actionsOpen: boolean;
  onOpenDoc: (name: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onQuote: (quote: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => void;
  onReplyMessage?: (msg: ChatMessage) => void;
  onJumpToMessage: (targetId: string) => void;
  onJumpToQuote: (quote: MessageQuote) => void;
  onForwardOpenChange: (messageId: string, open: boolean) => void;
  onForwarded?: () => void;
  onStatus: (text: string, error?: boolean) => void;
  onRequestResend: (target: { messageId: string; to: string; name: string; uncertain?: boolean }) => void;
  onRetryDelivery?: (del: DeliveryEvent) => void;
  onStartMember?: (memberId: string) => void;
  onApplyFallback?: (memberId: string, identityId?: string) => void;
  onEditMemberIdentity?: (memberId: string) => void;
  onOpenWorkspaceSettings?: () => void;
  onOpenLightbox: (images: readonly ChatAttachmentItem[], index: number) => void;
}

const ChatMessageRow = memo(function ChatMessageRow({
  item,
  attachmentScope,
  groupName,
  groupActive,
  leadMemberId,
  memberNames,
  activeMemberIds,
  statuses,
  busyDeliveryKeys,
  secretaryNames,
  primarySecretaryId,
  coSecretaryIds,
  secretaryRoleLabel,
  avatarSrc,
  knownDocNames,
  forwardTargets,
  sendingSet,
  steeringSet,
  highlighted,
  quoteFlashed,
  actionsOpen,
  onOpenDoc,
  onFileLink,
  onExternalLink,
  onQuote,
  onReplyMessage,
  onJumpToMessage,
  onJumpToQuote,
  onForwardOpenChange,
  onForwarded,
  onStatus,
  onRequestResend,
  onRetryDelivery,
  onStartMember,
  onApplyFallback,
  onEditMemberIdentity,
  onOpenWorkspaceSettings,
  onOpenLightbox,
}: ChatMessageRowProps) {
  const { msg, day, showDay, continued, replyTarget, replyInWindow, deliveries, acks } = item;
  const isUser = msg.from === "user";
  const isSystem = msg.from === "system";
  const isSecretary = msg.from === "secretary" && Boolean(msg.xSecretary?.name);
  const role = isUser ? "user" : isSystem ? "system" : "assistant";
  const author = messageAuthorLabel(msg, memberNames);
  const authorEngineTag = !isUser && !isSystem && !isSecretary ? authorSnapshotEngineTag(author, msg.xAuthorSnapshot) : null;

  const locale = useUiLocale();
  const secretaryFallback = t("written.chat.secretaryFallback", "秘书");
  const docRefs = useMemo(() => extractDocRefs(msg.text, knownDocNames), [msg.text, knownDocNames]);
  const ccItems = useMemo(
    () =>
      buildTopMentionBadges({
        isSystem: false,
        hasParts: false,
        mentions: msg.cc,
        secretaryMentions: msg.xSecretaryCc,
        memberNames,
        secretaryNames,
        secretaryFallback,
      }),
    [msg.cc, msg.xSecretaryCc, memberNames, secretaryNames, secretaryFallback],
  );
  const visibleReasons = useMemo(
    () =>
      deliveries
        .filter((d) => (d.reason && !INTERNAL_DELIVERY_REASONS.has(d.reason)) || d.xDeliveryError?.code === "SANDBOX_WRITE_DENIED")
        .map((d) => {
          if (d.xDeliveryError?.code === "SANDBOX_WRITE_DENIED") {
            return {
              text: `${deliveryTargetLabel(d, memberNames)}：${formatWrittenError({ details: d.xDeliveryError })}`,
              sandboxDenied: true,
            };
          }
          const uncertain = d.status === "unverified" || (d.status === "failed" && isUncertainDelivery(d));
          const rawReason = d.reason === "SCHEDULED_TASK" && d.xDeliveryError?.code ? d.xDeliveryError.code : d.reason!;
          return {
            text: `${deliveryTargetLabel(d, memberNames)}：${friendlyDeliveryReason(rawReason, uncertain)}`,
            sandboxDenied: false,
          };
        }),
    [deliveries, memberNames, locale],
  );
  const hasFooter =
    docRefs.length > 0 ||
    msg.kind === "steer" ||
    acks.length > 0 ||
    deliveries.length > 0 ||
    ccItems.length > 0 ||
    visibleReasons.length > 0;

  const inlineMentionTargets = useMemo(
    () =>
      buildInlineMentionTargets({
        memberNames,
        secretaryNames,
        primarySecretaryId,
        coSecretaryIds,
        secretaryFallback,
      }),
    [memberNames, secretaryNames, primarySecretaryId, coSecretaryIds, secretaryFallback, locale],
  );

  const appendText = useCallback(
    (parent: Node, text: string) =>
      appendInlineDocAndMentionRefs(parent, text, knownDocNames, inlineMentionTargets),
    [knownDocNames, inlineMentionTargets],
  );

  const displayText = useMemo(() => {
    const stripped =
      !isSystem && !msg.parts?.length
        ? stripLeadingMentionPrefix(msg.text, msg.mentions, msg.xSecretaryMentions)
        : msg.text;
    return normalizeBacktickMentionsInMarkdown(stripped, inlineMentionTargets);
  }, [isSystem, msg.parts?.length, msg.text, msg.mentions, msg.xSecretaryMentions, inlineMentionTargets]);

  const rawMarkdownText = useMemo(
    () => composeGroupMessageMarkdown(msg, memberNames),
    [msg, memberNames],
  );

  const renderedBody = useMemo(() => {
    if (msg.parts?.length) {
      return (
        <div className="written-parts">
          {msg.preamble && (
            <MarkdownContent
              text={normalizeBacktickMentionsInMarkdown(msg.preamble, inlineMentionTargets)}
              variant="chat"
              className="spt-text written-parts-preamble"
              onDocLink={onOpenDoc}
              onFileLink={onFileLink}
              onExternalLink={onExternalLink}
              appendText={appendText}
            />
          )}
          {msg.parts.map((part, idx) => (
            <div key={idx} className="written-part-section">
              <div className="written-part-targets">
                {Array.from(new Set(part.to)).map((memberId) => (
                  <span key={`m:${memberId}`} className="written-part-pill" title={`@${memberId}`}>
                    @{memberNames.get(memberId)?.trim() || memberId}
                  </span>
                ))}
              </div>
              <MarkdownContent
                text={normalizeBacktickMentionsInMarkdown(part.text, inlineMentionTargets)}
                variant="chat"
                className="spt-text"
                onDocLink={onOpenDoc}
                onFileLink={onFileLink}
                onExternalLink={onExternalLink}
                appendText={appendText}
              />
            </div>
          ))}
        </div>
      );
    }
    if (msg.xQuoteOnly && msg.quotes?.length) return null;
    if (msg.xAttachmentOnly && msg.attachments?.length) return null;
    return (
      <MarkdownContent
        text={displayText}
        variant="chat"
        className="spt-text"
        onDocLink={onOpenDoc}
        onFileLink={onFileLink}
        onExternalLink={onExternalLink}
        appendText={appendText}
      />
    );
  }, [
    msg.parts,
    msg.preamble,
    displayText,
    msg.mentions,
    msg.xSecretaryMentions,
    msg.xQuoteOnly,
    msg.xAttachmentOnly,
    msg.quotes?.length,
    msg.attachments?.length,
    memberNames,
    onOpenDoc,
    onFileLink,
    onExternalLink,
    appendText,
  ]);

  const replyPreviewText = useMemo(
    () =>
      replyTarget
        ? messagePreview(formatMentionsToDisplayNames(replyTarget.text, inlineMentionTargets), 90)
        : "",
    [replyTarget, inlineMentionTargets],
  );

  const quoteHeader = msg.quotes?.length ? (
    <TranscriptQuoteList quotes={msg.quotes} onJump={onJumpToQuote} />
  ) : msg.replyTo ? (
    replyTarget ? (
      replyInWindow ? (
        <button
          type="button"
          className="written-reply-quote"
          title={`定位到 #${replyTarget.seq} ${messageAuthorLabel(replyTarget, memberNames)}`}
          onClick={() => onJumpToMessage(replyTarget.id)}
        >
          <span className="written-reply-quote-meta">
            {messageAuthorLabel(replyTarget, memberNames)} #{replyTarget.seq}
          </span>
          <span className="written-reply-quote-text">{replyPreviewText}</span>
        </button>
      ) : (
        <div className="written-reply-quote">
          <span className="written-reply-quote-meta">
            {messageAuthorLabel(replyTarget, memberNames)} #{replyTarget.seq}
          </span>
          <span className="written-reply-quote-text">{replyPreviewText}</span>
        </div>
      )
    ) : (
      <div className="written-reply-quote is-missing">
        <span className="written-reply-quote-text">原消息不可见</span>
      </div>
    )
  ) : undefined;

  const topMentionBadges = useMemo(
    () =>
      buildTopMentionBadges({
        isSystem,
        hasParts: Boolean(msg.parts?.length),
        mentions: msg.mentions,
        secretaryMentions: msg.xSecretaryMentions,
        memberNames,
        secretaryNames,
        secretaryFallback,
      }),
    [
      isSystem,
      msg.parts?.length,
      msg.mentions,
      msg.xSecretaryMentions,
      memberNames,
      secretaryNames,
      secretaryFallback,
      locale,
    ],
  );

  const mentionsHeader = topMentionBadges.length > 0 ? (
    <div className="written-part-targets written-sec-mentions">
      {topMentionBadges.map((badge) => (
        <span
          key={badge.key}
          className={badge.kind === "secretary" ? "written-part-pill is-secretary" : "written-part-pill"}
          title={badge.title}
        >
          @{badge.label}
        </span>
      ))}
    </div>
  ) : undefined;

  const beforeBody =
    quoteHeader && mentionsHeader ? (
      <>
        {quoteHeader}
        {mentionsHeader}
      </>
    ) : (
      quoteHeader ?? mentionsHeader
    );

  return (
    <TranscriptMessage
      role={role}
      day={showDay ? day : undefined}
      dataMsgId={msg.id}
      continued={continued}
      highlighted={highlighted}
      quoteFlashed={quoteFlashed}
      actionsOpen={actionsOpen}
      avatar={
        !isUser && !isSystem ? (
          <AvatarBadge
            src={avatarSrc}
            name={isSecretary ? (msg.xSecretary?.name ?? "秘书") : author}
            size="m"
            tone={isSecretary ? "gold" : memberAvatarTone(msg.from, msg.from === leadMemberId)}
            className="spt-avatar"
          />
        ) : undefined
      }
      author={author}
      meta={
        <>
          {secretaryRoleLabel && <span className="written-sec-role-pill">{secretaryRoleLabel}</span>}
          {authorEngineTag && <span className="written-author-engine-tag" title={authorEngineTag}>{authorEngineTag}</span>}
          <span className="written-seq-tag">#{msg.seq}</span>
          <time className="spt-time" dateTime={msg.ts}>
            {formatTime(msg.ts)}
          </time>
        </>
      }
      beforeBody={beforeBody}
      actions={
        !isSystem ? (
          <MessageActionsBar
            source={{
              author,
              originLabel: groupName,
              seq: msg.seq,
              text: rawMarkdownText,
              quotes: msg.quotes,
              quoteOnly: msg.xQuoteOnly,
            }}
            rawText={rawMarkdownText}
            forwardTargets={forwardTargets}
            onReply={() =>
              onReplyMessage
                ? onReplyMessage(msg)
                : onQuote(
                    {
                      messageId: msg.id,
                      seq: msg.seq,
                      author,
                      sourceFrom: msg.from,
                      excerpt: msg.text,
                      whole: true,
                    },
                    false,
                  )
            }
            onForwardOpenChange={(open) => onForwardOpenChange(msg.id, open)}
            onForwarded={onForwarded}
            onStatus={onStatus}
          />
        ) : undefined
      }
      footer={
        hasFooter ? (
          <div className="written-msg-footer">
            {docRefs.length > 0 && (
              <div className="written-doc-chips">
                {docRefs.map((docName) => (
                  <button
                    key={docName}
                    type="button"
                    className={knownDocNames.has(docName) ? "written-doc-chip" : "written-doc-chip is-unindexed"}
                    title={`在右侧栏阅读 docs/${docName}`}
                    onClick={() => onOpenDoc(docName)}
                  >
                    <span className="written-doc-chip-icon">
                      <Icon name="doc" />
                    </span>
                    <span className="written-doc-chip-label">{docName}</span>
                  </button>
                ))}
              </div>
            )}
            {(msg.kind === "steer" || acks.length > 0 || deliveries.length > 0 || ccItems.length > 0) && (
              <div className="written-receipt-row">
                {msg.kind === "steer" && <span className="written-steer-tag">实时引导</span>}
                {acks.map((fromId) => (
                  <span key={fromId} className="written-ack-pill">
                    <Icon name="check" />
                    <span>{memberNames.get(fromId) ?? fromId} 收到</span>
                  </span>
                ))}
                {deliveries.map((del) => {
                  const name = deliveryTargetLabel(del, memberNames);
                  const live = statuses?.get(del.to);
                  const activeTarget = activeMemberIds.has(del.to);
                  const liveState = live?.status.state;
                  const isStartingQueued = del.status === "queued" && activeTarget && liveState === "starting";
                  const isStoppedQueued = del.status === "queued" && activeTarget && liveState === "stopped";
                  const queueState = item.deliveryQueueStates?.[`${del.messageId}\0${del.to}`];
                  const info = isStartingQueued
                    ? { tone: "working" as StatusTone, label: t("written.chat.startingMember", "{name} 正在启动…", { name }), canResend: false }
                    : isStoppedQueued
                      ? { tone: "waiting" as StatusTone, label: t("written.chat.memberStandby", "{name} 待命", { name }), canResend: false }
                      : deliveryStatusInfo(del, name, sendingSet, steeringSet, queueState);
                  const delKey = `${del.messageId}:${del.to}`;
                  const exhausted = live?.quota?.state === "exhausted";
                  const fallbackDecision = live?.fallback?.decision;
                  const recommendedId = fallbackDecision?.decision === "fallback" ? fallbackDecision.recommendedFallback : undefined;
                  const recommendedName = live?.fallback?.recommendedLabel?.trim() || recommendedId || "";
                  const uncertain = del.status === "unverified" || (del.status === "failed" && isUncertainDelivery(del));
                  const retryable = isDeliveryRetryable(del, msg.kind);
                  const canConfirmResend = canConfirmResendDelivery(del, msg.kind, info.canResend);
                  const startBusy = busyDeliveryKeys.has(`start:${del.to}`), retryBusy = busyDeliveryKeys.has(`retry:${delKey}`), fallbackBusy = busyDeliveryKeys.has(`fallback:${del.to}`);
                  const fallbackGuard = getFallbackActionGuard({
                    groupActive,
                    memberBusy: live?.status.state === "running" || live?.status.state === "starting",
                  });
                  return (
                    <span key={delKey} className="written-delivery-item">
                      <StatusBadge tone={info.tone} plain>{info.label}</StatusBadge>
                      {isStoppedQueued && onStartMember && <Button size="small" variant="quiet" busy={startBusy} disabled={startBusy} onClick={() => onStartMember(del.to)}>{t("written.action.start", "启动")}</Button>}
                      {activeTarget && !exhausted && retryable && !uncertain && onRetryDelivery && <Button size="small" variant="quiet" busy={retryBusy} disabled={retryBusy} onClick={() => onRetryDelivery(del)}>重试</Button>}
                      {activeTarget && !exhausted && canConfirmResend && (
                        <Button size="small" variant="quiet" onClick={() => onRequestResend({ messageId: del.messageId, to: del.to, name, uncertain })}>{deliveryResendButtonLabel(uncertain)}</Button>
                      )}
                      {activeTarget && exhausted && recommendedId && onApplyFallback && (del.status === "failed" || del.status === "unverified") && (
                        <Button
                          size="small"
                          variant="primary"
                          busy={fallbackBusy}
                          disabled={fallbackBusy || fallbackGuard.disabled}
                          title={
                            fallbackGuard.reason === "group_inactive"
                              ? t("written.fallback.card.groupInactiveTip", "项目组未处于进行中，请先恢复项目组后再切换身份")
                              : fallbackGuard.reason === "member_busy"
                                ? t("written.fallback.card.applyBusyTip", "该成员正在执行回合，空闲后可切换至备选身份")
                                : undefined
                          }
                          onClick={() => {
                            if (!fallbackGuard.disabled) onApplyFallback(del.to, recommendedId);
                          }}
                        >
                          {t("written.fallback.card.switchToBtn", "切换至 {target} 续跑", { target: recommendedName })}
                        </Button>
                      )}
                      {activeTarget && onEditMemberIdentity && ((del.status === "failed" && (exhausted || retryable)) || (del.status === "unverified" && (info.canResend || exhausted))) && (
                        <Button size="small" variant="quiet" onClick={() => onEditMemberIdentity(del.to)}>
                          {exhausted ? t("written.fallback.card.changeOtherBtn", "更换其他身份") : "更换身份"}
                        </Button>
                      )}
                    </span>
                  );
                })}
                {ccItems.length > 0 && (
                  <span className="written-cc-pill" title={ccItems.map((item) => item.title).join(", ")}>
                    {t("written.chat.ccLabel", "抄送：{targets}", {
                      targets: ccItems.map((item) => item.label).join(locale === "en" ? ", " : "、"),
                    })}
                  </span>
                )}
              </div>
            )}
            {visibleReasons.map((reason, idx) => (
              <div key={idx} className="written-delivery-reason">
                <span>{reason.text}</span>
                {reason.sandboxDenied && onOpenWorkspaceSettings && (
                  <Button size="small" variant="quiet" data-action="open-workspace-sandbox-settings" onClick={onOpenWorkspaceSettings}>
                    {t("written.action.openWorkspaceSettings", "去工作区设置")}
                  </Button>
                )}
              </div>
            ))}
          </div>
        ) : undefined
      }
    >
      {renderedBody}
      {msg.attachments && msg.attachments.length > 0 && (
        <ScopedAttachmentGallery
          scope={attachmentScope}
          attachments={msg.attachments}
          onOpenLightbox={onOpenLightbox}
        />
      )}
    </TranscriptMessage>
  );
}, areChatRowPropsEqual);

const GroupSystemNoticeBlock = memo(function GroupSystemNoticeBlock({
  block,
  memberNames,
  secretaryNames,
  primarySecretaryId,
  coSecretaryIds,
  knownDocNames,
  quoteFlashed,
  onOpenDoc,
  onFileLink,
  onExternalLink,
  onOpenWorkspaceSettings,
  onHideNoticeCategory,
}: {
  block: Extract<GroupRenderBlock<ChatRowItem>, { type: "system-single" | "system-batch" }>;
  memberNames: ReadonlyMap<string, string>;
  secretaryNames?: ReadonlyMap<string, string>;
  primarySecretaryId?: string;
  coSecretaryIds?: readonly string[];
  knownDocNames: ReadonlySet<string>;
  quoteFlashed: boolean;
  onOpenDoc: (name: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onOpenWorkspaceSettings?: () => void;
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
}) {
  const locale = useUiLocale();
  const secretaryFallback = t("written.chat.secretaryFallback", "秘书");
  const inlineMentionTargets = useMemo(
    () =>
      buildInlineMentionTargets({
        memberNames,
        secretaryNames,
        primarySecretaryId,
        coSecretaryIds,
        secretaryFallback,
      }),
    [memberNames, secretaryNames, primarySecretaryId, coSecretaryIds, secretaryFallback, locale],
  );
  const appendText = useCallback(
    (parent: Node, text: string) =>
      appendInlineDocAndMentionRefs(parent, text, knownDocNames, inlineMentionTargets),
    [knownDocNames, inlineMentionTargets],
  );
  const markdown = useMemo(
    () => ({ onDocLink: onOpenDoc, onFileLink, onExternalLink, appendText }),
    [onOpenDoc, onFileLink, onExternalLink, appendText],
  );

  const normalizeText = useCallback(
    (raw: string) => normalizeBacktickMentionsInMarkdown(raw, inlineMentionTargets),
    [inlineMentionTargets],
  );

  const renderDeliveryReasons = (deliveries: readonly DeliveryEvent[]) => {
    const reasons = deliveries
      .filter((d) => (d.reason && !INTERNAL_DELIVERY_REASONS.has(d.reason)) || d.xDeliveryError?.code === "SANDBOX_WRITE_DENIED")
      .map((d) => {
        if (d.xDeliveryError?.code === "SANDBOX_WRITE_DENIED") {
          return `${deliveryTargetLabel(d, memberNames)}：${formatWrittenError({ details: d.xDeliveryError })}`;
        }
        const uncertain = d.status === "unverified" || (d.status === "failed" && isUncertainDelivery(d));
        const rawReason = d.reason === "SCHEDULED_TASK" && d.xDeliveryError?.code ? d.xDeliveryError.code : d.reason!;
        return `${deliveryTargetLabel(d, memberNames)}：${friendlyDeliveryReason(rawReason, uncertain)}`;
      });
    if (reasons.length === 0) return null;
    return (
      <div className="sn-card-reasons">
        {reasons.map((reason, idx) => (
          <div key={idx} className="written-delivery-reason">
            <span>{reason}</span>
          </div>
        ))}
      </div>
    );
  };

  if (block.type === "system-batch") {
    const { items, latest, foldGroup, classification, day } = block;
    const isIdle = foldGroup === "idle-routine";
    const isTask = classification.variant === "scheduled-task";
    const entries: Tier1DrawerEntry[] = items.map((item) => ({
      id: item.msg.id,
      msgId: item.msg.id,
      ts: item.msg.ts,
      seq: item.msg.seq,
      text: normalizeText(item.msg.text),
      extra: renderDeliveryReasons(item.deliveries),
    }));

    return (
      <SystemNoticeTier1Strip
        scrollAnchorId={latest.msg.id}
        day={day}
        subtype={`group-${foldGroup}-batch`}
        styleVariant={isIdle ? "warn-hint" : isTask ? "schedule" : "default"}
        icon={isIdle ? "dot-warn" : isTask ? "clock" : "dot"}
        badge={
          isTask
            ? { label: t("written.sn.badge.scheduledTask", "定时任务"), tone: "info" }
            : isIdle
              ? { label: t("written.sn.badge.idleRoutine", "空闲提醒"), tone: "warn" }
              : undefined
        }
        summary={
          isIdle
            ? t("written.sn.groupIdleFoldTitle", "已收纳 {count} 条常规空闲提醒", { count: items.length })
            : t("written.sn.groupWakeFoldTitle", "已收纳 {count} 条定时巡检 / 定时唤醒", { count: items.length })
        }
        ts={latest.msg.ts}
        seqLabel={`#${latest.msg.seq}`}
        highlighted={quoteFlashed}
        drawer={{
          entries,
          collapsedLabel: t("written.sn.viewDetail", "展开明细"),
          expandedLabel: t("written.sn.hideDetail", "收起明细"),
          wholeStripInteractive: true,
          numbered: true,
        }}
        hideAction={buildSystemNoticeHideAction(
          resolveGroupNoticeHideCategory(classification, latest.msg.text),
          onHideNoticeCategory,
        )}
        markdown={markdown}
      />
    );
  }

  const { row, classification, day } = block;
  const { msg, deliveries } = row;
  const hideAction = buildSystemNoticeHideAction(
    resolveGroupNoticeHideCategory(classification, msg.text),
    onHideNoticeCategory,
  );
  const displayText = normalizeText(msg.text);
  const docRefs = extractDocRefs(msg.text, knownDocNames);
  const deliveryReasons = renderDeliveryReasons(deliveries);
  const docChips =
    docRefs.length > 0 ? (
      <div className="written-doc-chips">
        {docRefs.map((docName) => (
          <button
            key={docName}
            type="button"
            className={knownDocNames.has(docName) ? "written-doc-chip" : "written-doc-chip is-unindexed"}
            title={`在右侧栏阅读 docs/${docName}`}
            onClick={() => onOpenDoc(docName)}
          >
            <span className="written-doc-chip-icon">
              <Icon name="doc" />
            </span>
            <span className="written-doc-chip-label">{docName}</span>
          </button>
        ))}
      </div>
    ) : null;

  // Tier 1 · Single low-noise group strip (G1 scheduled-wake / G2 idle-routine)
  if (classification.tier === 1) {
    const isIdle = classification.subtype === "idle-routine";
    const isTask = classification.variant === "scheduled-task";
    const needsDetail = Array.from(msg.text.trim()).length > 72 || msg.text.includes("\n");
    return (
      <SystemNoticeTier1Strip
        msgId={msg.id}
        day={day}
        subtype={`group-${classification.subtype}`}
        styleVariant={isIdle ? "warn-hint" : isTask ? "schedule" : "default"}
        icon={isIdle ? "dot-warn" : isTask ? "clock" : "dot"}
        badge={
          isTask
            ? { label: t("written.sn.badge.scheduledTask", "定时任务"), tone: "info" }
            : isIdle
              ? { label: t("written.sn.badge.idleRoutine", "空闲提醒"), tone: "warn" }
              : undefined
        }
        summary={
          needsDetail ? (
            truncateSingleLine(msg.text, 68)
          ) : (
            <MarkdownContent
              text={displayText}
              variant="chat"
              className="sn-t1-inline-md"
              onDocLink={onOpenDoc}
              onFileLink={onFileLink}
              onExternalLink={onExternalLink}
              appendText={appendText}
            />
          )
        }
        ts={msg.ts}
        seqLabel={`#${msg.seq}`}
        highlighted={quoteFlashed}
        drawer={
          needsDetail
            ? {
                entries: [{ id: `${msg.id}:detail`, ts: msg.ts, text: displayText }],
                collapsedLabel: t("written.sn.viewDetail", "展开明细"),
                expandedLabel: t("written.sn.hideDetail", "收起明细"),
                wholeStripInteractive: isTask,
              }
            : undefined
        }
        hideAction={hideAction}
        markdown={markdown}
        footerExtra={deliveryReasons}
      />
    );
  }

  // Tier 2 · Group handoff / lifecycle light card (Fixed width min(100%, 40rem))
  if (classification.tier === 2) {
    const isHandoff = classification.variant === "handoff";
    const isRestored = /已(?:自动)?切回原身份|原身份.+已恢复|当前身份额度已恢复/.test(msg.text);
    const isRotated = /^成员会话已换代\s*·/.test(msg.text.trim());
    const source = isHandoff
      ? isRotated
        ? t("written.sn.group.sessionRotated", "成员会话换代交接")
        : isRestored
          ? t("written.sn.group.originRestored", "原身份额度恢复")
          : t("written.sn.group.fallbackSwitch", "成员候补切换通知")
      : /自动收口/.test(msg.text)
        ? t("written.sn.group.lifecycle", "项目组生命周期通知")
        : /^组队方案：/.test(msg.text.trim())
          ? t("written.sec.chat.teamPlan", "组队方案")
          : t("written.sn.group.collabNotice", "项目组协作通知");
    const badge = isHandoff
      ? {
          label: isRotated
            ? t("written.sn.badge.sessionRotated", "会话换代")
            : isRestored
              ? t("written.sn.badge.originRestored", "身份恢复")
              : t("written.sn.badge.autoFallback", "自动候补"),
          tone: "info" as const,
        }
      : /自动收口/.test(msg.text)
        ? { label: t("written.sn.badge.autoClose", "自动收口"), tone: "gold" as const }
        : undefined;

    return (
      <SystemNoticeTier2Card
        msgId={msg.id}
        day={day}
        variant={isHandoff ? "handoff" : "collab"}
        subtype={`group-${classification.subtype}`}
        source={source}
        badge={badge}
        ts={msg.ts}
        seqLabel={`#${msg.seq}`}
        bodyText={displayText}
        collapsible={isLongNoticeBody(msg.text)}
        highlighted={quoteFlashed}
        hideAction={hideAction}
        markdown={markdown}
      >
        {docChips}
        {deliveryReasons}
      </SystemNoticeTier2Card>
    );
  }

  // Tier 3 · Group stall / sandbox / delivery alert card (NEVER folded)
  if (classification.tier === 3) {
    const level: "warn" | "error" = classification.variant === "warn" ? "warn" : "error";
    const isSandbox = classification.sandboxDenied;
    const badge = isSandbox
      ? t("written.sn.badge.sandboxDenied", "沙箱边界拦截")
      : level === "warn"
        ? t("written.sn.badge.stalledWarn", "严重停滞告警")
        : /暂无可用备选身份/.test(msg.text)
          ? t("written.sn.badge.noFallbackHalt", "无候补已暂停")
          : t("written.sn.badge.deliveryError", "投递异常");
    const title = isSandbox
      ? t("written.sn.group.sandboxTitle", "写入路径被工作区沙箱拦截")
      : level === "warn"
        ? t("written.sn.group.stalledTitle", "成员停滞 / 投递滞留提醒")
        : /暂无可用备选身份/.test(msg.text)
          ? t("written.sn.group.noFallbackTitle", "额度耗尽且无可用候补")
          : t("written.sn.group.deliveryErrorTitle", "群消息投递失败");

    return (
      <SystemNoticeTier3AlertCard
        msgId={msg.id}
        day={day}
        level={level}
        subtype={`group-${classification.subtype}`}
        badge={badge}
        title={title}
        ts={msg.ts}
        seqLabel={`#${msg.seq}`}
        bodyText={displayText}
        highlighted={quoteFlashed}
        onOpenWorkspaceSettings={isSandbox ? onOpenWorkspaceSettings : undefined}
        markdown={markdown}
      >
        {docChips}
        {deliveryReasons}
      </SystemNoticeTier3AlertCard>
    );
  }

  // Tier 4 · Group rejected / cancelled quiet dashed strip
  const isCancelled = /已取消/.test(msg.text);
  return (
    <SystemNoticeTier4QuietStrip
      msgId={msg.id}
      day={day}
      subtype={`group-${classification.subtype}`}
      badge={isCancelled ? t("written.sn.badge.cancelled", "已取消") : t("written.sec.chat.actionStatusRejected", "已拒绝")}
      ts={msg.ts}
      seqLabel={`#${msg.seq}`}
      bodyText={displayText}
      highlighted={quoteFlashed}
      markdown={markdown}
      footerExtra={deliveryReasons}
    />
  );
});

const UnreportedTurnCard = memo(function UnreportedTurnCard({
  turn, memberLabel, expanded, onToggle, onOpenDoc, onFileLink, onExternalLink, onOpenMemberContext,
}: {
  turn: UnreportedTurnNotice; memberLabel: string; expanded: boolean;
  onToggle: (id: string) => void; onOpenDoc: (docName: string) => void;
  onFileLink?: (file: FileLinkTarget) => void; onExternalLink?: (url: string) => void;
  onOpenMemberContext?: (memberId: string) => void;
}) {
  const title = `${memberLabel} 本轮执行结束，未在群里汇报`;
  const preview = turn.preview.trim();
  const fullText = turn.text.trim();
  return (
    <article className="written-unreported-card" data-unreported-turn={turn.id} data-expanded={expanded ? "true" : "false"}>
      <div className="written-unreported-head">
        <button type="button" className="written-unreported-toggle" aria-expanded={expanded} onClick={() => onToggle(turn.id)}>
          <Icon name={expanded ? "chevron-down" : "chevron-right"} />
          <span className="written-unreported-title" title={title}>{title}</span>
        </button>
        <span className="written-unreported-time">{formatTime(turn.ts)}</span>
        <div className="written-unreported-actions">
          <Button size="small" variant="quiet" onClick={() => onToggle(turn.id)}>{expanded ? "收起" : "展开"}</Button>
          {onOpenMemberContext && <Button size="small" variant="quiet" onClick={() => onOpenMemberContext(turn.memberId)}>查看上下文</Button>}
        </div>
      </div>
      {!expanded && preview && <p className="written-unreported-preview" title={preview}>{preview}</p>}
      {expanded && (
        <div className="written-unreported-body">
          {fullText ? <MarkdownContent text={fullText} variant="chat" className="spt-text" onDocLink={onOpenDoc} onFileLink={onFileLink} onExternalLink={onExternalLink} />
            : <p className="written-unreported-empty">本轮未产生可展示的文本输出。</p>}
          {onOpenMemberContext && (
            <div className="written-unreported-foot">
              <Button size="small" variant="quiet" onClick={() => onOpenMemberContext(turn.memberId)}>打开成员上下文</Button>
            </div>
          )}
        </div>
      )}
    </article>
  );
});

export interface ChatTimelineProps {
  workspaceId: string;
  group: Group;
  chat: ChatListResponse | null;
  previewing?: boolean;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  hideSystemNotices?: boolean;
  hiddenNoticeCategories?: readonly SystemNoticeHideCategory[];
  onHideNoticeCategory?: (category: SystemNoticeHideCategory) => void;
  onShowSystemNotices?: () => void;
  memberAvatars?: ReadonlyMap<string, string>;
  secretaryAvatars?: ReadonlyMap<string, string>;
  secretaryPrimarySeats?: ReadonlyMap<string, PrimarySeatAvatarHint>;
  secretaryNames?: ReadonlyMap<string, string>;
  knownDocNames: ReadonlySet<string>;
  forwardTargets?: ForwardTargets;
  scrollSignal: number;
  visible?: boolean;
  shortcutsActive?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => Promise<void>;
  onOpenDoc: (docName: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onOpenMemberContext?: (memberId: string) => void;
  onStartMember?: (memberId: string) => Promise<boolean | void>;
  onApplyFallback?: (memberId: string, identityId?: string) => Promise<void>;
  onEditMemberIdentity?: (memberId: string) => void;
  onOpenWorkspaceSettings?: () => void;
  onQuote: (quote: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => void;
  onReplyMessage?: (msg: ChatMessage) => void;
  onResend: (messageId: string, to: string, confirmUncertain?: boolean) => Promise<void>;
  onForwarded?: () => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function ChatTimeline({
  workspaceId,
  group,
  chat,
  previewing = false,
  statuses,
  hideSystemNotices = true,
  hiddenNoticeCategories,
  onHideNoticeCategory,
  onShowSystemNotices,
  memberAvatars,
  secretaryAvatars,
  secretaryPrimarySeats,
  secretaryNames,
  knownDocNames,
  forwardTargets,
  scrollSignal,
  visible = true,
  shortcutsActive = true,
  loadingOlder = false,
  onLoadOlder,
  onOpenDoc,
  onFileLink,
  onExternalLink,
  onOpenMemberContext,
  onStartMember,
  onApplyFallback,
  onEditMemberIdentity,
  onOpenWorkspaceSettings,
  onQuote,
  onReplyMessage,
  onResend,
  onForwarded,
  onStatus,
}: ChatTimelineProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevSignalRef = useRef(scrollSignal);
  const flashTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<{ quote: MessageQuote; stepsLeft: number } | null>(null);
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  const busyDeliveryRef = useRef(new Set<string>());
  const [quoteFlashedId, setQuoteFlashedId] = useState<string | null>(null);
  const [openActionsMsgId, setOpenActionsMsgId] = useState<string | null>(null);
  const [resendTarget, setResendTarget] = useState<{ messageId: string; to: string; name: string; uncertain?: boolean } | null>(null);
  const [resending, setResending] = useState(false);
  const [busyDeliveryKeys, setBusyDeliveryKeys] = useState<ReadonlySet<string>>(() => EMPTY_STRING_SET);
  const [limitState, setLimitState] = useState<{ key: string; limit: number }>(() => ({
    key: `group:${workspaceId}`,
    limit: INITIAL_RENDER_WINDOW,
  }));
  const [expandedTurns, setExpandedTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [lightbox, setLightbox] = useState<{ images: readonly ChatAttachmentItem[]; index: number } | null>(null);
  const anchorRef = useRef<UseChatScrollAnchorResult | null>(null);
  const toggleUnreportedTurn = useCallback((id: string) => {
    setExpandedTurns((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }, []);
  const runDeliveryAction = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (busyDeliveryRef.current.has(key)) return undefined;
    busyDeliveryRef.current.add(key);
    setBusyDeliveryKeys(new Set(busyDeliveryRef.current));
    try { return await fn(); } finally { busyDeliveryRef.current.delete(key); setBusyDeliveryKeys(new Set(busyDeliveryRef.current)); }
  }, []);
  const groupActive = groupLifecycle(group) === "active";
  const handleStartMember = useCallback(async (memberId: string) =>
    onStartMember ? (await runDeliveryAction(`start:${memberId}`, async () => (await onStartMember(memberId)) !== false)) === true : false,
  [onStartMember, runDeliveryAction]);
  const handleApplyFallback = useCallback(async (memberId: string, identityId?: string) => {
    if (!onApplyFallback || !groupActive) return;
    await runDeliveryAction(`fallback:${memberId}`, () => onApplyFallback(memberId, identityId));
  }, [groupActive, onApplyFallback, runDeliveryAction]);
  const handleRetryDelivery = useCallback(async (del: DeliveryEvent) => {
    await runDeliveryAction(`retry:${del.messageId}:${del.to}`, async () => {
      const st = statusesRef.current?.get(del.to)?.status.state;
      if ((st === "stopped" || st === "error" || st === "exited") && onStartMember && !(await handleStartMember(del.to))) return;
      await onResend(del.messageId, del.to);
    });
  }, [handleStartMember, onResend, onStartMember, runDeliveryAction]);
  const onRowRetryDelivery = useCallback((del: DeliveryEvent) => {
    void handleRetryDelivery(del);
  }, [handleRetryDelivery]);
  const onRowStartMember = useMemo(
    () => (onStartMember ? (id: string) => { void handleStartMember(id); } : undefined),
    [onStartMember, handleStartMember],
  );
  const onRowApplyFallback = useMemo(
    () => (onApplyFallback ? (id: string, identityId?: string) => { void handleApplyFallback(id, identityId); } : undefined),
    [onApplyFallback, handleApplyFallback],
  );
  useEffect(() => {
    setLightbox(null);
  }, [workspaceId]);
  const attachmentScope = useMemo<AttachmentScope>(() => ({ scope: "group", workspaceId }), [workspaceId]);
  const handleOpenLightbox = useCallback((images: readonly ChatAttachmentItem[], index: number) => {
    setLightbox({ images, index });
  }, []);
  const sessionKey = `group:${workspaceId}`;

  const locale = useUiLocale();
  const { identities } = useWrittenIdentityContext();
  const memberNamesEntries = group.members.map(
    (m) => [m.id, memberDisplayName(m, identities)] as const,
  );
  const memberNamesSig = buildStringEntriesSignature(memberNamesEntries);
  const memberNames = useStableBySignature(memberNamesSig, () => new Map(memberNamesEntries));
  const secretaryNamesEntries = secretaryNames ? [...secretaryNames.entries()] : null;
  const secretaryNamesSig = secretaryNamesEntries ? `1\u0002${buildStringEntriesSignature(secretaryNamesEntries)}` : "0";
  const stableSecretaryNames = useStableBySignature(secretaryNamesSig, () =>
    secretaryNamesEntries ? new Map(secretaryNamesEntries) : undefined,
  );
  const memberPrimarySeats = useMemo(() => {
    const map = new Map<string, PrimarySeatAvatarHint>();
    for (const m of group.members) {
      const hint = primarySeatAvatarHint(m, m.overrideAvatar);
      if (hint) map.set(m.id, hint);
    }
    return map;
  }, [group.members]);
  const activeMemberIdsList = group.members.filter((m) => m.disabled !== true).map((m) => m.id);
  const activeMemberIds = useStableBySignature(
    activeMemberIdsList.join("\0"),
    () => new Set(activeMemberIdsList),
  );
  const coSecretaryIdsList = groupCoSecretaryIds(group);
  const coSecretaryIds = useStableBySignature(
    coSecretaryIdsList.join("\0"),
    () => [...coSecretaryIdsList],
  );

  const sendingKey = (chat?.sending ?? []).join("\0");
  const steeringKey = (chat?.steering ?? []).join("\0");
  const sendingSet = useMemo(
    () => (sendingKey ? new Set(sendingKey.split("\0")) : EMPTY_STRING_SET),
    [sendingKey],
  );
  const steeringSet = useMemo(
    () => (steeringKey ? new Set(steeringKey.split("\0")) : EMPTY_STRING_SET),
    [steeringKey],
  );

  const steadyRenderLimit = limitState.key === sessionKey ? limitState.limit : INITIAL_RENDER_WINDOW;

  const baseTimeline = useMemo(() => {
    const msgs: ChatMessage[] = [];
    const byId = new Map<string, ReplyPreview>();
    const latestDelivery = new Map<string, DeliveryEvent>();
    const acks = new Map<string, string[]>();
    for (const ev of chat?.events ?? []) {
      if (ev.type === "message") {
        msgs.push(ev);
        byId.set(ev.id, ev);
      } else if (ev.type === "delivery") {
        latestDelivery.set(`${ev.messageId}\0${ev.to}`, ev);
      } else if (ev.type === "ack") {
        const list = acks.get((ev as AckEvent).messageId) ?? [];
        if (!list.includes(ev.from)) list.push(ev.from);
        acks.set(ev.messageId, list);
      }
    }
    const fullyCancelledMsgIds = collectFullyCancelledMessageIds(latestDelivery.values());
    const activeMsgs = fullyCancelledMsgIds.size > 0
      ? msgs.filter((m) => !fullyCancelledMsgIds.has(m.id))
      : msgs;

    const byMsg = new Map<string, DeliveryEvent[]>();
    for (const del of latestDelivery.values()) {
      if (del.reason && HIDDEN_DELIVERY_REASONS.has(del.reason)) continue;
      const list = byMsg.get(del.messageId) ?? [];
      list.push(del);
      byMsg.set(del.messageId, list);
    }

    const activeDeliveryKeys = new Set<string>();
    for (const row of chat?.activeDeliveries ?? []) {
      activeDeliveryKeys.add(`${row.messageId}\0${row.to}`);
    }
    const queuedPositionByKey = new Map<string, number>();
    for (const row of chat?.queuedDeliveries ?? []) {
      queuedPositionByKey.set(`${row.messageId}\0${row.to}`, row.position);
    }

    const effectiveHiddenCategories =
      hiddenNoticeCategories !== undefined
        ? hiddenNoticeCategories
        : hideSystemNotices
          ? DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES
          : [];
    const visibleMsgs =
      effectiveHiddenCategories.length > 0
        ? activeMsgs.filter((m) => !isGroupSystemNoticeHidden(m, effectiveHiddenCategories, byMsg.get(m.id)))
        : activeMsgs;
    const hiddenSysCount = activeMsgs.length - visibleMsgs.length;

    const saved = readChatScrollAnchor(sessionKey);
    const rawAnchorId = saved && !saved.atBottom ? saved.anchorId : undefined;
    const activeAnchorId = rawAnchorId
      ? resolveVisibleAnchorId(
          rawAnchorId,
          visibleMsgs.map((m) => m.id),
          activeMsgs.map((m) => m.id),
        )
      : undefined;
    let minAnchorRequired = 0;
    if (activeAnchorId) {
      const anchorIdx = visibleMsgs.findIndex((m) => m.id === activeAnchorId);
      if (anchorIdx >= 0) {
        minAnchorRequired = visibleMsgs.length - anchorIdx + 10;
      }
    }

    return {
      allMessages: activeMsgs,
      visibleMessages: visibleMsgs,
      hiddenSystemCount: hiddenSysCount,
      byId,
      byMsg,
      acks,
      activeDeliveryKeys,
      queuedPositionByKey,
      minAnchorRequired,
    };
  }, [chat?.events, chat?.activeDeliveries, chat?.queuedDeliveries, hideSystemNotices, hiddenNoticeCategories, sessionKey]);

  const progressive = useProgressiveChatWindow({
    sessionKey,
    totalCount: baseTimeline.visibleMessages.length,
    oldestItemKey: baseTimeline.visibleMessages[0]?.id ?? null,
    firstPaintCount: DEFAULT_CHAT_FIRST_PAINT_COUNT,
    steadyCount: Math.max(steadyRenderLimit, baseTimeline.minAnchorRequired),
    minRequiredCount: baseTimeline.minAnchorRequired,
    itemChars: (index) => baseTimeline.visibleMessages[baseTimeline.visibleMessages.length - 1 - index].text.length,
    scrollRef,
    onBeforeExpand: () => {
      if (anchorRef.current && !anchorRef.current.atBottomRef.current) {
        anchorRef.current.beforePrepend();
      }
    },
  });

  const { allMessages, visibleMessages, hiddenSystemCount } = baseTimeline;
  const effectiveLimit = Math.max(steadyRenderLimit, baseTimeline.minAnchorRequired);

  const rowItems = useMemo(() => {
    const startIndex = Math.max(0, visibleMessages.length - progressive.visibleCount);
    const slice = visibleMessages.slice(startIndex);
    const visibleIds = new Set(slice.map((m) => m.id));
    const previews = chat?.replyPreviews ?? {};

    let lastDay = "";
    let prevSender = "";
    let prevTs = 0;
    return slice.map((msg) => {
      const day = formatDay(msg.ts);
      const showDay = Boolean(day && day !== lastDay);
      if (day) lastDay = day;

      const isSystem = msg.from === "system";
      const msgMs = Date.parse(msg.ts);
      const senderKey = messageSenderKey(msg);
      const continued =
        !showDay &&
        !isSystem &&
        msg.kind !== "steer" &&
        prevSender === senderKey &&
        Number.isFinite(msgMs) &&
        Number.isFinite(prevTs) &&
        msgMs - prevTs < 5 * 60_000;
      prevSender = isSystem ? "" : senderKey;
      prevTs = Number.isFinite(msgMs) ? msgMs : 0;

      const replyTarget = msg.replyTo ? (baseTimeline.byId.get(msg.replyTo) ?? previews[msg.replyTo]) : undefined;
      const rowDeliveries = baseTimeline.byMsg.get(msg.id) ?? EMPTY_DELIVERIES;
      let deliveryQueueStates: Record<string, DeliveryQueueState> | undefined;
      const sigParts: string[] = [];
      for (const del of rowDeliveries) {
        const pairKey = `${del.messageId}\0${del.to}`;
        const isActive = baseTimeline.activeDeliveryKeys.has(pairKey);
        const queuePosition = !isActive ? baseTimeline.queuedPositionByKey.get(pairKey) : undefined;
        if (isActive || queuePosition !== undefined) {
          if (!deliveryQueueStates) deliveryQueueStates = {};
          deliveryQueueStates[pairKey] = {
            ...(isActive ? { isActive: true } : {}),
            ...(queuePosition !== undefined ? { queuePosition } : {}),
          };
          sigParts.push(`${del.to}:${isActive ? "A" : `Q${queuePosition}`}`);
        }
      }
      return {
        msg,
        day,
        showDay,
        continued,
        replyTarget,
        replyInWindow: Boolean(msg.replyTo && visibleIds.has(msg.replyTo)),
        deliveries: rowDeliveries,
        acks: baseTimeline.acks.get(msg.id) ?? EMPTY_ACKS,
        queueMetaSignature: sigParts.join(","),
        deliveryQueueStates,
      };
    });
  }, [visibleMessages, progressive.visibleCount, chat?.replyPreviews, baseTimeline, locale]);

  const renderBlocks = useMemo(() => segmentGroupTimelineItems(rowItems), [rowItems]);

  const allItemKeys = useMemo(() => allMessages.map((m) => m.id), [allMessages]);
  const itemKeys = useMemo(() => visibleMessages.map((m) => m.id), [visibleMessages]);
  const lastMsg = visibleMessages[visibleMessages.length - 1];
  const unreportedTurns = chat?.unreportedTurns ?? EMPTY_UNREPORTED;
  const hiddenLocalCount = Math.max(
    0,
    visibleMessages.length - Math.max(rowItems.length, Math.min(visibleMessages.length, effectiveLimit)),
  );
  const canLoadOlder = hiddenLocalCount > 0 || Boolean(chat?.hasMore && onLoadOlder);
  const turnBuckets = useMemo(() => {
    const sliceOffset = Math.max(0, visibleMessages.length - rowItems.length);
    const prevHiddenSeq = sliceOffset > 0 ? visibleMessages[sliceOffset - 1]?.seq : undefined;
    const windowFloorSeq = prevHiddenSeq !== undefined
      ? (allMessages.find((m) => m.seq > prevHiddenSeq)?.seq ?? rowItems[0]?.msg.seq)
      : allMessages[0]?.seq;
    return bucketUnreportedTurns(renderBlocks.map((b) => b.maxSeq), unreportedTurns, canLoadOlder || sliceOffset > 0, windowFloorSeq);
  }, [allMessages, visibleMessages, rowItems, renderBlocks, unreportedTurns, canLoadOlder]);
  const anchor = useChatScrollAnchor({
    sessionKey,
    scrollRef,
    itemKeys,
    allItemKeys,
    ready: Boolean(chat),
    hasMoreOlder: Boolean(chat?.hasMore),
    liveSignal: `${rowItems.length}:${lastMsg?.id ?? ""}:${lastMsg?.text.length ?? 0}:${unreportedTurns.length}:${unreportedTurns.at(-1)?.id ?? ""}`,
    visible,
    active: !previewing && shortcutsActive && !resendTarget,
    modalScope: "background",
  });
  anchorRef.current = anchor;

  useEffect(() => {
    setQuoteFlashedId(null);
    setOpenActionsMsgId(null);
    setLimitState({ key: `group:${workspaceId}`, limit: INITIAL_RENDER_WINDOW });
    setExpandedTurns(new Set());
    pendingJumpRef.current = null;
    clearTransientQuoteHighlight();
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, [workspaceId]);

  useEffect(() => () => {
    clearTransientQuoteHighlight();
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const messageById = useMemo(
    () => new Map(allMessages.map((m) => [m.id, m])),
    [allMessages],
  );

  const resolveSelectionMessage = useCallback(
    (messageId: string) => {
      const m = messageById.get(messageId);
      if (!m || m.from === "system") return null;
      return { seq: m.seq, author: messageAuthorLabel(m, memberNames), sourceFrom: m.from };
    },
    [messageById, memberNames],
  );

  const handleForwardOpenChange = useCallback((messageId: string, open: boolean) => {
    setOpenActionsMsgId((cur) => (open ? messageId : cur === messageId ? null : cur));
  }, []);

  const jumpToQuote = useStableCallback((quote: MessageQuote) => {
    const index = visibleMessages.findIndex((m) => m.id === quote.messageId);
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
    if (messageById.has(quote.messageId)) {
      onStatus(t("written.chat.quoteHiddenSystem", "原消息属于当前已隐藏的系统提示，可点击顶栏恢复显示。"));
      return;
    }
    if (chat?.hasMore && onLoadOlder && !loadingOlder) {
      pendingJumpRef.current = { quote, stepsLeft: MAX_JUMP_LOAD_STEPS };
      void onLoadOlder();
      return;
    }
    onStatus("原消息已不在当前记录中。");
  });

  const jumpToMessage = useCallback(
    (targetId: string) => jumpToQuote({ messageId: targetId, excerpt: "", whole: true }),
    [jumpToQuote],
  );

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || loadingOlder) return;
    const index = visibleMessages.findIndex((m) => m.id === pending.quote.messageId);
    if (index >= 0 && !progressive.showItem(index)) return;
    const found = findMessageElement(scrollRef.current, pending.quote.messageId);
    if (found) {
      pendingJumpRef.current = null;
      highlightQuotedTarget(found, pending.quote, flashTimerRef, setQuoteFlashedId);
      return;
    }
    if (index < 0 && messageById.has(pending.quote.messageId)) {
      pendingJumpRef.current = null;
      onStatus(t("written.chat.quoteHiddenSystem", "原消息属于当前已隐藏的系统提示，可点击顶栏恢复显示。"));
      return;
    }
    if (pending.stepsLeft > 1 && chat?.hasMore && onLoadOlder) {
      pendingJumpRef.current = { quote: pending.quote, stepsLeft: pending.stepsLeft - 1 };
      void onLoadOlder();
      return;
    }
    pendingJumpRef.current = null;
    onStatus("未找到对应原消息（可能已被清理或超出历史加载范围）。");
  }, [rowItems.length, visibleMessages, loadingOlder, chat?.hasMore, messageById, onLoadOlder, onStatus, progressive]);

  /** Raises the limit; the progressive window then mounts the added rows in batches. */
  const revealOlder = useCallback(() => {
    const rendered = Math.max(rowItems.length, effectiveLimit);
    if (hiddenLocalCount > 0) {
      setLimitState({ key: sessionKey, limit: rendered + RENDER_STEP });
    } else if (chat?.hasMore && onLoadOlder && !loadingOlder) {
      setLimitState({ key: sessionKey, limit: rendered + 100 });
      void onLoadOlder();
    }
  }, [rowItems.length, effectiveLimit, hiddenLocalCount, sessionKey, chat?.hasMore, onLoadOlder, loadingOlder]);

  useEffect(() => {
    if (prevSignalRef.current !== scrollSignal) {
      prevSignalRef.current = scrollSignal;
      anchor.scrollToBottom({ behavior: "auto" });
    }
  }, [scrollSignal, anchor]);

  const handleScroll = () => {
    anchor.handleScroll();
    if (anchor.isProgrammaticScroll()) return;
    const el = scrollRef.current;
    if (el && el.scrollTop < 120 && hiddenLocalCount > 0) {
      revealOlder();
    }
  };

  const renderUnreportedTurn = (turn: UnreportedTurnNotice) => (
    <UnreportedTurnCard
      key={turn.id}
      turn={turn}
      memberLabel={turn.memberName?.trim() || memberNames.get(turn.memberId) || turn.memberId}
      expanded={expandedTurns.has(turn.id)}
      onToggle={toggleUnreportedTurn}
      onOpenDoc={onOpenDoc}
      onFileLink={onFileLink}
      onExternalLink={onExternalLink}
      onOpenMemberContext={onOpenMemberContext}
    />
  );

  return (
    <div className="cs-stage" inert={previewing} aria-busy={previewing || undefined}>
      <div
        ref={scrollRef}
        className="written-messages-scroll paper-scroll-body"
        id="chat-scroll"
        onScroll={handleScroll}
      >
      <TranscriptStream id="chat-messages" ariaLabel="群聊消息" className="written-transcript">
        {canLoadOlder && (
          <div className="written-history-loader">
            <Button size="small" variant="quiet" busy={loadingOlder} onClick={revealOlder}>
              {hiddenLocalCount > 0
                ? `展开更早消息（当前显示最近 ${rowItems.length} 条）`
                : `加载更早历史消息${chat?.totalMessages ? `（共 ${chat.totalMessages} 条）` : ""}`}
            </Button>
          </div>
        )}
        {rowItems.length === 0 ? (
          <>
            {hideSystemNotices && hiddenSystemCount > 0 ? (
              <div className="written-sys-hidden-empty" data-system-notices-empty="">
                <span>{formatHiddenSystemNoticesSummary(hiddenSystemCount)}</span>
                {onShowSystemNotices && (
                  <Button size="small" variant="quiet" onClick={onShowSystemNotices}>
                    {t("written.chat.showSystemNotices", "显示系统提示")}
                  </Button>
                )}
              </div>
            ) : turnBuckets.leading.length === 0 ? (
              <p className="spt-empty">
                {group.members.filter((m) => m.disabled !== true).length === 1
                  ? t("written.chat.emptySingle", "还没有消息。发一条消息开始对话。")
                  : t("written.chat.emptyGroup", "还没有消息。发一条消息开始协作，未 @ 成员时默认发给负责人。")}
              </p>
            ) : null}
            {turnBuckets.leading.map(renderUnreportedTurn)}
          </>
        ) : (
          <>
            {turnBuckets.leading.map(renderUnreportedTurn)}
            {renderBlocks.map((block, idx) => {
              const trailingTurns = turnBuckets.afterRow.get(idx);
              if (block.type !== "row") {
                return (
                  <div key={block.key} style={{ display: "contents" }}>
                    <GroupSystemNoticeBlock
                      block={block}
                      memberNames={memberNames}
                      secretaryNames={stableSecretaryNames}
                      primarySecretaryId={group.secretaryId}
                      coSecretaryIds={coSecretaryIds}
                      knownDocNames={knownDocNames}
                      quoteFlashed={Boolean(quoteFlashedId && block.ids.includes(quoteFlashedId))}
                      onOpenDoc={onOpenDoc}
                      onFileLink={onFileLink}
                      onExternalLink={onExternalLink}
                      onOpenWorkspaceSettings={onOpenWorkspaceSettings}
                      onHideNoticeCategory={onHideNoticeCategory}
                    />
                    {trailingTurns?.map(renderUnreportedTurn)}
                  </div>
                );
              }
              const item = block.row;
              const secId = item.msg.from === "secretary" ? item.msg.xSecretary?.id : undefined;
              const secretaryRoleLabel =
                secId && coSecretaryIds.length > 0
                  ? secId === group.secretaryId
                    ? "主秘书"
                    : coSecretaryIds.includes(secId)
                      ? "副秘书"
                      : undefined
                  : undefined;
              const rowAvatarSrc = resolveGroupMessageAvatar({
                msg: item.msg,
                identities,
                memberAvatars,
                memberPrimarySeats,
                secretaryAvatars,
                secretaryPrimarySeats,
              });
              return (
                <div key={item.msg.id} style={{ display: "contents" }}>
                  <ChatMessageRow
                    item={item}
                    attachmentScope={attachmentScope}
                    groupName={group.name}
                    groupActive={groupActive}
                    leadMemberId={group.leadMemberId}
                    memberNames={memberNames}
                    activeMemberIds={activeMemberIds}
                    statuses={statuses}
                    busyDeliveryKeys={busyDeliveryKeys}
                    secretaryNames={stableSecretaryNames}
                    primarySecretaryId={group.secretaryId}
                    coSecretaryIds={coSecretaryIds}
                    secretaryRoleLabel={secretaryRoleLabel}
                    avatarSrc={rowAvatarSrc}
                    knownDocNames={knownDocNames}
                    forwardTargets={forwardTargets}
                    sendingSet={sendingSet}
                    steeringSet={steeringSet}
                    highlighted={false}
                    quoteFlashed={quoteFlashedId === item.msg.id}
                    actionsOpen={openActionsMsgId === item.msg.id}
                    onOpenDoc={onOpenDoc}
                    onFileLink={onFileLink}
                    onExternalLink={onExternalLink}
                    onQuote={onQuote}
                    onReplyMessage={onReplyMessage}
                    onJumpToMessage={jumpToMessage}
                    onJumpToQuote={jumpToQuote}
                    onForwardOpenChange={handleForwardOpenChange}
                    onForwarded={onForwarded}
                    onStatus={onStatus}
                    onRequestResend={setResendTarget}
                    onRetryDelivery={onRowRetryDelivery}
                    onStartMember={onRowStartMember}
                    onApplyFallback={onRowApplyFallback}
                    onEditMemberIdentity={onEditMemberIdentity}
                    onOpenWorkspaceSettings={onOpenWorkspaceSettings}
                    onOpenLightbox={handleOpenLightbox}
                  />
                  {trailingTurns?.map(renderUnreportedTurn)}
                </div>
              );
            })}
          </>
        )}
      </TranscriptStream>

      <SelectionQuoteBar
        containerRef={scrollRef}
        resolveMessage={resolveSelectionMessage}
        onQuote={(q) => onQuote(q, true)}
        onStatus={onStatus}
      />

      <ScopedImageLightbox
        scope={attachmentScope}
        state={lightbox}
        onIndexChange={(nextIndex) => setLightbox((cur) => (cur ? { ...cur, index: nextIndex } : null))}
        onClose={() => setLightbox(null)}
      />

      <ConfirmDialog
        open={Boolean(resendTarget)}
        title="确认重发消息"
        text={
          resendTarget
            ? resendTarget.uncertain
              ? `该消息可能已送达「${resendTarget.name}」会话，重新发送可能导致重复执行，请先确认上下文后再继续。`
              : `请先确认「${resendTarget.name}」确实未收到该消息，再决定是否重新投递，避免重复执行。`
            : ""
        }
        confirmLabel="确认重发"
        busy={resending}
        onCancel={() => {
          if (!resending) setResendTarget(null);
        }}
        onConfirm={() => {
          if (!resendTarget) return;
          const target = resendTarget;
          setResending(true);
          void onResend(target.messageId, target.to, true).finally(() => {
            setResending(false);
            setResendTarget(null);
          });
        }}
      />
      </div>
      <ScrollToBottomButton
        visible={anchor.showButton}
        unreadCount={anchor.unreadCount}
        onClick={() => anchor.scrollToBottom({ behavior: "smooth" })}
      />
    </div>
  );
}
