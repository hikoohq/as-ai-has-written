import { useEffect, useRef, useState } from "react";
import { useUiPreferences } from "@hikoo-core/ai-weaver-ui/react";
import { Icon, isSendShortcutTriggered } from "./types.js";
import { MAX_QUOTE_NOTE, type DraftQuoteItem } from "./quote-helpers.js";
import { isEvalDistillActionVisible, ScenarioDistillDrawer, type DistillTargetContext } from "./ScenarioDistillDrawer.js";

export interface QuoteQueueTrayProps {
  items: readonly DraftQuoteItem[];
  focusQuoteId?: string | null;
  disabled?: boolean;
  distillContext?: DistillTargetContext;
  onUpdateNote: (localId: string, note: string) => void;
  onRemove: (localId: string) => void;
  onClearAll: () => void;
  onSubmitShortcut?: () => void;
  onFocusHandled?: () => void;
}

export function QuoteQueueTray({
  items,
  focusQuoteId,
  disabled = false,
  distillContext,
  onUpdateNote,
  onRemove,
  onClearAll,
  onSubmitShortcut,
  onFocusHandled,
}: QuoteQueueTrayProps) {
  const { preferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const showEvalDistill = isEvalDistillActionVisible(preferences.showEvalDistillActions);
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const [distillOpen, setDistillOpen] = useState(false);

  useEffect(() => {
    if (!focusQuoteId) return;
    const raf = window.requestAnimationFrame(() => {
      const target = inputRefs.current.get(focusQuoteId);
      if (target) {
        target.scrollIntoView({ block: "nearest" });
        target.focus();
      }
      onFocusHandled?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusQuoteId, onFocusHandled]);

  if (items.length === 0) return null;
  const dense = items.length >= 3;

  return (
    <div
      className={`written-quote-tray${dense ? " is-dense" : ""}`}
      data-dense={dense ? "true" : undefined}
      role="region"
      aria-label={`待发出引用队列（${items.length} 条）`}
    >
      <div className="written-quote-tray-head">
        <span className="written-quote-tray-count">
          已引用 {items.length} 段{items.length > 1 ? "（可逐段选填批注，或底部统一补充）" : "（批注选填）"}
        </span>
        {(showEvalDistill || items.length > 1) && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            {showEvalDistill && (
              <button
                type="button"
                className="written-quote-tray-clear"
                disabled={disabled}
                onClick={() => setDistillOpen(true)}
                title="将当前引用的聊天内容与批注提炼为一道可复现的本机评测考题"
              >
                提炼为评测题
              </button>
            )}
            {items.length > 1 && (
              <button
                type="button"
                className="written-quote-tray-clear"
                disabled={disabled}
                onClick={onClearAll}
              >
                清空全部
              </button>
            )}
          </span>
        )}
      </div>

      <div className="written-quote-tray-list paper-scroll-body">
        {items.map((item) => (
          <div key={item.localId} className="written-quote-card" data-quote-id={item.localId}>
            <div className="written-quote-card-top">
              <span className="written-quote-card-meta">
                {item.author && <span className="written-quote-card-author">{item.author}</span>}
                {item.seq !== undefined && <span>#{item.seq}</span>}
                <span className="written-quote-card-kind">{item.whole ? "整条" : "摘录"}</span>
              </span>
              <button
                type="button"
                className="written-quote-card-remove"
                aria-label={`移除引用 ${item.author ?? ""}${item.seq !== undefined ? ` #${item.seq}` : ""}`}
                title="移除此条引用"
                disabled={disabled}
                onClick={() => onRemove(item.localId)}
              >
                <Icon name="close" />
              </button>
            </div>

            <p className="written-quote-card-excerpt sp-selectable" title={item.excerpt}>
              {item.excerpt}
            </p>

            <input
              ref={(el) => {
                if (el) inputRefs.current.set(item.localId, el);
                else inputRefs.current.delete(item.localId);
              }}
              type="text"
              className="written-quote-card-note"
              value={item.note ?? ""}
              maxLength={MAX_QUOTE_NOTE}
              disabled={disabled}
              aria-label={`针对${item.author ?? "此段"}的批注（选填）`}
              placeholder="针对这段的批注（选填，不填则仅作引用）…"
              onChange={(e) => onUpdateNote(item.localId, e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (onSubmitShortcut && isSendShortcutTriggered(e, sendShortcut)) {
                  e.preventDefault();
                  onSubmitShortcut();
                }
              }}
            />
          </div>
        ))}
      </div>
      {showEvalDistill && distillOpen && (
        <ScenarioDistillDrawer
          open={distillOpen}
          items={items}
          context={distillContext}
          onClose={() => setDistillOpen(false)}
        />
      )}
    </div>
  );
}
