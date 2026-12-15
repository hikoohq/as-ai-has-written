export interface PersistedDraftQuote {
  localId: string;
  messageId: string;
  seq?: number;
  author?: string;
  excerpt: string;
  note?: string;
  prefix?: string;
  suffix?: string;
  whole?: boolean;
  sourceFrom?: string;
}

export interface ChatDraft {
  text: string;
  mentions: string[];
  sendAsWhole?: boolean;
}

const activeSendingDrafts = new Set<string>();
const sendingListeners = new Set<() => void>();
let sendingVersion = 0;

function readStorage(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or restricted storage errors.
  }
}

export function subscribeSending(listener: () => void): () => void {
  sendingListeners.add(listener);
  return () => sendingListeners.delete(listener);
}

export function getSendingVersion(): number {
  return sendingVersion;
}

export function isDraftSending(key: string): boolean {
  return activeSendingDrafts.has(key);
}

export function setDraftSending(key: string, busy: boolean): void {
  if (busy) activeSendingDrafts.add(key);
  else activeSendingDrafts.delete(key);
  sendingVersion++;
  for (const listener of sendingListeners) listener();
}

export function readChatDraft(wsId: string): ChatDraft {
  const raw = readStorage(`draft:${wsId}`);
  if (!raw) return { text: "", mentions: [], sendAsWhole: false };
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; mentions?: unknown; sendAsWhole?: unknown } | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (typeof parsed.text === "string" || Array.isArray(parsed.mentions))
    ) {
      return {
        text: typeof parsed.text === "string" ? parsed.text : "",
        mentions: Array.isArray(parsed.mentions)
          ? parsed.mentions.filter((v): v is string => typeof v === "string")
          : [],
        sendAsWhole: parsed.sendAsWhole === true,
      };
    }
  } catch {
    // Plain-text fallback
  }
  return { text: raw, mentions: [], sendAsWhole: false };
}

export function saveChatDraft(wsId: string, text: string, mentions: string[], sendAsWhole = false): void {
  const key = `draft:${wsId}`;
  if (text || mentions.length > 0) {
    writeStorage(key, JSON.stringify({ text, mentions, ...(sendAsWhole ? { sendAsWhole: true } : {}) }));
  } else {
    writeStorage(key, "");
  }
}

export function readSteerDraft(wsId: string, memberId: string): string {
  return readStorage(`steer-draft:${wsId}:${memberId}`) ?? "";
}

export function saveSteerDraft(wsId: string, memberId: string, value: string): void {
  writeStorage(`steer-draft:${wsId}:${memberId}`, value);
}

export function readSecretaryDraft(secretaryId: string): string {
  return readStorage(`secretary-draft:${secretaryId}`) ?? "";
}

export function saveSecretaryDraft(secretaryId: string, value: string): void {
  writeStorage(`secretary-draft:${secretaryId}`, value);
}

export function readRelayDraft(wsId: string, threadId: string): string {
  return readStorage(`relay-draft:${wsId}:${threadId}`) ?? "";
}

export function saveRelayDraft(wsId: string, threadId: string, value: string): void {
  writeStorage(`relay-draft:${wsId}:${threadId}`, value);
}

export function readDirectDraft(wsId: string, memberId: string): string {
  return readStorage(`direct-draft:${wsId}:${memberId}`) ?? "";
}

export function saveDirectDraft(wsId: string, memberId: string, value: string): void {
  writeStorage(`direct-draft:${wsId}:${memberId}`, value);
}

function isValidDraftQuote(raw: unknown): raw is PersistedDraftQuote {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.localId === "string" &&
    item.localId.length > 0 &&
    typeof item.messageId === "string" &&
    item.messageId.length > 0 &&
    typeof item.excerpt === "string" &&
    item.excerpt.length > 0
  );
}

export function readQuoteDraft(scopeKey: string): PersistedDraftQuote[] {
  const raw = readStorage(`quote-draft:${scopeKey}`);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidDraftQuote);
  } catch {
    return [];
  }
}

export function saveQuoteDraft(scopeKey: string, items: readonly PersistedDraftQuote[]): void {
  const key = `quote-draft:${scopeKey}`;
  if (items.length > 0) writeStorage(key, JSON.stringify(items));
  else writeStorage(key, "");
}

export interface DraftPrefillNotice {
  key: string;
  text: string;
  clearMentions?: boolean;
}

type DraftPrefillListener = (notice: DraftPrefillNotice) => void;
const draftPrefillListeners = new Set<DraftPrefillListener>();

export function subscribeDraftPrefill(listener: DraftPrefillListener): () => void {
  draftPrefillListeners.add(listener);
  return () => draftPrefillListeners.delete(listener);
}

function emitDraftPrefill(notice: DraftPrefillNotice): void {
  for (const listener of draftPrefillListeners) listener(notice);
}

export function prefillSecretaryDraft(secretaryId: string, text: string): void {
  const trimmed = text.trim();
  if (!secretaryId || !trimmed) return;
  saveSecretaryDraft(secretaryId, trimmed);
  emitDraftPrefill({ key: `secretary:${secretaryId}`, text: trimmed });
}

export function prefillChatDraft(wsId: string, text: string, opts?: { clearMentions?: boolean }): void {
  const trimmed = text.trim();
  if (!wsId || !trimmed) return;
  if (opts?.clearMentions) {
    saveChatDraft(wsId, trimmed, [], false);
    emitDraftPrefill({ key: `chat:${wsId}`, text: trimmed, clearMentions: true });
    return;
  }
  const existing = readChatDraft(wsId);
  saveChatDraft(wsId, trimmed, existing.mentions, existing.sendAsWhole);
  emitDraftPrefill({ key: `chat:${wsId}`, text: trimmed });
}

export function defaultSecretaryFirstTask(name?: string): string {
  const label = name?.trim() || "新秘书";
  return `你好，请先简要介绍你的岗位职责与协作方式，然后帮我梳理今天最重要的 3 件事并给出执行建议。（${label}首条任务）`;
}

export function defaultGroupFirstTask(name?: string): string {
  const label = name?.trim() || "本项目组";
  return `各位好，我们先做一次快速开场对齐：请各自简要说明你在「${label}」中的分工边界，并由负责人给出首轮推进步骤。`;
}
