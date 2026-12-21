import { t } from "./i18n.js";
import type {
  WorkspaceDirtyGitConfirmation,
  WorkspaceDirtyRepoDetail,
  WorkspaceFileReadResponse,
  WorkspaceFileReadonlyReason,
} from "./types.js";
import { formatWrittenError } from "./written-errors.js";

export function getDetailCode(err: unknown): string {
  const details = (err as { details?: Record<string, unknown> } | null | undefined)?.details;
  return typeof details?.code === "string" ? details.code : "";
}

export function isWorkspaceFileNotFoundError(err: unknown): boolean {
  const detailCode = getDetailCode(err);
  if (detailCode === "WORKSPACE_FILE_NOT_FOUND" || detailCode === "FILE_NOT_FOUND") return true;
  const topCode = (err as { code?: unknown } | null | undefined)?.code;
  return topCode === "NOT_FOUND";
}

export function parseDirtyConfirm(err: unknown): WorkspaceDirtyGitConfirmation | null {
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

export function formatFileError(err: unknown, context: "general" | "save" = "general"): string {
  const code = getDetailCode(err);
  if (code === "FILE_CONFLICT") {
    return t("written.files.errConflict", "文件已在外部被修改，请刷新最新内容后再保存。");
  }
  if (context === "save" && (code === "WORKSPACE_FILE_NOT_FOUND" || isWorkspaceFileNotFoundError(err))) {
    return t("written.files.errMissingOnSave", "原文件已被移动或删除，请先复制保留当前内容再刷新。");
  }
  if (code === "WORKSPACE_FILE_NOT_FOUND") {
    return formatWrittenError({ code: "NOT_FOUND", message: (err as { message?: string } | null)?.message ?? "" });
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

export function localizeSkipReason(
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

export function readonlyBadgeText(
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

export function splitEntryPath(relativePath: string): { fileName: string; dirPath: string } {
  const idx = relativePath.lastIndexOf("/");
  if (idx < 0) return { fileName: relativePath, dirPath: "" };
  return { fileName: relativePath.slice(idx + 1), dirPath: relativePath.slice(0, idx) };
}

export function matchesDeleted(filePath: string, deletedPaths: readonly string[]): boolean {
  return deletedPaths.some((p) => filePath === p || filePath.startsWith(`${p}/`));
}

export function gitStatusTone(status?: string): "ok" | "waiting" | "info" | "error" | "idle" {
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

export function gitStatusTooltip(status?: string): string | undefined {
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
