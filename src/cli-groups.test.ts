import { strict as assert } from 'node:assert';
import { mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failedPrecondition, invalidArgument, isVortexError, notFound } from '@hikoo-core/ai-law-contracts';
import { createWorkspace } from '@hikoo-core/ai-scroll-spec';
import { runSafeGit } from '@hikoo-core/ai-tide-core';
import { capabilityStub, deferred, fixtureContext, fixtureHost, fixturePlugin, groupFixture } from '../testing/groups.js';
import { createWorkspaceWorktree } from './worktree-fallback.js';

const sections = ['secretary', 'group', 'relay', 'cli', 'external'];
const quickGroup = {
  id: 'quick-terminals', name: 'Quick terminals',
  layout: { type: 'leaf', paneId: 'shell' }, panes: [{ id: 'shell', kind: 'shell', cwd: '/' }],
};

async function setup(t: TestContext) {
  const f = await groupFixture(t, null);
  const data = join(f.home, 'plugin-data');
  await mkdir(data, { recursive: true });
  const app = await fixturePlugin(t, fixtureContext(f.home, f.store.host, data));
  return { ...f, ...app, data };
}

test('a legacy list-prefs file retains its keys and gets a complete section order', async t => {
  const { data, rpc, reload } = await setup(t);
  const file = join(data, 'list-prefs.json');
  const legacy = { specVersion: '1', pinned: ['group:team', 'group:team'], archived: ['group:team', 'secretary:old'] };
  await writeFile(file, JSON.stringify(legacy));
  const read = async () => (await rpc<{ listPrefs: unknown }>('groups.list')).listPrefs;
  assert.deepEqual(await read(), { pinned: ['group:team'], archived: ['secretary:old'], sectionOrder: sections });

  await writeFile(file, JSON.stringify({ ...legacy, sectionOrder: ['cli', 'unknown', 'cli', 'relay'] }));
  assert.deepEqual(await read(), { pinned: ['group:team'], archived: ['secretary:old'], sectionOrder: ['cli', 'relay', 'secretary', 'group', 'external'] });
  const oldOrder = ['cli', 'relay', 'secretary', 'group'];
  await writeFile(file, JSON.stringify({ ...legacy, sectionOrder: oldOrder }));
  assert.deepEqual(await read(), { pinned: ['group:team'], archived: ['secretary:old'], sectionOrder: [...oldOrder, 'external'] });
  await assert.rejects(rpc('listPrefs.setSectionOrder', { sectionOrder: oldOrder }), { code: 'INVALID_ARGUMENT' });
  const reordered = ['relay', 'external', 'cli', 'group', 'secretary'];
  await rpc('listPrefs.setSectionOrder', { sectionOrder: reordered });
  await assert.rejects(rpc('listPrefs.setSectionOrder', { sectionOrder: ['cli', 'cli', 'group', 'secretary', 'external'] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(rpc('listPrefs.set', { key: 'external:invalid', pinned: true }), { code: 'INVALID_ARGUMENT' });
  await rpc('listPrefs.set', { key: 'cli:quick-terminals', pinned: true });
  await reload();
  assert.deepEqual(await read(), { pinned: ['group:team', 'cli:quick-terminals'], archived: ['secretary:old'], sectionOrder: reordered });
});

test('CLI groups save concurrently, reject invalid layouts, and delete their sidebar preference', async t => {
  const { data, rpc, reload } = await setup(t);
  const save = (group: Record<string, unknown>) => rpc('cliGroups.save', { group });
  const list = async () => (await rpc<{ cliGroups: { id: string; name: string; createdAt: string; updatedAt: string }[] }>('cliGroups.list')).cliGroups;
  await assert.rejects(rpc('cliGroups.save', { group: quickGroup }, { callerKind: 'ui', callerId: 'another.plugin' }), { code: 'FORBIDDEN' });
  await Promise.all([save(quickGroup), save({ ...quickGroup, id: 'second' })]);
  const before = await list();
  assert.deepEqual(before.map(({ id }) => id), ['quick-terminals', 'second']);

  const secondPane = { id: 'agent', kind: 'tui', cwd: '/', identityRef: { identity: 'dev' } };
  const split = { type: 'split', id: 'split', direction: 'horizontal', ratio: 0.5, first: quickGroup.layout,
    second: { type: 'leaf', paneId: 'agent' } };
  const panes = [...quickGroup.panes, secondPane];
  let deep: Record<string, unknown> = quickGroup.layout;
  for (let n = 0; n < 40; n++) deep = { ...split, first: deep };
  for (const invalid of [
    { ...quickGroup, panes: [] },
    { ...quickGroup, panes: Array.from({ length: 9 }, (_, i) => ({ ...quickGroup.panes[0], id: `pane-${i}` })) },
    { ...quickGroup, layout: { ...split, ratio: 0.1 }, panes },
    { ...quickGroup, layout: { ...split, second: quickGroup.layout }, panes },
    { ...quickGroup, layout: split, panes: [quickGroup.panes[0], quickGroup.panes[0]] },
    { ...quickGroup, layout: deep, panes },
    { ...quickGroup, layout: split, panes: [quickGroup.panes[0], { ...secondPane, identityRef: { identity: 'dev', harness: 'test-cli' } }] },
    { ...quickGroup, panes: [{ ...quickGroup.panes[0], identityRef: { harness: 'test-cli' } }] },
  ]) await assert.rejects(save(invalid), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(await list(), before);
  const file = join(data, 'cli-groups.json');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  await save({ ...quickGroup, name: 'Renamed', layout: split, panes, activePaneId: 'agent' });
  await reload();
  const after = await list();
  assert.equal(after[0].name, 'Renamed');
  assert.equal(after[0].createdAt, before[0].createdAt);
  assert.deepEqual((await rpc<{ cliGroups: unknown }>('groups.list')).cliGroups, after);

  await rpc('listPrefs.set', { key: 'cli:quick-terminals', archived: true });
  assert.deepEqual(await rpc('cliGroups.delete', { groupId: 'quick-terminals' }), { deleted: true, cliGroups: [after[1]] });
  const prefs = JSON.parse(await readFile(join(data, 'list-prefs.json'), 'utf8'));
  assert.deepEqual([prefs.pinned, prefs.archived], [[], []]);
  assert.deepEqual(await rpc('cliGroups.delete', { groupId: 'quick-terminals' }), { deleted: false, cliGroups: [after[1]] });
});

test('CLI group update skips a group deleted during an in-flight launch', async t => {
  const { data, rpc, reload } = await setup(t);
  const { group } = await rpc<{ group: typeof quickGroup }>('cliGroups.save', { group: quickGroup });
  const { group: remaining } = await rpc<{ group: typeof quickGroup }>('cliGroups.save', {
    group: { ...quickGroup, id: 'remaining' },
  });
  const launch = deferred();
  const saving = launch.promise.then(() => rpc('cliGroups.save', {
    group: { ...group, name: 'Late launch' }, requireExisting: true,
  }));
  await rpc('cliGroups.delete', { groupId: group.id });
  const file = join(data, 'cli-groups.json'), afterDelete = await readFile(file, 'utf8');
  launch.resolve();
  assert.deepEqual(await saving, { group: null, cliGroups: [remaining], skippedDeleted: true });
  assert.equal(await readFile(file, 'utf8'), afterDelete);
  await reload();
  assert.deepEqual(await rpc('cliGroups.list'), { cliGroups: [remaining] });

  await rpc('cliGroups.save', { group: quickGroup });
  const updated = await rpc<{ group: typeof quickGroup }>('cliGroups.save', {
    group: { ...quickGroup, name: 'Updated' }, requireExisting: true,
  });
  assert.equal(updated.group.name, 'Updated');
});

test('groups.list still shows the workbench when the CLI groups file cannot be read', async t => {
  const { data, rpc } = await setup(t);
  await writeFile(join(data, 'cli-groups.json'), 'invalid JSON');
  assert.deepEqual((await rpc<{ cliGroups: unknown }>('groups.list')).cliGroups, []);
  await assert.rejects(rpc('cliGroups.list'));
});

test('retrying a CLI group delete clears the sidebar preference after a storage failure', async t => {
  const { data, rpc } = await setup(t);
  await rpc('cliGroups.save', { group: quickGroup });
  await rpc('listPrefs.set', { key: 'cli:quick-terminals', pinned: true });
  const prefsFile = join(data, 'list-prefs.json'), original = await readFile(prefsFile, 'utf8');
  await writeFile(prefsFile, '{');
  await assert.rejects(rpc('cliGroups.delete', { groupId: quickGroup.id }));
  assert.deepEqual(await rpc('cliGroups.list'), { cliGroups: [] });
  await writeFile(prefsFile, original);
  assert.deepEqual(await rpc('cliGroups.delete', { groupId: quickGroup.id }), { deleted: false, cliGroups: [] });
  assert.deepEqual(JSON.parse(await readFile(prefsFile, 'utf8')).pinned, []);
});

async function gitFixture(base: string) {
  const repo = join(base, 'local Git project');
  const cwd = join(repo, 'nested directory');
  await mkdir(cwd, { recursive: true });
  await runSafeGit(repo, ['init', '-b', 'main']);
  await writeFile(join(cwd, 'file.txt'), 'workspace data');
  await runSafeGit(repo, ['add', '.']);
  await runSafeGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial']);
  return { repo: await realpath(repo), cwd };
}

test('F-04 reuses a local branch after Library reports GIT_BRANCH_EXISTS on a real Git repository', async t => {
  const { base, root: workspaceRoot, workspaceId } = await groupFixture(t, null);
  const root = await realpath(workspaceRoot), { repo } = await gitFixture(await realpath(base));
  const branch = 'feat/existing';
  await runSafeGit(repo, ['branch', branch]);
  const invalid = invalidArgument('Git 分支名无效。', { code: 'INVALID_BRANCH_NAME' });
  const host = fixtureHost((method, params, capability, pluginId) => {
    assert.deepEqual([capability, pluginId], ['workspaces', 'hikoo.library-of-ai']);
    if (method === 'branches.create') {
      if (params.name !== branch) throw invalid;
      throw failedPrecondition('Git 分支已存在，请换一个分支名后再试。', { code: 'GIT_BRANCH_EXISTS' });
    }
    assert.equal(method, 'worktrees.create');
    throw notFound('Worktree capability unavailable in this fixture.', { capability, pluginId });
  });
  const args = { workspaceId, root, repo: { id: 'app', path: repo }, memberId: 'lead', branch };
  const { path } = await createWorkspaceWorktree(host, args);
  assert.equal(path, join(root, 'worktrees', 'lead', 'app'));
  assert.equal((await runSafeGit(path, ['branch', '--show-current'])).trim(), branch);
  assert.equal(await readFile(join(path, 'nested directory', 'file.txt'), 'utf8'), 'workspace data');
  await assert.rejects(createWorkspaceWorktree(host, { ...args, branch: 'invalid branch' }), error => error === invalid);
  await assert.rejects(createWorkspaceWorktree(host, { ...args, memberId: 'worker' }), error =>
    isVortexError(error) && error.code === 'FAILED_PRECONDITION' && error.details?.code === 'GIT_BRANCH_OR_DIR_CONFLICT' &&
    String(error.details.reason).includes(branch));
});

test('standalone CLI worktrees keep their group and pane paths, reject aliases, and support safe retry', async t => {
  const { base, home, rpc } = await setup(t);
  const { repo, cwd } = await gitFixture(base);
  const path = join(await realpath(home), 'cli-worktrees', 'quick-terminals', 'shell');
  const args = { cwd, groupId: 'quick-terminals', paneId: 'shell', branch: 'feature/cli-pane', from: 'main' };
  const create = (input = args) => rpc('cliGroups.createPaneWorktree', input);
  assert.deepEqual(await rpc('cliGroups.inspectGitCwd', { cwd: base }), { isGitRepo: false });
  assert.deepEqual(await rpc('cliGroups.inspectGitCwd', { cwd }), { isGitRepo: true, gitRoot: repo, currentBranch: 'main' });
  await assert.rejects(create({ ...args, groupId: '../escape' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(create({ ...args, branch: 'broken branch' }), { code: 'FAILED_PRECONDITION' });

  const expected = { path, branch: 'feature/cli-pane', gitRoot: repo };
  assert.deepEqual(await Promise.all([create(), create()]), [expected, expected]);
  assert.equal(await readFile(join(path, 'nested directory', 'file.txt'), 'utf8'), 'workspace data');
  assert.equal((await runSafeGit(path, ['branch', '--show-current'])).trim(), args.branch);
  assert.equal((await runSafeGit(repo, ['branch', '--show-current'])).trim(), 'main');
  await writeFile(join(path, 'unsaved.txt'), 'untracked working data');
  await assert.rejects(create({ ...args, branch: 'another' }), { code: 'INVALID_ARGUMENT', details: { code: 'WORKTREE_DIR_EXISTS', path, dirty: true } });

  const outside = join(base, 'outside');
  await mkdir(outside);
  await symlink(outside, join(await realpath(home), 'cli-worktrees', 'alias'), 'junction');
  await assert.rejects(create({ ...args, groupId: 'alias', branch: 'outside-branch' }), { code: 'FAILED_PRECONDITION' });
  assert.equal(await runSafeGit(repo, ['branch', '--list', 'outside-branch']), '');
  await assert.rejects(stat(join(outside, 'shell')), { code: 'ENOENT' });
});

test('CLI pane cleanup releases real Git registrations across switching, closing, cancelling and deleting', async t => {
  const { base, home, rpc } = await setup(t);
  const { cwd, repo } = await gitFixture(base);
  const args = { cwd, groupId: quickGroup.id, paneId: 'shell' };
  const create = (branch: string, from?: string, paneId = args.paneId) =>
    rpc<{ path: string }>('cliGroups.createPaneWorktree', { ...args, paneId, branch, from });
  const cleanup = (path: string, force?: boolean, paneId = args.paneId) =>
    rpc('cliGroups.cleanupPaneWorktree', { groupId: args.groupId, paneId, path, force });
  const refs = async () => (await runSafeGit(repo, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
  const { path } = await create('pane-old');
  assert.equal(await realpath(path), join(await realpath(home), 'cli-worktrees', args.groupId, args.paneId));
  assert.ok((await refs()).includes('branch refs/heads/pane-old'));
  await assert.rejects(create('pane-new', 'missing-start'));
  await assert.rejects(create('main'), { details: { code: 'GIT_BRANCH_OR_DIR_CONFLICT' } });
  assert.equal((await runSafeGit(path, ['branch', '--show-current'])).trim(), 'pane-old');
  assert.equal((await create('pane-new', 'pane-old')).path, path);
  const switched = await refs();
  assert.ok(switched.includes('branch refs/heads/pane-new'));
  assert.ok(!switched.includes('branch refs/heads/pane-old'));
  assert.equal((await runSafeGit(repo, ['branch', '--list', 'pane-old'])).trim(), 'pane-old');
  await assert.rejects(cleanup(path, true, 'other'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(cleanup(repo, true), { code: 'INVALID_ARGUMENT' });
  const alias = join(dirname(path), 'other');
  await symlink(path, alias, 'junction');
  await assert.rejects(cleanup(alias, true, 'other'), { code: 'INVALID_ARGUMENT' });

  await writeFile(join(path, 'unsaved.txt'), 'untracked working data');
  assert.deepEqual(await cleanup(path), { cleaned: false, dirty: true });
  assert.equal(await readFile(join(path, 'unsaved.txt'), 'utf8'), 'untracked working data');
  assert.deepEqual(await cleanup(path, true), { cleaned: true, dirty: true });
  assert.deepEqual(await cleanup(path, true), { cleaned: false, dirty: false });

  const draft = await create('pane-new', undefined, 'draft');
  assert.deepEqual(await cleanup(draft.path, undefined, 'draft'), { cleaned: true, dirty: false });
  await create('pane-new');
  await rpc('cliGroups.save', { group: quickGroup });
  assert.deepEqual(await cleanup(path), { cleaned: true, dirty: false });
  assert.deepEqual(await rpc('cliGroups.delete', { groupId: args.groupId }), { deleted: true, cliGroups: [] });
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.deepEqual((await refs()).filter(row => row.startsWith('worktree ')), ['worktree ' + (process.platform === 'win32' ? repo.split(sep).join('/') : repo)]);
});

test('same-path CLI worktree switching restores real Git data on add failure and only forces managed checkouts', async t => {
  const { base, rpc } = await setup(t);
  const first = await gitFixture(base), second = await gitFixture(join(base, 'independent'));
  await runSafeGit(second.repo, ['branch', 'blocked']);
  const groupId = quickGroup.id, paneId = 'shell';
  const create = (cwd: string, branch: string, force?: boolean) =>
    rpc<{ path: string }>('cliGroups.createPaneWorktree', { cwd, groupId, paneId, branch, ...(force !== undefined && { force }) });
  const registration = (repo: string) => runSafeGit(repo, ['worktree', 'list', '--porcelain', '-z']);
  const { path } = await create(first.cwd, 'first-pane');
  const initial = await registration(first.repo);
  assert.match(initial, /branch refs\/heads\/first-pane\0/);
  await assert.rejects(create(first.cwd, 'first-pane/nested'), { code: 'FAILED_PRECONDITION' });
  assert.equal(await registration(first.repo), initial);
  assert.equal((await runSafeGit(path, ['branch', '--show-current'])).trim(), 'first-pane');
  await assert.rejects(create(second.cwd, 'blocked/nested'), { code: 'FAILED_PRECONDITION' });
  assert.equal(await registration(first.repo), initial);
  assert.equal(await readFile(join(path, 'nested directory', 'file.txt'), 'utf8'), 'workspace data');

  assert.equal((await create(second.cwd, 'second-pane')).path, path);
  assert.doesNotMatch(await registration(first.repo), /branch refs\/heads\/first-pane\0/);
  assert.match(await registration(second.repo), /branch refs\/heads\/second-pane\0/);
  await writeFile(join(path, 'draft.txt'), 'keep for rollback');
  await assert.rejects(create(first.cwd, 'first-pane'), { details: { code: 'WORKTREE_DIR_EXISTS', path, dirty: true } });
  await assert.rejects(create(first.cwd, 'first-pane/nested', true), { code: 'FAILED_PRECONDITION' });
  assert.match(await registration(second.repo), /branch refs\/heads\/second-pane\0/);
  assert.equal(await readFile(join(path, 'draft.txt'), 'utf8'), 'keep for rollback');
  assert.equal((await create(first.cwd, 'first-pane', true)).path, path);
  await assert.rejects(stat(join(path, 'draft.txt')), { code: 'ENOENT' });
  assert.doesNotMatch(await registration(second.repo), /branch refs\/heads\/second-pane\0/);

  const stranger = join(dirname(path), 'stranger');
  await mkdir(stranger);
  await writeFile(join(stranger, 'keep.txt'), 'unmanaged data');
  await assert.rejects(rpc('cliGroups.createPaneWorktree', { cwd: first.cwd, groupId, paneId: 'stranger', force: true }),
    { code: 'INVALID_ARGUMENT', details: { code: 'WORKTREE_DIR_EXISTS', path: stranger } });
  assert.equal(await readFile(join(stranger, 'keep.txt'), 'utf8'), 'unmanaged data');
});

test('a registered repository routes CLI pane worktrees through Library with local Git fallback', async t => {
  const { base, home, store, rpc } = await setup(t);
  const { repo, cwd } = await gitFixture(base), root = join(base, 'registered');
  await mkdir(root);
  await createWorkspace(home, { id: 'registered', name: 'Registered', rootPath: root, repos: [{ id: 'app', path: repo }] });
  const calls: string[] = [], host = store.host, original = host.callCapability.bind(host);
  host.callCapability = capabilityStub((method, params, capability, pluginId) => {
    if (capability === 'workspaces') {
      assert.equal(pluginId, 'hikoo.library-of-ai');
      assert.equal(params.workspaceId, 'registered');
      calls.push(method);
      throw notFound('Missing Library in this fixture.', { capability, pluginId });
    }
    return original(capability, method, params, pluginId ? { pluginId } : undefined);
  });
  assert.deepEqual(await rpc('cliGroups.inspectGitCwd', { cwd }),
    { isGitRepo: true, gitRoot: repo, currentBranch: 'main', workspaceId: 'registered', repoId: 'app', repoName: 'app' });
  const args = { cwd, groupId: 'quick-terminals', paneId: 'shell' };
  const result = await rpc<{ path: string; gitRoot: string; branch: string; workspaceId: string; repoId: string }>('cliGroups.createPaneWorktree', args);
  assert.deepEqual(calls, ['branches.create', 'worktrees.create']);
  assert.deepEqual([result.gitRoot, result.workspaceId, result.repoId], [repo, 'registered', 'app']);
  assert.ok(result.path.startsWith(join(await realpath(root), 'worktrees') + sep));
  assert.equal(await readFile(join(result.path, 'nested directory', 'file.txt'), 'utf8'), 'workspace data');
  assert.deepEqual(await rpc('cliGroups.createPaneWorktree', args), result);
  assert.deepEqual(calls, ['branches.create', 'worktrees.create']);
  const linked = await rpc<{ workspaceId: string; repoId: string }>('cliGroups.inspectGitCwd', { cwd: result.path });
  assert.deepEqual([linked.workspaceId, linked.repoId], ['registered', 'app']);
  const input = { groupId: args.groupId, paneId: args.paneId, path: result.path };
  await assert.rejects(rpc('cliGroups.cleanupPaneWorktree', { ...input, paneId: 'other' }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(await rpc('cliGroups.cleanupPaneWorktree', input), { cleaned: true, dirty: false });
  await assert.rejects(stat(result.path), { code: 'ENOENT' });
  assert.ok(!(await runSafeGit(repo, ['worktree', 'list', '--porcelain', '-z'])).includes('branch refs/heads/' + result.branch + '\0'));
});
