import {
  supportsTuiLaunch,
  type CoreIdentityRef,
  type CoreIdentityResolvedTool,
  type OpenTuiResult,
  type TerminalActivityState,
  type TerminalExitEvent,
  type TerminalSessionInfo,
  type TerminalStateEvent,
} from "@hikoo-core/ai-law-contracts";
import type { SessionVisualState } from "./relay-workspace-tree.js";
import {
  encodeSecretaryIdentityKey,
  resolveMemberIdentity,
  type AdapterCapabilitiesMap,
  type CliGroup,
  type CliGroupLayoutNode,
  type CliGroupPane,
  type CliGroupPaneKind,
  type MainSectionNavPayload,
  type StandardIdentityItem,
  type ToolCatalog,
} from "./types.js";

export const MAX_CLI_GROUP_PANES = 8;
export const MIN_CLI_SPLIT_RATIO = 0.15;
export const MAX_CLI_SPLIT_RATIO = 0.85;
export const DEFAULT_CLI_SPLIT_RATIO = 0.5;
export const QUICK_CLI_GROUP_ID = "quick-terminals";
export const CLI_NAV_DEDUPE_TTL_MS = 1500;

export type CliGroupLayoutPreset = "single" | "columns-2" | "rows-2" | "grid-4";

export interface CliNavDedupeRecord {
  key: string;
  at: number;
}

export function clampCliSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_CLI_SPLIT_RATIO;
  return Math.max(MIN_CLI_SPLIT_RATIO, Math.min(MAX_CLI_SPLIT_RATIO, Math.round(ratio * 1000) / 1000));
}

export function makeCliId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const stamp = Date.now().toString(36).slice(-5);
  return `${prefix}-${stamp}${rand}`.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

export function collectLayoutPaneIds(node: CliGroupLayoutNode, out: string[] = []): string[] {
  if (node.type === "leaf") {
    out.push(node.paneId);
    return out;
  }
  collectLayoutPaneIds(node.first, out);
  collectLayoutPaneIds(node.second, out);
  return out;
}

export function layoutContainsPane(node: CliGroupLayoutNode, paneId: string): boolean {
  if (node.type === "leaf") return node.paneId === paneId;
  return layoutContainsPane(node.first, paneId) || layoutContainsPane(node.second, paneId);
}

export function splitLayoutPane(
  node: CliGroupLayoutNode,
  targetPaneId: string,
  newPaneId: string,
  direction: "horizontal" | "vertical",
  splitId = makeCliId("split"),
): CliGroupLayoutNode {
  if (node.type === "leaf") {
    if (node.paneId !== targetPaneId) return node;
    return {
      type: "split",
      id: splitId,
      direction,
      ratio: DEFAULT_CLI_SPLIT_RATIO,
      first: node,
      second: { type: "leaf", paneId: newPaneId },
    };
  }
  const first = splitLayoutPane(node.first, targetPaneId, newPaneId, direction, splitId);
  if (first !== node.first) return { ...node, first };
  const second = splitLayoutPane(node.second, targetPaneId, newPaneId, direction, splitId);
  if (second !== node.second) return { ...node, second };
  return node;
}

export function removeLayoutPane(
  node: CliGroupLayoutNode,
  targetPaneId: string,
): CliGroupLayoutNode | null {
  if (node.type === "leaf") {
    return node.paneId === targetPaneId ? null : node;
  }
  const nextFirst = removeLayoutPane(node.first, targetPaneId);
  if (nextFirst === null) return node.second;
  const nextSecond = removeLayoutPane(node.second, targetPaneId);
  if (nextSecond === null) return node.first;
  if (nextFirst === node.first && nextSecond === node.second) return node;
  return { ...node, first: nextFirst, second: nextSecond };
}

export function updateLayoutSplitRatio(
  node: CliGroupLayoutNode,
  splitId: string,
  nextRatio: number,
): CliGroupLayoutNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) {
    const clamped = clampCliSplitRatio(nextRatio);
    return clamped === node.ratio ? node : { ...node, ratio: clamped };
  }
  const first = updateLayoutSplitRatio(node.first, splitId, nextRatio);
  if (first !== node.first) return { ...node, first };
  const second = updateLayoutSplitRatio(node.second, splitId, nextRatio);
  if (second !== node.second) return { ...node, second };
  return node;
}

export function buildPresetLayout(
  preset: CliGroupLayoutPreset,
  paneIds: readonly string[],
  makeSplitId: () => string = () => makeCliId("split"),
): CliGroupLayoutNode {
  const ids = paneIds.slice(0, MAX_CLI_GROUP_PANES);
  const attachOverflow = (root: CliGroupLayoutNode, usedCount: number): CliGroupLayoutNode => {
    let acc = root;
    for (let i = usedCount; i < ids.length; i += 1) {
      const targetId = ids[i - 1]!;
      const dir = i % 2 === 0 ? "vertical" : "horizontal";
      acc = splitLayoutPane(acc, targetId, ids[i]!, dir, makeSplitId());
    }
    return acc;
  };
  if (ids.length <= 1) {
    return { type: "leaf", paneId: ids[0]! };
  }
  if (preset === "single") {
    return attachOverflow({ type: "leaf", paneId: ids[0]! }, 1);
  }
  if (preset === "columns-2") {
    return attachOverflow(
      {
        type: "split",
        id: makeSplitId(),
        direction: "horizontal",
        ratio: DEFAULT_CLI_SPLIT_RATIO,
        first: { type: "leaf", paneId: ids[0]! },
        second: { type: "leaf", paneId: ids[1]! },
      },
      2,
    );
  }
  if (preset === "rows-2") {
    return attachOverflow(
      {
        type: "split",
        id: makeSplitId(),
        direction: "vertical",
        ratio: DEFAULT_CLI_SPLIT_RATIO,
        first: { type: "leaf", paneId: ids[0]! },
        second: { type: "leaf", paneId: ids[1]! },
      },
      2,
    );
  }
  // grid-4 (handles 2, 3, 4, or 5..8 cleanly without dropping any pane)
  if (ids.length === 2) {
    return buildPresetLayout("columns-2", ids, makeSplitId);
  }
  if (ids.length === 3) {
    return {
      type: "split",
      id: makeSplitId(),
      direction: "horizontal",
      ratio: DEFAULT_CLI_SPLIT_RATIO,
      first: { type: "leaf", paneId: ids[0]! },
      second: {
        type: "split",
        id: makeSplitId(),
        direction: "vertical",
        ratio: DEFAULT_CLI_SPLIT_RATIO,
        first: { type: "leaf", paneId: ids[1]! },
        second: { type: "leaf", paneId: ids[2]! },
      },
    };
  }
  return attachOverflow(
    {
      type: "split",
      id: makeSplitId(),
      direction: "vertical",
      ratio: DEFAULT_CLI_SPLIT_RATIO,
      first: {
        type: "split",
        id: makeSplitId(),
        direction: "horizontal",
        ratio: DEFAULT_CLI_SPLIT_RATIO,
        first: { type: "leaf", paneId: ids[0]! },
        second: { type: "leaf", paneId: ids[1]! },
      },
      second: {
        type: "split",
        id: makeSplitId(),
        direction: "horizontal",
        ratio: DEFAULT_CLI_SPLIT_RATIO,
        first: { type: "leaf", paneId: ids[2]! },
        second: { type: "leaf", paneId: ids[3]! },
      },
    },
    4,
  );
}

export function presetPaneCount(preset: CliGroupLayoutPreset): number {
  switch (preset) {
    case "single":
      return 1;
    case "columns-2":
    case "rows-2":
      return 2;
    case "grid-4":
      return 4;
  }
}

export function cycleLayoutPaneId(
  node: CliGroupLayoutNode,
  currentPaneId: string | undefined,
  delta: -1 | 1,
): string | null {
  const ordered = collectLayoutPaneIds(node);
  if (ordered.length === 0) return null;
  if (!currentPaneId) return ordered[0] ?? null;
  const idx = ordered.indexOf(currentPaneId);
  if (idx < 0) return ordered[0] ?? null;
  return ordered[(idx + delta + ordered.length) % ordered.length] ?? null;
}

export function appendPaneToGroup(
  group: CliGroup,
  newPane: CliGroupPane,
  options?: { targetPaneId?: string; direction?: "horizontal" | "vertical"; splitId?: string },
): CliGroup | null {
  if (group.panes.length >= MAX_CLI_GROUP_PANES) return null;
  if (group.panes.some((p) => p.id === newPane.id)) return null;
  const orderedIds = collectLayoutPaneIds(group.layout);
  const targetPaneId =
    (options?.targetPaneId && orderedIds.includes(options.targetPaneId) ? options.targetPaneId : undefined) ??
    (group.activePaneId && orderedIds.includes(group.activePaneId) ? group.activePaneId : undefined) ??
    orderedIds[orderedIds.length - 1];
  if (!targetPaneId) return null;
  const direction = options?.direction ?? (group.panes.length % 2 === 1 ? "horizontal" : "vertical");
  return {
    ...group,
    layout: splitLayoutPane(group.layout, targetPaneId, newPane.id, direction, options?.splitId),
    panes: [...group.panes, newPane],
    activePaneId: newPane.id,
    zoomedPaneId: undefined,
    updatedAt: new Date().toISOString(),
  };
}

export function removePaneFromGroup(group: CliGroup, targetPaneId: string): CliGroup | null {
  if (group.panes.length <= 1) return null;
  const nextLayout = removeLayoutPane(group.layout, targetPaneId);
  if (!nextLayout) return null;
  const remaining = group.panes.filter((p) => p.id !== targetPaneId);
  if (remaining.length === 0) return null;
  const nextActive =
    group.activePaneId && group.activePaneId !== targetPaneId && remaining.some((p) => p.id === group.activePaneId)
      ? group.activePaneId
      : remaining[0]!.id;
  return {
    ...group,
    layout: nextLayout,
    panes: remaining,
    activePaneId: nextActive,
    zoomedPaneId: group.zoomedPaneId === targetPaneId ? undefined : group.zoomedPaneId,
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeCwdKey(cwd?: string | null): string {
  const raw = (cwd ?? "").trim();
  if (!raw) return "";
  return raw.replace(/[\\/]+$/, "") || raw;
}

export function shortCwdLabel(cwd?: string | null): string {
  const clean = normalizeCwdKey(cwd);
  if (!clean) return "";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join("/")}`;
}

function doesExitedSessionMatchPane(
  pane: CliGroupPane,
  session: TerminalSessionInfo,
): boolean {
  if (session.kind !== pane.kind) return false;
  const paneCwd = normalizeCwdKey(pane.worktreePath || pane.cwd);
  const sessCwd = normalizeCwdKey(session.cwd);
  if (paneCwd && sessCwd && paneCwd !== sessCwd) return false;
  if (
    typeof session.meta?.workspaceIsolation === "boolean" &&
    session.meta.workspaceIsolation !== Boolean(pane.workspaceIsolation)
  ) {
    return false;
  }
  if (pane.kind === "tui") {
    if (
      pane.identityRef?.identity &&
      session.meta?.identityId &&
      session.meta.identityId !== pane.identityRef.identity
    ) {
      return false;
    }
    if (pane.identityRef?.harness) {
      const sessEngine = session.meta?.harnessId?.trim() || session.meta?.targetId?.trim();
      if (sessEngine && sessEngine !== pane.identityRef.harness) return false;
    }
  }
  return true;
}

export function matchSessionForPane(
  groupId: string,
  pane: CliGroupPane,
  sessions: readonly TerminalSessionInfo[],
): TerminalSessionInfo | undefined {
  if (pane.lastTerminalId) {
    const direct = sessions.find((s) => s.terminalId === pane.lastTerminalId);
    if (direct) return direct;
  }
  const byMeta = sessions.filter(
    (s) => s.meta?.cliGroupId === groupId && s.meta?.cliPaneId === pane.id,
  );
  if (byMeta.length === 0) return undefined;
  const running = byMeta.find((s) => s.status === "running");
  if (running) return running;
  for (let i = byMeta.length - 1; i >= 0; i -= 1) {
    const candidate = byMeta[i]!;
    if (doesExitedSessionMatchPane(pane, candidate)) return candidate;
  }
  return undefined;
}

export type CliPaneVisualActivity = TerminalActivityState | "stopped";

export interface CliPaneRuntimeBadge {
  activity: CliPaneVisualActivity;
  isRunning: boolean;
  isExited: boolean;
  needsAttention: boolean;
  isErrorExit: boolean;
  tone: "working" | "ok" | "warn" | "error" | "idle";
}

export function deriveCliPaneRuntime(session?: TerminalSessionInfo): CliPaneRuntimeBadge {
  if (!session) {
    return {
      activity: "stopped",
      isRunning: false,
      isExited: false,
      needsAttention: false,
      isErrorExit: false,
      tone: "idle",
    };
  }
  if (session.status === "exited" || session.activity === "exited") {
    const isErrorExit = Boolean(session.signal) || (session.exitCode !== null && session.exitCode !== undefined && session.exitCode !== 0);
    return {
      activity: "exited",
      isRunning: false,
      isExited: true,
      needsAttention: isErrorExit,
      isErrorExit,
      tone: isErrorExit ? "error" : "idle",
    };
  }
  const act = session.activity ?? "active";
  if (act === "awaiting-input") {
    return {
      activity: "awaiting-input",
      isRunning: true,
      isExited: false,
      needsAttention: true,
      isErrorExit: false,
      tone: "warn",
    };
  }
  if (act === "starting" || act === "active") {
    return {
      activity: act,
      isRunning: true,
      isExited: false,
      needsAttention: false,
      isErrorExit: false,
      tone: "working",
    };
  }
  return {
    activity: "idle",
    isRunning: true,
    isExited: false,
    needsAttention: false,
    isErrorExit: false,
    tone: "ok",
  };
}

export interface CliGroupRuntimeSummary {
  paneCount: number;
  runningCount: number;
  activeCount: number;
  awaitingCount: number;
  errorExitCount: number;
  visualState: SessionVisualState;
  alertKind?: "error" | "warn";
}

export function summarizeCliGroupRuntime(
  group: CliGroup,
  sessions: readonly TerminalSessionInfo[],
): CliGroupRuntimeSummary {
  let runningCount = 0;
  let activeCount = 0;
  let awaitingCount = 0;
  let errorExitCount = 0;
  for (const pane of group.panes) {
    const badge = deriveCliPaneRuntime(matchSessionForPane(group.id, pane, sessions));
    if (badge.isRunning) runningCount += 1;
    if (badge.activity === "starting" || badge.activity === "active") activeCount += 1;
    if (badge.activity === "awaiting-input") awaitingCount += 1;
    if (badge.isErrorExit) errorExitCount += 1;
  }
  if (errorExitCount > 0) {
    return {
      paneCount: group.panes.length,
      runningCount,
      activeCount,
      awaitingCount,
      errorExitCount,
      visualState: "attention",
      alertKind: "error",
    };
  }
  if (awaitingCount > 0) {
    return {
      paneCount: group.panes.length,
      runningCount,
      activeCount,
      awaitingCount,
      errorExitCount,
      visualState: "attention",
      alertKind: "warn",
    };
  }
  if (activeCount > 0) {
    return {
      paneCount: group.panes.length,
      runningCount,
      activeCount,
      awaitingCount,
      errorExitCount,
      visualState: "working",
    };
  }
  return {
    paneCount: group.panes.length,
    runningCount,
    activeCount,
    awaitingCount,
    errorExitCount,
    visualState: "standby",
  };
}

export function summarizeCliSectionRuntime(
  groups: readonly CliGroup[],
  sessions: readonly TerminalSessionInfo[],
): { runningPanes: number; awaitingPanes: number; errorExitPanes: number } {
  let runningPanes = 0;
  let awaitingPanes = 0;
  let errorExitPanes = 0;
  for (const group of groups) {
    const summary = summarizeCliGroupRuntime(group, sessions);
    runningPanes += summary.runningCount;
    awaitingPanes += summary.awaitingCount;
    errorExitPanes += summary.errorExitCount;
  }
  return { runningPanes, awaitingPanes, errorExitPanes };
}

export type ExternalCliGroupResolution =
  | { kind: "existing-pane"; groupId: string; paneId: string }
  | { kind: "append-group"; groupId: string }
  | { kind: "create-group"; groupId: string; isQuickGroup: boolean };

/**
 * Resolves where an external CLI launch/resume (`path-of-ai`, `library-of-ai`,
 * `echoes-of-ai`, onboarding `write-code`) should land inside 主工作台「CLI 组」:
 * 1. Existing pane bound to `terminalId` (idempotent focus, 0 duplicates);
 * 2. Existing non-archived CLI group with matching `cwd` and `< 8` panes;
 * 3. Default non-archived `quick-terminals` group with `< 8` panes;
 * 4. Otherwise create `quick-terminals` (or a new quick group ID if occupied/full).
 */
export function resolveTargetCliGroupForExternalLaunch(
  groups: readonly CliGroup[],
  archivedKeys: ReadonlySet<string>,
  opts: { terminalId?: string; cwd?: string; sessionMeta?: { cliGroupId?: string; cliPaneId?: string } },
): ExternalCliGroupResolution {
  const termId = opts.terminalId?.trim();
  if (termId) {
    for (const group of groups) {
      const hit = group.panes.find((p) => p.lastTerminalId === termId);
      if (hit) return { kind: "existing-pane", groupId: group.id, paneId: hit.id };
    }
    if (opts.sessionMeta?.cliGroupId && opts.sessionMeta?.cliPaneId) {
      const grp = groups.find((g) => g.id === opts.sessionMeta!.cliGroupId);
      if (grp && grp.panes.some((p) => p.id === opts.sessionMeta!.cliPaneId)) {
        return { kind: "existing-pane", groupId: grp.id, paneId: opts.sessionMeta.cliPaneId };
      }
    }
  }
  const cwdKey = normalizeCwdKey(opts.cwd);
  if (cwdKey) {
    const cwdMatch = groups.find(
      (g) =>
        !archivedKeys.has(`cli:${g.id}`) &&
        g.panes.length < MAX_CLI_GROUP_PANES &&
        (normalizeCwdKey(g.defaultCwd) === cwdKey ||
          g.panes.some((p) => normalizeCwdKey(p.cwd) === cwdKey)),
    );
    if (cwdMatch) return { kind: "append-group", groupId: cwdMatch.id };
  }
  const quick = groups.find((g) => g.id === QUICK_CLI_GROUP_ID);
  if (quick && !archivedKeys.has(`cli:${quick.id}`) && quick.panes.length < MAX_CLI_GROUP_PANES) {
    return { kind: "append-group", groupId: quick.id };
  }
  if (!quick) {
    return { kind: "create-group", groupId: QUICK_CLI_GROUP_ID, isQuickGroup: true };
  }
  return { kind: "create-group", groupId: makeCliId("cli"), isQuickGroup: false };
}

export function buildCliNavDedupeKey(payload: MainSectionNavPayload): string {
  return JSON.stringify([
    payload.tab ?? null,
    payload.action ?? null,
    payload.itemId ?? null,
    normalizeCwdKey(payload.cwd) || null,
    payload.selectedHarnessId ?? null,
  ]);
}

export function consumeCliNavDedupe(
  prev: CliNavDedupeRecord | null | undefined,
  payload: MainSectionNavPayload,
  nowMs = Date.now(),
  ttlMs = CLI_NAV_DEDUPE_TTL_MS,
): { accepted: boolean; record: CliNavDedupeRecord } {
  const key = buildCliNavDedupeKey(payload);
  if (prev?.key === key && nowMs - prev.at < ttlMs) {
    return { accepted: false, record: prev };
  }
  return { accepted: true, record: { key, at: nowMs } };
}

export function stripCliNavParamsFromHash(rawHash: string): string {
  if (!rawHash) return rawHash;
  const qIdx = rawHash.indexOf("?");
  const plainPrefix = rawHash.startsWith("#") ? "#" : "";
  const query = rawHash.slice(qIdx >= 0 ? qIdx + 1 : plainPrefix.length);
  if (!query.includes("=")) return rawHash;
  const params = new URLSearchParams(`?${query}`);
  if (params.get("tab") !== "cli-groups" && params.get("action") !== "write-code") {
    return rawHash;
  }
  params.delete("tab");
  params.delete("itemId");
  params.delete("cwd");
  if (params.get("action") === "write-code") {
    params.delete("action");
    params.delete("selectedHarnessId");
  }
  if (!params.get("section")) params.set("section", "chat");
  const nextQuery = params.toString();
  if (qIdx < 0) return nextQuery ? plainPrefix + nextQuery : "";
  const prefix = rawHash.slice(0, qIdx);
  return nextQuery ? `${prefix}?${nextQuery}` : prefix;
}

export function buildCliPaneIdentityRef(
  meta?: TerminalSessionInfo["meta"],
): CoreIdentityRef | undefined {
  if (meta?.identityId) return { identity: meta.identityId };
  if (meta?.harnessId) return { harness: meta.harnessId };
  return undefined;
}

/** B08: Plain Shell panes with workspaceIsolation=true cannot preserve sandbox isolation in external terminal apps. */
export function canLaunchCliPaneExternally(
  pane: Pick<CliGroupPane, "kind" | "workspaceIsolation">,
): { allowed: true } | { allowed: false; reason: "shell-isolation-unsupported" } {
  if (pane.kind === "shell" && pane.workspaceIsolation === true) {
    return { allowed: false, reason: "shell-isolation-unsupported" };
  }
  return { allowed: true };
}

/** B07: Reconcile pane config edits — drop stale worktree refs on cwd ownership change and clear resume metadata on kind/identity/cwd change. */
export function reconcileCliPaneEdit(
  existing: CliGroupPane | undefined,
  patch: {
    id: string;
    kind: CliGroupPaneKind;
    title?: string;
    cwd: string;
    identityRef?: CoreIdentityRef;
    workspaceIsolation: boolean;
    newWorktree?: { path: string; branch: string };
    clearWorktree?: boolean;
  },
): CliGroupPane {
  const nextCwd = patch.cwd.trim();
  const prevCwd = existing?.cwd?.trim() ?? "";
  const cwdChanged = existing ? normalizeCwdKey(nextCwd) !== normalizeCwdKey(prevCwd) : false;

  let worktreePath: string | undefined;
  let worktreeBranch: string | undefined;
  if (patch.newWorktree) {
    worktreePath = patch.newWorktree.path.trim() || undefined;
    worktreeBranch = patch.newWorktree.branch.trim() || undefined;
  } else if (!cwdChanged && !patch.clearWorktree) {
    worktreePath = existing?.worktreePath?.trim() || undefined;
    worktreeBranch = existing?.worktreeBranch?.trim() || undefined;
  }

  const prevEffectiveCwd = normalizeCwdKey(existing?.worktreePath || existing?.cwd);
  const nextEffectiveCwd = normalizeCwdKey(worktreePath || nextCwd);
  const prevBranch = existing?.worktreePath ? (existing.worktreeBranch?.trim() ?? "") : "";
  const nextBranch = worktreePath ? (worktreeBranch?.trim() ?? "") : "";
  const prevIdentityKey = encodeSecretaryIdentityKey(existing?.identityRef);
  const nextIdentityKey = patch.kind === "tui" ? encodeSecretaryIdentityKey(patch.identityRef) : "";
  const resumeInvalidated =
    patch.kind !== "tui" ||
    existing?.kind !== patch.kind ||
    prevIdentityKey !== nextIdentityKey ||
    prevEffectiveCwd !== nextEffectiveCwd ||
    prevBranch !== nextBranch;

  const out: CliGroupPane = {
    id: patch.id,
    kind: patch.kind,
    cwd: nextCwd,
    workspaceIsolation: Boolean(patch.workspaceIsolation),
  };
  if (patch.title?.trim()) out.title = patch.title.trim();
  if (patch.kind === "tui" && patch.identityRef) out.identityRef = patch.identityRef;
  if (worktreePath) out.worktreePath = worktreePath;
  if (worktreeBranch) out.worktreeBranch = worktreeBranch;
  if (!resumeInvalidated) {
    if (existing?.lastNativeSessionId?.trim()) out.lastNativeSessionId = existing.lastNativeSessionId.trim();
    if (existing?.lastRecordId?.trim()) out.lastRecordId = existing.lastRecordId.trim();
  }
  return out;
}

/** B15: Onboarding write-code with selectedHarnessId prioritizes the exact default harness over saved custom identities. */
export function resolveOnboardingCliLaunchRef(
  selectedHarnessId: string | undefined,
  standardIdentities: readonly StandardIdentityItem[],
  adapterCapabilities?: AdapterCapabilitiesMap,
): CoreIdentityRef | undefined {
  const target = selectedHarnessId?.trim();
  if (!target) return undefined;
  const isTuiEligible = (item: StandardIdentityItem) =>
    !item.targetId || !adapterCapabilities?.[item.targetId] || supportsTuiLaunch(adapterCapabilities[item.targetId]);
  const exactDefault = standardIdentities.find(
    (item) =>
      !item.ref?.identity &&
      (item.ref?.harness === target || item.harnessId === target) &&
      isTuiEligible(item),
  );
  if (exactDefault?.ref?.harness) return { harness: exactDefault.ref.harness };
  return { harness: target };
}

/** B07: Apply launch results onto a pane; fresh launches (resume=false) never inherit stale nativeSessionId/recordId. */
export function applyCliPaneLaunchResult(
  pane: CliGroupPane,
  result: { terminalId: string; nativeSessionId?: string; recordId?: string },
  options: { resume: boolean },
): CliGroupPane {
  const nextNativeSessionId = result.nativeSessionId?.trim()
    ? result.nativeSessionId.trim()
    : options.resume
      ? pane.lastNativeSessionId
      : undefined;
  const nextRecordId = result.recordId?.trim()
    ? result.recordId.trim()
    : options.resume
      ? pane.lastRecordId
      : undefined;
  const next: CliGroupPane = {
    ...pane,
    lastTerminalId: result.terminalId,
  };
  if (nextNativeSessionId) next.lastNativeSessionId = nextNativeSessionId;
  else delete next.lastNativeSessionId;
  if (nextRecordId) next.lastRecordId = nextRecordId;
  else delete next.lastRecordId;
  return next;
}

export interface CliPaneBridgeLike {
  invoke<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export type CliPaneLaunchOutcome =
  | {
      mode: "embedded";
      session: TerminalSessionInfo;
      nativeSessionId?: string;
      recordId?: string;
    }
  | {
      mode: "external";
    };

/** Shared pane launch pipeline (Bear B4 + B07 + B08 + B11) used across create, workspace start, and onboarding write-code. */
export async function launchCliPaneSession(options: {
  bridge: CliPaneBridgeLike;
  embeddedSupported: boolean;
  groupId: string;
  pane: CliGroupPane;
  fallbackCwd?: string;
  resume?: boolean;
  canResume?: boolean;
  liveSession?: TerminalSessionInfo;
  forceExternal?: boolean;
  isolationUnsupportedMessage: string;
  missingIdentityMessage: string;
}): Promise<CliPaneLaunchOutcome> {
  const {
    bridge,
    embeddedSupported,
    groupId,
    pane,
    fallbackCwd,
    resume = false,
    canResume = resume,
    liveSession,
    forceExternal = false,
    isolationUnsupportedMessage,
    missingIdentityMessage,
  } = options;
  const effectiveCwd = pane.worktreePath?.trim() || pane.cwd.trim() || fallbackCwd?.trim() || "";
  const ref =
    pane.kind === "tui" && pane.identityRef
      ? pane.identityRef.identity?.trim()
        ? { identity: pane.identityRef.identity.trim() }
        : pane.identityRef.harness?.trim()
          ? { harness: pane.identityRef.harness.trim() }
          : undefined
      : undefined;

  const useExternal = forceExternal || !embeddedSupported;
  if (useExternal) {
    const check = canLaunchCliPaneExternally(pane);
    if (!check.allowed) {
      throw new Error(isolationUnsupportedMessage);
    }
    if (pane.kind === "tui" && ref) {
      if (liveSession && liveSession.status === "running") {
        await bridge.invoke("sessions.openTuiExternal", {
          terminalId: liveSession.terminalId,
          terminalApp: "auto",
          workspaceIsolation: Boolean(pane.workspaceIsolation),
        });
      } else {
        await bridge.invoke("sessions.openTuiExternal", {
          ...ref,
          cwd: effectiveCwd,
          ...(resume && canResume && pane.lastNativeSessionId ? { nativeSessionId: pane.lastNativeSessionId } : {}),
          workspaceIsolation: Boolean(pane.workspaceIsolation),
          terminalApp: "auto",
        });
      }
      return { mode: "external" };
    }
    if (pane.kind === "tui") {
      throw new Error(missingIdentityMessage);
    }
    await bridge.invoke(
      "terminal.openExternal",
      liveSession && liveSession.status === "running"
        ? { terminalId: liveSession.terminalId }
        : { cwd: effectiveCwd || undefined },
    );
    return { mode: "external" };
  }

  if (pane.kind === "tui") {
    if (!ref) throw new Error(missingIdentityMessage);
    const res = await bridge.invoke<OpenTuiResult>("sessions.openTui", {
      surface: "workbench",
      ...ref,
      cwd: effectiveCwd,
      ...(resume && pane.lastNativeSessionId ? { nativeSessionId: pane.lastNativeSessionId } : {}),
      workspaceIsolation: Boolean(pane.workspaceIsolation),
      cliGroupId: groupId,
      cliPaneId: pane.id,
    });
    return {
      mode: "embedded",
      session: res.session,
      nativeSessionId: res.nativeSessionId ?? undefined,
      recordId: res.session.meta?.recordId,
    };
  }

  const res = await bridge.invoke<{ session: TerminalSessionInfo }>("terminal.open", {
    surface: "workbench",
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(pane.title?.trim() ? { title: pane.title.trim() } : {}),
    workspaceIsolation: Boolean(pane.workspaceIsolation),
    cliGroupId: groupId,
    cliPaneId: pane.id,
  });
  return {
    mode: "embedded",
    session: res.session,
  };
}

/** B04: Serializes per-group mutations & external nav appends, prevents duplicate pane launches, and fences deletes against late saves. */
export interface CliGroupOperationCoordinator {
  runSerial<T>(key: string, task: () => Promise<T>): Promise<T>;
  getDeleteGeneration(groupId: string): number;
  markDeleted(groupId: string): void;
  isStale(groupId: string, generation: number): boolean;
  tryAcquirePaneLaunch(groupId: string, paneId: string): boolean;
  releasePaneLaunch(groupId: string, paneId: string): void;
  isPaneLaunching(groupId: string, paneId: string): boolean;
}

export function createCliGroupOperationCoordinator(): CliGroupOperationCoordinator {
  const queues = new Map<string, Promise<unknown>>();
  const deleteGenerations = new Map<string, number>();
  const activeLaunches = new Set<string>();
  const paneKey = (groupId: string, paneId: string) => `${groupId}\0${paneId}`;

  return {
    runSerial<T>(key: string, task: () => Promise<T>): Promise<T> {
      const prev = queues.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(task);
      const tracked = next.finally(() => {
        if (queues.get(key) === tracked) queues.delete(key);
      });
      queues.set(key, tracked);
      return next;
    },
    getDeleteGeneration(groupId: string): number {
      return deleteGenerations.get(groupId) ?? 0;
    },
    markDeleted(groupId: string): void {
      deleteGenerations.set(groupId, (deleteGenerations.get(groupId) ?? 0) + 1);
    },
    isStale(groupId: string, generation: number): boolean {
      return (deleteGenerations.get(groupId) ?? 0) !== generation;
    },
    tryAcquirePaneLaunch(groupId: string, paneId: string): boolean {
      const k = paneKey(groupId, paneId);
      if (activeLaunches.has(k)) return false;
      activeLaunches.add(k);
      return true;
    },
    releasePaneLaunch(groupId: string, paneId: string): void {
      activeLaunches.delete(paneKey(groupId, paneId));
    },
    isPaneLaunching(groupId: string, paneId: string): boolean {
      return activeLaunches.has(paneKey(groupId, paneId));
    },
  };
}

/**
 * Pure check for whether a CLI pane configuration edit changes substantive runtime parameters
 * (kind, AI identity, effective cwd/worktree, or workspaceIsolation).
 * Title-only edits return `false` so running processes are never killed or restarted.
 */
export function didCliPaneRuntimeConfigChange(
  existing: Pick<CliGroupPane, "kind" | "identityRef" | "cwd" | "worktreePath" | "worktreeBranch" | "workspaceIsolation"> | undefined,
  next: Pick<CliGroupPane, "kind" | "identityRef" | "cwd" | "worktreePath" | "worktreeBranch" | "workspaceIsolation">,
): boolean {
  if (!existing) return false;
  if (existing.kind !== next.kind) return true;
  const prevIdentity = existing.kind === "tui" ? encodeSecretaryIdentityKey(existing.identityRef) : "";
  const nextIdentity = next.kind === "tui" ? encodeSecretaryIdentityKey(next.identityRef) : "";
  if (prevIdentity !== nextIdentity) return true;
  const prevEffectiveCwd = normalizeCwdKey(existing.worktreePath || existing.cwd);
  const nextEffectiveCwd = normalizeCwdKey(next.worktreePath || next.cwd);
  if (prevEffectiveCwd !== nextEffectiveCwd) return true;
  const prevBranch = existing.worktreePath ? (existing.worktreeBranch?.trim() ?? "") : "";
  const nextBranch = next.worktreePath ? (next.worktreeBranch?.trim() ?? "") : "";
  if (prevBranch !== nextBranch) return true;
  return Boolean(existing.workspaceIsolation) !== Boolean(next.workspaceIsolation);
}

/**
 * Predicts inside `CliPaneConfigDialog` whether confirming the current draft will require
 * terminating a running pane process before applying changes (reuses `reconcileCliPaneEdit`).
 */
export function willCliPaneEditChangeRuntime(
  existing: CliGroupPane | undefined,
  draft: {
    kind: CliGroupPaneKind;
    identityRef?: CoreIdentityRef;
    cwd: string;
    workspaceIsolation: boolean;
    willCreateNewWorktree: boolean;
    willClearWorktree: boolean;
  },
): boolean {
  if (!existing) return false;
  if (draft.willCreateNewWorktree) return true;
  const next = reconcileCliPaneEdit(existing, {
    id: existing.id,
    kind: draft.kind,
    title: existing.title,
    cwd: draft.cwd,
    identityRef: draft.kind === "tui" ? draft.identityRef : undefined,
    workspaceIsolation: draft.workspaceIsolation,
    clearWorktree: draft.willClearWorktree,
  });
  return didCliPaneRuntimeConfigChange(existing, next);
}

export function isCliTerminalMissingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; details?: { code?: unknown }; message?: unknown };
  if (rec.code === "NOT_FOUND" || rec.details?.code === "TERMINAL_NOT_FOUND") return true;
  return typeof rec.message === "string" && /not found/i.test(rec.message);
}

/**
 * Safely applies a `configure` edit to a CLI pane, enforcing running & in-flight process consistency:
 * - Rejects substantive runtime edits or relaunches while a launch for the same pane is still in flight.
 * - If runtime config is unchanged (e.g. title-only edit), NEVER kills or restarts the live/exited session.
 * - If a running session exists and runtime config changed, kills the old terminal first; if kill fails
 *   with a non-NOT_FOUND error, aborts without mutating the pane or launching a new session.
 * - If an exited session exists and runtime config changed, releases the stale exited buffer and clears
 *   `lastTerminalId` so old exited metadata never bleeds onto the reconfigured pane.
 * - Reports `launched` strictly from the actual `launchPane` result (never blindly from intent).
 */
export async function applyCliPaneConfigureEdit(options: {
  existing: CliGroupPane;
  liveSession?: TerminalSessionInfo;
  isLaunching?: boolean;
  launchingErrorMessage?: string;
  nextPane: CliGroupPane;
  launchNow: boolean;
  killTerminal: (terminalId: string) => Promise<void>;
  onSessionKilled: (terminalId: string) => void;
  commitPane: (pane: CliGroupPane) => Promise<CliGroupPane | null>;
  launchPane: (pane: CliGroupPane) => Promise<boolean | void>;
}): Promise<{
  committed: boolean;
  runtimeChanged: boolean;
  killedTerminalId?: string;
  launched: boolean;
  pane?: CliGroupPane;
}> {
  const {
    existing,
    liveSession,
    isLaunching = false,
    launchingErrorMessage = "该窗格正在启动中，请稍候启动完成后再修改运行配置。",
    nextPane,
    launchNow,
    killTerminal,
    onSessionKilled,
    commitPane,
    launchPane,
  } = options;
  const runtimeChanged = didCliPaneRuntimeConfigChange(existing, nextPane);
  const isRunning = liveSession?.status === "running";

  if (isLaunching && (runtimeChanged || launchNow)) {
    throw new Error(launchingErrorMessage);
  }

  let killedTerminalId: string | undefined;
  let paneToSave: CliGroupPane = nextPane;

  if (liveSession && runtimeChanged) {
    try {
      await killTerminal(liveSession.terminalId);
    } catch (err) {
      if (!isCliTerminalMissingError(err) && isRunning) {
        throw err;
      }
    }
    killedTerminalId = liveSession.terminalId;
    onSessionKilled(liveSession.terminalId);
    paneToSave = { ...nextPane };
    delete paneToSave.lastTerminalId;
  } else if (!runtimeChanged && existing.lastTerminalId) {
    paneToSave = { ...nextPane, lastTerminalId: existing.lastTerminalId };
  }

  const saved = await commitPane(paneToSave);
  if (!saved) {
    return { committed: false, runtimeChanged, killedTerminalId, launched: false };
  }

  const shouldLaunch = launchNow && (!isRunning || runtimeChanged);
  let launched = false;
  if (shouldLaunch) {
    const res = await launchPane(saved);
    launched = res !== false;
  }
  return {
    committed: true,
    runtimeChanged,
    killedTerminalId,
    launched,
    pane: saved,
  };
}

export interface CliPaneHarnessSummary {
  engineId?: string;
  engineLabel: string;
  model?: string;
  supplySummary: string;
  effectiveCwd: string;
  worktreeBranch?: string;
  tools: ReadonlyArray<{ kind: "skill" | "mcp"; id: string; name: string }>;
  toolCount: number | null;
  /** Frozen tool count from active running session metadata, when available. */
  runtimeToolCount: number | null;
  /** Current configured identity tool count, when known. */
  configToolCount: number | null;
  /** True when active running session's frozen tool count differs from current identity configuration. */
  toolsDrifted: boolean;
  needsIdentityDetails: boolean;
}

function resolveFallbackToolsFromCatalog(
  identity: StandardIdentityItem | undefined,
  toolsCatalog?: ToolCatalog,
): Array<{ kind: "skill" | "mcp"; id: string; name: string }> {
  if (!identity?.tools?.length) return [];
  const skillMap = new Map((toolsCatalog?.skills ?? []).map((s) => [s.id, s.name]));
  const mcpMap = new Map((toolsCatalog?.mcps ?? []).map((m) => [m.id, m.name]));
  const comboMap = new Map((toolsCatalog?.combinations ?? []).map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: Array<{ kind: "skill" | "mcp"; id: string; name: string }> = [];
  const push = (kind: "skill" | "mcp", id: string) => {
    const key = `${kind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const name = kind === "mcp" ? (mcpMap.get(id) ?? id) : (skillMap.get(id) ?? id);
    out.push({ kind, id, name });
  };
  for (const sel of identity.tools) {
    if (sel.kind === "combination") {
      const combo = comboMap.get(sel.id);
      if (combo) {
        for (const item of combo.items) push(item.kind, item.id);
      }
    } else if (sel.kind === "skill" || sel.kind === "mcp") {
      push(sel.kind, sel.id);
    }
  }
  return out;
}

export function resolveCliPaneHarnessSummary(options: {
  pane: CliGroupPane;
  session?: TerminalSessionInfo;
  identities: readonly StandardIdentityItem[];
  toolsCatalog?: ToolCatalog;
  formatEngineLabel?: (engineId: string) => string;
  nativeSupplyLabel?: string;
  accountPoolSupplyLabel?: string;
  fallbackEngineLabel?: string;
}): CliPaneHarnessSummary {
  const {
    pane,
    session,
    identities,
    toolsCatalog,
    formatEngineLabel = (id) => id,
    nativeSupplyLabel = "本地默认",
    accountPoolSupplyLabel = "账号池",
    fallbackEngineLabel = "AI CLI",
  } = options;
  const activeSession = session?.status === "running" ? session : undefined;
  const matched = pane.identityRef ? resolveMemberIdentity(pane.identityRef, identities) : undefined;
  const engineId =
    activeSession?.meta?.targetId?.trim() ||
    activeSession?.meta?.harnessId?.trim() ||
    matched?.targetId?.trim() ||
    matched?.harnessId?.trim() ||
    pane.identityRef?.harness?.trim() ||
    undefined;
  const engineLabel = engineId ? formatEngineLabel(engineId) : fallbackEngineLabel;
  const model = matched?.model?.trim()
    ? matched.reasoningEffort?.trim()
      ? `${matched.model.trim()} (${matched.reasoningEffort.trim()})`
      : matched.model.trim()
    : undefined;
  const supplySummary =
    activeSession?.meta?.supplySummary?.trim() ||
    matched?.gatewayName?.trim() ||
    matched?.gateway?.trim() ||
    (matched?.accountPool ? accountPoolSupplyLabel : nativeSupplyLabel);
  const effectiveCwd = pane.worktreePath?.trim() || activeSession?.cwd?.trim() || pane.cwd?.trim() || "";
  const resolvedTools: readonly CoreIdentityResolvedTool[] | undefined = matched?.resolvedTools;
  const tools =
    resolvedTools !== undefined
      ? resolvedTools.map((tool) => ({ kind: tool.kind, id: tool.id, name: tool.name }))
      : resolveFallbackToolsFromCatalog(matched, toolsCatalog);
  const needsIdentityDetails = Boolean(matched && resolvedTools === undefined);
  const runtimeToolCount =
    typeof activeSession?.meta?.toolCount === "number" ? activeSession.meta.toolCount : null;
  const configToolCount =
    resolvedTools !== undefined
      ? resolvedTools.length
      : tools.length > 0
        ? tools.length
        : matched && Array.isArray(matched.tools) && matched.tools.length === 0
          ? 0
          : null;
  const toolsDrifted =
    runtimeToolCount !== null &&
    ((configToolCount !== null && runtimeToolCount !== configToolCount) ||
      (runtimeToolCount === 0 && tools.length > 0));
  const toolCount = runtimeToolCount !== null ? runtimeToolCount : configToolCount;
  return {
    engineId,
    engineLabel,
    model,
    supplySummary,
    effectiveCwd,
    worktreeBranch: pane.worktreeBranch?.trim() || undefined,
    tools,
    toolCount,
    runtimeToolCount,
    configToolCount,
    toolsDrifted,
    needsIdentityDetails,
  };
}

export type CliTerminalExitLedger = Map<string, TerminalExitEvent>;

function mergeExitedIntoSession(
  session: TerminalSessionInfo,
  exit: TerminalExitEvent,
): TerminalSessionInfo {
  return {
    ...session,
    status: "exited",
    activity: "exited",
    exitCode: exit.exitCode,
    signal: exit.signal,
    exitedAt: exit.exitedAt,
  };
}

export function recordCliSessionExit(exitLedger: CliTerminalExitLedger, ev: TerminalExitEvent): void {
  if (!ev?.terminalId || ev.workbench !== true) return;
  exitLedger.set(ev.terminalId, ev);
}

export function recordCliSessionKilled(exitLedger: CliTerminalExitLedger, terminalId: string): void {
  if (!terminalId) return;
  exitLedger.set(terminalId, {
    terminalId,
    workbench: true,
    exitCode: null,
    signal: null,
    removed: true,
    exitedAt: new Date().toISOString(),
  });
}

/**
 * #171 B2: External ledger pruning called outside React state updaters once a clean
 * `terminal.list` snapshot arrives with no in-flight mutations. Reclaims both confirmed
 * exited terminals and vanished (removed or background-reaped) terminal entries.
 */
export function pruneCliExitLedger(
  exitLedger: CliTerminalExitLedger,
  incoming: readonly TerminalSessionInfo[],
): void {
  const incomingById = new Map(incoming.map((s) => [s.terminalId, s]));
  for (const [id] of exitLedger.entries()) {
    const row = incomingById.get(id);
    if (!row || row.status === "exited") {
      exitLedger.delete(id);
    }
  }
}

/**
 * #171: Applies a launched/opened workbench terminal session without ever regressing a terminal
 * that already recorded an `exited` or `removed` terminal.exit event in `exitLedger` or state.
 */
export function applyCliSessionStartedToList(
  prev: readonly TerminalSessionInfo[],
  session: TerminalSessionInfo,
  exitLedger: ReadonlyMap<string, TerminalExitEvent>,
): TerminalSessionInfo[] {
  if (session.meta?.workbench !== true) return prev as TerminalSessionInfo[];
  const recordedExit = exitLedger.get(session.terminalId);
  if (recordedExit?.removed === true) {
    return prev.filter((s) => s.terminalId !== session.terminalId);
  }
  const idx = prev.findIndex((s) => s.terminalId === session.terminalId);
  const existing = idx >= 0 ? prev[idx]! : undefined;
  let effective = recordedExit ? mergeExitedIntoSession(session, recordedExit) : session;
  if (existing?.status === "exited" && effective.status !== "exited") {
    effective = {
      ...effective,
      status: "exited",
      activity: "exited",
      exitCode: existing.exitCode,
      signal: existing.signal,
      exitedAt: existing.exitedAt,
    };
  }
  if (idx < 0) return [...prev, effective];
  const next = prev.slice();
  next[idx] = effective;
  return next;
}

export function applyCliSessionStateToList(
  prev: readonly TerminalSessionInfo[],
  ev: TerminalStateEvent,
  exitLedger: ReadonlyMap<string, TerminalExitEvent>,
): TerminalSessionInfo[] {
  if (!ev?.terminalId || ev.workbench !== true) return prev as TerminalSessionInfo[];
  if (exitLedger.has(ev.terminalId)) return prev as TerminalSessionInfo[];
  const idx = prev.findIndex((s) => s.terminalId === ev.terminalId);
  if (idx < 0) return prev as TerminalSessionInfo[];
  const cur = prev[idx]!;
  if (cur.status === "exited") return prev as TerminalSessionInfo[];
  if (cur.activity === ev.activity && cur.lastOutputAt === ev.lastOutputAt) return prev as TerminalSessionInfo[];
  const next = prev.slice();
  next[idx] = {
    ...cur,
    activity: ev.activity,
    ...(ev.lastOutputAt ? { lastOutputAt: ev.lastOutputAt } : {}),
  };
  return next;
}

export function applyCliSessionExitToList(
  prev: readonly TerminalSessionInfo[],
  ev: TerminalExitEvent,
  exitLedger?: CliTerminalExitLedger,
): TerminalSessionInfo[] {
  if (!ev?.terminalId || ev.workbench !== true) return prev as TerminalSessionInfo[];
  if (exitLedger) recordCliSessionExit(exitLedger, ev);
  if (ev.removed === true) {
    return prev.filter((s) => s.terminalId !== ev.terminalId);
  }
  const idx = prev.findIndex((s) => s.terminalId === ev.terminalId);
  if (idx < 0) return prev as TerminalSessionInfo[];
  const next = prev.slice();
  next[idx] = mergeExitedIntoSession(prev[idx]!, ev);
  return next;
}

export function applyCliSessionKilledToList(
  prev: readonly TerminalSessionInfo[],
  terminalId: string,
  exitLedger?: CliTerminalExitLedger,
): TerminalSessionInfo[] {
  if (!terminalId) return prev as TerminalSessionInfo[];
  if (exitLedger) recordCliSessionKilled(exitLedger, terminalId);
  return prev.filter((s) => s.terminalId !== terminalId);
}

/**
 * #171 B10 & B2: Pure reconciler for a `terminal.list` snapshot against local mutations &
 * `exitLedger`. Never mutates `exitLedger`, never regresses exited/removed terminals to `running`,
 * never regresses a newer running `activity`/`lastOutputAt` (e.g. `awaiting-input`) back to an
 * older snapshot while mutations were in flight, and preserves sessions opened in flight.
 */
export function reconcileCliSessionsFromList(
  prev: readonly TerminalSessionInfo[],
  incoming: readonly TerminalSessionInfo[],
  exitLedger: ReadonlyMap<string, TerminalExitEvent>,
  mutatedInFlight: boolean,
  stateMutatedIds?: ReadonlySet<string>,
): TerminalSessionInfo[] {
  const prevById = new Map(prev.map((s) => [s.terminalId, s]));
  const incomingIds = new Set<string>();
  const out: TerminalSessionInfo[] = [];

  for (const s of incoming) {
    incomingIds.add(s.terminalId);
    const recordedExit = exitLedger.get(s.terminalId);
    if (recordedExit?.removed === true) continue;
    if (recordedExit && s.status !== "exited") {
      out.push(mergeExitedIntoSession(s, recordedExit));
      continue;
    }
    const existing = prevById.get(s.terminalId);
    if (mutatedInFlight && existing?.status === "exited" && s.status !== "exited") {
      out.push({
        ...s,
        status: "exited",
        activity: "exited",
        exitCode: existing.exitCode,
        signal: existing.signal,
        exitedAt: existing.exitedAt,
      });
      continue;
    }
    if (mutatedInFlight && existing && existing.status === "running" && s.status === "running") {
      const prevOutMs = existing.lastOutputAt ? Date.parse(existing.lastOutputAt) : NaN;
      const inOutMs = s.lastOutputAt ? Date.parse(s.lastOutputAt) : NaN;
      const incomingStrictlyNewer =
        Number.isFinite(inOutMs) && Number.isFinite(prevOutMs) && inOutMs > prevOutMs;
      const existingStrictlyNewer =
        Number.isFinite(prevOutMs) && (!Number.isFinite(inOutMs) || prevOutMs > inOutMs);
      const keepLocalActivity =
        !incomingStrictlyNewer &&
        (stateMutatedIds?.has(s.terminalId) ||
          existingStrictlyNewer ||
          (!stateMutatedIds &&
            existing.activity === "awaiting-input" &&
            s.activity !== "awaiting-input" &&
            (!Number.isFinite(inOutMs) || prevOutMs >= inOutMs)));
      if (keepLocalActivity) {
        out.push({
          ...s,
          activity: existing.activity,
          ...(existing.lastOutputAt ? { lastOutputAt: existing.lastOutputAt } : {}),
        });
        continue;
      }
    }
    out.push(s);
  }

  if (mutatedInFlight) {
    for (const existing of prev) {
      if (incomingIds.has(existing.terminalId)) continue;
      if (exitLedger.get(existing.terminalId)?.removed === true) continue;
      out.push(existing);
    }
  }

  return out;
}
