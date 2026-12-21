import {
  DESKTOP_APPROVAL_STALL_CODE,
  type HarnessMessage,
  type HarnessSessionMetrics,
  type HarnessTurnEvent,
} from "@hikoo-core/ai-law-contracts";
import { applyTurnEventToLiveTurn, type SessionLiveTurn } from "@hikoo-core/ai-weaver-ui/react";
import type { ContextNotice, DirectFailure as DirectFailureItem } from "../../src/contract.js";
import type { PrivateNativeCommandsSnapshot } from "../../src/native-command-policy.js";
import type { MemberContextRecordItem, TuiTakeoverStatus } from "./types.js";
import type { DirectFailureOutcome } from "./written-errors.js";

export type { ContextNotice, DirectFailureItem };
export type DirectFailureRecord = DirectFailureItem & { outcome?: DirectFailureOutcome };

export interface DirectFailedEventPayload {
  workspaceId?: string;
  memberId?: string;
  memberName?: string;
  messageId?: string;
  code?: string;
  outcome?: DirectFailureOutcome;
  error?: string;
  details?: { code: "SANDBOX_WRITE_DENIED"; path: string };
  ts?: string;
}

export interface MemberQueuedMessage {
  messageId: string;
  text: string;
  createdAt: string;
}

export interface MemberContextResponse {
  workspaceId: string;
  memberId: string;
  memberName: string;
  disabled?: boolean;
  targetId?: string;
  state: string;
  reason?: string;
  sessionId?: string;
  recordId?: string;
  records?: MemberContextRecordItem[];
  source: "live" | "offline";
  origin?: "client" | "desktop";
  activeViewMode?: "live" | "history";
  nodeId: string;
  capabilities: { steer: boolean; history: boolean; interrupt?: boolean };
  messages: HarnessMessage[];
  truncated: boolean;
  oldestId?: string;
  liveTurn?: SessionLiveTurn;
  recentNotices?: ContextNotice[];
  directFailures?: DirectFailureRecord[];
  queuedMessages?: MemberQueuedMessage[];
  historyNote?: string;
  metrics?: HarnessSessionMetrics;
  tui?: TuiTakeoverStatus;
  nativeCommands?: PrivateNativeCommandsSnapshot;
}

export interface HarnessSessionEventPayload {
  sessionId?: string;
  event?: HarnessTurnEvent;
}

const LIFECYCLE_EVENTS = new Set(["turn-started", "turn-completed", "turn-failed", "session-closed"]);
const MAX_RECENT_NOTICES = 10;

export function isLifecycleSessionEvent(type?: string): boolean {
  return Boolean(type && LIFECYCLE_EVENTS.has(type));
}

function sameSessionMetrics(a?: HarnessSessionMetrics, b?: HarnessSessionMetrics): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model &&
    a.tokensPerSec === b.tokensPerSec &&
    a.speedBasis === b.speedBasis &&
    a.contextUsedTokens === b.contextUsedTokens &&
    a.contextWindowTokens === b.contextWindowTokens &&
    a.contextPercent === b.contextPercent &&
    a.updatedAt === b.updatedAt
  );
}

export function mergeLiveSessionMetrics(
  prev: HarnessSessionMetrics | undefined,
  patch: HarnessSessionMetrics | undefined,
): HarnessSessionMetrics | undefined {
  if (!patch) return prev;
  if (!prev) return { ...patch };
  const model = patch.model ?? prev.model;
  const modelChanged = Boolean(patch.model && prev.model && patch.model !== prev.model);
  const tokensPerSec = patch.tokensPerSec ?? (modelChanged ? undefined : prev.tokensPerSec);
  const speedBasis = patch.tokensPerSec !== undefined ? patch.speedBasis : modelChanged ? undefined : prev.speedBasis;
  const contextUsedTokens = patch.contextUsedTokens ?? (modelChanged ? undefined : prev.contextUsedTokens);
  const contextWindowTokens = patch.contextWindowTokens ?? (modelChanged ? undefined : prev.contextWindowTokens);
  const contextPercent =
    contextUsedTokens !== undefined && contextWindowTokens !== undefined && contextWindowTokens > 0
      ? Math.round(Math.min(1, contextUsedTokens / contextWindowTokens) * 100)
      : patch.contextPercent ?? (modelChanged ? undefined : prev.contextPercent);
  const updatedAt = patch.updatedAt ?? prev.updatedAt;
  return {
    ...(model !== undefined && { model }),
    ...(tokensPerSec !== undefined && { tokensPerSec }),
    ...(speedBasis !== undefined && { speedBasis }),
    ...(contextUsedTokens !== undefined && { contextUsedTokens }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    ...(contextPercent !== undefined && { contextPercent }),
    ...(updatedAt !== undefined && { updatedAt }),
  };
}

export function stripLiveSessionSpeed(
  metrics: HarnessSessionMetrics | undefined,
): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.contextPercent !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined
    ? rest
    : undefined;
}

export interface PendingSessionMetrics {
  metrics?: HarnessSessionMetrics;
  speedStripped?: boolean;
  resetContext?: boolean;
}

const MAX_PENDING_METRICS_SESSIONS = 32;

export function recordPendingSessionMetrics(
  pending: Map<string, PendingSessionMetrics>,
  sessionId: string,
  event: HarnessTurnEvent,
): boolean {
  const prev = pending.get(sessionId);
  let next: PendingSessionMetrics;
  if (event.type === "metrics") {
    next = {
      metrics: event.resetContext ? { ...event.metrics } : mergeLiveSessionMetrics(prev?.metrics, event.metrics),
      speedStripped: false,
      resetContext: Boolean(event.resetContext || prev?.resetContext),
    };
  } else if (event.type === "async-reply") {
    if (!event.metrics) return false;
    const merged = mergeLiveSessionMetrics(prev?.metrics, event.metrics);
    const keepSpeed = event.metrics.tokensPerSec !== undefined;
    next = {
      metrics: keepSpeed ? merged : stripLiveSessionSpeed(merged),
      speedStripped: !keepSpeed,
      resetContext: prev?.resetContext,
    };
  } else if (event.type === "turn-completed") {
    if (event.result.error) {
      next = { metrics: stripLiveSessionSpeed(prev?.metrics), speedStripped: true, resetContext: prev?.resetContext };
    } else {
      const merged = mergeLiveSessionMetrics(prev?.metrics, event.result.metrics);
      const keepSpeed = event.result.metrics?.tokensPerSec !== undefined;
      next = {
        metrics: keepSpeed ? merged : stripLiveSessionSpeed(merged),
        speedStripped: !keepSpeed,
        resetContext: prev?.resetContext,
      };
    }
  } else if (event.type === "turn-failed" || event.type === "session-closed") {
    next = { metrics: stripLiveSessionSpeed(prev?.metrics), speedStripped: true, resetContext: prev?.resetContext };
  } else {
    return false;
  }
  if (!prev && pending.size >= MAX_PENDING_METRICS_SESSIONS) {
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) pending.delete(oldest);
  }
  pending.set(sessionId, next);
  return true;
}

export function consumePendingSessionMetrics(
  pending: Map<string, PendingSessionMetrics>,
  sessionId: string | undefined,
  snapshot: HarnessSessionMetrics | undefined,
): { applied: boolean; metrics: HarnessSessionMetrics | undefined } {
  if (!sessionId) return { applied: false, metrics: snapshot };
  const entry = pending.get(sessionId);
  if (!entry) return { applied: false, metrics: snapshot };
  pending.delete(sessionId);
  const merged = entry.resetContext
    ? (entry.metrics ? { ...entry.metrics } : undefined)
    : mergeLiveSessionMetrics(snapshot, entry.metrics);
  return { applied: true, metrics: entry.speedStripped ? stripLiveSessionSpeed(merged) : merged };
}

export function applySessionEventMetrics(
  prev: HarnessSessionMetrics | undefined,
  event: HarnessTurnEvent,
): { changed: boolean; metrics: HarnessSessionMetrics | undefined } {
  let next: HarnessSessionMetrics | undefined = prev;
  if (event.type === "metrics") {
    next = event.resetContext ? { ...event.metrics } : mergeLiveSessionMetrics(prev, event.metrics);
  } else if (event.type === "async-reply") {
    if (!event.metrics) return { changed: false, metrics: prev };
    const merged = mergeLiveSessionMetrics(prev, event.metrics);
    next = event.metrics.tokensPerSec !== undefined ? merged : stripLiveSessionSpeed(merged);
  } else if (event.type === "turn-completed") {
    if (event.result.error) {
      next = stripLiveSessionSpeed(prev);
    } else {
      const merged = mergeLiveSessionMetrics(prev, event.result.metrics);
      next = event.result.metrics?.tokensPerSec !== undefined ? merged : stripLiveSessionSpeed(merged);
    }
  } else if (event.type === "turn-failed" || event.type === "session-closed") {
    next = stripLiveSessionSpeed(prev);
  } else {
    return { changed: false, metrics: prev };
  }
  return { changed: !sameSessionMetrics(prev, next), metrics: next };
}

export function mergeContextMessages(
  previous: readonly HarnessMessage[],
  incoming: readonly HarnessMessage[],
  opts: {
    prepend?: boolean;
    prevOldestId?: string;
    prevTruncated?: boolean;
    nextOldestId?: string;
    nextTruncated: boolean;
  },
): { messages: HarnessMessage[]; oldestId?: string; truncated: boolean } {
  if (opts.prepend) {
    const existing = new Set(previous.map((m) => m.id));
    const older = incoming.filter((m) => !existing.has(m.id));
    return {
      messages: [...older, ...previous],
      oldestId: opts.nextOldestId,
      truncated: opts.nextTruncated,
    };
  }
  if (previous.length === 0) {
    return {
      messages: [...incoming],
      oldestId: opts.nextOldestId,
      truncated: opts.nextTruncated,
    };
  }
  if (incoming.length === 0) {
    return {
      messages: [],
      oldestId: opts.nextOldestId,
      truncated: opts.nextTruncated,
    };
  }
  const latestIds = new Set(incoming.map((m) => m.id));
  const overlap = previous.findIndex((m) => latestIds.has(m.id));
  if (overlap < 0) {
    return {
      messages: [...incoming],
      oldestId: opts.nextOldestId,
      truncated: opts.nextTruncated,
    };
  }
  return {
    messages: [...previous.slice(0, overlap), ...incoming],
    oldestId: opts.prevOldestId ?? opts.nextOldestId,
    truncated: opts.prevTruncated ?? opts.nextTruncated,
  };
}

export function applyLiveTurnEvent(
  current: SessionLiveTurn | null,
  event: HarnessTurnEvent,
): { liveTurn: SessionLiveTurn | null; notice?: ContextNotice; terminal: boolean } {
  if (event.type === "commands" || event.type === "async-reply") {
    return { liveTurn: current, terminal: false };
  }
  const now = new Date().toISOString();
  if (event.type === "notice") {
    const liveTurn = current ? applyTurnEventToLiveTurn(current, event) : null;
    if (event.code === DESKTOP_APPROVAL_STALL_CODE) {
      return { liveTurn, terminal: false };
    }
    const notice: ContextNotice = {
      ts: now,
      level: event.level ?? "warn",
      ...(event.code ? { code: event.code } : {}),
      text: event.text,
    };
    // Avoid synthesizing a fake "live-notice" running bubble when no turn is active.
    return {
      liveTurn,
      notice,
      terminal: false,
    };
  }
  if (event.type === "session-closed") {
    return {
      liveTurn: current ? applyTurnEventToLiveTurn(current, event) : null,
      ...(event.reason
        ? { notice: { ts: now, level: "error" as const, code: "SESSION_CLOSED", text: event.reason } }
        : {}),
      terminal: true,
    };
  }
  if (event.type === "turn-failed") {
    if (current && current.messageId !== "pending" && current.messageId !== event.messageId) {
      return { liveTurn: current, terminal: false };
    }
    return {
      liveTurn: applyTurnEventToLiveTurn(current, event),
      notice: { ts: now, level: "error", text: event.error },
      terminal: true,
    };
  }
  if (event.type === "turn-completed") {
    if (current && current.messageId !== "pending" && current.messageId !== event.result.messageId) {
      return { liveTurn: current, terminal: false };
    }
    return {
      liveTurn: applyTurnEventToLiveTurn(current, event),
      ...(!event.result.complete && event.result.error
        ? { notice: { ts: now, level: "error" as const, text: event.result.error } }
        : {}),
      terminal: true,
    };
  }
  return {
    liveTurn: applyTurnEventToLiveTurn(current, event),
    terminal: false,
  };
}

export function appendRecentNotice(
  list: readonly ContextNotice[],
  notice: ContextNotice,
): ContextNotice[] {
  const last = list[list.length - 1];
  if (last && last.code === notice.code && last.text === notice.text) return [...list];
  const next = [...list, notice];
  return next.length > MAX_RECENT_NOTICES ? next.slice(next.length - MAX_RECENT_NOTICES) : next;
}

const USER_ACTION_CODES = new Set(["LOGIN_REQUIRED", "PERMISSION_DENIED", "LOCATION_REMOVED", "HARNESS_UNCONFIRMED"]);

export function noticePresentation(notice: ContextNotice): {
  tone: "info" | "warn" | "error";
  title: string;
} {
  if (notice.code && USER_ACTION_CODES.has(notice.code)) {
    return { tone: notice.level === "error" ? "error" : "warn", title: "需用户处理" };
  }
  if (notice.level === "error") {
    return { tone: "error", title: "运行异常（可重试）" };
  }
  if (notice.level === "warn") {
    return { tone: "warn", title: "同步提醒（可重试）" };
  }
  return { tone: "info", title: "同步提示" };
}

export interface InFlightTurnBuffer {
  sawTerminal: boolean;
  startedEmpty: boolean;
  touchedMessageIds: Set<string>;
  events: HarnessTurnEvent[];
  notices: ContextNotice[];
}

export function createInFlightTurnBuffer(startedEmpty = false): InFlightTurnBuffer {
  return { sawTerminal: false, startedEmpty, touchedMessageIds: new Set(), events: [], notices: [] };
}

export function recordInFlightTurnEvent(buf: InFlightTurnBuffer, event: HarnessTurnEvent): void {
  const msgId =
    event.type === "turn-completed"
      ? event.result.messageId
      : "messageId" in event && typeof event.messageId === "string"
        ? event.messageId
        : undefined;
  if (msgId && event.type !== "notice" && event.type !== "metrics" && event.type !== "commands") {
    buf.touchedMessageIds.add(msgId);
    if (buf.startedEmpty) buf.events.push(event);
  }
  if (event.type === "notice" && event.code !== DESKTOP_APPROVAL_STALL_CODE) {
    buf.notices.push({
      ts: new Date().toISOString(),
      level: event.level ?? "warn",
      ...(event.code ? { code: event.code } : {}),
      text: event.text,
    });
  }
  if (event.type === "turn-completed" || event.type === "turn-failed" || event.type === "session-closed") {
    buf.sawTerminal = true;
  }
}

const TOOL_STATUS_RANK: Record<string, number> = {
  pending: 1,
  running: 2,
  completed: 3,
  error: 3,
};

function liveTurnProgressScore(turn: SessionLiveTurn): number {
  let score = 0;
  for (const part of turn.parts) {
    if (part.type === "notice" && part.code === DESKTOP_APPROVAL_STALL_CODE) continue;
    score += 4;
    if (part.type === "text" || part.type === "reasoning") {
      score += part.text.length;
    } else if (part.type === "tool") {
      score += (TOOL_STATUS_RANK[part.status ?? "pending"] ?? 0) * 16;
      if (part.input) score += part.input.length;
      if (part.output) score += part.output.length;
    } else if (part.type === "notice") {
      score += part.text.length;
    }
  }
  if (turn.status === "error") score += 16;
  return score;
}

function eventMessageId(event: HarnessTurnEvent): string | undefined {
  if (event.type === "turn-completed") return event.result.messageId;
  return "messageId" in event && typeof event.messageId === "string" ? event.messageId : undefined;
}

function preserveTerminalTools(chosen: SessionLiveTurn, other: SessionLiveTurn): SessionLiveTurn {
  const terminalByCall = new Map<string, Extract<SessionLiveTurn["parts"][number], { type: "tool" }>>();
  for (const part of other.parts) {
    if (part.type === "tool" && part.callId && (part.status === "completed" || part.status === "error")) {
      terminalByCall.set(part.callId, part);
    }
  }
  if (terminalByCall.size === 0) return chosen;
  let changed = false;
  const parts = chosen.parts.map((part) => {
    if (part.type === "tool" && part.callId && part.status !== "completed" && part.status !== "error") {
      const finished = terminalByCall.get(part.callId);
      if (finished) {
        changed = true;
        return finished;
      }
    }
    return part;
  });
  return changed ? { ...chosen, parts } : chosen;
}

function replayMissingEvents(base: SessionLiveTurn, events: readonly HarnessTurnEvent[]): SessionLiveTurn {
  const matching = events.filter((ev) => eventMessageId(ev) === base.messageId);
  if (matching.length === 0) return base;
  if (matching[0].type === "turn-started") {
    let rebuilt: SessionLiveTurn | null = null;
    for (const ev of matching) rebuilt = applyLiveTurnEvent(rebuilt, ev).liveTurn;
    return rebuilt ?? base;
  }
  let merged = base;
  for (const ev of matching) {
    if (ev.type === "text-delta" || ev.type === "reasoning-delta") {
      const targetType = ev.type === "text-delta" ? "text" : "reasoning";
      const last = merged.parts[merged.parts.length - 1];
      if (ev.delta && last?.type === targetType && last.text.endsWith(ev.delta)) continue;
    }
    merged = applyLiveTurnEvent(merged, ev).liveTurn ?? merged;
  }
  return merged;
}

function preserveLiveTurnAnchor(chosen: SessionLiveTurn, other: SessionLiveTurn): SessionLiveTurn {
  const anchorSeq = chosen.anchorSeq ?? other.anchorSeq;
  const anchorMessageId = chosen.anchorMessageId ?? other.anchorMessageId;
  const createdAt = chosen.createdAt ?? other.createdAt;
  if (
    anchorSeq === chosen.anchorSeq &&
    anchorMessageId === chosen.anchorMessageId &&
    createdAt === chosen.createdAt
  ) {
    return chosen;
  }
  return {
    ...chosen,
    ...(anchorSeq !== undefined ? { anchorSeq } : {}),
    ...(anchorMessageId !== undefined ? { anchorMessageId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function mergeReconciledTurn(chosen: SessionLiveTurn, other: SessionLiveTurn): SessionLiveTurn {
  return preserveLiveTurnAnchor(preserveTerminalTools(chosen, other), other);
}

export function reconcileLiveTurnSnapshot(
  snapshotTurn: SessionLiveTurn | undefined,
  localTurn: SessionLiveTurn | null,
  buf: InFlightTurnBuffer,
): SessionLiveTurn | null {
  if (!snapshotTurn) {
    return localTurn && buf.touchedMessageIds.has(localTurn.messageId) ? localTurn : null;
  }
  if (!localTurn) return snapshotTurn;
  if (localTurn.messageId === snapshotTurn.messageId) {
    if (buf.startedEmpty && buf.events.length > 0) {
      return preserveLiveTurnAnchor(
        preserveTerminalTools(replayMissingEvents(snapshotTurn, buf.events), localTurn),
        snapshotTurn,
      );
    }
    if (buf.touchedMessageIds.has(localTurn.messageId)) {
      return mergeReconciledTurn(localTurn, snapshotTurn);
    }
    const chosen =
      liveTurnProgressScore(localTurn) >= liveTurnProgressScore(snapshotTurn)
        ? localTurn
        : snapshotTurn;
    const other = chosen === localTurn ? snapshotTurn : localTurn;
    return mergeReconciledTurn(chosen, other);
  }
  return buf.touchedMessageIds.has(localTurn.messageId) ? localTurn : snapshotTurn;
}

export function mergeSequencedPages<T extends { id: string; seq: number }>(
  older: readonly T[],
  newer: readonly T[],
): T[] {
  const byId = new Map<string, T>();
  for (const item of older) byId.set(item.id, item);
  for (const item of newer) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export interface LiveTurnScheduler {
  readonly current: SessionLiveTurn | null;
  schedule(next: SessionLiveTurn | null): void;
  flush(next: SessionLiveTurn | null): void;
  cancel(): void;
}

export function createLiveTurnScheduler(
  commit: (next: SessionLiveTurn | null) => void,
): LiveTurnScheduler {
  let latest: SessionLiveTurn | null = null;
  let rafId: number | null = null;
  const cancel = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
  return {
    get current() {
      return latest;
    },
    schedule(next) {
      latest = next;
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        commit(latest);
      });
    },
    flush(next) {
      cancel();
      latest = next;
      commit(next);
    },
    cancel,
  };
}
