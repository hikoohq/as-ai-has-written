import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChannelBridge } from './channel-bridge.js';
import { Members } from './members.js';
import { deliveries, pair, type Message } from './rules.js';
import { MAX_ACTIVE_SCHEDULED_TASKS, ScheduledTasksService, type ScheduledTasksDeps, type ScheduledTaskHost,
  type ScheduledTaskRecord } from './scheduled-tasks.js';
import { deferred, fixtureMcp, groupCaller, logger, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';

const baseTime = Date.UTC(2026, 0, 1);
const minute = 60_000;
const secretary = { kind: 'secretary', secretaryId: 'writer' } as const;
const group = { kind: 'group', workspaceId: 'project' } as const;
const actor = { actorId: 'writer' };
const member = { actorId: 'worker', validMemberIds: new Set(['lead', 'worker']) };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hikoo-schedules-'));
  const file = (host: ScheduledTaskHost) => host.kind === 'secretary'
    ? join(dir, 'Users', 'alice', '.hikoo', 'secretary', 'items', host.secretaryId, 'schedules.json')
    : join(dir, 'workspace', host.workspaceId, '.hikoo', 'schedules.json');
  let now = baseTime;
  const secretaryTurns = t.mock.fn<ScheduledTasksDeps['triggerSecretary']>(async () => 'delivered');
  const groupTurns = t.mock.fn<ScheduledTasksDeps['triggerGroup']>(async () => 'delivered');
  const deps: ScheduledTasksDeps = {
    resolveFile: async host => file(host), listBootHosts: async () => [secretary, group],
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
  return { start, file, secretaryTurns, groupTurns, advance: (ms: number) => { now += ms; } };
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
  service.removeHost(secretary);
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

test('workspace pause and archive retain future work, while removing a host cancels it', async t => {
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
  assert.equal((await tasks())[1].status, 'cancelled');

  const recordId = (await f.start('writer')).session.recordId!;
  await f.tool(recordId, 'schedule_task', { prompt: 'retain while disabled', delayMinutes: 1 });
  await f.secretary('writer', 'configure', { enabled: false });
  const file = join(f.dir, 'items', 'writer', 'schedules.json');
  assert.equal((JSON.parse(await readFile(file, 'utf8')) as ScheduledTaskRecord[])[0].status, 'active');
  await f.secretary('writer', 'delete');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});
