import type { UnreportedTurnNotice } from "../../src/live-turns.js";
import {
  classifyGroupSystemNotice,
  classifySecretarySystemNotice,
  LEGACY_PATROL_JSON_RE,
  resolveGroupNoticeHideCategory,
  resolveSecretaryNoticeHideCategory,
  SYSTEM_NOTICE_HIDE_CATEGORIES,
  type GroupDeliveryHint,
  type GroupNoticeInput,
  type SecretaryNoticeInput,
  type SystemNoticeHideCategory,
} from "./system-notice-tiers.js";

export { LEGACY_PATROL_JSON_RE, SYSTEM_NOTICE_HIDE_CATEGORIES, type SystemNoticeHideCategory };

export const HIDDEN_DELIVERY_REASONS = new Set([
  "IDLE_REMINDER_CANCELLED",
  "空闲周期已结束，提醒取消。",
  "USER_QUEUE_CANCELLED",
]);
export const NON_RETRYABLE_DELIVERY_REASONS = new Set([...HIDDEN_DELIVERY_REASONS, "MEMBER_DISABLED", "STEER_TURN_ENDED", "STEER_UNSUPPORTED"]);
export const isUncertainDelivery = (del: { xTurnId?: string; reason?: string }): boolean =>
  Boolean(del.xTurnId) || Boolean(del.reason?.endsWith(": 无法确认送达")) || del.reason === "Turn interrupted.";
export const deliveryResendButtonLabel = (uncertain: boolean): string => (uncertain ? "核实后重发…" : "重新发送…");

export type DeliveryBadgeTone = "ok" | "waiting" | "working" | "error";

export function resolveDeliveryStatusInfo(
  delivery: { status: string; reason?: string; to: string; xTurnId?: string; messageId?: string },
  memberName: string,
  sendingSet: ReadonlySet<string>,
  steeringSet: ReadonlySet<string>,
  opts?: { queuePosition?: number; isActive?: boolean },
): { tone: DeliveryBadgeTone; label: string; canResend: boolean } {
  if (delivery.status === "delivered") {
    if (delivery.reason === "STEER_INJECTED") return { tone: "ok", label: `${memberName} 实时引导已注入`, canResend: false };
    if (delivery.reason === "STEER_QUEUED") return { tone: "ok", label: `${memberName} 实时引导已排队`, canResend: false };
    if (opts?.isActive) return { tone: "working", label: `${memberName} 正在回复`, canResend: false };
    return { tone: "ok", label: `${memberName} 已送达`, canResend: false };
  }
  if (delivery.status === "queued") {
    if (opts?.queuePosition !== undefined && opts.queuePosition > 0) {
      return { tone: "waiting", label: `${memberName} 排队中 #${opts.queuePosition}`, canResend: false };
    }
    return { tone: "waiting", label: `${memberName} 排队中`, canResend: false };
  }
  if (delivery.status === "unverified") {
    if (opts?.isActive) {
      return { tone: "working", label: `${memberName} 正在回复`, canResend: false };
    }
    const active =
      (delivery.reason === "SENDING" && sendingSet.has(delivery.to)) ||
      (delivery.reason === "STEER_SENDING" && steeringSet.has(delivery.to));
    if (active) {
      return {
        tone: "working",
        label: delivery.reason === "STEER_SENDING" ? `${memberName} 实时引导中…` : `${memberName} 正在回复`,
        canResend: false,
      };
    }
    return { tone: "waiting", label: `${memberName} 待核实`, canResend: true };
  }
  if (delivery.status === "failed" && isUncertainDelivery(delivery)) {
    return { tone: "waiting", label: `${memberName} 待核实`, canResend: false };
  }
  return { tone: "error", label: `${memberName} 未送达`, canResend: false };
}

export function isDeliveryRetryable(
  delivery: { status: string; reason?: string },
  messageKind?: string,
): boolean {
  return (
    delivery.status === "failed" &&
    messageKind !== "steer" &&
    (!delivery.reason || !NON_RETRYABLE_DELIVERY_REASONS.has(delivery.reason))
  );
}

export function canConfirmResendDelivery(
  delivery: { status: string; reason?: string; xTurnId?: string },
  messageKind: string | undefined,
  infoCanResend: boolean,
): boolean {
  if (infoCanResend) return true;
  const uncertain = delivery.status === "unverified" || (delivery.status === "failed" && isUncertainDelivery(delivery));
  return isDeliveryRetryable(delivery, messageKind) && uncertain;
}

const DELIVERY_REASON_LABELS: Readonly<Record<string, string>> = {
  STEER_TURN_ENDED: "目标成员当前回合已结束，未能实时引导",
  STEER_UNVERIFIED: "实时引导回执未确认，请先确认成员是否已收到，再决定是否核实后重发",
  STEER_BRIDGE_UNCONFIRMED: "实时引导通道未确认送达，请先核实成员是否收到",
  STEER_UNSUPPORTED: "该成员当前使用的工具暂不支持实时引导",
  STEER_STATE_UNKNOWN: "无法确认成员当前运行状态",
  TIMEOUT: "等待回执超时，无法确认是否已送达，请先核实成员会话后再决定是否重发",
  DELIVERY_UNVERIFIED: "无法确认是否已送达，请先核实成员会话后再决定是否重发",
  MEMBER_DISABLED: "该成员已停用，未执行投递",
  SCHEDULED_TASK: "定时任务投递失败",
  QUOTA_EXHAUSTED: "该成员当前额度已耗尽，请更换身份或等待额度恢复",
  LOGIN_REQUIRED: "该成员尚未完成登录认证，请先前往「身份」完成登录",
  CONNECTION_REFUSED: "本机服务未响应，未能建立连接，请检查对应应用状态后重试",
  ECONNREFUSED: "本机服务未响应，未能建立连接，请检查对应应用状态后重试",
  UNAVAILABLE: "对应服务暂不可用，请检查成员状态后重试",
  INTERNAL: "投递过程中出现未知异常，请检查成员状态后重试",
};

const DELIVERY_CODE_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const DELIVERY_CJK_RE = /[\u4e00-\u9fff]/;

export function formatFriendlyDeliveryReason(reason: string, uncertain = false): string {
  const trimmed = reason.trim();
  if (!trimmed) return "";
  if (Object.hasOwn(DELIVERY_REASON_LABELS, trimmed)) return DELIVERY_REASON_LABELS[trimmed];
  if (trimmed === "Turn interrupted.") {
    return "成员当前回合已中断，无法确认是否已完整处理，请先核实成员会话";
  }
  const unconfirmedSuffix = ": 无法确认送达";
  if (trimmed.endsWith(unconfirmedSuffix)) {
    const prefix = trimmed.slice(0, -unconfirmedSuffix.length).trim();
    if (prefix === "STEER_BRIDGE_UNCONFIRMED") return DELIVERY_REASON_LABELS.STEER_BRIDGE_UNCONFIRMED;
    if (prefix === "TIMEOUT") return DELIVERY_REASON_LABELS.TIMEOUT;
    return DELIVERY_REASON_LABELS.DELIVERY_UNVERIFIED;
  }
  if (uncertain && (DELIVERY_CODE_RE.test(trimmed) || !DELIVERY_CJK_RE.test(trimmed))) {
    return DELIVERY_REASON_LABELS.DELIVERY_UNVERIFIED;
  }
  return trimmed;
}
export const reconcileSavedDraft = <T>(current: T, submittedBase: T, saved: T, isEqual: (a: T, b: T) => boolean): T => (isEqual(current, submittedBase) ? saved : current);

export function authorSnapshotEngineTag(author: string, snapshot?: { targetId?: string }): string | null {
  const target = snapshot?.targetId?.trim();
  if (!target) return null;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return norm(target) && norm(author).includes(norm(target)) ? null : target;
}

export function messageSenderKey(msg: {
  from: string;
  xSecretary?: { id?: string; name?: string; identity?: string; harnessId?: string };
  xAuthorSnapshot?: { name?: string; identity?: string; harnessId?: string; targetId?: string };
}): string {
  if (msg.from === "secretary") {
    const sec = msg.xSecretary;
    const identityKey = sec?.identity || sec?.harnessId || "";
    return `secretary:${sec?.id ?? ""}:${sec?.name ?? "sec"}:${identityKey}`;
  }
  if (msg.from === "user" || msg.from === "system") return msg.from;
  const snap = msg.xAuthorSnapshot;
  const identityKey = snap?.identity || snap?.harnessId || "";
  return `${msg.from}:${snap?.name ?? ""}:${identityKey}:${snap?.targetId ?? ""}`;
}

export const HIDE_SYSTEM_NOTICES_STORAGE_KEY = "written.hide-system-notices";
export const HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY = "written.hidden-system-notice-categories";
export const DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES: readonly SystemNoticeHideCategory[] = ["routine"];

const VALID_HIDE_CATEGORY_SET = new Set<string>(SYSTEM_NOTICE_HIDE_CATEGORIES);

type StorageLike = Pick<Storage, "getItem" | "setItem">;
type Listener = (hidden: boolean) => void;
type CategoryListener = (categories: SystemNoticeHideCategory[]) => void;

const listeners = new Set<Listener>();
const categoryListeners = new Set<CategoryListener>();
let boundWindow: Window | null = null;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function normalizeHiddenSystemNoticeCategories(raw: unknown): SystemNoticeHideCategory[] {
  if (!Array.isArray(raw)) return [];
  const chosen = new Set<SystemNoticeHideCategory>();
  for (const item of raw) {
    if (typeof item === "string" && VALID_HIDE_CATEGORY_SET.has(item)) {
      chosen.add(item as SystemNoticeHideCategory);
    }
  }
  return SYSTEM_NOTICE_HIDE_CATEGORIES.filter((cat) => chosen.has(cat));
}

export function readHideSystemNotices(storage: Pick<Storage, "getItem"> | null = defaultStorage()): boolean {
  if (!storage) return true;
  try {
    const raw = storage.getItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

export function readHiddenSystemNoticeCategories(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): SystemNoticeHideCategory[] {
  if (!storage) return [...DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES];
  try {
    const rawCategories = storage.getItem(HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY);
    if (rawCategories !== null) {
      try {
        const parsed: unknown = JSON.parse(rawCategories);
        if (Array.isArray(parsed)) return normalizeHiddenSystemNoticeCategories(parsed);
      } catch {
        // Malformed JSON falls back smoothly to legacy boolean preference.
      }
    }
    return readHideSystemNotices(storage) ? [...DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES] : [];
  } catch {
    return [...DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES];
  }
}

export function writeHideSystemNotices(hidden: boolean, storage: Pick<Storage, "setItem"> | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, hidden ? "1" : "0");
  } catch {
    // Ignore storage quota / security errors.
  }
}

export function writeHiddenSystemNoticeCategories(
  categories: readonly SystemNoticeHideCategory[],
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): SystemNoticeHideCategory[] {
  const normalized = normalizeHiddenSystemNoticeCategories(categories);
  if (!storage) return normalized;
  try {
    storage.setItem(HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY, JSON.stringify(normalized));
    storage.setItem(HIDE_SYSTEM_NOTICES_STORAGE_KEY, normalized.length > 0 ? "1" : "0");
  } catch {
    // Ignore storage quota / security errors.
  }
  return normalized;
}

function emitHideSystemNotices(hidden: boolean): void {
  for (const listener of listeners) {
    try {
      listener(hidden);
    } catch {
      // Isolate listener errors.
    }
  }
}

function emitHiddenSystemNoticeCategories(categories: SystemNoticeHideCategory[]): void {
  for (const listener of categoryListeners) {
    try {
      listener([...categories]);
    } catch {
      // Isolate listener errors.
    }
  }
}

function ensureStorageListener(): void {
  if (typeof window === "undefined" || boundWindow === window || typeof window.addEventListener !== "function") return;
  boundWindow = window;
  window.addEventListener("storage", (event) => {
    if (
      event.key !== HIDE_SYSTEM_NOTICES_STORAGE_KEY &&
      event.key !== HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY &&
      event.key !== null
    ) {
      return;
    }
    emitHideSystemNotices(readHideSystemNotices());
    emitHiddenSystemNoticeCategories(readHiddenSystemNoticeCategories());
  });
}

export function setHideSystemNotices(hidden: boolean): void {
  const storage = defaultStorage();
  writeHideSystemNotices(hidden, storage);
  let nextCategories: SystemNoticeHideCategory[];
  if (storage && storage.getItem(HIDDEN_SYSTEM_NOTICE_CATEGORIES_STORAGE_KEY) !== null) {
    const current = readHiddenSystemNoticeCategories(storage);
    nextCategories = hidden
      ? normalizeHiddenSystemNoticeCategories([...current, "routine"])
      : [];
    writeHiddenSystemNoticeCategories(nextCategories, storage);
  } else {
    nextCategories = hidden ? [...DEFAULT_HIDDEN_SYSTEM_NOTICE_CATEGORIES] : [];
  }
  emitHideSystemNotices(hidden);
  emitHiddenSystemNoticeCategories(nextCategories);
}

export function setHiddenSystemNoticeCategories(categories: readonly SystemNoticeHideCategory[]): SystemNoticeHideCategory[] {
  const normalized = writeHiddenSystemNoticeCategories(categories);
  emitHiddenSystemNoticeCategories(normalized);
  emitHideSystemNotices(normalized.length > 0);
  return normalized;
}

export function toggleHiddenSystemNoticeCategory(category: SystemNoticeHideCategory): SystemNoticeHideCategory[] {
  const current = readHiddenSystemNoticeCategories();
  const next = current.includes(category)
    ? current.filter((item) => item !== category)
    : [...current, category];
  return setHiddenSystemNoticeCategories(next);
}

export function hideSystemNoticeCategory(category: SystemNoticeHideCategory): SystemNoticeHideCategory[] {
  const current = readHiddenSystemNoticeCategories();
  if (current.includes(category)) return current;
  return setHiddenSystemNoticeCategories([...current, category]);
}

export function subscribeHideSystemNotices(listener: Listener): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeHiddenSystemNoticeCategories(listener: CategoryListener): () => void {
  ensureStorageListener();
  categoryListeners.add(listener);
  return () => {
    categoryListeners.delete(listener);
  };
}

export function getSecretarySystemNoticeHideCategory(msg: SecretaryNoticeInput): SystemNoticeHideCategory | null {
  return resolveSecretaryNoticeHideCategory(classifySecretarySystemNotice(msg));
}

export function getGroupSystemNoticeHideCategory(
  msg: GroupNoticeInput,
  deliveries?: readonly GroupDeliveryHint[],
): SystemNoticeHideCategory | null {
  return resolveGroupNoticeHideCategory(classifyGroupSystemNotice(msg, deliveries), msg.text);
}

export function isSecretarySystemNoticeHidden(
  msg: SecretaryNoticeInput,
  hiddenCategories: ReadonlySet<SystemNoticeHideCategory> | readonly SystemNoticeHideCategory[],
): boolean {
  const cat = getSecretarySystemNoticeHideCategory(msg);
  if (!cat) return false;
  return "has" in hiddenCategories ? hiddenCategories.has(cat) : hiddenCategories.includes(cat);
}

export function isGroupSystemNoticeHidden(
  msg: GroupNoticeInput,
  hiddenCategories: ReadonlySet<SystemNoticeHideCategory> | readonly SystemNoticeHideCategory[],
  deliveries?: readonly GroupDeliveryHint[],
): boolean {
  const cat = getGroupSystemNoticeHideCategory(msg, deliveries);
  if (!cat) return false;
  return "has" in hiddenCategories ? hiddenCategories.has(cat) : hiddenCategories.includes(cat);
}

/**
 * Low-noise filter predicate for secretary private chat:
 * Delegates strictly to the 4-tier system notice classifier's `lowNoiseHideable` flag
 * (`patrol`, legacy patrol JSON, and `scheduled-task` only).
 * Alerts (`quota-alert`, `channel-delivery-failed`, `turn-failed`, `escalation`, failed actions),
 * collaboration/handoff cards (`group-reply`, `team-plan`, `recovery`), action receipts,
 * unknown system notices, user messages, and real secretary replies are NEVER hidden.
 */
export function isSecretarySystemNotice(msg: SecretaryNoticeInput): boolean {
  return classifySecretarySystemNotice(msg)?.lowNoiseHideable ?? false;
}

/**
 * Low-noise filter predicate for project group chat:
 * Delegates strictly to the 4-tier group notice classifier's `lowNoiseHideable` flag
 * (scheduled patrol wakes / scheduled tasks and Level-1 routine idle reminders only).
 * Tier 2 handoff/lifecycle cards, Tier 3 stall/sandbox/delivery alerts, Tier 4 rejected notices,
 * unknown system messages, and all user/secretary/member messages are NEVER hidden.
 */
export function isGroupSystemNotice(
  msg: GroupNoticeInput,
  deliveries?: readonly GroupDeliveryHint[],
): boolean {
  return classifyGroupSystemNotice(msg, deliveries)?.lowNoiseHideable ?? false;
}

/**
 * Maps a saved scroll anchor ID to itself when visible, or to the nearest adjacent
 * visible key (preferring the next visible item below, falling back to previous)
 * when the original anchor was hidden by a view filter.
 */
export function resolveVisibleAnchorId(
  anchorId: string | undefined,
  itemKeys: readonly string[],
  allItemKeys?: readonly string[],
): string | undefined {
  if (!anchorId || itemKeys.length === 0) return undefined;
  if (itemKeys.includes(anchorId)) return anchorId;
  if (!allItemKeys || allItemKeys.length === 0) return undefined;
  const allIdx = allItemKeys.lastIndexOf(anchorId);
  if (allIdx < 0) return undefined;
  const visibleSet = new Set(itemKeys);
  for (let i = allIdx + 1; i < allItemKeys.length; i++) {
    if (visibleSet.has(allItemKeys[i])) return allItemKeys[i];
  }
  for (let i = allIdx - 1; i >= 0; i--) {
    if (visibleSet.has(allItemKeys[i])) return allItemKeys[i];
  }
  return undefined;
}

/**
 * Computes unread visible items after `lastSeenKey`. When `lastSeenKey` was hidden
 * by a view filter but still exists in `allItemKeys`, counts only visible items
 * strictly after it (preventing phantom 99+ unread bursts on filtered tails).
 */
export function computeTailUnread(
  itemKeys: readonly string[],
  lastSeenKey: string | undefined,
  hasMoreOlder = false,
  allItemKeys?: readonly string[],
): number {
  if (!lastSeenKey || itemKeys.length === 0) return 0;
  const idx = itemKeys.lastIndexOf(lastSeenKey);
  if (idx >= 0) return Math.max(0, itemKeys.length - 1 - idx);
  if (allItemKeys && allItemKeys.length > 0) {
    const allIdx = allItemKeys.lastIndexOf(lastSeenKey);
    if (allIdx >= 0) {
      const visibleSet = new Set(itemKeys);
      let unread = 0;
      for (let i = allIdx + 1; i < allItemKeys.length; i++) {
        if (visibleSet.has(allItemKeys[i])) unread += 1;
      }
      return unread;
    }
  }
  return hasMoreOlder ? Math.max(itemKeys.length, 100) : 0;
}

export function sameUnreportedTurns(a?: readonly UnreportedTurnNotice[], b?: readonly UnreportedTurnNotice[]): boolean {
  const la = a ?? [], lb = b ?? [];
  if (la.length !== lb.length) return false;
  return la.every((x, i) => {
    const y = lb[i];
    return x.id === y.id && x.afterSeq === y.afterSeq && x.ts === y.ts &&
      x.memberId === y.memberId && x.memberName === y.memberName && x.preview === y.preview && x.text === y.text;
  });
}

export function sameActiveDeliveries(
  a?: readonly { messageId: string; seq: number; to: string }[],
  b?: readonly { messageId: string; seq: number; to: string }[],
): boolean {
  const la = a ?? [], lb = b ?? [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    if (la[i].messageId !== lb[i].messageId || la[i].seq !== lb[i].seq || la[i].to !== lb[i].to) return false;
  }
  return true;
}

export function sameQueuedDeliveries(
  a?: readonly { messageId: string; seq: number; to: string; position: number; text: string; canInterrupt: boolean }[],
  b?: readonly { messageId: string; seq: number; to: string; position: number; text: string; canInterrupt: boolean }[],
): boolean {
  const la = a ?? [], lb = b ?? [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    if (
      la[i].messageId !== lb[i].messageId ||
      la[i].seq !== lb[i].seq ||
      la[i].to !== lb[i].to ||
      la[i].position !== lb[i].position ||
      la[i].text !== lb[i].text ||
      la[i].canInterrupt !== lb[i].canInterrupt
    ) {
      return false;
    }
  }
  return true;
}

export function sameBoundaryApprovals(
  a?: readonly {
    id: string;
    status: string;
    decidedAt?: string;
    assignedSecretary?: { secretaryId: string; secretaryName: string };
  }[],
  b?: readonly {
    id: string;
    status: string;
    decidedAt?: string;
    assignedSecretary?: { secretaryId: string; secretaryName: string };
  }[],
): boolean {
  const la = a ?? [], lb = b ?? [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    if (
      la[i].id !== lb[i].id ||
      la[i].status !== lb[i].status ||
      la[i].decidedAt !== lb[i].decidedAt ||
      la[i].assignedSecretary?.secretaryId !== lb[i].assignedSecretary?.secretaryId ||
      la[i].assignedSecretary?.secretaryName !== lb[i].assignedSecretary?.secretaryName
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Returns message IDs whose latest delivery entries exist and are ALL failed with
 * `USER_QUEUE_CANCELLED`. Multi-recipient messages where at least one recipient received
 * or is still queued are NOT included (only the cancelled recipient receipt is hidden).
 */
export function collectFullyCancelledMessageIds(
  latestDeliveries: Iterable<{ messageId: string; status: string; reason?: string }>,
): Set<string> {
  const stats = new Map<string, { total: number; cancelled: number }>();
  for (const del of latestDeliveries) {
    const entry = stats.get(del.messageId) ?? { total: 0, cancelled: 0 };
    entry.total += 1;
    if (del.status === "failed" && del.reason === "USER_QUEUE_CANCELLED") {
      entry.cancelled += 1;
    }
    stats.set(del.messageId, entry);
  }
  const hidden = new Set<string>();
  for (const [msgId, entry] of stats) {
    if (entry.total > 0 && entry.total === entry.cancelled) hidden.add(msgId);
  }
  return hidden;
}

export function bucketUnreportedTurns<T extends UnreportedTurnNotice>(
  rowSeqs: readonly number[], turns: readonly T[], canLoadOlder: boolean, windowFloorSeq?: number,
): { leading: T[]; afterRow: Map<number, T[]> } {
  const leading: T[] = [], afterRow = new Map<number, T[]>();
  if (!turns.length) return { leading, afterRow };
  if (!rowSeqs.length) {
    return { leading: canLoadOlder && windowFloorSeq !== undefined ? turns.filter((t) => t.afterSeq >= windowFloorSeq) : [...turns], afterRow };
  }
  const firstSeq = rowSeqs[0], floorSeq = windowFloorSeq ?? firstSeq;
  for (const turn of turns) {
    if (turn.afterSeq < firstSeq) { if (!canLoadOlder || turn.afterSeq >= floorSeq) leading.push(turn); continue; }
    let idx = 0;
    for (let i = rowSeqs.length - 1; i >= 0; i--) if (rowSeqs[i] <= turn.afterSeq) { idx = i; break; }
    const bucket = afterRow.get(idx);
    if (bucket) bucket.push(turn); else afterRow.set(idx, [turn]);
  }
  return { leading, afterRow };
}
