import {
  deepEqualSlice,
  formatGroupTemplateModelSummary,
  type ActionMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { TemplatePendingSetupSummary } from "./pending-setup.js";
import {
  decodeIdentityRef,
  resolveMemberNamesForSave,
  type MemberDraft,
} from "./GroupMemberFields.js";
import {
  resolveFallbackDraftValues,
  resolvePrimaryFallbackKey,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import {
  isExplicitPermissionMode,
  memberDisplayName,
  type GroupFallbackConfig,
  type GroupFallbackMode,
  type GroupMember,
  type GroupTemplateItem,
  type IdentityOption,
  type ToolSelection,
} from "./types.js";

export type TemplateSubTab = "basic" | "members" | "collab";

export interface TemplateBasicSlice {
  name: string;
  avatar: string;
  description: string;
  leadMemberId: string;
}

export interface TemplateCollabSlice {
  sharedTools: ToolSelection[];
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
  rules: string;
}

export interface TemplatePageDraft {
  basic: TemplateBasicSlice;
  userTags: string[];
  members: MemberDraft[];
  collab: TemplateCollabSlice;
}

export interface TemplateDraftPreview {
  name: string;
  avatar?: string;
  memberCount: number;
}

export interface TemplateSavePayload {
  id?: string;
  description?: string;
  userTags?: string[];
  group: {
    specVersion: "1";
    name: string;
    avatar?: string;
    leadMemberId: string;
    leadDispatchOnly?: boolean;
    allowNonLeadSecretaryContact?: boolean;
    rules: string;
    sharedTools?: ToolSelection[];
    idleWatch?: GroupTemplateItem["idleWatch"];
    patrol?: GroupTemplateItem["patrol"];
    fallback?: GroupFallbackConfig;
    members: GroupMember[];
  };
}

export interface TemplateDetailActionCallbacks {
  template: GroupTemplateItem;
  onOpenEvaluate?: (template: GroupTemplateItem) => void;
  onOpenPublish?: (template: GroupTemplateItem) => void;
  onClone?: (template: GroupTemplateItem) => void;
  onRequestDelete?: (template: GroupTemplateItem) => void;
}

export interface MarketAdoptedPinSummary {
  id: string;
  version: string;
  commit?: string;
}

export interface AdoptedGroupTemplateCopy {
  type: string;
  localId: string;
  base: MarketAdoptedPinSummary;
  name?: string;
  update?: MarketAdoptedPinSummary;
  needsRebind?: true;
}

export interface MarketAdoptedListResponse {
  copies?: readonly AdoptedGroupTemplateCopy[];
  catalogUnavailable?: boolean;
}

export function formatTemplateVersionTag(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  return trimmed.startsWith("v") || trimmed.startsWith("V") ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

export function indexAdoptedGroupTemplateCopies(
  response: MarketAdoptedListResponse | null | undefined,
): Map<string, AdoptedGroupTemplateCopy> {
  const map = new Map<string, AdoptedGroupTemplateCopy>();
  const copies = Array.isArray(response?.copies) ? response.copies : [];
  for (const copy of copies) {
    if (!copy || copy.type !== "group_template") continue;
    const localId = typeof copy.localId === "string" ? copy.localId.trim() : "";
    if (!localId) continue;
    map.set(localId, copy);
  }
  return map;
}

export function isMarketSourcedTemplate(
  template: Pick<GroupTemplateItem, "id" | "source" | "market"> | null | undefined,
  adoptedCopy?: AdoptedGroupTemplateCopy | null,
): boolean {
  if (!template) return false;
  return template.source === "market" || Boolean(template.market) || Boolean(adoptedCopy);
}

export function buildMarketTemplateUpdateNavPayload(templateId: string) {
  return {
    pageId: "market" as const,
    tab: "installed" as const,
    itemId: `adopted:group_template/${templateId}`,
    returnPageId: "written-templates" as const,
  };
}

function stripMemberKey(m: MemberDraft) {
  const { key: _key, ...rest } = m;
  return rest;
}

export function equalTemplateMemberDrafts(a: readonly MemberDraft[], b: readonly MemberDraft[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqualSlice(stripMemberKey(a[i]), stripMemberKey(b[i]))) return false;
  }
  return true;
}

export function equalTemplateDraft(a: TemplatePageDraft, b: TemplatePageDraft): boolean {
  return (
    deepEqualSlice(a.basic, b.basic) &&
    deepEqualSlice(a.userTags, b.userTags) &&
    equalTemplateMemberDrafts(a.members, b.members) &&
    deepEqualSlice(a.collab, b.collab)
  );
}

export function templateToBasic(tpl: GroupTemplateItem | null): TemplateBasicSlice {
  if (!tpl) return { name: "", avatar: "", description: "", leadMemberId: "lead" };
  return {
    name: tpl.name,
    avatar: tpl.avatar ?? "",
    description: tpl.description ?? "",
    leadMemberId: tpl.leadMemberId,
  };
}

export function templateToCollab(tpl: GroupTemplateItem | null, defaultRules: string): TemplateCollabSlice {
  const fb = resolveFallbackDraftValues(tpl?.fallback);
  if (!tpl) {
    return {
      sharedTools: [],
      fallbackMaxWaitHours: fb.maxWaitHours,
      fallbackMode: fb.mode,
      rules: defaultRules,
    };
  }
  return {
    sharedTools: tpl.sharedTools ? tpl.sharedTools.map((item) => ({ ...item })) : [],
    fallbackMaxWaitHours: fb.maxWaitHours,
    fallbackMode: fb.mode,
    rules: tpl.rules ?? "",
  };
}

export function pickPreservedTemplateGroupFlags(
  existing: Pick<GroupTemplateItem, "leadDispatchOnly" | "allowNonLeadSecretaryContact"> | null | undefined,
): { leadDispatchOnly?: true; allowNonLeadSecretaryContact?: true } {
  return {
    ...(existing?.leadDispatchOnly === true ? { leadDispatchOnly: true as const } : {}),
    ...(existing?.allowNonLeadSecretaryContact === true ? { allowNonLeadSecretaryContact: true as const } : {}),
  };
}

export function buildTemplateDetailActionItems({
  template,
  onOpenEvaluate,
  onOpenPublish,
  onClone,
  onRequestDelete,
}: TemplateDetailActionCallbacks): ActionMenuItem[] {
  return [
    {
      id: "evaluate",
      label: t("written.templates.evaluate", "评测"),
      hidden: !onOpenEvaluate,
      onSelect: () => onOpenEvaluate?.(template),
    },
    {
      id: "publish",
      label: t("written.templates.publish", "发布到市场"),
      hidden: !onOpenPublish,
      onSelect: () => onOpenPublish?.(template),
    },
    {
      id: "clone",
      label: t("written.templates.clone", "克隆模板"),
      hidden: !onClone,
      onSelect: () => onClone?.(template),
    },
    {
      id: "delete",
      label: t("written.templates.delete", "删除模板"),
      danger: true,
      separatorBefore: true,
      hidden: !onRequestDelete,
      onSelect: () => onRequestDelete?.(template),
    },
  ];
}

export function parseTemplateMembersSlice(params: {
  list: readonly MemberDraft[];
  identities: readonly IdentityOption[];
  identityByValue: ReadonlyMap<string, IdentityOption>;
  knownNamedIdentityIds: ReadonlySet<string>;
}): GroupMember[] | string {
  const { list, identities, identityByValue, knownNamedIdentityIds } = params;
  if (list.length === 0) return "模板至少需要 1 名成员岗位。";
  const seen = new Map<string, number>();
  const parsedMembers: GroupMember[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    const mId = m.id.trim();
    if (!mId) return `第 ${i + 1} 位成员缺少 ID。`;
    const prevIdx = seen.get(mId);
    if (prevIdx !== undefined) {
      return `模板没能保存，第 ${prevIdx} 位和第 ${i + 1} 位成员使用了相同的 ID「${mId}」。请修改其中一个后再保存。`;
    }
    seen.set(mId, i + 1);
    const decoded = decodeIdentityRef(m.identityRef);
    const matchedIdentity = identityByValue.get(m.identityRef);
    const resolvedNames = resolveMemberNamesForSave(m, matchedIdentity?.name);
    const displayLabel =
      memberDisplayName(
        { id: mId, name: resolvedNames.name, overrideName: resolvedNames.overrideName, ...decoded },
        identities,
      ) || mId;
    if (!decoded.identity && !decoded.harness) return `成员「${displayLabel}」需要指定一个底层身份。`;
    if (!resolvedNames.name) return `成员「${mId}」缺少名称。`;
    const primaryId = resolvePrimaryFallbackKey({ identityRef: m.identityRef });
    const fbCheck = validateMemberFallbackIdentities(m.fallbackIdentities, primaryId, knownNamedIdentityIds);
    if (!fbCheck.ok) {
      if (fbCheck.code === "FALLBACK_SELF_IDENTITY") {
        return t("written.fallback.err.selfIdentity", "成员「{name}」的备选身份链不能包含自身主身份。", { name: displayLabel });
      }
      if (fbCheck.code === "FALLBACK_INVALID_ID") {
        return t("written.fallback.err.invalidId", "成员「{name}」的备选身份 ID「{id}」格式无效。", {
          name: displayLabel,
          id: fbCheck.identityId ?? "",
        });
      }
      return t("written.fallback.err.limitExceeded", "成员「{name}」的备选身份最多可配置 8 项。", { name: displayLabel });
    }
    const keptHints =
      m.fallbackIdentityHints && fbCheck.ids.length > 0
        ? Object.fromEntries(
            Object.entries(m.fallbackIdentityHints).filter(([k]) => fbCheck.ids.includes(k)),
          )
        : undefined;
    parsedMembers.push({
      id: mId,
      name: resolvedNames.name,
      ...(resolvedNames.overrideName ? { overrideName: resolvedNames.overrideName } : {}),
      ...(m.overrideAvatar?.trim() ? { overrideAvatar: m.overrideAvatar.trim() } : {}),
      role: m.role.trim(),
      ...decoded,
      ...(isExplicitPermissionMode(m.permissionMode) ? { permissionMode: m.permissionMode } : {}),
      ...(m.memoryMode === "stateless" ? { memoryMode: "stateless" as const } : {}),
      ...(m.identityHint ? { identityHint: { ...m.identityHint } } : {}),
      ...(m.recommendedHarness ? { recommendedHarness: m.recommendedHarness } : {}),
      ...(fbCheck.ids.length > 0 ? { fallbackIdentities: fbCheck.ids } : {}),
      ...(keptHints && Object.keys(keptHints).length > 0 ? { fallbackIdentityHints: keptHints } : {}),
      ...(m.instructions.trim() ? { instructions: m.instructions } : {}),
      ...(m.tools.length > 0 ? { tools: m.tools.map((item) => ({ ...item })) } : {}),
    });
  }
  return parsedMembers;
}

export interface SavedTemplateRpcResult {
  readonly id: string;
  readonly userTags?: string[];
  readonly template?: Partial<GroupTemplateItem> & {
    "x-hikoo-market"?: GroupTemplateItem["market"];
    categories?: string[];
  };
}

export function mergeSavedTemplateItem(
  existing: GroupTemplateItem | undefined,
  payload: TemplateSavePayload,
  saved: SavedTemplateRpcResult,
): GroupTemplateItem {
  const savedRec = saved.template;
  const market = savedRec?.["x-hikoo-market"] ?? existing?.market;
  const marketCategories = market?.marketCategories ?? savedRec?.categories ?? existing?.marketCategories;
  const nextUserTags = Array.isArray(saved.userTags)
    ? [...saved.userTags]
    : payload.userTags !== undefined
      ? [...payload.userTags]
      : (existing?.userTags ?? []);
  return {
    ...(existing ?? {}),
    ...(savedRec ?? {}),
    id: saved.id,
    specVersion: "1",
    name: savedRec?.name ?? payload.group.name,
    avatar: savedRec ? savedRec.avatar : payload.group.avatar,
    leadMemberId: savedRec?.leadMemberId ?? payload.group.leadMemberId,
    rules: savedRec?.rules ?? payload.group.rules,
    sharedTools: savedRec ? savedRec.sharedTools : payload.group.sharedTools,
    members: (savedRec?.members ?? payload.group.members) as GroupTemplateItem["members"],
    description: savedRec ? savedRec.description : payload.description,
    updatedAt: savedRec?.updatedAt ?? new Date().toISOString(),
    source: savedRec?.source ?? existing?.source ?? "local",
    userTags: nextUserTags,
    ...(market ? { market } : {}),
    ...(marketCategories ? { marketCategories } : {}),
  };
}

/**
 * Extracts a concise, deduplicated list of primary models used/recommended by a local group template (#100).
 * Reads bound local identity models first (named identities indexed separately from native engines so a named
 * identity never hijacks a native-engine seat's model — BULL-8), then falls back to `identityHint.model`,
 * capping at `maxModels` + `+N`.
 */
export function summarizeTemplateCardModels(
  members: readonly GroupMember[],
  identities: readonly IdentityOption[],
  maxModels = 3,
): string[] {
  const byIdentityId = new Map<string, IdentityOption>();
  const byNativeHarnessId = new Map<string, IdentityOption>();
  for (const item of identities) {
    const namedId = item.ref?.identity?.trim();
    if (namedId) {
      if (!byIdentityId.has(namedId)) byIdentityId.set(namedId, item);
      continue;
    }
    const nativeHarnessId = item.ref?.harness?.trim();
    if (nativeHarnessId && !byNativeHarnessId.has(nativeHarnessId)) {
      byNativeHarnessId.set(nativeHarnessId, item);
    }
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const member of members) {
    const matched = member.identity?.trim()
      ? byIdentityId.get(member.identity.trim())
      : member.harness?.trim()
        ? byNativeHarnessId.get(member.harness.trim())
        : undefined;
    const rawModel = matched?.model?.trim() || member.identityHint?.model?.trim() || "";
    if (!rawModel) continue;
    const key = rawModel.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(rawModel);
  }
  if (unique.length <= maxModels) return unique;
  return [...unique.slice(0, maxModels), `+${unique.length - maxModels}`];
}

/**
 * Formats a local group template card's plain-language summary and concise model overview (#100):
 * - When `description` is blank, never concatenates internal member nicknames;
 * - Keeps seat pending/fallback status exclusively in the card `status` badge (single source of truth — BULL-9/BEAR-3);
 * - Splits trailing `+N` overflow out so narrow cards never clip the overflow count (BEAR-7).
 */
export function formatTemplateCardOverview(params: {
  description?: string;
  members: readonly GroupMember[];
  identities: readonly IdentityOption[];
  pendingSetup: TemplatePendingSetupSummary;
  en: boolean;
}): {
  summary: string;
  compositionText?: string;
  modelText?: string;
  overflowCount?: string;
  models: string[];
} {
  const summary =
    params.description?.trim() ||
    t("written.templates.defaultSummary", "包含 {n} 个协作岗位，可直接实例化为独立项目组。", {
      n: params.members.length,
    });
  const models = summarizeTemplateCardModels(params.members, params.identities, 3);
  const last = models[models.length - 1];
  const hasOverflow = Boolean(last && /^\+\d+$/.test(last));
  const visibleModels = hasOverflow ? models.slice(0, -1) : models;
  const overflowCount = hasOverflow ? last : undefined;
  const modelText = formatGroupTemplateModelSummary(visibleModels, params.en);
  const compositionText = modelText ? (overflowCount ? `${modelText} ${overflowCount}` : modelText) : undefined;
  return { summary, compositionText, modelText, overflowCount, models };
}
