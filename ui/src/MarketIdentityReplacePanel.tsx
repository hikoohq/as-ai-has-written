import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  LightDialog,
  Notice,
  Select,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  applyTopRecommendations,
  countResolvedSlots,
  createInitialSlotSelections,
  DEFAULT_MISSING_IDENTITY_POLICY,
  formatMarketSlotLabel,
  isSameModelCandidate,
  KEEP_SELECTION_KEY,
  makeKeepSelection,
  MANUAL_SELECTION_KEY,
  partitionSlotCandidates,
  previewSeatChainResolution,
  resolutionFromManualKey,
  resolveCandidateLiveView,
  selectCandidateForSlot,
  selectKeepForSlot,
  selectManualForSlot,
  shouldRenderSeatChainAuditPanel,
  summarizePlannedDerivations,
  summarizeSeatChainAudit,
  updateDerivedCandidateModel,
  type IdentityReplacementCandidate,
  type IdentityResolutionChoice,
  type MissingIdentityPolicy,
  type MissingIdentitySlot,
  type SeatChainAudit,
  type SeatChainEntryAudit,
  type SlotReplacementMap,
} from "./market-identity-replace.js";
import { formatWrittenError } from "./written-errors.js";
import {
  DEFAULT_FALLBACK_MAX_WAIT_HOURS,
  DEFAULT_FALLBACK_MODE,
  formatFallbackHoursCompact,
  type FallbackPolicyConfig,
} from "./member-fallback.js";
import { IdentitySelect, type RichIdentityOption } from "./v21-widgets.js";

export interface MarketIdentityReplacePanelProps {
  kind: "group-template" | "secretary-template";
  /** "install" for market install dialog; "manage" for in-place quick-replace dialog on saved templates/secretaries. */
  context?: "install" | "manage";
  slots: readonly MissingIdentitySlot[];
  selections: SlotReplacementMap;
  onChange: (next: SlotReplacementMap) => void;
  localIdentityOptions: readonly RichIdentityOption[];
  preferredHarnessId?: string;
  missingIdentityPolicy?: MissingIdentityPolicy;
  seatChains?: readonly SeatChainAudit[];
  disabled?: boolean;
}

function tierBadgeText(tier: IdentityReplacementCandidate["tier"]): string {
  if (tier === 1) return t("written.market.idReplace.tier1Badge", "已有身份");
  if (tier === 2) return t("written.market.idReplace.tier2Badge", "本地 Harness 派生");
  return t("written.market.idReplace.tier3Badge", "网关派生");
}

function candidateTitle(candidate: IdentityReplacementCandidate): string {
  if (candidate.tier === 1) return candidate.name || candidate.identityId;
  if (candidate.tier === 2) return candidate.harnessName || candidate.harnessId;
  return `${candidate.gatewayName || candidate.gatewayId} · ${candidate.harnessName || candidate.harnessId}`;
}

function candidateMeta(
  candidate: IdentityReplacementCandidate,
  overrideModel?: string,
  overrideEffort?: string,
): string {
  if (candidate.tier === 1) {
    const base = t("written.market.idReplace.tier1Meta", "引擎 {harness} · 模型 {model}", {
      harness: candidate.targetId || candidate.harnessId,
      model: candidate.model || "—",
    });
    const extras = [
      candidate.reasoningEffort
        ? t("written.market.idReplace.hintEffort", "推理 {effort}", { effort: candidate.reasoningEffort })
        : "",
      candidate.gatewayName ? candidate.gatewayName : "",
    ].filter(Boolean);
    return extras.length ? `${base} · ${extras.join(" · ")}` : base;
  }
  const activeModel = overrideModel ?? candidate.model;
  const activeEffort = overrideModel !== undefined ? overrideEffort : candidate.reasoningEffort;
  if (candidate.tier === 2) {
    const base = t(
      "written.market.idReplace.tier2Meta",
      "基于本地可用 Harness「{harness}」一键派生新身份 · 模型 {model}",
      {
        harness: candidate.harnessName || candidate.harnessId,
        model: activeModel,
      },
    );
    return activeEffort
      ? `${base} · ${t("written.market.idReplace.hintEffort", "推理 {effort}", { effort: activeEffort })}`
      : base;
  }
  const base = t(
    "written.market.idReplace.tier3Meta",
    "通过网关「{gateway}」+ 本地「{harness}」一键派生 · 模型 {model}",
    {
      gateway: candidate.gatewayName || candidate.gatewayId,
      harness: candidate.harnessName || candidate.harnessId,
      model: activeModel,
    },
  );
  return activeEffort
    ? `${base} · ${t("written.market.idReplace.hintEffort", "推理 {effort}", { effort: activeEffort })}`
    : base;
}

function slotStatusInfo(
  mode: "keep" | "existing" | "harness" | "derive-harness" | "derive-gateway",
  hasSameModelCandidates: boolean,
  hasAnyCandidates: boolean,
  hasModelHint: boolean,
  clearPromotion?: { label: string; rank: number },
): { label: string; tone: "idle" | "ok" | "working" | "warn"; cardState: string } {
  if (mode === "existing") {
    return {
      label: t("written.market.idReplace.statusExisting", "替换为已有身份"),
      tone: "ok",
      cardState: "existing",
    };
  }
  if (mode === "harness") {
    return {
      label: t("written.market.idReplace.statusHarness", "替换为原生引擎"),
      tone: "ok",
      cardState: "harness",
    };
  }
  if (mode === "derive-harness" || mode === "derive-gateway") {
    return {
      label: t("written.market.idReplace.statusDerive", "确认后派生新建"),
      tone: "working",
      cardState: "derive",
    };
  }
  if (clearPromotion) {
    return {
      label: t("written.market.idReplace.statusClearPromoted", "由副 #{rank} 递补", {
        rank: clearPromotion.rank,
      }),
      tone: "ok",
      cardState: "existing",
    };
  }
  if (hasSameModelCandidates) {
    return {
      label: t("written.market.idReplace.statusKeep", "保持原样"),
      tone: "idle",
      cardState: "keep",
    };
  }
  if (hasAnyCandidates) {
    return {
      label: t("written.market.idReplace.noSameModelSubBadge", "无同模型（可选平替）"),
      tone: "warn",
      cardState: "keep",
    };
  }
  return {
    label: hasModelHint
      ? t("written.market.idReplace.noMatchBadge", "缺失（本机暂无同模型配置）")
      : t("written.market.idReplace.noHintBadge", "未提供模型信息"),
    tone: "warn",
    cardState: "keep",
  };
}

export function MarketIdentityReplacePanel({
  kind,
  context = "install",
  slots,
  selections,
  onChange,
  localIdentityOptions,
  preferredHarnessId,
  missingIdentityPolicy,
  seatChains,
  disabled = false,
}: MarketIdentityReplacePanelProps) {
  useUiLocale();
  const [expandedSubstitutes, setExpandedSubstitutes] = useState<Readonly<Record<string, boolean>>>({});

  const clearOutcomeBySlot = useMemo(() => {
    const map = new Map<string, { promoted?: { label: string; rank: number }; empty: boolean }>();
    if (missingIdentityPolicy !== "clear" || !seatChains?.length) return map;
    for (const seat of seatChains) {
      const preview = previewSeatChainResolution(seat, "clear");
      map.set(seat.slotKey, {
        ...(preview.primary.promotedFromRank
          ? { promoted: { label: preview.primary.label, rank: preview.primary.promotedFromRank } }
          : {}),
        empty: preview.primary.status === "empty",
      });
    }
    return map;
  }, [missingIdentityPolicy, seatChains]);

  const hasAnyCandidate = useMemo(() => slots.some((slot) => slot.candidates.length > 0), [slots]);
  const hasAnySameModelCandidate = useMemo(
    () => slots.some((slot) => slot.candidates.some(isSameModelCandidate)),
    [slots],
  );
  const hasAnyModelHint = useMemo(() => slots.some((slot) => Boolean(slot.hint?.model?.trim())), [slots]);
  const stats = useMemo(() => countResolvedSlots(slots, selections), [slots, selections]);
  const plannedDerivations = useMemo(
    () => summarizePlannedDerivations(slots, selections),
    [slots, selections],
  );
  const preferredHarnessLabel = useMemo(() => {
    if (!preferredHarnessId) return "";
    const nativeOpt = localIdentityOptions.find((opt) => opt.id === `harness:${preferredHarnessId}`);
    if (nativeOpt?.name) return nativeOpt.name;
    for (const slot of slots) {
      for (const cand of slot.candidates) {
        if (cand.harnessId === preferredHarnessId) {
          if (cand.tier === 1) return cand.targetId || cand.harnessId;
          return cand.harnessName || cand.harnessId;
        }
      }
    }
    return preferredHarnessId;
  }, [localIdentityOptions, preferredHarnessId, slots]);
  const hasPreferredCandidate = useMemo(() => {
    if (!preferredHarnessId) return false;
    return slots.some((slot) => slot.candidates.some((cand) => cand.harnessId === preferredHarnessId));
  }, [preferredHarnessId, slots]);

  if (slots.length === 0) return null;

  const isManage = context === "manage";
  const introText = isManage
    ? hasAnySameModelCandidate
      ? t(
          "written.market.idReplace.manageIntroWithSameModel",
          "已扫描本机可用身份与派生路线，同模型配置已置顶推荐，同时可自由改选本机任意平替身份或路线内其他模型；确认应用后仅更新你的本地副本。",
        )
      : hasAnyCandidate
        ? t(
            "written.market.idReplace.manageIntroSubstitutes",
            "本机暂无与模板完全同模型的配置，已为你列出本机其他已就绪身份与可用路线，可自由挑选平替方案或保持原样。",
          )
        : t(
            "written.market.idReplace.manageIntroNoCandidates",
            "暂未扫描到可用的本机派生路线，你可以直接改选本机其他身份或保持原样稍后在「身份」补齐。",
          )
    : kind === "secretary-template"
      ? hasAnySameModelCandidate
        ? t(
            "written.market.idReplace.secIntroWithCandidates",
            "你没有该身份配置（{id}），但本机有一致模型的可替代配置，是否使用？采纳后后续上游升级人格与简介时会自动保留你的身份替换。",
            { id: slots[0]?.missingIdentityId ?? "" },
          )
        : hasAnyModelHint
          ? t(
              "written.market.idReplace.secIntroNoCandidates",
              "你没有该身份配置（{id}），且本机暂无同模型配置。你可以当场改选本机其他身份，或保持原样稍后配置。",
              { id: slots[0]?.missingIdentityId ?? "" },
            )
          : t(
              "written.market.idReplace.secIntroNoHint",
              "你没有该身份配置（{id}），且模板未提供模型信息，无法自动匹配。你可以当场改选本机其他身份，或保持原样稍后配置。",
              { id: slots[0]?.missingIdentityId ?? "" },
            )
      : hasAnySameModelCandidate
        ? t(
            "written.market.idReplace.groupIntroWithCandidates",
            "该模板有 {count} 个席位的身份在本机不存在，已为你扫描到一致模型的可替代配置。确认采纳后仅写入你的本地副本，后续上游升级规则与岗位说明时会自动保留你的替换。",
            { count: slots.length },
          )
        : hasAnyModelHint
          ? t(
              "written.market.idReplace.groupIntroNoCandidates",
              "该模板有 {count} 个席位的身份在本机不存在，且本机暂无同模型配置。你可当场改选本机其他身份，或保持原样稍后配置。",
              { count: slots.length },
            )
          : t(
              "written.market.idReplace.groupIntroNoHint",
              "该模板有 {count} 个席位的身份在本机不存在，且模板未提供模型信息，无法自动匹配。你可当场改选本机其他身份，或保持原样稍后配置。",
              { count: slots.length },
            );

  const keepOptionLabel =
    kind === "secretary-template"
      ? t("written.market.idReplace.keepOptionSec", "暂不绑定（保持原样，稍后配置）")
      : t("written.market.idReplace.keepOptionGroup", "暂不替换（保持原样，稍后配置）");

  return (
    <section
      className="wmir-panel"
      aria-label={t("written.market.idReplace.title", "缺失身份替代确认")}
    >
      <div className="wmir-head">
        <div className="wmir-head-title-group">
          <h4 className="wmir-head-title">
            {isManage
              ? t("written.market.idReplace.manageTitle", "快捷匹配与替换待配身份")
              : t("written.market.idReplace.title", "缺失身份替代确认")}
          </h4>
          <span className="wmir-counter-pill" data-active={stats.resolved > 0 ? "true" : "false"}>
            {t("written.market.idReplace.selectedCount", "已选替代 {resolved} / {total}", {
              resolved: stats.resolved,
              total: stats.total,
            })}
          </span>
        </div>
        {slots.length > 1 && hasAnySameModelCandidate && (
          <div className="wmir-bulk-actions">
            <Button
              size="small"
              variant="quiet"
              disabled={disabled}
              onClick={() => onChange(applyTopRecommendations(selections, slots))}
            >
              {t("written.market.idReplace.applyTopAll", "全部选用首选推荐")}
            </Button>
            {stats.resolved > 0 && (
              <Button
                size="small"
                variant="quiet"
                disabled={disabled}
                onClick={() => onChange(createInitialSlotSelections(slots))}
              >
                {t("written.market.idReplace.resetAll", "全部保留原样")}
              </Button>
            )}
          </div>
        )}
      </div>

      <Notice tone={hasAnySameModelCandidate ? "info" : "warn"} text={introText} />
      {hasPreferredCandidate && preferredHarnessLabel && (
        <Notice
          tone="info"
          text={t(
            "written.market.idReplace.preferredHarnessNotice",
            "已优先把你刚启用的引擎「{harness}」排在替代推荐前列，仍需你手动点选确认后才会替换。",
            { harness: preferredHarnessLabel },
          )}
        />
      )}

      <div className="wmir-slot-list">
        {slots.map((slot) => {
          const state = selections[slot.slotKey] ?? makeKeepSelection();
          const hint = slot.hint;
          const hasModelHint = Boolean(hint?.model?.trim());
          const hasHint = Boolean(
            hasModelHint || hint?.harness?.trim() || hint?.reasoningEffort?.trim() || hint?.name?.trim(),
          );
          const clearOutcome = clearOutcomeBySlot.get(slot.slotKey);
          const slotHasSameModel = slot.candidates.some(isSameModelCandidate);
          const status = slotStatusInfo(
            state.resolution.mode,
            slotHasSameModel,
            slot.candidates.length > 0,
            hasModelHint,
            clearOutcome?.promoted,
          );
          const manualSelected = state.selectedKey === MANUAL_SELECTION_KEY;
          const keepSelected = state.selectedKey === KEEP_SELECTION_KEY;
          const slotDisplayLabel = formatMarketSlotLabel(
            slot.slotLabel,
            slot.slotKey,
            state.resolution.mode === "keep" ? clearOutcome?.promoted?.label : undefined,
          );
          const slotKeepLabel =
            missingIdentityPolicy === "clear" && clearOutcome?.promoted
              ? t(
                  "written.market.idReplace.keepOptionClearPromoted",
                  "不手动替换（下方清除缺失后将由副 #{rank}「{label}」递补为主身份）",
                  { rank: clearOutcome.promoted.rank, label: clearOutcome.promoted.label },
                )
              : missingIdentityPolicy === "clear" && clearOutcome?.empty
                ? t(
                    "written.market.idReplace.keepOptionClearEmpty",
                    "不手动替换（下方清除缺失后主身份暂缺待配）",
                  )
                : keepOptionLabel;

          return (
            <div
              key={slot.slotKey}
              className="wmir-slot-card"
              data-slot={slot.slotKey}
              data-state={status.cardState}
            >
              <div className="wmir-slot-head">
                <div className="wmir-slot-title-col">
                  <div className="wmir-slot-name-row">
                    <span className="wmir-slot-name">{slotDisplayLabel}</span>
                  </div>
                  {slot.role && <span className="wmir-slot-role">{slot.role}</span>}
                </div>
                <span className="wmir-status-pill" data-tone={status.tone}>
                  {status.label}
                </span>
              </div>

              <div className="wmir-missing-meta">
                <span className="wmir-missing-label">
                  {t("written.market.idReplace.missingId", "模板原身份")}
                </span>
                <code className="wmir-code-id">{slot.missingIdentityId}</code>
                {hasHint ? (
                  <span className="wmir-hint-pills">
                    {hint?.model?.trim() && (
                      <span className="wmir-hint-pill">
                        {t("written.market.idReplace.hintModel", "模型 {model}", {
                          model: hint.model.trim(),
                        })}
                      </span>
                    )}
                    {hint?.harness?.trim() && (
                      <span className="wmir-hint-pill">
                        {t("written.market.idReplace.hintHarness", "原引擎 {harness}", {
                          harness: hint.harness.trim(),
                        })}
                      </span>
                    )}
                    {hint?.reasoningEffort?.trim() && (
                      <span className="wmir-hint-pill">
                        {t("written.market.idReplace.hintEffort", "推理 {effort}", {
                          effort: hint.reasoningEffort.trim(),
                        })}
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="wmir-no-hint">
                    {t(
                      "written.market.idReplace.noHint",
                      "模板未提供模型信息，无法自动匹配；可手动改选本机其他身份或保持原样",
                    )}
                  </span>
                )}
              </div>

              <div
                className="wmir-options"
                role="radiogroup"
                aria-label={`${slotDisplayLabel} ${t("written.market.idReplace.title", "缺失身份替代确认")}`}
              >
                {(() => {
                  const { sameModel: sameModelCandidates, substitutes: substituteCandidates } =
                    partitionSlotCandidates(slot.candidates);
                  const hasSubstituteSelected = substituteCandidates.some(
                    (cand) => cand.key === state.selectedKey,
                  );
                  const shouldCollapseSubstitutes =
                    sameModelCandidates.length > 0 && substituteCandidates.length > 0;
                  const substitutesOpen =
                    !shouldCollapseSubstitutes ||
                    hasSubstituteSelected ||
                    Boolean(expandedSubstitutes[slot.slotKey]);

                  const renderCandidateOption = (candidate: IdentityReplacementCandidate, idx: number) => {
                    const checked = state.selectedKey === candidate.key;
                    const derivedCandidate = candidate.tier === 1 ? null : candidate;
                    const live = resolveCandidateLiveView(candidate, slot, state);
                    const isDerivedSelected = Boolean(
                      checked &&
                        derivedCandidate &&
                        (state.resolution.mode === "derive-harness" ||
                          state.resolution.mode === "derive-gateway"),
                    );
                    const canSwitchRouteModel = Boolean(
                      isDerivedSelected &&
                        derivedCandidate &&
                        Array.isArray(derivedCandidate.availableModels) &&
                        derivedCandidate.availableModels.length > 1,
                    );
                    const switchedAwayFromSameModel = Boolean(
                      derivedCandidate && isDerivedSelected && candidate.sameModel === true && !live.activeSameModel,
                    );

                    const cardButton = (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        disabled={disabled}
                        className="wmir-cand"
                        data-tier={candidate.tier}
                        data-same-model={live.activeSameModel ? "true" : "false"}
                        onClick={() => onChange(selectCandidateForSlot(selections, slot.slotKey, candidate))}
                      >
                        <span className="wmir-radio" aria-hidden="true" />
                        <span className="wmir-cand-body">
                          <span className="wmir-cand-top">
                            <span className="wmir-cand-title">{candidateTitle(candidate)}</span>
                            <span className="wmir-source-badge" data-tier={candidate.tier}>
                              {tierBadgeText(candidate.tier)}
                            </span>
                            {idx === 0 && live.activeSameModel && (
                              <span className="wmir-accent-badge">
                                {t("written.market.idReplace.topPickBadge", "首选")}
                              </span>
                            )}
                            {live.activeSameModel && (candidate.sameModel === true || isDerivedSelected) && (
                              <span className="wmir-diff-badge" data-tone="ok">
                                {t("written.market.idReplace.sameModelBadge", "同模型")}
                              </span>
                            )}
                            {!live.activeSameModel && (
                              <span className="wmir-diff-badge" data-tone="neutral">
                                {switchedAwayFromSameModel
                                  ? t("written.market.idReplace.subModelBadge", "平替模型")
                                  : candidate.tier === 1
                                    ? t("written.market.idReplace.otherReadyBadge", "其他本机可用")
                                    : t("written.market.idReplace.subRouteBadge", "平替路线")}
                              </span>
                            )}
                            {preferredHarnessId && candidate.harnessId === preferredHarnessId && (
                              <span className="wmir-accent-badge">
                                {t("written.market.idReplace.preferredHarnessBadge", "推荐引擎")}
                              </span>
                            )}
                            {candidate.tier === 1 && candidate.sameEngine === false && candidate.recommendedHarness && (
                              <span className="wmir-diff-badge" data-tone="info">
                                {t("written.market.idReplace.diffEngineBadge", "引擎不同")}
                              </span>
                            )}
                            {candidate.tier === 1 && candidate.exactEffortMatch && (
                              <span className="wmir-accent-badge">
                                {t("written.market.idReplace.exactEffortBadge", "同推理档位")}
                              </span>
                            )}
                            {candidate.tier === 1 && candidate.effortDiffers && live.requestedEffort && (
                              <span className="wmir-diff-badge" data-tone="warn">
                                {candidate.reasoningEffort
                                  ? t(
                                      "written.market.idReplace.effortDiffBadge",
                                      "思考 {actual}（模板推荐 {rec}）",
                                      { actual: candidate.reasoningEffort, rec: live.requestedEffort },
                                    )
                                  : t(
                                      "written.market.idReplace.effortUnsetDiffBadge",
                                      "未设思考（模板推荐 {rec}）",
                                      { rec: live.requestedEffort },
                                    )}
                              </span>
                            )}
                            {candidate.tier !== 1 && live.isClamped && live.requestedEffort && live.activeEffort && (
                              <span className="wmir-diff-badge" data-tone="warn" data-effort-clamped="true">
                                {t(
                                  "written.market.idReplace.effortClampedBadge",
                                  "思考 {actual}（由 {req} 就近对齐）",
                                  { actual: live.activeEffort, req: live.requestedEffort },
                                )}
                              </span>
                            )}
                            {candidate.tier !== 1 && live.isEffortUnsupportedEmpty && live.requestedEffort && (
                              <span className="wmir-diff-badge" data-tone="neutral">
                                {t(
                                  "written.market.idReplace.effortUnsupportedBadge",
                                  "不支持思考档位（已略过 {req}）",
                                  { req: live.requestedEffort },
                                )}
                              </span>
                            )}
                          </span>
                          <span className="wmir-cand-meta">
                            {candidateMeta(candidate, live.activeModel, live.activeEffort)}
                          </span>
                          {candidate.tier !== 1 && (
                            <span className="wmir-cand-derive-note">
                              {isManage
                                ? t(
                                    "written.market.idReplace.willCreateManageHint",
                                    "确认应用后新建：{name}（{id}）",
                                    {
                                      name: candidate.suggestedName,
                                      id: candidate.suggestedIdentityId,
                                    },
                                  )
                                : t(
                                    "written.market.idReplace.willCreateHint",
                                    "确认下载后新建：{name}（{id}）",
                                    {
                                      name: candidate.suggestedName,
                                      id: candidate.suggestedIdentityId,
                                    },
                                  )}
                            </span>
                          )}
                        </span>
                      </button>
                    );

                    if (!canSwitchRouteModel || !derivedCandidate) {
                      return <div key={candidate.key}>{cardButton}</div>;
                    }

                    const routeModelOptions = (derivedCandidate.availableModels ?? []).map((opt, optIdx) => ({
                      value: opt.id,
                      label:
                        optIdx === 0 && derivedCandidate.sameModel
                          ? `${opt.label && opt.label !== opt.id ? `${opt.label} (${opt.id})` : opt.id} · ${t("written.market.idReplace.sameModelBadge", "同模型")}`
                          : opt.label && opt.label !== opt.id
                            ? `${opt.label} (${opt.id})`
                            : opt.id,
                    }));

                    return (
                      <div key={candidate.key} className="wmir-cand-block" data-expanded="true">
                        {cardButton}
                        <div className="wmir-route-model-picker" data-route-model-picker={candidate.key}>
                          <span className="wmir-route-model-label">
                            {t("written.market.idReplace.routeModelLabel", "派生模型（可自由改选本路线其他模型）")}
                          </span>
                          <Select
                            options={routeModelOptions}
                            value={live.activeModel ?? derivedCandidate.model}
                            disabled={disabled}
                            onChange={(nextModel) =>
                              onChange(
                                updateDerivedCandidateModel(
                                  selections,
                                  slot.slotKey,
                                  derivedCandidate,
                                  nextModel,
                                  slot.hint?.reasoningEffort,
                                ),
                              )
                            }
                          />
                        </div>
                      </div>
                    );
                  };

                  return (
                    <>
                      {sameModelCandidates.map((cand, idx) => renderCandidateOption(cand, idx))}
                      {shouldCollapseSubstitutes && (
                        <button
                          type="button"
                          className="wmir-sub-toggle"
                          data-action="toggle-substitutes"
                          data-slot-toggle={slot.slotKey}
                          aria-expanded={substitutesOpen}
                          disabled={disabled}
                          onClick={() =>
                            setExpandedSubstitutes((prev) => ({
                              ...prev,
                              [slot.slotKey]: !substitutesOpen,
                            }))
                          }
                        >
                          <span>
                            {substitutesOpen
                              ? t("written.market.idReplace.hideSubstitutes", "收起其他本机平替（{n}）", {
                                  n: substituteCandidates.length,
                                })
                              : t("written.market.idReplace.showSubstitutes", "展开更多本机平替（{n}）", {
                                  n: substituteCandidates.length,
                                })}
                          </span>
                        </button>
                      )}
                      {substitutesOpen &&
                        substituteCandidates.map((cand, idx) =>
                          renderCandidateOption(cand, sameModelCandidates.length + idx),
                        )}
                    </>
                  );
                })()}

                {localIdentityOptions.length > 0 && (
                  <div className="wmir-manual-block" data-expanded={manualSelected ? "true" : "false"}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={manualSelected}
                      disabled={disabled}
                      className="wmir-cand wmir-cand--quiet"
                      onClick={() =>
                        onChange(selectManualForSlot(selections, slot.slotKey, state.manualKey))
                      }
                    >
                      <span className="wmir-radio" aria-hidden="true" />
                      <span className="wmir-cand-body">
                        <span className="wmir-cand-top">
                          <span className="wmir-cand-title">
                            {t("written.market.idReplace.manualOption", "手动改选本机其他身份")}
                          </span>
                        </span>
                      </span>
                    </button>
                    {manualSelected && (
                      <div className="wmir-manual-picker">
                        <IdentitySelect
                          options={localIdentityOptions}
                          value={state.manualKey}
                          disabled={disabled}
                          allowEmpty
                          emptyLabel={t(
                            "written.market.idReplace.manualPlaceholder",
                            "选择本机已有自定义身份或原生引擎…",
                          )}
                          placeholder={t(
                            "written.market.idReplace.manualPlaceholder",
                            "选择本机已有自定义身份或原生引擎…",
                          )}
                          onChange={(nextKey) =>
                            onChange(selectManualForSlot(selections, slot.slotKey, nextKey))
                          }
                        />
                      </div>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  role="radio"
                  aria-checked={keepSelected}
                  disabled={disabled}
                  className="wmir-cand wmir-cand--quiet"
                  onClick={() => onChange(selectKeepForSlot(selections, slot.slotKey))}
                >
                  <span className="wmir-radio" aria-hidden="true" />
                  <span className="wmir-cand-body">
                    <span className="wmir-cand-top">
                      <span className="wmir-cand-title">{slotKeepLabel}</span>
                    </span>
                  </span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {plannedDerivations.length > 0 && (
        <div className="wmir-derive-summary" role="status" aria-live="polite">
          <div className="wmir-derive-summary-head">
            <span className="wmir-derive-summary-title">
              {isManage
                ? t(
                    "written.market.idReplace.deriveSummaryManageTitle",
                    "确认应用后，将为您新建 {count} 个本地身份",
                    { count: plannedDerivations.length },
                  )
                : t(
                    "written.market.idReplace.deriveSummaryTitle",
                    "确认下载后，将为您新建 {count} 个本地身份",
                    { count: plannedDerivations.length },
                  )}
            </span>
            <span className="wmir-derive-summary-sub">
              {isManage
                ? t(
                    "written.market.idReplace.deriveSummaryManageSub",
                    "仅在点击下方「确认应用替换」后正式创建，取消不会改动本机任何身份配置。",
                  )
                : t(
                    "written.market.idReplace.deriveSummarySub",
                    "仅在点击下方「确认下载」后正式创建，取消不会改动本机任何身份配置。",
                  )}
            </span>
          </div>
          <ul className="wmir-derive-list">
            {plannedDerivations.map((entry) => (
              <li key={entry.dedupeKey} className="wmir-derive-row">
                <div className="wmir-derive-row-top">
                  <span className="wmir-derive-row-name">{entry.suggestedName}</span>
                  <code className="wmir-code-id">{entry.suggestedId}</code>
                  <span
                    className="wmir-source-badge"
                    data-tier={entry.source === "local-harness" ? 2 : 3}
                  >
                    {entry.source === "local-harness"
                      ? t("written.market.idReplace.tier2Badge", "本地 Harness 派生")
                      : t("written.market.idReplace.tier3Badge", "网关派生")}
                  </span>
                </div>
                <span className="wmir-derive-row-meta">
                  {[
                    entry.gatewayName
                      ? t("written.market.idReplace.summaryGateway", "网关 {gateway}", {
                          gateway: entry.gatewayName,
                        })
                      : "",
                    t("written.market.idReplace.summaryEngine", "引擎 {harness}", {
                      harness: entry.harnessName || entry.harnessId,
                    }),
                    t("written.market.idReplace.hintModel", "模型 {model}", {
                      model: entry.model,
                    }),
                    entry.reasoningEffort
                      ? entry.effortClamped && entry.requestedReasoningEffort
                        ? t(
                            "written.market.idReplace.effortClampedBadge",
                            "思考 {actual}（由 {req} 就近对齐）",
                            {
                              actual: entry.reasoningEffort,
                              req: entry.requestedReasoningEffort,
                            },
                          )
                        : t("written.market.idReplace.hintEffort", "推理 {effort}", {
                            effort: entry.reasoningEffort,
                          })
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {entry.slotLabels.length > 1 && (
                  <span className="wmir-derive-row-shared">
                    {t(
                      "written.market.idReplace.sharedBySeats",
                      "共用于 {seats}（同次导入仅新建 1 次）",
                      { seats: entry.slotLabels.join("、") },
                    )}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export interface MarketSeatChainAuditPanelProps {
  kind: "group-template" | "secretary-template";
  policy?: FallbackPolicyConfig;
  seatChains: readonly SeatChainAudit[];
  missingIdentityPolicy: MissingIdentityPolicy;
  onMissingIdentityPolicyChange: (next: MissingIdentityPolicy) => void;
  selections?: SlotReplacementMap;
  manualBindingKey?: string;
  disabled?: boolean;
}

export function formatFallbackPolicyBadge(policy?: FallbackPolicyConfig): string {
  if (!policy) return "";
  const mode = policy.mode === "auto" ? "auto" : DEFAULT_FALLBACK_MODE;
  const hours =
    typeof policy.maxWaitHours === "number" &&
    Number.isFinite(policy.maxWaitHours) &&
    policy.maxWaitHours >= 0 &&
    policy.maxWaitHours <= 720
      ? policy.maxWaitHours
      : DEFAULT_FALLBACK_MAX_WAIT_HOURS;
  const modeLabel =
    mode === "auto"
      ? t("written.fallback.policy.modeAuto", "自动降级")
      : t("written.fallback.policy.modePrompt", "提示确认");
  return t("written.market.fbPrune.policyChip", "{mode} · 阈值 {hours}", {
    mode: modeLabel,
    hours: formatFallbackHoursCompact(hours),
  });
}

function chainEntryPositionLabel(entry: SeatChainEntryAudit): string {
  if (entry.role === "primary") return t("written.market.chain.posPrimary", "主身份");
  return t("written.market.chain.posFallback", "副 #{rank}", {
    rank: entry.fallbackRank ?? entry.position,
  });
}

function chainEntryAuditText(
  entry: SeatChainEntryAudit,
  explicitResolution?: IdentityResolutionChoice,
): { statusKey: "exact" | "matched" | "derivable" | "missing"; text: string } {
  const pos = chainEntryPositionLabel(entry);
  if (entry.role === "primary" && explicitResolution && explicitResolution.mode !== "keep") {
    const picked =
      explicitResolution.mode === "existing"
        ? explicitResolution.identityId
        : explicitResolution.mode === "harness"
          ? explicitResolution.harnessId
          : explicitResolution.name || explicitResolution.id || explicitResolution.model;
    return {
      statusKey: "exact",
      text: t("written.market.chain.entryReplaced", "{pos} {target} · 已选替代", {
        pos,
        target: picked,
      }),
    };
  }
  if (entry.status === "exact") {
    return {
      statusKey: "exact",
      text: t("written.market.chain.entryExact", "{pos} {name} · 本机可用", {
        pos,
        name: entry.resolvedIdentityName || entry.resolvedIdentityId || entry.templateIdentityId,
      }),
    };
  }
  if (entry.status === "matched-existing") {
    return {
      statusKey: "matched",
      text: t("written.market.chain.entryMatched", "{pos} {id} → {name} · 同模型可用", {
        pos,
        id: entry.templateIdentityId,
        name: entry.resolvedIdentityName || entry.resolvedIdentityId || "",
      }),
    };
  }
  if (entry.status === "derivable") {
    return {
      statusKey: "derivable",
      text: t("written.market.chain.entryDerivable", "{pos} {id} · 可确认派生", {
        pos,
        id: entry.templateIdentityId,
      }),
    };
  }
  return {
    statusKey: "missing",
    text: entry.hint?.model
      ? t("written.market.chain.entryMissingModel", "{pos} {id} · 缺失待配（{model}）", {
          pos,
          id: entry.templateIdentityId,
          model: entry.hint.model,
        })
      : t("written.market.chain.entryMissing", "{pos} {id} · 缺失待配", {
          pos,
          id: entry.templateIdentityId,
        }),
  };
}

export function MarketSeatChainAuditPanel({
  kind,
  policy,
  seatChains,
  missingIdentityPolicy,
  onMissingIdentityPolicyChange,
  selections,
  manualBindingKey,
  disabled = false,
}: MarketSeatChainAuditPanelProps) {
  const rawLocale = useUiLocale();
  const locale: "zh-CN" | "en" = rawLocale === "en" ? "en" : "zh-CN";

  const manualResolution = useMemo(() => resolutionFromManualKey(manualBindingKey), [manualBindingKey]);

  const auditedSeats = useMemo(
    () =>
      seatChains
        .filter((seat) => seat.entries.length > 0)
        .map((seat) => {
          const slotRes = selections?.[seat.slotKey]?.resolution;
          const effectiveRes =
            slotRes && slotRes.mode !== "keep"
              ? slotRes
              : kind === "secretary-template"
                ? manualResolution
                : undefined;
          const summary = summarizeSeatChainAudit(seat, effectiveRes, locale);
          const preview = previewSeatChainResolution(seat, missingIdentityPolicy, effectiveRes);
          const primaryEntry = seat.entries.find((e) => e.role === "primary");
          const auditPrimaryName =
            effectiveRes && effectiveRes.mode !== "keep"
              ? preview.primary.label
              : primaryEntry?.status === "exact" || primaryEntry?.status === "matched-existing"
                ? primaryEntry.resolvedIdentityName || primaryEntry.resolvedIdentityId
                : "";
          const displayLabel = formatMarketSlotLabel(seat.slotLabel, seat.slotKey, auditPrimaryName);
          const previewDisplayLabel = formatMarketSlotLabel(
            seat.slotLabel,
            seat.slotKey,
            preview.primary.status === "available" ? preview.primary.label : "",
          );
          return { seat, effectiveRes, summary, preview, displayLabel, previewDisplayLabel };
        }),
    [seatChains, selections, kind, manualResolution, locale, missingIdentityPolicy],
  );

  const relevantSeats = useMemo(
    () => auditedSeats.filter((row) => row.summary.hasMissing || row.seat.entries.length > 1),
    [auditedSeats],
  );

  if (!shouldRenderSeatChainAuditPanel(seatChains, policy) && !auditedSeats.some((row) => row.summary.hasMissing)) {
    return null;
  }

  const hasAnyMissing = auditedSeats.some((row) => row.summary.hasMissing);
  const hasRunnableFallback = (row: (typeof auditedSeats)[number]) =>
    row.preview.fallbacks.some((fb) =>
      missingIdentityPolicy === "clear"
        ? fb.status === "available" || fb.status === "mapped"
        : fb.status === "available",
    );
  const secretaryWillStayDisabled =
    kind === "secretary-template" &&
    auditedSeats.some(
      (row) =>
        (row.preview.primary.status === "pending" || row.preview.primary.status === "empty") &&
        !hasRunnableFallback(row),
    );
  const secretaryWillAutoFallback =
    kind === "secretary-template" &&
    !secretaryWillStayDisabled &&
    auditedSeats.some(
      (row) =>
        (row.preview.primary.status === "pending" || row.preview.primary.status === "empty") &&
        hasRunnableFallback(row),
    );
  const policyText = formatFallbackPolicyBadge(policy);

  return (
    <section
      className="wmir-fb-prune"
      data-seat-chain-audit=""
      data-policy={missingIdentityPolicy}
      aria-label={t("written.market.chain.title", "岗位身份链盘点")}
    >
      <div className="wmir-fb-prune-head">
        <h4 className="wmir-fb-prune-title">
          {t("written.market.chain.title", "岗位身份链盘点")}
        </h4>
        {policyText && <span className="wmir-fb-policy-pill">{policyText}</span>}
      </div>

      {relevantSeats.length > 0 && (
        <div className="wmir-fb-seat-list">
          {relevantSeats.map(({ seat, effectiveRes, summary, displayLabel }) => (
            <div key={seat.slotKey} className="wmir-fb-seat-row" data-chain-seat={seat.slotKey}>
              {kind === "group-template" && (
                <div className="wmir-fb-seat-head">
                  <span className="wmir-fb-seat-name">{displayLabel}</span>
                  {seat.role && <span className="wmir-fb-seat-role">{seat.role}</span>}
                </div>
              )}
              <div className="wmir-fb-chip-list">
                {seat.entries.map((entry) => {
                  const chip = chainEntryAuditText(entry, effectiveRes);
                  return (
                    <span
                      key={`${entry.role}-${entry.position}-${entry.templateIdentityId}`}
                      className="wmir-fb-chip"
                      data-status={chip.statusKey}
                      title={
                        entry.hint?.model
                          ? `${entry.templateIdentityId} · ${entry.hint.model}`
                          : entry.templateIdentityId
                      }
                    >
                      {chip.text}
                    </span>
                  );
                })}
              </div>
              {summary.promptText && (
                <p className="wmir-chain-prompt" role="status">
                  {summary.promptText}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {hasAnyMissing && (
        <div className="wmir-chain-decision">
          <div className="wmir-chain-decision-label">
            {t("written.market.chain.decisionQuestion", "是否清除本机没有的身份？")}
          </div>
          <div
            className="wmir-options"
            role="radiogroup"
            aria-label={t("written.market.chain.decisionQuestion", "是否清除本机没有的身份？")}
          >
            <button
              type="button"
              role="radio"
              aria-checked={missingIdentityPolicy === "keep"}
              disabled={disabled}
              className="wmir-cand"
              data-chain-policy="keep"
              onClick={() => onMissingIdentityPolicyChange("keep")}
            >
              <span className="wmir-radio" aria-hidden="true" />
              <span className="wmir-cand-body">
                <span className="wmir-cand-top">
                  <span className="wmir-cand-title">
                    {t("written.market.chain.keepTitle", "否 · 原样保留完整梯队（默认）")}
                  </span>
                </span>
                <span className="wmir-cand-meta">
                  {t(
                    "written.market.chain.keepDesc",
                    "原样保留主身份与全部副身份（含当前缺失 ID 与模型提示），标为「待配/暂不可用」；日后配齐同名身份自动恢复可用，绝不误删。",
                  )}
                </span>
              </span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={missingIdentityPolicy === "clear"}
              disabled={disabled}
              className="wmir-cand"
              data-chain-policy="clear"
              onClick={() => onMissingIdentityPolicyChange("clear")}
            >
              <span className="wmir-radio" aria-hidden="true" />
              <span className="wmir-cand-body">
                <span className="wmir-cand-top">
                  <span className="wmir-cand-title">
                    {t("written.market.chain.clearTitle", "是 · 清除缺失项并顺次递补")}
                  </span>
                </span>
                <span className="wmir-cand-meta">
                  {t(
                    "written.market.chain.clearDesc",
                    "剔除本机没有的缺失身份，剩余可用身份严格按原顺次向前递补（主缺时由首个可用副身份递补为主身份），落地无空槽。",
                  )}
                </span>
              </span>
            </button>
          </div>

          <div className="wmir-chain-preview" data-chain-preview={missingIdentityPolicy}>
            <div className="wmir-chain-preview-title">
              {missingIdentityPolicy === "clear"
                ? t("written.market.chain.previewClearTitle", "落地结果预览（清除缺失并顺次递补）")
                : t("written.market.chain.previewKeepTitle", "落地结果预览（原样保留完整梯队）")}
            </div>
            <div className="wmir-fb-seat-list">
              {auditedSeats
                .filter((row) => row.summary.hasMissing)
                .map(({ seat, preview, previewDisplayLabel }) => (
                  <div key={`preview-${seat.slotKey}`} className="wmir-fb-seat-row">
                    {kind === "group-template" && (
                      <span className="wmir-fb-seat-name">{previewDisplayLabel}</span>
                    )}
                    <div className="wmir-fb-chip-list">
                      <span
                        className="wmir-fb-chip"
                        title={preview.primary.id}
                        data-status={
                          preview.primary.promotedFromRank
                            ? "promoted"
                            : preview.primary.status === "available"
                              ? "exact"
                              : "missing"
                        }
                      >
                        {preview.primary.promotedFromRank
                          ? t("written.market.chain.previewPrimaryPromoted", "主身份：{label}（原 #{rank} 递补）", {
                              label: preview.primary.label,
                              rank: preview.primary.promotedFromRank,
                            })
                          : preview.primary.status === "available"
                            ? t("written.market.chain.previewPrimaryOk", "主身份：{label}", {
                                label: preview.primary.label,
                              })
                            : preview.primary.status === "pending"
                              ? preview.primary.hintModel
                                ? t("written.market.chain.previewPrimaryPendingModel", "主身份：{label}（待配 · {model}）", {
                                    label: preview.primary.label,
                                    model: preview.primary.hintModel,
                                  })
                                : t("written.market.chain.previewPrimaryPending", "主身份：{label}（待配）", {
                                    label: preview.primary.label,
                                  })
                              : t("written.market.chain.previewPrimaryEmpty", "主身份：暂缺（待配）")}
                      </span>
                      {preview.fallbacks.map((fb, idx) => (
                        <span
                          key={`fb-${fb.id}-${idx}`}
                          className="wmir-fb-chip"
                          title={fb.id}
                          data-status={
                            fb.status === "available"
                              ? "exact"
                              : fb.status === "mapped"
                                ? "matched"
                                : "missing"
                          }
                        >
                          {fb.status === "pending"
                            ? fb.hintModel
                              ? t("written.market.chain.previewFbPendingModel", "副 #{rank}：{label}（待配 · {model}）", {
                                  rank: idx + 1,
                                  label: fb.label,
                                  model: fb.hintModel,
                                })
                              : t("written.market.chain.previewFbPending", "副 #{rank}：{label}（待配）", {
                                  rank: idx + 1,
                                  label: fb.label,
                                })
                            : missingIdentityPolicy === "clear" && fb.sourceRank !== idx + 1
                              ? t("written.market.chain.previewFbShifted", "副 #{rank}：{label}（原 #{from}）", {
                                  rank: idx + 1,
                                  label: fb.label,
                                  from: fb.sourceRank,
                                })
                              : t("written.market.chain.previewFbOk", "副 #{rank}：{label}", {
                                  rank: idx + 1,
                                  label: fb.label,
                                })}
                        </span>
                      ))}
                      {preview.fallbacks.length === 0 && (
                        <span className="wmir-fb-chip" data-status="neutral">
                          {t("written.market.chain.previewNoFallbacks", "无剩余副身份")}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
            </div>
            {secretaryWillStayDisabled && (
              <p className="wmir-chain-disabled-note" role="status">
                {t(
                  "written.market.chain.secPendingDisabledNote",
                  "主身份与备选身份当前均不可用，下载后秘书将保持停用状态；请在本机配齐至少一个可用身份后再启用。",
                )}
              </p>
            )}
            {secretaryWillAutoFallback && (
              <p className="wmir-chain-fallback-note" role="status">
                {t(
                  "written.market.chain.secAutoFallbackNote",
                  "主身份当前待配置，但替补链已有本机可用身份；启用秘书时将自动由首个可用备选身份顶班，无需手改配置。",
                )}
              </p>
            )}
          </div>
        </div>
      )}

      {hasAnyMissing && (
        <p className="wmir-fb-prune-hint">
          {t(
            "written.market.chain.provenanceNote",
            "无论选「是」或「否」，上游原始模板定义都会完整留存于更新基线；绝不替你自动拉取或新建未确认的备选身份。",
          )}
        </p>
      )}
    </section>
  );
}

export interface SeatQuickReplaceDialogProps {
  open: boolean;
  kind: "group-template" | "secretary-template";
  targetId: string;
  targetName?: string;
  localIdentityOptions: readonly RichIdentityOption[];
  onClose: () => void;
  onApplied: (updatedCount: number) => Promise<void> | void;
}

interface InspectPendingSeatsResponse {
  seatChains?: SeatChainAudit[];
  missingIdentitySlots?: MissingIdentitySlot[];
}

export function SeatQuickReplaceDialog({
  open,
  kind,
  targetId,
  targetName,
  localIdentityOptions,
  onClose,
  onApplied,
}: SeatQuickReplaceDialogProps) {
  useUiLocale();
  const [expandedSubstitutes, setExpandedSubstitutes] = useState<Readonly<Record<string, boolean>>>({});
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [inspectSucceeded, setInspectSucceeded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [applyError, setApplyError] = useState("");
  const [slots, setSlots] = useState<MissingIdentitySlot[]>([]);
  const [seatChains, setSeatChains] = useState<SeatChainAudit[]>([]);
  const [selections, setSelections] = useState<SlotReplacementMap>({});
  const [missingIdentityPolicy, setMissingIdentityPolicy] = useState<MissingIdentityPolicy>(
    DEFAULT_MISSING_IDENTITY_POLICY,
  );
  const reqSeqRef = useRef(0);

  const resetDialogState = useCallback(() => {
    setInspectSucceeded(false);
    setLoadError("");
    setApplyError("");
    setSlots([]);
    setSeatChains([]);
    setSelections({});
    setMissingIdentityPolicy(DEFAULT_MISSING_IDENTITY_POLICY);
  }, []);

  const inspectTarget = useCallback(async () => {
    if (!bridge || !targetId) return;
    const seq = ++reqSeqRef.current;
    resetDialogState();
    setLoading(true);
    try {
      const res = await bridge.invoke<InspectPendingSeatsResponse>("identities.inspectPendingSeats", {
        kind,
        id: targetId,
      });
      if (seq !== reqSeqRef.current) return;
      const nextSlots = Array.isArray(res?.missingIdentitySlots) ? res.missingIdentitySlots : [];
      const nextChains = Array.isArray(res?.seatChains) ? res.seatChains : [];
      setSlots(nextSlots);
      setSeatChains(nextChains);
      setSelections(createInitialSlotSelections(nextSlots));
      setMissingIdentityPolicy(DEFAULT_MISSING_IDENTITY_POLICY);
      setInspectSucceeded(true);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      resetDialogState();
      setLoadError(formatWrittenError(err));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [bridge, kind, resetDialogState, targetId]);

  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      resetDialogState();
      setLoading(false);
      return;
    }
    void inspectTarget();
  }, [open, inspectTarget, resetDialogState]);

  const stats = useMemo(() => countResolvedSlots(slots, selections), [slots, selections]);
  const hasChainMissing = useMemo(() => seatChains.some((seat) => seat.hasMissing), [seatChains]);
  const canApply =
    inspectSucceeded &&
    !loading &&
    !loadError &&
    (stats.resolved > 0 || (hasChainMissing && missingIdentityPolicy === "clear"));

  const handleApply = async () => {
    if (!bridge || applying || !canApply) return;
    setApplying(true);
    setApplyError("");
    let updatedCount = 0;
    try {
      const resolutions: Record<string, IdentityResolutionChoice> = {};
      for (const slot of slots) {
        resolutions[slot.slotKey] = selections[slot.slotKey]?.resolution ?? { mode: "keep" };
      }
      const res = await bridge.invoke<{ ok: boolean; updatedBindings?: Record<string, unknown> }>(
        "identities.applySeatReplacements",
        {
          kind,
          id: targetId,
          resolutions,
          missingIdentityPolicy,
        },
      );
      updatedCount = Object.keys(res?.updatedBindings ?? {}).length;
    } catch (err) {
      setApplyError(formatWrittenError(err));
      setApplying(false);
      return;
    }

    try {
      await onApplied(updatedCount);
    } catch {
      toast.push({
        tone: "warn",
        text: t(
          "written.market.idReplace.quickApplyRefreshFailed",
          "身份替换已保存，但页面刷新失败，请点击刷新查看最新绑定。",
        ),
      });
      setApplying(false);
      onClose();
      return;
    }

    toast.push({
      tone: "ok",
      text:
        updatedCount > 0
          ? t("written.market.idReplace.quickApplySuccess", "已更新 {count} 个席位的身份绑定。", {
              count: updatedCount,
            })
          : t("written.market.idReplace.quickApplyNoChange", "已完成检查，当前绑定无需变更。"),
      sound: "knock",
    });
    setApplying(false);
    onClose();
  };

  return (
    <LightDialog
      open={open}
      size="md"
      busy={applying}
      eyebrow={
        kind === "secretary-template"
          ? t("written.market.idReplace.quickDialogSecEyebrow", "秘书待配身份快捷匹配")
          : t("written.market.idReplace.quickDialogTplEyebrow", "模板待配身份快捷匹配")
      }
      title={targetName || targetId}
      onClose={() => {
        if (!applying) onClose();
      }}
    >
      <div className="wmir-quick-dialog" data-quick-replace-dialog={kind}>
        {loading && (
          <Notice
            tone="info"
            text={t("written.market.idReplace.inspectLoading", "正在扫描本机可用身份、引擎与网关路线…")}
          />
        )}
        {!loading && loadError && (
          <div className="wmir-quick-error">
            <Notice tone="error" text={loadError} />
            <Button size="small" variant="quiet" onClick={() => void inspectTarget()}>
              {t("written.action.refresh", "刷新")}
            </Button>
          </div>
        )}
        {!loading && !loadError && slots.length === 0 && !hasChainMissing && (
          <Notice
            tone="info"
            text={t(
              "written.market.idReplace.inspectEmpty",
              "未检测到需要替换的缺失命名身份（如席位尚未绑定或绑定了未登记原生引擎，请直接在表单中改选已就绪身份）。",
            )}
          />
        )}
        {!loading && !loadError && slots.length > 0 && (
          <MarketIdentityReplacePanel
            kind={kind}
            context="manage"
            slots={slots}
            selections={selections}
            onChange={(next) => {
              setApplyError("");
              setSelections(next);
            }}
            localIdentityOptions={localIdentityOptions}
            missingIdentityPolicy={missingIdentityPolicy}
            seatChains={seatChains}
            disabled={applying}
          />
        )}
        {!loading && !loadError && hasChainMissing && (
          <MarketSeatChainAuditPanel
            kind={kind}
            seatChains={seatChains}
            missingIdentityPolicy={missingIdentityPolicy}
            onMissingIdentityPolicyChange={(next) => {
              setApplyError("");
              setMissingIdentityPolicy(next);
            }}
            selections={selections}
            disabled={applying}
          />
        )}
        {applyError && <Notice tone="error" text={applyError} />}
        <div className="wmir-quick-dialog-foot">
          <Button size="small" variant="quiet" disabled={applying} onClick={onClose}>
            {t("written.action.cancel", "取消")}
          </Button>
          <Button
            size="small"
            variant="primary"
            busy={applying}
            disabled={applying || loading || !canApply}
            data-action="confirm-seat-replacements"
            onClick={() => void handleApply()}
          >
            {t("written.market.idReplace.quickApplyBtn", "确认应用替换")}
          </Button>
        </div>
      </div>
    </LightDialog>
  );
}
