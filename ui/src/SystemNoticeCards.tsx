import { memo, useState, type ReactNode } from "react";
import {
  MarkdownContent,
  useUiLocale,
  type FileLinkTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { formatTime } from "./types.js";

export type SystemNoticeBadgeTone =
  | "ok"
  | "gold"
  | "info"
  | "warn"
  | "error"
  | "muted"
  | "dashed";

export type SystemNoticeIconKind =
  | "check"
  | "clock"
  | "collab"
  | "handoff"
  | "warn"
  | "error"
  | "slash"
  | "dot"
  | "dot-warn";

/** More text than the three lines of a folded notice hold; the rest renders when it is opened. */
const CLAMPED_PREVIEW_CHARS = 2_000;

export function NoticeSvgIcon({
  kind,
  className = "sn-icon",
}: {
  kind: "check" | "clock" | "collab" | "handoff" | "warn" | "error" | "slash" | "arrow";
  className?: string;
}) {
  switch (kind) {
    case "check":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.2 8.4l3 3 6.6-6.8" />
        </svg>
      );
    case "clock":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 4.8v3.4l2.3 1.4" />
        </svg>
      );
    case "collab":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.6 4.2h10.8v6.8H6.5L3.4 13.4V11H2.6z" />
        </svg>
      );
    case "handoff":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.8 6.2h9.4l-2.4-2.4" />
          <path d="M13.2 9.8H3.8l2.4 2.4" />
        </svg>
      );
    case "warn":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.4L14 13H2z" />
          <path d="M8 6.2v3.2" />
          <circle cx="8" cy="11.3" r="0.65" fill="currentColor" stroke="none" />
        </svg>
      );
    case "error":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" />
        </svg>
      );
    case "slash":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="5.8" />
          <path d="M4.2 11.8l7.6-7.6" />
        </svg>
      );
    case "arrow":
      return (
        <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5 3.5l5 4.5-5 4.5" />
        </svg>
      );
  }
}

function FoldChevron() {
  return (
    <span className="sn-chevron" aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <path d="M4 6l4 4 4-4" />
      </svg>
    </span>
  );
}

function DaySeparator({ day }: { day?: string }) {
  if (!day) return null;
  return (
    <div className="spt-day" role="separator">
      <span className="spt-day-label">{day}</span>
    </div>
  );
}

export interface NoticeGotoAction {
  workspaceId: string;
  label: string;
  onOpen: (workspaceId: string) => void;
}

export interface SystemNoticeMarkdownProps {
  text: string;
  onDocLink?: (docName: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  appendText?: (parent: Node, text: string) => void;
}

/* ============================================================================
   TIER 1 · Process Trace Single-Line Strip (Slim + Optional Collapsible Drawer)
   ============================================================================ */

export interface Tier1DrawerEntry {
  id: string;
  /** Optional message ID for scroll anchor tracking (omit for single-message detail previews). */
  msgId?: string;
  ts: string;
  seq?: number;
  text: string;
  badge?: { label: string; tone: SystemNoticeBadgeTone };
  rawPre?: boolean;
  goto?: NoticeGotoAction;
  extra?: ReactNode;
}

export interface SystemNoticeTier1StripProps {
  /** Single-message ID (mounts `data-msg-id`) when not a folded multi-item batch. */
  msgId?: string;
  /** Scroll anchor ID (mounts `data-scroll-anchor`) for folded batches. */
  scrollAnchorId?: string;
  day?: string;
  subtype: string;
  styleVariant?: "default" | "manual-ok" | "warn-hint" | "schedule";
  icon?: SystemNoticeIconKind;
  badge?: { label: string; tone: SystemNoticeBadgeTone };
  secondaryBadge?: { label: string; tone: SystemNoticeBadgeTone };
  summary: ReactNode;
  subSummary?: string;
  ts: string;
  seqLabel?: string;
  highlighted?: boolean;
  /** Optional older folded section rendered above the strip (e.g. earlier patrols). */
  olderSection?: {
    count: number;
    collapsedLabel: string;
    expandedLabel: string;
    entries: readonly Tier1DrawerEntry[];
  };
  /** Optional expandable detail drawer under the strip (e.g. folded action batch or raw patrol/task prompt). */
  drawer?: {
    entries: readonly Tier1DrawerEntry[];
    collapsedLabel?: string;
    expandedLabel?: string;
    wholeStripInteractive?: boolean;
    numbered?: boolean;
  };
  goto?: NoticeGotoAction;
  hideAction?: { label: string; title?: string; onHide: () => void };
  markdown?: Omit<SystemNoticeMarkdownProps, "text">;
  footerExtra?: ReactNode;
}

export const SystemNoticeTier1Strip = memo(function SystemNoticeTier1Strip({
  msgId,
  scrollAnchorId,
  day,
  subtype,
  styleVariant = "default",
  icon = "check",
  badge,
  secondaryBadge,
  summary,
  subSummary,
  ts,
  seqLabel,
  highlighted = false,
  olderSection,
  drawer,
  goto,
  hideAction,
  markdown,
  footerExtra,
}: SystemNoticeTier1StripProps) {
  useUiLocale();
  const [olderOpen, setOlderOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const hasDrawer = Boolean(drawer && drawer.entries.length > 0);
  const wholeInteractive = Boolean(hasDrawer && drawer?.wholeStripInteractive);

  const variantClass =
    styleVariant === "manual-ok"
      ? " is-manual-ok"
      : styleVariant === "warn-hint"
        ? " is-warn-hint"
        : styleVariant === "schedule"
          ? " is-schedule"
          : "";

  const renderLeadingIcon = () => {
    if (icon === "dot") return <span className="sn-t1-dot" aria-hidden="true" />;
    if (icon === "dot-warn") return <span className="sn-t1-dot is-warn" aria-hidden="true" />;
    if (icon === "clock") {
      return (
        <span className="sn-t1-icon is-info" aria-hidden="true">
          <NoticeSvgIcon kind="clock" />
        </span>
      );
    }
    if (icon === "warn") {
      return (
        <span className="sn-t1-icon is-warn" aria-hidden="true">
          <NoticeSvgIcon kind="warn" />
        </span>
      );
    }
    return (
      <span className="sn-t1-icon" aria-hidden="true">
        <NoticeSvgIcon kind="check" />
      </span>
    );
  };

  const renderDrawerEntries = (entries: readonly Tier1DrawerEntry[], numbered: boolean) => (
    <div className="sn-t1-drawer-wrap">
      <div className="sn-t1-drawer">
        {entries.map((entry, idx) => (
          <div
            key={entry.id}
            className="sn-t1-item"
            data-msg-id={entry.msgId}
          >
            {numbered && <span className="sn-t1-item-idx">#{idx + 1}</span>}
            {entry.rawPre ? (
              <pre className="sn-t1-raw">{entry.text}</pre>
            ) : (
              <>
                <span className="sn-t1-icon" aria-hidden="true">
                  <NoticeSvgIcon kind={styleVariant === "schedule" ? "clock" : "check"} />
                </span>
                <div className="sn-t1-item-main">
                  {entry.badge && (
                    <span className={`sn-badge sn-badge--${entry.badge.tone}`}>
                      {entry.badge.label}
                    </span>
                  )}
                  <div className="sn-t1-item-body">
                    <MarkdownContent
                      text={entry.text}
                      variant="chat"
                      className="spt-text sn-md-compact"
                      onDocLink={markdown?.onDocLink}
                      onFileLink={markdown?.onFileLink}
                      onExternalLink={markdown?.onExternalLink}
                      appendText={markdown?.appendText}
                    />
                  </div>
                  {entry.goto && (
                    <button
                      type="button"
                      className="sn-inline-goto"
                      title={entry.goto.label}
                      onClick={() => entry.goto!.onOpen(entry.goto!.workspaceId)}
                    >
                      <span className="sn-link-btn-label">{entry.goto.label}</span>
                      <NoticeSvgIcon kind="arrow" className="sn-icon sn-icon--xs" />
                    </button>
                  )}
                  {entry.extra}
                </div>
                <time className="sn-t1-time" dateTime={entry.ts}>
                  {formatTime(entry.ts)}
                </time>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );

  const toggleLabel = drawerOpen
    ? drawer?.expandedLabel ?? t("written.sn.hideDetail", "收起明细")
    : drawer?.collapsedLabel ?? t("written.sn.viewDetail", "展开明细");

  const stripBody = (
    <>
      {renderLeadingIcon()}
      {badge && (
        <span className={`sn-badge sn-badge--${badge.tone}`}>
          {badge.label}
        </span>
      )}
      <span className="sn-t1-summary">{summary}</span>
      {subSummary && (
        <span className="sn-t1-sub">
          {t("written.sn.subSummaryWrap", "（{text}）", { text: subSummary })}
        </span>
      )}
      {secondaryBadge && (
        <span className={`sn-badge sn-badge--${secondaryBadge.tone}`}>
          {secondaryBadge.label}
        </span>
      )}
      {seqLabel && <span className="sn-seq-tag">{seqLabel}</span>}
      <time className="sn-t1-time" dateTime={ts}>
        {formatTime(ts)}
      </time>
      {wholeInteractive && (
        <span className="sn-t1-trigger">
          <span>{toggleLabel}</span>
          <FoldChevron />
        </span>
      )}
    </>
  );

  return (
    <div
      className={`sn-t1-block${highlighted ? " is-reply-highlighted" : ""}`}
      data-tier="1"
      data-notice-subtype={subtype}
      data-msg-id={msgId}
      data-scroll-anchor={!msgId ? scrollAnchorId : undefined}
    >
      <DaySeparator day={day} />

      {olderSection && olderSection.count > 0 && (
        <>
          <div className="sn-t1-line">
            <span className="sn-t1-rule" aria-hidden="true" />
            <button
              type="button"
              className="sn-t1-trigger"
              aria-expanded={olderOpen}
              onClick={() => setOlderOpen((v) => !v)}
            >
              <span>{olderOpen ? olderSection.expandedLabel : olderSection.collapsedLabel}</span>
              <FoldChevron />
            </button>
            <span className="sn-t1-rule" aria-hidden="true" />
          </div>
          <div
            className="sn-fold-body"
            data-open={olderOpen ? "true" : "false"}
            inert={!olderOpen}
          >
            <div className="sn-fold-inner">
              {renderDrawerEntries(olderSection.entries, false)}
            </div>
          </div>
        </>
      )}

      <div className="sn-t1-line">
        <span className="sn-t1-rule" aria-hidden="true" />
        {wholeInteractive ? (
          <>
            <button
              type="button"
              className={`sn-t1-strip is-interactive${variantClass}`}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              {stripBody}
            </button>
            {hideAction && (
              <button
                type="button"
                className="sn-hide-type-btn sn-hide-type-btn--strip"
                data-action="hide-notice-category"
                title={hideAction.title ?? hideAction.label}
                onClick={hideAction.onHide}
              >
                {hideAction.label}
              </button>
            )}
          </>
        ) : (
          <div className={`sn-t1-strip${variantClass}`}>
            {stripBody}
            {goto && (
              <button
                type="button"
                className="sn-inline-goto"
                title={goto.label}
                onClick={() => goto.onOpen(goto.workspaceId)}
              >
                <span className="sn-link-btn-label">{goto.label}</span>
                <NoticeSvgIcon kind="arrow" className="sn-icon sn-icon--xs" />
              </button>
            )}
            {hasDrawer && (
              <button
                type="button"
                className="sn-t1-trigger"
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <span>{toggleLabel}</span>
                <FoldChevron />
              </button>
            )}
            {hideAction && (
              <button
                type="button"
                className="sn-hide-type-btn sn-hide-type-btn--strip"
                data-action="hide-notice-category"
                title={hideAction.title ?? hideAction.label}
                onClick={hideAction.onHide}
              >
                {hideAction.label}
              </button>
            )}
          </div>
        )}
        <span className="sn-t1-rule" aria-hidden="true" />
      </div>

      {hasDrawer && drawer && (
        <div
          className="sn-fold-body"
          data-open={drawerOpen ? "true" : "false"}
          inert={!drawerOpen}
        >
          <div className="sn-fold-inner">
            {renderDrawerEntries(drawer.entries, Boolean(drawer.numbered))}
          </div>
        </div>
      )}

      {footerExtra && <div className="sn-t1-footer-extra">{footerExtra}</div>}
    </div>
  );
});

/* ============================================================================
   TIER 2 · Collaboration & Handoff Light Card (FIXED WIDTH min(100%, 40rem))
   ============================================================================ */

export interface SystemNoticeTier2CardProps {
  msgId: string;
  day?: string;
  variant: "collab" | "handoff";
  subtype: string;
  source: string;
  seat?: string;
  badge?: { label: string; tone: SystemNoticeBadgeTone };
  ts: string;
  seqLabel?: string;
  bodyText: string;
  collapsible?: boolean;
  highlighted?: boolean;
  goto?: NoticeGotoAction;
  hideAction?: { label: string; title?: string; onHide: () => void };
  markdown?: Omit<SystemNoticeMarkdownProps, "text">;
  children?: ReactNode;
  footerExtra?: ReactNode;
}

export const SystemNoticeTier2Card = memo(function SystemNoticeTier2Card({
  msgId,
  day,
  variant,
  subtype,
  source,
  seat,
  badge,
  ts,
  seqLabel,
  bodyText,
  collapsible = false,
  highlighted = false,
  goto,
  hideAction,
  markdown,
  children,
  footerExtra,
}: SystemNoticeTier2CardProps) {
  useUiLocale();
  const [expanded, setExpanded] = useState(false);
  const isHandoff = variant === "handoff";
  const clamped = collapsible && !expanded;

  return (
    <div
      className={`sn-block${highlighted ? " is-reply-highlighted" : ""}`}
      data-msg-id={msgId}
      data-tier="2"
      data-notice-variant={variant}
      data-notice-subtype={subtype}
    >
      <DaySeparator day={day} />
      <article className={`sn-card ${isHandoff ? "sn-card--handoff" : "sn-card--collab"}`}>
        <div className="sn-card-head">
          <span className="sn-card-icon" aria-hidden="true">
            <NoticeSvgIcon kind={isHandoff ? "handoff" : "collab"} />
          </span>
          <span className="sn-card-source">{source}</span>
          {seat && <span className="sn-card-seat">{seat}</span>}
          {badge && (
            <span className={`sn-badge sn-badge--${badge.tone}`}>
              {badge.label}
            </span>
          )}
          {seqLabel && <span className="sn-seq-tag">{seqLabel}</span>}
          <time className="sn-card-time" dateTime={ts}>
            {formatTime(ts)}
          </time>
          {hideAction && (
            <button
              type="button"
              className="sn-hide-type-btn"
              data-action="hide-notice-category"
              title={hideAction.title ?? hideAction.label}
              onClick={hideAction.onHide}
            >
              {hideAction.label}
            </button>
          )}
        </div>

        {bodyText.trim().length > 0 && (
          <div className={`sn-card-body${clamped ? " is-clamped" : ""}`}>
            <MarkdownContent
              text={clamped ? bodyText.slice(0, CLAMPED_PREVIEW_CHARS) : bodyText}
              variant="chat"
              className="spt-text sn-md-card"
              onDocLink={markdown?.onDocLink}
              onFileLink={markdown?.onFileLink}
              onExternalLink={markdown?.onExternalLink}
              appendText={markdown?.appendText}
            />
          </div>
        )}

        {children}

        {(goto || collapsible || footerExtra) && (
          <div className="sn-card-foot">
            {goto && (
              <button
                type="button"
                className="sn-link-btn"
                title={goto.label}
                onClick={() => goto.onOpen(goto.workspaceId)}
              >
                <span className="sn-link-btn-label">{goto.label}</span>
                <NoticeSvgIcon kind="arrow" className="sn-icon sn-icon--xs" />
              </button>
            )}
            {collapsible && (
              <button
                type="button"
                className="sn-expand-btn"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span>
                  {expanded
                    ? t("written.action.collapse", "收起")
                    : t("written.media.expandAll", "展开全文")}
                </span>
                <FoldChevron />
              </button>
            )}
            {footerExtra}
          </div>
        )}
      </article>
    </div>
  );
});

/* ============================================================================
   TIER 3 · Alert & Error Highlight Card (NEVER Folded, role="alert")
   ============================================================================ */

export interface SystemNoticeTier3AlertCardProps {
  msgId: string;
  day?: string;
  level: "warn" | "error";
  subtype: string;
  badge: string;
  title: string;
  metaTag?: string;
  ts: string;
  seqLabel?: string;
  bodyText: string;
  highlighted?: boolean;
  goto?: NoticeGotoAction;
  hideAction?: { label: string; title?: string; onHide: () => void };
  onOpenWorkspaceSettings?: () => void;
  markdown?: Omit<SystemNoticeMarkdownProps, "text">;
  children?: ReactNode;
  footerExtra?: ReactNode;
}

export const SystemNoticeTier3AlertCard = memo(function SystemNoticeTier3AlertCard({
  msgId,
  day,
  level,
  subtype,
  badge,
  title,
  metaTag,
  ts,
  seqLabel,
  bodyText,
  highlighted = false,
  goto,
  hideAction,
  onOpenWorkspaceSettings,
  markdown,
  children,
  footerExtra,
}: SystemNoticeTier3AlertCardProps) {
  useUiLocale();
  const isWarn = level === "warn";

  return (
    <div
      className={`sn-block${highlighted ? " is-reply-highlighted" : ""}`}
      data-msg-id={msgId}
      data-tier="3"
      data-notice-level={level}
      data-notice-subtype={subtype}
    >
      <DaySeparator day={day} />
      <article
        className={`sn-card ${isWarn ? "sn-card--warn" : "sn-card--error"}`}
        role="alert"
      >
        <div className="sn-card-head">
          <span className="sn-card-icon" aria-hidden="true">
            <NoticeSvgIcon kind={isWarn ? "warn" : "error"} />
          </span>
          <span className={`sn-badge ${isWarn ? "sn-badge--warn" : "sn-badge--error"}`}>
            {badge}
          </span>
          <span className="sn-card-source">{title}</span>
          {metaTag && <span className="sn-t1-item-code">{metaTag}</span>}
          {seqLabel && <span className="sn-seq-tag">{seqLabel}</span>}
          <time className="sn-card-time" dateTime={ts}>
            {formatTime(ts)}
          </time>
          {hideAction && (
            <button
              type="button"
              className="sn-hide-type-btn"
              data-action="hide-notice-category"
              title={hideAction.title ?? hideAction.label}
              onClick={hideAction.onHide}
            >
              {hideAction.label}
            </button>
          )}
        </div>

        {bodyText.trim().length > 0 && (
          <div className="sn-card-body">
            <MarkdownContent
              text={bodyText}
              variant="chat"
              className="spt-text sn-md-card"
              onDocLink={markdown?.onDocLink}
              onFileLink={markdown?.onFileLink}
              onExternalLink={markdown?.onExternalLink}
              appendText={markdown?.appendText}
            />
          </div>
        )}

        {children}

        {(goto || onOpenWorkspaceSettings || footerExtra) && (
          <div className="sn-card-foot">
            {goto && (
              <button
                type="button"
                className="sn-link-btn"
                title={goto.label}
                onClick={() => goto.onOpen(goto.workspaceId)}
              >
                <span className="sn-link-btn-label">{goto.label}</span>
                <NoticeSvgIcon kind="arrow" className="sn-icon sn-icon--xs" />
              </button>
            )}
            {onOpenWorkspaceSettings && (
              <button
                type="button"
                className="sn-link-btn"
                data-action="open-workspace-sandbox-settings"
                onClick={onOpenWorkspaceSettings}
              >
                <span className="sn-link-btn-label">
                  {t("written.action.openWorkspaceSettings", "去工作区设置")}
                </span>
                <NoticeSvgIcon kind="arrow" className="sn-icon sn-icon--xs" />
              </button>
            )}
            {footerExtra}
          </div>
        )}
      </article>
    </div>
  );
});

/* ============================================================================
   TIER 4 · Rejected / Cancelled Quiet Dashed Strip
   ============================================================================ */

export interface SystemNoticeTier4QuietStripProps {
  msgId: string;
  day?: string;
  subtype: string;
  badge: string;
  ts: string;
  seqLabel?: string;
  bodyText: string;
  highlighted?: boolean;
  goto?: NoticeGotoAction;
  markdown?: Omit<SystemNoticeMarkdownProps, "text">;
  footerExtra?: ReactNode;
}

export const SystemNoticeTier4QuietStrip = memo(function SystemNoticeTier4QuietStrip({
  msgId,
  day,
  subtype,
  badge,
  ts,
  seqLabel,
  bodyText,
  highlighted = false,
  goto,
  markdown,
  footerExtra,
}: SystemNoticeTier4QuietStripProps) {
  useUiLocale();

  return (
    <div
      className={`sn-block${highlighted ? " is-reply-highlighted" : ""}`}
      data-msg-id={msgId}
      data-tier="4"
      data-notice-subtype={subtype}
    >
      <DaySeparator day={day} />
      <div className="sn-t4-strip">
        <div className="sn-t4-head">
          <span className="sn-t1-icon is-idle" aria-hidden="true">
            <NoticeSvgIcon kind="slash" />
          </span>
          <span className="sn-badge sn-badge--dashed">{badge}</span>
          {seqLabel && <span className="sn-seq-tag">{seqLabel}</span>}
          <time className="sn-card-time sn-t4-time-mobile" dateTime={ts}>
            {formatTime(ts)}
          </time>
        </div>
        <div className="sn-t4-text">
          <MarkdownContent
            text={bodyText}
            variant="chat"
            className="spt-text sn-md-compact"
            onDocLink={markdown?.onDocLink}
            onFileLink={markdown?.onFileLink}
            onExternalLink={markdown?.onExternalLink}
            appendText={markdown?.appendText}
          />
        </div>
        {goto && (
          <button
            type="button"
            className="sn-inline-goto"
            title={goto.label}
            onClick={() => goto.onOpen(goto.workspaceId)}
          >
            <span className="sn-link-btn-label">{goto.label}</span>
            <NoticeSvgIcon kind="arrow" className="sn-icon sn-icon--xs" />
          </button>
        )}
        <time className="sn-card-time sn-t4-time-desktop" dateTime={ts}>
          {formatTime(ts)}
        </time>
        {footerExtra}
      </div>
    </div>
  );
});
