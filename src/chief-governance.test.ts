import { strict as assert } from 'node:assert';
import { lstat, mkdir, readdir, readFile, readlink, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { unavailable, type ChannelBinding, type ChannelBridgeInboundResponse, type HarnessTurnResult, type SessionSandboxSpec } from '@hikoo-core/ai-law-contracts';
import type { Document } from '@hikoo-core/ai-scroll-spec';
import { deferred, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';
import { PLUGIN_ID, type RelayThreadDetailResponse, type RelayThreadMeta } from './contract.js';
import { writeDoc } from './docs.js';
import { Members } from './members.js';
import { SecretarySlot } from './secretary-session.js';
import { SecretaryItemStore, SecretaryStore, type SecretaryApproval } from './secretary-store.js';
import { SecretaryTurns } from './secretary-turns.js';
import { GroupStore, type ProjectGroup } from './store.js';

type Fixture = Awaited<ReturnType<typeof secretaryFixture>>;
type ActionReply<T> = { applied: true; result: T } | { approval: SecretaryApproval };
const invokeFrom = (f: Fixture, recordId: string) => <T = unknown>(action: string, params?: Document) =>
  f.tool<ActionReply<T>>(recordId, 'invoke_hikoo_action', { action, params });
const approve = (f: Fixture, secretaryId: string, id: string) =>
  f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id }).then(reply => reply.approval);
const forbidden = (code: string, action?: string) => ({ code: 'FORBIDDEN', details: { code, ...(action && { action }) } });
const groupAt = (f: Fixture, workspaceId = 'main') => f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId }).then(reply => reply.group);
const catalog = (f: Fixture) => f.rpc<{ chiefSecretaryId?: string; secretaries: { id: string }[] }>('secretary.list');
const registryFile = (f: Fixture) => join(f.dir, 'secretaries.json');
const main = { workspaceId: 'main' };
const chief = { secretaryId: 'chief' };
const deputy = { secretaryId: 'deputy' };
const marketCaller = { callerKind: 'plugin', callerId: 'hikoo.market', callerPrivileges: ['market'] } as const;

function ownedChannel(secretaryId: string) {
  const account = { accountId: 'default', enabled: true, state: 'connected', label: 'Support',
    secretaryId: secretaryId as string | null, bindings: [
      { externalChatId: 'private', label: 'Contact', target: { kind: 'secretary', secretaryId } },
    ] as ChannelBinding[] };
  const channel: NonNullable<Parameters<typeof secretaryFixture>[2]> = {
    id: 'fixture-channel',
    call(method, params) {
      if (method === 'channel.status') return { accounts: [structuredClone(account)] };
      if (method === 'channel.config.get') return structuredClone(account);
      if (method === 'channel.account.bindSecretary') {
        if (account.secretaryId !== params.secretaryId) {
          account.secretaryId = params.secretaryId as string | null;
          account.bindings = account.bindings.map(binding => ({ ...binding, target: { kind: 'secretary' } }));
        }
      } else if (method === 'channel.bindings.set') account.bindings = params.bindings as ChannelBinding[];
      else if (method === 'channel.deliver') return { delivered: true };
      else assert.fail(method);
      return {};
    },
  };
  const inbound = (f: Fixture) => f.rpc<ChannelBridgeInboundResponse>('channelBridge.inbound', {
    externalChatId: 'private', externalMessageId: 'message', text: 'Hello', target: { kind: 'secretary' },
  }, { callerKind: 'plugin', callerId: channel.id });
  const receipt = (reassignedToSecretaryId: string | null) => ({
    pluginId: channel.id, accountId: account.accountId, label: account.label, reassignedToSecretaryId,
  });
  return { channel, account, inbound, receipt };
}

function applied<T>(reply: ActionReply<T>) {
  assert.ok('applied' in reply, 'Expected direct execution');
  return reply.result;
}

function pending(reply: ActionReply<unknown>) {
  assert.ok('approval' in reply, 'Expected approval');
  assert.equal(reply.approval.status, 'pending');
  return reply.approval.id;
}

test('task overviews scope reads to requested workspaces and intersect secretary access', async t => {
  const f = await secretaryFixture(t, { chief: {}, deputy: {} });
  await f.workspace('owned', { secretaryId: 'deputy' });
  await f.workspace('ungrouped', { grouped: false });
  await f.rpc('progress.set', { workspaceId: 'owned', progress: { title: 'Plan', status: 'in_progress',
    steps: [{ title: 'Deliver', status: 'queued', owner: 'lead' }] } });
  type Overview = { groups: { workspaceId: string; steps: { title: string }[] }[] };
  const overview = (workspaceIds?: string[]) => f.rpc<Overview>('tasks.overview', workspaceIds ? { workspaceIds } : {});
  const { session } = await f.start('deputy');
  const action = async (workspaceIds?: string[]) => applied(await invokeFrom(f, session.recordId!)<Overview>(
    'tasks.overview', workspaceIds ? { workspaceIds } : {}));
  assert.deepEqual((await overview()).groups.map(group => group.workspaceId).sort(), ['main', 'owned']);
  const scoped = await overview(['missing', 'owned', 'ungrouped', 'owned']);
  assert.deepEqual(scoped.groups.map(group => [group.workspaceId, group.steps.map(step => step.title)]), [['owned', ['Deliver']]]);
  assert.deepEqual(await action(['main', 'owned', 'owned']), scoped);
  assert.deepEqual(await action(), scoped);

  const lookup = t.mock.method(GroupStore.prototype, 'location'), list = t.mock.method(GroupStore.prototype, 'listGroupRows');
  assert.deepEqual([await overview([]), await action([])], [{ groups: [] }, { groups: [] }]);
  assert.equal(lookup.mock.callCount() + list.mock.callCount(), 0);
});

test('T1 chief governance uses live RPCs, configured grants and approvals', { timeout: 10_000 }, async t => {
  await t.test('approved self rotation still waits for other pending approvals', async t => {
    const f = await secretaryFixture(t, { chief: { approvalMode: 'manual' } });
    const { session } = await f.start('chief'), invoke = invokeFrom(f, session.recordId!);
    const other = pending(await invoke('secretary.create', { id: 'deputy' }));
    const rotate = async () => approve(f, 'chief', pending(await invoke('secretary.session.rotate', chief)));
    assert.equal((await rotate()).status, 'failed');
    assert.equal((await f.state('chief')).session.recordId, session.recordId);
    await f.secretary('chief', 'approvals.reject', { id: other });
    await until(async () => !(await f.state('chief')).session.busy);
    assert.equal((await rotate()).status, 'approved');
    assert.notEqual((await f.state('chief')).session.recordId, session.recordId);
  });
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-routine', permissions: { workspaceAndRepos: true } }, deputy: {} });
  const { session } = await f.start('chief'), invoke = invokeFrom(f, session.recordId!);
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method === 'sessions.nativeCandidates') return Promise.resolve({ items: [{ nativeSessionId: 'candidate', targetId: 'test-cli' }] });
    if (method === 'sessions.activeInWorkspace') return Promise.resolve([]);
    return call.call(this, method, params);
  });
  assert.equal(applied(await invoke<{ chiefSecretaryId: string }>('secretary.list')).chiefSecretaryId, 'chief');
  assert.equal(applied(await invoke<Awaited<ReturnType<Fixture['state']>>>('secretary.get', deputy)).config.id, 'deputy');
  assert.deepEqual(applied(await invoke('secretary.nativeSessions.list', deputy)), {
    items: [{ nativeSessionId: 'candidate', targetId: 'test-cli' }],
  });
  assert.deepEqual(applied(await invoke('secretary.setUserTags', { ...deputy, tags: ['运维'] })), ['运维']);
  assert.deepEqual((await f.state('deputy')).userTags, ['运维']);

  const createId = pending(await invoke('secretary.create', { id: 'third', identity: 'worker', enabled: true, dispatchOnly: false }));
  await assert.rejects(f.state('third'), { details: { code: 'SECRETARY_NOT_FOUND' } });
  assert.equal((await approve(f, 'chief', createId)).status, 'approved');
  assert.equal((await f.state('third')).config.dispatchOnly, false);
  await f.secretary('chief', 'configure', { approvalMode: 'manual' });
  const configureId = pending(await invoke('secretary.configure', {
    ...deputy, permissions: { groupOperations: false }, approvalMode: 'auto-all', enabled: false,
    identity: 'replacement', soul: 'Deputy SOUL', memory: 'Deputy memory',
  }));
  assert.equal((await approve(f, 'chief', configureId)).status, 'approved');
  const { config, soul, memory } = await f.state('deputy');
  assert.deepEqual([config.enabled, config.identity, config.approvalMode, config.permissions?.groupOperations, soul, memory],
    [false, 'replacement', 'auto-all', false, 'Deputy SOUL', 'Deputy memory']);
  const bindingId = pending(await invoke('secretary.setGroups', { ...deputy, workspaceIds: ['main'] }));
  assert.equal((await approve(f, 'chief', bindingId)).status, 'approved');
  assert.equal((await groupAt(f)).secretaryId, 'deputy');

  const managed = { workspaceId: 'managed' };
  await f.workspace(managed.workspaceId, { grouped: false });
  const draftGroup = { ...secretaryGroup, leadFullControl: true, secretaryId: 'deputy',
    members: [...secretaryGroup.members, { ...secretaryGroup.members[0], id: 'alternate' }] };
  const groupId = pending(await invoke('groups.create', { ...managed, group: draftGroup }));
  assert.equal((await approve(f, 'chief', groupId)).status, 'approved');
  assert.equal((await groupAt(f, managed.workspaceId)).secretaryId, 'deputy');

  await f.secretary('chief', 'configure', { approvalMode: 'auto-all' });
  applied(await invoke('groups.update', { ...managed, group: { ...draftGroup, secretaryId: 'third', leadFullControl: false, leadMemberId: 'alternate' } }));
  const updated = await groupAt(f, managed.workspaceId);
  assert.deepEqual([updated.secretaryId, updated.leadFullControl, updated.leadMemberId], ['third', false, 'alternate']);
  const started = applied(await invoke<{ session: { sessionId: string } }>('secretary.start', { secretaryId: 'third' }));
  assert.deepEqual(applied(await invoke('secretary.interrupt', { secretaryId: 'third' })), { interrupted: true });
  const attached = applied(await invoke<{ config: { nativeSessionId: string }; session: { sessionId: string } }>(
    'secretary.session.attach', { secretaryId: 'third', nativeSessionId: 'candidate', cwd: f.root }));
  assert.equal(f.live.has(started.session.sessionId), false);
  assert.equal(attached.config.nativeSessionId, 'candidate');
  applied(await invoke('secretary.stop', { secretaryId: 'third' }));
  assert.equal(f.live.has(attached.session.sessionId), false);
  await assert.rejects(invoke('secretary.fallback.apply', { secretaryId: 'third' }), { details: { code: 'FALLBACK_RECOMMENDATION_CHANGED', secretaryId: 'third' } });
  await assert.rejects(invoke('secretary.fallback.restore', { secretaryId: 'third' }), { details: { code: 'FALLBACK_ORIGIN_UNAVAILABLE', secretaryId: 'third' } });
  assert.deepEqual(applied(await invoke('secretary.delete', { secretaryId: 'third' })), { deleted: true, chiefSecretaryId: 'chief' });

  const quickRoot = join(dirname(f.root), 'quick');
  await mkdir(quickRoot);
  assert.equal(applied(await invoke<{ id: string }>('workspaces.quickCreate', { name: 'Quick', id: 'quick', rootPath: quickRoot })).id, 'quick');
  assert.equal(applied(await invoke<{ archived: boolean }>('workspaces.setArchived', { workspaceId: 'quick', archived: true })).archived, true);
  const { name } = await writeDoc(f.root, secretaryGroup, 'lead', { title: 'Decision', content: 'Approved.' });
  assert.match(JSON.stringify(applied(await invoke('docs.list', main))), new RegExp(name));
  assert.match(applied(await invoke<{ content: string }>('docs.read', { ...main, name })).content, /Approved/);
  assert.equal(applied(await invoke<{ memberId: string }>('members.context', { ...main, memberId: 'lead' })).memberId, 'lead');
  for (const action of ['chat.list', 'members.quota.refresh', 'members.stopAll']) applied(await invoke(action, main));
  await assert.rejects(invoke('idle.dismiss', { ...main, escalatedId: 'gone' }), { code: 'NOT_FOUND' });
  applied(await invoke('templates.save', { id: 'standard', group: secretaryGroup }));
  assert.deepEqual(applied(await invoke('templates.setUserTags', { id: 'standard', tags: ['通用'] })), ['通用']);
  applied(await invoke('listPrefs.setMany', { items: [{ key: 'group:main', pinned: true }] }));
  applied(await invoke('groups.setLifecycle', { ...main, lifecycle: 'completed' }));
  assert.deepEqual(applied(await invoke<{ prefs: { archived: string[] } }>('listPrefs.archiveCompleted')).prefs.archived, ['group:main']);

  const workspaceId = 'relay';
  await f.workspace(workspaceId, { grouped: false });
  const { id: threadId } = applied(await invoke<{ id: string }>('relay.create', { workspaceId }));
  assert.deepEqual(applied(await invoke<{ subagents: unknown[] }>('relay.get', { workspaceId, threadId })).subagents, []);

  const relays = async () => applied(await invoke<{ id: string }[]>('relay.list')).map(row => row.id);
  let turn: 'patrol' | 'escalation' = 'patrol';
  const patrol = t.mock.getter(SecretarySlot.prototype, 'runningPatrol', () => turn === 'patrol');
  const escalation = t.mock.getter(SecretarySlot.prototype, 'runningEscalation', () => turn === 'escalation'
    ? { ...main, groupName: 'Project', escalatedId: 'cycle', escalateMinutes: 1 } : undefined);
  assert.deepEqual(await relays(), [threadId]);
  assert.deepEqual(applied(await invoke<{ subagents: unknown[] }>('relay.get', { workspaceId, threadId })).subagents, []);
  turn = 'escalation';
  assert.deepEqual(await relays(), []);
  await assert.rejects(invoke('relay.get', { workspaceId, threadId }), { code: 'FORBIDDEN', message: /triggering group/ });
  pending(await invoke('secretary.configure', { ...deputy, permissionMode: 'full-access' }));
  assert.notEqual((await f.state('deputy')).config.permissionMode, 'full-access');
  for (const settings of [
    { permissionMode: 'full-access' }, { permissions: { channelsAndPlugins: true } },
    { approvalMode: 'auto-all' }, { autonomousGroupControl: true },
  ]) {
    await assert.rejects(invoke('secretary.configure', { ...chief, ...settings }), forbidden('SECRETARY_META_LOCKED'));
  }

  for (const background of ['patrol', 'escalation'] as const) {
    turn = background;
    await f.secretary('chief', 'configure', { approvalMode: 'auto-all' });
    const enabled = background === 'patrol';
    applied(await invoke('secretary.configure', { ...deputy, enabled }));
    assert.equal((await f.state('deputy')).config.enabled, enabled);
    for (const approvalMode of ['manual', 'auto-routine']) {
      await f.secretary('chief', 'configure', { approvalMode });
      pending(await invoke('secretary.configure', { ...deputy, enabled: !enabled }));
      assert.equal((await f.state('deputy')).config.enabled, enabled);
    }
  }
  patrol.mock.restore();
  escalation.mock.restore();
  await f.secretary('chief', 'configure', { approvalMode: 'auto-all' });

  f.emit(session.sessionId, { type: 'turn-started', messageId: 'turn' });
  await assert.rejects(invoke('secretary.session.attach', { ...chief, nativeSessionId: 'candidate' }), { code: 'BUSY' });
  await assert.rejects(invoke('secretary.session.rotate', chief), { code: 'BUSY' });
  for (const [action, settings] of [
    ['secretary.stop', {}], ['secretary.session.reset', {}], ['secretary.session.detach', {}],
    ['secretary.configure', { dispatchOnly: false }], ['secretary.configure', { enabled: false, soul: 'My new SOUL' }],
  ] as const) {
    const { session: before } = await f.start('chief');
    applied(await invokeFrom(f, before.recordId!)(action, { ...chief, ...settings }));
    assert.equal(f.live.has(before.sessionId!), true);
    await until(() => !f.live.has(before.sessionId!));
  }
  const chiefConfig = (await f.state('chief')).config;
  assert.equal(chiefConfig.enabled, false);
  assert.equal(chiefConfig.dispatchOnly, false);
});

test('T2 self-delete validates and atomically hands off the chief, with direct and approved receipts', { timeout: 10_000 }, async t => {
  for (const approvalMode of ['auto-all', 'manual']) await t.test(approvalMode, async t => {
    const f = await secretaryFixture(t, { chief: { approvalMode }, deputy: {}, third: {} });
    await f.bind('chief', 'main');
    const { session } = await f.start('chief'), sessionId = session.sessionId!, invoke = invokeFrom(f, session.recordId!);
    const before = await readFile(registryFile(f), 'utf8');
    const request = (handoffToSecretaryId?: string) => invoke('secretary.delete', { ...chief, handoffToSecretaryId });
    if (approvalMode === 'auto-all') {
      await assert.rejects(request(), { code: 'CONFLICT', details: { code: 'CHIEF_SECRETARY_HANDOFF_REQUIRED' } });
      await assert.rejects(request('chief'), { code: 'INVALID_ARGUMENT' });
      await assert.rejects(request('missing'), { code: 'NOT_FOUND', details: { code: 'SECRETARY_NOT_FOUND' } });
      await assert.rejects(invoke('secretary.delete', { ...deputy, handoffToSecretaryId: 'third' }), { code: 'INVALID_ARGUMENT' });
      assert.equal(await readFile(registryFile(f), 'utf8'), before);
      assert.equal((await groupAt(f)).secretaryId, 'chief');
    }

    const entered = deferred(), reply = deferred<HarnessTurnResult>(), call = Members.prototype.call;
    t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
      if (method !== 'harness.send' || params?.sessionId !== sessionId) return call.call(this, method, params);
      entered.resolve();
      return reply.promise;
    });
    const { messageId } = await f.secretary<{ messageId: string }>('chief', 'chat.send', { text: 'Delete while my turn is active.' });
    const turnResult = { messageId, nativeSessionId: 'thread', accepted: true, complete: true };
    t.after(() => reply.resolve(turnResult));
    await entered.promise;
    const receipt = await request('third');
    const expected = { deleted: true, selfDeleted: true, chiefSecretaryId: 'third' };
    if (approvalMode === 'manual') {
      const approved = await approve(f, 'chief', pending(receipt));
      assert.equal(approved.status, 'approved');
      assert.ok(approved.decidedAt && !Number.isNaN(Date.parse(approved.decidedAt)));
      assert.deepEqual(approved.result?.data, expected);
    } else assert.deepEqual(applied(receipt), expected);
    assert.equal(f.live.has(sessionId), true);
    const itemsPath = join(f.dir, 'items', 'chief');
    await assert.rejects(lstat(itemsPath), { code: 'ENOENT' });
    const registry = JSON.parse(await readFile(registryFile(f), 'utf8'));
    assert.deepEqual([registry.chiefSecretaryId, registry.items.map((item: { id: string }) => item.id)], ['third', ['deputy', 'third']]);
    assert.equal((await groupAt(f)).secretaryId, undefined);
    f.emit(sessionId, { type: 'async-reply', replyId: 'late', text: 'Late reply' });
    reply.resolve({ ...turnResult, text: 'Late completion' });
    await until(() => !f.live.has(sessionId));
    await assert.rejects(lstat(itemsPath), { code: 'ENOENT' });
    assert.deepEqual(f.called('harness.closeSession').filter(p => p.sessionId === sessionId), [{ sessionId }]);

    const next = invokeFrom(f, (await f.start('third')).session.recordId!);
    await f.secretary('third', 'configure', { approvalMode: 'auto-all' });
    assert.deepEqual(applied(await next('secretary.setChief', deputy)), { chiefSecretaryId: 'deputy' });
    const elected = invokeFrom(f, (await f.start('deputy')).session.recordId!);
    await f.secretary('deputy', 'configure', { approvalMode: 'auto-all' });
    assert.deepEqual(applied(await elected('secretary.delete', { secretaryId: 'third' })), { deleted: true, chiefSecretaryId: 'deputy' });
  });
});

test('T3 last chief clears registry and private metadata, unbinds the channel, and defers the close', { timeout: 5000 }, async t => {
  const { channel, account, inbound, receipt } = ownedChannel('chief');
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all', userTags: ['private'] } }, channel);
  const { session } = await f.start('chief'), invoke = invokeFrom(f, session.recordId!);
  const before = await readFile(registryFile(f), 'utf8'), key = 'secretary:chief';
  await f.rpc('listPrefs.set', { key, pinned: true });
  await assert.rejects(invoke('secretary.delete', { ...chief, handoffToSecretaryId: 'chief' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(invoke('secretary.delete', { ...chief, handoffToSecretaryId: 'missing' }), { details: { code: 'SECRETARY_NOT_FOUND' } });
  assert.equal(await readFile(registryFile(f), 'utf8'), before);

  t.mock.timers.enable({ apis: ['setImmediate'] });
  assert.deepEqual(applied(await invoke('secretary.delete', chief)), {
    deleted: true, selfDeleted: true, chiefSecretaryId: null, unboundChannels: [receipt(null)],
  });
  assert.equal(f.live.has(session.sessionId!), true);
  assert.equal(account.secretaryId, null);
  assert.deepEqual(account.bindings, [{ externalChatId: 'private', label: 'Contact', target: { kind: 'secretary' } }]);
  await assert.rejects(inbound(f), { code: 'FAILED_PRECONDITION', details: { code: 'CHANNEL_ACCOUNT_NOT_BOUND' } });
  assert.deepEqual(f.called('tags.remove').filter(p => p.kind === 'secretary'), [{ kind: 'secretary', id: 'chief' }]);
  const prefs = (await f.rpc<{ listPrefs: { pinned: string[] } }>('groups.list')).listPrefs;
  assert.ok(!prefs.pinned.includes(key));
  await assert.rejects(lstat(join(f.dir, 'items', 'chief')), { code: 'ENOENT' });
  const registry = JSON.parse(await readFile(registryFile(f), 'utf8'));
  assert.deepEqual(registry.items, []);
  assert.ok(!Object.hasOwn(registry, 'chiefSecretaryId'));
  await f.reload();
  assert.equal(f.live.has(session.sessionId!), false);
  assert.equal(f.called('harness.closeSession').filter(p => p.sessionId === session.sessionId).length, 1);
  assert.deepEqual(await catalog(f), { chiefSecretaryId: undefined, secretaries: [] });
});

test('a turn claim released after self-delete does not recreate the private directory', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all' } });
  const { session } = await f.start('chief');
  const proto = SecretaryTurns.prototype as unknown as { claim(...args: unknown[]): Promise<unknown> };
  const original = proto.claim, entered = deferred(), release = deferred(), finished = deferred();
  t.mock.method(proto, 'claim', async function (this: SecretaryTurns, ...args: unknown[]) {
    entered.resolve();
    try {
      await release.promise;
      return await original.apply(this, args);
    } finally { finished.resolve(); }
  });
  try {
    await f.secretary('chief', 'chat.send', { text: 'Wait before claiming' });
    await entered.promise;
    assert.deepEqual(applied(await invokeFrom(f, session.recordId!)('secretary.delete', chief)),
      { deleted: true, selfDeleted: true, chiefSecretaryId: null });
  } finally { release.resolve(); }
  await finished.promise;
  await assert.rejects(lstat(join(f.dir, 'items', 'chief')), { code: 'ENOENT' });
  assert.deepEqual(f.called('harness.send'), []);
});

test('self.configure waits through a slow receipt write before closing the old session', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-routine' } });
  const { session } = await f.start('chief');
  const original = SecretaryItemStore.prototype.appendChat, entered = deferred(), release = deferred();
  t.mock.method(SecretaryItemStore.prototype, 'appendChat', async function (this: SecretaryItemStore, ...args: Parameters<typeof original>) {
    if (args[0].kind === 'action-result') {
      entered.resolve();
      await release.promise;
    }
    return original.apply(this, args);
  });
  const changing = invokeFrom(f, session.recordId!)('self.configure', { soul: 'Updated SOUL' });
  try {
    await Promise.race([entered.promise, changing.then(() => assert.fail('Expected an audit write'))]);
    await delay(80);
    assert.ok(f.live.has(session.sessionId!));
  } finally { release.resolve(); }
  applied(await changing);
  assert.ok(f.live.has(session.sessionId!));
  await until(() => !f.live.has(session.sessionId!));
  assert.equal((await f.state('chief')).soul, 'Updated SOUL');
});

test('deletion commits the registry before removing private data', async t => {
  const f = await secretaryFixture(t, { chief: { soul: 'Preserve on failed commit' } });
  const store = SecretaryStore.prototype, remove = store.removeItem;
  const failedWrite = t.mock.method(store, 'saveConfigs', async () => { throw new Error('Registry write failed'); });
  await assert.rejects(f.secretary('chief', 'delete'), /Registry write failed/);
  assert.equal((await f.state('chief')).soul, 'Preserve on failed commit');
  assert.equal((await catalog(f)).chiefSecretaryId, 'chief');
  failedWrite.mock.restore();
  t.mock.method(store, 'removeItem', async function (this: SecretaryStore, id: string) {
    assert.deepEqual((await this.readRegistry()).items, []);
    return remove.call(this, id);
  });
  assert.deepEqual(await f.secretary('chief', 'delete'), { deleted: true, chiefSecretaryId: null });
  await assert.rejects(lstat(join(f.dir, 'items', 'chief')), { code: 'ENOENT' });
});

test('sidebar batch archive needs approval and rejects active sessions before changing preferences', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-routine' } });
  const session = (await f.start('chief')).session;
  const invoke = invokeFrom(f, session.recordId!);
  const projects = t.mock.method(GroupStore.prototype, 'project');
  await groupAt(f);
  const { host } = projects.mock.calls[0].this as GroupStore;
  const call = host.callCapability;
  let active = true;
  t.mock.method(host, 'callCapability', async (capability: string, method: string, params?: Document, options?: Parameters<typeof call>[3]) =>
    method === 'sessions.activeInWorkspace' ? (active ? [{ id: 'active' }] : []) : call(capability, method, params, options));
  const key = 'group:main';
  const item = { key, archived: true };
  applied(await invoke('listPrefs.set', { key, pinned: true }));
  applied(await invoke('listPrefs.setMany', { items: [{ key, pinned: true }] }));
  const batch = () => invoke('listPrefs.setMany', { items: [item] });
  const denial = await approve(f, 'chief', pending(await batch()));
  assert.equal(denial.status, 'failed');
  assert.match(denial.result?.error ?? '', /存在运行中的成员会话/);
  assert.notEqual((await groupAt(f)).lifecycle, 'completed');
  await f.rpc('groups.setLifecycle', { ...main, lifecycle: 'completed' });
  await f.rpc('listPrefs.set', { key, pinned: true });
  const archive = () => invoke('listPrefs.archiveCompleted');
  assert.equal((await approve(f, 'chief', pending(await archive()))).status, 'failed');
  const prefs = () => f.rpc<{ listPrefs: { pinned: string[]; archived: string[] } }>('groups.list').then(result => result.listPrefs);
  assert.deepEqual(await prefs(), { pinned: [key], archived: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'] });
  active = false;
  assert.equal((await approve(f, 'chief', pending(await archive()))).status, 'approved');
  assert.deepEqual(await prefs(), { pinned: [], archived: [key], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'] });
});

test('chief relay sends require high approval only when they carry identity overrides', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-routine' } });
  const { session } = await f.start('chief');
  const invoke = invokeFrom(f, session.recordId!);
  const workspaceId = 'relay-approval', identityRef = { identity: 'worker' };
  await f.workspace(workspaceId, { grouped: false });
  const { id: threadId } = await f.rpc<RelayThreadMeta>('relay.create', { workspaceId, identityRef });
  const key = { workspaceId, threadId };
  const get = () => f.rpc<RelayThreadDetailResponse>('relay.get', key);
  const send = (text: string, override?: Document) => invoke('relay.send', { ...key, text, ...override });
  const idle = () => until(async () => (await get()).meta.status === 'idle');

  applied(await send('Ordinary relay message'));
  await idle();
  const before = await get(), model = 'provider/custom';
  const approvalId = pending(await send('Use the temporary model', { model }));
  assert.equal((await get()).meta.identityOverrides, undefined);
  assert.deepEqual((await get()).events, before.events);
  assert.equal((await approve(f, 'chief', approvalId)).status, 'approved');
  await idle();
  const approved = await get();
  assert.deepEqual(approved.meta.identityOverrides?.['identity:worker'], { model });
  assert.deepEqual(approved.meta.participantSessions['identity:worker'].appliedOverride, { model });

  for (const override of [{ model: null }, { reasoningEffort: null }, { contextWindowTokens: null }]) {
    const id = pending(await send('Clear a temporary parameter', override));
    await f.secretary('chief', 'approvals.reject', { id });
    const refused = await get();
    assert.deepEqual(refused.meta.identityOverrides, approved.meta.identityOverrides);
    assert.deepEqual(refused.events, approved.events);
  }
});

test('a persisted secretary setup proposal inherits the template contact setting and accepts an explicit override', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'manual' } });
  const { session } = await f.start('chief');
  await f.rpc('templates.save', { id: 'contact-enabled', group: { ...secretaryGroup, allowNonLeadSecretaryContact: true } });
  for (const [workspaceId, override] of [['inherit', undefined], ['override', false]] as const) {
    await f.workspace(workspaceId, { grouped: false });
    const { approval } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'propose_create_group', {
      workspaceId, templateId: 'contact-enabled', startMode: 'none',
      ...(override !== undefined && { group: { allowNonLeadSecretaryContact: override } }),
    });
    assert.equal((await approve(f, 'chief', approval.id)).status, 'approved');
    assert.equal((await groupAt(f, workspaceId)).allowNonLeadSecretaryContact, override === false ? undefined : true);
    await until(async () => !(await f.state('chief')).session.busy);
  }
});

test('a secretary setup proposal inherits fallback and clears only an explicitly empty chain', async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'manual' } });
  const { session } = await f.start('chief');
  const member = secretaryGroup.members[0];
  await f.rpc('templates.save', { id: 'with-fallback', group: { ...secretaryGroup,
    fallback: { mode: 'auto', maxWaitHours: 2 },
    members: [{ ...member, fallbackIdentities: ['replacement'], fallbackIdentityHints: { replacement: { name: 'Reserve' } } }],
  } });
  for (const clear of [false, true]) {
    const workspaceId = clear ? 'clear-fallback' : 'inherit-fallback';
    await f.workspace(workspaceId, { grouped: false });
    const { approval } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'propose_create_group', {
      workspaceId, templateId: 'with-fallback', startMode: 'none',
      group: { members: [{ ...member, ...(clear && { fallbackIdentities: [] }) }],
        ...(clear && { fallback: { maxWaitHours: 1 } }) },
    });
    assert.equal((await approve(f, 'chief', approval.id)).status, 'approved');
    const group = await groupAt(f, workspaceId);
    assert.deepEqual(group.fallback, { mode: 'auto', maxWaitHours: clear ? 1 : 2 });
    assert.deepEqual(group.members[0].fallbackIdentities, clear ? undefined : ['replacement']);
    assert.deepEqual(group.members[0].fallbackIdentityHints, clear ? undefined : { replacement: { name: 'Reserve' } });
    await until(async () => !(await f.state('chief')).session.busy);
  }
});

test('T4 chief handoff validates before touching channels and keeps the session if reassignment fails', async t => {
  const { channel, account, inbound, receipt } = ownedChannel('chief');
  const f = await secretaryFixture(t, { chief: {}, deputy: {} }, channel);
  await f.bind('chief', 'main');
  const { session } = await f.start('chief');
  const readRegistry = async () => JSON.parse(await readFile(registryFile(f), 'utf8'));
  const before = await readRegistry();
  const request = (handoffToSecretaryId?: string) => f.rpc('secretary.delete', { ...chief, handoffToSecretaryId });
  await assert.rejects(request(), { code: 'CONFLICT', details: { code: 'CHIEF_SECRETARY_HANDOFF_REQUIRED' } });
  await assert.rejects(request('chief'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(request('missing'), { code: 'NOT_FOUND', details: { code: 'SECRETARY_NOT_FOUND' } });
  assert.deepEqual(f.called('channel.account.bindSecretary'), []);
  assert.deepEqual(f.called('channel.bindings.set'), []);
  assert.deepEqual(await readRegistry(), before);
  assert.equal((await groupAt(f)).secretaryId, 'chief');

  const original = channel.call;
  const unavailableChannel = t.mock.method(channel, 'call', (...args: Parameters<typeof original>) => {
    if (args[0] === 'channel.account.bindSecretary') throw unavailable('Channel write failed.');
    return original(...args);
  });
  await assert.rejects(request('deputy'), { code: 'UNAVAILABLE' });
  assert.deepEqual(await readRegistry(), before);
  assert.equal((await groupAt(f)).secretaryId, 'chief');
  assert.equal(f.live.has(session.sessionId!), true);
  assert.equal(account.secretaryId, 'chief');
  unavailableChannel.mock.restore();
  assert.deepEqual(await request('deputy'), { deleted: true, chiefSecretaryId: 'deputy', unboundChannels: [receipt('deputy')] });
  assert.equal(account.secretaryId, 'deputy');
  assert.equal((await inbound(f)).routedTo?.secretaryId, 'deputy');
});

test('creating a group refreshes the sandbox of its online primary and co-secretary before the next turn', async t => {
  const f = await secretaryFixture(t, { primary: {}, deputy: {} });
  const ids = ['primary', 'deputy'];
  const previous = await Promise.all(ids.map(id => f.start(id)));
  const workspaceId = 'new-group';
  await f.workspace(workspaceId, { grouped: false });
  await f.rpc('groups.create', { workspaceId, group: { ...secretaryGroup, secretaryId: 'primary', coSecretaryIds: ['deputy'] }, startMode: 'none' });

  for (const [index, id] of ids.entries()) {
    const { session } = previous[index];
    const { messageId } = await f.secretary<{ messageId: string }>(id, 'chat.send', { text: 'Check the new project' });
    await until(() => f.called('harness.send').some(row => row.messageId === messageId));
    const resumed = f.called('sessions.resume').find(row => row.secretaryId === id);
    assert.equal(resumed?.recordId, session.recordId);
    const sandbox = resumed?.sandbox as SessionSandboxSpec | undefined;
    assert.ok(sandbox?.scope === 'secretary');
    assert.deepEqual(sandbox.managedWorkspaceIds, [workspaceId]);
    assert.notEqual(f.called('harness.send').find(row => row.messageId === messageId)?.sessionId, session.sessionId);
  }
});

test('handing off the chief role refreshes an online successor on the next turn', async t => {
  const f = await secretaryFixture(t, { chief: {}, deputy: {} });
  const { session } = await f.start('deputy');
  await f.rpc('secretary.delete', { ...chief, handoffToSecretaryId: 'deputy' });
  const { messageId } = await f.secretary<{ messageId: string }>('deputy', 'chat.send', { text: 'Continue the conversation' });
  await until(() => f.called('harness.send').some(row => row.messageId === messageId));
  const resumed = f.called('sessions.resume').find(row => row.secretaryId === 'deputy');
  assert.equal(resumed?.recordId, session.recordId);
  const sandbox = resumed?.sandbox as SessionSandboxSpec | undefined;
  assert.ok(sandbox?.scope === 'secretary');
  assert.equal(sandbox.isChief, true);
  assert.notEqual(f.called('harness.send').find(row => row.messageId === messageId)?.sessionId, session.sessionId);
});

test('Market secretary deletion restores files and bindings when a write fails', async t => {
  const id = 'default', soul = '# 仍在使用', { channel, account } = ownedChannel(id);
  const f = await secretaryFixture(t, { chief: {}, [id]: { soul } }, channel);
  await f.workspace('support', { secretaryId: 'chief' });
  await f.secretary(id, 'setGroups', { workspaceIds: ['main'], coWorkspaceIds: ['support'] });
  const { session } = await f.start(id);
  const savedAccount = structuredClone(account), registry = JSON.parse(await readFile(registryFile(f), 'utf8'));
  const workspace = join(f.dir, 'items', id, 'workspace'), link = join(f.dir, 'workspace'), archive = join(f.dir, 'archived');
  await mkdir(workspace, { recursive: true });
  await symlink(workspace, link, 'junction');
  const remove = () => f.rpc('market.secretaries.delete', { id }, marketCaller);
  const assertLocalState = async () => {
    assert.deepEqual(JSON.parse(await readFile(registryFile(f), 'utf8')), registry);
    assert.equal(await readlink(link), workspace);
    assert.equal((await groupAt(f)).secretaryId, id);
    assert.deepEqual((await groupAt(f, 'support')).coSecretaryIds, [id]);
    const active = await f.state(id);
    assert.equal(active.soul, soul);
    assert.equal(active.session.sessionId, session.sessionId);
    assert.ok(f.live.has(session.sessionId!));
  };

  await writeFile(archive, 'Archive path unavailable');
  await assert.rejects(remove(), { code: 'EEXIST' });
  await assertLocalState();
  assert.deepEqual(account, savedAccount);
  await unlink(archive);

  const failedSave = t.mock.method(SecretaryStore.prototype, 'saveConfigs', async () => { throw new Error('Registry write failed'); });
  await assert.rejects(remove(), /Registry write failed/);
  failedSave.mock.restore();
  await assertLocalState();
  assert.deepEqual(account, savedAccount);
  assert.deepEqual(await readdir(archive), []);
  assert.deepEqual(f.called('channel.account.bindSecretary'), []);

  const original = channel.call;
  let failWrite = true, failRestore = false;
  t.mock.method(channel, 'call', (...args: Parameters<typeof original>) => {
    const [method, params] = args;
    if (failWrite && method === 'channel.bindings.set' && account.secretaryId === 'chief') throw unavailable('Channel bindings write failed.');
    if (failRestore && method === 'channel.account.bindSecretary' && params.secretaryId === id) throw unavailable('Channel owner restore failed.');
    return original(...args);
  });
  await assert.rejects(remove(), { code: 'UNAVAILABLE' });
  await assertLocalState();
  assert.deepEqual(account, savedAccount);
  assert.deepEqual(await readdir(archive), []);

  const channels = join(dirname(f.dir), 'channels'), diskPath = join(channels, 'lark.json'), unreadablePath = join(channels, 'line.json');
  const disk = { specVersion: '1', accounts: [{ accountId: 'default', secretaryId: id,
    config: { enabled: false, bindings: savedAccount.bindings } }] };
  failWrite = false;
  await mkdir(channels, { recursive: true });
  await writeFile(diskPath, JSON.stringify(disk));
  await writeFile(unreadablePath, 'Invalid channel config');
  await assert.rejects(remove(), { code: 'UNAVAILABLE', details: { code: 'CHANNEL_ROUTES_UNAVAILABLE', deliveryUncertain: false } });
  await assertLocalState();
  assert.deepEqual(account, savedAccount);
  assert.deepEqual(JSON.parse(await readFile(diskPath, 'utf8')), disk);
  await unlink(unreadablePath);

  failWrite = true;
  failRestore = true;
  await assert.rejects(remove(), { code: 'FAILED_PRECONDITION', details: {
    secretaryId: id, failedRollbackTargets: [`channel:${channel.id}/${account.accountId}`],
  } });
  await assertLocalState();
  assert.deepEqual(await readdir(archive), []);
  assert.equal(account.secretaryId, 'chief');
});

test('the chief tool deletes a channel-bound deputy and handles the existing account', { timeout: 5000 }, async t => {
  const { channel, account, inbound, receipt } = ownedChannel('deputy');
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all' }, deputy: {} }, channel);
  const { session } = await f.start('chief'), invoke = invokeFrom(f, session.recordId!);
  const projects = t.mock.method(GroupStore.prototype, 'project');
  await groupAt(f);
  const { host } = projects.mock.calls[0].this as GroupStore, call = host.callCapability;
  t.mock.method(host, 'callCapability', async (capability: string, method: string, params?: Document, options?: Parameters<typeof call>[3]) => {
    const result = await call(capability, method, params, options);
    if (capability === 'market' && method === 'market.adopted.forget') {
      await f.secretary('chief', 'configure', { bio: 'Receipt cleanup reentered the write queue.' });
      throw unavailable('Receipt service failed.');
    }
    return result;
  });
  assert.deepEqual(applied(await invoke('secretary.delete', deputy)), {
    deleted: true, chiefSecretaryId: 'chief', unboundChannels: [receipt('chief')],
  });
  assert.deepEqual(f.called('market.adopted.forget'), [{ type: 'secretary_template', localId: 'deputy' }]);
  assert.equal((await f.state('chief')).config.bio, 'Receipt cleanup reentered the write queue.');
  await assert.rejects(f.state('deputy'), { details: { code: 'SECRETARY_NOT_FOUND' } });
  assert.equal(account.secretaryId, 'chief');
  assert.equal((await inbound(f)).routedTo?.secretaryId, 'chief');
});

test('T5 ordinary boundaries, permanent denials and live chief checks are enforced', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-routine' }, deputy: { approvalMode: 'auto-all' } });
  await f.bind('deputy', 'main');
  const [asChief, asDeputy] = await Promise.all(['chief', 'deputy'].map(async id => invokeFrom(f, (await f.start(id)).session.recordId!)));
  for (const action of ['secretary.configure', 'secretary.delete', 'secretary.setGroups',
    'templates.setUserTags', 'listPrefs.setMany', 'listPrefs.archiveCompleted']) {
    await assert.rejects(asDeputy(action, chief), forbidden('CHIEF_SECRETARY_REQUIRED', action));
  }
  for (const invoke of [asChief, asDeputy]) {
    for (const settings of [
      { approvalMode: 'auto-all' }, { permissions: { channelsAndPlugins: true } }, { groupBindings: { workspaceIds: ['main'] } },
      { fallbackIdentities: ['worker'] }, { dispatchOnly: false },
    ]) {
      await assert.rejects(invoke('self.configure', settings), forbidden('SECRETARY_META_LOCKED'));
    }
    for (const action of ['channels.secret.reveal', 'secretary.approvals.approve', 'secretary.approvals.reject',
      'secretary.chat.send', 'hostMcp.call', 'hostMcp.tools', 'hostMcp.catalog', 'hostMcp.builtin.list', 'askUser.answer', 'askUser.cancel',
      'plugins.setEnabled', 'plugins.rollback',
      'relay.subagent.transcript', 'relay.subagent.stop', 'relay.subagent.cleanupWorktree']) {
      await assert.rejects(invoke(action, { id: PLUGIN_ID, enabled: false }), forbidden('SECRETARY_ACTION_DENIED', action));
    }
  }
  const group = await groupAt(f), leadFullControl = true;
  await assert.rejects(asDeputy('groups.create', { ...main, group: { ...group, leadFullControl } }), forbidden('SECRETARY_ACTION_DENIED', 'groups.create'));
  await assert.rejects(asDeputy('groups.update', { ...main, group: { ...group, leadFullControl } }), forbidden('SECRETARY_ACTION_DENIED', 'groups.update'));
  await assert.rejects(asDeputy('groups.update', { ...main, group: { ...group, secretaryId: 'chief' } }), forbidden('SECRETARY_ACTION_DENIED', 'groups.update'));
  await f.workspace('outside', { secretaryId: 'chief' });
  await assert.rejects(asDeputy('docs.list', { workspaceId: 'outside' }), forbidden('CHIEF_SECRETARY_REQUIRED', 'docs.list'));
  await assert.rejects(asDeputy('groups.update', {
    workspaceId: 'outside', group: await groupAt(f, 'outside'), orgChart: { action: 'reset' },
  }), forbidden('CHIEF_SECRETARY_REQUIRED', 'groups.update'));

  await f.bind('chief', 'main');
  await f.secretary('chief', 'configure', { approvalMode: 'auto-all' });
  const entered = deferred(), proceed = deferred(), updateGroup = GroupStore.prototype.updateGroup;
  t.mock.method(GroupStore.prototype, 'updateGroup', async function (this: GroupStore, ...args: Parameters<typeof updateGroup>) {
    entered.resolve();
    await proceed.promise;
    return updateGroup.apply(this, args);
  });
  const updating = assert.rejects(asChief('groups.update', {
    ...main, group: { ...(await groupAt(f)), leadFullControl },
  }), forbidden('SECRETARY_ACTION_DENIED', 'groups.update'));
  await entered.promise;
  try { await f.secretary('deputy', 'setChief'); }
  finally { proceed.resolve(); }
  await updating;
  assert.equal((await groupAt(f)).leadFullControl, undefined);
});
