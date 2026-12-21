import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button, ConfigSectionCard, Field, LightDialog, Notice, PaperSegmented, Select,
  usePaperToast, useUiBridge, useUiEvent, useUiLocale, formatVortexError,
} from "@hikoo-core/ai-weaver-ui/react";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { Icon, memberDisplayName, type Group } from "./types.js";
import { t } from "./i18n.js";
import {
  orgRelationKindOptions, orgRoleToneOptions,
  pruneOrgChartDraftForGroup, toOrgChartSavePayload,
  type LiveMemberStatus, type OrgChartDocument, type OrgChartGetResult,
  type OrgChartRelationKind, type OrgChartRoleTone,
} from "./org-chart-types.js";
import { OrgChartCanvas } from "./OrgChartCanvas.js";
import { OrgChartModal } from "./OrgChartModal.js";

export type GroupOrgChartUpdateInput =
  | {
      action: "save";
      chart: ReturnType<typeof toOrgChartSavePayload>;
      baseUpdatedAt?: string;
      source?: "manual" | "ai";
    }
  | { action: "reset" };

export function buildOrgChartSavePayload(
  draft: OrgChartDocument,
  candidateGroup: Group | null | undefined,
  opts?: { baseUpdatedAt?: string; forceOverwrite?: boolean },
): Extract<GroupOrgChartUpdateInput, { action: "save" }> {
  const sanitized = candidateGroup ? pruneOrgChartDraftForGroup(draft, candidateGroup) : draft;
  return {
    action: "save",
    chart: toOrgChartSavePayload(sanitized),
    source: draft.source === "ai" ? "ai" : "manual",
    ...(!opts?.forceOverwrite && opts?.baseUpdatedAt !== undefined
      ? { baseUpdatedAt: opts.baseUpdatedAt }
      : {}),
  };
}

export function isOrgChartConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { code?: string; details?: { code?: string }; message?: string };
  if (record.code === "ORG_CHART_CONFLICT" || record.details?.code === "ORG_CHART_CONFLICT") return true;
  const msg = record.message ?? "";
  return msg.includes("ORG_CHART_CONFLICT") || msg.includes("已被更新");
}

function nextId(prefix: string, existing: Iterable<string>): string {
  const used = new Set(existing);
  let i = 1;
  while (used.has(`${prefix}-${i}`)) i += 1;
  return `${prefix}-${i}`;
}

export interface UseOrgChartDraftParams {
  enabled: boolean;
  workspaceId: string;
  group: Group | null;
  onStatus?: (text: string, error?: boolean) => void;
}

export interface OrgChartDraftController {
  loaded: boolean;
  loading: boolean;
  reloading: boolean;
  loadError: string;
  draft: OrgChartDocument | null;
  stale: boolean;
  warning: string | undefined;
  conflict: boolean;
  generating: boolean;
  pendingReset: boolean;
  isDirty: boolean;
  changeToken: number;
  setConflict: (open: boolean) => void;
  updateDraft: (fn: (prev: OrgChartDocument) => OrgChartDocument) => void;
  fetchChart: (opts?: { force?: boolean }) => Promise<void>;
  applyServer: (res: OrgChartGetResult) => void;
  resetDraft: () => void;
  markResetAuto: () => void;
  cancelResetAuto: () => void;
  generateDraft: () => Promise<void>;
  buildUpdatePayload: (opts?: {
    forceOverwrite?: boolean;
    candidateGroup?: Group | null;
  }) => GroupOrgChartUpdateInput | undefined;
}

export function useOrgChartDraft({
  enabled,
  workspaceId,
  group,
  onStatus,
}: UseOrgChartDraftParams): OrgChartDraftController {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [reloading, setReloading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [serverChart, setServerChart] = useState<OrgChartDocument | null>(null);
  const [draft, setDraft] = useState<OrgChartDocument | null>(null);
  const [baselineJson, setBaselineJson] = useState("");
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | undefined>(undefined);
  const [stale, setStale] = useState(false);
  const [warning, setWarning] = useState<string | undefined>(undefined);
  const [conflict, setConflict] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [pendingReset, setPendingReset] = useState(false);
  const [changeToken, setChangeToken] = useState(0);

  const loadSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const isDirty = useMemo(
    () =>
      enabled && loaded && draft
        ? pendingReset || JSON.stringify(toOrgChartSavePayload(draft)) !== baselineJson
        : false,
    [enabled, loaded, draft, pendingReset, baselineJson],
  );
  dirtyRef.current = isDirty;

  const applyServer = useCallback((res: OrgChartGetResult) => {
    setServerChart(res.chart);
    setDraft(res.chart);
    setBaselineJson(JSON.stringify(toOrgChartSavePayload(res.chart)));
    setBaseUpdatedAt(res.chart.updatedAt);
    setStale(res.stale);
    setWarning(res.warning);
    setConflict(false);
    setPendingReset(false);
    setLoaded(true);
    setLoadError("");
    setChangeToken((n) => n + 1);
  }, []);

  const fetchChart = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!enabled || !bridge || !workspaceId) return;
      if (!opts?.force && dirtyRef.current) return;
      const seq = ++loadSeqRef.current;
      const isForceReload = Boolean(opts?.force && loadedRef.current);
      setLoading(true);
      if (isForceReload) setReloading(true);
      setLoadError("");
      try {
        const res = await bridge.invoke<OrgChartGetResult>("orgChart.get", { workspaceId });
        if (seq !== loadSeqRef.current || (!opts?.force && dirtyRef.current)) return;
        applyServer(res);
      } catch (err) {
        if (seq === loadSeqRef.current) {
          const msg = formatVortexError(err);
          if (loadedRef.current) {
            toast.push({ tone: "error", text: msg });
          } else {
            setLoadError(msg);
          }
          if (isForceReload) onStatusRef.current?.(msg, true);
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setReloading(false);
        }
      }
    },
    [enabled, bridge, workspaceId, applyServer, toast],
  );

  useEffect(() => {
    loadSeqRef.current += 1;
    loadedRef.current = false;
    setLoaded(false);
    setServerChart(null);
    setDraft(null);
    setBaselineJson("");
    setBaseUpdatedAt(undefined);
    setConflict(false);
    setPendingReset(false);
    setReloading(false);
    if (enabled && workspaceId) {
      void fetchChart({ force: true });
    } else {
      setLoading(false);
    }
  }, [enabled, workspaceId, fetchChart]);

  useUiEvent<{ workspaceId?: string; orgChartChanged?: boolean; groupChanged?: boolean }>(
    "hikoo.as-ai-has-written.changed",
    (p) => {
      if (!enabled || !p || (p.workspaceId && p.workspaceId !== workspaceId)) return;
      if (p.orgChartChanged || p.groupChanged) void fetchChart();
    },
  );

  // Prune/migrate dirty draft when live group membership or disabled flags change.
  const memberSig = useMemo(
    () => (group ? group.members.map((m) => `${m.id}:${m.disabled === true ? 1 : 0}`).join("|") : ""),
    [group],
  );
  const prevSigRef = useRef(memberSig);
  useEffect(() => {
    if (prevSigRef.current === memberSig) return;
    prevSigRef.current = memberSig;
    if (enabled && group && dirtyRef.current) {
      setDraft((prev) => (prev ? pruneOrgChartDraftForGroup(prev, group) : prev));
    }
  }, [enabled, memberSig, group]);

  const updateDraft = useCallback((fn: (prev: OrgChartDocument) => OrgChartDocument) => {
    setPendingReset(false);
    setDraft((prev) => (prev ? fn(prev) : prev));
    setChangeToken((n) => n + 1);
  }, []);

  const resetDraft = useCallback(() => {
    setPendingReset(false);
    setConflict(false);
    if (serverChart) {
      setDraft(serverChart);
    }
    setChangeToken((n) => n + 1);
  }, [serverChart]);

  const markResetAuto = useCallback(() => {
    setPendingReset(true);
    setConflict(false);
    setChangeToken((n) => n + 1);
  }, []);

  const cancelResetAuto = useCallback(() => {
    setPendingReset(false);
    setChangeToken((n) => n + 1);
  }, []);

  const generateDraft = useCallback(async () => {
    if (!enabled || !bridge || !workspaceId || generating) return;
    setGenerating(true);
    setConflict(false);
    try {
      const res = await bridge.invoke<OrgChartGetResult>("orgChart.generate", {
        workspaceId,
        draftOnly: true,
      });
      setDraft(res.chart);
      setStale(res.stale);
      setWarning(res.warning);
      setPendingReset(false);
      setChangeToken((n) => n + 1);
      const msg = t(
        "written.org.generatedDraft",
        "已通过 AI 生成组织架构图草稿，请确认后点击页面底部「保存」落盘。",
      );
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatusRef.current?.(msg);
    } catch (err) {
      const msg = formatVortexError(err);
      toast.push({ tone: "error", text: msg });
      onStatusRef.current?.(msg, true);
    } finally {
      setGenerating(false);
    }
  }, [enabled, bridge, workspaceId, generating, toast]);

  const buildUpdatePayload = useCallback(
    (opts?: {
      forceOverwrite?: boolean;
      candidateGroup?: Group | null;
    }): GroupOrgChartUpdateInput | undefined => {
      if (!enabled || !loaded || !draft || !isDirty) return undefined;
      if (pendingReset) return { action: "reset" };
      return buildOrgChartSavePayload(draft, opts?.candidateGroup ?? group, {
        baseUpdatedAt,
        forceOverwrite: opts?.forceOverwrite,
      });
    },
    [enabled, loaded, draft, isDirty, pendingReset, baseUpdatedAt, group],
  );

  return {
    loaded,
    loading,
    reloading,
    loadError,
    draft,
    stale,
    warning,
    conflict,
    generating,
    pendingReset,
    isDirty,
    changeToken,
    setConflict,
    updateDraft,
    fetchChart,
    applyServer,
    resetDraft,
    markResetAuto,
    cancelResetAuto,
    generateDraft,
    buildUpdatePayload,
  };
}

export interface OrgChartEditorSectionProps {
  workspaceId: string;
  group: Group;
  controller: OrgChartDraftController;
  statuses: ReadonlyMap<string, LiveMemberStatus>;
  memberAvatars?: ReadonlyMap<string, string>;
  saving?: boolean;
  onForceOverwriteSave?: () => void | Promise<void>;
}

type EditorTab = "structure" | "relations";

export function OrgChartEditorSection({
  workspaceId,
  group,
  controller,
  statuses,
  memberAvatars,
  saving = false,
  onForceOverwriteSave,
}: OrgChartEditorSectionProps) {
  const locale = useUiLocale();
  const configPanelId = useId();
  const [configExpanded, setConfigExpanded] = useState(false);
  const [tab, setTab] = useState<EditorTab>("structure");
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setPreviewOpen(false);
  }, [workspaceId]);

  const {
    loaded,
    loading,
    reloading,
    loadError,
    draft,
    stale,
    warning,
    conflict,
    generating,
    pendingReset,
    isDirty,
    setConflict,
    updateDraft,
    fetchChart,
    markResetAuto,
    cancelResetAuto,
    generateDraft,
  } = controller;

  const { identities } = useWrittenIdentityContext();
  const activeMembers = useMemo(() => group.members.filter((m) => m.disabled !== true), [group.members]);
  const standbyMembers = useMemo(() => group.members.filter((m) => m.disabled === true), [group.members]);
  const memberOpts = useMemo(
    () => activeMembers.map((m) => ({ value: m.id, label: memberDisplayName(m, identities) })),
    [activeMembers, identities],
  );
  const toneOpts = useMemo(() => orgRoleToneOptions(), [locale]);
  const relationKindOpts = useMemo(() => orgRelationKindOptions(), [locale]);

  const moveActiveMember = (memberId: string, target: string) => {
    updateDraft((prev) => {
      let leadId = prev.top.leadId === memberId ? undefined : prev.top.leadId;
      const staffIds = prev.top.staffIds.filter((id) => id !== memberId);
      const squads = prev.squads.map((sq) => ({ ...sq, memberIds: sq.memberIds.filter((id) => id !== memberId) }));
      if (target === "__lead__") {
        if (leadId && leadId !== memberId) {
          if (!squads.length) squads.push({ id: "squad-1", name: t("written.org.defaultTeamSquad", "团队成员"), memberIds: [leadId] });
          else squads[0] = { ...squads[0], memberIds: [leadId, ...squads[0].memberIds] };
        }
        leadId = memberId;
      } else if (target === "__staff__") {
        staffIds.push(memberId);
      } else {
        const idx = squads.findIndex((s) => s.id === target);
        if (idx >= 0) squads[idx] = { ...squads[idx], memberIds: [...squads[idx].memberIds, memberId] };
        else squads.push({ id: target, name: t("written.org.newSquadFallback", "新小组"), memberIds: [memberId] });
      }
      return { ...prev, top: { ...(leadId ? { leadId } : {}), staffIds }, squads };
    });
  };

  const placementOf = (doc: OrgChartDocument, id: string) =>
    doc.top.leadId === id ? "__lead__" : doc.top.staffIds.includes(id) ? "__staff__"
      : (doc.squads.find((s) => s.memberIds.includes(id))?.id ?? "");

  const busyAny = saving || generating || reloading;
  const countText = standbyMembers.length
    ? t("written.org.countWithStandby", "{active} 成员 · {standby} 已停用", {
        active: activeMembers.length,
        standby: standbyMembers.length,
      })
    : t("written.org.countActive", "{active} 成员", { active: activeMembers.length });

  const placementOpts = useMemo(() => [
    { value: "__lead__", label: t("written.org.placeLead", "顶层 · 统筹") },
    { value: "__staff__", label: t("written.org.placeStaff", "顶层 · 旁挂") },
    ...(draft?.squads ?? []).map((sq) => ({
      value: sq.id,
      label: t("written.org.placeSquad", "小组 · {name}", { name: sq.name || sq.id }),
    })),
  ], [draft?.squads, locale]);

  const roleOpts = useMemo(() => [
    { value: "", label: t("written.org.roleUnassigned", "未指定岗位") },
    ...(draft?.roles ?? []).map((r) => ({ value: r.id, label: r.label || r.id })),
  ], [draft?.roles, locale]);

  const dutyFieldLabel = t("written.org.dutyLabel", "图上展示简介（由 AI 提炼，可微调）");

  return (
    <div className="woc-editor-wrap" data-org-editor-section="">
      <ConfigSectionCard
        title={t("written.org.title", "组织架构图")}
        count={countText}
        subtitle={t(
          "written.org.subtitle",
          "上方实时预览组织架构，需要微调分组、岗位或连线时展开下方配置；改动与 AI 生成草稿均随页面底部「保存」统一生效。",
        )}
        dirty={isDirty}
        actions={
          <>
            <Button
              size="small"
              variant="quiet"
              busy={generating}
              disabled={!loaded || busyAny || !activeMembers.length}
              title={t(
                "written.org.aiGenerateTip",
                "使用支持无头会话的可用 AI 身份分析当前成员职责并生成架构草稿",
              )}
              onClick={() => void generateDraft()}
            >
              <span>{t("written.org.aiGenerate", "AI 生成")}</span>
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={!loaded || !draft || busyAny}
              onClick={(e) => { previewBtnRef.current = e.currentTarget; setPreviewOpen(true); }}
            >
              <Icon name="maximize" /><span>{t("written.org.fullscreen", "全屏放大")}</span>
            </Button>
            {loaded && draft && draft.source !== "auto" && !pendingReset && (
              <Button size="small" variant="quiet" disabled={busyAny} onClick={markResetAuto}>
                <span>{t("written.org.resetAuto", "恢复自动")}</span>
              </Button>
            )}
          </>
        }
      >
        {!loaded ? (
          <div className="woc-editor-loading" data-org-editor-loading="">
            {loading ? <span>{t("written.org.readingText", "正在读取组织架构图…")}</span> : (
              <>
                <Notice tone="error" text={loadError || t("written.org.readFailed", "读取组织架构图失败")} />
                <Button size="small" variant="quiet" onClick={() => void fetchChart({ force: true })}>
                  {t("written.org.retryRead", "重新读取")}
                </Button>
              </>
            )}
          </div>
        ) : draft ? (
          <div className="woc-editor-body" inert={busyAny || undefined} aria-busy={busyAny || undefined}>
            {pendingReset && (
              <Notice
                tone="info"
                text={t(
                  "written.org.pendingResetNotice",
                  "已标记恢复自动推导：点击页面底部「保存」后将清除自定义组织架构并恢复自动推导。",
                )}
                actions={
                  <Button size="small" variant="quiet" onClick={cancelResetAuto}>
                    {t("written.org.cancelResetAuto", "撤销恢复自动")}
                  </Button>
                }
              />
            )}
            {warning && <Notice tone="warn" text={warning} />}

            {/* Upper half: live embedded canvas sharing the single draft with fullscreen OrgChartModal */}
            <div className="woc-canvas-embed" data-org-embedded-canvas="">
              {previewOpen ? (
                <div className="woc-canvas-empty">
                  {t("written.org.fullscreenActive", "正在全屏放大视图中预览组织架构图…")}
                </div>
              ) : (
                <OrgChartCanvas
                  mode="embedded"
                  group={group}
                  chart={draft}
                  statuses={statuses}
                  memberAvatars={memberAvatars}
                />
              )}
            </div>

            {/* Lower half: collapsed-by-default fine-tune configuration */}
            <section className="woc-acc" data-open={configExpanded ? "true" : "false"} data-org-config-acc="">
              <button
                type="button"
                className="woc-acc-head"
                data-org-config-toggle=""
                aria-expanded={configExpanded}
                aria-controls={configPanelId}
                onClick={() => setConfigExpanded((prev) => !prev)}
              >
                <span className="woc-acc-title-wrap">
                  <span className="woc-acc-title">{t("written.org.fineTuneTitle", "微调架构配置")}</span>
                  <span className="woc-acc-meta">
                    {t("written.org.fineTuneMeta", "{squads} 小组 · {roles} 岗位 · {relations} 连线", {
                      squads: draft.squads.length,
                      roles: draft.roles.length,
                      relations: draft.relations.length,
                    })}
                  </span>
                </span>
                <span className="woc-acc-right">
                  <span className="woc-acc-hint">
                    {configExpanded
                      ? t("written.org.fineTuneCollapse", "收起")
                      : t("written.org.fineTuneExpand", "展开微调")}
                  </span>
                  <span className="woc-acc-chevron" aria-hidden="true">
                    <svg viewBox="0 0 16 16"><path d="M4 6.5L8 10.5L12 6.5" /></svg>
                  </span>
                </span>
              </button>

              <div id={configPanelId} className="woc-acc-panel">
                <div className="woc-acc-panel-inner" inert={!configExpanded || undefined}>
                  <div className="woc-acc-content">
                    <Field
                      label={t("written.org.summaryLabel", "架构一句话摘要（选填，1–48 字）")}
                      htmlFor={`woc-summary-${workspaceId}`}
                    >
                      <input
                        id={`woc-summary-${workspaceId}`}
                        className="sp-input"
                        maxLength={48}
                        value={draft.summary ?? ""}
                        placeholder={t("written.org.summaryPh", "例如：1 统筹 + 1 总审旁挂 + 3 并行研发交付线")}
                        onChange={(e) => updateDraft((p) => ({ ...p, summary: e.target.value }))}
                      />
                    </Field>

                    <div className="woc-editor-tabs">
                      <PaperSegmented<EditorTab>
                        ariaLabel={t("written.org.tabAria", "组织架构微调分区")}
                        value={tab}
                        onChange={setTab}
                        options={[
                          {
                            value: "structure",
                            label: t("written.org.tabStructureRoles", "分组与岗位 ({count})", { count: activeMembers.length }),
                          },
                          {
                            value: "relations",
                            label: t("written.org.tabRelations", "协作脉络 ({count})", { count: draft.relations.length }),
                          },
                        ]}
                      />
                    </div>

                    {tab === "structure" && (
                      <div className="woc-ed-panel">
                        <div className="woc-ed-block">
                          <div className="woc-ed-subhead">
                            <span>{t("written.org.squadsHeading", "并行小组（Squad）")}</span>
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={draft.squads.length >= 12}
                              onClick={() => updateDraft((p) => ({
                                ...p,
                                squads: [
                                  ...p.squads,
                                  {
                                    id: nextId("squad", p.squads.map((s) => s.id)),
                                    name: t("written.org.newSquadDefault", "小组 {n}", { n: p.squads.length + 1 }),
                                    memberIds: [],
                                  },
                                ],
                              }))}
                            >
                              <Icon name="plus" /><span>{t("written.org.addSquad", "新增小组")}</span>
                            </Button>
                          </div>

                          {draft.squads.length > 0 && (
                            <div className="woc-ed-list">
                              {draft.squads.map((sq, idx) => {
                                const hasMembers = sq.memberIds.length > 0 || (sq.standbyIds?.length ?? 0) > 0;
                                return (
                                  <div key={sq.id} className="woc-ed-squad-row">
                                    <input
                                      className="sp-input"
                                      maxLength={16}
                                      aria-label={t("written.org.squadNameAria", "小组 {n} 名称", { n: idx + 1 })}
                                      value={sq.name}
                                      placeholder={t("written.org.squadNamePh", "小组名称")}
                                      onChange={(e) => updateDraft((p) => ({
                                        ...p,
                                        squads: p.squads.map((s) => (s.id === sq.id ? { ...s, name: e.target.value } : s)),
                                      }))}
                                    />
                                    <input
                                      className="sp-input"
                                      maxLength={28}
                                      aria-label={t("written.org.squadFocusAria", "小组 {n} 方向说明", { n: idx + 1 })}
                                      value={sq.focus ?? ""}
                                      placeholder={t("written.org.squadFocusPh", "方向说明（选填）")}
                                      onChange={(e) => updateDraft((p) => ({
                                        ...p,
                                        squads: p.squads.map((s) => (s.id === sq.id ? { ...s, focus: e.target.value } : s)),
                                      }))}
                                    />
                                    <button
                                      type="button"
                                      className="woc-icon-btn"
                                      aria-label={t("written.org.squadDeleteAria", "删除小组 {name}", { name: sq.name })}
                                      disabled={hasMembers}
                                      title={
                                        hasMembers
                                          ? t("written.org.squadDeleteBlocked", "请先移出该组成员再删除")
                                          : t("written.org.squadDeleteEmpty", "删除空小组")
                                      }
                                      onClick={() => updateDraft((p) => ({ ...p, squads: p.squads.filter((s) => s.id !== sq.id) }))}
                                    >
                                      <Icon name="trash" />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>

                        <div className="woc-ed-block">
                          <div className="woc-ed-subhead">
                            <span>{t("written.org.rolesHeading", "岗位与色标")}</span>
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={draft.roles.length >= 16}
                              onClick={() => updateDraft((p) => ({
                                ...p,
                                roles: [
                                  ...p.roles,
                                  {
                                    id: nextId("role", p.roles.map((r) => r.id)),
                                    label: t("written.org.newRoleDefault", "新岗位"),
                                    tone: "working",
                                  },
                                ],
                              }))}
                            >
                              <Icon name="plus" /><span>{t("written.org.addRole", "新增岗位")}</span>
                            </Button>
                          </div>
                          {draft.roles.length > 0 && (
                            <div className="woc-ed-list">
                              {draft.roles.map((role) => (
                                <div key={role.id} className="woc-ed-role-row">
                                  <div className="woc-ed-role-name-wrap">
                                    <span className="woc-role-dot" data-role-tone={role.tone} aria-hidden="true" />
                                    <input
                                      className="sp-input"
                                      maxLength={12}
                                      aria-label={t("written.org.roleNameAria", "岗位名称 {label}", { label: role.label })}
                                      value={role.label}
                                      placeholder={t("written.org.roleNamePh", "岗位短名（1–12 字）")}
                                      onChange={(e) => updateDraft((p) => ({
                                        ...p,
                                        roles: p.roles.map((r) => (r.id === role.id ? { ...r, label: e.target.value } : r)),
                                      }))}
                                    />
                                  </div>
                                  <div
                                    className="woc-tone-picker"
                                    role="group"
                                    aria-label={t("written.org.toneAria", "{label} 颜色", { label: role.label || role.id })}
                                  >
                                    {toneOpts.map((opt) => {
                                      const checked = role.tone === opt.value;
                                      return (
                                        <button
                                          key={opt.value}
                                          type="button"
                                          aria-pressed={checked}
                                          data-role-tone={opt.value}
                                          className={`woc-tone-btn${checked ? " is-active" : ""}`}
                                          onClick={() => updateDraft((p) => ({
                                            ...p,
                                            roles: p.roles.map((r) => (r.id === role.id ? { ...r, tone: opt.value as OrgChartRoleTone } : r)),
                                          }))}
                                        >
                                          <span className="woc-role-dot" data-role-tone={opt.value} aria-hidden="true" />
                                          <span>{opt.label}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                  <button
                                    type="button"
                                    className="woc-icon-btn"
                                    aria-label={t("written.org.roleDeleteAria", "删除岗位 {label}", { label: role.label })}
                                    onClick={() => updateDraft((p) => ({
                                      ...p,
                                      roles: p.roles.filter((r) => r.id !== role.id),
                                      nodes: Object.fromEntries(
                                        Object.entries(p.nodes).map(([k, v]) => [k, v.roleId === role.id ? { ...v, roleId: undefined } : v]),
                                      ),
                                    }))}
                                  >
                                    <Icon name="trash" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="woc-ed-block">
                          <div className="woc-ed-subhead">
                            <span>{t("written.org.membersHeading", "成员归属与图上展示简介")}</span>
                            <span className="woc-ed-subnote">{dutyFieldLabel}</span>
                          </div>
                          <div className="woc-ed-members">
                            {activeMembers.map((m) => {
                              const meta = draft.nodes[m.id] ?? { duty: "" };
                              const mName = memberDisplayName(m, identities);
                              return (
                                <div key={m.id} className="woc-ed-member-row">
                                  <span className="woc-ed-member-name" title={mName}>{mName}</span>
                                  <Select
                                    size="small"
                                    ariaLabel={t("written.org.memberPlaceAria", "{name} 位置", { name: mName })}
                                    value={placementOf(draft, m.id)}
                                    options={placementOpts}
                                    onChange={(v) => moveActiveMember(m.id, v)}
                                  />
                                  <Select
                                    size="small"
                                    ariaLabel={t("written.org.memberRoleAria", "{name} 岗位", { name: mName })}
                                    value={meta.roleId ?? ""}
                                    options={roleOpts}
                                    onChange={(v) => updateDraft((p) => ({
                                      ...p,
                                      nodes: { ...p.nodes, [m.id]: { ...meta, roleId: v || undefined } },
                                    }))}
                                  />
                                  <input
                                    className="sp-input woc-ed-duty-input"
                                    maxLength={40}
                                    aria-label={`${mName} ${dutyFieldLabel}`}
                                    value={meta.duty}
                                    placeholder={t("written.org.dutyPh", "图上展示简介（由 AI 提炼，可微调）")}
                                    onChange={(e) => updateDraft((p) => ({
                                      ...p,
                                      nodes: { ...p.nodes, [m.id]: { ...meta, duty: e.target.value } },
                                    }))}
                                  />
                                </div>
                              );
                            })}
                          </div>

                          {standbyMembers.length > 0 && (
                            <div className="woc-ed-standby-note">
                              <span>{t("written.org.standbyNote", "停用 / 交棒席位（自动虚线收底）：")}</span>
                              {standbyMembers.map((m) => (
                                <span key={m.id} className="woc-standby-chip">{memberDisplayName(m, identities)}</span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {tab === "relations" && (
                      <div className="woc-ed-panel">
                        <div className="woc-ed-subhead">
                          <span>{t("written.org.relationsHeading", "按需点亮的跨位协作脉络（默认画布隐藏、0 交叉）")}</span>
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={activeMembers.length < 2 || draft.relations.length >= 80}
                            onClick={() => updateDraft((p) => ({
                              ...p,
                              relations: [...p.relations, { from: activeMembers[0].id, to: activeMembers[1].id, kind: "flow", label: "" }],
                            }))}
                          >
                            <Icon name="plus" /><span>{t("written.org.addRelation", "新增连线")}</span>
                          </Button>
                        </div>
                        {draft.relations.length === 0 ? (
                          <div className="woc-ed-empty">
                            {t("written.org.relationsEmpty", "暂无协作连线，点「新增连线」或「AI 生成」自动提炼上下游与审查脉络。")}
                          </div>
                        ) : (
                          <div className="woc-ed-list">
                            {draft.relations.map((rel, idx) => (
                              <div key={`${rel.from}-${rel.to}-${idx}`} className="woc-ed-rel-row">
                                <Select
                                  size="small"
                                  ariaLabel={t("written.org.relFromAria", "连线 {n} 起点", { n: idx + 1 })}
                                  value={rel.from}
                                  options={memberOpts}
                                  onChange={(v) => updateDraft((p) => ({
                                    ...p,
                                    relations: p.relations.map((r, i) => (i === idx ? { ...r, from: v } : r)),
                                  }))}
                                />
                                <Select
                                  size="small"
                                  ariaLabel={t("written.org.relKindAria", "连线 {n} 类型", { n: idx + 1 })}
                                  value={rel.kind}
                                  options={relationKindOpts}
                                  onChange={(v) => updateDraft((p) => ({
                                    ...p,
                                    relations: p.relations.map((r, i) => (i === idx ? { ...r, kind: v as OrgChartRelationKind } : r)),
                                  }))}
                                />
                                <Select
                                  size="small"
                                  ariaLabel={t("written.org.relToAria", "连线 {n} 终点", { n: idx + 1 })}
                                  value={rel.to}
                                  options={memberOpts}
                                  onChange={(v) => updateDraft((p) => ({
                                    ...p,
                                    relations: p.relations.map((r, i) => (i === idx ? { ...r, to: v } : r)),
                                  }))}
                                />
                                <input
                                  className="sp-input"
                                  maxLength={10}
                                  aria-label={t("written.org.relLabelAria", "连线 {n} 短标签", { n: idx + 1 })}
                                  value={rel.label ?? ""}
                                  placeholder={t("written.org.relLabelPh", "短标（选填）")}
                                  onChange={(e) => updateDraft((p) => ({
                                    ...p,
                                    relations: p.relations.map((r, i) => (i === idx ? { ...r, label: e.target.value } : r)),
                                  }))}
                                />
                                <button
                                  type="button"
                                  className="woc-icon-btn"
                                  aria-label={t("written.org.relDeleteAria", "删除连线 {n}", { n: idx + 1 })}
                                  onClick={() => updateDraft((p) => ({
                                    ...p,
                                    relations: p.relations.filter((_, i) => i !== idx),
                                  }))}
                                >
                                  <Icon name="trash" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </section>
          </div>
        ) : null}
      </ConfigSectionCard>

      <LightDialog
        open={conflict}
        size="sm"
        title={t("written.org.conflictTitle", "组织架构图存在新版本冲突")}
        onClose={() => {
          if (!saving) setConflict(false);
        }}
        footer={
          <div className="woc-conflict-actions">
            <Button size="small" variant="quiet" disabled={saving} onClick={() => setConflict(false)}>
              {t("written.action.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={saving}
              data-org-conflict-reload=""
              onClick={() => void fetchChart({ force: true })}
            >
              {t("written.org.conflictReload", "重新载入最新图谱")}
            </Button>
            <Button
              size="small"
              variant="primary"
              busy={saving}
              data-org-conflict-overwrite=""
              onClick={() => void onForceOverwriteSave?.()}
            >
              {t("written.org.conflictOverwrite", "强制覆盖保存")}
            </Button>
          </div>
        }
      >
        <p style={{ margin: 0 }}>
          {t(
            "written.org.conflictNotice",
            "盘上组织架构图已被其他操作更新（ORG_CHART_CONFLICT），已完整保留你的本地草稿。",
          )}
        </p>
      </LightDialog>

      {previewOpen && draft && (
        <OrgChartModal
          open={previewOpen}
          workspaceId={workspaceId}
          group={group}
          chart={draft}
          stale={stale}
          warning={warning}
          statuses={statuses}
          memberAvatars={memberAvatars}
          returnFocusTo={previewBtnRef.current}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}
