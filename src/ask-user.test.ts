import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Document } from '@hikoo-core/ai-scroll-spec';
import { AskUserCoordinator, askUserInputs, askUserToolSchema, parseAskUserScope, type AskUserPendingItem } from './ask-user.js';
import { Members } from './members.js';
import { secretaryFixture, until } from '../testing/groups.js';

const scope = 'secretary:writer', relayScope = 'relay:workspace:thread';
const options = [{ label: ' A ' }, { label: 'B' }];
const input = askUserToolSchema.parse({ questions: [{ question: 'Choose a route', options }] });
const invalid = { code: 'INVALID_ARGUMENT' };

test('questions normalize options and defaults and accept one validated answer per question', async () => {
  const ask = new AskUserCoordinator(() => {});
  assert.throws(() => parseAskUserScope('relay:workspace:thread:extra'), invalid);
  assert.throws(() => parseAskUserScope('secretary:../writer'), invalid);
  assert.throws(() => ask.ask(scope, 'record', { questions: [
    { question: 'Duplicate labels', options: [{ label: 'A' }, { label: ' A ' }] },
  ] }), invalid);
  assert.throws(() => ask.ask(scope, 'record', { questions: [
    { question: 'Generated ID', options }, { id: 'q1', question: 'Duplicate ID', options },
  ] }), invalid);
  for (const id of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => ask.ask(scope, 'record', { questions: [
      ...input.questions, { id, question: 'Reserved ID', options },
    ] }), invalid);
  }
  assert.deepEqual(ask.list({ scope }).items, []);
  const result = ask.ask(scope, 'record', { questions: [
    ...input.questions, { id: 'extra', question: 'Choose extras', options, multiSelect: true, allowOther: false },
  ] });
  const [item] = ask.list({ scope }).items, requestId = item.id;
  assert.deepEqual(item.questions[0], { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }, { label: 'B' }],
    multiSelect: false, allowOther: true });
  const answer = (first: Record<string, unknown>, extra: Record<string, unknown> = {}) => ask.answer(askUserInputs.answer.parse({
    scope, requestId, answers: [{ questionId: 'q1', selected: [], ...first }, { questionId: 'extra', selected: ['A', 'B'], ...extra }],
  }));
  assert.throws(() => answer({ selected: ['A'], otherText: 'custom' }), invalid);
  assert.throws(() => answer({ selected: ['C'] }), invalid);
  assert.throws(() => answer({ otherText: 'custom' }, { otherText: 'blocked' }), invalid);
  assert.throws(() => answer({ selected: ['A'] }, { questionId: 'q1' }), invalid);
  assert.equal(ask.list({ scope }).items.length, 1);
  const receipt = answer({ otherText: ' custom ' });
  assert.deepEqual(receipt, { ok: true, status: 'answered', requestId, answers: [
    { questionId: 'q1', question: 'Choose a route', selected: [], otherText: 'custom' },
    { questionId: 'extra', question: 'Choose extras', selected: ['A', 'B'] },
  ] });
  const { ok: _ok, ...toolResult } = receipt;
  assert.deepEqual(await result, toolResult);
  assert.throws(() => ask.cancel({ scope, requestId }), { code: 'NOT_FOUND' });
});

test('queues are isolated and settle synchronously on cancel or disposal', async () => {
  const ask = new AskUserCoordinator(() => {});
  const queued = Array.from({ length: 8 }, (_, index) => ask.ask(scope, 'record-' + index, input));
  const other = ask.ask(relayScope, 'other', input);
  const items = ask.list({ scope }).items;
  assert.deepEqual(items.map(item => item.recordId), queued.map((_, index) => 'record-' + index));
  assert.equal((await ask.ask(scope, 'overflow', input)).status, 'busy');
  assert.throws(() => ask.cancel({ scope: relayScope, requestId: items[0].id }), { code: 'NOT_FOUND' });
  assert.deepEqual(ask.cancel({ scope, requestId: items[0].id }), { ok: true, requestId: items[0].id, status: 'cancelled' });
  ask.cancelScope(scope, 'session_stopped');
  assert.deepEqual(ask.list({ scope }).items, []);
  assert.deepEqual(await Promise.all(queued), items.map(({ id }, index) => ({
    status: 'cancelled', requestId: id, reason: index === 0 ? 'user_cancelled' : 'session_stopped',
  })));
  assert.equal(ask.list({ scope: relayScope }).items.length, 1);
  ask.dispose();
  assert.equal((await other).status, 'cancelled');
  assert.equal((await ask.ask(scope, 'late', input)).status, 'cancelled');
  assert.deepEqual(ask.list({ scope: relayScope }).items, []);
});

test('secretary questions fall back on external channels and clear on interrupt or TUI takeover', { timeout: 5_000 }, async t => {
  const pluginId = 'hikoo.channel-telegram', target = { kind: 'secretary', secretaryId: 'writer' };
  const channel = { id: pluginId, call: () => ({
    displayName: 'Telegram', nodeId: 'local', pluginId,
    accounts: [{ accountId: 'default', enabled: true, state: 'connected', secretaryId: 'writer',
      bindings: [{ externalChatId: '1234', target }] }],
  }) };
  const f = await secretaryFixture(t, { writer: {} }, channel);
  const record = (await f.start('writer')).session.recordId!;
  const pendingFile = join(f.dir, 'items', 'writer', 'pending-turns.json');
  const list = () => f.rpc<{ items: AskUserPendingItem[] }>('askUser.list', { scope });
  const results: Document[] = [], call = Members.prototype.call;
  let members: Members;
  t.mock.method(Members.prototype, 'call', async function(this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    members = this;
    if (!results.length) assert.equal(JSON.parse(await readFile(pendingFile, 'utf8'))[0].channelSource.pluginId, pluginId);
    results.push(await f.tool<Document>(record, 'ask_user', input));
    return { accepted: true, complete: true };
  });

  await f.rpc('channelBridge.inbound', { text: 'Choose', externalChatId: '1234', externalMessageId: 'first', target }, {
    callerKind: 'plugin', callerId: pluginId,
  });
  await until(() => results.length === 1);
  assert.deepEqual([results[0].status, results[0].channel], ['unsupported_channel', { pluginId, channelLabel: 'Telegram' }]);
  assert.deepEqual((await list()).items, []);

  await f.secretary('writer', 'chat.send', { text: 'Now on desktop' });
  await until(async () => (await list()).items.length === 1);
  const [item] = (await list()).items;
  assert.doesNotMatch(await readFile(pendingFile, 'utf8'), /Choose a route/);
  await f.secretary('writer', 'session.interrupt');
  await until(() => results.length === 2);
  assert.deepEqual(results[1], { status: 'cancelled', requestId: item.id, reason: 'turn_interrupted' });
  assert.deepEqual((await list()).items, []);

  const host = members!.host, capability = host.callCapability;
  t.mock.method(host, 'callCapability', async (name: string, method: string, params?: Document) => {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { openTui: true, interrupt: true } }];
    if (method === 'sessions.canAttachTui') return { attachable: true };
    if (method === 'sessions.openTui') return { session: { terminalId: 'fixture-tui' }, mode: 'attach' };
    if (method === 'sessions.history') return { messages: [] };
    return capability(name, method, params);
  });
  await f.secretary('writer', 'chat.send', { text: 'Continue in the terminal' });
  await until(async () => (await list()).items.length === 1);
  const [takeover] = (await list()).items;
  assert.deepEqual(await f.secretary('writer', 'enterTui', { interruptIfRunning: true }),
    { key: 'writer', state: 'tui', terminalId: 'fixture-tui', mode: 'attach' });
  assert.deepEqual(results[2], { status: 'cancelled', requestId: takeover.id, reason: 'session_switched' });
});
