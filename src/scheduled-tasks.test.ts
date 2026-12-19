import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChannelBridge } from './channel-bridge.js';
import { Members } from './members.js';
import { deliveries, pair, type Message } from './rules.js';
import { SecretaryItemStore, type SecretaryChatEntry } from './secretary-store.js';
import { MAX_ACTIVE_SCHEDULED_TASKS, ScheduledTasksService, type ScheduledTasksDeps, type ScheduledTaskHost,
  type ScheduledTaskRecord } from './scheduled-tasks.js';
import { deferred, fixtureMcp, groupCaller, groupFixture, logger, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';

const baseTime = Date.UTC(2026, 0, 1);
const minute = 60_000;
const secretary = { kind: 'secretary', secretaryId: 'writer' } as const;
const group = { kind: 'group', workspaceId: 'project' } as const;
const actor = { actorId: 'writer' };
const member = { actorId: 'worker', validMemberIds: new Set(['lead', 'worker']) };

async function fixture(t: TestContext, triggerGroup: ScheduledTasksDeps['triggerGroup'] = async () => 'delivered') {
  const dir = await mkdtemp(join(tmpdir(), 'hikoo-schedules-'));
  const file = (host: ScheduledTaskHost) => host.kind === 'secretary'
    ? join(dir, 'Users', 'alice', '.hikoo', 'secretary', 'items', host.secretaryId, 'schedules.json')
    : join(dir, 'workspace', host.workspaceId, '.hikoo', 'schedules.json');
  let now = baseTime;
  const secretaryTurns = t.mock.fn<ScheduledTasksDeps['triggerSecretary']>(async () => 'delivered');
  const groupTurns = t.mock.fn(triggerGroup);
  const resolveFile = t.mock.fn<ScheduledTasksDeps['resolveFile']>(async host => file(host));
  const deps: ScheduledTasksDeps = {
    resolveFile, listBootHosts: async () => [secretary, group],
    triggerSecretary: secretaryTurns, triggerGroup: groupTurns, logger, now: () => now,
  };
  const services: ScheduledTasksService[] = [];
  const start = () => {
    const service = new ScheduledTasksService(deps);
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) service.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { start, file, secretaryTurns, groupTurns, resolveFile, advance: (ms: number) => { now += ms; } };
}

test('scheduled tools persist private per-host records and enforce the timing, capacity and actor contracts', async t => {
  const f = await fixture(t), service = f.start();
  for (const input of [
    { prompt: 'missing time' },
    { prompt: 'two times', delayMinutes: 1, intervalMinutes: 1 },
    { prompt: 'too early', runAt: new Date(baseTime + 500).toISOString() },
    { prompt: 'too frequent', intervalMinutes: 0.5 },
    { prompt: 'a'.repeat(2001), delayMinutes: 1 },
    { prompt: 'once', delayMinutes: 1, maxRuns: 2 },
  ]) await assert.rejects(async () => service.schedule(secretary, input, actor), { code: 'INVALID_ARGUMENT' });

  const scheduled = await service.schedule(secretary, { prompt: 'Send a reminder', delayMinutes: 1.5 }, actor);
  assert.equal(scheduled.nextRunAt, new Date(baseTime + 90_000).toISOString());
  assert.equal(f.secretaryTurns.mock.callCount(), 0);
  if (process.platform !== 'win32') assert.equal((await stat(f.file(secretary))).mode & 0o777, 0o600);
  const interval = await service.schedule(group, { prompt: 'Check progress', intervalMinutes: 1, maxRuns: 2 }, member);
  const rows = JSON.parse(await readFile(f.file(group), 'utf8')) as ScheduledTaskRecord[];
  assert.deepEqual(rows.map(row => [row.id, row.targetMemberId, row.status]), [[interval.taskId, 'worker', 'active']]);
  await assert.rejects(async () => service.schedule(group, { prompt: 'Other seat', delayMinutes: 1, targetMemberId: 'lead' }, member),
    { code: 'FORBIDDEN', details: { code: 'SCHEDULED_TASK_FORBIDDEN' } });
  await assert.rejects(service.cancel(group, interval.taskId, { actorId: 'other' }), { code: 'FORBIDDEN' });
  const delegated = await service.schedule(group, { prompt: 'Delegated check', delayMinutes: 2, targetMemberId: 'worker' },
    { ...member, actorId: 'lead', isLead: true });
  assert.equal(delegated.targetMemberId, 'worker');
  assert.deepEqual(await service.cancel(group, interval.taskId, { actorId: 'lead', isLead: true }),
    { taskId: interval.taskId, cancelled: true, status: 'cancelled' });
  await assert.rejects(service.cancel(secretary, interval.taskId, actor), { details: { code: 'SCHEDULED_TASK_NOT_FOUND' } });

  await Promise.all(Array.from({ length: MAX_ACTIVE_SCHEDULED_TASKS - 1 }, () =>
    service.schedule(secretary, { prompt: 'Pending', delayMinutes: 2 }, actor)));
  await assert.rejects(service.schedule(secretary, { prompt: 'Beyond limit', delayMinutes: 2 }, actor),
    { details: { code: 'SCHEDULED_TASK_LIMIT_REACHED' } });
  assert.equal((await service.list(secretary)).activeCount, MAX_ACTIVE_SCHEDULED_TASKS);
});

test('restart delivers within the grace window once and advances expired interval work without replay', async t => {
  const f = await fixture(t), before = f.start();
  const fresh = await before.schedule(secretary, { prompt: 'within grace', runAt: new Date(baseTime + 12 * minute).toISOString() }, actor);
  const missed = await before.schedule(secretary, { prompt: 'out of grace', delayMinutes: 1 }, actor);
  const repeat = await before.schedule(group, { prompt: 'periodic', intervalMinutes: 1, maxRuns: 2 }, member);
  before.dispose();
  f.advance(13 * minute);
  const after = f.start();
  await after.bootstrap();
  await until(async () => {
    const { tasks } = await after.list(secretary, true);
    return tasks.some(row => row.id === fresh.taskId && row.status === 'completed') &&
      tasks.some(row => row.id === missed.taskId && row.status === 'cancelled') &&
      (await after.list(group)).tasks[0]?.nextRunAt === new Date(baseTime + 14 * minute).toISOString();
  });
  assert.deepEqual(f.secretaryTurns.mock.calls.map(call => call.arguments[1].id), [fresh.taskId]);
  assert.equal(f.groupTurns.mock.callCount(), 0);

  const entered = deferred(), finish = deferred<'busy'>();
  f.groupTurns.mock.mockImplementationOnce(async () => { entered.resolve(); return finish.promise; });
  f.advance(minute);
  await after.reloadHost(group);
  await entered.promise;
  await after.reloadHost(group);
  assert.equal(f.groupTurns.mock.callCount(), 1);
  finish.resolve('busy');
  await until(async () => (await after.list(group)).tasks[0]?.nextRunAt === new Date(baseTime + 15 * minute).toISOString());
  for (const count of [1, 2]) {
    f.advance(minute);
    await after.reloadHost(group);
    await until(async () => (await after.list(group, true)).tasks.find(row => row.id === repeat.taskId)?.runCount === count);
  }
  assert.equal((await after.list(group, true)).tasks[0]?.status, 'completed');
});

test('pausing, removing, completing and disposing prevent already armed timers from dispatching', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t), service = f.start();
  const input = { prompt: 'Pending', delayMinutes: 1 };
  await service.schedule(group, input, member);
  await service.schedule(secretary, input, actor);
  service.disarmHost(group);
  service.disarmHost(secretary);
  f.advance(minute);
  t.mock.timers.tick(minute);
  await service.cancelHost(group);
  await service.reloadHost(secretary);
  service.dispose();
  t.mock.timers.tick(minute);
  assert.equal(f.groupTurns.mock.callCount() + f.secretaryTurns.mock.callCount(), 0);
  assert.equal((await service.list(group, true)).tasks[0]?.status, 'cancelled');
  assert.equal((await service.list(secretary)).activeCount, 1);
});

test('a transient schedule read failure leaves the host timer armed', async t => {
  const f = await fixture(t), service = f.start();
  const { taskId } = await service.schedule(group, { prompt: 'Recover this timer', delayMinutes: 1 }, member);
  f.advance(minute);
  await service.reloadHost(group);
  let failures = 2;
  f.resolveFile.mock.mockImplementation(async host => {
    if (failures > 0) { failures--; throw new Error('Temporary schedule read failure'); }
    return f.file(host);
  });
  await until(() => f.groupTurns.mock.callCount() === 1);
  assert.equal(f.groupTurns.mock.calls[0].arguments[1].id, taskId);
  await until(async () => (await service.list(group, true)).tasks[0]?.status === 'completed');
});

test('a running member skips recurring work and receives a queued one-shot after the turn', async t => {
  const group = await groupFixture(t);
  const call = group.store.host.callCapability, steer = t.mock.fn();
  t.mock.method(group.store.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    if (args[1] === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true } }];
    if (args[1] === 'harness.steer') { steer(); return { accepted: true, mode: 'native' }; }
    return call(...args);
  });
  group.states.set('lead', 'running');
  const f = await fixture(t, (workspaceId, task, isFlightActive) => group.chat.deliverScheduledTask(workspaceId, task, isFlightActive));
  const service = f.start(), host = { kind: 'group', workspaceId: group.workspaceId } as const, lead = { actorId: 'lead' };
  await service.schedule(host, { prompt: 'Check periodically', intervalMinutes: 1, maxRuns: 1 }, lead);
  await service.schedule(host, { prompt: 'Remind me once', delayMinutes: 1 }, lead);
  f.advance(minute);
  await service.reloadHost(host);
  await until(async () => {
    const { tasks } = await service.list(host, true);
    return tasks.some(row => row.scheduleType === 'once' && row.status === 'completed') &&
      tasks.some(row => row.scheduleType === 'interval' && row.runCount === 0 && row.nextRunAt === new Date(baseTime + 2 * minute).toISOString());
  });
  const { events } = await group.snapshot();
  const notice = events.find((row): row is Message => row.type === 'message' && row.text.includes('Remind me once'));
  assert.ok(notice);
  await group.chat.tool('read_unread', { ackSeq: notice.seq }, group.caller('lead'));
  assert.equal((await group.receipts()).get(pair(notice.id, 'lead'))?.status, 'queued');
  assert.equal(events.some(row => row.type === 'message' && row.text.includes('Check periodically')), false);
  assert.equal(steer.mock.callCount() + group.sent.length, 0);
  group.states.set('lead', 'idle');
  group.delivery.kick(group.workspaceId, 'lead');
  assert.match(await group.deliveredPrompt(notice.id, 'lead'), /Remind me once/);
});

test('cancelling a secretary task before the chat write leaves no notice or turn', { timeout: 6000 }, async t => {
  const f = await secretaryFixture(t, { writer: {} });
  const recordId = (await f.start('writer')).session.recordId!, append = SecretaryItemStore.prototype.appendChat;
  const release = deferred();
  let waiting = false, finished = false;
  t.mock.method(SecretaryItemStore.prototype, 'appendChat', async function (
    this: SecretaryItemStore, entry: SecretaryChatEntry, shouldWrite?: () => boolean,
  ) {
    if (entry.kind !== 'scheduled-task') return append.call(this, entry, shouldWrite);
    waiting = true;
    await release.promise;
    try { return await append.call(this, entry, shouldWrite); }
    finally { finished = true; }
  });
  const { taskId } = await f.tool<{ taskId: string }>(recordId, 'schedule_task',
    { prompt: 'Cancel before dispatch', runAt: new Date(Date.now() + 1100).toISOString() });
  try {
    await until(() => waiting);
    assert.deepEqual(await f.tool(recordId, 'cancel_scheduled_task', { taskId }), { taskId, cancelled: true, status: 'cancelled' });
  } finally { release.resolve(); }
  await until(() => finished);
  assert.equal((await f.state('writer')).chat.some(row => row.kind === 'scheduled-task'), false);
  assert.equal(f.called('harness.send').length, 0);
});

test('a recovered group timer queues a real delivery to the lead when the original target is disabled', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: baseTime });
  const f = await secretaryFixture(t), workspaceId = 'main';
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, members: [...secretaryGroup.members,
    { id: 'worker', name: 'Worker', role: 'Review', identity: 'worker' }] } });
  const call = <T>(tool: string, args: Record<string, unknown>, memberId = 'worker') =>
    fixtureMcp<T>(f.rpc, groupCaller(workspaceId, memberId), 'hikoo-group-chat', tool, args);
  await assert.rejects(call('schedule_task', { prompt: 'Off scope', delayMinutes: 1, targetMemberId: 'lead' }), { code: 'FORBIDDEN' });
  await call('schedule_task', { prompt: 'Review the project', delayMinutes: 1 });
  await f.rpc('members.setDisabled', { workspaceId, memberId: 'worker', disabled: true });
  t.mock.timers.tick(minute + 1);
  await f.reload();
  let notice: Message | undefined;
  await until(async () => {
    const page = await f.rpc<{ events: Parameters<typeof deliveries>[0] }>('chat.list', { workspaceId });
    notice = page.events.find((event): event is Message => event.type === 'message' && event.text.includes('Review the project'));
    return !!notice && deliveries(page.events).get(pair(notice.id, 'lead'))?.status === 'delivered';
  });
  assert.deepEqual(notice?.mentions, ['lead']);
  assert.equal(f.called('harness.send').filter(row => String(row.text).includes('Review the project')).length, 1);
  await call('schedule_task', { prompt: 'Expire after completion', delayMinutes: 1 }, 'lead');
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'completed' });
  const rows = JSON.parse(await readFile(join(f.root, '.hikoo', 'schedules.json'), 'utf8')) as ScheduledTaskRecord[];
  assert.deepEqual(rows.map(row => row.status), ['completed', 'cancelled']);
});

test('a secretary scheduled turn uses the existing outbound channel path and refuses background questions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: baseTime });
  const f = await secretaryFixture(t, { writer: {} });
  const recordId = (await f.start('writer')).session.recordId!, send = Members.prototype.call;
  const outbound = t.mock.method(ChannelBridge.prototype, 'onSecretaryMessage', () => {});
  const question = deferred<unknown>();
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Record<string, unknown>) {
    if (method !== 'harness.send' || !String(params?.text).includes('Check my deadline')) return send.call(this, method, params);
    return f.tool(recordId, 'ask_user', { questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }] })
      .then(result => {
        question.resolve(result);
        return { accepted: true, complete: true, text: 'Deadline checked.' };
      }, error => { question.resolve(error); throw error; });
  });
  await f.tool(recordId, 'schedule_task', { prompt: 'Check my deadline', delayMinutes: 1 });
  t.mock.timers.tick(minute + 1);
  await f.reload();
  await until(() => outbound.mock.calls.some(call => call.arguments[0] === 'writer' && call.arguments[1] === 'Deadline checked.'));
  assert.equal((await question.promise as { reason?: string }).reason, 'background_turn');
  assert.ok((await f.state('writer')).chat.some(row => row.kind === 'scheduled-task' && row.text === 'Check my deadline'));
});

test('workspace pause and archive retain future work, while removal disarms the host', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: baseTime });
  const f = await secretaryFixture(t, { writer: {} }), workspaceId = 'main';
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Record<string, unknown>) {
    return method === 'sessions.activeInWorkspace' ? Promise.resolve([...f.live.values()]) : call.call(this, method, params);
  });
  const schedule = (prompt: string) => fixtureMcp(f.rpc, groupCaller(workspaceId), 'hikoo-group-chat', 'schedule_task',
    { prompt, delayMinutes: 1 });
  const scheduleFile = join(f.root, '.hikoo', 'schedules.json');
  const tasks = async () => JSON.parse(await readFile(scheduleFile, 'utf8')) as ScheduledTaskRecord[];

  await schedule('deliver after pause');
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  t.mock.timers.tick(minute + 1);
  assert.equal((await tasks())[0].status, 'active');
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
  await until(async () => (await tasks())[0].status === 'completed');

  await schedule('retain across archive');
  await f.rpc('workspaces.setArchived', { workspaceId, archived: true, stopActive: true });
  assert.equal((await tasks())[1].status, 'active');
  await f.rpc('workspaces.setArchived', { workspaceId, archived: false });
  await f.rpc('groups.delete', { workspaceId });
  t.mock.timers.tick(minute + 1);
  await f.reload();
  assert.equal((await tasks())[1].status, 'active');
  assert.equal(f.called('harness.send').some(row => String(row.text).includes('retain across archive')), false);

  const recordId = (await f.start('writer')).session.recordId!;
  await f.tool(recordId, 'schedule_task', { prompt: 'retain while disabled', delayMinutes: 1 });
  await f.secretary('writer', 'configure', { enabled: false });
  const file = join(f.dir, 'items', 'writer', 'schedules.json');
  assert.equal((JSON.parse(await readFile(file, 'utf8')) as ScheduledTaskRecord[])[0].status, 'active');
  await f.secretary('writer', 'delete');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});
