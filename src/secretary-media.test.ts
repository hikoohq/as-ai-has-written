import { strict as assert } from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChannelAttachment } from '@hikoo-core/ai-law-contracts';
import type { Document } from '@hikoo-core/ai-scroll-spec';
import { deferred, logger, pngUpload, secretaryFixture, until } from '../testing/groups.js';
import { Members } from './members.js';
import type { Secretary } from './secretary.js';
import { SecretaryItemStore, SecretaryStore } from './secretary-store.js';

const png = Buffer.from(pngUpload.dataBase64, 'base64');
const pluginId = 'test-channel';
const target = { kind: 'secretary', secretaryId: 'writer' };
const caller = { callerKind: 'plugin' as const, callerId: pluginId };

const status = {
  displayName: 'Test channel', nodeId: 'local', pluginId,
  accounts: [{ accountId: 'default', enabled: true, state: 'connected', secretaryId: 'writer', bindings: [{ externalChatId: 'peer', target }] }],
};

test('media-only channel input persists scoped metadata and reaches the Harness', async t => {
  const f = await secretaryFixture(t, { writer: {} }, { id: pluginId, call: () => status });
  const send = (id: string, attachments: unknown[]) => f.rpc('channelBridge.inbound', {
    text: '', externalChatId: 'peer', externalMessageId: id, attachments, target,
  }, caller);
  const item = (kind: ChannelAttachment['kind'], mimeType: string, data: Buffer, filename?: string) =>
    ({ kind, mimeType, filename, dataBase64: data.toString('base64') });
  const big = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]);
  await send('media', [
    item('image', 'image/png', png, 'small.png'), item('image', 'image/png', big, 'large.png'),
    item('image', 'image/svg+xml', Buffer.from('<svg/>'), 'drawing.svg'),
    { kind: 'audio', mimeType: 'audio/ogg', transcript: 'Here are my files', durationSec: 2 },
  ]);
  await until(() => f.called('harness.send').length === 1);
  const row = (await f.state('writer')).chat.find(row => row.role === 'user')!;
  assert.deepEqual([row.xAttachmentOnly, row.text, row.attachments?.length], [true, '[附件 ×4]', 1]);
  assert.deepEqual(row.mediaAttachments?.map(({ kind, bytes, path }) => [kind, bytes, Boolean(path)]), [
    ['image', big.length, true], ['file', 6, true], ['audio', 0, false],
  ]);
  assert.ok((await readFile(row.mediaAttachments![0].path!)).equals(big));
  const page = await f.secretary<Awaited<ReturnType<Secretary['getPage']>>>('writer', 'get', { beforeSeq: row.seq + 1, limit: 1 });
  assert.deepEqual(page.chat[0]?.mediaAttachments, row.mediaAttachments);
  const call = f.called('harness.send')[0];
  assert.equal((call.attachments as unknown[]).length, 2);
  assert.match(String(call.text), /\[语音转文字\] Here are my files/);
  assert.match(String(call.text), /drawing\.svg/);

  await send('bad', [
    { kind: 'file', mimeType: 'text/plain', localPath: row.mediaAttachments![1].path },
    { kind: 'image', mimeType: 'image/png', filename: 'broken.png', dataBase64: 'AAAA' },
    { kind: 'file', mimeType: 'text/plain', filename: 'large.txt', bytes: 11 * 1024 ** 2, dataBase64: 'AAAA' },
  ]);
  const rows = await f.state('writer');
  assert.match(rows.chat.at(-1)!.text, /缺少文件内容[\s\S]*broken\.png[\s\S]*超过 10 MiB/);
  const raw = await readFile(join(f.dir, 'items', 'writer', 'chat.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /"path":|"dataBase64":/);
});

test('send_attachment releases the store queue, shares turn deduplication, and records channel warnings as system chat', { timeout: 8_000 }, async t => {
  const entered = deferred(), sendResult = deferred(), harness = deferred<Document>(), harnessEntered = deferred();
  t.after(() => { sendResult.resolve(); harness.resolve({ accepted: true, complete: true }); });
  const outbound: Document[] = [];
  const f = await secretaryFixture(t, { writer: {} }, {
    id: pluginId, async call(method, params) {
      if (method !== 'channel.deliver') return status;
      outbound.push(params);
      if (outbound.length === 1) {
        entered.resolve();
        await sendResult.promise;
        return { delivered: true, externalMessageIds: ['notice'], warnings: ['只有客户端可查看', '只有客户端可查看'] };
      }
      return { delivered: true, externalMessageIds: ['confirmed'] };
    },
  });
  const call = Members.prototype.call;
  let reply = harness.promise;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    harnessEntered.resolve();
    return reply;
  });
  const { session: active } = await f.start('writer');
  const first = join(f.root, 'first.png'), second = join(f.root, 'second.png');
  await Promise.all([writeFile(first, png), writeFile(second, Buffer.concat([png, Buffer.from([1])]))]);
  const inbound = await f.rpc<{ messageId: string }>('channelBridge.inbound', {
    text: 'Please send images', externalChatId: 'peer', externalMessageId: 'ask', target,
  }, caller);
  await harnessEntered.promise;
  const operation = f.tool<{ sent: boolean; warnings: string[]; deliveredChannels: string[] }>(active.recordId!, 'send_attachment', { path: first });
  await entered.promise;
  const chat = (await f.state('writer')).chat;
  assert.equal(chat.at(-1)?.replyToMessageId, inbound.messageId);
  assert.equal(chat.at(-1)?.xAttachmentOnly, true);
  assert.equal(outbound[0].replyToExternalId, 'ask');
  sendResult.resolve();
  const receipt = await operation;
  assert.deepEqual([receipt.sent, receipt.deliveredChannels, receipt.warnings], [true, ['Test channel'], ['Test channel · 只有客户端可查看']]);
  const warning = (await f.state('writer')).chat.at(-1);
  assert.deepEqual([warning?.role, warning?.kind, warning?.text], ['system', undefined, 'Test channel · 只有客户端可查看']);

  harness.resolve({ accepted: true, complete: true, text: '![same](' + first + ') ![new](' + second + ')' });
  await until(() => outbound.length === 2);
  assert.deepEqual((outbound[1].attachments as ChannelAttachment[]).map(item => item.filename), ['second.png']);
  const item = new SecretaryItemStore(new SecretaryStore(join(f.dir, '..')), 'writer', logger);
  const context = await item.withConversation({ afterSeq: 0, throughSeq: Infinity }, async rows => {
    const texts: string[] = [];
    for await (const row of rows) texts.push(row.text);
    return texts;
  });
  assert.ok(!context?.some(text => text.includes('只有客户端可查看')));

  reply = Promise.resolve({ accepted: true, complete: true, text: '![again](' + first + ')' });
  await f.secretary('writer', 'chat.send', { text: 'Please send it again' });
  await until(() => outbound.length === 3);
  assert.equal((outbound[2].attachments as ChannelAttachment[])[0].filename, 'first.png');
});

test('Markdown reply images stay text when the secretary cannot send local attachments', async t => {
  const outbound: Document[] = [];
  const f = await secretaryFixture(t, { writer: {} }, {
    id: pluginId, call(method, params) {
      if (method !== 'channel.deliver') return status;
      outbound.push(params);
      return { delivered: true, externalMessageIds: ['reply'] };
    },
  });
  await f.secretary('writer', 'configure', { permissions: { selfAndPreferences: false } });
  const path = join(f.root, 'private.png');
  await writeFile(path, png);
  const text = 'Here is the preview ![image](' + path + ')';
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    return Promise.resolve({ accepted: true, complete: true, text });
  });
  await f.secretary('writer', 'chat.send', { text: 'Show preview' });
  await until(() => outbound.length === 1);
  const reply = (await f.state('writer')).chat.find(row => row.role === 'secretary');
  assert.ok(reply);
  assert.equal(reply.text, text);
  assert.equal(reply.attachments, undefined);
  assert.equal(reply.mediaAttachments, undefined);
  assert.equal(outbound[0].text, text);
  assert.equal(outbound[0].attachments, undefined);
});
