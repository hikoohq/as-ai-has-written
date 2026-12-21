import { useMemo, useState } from "react";
import { Button, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  collectChatFallbackAlerts,
  fallbackOriginDisplayLabel,
  formatFallbackHoursCompact,
  formatFallbackWaitHours,
  getFallbackActionGuard,
  type ChatFallbackAlertItem,
} from "./member-fallback.js";
import type { GroupMember, IdentityOption, MemberFallbackStatus, MemberStatusItem } from "./types.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";

export interface GroupFallbackBannerProps {
  members: readonly GroupMember[];
  statuses: ReadonlyMap<string, MemberStatusItem>;
  identities?: readonly IdentityOption[];
  groupActive?: boolean;
  groupLifecycle?: "active" | "paused" | "completed";
  onApplyFallback: (memberId: string, identityId?: string) => Promise<void>;
  onRestoreFallback: (memberId: string) => Promise<void>;
  onEditMemberIdentity: (memberId: string) => void;
}

export function isPrimaryUnavailableDecision(
  dec?: NonNullable<MemberStatusItem["fallback"]>["decision"],
): boolean {
  return Boolean(dec && (dec.reason === "primary_unavailable" || dec.primaryUnavailable === true));
}

export function formatFallbackDecisionCopy(
  status: NonNullable<MemberStatusItem["fallback"]>,
  locale: "zh-CN" | "en",
): string {
  const dec = status.decision;
  if (!dec) return "";
  const recommended = status.recommendedLabel?.trim() || dec.recommendedFallback || "";

  if (dec.decision === "fallback" && dec.reason === "primary_unavailable") {
    return t(
      "written.fallback.card.primaryUnavailableFallbackDesc",
      "主身份当前待配置或不可用，建议切换至「{target}」顶班运行。",
      { target: recommended },
    );
  }
  if (dec.decision === "none_available" && dec.primaryUnavailable === true) {
    if (dec.reason === "no_candidates_configured") {
      return t(
        "written.fallback.card.primaryUnavailableNoCandidatesDesc",
        "主身份当前待配置或不可用，且该席位未配置备选身份，请前往「身份」配齐引擎或改选其他身份。",
      );
    }
    return t(
      "written.fallback.card.primaryUnavailableAllUnavailableDesc",
      "主身份与备选身份链当前均待配置或不可用，请前往「身份」至少配齐一个可用身份。",
    );
  }

  const wait = formatFallbackWaitHours(dec.waitHours, locale, {
    thresholdHours: dec.maxWaitHours,
    exceedsThreshold: dec.decision !== "wait",
  });
  const threshold = formatFallbackHoursCompact(dec.maxWaitHours);

  if (dec.decision === "wait") {
    return t(
      "written.fallback.card.waitDesc",
      "预计等待 {wait}（未超阈值 {threshold}），建议等待额度恢复。",
      { wait, threshold },
    );
  }
  if (dec.decision === "fallback") {
    return dec.waitHours === null
      ? t(
          "written.fallback.card.fallbackLongDesc",
          "额度长期受限（超过阈值 {threshold}），建议切换至「{target}」续跑。",
          { threshold, target: recommended },
        )
      : t(
          "written.fallback.card.fallbackDesc",
          "预计等待 {wait}（超过阈值 {threshold}），建议切换至「{target}」续跑。",
          { wait, threshold, target: recommended },
        );
  }
  if (dec.reason === "no_candidates_configured") {
    return dec.waitHours === null
      ? t(
          "written.fallback.card.noCandidatesLongDesc",
          "额度长期受限（超过阈值 {threshold}），该席位未配置备选身份。",
          { threshold },
        )
      : t(
          "written.fallback.card.noCandidatesDesc",
          "预计等待 {wait}（超过阈值 {threshold}），该席位未配置备选身份。",
          { wait, threshold },
        );
  }
  return dec.waitHours === null
    ? t(
        "written.fallback.card.allUnavailableLongDesc",
        "额度长期受限（超过阈值 {threshold}），备选身份链当前均不可用。",
        { threshold },
      )
    : t(
        "written.fallback.card.allUnavailableDesc",
        "预计等待 {wait}（超过阈值 {threshold}），备选身份链当前均不可用。",
        { wait, threshold },
      );
}

export function GroupFallbackBanner({
  members,
  statuses,
  identities,
  groupActive = true,
  groupLifecycle,
  onApplyFallback,
  onRestoreFallback,
  onEditMemberIdentity,
}: GroupFallbackBannerProps) {
  const rawLocale = useUiLocale();
  const locale: "zh-CN" | "en" = rawLocale === "en" ? "en" : "zh-CN";
  const { identities: ctxIdentities } = useWrittenIdentityContext();
  const effectiveIdentities = identities ?? ctxIdentities;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const resolvedLifecycle: "active" | "paused" | "completed" =
    groupLifecycle ?? (groupActive ? "active" : "paused");

  const alerts = useMemo<ChatFallbackAlertItem[]>(
    () => collectChatFallbackAlerts(members, statuses, effectiveIdentities),
    [members, statuses, effectiveIdentities],
  );

  if (alerts.length === 0) return null;

  const hasBlockedApply = alerts.some(
    (item) =>
      item.kind === "decision" &&
      getFallbackActionGuard({
        groupLifecycle: resolvedLifecycle,
        action: "apply",
        memberBusy: item.memberBusy,
      }).reason === "group_inactive",
  );
  const hasBlockedRestore = alerts.some(
    (item) =>
      item.kind === "recovered" &&
      getFallbackActionGuard({
        groupLifecycle: resolvedLifecycle,
        action: "restore",
        memberBusy: item.memberBusy,
      }).reason === "group_inactive",
  );
  const hasAnyLifecycleBlock = hasBlockedApply || hasBlockedRestore;
  const hasRecoveredAlert = alerts.some((item) => item.kind === "recovered");
  const inactiveSummaryText =
    resolvedLifecycle === "completed"
      ? t("written.fallback.card.groupArchivedHint", "项目组已归档，无法执行身份切换或回切。")
      : hasRecoveredAlert
        ? t(
            "written.fallback.card.groupPausedPartialHint",
            "项目组已暂停，恢复进行后可切换备选身份；原身份已恢复的席位可直接切回。",
          )
        : t("written.fallback.card.groupPausedApplyHint", "项目组已暂停，恢复进行后可切换至备选身份。");

  const runAction = (key: string, fn: () => Promise<void>) => {
    if (busyKey) return;
    setBusyKey(key);
    void fn().finally(() => setBusyKey((cur) => (cur === key ? null : cur)));
  };

  return (
    <div
      className="written-fallback-banner-stack"
      data-alert-count={alerts.length}
      aria-label={t("written.fallback.bannerAria", "成员额度降级与恢复提示")}
    >
      {(alerts.length > 1 || hasAnyLifecycleBlock) && (
        <div className="written-fallback-banner-summary">
          {alerts.length > 1 && (
            <span className="written-fallback-banner-count">
              {t("written.fallback.bannerSummary", "共 {n} 条成员额度与恢复提示", { n: alerts.length })}
            </span>
          )}
          {hasAnyLifecycleBlock && (
            <span className="written-fallback-banner-inactive-hint">
              {inactiveSummaryText}
            </span>
          )}
        </div>
      )}
      {alerts.map((item) => {
        const guard = getFallbackActionGuard({
          groupLifecycle: resolvedLifecycle,
          action: item.kind === "recovered" ? "restore" : "apply",
          memberBusy: item.memberBusy,
        });
        if (item.kind === "recovered") {
          const origin = fallbackOriginDisplayLabel(item.status);
          const actionKey = `restore:${item.memberId}`;
          const isBusy = busyKey === actionKey;
          const restoreTip =
            guard.reason === "group_inactive"
              ? t("written.fallback.card.groupArchivedRestoreTip", "项目组已归档，无法切回原身份")
              : guard.reason === "member_busy"
                ? t("written.fallback.card.restoreBusyTip", "该成员正在执行回合，空闲后可切回原身份")
                : undefined;
          return (
            <div
              key={actionKey}
              className="written-fallback-card is-recovered"
              data-fallback-card="recovered"
              data-member-id={item.memberId}
              role="status"
            >
              <div className="written-fallback-card-main">
                <span className="written-fallback-card-dot is-ok" aria-hidden="true" />
                <span className="written-fallback-card-member">{item.memberName}</span>
                <span className="written-fallback-card-text">
                  {origin
                    ? t("written.fallback.card.originRecoveredNamed", "原身份「{origin}」已恢复可用", { origin })
                    : t("written.fallback.card.originRecovered", "原身份已恢复可用")}
                </span>
              </div>
              <div className="written-fallback-card-actions">
                <Button
                  size="small"
                  variant="quiet"
                  busy={isBusy}
                  disabled={busyKey !== null || guard.disabled}
                  title={restoreTip}
                  onClick={() => {
                    if (!guard.disabled) runAction(actionKey, () => onRestoreFallback(item.memberId));
                  }}
                >
                  {t("written.fallback.card.restoreBtn", "切回原身份")}
                </Button>
              </div>
            </div>
          );
        }

        const dec = item.status.decision!;
        const recommendedId = dec.recommendedFallback;
        const recommendedLabel = item.status.recommendedLabel?.trim() || recommendedId || "";
        const canSwitch = dec.decision === "fallback" && Boolean(recommendedId);
        const actionKey = `apply:${item.memberId}`;
        const isBusy = busyKey === actionKey;
        const desc = formatFallbackDecisionCopy(item.status, locale);
        const applyTip =
          guard.reason === "group_inactive"
            ? t("written.fallback.card.groupInactiveTip", "项目组未处于进行中，请先恢复项目组后再切换身份")
            : guard.reason === "member_busy"
              ? t("written.fallback.card.applyBusyTip", "该成员正在执行回合，空闲后可切换至备选身份")
              : undefined;

        return (
          <div
            key={actionKey}
            className={`written-fallback-card is-exhausted${dec.decision === "wait" ? " is-wait" : ""}`}
            data-fallback-card={dec.decision}
            data-member-id={item.memberId}
            role="status"
          >
            <div className="written-fallback-card-main">
              <span className="written-fallback-card-dot is-exhausted" aria-hidden="true" />
              <span className="written-fallback-card-member">{item.memberName}</span>
              <span className="written-fallback-card-badge">
                {isPrimaryUnavailableDecision(dec)
                  ? t("written.fallback.card.primaryUnavailableBadge", "主身份待配置")
                  : t("written.quota.exhausted", "已耗尽")}
              </span>
              <span className="written-fallback-card-text">{desc}</span>
            </div>
            <div className="written-fallback-card-actions">
              {canSwitch && (
                <Button
                  size="small"
                  variant="primary"
                  busy={isBusy}
                  disabled={busyKey !== null || guard.disabled}
                  title={applyTip}
                  onClick={() => {
                    if (!guard.disabled) runAction(actionKey, () => onApplyFallback(item.memberId, recommendedId));
                  }}
                >
                  {t("written.fallback.card.switchToBtn", "切换至 {target} 续跑", {
                    target: recommendedLabel,
                  })}
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                disabled={busyKey !== null}
                onClick={() => onEditMemberIdentity(item.memberId)}
              >
                {t("written.fallback.card.changeOtherBtn", "更换其他身份")}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface SecretaryFallbackBannerProps {
  secretaryName: string;
  enabled: boolean;
  busy: boolean;
  tuiActive?: boolean;
  fallbackStatus?: MemberFallbackStatus | null;
  onApplyFallback: (identityId?: string) => Promise<void>;
  onRestoreFallback: () => Promise<void>;
  onEditIdentity?: () => void;
  variant?: "chat" | "config";
}

export function SecretaryFallbackBanner({
  secretaryName,
  enabled,
  busy,
  tuiActive = false,
  fallbackStatus,
  onApplyFallback,
  onRestoreFallback,
  onEditIdentity,
  variant = "chat",
}: SecretaryFallbackBannerProps) {
  const rawLocale = useUiLocale();
  const locale: "zh-CN" | "en" = rawLocale === "en" ? "en" : "zh-CN";
  const [busyKey, setBusyKey] = useState<"apply" | "restore" | null>(null);

  if (!enabled || !fallbackStatus) return null;
  const hasDecision = Boolean(fallbackStatus.decision);
  const hasRecovered = Boolean(fallbackStatus.active && fallbackStatus.originRecovered);
  if (!hasDecision && !hasRecovered) return null;

  const runAction = (key: "apply" | "restore", fn: () => Promise<void>) => {
    if (busyKey) return;
    setBusyKey(key);
    void fn().finally(() => setBusyKey((cur) => (cur === key ? null : cur)));
  };

  const guard = getFallbackActionGuard({ groupActive: enabled && !tuiActive, memberBusy: busy });
  const dec = fallbackStatus.decision;
  const recommendedId = dec?.recommendedFallback;
  const recommendedLabel = fallbackStatus.recommendedLabel?.trim() || recommendedId || "";
  const canSwitch = dec?.decision === "fallback" && Boolean(recommendedId);
  const origin = fallbackOriginDisplayLabel(fallbackStatus);

  const applyTip = tuiActive
    ? t("written.fallback.sec.tuiTip", "原生 TUI 接管期间暂不可切换身份，请先退出 TUI")
    : guard.reason === "member_busy"
      ? t("written.fallback.sec.applyBusyTip", "秘书正在执行回合，空闲后可切换至备选身份")
      : undefined;
  const restoreTip = tuiActive
    ? t("written.fallback.sec.tuiRestoreTip", "原生 TUI 接管期间暂不可切回原身份，请先退出 TUI")
    : guard.reason === "member_busy"
      ? t("written.fallback.sec.restoreBusyTip", "秘书正在执行回合，空闲后可切回原身份")
      : undefined;

  return (
    <div
      className={`written-fallback-banner-stack${variant === "config" ? " is-inline" : ""}`}
      data-secretary-fallback-banner=""
      data-alert-count={(hasDecision ? 1 : 0) + (hasRecovered ? 1 : 0)}
      aria-label={t("written.fallback.sec.bannerAria", "秘书额度降级与恢复提示")}
    >
      {hasDecision && dec && (
        <div
          className={`written-fallback-card is-exhausted${dec.decision === "wait" ? " is-wait" : ""}`}
          data-fallback-card={dec.decision}
          role="status"
        >
          <div className="written-fallback-card-main">
            <span className="written-fallback-card-dot is-exhausted" aria-hidden="true" />
            <span className="written-fallback-card-member">{secretaryName}</span>
            <span className="written-fallback-card-badge">
              {isPrimaryUnavailableDecision(dec)
                ? t("written.fallback.card.primaryUnavailableBadge", "主身份待配置")
                : t("written.quota.exhausted", "已耗尽")}
            </span>
            <span className="written-fallback-card-text">
              {formatFallbackDecisionCopy(fallbackStatus, locale)}
            </span>
          </div>
          <div className="written-fallback-card-actions">
            {canSwitch && (
              <Button
                size="small"
                variant="primary"
                busy={busyKey === "apply"}
                disabled={busyKey !== null || guard.disabled}
                title={applyTip}
                onClick={() => {
                  if (!guard.disabled) runAction("apply", () => onApplyFallback(recommendedId));
                }}
              >
                {t("written.fallback.card.switchToBtn", "切换至 {target} 续跑", {
                  target: recommendedLabel,
                })}
              </Button>
            )}
            {onEditIdentity && (
              <Button
                size="small"
                variant="quiet"
                disabled={busyKey !== null}
                onClick={onEditIdentity}
              >
                {t("written.fallback.card.changeOtherBtn", "更换其他身份")}
              </Button>
            )}
          </div>
        </div>
      )}

      {hasRecovered && (
        <div
          className="written-fallback-card is-recovered"
          data-fallback-card="recovered"
          role="status"
        >
          <div className="written-fallback-card-main">
            <span className="written-fallback-card-dot is-ok" aria-hidden="true" />
            <span className="written-fallback-card-member">{secretaryName}</span>
            <span className="written-fallback-card-text">
              {origin
                ? t("written.fallback.card.originRecoveredNamed", "原身份「{origin}」已恢复可用", { origin })
                : t("written.fallback.card.originRecovered", "原身份已恢复可用")}
            </span>
          </div>
          <div className="written-fallback-card-actions">
            <Button
              size="small"
              variant="quiet"
              busy={busyKey === "restore"}
              disabled={busyKey !== null || guard.disabled}
              title={restoreTip}
              onClick={() => {
                if (!guard.disabled) runAction("restore", onRestoreFallback);
              }}
            >
              {t("written.fallback.card.restoreBtn", "切回原身份")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
