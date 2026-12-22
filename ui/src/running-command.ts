import { parsePrivateSlashCommand, type PrivateCommandMode } from "../../src/native-command-policy.js";
import { t } from "./i18n.js";

/**
 * Extracts the normalized slash command name (without leading `/`) when a submission
 * enters the slash command execution branch (`commandMode !== "text"`).
 */
export function resolveRunningSlashCommand(
  text: string,
  commandMode?: PrivateCommandMode,
): string | null {
  if (commandMode === "text") return null;
  const parsed = parsePrivateSlashCommand(text);
  return parsed?.name || null;
}

/**
 * Formats the bilingual in-progress status bar label for any slash command.
 */
export function formatRunningCommandLabel(command: string): string {
  const normalized = command.replace(/^\/+/, "").trim();
  const lower = normalized.toLowerCase();
  if (lower === "compact") {
    return t("written.slash.runningCompact", "正在压缩上下文…");
  }
  if (lower === "handoff") {
    return t("written.slash.runningHandoff", "正在生成交接摘要…");
  }
  return t("written.slash.runningOther", "正在执行 /{cmd}…", { cmd: normalized });
}

/**
 * Formats a concise header activity badge label for a running slash command.
 */
export function formatRunningCommandBadgeLabel(command: string): string {
  const lower = command.replace(/^\/+/, "").trim().toLowerCase();
  if (lower === "handoff") {
    return t("written.relay.header.summarizing", "交接摘要中");
  }
  if (lower === "compact") {
    return t("written.slash.badgeCompacting", "压缩上下文中");
  }
  return t("written.slash.badgeRunning", "执行命令中");
}
