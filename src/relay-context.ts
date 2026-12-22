import type { HarnessTurnResult } from '@hikoo-core/ai-law-contracts';
import { limitToolFields } from '@hikoo-core/ai-tide-core';
import { formatContextEntries, type ContextTranscriptEntry } from '@hikoo-core/ai-tide-core/knowledge-jobs';
import { formatAttachmentPromptBlock, resolveHarnessImages, type AttachmentScope } from './attachments.js';
import { composePromptWithQuotes } from './quotes.js';
import { identityKey, type RelayCheckpoint, type RelayEvent, type RelayParticipantSession } from './relay-types.js';

const RELAY_MAX_HEAD_CHARS = 3_500;
const AUTO_CHECKPOINT_MIN_CHARS = 10_000, AUTO_CHECKPOINT_MIN_EVENTS = 16, AUTO_CHECKPOINT_MIN_CHARS_WITH_EVENTS = 4_000;
const DELTA_STOP_LOSS_MAX_EVENTS = 16, DELTA_STOP_LOSS_MAX_CHARS = 12_000;
const CONTEXT_PRESSURE_STOP_LOSS_PERCENT = 80;
const truncated = '（更早或超长内容已截断）';

function contextEvent(event: RelayEvent) {
  return event.type === 'user' || event.type === 'assistant' || event.type === 'subagent-done' ||
    (event.type === 'handoff' && Boolean(event.note) && !event.summary && !event.toDisplayName);
}

function contextChars(events: readonly RelayEvent[]) {
  return events.reduce((chars, event) => {
    switch (event.type) {
      case 'user': return chars + composePromptWithQuotes(event.text, event.quotes, event.xQuoteOnly).length;
      case 'assistant': return chars + event.text.length;
      case 'handoff': return chars + (event.note?.length ?? 0);
      case 'subagent-done': return chars + ((event.summary ?? event.error)?.length ?? 0);
      default: return chars;
    }
  }, 0);
}

type SyncPlan = { syncMode: 'reuse' } | { syncMode: 'delta'; events: RelayEvent[] } |
  { syncMode: 'full' | 'rebuild' | 'fallback-full'; summarizeThroughSeq?: number };

export function relayContextHistory(events: readonly RelayEvent[], previousSeq: number, pendingUserSeqs?: ReadonlySet<number>) {
  const cancelled = new Set(events.flatMap(event =>
    event.type === 'error' && event.seq <= previousSeq && event.cancelledUserSeq !== undefined ? [event.cancelledUserSeq] : []));
  const anchor = (event: RelayEvent) => event.type === 'assistant' ? event.anchorSeq ?? event.seq : event.seq;
  return events.filter(event => event.seq <= previousSeq && contextEvent(event) &&
    (event.type !== 'user' || !pendingUserSeqs?.has(event.seq) && !cancelled.has(event.seq)))
    .sort((a, b) => anchor(a) - anchor(b) || a.seq - b.seq);
}

export function planRelaySync({ events, previousSeq, pendingUserSeqs, participant, checkpoint, resumeFailed, coveredSeq, overrideChanged }: {
  events: readonly RelayEvent[]; previousSeq: number; participant?: RelayParticipantSession; checkpoint?: RelayCheckpoint;
  pendingUserSeqs?: ReadonlySet<number>; resumeFailed?: boolean; coveredSeq?: number; overrideChanged?: boolean;
}): SyncPlan {
  const history = relayContextHistory(events, previousSeq, pendingUserSeqs);
  const throughSeq = checkpoint?.throughSeq ?? 0;
  const forceRebuild = participant?.resumeBlocked === true || overrideChanged === true;
  if (!forceRebuild && !resumeFailed && participant && throughSeq <= participant.lastSyncedSeq) {
    const holes = new Set(participant.unsyncedUserSeqs);
    const delta = history.filter(event => (event.type === 'user'
      ? event.seq > (participant.lastSyncedUserSeq ?? participant.lastSyncedSeq) || holes.has(event.seq) : event.seq > participant.lastSyncedSeq) &&
      !(event.type === 'assistant' && identityKey(event.identityRef) === identityKey(participant.identityRef)));
    if (!delta.length) return { syncMode: 'reuse' };
    if (delta.length <= DELTA_STOP_LOSS_MAX_EVENTS && contextChars(delta) <= DELTA_STOP_LOSS_MAX_CHARS &&
        (participant.lastContextPercent ?? 0) < CONTEXT_PRESSURE_STOP_LOSS_PERCENT) return { syncMode: 'delta', events: delta };
  }
  const syncMode = forceRebuild ? 'rebuild' : resumeFailed ? 'fallback-full' : participant ? 'rebuild' : 'full';
  const upper = Math.min(coveredSeq ?? 0, previousSeq);
  const covered = history.filter(event => event.seq > throughSeq && event.seq <= upper);
  const chars = contextChars(covered);
  return chars >= AUTO_CHECKPOINT_MIN_CHARS || (covered.length >= AUTO_CHECKPOINT_MIN_EVENTS && chars >= AUTO_CHECKPOINT_MIN_CHARS_WITH_EVENTS)
    ? { syncMode, summarizeThroughSeq: upper } : { syncMode };
}

type RelayTranscriptEntry = ContextTranscriptEntry & { clipped?: true };

function transcript(event: RelayEvent, imageBlock: string, maxPartChars?: number): RelayTranscriptEntry[] {
  switch (event.type) {
    case 'user': {
      const text = composePromptWithQuotes(event.text, event.quotes, event.xQuoteOnly);
      const budget = Math.max(0, (maxPartChars ?? 2_000) - imageBlock.length);
      if (!imageBlock || text.length <= budget) return [{ role: 'user', text: text + imageBlock }];
      const prefix = budget > 0 ? text.slice(0, budget - 1) + '…' : '';
      return [{ role: 'user', text: prefix + imageBlock, clipped: true }];
    }
    case 'assistant': return [{ role: 'assistant', speaker: event.displayName, text: event.text, tools: event.tools, changedFiles: event.changedFiles }];
    case 'handoff': {
      const blocks = (event.note ?? '').split(/\n\n(?=### )/);
      const header = blocks[0].startsWith('### ') ? undefined : blocks.shift();
      const entries: RelayTranscriptEntry[] = header ? [{ role: 'system', speaker: '接力交接', text: header }] : [];
      for (const block of blocks) {
        const [speaker, ...body] = block.slice(4).split('\n');
        entries.push({ role: 'system', speaker, text: body.join('\n') });
      }
      return entries;
    }
    case 'subagent-done': return [{ role: 'subagent', speaker: event.displayName + ' · ' + event.role,
      subagentSummary: event.summary ?? event.error, changedFiles: event.changedFiles }];
    default: return [];
  }
}

export async function buildRelayContext(scope: AttachmentScope, events: readonly RelayEvent[], {
  previousSeq = Infinity, pendingUserSeqs, checkpoint, delta, maxChars,
}: { previousSeq?: number; pendingUserSeqs?: ReadonlySet<number>; checkpoint?: RelayCheckpoint; delta?: boolean; maxChars?: number } = {}) {
  const history = relayContextHistory(events, previousSeq, pendingUserSeqs);
  const throughSeq = checkpoint?.throughSeq ?? 0;
  const suffix = history.filter(event => event.seq > throughSeq);
  const recent = checkpoint && !suffix.length
    ? history.filter(event => event.type === 'user' || event.type === 'assistant').slice(-4) : [];
  const entries: RelayTranscriptEntry[] = [];
  const maxPartChars = delta ? DELTA_STOP_LOSS_MAX_CHARS : undefined;
  for (const event of recent.length ? recent : suffix) {
    const block = event.type === 'user' && event.attachments?.length
      ? formatAttachmentPromptBlock(await resolveHarnessImages(scope, event.attachments)) : '';
    entries.push(...transcript(event, block, maxPartChars).filter(entry =>
      entry.text?.trim() || entry.subagentSummary?.trim() || entry.tools?.length || entry.changedFiles?.length));
  }
  const reference = recent.length ? '[近期原文参考]\n' : '';
  const budget = maxChars === undefined ? undefined : Math.max(0, maxChars - reference.length - truncated.length - 2);
  const options = { includeTools: true, maxChars: budget, maxPartChars,
    headSummary: checkpoint?.summary, maxHeadChars: budget ? Math.min(RELAY_MAX_HEAD_CHARS, Math.floor(budget / 2)) : RELAY_MAX_HEAD_CHARS };
  let result = formatContextEntries(entries, options);
  if (!checkpoint && !delta && result.omittedCount) {
    const headSummary = formatContextEntries(entries.slice(0, result.omittedCount), { maxChars: options.maxHeadChars, maxPartChars: 400 }).body;
    if (headSummary) result = formatContextEntries(entries, { ...options, headSummary });
  }
  let body = result.body;
  if (reference && result.includedCount) {
    const head = formatContextEntries([], options).body;
    body = [head, reference + body.slice(head ? head.length + 2 : 0)].filter(Boolean).join('\n\n');
  }
  return [body, (result.truncated || entries.some(entry => entry.clipped)) && truncated].filter(Boolean).join('\n\n');
}

export function relayReply(result: HarnessTurnResult) {
  const messages = result.messages?.filter(message => message.role === 'assistant') ?? [];
  const parts = messages.flatMap(message => message.parts);
  const thinking = parts.flatMap(part => part.type === 'reasoning' ? [part.text] : []).join('\n');
  const tools = parts.flatMap(part => part.type === 'tool' ? [limitToolFields(part)] : []);
  const changedFiles = [...new Set(parts.flatMap(part => part.type === 'patch' ? part.files : []))];
  return {
    text: result.text ?? parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'),
    model: result.servedModel ?? messages.at(-1)?.modelId,
    ...(thinking && { thinking }), ...(tools.length && { tools }), ...(changedFiles.length && { changedFiles }),
  };
}
