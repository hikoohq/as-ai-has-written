import { strict as assert } from 'node:assert';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { busy, failedPrecondition, isVortexError, notFound, timeoutError, type ChatImageAttachment, type CoreIdentityRef,
  type HarnessNativeCommand, type HarnessTurnResult, type BuiltinMcpListResult, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, readWorkspaceFile, relayThreadPaths, worktreePath, writeWorkspaceFile, type Document } from '@hikoo-core/ai-scroll-spec';
import { runSafeGit } from '@hikoo-core/ai-tide-core';
import { PLUGIN_ID, type AskUserPendingItem, type RelaySubagentRun, type RelayThreadDetailResponse, type RelayThreadMeta, type RelayThreadSummary } from './contract.js';
import { GatewayQuota } from './quota.js';
import { RelayStore, type RelayThreadState } from './relay-store.js';
import { RelayService } from './relay-runner.js';
import type { RelayEvent, RelayEventInput } from './relay-types.js';
import { INTERACTIVE_ASK_USER_RULE, NO_BLOCKING_QUESTION_TOOL_RULE, NO_BLOCKING_SCHEDULE_RULE, USER_QUEUE_CANCELLED } from './rules.js';
import { deferred, fixtureContext, fixtureHost, fixtureMcp, fixturePlugin, harnessEvents, pngUpload, secretaryFixture, stamp, until } from '../testing/groups.js';

async function completionFixture(t: TestContext) {
  const { rpc, workspace, reload } = await secretaryFixture(t);
  const workspaceId = 'relay-ws', identityRef = { identity: 'worker' }, displayName = 'Worker';
  const root = await realpath(await workspace(workspaceId, { grouped: false }));
  const createThread = () => rpc<RelayThreadMeta>('relay.create', { workspaceId, identityRef });
  const { id: threadId } = await createThread();
  const scope = { root, workspaceId, threadId }, disk = new RelayStore();
  const paths = relayThreadPaths(root, threadId);
  const append = (event: RelayEventInput) => disk.withThread(scope, async () => disk.append(await disk.load(scope), event));
  const catalog = () => rpc<{ groups: Document[]; relayThreads: RelayThreadSummary[] }>('groups.list');
  const summary = async () => {
    const { relayThreads } = await catalog();
    const thread = relayThreads.find(row => row.id === threadId);
    assert.ok(thread);
    return thread;
  };
  const assistant = { type: 'assistant', identityRef, displayName, text: 'A reply', syncMode: 'full' } as const;
  const subagent = { subagentId: 'child', identityRef, displayName, mode: 'readonly', role: 'Reader' } as const;
  return { append, catalog, createThread, summary, reload, paths, identityRef, assistant, subagent };
}

test('relay catalog advances on assistant, error and completed or failed subagent events', async t => {
  const f = await completionFixture(t);
  const events: RelayEventInput[] = [
    f.assistant, { type: 'error', message: 'A failed relay turn' },
    { ...f.subagent, type: 'subagent-done', status: 'completed' },
    { ...f.subagent, type: 'subagent-done', status: 'failed' },
  ];
  for (const event of events) {
    const row = await f.append(event), summary = await f.summary();
    assert.deepEqual([summary.lastCompletedSeq, summary.lastCompletedAt], [row.seq, row.ts]);
  }
  const meta = JSON.parse(await readFile(f.paths.meta, 'utf8')) as RelayThreadMeta;
  const summary = await f.summary();
  assert.deepEqual([meta.lastCompletedSeq, meta.lastCompletedAt], [summary.lastCompletedSeq, summary.lastCompletedAt]);
});

test('relay summaries load up to four locked threads at a time with metadata repair enabled', async t => {
  const f = await completionFixture(t);
  for (let i = 1; i < 8; i++) await f.createThread();
  const load = RelayStore.prototype.load;
  let active = 0, peak = 0, reads = 0;
  t.mock.method(RelayStore.prototype, 'load', async function (this: RelayStore, scope: Parameters<typeof load>[0], options?: Parameters<typeof load>[1]) {
    if (!options?.repairMeta) return load.call(this, scope, options);
    reads++;
    peak = Math.max(peak, ++active);
    try { await delay(5); return await load.call(this, scope, options); }
    finally { active--; }
  });
  const { relayThreads } = await f.catalog();
  assert.equal(reads, 8);
  t.diagnostic(`relay metadata read peak for 8 threads: ${peak}`);
  assert.equal(peak, 4);
  assert.equal(new Set(relayThreads.map(row => row.id)).size, 8);
  assert.deepEqual(relayThreads, [...relayThreads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)));
});

test('relay catalog omits uncompleted cursors and ignores handoff, starts and stopped subagents', async t => {
  const f = await completionFixture(t);
  await f.append({ type: 'user', text: 'A question' });
  const before = await f.summary();
  assert.equal(Object.hasOwn(before, 'lastCompletedSeq'), false);
  assert.equal(Object.hasOwn(before, 'lastCompletedAt'), false);

  const reply = await f.append(f.assistant);
  const events: RelayEventInput[] = [
    { type: 'user', text: 'Another question' },
    { type: 'handoff', toIdentityRef: f.identityRef },
    { ...f.subagent, type: 'subagent-start', status: 'running' },
    { ...f.subagent, type: 'subagent-done', status: 'stopped' },
  ];
  for (const event of events) await f.append(event);
  const after = await f.summary();
  assert.deepEqual([after.lastCompletedSeq, after.lastCompletedAt], [reply.seq, reply.ts]);
});

test('relay catalog recovers an older thread cursor when the metadata write fails', async t => {
  const f = await completionFixture(t);
  const otherThread = await f.createThread();
  const reply = await f.append(f.assistant);
  await f.append({ type: 'user', text: 'Another question' });
  const meta = JSON.parse(await readFile(f.paths.meta, 'utf8')) as RelayThreadMeta;
  delete meta.lastCompletedSeq;
  delete meta.lastCompletedAt;
  await writeFile(f.paths.meta, JSON.stringify(meta));
  const saveMeta = RelayStore.prototype.saveMeta;
  const write = t.mock.method(RelayStore.prototype, 'saveMeta', async function(this: RelayStore, state: RelayThreadState) {
    if (state.meta.id === meta.id) throw Object.assign(new Error('Fixture metadata directory is read-only.'), { code: 'EACCES' });
    return saveMeta.call(this, state);
  });
  await f.reload();
  const { groups, relayThreads } = await f.catalog();
  const restored = relayThreads.find(thread => thread.id === meta.id);
  assert.ok(restored);
  assert.ok(relayThreads.some(thread => thread.id === otherThread.id));
  assert.deepEqual([restored.lastCompletedSeq, restored.lastCompletedAt], [reply.seq, reply.ts]);
  assert.equal((JSON.parse(await readFile(f.paths.meta, 'utf8')) as RelayThreadMeta).lastCompletedSeq, undefined);
  const group = groups.find(row => row.workspaceId === 'main');
  assert.ok(group);
  assert.equal(Object.hasOwn(group, 'lastCompletedSeq'), false);
  assert.equal(Object.hasOwn(group, 'lastCompletedAt'), false);

  write.mock.restore();
  await f.catalog();
  const saved = JSON.parse(await readFile(f.paths.meta, 'utf8')) as RelayThreadMeta;
  assert.deepEqual([saved.lastCompletedSeq, saved.lastCompletedAt], [reply.seq, reply.ts]);
});

const a = { identity: 'first' }, b = { harness: 'second' }, c = { identity: 'third' };
const firstPrompt = 'First identity instructions.', secondPrompt = 'Second identity instructions.';
const presetModel = 'first/preset';
const longContext = (label: string) => label + '\n' + 'x'.repeat(5_000);
const isSummary = (p: Document) => String(p.text).startsWith('[Hikoo 接力交接]');
const relayCaller = (recordId: string): RpcCallContext => ({ callerKind: 'member', callerId: 'member:' + recordId,
  member: { scope: 'relay', ownerPluginId: PLUGIN_ID, hostMcpName: 'hikoo-relay', workspaceId: '', memberId: '', recordId } });
const questions = { questions: [{ question: 'Choose a route', options: [{ label: 'A' }, { label: 'B' }] }] };
const legacyRun = (id: string, extra: Partial<RelaySubagentRun> = {}) => ({
  id, identityRef: b, role: 'Review', displayName: 'Second', task: 'Review changes', mode: 'readonly',
  status: 'completed', createdAt: stamp, updatedAt: stamp, ...extra,
} as const);

async function relayFixture(t: TestContext, libraryInstalled = true) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'relay-'))), root = join(home, 'workspace'), workspaceId = 'project';
  const { onEvent, emit } = harnessEvents(), live = new Set<string>(), calls: Array<{ method: string; p: Document }> = [];
  let next = 0, tuiWrote = false;
  let override: ((method: string, p: Document) => unknown) | undefined;
  const changes: unknown[] = [];
  const host = fixtureHost((method, p, capability, pluginId) => {
    calls.push({ method, p });
    if (capability === 'workspaces') assert.equal(pluginId, 'hikoo.library-of-ai');
    const response = override?.(method, p);
    if (response !== undefined) return response;
    if (method === 'identities.list') return { identities: [
      { ref: a, name: 'First', harnessId: 'first', targetId: 'first-cli', model: presetModel,
        ...(p.includeSystemPrompt === true && { systemPrompt: '  ' + firstPrompt + '\n' }) },
      { ref: b, name: 'Second', targetId: 'second-cli', ...(p.includeSystemPrompt === true && { systemPrompt: secondPrompt }) },
      { ref: c, name: 'Third', targetId: 'third-cli' },
    ], issues: [] };
    if (method === 'harness.listAdapters') return ['first-cli', 'second-cli', 'third-cli'].map(targetId => ({ targetId,
      capabilities: { openTui: true, tuiResume: true, contextWindowOverride: true, nativeCommands: [{ name: 'compact', dispatch: 'rpc' }] } }));
    if (method === 'sessions.open' || method === 'sessions.resume') {
      const id = 'session-' + ++next, recordId = String(p.recordId ?? 'record-' + next);
      live.add(id);
      return { id, recordId, nativeSessionId: 'native', targetId: p.harness ? 'second-cli' : p.identity === c.identity ? 'third-cli' : 'first-cli' };
    }
    if (method === 'harness.send') return { messageId: p.messageId, nativeSessionId: 'native', text: isSummary(p) ? 'Model summary' : 'reply',
      accepted: true, complete: true };
    if (method === 'harness.status') return { state: 'idle', nativeSessionId: 'native' };
    if (method === 'harness.command') return { accepted: true, complete: true, text: 'compacted', metrics: { contextPercent: 12 } };
    if (method === 'harness.closeSession') return live.delete(String(p.sessionId));
    if (method === 'sessions.canAttachTui') return { attachable: false };
    if (method === 'sessions.openTui') return { session: { terminalId: 'relay-pty' }, mode: 'resume', nativeSessionId: 'native' };
    if (method === 'sessions.history') return { messages: tuiWrote
      ? [{ id: 'pty-output', role: 'assistant', parts: [{ type: 'text', text: 'Native output' }] }] : [] };
    if (method === 'terminal.kill') { tuiWrote = true; return { killed: true }; }
    if (method === 'worktrees.remove') {
      assert.equal(p.force, undefined);
      if (!libraryInstalled) throw notFound('Missing plugin.', { pluginId: 'hikoo.library-of-ai' });
      return rm(worktreePath(root, String(p.memberId), String(p.repoId)), { recursive: true }).then(() => ({ removed: true }));
    }
    return [];
  }, { onEvent, emitEvent: (topic, payload) => {
    if (topic === `${PLUGIN_ID}.askUser.changed`) changes.push(payload);
  }, listCapabilityProviders: name => libraryInstalled && name === 'workspaces' ? [{ pluginId: 'hikoo.library-of-ai', capability: { name, version: 1 } }] : [] });
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Fixture', rootPath: root, repos: [{ id: 'app', path: root }] });
  const { rpc, reload, dispose } = await fixturePlugin(t, fixtureContext(home, host));
  const meta = await rpc<RelayThreadMeta>('relay.create', { workspaceId, identityRef: a }), key = { workspaceId, threadId: meta.id };
  const scope = { ...key, root }, paths = relayThreadPaths(root, meta.id), disk = new RelayStore();
  const get = () => rpc<RelayThreadDetailResponse>('relay.get', key);
  const called = (method: string) => calls.filter(call => call.method === method).map(call => call.p);
  const send = (text: string, identityRef = a as CoreIdentityRef, attachments?: ChatImageAttachment[]) =>
    rpc<{ accepted: boolean; turnId: string; queued?: true; userEvent?: RelayEvent }>('relay.send', { ...key, text, identityRef, attachments });
  const idle = async () => {
    await until(async () => (await get()).meta.status === 'idle');
    return get();
  };
  const turn = async (...args: Parameters<typeof send>) => {
    await send(...args);
    const event = (await idle()).events.at(-1);
    if (event?.type !== 'assistant') assert.fail('Missing assistant event: ' + JSON.stringify(event));
    return event;
  };
  const append = (event: RelayEventInput) => disk.withThread(scope, async () => disk.append(await disk.load(scope), event));
  return { rpc, get, idle, root, key, paths, disk, scope, reload, dispose, live, emit, called, send, turn, append, changes,
    intercept: (handler?: typeof override) => { override = handler; },
    sent: () => String(called('harness.send').filter(p => !isSummary(p)).at(-1)?.text),
  };
}

test('relay detail reads independent session metadata concurrently and tolerates unavailable adapters', async t => {
  const f = await relayFixture(t);
  await f.turn('hello');
  const identity = deferred<Document>();
  let statusRequested = false, adaptersRequested = false, requestedPrompts: unknown;
  f.intercept((method, input) => {
    if (method === 'identities.list') {
      requestedPrompts = input.includeSystemPrompt;
      return identity.promise;
    }
    if (method === 'harness.status') statusRequested = true;
    if (method === 'harness.listAdapters') {
      adaptersRequested = true;
      throw new Error('Adapter service offline');
    }
  });
  const pending = f.get();
  try {
    await until(() => statusRequested && adaptersRequested);
  } finally {
    identity.resolve({ identities: [{ ref: a, name: 'First', targetId: 'first-cli' }], issues: [] });
  }
  const detail = await pending;
  assert.notEqual(requestedPrompts, true);
  assert.equal(detail.nativeCommands, undefined);
  assert.ok(detail.events.some(event => event.type === 'user' && event.text === 'hello'));
  assert.ok(detail.events.some(event => event.type === 'assistant' && event.text === 'reply'));
});

test('relay opens native sessions, reuses warm identities and rebuilds when resume is unavailable', async t => {
  const f = await relayFixture(t);
  f.intercept(method => {
    if (method === 'harness.listAdapters') return [{ targetId: 'second-cli', capabilities: { dispatchOnly: true } }];
  });
  const denied = { code: 'NOT_SUPPORTED', details: { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId: 'second-cli' } };
  await assert.rejects(f.rpc('relay.create', { workspaceId: f.key.workspaceId, identityRef: b }), denied);
  await assert.rejects(f.rpc('relay.updatePolicy', { ...f.key, currentIdentityRef: b }), denied);
  await assert.rejects(f.send('dispatch only', b), denied);
  f.intercept();
  const image = await f.rpc<ChatImageAttachment>('attachments.upload', { scope: 'relay', ...f.key, ...pngUpload });
  await assert.rejects(f.send('/compact'), { details: { code: 'COMMAND_RELAY_REUSE_REQUIRED' } });
  assert.equal((await f.turn('', a, [image])).syncMode, 'full');
  const firstUser = (await f.get()).events[0];
  assert.ok(firstUser.type === 'user' && firstUser.xAttachmentOnly && firstUser.attachments?.[0].id === image.id);
  await assert.rejects(f.send('/compact', a, [image]), { details: { code: 'COMMAND_HAS_ATTACHMENTS' } });
  const first = (await f.get()).meta.participantSessions['identity:first'];
  assert.equal((await f.turn('continue')).syncMode, 'reuse');
  assert.equal(f.sent(), 'continue');
  assert.equal((await f.turn('switch', b)).syncMode, 'full');
  const firstOpen = f.called('sessions.open')[0];
  assert.deepEqual(firstOpen.hostMcp, [{ name: 'hikoo-relay' }]);
  assert.equal((firstOpen.extra as Document).systemPrompt, firstPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE);
  assert.equal((f.called('sessions.open')[1].extra as Document).systemPrompt, secondPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE);
  const builtin = await f.rpc<BuiltinMcpListResult>('hostMcp.builtin.list');
  assert.deepEqual(new Set(builtin.items.map(({ name, scope }) => `${name}:${scope}`)),
    new Set(['hikoo-group-chat:member', 'hikoo-secretary:secretary', 'hikoo-relay:relay']));
  assert.deepEqual(builtin.items.find(item => item.scope === 'relay')?.tools.map(tool => tool.name), ['ask_user']);
  assert.equal(builtin.items.find(item => item.scope === 'member')?.tools.some(tool => tool.name === 'ask_user'), false);
  for (const method of ['relay.subagent.stop', 'relay.subagent.transcript', 'relay.subagent.cleanupWorktree'])
    await assert.rejects(f.rpc(method, { ...f.key, subagentId: 'old' }), TypeError);
  const back = await f.turn('back');
  assert.deepEqual([back.syncMode, back.syncedDeltaCount], ['delta', 2]);
  assert.match(f.sent(), /switch/);
  assert.doesNotMatch(f.sent(), /continue|attachments/);
  assert.equal(f.called('sessions.resume').at(-1)?.recordId, first.recordId);
  const previousLive = [...f.live];
  for (const openTui of [false, true]) {
    f.intercept(method => {
      if (method === 'harness.listAdapters') return [{ targetId: 'first-cli', capabilities: { openTui, tuiResume: false } }];
    });
    await assert.rejects(f.rpc('relay.enterTui', f.key), { code: 'NOT_SUPPORTED' });
    assert.deepEqual([...f.live], previousLive);
  }
  f.intercept();
  assert.deepEqual(await f.rpc('relay.enterTui', f.key), { terminalId: 'relay-pty', mode: 'resume' });
  await f.rpc('relay.exitTui', f.key);
  assert.deepEqual((await f.get()).tuiHistory?.messages.map(message => message.id), ['pty-output']);
  for (const code of ['RECORD_NOT_FOUND', 'SESSION_ROUTE_CHANGED', 'LOCATION_REMOVED', 'NATIVE_MODE_CHANGED', 'NOT_SUPPORTED', 'NOT_FOUND', 'BUSY']) {
    f.intercept();
    await f.turn('switch again', b);
    f.intercept(method => {
      if (method !== 'sessions.resume') return;
      if (code === 'BUSY') throw busy('Busy.');
      throw code === 'NOT_FOUND' ? notFound('Missing.') : failedPrecondition('Resume rejected.', { code });
    });
    assert.equal((await f.turn('resume failed')).syncMode, 'fallback-full');
  }
  await f.dispose();
  assert.equal(f.live.size, 0);
});

test('relay persists the live anchor when the ledger advances before completion', async t => {
  const f = await relayFixture(t), started = deferred<Document>(), finish = deferred<Document>();
  t.after(() => finish.resolve({ accepted: true, complete: true, text: 'Answer' }));
  f.intercept((method, params) => {
    if (method === 'harness.send') { started.resolve(params); return finish.promise; }
  });
  const receipt = await f.send('Trigger');
  const { sessionId, messageId } = await started.promise;
  assert.ok(typeof sessionId === 'string' && typeof messageId === 'string');
  f.emit(sessionId, { type: 'turn-started', messageId });
  f.emit(sessionId, { type: 'text-delta', messageId, delta: 'Streaming' });
  const later = await f.append({ type: 'error', message: 'Later relay event' });
  const { events, liveTurn } = await f.get();
  const trigger = events.find(row => row.type === 'user' && row.messageId === messageId)!;
  assert.deepEqual(receipt.userEvent, trigger);
  assert.ok(later.seq > trigger.seq);
  assert.deepEqual([liveTurn?.anchorSeq, liveTurn?.anchorMessageId, liveTurn?.parts[0]],
    [trigger.seq, messageId, { type: 'text', text: 'Streaming' }]);
  finish.resolve({ accepted: true, complete: true, text: 'Answer' });
  const { events: completed, meta } = await f.idle();
  const answer = completed.at(-1);
  assert.ok(answer?.type === 'assistant');
  assert.equal(answer.anchorSeq, liveTurn?.anchorSeq);
  assert.ok(answer.seq > later.seq);
  assert.equal(meta.participantSessions['identity:first'].lastSyncedSeq, answer.seq);
  await f.reload();
  assert.deepEqual((await f.get()).events.at(-1), answer);
});

test('relay queues two interjections while a turn streams and synchronizes each identity in order', async t => {
  const f = await relayFixture(t), started = deferred<Document>(), finish = deferred<Document>();
  const askA = 'Initial request only', askB = 'Queued second instruction', askC = 'Queued third instruction';
  const answerA = 'First finished reply', answerB = 'Second finished reply', answerC = 'Third finished reply';
  t.after(() => finish.resolve({ accepted: true, complete: true, text: answerA }));
  f.intercept((method, input) => {
    if (method !== 'harness.send') return;
    if (input.text === askA) {
      started.resolve(input);
      return finish.promise;
    }
    return { accepted: true, complete: true, nativeSessionId: 'native', text: String(input.text).endsWith(askB) ? answerB : answerC };
  });
  const first = await f.send(askA);
  const { sessionId, messageId } = await started.promise;
  assert.ok(typeof sessionId === 'string' && typeof messageId === 'string');
  f.emit(sessionId, { type: 'turn-started', messageId });
  f.emit(sessionId, { type: 'text-delta', messageId, delta: 'Streaming A' });
  const second = await f.send(askB, b);
  const third = await f.send(askC);
  assert.ok(second.queued && third.queued);
  await assert.rejects(f.send('/handoff'), { code: 'BUSY' });
  const during = await f.get();
  assert.equal(during.meta.activeTurnId, first.turnId);
  assert.deepEqual(during.meta.currentIdentityRef, a);
  assert.deepEqual(during.events.map(row => row.type === 'user' && row.text), [askA, askB, askC]);
  assert.equal(during.liveTurn?.anchorSeq, during.events[0].seq);
  assert.deepEqual(f.called('harness.send').map(q => q.text), [askA]);
  finish.resolve({ accepted: true, complete: true, nativeSessionId: 'native', text: answerA });

  const detail = await f.idle();
  const turns = f.called('harness.send').map(q => String(q.text));
  assert.equal(turns.length, 3);
  assert.match(turns[1], /First finished reply/u);
  assert.equal(turns[1].split(askB).length, 2);
  assert.equal(turns[1].includes(askC), false);
  assert.match(turns[2], /Queued second instruction[\s\S]*Second finished reply/u);
  assert.equal(turns[2].split(askC).length, 2);
  const users = detail.events.filter(row => row.type === 'user');
  const answers = detail.events.filter(row => row.type === 'assistant');
  assert.deepEqual(answers.map(row => [row.text, row.anchorSeq]), [
    [answerA, users[0].seq], [answerB, users[1].seq], [answerC, users[2].seq],
  ]);
  assert.deepEqual(detail.events.filter(row => row.type === 'handoff').map(row => row.anchorSeq), [users[1].seq, users[2].seq]);
  assert.ok(detail.events.every((row, i) => i === 0 || row.seq > detail.events[i - 1].seq));
  await f.reload();
  assert.deepEqual((await f.get()).events, detail.events);
});

test('relay resumes a waiting interjection from the ledger after reloading', async t => {
  const f = await relayFixture(t), first = deferred<Document>(), started = deferred();
  t.after(() => first.resolve({ accepted: false, complete: true }));
  f.intercept((method, params) => {
    if (method === 'harness.send' && params.text === 'Hold A') {
      started.resolve();
      return first.promise;
    }
  });
  await f.send('Hold A');
  await started.promise;
  assert.ok((await f.send('Pending B')).queued);
  await f.reload();
  const resumed = await f.idle();
  const queued = resumed.events.find(row => row.type === 'user' && row.text === 'Pending B');
  const answer = resumed.events.at(-1);
  assert.ok(queued?.type === 'user' && answer?.type === 'assistant' && answer.anchorSeq === queued.seq);
  assert.equal(f.called('harness.send').filter(call => call.messageId === queued.messageId).length, 1);
});

test('relay promotes the selected queued turn and later syncs the skipped lower sequence', async t => {
  const f = await relayFixture(t), started = deferred(), interrupted = deferred<Document>();
  const seed = 'Opening question', running = 'In progress', older = 'Older queued question', promoted = 'Promoted question';
  t.after(() => interrupted.resolve({ accepted: false, complete: false }));
  f.intercept((method, input) => {
    if (method === 'harness.interrupt') { interrupted.resolve({ accepted: false, complete: false }); return {}; }
    if (method !== 'harness.send') return;
    if (String(input.text).endsWith(running)) { started.resolve(); return interrupted.promise; }
    return { accepted: true, complete: true, text: 'Answer to ' + String(input.text).split('\n').at(-1), nativeSessionId: 'native' };
  });
  await f.turn(seed, c);
  await f.send(running, a);
  await started.promise;
  const one = await f.send(older, b), two = await f.send(promoted, c);
  const discarded = await f.send('Withdraw this prompt', a);
  assert.deepEqual((await f.get()).queuedTurns?.map(row => row.seq), [one.userEvent?.seq, two.userEvent?.seq, discarded.userEvent?.seq]);
  assert.equal((await f.rpc<{ userEvent: RelayEvent }>('relay.cancelQueued', { ...f.key, seq: discarded.userEvent?.seq })).userEvent.seq, discarded.userEvent?.seq);
  await f.rpc('relay.promoteQueued', { ...f.key, seq: two.userEvent?.seq });
  const settled = await f.idle();
  const prompts = f.called('harness.send').map(row => String(row.text));
  assert.ok(prompts[2].endsWith(promoted));
  assert.ok(!prompts[2].includes(older));
  assert.ok(prompts[3].endsWith(older) && prompts[3].includes(promoted));
  assert.ok(settled.meta.participantSessions['identity:third'].unsyncedUserSeqs?.includes(one.userEvent!.seq));
  await f.turn('Verify the handoff', c);
  assert.match(String(f.called('harness.send').at(-1)?.text), /Older queued question/);
  assert.equal((await f.get()).meta.participantSessions['identity:third'].unsyncedUserSeqs, undefined);
});

test('TUI takeover waits for the headless close, preserves the prior native session and drains queued turns', async t => {
  const f = await relayFixture(t);
  await f.turn('establish native session');
  const prior = (await f.get()).meta.participantSessions['identity:first'];
  const closing = deferred<void>(), release = deferred<void>(), late = deferred<object>();
  const order: string[] = [];
  const held = [...f.live][0];
  f.intercept((method, p) => {
    if (method === 'harness.send' && p.text === 'interrupt me') return late.promise;
    if (method === 'harness.closeSession' && p.sessionId === held) {
      closing.resolve();
      return release.promise.then(() => {
        f.live.delete(held);
        order.push('headless closed');
      });
    }
    if (method === 'sessions.openTui') {
      if (f.live.has(held)) throw busy('Native session is still held.');
      order.push('TUI opened');
      assert.equal(p.recordId, prior.recordId);
    }
  });
  const interrupted = await f.send('interrupt me');
  await until(() => f.sent() === 'interrupt me');
  const queued = await f.send('queued while headless was busy');
  assert.equal(queued.queued, true);
  const entering = f.rpc('relay.enterTui', { ...f.key, interruptIfRunning: true });
  void entering.catch(() => undefined);
  try {
    await closing.promise;
    assert.equal((await f.get()).tui?.state, 'entering-tui');
    assert.deepEqual(order, []);
  } finally {
    release.resolve();
    late.resolve({ accepted: true, complete: true, text: 'late interrupted reply' });
  }
  assert.deepEqual(await entering, { terminalId: 'relay-pty', mode: 'resume' });
  assert.deepEqual(order, ['headless closed', 'TUI opened']);
  const inTui = await f.get();
  assert.deepEqual(inTui.meta.participantSessions['identity:first'], { ...prior,
    unsyncedUserSeqs: [interrupted.userEvent!.seq, queued.userEvent!.seq] });
  assert.equal(inTui.events.some(row => row.type === 'assistant' && row.text === 'late interrupted reply'), false);
  await f.rpc('relay.exitTui', f.key);
  await until(() => f.sent().includes('queued while headless was busy'));
  assert.equal((await f.idle()).meta.queuedUserSeqs, undefined);
});

test('idle resume-only TUI launches directly with the relay isolation policy', async t => {
  const f = await relayFixture(t);
  await f.turn('native history');
  await f.rpc('relay.updatePolicy', { ...f.key, workspaceIsolation: true });
  assert.equal(f.live.size, 0);
  const resumeCalls = f.called('sessions.resume').length;
  await f.rpc('relay.enterTui', f.key);
  assert.equal(f.called('sessions.resume').length, resumeCalls);
  const params = f.called('sessions.openTui').at(-1)!;
  assert.deepEqual(params.sandbox, { scope: 'workspace', workspaceId: f.key.workspaceId });
  assert.equal('workspaceIsolation' in params, false);
  await f.rpc('relay.exitTui', f.key);
});

test('relay isolation modes reach the planner through the real TerminalService RPC', async t => {
  const f = await relayFixture(t);
  const { TerminalService } = await import(new URL(
    '../../../vortex-of-ai/packages/ai-throne-runtime/dist/terminal-service.js', import.meta.url).href);
  const planned: Document[] = [];
  const terminalId = 'terminal-service-fixture';
  const pty = {
    supported: true,
    info: () => undefined,
    open: async () => ({ terminalId }),
    kill: async () => undefined,
    disposeAll: async () => undefined,
  };
  const service = new TerminalService({
    pty, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, {
    async plan(params: Document, _caller: RpcCallContext, mode: string) {
      assert.equal(mode, 'resume');
      planned.push(params);
      return { targetId: 'first-cli', recordId: params.recordId, options: { action: 'resume', cwd: f.root, entryPath: process.execPath } };
    },
  }, f.root, () => ({
    targetId: 'first-cli', capabilities: { openTui: true, tuiResume: true },
    prepareTuiLaunch: async () => ({ args: [], env: {}, mode: 'resume' }),
  }), () => false);
  t.after(() => service.dispose());
  const methods = service.methods(), caller = { callerKind: 'plugin', callerId: PLUGIN_ID };
  f.intercept((method, params) => {
    if (method === 'sessions.openTui' || method === 'terminal.kill') return methods[method](params, caller);
  });
  await f.turn('native history');
  const recordId = (await f.get()).meta.participantSessions['identity:first'].recordId;
  for (const workspaceIsolation of [undefined, true, false]) {
    if (workspaceIsolation !== undefined) await f.rpc('relay.updatePolicy', { ...f.key, workspaceIsolation });
    const resumed = f.called('sessions.resume').length;
    assert.deepEqual(await f.rpc('relay.enterTui', f.key), { terminalId, mode: 'resume' });
    assert.equal(f.called('sessions.resume').length, resumed);
    assert.deepEqual(planned.at(-1), { recordId, permissionMode: 'full-access',
      ...(workspaceIsolation === true ? { sandbox: { scope: 'workspace', workspaceId: f.key.workspaceId } } :
        workspaceIsolation === false ? { sandbox: { scope: 'none' } } : {}) });
    await f.rpc('relay.exitTui', f.key);
  }
});

test('relay sidebar archive protects active and queued turns until confirmed and closes an attached TUI', async t => {
  const f = await relayFixture(t);
  const key = 'relay:' + f.key.workspaceId + ':' + f.key.threadId;
  const archive = (stopActive?: boolean) => f.rpc('listPrefs.set', { key, archived: true, stopActive });
  const restore = () => f.rpc('listPrefs.set', { key, archived: false });
  const active = deferred<object>();
  f.intercept((method, p) => method === 'harness.send' && p.text === 'active' ? active.promise : undefined);
  await f.send('active');
  await until(() => f.sent() === 'active');
  const queued = await f.send('will be cancelled');
  await assert.rejects(archive(), { code: 'FAILED_PRECONDITION', details: { code: 'RELAY_ACTIVE' } });
  const closing = deferred<void>(), release = deferred<void>();
  f.intercept((method, p) => {
    if (method === 'harness.closeSession') {
      closing.resolve();
      return release.promise.then(() => f.live.delete(String(p.sessionId)));
    }
  });
  const saving = archive(true);
  try {
    await closing.promise;
    await assert.rejects(f.send('during archive'), { code: 'FAILED_PRECONDITION' });
  } finally {
    release.resolve();
    active.resolve({ accepted: true, complete: true, text: 'late reply' });
  }
  await saving;
  const stopped = await f.get();
  assert.equal(stopped.meta.status, 'idle');
  assert.equal(f.live.size, 0);
  assert.ok(stopped.events.some(row => row.type === 'error' && row.cancelledUserSeq === queued.userEvent!.seq));
  await assert.rejects(f.send('after archive'), { code: 'FAILED_PRECONDITION' });
  f.intercept();
  await restore();
  await f.turn('start after restore');
  await f.rpc('relay.enterTui', f.key);
  await assert.rejects(archive(), { details: { code: 'RELAY_ACTIVE' } });
  const before = f.called('sessions.resume').length;
  await archive(true);
  assert.equal(f.called('terminal.kill').at(-1)?.terminalId, 'relay-pty');
  assert.equal(f.called('sessions.resume').length, before);
});

test('confirmed archive closes the active relay before stopping services and keeps the ledger readable', async t => {
  const f = await relayFixture(t), started = deferred<Document>(), finish = deferred<Document>();
  t.after(() => finish.resolve({ accepted: false, complete: true }));
  const archive = (stopActive?: boolean) => f.rpc('workspaces.setArchived', { workspaceId: f.key.workspaceId, archived: true, stopActive });
  f.intercept((method, params) => {
    if (method === 'harness.send') { started.resolve(params); return finish.promise; }
    if (method === 'harness.closeSession') {
      f.live.delete(String(params.sessionId));
      finish.resolve({ accepted: false, complete: true });
      return { closed: true };
    }
    if (method === 'workspace.services.stop') {
      assert.equal(f.live.size, 0);
      return readWorkspaceFile(f.root).then(workspace => { assert.notEqual(workspace?.archived, true); return {}; });
    }
  });
  await f.send('Keep this request');
  const { sessionId } = await started.promise;
  assert.ok((await f.send('Cancel this queued message')).queued);
  await assert.rejects(archive(), error => isVortexError(error) && error.details?.code === 'RELAY_ACTIVE');
  await archive(true);
  assert.deepEqual(f.called('harness.closeSession'), [{ sessionId }]);
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
  const after = await f.get();
  assert.equal(after.meta.status, 'idle');
  assert.ok(after.events.some(row => row.type === 'user' && row.text === 'Keep this request'));
  const queued = after.events.find(row => row.type === 'user' && row.text === 'Cancel this queued message');
  assert.ok(queued && after.events.some(row => row.type === 'error' && row.cancelledUserSeq === queued.seq));
  assert.deepEqual(f.called('harness.send').map(call => call.text), ['Keep this request']);
  await assert.rejects(f.send('Cannot restart while archived'), /恢复已归档/);
});

test('ordinary archive releases the idle relay before stopping services and blocks new threads', async t => {
  const f = await relayFixture(t);
  await f.turn('First turn');
  await f.turn('Switch identity', b);
  assert.equal(f.live.size, 1);
  f.intercept(method => {
    if (method === 'workspace.services.stop') {
      assert.equal(f.live.size, 0);
      return readWorkspaceFile(f.root).then(workspace => { assert.notEqual(workspace?.archived, true); return {}; });
    }
  });
  const { workspaceId, threadId } = f.key;
  await f.rpc('workspaces.setArchived', { workspaceId, archived: true });
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
  assert.ok((await f.get()).events.some(row => row.type === 'assistant'));
  const archived = { code: 'FAILED_PRECONDITION', message: '请先恢复已归档的工作区。' };
  await assert.rejects(f.rpc('relay.create', { workspaceId }), archived);
  await assert.rejects(f.rpc('relay.importHandoff', { workspaceId, seedText: 'Imported context' },
    { callerKind: 'plugin', callerId: 'hikoo.echoes-of-ai' }), archived);
  assert.deepEqual(await f.disk.threadIds(f.root), [threadId]);
});

test('confirmed archive closes a relay session that finishes opening while the workspace is stopping', async t => {
  const f = await relayFixture(t), opening = deferred(), release = deferred<Document>();
  const sessionId = 'late-relay';
  const open = () => { f.live.add(sessionId); release.resolve({ id: sessionId, recordId: 'late-record', targetId: 'first-cli' }); };
  t.after(() => release.resolve({ id: sessionId, recordId: 'late-record', targetId: 'first-cli' }));
  f.intercept(method => {
    if (method === 'sessions.open') { opening.resolve(); return release.promise; }
    if (method === 'workspace.services.stop') {
      assert.deepEqual(f.called('harness.closeSession'), [{ sessionId }]);
      assert.equal(f.live.has(sessionId), false);
      return {};
    }
  });
  await f.send('Start session');
  await opening.promise;
  const archive = f.rpc('workspaces.setArchived', { workspaceId: f.key.workspaceId, archived: true, stopActive: true });
  const verifyArchive = assert.doesNotReject(archive);
  await until(async () => {
    try { await f.send('Intervening request'); }
    catch (error) { return isVortexError(error) && error.code === 'BUSY'; }
    return false;
  });
  assert.deepEqual(f.called('workspace.services.stop'), []);
  open();
  await verifyArchive;
  assert.deepEqual(f.called('harness.send'), []);
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
});

test('relay routes pending questions to its own UI and releases them before stopping the engine', { timeout: 5_000 }, async t => {
  const f = await relayFixture(t);
  await f.turn('start a conversation');
  const { recordId } = (await f.get()).meta.participantSessions['identity:first'];
  const caller = relayCaller(recordId), scope = `relay:${f.key.workspaceId}:${f.key.threadId}`;
  const list = () => f.rpc<{ items: AskUserPendingItem[] }>('askUser.list', { scope });
  const ask = () => fixtureMcp<Document>(f.rpc, caller, 'hikoo-relay', 'ask_user', questions);
  const summary = async () => (await f.rpc<RelayThreadSummary[]>('relay.list', { workspaceId: f.key.workspaceId })).find(row => row.id === f.key.threadId)!;
  const tools = await f.rpc<{ tools: Array<{ name: string }> }>('hostMcp.tools', { name: 'hikoo-relay' }, caller);
  assert.deepEqual(tools.tools.map(tool => tool.name), ['ask_user']);
  assert.equal((await ask()).reason, 'scope_inactive');
  let result = deferred<Document>();
  const pendingAtEngineStop = new Map<string, ReturnType<typeof list>>();
  f.intercept(method => {
    if (method === 'harness.interrupt' || method === 'harness.closeSession') pendingAtEngineStop.set(method, list());
    if (method === 'harness.send') return ask().then(reply => {
      result.resolve(reply);
      return { accepted: true, complete: true, text: 'handled' };
    });
  });
  const pending = async () => {
    await until(async () => (await list()).items.length === 1);
    return (await list()).items[0];
  };

  await f.send('choose');
  const item = await pending();
  assert.deepEqual(f.changes.at(-1), { scope });
  const row = await summary();
  assert.deepEqual([row.pendingQuestions, row.waitingApproval], [1, true]);
  const { relayThreads } = await f.rpc<{ relayThreads: RelayThreadSummary[] }>('groups.list');
  assert.equal(relayThreads.find(thread => thread.id === row.id)?.pendingQuestions, 1);
  assert.equal(item.recordId, recordId);
  const answers = [{ questionId: 'q1', selected: ['A'] }];
  await assert.rejects(f.rpc('askUser.answer', { scope, requestId: item.id, answers }, caller), { code: 'FORBIDDEN' });
  const answer = { status: 'answered', requestId: item.id, answers: [{ ...answers[0], question: 'Choose a route' }] };
  assert.deepEqual(await f.rpc('askUser.answer', { scope, requestId: item.id, answers }), { ok: true, ...answer });
  assert.deepEqual(await result.promise, answer);
  await f.idle();
  assert.equal((await summary()).pendingQuestions, undefined);

  result = deferred<Document>();
  await f.send('stop this question');
  const stopped = await pending();
  await f.rpc('relay.stop', f.key);
  assert.deepEqual(await result.promise, { status: 'cancelled', requestId: stopped.id, reason: 'turn_interrupted' });
  for (const method of ['harness.interrupt', 'harness.closeSession'])
    assert.deepEqual(await pendingAtEngineStop.get(method), { items: [] }, method);
  assert.equal((await list()).items.length, 0);
  assert.equal((await summary()).pendingQuestions, undefined);
});

test('stopping a relay cancels queued messages with the withdrawal code and preserves the completion cursor', { timeout: 5000 }, async t => {
  const f = await relayFixture(t);
  const reply = await f.turn('Completed turn');
  const started = deferred(), running = deferred<Document>();
  t.after(() => running.resolve({ accepted: true, complete: true }));
  f.intercept(method => {
    if (method === 'harness.send') { started.resolve(); return running.promise; }
    if (method === 'harness.interrupt') { running.resolve({ accepted: true, complete: false, error: 'Turn interrupted.' }); return {}; }
  });
  await f.send('Running turn');
  await started.promise;
  const { userEvent } = await f.send('Queued turn');
  assert.ok(userEvent);
  await f.rpc('relay.stop', f.key);
  const { meta, events } = await f.get();
  assert.equal(meta.lastCompletedSeq, reply.seq);
  assert.deepEqual(meta.queuedUserSeqs ?? [], []);
  const cancelled = events.filter(row => row.type === 'error').map(row => [row.cancelledUserSeq, row.code, row.message]);
  assert.deepEqual(cancelled, [[userEvent.seq, USER_QUEUE_CANCELLED, '已取消排队中的接力消息。']]);
});

test('relay records interrupted engine returns and exceptions without advancing the completion cursor', async t => {
  const f = await relayFixture(t);
  const reply = await f.turn('Completed turn');
  for (const throws of [false, true]) {
    f.intercept(method => {
      if (method !== 'harness.send') return;
      if (throws) throw new Error('Turn interrupted.');
      return { accepted: true, complete: false, error: 'Turn interrupted.' };
    });
    await f.send(throws ? 'Throw while interrupted' : 'Return while interrupted');
    const { events, meta } = await f.idle();
    const state = events.at(-1);
    assert.equal(state?.type, 'error');
    assert.deepEqual([state.code, state.message, meta.lastCompletedSeq], ['TURN_INTERRUPTED', '已中断本轮回复', reply.seq]);
  }

  const stored = (await f.get()).meta;
  delete stored.lastCompletedSeq;
  delete stored.lastCompletedAt;
  await writeFile(f.paths.meta, JSON.stringify(stored));
  await f.reload();
  assert.equal((await f.get()).meta.lastCompletedSeq, reply.seq);

  f.intercept(method => {
    if (method === 'harness.send') throw failedPrecondition('Fixture engine disconnected', { code: 'FIXTURE_ENGINE_DISCONNECTED' });
  });
  await f.send('Real engine failure');
  const { events, meta } = await f.idle();
  const failure = events.at(-1);
  assert.equal(failure?.type, 'error');
  assert.deepEqual([failure.code, failure.message, meta.lastCompletedSeq], ['FIXTURE_ENGINE_DISCONNECTED', 'Fixture engine disconnected', failure.seq]);

  const message = 'The operation was aborted due to timeout';
  for (const [error, code] of [[timeoutError(message), 'TIMEOUT'], [new Error(message), undefined]] as const) {
    f.intercept(method => { if (method === 'harness.send') throw error; });
    await f.send('Aborted timeout');
    const { events, meta } = await f.idle();
    const failure = events.at(-1);
    assert.equal(failure?.type, 'error');
    assert.deepEqual([failure.code, failure.message, meta.lastCompletedSeq], [code, message, failure.seq]);
  }
});

test('relay uses plain-text questions when the engine does not support host MCP', async t => {
  const f = await relayFixture(t);
  f.intercept(method => {
    if (method === 'harness.listAdapters') return [{ targetId: 'second-cli', capabilities: { mcp: false } }];
  });
  await f.turn('choose', b);
  const opened = f.called('sessions.open').at(-1)!;
  assert.equal(opened.hostMcp, undefined);
  assert.equal((opened.extra as Document).systemPrompt, secondPrompt + '\n\n' + NO_BLOCKING_QUESTION_TOOL_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE);
});

test('warm return excludes the target identity’s own reply after its sync cursor', async t => {
  const f = await relayFixture(t);
  await f.turn('start with first');
  await f.turn('switch to second', b);
  await f.append({ type: 'assistant', identityRef: a, displayName: 'First', syncMode: 'reuse', text: 'already delivered to first' });
  const result = await f.turn('switch back to first');
  assert.deepEqual([result.syncMode, result.syncedDeltaCount], ['delta', 2]);
  assert.match(f.sent(), /switch to second/);
  assert.doesNotMatch(f.sent(), /already delivered to first/);
});

test('relay stages per-identity overrides and rebuilds on the next turn that changes them', async t => {
  const f = await relayFixture(t);
  await f.turn('original decision');
  const original = (await f.get()).meta.participantSessions['identity:first'];
  const staged = await f.rpc<RelayThreadMeta>('relay.updatePolicy', { ...f.key,
    identityOverride: { model: '  provider/custom  ', reasoningEffort: 'high' } });
  const override = { model: 'provider/custom', reasoningEffort: 'high', contextWindowTokens: 512_000 };
  assert.deepEqual(staged.identityOverrides?.['identity:first'], { model: override.model, reasoningEffort: 'high' });
  assert.deepEqual(staged.participantSessions['identity:first'], original);
  assert.ok(f.live.has(original.sessionId!));

  f.intercept(method => {
    if (method === 'sessions.open') assert.equal(f.live.has(original.sessionId!), false);
  });
  await f.rpc('relay.send', { ...f.key, text: 'use staged parameters', contextWindowTokens: override.contextWindowTokens });
  const { meta, events } = await f.idle();
  assert.deepEqual(f.called('sessions.open').at(-1)?.extra,
    { title: staged.title, systemPrompt: firstPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE, ...override });
  assert.match(f.sent(), /original decision[\s\S]*use staged parameters/);
  const applied = meta.participantSessions['identity:first'];
  assert.notEqual(applied.recordId, original.recordId);
  assert.deepEqual(applied.appliedOverride, override);
  const reply = events.at(-1);
  assert.ok(reply?.type === 'assistant');
  assert.deepEqual([reply.syncMode, reply.model], ['rebuild', override.model]);

  await f.reload();
  f.intercept((method, p) => {
    if (method === 'harness.send') return { messageId: p.messageId, accepted: true, complete: true, servedModel: 'provider/actual', text: 'reply' };
  });
  const reused = await f.turn('same parameters after restart');
  assert.deepEqual([reused.syncMode, reused.model], ['reuse', 'provider/actual']);
  assert.equal(f.called('sessions.resume').at(-1)?.recordId, applied.recordId);
  f.intercept();

  await f.rpc('relay.updatePolicy', { ...f.key, identityOverride: { reasoningEffort: null } });
  const partial = (await f.get()).meta;
  assert.deepEqual(partial.identityOverrides?.['identity:first'], { model: override.model, contextWindowTokens: override.contextWindowTokens });
  assert.deepEqual(partial.participantSessions['identity:first'].appliedOverride, override);
  await f.rpc('relay.send', { ...f.key, text: 'restore preset', model: null, contextWindowTokens: null });
  const restored = await f.idle(), defaultReply = restored.events.at(-1);
  assert.equal(restored.meta.identityOverrides, undefined);
  assert.equal(restored.meta.participantSessions['identity:first'].appliedOverride, undefined);
  assert.ok(defaultReply?.type === 'assistant');
  assert.deepEqual([defaultReply.syncMode, defaultReply.model], ['rebuild', presetModel]);
  assert.deepEqual(f.called('sessions.open').at(-1)?.extra,
    { title: meta.title, systemPrompt: firstPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE });
});

test('relay rejects invalid overrides in send and updatePolicy with INVALID_ARGUMENT', async t => {
  const f = await relayFixture(t);
  for (const override of [
    { model: '   ' }, { model: 'x'.repeat(201) }, { model: 'model\n' }, { model: 'model\u007f' },
    { reasoningEffort: 'x'.repeat(65) }, { reasoningEffort: 'hi\tgh' },
    { contextWindowTokens: 0 }, { contextWindowTokens: 1.5 }, { contextWindowTokens: Number.MAX_SAFE_INTEGER + 1 },
    { contextWindowTokens: '128000' },
  ]) {
    const invalid = (error: unknown) => isVortexError(error) && error.code === 'INVALID_ARGUMENT' && error.details?.code === undefined;
    await assert.rejects(f.rpc('relay.send', { ...f.key, text: 'invalid override', ...override }), invalid);
    await assert.rejects(f.rpc('relay.updatePolicy', { ...f.key, identityOverride: override }), invalid);
  }
  assert.equal((await f.get()).meta.identityOverrides, undefined);
  assert.deepEqual(f.called('sessions.open'), []);
});

test('relay validates override targets and filters saved values after adapter capabilities change', async t => {
  const f = await relayFixture(t);
  const update = (override: Document) => f.rpc<RelayThreadMeta>('relay.updatePolicy', { ...f.key, identityOverride: override });
  const send = (override: Document) => f.rpc('relay.send', { ...f.key, text: 'With override', ...override });
  const missing = { identityRef: { identity: 'missing' }, model: 'provider/custom' };
  await assert.rejects(update(missing), { code: 'NOT_FOUND' });
  await assert.rejects(send(missing), { code: 'NOT_FOUND' });
  assert.equal((await f.get()).meta.identityOverrides, undefined);

  const saved = { model: 'provider/custom', reasoningEffort: 'high', contextWindowTokens: 256_000 };
  await update(saved);
  await f.turn('Use supported overrides');
  assert.deepEqual((await f.get()).meta.participantSessions['identity:first'].appliedOverride, saved);
  let reasoningEfforts: string[] = [];
  f.intercept(method => {
    if (method === 'harness.listAdapters') return [{ targetId: 'first-cli', capabilities: { modelOverride: false, reasoningEfforts } }];
  });
  const unsupported = (error: unknown) => isVortexError(error) && error.code === 'NOT_SUPPORTED' && error.details?.code === undefined;
  for (const patch of [{ model: 'provider/other' }, { reasoningEffort: 'low' }, { contextWindowTokens: 512_000 }]) {
    await assert.rejects(update(patch), unsupported);
    await assert.rejects(send(patch), unsupported);
  }
  reasoningEfforts = ['low'];
  await assert.rejects(update({ reasoningEffort: 'medium' }), unsupported);
  await assert.rejects(send({ reasoningEffort: 'medium' }), unsupported);
  reasoningEfforts = [];

  const rebuilt = await f.turn('Continue with supported parameters');
  assert.deepEqual([rebuilt.syncMode, rebuilt.model], ['rebuild', presetModel]);
  assert.deepEqual(f.called('sessions.open').at(-1)?.extra, { title: (await f.get()).meta.title,
    systemPrompt: firstPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE });
  await f.send('/handoff');
  const after = await f.get();
  assert.deepEqual(f.called('sessions.open').at(-1)?.extra, { title: after.meta.title,
    systemPrompt: firstPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE });
  assert.equal(after.meta.participantSessions['identity:first'].appliedOverride, undefined);
  assert.deepEqual(after.meta.identityOverrides?.['identity:first'], saved);

  assert.deepEqual((await update({ model: null, reasoningEffort: null })).identityOverrides?.['identity:first'],
    { contextWindowTokens: saved.contextWindowTokens });
  await send({ contextWindowTokens: null });
  assert.equal((await f.idle()).meta.identityOverrides, undefined);
});

test('native commands persist overrides only after the command succeeds', async t => {
  const f = await relayFixture(t), model = 'provider/next';
  const sendCommand = (text: string) => f.rpc('relay.send', { ...f.key, text, model });
  await assert.rejects(sendCommand('/handoff'), /尚无历史/);
  await assert.rejects(sendCommand('/compact'), { details: { code: 'COMMAND_RELAY_REUSE_REQUIRED' } });
  assert.equal((await f.get()).meta.identityOverrides, undefined);

  await f.turn('Establish context');
  await assert.rejects(sendCommand('/unknown'), { details: { code: 'COMMAND_UNKNOWN' } });
  f.intercept(method => {
    if (method === 'harness.command') return { accepted: false, complete: false, error: 'Fixture command refused.' };
  });
  await assert.rejects(sendCommand('/compact'), {
    code: 'FAILED_PRECONDITION', details: { code: 'COMMAND_EXECUTION_FAILED', userFacing: true },
  });
  assert.equal((await f.get()).meta.identityOverrides, undefined);
  assert.equal((await f.turn('Continue using the preset model')).model, presetModel);

  f.intercept();
  await sendCommand('/compact');
  const { meta } = await f.get();
  assert.deepEqual(meta.identityOverrides?.['identity:first'], { model });
  assert.equal(meta.participantSessions['identity:first'].appliedOverride, undefined);
  const next = await f.turn('Use the staged model');
  assert.deepEqual([next.syncMode, next.model], ['rebuild', model]);
});

test('relay dispatch prefers the live protocol and preserves the literal text escape', async t => {
  const f = await relayFixture(t);
  await f.turn('Establish context');
  f.intercept(method => {
    if (method === 'harness.status') return { state: 'idle', nativeSessionId: 'native',
      availableCommands: [{ name: 'Compact', dispatch: 'prompt' }, { name: 'release-notes', dispatch: 'prompt' }] };
  });
  await f.send('/compact source');
  assert.equal(f.sent(), '/Compact source');
  assert.deepEqual(f.called('harness.command'), []);
  await f.send('/release-notes');
  assert.equal(f.sent(), '/release-notes');
  await assert.rejects(f.send('/settings'), { details: { code: 'COMMAND_BLOCKED', alternative: '身份配置', action: 'config' } });
  await f.rpc('relay.send', { ...f.key, text: '/settings', commandMode: 'text' });
  await f.idle();
  assert.equal(f.sent(), '消息正文\n/settings');
});

test('own UI previews a different relay identity without reading its thread events or starting a session', async t => {
  const f = await relayFixture(t);
  await f.turn('Establish context');
  await rm(f.paths.events);
  await mkdir(f.paths.events);
  await mkdir(f.paths.subagents);
  const directory = join(f.root, '.codex', 'prompts');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'review.md'), '---\ndescription: Review changes\n---\n');
  f.intercept(method => {
    if (method === 'identities.list') return { identities: [
      { ref: a, name: 'First', targetId: 'first-cli' }, { ref: b, name: 'Second', targetId: 'codex-cli' },
    ] };
    if (method === 'harness.listAdapters') return [
      { targetId: 'first-cli', displayName: 'First engine' },
      { targetId: 'codex-cli', displayName: 'Second engine', capabilities: { nativeCommands: [{ name: 'review', dispatch: 'rpc' }] } },
    ];
    if (method === 'harness.status') return { state: 'idle', nativeSessionId: 'native',
      availableCommands: [{ name: 'live-only', dispatch: 'prompt' }] };
  });
  const method = 'relay.nativeCommands';
  const preview = (identityRef?: CoreIdentityRef) => f.rpc<Pick<RelayThreadDetailResponse, 'nativeCommands'>>(method, { ...f.key, identityRef });
  const opens = f.called('sessions.open').length, reads = f.called('harness.status').length;
  const { nativeCommands: selected } = await preview(b);
  assert.equal(selected?.displayName, 'Second engine');
  assert.deepEqual([selected?.sessionActive, selected?.dynamicCommands], [false, []]);
  assert.deepEqual(selected?.staticCommands, [{ name: 'review', dispatch: 'rpc' }]);
  assert.deepEqual(selected?.projectCommands, [{ name: 'prompts:review', dispatch: 'rpc', source: 'project', description: 'Review changes' }]);
  assert.equal(f.called('harness.status').length, reads);
  const { nativeCommands: current } = await preview();
  assert.deepEqual([current?.targetId, current?.sessionActive, current?.dynamicCommands],
    ['first-cli', true, [{ name: 'live-only', dispatch: 'prompt' }]]);
  assert.equal(f.called('sessions.open').length, opens);
  await assert.rejects(f.rpc(method, f.key, { callerKind: 'ui', callerId: 'other.ui' }), { code: 'FORBIDDEN' });
  await assert.rejects(f.rpc(method, { ...f.key, threadId: 'missing-thread' }), { code: 'NOT_FOUND' });
});

test('groups.list exposes adapter override capabilities', async t => {
  const f = await relayFixture(t);
  const displayName = 'First engine';
  const nativeCommands: HarnessNativeCommand[] = [{ name: 'compact', dispatch: 'rpc' }];
  const supported = { nativeCommands, modelOverride: true, reasoningEfforts: ['low', 'high'], contextWindowOverride: true,
    supportedModelProtocols: ['openai-responses'] };
  f.intercept(method => {
    if (method === 'harness.listAdapters') return [
      { targetId: 'first-cli', displayName, capabilities: supported },
      { targetId: 'second-cli', capabilities: { modelOverride: false } },
    ];
  });
  const { adapterCapabilities } = await f.rpc<{ adapterCapabilities: Record<string, typeof supported & { displayName?: string }> }>('groups.list');
  const { displayName: actualName, nativeCommands: actualCommands, modelOverride, reasoningEfforts,
    contextWindowOverride, supportedModelProtocols } = adapterCapabilities['first-cli'];
  assert.equal(actualName, displayName);
  assert.deepEqual({ nativeCommands: actualCommands, modelOverride, reasoningEfforts, contextWindowOverride, supportedModelProtocols }, supported);
  assert.equal(adapterCapabilities['second-cli'].modelOverride, false);
  assert.equal(adapterCapabilities['second-cli'].contextWindowOverride, undefined);
});

test('auto-switch anchors only delivered history and warm return injects the suffix once', async t => {
  const f = await relayFixture(t);
  await f.turn(longContext('first task'));
  await f.turn(longContext('follow up'));
  const first = (await f.get()).meta.participantSessions['identity:first'];
  await f.append({ type: 'user', text: 'undelivered text' });
  await f.append({ type: 'error', message: 'No adapter delivery' });
  await f.append({ type: 'subagent-done', subagentId: 'historic', identityRef: c, displayName: 'Third', role: 'Review',
    status: 'completed', mode: 'readonly', summary: 'older delegated conclusion' });
  await f.turn('switch to second', b);
  const after = await f.get(), checkpoint = after.meta.checkpoint;
  assert.deepEqual(checkpoint && [checkpoint.throughSeq, checkpoint.summary, checkpoint.source], [first.lastSyncedSeq, 'Model summary', 'auto-switch']);
  assert.equal(after.meta.participantSessions['identity:first'].resumeBlocked, undefined);
  const anchors = after.events.filter(event => event.type === 'handoff' && event.summary);
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].ts, checkpoint?.createdAt);
  assert.equal(f.sent().split('Model summary').length, 2);
  assert.match(f.sent(), /undelivered text[\s\S]*older delegated conclusion/);
  assert.doesNotMatch(f.sent(), /first task|follow up|近期原文参考/);
  const result = await f.turn('back to first');
  assert.deepEqual([result.syncMode, result.syncedDeltaCount], ['delta', 4]);
  assert.equal(f.called('sessions.resume').at(-1)?.recordId, first.recordId);
  assert.doesNotMatch(f.sent(), /Model summary|first task|follow up/);
});

test('summary deadline lets the next identities open while the old summary and close are hung', { timeout: 3_000 }, async t => {
  const f = await relayFixture(t);
  await f.turn(longContext('start'));
  await f.turn(longContext('decision'));
  const { sessionId: old, recordId } = (await f.get()).meta.participantSessions['identity:first'];
  const summarizing = deferred(), late = deferred<Partial<HarnessTurnResult>>(), close = deferred(), nextOpened = deferred();
  f.intercept((method, p) => {
    if (method === 'harness.send' && isSummary(p) && p.sessionId === old) { summarizing.resolve(); return late.promise; }
    if (method === 'harness.closeSession' && p.sessionId === old) return close.promise.then(() => f.live.delete(String(old)));
    if (method === 'sessions.open' && p.harness === 'second') nextOpened.resolve();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.send('switch after timeout', b);
  await summarizing.promise;
  assert.equal((await f.get()).summarizingFrom, 'First');
  assert.equal((await f.disk.load(f.scope)).meta.participantSessions['identity:first'].resumeBlocked, true);
  t.mock.timers.tick(15_000);
  t.mock.timers.reset();
  await nextOpened.promise;
  const second = await f.idle();
  assert.equal(second.meta.checkpoint, undefined);
  assert.equal(second.summarizingFrom, undefined);
  assert.equal(second.meta.participantSessions['identity:first'].resumeBlocked, true);
  assert.ok(f.live.has(String(old)));
  assert.match(f.sent(), /start[\s\S]*decision/);
  await f.turn('switch again before retired close', c);
  const third = await f.get(), thirdId = third.meta.participantSessions['identity:third'].sessionId;
  close.resolve();
  late.resolve({ accepted: true, complete: true, text: 'too late' });
  f.emit(old, { type: 'async-reply', replyId: 'late', text: 'stale reply' });
  f.emit(old, { type: 'session-closed' });
  assert.deepEqual((await f.get()).events, third.events);
  assert.ok(f.live.has(String(thirdId)));
  assert.ok(f.called('harness.closeSession').every(row => row.sessionId !== thirdId));
  assert.equal((await f.turn('return after timeout')).syncMode, 'rebuild');
  assert.ok(f.called('sessions.resume').every(row => row.recordId !== recordId));
  assert.equal((await f.get()).meta.participantSessions['identity:first'].resumeBlocked, undefined);
});

test('an incomplete auto-checkpoint stays blocked across restart', async t => {
  const f = await relayFixture(t);
  await f.turn('prior decision ' + 'x'.repeat(10_000));
  const original = (await f.get()).meta.participantSessions['identity:first'];
  f.intercept((method, p) => {
    if (method === 'harness.send' && isSummary(p)) return { accepted: true, complete: false, text: 'partial summary' };
  });
  await f.turn('switch after incomplete summary', b);
  await f.reload();
  const { meta } = await f.get();
  assert.deepEqual(meta.participantSessions['identity:first'], { ...original, resumeBlocked: true });
  assert.equal(meta.checkpoint, undefined);
  assert.equal((await f.turn('return after restart')).syncMode, 'rebuild');
  assert.match(f.sent(), /prior decision/);
  assert.ok(f.called('sessions.resume').every(row => row.recordId !== original.recordId));
});

test('handoffs use ledger context when they cannot persist the summary guard', async t => {
  for (const mode of ['auto-switch', 'handoff'] as const) {
    await t.test(mode, async t => {
      const f = await relayFixture(t);
      await f.turn('Decision from the ledger ' + 'x'.repeat(10_000));
      if (mode === 'handoff') await f.reload();
      const original = (await f.get()).meta.participantSessions['identity:first'];
      const saveMeta = RelayStore.prototype.saveMeta;
      const failedWrite = t.mock.method(RelayStore.prototype, 'saveMeta', async function(this: RelayStore, state: RelayThreadState) {
        if (state.meta.id === f.key.threadId && state.meta.participantSessions['identity:first']?.resumeBlocked)
          throw new Error('Fixture could not save the summary guard.');
        await saveMeta.call(this, state);
      });
      if (mode === 'auto-switch') {
        await f.turn('Switch without a model summary', b);
        assert.match(f.sent(), /Decision from the ledger/);
        assert.equal((await f.get()).meta.checkpoint, undefined);
      } else {
        await f.send('/handoff read the decision', b);
        assert.match((await f.get()).meta.checkpoint?.summary ?? '', /Decision from the ledger/);
      }
      assert.ok(failedWrite.mock.calls.some(({ arguments: [state] }) => state.meta.participantSessions['identity:first']?.resumeBlocked));
      assert.ok(f.called('harness.send').every(p => !isSummary(p)));
      assert.ok(f.called('sessions.resume').every(p => p.recordId !== original.recordId));
      assert.deepEqual((await f.get()).meta.participantSessions['identity:first'], original);
    });
  }
});

test('auto-checkpoint quota follows the model applied to the outgoing record', async t => {
  const f = await relayFixture(t);
  t.mock.method(GatewayQuota.prototype, 'bucketedTargets', () => new Set(['first-cli']));
  t.mock.method(GatewayQuota.prototype, 'isScopeExhausted', (scope: Parameters<GatewayQuota['isScopeExhausted']>[0]) =>
    scope?.scope === 'harness' && scope.id === 'first' && scope.bucket === 'claude');
  await f.rpc('relay.send', { ...f.key, text: 'Outgoing context ' + 'x'.repeat(10_000), model: 'anthropic/claude-sonnet' });
  await f.idle();
  await f.rpc('relay.updatePolicy', { ...f.key, identityOverride: { model: 'google/gemini-pro' } });
  await f.turn('Switch after staging another model', b);
  assert.ok(f.called('harness.send').every(p => !isSummary(p)));
  const { meta } = await f.get();
  assert.equal(meta.participantSessions['identity:first'].appliedOverride?.model, 'anthropic/claude-sonnet');
  assert.equal(meta.participantSessions['identity:first'].resumeBlocked, undefined);
});

test('stop cancels a pending summary and invalidates a native delivery only once sent', async t => {
  const f = await relayFixture(t);
  await f.turn(longContext('start'));
  await f.turn(longContext('decision'));
  const first = (await f.get()).meta.participantSessions['identity:first'];
  const ready = deferred(), late = deferred<Partial<HarnessTurnResult>>();
  f.intercept((method, p) => {
    if (method === 'harness.send' && isSummary(p)) { ready.resolve(); return late.promise; }
  });
  await f.send('cancel switch', b);
  await ready.promise;
  await assert.rejects(f.rpc('relay.updatePolicy', { ...f.key, currentIdentityRef: c }), { code: 'BUSY' });
  await assert.rejects(f.rpc('relay.updatePolicy', { ...f.key, identityOverride: { model: 'current/new' } }), { code: 'BUSY' });
  await f.rpc('relay.updatePolicy', { ...f.key, identityOverride: { identityRef: c, model: 'third/staged' } });
  await new RelayStore().reconcileOrphans(f.root, f.key.workspaceId);
  assert.deepEqual((await f.disk.load(f.scope)).meta.participantSessions['identity:first'], { ...first, resumeBlocked: true });
  assert.deepEqual(await f.rpc('relay.stop', f.key), { stopped: true });
  late.resolve({ accepted: true, complete: true, text: 'late summary' });
  const cancelled = await f.get();
  assert.equal(cancelled.meta.status, 'idle');
  assert.equal(cancelled.meta.checkpoint, undefined);
  assert.equal(cancelled.summarizingFrom, undefined);
  assert.equal(cancelled.events.some(event => event.type === 'handoff'), false);
  assert.equal(f.called('sessions.open').some(row => row.harness === 'second'), false);
  assert.deepEqual(cancelled.meta.participantSessions['identity:first'], { ...first, resumeBlocked: true });
  assert.deepEqual(cancelled.meta.identityOverrides?.['identity:third'], { model: 'third/staged' });
  f.intercept((method, p) => {
    if (method === 'harness.send' && p.text === 'uncertain') return { accepted: true, complete: false };
  });
  assert.equal((await f.turn('catch up')).syncMode, 'rebuild');
  assert.ok(f.called('sessions.resume').every(row => row.recordId !== first.recordId));
  await f.send('uncertain');
  await until(() => f.sent() === 'uncertain');
  assert.deepEqual(await f.rpc('relay.stop', f.key), { stopped: true });
  const stopped = await f.get();
  assert.equal(stopped.meta.participantSessions['identity:first'], undefined);
  const replacement = await f.turn('retry');
  assert.equal(replacement.syncMode, 'full');
  const readyToFail = (await f.get()).meta.participantSessions['identity:first'];
  f.intercept((method, p) => {
    if (method === 'harness.send' && p.text === 'failure') throw failedPrecondition('Adapter send failed.');
  });
  await f.send('failure');
  assert.equal((await f.idle()).meta.participantSessions['identity:first'], undefined);
  await f.turn('recover');
  assert.notEqual((await f.get()).meta.participantSessions['identity:first'].recordId, readyToFail.recordId);
});

test('large or full-context deltas rebuild and compact updates the pressure sample', async t => {
  const f = await relayFixture(t);
  f.intercept((method, p) => {
    if (method === 'harness.send' && p.text === 'fill context') return { accepted: true, complete: true, text: 'reply', metrics: { contextPercent: 80 } };
  });
  await f.turn('fill context');
  const first = (await f.get()).meta.participantSessions['identity:first'];
  assert.equal(first.lastContextPercent, 80);
  const commandEntered = deferred(), commandGate = deferred();
  f.intercept(method => {
    if (method === 'harness.command') {
      commandEntered.resolve();
      return commandGate.promise.then(() => ({ accepted: true, complete: true, text: 'compacted', metrics: { contextPercent: 12 } }));
    }
  });
  const compact = f.send('/compact');
  await commandEntered.promise;
  await assert.rejects(f.send('/compact'), { code: 'BUSY' });
  await assert.rejects(f.rpc('relay.enterTui', f.key), { code: 'BUSY' });
  commandGate.resolve();
  await compact;
  assert.equal((await f.get()).meta.participantSessions['identity:first'].lastContextPercent, 12);
  await f.turn('take baton', b);
  assert.equal((await f.turn('warm first after compact')).syncMode, 'delta');
  assert.equal((await f.get()).meta.participantSessions['identity:first'].lastContextPercent, 12);
  for (let i = 0; i < 9; i++) await f.turn('small turn ' + i, b);
  assert.equal((await f.turn('back after many turns')).syncMode, 'rebuild');
  assert.notEqual((await f.get()).meta.participantSessions['identity:first'].recordId, first.recordId);
});

test('/handoff seeds once, switches to a new identity and records the shared anchor', async t => {
  const f = await relayFixture(t);
  await assert.rejects(f.send('/handoff'), /尚无历史/);
  await f.turn('body ' + '前'.repeat(16_000));
  const before = await f.get();
  f.intercept((method, p) => {
    if (method === 'sessions.open' && p.handoff) throw failedPrecondition('Fixture seed failed.');
  });
  await assert.rejects(f.send('/handoff before failure', b), /Fixture seed failed/);
  const failed = await f.get();
  assert.deepEqual(failed.meta.participantSessions, before.meta.participantSessions);
  assert.deepEqual(failed.events, before.events);
  assert.equal(failed.meta.checkpoint, undefined);
  assert.equal(failed.meta.lastCommandReceipt?.status, 'error');
  const entered = deferred(), seed = deferred();
  f.intercept((method, p) => {
    if (method === 'sessions.open' && p.handoff) {
      entered.resolve();
      return seed.promise.then(() => ({ id: 'seeded-session', recordId: 'seeded-record', targetId: 'second-cli', nativeSessionId: 'native' }));
    }
  });
  await f.rpc('relay.updatePolicy', { ...f.key, identityOverride: { identityRef: b, model: 'second/custom' } });
  const handoff = f.rpc('relay.send', { ...f.key, text: '/handoff review changes', identityRef: b,
    reasoningEffort: 'high', contextWindowTokens: 256_000 });
  await entered.promise;
  try {
    assert.equal((await fixtureMcp<Document>(f.rpc, relayCaller('seeded-record'), 'hikoo-relay', 'ask_user', questions)).reason, 'scope_inactive');
    await assert.rejects(f.send('/handoff competing', c), { code: 'BUSY' });
    await assert.rejects(f.send('competing send'), { code: 'BUSY' });
    await assert.rejects(f.rpc('relay.updatePolicy', { ...f.key, currentIdentityRef: c }), { code: 'BUSY' });
  } finally { seed.resolve(); }
  await handoff;
  const rotated = await f.get(), anchor = rotated.events.at(-1), checkpoint = rotated.meta.checkpoint;
  assert.equal(anchor?.type, 'handoff');
  assert.deepEqual(checkpoint, { throughSeq: before.meta.lastSeq + 1, summary: 'Model summary', source: 'handoff', createdAt: anchor?.ts });
  assert.deepEqual(rotated.meta.currentIdentityRef, b);
  assert.equal(rotated.meta.participantSessions['identity:first'].resumeBlocked, undefined);
  assert.equal(rotated.meta.participantSessions['harness:second'].lastSyncedSeq, checkpoint?.throughSeq);
  assert.equal(rotated.meta.lastCompletedSeq, before.meta.lastCompletedSeq);
  assert.equal(rotated.meta.lastCommandReceipt?.text, undefined);
  const seeds = f.called('sessions.open').filter(row => row.handoff);
  assert.equal(seeds.length, 2); // One failed attempt and one committed seed.
  assert.ok(seeds.every(row => (row.hostMcp as Document[])?.[0].name === 'hikoo-relay'));
  assert.ok(seeds.every(row => row.predecessorRecordId === before.meta.participantSessions['identity:first'].recordId));
  assert.ok(seeds.every(row => String((row.handoff as Document).prompt).length <= 11_000));
  const override = { model: 'second/custom', reasoningEffort: 'high', contextWindowTokens: 256_000 };
  assert.deepEqual(seeds.at(-1)?.extra, { title: before.meta.title, systemPrompt: secondPrompt + '\n\n' + INTERACTIVE_ASK_USER_RULE + '\n\n' + NO_BLOCKING_SCHEDULE_RULE, ...override });
  assert.deepEqual(rotated.meta.identityOverrides?.['harness:second'], override);
  assert.deepEqual(rotated.meta.participantSessions['harness:second'].appliedOverride, override);
  f.intercept();
  const continued = await f.turn('continue second', b);
  assert.deepEqual([continued.syncMode, continued.model], ['reuse', override.model]);
  assert.equal((await f.turn('return after explicit handoff')).syncMode, 'rebuild');
  assert.ok(!Object.hasOwn(f.called('sessions.open').at(-1)!, 'predecessorRecordId'));
  await f.send('/handoff second focus');
  const latest = await f.get();
  await f.reload();
  const reopened = await f.get();
  assert.deepEqual(reopened.meta.checkpoint, latest.meta.checkpoint);
  assert.deepEqual(reopened.events, latest.events);
});

test('relay.stop cancels /handoff during summary or seed without touching its previous receipt', { timeout: 3_000 }, async t => {
  const f = await relayFixture(t);
  await f.turn('original context');
  await f.send('/handoff original');
  const before = await f.get(), source = before.meta.participantSessions['identity:first'], outgoing = source.sessionId;
  const summarizing = deferred(), lateSummary = deferred<Partial<HarnessTurnResult>>();
  f.intercept((method, p) => {
    if (method === 'harness.send' && isSummary(p)) { summarizing.resolve(); return lateSummary.promise; }
  });
  const pending = f.send('/handoff stop the summary', b);
  await summarizing.promise;
  assert.equal((await f.get()).summarizingFrom, 'First');
  assert.equal((await f.disk.load(f.scope)).meta.participantSessions['identity:first'].resumeBlocked, true);
  assert.deepEqual(await f.rpc('relay.stop', f.key), { stopped: true });
  assert.equal((await pending as { accepted: boolean }).accepted, false);
  assert.ok(f.called('harness.interrupt').some(row => row.sessionId === outgoing));
  assert.equal(f.called('sessions.open').filter(row => row.handoff).length, 1);
  lateSummary.resolve({ accepted: true, complete: true, text: 'late model summary' });
  const blocked = await f.get();
  assert.deepEqual(blocked.events, before.events);
  assert.deepEqual(blocked.meta.participantSessions['identity:first'], { ...source, resumeBlocked: true });
  assert.deepEqual(blocked.meta.lastCommandReceipt, before.meta.lastCommandReceipt);

  const opening = deferred(), lateSeed = deferred(), seedId = 'late-seed';
  f.intercept((method, p) => {
    if (method === 'sessions.open' && p.handoff) {
      opening.resolve();
      return lateSeed.promise.then(() => {
        f.live.add(seedId);
        return { id: seedId, recordId: 'late-record', nativeSessionId: 'native', targetId: 'second-cli' };
      });
    }
  });
  const seeding = f.send('/handoff stop the seed', b);
  await opening.promise;
  assert.equal((await f.get()).summarizingFrom, 'First');
  assert.deepEqual(await f.rpc('relay.stop', f.key), { stopped: true });
  assert.equal((await seeding as { accepted: boolean }).accepted, false);
  const cancelled = await f.get();
  assert.equal(cancelled.summarizingFrom, undefined);
  assert.deepEqual(cancelled.events, before.events);
  assert.deepEqual(cancelled.meta, blocked.meta);

  assert.equal((await f.turn('continue after stop')).syncMode, 'rebuild');
  assert.ok(f.called('sessions.resume').every(row => row.recordId !== source.recordId));
  const continued = await f.get(), sessionId = continued.meta.participantSessions['identity:first'].sessionId;
  lateSeed.resolve();
  await until(() => f.called('harness.closeSession').some(row => row.sessionId === seedId));
  assert.deepEqual((await f.get()).events, continued.events);
  assert.ok(f.live.has(String(sessionId)));
  assert.equal(f.called('harness.closeSession').some(row => row.sessionId === sessionId), false);
});

test('/handoff falls back to the ledger and rejects a stale commit', async t => {
  const f = await relayFixture(t);
  await f.turn('A decision kept on disk');
  await f.send('/handoff establish checkpoint');
  const before = (await f.get()).meta;
  await f.reload();
  const seeded = deferred(), resume = deferred();
  f.intercept((method, p) => {
    if (method === 'sessions.resume') throw notFound('Fixture record unavailable.');
    if (method === 'sessions.open' && p.handoff) {
      seeded.resolve();
      return resume.promise.then(() => ({ id: 'stale-seed', recordId: 'stale-record', targetId: 'second-cli', nativeSessionId: 'native' }));
    }
  });
  const pending = f.send('/handoff use local history', b);
  await seeded.promise;
  const { prompt } = f.called('sessions.open').at(-1)?.handoff as Document;
  assert.match(String(prompt), /A decision kept on disk/);
  assert.equal(String(prompt).match(/\[前文摘要\]/g)?.length, 1);
  const newEvent = await f.append({ type: 'user', text: 'Appended before the seed settled' });
  resume.resolve();
  await assert.rejects(pending, /接力记录已更新/);
  const after = await f.get();
  assert.deepEqual(after.meta.checkpoint, before.checkpoint);
  assert.deepEqual(after.meta.lastCommandReceipt, before.lastCommandReceipt);
  assert.deepEqual(after.events.at(-1), newEvent);
  assert.ok(f.called('harness.closeSession').some(row => row.sessionId === 'stale-seed'));
  f.intercept();
  await f.send('/handoff persist local history', b);
  const summary = (await f.get()).meta.checkpoint?.summary ?? '';
  assert.match(summary, /Model summary[\s\S]*Appended before the seed settled/);
  assert.doesNotMatch(summary, /^\[前文摘要\]/);
});

test('/handoff repairs a checkpoint when its event survived a failed metadata write', async t => {
  const f = await relayFixture(t);
  await f.turn('existing context');
  const previous = await f.get();
  const saveMeta = RelayStore.prototype.saveMeta;
  const save = t.mock.method(RelayStore.prototype, 'saveMeta', async function(this: RelayStore, state: RelayThreadState) {
    if (state.meta.lastSeq > previous.meta.lastSeq && state.meta.checkpoint) throw new Error('Fixture failed atomic write.');
    return saveMeta.call(this, state);
  });
  await assert.rejects(f.send('/handoff recover focus'), /Fixture failed atomic write/);
  assert.equal(JSON.parse(await readFile(f.paths.meta, 'utf8')).checkpoint, undefined);
  const events = await f.disk.events(f.paths), event = events.at(-1);
  assert.equal(event?.type, 'handoff');
  assert.equal(events.length, previous.events.length + 1);
  save.mock.restore();
  await f.reload();
  const recovered = await f.get();
  assert.deepEqual(recovered.meta.checkpoint, { throughSeq: event?.seq, summary: 'Model summary', source: 'handoff', createdAt: event?.ts });
  assert.deepEqual(JSON.parse(await readFile(f.paths.meta, 'utf8')).checkpoint, recovered.meta.checkpoint);
  assert.equal(recovered.meta.lastCompletedSeq, previous.meta.lastCompletedSeq);
});

test('legacy ledgers retain worktrees until ownership and removal can be verified', async t => {
  const f = await relayFixture(t);
  const oldMeta = { ...(await f.get()).meta, subagentPolicy: { enabled: true } };
  const tree = (memberId: string) => worktreePath(f.root, memberId, 'app');
  const owned = ['subagent-good', 'subagent-retry', 'subagent-no-repo', 'subagent-event-only', 'lead'];
  await Promise.all(owned.map(id => mkdir(tree(id), { recursive: true })));
  const worktree = { mode: 'worktree', cleanupStatus: 'pending' } as const;
  const ledger = [
    legacyRun('good', { ...worktree, worktreeMemberId: 'subagent-good', repoId: 'app' }),
    legacyRun('retry', { ...worktree, worktreeMemberId: 'subagent-retry', repoId: 'app' }),
    legacyRun('no-repo', { ...worktree, worktreeMemberId: 'subagent-no-repo' }),
    legacyRun('forged', { ...worktree, worktreeMemberId: 'lead', repoId: 'app' }),
    { id: 'orphan', status: 'running', cleanupStatus: 'pending' }, null, { status: 'completed' },
  ];
  await f.append({ type: 'subagent-done', subagentId: 'event-only', identityRef: b, displayName: 'Second',
    role: 'Reader', mode: 'worktree', repoId: 'app', status: 'completed', summary: 'history only' });
  await writeFile(f.paths.meta, JSON.stringify({ ...(await f.get()).meta, subagentPolicy: oldMeta.subagentPolicy }));
  await writeFile(f.paths.subagents, JSON.stringify(ledger));
  const archive = () => f.rpc('workspaces.setArchived', { workspaceId: f.key.workspaceId, archived: true });
  await assert.rejects(archive(), error => isVortexError(error) && error.details?.code === 'RELAY_ACTIVE');
  await f.reload();
  const legacy = await f.get();
  await archive();
  assert.equal(Object.hasOwn(legacy.meta, 'subagentPolicy'), false);
  assert.equal(JSON.parse(await readFile(f.paths.meta, 'utf8')).subagentPolicy.enabled, true);
  assert.deepEqual(legacy.subagents.map(run => run.id), ['good', 'retry', 'no-repo', 'forged', 'orphan']);
  assert.equal(legacy.subagents.at(-1)?.status, 'stopped');
  assert.equal(legacy.events.some(event => event.type === 'subagent-done' && event.subagentId === 'event-only'), true);
  f.intercept((method, p) => {
    if (method === 'worktrees.remove' && p.memberId === 'subagent-retry') throw notFound('Fixture worktree still on disk.');
    if (method === 'worktrees.remove' && p.memberId === 'subagent-good') return rm(tree('subagent-good'), { recursive: true })
      .then(() => { throw notFound('Fixture worktree already gone.'); });
  });
  const residualPaths = [tree('subagent-retry'), dirname(tree('subagent-no-repo')), tree('lead'), dirname(tree('subagent-event-only'))];
  await assert.rejects(f.rpc('relay.delete', f.key), (error: unknown) => {
    assert.ok(isVortexError(error));
    assert.equal(error.code, 'FAILED_PRECONDITION');
    assert.deepEqual(error.details, { code: 'RELAY_WORKTREE_CLEANUP_FAILED', paths: residualPaths });
    assert.ok(residualPaths.every(path => error.message.includes('\n' + path)) && error.message.includes('工作区'));
    assert.doesNotMatch(error.message, /Fixture worktree still on disk/);
    return true;
  });
  assert.deepEqual(f.called('worktrees.remove').map(row => row.memberId), ['subagent-good', 'subagent-retry']);
  await assert.rejects(lstat(tree('subagent-good')), { code: 'ENOENT' });
  assert.ok((await lstat(tree('lead'))).isDirectory());
  const afterPartial = await f.get();
  assert.equal(afterPartial.subagents[0].cleanupStatus, 'cleaned');
  await Promise.all(['subagent-no-repo', 'subagent-event-only'].map(id => rm(tree(id), { recursive: true })));
  afterPartial.subagents.find(run => run.id === 'forged')!.cleanupStatus = 'cleaned';
  await f.disk.saveSubagents({ paths: f.paths, meta: afterPartial.meta, subagents: afterPartial.subagents });
  f.intercept();
  assert.deepEqual(await f.rpc('relay.delete', f.key), { removed: true });
  await assert.rejects(lstat(f.paths.dir), { code: 'ENOENT' });
  assert.ok((await lstat(tree('lead'))).isDirectory());
});

test('relay cleanup without Library protects dirty and registered worktrees and allows ignored build output', async t => {
  const f = await relayFixture(t, false), memberId = 'subagent-review';
  const path = worktreePath(f.root, memberId, 'app'), dirty = join(path, 'unsaved.txt');
  await runSafeGit(f.root, ['init', '-b', 'main']);
  await writeFile(join(f.root, '.gitignore'), 'dist/\n');
  await runSafeGit(f.root, ['add', '.gitignore']);
  await runSafeGit(f.root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial']);
  await runSafeGit(f.root, ['worktree', 'add', '-b', 'relay-review', path]);
  await writeFile(f.paths.subagents, JSON.stringify([
    legacyRun('review', { mode: 'worktree', cleanupStatus: 'pending', worktreeMemberId: memberId, repoId: 'app' }),
  ]));
  await f.turn('Continue the relay');
  await writeFile(dirty, 'keep this draft');
  await assert.rejects(f.rpc('relay.delete', f.key), {
    code: 'FAILED_PRECONDITION', details: { code: 'RELAY_WORKTREE_CLEANUP_FAILED', paths: [path] }, message: /未跟踪/u,
  });
  assert.equal(await readFile(dirty, 'utf8'), 'keep this draft');
  assert.equal((await f.get()).subagents[0].cleanupStatus, 'pending');
  await rm(dirty);
  await mkdir(join(path, 'dist'));
  const output = join(path, 'dist', 'bundle.js');
  await writeFile(output, 'build output');
  const workspace = (await readWorkspaceFile(f.root))!;
  const alias = join(f.root, 'registered-repo'), ledger = await readFile(f.paths.subagents, 'utf8');
  await symlink(path, alias, 'junction');
  await writeWorkspaceFile(f.root, { ...workspace, repos: [...workspace.repos, { id: 'registered', path: alias }] });
  const removalAttempts = f.called('worktrees.remove').length;
  await assert.rejects(f.rpc('relay.delete', f.key), {
    code: 'FAILED_PRECONDITION', details: { code: 'RELAY_WORKTREE_CLEANUP_FAILED', paths: [path] }, message: /已登记/u,
  });
  assert.equal(f.called('worktrees.remove').length, removalAttempts);
  assert.equal(await readFile(output, 'utf8'), 'build output');
  assert.equal(await readFile(f.paths.subagents, 'utf8'), ledger);
  await writeWorkspaceFile(f.root, workspace);
  assert.deepEqual(await f.rpc('relay.delete', f.key), { removed: true });
  await assert.rejects(lstat(path), { code: 'ENOENT' });
});

test('relay imports an authorized handoff as one historical seed', async t => {
  const f = await relayFixture(t);
  const seedText = ['摘录', '### 用户\n' + '前'.repeat(1300), '### 助手\n' + '中'.repeat(1200), '### 助手\n末条决定'].join('\n\n');
  const seed = { workspaceId: f.key.workspaceId, title: 'Handoff', seedText, identityRef: a, sourceEchoKey: 'rec:r-1',
    sourceSummary: '  继续\n 开发  ' };
  const echoes = { callerKind: 'plugin', callerId: 'hikoo.echoes-of-ai' } as const;
  await assert.rejects(f.rpc('relay.importHandoff', seed, { callerKind: 'plugin', callerId: 'fixture.other' }), { code: 'FORBIDDEN' });
  const imported = await f.rpc<{ threadId: string; meta: RelayThreadMeta }>('relay.importHandoff', seed, echoes);
  const key = { workspaceId: seed.workspaceId, threadId: imported.threadId };
  assert.deepEqual([imported.meta.title, imported.meta.lastSeq, imported.meta.sourceEchoKey], [seed.title, 1, seed.sourceEchoKey]);
  await f.rpc('relay.send', { ...key, text: 'Continue excerpt' });
  await until(async () => (await f.rpc<RelayThreadDetailResponse>('relay.get', key)).meta.status === 'idle');
  assert.match(f.sent(), /### 助手\n末条决定/);
  await f.rpc('relay.delete', key);
  const inherited = await f.rpc<{ meta: RelayThreadMeta }>('relay.importHandoff', { ...seed, title: ' ' }, echoes);
  assert.equal(inherited.meta.title, '继续 开发');
});

test('relay and project groups cannot share the same workspace', async t => {
  const f = await secretaryFixture(t);
  const standaloneId = 'relay-only';
  await f.workspace(standaloneId, { grouped: false });

  await assert.rejects(
    f.rpc('relay.create', { workspaceId: 'main', identityRef: { identity: 'worker' } }),
    { code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_BOUND_TO_GROUP', workspaceId: 'main' } },
  );
  await assert.rejects(
    f.rpc(
      'relay.importHandoff',
      { workspaceId: 'main', title: 'Handoff', seedText: 'seed', sourceEchoKey: 'rec:g-1' },
      { callerKind: 'plugin', callerId: 'hikoo.echoes-of-ai' },
    ),
    { code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_BOUND_TO_GROUP', workspaceId: 'main' } },
  );

  const list = t.mock.method(RelayService.prototype, 'list');
  const readCatalog = () => f.rpc<{ workspaces: { id: string; hasGroup?: boolean; hasRelay?: boolean }[]; relayThreads: RelayThreadSummary[] }>('groups.list');
  assert.deepEqual((await readCatalog()).relayThreads, []);
  assert.equal(list.mock.callCount(), 0);
  const { id: threadId } = await f.rpc<RelayThreadMeta>('relay.create', { workspaceId: standaloneId, identityRef: { identity: 'worker' } });
  const catalog = await readCatalog();
  assert.deepEqual(list.mock.calls.map(call => call.arguments), [[{}, [standaloneId]]]);
  assert.deepEqual(catalog.relayThreads.map(thread => thread.id), [threadId]);
  const mainWs = catalog.workspaces.find(ws => ws.id === 'main');
  const relayWs = catalog.workspaces.find(ws => ws.id === standaloneId);
  assert.equal(mainWs?.hasGroup, true);
  assert.equal(mainWs?.hasRelay, undefined);
  assert.equal(relayWs?.hasGroup, false);
  assert.equal(relayWs?.hasRelay, true);

  await assert.rejects(
    f.rpc('groups.create', {
      workspaceId: standaloneId,
      group: {
        specVersion: '1',
        name: 'Conflict Team',
        leadMemberId: 'lead',
        rules: '',
        members: [{ id: 'lead', name: 'Lead', identity: 'worker', role: 'Lead' }],
      },
    }),
    { code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_HAS_RELAY_THREADS', workspaceId: standaloneId } },
  );
  await f.rpc('relay.delete', { workspaceId: standaloneId, threadId });
  assert.deepEqual((await readCatalog()).relayThreads, []);
  assert.equal(list.mock.callCount(), 1);
});

test('relay appends idle async-reply idempotently and preserves participant sync cursor', async t => {
  const f = await secretaryFixture(t);
  const workspaceId = 'relay-async';
  const root = await realpath(await f.workspace(workspaceId, { grouped: false }));
  const meta = await f.rpc<RelayThreadMeta>('relay.create', { workspaceId, identityRef: { identity: 'worker' } });
  const key = { workspaceId, threadId: meta.id };
  const get = () => f.rpc<RelayThreadDetailResponse>('relay.get', key);

  await f.rpc('relay.send', { ...key, text: 'Start background job' });
  await until(async () => (await get()).meta.status === 'idle' && (await get()).events.some(e => e.type === 'assistant'));
  const afterTurn = await get();
  const sessionId = afterTurn.meta.participantSessions['identity:worker']?.sessionId;
  assert.ok(sessionId);

  const asyncEvent = {
    type: 'async-reply' as const,
    replyId: 'ag-async:conv-relay:512',
    text: 'Background relay job finished.',
    servedModel: 'gemini-3',
  };
  f.emit(sessionId, asyncEvent);
  f.emit(sessionId, asyncEvent);
  await until(async () => (await get()).events.some(e => e.type === 'assistant' && e.asyncReplyId === asyncEvent.replyId));
  await delay(30);

  const detail = await get();
  const matched = detail.events.filter(e => e.type === 'assistant' && e.asyncReplyId === asyncEvent.replyId);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].type, 'assistant');
  if (matched[0].type === 'assistant') {
    assert.deepEqual([matched[0].text, matched[0].model, matched[0].syncMode], ['Background relay job finished.', 'gemini-3', 'reuse']);
  }
  assert.equal(detail.meta.lastCompletedSeq, matched[0].seq);
  assert.equal(detail.meta.participantSessions['identity:worker']?.lastSyncedSeq, detail.meta.lastSeq);

  // Disk-level dedup prevents duplicate appends even if an older replyId arrives after cache eviction or restart.
  const paths = relayThreadPaths(root, meta.id);
  const rawEvents = (await readFile(paths.events, 'utf8')).trim().split('\n');
  assert.equal(rawEvents.filter(line => line.includes(asyncEvent.replyId)).length, 1);

  // Follow-up turn on the same identity continues reusing the live session without delta replay of its own async reply.
  await f.rpc('relay.send', { ...key, text: 'Next step' });
  await until(async () => (await get()).meta.status === 'idle' && (await get()).events.length > detail.events.length + 1);
  const latest = (await get()).events.at(-1);
  assert.equal(latest?.type, 'assistant');
  if (latest?.type === 'assistant') assert.equal(latest.syncMode, 'reuse');
});

test('relay persists and forwards permissionMode across create, legacy fallback, updatePolicy, commands and TUI', async t => {
  const f = await relayFixture(t);

  // 1) Default thread created by relayFixture gets full-access, exposed in get & list and sent to sessions.open.
  assert.equal((await f.get()).meta.permissionMode, 'full-access');
  const listed = await f.rpc<RelayThreadSummary[]>('relay.list', { workspaceId: f.key.workspaceId });
  assert.equal(listed.find(row => row.id === f.key.threadId)?.permissionMode, 'full-access');
  await f.turn('initial turn', a);
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'full-access');

  // 2) Explicit read-only on relay.create propagates to meta, list, and sessions.open.
  const roMeta = await f.rpc<RelayThreadMeta>('relay.create', {
    workspaceId: f.key.workspaceId,
    title: 'Read Only',
    identityRef: a,
    permissionMode: 'read-only',
  });
  assert.equal(roMeta.permissionMode, 'read-only');
  const roKey = { workspaceId: f.key.workspaceId, threadId: roMeta.id };
  const roList = await f.rpc<RelayThreadSummary[]>('relay.list', { workspaceId: f.key.workspaceId });
  assert.equal(roList.find(row => row.id === roMeta.id)?.permissionMode, 'read-only');
  await f.rpc('relay.send', { ...roKey, text: 'inspect', identityRef: a });
  await until(async () => (await f.rpc<RelayThreadDetailResponse>('relay.get', roKey)).meta.status === 'idle');
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'read-only');

  // 3) Legacy disk meta lacking permissionMode normalizes to full-access across get, list and open.
  const legacyMeta = await f.rpc<RelayThreadMeta>('relay.create', {
    workspaceId: f.key.workspaceId,
    title: 'Legacy',
    identityRef: a,
  });
  const legacyPaths = relayThreadPaths(f.root, legacyMeta.id);
  const rawLegacy = JSON.parse(await readFile(legacyPaths.meta, 'utf8')) as Record<string, unknown>;
  delete rawLegacy.permissionMode;
  await writeFile(legacyPaths.meta, JSON.stringify(rawLegacy));
  const legacyKey = { workspaceId: f.key.workspaceId, threadId: legacyMeta.id };
  assert.equal((await f.rpc<RelayThreadDetailResponse>('relay.get', legacyKey)).meta.permissionMode, 'full-access');
  const legacyList = await f.rpc<RelayThreadSummary[]>('relay.list', { workspaceId: f.key.workspaceId });
  assert.equal(legacyList.find(row => row.id === legacyMeta.id)?.permissionMode, 'full-access');
  await f.rpc('relay.send', { ...legacyKey, text: 'run legacy', identityRef: a });
  await until(async () => (await f.rpc<RelayThreadDetailResponse>('relay.get', legacyKey)).meta.status === 'idle');
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'full-access');

  // 4) Switching identity and returning carries permissionMode through sessions.resume.
  await f.turn('second opinion', b);
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'full-access');
  await f.turn('back to first', a);
  assert.equal(f.called('sessions.resume').at(-1)?.permissionMode, 'full-access');

  // 5) updatePolicy({ permissionMode }) rejects while a turn is running.
  const gate = deferred<HarnessTurnResult>();
  let blockedTurnId = '';
  f.intercept((method, p) => {
    if (method === 'harness.send' && p.text === 'blocking turn') {
      blockedTurnId = String(p.messageId);
      return gate.promise;
    }
  });
  await f.send('blocking turn', a);
  await until(() => blockedTurnId !== '');
  await assert.rejects(f.rpc('relay.updatePolicy', { ...f.key, permissionMode: 'edits' }), { code: 'BUSY' });
  gate.resolve({ messageId: blockedTurnId, nativeSessionId: 'native', text: 'done', accepted: true, complete: true });
  f.intercept();
  await f.idle();

  // 6) Idle permission switch closes the held session and resumes with the new permissionMode (including inherit).
  const heldBeforeSwitch = (await f.get()).meta.participantSessions['identity:first']?.sessionId;
  assert.ok(heldBeforeSwitch);
  const closesBefore = f.called('harness.closeSession').length;
  const updated = await f.rpc<RelayThreadMeta>('relay.updatePolicy', { ...f.key, permissionMode: 'edits' });
  assert.equal(updated.permissionMode, 'edits');
  assert.equal(f.called('harness.closeSession').length, closesBefore + 1);
  assert.equal(f.called('harness.closeSession').at(-1)?.sessionId, heldBeforeSwitch);
  assert.equal(f.live.has(heldBeforeSwitch), false);

  await f.turn('after edits switch', a);
  assert.equal(f.called('sessions.resume').at(-1)?.permissionMode, 'edits');

  // Explicit inherit switch closes held session and forwards 'inherit' on resume, private command, handoff, and TUI.
  await f.rpc<RelayThreadMeta>('relay.updatePolicy', { ...f.key, permissionMode: 'inherit' });
  await f.rpc('relay.send', { ...f.key, text: '/compact', identityRef: a });
  assert.equal(f.called('sessions.resume').at(-1)?.permissionMode, 'inherit');

  // Switch back to read-only before /handoff so both handoff summary resume and new open carry read-only.
  await f.rpc<RelayThreadMeta>('relay.updatePolicy', { ...f.key, permissionMode: 'read-only' });
  await f.rpc('relay.send', { ...f.key, text: '/handoff', identityRef: a });
  assert.equal(f.called('sessions.resume').at(-1)?.permissionMode, 'read-only');
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'read-only');

  // 7) TUI enter & exit forward permissionMode to sessions.openTui and resumeHeadless sessions.resume.
  await f.rpc('relay.enterTui', { ...f.key, identityRef: a });
  assert.equal(f.called('sessions.openTui').at(-1)?.permissionMode, 'read-only');
  const resumesBeforeExit = f.called('sessions.resume').length;
  await f.rpc('relay.exitTui', f.key);
  assert.equal(f.called('sessions.resume').length, resumesBeforeExit + 1);
  assert.equal(f.called('sessions.resume').at(-1)?.permissionMode, 'read-only');
});
