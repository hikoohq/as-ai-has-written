import { strict as assert } from 'node:assert';
import { readFile, realpath, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChatImageAttachment, HarnessImageAttachment } from '@hikoo-core/ai-law-contracts';
import { readEvents, workspacePaths, type Document } from '@hikoo-core/ai-scroll-spec';
import { messageQuotesSchema, type MessageQuote } from './quotes.js';
import type { RelayThreadDetailResponse, RelayThreadMeta } from './relay-types.js';
import { route, type Message } from './rules.js';
import { group, groupFixture, pngUpload, secretaryFixture, stamp, until } from '../testing/groups.js';

const note = '核对批注编号';
const quote = { messageId: 'original', seq: 2, author: '林舟', excerpt: '第一行\n第二行', note: ' ' + note + ' ', prefix: '前', suffix: '后' };
const block = '[引用与批注]\n1. 来自 林舟(#2)：\n> 第一行\n> 第二行\n   批注：' + note;
const blank = { text: ' ', quotes: [{ ...quote, note: ' \n ' }] };
const invalid = { code: 'INVALID_ARGUMENT' };
const once = (text: string, fragment = note) => assert.equal(text.split(fragment).length, 2);
const savedQuote = ({ text, xQuoteOnly, quotes }: { text: string; xQuoteOnly?: true; quotes?: MessageQuote[] }) =>
  assert.deepEqual([text, xQuoteOnly, quotes], [note, true, [{ ...quote, note }]]);

test('quote limits and blank annotations preserve the selected excerpt', () => {
  const [parsed] = messageQuotesSchema.parse([{ ...quote, note: ' ', excerpt: '  附近的文字  ' }]);
  assert.deepEqual([parsed.note, parsed.excerpt], [undefined, '  附近的文字  ']);
  for (const input of [[], Array(21).fill(quote), [{ ...quote, excerpt: ' ' }], [{ ...quote, seq: 0 }]])
    assert.equal(messageQuotesSchema.safeParse(input).success, false);
});

test('quoted group routes resolve authors from events and prefer manual targets', () => {
  const roster = { ...group, members: [
    ...group.members.map(member => ({ ...member, disabled: member.id === 'reader' })),
    ...['helper', 'secretary', 'system', 'user'].map(id => ({ ...group.members[0], id })),
  ] };
  const events: Message[] = roster.members.map(({ id }, index) => ({
    id, from: id, type: 'message', seq: index + 1, ts: stamp, text: 'Source', mentions: [], rootUserMessageId: 'root',
    ...(id === 'secretary' && { xSecretary: { id: 'writer', name: '秘书' } }),
  }));
  const recipients = (message: Partial<Message>) => route(events, roster, {
    id: 'new', from: 'user', type: 'message', seq: 9, ts: stamp, text: 'Reply', mentions: [], rootUserMessageId: 'new', ...message,
  }).deliveries.map(delivery => delivery.to);
  const refs = (...ids: string[]) => ids.map(messageId => ({ messageId, author: 'helper', excerpt: 'Source' }));
  const quotes = refs('worker', 'worker', 'helper');
  for (const message of [
    { quotes, replyTo: 'helper', mentions: ['lead'] }, { quotes, parts: [{ to: ['lead'], text: 'Action' }] },
    { from: 'worker', quotes: refs('worker', 'reader', 'secretary', 'system', 'user', 'missing') },
  ]) assert.deepEqual(recipients(message), ['lead']);
  assert.deepEqual(recipients({ replyTo: 'worker', mentions: ['lead'] }), ['lead', 'worker']);
  assert.deepEqual(recipients({ quotes, replyTo: 'lead' }), ['worker', 'helper']);
});

test('group sends and batches quote-only prompts once, with parts still allowed', async t => {
  const f = await groupFixture(t), mentions = ['reader'];
  await assert.rejects(f.send(blank), invalid);
  const annotation = await f.send({ quotes: [quote], mentions }), disk = await readEvents(workspacePaths(f.root).events);
  const event = disk.find((event): event is Message => event.type === 'message' && event.id === annotation.messageId); assert.ok(event);
  savedQuote(event);
  const deliver = async (id: string) => {
    f.states.set('reader', 'idle');
    f.delivery.kick(f.workspaceId, 'reader');
    const prompt = await f.deliveredPrompt(id, 'reader');
    f.states.delete('reader');
    return prompt;
  };
  const single = await deliver(annotation.messageId); assert.ok(single.includes(block)); once(single);
  await f.send({ quotes: [quote], mentions });
  const last = await f.send({ ...blank, parts: [{ to: mentions, text: '分段正文' }] }), batch = await deliver(last.messageId);
  assert.match(batch, /共 2 条群消息/); assert.ok(batch.includes(block.replace('\n   批注：' + note, '') + '\n\n分段正文'));
  assert.ok(batch.includes(block)); once(batch);
});

test('secretary and relay persist annotations and keep a single quote block through handoffs', async t => {
  const f = await secretaryFixture(t, { writer: {} }); await assert.rejects(f.secretary('writer', 'chat.send', blank), invalid);
  await f.secretary('writer', 'chat.send', { quotes: [quote] }); await until(() => f.called('harness.send').length === 1);
  assert.equal(f.called('harness.send')[0].text, block); savedQuote((await f.state('writer')).chat.find(event => event.role === 'user')!);

  const identityRef = { identity: 'worker' }, workspaceId = 'relay-ws';
  await f.workspace(workspaceId, { grouped: false });
  const thread = await f.rpc<RelayThreadMeta>('relay.create', { workspaceId, identityRef }), key = { workspaceId, threadId: thread.id };
  const get = () => f.rpc<RelayThreadDetailResponse>('relay.get', key);
  const turn = async (input: Document) => {
    await f.rpc('relay.send', { ...key, ...input }); await until(async () => (await get()).meta.status === 'idle');
    const events = (await get()).events, last = events.at(-1); assert.ok(last?.type === 'assistant');
    return { mode: last.syncMode, prompt: String(f.called('harness.send').at(-1)?.text), events };
  };
  await assert.rejects(f.rpc('relay.send', { ...key, ...blank }), invalid);
  const first = await turn({ quotes: [quote] }); savedQuote(first.events.find(event => event.type === 'user')!);
  assert.ok(first.prompt.endsWith(block)); once(first.prompt);
  const secondNote = '回传接力确认', full = await turn({ identityRef: { harness: 'test-cli' }, quotes: [{ ...quote, note: secondNote }] });
  assert.equal(full.mode, 'full'); assert.ok(full.prompt.includes(block));
  for (const fragment of [note, secondNote]) once(full.prompt, fragment);
  const delta = await turn({ identityRef, text: '接着执行' }); assert.equal(delta.mode, 'delta');
  assert.ok(delta.prompt.includes(block.replace(note, secondNote)) && delta.prompt.endsWith('接着执行')); once(delta.prompt, secondNote);
});

test('images stay in their scope, reach the Harness without persisted paths and enforce the limit', async t => {
  const f = await secretaryFixture(t, { writer: {} });
  const group = { scope: 'group', workspaceId: 'main' }, secretary = { scope: 'secretary', secretaryId: 'writer' };
  const upload = (target: typeof group | typeof secretary) => f.rpc<ChatImageAttachment>('attachments.upload', { ...target, ...pngUpload });
  const image = await upload(group), path = join(f.root, '.hikoo', 'attachments', image.id);
  const read = () => f.rpc('attachments.read', { ...group, id: image.id });
  assert.deepEqual(await read(), { id: image.id, bytes: image.bytes, ...pngUpload });
  await assert.rejects(f.rpc('attachments.upload', { ...group, ...pngUpload, mimeType: 'image/jpeg' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.secretary('writer', 'chat.send', { attachments: [image] }), { code: 'FORBIDDEN' });
  await f.rpc('chat.send', { workspaceId: group.workspaceId, attachments: [{ ...image, bytes: 1 }] });
  await until(() => f.called('harness.send').length === 1);
  const privateImage = await upload(secretary), privatePath = join(f.dir, 'items', 'writer', 'attachments', privateImage.id);
  await f.secretary('writer', 'chat.send', { attachments: [privateImage] });
  await until(() => f.called('harness.send').length === 2);
  const records = await Promise.all([join(f.root, '.hikoo', 'messages', 'events.jsonl'), join(f.dir, 'items', 'writer', 'chat.jsonl')]
    .map(async file => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(row => row.xAttachmentOnly)));
  assert.deepEqual(records.map(row => [row.text, row.attachments]), [image, privateImage].map(({ id, mimeType, bytes }) => ['[图片 ×1]', [{ id, mimeType, bytes }]]));
  const paths = await Promise.all([path, privatePath].map(file => realpath(file)));
  assert.deepEqual(f.called('harness.send').flatMap(({ text, attachments }) =>
    (attachments as HarnessImageAttachment[])?.map(image => String(text).includes(image.path) && image.path)), paths);
  await unlink(path);
  await assert.rejects(read(), { code: 'NOT_FOUND' });
  await symlink(privatePath, path);
  await assert.rejects(read(), { code: 'FORBIDDEN' });
  const send = (count: number) => f.secretary('writer', 'chat.send', { attachments: Array(count).fill(privateImage) });
  await assert.rejects(send(11), { code: 'INVALID_ARGUMENT', details: { chatImageLimit: 10 } });
  await send(10);
  await until(() => f.called('harness.send').length === 3);
  assert.equal((f.called('harness.send')[2].attachments as HarnessImageAttachment[]).length, 10);
});
