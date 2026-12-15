import {
  Button,
  MarkdownContent,
  Notice,
  StatusBadge,
  useUiLocale,
  type FileLinkTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { resolveHistoricalSubagentStatus } from "./relay-presentation.js";
import { AvatarBadge } from "./v21-widgets.js";
import {
  encodeSecretaryIdentityKey,
  formatTime,
  Icon,
  type RelaySubagentRun,
  type StandardIdentityItem,
} from "./types.js";

export interface RelaySubagentCardProps {
  subagent: RelaySubagentRun;
  identities: readonly StandardIdentityItem[];
  onOpenWorkspaceBranches: (workspaceId: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
}

/** Stateless read-only card for legacy subagent history (zero RPC, zero active controls). */
export function RelaySubagentCard({
  subagent,
  identities,
  onOpenWorkspaceBranches,
  onFileLink,
  onExternalLink,
}: RelaySubagentCardProps) {
  useUiLocale();
  const statusMeta = resolveHistoricalSubagentStatus(subagent.status);
  const identityKey = encodeSecretaryIdentityKey(subagent.identityRef);
  const matchedIdentity = identities.find((item) => item.id === identityKey);
  const changedFiles = Array.isArray(subagent.changedFiles) ? subagent.changedFiles : [];
  const changedCount = changedFiles.length;
  const previewText = subagent.error || subagent.summary || subagent.task || "";
  const showWorktreeLink = subagent.mode === "worktree" && subagent.cleanupStatus !== "cleaned";

  return (
    <details
      className="relay-subagent-card"
      data-subagent-id={subagent.id}
      data-scroll-anchor={`sub:${subagent.id}`}
      data-status={statusMeta.tone}
    >
      <summary className="relay-subagent-head">
        <span className="relay-subagent-head-row">
          <span className="relay-subagent-head-main">
            <AvatarBadge
              src={matchedIdentity?.avatar}
              name={subagent.displayName}
              size="xs"
              tone="gold"
            />
            <span className="relay-subagent-role">{subagent.role}</span>
            <span className="relay-subagent-identity">{subagent.displayName}</span>
            {subagent.targetId && <span className="relay-meta-chip">{subagent.targetId}</span>}
            <span className={`relay-meta-chip${subagent.mode === "worktree" ? " is-worktree" : ""}`}>
              {subagent.mode === "worktree" ? (
                <>
                  <Icon name="branch" className="icon relay-chip-icon" />
                  <span>
                    Worktree{subagent.repoId ? ` · ${subagent.repoId}` : ""}
                    {subagent.branch ? `@${subagent.branch}` : ""}
                  </span>
                </>
              ) : (
                t("written.relay.subagent.modeReadonly", "只读模式")
              )}
            </span>
            {changedCount > 0 && (
              <span className="relay-meta-chip">
                {t("written.relay.subagent.changedFilesCount", "{count} 改动", { count: changedCount })}
              </span>
            )}
          </span>
          <span className="relay-subagent-head-end">
            <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
            {subagent.updatedAt && <span className="relay-subagent-time">{formatTime(subagent.updatedAt)}</span>}
            <Icon name="chevron-down" className="icon relay-chevron" />
          </span>
        </span>
        {previewText && <span className="relay-subagent-preview">{previewText}</span>}
      </summary>

      <div className="relay-subagent-body">
        {subagent.task && (
          <div className="relay-subagent-section">
            <span className="relay-subagent-label">{t("written.relay.subagent.taskLabel", "派发任务")}</span>
            <p className="relay-subagent-task sp-selectable">{subagent.task}</p>
          </div>
        )}

        {subagent.mode === "worktree" && subagent.worktreePath && (
          <div className="relay-subagent-section">
            <span className="relay-subagent-label">
              {t("written.relay.subagent.worktreePathLabel", "隔离工作树路径")}
            </span>
            <code className="relay-subagent-path">{subagent.worktreePath}</code>
          </div>
        )}

        {subagent.summary && (
          <div className="relay-subagent-section">
            <span className="relay-subagent-label">{t("written.relay.subagent.reportLabel", "最终报告")}</span>
            <MarkdownContent
              text={subagent.summary}
              variant="chat"
              className="relay-subagent-summary spt-text"
              onFileLink={onFileLink}
              onExternalLink={onExternalLink}
            />
          </div>
        )}

        {subagent.error && <Notice tone="error" text={subagent.error} />}

        {changedCount > 0 && (
          <div className="relay-subagent-section">
            <span className="relay-subagent-label">
              {t("written.relay.subagent.changedFilesLabel", "改动文件（{count}）", { count: changedCount })}
            </span>
            <div className="relay-files-list">
              {changedFiles.map((file) => (
                <code key={file} className="relay-file-chip">
                  {file}
                </code>
              ))}
            </div>
          </div>
        )}

        {showWorktreeLink && (
          <div className="relay-subagent-actions">
            <Button
              size="small"
              variant="quiet"
              onClick={() => onOpenWorkspaceBranches(subagent.workspaceId)}
            >
              <Icon name="branch" />
              <span>{t("written.relay.subagent.viewInLibrary", "前往友AI之馆查看")}</span>
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}
