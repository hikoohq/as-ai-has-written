import { strict as assert } from 'node:assert';
import { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os = require('node:os');
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { extractMarkdownLocalImages, uploadImage, validateOutboundLocalFile } from './attachments.js';

test('image upload distinguishes denied access from a full disk', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'written-img-'));
  const parent = join(root, 'group');
  const image = { mimeType: 'image/png' as const, dataBase64: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') };
  const originalOpen = fs.open;
  let cause = 'EACCES';
  const open = t.mock.method(fs, 'open', async (...args: Parameters<typeof originalOpen>) => {
    if (String(args[0]).endsWith('.tmp')) throw Object.assign(new Error('fixture storage failure'), { code: cause });
    return originalOpen(...args);
  });
  syncBuiltinESMExports();
  t.after(async () => { open.mock.restore(); syncBuiltinESMExports(); await fs.rm(root, { recursive: true, force: true }); });
  for (const [sysCode, code, detail, message] of [
    ['EACCES', 'FORBIDDEN', 'ATTACHMENT_PERMISSION_DENIED', /没有权限读写/],
    ['EPERM', 'FORBIDDEN', 'ATTACHMENT_PERMISSION_DENIED', /没有权限读写/],
    ['ENOSPC', 'FAILED_PRECONDITION', 'ATTACHMENT_DISK_FULL', /磁盘空间不足/],
  ] as const) {
    cause = sysCode;
    await assert.rejects(uploadImage({ root, parent }, image), { code, details: { code: detail }, message });
  }
});

test('outbound files use the configured workspace and deny sensitive real paths and escaping links', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'written-media-scope-'));
  const cwd = await fs.mkdtemp(join(process.cwd(), '.media-cwd-'));
  const outside = await fs.mkdtemp(join(process.cwd(), '.media-outside-'));
  t.after(() => Promise.all([root, cwd, outside].map(path => fs.rm(path, { recursive: true, force: true }))));
  const parent = join(root, 'writer');
  await fs.mkdir(parent);
  await fs.mkdir(join(root, 'vault'));
  const secret = join(root, 'vault', 'secret.txt'), file = join(cwd, 'draft.txt'), escaped = join(outside, 'escape.txt');
  await Promise.all([secret, file, escaped].map(path => fs.writeFile(path, 'fixture')));
  const link = join(cwd, 'link.txt');
  await fs.symlink(escaped, link);
  const scope = { root, parent, projects: [] };
  await assert.rejects(validateOutboundLocalFile(scope, file), { code: 'FORBIDDEN' });
  assert.equal((await validateOutboundLocalFile({ ...scope, cwd }, file)).content.toString(), 'fixture');
  await assert.rejects(validateOutboundLocalFile({ ...scope, cwd }, link), { code: 'FORBIDDEN' });
  await assert.rejects(validateOutboundLocalFile({ ...scope, cwd: root }, secret), { code: 'FORBIDDEN' });
  await assert.rejects(validateOutboundLocalFile({ ...scope, cwd }, file, { kind: 'image' }), { code: 'INVALID_ARGUMENT' });
});

test('Markdown media extraction leaves code examples, regular links and remote images alone', () => {
  assert.deepEqual(extractMarkdownLocalImages([
    '![example](</tmp/file name.png>)', '![uri](file:///tmp/A%20B.jpg)', '[plain](file:///tmp/do-not-send.png)',
    '![remote](https://cdn.example.com/file.png)', '`![code](/tmp/code.png)`', '~~~ts', '![code](/tmp/fence.png)', '~~~',
    '\\![escaped](/tmp/escaped.png)', '![invalid](file:///tmp/bad%ZZ.png)',
  ].join('\n')), ['/tmp/file name.png', '/tmp/A B.jpg']);
});

test('runtime and both private roots stay blocked when the workspace includes them', async t => {
  const home = await fs.mkdtemp(join(tmpdir(), 'written-private-media-'));
  const root = join(home, 'hikoo');
  const privateHome = join(home, 'custom-private');
  const platformPrivate = process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Hikoo', 'private')
    : process.platform === 'win32' ? join(home, 'Hikoo', 'private') : join(home, '.local', 'state', 'hikoo', 'private');
  const mockedHome = t.mock.method(os, 'homedir', () => home);
  syncBuiltinESMExports();
  const originalEnv = process.env;
  const env = { ...originalEnv, HIKOO_PRIVATE_HOME: privateHome, LOCALAPPDATA: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  process.env = env;
  t.after(async () => {
    process.env = originalEnv;
    mockedHome.mock.restore();
    syncBuiltinESMExports();
    await fs.rm(home, { recursive: true, force: true });
  });
  const files = [join(root, 'runtime', 'daemon.json'), join(platformPrivate, 'creds.json'), join(privateHome, 'creds.json')];
  for (const file of files) {
    await fs.mkdir(dirname(file), { recursive: true });
    await fs.writeFile(file, 'test fixture');
    await assert.rejects(validateOutboundLocalFile({ root, parent: join(root, 'secretary'), cwd: home, projects: [home, root] }, file),
      { code: 'FORBIDDEN' });
  }
});
