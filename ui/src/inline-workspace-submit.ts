import type { WorkspaceSelectHandle } from "./v21-widgets.js";

export type InlineWorkspacePreflightResult =
  | { readonly ok: true; readonly pendingCreate: boolean }
  | { readonly ok: false; readonly reason: "pending-invalid"; readonly message: string }
  | { readonly ok: false; readonly reason: "missing-workspace" };

export type InlineWorkspaceCommitResult =
  | { readonly ok: true; readonly workspaceId: string; readonly createdInline: boolean }
  | { readonly ok: false; readonly reason: "create-failed" | "missing-workspace" };

/**
 * Validates workspace selection before submitting a create form (`RelayCreateDrawer` / `GroupEditorForm`).
 * Never short-circuits on a previously selected `selectedWorkspaceId` when the inline quick-create
 * panel is open — an open inline form always takes priority over the old dropdown value.
 */
export function validateInlineWorkspaceBeforeSubmit(
  handle: Pick<WorkspaceSelectHandle, "isCreateOpen" | "validatePendingCreate"> | null | undefined,
  selectedWorkspaceId: string,
): InlineWorkspacePreflightResult {
  const createOpen = Boolean(handle?.isCreateOpen());
  if (createOpen) {
    const err = handle?.validatePendingCreate() ?? null;
    if (err) {
      return { ok: false, reason: "pending-invalid", message: err };
    }
    return { ok: true, pendingCreate: true };
  }
  if (!selectedWorkspaceId.trim()) {
    return { ok: false, reason: "missing-workspace" };
  }
  return { ok: true, pendingCreate: false };
}

/**
 * Resolves the target workspace ID during form submission.
 * When the inline quick-create form is open, always commits that form first (even if an older
 * workspace was previously selected) and returns the newly created workspace ID.
 */
export async function resolveInlineWorkspaceForSubmit(
  handle: Pick<WorkspaceSelectHandle, "isCreateOpen" | "commitPendingCreate"> | null | undefined,
  selectedWorkspaceId: string,
): Promise<InlineWorkspaceCommitResult> {
  if (handle?.isCreateOpen()) {
    const createdId = await handle.commitPendingCreate();
    if (!createdId) {
      return { ok: false, reason: "create-failed" };
    }
    return { ok: true, workspaceId: createdId, createdInline: true };
  }
  const cleanId = selectedWorkspaceId.trim();
  if (!cleanId) {
    return { ok: false, reason: "missing-workspace" };
  }
  return { ok: true, workspaceId: cleanId, createdInline: false };
}
