import {
  SECRETARY_REPLY_COMPLETED_EVENT,
  formatSecretaryNotificationBody as formatContractSecretaryNotificationBody,
  formatSecretaryNotificationTitle as formatContractSecretaryNotificationTitle,
} from "@hikoo-core/ai-law-contracts";
import { t } from "./i18n.js";

export { SECRETARY_REPLY_COMPLETED_EVENT };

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

export function formatSecretaryNotificationTitle(
  rawTitle: string | undefined,
  fallback: string,
  maxChars = 80,
): string {
  return formatContractSecretaryNotificationTitle(rawTitle, fallback, maxChars);
}

/**
 * Extracts a clean, single-line plain-text summary from a secretary reply for OS native notifications.
 * Delegates to the shared `@hikoo-core/ai-law-contracts` sanitizer so cold and hot paths stay identical.
 */
export function formatSecretaryNotificationBody(rawText: string | undefined, maxChars = 100): string {
  const fallback = t("written.sec.notify.attachmentFallback", "[图片/附件回复]");
  return formatContractSecretaryNotificationBody(rawText, fallback, maxChars);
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
