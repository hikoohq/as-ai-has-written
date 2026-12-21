import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import {
  relaySelection,
  secretarySelection,
  type MainAppSection,
  type MainSectionNavPayload,
} from "./types.js";

export type WorkbenchFileDirtyGuard = (proceed: () => void) => void;

/**
 * Determines whether a top-level section/focus navigation payload would navigate away from
 * the currently selected chat workbench item (leaving `chat` or switching secretary/relay/group).
 */
export function shouldGuardChatFileOnSectionNav(
  activeSection: MainAppSection,
  currentSelectedId: string | null,
  payload: MainSectionNavPayload,
): boolean {
  if (activeSection !== "chat") return false;
  const leavingSection =
    (payload.section && payload.section !== "chat") ||
    (payload.pageId && payload.pageId !== "written-chat");
  if (leavingSection) return true;
  if (payload.secretaryId) return currentSelectedId !== secretarySelection(payload.secretaryId);
  if (payload.workspaceId && payload.itemId) {
    return currentSelectedId !== relaySelection(payload.workspaceId, payload.itemId);
  }
  if (payload.workspaceId) return currentSelectedId !== payload.workspaceId;
  return false;
}

/**
 * Runs the currently registered workspace file dirty guard (if any) before executing `proceed`.
 * When no guard is active (or the file drawer has no unsaved draft), `proceed()` runs immediately.
 */
export function runWorkbenchFileGuard(
  guardRef: { readonly current: WorkbenchFileDirtyGuard | null } | null | undefined,
  proceed: () => void,
): void {
  const guard = guardRef?.current;
  if (guard) {
    guard(proceed);
    return;
  }
  proceed();
}

/**
 * Parent-level workbench hook (`ChatWorkbenchPage`) that aggregates the active
 * `RelayWorkspaceView` or `GroupWorkspaceView` file-drawer dirty guard and optionally
 * forwards it up to the app shell (`App.tsx`) for top-level navigation.
 */
export function useWorkbenchUnsavedFileGuard(
  externalGuardRef?: MutableRefObject<WorkbenchFileDirtyGuard | null>,
): {
  activeFileGuardRef: MutableRefObject<WorkbenchFileDirtyGuard | null>;
  guardWorkbenchAction: (proceed: () => void) => void;
} {
  const activeFileGuardRef = useRef<WorkbenchFileDirtyGuard | null>(null);

  const guardWorkbenchAction = useCallback((proceed: () => void) => {
    runWorkbenchFileGuard(activeFileGuardRef, proceed);
  }, []);

  useEffect(() => {
    if (!externalGuardRef) return;
    externalGuardRef.current = guardWorkbenchAction;
    return () => {
      if (externalGuardRef.current === guardWorkbenchAction) {
        externalGuardRef.current = null;
      }
    };
  }, [externalGuardRef, guardWorkbenchAction]);

  return { activeFileGuardRef, guardWorkbenchAction };
}

/**
 * Child-level hook (`RelayWorkspaceView`, `GroupWorkspaceView`) that exposes a local
 * file-drawer dirty guard both locally and to the parent `ChatWorkbenchPage`.
 */
export function useRegisterWorkbenchFileGuard(
  parentGuardRef: MutableRefObject<WorkbenchFileDirtyGuard | null> | undefined,
  localGuardRef: MutableRefObject<WorkbenchFileDirtyGuard | null>,
): WorkbenchFileDirtyGuard {
  const guardLocal = useCallback(
    (proceed: () => void) => {
      runWorkbenchFileGuard(localGuardRef, proceed);
    },
    [localGuardRef],
  );

  useEffect(() => {
    if (!parentGuardRef) return;
    parentGuardRef.current = guardLocal;
    return () => {
      if (parentGuardRef.current === guardLocal) {
        parentGuardRef.current = null;
      }
    };
  }, [parentGuardRef, guardLocal]);

  return guardLocal;
}
