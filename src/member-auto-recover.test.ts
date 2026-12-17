import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { failedPrecondition } from '@hikoo-core/ai-law-contracts';
import { readSessionIndex, writeSessionIndex, type Document } from '@hikoo-core/ai-scroll-spec';
import { deferred, fixtureHost, groupFixture, secretaryFixture } from '../testing/groups.js';
import { PLUGIN_ID } from './contract.js';
import { Members, type SessionSummary } from './members.js';
import { teamPrompt } from './rules.js';

async function fixture(t: TestContext) {
  const { root, store, workspaceId } = await groupFixture(t);
  const target = { workspaceId, memberId: 'worker' };
  const sessions = new Map<string, SessionSummary>(), kick = t.mock.fn(), warn = t.mock.fn();
  const launches: string[] = [];
  let failure: Error | undefined, earlyExit: string | undefined;
  const members = new Members(store, fixtureHost((method, params) => {
    if (method === 'harness.listSessions') return [...sessions.values()];
    if (method === 'harness.closeSession') {
      const sessionId = String(params.sessionId);
      sessions.delete(sessionId);
      members.onSessionEvent({ sessionId, event: { type: 'session-closed' } });
    } else if (method === 'sessions.openMember' || method === 'sessions.resume') {
      launches.push(method);
      const id = 'session-' + launches.length;
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
      const session: SessionSummary = { id, targetId: 'test-cli', nativeSessionId: id, status: { state: 'idle', nativeSessionId: id } };
      sessions.set(id, session);
      if (earlyExit !== undefined) {
        sessions.delete(id);
        members.onSessionEvent({ sessionId: id, event: { type: 'session-closed', reason: earlyExit } });
        earlyExit = undefined;
      }
      return { ...session, recordId: params.recordId ?? id, warnings: [] };
    } else return [];
  }), PLUGIN_ID, undefined, undefined, undefined, { busy: () => false, kick }, { warn });
  t.after(() => members.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return {
    root, store, workspaceId, target, members, sessions, launches, kick, warn,
    opens: () => launches.length,
    start: () => members.start(target),
    stop: () => members.stop(target),
    status: async () => (await members.liveStatus(workspaceId, target.memberId)).status.state,
    loseSession(reason?: string, notify = true) {
      const sessionId = sessions.keys().next().value;
      assert.ok(sessionId);
      sessions.delete(sessionId);
      if (notify) members.onSessionEvent({ sessionId, event: { type: 'session-closed', reason } });
    },
    failNext(error: Error) { failure = error; },
    closeBeforeReply(reason: string) { earlyExit = reason; },
    async tick(ms: number) {
      t.mock.timers.tick(ms);
      while (members.isChanging(workspaceId, target.memberId)) await setImmediate();
    },
  };
}

test('member recovers worker exits on three backoff steps and then stops retrying', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.start();
  for (const wait of [3_000, 10_000, 30_000]) {
    const opens = f.opens();
    f.loseSession('Adapter process exited.');
    await f.tick(wait - 1);
    assert.equal(f.opens(), opens);
    await f.tick(1);
    assert.equal(f.opens(), opens + 1);
    assert.equal(await f.status(), 'idle');
  }
  assert.deepEqual(f.kick.mock.calls.map(({ arguments: args }) => args), Array.from({ length: 3 }, () => [f.workspaceId, 'worker']));
  f.loseSession('Adapter process exited.');
  await f.tick(60_000);
  assert.equal(f.opens(), 4);
  assert.equal(await f.status(), 'exited');
  assert.equal(f.warn.mock.callCount(), 1);
});

test('stop all cancels recoveries in backoff, during enumeration, and during a session launch', { timeout: 8000 }, async t => {
  const f = await secretaryFixture(t);
  const target = { workspaceId: 'main', memberId: 'lead' };
  const start = async () => (await f.rpc<{ id: string }>('members.start', target)).id;
  const stopAll = () => f.rpc('members.stopAll', { workspaceId: target.workspaceId });
  const empty = { workspaceId: target.workspaceId, stopped: [], failed: [] };
  const stopped = { ...empty, stopped: [target.memberId] };
  const pop = async (report: boolean) => {
    const id = await start();
    assert.equal(f.live.delete(id), true);
    if (report) f.emit(id, { type: 'session-closed', reason: 'Adapter process exited.' });
  };
  const launched = deferred<string>(), release = deferred(), cancelling = deferred();
  t.signal.addEventListener('abort', () => release.resolve(), { once: true });
  let activeMembers: Members | undefined, pauseLaunch = false;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params?: Document) {
    const result = await call.call(this, method, params);
    if (method === 'sessions.openMember') {
      activeMembers = this;
      if (pauseLaunch) {
        launched.resolve((result as { id: string }).id);
        await release.promise;
      }
    }
    return result;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const report of [true, false]) {
    await pop(report);
    const opens = f.called('sessions.openMember').length;
    assert.deepEqual(await stopAll(), stopped);
    t.mock.timers.tick(60_000);
    while (activeMembers?.isChanging(target.workspaceId, target.memberId)) await setImmediate();
    assert.equal(f.called('sessions.openMember').length, opens);
    assert.deepEqual(await stopAll(), empty);
  }

  await pop(true);
  pauseLaunch = true;
  t.mock.timers.tick(3_000);
  const sessionId = await launched.promise;
  const cancel = Members.prototype.cancelWorkspaceAutoRecoveries;
  t.mock.method(Members.prototype, 'cancelWorkspaceAutoRecoveries', function (this: Members, workspaceId: string) {
    const pending = cancel.call(this, workspaceId);
    cancelling.resolve();
    return pending;
  });
  const stop = stopAll();
  try {
    assert.equal(await Promise.race([cancelling.promise.then(() => 'cancelling'), stop.then(() => 'finished')]), 'cancelling');
    assert.equal(f.live.has(sessionId), true);
  } finally { release.resolve(); }
  assert.deepEqual(await stop, stopped);
  assert.equal(f.live.has(sessionId), false);
  assert.ok(f.called('harness.closeSession').some(params => params.sessionId === sessionId));
});

test('recovery checks for a paused group after lookup and closes a launch that outlives disposal', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const call = f.members.call;
  let hold: { method: string; entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined;
  t.mock.method(f.members, 'call', async (method: string, params?: Document) => {
    const result = await call.call(f.members, method, params);
    const waiting = hold;
    if (waiting?.method === method) {
      hold = undefined;
      waiting.entered.resolve();
      await waiting.release.promise;
    }
    return result;
  });
  for (const method of ['harness.listSessions', 'sessions.openMember']) {
    await f.start();
    f.loseSession('Fixture crashed.');
    const gate = hold = { method, entered: deferred(), release: deferred() };
    t.signal.addEventListener('abort', () => gate.release.resolve(), { once: true });
    const recovery = f.tick(3_000);
    await gate.entered.promise;
    try {
      if (method === 'harness.listSessions') {
        await f.store.updateGroup(f.workspaceId, group => ({ ...group, lifecycle: 'paused' }));
      } else {
        const dispose = f.members.dispose();
        gate.release.resolve();
        await dispose;
      }
    } finally { gate.release.resolve(); }
    await recovery;
    assert.deepEqual([f.opens(), f.sessions.size, f.kick.mock.callCount()], [method === 'harness.listSessions' ? 1 : 3, 0, 0]);
    assert.equal(await f.status(), 'exited');
    if (method === 'harness.listSessions') await f.store.updateGroup(f.workspaceId, group => ({ ...group, lifecycle: 'active' }));
  }
});

test('an early close prevents registration after both opening and resuming a member', { timeout: 6000 }, async t => {
  for (const method of ['sessions.openMember', 'sessions.resume']) await t.test(method, async t => {
    const f = await fixture(t);
    await f.start();
    if (method === 'sessions.resume') {
      const { memberId } = f.target, { group } = await f.store.project(f.workspaceId);
      const index = (await readSessionIndex(f.root, memberId))!;
      await writeSessionIndex(f.root, memberId, { ...index, records: index.records.map(record => ({
        ...record, 'x-vortex': { ownerPluginId: PLUGIN_ID, extra: { systemPrompt: teamPrompt(group, memberId) } },
      })) });
    }
    f.loseSession('Fixture crashed.');
    const reason = 'Adapter closed before the reply.';
    f.closeBeforeReply(reason);
    await f.tick(3_000);
    const status = (await f.members.liveStatus(f.workspaceId, f.target.memberId)).status;
    assert.deepEqual([f.launches.at(-1), status.state, status.reason, f.kick.mock.callCount()], [method, 'exited', reason, 0]);
    await f.tick(10_000);
    assert.deepEqual([await f.status(), f.kick.mock.callCount()], ['idle', 1]);
    await f.tick(60_000);
    f.loseSession('Fixture crashed.');
    f.closeBeforeReply('Claude Code process exited (code=0, signal=null)');
    await f.tick(3_000);
    assert.equal(f.launches.at(-1), method);
    await f.tick(60_000);
    assert.deepEqual([await f.status(), f.opens(), f.kick.mock.callCount()], ['stopped', 4, 1]);
  });
});

test('a missing member session recovers, and a stable session resets the backoff', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.start();
  f.loseSession(undefined, false);
  assert.equal(await f.status(), 'exited');
  f.failNext(new Error('temporary startup failure'));
  await f.tick(3_000);
  assert.equal(f.opens(), 2);
  assert.equal(await f.status(), 'exited');
  await f.tick(10_000);
  assert.equal(await f.status(), 'idle');
  await f.tick(60_000);
  f.loseSession();
  await f.tick(3_000);
  assert.equal(f.opens(), 4);
  assert.equal(await f.status(), 'idle');
});

test('normal exits, an explicit stop, inactive groups, and permanent errors do not relaunch members', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.start();
  f.loseSession('Claude Code process exited (code=0, signal=null)');
  await f.tick(30_000);
  assert.equal(f.opens(), 1);

  await f.start();
  f.loseSession('Adapter process exited.');
  assert.deepEqual(await f.stop(), { stopped: true });
  await f.tick(30_000);
  assert.equal(await f.status(), 'stopped');
  assert.equal(f.opens(), 2);

  await f.start();
  f.loseSession();
  await f.store.updateGroup(f.workspaceId, group => ({
    ...group, members: group.members.map(member => member.id === 'worker' ? { ...member, disabled: true } : member),
  }));
  await f.tick(30_000);
  assert.equal(f.opens(), 3);
  await f.store.updateGroup(f.workspaceId, group => ({
    ...group, members: group.members.map(member => ({ ...member, disabled: false })),
  }));
  await f.start();
  f.loseSession();
  await f.store.updateGroup(f.workspaceId, group => ({ ...group, lifecycle: 'completed' }));
  await f.tick(30_000);
  assert.equal(f.opens(), 4);

  await f.store.updateGroup(f.workspaceId, group => ({ ...group, lifecycle: 'active' }));
  await f.start();
  f.loseSession();
  f.failNext(failedPrecondition('Sign in first.', { code: 'LOGIN_REQUIRED' }));
  await f.tick(3_000);
  await f.tick(60_000);
  assert.equal(f.opens(), 6);
  assert.equal(f.kick.mock.callCount(), 0);
});
