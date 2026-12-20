import { strict as assert } from 'node:assert';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LOCAL_FILE_BINARY_SAMPLE_BYTES, LOCAL_FILE_IMAGE_LIMIT, LOCAL_FILE_READ_LIMIT, readLocalFile } from './local-file.js';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function tempDirectory(t: TestContext) {
  const dir = await mkdtemp(join(realpathSync(tmpdir()), 'written-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('reads UTF-8 Markdown and text through a directory symlink and reports the canonical path', async t => {
  const dir = await tempDirectory(t);
  const target = join(dir, 'files'), alias = join(dir, 'alias');
  await mkdir(target);
  await symlink(target, alias, 'junction');
  const content = '# 示例\n路径含 # 字符';
  for (const [name, isMarkdown] of [['示例#.MDX', true], ['notes.txt', false]] as const) {
    const path = join(target, name);
    await writeFile(path, content);
    assert.deepEqual(await readLocalFile(`${alias}${sep}.${sep}${name}`), {
      path: realpathSync(path), name, content, isMarkdown,
      size: Buffer.byteLength(content), truncated: false, binary: false,
    });
  }
});

test('a NUL in the sample takes precedence over the text size limit', async t => {
  const path = join(await tempDirectory(t), 'binary.md');
  const bytes = Buffer.alloc(LOCAL_FILE_READ_LIMIT + 1, 0x61);
  bytes[LOCAL_FILE_BINARY_SAMPLE_BYTES - 1] = 0;
  await writeFile(path, bytes);
  assert.deepEqual(await readLocalFile(path), {
    path: await realpath(path), name: 'binary.md', content: '', isMarkdown: false,
    size: bytes.length, truncated: false, binary: true,
  });
});

test('caps the text preview without splitting a UTF-8 character', async t => {
  const path = join(await tempDirectory(t), 'large.txt');
  const prefix = 'a'.repeat(LOCAL_FILE_READ_LIMIT - 3);
  const content = `${prefix}📝tail`;
  await writeFile(path, content);
  const result = await readLocalFile(path);
  assert.equal(result.truncated, true);
  assert.equal(result.size, Buffer.byteLength(content));
  assert.equal(result.content, prefix);
});

test('rejects missing files and directories with structured errors', async t => {
  const dir = await tempDirectory(t);
  await assert.rejects(readLocalFile(join(dir, 'missing.md')), { code: 'NOT_FOUND' });
  await assert.rejects(readLocalFile(dir), { code: 'FAILED_PRECONDITION' });
});

test('returns a PNG data URL when the extension and header agree', async t => {
  const path = join(await tempDirectory(t), 'preview.PNG');
  const bytes = Buffer.from(PNG_BASE64, 'base64');
  await writeFile(path, bytes);
  assert.deepEqual(await readLocalFile(path), {
    path: await realpath(path), name: 'preview.PNG', content: '', isMarkdown: false,
    size: bytes.length, truncated: false, binary: false, imageDataUrl: `data:image/png;base64,${PNG_BASE64}`,
  });
});

test('falls back to the binary result when image extension and header disagree', async t => {
  const path = join(await tempDirectory(t), 'mislabeled.gif');
  await writeFile(path, Buffer.from(PNG_BASE64, 'base64'));
  const result = await readLocalFile(path);
  assert.equal(result.binary, true);
  assert.equal(result.content, '');
  assert.equal(result.imageDataUrl, undefined);
});

test('flags oversized images without returning their data', async t => {
  const path = join(await tempDirectory(t), 'large.png');
  const size = LOCAL_FILE_IMAGE_LIMIT + 1;
  await writeFile(path, Buffer.from(PNG_BASE64, 'base64'));
  await truncate(path, size);
  assert.deepEqual(await readLocalFile(path), {
    path: await realpath(path), name: 'large.png', content: '', isMarkdown: false,
    size, truncated: false, binary: false, imageTooLarge: true,
  });
});

test('returns SVG as plain text', async t => {
  const path = join(await tempDirectory(t), 'example.svg');
  const content = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  await writeFile(path, content);
  const result = await readLocalFile(path);
  assert.equal(result.content, content);
  assert.equal(result.isMarkdown, false);
  assert.equal(result.binary, false);
  assert.equal(result.imageDataUrl, undefined);
});
