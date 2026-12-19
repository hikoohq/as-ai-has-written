import { useEffect, useState } from "react";
import { Button } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  readSecretaryGroupsCollapsed,
  resolveArchivedVisibility,
  writeSecretaryGroupsCollapsed,
  type ManagedGroupEntry,
  type PartitionedManagedGroups,
} from "./secretary-managed-groups.js";
import type { GroupSummary } from "./types.js";

export interface SecretaryManagedGroupsBarProps {
  secretaryId: string;
  partitioned: PartitionedManagedGroups<GroupSummary>;
  onOpenWorkspace: (workspaceId: string) => void;
  onOpenSecretaryConfig: (secretaryId: string) => void;
}

function FoldChevron({ open }: { open: boolean }) {
  return (
    <svg
      className="written-sec-groups-chevron"
      data-open={open ? "true" : "false"}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6.5L8 10.5L12 6.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function SecretaryManagedGroupsBar({
  secretaryId,
  partitioned,
  onOpenWorkspace,
  onOpenSecretaryConfig,
}: SecretaryManagedGroupsBarProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => readSecretaryGroupsCollapsed());
  const [showArchived, setShowArchived] = useState<boolean>(false);

  useEffect(() => {
    setShowArchived(false);
  }, [secretaryId]);

  if (partitioned.totalCount === 0) return null;

  const expanded = !collapsed;
  const archivedState = resolveArchivedVisibility(
    partitioned.activeCount,
    partitioned.archivedCount,
    showArchived,
  );
  const panelId = "secretary-managed-groups-panel";

  const summaryText =
    partitioned.archivedCount > 0
      ? t("written.sec.groups.summaryMixed", "负责项目组（活跃 {active} / 共 {total}）", {
          active: partitioned.activeCount,
          total: partitioned.totalCount,
        })
      : t("written.sec.groups.summaryAllActive", "负责项目组（{total}）", {
          total: partitioned.totalCount,
        });

  const handleToggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      writeSecretaryGroupsCollapsed(next);
      return next;
    });
  };

  const renderChip = (entry: ManagedGroupEntry<GroupSummary>) => {
    const { group: g, role, lifecycle } = entry;
    const isCo = role === "co";
    const isArchived = lifecycle !== "active";
    const roleFull = isCo
      ? t("written.sec.role.segCo", "副秘书")
      : t("written.sec.role.segPrimary", "主秘书");
    const statusLabel =
      lifecycle === "paused"
        ? t("written.sec.groups.statusPaused", "暂停")
        : lifecycle === "archived"
          ? t("written.sec.groups.statusArchived", "已归档")
          : lifecycle === "completed"
            ? t("written.sec.groups.statusCompleted", "完成")
            : "";
    const chipTitle = statusLabel
      ? t("written.sec.groups.chipTitleWithStatus", "{name}（{role} · {status}）", {
          name: g.name,
          role: roleFull,
          status: statusLabel,
        })
      : t("written.sec.groups.chipTitle", "{name}（{role}）", {
          name: g.name,
          role: roleFull,
        });

    return (
      <button
        key={g.workspaceId}
        type="button"
        className={`written-sec-group-chip${isArchived ? " is-archived" : ""}`}
        data-managed-ws={g.workspaceId}
        data-sec-role={role}
        data-group-lifecycle={lifecycle}
        title={chipTitle}
        onClick={() => onOpenWorkspace(g.workspaceId)}
      >
        <span className={`written-sec-group-role is-${role}`}>
          {isCo
            ? t("written.sec.role.coShort", "副")
            : t("written.sec.role.primaryShort", "主")}
        </span>
        <span className="written-sec-group-chip-name">{g.name}</span>
        {isArchived && <span className="written-sec-group-chip-meta">{statusLabel}</span>}
      </button>
    );
  };

  return (
    <div
      className="written-sec-groups-bar"
      id="secretary-managed-groups"
      data-open={expanded ? "true" : "false"}
    >
      <div className="written-sec-groups-head">
        <button
          type="button"
          className="written-sec-groups-trigger"
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={handleToggleCollapsed}
        >
          <span className="written-sec-groups-label" title={summaryText}>
            {summaryText}
          </span>
          <span className="written-sec-groups-sep" aria-hidden="true">·</span>
          <span className="written-sec-groups-cue">
            <span>
              {expanded
                ? t("written.sec.groups.collapse", "收起")
                : t("written.sec.groups.expand", "展开")}
            </span>
            <FoldChevron open={expanded} />
          </span>
        </button>

        <Button
          size="small"
          variant="quiet"
          className="written-sec-groups-manage-btn"
          onClick={() => onOpenSecretaryConfig(secretaryId)}
        >
          <span>{t("written.sec.groups.manage", "管理")}</span>
        </Button>
      </div>

      {expanded && (
        <div id={panelId} className="written-sec-groups-panel">
          {partitioned.active.length > 0 && (
            <div className="written-sec-groups-list" data-sec-groups-bucket="active">
              {partitioned.active.map(renderChip)}
            </div>
          )}

          {archivedState.showArchivedToggle && (
            <div className="written-sec-groups-archived-row">
              <button
                type="button"
                className="written-sec-groups-archived-toggle"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((prev) => !prev)}
              >
                <span>
                  {showArchived
                    ? t("written.sec.groups.archivedHide", "已暂停/已完成/已归档（{count}）· 收起", {
                        count: partitioned.archivedCount,
                      })
                    : t("written.sec.groups.archivedShow", "已暂停/已完成/已归档（{count}）· 显示", {
                        count: partitioned.archivedCount,
                      })}
                </span>
                <FoldChevron open={showArchived} />
              </button>
            </div>
          )}

          {archivedState.archivedVisible && (
            <div
              className="written-sec-groups-list is-archived-list"
              data-sec-groups-bucket="archived"
            >
              {partitioned.archived.map(renderChip)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
