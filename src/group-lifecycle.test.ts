import { strict as assert } from 'node:assert';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Document, GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { deferred, secretaryFixture, secretaryGroup, until } from '../testing/groups.js';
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
