import { memo, useEffect, useRef, useState } from "react";
import { PaperTooltip, useUiLocale, useUiPreferences } from "@hikoo-core/ai-weaver-ui/react";
import { ForwardPopover, type ForwardSource, type ForwardTargets } from "./ForwardPopover.js";
import { t } from "./i18n.js";
import { copyPlainText } from "./quote-helpers.js";
import { isEvalDistillActionVisible, ScenarioDistillDrawer } from "./ScenarioDistillDrawer.js";
import { Icon } from "./types.js";

export interface MessageActionsBarProps {
  source: ForwardSource;
  rawText: string;
  forwardTargets?: ForwardTargets;
  canReply?: boolean;
  onReply?: () => void;
  onForwardOpenChange?: (open: boolean) => void;
  onForwarded?: () => void;
  onStatus: (text: string, error?: boolean) => void;
}

export const MessageActionsBar = memo(function MessageActionsBar({
  source,
  rawText,
  forwardTargets,
  canReply = true,
  onReply,
  onForwardOpenChange,
  onForwarded,
  onStatus,
}: MessageActionsBarProps) {
  useUiLocale();
  const { preferences } = useUiPreferences();
  const showEvalDistill = isEvalDistillActionVisible(preferences.showEvalDistillActions);
  const [copied, setCopied] = useState(false);
  const [forwardOpen, setForwardOpen] = useState(false);
  const [distillOpen, setDistillOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const forwardBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const setForward = (next: boolean, restoreFocus = false) => {
    setForwardOpen(next);
    onForwardOpenChange?.(next);
    if (!next && restoreFocus) forwardBtnRef.current?.focus();
  };

  const handleCopy = () => {
    void copyPlainText(rawText).then((ok) => {
      if (!ok) {
        onStatus(t("written.msgAction.copyFailed", "复制失败，请手动复制。"), true);
        return;
      }
      setCopied(true);
      onStatus(t("written.msgAction.copiedMarkdownStatus", "已复制 Markdown 原文。"));
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1400);
    });
  };

  const hasForward = Boolean(
    forwardTargets &&
      (forwardTargets.groups.length > 0 ||
        forwardTargets.secretaries.length > 0 ||
        forwardTargets.relayThreads.length > 0),
  );
  const copyLabel = t("written.msgAction.copyMarkdown", "复制 Markdown 原文");
  const copiedLabel = t("written.msgAction.copied", "已复制");

  return (
    <span className="written-msg-actions-group" data-msg-actions-bar="true">
      {canReply && onReply && (
        <PaperTooltip label={t("written.msgAction.reply", "回复整条")}>
          <button
            type="button"
            className="written-msg-action-btn"
            aria-label={t("written.msgAction.replyAria", "回复 {author}{seq}", {
              author: source.author,
              seq: source.seq !== undefined ? ` #${source.seq}` : "",
            })}
            onClick={onReply}
          >
            <Icon name="reply" />
          </button>
        </PaperTooltip>
      )}
      <PaperTooltip label={copied ? copiedLabel : copyLabel}>
        <button
          type="button"
          className={`written-msg-action-btn${copied ? " is-copied" : ""}`}
          aria-label={copyLabel}
          onClick={handleCopy}
        >
          <Icon name={copied ? "check" : "copy"} />
        </button>
      </PaperTooltip>
      {showEvalDistill && (
        <PaperTooltip label={t("written.msgAction.distill", "转为评测题")}>
          <button
            type="button"
            className="written-msg-action-btn"
            aria-label={t("written.msgAction.distillAria", "将此条消息提炼为评测题")}
            disabled={!rawText.trim()}
            onClick={() => setDistillOpen(true)}
          >
            <Icon name="doc" />
          </button>
        </PaperTooltip>
      )}
      {showEvalDistill && distillOpen && (
        <ScenarioDistillDrawer
          open={distillOpen}
          items={[
            {
              author: source.author,
              seq: source.seq,
              excerpt: rawText.trim() || source.text,
            },
          ]}
          context={{
            sourceKind: "secretary-chat",
            sourceTitle: source.originLabel,
          }}
          onClose={() => setDistillOpen(false)}
          onSaved={(saved) =>
            onStatus(t("written.msgAction.distillSaved", "已保存本机评测考题「{name}」。", { name: saved.name }))
          }
        />
      )}
      {hasForward && forwardTargets && (
        <>
          <PaperTooltip label={forwardOpen ? "" : t("written.msgAction.forward", "转发")}>
            <button
              ref={forwardBtnRef}
              type="button"
              className="written-msg-action-btn"
              aria-label={t("written.msgAction.forwardAria", "转发消息")}
              aria-haspopup="dialog"
              aria-expanded={forwardOpen}
              onClick={() => setForward(!forwardOpen)}
            >
              <Icon name="forward" />
            </button>
          </PaperTooltip>
          {forwardOpen && (
            <ForwardPopover
              anchorEl={forwardBtnRef.current}
              source={source}
              targets={forwardTargets}
              onClose={(restore) => setForward(false, restore)}
              onStatus={onStatus}
              onForwarded={onForwarded}
            />
          )}
        </>
      )}
    </span>
  );
});
