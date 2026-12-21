import { Field, PaperSegmented, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { GroupFallbackMode } from "./types.js";

export interface GroupFallbackPolicySectionProps {
  idPrefix: string;
  maxWaitHours: string;
  mode: GroupFallbackMode;
  scope?: "group" | "secretary";
  maxWaitError?: string;
  onMaxWaitHoursChange: (value: string) => void;
  onModeChange: (mode: GroupFallbackMode) => void;
}

export function GroupFallbackPolicySection({
  idPrefix,
  maxWaitHours,
  mode,
  scope = "group",
  maxWaitError,
  onMaxWaitHoursChange,
  onModeChange,
}: GroupFallbackPolicySectionProps) {
  useUiLocale();
  const hoursId = `${idPrefix}-fallback-hours`;
  const isSecretary = scope === "secretary";

  return (
    <div className="written-fallback-policy">
      <div className="written-fallback-policy-head">
        <div className="written-fallback-policy-title">
          {t("written.fallback.policy.title", "身份降级策略")}
        </div>
        <div className="written-fallback-policy-sub">
          {isSecretary
            ? t(
                "written.fallback.policy.subSecretary",
                "仅作用于当前秘书岗位：遇到阻断性额度耗尽且预计等待超过阈值时，按备选身份链无损交接续跑。",
              )
            : t(
                "written.fallback.policy.sub",
                "仅作用于本项目组席位：遇到阻断性额度耗尽且预计等待超过阈值时，按各席位配置的备选身份链续跑。",
              )}
        </div>
      </div>

      <div className="sp-form-row written-fallback-policy-row">
        <Field
          label={t("written.fallback.policy.maxWaitLabel", "最大等待恢复时长（小时）")}
          htmlFor={hoursId}
          reserveMessageSlot
          error={maxWaitError}
          hint={t(
            "written.fallback.policy.maxWaitHint",
            "默认 10 小时（范围 0～720 小时 / 30 天）；设为 0 表示遇到阻断耗尽立即降级。",
          )}
        >
          <input
            id={hoursId}
            type="number"
            min={0}
            max={720}
            step="any"
            aria-invalid={maxWaitError ? "true" : undefined}
            className="sp-input iw-num-input written-fallback-hours-input"
            placeholder="10"
            value={maxWaitHours}
            onChange={(e) => onMaxWaitHoursChange(e.target.value)}
          />
        </Field>

        <Field
          label={t("written.fallback.policy.modeLabel", "降级执行模式")}
          hint={
            mode === "auto"
              ? isSecretary
                ? t(
                    "written.fallback.policy.modeAutoHintSecretary",
                    "超阈值时自动按备选链无损换代并延续上下文；备选全耗尽时暂停并告警。",
                  )
                : t(
                    "written.fallback.policy.modeAutoHint",
                    "超阈值时自动按备选链安全切换并延续上下文；备选全耗尽时停机告警。",
                  )
              : isSecretary
                ? t(
                    "written.fallback.policy.modePromptHintSecretary",
                    "超阈值时在秘书私聊与配置页顶部提示推荐备选并提供一键切换按钮，不擅自切人。",
                  )
                : t(
                    "written.fallback.policy.modePromptHint",
                    "超阈值时在群聊与成员状态卡提示推荐备选并提供一键切换按钮，不擅自切人。",
                  )
          }
        >
          <PaperSegmented<GroupFallbackMode>
            size="small"
            idPrefix={`${idPrefix}-fallback-mode`}
            ariaLabel={t("written.fallback.policy.modeLabel", "降级执行模式")}
            value={mode}
            onChange={onModeChange}
            options={[
              { value: "prompt", label: t("written.fallback.policy.modePrompt", "提示确认") },
              { value: "auto", label: t("written.fallback.policy.modeAuto", "自动降级") },
            ]}
          />
        </Field>
      </div>
    </div>
  );
}
