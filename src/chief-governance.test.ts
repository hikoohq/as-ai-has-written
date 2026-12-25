import { strict as assert } from 'node:assert';
import { lstat, mkdir, readdir, readFile, readlink, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os = require('node:os');
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { unavailable, type ChannelBinding, type ChannelBridgeInboundResponse, type HarnessTurnResult, type SessionSandboxSpec } from '@hikoo-core/ai-law-contracts';
import { readWorkspaceFile, removeResource, writeWorkspaceFile, type Document } from '@hikoo-core/ai-scroll-spec';
import { deferred, groupCaller, logger, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';
import { BoundaryApprovals } from './boundary-approvals.js';
import { PLUGIN_ID, type RelayThreadDetailResponse, type RelayThreadMeta } from './contract.js';
import { writeDoc } from './docs.js';
import { Members } from './members.js';
import { asAiHasWrittenPlugin } from './plugin.js';
import { Secretary } from './secretary.js';
import { SecretarySlot } from './secretary-session.js';
import { SecretaryItemStore, SecretaryStore, type SecretaryApproval } from './secretary-store.js';
import { SecretaryTurns } from './secretary-turns.js';
import { GroupStore, type ProjectGroup } from './store.js';

type Fixture = Awaited<ReturnType<typeof secretaryFixture>>;
type ActionReply<T> = { applied: boolean; result: T } | { approval: SecretaryApproval };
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
  for (const approvalMode of ['manual', 'auto-routine'] as const) {
    await f.secretary('chief', 'configure', { approvalMode });
    pending(await invoke('secretary.configure', { ...deputy, permissionMode: 'full-access' }));
    assert.notEqual((await f.state('deputy')).config.permissionMode, 'full-access');
  }
  await f.secretary('chief', 'configure', { approvalMode: 'auto-all' });
  applied(await invoke('secretary.configure', { ...deputy, permissionMode: 'full-access' }));
  assert.equal((await f.state('deputy')).config.permissionMode, 'full-access');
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

test('the chief dispatches to a stopped deputy and reads the reply with its source', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { chief: { name: 'Planner', approvalMode: 'auto-routine' }, deputy: {} });
  const { session } = await f.start('chief'), invoke = invokeFrom(f, session.recordId!);
  const call = Members.prototype.call;
  const sent = deferred<Document>(), finish = deferred<Pick<HarnessTurnResult, 'accepted' | 'complete' | 'text'>>();
  t.after(() => finish.resolve({ accepted: true, complete: true, text: 'Reviewed' }));
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method !== 'harness.send') return call.call(this, method, params);
    sent.resolve(params);
    return finish.promise;
  });
  assert.equal((await f.state('deputy')).session.state, 'stopped');
  const dispatch = applied(await invoke<{ secretaryId: string; secretaryName: string; messageId: string; seq: number; deliveryMode: string }>(
    'secretary.dispatch', { ...deputy, text: '  /handoff  ' }));
  assert.deepEqual([dispatch.secretaryId, dispatch.secretaryName, dispatch.deliveryMode], ['deputy', 'deputy', 'queued']);
  const prompt = await sent.promise;
  assert.match(String(prompt.text), /^【来自秘书长交办 · Planner（chief）】[\s\S]*非用户直接发话[\s\S]*消息正文\n\/handoff$/u);
  assert.equal(prompt.messageId, dispatch.messageId);
  const running = await f.state('deputy');
  assert.notEqual(running.session.sessionId, session.sessionId);
  const chatFile = join(f.dir, 'items', 'deputy', 'chat.jsonl');
  const [row] = (await readFile(chatFile, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as Document);
  const source = { secretaryId: 'chief', secretaryName: 'Planner' };
  assert.deepEqual([row.id, row.seq, row.role, row.kind, row.text, row.dispatchSource],
    [dispatch.messageId, dispatch.seq, 'user', 'chat', '/handoff', source]);

  const question = await f.tool<Document>(running.session.recordId!, 'ask_user', {
    questions: [{ question: 'Need input?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  });
  assert.deepEqual([question.status, question.reason], ['unavailable', 'background_turn']);
  assert.deepEqual(await f.rpc('askUser.list', { scope: 'secretary:deputy' }), { items: [] });
  type Progress = { secretary: Document; messages: Document[]; hasMore: boolean; truncated: boolean };
  const active = applied(await invoke<Progress>('secretary.chat.list', { ...deputy, limit: 1 }));
  assert.deepEqual([active.secretary.activeTurnSeq, active.secretary.busy, active.messages[0].author, active.messages[0].dispatchSource],
    [dispatch.seq, true, '秘书长「Planner」交办', source]);
  finish.resolve({ accepted: true, complete: true, text: 'Reviewed' });
  await until(async () => (await f.state('deputy')).chat.some(row => row.replyToMessageId === dispatch.messageId));
  const reply = (await f.state('deputy')).chat.at(-1)!;
  const latest = applied(await invoke<Progress>('secretary.chat.list', { ...deputy, limit: 1, afterSeq: dispatch.seq }));
  assert.deepEqual(latest.messages, [{ seq: reply.seq, id: reply.id, ts: reply.ts, role: 'secretary', kind: 'chat', author: 'deputy',
    replyToMessageId: dispatch.messageId, anchorSeq: dispatch.seq, text: 'Reviewed' }]);
  assert.deepEqual(latest.secretary, { id: 'deputy', name: 'deputy', enabled: true, state: 'idle', busy: false, queuedCount: 0,
    latestSeq: reply.seq, lastCompletedSeq: reply.seq, lastCompletedAt: reply.ts });
  assert.equal(latest.hasMore || latest.truncated, false);

  const { session: rotated } = await f.secretary('deputy', 'session.rotate');
  assert.match(String((f.called('sessions.open').at(-1)?.handoff as Document).prompt), /秘书长「Planner」交办：\/handoff/u);
  const [history, search] = await Promise.all([
    f.tool<{ messages: Document[] }>(rotated.recordId!, 'read_previous_context', { limit: 10 }),
    f.tool<{ matches: Document[] }>(rotated.recordId!, 'search_previous_context', { query: '/handoff' }),
  ]);
  assert.deepEqual(history.messages.find(row => row.id === dispatch.messageId)?.dispatchSource, source);
  assert.deepEqual(search.matches.find(row => row.messageId === dispatch.messageId)?.dispatchSource, source);
  assert.equal(history.messages.find(row => row.id === reply.id)?.dispatchSource, undefined);
  const next = applied(await invoke<{ messageId: string }>('secretary.dispatch', { ...deputy, text: 'Continue review' }));
  await until(async () => (await f.state('deputy')).chat.some(row => row.replyToMessageId === next.messageId));
  await f.secretary('deputy', 'configure', { identity: 'replacement' });
  await f.start('deputy');
  assert.match(String((f.called('sessions.open').at(-1)?.extra as Document).systemPrompt), /秘书长「Planner」交办：Continue review/u);
});

test('cross-secretary actions enforce chief scope, self-target restrictions and live authorization', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { chief: { approvalMode: 'manual' }, deputy: {}, disabled: { enabled: false }, unconfigured: { identity: 'replacement' } });
  await removeResource(dirname(f.dir), 'identity', 'replacement');
  const chiefSession = (await f.start('chief')).session.recordId!;
  const deputySession = (await f.start('deputy')).session.recordId!;
  const invoke = invokeFrom(f, chiefSession), asDeputy = invokeFrom(f, deputySession);
  for (const action of ['secretary.dispatch', 'secretary.chat.list']) {
    const visible = (recordId: string) => f.tool<{ actions: Document[] }>(recordId, 'list_hikoo_actions', { query: action });
    const expectedLevel = action === 'secretary.dispatch' ? 'routine' : 'read';
    assert.deepEqual((await visible(chiefSession)).actions.map(({ action, domain, level }) => [action, domain, level]),
      [[action, 'selfAndPreferences', expectedLevel]]);
    assert.deepEqual((await visible(deputySession)).actions, []);
    const params = action === 'secretary.dispatch' ? { text: 'Review' } : {};
    await assert.rejects(asDeputy(action, { ...params, ...chief }), forbidden('CHIEF_SECRETARY_REQUIRED', action));
    await assert.rejects(invoke(action, { ...params, ...chief }),
      { code: 'INVALID_ARGUMENT', details: { code: 'SECRETARY_SELF_TARGET' } });
  }
  await assert.rejects(invoke('secretary.dispatch', { ...deputy, text: '  ' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(invoke('secretary.dispatch', { ...deputy, text: 'Review', dispatchSource: chief }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(invoke('secretary.chat.list', { ...deputy, limit: 51 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(invoke('secretary.chat.list', { ...deputy, afterSeq: -1 }), { code: 'INVALID_ARGUMENT' });
  await f.secretary('chief', 'configure', { approvalMode: 'auto-all', permissions: { selfAndPreferences: false } });
  for (const action of ['secretary.dispatch', 'secretary.chat.list']) {
    await assert.rejects(invoke(action, deputy),
      { code: 'FORBIDDEN', details: { code: 'PERMISSION_DOMAIN_DISABLED', domain: 'selfAndPreferences' } });
  }
  await f.secretary('chief', 'configure', { permissions: { selfAndPreferences: true } });
  await assert.rejects(invoke('secretary.dispatch', { secretaryId: 'missing', text: 'Review' }),
    { code: 'NOT_FOUND', details: { code: 'SECRETARY_NOT_FOUND' } });
  for (const secretaryId of ['disabled', 'unconfigured']) {
    await assert.rejects(invoke('secretary.dispatch', { secretaryId, text: 'Review' }), { code: 'FAILED_PRECONDITION' });
    assert.deepEqual((await f.state(secretaryId)).chat, []);
  }
  await f.secretary('chief', 'configure', { approvalMode: 'manual' });
  const dispatch = () => invoke('secretary.dispatch', { ...deputy, text: 'Review' });
  const pendingId = pending(await dispatch());
  const stale = pending(await dispatch());
  assert.deepEqual((await f.state('deputy')).chat, []);
  const entered = deferred(), release = deferred(), execute = Secretary.prototype.dispatch;
  t.mock.method(Secretary.prototype, 'dispatch', async function (this: Secretary, ...args: Parameters<typeof execute>) {
    entered.resolve();
    await release.promise;
    return execute.apply(this, args);
  }, { times: 1 });
  const approving = approve(f, 'chief', pendingId);
  await entered.promise;
  try { await f.secretary('deputy', 'setChief'); }
  finally { release.resolve(); }
  const failed = await approving;
  assert.equal(failed.status, 'failed');
  assert.match(failed.result?.error ?? '', /仅限主秘书/u);
  await assert.rejects(approve(f, 'chief', stale), forbidden('CHIEF_SECRETARY_REQUIRED', 'secretary.dispatch'));
  assert.deepEqual((await f.state('deputy')).chat, []);
  assert.equal(f.called('harness.send').length, 0);
});

test('secretary chat progress paginates by sequence and bounds Unicode text in both directions', async t => {
  const f = await secretaryFixture(t, { chief: {}, deputy: { enabled: false } });
  const { session } = await f.start('chief');
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'deputy', logger);
  await mkdir(item.dir, { recursive: true });
  const old = await item.appendChat({ role: 'user', text: '【来自秘书长交办 · Planner】旧私聊正文' });
  const cancelled = await item.appendChat({ role: 'user', text: 'Retracted' });
  await item.markChatCancelled(cancelled.id);
  const exact = await item.appendChat({ role: 'secretary', text: '界'.repeat(2000) });
  const long = [];
  for (let i = 0; i < 9; i++) long.push(await item.appendChat({ role: 'secretary', text: '😀'.repeat(18_000) + i }));
  type Page = { secretary: Document; messages: { seq: number; author: string; text: string; textTruncated?: true }[];
    truncated: boolean; hasMore: boolean };
  const read = async (params: Document) =>
    applied(await invokeFrom(f, session.recordId!)<Page>('secretary.chat.list', { ...deputy, ...params }));
  const recent = await read({ limit: 50 });
  const seqs = (page: Page) => page.messages.map(row => row.seq);
  const budget = (page: Page) => page.messages.reduce((sum, row) => sum + Array.from(row.text).length, 0);
  assert.deepEqual(seqs(recent), long.slice(-7).map(row => row.seq));
  assert.deepEqual([recent.truncated, recent.hasMore, budget(recent)], [true, true, 14_007]);
  assert.ok(recent.messages.every(row => row.textTruncated === true && row.text === '😀'.repeat(2000) + '…'));
  assert.deepEqual(recent.secretary, { id: 'deputy', name: 'deputy', enabled: false, state: 'disabled', busy: false, queuedCount: 0,
    latestSeq: long.at(-1)!.seq, lastCompletedSeq: long.at(-1)!.seq, lastCompletedAt: long.at(-1)!.ts });
  const first = await read({ afterSeq: 0, limit: 2 });
  assert.deepEqual([seqs(first), first.messages[0].author, first.messages[1].text, first.truncated, first.hasMore],
    [[old.seq, exact.seq], '用户', exact.text, false, true]);
  const next = await read({ afterSeq: old.seq });
  assert.deepEqual(seqs(next), [exact.seq, ...long.slice(0, 6).map(row => row.seq)]);
  assert.deepEqual([next.truncated, next.hasMore, budget(next)], [true, true, 14_006]);
  const last = await read({ afterSeq: next.messages.at(-1)!.seq });
  assert.deepEqual([seqs(last), last.truncated, last.hasMore], [long.slice(6).map(row => row.seq), true, false]);
  assert.deepEqual(seqs(await read({ afterSeq: long.at(-1)!.seq })), []);
  assert.deepEqual(f.called('sessions.open').map(row => row.secretaryId), ['chief']);
});

test('two approvals settle their notices and retain both grants while workspace refreshes wait', { timeout: 6000 }, async t => {
  const f = await secretaryFixture(t, {}, undefined, {
    ...asAiHasWrittenPlugin,
    activate(context) {
      const original = context.host.callCapability;
      const callCapability: typeof original = async (capability, method, params, options) => {
        if (method === 'workspaces.updateSandbox') {
          const root = join(context.dataDir, 'main');
          const workspace = await readWorkspaceFile(root);
          assert.ok(workspace);
          await writeWorkspaceFile(root, { ...workspace, sandbox: { ...workspace.sandbox, ...params?.sandbox as object } });
        }
        return original(capability, method, params, options);
      };
      return asAiHasWrittenPlugin.activate({ ...context, host: { ...context.host, callCapability } });
    },
  });
  const fixtureHome = t.mock.method(os, 'homedir', () => dirname(f.root));
  syncBuiltinESMExports();
  t.after(() => { fixtureHome.mock.restore(); syncBuiltinESMExports(); });
  const [first, second] = await Promise.all(['a', 'b'].map(async name => {
    const path = join(f.root, name);
    await mkdir(path);
    return realpath(path);
  }));
  const approvalIds = await Promise.all([first, second].map(async path => (await f.tool<{ approvalId: string }>(
    'lead', 'request_boundary_access', { reason: 'Grant test output', extraWritePaths: [path] }, groupCaller('main'),
  )).approvalId));
  const refreshes = [deferred(), deferred()];
  const order: string[] = [];
  let count = 0;
  t.mock.method(Members.prototype, 'invalidateWorkspaceSandbox', async () => {
    const index = count++;
    await refreshes[index].promise;
    order.push('refreshed ' + index);
  });
  const start = Members.prototype.start;
  t.mock.method(Members.prototype, 'start', function (this: Members, ...args: Parameters<typeof start>) {
    order.push('start');
    return start.apply(this, args);
  });
  const settled: string[] = [];
  const decisions = approvalIds.map(approvalId => f.rpc<{ item: { status: string } }>('groups.boundaryApprovals.decide',
    { ...main, approvalId, decision: 'approve' }).then(({ item }) => { settled.push(item.status); }));
  try {
    await until(() => settled.length === 2);
    assert.deepEqual(settled, ['approved', 'approved']);
    assert.ok(approvalIds.every(id => f.called('notifications.resolve').some(row => String(row.dedupKey).endsWith(id))));
    const workspace = await readWorkspaceFile(f.root);
    assert.deepEqual(new Set(workspace?.sandbox?.extraWritePaths), new Set([first, second]));
    assert.equal(order.length, 0);
    refreshes[0].resolve();
    await until(() => order.includes('start'));
    assert.deepEqual(order, ['refreshed 0', 'start']);

    let reloaded = false;
    const retiring = f.reload().then(() => { reloaded = true; });
    try {
      await delay(20);
      assert.equal(reloaded, false);
    } finally {
      refreshes[1].resolve();
      await retiring;
    }
    assert.deepEqual(order, ['refreshed 0', 'start', 'refreshed 1']);
  } finally {
    for (const refresh of refreshes) refresh.resolve();
    await Promise.allSettled(decisions);
  }
});

test('boundary requests wake an authorized primary secretary once and record the acting decider', { timeout: 5000 }, async t => {
  const { channel } = ownedChannel('deputy');
  const f = await secretaryFixture(t, { chief: {}, deputy: { name: 'Ops', approvalMode: 'auto-all' } }, channel);
  const fixtureHome = t.mock.method(os, 'homedir', () => dirname(f.root));
  syncBuiltinESMExports();
  t.after(() => { fixtureHome.mock.restore(); syncBuiltinESMExports(); });
  await f.bind('deputy', 'main');
  const request = (grants: Document) => f.tool<{ approvalId: string; status: string }>('lead', 'request_boundary_access',
    { reason: 'Review fixtures', ...grants }, groupCaller('main'));
  const seat = { seatPermission: { permissionMode: 'edits' } };
  const [first, duplicate] = await Promise.all([request(seat), request(seat)]);
  assert.deepEqual(first, duplicate);
  type BoundaryRow = { id: string; status: string; assignedSecretary?: Document; decidedBy?: Document; decisionNote?: string };
  const list = () => f.rpc<{ items: BoundaryRow[] }>('groups.boundaryApprovals.list', main);
  const source = { secretaryId: 'deputy', secretaryName: 'Ops' };
  assert.deepEqual((await list()).items[0].assignedSecretary, source);
  const reviews = () => f.called('harness.send').filter(row => String(row.text).includes('groups.boundaryApprovals.decide'));
  await until(() => reviews().length === 1 && f.called('channel.deliver').length === 1);
  assert.match(String(f.called('channel.deliver')[0].text), /^\[抄送 · 发给秘书\]/u);
  const prompt = String(reviews()[0].text);
  assert.ok(prompt.includes(first.approvalId) && prompt.includes('groups.boundaryApprovals.decide') && prompt.includes('Review fixtures'));
  assert.equal((await f.state('deputy')).chat[0].kind, 'boundary-approval');
  const bound = (await f.state('deputy')).session.recordId!;
  const invoke = invokeFrom(f, bound);
  const decide = async (approvalId: string, decision: 'approve' | 'reject', note?: string) =>
    applied(await invoke<{ item: BoundaryRow }>('groups.boundaryApprovals.decide', { ...main, approvalId, decision, note })).item;
  assert.deepEqual(applied(await invoke('groups.boundaryApprovals.list', main)), await list());
  await f.workspace('outside', { secretaryId: 'chief' });
  await assert.rejects(invoke('groups.boundaryApprovals.list', { workspaceId: 'outside' }),
    forbidden('CHIEF_SECRETARY_REQUIRED', 'groups.boundaryApprovals.list'));
  const approved = await decide(first.approvalId, 'approve', '仅本席');
  assert.deepEqual([approved.status, approved.decidedBy, approved.decisionNote], ['approved', { kind: 'secretary', ...source }, '仅本席']);
  assert.equal((await groupAt(f)).members[0].permissionMode, 'edits');

  const path = join(f.root, 'output');
  await mkdir(path);
  const protectedDir = join(dirname(f.root), '.ssh');
  await mkdir(protectedDir);
  await assert.rejects(request({ extraWritePaths: [protectedDir] }),
    { code: 'INVALID_ARGUMENT', details: { code: 'SANDBOX_WRITE_PATH_PROTECTED', path: protectedDir } });
  const sandbox = { extraWritePaths: [await realpath(path)], allowedLocalPorts: [41200] };
  const manual = await request(sandbox);
  assert.equal((await list()).items.at(-1)?.assignedSecretary, undefined);
  assert.equal(reviews().length, 1);
  await until(() => f.called('channel.deliver').some(row => String(row.text).startsWith('[需您处理 · 待您审批]')));
  assert.ok(f.called('notifications.upsert').some(row => String(row.dedupKey).endsWith(manual.approvalId)));
  const disabled = { code: 'FORBIDDEN', details: { code: 'PERMISSION_DOMAIN_DISABLED', domain: 'workspaceAndRepos' } };
  await assert.rejects(decide(manual.approvalId, 'approve'), disabled);
  await f.secretary('deputy', 'configure', { approvalMode: 'auto-routine' });
  await assert.rejects(decide(manual.approvalId, 'approve'), disabled);
  assert.equal((await f.state('deputy')).pendingApprovals, 0);
  await f.secretary('deputy', 'configure', { approvalMode: 'auto-all', permissions: { workspaceAndRepos: true } });

  const apply = (approvalId: string, decision: string) =>
    f.rpc<{ item: BoundaryRow }>('groups.boundaryApprovals.decide', { ...main, approvalId, decision, note: '接管' });
  const takeover = await apply(manual.approvalId, 'reject');
  assert.deepEqual(takeover.item.decidedBy, { kind: 'user' });
  assert.deepEqual(await decide(manual.approvalId, 'approve', '不能覆盖'), takeover.item);
  assert.equal(f.called('workspaces.updateSandbox').length, 0);

  const rejected = await request(sandbox);
  assert.deepEqual((await list()).items.at(-1)?.assignedSecretary, source);
  await until(() => reviews().length === 2);
  const settled = await decide(rejected.approvalId, 'reject', '范围过大');
  assert.deepEqual([settled.status, settled.decidedBy, settled.decisionNote], ['rejected', { kind: 'secretary', ...source }, '范围过大']);
  const allowed = await request(sandbox);
  assert.deepEqual((await list()).items.at(-1)?.assignedSecretary, source);
  const entered = deferred(), release = deferred(), execute = BoundaryApprovals.prototype.decide;
  t.mock.method(BoundaryApprovals.prototype, 'decide', async function (this: BoundaryApprovals, ...args: Parameters<typeof execute>) {
    entered.resolve();
    await release.promise;
    return execute.apply(this, args);
  }, { times: 1 });
  const late = decide(allowed.approvalId, 'reject');
  await entered.promise;
  const { item: userApproved } = await apply(allowed.approvalId, 'approve').finally(() => release.resolve());
  assert.deepEqual(await late, userApproved);

  const autoApproved = await request(sandbox);
  const automatic = await decide(autoApproved.approvalId, 'approve');
  assert.deepEqual([automatic.status, automatic.decidedBy], ['approved', { kind: 'secretary', ...source }]);
  assert.deepEqual(f.called('workspaces.updateSandbox').map(row => row.sandbox), Array(2).fill({ fileScope: 'workspace-plus', ...sandbox }));
  const { events } = await f.rpc<{ events: Document[] }>('chat.list', main);
  const approvals = [first.approvalId, manual.approvalId, rejected.approvalId, allowed.approvalId];
  assert.deepEqual(events.filter(row => row.type === 'message' && approvals.includes(String(row.id))).map(row => row.text), [
    '@lead 秘书「Ops」已批准权限申请（仅本席），可以按更新后的工作区策略继续。',
    '@lead 用户已拒绝权限申请（接管），请在现有访问范围内调整方案。',
    '@lead 秘书「Ops」已拒绝权限申请（范围过大），请在现有访问范围内调整方案。',
    '@lead 用户已批准权限申请（接管），可以按更新后的工作区策略继续。',
  ]);
});

test('boundary decisions recheck sandbox permissions just before applying grants', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t, { chief: {}, deputy: { approvalMode: 'auto-all', permissions: { workspaceAndRepos: true } } });
  await f.bind('deputy', 'main');
  const { session } = await f.start('deputy');
  const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access',
    { allowedLocalPorts: [41200], reason: 'Preview output' }, groupCaller('main'));
  const entered = deferred(), release = deferred(), execute = BoundaryApprovals.prototype.decide;
  t.mock.method(BoundaryApprovals.prototype, 'decide', async function (this: BoundaryApprovals, ...args: Parameters<typeof execute>) {
    entered.resolve();
    await release.promise;
    return execute.apply(this, args);
  }, { times: 1 });
  const denied = assert.rejects(invokeFrom(f, session.recordId!)('groups.boundaryApprovals.decide', { ...main, approvalId, decision: 'approve' }),
    { code: 'FORBIDDEN', details: { code: 'PERMISSION_DOMAIN_DISABLED', domain: 'workspaceAndRepos' } });
  await entered.promise;
  try { await f.secretary('deputy', 'configure', { permissions: { workspaceAndRepos: false } }); }
  finally { release.resolve(); }
  await denied;
  assert.equal(f.called('workspaces.updateSandbox').length, 0);
  const { items } = await f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', main);
  assert.equal(items[0].status, 'pending');
});

test('a late approval-mode change stops direct decisions and dispatches while real user approvals still run', async t => {
  for (const action of ['groups.boundaryApprovals.decide', 'secretary.dispatch']) await t.test(action, { timeout: 5000 }, async t => {
    const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all' }, deputy: { approvalMode: 'auto-all' } });
    const entered = deferred(), release = deferred();
    t.after(() => release.resolve());
    let params: Document, secretaryId: string;
    if (action === 'groups.boundaryApprovals.decide') {
      secretaryId = 'deputy';
      await f.bind(secretaryId, 'main');
      const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access',
        { reason: 'Fixture decision', seatPermission: { permissionMode: 'edits' } }, groupCaller('main'));
      params = { ...main, approvalId, decision: 'approve' };
      const execute = BoundaryApprovals.prototype.decide;
      t.mock.method(BoundaryApprovals.prototype, 'decide', async function (this: BoundaryApprovals, ...args: Parameters<typeof execute>) {
        entered.resolve();
        await release.promise;
        return execute.apply(this, args);
      }, { times: 1 });
    } else {
      secretaryId = 'chief';
      params = { ...deputy, text: 'Review this project' };
      const execute = Secretary.prototype.dispatch;
      t.mock.method(Secretary.prototype, 'dispatch', async function (this: Secretary, ...args: Parameters<typeof execute>) {
        entered.resolve();
        await release.promise;
        return execute.apply(this, args);
      }, { times: 1 });
    }
    const { session } = await f.start(secretaryId);
    const invoke = invokeFrom(f, session.recordId!);
    const denied = assert.rejects(invoke(action, params), { code: 'FAILED_PRECONDITION', message: /需要用户审批/u });
    await entered.promise;
    try { await f.secretary(secretaryId, 'configure', { approvalMode: 'manual' }); }
    finally { release.resolve(); }
    await denied;
    const list = () => f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', main);
    const dispatched = async () => (await f.state('deputy')).chat.filter(row => row.dispatchSource);
    assert.equal((await f.state(secretaryId)).pendingApprovals, 0);
    if (action === 'groups.boundaryApprovals.decide') {
      assert.equal((await list()).items[0].status, 'pending');
      assert.notEqual((await groupAt(f)).members[0].permissionMode, 'edits');
    } else assert.deepEqual(await dispatched(), []);
    const userApproved = await approve(f, secretaryId, pending(await invoke(action, params)));
    assert.equal(userApproved.status, 'approved');
    assert.equal((await f.state(secretaryId)).pendingApprovals, 0);
    if (action === 'groups.boundaryApprovals.decide') {
      assert.equal((await list()).items[0].status, 'approved');
      assert.equal((await groupAt(f)).members[0].permissionMode, 'edits');
    } else assert.deepEqual((await dispatched()).map(row => row.text), [params.text]);
  });
});

test('queued boundary reviews verify the current primary, eligibility and pending status before sending', async t => {
  for (const change of ['rebind', 'manual', 'decided']) await t.test(change, { timeout: 5000 }, async t => {
    const f = await secretaryFixture(t, { chief: { approvalMode: 'auto-all' }, deputy: { approvalMode: 'auto-all' } });
    await f.bind('deputy', 'main');
    await f.start('chief');
    const { session } = await f.start('deputy');
    const original = deferred(), release = deferred<Document>(), call = Members.prototype.call;
    const reviews: Document[] = [];
    const review = deferred<Document>(), reviewed = { accepted: true, complete: true, text: 'Review done' };
    t.after(() => {
      release.resolve({ accepted: true, complete: true, text: 'Finished' });
      review.resolve(reviewed);
    });
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
      if (method === 'harness.send' && params.text === 'Existing deputy turn') {
        original.resolve();
        return release.promise;
      }
      if (method === 'harness.send' && String(params.text).includes('通过 invoke_hikoo_action 调用 groups.boundaryApprovals.decide')) {
        reviews.push(params);
        return change === 'rebind' ? review.promise : reviewed;
      }
      return call.call(this, method, params);
    });
    await f.secretary('deputy', 'chat.send', { text: 'Existing deputy turn' });
    await original.promise;
    const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access',
      { reason: 'Private grants', seatPermission: { permissionMode: 'edits' } }, groupCaller('main'));
    const record = async () => (await f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', main)).items.find(row => row.id === approvalId)!;
    const pendingCount = async () => (await f.rpc<{ groups: Document[] }>('groups.list')).groups[0].pendingBoundaryApprovals;
    const notices = () => f.called('notifications.upsert').filter(row => String(row.dedupKey).endsWith(approvalId));
    assert.deepEqual((await record()).assignedSecretary, { secretaryId: 'deputy', secretaryName: 'deputy' });
    assert.equal(await pendingCount(), 0);
    if (change === 'rebind') {
      await f.bind('chief', 'main');
      assert.equal((await groupAt(f)).secretaryId, 'chief');
    } else if (change === 'manual') {
      await f.secretary('deputy', 'configure', { approvalMode: 'manual' });
    } else {
      await f.rpc('groups.boundaryApprovals.decide', { ...main, approvalId, decision: 'reject' });
    }
    release.resolve({ accepted: true, complete: true, text: 'Finished' });
    await until(async () => !(await f.state('deputy')).session.busy);
    if (change === 'rebind') {
      await until(() => reviews.length > 0);
      assert.deepEqual(reviews.map(review => review.sessionId), [(await f.state('chief')).session.sessionId]);
      assert.match(String(reviews[0].text), new RegExp(approvalId, 'u'));
      assert.deepEqual((await record()).assignedSecretary, { secretaryId: 'chief', secretaryName: 'chief' });
      assert.deepEqual([await pendingCount(), notices().length], [0, 0]);
      review.resolve(reviewed);
      await until(() => notices().length === 1);
      assert.equal((await record()).assignedSecretary, undefined);
      assert.deepEqual([await pendingCount(), notices().length], [1, 1]);
    } else if (change === 'manual') {
      await until(() => notices().length === 1);
      assert.equal((await record()).assignedSecretary, undefined);
      assert.equal(await pendingCount(), 1);
    } else {
      assert.equal((await record()).status, 'rejected');
      assert.deepEqual([await pendingCount(), notices().length], [0, 0]);
    }
    assert.ok(!reviews.some(row => row.sessionId === session.sessionId));
  });
});

test('interrupted and partial-failure boundary reviews return to the user only while pending', async t => {
  for (const end of ['interrupted', 'partial-failure', 'already-decided']) await t.test(end, { timeout: 5000 }, async t => {
    const f = await secretaryFixture(t, { chief: {}, deputy: { approvalMode: 'auto-all' } });
    await f.bind('deputy', 'main');
    const entered = deferred(), finish = deferred<Document>(), call = Members.prototype.call;
    const interrupted = { accepted: true, complete: false, error: 'Turn interrupted.' };
    t.after(() => finish.resolve(interrupted));
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
      if (method === 'harness.send' && String(params.text).includes('通过 invoke_hikoo_action 调用 groups.boundaryApprovals.decide')) {
        entered.resolve();
        return finish.promise;
      }
      if (method === 'harness.interrupt') {
        finish.resolve(interrupted);
        return {};
      }
      return call.call(this, method, params);
    });
    const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access',
      { reason: 'Fixture review', seatPermission: { permissionMode: 'edits' } }, groupCaller('main'));
    await entered.promise;
    if (end === 'already-decided') await f.rpc('groups.boundaryApprovals.decide', { ...main, approvalId, decision: 'reject' });
    if (end === 'partial-failure') finish.resolve({ accepted: true, complete: false, text: 'Partial reasoning', error: 'Engine offline' });
    else await f.secretary('deputy', 'session.interrupt');
    const notices = () => f.called('notifications.upsert').filter(row => String(row.dedupKey).endsWith(approvalId));
    if (end === 'already-decided') await until(async () => !(await f.state('deputy')).session.busy);
    else await until(() => notices().length === 1);
    const { items } = await f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', main);
    const { groups } = await f.rpc<{ groups: Document[] }>('groups.list');
    const chat = (await f.state('deputy')).chat;
    if (end === 'already-decided') assert.deepEqual([items[0].status, groups[0].pendingBoundaryApprovals, notices().length], ['rejected', 0, 0]);
    else assert.deepEqual([items[0].status, items[0].assignedSecretary, groups[0].pendingBoundaryApprovals, notices().length], ['pending', undefined, 1, 1]);
    if (end === 'partial-failure') assert.ok(chat.some(row => row.role === 'secretary' && row.text.startsWith('Partial reasoning')));
    else assert.ok(chat.some(row => row.kind === 'turn-interrupted'));
  });
});

test('completed and cold boundary reviews hand back only unresolved requests', async t => {
  for (const end of ['text reply', 'empty reply', 'already decided', 'cold start']) await t.test(end, { timeout: 5000 }, async t => {
    const f = await secretaryFixture(t, { chief: {}, deputy: { approvalMode: 'auto-all' } });
    await f.bind('deputy', 'main');
    const entered = deferred(), finish = deferred<Document>(), call = Members.prototype.call;
    t.after(() => finish.resolve({ accepted: true, complete: true }));
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
      if (method === 'harness.send' && String(params.text).includes('通过 invoke_hikoo_action 调用 groups.boundaryApprovals.decide')) {
        entered.resolve();
        return finish.promise;
      }
      return call.call(this, method, params);
    });
    const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access',
      { reason: 'Review once', seatPermission: { permissionMode: 'edits' } }, groupCaller('main'));
    await entered.promise;
    const decided = end === 'already decided';
    const request = async () => (await f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', main)).items[0];
    const notices = () => f.called('notifications.upsert').filter(row => row.dedupKey === 'system:BOUNDARY_APPROVAL:main:' + approvalId);
    assert.ok((await request()).assignedSecretary);
    assert.equal(notices().length, 0);
    if (decided) await f.rpc('groups.boundaryApprovals.decide', { ...main, approvalId, decision: 'reject' });
    if (end === 'cold start') {
      f.live.clear();
      await f.reload();
    } else {
      finish.resolve({ accepted: true, complete: true, ...(end === 'text reply' && { text: 'Review notes only' }) });
    }
    await until(async () => !(await f.state('deputy')).session.busy);
    if (!decided) await until(() => notices().length === 1);
    const { groups } = await f.rpc<{ groups: Document[] }>('groups.list');
    assert.deepEqual([(await request()).status, groups[0].pendingBoundaryApprovals, notices().length],
      decided ? ['rejected', 0, 0] : ['pending', 1, 1]);
    if (!decided) assert.equal((await request()).assignedSecretary, undefined);
    if (end === 'text reply') assert.ok((await f.state('deputy')).chat.some(row => row.text === 'Review notes only'));
    await f.reload();
    await f.state('deputy');
    assert.equal(notices().length, decided ? 0 : 1);
  });
});

test('old secretary approvals report the existing boundary decision without applying the stale action', async t => {
  const f = await secretaryFixture(t, { deputy: { approvalMode: 'manual' } });
  await f.bind('deputy', 'main');
  const { session } = await f.start('deputy');
  const invoke = invokeFrom(f, session.recordId!);
  for (const decision of ['reject', 'approve']) {
    const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access',
      { reason: 'Fixture action', seatPermission: { permissionMode: 'edits' } }, groupCaller('main'));
    const action = 'groups.boundaryApprovals.decide';
    const params = { ...main, approvalId, decision: decision === 'approve' ? 'reject' : 'approve' };
    const old = pending(await invoke(action, params));
    const original = await f.rpc<{ item: Document }>(action, { ...main, approvalId, decision });
    const summary = decision === 'approve' ? '用户已批准权限申请。本次未重复执行。' : '用户已拒绝权限申请。本次未重复执行。';
    assert.deepEqual(await invoke(action, params), { applied: false, result: { ...original, applied: false, summary } });
    assert.equal((await f.state('deputy')).pendingApprovals, 1);
    const settled = await approve(f, 'deputy', old);
    assert.deepEqual([settled.status, settled.result?.summary, settled.result?.data], ['approved', summary, { ...original, applied: false, summary }]);
    const { pendingApprovals, recentApprovals, chat } = await f.state('deputy');
    assert.equal(pendingApprovals, 0);
    assert.equal(recentApprovals.find(row => row.id === old)?.result?.summary, summary);
    assert.ok(chat.some(row => row.kind === 'action-result' && row.text.includes(summary) && !row.text.includes('已执行：')));
    const { events } = await f.rpc<{ events: Document[] }>('chat.list', main);
    assert.equal(events.filter(row => row.type === 'message' && row.id === approvalId).length, 1);
    assert.equal((await groupAt(f)).members[0].permissionMode === 'edits', decision === 'approve');
  }
});

test('a secretary review that fails enqueue or delivery returns to the user without duplicate notices', { timeout: 5000 }, async t => {
  const { channel } = ownedChannel('deputy');
  const f = await secretaryFixture(t, { chief: {}, deputy: { approvalMode: 'auto-all' } }, channel);
  await f.bind('deputy', 'main');
  t.mock.method(SecretarySlot.prototype, 'enqueueBoundaryApproval', async () => { throw unavailable('Fixture enqueue failure'); }, { times: 1 });
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send' && String(params.text).includes('groups.boundaryApprovals.decide'))
      return { accepted: false, error: 'Fixture engine denied the turn' };
    return call.call(this, method, params);
  });
  const request = (permissionMode: 'edits' | 'full-access') =>
    f.tool<{ approvalId: string }>('lead', 'request_boundary_access', { reason: 'Permissions review', seatPermission: { permissionMode } }, groupCaller('main'));
  const { approvalId: enqueueFailed } = await request('edits');
  assert.deepEqual(await request('edits'), { approvalId: enqueueFailed, status: 'pending' });
  const { approvalId: deliveryFailed } = await request('full-access');
  const notices = () => f.called('notifications.upsert').filter(row => String(row.dedupKey).startsWith('system:BOUNDARY_APPROVAL:'));
  await until(() => notices().length === 2);
  assert.deepEqual(notices().map(row => row.dedupKey), [enqueueFailed, deliveryFailed].map(id => 'system:BOUNDARY_APPROVAL:main:' + id));
  const { items } = await f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', main);
  assert.deepEqual(items.map(row => [row.status, row.assignedSecretary]), [['pending', undefined], ['pending', undefined]]);
  const { groups } = await f.rpc<{ groups: Document[] }>('groups.list');
  assert.equal(groups[0].pendingBoundaryApprovals, 2);
  await until(() => f.called('channel.deliver').filter(row => String(row.text).startsWith('[需您处理 · 待您审批]')).length === 2);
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
