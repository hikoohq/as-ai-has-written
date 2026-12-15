import { useState } from "react";
import { isHistorianFeatureEnabled, type HistorianFeatureMode } from "@hikoo-core/ai-law-contracts";
import { Button, ConfirmDialog, PaperTooltip, sound, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  DEFAULT_SECRETARY_PERMISSIONS,
  SCOPED_SECRETARY_DOMAINS,
  SECRETARY_PERMISSION_DOMAINS,
  type SecretaryApprovalMode,
  type SecretaryPermissionDomain,
  type SecretaryPermissions,
} from "./types.js";

const DOMAIN_FALLBACKS: Record<SecretaryPermissionDomain, { title: string; sub: string; tip: string }> = {
  selfAndPreferences: {
    title: "秘书管理与应用偏好",
    sub: "管理全部秘书、自删与应用偏好",
    tip: "覆盖：全体秘书的创建、配置（含权限/审批/身份/启停）、会话控制、移交与自删，以及应用偏好、开机自启与侧栏列表偏好（审批自批与明文凭据永久禁止）。",
  },
  groupOperations: {
    title: "项目组与成员协作",
    sub: "群聊、成员启停、进展与建组",
    tip: "覆盖：既有 13 项群务工具、项目组增删改、组织架构、消息与任务进展、成员启停/重开、项目组模板、接力会话与应用重启。",
  },
  knowledgeAndArchive: {
    title: "忆庭归档与会话回响",
    sub: "知识提炼、回响检索与索引",
    tip: "覆盖：忆庭配置/知识库/提炼任务、AI的回响（echoes-of-ai）会话检索、索引同步、元数据与会话续接。",
  },
  workspaceAndRepos: {
    title: "工作区与代码仓",
    sub: "工作区、Git 分支与工作树",
    tip: "覆盖：友AI之馆（library-of-ai）工作区创建/克隆/导出/清理/注销、Git 分支与 worktree 管理。",
  },
  aiInfraAndTooling: {
    title: "身份、引擎、网关与工具",
    sub: "身份、AI 引擎、网关与 MCP",
    tip: "覆盖：命途身份、AI 引擎注册、万径通网关/路由/用量、AI之手技能与 MCP 管理（永久禁止读出 Vault 明文凭据）。",
  },
  channelsAndPlugins: {
    title: "外部渠道与插件生态",
    sub: "外部渠道账号与宿主插件启停",
    tip: "覆盖：外部渠道账号配置/配对/绑定/测试发送（禁读密文）、宿主插件启停与回滚（禁停秘书插件防自锁）、市场检查与 Host MCP 重载。",
  },
};

export function secretaryDomainLabel(
  domain: SecretaryPermissionDomain,
  historianMode?: HistorianFeatureMode,
): string {
  if (domain === "knowledgeAndArchive" && !isHistorianFeatureEnabled(historianMode)) {
    return t("written.sec.domain.knowledgeAndArchive.echoesOnlyTitle", "会话回响");
  }
  return t(`written.sec.domain.${domain}.title`, DOMAIN_FALLBACKS[domain].title);
}

export function secretaryPermissionsEqual(a: SecretaryPermissions, b: SecretaryPermissions): boolean {
  return SECRETARY_PERMISSION_DOMAINS.every((domain) => a[domain] === b[domain]);
}

function LockIcon() {
  return (
    <svg
      className="wsc-perms-lock-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.2" y="7.2" width="9.6" height="6.8" rx="1.6" />
      <path d="M5.4 7.2V5.1a2.6 2.6 0 0 1 5.2 0v2.1" />
    </svg>
  );
}

function ChiefShieldIcon() {
  return (
    <svg
      className="wsc-perms-lock-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2 13 4.2v3.7c0 3.1-2.1 5.2-5 6.1-2.9-.9-5-3-5-6.1V4.2L8 2.2Z" />
      <path d="M5.8 8.1 7.3 9.6l3-3.1" />
    </svg>
  );
}

export interface SecretaryPermissionsFieldProps {
  value: SecretaryPermissions;
  approvalMode: SecretaryApprovalMode;
  onChange: (next: SecretaryPermissions) => void;
  disabled?: boolean;
  isChief?: boolean;
  onPromoteToChief?: () => void;
}

export function SecretaryPermissionsField({
  value,
  approvalMode,
  onChange,
  disabled = false,
  isChief = true,
  onPromoteToChief,
}: SecretaryPermissionsFieldProps) {
  useUiLocale();
  const [confirmAll, setConfirmAll] = useState(false);

  const visibleDomains = isChief ? SECRETARY_PERMISSION_DOMAINS : SCOPED_SECRETARY_DOMAINS;
  const enabledCount = visibleDomains.filter((domain) => value[domain]).length;
  const allEnabled = enabledCount === visibleDomains.length;
  const isDefault = visibleDomains.every((domain) => value[domain] === DEFAULT_SECRETARY_PERMISSIONS[domain]);

  const applyAllEnabled = () => {
    sound.play("knock");
    const next = { ...value };
    for (const domain of visibleDomains) next[domain] = true;
    onChange(next);
  };

  const handleEnableAll = () => {
    if (disabled || allEnabled) return;
    if (isChief && approvalMode === "auto-all") {
      setConfirmAll(true);
      return;
    }
    applyAllEnabled();
  };

  const handleResetDefault = () => {
    if (disabled || isDefault) return;
    sound.play("knock");
    const next = { ...value };
    for (const domain of visibleDomains) next[domain] = DEFAULT_SECRETARY_PERMISSIONS[domain];
    onChange(next);
  };

  const toggleDomain = (domain: SecretaryPermissionDomain, checked: boolean) => {
    if (disabled) return;
    sound.play("knock");
    onChange({ ...value, [domain]: checked });
  };

  return (
    <div className="wsc-perms-wrap" data-wsc-permissions="" data-is-chief={isChief ? "true" : "false"}>
      <div className="wsc-perms-bar">
        <span className="wsc-perms-count">
          {t("written.sec.perms.enabledCount", "已开启 {enabled} / {total} 个域", {
            enabled: enabledCount,
            total: visibleDomains.length,
          })}
        </span>
        <div className="wsc-perms-actions">
          <Button
            size="small"
            variant="quiet"
            type="button"
            disabled={disabled || allEnabled}
            onClick={handleEnableAll}
          >
            {t("written.sec.perms.enableAll", "全部开启")}
          </Button>
          <Button
            size="small"
            variant="quiet"
            type="button"
            disabled={disabled || isDefault}
            onClick={handleResetDefault}
          >
            {t("written.sec.perms.resetDefault", "恢复默认")}
          </Button>
        </div>
      </div>

      <div
        className={`wsc-perms-lock${isChief ? " is-chief" : ""}`}
        role="note"
        data-perms-governance-note={isChief ? "chief" : "scoped"}
      >
        {isChief ? <ChiefShieldIcon /> : <LockIcon />}
        <span className="wsc-perms-lock-copy">
          {isChief
            ? t(
                "written.sec.perms.chiefNote",
                "秘书长拥有本应用全部管理权限（含其他秘书管理与自管理，受下方已开启权限域、审批模式与前台回合约束）；明文凭据读取、审批自批与宿主底层协议永久禁止。",
              )
            : t(
                "written.sec.perms.lockNote",
                "仅您或秘书长可调整权限开关与审批级别；普通秘书永远无法自行开启被关闭的权限、提权或管理其他秘书。",
              )}
        </span>
      </div>

      <div
        className="wsc-perms-grid"
        role="group"
        aria-label={t("written.sec.perms.gridAria", "秘书分域权限开关")}
      >
        {visibleDomains.map((domain) => {
          const checked = value[domain];
          const fb = DOMAIN_FALLBACKS[domain];
          const scopedSelf = !isChief && domain === "selfAndPreferences";
          const echoesOnlyDomain = domain === "knowledgeAndArchive" && !isHistorianFeatureEnabled();
          const title = scopedSelf
            ? t("written.sec.domain.selfAndPreferences.scopedTitle", "自身设定")
            : echoesOnlyDomain
              ? t("written.sec.domain.knowledgeAndArchive.echoesOnlyTitle", "会话回响")
              : t(`written.sec.domain.${domain}.title`, fb.title);
          const sub = scopedSelf
            ? t("written.sec.domain.selfAndPreferences.scopedSub", "改巡检间隔与简介")
            : echoesOnlyDomain
              ? t("written.sec.domain.knowledgeAndArchive.echoesOnlySub", "回响检索、索引同步与续接")
              : t(`written.sec.domain.${domain}.sub`, fb.sub);
          const tip = scopedSelf
            ? t(
                "written.sec.domain.selfAndPreferences.scopedTip",
                "覆盖：秘书自身简介、头像、巡检间隔、SOUL 与标签（全局应用偏好与秘书管理仅对唯一秘书长开放，普通秘书无法自行修改权限开关与审批级别）。",
              )
            : echoesOnlyDomain
              ? t(
                  "written.sec.domain.knowledgeAndArchive.echoesOnlyTip",
                  "覆盖：AI的回响（echoes-of-ai）会话检索、索引同步、元数据与会话续接。",
                )
              : t(`written.sec.domain.${domain}.tip`, fb.tip);

          return (
            <PaperTooltip key={domain} label={tip} placement="top" className="wsc-perm-tip">
              <label
                className={`wsc-perm-tile${checked ? " is-on" : ""}${disabled ? " is-disabled" : ""}`}
                data-perm-domain={domain}
                data-checked={checked ? "true" : "false"}
              >
                <span className="wsc-perm-switch">
                  <input
                    type="checkbox"
                    role="switch"
                    className="wsc-perm-switch-input"
                    checked={checked}
                    disabled={disabled}
                    aria-label={title}
                    onChange={(e) => toggleDomain(domain, e.target.checked)}
                  />
                  <span className="wsc-perm-switch-track" aria-hidden="true">
                    <span className="wsc-perm-switch-thumb" />
                  </span>
                </span>
                <span className="wsc-perm-copy">
                  <span className="wsc-perm-title">{title}</span>
                  <span className="wsc-perm-sub">{sub}</span>
                </span>
              </label>
            </PaperTooltip>
          );
        })}
      </div>

      {!isChief && (
        <div className="wsc-perms-chief-note" role="note" data-scoped-chief-note="">
          <span className="wsc-perms-chief-note-text">
            {isHistorianFeatureEnabled()
              ? t(
                  "written.sec.chief.scopedNote",
                  "普通秘书仅管理自身设定、名下项目组与本组忆庭/回响；工作区、AI 基建与外部渠道/插件等 3 个全局域及全局设置仅对唯一「秘书长」开放。",
                )
              : t(
                  "written.sec.chief.scopedNoteEchoesOnly",
                  "普通秘书仅管理自身设定、名下项目组与本组回响；工作区、AI 基建与外部渠道/插件等 3 个全局域及全局设置仅对唯一「秘书长」开放。",
                )}
          </span>
          {onPromoteToChief && (
            <Button size="small" variant="quiet" type="button" onClick={onPromoteToChief}>
              {t("written.sec.chief.makeBtn", "设为秘书长")}
            </Button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmAll}
        danger
        title={t("written.sec.perms.confirmAllTitle", "在「全部自动通过」下开启全部 6 个权限域？")}
        text={t(
          "written.sec.perms.confirmAllText",
          "当前审批模式为「全部自动通过（高权限）」。开启全部 6 个权限域并保存后，秘书长将可免确认跨工作区、身份、网关、工具、渠道、插件及全体秘书直接执行高影响写操作（后台巡检禁高危，仍永久禁止读取明文凭据及审批自批）。",
        )}
        confirmLabel={t("written.sec.perms.confirmAllOk", "确认全部开启")}
        cancelLabel={t("written.action.cancel", "取消")}
        onConfirm={() => {
          setConfirmAll(false);
          applyAllEnabled();
        }}
        onCancel={() => setConfirmAll(false)}
      />
    </div>
  );
}
