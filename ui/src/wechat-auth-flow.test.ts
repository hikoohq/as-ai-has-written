import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  formatAuthActionSuccessText,
  formatChannelCardSummary,
  resolveAuthFlowHintTone,
  resolveChannelAuthFlowPresentation,
  resolvePostQrActionFeedback,
  resolveWebhookSyncActionFeedback,
  sanitizeChannelAuthText,
  selectAuthActionFailureMessage,
} from "./wechat-auth-flow.js";

test("network_error preserves QR, splits recheck/new-QR busy keys, and deduplicates top lastError", () => {
  const msg = "暂时连不上微信，无法确认扫码结果。请检查网络或代理，恢复后点「重新检查」。";
  const view = resolveChannelAuthFlowPresentation({
    authFlow: {
      mode: "qr",
      qr: { size: 21, modules: [] },
      status: msg,
      reason: "network_error",
    },
    actions: ["startQr", "cancelQr"],
    lastError: msg,
  });

  assert.equal(view.reason, "network_error");
  assert.equal(view.authBanner?.tone, "warn");
  assert.equal(view.authBanner?.text, msg);
  assert.doesNotMatch(view.authBanner?.text ?? "", /过期|失效/);
  assert.equal(view.suppressTopLastError, true);
  assert.equal(view.plainStatus, null);
  assert.deepEqual(view.qrButtons, [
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
  ]);
  assert.equal(
    formatAuthActionSuccessText("startQr", { recheck: true }),
    "已发起重新检查，正在确认当前二维码的扫码状态。",
  );
  assert.equal(formatAuthActionSuccessText("startQr"), "已刷新二维码，请使用手机扫码。");
});

test("expired, fetch_failed, confirmation_failed, and session_expired render distinct labels and tones", () => {
  const expired = resolveChannelAuthFlowPresentation({
    authFlow: {
      mode: "qr",
      status: "二维码已失效。点击「获取新二维码」，用微信重新扫码确认。",
      reason: "expired",
    },
    actions: ["startQr"],
    lastError: "二维码已失效。点击「获取新二维码」，用微信重新扫码确认。",
  });
  assert.equal(expired.authBanner?.tone, "warn");
  assert.equal(expired.qrButtons.length, 1);
  assert.equal(expired.qrButtons[0].label, "获取新二维码");
  assert.equal(expired.qrButtons[0].params, undefined);
  assert.equal(expired.suppressTopLastError, true);

  const fetchMsg =
    "暂时无法获取微信二维码，可能是网络不通或 API 地址有误。请检查网络和「参数配置」里的 API 地址后重试。";
  const fetchFailed = resolveChannelAuthFlowPresentation({
    authFlow: {
      mode: "qr",
      status: fetchMsg,
      reason: "fetch_failed",
    },
    actions: ["startQr"],
    lastError: fetchMsg,
    actionNotice: { tone: "error", text: fetchMsg },
  });
  assert.equal(fetchFailed.authBanner?.tone, "error");
  assert.equal(fetchFailed.qrButtons[0].label, "重试获取二维码");
  assert.equal(fetchFailed.suppressTopLastError, true);
  assert.equal(fetchFailed.suppressActionNotice, true);

  const confirmMsg = "微信已确认扫码，但 Hikoo 保存登录信息失败。请重试一次，如仍失败请重启 Hikoo。";
  const confirmFailed = resolveChannelAuthFlowPresentation({
    authFlow: {
      mode: "qr",
      status: confirmMsg,
      reason: "confirmation_failed",
    },
    actions: ["startQr"],
    lastError: confirmMsg,
  });
  assert.equal(confirmFailed.authBanner?.tone, "error");
  assert.doesNotMatch(confirmFailed.authBanner?.text ?? "", /过期|失效/);
  assert.equal(confirmFailed.qrButtons[0].label, "重新扫码");
  assert.equal(confirmFailed.suppressTopLastError, true);

  const sessionExpired = resolveChannelAuthFlowPresentation({
    authFlow: {
      mode: "qr",
      status: "微信登录已过期（-14），请点击「获取新二维码」重新扫码登录。",
      reason: "session_expired",
    },
    actions: ["startQr", "logout"],
    lastError: "微信登录已过期（-14），请点击「获取新二维码」重新扫码登录。",
  });
  assert.equal(sessionExpired.authBanner?.tone, "warn");
  assert.doesNotMatch(sessionExpired.authBanner?.text ?? "", /-14/);
  assert.equal(sessionExpired.qrButtons[0].label, "获取新二维码");
  assert.equal(sessionExpired.suppressTopLastError, true);
});

test("no-reason flows (first login / WhatsApp / other channels) preserve default button and plain status", () => {
  const initial = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "qr" },
    actions: ["startQr"],
  });
  assert.equal(initial.reason, null);
  assert.equal(initial.authBanner, null);
  assert.equal(initial.plainStatus, null);
  assert.deepEqual(initial.qrButtons, [
    {
      key: "startQr",
      busyKey: "action:startQr",
      label: "获取登录二维码",
      variant: "primary",
    },
  ]);

  const waiting = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "qr", qr: { size: 21, modules: [] }, status: "等待扫码" },
    actions: ["cancelQr"],
  });
  assert.equal(waiting.authBanner, null);
  assert.equal(waiting.plainStatus, "等待扫码");
  assert.deepEqual(waiting.qrButtons, []);

  assert.equal(sanitizeChannelAuthText("微信登录会话已失效（-14），请重新扫码。"), "微信登录会话已失效，请重新扫码。");
  assert.equal(
    formatChannelCardSummary({
      lastError: "微信登录已过期（-14），请点击「获取新二维码」重新扫码登录。",
      platform: "微信（WeChat）",
    }),
    "微信登录已过期，请点击「获取新二维码」重新扫码登录。",
  );
});

test("W5-D CR #1: startQr succeeding into immediate expired/QR-less state does not show scan-QR success notice", () => {
  const expiredMsg = "二维码已失效。点击「获取新二维码」，用微信重新扫码确认。";
  const feedback = resolvePostQrActionFeedback({
    kind: "startQr",
    outcome: "ok",
    displayTitle: "微信主号",
    authFlow: { mode: "qr", status: expiredMsg, reason: "expired" },
    actions: ["startQr"],
    lastError: expiredMsg,
  });
  assert.equal(feedback.notice, null);
  assert.equal(feedback.statusText, `微信主号：${expiredMsg}`);
  assert.equal(feedback.statusError, false);

  // Even if a stale ok notice existed with reason=expired, presentation suppresses it.
  const view = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "qr", status: expiredMsg, reason: "expired" },
    actions: ["startQr"],
    lastError: expiredMsg,
    actionNotice: { tone: "ok", text: "已刷新二维码，请使用手机扫码。", source: "startQr" },
  });
  assert.equal(view.suppressActionNotice, true);
  assert.equal(view.suppressTopLastError, true);
  assert.equal(view.authBanner?.text, expiredMsg);

  // When startQr succeeds with a live QR and no failure reason, success copy displays normally.
  const liveOk = resolvePostQrActionFeedback({
    kind: "startQr",
    outcome: "ok",
    displayTitle: "微信主号",
    authFlow: { mode: "qr", qr: { size: 21, modules: [] }, status: "等待扫码" },
    actions: ["cancelQr"],
  });
  assert.equal(liveOk.notice?.tone, "ok");
  assert.equal(liveOk.notice?.text, "已刷新二维码，请使用手机扫码。");
});

test("W5-D CR #2: fetch_failed UNAVAILABLE shows single actionable reason in both panel and status bar without stacking generic error", () => {
  const specificMsg =
    "暂时无法获取微信二维码，可能是网络不通或 API 地址有误。请检查网络和「参数配置」里的 API 地址后重试。";
  const err = Object.assign(new Error(specificMsg), { code: "UNAVAILABLE" });
  const selected = selectAuthActionFailureMessage(err, "服务暂不可用，请稍后重试。");
  assert.equal(selected, specificMsg);

  // When onRefresh brings fetch_failed, post-action feedback emits no duplicate notice and keeps status bar aligned.
  const postFail = resolvePostQrActionFeedback({
    kind: "startQr",
    outcome: "error",
    displayTitle: "微信主号",
    errorMessage: selected,
    authFlow: { mode: "qr", status: specificMsg, reason: "fetch_failed" },
    actions: ["startQr"],
    lastError: specificMsg,
  });
  assert.equal(postFail.notice, null);
  assert.equal(postFail.statusText, `微信主号：${specificMsg}`);
  assert.equal(postFail.statusError, true);

  // Even if a generic startQrError notice were present alongside fetch_failed banner, presentation suppresses it.
  const view = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "qr", status: specificMsg, reason: "fetch_failed" },
    actions: ["startQr"],
    lastError: specificMsg,
    actionNotice: { tone: "error", text: "服务暂不可用，请稍后重试。", source: "startQrError" },
  });
  assert.equal(view.suppressActionNotice, true);
  assert.equal(view.suppressTopLastError, true);
  assert.equal(view.authBanner?.text, specificMsg);

  // If onRefresh could not fetch a failure reason, fallback keeps the specific Chinese error (or generic if raw English).
  const noRefreshReason = resolvePostQrActionFeedback({
    kind: "startQr",
    outcome: "error",
    displayTitle: "微信主号",
    errorMessage: selected,
    authFlow: { mode: "qr" },
    actions: ["startQr"],
  });
  assert.equal(noRefreshReason.notice?.text, specificMsg);
  assert.equal(noRefreshReason.statusText, specificMsg);
  assert.equal(
    selectAuthActionFailureMessage(new Error("ECONNREFUSED 127.0.0.1:8080"), "服务暂不可用，请稍后重试。"),
    "服务暂不可用，请稍后重试。",
  );
});

test("W5-D CR #3: switching to non-connection sub-tab (params/secrets) keeps one visible error at page level", () => {
  const fetchMsg =
    "暂时无法获取微信二维码，可能是网络不通或 API 地址有误。请检查网络和「参数配置」里的 API 地址后重试。";

  // On connection tab: inline authBanner is visible, topAuthBanner & top lastError suppressed -> exactly 1 visible error.
  const onConnection = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "qr", status: fetchMsg, reason: "fetch_failed" },
    actions: ["startQr"],
    lastError: fetchMsg,
    authBannerVisible: true,
  });
  assert.ok(onConnection.authBanner);
  assert.equal(onConnection.topAuthBanner, null);
  assert.equal(onConnection.suppressTopLastError, true);

  // On params tab (connection tab hidden): topAuthBanner is promoted to page level, top lastError still deduped -> exactly 1 visible error.
  const onParams = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "qr", status: fetchMsg, reason: "fetch_failed" },
    actions: ["startQr"],
    lastError: fetchMsg,
    authBannerVisible: false,
  });
  assert.equal(onParams.topAuthBanner?.tone, "error");
  assert.equal(onParams.topAuthBanner?.title, "获取二维码失败");
  assert.equal(onParams.topAuthBanner?.text, fetchMsg);
  assert.equal(onParams.suppressTopLastError, true);
});

test("LINE webhookSync feedback distinguishes probe failure from verified success and dedupes refreshed lastError", () => {
  const verified = resolveWebhookSyncActionFeedback({ ok: true, endpoint: "https://a.example/webhook/line", verified: true, statusCode: 200 });
  assert.equal(verified.tone, "ok");
  assert.equal(verified.isError, false);
  assert.equal(verified.text, "Webhook 地址已同步并校验。");

  const failed = resolveWebhookSyncActionFeedback({
    ok: true,
    endpoint: "https://a.example/webhook/line",
    verified: false,
    statusCode: 403,
    reason: "Forbidden",
  });
  assert.equal(failed.tone, "warn");
  assert.equal(failed.isError, true);
  assert.match(failed.text, /探测未通过（403）：Forbidden/);

  // Once refresh populates account.lastError with the same failure text, actionNotice is suppressed so only one banner renders.
  const view = resolveChannelAuthFlowPresentation({
    authFlow: { mode: "webhook", status: "等待 LINE 的请求", hint: "确认隧道在线。" },
    actions: ["test", "webhookSync"],
    lastError: failed.text,
    actionNotice: { tone: failed.tone, text: failed.text, source: "other" },
  });
  assert.equal(view.suppressActionNotice, true);

  assert.equal(resolveAuthFlowHintTone({ state: "connecting", authFlow: { mode: "webhook" } }), "warn");
  assert.equal(resolveAuthFlowHintTone({ state: "stopped", authFlow: { mode: "webhook" } }), "info");
  assert.equal(resolveAuthFlowHintTone({ state: "connecting", authFlow: { mode: "qr" } }), "info");
});
