import { strict as assert } from 'node:assert';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { readGroup, readWorkspaceFile, workspacePaths, writeResource, writeSessionIndex, writeWorkspaceFile, type Document } from '@hikoo-core/ai-scroll-spec';
import { PLUGIN_ID } from './contract.js';
import { asAiHasWrittenPlugin, createAsAiHasWrittenPlugin } from './plugin.js';
import { Secretary, type SecretaryApproval, type SecretarySummary } from './secretary.js';
import { ACTION_REGISTRY, executeSecretaryAction } from './secretary-actions.js';
import { SecretarySlot } from './secretary-session.js';
import { SecretaryItemStore, type SecretaryChatEntry } from './secretary-store.js';
import { IdleWatcher } from './idle-watch.js';
import { Members } from './members.js';
import { readProgress, writeProgressPatch } from './progress.js';
import { GroupStore, type ProjectGroup } from './store.js';
import { deferred, fixtureHost, groupCaller, secretaryFixture, secretaryGroup, stamp, until } from '../testing/groups.js';

const enabledPlugin = createAsAiHasWrittenPlugin({ historianMode: 'enabled' });

function requestBoundary(f: Awaited<ReturnType<typeof secretaryFixture>>, workspaceId: string) {
  return f.tool<{ approvalId: string; status: string }>('lead', 'request_boundary_access',
    { reason: 'Review output', seatPermission: { permissionMode: 'edits' } }, groupCaller(workspaceId));
}

function boundaryFile(f: Awaited<ReturnType<typeof secretaryFixture>>, workspaceId: string) {
  return join(dirname(f.dir), 'plugins', PLUGIN_ID, 'data', 'boundary-approvals', workspaceId + '.json');
}

for (const approvalMode of ['auto-routine', 'manual'] as const) {
  test(`F-05 ${approvalMode} completion expires boundary requests before the paused group is closed`, async t => {
    const secretaryId = 'planner', workspaceId = 'main';
    const f = await secretaryFixture(t, { [secretaryId]: { approvalMode } });
    await f.bind(secretaryId, workspaceId);
    const { session } = await f.start(secretaryId);
    const { approvalId, status } = await requestBoundary(f, workspaceId);
    assert.equal(status, 'pending');
    const dedupKey = `system:BOUNDARY_APPROVAL:${workspaceId}:${approvalId}`;
    assert.ok(f.called('notifications.upsert').some(row => row.dedupKey === dedupKey));
    await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
    const result = await f.tool<{ approval?: SecretaryApproval; applied?: boolean }>(session.recordId!, 'propose_progress_update', {
      workspaceId, progress: { title: 'Release', status: 'completed' },
    });
    if (approvalMode === 'manual') {
      assert.equal(result.approval?.status, 'pending');
      const settled = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id: result.approval!.id });
      assert.equal(settled.approval.status, 'approved');
    } else assert.equal(result.applied, true);
    const [stored] = JSON.parse(await readFile(boundaryFile(f, workspaceId), 'utf8'));
    assert.deepEqual([stored.id, stored.status, (await readProgress(f.root)).progress?.status], [approvalId, 'expired', 'completed']);
    assert.ok(f.called('notifications.resolve').some(row => row.dedupKey === dedupKey));
  });
}

test('F-05 legacy pending boundary requests in a paused completed group return a skipped receipt', { timeout: 4000 }, async t => {
  const secretaryId = 'planner', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } });
  await f.bind(secretaryId, workspaceId);
  const { session } = await f.start(secretaryId);
  const { approvalId, status } = await requestBoundary(f, workspaceId);
  assert.equal(status, 'pending');
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  await writeProgressPatch(f.root, { title: 'Legacy completion', status: 'completed' }, 'user');
  const file = boundaryFile(f, workspaceId), before = await readFile(file, 'utf8');
  const { applied, result } = await f.tool<{ applied: boolean; result: { item: { id: string; status: string } } }>(
    session.recordId!, 'invoke_hikoo_action', { action: 'groups.boundaryApprovals.decide', params: { workspaceId, approvalId, decision: 'approve' } });
  assert.deepEqual([applied, result.item.id, result.item.status], [false, approvalId, 'expired']);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(await f.rpc('progress.clear', { workspaceId }), { cleared: true });
});

function proposeReview(f: Awaited<ReturnType<typeof secretaryFixture>>, workspaceId: string) {
  return f.tool<{ approval: SecretaryApproval }>('lead', 'propose_team_plan', {
    members: [{ id: 'reviewer', name: 'Reviewer', identity: 'worker', role: 'Review', start: false }],
  }, groupCaller(workspaceId)).then(({ approval }) => approval);
}

for (const approvalMode of ['auto-routine', 'manual'] as const) {
  test(`B04 ${approvalMode} completion expires the old request before a queued progress clear`, async t => {
    const secretaryId = 'planner', workspaceId = 'main';
    const f = await secretaryFixture(t, { [secretaryId]: { approvalMode } });
    await f.bind(secretaryId, workspaceId);
    const { session } = await f.start(secretaryId);
    const original = await requestBoundary(f, workspaceId);
    await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
    let cleared: Promise<unknown> | undefined;
    const append = SecretaryItemStore.prototype.appendChat;
    t.mock.method(SecretaryItemStore.prototype, 'appendChat', function (this: SecretaryItemStore, row: SecretaryChatEntry) {
      if (row.kind === 'action-result' && !cleared) cleared = f.rpc('progress.clear', { workspaceId });
      return append.call(this, row);
    });
    const result = await f.tool<{ approval?: SecretaryApproval }>(session.recordId!, 'propose_progress_update', {
      workspaceId, progress: { title: 'Finish', status: 'completed' },
    });
    if (result.approval) await f.secretary(secretaryId, 'approvals.approve', { id: result.approval.id });
    assert.deepEqual(await cleared, { cleared: true });
    const [stored] = JSON.parse(await readFile(boundaryFile(f, workspaceId), 'utf8'));
    assert.deepEqual([stored.id, stored.status], [original.approvalId, 'expired']);
    const key = `system:BOUNDARY_APPROVAL:${workspaceId}:${original.approvalId}`;
    assert.equal(f.called('notifications.resolve').filter(row => row.dedupKey === key).length, 1);
    await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
    const fresh = await requestBoundary(f, workspaceId);
    assert.equal(fresh.status, 'pending');
    assert.notEqual(fresh.approvalId, original.approvalId);
  });
}

test('B05 a failed unlink attempt preserves the proposal until a successful retry', async t => {
  const secretaryId = 'planner', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } });
  await f.bind(secretaryId, workspaceId);
  const plan = await proposeReview(f, workspaceId);
  const file = boundaryFile(f, workspaceId);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '[');
  await assert.rejects(f.rpc('groups.delete', { workspaceId }), SyntaxError);
  assert.ok(await readGroup(f.root));
  const view = await f.state(secretaryId);
  assert.deepEqual(view.approvals.map(({ id, status }) => [id, status]), [[plan.id, 'pending']]);
  await writeFile(file, '[]');
  await f.rpc('groups.delete', { workspaceId });
  assert.equal(await readGroup(f.root), undefined);
  assert.equal((await f.state(secretaryId)).recentApprovals.find(row => row.id === plan.id)?.status, 'failed');
});

test('B06 redacted governed actions retain the group target through reload without storing the secret', async t => {
  const secretaryId = 'planner', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } });
  await f.bind(secretaryId, workspaceId);
  await f.workspace('other', { secretaryId });
  const { session } = await f.start(secretaryId);
  const secret = 'synthetic-private-value';
  const propose = async (target: string) => (await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'invoke_hikoo_action', {
    action: 'groups.update', params: { workspaceId: target, group: { ...secretaryGroup, rules: `https://example.invalid/review?sig=${secret}` } },
  })).approval;
  const removed = await propose(workspaceId), retained = await propose('other');
  const { approval: legacyKnown } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'invoke_hikoo_action', {
    action: 'groups.setLifecycle', params: { workspaceId, lifecycle: 'paused' },
  });
  const file = join(f.dir, 'items', secretaryId, 'approvals.json');
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes(secret));
  const approvals = JSON.parse(text) as SecretaryApproval[];
  const [stored] = approvals;
  assert.deepEqual([stored.workspaceId, stored.governedAction?.hasEphemeralSecret, stored.governedAction?.params],
    [workspaceId, true, undefined]);
  const legacyUnknown = { ...stored, id: 'legacy-unscoped', workspaceId: '' };
  await writeFile(file, JSON.stringify([
    ...approvals.map(row => row.id === legacyKnown.id ? { ...row, workspaceId: '' } : row), legacyUnknown,
  ]));
  await f.reload();
  await f.rpc('groups.delete', { workspaceId });
  const view = await f.state(secretaryId);
  assert.deepEqual(view.approvals.map(row => row.id), [retained.id, legacyUnknown.id]);
  for (const approval of [removed, legacyKnown])
    assert.equal(view.recentApprovals.find(row => row.id === approval.id)?.status, 'failed');
});

for (const removal of ['groups.delete', 'Library removal'] as const) {
  test(`F-06 ${removal} discards team and governed approvals for the removed workspace`, async t => {
    const secretaryId = 'planner', workspaceId = 'main';
    let onRemoval: ((payload: unknown) => void) | undefined;
    const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } }, undefined, {
      ...asAiHasWrittenPlugin,
      activate: context => asAiHasWrittenPlugin.activate({ ...context, host: { ...context.host, onEvent(topic, listener) {
        if (topic !== 'hikoo.library-of-ai.changed') return context.host.onEvent(topic, listener);
        onRemoval = listener;
        return () => { onRemoval = undefined; };
      } } }),
    });
    await f.bind(secretaryId, workspaceId);
    const { session } = await f.start(secretaryId);
    const plan = await proposeReview(f, workspaceId);
    const { approval: action } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'invoke_hikoo_action', {
      action: 'groups.setLifecycle', params: { workspaceId, lifecycle: 'paused' },
    });
    assert.equal(action.governedAction?.params?.workspaceId, workspaceId);
    assert.equal((await f.state(secretaryId)).pendingApprovals, 2);
    await f.workspace('retained', { secretaryId });
    const retained = await proposeReview(f, 'retained');
    if (removal === 'groups.delete') await f.rpc(removal, { workspaceId });
    else {
      await unlink(workspacePaths(f.root).group);
      assert.ok(onRemoval);
      onRemoval({ workspaceId, removed: true });
      await until(async () => (await f.state(secretaryId)).pendingApprovals === 1);
    }
    const view = await f.state(secretaryId);
    assert.deepEqual(view.approvals.map(row => row.id), [retained.id]);
    assert.equal(view.pendingApprovals, 1);
    for (const id of [plan.id, action.id]) {
      const closed = view.recentApprovals.find(row => row.id === id);
      assert.equal(closed?.status, 'failed');
      assert.ok(closed.decidedAt);
      assert.match(closed.result?.error ?? '', /目标项目组已删除/);
    }
  });
}

test('F-06 approving historical team and boundary cards with a deleted target settles both cards', async t => {
  const secretaryId = 'planner', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual' } });
  await f.bind(secretaryId, workspaceId);
  const { session } = await f.start(secretaryId);
  const plan = await proposeReview(f, workspaceId);
  const { approvalId } = await requestBoundary(f, workspaceId);
  const { approval: action } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'invoke_hikoo_action', {
    action: 'groups.boundaryApprovals.decide', params: { workspaceId, approvalId, decision: 'approve' },
  });
  await unlink(workspacePaths(f.root).group);
  await assert.rejects(f.tool(session.recordId!, 'decide_team_proposal', { workspaceId, proposalId: 'unknown', approve: true }),
    { code: 'NOT_FOUND' });
  const results = await Promise.allSettled([plan.id, action.id].map(id =>
    f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id })));
  assert.deepEqual(results.map(result => result.status === 'fulfilled' ? result.value.approval.status : result.reason.code),
    ['failed', 'failed']);
  const view = await f.state(secretaryId);
  assert.equal(view.pendingApprovals, 0);
  assert.deepEqual(view.recentApprovals.map(row => row.status), ['failed', 'failed']);
});

test('ordinary secretary directory and project roster expose only their allowed fields', async t => {
  const f = await secretaryFixture(t, { chief: { bio: 'Lead secretary', memory: 'Private notes' }, peer: {} });
  await f.bind('peer', 'main');
  await f.workspace('unmanaged', { secretaryId: 'chief' });
  const { session } = await f.start('peer');
  const own = (action: string, params: Document = {}) => f.tool<{ result: Document }>(session.recordId!, 'invoke_hikoo_action', { action, params });
  const result = (await own('secretary.get', { secretaryId: 'chief', beforeSeq: 50, limit: 10 })).result;
  assert.deepEqual(result, { id: 'chief', name: 'chief', bio: 'Lead secretary', isChief: true,
    managedProjects: [{ workspaceId: 'unmanaged', name: 'Project', lifecycle: 'active', role: 'primary' }] });
  const contacts = (await own('secretary.list')).result.secretaries as { id: string }[];
  assert.deepEqual(contacts.map(card => card.id), ['chief', 'peer']);
  await assert.rejects(own('secretary.delete', { secretaryId: 'chief' }), { code: 'FORBIDDEN' });
  const list = (await own('groups.list')).result.groups as Document[];
  assert.deepEqual(list.map(({ workspaceId, managed }) => ({ workspaceId, managed })), [
    { workspaceId: 'main', managed: true }, { workspaceId: 'unmanaged', managed: false },
  ]);
  assert.deepEqual(list[1], { workspaceId: 'unmanaged', name: 'Project', lifecycle: 'active', managed: false,
    secretaryId: 'chief', secretaryName: 'chief', coSecretaryIds: [] });
  const direct = await f.tool<{ groups: Document[] }>(session.recordId!, 'list_groups');
  assert.deepEqual(direct.groups, list);
});

test('secretary actions enforce grants, protect credentials and reuse approval execution', { timeout: 5000 }, async t => {
  const marketParams = { refresh: true };
  const marketHost = fixtureHost((method, params, capability, pluginId) => [capability, method, params, pluginId]);
  assert.deepEqual(await executeSecretaryAction({ host: marketHost, configureSelf: async () => assert.fail(), callLocal: () => assert.fail() },
    ACTION_REGISTRY.get('market.list')!, marketParams, { secretaryId: 'aster', author: { id: 'aster', name: 'Aster' }, isChief: true }),
  ['market', 'market.list', marketParams, 'hikoo.market']);
  const f = await secretaryFixture(t, { aster: { patrolIntervalMinutes: 1 }, beryl: {} }, undefined, enabledPlugin);
  const id = (await f.start('aster')).session.recordId!;
  const configure = t.mock.method(Secretary.prototype, 'configure'), timers = t.mock.method(globalThis, 'setInterval');
  const edit = (settings: Document) => f.secretary('aster', 'configure', settings);
  const invoke = <Result = unknown>(action: string, params?: Document, reason?: string) =>
    f.tool<{ approval: SecretaryApproval; result: Result }>(id, 'invoke_hikoo_action', { action, params, reason });
  const groupIds = async () => (await invoke<{ groups: { workspaceId: string }[] }>('groups.list')).result.groups.map(group => group.workspaceId).sort();
  const decide = async (decision: 'approve' | 'reject', id: string) => {
    const result = await f.secretary<{ approval: SecretaryApproval }>('aster', `approvals.${decision}`, { id });
    await until(async () => !(await f.state('aster')).session.busy);
    return result;
  };
  const approve = (id: string) => decide('approve', id);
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
  assert.equal((await decide('reject', rejectable.approval.id)).approval.status, 'rejected');
  for (const settings of [{ permissions: { groupOperations: true } }, { approvalMode: 'auto-all' }, { enabled: false }, { permissionMode: 'full-access' }] as const) {
    await assert.rejects(invoke('self.configure', settings), denied('SECRETARY_META_LOCKED'));
    await assert.rejects(service.configure('aster', settings, { actor: 'secretary' }), denied('SECRETARY_META_LOCKED'));
  }
  await assert.rejects(invoke('secretary.configure', { secretaryId: 'aster', permissionMode: 'full-access' }), denied('SECRETARY_META_LOCKED'));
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
  assert.deepEqual(messages.map(m => [m.from, m.xSecretary, m.mentions]),
    [['secretary', { id: 'aster', name: 'aster', identity: 'worker', harnessId: 'test-cli', targetId: 'test-cli' }, ['lead']]]);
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
  const [{ approval: infra }, { approval: chiefOnly }] =
    await Promise.all([invoke('gateways.save', { id: 'fixture', clearApiKey: true }), invoke('echoes.sources.save')]);
  await f.secretary('beryl', 'setChief'); await f.reload();
  assert.deepEqual([(await f.state('aster')).isChief, (await f.state('beryl')).isChief], [false, true]);
  assert.equal((await approve(infra.id)).approval.status, 'approved');
  await assert.rejects(approve(chiefOnly.id), denied('CHIEF_SECRETARY_REQUIRED', { action: 'echoes.sources.save' }));
  await decide('reject', chiefOnly.id);
  await f.bind('beryl', outside.workspaceId);
  for (const [action, params] of [['preferences.get', {}], ['echoes.list', {}],
    ['self.configure', { secretaryId: 'beryl' }], ['groups.get', outside], ['groups.historian.get', outside],
    ['historian.jobs.start', { ...ws, targetTier: 'global' }]] as const) await assert.rejects(invoke(action, params), denied('CHIEF_SECRETARY_REQUIRED', { action }));
  await assert.rejects(invoke('workspaces.list'), denied('PERMISSION_DOMAIN_DISABLED', { domain: 'workspaceAndRepos' }));
  await edit({ permissions: { workspaceAndRepos: true, channelsAndPlugins: true } });
  await invoke('workspaces.list');
  await invoke('gateways.list');
  await assert.rejects(invoke('channels.list'), denied('CHIEF_SECRETARY_REQUIRED', { action: 'channels.list' }));
  const limited = await f.tool<typeof catalog & { actions: { action: string }[] }>(id, 'list_hikoo_actions');
  assert.deepEqual(limited.enabledDomains, [...catalog.enabledDomains, 'workspaceAndRepos', 'aiInfraAndTooling']);
  assert.ok(limited.actions.some(({ action }) => action === 'workspaces.list'));
  assert.ok(!limited.actions.some(({ action }) => action === 'preferences.get' || action.startsWith('echoes.')));
  assert.deepEqual(await groupIds(), [ws.workspaceId, outside.workspaceId]);
  assert.deepEqual(Object.keys((await invoke<{ workspaceNames: Document }>('historian.knowledge.list')).result.workspaceNames), [ws.workspaceId]);
});

const memberTarget = { workspaceId: 'main', memberId: 'lead' };
const backgroundTurns = ['patrol', 'idle'] as const;
const secretaryTurns = ['foreground', ...backgroundTurns] as const;
type SecretaryTurn = typeof secretaryTurns[number];
type Fixture = Awaited<ReturnType<typeof secretaryFixture>>;

function mockSecretaryTurn(t: TestContext) {
  let turn: SecretaryTurn = 'patrol';
  t.mock.getter(SecretarySlot.prototype, 'runningPatrol', () => turn === 'patrol');
  t.mock.getter(SecretarySlot.prototype, 'runningEscalation', () => turn === 'idle'
    ? { workspaceId: memberTarget.workspaceId, groupName: 'Project', escalatedId: 'cycle', escalateMinutes: 1 } : undefined);
  return (next: SecretaryTurn) => { turn = next; };
}

function mockActiveMember(t: TestContext, f: Fixture, secretaryRecordId: string) {
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params: Document = {}) {
    if (method === 'sessions.activeInWorkspace' && params.workspaceId === memberTarget.workspaceId) {
      return Promise.resolve([...f.live.values()].filter(session => session.recordId !== secretaryRecordId)
        .map(({ recordId }) => ({ recordId, memberId: memberTarget.memberId })));
    }
    return call.call(this, method, params);
  });
}

async function assertSecretaryHandoff(f: Fixture, handoffMessageId: string | undefined) {
  const { workspaceId, memberId } = memberTarget;
  assert.ok(handoffMessageId);
  const { events } = await f.rpc<{ events: Document[] }>('chat.list', { workspaceId });
  const handoff = events.find(event => event.type === 'message' && event.id === handoffMessageId);
  assert.ok(handoff);
  assert.deepEqual([handoff.from, handoff.xSecretary, handoff.rootUserMessageId, handoff.mentions],
    ['secretary', { id: 'aster', name: 'aster', identity: 'worker', harnessId: 'test-cli', targetId: 'test-cli' }, handoffMessageId, [memberId]]);
  return handoff;
}

for (const approvalMode of ['auto-routine', 'auto-all'] as const) {
  test(`${approvalMode} restarts the other secretary after its execution permission change is authorized`, async t => {
    const f = await secretaryFixture(t, { aster: { approvalMode }, beryl: { permissionMode: 'full-access' } });
    const { session: { recordId } } = await f.start('aster');
    const original = await f.start('beryl');
    const reply = await f.tool<{ approval?: SecretaryApproval; applied?: true }>(recordId!, 'invoke_hikoo_action', {
      action: 'secretary.configure', params: { secretaryId: 'beryl', permissionMode: 'read-only' },
    });
    if (approvalMode === 'auto-routine') {
      const { approval } = reply;
      assert.ok(approval);
      assert.equal(approval.status, 'pending');
      assert.equal((await f.state('beryl')).config.permissionMode, 'full-access');
      assert.equal(f.live.has(original.session.sessionId!), true);
      const decided = await f.secretary<{ approval: SecretaryApproval }>('aster', 'approvals.approve', { id: approval.id });
      assert.equal(decided.approval.status, 'approved');
    } else assert.equal(reply.applied, true);
    const updated = await f.state('beryl');
    assert.equal(updated.config.permissionMode, 'read-only');
    assert.ok(updated.session.sessionId && updated.session.sessionId !== original.session.sessionId);
    assert.equal(f.live.has(original.session.sessionId!), false);
    assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'read-only');
  });
}

test('background member management can stop, start and restart healthy sessions', async t => {
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all' } });
  const { workspaceId, memberId } = memberTarget;
  await f.bind('aster', workspaceId);
  const recordId = (await f.start('aster')).session.recordId!;
  mockActiveMember(t, f, recordId);
  const setTurn = mockSecretaryTurn(t);
  const manage = <T>(action: 'start' | 'stop' | 'restart', options: Document = {}) =>
    f.tool<T>(recordId, 'manage_group_member', { ...memberTarget, action, ...options });
  const start = () => manage<{ sessionId: string }>('start');
  const first = await start();
  f.live.get(first.sessionId)!.status = { state: 'running', nativeSessionId: 'thread' };
  assert.deepEqual(await manage('stop'), { memberId, stopped: true });
  assert.equal(f.live.has(first.sessionId), false);

  setTurn('idle');
  const started = await start();
  const memberRecordId = f.live.get(started.sessionId)!.recordId;
  const { systemPrompt } = f.called('sessions.openMember').at(-1)!.extra as { systemPrompt: string };
  await writeSessionIndex(f.root, memberId, { specVersion: '1', current: memberRecordId, records: [{
    id: memberRecordId, identity: 'worker', harnessDir: f.root, harnessId: 'test-cli', targetId: 'test-cli',
    nativeSessionId: 'thread', createdAt: stamp, 'x-vortex': { ownerPluginId: PLUGIN_ID, extra: { systemPrompt } },
  }] });
  const notify = t.mock.method(IdleWatcher.prototype, 'notifyActivity');
  type Restart = { restarted: boolean; resumed: boolean; sessionId: string; recordId: string;
    predecessorRecordId?: string; handoffMessageId?: string };
  const resumed = await manage<Restart>('restart');
  assert.deepEqual([resumed.restarted, resumed.resumed, resumed.recordId], [true, true, memberRecordId]);
  assert.equal(f.live.has(started.sessionId), false);
  setTurn('patrol');
  const handoffNote = 'Continue the pending inspection.';
  const rotated = await manage<Restart>('restart', { newSession: true, handoffNote });
  assert.deepEqual([rotated.restarted, rotated.resumed, rotated.predecessorRecordId], [true, false, resumed.recordId]);
  assert.notEqual(rotated.recordId, resumed.recordId);
  const handoff = await assertSecretaryHandoff(f, rotated.handoffMessageId);
  assert.match(String(handoff.text), /Continue the pending inspection\./);
  assert.deepEqual(notify.mock.calls.map(call => call.arguments), [[workspaceId, undefined, [memberId]], [workspaceId, undefined, [memberId]]]);
  assert.match((await f.state('aster')).chat.at(-1)?.text ?? '', /已重启成员/);
});

async function secretaryQuotaFixture(t: TestContext) {
  let publishQuota: ((payload: unknown) => void) | undefined;
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all' } }, undefined, {
    ...asAiHasWrittenPlugin,
    activate: context => asAiHasWrittenPlugin.activate({ ...context, host: {
      ...context.host,
      onEvent(topic, listener) {
        if (topic !== CORE_QUOTA_CHANGED_EVENT) return context.host.onEvent(topic, listener);
        publishQuota = listener;
        return () => { publishQuota = undefined; };
      },
    } }),
  });
  const quota = (state: 'ok' | 'exhausted') => {
    const snapshot: UnifiedQuotaSnapshot = { scope: 'harness', scopeId: 'test-cli', state,
      checkedAt: new Date().toISOString(), source: 'adapter-query' };
    publishQuota!({ scope: snapshot.scope, scopeId: snapshot.scopeId, snapshot });
  };
  return { ...f, quota };
}

async function configureMemberFallback(f: Fixture) {
  const home = dirname(f.dir);
  await writeResource(home, 'harness', 'backup-cli', { id: 'backup-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(home, 'identity', 'replacement', { name: 'Replacement', harness: 'backup-cli' });
  await f.rpc('groups.update', { workspaceId: memberTarget.workspaceId, group: { ...secretaryGroup, secretaryId: 'aster', fallback: { mode: 'prompt' },
    members: [{ ...secretaryGroup.members[0], fallbackIdentities: ['replacement'] }] } });
}

test('auto-all background turns can invoke the seven reversible member actions', async t => {
  const f = await secretaryQuotaFixture(t), { workspaceId, memberId } = memberTarget;
  await configureMemberFallback(f);
  const recordId = (await f.start('aster')).session.recordId!, setTurn = mockSecretaryTurn(t);
  mockActiveMember(t, f, recordId);
  const invoke = async <T extends Document = Document>(action: string, params: Document = {}) => {
    const response = await f.tool<{ applied: boolean; result: T }>(recordId, 'invoke_hikoo_action', { action, params: { ...memberTarget, ...params } });
    assert.equal(response.applied, true, action);
    return response.result;
  };
  for (const turn of backgroundTurns) {
    setTurn(turn);
    const { id } = await invoke<{ id: string }>('members.start');
    f.live.get(id)!.status = { state: 'running', nativeSessionId: 'thread' };
    assert.equal((await invoke('members.interrupt')).interrupted, true);
    assert.equal((await invoke('members.restart')).restarted, true);
    await invoke('members.recover', { action: 'reload-mcp' });
    assert.deepEqual(f.called('locations.recover').at(-1), { workspaceId, memberId, action: 'reload-mcp' });
    assert.equal((await invoke('members.stop')).stopped, true);
    f.quota('exhausted');
    assert.equal((await invoke<{ member: { identity: string } }>('members.fallback.apply')).member.identity, 'replacement');
    f.quota('ok');
    assert.equal((await invoke<{ member: { identity: string } }>('members.fallback.restore')).member.identity, 'worker');
  }
  const { handoffMessageId } = await invoke<{ handoffMessageId: string }>('members.restart', { handoffNote: 'Continue the pending inspection.' });
  await assertSecretaryHandoff(f, handoffMessageId);
});

test('background restart rechecks group state after waiting for the member queue', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all' } }), { workspaceId } = memberTarget;
  await f.bind('aster', workspaceId);
  const recordId = (await f.start('aster')).session.recordId!;
  mockSecretaryTurn(t);
  mockActiveMember(t, f, recordId);
  const entered = deferred(), release = deferred(), call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params?: Document) {
    const result = await call.call(this, method, params);
    if (method === 'sessions.openMember') { entered.resolve(); await release.promise; }
    return result;
  });
  const restarts = t.mock.method(Members.prototype, 'restart');
  const input = { ...memberTarget, handoffNote: 'Handoff from the queued restart' };
  const manage = () => f.tool<{ restarted: boolean }>(recordId, 'manage_group_member', { ...input, action: 'restart' });
  const starting = f.rpc<{ id: string }>('members.start', memberTarget);
  await entered.promise;
  const sessionCalls = () => f.calls.filter(({ method }) => ['harness.closeSession', 'sessions.openMember', 'sessions.resume'].includes(method));
  const before = sessionCalls();
  const inactive = { code: 'FORBIDDEN', message: /active, unarchived project group/ };
  const rejected = Promise.all([
    assert.rejects(manage(), inactive),
    assert.rejects(f.tool(recordId, 'invoke_hikoo_action', { action: 'members.restart', params: input }), inactive),
  ]);
  let pausing: Promise<unknown> | undefined;
  try {
    await until(() => restarts.mock.callCount() === 2);
    pausing = f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
    await until(async () => (await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId })).group.lifecycle === 'paused');
  } finally { release.resolve(); }
  const [opened] = await Promise.all([starting, rejected, pausing]);
  assert.deepEqual(sessionCalls(), [...before, { method: 'harness.closeSession', params: { sessionId: opened.id } }]);
  const { events } = await f.rpc<{ events: Document[] }>('chat.list', { workspaceId });
  assert.ok(!events.some(event => String(event.text).includes(input.handoffNote)));
  assert.ok(!(await f.state('aster')).chat.some(row => row.kind === 'action-result' && /已执行|已重启成员/.test(row.text)));
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
  assert.equal((await manage()).restarted, true);
});

test('explicit fallback handles a concurrent pause without reopening the member or changing archive state', { timeout: 5000 }, async t => {
  const f = await secretaryQuotaFixture(t), { workspaceId, memberId } = memberTarget;
  await configureMemberFallback(f);
  const recordId = (await f.start('aster')).session.recordId!;
  mockSecretaryTurn(t);
  mockActiveMember(t, f, recordId);
  const setLifecycle = (lifecycle: 'active' | 'paused') => f.rpc('groups.setLifecycle', { workspaceId, lifecycle });
  const invoke = (action: string) => f.tool(recordId, 'invoke_hikoo_action', { action, params: memberTarget });
  const inactive = { code: 'FAILED_PRECONDITION', details: { code: 'FALLBACK_MEMBER_INACTIVE', memberId } };
  const entered = deferred(), release = deferred(), rebind = Members.prototype.rebind;
  t.mock.method(Members.prototype, 'rebind', async function (this: Members, ...args: Parameters<Members['rebind']>) {
    entered.resolve();
    await release.promise;
    return rebind.apply(this, args);
  });
  f.quota('exhausted');
  const rejected = assert.rejects(invoke('members.fallback.apply'), inactive);
  try {
    await entered.promise;
    const { group } = await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId });
    assert.equal(group.members[0].identity, 'replacement');
    await setLifecycle('paused');
  } finally { release.resolve(); }
  await rejected;
  assert.deepEqual(f.called('sessions.openMember'), []);
  await setLifecycle('active');
  const backup = await f.rpc<{ id: string }>('members.start', memberTarget);

  const call = Members.prototype.call, closing = deferred(), close = deferred();
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params?: Document) {
    if (method === 'harness.closeSession' && params?.sessionId === backup.id) {
      closing.resolve();
      await close.promise;
    }
    return call.call(this, method, params);
  });
  f.quota('ok');
  const opened = f.called('sessions.openMember');
  const restore = invoke('members.fallback.restore');
  let pause: Promise<unknown> | undefined;
  try {
    await closing.promise;
    pause = setLifecycle('paused');
    await until(async () => (await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId })).group.lifecycle === 'paused');
  } finally { close.resolve(); }
  await Promise.all([restore, pause]);
  assert.deepEqual(f.called('sessions.openMember'), opened);
  const [status] = await f.rpc<{ status: { state: string } }[]>('members.status', { workspaceId });
  assert.equal(status.status.state, 'stopped');
  const { events } = await f.rpc<{ events: Document[] }>('chat.list', { workspaceId });
  assert.ok(!events.some(event => /已切换至备选身份/.test(String(event.text))));
  assert.ok(events.some(event => /已切回原身份/.test(String(event.text))));
  await setLifecycle('active');
  assert.ok((await f.rpc<{ id: string }>('members.start', memberTarget)).id);

  await writeWorkspaceFile(f.root, { ...(await readWorkspaceFile(f.root))!, archived: true });
  f.quota('exhausted');
  await assert.rejects(f.rpc('members.fallback.apply', memberTarget), inactive);
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
});

test('a paused group restores only the member binding and an archived group rejects the action', async t => {
  const f = await secretaryQuotaFixture(t), { workspaceId } = memberTarget;
  await configureMemberFallback(f);
  f.quota('exhausted');
  await f.rpc('members.fallback.apply', memberTarget);
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  const opened = f.called('sessions.openMember');
  f.quota('ok');
  const { member } = await f.rpc<{ member: { identity: string; fallbackOrigin?: unknown; fallbackRun?: unknown } }>(
    'members.fallback.restore', memberTarget);
  assert.deepEqual([member.identity, member.fallbackOrigin, member.fallbackRun], ['worker', undefined, undefined]);
  assert.deepEqual(f.called('sessions.openMember'), opened);
  const [status] = await f.rpc<{ status: { state: string } }[]>('members.status', { workspaceId });
  assert.equal(status.status.state, 'stopped');
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'completed' });
  await assert.rejects(f.rpc('members.fallback.restore', memberTarget), {
    details: { code: 'FALLBACK_MEMBER_INACTIVE', memberId: memberTarget.memberId },
  });
});

test('stopping through manage_group_member cancels the deferred lead start', async t => {
  const f = await secretaryQuotaFixture(t), { workspaceId } = memberTarget;
  await f.bind('aster', workspaceId);
  const recordId = (await f.start('aster')).session.recordId!;
  mockSecretaryTurn(t);
  f.quota('exhausted');
  const { messageId } = await f.rpc<{ messageId: string }>('chat.send', { workspaceId, text: 'Keep this queued for the lead' });
  await f.tool(recordId, 'manage_group_member', { ...memberTarget, action: 'stop' });
  f.quota('ok');
  await f.rpc('members.status', { workspaceId });
  assert.deepEqual(f.called('sessions.openMember'), []);
  const { events } = await f.rpc<{ events: Document[] }>('chat.list', { workspaceId });
  assert.equal(events.filter(event => event.type === 'delivery' && event.messageId === messageId).at(-1)?.status, 'queued');
});

test('secretary member actions preserve group scope and active membership', async t => {
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all' }, beryl: {} });
  const { workspaceId } = memberTarget, helper = { ...secretaryGroup.members[0], id: 'helper', disabled: true };
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, secretaryId: 'aster', members: [...secretaryGroup.members, helper] } });
  await f.workspace('other', { secretaryId: 'beryl' });
  const recordId = (await f.start('aster')).session.recordId!, setTurn = mockSecretaryTurn(t);
  const manage = (action: string, params: Document = {}) => f.tool(recordId, 'manage_group_member', { ...memberTarget, action, ...params });
  const invoke = (action: string, params: Document) => f.tool(recordId, 'invoke_hikoo_action', { action, params });
  const inactive = { code: 'FORBIDDEN', message: /active, unarchived project group/ };
  const notify = t.mock.method(IdleWatcher.prototype, 'notifyActivity');
  const effects = async () => {
    const { pendingApprovals } = await f.state('aster');
    const operations = ['sessions.openMember', 'sessions.resume', 'harness.closeSession', 'harness.interrupt', 'locations.recover', 'app.restart', 'secretary.delegate'];
    return [pendingApprovals, notify.mock.callCount(),
      f.calls.filter(call => operations.includes(call.method))];
  };
  const refusesMember = async (target: typeof memberTarget, error: { code: string; message: RegExp }) => {
    await assert.rejects(manage('restart', target), error);
    await assert.rejects(invoke('members.restart', target), error);
  };

  const before = await effects();
  for (const turn of backgroundTurns) {
    setTurn(turn);
    const other = { ...memberTarget, workspaceId: 'other' }, outside = { code: 'FORBIDDEN',
      message: turn === 'patrol' ? /primary secretary/ : /triggering group/ };
    await assert.rejects(manage('restart', other), outside);
    await assert.rejects(invoke('members.stopAll', { workspaceId: other.workspaceId }), outside);
  }
  for (const turn of secretaryTurns) {
    setTurn(turn);
    await refusesMember({ ...memberTarget, memberId: 'helper' }, { code: 'FORBIDDEN', message: /enabled member/ });
  }
  await assert.rejects(invoke('members.restart', { memberId: 'lead' }), { code: 'INVALID_ARGUMENT' });
  for (const action of ['start', 'stop']) {
    for (const params of [{ newSession: false }, { handoffNote: 'Handoff' }]) await assert.rejects(manage(action, params), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(manage('restart', { newSession: false, handoffNote: 'Handoff' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(manage('restart', { memberId: 'missing' }), { code: 'NOT_FOUND', details: { code: 'MEMBER_NOT_FOUND' } });
  assert.deepEqual(await effects(), before);

  for (const lifecycle of ['paused', 'completed', 'active']) {
    await f.rpc('groups.setLifecycle', { workspaceId, lifecycle });
    if (lifecycle === 'active') await writeWorkspaceFile(f.root, { ...(await readWorkspaceFile(f.root))!, archived: true });
    const before = await effects();
    for (const turn of secretaryTurns) {
      setTurn(turn);
      await refusesMember(memberTarget, inactive);
    }
    assert.deepEqual(await effects(), before);
  }
});

test('high-impact secretary tools use the configured approval mode in every turn', async t => {
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all', permissions: { workspaceAndRepos: true } }, beryl: {} });
  const { workspaceId, memberId } = memberTarget;
  await f.bind('aster', workspaceId);
  await f.workspace('other', { secretaryId: 'beryl' });
  const recordId = (await f.start('aster')).session.recordId!, setTurn = mockSecretaryTurn(t);
  const restart = (resumeWorkspace = workspaceId) => f.tool<{ saved: boolean; restarted: boolean; requiresApproval?: boolean }>(recordId, 'prepare_restart', {
    restartNow: true, handoffNote: 'Recover', resumeWorkspaces: [resumeWorkspace],
  });
  const invoke = <T>(action: string, params: Document) =>
    f.tool<{ applied?: boolean; approval?: SecretaryApproval; result?: T }>(recordId, 'invoke_hikoo_action', { action, params });
  const create = (id: string) => f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_create_group', {
    workspaceId: id, group: { members: secretaryGroup.members, leadMemberId: memberId }, startMode: 'none',
  });
  for (const turn of secretaryTurns) {
    setTurn(turn);
    assert.deepEqual(await restart(), { saved: true, restarted: true });
    const { id } = await f.rpc<{ id: string }>('members.start', memberTarget);
    const stopped = await invoke<{ stopped: string[] }>('members.stopAll', { workspaceId });
    assert.deepEqual([stopped.applied, stopped.result?.stopped, f.live.has(id)], [true, [memberId], false]);
    if (turn === 'idle') continue;
    const newWorkspace = `create-${turn}`;
    await f.workspace(newWorkspace, { grouped: false });
    const { approval } = await create(newWorkspace);
    assert.deepEqual([approval.status, approval.result?.workspaceId], ['approved', newWorkspace]);
  }
  setTurn('patrol');
  const primaryOnly = { code: 'FORBIDDEN', message: /primary secretary/ };
  await assert.rejects(restart('other'), primaryOnly);
  assert.equal(f.called('app.restart').length, secretaryTurns.length);
  setTurn('idle');
  const outside = { code: 'FORBIDDEN', message: /triggering group/ };
  await f.workspace('empty', { grouped: false });
  await assert.rejects(create('empty'), outside);
  await assert.rejects(invoke('groups.create', { workspaceId: 'empty', group: secretaryGroup }), outside);
  await assert.rejects(invoke('groups.create', { workspace: { name: 'Unscoped' }, group: secretaryGroup }), outside);
  await assert.rejects(invoke('secretary.setGroups', { workspaceIds: [workspaceId, 'other'] }), outside);
  await assert.rejects(invoke('secretary.setGroups', { secretaryId: 'beryl', workspaceIds: [] }), outside);
  for (const approvalMode of ['manual', 'auto-routine']) {
    await f.secretary('aster', 'configure', { approvalMode });
    for (const turn of secretaryTurns) {
      setTurn(turn);
      assert.equal((await invoke('members.restart', memberTarget)).approval?.status, 'pending');
      assert.equal((await restart()).requiresApproval, true);
      await assert.rejects(f.tool(recordId, 'manage_group_member', { ...memberTarget, action: 'restart' }),
        { code: 'FORBIDDEN', message: /Autonomous group control/ });
    }
  }
  assert.equal(f.called('app.restart').length, secretaryTurns.length);
  await f.secretary('aster', 'configure', { approvalMode: 'auto-all' });
  const propose = (id: string, permissionMode: 'read-only' | 'full-access', target = workspaceId) => f.tool<{ approval: SecretaryApproval }>(
    'lead', 'propose_team_plan', { members: [{ id, name: id, identity: 'worker', role: 'Review', start: false, permissionMode }] }, groupCaller(target));
  const decide = (proposalId: string, target = workspaceId) => f.tool<{ approval: SecretaryApproval }>(recordId, 'decide_team_proposal', {
    workspaceId: target, proposalId, approve: true,
  });
  for (const turn of secretaryTurns) {
    setTurn(turn);
    const id = `helper-${turn}`, plan = await propose(id, 'read-only');
    assert.deepEqual((await decide(plan.approval.id)).approval.result?.addedMembers, [id]);
    const elevated = await propose(`elevated-${turn}`, 'full-access');
    assert.equal(elevated.approval.userOnly, false);
    assert.deepEqual((await decide(elevated.approval.id)).approval.result?.addedMembers, [`elevated-${turn}`]);
  }
  for (const approvalMode of ['manual', 'auto-routine'] as const) {
    await f.secretary('aster', 'configure', { approvalMode });
    const elevated = await propose(`elevated-${approvalMode}`, 'full-access');
    assert.equal(elevated.approval.userOnly, true);
    await assert.rejects(decide(elevated.approval.id), { code: 'FORBIDDEN', message: /Ask the user/ });
  }
  await f.secretary('aster', 'configure', { approvalMode: 'auto-all' });
  await f.bind('aster', workspaceId, 'other');
  const reassigned = await propose('reassigned', 'read-only', 'other');
  await f.bind('beryl', 'other');
  setTurn('patrol');
  const { session } = await f.start('aster');
  await assert.rejects(f.tool(session.recordId!, 'decide_team_proposal', {
    workspaceId: 'other', proposalId: reassigned.approval.id, approve: true,
  }), primaryOnly);
});

test('idle binding edits check actual primary and co-secretary changes through to the write', async t => {
  const f = await secretaryFixture(t, { aster: { approvalMode: 'auto-all' }, beryl: {} });
  const { workspaceId } = memberTarget;
  await f.bind('aster', workspaceId);
  await f.workspace('other', { secretaryId: 'beryl' });
  await f.workspace('support');
  await f.secretary('beryl', 'setGroups', { workspaceIds: ['other'], coWorkspaceIds: ['support'] });
  const recordId = (await f.start('aster')).session.recordId!;
  mockSecretaryTurn(t)('idle');
  const invoke = (action: string, params: Document) => f.tool<{ applied: boolean }>(recordId, 'invoke_hikoo_action', { action, params });
  const groupAt = async (id: string) => (await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId: id })).group;
  const outside = { code: 'FORBIDDEN', message: /triggering group/ };
  await assert.rejects(invoke('secretary.create', {
    id: 'third', identity: 'worker', groupBindings: { workspaceIds: [], coWorkspaceIds: ['support'] },
  }), outside);
  await assert.rejects(invoke('secretary.configure', {
    secretaryId: 'beryl', groupBindings: { workspaceIds: ['other'], coWorkspaceIds: [] },
  }), outside);
  assert.equal((await invoke('secretary.configure', {
    secretaryId: 'beryl', groupBindings: { workspaceIds: ['other'], coWorkspaceIds: [workspaceId, 'support'] },
  })).applied, true);
  assert.equal((await invoke('secretary.setGroups', { secretaryId: 'beryl', workspaceIds: ['other'] })).applied, true);
  assert.deepEqual((await groupAt(workspaceId)).coSecretaryIds, ['beryl']);
  assert.deepEqual((await groupAt('support')).coSecretaryIds, ['beryl']);

  const setGroups = Secretary.prototype.setGroups;
  t.mock.method(Secretary.prototype, 'setGroups', async function (this: Secretary, ...args: Parameters<typeof setGroups>) {
    await f.rpc('groups.update', { workspaceId: 'other', group: { ...await groupAt('other'), secretaryId: 'aster' } });
    return setGroups.apply(this, args);
  }, { times: 1 });
  await assert.rejects(invoke('secretary.setGroups', { workspaceIds: [workspaceId] }), outside);
  assert.equal((await groupAt('other')).secretaryId, 'aster');
});

test('feedback uses the configured approval mode and always forwards an idempotency key', async t => {
  const f = await secretaryFixture(t, { aster: {}, beryl: {
    approvalMode: 'auto-all', autonomousGroupControl: true, permissions: { selfAndPreferences: true },
  } });
  const { session: { recordId } } = await f.start('beryl');
  const { isChief, approvalMode, autonomousGroupControl } = await f.state('beryl');
  assert.deepEqual([isChief, approvalMode, autonomousGroupControl], [false, 'auto-all', true]);
  const { actions } = await f.tool<{ actions: Document[] }>(recordId!, 'list_hikoo_actions', { query: 'feedback.submit' });
  assert.deepEqual(actions, [{ action: 'feedback.submit', title: '提交产品反馈 / Issue', domain: 'selfAndPreferences', level: 'high' }]);

  for (const approvalMode of ['auto-all', 'manual', 'auto-routine'] as const) {
    await f.secretary('beryl', 'configure', { approvalMode });
    for (const idempotencyKey of [undefined, 'feedback-explicit-key']) {
      const params = {
        category: 'bug', description: ' 保存后设置没有生效。 ', originPageId: 'written-secretary',
        includeDiagnostics: true, publishPublicIssue: false, ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      };
      const before = f.called('secretary.delegate');
      const reply = await f.tool<{ approval?: SecretaryApproval; applied?: true }>(recordId!, 'invoke_hikoo_action', {
        action: 'feedback.submit', params: { ...params, contact: undefined, attachments: undefined },
      });
      if (approvalMode === 'auto-all') {
        assert.equal(reply.applied, true);
        const delegated = f.called('secretary.delegate').at(-1)!;
        const key = (delegated.params as Document).idempotencyKey;
        if (idempotencyKey === undefined) assert.match(String(key), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
        assert.deepEqual(f.called('secretary.delegate'), [...before, {
          target: 'host', method: 'feedback.submit', params: { ...params, idempotencyKey: idempotencyKey ?? key },
        }]);
        continue;
      }
      const { approval } = reply;
      assert.ok(approval);
      assert.equal(approval.status, 'pending');
      assert.equal(approval.kind, 'governed-action');
      assert.deepEqual(approval.governedAction?.params, params);
      assert.deepEqual(f.called('secretary.delegate'), before);
      const decided = await f.secretary<{ approval: SecretaryApproval }>('beryl', 'approvals.approve', { id: approval.id });
      assert.equal(decided.approval.status, 'approved');
      assert.deepEqual(f.called('secretary.delegate'), [...before, {
        target: 'host', method: 'feedback.submit', params: { ...params, idempotencyKey: idempotencyKey ?? approval.id },
      }]);
    }
  }
});

const openExternalAction = 'shell.openExternal';

test('shell.openExternal is a routine action for the chief and regular secretaries', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all' }, specialist: { approvalMode: 'auto-routine' } });
  const requests = [
    { secretaryId: 'chief', isChief: true, rawUrl: 'http://127.0.0.1:3000/path', url: 'http://127.0.0.1:3000/path' },
    { secretaryId: 'specialist', isChief: false,
      rawUrl: '  HTTPS://Example.test:8443/docs?q=1#section  ', url: 'https://example.test:8443/docs?q=1#section' },
  ];
  for (const { secretaryId, isChief, rawUrl } of requests) {
    const recordId = (await f.start(secretaryId)).session.recordId!;
    assert.equal((await f.state(secretaryId)).isChief, isChief);
    const { actions } = await f.tool<{ actions: Document[] }>(recordId, 'list_hikoo_actions', { query: openExternalAction });
    assert.deepEqual(actions, [{ action: openExternalAction, domain: 'selfAndPreferences', level: 'routine', title: '在默认浏览器打开网页' }]);
    const reply = await f.tool<{ applied?: true; approval?: SecretaryApproval }>(recordId, 'invoke_hikoo_action', {
      action: openExternalAction, params: { url: rawUrl },
    });
    assert.equal(reply.applied, true);
    assert.equal(reply.approval, undefined);
  }
  assert.deepEqual(f.called('secretary.delegate'), requests.map(({ url }) => ({ target: 'host', method: openExternalAction, params: { url } })));
});

test('shell.openExternal manual approval previews the normalized URL and delegates only once after approval', async t => {
  const f = await secretaryFixture(t, { chief: {}, specialist: { approvalMode: 'manual' } });
  const secretaryId = 'specialist', recordId = (await f.start(secretaryId)).session.recordId!;
  const invoke = async () => (await f.tool<{ approval: SecretaryApproval }>(recordId, 'invoke_hikoo_action', {
    action: openExternalAction, params: { url: ' HTTPS://Example.test:443 ' },
  })).approval;
  const approve = (id: string) => f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id });
  const params = { url: 'https://example.test/' };

  const pending = await invoke();
  assert.equal(pending.status, 'pending');
  assert.equal(pending.kind, 'governed-action');
  assert.deepEqual(pending.governedAction, {
    action: openExternalAction, domain: 'selfAndPreferences', level: 'routine', params, paramsPreview: JSON.stringify(params, null, 2),
  });
  assert.deepEqual(f.called('secretary.delegate'), []);

  await f.secretary(secretaryId, 'configure', { permissions: { selfAndPreferences: false } });
  await assert.rejects(approve(pending.id), { code: 'FORBIDDEN', details: { code: 'PERMISSION_DOMAIN_DISABLED', domain: 'selfAndPreferences' } });
  assert.equal((await f.state(secretaryId)).pendingApprovals, 1);
  const rejected = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.reject', { id: pending.id });
  assert.equal(rejected.approval.status, 'rejected');
  await f.secretary(secretaryId, 'configure', { permissions: { selfAndPreferences: true } });
  await assert.rejects(approve(pending.id), { code: 'FAILED_PRECONDITION' });

  const retry = await invoke();
  assert.equal(retry.status, 'pending');
  assert.deepEqual(f.called('secretary.delegate'), []);
  const decisions = await Promise.allSettled([approve(retry.id), approve(retry.id)]);
  const statuses = decisions.map(decision => decision.status === 'fulfilled' ? decision.value.approval.status : decision.reason.code);
  assert.deepEqual(statuses.sort(), ['FAILED_PRECONDITION', 'approved']);
  assert.deepEqual(f.called('secretary.delegate'), [{ target: 'host', method: openExternalAction, params }]);
});

test('automatic secretary actions recheck permissions, chief status and approval mode before delegation', async t => {
  const urlParams = { url: 'https://example.test/docs' };
  const cases = [
    {
      name: 'permission revoked', secretaryId: 'specialist', action: openExternalAction, params: urlParams,
      change: (f: Fixture) => f.secretary('specialist', 'configure', { permissions: { selfAndPreferences: false } }),
      restore: (f: Fixture) => f.secretary('specialist', 'configure', { permissions: { selfAndPreferences: true } }),
      error: { code: 'FORBIDDEN', details: { code: 'PERMISSION_DOMAIN_DISABLED', domain: 'selfAndPreferences' } },
    },
    {
      name: 'chief transferred', secretaryId: 'chief', action: 'autostart.set', params: { enabled: true },
      change: (f: Fixture) => f.secretary('specialist', 'setChief'),
      restore: (f: Fixture) => f.secretary('chief', 'setChief'),
      error: { code: 'FORBIDDEN', details: { code: 'CHIEF_SECRETARY_REQUIRED', action: 'autostart.set' } },
    },
    {
      name: 'manual approval enabled', secretaryId: 'specialist', action: openExternalAction, params: urlParams,
      change: (f: Fixture) => f.secretary('specialist', 'configure', { approvalMode: 'manual' }),
      restore: (f: Fixture) => f.secretary('specialist', 'configure', { approvalMode: 'auto-routine' }),
      error: { code: 'FAILED_PRECONDITION', details: undefined },
    },
  ];
  for (const { name, secretaryId, action, params, change, restore, error } of cases) await t.test(name, async t => {
    const settings = { approvalMode: 'auto-routine' };
    const f = await secretaryFixture(t, { chief: settings, specialist: settings });
    const recordId = (await f.start(secretaryId)).session.recordId!;
    const entered = deferred(), release = deferred(), requireToolSession = SecretarySlot.prototype.requireToolSession;
    let reads = 0;
    t.mock.method(SecretarySlot.prototype, 'requireToolSession', async function (this: SecretarySlot, record: string) {
      if (record === recordId && ++reads === 2) {
        entered.resolve();
        await release.promise;
      }
      return requireToolSession.call(this, record);
    });
    const invoke = () => f.tool<{ applied?: boolean }>(recordId, 'invoke_hikoo_action', { action, params });
    const invocation = Promise.allSettled([invoke()]);
    try {
      await Promise.race([entered.promise, invocation.then(() => assert.fail('Action finished before the execution-time check'))]);
      await change(f);
      assert.deepEqual(f.called('secretary.delegate'), []);
    } finally { release.resolve(); }
    const [result] = await invocation;
    const outcome = result.status === 'fulfilled' ? result.value : { code: result.reason.code, details: result.reason.details };
    assert.deepEqual({ outcome, delegations: f.called('secretary.delegate') }, { outcome: error, delegations: [] });

    await restore(f);
    assert.equal((await invoke()).applied, true);
    assert.deepEqual(f.called('secretary.delegate'), [{ target: 'host', method: action, params }]);
  });
});

test('shell.openExternal redacts fragment credentials from approvals and chat receipts', async t => {
  const secretaryId = 'specialist';
  const followUp = t.mock.method(SecretarySlot.prototype, 'enqueueApprovalFollowUp');
  const f = await secretaryFixture(t, { chief: {}, [secretaryId]: { approvalMode: 'manual' } }, undefined, {
    ...asAiHasWrittenPlugin,
    activate: context => asAiHasWrittenPlugin.activate({ ...context, host: {
      ...context.host,
      async callCapability<T>(...args: Parameters<typeof context.host.callCapability>) {
        const result = await context.host.callCapability<T>(...args);
        const [, method, params] = args;
        if (method === 'secretary.delegate' && params?.method === openExternalAction) {
          return { opened: true, url: (params.params as Document).url } as T;
        }
        return result;
      },
    } }),
  });
  const recordId = (await f.start(secretaryId)).session.recordId!;
  const token = 'fixture-fragment-token', signature = 'fixture-fragment-signature';
  const url = `https://example.test/docs?view=compact#access_token=${token}&sig=${signature}&expires_in=3600`;
  const safeUrl = 'https://example.test/docs?view=compact#access_token=%5BREDACTED%5D&sig=%5BREDACTED%5D&expires_in=3600';
  const approvalPath = join(f.dir, 'items', secretaryId, 'approvals.json');
  const { approval: pending } = await f.tool<{ approval: SecretaryApproval }>(recordId, 'invoke_hikoo_action', {
    action: openExternalAction, params: { url }, reason: url,
  });
  assert.equal(pending.status, 'pending');
  assert.deepEqual(f.called('secretary.delegate'), []);
  const pendingFile = await readFile(approvalPath, 'utf8');

  const { approval: approved } = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id: pending.id });
  assert.equal(approved.status, 'approved');
  const decidedFile = await readFile(approvalPath, 'utf8');
  const chatFile = await readFile(join(f.dir, 'items', secretaryId, 'chat.jsonl'), 'utf8');
  const { chat } = await f.state(secretaryId);
  const receipt = chat.find(row => row.kind === 'action-result' && row.actionResult?.status === 'approved');
  assert.ok(receipt);
  assert.equal(followUp.mock.callCount(), 1);
  const prompt = followUp.mock.calls[0].arguments[1];
  const snapshots = {
    pendingApproval: JSON.stringify(pending), pendingFile, approvedResult: JSON.stringify(approved.result), decidedFile,
    chatReceipt: receipt.text, chatFile, followUp: prompt,
  };
  const leaks = Object.entries(snapshots).filter(([, text]) => text.includes(token) || text.includes(signature)).map(([name]) => name);
  assert.deepEqual(leaks, []);
  assert.equal(pending.governedAction?.hasEphemeralSecret, true);
  assert.equal(pending.governedAction?.params, undefined);
  assert.equal(pending.governedAction?.paramsPreview, JSON.stringify({ url: safeUrl }, null, 2));
  assert.equal(pending.reason, undefined);
  assert.deepEqual(approved.result, { summary: safeUrl, data: { opened: true, url: safeUrl } });
  assert.ok(receipt.text.includes(safeUrl));
  assert.ok(prompt.includes(safeUrl));
  assert.deepEqual(f.called('secretary.delegate'), [{ target: 'host', method: openExternalAction, params: { url } }]);
});

test('shell.openExternal expires pending fragment credentials on reload and preserves ordinary anchors', async t => {
  const secretaryId = 'specialist';
  const f = await secretaryFixture(t, { chief: {}, [secretaryId]: { approvalMode: 'manual' } });
  const recordId = (await f.start(secretaryId)).session.recordId!;
  const invoke = async (url: string) => (await f.tool<{ approval: SecretaryApproval }>(recordId, 'invoke_hikoo_action', {
    action: openExternalAction, params: { url },
  })).approval;
  const approve = (id: string) => f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id });
  const withSecret = await invoke('https://example.test/docs#access_token=fixture-reload-token');
  const anchor = 'https://example.test/docs#section-1';
  const withAnchor = await invoke(anchor);
  assert.deepEqual(withAnchor.governedAction, {
    action: openExternalAction, domain: 'selfAndPreferences', level: 'routine', params: { url: anchor },
    paramsPreview: JSON.stringify({ url: anchor }, null, 2),
  });
  await f.reload();
  await assert.rejects(approve(withSecret.id), { code: 'FAILED_PRECONDITION', details: { code: 'SECRETARY_ACTION_SECRET_EXPIRED' } });
  assert.deepEqual(f.called('secretary.delegate'), []);
  assert.equal((await approve(withAnchor.id)).approval.status, 'approved');
  assert.deepEqual(f.called('secretary.delegate'), [{ target: 'host', method: openExternalAction, params: { url: anchor } }]);
});

test('shell.openExternal rejects invalid URL and extra parameters before approval or delegation', async t => {
  const f = await secretaryFixture(t, { chief: {}, specialist: { approvalMode: 'manual' } });
  const secretaryId = 'specialist', recordId = (await f.start(secretaryId)).session.recordId!;
  const urls = [
    'file:///etc/passwd', 'file://localhost/Applications/Calculator.app', '/Applications/Calculator.app', './run.sh',
    'C:\\Windows\\System32\\calc.exe', '\\\\evil\\share\\a.exe',
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)',
    'blob:https://example.com/uuid', 'about:blank',
    'mailto:a@b.com', 'hikoo://market/install', 'vortex://app/', 'vscode://file/...',
    'x-apple.systempreferences:com.apple.preference.security', 'smb://1.2.3.4/share', 'ws://127.0.0.1:9222',
    'https://trusted.com@evil.com/login', 'http://user:pass@example.com/', 'https://example.com/a b',
    'https://example.com/\nfoo', '', 'http://', 'https://example.test/' + 'a'.repeat(4096), 'https://example.test/' + 'é'.repeat(700),
  ];
  const extraParams = { url: 'https://example.test/', extra: 1 };
  const invalidParams = [...urls.map(url => ({ url })), {}, { url: 42 }, extraParams];
  const assertInvalid = async (params: Document, approvalMode: 'manual' | 'auto-routine') => {
    await assert.rejects(f.tool(recordId, 'invoke_hikoo_action', { action: openExternalAction, params }),
      { code: 'INVALID_ARGUMENT' }, `${approvalMode} ${JSON.stringify(params).slice(0, 100)}`);
    assert.equal(f.called('secretary.delegate').length, 0);
  };
  for (const params of invalidParams) await assertInvalid(params, 'manual');
  assert.equal((await f.state(secretaryId)).pendingApprovals, 0);

  await f.secretary(secretaryId, 'configure', { approvalMode: 'auto-routine' });
  await assertInvalid({ url: 'javascript:alert(1)' }, 'auto-routine');
  await assertInvalid(extraParams, 'auto-routine');
  assert.equal((await f.state(secretaryId)).pendingApprovals, 0);
});

test('billing and gateway routing changes require an approval in auto-all', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all', permissions: { aiInfraAndTooling: true } } });
  const { session: { recordId } } = await f.start('chief');
  const invoke = (action: string) => f.tool<{ approval?: SecretaryApproval; applied?: true }>(recordId!, 'invoke_hikoo_action', {
    action, params: { id: 'fixture' },
  });
  for (const action of ['gateways.save', 'gateways.delete', 'gateway.network.save']) {
    const { approval } = await invoke(action);
    assert.equal(approval?.status, 'pending', action);
    assert.equal(approval?.governedAction?.action, action);
  }
  assert.deepEqual(f.called('secretary.delegate'), []);
  for (const action of ['gateways.test', 'gateways.listModels', 'gateways.list', 'gateways.get', 'gateway.network.get',
    'gateway.usage.get', 'gateway.pricing.get']) assert.equal((await invoke(action)).applied, true, action);
});

test('feedback rejects contact, attachments and other invalid parameters before creating a proposal', async t => {
  const f = await secretaryFixture(t, { aster: {} });
  const { session: { recordId } } = await f.start('aster');
  for (const invalid of [
    { contact: 'sample@example.invalid' }, { attachments: [] }, { contact: null }, { attachments: null },
    { category: 'unknown' }, { description: ' \t ' }, { originPageId: 'unrecognized' },
    { includeDiagnostics: 'true' }, { publishPublicIssue: 1 }, { idempotencyKey: 1 }, { unexpected: true },
  ]) {
    await assert.rejects(f.tool(recordId!, 'invoke_hikoo_action', {
      action: 'feedback.submit', params: { category: 'bug', description: '保存后设置没有生效。', ...invalid },
    }), { code: 'INVALID_ARGUMENT' }, Object.keys(invalid).join(', '));
  }
  assert.equal((await f.state('aster')).pendingApprovals, 0);
  assert.deepEqual(f.called('secretary.delegate'), []);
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
    if (method !== 'market.preview') return (params as Document).previewId === previewId ? installResult : { ok: false, error: stale };
    if ((params as Document).id === 'group-templates/billing') return { previewId, gateways: [{ id: 'billing' }], packages: [] };
    if ((params as Document).id === 'group-templates/provider') return { previewId, gateways: [], packages: [{ type: 'provider_preset' }] };
    if ((params as Document).id === 'group-templates/plain') return { previewId, gateways: [], packages: [] };
    return { previewId };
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
  assert.deepEqual(await install(params, reason), { applied: false, result: installResult });
  const { chat, pendingApprovals } = await f.state('aster');
  assert.equal(pendingApprovals, 0);
  assert.match(chat.at(-1)?.text ?? '', /执行失败：PREVIEW_CHANGED：/);
  installResult = { ok: true };
  assert.deepEqual(await install(params, reason), { applied: true, result: installResult });
  assert.equal((await f.state('aster')).pendingApprovals, 0);
  assert.deepEqual(calls.at(-1), ['market', 'market.install', params, 'hikoo.market']);

  await t.test('auto-all requires a reason for ordinary installs', async () => {
    const count = calls.length;
    await assert.rejects(install(params), { code: 'INVALID_ARGUMENT', message: /non-empty reason/ });
    assert.equal(calls.length, count);
  });
  await t.test('auto-all lets the market reject an outdated non-billing preview without filing an approval', async () => {
    const outdated = { ...params, id: 'group-templates/plain', previewId: '9'.repeat(64) };
    assert.deepEqual(await install(outdated, reason), { applied: false, result: { ok: false, error: stale } });
    assert.equal((await f.state('aster')).pendingApprovals, 0);
    assert.deepEqual(calls.at(-1), ['market', 'market.install', outdated, 'hikoo.market']);
  });
  await t.test('auto-all defers money-related installs to a human', async () => {
    const installs = () => (calls as unknown[][]).filter(row => row[1] === 'market.install').length;
    const before = installs();
    const cases = [
      { ...params, id: 'provider-presets/billing' },
      privateParams,
      { ...params, options: { routes: { 'route-a': { gateway: 'billing' } } } },
      { ...params, id: 'group-templates/billing', options: {} },
      { ...params, id: 'group-templates/provider' },
      { ...params, id: 'group-templates/incomplete-preview' },
    ];
    for (const input of cases) assert.equal((await install(input, reason)).approval?.status, 'pending');
    assert.equal(installs(), before);
    const plain = { ...params, id: 'group-templates/plain', options: {} };
    assert.equal((await install(plain, reason)).applied, true);
    assert.equal(installs(), before + 1);
  });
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
