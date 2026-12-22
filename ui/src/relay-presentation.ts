import { EXECUTION_PERMISSION_MODES, isExecutionPermissionMode, type ExecutionPermissionMode } from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import { permissionModeLabel, type SelectOptionItem, type StatusTone } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { formatRunningCommandBadgeLabel } from "./running-command.js";
import type { CoreIdentityRef, RelaySubagentRun, RelaySubagentStatus } from "./types.js";

export const RELAY_DEFAULT_PERMISSION_MODE: ExecutionPermissionMode = "full-access";

export function resolveRelayPermissionMode(mode: unknown): ExecutionPermissionMode {
  return isExecutionPermissionMode(mode) ? mode : RELAY_DEFAULT_PERMISSION_MODE;
}

function permissionModeDescription(mode: ExecutionPermissionMode): string {
  switch (mode) {
    case "read-only":
      return tr(
        "shared.identity.perm.readOnlyDesc",
        "引擎层仅读取与分析代码，不直接修改工作区文件（已挂载的 MCP 等外部工具仍按自身权限运行）。",
      );
    case "edits":
      return tr(
        "shared.identity.perm.editsDesc",
        "自动放行工作区内文件读写，敏感命令仍按引擎规则确认。",
      );
    case "full-access":
      return tr(
        "shared.identity.perm.fullAccessDesc",
        "跳过授权弹窗，允许直接修改文件并执行终端命令。",
      );
    default:
      return tr(
        "shared.identity.perm.inheritDesc",
        "沿用底层 AI 引擎原本的授权弹窗与默认安全策略。",
      );
  }
}

export function buildRelayPermissionOptions(): SelectOptionItem[] {
  return EXECUTION_PERMISSION_MODES.map((mode) => ({
    value: mode,
    label: permissionModeLabel(mode),
    description: permissionModeDescription(mode),
  }));
}

export type RelaySyncModeLike = "reuse" | "delta" | "full" | "rebuild" | "fallback-full";
export type RelayCheckpointSourceLike = "auto-switch" | "handoff";
export type RelayHandoffPresentationKind = "checkpoint" | "seed" | "divider";

export interface RelayHandoffEventLike {
  type: "handoff";
  seq: number;
  ts: string;
  source?: RelayCheckpointSourceLike;
  throughSeq?: number;
  summary?: string;
  focus?: string;
  fromDisplayName?: string;
  toDisplayName?: string;
  syncMode?: RelaySyncModeLike | string;
  syncedDeltaCount?: number;
  note?: string;
}

export interface RelaySubagentEventLike {
  type: "subagent-start" | "subagent-done";
  seq: number;
  ts: string;
  subagentId: string;
  role: string;
  identityRef: CoreIdentityRef;
  displayName: string;
  mode: "readonly" | "worktree";
  repoId?: string;
  branch?: string;
  status: RelaySubagentStatus;
  summary?: string;
  changedFiles?: string[];
  error?: string;
}

export interface RelayCommandReceiptLike {
  id: string;
  kind: "native" | "handoff";
  status: "ok" | "error";
  command: string;
  notice?: string;
  text?: string;
}

export function classifyHandoffEvent(
  ev: Pick<RelayHandoffEventLike, "summary" | "note" | "toDisplayName">,
): RelayHandoffPresentationKind {
  if (typeof ev.summary === "string" && ev.summary.trim().length > 0) return "checkpoint";
  if (typeof ev.note === "string" && ev.note.length > 0 && !ev.toDisplayName) return "seed";
  return "divider";
}

export function formatSyncModeBrief(mode?: string, deltaCount?: number): string {
  if (mode === "reuse") {
    return t("written.relay.syncMode.reuse", "复用原生会话");
  }
  if (mode === "delta") {
    return deltaCount && deltaCount > 0
      ? t("written.relay.syncMode.deltaCount", "同步 {count} 条增量上下文", { count: deltaCount })
      : t("written.relay.syncMode.delta", "增量上下文同步");
  }
  if (mode === "full") {
    return t("written.relay.syncMode.full", "已同步交接上下文");
  }
  if (mode === "rebuild") {
    return t("written.relay.syncMode.rebuild", "已重建上下文");
  }
  if (mode === "fallback-full") {
    return t("written.relay.syncMode.fallbackFull", "原会话不可恢复 · 已重建上下文");
  }
  return "";
}

export function formatCheckpointCardTitle(
  ev: Pick<RelayHandoffEventLike, "source" | "fromDisplayName" | "toDisplayName">,
): string {
  const from = ev.fromDisplayName?.trim() || "";
  const to = ev.toDisplayName?.trim() || t("written.relay.newIdentityFallback", "新身份");
  if (ev.source === "auto-switch") {
    return from
      ? t("written.relay.checkpoint.autoSwitchTitle", "{from} 交棒给 {to} · 交接检查点", { from, to })
      : t("written.relay.checkpoint.autoSwitchNoFromTitle", "{to} · 交接检查点", { to });
  }
  if (from && from !== to) {
    return t("written.relay.checkpoint.handoffCrossTitle", "交接检查点（/handoff）· {from} → {to}", { from, to });
  }
  return t("written.relay.checkpoint.handoffSameTitle", "交接检查点（/handoff）· {to}", { to });
}

export function formatCheckpointAnchor(throughSeq: number): string {
  return t("written.relay.checkpoint.anchor", "覆盖至 #{seq}", { seq: throughSeq });
}

export function formatCheckpointFocus(focus?: string): string {
  const clean = focus?.trim();
  if (!clean) return "";
  return t("written.relay.checkpoint.focus", "焦点：{focus}", { focus: clean });
}

export function formatSummarizingHint(name: string): string {
  return t("written.relay.summarizing", "正在向「{name}」收集交接摘要…", { name });
}

export function formatHandoffDividerText(
  ev: Pick<RelayHandoffEventLike, "fromDisplayName" | "toDisplayName" | "syncMode" | "syncedDeltaCount">,
): string {
  const from = ev.fromDisplayName?.trim() || "";
  const to = ev.toDisplayName?.trim() || t("written.relay.newIdentityFallback", "新身份");
  const head = from
    ? t("written.relay.divider.fromTo", "已由 {from} 交棒给 {to}", { from, to })
    : t("written.relay.divider.toOnly", "已交由 {to} 接棒", { to });
  const syncText = formatSyncModeBrief(ev.syncMode, ev.syncedDeltaCount);
  return syncText ? `${head} · ${syncText}` : head;
}

/**
 * Avoids repeating the syncMode badge on an assistant bubble when the immediately
 * preceding timeline event is a handoff divider or checkpoint card that already displayed it.
 */
export function shouldSuppressAssistantSyncChip(
  events: readonly {
    type: string;
    summary?: string;
    note?: string;
    toDisplayName?: string;
    syncMode?: string;
    syncedDeltaCount?: number;
  }[],
  index: number,
): boolean {
  if (index <= 0 || index >= events.length) return false;
  const prev = events[index - 1];
  if (!prev || prev.type !== "handoff") return false;
  if (classifyHandoffEvent(prev) === "seed") return false;
  return Boolean(formatSyncModeBrief(prev.syncMode, prev.syncedDeltaCount));
}

/**
 * Top command receipt banner shows native command receipts and error receipts only.
 * Successful /handoff is rendered solely via the timeline checkpoint card + transient status toast.
 */
export function shouldShowCommandReceipt(
  receipt: RelayCommandReceiptLike | null | undefined,
  dismissedReceiptId: string | null,
): boolean {
  if (!receipt || receipt.id === dismissedReceiptId) return false;
  if (receipt.kind === "handoff" && receipt.status === "ok") return false;
  return true;
}

export function resolveRelayActivityState(input: {
  isRunning: boolean;
  summarizingFrom?: string;
  handoffPending: boolean;
  runningCommand?: string | null;
}): {
  isStoppable: boolean;
  badgeTone: StatusTone;
  badgeLabel: string;
} {
  const summarizing = Boolean(input.summarizingFrom?.trim());
  const activeCommand = input.runningCommand?.trim() || (input.handoffPending ? "handoff" : "");
  const isStoppable = input.isRunning || summarizing;
  if (summarizing) {
    return {
      isStoppable,
      badgeTone: "working",
      badgeLabel: t("written.relay.header.summarizing", "交接摘要中"),
    };
  }
  if (activeCommand) {
    return {
      isStoppable,
      badgeTone: "working",
      badgeLabel: formatRunningCommandBadgeLabel(activeCommand),
    };
  }
  if (input.isRunning) {
    return {
      isStoppable,
      badgeTone: "working",
      badgeLabel: t("written.relay.header.replying", "回复中"),
    };
  }
  return {
    isStoppable: false,
    badgeTone: "ok",
    badgeLabel: t("written.relay.header.ready", "就绪"),
  };
}

export function resolveHistoricalSubagentStatus(status: string): { label: string; tone: StatusTone } {
  if (status === "completed") {
    return { label: t("written.relay.subagent.statusCompleted", "已完成"), tone: "ok" };
  }
  if (status === "failed") {
    return { label: t("written.relay.subagent.statusFailed", "失败"), tone: "error" };
  }
  return { label: t("written.relay.subagent.statusEnded", "历史记录 · 已结束"), tone: "idle" };
}

/**
 * Resolves a historical subagent row for read-only rendering across all 3 data states:
 * 1) ledger + events -> authoritative ledger row;
 * 2) orphan events only (missing from subagents.json) -> synthesized read-only card preserving done conclusion;
 * 3) ledger only -> rendered separately in the tail fallback list.
 */
export function resolveHistoricalSubagentRun(
  subagentId: string,
  subagentMap: ReadonlyMap<string, RelaySubagentRun>,
  events: readonly { type: string; [key: string]: unknown }[],
  workspaceId: string,
  threadId: string,
): RelaySubagentRun | null {
  const existing = subagentMap.get(subagentId);
  if (existing && typeof existing.id === "string" && existing.id) return existing;

  let startEv: RelaySubagentEventLike | undefined;
  let doneEv: RelaySubagentEventLike | undefined;
  for (const raw of events) {
    if (
      (raw.type === "subagent-start" || raw.type === "subagent-done") &&
      raw.subagentId === subagentId
    ) {
      const ev = raw as unknown as RelaySubagentEventLike;
      if (ev.type === "subagent-start" && !startEv) startEv = ev;
      if (ev.type === "subagent-done") doneEv = ev;
    }
  }
  const primary = doneEv ?? startEv;
  if (!primary) return null;

  return {
    id: subagentId,
    threadId,
    workspaceId,
    role: primary.role || startEv?.role || "Subagent",
    task: "",
    identityRef: primary.identityRef ?? startEv?.identityRef ?? { harness: "unknown" },
    displayName: primary.displayName || startEv?.displayName || subagentId,
    mode: primary.mode === "worktree" || startEv?.mode === "worktree" ? "worktree" : "readonly",
    repoId: primary.repoId ?? startEv?.repoId,
    branch: primary.branch ?? startEv?.branch,
    status: doneEv?.status ?? startEv?.status ?? "stopped",
    summary: doneEv?.summary ?? startEv?.summary,
    changedFiles: doneEv?.changedFiles ?? startEv?.changedFiles,
    error: doneEv?.error ?? startEv?.error,
    createdAt: startEv?.ts ?? primary.ts ?? "",
    updatedAt: doneEv?.ts ?? primary.ts ?? "",
    ...(doneEv?.ts ? { finishedAt: doneEv.ts } : {}),
  };
}

export function indexRelaySubagents(
  subagents: readonly RelaySubagentRun[] | null | undefined,
): Map<string, RelaySubagentRun> {
  return new Map(
    (subagents ?? [])
      .filter((sub): sub is RelaySubagentRun => Boolean(sub && typeof sub.id === "string" && sub.id))
      .map((sub) => [sub.id, sub]),
  );
}

export function decodeRelayIdentityRefFromKey(key: string): { identity?: string; harness?: string } | undefined {
  if (key.startsWith("identity:")) {
    const id = key.slice("identity:".length).trim();
    return id ? { identity: id } : undefined;
  }
  if (key.startsWith("harness:")) {
    const id = key.slice("harness:".length).trim();
    return id ? { harness: id } : undefined;
  }
  return undefined;
}
