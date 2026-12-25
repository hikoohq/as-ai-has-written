import { resolve } from 'node:path';
import { failedPrecondition, isVortexError, type PluginHostBridge, type WorkspaceActiveSession } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, readGroup, worktreePath, type WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { createSpecBranch, createSpecWorktree, isPathWithin, listSpecWorktrees, removeSpecWorktree, type SpecWorktree } from '@hikoo-core/ai-tide-core';

const library = 'hikoo.library-of-ai';
type WorkspaceLocation = { workspaceId: string; root: string };

async function withWorkspaces<T>(host: PluginHostBridge, method: string, params: Record<string, unknown>,
  local: () => Promise<T>): Promise<T> {
  try {
    return await host.callCapability<T>('workspaces', method, params, { pluginId: library });
  } catch (error) {
    if (!isVortexError(error) || error.code !== 'NOT_FOUND' || error.details?.code !== undefined
      || (error.details?.capability !== 'workspaces' && error.details?.pluginId !== library)) throw error;
    return local();
  }
}

export function listWorkspaceWorktrees(host: PluginHostBridge, { workspaceId, root }: WorkspaceLocation) {
  return withWorkspaces<SpecWorktree[]>(host, 'worktrees.list', { workspaceId }, () => listSpecWorktrees(root));
}

export async function createWorkspaceWorktree(host: PluginHostBridge, { workspaceId, root, repo, memberId, branch, from, clonePaths }: WorkspaceLocation & {
  repo: WorkspaceRepo; memberId: string; branch: string; from?: string; clonePaths?: string[];
}) {
  await withWorkspaces(host, 'branches.create', { workspaceId, repoId: repo.id, name: branch, ...(from ? { from } : {}) },
    () => createSpecBranch(repo, branch, from)).catch(error => {
    if (isVortexError(error) && error.details?.code === 'GIT_BRANCH_EXISTS') return;
    const reason = isVortexError(error) ? error.details?.reason ?? error.message : error;
    if (!/already exists/i.test(String(reason))) throw error;
  });
  return withWorkspaces<{ path: string }>(host, 'worktrees.create', { workspaceId, repoId: repo.id, memberId, branch, ...(clonePaths?.length && { clonePaths }) },
    () => createSpecWorktree(root, repo, memberId, branch));
}

export function removeWorkspaceWorktree(host: PluginHostBridge, { workspaceId, root }: WorkspaceLocation, memberId: string, repoId: string) {
  return withWorkspaces(host, 'worktrees.remove', { workspaceId, memberId, repoId },
    async () => {
      const target = await canonicalSandboxPath(worktreePath(root, memberId, repoId));
      const [sessions, group] = await Promise.all([
        host.callCapability<WorkspaceActiveSession[]>('harness.runtime', 'sessions.activeInWorkspace', { workspaceId, includePending: true }),
        readGroup(root),
      ]);
      const member = group?.members.find(row => row.id === memberId);
      const activeSessions = sessions.filter(session => isPathWithin(target, session.cwd));
      if (activeSessions.length || member && isPathWithin(target, await canonicalSandboxPath(resolve(root, member.cwd ?? '.'))))
        throw failedPrecondition('工作树仍被会话或成员的工作目录占用，请先停止会话并切换工作目录。', { activeSessions });
      return removeSpecWorktree(root, memberId, repoId);
    });
}
