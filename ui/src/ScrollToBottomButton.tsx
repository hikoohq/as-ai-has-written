import { PaperTooltip } from "@hikoo-core/ai-weaver-ui/react";
import { isMacPlatform } from "./useChatScrollAnchor.js";

export interface ScrollToBottomButtonProps {
  visible: boolean;
  unreadCount: number;
  onClick: () => void;
  className?: string;
}

export function ScrollToBottomButton({
  visible,
  unreadCount,
  onClick,
  className = "",
}: ScrollToBottomButtonProps) {
  const unreadLabel = unreadCount > 99 ? "99+" : String(unreadCount);
  const shortcutHint = isMacPlatform() ? "⌘⇧↓" : "Ctrl+Shift+End";
  const tooltipLabel = `回到底部 · ${shortcutHint}`;
  const ariaLabel = unreadCount > 0 ? `回到底部（${unreadLabel} 条新消息）` : "回到底部";

  return (
    <div
      className={`cs-fab-wrap${visible ? " is-visible" : ""}${className ? ` ${className}` : ""}`}
      data-visible={visible ? "true" : "false"}
      hidden={!visible}
      aria-hidden={!visible}
      inert={!visible}
    >
      <PaperTooltip label={visible ? tooltipLabel : ""} placement="top">
        <button
          type="button"
          className={`cs-fab${unreadCount > 0 ? " has-unread" : ""}`}
          tabIndex={visible ? 0 : -1}
          aria-label={ariaLabel}
          onClick={onClick}
        >
          <span className="cs-fab-icon" aria-hidden="true">
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M8 3.25v9.25" />
              <path d="M4.25 9 8 12.75 11.75 9" />
            </svg>
          </span>
          {unreadCount > 0 && (
            <span className="cs-fab-label">
              <span className="cs-fab-count">{unreadLabel}</span>
              <span>条新消息</span>
            </span>
          )}
        </button>
      </PaperTooltip>
    </div>
  );
}
