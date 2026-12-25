import { invalidArgument, notFound } from '@hikoo-core/ai-law-contracts';
import type { SecretaryToolInput } from './contract.js';
import { hasGroupSecretary } from './store.js';
import type { Members, SessionSummary } from './members.js';
import { readProgress } from './progress.js';
import type { SecretaryConfig, SecretaryDispatchSource, SecretaryItemStore, SecretaryMessage, SecretaryPreviousSession } from './secretary-store.js';

type ChatRange = Pick<SecretaryPreviousSession, 'afterSeq' | 'throughSeq'>;

function clipBytes(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text;
  let bytes = 0, end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > limit - 3) break;
    end += character.length;
  }
  return text.slice(0, end) + '…';
}

export const dispatchSpeaker = ({ secretaryName }: SecretaryDispatchSource) => `秘书长「${secretaryName}」交办`;

function speaker(row: SecretaryMessage) {
  if (row.dispatchSource) return dispatchSpeaker(row.dispatchSource);
  return row.groupReply?.fromName ?? (row.role === 'user' ? '用户' : '秘书');
}

export async function recentHandoffChat(item: SecretaryItemStore, range: ChatRange, excludeIds?: ReadonlySet<string>) {
  return await item.withChatRows(range, async rows => {
    const turns: string[][] = [], groupReplies: string[] = [];
    const replies = new Map<string, string>();
    let legacyReply: string | undefined;
    const line = (row: SecretaryMessage) => clipBytes(speaker(row) + '：' + row.text, 340);
    for await (const row of rows) {
      if (excludeIds?.has(row.id)) continue;
      if (row.role === 'secretary' && (row.kind === undefined || row.kind === 'chat')) {
        if (row.replyToMessageId) replies.set(row.replyToMessageId, line(row));
        else legacyReply ??= line(row);
        continue;
      }
      if (row.role === 'user' && (row.kind === undefined || row.kind === 'chat')) {
        const reply = replies.get(row.id) ?? legacyReply;
        turns.push(reply ? [line(row), reply] : [line(row)]);
        legacyReply = undefined;
        if (turns.length === 10) break;
      } else if (row.kind === 'group-reply' || row.kind === 'patrol' || row.kind === 'escalation' ||
          row.kind === 'recovery' || row.kind === 'team-plan') {
        if (row.kind === 'group-reply' && groupReplies.length < 10) groupReplies.push(line(row));
        legacyReply = undefined;
      }
      replies.delete(row.id);
    }
    return { chat: turns.reverse().flat(), groupReplies: groupReplies.reverse() };
  }) ?? { chat: [], groupReplies: [] };
}

export function secretaryHandoffPrompt(summary: string, chat: readonly string[], groups?: readonly string[]) {
  return '[Hikoo 私聊交接] 以下是前代上下文。吸收背景后等待用户下一条消息。'
    + '\n\n## 结构化摘要\n' + clipBytes(summary, 3_400)
    + '\n\n## 最近对话原文\n' + (chat.join('\n') || '无近期原文。')
    + (groups ? '\n\n## 在管项目组实时快照\n' + (clipBytes(groups.join('\n'), 1_750) || '无在管项目组。') : '');
}

export function secretaryColdStartContext(recent: readonly string[], groups: readonly string[], previousRecordId?: string) {
  return '# 近期对话续接（系统冷启动自动注入）\n\n当前会话因配置变更或原会话无法恢复而重建，请承接以下近期对话。'
    + '\n\n## 最近对话原文\n' + recent.join('\n')
    + (groups.length ? '\n\n## 在管项目组实时快照\n' + clipBytes(groups.join('\n'), 1_750) : '')
    + (previousRecordId ? `\n\n如需回看更早对话记录，可调用 read_previous_context（前任记录 recordId=${previousRecordId}）或 search_previous_context。` : '');
}

export async function managedGroupsSnapshot(members: Members, secretaryId: string) {
  const { projects: allProjects } = await members.store.list();
  const projects = allProjects.filter(({ group }) => hasGroupSecretary(group, secretaryId));
  if (!projects.length) return [];
  const versions = members.captureVersions();
  const [summaries, progress] = await Promise.all([
    members.call<SessionSummary[]>('harness.listSessions').catch(() => undefined)
      .then(sessions => members.summarizeGroups(allProjects, sessions, versions)),
    Promise.all(projects.map(project => readProgress(project.root))),
  ]);
  return projects.map(({ workspaceId, group }, index) => {
    const { runningCount, onlineCount, errorCount } = summaries.get(workspaceId)!;
    const current = progress[index].progress;
    const title = current?.steps.find(step => step.status === 'blocked')?.title ?? current?.title;
    return '- ' + group.name + ' [' + (group.lifecycle ?? 'active') + ']'
      + ' 在跑 ' + runningCount + '，异常 ' + errorCount + '，待命 ' + (onlineCount - runningCount)
      + (title ? ' · ' + title : '');
  });
}

function ownedRecord(records: readonly SecretaryPreviousSession[], recordId?: string) {
  const record = records.find(row => row.recordId === recordId);
  if (!record) throw notFound('Previous session record not found for this secretary.');
  return record;
}

const historyPageBytes = 64 * 1024;
const cursorError = () => invalidArgument('The history cursor does not belong to this record.');
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
// Host MCP sends the JSON result as a text field in its own JSON response.
const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(value))) - 2;
const emptyTextBytes = encodedBytes('');

function tailStart(text: string, end: number, bytes: number) {
  let start = end;
  while (start > 0) {
    const width = isLowSurrogate(text.charCodeAt(start - 1)) && isHighSurrogate(text.charCodeAt(start - 2)) ? 2 : 1;
    bytes -= encodedBytes(text.slice(start - width, start)) - emptyTextBytes;
    if (bytes < 0) break;
    start -= width;
  }
  return start;
}

export async function readPreviousContext(item: SecretaryItemStore, config: SecretaryConfig,
  { recordId, limit, beforeId }: SecretaryToolInput<'read_previous_context'>) {
  const record = ownedRecord(config.previousSessions ?? [], recordId ?? config.previousRecordId);
  const metadata = { recordId: record.recordId, previousRecordId: record.previousRecordId, source: 'chat.jsonl' as const };
  type Message = Pick<SecretaryMessage, 'id' | 'role' | 'text' | 'dispatchSource'> & { createdAt: string };
  const partial = beforeId?.match(/^([^@]+)@([1-9]\d*)$/u);
  const cursorId = partial?.[1] ?? beforeId, offset = partial ? Number(partial[2]) : undefined;
  const page = await item.withConversation(record, async rows => {
    const messages: Message[] = [];
    // Leave room for the cursor and the enclosing MCP response.
    let remaining = historyPageBytes - encodedBytes(metadata) - 512;
    let cursorFound = beforeId === undefined;
    let oldestId: string | undefined;
    const result = (truncated: boolean) => ({ messages: messages.reverse(), truncated, oldestId });
    for await (const row of rows) {
      let end = row.text.length;
      if (!cursorFound) {
        if (row.id !== cursorId) continue;
        cursorFound = true;
        if (offset === undefined) continue;
        if (!Number.isSafeInteger(offset) || offset >= end ||
            (isLowSurrogate(row.text.charCodeAt(offset)) && isHighSurrogate(row.text.charCodeAt(offset - 1)))) throw cursorError();
        end = offset;
      }
      if (messages.length === limit) return result(true);
      const { dispatchSource } = row;
      const message = { id: row.id, role: row.role, createdAt: row.ts, text: '', ...(dispatchSource && { dispatchSource }) };
      const start = tailStart(row.text, end, remaining - encodedBytes(message) - 1);
      if (start && messages.length) return result(true);
      message.text = row.text.slice(start, end);
      messages.push(message);
      oldestId = start ? row.id + '@' + start : row.id;
      if (start) return result(true);
      remaining -= encodedBytes(message) + 1;
    }
    if (!cursorFound) throw cursorError();
    return result(false);
  });
  if (!page && beforeId !== undefined) throw cursorError();
  return { ...metadata, ...page ?? { messages: [], truncated: false } };
}

export async function searchPreviousContext(item: SecretaryItemStore, config: SecretaryConfig,
  { recordId, query, limit }: SecretaryToolInput<'search_previous_context'>) {
  const history = config.previousSessions ?? [];
  const records = recordId === undefined ? history.slice().reverse() : [ownedRecord(history, recordId)];
  if (!records.length) return { matches: [] };
  const term = query.toLowerCase();
  return await item.withConversation({ afterSeq: records.at(-1)!.afterSeq, throughSeq: records[0].throughSeq }, async rows => {
    const matches = [];
    let index = 0;
    for await (const row of rows) {
      while (row.seq <= records[index].afterSeq) index++;
      const record = records[index];
      if (row.seq > record.throughSeq) continue;
      const offset = row.text.toLowerCase().indexOf(term);
      if (offset === -1) continue;
      const snippet = row.text.slice(Math.max(0, offset - 80), offset + query.length + 80);
      const { dispatchSource } = row;
      matches.push({ recordId: record.recordId, messageId: row.id, role: row.role, createdAt: row.ts, snippet,
        ...(dispatchSource && { dispatchSource }) });
      if (matches.length === limit) break;
    }
    return { matches };
  }) ?? { matches: [] };
}
