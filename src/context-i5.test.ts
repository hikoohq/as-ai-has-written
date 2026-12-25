import { strict as assert } from 'node:assert';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { conflict, forbidden, HARNESS_STEER_REASONS, notFound, notSupported, timeoutError, unavailable, type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { writeSessionIndex, type Document } from '@hikoo-core/ai-scroll-spec';
import type { readMemberContextView } from './context.js';
import { remoteTui, TuiTakeover, type TuiTakeoverDependencies } from './tui-takeover.js';
import { PLUGIN_ID } from './contract.js';
import { asAiHasWrittenPlugin } from './plugin.js';
import { capabilityStub, deferred, fixtureContext, fixtureHost, fixtureMcp, fixtureRpc, group, groupFixture, stamp, until } from '../testing/groups.js';

const target = { workspaceId: 'team', memberId: 'worker' };
const msg = { id: 'oldest', role: 'assistant', parts: [{ type: 'text', text: 'Previously persisted' }] } as const;
const echoesId = 'hikoo.echoes-of-ai';
const reload = { recovered: false, action: 'reload-mcp', reason: 'BRIDGE_DISCONNECTED', suggestedAction: 'reopen-desktop' };

async function fixture(t: TestContext) {
  let plugin: Awaited<ReturnType<typeof asAiHasWrittenPlugin.activate>> | undefined;
  t.after(() => plugin?.dispose?.());
  const f = await groupFixture(t, { ...group, members: [...group.members.slice(0, 2), { ...group.members[2], id: 'archived', disabled: true }] });
  const { root, home, store: { host }, caller, states } = f;
  const faults: {
    history?: Error; missingRecord?: string; echoesMissing?: boolean; echoesError?: Error;
    interrupt?: boolean; directSend?: (params?: Document) => Promise<unknown>; steer?: boolean; steerReply?: HarnessSteerResult;
  } = {};
  states.set('worker', 'running');
  const record = { id: 'record', harness: 'test-cli', harnessId: 'test-cli', targetId: 'test-cli', nativeSessionId: 'worker',
    harnessDir: root, createdAt: stamp, 'x-vortex': { ownerPluginId: PLUGIN_ID } };
  await writeSessionIndex(root, 'worker', { specVersion: '1', current: record.id, records: [
    { ...record, id: 'previous' }, { ...record, id: 'foreign', 'x-vortex': { ownerPluginId: 'other-plugin' } }, record,
  ] });
  host.listCapabilityProviders = name => !faults.echoesMissing && name === 'sessions.archive'
    ? [{ pluginId: echoesId, capability: { name, version: 1 } }] : [];
  const history = { nodeId: 'local', messages: [msg], truncated: true, oldestId: msg.id };
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (capability === 'sessions.archive') {
      if (faults.echoesError) throw faults.echoesError;
      return params.preferOffline ? { ...history, source: 'offline' } : { method, params, pluginId };
    }
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: faults.steer ?? true, history: true, interrupt: faults.interrupt === true } }];
    if (method === 'harness.steer') return faults.steerReply;
    if (method === 'sessions.listRecords') {
      assert.deepEqual(params, { workspaceId: target.workspaceId, includeNative: false, ...(params.limit !== undefined ? { limit: 200 } : {}) });
      const item = { ...target, sourceKind: 'workspace', targetId: record.targetId, nativeSessionId: record.nativeSessionId };
      return { warnings: [], items: [
        { ...item, recordId: 'record' }, { ...item, recordId: 'previous' },
        { ...item, recordId: 'foreign', workspaceId: 'other' }, { ...item, recordId: 'unspecified', memberId: undefined },
      ] };
    }
    if (method === 'sessions.history') {
      if (faults.history) throw faults.history;
      if (faults.missingRecord && faults.missingRecord === params.recordId) throw notFound('Record moved', { code: 'RECORD_NOT_FOUND' });
      const currentMember = params.limit === 20 && params.recordId === undefined;
      assert.deepEqual(params, { ...target, ...(currentMember ? {} : { recordId: params.recordId === 'previous' ? 'previous' : 'record' }),
        limit: params.limit === 20 ? 20 : 40, ...(params.beforeId ? { beforeId: 'oldest' } : {}),
        ...(params.preferOffline ? { preferOffline: true } : {}) });
      return { ...history, source: params.preferOffline ? 'offline' : 'live' };
    }
    if (method === 'locations.recover') {
      assert.deepEqual([capability, params], ['hikoo.core', { ...target, action: 'reload-mcp' }]);
      return reload;
    }
    if (method === 'harness.listSessions') return f.listSessions();
    if (method === 'harness.send' && faults.directSend) return faults.directSend(params);
    return method === 'harness.status' ? { state: states.get(String(params.sessionId)) } : [];
  });
  plugin = await asAiHasWrittenPlugin.activate(fixtureContext(home, host, root));
  const rpc = fixtureRpc(() => plugin!);
  return { faults, rpc, caller, states, host, home, root, snapshot: f.snapshot,
    reloadPlugin: async () => {
      await plugin?.dispose?.();
      plugin = await asAiHasWrittenPlugin.activate(fixtureContext(home, host, root));
    },
    context: (params: Document = {}, c?: RpcCallContext) => rpc<Awaited<ReturnType<typeof readMemberContextView>>>('members.context', { ...target, ...params }, c),
    tool: <T = { params: Document }>(tool: string, args: Document, memberId = 'lead') => fixtureMcp<T>(rpc, caller(memberId), 'hikoo-group-chat', tool, args),
    emit: (event: HarnessTurnEvent) => f.emit('harness.session.event', { sessionId: 'worker', event }),
  };
}

test('member context scopes live data and routes historical reads through Echoes', async t => {
  const f = await fixture(t), tool = { type: 'tool-update', messageId: 'turn', callId: 'one', name: 'read' } as const;
  f.emit({ ...tool, status: 'running', input: '字'.repeat(6000) });
  f.emit({ ...tool, status: 'completed', output: 'done' });
  const adapterReads = t.mock.method(f.host, 'callCapability');
  const latest = await f.context();
  assert.deepEqual([latest.cwd, latest.workspaceRoot, latest.sandboxEnabled, latest.memoryMode],
    [latest.workspaceRoot, await realpath(f.root), true, 'continuous']);
  assert.equal(adapterReads.mock.calls.filter(call => call.arguments[1] === 'harness.listAdapters').length, 1);
  adapterReads.mock.restore();
  assert.deepEqual([latest.messages, latest.state, latest.targetId, latest.recordId, latest.oldestId], [[msg], 'running', 'test-cli', 'record', 'oldest']);
  assert.deepEqual(latest.records.map(({ id, isCurrent }) => [id, isCurrent]), [['record', true], ['previous', false]]);
  const part = latest.liveTurn?.parts[0]; assert.equal(latest.liveTurn?.messageId, 'turn');
  assert.equal(latest.liveTurn?.anchorMessageId, 'turn');
  assert.ok(Number.isFinite(Date.parse(latest.liveTurn?.createdAt ?? '')));
  assert.ok(part?.type === 'tool' && part.output === 'done' && part.input && Buffer.byteLength(part.input) <= 16 * 1024);
  f.emit({ type: 'turn-failed', messageId: 'previous-turn', error: 'Late receipt' });
  f.emit({ type: 'turn-started', messageId: 'turn' });
  assert.deepEqual((await f.context()).liveTurn, latest.liveTurn);
  const earlier = await Promise.all([f.context({ beforeId: latest.oldestId }), f.context({ recordId: 'previous' })]);
  assert.deepEqual(earlier.map(({ liveTurn, recentNotices }) => [liveTurn, recentNotices]), [[undefined, undefined], [undefined, undefined]]);
  await assert.rejects(f.context({ recordId: 'foreign' }), { details: { code: 'RECORD_NOT_FOUND' } });
  for (const [error, note] of [[notSupported('History unsupported'), /暂不支持/], [notFound('Missing record', { code: 'RECORD_NOT_FOUND' }), /首轮/]] as const) {
    f.faults.history = error;
    const view = await f.context(); assert.deepEqual([view.messages, view.truncated, view.source, view.liveTurn?.messageId], [[], false, 'live', 'turn']);
    assert.match(view.historyNote ?? '', note);
  }
  const archived = await f.context({ memberId: 'archived' });
  assert.deepEqual([archived.disabled, archived.source, archived.liveTurn], [true, 'offline', undefined]);
  f.emit({ type: 'turn-completed', result: { messageId: 'turn', nativeSessionId: 'worker', accepted: true, complete: false, error: 'Partial' } });
  const { liveTurn, recentNotices } = await f.context();
  assert.deepEqual([liveTurn, recentNotices?.at(-1)?.text], [undefined, 'Partial']);
  await assert.rejects(f.context({}, f.caller('lead')), { code: 'FORBIDDEN' });
  f.faults.history = forbidden('History denied'); await assert.rejects(f.context(), { code: 'FORBIDDEN' });
  f.faults.history = notFound('No runtime provider', { capability: 'harness.runtime' });
  await assert.rejects(f.context(), { code: 'NOT_FOUND', details: { capability: 'harness.runtime' } });

  for (const [tool, args, method] of [
    ['read_member_context', { recordId: 'record', beforeId: 'oldest' }, 'echoes.readMemberContext'],
    ['search_member_context', { query: 'note', memberId: 'worker' }, 'echoes.searchWorkspace'],
  ] as const) {
    await assert.rejects(f.tool(tool, { ...args, memberId: 'lead' }, 'worker'), { code: 'FORBIDDEN' });
    await assert.rejects(f.tool(tool, { ...args, workspaceId: 'other' }), { code: 'INVALID_ARGUMENT' });
    assert.deepEqual(await f.tool(tool, args), { method, params: { workspaceId: 'team', limit: 20, ...args }, pluginId: echoesId });
    assert.equal((await f.tool(tool, args, 'worker')).params.memberId, 'worker');
  }
  const entered = deferred(), release = deferred(); let id = 'worker';
  const session = () => ({ id, nativeSessionId: id, targetId: 'test-cli', status: { state: 'idle', ...(id === 'worker' && { metrics: { contextPercent: 94, tokensPerSec: 48 } }) } });
  f.host.callCapability = capabilityStub(async (method, params) => {
    if (method === 'harness.listSessions') return [session()];
    if (method === 'sessions.activeInWorkspace') return [{ memberId: 'worker', recordId: 'record' }];
    if (method === 'sessions.openMember') { id = 'next'; return { ...session(), recordId: 'next', warnings: [] }; }
    if (method === 'sessions.history') { if (params.recordId === 'record') { entered.resolve(); await release.promise; } return { messages: [], truncated: false }; }
    return [];
  });
  const old = f.context(); await entered.promise; await f.rpc('members.restart', { ...target, newSession: true }); release.resolve();
  const previous = await old, rows = await f.rpc<{ memberId: string; metrics?: unknown }[]>('members.status', target), next = await f.context();
  assert.deepEqual([previous.metrics, next.sessionId, rows.find(row => row.memberId === 'worker')?.metrics, next.metrics], [{ contextPercent: 94, tokensPerSec: 48 }, 'next', undefined, undefined]);
});

test('member context falls back to scoped core history and degraded search when Echoes is unavailable', async t => {
  const f = await fixture(t);
  const tagsFile = join(f.home, 'user-tags.json'), dir = join(f.home, 'echoes');
  const meta = { tags: ['Third Party'], note: 'Release memo', updatedAt: stamp };
  const tags = JSON.stringify({ specVersion: '1', items: { 'session:rec:record': meta.tags } });
  await mkdir(dir, { recursive: true });
  await writeFile(tagsFile, tags);
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ specVersion: '1.1', entries: { 'rec:record': meta } }));
  const calls = t.mock.method(f.host, 'callCapability').mock;
  const coreRead = () => calls.calls.filter(call => ['sessions.history', 'sessions.listRecords'].includes(call.arguments[1]));
  const read = (args: Document) => f.tool<{ echoKey: string; source: string; messages: unknown[]; meta?: unknown }>('read_member_context', args);
  f.faults.echoesError = notFound('Archive record missing', { code: 'RECORD_NOT_FOUND', pluginId: echoesId });
  await assert.rejects(read({ recordId: 'record' }), { code: 'NOT_FOUND', message: 'Archive record missing' });
  assert.equal(coreRead().length, 0);
  f.faults.echoesError = notFound('Archive provider unloaded', { capability: 'sessions.archive' });
  assert.deepEqual(await read({ recordId: 'record', beforeId: 'oldest' }), {
    echoKey: 'rec:record', source: 'live', meta, messages: [msg], nodeId: 'local', truncated: true, oldestId: msg.id,
  });
  assert.deepEqual(coreRead().at(-1)?.arguments[2], { ...target, recordId: 'record', beforeId: 'oldest', limit: 20 });
  f.faults.echoesMissing = true;
  calls.resetCalls();
  assert.equal((await read({ memberId: 'worker' })).source, 'live');
  assert.deepEqual(coreRead().map(call => [call.arguments[1], call.arguments[2]]),
    [['sessions.history', { ...target, limit: 20 }]]);
  const historical = await f.context({ viewMode: 'history' });
  assert.deepEqual([historical.source, historical.messages, historical.meta], ['offline', [msg], meta]);
  for (const recordId of ['foreign', 'unspecified']) {
    await assert.rejects(read({ recordId }), { code: 'NOT_FOUND', details: { code: 'RECORD_NOT_FOUND', workspaceId: 'team', recordId } });
  }
  f.faults.missingRecord = 'previous';
  const search = (query: string, limit?: number) => f.tool<{
    hits: { recordId: string; matchField: string }[]; warnings: { code: string }[]; degraded: boolean; searchMode: string;
  }>('search_member_context', { query, ...(limit ? { limit } : {}) }, 'worker');
  const result = await search('pErSISTED');
  assert.deepEqual([result.degraded, result.searchMode, result.hits.map(hit => hit.recordId), result.warnings.map(warning => warning.code)],
    [true, 'fallback-scan', ['record'], ['ECHOES_UNAVAILABLE', 'NOT_FOUND']]);
  assert.deepEqual(coreRead().filter(call => call.arguments[1] === 'sessions.listRecords').at(-1)?.arguments[2],
    { workspaceId: 'team', includeNative: false, limit: 200 });
  calls.resetCalls();
  assert.equal((await search('third PARTY', 1)).hits[0]?.matchField, 'tag');
  assert.deepEqual(coreRead().map(call => call.arguments[1]), ['sessions.listRecords']);
  assert.equal(await readFile(tagsFile, 'utf8'), tags);
});

test('owner UI member commands enforce state and surface late refusals', async t => {
  const f = await fixture(t), emit = t.mock.method(f.host, 'emitEvent'), before = (await f.snapshot()).events;
  await assert.rejects(f.rpc('members.interrupt', target), { code: 'NOT_SUPPORTED' });
  f.faults.interrupt = true;
  f.states.set('worker', 'idle');
  assert.deepEqual(await f.rpc('members.interrupt', target), { memberId: 'worker', interrupted: false, state: 'idle' });
  const args = { ...target, action: 'reload-mcp' };
  await assert.rejects(f.rpc('members.recover', args, f.caller('worker')), { code: 'FORBIDDEN' });
  assert.deepEqual(await f.rpc('members.recover', args), reload);

  f.faults.directSend = async () => ({ accepted: false, error: 'Immediate refusal' });
  await assert.rejects(f.rpc('members.directSend', { ...target, text: 'Immediate' }), {
    code: 'FAILED_PRECONDITION', message: /成员未能接收/,
  });
  const refusal = deferred<{ accepted: boolean; error: string }>();
  const send = f.faults.directSend = t.mock.fn((_params?: Document) => refusal.promise);
  const { messageId } = await f.rpc<{ messageId: string }>('members.directSend', { ...target, text: 'Hello' });
  assert.equal(messageId, send.mock.calls[0].arguments[0]?.messageId);
  refusal.resolve({ accepted: false, error: 'Late refusal' });
  const { directFailures, state, capabilities } = await f.context(), failure = directFailures?.[0];
  assert.ok(failure);
  assert.deepEqual([state, capabilities.interrupt, failure.messageId, failure.outcome], ['idle', true, messageId, 'not-sent']);
  assert.match(failure.error, /成员未能接收/);
  assert.deepEqual(emit.mock.calls.find(c => c.arguments[0] === `${PLUGIN_ID}.direct.failed`)?.arguments,
    [`${PLUGIN_ID}.direct.failed`, { ...target, ...failure }]);
  assert.deepEqual([(await f.context({ recordId: 'previous' })).directFailures, (await f.snapshot()).events], [undefined, before]);
});

test('an incomplete direct reply keeps its failure outcome unless the runtime reports an interruption', async t => {
  const f = await fixture(t), emit = t.mock.method(f.host, 'emitEvent');
  f.states.set('worker', 'idle');
  for (const error of [undefined, 'Stream failed.']) {
    const turn = deferred<HarnessTurnResult>();
    f.faults.directSend = () => turn.promise;
    const { messageId } = await f.rpc<{ messageId: string }>('members.directSend', { ...target, text: 'Run once' });
    turn.resolve({ messageId, nativeSessionId: 'worker', accepted: true, complete: false, text: 'Partial reply', error });
    const failure = (await f.context()).directFailures?.find(row => row.messageId === messageId);
    assert.ok(failure);
    assert.equal(failure.outcome, 'follow-up-failed');
    assert.match(failure.error, /回复意外中断.*查看对应会话/);
    assert.deepEqual(emit.mock.calls.filter(c => c.arguments[0] === `${PLUGIN_ID}.direct.failed`).at(-1)?.arguments,
      [`${PLUGIN_ID}.direct.failed`, { ...target, ...failure }]);
  }
  const before = emit.mock.calls.filter(c => c.arguments[0] === `${PLUGIN_ID}.direct.failed`).length;
  const turn = deferred<HarnessTurnResult>();
  f.faults.directSend = () => turn.promise;
  const { messageId } = await f.rpc<{ messageId: string }>('members.directSend', { ...target, text: 'Interrupt once' });
  turn.resolve({ messageId, nativeSessionId: 'worker', accepted: true, complete: false, text: 'Partial reply', error: 'Turn interrupted.' });
  const failure = (await f.context()).directFailures?.find(row => row.messageId === messageId);
  assert.equal(failure, undefined);
  assert.equal(emit.mock.calls.filter(c => c.arguments[0] === `${PLUGIN_ID}.direct.failed`).length, before);
});

test('late direct errors distinguish ambiguous delivery from a confirmed not-sent result', async t => {
  const f = await fixture(t), emit = t.mock.method(f.host, 'emitEvent');
  f.states.set('worker', 'idle');
  for (const [error, outcome, reason] of [
    [timeoutError('Private transport error'), 'unverified', /确认没收到再重发/],
    [unavailable('Private transport error', { code: 'NOT_SENT' }), 'not-sent', /暂未接收请求/],
  ] as const) {
    const turn = deferred();
    f.faults.directSend = async () => { await turn.promise; throw error; };
    const { messageId } = await f.rpc<{ messageId: string }>('members.directSend', { ...target, text: 'Run once' });
    turn.resolve();
    const failure = (await f.context()).directFailures?.find(row => row.messageId === messageId);
    assert.ok(failure);
    assert.equal(failure.outcome, outcome);
    assert.match(failure.error, reason);
    assert.deepEqual(emit.mock.calls.filter(c => c.arguments[0] === `${PLUGIN_ID}.direct.failed`).at(-1)?.arguments,
      [`${PLUGIN_ID}.direct.failed`, { ...target, ...failure }]);
  }
});

test('non-steer private messages survive plugin reload and are dispatched once in order', async t => {
  const f = await fixture(t), release = deferred(), releaseSecond = deferred();
  f.faults.steer = false;
  f.states.set('worker', 'idle');
  const sent: Document[] = [];
  let previousTurnStillSettling = true;
  f.faults.directSend = async (params = {}) => {
    if (params.text === 'B' && previousTurnStillSettling) {
      previousTurnStillSettling = false;
      throw conflict('The runtime has not released A yet.');
    }
    sent.push(params);
    if (params.text === 'A') {
      f.states.set('worker', 'running');
      await release.promise;
    } else if (params.text === 'B') {
      f.states.set('worker', 'running');
      await releaseSecond.promise;
    }
    return { messageId: params.messageId, nativeSessionId: 'worker', accepted: true, complete: true };
  };
  t.after(() => release.resolve());
  t.after(() => releaseSecond.resolve());
  const before = (await f.snapshot()).events;
  const send = (text: string) => f.rpc<{ sent: boolean; mode: string; sessionId: string; messageId: string }>('members.directSend', { ...target, text });
  const first = await send('A'), second = await send('B'), third = await send('C');
  assert.equal(first.mode, 'send');
  assert.deepEqual([second.mode, third.mode, second.sessionId, second.sent], ['queued', 'queued', 'worker', true]);
  assert.deepEqual(sent.map(row => row.text), ['A']);
  const pending = (await f.context()).queuedMessages;
  assert.deepEqual(pending?.map(row => [row.messageId, row.text]), [[second.messageId, 'B'], [third.messageId, 'C']]);
  await f.reloadPlugin();
  assert.deepEqual((await f.context()).queuedMessages, pending);
  f.states.set('worker', 'idle');
  release.resolve();
  const terminal = { type: 'turn-completed', result: { messageId: first.messageId, nativeSessionId: 'worker', accepted: true, complete: true } } as const;
  f.emit(terminal);
  f.emit(terminal);
  await until(() => sent.length === 2);
  await f.reloadPlugin();
  assert.deepEqual((await f.context()).queuedMessages, pending);
  f.states.set('worker', 'idle');
  releaseSecond.resolve();
  f.emit({ ...terminal, result: { ...terminal.result, messageId: second.messageId } });
  await until(async () => sent.length === 3 && !(await f.context()).queuedMessages);
  assert.deepEqual(sent.map(row => row.messageId), [first.messageId, second.messageId, third.messageId]);
  assert.equal((await f.context()).directFailures, undefined);
  assert.deepEqual((await f.snapshot()).events, before);
});

test('direct steering preserves accepted and uncertain outcomes, and stopping cancels waiting private messages', async t => {
  const f = await fixture(t);
  const send = (text: string) => f.rpc<{ mode: string; messageId: string }>('members.directSend', { ...target, text });
  const transport = f.faults.directSend = t.mock.fn(async () => ({ accepted: true, complete: true }));
  f.faults.steerReply = { accepted: true, mode: 'native' };
  assert.equal((await send('Live steer')).mode, 'steer');
  f.faults.steerReply = { accepted: false, outcome: 'unverified', reason: HARNESS_STEER_REASONS.BRIDGE_UNCONFIRMED };
  await assert.rejects(send('Uncertain steer'), { details: { code: HARNESS_STEER_REASONS.BRIDGE_UNCONFIRMED } });
  assert.equal((await f.context()).queuedMessages, undefined);
  f.faults.steer = false;
  const queued = await send('Wait for idle');
  assert.equal(queued.mode, 'queued');
  await f.rpc('members.stop', target);
  const detail = await f.context();
  assert.equal(detail.queuedMessages, undefined);
  assert.ok(detail.directFailures?.some(receipt => receipt.messageId === queued.messageId && receipt.outcome === 'not-sent'));
  assert.equal(transport.mock.callCount(), 0);
});

function takeoverFixture(options: Partial<TuiTakeoverDependencies> = {}) {
  const calls: string[] = [];
  const tui: TuiTakeover = new TuiTakeover({
    settleMs: 0, isRunning: () => false, interruptAndWait: async () => { calls.push('interrupt'); },
    stopHeadless: async () => { calls.push('stop'); },
    prepare: async (_key, live) => {
      calls.push('prepare');
      return { launch: { kind: 'tui' }, mode: live ? 'attach' : 'resume', cleanup: async () => { calls.push('release'); } };
    },
    openTerminal: async () => { calls.push('open'); return { terminalId: 'pty' }; },
    closeTerminal: async () => { calls.push('close'); },
    resumeHeadless: async (_key, mode) => { calls.push('resume:' + mode); },
    drainQueue: () => { assert.equal(tui.getState('member'), 'headless'); calls.push('drain'); },
    ...options,
  });
  return { tui, calls };
}

test('running turn protection, entering lock, interrupt and natural exit', async () => {
  const turn = deferred(), { tui, calls } = takeoverFixture({ isRunning: () => true, interruptAndWait: () => turn.promise });
  await assert.rejects(tui.enterTui('member'), { code: 'FAILED_PRECONDITION', details: { code: 'MEMBER_TURN_RUNNING' } });
  assert.equal(tui.getState('member'), 'headless');
  calls.length = 0;
  const entered = tui.enterTui('member', { interruptIfRunning: true });
  assert.deepEqual([tui.getState('member'), tui.isInTui('member')], ['entering-tui', true]);
  await assert.rejects(tui.enterTui('member'), { code: 'BUSY' }); assert.deepEqual(calls, []);
  turn.resolve();
  const active = await entered; assert.deepEqual([active.mode, active.state, tui.listActive()], ['resume', 'tui', [active]]);
  const exited = tui.onTerminalExit('pty'); assert.deepEqual([tui.getState('member'), tui.isInTui('member')], ['exiting-tui', true]);
  await Promise.all([exited, tui.onTerminalExit('pty')]);
  assert.deepEqual([calls, tui.listActive()], [['stop', 'prepare', 'open', 'release', 'resume:resume', 'drain'], []]);
});

test('OpenCode attaches without stopping serve and member stop closes without resuming', async () => {
  const { tui, calls } = takeoverFixture({ canAttach: () => true }); assert.equal((await tui.enterTui('member')).mode, 'attach');
  await tui.exitTui('member'); assert.deepEqual(calls, ['prepare', 'open', 'close', 'release', 'resume:attach', 'drain']);
  calls.length = 0;
  await tui.enterTui('member'); await tui.onMemberStop('member');
  await tui.onTerminalExit('pty'); assert.deepEqual(calls, ['prepare', 'open', 'close', 'release', 'drain']);
});

test('an adapter with launch-only TUI can take over only an attachable live session', async () => {
  const remote = remoteTui(fixtureHost((method, params, capability) => {
    assert.equal(capability, 'hikoo.core');
    assert.equal(method, 'sessions.canAttachTui');
    return { attachable: params.sessionId === 'live' };
  }));
  const caps = { openTui: true, tuiResume: false };
  assert.equal(await remote.requireTakeover(caps, 'live', 'Unsupported.'), true);
  await assert.rejects(remote.requireTakeover(caps, 'stale', 'Unsupported.'), { code: 'NOT_SUPPORTED' });
  await assert.rejects(remote.requireTakeover({ openTui: false }, 'live', 'Unsupported.'), { code: 'NOT_SUPPORTED' });
});
test('a close failure holds takeover until terminal exit; other failures release and unlock', async () => {
  for (const fault of ['openTerminal', 'closeTerminal', 'resumeHeadless'] as const) {
    const { tui, calls } = takeoverFixture({ [fault]: async () => { throw new Error(fault); } }), fail = tui.enterTui('member');
    if (fault !== 'openTerminal') await fail;
    const transition = fault === 'openTerminal' ? fail : tui.exitTui('member'); await assert.rejects(transition, new RegExp(fault));
    if (fault === 'closeTerminal') {
      assert.deepEqual([tui.isInTui('member'), tui.status('member')?.terminalId, calls],
        [true, 'pty', ['stop', 'prepare', 'open']]);
      await tui.onTerminalExit('pty');
    }
    assert.deepEqual([tui.isInTui('member'), calls.filter(e => e === 'release').length, calls.at(-1), calls.includes('resume:resume')],
      [false, 1, 'drain', fault !== 'resumeHeadless']);
  }
});
test('member stop during PTY open suppresses resume and closes the late terminal', async () => {
  const opening = deferred<{ terminalId: string }>(), ready = deferred();
  const { tui, calls } = takeoverFixture({ openTerminal: () => { ready.resolve(); return opening.promise; } }), entered = tui.enterTui('member');
  await ready.promise;
  const stopped = tui.onMemberStop('member');
  opening.resolve({ terminalId: 'pty' });
  await assert.rejects(entered, { code: 'BUSY' });
  await stopped; assert.deepEqual(calls, ['stop', 'prepare', 'close', 'release', 'drain']);
});
test('terminal exit reported before the open reply still releases and hands back', async () => {
  const { tui, calls }: ReturnType<typeof takeoverFixture> = takeoverFixture({
    openTerminal: async () => { await tui.onTerminalExit('pty', 'member'); return { terminalId: 'pty' }; },
  });
  await assert.rejects(tui.enterTui('member'), { code: 'FAILED_PRECONDITION' });
  assert.deepEqual(calls, ['stop', 'prepare', 'release', 'resume:resume', 'drain']);
});
