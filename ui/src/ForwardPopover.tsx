import { useEffect, useMemo, useRef, useState } from "react";
import { Button, PopoverPortal, formatVortexError, usePaperToast, useUiBridge } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { useFloatingPanel } from "./useFloatingPanel.js";
import {
  type GroupSummary,
  type MessageQuote,
  type RelayIdentityRef,
  type RelayThreadSummary,
  type SecretarySummary,
} from "./types.js";

const RELAY_MAX_TEXT = 32_000;

export interface ForwardSource {
  author: string;
  originLabel: string;
  seq?: number;
  text: string;
  quotes?: readonly MessageQuote[];
  quoteOnly?: boolean;
}

export interface ForwardTargets {
  groups: readonly GroupSummary[];
  secretaries: readonly SecretarySummary[];
  relayThreads: readonly RelayThreadSummary[];
  /** True while the catalog backing these destinations is still loading. */
  loading?: boolean;
}

type DestinationOption =
  | { kind: "secretary"; key: string; id: string; label: string; meta: string; disabled: boolean }
  | { kind: "group"; key: string; workspaceId: string; label: string; meta: string; disabled: boolean }
  | {
      kind: "relay";
      key: string;
      workspaceId: string;
      threadId: string;
      identityRef?: RelayIdentityRef;
      label: string;
      meta: string;
      disabled: boolean;
    };

export interface ForwardPopoverProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  source: ForwardSource;
  targets: ForwardTargets;
  onClose: (restoreFocus: boolean) => void;
  onStatus: (text: string, error?: boolean) => void;
  onForwarded?: () => void;
}

function quoteBlockLines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function buildForwardedText(source: ForwardSource, note: string): string {
  const originParts = [source.originLabel, source.author, source.seq !== undefined ? `#${source.seq}` : ""].filter(
    Boolean,
  );
  const sections: string[] = [];
  if (source.quotes?.length) {
    for (const q of source.quotes) {
      const ref = [q.author?.trim() || "未知作者", q.seq !== undefined ? `#${q.seq}` : ""].filter(Boolean).join(" ");
      const lines = [`[引用 ${ref}]`, quoteBlockLines(q.excerpt.trim())];
      const qNote = q.note?.trim();
      if (qNote) lines.push(`批注：${qNote}`);
      sections.push(lines.join("\n"));
    }
    const extra = source.quoteOnly ? "" : source.text.trim();
    if (extra) sections.push(`[补充]\n${quoteBlockLines(extra)}`);
  } else {
    sections.push(quoteBlockLines(source.text.trim()));
  }
  const block = `[转发自 ${originParts.join(" · ")}]\n${sections.join("\n\n")}`;
  const trimmedNote = note.trim();
  return trimmedNote ? `${trimmedNote}\n\n${block}` : block;
}

export function ForwardPopover({
  open,
  anchorEl,
  source,
  targets,
  onClose,
  onStatus,
  onForwarded,
}: ForwardPopoverProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const { anchorRef, popoverRef, place } = useFloatingPanel<HTMLElement, HTMLDivElement>({
    open,
    onClose,
    align: "end",
    offset: 6,
  });
  anchorRef.current = anchorEl;

  useEffect(() => {
    if (open) place();
  }, [open, anchorEl, place]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setSelectedKey(null);
      setNote("");
      setSending(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => searchRef.current?.focus());
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (label: string, extra = "") =>
      !q || label.toLowerCase().includes(q) || extra.toLowerCase().includes(q);

    const secretaries: DestinationOption[] = targets.secretaries
      .filter((sec) => matches(sec.name, sec.id))
      .map((sec) => {
        const usable = sec.enabled && sec.configured;
        return {
          kind: "secretary",
          key: `sec:${sec.id}`,
          id: sec.id,
          label: sec.name,
          meta: !sec.configured ? "未配置" : !sec.enabled ? "未启用" : "私聊",
          disabled: !usable,
        };
      });

    const groups: DestinationOption[] = targets.groups
      .filter((g) => matches(g.name, g.workspaceId))
      .map((g) => ({
        kind: "group",
        key: `grp:${g.workspaceId}`,
        workspaceId: g.workspaceId,
        label: g.name,
        meta: g.lifecycle === "paused" ? "已暂停" : g.lifecycle === "completed" ? "已完成" : `${g.members} 人`,
        disabled: false,
      }));

    const relays: DestinationOption[] = targets.relayThreads
      .filter((t) => t.status !== "archived" && matches(t.title, t.workspaceName ?? t.workspaceId))
      .map((t) => {
        const busy = t.status === "active";
        const missingIdentity = !t.currentIdentityRef;
        return {
          kind: "relay",
          key: `relay:${t.workspaceId}:${t.id}`,
          workspaceId: t.workspaceId,
          threadId: t.id,
          identityRef: t.currentIdentityRef,
          label: t.title,
          meta: busy ? "进行中" : missingIdentity ? "未选身份" : (t.workspaceName ?? "接力"),
          disabled: busy || missingIdentity,
        };
      });

    return { secretaries, groups, relays };
  }, [query, targets]);

  const allOptions = useMemo(
    () => [...sections.secretaries, ...sections.groups, ...sections.relays],
    [sections],
  );
  const selectedOption = allOptions.find((item) => item.key === selectedKey && !item.disabled) ?? null;
  const forwardedText = useMemo(() => buildForwardedText(source, note), [source, note]);
  const relayTooLong = selectedOption?.kind === "relay" && forwardedText.length > RELAY_MAX_TEXT;

  const handleConfirm = async () => {
    if (!bridge || !selectedOption || sending) return;
    if (relayTooLong) {
      const msg = `转发正文共 ${forwardedText.length} 字，超出接力线程 ${RELAY_MAX_TEXT.toLocaleString()} 字上限，请缩短附言或转发至群聊/秘书。`;
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
      return;
    }
    const text = forwardedText;
    setSending(true);
    try {
      if (selectedOption.kind === "secretary") {
        await bridge.invoke("secretary.chat.send", { secretaryId: selectedOption.id, text });
      } else if (selectedOption.kind === "group") {
        await bridge.invoke("chat.send", { workspaceId: selectedOption.workspaceId, text, mentions: [] });
      } else {
        await bridge.invoke("relay.send", {
          workspaceId: selectedOption.workspaceId,
          threadId: selectedOption.threadId,
          text,
          identityRef: selectedOption.identityRef,
        });
      }
      onStatus(`已转发至「${selectedOption.label}」。`);
      onForwarded?.();
      onClose(true);
    } catch (err) {
      const msg = formatVortexError(err);
      toast.push({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSending(false);
    }
  };

  if (!open) return null;

  const renderGroup = (heading: string, rows: readonly DestinationOption[]) => {
    if (rows.length === 0) return null;
    return (
      <>
        <div className="written-forward-section">{heading}</div>
        {rows.map((item) => (
          <button
            key={item.key}
            type="button"
            disabled={item.disabled || sending}
            className={`written-forward-item${selectedKey === item.key ? " is-selected" : ""}`}
            aria-pressed={selectedKey === item.key}
            onClick={() => setSelectedKey(item.key)}
          >
            <span className="written-forward-item-name">{item.label}</span>
            <span className="written-forward-item-meta">{item.meta}</span>
          </button>
        ))}
      </>
    );
  };

  const hasAny =
    sections.secretaries.length > 0 || sections.groups.length > 0 || sections.relays.length > 0;
  const sourcePreview = source.quotes?.length
    ? source.quotes
        .map((q) => (q.note?.trim() ? `「${q.excerpt}」→ ${q.note.trim()}` : `「${q.excerpt}」`))
        .join("；") + (!source.quoteOnly && source.text.trim() ? `；${source.text.trim()}` : "")
    : source.text;

  return (
    <PopoverPortal>
      <div
        ref={popoverRef}
        className="written-floating-panel written-forward-popover"
        role="dialog"
        aria-modal="false"
        aria-label="转发消息"
      >
        <div className="written-forward-head">
          <h3 className="written-forward-title">转发消息</h3>
          <Button size="small" variant="quiet" onClick={() => onClose(true)}>
            取消
          </Button>
        </div>

        <div className="written-forward-source">
          <span className="written-forward-source-meta">
            {source.author}
            {source.seq !== undefined ? ` #${source.seq}` : ""} · {source.originLabel}
          </span>
          <span className="written-forward-source-preview">{sourcePreview}</span>
        </div>

        <input
          ref={searchRef}
          type="search"
          className="written-forward-search"
          value={query}
          placeholder="搜索秘书、项目组或接力线程…"
          aria-label="搜索转发目标"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          }}
        />

        <div className="written-forward-list paper-scroll-body" role="listbox" aria-label="转发目标列表">
          {hasAny ? (
            <>
              {renderGroup("秘书私聊", sections.secretaries)}
              {renderGroup("项目组群聊", sections.groups)}
              {renderGroup("多身份接力", sections.relays)}
            </>
          ) : targets.loading ? (
            <div className="written-forward-empty" role="status" aria-busy="true">
              {t("written.forward.loadingTargets", "正在读取可转发目标…")}
            </div>
          ) : (
            <div className="written-forward-empty">暂无匹配的转发目标</div>
          )}
        </div>

        <textarea
          className="written-forward-note"
          value={note}
          maxLength={2000}
          placeholder="附言（选填）…"
          aria-label="转发附言（选填）"
          aria-invalid={relayTooLong || undefined}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && selectedOption && !sending) {
              e.preventDefault();
              void handleConfirm();
            }
          }}
        />

        <div className="written-forward-foot">
          <Button size="small" variant="quiet" disabled={sending} onClick={() => onClose(true)}>
            取消
          </Button>
          <Button
            size="small"
            variant="primary"
            className="written-forward-confirm"
            title={selectedOption ? `转发至「${selectedOption.label}」` : undefined}
            busy={sending}
            disabled={!selectedOption}
            onClick={() => void handleConfirm()}
          >
            <span className="written-forward-confirm-label">
              {selectedOption ? `转发至「${selectedOption.label}」` : "选择目标"}
            </span>
          </Button>
        </div>
      </div>
    </PopoverPortal>
  );
}
