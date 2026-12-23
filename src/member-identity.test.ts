import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HOST_MCP_BY_SCOPE, type CoreIdentityItem } from '@hikoo-core/ai-law-contracts';
import { readCursors, readGroup, readSessionIndex, writeCursors, writeGroup, writeResource, writeSessionIndex } from '@hikoo-core/ai-scroll-spec';
import { capabilityStub, deferred, fixtureContext, fixtureMcp, fixturePlugin, group, groupFixture } from '../testing/groups.js';

async function setup(t: TestContext) {
  const f = await groupFixture(t);
  const worker = { ...group.members[1], harness: undefined, identity: 'backup', fallbackOrigin: { identity: 'original' },
    fallbackRun: { tried: ['backup'] }, fallbackIdentities: ['backup', 'other'] };
  await writeGroup(f.root, { ...group, members: [group.members[0], worker, group.members[2]] });
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  for (const id of ['original', 'backup', 'other']) {
    await writeResource(f.home, 'identity', id, { name: id, harness: 'test-cli',
      ...(id === 'original' ? { permissionMode: 'read-only' } : id === 'other' ? { permissionMode: 'full-access' } : {}) });
  }
  const fixtureIdentity = (id: string): CoreIdentityItem => ({ id, ref: { identity: id }, name: id, default: false,
    harnessId: 'test-cli', targetId: 'test-cli', userTags: [], fromMarket: false, marketCategories: [], issues: [],
    model: 'fixture-model', reasoningEffort: 'high', systemPrompt: 'private-fixture',
    document: { token: 'private-fixture', entryPath: '/private/fixture' } });
  const identityStates = ['original', 'backup', 'other'].map(fixtureIdentity);
  const state = { available: true, installed: true };
  const host = f.store.host, original = host.callCapability.bind(host);
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (method === 'identities.list') return { identities: identityStates, issues: [] };
    if (method === 'harnesses.list') return { harnesses: [{ id: 'test-cli', name: 'Fixture CLI', targetId: 'test-cli',
      available: state.available, granted: state.available, entryPath: '/private/fixture' }] };
    if (method === 'harness.listAdapters') return state.installed ? [{ targetId: 'test-cli',
      capabilities: { launch: true, mcp: true, steer: true, openTui: true } }] : [];
    return original(capability, method, params, pluginId ? { pluginId } : undefined);
  });
  return { ...f, state, worker, configure: (identity: string, extra = {}, by = 'lead', memberId = 'worker') =>
    f.chat.tool('configure_member', { memberId, identity, ...extra }, f.caller(by)) };
}

test('promoting the active fallback clears its runtime state and keeps the original seat data and permission', async t => {
  const f = await setup(t);
  const worktree = join(f.root, 'worktrees', 'worker', 'repo');
  await mkdir(worktree, { recursive: true });
  await writeFile(join(worktree, 'keep'), 'worktree data');
  await writeCursors(f.root, { worker: 7 });
  const index = await readSessionIndex(f.root, 'worker');
  await f.configure('backup');
  const member = (await readGroup(f.root))!.members[1];
  assert.deepEqual([member.id, member.identity, member.harness, member.permissionMode], ['worker', 'backup', undefined, 'read-only']);
  assert.equal(Object.hasOwn(member, 'fallbackOrigin'), false);
  assert.equal(Object.hasOwn(member, 'fallbackRun'), false);
  assert.deepEqual(member.fallbackIdentities, ['other']);
  assert.deepEqual(await readCursors(f.root), { worker: 7 });
  assert.deepEqual(await readSessionIndex(f.root, 'worker'), index);
  assert.equal(await readFile(join(worktree, 'keep'), 'utf8'), 'worktree data');

  await f.configure('test-cli');
  const rebound = (await readGroup(f.root))!.members[1];
  assert.equal(rebound.harness, 'test-cli');
  assert.equal(Object.hasOwn(rebound, 'identity'), false);
  assert.equal(rebound.permissionMode, 'read-only');
});

test('identity rebind rejects unauthorized, unavailable, and busy targets before persistence', async t => {
  const f = await setup(t);
  const before = await readGroup(f.root);
  await assert.rejects(f.configure('other', {}, 'worker'), { code: 'FORBIDDEN' });
  await assert.rejects(f.configure('other', {}, 'lead', 'lead'), { code: 'FORBIDDEN' });
  await assert.rejects(f.configure('other', { permissionMode: 'full-access' }), { code: 'FORBIDDEN' });
  await assert.rejects(f.configure('missing'), { code: 'NOT_FOUND' });
  await assert.rejects(f.configure('other', { fallbackIdentities: ['other'] }), { code: 'INVALID_ARGUMENT', details: { code: 'FALLBACK_SELF_IDENTITY', memberId: 'worker', identity: 'other' } });
  f.state.available = false;
  await assert.rejects(f.configure('other'), { code: 'FAILED_PRECONDITION' });
  f.state.available = true;
  f.state.installed = false;
  await assert.rejects(f.configure('other'), { code: 'FAILED_PRECONDITION' });
  f.state.installed = true;
  await writeResource(f.home, 'harness', 'other-cli', { id: 'other-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'other', { name: 'other', harness: 'other-cli' });
  await assert.rejects(f.configure('other'), { code: 'FAILED_PRECONDITION' });
  await writeResource(f.home, 'identity', 'other', { name: 'other', harness: 'test-cli', permissionMode: 'full-access' });

  f.states.set('worker', 'running');
  await assert.rejects(f.configure('other'), { code: 'BUSY', details: { code: 'MEMBER_TURN_BUSY', memberId: 'worker' } });
  assert.deepEqual(await readGroup(f.root), before);
  assert.equal(f.states.get('worker'), 'running');
});

test('rebind checks for turns that start during validation and for TUI takeover', async t => {
  const f = await setup(t), before = await readGroup(f.root);
  const reached = deferred(), release = deferred();
  const host = f.store.host, original = host.callCapability.bind(host);
  t.mock.method(host, 'callCapability', capabilityStub(async (method, params, capability, pluginId) => {
    if (method === 'harness.listAdapters') {
      reached.resolve();
      await release.promise;
    }
    return original(capability, method, params, pluginId ? { pluginId } : undefined);
  }));

  const busy = { code: 'BUSY', details: { code: 'MEMBER_TURN_BUSY', memberId: 'worker' } };
  const pending = f.configure('other');
  try {
    await Promise.race([reached.promise, pending.then(() => assert.fail('Rebind finished before validating the adapter.'))]);
    f.states.set('worker', 'running');
  } finally { release.resolve(); }
  await assert.rejects(pending, busy);
  assert.deepEqual(await readGroup(f.root), before);

  f.states.set('worker', 'idle');
  t.mock.method(f.members, 'isInTui', (_workspaceId: string, memberId: string) => memberId === 'worker');
  await assert.rejects(f.configure('other'), busy);
  assert.deepEqual(await readGroup(f.root), before);
});

test('promoting an idle active fallback retains its matching live session', async t => {
  const f = await setup(t);
  const index = (await readSessionIndex(f.root, 'worker'))!;
  const { harness: _oldHarness, ...old } = index.records[0];
  const record = { ...old, identity: 'backup', 'x-vortex': { permissionMode: 'read-only' } };
  await writeSessionIndex(f.root, 'worker', { ...index, records: [record] });
  f.states.set('worker', 'idle');
  const rebind = t.mock.method(f.members, 'rebind').mock;
  await f.configure('backup');
  assert.deepEqual(rebind.calls.map(call => call.arguments), [[f.workspaceId, 'worker']]);
  assert.equal(f.members.currentSessionId(f.workspaceId, 'worker'), 'worker');
  assert.deepEqual((await readSessionIndex(f.root, 'worker'))?.records, [record]);
  assert.equal((await readGroup(f.root))!.members[1].fallbackOrigin, undefined);
});

test('an in-flight direct turn blocks identity changes even when the runtime reports idle', async t => {
  const f = await setup(t), before = await readGroup(f.root);
  f.states.set('worker', 'idle');
  const entered = deferred(), finish = deferred<{ accepted: boolean; complete: boolean }>();
  const host = f.store.host, original = host.callCapability.bind(host);
  t.mock.method(host, 'callCapability', capabilityStub((method, params, capability, pluginId) => {
    if (method === 'harness.send') { entered.resolve(); return finish.promise; }
    return original(capability, method, params, pluginId ? { pluginId } : undefined);
  }));
  const sending = f.members.directSend({ workspaceId: f.workspaceId, memberId: 'worker', text: 'Test direct send' });
  try {
    await Promise.race([entered.promise, sending.then(() => assert.fail('Direct send finished before it reached the runtime.'))]);
    assert.equal(f.members.hasDirectTurn(f.workspaceId, 'worker'), true);
    await assert.rejects(f.configure('other'), { code: 'BUSY', details: { code: 'MEMBER_TURN_BUSY', memberId: 'worker' } });
    assert.deepEqual(await readGroup(f.root), before);
  } finally { finish.resolve({ accepted: true, complete: true }); }
  await sending;
});

test('a legacy identity without a seat permission does not inherit a newly selected identity’s full access', async t => {
  const f = await setup(t);
  await writeGroup(f.root, group);
  await f.configure('other');
  const member = (await readGroup(f.root))!.members[1];
  assert.deepEqual([member.identity, member.harness, member.permissionMode], ['other', undefined, 'inherit']);
});

test('list_identities is lead-only at discovery and call, and projects safe identity fields', async t => {
  const f = await setup(t);
  await writeGroup(f.root, { ...group, leadFullControl: false });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.home, 'plugin-data')));
  const name = HOST_MCP_BY_SCOPE.member;
  const tools = (memberId: string) => rpc<{ tools: { name: string; annotations: { readOnlyHint: boolean } }[] }>('hostMcp.tools', { name }, f.caller(memberId));
  assert.equal((await tools('worker')).tools.some(tool => tool.name === 'list_identities'), false);
  assert.equal((await tools('lead')).tools.find(tool => tool.name === 'list_identities')?.annotations.readOnlyHint, true);
  await assert.rejects(fixtureMcp(rpc, f.caller('worker'), name, 'list_identities', {}), { code: 'FORBIDDEN' });
  await assert.rejects(f.configure('backup'), { code: 'FORBIDDEN', details: { code: 'LEAD_FULL_CONTROL_DISABLED' } });
  const inventory = await fixtureMcp<{ identities: Record<string, unknown>[] }>(rpc, f.caller('lead'), name, 'list_identities', {});
  assert.deepEqual(inventory.identities.find(row => row.id === 'backup'), {
    id: 'backup', kind: 'identity', default: false, name: 'backup', harnessId: 'test-cli', targetId: 'test-cli',
    model: 'fixture-model', reasoningEffort: 'high', available: true,
    capabilities: { streaming: true, steering: true, openTui: true, mcp: true },
  });
  assert.ok(inventory.identities.some(row => row.id === 'test-cli' && row.kind === 'harness' && row.default === true));
  assert.doesNotMatch(JSON.stringify(inventory), /private-fixture|\/private\/fixture|systemPrompt|entryPath|token/);
});
