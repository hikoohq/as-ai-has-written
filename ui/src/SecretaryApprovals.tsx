import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  MarkdownContent,
  Notice,
  PopoverPortal,
  formatTargetDisplayLabel,
  formatVortexError,
  permissionModeBadgeLabel,
  permissionModeLabel,
  sound,
  usePaperToast,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  buildInlineMentionTargets,
  formatMentionsToDisplayNames,
} from "./chat-mentions.js";
import { t } from "./i18n.js";
import { secretaryActionTitle } from "./secretary-action-titles.js";
import { linkifyActionResultText } from "./secretary-system-tone.js";
import { secretaryDomainLabel } from "./SecretaryPermissionsField.js";
import {
  Icon,
  formatTime,
  hasIdentityNamePlaceholder,
  isExplicitPermissionMode,
  memberDisplayName,
  type SecretaryApproval,
  type SecretaryApprovalMode,
  type StandardIdentityItem,
  type TaskOverviewGroup,
} from "./types.js";
import { useFloatingPanel } from "./useFloatingPanel.js";

/** Maps a raw identity/harness reference onto its readable identity name when known. */
function readableIdentityRef(
  ref: string | undefined,
  identities?: readonly StandardIdentityItem[],
): string {
  const raw = ref?.trim() ?? "";
  if (!raw) return "";
  const matched = identities?.find(
    (item) => item.id === raw || item.ref?.identity === raw || item.ref?.harness === raw,
  );
  if (matched?.name?.trim()) return matched.name.trim();
  return formatTargetDisplayLabel(raw, undefined, t("written.identity.unnamed", "未命名身份"));
}

function identityLine(
  member: { identity?: string; harness?: string },
  identities?: readonly StandardIdentityItem[],
): string {
  if (member.identity) {
    return t("written.sec.approval.identityNamed", "身份 {name}", {
      name: readableIdentityRef(member.identity, identities),
    });
  }
  if (member.harness) {
    return t("written.sec.approval.harnessNamed", "本机原生 · {name}", {
      name: formatTargetDisplayLabel(member.harness, undefined, readableIdentityRef(member.harness, identities)),
    });
  }
  return "";
}

const STEP_STATUS_LABELS: Record<string, string> = {
  done: "已完成",
  in_progress: "进行中",
  queued: "排队中",
  blocked: "阻塞",
};

const PROGRESS_STATUS_LABELS: Record<string, string> = {
  in_progress: "进行中",
  waiting: "等待中",
  blocked: "阻塞",
  paused: "已暂停",
  completed: "已完成",
};

const START_MODE_LABELS: Record<string, string> = {
  none: "暂不自动启动成员",
  lead: "建组后仅启动负责人",
  all: "建组后启动全部已启用成员",
};

const APPROVAL_META: Record<SecretaryApproval["kind"], { badge: string; pillClass: string; approveLabel: string }> = {
  "group-message": { badge: "发群消息提案", pillClass: "is-alert", approveLabel: "批准并发送" },
  "progress-update": { badge: "进展更新提案", pillClass: "is-paused", approveLabel: "批准更新" },
  "create-group": { badge: "新建项目组提案", pillClass: "is-alert", approveLabel: "批准并建组" },
  "team-plan": { badge: "组队方案提案", pillClass: "is-paused", approveLabel: "批准并入组" },
  "governed-action": { badge: "受控动作提案", pillClass: "is-alert", approveLabel: "批准并执行" },
};

function approvalMetaOf(kind: SecretaryApproval["kind"]) {
  if (kind === "governed-action") {
    return {
      badge: t("written.sec.approval.governedBadge", "受控动作提案"),
      pillClass: "is-alert",
      approveLabel: t("written.sec.approval.governedApprove", "批准并执行"),
    };
  }
  return APPROVAL_META[kind] ?? APPROVAL_META["group-message"];
}

function GovernedActionDetail({ approval }: { approval: SecretaryApproval }) {
  useUiLocale();
  const detail = approval.governedAction;
  const domainLabel = detail ? secretaryDomainLabel(detail.domain) : "";
  const plannedRoot = detail?.plannedRootPath?.trim();
  const preview = detail?.paramsPreview?.trim();
  const hasPreview = Boolean(preview && preview !== "{}");

  return (
    <div className="wsc-approval-governed" data-governed-action={detail?.action ?? ""}>
      {detail && (
        <div className="wsc-approval-governed-head">
          <span className="wsc-approval-domain-badge">{domainLabel}</span>
          <span className={`wsc-approval-level-tag${detail.level === "high" ? " is-high" : ""}`}>
            {detail.level === "high"
              ? t("written.sec.approval.levelHigh", "高影响写操作")
              : t("written.sec.approval.levelRoutine", "常规写操作")}
          </span>
          <code className="wsc-approval-action-code">{detail.action}</code>
        </div>
      )}
      <div className="written-sec-approval-summary">
        {secretaryActionTitle(detail?.action, approval.summaryText) || t("written.sec.approval.governedBadge", "受控动作提案")}
      </div>
      {plannedRoot && (
        <div className="written-sec-plan-kv" data-governed-planned-root="">
          <span>{t("written.sec.approval.createGroupTargetLabel", "目标工作区：")}</span>
          <strong>{formatPlannedRootTarget(plannedRoot)}</strong>
        </div>
      )}
      {detail?.hasEphemeralSecret && (
        <div className="wsc-approval-secret-note">
          {t("written.sec.approval.secretRedacted", "含敏感凭据（仅暂存内存，预览已脱敏）")}
        </div>
      )}
      {hasPreview && (
        <details className="wsc-approval-params">
          <summary>{t("written.sec.approval.paramsPreview", "查看参数预览")}</summary>
          <pre className="wsc-approval-params-pre">{preview}</pre>
        </details>
      )}
    </div>
  );
}

function ProgressPatchDetail({
  approval,
  memberNames,
  mentionTargets,
}: {
  approval: SecretaryApproval;
  memberNames?: ReadonlyMap<string, string>;
  mentionTargets?: readonly import("./chat-mentions.js").InlineMentionTarget[];
}) {
  const translate = (value: string) =>
    mentionTargets && mentionTargets.length > 0 && value.includes("@")
      ? formatMentionsToDisplayNames(value, mentionTargets)
      : value;
  if (approval.clearProgress) {
    return (
      <div className="written-sec-approval-summary">
        清空项目组实时进展（删除 .hikoo/progress.json）
      </div>
    );
  }
  const patch = approval.progressPatch ?? {};
  const headerLines: string[] = [];
  if (typeof patch.title === "string") headerLines.push(`标题：${translate(patch.title)}`);
  if (typeof patch.status === "string") {
    headerLines.push(`状态：${PROGRESS_STATUS_LABELS[patch.status] ?? patch.status}`);
  }
  if (typeof patch.summary === "string") {
    headerLines.push(patch.summary ? `摘要：${translate(patch.summary)}` : "清空摘要");
  }

  const steps = Array.isArray(patch.steps)
    ? (patch.steps as Array<Record<string, unknown>>)
    : null;

  return (
    <>
      {headerLines.length > 0 ? (
        <div className="written-sec-approval-summary">{headerLines.join(" · ")}</div>
      ) : !steps ? (
        <div className="written-sec-approval-summary">
          {approval.summaryText?.trim() ? translate(approval.summaryText.trim()) : "更新项目组实时进展"}
        </div>
      ) : null}
      {steps &&
        (steps.length === 0 ? (
          <div className="written-sec-approval-steps-note">步骤列表：将清空全部步骤</div>
        ) : (
          <div className="written-sec-approval-steps">
            <div className="written-sec-approval-steps-note">
              将替换为以下 {steps.length} 项步骤：
            </div>
            <ul className="written-sec-approval-steps-list">
              {steps.map((step, idx) => {
                const title = typeof step.title === "string" ? translate(step.title) : "";
                const st =
                  typeof step.status === "string"
                    ? (STEP_STATUS_LABELS[step.status] ?? step.status)
                    : "";
                const ownerName =
                  typeof step.owner === "string" && step.owner
                    ? (memberNames?.get(step.owner)?.trim() || step.owner)
                    : "";
                const meta = [
                  ownerName ? `负责人：${ownerName}` : "",
                  typeof step.doc === "string" && step.doc ? `文档：${step.doc}` : "",
                  typeof step.note === "string" && step.note ? `备注：${translate(step.note)}` : "",
                ].filter(Boolean);
                return (
                  <li key={idx}>
                    <strong>{title}</strong>
                    {st && <span className="written-sec-step-tag"> [{st}]</span>}
                    {meta.length > 0 && (
                      <span className="written-sec-step-meta"> · {meta.join(" · ")}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
    </>
  );
}

export function formatPlannedRootTarget(plannedRootPath: string): string {
  return t("written.sec.approval.autoPlannedPath", "默认目录自动创建：{path}", {
    path: plannedRootPath.trim(),
  });
}

export function formatCreateGroupWorkspaceTarget(plan: {
  workspaceId?: string;
  workspace?: { id?: string; name: string; rootPath?: string };
  plannedRootPath?: string;
}): string {
  const { workspaceId, workspace, plannedRootPath } = plan;
  if (workspaceId) {
    return t("written.sec.approval.createGroupExistingWs", "已有工作区 {id}", { id: workspaceId });
  }
  if (!workspace) {
    return t("written.sec.approval.createGroupUnspecifiedWs", "未指定");
  }
  const target =
    workspace.rootPath?.trim() ||
    (plannedRootPath?.trim()
      ? formatPlannedRootTarget(plannedRootPath)
      : t("written.sec.approval.autoDefaultFallback", "默认工作区目录自动创建"));
  const detail = workspace.id?.trim() ? `${workspace.id.trim()} · ${target}` : target;
  return t("written.sec.approval.createGroupNewWs", "新建「{name}」（{detail}）", {
    name: workspace.name,
    detail,
  });
}

function CreateGroupDetail({
  approval,
  identities,
}: {
  approval: SecretaryApproval;
  identities?: readonly StandardIdentityItem[];
}) {
  useUiLocale();
  const plan = approval.createGroup;
  if (!plan) {
    return (
      <div className="written-sec-approval-summary">
        {approval.summaryText?.trim() || t("written.sec.approval.createGroupFallback", "新建项目组")}
      </div>
    );
  }
  const { group, templateId, templateName, initialTask, startMode } = plan;
  const members = group.members ?? [];
  const lead = members.find((m) => m.id === group.leadMemberId);
  const workspaceTargetText = formatCreateGroupWorkspaceTarget(plan);
  const resolvedNameOf = (m: (typeof members)[number]) => memberDisplayName(m, identities);
  const isInactiveLifecycle = group.lifecycle === "paused" || group.lifecycle === "completed";

  return (
    <div className="written-sec-plan-grid">
      <div className="written-sec-plan-kv">
        <span>{t("written.sec.approval.createGroupTargetLabel", "目标工作区：")}</span>
        <strong>{workspaceTargetText}</strong>
      </div>
      {templateId && (
        <div className="written-sec-plan-kv">
          <span>来源模板：</span>
          <span>{templateName || templateId}（建组后与模板独立）</span>
        </div>
      )}
      <div className="written-sec-plan-kv">
        <span>负责人与阵容（{members.length} 人）：</span>
        <span title={lead?.id ?? group.leadMemberId}>
          负责人 {lead ? resolvedNameOf(lead) : t("written.sec.approval.leadMissing", "未指定负责人")}
        </span>
      </div>
      {members.length > 0 && (
        <ul className="written-sec-plan-members">
          {members.map((m) => {
            const idText = identityLine(m, identities);
            const perm = isExplicitPermissionMode((m as { permissionMode?: unknown }).permissionMode)
              ? ((m as { permissionMode: "read-only" | "edits" | "full-access" }).permissionMode)
              : undefined;
            return (
              <li key={m.id} className="written-sec-plan-member">
                <strong>{resolvedNameOf(m)}</strong>
                {perm && (
                  <span
                    className={`written-sec-plan-perm is-${perm}`}
                    data-seat-permission={perm}
                    title={permissionModeLabel(perm)}
                  >
                    {permissionModeBadgeLabel(perm)}
                  </span>
                )}
                <span className="written-sec-step-meta" title={m.id}>
                  （{[m.id === group.leadMemberId ? t("written.sec.approval.leadRole", "负责人") : "", idText].filter(Boolean).join(" · ")}）
                </span>
                {m.role && <span className="written-sec-step-meta"> · {m.role}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {initialTask && (
        <div className="written-sec-plan-kv">
          <span>初始交办任务：</span>
          <span>
            {initialTask.title}
            {initialTask.owner
              ? (() => {
                  const ownerMember = members.find((m) => m.id === initialTask.owner);
                  return `（负责：${ownerMember ? resolvedNameOf(ownerMember) : initialTask.owner}）`;
                })()
              : ""}
            {initialTask.note ? ` · ${initialTask.note}` : ""}
          </span>
        </div>
      )}
      <div className="written-sec-plan-kv">
        <span>启动策略：</span>
        <span>
          {isInactiveLifecycle
            ? t("written.sec.approval.startDeferredInactive", "非活动状态（暂不启动成员）")
            : (START_MODE_LABELS[startMode] ?? startMode)}
        </span>
      </div>
    </div>
  );
}

function TeamPlanDetail({
  approval,
  identities,
}: {
  approval: SecretaryApproval;
  identities?: readonly StandardIdentityItem[];
}) {
  const plan = approval.teamPlan;
  if (!plan) {
    return (
      <div className="written-sec-approval-summary">
        {approval.summaryText?.trim() || "组队扩编方案"}
      </div>
    );
  }
  return (
    <div className="written-sec-plan-grid">
      <div className="written-sec-plan-kv">
        <span>提出人：</span>
        <span title={plan.proposedBy}>
          负责人 {plan.proposedByName} · 拟新增 {plan.members.length} 位成员
        </span>
      </div>
      <ul className="written-sec-plan-members">
        {plan.members.map((m) => {
          const idText = identityLine(m, identities) || t("written.sec.approval.identityUnset", "未指定身份");
          const startText = m.start === false
            ? t("written.sec.approval.startDeferred", "入组暂不启动")
            : t("written.sec.approval.startImmediate", "入组即启动");
          const perm = isExplicitPermissionMode((m as { permissionMode?: unknown }).permissionMode)
            ? ((m as { permissionMode: "read-only" | "edits" | "full-access" }).permissionMode)
            : undefined;
          return (
            <li key={m.id} className="written-sec-plan-member">
              <strong>{m.name}</strong>
              {perm && (
                <span
                  className={`written-sec-plan-perm is-${perm}`}
                  data-seat-permission={perm}
                  title={permissionModeLabel(perm)}
                >
                  {permissionModeBadgeLabel(perm)}
                </span>
              )}
              <span className="written-sec-step-meta" title={m.id}>
                （{idText} · {startText}）
              </span>
              {m.role && <span className="written-sec-step-meta"> · {m.role}</span>}
              {m.worktrees && m.worktrees.length > 0 && (
                <div className="written-sec-plan-tags">
                  {m.worktrees.map((w) => (
                    <span key={`${m.id}:${w.repoId}`} className="sp-tag" title={w.repoId}>
                      worktree @{w.branch}
                    </span>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const persistedApprovalDrafts = new Map<string, string>();

export function isSecretaryHandledApproval(
  item: Pick<SecretaryApproval, "kind" | "userOnly">,
  approvalMode: SecretaryApprovalMode,
): boolean {
  return item.kind === "team-plan" && item.userOnly === false && approvalMode === "auto-all";
}

export interface RecentApprovalDisplayItem {
  id: string;
  status: "approved" | "rejected" | "failed";
  statusLabel: string;
  kindBadge: string;
  title: string;
  summary: string;
  ts: string;
  workspaceId?: string;
}

export function selectRecentDecidedApprovals(
  approvals: readonly SecretaryApproval[] | undefined,
  recentApprovals: readonly SecretaryApproval[] | undefined,
  limit = 8,
): SecretaryApproval[] {
  const seen = new Set<string>();
  const out: SecretaryApproval[] = [];
  for (const source of [recentApprovals, approvals]) {
    if (!source?.length) continue;
    for (const item of source) {
      if (!item || item.status === "pending" || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function formatApprovalDecisionRecord(item: SecretaryApproval): RecentApprovalDisplayItem {
  const status: "approved" | "rejected" | "failed" =
    item.status === "failed" ? "failed" : item.status === "rejected" ? "rejected" : "approved";
  const statusLabel =
    status === "failed"
      ? t("written.sec.approval.statusFailed", "执行失败")
      : status === "rejected"
        ? t("written.sec.approval.statusRejected", "已拒绝")
        : t("written.sec.approval.statusApproved", "已批准");
  const meta = approvalMetaOf(item.kind);
  const title =
    item.kind === "governed-action" && item.governedAction
      ? secretaryActionTitle(item.governedAction.action, item.summaryText) || item.groupName || meta.badge
      : item.groupName || item.summaryText?.trim() || meta.badge;
  const rawSummary =
    status === "failed"
      ? item.result?.error?.trim() || item.result?.summary?.trim() || t("written.sec.approval.failedFallback", "审批执行失败。")
      : item.result?.summary?.trim() || item.summaryText?.trim() || "";
  return {
    id: item.id,
    status,
    statusLabel,
    kindBadge: meta.badge,
    title,
    summary: rawSummary,
    ts: item.decidedAt || item.createdAt,
    ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
  };
}

export interface SecretaryApprovalsProps {
  secretaryId: string;
  approvals: SecretaryApproval[];
  recentApprovals?: SecretaryApproval[];
  identities?: readonly StandardIdentityItem[];
  managedOverview?: readonly TaskOverviewGroup[];
  approvalMode?: SecretaryApprovalMode;
  approvalBusy?: boolean;
  onQuickChangeApprovalMode?: (next: SecretaryApprovalMode) => void;
  onOpenConfig?: () => void;
  onApprove: (item: SecretaryApproval, editedText?: string) => Promise<void>;
  onReject: (item: SecretaryApproval) => Promise<void>;
  onOpenWorkspace: (workspaceId: string) => void;
  onExternalLink?: (url: string) => void;
}

export function SecretaryApprovals({
  secretaryId,
  approvals,
  recentApprovals,
  identities,
  managedOverview,
  approvalMode = "manual",
  approvalBusy = false,
  onQuickChangeApprovalMode,
  onOpenConfig,
  onApprove,
  onReject,
  onOpenWorkspace,
  onExternalLink,
}: SecretaryApprovalsProps) {
  useUiLocale();
  const pending = approvals.filter((a) => a.status === "pending");
  const recentDecided = useMemo(
    () => selectRecentDecidedApprovals(approvals, recentApprovals, 8),
    [approvals, recentApprovals],
  );
  const hasAnyItem = pending.length > 0 || recentDecided.length > 0;
  const pendingKey = pending.map((a) => a.id).join(",");
  const prefix = `${secretaryId}:`;
  const draftKey = (id: string) => prefix + id;
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const item of pending) {
      const draft = persistedApprovalDrafts.get(draftKey(item.id));
      if (draft !== undefined) init[item.id] = draft;
    }
    return init;
  });
  const toast = usePaperToast();
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [arrivedIds, setArrivedIds] = useState<Record<string, true>>({});
  const [stampedId, setStampedId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const keyboardOpenRef = useRef(false);
  const seenRef = useRef<{ secretaryId: string; ids: Set<string> } | null>(null);

  useEffect(() => {
    if (!hasAnyItem) setOpen(false);
  }, [hasAnyItem]);

  useEffect(() => {
    setOpen(false);
  }, [secretaryId]);

  const closePanel = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) toggleBtnRef.current?.focus();
  };

  const { anchorRef, popoverRef } = useFloatingPanel<HTMLDivElement, HTMLDivElement>({
    open: open && hasAnyItem,
    onClose: closePanel,
    align: "start",
    offset: 6,
    matchExactWidth: true,
    focusOnOpenRef: keyboardOpenRef,
  });

  useEffect(() => {
    const valid = new Set(pending.map((a) => a.id));
    if (!seenRef.current || seenRef.current.secretaryId !== secretaryId) {
      seenRef.current = { secretaryId, ids: new Set(valid) };
      setArrivedIds({});
      setStampedId(null);
    } else {
      const newlyArrived: string[] = [];
      for (const id of valid) {
        if (!seenRef.current.ids.has(id)) newlyArrived.push(id);
      }
      seenRef.current.ids = new Set(valid);
      if (newlyArrived.length > 0) sound.play("knock");
      setArrivedIds((prev) => {
        const next: Record<string, true> = {};
        let changed = newlyArrived.length > 0;
        for (const id of Object.keys(prev)) {
          if (valid.has(id)) next[id] = true;
          else changed = true;
        }
        for (const id of newlyArrived) next[id] = true;
        return changed ? next : prev;
      });
    }
    for (const key of persistedApprovalDrafts.keys()) {
      if (key.startsWith(prefix) && !valid.has(key.slice(prefix.length))) persistedApprovalDrafts.delete(key);
    }
    setDrafts((prev) => {
      const next: Record<string, string> = {};
      let changed = false;
      for (const [k, v] of Object.entries(prev)) {
        if (valid.has(k)) next[k] = v;
        else changed = true;
      }
      for (const id of valid) {
        const draft = persistedApprovalDrafts.get(prefix + id);
        if (!Object.hasOwn(next, id) && draft !== undefined) {
          next[id] = draft;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [pendingKey, prefix, secretaryId]);

  const memberNamesByWorkspace = useMemo(() => {
    const byWs = new Map<string, Map<string, string>>();
    for (const g of managedOverview ?? []) {
      const m = new Map<string, string>();
      for (const member of g.members ?? []) {
        if (!member.id) continue;
        const resolved = memberDisplayName(member, identities).trim();
        if (resolved) m.set(member.id, resolved);
      }
      byWs.set(g.workspaceId, m);
    }
    return byWs;
  }, [managedOverview, identities]);

  const resolveApprovalMemberNames = (item: SecretaryApproval): Map<string, string> => {
    const map = new Map<string, string>(memberNamesByWorkspace.get(item.workspaceId) ?? []);
    if (item.createGroup?.group?.members?.length) {
      for (const m of item.createGroup.group.members) {
        if (!m.id) continue;
        const resolved = memberDisplayName(m, identities).trim();
        if (resolved && (!map.has(m.id) || hasIdentityNamePlaceholder(map.get(m.id) ?? ""))) {
          map.set(m.id, resolved);
        }
      }
    }
    if (item.mentions?.length && item.mentionNames?.length) {
      for (let i = 0; i < item.mentions.length; i += 1) {
        const id = item.mentions[i];
        const name = item.mentionNames[i]?.trim();
        if (!id || !name) continue;
        const existing = map.get(id);
        if (!existing || (hasIdentityNamePlaceholder(existing) && !hasIdentityNamePlaceholder(name))) {
          map.set(id, name);
        }
      }
    }
    return map;
  };

  if (!hasAnyItem) return null;

  const runDecision = (item: SecretaryApproval, action: "approve" | "reject") => {
    setBusy((prev) => ({ ...prev, [item.id]: true }));
    const key = draftKey(item.id);
    const editedText = action === "approve" && item.kind === "group-message" ? persistedApprovalDrafts.get(key) : undefined;
    const promise = action === "approve" ? onApprove(item, editedText) : onReject(item);
    const meta = approvalMetaOf(item.kind);
    const targetText =
      item.kind === "governed-action" && item.governedAction
        ? secretaryActionTitle(item.governedAction.action, item.summaryText) || item.groupName
        : item.groupName;
    void promise
      .then(() => {
        if (action === "approve") setStampedId(item.id);
        persistedApprovalDrafts.delete(key);
        setDrafts((prev) => {
          if (!Object.hasOwn(prev, item.id)) return prev;
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        toast.push(
          action === "approve"
            ? {
                tone: "ok",
                title: meta.badge,
                text: t("written.sec.approval.toastApproved", "已批准：{target}", { target: targetText }),
                sound: "stamp",
              }
            : {
                tone: "info",
                title: meta.badge,
                text: t("written.sec.approval.toastRejected", "已拒绝：{target}", { target: targetText }),
                sound: "thud",
              },
        );
      })
      .catch((err) => {
        toast.push({ tone: "error", text: formatVortexError(err) });
      })
      .finally(() => {
        setBusy((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      });
  };

  const secretaryPendingCount = pending.filter((item) =>
    isSecretaryHandledApproval(item, approvalMode),
  ).length;
  const userPendingCount = pending.length - secretaryPendingCount;
  const headTitle =
    userPendingCount === 0 && secretaryPendingCount > 0
      ? t("written.sec.approval.headSec", "已交秘书审理（{count} · 可接管）", { count: secretaryPendingCount })
      : userPendingCount > 0 && secretaryPendingCount > 0
        ? t("written.sec.approval.headMixed", "待您审批（{user}）· 秘书审理（{sec}）", {
            user: userPendingCount,
            sec: secretaryPendingCount,
          })
        : t("written.sec.approval.headUser", "待您审批（{count}）", { count: userPendingCount });

  const headHint =
    approvalMode === "manual"
      ? t(
          "written.sec.approval.hintManual",
          "当前为「每步需审批」，上述动作须您批准后执行（调宽模式仅对后续新提案生效）。",
        )
      : approvalMode === "auto-routine"
        ? t(
            "written.sec.approval.hintAutoRoutine",
            "当前「常规群务自动通过」，建组/扩编、高影响写操作与队列历史草稿仍需您手动确认。",
          )
        : secretaryPendingCount > 0 && userPendingCount > 0
          ? t(
              "written.sec.approval.hintAutoAllMixed",
              "当前「全部自动通过（高权限）」，组队方案已交秘书审理（您可随时接管），其余项仍需您确认。",
            )
          : secretaryPendingCount > 0
            ? t(
                "written.sec.approval.hintAutoAllSec",
                "当前「全部自动通过（高权限）」，以下组队方案已交秘书审理，您也可直接接管批复。",
              )
            : t(
                "written.sec.approval.hintAutoAllQueue",
                "当前「全部自动通过（高权限）」，涉钱网关写操作与队列中历史草稿仍需您手动确认。",
              );

  const recentRecords = recentDecided.map(formatApprovalDecisionRecord);
  const isRecentOnly = pending.length === 0;
  const firstPending = pending[0];
  const firstRecent = recentRecords[0];
  const firstMeta = firstPending ? approvalMetaOf(firstPending.kind) : null;
  const firstPreview = firstPending
    ? firstPending.kind === "governed-action" && firstPending.governedAction
      ? `${secretaryDomainLabel(firstPending.governedAction.domain)} · ${secretaryActionTitle(firstPending.governedAction.action, firstPending.summaryText)}`
      : firstPending.groupName
    : firstRecent
      ? `${firstRecent.title}${firstRecent.summary ? ` · ${firstRecent.summary}` : ""}`
      : "";
  const barTitle = isRecentOnly
    ? t("written.sec.approval.recentHead", "最近已处理审批（{count}）", { count: recentRecords.length })
    : headTitle;

  return (
    <div
      ref={anchorRef}
      className={`written-sec-approvals-bar${isRecentOnly ? " is-recent-only" : ""}`}
      id="secretary-approvals"
      data-approvals-mode={isRecentOnly ? "recent" : "pending"}
    >
      <button
        ref={toggleBtnRef}
        type="button"
        className="written-sec-approvals-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(event) => {
          if (!open) keyboardOpenRef.current = event.detail === 0;
          setOpen((v) => !v);
        }}
      >
        <svg
          className="sp-fold-chevron"
          data-open={open ? "true" : "false"}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 3.5 10.5 8 6 12.5" />
        </svg>
        <span className="written-sec-approvals-count">{barTitle}</span>
        {firstMeta ? (
          <span className={`written-lifecycle-pill ${firstMeta.pillClass}`}>{firstMeta.badge}</span>
        ) : firstRecent ? (
          <span className={`written-sec-recent-status is-${firstRecent.status}`}>{firstRecent.statusLabel}</span>
        ) : null}
        <span className="written-sec-approvals-preview" title={firstPreview}>
          {firstPreview}
          {pending.length > 1
            ? t("written.sec.approval.moreItems", " 等 {count} 项", { count: pending.length })
            : ""}
        </span>
        <span className="written-sec-approvals-cue">
          {open
            ? t("written.sec.approval.collapse", "收起")
            : isRecentOnly
              ? t("written.sec.approval.recentView", "查看记录")
              : userPendingCount === 0 && secretaryPendingCount > 0
                ? t("written.sec.approval.viewTakeover", "查看或接管")
                : t("written.sec.approval.viewApprove", "查看并审批")}
        </span>
      </button>

      {!isRecentOnly && (
        <div className="written-sec-approvals-head-actions">
          {approvalMode === "manual" && onQuickChangeApprovalMode ? (
            <Button
              size="small"
              variant="quiet"
              busy={approvalBusy}
              onClick={() => onQuickChangeApprovalMode("auto-routine")}
            >
              {t("written.sec.approval.quickAutoRoutine", "常规群务改自动通过")}
            </Button>
          ) : onOpenConfig ? (
            <Button size="small" variant="quiet" onClick={onOpenConfig}>
              {t("written.sec.approval.adjustMode", "调整审批模式")}
            </Button>
          ) : null}
        </div>
      )}

      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="written-floating-panel written-sec-approvals-popover"
            role="dialog"
            aria-modal="false"
            aria-label={barTitle}
          >
            <div className="written-sec-approvals-popover-head">
              <div className="written-sec-approvals-head-main">
                <strong>{barTitle}</strong>
                {!isRecentOnly && <span className="written-sec-approvals-hint">{headHint}</span>}
              </div>
              <Button size="small" variant="quiet" onClick={() => closePanel(true)}>
                {t("written.sec.approval.collapse", "收起")}
              </Button>
            </div>
            <div className="written-sec-approvals-popover-body paper-scroll-body" data-floating-focus="">
              {pending.map((item) => {
                const meta = approvalMetaOf(item.kind);
                const handledBySecretary = isSecretaryHandledApproval(item, approvalMode);
                const isGroupMessage = item.kind === "group-message";
                const itemMemberNames = resolveApprovalMemberNames(item);
                const itemMentionTargets = buildInlineMentionTargets({
                  memberNames: itemMemberNames,
                  secretaryFallback: t("written.chat.secretaryFallback", "秘书"),
                });
                const recipients = item.mentions?.length
                  ? item.mentions
                      .map((id, idx) => {
                        const resolved = itemMemberNames.get(id)?.trim();
                        if (resolved && !hasIdentityNamePlaceholder(resolved)) return `@${resolved}`;
                        const saved = item.mentionNames?.[idx]?.trim();
                        if (saved && !hasIdentityNamePlaceholder(saved)) return `@${saved}`;
                        return `@${resolved || saved || id}`;
                      })
                      .join(" ")
                  : item.mentionNames?.length
                    ? item.mentionNames.map((n) => `@${n}`).join(" ")
                    : "";
                const draftVal = Object.hasOwn(drafts, item.id) ? drafts[item.id] : (item.text ?? "");
                const translatedGroupPreview =
                  isGroupMessage && itemMentionTargets.length > 0 && draftVal.includes("@")
                    ? formatMentionsToDisplayNames(draftVal, itemMentionTargets)
                    : "";
                const showTranslatedPreview = Boolean(translatedGroupPreview && translatedGroupPreview !== draftVal);
                const formattedReason = item.reason
                  ? formatMentionsToDisplayNames(item.reason, itemMentionTargets)
                  : "";
                const isBusy = Boolean(busy[item.id]);
                const canJumpGroup = item.kind !== "create-group" && Boolean(item.workspaceId);
                const cardTitle =
                  item.kind === "governed-action" && item.governedAction
                    ? item.groupName || secretaryDomainLabel(item.governedAction.domain)
                    : item.groupName;

                return (
                  <article
                    key={item.id}
                    className={`written-sec-approval-card${arrivedIds[item.id] ? " sp-stamp-pop" : ""}`}
                    data-approval-id={item.id}
                  >
                    <div className="written-sec-approval-meta">
                      <span className={`written-lifecycle-pill ${meta.pillClass}`}>
                        {meta.badge}
                      </span>
                      <span
                        className={`wsp-owner-chip ${handledBySecretary ? "is-secretary" : "is-user"}`}
                      >
                        {handledBySecretary
                          ? t("written.sec.approval.pendingSec", "已交秘书审理（可接管）")
                          : t("written.sec.approval.pendingUser", "待您审批")}
                      </span>
                      <strong>{cardTitle}</strong>
                      {isGroupMessage && recipients && (
                        <span className="written-sec-approval-mentions">{recipients}</span>
                      )}
                      {canJumpGroup && (
                        <Button
                          size="small"
                          variant="quiet"
                          className="written-sec-approval-jump"
                          onClick={() => {
                            setOpen(false);
                            onOpenWorkspace(item.workspaceId);
                          }}
                        >
                          前往该组
                        </Button>
                      )}
                    </div>
                    {formattedReason && (
                      <p className="written-sec-approval-reason">
                        {t("written.sec.approval.reasonPrefix", "原因：")}
                        {formattedReason}
                      </p>
                    )}
                    {item.kind === "progress-update" ? (
                      <ProgressPatchDetail
                        approval={item}
                        memberNames={itemMemberNames}
                        mentionTargets={itemMentionTargets}
                      />
                    ) : item.kind === "create-group" ? (
                      <CreateGroupDetail approval={item} identities={identities} />
                    ) : item.kind === "team-plan" ? (
                      <TeamPlanDetail approval={item} identities={identities} />
                    ) : item.kind === "governed-action" ? (
                      <GovernedActionDetail approval={item} />
                    ) : (
                      <>
                        {showTranslatedPreview && (
                          <div className="written-sec-approval-preview-note" data-approval-translated-preview="">
                            {translatedGroupPreview}
                          </div>
                        )}
                        <textarea
                          className="sp-textarea written-sec-approval-editor"
                          rows={3}
                          aria-label="审批消息正文"
                          value={draftVal}
                          disabled={isBusy}
                          onChange={(e) => {
                            const val = e.target.value;
                            persistedApprovalDrafts.set(draftKey(item.id), val);
                            setDrafts((prev) => ({ ...prev, [item.id]: val }));
                          }}
                        />
                      </>
                    )}
                    <div className="written-sec-approval-actions">
                      <Button
                        size="small"
                        variant={handledBySecretary ? "default" : "primary"}
                        className={stampedId === item.id ? "sp-stamp-pop" : undefined}
                        busy={isBusy}
                        onClick={() => runDecision(item, "approve")}
                      >
                        <Icon name="check" />
                        <span>
                          {handledBySecretary
                            ? t("written.sec.approval.takeoverApprove", "接管并批准")
                            : meta.approveLabel}
                        </span>
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={isBusy}
                        onClick={() => runDecision(item, "reject")}
                      >
                        {handledBySecretary
                          ? t("written.sec.approval.takeoverReject", "接管并拒绝")
                          : t("written.sec.approval.reject", "拒绝")}
                      </Button>
                    </div>
                  </article>
                );
              })}

              {recentRecords.length > 0 && (
                <section
                  className="written-sec-recent-section"
                  aria-label={t("written.sec.approval.recentTitle", "最近已处理记录")}
                  data-recent-approvals-section=""
                >
                  {pending.length > 0 && (
                    <div className="written-sec-recent-head">
                      <span>{t("written.sec.approval.recentTitle", "最近已处理记录")}</span>
                      <span className="wsp-num">{recentRecords.length}</span>
                    </div>
                  )}
                  <div className="written-sec-recent-list">
                    {recentRecords.map((rec) => (
                      <article
                        key={rec.id}
                        className={`written-sec-recent-item is-${rec.status}`}
                        data-recent-approval-id={rec.id}
                        data-recent-approval-status={rec.status}
                      >
                        <div className="written-sec-recent-meta">
                          <span className={`written-sec-recent-status is-${rec.status}`}>{rec.statusLabel}</span>
                          <span className="written-sec-recent-kind">{rec.kindBadge}</span>
                          <strong className="written-sec-recent-title">{rec.title}</strong>
                          <time className="written-sec-recent-time wsp-num" dateTime={rec.ts}>
                            {formatTime(rec.ts)}
                          </time>
                        </div>
                        {rec.summary && (
                          <div className="written-sec-recent-summary">
                            <MarkdownContent
                              text={linkifyActionResultText(rec.summary)}
                              variant="chat"
                              onExternalLink={onExternalLink}
                            />
                          </div>
                        )}
                      </article>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
