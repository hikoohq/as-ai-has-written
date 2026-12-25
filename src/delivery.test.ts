import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os = require('node:os');
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, failedPrecondition, HARNESS_STEER_REASONS, timeoutError, unavailable, type GatewayQuotaSnapshot, type HarnessTurnResult, type QuotaScopeKind, type QuotaSource, type QuotaState } from '@hikoo-core/ai-law-contracts';
import { readGroup, readSessionIndex, readWorkspaceFile, resolveSandboxPolicy, workspacePaths, writeGroup, writeResource, writeSessionIndex, writeWorkspaceFile, type Document, type GroupEvent, type WorkspaceSandboxPolicy } from '@hikoo-core/ai-scroll-spec';
import { readJsonFile, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { groupImageScope, uploadImage } from './attachments.js';
import { BoundaryApprovals, type BoundaryApprovalRecord } from './boundary-approvals.js';
import type { Chat } from './chat.js';
import type { readMemberContextView } from './context.js';
import { PLUGIN_ID } from './contract.js';
import { LiveTurnTracker, type UnreportedTurnNotice } from './live-turns.js';
import { Members } from './members.js';
import { asAiHasWrittenPlugin } from './plugin.js';
import { writeProgressPatch } from './progress.js';
import { deliveries, pair, route, teamPrompt, USER_QUEUE_CANCELLED, type Message } from './rules.js';
import { DEFAULT_HANDOFF_TIMEOUT_MS, SessionAutoRotator } from './session-rotation.js';
import { GroupStore, patrolSettings } from './store.js';
import { Secretary } from './secretary.js';
import { capabilityStub, deferred, fixtureContext, fixturePlugin, groupCaller, groupFixture, group, pngUpload, secretaryFixture, secretaryGroup, stamp, until } from '../testing/groups.js';

function emitQuota(f: Awaited<ReturnType<typeof groupFixture>>, scope: QuotaScopeKind, scopeId: string, state: QuotaState, resetsAt?: string,
  source: QuotaSource = 'harness-event', usedPercent?: number, windowKey = '5h') {
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope, scopeId, snapshot: { scope, scopeId, state, checkedAt: stamp, source, resetsAt,
    ...(usedPercent !== undefined && { windows: [{ key: windowKey, usedPercent, resetsAt }] }) } });
}
function stubCapabilities(t: TestContext, { store: { host } }: Awaited<ReturnType<typeof groupFixture>>, stubs: Record<string, (p: Document) => unknown>) {
  const original = host.callCapability.bind(host);
  return t.mock.method(host, 'callCapability', capabilityStub((method, params, capability, pluginId) =>
    stubs[method] ? stubs[method](params) : original(capability, method, params, { pluginId })));
}
function quotaAlertContext(t: TestContext) {
  const context = new AsyncLocalStorage<boolean>(), notify = Secretary.prototype.notifyQuotaAlert;
  const warning = t.mock.method(Secretary.prototype, 'notifyQuotaAlert', function (this: Secretary, ...args: Parameters<Secretary['notifyQuotaAlert']>) {
    return context.run(true, () => notify.apply(this, args));
  });
  return { context, warning };
}

test('withdrawing one group recipient keeps the other delivery and narrows the draft', async t => {
  const f = await groupFixture(t);
  f.open('lead');
  f.open('worker');
  f.states.set('worker', 'running');
  const workerPart = { to: ['worker'], text: 'Worker draft' };
  const { messageId } = await f.send({ text: 'Shared request',
    parts: [{ to: ['lead'], text: 'Lead draft' }, workerPart], busyMode: 'queue' });
  await f.deliveredPrompt(messageId, 'lead');
  const { message } = await f.chat.cancelQueued({ workspaceId: f.workspaceId, messageId, to: 'worker' });
  assert.deepEqual(message.mentions, ['worker']);
  assert.deepEqual([message.text, message.parts], ['Shared request', [workerPart]]);
  const receipt = await f.receipts();
  assert.equal(receipt.get(pair(messageId, 'worker'))?.reason, USER_QUEUE_CANCELLED);
  assert.equal(receipt.get(pair(messageId, 'lead'))?.status, 'delivered');
  const unread = await f.chat.tool('read_unread', {}, f.caller('worker')) as { messages: Message[] };
  assert.ok(!unread.messages.some(row => row.id === messageId));
  await assert.rejects(f.chat.resend({ workspaceId: f.workspaceId, messageId, to: 'worker' }), { code: 'INVALID_ARGUMENT' });
});

test('withdrawing an extra recipient restores the full visible text without the original segment targets', async t => {
  const f = await groupFixture(t);
  f.open('lead');
  f.open('worker');
  f.states.set('worker', 'running');
  const { messageId } = await f.send({ parts: [{ to: ['lead'], text: 'Please review' }], mentions: ['worker'], busyMode: 'queue' });
  await f.deliveredPrompt(messageId, 'lead');
  const { message } = await f.chat.cancelQueued({ workspaceId: f.workspaceId, messageId, to: 'worker' });
  assert.deepEqual([message.text, message.parts, message.mentions], ['@lead Please review', undefined, ['worker']]);
  assert.equal((await f.receipts()).get(pair(messageId, 'lead'))?.status, 'delivered');
});

test('group promotion sends exactly the selected queue entry ahead of the earlier entry', async t => {
  const f = await groupFixture(t);
  const original = f.store.host.callCapability.bind(f.store.host);
  t.mock.method(f.store.host, 'callCapability', capabilityStub((method, params, capability, pluginId) => {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { interrupt: true } }];
    if (method === 'harness.interrupt') { f.states.set('worker', 'idle'); return {}; }
    return original(capability, method, params, { pluginId });
  }));
  f.open('worker');
  f.states.set('worker', 'running');
  const one = await f.send({ text: 'Earlier unit', mentions: ['worker'], busyMode: 'queue' });
  const two = await f.send({ text: 'Promote this unit', mentions: ['worker'], busyMode: 'queue' });
  assert.deepEqual((await f.chat.list({ workspaceId: f.workspaceId, limit: 1 })).queuedDeliveries.map(row => row.messageId), [one.messageId, two.messageId]);
  assert.deepEqual(await f.chat.promoteQueued({ workspaceId: f.workspaceId, messageId: two.messageId, to: 'worker' }),
    { promoted: true, interrupted: true });
  await until(async () => (await f.receipts()).get(pair(one.messageId, 'worker'))?.status === 'delivered');
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0].text, /Promote this unit/);
  assert.doesNotMatch(f.sent[0].text, /Earlier unit/);
  assert.match(f.sent[1].text, /Earlier unit/);
});

test('group promotion reports a rejected interruption while keeping the selected message first', async t => {
  const f = await groupFixture(t);
  stubCapabilities(t, f, {
    'harness.listAdapters': () => [{ targetId: 'test-cli', capabilities: { interrupt: true } }],
    'harness.interrupt': () => { throw failedPrecondition('Interruption refused.'); },
  });
  f.open('worker');
  f.states.set('worker', 'running');
  const first = await f.send({ text: 'First', mentions: ['worker'], busyMode: 'queue' });
  const second = await f.send({ text: 'Second', mentions: ['worker'], busyMode: 'queue' });
  assert.deepEqual(await f.chat.promoteQueued({ workspaceId: f.workspaceId, messageId: second.messageId, to: 'worker' }),
    { promoted: true, interrupted: false });
  const list = await f.chat.list({ workspaceId: f.workspaceId });
  assert.deepEqual(list.queuedDeliveries.map(row => row.messageId), [second.messageId, first.messageId]);
  assert.equal(f.sent.length, 0);
});

test('boundary approval retries a failed sandbox write and creates one wake-up', async t => {
  const f = await groupFixture(t), updates: Document[] = [], notices: Document[] = [];
  let reject = true;
  const original = f.store.host.callCapability.bind(f.store.host);
  t.mock.method(f.store.host, 'callCapability', capabilityStub(async (method, params, capability, pluginId) => {
    if (method === 'notifications.upsert') { notices.push(params); return {}; }
    if (method === 'workspaces.updateSandbox') {
      updates.push(params);
      assert.equal(pluginId, 'hikoo.library-of-ai');
      if (reject) throw failedPrecondition('Fixture save failed.');
      const workspace = (await readWorkspaceFile(f.root))!;
      await writeWorkspaceFile(f.root, { ...workspace, sandbox: { ...workspace.sandbox, ...(params.sandbox as object) } });
      return {};
    }
    return original(capability, method, params, { pluginId });
  }));
  const request = () => f.chat.tool('request_boundary_access', { reason: 'Preview local output', allowedLocalPorts: [41200] }, f.caller('worker'));
  const { approvalId } = await request() as { approvalId: string };
  assert.deepEqual(await request(), { approvalId, status: 'pending' });
  assert.equal(notices.length, 1);
  const decide = () => f.chat.boundaryApprovals.decide({ workspaceId: f.workspaceId, approvalId, decision: 'approve' });
  await assert.rejects(decide(), /Fixture save failed/);
  assert.equal((await f.chat.boundaryApprovals.list(f.workspaceId)).items[0].status, 'pending');
  reject = false;
  assert.equal((await decide()).item.status, 'approved');
  assert.equal((await decide()).item.status, 'approved');
  assert.equal(updates.length, 2);
  assert.deepEqual((await readWorkspaceFile(f.root))?.sandbox?.allowedLocalPorts, [41200]);
  const { events } = await f.snapshot();
  assert.equal(events.filter(row => row.type === 'message' && row.id === approvalId).length, 1);
  assert.equal(events.filter(row => row.type === 'delivery' && row.messageId === approvalId && row.status === 'queued').length, 1);
});

async function startedBoundaryApproval(t: TestContext) {
  const f = await secretaryFixture(t, {}, undefined, {
    ...asAiHasWrittenPlugin,
    activate(context) {
      const original = context.host.callCapability;
      return asAiHasWrittenPlugin.activate({ ...context, host: { ...context.host,
        callCapability: async (capability, method, params, options) => {
          if (method === 'workspaces.updateSandbox') {
            const root = join(context.dataDir, 'main');
            const workspace = (await readWorkspaceFile(root))!;
            await writeWorkspaceFile(root, { ...workspace, sandbox: { ...workspace.sandbox, ...params?.sandbox as object } });
          }
          return original(capability, method, params, options);
        },
      } });
    },
  });
  const seat = { workspaceId: 'main', memberId: 'lead' };
  const { id: sessionId, recordId } = await f.rpc<{ id: string; recordId: string }>('members.start', seat);
  assert.equal(sessionId, 'session-1');
  const { approvalId } = await f.tool<{ approvalId: string }>(recordId, 'request_boundary_access',
    { reason: 'Use a preview port', allowedLocalPorts: [41200] }, groupCaller(seat.workspaceId));
  const decide = () => f.rpc<{ item: BoundaryApprovalRecord; applied?: boolean }>('groups.boundaryApprovals.decide',
    { workspaceId: seat.workspaceId, approvalId, decision: 'approve' });
  const stored = async () => {
    const file = join(dirname(f.dir), 'plugins', PLUGIN_ID, 'data', 'boundary-approvals', 'main.json');
    return (await readJsonFile<(BoundaryApprovalRecord & { refreshMemberIds?: string[] })[]>(file, [])).find(row => row.id === approvalId);
  };
  return { ...f, sessionId, approvalId, decide, stored };
}

for (const [type, afterWrite] of [['message', false], ['delivery', false], ['delivery', true]] as const) {
  test('retrying a boundary approval resumes its sandbox refresh after a failed ' + type + ' append' + (afterWrite ? ' acknowledgment' : ''),
    { timeout: 6000 }, async t => {
      const f = await startedBoundaryApproval(t);
      const append = GroupStore.prototype.append;
      let fail = true;
      t.mock.method(GroupStore.prototype, 'append', async function (this: GroupStore, ...args: Parameters<typeof append>) {
        const [, event, eventId] = args;
        if (fail && event.type === type && (eventId === f.approvalId || (event.type === 'delivery' && event.messageId === f.approvalId))) {
          fail = false;
          if (afterWrite) await append.apply(this, args);
          throw Error('Fixture append failed.');
        }
        return append.apply(this, args);
      });
      await assert.rejects(f.decide(), /Fixture append failed/);
      assert.equal(f.live.has(f.sessionId), true);
      assert.deepEqual((await readWorkspaceFile(f.root))?.sandbox?.allowedLocalPorts, [41200]);
      assert.deepEqual((await f.stored())?.refreshMemberIds, ['lead']);
      assert.equal(f.called('harness.send').length, 0);
      const attempts = await Promise.all([f.decide(), f.decide()]);
      assert.ok(attempts.every(({ item, applied }) => item.status === 'approved' && applied === false));
      await until(() => !f.live.has(f.sessionId) && f.called('harness.send').length > 0);
      assert.equal(f.called('workspaces.updateSandbox').length, 1);
      assert.equal(f.called('harness.closeSession').filter(row => row.sessionId === f.sessionId).length, 1);
      assert.equal(f.called('harness.send').length, 1);
      assert.notEqual(f.called('harness.send')[0].sessionId, f.sessionId);
      await until(async () => (await f.stored())?.refreshMemberIds === undefined);
    });
}

test('pausing a group while approval refresh is pending leaves the approval queued without reopening the seat', { timeout: 6000 }, async t => {
  const f = await startedBoundaryApproval(t);
  const entered = deferred(), release = deferred(), finished = deferred();
  t.mock.method(Members.prototype, 'invalidateWorkspaceSandbox', async () => {
    entered.resolve();
    await release.promise;
    finished.resolve();
  });
  const start = t.mock.method(Members.prototype, 'start');
  try {
    assert.equal((await f.decide()).item.status, 'approved');
    await entered.promise;
    await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'paused' });
  } finally {
    release.resolve();
  }
  await finished.promise;
  await until(async () => (await f.stored())?.refreshMemberIds === undefined);
  assert.equal((await readGroup(f.root))?.lifecycle, 'paused');
  const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId: 'main' });
  assert.equal(deliveries(events).get(pair(f.approvalId, 'lead'))?.status, 'queued');
  assert.equal(start.mock.callCount(), 0);
  assert.equal(f.called('harness.send').length, 0);
});

test('member status presents a safe reason for an unexpected JavaScript startup failure', async t => {
  const warnings: Document[] = [];
  const f = await secretaryFixture(t, {}, undefined, {
    ...asAiHasWrittenPlugin,
    activate(context) {
      return asAiHasWrittenPlugin.activate({ ...context,
        logger: { ...context.logger, warn: (_message, details) => { if (details) warnings.push(details); } },
      });
    },
  });
  const original = Members.prototype.call;
  let usableError = false;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method === 'sessions.openMember') {
      if (usableError) throw failedPrecondition('请先配置成员身份。');
      const incomplete = {} as { status: { state: string } };
      return Promise.resolve(incomplete.status.state);
    }
    return original.call(this, method, params);
  });
  const start = () => f.rpc('members.start', { workspaceId: 'main', memberId: 'lead' });
  const status = async () => (await f.rpc<{ status: { state: string; reason?: string } }[]>('members.status', { workspaceId: 'main' }))[0].status;
  await assert.rejects(start);
  assert.deepEqual(await status(), { state: 'error', reason: '成员会话发生内部错误，请重试。' });
  assert.ok(warnings.some(row => typeof row.stack === 'string' && row.stack.includes("TypeError: Cannot read properties of undefined (reading 'state')")));
  usableError = true;
  await assert.rejects(start, { code: 'FAILED_PRECONDITION' });
  assert.deepEqual(await status(), { state: 'error', reason: '请先配置成员身份。' });
});

test('combined boundary approvals roll back their own grants and merge only active directories', async t => {
  const f = await groupFixture(t);
  const fixtureHome = t.mock.method(os, 'homedir', () => dirname(f.root));
  syncBuiltinESMExports();
  t.after(() => { fixtureHome.mock.restore(); syncBuiltinESMExports(); });
  const existingDir = join(f.root, 'existing-dir'), requestedDir = join(f.root, 'requested-dir');
  await Promise.all([mkdir(existingDir), mkdir(requestedDir)]);
  const [existing, requested] = await Promise.all([realpath(existingDir), realpath(requestedDir)]);
  const original = { extraWritePaths: [existing], allowedLocalPorts: [41000], egressMode: 'offline', allowedDomains: ['example.org'] } satisfies WorkspaceSandboxPolicy;
  const setSandbox = async (sandbox: WorkspaceSandboxPolicy) => {
    const workspace = (await readWorkspaceFile(f.root))!;
    await writeWorkspaceFile(f.root, { ...workspace, sandbox });
  };
  const written: WorkspaceSandboxPolicy[] = [];
  stubCapabilities(t, f, { 'workspaces.updateSandbox': async ({ sandbox }) => {
    written.push(sandbox as WorkspaceSandboxPolicy);
    const workspace = (await readWorkspaceFile(f.root))!;
    await setSandbox({ ...workspace.sandbox, ...(sandbox as WorkspaceSandboxPolicy) });
    return {};
  } });
  let failSeat = true;
  const saveSeat = f.chat.applyMemberPatch.bind(f.chat);
  t.mock.method(f.chat, 'applyMemberPatch', async (...args: Parameters<Chat['applyMemberPatch']>) => {
    if (failSeat) {
      const workspace = (await readWorkspaceFile(f.root))!;
      await setSandbox({ ...workspace.sandbox, allowedDomains: ['concurrent.example.org'] });
      throw failedPrecondition('Seat save failed.');
    }
    await saveSeat(...args);
  });
  const request = async () => (await f.chat.tool('request_boundary_access', {
    reason: 'Preview generated files', extraWritePaths: [requested], allowedLocalPorts: [41200], seatPermission: { permissionMode: 'edits' },
  }, f.caller('worker')) as { approvalId: string }).approvalId;
  const decide = (approvalId: string, decision: 'approve' | 'reject' = 'approve') =>
    f.chat.boundaryApprovals.decide({ workspaceId: f.workspaceId, approvalId, decision });

  await setSandbox({ ...original, fileScope: 'workspace' });
  const rejected = await request();
  await assert.rejects(decide(rejected), /Seat save failed/);
  assert.deepEqual(written[0].extraWritePaths, [requested]);
  assert.equal((await f.chat.boundaryApprovals.list(f.workspaceId)).items[0].status, 'pending');
  assert.equal((await decide(rejected, 'reject')).item.status, 'rejected');
  const restored = resolveSandboxPolicy((await readWorkspaceFile(f.root))?.sandbox);
  assert.deepEqual([restored.fileScope, restored.extraWritePaths, restored.allowedLocalPorts, restored.egressMode, restored.allowedDomains],
    ['workspace', [], [41000], 'offline', ['concurrent.example.org']]);

  await setSandbox({ ...original, fileScope: 'workspace-plus' });
  const retried = await request();
  await assert.rejects(decide(retried), /Seat save failed/);
  assert.deepEqual((await readWorkspaceFile(f.root))?.sandbox?.extraWritePaths, [existing]);
  failSeat = false;
  assert.equal((await decide(retried)).item.status, 'approved');
  assert.equal((await decide(retried)).item.status, 'approved');
  const final = (await readWorkspaceFile(f.root))?.sandbox;
  assert.deepEqual([final?.extraWritePaths, final?.allowedLocalPorts], [[existing, requested], [41000, 41200]]);
  const { events } = await f.snapshot();
  assert.equal(events.filter(row => row.type === 'message' && row.id === retried).length, 1);
  assert.equal(events.filter(row => row.type === 'delivery' && row.messageId === retried && row.status === 'queued').length, 1);
});

test('a decision save failure restores the grants and blocks rejection while compensation is still pending', async t => {
  const f = await groupFixture(t);
  const approvals = f.chat.boundaryApprovals;
  const disk = approvals as unknown as { save: (workspaceId: string, records: BoundaryApprovalRecord[]) => Promise<void> };
  const save = disk.save.bind(disk);
  const receipt = (approvalId: string) => f.snapshot().then(({ events }) => events.filter(row => row.type === 'message' && row.id === approvalId));
  const permission = () => f.store.project(f.workspaceId).then(({ group }) => group.members.find(row => row.id === 'worker')?.permissionMode);
  const ports = async () => resolveSandboxPolicy((await readWorkspaceFile(f.root))?.sandbox).allowedLocalPorts;
  const before = await permission();
  const setSandbox = async (sandbox: WorkspaceSandboxPolicy) => {
    const workspace = (await readWorkspaceFile(f.root))!;
    await writeWorkspaceFile(f.root, { ...workspace, sandbox: { ...workspace.sandbox, ...sandbox } });
  };
  await setSandbox({ allowedLocalPorts: [41000] });
  let blockRollback = false;
  stubCapabilities(t, f, { 'workspaces.updateSandbox': ({ sandbox }) => setSandbox(sandbox as WorkspaceSandboxPolicy) });
  const applySeat = f.chat.applyMemberPatch.bind(f.chat);
  t.mock.method(f.chat, 'applyMemberPatch', async (...args: Parameters<Chat['applyMemberPatch']>) => {
    if (blockRollback && args[2].permissionMode === before) throw failedPrecondition('Seat rollback failed.');
    await applySeat(...args);
  });
  const rejectedWrites = new Set<string>();
  t.mock.method(disk, 'save', async (workspaceId: string, rows: BoundaryApprovalRecord[]) => {
    const newlyApproved = rows.find(row => row.status === 'approved' && !rejectedWrites.has(row.id));
    if (newlyApproved) {
      rejectedWrites.add(newlyApproved.id);
      assert.deepEqual([await permission(), await ports()], ['edits', [41000, 41200]]);
      await setSandbox({ allowedLocalPorts: [41000, 41200, 41300] });
      throw failedPrecondition('Fixture decision save failed.');
    }
    await save(workspaceId, rows);
  });
  const request = async () => (await f.chat.tool('request_boundary_access', {
    reason: 'Preview', allowedLocalPorts: [41200], seatPermission: { permissionMode: 'edits' },
  }, f.caller('worker')) as { approvalId: string }).approvalId;
  const decide = (approvalId: string, decision: 'approve' | 'reject', from = approvals) =>
    from.decide({ workspaceId: f.workspaceId, approvalId, decision });

  const first = await request();
  await assert.rejects(decide(first, 'approve'), /Fixture decision save failed/);
  assert.deepEqual([await permission(), await ports(), (await approvals.requireRecord(f.workspaceId, first)).status], [before, [41000, 41300], 'pending']);
  assert.deepEqual(await receipt(first), []);
  assert.equal((await decide(first, 'reject')).item.status, 'rejected');

  await setSandbox({ allowedLocalPorts: [41000] });
  const second = await request();
  blockRollback = true;
  await assert.rejects(decide(second, 'approve'), /回滚尚未完成/u);
  const reopened = new BoundaryApprovals(f.store, f.delivery, (...args) => f.chat.applyMemberPatch(...args));
  await assert.rejects(decide(second, 'reject', reopened), /回滚尚未完成/u);
  const pending = await reopened.requireRecord(f.workspaceId, second);
  assert.equal(pending.status, 'pending');
  assert.equal(Object.hasOwn(pending, 'grantWrite'), false);
  assert.deepEqual(await receipt(second), []);
  blockRollback = false;
  assert.equal((await decide(second, 'reject', reopened)).item.status, 'rejected');
  assert.deepEqual([await permission(), await ports(), (await receipt(second)).length], [before, [41000, 41300], 1]);
});

test('deleting and recreating a group clears the previous approval and resolves its notification', async t => {
  const f = await secretaryFixture(t), workspaceId = 'main';
  const { approvalId } = await f.tool<{ approvalId: string }>('lead', 'request_boundary_access', {
    reason: 'Preview local output', allowedLocalPorts: [41200],
  }, groupCaller(workspaceId));
  const dedupKey = `system:BOUNDARY_APPROVAL:${workspaceId}:${approvalId}`;
  assert.ok(f.called('notifications.upsert').some(row => row.dedupKey === dedupKey));
  await f.rpc('groups.delete', { workspaceId });
  assert.ok(f.called('notifications.resolve').some(row => row.dedupKey === dedupKey));
  await f.rpc('groups.create', { workspaceId, group: secretaryGroup, startMode: 'none' });
  assert.deepEqual(await f.rpc('groups.boundaryApprovals.list', { workspaceId }), { items: [] });
  await assert.rejects(f.rpc('groups.boundaryApprovals.decide', { workspaceId, approvalId, decision: 'approve' }), { code: 'NOT_FOUND' });
});

for (const completion of ['lifecycle RPC', 'progress RPC', 'member progress', 'legacy completed data'] as const) {
  test(`group approval expiry closes pending notifications after ${completion}`, async t => {
    const f = await secretaryFixture(t), workspaceId = 'main';
    const request = (reason: string) => f.tool<{ approvalId: string }>('lead', 'request_boundary_access', {
      reason, allowedLocalPorts: [41200],
    }, groupCaller(workspaceId));
    const { approvalId } = await request('Preview local output');
    const input = { workspaceId, approvalId, decision: 'approve' };
    const dedupKey = `system:BOUNDARY_APPROVAL:${workspaceId}:${approvalId}`;
    const progress = { title: 'Inspection', status: 'completed' };
    const list = () => f.rpc<{ items: Array<{ id: string; status: string; decidedAt?: string }> }>('groups.boundaryApprovals.list', { workspaceId });
    assert.ok(f.called('notifications.upsert').some(row => row.dedupKey === dedupKey));
    const sandbox = (await readWorkspaceFile(f.root))?.sandbox;
    if (completion === 'lifecycle RPC') await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'completed' });
    else if (completion === 'progress RPC') await f.rpc('progress.set', { workspaceId, progress });
    else if (completion === 'member progress') await f.tool('lead', 'update_progress', progress, groupCaller(workspaceId));
    else await writeGroup(f.root, { ...(await readGroup(f.root))!, lifecycle: 'completed' });

    const { items: [expired] } = await list();
    assert.deepEqual([expired.id, expired.status], [approvalId, 'expired']);
    assert.ok(expired.decidedAt);
    if (completion === 'legacy completed data') {
      const file = join(dirname(f.dir), 'plugins', PLUGIN_ID, 'data', 'boundary-approvals', workspaceId + '.json');
      assert.deepEqual(await readJsonFile(file, []), [expired]);
    }
    await assert.rejects(f.rpc('groups.boundaryApprovals.decide', input), { code: 'FAILED_PRECONDITION' });
    assert.deepEqual((await readWorkspaceFile(f.root))?.sandbox, sandbox);
    await until(() => f.called('notifications.resolve').some(row => row.dedupKey === dedupKey));
    await f.reload();
    assert.equal((await list()).items[0].status, 'expired');
    assert.equal(f.called('notifications.resolve').filter(row => row.dedupKey === dedupKey).length, 1);

    await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
    const fresh = await request('A new request after reopening');
    await assert.rejects(f.rpc('groups.boundaryApprovals.decide', input), { code: 'FAILED_PRECONDITION' });
    assert.equal((await list()).items.find(item => item.id === fresh.approvalId)?.status, 'pending');
  });
}

for (const method of ['listPrefs.set', 'workspaces.setArchived'] as const) {
  test(`archiving through ${method} expires approvals before reopening without a prior list read`, async t => {
    const { Notifications } = await import(new URL(
      '../../../vortex-of-ai/packages/ai-throne-runtime/dist/notifications.js', import.meta.url).href);
    let notificationCount = 0;
    const plugin: typeof asAiHasWrittenPlugin = {
      ...asAiHasWrittenPlugin,
      activate(context) {
        const methods = new Notifications(join(context.dataDir, 'notifications.json'), async () => [],
          (snapshot: { items: unknown[] }) => { notificationCount = snapshot.items.length; }).methods();
        const call = context.host.callCapability.bind(context.host);
        const host = { ...context.host, callCapability: capabilityStub(async (name, params, capability, pluginId) => {
          if (name === 'sessions.activeInWorkspace') return [];
          const result = await call(capability, name, params, { pluginId });
          return name === 'notifications.upsert' || name === 'notifications.resolve' ? methods[name](params) : result;
        }) };
        return asAiHasWrittenPlugin.activate({ ...context, host });
      },
    };
    const f = await secretaryFixture(t, {}, undefined, plugin), workspaceId = 'main';
    const archive = (archived: boolean) => f.rpc(method, method === 'listPrefs.set' ? { key: 'group:main', archived } : { workspaceId, archived });
    const request = () => f.tool<{ approvalId: string }>('lead', 'request_boundary_access', {
      reason: 'Preview local output', allowedLocalPorts: [41200],
    }, groupCaller(workspaceId));
    const { approvalId } = await request();
    const dedupKey = `system:BOUNDARY_APPROVAL:${workspaceId}:${approvalId}`;
    assert.equal(f.called('notifications.upsert').filter(row => row.dedupKey === dedupKey).length, 1);
    assert.equal(notificationCount, 1);
    await archive(true);
    assert.equal((await readGroup(f.root))?.lifecycle, 'completed');
    assert.equal(f.called('notifications.resolve').filter(row => row.dedupKey === dedupKey).length, 1);
    assert.equal(notificationCount, 0);
    await archive(false);
    assert.equal((await readGroup(f.root))?.lifecycle, 'active');
    assert.equal(notificationCount, 0);
    const { items } = await f.rpc<{ items: Array<{ id: string; status: string; decidedAt?: string }> }>('groups.boundaryApprovals.list', { workspaceId });
    assert.deepEqual(items.map(({ id, status }) => [id, status]), [[approvalId, 'expired']]);
    assert.ok(items[0].decidedAt);
    const file = join(dirname(f.dir), 'plugins', PLUGIN_ID, 'data', 'boundary-approvals', workspaceId + '.json');
    assert.deepEqual(items, JSON.parse(await readFile(file, 'utf8')));
    await assert.rejects(f.rpc('groups.boundaryApprovals.decide', { workspaceId, approvalId, decision: 'approve' }),
      { code: 'FAILED_PRECONDITION' });

    const next = await request();
    const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
    const rename = fs.rename;
    let failApprovalWrite = true;
    const probe = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
      if (failApprovalWrite && args[1] === file) throw new Error('Approval write rejected by fixture.');
      await rename(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { probe.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(archive(true), /Approval write rejected by fixture/);
    assert.equal((await readWorkspaceFile(f.root))?.archived, false);
    assert.equal((await readGroup(f.root))?.lifecycle, 'active');
    const prefs = await readJsonFile(join(dirname(dirname(f.dir)), 'list-prefs.json'), { archived: [] as string[] });
    assert.ok(!prefs.archived.includes('group:' + workspaceId));
    assert.equal(notificationCount, 1);
    const stored = JSON.parse(await readFile(file, 'utf8')) as Array<{ id: string; status: string }>;
    assert.equal(stored.find(item => item.id === next.approvalId)?.status, 'pending');
    failApprovalWrite = false;
    await archive(true);
    assert.equal((await readGroup(f.root))?.lifecycle, 'completed');
    assert.equal(notificationCount, 0);
  });
}

test('read-only members can list their worktrees and cannot create or remove them', async t => {
  const f = await groupFixture(t, { ...group, members: group.members.map(member => member.id === 'worker'
    ? { ...member, permissionMode: 'read-only' } : member) });
  stubCapabilities(t, f, { 'worktrees.list': () => [] });
  const tool = (args: Document) => f.chat.tool('manage_worktree', args, f.caller('worker'));
  assert.deepEqual(await tool({ action: 'list' }), { action: 'list', worktrees: [] });
  await assert.rejects(tool({ action: 'list', memberId: 'lead' }), { code: 'FORBIDDEN' });
  await assert.rejects(tool({ action: 'create', repoId: 'app', branch: 'work' }), { code: 'FORBIDDEN' });
  await assert.rejects(tool({ action: 'remove', repoId: 'app' }), { code: 'FORBIDDEN' });
});

test('stateless members debounce reclaim after group and direct turns and reopen without history', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t), workspaceId = 'main', memberId = 'reviewer', seat = { workspaceId, memberId };
  const reviewer = { ...secretaryGroup.members[0], id: memberId, memoryMode: 'stateless' as const };
  const group = { ...secretaryGroup, members: [...secretaryGroup.members, reviewer] };
  await f.rpc('groups.update', { workspaceId, group });
  const prior = 'previous-review';
  await writeSessionIndex(f.root, memberId, { specVersion: '1', current: prior, records: [{
    id: prior, identity: 'worker', harnessId: 'test-cli', targetId: 'test-cli', harnessDir: f.root, nativeSessionId: prior, createdAt: stamp,
    'x-vortex': { ownerPluginId: PLUGIN_ID, extra: { systemPrompt: 'Standard prompt\n\n' + teamPrompt(group, memberId) } },
  }] });
  const scheduled = [deferred(), deferred(), deferred()], starts = scheduled.map(() => deferred<Document>());
  const completions = scheduled.map(() => deferred<{ accepted: true; complete: true }>());
  const stops = [deferred(), deferred()];
  let turn = 0, idle = 0, stop = 0, members: Members | undefined;
  const schedule = Members.prototype.scheduleIdleReclaim, call = Members.prototype.call;
  t.mock.method(Members.prototype, 'scheduleIdleReclaim', async function (this: Members, ...args: Parameters<typeof schedule>) {
    members = this;
    await schedule.apply(this, args);
    scheduled[idle++].resolve();
  });
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send') {
      const index = turn++;
      starts[index].resolve(params);
      return completions[index].promise;
    }
    const result = await call.call(this, method, params);
    if (method === 'harness.closeSession') stops[stop++]?.resolve();
    return result;
  });
  const send = (text: string) => f.rpc('chat.send', { workspaceId, mentions: [memberId], text });
  const finish = (index: number) => completions[index].resolve({ accepted: true, complete: true });
  const status = async () => (await f.rpc<Awaited<ReturnType<Members['status']>>>('members.status', { workspaceId }))
    .find(row => row.memberId === memberId)!;
  t.after(() => completions.forEach((_, index) => finish(index)));
  t.mock.timers.enable({ apis: ['setTimeout'] });

  await send('Review once');
  const first = await starts[0].promise;
  finish(0);
  await scheduled[0].promise;
  assert.equal((await status()).memoryMode, 'stateless');
  const roster = await f.tool<{ members: { id: string; memoryMode: string }[] }>('lead', 'list_members', {}, groupCaller(workspaceId));
  assert.equal(roster.members.find(member => member.id === memberId)?.memoryMode, 'stateless');
  t.mock.timers.tick(1000);
  await send('Add one detail');
  assert.equal((await starts[1].promise).sessionId, first.sessionId);
  finish(1);
  await scheduled[1].promise;
  t.mock.timers.tick(1000);
  assert.equal((await status()).status.state, 'idle');
  assert.equal(stop, 0);
  t.mock.timers.tick(1000);
  await stops[0].promise;
  await members!.store.queue.run(workspaceId, async () => {});
  assert.deepEqual((await status()).status, { state: 'stopped' });

  const direct = f.rpc('members.directSend', { ...seat, text: 'Review privately' });
  assert.notEqual((await starts[2].promise).sessionId, first.sessionId);
  finish(2);
  await direct;
  await scheduled[2].promise;
  t.mock.timers.tick(2000);
  await stops[1].promise;
  await members!.store.queue.run(workspaceId, async () => {});
  assert.deepEqual((await status()).status, { state: 'stopped' });
  assert.equal(f.called('sessions.resume').length, 0);
  const opened = f.called('sessions.openMember');
  assert.equal(opened.length, 2);
  for (const params of opened) {
    assert.ok(!params.nativeSessionId && !params.predecessorRecordId && !params.handoff);
    assert.doesNotMatch(String((params.extra as Document).systemPrompt), /previous-review|Review once|近期群聊/);
  }
  await f.tool('lead', 'configure_member', { memberId, memoryMode: 'continuous' }, groupCaller(workspaceId));
  assert.equal((await status()).memoryMode, 'continuous');
});

test('a runtime interruption returns a stateless seat to idle and reclaims that session', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t), workspaceId = 'main', memberId = 'lead';
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup,
    members: [{ ...secretaryGroup.members[0], memoryMode: 'stateless' }] } });
  const { id: sessionId } = await f.rpc<{ id: string }>('members.start', { workspaceId, memberId });
  let reclaimScheduled = false;
  const schedule = Members.prototype.scheduleIdleReclaim;
  t.mock.method(Members.prototype, 'scheduleIdleReclaim', async function (this: Members, ...args: Parameters<typeof schedule>) {
    await schedule.apply(this, args);
    if (args[2] === sessionId) reclaimScheduled = true;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const messageId = 'native-interruption';
  f.emit(sessionId, { type: 'turn-started', messageId });
  f.emit(sessionId, { type: 'turn-failed', messageId, error: 'Turn interrupted.' });
  await until(() => reclaimScheduled);
  const status = async () => (await f.rpc<Awaited<ReturnType<Members['status']>>>('members.status', { workspaceId }))[0].status.state;
  assert.equal(await status(), 'idle');
  t.mock.timers.tick(2000);
  await until(async () => (await status()) === 'stopped');
  assert.equal(f.called('harness.closeSession').filter(row => row.sessionId === sessionId).length, 1);
});

test('stopping a member after its reply preserves the confirmed group receipt', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t);
  const workspaceId = 'main', memberId = 'reviewer';
  const seat = { workspaceId, memberId };
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup,
    members: [...secretaryGroup.members, { ...secretaryGroup.members[0], id: memberId, memoryMode: 'stateless' }],
  } });
  const { id: sessionId, recordId } = await f.rpc<{ id: string; recordId: string }>('members.start', seat);
  const base = groupCaller(workspaceId, memberId);
  const caller = { ...base, member: { ...base.member!, recordId } };
  const submitted = deferred(), closed = deferred();
  const original = Members.prototype.call;
  const mark = t.mock.method(Members.prototype, 'markDeliveryError');
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send') {
      submitted.resolve();
      await closed.promise;
      throw unavailable('Claude session is closed.');
    }
    const result = await original.call(this, method, params);
    if (method === 'harness.closeSession' && params.sessionId === sessionId) {
      f.emit(sessionId, { type: 'session-closed', reason: 'Claude session is closed.' });
      closed.resolve();
    }
    return result;
  });
  t.after(() => closed.resolve());
  const { messageId } = await f.rpc<{ messageId: string }>('chat.send', { workspaceId, mentions: [memberId], text: 'Review the plan' });
  await submitted.promise;
  await f.tool(recordId, 'send_message', { text: 'Review delivered' }, caller);
  await f.tool('lead', 'stop_member', { memberId }, groupCaller(workspaceId));
  const page = () => f.rpc<{ events: GroupEvent[]; sending: string[] }>('chat.list', { workspaceId });
  await until(async () => !(await page()).sending.includes(memberId));
  const events = (await page()).events;
  const receipt = events.filter(event => event.type === 'delivery' && event.messageId === messageId && event.to === memberId).at(-1);
  assert.ok(receipt?.type === 'delivery');
  assert.deepEqual([receipt.status, receipt.reason], ['delivered', 'MEMBER_CONFIRMED']);
  assert.equal(mark.mock.callCount(), 0);
});

for (const replace of [false, true]) {
  test(`stateless reclaim rechecks the original session after delayed steer${replace ? ' during replacement' : ''}`,
    { timeout: 5000 }, async t => {
      const f = await secretaryFixture(t), workspaceId = 'main', memberId = 'lead', seat = { workspaceId, memberId };
      await f.rpc('groups.update', { workspaceId, group: {
        ...secretaryGroup, members: [{ ...secretaryGroup.members[0], memoryMode: 'stateless' }],
      } });
      const firstStarted = deferred<Document>(), nextStarted = deferred<Document>(), sendFinished = deferred<HarnessTurnResult>();
      const steerStarted = deferred(), steerFinished = deferred<{ accepted: true; mode: 'native' }>();
      const armed = deferred<Members>(), rechecked = deferred(), checkedWhileSteering = deferred(), closed = deferred();
      const call = Members.prototype.call, schedule = Members.prototype.scheduleIdleReclaim, find = Members.prototype.find;
      let sends = 0, checks = 0, checkExpiry = false;
      t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
        if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true } }];
        if (method === 'harness.steer') {
          steerStarted.resolve();
          return steerFinished.promise;
        }
        if (method === 'harness.send') {
          if (++sends === 1) {
            firstStarted.resolve(params);
            return sendFinished.promise;
          }
          nextStarted.resolve(params);
          return { accepted: true, complete: true };
        }
        const result = await call.call(this, method, params);
        if (method === 'harness.closeSession') closed.resolve();
        return result;
      });
      t.mock.method(Members.prototype, 'scheduleIdleReclaim', async function (this: Members, ...args: Parameters<typeof schedule>) {
        await schedule.apply(this, args);
        if (++checks === 1) armed.resolve(this);
        if (checks === 2) rechecked.resolve();
      });
      t.mock.method(Members.prototype, 'find', async function (this: Members, ...args: Parameters<typeof find>) {
        const session = await find.apply(this, args);
        if (checkExpiry && this.isChanging(workspaceId, memberId)) checkedWhileSteering.resolve();
        return session;
      });
      t.after(() => {
        sendFinished.resolve({ accepted: true, complete: true, messageId: 'finished', nativeSessionId: 'thread' });
        steerFinished.resolve({ accepted: true, mode: 'native' });
      });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const send = (text: string) => f.rpc('chat.send', { workspaceId, text });
      await send('First review');
      const active = await firstStarted.promise, sessionId = String(active.sessionId);
      f.live.get(sessionId)!.status = { state: 'running', nativeSessionId: 'thread' };
      f.emit(sessionId, { type: 'turn-started', messageId: active.messageId });
      await f.rpc('chat.steer', { ...seat, text: 'Follow-up detail' });
      await steerStarted.promise;
      const result = { accepted: true, complete: true, messageId: String(active.messageId), nativeSessionId: 'thread' };
      f.live.get(sessionId)!.status = { state: 'idle', nativeSessionId: 'thread' };
      f.emit(sessionId, { type: 'turn-completed', result });
      sendFinished.resolve(result);
      const members = await armed.promise;
      checkExpiry = true;
      t.mock.timers.tick(2000);
      await checkedWhileSteering.promise;
      await members.store.queue.run(workspaceId, async () => {});
      checkExpiry = false;
      assert.equal(f.called('harness.closeSession').length, 0);

      let replacementId: string | undefined;
      if (replace) {
        await f.rpc('members.stop', seat);
        const replacement = await f.rpc<{ id: string }>('members.start', seat);
        replacementId = replacement.id;
        assert.notEqual(replacementId, sessionId);
      }
      steerFinished.resolve({ accepted: true, mode: 'native' });
      await rechecked.promise;
      t.mock.timers.tick(2000);
      if (replacementId) {
        await members.store.queue.run(workspaceId, async () => {});
        assert.deepEqual(f.called('harness.closeSession').map(params => params.sessionId), [sessionId]);
        assert.ok(f.live.has(replacementId));
      } else {
        await closed.promise;
        await members.store.queue.run(workspaceId, async () => {});
        await send('Independent review');
        assert.notEqual((await nextStarted.promise).sessionId, sessionId);
      }
    });
}

test('explicit group queue survives read acknowledgement and waits behind the interrupted turn', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t), workspaceId = 'main', memberId = 'lead', seat = { workspaceId, memberId };
  const { id: sessionId } = await f.rpc<{ id: string }>('members.start', seat);
  const started = deferred<Document>(), finished = deferred<Document>(), next = deferred<Document>(), steered = deferred<Document>();
  const drained = deferred<Document>();
  const sent: string[] = [], call = Members.prototype.call;
  const page = () => f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
  let supportsInterrupt = false, interruptCount = 0, eventsAtInterrupt: GroupEvent[] = [];
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true, interrupt: supportsInterrupt } }];
    if (method === 'harness.steer') {
      steered.resolve(params);
      return { accepted: true, mode: 'native' };
    }
    if (method === 'harness.interrupt') {
      interruptCount++;
      eventsAtInterrupt = (await page()).events;
      throw unavailable('Interrupt temporarily unavailable');
    }
    if (method !== 'harness.send') return call.call(this, method, params);
    sent.push(String(params.text));
    if (sent.length === 1) {
      started.resolve(params);
      return finished.promise;
    }
    if (sent.length === 2) next.resolve(params);
    else drained.resolve(params);
    return { accepted: true, complete: true };
  });
  t.after(() => finished.resolve({ accepted: true, complete: true }));
  const send = (text: string, options: Document = {}) =>
    f.rpc<Awaited<ReturnType<Chat['send']>>>('chat.send', { workspaceId, text, ...options });
  const first = await send('First group turn');
  const { messageId } = await started.promise;
  f.live.get(sessionId)!.status = { state: 'running', nativeSessionId: 'thread' };
  f.emit(sessionId, { type: 'turn-started', messageId });
  const context = await f.rpc<Awaited<ReturnType<typeof readMemberContextView>>>('members.context', seat);
  assert.deepEqual([context.liveTurn?.messageId, context.liveTurn?.anchorMessageId, context.liveTurn?.anchorSeq],
    [messageId, first.message.id, first.message.seq]);

  const queued = await send('Wait until idle', { busyMode: 'queue' });
  const reader = groupCaller(workspaceId, memberId);
  const { endSeq, messages } = await f.tool<{ endSeq: number; messages: Message[] }>(memberId, 'read_unread', {}, reader);
  assert.ok(messages.some(message => message.id === queued.messageId));
  await f.tool(memberId, 'read_unread', { ackSeq: endSeq }, reader);
  assert.equal(deliveries((await page()).events).get(pair(queued.messageId, memberId))?.status, 'queued');
  const legacy = await send('Steer now');
  assert.match(String((await steered.promise).text), /Steer now/);
  assert.doesNotMatch(String((await steered.promise).text), /Wait until idle/);
  const disk = (await page()).events;
  assert.deepEqual(disk.find(event => event.id === queued.messageId), queued.message);
  assert.equal(queued.deliveries[0].reason, 'USER_QUEUED');
  assert.equal(legacy.deliveries[0].reason, undefined);
  const interrupt = { busyMode: 'interrupt', interruptMemberId: memberId };
  await assert.rejects(send('Unsupported interrupt', interrupt), { code: 'NOT_SUPPORTED' });
  supportsInterrupt = true;
  const receipt = await send('Start next', interrupt);
  assert.equal(interruptCount, 1);
  assert.deepEqual(eventsAtInterrupt.find(event => event.id === receipt.messageId), receipt.message);
  assert.equal(deliveries(eventsAtInterrupt).get(pair(receipt.messageId, memberId))?.reason, 'USER_INTERRUPT_QUEUED');
  assert.equal(receipt.interruptedMemberIds, undefined);
  assert.equal(receipt.deliveries[0].status, 'queued');
  f.live.get(sessionId)!.status = { state: 'idle', nativeSessionId: 'thread' };
  finished.resolve({ accepted: true, complete: true });
  const following = await next.promise;
  assert.match(String(following.text), /Start next/);
  assert.doesNotMatch(String(following.text), /Wait until idle|Unsupported interrupt/);
  assert.match(String((await drained.promise).text), /Wait until idle/);
  assert.equal(sent.length, 3);
});

test('ordinary group turns return unreported cards via chat.list without persisting or delivering them', async t => {
  const f = await secretaryFixture(t), workspaceId = 'main', memberId = 'lead';
  await f.workspace('separate');
  const { id: sessionId, recordId } = await f.rpc<{ id: string; recordId: string }>('members.start', { workspaceId, memberId });
  const sender = groupCaller(workspaceId, memberId);
  const caller = { ...sender, member: { ...sender.member!, recordId } };
  const pending: { id: string; finish: (result: HarnessTurnResult | Error) => void }[] = [];
  const privateSteers: unknown[] = [], originalCall = Members.prototype.call;
  let startGate: { sampled: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true } }];
    if (method === 'harness.steer') { privateSteers.push(params.text); return { accepted: true, mode: 'native' }; }
    if (method !== 'harness.send') {
      const response = await originalCall.call(this, method, params);
      if (method === 'harness.listSessions' && startGate && this.isChanging(workspaceId, memberId)) {
        const gate = startGate;
        startGate = undefined;
        gate.sampled.resolve();
        await gate.release.promise;
      }
      return response;
    }
    const response = deferred<HarnessTurnResult | Error>();
    pending.push({ id: String(params.messageId), finish: response.resolve });
    const result = await response.promise;
    if (result instanceof Error) throw result;
    return result;
  });
  const page = (params?: Document) => f.rpc<{ events: GroupEvent[]; unreportedTurns?: UnreportedTurnNotice[]; sending: string[] }>(
    'chat.list', { workspaceId, ...params });
  const begin = async (text: string) => {
    const before = pending.length;
    const message = await f.rpc<{ messageId: string; seq: number }>('chat.send', { workspaceId, text, mentions: [memberId] });
    await until(() => pending.length > before);
    const turn = pending[before];
    f.emit(sessionId, { type: 'turn-started', messageId: turn.id });
    return { turn, message };
  };
  const end = async (turn: typeof pending[number], patch?: Partial<HarnessTurnResult>) => {
    const result = { messageId: turn.id, nativeSessionId: 'thread', accepted: true, complete: true, ...patch };
    for (let i = 0; i < 2; i++) f.emit(sessionId, { type: 'turn-completed', result });
    turn.finish(result);
    await until(async () => !(await page()).sending.length);
  };

  const silent = await begin('Finish without a group post');
  f.emit(sessionId, { type: 'text-delta', messageId: silent.turn.id, delta: 'First section.\n\nLast section.' });
  f.emit(sessionId, { type: 'reasoning-delta', messageId: silent.turn.id, delta: 'private reasoning' });
  await end(silent.turn);
  const { events, unreportedTurns } = await page();
  assert.equal(unreportedTurns?.length, 1);
  assert.deepEqual(unreportedTurns?.map(({ memberId, afterSeq, preview, text }) => [memberId, afterSeq, preview, text]),
    [[memberId, silent.message.seq, 'Last section.', 'Last section.']]);
  assert.deepEqual(events.filter(row => row.type === 'message').map(row => row.id), [silent.message.messageId]);
  assert.deepEqual([...deliveries(events).values()].map(({ messageId, status }) => [messageId, status]), [[silent.message.messageId, 'delivered']]);
  const incremental = await page({ afterSeq: events.at(-1)!.seq });
  assert.deepEqual([incremental.events, incremental.unreportedTurns], [[], unreportedTurns]);
  assert.equal((await page({ workspaceId: 'separate' })).unreportedTurns, undefined);

  const reported = await begin('Send a real group post');
  await f.tool(recordId, 'send_message', { text: 'Posted', handledMessageId: reported.message.messageId }, caller);
  await end(reported.turn, { text: 'Already posted' });
  const blocked = await begin('Incomplete response');
  await end(blocked.turn, { complete: false, text: 'Ignore incomplete output' });
  const privateTurn = await begin('Group turn later steered privately');
  f.live.get(sessionId)!.listedStatus = { state: 'running', nativeSessionId: 'thread' };
  await f.rpc('members.directSend', { workspaceId, memberId, text: 'Private instruction' });
  assert.deepEqual(privateSteers, ['Private instruction']);
  delete f.live.get(sessionId)!.listedStatus;
  await end(privateTurn.turn, { text: 'Private output' });
  assert.deepEqual((await page()).unreportedTurns, unreportedTurns);

  const rejected = await begin('Try replying to a missing message');
  await assert.rejects(f.tool(recordId, 'send_message', {
    text: 'Rejected post', handledMessageId: rejected.message.messageId, replyTo: 'missing-message',
  }, caller), /Referenced message not found/);
  await end(rejected.turn, { text: 'The reference was unavailable.' });
  const afterRejection = await page();
  assert.deepEqual(afterRejection.unreportedTurns?.map(({ afterSeq, text }) => [afterSeq, text]), [
    [silent.message.seq, 'Last section.'], [rejected.message.seq, 'The reference was unavailable.'],
  ]);
  assert.deepEqual(afterRejection.events.filter(row => row.type === 'message' && row.from === memberId).map(row => row.text), ['Posted']);

  const repeatedStart = await begin('Complete while another start is in flight');
  const gate = startGate = { sampled: deferred(), release: deferred() };
  const starting = f.rpc<{ id: string }>('members.start', { workspaceId, memberId });
  await gate.sampled.promise;
  try { await end(repeatedStart.turn, { text: 'Finished in the same session.' }); }
  finally { gate.release.resolve(); }
  assert.equal((await starting).id, sessionId);

  const timedOut = await begin('Complete after the transport times out');
  timedOut.turn.finish(timeoutError('Transport timed out'));
  const receipt = async () => deliveries((await page()).events).get(pair(timedOut.message.messageId, memberId));
  await until(async () => (await receipt())?.status === 'failed' && !(await page()).sending.length);
  await end(timedOut.turn, { text: 'Finished after the timeout.' });
  await until(async () => (await receipt())?.status === 'delivered');
  const confirmed = (await page()).unreportedTurns;

  const late = await begin('Stop before the turn settles');
  await f.rpc('members.stop', { workspaceId, memberId });
  await end(late.turn, { text: 'Late output' });
  assert.deepEqual((await page()).unreportedTurns, confirmed);
  assert.deepEqual(confirmed?.slice(2).map(row => [row.id, row.text]), [
    [`${sessionId}:${repeatedStart.turn.id}`, 'Finished in the same session.'],
    [`${sessionId}:${timedOut.turn.id}`, 'Finished after the timeout.'],
  ]);
  await f.reload();
  assert.equal((await page()).unreportedTurns, undefined);
});

test('explicit steering fails if the selected session is replaced during the capability query', async t => {
  const { rpc, live, called } = await secretaryFixture(t);
  const input = { workspaceId: 'main', memberId: 'lead' };
  const start = () => rpc<{ id: string }>('members.start', input);
  const { id: sessionId } = await start();
  live.get(sessionId)!.listedStatus = { state: 'running', nativeSessionId: 'thread' };
  const entered = deferred(), release = deferred(), call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listAdapters') {
      entered.resolve();
      await release.promise;
      return [{ targetId: 'test-cli', capabilities: { steer: true } }];
    }
    return call.call(this, method, params);
  });
  const steering = rpc('chat.steer', { ...input, text: 'Only for the original turn' });
  await entered.promise;
  try {
    await rpc('members.stop', input);
    assert.notEqual((await start()).id, sessionId);
  } finally { release.resolve(); }
  await assert.rejects(steering, { details: { code: 'STEER_TURN_ENDED' } });
  assert.deepEqual([called('harness.steer'), called('harness.send')], [[], []]);
});

test('historical member messages and reply previews keep the posting session snapshot', async t => {
  const f = await groupFixture(t), memberId = 'worker';
  const avatar = 'https://example.test/worker.png';
  await f.store.updateGroup(f.workspaceId, group => ({ ...group, members: group.members.map(member =>
    member.id === memberId ? { ...member, overrideAvatar: avatar } : member) }));
  const index = (await readSessionIndex(f.root, memberId))!;
  await writeSessionIndex(f.root, memberId, { ...index, records: [{ ...index.records[0], targetId: 'old-engine',
    'x-vortex': { ownerPluginId: PLUGIN_ID } }] });
  const caller = f.caller(memberId);
  const { messageId } = await f.send({ text: 'Original request', mentions: [memberId] });
  const first = await f.chat.tool('send_message', { text: 'Before rename', handledMessageId: messageId }, caller) as { messageId: string; seq: number };
  await f.store.updateGroup(f.workspaceId, group => ({ ...group, members: group.members.map(member =>
    member.id === memberId ? { ...member, overrideName: 'Renamed', overrideAvatar: 'data:image/png;base64,YQ==' } : member) }));
  await f.chat.tool('send_message', { text: 'After rename', handledMessageId: messageId, replyTo: first.messageId },
    { ...caller, member: { ...caller.member!, recordId: 'unconfirmed-record' } });
  const page = await f.chat.list({ workspaceId: f.workspaceId, afterSeq: first.seq });
  assert.deepEqual(page.replyPreviews?.[first.messageId]?.xAuthorSnapshot,
    { name: 'worker', harnessId: 'test-cli', targetId: 'old-engine', avatar });
  const message = page.events.find(row => row.type === 'message' && row.from === memberId);
  assert.deepEqual(message?.xAuthorSnapshot, { name: 'Renamed' });
  assert.doesNotMatch(await readFile(workspacePaths(f.root).events, 'utf8'), /data:image/);
});

test('member lists and new author snapshots follow the current seat identity after replacement', async t => {
  const f = await groupFixture(t), memberId = 'worker', caller = f.caller(memberId);
  const { messageId } = await f.send({ text: 'Request', mentions: [memberId] });
  const avatar = 'https://example.test/author.png';
  for (const [identity, name] of [['primary', '大圣女'], ['backup', '猫猫']]) {
    await writeResource(f.home, 'identity', identity, { name, harness: 'test-cli' });
    const fallbackOrigin = identity === 'backup' ? { identity: 'primary' } : undefined;
    await f.store.updateGroup(f.workspaceId, current => ({ ...current, members: current.members.map(member =>
      member.id === memberId ? { ...member, harness: undefined, identity, overrideName: '架构{identity}', overrideAvatar: avatar, fallbackOrigin } : member) }),
    undefined, { fallbackTransitionMemberId: memberId });
    const listing = await f.chat.tool('list_members', {}, caller) as { members: { id: string; name: string }[] };
    assert.equal(listing.members.find(member => member.id === memberId)?.name, '架构' + name);
    const posted = await f.chat.tool('send_message', { text: name, handledMessageId: messageId }, caller) as { messageId: string };
    const event = (await f.snapshot()).events.find((row): row is Message => row.type === 'message' && row.id === posted.messageId);
    assert.equal(event?.xAuthorSnapshot?.name, '架构' + name);
    assert.equal(event?.xAuthorSnapshot?.avatar, fallbackOrigin ? undefined : avatar);
  }
  const snapshot = await f.snapshot();
  assert.deepEqual(snapshot.events.filter((row): row is Message => row.type === 'message' && row.from === memberId)
    .map(row => row.xAuthorSnapshot?.name),
    ['架构大圣女', '架构猫猫']);
  assert.equal(snapshot.group.members.find(member => member.id === memberId)?.overrideName, '架构{identity}');
});

test('lead restart handoffs retain the posting identity after the lead changes bindings', async t => {
  const f = await groupFixture(t), avatar = 'https://example.test/lead.png';
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'primary-lead', { name: 'Primary', harness: 'test-cli' });
  await writeResource(f.home, 'identity', 'replacement-lead', { name: 'Replacement', harness: 'test-cli' });
  const setLead = (identity: string) => f.store.updateGroup(f.workspaceId, current => ({ ...current, members: current.members.map(row =>
    row.id === 'lead' ? { ...row, harness: undefined, identity, overrideName: '组长{identity}', overrideAvatar: avatar } : row) }));
  await setLead('primary-lead');
  const leadIndex = (await readSessionIndex(f.root, 'lead'))!;
  await writeSessionIndex(f.root, 'lead', { ...leadIndex, records: [{ ...leadIndex.records[0], harness: undefined,
    identity: 'primary-lead', targetId: 'original-engine', 'x-vortex': { ownerPluginId: PLUGIN_ID } }] });
  const workerIndex = (await readSessionIndex(f.root, 'worker'))!;
  await writeSessionIndex(f.root, 'worker', { ...workerIndex, records: [{ ...workerIndex.records[0], 'x-vortex': { ownerPluginId: PLUGIN_ID } }] });
  stubCapabilities(t, f, { 'sessions.openMember': () => f.open('worker-next') });
  const root = await f.send({ text: 'Existing request' });
  const { handoffMessageId } = await f.chat.tool('restart_member', { memberId: 'worker', handoffNote: 'Continue this request' }, f.caller('lead')) as {
    handoffMessageId: string;
  };
  const readHandoff = async () => (await f.chat.list({ workspaceId: f.workspaceId })).events.find((row): row is Message =>
    row.type === 'message' && row.id === handoffMessageId);
  const before = await readHandoff();
  assert.deepEqual([before?.from, before?.rootUserMessageId, before?.xAuthorSnapshot], ['lead', root.messageId,
    { name: '组长Primary', identity: 'primary-lead', harnessId: 'test-cli', targetId: 'original-engine', avatar }]);
  await setLead('replacement-lead');
  assert.deepEqual((await readHandoff())?.xAuthorSnapshot, before?.xAuthorSnapshot);
});

test('unreported turn history is bounded per workspace and captures only the last assistant text', () => {
  const tracker = new LiveTurnTracker(), sessionId = 'live';
  for (let turn = 0; turn < 21; turn++) {
    const messageId = `turn-${turn}`;
    tracker.groupTurn(sessionId, { workspaceId: 'first', memberId: 'worker', recordId: 'worker-record', messageId,
      anchor: { messageId: `user-${turn}`, seq: turn + 1 } });
    const result: HarnessTurnResult = { messageId, nativeSessionId: 'native', accepted: true, complete: true, text: 'summary', messages: [{
      id: 'assistant', role: 'assistant', parts: [{ type: 'text', text: 'credential=omitted\n\n' + '长'.repeat(3000) }, { type: 'reasoning', text: 'hidden' }],
    }] };
    const completed = tracker.completeGroupTurn(sessionId, result)!;
    assert.equal(tracker.completeGroupTurn(sessionId, result), undefined);
    assert.ok(Buffer.byteLength(completed.notice.text) <= 8192);
    assert.equal(Array.from(completed.notice.preview).length, 180);
    assert.match(completed.notice.text, /^长+…$/);
    tracker.addNotice(completed.workspaceId, { ...completed.notice, afterSeq: turn });
  }
  assert.deepEqual(tracker.noticesFor('first')?.map(row => row.afterSeq), Array.from({ length: 20 }, (_, turn) => turn + 1));
  assert.equal(tracker.noticesFor('other'), undefined);
  tracker.forgetGroup('first');
  assert.equal(tracker.noticesFor('first'), undefined);
});

test('group delivery settles acknowledgements and scopes quoted replies to their recipients', async t => {
  const f = await groupFixture(t), send = (text: string) => f.send({ text, mentions: ['reader'] });
  const queued = await send('Queued'), unsure = await send('Unverified');
  await f.chat.tool('read_unread', { ackSeq: queued.seq }, f.caller('reader'));
  await f.store.append(await f.snapshot(), { type: 'delivery', to: 'reader', messageId: unsure.messageId, status: 'unverified', auto: false });
  await f.chat.tool('ack_message', { messageId: unsure.messageId }, f.caller('reader'));
  const receipts = await f.receipts();
  assert.deepEqual([queued, unsure].map(row => receipts.get(pair(row.messageId, 'reader'))?.reason), ['READ_ACKNOWLEDGED', 'MEMBER_CONFIRMED']);
  const user = await f.send({ text: 'Root' });
  const post = (part: string, text?: string) => f.chat.tool('send_message',
    { text, parts: [{ to: ['worker'], text: part }], handledMessageId: user.messageId, cc: ['reader'] }, f.caller('lead')) as Promise<{ messageId: string }>;
  const segmented = await post('Private segment', 'Shared preamble'), privateOnly = await post('No preamble private segment');
  const latest = await f.receipts(), receipt = (to: string) => latest.get(pair(segmented.messageId, to))?.status;
  assert.deepEqual([receipt('worker'), receipt('reader')], ['queued', undefined]);
  const quoted = (text: string, replyTo: string) => f.send({ text, mentions: ['reader'], replyTo });
  const deliver = (messageId: string) => {
    f.states.set('reader', 'idle'); f.delivery.kick(f.workspaceId, 'reader'); return f.deliveredPrompt(messageId, 'reader');
  };
  const single = await quoted('Single quote', segmented.messageId), prompt = await deliver(single.messageId);
  assert.ok((await f.receipts()).has(pair(single.messageId, 'lead')));
  assert.match(prompt, /回复.*\n> Shared preamble/); assert.match(prompt, /抄送给你的上文[\s\S]*Shared preamble/);
  f.states.delete('reader');
  await quoted('Batch quote one', segmented.messageId);
  const last = await quoted('Batch quote two', privateOnly.messageId), batch = await deliver(last.messageId);
  assert.match(batch, /共 2 条群消息[\s\S]*> Shared preamble[\s\S]*Batch quote two/);
  const long = await f.send({ text: `${'a'.repeat(241)} TAIL_73`, mentions: ['worker'] });
  const quotes = [[segmented.messageId, 'Shared preamble\n\nPrivate segment'], [privateOnly.messageId, 'No preamble private segment'],
    [long.messageId, 'Short preview']].map(([messageId, excerpt]) => ({ messageId, excerpt, whole: true }));
  const { messageId } = await f.send({ text: 'Whole message quotes', mentions: ['reader'], quotes }), wholePrompt = await f.deliveredPrompt(messageId, 'reader');
  assert.match(wholePrompt, /^> Shared preamble$[\s\S]*^> a+ TAIL_73$/m);
  for (const text of [prompt, batch, wholePrompt]) assert.doesNotMatch(text, /private segment/i);
});
test('stalled delivery alerts the running lead with idle alerts off and retries secretary timeouts', async t => {
  const f = await groupFixture(t, { ...group, secretaryId: 'patrol', coSecretaryIds: ['deputy'], idleWatch: { enabled: false, leadMinutes: 1, escalateMinutes: 2 } });
  f.states.set('lead', 'running');
  const project = await f.store.project(f.workspaceId);
  await f.store.appendEvent(project, { type: 'message', from: 'user', text: 'Pending', mentions: ['worker'], rootUserMessageId: 'pending' }, 'pending');
  await f.store.appendEvent(project, { type: 'delivery', messageId: 'pending', to: 'worker', auto: false, status: 'queued' });
  let scans = 0, attempts = 0, active: Promise<boolean> | undefined;
  const watcher = f.watch({ intervalMs: 10, stalledMinutes: 0, onSnapshot: () => scans++,
    onEscalateToSecretary: async ({ escalatedId, secretaryId }) => {
      assert.equal(secretaryId, 'patrol');
      if (++attempts === 1) throw new Error('Secretary timed out');
      return { accepted: true, start: () => { active = watcher.isActiveSecretaryEscalation(f.workspaceId, escalatedId, 'patrol'); } };
    } });
  t.mock.method(Date, 'now', () => new Date().getTime() + 121_000);
  await until(() => scans >= 5 && active !== undefined); assert.deepEqual([attempts, await active], [2, true]);
  const notices = (await f.snapshot()).events.flatMap(e => e.type === 'message' && e.from === 'system' && e.text.includes('成员投递滞留') ? [e.mentions] : []);
  assert.deepEqual(notices, [['lead']]);
});
test('forwarding continues beyond the former 100-message cap', () => {
  const events: Message[] = [];
  for (let seq = 1; seq <= 105; seq++) {
    const from = seq === 1 ? 'user' : seq % 2 === 0 ? 'lead' : 'worker', to = from === 'lead' ? 'worker' : 'lead';
    const message: Message = { type: 'message', seq, id: String(seq), ts: stamp, from, text: 'Forward', mentions: [to], rootUserMessageId: '1' };
    assert.deepEqual(route(events, group, message).deliveries.map(row => row.to), [to]); events.push(message);
  }
});
test('exited, error and unknown member states preserve an active idle cycle', async t => {
  const f = await groupFixture(t), file = join(dirname(workspacePaths(f.root).events), 'idle-watch.json');
  const original = { cycleId: 'idle', idleSinceMs: Date.now(), startSeq: 0 };
  await writeJsonAtomic(file, original); f.states.set('lead', 'idle');
  let observed: string | undefined;
  f.watch({ intervalMs: 10, onSnapshot: (_, rows) => { observed = rows.find(row => row.memberId === 'worker')?.status.state; } });
  for (const state of ['exited', 'error', 'unknown'] as const) {
    f.states.set('worker', state); await until(() => observed === state);
    const cycle = await f.store.queue.run(() => readJsonFile<typeof original>(file)); assert.equal(cycle?.idleSinceMs, original.idleSinceMs);
  }
});
test('a delayed idle sweep preserves the newer running status', async t => {
  const f = await groupFixture(t), captured = deferred(), release = deferred(), observed = deferred<string>(), list = f.members.listSessions.bind(f.members);
  f.states.set('lead', 'unknown'); await f.members.find(f.workspaceId, 'lead');
  await writeJsonAtomic(join(dirname(workspacePaths(f.root).events), 'idle-watch.json'), { cycleId: 'due', idleSinceMs: Date.now() - 180_000, startSeq: 0 });
  t.mock.method(f.members, 'listSessions', async () => { const rows = await list(); captured.resolve(); await release.promise; return rows; }, { times: 1 });
  f.watch({ onSnapshot: (_, rows) => observed.resolve(rows[0].status.state) });
  t.after(() => release.resolve());
  await captured.promise; f.states.set('lead', 'running'); const fresh = await f.members.status({ workspaceId: f.workspaceId }); release.resolve();
  assert.deepEqual([fresh[0].status.state, await observed.promise], ['running', 'running']); await f.store.queue.run(async () => {});
  assert.equal((await f.snapshot()).events.length, 0);
});
test('quota exhaustion pauses delivery, steering and idle reminders until recovery', async t => {
  const pluginId = 'hikoo.gate-of-ai', gatewayId = 'budget', worker = { id: 'worker', name: 'Worker', identity: 'metered', role: '' };
  const f = await groupFixture(t, { ...group, members: [group.members[0], worker] }, { worker: gatewayId });
  await writeResource(f.home, 'identity', worker.identity, { name: 'Metered', harness: 'test-cli', gateway: 'replacement' });
  const events = t.mock.method(f.store.host, 'emitEvent'), quota = f.delivery.quota!;
  const assertEvent = (payload: Document) => assert.deepEqual(events.mock.calls.at(-1)?.arguments[1], payload);
  const now = Date.now(), windows = [300, 100].map(ms => ({ key: String(ms), remaining: 0, resetsAt: new Date(now + ms).toISOString() }));
  const blocked: GatewayQuotaSnapshot = { gatewayId, state: 'exhausted', checkedAt: stamp, source: 'adapter-query' };
  const change = (snapshot: GatewayQuotaSnapshot) => f.emit(pluginId + '.quota.changed', { gatewayId, snapshot });
  const send = (memberId = worker.id) => f.send({ text: 'Queued work', mentions: [memberId] }).then(row => row.messageId);
  const status = async (id: string, memberId = worker.id) => (await f.receipts()).get(pair(id, memberId))?.status;
  const steer = (memberId: string) => f.chat.steer({ workspaceId: f.workspaceId, memberId, text: 'Steer' });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now }); f.states.set(worker.id, 'idle'); f.gateway.installed = true;
  change({ ...blocked, windows }); assertEvent({ scope: 'gateway', scopeId: gatewayId, gatewayId });
  assert.deepEqual(await f.delivery.dispatchPatrol(f.workspaceId, worker.id, async () => ({ text: 'Patrol', maxSeq: 1 })), { outcome: 'skipped' });
  await assert.rejects(steer(worker.id), { details: { code: 'GATEWAY_QUOTA_EXHAUSTED', gatewayId } });
  const waiting = await send(); await f.delivery.pump(f.workspaceId); assert.equal(await status(waiting), 'queued');
  const watcher = f.watch();
  await watcher['check'](f.workspaceId, async () => ({ versions: f.members.captureVersions(), sessions: await f.members.listSessions() }));
  assert.ok((await f.snapshot()).events.every(row => row.type !== 'message' || row.from !== 'system'));
  watcher.close();
  const reads = stubCapabilities(t, f, {
    'gateways.quota.get': () => ({ snapshots: [Date.now() < now + 300 ? { ...blocked, windows: windows.slice(0, 1) } : { ...blocked, state: 'ok' }] }),
    'quota.list': () => { throw new Error('Quota read unavailable'); },
    'sessions.openMember': () => f.open('lead'),
  });
  t.mock.timers.tick(150);
  await until(async () => quota.get(gatewayId)?.windows?.length === 1 && await status(waiting) === 'queued');
  t.mock.timers.tick(200); await until(async () => await status(waiting) === 'delivered');
  t.mock.timers.tick(1_000);
  assert.deepEqual(reads.mock.calls.filter(call => call.arguments[1] === 'gateways.quota.get').map(call => call.arguments[2]), [{ refresh: false }, { refresh: false }]);
  change(blocked); const receipt = await send(); await f.delivery.pump(f.workspaceId); assert.equal(await status(receipt), 'queued');
  emitQuota(f, 'account', 'work', 'exhausted'); assertEvent({ scope: 'account', scopeId: 'work' });
  f.emit('throne.plugin.stopped', { pluginId }); await until(async () => await status(receipt) === 'delivered');
  assert.ok(quota.isScopeExhausted({ scope: 'account', id: 'work' }));
  const native = { scope: 'harness', id: 'test-cli' } as const;
  const runtimeError = (resetsAt?: string) => emitQuota(f, native.scope, native.id, 'exhausted', resetsAt, 'runtime-error');
  for (const reset of [undefined, 'invalid', stamp, new Date().toISOString()]) {
    runtimeError(reset);
    assert.equal(quota.isScopeExhausted(native), false);
  }
  for (const cold of [true, false]) {
    const gate = cold ? t.mock.method(quota, 'isScopeExhausted') : undefined;
    runtimeError(new Date(Date.now() + 100).toISOString());
    const pending = await send('lead');
    await f.delivery.pump(f.workspaceId); assert.equal(await status(pending, 'lead'), 'queued');
    if (gate) await until(() => gate.mock.calls.some(call => call.result === true));
    else await assert.rejects(steer('lead'), { details: { code: 'QUOTA_EXHAUSTED', scope: 'harness', scopeId: 'test-cli' } });
    t.mock.timers.tick(150);
    await until(async () => await status(pending, 'lead') === 'delivered');
    assert.deepEqual([(await f.members.status({ workspaceId: f.workspaceId }))[0].quota?.state, reads.mock.calls.filter(call => call.arguments[1] === 'sessions.openMember').length], ['ok', 1]);
  }
});
test('gateway throttling replaces an exhausted snapshot and resumes queued delivery', async t => {
  const gatewayId = 'budget', worker = { id: 'worker', name: 'Worker', identity: 'metered', role: '' };
  const f = await groupFixture(t, { ...group, members: [group.members[0], worker] }, { worker: gatewayId });
  await writeResource(f.home, 'identity', worker.identity, { name: 'Metered', harness: 'test-cli', gateway: gatewayId });
  f.states.set(worker.id, 'idle');
  f.gateway.installed = true;
  const topic = 'hikoo.gate-of-ai.quota.changed', quota = f.delivery.quota!;
  const blocked = { gatewayId, state: 'exhausted', source: 'adapter-query', checkedAt: stamp };
  f.emit(topic, { gatewayId, snapshot: blocked });
  const { messageId } = await f.send({ text: 'Continue after throttle', mentions: [worker.id] });
  const receipt = async () => (await f.receipts()).get(pair(messageId, worker.id))?.status;
  await f.delivery.pump(f.workspaceId);
  assert.equal(await receipt(), 'queued');

  const resetsAt = new Date(Date.now() + 30_000).toISOString();
  const windows = [{ key: 'rpm', remaining: 0, resetsAt }];
  const limited = { ...blocked, state: 'rate_limited', remaining: 42.5, windows, resetsAt, source: 'response-header' };
  f.emit(topic, { gatewayId, snapshot: limited });
  await until(async () => await receipt() === 'delivered');
  const member = (await f.members.status({ workspaceId: f.workspaceId })).find(row => row.memberId === worker.id);
  assert.deepEqual([member?.quota?.state, member?.quota?.remaining, member?.quota?.windows, member?.quota?.resetsAt],
    ['unknown', 42.5, windows, resetsAt]);
  assert.equal(quota.isScopeExhausted({ scope: 'gateway', id: gatewayId }), false);
  stubCapabilities(t, f, { 'gateways.quota.get': () => ({ snapshots: [limited] }) });
  const { snapshots: [refreshed] } = await quota.refreshScopes([{ scope: 'gateway', id: gatewayId }]);
  assert.deepEqual([refreshed.state, refreshed.resetsAt], ['unknown', resetsAt]);
});

test('quota events append private warnings once per level and cycle to the bound secretary or chief', async t => {
  const f = await groupFixture(t, { ...group, secretaryId: 'owner', members: [{ id: 'lead', name: 'Lead', identity: 'managed', role: '' }] });
  f.states.set('lead', 'idle'); await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'managed', { name: 'Managed', harness: 'test-cli', accountId: 'work' });
  const calls = stubCapabilities(t, f, { 'harnessAccounts.list': () => ({ accounts: [{ id: 'work', label: ' Work Plan ', accountLabel: 'Fallback' }] }) });
  const { rpc, reload } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  for (const id of ['chief', 'owner', 'other'])
    await rpc('secretary.create', { id, name: id, ...(id === 'owner' ? { identity: 'managed' } : { harness: 'test-cli' }) });
  const warning = t.mock.method(Secretary.prototype, 'notifyQuotaAlert');
  const settleAlerts = () => Promise.all(warning.mock.calls.map(call => call.result));
  const view = async (secretaryId: string) => {
    await settleAlerts();
    return rpc<Awaited<ReturnType<Secretary['get']>>>('secretary.get', { secretaryId });
  };
  const alerts = async (id: string) => (await view(id)).chat.flatMap(row => row.quotaAlert ?? []);
  const now = Math.floor(Date.now() / 60_000) * 60_000 + 59_000; t.mock.timers.enable({ apis: ['Date'], now });
  const change = (state: QuotaState, hours = 1, usedPercent?: number, jitter = 0, windowKey?: string) =>
    emitQuota(f, 'harness', 'test-cli', state, new Date(now + hours * 3_600_000 + jitter).toISOString(), 'harness-event', usedPercent, windowKey);
  change('low', 1, 90);
  assert.deepEqual(await alerts('owner'), []);
  f.states.set('lead', 'running');
  change('low', 1, 85);
  assert.deepEqual(await alerts('owner'), []);
  t.mock.timers.tick(5 * 60_000);
  change('low', 1, 90);
  change('low', 1, 90, 1_000);
  await settleAlerts();
  for (const state of ['low', 'low', 'exhausted', 'low', 'exhausted'] as const) change(state);
  assert.deepEqual((await alerts('owner')).map(alert => [alert.level, alert.affectedNames]), [
    ['low', ['Lead', 'chief', 'other']], ['exhausted', ['Lead', 'chief', 'other']] ]);
  await reload();
  change('low', 1, 90, 1_000);
  assert.equal((await alerts('owner')).length, 2);
  change('exhausted', 1, 100, 0, '7d');
  assert.deepEqual((await alerts('owner')).map(alert => alert.windowKey), ['5h', 'balance', '7d']);
  const rootPath = join(f.base, 'other'); await mkdir(rootPath);
  await f.store.create({ workspace: { id: 'other', name: 'Other', rootPath, repos: [] }, group: { ...group, secretaryId: 'other' } });
  change('exhausted', 2); assert.equal((await alerts('chief')).length, 1);
  await reload(); change('exhausted', 2); assert.equal((await alerts('chief')).length, 1);
  t.mock.timers.tick(1); change('ok', 2); change('exhausted', 2);
  emitQuota(f, 'account', 'work', 'exhausted');
  const owner = await view('owner'), account = owner.chat.at(-1)?.quotaAlert;
  assert.deepEqual([account?.scopeName, account?.affectedNames, owner.quota?.scopeId], ['Work Plan', ['owner'], 'work']);
  const listed = (await rpc<Awaited<ReturnType<Secretary['list']>>>('secretary.list')).secretaries.map(item => item.quota?.scopeId);
  assert.deepEqual([listed, owner.chat.length, (await alerts('chief')).length, (await alerts('other')).length], [['test-cli', 'work', 'test-cli'], 4, 2, 0]);
  assert.ok(!calls.mock.calls.some(({ arguments: [, method] }) => /^(?:sessions\.open|harness\.send|quota\.refresh)/.test(method)));
});

test('a window limits delivery and quota alerts to its model bucket, and recovery releases queued work', async t => {
  const profiles = [
    { id: 'claude', name: 'Claude', model: 'claude-sonnet-4-6', quotaBuckets: ['3p'] },
    { id: 'gemini', name: 'Gemini', model: 'gemini-4-neon', quotaBuckets: ['gemini'] },
    { id: 'custom', name: 'Custom', model: 'custom-lab-x1' },
  ];
  const harnessId = 'test-cli';
  const f = await groupFixture(t, { ...group, members: group.members.map(({ id, role }, index) =>
    ({ id, role, name: profiles[index].name, identity: profiles[index].id })) });
  await writeResource(f.home, 'harness', harnessId, { id: harnessId, targetId: harnessId, entryPath: process.execPath });
  for (const { id, name, model } of profiles) await writeResource(f.home, 'identity', id, { name, model, harness: harnessId });
  for (const member of group.members) f.states.set(member.id, 'idle');
  stubCapabilities(t, f, {
    'identities.list': () => ({ identities: profiles.map(profile => ({ ...profile, ref: { identity: profile.id }, harnessId, targetId: harnessId })), issues: [] }),
    'harnesses.resolveModelQuotaBuckets': ({ model }) => ({ quotaBuckets: profiles.find(row => row.model === model)?.quotaBuckets }),
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  await rpc('secretary.create', { id: 'chief', name: 'Chief', identity: 'gemini' });
  const catalog = await rpc<Awaited<ReturnType<typeof f.store.list>>>('groups.list');
  assert.deepEqual(catalog.identities.map(item => item.quotaBuckets), [['3p'], ['gemini'], undefined]);

  const warning = t.mock.method(Secretary.prototype, 'notifyQuotaAlert');
  const checkedAt = new Date().toISOString();
  const claudeReset = new Date(Date.now() + 3_600_000).toISOString(), geminiReset = new Date(Date.now() + 7_200_000).toISOString();
  const change = (cl: number, ge: number) => f.emit(CORE_QUOTA_CHANGED_EVENT, {
    scope: 'harness', scopeId: harnessId, snapshot: { scope: 'harness', scopeId: harnessId, checkedAt, source: 'adapter-query',
      state: cl === 100 || ge === 100 ? 'exhausted' : 'ok',
      resetsAt: cl === 100 ? claudeReset : geminiReset, windows: [
        { key: '3p-5h', bucket: '3p', label: 'GPT 5h', usedPercent: cl, remaining: 100 - cl, limit: 100, unit: 'requests', resetsAt: claudeReset },
        { key: 'gemini-5h', bucket: 'gemini', usedPercent: ge, remaining: 100 - ge, limit: 100, unit: 'requests', resetsAt: geminiReset },
      ] },
  });
  change(100, 20);
  await Promise.all(warning.mock.calls.map(call => call.result));
  const { chat } = await rpc<Awaited<ReturnType<Secretary['get']>>>('secretary.get', { secretaryId: 'chief' });
  assert.deepEqual(chat.flatMap(row => row.quotaAlert ? [[row.quotaAlert.bucket, row.quotaAlert.windowLabel, row.quotaAlert.resetsAt, row.quotaAlert.affectedNames]] : []),
    [['3p', 'GPT 5h', claudeReset, ['Claude', 'Custom']]]);

  const { messageId } = await rpc<{ messageId: string }>('chat.send', { workspaceId: f.workspaceId, text: 'Quota fixture', mentions: ['lead', 'worker'] });
  await f.deliveredPrompt(messageId, 'worker');
  assert.equal((await f.receipts()).get(pair(messageId, 'lead'))?.status, 'queued');
  change(25, 100);
  await f.deliveredPrompt(messageId, 'lead');
  await Promise.all(warning.mock.calls.map(call => call.result));
  change(25, 20);
  const [lead, worker] = await rpc<Awaited<ReturnType<Members['status']>>>('members.status', { workspaceId: f.workspaceId });
  assert.deepEqual([lead, worker].map(({ quota }) => [quota?.state, ...quota?.windows?.map(
    ({ usedPercent, remaining, limit, unit, resetsAt }) => [usedPercent, remaining, limit, unit, resetsAt]) ?? []]),
    [['ok', [25, 75, 100, 'requests', claudeReset]], ['ok', [20, 80, 100, 'requests', geminiReset]]]);
});

test('an exhausted quota warning suppresses a delayed low warning in the same window', { timeout: 5000 }, async t => {
  const f = await groupFixture(t), { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  f.states.set('lead', 'running');
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await rpc('secretary.create', { id: 'chief', name: 'Chief', harness: 'test-cli' });
  const sampled = deferred(), release = deferred(), { context, warning } = quotaAlertContext(t);
  let paused = false;
  stubCapabilities(t, f, { 'harness.listSessions': async () => {
    if (!paused && context.getStore()) {
      paused = true;
      sampled.resolve();
      await release.promise;
    }
    return f.listSessions();
  } });
  t.after(() => release.resolve());
  const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const change = (level: 'low' | 'exhausted', windowKey: string) => {
    emitQuota(f, 'harness', 'test-cli', level, resetsAt, 'harness-event', level === 'low' ? 90 : 100, windowKey);
    return warning.mock.calls.at(-1)!.result;
  };
  const low = change('low', '5h');
  await sampled.promise;
  try { assert.equal(await change('exhausted', '5h'), true); }
  finally { release.resolve(); }
  assert.equal(await low, true);
  assert.equal(await change('low', '7d'), true);
  assert.equal(await change('exhausted', '7d'), true);
  const { chat } = await rpc<Awaited<ReturnType<Secretary['get']>>>('secretary.get', { secretaryId: 'chief' });
  assert.deepEqual(chat.flatMap(row => row.quotaAlert ? [[row.quotaAlert.windowKey, row.quotaAlert.level]] : []), [
    ['5h', 'exhausted'], ['7d', 'low'], ['7d', 'exhausted'],
  ]);
});

test('a non-urgent quota alert cools for five minutes and an exhausted alert can interrupt the cooldown', async t => {
  const f = await groupFixture(t), now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const attempted: string[] = [];
  f.delivery.quota!.setAlertHandler(async (_, { level }) => { attempted.push(level); return false; });
  const resetsAt = new Date(now + 60 * 60_000).toISOString();
  const change = (state: 'low' | 'exhausted') => emitQuota(f, 'harness', 'test-cli', state, resetsAt, 'harness-event', 90);

  change('low');
  await Promise.resolve();
  t.mock.timers.tick(5 * 60_000 - 1);
  change('low');
  assert.deepEqual(attempted, ['low']);
  change('exhausted');
  assert.deepEqual(attempted, ['low', 'exhausted']);
  t.mock.timers.tick(1);
  change('low');
  assert.deepEqual(attempted, ['low', 'exhausted', 'low']);
});

test('deleting the secretary after quota alert preflight leaves the item deleted', { timeout: 5000 }, async t => {
  const f = await groupFixture(t), { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await rpc('secretary.create', { id: 'chief', name: 'Chief', harness: 'test-cli' });
  const checked = deferred<boolean>(), release = deferred(), has = Secretary.prototype.has;
  const { context, warning } = quotaAlertContext(t);
  let paused = false;
  t.mock.method(Secretary.prototype, 'has', async function (this: Secretary, id: string) {
    const exists = await has.call(this, id);
    if (!paused && id === 'chief' && context.getStore()) {
      paused = true;
      checked.resolve(exists);
      await release.promise;
    }
    return exists;
  });
  emitQuota(f, 'harness', 'other-cli', 'exhausted');
  const existed = await checked.promise;
  let deleted = false;
  const deleting = rpc('secretary.delete', { secretaryId: 'chief' }).then(() => { deleted = true; });
  try {
    assert.equal(existed, true);
    await until(() => deleted);
  } finally {
    release.resolve();
    await deleting;
  }
  assert.equal(await warning.mock.calls[0].result, false);
  await assert.rejects(stat(join(f.home, 'secretary', 'items', 'chief')), { code: 'ENOENT' });
});

test('explicit delivery retry checks quota and atomically rejects duplicate or cancelled resends', async t => {
  const f = await groupFixture(t);
  const to = 'worker';
  const { messageId } = await f.send({ text: 'Retry this work', mentions: [to] });
  const resend = () => f.chat.resend({ workspaceId: f.workspaceId, messageId, to });
  const fail = async (reason: string) => f.store.append(await f.snapshot(), {
    type: 'delivery', messageId, to, status: 'failed', auto: false, reason,
  });
  await fail('DELIVERY_REJECTED');
  emitQuota(f, 'harness', 'test-cli', 'exhausted');
  await assert.rejects(resend(), { details: { code: 'QUOTA_EXHAUSTED' } });
  assert.equal((await f.receipts()).get(pair(messageId, to))?.status, 'failed');
  emitQuota(f, 'harness', 'test-cli', 'ok');
  const key = f.members.key(f.workspaceId, to);
  t.mock.method(f.members, 'find', async () => { f.delivery.sending.add(key); return undefined; }, { times: 1 });
  await assert.rejects(resend(), { code: 'BUSY' });
  f.delivery.sending.delete(key);
  const results = await Promise.allSettled([resend(), resend()]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal((await f.receipts()).get(pair(messageId, to))?.status, 'queued');
  for (const reason of ['IDLE_REMINDER_CANCELLED', '空闲周期已结束，提醒取消。', 'MEMBER_DISABLED', 'STEER_TURN_ENDED']) {
    await fail(reason);
    await assert.rejects(resend(), { code: 'INVALID_ARGUMENT' });
    assert.equal((await f.receipts()).get(pair(messageId, to))?.reason, reason);
  }
});

test('chat.resend requires confirmation for unverified steering, including legacy receipts', async t => {
  const f = await groupFixture(t), { workspaceId } = f, to = 'worker';
  const steer = t.mock.fn((_p: Document) => ({ accepted: false, outcome: 'unverified', reason: 'STEER_BRIDGE_UNCONFIRMED' }));
  stubCapabilities(t, f, {
    'harness.listAdapters': () => [{ targetId: 'test-cli', capabilities: { steer: true } }],
    'harness.steer': steer,
  });
  f.states.set(to, 'running');
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  const send = (text: string) => rpc<{ messageId: string }>('chat.send', { workspaceId, text, mentions: [to] });
  const page = () => rpc<{ events: GroupEvent[]; steering: string[] }>('chat.list', { workspaceId });
  const receipt = async (messageId: string) => deliveries((await page()).events).get(pair(messageId, to));
  const resend = (messageId: string, confirmUncertain?: boolean) => rpc('chat.resend', { workspaceId, messageId, to, confirmUncertain });
  const legacyReason = 'STEER_BRIDGE_UNCONFIRMED: 无法确认送达';

  const { messageId } = await send('Steered group request');
  await until(async () => Boolean((await receipt(messageId))?.reason?.includes('确认没收到再重发')) && !(await page()).steering.includes(to));
  const failed = await receipt(messageId);
  await assert.rejects(resend(messageId), { details: { code: 'RESEND_CONFIRMATION_REQUIRED' } });
  assert.equal(steer.mock.callCount(), 1);
  assert.ok(steer.mock.calls[0].arguments[0].messageId);
  assert.equal(failed?.xTurnId, steer.mock.calls[0].arguments[0].messageId);
  assert.deepEqual(await receipt(messageId), failed);
  assert.deepEqual(f.sent, []);

  f.states.delete(to);
  assert.deepEqual(await resend(messageId, true), { queued: true });
  assert.equal((await receipt(messageId))?.reason, 'USER_REQUESTED_RESEND');

  for (const reason of [legacyReason, 'Turn interrupted.']) {
    const { messageId: legacyId } = await send('Request with a legacy uncertainty receipt');
    await f.store.append(await f.snapshot(), { type: 'delivery', messageId: legacyId, to, status: 'failed', auto: false, reason });
    await assert.rejects(resend(legacyId, false), { details: { code: 'RESEND_CONFIRMATION_REQUIRED' } });
    assert.equal((await receipt(legacyId))?.reason, reason);
    assert.deepEqual(await resend(legacyId, true), { queued: true });
  }
});

test('native interruption stays neutral across reload and other failures require resend confirmation', async t => {
  const { rpc, reload, emit } = await secretaryFixture(t), workspaceId = 'main', to = 'lead';
  const { id: sessionId } = await rpc<{ id: string }>('members.start', { workspaceId, memberId: to });
  const attempts: { id: string; result: ReturnType<typeof deferred<HarnessTurnResult>> }[] = [], call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params: Document = {}) {
    if (method !== 'harness.send') return call.call(this, method, params);
    const result = deferred<HarnessTurnResult>();
    attempts.push({ id: String(params.messageId), result });
    return result.promise;
  });
  const page = () => rpc<{ events: GroupEvent[]; sending: string[] }>('chat.list', { workspaceId });
  const cases = [
    { restart: false, error: 'Turn interrupted.', status: 'delivered' },
    { restart: true, error: 'Turn interrupted.', status: 'delivered' },
    { restart: true, error: 'Connection lost.', status: 'failed' },
  ] as const;
  for (const { restart, error, status } of cases) {
    const next = attempts.length;
    const { messageId } = await rpc<{ messageId: string }>('chat.send', { workspaceId, text: 'Run this work once', mentions: [to] });
    await until(() => attempts.length > next);
    const { id, result } = attempts[next];
    const text = 'Partial output';
    emit(sessionId, { type: 'turn-started', messageId: id });
    emit(sessionId, { type: 'text-delta', messageId: id, delta: text });
    if (restart) await reload();
    emit(sessionId, { type: 'turn-failed', messageId: id, error });
    result.resolve({ messageId: id, nativeSessionId: 'thread', accepted: true, complete: false, error, text });
    const receipt = async () => deliveries((await page()).events).get(pair(messageId, to));
    await until(async () => (await receipt())?.status === status && !(await page()).sending.includes(to));
    const saved = await receipt();
    await assert.rejects(rpc('chat.resend', { workspaceId, messageId, to }),
      status === 'failed' ? { details: { code: 'RESEND_CONFIRMATION_REQUIRED' } } : { code: 'INVALID_ARGUMENT' });
    if (status === 'failed') {
      assert.equal(saved?.xTurnId, id);
      assert.equal(saved?.reason, error);
    } else {
      assert.match(saved?.reason ?? '', /回复意外中断。请先查看对应会话/);
    }
    assert.deepEqual(await receipt(), saved);
    assert.equal(attempts.length, next + 1);
  }
});

test('quota alert sampling cannot discard a session started after the list request', async t => {
  const f = await groupFixture(t, { ...group, members: [group.members[0]] });
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  const opening = deferred(), allowOpen = deferred();
  let opened = 0;
  stubCapabilities(t, f, { 'sessions.openMember': async () => {
    opening.resolve();
    await allowOpen.promise;
    return f.open('started-' + ++opened);
  } });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  await rpc('secretary.create', { id: 'chief', name: 'Chief', harness: 'test-cli' });
  const { context: samplingQuota } = quotaAlertContext(t);
  const sampled = deferred(), release = deferred(), listSessions = Members.prototype.listSessions;
  let hold = true;
  t.mock.method(Members.prototype, 'listSessions', async function (this: Members) {
    const sessions = await listSessions.call(this);
    if (hold && samplingQuota.getStore()) {
      hold = false;
      sampled.resolve();
      await release.promise;
    }
    return sessions;
  });
  const start = () => rpc<{ id: string }>('members.start', { workspaceId: f.workspaceId, memberId: 'lead' });
  const starting = start();
  let first: { id: string };
  try {
    await opening.promise;
    emitQuota(f, 'harness', 'test-cli', 'exhausted', new Date(Date.now() + 3_600_000).toISOString(), 'response-header');
    await sampled.promise;
    allowOpen.resolve();
    first = await starting;
  } finally {
    allowOpen.resolve();
    release.resolve();
  }
  await until(async () => (await rpc<Awaited<ReturnType<Secretary['get']>>>('secretary.get', { secretaryId: 'chief' })).chat
    .some(row => row.quotaAlert?.level === 'exhausted'));
  assert.deepEqual([(await start()).id, ...f.states.keys()], [first.id, first.id]);
});

test('quota alert scan failure keeps an unindexed session and retries on the next event', async t => {
  const f = await groupFixture(t, { ...group, members: [group.members[0]] });
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  const { context: samplingQuota, warning } = quotaAlertContext(t);
  let failScan = true, opened = 0;
  stubCapabilities(t, f, {
    'sessions.openMember': () => f.open('started-' + ++opened),
    'harness.listSessions': () => {
      if (failScan && samplingQuota.getStore()) {
        failScan = false;
        throw timeoutError('Session list unavailable');
      }
      return f.listSessions();
    },
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  await rpc('secretary.create', { id: 'chief', name: 'Chief', harness: 'test-cli' });
  const start = () => rpc<{ id: string }>('members.start', { workspaceId: f.workspaceId, memberId: 'lead' });
  const { id } = await start();
  assert.ok(!(await readSessionIndex(f.root, 'lead'))?.records.some(record => record.nativeSessionId === id));
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const warn = () => emitQuota(f, 'harness', 'test-cli', 'exhausted', resetsAt, 'response-header');
  const alerts = async () => {
    await Promise.allSettled(warning.mock.calls.map(call => call.result));
    const { chat } = await rpc<Awaited<ReturnType<Secretary['get']>>>('secretary.get', { secretaryId: 'chief' });
    return chat.flatMap(row => row.quotaAlert ?? []);
  };

  warn();
  const failedAlert = await alerts();
  assert.equal(failScan, false);
  const [status] = await rpc<Awaited<ReturnType<Members['status']>>>('members.status', { workspaceId: f.workspaceId });
  const startedAgain = await start();
  assert.deepEqual([status.status.state, status.sessionId, startedAgain.id, ...f.states.keys()], ['idle', id, id, id]);
  assert.deepEqual(failedAlert, []);

  warn();
  assert.deepEqual((await alerts()).map(alert => [alert.level, alert.scopeId]), [['exhausted', 'test-cli']]);
});

test('disabling a member blocks delivery and patrol falls back quietly without altering the saved target', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const f = await groupFixture(t, { ...group, patrol: { enabled: true, memberId: 'worker', intervalMinutes: 1 } });
  f.states.set('lead', 'idle'); const queued = await f.send({ text: 'Worker task', mentions: ['worker'] });
  await assert.rejects(f.chat.tool('stop_member', { memberId: 'lead' }, f.caller('worker')), { code: 'FORBIDDEN' });
  assert.deepEqual(await f.chat.tool('stop_member', { memberId: 'worker', disable: true }, f.caller('lead')),
    { memberId: 'worker', stopped: true, disabled: true, removed: false });
  const { events, group: saved } = await f.snapshot(), receipt = deliveries(events).get(pair(queued.messageId, 'worker'));
  assert.deepEqual([receipt?.reason, saved.patrol?.memberId, patrolSettings(saved).targetId], ['MEMBER_DISABLED', 'worker', 'lead']);
  await assert.rejects(f.members.start({ workspaceId: f.workspaceId, memberId: 'worker' }), { details: { code: 'MEMBER_DISABLED', memberId: 'worker' } });
  await assert.rejects(f.send({ text: 'Denied', mentions: ['worker'] }), /disabled/);
  await assert.rejects(f.chat.tool('list_members', {}, f.caller('worker')), { code: 'FORBIDDEN' });
  await f.patrol!.onGroupChanged(f.workspaceId);
  await f.send({ text: 'Observer task', mentions: ['reader'] });
  const { events: before } = await f.snapshot();
  t.mock.timers.tick(60_000);
  assert.equal(await f.patrol!.trigger(f.workspaceId, '定时巡检', true), true);
  assert.equal(f.sent[0].sessionId, 'lead');
  assert.match(f.sent[0].text, /静默巡检[\s\S]*此通知未写入群聊。/); assert.doesNotMatch(f.sent[0].text, /无需处理|无需向群里回复/);
  assert.deepEqual((await f.snapshot()).events, before);
});
test('rotation preserves the handoff before close, respects quota and rechecks the threshold', async t => {
  assert.equal(DEFAULT_HANDOFF_TIMEOUT_MS, 300_000);
  for (const edge of ['worker', 'lead', 'quota', 'threshold']) {
    const lead = edge === 'lead', target = lead ? 'lead' : 'worker', exhausted = edge === 'quota';
    const f = await groupFixture(t, { ...group, sessionRotation: { maxFileSizeMb: 1 } }), next = target + '-next', initial = deferred();
    const index = (await readSessionIndex(f.root, target))!, binding = { ownerPluginId: PLUGIN_ID, route: { mode: 'native' } };
    await writeSessionIndex(f.root, target, { ...index, records: [{ ...index.records[0], 'x-vortex': binding }] });
    await writeProgressPatch(f.root, { title: 'Build progress', status: 'blocked' }, 'user'); f.states.set(target, 'idle');
    const summaryStarted = deferred(), summary = deferred<Partial<HarnessTurnResult>>();
    const rotator = new SessionAutoRotator(f.delivery);
    f.delivery.setSessionRotator(rotator); t.after(() => rotator.close());
    const calls = stubCapabilities(t, f, {
      'harness.sessionFileSize': p => p.sessionId === target ? 2_097_152 : null,
      'worktrees.list': () => [{ memberId: target, repoId: 'repo', branch: 'review', path: f.root }],
      'sessions.activeInWorkspace': () => [{ memberId: target, recordId: target }],
      'harness.closeSession': () => f.states.delete(target),
      'sessions.openMember': () => { if (exhausted) throw new Error('New session unavailable'); return f.open(next); },
      'harness.send': async p => {
        const body = String(p.text);
        if (body.includes('自动会话换代') && lead) {
          rotator.onTurnCompleted(target);
          summaryStarted.resolve();
          return summary.promise;
        }
        if (edge === 'threshold' && body.includes('自动会话换代')) await f.store.updateGroup(f.workspaceId,
          saved => ({ ...saved, sessionRotation: { maxFileSizeMb: 100 } }));
        if (body.includes('First work')) { await initial.promise; if (exhausted) emitQuota(f, 'harness', 'test-cli', 'exhausted'); }
        f.sent.push({ sessionId: String(p.sessionId), text: body });
        return { accepted: true, complete: true, text: 'Handoff from the old session' };
      },
    });
    await f.send({ text: 'First work', mentions: [target] }); await until(() => f.delivery.sending.has(f.members.key(f.workspaceId, target)));
    const queued = await f.send({ text: 'Later work', mentions: [target] });
    if (lead) t.mock.timers.enable({ apis: ['setTimeout'] });
    initial.resolve();
    if (lead) {
      await summaryStarted.promise;
      t.mock.timers.tick(299_999);
      assert.ok(!calls.mock.calls.some(c => c.arguments[1] === 'harness.interrupt'));
      t.mock.timers.tick(1);
      t.mock.timers.reset();
    }
    await until(() => calls.mock.calls.some(c => c.arguments[1] === 'worktrees.list') && !rotator.isRotating(f.workspaceId, target));
    const notices = (await f.snapshot()).events.filter((e): e is Message => e.type === 'message' && e.from === 'system');
    if (edge === 'threshold') {
      assert.deepEqual([f.states.has(target), notices], [true, []]);
    } else {
      assert.equal(calls.mock.calls.find(c => c.arguments[1] === 'sessions.openMember')?.arguments[2]?.predecessorRecordId, target);
      assert.deepEqual(notices.map(e => e.mentions), exhausted ? [[target]] : [[target], lead ? [] : ['lead']]);
      assert.match(notices[0].text, lead || exhausted ? /本地兜底交接[\s\S]*First work[\s\S]*Build progress[\s\S]*review[\s\S]*recordId=/ : /Handoff from the old session/);
    }
    const deliveryKey = pair(exhausted ? notices[0].id : queued.messageId, target);
    await until(async () => (await f.receipts()).get(deliveryKey)?.status === (exhausted ? 'queued' : 'delivered'));
    if (edge !== 'threshold' && !exhausted) assert.match(f.sent.find(row => row.sessionId === next)!.text, /换代交接[\s\S]*Later work/);
    assert.equal(calls.mock.calls.filter(c => c.arguments[1] === 'harness.interrupt').length, Number(lead));
    summary.resolve({ accepted: true, complete: true, text: 'Late summary' });
    // The delivered receipt is visible before its cursor write finishes.
    await f.store.queue.run(f.workspaceId, async () => {});
  }
});

test('member /handoff supplies the original record on the seeded open', async t => {
  const f = await secretaryFixture(t), seat = { workspaceId: 'main', memberId: 'lead' };
  const original = await f.rpc<{ recordId: string }>('members.start', seat);
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, p: Document = {}) {
    if (method === 'harness.send' && String(p.text).startsWith('[私聊会话换代]'))
      return { accepted: true, complete: true, text: 'Keep the release scope' };
    return call.call(this, method, p);
  });
  await f.rpc('members.directSend', { ...seat, text: '/handoff' });
  const replacement = f.called('sessions.openMember').at(-1)!;
  assert.equal((replacement.handoff as Document).previousRecordId, original.recordId);
  assert.ok(!Object.hasOwn(replacement, 'predecessorRecordId'));
});

test('closing auto rotation releases a pending handoff immediately without opening a replacement', { timeout: 3_000 }, async t => {
  const f = await groupFixture(t, { ...group, sessionRotation: { maxFileSizeMb: 1 } });
  f.states.set('worker', 'idle');
  const started = deferred(), late = deferred<Partial<HarnessTurnResult>>();
  const calls = stubCapabilities(t, f, {
    'harness.sessionFileSize': () => 2_097_152,
    'harness.send': () => { started.resolve(); return late.promise; },
  });
  const rotator = new SessionAutoRotator(f.delivery);
  t.after(() => rotator.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(rotator.checkAndRotate(f.workspaceId, 'worker', 'worker'), true);
  await started.promise;
  rotator.close();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(rotator.isRotating(f.workspaceId, 'worker'), false);
  t.mock.timers.tick(300_000);
  late.resolve({ accepted: true, complete: true, text: 'Late summary' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls.mock.calls.filter(c => c.arguments[1] === 'harness.interrupt').length, 1);
  assert.ok(!calls.mock.calls.some(c => c.arguments[1] === 'sessions.openMember'));
});

for (const action of ['stop', 'dispose'] as const) {
  test(`member ${action} cancels a pending /handoff and releases the session lane`, { timeout: 3_000 }, async t => {
    const f = await secretaryFixture(t);
    const seat = { workspaceId: 'main', memberId: 'lead' };
    const { id } = await f.rpc<{ id: string }>('members.start', seat);
    const started = deferred(), late = deferred<Partial<HarnessTurnResult>>();
    const original = Members.prototype.call;
    const calls = t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, p: Document = {}) {
      if (method === 'harness.send' && String(p.text).startsWith('[私聊会话换代]')) {
        started.resolve();
        return late.promise;
      }
      return original.call(this, method, p);
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cancelled = assert.rejects(f.rpc('members.directSend', { ...seat, text: '/handoff' }), { code: 'FAILED_PRECONDITION' });
    await started.promise;
    if (action === 'stop') {
      assert.deepEqual(await f.rpc('members.stop', seat), { stopped: true });
      assert.equal(f.live.has(id), false);
    } else await f.reload();
    await cancelled;
    t.mock.timers.tick(300_000);
    late.resolve({ accepted: true, complete: true, text: 'Late summary' });
    assert.equal(calls.mock.calls.filter(c => c.arguments[0] === 'harness.interrupt').length, 1);
    assert.equal(f.called('sessions.openMember').length, 1);
  });
}

for (const action of ['restart', 'rebind', 'binding change'] as const) {
  test(`member ${action} prevents a pending private handoff from opening a replacement`, { timeout: 3_000 }, async t => {
    const f = await groupFixture(t), memberId = 'worker', input = { workspaceId: f.workspaceId, memberId };
    for (const harness of ['test-cli', 'replacement'])
      await writeResource(f.home, 'harness', harness, { id: harness, targetId: harness, entryPath: process.execPath });
    const index = (await readSessionIndex(f.root, memberId))!;
    await writeSessionIndex(f.root, memberId, { ...index, records: index.records.map(record => ({
      ...record, 'x-vortex': { ownerPluginId: PLUGIN_ID },
    })) });
    f.states.set(memberId, 'idle');
    const started = deferred(), late = deferred<Partial<HarnessTurnResult>>();
    const calls = stubCapabilities(t, f, {
      'harness.send': () => { started.resolve(); return late.promise; },
      'sessions.activeInWorkspace': () => [{ memberId, recordId: memberId }],
      'harness.closeSession': p => f.states.delete(String(p.sessionId)),
      'sessions.openMember': () => f.open('replacement-session'),
    });
    const cancelled = assert.rejects(f.members.directSend({ ...input, text: '/handoff' }), { code: 'FAILED_PRECONDITION' });
    await started.promise;
    const interrupts = () => calls.mock.calls.filter(call => call.arguments[1] === 'harness.interrupt');
    const changeBinding = (current: typeof group) => ({
      ...current, members: current.members.map(member => member.id === memberId ? { ...member, harness: 'replacement' } : member),
    });
    if (action === 'binding change') {
      const project = await f.store.project(f.workspaceId);
      const { rollback } = await f.members.stageBindingChanges(project, changeBinding(project.group));
      try {
        late.resolve({ accepted: true, complete: true, text: 'Late summary' });
        await cancelled;
        assert.equal(interrupts().length, 0);
        assert.ok(!calls.mock.calls.some(call => call.arguments[1] === 'sessions.openMember'));
        assert.deepEqual([...f.states.keys()], [memberId]);
      } finally { rollback(); }
      return;
    }
    if (action === 'restart') {
      await assert.rejects(f.members.restart({ ...input, newSession: true }, 'reader'), { code: 'FORBIDDEN' });
      assert.equal(interrupts().length, 0);
      assert.equal(f.states.has(memberId), true);
      await f.members.restart({ ...input, newSession: true }, 'lead');
    } else {
      await f.store.updateGroup(f.workspaceId, changeBinding, undefined,
        { stageBindings: async (...args) => (await f.members.stageBindingChanges(...args)).rollback });
      await f.members.rebind(f.workspaceId, memberId);
    }
    await cancelled;
    late.resolve({ accepted: true, complete: true, text: 'Late summary' });
    assert.equal(interrupts().length, 1);
    const opens = calls.mock.calls.filter(call => call.arguments[1] === 'sessions.openMember');
    assert.equal(opens.length, 1);
    assert.equal(opens[0].arguments[2]?.handoff, undefined);
    assert.deepEqual([...f.states.keys()], ['replacement-session']);
  });
}

for (const phase of ['worktree lookup', 'session open'] as const) {
  test(`member disposal cancels a handoff during ${phase}`, { timeout: 3_000 }, async t => {
    const f = await secretaryFixture(t), seat = { workspaceId: 'main', memberId: 'lead' };
    const previous = await f.rpc<{ id: string }>('members.start', seat);
    const reached = deferred(), release = deferred();
    let lateSessionId: string | undefined;
    const call = Members.prototype.call, loadWorktrees = Members.prototype.loadMemberWorktrees;
    if (phase === 'worktree lookup') {
      t.mock.method(Members.prototype, 'loadMemberWorktrees', async function (this: Members, ...args: Parameters<Members['loadMemberWorktrees']>) {
        reached.resolve();
        await release.promise;
        return loadWorktrees.apply(this, args);
      });
    }
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, p: Document = {}) {
      if (method === 'harness.send' && String(p.text).startsWith('[私聊会话换代]'))
        return { accepted: true, complete: true, text: 'Keep the old task' };
      const result = await call.call(this, method, p);
      if (phase === 'session open' && method === 'sessions.openMember' && p.handoff) {
        lateSessionId = (result as { id: string }).id;
        reached.resolve();
        await release.promise;
      }
      return result;
    });
    const cancelled = assert.rejects(f.rpc('members.directSend', { ...seat, text: '/handoff' }), { code: 'FAILED_PRECONDITION' });
    await reached.promise;
    try { await f.reload(); }
    finally { release.resolve(); }
    await cancelled;
    assert.equal(f.live.has(previous.id), true);
    if (phase === 'session open') assert.ok(lateSessionId && !f.live.has(lateSessionId));
    assert.deepEqual(f.called('harness.closeSession'), lateSessionId ? [{ sessionId: lateSessionId, rollbackHandoff: true }] : []);
    assert.equal(f.called('sessions.openMember').filter(params => params.handoff).length, phase === 'session open' ? 1 : 0);
  });
}

test('completed teams skip the delivery sweep, settle owned turns and resume on activation', async t => {
  const f = await groupFixture(t, { ...group, lifecycle: 'completed' });
  const memberId = 'worker';
  const { messageId } = await f.send({ text: 'Awaiting the turn receipt', mentions: [memberId] });
  const pending = await f.send({ text: 'Deliver after reopening', mentions: [memberId] });
  const turnId = 'pending-turn';
  await f.store.append(await f.snapshot(), { type: 'delivery', messageId, to: memberId, auto: false, status: 'unverified', reason: 'SENDING' }, turnId);
  const event = { type: 'turn-completed', result: { messageId: turnId, nativeSessionId: memberId, accepted: true, complete: true } } as const;
  const pump = t.mock.method(f.delivery, 'pump');
  await f.delivery.all({ sessionId: 'unowned', event });
  assert.equal((await f.receipts()).get(pair(messageId, memberId))?.status, 'unverified');

  f.states.set(memberId, 'idle');
  await f.members.liveStatus(f.workspaceId, memberId);
  await f.delivery.all({ sessionId: memberId, event });
  assert.equal((await f.receipts()).get(pair(messageId, memberId))?.status, 'delivered');
  assert.equal(pump.mock.callCount(), 0);

  await f.chat.tool('configure_group', { lifecycle: 'active' }, f.caller('lead'));
  assert.match(await f.deliveredPrompt(pending.messageId, memberId), /Deliver after reopening/);
});

test('send completion repairs both timeout orders and unconfirmed steering alerts without requeueing', async t => {
  const f = await groupFixture(t); f.states.set('worker', 'idle'); f.states.set('lead', 'idle');
  const complete = (messageId = 'turn') => {
    const payload = { sessionId: 'worker', event: { type: 'turn-completed' as const, result: { messageId, nativeSessionId: 'worker', accepted: true, complete: true } } };
    f.members.onSessionEvent(payload); return f.delivery.all(payload);
  };
  stubCapabilities(t, f, {
    'harness.send': p => {
      if (String(p.text).includes('Event first')) void complete(String(p.messageId));
      if (String(p.text).includes('Reject work')) return { accepted: false, error: 'refused' };
      if (p.sessionId === 'worker' || String(p.text).includes('Lead failure')) throw timeoutError('transport stalled');
      return { accepted: true, complete: true };
    },
    'harness.listAdapters': () => [{ targetId: 'test-cli', capabilities: { steer: true } }],
    'harness.steer': p => {
      if (String(p.text).includes('Explicit refused')) return { accepted: false, outcome: 'not-sent', reason: 'fixture UNAVAILABLE' };
      if (String(p.text).includes('Explicit')) throw timeoutError('steer stalled');
      return String(p.text).includes('Fallback') ? { accepted: false, outcome: 'not-sent', reason: 'STEER_STATE_UNKNOWN' }
        : { accepted: false, outcome: 'unverified', reason: 'STEER_BRIDGE_UNCONFIRMED' };
    },
  });
  const receipt = async (id: string, memberId = 'worker') => (await f.receipts()).get(pair(id, memberId));
  for (const text of ['Reject work', 'Timeout then confirm', 'Event first', 'Lead failure']) {
    const memberId = text === 'Lead failure' ? 'lead' : 'worker', early = text === 'Event first', late = text === 'Timeout then confirm';
    const { messageId, seq } = await f.send({ text, mentions: [memberId] });
    await until(async () => (await receipt(messageId, memberId))?.status === (early ? 'delivered' : 'failed'));
    assert.equal((await f.members.liveStatus(f.workspaceId, memberId)).status.state, early ? 'idle' : 'error');
    if (memberId === 'worker') assert.equal((await f.snapshot()).cursors.worker ?? 0, early ? seq : 0);
    if (early || memberId === 'lead') continue;
    const failed = (await receipt(messageId))!;
    assert.match(failed.reason!, late ? /先查看对应会话.*确认没收到再重发/ : /所选服务暂未接收请求/);
    assert.equal(Boolean(failed.xTurnId), late);
    assert.deepEqual(failed.xTargetSnapshot, { name: 'worker', targetId: 'test-cli' });
    await complete(late ? String(failed.xTurnId) : undefined);
    if (late) assert.deepEqual([(await receipt(messageId))?.status, (await f.snapshot()).cursors.worker], ['delivered', seq]);
  }
  for (const [text, expected, reason] of [['Explicit steer', 'failed', /确认没收到再重发/],
    ['Explicit refused', 'failed', /没能插入当前回合/], ['Automatic unknown', 'failed', /确认没收到再重发/],
    ['Fallback', 'queued', /^STEER_FALLBACK_QUEUED$/]] as const) {
    f.states.set('worker', 'running');
    const message = text.startsWith('Explicit') ? await f.chat.steer({ workspaceId: f.workspaceId, memberId: 'worker', text })
      : await f.send({ text, mentions: ['worker'] });
    await until(async () => {
      const saved = await receipt(message.messageId);
      return saved?.status === expected && reason.test(saved.reason ?? '');
    });
    await complete();
  }
  const notices = (await f.snapshot()).events.flatMap(e => e.type === 'message' && e.from === 'system' && /^发给 .+ 的消息 #/.test(e.text) ? [e] : []);
  assert.deepEqual(notices.map(e => e.mentions), [['lead'], ['lead'], [], ['lead']]);
  for (const notice of notices.filter(row => row.text.includes('可能已送达'))) {
    assert.match(notice.text, /先查看该成员会话/);
    assert.doesNotMatch(notice.text, /TIMEOUT|UNAVAILABLE|restart_member|重启/);
  }
});
test('desktop permission denials record an actionable rejection while timeouts still require verification', async t => {
  const f = await groupFixture(t);
  stubCapabilities(t, f, {
    'harness.send': p => {
      if (p.sessionId === 'lead') {
        throw failedPrecondition('Fixture desktop diagnostic', { code: 'MACOS_PERMISSION_DENIED' });
      }
      throw timeoutError('Transport stalled');
    },
  });
  const deliver = async (memberId: string, text: string) => {
    f.states.set(memberId, 'idle');
    const { messageId } = await f.send({ text, mentions: [memberId] });
    const receipt = () => f.receipts().then(rows => rows.get(pair(messageId, memberId)));
    await until(async () => (await receipt())?.status === 'failed');
    return (await receipt())!;
  };
  const denied = await deliver('lead', 'Permission denied');
  assert.match(denied.reason ?? '', /系统设置 → 隐私与安全性.*辅助功能.*自动化/);
  assert.equal(denied.xTurnId, undefined);
  const uncertain = await deliver('worker', 'Timeout');
  assert.match(uncertain.reason ?? '', /先查看对应会话.*确认没收到再重发/);
  assert.ok(uncertain.xTurnId);
});
test('usage.quotaAccounts exposes unbound accounts through the owning window with a minimal response', async t => {
  const f = await groupFixture(t);
  const quota = { scope: 'account', scopeId: 'unbound', state: 'ok', source: 'adapter-query', remaining: 42, checkedAt: stamp };
  const summaries = [
    { id: 'unbound', targetId: 'test-cli', label: 'Pool account', enabled: true, lastAuthState: 'logged-in', quota },
    { id: 'disabled', targetId: 'test-cli', label: 'Disabled account', enabled: false, lastAuthState: 'logged-out', quota: null },
  ];
  let available = true;
  let accounts = summaries;
  const calls = stubCapabilities(t, f, {
    'harnessAccounts.list': () => {
      if (!available) throw unavailable('Core is offline');
      return { accounts: accounts.map(row => ({ ...row, usedBy: [], rank: 1, accountLabel: 'Private profile label' })) };
    },
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin-usage-quota')));
  assert.deepEqual(await rpc('usage.quotaAccounts'), { accounts: summaries });
  await assert.rejects(rpc('usage.quotaAccounts', {}, { callerKind: 'ui', callerId: 'hikoo.path-of-ai' }), { code: 'FORBIDDEN' });
  await assert.rejects(rpc('usage.quotaAccounts', {}, groupCaller(f.workspaceId)), { code: 'FORBIDDEN' });
  assert.deepEqual(calls.mock.calls
    .map(call => call.arguments)
    .filter(([, method]) => method === 'harnessAccounts.list'),
  [['hikoo.core', 'harnessAccounts.list', {}]]);
  available = false;
  await assert.rejects(rpc('usage.quotaAccounts'), { code: 'UNAVAILABLE' });
  available = true;
  accounts = [];
  assert.deepEqual(await rpc('usage.quotaAccounts'), { accounts: [] });
});

test('members.status exposes quotaScope and members.quota.refresh covers gateway, account, and harness scopes', async t => {
  const f = await groupFixture(t, {
    ...group,
    members: [
      { id: 'lead', name: 'Lead', harness: 'test-cli', role: '' },
      { id: 'peer', name: 'Peer', harness: 'test-cli', role: '' },
      { id: 'acct', name: 'Acct', identity: 'managed', role: '' },
      { id: 'gw', name: 'GW', identity: 'metered', role: '' },
      { id: 'off', name: 'Off', identity: 'metered', role: '', disabled: true },
    ],
  });
  f.gateway.installed = true;
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'managed', { name: 'Managed', harness: 'test-cli', accountId: 'work' });
  await writeResource(f.home, 'identity', 'metered', { name: 'Metered', harness: 'test-cli', gateway: 'budget' });
  const coreRefreshCalls: Array<{ params: Document; pluginId?: string }> = [];
  const gatewayRefreshCalls: Array<{ params: Document; pluginId?: string }> = [];
  let gatewayCheckedAt = '2026-12-06T12:05:00.000Z';
  let coreCheckedAt = '2026-12-06T12:05:00.000Z';
  let coreState: QuotaState = 'ok';
  const original = f.store.host.callCapability.bind(f.store.host);
  t.mock.method(f.store.host, 'callCapability', capabilityStub((method, params, capability, pluginId) => {
    if (capability === 'harness.runtime' && method === 'harness.listAdapters') return [
      { targetId: 'test-cli', capabilities: { quotaMode: 'manual-online' }, supportsOfflineQuota: true },
      { targetId: 'display-only', capabilities: {} },
    ];
    if (capability === 'gateway' && method === 'gateways.quota.get') {
      gatewayRefreshCalls.push({ params, pluginId });
      if (params.refresh !== true) return { snapshots: [] };
      return { snapshots: [{ gatewayId: 'budget', state: 'low', remaining: 12, unit: 'usd', checkedAt: gatewayCheckedAt, source: 'adapter-query' }] };
    }
    if (capability === 'hikoo.core' && method === 'quota.refresh') {
      assert.equal(pluginId, undefined, 'hikoo.core quota.refresh must not override target pluginId');
      coreRefreshCalls.push({ params, pluginId });
      return { snapshot: { scope: params.scope, scopeId: params.scopeId, state: coreState, remaining: 88, unit: 'percent', checkedAt: coreCheckedAt, source: 'adapter-query' } };
    }
    return original(capability, method, params, pluginId ? { pluginId } : undefined);
  }));
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin-quota')));
  const { adapterCapabilities } = await rpc<{ adapterCapabilities: Record<string, { quotaMode?: string; supportsOfflineQuota: boolean }> }>('groups.list');
  assert.equal(adapterCapabilities['test-cli'].quotaMode, 'manual-online');
  assert.equal(adapterCapabilities['test-cli'].supportsOfflineQuota, true);
  assert.equal(adapterCapabilities['display-only'].supportsOfflineQuota, false);
  type StatusRow = { memberId: string; gatewayId?: string; quotaScope?: { scope: QuotaScopeKind; id: string }; quota?: { scope: QuotaScopeKind; scopeId: string; state: QuotaState } };
  const before = await rpc<StatusRow[]>('members.status', { workspaceId: f.workspaceId });
  assert.deepEqual(
    before.map(row => [row.memberId, row.gatewayId, row.quotaScope]),
    [
      ['lead', undefined, { scope: 'harness', id: 'test-cli' }],
      ['peer', undefined, { scope: 'harness', id: 'test-cli' }],
      ['acct', undefined, { scope: 'account', id: 'work' }],
      ['gw', 'budget', { scope: 'gateway', id: 'budget' }],
      ['off', 'budget', { scope: 'gateway', id: 'budget' }],
    ],
  );
  gatewayRefreshCalls.length = 0; coreRefreshCalls.length = 0;
  const all = await rpc<{ snapshots: Array<{ scope: QuotaScopeKind; scopeId: string; state: QuotaState }> }>('members.quota.refresh', { workspaceId: f.workspaceId });
  assert.deepEqual(gatewayRefreshCalls, [{ params: { ids: ['budget'], refresh: true }, pluginId: 'hikoo.gate-of-ai' }]);
  assert.deepEqual(coreRefreshCalls.map(c => c.params), [
    { scope: 'harness', scopeId: 'test-cli' },
    { scope: 'account', scopeId: 'work' },
  ]);
  assert.deepEqual(all.snapshots.map(s => `${s.scope}:${s.scopeId}:${s.state}`).sort(), [
    'account:work:ok', 'gateway:budget:low', 'harness:test-cli:ok',
  ]);
  const after = await rpc<StatusRow[]>('members.status', { workspaceId: f.workspaceId });
  assert.deepEqual(
    after.filter(row => row.memberId !== 'off').map(row => [row.memberId, row.quota?.scope, row.quota?.scopeId, row.quota?.state]),
    [
      ['lead', 'harness', 'test-cli', 'ok'],
      ['peer', 'harness', 'test-cli', 'ok'],
      ['acct', 'account', 'work', 'ok'],
      ['gw', 'gateway', 'budget', 'low'],
    ],
  );
  coreRefreshCalls.length = 0; gatewayRefreshCalls.length = 0;
  const automatic = await rpc<typeof all>('members.quota.refresh', { workspaceId: f.workspaceId, auto: true });
  assert.deepEqual(automatic, all);
  assert.deepEqual(gatewayRefreshCalls, [{ params: { ids: ['budget'], refresh: true, auto: true }, pluginId: 'hikoo.gate-of-ai' }]);
  assert.deepEqual(coreRefreshCalls.map(c => c.params), [
    { scope: 'harness', scopeId: 'test-cli', auto: true },
    { scope: 'account', scopeId: 'work', auto: true },
  ]);
  gatewayCheckedAt = '2026-12-06T12:00:00.000Z';
  const late = await rpc<typeof all>('members.quota.refresh', { workspaceId: f.workspaceId, memberId: 'gw', auto: true });
  assert.deepEqual(late.snapshots, all.snapshots.filter(snapshot => snapshot.scope === 'gateway'));
  coreRefreshCalls.length = 0; gatewayRefreshCalls.length = 0;
  coreCheckedAt = '2026-12-06T12:00:00.000Z'; coreState = 'exhausted';
  const single = await rpc<{ snapshots: Array<{ scope: QuotaScopeKind; scopeId: string }> }>('members.quota.refresh', { workspaceId: f.workspaceId, memberId: 'acct' });
  assert.deepEqual(gatewayRefreshCalls, []);
  assert.deepEqual(coreRefreshCalls.map(c => c.params), [{ scope: 'account', scopeId: 'work' }]);
  assert.deepEqual(single.snapshots.map(s => `${s.scope}:${s.scopeId}`), ['account:work']);
  assert.equal((await rpc<StatusRow[]>('members.status', { workspaceId: f.workspaceId })).find(r => r.memberId === 'acct')?.quota?.state, 'ok');
  await assert.rejects(rpc('members.quota.refresh', { workspaceId: f.workspaceId, memberId: 'missing' }), { details: { code: 'MEMBER_NOT_FOUND' } });
});

test('W1-2c members.quota.refresh reports attempted and failed keys without dropping other lanes', async t => {
  const f = await groupFixture(t, { ...group, members: [
    { id: 'lead', name: 'Lead', harness: 'test-cli', role: '' },
    { id: 'peer', name: 'Peer', harness: 'test-cli', role: '' },
    { id: 'account', name: 'Account', identity: 'managed', role: '' },
    { id: 'gw', name: 'Gateway', identity: 'metered', role: '' },
  ] });
  f.gateway.installed = true;
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'managed', { harness: 'test-cli', accountId: 'work' });
  await writeResource(f.home, 'identity', 'metered', { harness: 'test-cli', gateway: 'budget' });

  const previous = '2026-12-06T12:00:00.000Z', current = '2026-12-06T12:05:00.000Z';
  const gatewaySnapshot = { gatewayId: 'budget', state: 'ok', checkedAt: previous, source: 'adapter-query' };
  let gateway: 'refresh' | 'reject' | 'omit' = 'refresh';
  let account: 'reject' | 'refresh' | 'empty' = 'reject';
  let auth = true;
  stubCapabilities(t, f, {
    'gateways.quota.get': ({ refresh }) => {
      if (!refresh) return { snapshots: [gatewaySnapshot] };
      if (gateway === 'reject') throw unavailable('Gateway query failed.');
      return { snapshots: gateway === 'omit' ? [] : [{ ...gatewaySnapshot, checkedAt: current }] };
    },
    'quota.refresh': ({ scope, scopeId }) => {
      if (scope === 'account' && account === 'reject') throw unavailable('Account query failed.');
      if (scope === 'account' && account === 'empty') return { snapshot: null };
      return { snapshot: { scope, scopeId, checkedAt: current, source: 'adapter-query', ...(scope === 'account'
        ? { state: 'ok' }
        : auth ? { state: 'unknown', errorKind: 'auth' } : { state: 'ok', stale: true, errorKind: 'transient' }) } };
    },
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin-quota-outcomes')));
  const refresh = () => rpc<{
    snapshots: Array<{ scope: string; scopeId: string; checkedAt: string; errorKind?: string }>;
    attemptedKeys: string[];
    failedKeys: string[];
  }>('members.quota.refresh', { workspaceId: f.workspaceId });
  const attempted = ['account:work', 'gateway:budget', 'harness:test-cli'];

  await t.test('one fresh reading, one rejected call and one auth error', async () => {
    const result = await refresh();
    assert.deepEqual(result.snapshots.map(({ scope, scopeId, checkedAt, errorKind }) => [scope, scopeId, checkedAt, errorKind]), [
      ['gateway', 'budget', current, undefined], ['harness', 'test-cli', current, 'auth'],
    ]);
    assert.deepEqual(result.attemptedKeys?.sort(), attempted);
    assert.deepEqual(result.failedKeys?.sort(), ['account:work', 'harness:test-cli']);
  });

  await t.test('gateway rejection leaves the successful core result and stale fallback', async () => {
    gateway = 'reject'; account = 'refresh'; auth = false;
    const result = await refresh();
    assert.deepEqual(result.snapshots.map(({ scope, scopeId }) => `${scope}:${scopeId}`).sort(), ['account:work', 'harness:test-cli']);
    assert.deepEqual(result.attemptedKeys?.sort(), attempted);
    assert.deepEqual(result.failedKeys, ['gateway:budget']);
  });

  await t.test('missing gateway and null core snapshots count as failures', async () => {
    gateway = 'omit'; account = 'empty';
    const result = await refresh();
    assert.deepEqual(result.snapshots.map(({ scope, scopeId }) => `${scope}:${scopeId}`), ['harness:test-cli']);
    assert.deepEqual(result.attemptedKeys?.sort(), attempted);
    assert.deepEqual(result.failedKeys?.sort(), ['account:work', 'gateway:budget']);
  });
});

test('B05 gateway refresh keeps a newer quota event and reports its outcome', { timeout: 5000 }, async t => {
  const scope = { scope: 'gateway', id: 'g1' } as const;
  const older: GatewayQuotaSnapshot = {
    gatewayId: scope.id, state: 'ok', source: 'adapter-query', checkedAt: '2026-12-24T01:00:00.000Z',
  };
  const checkedAt = '2026-12-24T01:10:00.000Z';
  const scenarios = [
    { name: 'manual refresh leaves newer exhaustion in force', auto: false,
      latest: { ...older, checkedAt, state: 'exhausted' }, failedKeys: [] },
    { name: 'automatic refresh includes the newer auth error in failedKeys', auto: true,
      latest: { ...older, checkedAt, state: 'unknown', errorKind: 'auth' }, failedKeys: ['gateway:g1'] },
  ];
  for (const { name, auto, latest, failedKeys } of scenarios) await t.test(name, async t => {
    const f = await groupFixture(t);
    const quota = f.delivery.quota!;
    f.gateway.installed = true;
    const entered = deferred(), reply = deferred<{ snapshots: GatewayQuotaSnapshot[] }>();
    stubCapabilities(t, f, { 'gateways.quota.get': params => {
      assert.deepEqual(params, { ids: [scope.id], refresh: true, ...(auto && { auto: true }) });
      entered.resolve();
      return reply.promise;
    } });
    const resume = t.mock.method(f.chat, 'resumeDeferredLeadStarts', () => {});
    t.mock.method(f.delivery, 'kick', () => {});

    const refresh = quota.refreshScopes([scope], { auto });
    await entered.promise;
    f.emit('hikoo.gate-of-ai.quota.changed', { gatewayId: scope.id, snapshot: latest });
    reply.resolve({ snapshots: [older] });

    const adopted = { ...latest, scope: scope.scope, scopeId: scope.id };
    assert.deepEqual({
      result: await refresh,
      cached: quota.getScope(scope),
      blocked: quota.isScopeExhausted(scope),
      resumed: resume.mock.callCount(),
    }, {
      result: { snapshots: [adopted], attemptedKeys: ['gateway:g1'], failedKeys },
      cached: adopted,
      blocked: latest.state === 'exhausted',
      resumed: 0,
    });
  });
});

test('B05 mixed refresh reports final gateway and core snapshots and retains missing replies', { timeout: 5000 }, async t => {
  const f = await groupFixture(t), quota = f.delivery.quota!;
  const gateway = { scope: 'gateway', id: 'g1' } as const;
  const omitted = { scope: 'gateway', id: 'omitted' } as const;
  const account = { scope: 'account', id: 'work' } as const;
  const rejected = { scope: 'account', id: 'offline' } as const;
  const previous = '2026-12-24T01:00:00.000Z', current = '2026-12-24T01:10:00.000Z';
  const gatewayReport: GatewayQuotaSnapshot = { gatewayId: gateway.id, checkedAt: previous, state: 'ok', source: 'adapter-query' };
  const coreReport = { scope: account.scope, scopeId: account.id, checkedAt: previous, state: 'ok', source: 'adapter-query' } as const;
  const gatewayAuth = { ...gatewayReport, checkedAt: current, state: 'unknown', errorKind: 'auth' } as const;
  const coreAuth = { ...coreReport, checkedAt: current, state: 'unknown', errorKind: 'auth' } as const;
  const applied = deferred(), reply = deferred<{ snapshot: typeof coreReport }>();
  f.gateway.installed = true;
  const topic = 'hikoo.gate-of-ai.quota.changed';
  f.emit(topic, { gatewayId: omitted.id, snapshot: { ...gatewayReport, gatewayId: omitted.id } });
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: rejected.scope, scopeId: rejected.id, snapshot: { ...coreReport, scopeId: rejected.id } });
  quota.setChangeHandler(() => {
    if (quota.getScope(gateway)?.checkedAt === previous) applied.resolve();
  });
  stubCapabilities(t, f, {
    'gateways.quota.get': () => ({ snapshots: [gatewayReport] }),
    'quota.refresh': ({ scopeId }) => {
      if (scopeId === rejected.id) throw unavailable('Account query failed.');
      return reply.promise;
    },
  });

  const refresh = quota.refreshScopes([gateway, omitted, account, rejected], { auto: true });
  await applied.promise;
  f.emit(topic, { gatewayId: gateway.id, snapshot: gatewayAuth });
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: account.scope, scopeId: account.id, snapshot: coreAuth });
  reply.resolve({ snapshot: coreReport });

  const keys = ['gateway:g1', 'gateway:omitted', 'account:work', 'account:offline'];
  assert.deepEqual(await refresh, {
    snapshots: [{ ...gatewayAuth, scope: gateway.scope, scopeId: gateway.id }, coreAuth],
    attemptedKeys: keys,
    failedKeys: keys,
  });
  assert.deepEqual(quota.getScope(account), coreAuth);
});

test('B05 equal-time refresh accepts auth and requires a newer reading for recovery', async t => {
  const f = await groupFixture(t), quota = f.delivery.quota!;
  const scope = { scope: 'gateway', id: 'g1' } as const;
  const ok: GatewayQuotaSnapshot = { gatewayId: scope.id, state: 'ok', checkedAt: '2026-12-24T01:00:00.000Z', source: 'adapter-query' };
  const exhaustedAt = '2026-12-24T01:10:00.000Z', recoveredAt = '2026-12-24T01:20:00.000Z';
  let report = ok;
  f.gateway.installed = true;
  stubCapabilities(t, f, { 'gateways.quota.get': () => ({ snapshots: [report] }) });
  const resume = t.mock.method(f.chat, 'resumeDeferredLeadStarts', () => {});
  t.mock.method(f.delivery, 'kick', () => {});
  const refresh = (change: Partial<GatewayQuotaSnapshot>, auto = false) => {
    report = { ...ok, ...change };
    return quota.refreshScopes([scope], { auto });
  };

  await refresh({});
  const auth = await refresh({ state: 'unknown', errorKind: 'auth' }, true);
  assert.deepEqual([auth.snapshots[0]?.errorKind, auth.failedKeys], ['auth', ['gateway:g1']]);
  assert.deepEqual(await refresh({}), auth);

  const exhausted = await refresh({ state: 'exhausted', checkedAt: exhaustedAt });
  assert.equal(exhausted.snapshots[0]?.state, 'exhausted');
  assert.deepEqual(await refresh({ checkedAt: exhaustedAt }), exhausted);
  assert.deepEqual(await refresh({ checkedAt: 'invalid' }, true), exhausted);
  assert.equal(quota.isScopeExhausted(scope), true);
  assert.equal(resume.mock.callCount(), 0);

  const recovered = await refresh({ checkedAt: recoveredAt }, true);
  assert.deepEqual([recovered.snapshots[0]?.state, recovered.failedKeys], ['ok', []]);
  assert.equal(quota.isScopeExhausted(scope), false);
  assert.equal(resume.mock.callCount(), 1);
  assert.deepEqual(await refresh({ checkedAt: recoveredAt }), recovered);
  assert.equal(resume.mock.callCount(), 1);
});

test('members.quota.refresh probes a waiting account pool without starting a session', async t => {
  const pool = { id: 'pool', name: 'Pool', identity: 'pooled', role: '' };
  const f = await groupFixture(t, null);
  const targetId = 'test-cli';
  await writeResource(f.home, 'harness', targetId, { id: targetId, targetId, entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'pooled', { harness: targetId, accountPool: true });
  await f.store.create({ workspace: f.workspace, group: { ...group, members: [group.members[0], pool] } });
  const refresh = t.mock.fn(({ scope, scopeId }: Document) => ({
    snapshot: { scope, scopeId, state: 'ok', checkedAt: stamp, source: 'adapter-query' },
  }));
  const calls = stubCapabilities(t, f, {
    'harnessAccounts.list': () => ({ accounts: [
      { id: 'ready', targetId, enabled: true, lastAuthState: 'logged-in' },
      { id: 'stale-login', targetId, enabled: true, lastAuthState: 'logged-out' },
      { id: 'native-test-cli', targetId, isNative: true, enabled: true, lastAuthState: 'logged-out' },
      { id: 'disabled', targetId, enabled: false, lastAuthState: 'logged-in' },
      { id: 'other', targetId: 'other-cli', enabled: true, lastAuthState: 'logged-in' },
    ] }),
    'quota.refresh': refresh,
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin-quota-pool')));
  const request = (auto?: boolean) => rpc<{ snapshots: { scope: string; scopeId: string }[] }>('members.quota.refresh', {
    workspaceId: f.workspaceId, memberId: pool.id, auto,
  });
  const manual = await request();
  assert.deepEqual(refresh.mock.calls.map(call => call.arguments[0]), [
    { scope: 'account', scopeId: 'ready' }, { scope: 'account', scopeId: 'stale-login' },
  ]);
  assert.deepEqual(manual.snapshots.map(row => row.scopeId), ['ready', 'stale-login']);
  refresh.mock.resetCalls();
  assert.deepEqual((await request(true)).snapshots.map(row => row.scopeId), ['ready']);
  assert.deepEqual(refresh.mock.calls.map(call => call.arguments[0]), [{ scope: 'account', scopeId: 'ready', auto: true }]);
  assert.equal(f.states.size, 0);
  assert.equal(await readSessionIndex(f.root, pool.id), undefined);
  assert.equal(calls.mock.calls.some(({ arguments: [, method] }) => method === 'sessions.openMember' || method === 'harness.send'), false);
});

const delayedSteer = { accepted: false, outcome: 'unverified', reason: HARNESS_STEER_REASONS.UNVERIFIED } as const;
async function steeringGroup(t: TestContext, response: (params: Document) => unknown = () => delayedSteer) {
  const f = await groupFixture(t), to = 'worker', { workspaceId } = f;
  f.states.set(to, 'running');
  const submit = t.mock.fn(response);
  stubCapabilities(t, f, {
    'harness.listAdapters': () => [{ targetId: 'test-cli', capabilities: { steer: true } }], 'harness.steer': submit,
  });
  const receipt = async (id: string) => (await f.receipts()).get(pair(id, to));
  const steer = (text: string) => f.chat.steer({ workspaceId, memberId: to, text });
  const complete = async () => {
    f.states.set(to, 'idle');
    const event = { type: 'turn-completed', result: { messageId: 'turn', accepted: true, complete: true, nativeSessionId: to } } as const;
    f.members.onSessionEvent({ sessionId: to, event });
    await f.delivery.all({ sessionId: to, event });
  };
  return { ...f, to, receipt, steer, submit, complete };
}

test('late steering evidence confirms the receipt without skipping an older queued image', async t => {
  const f = await steeringGroup(t);
  const calls = stubCapabilities(t, f, {});
  const image = await uploadImage(groupImageScope(f.root), { ...pngUpload, mimeType: 'image/png' });
  const older = await f.send({ text: 'Image first', mentions: [f.to], attachments: [image] });
  const input = await f.steer('Inserted while running');
  await until(async () => !!(await f.receipt(input.messageId))?.xTurnId);
  const receipt = (await f.receipt(input.messageId))!;
  assert.equal(receipt.status, 'unverified');
  assert.equal((await f.members.liveStatus(f.workspaceId, f.to)).status.state, 'running');
  await f.delivery.onSteerAccepted(f.to, String(receipt.xTurnId));
  assert.equal((await f.receipt(input.messageId))?.reason, 'STEER_INJECTED');
  const after = await f.send({ text: 'Read after image', mentions: [f.to] });
  await f.chat.tool('read_unread', { ackSeq: after.seq }, f.caller(f.to));
  const read = await f.receipt(after.messageId);
  assert.deepEqual([read?.status, read?.reason], ['delivered', 'MEMBER_CONFIRMED']);
  assert.equal((await f.snapshot()).cursors.worker ?? 0, older.seq - 1);
  assert.equal((await f.receipt(older.messageId))?.status, 'queued');
  await f.complete();
  const prompt = await f.deliveredPrompt(older.messageId, f.to);
  assert.match(prompt, /Image first/);
  assert.doesNotMatch(prompt, /Read after image/);
  const sends = calls.mock.calls.filter(({ arguments: [, method] }) => method === 'harness.send');
  assert.equal(sends.length, 1);
  assert.equal((sends[0].arguments[2]?.attachments as unknown[]).length, 1);
  assert.equal(f.submit.mock.callCount(), 1);
});

test('an uncertain receipt written after turn completion still allows idle delivery of new input', async t => {
  const response = deferred<typeof delayedSteer>(), f = await steeringGroup(t, () => response.promise);
  t.after(() => response.resolve(delayedSteer));
  const input = await f.steer('First uncertain input');
  await until(() => f.submit.mock.callCount() === 1);
  const next = await f.send({ text: 'New input', mentions: [f.to] });
  await f.complete();
  response.resolve(delayedSteer);
  assert.doesNotMatch(await f.deliveredPrompt(next.messageId, f.to), /First uncertain input/);
  assert.equal((await f.receipt(input.messageId))?.status, 'unverified');
  assert.equal((await f.snapshot()).cursors.worker, next.seq);
  await assert.rejects(f.chat.resend({ workspaceId: f.workspaceId, to: f.to, messageId: input.messageId }),
    { details: { code: 'RESEND_CONFIRMATION_REQUIRED' } });
  assert.equal(f.submit.mock.callCount(), 1);
});

test('member activity advances the cursor and only the matching session confirms steering', async t => {
  const f = await steeringGroup(t), caller = f.caller(f.to);
  const stale = { ...caller, member: { ...caller.member!, recordId: 'previous-record' } };
  const input = await f.steer('Awaiting explicit acknowledgement');
  await until(async () => !!(await f.receipt(input.messageId))?.xTurnId);
  await f.delivery.onSteerAccepted('replaced-session', String((await f.receipt(input.messageId))?.xTurnId));
  await f.chat.tool('ack_message', { messageId: input.messageId }, stale);
  await f.chat.tool('send_message', { text: 'Active' }, caller);
  assert.equal((await f.receipt(input.messageId))?.status, 'unverified');
  assert.equal((await f.snapshot()).cursors.worker, input.seq);
  await f.chat.tool('read_unread', { ackSeq: input.seq }, stale);
  assert.equal((await f.receipt(input.messageId))?.status, 'unverified');
  await f.chat.tool('read_unread', { ackSeq: input.seq }, caller);
  assert.equal((await f.receipt(input.messageId))?.status, 'unverified');
  const image = await uploadImage(groupImageScope(f.root), { ...pngUpload, mimeType: 'image/png' });
  await f.send({ text: 'Image awaits dispatch', mentions: [f.to], attachments: [image] });
  const inWindow = await f.steer('Current unread steer');
  await until(async () => !!(await f.receipt(inWindow.messageId))?.xTurnId);
  await f.chat.tool('read_unread', { ackSeq: inWindow.seq }, stale);
  assert.equal((await f.receipt(inWindow.messageId))?.status, 'unverified');
  await f.chat.tool('read_unread', { ackSeq: inWindow.seq }, caller);
  assert.equal((await f.receipt(inWindow.messageId))?.reason, 'MEMBER_CONFIRMED');
  for (const tool of ['ack_message', 'send_message'] as const) {
    const next = await f.steer(tool);
    await until(async () => !!(await f.receipt(next.messageId))?.xTurnId);
    await f.chat.tool(tool, tool === 'ack_message' ? { messageId: next.messageId }
      : { text: 'Confirmed', handledMessageId: next.messageId }, caller);
    assert.equal((await f.receipt(next.messageId))?.reason, 'MEMBER_CONFIRMED');
  }
});

test('the current member can acknowledge a confirmation lock without rewriting its failed receipt', async t => {
  const f = await steeringGroup(t, () => { throw unavailable('Confirmation timed out', { code: 'DELIVERY_UNCONFIRMED' }); });
  const input = await f.steer('First input');
  await until(async () => (await f.receipt(input.messageId))?.status === 'failed');
  await f.complete();
  await f.chat.tool('ack_message', { messageId: input.messageId }, f.caller(f.to));
  const next = await f.send({ text: 'Send after acknowledgement', mentions: [f.to] });
  assert.match(await f.deliveredPrompt(next.messageId, f.to), /Send after acknowledgement/);
  assert.equal((await f.receipt(input.messageId))?.status, 'failed');
});

test('disconnect and nested login errors keep delivery blocked after completion', async t => {
  for (const error of [unavailable('Disconnected', { deliveryUncertain: true }), failedPrecondition('Login required', { code: 'LOGIN_REQUIRED' })]) {
    const f = await steeringGroup(t, () => { throw error; });
    const input = await f.steer('First input');
    await until(async () => (await f.receipt(input.messageId))?.status === 'failed');
    await f.complete();
    await f.chat.tool('ack_message', { messageId: input.messageId }, f.caller(f.to));
    const next = await f.send({ text: 'Wait for recovery', mentions: [f.to] });
    assert.equal((await f.members.liveStatus(f.workspaceId, f.to)).status.state, 'error');
    assert.equal((await f.receipt(next.messageId))?.status, 'queued');
    assert.deepEqual([f.submit.mock.callCount(), f.sent.length], [1, 0]);
  }

  const f = await steeringGroup(t, () => { throw unavailable('Not sent', { code: 'NOT_SENT' }); });
  const explicit = await f.steer('Explicit steer before submission');
  await until(async () => (await f.receipt(explicit.messageId))?.status === 'failed');
  assert.notEqual((await f.members.liveStatus(f.workspaceId, f.to)).status.state, 'error');
  const auto = await f.send({ text: 'Automatic steer before submission', mentions: [f.to] });
  await until(async () => (await f.receipt(auto.messageId))?.reason === 'STEER_FALLBACK_QUEUED');
  assert.equal((await f.receipt(auto.messageId))?.status, 'queued');
  assert.notEqual((await f.members.liveStatus(f.workspaceId, f.to)).status.state, 'error');
  await f.complete();
  const prompt = await f.deliveredPrompt(auto.messageId, f.to);
  assert.match(prompt, /Automatic steer before submission/);
  assert.doesNotMatch(prompt, /Explicit steer before submission/);
  assert.deepEqual([f.submit.mock.callCount(), f.sent.length], [2, 1]);
});
