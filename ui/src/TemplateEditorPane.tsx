import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AiContextIndicator,
  AvatarBadge,
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  deepEqualSlice,
  DetailBar,
  Field,
  focusFormField,
  MarketCategoryList,
  Notice,
  SaveBoundaryPill,
  Select,
  StatusBadge,
  usePaperToast,
  useSectionCardState,
  useUiBridge,
  UserTagEditor,
  useUiLocale,
  type ActionMenuItem,
  type ConfigSubTabItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { AvatarPickerField } from "./AvatarPickerField.js";
import { t } from "./i18n.js";
import { inspectTemplatePendingSetup, isIdentityItemPendingSetup } from "./pending-setup.js";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import {
  decodeIdentityRef,
  encodeIdentityRef,
  GroupMemberFields,
  makeMemberDraft,
  memberDraftDisplayName,
  resolveMemberNamesForSave,
  type MemberDraft,
} from "./GroupMemberFields.js";
import { clonePortableIdleWatch } from "./GroupSourceBar.js";
import { ToolSelectionField } from "./ToolSelectionField.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import {
  parseGroupFallbackInput,
  resolveFallbackDraftValues,
  resolvePrimaryIdentityId,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import {
  formatDocTime,
  Icon,
  memberDisplayName,
  type AdapterCapabilitiesMap,
  type GroupFallbackConfig,
  type GroupFallbackMode,
  type GroupMember,
  type GroupTemplateItem,
  type IdentityOption,
  type ToolCatalog,
  type ToolSelection,
} from "./types.js";

const INNER_LAYER_SELECTOR =
  '.paper-popover, .sp-confirm-backdrop, .sp-menu-list, .sp-drawer-backdrop, [role="dialog"]';

type TemplateSubTab = "basic" | "members" | "collab";
type TemplateCardKey = "basic" | "members" | "collab";

interface TemplateBasicSlice {
  name: string;
  avatar: string;
  description: string;
  leadMemberId: string;
}

interface TemplateCollabSlice {
  sharedTools: ToolSelection[];
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
  rules: string;
}

function stripMemberKey(m: MemberDraft) {
  const { key: _key, ...rest } = m;
  return rest;
}

function equalMemberDrafts(a: readonly MemberDraft[], b: readonly MemberDraft[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqualSlice(stripMemberKey(a[i]), stripMemberKey(b[i]))) return false;
  }
  return true;
}

function templateToBasic(tpl: GroupTemplateItem | null): TemplateBasicSlice {
  if (!tpl) return { name: "", avatar: "", description: "", leadMemberId: "lead" };
  return {
    name: tpl.name,
    avatar: tpl.avatar ?? "",
    description: tpl.description ?? "",
    leadMemberId: tpl.leadMemberId,
  };
}

function templateToCollab(tpl: GroupTemplateItem | null, defaultRules: string): TemplateCollabSlice {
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
    rules: string;
    sharedTools?: ToolSelection[];
    idleWatch?: GroupTemplateItem["idleWatch"];
    patrol?: GroupTemplateItem["patrol"];
    fallback?: GroupFallbackConfig;
    members: GroupMember[];
  };
}

export interface TemplateEditorPaneProps {
  template: GroupTemplateItem | null;
  isNew: boolean;
  active?: boolean;
  exiting?: boolean;
  justCreated?: boolean;
  identities: IdentityOption[];
  toolsCatalog?: ToolCatalog;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  userTagSuggestions?: readonly string[];
  onBack?: () => void;
  onSave: (payload: TemplateSavePayload) => Promise<void>;
  onSaveUserTags?: (templateId: string, tags: string[]) => Promise<void>;
  onOpenEvaluate?: (template: GroupTemplateItem) => void;
  onOpenPublish?: (template: GroupTemplateItem) => void;
  onClone?: (template: GroupTemplateItem) => void;
  onRequestDelete?: (template: GroupTemplateItem) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewChange?: (preview: TemplateDraftPreview) => void;
  onInstantiate?: (template: GroupTemplateItem) => void;
  onCancelNew?: () => void;
}

export interface TemplateDetailActionCallbacks {
  template: GroupTemplateItem;
  onOpenEvaluate?: (template: GroupTemplateItem) => void;
  onOpenPublish?: (template: GroupTemplateItem) => void;
  onClone?: (template: GroupTemplateItem) => void;
  onRequestDelete?: (template: GroupTemplateItem) => void;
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

export function TemplateEditorPane({
  template,
  isNew,
  active = true,
  exiting = false,
  justCreated = false,
  identities,
  toolsCatalog,
  adapterCapabilities,
  defaultRules = "",
  userTagSuggestions = [],
  onBack,
  onSave,
  onSaveUserTags,
  onOpenEvaluate,
  onOpenPublish,
  onClone,
  onRequestDelete,
  onDirtyChange,
  onPreviewChange,
  onInstantiate,
  onCancelNew,
}: TemplateEditorPaneProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const defaultIdentityRef = useMemo(() => {
    const found =
      identities.find((i) => i.issues.length === 0 && !isIdentityItemPendingSetup(i)) ?? identities[0];
    return found ? encodeIdentityRef(found.ref) : "";
  }, [identities]);
  const identityByValue = useMemo(
    () => new Map(identities.map((item) => [encodeIdentityRef(item.ref), item])),
    [identities],
  );
  const knownNamedIdentityIds = useMemo(
    () => new Set(identities.map((item) => item.ref.identity?.trim()).filter((id): id is string => Boolean(id))),
    [identities],
  );

  const entityKey = isNew ? "__new__" : (template?.id ?? null);
  const latestServerRef = useRef<GroupTemplateItem | null>(template);
  const prevTemplatePropRef = useRef<GroupTemplateItem | null>(template);
  if (isNew) {
    prevTemplatePropRef.current = null;
    latestServerRef.current = null;
  } else if (template && template !== prevTemplatePropRef.current) {
    prevTemplatePropRef.current = template;
    latestServerRef.current = template;
  }

  const serverBasic = useMemo(() => (isNew ? templateToBasic(null) : templateToBasic(template)), [isNew, template]);
  const serverMembers = useMemo(
    () =>
      isNew
        ? [makeMemberDraft({ id: "lead", name: "", role: "统筹推进" }, defaultIdentityRef, identities)]
        : (template?.members ?? []).map((m) => makeMemberDraft(m, defaultIdentityRef, identities)),
    [isNew, template, defaultIdentityRef, identities],
  );
  const serverCollab = useMemo(
    () => (isNew ? templateToCollab(null, defaultRules) : templateToCollab(template, defaultRules)),
    [isNew, template, defaultRules],
  );

  const basicCard = useSectionCardState(serverBasic, { entityKey });
  const membersCard = useSectionCardState(serverMembers, { entityKey, isEqual: equalMemberDrafts });
  const collabCard = useSectionCardState(serverCollab, { entityKey });

  const [userTags, setUserTags] = useState<string[]>(() =>
    !isNew && template?.userTags ? [...template.userTags] : [],
  );
  const [subTab, setSubTab] = useState<TemplateSubTab>("basic");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [savingCard, setSavingCard] = useState<TemplateCardKey | "create" | null>(null);
  const [nameSubmitAttempted, setNameSubmitAttempted] = useState(false);
  const toast = usePaperToast();
  const reportCardError = useCallback((_key: TemplateCardKey | "create", msg: string, fieldId?: string) => {
    if (!msg) return;
    toast.push({ tone: "error", text: msg });
    if (fieldId) {
      if (!focusFormField(fieldId)) {
        window.setTimeout(() => focusFormField(fieldId), 0);
      }
    }
  }, [toast]);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const savingRef = useRef(false);
  savingRef.current = savingCard !== null;
  const onCancelNewRef = useRef(onCancelNew);
  onCancelNewRef.current = onCancelNew;
  const genRef = useRef(0);

  const clearCardNotice = useCallback((_card: TemplateCardKey) => {}, []);

  useEffect(() => {
    genRef.current += 1;
    setSubTab("basic");
    setAvatarBusy(false);
    setSavingCard(null);
    setNameSubmitAttempted(false);
    if (isNew) {
      setUserTags([]);
      nameInputRef.current?.focus({ preventScroll: true });
    }
  }, [entityKey, isNew]);

  useEffect(() => {
    if (!isNew && template) {
      setUserTags(template.userTags ? [...template.userTags] : []);
    }
  }, [isNew, template?.id, template?.userTags]);

  const anyDirty = Boolean(
    entityKey && (basicCard.dirty || membersCard.dirty || collabCard.dirty || (isNew && userTags.length > 0)),
  );

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (!isNew || !onPreviewChange) return;
    onPreviewChange({
      name: basicCard.draft.name.trim() || "新建项目组模板",
      avatar: basicCard.draft.avatar.trim() || undefined,
      memberCount: membersCard.draft.length,
    });
  }, [isNew, basicCard.draft.name, basicCard.draft.avatar, membersCard.draft.length, onPreviewChange]);

  useEffect(() => {
    if (!active || !isNew || exiting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (savingRef.current) return;
      if (document.querySelector(INNER_LAYER_SELECTOR)) return;
      event.preventDefault();
      onCancelNewRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, isNew, exiting]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const referenceMembers = isNew ? membersCard.draft : membersCard.baseline;
  const memberOptions = useMemo(
    () =>
      referenceMembers
        .filter((m) => m.id.trim() && !m.disabled)
        .map((m) => ({
          value: m.id.trim(),
          label: `${memberDraftDisplayName(m, identityByValue, m.id.trim())} (${m.id.trim()})`,
        })),
    [referenceMembers, identityByValue],
  );
  const effectiveLead = memberOptions.some((o) => o.value === basicCard.draft.leadMemberId)
    ? basicCard.draft.leadMemberId
    : (memberOptions[0]?.value ?? "");
  const activeSavedLead = isNew ? effectiveLead : (template?.leadMemberId ?? effectiveLead);

  const parseMembersSlice = (list: readonly MemberDraft[]): GroupMember[] | string => {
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
      const primaryId = resolvePrimaryIdentityId({ identityRef: m.identityRef });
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
        ...(m.identityHint ? { identityHint: { ...m.identityHint } } : {}),
        ...(m.recommendedHarness ? { recommendedHarness: m.recommendedHarness } : {}),
        ...(fbCheck.ids.length > 0 ? { fallbackIdentities: fbCheck.ids } : {}),
        ...(keptHints && Object.keys(keptHints).length > 0 ? { fallbackIdentityHints: keptHints } : {}),
        ...(m.instructions.trim() ? { instructions: m.instructions } : {}),
        ...(m.tools.length > 0 ? { tools: m.tools.map((item) => ({ ...item })) } : {}),
      });
    }
    return parsedMembers;
  };

  const buildEditPayloadFromLatest = (
    latest: GroupTemplateItem,
    override: {
      name?: string;
      avatar?: string;
      description?: string;
      leadMemberId?: string;
      members?: GroupMember[];
      sharedTools?: ToolSelection[];
      fallback?: GroupFallbackConfig;
      rules?: string;
    },
  ): TemplateSavePayload => {
    const nextAvatar = Object.hasOwn(override, "avatar") ? override.avatar : latest.avatar;
    const nextDesc = override.description !== undefined ? override.description : (latest.description ?? "");
    const nextShared = override.sharedTools !== undefined ? override.sharedTools : (latest.sharedTools ?? []);
    const nextFallback = override.fallback !== undefined ? override.fallback : latest.fallback;
    const nextMembers = override.members ?? latest.members;
    const enabledIds = new Set(nextMembers.filter((m) => m.disabled !== true).map((m) => m.id));
    const nextIdleWatch = clonePortableIdleWatch(latest.idleWatch, enabledIds);
    return {
      id: latest.id,
      ...(nextDesc ? { description: nextDesc } : {}),
      group: {
        specVersion: "1",
        name: override.name ?? latest.name,
        ...(nextAvatar ? { avatar: nextAvatar } : {}),
        leadMemberId: override.leadMemberId ?? latest.leadMemberId,
        rules: override.rules !== undefined ? override.rules : (latest.rules ?? ""),
        ...(nextShared.length > 0 ? { sharedTools: nextShared.map((item) => ({ ...item })) } : {}),
        ...(nextIdleWatch ? { idleWatch: nextIdleWatch } : {}),
        ...(latest.patrol && { patrol: { ...latest.patrol } }),
        ...(nextFallback ? { fallback: { ...nextFallback } } : {}),
        members: nextMembers,
      },
    };
  };

  const handleSaveBasic = async () => {
    const latest = latestServerRef.current;
    if (!latest || savingCard || avatarBusy) return;
    const trimmedName = basicCard.draft.name.trim();
    if (!trimmedName) {
      setNameSubmitAttempted(true);
      reportCardError("basic", "请填写模板名称。", "tpl-edit-name");
      return;
    }
    const trimmedAvatar = basicCard.draft.avatar.trim();
    const trimmedDesc = basicCard.draft.description.trim();
    const submittedLead = effectiveLead || latest.leadMemberId;
    const payload = buildEditPayloadFromLatest(latest, {
      name: trimmedName,
      avatar: trimmedAvatar || undefined,
      description: trimmedDesc,
      leadMemberId: submittedLead,
    });
    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const submittedDraft = basicCard.draft;
    const savedSlice: TemplateBasicSlice = {
      name: trimmedName,
      avatar: trimmedAvatar,
      description: trimmedDesc,
      leadMemberId: submittedLead,
    };
    setSavingCard("basic");
    clearCardNotice("basic");
    try {
      await onSave(payload);
      if (reqId !== genRef.current) return;
      latestServerRef.current = {
        ...latest,
        name: trimmedName,
        avatar: trimmedAvatar || undefined,
        description: trimmedDesc || undefined,
        leadMemberId: submittedLead,
      };
      basicCard.setDraft((cur) => (deepEqualSlice(cur, submittedDraft) ? savedSlice : cur));
      basicCard.commit(savedSlice, submittedKey);
      setNameSubmitAttempted(false);
      toast.push({ tone: "ok", text: t("written.templates.savedBasic", "已保存模板蓝图基础配置。"), sound: "knock" });
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportCardError("basic", formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSavingCard(null);
    }
  };

  const handleSaveMembers = async () => {
    const latest = latestServerRef.current;
    if (!latest || savingCard) return;
    const submittedDrafts = membersCard.draft;
    const parsed = parseMembersSlice(submittedDrafts);
    if (typeof parsed === "string") {
      reportCardError("members", parsed);
      return;
    }
    const leadStillActive = parsed.some((m) => m.id === latest.leadMemberId);
    if (!leadStillActive) {
      reportCardError("members", t("written.templates.leadConflict", "请先在「蓝图与标签」更换默认负责人后再移除或停用该席位。"));
      return;
    }
    const payload = buildEditPayloadFromLatest(latest, { members: parsed });
    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const savedDrafts = parsed.map((m) => makeMemberDraft(m, defaultIdentityRef, identities));
    setSavingCard("members");
    clearCardNotice("members");
    try {
      await onSave(payload);
      if (reqId !== genRef.current) return;
      latestServerRef.current = { ...latest, members: parsed };
      membersCard.setDraft((cur) =>
        equalMemberDrafts(cur, submittedDrafts)
          ? savedDrafts.map((item, idx) => ({ ...item, key: cur[idx]?.key ?? item.key }))
          : cur,
      );
      membersCard.commit(savedDrafts, submittedKey);
      toast.push({ tone: "ok", text: t("written.templates.savedMembers", "已保存模板默认成员席位。"), sound: "knock" });
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportCardError("members", formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSavingCard(null);
    }
  };

  const handleSaveCollab = async () => {
    const latest = latestServerRef.current;
    if (!latest || savingCard) return;
    const submittedDraft = collabCard.draft;
    const parsedFallback = parseGroupFallbackInput(submittedDraft.fallbackMaxWaitHours, submittedDraft.fallbackMode);
    if (!parsedFallback.ok) {
      reportCardError(
        "collab",
        t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。"),
        "tpl-fallback-hours",
      );
      return;
    }
    const nextShared = submittedDraft.sharedTools.map((item) => ({ ...item }));
    const payload = buildEditPayloadFromLatest(latest, {
      sharedTools: nextShared,
      fallback: parsedFallback.config,
      rules: submittedDraft.rules,
    });
    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const savedFb = resolveFallbackDraftValues(parsedFallback.config);
    const savedSlice: TemplateCollabSlice = {
      sharedTools: nextShared,
      fallbackMaxWaitHours: savedFb.maxWaitHours,
      fallbackMode: savedFb.mode,
      rules: submittedDraft.rules,
    };
    setSavingCard("collab");
    clearCardNotice("collab");
    try {
      await onSave(payload);
      if (reqId !== genRef.current) return;
      latestServerRef.current = {
        ...latest,
        sharedTools: nextShared.length > 0 ? nextShared : undefined,
        fallback: parsedFallback.config,
        rules: submittedDraft.rules,
      };
      collabCard.setDraft((cur) => (deepEqualSlice(cur, submittedDraft) ? savedSlice : cur));
      collabCard.commit(savedSlice, submittedKey);
      toast.push({ tone: "ok", text: t("written.templates.savedCollab", "已保存模板共享工具与默认组规矩。"), sound: "knock" });
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportCardError("collab", formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSavingCard(null);
    }
  };

  const handleCreateSubmit = async () => {
    if (savingCard || avatarBusy) return;
    setNameSubmitAttempted(true);
    const trimmedName = basicCard.draft.name.trim();
    if (!trimmedName) {
      reportCardError("create", "请填写模板名称。", "tpl-edit-name");
      return;
    }
    const parsedMembers = parseMembersSlice(membersCard.draft);
    if (typeof parsedMembers === "string") {
      reportCardError("create", parsedMembers);
      return;
    }
    const parsedFallback = parseGroupFallbackInput(collabCard.draft.fallbackMaxWaitHours, collabCard.draft.fallbackMode);
    if (!parsedFallback.ok) {
      reportCardError(
        "create",
        t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。"),
        "tpl-fallback-hours",
      );
      return;
    }
    const trimmedAvatar = basicCard.draft.avatar.trim();
    const trimmedDesc = basicCard.draft.description.trim();
    const submittedLead = effectiveLead || parsedMembers[0].id;
    setSavingCard("create");
    try {
      await onSave({
        ...(trimmedDesc ? { description: trimmedDesc } : {}),
        ...(userTags.length > 0 ? { userTags } : {}),
        group: {
          specVersion: "1",
          name: trimmedName,
          ...(trimmedAvatar ? { avatar: trimmedAvatar } : {}),
          leadMemberId: submittedLead,
          rules: collabCard.draft.rules,
          ...(collabCard.draft.sharedTools.length > 0
            ? { sharedTools: collabCard.draft.sharedTools.map((item) => ({ ...item })) }
            : {}),
          fallback: parsedFallback.config,
          members: parsedMembers,
        },
      });
    } catch (err) {
      reportCardError("create", formatVortexError(err));
    } finally {
      setSavingCard(null);
    }
  };

  const isMarketFork = !isNew && Boolean(template?.market || template?.source === "market");
  const readOnlyMarketCategories = template?.marketCategories ?? template?.market?.marketCategories ?? [];

  const basicSection = (
    <ConfigSectionCard
      title={t("written.templates.secBlueprint.title", "蓝图配置")}
      dirty={!isNew && basicCard.dirty}
      tone={isNew ? "highlight" : "default"}
      badge={isNew ? <SaveBoundaryPill state="pending" /> : <SaveBoundaryPill state={basicCard.dirty ? "dirty" : "active"} />}
      subtitle={
        isNew
          ? t("written.templates.secBlueprint.subCreate", "包含名称、说明、初始标签、成员岗位、共享工具与默认组规矩，点击「创建模板」统一落盘。")
          : t("written.templates.secBlueprint.subEdit", "调整模板名称、说明与默认负责人；独立保存，不影响其他页签草稿；下方「我的标签」即时生效。")
      }
      footHint={
        !isNew
          ? basicCard.dirty
            ? t("written.templates.footDirty", "蓝图存在未保存改动，保存不影响任何已有项目组。")
            : t("written.templates.footClean", "蓝图配置已与本地模板文件同步。")
          : undefined
      }
      footActions={
        !isNew ? (
          <CardSaveBar
            dirty={basicCard.dirty}
            saving={savingCard === "basic"}
            canSave={!avatarBusy}
            changeToken={basicCard.changeToken}
            onSave={handleSaveBasic}
            onReset={() => {
              basicCard.reset();
              clearCardNotice("basic");
            }}
          />
        ) : undefined
      }
    >
      <div className="sp-form-row">
        <Field
          label={t("written.templates.field.name", "模板名称")}
          required
          htmlFor="tpl-edit-name"
          reserveMessageSlot
          error={nameSubmitAttempted && !basicCard.draft.name.trim() ? "请填写模板名称。" : undefined}
        >
          <input
            ref={nameInputRef}
            id="tpl-edit-name"
            className="sp-input"
            aria-invalid={nameSubmitAttempted && !basicCard.draft.name.trim() ? "true" : undefined}
            value={basicCard.draft.name}
            placeholder={t("written.templates.field.namePh", "例如：多线研发标准团队")}
            onChange={(e) => {
              clearCardNotice("basic");
              basicCard.patchDraft({ name: e.target.value });
            }}
          />
        </Field>
        <Field label={t("written.templates.field.lead", "默认负责人")} required htmlFor="tpl-edit-lead" reserveMessageSlot>
          <Select
            id="tpl-edit-lead"
            options={memberOptions}
            value={effectiveLead}
            onChange={(leadMemberId) => {
              clearCardNotice("basic");
              basicCard.patchDraft({ leadMemberId });
            }}
          />
        </Field>
      </div>
      <Field label={t("written.templates.field.desc", "模板说明（选填）")} htmlFor="tpl-edit-desc">
        <input
          id="tpl-edit-desc"
          className="sp-input"
          value={basicCard.draft.description}
          placeholder={t("written.templates.field.descPh", "简述该蓝图适用的研发或协作场景")}
          onChange={(e) => {
            clearCardNotice("basic");
            basicCard.patchDraft({ description: e.target.value });
          }}
        />
      </Field>
      <AvatarPickerField
        key={entityKey ?? "new"}
        label={t("written.templates.field.avatar", "模板头像（选填）")}
        value={basicCard.draft.avatar}
        fallbackName={basicCard.draft.name.trim() || t("written.templates.createTitle", "新建项目组模板")}
        tone="ink"
        onChange={(nextAvatar) => {
          clearCardNotice("basic");
          basicCard.patchDraft({ avatar: nextAvatar });
        }}
        onBusyChange={setAvatarBusy}
      />
      {isNew && (
        <UserTagEditor
          itemKey="__new__"
          userTags={userTags}
          suggestions={userTagSuggestions}
          onChange={setUserTags}
        />
      )}
    </ConfigSectionCard>
  );

  const tagsSection = !isNew && template ? (
    <ConfigSectionCard
      title={t("written.templates.secTags.title", "我的标签")}
      badge={<SaveBoundaryPill state="instant" />}
      subtitle={t("written.templates.secTags.sub", "仅用于本机归类与筛选，增删后立即保存生效，无需点击「保存模板」。")}
      ariaLabel="我的标签"
    >
      {isMarketFork && (
        <MarketCategoryList
          categories={readOnlyMarketCategories}
          sourceLabel="市场"
          version={template.market?.baseVersion}
          hideWhenEmpty
        />
      )}
      <UserTagEditor
        itemKey={template.id}
        userTags={userTags}
        suggestions={userTagSuggestions}
        onSave={
          onSaveUserTags
            ? async (next) => {
                await onSaveUserTags(template.id, next);
                setUserTags(next);
              }
            : undefined
        }
      />
    </ConfigSectionCard>
  ) : null;

  const membersSection = (
    <GroupMemberFields
      portable
      title={t("written.templates.secMembers.title", "默认成员席位")}
      subtitle={t("written.templates.secMembers.sub", "维护蓝图成员岗位、员工手册与岗位工具；独立保存，不影响其他卡片草稿。")}
      members={membersCard.draft}
      leadMemberId={activeSavedLead}
      identities={identities}
      sharedTools={isNew ? collabCard.draft.sharedTools : collabCard.baseline.sharedTools}
      toolsCatalog={toolsCatalog}
      adapterCapabilities={adapterCapabilities}
      dirty={!isNew && membersCard.dirty}
      badge={isNew ? <SaveBoundaryPill state="pending" /> : <SaveBoundaryPill state={membersCard.dirty ? "dirty" : "active"} />}
      footHint={
        !isNew
          ? membersCard.dirty
            ? t("written.templates.footDirty", "蓝图存在未保存改动，保存不影响任何已有项目组。")
            : t("written.templates.footClean", "蓝图配置已与本地模板文件同步。")
          : undefined
      }
      footActions={
        !isNew ? (
          <CardSaveBar
            dirty={membersCard.dirty}
            saving={savingCard === "members"}
            changeToken={membersCard.changeToken}
            onSave={handleSaveMembers}
            onReset={() => {
              membersCard.reset();
              clearCardNotice("members");
            }}
          />
        ) : undefined
      }
      createDraft={() =>
        makeMemberDraft({ id: "", name: "", role: "" }, defaultIdentityRef, identities)
      }
      onCommitAdd={(draft) => {
        clearCardNotice("members");
        membersCard.setDraft((prev) => [...prev, draft]);
      }}
      onUpdate={(key, patch) => {
        clearCardNotice("members");
        membersCard.setDraft((prev) => prev.map((m) => (m.key === key ? { ...m, ...patch } : m)));
      }}
      onRemove={(key) => {
        clearCardNotice("members");
        membersCard.setDraft((prev) => (prev.length <= 1 ? prev : prev.filter((m) => m.key !== key)));
      }}
    />
  );

  const collabSection = (
    <ConfigSectionCard
      title={t("written.templates.secToolsRules.title", "共享工具与默认组规矩")}
      dirty={!isNew && collabCard.dirty}
      badge={isNew ? <SaveBoundaryPill state="pending" /> : <SaveBoundaryPill state={collabCard.dirty ? "dirty" : "active"} />}
      subtitle={t("written.templates.secToolsRules.sub", "按此蓝图实例化新建项目组时自动带入；独立保存，不影响其他卡片草稿。")}
      footHint={
        isNew
          ? undefined
          : collabCard.dirty
            ? t("written.templates.footDirty", "蓝图存在未保存改动，保存不影响任何已有项目组。")
            : t("written.templates.footClean", "蓝图配置已与本地模板文件同步。")
      }
      footActions={
        !isNew ? (
          <CardSaveBar
            dirty={collabCard.dirty}
            saving={savingCard === "collab"}
            changeToken={collabCard.changeToken}
            onSave={handleSaveCollab}
            onReset={() => {
              collabCard.reset();
              clearCardNotice("collab");
            }}
          />
        ) : undefined
      }
    >
      <ToolSelectionField
        label={t("written.templates.field.sharedTools", "全组共享工具（选填）")}
        toolsCatalog={toolsCatalog}
        value={collabCard.draft.sharedTools}
        onChange={(sharedTools) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ sharedTools });
        }}
      />
      <GroupFallbackPolicySection
        idPrefix="tpl"
        maxWaitHours={collabCard.draft.fallbackMaxWaitHours}
        mode={collabCard.draft.fallbackMode}
        maxWaitError={
          !parseGroupFallbackInput(collabCard.draft.fallbackMaxWaitHours, collabCard.draft.fallbackMode).ok
            ? t(
                "written.fallback.err.maxWaitHours",
                "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
              )
            : undefined
        }
        onMaxWaitHoursChange={(fallbackMaxWaitHours) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ fallbackMaxWaitHours });
        }}
        onModeChange={(fallbackMode) => {
          clearCardNotice("collab");
          collabCard.patchDraft({ fallbackMode });
        }}
      />
      <div className="written-rules-field">
        <div className="written-rules-head">
          <label className="sp-label" htmlFor="tpl-edit-rules">
            {t("written.templates.field.rules", "默认组规矩")}
            <AiContextIndicator
              tooltip={t("written.aiTip.templateRules", "实例化为项目组后，默认组规矩会注入每位成员的系统提示词")}
            />
          </label>
          <div className="written-rules-actions">
            {defaultRules && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  clearCardNotice("collab");
                  collabCard.patchDraft({ rules: defaultRules });
                }}
              >
                {t("written.action.resetDefault", "恢复默认")}
              </Button>
            )}
            {collabCard.draft.rules && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  clearCardNotice("collab");
                  collabCard.patchDraft({ rules: "" });
                }}
              >
                {t("written.action.clear", "清空")}
              </Button>
            )}
          </div>
        </div>
        <textarea
          id="tpl-edit-rules"
          className="sp-textarea"
          rows={5}
          value={collabCard.draft.rules}
          placeholder={t("written.templates.field.rulesPh", "填写实例化后默认带入的协作规矩…")}
          onChange={(e) => {
            clearCardNotice("collab");
            collabCard.patchDraft({ rules: e.target.value });
          }}
        />
      </div>
    </ConfigSectionCard>
  );

  const templateSetup = useMemo(
    () => (isNew ? null : inspectTemplatePendingSetup(membersCard.draft, identities)),
    [isNew, membersCard.draft, identities],
  );

  const subTabItems: ConfigSubTabItem<TemplateSubTab>[] = [
    { id: "basic", label: t("written.templates.tab.basic", "蓝图与标签"), dirty: basicCard.dirty },
    { id: "members", label: t("written.templates.tab.members", "成员蓝图"), dirty: membersCard.dirty },
    { id: "collab", label: t("written.templates.tab.collab", "工具与规矩"), dirty: collabCard.dirty },
  ];

  const innerContent = (
    <>
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        leading={
          <AvatarBadge
            src={isNew ? (basicCard.draft.avatar.trim() || undefined) : template?.avatar}
            name={isNew ? (basicCard.draft.name.trim() || t("written.templates.createTitle", "新建项目组模板")) : (template?.name ?? "模板")}
            tone="ink"
          />
        }
        title={
          isNew ? (
            <span className="written-bar-title-with-avatar">
              <span className="wsc-bar-title">{t("written.templates.createTitle", "新建项目组模板")}</span>
              <SaveBoundaryPill state="pending" />
            </span>
          ) : (
            template?.name ?? t("written.templates.listTitle", "我的项目组模板")
          )
        }
        subtitle={
          isNew
            ? t("written.templates.createSubtitle", "填写蓝图信息、成员岗位与组规矩后创建")
            : template
              ? `${template.id} · ${formatDocTime(template.updatedAt)}`
              : undefined
        }
        meta={
          !isNew && templateSetup?.hasPending ? (
            <StatusBadge tone="waiting">
              {t("written.templates.statusPending", "待配置 · {n} 席", { n: templateSetup.pendingCount })}
            </StatusBadge>
          ) : undefined
        }
        actions={
          isNew ? (
            onCancelNew ? (
              <Button size="small" variant="quiet" disabled={savingCard !== null || exiting} onClick={onCancelNew}>
                {t("written.action.cancel", "取消")}
              </Button>
            ) : null
          ) : template ? (
            <>
              {onInstantiate && (
                <Button size="small" variant="primary" onClick={() => onInstantiate(template)}>
                  <Icon name="plus" />
                  <span>{t("written.templates.instantiate", "以此模板新建项目组")}</span>
                </Button>
              )}
              <ActionMenu
                ariaLabel={t("written.templates.moreActions", "更多模板操作")}
                items={buildTemplateDetailActionItems({
                  template,
                  onOpenEvaluate,
                  onOpenPublish,
                  onClone,
                  onRequestDelete,
                })}
              />
            </>
          ) : null
        }
      />

      {!isNew && (
        <ConfigSubTabs
          items={subTabItems}
          value={subTab}
          onChange={setSubTab}
          idPrefix="tpl"
          ariaLabel={t("written.templates.tab.aria", "项目组模板配置分区")}
          dirtyLabel={t("written.pill.unsavedChanges", "有未保存改动")}
        />
      )}

      <div className={`paper-scroll-body written-config-scroll${justCreated ? " spc-unlock-enter" : ""}`}>
        <div className="sp-form">
          {!isNew && templateSetup?.hasPending && (
            <div className="written-pending-banner" role="status" data-template-pending-notice="true">
              <div className="written-pending-banner-copy">
                <span className="written-pending-banner-pill">{t("written.pendingSetup.badge", "待配置")}</span>
                <span>
                  {t(
                    "written.templates.pendingSetupBanner",
                    "本模板有 {n} 个成员席位尚未绑定可用的本机身份或引擎；请先在「成员蓝图」调整绑定，或前往「命途」为已下载身份配置引擎。",
                    { n: templateSetup.pendingCount },
                  )}
                </span>
              </div>
              <div className="written-pending-banner-actions">
                {subTab !== "members" && (
                  <Button size="small" variant="quiet" onClick={() => setSubTab("members")}>
                    {t("written.templates.goMembersTab", "查看成员蓝图")}
                  </Button>
                )}
                {bridge && templateSetup.pendingIdentityIds.length > 0 && (
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => {
                      void bridge
                        .invoke("shell.navigate", {
                          pageId: "plugin-hikoo-path-of-ai",
                          itemId: templateSetup.pendingIdentityIds[0],
                        })
                        .catch(() => {
                          toast.push({
                            tone: "info",
                            text: t("written.pendingSetup.openPathFallback", "请前往左侧「命途」为该身份配置 AI 引擎。"),
                          });
                        });
                    }}
                  >
                    {t("written.pendingSetup.openInPathShort", "前往命途配置身份")}
                  </Button>
                )}
              </div>
            </div>
          )}

          <Notice
            tone="info"
            text={t(
              "written.templates.infoBanner",
              "项目组模板是独立蓝图资产：按模板新建项目组是一次性实例化，建后项目组与原模板双向独立、互不影响。",
            )}
          />

          {isNew ? (
            <form
              className="sp-form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateSubmit();
              }}
            >
              {basicSection}
              {membersSection}
              {collabSection}
              <div className="sp-form-actions written-sticky-actions">
                <CardSaveBar
                  mode="create"
                  dirty
                  saving={savingCard === "create"}
                  canSave={!exiting && !avatarBusy}
                  saveLabel={t("written.templates.createSubmit", "创建模板")}
                  cancelLabel={t("written.action.cancel", "取消")}
                  onSave={handleCreateSubmit}
                  onCancel={onCancelNew}
                />
              </div>
            </form>
          ) : (
            <>
              <ConfigSubTabPanel id="basic" activeValue={subTab} idPrefix="tpl" keepMounted>
                {basicSection}
                {tagsSection}
              </ConfigSubTabPanel>
              <ConfigSubTabPanel id="members" activeValue={subTab} idPrefix="tpl" keepMounted>
                {membersSection}
              </ConfigSubTabPanel>
              <ConfigSubTabPanel id="collab" activeValue={subTab} idPrefix="tpl" keepMounted>
                {collabSection}
              </ConfigSubTabPanel>
            </>
          )}
        </div>
      </div>
    </>
  );

  return isNew ? (
    <div
      className={`paper-create-shell${exiting ? " is-exiting" : ""}`}
      data-tpl-create-pane=""
      data-exiting={exiting ? "true" : "false"}
    >
      {innerContent}
    </div>
  ) : (
    innerContent
  );
}
