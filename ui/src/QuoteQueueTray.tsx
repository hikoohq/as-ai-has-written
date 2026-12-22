import { useEffect, useRef, useState } from "react";
import { useUiLocale, useUiPreferences } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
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
  useUiLocale();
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
      aria-label={t("written.quoteTray.regionAria", "待发出引用队列（{count} 条）", { count: items.length })}
    >
      <div className="written-quote-tray-head">
        <span className="written-quote-tray-count">
          {items.length > 1
            ? t("written.quoteTray.countMulti", "已引用 {count} 段（可逐段选填批注，或底部统一补充）", { count: items.length })
            : t("written.quoteTray.countSingle", "已引用 {count} 段（批注选填）", { count: items.length })}
        </span>
        {(showEvalDistill || items.length > 1) && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            {showEvalDistill && (
              <button
                type="button"
                className="written-quote-tray-clear"
                disabled={disabled}
                onClick={() => setDistillOpen(true)}
                title={t("written.quoteTray.distillTitle", "将当前引用的聊天内容与批注提炼为一道可复现的本机评测考题")}
              >
                {t("written.quoteTray.distillBtn", "提炼为评测题")}
              </button>
            )}
            {items.length > 1 && (
              <button
                type="button"
                className="written-quote-tray-clear"
                disabled={disabled}
                onClick={onClearAll}
              >
                {t("written.quoteTray.clearAll", "清空全部")}
              </button>
            )}
          </span>
        )}
      </div>

      <div className="written-quote-tray-list paper-scroll-body">
        {items.map((item) => {
          const removeTarget = `${item.author ?? ""}${item.seq !== undefined ? ` #${item.seq}` : ""}`.trim();
          return (
          <div key={item.localId} className="written-quote-card" data-quote-id={item.localId}>
            <div className="written-quote-card-top">
              <span className="written-quote-card-meta">
                {item.author && <span className="written-quote-card-author">{item.author}</span>}
                {item.seq !== undefined && <span>#{item.seq}</span>}
                <span className="written-quote-card-kind">
                  {item.whole
                    ? t("written.quoteTray.kindWhole", "整条")
                    : t("written.quoteTray.kindExcerpt", "摘录")}
                </span>
              </span>
              <button
                type="button"
                className="written-quote-card-remove"
                aria-label={
                  removeTarget
                    ? t("written.quoteTray.removeAriaTarget", "移除引用 {target}", { target: removeTarget })
                    : t("written.quoteTray.removeTitle", "移除此条引用")
                }
                title={t("written.quoteTray.removeTitle", "移除此条引用")}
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
              aria-label={t("written.quoteTray.noteAria", "针对{target}的批注（选填）", {
                target: item.author ?? t("written.quoteTray.noteTargetFallback", "此段"),
              })}
              placeholder={t("written.quoteTray.notePh", "针对这段的批注（选填，不填则仅作引用）…")}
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
          );
        })}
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
