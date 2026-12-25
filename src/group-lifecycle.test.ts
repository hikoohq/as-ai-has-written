import { strict as assert } from 'node:assert';
import { chmod, mkdir, realpath, rename } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readGroup, readSessionIndex, readWorkspaceFile, workspacePaths, writeGroup, writeSessionIndex, writeWorkspaceFile, type Document, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { deferred, groupCaller, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';
import { Members } from './members.js';
import { PLUGIN_ID } from './contract.js';
import { asAiHasWrittenPlugin } from './plugin.js';
import { clearProgress, readProgress, writeProgressPatch } from './progress.js';
import { deliveries, pair } from './rules.js';
import { GroupStore } from './store.js';

const member = { workspaceId: 'main', memberId: 'lead' };
type ChatPage = { events: GroupEvent[]; sending: string[] };

test('F-07 a Library restore broadcasts reopened progress and permits a new boundary request', async t => {
  const f = await secretaryFixture(t), workspaceId = 'main';
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    return method === 'sessions.activeInWorkspace' ? [] : call.call(this, method, params);
  });
  const library = { callerKind: 'plugin', callerId: 'hikoo.library-of-ai' } as const;
  const archive = (archived: boolean) => f.rpc('workspaces.setArchived', { workspaceId, archived }, library);
  const completed = await writeProgressPatch(f.root, { title: 'Release', summary: 'Approved',
    status: 'completed', steps: [{ id: 'review', title: 'Review', status: 'done' }] }, 'user');
  await archive(true);
  const changed = t.mock.method(GroupStore.prototype, 'changed');
  await archive(false);
  assert.deepEqual([(await readWorkspaceFile(f.root))?.archived, (await readGroup(f.root))?.lifecycle], [false, 'active']);
  const progress = (await readProgress(f.root)).progress;
  assert.deepEqual([progress?.status, progress?.title, progress?.summary, progress?.steps],
    ['in_progress', completed.title, completed.summary, completed.steps]);
  assert.ok(changed.mock.calls.some(({ arguments: [id, detail] }) => id === workspaceId && detail?.progressChanged === true));
  const request = await f.tool<{ status: string }>('lead', 'request_boundary_access', {
    reason: 'Review output after recovery', seatPermission: { permissionMode: 'edits' },
  }, groupCaller(workspaceId));
  assert.equal(request.status, 'pending');

  await archive(true);
  const blocked = await writeProgressPatch(f.root, { status: 'blocked' }, 'user');
  changed.mock.resetCalls();
  await archive(false);
  assert.deepEqual((await readProgress(f.root)).progress, blocked);
  assert.ok(changed.mock.calls.every(({ arguments: [, detail] }) => !detail?.progressChanged));
  await archive(true);
  await clearProgress(f.root);
  await archive(false);
  assert.equal((await readProgress(f.root)).progress, null);
});

test('B08 a restore with unreadable progress preserves the archive and can be retried', async t => {
  const f = await secretaryFixture(t), workspaceId = 'main';
  const caller = { callerKind: 'plugin', callerId: 'hikoo.library-of-ai' } as const;
  const workspace = { ...(await readWorkspaceFile(f.root))!, archived: true };
  const group = { ...(await readGroup(f.root))!, lifecycle: 'completed' as const };
  await writeWorkspaceFile(f.root, workspace);
  await writeGroup(f.root, group);
  const progress = await writeProgressPatch(f.root, { title: 'Release', status: 'completed' }, 'user');
  const file = join(workspacePaths(f.root).hikoo, 'progress.json');
  const restore = () => f.rpc('workspaces.setArchived', { workspaceId, archived: false }, caller);
  await chmod(file, 0);
  try {
    assert.ok((await readProgress(f.root)).error);
    await assert.rejects(restore(), { code: 'FAILED_PRECONDITION' });
    assert.deepEqual(await readWorkspaceFile(f.root), workspace);
    assert.deepEqual(await readGroup(f.root), group);
  } finally {
    await chmod(file, 0o600);
  }
  assert.deepEqual((await readProgress(f.root)).progress, progress);
  await restore();
  assert.deepEqual([(await readWorkspaceFile(f.root))?.archived, (await readGroup(f.root))?.lifecycle,
    (await readProgress(f.root)).progress?.status], [false, 'active', 'in_progress']);
});

test('B08 a failed progress write rolls back the workspace and group', async t => {
  const f = await secretaryFixture(t), workspaceId = 'main';
  const caller = { callerKind: 'plugin', callerId: 'hikoo.library-of-ai' } as const;
  const workspace = { ...(await readWorkspaceFile(f.root))!, archived: true };
  const group = { ...(await readGroup(f.root))!, lifecycle: 'completed' as const };
  await writeWorkspaceFile(f.root, workspace);
  await writeGroup(f.root, group);
  const progress = await writeProgressPatch(f.root, { title: 'Release', status: 'completed' }, 'user');
  const file = await realpath(join(workspacePaths(f.root).hikoo, 'progress.json'));
  const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const originalRename = rename;
  const fault = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[1] === file) throw Object.assign(new Error('Progress write failed'), { code: 'EIO' });
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.rpc('workspaces.setArchived', { workspaceId, archived: false }, caller), /Progress write failed/);
  assert.deepEqual(await readWorkspaceFile(f.root), workspace);
  assert.deepEqual(await readGroup(f.root), group);
  assert.deepEqual((await readProgress(f.root)).progress, progress);
});

test('B09 delayed and repeated Library restore events preserve progress completed since restoration', async t => {
  let onLibraryChange: ((payload: unknown) => void) | undefined;
  const f = await secretaryFixture(t, {}, undefined, {
    ...asAiHasWrittenPlugin,
    activate: context => asAiHasWrittenPlugin.activate({ ...context, host: { ...context.host, onEvent(topic, listener) {
      if (topic !== 'hikoo.library-of-ai.changed') return context.host.onEvent(topic, listener);
      onLibraryChange = listener;
      return () => { onLibraryChange = undefined; };
    } } }),
  });
  const workspaceId = 'main';
  await writeWorkspaceFile(f.root, { ...(await readWorkspaceFile(f.root))!, archived: false });
  await writeGroup(f.root, { ...(await readGroup(f.root))!, lifecycle: 'active' });
  await writeProgressPatch(f.root, { title: 'Restored work', status: 'in_progress' }, 'user');
  await f.rpc('members.start', member);
  const { progress: completed } = await f.rpc<{ progress: Awaited<ReturnType<typeof writeProgressPatch>> }>('progress.set',
    { workspaceId, progress: { status: 'completed' } });
  assert.equal((await readGroup(f.root))?.lifecycle, 'active');
  const changed = t.mock.method(GroupStore.prototype, 'changed');
  const archiveEvents = () => changed.mock.calls.filter(({ arguments: [id, detail] }) => id === workspaceId && detail?.listPrefsChanged);
  const progressEvents = () => changed.mock.calls.filter(({ arguments: [id, detail] }) => id === workspaceId && detail?.progressChanged);
  const send = async () => {
    const count = archiveEvents().length;
    assert.ok(onLibraryChange);
    onLibraryChange({ workspaceId, archived: false, groupSynced: true });
    await until(() => archiveEvents().length > count);
  };
  await send();
  await send();
  assert.deepEqual((await readProgress(f.root)).progress, completed);
  assert.equal(progressEvents().length, 0);
  await assert.rejects(f.tool('lead', 'request_boundary_access', {
    reason: 'Review output after completion', seatPermission: { permissionMode: 'edits' },
  }, groupCaller(workspaceId)), { code: 'FAILED_PRECONDITION', message: /已结项/ });

  await writeWorkspaceFile(f.root, { ...(await readWorkspaceFile(f.root))!, archived: true });
  await writeGroup(f.root, { ...(await readGroup(f.root))!, lifecycle: 'completed' });
  const archived = await writeProgressPatch(f.root, { status: 'completed' }, 'user');
  await send();
  assert.deepEqual((await readProgress(f.root)).progress, archived);
  assert.equal(progressEvents().length, 0);
});

for (const replaceIdentity of [false, true]) {
  test(replaceIdentity ? 'changing identity then disabling and enabling resumes the empty member on an individual mention'
    : 'stopping and starting a zero-turn member resumes its existing record', async t => {
    const f = await secretaryFixture(t), workspaceId = 'main', memberId = 'helper', seat = { workspaceId, memberId };
    const root = await realpath(f.root);
    const caller = Members.prototype.call;
    t.mock.method(Members.prototype, 'call', async function(this: Members, method: string, params: Document = {}) {
      if (method === 'sessions.activeInWorkspace')
        return [...f.live.values()].map(({ recordId }) => ({ memberId, recordId, cwd: root }));
      const result = await caller.call(this, method, params);
      if (method === 'sessions.openMember' && params.memberId === memberId) {
        const binding = (await readGroup(f.root))!.members.find(row => row.id === memberId)!;
        const { recordId, id } = result as { id: string; recordId: string };
        const live = f.live.get(id)!;
        const nativeSessionId = 'native-' + recordId;
        live.status = { state: 'idle', nativeSessionId };
        const previous = await readSessionIndex(f.root, memberId);
        await writeSessionIndex(f.root, memberId, { specVersion: '1', current: recordId, records: [...previous?.records ?? [], {
          id: recordId, identity: binding.identity, harnessId: 'test-cli', targetId: 'test-cli', harnessDir: root,
          nativeSessionId, createdAt: new Date().toISOString(),
          'x-vortex': { ownerPluginId: PLUGIN_ID, cwd: root, extra: params.extra },
        }] });
      }
      return result;
    });
    const setIdentity = (identity: string) => f.rpc('groups.update', {
      workspaceId, group: { ...secretaryGroup, members: [...secretaryGroup.members, { ...secretaryGroup.members[0], id: memberId, identity }] },
    });
    await setIdentity('worker');
    const start = () => f.rpc<{ id: string }>('members.start', seat);
    await start();
    if (replaceIdentity) await setIdentity('replacement');
    const index = await readSessionIndex(f.root, memberId);
    assert.equal(index?.records.find(record => record.id === index.current)?.identity, replaceIdentity ? 'replacement' : 'worker');
    assert.equal(f.called('harness.send').length, 0);
    if (replaceIdentity) {
      await f.rpc('members.setDisabled', { ...seat, disabled: true });
      await f.rpc('members.setDisabled', { ...seat, disabled: false });
    } else {
      await f.rpc('members.stop', seat);
      await start();
    }
    const { messageId } = await f.rpc<{ messageId: string }>('chat.send', { workspaceId, text: 'Can you continue?', mentions: [memberId] });
    await until(async () => deliveries((await f.rpc<ChatPage>('chat.list', { workspaceId })).events).get(pair(messageId, memberId))?.status === 'delivered');
    assert.deepEqual(f.called('sessions.resume').map(row => row.recordId), [index?.current]);
    assert.equal(f.called('harness.send').length, 1);
  });
}

test('groups.update and configure_member close an active seat and reopen it using the saved permission', async t => {
  const f = await secretaryFixture(t), { workspaceId } = member, memberId = 'helper';
  const liveBindings = new Map<string, { memberId: string; recordId: string; permissionMode?: string }>();
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'sessions.activeInWorkspace') return [...liveBindings].filter(([id]) => f.live.has(id)).map(([, row]) => row);
    const result = await call.call(this, method, params);
    if (method === 'sessions.openMember') {
      const binding = (await readGroup(f.root))!.members.find(row => row.id === params.memberId)!;
      const { id, recordId } = result as { id: string; recordId: string };
      liveBindings.set(id, { memberId: binding.id, recordId, permissionMode: binding.permissionMode });
    }
    return result;
  });
  const helper = { ...secretaryGroup.members[0], id: memberId, name: 'Review', permissionMode: 'full-access' };
  const setByUser = (permissionMode: string) => f.rpc('groups.update', {
    workspaceId, group: { ...secretaryGroup, members: [...secretaryGroup.members, { ...helper, permissionMode }] },
  });
  await setByUser('full-access');
  const start = () => f.rpc<{ id: string }>('members.start', { workspaceId, memberId });
  const first = await start();
  assert.equal(liveBindings.get(first.id)?.permissionMode, 'full-access');
  await setByUser('read-only');
  const second = await start();
  assert.equal(f.live.has(first.id), false);
  assert.equal(liveBindings.get(second.id)?.permissionMode, 'read-only');
  await setByUser('full-access');
  const third = await start();
  await f.tool('lead', 'configure_member', { memberId, permissionMode: 'read-only' }, groupCaller(workspaceId));
  const fourth = await start();
  assert.equal(f.live.has(third.id), false);
  assert.equal(liveBindings.get(fourth.id)?.permissionMode, 'read-only');
  assert.equal(f.called('sessions.openMember').length, 4);
});

test('the first group message reports a cold start and is delivered once', async t => {
  const { called, rpc } = await secretaryFixture(t);
  const release = deferred();
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document) {
    if (method === 'sessions.openMember') await release.promise;
    return call.call(this, method, params);
  });

  const { messageId } = await rpc<{ messageId: string }>('chat.send', { workspaceId: member.workspaceId, text: 'First task' });
  try {
    const [row] = await rpc<Awaited<ReturnType<Members['status']>>>('members.status', member);
    assert.equal(row.status.state, 'starting');
    assert.equal(called('harness.send').length, 0);
  } finally {
    release.resolve();
  }
  await until(async () => {
    const { events } = await rpc<ChatPage>('chat.list', member);
    return deliveries(events).get(pair(messageId, member.memberId))?.status === 'delivered';
  });
  assert.equal(called('sessions.openMember').length, 1);
  assert.equal(called('harness.send').length, 1);
});

test('pause stops members, keeps queued messages and wakes a standby member on the next mention', async t => {
  const f = await secretaryFixture(t), { workspaceId, memberId } = member;
  const helper = { ...secretaryGroup.members[0], id: 'helper', name: 'Helper' };
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, members: [...secretaryGroup.members, helper] } });
  const opened = await f.rpc<{ id: string }>('members.start', member);
  const session = f.live.get(opened.id)!;
  session.status = { ...session.status, state: 'error' };
  const lifecycle = (next: 'paused' | 'active') => f.rpc<{ stopped: string[]; failed: unknown[] }>('groups.setLifecycle', { workspaceId, lifecycle: next });
  const paused = await lifecycle('paused');
  assert.deepEqual([paused.stopped, paused.failed, f.live.has(opened.id)], [[memberId], [], false]);
  const mention = (text: string) => f.rpc<{ messageId: string }>('chat.send', { workspaceId, text, mentions: [helper.id] });
  const first = await mention('Keep this queued during the pause');
  const receipt = async (messageId: string) => deliveries((await f.rpc<ChatPage>('chat.list', member)).events).get(pair(messageId, helper.id))?.status;
  assert.equal(await receipt(first.messageId), 'queued');
  await lifecycle('active');
  assert.equal(f.called('sessions.openMember').length, 1);
  const second = await mention('Wake the helper');
  await until(async () => await receipt(first.messageId) === 'delivered' && await receipt(second.messageId) === 'delivered');
  assert.deepEqual(f.called('sessions.openMember').map(row => row.memberId), [memberId, helper.id]);
  assert.equal(f.called('harness.send').length, 1);
});

test('saving an already paused group preserves a manually started member until an explicit stop', async t => {
  const f = await secretaryFixture(t), { workspaceId, memberId } = member;
  const pause = () => f.rpc<{ stopped: string[] }>('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  await pause();
  const { id } = await f.rpc<{ id: string }>('members.start', member);
  const { group } = await f.rpc<{ group: typeof secretaryGroup }>('groups.update', {
    workspaceId, group: { ...secretaryGroup, lifecycle: 'paused', name: 'Renamed group' },
  });
  assert.equal(group.name, 'Renamed group');
  assert.equal(f.live.has(id), true);
  assert.deepEqual((await pause()).stopped, [memberId]);
  assert.equal(f.live.has(id), false);
});

test('pause stops the known session despite a failed full listing and keeps unknown members retryable', async t => {
  const f = await secretaryFixture(t), { workspaceId, memberId } = member;
  const helper = { ...secretaryGroup.members[0], id: 'helper', name: 'Helper' };
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, members: [...secretaryGroup.members, helper] } });
  const { id } = await f.rpc<{ id: string }>('members.start', member);
  const list = Members.prototype.listSessions;
  let fail = true;
  t.mock.method(Members.prototype, 'listSessions', function (this: Members) {
    if (fail) return Promise.reject(new Error('Cannot enumerate member sessions'));
    return list.call(this);
  });
  const pause = () => f.rpc<{ stopped: string[]; failed: { memberId: string }[] }>('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  const paused = await pause();
  assert.deepEqual([paused.stopped, paused.failed.map(row => row.memberId)], [[memberId], [helper.id]]);
  assert.equal(f.live.has(id), false);
  fail = false;
  const status = async () => (await f.rpc<Awaited<ReturnType<Members['status']>>>('members.status', { workspaceId }))
    .find(row => row.memberId === helper.id)?.status.state;
  assert.equal(await status(), 'error');
  const retried = await pause();
  assert.deepEqual([retried.stopped, retried.failed, await status()], [[helper.id], [], 'stopped']);
});

test('MCP pause reports the caller pending and activation waits for its stop', { timeout: 5000 }, async t => {
  const f = await secretaryFixture(t), { workspaceId } = member;
  const helper = { ...secretaryGroup.members[0], id: 'helper', name: 'Helper' };
  await f.rpc('groups.update', { workspaceId, group: { ...secretaryGroup, members: [...secretaryGroup.members, helper] } });
  const lead = await f.rpc<{ id: string; recordId: string }>('members.start', member);
  const peer = await f.rpc<{ id: string }>('members.start', { workspaceId, memberId: helper.id });
  const entered = deferred(), release = deferred(), call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.closeSession' && params.sessionId === lead.id) {
      entered.resolve();
      await release.promise;
    }
    return call.call(this, method, params);
  });
  const caller = groupCaller(workspaceId, member.memberId);
  const paused = await f.tool<{ pendingStop: string; stopped: string[] }>(lead.recordId, 'configure_group', { lifecycle: 'paused' },
    { ...caller, member: { ...caller.member!, recordId: lead.recordId } });
  let resume: Promise<unknown> | undefined;
  try {
    assert.deepEqual([paused.pendingStop, paused.stopped, f.live.has(peer.id)], [member.memberId, [helper.id], false]);
    await entered.promise;
    resume = f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
    const { group } = await f.rpc<{ group: { lifecycle: string } }>('groups.get', member);
    assert.equal(group.lifecycle, 'paused');
  } finally { release.resolve(); }
  await resume;
  assert.equal(f.live.has(lead.id), false);
});

test('a group closes after the stopped member’s in-flight delivery settles', async t => {
  const { rpc } = await secretaryFixture(t);
  await rpc('members.start', member);
  const turn = deferred();
  let enteredSend = false;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    enteredSend = true;
    await turn.promise;
    return { messageId: String(params.messageId), nativeSessionId: 'thread', accepted: true, complete: true };
  });
  const page = () => rpc<ChatPage>('chat.list', member);
  const closeNotice = async () => (await page()).events.some(event =>
    event.type === 'message' && event.from === 'system' && event.text.includes('已自动收口'));
  const complete = () => rpc('progress.set', { workspaceId: member.workspaceId, progress: { title: 'Finished', status: 'completed' } });
  await rpc('chat.send', { workspaceId: member.workspaceId, text: 'Finish the task' });
  try {
    await until(() => enteredSend);
    await complete();
    await rpc('members.stop', member);
    assert.equal(await closeNotice(), false);
  } finally {
    turn.resolve();
  }
  await until(async () => !(await page()).sending.length);
  await complete();
  const { group } = await rpc<{ group: { lifecycle: string } }>('groups.get', member);
  assert.equal(group.lifecycle, 'completed');
  const [row] = await rpc<Awaited<ReturnType<Members['status']>>>('members.status', member);
  assert.equal(row.status.state, 'stopped');
  assert.equal(await closeNotice(), true);
});

test('workspaces with the same Chinese name receive distinct default IDs', async t => {
  const { root, rpc } = await secretaryFixture(t);
  const create = async (folder: string, id?: string) => {
    const rootPath = join(dirname(root), folder);
    await mkdir(rootPath);
    return rpc<{ workspaceId: string }>('groups.create', {
      workspace: { name: '口袋便笺', rootPath, ...(id === undefined ? {} : { id }) }, group: secretaryGroup,
    });
  };
  const [{ workspaceId: first }, { workspaceId: second }] = await Promise.all([create('first'), create('second')]);
  assert.match(first, /^ws-[a-f0-9]{8}$/);
  assert.match(second, /^ws-[a-f0-9]{8}$/);
  assert.notEqual(first, second);
  await assert.rejects(create('invalid', '中文-id'), { code: 'INVALID_ARGUMENT' });
});
