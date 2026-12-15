import { strict as assert } from 'node:assert';
import { unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failedPrecondition, unavailable, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { memberPaths, readCatalog, resolveIdentity, writeGroup, writeResource, writeSessionIndex, type Document,
  type SessionRecord } from '@hikoo-core/ai-scroll-spec';
import { PLUGIN_ID } from './contract.js';
import { Members } from './members.js';
import { updateProgress } from './progress.js';
import { GatewayQuota } from './quota.js';
import { memberRef, memberTools, ROTATION_CONTEXT_HEADER } from './rules.js';
import { capabilityStub, fixtureContext, fixturePlugin, group, groupFixture, secretaryFixture, stamp, until } from '../testing/groups.js';

async function secretaryChat(t: TestContext, settings: Document = {}) {
  const id = 'assistant', f = await secretaryFixture(t, { [id]: settings });
  const action = (name: string, params?: Document) => f.secretary(id, name, params);
  const send = async (text: string) => {
    await action('chat.send', { text });
    await until(async () => f.called('harness.send').some(row => row.text === text) && !(await f.state(id)).session.busy);
  };
  const prompt = () => (f.called('sessions.open').at(-1)!.extra as { systemPrompt: string }).systemPrompt;
  return { ...f, id, action, send, prompt, current: () => f.state(id), open: () => f.start(id) };
}

test('secretary identity changes preserve readable history and inject no extra turn', async t => {
  const f = await secretaryChat(t);
  await f.bind(f.id, 'main');
  await updateProgress(f.root, { title: 'Managed delivery milestone', status: 'in_progress' }, 'user');
  await f.send('Preserve the original plan');
  await f.send('Retain the delivery decision');
  const old = (await f.current()).session.recordId!;
  const { config } = await f.action('configure', { identity: 'replacement' });
  assert.equal(config.sessionRecordId, undefined);
  assert.equal(config.previousRecordId, old);
  assert.equal(config.previousSessions?.at(-1)?.recordId, old);
  await f.reload();
  await f.send('Current pending question');
  assert.match(f.prompt(), /Preserve the original plan[\s\S]*Retain the delivery decision/u);
  assert.match(f.prompt(), /在管项目组实时快照[\s\S]*Managed delivery milestone/u);
  assert.ok(f.prompt().includes(`read_previous_context（前任记录 recordId=${old}）`));
  assert.doesNotMatch(f.prompt(), /Current pending question/u);
  assert.deepEqual(f.called('harness.send').map(row => row.text), [
    'Preserve the original plan', 'Retain the delivery decision', 'Current pending question',
  ]);

  const record = (await f.current()).session.recordId!;
  const previous = await f.tool<{ recordId: string; messages: { text: string }[] }>(record, 'read_previous_context');
  assert.equal(previous.recordId, old);
  assert.deepEqual(previous.messages.map(row => row.text), ['Preserve the original plan', 'Retain the delivery decision']);
  const { matches } = await f.tool<{ matches: { recordId: string }[] }>(record, 'search_previous_context', { query: 'delivery decision' });
  assert.deepEqual(matches.map(row => row.recordId), [old]);
});

test('secretary Soul edits, Market edits and disablement keep a single continuous archive', async t => {
  const f = await secretaryChat(t);
  const market: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.market', callerPrivileges: ['market', 'evaluation'] };
  const marketUpdate = async (patch: Document) => {
    const { revision: expectedRevision, document } = await f.rpc<{ revision: string; document: Document }>('market.secretaries.export', { id: f.id }, market);
    await f.rpc('market.secretaries.apply', { id: f.id, expectedRevision, document: { ...document, ...patch } }, market);
  };
  const records: string[] = [];
  for (const [label, change] of [
    ['Local Soul', async () => {
      await f.action('configure', { soul: 'Reviewed locally' });
      await f.action('configure', { soul: 'Edited again before opening' });
    }],
    ['Market Soul', () => marketUpdate({ soul: 'Reviewed in Market' })],
    ['Market identity', () => marketUpdate({ identity: 'replacement' })],
    ['Disable and re-enable', async () => {
      await f.action('configure', { enabled: false });
      await f.action('configure', { enabled: true });
    }],
  ] as const) {
    await f.send(label + ' conversation');
    records.push((await f.current()).session.recordId!);
    await change();
    const { config } = await f.current();
    assert.equal(config.previousRecordId, records.at(-1));
    assert.deepEqual(config.previousSessions?.map(row => row.recordId), records);
    await f.open();
    assert.ok(f.prompt().includes(label + ' conversation'));
    assert.match(f.prompt(), /Local Soul conversation/u);
  }
});

test('secretary rebuilds an unrecoverable record and respects cold-start permissions', async t => {
  const f = await secretaryChat(t, { permissions: { groupOperations: false, selfAndPreferences: false } });
  await f.bind(f.id, 'main');
  const summarize = t.mock.method(Members.prototype, 'summarizeGroups');
  for (const code of ['RECORD_NOT_FOUND', 'SESSION_ROUTE_CHANGED', 'LOCATION_REMOVED', 'NATIVE_MODE_CHANGED']) {
    await f.send('Private information before ' + code);
    const old = (await f.current()).session.recordId!;
    await f.action('session.stop');
    f.failResume(code);
    const { config, session } = await f.open();
    assert.notEqual(session.recordId, old);
    assert.equal(f.called('sessions.resume').at(-1)?.recordId, old);
    assert.equal(config.previousSessions?.at(-1)?.recordId, old);
    assert.ok(f.prompt().includes('Private information before ' + code));
    assert.doesNotMatch(f.prompt(), /在管项目组实时快照|read_previous_context|search_previous_context/u);
  }
  assert.equal(summarize.mock.callCount(), 0);
});

test('automatic secretary fallback carries the private transcript archived by a Soul edit', async t => {
  const f = await secretaryChat(t), homeDir = dirname(f.dir);
  await writeResource(homeDir, 'harness', 'backup-cli', { id: 'backup-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(homeDir, 'identity', 'replacement', { harness: 'backup-cli' });
  await f.send('Keep the private plan');
  await f.send('Continue the private review');
  const { config } = await f.action('configure', { soul: 'Revised Soul', fallback: { mode: 'auto' }, fallbackIdentities: ['replacement'] });
  assert.equal(config.sessionRecordId, undefined);
  assert.ok(config.previousRecordId);
  t.mock.method(GatewayQuota.prototype, 'getScope', (scope: { id: string } | undefined) => scope?.id === 'test-cli' ? {
    scope: 'harness', scopeId: 'test-cli', state: 'exhausted', source: 'harness-event', checkedAt: new Date().toISOString(),
  } : undefined);
  const { config: switched } = await f.open();
  assert.equal(switched.identity, 'replacement');
  assert.deepEqual(switched.previousSessions, config.previousSessions);
  const opened = f.called('sessions.open').find(call => call.identity === 'replacement');
  const prompt = String((opened?.handoff as Document | undefined)?.prompt);
  assert.match(prompt, /## 最近对话原文\n用户：Keep the private plan\n用户：Continue the private review/u);
});

test('secretary cold start keeps interleaved replies and excludes pending messages by ID', async t => {
  const f = await secretaryChat(t);
  const { session } = await f.open();
  await f.action('session.stop');
  const dir = join(f.dir, 'items', f.id), ts = new Date().toISOString();
  const rows = [
    { id: 'question-a', seq: 1, role: 'user', text: 'Question A' },
    { id: 'pending-b', seq: 2, role: 'user', text: 'Pending B' },
    { id: 'reply-a', seq: 3, role: 'secretary', replyToMessageId: 'question-a', text: 'Reply A' },
    { id: 'pending-legacy', seq: 4, role: 'user', text: 'Pending legacy' },
  ];
  await writeFile(join(dir, 'chat.jsonl'), rows.map(row => JSON.stringify({ ...row, ts })).join('\n') + '\n');
  await writeFile(join(dir, 'pending-turns.json'), JSON.stringify([
    { messageId: 'pending-b', chatSeq: 2, prompt: 'Pending B' },
    { messageId: 'pending-legacy', prompt: 'Pending legacy' },
  ]));
  f.failResume('RECORD_NOT_FOUND');
  const { config, session: rebuilt } = await f.open();
  assert.notEqual(rebuilt.recordId, session.recordId);
  assert.equal(config.chatAfterSeq, 1);
  assert.match(f.prompt(), /用户：Question A\n秘书：Reply A/u);
  assert.doesNotMatch(f.prompt(), /Pending B|Pending legacy/u);
});

test('secretary reset and attach cut the chain of automatic context', async t => {
  const f = await secretaryChat(t);
  await f.send('Archived before reset');
  await f.action('configure', { soul: 'A new version' });
  await f.send('Active before reset');
  assert.ok((await f.current()).config.previousRecordId);
  assert.equal((await f.action('session.reset')).config.previousRecordId, undefined);
  await f.send('Conversation after reset');
  assert.doesNotMatch(f.prompt(), /近期对话续接|before reset/u);
  await f.action('configure', { identity: 'replacement' });
  await f.open();
  assert.match(f.prompt(), /Conversation after reset/u);
  assert.doesNotMatch(f.prompt(), /before reset/u);

  assert.equal((await f.action('session.attach', { nativeSessionId: 'external-thread' })).config.previousRecordId, undefined);
  assert.doesNotMatch(f.prompt(), /近期对话续接|Conversation after reset/u);
  await f.action('session.stop');
  f.failResume('NATIVE_MODE_CHANGED');
  await assert.rejects(() => f.open(), { details: { code: 'NATIVE_MODE_CHANGED' } });
  f.failResume('');
  await f.send('Conversation after attach');
  await f.action('configure', { identity: 'worker' });
  await f.open();
  assert.match(f.prompt(), /Conversation after attach/u);
  assert.doesNotMatch(f.prompt(), /before reset|Conversation after reset/u);
});

async function persistedMember(t: TestContext) {
  const memberId = 'worker', member = { id: memberId, name: 'Worker', role: '', identity: 'worker' };
  const f = await groupFixture(t, { ...group, members: [group.members[0], member] });
  const input = { workspaceId: f.workspaceId, memberId }, { host } = f.store;
  await writeResource(f.home, 'harness', 'test-cli', { specVersion: '1', id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  for (const id of ['worker', 'replacement']) await writeResource(f.home, 'identity', id, { name: id, harness: 'test-cli' });
  await updateProgress(f.root, { title: 'Outstanding work', status: 'in_progress' }, 'lead');
  await f.store.appendEvent(await f.store.project(f.workspaceId), {
    type: 'message', from: 'user', mentions: [memberId], text: 'Keep the release checklist', rootUserMessageId: 'root',
  }, 'root');
  await unlink(memberPaths(f.root, memberId).sessionIndex);

  let sequence = 0, resumeError: Error | undefined;
  const records: SessionRecord[] = [], prompts: string[] = [], resumed: string[] = [];
  const session = (record: SessionRecord) => ({ id: 'session-' + ++sequence, targetId: record.targetId, recordId: record.id,
    memberId, nativeSessionId: record.nativeSessionId, status: { state: 'idle' }, warnings: [] });
  const live = new Map<string, ReturnType<typeof session>>();
  const save = async (record: SessionRecord) => {
    records.push(record);
    await writeSessionIndex(f.root, memberId, { specVersion: '1', current: record.id, records });
  };
  const original = host.callCapability;
  host.callCapability = capabilityStub(async (method, params, capability, pluginId) => {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli' }];
    if (method === 'harness.listSessions' || method === 'sessions.activeInWorkspace') return [...live.values()];
    if (method === 'harness.closeSession') return live.delete(String(params.sessionId));
    let record: SessionRecord;
    if (method === 'sessions.resume') {
      resumed.push(String(params.recordId));
      if (resumeError) throw resumeError;
      record = records.find(row => row.id === params.recordId)!;
    } else if (method === 'sessions.openMember') {
      const { group } = await f.store.project(f.workspaceId), member = group.members.find(row => row.id === memberId)!;
      const id = 'record-' + (records.length + 1), extra = params.extra as { systemPrompt: string };
      const { tools } = resolveIdentity((await readCatalog(f.home)).resources, memberRef(member), { tools: memberTools(group, member) });
      const resolvedTools = tools.map(({ tool: { kind, targetId, digest } }) => ({ kind, targetId, digest }));
      record = { id, identity: member.identity, harnessId: 'test-cli', targetId: 'test-cli', harnessDir: f.root,
        nativeSessionId: id, createdAt: stamp, 'x-vortex': { ownerPluginId: PLUGIN_ID, extra, resolvedTools } };
      await save(record);
      prompts.push(extra.systemPrompt);
    } else return original(capability, method, params, pluginId ? { pluginId } : undefined);
    const opened = session(record);
    live.set(opened.id, opened);
    return opened;
  });
  return { ...f, member, input, prompts, resumed, records, save, failResume: (error?: Error) => { resumeError = error; } };
}

test('stopped members carry group context across identity, restore and tool changes and can resume', async t => {
  const f = await persistedMember(t);
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  const start = () => rpc<{ recordId: string }>('members.start', f.input), stop = () => rpc('members.stop', f.input);
  const patchMember = async (patch: Document) => {
    const { group } = await f.store.project(f.workspaceId);
    return { ...group, members: group.members.map(row => row.id === f.member.id ? { ...row, ...patch } : row) };
  };
  const update = async (patch: Document) => rpc('groups.update', { workspaceId: f.workspaceId, group: await patchMember(patch) });
  const expectContext = (predecessor: string) => {
    const context = f.prompts.at(-1)!.split(ROTATION_CONTEXT_HEADER)[1];
    assert.match(context, /Outstanding work[\s\S]*Keep the release checklist/u);
    assert.ok(context.includes(predecessor));
  };

  const first = await start();
  await stop();
  await update({ identity: 'replacement' });
  const replacement = await start();
  expectContext(first.recordId);
  await stop();
  await writeGroup(f.root, await patchMember({ fallbackOrigin: { identity: 'worker' } }));
  const opens = f.prompts.length;
  await rpc('members.fallback.restore', f.input);
  assert.equal(f.prompts.length, opens);
  const restored = await start();
  expectContext(replacement.recordId);

  await stop();
  await writeResource(f.home, 'mcp', 'notes', { name: 'notes', command: 'notes-fixture' });
  await update({ tools: [{ kind: 'mcp', id: 'notes' }] });
  const withTools = await start();
  expectContext(restored.recordId);
  await stop();
  assert.equal((await start()).recordId, withTools.recordId);
  assert.equal(f.resumed.at(-1), withTools.recordId);
});

test('member start and restart rebuild only unrecoverable owned records and skip duplicate context', async t => {
  const f = await persistedMember(t), { members, input } = f;
  const start = () => members.start(input), restart = () => members.restart(input), stop = () => members.stop(input);
  const hasNoContext = () => assert.ok(!f.prompts.at(-1)!.includes(ROTATION_CONTEXT_HEADER));
  await start();
  hasNoContext();
  await stop();
  await f.save({ ...f.records.at(-1)!, id: 'foreign-record', 'x-vortex': { ownerPluginId: 'other-plugin' } });
  let record = (await start()).recordId;
  hasNoContext();
  assert.deepEqual(f.resumed, []);

  const codes = ['RECORD_NOT_FOUND', 'SESSION_ROUTE_CHANGED', 'LOCATION_REMOVED', 'NATIVE_MODE_CHANGED'];
  for (const [index, code] of codes.entries()) {
    await stop();
    f.failResume(failedPrecondition('Session cannot resume', { code }));
    const opened = index % 2 ? await restart() : await start();
    if ('resumed' in opened) assert.equal(opened.resumed, false);
    assert.equal(f.resumed.at(-1), record);
    assert.notEqual(opened.recordId, record);
    const context = f.prompts.at(-1)!.split(ROTATION_CONTEXT_HEADER)[1];
    assert.match(context, /Keep the release checklist/u);
    assert.ok(context.includes(record));
    record = opened.recordId;
  }
  await stop();
  const opens = f.prompts.length;
  f.failResume(unavailable('Engine offline'));
  await assert.rejects(start, { code: 'UNAVAILABLE' });
  await assert.rejects(restart, { code: 'UNAVAILABLE' });
  assert.equal(f.prompts.length, opens);

  f.failResume();
  const active = await start();
  assert.equal(active.recordId, record);
  await members.restart({ ...input, newSession: true, handoffNote: 'Carry the release checklist' }, undefined,
    { source: 'system', expectedSessionId: active.id });
  hasNoContext();
});
