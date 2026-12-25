import { t } from "./i18n.js";

export const SECRETARY_REPLY_COMPLETED_EVENT = "hikoo.as-ai-has-written.secretary.replyCompleted" as const;

export interface SecretaryReplyCompletedPayload {
  secretaryId: string;
  secretaryName?: string;
  messageId?: string;
  seq?: number;
  text?: string;
  autoPatrolRoutine?: boolean;
}

export interface SecretaryNotifyPreferences {
  secretaryCompleteSound?: boolean;
  secretaryCompleteNotification?: boolean;
  secretaryNotifyOnlyWhenUnfocused?: boolean;
  secretaryNotifySkipAutoPatrol?: boolean;
}

export interface WindowFocusStateSnapshot {
  focused: boolean;
  visible: boolean;
  viewVisible?: boolean;
  activeBookmark?: string;
}

export interface SecretaryNotifyDecision {
  playSound: boolean;
  sendNotification: boolean;
  skipReason?: "disabled" | "auto-patrol" | "focused-same-secretary";
}

const UNSAFE_NOTIFICATION_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\s]+/g;

function truncateUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let out = "";
  for (const ch of Array.from(text)) {
    if (out.length + ch.length > maxUnits - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export function formatSecretaryNotificationTitle(rawTitle: string | undefined, fallback: string, maxChars = 80): string {
  const limit = Math.max(4, Math.floor(maxChars));
  const cleaned = typeof rawTitle === "string" ? rawTitle.replace(UNSAFE_NOTIFICATION_CHARS, " ").trim() : "";
  const chosen = cleaned || fallback.replace(UNSAFE_NOTIFICATION_CHARS, " ").trim() || "Secretary";
  return truncateUtf16Safe(chosen, limit);
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])(\*|_)([^*_\s][^*_]*?)\2(?=[\s).,!?;:]|$)/g, "$1$3")
    .replace(UNSAFE_NOTIFICATION_CHARS, " ")
    .trim();
}

/**
 * Extracts a clean, single-line plain-text summary from a secretary reply for OS native notifications.
 * Strips common Markdown noise and truncates safely by Unicode code points.
 */
export function formatSecretaryNotificationBody(rawText: string | undefined, maxChars = 100): string {
  const limit = Math.max(8, Math.floor(maxChars));
  const raw = typeof rawText === "string" ? rawText.replace(/\r\n?/g, "\n") : "";
  let firstClean = "";
  let inFence = false;
  for (const rawLine of raw.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    const strippedLine = inFence
      ? trimmed
      : trimmed
          .replace(/^#{1,6}\s+/, "")
          .replace(/^>\s?/, "")
          .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
          .replace(/^[-*_]{3,}$/, "");
    const clean = stripInlineMarkdown(strippedLine);
    if (clean) {
      firstClean = clean;
      break;
    }
  }
  if (!firstClean) {
    return truncateUtf16Safe(
      t("written.sec.notify.attachmentFallback", "[图片/附件回复]").replace(UNSAFE_NOTIFICATION_CHARS, " ").trim(),
      Math.min(limit, 120),
    );
  }
  return truncateUtf16Safe(firstClean, Math.min(limit, 120));
}

/**
 * Pure anti-disturbance decision matrix for secretary reply completion reminders.
 * Missing preference fields default to `true` for backwards compatibility with legacy configs.
 */
export function evaluateSecretaryNotifyDecision(input: {
  payload: SecretaryReplyCompletedPayload;
  preferences?: SecretaryNotifyPreferences | null;
  focusState: WindowFocusStateSnapshot;
  activeSection: string;
  selectedSecretaryId: string | null;
  detailVisible?: boolean;
}): SecretaryNotifyDecision {
  const soundEnabled = input.preferences?.secretaryCompleteSound !== false;
  const notifyEnabled = input.preferences?.secretaryCompleteNotification !== false;
  const onlyWhenUnfocused = input.preferences?.secretaryNotifyOnlyWhenUnfocused !== false;
  const skipAutoPatrol = input.preferences?.secretaryNotifySkipAutoPatrol !== false;

  if (!soundEnabled && !notifyEnabled) {
    return { playSound: false, sendNotification: false, skipReason: "disabled" };
  }
  if (skipAutoPatrol && input.payload.autoPatrolRoutine === true) {
    return { playSound: false, sendNotification: false, skipReason: "auto-patrol" };
  }
  const viewingSameSecretary = Boolean(
    input.focusState.focused &&
      input.focusState.visible &&
      input.focusState.viewVisible !== false &&
      input.activeSection === "chat" &&
      input.detailVisible !== false &&
      input.selectedSecretaryId &&
      input.selectedSecretaryId === input.payload.secretaryId,
  );
  if (onlyWhenUnfocused && viewingSameSecretary) {
    return { playSound: false, sendNotification: false, skipReason: "focused-same-secretary" };
  }
  return {
    playSound: soundEnabled,
    sendNotification: notifyEnabled,
  };
}

export interface SecretaryReplyDeduper {
  markIfNew(payload: Pick<SecretaryReplyCompletedPayload, "secretaryId" | "messageId" | "seq">): boolean;
  clear(): void;
}

export function createSecretaryReplyDeduper(maxEntries = 200): SecretaryReplyDeduper {
  const seen = new Set<string>();
  return {
    markIfNew(payload) {
      const secId = payload.secretaryId?.trim();
      if (!secId) return false;
      const msgId = typeof payload.messageId === "string" ? payload.messageId.trim() : "";
      const key = msgId
        ? `${secId}:id:${msgId}`
        : typeof payload.seq === "number" && Number.isFinite(payload.seq)
          ? `${secId}:seq:${payload.seq}`
          : null;
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      while (seen.size > maxEntries) {
        const oldest = seen.values().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return true;
    },
    clear() {
      seen.clear();
    },
  };
}
