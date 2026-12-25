import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { ChannelAttachment } from '@hikoo-core/ai-law-contracts';
import { workspacePaths, type Document } from '@hikoo-core/ai-scroll-spec';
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
  await f.bind('writer', 'main');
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
  assert.deepEqual([warning?.role, warning?.kind, warning?.text], ['system', 'channel-delivery-warning', 'Test channel · 只有客户端可查看']);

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

test('a chief cannot send unbound project files via the tool or a Markdown reply', async t => {
  const outbound: Document[] = [];
  const f = await secretaryFixture(t, { writer: {}, owner: {} }, {
    id: pluginId, call(method, params) {
      if (method !== 'channel.deliver') return status;
      outbound.push(params);
      return { delivered: true, externalMessageIds: ['reply'] };
    },
  });
  await f.secretary('writer', 'setChief');
  const co = await f.workspace('co', { secretaryId: 'owner' }), other = await f.workspace('other', { secretaryId: 'owner' });
  const primaryImage = join(f.root, 'primary.png'), coImage = join(co, 'co.png'), otherImage = join(other, 'other.png');
  for (const file of [primaryImage, coImage, otherImage]) await writeFile(file, png);
  const { session } = await f.secretary('writer', 'session.attach', { nativeSessionId: 'attached', cwd: dirname(f.root) });
  const send = (path: string) => f.tool<{ sent: boolean }>(session.recordId!, 'send_attachment', { path });
  await assert.rejects(send(primaryImage), { code: 'FORBIDDEN' });
  await assert.rejects(send(otherImage), { code: 'FORBIDDEN' });
  assert.equal(outbound.length, 0);

  await f.secretary('writer', 'setGroups', { workspaceIds: ['main'], coWorkspaceIds: ['co'] });
  const ownTmp = join(f.dir, 'items', 'writer', 'tmp'), ownImage = join(ownTmp, 'own.png');
  const info = await stat(ownTmp);
  assert.ok(info.isDirectory());
  if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o700);
  await writeFile(ownImage, png);
  for (const file of [primaryImage, coImage, ownImage]) assert.equal((await send(file)).sent, true);
  assert.equal(outbound.length, 3);

  const entered = deferred(), response = deferred<Document>(), call = Members.prototype.call;
  const text = '![primary](' + primaryImage + ') ![co](' + coImage + ') ![other](' + otherImage + ')';
  t.after(() => response.resolve({ accepted: true, complete: true }));
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    entered.resolve();
    return response.promise;
  });
  await f.secretary('writer', 'chat.send', { text: 'Show the previews' });
  await entered.promise;
  await f.secretary('writer', 'setGroups', { workspaceIds: [], coWorkspaceIds: ['co'] });
  response.resolve({ accepted: true, complete: true, text });
  await until(() => outbound.length === 4);
  const reply = (await f.state('writer')).chat.at(-1);
  assert.equal(reply?.text, text);
  assert.equal(reply?.attachments?.length, 1);
  assert.deepEqual((outbound[3].attachments as ChannelAttachment[]).map(item => item.filename), ['co.png']);
  await assert.rejects(send(primaryImage), { code: 'FORBIDDEN' });
});

test('secretary screenshots use workspace paths in tool sends and Markdown replies', async t => {
  const outbound: Document[] = [];
  const f = await secretaryFixture(t, { writer: {} }, {
    id: pluginId, call(method, params) {
      if (method !== 'channel.deliver') return status;
      outbound.push(params);
      return { delivered: true, externalMessageIds: ['reply'] };
    },
  });
  await f.bind('writer', 'main');
  const { session } = await f.secretary('writer', 'session.attach', { nativeSessionId: 'attached', cwd: tmpdir() });
  const ownWorkspace = join(f.dir, 'items', 'writer', 'workspace');
  const projectTmp = workspacePaths(f.root).tmp, memberTmp = join(projectTmp, 'lead');
  const shortLink = join(dirname(f.root), 'project-tmp');
  await mkdir(memberTmp, { recursive: true });
  await symlink(projectTmp, shortLink, 'dir');
  const sandboxTmp = await mkdtemp(join(tmpdir(), 'hikoo-sandbox-'));
  const publicImage = join(tmpdir(), 'written-outbound-' + randomUUID() + '.png');
  t.after(() => Promise.all([rm(sandboxTmp, { recursive: true, force: true }), rm(publicImage, { force: true })]));
  const allowed = [join(ownWorkspace, 'workspace.png'), join(shortLink, 'lead', 'project.png')];
  const denied = [join(sandboxTmp, 'isolated.png'), publicImage];
  const files = [...allowed, ...denied];
  const data = files.map((_, i) => Buffer.concat([png, Buffer.from([i])]));
  for (const [i, file] of files.entries()) await writeFile(file, data[i]);

  const send = (path: string) => f.tool<{ sent: boolean }>(session.recordId!, 'send_attachment', { path });
  for (const path of [...denied, tmpdir()]) await assert.rejects(send(path), { code: 'FORBIDDEN' });
  assert.equal(outbound.length, 0);
  for (const path of allowed) assert.equal((await send(path)).sent, true);

  const text = files.map(path => '![preview](<' + path + '>)').join('\n');
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    return Promise.resolve({ accepted: true, complete: true, text });
  });
  await f.secretary('writer', 'chat.send', { text: 'Show the screenshots' });
  await until(() => outbound.length === 3);
  const delivered = allowed.map((path, i) => [basename(path), data[i].toString('base64')]);
  assert.deepEqual(outbound.map(row => (row.attachments as ChannelAttachment[] | undefined)
    ?.map(({ filename, dataBase64 }) => [filename, dataBase64])), [[delivered[0]], [delivered[1]], delivered]);
  const reply = (await f.state('writer')).chat.at(-1);
  assert.equal(reply?.text, text);
  assert.deepEqual(reply?.attachments?.map(image => image.name), allowed.map(path => basename(path)));
  assert.equal(reply?.mediaAttachments, undefined);

  const { tools } = await f.tools(session.recordId!) as { tools: { name: string; description: string }[] };
  const description = tools.find(tool => tool.name === 'send_attachment')?.description ?? '';
  const prompt = String((f.called('sessions.open').at(-1)?.extra as Document).systemPrompt);
  assert.match(description, /workspace\/.*project workspace.*\/tmp.*\$TMPDIR/u);
  assert.match(prompt, /send_attachment.*Markdown.*workspace\/.*项目工作区.*\/tmp.*\$TMPDIR/u);
  await assert.rejects(stat(join(ownWorkspace, 'tmp')), { code: 'ENOENT' });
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
