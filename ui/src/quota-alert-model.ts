import {
  primaryQuotaWindowKey,
  type QuotaScopeKind,
  type QuotaUnit,
  type QuotaWindow,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import {
  buildQuotaTooltipWindows,
  formatQuotaWindowLabel,
  isPaidCreditsQuotaFallback,
  shouldOmitQuotaBucketPrefix,
  stripQuotaWindowBucketPrefix,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

export interface QuotaAlertDisplayData {
  scope: QuotaScopeKind;
  scopeId: string;
  scopeName?: string;
  level: "low" | "exhausted";
  windowKey: string;
  windowLabel?: string;
  usedPercent?: number;
  remaining?: number;
  limit?: number;
  unit?: QuotaUnit;
  resetsAt?: string;
  affectedNames?: string[];
}

export function isQuotaAuthError(
  quota?: Pick<UnifiedQuotaSnapshot, "errorKind"> | null,
): quota is UnifiedQuotaSnapshot & { errorKind: "auth" } {
  return quota?.errorKind === "auth";
}

export function isQuotaAlertState(
  quota?: Pick<UnifiedQuotaSnapshot, "state" | "errorKind"> | null,
): quota is UnifiedQuotaSnapshot & { state: "low" | "exhausted" } {
  if (quota?.errorKind === "auth") return false;
  return quota?.state === "low" || quota?.state === "exhausted";
}

function formatGroupedNumber(value: number, minFractionDigits = 0, maxFractionDigits = 2): string {
  const abs = Math.abs(value);
  const resolvedMax = minFractionDigits === 0 && abs > 0 && abs < 0.01 ? 4 : maxFractionDigits;
  try {
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: minFractionDigits,
      maximumFractionDigits: resolvedMax,
    }).format(value);
  } catch {
    const fixed = value.toFixed(resolvedMax);
    return minFractionDigits > 0 ? fixed : fixed.replace(/\.?0+$/, "");
  }
}

export function formatQuotaUnitValue(value: number, unit?: QuotaUnit): string {
  if (!Number.isFinite(value)) return "0";
  if (unit === "usd") return `$${formatGroupedNumber(value, 2, 2)}`;
  if (unit === "cny") return `¥${formatGroupedNumber(value, 2, 2)}`;
  if (unit === "percent") return `${Math.round(value)}%`;
  const rounded = formatGroupedNumber(value, 0, 2);
  return unit ? `${rounded} ${unit}` : rounded;
}

export function quotaScopeLabel(scope: QuotaScopeKind): string {
  if (scope === "account") return t("written.quota.scopeAccount", "官方账号");
  if (scope === "harness") return t("written.quota.scopeHarness", "本机引擎");
  return t("written.quota.scopeGateway", "模型网关");
}

export function formatQuotaResetCountdown(resetsAt?: string, nowMs = Date.now()): string | null {
  if (!resetsAt) return null;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec < -60) return null;
  if (diffSec < 60) return t("written.quota.resetSoon", "即将重置");
  const totalMin = Math.ceil(diffSec / 60);
  if (totalMin < 60) return t("written.quota.resetInMin", "{m} 分钟后重置", { m: totalMin });
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0
      ? t("written.quota.resetInHourMin", "{h} 小时 {m} 分钟后重置", { h: totalHours, m: remMin })
      : t("written.quota.resetInHour", "{h} 小时后重置", { h: totalHours });
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return t("written.quota.resetInDayHour", "{d} 天 {h} 小时后重置", { d: days, h: remHours });
}

function windowUsagePercent(win: QuotaWindow): number | undefined {
  if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(win.usedPercent)));
  }
  if (
    typeof win.remaining === "number" &&
    Number.isFinite(win.remaining) &&
    typeof win.limit === "number" &&
    Number.isFinite(win.limit) &&
    win.limit > 0
  ) {
    return Math.max(0, Math.min(100, Math.round((1 - win.remaining / win.limit) * 100)));
  }
  return undefined;
}

export function windowRemainingPercent(win: QuotaWindow): number | undefined {
  if (
    typeof win.remaining === "number" &&
    Number.isFinite(win.remaining) &&
    typeof win.limit === "number" &&
    Number.isFinite(win.limit) &&
    win.limit > 0
  ) {
    return Math.max(0, Math.min(100, Math.round((win.remaining / win.limit) * 100)));
  }
  if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(100 - win.usedPercent)));
  }
  return undefined;
}

function resolveQuotaWindowLabel(win?: QuotaWindow, singleBucket = false): string {
  if (!win) return "";
  const rawKey = win.key.trim();
  const rawLabel = win.label?.trim();
  if ((!rawLabel && rawKey.toLowerCase() === "balance") || rawLabel?.toLowerCase() === "balance") {
    return "";
  }
  const label = formatQuotaWindowLabel(win).trim();
  return singleBucket ? stripQuotaWindowBucketPrefix(label) : label;
}

const ACTIVE_WINDOW_TAG_FALLBACK = "当前消耗";

function formatWindowTooltipParts(
  windows?: readonly QuotaWindow[],
  nowMs = Date.now(),
  options?: { singleBucket?: boolean; activeKeys?: ReadonlySet<string> },
): { parts: string[]; hasWindowReset: boolean } {
  let hasWindowReset = false;
  const singleBucket = options?.singleBucket === true;
  const activeKeys = options?.activeKeys;
  const activeTag = t("written.quota.activeBucketTag", ACTIVE_WINDOW_TAG_FALLBACK);
  const tagged = (winKey: string, text: string) =>
    activeKeys?.has(winKey) ? `${text}（${activeTag}）` : text;
  const parts = (windows ?? [])
    .map((win) => {
      const remPct = windowRemainingPercent(win);
      const label = resolveQuotaWindowLabel(win, singleBucket);
      const winReset = formatQuotaResetCountdown(win.resetsAt, nowMs);
      let metric: string | null = null;
      if (remPct !== undefined) {
        metric = t("written.quota.remPct", "{key} 剩 {pct}%", { key: label, pct: remPct });
      } else if (typeof win.remaining === "number" && Number.isFinite(win.remaining)) {
        metric = `${label} ${t("written.quota.remaining", "剩余 {value}", {
          value: formatQuotaUnitValue(win.remaining, win.unit),
        })}`;
      }
      if (!metric) {
        if (!winReset) return activeKeys?.has(win.key) ? tagged(win.key, label || t("written.quota.inlineQuotaLabel", "额度")) : null;
        hasWindowReset = true;
        return label
          ? tagged(win.key, t("written.quota.windowWithReset", "{metric}（{reset}）", { metric: label, reset: winReset }))
          : winReset;
      }
      if (winReset) {
        hasWindowReset = true;
        return tagged(win.key, t("written.quota.windowWithReset", "{metric}（{reset}）", { metric, reset: winReset }));
      }
      return tagged(win.key, metric);
    })
    .filter((item): item is string => Boolean(item));
  return { parts, hasWindowReset };
}

/**
 * Expands the tooltip window parts to the untrimmed provider/account snapshot when it carries
 * additional buckets, keeping full bucket prefixes and tagging the current consumption windows.
 */
function resolveFullBucketTooltipParts(
  quota: UnifiedQuotaSnapshot,
  fullSnapshot?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): { parts: string[]; expanded: boolean } {
  if (!fullSnapshot) return { parts: [], expanded: false };
  const tip = buildQuotaTooltipWindows(quota, fullSnapshot, nowMs);
  if (!tip.expanded) return { parts: [], expanded: false };
  const activeTag = t("written.quota.activeBucketTag", ACTIVE_WINDOW_TAG_FALLBACK);
  const parts = tip.rows
    .map((row) => {
      const resetText = formatQuotaResetCountdown(row.resetsAt, nowMs);
      const pctText = row.remainingPct !== null
        ? t("written.quota.remPct", "{key} 剩 {pct}%", { key: row.label, pct: row.remainingPct })
        : row.label;
      const withReset = resetText
        ? t("written.quota.windowWithReset", "{metric}（{reset}）", { metric: pctText, reset: resetText })
        : pctText;
      return row.active ? `${withReset}（${activeTag}）` : withReset;
    })
    .filter(Boolean);
  return { parts, expanded: parts.length > 0 };
}

export interface QuotaTelemetrySnippet {
  inlineLabel: string;
  inlineValue: string;
  tone: "normal" | "warn" | "error";
  tooltip: string;
}

function resolvePrimaryQuotaMetric(quota: UnifiedQuotaSnapshot) {
  const primaryKey = primaryQuotaWindowKey(quota);
  const primaryWin = quota.windows?.find((w) => w.key === primaryKey) ?? quota.windows?.[0];
  const primaryRemPct = primaryWin ? windowRemainingPercent(primaryWin) : undefined;
  const primaryWinAbsText =
    primaryRemPct === undefined &&
    primaryWin &&
    typeof primaryWin.remaining === "number" &&
    Number.isFinite(primaryWin.remaining)
      ? formatQuotaUnitValue(primaryWin.remaining, primaryWin.unit ?? quota.unit)
      : undefined;
  const hasRemaining = typeof quota.remaining === "number" && Number.isFinite(quota.remaining);
  const balanceText = hasRemaining ? formatQuotaUnitValue(quota.remaining!, quota.unit) : undefined;
  return { primaryWin, primaryRemPct, primaryWinAbsText, hasRemaining, balanceText };
}

function shouldAppendTopLevelRemaining(
  quota: UnifiedQuotaSnapshot,
  windowPartsCount: number,
  hasRemaining: boolean,
): boolean {
  if (!hasRemaining) return false;
  if (windowPartsCount === 0) return true;
  // Avoid contradicting percentage-based windows (e.g. tightest 7d window 68% vs top-level 82%)
  // while still allowing distinct monetary/credit balance alongside rate-limit windows.
  return quota.unit !== undefined && quota.unit !== "percent";
}

/**
 * Formats effective-layer quota for telemetry chip:
 * - Compact 264px sidebar uses ONLY `tooltip` inside hover popover (zero inline footprint).
 * - Wide header (`SecretaryView` / `MemberContextPanel`) shows neutral `inlineLabel` + semantic-colored `inlineValue`.
 */
export function formatQuotaTelemetrySnippet(
  quota?: UnifiedQuotaSnapshot | null,
  fullSnapshot?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): QuotaTelemetrySnippet | null {
  if (!quota || quota.state === "unsupported") return null;
  const { primaryWin, primaryRemPct, primaryWinAbsText, hasRemaining, balanceText } =
    resolvePrimaryQuotaMetric(quota);
  if (quota.state === "unknown" && primaryRemPct === undefined && !primaryWinAbsText && !balanceText) return null;

  const tone: "normal" | "warn" | "error" =
    quota.state === "exhausted" ? "error" : quota.state === "low" ? "warn" : "normal";

  let inlineLabel = t("written.quota.inlineQuotaLabel", "额度");
  let inlineValue: string;
  if (quota.state === "exhausted") {
    inlineValue = t("written.quota.exhaustedShort", "耗尽");
  } else if (primaryRemPct !== undefined) {
    const winKey = resolveQuotaWindowLabel(primaryWin, shouldOmitQuotaBucketPrefix(quota.windows));
    if (winKey) inlineLabel = winKey;
    inlineValue = `${primaryRemPct}%`;
  } else if (primaryWinAbsText) {
    const winKey = resolveQuotaWindowLabel(primaryWin, shouldOmitQuotaBucketPrefix(quota.windows));
    if (winKey) inlineLabel = winKey;
    inlineValue = primaryWinAbsText;
  } else if (balanceText) {
    inlineLabel = t("written.quota.inlineBalanceLabel", "余额");
    inlineValue = balanceText;
  } else {
    inlineValue = t("written.quota.okShort", "正常");
  }

  const lines: string[] = [`${quotaScopeLabel(quota.scope)} · ${quota.scopeId}`];
  const fullTip = resolveFullBucketTooltipParts(quota, fullSnapshot, nowMs);
  if (fullTip.expanded) {
    lines.push(fullTip.parts.join(" · "));
  } else {
    const { parts: windowParts, hasWindowReset } = formatWindowTooltipParts(quota.windows, nowMs);
    if (windowParts.length > 0) lines.push(windowParts.join(" · "));
    if (shouldAppendTopLevelRemaining(quota, windowParts.length, hasRemaining)) {
      lines.push(t("written.quota.remaining", "剩余 {value}", { value: formatQuotaUnitValue(quota.remaining!, quota.unit) }));
    }
    if (!hasWindowReset) {
      const resetText = formatQuotaResetCountdown(quota.resetsAt, nowMs);
      if (resetText) lines.push(resetText);
    }
  }
  if (quota.burnRate && Number.isFinite(quota.burnRate.percentPerHour) && quota.burnRate.percentPerHour > 0) {
    const rate = quota.burnRate.percentPerHour >= 10
      ? String(Math.round(quota.burnRate.percentPerHour))
      : quota.burnRate.percentPerHour.toFixed(1);
    lines.push(t("written.quota.burnRate", "约 {rate}%/h", { rate }));
  }
  if (quota.stale) lines.push(t("written.quota.stale", "上次同步"));

  return { inlineLabel, inlineValue, tone, tooltip: lines.join(" · ") };
}

export interface MemberQuotaPillData {
  level: "ok" | "low" | "exhausted" | "auth";
  shortLabel: string;
  compactLabel: string;
  tooltip: string;
}

/**
 * Formats a persistent remaining-quota pill for the workspace member list:
 * - Normal (`ok`): shows concise remaining percentage (e.g. `剩 82%`), window absolute remaining, or balance (`剩 $12.50`).
 * - `auth`: surfaces credential/login error honestly instead of swallowing to empty or mislabeling exhausted (#19).
 * - `low` / `exhausted`: reuses alert emphasis & color semantics.
 * - Engines without quota data (`unsupported` or `unknown` without numeric readings): returns `null` (zero footprint).
 */
export function formatMemberQuotaPill(
  quota?: UnifiedQuotaSnapshot | null,
  fullSnapshot?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): MemberQuotaPillData | null {
  if (!quota || quota.state === "unsupported") return null;
  if (isQuotaAuthError(quota)) {
    const scopeLine = `${quotaScopeLabel(quota.scope)} · ${quota.scopeId}`;
    const detail = quota.message?.trim() || t("written.quota.authTipDetail", "凭据已失效或未登录，请前往重新登录。");
    return {
      level: "auth",
      shortLabel: t("written.quota.authActionShort", "凭据异常 · 去登录"),
      compactLabel: t("written.quota.authCompactShort", "凭据异常"),
      tooltip: `${scopeLine} · ${detail}`,
    };
  }
  if (isQuotaAlertState(quota)) {
    const summary = formatQuotaAlertSummary(quota, fullSnapshot, nowMs);
    return {
      level: quota.state,
      shortLabel: summary.shortLabel,
      compactLabel: summary.compactLabel,
      tooltip: summary.tooltip,
    };
  }
  const { primaryRemPct, primaryWinAbsText, balanceText } = resolvePrimaryQuotaMetric(quota);
  const absValue = primaryWinAbsText ?? balanceText;
  if (primaryRemPct === undefined && !absValue) return null;

  const snippet = formatQuotaTelemetrySnippet(quota, fullSnapshot, nowMs);
  const tooltip = snippet?.tooltip ?? `${quotaScopeLabel(quota.scope)} · ${quota.scopeId}`;

  const label =
    primaryRemPct !== undefined
      ? t("written.quota.memberRemPct", "剩 {pct}%", { pct: primaryRemPct })
      : t("written.quota.memberRemBalance", "剩 {value}", { value: absValue! });
  return {
    level: "ok",
    shortLabel: label,
    compactLabel: label,
    tooltip,
  };
}

/**
 * W1-9 / UX-4: Left-sidebar concise remaining-quota pill with unified localized formatting
 * across `ok` and `low` (`剩 82%` / `剩 12%` in zh-CN, `82% left` / `12% left` in en),
 * avoiding mixed-language window prefixes like `7d 12%` while preserving `tooltip` details.
 */
export function formatSidebarQuotaPill(
  quota?: UnifiedQuotaSnapshot | null,
  fullSnapshot?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): MemberQuotaPillData | null {
  const pill = formatMemberQuotaPill(quota, fullSnapshot, nowMs);
  if (!pill || pill.level !== "low" || !quota) return pill;
  const { primaryWin, primaryRemPct, primaryWinAbsText, balanceText } = resolvePrimaryQuotaMetric(quota);
  const primaryUsedPct = primaryWin ? windowUsagePercent(primaryWin) : undefined;
  if (isPaidCreditsQuotaFallback(quota, primaryUsedPct ?? null)) return pill;
  const absValue = primaryWinAbsText ?? balanceText;
  const label =
    primaryRemPct !== undefined
      ? t("written.quota.memberRemPct", "剩 {pct}%", { pct: primaryRemPct })
      : absValue
        ? t("written.quota.memberRemBalance", "剩 {value}", { value: absValue })
        : pill.compactLabel;
  return { ...pill, compactLabel: label };
}

export function formatQuotaAlertSummary(
  quota: UnifiedQuotaSnapshot,
  fullSnapshot?: UnifiedQuotaSnapshot | null,
  nowMs = Date.now(),
): {
  shortLabel: string;
  compactLabel: string;
  tooltip: string;
} {
  const exhausted = quota.state === "exhausted";
  const { primaryWin, primaryRemPct, primaryWinAbsText, hasRemaining, balanceText } =
    resolvePrimaryQuotaMetric(quota);
  const primaryUsedPct = primaryWin ? windowUsagePercent(primaryWin) : undefined;
  const paidFallback = isPaidCreditsQuotaFallback(quota, primaryUsedPct ?? null);
  const windowLabel = resolveQuotaWindowLabel(primaryWin, shouldOmitQuotaBucketPrefix(quota.windows));
  const windowMetric =
    primaryRemPct !== undefined
      ? windowLabel
        ? t("written.quota.remPct", "{key} 剩 {pct}%", { key: windowLabel, pct: primaryRemPct })
        : t("written.quota.remPct", "{key} 剩 {pct}%", {
            key: t("written.quota.inlineQuotaLabel", "额度"),
            pct: primaryRemPct,
          })
      : primaryWinAbsText
        ? windowLabel
          ? `${windowLabel} ${t("written.quota.memberRemBalance", "剩 {value}", { value: primaryWinAbsText })}`
          : t("written.quota.memberRemBalance", "剩 {value}", { value: primaryWinAbsText })
        : undefined;

  const shortLabel = exhausted
    ? windowMetric
      ? t("written.quota.exhaustedValue", "已耗尽 · {value}", { value: windowMetric })
      : t("written.quota.exhausted", "已耗尽")
    : paidFallback && windowMetric
      ? t("written.quota.paidFull", "{value}（使用付费积分）", { value: windowMetric })
      : windowMetric
        ? windowMetric
        : balanceText
          ? t("written.quota.lowBalanceValue", "余额偏低 {value}", { value: balanceText })
          : t("written.quota.low", "额度偏低");

  const shortWinKey = windowLabel;
  const compactLabel = exhausted
    ? t("written.quota.exhaustedShort", "耗尽")
    : paidFallback
      ? t("written.quota.paidCompactShort", "付费")
      : primaryRemPct !== undefined
        ? shortWinKey
          ? `${shortWinKey} ${primaryRemPct}%`
          : `${primaryRemPct}%`
        : primaryWinAbsText
          ? primaryWinAbsText
          : balanceText
            ? balanceText
            : t("written.quota.lowShort", "偏低");

  const lines: string[] = [`${quotaScopeLabel(quota.scope)} · ${quota.scopeId}`];
  const fullTip = resolveFullBucketTooltipParts(quota, fullSnapshot, nowMs);
  if (fullTip.expanded) {
    lines.push(fullTip.parts.join(" · "));
  } else {
    const { parts: windowParts, hasWindowReset } = formatWindowTooltipParts(quota.windows, nowMs);
    if (windowParts.length > 0) lines.push(windowParts.join(" · "));
    if (shouldAppendTopLevelRemaining(quota, windowParts.length, hasRemaining)) {
      lines.push(t("written.quota.remaining", "剩余 {value}", { value: formatQuotaUnitValue(quota.remaining!, quota.unit) }));
    }
    if (!hasWindowReset) {
      const resetText = formatQuotaResetCountdown(quota.resetsAt, nowMs);
      if (resetText) lines.push(resetText);
    }
  }
  if (quota.message?.trim()) lines.push(quota.message.trim());

  return { shortLabel, compactLabel, tooltip: lines.join(" · ") };
}

export interface SecretaryQuotaRefreshCall {
  method: "quota.refresh";
  params: {
    scope: QuotaScopeKind;
    scopeId: string;
  };
}

/** Builds the unified Core `quota.refresh` RPC payload for manual Secretary quota refresh across all scopes. */
export function buildSecretaryQuotaRefreshCall(scope: {
  scope: QuotaScopeKind;
  id: string;
}): SecretaryQuotaRefreshCall {
  return {
    method: "quota.refresh",
    params: { scope: scope.scope, scopeId: scope.id },
  };
}

export function formatLocalizedQuotaAlertBody(alert: QuotaAlertDisplayData): string {
  const status =
    alert.level === "exhausted"
      ? t("written.quota.exhausted", "已耗尽")
      : t("written.quota.low", "额度偏低");
  const details: string[] = [];
  if (typeof alert.usedPercent === "number" && Number.isFinite(alert.usedPercent)) {
    const windowTitle = alert.windowKey
      ? formatQuotaWindowLabel({ key: alert.windowKey, label: alert.windowLabel })
      : "quota";
    details.push(t("written.quota.usedPct", "{key} 已用 {pct}%", {
      key: windowTitle,
      pct: Math.round(alert.usedPercent),
    }));
  } else if (typeof alert.remaining === "number" && Number.isFinite(alert.remaining)) {
    details.push(t("written.quota.remaining", "剩余 {value}", {
      value: formatQuotaUnitValue(alert.remaining, alert.unit),
    }));
  }
  const resetText = formatQuotaResetCountdown(alert.resetsAt);
  if (resetText) details.push(resetText);
  const head = t("written.quota.alertBody", "{scope}「{name}」{status}（{detail}）。", {
    scope: quotaScopeLabel(alert.scope),
    name: alert.scopeName || alert.scopeId,
    status,
    detail: details.join(" · ") || status,
  });
  if (alert.affectedNames?.length) {
    const sep = t("written.quota.listSep", "、");
    return `${head} ${t("written.quota.alertAffected", "受影响：{names}", {
      names: alert.affectedNames.join(sep),
    })}`;
  }
  return head;
}
