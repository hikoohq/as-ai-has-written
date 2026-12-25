import { strict as assert } from 'node:assert';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT } from '@hikoo-core/ai-law-contracts';
import { removeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { Chat } from './chat.js';
import type { Escalation, IdleWatcher } from './idle-watch.js';
import { IDLE_REMINDER_CANCELLED, idleWatchNotice, isValidRoot, pair } from './rules.js';
import { appendTeamSummary } from './secretary-h5.js';
import { deferred, group, groupFixture, logger, stamp, until } from '../testing/groups.js';

const lane = (id: string) => ({ id, name: id + ' lane', memberIds: [id] });
const scanLanes = (watch: IdleWatcher, { workspaceId, members }: Awaited<ReturnType<typeof groupFixture>>) =>
  watch['check'](workspaceId, async () => ({ sessions: await members.listSessions(), versions: members.captureVersions() }));

test('a missing workspace clears scan state and logs again only after recovery', async t => {
  const f = await groupFixture(t, { ...group, idleWatch: { mode: 'lanes', lanes: [lane('lead')] } });
  const { workspaceId, root } = f;
  f.states.set('lead', 'idle');
  const cleared: string[] = [];
  const watch = f.watch({ onUserAlert: id => cleared.push(id) });
  await scanLanes(watch, f);
  await scanLanes(watch, f);
  await until(() => watch['laneScans'].has(workspaceId) && !watch['inFlight'].has(workspaceId));
  watch['userAlerts'].set(workspaceId, 'pending-alert');
  const error = t.mock.method(logger, 'error');
  const scan = () => watch['checkWorkspace'](workspaceId, async () => undefined);
  const missing = root + '-missing';
  await rename(root, missing);
  for (let attempt = 0; attempt < 3; attempt++) await scan();
  assert.deepEqual([error.mock.callCount(), watch['laneScans'].has(workspaceId), cleared], [1, false, [workspaceId]]);

  await rename(missing, root);
  await scan();
  await rename(root, missing);
  await scan();
  assert.equal(error.mock.callCount(), 2);
});

test('a sweep forgets the scan and alert for an unregistered workspace', async t => {
  const f = await groupFixture(t, { ...group, idleWatch: { mode: 'lanes', lanes: [lane('lead')] } });
  const { workspaceId } = f;
  f.states.set('lead', 'idle');
  const cleared: string[] = [];
  const watch = f.watch({ onUserAlert: id => cleared.push(id) });
  await scanLanes(watch, f);
  await scanLanes(watch, f);
  await until(() => watch['laneScans'].has(workspaceId) && !watch['inFlight'].has(workspaceId));
  watch['userAlerts'].set(workspaceId, 'pending-alert');
  watch['lastErrors'].set(workspaceId, { message: 'Earlier scan error', seenDuringCheck: true });
  await removeResource(f.store.home, 'workspace', workspaceId);
  watch['sweep']();
  await until(() => cleared.length > 0);
  assert.deepEqual([watch['laneScans'].has(workspaceId), watch['userAlerts'].has(workspaceId), watch['lastErrors'].has(workspaceId), cleared],
    [false, false, false, [workspaceId]]);
});

test('lanes isolate activity, skip stopped members, batch L1 and cover the whole-team L2', async t => {
  const f = await groupFixture(t, { ...group, members: [...group.members, { ...group.members[0], id: 'off' }],
    idleWatch: { mode: 'lanes', leadMinutes: 1, escalateMinutes: 2, lanes: ['lead', 'worker', 'reader', 'off'].map(lane) } });
  f.states.set('lead', 'idle'); f.states.set('worker', 'idle'); f.states.set('reader', 'running');
  const call = f.store.host.callCapability.bind(f.store.host), batches: number[] = [];
  t.mock.method(f.store.host, 'callCapability', async (capability: string, method: string, params: Document) => {
    if (method === 'harness.send') batches.push(f.delivery.activeReminderDelivery.get(f.members.key(f.workspaceId, 'lead'))?.size ?? 0);
    return call(capability, method, params);
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const alertChanged = t.mock.fn<(workspaceId: string, alert?: { escalatedId: string }) => void>();
  const watch = f.watch({ onUserAlert: alertChanged });
  const notices = async () => (await f.snapshot()).events.flatMap(event => idleWatchNotice(event) ?? []);
  await scanLanes(watch, f); now += 30_000;
  await watch.notifyActivity(f.workspaceId, undefined, ['worker']); await scanLanes(watch, f);
  now += 30_001; await scanLanes(watch, f);
  assert.deepEqual((await notices()).map(n => n.level === 1 && n.laneId), ['lead']);
  f.states.set('reader', 'idle');
  await watch.notifyActivity(f.workspaceId, undefined, ['lead']); await scanLanes(watch, f);
  now += 60_001; await scanLanes(watch, f); await until(() => batches.includes(3));
  now += 60_001; await scanLanes(watch, f);
  assert.deepEqual((await notices()).map(n => n.level === 1 ? n.laneId : n.level), ['lead', 'lead', 'worker', 'reader', 2]);
  const [alert] = await watch.alerts([{ workspaceId: f.workspaceId, name: group.name, rootPath: f.root }]);
  assert.equal(alertChanged.mock.calls[0]?.arguments[1]?.escalatedId, alert.escalatedId);
  await watch.dismiss({ workspaceId: f.workspaceId, escalatedId: alert.escalatedId });
  await scanLanes(watch, f);
  assert.deepEqual(alertChanged.mock.calls.slice(1).map(call => call.arguments), [[f.workspaceId]]);
});
test('warm scans only read new work and repeat reminders once the last round has left the queue', async t => {
  const f = await groupFixture(t, { ...group, idleWatch: { mode: 'lanes', lanes: ['lead', 'worker'].map(lane) } });
  const project = await f.store.project(f.workspaceId), inspect = f.store.inspectEvents.bind(f.store); let reads = 0;
  t.mock.method(f.store, 'inspectEvents', ((p, read) => inspect(p, (log, load) => read(log, row => { reads++; return load(row); }))) satisfies typeof inspect);
  f.states.set('lead', 'idle'); f.states.set('worker', 'idle'); const watch = f.watch();
  const lanes = async () => JSON.parse(await readFile(join(f.root, '.hikoo', 'messages', 'idle-watch.json'), 'utf8'))?.lanes;
  const send = (id: string) => f.store.appendEvent(project, { type: 'message', from: 'user', text: id, mentions: ['worker'], rootUserMessageId: id }, id);
  await until(() => lanes().then(Boolean, () => false)); const before = await lanes(); await send('warm'); await scanLanes(watch, f);
  const warm = await lanes(); reads = 0; await scanLanes(watch, f); assert.equal(reads, 0);
  await send('new'); await scanLanes(watch, f); const after = await lanes();
  assert.deepEqual([reads, after.lead.cycleId, after.worker.cycleId === warm.worker.cycleId], [1, before.lead.cycleId, false]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); f.states.set('lead', 'running');
  const advance = async () => { t.mock.timers.tick(120_001); await scanLanes(watch, f); };
  const first = after.worker.cycleId + '-lead', second = first + '-2';
  await advance(); await advance();
  assert.deepEqual([(await lanes()).worker.reminderCount, (await f.receipts()).get(pair(first, 'lead'))?.status], [1, 'queued']);
  const receipt = { type: 'delivery' as const, messageId: first, to: 'lead', auto: false };
  await f.store.appendEvent(project, { ...receipt, status: 'unverified', reason: 'SENDING' });
  await advance(); assert.equal((await lanes()).worker.reminderCount, 1);
  await f.store.appendEvent(project, { ...receipt, status: 'delivered' });
  await f.chat.tool('configure_group', { idleWatch: { laneRepeatMinutes: 0 } }, f.caller('lead'));
  await advance(); assert.equal((await lanes()).worker.reminderCount, 1);
  await f.store.updateGroup(f.workspaceId, current => ({ ...current, idleWatch: { ...current.idleWatch, laneRepeatMinutes: undefined } }));
  await advance(); const { reminderCount, lastRemindedAt } = (await lanes()).worker;
  assert.deepEqual([reminderCount, lastRemindedAt], [2, Date.now()]);
  await watch.notifyActivity(f.workspaceId, undefined, ['worker']);
  const cancelled = (await f.receipts()).get(pair(second, 'lead'));
  assert.deepEqual([cancelled?.status, cancelled?.reason, (await lanes())?.worker], ['failed', IDLE_REMINDER_CANCELLED, undefined]);
});

test('a secretary-handled L2 idle escalation also opens and resolves a notification', async t => {
  const f = await groupFixture(t, { ...group, secretaryId: 'chief', members: [group.members[0]],
    idleWatch: { enabled: true, mode: 'lanes', leadMinutes: 1, escalateMinutes: 2, lanes: [lane('lead')] } });
  f.states.set('lead', 'idle');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dispatched: Escalation[] = [];
  const alertChanged = t.mock.fn<(workspaceId: string, alert?: { escalatedId: string }) => void>();
  const watch = f.watch({ onUserAlert: alertChanged, onEscalateToSecretary: async escalation =>
    ({ accepted: true, start: () => { dispatched.push(escalation); } }) });
  await scanLanes(watch, f);
  t.mock.timers.tick(60_001);
  await scanLanes(watch, f);
  t.mock.timers.tick(60_001);
  await scanLanes(watch, f);
  assert.equal(dispatched.length, 1);
  assert.equal(alertChanged.mock.calls[0]?.arguments[1]?.escalatedId, dispatched[0].escalatedId);
  await watch.notifyActivity(f.workspaceId);
  assert.deepEqual(alertChanged.mock.calls.slice(1).map(call => call.arguments), [[f.workspaceId]]);
});

test('a queued message to a stopped lead does not enqueue a reminder to that lead', async t => {
  for (const decision of ['absent', 'refused', 'accepted'] as const) {
    const secretaryId = decision === 'absent' ? undefined : 'chief';
    const f = await groupFixture(t, { ...group, secretaryId });
    f.states.set('worker', 'idle');
    const project = await f.store.project(f.workspaceId);
    await f.store.appendEvent(project, { type: 'message', from: 'user', text: 'Request', mentions: [], rootUserMessageId: 'request' }, 'request');
    await f.store.appendEvent(project, { type: 'message', from: 'worker', text: 'Please review', mentions: ['lead'],
      rootUserMessageId: 'request', handledMessageId: 'request' }, 'review');
    await f.store.appendEvent(project, { type: 'delivery', messageId: 'review', to: 'lead', auto: true, status: 'queued' });
    const dispatched: unknown[] = [];
    const alerts = t.mock.fn<NonNullable<NonNullable<ConstructorParameters<typeof IdleWatcher>[3]>['onUserAlert']>>();
    const watcher = f.watch({ stalledMinutes: 0, onUserAlert: alerts, onEscalateToSecretary: async escalation => ({ accepted: decision === 'accepted',
      start: () => { dispatched.push(escalation); } }) });
    await scanLanes(watcher, f);
    await scanLanes(watcher, f);
    const { events } = await f.snapshot();
    const reminders = events.filter(row => row.type === 'message' && row.from === 'system');
    assert.deepEqual(reminders.map(row => row.type === 'message' && row.mentions), decision === 'accepted' ? [] : [[]]);
    assert.equal(dispatched.length, decision === 'accepted' ? 1 : 0);
    assert.equal(events.filter(row => row.type === 'delivery' && row.status === 'queued' && row.to === 'lead').length, 1);
    assert.equal(alerts.mock.callCount(), 1, decision);
    const [workspaceId, alert, scope] = alerts.mock.calls[0].arguments;
    assert.deepEqual([workspaceId, scope], [f.workspaceId, 'stalled:lead']);
    assert.match(alert!.summary!, /lead（未启动，1 条待投递）/);
    if (decision === 'accepted') assert.match(alert!.escalatedId, /-escalation$/);
    else assert.equal(alert!.escalatedId, reminders[0].id);
    f.states.set('lead', 'idle');
    await scanLanes(watcher, f);
    assert.deepEqual(alerts.mock.calls.slice(1).map(call => call.arguments), [[f.workspaceId, undefined, 'stalled:lead']]);
  }
});

test('an exited member with queued work reminds the lead and then escalates once', async t => {
  const f = await groupFixture(t, { ...group, secretaryId: 'chief', idleWatch: { enabled: false, leadMinutes: 1, escalateMinutes: 2 } });
  f.states.set('lead', 'idle');
  f.states.set('worker', 'exited');
  t.mock.method(f.delivery, 'kick', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const escalations: Escalation[] = [];
  const alerts = t.mock.fn<(workspaceId: string, alert?: { escalatedId: string }) => void>();
  const watch = f.watch({ stalledMinutes: 3, onUserAlert: alerts, onEscalateToSecretary: async escalation =>
    ({ accepted: true, start: () => { escalations.push(escalation); } }) });
  const project = await f.store.project(f.workspaceId);
  await f.store.appendEvent(project, { type: 'message', from: 'user', text: 'Pending', mentions: ['worker'], rootUserMessageId: 'pending' }, 'pending');
  await f.store.appendEvent(project, { type: 'delivery', messageId: 'pending', to: 'worker', auto: false, status: 'queued' });
  const reminders = async () => (await f.snapshot()).events.filter(row => row.type === 'message' && row.id.startsWith('stalled-'));
  await scanLanes(watch, f);
  assert.deepEqual(await reminders(), []);
  t.mock.timers.tick(180_000);
  await scanLanes(watch, f);
  const [reminder, ...duplicates] = await reminders();
  assert.ok(reminder?.type === 'message');
  assert.deepEqual(duplicates, []);
  assert.match(reminder.text, /成员投递滞留 · worker（已退出，1 条待投递）/u);
  assert.deepEqual(reminder.mentions, ['lead']);
  assert.equal((await f.receipts()).get(pair(reminder.id, 'lead'))?.status, 'queued');
  assert.deepEqual(escalations, []);
  t.mock.timers.tick(120_000);
  await scanLanes(watch, f);
  await scanLanes(watch, f);
  assert.deepEqual(escalations.map(({ secretaryId, escalatedId, stalled, blockedSummary }) => [secretaryId, escalatedId, stalled, blockedSummary]),
    [['chief', reminder.id + '-escalation', true, 'worker（已退出，1 条待投递）']]);
  assert.equal(alerts.mock.calls[0]?.arguments[1]?.escalatedId, reminder.id + '-escalation');
  f.states.set('worker', 'idle');
  await scanLanes(watch, f);
  assert.equal(alerts.mock.callCount(), 2);
  assert.equal(alerts.mock.calls[1].arguments[1], undefined);
});

test('a delivery settled during secretary preparation cannot open a stale stall notice', { timeout: 5_000 }, async t => {
  const f = await groupFixture(t, { ...group, secretaryId: 'chief', idleWatch: { enabled: false } });
  const entered = deferred(), prepared = deferred(), start = t.mock.fn(), alert = t.mock.fn();
  t.after(() => prepared.resolve());
  const watch = f.watch({ stalledMinutes: 0, onUserAlert: alert, onEscalateToSecretary: async () => {
    entered.resolve();
    await prepared.promise;
    return { accepted: true, start };
  } });
  const project = await f.store.project(f.workspaceId);
  await f.store.appendEvent(project, { type: 'message', from: 'user', text: 'Pending work', mentions: ['lead'], rootUserMessageId: 'pending' }, 'pending');
  const receipt = { type: 'delivery' as const, messageId: 'pending', to: 'lead', auto: false };
  await f.store.appendEvent(project, { ...receipt, status: 'queued' });
  const scan = scanLanes(watch, f);
  await entered.promise;
  await f.store.appendEvent(project, { ...receipt, status: 'delivered' });
  prepared.resolve();
  await scan;
  assert.equal(start.mock.callCount(), 0);
  assert.equal(alert.mock.callCount(), 0);
});

test('a quota-blocked lane remains quiet while a healthy lane can remind', async t => {
  const f = await groupFixture(t, { ...group, idleWatch: { mode: 'lanes', leadMinutes: 1, escalateMinutes: 4,
    lanes: ['worker', 'reader'].map(lane) } }, { worker: 'budget' });
  for (const memberId of ['lead', 'worker', 'reader']) f.states.set(memberId, 'idle');
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: 'gateway', scopeId: 'budget', snapshot: {
    scope: 'gateway', scopeId: 'budget', state: 'exhausted', source: 'adapter-query', checkedAt: stamp,
  } });
  const { messageId } = await f.send({ text: 'Pending on quota', mentions: ['worker'] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const watcher = f.watch();
  await scanLanes(watcher, f);
  now += 61_000;
  await scanLanes(watcher, f);
  const { events } = await f.snapshot();
  assert.deepEqual(events.flatMap(row => {
    const notice = idleWatchNotice(row);
    return notice?.level === 1 ? [notice.laneId] : [];
  }), ['reader']);
  assert.equal((await f.receipts()).get(pair(messageId, 'worker'))?.status, 'queued');
});
test('a lead reporting to a secretary after an L1 reminder clears the idle cycle', async t => {
  const f = await groupFixture(t, { ...group, secretaryId: 'primary',
    idleWatch: { mode: 'lanes', leadMinutes: 1, escalateMinutes: 3, lanes: [lane('lead')] } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.states.set('lead', 'idle');
  const watch = f.watch(), chat = new Chat(f.store, f.delivery, f.chat.pluginId, watch);
  const lanes = async () => JSON.parse(await readFile(join(f.root, '.hikoo', 'messages', 'idle-watch.json'), 'utf8'))?.lanes;
  await scanLanes(watch, f);
  now += 60_001;
  await scanLanes(watch, f);
  const reminder = (await f.snapshot()).events.find(event => idleWatchNotice(event)?.level === 1);
  assert.ok(reminder);
  await f.deliveredPrompt(reminder.id, 'lead');
  await chat.tool('ack_message', { messageId: reminder.id }, f.caller('lead'));
  assert.ok((await lanes()).lead);
  await chat.tool('send_message', { text: 'Milestone reached', handledMessageId: reminder.id, mentions: ['secretary'] }, f.caller('lead'));
  assert.equal((await lanes())?.lead, undefined);
});
test('only Lead can configure lanes, removal prunes them, and team decisions wake Lead', async t => {
  const f = await groupFixture(t, { ...group, idleWatch: { enabled: false, leadMinutes: 3, escalateMinutes: 8 } });
  const configure = (tool: string, args: Document, who = 'lead') => f.chat.tool(tool, args, f.caller(who));
  const set = (args: Document, who?: string) => configure('set_idle_watch_lanes', args, who);
  await assert.rejects(set({ lanes: [] }, 'worker'), { code: 'FORBIDDEN' });
  for (const lanes of [[lane('missing')], [lane('worker'), lane('worker')]]) await assert.rejects(set({ lanes }), { code: 'INVALID_ARGUMENT' });
  await set({ mode: 'lanes', lanes: [{ ...lane('worker'), memberIds: ['worker', 'worker'] }] });
  await f.chat.tool('stop_member', { memberId: 'worker', remove: true }, f.caller('lead'));
  const result = await f.chat.tool('list_members', {}, f.caller('lead')) as { idleWatch: Document };
  assert.deepEqual(result.idleWatch, { enabled: false, mode: 'lanes', leadMinutes: 3, escalateMinutes: 8, lanes: [{ ...lane('worker'), memberIds: [] }] });
  assert.deepEqual(await set({ lanes: [] }), { idleWatch: { enabled: false, mode: 'lanes', leadMinutes: 3, escalateMinutes: 8 } });
  await assert.rejects(configure('configure_group', { workspaceId: 'elsewhere' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(configure('configure_group', { name: 'Other' }, 'reader'), { code: 'FORBIDDEN' });
  const nextPatrol = { memberId: 'reader', intervalMinutes: 5 };
  await configure('configure_group', { patrol: nextPatrol }); await configure('configure_member', { memberId: 'reader', role: 'Review', disabled: true });
  const { patrol, members } = (await f.snapshot()).group; assert.deepEqual([patrol, members.find(m => m.id === 'reader')?.role], [nextPatrol, 'Review']);
  await f.store.updateGroup(f.workspaceId, current => ({ ...current, leadFullControl: false }));
  for (const [tool, option] of [['configure_member', 'remove'], ['start_member', 'enable'], ['stop_member', 'disable'], ['stop_member', 'remove']])
    await assert.rejects(configure(tool, { memberId: 'reader', [option]: true }), { details: { code: 'LEAD_FULL_CONTROL_DISABLED' } });
  f.states.set('lead', 'idle'); const idleWatch = f.watch();
  const approval = { id: 'plan', kind: 'team-plan' as const, status: 'approved' as const, workspaceId: f.workspaceId,
    groupName: group.name, createdAt: stamp, result: { addedMembers: ['reader'] } };
  await appendTeamSummary({ ...f, idleWatch }, approval);
  const message = (await f.snapshot()).events.find(event => event.type === 'message')!; assert.ok(isValidRoot(message, message.id));
  await until(async () => (await f.receipts()).get(pair(message.id, 'lead'))?.status === 'delivered');
  await f.chat.tool('send_message', { text: '安排后续工作' }, f.caller('lead'));
  await f.store.updateGroup(f.workspaceId, current => ({ ...current, lifecycle: 'paused' }));
  await appendTeamSummary({ ...f, idleWatch }, { ...approval, status: 'rejected' }); assert.equal((await f.receipts()).size, 1);
});
