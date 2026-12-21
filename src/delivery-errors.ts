import { isAbsolute } from 'node:path';
import { isVortexError, type SerializedVortexError } from '@hikoo-core/ai-law-contracts';

export type DeliveryOutcome = 'not-sent' | 'unverified' | 'follow-up-failed';

export const deliveryUnverifiedMessage = '暂时无法确认消息是否送达。请先查看对应会话，确认没收到再重发。';
export const deliveryInterruptedMessage = '回复意外中断。请先查看对应会话中已有的内容，再决定是否继续。';
export const deliveryFollowUpMessage = '消息已处理，后续操作未能完成。请先查看已有结果，无需重发。';
export const sandboxWriteDeniedMessage = '工作区写入被拒绝。';
export type SandboxWriteDenial = { code: 'SANDBOX_WRITE_DENIED'; path: string };

const writeCalls = 'open|write|mkdir|rename|unlink|rmdir|copyfile|truncate|symlink|link|chmod';
const writeCall = new RegExp('^(?:' + writeCalls + ')$');
const writeDenied = new RegExp("(?:^|\\n)(?:Error: )?EPERM: operation not permitted, (?:"
  + writeCalls + ") '([^\\r\\n]+?)'(?: -> '([^\\r\\n]+?)')?(?=\\r?$|\\n)", 'm');

export function sandboxWriteDenial(error: unknown): SandboxWriteDenial | undefined {
  const fault = error as (NodeJS.ErrnoException & { details?: { code?: string; sysCode?: string; path?: string; syscall?: string } }) | undefined;
  const syscall = fault?.details?.syscall ?? fault?.syscall;
  if (syscall && !writeCall.test(syscall)) return;
  const report = typeof error === 'string' ? error : fault?.message;
  const match = typeof report === 'string' && writeDenied.exec(report);
  const structured = fault?.code === 'EPERM' || fault?.details?.sysCode === 'EPERM' || fault?.details?.code === 'SANDBOX_WRITE_DENIED';
  const path = (structured && (fault?.details?.path ?? fault?.path)) || (match && (match[2] ?? match[1]));
  if (typeof path === 'string' && isAbsolute(path) && !/[\p{Cc}\u2028\u2029]/u.test(path)) {
    return { code: 'SANDBOX_WRITE_DENIED', path };
  }
}

const rejectedCodes = new Set(['BUSY', 'CONFLICT', 'INVALID_ARGUMENT', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'NOT_SUPPORTED']);
const rejectedDetails = new Set([
  'NOT_SENT', 'LOGIN_REQUIRED', 'CLI_UNSUPPORTED', 'MODEL_REQUIRED', 'HARNESS_UNAVAILABLE',
  'TURN_NOT_ACTIVE', 'MACOS_PERMISSION_DENIED', 'CHANNEL_ROUTES_UNAVAILABLE', 'WECHAT_CONTEXT_TOKEN_REJECTED', 'WECHAT_SESSION_EXPIRED',
]);
const reviewedNotSentMessages = new Set([
  '未连接到 Antigravity 桌面端（可能尚未启动）。请打开 Antigravity Desktop 并确认 Hikoo 桥接已启用后重试。',
  '无法连接 Antigravity 桌面端（应用可能已退出或未就绪）。请重新打开 Antigravity Desktop 后重试。',
  '与 Antigravity 桌面端的连接已中断，请确认 Antigravity Desktop 正在运行。',
  'Antigravity 桌面端未能接收该条消息，请确认桌面端处于就绪状态后重试。',
]);
const reasons = new Map([
  ['LOGIN_REQUIRED', '所选 AI 引擎还没有登录，请先在「身份」完成登录'],
  ['CLI_UNSUPPORTED', '当前程序与 Hikoo 不兼容，请在「身份」检查引擎路径'],
  ['MODEL_REQUIRED', '当前 AI 引擎还没有选择可用模型'],
  ['HARNESS_UNAVAILABLE', '所选 AI 引擎暂时不可用'],
  ['MACOS_PERMISSION_DENIED', 'Hikoo 缺少 macOS 桌面控制权限，请在「系统设置 → 隐私与安全性」中授予「辅助功能」或「自动化」权限后重试'],
  ['SECRETARY_DISABLED', '请先配置并启用秘书'],
  ['CHANNEL_ROUTES_UNAVAILABLE', '暂时读不到渠道配置，请在「外部渠道」确认账号与绑定'],
  ['WECHAT_CONTEXT_MISSING', '请先在微信聊天里发一条任意消息（如“在吗”），即可恢复回复'],
  ['WECHAT_CONTEXT_TOKEN_REJECTED', '微信回复凭证已过期，请直接在这个微信聊天里发一条任意消息（如“在吗”），即可恢复回复'],
  ['WECHAT_SESSION_EXPIRED', '微信登录已失效，请重新扫码'],
  ['BUSY', '对方仍在处理上一条消息'],
  ['CONFLICT', '会话状态已变化'],
  ['NOT_FOUND', '找不到对应会话'],
  ['FORBIDDEN', '当前账号没有这项操作权限'],
  ['EACCES', '当前账号没有访问权限'],
  ['EPERM', '当前账号没有访问权限'],
  ['ENOSPC', '磁盘空间不足'],
  ['ENOTFOUND', '找不到服务地址，请检查网络连接与设置'],
  ['ECONNREFUSED', '本机服务没有响应，请确认对应应用已打开'],
  ['ETIMEDOUT', '连接服务超时'],
]);

export function safeFailureReason(error: unknown, fallback = '所选服务暂未接收请求') {
  const fault = error as Partial<SerializedVortexError> | null | undefined;
  for (const code of [fault?.details?.code, fault?.details?.sysCode, fault?.code]) {
    const reason = typeof code === 'string' ? reasons.get(code) : undefined;
    if (reason) return reason;
  }
  return fallback;
}

export function deliveryIssue(error: unknown, attempted: boolean, defaultCode = 'DELIVERY_FAILED') {
  const fault = error as Partial<SerializedVortexError> | null | undefined;
  const { code, deliveryUncertain, deliveredExternalMessageIds } = fault?.details ?? {};
  const details = sandboxWriteDenial(error);
  const delivered = Array.isArray(deliveredExternalMessageIds) ? deliveredExternalMessageIds.length : 0;
  const outcome: DeliveryOutcome = delivered > 0 ? 'follow-up-failed'
    : !attempted || deliveryUncertain === false || (deliveryUncertain !== true &&
      (rejectedDetails.has(code ?? '') || rejectedCodes.has(fault?.code ?? ''))) ? 'not-sent' : 'unverified';
  const reviewedReason = outcome === 'not-sent' && code === 'NOT_SENT' && isVortexError(error) &&
    error.code === 'UNAVAILABLE' && reviewedNotSentMessages.has(error.message) ? error.message.replace(/。$/, '') : undefined;
  const reason = details ? sandboxWriteDeniedMessage
    : outcome === 'unverified' ? deliveryUnverifiedMessage : outcome === 'follow-up-failed' ? deliveryFollowUpMessage
    : reviewedReason ?? safeFailureReason(error);
  return { outcome, reason, code: fault?.code ?? defaultCode, detailCode: details?.code ?? code, delivered, ...(details && { details }) };
}
