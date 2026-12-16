import { strict as assert } from 'node:assert';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  forbidden, HISTORIAN_COMING_SOON_CODE, type HistorianJobSnapshot, type KnowledgeEntryDetail, type KnowledgeEntrySummary,
  type PluginInstance, type RpcCallContext,
} from '@hikoo-core/ai-law-contracts';
import { createWorkspace, workspacePaths, writeGlobalHistorianConfig, writeResource } from '@hikoo-core/ai-scroll-spec';
import { capabilityStub, fixtureContext, fixtureRpc, groupFixture, until } from '../testing/groups.js';
import type { GroupHistorianGetResponse, HistorianConfigStateResponse } from './historian.js';
import { asAiHasWrittenPlugin, createAsAiHasWrittenPlugin } from './plugin.js';

const enabledPlugin = createAsAiHasWrittenPlugin({ historianMode: 'enabled' });

test('historian RPCs share configuration, scope knowledge, and refuse late writes to cleaned workspaces', async t => {
  let app: PluginInstance | undefined;
  t.after(() => app?.dispose?.());
  const { base, home, root, workspaceId, store: { host }, caller } = await groupFixture(t, null);
  const backup = host.callCapability.bind(host), second = join(base, 'second');
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (method === 'sessions.open') return { id: 'scribe' };
    if (method === 'harness.send') return { accepted: true, complete: true, text: '# Draft' };
    return backup(capability, method, params, pluginId ? { pluginId } : undefined);
  });
  await mkdir(second);
  for (const [id, path] of [[workspaceId, root], ['second', second]])
    await createWorkspace(home, { id, name: id, rootPath: path, repos: [{ id: 'repo', path }] });
  await writeResource(home, 'harness', 'scribe', { id: 'scribe', targetId: 'test-cli', entryPath: process.execPath, specVersion: '1' });
  app = await enabledPlugin.activate(fixtureContext(home, host, base));
  const rpc = fixtureRpc(() => app!), settings = { workspaceId: 'second' };
  const sources = [{ id: 'record', kind: 'session', title: 'Recording', content: 'A decision to retain.' }];
  const enqueue = (c: RpcCallContext) => rpc<{ jobId: string }>('historian.jobs.enqueueEchoes', { sources, ...settings }, c);
  const echoes: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.echoes-of-ai' };
  for (const actor of [caller('lead'), { ...echoes, callerId: 'other' }])
    await assert.rejects(enqueue(actor), { code: 'FORBIDDEN' });
  await assert.rejects(enqueue(echoes), { code: 'FAILED_PRECONDITION', details: { code: 'HISTORIAN_IDENTITY_REQUIRED' } });
  const global = { enabled: true, harnessId: 'scribe', promptOnClose: true, repoDocsRelPath: 'docs/decisions' };
  const config = (patch: typeof global) => rpc<HistorianConfigStateResponse>('historian.config.saveGlobal', patch);
  const set = (mode: string, override?: { promptOnClose: boolean; repoDocsRelPath: string }) =>
    rpc('historian.config.saveWorkspace', { ...settings, mode, override });
  const get = () => rpc<GroupHistorianGetResponse>('groups.historian.get', settings);
  const save = (params: Record<string, unknown>) => rpc<HistorianConfigStateResponse>('historian.config.save', params);
  assert.equal((await save({ scope: 'global', ...global })).global.repoDocsRelPath, global.repoDocsRelPath);
  assert.equal((await get()).mode, 'inherit');
  await assert.rejects(save({ scope: 'global', ...global, identityId: 'conflicting' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(save({ scope: 'workspace', ...settings, enabled: false }), { code: 'INVALID_ARGUMENT' });
  assert.equal((await get()).mode, 'inherit');
  await save({ scope: 'workspace', ...settings, mode: 'override', override: { promptOnClose: false, repoDocsRelPath: 'notes' } });
  const overridden = await get();
  assert.deepEqual([overridden.mode, overridden.promptOnClose, overridden.effectiveConfig.repoDocsRelPath], ['override', false, 'notes']);
  await set('disabled'); assert.equal((await get()).enabled, false);
  await set('inherit'); assert.equal((await get()).effectiveConfig.repoDocsRelPath, global.repoDocsRelPath);
  assert.equal((await config({ ...global, repoDocsRelPath: '' })).global.repoDocsRelPath, undefined);
  const note = { relativePath: 'decision.md' }, scopes = [workspaceId, settings.workspaceId].flatMap(workspaceId => [
    { workspaceId, tier: 'workspace' }, { workspaceId, tier: 'repo', repoId: 'repo' }]);
  for (const scope of scopes)
    await rpc('historian.knowledge.save', { ...scope, ...note, content: '# ' + scope.workspaceId + ' ' + scope.tier });
  for (const scope of scopes)
    assert.equal((await rpc<KnowledgeEntryDetail>('historian.knowledge.read', { ...scope, ...note })).title, scope.workspaceId + ' ' + scope.tier);
  assert.equal((await rpc<{ entries: KnowledgeEntrySummary[] }>('historian.knowledge.list', { query: 'decision' })).entries.length, 4);
  const { jobId } = await enqueue(echoes);
  await until(async () => (await rpc<HistorianJobSnapshot>('historian.jobs.get', { jobId })).state === 'ready');
  await rm(workspacePaths(second).hikoo, { recursive: true });
  for (const scope of scopes.filter(scope => scope.workspaceId === settings.workspaceId))
    await assert.rejects(rpc('historian.jobs.saveDraft', { ...scope, jobId, relativePath: 'late.md' }), { details: { code: 'WORKSPACE_NOT_FOUND' } });
  await assert.rejects(stat(workspacePaths(second).hikoo), { code: 'ENOENT' });
  assert.ok((await stat(second)).isDirectory());
});

test('historian resolves session locators through Echoes before starting a job', async t => {
  const { base, home, workspaceId, store: { host }, caller } = await groupFixture(t, null);
  const providerId = 'hikoo.echoes-of-ai';
  const filters = { query: 'decision', sourceKind: 'workspace', workspaceId, targetId: 'codex-cli' };
  const locator = { echoKey: 'rec:record', workspaceId, memberId: 'lead', recordId: 'record' };
  const source = { id: locator.echoKey, kind: 'session', title: 'Recording', content: 'A decision to retain.' };
  const listed = { items: [locator], tags: [], warnings: [] };
  const denied = forbidden('Archive method access denied.');
  let archiveMethods: string[] | undefined;
  let archiveDenied = false;
  const providers = host.listCapabilityProviders.bind(host);
  host.listCapabilityProviders = name => name === 'sessions.archive' && archiveMethods
    ? [{ pluginId: providerId, capability: { name, version: 1, methods: archiveMethods } }] : providers(name);
  const backup = host.callCapability.bind(host);
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (method === 'echoes.list' || method === 'echoes.historian.collectSources') {
      assert.deepEqual([capability, pluginId], ['sessions.archive', providerId]);
      if (archiveDenied || !archiveMethods?.includes(method)) throw denied;
      assert.deepEqual(params, method === 'echoes.list' ? filters : { sources: [locator] });
      return method === 'echoes.list' ? listed : [source];
    }
    if (method === 'sessions.open') return { id: 'scribe' };
    if (method === 'harness.send') {
      assert.match(String(params.text), /A decision to retain\./);
      return { accepted: true, complete: true, text: '# Draft' };
    }
    return backup(capability, method, params, pluginId ? { pluginId } : undefined);
  });
  const app = await enabledPlugin.activate(fixtureContext(home, host, base));
  t.after(() => app.dispose?.());
  const rpc = fixtureRpc(() => app);
  const selection = { sessionLocators: [locator] };
  const list = () => rpc('historian.echoes.list', filters);
  const enqueue = () => rpc<{ jobId: string }>('historian.jobs.enqueueEchoes', selection);
  for (const actor of [caller('lead'), { callerKind: 'plugin', callerId: 'other' } as const]) {
    await assert.rejects(rpc('historian.echoes.list', filters, actor), { code: 'FORBIDDEN' });
    await assert.rejects(rpc('historian.jobs.enqueueEchoes', selection, actor), { code: 'FORBIDDEN' });
  }
  await assert.rejects(rpc('historian.jobs.enqueueEchoes', { ...selection, sources: [source] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(rpc('historian.jobs.enqueueEchoes', { sessionLocators: [] }), { code: 'INVALID_ARGUMENT' });
  const unavailable = {
    code: 'FAILED_PRECONDITION', details: { code: 'ECHOES_UNAVAILABLE' }, message: /启用或升级.*历史会话提炼/u,
  };
  for (const methods of [['echoes.readMemberContext', 'echoes.searchWorkspace'], undefined]) {
    archiveMethods = methods;
    await assert.rejects(list(), unavailable);
    await assert.rejects(enqueue(), unavailable);
  }
  assert.deepEqual((await rpc<{ jobs: unknown[] }>('historian.jobs.list')).jobs, []);

  archiveMethods = ['echoes.list', 'echoes.historian.collectSources'];
  archiveDenied = true;
  await assert.rejects(list(), error => error === denied);
  await assert.rejects(enqueue(), error => error === denied);
  archiveDenied = false;
  await writeResource(home, 'harness', 'scribe', { id: 'scribe', targetId: 'test-cli', entryPath: process.execPath, specVersion: '1' });
  await rpc('historian.config.saveGlobal', { harnessId: 'scribe' });
  assert.deepEqual(await list(), listed);
  const { jobId } = await enqueue();
  const get = () => rpc<HistorianJobSnapshot>('historian.jobs.get', { jobId });
  await until(async () => (await get()).state === 'ready');
  assert.deepEqual([(await get()).sourceKind, (await get()).targetTier], ['echoes', 'global']);
});

test('the default historian mode blocks generation and writes and enabled mode resumes saved schedules', async t => {
  let app: PluginInstance | undefined;
  t.after(() => app?.dispose?.());
  const { base, home, root, workspace, workspaceId, store: { host }, emit, caller } = await groupFixture(t, null);
  const autoIntervalMinutes = 7, harnessId = 'scribe', workspaceParams = { workspaceId };
  const config = { specVersion: '1', enabled: true, autoIntervalMinutes, harnessId, promptOnClose: true } as const;
  await createWorkspace(home, workspace);
  await writeGlobalHistorianConfig(home, config);
  await writeResource(home, 'harness', harnessId, { id: harnessId, targetId: 'test-cli', entryPath: process.execPath, specVersion: '1' });
  const { docs } = workspacePaths(root), file = join(docs, '001-existing.md'), note = Buffer.from('# Existing\n\nKeep this decision.\n');
  await mkdir(docs, { recursive: true });
  await writeFile(file, note);

  const ticks: (() => void)[] = [], schedule = setInterval;
  t.mock.method(globalThis, 'setInterval', (callback: () => void, ms: number) => {
    if (ms === autoIntervalMinutes * 60_000) ticks.push(callback);
    return schedule(callback, ms);
  });
  const backup = host.callCapability.bind(host), modelCalls: string[] = [];
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (method === 'sessions.open' || method === 'harness.send' || method === 'echoes.historian.collectSources') modelCalls.push(method);
    if (method === 'sessions.open') return { id: 'scribe-session' };
    if (method === 'harness.send') return { accepted: true, complete: true, text: '# Scheduled decision' };
    return backup(capability, method, params, pluginId ? { pluginId } : undefined);
  });
  const context = fixtureContext(home, host, base), rpc = fixtureRpc(() => app!);
  const unavailable = { code: 'FAILED_PRECONDITION', details: { code: HISTORIAN_COMING_SOON_CODE } };
  const entry = { workspaceId, tier: 'workspace', relativePath: '001-existing.md' };
  const locator = { sessionLocators: [{ echoKey: 'rec:existing' }] };
  app = await asAiHasWrittenPlugin.activate(context);
  emit('opendata.changed', { kind: 'workspace' });
  await assert.rejects(rpc('groups.historian.run', workspaceParams, caller('lead')), { code: 'FORBIDDEN' });
  for (const [method, params] of [
    ['groups.historian.run', workspaceParams],
    ['historian.jobs.start', { ...workspaceParams, targetTier: 'workspace' }],
    ['historian.jobs.saveDraft', { ...entry, jobId: 'old-job' }],
    ['historian.jobs.cancel', { jobId: 'old-job' }],
    ['historian.config.save', { scope: 'global', enabled: false }],
    ['historian.config.saveGlobal', { enabled: false }],
    ['historian.config.saveWorkspace', { ...workspaceParams, mode: 'disabled' }],
    ['historian.knowledge.save', { ...entry, mode: 'overwrite', content: '# Replaced' }],
  ] as const) await assert.rejects(rpc(method, params), unavailable);
  await assert.rejects(rpc('historian.jobs.enqueueEchoes', locator,
    { callerKind: 'plugin', callerId: 'hikoo.echoes-of-ai' }), unavailable);
  assert.equal(ticks.length, 0);
  assert.deepEqual((await rpc<{ jobs: unknown[] }>('historian.jobs.list')).jobs, []);
  assert.deepEqual(modelCalls, []);
  assert.deepEqual(await readFile(file), note);

  await app.dispose?.();
  app = await enabledPlugin.activate(context);
  await until(() => ticks.length === 1);
  ticks[0]();
  await until(async () => {
    const status = await rpc<GroupHistorianGetResponse>('groups.historian.get', workspaceParams);
    return Boolean(status.lastRunAt) && !status.running;
  });
  const { entries } = await rpc<{ entries: KnowledgeEntrySummary[] }>('historian.knowledge.list', { workspaceId, tier: 'workspace' });
  assert.ok(entries.some(({ title }) => title === 'Scheduled decision'));
  const { jobId } = await rpc<{ jobId: string }>('groups.historian.run', workspaceParams);
  await until(async () => (await rpc<HistorianJobSnapshot>('historian.jobs.get', { jobId })).state === 'ready');
  assert.deepEqual(modelCalls, ['sessions.open', 'harness.send', 'sessions.open', 'harness.send']);
  assert.deepEqual(await readFile(file), note);
});
