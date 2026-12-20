import { strict as assert } from 'node:assert';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { workspacePaths } from '@hikoo-core/ai-scroll-spec';
import { readProgress, type ProgressDocument } from './progress.js';

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'written-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('reports an unavailable workspace with a stable progress error', async t => {
  const root = await workspace(t);
  assert.deepEqual(await readProgress(join(root, 'missing')), {
    progress: null,
    error: '工作区目录不可用，请检查目录是否仍可访问。',
  });
});

test('reads progress at the size limit and reports an oversized file', async t => {
  const root = await workspace(t), { hikoo } = workspacePaths(root);
  const file = join(hikoo, 'progress.json');
  const progress: ProgressDocument = {
    specVersion: '1', title: 'Review', status: 'in_progress', steps: [],
    updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'lead',
  };
  await mkdir(hikoo);
  await writeFile(file, JSON.stringify(progress).padEnd(256 * 1024));
  assert.deepEqual(await readProgress(root), { progress });

  await appendFile(file, ' ');
  assert.deepEqual(await readProgress(root), {
    progress: null,
    error: '进展文件超过 256 KiB 上限，请缩减文件内容。',
  });
});
