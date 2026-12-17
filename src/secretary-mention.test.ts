import { strict as assert } from 'node:assert';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { appendEvent, readCursors, readEvents, workspacePaths, writeGroup, type Document, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { groupCaller, secretaryFixture, secretaryGroup, stamp, until } from '../testing/groups.js';
import { IdleWatcher } from './idle-watch.js';
import { normalizePromptForResume, teamPrompt } from './rules.js';
import { Secretary } from './secretary.js';
import { SecretaryItemStore, type SecretaryApproval } from './secretary-store.js';
import type { ProjectGroup } from './store.js';

type Receipt = { messageId: string; seq: number };
type SecretaryRef = { id: string; name: string; mention: string; primary: boolean; enabled: boolean };
type MemberList = { allowNonLeadSecretaryContact: boolean; secretaries: (Omit<SecretaryRef, 'mention'> & { mention?: string; contactAllowed?: boolean })[] };

async function fixture(t: TestContext) {
  const f = await secretaryFixture(t, { deputy: { name: '副秘书' }, primary: { name: '主秘书' }, outsider: {} });
  const workspaceId = 'main';
  const helper = { ...secretaryGroup.members[0], id: 'helper', name: 'Helper', overrideName: 'Helper display' };
  const disabled = { ...helper, id: 'disabled', disabled: true };
  await f.rpc('groups.update', { workspaceId, group: {
    ...secretaryGroup, secretaryId: 'primary', coSecretaryIds: ['deputy'], members: [...secretaryGroup.members, helper, disabled],
  } });
  await f.workspace('outside', { secretaryId: 'outsider' });
  const post = (args: Document, memberId = 'lead', groupId = workspaceId) =>
    f.tool<Receipt>(memberId, 'send_message', args, groupCaller(groupId, memberId));
  const rootMessage = () => f.rpc<Receipt>('chat.send', { workspaceId, text: 'Root', mentions: ['helper'] });
  const eventsFor = async (messageId: string) => {
    const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
    const message = events.find(event => event.type === 'message' && event.id === messageId);
    const deliveries = events.filter(event => event.type === 'delivery' && event.messageId === messageId);
    assert.ok(message?.type === 'message');
    return { message, deliveries };
  };
  const replies = async (secretaryId: string) => (await f.state(secretaryId)).chat.filter(entry => entry.kind === 'group-reply');
  const list = (memberId: string) => f.tool<MemberList>(memberId, 'list_members', {}, groupCaller(workspaceId, memberId));
  const getGroup = () => f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId }).then(reply => reply.group);
  return { ...f, post, rootMessage, eventsFor, replies, list, getGroup };
}

async function legacyMemberFixture(t: TestContext) {
  const f = await fixture(t);
  const { group } = await f.rpc<{ group: typeof secretaryGroup }>('groups.get', { workspaceId: 'main' });
  await writeGroup(f.root, { ...group, members: [...group.members, { ...group.members[0], id: 'secretary' }] });
  return f;
}

async function deliverPrimaryKickoff(f: Awaited<ReturnType<typeof fixture>>) {
  const workspaceId = 'main';
  await f.secretary('primary', 'configure', { approvalMode: 'auto-routine' });
  const { session: { recordId } } = await f.start('primary');
  assert.ok(recordId);
  await f.rpc('members.start', { workspaceId, memberId: 'lead' });
  const note = await f.tool<Receipt>(recordId, 'propose_group_message', { workspaceId, text: 'Kickoff' });
  await until(async () => (await f.eventsFor(note.messageId)).deliveries.some(row => row.to === 'lead' && row.status === 'delivered'));
  await until(async () => (await readCursors(f.root)).lead >= note.seq);
  return note;
}

test('a failed secretary history write leaves the saved group message and the next mention deliverable', async t => {
  const f = await fixture(t);
  await f.secretary('primary', 'configure', { approvalMode: 'auto-routine' });
  const { session: { recordId } } = await f.start('primary');
  assert.ok(recordId);
  const append = SecretaryItemStore.prototype.appendChat;
  let fail = true;
  t.mock.method(SecretaryItemStore.prototype, 'appendChat', async function (this: SecretaryItemStore, entry: Parameters<typeof append>[0]) {
    if (fail && entry.kind === 'action-result') {
      fail = false;
      throw new Error('Secretary history temporarily unavailable');
    }
    return append.call(this, entry);
  });
  const text = 'Review the saved task';
  await assert.rejects(f.tool(recordId, 'propose_group_message', { workspaceId: 'main', text, mentions: ['helper'] }), /history temporarily unavailable/);
  const next = await f.rootMessage();
  const saved = (await readEvents(workspacePaths(f.root).events)).find(row => row.type === 'message' && row.text === text);
  assert.ok(saved);
  for (const id of [saved.id, next.messageId]) await until(async () => (await f.eventsFor(id)).deliveries.at(-1)?.status === 'delivered');
  assert.equal(f.called('sessions.openMember').filter(row => row.memberId === 'helper').length, 1);
});

test('retrying a secretary approval reuses the group message saved before approval bookkeeping failed', async t => {
  const f = await fixture(t);
  const { session: { recordId } } = await f.start('primary');
  assert.ok(recordId);
  const { approval } = await f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_group_message', {
    workspaceId: 'main', text: 'Review the approved task', mentions: ['helper'],
  });
  const save = SecretaryItemStore.prototype.saveApprovals;
  let fail = true;
  t.mock.method(SecretaryItemStore.prototype, 'saveApprovals', function (this: SecretaryItemStore, approvals: SecretaryApproval[]) {
    if (fail && approvals.some(row => row.id === approval.id && row.status === 'approved')) {
      fail = false;
      return Promise.reject(new Error('Secretary approval storage temporarily unavailable'));
    }
    return save.call(this, approvals);
  });
  const approve = () => f.secretary<{ approval: SecretaryApproval }>('primary', 'approvals.approve', { id: approval.id });
  await assert.rejects(approve(), /approval storage temporarily unavailable/);
  assert.equal((await approve()).approval.status, 'approved');
  await until(async () => (await f.eventsFor(approval.id)).deliveries.at(-1)?.status === 'delivered');
  const events = await readEvents(workspacePaths(f.root).events);
  assert.equal(events.filter(row => row.type === 'message' && row.text === approval.text).length, 1);
  assert.equal(f.called('sessions.openMember').filter(row => row.memberId === 'helper').length, 1);
});

test('1B-T1 ordinary members cannot mention or CC a secretary by default', async t => {
  const f = await fixture(t), root = await f.rootMessage(), eventsFile = workspacePaths(f.root).events;
  const before = await readFile(eventsFile, 'utf8');
  for (const field of ['mentions', 'cc']) {
    for (const token of ['secretary', 'secretary:primary', 'secretary:deputy']) {
      await assert.rejects(f.post({ text: 'Restricted contact', handledMessageId: root.messageId, [field]: [token] }, 'helper'), {
        code: 'FORBIDDEN', details: { code: 'SECRETARY_CONTACT_RESTRICTED', field, leadMemberId: 'lead' },
      });
    }
  }
  assert.equal(await readFile(eventsFile, 'utf8'), before);
  const { allowNonLeadSecretaryContact, secretaries } = await f.list('helper');
  assert.equal(allowNonLeadSecretaryContact, false);
  assert.deepEqual(secretaries.map(row => [row.id, Object.hasOwn(row, 'mention'), row.contactAllowed]),
    [['primary', false, false], ['deputy', false, false]]);

  const group = await f.getGroup(), prompt = teamPrompt(group, 'helper');
  assert.match(prompt, /汇报进展或升级请 @ 本组负责人（lead）/);
  assert.doesNotMatch(prompt, /"secretary(?::[^"]*)?"/);
  const permitted = teamPrompt({ ...group, allowNonLeadSecretaryContact: true }, 'helper');
  assert.match(permitted, /立刻唤醒秘书.*静默抄送/);
  const normalize = (value: string) => normalizePromptForResume(value, '', group, 'helper');
  const legacy = prompt.replace(/^本组未开放普通成员直接联系秘书.*$/m,
    '汇报里程碑、收官或升级事项时，在 send_message 的 mentions 中用 "secretary" 通知主秘书，或用 "secretary:<id>" 通知 list_members 列出的本组秘书。');
  assert.equal(normalize(legacy), normalize(prompt));
  assert.equal(normalize(permitted), normalize(prompt));
});

test('1B-T3 a lead can mention the primary without queuing a secretary delivery', async t => {
  const f = await fixture(t), root = await f.rootMessage();
  const handled = await f.post({ text: 'Member update', handledMessageId: root.messageId }, 'helper');
  const sent = await f.post({ text: 'Milestone reached', handledMessageId: handled.messageId, mentions: ['secretary', 'secretary:primary', 'helper'] });

  const { message, deliveries } = await f.eventsFor(sent.messageId);
  assert.equal(message.handledMessageId, handled.messageId);
  assert.deepEqual(message.mentions, ['helper']);
  assert.deepEqual(message.xSecretaryMentions, ['primary']);
  assert.deepEqual((await readEvents(workspacePaths(f.root).events)).find(event => event.id === sent.messageId)?.xSecretaryMentions, ['primary']);
  assert.deepEqual(deliveries.map(event => event.to), ['helper']);
  assert.deepEqual((await f.replies('primary')).map(entry => [entry.groupReply?.messageId, entry.text]), [[sent.messageId, 'Milestone reached']]);
  assert.deepEqual(await f.replies('deputy'), []);
});

test('1B-T2 opting in lets an ordinary member mention and silently copy a secretary', async t => {
  const f = await fixture(t), root = await f.rootMessage();
  const group = { ...(await f.getGroup()), allowNonLeadSecretaryContact: true };
  await f.rpc('groups.update', { workspaceId: 'main', group });
  const { allowNonLeadSecretaryContact, secretaries } = await f.list('helper');
  assert.equal(allowNonLeadSecretaryContact, true);
  assert.deepEqual(secretaries.map(row => row.mention), ['secretary:primary', 'secretary:deputy']);

  const copy = await f.post({ text: 'Copy to the primary', handledMessageId: root.messageId, cc: ['secretary'] }, 'helper');
  const copied = await f.eventsFor(copy.messageId);
  assert.deepEqual(copied.message.xSecretaryCc, ['primary']);
  assert.deepEqual(copied.deliveries, []);
  const sent = await f.post({ text: 'Deputy update', handledMessageId: root.messageId, mentions: ['secretary:deputy'] }, 'helper');

  const { message, deliveries } = await f.eventsFor(sent.messageId);
  assert.deepEqual(message.mentions, []);
  assert.deepEqual(message.xSecretaryMentions, ['deputy']);
  assert.deepEqual(deliveries, []);
  assert.deepEqual((await f.replies('deputy')).map(entry => [entry.groupReply?.messageId, entry.groupReply?.fromName]),
    [[sent.messageId, 'Helper display']]);
  assert.deepEqual(await f.replies('primary'), []);

  assert.equal((await f.getGroup()).allowNonLeadSecretaryContact, true);
  const { groups } = await f.rpc<{ groups: { workspaceId: string; allowNonLeadSecretaryContact?: boolean }[] }>('groups.list');
  assert.equal(groups.find(row => row.workspaceId === 'main')?.allowNonLeadSecretaryContact, true);
  const { template } = await f.rpc<{ template: { allowNonLeadSecretaryContact?: boolean } }>(
    'templates.extract', { workspaceId: 'main', id: 'open-contact' });
  assert.equal(template.allowNonLeadSecretaryContact, true);
  await f.workspace('new-group', { grouped: false });
  const created = await f.rpc<{ group: ProjectGroup }>('groups.create', { workspaceId: 'new-group', group });
  assert.equal(created.group.allowNonLeadSecretaryContact, true);
  await f.rpc('groups.update', { workspaceId: 'main', group: { ...group, allowNonLeadSecretaryContact: false } });
  assert.ok(!Object.hasOwn(JSON.parse(await readFile(workspacePaths(f.root).group, 'utf8')), 'allowNonLeadSecretaryContact'));
  assert.equal((await f.list('helper')).allowNonLeadSecretaryContact, false);
});

test('mentioning only the deputy does not notify the primary from an implicit handled message', async t => {
  const f = await fixture(t), note = await deliverPrimaryKickoff(f);

  const sent = await f.post({ text: 'Deputy only', mentions: ['secretary:deputy'] });
  const { message } = await f.eventsFor(sent.messageId);
  assert.equal(message.handledMessageId, note.messageId);
  assert.deepEqual((await f.replies('deputy')).map(entry => entry.groupReply?.messageId), [sent.messageId]);
  assert.deepEqual(await f.replies('primary'), []);

  const explicit = await f.post({ text: 'Also answer the primary', mentions: ['secretary:deputy'], handledMessageId: note.messageId });
  assert.deepEqual((await f.replies('primary')).map(entry => entry.groupReply?.messageId), [explicit.messageId]);
});

test('replying to a member while mentioning the deputy skips the implicit secretary reply', async t => {
  const f = await fixture(t), root = await f.rootMessage();
  const member = await f.post({ text: 'Member update', handledMessageId: root.messageId }, 'helper');
  const note = await deliverPrimaryKickoff(f);
  const sent = await f.post({ text: 'Reply to Helper', replyTo: member.messageId, mentions: ['secretary:deputy'] });

  const { message, deliveries } = await f.eventsFor(sent.messageId);
  assert.equal(message.handledMessageId, note.messageId);
  assert.deepEqual(deliveries.map(row => row.to), ['helper']);
  assert.deepEqual((await f.replies('deputy')).map(entry => [entry.groupReply?.messageId, entry.groupReply?.via]),
    [[sent.messageId, 'mention']]);
  assert.deepEqual(await f.replies('primary'), []);
});

test('mention and reply paths notify the same secretary only once', async t => {
  const f = await fixture(t);
  await f.secretary('deputy', 'configure', { approvalMode: 'auto-routine' });
  const { session: { recordId, sessionId } } = await f.start('deputy');
  assert.ok(recordId);
  const note = await f.tool<Receipt>(recordId, 'propose_group_message', { workspaceId: 'main', text: 'Deputy note' });
  const sent = await f.post({
    text: 'One notification', replyTo: note.messageId, handledMessageId: note.messageId, mentions: ['secretary:deputy'],
    parts: [{ to: ['helper'], text: 'Helper notes' }],
  });

  const { message, deliveries } = await f.eventsFor(sent.messageId);
  assert.equal(message.replyTo, note.messageId);
  assert.deepEqual(deliveries.map(event => event.to), ['helper']);
  assert.deepEqual((await f.replies('deputy')).map(entry => [entry.groupReply?.messageId, entry.groupReply?.via, entry.text]),
    [[sent.messageId, 'mention', 'One notification']]);
  assert.deepEqual(await f.replies('primary'), []);
  await until(() => f.called('harness.send').some(call => call.sessionId === sessionId && String(call.text).includes('主动 @ 了你')));

  const both = await f.post({ text: 'Different recipients', replyTo: note.messageId, handledMessageId: note.messageId, mentions: ['secretary'] });
  assert.deepEqual((await f.replies('primary')).map(entry => [entry.groupReply?.messageId, entry.groupReply?.via]),
    [[both.messageId, 'mention']]);
  const replies = (await f.replies('deputy')).filter(entry => entry.groupReply?.messageId === both.messageId);
  assert.equal(replies.length, 1);
  assert.ok(replies[0].groupReply);
  assert.equal(Object.hasOwn(replies[0].groupReply, 'via'), false);
});

test('the primary alias stays unambiguous in legacy groups and deduplicates replies to old secretary notes', async t => {
  const f = await legacyMemberFixture(t);
  const root = await f.rootMessage(), logPath = workspacePaths(f.root).events, id = 'old-secretary-note';
  const seq = (await readEvents(logPath)).at(-1)!.seq + 1;
  await appendEvent(logPath, { id, seq, ts: stamp, type: 'message', from: 'secretary', text: 'Old note',
    mentions: [], rootUserMessageId: id, xSecretary: { name: '主秘书' } });

  const sent = await f.post({ text: 'Primary update', replyTo: id, handledMessageId: id, mentions: ['secretary'] });
  const { message, deliveries } = await f.eventsFor(sent.messageId);
  assert.deepEqual([message.mentions, message.xSecretaryMentions, deliveries], [[], ['primary'], []]);
  const member = await f.post({ parts: [{ to: ['secretary'], text: 'Member update' }], handledMessageId: root.messageId });
  assert.deepEqual((await f.eventsFor(member.messageId)).deliveries.map(row => row.to), ['secretary']);
  assert.deepEqual((await f.replies('primary')).map(entry => [entry.groupReply?.messageId, entry.groupReply?.via]),
    [[sent.messageId, 'mention']]);
});

test('handling or replying to a legacy member named secretary only notifies the mentioned deputy', async t => {
  const f = await legacyMemberFixture(t), root = await f.rootMessage();
  const member = await f.post({ text: 'Legacy member update', handledMessageId: root.messageId }, 'secretary');
  const handled = await f.post({ text: 'Handle legacy update', handledMessageId: member.messageId, mentions: ['secretary:deputy'] });
  const replied = await f.post({ text: 'Reply to legacy member', replyTo: member.messageId,
    handledMessageId: root.messageId, mentions: ['secretary:deputy'] });

  assert.deepEqual((await f.eventsFor(handled.messageId)).deliveries, []);
  assert.deepEqual((await f.eventsFor(replied.messageId)).deliveries.map(row => row.to), ['secretary']);
  assert.deepEqual((await f.replies('deputy')).map(entry => [entry.groupReply?.messageId, entry.groupReply?.via]),
    [[handled.messageId, 'mention'], [replied.messageId, 'mention']]);
  assert.deepEqual(await f.replies('primary'), []);
});

test('secretary notifications use the shared preamble or the flattened text when parts target a legacy member', async t => {
  const f = await legacyMemberFixture(t), root = await f.rootMessage();
  const input = { handledMessageId: root.messageId, mentions: ['secretary:deputy'],
    parts: [{ to: ['secretary'], text: 'Legacy member section' }] };
  const shared = await f.post({ ...input, text: 'Shared progress' });
  const partsOnly = await f.post(input);

  for (const { messageId } of [shared, partsOnly]) {
    await until(async () => (await f.eventsFor(messageId)).deliveries.at(-1)?.status === 'delivered');
    assert.deepEqual([...new Set((await f.eventsFor(messageId)).deliveries.map(row => row.to))], ['secretary']);
  }
  assert.equal(f.called('sessions.openMember').filter(row => row.memberId === 'secretary').length, 1);
  assert.deepEqual((await f.replies('deputy')).map(entry => [entry.groupReply?.messageId, entry.text]),
    [[shared.messageId, 'Shared progress'], [partsOnly.messageId, '@secretary Legacy member section']]);
});

test('one group post can notify its primary and deputy once each', async t => {
  const f = await fixture(t), root = await f.rootMessage();
  const sent = await f.post({ text: 'Both secretaries', handledMessageId: root.messageId,
    mentions: ['secretary:deputy', 'secretary', 'secretary:deputy', 'secretary:primary'] });

  const { message, deliveries } = await f.eventsFor(sent.messageId);
  assert.deepEqual(message.mentions, []);
  assert.deepEqual((message.xSecretaryMentions as string[]).sort(), ['deputy', 'primary']);
  assert.deepEqual(deliveries, []);
  for (const id of ['primary', 'deputy']) {
    assert.deepEqual((await f.replies(id)).map(entry => entry.groupReply?.messageId), [sent.messageId]);
  }
  assert.deepEqual(await f.replies('outsider'), []);
});

test('unbound, unknown and disabled recipients cannot cause secretary or member delivery', async t => {
  const f = await fixture(t), root = await f.rootMessage(), invalid = { code: 'INVALID_ARGUMENT' };
  for (const args of [{ mentions: ['secretary', 'secretary:outsider'] }, { mentions: ['deputy'] }, { mentions: ['unknown'] },
    { mentions: ['disabled'] }, { mentions: ['secretary:'] }, { mentions: ['secretary:other:deputy'] }, { mentions: ['secretary:bad/id'] },
    { cc: ['secretary:outsider'] }, { parts: [{ to: ['secretary:deputy'], text: 'Member part' }] }]) {
    await assert.rejects(f.post({ text: 'Invalid targets', handledMessageId: root.messageId, ...args }), invalid);
  }
  await assert.rejects(f.rpc('chat.send', { workspaceId: 'main', text: 'User post', mentions: ['secretary:primary'] }), invalid);
  assert.equal((await readEvents(workspacePaths(f.root).events)).filter(event => event.type === 'message').length, 1);

  const unbound = await f.workspace('unbound');
  const unboundRoot = await f.rpc<Receipt>('chat.send', { workspaceId: 'unbound', text: 'Root' });
  const post = (mentions: string[]) => f.post({ text: 'Update @秘书', mentions, handledMessageId: unboundRoot.messageId }, 'lead', 'unbound');
  for (const token of ['secretary', 'secretary:primary']) await assert.rejects(post([token]), invalid);
  const ordinary = await post([]);
  assert.ok((await readEvents(workspacePaths(unbound).events)).some(event => event.type === 'message' && event.id === ordinary.messageId));
  await f.post({ text: 'Body only @秘书 @副秘书', handledMessageId: root.messageId });
  for (const id of ['primary', 'deputy', 'outsider']) assert.deepEqual(await f.replies(id), []);
});

test('list_members exposes the IDs, names and roles of only the current group’s secretaries', async t => {
  const f = await fixture(t);
  await f.secretary('deputy', 'configure', { enabled: false });
  await f.workspace('unbound');
  const list = (workspaceId: string) => f.tool<{ secretaries: SecretaryRef[] }>('lead', 'list_members', {}, groupCaller(workspaceId));
  assert.deepEqual((await list('main')).secretaries, [
    { id: 'primary', name: '主秘书', mention: 'secretary:primary', primary: true, enabled: true },
    { id: 'deputy', name: '副秘书', mention: 'secretary:deputy', primary: false, enabled: false },
  ]);
  assert.deepEqual((await list('outside')).secretaries,
    [{ id: 'outsider', name: 'outsider', mention: 'secretary:outsider', primary: true, enabled: true }]);
  assert.deepEqual((await list('unbound')).secretaries, []);
});

test('a member and deputy with the same ID are addressed independently', async t => {
  const f = await fixture(t);
  const { group } = await f.rpc<{ group: typeof secretaryGroup }>('groups.get', { workspaceId: 'main' });
  await f.rpc('groups.update', { workspaceId: 'main', group: {
    ...group, members: [...group.members, { ...group.members[0], id: 'deputy', name: 'Deputy member' }],
  } });
  const root = await f.rootMessage();
  const post = (mention: string) => f.post({ text: 'Update', handledMessageId: root.messageId, mentions: [mention] });

  const member = await f.eventsFor((await post('deputy')).messageId);
  assert.deepEqual(member.message.mentions, ['deputy']);
  assert.equal(member.message.xSecretaryMentions, undefined);
  assert.deepEqual(member.deliveries.map(event => event.to), ['deputy']);
  assert.deepEqual(await f.replies('deputy'), []);

  const secretary = await f.eventsFor((await post('secretary:deputy')).messageId);
  assert.deepEqual(secretary.message.mentions, []);
  assert.deepEqual(secretary.message.xSecretaryMentions, ['deputy']);
  assert.deepEqual(secretary.deliveries, []);
  assert.deepEqual((await f.replies('deputy')).map(entry => entry.groupReply?.messageId), [secretary.message.id]);
});

test('1B-T4 secretary CC stays silent and is consumed once on wake or group-context read', async t => {
  const f = await fixture(t), note = await deliverPrimaryKickoff(f);
  const { session } = await f.state('primary');
  const cursorFile = join(f.dir, 'items', 'primary', 'cc-cursors.json');
  const sent = () => f.called('harness.send').filter(row => row.sessionId === session.sessionId).map(row => String(row.text));
  const handled = { handledMessageId: note.messageId }, memberCursors = await readCursors(f.root);
  const copy = await f.post({ ...handled, text: 'First silent copy', cc: ['secretary', 'secretary:primary'] });
  assert.deepEqual((await f.eventsFor(copy.messageId)).message.xSecretaryCc, ['primary']);
  assert.deepEqual(await f.replies('primary'), []);
  assert.deepEqual(sent(), []);
  assert.deepEqual(await readCursors(f.root), memberCursors);
  await assert.rejects(stat(cursorFile), { code: 'ENOENT' });

  const wake = await f.post({ ...handled, text: 'First wake', mentions: ['secretary'], cc: ['secretary:primary', 'secretary:deputy'] });
  const wakeRow = (await f.eventsFor(wake.messageId)).message;
  assert.deepEqual([wakeRow.xSecretaryMentions, wakeRow.xSecretaryCc], [['primary'], ['deputy']]);
  await until(() => sent().some(text => text.includes('First wake')));
  assert.match(sent().at(-1)!, /本组未读抄送[\s\S]*First silent copy/);
  assert.equal((await stat(cursorFile)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(cursorFile, 'utf8')), { main: wake.seq });
  assert.deepEqual(await f.replies('deputy'), []);
  await until(async () => !(await f.state('primary')).session.busy);
  await f.reload();
  await f.start('primary');
  await f.post({ ...handled, text: 'Second wake', mentions: ['secretary'] });
  await until(() => f.called('harness.send').some(row => String(row.text).includes('Second wake')));
  const secondWake = f.called('harness.send').find(row => String(row.text).includes('Second wake'));
  assert.doesNotMatch(String(secondWake?.text), /First silent copy/);

  const workspaceId = 'side';
  await f.workspace(workspaceId, { secretaryId: 'primary' });
  const root = await f.rpc<Receipt>('chat.send', { workspaceId, text: 'Side kickoff' });
  const rows: Receipt[] = [];
  for (let i = 0; i < 22; i++) rows.push(await f.post({
    handledMessageId: root.messageId, cc: ['secretary'], text: `Copy ${i} ` + '审'.repeat(240),
  }, 'lead', workspaceId));
  const recordId = (await f.state('primary')).session.recordId!;
  const read = (workspaceId: string) => f.tool<{ unreadCc: { messageId: string; text: string }[] }>(
    recordId, 'read_group_context', { workspaceId });
  assert.deepEqual((await read('main')).unreadCc, []);
  const { unreadCc } = await read(workspaceId);
  assert.deepEqual(unreadCc.map(row => row.messageId), rows.slice(-20).map(row => row.messageId));
  assert.equal(Array.from(unreadCc.at(-1)!.text).length, 240);
  assert.deepEqual((await read(workspaceId)).unreadCc, []);
  assert.deepEqual(JSON.parse(await readFile(cursorFile, 'utf8')), { main: wake.seq, side: rows.at(-1)!.seq });
});

test('1B-T4 periodic patrol consumes unread copies once and stays quiet without them', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t), note = await deliverPrimaryKickoff(f);
  const configure = t.mock.method(Secretary.prototype, 'configure');
  await f.secretary('primary', 'configure', { patrolIntervalMinutes: 1 });
  const service = configure.mock.calls[0].this as Secretary;
  const { session } = await f.state('primary');
  const sent = () => f.called('harness.send').filter(row => row.sessionId === session.sessionId).map(row => String(row.text));
  const scan = () => service.runPatrolCheck('primary');
  const copy = (text: string) => f.post({ text, handledMessageId: note.messageId, cc: ['secretary'] });
  const cursorFile = join(f.dir, 'items', 'primary', 'cc-cursors.json');
  assert.equal(await scan(), false);
  const beforePatrol = await copy('Copy before patrol');
  assert.deepEqual(sent(), []);
  await assert.rejects(stat(cursorFile), { code: 'ENOENT' });
  assert.equal(await scan(), true);
  await until(async () => sent().length === 1 && !(await f.state('primary')).session.busy);
  assert.match(sent()[0], /\[巡检 mode=auto-routine\][\s\S]*（Project）[\s\S]*本组未读抄送[\s\S]*Copy before patrol/);
  assert.deepEqual(JSON.parse(await readFile(cursorFile, 'utf8')), { main: beforePatrol.seq });
  assert.equal(await scan(), false);
  assert.equal(sent().length, 1);

  await f.rpc('progress.set', { workspaceId: 'main', progress: { title: 'Project', status: 'blocked', summary: 'Independent issue' } });
  assert.equal(await scan(), true);
  await until(async () => sent().length === 2 && !(await f.state('primary')).session.busy);
  now += 30 * 60_000;
  const duringCooldown = await copy('Copy during cooldown');
  assert.equal(sent().length, 2);
  assert.equal(await scan(), true);
  await until(async () => sent().length === 3 && !(await f.state('primary')).session.busy);
  assert.match(sent()[2], /Independent issue[\s\S]*Copy during cooldown/);
  assert.deepEqual(JSON.parse(await readFile(cursorFile, 'utf8')), { main: duringCooldown.seq });
  assert.equal(await scan(), false);
  now += 30 * 60_000;
  assert.equal(await scan(), true);
  await until(async () => sent().length === 4 && !(await f.state('primary')).session.busy);
  assert.doesNotMatch(sent()[3], /Copy during cooldown/);

  const beforeEscalation = await copy('Copy before escalation');
  assert.equal(sent().length, 4);
  t.mock.method(IdleWatcher.prototype, 'isActiveSecretaryEscalation', async () => true);
  const escalation = await service.prepareEscalation({
    workspaceId: 'main', groupName: 'Project', escalatedId: 'idle-cycle', idleSinceMs: 0, escalateMinutes: 5, secretaryId: 'primary',
  });
  assert.ok(escalation.accepted);
  escalation.start();
  await until(async () => sent().length === 5 && !(await f.state('primary')).session.busy);
  assert.match(sent()[4], /超时空闲提醒元信息[\s\S]*Copy before escalation/);
  assert.doesNotMatch(sent()[4], /Copy before patrol|Copy during cooldown/);
  assert.deepEqual(JSON.parse(await readFile(cursorFile, 'utf8')), { main: beforeEscalation.seq });
});

test('parts-only copies retain their text and a broken CC cursor cannot swallow a wake', async t => {
  const f = await fixture(t), note = await deliverPrimaryKickoff(f);
  const handled = { handledMessageId: note.messageId };
  await f.post({ ...handled, cc: ['secretary'], parts: [{ to: ['helper'], text: 'Forwarded work details' }] });
  const wake = async (text: string) => {
    await f.post({ ...handled, mentions: ['secretary'], text });
    await until(() => f.called('harness.send').some(row => String(row.text).includes(text)));
    return String(f.called('harness.send').find(row => String(row.text).includes(text))?.text);
  };
  assert.match(await wake('Wake with one copy'), /本组未读抄送[\s\S]*Forwarded work details/);
  await f.post({ ...handled, cc: ['secretary'], text: 'Unread copy' });
  const cursor = join(f.dir, 'items', 'primary', 'cc-cursors.json');
  await writeFile(cursor, '{');
  assert.doesNotMatch(await wake('Wake with broken cursor'), /Unread copy/);
  const recordId = (await f.state('primary')).session.recordId!;
  const context = await f.tool<{ unreadCc: unknown[] }>(recordId, 'read_group_context', { workspaceId: 'main' });
  assert.deepEqual(context.unreadCc, []);
  assert.equal(await readFile(cursor, 'utf8'), '{');
});

test('1B-T5 member-directed work does not implicitly echo to the secretary', async t => {
  const f = await fixture(t), root = await f.rootMessage();
  const member = await f.post({ text: 'Prior member message', handledMessageId: root.messageId }, 'helper');
  const note = await deliverPrimaryKickoff(f), handled = { handledMessageId: note.messageId };
  const directed = [
    await f.post({ text: 'Forward to helper', mentions: ['helper'] }),
    await f.post({ ...handled, parts: [{ to: ['helper'], text: 'Work for helper' }] }),
    await f.post({ ...handled, text: 'Answer the other member', replyTo: member.messageId }),
    await f.post({ ...handled, text: 'Pass to the lead', mentions: ['lead'] }, 'helper'),
  ];
  for (const { messageId } of directed) {
    assert.equal((await f.eventsFor(messageId)).message.handledMessageId, note.messageId);
  }
  assert.deepEqual(await f.replies('primary'), []);
  const reply = await f.post({ ...handled, text: 'Answer the secretary', replyTo: note.messageId, mentions: ['helper'] });
  const plain = await f.post({ ...handled, text: 'Plain response to the handled secretary message' });
  assert.deepEqual((await f.replies('primary')).map(row => row.groupReply?.messageId), [reply.messageId, plain.messageId]);
});
