import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { type PluginModule, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, relayThreadPaths, writeGroup, writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { EXTERNAL_MCP_TOOLS, PLUGIN_ID } from './contract.js';
import { externalTaskStatus } from './external-mcp.js';
import { asAiHasWrittenPlugin } from './plugin.js';
import { RelayService } from './relay-runner.js';
import { RelayStore } from './relay-store.js';
import type { RelayThreadDetailResponse, RelayThreadMeta } from './relay-types.js';
import { deferred, secretaryFixture } from '../testing/groups.js';

const askTopic = PLUGIN_ID + '.askUser.changed';
const changedTopic = PLUGIN_ID + '.changed';
const disconnectedTopic = 'throne.cli.disconnected';
const disabled = { code: 'FAILED_PRECONDITION', details: { code: 'EXTERNAL_MCP_DISABLED' } };
const cli = { callerKind: 'cli', callerId: 'cli/external-mcp', connectionId: 'first-socket' } as const;
const host = { callerKind: 'host', callerId: 'host' } as const;
const setEnabled = (home: string, externalMcpEnabled: boolean) =>
  writeJsonAtomic(join(home, 'desktop', 'ui-preferences.json'), { externalMcpEnabled });

type ToolResult = { content: Array<{ text: string }> };
function fixtureTools(rpc: Awaited<ReturnType<typeof secretaryFixture>>['rpc']) {
  return async <T>(requestId: string, tool: string, args: Document, caller: RpcCallContext = cli) => {
    const { content } = await rpc<ToolResult>('externalMcp.call', { requestId, tool, arguments: args }, caller);
    return JSON.parse(content[0].text) as T;
  };
}

function loopback(events: EventEmitter): PluginModule {
  return {
    ...asAiHasWrittenPlugin,
    activate: context => asAiHasWrittenPlugin.activate({ ...context, host: {
      ...context.host,
      emitEvent(topic, payload) {
        context.host.emitEvent(topic, payload);
        events.emit(topic, payload);
      },
      onEvent(topic, listener) {
        const off = context.host.onEvent(topic, listener);
        events.on(topic, listener);
        return () => { events.off(topic, listener); off(); };
      },
    } }),
  };
}

test('external MCP checks caller access and the live opt-in, and persists only external user sources', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all' } }, undefined, loopback(new EventEmitter()));
  const home = dirname(f.dir);
  const root = await realpath(await f.workspace('independent', { grouped: false }));
  const call = fixtureTools(f.rpc);
  for (const callerKind of ['member', 'ui', 'plugin'] as const) {
    const caller = { callerKind, callerId: PLUGIN_ID };
    await assert.rejects(f.rpc('externalMcp.tools', {}, caller), { code: 'FORBIDDEN' });
    await assert.rejects(call('denied', 'list_workspaces', {}, caller), { code: 'FORBIDDEN' });
    await assert.rejects(f.rpc('externalMcp.cancel', { requestId: 'denied' }, caller), { code: 'FORBIDDEN' });
  }
  await assert.rejects(f.rpc('externalMcp.tools', {}, cli), disabled);
  await assert.rejects(call('off', 'list_workspaces', {}, host), disabled);
  await setEnabled(home, true);
  assert.deepEqual(await f.rpc('externalMcp.tools', {}, host), { tools: EXTERNAL_MCP_TOOLS });
  const { session } = await f.start('chief');
  for (const action of ['externalMcp.tools', 'externalMcp.call', 'externalMcp.cancel']) {
    await assert.rejects(f.tool(session.recordId!, 'invoke_hikoo_action', { action, params: {} }),
      { code: 'FORBIDDEN', details: { code: 'SECRETARY_ACTION_DENIED', action } });
  }
  await assert.rejects(call('bound', 'dispatch_task', { workspaceId: 'main', identityId: 'worker', prompt: 'Must be rejected' }),
    { code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_BOUND_TO_GROUP', workspaceId: 'main' } });

  const append = RelayStore.prototype.append;
  const fault = t.mock.method(RelayStore.prototype, 'append', async function (this: RelayStore, ...args: Parameters<typeof append>) {
    if (args[1].type === 'user') throw new Error('fixture journal failure');
    return append.apply(this, args);
  });
  await assert.rejects(call('write-failed', 'dispatch_task', {
    workspaceId: 'independent', identityId: 'worker', prompt: 'Fail before appending the user event',
  }), /fixture journal failure/);
  assert.deepEqual(await f.rpc('relay.list', { workspaceId: 'independent' }), []);
  fault.mock.restore();

  const legacy = await f.rpc<RelayThreadMeta>('relay.create', {
    workspaceId: 'independent', identityRef: { identity: 'worker' }, permissionMode: 'edits', workspaceIsolation: false,
  });
  await f.rpc('relay.send', { workspaceId: 'independent', threadId: legacy.id, text: 'Human message' });
  await call('legacy-finish', 'wait_task', { workspaceId: 'independent', threadId: legacy.id, timeoutSeconds: 5 });
  await call('legacy-continue', 'dispatch_task', {
    workspaceId: 'independent', threadId: legacy.id, prompt: 'External continuation', clientName: '  Claude Code  ', wait: true,
  });
  const saved = await f.rpc<RelayThreadDetailResponse>('relay.get', { workspaceId: 'independent', threadId: legacy.id });
  assert.equal(saved.meta.permissionMode, 'edits');
  assert.equal(saved.meta.workspaceIsolation, false);
  assert.deepEqual(saved.meta.externalSource, { kind: 'external-mcp', clientName: 'Claude Code' });
  const users = saved.events.filter(event => event.type === 'user');
  assert.equal(Object.hasOwn(users[0], 'externalSource'), false);
  assert.deepEqual(users[1].externalSource, saved.meta.externalSource);

  const task = await call<{ threadId: string }>('create', 'dispatch_task',
    { workspaceId: 'independent', identityId: 'worker', prompt: 'New task', wait: true });
  const paths = relayThreadPaths(root, task.threadId);
  const created = JSON.parse(await readFile(paths.meta, 'utf8'));
  assert.equal(created.permissionMode, 'full-access');
  assert.equal(created.workspaceIsolation, true);
  assert.deepEqual(f.called('sessions.open').at(-1)?.sandbox, { scope: 'workspace', workspaceId: 'independent' });
  await f.reload();
  const reloaded = await f.rpc<RelayThreadDetailResponse>('relay.get', { workspaceId: 'independent', threadId: legacy.id });
  assert.deepEqual(reloaded.meta.externalSource, saved.meta.externalSource);
  await setEnabled(home, false);
  await assert.rejects(call('off-again', 'get_task', { workspaceId: 'independent', threadId: task.threadId }), disabled);
});

test('queued tasks stay active and waiters release subscriptions during a snapshot or socket loss', async t => {
  const events = new EventEmitter(), f = await secretaryFixture(t, {}, undefined, loopback(events));
  const home = dirname(f.dir), call = fixtureTools(f.rpc);
  const ref = { workspaceId: 'independent', threadId: 'thread-1' };
  const args = { ...ref, timeoutSeconds: 5 };
  const meta: RelayThreadMeta = { specVersion: '1', id: ref.threadId, workspaceId: ref.workspaceId,
    title: 'Queued', status: 'idle', queuedUserSeqs: [1], lastSeq: 1, participantSessions: {}, createdAt: '', updatedAt: '' };
  const queued = { meta, workspaceRootPath: '/fixture', events: [], subagents: [] } satisfies RelayThreadDetailResponse;
  assert.equal(externalTaskStatus(meta, false), 'active');
  assert.equal(externalTaskStatus({ ...meta, queuedUserSeqs: [], activeTurnId: 'turn' }, false), 'active');
  assert.equal(externalTaskStatus({ ...meta, status: 'active' }, true), 'waiting_approval');
  assert.equal(externalTaskStatus({ ...meta, status: 'archived' }, true), 'archived');

  let entered = deferred(), release = deferred<RelayThreadDetailResponse>();
  let reads = 0;
  t.mock.method(RelayService.prototype, 'get', () => {
    reads++;
    entered.resolve();
    return release.promise;
  });
  await setEnabled(home, true);
  const cancel = (requestId: string, caller: RpcCallContext = cli) => f.rpc('externalMcp.cancel', { requestId }, caller);
  const cancelled = assert.rejects(call('cancel', 'wait_task', args), /请求已取消/);
  await entered.promise;
  assert.equal(events.listenerCount(askTopic), 1);
  assert.equal(events.listenerCount(changedTopic), 1);
  assert.deepEqual(await cancel('cancel', { ...cli, connectionId: 'other-socket' }), { cancelled: false });
  await setEnabled(home, false);
  assert.deepEqual(await cancel('cancel'), { cancelled: true });
  await cancelled;
  assert.equal(events.listenerCount(askTopic), 0);
  assert.equal(events.listenerCount(changedTopic), 0);
  release.resolve(queued);
  events.emit(changedTopic, { ...ref, relayChanged: true });
  assert.equal(reads, 1);

  await setEnabled(home, true);
  entered = deferred();
  release = deferred();
  const disconnected = assert.rejects(call('disconnect', 'wait_task', args), /连接已断开/);
  await entered.promise;
  events.emit(disconnectedTopic, { callerId: cli.callerId, connectionId: 'other-socket' });
  assert.equal(events.listenerCount(askTopic), 1);
  events.emit(disconnectedTopic, { callerId: cli.callerId, connectionId: cli.connectionId });
  await disconnected;
  assert.equal(events.listenerCount(askTopic), 0);
  assert.equal(events.listenerCount(changedTopic), 0);
  release.resolve(queued);

  entered = deferred();
  const stale = release = deferred();
  const waiting = call<{ status: string; timedOut: boolean }>('wait', 'wait_task', args);
  await entered.promise;
  release = deferred();
  const finished = { ...queued, meta: { ...meta, queuedUserSeqs: [] } };
  release.resolve(finished);
  events.emit(changedTopic, { ...ref, relayChanged: true });
  stale.resolve(queued);
  const result = await waiting;
  assert.equal(result.status, 'idle');
  assert.equal(result.timedOut, false);
  assert.equal(reads, 4);
  assert.equal(events.listenerCount(changedTopic), 0);

  release = deferred();
  release.resolve(queued);
  const deadline = await call<{ status: string; timedOut: boolean }>('timeout', 'wait_task', { ...args, timeoutSeconds: 1 });
  assert.deepEqual([deadline.status, deadline.timedOut], ['active', true]);
  assert.equal(reads, 6);
  assert.equal(events.listenerCount(askTopic), 0);

  entered = deferred();
  release = deferred();
  release.resolve(queued);
  const expiring = assert.rejects(call('abort-at-deadline', 'wait_task', { ...args, timeoutSeconds: 1 }), /请求已取消/);
  await entered.promise;
  entered = deferred();
  release = deferred();
  await entered.promise;
  assert.equal(events.listenerCount(changedTopic), 0);
  await cancel('abort-at-deadline');
  await expiring;
  release.resolve(queued);
});

test('the frozen daemon and bundled external stdio exercise all seven tools with the Written worker', { timeout: 60_000 }, async t => {
  const runtime = new URL('../../../vortex-of-ai/packages/ai-throne-runtime/', import.meta.url);
  const { startThroneDaemon, ThroneClient } = await import(new URL('dist/index.js', runtime).href);
  const { packRelease, bundledFakeAdapter, writePluginFixture, setTestEnv } =
    await import(new URL('dist/test/daemon-fixture.js', runtime).href);
  const sdk = new URL('node_modules/@modelcontextprotocol/sdk/dist/esm/client/', runtime);
  const clientModule = new URL('index.js', sdk).href, transportModule = new URL('stdio.js', sdk).href;
  const { Client } = await import(clientModule);
  const { StdioClientTransport } = await import(transportModule);
  const root = await mkdtemp(join(tmpdir(), 'ext-'));
  const home = join(root, 'Hikoo Data');
  setTestEnv(t, 'HIKOO_PRIVATE_HOME', join(root, 'Hikoo Private'));
  const opened: Array<{ close: () => void | Promise<void> }> = [];
  let daemon: { stop: () => Promise<void>; ready: Promise<unknown> } | undefined;
  t.after(async () => {
    try {
      for (const client of opened.reverse()) await client.close();
    } finally {
      try { await daemon?.stop(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  });

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const waiterTopic = PLUGIN_ID + '.fixtureWaiters';
  const release = await packRelease(root, PLUGIN_ID, '0.1.6', privateKey, 'groups', `async context => {
    const { asAiHasWrittenPlugin } = await import(${JSON.stringify(new URL('./plugin.js', import.meta.url).href)});
    let waiters = 0;
    const count = (delta) => context.host.emitEvent(${JSON.stringify(waiterTopic)}, waiters += delta);
    return asAiHasWrittenPlugin.activate({ ...context, host: { ...context.host, onEvent(topic, listener) {
      const off = context.host.onEvent(topic, listener);
      if (topic !== ${JSON.stringify(askTopic)}) return off;
      count(1);
      return () => { off(); count(-1); };
    } } });
  }`, ['groups', 'avatar'], 'composite');
  const cliAdapter = await bundledFakeAdapter(root, `
    const { Client } = await import(${JSON.stringify(clientModule)});
    const { StdioClientTransport } = await import(${JSON.stringify(transportModule)});
    const open = adapter.openSession.bind(adapter);
    adapter.openSession = async options => {
      const session = await open(options), close = session.close.bind(session);
      let releaseHold;
      session.send = async (text, { messageId }) => {
        const task = text.trim().split("fixture:").at(-1);
        if (task === "hold") {
          await new Promise(resolve => { releaseHold = resolve; });
          return { messageId, nativeSessionId: session.nativeSessionId, accepted: false, complete: true };
        }
        if (task === "ask") {
          const {command, args, env, cwd} = options.mcpServers.find(server => server.name === "hikoo-relay");
          const client = new Client({name: "fixture-harness", version: "1.0.0"});
          try {
            await client.connect(new StdioClientTransport({command, args, env, cwd}));
            await client.callTool({name: "ask_user", arguments: {
              questions: [{id: "choice", question: "Continue?", options: [{label: "Yes"}, {label: "No"}]}],
            }});
          } finally { await client.close(); }
        }
        return { messageId, nativeSessionId: session.nativeSessionId, accepted: true, complete: true, text: "reply:" + task,
          messages: [{ id: messageId, role: "assistant", parts: [{ type: "patch", files: ["src/fixture.ts"] }] }] };
      };
      session.interrupt = async () => { releaseHold?.(); };
      session.close = async () => { releaseHold?.(); await close(); };
      return session;
    };
  `);
  const desktopAdapter = join(root, 'dispatch-only');
  const desktopFixture = await bundledFakeAdapter(desktopAdapter, `
    adapter.targetId = "fixture-desktop";
    adapter.kind = "desktop";
    adapter.capabilities.dispatchOnly = true;
  `);
  await writePluginFixture(desktopAdapter, { id: 'vortex.adapter.external-fixture-desktop', kind: 'harness-adapter' }, `async context => {
    const { default: fixture } = await import(${JSON.stringify(pathToFileURL(join(desktopFixture, 'index.mjs')).href)});
    return fixture.activate(context);
  }`);
  const windows = process.platform === 'win32';
  const entryPath = join(root, windows ? 'fixture-harness.cmd' : 'fixture-harness');
  // The synthetic adapter owns execution. The daemon still reviews and binds this real file.
  await writeFile(entryPath, windows ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeResource(home, 'harness', 'local', { specVersion: '1', id: 'local', targetId: 'fake-cli', entryPath });
  await writeResource(home, 'harness', 'desktop', { specVersion: '1', id: 'desktop', targetId: 'fixture-desktop', entryPath });
  await writeResource(home, 'identity', 'worker', { name: 'Worker', harness: 'local' });
  await writeResource(home, 'identity', 'desktop-worker', { name: 'Desktop worker', harness: 'desktop' });
  for (const id of ['independent', 'second', 'project']) {
    const path = join(root, id);
    await mkdir(path);
    await createWorkspace(home, { id, name: id, rootPath: path, repos: [] });
    if (id === 'project') await writeGroup(path, { specVersion: '1', name: 'Team', leadMemberId: 'lead', rules: '',
      members: [{ id: 'lead', name: 'Lead', role: 'Lead', harness: 'local' }] });
  }

  daemon = await startThroneDaemon({
    home, officialKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    adapterPackages: [cliAdapter, desktopAdapter],
  });
  assert.ok(daemon);
  await daemon.ready;
  const shell = await ThroneClient.connect({ home, role: 'shell', autoSpawn: false });
  opened.push(shell);
  const capabilityEvents = new EventEmitter();
  shell.onEvent((topic: string, payload: unknown) => {
    if (topic === waiterTopic) capabilityEvents.emit('waiters:' + payload);
    const event = payload as { relayChanged?: boolean; workspaceId?: string; threadId?: string } | undefined;
    if (topic === changedTopic && event?.relayChanged)
      capabilityEvents.emit(changedTopic + ':' + event.workspaceId + ':' + event.threadId, event);
  });
  const untilCount = (count: number) => once(capabilityEvents, 'waiters:' + count, { signal: AbortSignal.timeout(10_000) });
  await shell.installPlugin(release);
  const harnessId = 'local', { digest } = await shell.call('vortex.core', 'harness.preview', { harnessId });
  await shell.call('vortex.core', 'harness.confirm', { harnessId, digest });
  const status = await shell.call('vortex.core', 'externalMcp.status', {});
  assert.ok(status.launcherReady);
  const connectMcp = async () => {
    const { hikoo } = JSON.parse(status.claudeDesktopJson).mcpServers;
    const mcp = new Client({ name: 'wave-1-test', version: '1.0.0' });
    const transport = new StdioClientTransport({ ...hikoo, env: process.platform === 'win32' ? undefined : { PATH: '' } });
    opened.push(mcp);
    await mcp.connect(transport, { timeout: 10_000 });
    assert.equal(mcp.getServerVersion()?.name, 'hikoo-external-mcp');
    return { mcp, transport };
  };
  const { mcp } = await connectMcp();
  const tool = async <T>(name: string, args: Document): Promise<T> => {
    const result: ToolResult = await mcp.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text) as T;
  };
  const hasCode = (code: string) => (error: unknown) => {
    assert.equal((error as { data?: { code?: string } }).data?.code, code);
    return true;
  };
  await assert.rejects(mcp.listTools(), hasCode('EXTERNAL_MCP_DISABLED'));
  await assert.rejects(tool('list_identities', {}), hasCode('EXTERNAL_MCP_DISABLED'));
  await setEnabled(home, true);
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((item: { name: string; inputSchema: { type: string } }) => [item.name, item.inputSchema.type]),
    EXTERNAL_MCP_TOOLS.map(item => [item.name, 'object']));
  const { identities } = await tool<{ identities: Array<{ id: string; available: boolean }> }>('list_identities', {});
  assert.equal(identities.find(({ id }) => id === 'worker')?.available, true);
  assert.ok(identities.some(({ id }) => id === 'local'));
  assert.ok(!identities.some(({ id }) => id === 'desktop-worker' || id === 'desktop'));
  const { workspaces } = await tool<{ workspaces: Array<{ id: string; boundToGroup: boolean; availableForDispatch: boolean }> }>('list_workspaces', {});
  assert.deepEqual(workspaces.map(row => [row.id, row.boundToGroup, row.availableForDispatch]).sort(), [
    ['independent', false, true], ['project', true, false], ['second', false, true],
  ]);

  type TaskRef = { workspaceId: string; threadId: string; status: string; turnId: string; queued: boolean };
  type Snapshot = { status: string; latestReply: string; changedFiles: string[]; pendingApproval: { id: string };
    timedOut: boolean; workspaceIsolation: boolean; permissionMode: string; queuedCount: number };
  // The real runtime executes a deterministic adapter, with no workspace sandbox needed for these fixture turns.
  const dispatch = (workspaceId: string, task: string, options: Document = {}) => tool<TaskRef>('dispatch_task', {
    workspaceId, identityId: 'worker', prompt: 'fixture:' + task, clientName: 'Claude Code', workspaceIsolation: false, ...options,
  });
  await assert.rejects(dispatch('project', 'bound'), hasCode('WORKSPACE_BOUND_TO_GROUP'));
  const ref = ({ workspaceId, threadId }: TaskRef) => ({ workspaceId, threadId });
  const wait = (task: TaskRef) => tool<Snapshot>('wait_task', { ...ref(task), timeoutSeconds: 10 });
  const [a, b] = await Promise.all([dispatch('independent', 'first'), dispatch('second', 'second', { identityId: 'local' })]);
  assert.notEqual(a.threadId, b.threadId);
  const firstReplies = await Promise.all([wait(a), wait(b)]);
  assert.deepEqual(firstReplies.map(({ status, latestReply, changedFiles, timedOut }) => [status, latestReply, changedFiles, timedOut]),
    [['idle', 'reply:first', ['src/fixture.ts'], false], ['idle', 'reply:second', ['src/fixture.ts'], false]]);

  const follow = await tool<Snapshot & TaskRef>('dispatch_task', {
    ...ref(a), prompt: 'fixture:follow', wait: true, timeoutSeconds: 10,
  });
  assert.equal(follow.threadId, a.threadId);
  assert.equal(follow.latestReply, 'reply:follow');
  const result = await tool<Snapshot>('get_task', ref(a));
  assert.deepEqual([result.permissionMode, result.workspaceIsolation, result.latestReply], ['full-access', false, 'reply:follow']);
  const listed = await tool<{ tasks: TaskRef[] }>('list_tasks', { externalOnly: true });
  assert.deepEqual(new Set(listed.tasks.map(({ threadId }) => threadId)), new Set([a.threadId, b.threadId]));

  const hold = await dispatch('independent', 'hold', { threadId: a.threadId });
  const queued = await dispatch('independent', 'queued', { threadId: a.threadId });
  assert.equal(queued.queued, true);
  assert.equal((await tool<Snapshot>('get_task', ref(hold))).queuedCount, 1);
  await assert.rejects(dispatch('independent', 'unwanted', { threadId: a.threadId, permissionMode: 'edits' }), hasCode('BUSY'));
  const listening = untilCount(1), cancellation = new AbortController();
  const cancelled = assert.rejects(mcp.callTool({ name: 'wait_task', arguments: ref(hold) }, undefined, { signal: cancellation.signal }),
    /fixture stopped waiting/);
  await listening;
  const removed = untilCount(0);
  cancellation.abort(new Error('fixture stopped waiting'));
  await Promise.all([cancelled, removed]);
  assert.equal((await tool<Snapshot>('get_task', ref(hold))).status, 'active');

  const other = await connectMcp();
  const listeningAgain = untilCount(1);
  const socketLost = assert.rejects(other.mcp.callTool({ name: 'wait_task', arguments: ref(hold) }), /closed/i);
  await listeningAgain;
  const disconnected = untilCount(0);
  if (process.platform === 'win32') await other.transport.close();
  else process.kill(other.transport.pid, 'SIGKILL');
  await Promise.all([socketLost, disconnected]);
  const stopped = await tool<{ stopped: boolean; status: string }>('stop_task', ref(hold));
  assert.deepEqual(stopped, { ...ref(hold), stopped: true, status: 'idle' });
  assert.equal((await tool<Snapshot>('get_task', ref(hold))).queuedCount, 0);

  const approved = await tool<Snapshot & TaskRef>('dispatch_task', {
    workspaceId: 'independent', threadId: a.threadId, prompt: 'fixture:ask', wait: true, timeoutSeconds: 10,
  });
  assert.equal(approved.status, 'waiting_approval');
  assert.equal(approved.timedOut, false);
  assert.ok(approved.pendingApproval?.id);
  const catalog = await shell.call(PLUGIN_ID, 'relay.list', { workspaceId: a.workspaceId });
  assert.equal(catalog.find((row: RelayThreadMeta) => row.id === a.threadId).waitingApproval, true);
  const changed = once(capabilityEvents, changedTopic + ':' + a.workspaceId + ':' + a.threadId, { signal: AbortSignal.timeout(10_000) });
  await shell.call(PLUGIN_ID, 'askUser.answer', { scope: `relay:${a.workspaceId}:${a.threadId}`,
    requestId: approved.pendingApproval.id, answers: [{ questionId: 'choice', selected: ['Yes'] }] });
  assert.deepEqual((await changed)[0], { ...ref(a), relayChanged: true });
  const completed = await wait(a);
  assert.deepEqual([completed.status, completed.latestReply, completed.pendingApproval], ['idle', 'reply:ask', null]);
  await setEnabled(home, false);
  await assert.rejects(mcp.listTools(), hasCode('EXTERNAL_MCP_DISABLED'));
  await assert.rejects(tool('list_tasks', {}), hasCode('EXTERNAL_MCP_DISABLED'));
});

