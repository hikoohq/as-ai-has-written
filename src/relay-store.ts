import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm, type FileHandle } from 'node:fs/promises';
import { failedPrecondition, isExecutionPermissionMode, isValidHikooId, notFound } from '@hikoo-core/ai-law-contracts';
import { relayThreadPaths, workspacePaths } from '@hikoo-core/ai-scroll-spec';
import { SerialQueue, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { jsonlRows, withJsonlFile } from './jsonl.js';
import { identityKey, relayExternalClientName, type RelayEvent, type RelayEventInput, type RelayExternalSource, type RelayScope,
  type RelaySubagentRun, type RelaySubagentStatus, type RelayThreadMeta } from './relay-types.js';

const absent = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; };
const now = () => new Date().toISOString();
type Paths = ReturnType<typeof relayThreadPaths>;
type RelayPolicy = Pick<RelayThreadMeta, 'permissionMode' | 'workspaceIsolation'>;
type JournalRow = RelayEvent & { policy?: RelayPolicy };
export interface RelayThreadState {
  paths: Paths;
  meta: RelayThreadMeta;
  subagents: RelaySubagentRun[];
  omittedSubagents?: unknown[];
  unreadableSubagents?: true;
}

async function directory(path: string, create: boolean) {
  if (create) await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(path).catch(absent);
  if (!info) return false;
  if (!info.isDirectory() || await realpath(path) !== path)
    throw failedPrecondition('接力目录必须位于工作区内，且不能是符号链接。');
  return true;
}

const readJson = (file: string) => withJsonlFile(file, async handle => JSON.parse(await handle.readFile('utf8')) as unknown);

function storedExternalSource(value: unknown): RelayExternalSource | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'external-mcp') return;
  const clientName = relayExternalClientName.safeParse('clientName' in value ? value.clientName : undefined);
  return { kind: 'external-mcp', ...(clientName.success && clientName.data && { clientName: clientName.data }) };
}

async function* newestRelayEvents(handle: FileHandle, size: number, replay = false) {
  for await (const line of jsonlRows(handle, size)) {
    if (!line.terminated) continue;
    let row: JournalRow;
    try { row = JSON.parse(line.text); } catch { continue; }
    if (!Number.isSafeInteger(row?.seq) || typeof row.ts !== 'string') continue;
    if (row.type === 'user') {
      const { externalSource, policy, ...event } = row;
      const source = storedExternalSource(externalSource);
      row = { ...event, ...(source && { externalSource: source }), ...(replay && policy && { policy }) };
    }
    yield row;
  }
}

function isActiveSubagent({ status }: RelaySubagentRun) {
  return status === 'queued' || status === 'running';
}

const subagentStatuses = new Set<RelaySubagentStatus>(['queued', 'running', 'completed', 'stopped', 'failed']);
const subagentTextFields = ['displayName', 'role', 'task', 'createdAt', 'updatedAt', 'targetId', 'worktreePath', 'summary', 'error'] as const;

function historicalSubagent(item: unknown, meta: RelayThreadMeta): RelaySubagentRun | undefined {
  if (!item || typeof item !== 'object') return;
  const row = item as Partial<RelaySubagentRun>;
  if (typeof row.id !== 'string' || !row.status || !subagentStatuses.has(row.status) ||
      subagentTextFields.some(field => row[field] !== undefined && typeof row[field] !== 'string') ||
      (row.changedFiles !== undefined && (!Array.isArray(row.changedFiles) || row.changedFiles.some(file => typeof file !== 'string')))) return;
  const { id, status, identityRef: ref } = row;
  const identityRef = typeof ref?.identity === 'string' ? { identity: ref.identity } : { harness: typeof ref?.harness === 'string' ? ref.harness : '' };
  return { ...row, id, status, identityRef, workspaceId: row.workspaceId ?? meta.workspaceId, threadId: row.threadId ?? meta.id,
    role: row.role ?? id, displayName: row.displayName ?? id, task: row.task ?? '',
    mode: row.mode === 'worktree' || row.worktreeMemberId !== undefined || row.repoId !== undefined ? 'worktree' : 'readonly',
    createdAt: row.createdAt ?? meta.createdAt, updatedAt: row.updatedAt ?? row.createdAt ?? meta.updatedAt };
}

function isCompletedRelayTurn(event: RelayEventInput) {
  return event.type === 'assistant' || event.type === 'error' && event.cancelledUserSeq === undefined && event.code !== 'TURN_INTERRUPTED' ||
    (event.type === 'subagent-done' && (event.status === 'completed' || event.status === 'failed'));
}

function indexUserEvent(meta: RelayThreadMeta, event: JournalRow) {
  if (event.type === 'user') {
    if (event.queued) (meta.queuedUserSeqs ??= []).push(event.seq);
    if (event.externalSource) meta.externalSource ??= event.externalSource;
    if (isExecutionPermissionMode(event.policy?.permissionMode)) meta.permissionMode = event.policy.permissionMode;
    if (typeof event.policy?.workspaceIsolation === 'boolean') meta.workspaceIsolation = event.policy.workspaceIsolation;
  }
  if (event.type === 'error' && event.cancelledUserSeq !== undefined) {
    meta.queuedUserSeqs = meta.queuedUserSeqs?.filter(seq => seq !== event.cancelledUserSeq);
    if (!meta.queuedUserSeqs?.length) delete meta.queuedUserSeqs;
  }
}

export class RelayStore {
  private readonly queues = new Map<string, { queue: SerialQueue; waiting: number }>();
  private readonly reconciledRoots = new Map<string, Promise<RelayScope[]>>();

  withThread<T>(scope: RelayScope, task: () => Promise<T>): Promise<T> {
    const key = relayThreadPaths(scope.root, scope.threadId).dir;
    const lock = this.queues.get(key) ?? { queue: new SerialQueue(), waiting: 0 };
    this.queues.set(key, lock);
    lock.waiting++;
    return lock.queue.run(task).finally(() => { if (--lock.waiting === 0) this.queues.delete(key); });
  }

  private async base(root: string, create = false) {
    const { hikoo, relay, relayThreads } = workspacePaths(root);
    if (!await directory(hikoo, false) || !await directory(relay, create) || !await directory(relayThreads, create)) return;
    return relayThreads;
  }

  async threadIds(root: string) {
    const base = await this.base(root);
    if (!base) return [];
    return (await readdir(base, { withFileTypes: true })).filter(entry => entry.isDirectory() && isValidHikooId(entry.name)).map(entry => entry.name);
  }

  async readMeta(scope: RelayScope) {
    const paths = relayThreadPaths(scope.root, scope.threadId);
    if (!await this.base(scope.root) || !await directory(paths.dir, false)) throw notFound('接力线程不存在。');
    const raw = await readJson(paths.meta);
    const saved = raw as (RelayThreadMeta & { subagentPolicy?: unknown }) | undefined;
    if (saved?.specVersion !== '1' || saved.id !== scope.threadId || saved.workspaceId !== scope.workspaceId)
      throw notFound('接力线程不存在。');
    const { subagentPolicy: _legacyPolicy, permissionMode, externalSource, ...rest } = saved;
    const source = storedExternalSource(externalSource);
    const meta: RelayThreadMeta = {
      ...rest,
      permissionMode: isExecutionPermissionMode(permissionMode) ? permissionMode : 'full-access',
      ...(source && { externalSource: source }),
    };
    return { paths, meta };
  }

  async load(scope: RelayScope, { repairMeta = false } = {}): Promise<RelayThreadState> {
    const { paths, meta } = await this.readMeta(scope);
    const ledger = await readJson(paths.subagents).catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const savedSeq = meta.lastSeq, savedCheckpoint = meta.checkpoint, legacy = meta.lastCompletedSeq === undefined;
    if (meta.lastCompletedSeq === 0) delete meta.lastCompletedSeq;
    await withJsonlFile(paths.events, async (handle, { size }) => {
      let readCompletion = false;
      const unapplied: JournalRow[] = [];
      for await (const event of newestRelayEvents(handle, size, true)) {
        meta.lastSeq = Math.max(meta.lastSeq, event.seq);
        if (event.seq <= savedSeq && (!legacy || readCompletion)) break;
        if (event.seq > savedSeq) unapplied.push(event);
        if (event.type === 'handoff' && typeof event.summary === 'string' && event.summary.trim()) {
          const throughSeq = event.throughSeq ?? event.seq;
          if (Number.isSafeInteger(throughSeq) && throughSeq <= event.seq && throughSeq > (meta.checkpoint?.throughSeq ?? 0)) {
            meta.checkpoint = { throughSeq, summary: event.summary, source: event.source ?? 'handoff', createdAt: event.ts };
          }
        }
        if (!readCompletion && event.seq > 0 && isCompletedRelayTurn(event)) {
          meta.lastCompletedSeq = event.seq;
          meta.lastCompletedAt = event.ts;
          readCompletion = true;
        }
      }
      for (const event of unapplied.reverse()) {
        indexUserEvent(meta, event);
        meta.updatedAt = event.ts;
      }
    });
    const items = Array.isArray(ledger) ? ledger : (ledger as { items?: unknown } | null | undefined)?.items;
    const state: RelayThreadState = { paths, meta, subagents: [], ...(ledger !== undefined && !Array.isArray(items) && { unreadableSubagents: true }) };
    for (const row of Array.isArray(items) ? items : []) {
      const run = historicalSubagent(row, meta);
      if (run) state.subagents.push(run);
      else (state.omittedSubagents ??= []).push(row);
    }
    if (repairMeta && (meta.lastSeq > savedSeq || meta.checkpoint !== savedCheckpoint || (legacy && meta.lastSeq > 0))) {
      await this.saveMeta(state).catch(() => undefined);
    }
    return state;
  }

  async create(scope: RelayScope, meta: RelayThreadMeta, seed?: string) {
    const paths = relayThreadPaths(scope.root, scope.threadId);
    if (!await this.base(scope.root, true)) throw failedPrecondition('工作区尚未初始化。');
    await mkdir(paths.dir, { mode: 0o700 });
    const state = { paths, meta, subagents: [] };
    try {
      if (seed) await this.append(state, { type: 'handoff', note: seed, toIdentityRef: meta.currentIdentityRef });
      else await this.saveMeta(state);
      return meta;
    } catch (error) {
      await rm(paths.dir, { recursive: true, force: true });
      throw error;
    }
  }

  async events({ events }: Paths, limit = Infinity): Promise<RelayEvent[]> {
    return (await this.readEvents(events, limit)).events;
  }

  userAnchoredEvents({ events }: Paths, limit: number) {
    return this.readEvents(events, limit, true);
  }

  private async readEvents(file: string, limit: number, seekUser = false): Promise<{ events: RelayEvent[]; latestUserSeq?: number }> {
    return await withJsonlFile(file, async (handle, info) => {
      const rows: RelayEvent[] = [];
      let latestUserSeq: number | undefined;
      for await (const row of newestRelayEvents(handle, info.size)) {
        if (rows.length < limit) rows.push(row);
        if (row.type === 'user' && row.seq > 0) latestUserSeq ??= row.seq;
        if (rows.length === limit && (!seekUser || latestUserSeq !== undefined)) break;
      }
      return { events: rows.reverse(), latestUserSeq };
    }) ?? { events: [] };
  }

  async eventAt({ events }: Paths, seq: number) {
    return withJsonlFile(events, async (handle, info) => {
      for await (const row of newestRelayEvents(handle, info.size)) {
        if (row.seq === seq) return row;
        if (row.seq < seq) break;
      }
    });
  }

  async queuedEvents({ events }: Paths, seqs: readonly number[] = []) {
    const pending = new Set(seqs);
    const rows = new Map<number, Extract<RelayEvent, { type: 'user' }>>();
    if (pending.size) await withJsonlFile(events, async (handle, info) => {
      for await (const row of newestRelayEvents(handle, info.size)) {
        if (pending.delete(row.seq) && row.type === 'user') rows.set(row.seq, row);
        if (!pending.size) break;
      }
    });
    return seqs.flatMap(seq => rows.get(seq) ?? []);
  }

  saveMeta({ paths, meta }: RelayThreadState) {
    // Zero marks an inspected history with no completion, on disk only.
    return writeJsonAtomic(paths.meta, { ...meta, lastCompletedSeq: meta.lastCompletedSeq ?? 0 }, { mode: 0o600 });
  }
  saveSubagents(state: RelayThreadState) {
    return writeJsonAtomic(state.paths.subagents, { specVersion: '1', items: [...state.subagents, ...state.omittedSubagents ?? []] }, { mode: 0o600 });
  }

  async append(state: RelayThreadState, event: RelayEventInput, ts = now(),
    { signal, policy }: { signal?: AbortSignal; policy?: RelayPolicy } = {}) {
    const row = { ...event, seq: state.meta.lastSeq + 1, ts };
    const journalRow = policy ? { ...row, policy } : row;
    const file = await open(state.paths.events, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw failedPrecondition('接力日志必须是普通文件。');
      const tail = Buffer.alloc(1);
      if (info.size) await file.read(tail, 0, 1, info.size - 1);
      // Separate a torn final row before appending a new event.
      signal?.throwIfAborted();
      await file.appendFile((info.size && tail[0] !== 10 ? '\n' : '') + JSON.stringify(journalRow) + '\n');
    } finally { await file.close().catch(() => undefined); }
    state.meta.lastSeq = row.seq;
    state.meta.updatedAt = row.ts;
    indexUserEvent(state.meta, journalRow);
    if (isCompletedRelayTurn(row)) {
      state.meta.lastCompletedSeq = row.seq;
      state.meta.lastCompletedAt = row.ts;
    }
    // Queued submissions, their policy, and cancellations are committed by the journal append.
    const saved = this.saveMeta(state);
    await (row.type === 'user' && row.queued || row.type === 'error' && row.cancelledUserSeq !== undefined
      ? saved.catch(() => undefined) : saved);
    return row;
  }

  hasWorktree(path: string) { return directory(path, false); }

  remove(state: RelayThreadState) { return rm(state.paths.dir, { recursive: true }); }

  reconcileOrphans(root: string, workspaceId: string) {
    let reconcile = this.reconciledRoots.get(root);
    if (!reconcile) {
      reconcile = this.reconcile(root, workspaceId).catch(error => { this.reconciledRoots.delete(root); throw error; });
      this.reconciledRoots.set(root, reconcile);
    }
    return reconcile;
  }

  private async reconcile(root: string, workspaceId: string) {
    const recovered: RelayScope[] = [];
    for (const threadId of await this.threadIds(root)) {
      const scope = { root, workspaceId, threadId };
      await this.withThread(scope, async () => {
        const state = await this.load(scope, { repairMeta: true }).catch(error => {
          if (error?.code !== 'NOT_FOUND' && !(error instanceof SyntaxError)) throw error;
        });
        if (!state) return;
        const { meta, subagents } = state;
        const interrupted = meta.status === 'active' || Boolean(meta.activeTurnId);
        if (interrupted) {
          // A crash can leave the last native delivery unconfirmed.
          if (meta.currentIdentityRef) delete meta.participantSessions[identityKey(meta.currentIdentityRef)];
          if (meta.status !== 'archived') meta.status = 'idle';
          delete meta.activeTurnId;
          meta.updatedAt = now();
          await this.saveMeta(state);
        }
        const orphans = subagents.filter(isActiveSubagent);
        if (orphans.length) {
          const ts = now();
          for (const run of orphans) Object.assign(run, { status: 'stopped', updatedAt: ts, finishedAt: ts });
          await this.saveSubagents(state);
        }
        if (interrupted || meta.queuedUserSeqs?.length || orphans.length) recovered.push(scope);
      });
    }
    return recovered;
  }
}
