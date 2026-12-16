import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { failedPrecondition } from '@hikoo-core/ai-law-contracts';
import { fixtureHost, groupFixture } from '../testing/groups.js';
import { PLUGIN_ID } from './contract.js';
import { Members, type SessionSummary } from './members.js';

async function fixture(t: TestContext) {
  const { store, workspaceId } = await groupFixture(t);
  const target = { workspaceId, memberId: 'worker' };
  const sessions = new Map<string, SessionSummary>(), kick = t.mock.fn(), warn = t.mock.fn();
  let opens = 0, failure: Error | undefined;
  const members = new Members(store, fixtureHost((method, params) => {
    if (method === 'harness.listSessions') return [...sessions.values()];
    if (method === 'harness.closeSession') {
      const sessionId = String(params.sessionId);
      sessions.delete(sessionId);
      members.onSessionEvent({ sessionId, event: { type: 'session-closed' } });
    } else if (method === 'sessions.openMember') {
      const id = 'session-' + ++opens;
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
      const session: SessionSummary = { id, targetId: 'test-cli', nativeSessionId: id, status: { state: 'idle', nativeSessionId: id } };
      sessions.set(id, session);
      return { ...session, recordId: id, warnings: [] };
    } else return [];
  }), PLUGIN_ID, undefined, undefined, undefined, { busy: () => false, kick }, { warn });
  t.after(() => members.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return {
    store, workspaceId, kick, warn,
    opens: () => opens,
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
