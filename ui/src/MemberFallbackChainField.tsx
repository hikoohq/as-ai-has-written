import { useCallback, useMemo, useRef } from "react";
import { Button, Field, targetLabel, usePaperToast, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { isIdentityItemReady } from "./pending-setup.js";
import { t } from "./i18n.js";
import { formatIdentityDisplayName } from "./identity-jump.js";
import {
  appendFallbackIdentity,
  filterFallbackCandidateIdentities,
  indexFallbackIdentityCatalog,
  isActiveFallbackCandidate,
  MAX_FALLBACK_IDENTITIES,
  moveFallbackIdentity,
  removeFallbackIdentity,
  resolveFallbackCandidateId,
  resolvePrimaryFallbackKey,
  resolvePrimaryIdentityCandidate,
  resolvePrimaryIdentityId,
  resolvePrimaryIdentityRef,
} from "./member-fallback.js";
import {
  IdentitySelect,
  isDispatchOnlyIdentity,
  toIdentityOptions,
  useWrittenIdentityContext,
} from "./v21-widgets.js";
import type { MarketIdentityHint } from "./market-identity-replace.js";
import type { IdentityOption, MemberFallbackOrigin, StandardIdentityItem } from "./types.js";

export interface MemberFallbackChainFieldProps {
  identityRef: string;
  fallbackOrigin?: MemberFallbackOrigin;
  fallbackIdentities: readonly string[];
  fallbackIdentityHints?: Readonly<Record<string, MarketIdentityHint>>;
  identities: readonly (IdentityOption | StandardIdentityItem)[];
  interactiveOnly?: boolean;
  disabled?: boolean;
  onViewIdentity?: (identityId: string) => void;
  onChange: (next: string[]) => void;
}

export function MemberFallbackChainField({
  identityRef,
  fallbackOrigin,
  fallbackIdentities,
  fallbackIdentityHints,
  identities,
  interactiveOnly = false,
  disabled = false,
  onViewIdentity,
  onChange,
}: MemberFallbackChainFieldProps) {
  useUiLocale();
  const toast = usePaperToast();
  const { quotaMap, quotaAccounts, adapterCapabilities, openQuickDerive } = useWrittenIdentityContext();

  const primaryIdentityId = resolvePrimaryIdentityId({ identityRef, fallbackOrigin });
  const primaryFallbackKey = resolvePrimaryFallbackKey({ identityRef, fallbackOrigin });

  const latestRef = useRef({
    fallbackIdentities,
    primaryFallbackKey,
    interactiveOnly,
    adapterCapabilities,
    onChange,
  });
  latestRef.current = {
    fallbackIdentities,
    primaryFallbackKey,
    interactiveOnly,
    adapterCapabilities,
    onChange,
  };

  const handleQuickDerive = useCallback(() => {
    openQuickDerive((created) => {
      const latest = latestRef.current;
      if (
        latest.interactiveOnly &&
        created.targetId &&
        latest.adapterCapabilities?.[created.targetId]?.dispatchOnly === true
      ) {
        toast.push({
          tone: "error",
          text: t(
            "written.fallback.chain.quickDeriveDispatchOnly",
            "刚派生的身份属于「仅群聊派发」桌面适配器，不可作为秘书替补；身份已创建但未加入降级梯队。",
          ),
        });
        return;
      }
      latest.onChange(
        appendFallbackIdentity(latest.fallbackIdentities, created.id, latest.primaryFallbackKey),
      );
    });
  }, [openQuickDerive, toast]);

  const identitiesByFallbackId = useMemo(
    () => indexFallbackIdentityCatalog(identities),
    [identities],
  );

  const candidateOptions = useMemo(() => {
    const eligible = filterFallbackCandidateIdentities({
      identities,
      primaryFallbackKey,
      selectedFallbacks: fallbackIdentities,
      interactiveOnly,
      adapterCapabilities,
    });
    return toIdentityOptions(eligible, quotaMap, (item) => resolveFallbackCandidateId(item), quotaAccounts);
  }, [identities, primaryFallbackKey, fallbackIdentities, quotaMap, quotaAccounts, interactiveOnly, adapterCapabilities]);

  const atLimit = fallbackIdentities.length >= MAX_FALLBACK_IDENTITIES;

  const originText = useMemo(() => {
    if (!fallbackOrigin) return "";
    if (fallbackOrigin.identity) {
      return identitiesByFallbackId.get(fallbackOrigin.identity)?.name || fallbackOrigin.identity;
    }
    if (fallbackOrigin.harness) {
      return identitiesByFallbackId.get(fallbackOrigin.harness)?.name || fallbackOrigin.harness;
    }
    return "";
  }, [fallbackOrigin, identitiesByFallbackId]);

  const primaryRef = useMemo(
    () => resolvePrimaryIdentityRef({ identityRef, fallbackOrigin }),
    [identityRef, fallbackOrigin],
  );

  const primaryIdentityInfo = useMemo(
    () =>
      resolvePrimaryIdentityCandidate({
        identityRef,
        fallbackOrigin,
        identities,
      }),
    [identityRef, fallbackOrigin, identities],
  );

  const primaryDisplayName = useMemo(() => {
    if (primaryIdentityInfo) return formatIdentityDisplayName(primaryIdentityInfo.name) || primaryIdentityId || "";
    if (primaryIdentityId) return primaryIdentityId;
    if (primaryRef.startsWith("harness:")) return primaryRef.slice("harness:".length) || t("written.memberModal.tagUnbound", "未选身份");
    return t("written.memberModal.tagUnbound", "未选身份");
  }, [primaryIdentityInfo, primaryIdentityId, primaryRef]);

  const primaryMetaText = useMemo(() => {
    if (!primaryIdentityInfo) return "";
    const engineLabel = primaryIdentityInfo.targetId
      ? targetLabel(primaryIdentityInfo.targetId)
      : primaryIdentityInfo.harnessId
        ? targetLabel(primaryIdentityInfo.harnessId)
        : "";
    return [engineLabel, primaryIdentityInfo.model, primaryIdentityInfo.reasoningEffort].filter(Boolean).join(" · ");
  }, [primaryIdentityInfo]);

  const isFallbackActive = Boolean(
    fallbackOrigin ||
      fallbackIdentities.some((id) => isActiveFallbackCandidate(id, { identityRef, fallbackOrigin })),
  );
  const isPrimaryOnDuty = Boolean(primaryIdentityInfo && !isFallbackActive);

  return (
    <Field
      label={
        <span className="written-fb-chain-label-row">
          <span>{t("written.fallback.chain.tierLabel", "身份降级梯队")}</span>
          {fallbackIdentities.length > 0 && (
            <span className="written-fb-chain-count">
              {t("written.fallback.chain.tierCount", "主 + {n} 替补", { n: fallbackIdentities.length })}
            </span>
          )}
        </span>
      }
      hint={
        interactiveOnly
          ? t(
              "written.fallback.chain.hintSecretary",
              "按梯队顺序配置额度超阈值耗尽时的顶班身份；留空则不启用降级（最多 8 位替补，自动排除主身份与仅群聊派发引擎）。",
            )
          : t(
              "written.fallback.chain.hint",
              "按梯队顺序配置额度超阈值耗尽时的顶班身份；留空则本岗位不启用降级（最多 8 位替补，自动排除主身份）。",
            )
      }
    >
      <div className="written-fb-chain" data-tier-cards="true">
        {originText && (
          <div className="written-fb-origin-note" role="status">
            {t(
              "written.fallback.chain.originActive",
              "当前正由原身份「{origin}」降级顶班中；若手动修改上方主身份，将自动清除原身份顶班记录。",
              { origin: originText },
            )}
          </div>
        )}

        <ol
          className="written-fb-chain-list written-fb-tier-rail"
          aria-label={t("written.fallback.chain.listAria", "身份降级梯队顺序")}
        >
          {/* Card 0: Primary identity */}
          <li
            className={`written-fb-tier-card is-primary${isPrimaryOnDuty ? " is-active" : ""}${!primaryIdentityInfo ? " is-pending" : ""}`}
            data-tier-role="primary"
            data-tier-active={isPrimaryOnDuty ? "true" : undefined}
          >
            <div className="written-fb-tier-head">
              <span className="written-fb-tier-badge is-primary">
                {fallbackOrigin
                  ? t("written.fallback.chain.primaryOriginTag", "原身份")
                  : t("written.fallback.chain.primaryTag", "主身份")}
              </span>
              {isPrimaryOnDuty && (
                <span className="written-fb-tier-state is-on-duty">
                  {t("written.fallback.chain.tagOnDuty", "在岗")}
                </span>
              )}
              {!primaryIdentityInfo && (
                <span className="written-fb-pending-pill">
                  {identityRef ? t("written.fallback.chain.pillPending", "待配") : t("written.memberModal.tagUnbound", "未选")}
                </span>
              )}
              {onViewIdentity && primaryIdentityInfo?.ref?.identity && (
                <button
                  type="button"
                  className="written-fb-op-btn is-jump written-fb-tier-head-jump"
                  aria-label={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: primaryDisplayName })}
                  title={t("written.identityJump.view", "查看身份 ↗")}
                  onClick={() => onViewIdentity(primaryIdentityInfo.ref!.identity!)}
                >
                  ↗
                </button>
              )}
            </div>
            <div className="written-fb-tier-body">
              <span className="written-fb-chain-name" title={primaryDisplayName}>
                {primaryDisplayName}
              </span>
              {primaryMetaText ? (
                <span className="written-fb-chain-meta" title={primaryMetaText}>
                  {primaryMetaText}
                </span>
              ) : !primaryIdentityInfo ? (
                <span className="written-fb-chain-tag is-pending">
                  {t("written.fallback.chain.pickPrimaryHint", "请在上方选择主身份")}
                </span>
              ) : null}
            </div>
          </li>

          {/* Cards 1..N: Fallback candidates */}
          {fallbackIdentities.map((id, idx) => {
            const info = identitiesByFallbackId.get(id);
            const hint = fallbackIdentityHints?.[id];
            const isSelfConflict = Boolean(primaryFallbackKey && id === primaryFallbackKey);
            const isCurrentFallback = isActiveFallbackCandidate(id, { identityRef, fallbackOrigin });
            const isPending = !info;
            const isDispatchOnly = Boolean(info && interactiveOnly && isDispatchOnlyIdentity(info, adapterCapabilities));
            const hasIssue = (code: string) =>
              Boolean(
                info?.issues?.some(
                  (issue) => Boolean(issue && typeof issue === "object" && (issue as { code?: unknown }).code === code),
                ),
              );
            const isUnavailable = Boolean(info && !isIdentityItemReady(info));
            const isUngranted = hasIssue("HARNESS_UNGRANTED");
            const isEngineUnavailable = hasIssue("HARNESS_UNAVAILABLE");
            const isHardInvalid = isSelfConflict || isDispatchOnly;
            const displayName = info
              ? formatIdentityDisplayName(info.name) || id
              : hint?.name?.trim() || t("written.sec.card.pendingIdentity", "待配身份");
            const engineLabel = info?.targetId
              ? targetLabel(info.targetId)
              : info?.harnessId
                ? targetLabel(info.harnessId)
                : "";
            const metaParts = info ? [engineLabel, info.model, info.reasoningEffort].filter(Boolean) : [];
            const metaText = metaParts.join(" · ");
            const hintModel = hint?.model?.trim();
            return (
              <li
                key={`${id}-${idx}`}
                className={`written-fb-tier-seg`}
              >
                <span className="written-fb-tier-arrow" aria-hidden="true">→</span>
                <div
                  className={`written-fb-chain-item written-fb-tier-card${isCurrentFallback ? " is-active" : ""}${isHardInvalid ? " is-invalid" : isPending || isUnavailable ? " is-pending" : ""}`}
                  data-fallback-identity={id}
                  data-fallback-active={isCurrentFallback ? "true" : undefined}
                  data-fallback-pending={(isPending || isUnavailable) && !isHardInvalid ? "true" : undefined}
                  data-fallback-unavailable={isUnavailable && !isHardInvalid ? "true" : undefined}
                  data-tier-role="fallback"
                  data-tier-active={isCurrentFallback ? "true" : undefined}
                >
                  <div className="written-fb-tier-head">
                    <span className="written-fb-tier-badge">
                      {t("written.fallback.chain.backupRank", "替补 {n}", { n: idx + 1 })}
                    </span>
                    {isCurrentFallback && (
                      <span className="written-mcompact-fallback-pill">
                        {t("written.fallback.chain.tagActive", "顶班中")}
                      </span>
                    )}
                    {isPending && !isHardInvalid && (
                      <span className="written-fb-pending-pill">
                        {t("written.fallback.chain.pillPending", "待配")}
                      </span>
                    )}
                    {isUnavailable && !isPending && !isHardInvalid && (
                      <span className="written-fb-pending-pill">
                        {isUngranted
                          ? t("written.fallback.chain.pillUngranted", "未授权")
                          : t("written.fallback.chain.pillUnavailable", "暂不可用")}
                      </span>
                    )}
                  </div>
                  <div className="written-fb-chain-info written-fb-tier-body">
                    <div className="written-fb-chain-name-row">
                      <span className="written-fb-chain-name" title={displayName}>
                        {displayName}
                      </span>
                    </div>
                    {isSelfConflict ? (
                      <span className="written-fb-chain-tag is-error">
                        {t("written.fallback.chain.tagSelf", "与主身份冲突，请移除")}
                      </span>
                    ) : isDispatchOnly ? (
                      <span className="written-fb-chain-tag is-error">
                        {t("written.fallback.chain.tagDispatchOnly", "仅支持群聊派发，不可用于秘书，请移除")}
                      </span>
                    ) : isUnavailable ? (
                      <span className="written-fb-chain-tag is-pending">
                        {isUngranted
                          ? t("written.fallback.chain.tagUngranted", "本机引擎未授权，运行时将跳过")
                          : isEngineUnavailable
                            ? t("written.fallback.chain.tagEngineUnavailable", "本机引擎暂不可用，运行时将跳过")
                            : t("written.fallback.chain.tagUnavailable", "当前配置暂不可用，运行时将跳过")}
                      </span>
                    ) : isPending ? (
                      <span
                        className="written-fb-chain-tag is-pending"
                        title={hintModel ? `${id} · ${hintModel}` : id}
                      >
                        {hintModel
                          ? t("written.fallback.chain.tagPendingModel", "暂不可用 · 目标模型 {model}", {
                              model: hintModel,
                            })
                          : t("written.fallback.chain.tagPending", "暂不可用 · 待配（{id}）", {
                              id,
                            })}
                      </span>
                    ) : metaText ? (
                      <span className="written-fb-chain-meta" title={metaText}>
                        {metaText}
                      </span>
                    ) : null}
                  </div>
                  <div className="written-fb-chain-ops written-fb-tier-ops">
                    {onViewIdentity && !isPending && info?.ref?.identity && (
                      <button
                        type="button"
                        className="written-fb-op-btn is-jump"
                        data-action="view-fallback-identity"
                        aria-label={t("written.identityJump.viewNamed", "查看身份「{name}」", { name: displayName })}
                        title={t("written.identityJump.view", "查看身份 ↗")}
                        onClick={() => onViewIdentity(info.ref!.identity!)}
                      >
                        ↗
                      </button>
                    )}
                    <button
                      type="button"
                      className="written-fb-op-btn"
                      disabled={disabled || idx === 0}
                      aria-label={t("written.fallback.chain.moveUp", "上移 {name}", { name: info?.name || id })}
                      title={t("written.fallback.chain.movePrev", "前移")}
                      onClick={() => onChange(moveFallbackIdentity(fallbackIdentities, idx, -1))}
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      className="written-fb-op-btn"
                      disabled={disabled || idx === fallbackIdentities.length - 1}
                      aria-label={t("written.fallback.chain.moveDown", "下移 {name}", { name: info?.name || id })}
                      title={t("written.fallback.chain.moveNext", "后移")}
                      onClick={() => onChange(moveFallbackIdentity(fallbackIdentities, idx, 1))}
                    >
                      →
                    </button>
                    <button
                      type="button"
                      className="written-fb-op-btn is-remove"
                      disabled={disabled}
                      aria-label={t("written.fallback.chain.remove", "移除 {name}", { name: info?.name || id })}
                      title={t("written.action.remove", "移除")}
                      onClick={() => onChange(removeFallbackIdentity(fallbackIdentities, idx))}
                    >
                      ×
                    </button>
                  </div>
                </div>
              </li>
            );
          })}

          {/* Trailing Add Backup Card */}
          <li className="written-fb-tier-seg written-fb-tier-seg--add">
            <span className="written-fb-tier-arrow" aria-hidden="true">→</span>
            <div className="written-fb-chain-picker written-fb-tier-add-card">
              {atLimit ? (
                <span className="written-fb-empty-derive-hint">
                  {t("written.fallback.chain.limitReached", "已达上限（最多 8 位替补）")}
                </span>
              ) : candidateOptions.length === 0 ? (
                <div className="written-fb-empty-derive">
                  <Button
                    size="small"
                    variant="default"
                    className="written-fb-quick-derive-cta"
                    data-action="fallback-quick-derive"
                    disabled={disabled}
                    onClick={handleQuickDerive}
                  >
                    {t("written.fallback.chain.quickDerive", "+ 快速派生身份")}
                  </Button>
                  <span className="written-fb-empty-derive-hint">
                    {t(
                      "written.fallback.chain.emptyDeriveHint",
                      "暂无其他可用替补，可直接基于本机引擎派生新身份",
                    )}
                  </span>
                </div>
              ) : (
                <IdentitySelect
                  size="small"
                  options={candidateOptions}
                  value=""
                  disabled={disabled}
                  placeholder={t("written.fallback.chain.addBackupCard", "+ 添加替补")}
                  emptyHint={
                    interactiveOnly
                      ? t("written.fallback.chain.emptyHintSecretary", "可选择本机原生引擎或已配置命名身份，也可直接快速派生新身份")
                      : t("written.fallback.chain.emptyHint", "可选择本机原生引擎或已配置命名身份，也可直接快速派生新身份")
                  }
                  footerAction={
                    !disabled
                      ? {
                          label: t("written.fallback.chain.quickDerive", "+ 快速派生身份"),
                          onClick: handleQuickDerive,
                        }
                      : undefined
                  }
                  onChange={(pickedId) => {
                    if (!pickedId) return;
                    onChange(appendFallbackIdentity(fallbackIdentities, pickedId, primaryFallbackKey));
                  }}
                />
              )}
            </div>
          </li>
        </ol>
      </div>
    </Field>
  );
}
