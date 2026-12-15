export type HistorianTargetTier = "global" | "workspace" | "repo";

export interface HistorianEchoLocatorInput {
  echoKey: string;
  workspaceId?: string;
  memberId?: string;
  recordId?: string;
  targetId?: string;
  nativeSessionId?: string;
  harnessId?: string;
  cwd?: string;
  title?: string;
  createdAt?: string;
}

export interface HistorianEnqueueEchoesPayload {
  sessionLocators: HistorianEchoLocatorInput[];
  targetTier: HistorianTargetTier;
  workspaceId?: string;
  repoId?: string;
  identityId?: string;
  harnessId?: string;
  topic?: string;
  instruction?: string;
}

/**
 * Resolves the single active workspace shared by ALL selected Echoes sessions.
 * Returns `null` when empty, cross-workspace, or mixed with standalone sessions.
 */
export function resolveSharedEchoWorkspace<T extends { workspaceId: string }>(
  selectedItems: readonly Pick<HistorianEchoLocatorInput, "workspaceId">[],
  activeWorkspaces: readonly T[],
): T | null {
  if (selectedItems.length === 0) return null;
  const firstWsId = selectedItems[0].workspaceId;
  if (!firstWsId) return null;
  for (let i = 1; i < selectedItems.length; i += 1) {
    if (selectedItems[i].workspaceId !== firstWsId) return null;
  }
  return activeWorkspaces.find((w) => w.workspaceId === firstWsId) ?? null;
}

/**
 * Builds the `historian.jobs.enqueueEchoes` payload so the backend always resolves
 * the exact same historian identity (workspace-effective vs global) shown in the UI:
 * - When all selected sessions belong to one active source workspace, always pass
 *   top-level `workspaceId` even if `targetTier === "global"`.
 * - When sessions span multiple workspaces or include standalone sessions, omit
 *   `workspaceId` and enforce `targetTier: "global"`.
 */
export function buildHistorianEnqueueEchoesPayload(params: {
  selectedItems: readonly HistorianEchoLocatorInput[];
  sharedWorkspaceId: string | null;
  targetTier: HistorianTargetTier;
  repoId?: string;
  identityRef?: { identity?: string | null; harness?: string | null } | null;
  topic?: string;
  instruction?: string;
}): HistorianEnqueueEchoesPayload {
  const sessionLocators: HistorianEchoLocatorInput[] = params.selectedItems.map((item) => ({
    echoKey: item.echoKey,
    ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
    ...(item.memberId ? { memberId: item.memberId } : {}),
    ...(item.recordId ? { recordId: item.recordId } : {}),
    ...(item.targetId ? { targetId: item.targetId } : {}),
    ...(item.nativeSessionId ? { nativeSessionId: item.nativeSessionId } : {}),
    ...(item.harnessId ? { harnessId: item.harnessId } : {}),
    ...(item.cwd ? { cwd: item.cwd } : {}),
    ...(item.title ? { title: item.title } : {}),
    ...(item.createdAt ? { createdAt: item.createdAt } : {}),
  }));
  const targetTier: HistorianTargetTier = params.sharedWorkspaceId ? params.targetTier : "global";
  const topic = params.topic?.trim();
  const instruction = params.instruction?.trim();
  return {
    sessionLocators,
    targetTier,
    ...(params.sharedWorkspaceId ? { workspaceId: params.sharedWorkspaceId } : {}),
    ...(params.sharedWorkspaceId && targetTier === "repo" && params.repoId ? { repoId: params.repoId } : {}),
    ...(params.identityRef?.identity ? { identityId: params.identityRef.identity } : {}),
    ...(params.identityRef?.harness ? { harnessId: params.identityRef.harness } : {}),
    ...(topic ? { topic } : {}),
    ...(instruction ? { instruction } : {}),
  };
}
