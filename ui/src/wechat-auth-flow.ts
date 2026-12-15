export type ChannelAuthFailureReason =
  | "network_error"
  | "expired"
  | "fetch_failed"
  | "confirmation_failed"
  | "session_expired";

export type ChannelAuthActionNoticeSource =
  | "startQr"
  | "recheckQr"
  | "startQrError"
  | "recheckQrError"
  | "other";

export interface ChannelAuthFlowLike {
  mode?: "qr" | "code" | "token" | "webhook";
  status?: string;
  qr?: unknown;
  pairingCode?: string;
  expiresAt?: string;
  hint?: string;
  reason?: string;
}

export interface ChannelAuthNoticeModel {
  tone: "info" | "warn" | "error";
  title?: string;
  text: string;
}

export interface ChannelActionNoticeInput {
  tone: "info" | "ok" | "warn" | "error";
  text: string;
  source?: ChannelAuthActionNoticeSource;
}

export interface ChannelQrActionButton {
  key: "recheckQr" | "startQr";
  busyKey: "action:recheckQr" | "action:startQr";
  label: string;
  variant: "primary" | "default";
  params?: { recheck: true };
}

export interface ChannelAuthFlowPresentation {
  reason: ChannelAuthFailureReason | null;
  /** Banner rendered inside the connection sub-tab's auth card. */
  authBanner: ChannelAuthNoticeModel | null;
  /** Page-level fallback banner rendered when authBanner exists but the connection sub-tab is hidden. */
  topAuthBanner: ChannelAuthNoticeModel | null;
  /** Plain status line below QR/pairing code when not already shown in authBanner or hint. */
  plainStatus: string | null;
  /** Buttons replacing the generic startQr button when actions includes "startQr". */
  qrButtons: readonly ChannelQrActionButton[];
  /** Suppresses the generic top account.lastError Notice when an active banner already shows the same error. */
  suppressTopLastError: boolean;
  /** Suppresses actionNotice when an active banner already shows this failure (or invalidates stale QR-ok copy). */
  suppressActionNotice: boolean;
}

export interface PostAuthActionFeedback {
  notice: ChannelActionNoticeInput | null;
  statusText: string | null;
  statusError: boolean;
}

const KNOWN_AUTH_REASONS = new Set<ChannelAuthFailureReason>([
  "network_error",
  "expired",
  "fetch_failed",
  "confirmation_failed",
  "session_expired",
]);

const DEFAULT_REASON_COPY: Record<
  ChannelAuthFailureReason,
  { tone: "warn" | "error"; title: string; fallbackText: string }
> = {
  network_error: {
    tone: "warn",
    title: "暂时无法确认扫码结果",
    fallbackText: "暂时连不上微信，无法确认扫码结果。请检查网络或代理，恢复后点「重新检查」。",
  },
  expired: {
    tone: "warn",
    title: "二维码已失效",
    fallbackText: "二维码已失效。点击「获取新二维码」，用微信重新扫码确认。",
  },
  fetch_failed: {
    tone: "error",
    title: "获取二维码失败",
    fallbackText: "暂时无法获取微信二维码，可能是网络不通或 API 地址有误。请检查网络和「参数配置」里的 API 地址后重试。",
  },
  confirmation_failed: {
    tone: "error",
    title: "登录保存失败",
    fallbackText: "微信已确认扫码，但 Hikoo 保存登录信息失败。请重试一次，如仍失败请重启 Hikoo。",
  },
  session_expired: {
    tone: "warn",
    title: "微信登录已过期",
    fallbackText: "微信登录已过期，请点击「获取新二维码」重新扫码登录。",
  },
};

const CJK_RE = /[\u4e00-\u9fff]/;
const RAW_TECHNICAL_ERROR_RE = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|TypeError|SyntaxError|ReferenceError|\bat\s+\S+\(/i;

export function parseChannelAuthFailureReason(raw?: string | null): ChannelAuthFailureReason | null {
  if (!raw) return null;
  return KNOWN_AUTH_REASONS.has(raw as ChannelAuthFailureReason)
    ? (raw as ChannelAuthFailureReason)
    : null;
}

export function sanitizeChannelAuthText(raw?: string | null): string {
  if (!raw) return "";
  return raw.replace(/[（(]\s*-14\s*[）)]/g, "").trim();
}

function normalizeForDedupe(raw?: string | null): string {
  return sanitizeChannelAuthText(raw).replace(/\s+/g, " ");
}

/**
 * Prefers a clean, user-facing Chinese error message carried directly on a channel auth RPC error
 * (e.g. WeChat fetch_failed UNAVAILABLE) over a generic code-mapped fallback like "服务暂不可用，请稍后重试。".
 */
export function selectAuthActionFailureMessage(error: unknown, formattedFallback: string): string {
  const rawMessage =
    typeof error === "object" && error !== null && "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? sanitizeChannelAuthText((error as { message: string }).message)
      : "";
  if (rawMessage && CJK_RE.test(rawMessage) && !RAW_TECHNICAL_ERROR_RE.test(rawMessage)) {
    return rawMessage;
  }
  return sanitizeChannelAuthText(formattedFallback) || rawMessage;
}

export function resolveChannelAuthFlowPresentation(input: {
  authFlow?: ChannelAuthFlowLike | null;
  actions?: readonly string[];
  lastError?: string | null;
  actionNotice?: ChannelActionNoticeInput | null;
  /** Whether the connection sub-tab hosting the inline auth card is currently visible. Defaults to true. */
  authBannerVisible?: boolean;
}): ChannelAuthFlowPresentation {
  const authFlow = input.authFlow ?? undefined;
  const actions = input.actions ?? [];
  const canStartQr = actions.includes("startQr");
  const hasQr = Boolean(authFlow?.qr);
  const reason = parseChannelAuthFailureReason(authFlow?.reason);
  const authBannerVisible = input.authBannerVisible !== false;

  let authBanner: ChannelAuthNoticeModel | null = null;
  let plainStatus: string | null = null;
  const qrButtons: ChannelQrActionButton[] = [];

  if (reason) {
    const meta = DEFAULT_REASON_COPY[reason];
    const text =
      sanitizeChannelAuthText(authFlow?.status) ||
      sanitizeChannelAuthText(input.lastError) ||
      meta.fallbackText;
    authBanner = { tone: meta.tone, title: meta.title, text };

    if (canStartQr) {
      if (reason === "network_error" && hasQr) {
        qrButtons.push(
          {
            key: "recheckQr",
            busyKey: "action:recheckQr",
            label: "重新检查",
            variant: "primary",
            params: { recheck: true },
          },
          {
            key: "startQr",
            busyKey: "action:startQr",
            label: "获取新二维码",
            variant: "default",
          },
        );
      } else if (reason === "network_error" || reason === "expired" || reason === "session_expired") {
        qrButtons.push({
          key: "startQr",
          busyKey: "action:startQr",
          label: "获取新二维码",
          variant: "primary",
        });
      } else if (reason === "fetch_failed") {
        qrButtons.push({
          key: "startQr",
          busyKey: "action:startQr",
          label: "重试获取二维码",
          variant: "primary",
        });
      } else {
        qrButtons.push({
          key: "startQr",
          busyKey: "action:startQr",
          label: "重新扫码",
          variant: "primary",
        });
      }
    }
  } else {
    const cleanStatus = sanitizeChannelAuthText(authFlow?.status);
    if (cleanStatus && !authFlow?.hint) {
      plainStatus = cleanStatus;
    }
    if (canStartQr) {
      qrButtons.push({
        key: "startQr",
        busyKey: "action:startQr",
        label: "获取登录二维码",
        variant: "primary",
      });
    }
  }

  // When the user switches to a non-connection sub-tab (e.g. "参数配置" to fix API URL),
  // promote the active authBanner to page level so diagnosis never disappears while editing settings.
  const topAuthBanner = authBanner && !authBannerVisible ? authBanner : null;
  const visibleBanner = authBannerVisible ? authBanner : topAuthBanner;

  const lastErrorNorm = normalizeForDedupe(input.lastError);
  const noticeNorm = normalizeForDedupe(input.actionNotice?.text);
  const visibleBannerNorm = normalizeForDedupe(visibleBanner?.text);

  const suppressTopLastError = Boolean(visibleBannerNorm && lastErrorNorm && lastErrorNorm === visibleBannerNorm);

  const isStaleQrOkNotice =
    Boolean(reason || (input.actionNotice?.source === "startQr" && !hasQr)) &&
    input.actionNotice?.tone === "ok" &&
    (input.actionNotice.source === "startQr" || input.actionNotice.source === "recheckQr");

  const isRedundantQrErrorNotice =
    Boolean(visibleBanner) &&
    input.actionNotice?.tone === "error" &&
    (input.actionNotice.source === "startQrError" || input.actionNotice.source === "recheckQrError");

  const isSameTextErrorNotice = Boolean(
    (input.actionNotice?.tone === "error" || input.actionNotice?.tone === "warn") &&
      noticeNorm &&
      ((visibleBannerNorm && noticeNorm === visibleBannerNorm) ||
        (!visibleBannerNorm && lastErrorNorm && noticeNorm === lastErrorNorm)),
  );

  const suppressActionNotice = isStaleQrOkNotice || isRedundantQrErrorNotice || isSameTextErrorNotice;

  return {
    reason,
    authBanner,
    topAuthBanner,
    plainStatus,
    qrButtons,
    suppressTopLastError,
    suppressActionNotice,
  };
}

export function formatAuthActionSuccessText(
  action: "startQr" | "cancelQr" | "startCode" | "logout" | "test" | "webhookSync",
  params?: Record<string, unknown>,
): string {
  if (action === "startQr" && params?.recheck === true) {
    return "已发起重新检查，正在确认当前二维码的扫码状态。";
  }
  switch (action) {
    case "startQr":
      return "已刷新二维码，请使用手机扫码。";
    case "cancelQr":
      return "已取消扫码登录。";
    case "startCode":
      return "已生成配对码，请在手机端输入确认。";
    case "logout":
      return "已退出该账号登录态。";
    case "test":
      return "连接测试通过。";
    case "webhookSync":
      return "Webhook 地址已同步并校验。";
  }
}

/**
 * Computes post-refresh user feedback for QR start / recheck actions based on the latest refreshed account state,
 * ensuring we never show "已刷新二维码，请使用手机扫码" when the refreshed state is already expired/failed or QR-less,
 * and never stack a generic RPC failure on top of a specific refreshed authFlow failure banner.
 */
export function resolvePostQrActionFeedback(input: {
  kind: "startQr" | "recheckQr";
  outcome: "ok" | "error";
  displayTitle: string;
  errorMessage?: string;
  authFlow?: ChannelAuthFlowLike | null;
  actions?: readonly string[];
  lastError?: string | null;
}): PostAuthActionFeedback {
  const refreshed = resolveChannelAuthFlowPresentation({
    authFlow: input.authFlow,
    actions: input.actions,
    lastError: input.lastError,
  });

  if (input.outcome === "ok") {
    if (refreshed.authBanner) {
      return {
        notice: null,
        statusText: `${input.displayTitle}：${refreshed.authBanner.text}`,
        statusError: refreshed.authBanner.tone === "error",
      };
    }
    if (!input.authFlow?.qr) {
      return { notice: null, statusText: null, statusError: false };
    }
    const text = formatAuthActionSuccessText("startQr", input.kind === "recheckQr" ? { recheck: true } : undefined);
    return {
      notice: { tone: "ok", text, source: input.kind },
      statusText: `${input.displayTitle}：${text}`,
      statusError: false,
    };
  }

  // Error outcome: prefer the specific error from startQr/recheck or the refreshed authBanner — never render both.
  if (refreshed.authBanner) {
    return {
      notice: null,
      statusText: `${input.displayTitle}：${refreshed.authBanner.text}`,
      statusError: true,
    };
  }
  const cleanErr = sanitizeChannelAuthText(input.errorMessage) || "服务暂不可用，请稍后重试。";
  return {
    notice: {
      tone: "error",
      text: cleanErr,
      source: input.kind === "recheckQr" ? "recheckQrError" : "startQrError",
    },
    statusText: cleanErr,
    statusError: true,
  };
}

export function resolveAuthFlowHintTone(input: {
  state?: string | null;
  authFlow?: ChannelAuthFlowLike | null;
}): "info" | "warn" {
  if (input.authFlow?.mode === "webhook" && input.state === "connecting") {
    return "warn";
  }
  return "info";
}

export function resolveWebhookSyncActionFeedback(result: unknown): {
  tone: "ok" | "warn";
  text: string;
  isError: boolean;
} {
  if (typeof result === "object" && result !== null && "verified" in result && (result as { verified?: unknown }).verified === false) {
    const r = result as { statusCode?: unknown; reason?: unknown };
    const statusCode = typeof r.statusCode === "number" ? r.statusCode : undefined;
    const reason = typeof r.reason === "string" && r.reason.trim() ? sanitizeChannelAuthText(r.reason) : undefined;
    return {
      tone: "warn",
      text: `已写入 LINE 后台，但 LINE 探测未通过（${statusCode ?? "无状态码"}）：${reason ?? "无法访问该地址"}。请确认隧道在线并指向本地监听地址后重试。`,
      isError: true,
    };
  }
  return {
    tone: "ok",
    text: formatAuthActionSuccessText("webhookSync"),
    isError: false,
  };
}

export function formatChannelCardSummary(input: {
  lastError?: string | null;
  authFlow?: ChannelAuthFlowLike | null;
  platform: string;
}): string {
  return (
    sanitizeChannelAuthText(input.lastError) ||
    sanitizeChannelAuthText(input.authFlow?.hint) ||
    sanitizeChannelAuthText(input.authFlow?.status) ||
    `${input.platform} 独立账号实例（独占归属单一秘书，防串线）`
  );
}
