import { memo, useMemo, type ReactNode } from "react";
import {
  EmptyState,
  MarkdownContent,
  Notice,
  SessionTranscriptView,
  StatusBadge,
  TranscriptMessage,
  TranscriptQuoteList,
  TranscriptStream,
  formatVortexError,
  targetLabel,
  useUiLocale,
  type FileLinkTarget,
  type SessionLiveTurn,
} from "@hikoo-core/ai-weaver-ui/react";
import type { AttachmentScope } from "./attachment-cache.js";
import { ScopedAttachmentGallery } from "./ChatAttachmentTray.js";
import type { ForwardTargets } from "./ForwardPopover.js";
import { t } from "./i18n.js";
import { resolveSequencedLiveTurnIndex } from "./live-turn-anchor.js";
import { MessageActionsBar } from "./MessageActionsBar.js";
import type { DraftQuoteItem } from "./quote-helpers.js";
import {
  classifyHandoffEvent,
  formatCheckpointAnchor,
  formatCheckpointCardTitle,
  formatCheckpointFocus,
  formatHandoffDividerText,
  formatSyncModeBrief,
  indexRelaySubagents,
  resolveHistoricalSubagentRun,
  shouldSuppressAssistantSyncChip,
} from "./relay-presentation.js";
import { RelaySubagentCard } from "./RelaySubagentCard.js";
import { LEGACY_INTERRUPTED_TURN_TEXT } from "./system-notice-tiers.js";
import { SystemNoticeTier4QuietStrip } from "./SystemNoticeCards.js";
import {
  encodeSecretaryIdentityKey,
  formatDay,
  formatTime,
  Icon,
  type ChatAttachmentItem,
  type MessageQuote,
  type RelayEvent,
  type RelaySubagentRun,
  type RelayThreadDetailResponse,
  type StandardIdentityItem,
} from "./types.js";
import { AvatarBadge } from "./v21-widgets.js";

/** What every message row needs from the page. Must keep its identity while nothing in it changes. */
export interface RelayRowContext {
  threadTitle: string;
  canReply: boolean;
  attachmentScope: AttachmentScope;
  forwardTargets?: ForwardTargets;
  onAddQuote: (quote: Omit<DraftQuoteItem, "localId">, focusNote: boolean) => void;
  onJumpToQuote: (quote: MessageQuote) => void;
  onForwardOpenChange: (messageId: string, open: boolean) => void;
  onForwarded: () => void;
  onFileLink: (file: FileLinkTarget) => void;
  onExternalLink: (url: string) => void;
  onOpenLightbox: (images: readonly ChatAttachmentItem[], index: number) => void;
  onStatus: (text: string, error?: boolean) => void;
}

function DayLabel({ day }: { day?: string }) {
  if (!day) return null;
  return (
    <div className="spt-day">
      <span className="spt-day-label">{day}</span>
    </div>
  );
}

function RowActions({
  seq,
  author,
  text,
  quotes,
  quoteOnly,
  ctx,
}: {
  seq: number;
  author: string;
  text: string;
  quotes?: readonly MessageQuote[];
  quoteOnly?: boolean;
  ctx: RelayRowContext;
}) {
  const messageId = `seq:${seq}`;
  return (
    <MessageActionsBar
      source={{
        author,
        originLabel: t("written.relay.originLabel", "接力「{title}」", { title: ctx.threadTitle }),
        seq,
        text,
        quotes,
        quoteOnly,
      }}
      rawText={text}
      forwardTargets={ctx.forwardTargets}
      canReply={ctx.canReply}
      onReply={() => ctx.onAddQuote({ messageId, seq, author, excerpt: text, whole: true }, false)}
      onForwardOpenChange={(open) => ctx.onForwardOpenChange(messageId, open)}
      onForwarded={ctx.onForwarded}
      onStatus={ctx.onStatus}
    />
  );
}

const RelayUserRow = memo(function RelayUserRow({
  ev,
  day,
  quoteFlashed,
  actionsOpen,
  replying,
  queuePosition,
  ctx,
}: {
  ev: Extract<RelayEvent, { type: "user" }>;
  day?: string;
  quoteFlashed: boolean;
  actionsOpen: boolean;
  replying: boolean;
  queuePosition?: number;
  ctx: RelayRowContext;
}) {
  useUiLocale();
  const isExternal = Boolean(ev.externalSource);
  const clientName = ev.externalSource?.clientName?.trim() || "";
  const authorText = isExternal
    ? clientName || t("written.relay.externalClientFallback", "外部客户端")
    : t("written.relay.me", "我");
  const authorNode = isExternal ? (
    <span className="relay-ext-author">
      <Icon name="external" className="icon relay-ext-author-icon" />
      <span>{authorText}</span>
    </span>
  ) : (
    authorText
  );
  return (
    <TranscriptMessage
      role="user"
      day={day}
      dataMsgId={`seq:${ev.seq}`}
      className={isExternal ? "relay-msg-external-user" : undefined}
      bubbleClassName={isExternal ? "relay-external-user-bubble" : undefined}
      quoteFlashed={quoteFlashed}
      actionsOpen={actionsOpen}
      author={authorNode}
      meta={
        <>
          {isExternal && clientName && (
            <StatusBadge tone="info" plain>
              {t("written.relay.externalBadge", "外部派发")}
            </StatusBadge>
          )}
          {replying ? (
            <StatusBadge tone="working" plain>
              {t("written.queue.replyingBadge", "正在回复")}
            </StatusBadge>
          ) : queuePosition ? (
            <StatusBadge tone="waiting" plain>
              {t("written.queue.positionBadge", "排队中 #{n}", { n: queuePosition })}
            </StatusBadge>
          ) : null}
          <time className="spt-time" dateTime={ev.ts}>
            {formatTime(ev.ts)}
          </time>
        </>
      }
      beforeBody={
        ev.quotes?.length ? <TranscriptQuoteList quotes={ev.quotes} onJump={ctx.onJumpToQuote} /> : undefined
      }
      actions={
        <RowActions seq={ev.seq} author={authorText} text={ev.text} quotes={ev.quotes} quoteOnly={ev.xQuoteOnly} ctx={ctx} />
      }
    >
      {!(ev.xQuoteOnly && ev.quotes?.length) && !(ev.xAttachmentOnly && ev.attachments?.length) && (
        <MarkdownContent
          text={ev.text}
          variant="chat"
          className="spt-text"
          onFileLink={ctx.onFileLink}
          onExternalLink={ctx.onExternalLink}
        />
      )}
      {ev.attachments && ev.attachments.length > 0 && (
        <ScopedAttachmentGallery
          scope={ctx.attachmentScope}
          attachments={ev.attachments}
          onOpenLightbox={ctx.onOpenLightbox}
        />
      )}
    </TranscriptMessage>
  );
});

const RelayAssistantRow = memo(function RelayAssistantRow({
  ev,
  day,
  quoteFlashed,
  actionsOpen,
  avatarSrc,
  syncChip,
  ctx,
}: {
  ev: Extract<RelayEvent, { type: "assistant" }>;
  day?: string;
  quoteFlashed: boolean;
  actionsOpen: boolean;
  avatarSrc?: string;
  syncChip: string;
  ctx: RelayRowContext;
}) {
  useUiLocale();
  const hasTools = Boolean(ev.tools?.length);
  const hasChangedFiles = Boolean(ev.changedFiles?.length);
  return (
    <TranscriptMessage
      role="assistant"
      day={day}
      dataMsgId={`seq:${ev.seq}`}
      quoteFlashed={quoteFlashed}
      actionsOpen={actionsOpen}
      avatar={<AvatarBadge src={avatarSrc} name={ev.displayName} size="m" tone="gold" className="spt-avatar" />}
      author={ev.displayName}
      bylineClassName="relay-byline"
      bubbleClassName="relay-assistant-bubble"
      meta={
        <>
          {ev.targetId && (
            <span className="relay-meta-chip" title={ev.targetId}>
              {targetLabel(ev.targetId)}
            </span>
          )}
          {ev.model && <span className="relay-meta-chip">{ev.model}</span>}
          {syncChip && <span className="relay-sync-chip">{syncChip}</span>}
          <time className="spt-time" dateTime={ev.ts}>
            {formatTime(ev.ts)}
          </time>
        </>
      }
      actions={<RowActions seq={ev.seq} author={ev.displayName} text={ev.text} ctx={ctx} />}
      beforeBody={
        ev.thinking ? (
          <details className="relay-thinking">
            <summary>{t("written.relay.thinking", "思考过程")}</summary>
            <div className="relay-thinking-body">{ev.thinking}</div>
          </details>
        ) : undefined
      }
      afterBody={
        hasTools || hasChangedFiles ? (
          <>
            {hasTools && (
              <div className="relay-tools-strip">
                {ev.tools!.map((tool, idx) => (
                  <span key={`${tool.callId ?? tool.name}-${idx}`} className="relay-meta-chip">
                    {tool.name}
                    {tool.title ? ` · ${tool.title}` : ""}
                  </span>
                ))}
              </div>
            )}
            {hasChangedFiles && (
              <div className="relay-files-list">
                {ev.changedFiles!.map((file) => (
                  <code key={file} className="relay-file-chip">
                    {file}
                  </code>
                ))}
              </div>
            )}
          </>
        ) : undefined
      }
    >
      <MarkdownContent
        text={ev.text}
        variant="chat"
        className="spt-text relay-md"
        onFileLink={ctx.onFileLink}
        onExternalLink={ctx.onExternalLink}
      />
    </TranscriptMessage>
  );
});

const RelayHandoffRow = memo(function RelayHandoffRow({
  ev,
  day,
  seededFromEcho,
  onFileLink,
  onExternalLink,
}: {
  ev: Extract<RelayEvent, { type: "handoff" }>;
  day?: string;
  seededFromEcho: boolean;
  onFileLink: (file: FileLinkTarget) => void;
  onExternalLink: (url: string) => void;
}) {
  useUiLocale();
  const kind = classifyHandoffEvent(ev);

  if (kind === "checkpoint" && ev.summary) {
    const cardTitle = formatCheckpointCardTitle(ev);
    const focusText = formatCheckpointFocus(ev.focus);
    const syncText = formatSyncModeBrief(ev.syncMode, ev.syncedDeltaCount);
    return (
      <>
        <DayLabel day={day} />
        <details
          className="relay-seed-card is-checkpoint"
          data-checkpoint-source={ev.source ?? "handoff"}
          data-scroll-anchor={`seq:${ev.seq}`}
        >
          <summary className="relay-seed-summary">
            <span className="relay-seed-main">
              <Icon name="branch" className="icon relay-checkpoint-icon" />
              <span className="relay-seed-title" title={focusText ? `${cardTitle} · ${focusText}` : cardTitle}>
                {cardTitle}
                {focusText && <span className="relay-checkpoint-focus-inline"> · {focusText}</span>}
              </span>
            </span>
            <span className="relay-seed-meta">
              {syncText && <span className="relay-checkpoint-sync">{syncText}</span>}
              <span className="relay-checkpoint-anchor">{formatCheckpointAnchor(ev.throughSeq ?? ev.seq)}</span>
              <time className="relay-checkpoint-time" dateTime={ev.ts}>
                {formatTime(ev.ts)}
              </time>
            </span>
            <Icon name="chevron-down" className="icon relay-chevron relay-seed-chevron" />
          </summary>
          <div className="relay-seed-body relay-checkpoint-body sp-selectable">
            {focusText && <div className="relay-checkpoint-focus-full">{focusText}</div>}
            <MarkdownContent
              text={ev.summary}
              variant="chat"
              className="spt-text relay-md relay-checkpoint-md"
              onFileLink={onFileLink}
              onExternalLink={onExternalLink}
            />
          </div>
        </details>
      </>
    );
  }

  if (kind === "seed") {
    return (
      <>
        <DayLabel day={day} />
        <details className="relay-seed-card" data-scroll-anchor={`seq:${ev.seq}`}>
          <summary className="relay-seed-summary">
            <span className="relay-seed-title">
              {seededFromEcho
                ? t("written.relay.seed.titleEcho", "已预载历史上下文（来自历史会话）")
                : t("written.relay.seed.title", "已预载历史上下文")}
            </span>
            <span className="relay-seed-meta">
              {t("written.relay.seed.expandHint", "{time} · 点击展开原文", { time: formatTime(ev.ts) })}
            </span>
          </summary>
          <div className="relay-seed-body sp-selectable">{ev.note}</div>
        </details>
      </>
    );
  }

  return (
    <>
      <DayLabel day={day} />
      <div className="relay-handoff-divider" role="separator" data-scroll-anchor={`seq:${ev.seq}`}>
        <span className="relay-handoff-pill">{formatHandoffDividerText(ev)}</span>
      </div>
    </>
  );
});

const RelayErrorRow = memo(function RelayErrorRow({
  ev,
  day,
}: {
  ev: Extract<RelayEvent, { type: "error" }>;
  day?: string;
}) {
  useUiLocale();
  if (ev.code === "TURN_INTERRUPTED" || ev.message.trim() === LEGACY_INTERRUPTED_TURN_TEXT) {
    return (
      <div className="relay-error-row" data-scroll-anchor={`seq:${ev.seq}`}>
        <SystemNoticeTier4QuietStrip
          msgId={`seq:${ev.seq}`}
          day={day}
          subtype="turn-interrupted"
          badge={t("written.sn.badge.turnInterrupted", "已中断")}
          ts={ev.ts}
          bodyText={ev.message}
        />
      </div>
    );
  }
  return (
    <>
      <DayLabel day={day} />
      <div className="relay-error-row" data-scroll-anchor={`seq:${ev.seq}`}>
        <Notice tone="error" text={ev.message} />
      </div>
    </>
  );
});

const RelaySubagentRow = memo(function RelaySubagentRow({
  subagent,
  day,
  identities,
  onOpenWorkspaceBranches,
  onFileLink,
  onExternalLink,
}: {
  subagent: RelaySubagentRun;
  day?: string;
  identities: readonly StandardIdentityItem[];
  onOpenWorkspaceBranches: (workspaceId: string) => void;
  onFileLink: (file: FileLinkTarget) => void;
  onExternalLink: (url: string) => void;
}) {
  return (
    <>
      <DayLabel day={day} />
      <RelaySubagentCard
        subagent={subagent}
        identities={identities}
        onOpenWorkspaceBranches={onOpenWorkspaceBranches}
        onFileLink={onFileLink}
        onExternalLink={onExternalLink}
      />
    </>
  );
});

export interface RelayTimelineProps {
  detail: RelayThreadDetailResponse;
  /** Every displayable event, including older ones the progressive window has not mounted yet. */
  visibleEvents: readonly RelayEvent[];
  renderedEvents: readonly RelayEvent[];
  identities: readonly StandardIdentityItem[];
  liveTurn: SessionLiveTurn | null;
  liveName: string;
  liveAvatarSrc?: string;
  isRunning: boolean;
  sending: boolean;
  quoteFlashedId: string | null;
  openActionsMsgId: string | null;
  ctx: RelayRowContext;
  onOpenWorkspaceBranches: (workspaceId: string) => void;
  onOpenDesktop?: () => Promise<void>;
  onStop: () => Promise<void>;
}

/**
 * The relay message stream. It is separate from `RelayWorkspaceView` because that page re-renders on
 * every composer keystroke and every streamed frame, while persisted rows change only with the ledger.
 */
export const RelayTimeline = memo(function RelayTimeline({
  detail,
  visibleEvents,
  renderedEvents,
  identities,
  liveTurn,
  liveName,
  liveAvatarSrc,
  isRunning,
  sending,
  quoteFlashedId,
  openActionsMsgId,
  ctx,
  onOpenWorkspaceBranches,
  onOpenDesktop,
  onStop,
}: RelayTimelineProps) {
  const locale = useUiLocale();
  const { meta, events, subagents, queuedTurns } = detail;

  const avatarByIdentityKey = useMemo(
    () => new Map(identities.map((item) => [item.id, item.avatar])),
    [identities],
  );
  const subagentMap = useMemo(() => indexRelaySubagents(subagents), [subagents]);
  const queuePositionBySeq = useMemo(
    () => new Map((queuedTurns ?? []).map((turn) => [turn.seq, turn.position])),
    [queuedTurns],
  );

  const liveAnchorSeq = liveTurn?.anchorSeq;
  const lastCompletedSeq = meta.lastCompletedSeq ?? 0;
  const replyingSeq = useMemo(() => {
    if (!isRunning) return null;
    if (typeof liveAnchorSeq === "number" && !queuePositionBySeq.has(liveAnchorSeq)) return liveAnchorSeq;
    for (let i = visibleEvents.length - 1; i >= 0; i -= 1) {
      const ev = visibleEvents[i];
      if (ev.type === "user" && !queuePositionBySeq.has(ev.seq) && ev.seq > lastCompletedSeq) return ev.seq;
    }
    return null;
  }, [isRunning, liveAnchorSeq, queuePositionBySeq, visibleEvents, lastCompletedSeq]);

  // "今天" / "昨天" labels depend on the calendar day as well as on the events.
  const today = new Date().toDateString();
  const timeline = useMemo(() => {
    const rows: ReactNode[] = [];
    /** Row index at which event `i` starts: some events (repeated subagent updates) add no row. */
    const rowIndexByEvent: number[] = [];
    const inlineSubagentIds = new Set<string>();
    let lastDay = "";
    renderedEvents.forEach((ev, idx) => {
      rowIndexByEvent.push(rows.length);
      const eventDay = formatDay(ev.ts);
      const day = eventDay && eventDay !== lastDay ? eventDay : undefined;
      if (eventDay) lastDay = eventDay;
      const msgId = `seq:${ev.seq}`;

      if (ev.type === "user") {
        const replying = replyingSeq === ev.seq;
        rows.push(
          <RelayUserRow
            key={ev.seq}
            ev={ev}
            day={day}
            quoteFlashed={quoteFlashedId === msgId}
            actionsOpen={openActionsMsgId === msgId}
            replying={replying}
            queuePosition={replying ? undefined : queuePositionBySeq.get(ev.seq)}
            ctx={ctx}
          />,
        );
      } else if (ev.type === "assistant") {
        rows.push(
          <RelayAssistantRow
            key={ev.seq}
            ev={ev}
            day={day}
            quoteFlashed={quoteFlashedId === msgId}
            actionsOpen={openActionsMsgId === msgId}
            avatarSrc={avatarByIdentityKey.get(encodeSecretaryIdentityKey(ev.identityRef))}
            syncChip={
              shouldSuppressAssistantSyncChip(renderedEvents, idx)
                ? ""
                : formatSyncModeBrief(ev.syncMode, ev.syncedDeltaCount)
            }
            ctx={ctx}
          />,
        );
      } else if (ev.type === "handoff") {
        rows.push(
          <RelayHandoffRow
            key={ev.seq}
            ev={ev}
            day={day}
            seededFromEcho={Boolean(meta.sourceEchoKey)}
            onFileLink={ctx.onFileLink}
            onExternalLink={ctx.onExternalLink}
          />,
        );
      } else if (ev.type === "error") {
        rows.push(<RelayErrorRow key={ev.seq} ev={ev} day={day} />);
      } else if (ev.type === "subagent-start" || ev.type === "subagent-done") {
        if (inlineSubagentIds.has(ev.subagentId)) return;
        inlineSubagentIds.add(ev.subagentId);
        const subagent = resolveHistoricalSubagentRun(
          ev.subagentId,
          subagentMap,
          events,
          meta.workspaceId,
          meta.id,
        );
        if (!subagent) return;
        rows.push(
          <RelaySubagentRow
            key={`sub:${ev.subagentId}`}
            subagent={subagent}
            day={day}
            identities={identities}
            onOpenWorkspaceBranches={onOpenWorkspaceBranches}
            onFileLink={ctx.onFileLink}
            onExternalLink={ctx.onExternalLink}
          />,
        );
      }
    });
    return { rows, rowIndexByEvent, inlineSubagentIds };
  }, [
    renderedEvents,
    events,
    meta.workspaceId,
    meta.id,
    meta.sourceEchoKey,
    subagentMap,
    identities,
    avatarByIdentityKey,
    queuePositionBySeq,
    replyingSeq,
    quoteFlashedId,
    openActionsMsgId,
    ctx,
    onOpenWorkspaceBranches,
    locale,
    today,
  ]);

  const persistedEntries = useMemo(
    () =>
      visibleEvents.map((ev) => ({
        seq: ev.seq,
        id: ev.type === "user" && ev.messageId ? ev.messageId : undefined,
      })),
    [visibleEvents],
  );

  const liveEventIndex = resolveSequencedLiveTurnIndex(
    renderedEvents,
    liveTurn,
    (ev) => ({
      maxSeq: ev.seq,
      anchorSeq: ev.type === "assistant" || ev.type === "handoff" ? (ev as { anchorSeq?: number }).anchorSeq : undefined,
      ids: ev.type === "user" && ev.messageId ? [ev.messageId] : undefined,
    }),
    {
      allPersistedEntries: persistedEntries,
      hasMore: (events.length > 0 && events[0]!.seq > 1) || renderedEvents.length < visibleEvents.length,
      submitting: sending,
      hasActiveRun: isRunning,
    },
  );

  let rows: readonly ReactNode[] = timeline.rows;
  if (liveTurn && liveEventIndex >= 0) {
    const at = timeline.rowIndexByEvent[liveEventIndex] ?? timeline.rows.length;
    rows = [
      ...timeline.rows.slice(0, at),
      <div
        key="live-turn"
        className="written-sec-stream-host"
        id="relay-stream-box"
        data-live-turn-anchored="true"
      >
        <SessionTranscriptView
          key={`relay-live:${meta.id}`}
          mode="chat"
          messages={[]}
          liveTurn={liveTurn}
          liveAvatar={
            <AvatarBadge src={liveAvatarSrc} name={liveName} size="m" tone="gold" className="spt-avatar" />
          }
          roleLabels={{ assistant: liveName }}
          onOpenDesktop={
            onOpenDesktop
              ? async () => {
                  try {
                    await onOpenDesktop();
                  } catch (err) {
                    ctx.onStatus(formatVortexError(err), true);
                  }
                }
              : undefined
          }
          onInterrupt={isRunning && ctx.canReply ? onStop : undefined}
        />
      </div>,
      ...timeline.rows.slice(at),
    ];
  }

  return (
    <TranscriptStream
      id="relay-messages"
      ariaLabel={t("written.relay.streamAria", "多身份接力对话流")}
      className="written-transcript relay-transcript"
    >
      {visibleEvents.length === 0 && subagents.length === 0 && !liveTurn ? (
        <div className="relay-welcome">
          <EmptyState
            center
            title={t("written.relay.welcome.title", "工作区多身份接力工作台")}
            text={t(
              "written.relay.welcome.text",
              "在同一对话流中随时切换不同 AI 身份或原生引擎：同身份连发自动复用原生会话与缓存，跨身份切换自动通过统一检查点与增量原文衔接上下文，也可随时输入 /handoff [焦点] 生成交接检查点并开启纯净新会话。",
            )}
          />
        </div>
      ) : (
        rows
      )}
      {[...subagentMap.values()]
        .filter((sub) => !timeline.inlineSubagentIds.has(sub.id))
        .map((sub) => (
          <RelaySubagentRow
            key={`sub-tail:${sub.id}`}
            subagent={sub}
            identities={identities}
            onOpenWorkspaceBranches={onOpenWorkspaceBranches}
            onFileLink={ctx.onFileLink}
            onExternalLink={ctx.onExternalLink}
          />
        ))}
    </TranscriptStream>
  );
});
