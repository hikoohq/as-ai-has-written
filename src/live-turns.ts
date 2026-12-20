import { StringDecoder } from 'node:string_decoder';
import {
  DESKTOP_APPROVAL_STALL_CODE,
  type HarnessMessagePart,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from '@hikoo-core/ai-law-contracts';
import { limitToolFields, redactLogText } from '@hikoo-core/ai-tide-core';

export interface LiveTurnSnapshot {
  messageId: string;
  role?: 'assistant' | 'system';
  modelId?: string;
  createdAt?: string;
  anchorSeq?: number;
  anchorMessageId?: string;
  parts: HarnessMessagePart[];
  status?: 'running' | 'error';
  error?: string;
}

export interface ContextNotice {
  ts: string;
  level: 'info' | 'warn' | 'error';
  code?: string;
  text: string;
}

export interface UnreportedTurnNotice {
  id: string;
  afterSeq: number;
  ts: string;
  memberId: string;
  memberName?: string;
  preview: string;
  text: string;
}

type TurnAnchor = { messageId: string; seq: number };
type GroupTurn = { workspaceId: string; memberId: string; memberName?: string; recordId: string; messageId: string; reported?: boolean; anchor: TurnAnchor };
type SessionContext = { liveTurn?: LiveTurnSnapshot; recentNotices?: ContextNotice[] };
const maxTextBytes = 256 * 1024;

function startTurn(messageId: string): LiveTurnSnapshot {
  return { messageId, anchorMessageId: messageId, role: 'assistant', createdAt: new Date().toISOString(), parts: [], status: 'running' };
}

function liveTurnFor(entry: SessionContext, messageId: string): LiveTurnSnapshot {
  if (entry.liveTurn?.messageId !== messageId) entry.liveTurn = startTurn(messageId);
  return entry.liveTurn;
}

function isDesktopStallPart(part: HarnessMessagePart): boolean {
  return part.type === 'notice' && part.code === DESKTOP_APPROVAL_STALL_CODE;
}

function stripDesktopStallParts(parts: HarnessMessagePart[]): void {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (isDesktopStallPart(parts[i])) parts.splice(i, 1);
  }
}

function appendNotice(entry: SessionContext, level: ContextNotice['level'], text: string, code?: string) {
  const notices = entry.recentNotices ??= [];
  notices.push({ ts: new Date().toISOString(), level, text, ...(code ? { code } : {}) });
  if (notices.length > 10) notices.shift();
}

export class LiveTurnTracker {
  private readonly sessions = new Map<string, SessionContext>();
  private readonly groupTurns = new Map<string, GroupTurn>();
  private readonly notices = new Map<string, UnreportedTurnNotice[]>();
  private disposed = false;

  groupTurn(sessionId: string, turn: GroupTurn) {
    this.groupTurns.set(sessionId, turn);
    return () => { if (this.groupTurns.get(sessionId) === turn) this.groupTurns.delete(sessionId); };
  }

  markReported({ workspaceId, memberId, recordId }: Pick<GroupTurn, 'workspaceId' | 'memberId' | 'recordId'>) {
    for (const turn of this.groupTurns.values()) {
      if (turn.workspaceId === workspaceId && turn.memberId === memberId && turn.recordId === recordId) turn.reported = true;
    }
  }

  excludeGroupTurn(sessionId: string, messageId?: string) {
    if (messageId === undefined || this.groupTurns.get(sessionId)?.messageId === messageId) this.groupTurns.delete(sessionId);
  }

  completeGroupTurn(sessionId: string, result: HarnessTurnResult) {
    const turn = this.groupTurns.get(sessionId);
    if (!turn || turn.messageId !== result.messageId) return;
    this.groupTurns.delete(sessionId);
    if (turn.reported || result.accepted !== true || result.complete === false || result.error) return;
    const live = this.sessions.get(sessionId)?.liveTurn;
    let fromResult: string | undefined;
    for (const message of result.messages ?? []) {
      if (message.role !== 'assistant') continue;
      for (const part of message.parts) if (part.type === 'text' && part.text.trim()) fromResult = part.text;
    }
    const fromStream = live?.messageId === result.messageId ? live.parts.filter(part => part.type === 'text').at(-1)?.text : undefined;
    const paragraph = (fromResult || result.text?.trim() || fromStream || '').trim().split(/\r?\n[ \t]*\r?\n/).at(-1) ?? '';
    const redacted = redactLogText(paragraph), bytes = Buffer.from(redacted);
    const text = bytes.length > 8192 ? new StringDecoder('utf8').write(bytes.subarray(0, 8189)) + '…' : redacted;
    const previewChars = Array.from(text.replace(/\s+/g, ' ').trim());
    return { workspaceId: turn.workspaceId, notice: { id: `${sessionId}:${result.messageId}`, ts: new Date().toISOString(),
      memberId: turn.memberId, memberName: turn.memberName, text,
      preview: previewChars.length > 180 ? previewChars.slice(0, 179).join('') + '…' : previewChars.join('') } };
  }

  addNotice(workspaceId: string, notice: UnreportedTurnNotice) {
    if (this.disposed) return false;
    const notices = this.notices.get(workspaceId) ?? [];
    if (notices.some(row => row.id === notice.id)) return false;
    this.notices.set(workspaceId, [...notices, notice].slice(-20));
    return true;
  }

  noticesFor(workspaceId: string) { return this.notices.get(workspaceId)?.slice(); }
  forgetGroup(workspaceId: string) { this.notices.delete(workspaceId); }
  dispose() { this.disposed = true; this.groupTurns.clear(); this.notices.clear(); this.sessions.clear(); }

  private touch(sessionId: string, entry: SessionContext) {
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, entry);
    if (this.sessions.size > 128) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
  }

  onSessionEvent({ sessionId, event }: { sessionId?: string; event?: HarnessTurnEvent }) {
    if (!sessionId || !event) return;
    const entry = this.sessions.get(sessionId) ?? {};
    switch (event.type) {
      case 'turn-started':
        liveTurnFor(entry, event.messageId);
        break;
      case 'text-delta':
      case 'reasoning-delta': {
        const { parts } = liveTurnFor(entry, event.messageId);
        stripDesktopStallParts(parts);
        const type = event.type === 'text-delta' ? 'text' : 'reasoning';
        const last = parts.at(-1);
        const merged = last?.type === type;
        const text = (merged ? last.text : '') + event.delta;
        const bounded = Buffer.byteLength(text) <= maxTextBytes ? text
          : new StringDecoder('utf8').write(Buffer.from(text).subarray(0, maxTextBytes));
        if (merged) parts[parts.length - 1] = { type, text: bounded };
        else parts.push({ type, text: bounded });
        break;
      }
      case 'tool-update': {
        const { parts } = liveTurnFor(entry, event.messageId);
        stripDesktopStallParts(parts);
        const index = event.callId ? parts.findIndex(p => p.type === 'tool' && p.callId === event.callId) : -1;
        const old = parts[index];
        const previous = old?.type === 'tool' ? old : undefined;
        const tool = limitToolFields({
          type: 'tool', callId: event.callId, name: event.name, status: event.status,
          title: event.title ?? previous?.title, input: event.input ?? previous?.input, output: event.output ?? previous?.output,
        });
        if (index < 0) parts.push(tool);
        else parts[index] = tool;
        break;
      }
      case 'notice': {
        const level = event.level ?? 'warn';
        const part: HarnessMessagePart = { type: 'notice', level, text: event.text, ...(event.code ? { code: event.code } : {}) };
        if (event.code === DESKTOP_APPROVAL_STALL_CODE) {
          if (entry.liveTurn && (!event.messageId || entry.liveTurn.messageId === event.messageId)) {
            const idx = entry.liveTurn.parts.findIndex(isDesktopStallPart);
            if (idx >= 0) entry.liveTurn.parts[idx] = part;
            else entry.liveTurn.parts.push(part);
          }
          break;
        }
        appendNotice(entry, level, event.text, event.code);
        entry.liveTurn?.parts.push(part);
        break;
      }
      case 'turn-completed':
        if (entry.liveTurn?.messageId === event.result.messageId) delete entry.liveTurn;
        if (!event.result.complete && event.result.error) appendNotice(entry, 'error', event.result.error);
        break;
      case 'turn-failed':
        if (entry.liveTurn?.messageId === event.messageId) delete entry.liveTurn;
        appendNotice(entry, 'error', event.error);
        break;
      case 'session-closed':
        delete entry.liveTurn;
        if (event.reason) appendNotice(entry, 'error', event.reason, 'SESSION_CLOSED');
        break;
    }
    if (entry.liveTurn || entry.recentNotices?.length) this.touch(sessionId, entry);
    else this.sessions.delete(sessionId);
  }

  snapshot(sessionId?: string, anchor?: TurnAnchor): SessionContext {
    const entry = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !entry) return {};
    this.touch(sessionId, entry);
    const live = entry.liveTurn;
    const groupTurn = this.groupTurns.get(sessionId);
    const cause = anchor ? (anchor.messageId === live?.messageId ? anchor : undefined)
      : groupTurn && groupTurn.messageId === live?.messageId ? groupTurn.anchor : undefined;
    return {
      ...(live && { liveTurn: { ...live, parts: [...live.parts], ...(cause && { anchorSeq: cause.seq, anchorMessageId: cause.messageId }) } }),
      ...(entry.recentNotices ? { recentNotices: [...entry.recentNotices] } : {}),
    };
  }

  clear(sessionId?: string) {
    if (!sessionId) return;
    this.sessions.delete(sessionId);
    this.excludeGroupTurn(sessionId);
  }
}
