import { createElement, useEffect, useRef } from "react";
import { formatVortexError, Notice, type VortexErrorOverrides } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export type DirectFailureOutcome = "not-sent" | "unverified" | "follow-up-failed";

export interface DirectFailureInput {
  readonly workspaceId?: string;
  readonly memberId?: string;
  readonly memberName?: string;
  readonly code?: string;
  readonly outcome?: DirectFailureOutcome;
  readonly error?: string;
}

export interface DirectFailurePresentation {
  readonly tone: "error" | "warn";
  readonly title: string;
  readonly allowRetry: boolean;
  readonly bubbleLevel: "error" | "warn";
  readonly bubblePrefix: string;
  readonly summaryPrefix: string;
  readonly guidance?: string;
}

const WRITTEN_ERROR_OVERRIDES: VortexErrorOverrides = {
  MEMBER_DISABLED: "该成员已停用，请先重新启用后再操作。",
  MEMBER_NOT_FOUND: "未找到对应成员，可能已被移除，请刷新后重试。",
  LEAD_FULL_CONTROL_DISABLED: "本项目组未开启「允许负责人管理整组配置」，请在「项目组」设置中调整。",
  SECRETARY_NOT_BOUND: "请先为本项目组绑定一位已启用的秘书后再试。",
  QUOTA_EXHAUSTED: "该成员当前额度已耗尽，请更换身份或等待额度恢复后再重试。",
  FALLBACK_SELF_IDENTITY: "备选身份链不能包含该席位自身的主身份，请移除后重试。",
  FALLBACK_IDENTITY_NOT_FOUND: "备选身份链中存在已失效或不存在的身份，请重新选择可用身份。",
  FALLBACK_MEMBER_INACTIVE: "请先启用该成员并恢复项目组后再执行身份降级或回切。",
  FALLBACK_ORIGIN_UNAVAILABLE: "原身份当前尚未恢复可用，请稍后再试。",
  FALLBACK_RECOMMENDATION_CHANGED: "额度或备选身份状态已发生变化，请刷新后重试。",
  MEMBER_TURN_BUSY: "该成员当前回合正在执行中，暂不打断；待本轮空闲后再切回原身份。",
  RESEND_CONFIRMATION_REQUIRED: "该消息送达状态不明，请先确认成员上下文未重复收到后再重新发送。",
  TOOL_NOT_FOUND: "配置中引用的工具或组合已不存在，请刷新目录后重新选择。",
  DISPATCH_ONLY_UNSUPPORTED: () =>
    t(
      "written.err.dispatchOnlyUnsupported",
      "所选身份属于「仅群聊派发」桌面适配器，不支持直连秘书或接力工作台，请改绑其他身份。",
    ),
  RELAY_WORKTREE_CLEANUP_FAILED: (err) => {
    const rawPaths = err.details?.paths;
    const paths = Array.isArray(rawPaths)
      ? rawPaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    return t(
      "written.relay.delete.residualWorktrees",
      "存在无法自动清理的历史残余工作树，已保留该线程账本，请前往「友AI之馆」检查处理：\n{paths}",
      { paths: paths.join("\n") },
    );
  },
  TEMPLATE_ID_EXISTS: (err) => {
    const id = typeof err.details?.id === "string" && err.details.id.trim() ? err.details.id.trim() : "";
    return id
      ? `模板没能保存，ID「${id}」已经被使用了。请换一个新 ID，或回到模板列表直接编辑原模板。`
      : "模板没能保存，该 ID 已经被使用了。请换一个新 ID，或回到模板列表直接编辑原模板。";
  },
};

const RAW_MESSAGE_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/workspace registration does not match/i, "工作区目录中的 .hikoo/workspace.json 与登记记录不一致，请检查该目录归属或重新登记工作区。"],
  [/workspace already (?:has|contains) a project group/i, "所选工作区已绑定其他项目组，请更换工作区或新建工作区。"],
  [/workspace root must be absolute/i, "工作区根目录必须是绝对路径（例如 /path/to/dir 或 ~/dir）。"],
  [/invalid resource id/i, "标识格式不合法，请仅使用英文字母、数字、连字符或下划线。"],
  [/project group not found/i, "未找到对应项目组，可能已被解绑，请刷新列表。"],
  [/only unverified delivery can be resent|this delivery cannot be resent/i, "当前投递状态不支持重发，请刷新消息流后确认最新状态。"],
  [/delivery is still in progress/i, "该成员正在处理投递中，请稍候再试。"],
  [/resolve identity issues before continuing/i, "请先处理身份配置异常后再继续。"],
];

const DIRECT_FAILURE_RAW_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/member did not accept the message/i, "成员暂未接收该消息，请检查成员状态后重试。"],
  [/target desktop app is not running/i, "对应桌面客户端尚未打开，请先打开客户端后再重试。"],
  [/session (?:closed|not running|stopped)|member is not running/i, "成员会话未运行或已退出，请先启动该成员后再重试。"],
  [/turn interrupted/i, "成员当前回合已中断，请先查看成员会话确认状态后再重试。"],
  [/\b(?:timeout|timed out)\b/i, "等待成员响应超时，请先查看成员会话确认是否已收到。"],
];

const UPPER_CODE_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const DIRECT_TECH_LEAK_RE =
  /\b(?:INTERNAL|TIMEOUT|UNAVAILABLE|FORBIDDEN|UNAUTHORIZED|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EACCES|EPERM|ENOENT|ENOSPC|restart_member|__vortexShell)\b/;
const LOGIN_REQUIRED_LEGACY_RE = /LOGIN_REQUIRED|Log in with the CLI/i;

function readRawErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "";
}

function hasStructuredDetailCode(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const details = (error as { details?: { code?: unknown } }).details;
  return typeof details?.code === "string" && details.code.length > 0;
}

export function isLoginRequiredError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth <= 2 && cur && typeof cur === "object"; depth += 1) {
    const rec = cur as { code?: unknown; message?: unknown; details?: { code?: unknown }; cause?: unknown };
    if (rec.details?.code === "LOGIN_REQUIRED" || rec.code === "LOGIN_REQUIRED") return true;
    if (typeof rec.message === "string" && LOGIN_REQUIRED_LEGACY_RE.test(rec.message)) return true;
    cur = rec.cause;
  }
  return typeof error === "string" && LOGIN_REQUIRED_LEGACY_RE.test(error);
}

export function isSecretaryNotFoundError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth <= 2 && cur && typeof cur === "object"; depth += 1) {
    const rec = cur as { code?: unknown; details?: { code?: unknown }; cause?: unknown };
    if (rec.details?.code === "SECRETARY_NOT_FOUND" || rec.code === "SECRETARY_NOT_FOUND") return true;
    cur = rec.cause;
  }
  return false;
}

export function formatWrittenError(error: unknown): string {
  const formatted = formatVortexError(error, WRITTEN_ERROR_OVERRIDES);
  const raw = !hasStructuredDetailCode(error) ? readRawErrorMessage(error) : "";
  for (const [pattern, zh] of RAW_MESSAGE_MAP) {
    if (pattern.test(formatted) || (raw && pattern.test(raw))) return zh;
  }
  return formatted;
}

export function formatDirectFailureReason(
  payload: Pick<DirectFailureInput, "error" | "code"> | null | undefined,
): string {
  const raw = payload?.error?.trim() ?? "";
  const explicitCode = typeof payload?.code === "string" && payload.code.trim() ? payload.code.trim() : undefined;
  if (!raw && !explicitCode) return "";
  if (explicitCode) {
    const mapped = formatWrittenError({ code: explicitCode, details: { code: explicitCode }, message: raw });
    if (CJK_CHAR_RE.test(mapped) && !DIRECT_TECH_LEAK_RE.test(mapped)) return mapped;
  }
  for (const [pattern, zh] of DIRECT_FAILURE_RAW_MAP) {
    if (pattern.test(raw)) return zh;
  }
  if (UPPER_CODE_RE.test(raw)) {
    const mapped = formatWrittenError({ code: raw, details: { code: raw }, message: raw });
    if (CJK_CHAR_RE.test(mapped) && !DIRECT_TECH_LEAK_RE.test(mapped)) return mapped;
  }
  if (raw) {
    const formatted = formatWrittenError(new Error(raw));
    if (CJK_CHAR_RE.test(formatted) && !DIRECT_TECH_LEAK_RE.test(formatted)) return formatted;
  }
  return "成员未能接收该条直发消息，请打开成员面板查看状态后重试。";
}

export function resolveDirectFailurePresentation(
  outcome: DirectFailureOutcome | undefined,
): DirectFailurePresentation {
  if (outcome === "not-sent") {
    return {
      tone: "error",
      title: "单独发送未送达",
      allowRetry: true,
      bubbleLevel: "error",
      bubblePrefix: "未送达",
      summaryPrefix: "未送达",
    };
  }
  if (outcome === "follow-up-failed") {
    return {
      tone: "warn",
      title: "消息已送达，回复中断",
      allowRetry: false,
      bubbleLevel: "warn",
      bubblePrefix: "回复中断",
      summaryPrefix: "已送达，回复中断",
      guidance: "请先在上方会话中查看已生成的内容，无需重复发送。",
    };
  }
  return {
    tone: "warn",
    title: "单独发送状态待核实",
    allowRetry: false,
    bubbleLevel: "warn",
    bubblePrefix: "状态待核实",
    summaryPrefix: "状态待核实",
  };
}

export function normalizeDirectFailure<
  T extends { messageId: string; error: string; ts: string; outcome?: DirectFailureOutcome },
>(item: T): T {
  const formatted = formatDirectFailureReason(item) || "成员未能接收该条直发消息。";
  return formatted === item.error ? item : { ...item, error: formatted };
}

export function mergeNormalizedDirectFailures<
  T extends { messageId: string; error: string; ts: string; outcome?: DirectFailureOutcome },
>(prev: readonly T[], incoming: readonly T[], maxItems = 50): T[] {
  const byId = new Map<string, T>();
  for (const raw of prev) {
    const item = normalizeDirectFailure(raw);
    byId.set(item.messageId, item);
  }
  for (const raw of incoming) {
    const normalized = normalizeDirectFailure(raw);
    const existing = byId.get(normalized.messageId);
    const merged: T =
      !normalized.outcome && existing?.outcome
        ? { ...normalized, outcome: existing.outcome }
        : normalized;
    byId.set(merged.messageId, merged);
  }
  const list = [...byId.values()];
  return list.length > maxItems ? list.slice(list.length - maxItems) : list;
}

export function formatDirectFailureToast(
  payload: DirectFailureInput | null | undefined,
  resolveMemberName?: (workspaceId: string | undefined, memberId: string) => string | undefined,
): string | null {
  const reason = formatDirectFailureReason(payload);
  if (!reason) return null;
  const directName = payload?.memberName?.trim();
  const lookedUp =
    !directName && payload?.memberId
      ? resolveMemberName?.(payload.workspaceId, payload.memberId)?.trim()
      : undefined;
  const displayName = directName || lookedUp;
  const target = displayName ? `成员「${displayName}」` : "该成员";
  const outcome = payload?.outcome;
  if (outcome === "not-sent") return `单独发给${target}的消息未送达：${reason}`;
  if (outcome === "follow-up-failed") return `单独发给${target}的消息已收到，但回复中断：${reason}`;
  if (outcome === "unverified") return `单独发给${target}的消息状态待核实：${reason}`;
  if (/turn interrupted|回复中断|回合已中断/i.test(payload?.error ?? "")) {
    return `单独发给${target}的消息已收到，但回复中断：${reason}`;
  }
  return `单独发给${target}的消息状态待核实：${reason}`;
}

export function useScrollToError<T extends HTMLElement = HTMLDivElement>(error: string, seq: number, focusFieldId?: string) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (!error || seq <= 0) return;
    const raf = window.requestAnimationFrame(() => {
      const reduced = document.documentElement.getAttribute("data-sp-reduced-motion") === "true" || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
      const target = (focusFieldId ? document.getElementById(focusFieldId) : null) ?? ref.current;
      if (!target) return;
      target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
      if (typeof target.focus === "function") target.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [error, seq, focusFieldId]);
  return ref;
}

export function ErrorNotice({ message, seq, focusFieldId, className }: { message: string; seq: number; focusFieldId?: string; className?: string }) {
  const ref = useScrollToError(message, seq, focusFieldId);
  return message
    ? createElement("div", { ref, tabIndex: -1, role: "alert", className }, createElement(Notice, { tone: "error", text: message }))
    : null;
}
