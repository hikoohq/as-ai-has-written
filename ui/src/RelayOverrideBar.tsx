import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CascadingModelSelect,
  PaperCombobox,
  Select,
  resolvePreferredGatewayDefaultModel,
  resolveReasoningEffortOptions,
  useModelAndEffortData,
  useUiLocale,
  type GatewayModelSource,
  type ModelEffortCapabilities,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  RELAY_OVERRIDE_MODEL_MAX_LEN,
  buildContextWindowComboboxOptions,
  formatExactContextWindowTokens,
  isRelayOverridePendingNextTurn,
  normalizeRelayOverride,
  parseContextWindowInput,
  resolveIdentitySupplyMode,
  resolveRelayDefaultContextWindow,
  toRelayCascadingModelOptions,
  type RelayIdentityOverride,
  type RelayIdentityOverridePatch,
} from "./relay-override-model.js";
import { Icon, type StandardIdentityItem } from "./types.js";

export type RelayOverrideBeforeSendResult = { ok: true } | { ok: false; error: string };

export interface RelayOverrideBarProps {
  leading?: ReactNode;
  identity?: StandardIdentityItem | null;
  gateway?: GatewayModelSource | null;
  capabilities?: ModelEffortCapabilities | null;
  override?: RelayIdentityOverride | null;
  participant?: { recordId?: string; appliedOverride?: RelayIdentityOverride } | null;
  disabled?: boolean;
  onPatch: (patch: RelayIdentityOverridePatch) => Promise<boolean> | void;
  onReset: () => Promise<boolean> | void;
  beforeSendRef?: { current: (() => RelayOverrideBeforeSendResult) | null };
}

function ClearOverrideButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="relay-override-clear"
      aria-label={label}
      title={label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      <Icon name="close" />
    </button>
  );
}

export function RelayOverrideBar({
  leading,
  identity,
  gateway,
  capabilities,
  override,
  participant,
  disabled = false,
  onPatch,
  onReset,
  beforeSendRef,
}: RelayOverrideBarProps) {
  useUiLocale();
  const baseId = useId();

  const normalizedOverride = useMemo(() => normalizeRelayOverride(override), [override]);
  const [modelDraft, setModelDraft] = useState(() => normalizedOverride?.model ?? "");
  const [effortDraft, setEffortDraft] = useState(() => normalizedOverride?.reasoningEffort ?? "");
  const [contextDraft, setContextDraft] = useState(() =>
    formatExactContextWindowTokens(normalizedOverride?.contextWindowTokens),
  );
  const [contextError, setContextError] = useState<string | null>(null);
  const lastSubmittedRef = useRef({
    model: normalizedOverride?.model ?? "",
    effort: normalizedOverride?.reasoningEffort ?? "",
    context: normalizedOverride?.contextWindowTokens ?? null,
  });

  const supplyMode = resolveIdentitySupplyMode(identity);
  const harnessId = identity?.harnessId ?? identity?.ref?.harness ?? "";
  const accountId = identity?.accountId ?? "";

  const modelData = useModelAndEffortData({
    supplyMode,
    harnessId,
    accountId,
    gateway,
    capabilities,
    readOnly: !identity,
  });

  const preferredGatewayDefault = useMemo(
    () =>
      supplyMode === "gateway"
        ? resolvePreferredGatewayDefaultModel(gateway, capabilities?.supportedModelProtocols)
        : undefined,
    [supplyMode, gateway, capabilities?.supportedModelProtocols],
  );

  const defaultModelHint = identity?.model?.trim() || preferredGatewayDefault || "";
  const effectiveModel = modelDraft.trim() || defaultModelHint;

  const modelUnsupported = capabilities?.modelOverride === false;
  const showModelControl = !modelUnsupported || Boolean(modelDraft.trim());
  const modelOptions = useMemo(
    () =>
      modelUnsupported
        ? []
        : toRelayCascadingModelOptions(modelData.candidates, defaultModelHint || undefined),
    [modelUnsupported, modelData.candidates, defaultModelHint],
  );

  const effortState = useMemo(
    () =>
      resolveReasoningEffortOptions({
        model: effectiveModel,
        candidates: modelData.candidates,
        discovered: modelData.discovered,
        capabilities,
        currentValue: effortDraft,
      }),
    [effectiveModel, modelData.candidates, modelData.discovered, capabilities, effortDraft],
  );

  const supportsEffortSelect = effortState.mode === "select";
  const showStandaloneEffortControl =
    modelUnsupported && (supportsEffortSelect || Boolean(effortDraft.trim()));
  const effortIncompatibleError = useMemo(() => {
    const cur = effortDraft.trim();
    if (!cur) return null;
    if (effortState.unsupportedCurrent || !supportsEffortSelect) {
      return t(
        "written.relay.override.effortUnsupportedCurrent",
        "思考档位「{value}」不被所选模型支持，请改选或清空后再发送。",
        { value: cur },
      );
    }
    return null;
  }, [effortDraft, effortState.unsupportedCurrent, supportsEffortSelect]);

  const defaultEffortLabel = useMemo(() => {
    const presetEffort = identity?.reasoningEffort?.trim();
    return presetEffort
      ? t("written.relay.override.defaultValue", "默认 · {value}", { value: presetEffort })
      : t("written.relay.override.default", "默认");
  }, [identity?.reasoningEffort]);

  const effortOptions = useMemo<SelectOptionItem[]>(
    () => effortState.options.map((opt) => (opt.value === "" ? { ...opt, label: defaultEffortLabel } : opt)),
    [effortState.options, defaultEffortLabel],
  );

  const supportsContextWindow = capabilities?.contextWindowOverride === true;
  const showContextControl =
    supportsContextWindow || Boolean(contextDraft.trim()) || normalizedOverride?.contextWindowTokens !== undefined;
  const defaultContextTokens = useMemo(
    () =>
      resolveRelayDefaultContextWindow({
        identity,
        effectiveModel,
        candidates: modelData.candidates,
      }),
    [identity, effectiveModel, modelData.candidates],
  );
  const defaultContextLabel = formatExactContextWindowTokens(defaultContextTokens);
  const contextOptions = useMemo(
    () => buildContextWindowComboboxOptions(defaultContextTokens),
    [defaultContextTokens],
  );

  const commitModel = (raw: string) => {
    if (disabled) return;
    const trimmed = raw.trim();
    if (modelUnsupported && trimmed) return;
    if (trimmed === lastSubmittedRef.current.model) {
      if (raw !== trimmed) setModelDraft(trimmed);
      return;
    }
    lastSubmittedRef.current.model = trimmed;
    setModelDraft(trimmed);
    void onPatch({ model: trimmed || null });
  };

  const commitEffort = (raw: string) => {
    if (disabled) return;
    const trimmed = raw.trim();
    if (!supportsEffortSelect && trimmed) return;
    if (trimmed === lastSubmittedRef.current.effort) {
      if (raw !== trimmed) setEffortDraft(trimmed);
      return;
    }
    lastSubmittedRef.current.effort = trimmed;
    setEffortDraft(trimmed);
    void onPatch({ reasoningEffort: trimmed || null });
  };

  const commitModelAndEffort = (rawModel: string, rawEffort: string) => {
    if (disabled) return;
    const nextModel = rawModel.trim();
    const nextEffort = rawEffort.trim();
    if (modelUnsupported && nextModel) return;
    const patch: RelayIdentityOverridePatch = {};
    let changed = false;
    if (nextModel !== lastSubmittedRef.current.model) {
      lastSubmittedRef.current.model = nextModel;
      setModelDraft(nextModel);
      patch.model = nextModel || null;
      changed = true;
    } else if (rawModel !== nextModel) {
      setModelDraft(nextModel);
    }
    if (nextEffort !== lastSubmittedRef.current.effort) {
      lastSubmittedRef.current.effort = nextEffort;
      setEffortDraft(nextEffort);
      patch.reasoningEffort = nextEffort || null;
      changed = true;
    } else if (rawEffort !== nextEffort) {
      setEffortDraft(nextEffort);
    }
    if (changed) void onPatch(patch);
  };

  const commitContext = (raw: string): boolean => {
    if (disabled) return true;
    const parsed = parseContextWindowInput(raw);
    if (!parsed.ok) {
      setContextError(
        t("written.relay.override.contextInvalid", "上下文窗口请输入正整数或预设值（如 256K、1M）。"),
      );
      return false;
    }
    if (!supportsContextWindow && parsed.tokens !== null) {
      return false;
    }
    setContextError(null);
    const formatted = parsed.tokens !== null ? formatExactContextWindowTokens(parsed.tokens) : "";
    setContextDraft(formatted);
    if (parsed.tokens !== lastSubmittedRef.current.context) {
      lastSubmittedRef.current.context = parsed.tokens;
      void onPatch({ contextWindowTokens: parsed.tokens });
    }
    return true;
  };

  const flushRef = useRef<() => RelayOverrideBeforeSendResult>(() => ({ ok: true }));
  flushRef.current = () => {
    if (!identity) return { ok: true };
    if (effortIncompatibleError) {
      return { ok: false, error: effortIncompatibleError };
    }
    if (showContextControl && supportsContextWindow) {
      const parsed = parseContextWindowInput(contextDraft);
      if (!parsed.ok) {
        const msg = t(
          "written.relay.override.contextInvalid",
          "上下文窗口请输入正整数或预设值（如 256K、1M）。",
        );
        setContextError(msg);
        return { ok: false, error: msg };
      }
      if (parsed.tokens !== lastSubmittedRef.current.context) {
        commitContext(contextDraft);
      }
    }
    if (!modelUnsupported) {
      const trimmedModel = modelDraft.trim();
      if (trimmedModel !== lastSubmittedRef.current.model) {
        commitModel(trimmedModel);
      }
    }
    return { ok: true };
  };

  useEffect(() => {
    if (!beforeSendRef) return;
    beforeSendRef.current = () => flushRef.current();
    return () => {
      beforeSendRef.current = null;
    };
  }, [beforeSendRef]);

  if (!identity) {
    return leading ? <div className="relay-override-head">{leading}</div> : null;
  }

  const parsedContext = supportsContextWindow ? parseContextWindowInput(contextDraft) : null;
  const draftContextTokens =
    parsedContext && parsedContext.ok
      ? parsedContext.tokens ?? undefined
      : normalizedOverride?.contextWindowTokens;
  const effectiveDesiredOverride = normalizeRelayOverride({
    ...(modelDraft.trim() ? { model: modelDraft.trim() } : {}),
    ...(effortDraft.trim() ? { reasoningEffort: effortDraft.trim() } : {}),
    ...(draftContextTokens !== undefined ? { contextWindowTokens: draftContextTokens } : {}),
  });

  const hasOverride = Boolean(effectiveDesiredOverride || normalizedOverride);
  const anySupported = !modelUnsupported || supportsEffortSelect || supportsContextWindow || hasOverride;
  const pendingNextTurn = isRelayOverridePendingNextTurn(effectiveDesiredOverride, participant);

  const modelPlaceholder = defaultModelHint
    ? t("written.relay.override.defaultValue", "默认 · {value}", { value: defaultModelHint })
    : modelData.loading
      ? t("written.relay.override.probing", "探测候选…")
      : t("written.relay.override.default", "默认");

  const contextPlaceholder = defaultContextLabel
    ? t("written.relay.override.defaultValue", "默认 · {value}", { value: defaultContextLabel })
    : t("written.relay.override.default", "默认");

  const activeError = contextError ?? effortIncompatibleError;

  if (!anySupported) {
    return (
      <div className="relay-override-bar" data-relay-override-bar="unsupported">
        <div className="relay-override-head">
          {leading}
          <span className="relay-override-scope-note">
            {t("written.relay.override.allUnsupported", "当前引擎暂不支持临时覆写模型、思考程度或上下文窗口。")}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="relay-override-bar"
      data-relay-override-bar="ready"
      data-has-override={hasOverride ? "true" : "false"}
    >
      <div className="relay-override-head">
        {leading}
        <div className="relay-override-meta">
          {pendingNextTurn && (
            <span
              className="relay-override-next-turn"
              title={t(
                "written.relay.override.nextTurnTitle",
                "已调整临时参数，将在发送下一轮消息时无缝重建会话生效",
              )}
            >
              {t("written.relay.override.nextTurnBadge", "下一轮生效")}
            </span>
          )}
          {hasOverride && !disabled && (
            <button
              type="button"
              className="relay-override-reset-btn"
              data-relay-override-reset="true"
              onClick={() => {
                setContextError(null);
                setModelDraft("");
                setEffortDraft("");
                setContextDraft("");
                lastSubmittedRef.current = { model: "", effort: "", context: null };
                void onReset();
              }}
            >
              {t("written.relay.override.reset", "恢复默认")}
            </button>
          )}
          <span
            className="relay-override-scope-note"
            title={t(
              "written.relay.override.scopeTip",
              "此处修改仅作用于当前工作台线程，不会改写身份预设，也不影响项目组或秘书。",
            )}
          >
            {t("written.relay.override.scopeNote", "仅本线程 · 不改预设")}
          </span>
        </div>
      </div>

      <div className="relay-override-fields">
        {showModelControl && (
          <div
            className={`relay-override-field relay-override-field--model${!showStandaloneEffortControl && effortIncompatibleError ? " is-invalid" : ""}`}
            data-override-field="model"
            data-overridden={modelDraft.trim() || (!showStandaloneEffortControl && effortDraft.trim()) ? "true" : "false"}
          >
            <label className="relay-override-label" htmlFor={`${baseId}-model`}>
              {t("written.relay.override.modelLabel", "模型")}
            </label>
            <div className="relay-override-input-wrap">
              <CascadingModelSelect
                id={`${baseId}-model`}
                name="relayModelOverride"
                size="small"
                mono
                value={modelDraft}
                options={modelOptions}
                grouping={modelData.grouping}
                effortValue={effortDraft}
                effortInheritLabel={defaultEffortLabel}
                discovered={modelData.discovered}
                capabilities={capabilities}
                defaultModelHint={defaultModelHint || undefined}
                enableEffortCascade={!modelUnsupported}
                maxLength={RELAY_OVERRIDE_MODEL_MAX_LEN}
                placeholder={modelPlaceholder}
                ariaLabel={t("written.relay.override.modelAria", "临时覆写模型（不改身份预设）")}
                ariaInvalid={Boolean(!showStandaloneEffortControl && effortIncompatibleError)}
                disabled={disabled || modelUnsupported}
                clearable={!disabled && !modelUnsupported}
                loading={modelData.loading}
                inputClassName="relay-override-input"
                onChange={setModelDraft}
                onSelectPair={commitModelAndEffort}
                onCommit={commitModel}
              />
            </div>
          </div>
        )}

        {showStandaloneEffortControl && (
          <div
            className={`relay-override-field relay-override-field--effort${effortIncompatibleError ? " is-invalid" : ""}`}
            data-override-field="reasoningEffort"
            data-overridden={effortDraft.trim() ? "true" : "false"}
          >
            <label className="relay-override-label" htmlFor={`${baseId}-effort`}>
              {t("written.relay.override.effortLabel", "思考")}
            </label>
            {supportsEffortSelect ? (
              <Select
                id={`${baseId}-effort`}
                size="small"
                className="relay-override-select"
                ariaLabel={t("written.relay.override.effortAria", "临时覆写思考程度（不改身份预设）")}
                options={effortOptions}
                value={effortDraft}
                placeholder={t("written.relay.override.default", "默认")}
                disabled={disabled || effortState.disabled}
                onChange={commitEffort}
              />
            ) : (
              <div className="relay-override-input-wrap">
                <input
                  id={`${baseId}-effort`}
                  name="relayEffortOverride"
                  type="text"
                  className="sp-input paper-combobox-input--small relay-override-input has-clear"
                  value={effortDraft}
                  disabled
                  aria-label={t("written.relay.override.effortAria", "临时覆写思考程度（不改身份预设）")}
                />
                {effortDraft.trim() && !disabled && (
                  <ClearOverrideButton
                    label={t("written.relay.override.clearEffort", "恢复默认思考程度")}
                    onClick={() => commitEffort("")}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {showContextControl && (
          <div
            className={`relay-override-field relay-override-field--context${contextError ? " is-invalid" : ""}`}
            data-override-field="contextWindowTokens"
            data-overridden={contextDraft.trim() ? "true" : "false"}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null) && supportsContextWindow) {
                commitContext(contextDraft);
              }
            }}
          >
            <label className="relay-override-label" htmlFor={`${baseId}-context`}>
              {t("written.relay.override.contextLabel", "上下文")}
            </label>
            <div className="relay-override-input-wrap">
              <PaperCombobox
                id={`${baseId}-context`}
                name="relayContextWindowOverride"
                size="small"
                mono
                showAllOnFocus
                value={contextDraft}
                options={supportsContextWindow ? contextOptions : []}
                maxLength={16}
                placeholder={contextPlaceholder}
                ariaLabel={t("written.relay.override.contextAria", "临时覆写上下文窗口（不改身份预设）")}
                disabled={disabled || !supportsContextWindow}
                inputClassName={contextDraft.trim() ? "relay-override-input has-clear" : "relay-override-input"}
                onChange={(val) => {
                  setContextDraft(val);
                  if (contextError) setContextError(null);
                }}
                onCommit={(val) => {
                  commitContext(val);
                }}
              />
              {contextDraft.trim() && !disabled && (
                <ClearOverrideButton
                  label={t("written.relay.override.clearContext", "恢复默认上下文窗口")}
                  onClick={() => {
                    setContextError(null);
                    setContextDraft("");
                    if (lastSubmittedRef.current.context !== null) {
                      lastSubmittedRef.current.context = null;
                      void onPatch({ contextWindowTokens: null });
                    }
                  }}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {activeError && (
        <div className="relay-override-error" role="alert">
          <span>{activeError}</span>
          {effortIncompatibleError && !contextError && effortDraft.trim() && !disabled && (
            <button
              type="button"
              className="relay-override-reset-btn"
              onClick={() => commitEffort("")}
            >
              {t("written.relay.override.clearEffort", "恢复默认思考程度")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
