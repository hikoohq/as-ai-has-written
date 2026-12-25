import { memo, useRef, useState } from "react";
import { Button, permissionModeLabel, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { BoundaryApprovalRecord } from "./types.js";

export interface GroupBoundaryBannerProps {
  items: readonly BoundaryApprovalRecord[];
  memberNames: ReadonlyMap<string, string>;
  onDecide: (approvalId: string, decision: "approve" | "reject") => Promise<void> | void;
}

export function formatBoundaryGrantTags(
  record: BoundaryApprovalRecord,
  memberNames: ReadonlyMap<string, string>,
): string[] {
  const tags: string[] = [];
  const { grants } = record;
  if (grants.fileScope === "full-machine") {
    tags.push(t("written.boundary.grantFullMachine", "允许整机文件"));
  } else if (grants.fileScope === "workspace-plus" && !grants.extraWritePaths?.length) {
    tags.push(t("written.boundary.grantWorkspacePlus", "工作区 + 指定目录"));
  }
  for (const dir of grants.extraWritePaths ?? []) {
    tags.push(t("written.boundary.grantExtraDir", "额外目录：{path}", { path: dir }));
  }
  if (grants.localPortMode === "all-local") {
    tags.push(t("written.boundary.grantAllLocalPorts", "放开全部本机端口"));
  }
  for (const port of grants.allowedLocalPorts ?? []) {
    tags.push(t("written.boundary.grantPort", "本机端口：{port}", { port }));
  }
  if (grants.seatPermission) {
    const targetName =
      memberNames.get(grants.seatPermission.memberId) || grants.seatPermission.memberId;
    tags.push(
      t("written.boundary.grantSeatPerm", "席位提权：{member} → {mode}", {
        member: targetName,
        mode: permissionModeLabel(grants.seatPermission.permissionMode),
      }),
    );
  }
  return tags;
}

/**
 * Lightweight one-click boundary-access approval banner mounted in the GroupWorkspaceView
 * banner stack. Renders `null` (zero footprint) when there are no pending approvals.
 */
export const GroupBoundaryBanner = memo(function GroupBoundaryBanner({
  items,
  memberNames,
  onDecide,
}: GroupBoundaryBannerProps) {
  useUiLocale();
  const [busyById, setBusyById] = useState<Readonly<Record<string, "approve" | "reject">>>({});
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const pending = items.filter((item) => item.status === "pending");
  if (pending.length === 0) return null;

  const handleDecision = async (approvalId: string, decision: "approve" | "reject") => {
    if (inFlightIdsRef.current.has(approvalId)) return;
    inFlightIdsRef.current.add(approvalId);
    setBusyById((prev) => ({ ...prev, [approvalId]: decision }));
    try {
      await onDecide(approvalId, decision);
    } finally {
      inFlightIdsRef.current.delete(approvalId);
      setBusyById((prev) => {
        if (!(approvalId in prev)) return prev;
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
    }
  };

  return (
    <div
      className="written-boundary-banner-stack"
      role="region"
      aria-label={t("written.boundary.regionAria", "跨界权限审批")}
      data-group-boundary-banner=""
    >
      {pending.map((item) => {
        const requesterName =
          memberNames.get(item.requestedBy.memberId) || item.requestedBy.memberName;
        const grantTags = formatBoundaryGrantTags(item, memberNames);
        const cardDecision = busyById[item.id];
        const approving = cardDecision === "approve";
        const rejecting = cardDecision === "reject";
        const locked = Boolean(cardDecision);
        return (
          <div
            key={item.id}
            className="written-boundary-card"
            data-boundary-approval-id={item.id}
            data-boundary-assignee={item.assignedSecretary ? "secretary" : "user"}
          >
            <div className="written-boundary-main">
              <div className="written-boundary-head">
                <strong className="written-boundary-requester">
                  {t("written.boundary.requestTitle", "{name} 申请放宽边界", { name: requesterName })}
                </strong>
                {item.assignedSecretary ? (
                  <StatusBadge tone="working">
                    {t("written.boundary.secretaryReviewing", "秘书「{name}」审核中 · 可随时接管", {
                      name: item.assignedSecretary.secretaryName.trim() || t("written.sec.genericName", "秘书"),
                    })}
                  </StatusBadge>
                ) : (
                  <StatusBadge tone="waiting">
                    {t("written.boundary.pendingUser", "待您审批")}
                  </StatusBadge>
                )}
                <div className="written-boundary-grants">
                  {grantTags.map((tag, idx) => (
                    <span key={`${tag}-${idx}`} className="written-boundary-grant-pill" title={tag}>
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
              {item.reason && (
                <p className="written-boundary-reason" title={item.reason}>
                  {item.reason}
                </p>
              )}
            </div>
            <div className="written-boundary-actions">
              <Button
                size="small"
                variant="primary"
                busy={approving}
                disabled={locked && !approving}
                data-action="boundary-approve"
                onClick={() => void handleDecision(item.id, "approve")}
              >
                {t("written.boundary.approveBtn", "允许")}
              </Button>
              <Button
                size="small"
                variant="quiet"
                busy={rejecting}
                disabled={locked && !rejecting}
                data-action="boundary-reject"
                onClick={() => void handleDecision(item.id, "reject")}
              >
                {t("written.boundary.rejectBtn", "拒绝")}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
});
