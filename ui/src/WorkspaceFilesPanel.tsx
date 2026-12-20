import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  EmptyState,
  MarkdownContent,
  Notice,
  StatusBadge,
  dialogStack,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import {
  Icon,
  formatByteSize,
  formatDocTime,
  type WorkspaceDirtyGitConfirmation,
  type WorkspaceDirtyRepoDetail,
  type WorkspaceFileEntry,
  type WorkspaceFileReadResponse,
  type WorkspaceFileReadonlyReason,
  type WorkspaceFileWriteResponse,
  type WorkspaceFilesListResponse,
  type WorkspaceFilesSignal,
  type WorkspaceFilesTrashResponse,
  type WorkspaceRepoGitSummary,
} from "./types.js";
import { formatWrittenError } from "./written-errors.js";

export interface WorkspaceFilesPanelProps {
  workspaceId: string;
  active: boolean;
  filesSignal?: WorkspaceFilesSignal;
  dirtyGuardRef?: MutableRefObject<((proceed: () => void) => void) | null>;
  onReadingChange?: (reading: boolean) => void;
  onOpenCleanup?: () => void;
  onStatus?: (text: string, error?: boolean) => void;
}

interface PendingTrashState {
  paths: string[];
  dirtyConfirm?: WorkspaceDirtyGitConfirmation;
}

interface PendingDiscardState {
  name: string;
  run: () => void;
}

function getDetailCode(err: unknown): string {
  const details = (err as { details?: Record<string, unknown> } | null | undefined)?.details;
  return typeof details?.code === "string" ? details.code : "";
}

function parseDirtyConfirm(err: unknown): WorkspaceDirtyGitConfirmation | null {
  const details = (err as { details?: Record<string, unknown> } | null | undefined)?.details;
  if (!details || details.code !== "GIT_DIRTY_CONFIRM_REQUIRED") return null;
  if (!Array.isArray(details.dirtyRepos) || typeof details.confirmToken !== "string" || !details.confirmToken) {
    return null;
  }
  return {
    code: "GIT_DIRTY_CONFIRM_REQUIRED",
    dirtyRepos: details.dirtyRepos as WorkspaceDirtyRepoDetail[],
    confirmToken: details.confirmToken,
  };
}

function formatFileError(err: unknown): string {
  const code = getDetailCode(err);
  if (code === "FILE_CONFLICT") {
    return t("written.files.errConflict", "文件已在外部被修改，请刷新最新内容后再保存。");
  }
  if (code === "TRASH_UNAVAILABLE") {
    return t("written.files.errTrashUnavailable", "当前环境无法调用系统废纸篓，未删除任何文件。");
  }
  return formatWrittenError(err);
}

const KNOWN_REASON_CODES = new Set([
  "EXTERNAL_MOUNT",
  "HAS_OTHER_WORKTREES",
  "GROUP_ACTIVE",
  "ACTIVE_SESSION",
  "RELAY_ACTIVE",
  "HISTORIAN_BUSY",
  "WORKTREE_LOCKED",
  "PROTECTED_PATH",
  "SCAN_INCOMPLETE",
  "TMP_LINK_UNSAFE",
  "RISK_UNCONFIRMED",
  "IN_USE",
  "NOT_FOUND",
  "TRASH_UNAVAILABLE",
  "FAILED",
]);

function localizeSkipReason(
  reasonCode?: string,
  fallbackCode?: string,
  fallbackReason?: string,
): string {
  const normalized =
    reasonCode && KNOWN_REASON_CODES.has(reasonCode)
      ? reasonCode
      : fallbackCode === "PROTECTED"
        ? "PROTECTED_PATH"
        : fallbackCode && KNOWN_REASON_CODES.has(fallbackCode)
          ? fallbackCode
          : "";
  if (normalized) {
    return t(`written.files.reason.${normalized}`, fallbackReason || normalized);
  }
  return fallbackReason || fallbackCode || "";
}

function readonlyBadgeText(
  reason?: WorkspaceFileReadonlyReason,
  kind?: WorkspaceFileReadResponse["kind"],
): string | null {
  switch (reason) {
    case "HIKOO_INTERNAL":
      return t("written.files.readonlyHikoo", ".hikoo 只读");
    case "GIT_INTERNAL":
      return t("written.files.readonlyGit", ".git 只读");
    case "SYMLINK":
      return t("written.files.readonlySymlink", "软链只读");
    case "TOO_LARGE":
      return kind === "image"
        ? t("written.files.readonlyImageTooLarge", "超过 10 MiB · 只读")
        : t("written.files.readonlyTooLarge", "超过 512 KiB · 只读");
    case "BINARY":
      return t("written.files.readonlyBinary", "二进制只读");
    default:
      return null;
  }
}

function splitEntryPath(relativePath: string): { fileName: string; dirPath: string } {
  const idx = relativePath.lastIndexOf("/");
  if (idx < 0) return { fileName: relativePath, dirPath: "" };
  return { fileName: relativePath.slice(idx + 1), dirPath: relativePath.slice(0, idx) };
}

function matchesDeleted(filePath: string, deletedPaths: readonly string[]): boolean {
  return deletedPaths.some((p) => filePath === p || filePath.startsWith(`${p}/`));
}

function gitStatusTone(status?: string): "ok" | "waiting" | "info" | "error" | "idle" {
  switch (status) {
    case "A":
    case "U":
      return "ok";
    case "D":
      return "error";
    case "R":
      return "info";
    case "M":
    case "dirty":
      return "waiting";
    default:
      return "idle";
  }
}

function gitStatusTooltip(status?: string): string | undefined {
  switch (status) {
    case "M":
      return t("written.files.gitStatusM", "已修改 (M)");
    case "A":
      return t("written.files.gitStatusA", "已暂存新增 (A)");
    case "U":
      return t("written.files.gitStatusU", "未跟踪新文件 (U)");
    case "D":
      return t("written.files.gitStatusD", "已在工作区删除 (D)");
    case "R":
      return t("written.files.gitStatusR", "已重命名 (R)");
    case "dirty":
      return t("written.files.gitStatusDirty", "包含未提交改动");
    default:
      return undefined;
  }
}

export const WorkspaceFilesPanel = memo(function WorkspaceFilesPanel({
  workspaceId,
  active,
  filesSignal,
  dirtyGuardRef,
  onReadingChange,
  onOpenCleanup,
  onStatus,
}: WorkspaceFilesPanelProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const [onlyChanged, setOnlyChanged] = useState(false);
  const [showHidden, setShowHidden] = useState(false);

  const [rootData, setRootData] = useState<WorkspaceFilesListResponse | null>(null);
  const [rootLoading, setRootLoading] = useState(false);
  const [rootError, setRootError] = useState<unknown>(null);
  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});

  const [activePath, setActivePath] = useState<string | null>(null);
  const [activeDeleted, setActiveDeleted] = useState(false);
  const [fileData, setFileData] = useState<WorkspaceFileReadResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<unknown>(null);

  const [editMode, setEditMode] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const [pendingTrash, setPendingTrash] = useState<PendingTrashState | null>(null);
  const [trashing, setTrashing] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardState | null>(null);

  const listSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const loadedWsRef = useRef<string | null>(null);
  const lastFilesSignalSeqRef = useRef(filesSignal?.seq ?? 0);
  const staleFromSignalRef = useRef(false);
  const selfMutateUntilRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const rootDataRef = useRef(rootData);
  rootDataRef.current = rootData;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const conflictToastIdRef = useRef<string | null>(null);
  const dismissConflictToast = useCallback(() => {
    if (conflictToastIdRef.current) {
      toast.dismiss(conflictToastIdRef.current);
      conflictToastIdRef.current = null;
    }
  }, [toast]);

  useEffect(() => {
    dismissConflictToast();
    return () => {
      dismissConflictToast();
    };
  }, [workspaceId, activePath, dismissConflictToast]);

  const editorDirty = Boolean(
    editMode &&
      !activeDeleted &&
      fileData?.kind === "text" &&
      fileData.editable &&
      editDraft !== (fileData.content ?? ""),
  );

  useEffect(() => {
    onReadingChange?.(Boolean(activePath));
  }, [activePath, onReadingChange]);

  useEffect(() => () => onReadingChange?.(false), [onReadingChange]);

  const loadDirectory = useCallback(
    async (
      wsId: string,
      relativePath: string,
      opts: { showHidden: boolean; onlyChanged: boolean },
    ): Promise<WorkspaceFilesListResponse | null> => {
      if (!bridge || !wsId) return null;
      const isRoot = relativePath === "";
      const seq = isRoot ? ++listSeqRef.current : listSeqRef.current;
      if (isRoot) {
        setRootLoading(true);
        setRootError(null);
      } else {
        setLoadingDirs((prev) => ({ ...prev, [relativePath]: true }));
      }
      try {
        const res = await bridge.invoke<WorkspaceFilesListResponse>("workspaceFiles.list", {
          workspaceId: wsId,
          ...(relativePath ? { relativePath } : {}),
          showHidden: opts.showHidden,
          onlyChanged: opts.onlyChanged,
        });
        if (isRoot && seq !== listSeqRef.current) return null;
        if (isRoot) {
          loadedWsRef.current = wsId;
          setRootData(res);
          setDirEntries((prev) => ({ ...prev, "": res.entries }));
        } else {
          setDirEntries((prev) => ({ ...prev, [relativePath]: res.entries }));
        }
        return res;
      } catch (err) {
        if (isRoot && seq !== listSeqRef.current) return null;
        const msg = formatFileError(err);
        if (isRoot) {
          if (rootDataRef.current) {
            onStatus?.(msg, true);
            toast.push({ tone: "error", text: msg });
          } else {
            setRootError(err);
          }
        } else {
          onStatus?.(msg, true);
          toast.push({ tone: "error", text: msg });
        }
        return null;
      } finally {
        if (isRoot) {
          if (seq === listSeqRef.current) setRootLoading(false);
        } else {
          setLoadingDirs((prev) => {
            if (!prev[relativePath]) return prev;
            const next = { ...prev };
            delete next[relativePath];
            return next;
          });
        }
      }
    },
    [bridge, onStatus, toast],
  );

  const reloadAll = useCallback(
    async (opts?: { showHidden?: boolean; onlyChanged?: boolean; keepExpanded?: boolean }) => {
      const nextShowHidden = opts?.showHidden ?? showHidden;
      const nextOnlyChanged = opts?.onlyChanged ?? onlyChanged;
      const expandedToReload =
        !nextOnlyChanged && opts?.keepExpanded !== false
          ? Object.keys(expandedDirs).filter((k) => expandedDirs[k])
          : [];
      const rootRes = await loadDirectory(workspaceId, "", { showHidden: nextShowHidden, onlyChanged: nextOnlyChanged });
      if (!rootRes) return;
      if (expandedToReload.length > 0) {
        await Promise.all(
          expandedToReload.map((dir) =>
            loadDirectory(workspaceId, dir, { showHidden: nextShowHidden, onlyChanged: false }),
          ),
        );
      }
    },
    [expandedDirs, loadDirectory, onlyChanged, showHidden, workspaceId],
  );

  useEffect(() => {
    listSeqRef.current += 1;
    readSeqRef.current += 1;
    loadedWsRef.current = null;
    staleFromSignalRef.current = false;
    setOnlyChanged(false);
    setShowHidden(false);
    setRootData(null);
    setRootError(null);
    setDirEntries({});
    setExpandedDirs({});
    setLoadingDirs({});
    setActivePath(null);
    setActiveDeleted(false);
    setFileData(null);
    setFileError(null);
    setEditMode(false);
    setEditDraft("");
    setPendingTrash(null);
    setPendingDiscard(null);
  }, [workspaceId]);

  useEffect(() => {
    if (!active || !workspaceId) return;
    if (staleFromSignalRef.current) {
      staleFromSignalRef.current = false;
      void reloadAll({ keepExpanded: true });
      return;
    }
    if (loadedWsRef.current === workspaceId) return;
    void loadDirectory(workspaceId, "", { showHidden, onlyChanged });
  }, [active, workspaceId, loadDirectory, reloadAll, showHidden, onlyChanged]);

  useEffect(() => {
    if (!filesSignal || filesSignal.seq === 0 || filesSignal.seq === lastFilesSignalSeqRef.current) return;
    lastFilesSignalSeqRef.current = filesSignal.seq;
    if (filesSignal.workspaceId && filesSignal.workspaceId !== workspaceId) return;
    if (Date.now() < selfMutateUntilRef.current) return;
    if (loadedWsRef.current !== workspaceId) return;
    if (active) {
      void reloadAll({ keepExpanded: true });
    } else {
      staleFromSignalRef.current = true;
    }
  }, [active, filesSignal, reloadAll, workspaceId]);

  const openFile = useCallback(
    async (relativePath: string, opts?: { deleted?: boolean }) => {
      if (!workspaceId || !relativePath) return;
      if (opts?.deleted) {
        readSeqRef.current += 1;
        setActivePath(relativePath);
        setActiveDeleted(true);
        setFileLoading(false);
        setFileData(null);
        setFileError(null);
        setEditMode(false);
        setEditDraft("");
        return;
      }
      if (!bridge) return;
      const seq = ++readSeqRef.current;
      setActivePath(relativePath);
      setActiveDeleted(false);
      setFileLoading(true);
      setFileError(null);
      setEditMode(false);
      try {
        const res = await bridge.invoke<WorkspaceFileReadResponse>("workspaceFiles.read", {
          workspaceId,
          relativePath,
        });
        if (seq !== readSeqRef.current) return;
        setFileData(res);
        setEditDraft(res.content ?? "");
      } catch (err) {
        if (seq !== readSeqRef.current) return;
        setFileData(null);
        setEditDraft("");
        setFileError(err);
      } finally {
        if (seq === readSeqRef.current) setFileLoading(false);
      }
    },
    [bridge, workspaceId],
  );

  const guardEditorThen = useCallback(
    (run: () => void) => {
      if (editorDirty && fileData) {
        setPendingDiscard({ name: fileData.name || fileData.relativePath, run });
        return;
      }
      run();
    },
    [editorDirty, fileData],
  );

  const guardEditorThenRef = useRef(guardEditorThen);
  guardEditorThenRef.current = guardEditorThen;

  useEffect(() => {
    if (!dirtyGuardRef) return;
    dirtyGuardRef.current = guardEditorThen;
    return () => {
      if (dirtyGuardRef.current === guardEditorThen) dirtyGuardRef.current = null;
    };
  }, [dirtyGuardRef, guardEditorThen]);

  const handleSave = useCallback(async () => {
    if (!bridge || !fileData || !fileData.editable || !fileData.etag || saving || !editorDirty) return;
    setSaving(true);
    selfMutateUntilRef.current = Date.now() + 1500;
    try {
      const saved = await bridge.invoke<WorkspaceFileWriteResponse>("workspaceFiles.write", {
        workspaceId,
        relativePath: fileData.relativePath,
        content: editDraft,
        expectedEtag: fileData.etag,
      });
      setFileData((prev) =>
        prev && prev.relativePath === saved.relativePath
          ? { ...prev, content: editDraft, size: saved.size, mtime: saved.mtime, etag: saved.etag }
          : prev,
      );
      const msg = t("written.files.saved", "已保存 {path}", { path: saved.relativePath });
      dismissConflictToast();
      onStatus?.(msg, false);
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      void reloadAll({ keepExpanded: true });
    } catch (err) {
      const msg = formatFileError(err);
      const isConflict = getDetailCode(err) === "FILE_CONFLICT";
      const conflictWsId = workspaceId;
      const targetPath = fileData.relativePath;
      if (isConflict) dismissConflictToast();
      const id = toast.push({
        tone: "error",
        text: msg,
        ...(isConflict
          ? {
              durationMs: 6500,
              action: {
                label: t("written.files.reloadLatest", "刷新最新"),
                onClick: () => {
                  conflictToastIdRef.current = null;
                  if (workspaceIdRef.current !== conflictWsId || activePathRef.current !== targetPath) return;
                  guardEditorThenRef.current(() => {
                    onStatus?.("", false);
                    void openFile(targetPath);
                  });
                },
              },
            }
          : {}),
      });
      if (isConflict && id) conflictToastIdRef.current = id;
      onStatus?.(msg, true);
    } finally {
      setSaving(false);
    }
  }, [bridge, dismissConflictToast, editDraft, editorDirty, fileData, onStatus, openFile, reloadAll, saving, toast, workspaceId]);

  useEffect(() => {
    if (!active || !editMode || !editorDirty) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingDiscard || pendingTrash || dialogStack.size() > 0) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, editMode, editorDirty, handleSave, pendingDiscard, pendingTrash]);

  const handleReveal = useCallback(
    async (relativePath?: string) => {
      if (!bridge) return;
      try {
        await bridge.invoke("workspaceFiles.reveal", {
          workspaceId,
          ...(relativePath ? { relativePath } : {}),
        });
        onStatus?.(t("written.files.revealed", "已在文件管理器中定位。"), false);
      } catch (err) {
        const msg = formatFileError(err);
        onStatus?.(msg, true);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, onStatus, toast, workspaceId],
  );

  const requestTrashPaths = (paths: string[]) => {
    const clean = [...new Set(paths.filter(Boolean))];
    if (clean.length === 0) return;
    if (activePath && editorDirty && matchesDeleted(activePath, clean)) {
      guardEditorThen(() => setPendingTrash({ paths: clean }));
      return;
    }
    setPendingTrash({ paths: clean });
  };

  const executeTrash = async () => {
    if (!bridge || !pendingTrash || trashing) return;
    const { paths, dirtyConfirm } = pendingTrash;
    setTrashing(true);
    selfMutateUntilRef.current = Date.now() + 1500;
    try {
      const res = await bridge.invoke<WorkspaceFilesTrashResponse>("workspaceFiles.trash", {
        workspaceId,
        paths,
        ...(dirtyConfirm ? { confirmDirtyGit: true, confirmToken: dirtyConfirm.confirmToken } : {}),
      });
      setPendingTrash(null);
      if (activePath && matchesDeleted(activePath, res.trashed)) {
        readSeqRef.current += 1;
        setActivePath(null);
        setActiveDeleted(false);
        setFileData(null);
        setEditMode(false);
        setEditDraft("");
      }
      if (res.trashed.length > 0) {
        const msg = t("written.files.trashDone", "已将 {count} 项移入系统废纸篓。", {
          count: res.trashed.length,
        });
        onStatus?.(msg, false);
        toast.push({ tone: "ok", text: msg, sound: "thud" });
      }
      if (res.skipped.length > 0) {
        const summary = res.skipped
          .slice(0, 3)
          .map((s) => `${s.path}（${localizeSkipReason(s.reasonCode, s.code, s.reason)}）`)
          .join("；");
        const extra = res.skipped.length > 3 ? ` 等 ${res.skipped.length} 项` : "";
        toast.push({
          tone: "warn",
          title: t("written.files.trashSkippedTitle", "部分条目已跳过"),
          text: `${summary}${extra}`,
          durationMs: 6500,
        });
      }
      await reloadAll({ keepExpanded: true });
    } catch (err) {
      const dirty = parseDirtyConfirm(err);
      if (dirty) {
        setPendingTrash({ paths, dirtyConfirm: dirty });
        return;
      }
      const msg = formatFileError(err);
      setPendingTrash(null);
      onStatus?.(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setTrashing(false);
    }
  };

  const handleToggleDir = (entry: WorkspaceFileEntry) => {
    const path = entry.relativePath;
    const nextOpen = !expandedDirs[path];
    setExpandedDirs((prev) => ({ ...prev, [path]: nextOpen }));
    if (nextOpen && !dirEntries[path]) {
      void loadDirectory(workspaceId, path, { showHidden, onlyChanged: false });
    }
  };

  const handleJumpDocs = async () => {
    if (onlyChanged) {
      setOnlyChanged(false);
      await loadDirectory(workspaceId, "", { showHidden, onlyChanged: false });
    }
    setExpandedDirs((prev) => ({ ...prev, docs: true }));
    await loadDirectory(workspaceId, "docs", { showHidden, onlyChanged: false });
    window.requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLElement>('[data-file-path="docs"]')
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const repoByPath = useMemo(() => {
    const map = new Map<string, WorkspaceRepoGitSummary>();
    for (const r of rootData?.repos ?? []) {
      map.set(r.relativePath, r);
    }
    return map;
  }, [rootData?.repos]);

  const renderTree = (parentPath: string, depth: number): ReactNode[] => {
    const rows = dirEntries[parentPath] ?? [];
    const nodes: ReactNode[] = [];
    for (const entry of rows) {
      const isDir = entry.kind === "dir";
      const isDeleted = entry.gitStatus === "D";
      const isExpanded = Boolean(expandedDirs[entry.relativePath]);
      const isLoadingDir = Boolean(loadingDirs[entry.relativePath]);
      const sizeText = isDeleted ? "" : formatByteSize(entry.size, entry.sizePartial);
      const repoInfo = entry.isGitRepo ? repoByPath.get(entry.relativePath) : undefined;
      const { fileName, dirPath } = onlyChanged
        ? splitEntryPath(entry.relativePath)
        : { fileName: entry.name, dirPath: "" };
      const hasBadges = Boolean(
        entry.isCloned ||
          entry.gitStatus ||
          (repoInfo && (repoInfo.unpushedCount > 0 || !repoInfo.hasUpstream)) ||
          (onlyChanged && entry.changeReason === "recent" && !entry.gitStatus),
      );

      nodes.push(
        <div
          key={entry.relativePath}
          role="treeitem"
          aria-expanded={isDir ? isExpanded : undefined}
          data-file-path={entry.relativePath}
          className={[
            "written-file-row",
            entry.hidden ? "is-hidden-entry" : "",
            entry.protected ? "is-protected" : "",
            isDeleted ? "is-deleted" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          style={{ "--wfile-depth": depth } as React.CSSProperties}
        >
          <button
            type="button"
            className="written-file-main"
            title={entry.relativePath}
            onClick={() => {
              if (isDir) handleToggleDir(entry);
              else void openFile(entry.relativePath, { deleted: isDeleted });
            }}
          >
            <span className={`written-file-chevron-slot${isDir && !onlyChanged ? "" : " is-spacer"}`}>
              {isDir && !onlyChanged && (
                <Icon
                  name="chevron-right"
                  className={`icon written-file-chevron${isExpanded ? " is-open" : ""}`}
                />
              )}
            </span>
            <Icon
              name={
                entry.isGitRepo
                  ? "branch"
                  : isDir
                    ? "folder"
                    : entry.kind === "symlink"
                      ? "link"
                      : "file"
              }
              className="icon written-file-icon"
            />
            <span className="written-file-body">
              <span className="written-file-name-wrap">
                <span className="written-file-name">{fileName}</span>
                {onlyChanged && dirPath && (
                  <span className="written-file-dir sp-mono" title={dirPath}>
                    {dirPath}
                  </span>
                )}
              </span>
              {hasBadges && (
                <span className="written-file-badges">
                  {entry.isCloned && (
                    <span className="written-file-tag is-cloned">
                      {t("written.files.badgeCloned", "克隆")}
                    </span>
                  )}
                  {entry.gitStatus && (
                    <span title={gitStatusTooltip(entry.gitStatus)}>
                      <StatusBadge tone={gitStatusTone(entry.gitStatus)}>
                        {entry.gitStatus === "dirty" ? (entry.dirtyCount ?? "M") : entry.gitStatus}
                      </StatusBadge>
                    </span>
                  )}
                  {repoInfo && repoInfo.unpushedCount > 0 && (
                    <StatusBadge tone="error">
                      {t("written.files.unpushedCount", "{count} 未推送", {
                        count: repoInfo.unpushedCount,
                      })}
                    </StatusBadge>
                  )}
                  {repoInfo && !repoInfo.hasUpstream && (
                    <StatusBadge tone="error">{t("written.files.noUpstream", "无远程 upstream")}</StatusBadge>
                  )}
                  {onlyChanged && entry.changeReason === "recent" && !entry.gitStatus && (
                    <span className="written-file-tag">{t("written.files.badgeRecent", "最近")}</span>
                  )}
                </span>
              )}
            </span>
          </button>

          <span className="written-file-size sp-mono" title={entry.mtime ? formatDocTime(entry.mtime) : undefined}>
            {sizeText || "—"}
          </span>

          <span className="written-file-actions">
            <button
              type="button"
              className="written-file-icon-btn"
              disabled={isDeleted}
              title={
                isDeleted
                  ? t("written.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                  : t("written.files.revealItem", "在访达中显示")
              }
              aria-label={`${t("written.files.revealItem", "在访达中显示")} ${entry.name}`}
              onClick={() => void handleReveal(entry.relativePath)}
            >
              <Icon name="external" />
            </button>
            <button
              type="button"
              className="written-file-icon-btn is-danger"
              disabled={Boolean(entry.protected || isDeleted)}
              title={
                isDeleted
                  ? t("written.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                  : entry.protected
                    ? t("written.files.badgeProtected", "受保护")
                    : t("written.files.trashItem", "移入废纸篓")
              }
              aria-label={`${t("written.files.trashItem", "移入废纸篓")} ${entry.name}`}
              onClick={() => requestTrashPaths([entry.relativePath])}
            >
              <Icon name="trash" />
            </button>
          </span>
        </div>,
      );

      if (isDir && !onlyChanged && isExpanded) {
        if (isLoadingDir && !dirEntries[entry.relativePath]) {
          nodes.push(
            <div
              key={`${entry.relativePath}:loading`}
              className="written-file-row is-loading"
              style={{ "--wfile-depth": depth + 1 } as React.CSSProperties}
            >
              <span className="sp-meta">{t("written.files.loading", "正在读取工作区文件…")}</span>
            </div>,
          );
        } else {
          nodes.push(...renderTree(entry.relativePath, depth + 1));
        }
      }
    }
    return nodes;
  };

  const roBadge = readonlyBadgeText(fileData?.readonlyReason, fileData?.kind);

  const dialogs = (
    <>
      <ConfirmDialog
        open={Boolean(pendingDiscard)}
        title={t("written.files.discardTitle", "放弃「{name}」未保存改动？", {
          name: pendingDiscard?.name ?? "",
        })}
        text={t("written.files.discardText", "离开后当前编辑内容将丢失。")}
        confirmLabel={t("written.files.discardAction", "放弃改动")}
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        onCancel={() => setPendingDiscard(null)}
        onConfirm={() => {
          const fn = pendingDiscard?.run;
          setPendingDiscard(null);
          setEditDraft(fileData?.content ?? "");
          setEditMode(false);
          fn?.();
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingTrash)}
        title={
          pendingTrash?.dirtyConfirm
            ? t("written.files.dirtyTrashTitle", "检测到未提交或未推送改动")
            : t("written.files.trashConfirmTitle", "将 {count} 项移入系统废纸篓？", {
                count: pendingTrash?.paths.length ?? 0,
              })
        }
        text={
          pendingTrash?.dirtyConfirm ? (
            <div className="written-files-risk-confirm">
              <p>{t("written.files.dirtyTrashLead", "以下 Git 仓存在尚未提交或推送的内容，仍要移入系统废纸篓吗？")}</p>
              <ul className="written-files-risk-list">
                {pendingTrash.dirtyConfirm.dirtyRepos.map((repo) => (
                  <li key={repo.relativePath} className="written-files-risk-item">
                    <div className="written-files-risk-repo sp-mono">
                      <span>{repo.relativePath}</span>
                      {repo.branch && <span className="written-files-risk-branch">{repo.branch}</span>}
                    </div>
                    <div className="written-files-risk-meta">
                      {repo.dirtyCount > 0 && (
                        <span>
                          {t("written.files.dirtyCount", "{count} 处未提交", { count: repo.dirtyCount })}
                        </span>
                      )}
                      {repo.unpushedCount > 0 && (
                        <span>
                          {t("written.files.unpushedCount", "{count} 未推送", { count: repo.unpushedCount })}
                        </span>
                      )}
                      {!repo.hasUpstream && <span>{t("written.files.noUpstream", "无远程 upstream")}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="written-files-risk-confirm">
              <p>{t("written.files.trashConfirmBody", "所选内容将移入系统废纸篓，可在系统废纸篓中恢复。")}</p>
              {pendingTrash && (
                <ul className="written-files-path-list sp-mono">
                  {pendingTrash.paths.slice(0, 6).map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                  {pendingTrash.paths.length > 6 && <li>+{pendingTrash.paths.length - 6} …</li>}
                </ul>
              )}
            </div>
          )
        }
        confirmLabel={
          pendingTrash?.dirtyConfirm
            ? t("written.files.dirtyTrashAction", "确认移入废纸篓")
            : t("written.files.trashItem", "移入废纸篓")
        }
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        busy={trashing}
        onCancel={() => {
          if (!trashing) setPendingTrash(null);
        }}
        onConfirm={() => void executeTrash()}
      />
    </>
  );

  // Single-column preview / lightweight editor mode (matches DocsPanel narrow-drawer UX)
  if (activePath) {
    const canTrashActive =
      !activeDeleted &&
      !(
        fileData?.readonlyReason === "HIKOO_INTERNAL" ||
        fileData?.readonlyReason === "GIT_INTERNAL" ||
        activePath === ".hikoo" ||
        activePath.startsWith(".hikoo/") ||
        activePath === ".git" ||
        activePath.startsWith(".git/")
      );

    return (
      <div className="written-files-panel" data-workspace-files-panel="">
        <div className="written-files-reader-head">
          <div className="written-files-reader-bar">
            <Button
              size="small"
              variant="quiet"
              onClick={() =>
                guardEditorThen(() => {
                  setActivePath(null);
                  setActiveDeleted(false);
                  setFileData(null);
                  setEditMode(false);
                })
              }
            >
              <Icon name="chevron-left" />
              <span>{t("written.files.backToList", "返回文件树")}</span>
            </Button>

            <div className="written-files-reader-right-actions">
              <Button
                size="small"
                variant="quiet"
                disabled={activeDeleted}
                title={
                  activeDeleted
                    ? t("written.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                    : t("written.files.revealItem", "在访达中显示")
                }
                onClick={() => void handleReveal(activePath)}
              >
                <Icon name="external" />
              </Button>
              <Button
                size="small"
                variant="quiet"
                className="sp-button--danger"
                disabled={!canTrashActive}
                title={
                  activeDeleted
                    ? t("written.files.deletedDisabled", "该文件已在工作区删除（Git 待提交删除）")
                    : canTrashActive
                      ? t("written.files.trashItem", "移入废纸篓")
                      : t("written.files.badgeProtected", "受保护")
                }
                onClick={() => requestTrashPaths([activePath])}
              >
                <Icon name="trash" />
              </Button>
            </div>
          </div>

          <div className="written-files-reader-path sp-mono" title={activePath}>
            {activePath}
          </div>

          <div className="written-files-reader-controls">
            <span className="written-files-reader-meta sp-mono">
              {fileData ? formatByteSize(fileData.size) || "0 B" : ""}
              {fileData?.mtime ? ` · ${formatDocTime(fileData.mtime)}` : ""}
            </span>

            {activeDeleted && <StatusBadge tone="error">D</StatusBadge>}
            {roBadge && <StatusBadge tone="idle">{roBadge}</StatusBadge>}
            {editorDirty && <StatusBadge tone="waiting">{t("written.files.unsaved", "未保存")}</StatusBadge>}

            {!activeDeleted && fileData?.kind === "text" && fileData.editable && !fileData.tooLarge && (
              <div className="written-files-mode-switch" role="group">
                <button
                  type="button"
                  className={`written-files-mode-btn${!editMode ? " is-active" : ""}`}
                  aria-pressed={!editMode}
                  onClick={() => {
                    if (!editMode) return;
                    if (editorDirty) {
                      guardEditorThen(() => {
                        setEditDraft(fileData.content ?? "");
                        setEditMode(false);
                      });
                    } else {
                      setEditMode(false);
                    }
                  }}
                >
                  {t("written.files.modePreview", "预览")}
                </button>
                <button
                  type="button"
                  className={`written-files-mode-btn${editMode ? " is-active" : ""}`}
                  aria-pressed={editMode}
                  onClick={() => {
                    if (editMode) return;
                    setEditDraft(fileData.content ?? "");
                    setEditMode(true);
                  }}
                >
                  {t("written.files.modeEdit", "编辑")}
                </button>
              </div>
            )}

            {editMode && fileData?.editable && (
              <>
                <Button
                  size="small"
                  variant="primary"
                  busy={saving}
                  disabled={!editorDirty || saving}
                  onClick={() => void handleSave()}
                >
                  {saving ? t("written.files.saving", "保存中…") : t("written.files.save", "保存")}
                </Button>
                {editorDirty && (
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={saving}
                    onClick={() => {
                      setEditDraft(fileData.content ?? "");
                    }}
                  >
                    {t("written.files.discard", "放弃")}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="written-files-reader-body paper-scroll-body">
          {activeDeleted ? (
            <EmptyState
              inline
              title={t("written.files.deletedTitle", "该文件已在工作区删除")}
              text={t(
                "written.files.deletedText",
                "该文件已在工作区删除（Git 待提交删除），磁盘上已不存在，无法预览、定位或移入废纸篓。",
              )}
            />
          ) : fileLoading && !fileData ? (
            <EmptyState inline loading loadingText={`${t("written.files.reading", "正在读取文件…")} ${activePath}`} />
          ) : fileError != null ? (
            <ActionableErrorNotice
              error={fileError}
              title={t("written.files.readFailed", "读取文件失败")}
              overrides={WRITTEN_ERROR_OVERRIDES}
              onRetry={() => void openFile(activePath)}
            />
          ) : !fileData ? null : fileData.readonlyReason === "SYMLINK" ? (
            <EmptyState
              inline
              title={t("written.files.symlinkTitle", "符号链接不跟随预览")}
              text={t(
                "written.files.symlinkText",
                "为防止越界读取工作区外文件，符号链接暂不支持在线预览，可在访达中定位查看。",
              )}
              actions={
                <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                  {t("written.files.revealItem", "在访达中显示")}
                </Button>
              }
            />
          ) : fileData.kind === "binary" ? (
            <EmptyState
              inline
              title={t("written.files.binaryTitle", "二进制文件暂不支持预览")}
              text={t("written.files.binaryText", "大小为 {size}，可在系统文件管理器中打开。", {
                size: formatByteSize(fileData.size) || "0 B",
              })}
              actions={
                <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                  {t("written.files.revealItem", "在访达中显示")}
                </Button>
              }
            />
          ) : fileData.kind === "image" ? (
            fileData.imageTooLarge || !fileData.imageDataUrl ? (
              <EmptyState
                inline
                title={t("written.files.imageTooLargeTitle", "图片超过 10 MiB 预览上限")}
                text={t("written.files.binaryText", "大小为 {size}，可在系统文件管理器中打开。", {
                  size: formatByteSize(fileData.size) || "0 B",
                })}
                actions={
                  <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                    {t("written.files.revealItem", "在访达中显示")}
                  </Button>
                }
              />
            ) : (
              <div className="written-files-image-stage">
                <img src={fileData.imageDataUrl} alt={fileData.name} className="written-files-image" />
              </div>
            )
          ) : fileData.tooLarge ? (
            <EmptyState
              inline
              title={t("written.files.tooLargeTitle", "文件超过 512 KiB")}
              text={t("written.files.tooLargeText", "大小为 {size}，建议在系统文件管理器中打开查看或编辑。", {
                size: formatByteSize(fileData.size) || "0 B",
              })}
              actions={
                <Button size="small" variant="primary" onClick={() => void handleReveal(activePath)}>
                  {t("written.files.revealItem", "在访达中显示")}
                </Button>
              }
            />
          ) : editMode && fileData.editable ? (
            <textarea
              className="written-files-editor sp-mono"
              value={editDraft}
              spellCheck={false}
              aria-label={activePath}
              onChange={(e) => setEditDraft(e.target.value)}
            />
          ) : !(fileData.content ?? "") ? (
            <span className="sp-meta">{t("written.files.emptyFile", "（空文件）")}</span>
          ) : fileData.isMarkdown ? (
            <MarkdownContent variant="doc" className="written-md" text={fileData.content ?? ""} />
          ) : (
            <pre className="written-files-code sp-mono">
              <code>{fileData.content}</code>
            </pre>
          )}
        </div>

        {dialogs}
      </div>
    );
  }

  const rootEntries = dirEntries[""] ?? [];
  const totalBytesText =
    rootData?.totalBytes !== undefined ? formatByteSize(rootData.totalBytes, rootData.totalBytesPartial) : "";

  return (
    <div className="written-files-panel" data-workspace-files-panel="">
      <div className="written-files-toolbar">
        <div className="written-files-toolbar-row">
          <button
            type="button"
            className={`written-files-pill${onlyChanged ? " is-active" : ""}`}
            aria-pressed={onlyChanged}
            onClick={() => {
              const next = !onlyChanged;
              setOnlyChanged(next);
              void loadDirectory(workspaceId, "", { showHidden, onlyChanged: next });
            }}
          >
            {t("written.files.onlyChanged", "仅看改动")}
          </button>

          <button
            type="button"
            className={`written-files-pill${showHidden ? " is-active" : ""}`}
            aria-pressed={showHidden}
            onClick={() => {
              const next = !showHidden;
              setShowHidden(next);
              void reloadAll({ showHidden: next, onlyChanged, keepExpanded: true });
            }}
          >
            {rootData && rootData.hiddenCount > 0 && !showHidden
              ? t("written.files.showHiddenCount", "隐藏 ({count})", { count: rootData.hiddenCount })
              : t("written.files.showHidden", "显示隐藏")}
          </button>

          {rootData?.hasDocsDir && (
            <button
              type="button"
              className="written-files-pill"
              onClick={() => void handleJumpDocs()}
            >
              {t("written.files.jumpDocs", "定位 docs/")}
            </button>
          )}

          <div className="written-files-toolbar-end">
            <Button
              size="small"
              variant="quiet"
              title={t("written.files.revealItem", "在访达中显示")}
              onClick={() => void handleReveal()}
            >
              <Icon name="external" />
            </Button>
            <Button
              size="small"
              variant="quiet"
              busy={rootLoading}
              title={t("written.action.refresh", "刷新")}
              onClick={() => void reloadAll({ keepExpanded: true })}
            >
              <Icon name="refresh" />
            </Button>
          </div>
        </div>

        {(totalBytesText || onOpenCleanup) && (
          <div className="written-files-subbar">
            {totalBytesText && <span className="written-files-total sp-mono">{totalBytesText}</span>}
            {onOpenCleanup && (
              <button
                type="button"
                className="written-files-cleanup-link"
                onClick={onOpenCleanup}
              >
                {t("written.files.openLibraryCleanup", "去友AI之馆清理 ↗")}
              </button>
            )}
          </div>
        )}

        <div className="written-files-boundary-hint" data-workspace-boundary-hint="">
          <span>
            {t(
              "written.files.boundaryHint",
              "成员仅可写入本工作区及名下 worktree；方案、评审与交付文档统一沉淀在共享 docs/。",
            )}
          </span>
        </div>
      </div>

      <div ref={listRef} className="written-files-tree paper-scroll-body" role="tree">
        {rootError != null && !rootData ? (
          <div className="written-files-pad">
            <ActionableErrorNotice
              error={rootError}
              title={t("written.files.loadFailed", "读取目录失败")}
              overrides={WRITTEN_ERROR_OVERRIDES}
              onRetry={() => void reloadAll()}
            />
          </div>
        ) : rootLoading && rootEntries.length === 0 ? (
          <div className="written-files-pad">
            <EmptyState inline loading loadingText={t("written.files.loading", "正在读取工作区文件…")} />
          </div>
        ) : rootEntries.length === 0 ? (
          <div className="written-files-pad">
            <EmptyState
              inline
              title={
                onlyChanged
                  ? t("written.files.emptyChanged", "暂无改动或最近修改文件")
                  : t("written.files.emptyDir", "工作区目录为空")
              }
            />
          </div>
        ) : (
          <>
            <div className="written-files-tree-list">{renderTree("", 0)}</div>
            {rootData?.truncated && (
              <div className="written-files-truncated sp-meta">
                {t("written.files.truncatedHint", "目录项较多，已按安全预算截断展示。")}
              </div>
            )}
          </>
        )}
      </div>

      {dialogs}
    </div>
  );
});
