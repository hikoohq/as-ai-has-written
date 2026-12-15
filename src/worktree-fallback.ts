import { isVortexError, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import type { WorkspaceRepo } from '@hikoo-core/ai-scroll-spec';
import { createSpecBranch, createSpecWorktree, listSpecWorktrees, removeSpecWorktree, type SpecWorktree } from '@hikoo-core/ai-tide-core';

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

export async function createWorkspaceWorktree(host: PluginHostBridge, { workspaceId, root, repo, memberId, branch, from }: WorkspaceLocation & {
  repo: WorkspaceRepo; memberId: string; branch: string; from?: string;
}) {
  await withWorkspaces(host, 'branches.create', { workspaceId, repoId: repo.id, name: branch, ...(from ? { from } : {}) },
    () => createSpecBranch(repo, branch, from)).catch(error => {
    const reason = isVortexError(error) ? error.details?.reason ?? error.message : error;
    if (!/already exists/i.test(String(reason))) throw error;
  });
  return withWorkspaces<{ path: string }>(host, 'worktrees.create', { workspaceId, repoId: repo.id, memberId, branch },
    () => createSpecWorktree(root, repo, memberId, branch));
}

export function removeWorkspaceWorktree(host: PluginHostBridge, { workspaceId, root }: WorkspaceLocation, memberId: string, repoId: string) {
  return withWorkspaces(host, 'worktrees.remove', { workspaceId, memberId, repoId },
    () => removeSpecWorktree(root, memberId, repoId));
}
