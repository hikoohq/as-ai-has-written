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
import { extractDocRefs, findDocRefMatches } from "./doc-refs.js";
import {
  buildInlineMentionTargets,
  buildTopMentionBadges,
  findInlineMentionMatches,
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
  resolveGroupMessageAvatar,
  resolveSeatPrimaryOrigin,
  type PrimarySeatAvatarHint,
} from "./member-fallback.js";
import {
  authorSnapshotEngineTag,
  bucketUnreportedTurns,
  canConfirmResendDelivery,
  deliveryResendButtonLabel,
  HIDDEN_DELIVERY_REASONS,
  isDeliveryRetryable,
  isGroupSystemNotice,
  isUncertainDelivery,
  messageSenderKey,
  resolveDeliveryStatusInfo,
} from "./system-notice-pref.js";
import { formatHiddenSystemNoticesSummary } from "./SystemNoticeToggle.js";
import { readChatScrollAnchor, resolveVisibleAnchorId, useChatScrollAnchor } from "./useChatScrollAnchor.js";
import { AvatarBadge, useWrittenIdentityContext } from "./v21-widgets.js";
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

function sameQuotes(a: readonly MessageQuote[] | undefined, b: readonly MessageQuote[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].messageId !== b[i].messageId ||
      a[i].excerpt !== b[i].excerpt ||
      a[i].note !== b[i].note ||
      a[i].whole !== b[i].whole
    ) {
      return false;
    }
  }
  return true;
}

function sameDeliveries(a: readonly DeliveryEvent[], b: readonly DeliveryEvent[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].to !== b[i].to || a[i].status !== b[i].status || a[i].reason !== b[i].reason || a[i].xTurnId !== b[i].xTurnId || a[i].xTargetSnapshot?.name !== b[i].xTargetSnapshot?.name || a[i].xTargetSnapshot?.targetId !== b[i].xTargetSnapshot?.targetId) return false;
  }
  return true;
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const deliveryTargetLabel = (del: DeliveryEvent, memberNames: ReadonlyMap<string, string>) =>
  del.xTargetSnapshot?.name?.trim() || memberNames.get(del.to) || del.to;

function areChatRowPropsEqual(prev: ChatMessageRowProps, next: ChatMessageRowProps): boolean {
  if (
    prev.highlighted !== next.highlighted ||
    prev.quoteFlashed !== next.quoteFlashed ||
    prev.actionsOpen !== next.actionsOpen ||
    prev.groupName !== next.groupName ||
    prev.groupActive !== next.groupActive ||
    prev.leadMemberId !== next.leadMemberId ||
    prev.secretaryRoleLabel !== next.secretaryRoleLabel ||
    prev.avatarSrc !== next.avatarSrc ||
    prev.memberNames !== next.memberNames ||
    prev.activeMemberIds !== next.activeMemberIds ||
    prev.secretaryNames !== next.secretaryNames ||
    prev.primarySecretaryId !== next.primarySecretaryId ||
    !sameStrings(prev.coSecretaryIds, next.coSecretaryIds) ||
    prev.knownDocNames !== next.knownDocNames ||
    prev.forwardTargets !== next.forwardTargets ||
    prev.onOpenDoc !== next.onOpenDoc ||
    prev.onFileLink !== next.onFileLink ||
    prev.onExternalLink !== next.onExternalLink ||
    prev.onQuote !== next.onQuote ||
    prev.onReplyMessage !== next.onReplyMessage ||
    prev.onJumpToMessage !== next.onJumpToMessage ||
    prev.onJumpToQuote !== next.onJumpToQuote ||
    prev.onForwardOpenChange !== next.onForwardOpenChange ||
    prev.onForwarded !== next.onForwarded ||
    prev.onStatus !== next.onStatus ||
    prev.onRequestResend !== next.onRequestResend ||
    prev.onRetryDelivery !== next.onRetryDelivery ||
    prev.onStartMember !== next.onStartMember ||
    prev.onApplyFallback !== next.onApplyFallback ||
    prev.onEditMemberIdentity !== next.onEditMemberIdentity
  ) {
    return false;
  }
  const a = prev.item;
  const b = next.item;
  if (a !== b) {
    if (
      a.msg !== b.msg &&
      (a.msg.id !== b.msg.id ||
        a.msg.seq !== b.msg.seq ||
        a.msg.ts !== b.msg.ts ||
        a.msg.text !== b.msg.text ||
        a.msg.preamble !== b.msg.preamble ||
        a.msg.xQuoteOnly !== b.msg.xQuoteOnly ||
        a.msg.xAttachmentOnly !== b.msg.xAttachmentOnly ||
        a.msg.xAuthorSnapshot?.name !== b.msg.xAuthorSnapshot?.name ||
        a.msg.xAuthorSnapshot?.identity !== b.msg.xAuthorSnapshot?.identity ||
        a.msg.xAuthorSnapshot?.harnessId !== b.msg.xAuthorSnapshot?.harnessId ||
        a.msg.xAuthorSnapshot?.targetId !== b.msg.xAuthorSnapshot?.targetId ||
        a.msg.xAuthorSnapshot?.avatar !== b.msg.xAuthorSnapshot?.avatar ||
        a.msg.xSecretary?.id !== b.msg.xSecretary?.id ||
        a.msg.xSecretary?.name !== b.msg.xSecretary?.name ||
        a.msg.xSecretary?.identity !== b.msg.xSecretary?.identity ||
        a.msg.xSecretary?.harnessId !== b.msg.xSecretary?.harnessId ||
        a.msg.xSecretary?.targetId !== b.msg.xSecretary?.targetId ||
        a.msg.xSecretary?.avatar !== b.msg.xSecretary?.avatar ||
        !sameQuotes(a.msg.quotes, b.msg.quotes) ||
        !sameStrings(a.msg.mentions, b.msg.mentions) ||
        !sameStrings(a.msg.xSecretaryMentions, b.msg.xSecretaryMentions) ||
        !sameStrings(a.msg.cc, b.msg.cc) ||
        !sameStrings(a.msg.xSecretaryCc, b.msg.xSecretaryCc) ||
        (a.msg.attachments?.length ?? 0) !== (b.msg.attachments?.length ?? 0) ||
        (a.msg.parts?.length ?? 0) !== (b.msg.parts?.length ?? 0))
    ) {
      return false;
    }
    if (
      a.day !== b.day ||
      a.showDay !== b.showDay ||
      a.continued !== b.continued ||
      a.replyInWindow !== b.replyInWindow ||
      a.replyTarget?.id !== b.replyTarget?.id ||
      a.replyTarget?.text !== b.replyTarget?.text ||
      a.replyTarget?.xAuthorSnapshot?.name !== b.replyTarget?.xAuthorSnapshot?.name ||
      !sameDeliveries(a.deliveries, b.deliveries) ||
      !sameStrings(a.acks, b.acks)
    ) {
      return false;
    }
  }
  for (const d of b.deliveries) {
    if (d.status === "unverified" && (prev.sendingSet !== next.sendingSet || prev.steeringSet !== next.steeringSet)) return false;
    if (d.status === "queued") {
      if (prev.statuses?.get(d.to)?.status.state !== next.statuses?.get(d.to)?.status.state || prev.busyDeliveryKeys.has(`start:${d.to}`) !== next.busyDeliveryKeys.has(`start:${d.to}`)) return false;
    }
    if (d.status === "failed" || d.status === "unverified") {
      const k = `retry:${d.messageId}:${d.to}`;
      const fk = `fallback:${d.to}`;
      const prevSt = prev.statuses?.get(d.to);
      const nextSt = next.statuses?.get(d.to);
      if (
        (prevSt?.quota?.state === "exhausted") !== (nextSt?.quota?.state === "exhausted") ||
        (prevSt?.status.state === "running" || prevSt?.status.state === "starting") !==
          (nextSt?.status.state === "running" || nextSt?.status.state === "starting") ||
        prevSt?.fallback?.decision?.decision !== nextSt?.fallback?.decision?.decision ||
        prevSt?.fallback?.decision?.recommendedFallback !== nextSt?.fallback?.decision?.recommendedFallback ||
        prevSt?.fallback?.recommendedLabel !== nextSt?.fallback?.recommendedLabel ||
        prev.busyDeliveryKeys.has(k) !== next.busyDeliveryKeys.has(k) ||
        prev.busyDeliveryKeys.has(fk) !== next.busyDeliveryKeys.has(fk)
      ) {
        return false;
      }
    }
  }
  return true;
}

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
): { tone: StatusTone; label: string; canResend: boolean } {
  return resolveDeliveryStatusInfo(delivery, memberName, sendingSet, steeringSet);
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
        .filter((d) => d.reason && !INTERNAL_DELIVERY_REASONS.has(d.reason))
        .map((d) => {
          const uncertain = d.status === "unverified" || (d.status === "failed" && isUncertainDelivery(d));
          return `${deliveryTargetLabel(d, memberNames)}：${friendlyDeliveryReason(d.reason!, uncertain)}`;
        }),
    [deliveries, memberNames],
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
    [knownDocNames, inlineMentionTargets, memberNames, secretaryNames],
  );

  const displayText = useMemo(
    () =>
      !isSystem && !msg.parts?.length
        ? stripLeadingMentionPrefix(msg.text, msg.mentions, msg.xSecretaryMentions)
        : msg.text,
    [isSystem, msg.parts?.length, msg.text, msg.mentions, msg.xSecretaryMentions],
  );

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
              text={msg.preamble}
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
                text={part.text}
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
          <span className="written-reply-quote-text">{messagePreview(replyTarget.text, 90)}</span>
        </button>
      ) : (
        <div className="written-reply-quote">
          <span className="written-reply-quote-meta">
            {messageAuthorLabel(replyTarget, memberNames)} #{replyTarget.seq}
          </span>
          <span className="written-reply-quote-text">{messagePreview(replyTarget.text, 90)}</span>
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
                  const info = isStartingQueued
                    ? { tone: "working" as StatusTone, label: `${name} 正在启动…`, canResend: false }
                    : isStoppedQueued
                      ? { tone: "waiting" as StatusTone, label: t("written.chat.memberStandby", "{name} 待命", { name }), canResend: false }
                      : deliveryStatusInfo(del, name, sendingSet, steeringSet);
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
                      {isStoppedQueued && onStartMember && <Button size="small" variant="quiet" busy={startBusy} disabled={startBusy} onClick={() => onStartMember(del.to)}>启动</Button>}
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
                {reason}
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
  const [renderLimit, setRenderLimit] = useState(INITIAL_RENDER_WINDOW);
  const [expandedTurns, setExpandedTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [lightbox, setLightbox] = useState<{ images: readonly ChatAttachmentItem[]; index: number } | null>(null);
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
  const memberNames = useMemo(
    () => new Map(group.members.map((m) => [m.id, memberDisplayName(m, identities)])),
    [group.members, identities],
  );
  const memberPrimarySeats = useMemo(() => {
    const map = new Map<string, PrimarySeatAvatarHint>();
    for (const m of group.members) {
      const customAvatar = m.overrideAvatar?.trim();
      if (!customAvatar) continue;
      const origin = resolveSeatPrimaryOrigin(m);
      if (origin) map.set(m.id, { origin, customAvatar });
    }
    return map;
  }, [group.members]);
  const activeMemberIds = useMemo(
    () => new Set(group.members.filter((m) => m.disabled !== true).map((m) => m.id)),
    [group.members],
  );
  const coSecretaryIds = useMemo(
    () => groupCoSecretaryIds(group),
    [group.secretaryId, group.coSecretaryIds],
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

  const { allMessages, visibleMessages, hiddenSystemCount, rowItems, effectiveLimit } = useMemo(() => {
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
    const byMsg = new Map<string, DeliveryEvent[]>();
    for (const del of latestDelivery.values()) {
      if (del.reason && HIDDEN_DELIVERY_REASONS.has(del.reason)) continue;
      const list = byMsg.get(del.messageId) ?? [];
      list.push(del);
      byMsg.set(del.messageId, list);
    }

    const visibleMsgs = hideSystemNotices ? msgs.filter((m) => !isGroupSystemNotice(m)) : msgs;
    const hiddenSysCount = msgs.length - visibleMsgs.length;

    const saved = readChatScrollAnchor(sessionKey);
    const rawAnchorId = saved && !saved.atBottom ? saved.anchorId : undefined;
    const activeAnchorId = rawAnchorId
      ? resolveVisibleAnchorId(
          rawAnchorId,
          visibleMsgs.map((m) => m.id),
          msgs.map((m) => m.id),
        )
      : undefined;
    let nextLimit = renderLimit;
    if (activeAnchorId && visibleMsgs.length > nextLimit) {
      const anchorIdx = visibleMsgs.findIndex((m) => m.id === activeAnchorId);
      if (anchorIdx >= 0) {
        const needed = visibleMsgs.length - anchorIdx + 10;
        if (needed > nextLimit) nextLimit = needed;
      }
    }
    const startIndex = Math.max(0, visibleMsgs.length - nextLimit);
    const slice = visibleMsgs.slice(startIndex);
    const visibleIds = new Set(slice.map((m) => m.id));
    const previews = chat?.replyPreviews ?? {};

    let lastDay = "";
    let prevSender = "";
    let prevTs = 0;
    const rows: ChatRowItem[] = slice.map((msg) => {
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

      const replyTarget = msg.replyTo ? (byId.get(msg.replyTo) ?? previews[msg.replyTo]) : undefined;
      return {
        msg,
        day,
        showDay,
        continued,
        replyTarget,
        replyInWindow: Boolean(msg.replyTo && visibleIds.has(msg.replyTo)),
        deliveries: byMsg.get(msg.id) ?? EMPTY_DELIVERIES,
        acks: acks.get(msg.id) ?? EMPTY_ACKS,
      };
    });

    return {
      allMessages: msgs,
      visibleMessages: visibleMsgs,
      hiddenSystemCount: hiddenSysCount,
      rowItems: rows,
      effectiveLimit: nextLimit,
    };
  }, [chat?.events, chat?.replyPreviews, hideSystemNotices, locale, renderLimit, sessionKey]);

  const allItemKeys = useMemo(() => allMessages.map((m) => m.id), [allMessages]);
  const itemKeys = useMemo(() => visibleMessages.map((m) => m.id), [visibleMessages]);
  const lastMsg = visibleMessages[visibleMessages.length - 1];
  const unreportedTurns = chat?.unreportedTurns ?? EMPTY_UNREPORTED;
  const hiddenLocalCount = Math.max(0, visibleMessages.length - rowItems.length);
  const canLoadOlder = hiddenLocalCount > 0 || Boolean(chat?.hasMore && onLoadOlder);
  const turnBuckets = useMemo(() => {
    const prevHiddenSeq = hiddenLocalCount > 0 ? visibleMessages[hiddenLocalCount - 1]?.seq : undefined;
    const windowFloorSeq = prevHiddenSeq !== undefined
      ? (allMessages.find((m) => m.seq > prevHiddenSeq)?.seq ?? rowItems[0]?.msg.seq)
      : allMessages[0]?.seq;
    return bucketUnreportedTurns(rowItems.map((r) => r.msg.seq), unreportedTurns, canLoadOlder, windowFloorSeq);
  }, [allMessages, visibleMessages, hiddenLocalCount, rowItems, unreportedTurns, canLoadOlder]);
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

  useEffect(() => {
    setQuoteFlashedId(null);
    setOpenActionsMsgId(null);
    setRenderLimit(INITIAL_RENDER_WINDOW);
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
  const visibleMessageById = useMemo(
    () => new Map(visibleMessages.map((m) => [m.id, m])),
    [visibleMessages],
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

  const jumpToMessage = useCallback((targetId: string) => {
    const targetEl = findMessageElement(scrollRef.current, targetId);
    if (!targetEl) return;
    highlightQuotedTarget(
      targetEl,
      { messageId: targetId, excerpt: "", whole: true },
      flashTimerRef,
      setQuoteFlashedId,
    );
  }, []);

  const jumpToQuote = useCallback(
    (quote: MessageQuote) => {
      const existing = findMessageElement(scrollRef.current, quote.messageId);
      if (existing) {
        pendingJumpRef.current = null;
        highlightQuotedTarget(existing, quote, flashTimerRef, setQuoteFlashedId);
        return;
      }
      if (visibleMessageById.has(quote.messageId)) {
        pendingJumpRef.current = { quote, stepsLeft: 1 };
        setRenderLimit(visibleMessages.length);
        return;
      }
      if (messageById.has(quote.messageId)) {
        onStatus(t("written.chat.quoteHiddenSystem", "原消息属于当前已隐藏的系统提示，可点击顶栏恢复显示。"));
        return;
      }
      if (chat?.hasMore && onLoadOlder && !loadingOlder) {
        pendingJumpRef.current = { quote, stepsLeft: MAX_JUMP_LOAD_STEPS };
        setRenderLimit((n) => n + 100);
        void onLoadOlder();
        return;
      }
      onStatus("原消息已不在当前记录中。");
    },
    [visibleMessages.length, visibleMessageById, chat?.hasMore, loadingOlder, messageById, onLoadOlder, onStatus],
  );

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || loadingOlder) return;
    const found = findMessageElement(scrollRef.current, pending.quote.messageId);
    if (found) {
      pendingJumpRef.current = null;
      highlightQuotedTarget(found, pending.quote, flashTimerRef, setQuoteFlashedId);
      return;
    }
    if (visibleMessageById.has(pending.quote.messageId)) {
      if (renderLimit < visibleMessages.length) {
        setRenderLimit(visibleMessages.length);
        return;
      }
    } else if (messageById.has(pending.quote.messageId)) {
      pendingJumpRef.current = null;
      onStatus(t("written.chat.quoteHiddenSystem", "原消息属于当前已隐藏的系统提示，可点击顶栏恢复显示。"));
      return;
    }
    if (pending.stepsLeft > 1 && chat?.hasMore && onLoadOlder) {
      pendingJumpRef.current = { quote: pending.quote, stepsLeft: pending.stepsLeft - 1 };
      setRenderLimit((n) => n + 100);
      void onLoadOlder();
      return;
    }
    pendingJumpRef.current = null;
    onStatus("未找到对应原消息（可能已被清理或超出历史加载范围）。");
  }, [rowItems.length, visibleMessages.length, visibleMessageById, renderLimit, loadingOlder, chat?.hasMore, messageById, onLoadOlder, onStatus]);

  const revealOlder = useCallback(() => {
    anchor.beforePrepend();
    if (hiddenLocalCount > 0) {
      setRenderLimit((n) => Math.max(n, effectiveLimit) + RENDER_STEP);
    } else if (chat?.hasMore && onLoadOlder && !loadingOlder) {
      setRenderLimit((n) => Math.max(n, effectiveLimit) + 100);
      void onLoadOlder().catch(() => anchor.cancelPrepend());
    } else {
      anchor.cancelPrepend();
    }
  }, [anchor, effectiveLimit, hiddenLocalCount, chat?.hasMore, onLoadOlder, loadingOlder]);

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
            {rowItems.map((item, idx) => {
              const secId = item.msg.from === "secretary" ? item.msg.xSecretary?.id : undefined;
              const secretaryRoleLabel =
                secId && coSecretaryIds.length > 0
                  ? secId === group.secretaryId
                    ? "主秘书"
                    : coSecretaryIds.includes(secId)
                      ? "副秘书"
                      : undefined
                  : undefined;
              const trailingTurns = turnBuckets.afterRow.get(idx);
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
                    secretaryNames={secretaryNames}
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
                    onRetryDelivery={(del) => void handleRetryDelivery(del)}
                    onStartMember={onStartMember ? (id) => void handleStartMember(id) : undefined}
                    onApplyFallback={onApplyFallback ? (id, identityId) => void handleApplyFallback(id, identityId) : undefined}
                    onEditMemberIdentity={onEditMemberIdentity}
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
