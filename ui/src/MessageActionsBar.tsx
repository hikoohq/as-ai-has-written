import { memo, useEffect, useRef, useState } from "react";
import { PaperTooltip, useUiPreferences } from "@hikoo-core/ai-weaver-ui/react";
import { ForwardPopover, type ForwardSource, type ForwardTargets } from "./ForwardPopover.js";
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
        onStatus("复制失败，请手动复制。", true);
        return;
      }
      setCopied(true);
      onStatus("已复制原文。");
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

  return (
    <>
      {canReply && onReply && (
        <PaperTooltip label="回复整条">
          <button
            type="button"
            className="written-msg-action-btn"
            aria-label={`回复 ${source.author}${source.seq !== undefined ? ` #${source.seq}` : ""}`}
            onClick={onReply}
          >
            <Icon name="reply" />
          </button>
        </PaperTooltip>
      )}
      <PaperTooltip label={copied ? "已复制" : "复制原文"}>
        <button
          type="button"
          className={`written-msg-action-btn${copied ? " is-copied" : ""}`}
          aria-label="复制原文"
          onClick={handleCopy}
        >
          <Icon name={copied ? "check" : "copy"} />
        </button>
      </PaperTooltip>
      {showEvalDistill && (
        <PaperTooltip label="转为评测题">
          <button
            type="button"
            className="written-msg-action-btn"
            aria-label="将此条消息提炼为评测题"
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
          onSaved={(saved) => onStatus(`已保存本机评测考题「${saved.name}」。`)}
        />
      )}
      {hasForward && forwardTargets && (
        <>
          <PaperTooltip label={forwardOpen ? "" : "转发"}>
            <button
              ref={forwardBtnRef}
              type="button"
              className="written-msg-action-btn"
              aria-label="转发消息"
              aria-haspopup="dialog"
              aria-expanded={forwardOpen}
              onClick={() => setForward(!forwardOpen)}
            >
              <Icon name="forward" />
            </button>
          </PaperTooltip>
          <ForwardPopover
            open={forwardOpen}
            anchorEl={forwardBtnRef.current}
            source={source}
            targets={forwardTargets}
            onClose={(restore) => setForward(false, restore)}
            onStatus={onStatus}
            onForwarded={onForwarded}
          />
        </>
      )}
    </>
  );
});
