import { SessionTranscriptView, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { TuiHistorySupplement } from "./types.js";

export interface TuiHistoryCardProps {
  history: TuiHistorySupplement;
  assistantLabel: string;
}

export function TuiHistoryCard({ history, assistantLabel }: TuiHistoryCardProps) {
  useUiLocale();
  if (!history.messages || history.messages.length === 0) return null;
  return (
    <details className="written-tui-history-card" open data-tui-history-record={history.recordId}>
      <summary className="written-tui-history-summary">
        <span className="written-tui-history-title">
          {t("written.tui.historyTitle", "原生 TUI 期间记录")}
        </span>
        <span className="written-tui-history-meta">
          {t("written.tui.historySub", "退出原生 TUI 后同步的会话片段（{count} 条）", {
            count: history.messages.length,
          })}
          {history.truncated ? " · 已截断较早内容" : ""}
        </span>
      </summary>
      <div className="written-tui-history-body">
        <SessionTranscriptView
          key={`tui-history:${history.recordId}:${history.messages.length}`}
          mode="history"
          messages={history.messages}
          roleLabels={{ user: "我（TUI）", assistant: assistantLabel, system: "系统" }}
        />
      </div>
    </details>
  );
}
