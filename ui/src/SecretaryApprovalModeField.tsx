import { useState } from "react";
import {
  ConfirmDialog,
  Field,
  HelpTip,
  Notice,
  PaperSegmented,
  PaperSelect,
  sound,
  useUiLocale,
  type PaperSelectOption,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { SecretaryApprovalMode } from "./types.js";

export interface ApprovalModeMeta {
  value: SecretaryApprovalMode;
  label: string;
  shortLabel: string;
  badge: string | null;
  hint: string;
  rank: number;
}

export const APPROVAL_MODE_OPTIONS: readonly ApprovalModeMeta[] = [
  {
    value: "manual",
    label: "每步需审批",
    shortLabel: "每步需审批",
    badge: null,
    hint: "发群消息、更新进展、建组、扩编审批、启停成员与重启应用均需您确认后再执行。",
    rank: 0,
  },
  {
    value: "auto-routine",
    label: "常规群务自动通过",
    shortLabel: "常规自动",
    badge: "常规自动",
    hint: "发群消息与更新进展栏自动通过并留痕；新建项目组、批准扩编、启停成员与重启应用仍需您确认。",
    rank: 1,
  },
  {
    value: "auto-all",
    label: "全部自动通过（高权限）",
    shortLabel: "全自动（高权限）",
    badge: "全自动",
    hint: "常规群务与新建项目组、批准扩编、启停成员、保存恢复上下文并重启应用均自动执行（仍限负责项目组，不删成员）。",
    rank: 2,
  },
];

export const APPROVAL_MODE_MAP: Record<SecretaryApprovalMode, ApprovalModeMeta> = {
  manual: APPROVAL_MODE_OPTIONS[0],
  "auto-routine": APPROVAL_MODE_OPTIONS[1],
  "auto-all": APPROVAL_MODE_OPTIONS[2],
};

export const APPROVAL_MODE_SELECT_OPTIONS: readonly SelectOptionItem[] = [
  {
    value: "manual",
    label: "每步需审批",
    description: "发群消息、更新进展与高危操作均需确认",
  },
  {
    value: "auto-routine",
    label: "常规自动",
    description: "发群消息与更新进展自动；建组/启停/重启仍需确认",
  },
  {
    value: "auto-all",
    label: "全自动（高权限）",
    description: "常规群务与建组、扩编审批、启停成员、重启均自动",
  },
];

export function resolveSecretaryApprovalMode(
  source: { approvalMode?: SecretaryApprovalMode; autonomousGroupControl?: boolean } | null | undefined,
): SecretaryApprovalMode {
  if (source?.approvalMode === "manual" || source?.approvalMode === "auto-routine" || source?.approvalMode === "auto-all") {
    return source.approvalMode;
  }
  return source?.autonomousGroupControl === true ? "auto-all" : "manual";
}

export function approvalModeBadge(
  source: { approvalMode?: SecretaryApprovalMode; autonomousGroupControl?: boolean } | null | undefined,
): string | null {
  return APPROVAL_MODE_MAP[resolveSecretaryApprovalMode(source)].badge;
}

export function isWideningApprovalMode(from: SecretaryApprovalMode, to: SecretaryApprovalMode): boolean {
  return APPROVAL_MODE_MAP[to].rank > APPROVAL_MODE_MAP[from].rank;
}

export function SecretaryAutoAllConfirmDialog({
  open,
  busy = false,
  isChief = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  busy?: boolean;
  isChief?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useUiLocale();
  return (
    <ConfirmDialog
      open={open}
      danger
      busy={busy}
      title={t("written.sec.approvalMode.confirmTitle", "开启「全部自动通过（高权限）」？")}
      text={
        isChief
          ? t(
              "written.sec.approvalMode.chiefConfirmText",
              "开启后，秘书长可在已开启的权限域内免人工确认管理本应用与全体秘书（含调整权限、启停、移交与自删）；后台巡检禁高危，仍永久禁止读取明文凭据与审批自批。调宽审批模式仅对后续新提案生效，不会自动放行待审批队列中的历史草稿。",
            )
          : t(
              "written.sec.approvalMode.confirmText",
              "开启后，秘书可在已开启的权限域内免人工确认执行常规与高影响写操作（仍永久禁止读取明文凭据、修改权限开关及管理其他秘书）。调宽审批模式仅对后续新提案生效，不会自动放行待审批队列中的历史草稿。",
            )
      }
      confirmLabel={t("written.sec.approvalMode.confirmOk", "确认开启高权限")}
      cancelLabel={t("written.sec.approvalMode.confirmCancel", "暂不开启")}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export function SecretaryApprovalModeField({
  value,
  effectiveValue,
  isChief = false,
  onChange,
  disabled = false,
  idPrefix = "sec-approval",
}: {
  value: SecretaryApprovalMode;
  effectiveValue?: SecretaryApprovalMode;
  isChief?: boolean;
  onChange: (next: SecretaryApprovalMode) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  useUiLocale();
  const [confirmAutoAll, setConfirmAutoAll] = useState(false);
  const current = APPROVAL_MODE_MAP[value];
  const effective = effectiveValue ?? value;
  const effectiveMeta = APPROVAL_MODE_MAP[effective];
  const currentLabel = t(`written.sec.approvalMode.${value}.label`, current.label);
  const currentHint =
    isChief && value === "auto-all"
      ? t(
          "written.sec.approvalMode.auto-all.chiefHint",
          "秘书长在「全部自动通过」下可免确认管理本应用与全体秘书（含自管理与自删）；后台巡检禁高危，明文凭据读取、审批自批与宿主底层协议永久禁止。",
        )
      : t(`written.sec.approvalMode.${value}.hint`, current.hint);
  const effectiveLabel = t(`written.sec.approvalMode.${effective}.label`, effectiveMeta.label);
  const hasPendingChange = effective !== value;
  const showHighRiskNotice = value === "auto-all" || effective === "auto-all";

  const handleSelect = (next: SecretaryApprovalMode) => {
    if (disabled || next === value) return;
    if (next === "auto-all" && effective !== "auto-all") {
      setConfirmAutoAll(true);
      return;
    }
    sound.play("knock");
    onChange(next);
  };

  const approvalTip = t(
    "written.tip.sec.approvalMode",
    "每步需审批：所有写操作均需确认；常规自动：群消息与进展自动放行；全自动（高权限）：已授权域内免确认执行（凭据与审批自批永久禁止）。",
  );
  const pendingHint = hasPendingChange
    ? t("written.sec.approvalMode.pendingShort", "当前生效：{effective}，保存后切为「{next}」。", {
        effective: effectiveLabel,
        next: currentLabel,
      })
    : undefined;

  const warnTitle =
    effective === "auto-all" && value !== "auto-all"
      ? t("written.sec.approvalMode.warnActive", "当前实际生效仍为：全部自动通过（高权限）")
      : value === "auto-all" && effective !== "auto-all"
        ? t("written.sec.approvalMode.warnPending", "高权限模式：全部自动通过（待保存生效）")
        : t("written.sec.approvalMode.warnTitle", "高权限模式：全部自动通过");

  const warnText =
    effective === "auto-all" && value !== "auto-all"
      ? t(
          "written.sec.approvalMode.warnDraftText",
          "已将草稿选为「{next}」，但尚未保存；在您点击保存前，秘书仍按「全部自动通过（高权限）」免人工审批执行高影响操作。",
          { next: currentLabel },
        )
      : isChief
        ? t(
            "written.sec.approvalMode.chiefWarnText",
            "秘书长可在已开启权限域内免人工审批执行常规与高影响写操作（含管理其他秘书与自管理/自删）；后台巡检禁高危，明文凭据读取、审批自批与宿主底层协议永久禁止，调宽仅对后续新提案生效。",
          )
        : t(
            "written.sec.approvalMode.warnText",
            "普通秘书可在已开启权限域内免人工审批执行常规与高影响写操作；明文凭据、权限开关、审批模式与他秘管理永久锁定，调宽仅对后续新提案生效。",
          );

  return (
    <div
      className="written-sec-approval-field"
      data-approval-mode={value}
      data-effective-approval-mode={effective}
    >
      <Field
        label={t("written.sec.approvalMode.label", "审批模式")}
        helpTip={<HelpTip fieldLabel={t("written.sec.approvalMode.label", "审批模式")} content={approvalTip} />}
        hint={pendingHint}
      >
        <PaperSegmented<SecretaryApprovalMode>
          role="radiogroup"
          fullWidth
          overflow="wrap"
          disabled={disabled}
          idPrefix={idPrefix}
          ariaLabel={t("written.sec.approvalMode.aria", "秘书审批模式")}
          value={value}
          onChange={handleSelect}
          options={APPROVAL_MODE_OPTIONS.map((option) => ({
            value: option.value,
            label: t(`written.sec.approvalMode.${option.value}.label`, option.label),
            tone: option.value === "auto-all" ? "danger" : "default",
          }))}
        />
      </Field>

      {showHighRiskNotice && <Notice tone="warn" title={warnTitle} text={warnText} />}

      <SecretaryAutoAllConfirmDialog
        open={confirmAutoAll}
        isChief={isChief}
        onConfirm={() => {
          setConfirmAutoAll(false);
          sound.play("knock");
          onChange("auto-all");
        }}
        onCancel={() => setConfirmAutoAll(false)}
      />
    </div>
  );
}

export function resolveSecretaryDispatchOnly(
  source: { dispatchOnly?: boolean } | null | undefined,
): boolean {
  return source?.dispatchOnly !== false;
}

export function SecretaryDispatchOnlyField({
  id,
  checked,
  onChange,
  disabled = false,
  showSessionResetHint = false,
}: {
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  showSessionResetHint?: boolean;
}) {
  useUiLocale();
  const title = t("written.sec.dispatchOnly.title", "统筹派发模式");
  const tip = showSessionResetHint
    ? t(
        "written.sec.dispatchOnly.subEdit",
        "开启后专注需求澄清、派发项目组与验收，不亲自改业务代码；关闭后允许按需直接动手。修改保存后将重建当前会话。",
      )
    : t(
        "written.sec.dispatchOnly.sub",
        "开启后专注需求澄清、派发项目组与验收，不亲自改业务代码；关闭后允许按需直接动手。",
      );

  return (
    <div
      className={`written-lead-control-tile${checked ? " is-on" : ""}${disabled ? " is-disabled" : ""}`}
      data-secretary-dispatch-only={checked ? "true" : "false"}
    >
      <label className="written-lead-control-label" htmlFor={id}>
        <span className="wsc-perm-switch">
          <input
            id={id}
            type="checkbox"
            role="switch"
            className="wsc-perm-switch-input"
            checked={checked}
            disabled={disabled}
            aria-label={title}
            onChange={(e) => {
              if (disabled) return;
              sound.play("knock");
              onChange(e.target.checked);
            }}
          />
          <span className="wsc-perm-switch-track" aria-hidden="true">
            <span className="wsc-perm-switch-thumb" />
          </span>
        </span>
        <span className="written-lead-control-copy">
          <span className="written-lead-control-title">{title}</span>
        </span>
      </label>
      <HelpTip fieldLabel={title} content={tip} />
    </div>
  );
}

export const PATROL_INTERVAL_OPTIONS: readonly PaperSelectOption[] = [
  { value: "0", label: "关闭（默认）" },
  { value: "5", label: "每 5 分钟" },
  { value: "10", label: "每 10 分钟" },
  { value: "15", label: "每 15 分钟" },
  { value: "30", label: "每 30 分钟" },
  { value: "60", label: "每 60 分钟" },
];

export function SecretaryPatrolIntervalField({
  value,
  approvalMode,
  onChange,
  disabled = false,
}: {
  value: number;
  approvalMode: SecretaryApprovalMode;
  onChange: (minutes: number) => void;
  disabled?: boolean;
}) {
  useUiLocale();
  const normalized = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const baseOptions: PaperSelectOption[] = [
    { value: "0", label: t("written.sec.patrol.off", "关闭（默认）") },
    { value: "5", label: t("written.sec.patrol.everyMin", "每 {m} 分钟", { m: 5 }) },
    { value: "10", label: t("written.sec.patrol.everyMin", "每 {m} 分钟", { m: 10 }) },
    { value: "15", label: t("written.sec.patrol.everyMin", "每 {m} 分钟", { m: 15 }) },
    { value: "30", label: t("written.sec.patrol.everyMin", "每 {m} 分钟", { m: 30 }) },
    { value: "60", label: t("written.sec.patrol.everyMin", "每 {m} 分钟", { m: 60 }) },
  ];
  const options: PaperSelectOption[] = baseOptions.some((opt) => opt.value === String(normalized))
    ? baseOptions
    : [...baseOptions, { value: String(normalized), label: t("written.sec.patrol.everyMin", "每 {m} 分钟", { m: normalized }) }];
  const modeHint =
    approvalMode === "auto-all"
      ? t(
          "written.sec.patrol.hintAutoAll",
          "当前为「全部自动通过」，巡检发现停用滞留或异常时可直接拉起成员、发催单并推进下一步，重大拍板仍上报。",
        )
      : approvalMode === "auto-routine"
        ? t(
            "written.sec.patrol.hintAutoRoutine",
            "当前为「常规群务自动通过」，巡检可自动发催单群消息与更新进展；拉起成员与扩编仍走审批卡片。",
          )
        : t(
            "written.sec.patrol.hintManual",
            "当前为「每步需审批」，巡检发现卡点或新进展后仅起草建议与审批卡片，等待您确认。",
          );
  const label = t("written.sec.patrol.label", "自主巡检间隔");
  const patrolTip = t(
    "written.sec.patrol.hint",
    "到点先做零 Token 本地扫描名下活跃项目组（无变化、无滞留、无异常不触发会话）；{modeHint}",
    { modeHint },
  );

  return (
    <Field
      label={label}
      helpTip={<HelpTip fieldLabel={label} content={patrolTip} />}
    >
      <PaperSelect
        size="small"
        label={label}
        hideLabel
        allowEmpty={false}
        disabled={disabled}
        options={options}
        values={[String(normalized)]}
        onChange={(vals) => {
          const parsed = Number(vals[0] ?? "0");
          onChange(Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
        }}
      />
    </Field>
  );
}
