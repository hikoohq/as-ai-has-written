import { strict as assert } from 'node:assert';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { workspacePaths, type Document } from '@hikoo-core/ai-scroll-spec';
import { asAiHasWrittenPlugin, createAsAiHasWrittenPlugin } from './plugin.js';
import { Secretary, type SecretaryApproval, type SecretarySummary } from './secretary.js';
import { ACTION_REGISTRY, executeSecretaryAction } from './secretary-actions.js';
import { SecretarySlot } from './secretary-session.js';
import { IdleWatcher } from './idle-watch.js';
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

test('patrol and idle checks manage only eligible members within their approved group', { timeout: 8000 }, async t => {
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all' }, beryl: {} });
  const recordId = (await f.start('aster')).session.recordId!;
  await f.bind('aster', 'main');
  await f.workspace('other', { secretaryId: 'beryl' });
  assert.equal((await f.state('aster')).isChief, true);
  let patrol = true, idle = false;
  t.mock.getter(SecretarySlot.prototype, 'runningPatrol', () => patrol);
  t.mock.getter(SecretarySlot.prototype, 'runningEscalation', () => idle
    ? { workspaceId: 'main', groupName: 'Project', escalatedId: 'cycle', escalateMinutes: 1 } : undefined);
  const helper = { ...secretaryGroup.members[0], id: 'helper', name: 'Helper' };
  const updateHelper = (disabled: boolean) => f.rpc('groups.update', { workspaceId: 'main',
    group: { ...secretaryGroup, secretaryId: 'aster', members: [...secretaryGroup.members, { ...helper, disabled }] } });
  await updateHelper(false);
  const target = { workspaceId: 'main', memberId: helper.id };
  const manage = (workspaceId: string, action: 'start' | 'stop' = 'start') =>
    f.tool<{ sessionId?: string; stopped?: boolean }>(recordId, 'manage_group_member', { ...target, workspaceId, action });
  const notify = t.mock.method(IdleWatcher.prototype, 'notifyActivity');
  const effects = () => [notify.mock.callCount(), f.called('sessions.openMember').length, f.called('harness.closeSession').length];
  const refused = async (action: 'start' | 'stop' = 'start') => {
    const before = effects();
    await assert.rejects(manage('main', action), {
      code: 'FORBIDDEN', message: 'Background group control requires an enabled member with an unexpected exit or queued delivery in an active group.',
    });
    assert.deepEqual(effects(), before);
  };
  const start = async () => (await f.rpc<{ id: string }>('members.start', target)).id;
  const exit = (id: string, reason: string) => {
    assert.equal(f.live.delete(id), true);
    f.emit(id, { type: 'session-closed', reason });
  };

  const healthy = await start();
  await refused('stop');
  exit(healthy, 'Claude Code process exited (code=0, signal=null)');
  await refused();
  await start();
  await f.rpc('members.stop', target);
  await refused();
  await updateHelper(true);
  await refused();
  await updateHelper(false);
  exit(await start(), 'Adapter process exited.');
  const recovered = (await manage('main')).sessionId;
  assert.ok(recovered);
  await assert.rejects(manage('other'), { code: 'FORBIDDEN', message: 'Patrol is limited to the primary secretary.' });

  patrol = false;
  idle = true;
  exit(recovered, 'Adapter process exited.');
  assert.equal((await manage('main', 'stop')).stopped, true);
  await f.rpc('chat.send', { workspaceId: 'main', text: 'Queued for helper', mentions: [helper.id] });
  const context = await f.tool<{ members: { memberId: string; state: string; queued: number }[] }>(
    recordId, 'read_group_context', { workspaceId: 'main' });
  const waiting = context.members.find(member => member.memberId === helper.id);
  assert.deepEqual([waiting?.state, waiting?.queued], ['stopped', 1]);
  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'paused' });
  await refused();
  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'active' });
  assert.ok((await manage('main')).sessionId);
  await assert.rejects(manage('other'), { code: 'FORBIDDEN', message: 'Idle checks are scoped to the triggering group.' });

  for (const [approvalMode, isPatrol] of [['manual', true], ['auto-routine', false]] as const) {
    await f.secretary('aster', 'configure', { approvalMode });
    patrol = isPatrol;
    idle = !isPatrol;
    await assert.rejects(manage('main', 'stop'), { code: 'FORBIDDEN', message: 'Autonomous group control is required.' });
  }
});

test('market actions preview and install through secretary governance', async t => {
  const pin = { id: 'skills/notes', version: '1.2.3', commit: 'a'.repeat(40) };
  const previewId = 'b'.repeat(64);
  const params = { ...pin, previewId, options: { keepExisting: [pin.id] } };
  const stale = { code: 'PREVIEW_CHANGED', message: '本机资源或安装选择已变化，请重新预览。' };
  const calls: unknown[][] = [];
  let installResult: { ok: true } | { ok: false; error: typeof stale } = { ok: true };
  const market = fixtureHost((method, params, capability, pluginId) => {
    calls.push([capability, method, params, pluginId]);
    return method === 'market.preview' ? { previewId } : installResult;
  });
  const permissions = { channelsAndPlugins: true };
  const f = await secretaryFixture(t, { aster: { approvalMode: 'manual', permissions }, beryl: { permissions } }, undefined, {
    ...asAiHasWrittenPlugin,
    activate(context) {
      return asAiHasWrittenPlugin.activate({ ...context, host: {
        ...context.host,
        callCapability: (capability, ...args) =>
          (capability === 'market' ? market : context.host).callCapability(capability, ...args),
      } });
    },
  });
  const chief = (await f.start('aster')).session.recordId!, other = (await f.start('beryl')).session.recordId!;
  const list = (record: string) => f.tool<{ actions: { action: string; level: string }[] }>(
    record, 'list_hikoo_actions', { domain: 'channelsAndPlugins', query: 'market.' });
  const invoke = (action: string, params: Document, reason?: string, record = chief) =>
    f.tool<{ approval?: SecretaryApproval; applied?: boolean; result?: unknown }>(
      record, 'invoke_hikoo_action', { action, params, reason });
  const install = (params: Document, reason?: string) => invoke('market.install', params, reason);
  const configure = (settings: Document) => f.secretary('aster', 'configure', settings);
  const approve = (id: string) => f.secretary<{ approval: SecretaryApproval }>('aster', 'approvals.approve', { id });
  const denied = (code: string, details: Document = {}) => ({ code: 'FORBIDDEN', details: { code, ...details } });
  const permissionDisabled = { permissions: { channelsAndPlugins: false } };
  const disabled = denied('PERMISSION_DOMAIN_DISABLED', { domain: 'channelsAndPlugins' });

  const { actions } = await list(chief);
  assert.equal(actions.find(row => row.action === 'market.preview')?.level, 'read');
  assert.equal(actions.find(row => row.action === 'market.install')?.level, 'high');
  assert.deepEqual((await list(other)).actions, []);
  await configure(permissionDisabled);
  for (const [action, input] of [['market.preview', pin], ['market.install', params]] as const) {
    await assert.rejects(invoke(action, input, undefined, other), denied('CHIEF_SECRETARY_REQUIRED', { action }));
    await assert.rejects(invoke(action, input), disabled);
  }
  await configure({ permissions });

  await assert.rejects(install(pin), { code: 'INVALID_ARGUMENT', message: /market\.preview/ });
  for (const [input, message] of [
    [{ previewId: 'B'.repeat(64) }, /market\.preview/],
    [{ previewId: 'b'.repeat(63) }, /market\.preview/],
    [{ id: 'skills/notes/extra' }, /id in/],
    [{ id: 'skills/no\u0085tes' }, /id in/],
    [{ version: '1.2.3\n' }, /version/],
    [{ commit: 'A'.repeat(40) }, /commit/],
  ] as const) await assert.rejects(install({ ...params, ...input }), { code: 'INVALID_ARGUMENT', message, details: undefined });
  await assert.rejects(install(params), { code: 'INVALID_ARGUMENT', message: /non-empty reason/ });
  await assert.rejects(install(params, ' \t '), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(calls, []);
  assert.equal((await f.state('aster')).pendingApprovals, 0);

  assert.deepEqual(await invoke('market.preview', pin), { applied: true, result: { previewId } });
  const reason = '为项目组增配笔记技能';
  const { approval } = await install(params, reason);
  assert.ok(approval?.governedAction?.paramsPreview);
  assert.deepEqual([approval.kind, approval.status, approval.summaryText, approval.reason],
    ['governed-action', 'pending', '安装市场资源：skills/notes@1.2.3', reason]);
  assert.deepEqual(JSON.parse(approval.governedAction.paramsPreview), params);
  assert.deepEqual(calls, [['market', 'market.preview', pin, 'hikoo.market']]);
  assert.equal((await approve(approval.id)).approval.status, 'approved');
  assert.deepEqual(calls.at(-1), ['market', 'market.install', params, 'hikoo.market']);
  assert.ok((await f.state('aster')).chat.some(row => row.kind === 'action-result' &&
    row.text.includes('安装市场资源：skills/notes@1.2.3') && row.text.includes('已执行')));

  await configure({ approvalMode: 'auto-routine' });
  const apiKey = 'sample-private-market-key';
  const privateParams = { ...params, options: { providers: { 'provider-presets/sample': { apiKey } } } };
  const { approval: waiting } = await install(privateParams);
  assert.ok(waiting?.governedAction?.hasEphemeralSecret && waiting.governedAction.paramsPreview);
  assert.equal(waiting.status, 'pending');
  const review = JSON.parse(waiting.governedAction.paramsPreview);
  assert.deepEqual([review.previewId, review.options.providers['provider-presets/sample'].apiKey], [previewId, '[REDACTED]']);
  assert.ok(!(await readFile(join(f.dir, 'items', 'aster', 'approvals.json'), 'utf8')).includes(apiKey));
  installResult = { ok: false, error: stale };
  const { approval: failed } = await approve(waiting.id);
  assert.deepEqual([failed.status, failed.result?.error, failed.result?.data],
    ['failed', 'PREVIEW_CHANGED：' + stale.message, installResult]);
  assert.deepEqual(calls.at(-1), ['market', 'market.install', privateParams, 'hikoo.market']);

  await configure({ approvalMode: 'auto-all' });
  assert.deepEqual(await install(params), { applied: false, result: installResult });
  const { chat, pendingApprovals } = await f.state('aster');
  assert.equal(pendingApprovals, 0);
  assert.match(chat.at(-1)?.text ?? '', /执行失败：PREVIEW_CHANGED：/);
  installResult = { ok: true };
  assert.deepEqual(await install(params), { applied: true, result: installResult });
  assert.equal((await f.state('aster')).pendingApprovals, 0);
  assert.deepEqual(calls.at(-1), ['market', 'market.install', params, 'hikoo.market']);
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
