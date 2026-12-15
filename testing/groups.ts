import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CHANNEL_PROVIDER_CAPABILITY, failedPrecondition, notFound, type CoreIdentityItem, type HarnessSessionStatus, type PluginHostBridge, type PluginInstance, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, writeGroup, writeResource, writeSessionIndex, type Document } from '@hikoo-core/ai-scroll-spec';
import { createEventBus } from '@hikoo-core/ai-tide-core/plugin';
import { Chat } from '../src/chat.js';
import { PLUGIN_ID } from '../src/contract.js';
import { DeliveryQueue } from '../src/delivery.js';
import { IdleWatcher } from '../src/idle-watch.js';
import { Members } from '../src/members.js';
import { PatrolCoordinator } from '../src/patrol.js';
import { GatewayQuota } from '../src/quota.js';
import { deliveries, pair } from '../src/rules.js';
import { GroupStore, type ProjectGroup } from '../src/store.js';
import { asAiHasWrittenPlugin } from '../src/plugin.js';
import type { Secretary } from '../src/secretary.js';
import { fixtureLabels } from './user-tags.js';

export const stamp = new Date(0).toISOString();
export const pngUpload = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
export const logger = { debug() {}, info() {}, warn() {}, error() {} };
export const group: ProjectGroup = { specVersion: '1', name: 'Project', rules: '', leadMemberId: 'lead',
  members: ['lead', 'worker', 'reader'].map(id => ({ id, name: id, role: '', harness: 'test-cli' })) };

type CapabilityStub = (method: string, params: Document, capability: string, pluginId?: string) => unknown;
export const capabilityStub = (call: CapabilityStub): PluginHostBridge['callCapability'] =>
  async <T>(capability: string, method: string, params: Document = {}, options?: { pluginId?: string }) =>
    await call(method, params, capability, options?.pluginId) as T;
export const fixtureHost = (call: CapabilityStub, hooks: Partial<PluginHostBridge> = {}): PluginHostBridge => ({
  listCapabilities: () => [], listCapabilityProviders: () => [], emitEvent() {}, onEvent: () => () => {},
  callCapability: capabilityStub(call), ...hooks,
});
export const fixtureContext = (homeDir: string, host: PluginHostBridge, dir = homeDir) =>
  ({ pluginId: PLUGIN_ID, homeDir, dataDir: dir, configDir: dir, cacheDir: dir, host, logger });
export const groupCaller = (workspaceId: string, memberId = 'lead'): RpcCallContext => ({ callerKind: 'member', callerId: memberId,
  member: { workspaceId, memberId, recordId: memberId, ownerPluginId: PLUGIN_ID, scope: 'member' } });
export const fixtureRpc = (app: () => PluginInstance) =>
  async <T = unknown>(method: string, params: Document = {}, caller: RpcCallContext = { callerKind: 'ui', callerId: PLUGIN_ID }) =>
    await app().methods![method](params, caller) as T;
export async function fixtureMcp<T>(rpc: ReturnType<typeof fixtureRpc>, caller: RpcCallContext, name: string, tool: string, args: Document) {
  const { content } = await rpc<{ content: { text: string }[] }>('hostMcp.call', { name, tool, arguments: args }, caller);
  return JSON.parse(content[0].text) as T;
}
export async function fixturePlugin(t: TestContext, context: ReturnType<typeof fixtureContext>, plugin = asAiHasWrittenPlugin) {
  let app: PluginInstance | undefined, previous: PluginInstance | undefined;
  const dispose = async () => { await app?.dispose?.(); app = undefined; };
  t.after(() => Promise.all([dispose(), previous?.dispose?.()])
    .finally(() => rm(context.dataDir, { force: true, recursive: true, maxRetries: 3 })));
  const reload = async (overlap = false, nextPlugin = plugin) => {
    if (overlap) previous = app;
    else await dispose();
    app = await nextPlugin.activate(context);
  };
  await reload();
  return { dispose, reload, rpc: fixtureRpc(() => app!) };
}
export function harnessEvents() {
  const listeners = new Set<(payload: unknown) => void>();
  const onEvent: PluginHostBridge['onEvent'] = (topic, listener) => {
    if (topic === 'harness.session.event') listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return { onEvent, emit: (sessionId: string | undefined, event: unknown) => listeners.forEach(listener => listener({ sessionId, event })) };
}

export async function until(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Expected state did not arrive.');
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export async function groupFixture(t: TestContext, project: ProjectGroup | null = group, memberGateways: Record<string, string> = {}) {
  const base = await mkdtemp(join(tmpdir(), 'group-')), root = join(base, 'workspace'), home = join(base, 'home'), workspaceId = 'team';
  const workspace = { id: workspaceId, name: project?.name ?? group.name, rootPath: root, repos: [] };
  const states = new Map<string, HarnessSessionStatus['state']>(), listeners = new Map<string, (payload: unknown) => void>();
  const sent: { sessionId: string; text: string }[] = [], gateway = { installed: false };
  const session = (id: string, state: HarnessSessionStatus['state']) => ({ id, nativeSessionId: id, targetId: 'test-cli', status: { state, nativeSessionId: id } });
  const listSessions = t.mock.fn(() => [...states].map(([id, state]) => session(id, state)));
  const open = (id: string) => { states.set(id, 'idle'); return { ...session(id, 'idle'), recordId: id, warnings: [] }; };
  const host = fixtureHost((method, params, capability, pluginId) => {
    if (capability === 'hikoo.core' && method === 'identities.list') return { identities: [], issues: [] };
    if (capability === 'workspaces' && method === 'workspaces.create') return createWorkspace(home, params as typeof workspace);
    if (method === 'gateways.quota.get') {
      assert.deepEqual([capability, pluginId], ['gateway', 'hikoo.gate-of-ai']);
      return { snapshots: [] };
    }
    if (method === 'harness.listSessions') return listSessions();
    if (method !== 'harness.send') return [];
    sent.push({ sessionId: String(params.sessionId), text: String(params.text) });
    return { accepted: true, complete: true };
  }, {
    listCapabilityProviders: name => name === 'gateway' && gateway.installed
      ? [{ pluginId: 'hikoo.gate-of-ai', capability: { name, version: 1 } }] : [],
    onEvent(topic, listener) { listeners.set(topic, listener); return () => { listeners.delete(topic); }; },
  });
  const store = new GroupStore(home, host), quota = new GatewayQuota(host, createEventBus(host, PLUGIN_ID), () => { chat.resumeDeferredLeadStarts(); delivery.kick(workspaceId); });
  const members = new Members(store, host, PLUGIN_ID, undefined, quota), delivery = new DeliveryQueue(store, members, logger, quota);
  const patrol = project?.patrol && new PatrolCoordinator(store, delivery, logger, { debounceMs: 10 });
  const watchers: IdleWatcher[] = [];
  const watch = (options?: ConstructorParameters<typeof IdleWatcher>[3]) => {
    const watcher = new IdleWatcher(store, delivery, logger, options);
    watchers.push(watcher);
    return watcher;
  };
  const chat = new Chat(store, delivery, PLUGIN_ID, undefined, undefined,
    patrol && ((id, message) => patrol.onGroupMessage(id, message)), patrol && (id => { void patrol.onGroupChanged(id); }));
  t.after(async () => { for (const watcher of watchers) watcher.close(); patrol?.close(); quota.dispose(); delivery.close(); await rm(base, { recursive: true, force: true }); });
  await mkdir(root);
  if (project) await store.create({ workspace, group: project });
  for (const { id } of project?.members ?? []) await writeSessionIndex(root, id, { specVersion: '1', current: id, records: [{
    id, harness: 'test-cli', harnessId: 'test-cli', targetId: 'test-cli', harnessDir: root, nativeSessionId: id, createdAt: stamp,
    ...(memberGateways[id] ? { 'x-vortex': { route: { mode: 'gateway', gatewayId: memberGateways[id] } } } : {}),
  }] });
  const caller = (memberId: string) => groupCaller(workspaceId, memberId);
  const snapshot = () => store.snapshot(workspaceId), receipts = async () => deliveries((await snapshot()).events);
  const deliveredPrompt = async (messageId: string, memberId: string) => {
    await until(async () => (await receipts()).get(pair(messageId, memberId))?.status === 'delivered');
    return sent.filter(row => row.sessionId === memberId).at(-1)!.text;
  };
  return { base, root, home, workspace, workspaceId, store, members, delivery, chat, patrol, gateway, states, sent, listSessions, open, caller, watch,
    snapshot, receipts, deliveredPrompt, send: (params: Document) => chat.send({ workspaceId, ...params }),
    emit: (topic: string, payload?: unknown) => listeners.get(topic)?.(payload) };
}

export const secretaryGroup = { specVersion: '1', name: 'Project', leadMemberId: 'lead', rules: '',
  members: [{ id: 'lead', name: 'Lead', identity: 'worker', role: '' }] };
export const secretaryIdle = { state: 'idle', nativeSessionId: 'thread' };
type Live = { id: string; recordId: string; targetId: string; status: typeof secretaryIdle; listedStatus?: typeof secretaryIdle; warnings: [] };
type View = Awaited<ReturnType<Secretary['get']>>;
const worker = { ref: { identity: 'worker' }, id: 'worker', name: 'Worker', harnessId: 'test-cli', default: false,
  userTags: [], fromMarket: false, marketCategories: [], issues: [] } satisfies CoreIdentityItem;

export async function secretaryFixture(t: TestContext, profiles: Record<string, Document> = {},
  channel?: { id: string; call: CapabilityStub }, plugin = asAiHasWrittenPlugin) {
  const base = await mkdtemp(join(tmpdir(), 'secretary-')), home = join(base, 'home'), sidecar = fixtureLabels(home);
  const live = new Map<string, Live>(), calls: { method: string; params: Document }[] = [];
  const called = (method: string) => calls.filter(call => call.method === method).map(call => call.params), { onEvent, emit } = harnessEvents();
  let sequence = 0, resumeError: string | undefined;
  const host = fixtureHost((method, params, capability, pluginId) => {
    calls.push({ method, params });
    if (capability === CHANNEL_PROVIDER_CAPABILITY && channel) return channel.call(method, params, capability, pluginId);
    if (method === 'workspaces.create') throw notFound('No provider.', { capability: 'workspaces' });
    if (method === 'identities.list') return { identities: [worker, ...(params.includeDefault ? [{ ...worker, ref: { harness: 'test-cli' }, id: 'test-cli', default: true }] : []),
      { ...worker, ref: { identity: 'incomplete' }, id: 'incomplete',
      issues: [{ code: 'TOOL_NOT_FOUND', severity: 'error', details: { kind: 'mcp', id: 'notes' } }] }], issues: [] };
    if (sidecar[method]) return sidecar[method](params, { callerKind: 'plugin', callerId: PLUGIN_ID });
    if (method === 'worktrees.list') return params.workspaceId === 'free' ? [{ memberId: 'helper', repoId: 'repo', branch: 'review', path: join(base, 'member-worktree') }] : [];
    if (capability === 'sessions.archive') return params;
    if (method === 'harness.listSessions') return [...live.values()]
      .map(({ listedStatus, ...session }) => ({ ...session, status: listedStatus ?? session.status }));
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { interrupt: true } }];
    if (method.startsWith('sessions.') && method !== 'sessions.history') {
      if (method === 'sessions.resume' && resumeError) throw failedPrecondition('Resume rejected.', { code: resumeError });
      const id = 'session-' + ++sequence, recordId = String(params.recordId ?? 'record-' + sequence);
      const session = { id, recordId, targetId: 'test-cli', status: secretaryIdle, warnings: [] } satisfies Live;
      live.set(id, session);
      return session;
    }
    if (method === 'harness.status') return live.get(String(params.sessionId))?.status;
    if (method === 'harness.closeSession') return live.delete(String(params.sessionId));
    return method === 'harness.send' ? { accepted: true, complete: true } : {};
  }, {
    onEvent, listCapabilityProviders: name => name === 'sessions.archive'
      ? [{ pluginId: 'hikoo.echoes-of-ai', capability: { name, version: 1 } }]
      : name === CHANNEL_PROVIDER_CAPABILITY && channel ? [{ pluginId: channel.id, capability: { name, version: 1 } }] : [],
  });
  await writeResource(home, 'harness', 'test-cli', { specVersion: '1', id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(home, 'identity', 'worker', { name: 'Worker', harness: 'test-cli', systemPrompt: 'Standard prompt' });
  await writeResource(home, 'identity', 'replacement', { name: 'Replacement', harness: 'test-cli' });
  async function workspace(id: string, { secretaryId, grouped = true }: { secretaryId?: string; grouped?: boolean } = {}) {
    const root = join(base, id);
    await mkdir(root); await createWorkspace(home, { id, rootPath: root, name: id, repos: grouped ? [] : [{ id: 'repo', path: root }] });
    if (grouped) await writeGroup(root, { ...secretaryGroup, ...(secretaryId ? { secretaryId } : {}) });
    return root;
  }
  const root = await workspace('main'), { rpc, reload } = await fixturePlugin(t, fixtureContext(home, host, base), plugin);
  for (const [id, settings] of Object.entries(profiles))
    await rpc('secretary.create', { id, name: id, enabled: true, identity: 'worker', ...settings });
  const secretary = <T = View>(id: string, action: string, params?: Document) => rpc<T>('secretary.' + action, { ...params, secretaryId: id });
  const caller = (recordId: string): RpcCallContext => ({ callerKind: 'member', callerId: 'secretary',
    member: { scope: 'secretary', recordId, memberId: '', workspaceId: '', ownerPluginId: PLUGIN_ID, hostMcpName: 'hikoo-secretary' } });
  const tool = <T>(recordId: string, name: string, args: Document = {}, context = caller(recordId)) =>
    fixtureMcp<T>(rpc, context, context.member?.scope === 'secretary' ? 'hikoo-secretary' : 'hikoo-group-chat', name, args);
  return { root, dir: join(home, 'secretary'), calls, called, live, reload, rpc, secretary, tool, workspace, emit,
    tools: (id: string) => rpc('hostMcp.tools', { name: 'hikoo-secretary' }, caller(id)),
    state: (id: string) => secretary(id, 'get'), start: (id: string) => secretary(id, 'session.start'),
    bind: (id: string, ...workspaceIds: string[]) => secretary(id, 'setGroups', { workspaceIds }),
    failResume: (code: string) => { resumeError = code; } };
}
