import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { groupFixture, logger, until } from '../testing/groups.js';
import { DeliveryQueue } from './delivery.js';
import { LiveTurnTracker } from './live-turns.js';
import { PatrolCoordinator } from './patrol.js';
import { IDLE_REMINDER_CANCELLED, type Delivery, type Message } from './rules.js';

async function fixture(t: TestContext) {
  const f = await groupFixture(t);
  await f.store.updateGroup(f.workspaceId, group => ({ ...group, patrol: { enabled: true, memberId: 'lead', intervalMinutes: 1 } }));
  f.states.set('lead', 'idle');
  f.states.set('worker', 'idle');
  const liveTurns = new LiveTurnTracker(), delivery = new DeliveryQueue(f.store, f.members, logger, undefined, { liveTurns });
  let now = Date.now();
  const patrol = new PatrolCoordinator(f.store, delivery, logger, { debounceMs: 5, now: () => now });
  t.after(() => { patrol.close(); delivery.close(); liveTurns.dispose(); });
  await patrol.onGroupChanged(f.workspaceId);
  const post = async (id: string, from: string, extra?: Partial<Message>) =>
    await f.store.append(await f.snapshot(), { type: 'message', from, text: id, mentions: [], rootUserMessageId: id, ...extra }, id) as Message;
  const sample = async () => {
    const snapshot = await f.snapshot(), endSeq = snapshot.events.at(-1)?.seq ?? 0;
    patrol.onSnapshot({ ...snapshot, endSeq, lastNonL2Seq: endSeq }, await f.members.liveStatuses(snapshot), false);
  };
  const scan = () => {
    now += 60_000;
    return patrol.trigger(f.workspaceId, '定时巡检', true);
  };
  return { ...f, delivery, patrol, liveTurns, post, sample, scan };
}

test('patrol wakes for member errors and shows the latest unpublished reply until the member posts', async t => {
  const f = await fixture(t);
  const ordinary = await f.post('Ordinary update', 'worker');
  await f.patrol.onGroupMessage(f.workspaceId, ordinary);
  f.states.set('worker', 'running');
  await f.sample();
  f.states.set('worker', 'idle');
  await f.sample();
  f.patrol.onSessionEvent({ sessionId: 'worker', event: { type: 'turn-completed',
    result: { accepted: true, complete: true, messageId: 'normal-turn', nativeSessionId: 'worker' } } });
  f.patrol.onSessionEvent({ sessionId: 'worker', event: { type: 'session-closed' } });
  await delay(30);
  assert.equal(f.sent.length, 0);

  for (const [id, memberId, preview] of [['old', 'worker', 'Earlier tail'], ['new', 'worker', '新'.repeat(180)], ['self', 'lead', 'Lead tail']]) {
    f.liveTurns.addNotice(f.workspaceId, { id, memberId, preview, text: preview, ts: ordinary.ts, afterSeq: ordinary.seq });
  }
  f.patrol.onSessionEvent({ sessionId: 'worker', event: { type: 'turn-failed', messageId: 'failed-turn', error: 'Adapter stopped' } });
  await until(() => f.sent.length === 1);
  assert.match(f.sent[0].text, /\[成员最近未入群尾句摘要\]\n- worker：新{159}…\n/u);
  assert.doesNotMatch(f.sent[0].text, /Earlier tail|Lead tail/);

  await f.patrol.onGroupMessage(f.workspaceId, await f.post('Worker reported', 'worker'));
  f.states.set('worker', 'unknown');
  await f.sample();
  await until(() => f.sent.length === 2);
  assert.match(f.sent[1].text, /worker.*状态待确认/u);
  assert.doesNotMatch(f.sent[1].text, /成员最近未入群尾句摘要/u);
});

test('a periodic patrol consumes the same event as a pending debounce only once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  await f.sample();
  f.states.set('worker', 'error');
  await f.sample();
  f.states.set('worker', 'idle');
  const trigger = t.mock.method(f.patrol, 'trigger');
  assert.equal(await f.scan(), true);
  t.mock.timers.tick(10);
  assert.equal(trigger.mock.callCount(), 1);
  assert.equal(f.sent.length, 1);
});

test('periodic patrol wakes only for actionable backlog, unresolved deliveries and L1 alerts', async t => {
  const f = await fixture(t);
  const work = await f.post('Work awaiting delivery', 'user');
  const receipt = async (messageId: string, to: string, status: Delivery['status'], reason?: string) =>
    f.store.append(await f.snapshot(), { type: 'delivery', messageId, to, auto: false, status, reason });
  assert.equal(await f.scan(), false);
  await receipt(work.id, 'worker', 'queued');
  f.states.set('worker', 'running');
  assert.equal(await f.scan(), false);
  f.states.set('worker', 'idle');
  assert.equal(await f.scan(), true);
  assert.match(f.sent[0].text, /1 条待投递[\s\S]*Work awaiting delivery/);

  for (const reason of [IDLE_REMINDER_CANCELLED, 'TASK_SUPERSEDED', 'MEMBER_DISABLED']) {
    await receipt(work.id, 'worker', 'failed', reason);
    assert.equal(await f.scan(), false);
  }
  await receipt(work.id, 'worker', 'failed', 'Adapter refused the message');
  assert.equal(await f.scan(), true);
  assert.match(f.sent.at(-1)!.text, new RegExp(`worker #${work.seq} 投递失败：Adapter refused the message`));
  assert.equal(await f.scan(), false);

  const key = f.members.key(f.workspaceId, 'worker');
  for (const [reason, inFlight] of [['SENDING', f.delivery.sending], ['STEER_SENDING', f.delivery.steering]] as const) {
    await receipt(work.id, 'worker', 'unverified', reason);
    inFlight.add(key);
    assert.equal(await f.scan(), false);
    inFlight.delete(key);
  }
  await receipt(work.id, 'worker', 'unverified', 'Delivery was not confirmed');
  assert.equal(await f.scan(), true);
  assert.match(f.sent.at(-1)!.text, new RegExp(`worker #${work.seq} 投递待核实：Delivery was not confirmed`));
  assert.equal(await f.scan(), false);
  await receipt(work.id, 'worker', 'delivered', 'MEMBER_CONFIRMED');
  assert.equal(await f.scan(), false);

  const direct = await f.post('direct', 'system', { xIdleWatch: { cycleId: 'direct', level: 1 }, mentions: ['lead'] });
  await receipt(direct.id, 'lead', 'delivered');
  assert.equal(await f.scan(), false);
  await f.post('Member delivery is stalled', 'system', { xIdleWatch: { cycleId: 'stalled', level: 1 } });
  assert.equal(await f.scan(), true);
  assert.match(f.sent.at(-1)!.text, /Member delivery is stalled/);
  assert.doesNotMatch(f.sent.at(-1)!.text, /投递失败与待核实/);
  assert.equal(await f.scan(), false);
});
