import { strict as assert } from 'node:assert';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { workspacePaths, type Document } from '@hikoo-core/ai-scroll-spec';
import { asAiHasWrittenPlugin, createAsAiHasWrittenPlugin } from './plugin.js';
import { Secretary, type SecretaryApproval, type SecretarySummary } from './secretary.js';
import { ACTION_REGISTRY, executeSecretaryAction } from './secretary-actions.js';
import { SecretarySlot } from './secretary-session.js';
import { GroupStore } from './store.js';
import { fixtureHost, secretaryFixture, secretaryGroup } from '../testing/groups.js';

const enabledPlugin = createAsAiHasWrittenPlugin({ historianMode: 'enabled' });

test('secretary actions enforce grants, protect credentials and reuse approval execution', { timeout: 5000 }, async t => {
  const marketParams = { refresh: true };
  const marketHost = fixtureHost((method, params, capability, pluginId) => [capability, method, params, pluginId]);
  assert.deepEqual(await executeSecretaryAction({ host: marketHost, configureSelf: async () => assert.fail(), callLocal: () => assert.fail() },
    ACTION_REGISTRY.get('market.list')!, marketParams, { secretaryId: 'aster', secretaryName: 'Aster', isChief: true }),
  ['market', 'market.list', marketParams, 'hikoo.market']);
  const f = await secretaryFixture(t, { aster: { patrolIntervalMinutes: 1 }, beryl: {} }, undefined, enabledPlugin);
  const id = (await f.start('aster')).session.recordId!;
  const configure = t.mock.method(Secretary.prototype, 'configure'), timers = t.mock.method(globalThis, 'setInterval');
  const edit = (settings: Document) => f.secretary('aster', 'configure', settings);
  const invoke = <Result = unknown>(action: string, params?: Document, reason?: string) =>
    f.tool<{ approval: SecretaryApproval; result: Result }>(id, 'invoke_hikoo_action', { action, params, reason });
  const groupIds = async () => (await invoke<{ groups: { workspaceId: string }[] }>('groups.list')).result.groups.map(group => group.workspaceId).sort();
  const approve = (id: string) => f.secretary<{ approval: SecretaryApproval }>('aster', 'approvals.approve', { id });
  const denied = (code: string, details: Document = {}) => ({ code: 'FORBIDDEN', details: { code, ...details } });
  const catalog = await f.tool<{ enabledDomains: string[]; disabledDomains: string[] }>(id, 'list_hikoo_actions');
  assert.deepEqual(catalog.enabledDomains, ['selfAndPreferences', 'groupOperations', 'knowledgeAndArchive']);
  assert.deepEqual(catalog.disabledDomains, ['workspaceAndRepos', 'aiInfraAndTooling', 'channelsAndPlugins']);
  const ws = { workspaceId: 'main' };
  await f.bind('aster', ws.workspaceId);
  const [legacy, rejectable] = await Promise.all(['Old message', 'Reject message'].map(text =>
    f.tool<{ approval: SecretaryApproval }>(id, 'propose_group_message', { ...ws, text })));
  await edit({ permissions: { groupOperations: false, aiInfraAndTooling: true } });
  const service = configure.mock.calls[0].this as Secretary;
  const groupReads = t.mock.method(GroupStore.prototype, 'workspaceGroup');
  assert.deepEqual([await service.runPatrolCheck('aster'), groupReads.mock.callCount()], [false, 0]);
  assert.equal((await approve(legacy.approval.id)).approval.status, 'failed');
  assert.equal((await f.secretary<{ approval: SecretaryApproval }>('aster', 'approvals.reject', { id: rejectable.approval.id })).approval.status, 'rejected');
  for (const settings of [{ permissions: { groupOperations: true } }, { approvalMode: 'auto-all' }, { enabled: false }] as const) {
    await assert.rejects(invoke('self.configure', settings), denied('SECRETARY_META_LOCKED'));
    await assert.rejects(service.configure('aster', settings, { actor: 'secretary' }), denied('SECRETARY_META_LOCKED'));
  }
  for (const [tool, params] of Object.entries({ list_groups: {}, list_setup_resources: {}, propose_create_group: {},
    decide_team_proposal: { ...ws, proposalId: 'draft', approve: true }, read_group_context: ws, read_group_doc: { ...ws, name: 'note.md' },
    read_member_context: { ...ws, memberId: 'lead' }, search_member_context: { ...ws, query: 'note' },
    propose_group_message: { ...ws, text: 'draft' }, propose_progress_update: { ...ws, clear: true },
    escalate_to_user: { ...ws, summary: 'note' }, prepare_restart: { handoffNote: 'note' }, manage_group_member: { ...ws, memberId: 'lead', action: 'start' },
  })) await assert.rejects(f.tool(id, tool, params), denied('PERMISSION_DOMAIN_DISABLED', { domain: 'groupOperations' }));
  await assert.rejects(invoke('workspaces.list'), denied('PERMISSION_DOMAIN_DISABLED', { domain: 'workspaceAndRepos' }));
  for (const action of ['channels.secret.reveal', 'gateways.secret.reveal']) await assert.rejects(invoke(action), { code: 'FORBIDDEN', details: { code: 'SECRETARY_ACTION_DENIED', action } });
  await edit({ permissions: { groupOperations: true } });
  const { approval: patrol } = await invoke('self.configure', { patrolIntervalMinutes: 15 });
  assert.equal((await approve(patrol.id)).approval.status, 'approved');
  assert.ok(timers.mock.calls.some(call => call.arguments[1] === 900_000)); assert.equal((await f.state('aster')).config.patrolIntervalMinutes, 15);
  const outside = { workspaceId: 'other' };
  await f.workspace(outside.workspaceId, { secretaryId: 'aster' });
  const scope = t.mock.getter(SecretarySlot.prototype, 'runningEscalation', () => ({ ...ws, groupName: 'Project', escalatedId: 'cycle', escalateMinutes: 1 }));
  await assert.rejects(invoke('groups.get', outside), { code: 'FORBIDDEN', message: /triggering group/ });
  assert.deepEqual(await groupIds(), [ws.workspaceId]);
  scope.mock.restore();
  await f.bind('aster', ws.workspaceId);
  assert.equal((await invoke<typeof outside>('groups.get', outside)).result.workspaceId, outside.workspaceId);
  assert.deepEqual(await groupIds(), [ws.workspaceId, outside.workspaceId]);
  const { approval: send } = await invoke('chat.send', { ...ws, text: 'Secretary update' }), starts = f.called('sessions.open').length;
  assert.equal((await approve(send.id)).approval.status, 'approved');
  const { events } = await f.rpc<{ events: Document[] }>('chat.list', ws), messages = events.filter(event => event.type === 'message');
  assert.deepEqual(messages.map(m => [m.from, m.xSecretary, m.mentions]), [['secretary', { id: 'aster', name: 'aster' }, ['lead']]]);
  assert.equal(f.called('sessions.open').length, starts);
  const token = 'sample-private-value', params = { id: 'fixture', document: { proxy: { url: 'http://proxy-user:' + token + '@proxy.invalid/?token=' + token } } };
  const { approval } = await invoke('gateways.save', params, token);
  const saved = await readFile(join(f.dir, 'items', 'aster', 'approvals.json'), 'utf8');
  assert.ok(approval.governedAction?.hasEphemeralSecret && saved.includes('%5BREDACTED%5D') && !saved.includes(token) && !saved.includes('proxy-user'));
  await edit({ permissions: { aiInfraAndTooling: false } }); await assert.rejects(approve(approval.id), denied('PERMISSION_DOMAIN_DISABLED', { domain: 'aiInfraAndTooling' }));
  await edit({ permissions: { aiInfraAndTooling: true } }); assert.equal((await approve(approval.id)).approval.status, 'approved');
  assert.deepEqual(f.called('secretary.delegate')[0].params, params);
  assert.ok((await f.state('aster')).chat.some(row => row.kind === 'action-result' && row.text.includes('保存网关')));
  const { host } = groupReads.mock.calls[0].this as GroupStore, call = host.callCapability;
  t.mock.method(host, 'callCapability', async (capability: string, method: string, p: Document = {}, options?: Parameters<typeof call>[3]) => {
    if (method === 'secretary.delegate' && p.method === 'gateways.listModels') return { ok: true, models: [{ id: 'atlas' }], authorization: token };
    if (method === 'secretary.delegate' && p.method === 'gateways.test') return { ok: false, errorCode: 'GATE_DOWN', message: 'Unavailable' };
    return call(capability, method, p, options);
  });
  const { approval: list } = await invoke('gateways.listModels', { id: 'fixture' });
  assert.deepEqual((await approve(list.id)).approval.result, { summary: '1 个模型（atlas）。',
    data: { ok: true, models: [{ id: 'atlas' }], authorization: '[REDACTED]' } });
  const { approval: check } = await invoke('gateways.test', { id: 'fixture' }), failed = (await approve(check.id)).approval;
  assert.deepEqual([failed.status, failed.result?.error], ['failed', 'GATE_DOWN：Unavailable']);
  const { approval: clear } = await invoke('gateways.save', { id: 'fixture', clearApiKey: true, clearProxyAuth: true });
  await f.reload(); assert.equal((await approve(clear.id)).approval.status, 'approved');
  await assert.rejects(f.secretary('aster', 'delete'), { code: 'CONFLICT', details: { code: 'CHIEF_SECRETARY_HANDOFF_REQUIRED' } });
  const old = await Promise.all([invoke('gateways.save', { id: 'fixture', clearApiKey: true }), invoke('echoes.sources.save')]);
  await f.secretary('beryl', 'setChief'); await f.reload();
  assert.deepEqual([(await f.state('aster')).isChief, (await f.state('beryl')).isChief], [false, true]);
  for (const { approval } of old) await assert.rejects(approve(approval.id), denied('CHIEF_SECRETARY_REQUIRED', { action: approval.governedAction?.action }));
  for (const { approval: { id } } of old) assert.equal((await f.secretary<{ approval: SecretaryApproval }>('aster', 'approvals.reject', { id })).approval.status, 'rejected');
  await f.bind('beryl', outside.workspaceId);
  for (const [action, params] of [['gateways.list', {}], ['preferences.get', {}], ['echoes.list', {}],
    ['self.configure', { secretaryId: 'beryl' }], ['groups.get', outside], ['groups.historian.get', outside],
    ['historian.jobs.start', { ...ws, targetTier: 'global' }]] as const) await assert.rejects(invoke(action, params), denied('CHIEF_SECRETARY_REQUIRED', { action }));
  const limited = await f.tool<typeof catalog & { actions: { action: string }[] }>(id, 'list_hikoo_actions');
  assert.deepEqual(limited.enabledDomains, catalog.enabledDomains); assert.ok(!limited.actions.some(({ action }) => action === 'preferences.get' || action.startsWith('echoes.')));
  assert.deepEqual(await groupIds(), [ws.workspaceId]);
  assert.deepEqual(Object.keys((await invoke<{ workspaceNames: Document }>('historian.knowledge.list')).result.workspaceNames), [ws.workspaceId]);
});

test('coming-soon hides historian actions and blocks stale approvals without affecting Echoes actions', async t => {
  const secretaryId = 'aster', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } }, undefined, enabledPlugin);
  await f.bind(secretaryId, workspaceId);
  const recordId = (await f.start(secretaryId)).session.recordId!;
  const list = async () => (await f.tool<{ actions: { action: string }[] }>(recordId, 'list_hikoo_actions',
    { domain: 'knowledgeAndArchive' })).actions.map(({ action }) => action);
  const invoke = (action: string, params: Document = {}) =>
    f.tool<{ approval: SecretaryApproval; applied: boolean }>(recordId, 'invoke_hikoo_action', { action, params });
  const enabled = await list();
  const blocked = ['groups.historian.get', 'groups.historian.run', 'historian.jobs.start', 'echoes.historian.run', 'echoes.knowledge.read'];
  for (const action of [...blocked, 'echoes.list', 'echoes.handoff.prepare', 'echoes.continue']) assert.ok(enabled.includes(action), action);
  const { approval } = await invoke('groups.historian.run', { workspaceId });
  const approvalsPath = join(f.dir, 'items', secretaryId, 'approvals.json'), saved = await readFile(approvalsPath);
  await f.reload(false, asAiHasWrittenPlugin);

  assert.deepEqual(await list(), enabled.filter(action =>
    !['groups.historian.', 'historian.', 'echoes.historian.', 'echoes.knowledge.'].some(prefix => action.startsWith(prefix))));
  const denied = (action: string) => ({ code: 'FORBIDDEN', details: { code: 'SECRETARY_ACTION_DENIED', action } });
  for (const action of blocked) await assert.rejects(invoke(action, { workspaceId }), denied(action));
  await assert.rejects(f.secretary(secretaryId, 'approvals.approve', { id: approval.id }), denied('groups.historian.run'));
  assert.deepEqual(await readFile(approvalsPath), saved);
  assert.equal((await invoke('echoes.list')).applied, true);
});

test('a hidden historian approval survives rotation and blocks again when historian mode is enabled', async t => {
  const secretaryId = 'aster', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } }, undefined, enabledPlugin);
  await f.bind(secretaryId, workspaceId);
  const recordId = (await f.start(secretaryId)).session.recordId!;
  const propose = async (record: string, action: string, params: Document) =>
    (await f.tool<{ approval: SecretaryApproval }>(record, 'invoke_hikoo_action', { action, params })).approval;
  const old = await propose(recordId, 'groups.historian.run', { workspaceId });
  const approvalsPath = join(f.dir, 'items', secretaryId, 'approvals.json'), saved = await readFile(approvalsPath);
  const rotate = () => f.secretary(secretaryId, 'session.rotate');
  const assertPending = async (ids: string[]) => {
    const { secretaries: [summary] } = await f.rpc<{ secretaries: SecretarySummary[] }>('secretary.list');
    const detail = await f.state(secretaryId);
    assert.equal(summary.pendingApprovals, ids.length);
    assert.equal(detail.pendingApprovals, ids.length);
    assert.deepEqual(detail.approvals.map(row => row.id), ids);
  };

  await f.reload(false, asAiHasWrittenPlugin);
  await assertPending([]);
  const { session } = await rotate();
  assert.ok(session.recordId && session.recordId !== recordId);
  assert.deepEqual(await readFile(approvalsPath), saved);
  const other = await propose(session.recordId, 'chat.send', { workspaceId, text: 'Ordinary group message' });
  await assertPending([other.id]);
  await assert.rejects(rotate(), { code: 'BUSY' });
  await f.secretary(secretaryId, 'approvals.reject', { id: other.id });

  await f.reload(false, enabledPlugin);
  await assertPending([old.id]);
  await assert.rejects(rotate(), { code: 'BUSY' });
});

test('default secretary identity and group unbinding work without the workspaces plugin', async t => {
  const f = await secretaryFixture(t, { assistant: { harness: null } }), secretaryId = 'assistant', workspaceId = 'standalone';
  await assert.rejects(f.secretary(secretaryId, 'configure', { identity: 'worker', harness: 'test-cli' }), { code: 'INVALID_ARGUMENT' });
  const { config } = await f.secretary(secretaryId, 'configure', { identity: null, harness: 'test-cli' });
  assert.deepEqual([config.identity, config.harness], [undefined, 'test-cli']);
  await f.start(secretaryId); assert.equal(f.called('sessions.open').at(-1)?.harness, 'test-cli');
  const rootPath = join(dirname(f.root), workspaceId);
  await mkdir(rootPath);
  await f.rpc('groups.create', { workspace: { id: workspaceId, name: workspaceId, rootPath }, group: { ...secretaryGroup, secretaryId } });
  const { id: sessionId } = await f.rpc<{ id: string }>('members.start', { workspaceId, memberId: 'lead' });
  await f.rpc('groups.delete', { workspaceId }); assert.equal(f.called('harness.closeSession').at(-1)?.sessionId, sessionId);
  await assert.rejects(readFile(workspacePaths(rootPath).group), { code: 'ENOENT' });
  assert.ok(await readFile(workspacePaths(rootPath).workspace, 'utf8'));
});
