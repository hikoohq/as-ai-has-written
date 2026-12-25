import { lstat, mkdir, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { failedPrecondition, invalidArgument, isVortexError, type CoreIdentityRef } from '@hikoo-core/ai-law-contracts';
import { configDigest, existingSandboxDirectory, readCatalog, worktreePath, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { hikooIdSchema, nonEmptyStringSchema, readJsonValidated, runSafeGit, SerialQueue, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { PLUGIN_ID } from './contract.js';
import type { ListPrefsStore } from './list-prefs.js';
import type { GroupStore } from './store.js';
import { createWorkspaceWorktree } from './worktree-fallback.js';

export type CliGroupPaneKind = 'shell' | 'tui';

export interface CliGroupPane {
  id: string;
  kind: CliGroupPaneKind;
  title?: string;
  cwd: string;
  identityRef?: CoreIdentityRef;
  workspaceIsolation?: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  lastNativeSessionId?: string;
  lastRecordId?: string;
  lastTerminalId?: string;
}

export type CliGroupLayoutNode =
  | { type: 'leaf'; paneId: string }
  | { type: 'split'; id: string; direction: 'horizontal' | 'vertical'; ratio: number; first: CliGroupLayoutNode; second: CliGroupLayoutNode };

export interface CliGroup {
  id: string;
  name: string;
  defaultCwd?: string;
  workspaceId?: string;
  layout: CliGroupLayoutNode;
  panes: CliGroupPane[];
  activePaneId?: string;
  zoomedPaneId?: string;
  createdAt: string;
  updatedAt: string;
}

const MAX_PANES = 8;
const optionalText = nonEmptyStringSchema.optional();
const paneSchema = z.strictObject({
  id: hikooIdSchema, kind: z.enum(['shell', 'tui']), title: z.string().optional(), cwd: nonEmptyStringSchema,
  identityRef: z.union([z.strictObject({ identity: hikooIdSchema }), z.strictObject({ harness: hikooIdSchema })]).optional(),
  workspaceIsolation: z.boolean().default(false), worktreePath: optionalText, worktreeBranch: optionalText,
  lastNativeSessionId: optionalText, lastRecordId: optionalText, lastTerminalId: optionalText,
}).refine(pane => pane.kind === 'tui' || pane.identityRef === undefined, { path: ['identityRef'], message: 'Only TUI panes can bind an identity.' });

const leafSchema = z.strictObject({ type: z.literal('leaf'), paneId: hikooIdSchema });
function layoutSchema(depth: number): z.ZodType<CliGroupLayoutNode> {
  if (depth === 0) return leafSchema;
  const child = layoutSchema(depth - 1);
  return z.discriminatedUnion('type', [leafSchema, z.strictObject({
    type: z.literal('split'), id: hikooIdSchema, direction: z.enum(['horizontal', 'vertical']),
    ratio: z.number().min(0.15).max(0.85), first: child, second: child,
  })]);
}

function validLayout({ layout, panes, activePaneId, zoomedPaneId }: Pick<CliGroup, 'layout' | 'panes' | 'activePaneId' | 'zoomedPaneId'>) {
  const paneIds = new Set(panes.map(pane => pane.id));
  if (paneIds.size !== panes.length || (activePaneId !== undefined && !paneIds.has(activePaneId)) ||
      (zoomedPaneId !== undefined && !paneIds.has(zoomedPaneId))) return false;
  const splits = new Set<string>();
  const visit = (node: CliGroupLayoutNode): boolean => {
    if (node.type === 'leaf') return paneIds.delete(node.paneId);
    if (splits.has(node.id)) return false;
    splits.add(node.id);
    return visit(node.first) && visit(node.second);
  };
  return visit(layout) && paneIds.size === 0;
}

const groupFields = {
  id: hikooIdSchema, name: nonEmptyStringSchema, defaultCwd: optionalText, workspaceId: hikooIdSchema.optional(),
  layout: layoutSchema(MAX_PANES - 1), panes: z.array(paneSchema).min(1).max(MAX_PANES),
  activePaneId: hikooIdSchema.optional(), zoomedPaneId: hikooIdSchema.optional(),
};
const layoutError = 'Layout and pane references must match the group panes.';
const inputGroup = z.strictObject({ ...groupFields, createdAt: optionalText, updatedAt: optionalText }).refine(validLayout, layoutError);
const savedGroup = z.strictObject({ ...groupFields, createdAt: nonEmptyStringSchema, updatedAt: nonEmptyStringSchema }).refine(validLayout, layoutError);
const storedGroups = z.object({
  specVersion: z.literal('1'),
  cliGroups: z.array(savedGroup).refine(groups => new Set(groups.map(group => group.id)).size === groups.length, 'Group IDs must be unique.'),
});

export type CliGroupInput = Omit<CliGroup, 'createdAt' | 'updatedAt'> & Partial<Pick<CliGroup, 'createdAt' | 'updatedAt'>>;
export const cliGroupSaveInput = z.strictObject({ group: inputGroup, requireExisting: z.boolean().optional() });
export const cliGroupDeleteInput = z.strictObject({ groupId: hikooIdSchema });
export const cliGroupInspectInput = z.strictObject({ cwd: nonEmptyStringSchema });
export const cliGroupWorktreeInput = cliGroupInspectInput.extend({
  groupId: hikooIdSchema, paneId: hikooIdSchema, branch: optionalText, from: optionalText, force: z.boolean().optional(),
});
export const cliGroupCleanupWorktreeInput = z.strictObject({
  groupId: hikooIdSchema, paneId: hikooIdSchema, path: nonEmptyStringSchema, force: z.boolean().optional(),
});

type GitDirectory = { gitRoot: string; commonDir: string; currentBranch?: string };
const cliWorktreeMember = (groupId: string, paneId: string) => 'cli-' + configDigest({ groupId, paneId }).slice(0, 32);
const stripNewline = (output: string) => output.replace(/\r?\n$/, '');
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

async function gitDirectory(path: string): Promise<GitDirectory | undefined> {
  if (!isAbsolute(path)) throw invalidArgument('Expected an absolute working directory.');
  const cwd = await existingSandboxDirectory(path);
  if (!cwd) return;
  const top = await runSafeGit(cwd, ['rev-parse', '--show-toplevel']).catch(error => {
    if (!isVortexError(error) || error.details?.code !== 'GIT_NOT_REPO') throw error;
  });
  if (!top) return;
  const gitRoot = await realpath(stripNewline(top));
  const [common, branch] = await Promise.all([
    runSafeGit(gitRoot, ['rev-parse', '--git-common-dir']),
    runSafeGit(gitRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined),
  ]);
  return { gitRoot, commonDir: await realpath(resolve(gitRoot, stripNewline(common))),
    ...(branch && { currentBranch: stripNewline(branch) }) };
}

async function ensureWorktreeParent(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
  if (!(await lstat(path)).isDirectory()) throw failedPrecondition('CLI worktree parent must be a real directory.');
}

const worktreeConflict = (path: string, dirty = false) =>
  invalidArgument('CLI worktree target already exists.', { code: 'WORKTREE_DIR_EXISTS', path, ...(dirty && { dirty }) });

async function linkedWorktree(path: string) {
  const info = await lstat(path).catch(missing);
  if (!info) return;
  if (!info.isDirectory() || await realpath(path) !== path ||
      !(await lstat(join(path, '.git')).catch(missing))?.isFile()) throw worktreeConflict(path);
  const existing = await gitDirectory(path);
  if (!existing || existing.gitRoot !== path) throw worktreeConflict(path);
  const registered = await runSafeGit(path, ['--git-dir', existing.commonDir, 'worktree', 'list', '--porcelain', '-z']);
  const [primary, ...linked] = await Promise.all(registered.split('\0\0').map(entry => {
    const name = entry.split('\0')[0];
    return name.startsWith('worktree ') ? realpath(name.slice(9)).catch(() => undefined) : undefined;
  }));
  if (primary === path || !linked.includes(path)) throw worktreeConflict(path);
  return existing;
}

async function paneWorktreeDirty(path: string) {
  return Boolean(await runSafeGit(path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z',
    '--untracked-files=all', '--ignore-submodules=none']));
}

async function removePaneWorktree(path: string, existing: GitDirectory, force = false) {
  const dirty = await paneWorktreeDirty(path);
  if (dirty && !force) return { cleaned: false, dirty };
  await runSafeGit(dirname(path), ['--git-dir', existing.commonDir, 'worktree', 'remove', ...(force ? ['--force'] : []), '--', path]);
  return { cleaned: true, dirty };
}

export class CliGroupsStore {
  private readonly file: string;
  private readonly queue = new SerialQueue();
  private readonly worktreeQueue = new SerialQueue();

  constructor(private readonly store: GroupStore, dataDir: string, private readonly listPrefs: Pick<ListPrefsStore, 'remove'>) {
    this.file = join(dataDir || join(store.home, 'data', PLUGIN_ID), 'cli-groups.json');
  }

  private async readUnlocked(): Promise<CliGroup[]> {
    return (await readJsonValidated(this.file, storedGroups))?.cliGroups ?? [];
  }

  list(): Promise<CliGroup[]> {
    return this.queue.run(() => this.readUnlocked());
  }

  private write(cliGroups: CliGroup[]) {
    return writeJsonAtomic(this.file, { specVersion: '1', cliGroups }, { mode: 0o600 });
  }

  save({ createdAt: _createdAt, updatedAt: _updatedAt, ...input }: z.output<typeof inputGroup>, requireExisting = false) {
    return this.queue.run(async () => {
      const cliGroups = await this.readUnlocked();
      const index = cliGroups.findIndex(group => group.id === input.id);
      if (requireExisting && index === -1) return { group: null, cliGroups, skippedDeleted: true as const };
      const now = new Date().toISOString();
      const group: CliGroup = { ...input, createdAt: cliGroups[index]?.createdAt ?? now, updatedAt: now };
      if (index === -1) cliGroups.push(group);
      else cliGroups[index] = group;
      await this.write(cliGroups);
      this.store.changed('', { cliGroupsChanged: true });
      return { group, cliGroups };
    });
  }

  delete(groupId: string) {
    return this.queue.run(async () => {
      const groups = await this.readUnlocked(), cliGroups = groups.filter(group => group.id !== groupId);
      const deleted = cliGroups.length !== groups.length;
      if (deleted) await this.write(cliGroups);
      try { await this.listPrefs.remove('cli:' + groupId); }
      finally { if (deleted) this.store.changed('', { cliGroupsChanged: true }); }
      return { deleted, cliGroups };
    });
  }

  private async workspaceLocations() {
    const { resources } = await readCatalog(this.store.home, ['workspace']);
    return Promise.all(resources.filter(entry => entry.kind === 'workspace').map(async entry => {
      const location = await this.store.location(entry.id).catch(error => {
        if (!isVortexError(error) || error.details?.code !== 'WORKSPACE_NOT_FOUND') throw error;
      });
      return location && { workspaceId: entry.id, ...location };
    }));
  }

  private async registeredRepo(source: GitDirectory) {
    const matches = await Promise.all((await this.workspaceLocations()).map(async location => {
      if (!location) return;
      const { workspaceId, root } = location;
      let linked: WorkspaceRepo | undefined;
      for (const repo of location.workspace.repos) {
        const path = await existingSandboxDirectory(repo.path);
        if (path === source.gitRoot) return { workspaceId, root, repo, exact: true };
        if (!linked && path && join(path, '.git') === source.commonDir) linked = repo;
      }
      return linked && { workspaceId, root, repo: linked, exact: false };
    }));
    return matches.find(match => match?.exact) ?? matches.find(match => match !== undefined);
  }

  async inspectGitCwd(cwd: string) {
    const source = await gitDirectory(cwd);
    if (!source) return { isGitRepo: false };
    const match = await this.registeredRepo(source);
    return { isGitRepo: true, gitRoot: source.gitRoot, ...(source.currentBranch && { currentBranch: source.currentBranch }),
      ...(match && { workspaceId: match.workspaceId, repoId: match.repo.id,
        repoName: typeof match.repo.name === 'string' && match.repo.name ? match.repo.name : match.repo.id }) };
  }

  cleanupPaneWorktree({ groupId, paneId, path, force }: z.output<typeof cliGroupCleanupWorktreeInput>) {
    return this.worktreeQueue.run(async () => {
      if (!isAbsolute(path)) throw invalidArgument('Expected an absolute worktree path.');
      path = resolve(path);
      const local = join(await realpath(this.store.home), 'cli-worktrees', groupId, paneId);
      let repo: WorkspaceRepo | undefined;
      if (path !== local) {
        const memberId = cliWorktreeMember(groupId, paneId);
        for (const location of await this.workspaceLocations()) {
          if (!location) continue;
          repo = location.workspace.repos.find(row => worktreePath(location.root, memberId, row.id) === path);
          if (repo) break;
        }
        if (!repo) throw invalidArgument('Path does not belong to this CLI pane worktree.');
      }
      const existing = await linkedWorktree(path);
      if (!existing) return { cleaned: false, dirty: false };
      if (repo && (await gitDirectory(repo.path))?.commonDir !== existing.commonDir) throw worktreeConflict(path);
      return removePaneWorktree(path, existing, force);
    });
  }

  createPaneWorktree({ cwd, groupId, paneId, branch: requestedBranch, from, force }: z.output<typeof cliGroupWorktreeInput>) {
    return this.worktreeQueue.run(async () => {
      const source = await gitDirectory(cwd);
      if (!source) throw failedPrecondition('CLI pane worktrees require a Git repository.', { code: 'GIT_NOT_REPO' });
      const { gitRoot } = source;
      const branch = requestedBranch?.trim() ?? `hikoo/cli/${groupId}/${paneId}`;
      const checkedBranch = stripNewline(await runSafeGit(gitRoot, ['check-ref-format', '--branch', branch]));
      if (checkedBranch !== branch) throw invalidArgument('Expected a branch name.');
      const match = await this.registeredRepo(source);
      const memberId = cliWorktreeMember(groupId, paneId);
      const path = match ? worktreePath(match.root, memberId, match.repo.id)
        : join(await realpath(this.store.home), 'cli-worktrees', groupId, paneId);
      if (!match) {
        await ensureWorktreeParent(dirname(dirname(path)));
        await ensureWorktreeParent(dirname(path));
      }
      const result = { path, branch, gitRoot, ...(match && { workspaceId: match.workspaceId, repoId: match.repo.id }) };
      const existing = await linkedWorktree(path);
      if (existing && match && existing.commonDir !== source.commonDir) throw worktreeConflict(path);
      if (existing?.commonDir === source.commonDir && existing.currentBranch === branch) return result;

      const ref = 'refs/heads/' + branch;
      const refs = await runSafeGit(gitRoot, ['for-each-ref', '--format=%(refname)', ref]);
      const hasBranch = refs.split(/\r?\n/).includes(ref);
      const commit = hasBranch ? undefined : stripNewline(await runSafeGit(gitRoot, ['rev-parse', '--verify', '--end-of-options',
        (from ?? match?.repo.defaultBranch ?? 'HEAD').trim() + '^{commit}']));
      const create = async () => {
        if (match) {
          const { workspaceId, root, repo } = match;
          const worktree = await createWorkspaceWorktree(this.store.host, { workspaceId, root, repo, memberId, branch, from: commit ?? from });
          return { ...result, path: worktree.path };
        }
        await runSafeGit(gitRoot === path ? dirname(path) : gitRoot,
          ['--git-dir', source.commonDir, 'worktree', 'add', ...(commit ? ['-b', branch, '--', path, commit] : ['--', path, branch])]);
        return result;
      };
      if (!existing) return create();
      if (hasBranch) {
        const registered = await runSafeGit(gitRoot, ['worktree', 'list', '--porcelain', '-z']);
        if (registered.split('\0').includes('branch ' + ref))
          throw failedPrecondition('目标分支已被工作树使用。', { code: 'GIT_BRANCH_OR_DIR_CONFLICT' });
      }
      if (!force && await paneWorktreeDirty(path)) throw worktreeConflict(path, true);

      const parent = dirname(path), staging = await mkdtemp(join(parent, '.cli-worktree-'));
      const backup = join(staging, 'previous');
      const move = (source: string, target: string) =>
        runSafeGit(parent, ['--git-dir', existing.commonDir, 'worktree', 'move', '--', source, target]);
      try {
        await move(path, backup);
        try {
          const created = await create();
          if (!(await removePaneWorktree(backup, existing, force)).cleaned) throw worktreeConflict(path, true);
          return created;
        } catch (error) {
          try {
            const replacement = await linkedWorktree(path);
            if (replacement) {
              if (replacement.commonDir !== source.commonDir || replacement.currentBranch !== branch) throw worktreeConflict(path);
              await removePaneWorktree(path, replacement, true);
            }
            await move(backup, path);
          } catch (restoreError) {
            throw failedPrecondition('更换 CLI 工作树失败，无法恢复原路径，请检查备份目录。', {
              path, backupPath: backup, reason: String(error), restoreReason: String(restoreError),
            });
          }
          throw error;
        }
      } finally {
        await rmdir(staging).catch(() => undefined);
      }
    });
  }
}
