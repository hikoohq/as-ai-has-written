import { strict as assert } from 'node:assert';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Document, GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { deferred, groupCaller, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';
import { Members } from './members.js';
import { deliveries, pair } from './rules.js';

const member = { workspaceId: 'main', memberId: 'lead' };
type ChatPage = { events: GroupEvent[]; sending: string[] };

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
