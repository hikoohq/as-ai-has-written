import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AiContextIndicator,
  AvatarBadge,
  Button,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  deepEqualSlice,
  DetailBar,
  Field,
  focusFormField,
  MarketCategoryList,
  Notice,
  PageSaveBar,
  Select,
  StatusBadge,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  UserTagEditor,
  useUiLocale,
  type ActionMenuItem,
  type ConfigSubTabItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import { AvatarPickerField, getAvatarUriValidationError } from "./AvatarPickerField.js";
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
import { SeatQuickReplaceDialog } from "./MarketIdentityReplacePanel.js";
import { toIdentityOptions, useWrittenIdentityContext } from "./v21-widgets.js";
import {
  parseGroupFallbackInput,
  resolveFallbackDraftValues,
  resolvePrimaryIdentityId,
  validateMemberFallbackIdentities,
} from "./member-fallback.js";
import {
  formatDocTime,
  Icon,
  isExplicitPermissionMode,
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

interface TemplatePageDraft {
  basic: TemplateBasicSlice;
  userTags: string[];
  members: MemberDraft[];
  collab: TemplateCollabSlice;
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

function equalTemplateDraft(a: TemplatePageDraft, b: TemplatePageDraft): boolean {
  return (
    deepEqualSlice(a.basic, b.basic) &&
    deepEqualSlice(a.userTags, b.userTags) &&
    equalMemberDrafts(a.members, b.members) &&
    deepEqualSlice(a.collab, b.collab)
  );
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

export function pickPreservedTemplateGroupFlags(
  existing: Pick<GroupTemplateItem, "leadDispatchOnly" | "allowNonLeadSecretaryContact"> | null | undefined,
): { leadDispatchOnly?: true; allowNonLeadSecretaryContact?: true } {
  return {
    ...(existing?.leadDispatchOnly === true ? { leadDispatchOnly: true as const } : {}),
    ...(existing?.allowNonLeadSecretaryContact === true ? { allowNonLeadSecretaryContact: true as const } : {}),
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
  /** True while the catalog snapshot is still on its first load. */
  catalogLoading?: boolean;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  userTagSuggestions?: readonly string[];
  onBack?: () => void;
  onSave: (payload: TemplateSavePayload) => Promise<void>;
  onOpenEvaluate?: (template: GroupTemplateItem) => void;
  onOpenPublish?: (template: GroupTemplateItem) => void;
  onClone?: (template: GroupTemplateItem) => void;
  onRequestDelete?: (template: GroupTemplateItem) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewChange?: (preview: TemplateDraftPreview) => void;
  onInstantiate?: (template: GroupTemplateItem) => void;
  onReloadTemplates?: () => Promise<void>;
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
  catalogLoading = false,
  adapterCapabilities,
  defaultRules = "",
  userTagSuggestions = [],
  onBack,
  onSave,
  onOpenEvaluate,
  onOpenPublish,
  onClone,
  onRequestDelete,
  onDirtyChange,
  onPreviewChange,
  onInstantiate,
  onReloadTemplates,
  onCancelNew,
}: TemplateEditorPaneProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const { quotaMap, quotaAccounts } = useWrittenIdentityContext();
  const localIdentityOptions = useMemo(
    () => toIdentityOptions(identities, quotaMap, (item) => encodeIdentityRef(item.ref), quotaAccounts),
    [identities, quotaMap, quotaAccounts],
  );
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
  const serverDraft = useMemo<TemplatePageDraft>(
    () => ({
      basic: serverBasic,
      userTags: !isNew && template?.userTags ? [...template.userTags] : [],
      members: serverMembers,
      collab: serverCollab,
    }),
    [isNew, template?.userTags, serverBasic, serverMembers, serverCollab],
  );

  const pageDraft = usePageDraftState<TemplatePageDraft>(serverDraft, {
    entityKey,
    isEqual: equalTemplateDraft,
  });

  const [subTab, setSubTab] = useState<TemplateSubTab>("basic");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [nameSubmitAttempted, setNameSubmitAttempted] = useState(false);
  const [quickReplaceOpen, setQuickReplaceOpen] = useState(false);
  const toast = usePaperToast();
  const reportSaveError = useCallback(
    (msg: string, opts?: { fieldId?: string; tab?: TemplateSubTab }) => {
      if (!msg) return;
      setSaveError(msg);
      if (!isNew && opts?.tab) setSubTab(opts.tab);
      if (opts?.fieldId) {
        if (!focusFormField(opts.fieldId)) {
          window.setTimeout(() => focusFormField(opts.fieldId!), 0);
        }
      }
    },
    [isNew],
  );
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const savingRef = useRef(false);
  savingRef.current = saving;
  const onCancelNewRef = useRef(onCancelNew);
  onCancelNewRef.current = onCancelNew;
  const genRef = useRef(0);

  const clearSaveError = useCallback(() => setSaveError(""), []);

  useEffect(() => {
    genRef.current += 1;
    setSubTab("basic");
    setAvatarBusy(false);
    setSaving(false);
    setSaveError("");
    setNameSubmitAttempted(false);
    setQuickReplaceOpen(false);
    if (isNew) {
      nameInputRef.current?.focus({ preventScroll: true });
    }
  }, [entityKey, isNew]);

  const basicDirty = useMemo(
    () => !deepEqualSlice(pageDraft.draft.basic, pageDraft.baseline.basic),
    [pageDraft.draft.basic, pageDraft.baseline.basic],
  );
  const tagsDirty = useMemo(
    () => !deepEqualSlice(pageDraft.draft.userTags, pageDraft.baseline.userTags),
    [pageDraft.draft.userTags, pageDraft.baseline.userTags],
  );
  const membersDirty = useMemo(
    () => !equalMemberDrafts(pageDraft.draft.members, pageDraft.baseline.members),
    [pageDraft.draft.members, pageDraft.baseline.members],
  );
  const collabDirty = useMemo(
    () => !deepEqualSlice(pageDraft.draft.collab, pageDraft.baseline.collab),
    [pageDraft.draft.collab, pageDraft.baseline.collab],
  );
  const anyDirty = Boolean(entityKey && pageDraft.dirty);

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (!isNew || !onPreviewChange) return;
    onPreviewChange({
      name: pageDraft.draft.basic.name.trim() || "新建项目组模板",
      avatar: pageDraft.draft.basic.avatar.trim() || undefined,
      memberCount: pageDraft.draft.members.length,
    });
  }, [isNew, pageDraft.draft.basic.name, pageDraft.draft.basic.avatar, pageDraft.draft.members.length, onPreviewChange]);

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

  const memberOptions = useMemo(
    () =>
      pageDraft.draft.members
        .filter((m) => m.id.trim() && !m.disabled)
        .map((m) => ({
          value: m.id.trim(),
          label: `${memberDraftDisplayName(m, identityByValue, m.id.trim())} (${m.id.trim()})`,
        })),
    [pageDraft.draft.members, identityByValue],
  );
  const effectiveLead = memberOptions.some((o) => o.value === pageDraft.draft.basic.leadMemberId)
    ? pageDraft.draft.basic.leadMemberId
    : (memberOptions[0]?.value ?? "");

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
  };

  const handleSaveAll = async () => {
    if (saving || avatarBusy) return;
    const latest = latestServerRef.current;
    if (!isNew && !latest) return;

    const submitted = pageDraft.draft;
    const trimmedName = submitted.basic.name.trim();
    if (!trimmedName) {
      setNameSubmitAttempted(true);
      reportSaveError("请填写模板名称。", { fieldId: "tpl-edit-name", tab: "basic" });
      return;
    }
    const avatarErr = getAvatarUriValidationError(submitted.basic.avatar);
    if (avatarErr) {
      reportSaveError(avatarErr, { fieldId: "tpl-avatar", tab: "basic" });
      return;
    }

    if (tagsDirty) {
      if (submitted.userTags.length > 32) {
        reportSaveError(t("written.tags.overLimit", "「我的标签」最多保存 32 项，请先删减至上限内。"), { tab: "basic" });
        return;
      }
      if (submitted.userTags.some((tag) => tag.length > 40)) {
        reportSaveError(t("written.tags.tooLong", "「我的标签」存在超过 40 字的条目，请先移除。"), { tab: "basic" });
        return;
      }
    }

    const parsedMembers = parseMembersSlice(submitted.members);
    if (typeof parsedMembers === "string") {
      reportSaveError(parsedMembers, { tab: "members" });
      return;
    }

    const parsedFallback = parseGroupFallbackInput(
      submitted.collab.fallbackMaxWaitHours,
      submitted.collab.fallbackMode,
    );
    if (!parsedFallback.ok) {
      reportSaveError(
        t("written.fallback.err.maxWaitHours", "最大等待恢复时长需为 0～720 之间的数字（0 表示遇阻断耗尽立即降级）。"),
        { fieldId: "tpl-fallback-hours", tab: "collab" },
      );
      return;
    }

    const trimmedAvatar = submitted.basic.avatar.trim();
    const trimmedDesc = submitted.basic.description.trim();
    const submittedLead =
      parsedMembers.some((m) => m.id === effectiveLead) ? effectiveLead : parsedMembers[0].id;
    const nextShared = submitted.collab.sharedTools.map((item) => ({ ...item }));
    const enabledIds = new Set(parsedMembers.filter((m) => m.disabled !== true).map((m) => m.id));
    const nextIdleWatch = latest ? clonePortableIdleWatch(latest.idleWatch, enabledIds) : undefined;
    const includeUserTags = isNew ? submitted.userTags.length > 0 : tagsDirty;

    const payload: TemplateSavePayload = {
      ...(!isNew && latest ? { id: latest.id } : {}),
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
      ...(includeUserTags ? { userTags: [...submitted.userTags] } : {}),
      group: {
        specVersion: "1",
        name: trimmedName,
        ...(trimmedAvatar ? { avatar: trimmedAvatar } : {}),
        leadMemberId: submittedLead,
        ...(!isNew ? pickPreservedTemplateGroupFlags(latest) : {}),
        rules: submitted.collab.rules,
        ...(nextShared.length > 0 ? { sharedTools: nextShared } : {}),
        ...(nextIdleWatch ? { idleWatch: nextIdleWatch } : {}),
        ...(latest?.patrol ? { patrol: { ...latest.patrol } } : {}),
        fallback: parsedFallback.config,
        members: parsedMembers,
      },
    };

    const reqId = ++genRef.current;
    const submittedKey = entityKey;
    const savedFb = resolveFallbackDraftValues(parsedFallback.config);
    const savedMembers = parsedMembers.map((m) => makeMemberDraft(m, defaultIdentityRef, identities));
    const savedDraft: TemplatePageDraft = {
      basic: {
        name: trimmedName,
        avatar: trimmedAvatar,
        description: trimmedDesc,
        leadMemberId: submittedLead,
      },
      userTags: [...submitted.userTags],
      members: savedMembers,
      collab: {
        sharedTools: nextShared,
        fallbackMaxWaitHours: savedFb.maxWaitHours,
        fallbackMode: savedFb.mode,
        rules: submitted.collab.rules,
      },
    };

    setSaving(true);
    setSaveError("");
    try {
      await onSave(payload);
      if (reqId !== genRef.current) return;
      if (!isNew && latest) {
        latestServerRef.current = {
          ...latest,
          name: trimmedName,
          avatar: trimmedAvatar || undefined,
          description: trimmedDesc || undefined,
          leadMemberId: submittedLead,
          members: parsedMembers,
          sharedTools: nextShared.length > 0 ? nextShared : undefined,
          fallback: parsedFallback.config,
          rules: submitted.collab.rules,
          ...(includeUserTags ? { userTags: [...submitted.userTags] } : {}),
        };
        pageDraft.setDraft((cur) =>
          equalTemplateDraft(cur, submitted)
            ? {
                ...savedDraft,
                members: savedMembers.map((item, idx) => ({ ...item, key: cur.members[idx]?.key ?? item.key })),
              }
            : cur,
        );
        pageDraft.commit(savedDraft, submittedKey);
        setNameSubmitAttempted(false);
        toast.push({ tone: "ok", text: t("written.templates.savedAll", "模板配置已保存。"), sound: "knock" });
      }
    } catch (err) {
      if (reqId !== genRef.current) return;
      reportSaveError(formatVortexError(err));
    } finally {
      if (reqId === genRef.current) setSaving(false);
    }
  };

  const handleResetAll = () => {
    setSaveError("");
    setNameSubmitAttempted(false);
    pageDraft.reset();
  };

  const isMarketFork = !isNew && Boolean(template?.market || template?.source === "market");
  const readOnlyMarketCategories = template?.marketCategories ?? template?.market?.marketCategories ?? [];

  const basicSection = (
    <ConfigSectionCard
      title={t("written.templates.secBlueprint.title", "蓝图配置")}
      dirty={!isNew && basicDirty}
      tone={isNew ? "highlight" : "default"}
      subtitle={
        isNew
          ? t("written.templates.secBlueprint.subCreate", "填写名称、说明、初始标签、成员岗位、共享工具与默认组规矩后，在页面底部点击「创建模板」统一落盘。")
          : t("written.templates.secBlueprint.subEdit", "调整模板名称、说明与默认负责人；所有页签改动与「我的标签」均随页面底部「保存」一次落盘。")
      }
    >
      <div className="sp-form-row">
        <Field
          label={t("written.templates.field.name", "模板名称")}
          required
          htmlFor="tpl-edit-name"
          reserveMessageSlot
          error={nameSubmitAttempted && !pageDraft.draft.basic.name.trim() ? "请填写模板名称。" : undefined}
        >
          <input
            ref={nameInputRef}
            id="tpl-edit-name"
            className="sp-input"
            aria-invalid={nameSubmitAttempted && !pageDraft.draft.basic.name.trim() ? "true" : undefined}
            value={pageDraft.draft.basic.name}
            placeholder={t("written.templates.field.namePh", "例如：多线研发标准团队")}
            onChange={(e) => {
              clearSaveError();
              pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, name: e.target.value } }));
            }}
          />
        </Field>
        <Field label={t("written.templates.field.lead", "默认负责人")} required htmlFor="tpl-edit-lead" reserveMessageSlot>
          <Select
            id="tpl-edit-lead"
            options={memberOptions}
            value={effectiveLead}
            onChange={(leadMemberId) => {
              clearSaveError();
              pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, leadMemberId } }));
            }}
          />
        </Field>
      </div>
      <Field label={t("written.templates.field.desc", "模板说明（选填）")} htmlFor="tpl-edit-desc">
        <input
          id="tpl-edit-desc"
          className="sp-input"
          value={pageDraft.draft.basic.description}
          placeholder={t("written.templates.field.descPh", "简述该蓝图适用的研发或协作场景")}
          onChange={(e) => {
            clearSaveError();
            pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, description: e.target.value } }));
          }}
        />
      </Field>
      <AvatarPickerField
        key={entityKey ?? "new"}
        inputId="tpl-avatar"
        label={t("written.templates.field.avatar", "模板头像（选填）")}
        value={pageDraft.draft.basic.avatar}
        fallbackName={pageDraft.draft.basic.name.trim() || t("written.templates.createTitle", "新建项目组模板")}
        tone="ink"
        onChange={(nextAvatar) => {
          clearSaveError();
          pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, avatar: nextAvatar } }));
        }}
        onBusyChange={setAvatarBusy}
      />
      {isNew && (
        <div data-field-id="tpl-edit-tags">
          <UserTagEditor
            itemKey="__new__"
            userTags={pageDraft.draft.userTags}
            suggestions={userTagSuggestions}
            onChange={(next) => {
              clearSaveError();
              pageDraft.patchDraft({ userTags: next });
            }}
          />
        </div>
      )}
    </ConfigSectionCard>
  );

  const tagsSection = !isNew && template ? (
    <ConfigSectionCard
      title={t("written.templates.secTags.title", "我的标签")}
      dirty={tagsDirty}
      subtitle={t("written.templates.secTags.sub", "仅用于本机归类与筛选，增删改动随页面底部「保存」一并落盘本机。")}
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
      <div data-field-id="tpl-edit-tags">
        <UserTagEditor
          itemKey={template.id}
          userTags={pageDraft.draft.userTags}
          suggestions={userTagSuggestions}
          onChange={(next) => {
            clearSaveError();
            pageDraft.patchDraft({ userTags: next });
          }}
        />
      </div>
    </ConfigSectionCard>
  ) : null;

  const membersSection = (
    <GroupMemberFields
      portable
      returnPageId="written-templates"
      title={t("written.templates.secMembers.title", "默认成员席位")}
      subtitle={t("written.templates.secMembers.sub", "维护蓝图成员岗位、员工手册与岗位工具，统一随页面底部「保存」落盘。")}
      members={pageDraft.draft.members}
      leadMemberId={effectiveLead}
      identities={identities}
      sharedTools={pageDraft.draft.collab.sharedTools}
      toolsCatalog={toolsCatalog}
      toolsLoading={catalogLoading}
      adapterCapabilities={adapterCapabilities}
      dirty={!isNew && membersDirty}
      createDraft={() =>
        makeMemberDraft({ id: "", name: "", role: "" }, defaultIdentityRef, identities)
      }
      onCommitAdd={(draft) => {
        clearSaveError();
        pageDraft.setDraft((prev) => ({ ...prev, members: [...prev.members, draft] }));
      }}
      onUpdate={(key, patch) => {
        clearSaveError();
        pageDraft.setDraft((prev) => ({
          ...prev,
          members: prev.members.map((m) => {
            if (m.key !== key) return m;
            const merged = { ...m, ...patch };
            if (merged.memoryMode !== "stateless") delete merged.memoryMode;
            return merged;
          }),
        }));
      }}
      onRemove={(key) => {
        clearSaveError();
        pageDraft.setDraft((prev) => ({
          ...prev,
          members: prev.members.length <= 1 ? prev.members : prev.members.filter((m) => m.key !== key),
        }));
      }}
    />
  );

  const collabSection = (
    <ConfigSectionCard
      title={t("written.templates.secToolsRules.title", "共享工具与默认组规矩")}
      dirty={!isNew && collabDirty}
      subtitle={t("written.templates.secToolsRules.sub", "按此蓝图实例化新建项目组时自动带入，统一随页面底部「保存」落盘。")}
    >
      <ToolSelectionField
        label={t("written.templates.field.sharedTools", "全组共享工具（选填）")}
        toolsCatalog={toolsCatalog}
        loading={catalogLoading}
        value={pageDraft.draft.collab.sharedTools}
        onChange={(sharedTools) => {
          clearSaveError();
          pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, sharedTools } }));
        }}
      />
      <GroupFallbackPolicySection
        idPrefix="tpl"
        maxWaitHours={pageDraft.draft.collab.fallbackMaxWaitHours}
        mode={pageDraft.draft.collab.fallbackMode}
        maxWaitError={
          !parseGroupFallbackInput(
            pageDraft.draft.collab.fallbackMaxWaitHours,
            pageDraft.draft.collab.fallbackMode,
          ).ok
            ? t(
                "written.fallback.err.maxWaitHours",
                "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
              )
            : undefined
        }
        onMaxWaitHoursChange={(fallbackMaxWaitHours) => {
          clearSaveError();
          pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, fallbackMaxWaitHours } }));
        }}
        onModeChange={(fallbackMode) => {
          clearSaveError();
          pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, fallbackMode } }));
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
                  clearSaveError();
                  pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, rules: defaultRules } }));
                }}
              >
                {t("written.action.resetDefault", "恢复默认")}
              </Button>
            )}
            {pageDraft.draft.collab.rules && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  clearSaveError();
                  pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, rules: "" } }));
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
          value={pageDraft.draft.collab.rules}
          placeholder={t("written.templates.field.rulesPh", "填写实例化后默认带入的协作规矩…")}
          onChange={(e) => {
            clearSaveError();
            pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, rules: e.target.value } }));
          }}
        />
      </div>
    </ConfigSectionCard>
  );

  const templateSetup = useMemo(
    () => (isNew ? null : inspectTemplatePendingSetup(pageDraft.draft.members, identities)),
    [isNew, pageDraft.draft.members, identities],
  );
  const openTemplateQuickReplace = () => {
    if (anyDirty) {
      toast.push({
        tone: "info",
        text: t(
          "written.market.idReplace.saveTplDraftFirst",
          "请先保存或撤销当前未保存的模板改动，再执行快捷匹配替换。",
        ),
      });
      return;
    }
    setQuickReplaceOpen(true);
  };

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    const submitted = pageDraft.draft;
    const issues: PageSaveValidationIssue[] = [];
    if (!submitted.basic.name.trim()) {
      issues.push({
        fieldId: "tpl-edit-name",
        label: t("written.templates.field.name", "模板名称"),
        message: "请填写模板名称。",
        tabId: isNew ? undefined : "basic",
      });
    }
    if (tagsDirty) {
      if (submitted.userTags.length > 32) {
        issues.push({
          fieldId: "tpl-edit-tags",
          label: t("written.tags.userLabel", "我的标签"),
          message: t("written.tags.overLimit", "「我的标签」最多保存 32 项，请先删减至上限内。"),
          tabId: isNew ? undefined : "basic",
        });
      } else if (submitted.userTags.some((tag) => tag.length > 40)) {
        issues.push({
          fieldId: "tpl-edit-tags",
          label: t("written.tags.userLabel", "我的标签"),
          message: t("written.tags.tooLong", "「我的标签」存在超过 40 字的条目，请先移除。"),
          tabId: isNew ? undefined : "basic",
        });
      }
    }
    const parsedMembers = parseMembersSlice(submitted.members);
    if (typeof parsedMembers === "string") {
      issues.push({
        fieldId: "tpl-members-panel",
        label: t("written.templates.tab.members", "成员蓝图"),
        message: parsedMembers,
        tabId: isNew ? undefined : "members",
      });
    }
    const parsedFallback = parseGroupFallbackInput(
      submitted.collab.fallbackMaxWaitHours,
      submitted.collab.fallbackMode,
    );
    if (!parsedFallback.ok) {
      issues.push({
        fieldId: "tpl-fallback-hours",
        label: t("written.fallback.field.maxWaitLabel", "最大等待恢复时长"),
        message: t(
          "written.fallback.err.maxWaitHours",
          "最大等待恢复时长需为不小于 0 的数字（0 表示遇阻断耗尽立即降级）。",
        ),
        tabId: isNew ? undefined : "collab",
      });
    }
    return issues;
  }, [pageDraft.draft, tagsDirty, isNew, parseMembersSlice, locale]);

  const activeEditIssues = pageDraft.dirty ? validationIssues : [];
  const countTplTabIssues = (tab: TemplateSubTab) => activeEditIssues.filter((i) => i.tabId === tab).length;

  const subTabItems: ConfigSubTabItem<TemplateSubTab>[] = [
    {
      id: "basic",
      label: t("written.templates.tab.basic", "蓝图与标签"),
      dirty: basicDirty || tagsDirty,
      ...(countTplTabIssues("basic") > 0 ? { badge: countTplTabIssues("basic"), badgeTone: "error" as const } : {}),
    },
    {
      id: "members",
      label: t("written.templates.tab.members", "成员蓝图"),
      dirty: membersDirty,
      ...(countTplTabIssues("members") > 0 ? { badge: countTplTabIssues("members"), badgeTone: "error" as const } : {}),
    },
    {
      id: "collab",
      label: t("written.templates.tab.collab", "工具与规矩"),
      dirty: collabDirty,
      ...(countTplTabIssues("collab") > 0 ? { badge: countTplTabIssues("collab"), badgeTone: "error" as const } : {}),
    },
  ];

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    if (isNew) return [];
    const out: PageSaveBarDirtySection[] = [];
    if (basicDirty) {
      out.push({
        id: "basic",
        label: t("written.templates.secBlueprint.title", "蓝图配置"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (tagsDirty) {
      out.push({
        id: "tags",
        label: t("written.templates.secTags.title", "我的标签"),
        onJump: () => setSubTab("basic"),
      });
    }
    if (membersDirty) {
      out.push({
        id: "members",
        label: t("written.templates.tab.members", "成员蓝图"),
        onJump: () => setSubTab("members"),
      });
    }
    if (collabDirty) {
      out.push({
        id: "collab",
        label: t("written.templates.tab.collab", "工具与规矩"),
        onJump: () => setSubTab("collab"),
      });
    }
    return out;
  }, [isNew, basicDirty, tagsDirty, membersDirty, collabDirty]);

  const innerContent = (
    <>
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        leading={
          <AvatarBadge
            src={isNew ? (pageDraft.draft.basic.avatar.trim() || undefined) : template?.avatar}
            name={
              isNew
                ? (pageDraft.draft.basic.name.trim() || t("written.templates.createTitle", "新建项目组模板"))
                : (template?.name ?? "模板")
            }
            tone="ink"
          />
        }
        title={
          isNew
            ? t("written.templates.createTitle", "新建项目组模板")
            : (template?.name ?? t("written.templates.listTitle", "我的项目组模板"))
        }
        subtitle={
          isNew
            ? t("written.templates.createSubtitle", "填写蓝图信息、成员岗位与组规矩后创建")
            : template
              ? (
                <span title={template.id}>
                  {t("written.templates.subtitleMeta", "项目组模板 · {time}", { time: formatDocTime(template.updatedAt) })}
                </span>
              )
              : undefined
        }
        meta={
          !isNew && templateSetup?.hasPending ? (
            templateSetup.hasBlocked ? (
              <StatusBadge tone="waiting">
                {t("written.templates.statusPending", "待配置 · {n} 席", { n: templateSetup.pendingCount })}
              </StatusBadge>
            ) : (
              <StatusBadge tone="info">
                {t("written.templates.statusFallbackReady", "替补就绪 · {n} 席", {
                  n: templateSetup.fallbackReadyCount,
                })}
              </StatusBadge>
            )
          ) : undefined
        }
        actions={
          isNew ? (
            onCancelNew ? (
              <Button size="small" variant="quiet" disabled={saving || exiting} onClick={onCancelNew}>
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
                <span className="written-pending-banner-pill">
                  {!templateSetup.hasBlocked
                    ? t("written.pendingSetup.fallbackReadyBadge", "主待配 · 替补可用")
                    : t("written.pendingSetup.badge", "待配置")}
                </span>
                <span>
                  {!templateSetup.hasBlocked
                    ? t(
                        "written.templates.pendingSetupFallbackReady",
                        "本模板有 {n} 个成员席位主身份待配置，但替补链均有本机可用身份（实例化后将自动由首个可用备选顶班）；你可快捷匹配替换，或前往「身份」补齐主身份。",
                        { n: templateSetup.fallbackReadyCount },
                      )
                    : templateSetup.fallbackReadyCount > 0
                      ? t(
                          "written.templates.pendingSetupMixed",
                          "本模板有 {blocked} 个成员席位暂缺可用身份（另 {fallback} 席主待配但替补可用）；可一键快捷匹配替换，或在「成员蓝图」调整绑定、前往「身份」配置引擎。",
                          { blocked: templateSetup.blockedCount, fallback: templateSetup.fallbackReadyCount },
                        )
                      : t(
                          "written.templates.pendingSetupBanner",
                          "本模板有 {n} 个成员席位尚未绑定可用的本机身份或引擎；请先在「成员蓝图」调整绑定，或前往「身份」为已下载身份配置引擎。",
                          { n: templateSetup.pendingCount },
                        )}
                </span>
              </div>
              <div className="written-pending-banner-actions">
                {bridge && template && (
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="open-template-quick-replace"
                    onClick={openTemplateQuickReplace}
                  >
                    {t("written.market.idReplace.quickOpenBtn", "快捷匹配/替换待配身份")}
                  </Button>
                )}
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
                          tab: "identities",
                          itemId: templateSetup.pendingIdentityIds[0],
                          returnPageId: "written-templates",
                        })
                        .catch(() => {
                          toast.push({
                            tone: "info",
                            text: t("written.pendingSetup.openPathFallback", "请前往左侧「身份」为该身份配置 AI 引擎。"),
                          });
                        });
                    }}
                  >
                    {t("written.pendingSetup.openInPathShort", "前往「身份」配置")}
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
            <>
              {basicSection}
              <div data-field-id="tpl-members-panel">{membersSection}</div>
              {collabSection}
            </>
          ) : (
            <>
              <ConfigSubTabPanel id="basic" activeValue={subTab} idPrefix="tpl" keepMounted>
                {basicSection}
                {tagsSection}
              </ConfigSubTabPanel>
              <ConfigSubTabPanel id="members" activeValue={subTab} idPrefix="tpl" keepMounted>
                <div data-field-id="tpl-members-panel">{membersSection}</div>
              </ConfigSubTabPanel>
              <ConfigSubTabPanel id="collab" activeValue={subTab} idPrefix="tpl" keepMounted>
                {collabSection}
              </ConfigSubTabPanel>
            </>
          )}
        </div>
      </div>

      {isNew ? (
        <PageSaveBar
          mode="create"
          dirty={pageDraft.dirty}
          saving={saving}
          canSave={!exiting && !avatarBusy}
          validationIssues={validationIssues}
          errorText={saveError || undefined}
          saveLabel={t("written.templates.createSubmit", "创建模板")}
          cancelLabel={t("written.action.cancel", "取消")}
          changeToken={pageDraft.changeToken}
          onSave={handleSaveAll}
          onCancel={onCancelNew}
        />
      ) : (
        <PageSaveBar
          dirty={pageDraft.dirty}
          saving={saving}
          canSave={!avatarBusy}
          dirtySections={dirtySections}
          validationIssues={activeEditIssues}
          onSwitchTab={(tabId) => setSubTab(tabId as TemplateSubTab)}
          errorText={saveError || undefined}
          changeToken={pageDraft.changeToken}
          onSave={handleSaveAll}
          onReset={handleResetAll}
        />
      )}
      {!isNew && template && (
        <SeatQuickReplaceDialog
          open={quickReplaceOpen}
          kind="group-template"
          targetId={template.id}
          targetName={template.name}
          localIdentityOptions={localIdentityOptions}
          onClose={() => setQuickReplaceOpen(false)}
          onApplied={async () => {
            await onReloadTemplates?.();
          }}
        />
      )}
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
