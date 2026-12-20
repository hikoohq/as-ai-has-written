import { failedPrecondition, invalidArgument, isVortexError, notFound, type PluginHostBridge,
  type SessionRecordSummary, type SessionsHistoryResult, type SessionsListRecordsResult } from '@hikoo-core/ai-law-contracts';
import { parseSessionRoute, readCatalog, readUserTagsFile, resolveIdentity,
  resolveResourceUserTags, resolveSessionRoute } from '@hikoo-core/ai-scroll-spec';
import { join, resolve } from 'node:path';
import { nonEmptyStringSchema, readJsonFile, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import type { LiveTurnTracker } from './live-turns.js';
import { isOnline, type Members } from './members.js';
import { memberDisplayName, memberRef } from './rules.js';
import type { GroupStore } from './store.js';

export const memberContextInputSchema = z.object({
  workspaceId: hikooIdSchema, memberId: hikooIdSchema, recordId: nonEmptyStringSchema.optional(),
  limit: z.number().int().min(1).max(100).default(40), beforeId: nonEmptyStringSchema.optional(),
  viewMode: z.enum(['auto', 'live', 'history']).optional(),
});
type MemberContextInput = z.output<typeof memberContextInputSchema>;
type MemberContextSelector = {
  workspaceId: string; memberId?: string; recordId?: string; limit?: number; beforeId?: string; preferOffline?: boolean;
};
type WorkspaceRecord = SessionRecordSummary & { recordId: string; memberId: string };
type ContextMeta = { tags: string[]; note?: string; updatedAt: string };
type ContextHistory = SessionsHistoryResult & { echoKey: string; meta?: ContextMeta };

function historyNote(error: unknown, live: boolean) {
  if (!isVortexError(error)) return;
  const detailCode = typeof error.details?.code === 'string' ? error.details.code : undefined;
  switch (detailCode) {
    case 'RECORD_NOT_FOUND':
      return live ? '当前会话首轮尚未落盘，实时过程将同步显示。' : '该成员尚未产生会话历史记录。';
    case 'LOCATION_REMOVED':
      return '该成员原始会话目录已不存在或已移动，暂无法回看离线历史。';
    case 'HARNESS_UNCONFIRMED':
      return '该成员绑定的 Harness 尚未确认可用，请先检查工具登记后重试。';
  }
  if (error.code === 'FAILED_PRECONDITION' && detailCode === undefined && typeof error.details?.harnessId === 'string') return '该成员绑定的 Harness 尚未确认可用，请先检查工具登记后重试。';
  if (error.code === 'NOT_SUPPORTED') return '当前适配器暂不支持离线历史回看，启动成员后可查看实时上下文。';
  if (error.code === 'NOT_FOUND' && error.details === undefined) return '未找到该成员对应的已登记 Harness 安装，暂无法读取历史。';
}

async function memberHistory(
  host: PluginHostBridge, { workspaceId, memberId, recordId, limit, beforeId }: MemberContextInput, live: boolean,
  preferOffline: boolean, home: string,
): Promise<SessionsHistoryResult & { historyNote?: string; fallbackMeta?: ContextMeta }> {
  const params = { workspaceId, memberId, ...(recordId === undefined ? {} : { recordId }), limit, ...(beforeId ? { beforeId } : {}) };
  try {
    if (!preferOffline) return await host.callCapability<SessionsHistoryResult>('harness.runtime', 'sessions.history', params);
    const selector = { ...params, preferOffline };
    return await callEchoes<SessionsHistoryResult & { fallbackMeta?: ContextMeta }>(host, 'echoes.readMemberContext', selector, async () => {
      const history = await readCoreMemberContext(host, selector, home);
      return { ...history, fallbackMeta: history.meta };
    });
  } catch (error) {
    const note = historyNote(error, live);
    if (!note) throw error;
    return { messages: [], truncated: false, source: live ? 'live' : 'offline', nodeId: 'local', historyNote: note };
  }
}

export async function readMemberContextView(
  { store, members, liveTurns }: { store: GroupStore; members: Members; liveTurns: LiveTurnTracker },
  input: MemberContextInput,
) {
  const { workspaceId, memberId, recordId, beforeId, viewMode = 'auto' } = input;
  const project = await store.project(workspaceId);
  const member = project.group.members.find(m => m.id === memberId);
  if (!member) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
  const [{ current, records }, { session, status }, catalog, adapters] = await Promise.all([
    members.ownedRecords(project.root, memberId), members.liveStatus(workspaceId, memberId, undefined, project.root),
    readCatalog(store.home, ['identity', 'harness', 'gateway']), members.adapters(),
  ]);
  const activeRecordId = session?.recordId, currentId = activeRecordId ?? current;
  if (recordId !== undefined && recordId !== activeRecordId && !records.some(record => record.id === recordId)) {
    throw notFound('Session record not found for this member.', { code: 'RECORD_NOT_FOUND' });
  }
  const isLatest = recordId === undefined || recordId === currentId;
  const live = isLatest ? session : undefined;
  const ownedCurrent = current && records.some(record => record.id === current) ? current : undefined;
  const selectedRecordId = recordId ?? activeRecordId ?? ownedCurrent;
  const selected = records.find(record => record.id === selectedRecordId);
  const { identity, harness } = resolveIdentity(catalog.resources, memberRef(member));
  const viewRecord = recordId || live ? selected : undefined;
  const savedRoute = (viewRecord?.['x-vortex'] as { route?: unknown } | undefined)?.route;
  const route = (savedRoute === undefined ? null : parseSessionRoute(savedRoute)) ?? resolveSessionRoute(identity);
  const targetId = live?.targetId ?? viewRecord?.targetId ?? harness?.targetId;
  const adapter = adapters.find(adapter => adapter.targetId === targetId);
  const capabilities = adapter?.capabilities;
  const origin = route.mode === 'native' && adapter?.kind === 'desktop' ? 'desktop' as const : 'client' as const;
  const activeViewMode = viewMode === 'auto' ? (origin === 'desktop' || !isLatest ? 'history' : 'live') : viewMode;
  const preferOffline = activeViewMode === 'history';
  const queuedMessages = isLatest && !beforeId ? await members.queuedMessagesFor(workspaceId, memberId, live) : [];
  const history = selectedRecordId === undefined && current
    ? { messages: [], truncated: false, source: 'offline' as const, nodeId: 'local', historyNote: '该成员尚未产生会话历史记录。' }
    : await memberHistory(store.host, { ...input, recordId: selectedRecordId }, !!live && !preferOffline, preferOffline, store.home);
  const { source, nodeId, messages, truncated, oldestId, historyNote, fallbackMeta } = history;
  const generations = records.reverse().map(record => ({ id: record.id, createdAt: record.createdAt, isCurrent: record.id === currentId }));
  if (activeRecordId && !generations.some(record => record.isCurrent)) {
    generations.unshift({ id: activeRecordId, createdAt: '', isCurrent: true });
  }
  const directFailures = isLatest ? members.directFailuresFor(workspaceId, memberId) : [];
  const metrics = isLatest ? members.metricsFor(workspaceId, memberId, {
    online: isOnline(status.state), disabled: member.disabled === true, liveMetrics: live?.status.metrics,
    sessionId: live?.id,
  }) : undefined;
  const tui = isLatest ? members.tuiStatus(workspaceId, memberId) : undefined;
  const cwd = resolve(project.root, member.cwd ?? '.');
  const nativeCommands = isLatest && !beforeId ? await members.privateCommands.snapshot(targetId,
    cwd, live?.status, route.mode === 'native', adapters).catch(() => undefined) : undefined;
  return {
    ...(metrics ? { metrics } : {}),
    ...(tui && { tui }), ...(nativeCommands && { nativeCommands }),
    workspaceId, memberId, memberName: memberDisplayName(member), ...(member.disabled === true ? { disabled: true } : {}),
    cwd, workspaceRoot: project.root, sandboxEnabled: project.sandboxEnabled !== false, memoryMode: member.memoryMode ?? 'continuous',
    ...(targetId ? { targetId } : {}), state: status.state, ...(status.reason ? { reason: status.reason } : {}),
    ...(live ? { sessionId: live.id } : {}), ...(selectedRecordId ? { recordId: selectedRecordId } : {}),
    origin, activeViewMode, source, nodeId: nodeId || 'local',
    capabilities: { steer: capabilities?.steer === true, history: capabilities?.history === true, interrupt: capabilities?.interrupt === true },
    records: generations,
    messages, truncated, ...(oldestId ? { oldestId } : {}),
    ...(fallbackMeta ? { meta: fallbackMeta } : {}),
    ...(directFailures.length ? { directFailures } : {}),
    ...(queuedMessages.length ? { queuedMessages } : {}),
    ...(activeViewMode === 'live' && isLatest && !beforeId ? liveTurns.snapshot(live?.id) : {}), ...(historyNote ? { historyNote } : {}),
  };
}

const archiveCapability = 'sessions.archive';
const echoesPlugin = 'hikoo.echoes-of-ai';
const echoesUnavailable = (method: string) => failedPrecondition(
  method === 'echoes.list' || method === 'echoes.historian.collectSources'
    ? '需要会话档案应用（请启用或升级「AI 的回响」插件）以使用历史会话提炼。'
    : '未安装或未启用「AI的回响（hikoo.echoes-of-ai）」插件，暂时无法读取或检索成员上下文。',
  { code: 'ECHOES_UNAVAILABLE' },
);

export async function callEchoes<T>(host: PluginHostBridge, method: string, params: Record<string, unknown>, fallback?: () => Promise<T>) {
  const provider = host.listCapabilityProviders(archiveCapability).find(p => p.pluginId === echoesPlugin);
  const unavailable = () => {
    if (fallback) return fallback();
    throw echoesUnavailable(method);
  };
  if (!provider || provider.capability.methods?.includes(method) === false) return unavailable();
  try {
    return await host.callCapability<T>(archiveCapability, method, params, { pluginId: echoesPlugin });
  } catch (error) {
    if (isVortexError(error) && error.code === 'NOT_FOUND' && error.details?.code === undefined &&
      (error.details?.capability === archiveCapability || error.details?.pluginId === echoesPlugin)) {
      return unavailable();
    }
    throw error;
  }
}

async function workspaceRecords(host: PluginHostBridge, workspaceId: string, limit?: number) {
  const { items, warnings } = await host.callCapability<SessionsListRecordsResult>('harness.runtime', 'sessions.listRecords',
    { workspaceId, includeNative: false, ...(limit === undefined ? {} : { limit }) });
  return {
    items: items.filter((item): item is WorkspaceRecord => item.sourceKind === 'workspace' && item.workspaceId === workspaceId
      && Boolean(item.recordId && item.memberId)),
    warnings,
  };
}

const contextNotesSchema = z.object({
  specVersion: z.string().regex(/^1(?:\.\d+){0,2}$/),
  entries: z.record(z.string(), z.object({ note: z.string().optional(), updatedAt: z.string().optional() })).default({}),
});

async function contextMetadata(home?: string) {
  if (!home) return () => undefined;
  const optionalDocument = (error: unknown) => {
    if (!(error instanceof SyntaxError) && !(isVortexError(error) && error.code === 'INVALID_ARGUMENT')) throw error;
  };
  const [tags, rawNotes] = await Promise.all([
    readUserTagsFile(home).catch(optionalDocument),
    readJsonFile<unknown>(join(home, 'echoes', 'meta.json')).catch(optionalDocument),
  ]);
  const notes = contextNotesSchema.safeParse(rawNotes).data;
  return (echoKey: string): ContextMeta | undefined => {
    const entry = notes?.entries[echoKey];
    const note = entry?.note?.trim();
    const resolvedTags = tags ? resolveResourceUserTags(tags, 'session', echoKey) : [];
    if (note || resolvedTags.length) return { tags: resolvedTags, ...(note ? { note } : {}), updatedAt: entry?.updatedAt ?? '' };
  };
}

async function readCoreMemberContext(
  host: PluginHostBridge, { workspaceId, memberId, recordId, ...paging }: MemberContextSelector, home?: string,
): Promise<ContextHistory> {
  if (recordId) {
    const { items } = await workspaceRecords(host, workspaceId);
    const record = items.find(item => item.recordId === recordId && (!memberId || item.memberId === memberId));
    if (!record) throw notFound('Session record not found for this member.', { code: 'RECORD_NOT_FOUND', workspaceId, recordId });
    memberId = record.memberId;
  }
  const echoKey = 'rec:' + (recordId ?? workspaceId + ':' + memberId);
  const [history, metadata] = await Promise.all([
    host.callCapability<SessionsHistoryResult>('harness.runtime', 'sessions.history',
      { workspaceId, memberId, ...(recordId ? { recordId } : {}), ...paging }),
    contextMetadata(home),
  ]);
  const meta = metadata(echoKey);
  return { ...history, echoKey, ...(meta ? { meta } : {}) };
}

export function callEchoesReadMemberContext(
  host: PluginHostBridge, { workspaceId, memberId, recordId, limit, beforeId, preferOffline }: MemberContextSelector, home?: string,
) {
  if (!memberId && !recordId) throw invalidArgument('Provide memberId or recordId.');
  const params = {
    workspaceId, ...(memberId ? { memberId } : {}), ...(recordId ? { recordId } : {}),
    limit: limit ?? 20, ...(beforeId ? { beforeId } : {}), ...(preferOffline ? { preferOffline } : {}),
  };
  return callEchoes<ContextHistory>(host, 'echoes.readMemberContext', params, () => readCoreMemberContext(host, params, home));
}

export function callEchoesSearchWorkspace(host: PluginHostBridge, { workspaceId, query, memberId, limit = 20 }: {
  workspaceId: string; query: string; memberId?: string; limit?: number;
}, home?: string) {
  return callEchoes<unknown>(host, 'echoes.searchWorkspace', { workspaceId, query, ...(memberId ? { memberId } : {}), limit },
    () => searchCoreMemberContext(host, workspaceId, query, memberId, limit, home));
}

async function searchCoreMemberContext(host: PluginHostBridge, workspaceId: string, query: string, memberId: string | undefined, limit: number, home?: string) {
  const { items, warnings } = await workspaceRecords(host, workspaceId, 200);
  const metadata = await contextMetadata(home);
  const needle = query.trim().toLowerCase();
  const containsQuery = (text?: string) => text?.toLowerCase().includes(needle) === true;
  const scanWarnings = [...warnings];
  const hits = [];
  for (const record of items.filter(item => !memberId || item.memberId === memberId).slice(0, 50)) {
    const echoKey = 'rec:' + record.recordId;
    const meta = metadata(echoKey);
    const tags = meta?.tags ?? [];
    const fields = [
      ['title', record.title], ...tags.map(tag => ['tag', tag] as const), ['note', meta?.note],
    ] as const;
    let match: readonly ['title' | 'tag' | 'note' | 'content', string | undefined] | undefined = fields.find(([, text]) => containsQuery(text));
    if (!match) {
      try {
        const { messages } = await host.callCapability<SessionsHistoryResult>('harness.runtime', 'sessions.history',
          { workspaceId, memberId: record.memberId, recordId: record.recordId, limit: 40 });
        const part = messages.flatMap(message => message.parts).find(part => part.type === 'text' && containsQuery(part.text));
        if (part?.type === 'text') match = ['content', part.text];
      } catch (error) {
        scanWarnings.push({ code: isVortexError(error) ? error.code : 'UNAVAILABLE',
          message: `未能读取会话 ${record.recordId} 的正文。`, targetId: record.targetId });
      }
    }
    if (!match?.[1]) continue;
    const [matchField, text] = match;
    const start = Math.max(0, text.toLowerCase().indexOf(needle) - 40);
    const { recordId, predecessorRecordId, targetId, title, createdAt, updatedAt } = record;
    hits.push({ echoKey, sourceKind: 'workspace', workspaceId, memberId: record.memberId, recordId, predecessorRecordId,
      targetId, title, tags, createdAt, updatedAt, matchField, snippet: text.slice(start, start + 180) });
    if (hits.length === limit) break;
  }
  return {
    hits, degraded: true, searchMode: 'fallback-scan',
    warnings: [{ code: 'ECHOES_UNAVAILABLE', message: '未启用会话档案应用（AI的回响），当前检索已降级为核心会话记录简单文本匹配，仅覆盖当前工作区近期记录。' },
      ...scanWarnings],
  };
}
