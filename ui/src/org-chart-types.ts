import { useCallback, useEffect, useRef, useState } from "react";
import { useUiBridge, useUiEvent, formatVortexError, type StatusTone } from "@hikoo-core/ai-weaver-ui/react";
import type {
  OrgChartDocument,
  OrgChartGetResult,
  OrgChartNodeMeta,
  OrgChartRelation,
  OrgChartRelationKind,
  OrgChartRole,
  OrgChartRoleTone,
  OrgChartSource,
  OrgChartSquad,
  OrgChartTop,
} from "../../src/org-chart.js";
import { statusLabel, statusTone, type Group, type MemberStatusItem, type TuiTakeoverStatus } from "./types.js";
import { t } from "./i18n.js";

export type {
  OrgChartDocument,
  OrgChartGetResult,
  OrgChartNodeMeta,
  OrgChartRelation,
  OrgChartRelationKind,
  OrgChartRole,
  OrgChartRoleTone,
  OrgChartSource,
  OrgChartSquad,
  OrgChartTop,
};
export type MemberTuiState = TuiTakeoverStatus;
export type LiveMemberStatus = MemberStatusItem;

export const ORG_CHART_VIEW_STORAGE_KEY = "hikoo.members.view";

export const ORG_RELATION_LABELS: Record<OrgChartRelationKind, string> = {
  flow: "上下游",
  review: "审查把关",
  pair: "结对协同",
};

export const ORG_SOURCE_LABELS: Record<OrgChartSource, string> = {
  auto: "自动推导",
  ai: "AI 生成",
  manual: "手动微调",
};

export const ORG_ROLE_TONE_OPTIONS: readonly { value: OrgChartRoleTone; label: string }[] = [
  { value: "brand", label: "朱红" },
  { value: "working", label: "靛蓝" },
  { value: "ok", label: "竹绿" },
  { value: "waiting", label: "琥珀" },
  { value: "muted", label: "墨灰" },
];

export const ORG_RELATION_KIND_OPTIONS: readonly { value: OrgChartRelationKind; label: string }[] = [
  { value: "flow", label: "上下游" },
  { value: "review", label: "审查把关" },
  { value: "pair", label: "结对协同" },
];

export function orgRelationLabel(kind: OrgChartRelationKind): string {
  return t(`written.org.rel.${kind}`, ORG_RELATION_LABELS[kind]);
}

export function orgSourceLabel(source: OrgChartSource): string {
  return t(`written.org.source.${source}`, ORG_SOURCE_LABELS[source]);
}

export function orgRoleToneOptions(): readonly { value: OrgChartRoleTone; label: string }[] {
  return ORG_ROLE_TONE_OPTIONS.map((opt) => ({
    value: opt.value,
    label: t(`written.org.tone.${opt.value}`, opt.label),
  }));
}

export function orgRelationKindOptions(): readonly { value: OrgChartRelationKind; label: string }[] {
  return ORG_RELATION_KIND_OPTIONS.map((opt) => ({
    value: opt.value,
    label: t(`written.org.rel.${opt.value}`, opt.label),
  }));
}

export function isMemberInTui(live?: LiveMemberStatus): boolean {
  return Boolean(live?.tui);
}

/** Counts as "工作中" in the 264px narrow sidebar filter (includes #7 TUI takeover). */
export function isMemberWorkingOrTui(live?: LiveMemberStatus): boolean {
  if (!live) return false;
  if (live.tui) return true;
  const state = live.status?.state;
  return state === "running" || state === "starting";
}

/** True when inline quick button should offer Stop rather than Start (aligned with MembersPane list). */
export function isMemberRunningSession(live?: LiveMemberStatus): boolean {
  if (!live) return false;
  if (live.tui) return true;
  const state = live.status?.state;
  return state === "running" || state === "starting" || state === "idle" || state === "unknown";
}

export function memberLiveBadge(live?: LiveMemberStatus): {
  label: string;
  tone: StatusTone;
  inTui: boolean;
} {
  if (live?.tui) {
    return { label: t("written.org.tuiChip", "TUI 接管"), tone: "working", inTui: true };
  }
  const state = live?.status?.state ?? "stopped";
  return {
    label: statusLabel(state),
    tone: statusTone(state),
    inTui: false,
  };
}

export interface OrgChartSavePayload {
  summary?: string;
  top: OrgChartTop;
  roles: OrgChartRole[];
  squads: OrgChartSquad[];
  nodes: Record<string, OrgChartNodeMeta>;
  relations: OrgChartRelation[];
}

export function toOrgChartSavePayload(chart: OrgChartDocument): OrgChartSavePayload {
  const summary = chart.summary?.trim();
  const roles = chart.roles.map((r) => ({ id: r.id.trim(), label: r.label.trim(), tone: r.tone }));
  const roleIds = new Set(roles.map((r) => r.id));
  const squads = chart.squads.map((s) => ({
    id: s.id.trim(),
    name: s.name.trim(),
    ...(s.focus?.trim() ? { focus: s.focus.trim() } : {}),
    memberIds: [...s.memberIds],
    ...(s.standbyIds?.length ? { standbyIds: [...s.standbyIds] } : {}),
  }));
  const nodes: Record<string, OrgChartNodeMeta> = {};
  for (const [id, meta] of Object.entries(chart.nodes)) {
    const duty = meta.duty.trim();
    const roleId = meta.roleId && roleIds.has(meta.roleId) ? meta.roleId : undefined;
    nodes[id] = { ...(roleId ? { roleId } : {}), duty: duty || "协同成员" };
  }
  const relations = chart.relations
    .filter((r) => r.from && r.to && r.from !== r.to)
    .map((r) => ({
      from: r.from,
      to: r.to,
      kind: r.kind,
      ...(r.label?.trim() ? { label: r.label.trim() } : {}),
    }));
  return {
    ...(summary ? { summary } : {}),
    top: {
      ...(chart.top.leadId ? { leadId: chart.top.leadId } : {}),
      staffIds: [...chart.top.staffIds],
    },
    roles,
    squads,
    nodes,
    relations,
  };
}

/**
 * F4: Reconcile an unsaved editor draft when group membership/disabled state changes,
 * preserving remaining manual edits (roles, squad names, duties, valid relations).
 */
export function pruneOrgChartDraftForGroup(draft: OrgChartDocument, group: Group): OrgChartDocument {
  const activeIds = new Set(group.members.filter((m) => m.disabled !== true).map((m) => m.id));
  const disabledIds = new Set(group.members.filter((m) => m.disabled === true).map((m) => m.id));
  const allIds = new Set(group.members.map((m) => m.id));
  const placedActive = new Set<string>();
  const placedStandby = new Set<string>();

  const leadId = draft.top.leadId && activeIds.has(draft.top.leadId) ? draft.top.leadId : undefined;
  if (leadId) placedActive.add(leadId);

  const staffIds = draft.top.staffIds.filter((id) => {
    if (!activeIds.has(id) || placedActive.has(id)) return false;
    placedActive.add(id);
    return true;
  });

  const squads: OrgChartSquad[] = draft.squads.map((sq) => {
    const nextActive: string[] = [];
    const nextStandby: string[] = [];
    for (const id of sq.memberIds) {
      if (activeIds.has(id) && !placedActive.has(id)) {
        placedActive.add(id);
        nextActive.push(id);
      } else if (disabledIds.has(id) && !placedStandby.has(id)) {
        placedStandby.add(id);
        nextStandby.push(id);
      }
    }
    for (const id of sq.standbyIds ?? []) {
      if (disabledIds.has(id) && !placedStandby.has(id)) {
        placedStandby.add(id);
        nextStandby.push(id);
      } else if (activeIds.has(id) && !placedActive.has(id)) {
        placedActive.add(id);
        nextActive.push(id);
      }
    }
    return {
      ...sq,
      memberIds: nextActive,
      ...(nextStandby.length ? { standbyIds: nextStandby } : { standbyIds: undefined }),
    };
  });

  // Ensure any newly disabled member (e.g. former lead/staff) lands in a standby bucket.
  const orphanStandby = [...disabledIds].filter((id) => !placedStandby.has(id));
  if (orphanStandby.length) {
    if (squads.length === 0) {
      squads.push({ id: "squad-1", name: "团队成员", memberIds: [], standbyIds: orphanStandby });
    } else {
      squads[0] = { ...squads[0], standbyIds: [...(squads[0].standbyIds ?? []), ...orphanStandby] };
    }
  }

  // Keep user-created empty squads in the live editor draft; backend reconcile trims unused ones on save.
  const nodes: Record<string, OrgChartNodeMeta> = {};
  for (const [id, meta] of Object.entries(draft.nodes)) {
    if (allIds.has(id)) nodes[id] = meta;
  }
  const relations = draft.relations.filter(
    (rel) => rel.from !== rel.to && activeIds.has(rel.from) && activeIds.has(rel.to),
  );
  return {
    ...draft,
    top: { ...(leadId ? { leadId } : {}), staffIds },
    squads,
    nodes,
    relations,
  };
}

export interface UseOrgChartDataState {
  result: OrgChartGetResult | null;
  loading: boolean;
  error: string;
  reload: () => Promise<void>;
}

/**
 * Single authoritative read hook for org-chart views (zero duplicate frontend auto-inference).
 * Re-fetches on workspace change and direct `hikoo.as-ai-has-written.changed` events.
 */
export function useOrgChartData(workspaceId: string, enabled = true): UseOrgChartDataState {
  const bridge = useUiBridge();
  const [result, setResult] = useState<OrgChartGetResult | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const seqRef = useRef(0);

  const reload = useCallback(async () => {
    if (!bridge || !workspaceId || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await bridge.invoke<OrgChartGetResult>("orgChart.get", { workspaceId });
      if (seq !== seqRef.current) return;
      setResult(res);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(formatVortexError(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [bridge, workspaceId, enabled]);

  useEffect(() => {
    setResult(null);
    setError("");
    if (!enabled) {
      setLoading(false);
      return;
    }
    void reload();
  }, [workspaceId, enabled, reload]);

  useUiEvent<{ workspaceId?: string; orgChartChanged?: boolean; groupChanged?: boolean }>(
    "hikoo.as-ai-has-written.changed",
    (payload) => {
      if (!enabled || !payload) return;
      if (payload.workspaceId && payload.workspaceId !== workspaceId) return;
      if (payload.orgChartChanged || payload.groupChanged) {
        void reload();
      }
    },
  );

  return { result, loading, error, reload };
}
