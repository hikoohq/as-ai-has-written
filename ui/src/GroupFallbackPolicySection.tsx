import { Field, HelpTip, PaperSegmented, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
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
  maxWaitError,
  onMaxWaitHoursChange,
  onModeChange,
}: GroupFallbackPolicySectionProps) {
  useUiLocale();
  const hoursId = `${idPrefix}-fallback-hours`;

  return (
    <div className="written-fallback-policy">
      <div className="written-fallback-policy-head">
        <div className="written-fallback-policy-title">
          {t("written.fallback.policy.title", "身份降级策略")}
        </div>
      </div>

      <div className="sp-form-row written-fallback-policy-row">
        <Field
          label={t("written.fallback.policy.maxWaitLabelShort", "降级等待上限 (时)")}
          helpTip={
            <HelpTip
              fieldLabel={t("written.fallback.policy.maxWaitLabelShort", "降级等待上限 (时)")}
              content={t(
                "written.tip.group.fallbackWait",
                "预计恢复等待超阈值时触发降级；默认 10 小时（0–720），填 0 表示遇阻断立即切换。",
              )}
            />
          }
          htmlFor={hoursId}
          reserveMessageSlot
          error={maxWaitError}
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
          helpTip={
            <HelpTip
              fieldLabel={t("written.fallback.policy.modeLabel", "降级执行模式")}
              content={t(
                "written.tip.group.fallbackMode",
                "提示确认：仅通知并提供一键切换；自动降级：超阈值后按备选链自动换代续跑。",
              )}
            />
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
