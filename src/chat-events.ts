import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { failedPrecondition, invalidArgument } from '@hikoo-core/ai-law-contracts';
import { checkId, validateEvent, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { SerialQueue } from '@hikoo-core/ai-tide-core';
import { jsonlFields, jsonlRows, readJsonlRange, withJsonlFile, type JsonlRange } from './jsonl.js';
import { groupDeliveryPriority, secretaryAuthor, type Message, type SecretaryAuthor } from './rules.js';

export interface ChatWindowInput { afterSeq?: number; beforeSeq?: number; limit?: number }
type EventHeader = { id: string; seq: number } & (
  | { type: 'message'; from: string; replyTo?: string; handledMessageId?: string; directed?: true; ts?: string }
  | { type: 'ack'; from: string; messageId: string }
  | { type: 'delivery'; messageId: string; to: string; status: string; reason?: string; ts?: string }
);
export type IndexedEvent = EventHeader & JsonlRange;
export type ReadChatEvent = (row: IndexedEvent) => Promise<GroupEvent>;
export type InspectChatEvents<T> = (log: ChatEventLog<IndexedEvent>, read: ReadChatEvent) => T | Promise<T>;
export const deliveryKey = (messageId: string, to: string) => messageId + '\0' + to;
type ReplyPreview = Pick<Message, 'id' | 'seq' | 'from' | 'text' | 'xAuthorSnapshot'> & { xSecretary?: SecretaryAuthor };
type ChatPage<Event> = { events: Event[]; totalMessages: number; hasMore?: boolean; oldestSeq?: number };

function preview(message: Message): ReplyPreview {
  const { id, seq, from, text, xAuthorSnapshot } = message;
  let end = 0, count = 0;
  for (const character of text) {
    end += character.length;
    if (++count === 240) break;
  }
  const author = secretaryAuthor(message);
  return {
    id, seq, from, text: text.slice(0, end),
    ...(xAuthorSnapshot && { xAuthorSnapshot }),
    ...(author?.id ? { xSecretary: author } : {}),
  };
}

export class ChatEventLog<Event extends EventHeader = GroupEvent> {
  private readonly messages: Event[] = [];
  private readonly messagesById = new Map<string, Event & { type: 'message' }>();
  private readonly receipts = new Map<string, Event[]>();
  readonly latestDeliveries = new Map<string, Event & { type: 'delivery' }>();
  readonly queuedDeliveries = new Map<string, Event & { type: 'delivery' }>();
  private readonly receiptCursors = new Map<string, number>();

  constructor(readonly events: Event[], public size: number) {
    for (const event of events) this.index(event);
  }

  get deliveredCursors() {
    const cursors = new Map(this.receiptCursors);
    // A priority delivery can finish ahead of older messages still in the queue.
    for (const { messageId, to } of this.queuedDeliveries.values()) {
      const cursor = cursors.get(to), seq = this.messagesById.get(messageId)?.seq;
      if (cursor !== undefined && seq !== undefined && seq <= cursor) cursors.set(to, seq - 1);
    }
    return cursors;
  }

  private indexDelivery(receipt: Event, seq: number) {
    if (receipt.type === 'delivery' && receipt.status === 'delivered'
      && receipt.reason !== 'STEER_INJECTED' && receipt.reason !== 'STEER_QUEUED' && receipt.reason !== 'MEMBER_CONFIRMED') {
      this.receiptCursors.set(receipt.to, Math.max(this.receiptCursors.get(receipt.to) ?? 0, seq));
    }
  }

  private index(event: Event) {
    if (event.type === 'message') {
      this.messages.push(event);
      this.messagesById.set(event.id, event as Event & { type: 'message' });
      // The event format also permits a receipt before its message.
      for (const receipt of this.receipts.get(event.id) ?? []) this.indexDelivery(receipt, event.seq);
      return;
    }
    if (event.type === 'delivery') {
      const key = deliveryKey(event.messageId, event.to);
      const receipt = event as Event & { type: 'delivery' };
      this.latestDeliveries.set(key, receipt);
      if (event.status === 'queued') this.queuedDeliveries.set(key, receipt);
      else this.queuedDeliveries.delete(key);
    }
    const receipts = this.receipts.get(event.messageId);
    if (receipts) receipts.push(event);
    else this.receipts.set(event.messageId, [event]);
    const message = this.messagesById.get(event.messageId);
    if (message) this.indexDelivery(event, message.seq);
  }

  append(event: Event) {
    this.events.push(event);
    this.index(event);
  }

  after(afterSeq: number) {
    let start = this.events.length;
    while (start > 0 && this.events[start - 1].seq > afterSeq) start--;
    return this.events.slice(start);
  }

  hasMemberDelivery(id: string) {
    return this.receipts.get(id)?.some(event => event.type === 'delivery') === true;
  }

  messageHeader(id: string) {
    return this.messagesById.get(id);
  }

  async queueState(read: (event: Event) => Promise<GroupEvent>) {
    const activeDeliveries = [...this.latestDeliveries.values()].flatMap(({ messageId, to, status, reason }) => {
      const message = this.messageHeader(messageId);
      return message?.from === 'user' && status === 'unverified' && (reason === 'SENDING' || reason === 'STEER_SENDING')
        ? [{ messageId, to, seq: message.seq }] : [];
    });
    const pending = [...this.queuedDeliveries.values()].flatMap(row => {
      const message = this.messageHeader(row.messageId);
      return message?.from === 'user' ? [{ row, message }] : [];
    }).sort((a, b) => groupDeliveryPriority(a.row.reason) - groupDeliveryPriority(b.row.reason) || a.message.seq - b.message.seq);
    const messages = new Map<string, Promise<GroupEvent>>();
    const positions = new Map<string, number>();
    const queuedDeliveries = await Promise.all(pending.map(async ({ row, message }) => {
      const { to } = row;
      const position = (positions.get(to) ?? 0) + 1;
      positions.set(to, position);
      let event = messages.get(message.id);
      if (!event) messages.set(message.id, event = read(message));
      const body = await event as Message;
      return { messageId: message.id, seq: message.seq, to, position, text: body.text };
    }));
    return { activeDeliveries, queuedDeliveries };
  }

  earlierMessage(id: string, maxSeq: number) {
    const message = this.messagesById.get(id);
    if (message && message.seq <= maxSeq) return message;
  }

  page({ afterSeq = 0, beforeSeq = 0, limit = 100 }: ChatWindowInput): ChatPage<Event> & { previewBefore: number } {
    const totalMessages = this.messages.length;
    if (afterSeq > 0) {
      return { events: this.after(afterSeq), totalMessages, previewBefore: afterSeq };
    }

    let end = totalMessages;
    if (beforeSeq > 0) {
      let low = 0;
      while (low < end) {
        const middle = Math.floor((low + end) / 2);
        if (this.messages[middle].seq < beforeSeq) low = middle + 1;
        else end = middle;
      }
    }
    const start = Math.max(0, end - limit);
    const selected = this.messages.slice(start, end);
    const events: Event[] = [];
    const oldestSeq = selected[0]?.seq;
    for (const message of selected) {
      events.push(message);
      for (const receipt of this.receipts.get(message.id) ?? []) events.push(receipt);
    }
    return {
      events: events.sort((a, b) => a.seq - b.seq),
      hasMore: start > 0, totalMessages,
      ...(oldestSeq === undefined ? {} : { oldestSeq }),
      previewBefore: (oldestSeq ?? 1) - 1,
    };
  }
}

const headerKeys = new Set(['id', 'seq', 'type', 'from', 'replyTo', 'handledMessageId', 'messageId', 'to', 'status', 'reason', 'ts']);
const recipientArrayKeys = new Set(['mentions', 'xSecretaryMentions']);

function eventHeader(text: string): EventHeader {
  const { id, seq, type, from, replyTo, handledMessageId, messageId, to, status, reason, ts, mentions, xSecretaryMentions } =
    jsonlFields(text, headerKeys, recipientArrayKeys);
  if (!text.trimStart().startsWith('{') || !text.trimEnd().endsWith('}') ||
      typeof id !== 'string' || !id || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
    throw invalidArgument('Invalid event JSON line');
  }
  if (type === 'message' && typeof from === 'string') {
    return { type, id, seq, from, ...(typeof replyTo === 'string' ? { replyTo } : {}),
      ...(typeof ts === 'string' ? { ts } : {}),
      ...((mentions === true || xSecretaryMentions === true) && { directed: true as const }),
      ...(typeof handledMessageId === 'string' ? { handledMessageId } : {}) };
  }
  if (typeof messageId === 'string' && messageId) {
    if (type === 'ack' && typeof from === 'string') return { type, id, seq, from, messageId };
    if (type === 'delivery' && typeof status === 'string') {
      return { type, id, seq, messageId, to: checkId(to), status, ...(typeof reason === 'string' ? { reason } : {}),
        ...(status === 'queued' && typeof ts === 'string' ? { ts } : {}) };
    }
  }
  throw invalidArgument('Invalid event JSON line');
}

async function readEvent(file: FileHandle, range: JsonlRange): Promise<GroupEvent> {
  const bytes = await readJsonlRange(file, range);
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw invalidArgument('Invalid event JSON line'); }
  return validateEvent(value);
}

type ChatIndex = {
  info: Stats;
  offset: number | undefined;
  log: ChatEventLog<IndexedEvent>;
  ids: Set<string>;
};

export class ChatEventReader {
  private cache?: ChatIndex;
  private readonly queue = new SerialQueue();

  constructor(private readonly path: string) {}

  // An exact total and delivery cursors need a cold scan. Keep only row offsets and event headers.
  private async index(file: FileHandle, info: Stats) {
    const previous = this.cache;
    const sameFile = previous?.info.dev === info.dev && previous.info.ino === info.ino;
    if (sameFile && info.size === previous.info.size && info.mtimeMs === previous.info.mtimeMs) return previous.log;
    const growing = sameFile && previous.offset !== undefined && info.size > previous.info.size;
    const start = growing ? previous.offset : 0;
    const rows: IndexedEvent[] = [];
    let nextOffset: number | undefined = info.size;
    for await (const { text, terminated, offset, length } of jsonlRows(file, info.size, start)) {
      if (terminated) {
        rows.push({ ...eventHeader(text), offset, length });
      } else {
        // Like readEvents, keep a valid final row and ignore an unfinished write until it completes.
        let value: unknown;
        try { value = JSON.parse(text); }
        catch { nextOffset = offset; continue; }
        nextOffset = undefined;
        validateEvent(value);
        rows.push({ ...eventHeader(text), offset, length });
      }
    }

    const log = growing ? previous.log : new ChatEventLog<IndexedEvent>([], 0);
    const ids = growing ? previous.ids : new Set<string>();
    for (const row of rows.reverse()) {
      if (row.seq <= (log.events.at(-1)?.seq ?? 0) || ids.has(row.id)) {
        this.cache = undefined;
        throw failedPrecondition('Events must have increasing seq and unique IDs');
      }
      ids.add(row.id);
      log.append(row);
    }
    this.cache = { info, offset: nextOffset, log, ids };
    return log;
  }

  inspect<T>(read: InspectChatEvents<T>): Promise<T> {
    return this.queue.run(async () => {
      const result = await withJsonlFile(this.path, async (file, info) =>
        ({ value: await read(await this.index(file, info), row => readEvent(file, row)) }));
      if (result) return result.value;
      this.cache = undefined;
      return read(new ChatEventLog<IndexedEvent>([], 0), async () => {
        throw failedPrecondition('Event log is unavailable');
      });
    });
  }

  pageWithQueue(input: ChatWindowInput) {
    return this.inspect(async (log, read) => {
      const { events: rows, previewBefore, ...page } = log.page(input);
      const events = await Promise.all(rows.map(read));
      const messages = new Map<string, GroupEvent>();
      const referenced = new Map<string, IndexedEvent>();
      for (const event of events) {
        if (event.type !== 'message') continue;
        messages.set(event.id, event);
        if (typeof event.replyTo !== 'string') continue;
        const earlier = log.earlierMessage(event.replyTo, previewBefore);
        if (earlier) referenced.set(earlier.id, earlier);
      }
      const previews = await Promise.all([...referenced.values()].map(async row => {
        const message = await read(row);
        messages.set(row.id, message);
        return [row.id, preview(message as Message)] as const;
      }));
      const queue = await log.queueState(async row => messages.get(row.id) ?? read(row));
      return { events, ...page, deliveredCursors: log.deliveredCursors,
        ...(previews.length ? { replyPreviews: Object.fromEntries(previews) } : {}), ...queue };
    });
  }
}
