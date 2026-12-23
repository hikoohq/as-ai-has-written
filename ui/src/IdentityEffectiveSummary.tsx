import { useEffect } from "react";
import { CollapsibleDocBlock, StatusBadge, targetLabel, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { formatIdentityDisplayName } from "./identity-jump.js";
import { isIdentityItemPendingSetup } from "./pending-setup.js";
import type { IdentityOption } from "./types.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";

function resolveEffectiveCwd(workspaceRoot?: string, memberCwd?: string): string | null {
  const root = workspaceRoot?.trim();
  const rel = memberCwd?.trim();
  if (!root && !rel) return null;
  if (!rel || rel === ".") return root || ".";
  if (/^([a-zA-Z]:[\\/]|\/)/.test(rel)) return rel;
  if (!root) return rel;
  return `${root.replace(/[\\/]+$/, "")}/${rel.replace(/^\.[\\/]/, "")}`;
}

export interface IdentityEffectiveSummaryProps {
  identity:
    | Pick<
        IdentityOption,
        | "name"
        | "targetId"
        | "harnessId"
        | "model"
        | "gateway"
        | "gatewayName"
        | "reasoningEffort"
        | "systemPrompt"
        | "resolvedTools"
        | "pendingSetup"
        | "default"
        | "issues"
      >
    | null
    | undefined;
  workspaceRoot?: string;
  memberCwd?: string;
  showTools?: boolean;
  onViewIdentity?: () => void;
}

export function IdentityEffectiveSummary({
  identity,
  workspaceRoot,
  memberCwd,
  showTools = false,
  onViewIdentity,
}: IdentityEffectiveSummaryProps) {
  useUiLocale();
  const { identityDetailsLoading, identityDetailsError, ensureIdentityDetails } = useWrittenIdentityContext();
  const needsHeavyDetail = Boolean(identity && identity.resolvedTools === undefined && identity.systemPrompt === undefined);
  useEffect(() => {
    if (needsHeavyDetail && !identityDetailsError) void ensureIdentityDetails?.();
  }, [needsHeavyDetail, identityDetailsError, ensureIdentityDetails]);
  if (!identity) return null;

  const rawHarnessId = identity.targetId || identity.harnessId;
  const pendingSetup = isIdentityItemPendingSetup(identity);
  const harnessLabel = rawHarnessId
    ? targetLabel(rawHarnessId)
    : t("written.idSummary.harnessNone", "未指定引擎");
  const modelLabel = identity.model
    ? identity.reasoningEffort
      ? `${identity.model} (${identity.reasoningEffort})`
      : identity.model
    : t("written.idSummary.modelDefault", "跟随引擎默认");
  const gatewayLabel = identity.gatewayName || identity.gateway || t("written.idSummary.gatewayDirect", "引擎直连");
  const effectiveCwd = resolveEffectiveCwd(workspaceRoot, memberCwd);
  const promptText = identity.systemPrompt?.trim() ?? "";
  const builtInTools = showTools ? (identity.resolvedTools ?? []) : [];
  const detailLoading = Boolean(identityDetailsLoading && needsHeavyDetail);
  const detailFailed = Boolean(!detailLoading && identityDetailsError && needsHeavyDetail);

  return (
    <div className="written-id-summary" aria-label={t("written.idSummary.aria", "所选身份生效属性摘要")}>
      <div className="written-id-summary-row">
        <span className="written-id-summary-item">
          <span className="written-id-summary-k">{t("written.idSummary.harness", "AI 引擎")}</span>
          <span className="written-id-summary-v" title={rawHarnessId && rawHarnessId !== harnessLabel ? rawHarnessId : undefined}>
            {harnessLabel}
          </span>
          {pendingSetup && (
            <StatusBadge tone="waiting" plain>
              {t("written.pendingSetup.badge", "待配置")}
            </StatusBadge>
          )}
        </span>
        <span className="written-id-summary-item">
          <span className="written-id-summary-k">{t("written.idSummary.model", "模型")}</span>
          <span className="written-id-summary-v">{modelLabel}</span>
        </span>
        <span className="written-id-summary-item">
          <span className="written-id-summary-k">{t("written.idSummary.gateway", "网关")}</span>
          <span className="written-id-summary-v">{gatewayLabel}</span>
        </span>
        {onViewIdentity && (
          <button
            type="button"
            className="written-id-summary-jump"
            data-action="view-bound-identity"
            title={t("written.identityJump.viewNamed", "查看身份「{name}」", {
              name: formatIdentityDisplayName(identity.name),
            })}
            onClick={onViewIdentity}
          >
            {t("written.identityJump.view", "查看身份 ↗")}
          </button>
        )}
      </div>

      {effectiveCwd && (
        <div className="written-id-summary-cwd" title={effectiveCwd}>
          <span className="written-id-summary-k">{t("written.idSummary.cwd", "生效工作目录")}</span>
          <code className="written-id-summary-path">{effectiveCwd}</code>
        </div>
      )}

      {showTools && (
        <div className="written-id-summary-tools">
          <span className="written-id-summary-k">{t("written.idSummary.tools", "身份自带工具")}</span>
          {detailLoading ? (
            <span className="written-id-summary-muted" role="status">
              {t("written.idSummary.toolsLoading", "正在加载身份工具与提示词…")}
            </span>
          ) : detailFailed ? (
            <span className="written-id-summary-muted" role="alert" data-identity-details-error="true">
              {t("written.idSummary.detailsError", "身份工具与提示词加载失败（状态未知）")}
              {ensureIdentityDetails && (
                <button
                  type="button"
                  className="written-id-summary-jump"
                  data-action="retry-identity-details"
                  onClick={() => void ensureIdentityDetails({ force: true })}
                >
                  {t("written.idSummary.detailsRetry", "重试")}
                </button>
              )}
            </span>
          ) : builtInTools.length === 0 ? (
            <span className="written-id-summary-muted">{t("written.idSummary.toolsNone", "无额外自带工具")}</span>
          ) : (
            <div className="written-id-summary-tool-chips">
              {builtInTools.map((tool) => (
                <span key={`${tool.kind}:${tool.id}`} className="written-eff-tool-chip is-identity">
                  <span className="written-eff-tool-src">{t("written.idSummary.toolsSrc", "身份自带")}</span>
                  <span>
                    {tool.kind === "mcp" ? "MCP" : "Skill"} · {tool.name}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {!showTools && detailLoading && (
        <div className="written-id-summary-tools" role="status">
          <span className="written-id-summary-muted">
            {t("written.idSummary.promptLoading", "正在加载身份系统提示词…")}
          </span>
        </div>
      )}

      {!showTools && detailFailed && (
        <div className="written-id-summary-tools" role="alert" data-identity-details-error="true">
          <span className="written-id-summary-muted">
            {t("written.idSummary.detailsError", "身份工具与提示词加载失败（状态未知）")}
          </span>
          {ensureIdentityDetails && (
            <button
              type="button"
              className="written-id-summary-jump"
              data-action="retry-identity-details"
              onClick={() => void ensureIdentityDetails({ force: true })}
            >
              {t("written.idSummary.detailsRetry", "重试")}
            </button>
          )}
        </div>
      )}

      {promptText && (
        <CollapsibleDocBlock
          className="written-id-prompt-details"
          summary={t("written.idSummary.promptToggle", "查看身份系统提示词（只读 · {n} 字）", { n: promptText.length })}
          maxHeight={280}
        >
          <pre className="written-id-prompt-body">{promptText}</pre>
        </CollapsibleDocBlock>
      )}
    </div>
  );
}
