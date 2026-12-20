import { strict as assert } from 'node:assert';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { notFound } from '@hikoo-core/ai-law-contracts';
import { workspacePaths, writeResource } from '@hikoo-core/ai-scroll-spec';
import { runSafeGit } from '@hikoo-core/ai-tide-core';
import { capabilityStub, groupFixture } from '../testing/groups.js';

test('member worktrees select official Library across provider orders and use Git if it is absent', async t => {
  const f = await groupFixture(t), root = await realpath(f.root);
  const repo = { id: 'app', path: join(f.base, 'repo'), defaultBranch: 'main' };
  await mkdir(repo.path);
  await runSafeGit(repo.path, ['init', '-b', 'main']);
  await writeFile(join(repo.path, 'sample.txt'), 'from main\n');
  await runSafeGit(repo.path, ['add', 'sample.txt']);
  await runSafeGit(repo.path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial']);
  await writeFile(workspacePaths(root).workspace, JSON.stringify({ specVersion: '1', id: f.workspaceId, name: 'Fixture', repos: [repo] }));
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });

  const host = f.store.host, original = host.callCapability.bind(host), caller = f.caller('lead');
  const library = 'hikoo.library-of-ai', alternative = 'fixture.workspaces';
  let providers = [alternative], creationError: Error | undefined;
  const routed: string[] = [];
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (capability !== 'workspaces') return original(capability, method, params, pluginId ? { pluginId } : undefined);
    const selected = pluginId ?? providers[0];
    if (!providers.includes(selected)) throw notFound('Missing capability.', { capability, pluginId });
    assert.equal(selected, library);
    routed.push(method);
    if (method === 'worktrees.list') return [];
    if (creationError) throw creationError;
    if (method === 'branches.create') return { name: params.name };
    if (method === 'worktrees.create') return { path: join(root, 'worktrees', String(params.memberId), repo.id) };
    assert.fail(method);
  });
  const list = async () => await f.chat.tool('list_members', {}, caller) as {
    members: { id: string; worktrees: { repoId: string; branch: string; path: string; relativePath: string }[] }[];
  };
  const add = (id: string, branch: string) => f.chat.tool('add_member', {
    id, name: id, role: '', harness: 'test-cli', start: false, worktrees: [{ repoId: repo.id, branch }],
  }, caller);
  await list();
  await add('dev', 'task');
  const path = join(root, 'worktrees', 'dev', repo.id);
  assert.equal(await readFile(join(path, 'sample.txt'), 'utf8'), 'from main\n');
  assert.deepEqual((await list()).members.find(member => member.id === 'dev')?.worktrees,
    [{ repoId: repo.id, branch: 'task', path, relativePath: 'worktrees/dev/app' }]);

  for (const [id, order] of [['official-first', [library, alternative]], ['official-last', [alternative, library]]] as const) {
    providers = [...order];
    routed.length = 0;
    const result = await add(id, id) as { worktrees: { path: string }[] };
    assert.equal(result.worktrees[0].path, join(root, 'worktrees', id, repo.id));
    assert.deepEqual(routed, ['worktrees.list', 'branches.create', 'worktrees.create']);
  }
  creationError = notFound('Workspace repo missing.', { capability: 'workspaces', code: 'WORKSPACE_NOT_FOUND' });
  await assert.rejects(add('refused', 'refused-branch'), { code: 'NOT_FOUND', details: { code: 'WORKSPACE_NOT_FOUND', capability: 'workspaces' } });
  creationError = Object.assign(new Error('Could not write adapter state.'), { code: 'EACCES' });
  await assert.rejects(add('denied', 'denied-branch'), {
    code: 'INTERNAL', message: '仓库「app」的分支「denied-branch」未能准备工作树。', details: { sysCode: 'EACCES' },
  });
  assert.equal(await runSafeGit(repo.path, ['branch', '--list', 'official-first', 'official-last', 'refused-branch']), '');
});
