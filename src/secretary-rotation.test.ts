import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BuiltinMcpListResult } from '@hikoo-core/ai-law-contracts';
import { writeSessionIndex, type Document } from '@hikoo-core/ai-scroll-spec';
import { Members } from './members.js';
import { updateProgress } from './progress.js';
import { SecretarySlot } from './secretary-session.js';
import type { SecretaryApproval, SecretaryConfig, SecretarySessionInfo } from './secretary-store.js';
import { deferred, groupCaller, secretaryFixture, until } from '../testing/groups.js';

const mb = 1024 ** 2;
const noticePrefix = '秘书会话已换代';
const summaryPrompt = '[私聊会话换代]';

type Rotated = { recordId: string; previousRecordId: string; summary: string; nativeArchived?: boolean;
  config: SecretaryConfig; session: SecretarySessionInfo };
type PreviousPage = { recordId: string; previousRecordId?: string; messages: { id: string; text: string }[]; truncated: boolean; oldestId?: string };

for (const action of ['reset', 'delete', 'dispose'] as const) {
  test(`secretary ${action} releases the pending handoff and its timer`, { timeout: 3_000 }, async t => {
    const f = await secretaryFixture(t, { assistant: {} });
    await f.start('assistant');
    const started = deferred(), late = deferred<{ accepted: true; complete: true; text: string }>();
    const original = Members.prototype.call;
    const calls = t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, p: Document = {}) {
      if (method === 'harness.send' && String(p.text).startsWith(summaryPrompt)) {
        started.resolve();
        return late.promise;
      }
      return original.call(this, method, p);
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cancelled = assert.rejects(f.secretary('assistant', 'session.rotate'), { code: 'FAILED_PRECONDITION' });
    await started.promise;
    if (action === 'dispose') await f.reload();
    else await f.secretary('assistant', action === 'reset' ? 'session.reset' : action);
    await cancelled;
    t.mock.timers.tick(300_000);
    late.resolve({ accepted: true, complete: true, text: 'Late summary' });
    assert.equal(calls.mock.calls.filter(c => c.arguments[0] === 'harness.interrupt').length, 1);
    assert.ok(!f.called('sessions.open').some(row => row.handoff));
    if (action === 'reset') assert.equal((await f.state('assistant')).session.busy, false);
  });
}

for (const mode of ['rotate', 'slash', 'automatic'] as const) {
  test(mode + ' rotation skips the group snapshot when group operations are disabled', async t => {
    const f = await secretaryFixture(t, { assistant: { permissions: { groupOperations: false } } });
    await f.bind('assistant', 'main');
    await updateProgress(f.root, { title: 'Restricted project evidence', status: 'in_progress' }, 'user');
    const { session } = await f.start('assistant');
    const summarize = t.mock.method(Members.prototype, 'summarizeGroups');
    const call = Members.prototype.call;
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
      if (method === 'harness.sessionFileSize') return params.sessionId === session.sessionId ? 20 * mb : 0;
      if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt))
        return { accepted: true, complete: true, text: 'Keep private work' };
      return call.call(this, method, params);
    });
    if (mode === 'rotate') await f.secretary('assistant', 'session.rotate');
    if (mode === 'slash') await f.secretary('assistant', 'chat.send', { text: '/handoff' });
    if (mode === 'automatic') {
      await f.secretary('assistant', 'chat.send', { text: 'Trigger auto rotation' });
      await until(() => f.called('sessions.open').some(row => row.handoff));
    }
    assert.equal(summarize.mock.callCount(), 0);
    const replacement = f.called('sessions.open').find(row => row.handoff);
    const { prompt, previousRecordId } = replacement?.handoff as Document;
    assert.equal(previousRecordId, session.recordId);
    assert.equal(replacement?.predecessorRecordId, session.recordId);
    assert.doesNotMatch(String(prompt), /在管项目组实时快照|Restricted project evidence/u);
  });
}

test('reset, attach and independent session boundaries exclude earlier private messages', async t => {
  const f = await secretaryFixture(t, { assistant: {} });
  const send = async (text: string) => {
    await f.secretary('assistant', 'chat.send', { text });
    await until(async () => !(await f.state('assistant')).session.busy);
  };
  await send('Before reset');
  await f.secretary('assistant', 'session.reset');
  await send('After reset');
  assert.ok(!Object.hasOwn(f.called('sessions.open').at(-1)!, 'predecessorRecordId'));
  const first = await f.secretary<Rotated>('assistant', 'session.rotate');
  const read = (recordId: string) => f.tool<PreviousPage>(recordId, 'read_previous_context');
  assert.deepEqual((await read(first.recordId)).messages.map(row => row.text), ['After reset']);

  await send('Before attachment');
  await f.secretary('assistant', 'session.attach', { nativeSessionId: 'outside' });
  assert.ok(!Object.hasOwn(f.called('sessions.open').at(-1)!, 'predecessorRecordId'));
  await send('After attachment');
  const second = await f.secretary<Rotated>('assistant', 'session.rotate');
  assert.deepEqual((await read(second.recordId)).messages.map(row => row.text), ['After attachment']);

  await send('Before stale record replacement');
  await f.secretary('assistant', 'session.stop');
  f.failResume('RECORD_NOT_FOUND');
  await send('First turn of independent replacement');
  assert.equal(f.called('sessions.open').at(-1)?.predecessorRecordId, second.recordId);
  const third = await f.secretary<Rotated>('assistant', 'session.rotate');
  assert.deepEqual((await read(third.recordId)).messages.map(row => row.text), ['First turn of independent replacement']);
});

test('private handoff retains ten user turns despite interleaved group and patrol traffic', async t => {
  const f = await secretaryFixture(t, { assistant: {} });
  await f.start('assistant');
  const rows: Partial<import('./secretary-store.js').SecretaryMessage>[] = [];
  for (let i = 0; i < 11; i++) {
    rows.push({ id: 'user-' + i, role: 'user', kind: 'chat', text: 'Private question ' + i },
      { role: 'secretary', kind: 'chat', replyToMessageId: 'user-' + i, text: 'Private answer ' + i });
    for (const kind of ['patrol', 'group-reply'] as const) {
      const id = kind + i;
      rows.push({ id, role: 'system', kind, text: 'Background input ' + kind },
        { role: 'secretary', kind: 'chat', replyToMessageId: id, text: 'Background reply ' + kind });
    }
    rows.push({ role: 'system', kind: 'patrol', text: 'Old patrol' },
      { role: 'secretary', kind: 'chat', text: 'Legacy background reply' });
    for (const kind of ['team-plan', 'recovery'] as const) {
      rows.push({ role: 'system', kind, text: 'Old ' + kind },
        { role: 'secretary', kind: 'chat', text: 'Legacy ' + kind + ' reply' });
    }
  }
  await writeFile(join(f.dir, 'items', 'assistant', 'chat.jsonl'), rows.map((row, i) =>
    JSON.stringify({ id: 'row-' + i, seq: i + 1, ts: new Date().toISOString(), ...row })).join('\n') + '\n');
  await f.secretary('assistant', 'session.rotate');
  const prompt = String((f.called('sessions.open').at(-1)?.handoff as Document).prompt);
  const originals = prompt.split('## 最近对话原文\n')[1].split('\n\n')[0];
  assert.equal(originals.match(/Private question /gu)?.length, 10);
  assert.equal(originals.match(/Private answer /gu)?.length, 10);
  assert.doesNotMatch(originals, /Private question 0|Background|Legacy/u);
});

test('a managed group snapshot leaves live members in other groups visible to groups.list', async t => {
  const f = await secretaryFixture(t, { assistant: {} });
  await f.bind('assistant', 'main');
  const root = await f.workspace('unmanaged');
  await writeSessionIndex(root, 'lead', { specVersion: '1', current: 'existing',
    records: [{ id: 'existing', targetId: 'test-cli', harness: 'test-cli', harnessId: 'test-cli', nativeSessionId: 'native-other',
      harnessDir: root, createdAt: new Date().toISOString() }] });
  await f.start('assistant');
  const foreign = { id: 'foreign-live', targetId: 'test-cli', nativeSessionId: 'native-other', status: { state: 'running' } };
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listSessions') return [...await call.call(this, method, params) as unknown[], foreign];
    return call.call(this, method, params);
  });
  await f.secretary('assistant', 'session.rotate');
  const { groups } = await f.rpc<{ groups: { workspaceId: string; runningCount: number }[] }>('groups.list');
  assert.equal(groups.find(group => group.workspaceId === 'unmanaged')?.runningCount, 1);
});

test('history paging bounds serialized bytes and resumes within an oversized original message', async t => {
  const f = await secretaryFixture(t, { assistant: {} });
  await f.start('assistant');
  const large = '😀\n"\\\u0001'.repeat(15_000), file = join(f.dir, 'items', 'assistant', 'chat.jsonl');
  const ts = new Date().toISOString();
  await writeFile(file, [{ id: 'older', seq: 1, ts, role: 'user', text: 'Before the large message' },
    { id: 'large', seq: 2, ts, role: 'user', text: large }].map(row => JSON.stringify(row)).join('\n') + '\n');
  const rotation = await f.secretary<Rotated>('assistant', 'session.rotate');
  const read = (beforeId?: string) => f.tool<PreviousPage>(rotation.recordId, 'read_previous_context', { beforeId });
  const segments: string[] = [];
  let page = await read();
  for (let pages = 1; ; pages++) {
    const content = [{ type: 'text', text: JSON.stringify(page) }];
    assert.ok(Buffer.byteLength(JSON.stringify({ content })) <= 64 * 1024);
    segments.unshift(...page.messages.map(row => row.text));
    if (!page.truncated) break;
    assert.ok(page.oldestId && pages < 10);
    page = await read(page.oldestId);
  }
  assert.equal(segments[0], 'Before the large message');
  assert.equal(segments.slice(1).join(''), large);
  await assert.rejects(read('large@1'), { code: 'INVALID_ARGUMENT' });
});

test('manual rotation commits a bounded handoff and keeps searchable, paginated history scoped to its secretary after reload', async t => {
  const f = await secretaryFixture(t, { assistant: {}, other: {} });
  await f.bind('assistant', 'main');
  const unrelated = await f.workspace('unrelated', { secretaryId: 'other' });
  await Promise.all([
    updateProgress(f.root, { title: 'Confirm item delivery', status: 'blocked' }, 'user'),
    updateProgress(unrelated, { title: 'Other secretary confidential progress', status: 'in_progress' }, 'user'),
  ]);
  const { session: first } = await f.start('assistant');
  const { session: other } = await f.start('other');
  const call = Members.prototype.call;
  let installed = false;
  let archiveCall: { capability: string; recordId: unknown } | undefined;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (!installed) {
      installed = true;
      const host = this.store.host, actual = host.callCapability.bind(host);
      t.mock.method(host, 'callCapability', async (capability: string, method: string, params: Document = {}, options?: { pluginId?: string }) => {
        if (capability === 'hikoo.core' && method === 'sessions.archive') {
          archiveCall = { capability, recordId: params.recordId };
          assert.equal(f.live.has(first.sessionId!), false);
          assert.notEqual((await f.state('assistant')).config.sessionRecordId, params.recordId);
          return { archived: true };
        }
        return actual(capability, method, params, options);
      });
    }
    if (method === 'harness.send') return { accepted: true, complete: true, text: String(params.text).startsWith(summaryPrompt)
      ? '## 已确认结论\nThe approved decision' : 'Reply for ' + params.text };
    return call.call(this, method, params);
  });
  const send = async (text: string) => {
    await f.secretary('assistant', 'chat.send', { text });
    await until(async () => !(await f.state('assistant')).session.busy);
  };
  for (let round = 0; round <= 10; round++) await send(`round-${round} exact text ` + (round === 10 ? '文'.repeat(7000) : ''));
  const rotation = await f.secretary<Rotated>('assistant', 'session.rotate', { focus: 'Review the approved decision' });
  assert.deepEqual([rotation.previousRecordId, rotation.config.previousRecordId, rotation.nativeArchived, archiveCall],
    [first.recordId, first.recordId, true, { capability: 'hikoo.core', recordId: first.recordId }]);
  assert.equal(rotation.session.recordId, rotation.recordId);
  const handoff = String((f.called('sessions.open').at(-1)?.handoff as Document).prompt);
  assert.ok(Buffer.byteLength(handoff) <= 12 * 1024);
  assert.match(handoff, /The approved decision[\s\S]*round-1 exact text[\s\S]*round-10 exact text[\s\S]*Confirm item delivery/u);
  assert.doesNotMatch(handoff, /round-0 exact text|Other secretary confidential progress/u);
  await send('generation-two unique message');
  const second = await f.secretary<Rotated>('assistant', 'session.rotate');
  await f.reload();
  const read = (args: Document = {}) => f.tool<PreviousPage>(second.recordId, 'read_previous_context', args);
  const latest = await read({ limit: 1 });
  assert.deepEqual([latest.recordId, latest.previousRecordId, latest.truncated], [rotation.recordId, first.recordId, true]);
  const older = await read({ beforeId: latest.oldestId, limit: 1 });
  assert.deepEqual(older.messages.map(row => row.text), ['generation-two unique message']);
  await assert.rejects(read({ recordId: first.recordId, beforeId: latest.oldestId }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.tool(other.recordId!, 'read_previous_context', { recordId: first.recordId }), { code: 'NOT_FOUND' });
  await assert.rejects(f.tool(other.recordId!, 'search_previous_context', { query: 'round', recordId: first.recordId }), { code: 'NOT_FOUND' });
  assert.deepEqual(await f.tool(other.recordId!, 'search_previous_context', { query: 'round' }), { matches: [] });
  const { matches } = await f.tool<{ matches: { recordId: string; snippet: string }[] }>(second.recordId, 'search_previous_context',
    { query: 'ROUND-0', limit: 1 });
  assert.equal(matches[0].recordId, first.recordId);
  assert.match(matches[0].snippet, /round-0 exact text/u);
  await f.secretary('assistant', 'configure', { permissions: { selfAndPreferences: false } });
  await assert.rejects(read(), { code: 'FORBIDDEN' });
});

test('rotation resumes an existing stopped record, skips attached native threads, and leaves reset independent', async t => {
  const f = await secretaryFixture(t, { assistant: {} });
  const rotate = () => f.secretary<Rotated>('assistant', 'session.rotate');
  await assert.rejects(rotate(), { code: 'FAILED_PRECONDITION' });
  const attached = await f.secretary('assistant', 'session.attach', { nativeSessionId: 'attached-thread' });
  await f.secretary('assistant', 'session.stop');
  const next = await rotate();
  assert.equal(f.called('sessions.resume').at(-1)?.recordId, attached.session.recordId);
  assert.equal(next.previousRecordId, attached.session.recordId);
  assert.equal(next.config.nativeSessionId, undefined);
  assert.equal(f.called('sessions.archive').length, 0);

  await f.secretary('assistant', 'session.stop');
  f.failResume('RECORD_NOT_FOUND');
  await assert.rejects(rotate(), { code: 'FAILED_PRECONDITION' });
  assert.equal((await f.state('assistant')).config.sessionRecordId, next.recordId);
  await f.secretary('assistant', 'session.reset');
  await assert.rejects(rotate(), { code: 'FAILED_PRECONDITION' });
  const restarted = await f.start('assistant');
  assert.equal(restarted.config.previousRecordId, undefined);
  assert.equal(f.called('sessions.open').at(-1)?.handoff, undefined);
});

test('slash handoff shares the rotation path and keeps the new session on archive failure', async t => {
  const f = await secretaryFixture(t, { assistant: {} }), { session } = await f.start('assistant');
  const call = Members.prototype.call;
  const summarizing = deferred(), summary = deferred<Document>();
  const summaryResult = { accepted: true, complete: true, text: 'Retain the exact scope' };
  t.after(() => summary.resolve(summaryResult));
  let installed = false, archives = 0;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (!installed) {
      installed = true;
      const host = this.store.host, actual = host.callCapability.bind(host);
      t.mock.method(host, 'callCapability', async (capability: string, method: string, params: Document = {}, options?: { pluginId?: string }) => {
        if (capability === 'hikoo.core' && method === 'sessions.archive') {
          archives++;
          throw new Error('Archive temporarily unavailable');
        }
        return actual(capability, method, params, options);
      });
    }
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) {
      f.emit(session.sessionId, { type: 'turn-started', messageId: params.messageId });
      summarizing.resolve();
      return summary.promise;
    }
    return call.call(this, method, params);
  });
  const handoff = f.secretary<{ commandResult: { previousRecordId: string; recordId: string; text: string } }>(
    'assistant', 'chat.send', { text: '/handoff release scope' });
  await summarizing.promise;
  const during = (await f.state('assistant')).session;
  assert.deepEqual([during.state, during.busy, during.running], ['running', true, false]);
  summary.resolve(summaryResult);
  const { commandResult } = await handoff;
  assert.equal(commandResult.previousRecordId, session.recordId);
  assert.equal(commandResult.text, 'Retain the exact scope');
  assert.equal(archives, 1);
  assert.equal((await f.state('assistant')).session.recordId, commandResult.recordId);
});

test('own UI built-in MCP list derives tools from the catalog and active secretary discovery', async t => {
  const f = await secretaryFixture(t, { assistant: {} });
  const { session } = await f.start('assistant');
  const { items } = await f.rpc<BuiltinMcpListResult>('hostMcp.builtin.list');
  const metadata = items.find(item => item.scope === 'secretary')!;
  const actual = await f.tools(session.recordId!) as { tools: { name: string; description: string; annotations: { readOnlyHint: boolean } }[] };
  assert.deepEqual(metadata.tools, actual.tools.map(({ name, description, annotations }) => ({ name, description, readOnly: annotations.readOnlyHint })));
  assert.ok(metadata.tools.some(tool => tool.name === 'read_previous_context' && tool.readOnly));
  await assert.rejects(f.rpc('hostMcp.builtin.list', {}, groupCaller('main')), { code: 'FORBIDDEN' });
});

test('secretary rotates at the default threshold after the last turn and delivers queued chat to the new session', async t => {
  const f = await secretaryFixture(t, { assistant: { soul: 'Test soul', memory: 'Test memory' } });
  const { session } = await f.start('assistant');
  const old = session.sessionId!;
  let finishTurn!: () => void, finishSummary!: () => void;
  const turn = new Promise<void>(resolve => { finishTurn = resolve; });
  const summary = new Promise<void>(resolve => { finishSummary = resolve; });
  t.after(() => { finishTurn(); finishSummary(); });
  let probes = 0, startedTurn = false, startedSummary = false;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') { probes++; return params.sessionId === old ? 20 * mb : 0; }
    if (method === 'harness.send' && params.text === 'Finish the current turn') {
      startedTurn = true;
      await turn;
      return { accepted: true, complete: true, text: 'Turn finished' };
    }
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) {
      assert.equal(params.sessionId, old);
      startedSummary = true;
      await summary;
      return { accepted: true, complete: true, text: 'Continue the approved plan' };
    }
    return call.call(this, method, params);
  });
  const { messageId } = await f.secretary<{ messageId: string }>('assistant', 'chat.send', { text: 'Finish the current turn' });
  await until(() => startedTurn);
  f.emit(old, { type: 'turn-completed', result: { accepted: true, complete: true, messageId, nativeSessionId: 'thread' } });
  assert.equal((await f.state('assistant')).session.busy, true);
  assert.equal(probes, 0);
  finishTurn();
  await until(() => startedSummary);
  await f.secretary('assistant', 'chat.send', { text: 'Send after rotation' });
  assert.equal(f.called('harness.send').length, 0);
  finishSummary();
  await until(() => f.called('harness.send').some(params => params.text === 'Send after rotation'));
  const state = await f.state('assistant');
  assert.notEqual(state.session.recordId, session.recordId);
  assert.equal(f.called('harness.send').at(-1)?.sessionId, state.session.sessionId);
  const opens = f.called('sessions.open');
  assert.equal(opens.length, 2);
  assert.match(String((opens[1].extra as Document).systemPrompt), /SOUL\.md[\s\S]*Test soul[\s\S]*MEMORY\.md[\s\S]*Test memory/u);
  assert.match(String((opens[1].handoff as Document).prompt), /Continue the approved plan/u);
  assert.deepEqual(f.called('harness.closeSession').map(row => row.sessionId), [old]);
  assert.equal(state.chat.filter(row => row.role === 'system' && row.text.startsWith(noticePrefix)).length, 1);
});

test('pending approvals defer rotation and a failed summary uses recent private chat after clearance', async t => {
  const f = await secretaryFixture(t, { assistant: { sessionRotation: { maxFileSizeMb: 1 } } });
  await f.bind('assistant', 'main');
  const { session } = await f.start('assistant');
  const old = session.sessionId!, record = session.recordId!;
  let probes = 0, summaries = 0;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') { probes++; return params.sessionId === old ? mb : 0; }
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) {
      summaries++;
      throw new Error('Summary adapter unavailable');
    }
    return call.call(this, method, params);
  });
  const propose = (text: string) => f.tool<{ approval: SecretaryApproval }>(record, 'propose_group_message', { workspaceId: 'main', text });
  const first = await propose('First pending approval'), second = await propose('Second pending approval');
  await f.secretary('assistant', 'chat.send', { text: 'Known conversation context' });
  await until(() => probes > 0);
  assert.equal((await f.state('assistant')).session.sessionId, old);
  await f.secretary('assistant', 'approvals.reject', { id: first.approval.id });
  const state = await f.state('assistant');
  assert.equal(state.pendingApprovals, 1);
  assert.equal(summaries, 0);
  await f.secretary('assistant', 'approvals.reject', { id: second.approval.id });
  await until(async () => (await f.state('assistant')).chat.some(row => row.text.startsWith(noticePrefix)));
  assert.equal(summaries, 1);
  const handoff = f.called('sessions.open').at(-1)?.handoff as Document;
  assert.match(String(handoff.prompt), /自动摘要不可用[\s\S]*Known conversation context/u);
  assert.doesNotMatch(String(handoff.prompt), /pending approval/u);
  assert.equal((await f.state('assistant')).pendingApprovals, 0);
});

test('an automatic rotation failure leaves the record usable until manual rotation', async t => {
  const f = await secretaryFixture(t, { assistant: { sessionRotation: { maxFileSizeMb: 1 } } });
  const { session } = await f.start('assistant'), old = session.sessionId!;
  const idleChecks = t.mock.method(SecretarySlot.prototype, 'maybeRotate').mock;
  let opens = 0;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') return params.sessionId === old ? mb : 0;
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt))
      return { accepted: true, complete: true, text: 'A resume note' };
    if (method === 'sessions.open' && params.handoff && ++opens === 1) throw new Error('Temporary open failure');
    return call.call(this, method, params);
  });
  const send = (text: string) => f.secretary('assistant', 'chat.send', { text });
  const settled = () => (idleChecks.calls.at(-1)?.this as SecretarySlot | undefined)?.['checkingRotation'] === false;
  await send('First user turn');
  await until(() => opens >= 1 && settled());
  const afterFailure = await f.state('assistant');
  assert.equal(afterFailure.session.recordId, session.recordId);
  assert.equal(afterFailure.chat.some(row => row.text.startsWith(noticePrefix)), false);
  assert.equal(f.called('harness.closeSession').length, 0);

  const checksAfterFailure = idleChecks.callCount();
  await send('Next independent turn');
  await until(() => idleChecks.callCount() > checksAfterFailure && settled());
  assert.equal(f.called('harness.send').find(row => row.text === 'Next independent turn')?.sessionId, old);
  assert.equal(opens, 1);
  assert.equal((await f.state('assistant')).session.recordId, session.recordId);

  const rotated = await f.secretary<Rotated>('assistant', 'session.rotate');
  assert.equal(opens, 2);
  assert.equal(rotated.previousRecordId, session.recordId);
  assert.notEqual(rotated.recordId, session.recordId);
  assert.equal(rotated.session.recordId, rotated.recordId);
});

test('a failed automatic summary prefers native history over the local transcript', async t => {
  const f = await secretaryFixture(t, { assistant: { sessionRotation: { maxFileSizeMb: 1 } } });
  const { session } = await f.start('assistant');
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') return params.sessionId === session.sessionId ? mb : 0;
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) throw new Error('Summary unavailable');
    if (method === 'harness.history') return { messages: [
      { id: 'decision', role: 'assistant', parts: [{ type: 'text', text: 'A decision only in the native transcript' }] },
      { id: 'handoff', role: 'user', parts: [{ type: 'text', text: summaryPrompt + ' Internal summary request' }] },
    ] };
    return call.call(this, method, params);
  });
  await f.secretary('assistant', 'chat.send', { text: 'Only the local transcript has this line' });
  await until(async () => (await f.state('assistant')).chat.some(row => row.text.startsWith(noticePrefix)));
  const { prompt } = f.called('sessions.open').at(-1)?.handoff as Document;
  assert.match(String(prompt), /A decision only in the native transcript/);
  assert.match(String(prompt), /## 最近对话原文\n用户：Only the local transcript has this line/);
  assert.doesNotMatch(String(prompt), /Internal summary request/);
});

test('unavailable native history falls back to the local group reply with its author', async t => {
  const f = await secretaryFixture(t, { assistant: { approvalMode: 'auto-routine', sessionRotation: { maxFileSizeMb: 1 } } });
  await f.bind('assistant', 'main');
  const { session } = await f.start('assistant');
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') return params.sessionId === session.sessionId ? mb : 0;
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) throw new Error('Summary unavailable');
    if (method === 'harness.history') throw new Error('Native transcript unavailable');
    return call.call(this, method, params);
  });
  const { messageId } = await f.tool<{ messageId: string }>(session.recordId!, 'propose_group_message', {
    workspaceId: 'main', text: 'Group update',
  });
  await f.tool('lead', 'send_message', { text: 'Confirmed the final version', replyTo: messageId, handledMessageId: messageId }, groupCaller('main'));
  await until(async () => (await f.state('assistant')).chat.some(row => row.text.startsWith(noticePrefix)));
  const { prompt } = f.called('sessions.open').at(-1)?.handoff as Document;
  assert.match(String(prompt), /Lead：Confirmed the final version/);
});

test('when neither history has business text, rotation supplies a structured handoff', async t => {
  const f = await secretaryFixture(t, { assistant: { sessionRotation: { maxFileSizeMb: 1 } } });
  const { session } = await f.start('assistant');
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') return params.sessionId === session.sessionId ? mb : 0;
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) throw new Error('Summary unavailable');
    if (method === 'harness.history') return { messages: [{ id: 'empty', role: 'assistant', parts: [] }] };
    return call.call(this, method, params);
  });
  f.emit(session.sessionId, { type: 'turn-completed', result: { accepted: true, complete: true, messageId: 'native', nativeSessionId: 'thread' } });
  await until(async () => (await f.state('assistant')).chat.some(row => row.text.startsWith(noticePrefix)));
  const { prompt } = f.called('sessions.open').at(-1)?.handoff as Document;
  assert.match(String(prompt), /## 交接状态[\s\S]*## 下一步/u);
});

test('secretary rotation can be disabled, and a raised threshold prevents a started handoff from taking over', async t => {
  const f = await secretaryFixture(t, { assistant: { sessionRotation: { maxFileSizeMb: 0 } } });
  const { session } = await f.start('assistant');
  let probes = 0, summaries = 0;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.sessionFileSize') { probes++; return mb; }
    if (method === 'harness.send' && String(params.text).startsWith(summaryPrompt)) {
      summaries++;
      await f.secretary('assistant', 'configure', { sessionRotation: { maxFileSizeMb: 2 } });
      return { accepted: true, complete: true, text: 'Handoff text' };
    }
    return call.call(this, method, params);
  });
  await f.secretary('assistant', 'chat.send', { text: 'Rotation disabled' });
  await until(async () => !(await f.state('assistant')).session.busy);
  assert.equal((await f.state('assistant')).config.sessionRotation?.maxFileSizeMb, 0);
  assert.equal(probes, 0);
  await f.secretary('assistant', 'configure', { sessionRotation: { maxFileSizeMb: 1 } });
  await f.secretary('assistant', 'chat.send', { text: 'Rotation enabled' });
  await until(async () => summaries === 1 && (await f.state('assistant')).config.sessionRotation?.maxFileSizeMb === 2);
  await f.secretary('assistant', 'chat.send', { text: 'Continue without changing sessions' });
  await until(() => f.called('harness.send').some(row => row.text === 'Continue without changing sessions'));
  const state = await f.state('assistant');
  assert.equal(state.session.sessionId, session.sessionId);
  assert.equal(f.called('sessions.open').length, 1);
  assert.equal(state.chat.some(row => row.text.startsWith(noticePrefix)), false);
});
