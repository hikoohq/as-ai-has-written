import { deepEqualSlice } from "@hikoo-core/ai-weaver-ui/react";
import type { MemberDraft } from "./group-member-validation.js";
import type { PortableGroupSeed } from "./GroupSourceBar.js";
import { makeLaneDraft, type IdleWatchLaneDraft } from "./IdleWatchSection.js";
import { DEFAULT_GROUP_RULES_BY_LOCALE } from "./i18n.js";
import { resolveFallbackDraftValues } from "./member-fallback.js";
import type { OrgChartGetResult } from "./org-chart-types.js";
import { readRecentWorkspaceIds } from "./v21-widgets.js";
import {
  groupAllowsNonLeadSecretaryContact,
  groupLifecycle,
  type Group,
  type GroupFallbackMode,
  type IdleWatchLane,
  type IdleWatchMode,
  type SecretarySummary,
  type ToolSelection,
  type WorkspaceItem,
} from "./types.js";

export { parseGroupCollabSlice, parseGroupMembersSlice } from "./group-editor-validators.js";

export type GroupSubTab = "basic" | "members" | "collab" | "org";
export const GROUP_SUB_TABS: readonly GroupSubTab[] = ["basic", "members", "collab", "org"];

export interface GroupUpdateResult {
  orgChart?: OrgChartGetResult;
}

export interface GroupBasicSlice {
  groupName: string;
  avatar: string;
  leadMemberId: string;
  lifecycle: "active" | "paused" | "completed";
  secretaryId: string;
  coSecretaryIds: string[];
  leadFullControl: boolean;
  leadDispatchOnly: boolean;
  allowNonLeadSecretaryContact: boolean;
}

export interface GroupCollabSlice {
  sharedTools: ToolSelection[];
  idleEnabled: boolean;
  idleMode: IdleWatchMode;
  idleMinutes: string;
  escalateMinutes: string;
  laneRepeatMinutes: string;
  idleLanes: IdleWatchLaneDraft[];
  patrolEnabled: boolean;
  patrolInterval: string;
  patrolMemberId: string;
  sessionRotationMb: string;
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
  rules: string;
}

export interface GroupPageDraft {
  basic: GroupBasicSlice;
  members: MemberDraft[];
  collab: GroupCollabSlice;
}

export interface GroupDraftPreview {
  name: string;
  avatar?: string;
  memberCount: number;
}

export function normalizePathForMatch(raw: string): string {
  const trimmed = raw.trim();
  if (/^[/\\]+$/.test(trimmed) || /^[A-Za-z]:[/\\]+$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[/\\]+$/g, "");
}

export function pickDefaultAvailableWorkspace(list: readonly WorkspaceItem[]): string {
  const active = list.filter((w) => !w.archived && !w.rootMissing);
  const recent = readRecentWorkspaceIds();
  for (const id of recent) {
    if (active.some((w) => w.id === id)) return id;
  }
  return active[0]?.id ?? "";
}

export function resolveLocalizedDefaultRules(locale: string, serverDefaultRules?: string): string {
  if (locale.split("-")[0] === "en") return DEFAULT_GROUP_RULES_BY_LOCALE.en;
  return serverDefaultRules?.trim() || DEFAULT_GROUP_RULES_BY_LOCALE["zh-CN"];
}

/**
 * Selects the default primary secretary for newly created project groups:
 * prefers the active (`enabled !== false`) chief secretary when one exists;
 * returns `""` otherwise so the user stays in full control.
 */
export function pickDefaultEnabledSecretaryId(
  secretaries: readonly Pick<SecretarySummary, "id" | "isChief" | "enabled">[],
): string {
  const chief = secretaries.find((s) => s.isChief && s.enabled !== false);
  return chief?.id ?? "";
}

export function normalizeCoSecretaries(ids: readonly string[] | undefined, primaryId: string): string[] {
  const primary = primaryId.trim();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids ?? []) {
    const id = raw.trim();
    if (!id || id === primary || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function selectionCarriesSkill(
  sel: ToolSelection,
  comboMap: ReadonlyMap<string, { items: { kind: string; id: string }[] }>,
): boolean {
  if (sel.kind === "skill") return true;
  if (sel.kind === "combination") return Boolean(comboMap.get(sel.id)?.items.some((item) => item.kind === "skill"));
  return false;
}

function stripMemberKey(m: MemberDraft) {
  const { key: _key, persistedId: _persistedId, ...rest } = m;
  return rest;
}

export function equalMemberDrafts(a: readonly MemberDraft[], b: readonly MemberDraft[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqualSlice(stripMemberKey(a[i]), stripMemberKey(b[i]))) return false;
  }
  return true;
}

export function stripLaneKeys(list: readonly IdleWatchLaneDraft[]): IdleWatchLane[] {
  return list.map(({ id, name, memberIds }) => ({ id, name, memberIds: [...memberIds] }));
}

export function equalCollabSlice(a: GroupCollabSlice, b: GroupCollabSlice): boolean {
  const { idleLanes: lanesA, ...restA } = a;
  const { idleLanes: lanesB, ...restB } = b;
  return deepEqualSlice(restA, restB) && deepEqualSlice(stripLaneKeys(lanesA), stripLaneKeys(lanesB));
}

export function equalGroupDraft(a: GroupPageDraft, b: GroupPageDraft): boolean {
  return (
    deepEqualSlice(a.basic, b.basic) &&
    equalMemberDrafts(a.members, b.members) &&
    equalCollabSlice(a.collab, b.collab)
  );
}

export function groupToBasicSlice(
  g: Group | null,
  fallbackLead = "lead",
  defaultSecretaryId = "",
): GroupBasicSlice {
  if (!g) {
    return {
      groupName: "",
      avatar: "",
      leadMemberId: fallbackLead,
      lifecycle: "active",
      secretaryId: defaultSecretaryId,
      coSecretaryIds: [],
      leadFullControl: true,
      leadDispatchOnly: false,
      allowNonLeadSecretaryContact: false,
    };
  }
  const primary = g.secretaryId ?? "";
  const rawCo = (g as Group & { coSecretaryIds?: readonly string[] }).coSecretaryIds;
  return {
    groupName: g.name,
    avatar: g.avatar ?? "",
    leadMemberId: g.leadMemberId,
    lifecycle: groupLifecycle(g),
    secretaryId: primary,
    coSecretaryIds: normalizeCoSecretaries(rawCo, primary),
    leadFullControl: g.leadFullControl !== false,
    leadDispatchOnly: g.leadDispatchOnly === true,
    allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(g),
  };
}

export function seedToBasicSlice(seed: PortableGroupSeed, defaultSecretaryId = ""): GroupBasicSlice {
  return {
    groupName: seed.name,
    avatar: seed.avatar ?? "",
    leadMemberId: seed.leadMemberId,
    lifecycle: "active",
    secretaryId: defaultSecretaryId,
    coSecretaryIds: [],
    leadFullControl: true,
    leadDispatchOnly: seed.leadDispatchOnly === true,
    allowNonLeadSecretaryContact: groupAllowsNonLeadSecretaryContact(seed),
  };
}

export function groupToCollabSlice(g: Group | null, defaultRules: string): GroupCollabSlice {
  const fb = resolveFallbackDraftValues(g?.fallback);
  if (!g) {
    return {
      sharedTools: [],
      idleEnabled: true,
      idleMode: "team",
      idleMinutes: "2",
      escalateMinutes: "10",
      laneRepeatMinutes: "",
      idleLanes: [],
      patrolEnabled: false,
      patrolInterval: "2",
      patrolMemberId: "",
      sessionRotationMb: "20",
      fallbackMaxWaitHours: fb.maxWaitHours,
      fallbackMode: fb.mode,
      rules: defaultRules,
    };
  }
  return {
    sharedTools: g.sharedTools ? g.sharedTools.map((item) => ({ ...item })) : [],
    idleEnabled: g.idleWatch?.enabled !== false,
    idleMode: g.idleWatch?.mode === "lanes" ? "lanes" : "team",
    idleMinutes: String(g.idleWatch?.leadMinutes ?? 2),
    escalateMinutes: String(g.idleWatch?.escalateMinutes ?? 10),
    laneRepeatMinutes: g.idleWatch?.laneRepeatMinutes !== undefined ? String(g.idleWatch.laneRepeatMinutes) : "",
    idleLanes: (g.idleWatch?.lanes ?? []).map((lane) => makeLaneDraft(lane)),
    patrolEnabled: g.patrol?.enabled === true,
    patrolInterval: String(g.patrol?.intervalMinutes ?? 2),
    patrolMemberId: g.patrol?.memberId ?? "",
    sessionRotationMb: String(g.sessionRotation?.maxFileSizeMb ?? 20),
    fallbackMaxWaitHours: fb.maxWaitHours,
    fallbackMode: fb.mode,
    rules: g.rules ?? "",
  };
}

export function seedToCollabSlice(seed: PortableGroupSeed): GroupCollabSlice {
  const seedFb = resolveFallbackDraftValues(seed.fallback);
  return {
    sharedTools: seed.sharedTools ? seed.sharedTools.map((item) => ({ ...item })) : [],
    idleEnabled: seed.idleWatch?.enabled !== false,
    idleMode: seed.idleWatch?.mode === "lanes" ? "lanes" : "team",
    idleMinutes: String(seed.idleWatch?.leadMinutes ?? 2),
    escalateMinutes: String(seed.idleWatch?.escalateMinutes ?? 10),
    laneRepeatMinutes:
      seed.idleWatch?.laneRepeatMinutes !== undefined ? String(seed.idleWatch.laneRepeatMinutes) : "",
    idleLanes: (seed.idleWatch?.lanes ?? []).map((lane) => makeLaneDraft(lane)),
    patrolEnabled: seed.patrol?.enabled === true,
    patrolInterval: String(seed.patrol?.intervalMinutes ?? 2),
    patrolMemberId: seed.patrol?.memberId ?? "",
    sessionRotationMb: "20",
    fallbackMaxWaitHours: seedFb.maxWaitHours,
    fallbackMode: seedFb.mode,
    rules: seed.rules ?? "",
  };
}
