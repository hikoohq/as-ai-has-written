import { conflict, failedPrecondition, type CoreIdentityRef, type HarnessCapabilities, type IdentitiesListResult,
  type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readExternalMcpEnabled, readGroup } from '@hikoo-core/ai-scroll-spec';
import type { z } from '@hikoo-core/ai-tide-core';
import type { PluginEventBus } from '@hikoo-core/ai-tide-core/plugin';
import { EXTERNAL_MCP_TOOLS, parseExternalMcpTool, type ExternalToolInput, type externalMcpInputs } from './contract.js';
import type { AskUserCoordinator } from './ask-user.js';
import type { ListPrefsStore } from './list-prefs.js';
import type { Members } from './members.js';
import { bucketedTargetsFromAdapters, scopedQuota, type GatewayQuota } from './quota.js';
import type { RelayService } from './relay-runner.js';
import { relayHasActiveWork, type RelayEvent, type RelayExternalSource, type RelayThreadMeta, type RelayThreadRef } from './relay-types.js';
import { workspaceBoundToGroup, type GroupStore } from './store.js';

export const externalMcpCaller = (caller: RpcCallContext | undefined) =>
  caller?.callerKind === 'cli' || caller?.callerKind === 'host';

type ExternalMcpCall = z.output<typeof externalMcpInputs.call>;
type PendingCall = { cliConnectionId?: string; controller: AbortController };
type ExternalTaskStatus = 'active' | 'idle' | 'archived' | 'waiting_approval';
type ListedHarness = {
  id: string; name: string; targetId: string; available: boolean; granted?: boolean;
  defaultModel?: string; defaultReasoningEffort?: string; capabilities?: HarnessCapabilities;
};

const relayKey = ({ workspaceId, threadId }: RelayThreadRef) => `relay:${workspaceId}:${threadId}` as const;
const currentIdentity = (ref?: CoreIdentityRef) => ref?.identity ? { id: ref.identity, kind: 'identity' as const }
  : ref?.harness ? { id: ref.harness, kind: 'harness' as const } : null;
const requestKey = (caller: RpcCallContext, requestId: string) => JSON.stringify([
  caller.callerKind, caller.callerId, caller.connectionId ?? caller.terminalPeer?.connectionId, requestId,
]);

function preview(text?: string) {
  if (!text) return;
  const limit = 160;
  const chars = Array.from(text.slice(0, limit * 2 + 1));
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text;
}

function summarizeEvent(event: RelayEvent) {
  const base = { seq: event.seq, ts: event.ts, type: event.type };
  switch (event.type) {
    case 'user':
      return { ...base, messageId: event.messageId, targetIdentityRef: event.targetIdentityRef, preview: preview(event.text) };
    case 'assistant':
      return { ...base, identityRef: event.identityRef, displayName: event.displayName, anchorSeq: event.anchorSeq, preview: preview(event.text) };
    case 'handoff':
      return { ...base, fromIdentityRef: event.fromIdentityRef, toIdentityRef: event.toIdentityRef,
        syncMode: event.syncMode, anchorSeq: event.anchorSeq, preview: preview(event.summary ?? event.note) };
    case 'subagent-start':
    case 'subagent-done':
      return { ...base, identityRef: event.identityRef, displayName: event.displayName, status: event.status,
        subagentId: event.subagentId, preview: preview(event.summary ?? event.error) };
    case 'error':
      return { ...base, identityRef: event.identityRef, code: event.code, cancelledUserSeq: event.cancelledUserSeq,
        preview: preview(event.message) };
  }
}

export function externalTaskStatus(meta: Pick<RelayThreadMeta, 'status' | 'activeTurnId' | 'queuedUserSeqs'>,
  waitingApproval: boolean, archived = false): ExternalTaskStatus {
  if (archived || meta.status === 'archived') return 'archived';
  if (waitingApproval) return 'waiting_approval';
  return relayHasActiveWork(meta) ? 'active' : 'idle';
}

export class ExternalMcpService {
  private readonly pending = new Map<string, PendingCall>();
  private readonly offDisconnect: () => void;

  constructor(private readonly store: GroupStore, private readonly listPrefs: ListPrefsStore, private readonly members: Members,
    private readonly quota: GatewayQuota, private readonly relay: RelayService, private readonly askUser: AskUserCoordinator,
    private readonly events: PluginEventBus) {
    this.offDisconnect = events.onTopic('throne.cli.disconnected', payload => {
      const { connectionId } = (payload ?? {}) as { connectionId?: unknown };
      if (typeof connectionId !== 'string') return;
      for (const call of this.pending.values()) {
        if (call.cliConnectionId === connectionId) call.controller.abort(conflict('外部 MCP 连接已断开。'));
      }
    });
  }

  private async requireEnabled() {
    if (!await readExternalMcpEnabled(this.store.home)) throw failedPrecondition(
      'Hikoo 外部客户端 MCP 接入未开启。请在 Hikoo「设置 → 常规与对话 → 外部客户端接入（MCP）」中开启后重试。',
      { code: 'EXTERNAL_MCP_DISABLED' },
    );
  }

  async tools() {
    await this.requireEnabled();
    return { tools: EXTERNAL_MCP_TOOLS };
  }

  async call({ tool, arguments: args, requestId }: ExternalMcpCall, caller: RpcCallContext) {
    const key = requestKey(caller, requestId);
    if (this.pending.has(key)) throw conflict('外部 MCP 请求已在处理。');
    const controller = new AbortController(), { signal } = controller;
    this.pending.set(key, { cliConnectionId: caller.callerKind === 'cli' ? caller.connectionId : undefined, controller });
    try {
      await this.requireEnabled();
      signal.throwIfAborted();
      if (caller.callerKind === 'cli' && (!caller.connectionId ||
        !await this.store.host.callCapability<boolean>('hikoo.core', 'externalMcp.connectionAlive',
          { callerId: caller.callerId, connectionId: caller.connectionId })))
        throw conflict('外部 MCP 连接已断开。');
      signal.throwIfAborted();
      const result = await this.run(parseExternalMcpTool(tool, args === undefined ? {} : args), signal);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    } finally {
      this.pending.delete(key);
    }
  }

  cancel(requestId: string, caller: RpcCallContext) {
    const call = this.pending.get(requestKey(caller, requestId));
    call?.controller.abort(conflict('外部 MCP 请求已取消。'));
    return { cancelled: Boolean(call) };
  }

  dispose() {
    this.offDisconnect();
    for (const { controller } of this.pending.values()) controller.abort(conflict('外部 MCP 服务已停止。'));
  }

  private async run(tool: ReturnType<typeof parseExternalMcpTool>, signal: AbortSignal) {
    switch (tool.name) {
      case 'list_identities': return this.listIdentities();
      case 'list_workspaces': return this.listWorkspaces(tool.input);
      case 'dispatch_task': return this.dispatch(tool.input, signal);
      case 'get_task': return this.snapshot(tool.input);
      case 'wait_task': return this.wait(tool.input, tool.input.timeoutSeconds, signal);
      case 'list_tasks': return this.listTasks(tool.input);
      case 'stop_task': {
        const { stopped } = await this.relay.stop(tool.input);
        const { status } = await this.snapshot(tool.input);
        return { ...tool.input, stopped, status };
      }
    }
  }

  private identities() {
    return this.store.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list',
      { includeDefault: true, includeResolvedTools: false, includeSystemPrompt: false });
  }

  private async listIdentities() {
    const [{ identities }, { harnesses }, adapters, catalog] = await Promise.all([
      this.identities(), this.store.host.callCapability<{ harnesses: ListedHarness[] }>('hikoo.core', 'harnesses.list', {}),
      this.members.adapters(), readCatalog(this.store.home, ['identity', 'harness', 'gateway']),
    ]);
    const byId = new Map(harnesses.map(harness => [harness.id, harness]));
    const byTarget = new Map(adapters.map(adapter => [adapter.targetId, adapter]));
    const defaults = new Set(identities.flatMap(({ ref }) => ref.harness ? [ref.harness] : []));
    const rows = [...identities, ...harnesses.filter(({ id }) => !defaults.has(id)).map(harness => ({
      id: harness.id, name: harness.name, ref: { harness: harness.id }, targetId: harness.targetId, harnessId: harness.id,
      model: harness.defaultModel, reasoningEffort: harness.defaultReasoningEffort, pendingSetup: false, issues: [],
    }))];
    const bucketedTargets = bucketedTargetsFromAdapters(adapters);
    const projected = await Promise.all(rows.map(async item => {
      const { id, name: displayName, harnessId, model, reasoningEffort, ref } = item;
      const harness = harnessId ? byId.get(harnessId) : undefined;
      const targetId = harness?.targetId ?? item.targetId;
      const adapter = targetId ? byTarget.get(targetId) : undefined;
      if (adapter?.capabilities?.dispatchOnly === true || harness?.capabilities?.dispatchOnly === true) return;
      const kind = ref.harness ? 'harness' : 'identity';
      const unavailable = item.pendingSetup || !harnessId ? '请先为身份配置 Harness。'
        : item.issues.some(issue => issue.severity === 'error') ? '身份配置存在错误。'
        : !harness?.available || harness.granted === false ? 'Harness 不可用或尚未获得授权。'
        : !adapter || adapter.capabilities?.launch === false ? 'Harness 适配器无法启动会话。' : undefined;
      const projection = unavailable ? undefined : await scopedQuota(this.quota, ref, catalog, undefined, bucketedTargets);
      const exhausted = projection && (projection.poolExhausted === true ||
        this.quota.isScopeExhaustedForBuckets(projection.scope, projection.buckets));
      const status = unavailable ? 'unavailable' : exhausted ? 'quota_exhausted' : 'ready';
      const unavailableReason = unavailable ?? (exhausted ? '可用额度已耗尽。' : undefined);
      return { id, kind, displayName, harnessId, targetId, model, reasoningEffort, status, available: status === 'ready',
        ...(unavailableReason && { unavailableReason }), ...(projection?.snapshot && { quota: projection.snapshot }) };
    }));
    return { identities: projected.filter(row => row !== undefined) };
  }

  private async listWorkspaces({ includeArchived = false }: ExternalToolInput<'list_workspaces'>) {
    const [{ workspaces }, prefs] = await Promise.all([this.store.list(), this.listPrefs.read()]);
    const archivedKeys = new Set(prefs.archived);
    return { workspaces: workspaces.flatMap(({ id, name, rootPath, hasGroup: boundToGroup, rootMissing, archived: savedArchived }) => {
      const archived = savedArchived || archivedKeys.has('group:' + id);
      if (archived && !includeArchived) return [];
      const unavailableReason = archived ? '工作区已归档。' : boundToGroup ? '工作区已绑定项目组。'
        : rootMissing ? '工作区目录不可用。' : undefined;
      return [{ id, name, rootPath, archived, boundToGroup, availableForDispatch: unavailableReason === undefined,
        ...(unavailableReason && { unavailableReason }) }];
    }) };
  }

  private async dispatch(input: ExternalToolInput<'dispatch_task'>, signal: AbortSignal) {
    const { workspaceId, identityId, harnessId, title, prompt, clientName, permissionMode, workspaceIsolation } = input;
    const source: RelayExternalSource = { kind: 'external-mcp', ...(clientName && { clientName }) };
    const accepted = await this.store.queue.run(workspaceId, async () => {
      signal.throwIfAborted();
      this.store.requireGroupAvailable(workspaceId);
      const { root, workspace } = await this.store.location(workspaceId);
      if (await readGroup(root)) throw workspaceBoundToGroup(workspaceId);
      const archived = (await this.listPrefs.read()).archived;
      if (workspace.archived || archived.includes('group:' + workspaceId) ||
          (input.threadId && archived.includes(relayKey({ workspaceId, threadId: input.threadId }))))
        throw failedPrecondition('请先恢复已归档的工作区或任务。');
      const identityRef: CoreIdentityRef | undefined = harnessId ? { harness: harnessId } : identityId
        ? (await this.identities()).identities.find(({ ref }) => ref.identity === identityId)?.ref ?? { harness: identityId }
        : undefined;
      signal.throwIfAborted();
      const created = input.threadId ? undefined : await this.relay.create({
        workspaceId, title, identityRef, permissionMode: permissionMode ?? 'full-access', workspaceIsolation: workspaceIsolation ?? true,
      }, source);
      const threadId = input.threadId ?? created!.id;
      const submission = await this.relay.send({ workspaceId, threadId, identityRef, text: prompt },
        { source, signal, ...(input.threadId && { permissionMode, workspaceIsolation }) }).catch(async error => {
        if (created) await this.relay.discardUnsubmittedThread(created);
        throw error;
      });
      const { meta, turnId, userEvent, queued } = submission;
      const ref = { workspaceId, threadId };
      return { accepted: true as const, ...ref, turnId, userSeq: userEvent.seq, status: externalTaskStatus(meta, Boolean(this.pendingApproval(ref))),
        queued: queued === true };
    });
    if (!input.wait) return accepted;
    const snapshot = await this.wait(accepted, input.timeoutSeconds, signal);
    return { ...snapshot, turnId: accepted.turnId, userSeq: accepted.userSeq };
  }

  private pendingApproval(ref: RelayThreadRef) {
    return this.askUser.list({ scope: relayKey(ref) }).items[0] ?? null;
  }

  private async snapshot(ref: RelayThreadRef) {
    const [{ meta, workspaceName, workspaceRootPath, workspaceArchived, events }, { archived }] = await Promise.all([
      this.relay.get({ workspaceId: ref.workspaceId, threadId: ref.threadId, limit: 50 }, { readOnly: true }), this.listPrefs.read(),
    ]);
    const pendingApproval = this.pendingApproval(ref);
    const status = externalTaskStatus(meta, pendingApproval !== null,
      workspaceArchived || archived.includes('group:' + ref.workspaceId) || archived.includes(relayKey(ref)));
    const newest = [...events].reverse();
    const userSeq = newest.find(event => event.type === 'user')?.seq ?? 0;
    const inTurn = (event: { seq: number; anchorSeq?: number }) =>
      event.seq > userSeq && (!userSeq || (event.anchorSeq ?? userSeq) === userSeq);
    const reply = newest.find((event): event is Extract<RelayEvent, { type: 'assistant' }> =>
      event.type === 'assistant' && inTurn(event));
    const error = newest.find(event => event.type === 'error' && event.cancelledUserSeq === undefined && inTurn(event));
    return {
      workspaceId: ref.workspaceId, workspaceName, workspaceRootPath, threadId: ref.threadId, title: meta.title, status,
      permissionMode: meta.permissionMode ?? 'full-access', workspaceIsolation: meta.workspaceIsolation ?? null,
      externalSource: meta.externalSource ?? null, currentIdentity: currentIdentity(meta.currentIdentityRef),
      queuedCount: meta.queuedUserSeqs?.length ?? 0, lastSeq: meta.lastSeq, lastCompletedSeq: meta.lastCompletedSeq ?? null,
      latestReply: reply?.text ?? null, latestReplyAnchorSeq: reply?.anchorSeq ?? null,
      changedFiles: reply?.changedFiles ?? [], tools: reply?.tools ?? [], pendingApproval,
      latestError: error && error.type === 'error' ? { code: error.code, message: error.message } : null,
      recentEvents: events.slice(-10).map(summarizeEvent), updatedAt: meta.updatedAt,
    };
  }

  private async listTasks({ workspaceId, externalOnly, includeArchived, limit = 50 }: ExternalToolInput<'list_tasks'>) {
    const [threads, prefs] = await Promise.all([this.relay.list({ workspaceId }), this.listPrefs.read()]);
    const archived = new Set(prefs.archived);
    const tasks = threads.flatMap(({ id: threadId, workspaceName, workspaceId, title, currentIdentityRef,
      externalSource, waitingApproval, workspaceArchived, updatedAt, createdAt, ...thread }) => {
      const storedArchive = workspaceArchived || archived.has('group:' + workspaceId) || archived.has(relayKey({ workspaceId, threadId }));
      const status = externalTaskStatus(thread, waitingApproval === true, storedArchive);
      if ((!includeArchived && status === 'archived') || (externalOnly && !externalSource)) return [];
      return [{ workspaceId, workspaceName, threadId, title, status, currentIdentity: currentIdentity(currentIdentityRef),
        externalSource: externalSource ?? null, createdAt, updatedAt }];
    });
    return { tasks: tasks.slice(0, limit) };
  }

  private async wait(ref: RelayThreadRef, timeoutSeconds = 120, signal: AbortSignal) {
    signal.throwIfAborted();
    type Snapshot = Awaited<ReturnType<ExternalMcpService['snapshot']>>;
    return new Promise<Snapshot & { timedOut: boolean }>((resolve, reject) => {
      let listening = true, reading = false, changed = false, settled = false;
      const stopWatching = () => {
        if (!listening) return;
        listening = false;
        clearTimeout(timer);
        offChanged();
        offAskUser();
      };
      const finish = () => {
        if (settled) return false;
        settled = true;
        stopWatching();
        signal.removeEventListener('abort', abort);
        return true;
      };
      const abort = () => { if (finish()) reject(signal.reason); };
      const check = () => {
        changed = true;
        if (reading || !listening) return;
        reading = true;
        void (async () => {
          while (changed && listening) {
            changed = false;
            const snapshot = await this.snapshot(ref);
            if (listening && !changed && snapshot.status !== 'active' && finish()) {
              resolve({ ...snapshot, timedOut: false });
              return;
            }
          }
        })().catch(error => { if (listening && finish()) reject(error); }).finally(() => {
          reading = false;
          if (changed && listening) check();
        });
      };
      const offChanged = this.events.onOwn('changed', payload => {
        const event = payload as { workspaceId?: string; threadId?: string; relayChanged?: boolean;
          listPrefsChanged?: boolean; groupChanged?: boolean } | undefined;
        if (event?.listPrefsChanged || (event?.workspaceId === ref.workspaceId &&
          (event.groupChanged || (event.relayChanged && event.threadId === ref.threadId)))) check();
      });
      const offAskUser = this.events.onOwn('askUser.changed', payload => {
        if ((payload as { scope?: string } | undefined)?.scope === relayKey(ref)) check();
      });
      const timer = setTimeout(() => {
        stopWatching();
        void this.snapshot(ref).then(snapshot => {
          if (finish()) resolve({ ...snapshot, timedOut: true });
        }, error => { if (finish()) reject(error); });
      }, timeoutSeconds * 1000);
      signal.addEventListener('abort', abort, { once: true });
      check();
    });
  }
}
