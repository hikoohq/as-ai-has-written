import { t } from "./i18n.js";
import type { ChatMessage, DeliveryEvent, SecretaryMessage } from "./types.js";

export type SystemNoticeTier = 1 | 2 | 3 | 4;

export const SYSTEM_NOTICE_HIDE_CATEGORIES = [
  "routine",
  "channel-delivery",
  "handoff",
  "collab",
] as const;

export type SystemNoticeHideCategory = (typeof SYSTEM_NOTICE_HIDE_CATEGORIES)[number];

export type SecretaryNoticeVariant =
  | "auto-action"
  | "manual-action"
  | "patrol"
  | "scheduled-task"
  | "collab"
  | "handoff"
  | "warn"
  | "error"
  | "rejected";

export type SecretaryNoticeSubtype =
  | "action-auto"
  | "action-manual"
  | "action-failed"
  | "action-rejected"
  | "patrol"
  | "scheduled-task"
  | "group-reply"
  | "team-plan"
  | "boundary-approval"
  | "recovery"
  | "turn-failed"
  | "turn-interrupted"
  | "channel-delivery-failed"
  | "channel-delivery-warning"
  | "escalation"
  | "quota-low"
  | "quota-exhausted"
  | "generic";

export type SecretaryFoldGroup = "auto-action" | "patrol" | "scheduled-task";

export interface SecretaryNoticeClassification {
  tier: SystemNoticeTier;
  variant: SecretaryNoticeVariant;
  subtype: SecretaryNoticeSubtype;
  foldGroup: SecretaryFoldGroup | null;
  lowNoiseHideable: boolean;
  neverFold: boolean;
}

export type GroupNoticeVariant =
  | "scheduled-task"
  | "patrol"
  | "idle-routine"
  | "handoff"
  | "collab"
  | "warn"
  | "error"
  | "rejected";

export type GroupNoticeSubtype =
  | "scheduled-wake"
  | "idle-routine"
  | "fallback-handoff"
  | "lifecycle-collab"
  | "stalled"
  | "sandbox-denied"
  | "delivery-error"
  | "boundary-rejected";

export type GroupFoldGroup = "scheduled-wake" | "idle-routine";

export interface GroupNoticeClassification {
  tier: SystemNoticeTier;
  variant: GroupNoticeVariant;
  subtype: GroupNoticeSubtype;
  foldGroup: GroupFoldGroup | null;
  lowNoiseHideable: boolean;
  neverFold: boolean;
  sandboxDenied: boolean;
}

export interface SecretaryNoticeInput {
  role: string;
  kind?: string;
  text?: string;
  actionResult?: SecretaryMessage["actionResult"];
  quotaAlert?: SecretaryMessage["quotaAlert"];
  groupReply?: SecretaryMessage["groupReply"];
}

export interface GroupIdleWatchHint {
  level?: number;
  idleMinutes?: number;
}

export interface GroupNoticeInput {
  from: string;
  text?: string;
  xIdleWatch?: GroupIdleWatchHint | unknown;
}

export interface GroupDeliveryHint {
  to?: string;
  reason?: DeliveryEvent["reason"];
  status?: DeliveryEvent["status"];
  xDeliveryError?: { code?: string; path?: string } | null;
}

function hasUnrecoveredDeliveryFailure(deliveries?: readonly GroupDeliveryHint[]): boolean {
  if (!deliveries || deliveries.length === 0) return false;
  const latestByTarget = new Map<string, GroupDeliveryHint>();
  let anonymousIndex = 0;
  for (const d of deliveries) {
    const key = typeof d.to === "string" && d.to.trim() ? `to:${d.to.trim()}` : `anon:${anonymousIndex++}`;
    latestByTarget.set(key, d);
  }
  for (const latest of latestByTarget.values()) {
    if (latest.status === "failed" || Boolean(latest.xDeliveryError)) {
      return true;
    }
  }
  return false;
}

export const LEGACY_PATROL_JSON_RE = /^定时巡检[：:]\s*(\[[\s\S]*)$/;
export const LEGACY_TEAM_PLAN_RE = /^项目组「([^」]+)」.*提交了\s*\d+\s*人组队方案/;
export const LEGACY_RECOVERY_RE = /(?:^\/handoff\b|会话已换代|已绑定原生会话)/;
export const LEGACY_INTERRUPTED_TURN_TEXT = "已中断本轮回复";

export function isInterruptedSecretaryTurnNotice(
  msg: Pick<SecretaryNoticeInput, "kind" | "text">,
): boolean {
  if (msg.kind === "turn-interrupted") return true;
  return msg.kind === "turn-failed" && (msg.text ?? "").trim() === LEGACY_INTERRUPTED_TURN_TEXT;
}

const GROUP_SANDBOX_ERROR_RE =
  /SANDBOX_WRITE_DENIED|沙箱.*(?:拦截|阻断|拒绝)|写入.*被.*(?:拦截|阻断|拒绝)/;
const GROUP_CRITICAL_ERROR_RE =
  /未能送达[（(]|暂无可用备选身份，已暂停运行/;
const GROUP_STALLED_WARN_RE =
  /^超时空闲提醒\s*·|严重停滞|投递滞留|未收到确认，可能已送达/;
const GROUP_REJECTED_RE =
  /(?:用户|秘书(?:「[^」]+」)?)已拒绝权限申请|已取消边界权限申请|^组队方案已拒绝/;
const GROUP_SCHEDULED_WAKE_RE = /【Hikoo 定时任务】|^定时巡检唤醒/;
const GROUP_IDLE_ROUTINE_RE =
  /^(?:空闲提醒|空闲复提醒)\s*·|^项目组全员已空闲\s+\d+\s+分钟，请确认进展/;
const GROUP_FALLBACK_HANDOFF_RE =
  /已(?:自动|手动)?切换至备选身份|建议切换至备选身份|已(?:自动)?切回原身份|原身份.+已恢复|当前身份额度已恢复|^成员会话已换代\s*·/;
const GROUP_NEVER_HIDE_COLLAB_RE = /用户已批准|组队方案/;
const GROUP_LIFECYCLE_COLLAB_RE = /自动收口/;

function isHideableGroupCollabNotice(text: string): boolean {
  if (!text || GROUP_NEVER_HIDE_COLLAB_RE.test(text)) return false;
  return GROUP_LIFECYCLE_COLLAB_RE.test(text);
}

export function resolveSecretaryNoticeHideCategory(
  classification: Pick<SecretaryNoticeClassification, "subtype"> | null | undefined,
): SystemNoticeHideCategory | null {
  if (!classification) return null;
  switch (classification.subtype) {
    case "patrol":
    case "scheduled-task":
      return "routine";
    case "channel-delivery-failed":
    case "channel-delivery-warning":
      return "channel-delivery";
    case "recovery":
      return "handoff";
    case "action-auto":
      return "collab";
    default:
      return null;
  }
}

export function resolveGroupNoticeHideCategory(
  classification: Pick<GroupNoticeClassification, "subtype"> | null | undefined,
  text?: string,
): SystemNoticeHideCategory | null {
  if (!classification) return null;
  switch (classification.subtype) {
    case "scheduled-wake":
    case "idle-routine":
      return "routine";
    case "fallback-handoff":
      return "handoff";
    case "lifecycle-collab":
      return isHideableGroupCollabNotice((text ?? "").trim()) ? "collab" : null;
    default:
      return null;
  }
}

export function formatLocalizedChannelDeliveryBody(
  msg: Pick<SecretaryMessage, "text" | "channelDelivery">,
): string {
  const info = msg.channelDelivery;
  if (!info) return msg.text;
  const rawChannelName = info.channelName?.trim();
  const localizedChannelName =
    rawChannelName === "WeChat" || rawChannelName === "微信"
      ? t("written.channel.wechatName", "微信")
      : rawChannelName;
  const channelLabel =
    [localizedChannelName, info.accountLabel?.trim()].filter(Boolean).join(" · ") ||
    t("written.channel.defaultName", "外部渠道");
  if (info.code === "WECHAT_REPLY_WINDOW_EXPIRED") {
    return info.muted
      ? t(
          "written.channel.wechatWindowExpiredMuted",
          "「{channel}」超过 2 小时未收到你的新消息，回复窗口已失效，同类失败已暂停重复提醒。请先在微信向机器人发送一条消息，收到后将自动恢复回推。",
          { channel: channelLabel },
        )
      : t(
          "written.channel.wechatWindowExpired",
          "「{channel}」超过 2 小时未收到你的新消息，回复窗口已失效。请先在微信向机器人发送一条消息后重试。",
          { channel: channelLabel },
        );
  }
  if (info.code === "WECHAT_SESSION_EXPIRED") {
    return info.muted
      ? t(
          "written.channel.wechatSessionExpiredMuted",
          "「{channel}」登录已过期，无法继续回推，同类失败已暂停重复提醒。请前往外部渠道设置重新扫码登录，恢复连接后自动解除静音。",
          { channel: channelLabel },
        )
      : t(
          "written.channel.wechatSessionExpired",
          "「{channel}」登录已过期，无法继续回推。请前往外部渠道设置重新扫码登录。",
          { channel: channelLabel },
        );
  }
  if (info.muted && info.reason?.trim()) {
    return t(
      "written.channel.deliveryFailedMutedGeneric",
      "「{channel}」回推失败（{reason}），同类失败已暂停重复提醒；收到新入站消息或恢复连接后自动解除。",
      { channel: channelLabel, reason: info.reason.trim() },
    );
  }
  return msg.text;
}

export function resolveActionResultStatus(
  msg: Partial<Pick<SecretaryMessage, "actionResult" | "text">>,
): "approved" | "rejected" | "failed" {
  const explicit = msg.actionResult?.status;
  if (explicit === "approved" || explicit === "rejected" || explicit === "failed") {
    return explicit;
  }
  const text = msg.text ?? "";
  if (/已拒绝|被拒绝/.test(text)) return "rejected";
  if (/失败|未完成|未能执行|未能恢复/.test(text)) return "failed";
  return "approved";
}

/**
 * Classifies a secretary private-chat system message into the 4-tier visual system
 * with zero backend changes. Non-system messages return `null`.
 */
export function classifySecretarySystemNotice(
  msg: SecretaryNoticeInput,
): SecretaryNoticeClassification | null {
  if (msg.role !== "system") return null;
  const trimmed = (msg.text ?? "").trim();

  if (msg.kind === "action-result") {
    const status = resolveActionResultStatus(msg);
    if (status === "failed") {
      return {
        tier: 3,
        variant: "error",
        subtype: "action-failed",
        foldGroup: null,
        lowNoiseHideable: false,
        neverFold: true,
      };
    }
    if (status === "rejected") {
      return {
        tier: 4,
        variant: "rejected",
        subtype: "action-rejected",
        foldGroup: null,
        lowNoiseHideable: false,
        neverFold: false,
      };
    }
    if (msg.actionResult?.status === "approved") {
      return {
        tier: 1,
        variant: "manual-action",
        subtype: "action-manual",
        foldGroup: null,
        lowNoiseHideable: false,
        neverFold: false,
      };
    }
    return {
      tier: 1,
      variant: "auto-action",
      subtype: "action-auto",
      foldGroup: "auto-action",
      lowNoiseHideable: false,
      neverFold: false,
    };
  }

  if (msg.kind === "patrol" || (!msg.kind && LEGACY_PATROL_JSON_RE.test(trimmed))) {
    return {
      tier: 1,
      variant: "patrol",
      subtype: "patrol",
      foldGroup: "patrol",
      lowNoiseHideable: true,
      neverFold: false,
    };
  }

  if (msg.kind === "scheduled-task") {
    return {
      tier: 1,
      variant: "scheduled-task",
      subtype: "scheduled-task",
      foldGroup: "scheduled-task",
      lowNoiseHideable: true,
      neverFold: false,
    };
  }

  if (msg.kind === "group-reply") {
    return {
      tier: 2,
      variant: "collab",
      subtype: "group-reply",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
    };
  }

  if (msg.kind === "team-plan" || (!msg.kind && LEGACY_TEAM_PLAN_RE.test(trimmed))) {
    return {
      tier: 2,
      variant: "collab",
      subtype: "team-plan",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
    };
  }

  if (msg.kind === "boundary-approval") {
    return {
      tier: 2,
      variant: "collab",
      subtype: "boundary-approval",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
    };
  }

  if (msg.kind === "recovery" || (!msg.kind && LEGACY_RECOVERY_RE.test(trimmed))) {
    return {
      tier: 2,
      variant: "handoff",
      subtype: "recovery",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
    };
  }

  if (isInterruptedSecretaryTurnNotice(msg)) {
    return {
      tier: 4,
      variant: "rejected",
      subtype: "turn-interrupted",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
    };
  }

  if (msg.kind === "turn-failed") {
    return {
      tier: 3,
      variant: "error",
      subtype: "turn-failed",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
    };
  }

  if (msg.kind === "channel-delivery-failed") {
    return {
      tier: 3,
      variant: "error",
      subtype: "channel-delivery-failed",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
    };
  }

  if (msg.kind === "channel-delivery-warning") {
    return {
      tier: 3,
      variant: "warn",
      subtype: "channel-delivery-warning",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
    };
  }

  if (msg.kind === "escalation") {
    return {
      tier: 3,
      variant: "warn",
      subtype: "escalation",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
    };
  }

  if (msg.kind === "quota-alert") {
    const exhausted = msg.quotaAlert?.level === "exhausted";
    return {
      tier: 3,
      variant: exhausted ? "error" : "warn",
      subtype: exhausted ? "quota-exhausted" : "quota-low",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
    };
  }

  // Fallback for unknown system notices: Tier 2 card, never hidden.
  return {
    tier: 2,
    variant: "collab",
    subtype: "generic",
    foldGroup: null,
    lowNoiseHideable: false,
    neverFold: false,
  };
}

/**
 * Classifies a project group chat system message (`from === "system"`) into the 4-tier
 * visual system using deterministic structured fields and backend message templates.
 * Unknown system messages safely fall back to Tier 2 (`lowNoiseHideable: false`).
 */
export function classifyGroupSystemNotice(
  msg: GroupNoticeInput,
  deliveries?: readonly GroupDeliveryHint[],
): GroupNoticeClassification | null {
  if (msg.from !== "system") return null;
  const trimmed = (msg.text ?? "").trim();

  const hasSandboxDelivery = Boolean(
    deliveries?.some((d) => d.xDeliveryError?.code === "SANDBOX_WRITE_DENIED"),
  );
  const hasDeliveryFailure = hasUnrecoveredDeliveryFailure(deliveries);
  const isKnownBoundaryRejected =
    !hasSandboxDelivery && !hasDeliveryFailure && GROUP_REJECTED_RE.test(trimmed);
  const sandboxDenied =
    hasSandboxDelivery || (!isKnownBoundaryRejected && GROUP_SANDBOX_ERROR_RE.test(trimmed));
  const idleLevel =
    msg.xIdleWatch && typeof msg.xIdleWatch === "object" && "level" in msg.xIdleWatch
      ? (msg.xIdleWatch as { level?: unknown }).level
      : undefined;

  // Priority 1: G5a critical error / sandbox denial / no-fallback halt (Tier 3 vermilion)
  if (sandboxDenied) {
    return {
      tier: 3,
      variant: "error",
      subtype: "sandbox-denied",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
      sandboxDenied: true,
    };
  }
  if ((!isKnownBoundaryRejected && GROUP_CRITICAL_ERROR_RE.test(trimmed)) || hasDeliveryFailure) {
    return {
      tier: 3,
      variant: "error",
      subtype: "delivery-error",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
      sandboxDenied: false,
    };
  }

  // Priority 2: G5a severe stall / unverified delivery warning (Tier 3 warm orange)
  if (idleLevel === 2 || (!isKnownBoundaryRejected && GROUP_STALLED_WARN_RE.test(trimmed))) {
    return {
      tier: 3,
      variant: "warn",
      subtype: "stalled",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: true,
      sandboxDenied: false,
    };
  }

  // Priority 3: G5b rejected / cancelled boundary or team-plan request (Tier 4 dashed)
  if (GROUP_REJECTED_RE.test(trimmed)) {
    return {
      tier: 4,
      variant: "rejected",
      subtype: "boundary-rejected",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
      sandboxDenied: false,
    };
  }

  // Priority 4: G1 scheduled wake / scheduled task (Tier 1 low-noise)
  const hasScheduledDelivery = Boolean(deliveries?.some((d) => d.reason === "SCHEDULED_TASK"));
  if (hasScheduledDelivery || GROUP_SCHEDULED_WAKE_RE.test(trimmed)) {
    const isTask = hasScheduledDelivery || trimmed.includes("【Hikoo 定时任务】");
    return {
      tier: 1,
      variant: isTask ? "scheduled-task" : "patrol",
      subtype: "scheduled-wake",
      foldGroup: "scheduled-wake",
      lowNoiseHideable: true,
      neverFold: false,
      sandboxDenied: false,
    };
  }

  // Priority 5: G2 routine idle reminder level 1 (Tier 1 low-noise warm hint)
  if (idleLevel === 1 || GROUP_IDLE_ROUTINE_RE.test(trimmed)) {
    return {
      tier: 1,
      variant: "idle-routine",
      subtype: "idle-routine",
      foldGroup: "idle-routine",
      lowNoiseHideable: true,
      neverFold: false,
      sandboxDenied: false,
    };
  }

  // Priority 6: G3 fallback switch / origin restore / session rotation (Tier 2 cyan handoff)
  const hasAutoRotateDelivery = Boolean(
    deliveries?.some((d) => d.reason === "AUTO_ROTATE_HANDOFF"),
  );
  if (hasAutoRotateDelivery || GROUP_FALLBACK_HANDOFF_RE.test(trimmed)) {
    return {
      tier: 2,
      variant: "handoff",
      subtype: "fallback-handoff",
      foldGroup: null,
      lowNoiseHideable: false,
      neverFold: false,
      sandboxDenied: false,
    };
  }

  // Priority 7: G4 auto-close / lifecycle / collaboration & safe fallback for unknown notices (Tier 2 warm gold)
  return {
    tier: 2,
    variant: "collab",
    subtype: "lifecycle-collab",
    foldGroup: null,
    lowNoiseHideable: false,
    neverFold: false,
    sandboxDenied: false,
  };
}

export type SecretaryRenderItem<T extends SecretaryMessage = SecretaryMessage> =
  | { type: "message"; key: string; msg: T; day?: string; maxSeq: number; ids: string[] }
  | {
      type: "system-notice";
      key: string;
      msg: T;
      classification: SecretaryNoticeClassification;
      day?: string;
      maxSeq: number;
      ids: string[];
    }
  | { type: "action-batch"; key: string; day?: string; items: T[]; latest: T; maxSeq: number; ids: string[] }
  | { type: "patrol-run"; key: string; day?: string; older: T[]; latest: T; maxSeq: number; ids: string[] }
  | { type: "scheduled-run"; key: string; day?: string; items: T[]; latest: T; maxSeq: number; ids: string[] };

/**
 * Segments ordered secretary messages into render blocks:
 * - Consecutive same-day `auto-action` items (>= 2) fold into `action-batch`; a single item stays unfolded.
 * - `manual-action` never merges with `auto-action`.
 * - Any Tier 3 failure (`action-failed`, `turn-failed`, etc.) breaks consecutive runs and renders exposed.
 * - Consecutive same-day `patrol` items collapse older records into `patrol-run`.
 * - Consecutive same-day `scheduled-task` items (>= 2) collapse into `scheduled-run`.
 */
export function segmentSecretaryTimelineItems<T extends SecretaryMessage>(
  messages: readonly T[],
  formatDayFn: (ts: string) => string,
): SecretaryRenderItem<T>[] {
  const items: SecretaryRenderItem<T>[] = [];
  let lastDay = "";
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];
    const day = formatDayFn(msg.ts);
    const showDay = Boolean(day && day !== lastDay);
    if (day) lastDay = day;

    if (msg.role !== "system") {
      items.push({
        type: "message",
        key: msg.id,
        msg,
        day: showDay ? day : undefined,
        maxSeq: msg.seq,
        ids: [msg.id],
      });
      i += 1;
      continue;
    }

    const cls = classifySecretarySystemNotice(msg)!;

    if (cls.foldGroup === "patrol") {
      const run: T[] = [msg];
      let j = i + 1;
      while (j < messages.length) {
        const next = messages[j];
        if (formatDayFn(next.ts) !== day) break;
        const nextCls = classifySecretarySystemNotice(next);
        if (nextCls?.foldGroup !== "patrol") break;
        run.push(next);
        j += 1;
      }
      const latest = run[run.length - 1];
      items.push({
        type: "patrol-run",
        key: `patrol:${run[0].id}`,
        day: showDay ? day : undefined,
        older: run.slice(0, -1),
        latest,
        maxSeq: latest.seq,
        ids: run.map((m) => m.id),
      });
      i = j;
      continue;
    }

    if (cls.foldGroup === "auto-action" || cls.foldGroup === "scheduled-task") {
      const targetGroup = cls.foldGroup;
      const run: T[] = [msg];
      let j = i + 1;
      while (j < messages.length) {
        const next = messages[j];
        if (formatDayFn(next.ts) !== day) break;
        const nextCls = classifySecretarySystemNotice(next);
        if (nextCls?.foldGroup !== targetGroup) break;
        run.push(next);
        j += 1;
      }
      if (run.length >= 2) {
        const latest = run[run.length - 1];
        items.push({
          type: targetGroup === "auto-action" ? "action-batch" : "scheduled-run",
          key: `${targetGroup}:${run[0].id}`,
          day: showDay ? day : undefined,
          items: run,
          latest,
          maxSeq: latest.seq,
          ids: run.map((m) => m.id),
        });
      } else {
        items.push({
          type: "system-notice",
          key: msg.id,
          msg,
          classification: cls,
          day: showDay ? day : undefined,
          maxSeq: msg.seq,
          ids: [msg.id],
        });
      }
      i = j;
      continue;
    }

    items.push({
      type: "system-notice",
      key: msg.id,
      msg,
      classification: cls,
      day: showDay ? day : undefined,
      maxSeq: msg.seq,
      ids: [msg.id],
    });
    i += 1;
  }

  return items;
}

export interface GroupTimelineRowLike {
  msg: Pick<ChatMessage, "id" | "seq" | "from" | "text"> & {
    xIdleWatch?: GroupIdleWatchHint | unknown;
  };
  day: string;
  showDay: boolean;
  deliveries?: readonly GroupDeliveryHint[];
}

export type GroupRenderBlock<T extends GroupTimelineRowLike> =
  | { type: "row"; key: string; row: T; maxSeq: number; ids: string[] }
  | {
      type: "system-single";
      key: string;
      row: T;
      classification: GroupNoticeClassification;
      day?: string;
      maxSeq: number;
      ids: string[];
    }
  | {
      type: "system-batch";
      key: string;
      foldGroup: GroupFoldGroup;
      classification: GroupNoticeClassification;
      day?: string;
      items: T[];
      latest: T;
      maxSeq: number;
      ids: string[];
    };

/**
 * Segments group chat rows so regular member/user/secretary rows stay on their memoized
 * `ChatMessageRow` path while `from === "system"` notices classify into the 4-tier cards
 * and fold consecutive same-day Tier 1 low-noise notices (`scheduled-wake` / `idle-routine`).
 */
export function segmentGroupTimelineItems<T extends GroupTimelineRowLike>(
  rows: readonly T[],
): GroupRenderBlock<T>[] {
  const blocks: GroupRenderBlock<T>[] = [];
  let i = 0;

  while (i < rows.length) {
    const row = rows[i];
    if (row.msg.from !== "system") {
      blocks.push({
        type: "row",
        key: row.msg.id,
        row,
        maxSeq: row.msg.seq,
        ids: [row.msg.id],
      });
      i += 1;
      continue;
    }

    const cls = classifyGroupSystemNotice(row.msg, row.deliveries)!;
    const day = row.showDay ? row.day : undefined;

    if (cls.foldGroup) {
      const targetGroup = cls.foldGroup;
      const run: T[] = [row];
      let j = i + 1;
      while (j < rows.length) {
        const next = rows[j];
        if (next.msg.from !== "system" || next.day !== row.day) break;
        const nextCls = classifyGroupSystemNotice(next.msg, next.deliveries);
        if (nextCls?.foldGroup !== targetGroup) break;
        run.push(next);
        j += 1;
      }
      if (run.length >= 2) {
        const latest = run[run.length - 1];
        const latestCls = classifyGroupSystemNotice(latest.msg, latest.deliveries) ?? cls;
        blocks.push({
          type: "system-batch",
          key: `grp-sys:${targetGroup}:${run[0].msg.id}`,
          foldGroup: targetGroup,
          classification: latestCls,
          day,
          items: run,
          latest,
          maxSeq: latest.msg.seq,
          ids: run.map((r) => r.msg.id),
        });
      } else {
        blocks.push({
          type: "system-single",
          key: row.msg.id,
          row,
          classification: cls,
          day,
          maxSeq: row.msg.seq,
          ids: [row.msg.id],
        });
      }
      i = j;
      continue;
    }

    blocks.push({
      type: "system-single",
      key: row.msg.id,
      row,
      classification: cls,
      day,
      maxSeq: row.msg.seq,
      ids: [row.msg.id],
    });
    i += 1;
  }

  return blocks;
}

export interface ParsedPatrol {
  summary: string;
  tone: "neutral" | "warn";
  detailText: string | null;
}

export function parsePatrolMessage(rawText: string): ParsedPatrol {
  const trimmed = rawText.trim();
  const legacyMatch = LEGACY_PATROL_JSON_RE.exec(trimmed);
  if (legacyMatch) {
    const rawJson = legacyMatch[1];
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        const total = parsed.length;
        const issueCount = parsed.filter((row) => {
          if (!row || typeof row !== "object") return false;
          const item = row as Record<string, unknown>;
          const progress = item.progress as Record<string, unknown> | undefined;
          return Boolean(
            item.error ||
              (Array.isArray(item.problems) && item.problems.length > 0) ||
              (Array.isArray(item.blocked) && item.blocked.length > 0) ||
              progress?.status === "blocked",
          );
        }).length;
        const summary =
          total === 0
            ? t("written.sn.patrol.legacyEmpty", "定时巡检 · 无待跟进组（历史记录）")
            : issueCount > 0
              ? t("written.sn.patrol.legacyIssue", "定时巡检 · {count} 组异常/阻塞（历史记录）", { count: issueCount })
              : t("written.sn.patrol.legacyOk", "定时巡检 · {count} 个项目组正常（历史记录）", { count: total });
        return {
          summary,
          tone: issueCount > 0 ? "warn" : "neutral",
          detailText: JSON.stringify(parsed, null, 2),
        };
      }
    } catch {
      // Fallback safely when legacy JSON is truncated or malformed.
    }
    const looksWarn = /"status"\s*:\s*"blocked"|"error"\s*:\s*"|"blocked"\s*:\s*\[\s*"|"problems"\s*:\s*\[\s*\{/.test(rawJson);
    return {
      summary: looksWarn
        ? t("written.sn.patrol.legacyWarn", "定时巡检 · 发现异常/阻塞（历史记录）")
        : t("written.sn.patrol.legacyDetail", "定时巡检 · 历史详情记录"),
      tone: looksWarn ? "warn" : "neutral",
      detailText: rawJson,
    };
  }

  const chars = Array.from(trimmed);
  const isLong = chars.length > 80 || trimmed.includes("\n");
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() || t("written.sn.patrol.defaultTitle", "定时巡检");
  const summary =
    Array.from(firstLine).length > 60
      ? `${Array.from(firstLine).slice(0, 60).join("")}…`
      : firstLine;
  const tone = /异常|阻塞|失败/.test(trimmed) ? "warn" : "neutral";
  return { summary, tone, detailText: isLong ? trimmed : null };
}

export function truncateSingleLine(raw: string, maxChars = 68): string {
  const firstLine = raw
    .trim()
    .replace(/^【Hikoo 定时任务】\s*/, "")
    .split(/\r?\n/, 1)[0]
    ?.trim() ?? "";
  const chars = Array.from(firstLine);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : firstLine;
}

export function isLongNoticeBody(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (Array.from(trimmed).length > 120) return true;
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.length >= 4;
}

export function summarizeActionBatchCategories(
  items: readonly Pick<SecretaryMessage, "text">[],
): string {
  const counts = new Map<string, number>();
  const bump = (label: string) => {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  };
  for (const item of items) {
    const text = item.text ?? "";
    if (/新建项目组|创建项目组|创建组|groups\.create|create[-_ ]?group/i.test(text)) {
      bump(t("written.sn.actionCat.create", "建组"));
    } else if (/发群消息|发送消息|发消息|群消息|chat\.send|group[-_ ]?message/i.test(text)) {
      bump(t("written.sn.actionCat.message", "发消息"));
    } else if (/启动成员|停止成员|重启成员|停用成员|启用成员|members\./i.test(text)) {
      bump(t("written.sn.actionCat.member", "成员运维"));
    } else if (/工作区|沙箱|worktree|workspaces\./i.test(text)) {
      bump(t("written.sn.actionCat.workspace", "改工作区"));
    } else if (/进度|进展|progress/i.test(text)) {
      bump(t("written.sn.actionCat.progress", "更新进度"));
    } else if (/配置|偏好|巡检|网关|渠道|身份|secretary\.|preferences\.|channels\.|gateway\./i.test(text)) {
      bump(t("written.sn.actionCat.config", "改配置"));
    } else if (/查询|核验|校验|读取|检查|状态|额度|status|inspect|list|get/i.test(text)) {
      bump(t("written.sn.actionCat.inspect", "查状态"));
    } else {
      bump(t("written.sn.actionCat.other", "执行"));
    }
  }
  return Array.from(counts.entries())
    .map(([label, n]) => `${label} ×${n}`)
    .join(" · ");
}
