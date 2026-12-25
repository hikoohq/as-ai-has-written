import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AdvancedSection,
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
  HelpTip,
  MarketCategoryList,
  PageSaveBar,
  Select,
  StatusBadge,
  usePageDraftState,
  usePaperToast,
  useUiBridge,
  UserTagEditor,
  useUiLocale,
  type AdvancedSummaryItem,
  type ConfigSubTabItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import { AvatarPickerField } from "./AvatarPickerField.js";
import { resolveLocalizedDefaultRules } from "./group-editor-draft.js";
import { t } from "./i18n.js";
import { inspectTemplatePendingSetup, isIdentityItemPendingSetup } from "./pending-setup.js";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import {
  encodeIdentityRef,
  GroupMemberFields,
  makeMemberDraft,
  memberDraftDisplayName,
  type MemberDraft,
} from "./GroupMemberFields.js";
import { clonePortableIdleWatch } from "./GroupSourceBar.js";
import { ToolSelectionField } from "./ToolSelectionField.js";
import { GroupFallbackPolicySection } from "./GroupFallbackPolicySection.js";
import { SeatQuickReplaceDialog } from "./MarketIdentityReplacePanel.js";
import { DirtyNavigationDialog } from "./DirtyNavigationDialog.js";
import { toIdentityOptions, useWrittenIdentityContext } from "./v21-widgets.js";
import {
  parseGroupFallbackInput,
  resolveFallbackDraftValues,
} from "./member-fallback.js";
import {
  buildTemplateDetailActionItems,
  equalTemplateDraft,
  equalTemplateMemberDrafts,
  formatTemplateVersionTag,
  isMarketSourcedTemplate,
  parseTemplateMembersSlice,
  pickPreservedTemplateGroupFlags,
  templateToBasic,
  templateToCollab,
  type AdoptedGroupTemplateCopy,
  type TemplateDetailActionCallbacks,
  type TemplateDraftPreview,
  type TemplatePageDraft,
  type TemplateSavePayload,
  type TemplateSubTab,
} from "./template-draft-helpers.js";
export {
  buildTemplateDetailActionItems,
  pickPreservedTemplateGroupFlags,
  type TemplateDetailActionCallbacks,
  type TemplateDraftPreview,
  type TemplateSavePayload,
};
import {
  formatDocTime,
  Icon,
  type AdapterCapabilitiesMap,
  type GroupTemplateItem,
  type IdentityOption,
  type ToolCatalog,
  type ToolSelection,
} from "./types.js";

const INNER_LAYER_SELECTOR =
  '.paper-popover, .sp-confirm-backdrop, .sp-menu-list, .sp-drawer-backdrop, [role="dialog"]';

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
  onSave: (payload: TemplateSavePayload) => Promise<GroupTemplateItem | void>;
  onOpenEvaluate?: (template: GroupTemplateItem) => void;
  onOpenPublish?: (template: GroupTemplateItem) => void;
  onClone?: (template: GroupTemplateItem) => void;
  onRequestDelete?: (template: GroupTemplateItem) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onPreviewChange?: (preview: TemplateDraftPreview) => void;
  onInstantiate?: (template: GroupTemplateItem) => void;
  onReloadTemplates?: () => Promise<void>;
  onCancelNew?: () => void;
  marketAdoptedCopy?: AdoptedGroupTemplateCopy | null;
  checkingMarketUpdate?: boolean;
  onCheckMarketUpdate?: (template: GroupTemplateItem) => void;
  onOpenMarketUpdate?: (template: GroupTemplateItem) => void;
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
  marketAdoptedCopy = null,
  checkingMarketUpdate = false,
  onCheckMarketUpdate,
  onOpenMarketUpdate,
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
  const effectiveDefaultRules = useMemo(
    () => resolveLocalizedDefaultRules(locale, defaultRules),
    [locale, defaultRules],
  );
  const serverCollab = useMemo(
    () => (isNew ? templateToCollab(null, effectiveDefaultRules) : templateToCollab(template, effectiveDefaultRules)),
    [isNew, template, effectiveDefaultRules],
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
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [avatarMounted, setAvatarMounted] = useState(false);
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
    setAvatarOpen(false);
    setAvatarMounted(false);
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
    () => !equalTemplateMemberDrafts(pageDraft.draft.members, pageDraft.baseline.members),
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

  const [dirtyInstantiateOpen, setDirtyInstantiateOpen] = useState(false);
  const [dirtyInstantiateSaving, setDirtyInstantiateSaving] = useState(false);

  const handleSaveAll = async (): Promise<GroupTemplateItem | null> => {
    if (saving || avatarBusy) return null;
    const latest = latestServerRef.current;
    if (!isNew && !latest) return null;

    const submitted = pageDraft.draft;
    const trimmedName = submitted.basic.name.trim();
    if (!trimmedName) {
      setNameSubmitAttempted(true);
      reportSaveError("请填写模板名称。", { fieldId: "tpl-edit-name", tab: "basic" });
      return null;
    }

    if (tagsDirty) {
      if (submitted.userTags.length > 32) {
        reportSaveError(t("written.tags.overLimit", "「我的标签」最多保存 32 项，请先删减至上限内。"), { tab: "basic" });
        return null;
      }
      if (submitted.userTags.some((tag) => tag.length > 40)) {
        reportSaveError(t("written.tags.tooLong", "「我的标签」存在超过 40 字的条目，请先移除。"), { tab: "basic" });
        return null;
      }
    }

    const parsedMembers = parseTemplateMembersSlice({
      list: submitted.members,
      identities,
      identityByValue,
      knownNamedIdentityIds,
    });
    if (typeof parsedMembers === "string") {
      reportSaveError(parsedMembers, { tab: "members" });
      return null;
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
      return null;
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
      const savedFromServer = await onSave(payload);
      if (reqId !== genRef.current) return null;
      if (!isNew && latest) {
        const nextSavedTemplate: GroupTemplateItem = savedFromServer ?? {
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
        latestServerRef.current = nextSavedTemplate;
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
        return nextSavedTemplate;
      }
      return null;
    } catch (err) {
      if (reqId !== genRef.current) return null;
      reportSaveError(formatVortexError(err));
      return null;
    } finally {
      if (reqId === genRef.current) setSaving(false);
    }
  };

  const handleResetAll = () => {
    setSaveError("");
    setNameSubmitAttempted(false);
    pageDraft.reset();
  };

  const isMarketFork = !isNew && isMarketSourcedTemplate(template, marketAdoptedCopy);
  const marketUpdateVersion = formatTemplateVersionTag(marketAdoptedCopy?.update?.version);
  const showMarketUpdateBtn = isMarketFork && Boolean(onCheckMarketUpdate || onOpenMarketUpdate);
  const readOnlyMarketCategories = template?.marketCategories ?? template?.market?.marketCategories ?? [];
  const showAvatarEditor = avatarOpen || avatarBusy;
  const keepAvatarMounted = avatarMounted || showAvatarEditor;
  const tplFallbackName = pageDraft.draft.basic.name.trim() || t("written.templates.createTitle", "新建项目组模板");
  const tplAvatarPreview = pageDraft.draft.basic.avatar.trim() || undefined;
  const tplFallbackValid = parseGroupFallbackInput(
    pageDraft.draft.collab.fallbackMaxWaitHours,
    pageDraft.draft.collab.fallbackMode,
  ).ok;
  const tplTagsSummary: AdvancedSummaryItem[] = [
    ...(pageDraft.draft.userTags.length > 0
      ? [{ key: "tags", label: t("written.adv.sum.tags", "标签 {count}", { count: pageDraft.draft.userTags.length }) }]
      : []),
    ...(isMarketFork && readOnlyMarketCategories.length > 0
      ? [{ key: "market", label: t("written.adv.sum.market", "市场蓝图") }]
      : []),
  ];
  const tplFallbackSummary: AdvancedSummaryItem[] = [
    ...(pageDraft.draft.collab.fallbackMode === "auto"
      ? [{ key: "fbAuto", label: t("written.adv.sum.fbAuto", "替补自动") }]
      : []),
    ...(pageDraft.draft.collab.fallbackMaxWaitHours.trim() && pageDraft.draft.collab.fallbackMaxWaitHours.trim() !== "10"
      ? [{ key: "fbWait", label: t("written.adv.sum.fbWait", "降级 {hours}h", { hours: pageDraft.draft.collab.fallbackMaxWaitHours.trim() }) }]
      : []),
  ];

  const basicSection = (
    <ConfigSectionCard
      title={t("written.templates.secBlueprint.title", "蓝图配置")}
      dirty={!isNew && basicDirty}
      tone={isNew ? "highlight" : "default"}
      actions={
        <HelpTip
          fieldLabel={t("written.templates.secBlueprint.title", "蓝图配置")}
          content={t(
            "written.templates.infoBanner",
            "项目组模板是独立蓝图资产：按模板新建项目组是一次性实例化，建后项目组与原模板双向独立、互不影响。",
          )}
        />
      }
    >
      <div className="sp-form-row">
        <Field
          label={t("written.templates.field.name", "模板名称")}
          required
          htmlFor="tpl-edit-name"
          reserveMessageSlot={1}
          error={nameSubmitAttempted && !pageDraft.draft.basic.name.trim() ? "请填写模板名称。" : undefined}
        >
          <div className="written-name-avatar-row">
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
            <button
              type="button"
              className="written-inline-avatar-btn"
              disabled={avatarBusy && showAvatarEditor}
              aria-expanded={showAvatarEditor}
              aria-label={t("written.groups.field.avatarToggle", "头像")}
              onClick={() => {
                if (avatarBusy && showAvatarEditor) return;
                setAvatarMounted(true);
                setAvatarOpen((v) => !v);
              }}
            >
              <AvatarBadge src={tplAvatarPreview} name={tplFallbackName} size="xs" tone="ink" />
              <span>{t("written.groups.field.avatarToggle", "头像")}</span>
            </button>
          </div>
          {keepAvatarMounted && (
            <div className="written-inline-avatar-panel" hidden={!showAvatarEditor}>
              <AvatarPickerField
                key={entityKey ?? "new"}
                inputId="tpl-avatar"
                label={t("written.groups.field.avatarToggle", "头像")}
                hint=""
                value={pageDraft.draft.basic.avatar}
                fallbackName={tplFallbackName}
                tone="ink"
                onChange={(nextAvatar) => {
                  clearSaveError();
                  pageDraft.setDraft((prev) => ({ ...prev, basic: { ...prev.basic, avatar: nextAvatar } }));
                }}
                onBusyChange={setAvatarBusy}
              />
            </div>
          )}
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
      {isNew && (
        <AdvancedSection
          id="tpl-create-tags-adv"
          title={t("written.templates.secTags.title", "我的标签")}
          summaryItems={tplTagsSummary}
        >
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
        </AdvancedSection>
      )}
    </ConfigSectionCard>
  );

  const tagsSection = !isNew && template ? (
    <AdvancedSection
      id="tpl-edit-tags-adv"
      title={t("written.templates.secTags.title", "我的标签")}
      summaryItems={tplTagsSummary}
      dirty={tagsDirty}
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
    </AdvancedSection>
  ) : null;

  const membersSection = (
    <GroupMemberFields
      portable
      returnPageId="written-templates"
      title={t("written.templates.secMembers.title", "默认成员席位")}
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
    <>
      <ConfigSectionCard
        title={t("written.templates.secToolsRules.title", "共享工具与默认组规矩")}
        dirty={!isNew && collabDirty}
      >
        <ToolSelectionField
          label={t("written.groups.field.sharedToolsShort", "全组共享工具")}
          toolsCatalog={toolsCatalog}
          loading={catalogLoading}
          value={pageDraft.draft.collab.sharedTools}
          onChange={(sharedTools) => {
            clearSaveError();
            pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, sharedTools } }));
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
              {effectiveDefaultRules && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    clearSaveError();
                    pageDraft.setDraft((prev) => ({ ...prev, collab: { ...prev.collab, rules: effectiveDefaultRules } }));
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

      <AdvancedSection
        id="tpl-collab-fallback-adv"
        title={t("written.fallback.policy.title", "身份降级策略")}
        summaryItems={tplFallbackSummary}
        hasError={!tplFallbackValid}
      >
        <GroupFallbackPolicySection
          idPrefix="tpl"
          maxWaitHours={pageDraft.draft.collab.fallbackMaxWaitHours}
          mode={pageDraft.draft.collab.fallbackMode}
          maxWaitError={
            !tplFallbackValid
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
      </AdvancedSection>
    </>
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
    const parsedMembers = parseTemplateMembersSlice({
      list: submitted.members,
      identities,
      identityByValue,
      knownNamedIdentityIds,
    });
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
    return issues.map((issue) => ({ ...issue, message: issue.message.replace(/[。.]$/, "") }));
  }, [pageDraft.draft, tagsDirty, isNew, identities, identityByValue, knownNamedIdentityIds, locale]);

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
              {showMarketUpdateBtn && (
                <Button
                  size="small"
                  variant={marketUpdateVersion ? "default" : "quiet"}
                  busy={checkingMarketUpdate}
                  data-action={marketUpdateVersion ? "open-template-market-update" : "check-template-market-update"}
                  onClick={() => {
                    if (marketUpdateVersion) {
                      onOpenMarketUpdate?.(template);
                    } else {
                      onCheckMarketUpdate?.(template);
                    }
                  }}
                >
                  <Icon name={marketUpdateVersion ? "globe" : "refresh"} />
                  <span>
                    {marketUpdateVersion
                      ? t("written.templates.updateToVersion", "更新至 {version}", { version: marketUpdateVersion })
                      : t("written.templates.checkMarketUpdate", "检查更新")}
                  </span>
                </Button>
              )}
              {onInstantiate && (
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => {
                    if (anyDirty) {
                      setDirtyInstantiateOpen(true);
                      return;
                    }
                    onInstantiate(template);
                  }}
                >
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
          onSave={async () => {
            await handleSaveAll();
          }}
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
          onSave={async () => {
            await handleSaveAll();
          }}
          onReset={handleResetAll}
        />
      )}
      {!isNew && template && onInstantiate && (
        <DirtyNavigationDialog
          open={dirtyInstantiateOpen}
          title={t("written.templates.dirtyInstantiate.title", "尚未保存模板配置")}
          text={t(
            "written.templates.dirtyInstantiate.text",
            "当前模板有尚未保存的修改。是否先保存再以此模板新建项目组？",
          )}
          saveAndGoLabel={t("written.templates.dirtyInstantiate.saveAndGo", "保存并新建项目组")}
          saving={dirtyInstantiateSaving}
          onCancel={() => setDirtyInstantiateOpen(false)}
          onLeaveWithoutSaving={() => {
            setDirtyInstantiateOpen(false);
            onInstantiate(template);
          }}
          onSaveAndGo={async () => {
            if (dirtyInstantiateSaving) return;
            setDirtyInstantiateSaving(true);
            try {
              const savedTemplate = await handleSaveAll();
              setDirtyInstantiateOpen(false);
              if (savedTemplate) {
                onInstantiate(savedTemplate);
              }
            } finally {
              setDirtyInstantiateSaving(false);
            }
          }}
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
