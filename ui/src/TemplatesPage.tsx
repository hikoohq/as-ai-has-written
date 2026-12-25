import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isEvaluationFeatureEnabled, MARKET_CATALOG_REFRESHED_EVENT } from "@hikoo-core/ai-law-contracts";
import {
  ActionableErrorNotice,
  AvatarBadge,
  MarketPanel,
  buildOriginFilterField,
  Button,
  ConfirmDialog,
  DualTagStrip,
  EmptyState,
  EMPTY_FILTER_STATE,
  Field,
  FilterBar,
  LightDialog,
  ListDetailLayout,
  Notice,
  openMarketPublishOverlay,
  originBadgeLabel,
  PaperDraftCard,
  Select,
  SubPageShell,
  useCardDensity,
  usePaperToast,
  usePersistedSubView,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useViewportTier,
  WorkbenchList,
  formatVortexError,
  type FilterField,
  type FilterSortOption,
  type FilterState,
  type ListDetailMode,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import { defaultGroupFirstTask } from "./composer-drafts.js";
import { formatCreateGroupFeedback } from "./chat-ux-helpers.js";
import { GroupFormDrawer } from "./GroupFormDrawer.js";
import { extractPortableSeed } from "./GroupSourceBar.js";
import { scrollCardKeyIntoView } from "./identity-jump.js";
import { resolveTemplatesTabNav } from "./identity-options.js";
import { t } from "./i18n.js";
import { resolveBrowseTemplatesTarget } from "./onboarding-nav.js";
import { inspectTemplatePendingSetup } from "./pending-setup.js";
import {
  buildMarketTemplateUpdateNavPayload,
  formatTemplateCardOverview,
  formatTemplateVersionTag,
  indexAdoptedGroupTemplateCopies,
  mergeSavedTemplateItem,
  summarizeTemplateCardModels,
  type AdoptedGroupTemplateCopy,
  type MarketAdoptedListResponse,
  type SavedTemplateRpcResult,
} from "./template-draft-helpers.js";
import { TemplateEditorPane, type TemplateDraftPreview, type TemplateSavePayload } from "./TemplateEditorPane.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import {
  clearStaleSubViewHash,
  formatDocTime,
  Icon,
  memberDisplayName,
  type CatalogResponse,
  type GroupTemplateItem,
  type MainSectionNavPayload,
  type OnboardingBrowseTemplatesRequest,
  type TemplateHandoffRequest,
  type TemplateListResponse,
} from "./types.js";

function isReducedMotionActive(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.getAttribute("data-sp-reduced-motion") === "true") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export interface TemplatesPageProps {
  catalog: CatalogResponse;
  /** False while the catalog snapshot is still loading its first response. */
  loaded?: boolean;
  guideTrigger?: ReactNode;
  initialTab?: string | null;
  initialTabSeq?: number;
  handoffRequest?: TemplateHandoffRequest | null;
  onHandoffHandled?: (seq: number) => void;
  onboardingBrowseRequest?: OnboardingBrowseTemplatesRequest | null;
  onOnboardingBrowseHandled?: (seq: number) => void;
  sectionEpoch: number;
  active: boolean;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onRefreshCatalog: (options?: { throwOnError?: boolean }) => Promise<void>;
  onStatus: (text: string, error?: boolean) => void;
}

export function TemplatesPage({
  catalog,
  loaded = true,
  guideTrigger,
  initialTab,
  initialTabSeq = 0,
  handoffRequest,
  onHandoffHandled,
  onboardingBrowseRequest = null,
  onOnboardingBrowseHandled,
  sectionEpoch,
  active,
  onNavigateSection,
  onRefreshCatalog,
  onStatus,
}: TemplatesPageProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const tier = useViewportTier();
  const toast = usePaperToast();

  const [activeView, setActiveView] = usePersistedSubView<"mine" | "market">(
    "hikoo.subview.written-templates.view",
    ["mine", "market"],
    "mine",
  );
  const handledOnboardingBrowseSeqRef = useRef(0);
  const lastTabSeqRef = useRef(0);
  const { openScanHarness } = useWrittenIdentityContext();
  const [templates, setTemplates] = useState<GroupTemplateItem[]>([]);
  const [issues, setIssues] = useState<{ id?: string; file: string; message: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [createExiting, setCreateExiting] = useState(false);
  const [createDraftPreview, setCreateDraftPreview] = useState<TemplateDraftPreview>({
    name: "新建项目组模板",
    memberCount: 1,
  });
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [discardConfirm, setDiscardConfirm] = useState<{
    title: string;
    text: string;
    confirmLabel: string;
    action: () => void;
  } | null>(null);
  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE, sort: "updated" }));

  const [instantiateTarget, setInstantiateTarget] = useState<GroupTemplateItem | null>(null);
  const pendingFirstTaskRef = useRef<string | undefined>(undefined);
  const handledHandoffSeqRef = useRef(0);
  const fetchedHandoffSeqRef = useRef(0);
  const templatesRootRef = useRef<HTMLDivElement | null>(null);
  const [scrollToTemplateRequest, setScrollToTemplateRequest] = useState<{ id: string; seq: number } | null>(null);
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractWsId, setExtractWsId] = useState("");
  const [extractName, setExtractName] = useState("");
  const [extractDesc, setExtractDesc] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [extractSubmitAttempted, setExtractSubmitAttempted] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<GroupTemplateItem | null>(null);
  const [deletingTemplate, setDeletingTemplate] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [adoptedByLocalId, setAdoptedByLocalId] = useState<ReadonlyMap<string, AdoptedGroupTemplateCopy>>(
    () => new Map(),
  );
  const [checkingUpdateTemplateId, setCheckingUpdateTemplateId] = useState<string | null>(null);
  const checkingUpdateTemplateIdRef = useRef<string | null>(null);
  const adoptedReqSeqRef = useRef(0);
  const manualCheckSeqRef = useRef(0);
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const editorDirtyRef = useRef(false);
  const handleEditorDirtyChange = useCallback((dirty: boolean) => {
    editorDirtyRef.current = dirty;
    setEditorDirty(dirty);
  }, []);
  const createSubmittingRef = useRef(createSubmitting);
  createSubmittingRef.current = createSubmitting;
  const creatingNewRef = useRef(creatingNew);
  creatingNewRef.current = creatingNew;
  const createSeqRef = useRef(0);
  const exitTimerRef = useRef<number | null>(null);
  const justCreatedTimerRef = useRef<number | null>(null);

  const loadSeqRef = useRef(0);
  const templatesLoadedRef = useRef(false);
  const templatesDirtyRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(view);

  const loadTemplates = useCallback(async (options?: string[] | { expectedIds?: string[]; throwOnError?: boolean }) => {
    const expectedIds = Array.isArray(options) ? options : options?.expectedIds;
    const throwOnError = Boolean(expectedIds) || (!Array.isArray(options) && Boolean(options?.throwOnError));
    if (!bridge) {
      if (throwOnError) throw new Error("未连接到宿主。");
      return;
    }
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await bridge.invoke<TemplateListResponse>("templates.list", {});
      const list = res.templates ?? [];
      const missing = expectedIds?.find(id => !list.some(row => row.id === id));
      if (missing) throw new Error("本机项目组模板列表中未找到 " + missing);
      if (seq !== loadSeqRef.current) return;
      setTemplates(list);
      setIssues(res.issues ?? []);
      setLoadError(null);
      templatesLoadedRef.current = true;
      setSelectedId((prev) => (prev && list.some((t) => t.id === prev) ? prev : (list[0]?.id ?? null)));
      templatesDirtyRef.current = false;
    } catch (err) {
      if (throwOnError) throw err;
      if (seq !== loadSeqRef.current) return;
      templatesDirtyRef.current = true;
      if (!templatesLoadedRef.current) {
        setLoadError(err);
      } else {
        toast.push({ tone: "error", text: formatVortexError(err) });
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [bridge, toast]);

  const loadAdoptedCopies = useCallback(
    async (refresh = false): Promise<MarketAdoptedListResponse | null> => {
      if (!bridge) return null;
      const reqSeq = ++adoptedReqSeqRef.current;
      try {
        const res = await bridge.invoke<MarketAdoptedListResponse>("market.adopted.list", { refresh });
        if (reqSeq !== adoptedReqSeqRef.current) return null;
        setAdoptedByLocalId(indexAdoptedGroupTemplateCopies(res));
        return res ?? { copies: [] };
      } catch {
        return null;
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (active) void loadTemplates();
  }, [active, loadTemplates]);

  useEffect(() => {
    if (active && activeView === "mine") {
      void loadAdoptedCopies(false);
    }
  }, [active, activeView, loadAdoptedCopies]);

  useUiEvent("throne.reconnected", () => {
    templatesDirtyRef.current = true;
    if (activeRef.current) {
      void loadTemplates();
      if (activeViewRef.current === "mine") void loadAdoptedCopies(false);
    }
  });

  useUiEvent(MARKET_CATALOG_REFRESHED_EVENT, () => {
    if (checkingUpdateTemplateIdRef.current !== null) return;
    if (activeRef.current && activeViewRef.current === "mine") {
      void loadAdoptedCopies(false);
    }
  });

  useUiEvent("opendata.changed", () => {
    if (checkingUpdateTemplateIdRef.current !== null) return;
    if (activeRef.current && activeViewRef.current === "mine") {
      void loadAdoptedCopies(false);
    }
  });

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
      createSeqRef.current += 1;
      setCreatingNew(false);
      setCreateExiting(false);
      editorDirtyRef.current = false;
      setEditorDirty(false);
    }
    setDiscardConfirm(null);
    setDeleteTarget(null);
    setInstantiateTarget(null);
    setExtractOpen(false);
  }, [sectionEpoch]);

  useEffect(
    () => () => {
      createSeqRef.current += 1;
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
      if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
    },
    [],
  );

  const closeCreatePane = useCallback((after?: () => void) => {
    createSeqRef.current += 1;
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    const finish = () => {
      setCreatingNew(false);
      setCreateExiting(false);
      editorDirtyRef.current = false;
      setEditorDirty(false);
      after?.();
    };
    if (isReducedMotionActive()) {
      finish();
      return;
    }
    setCreateExiting(true);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      finish();
    }, 150);
  }, []);

  const guardUnsavedThen = useCallback(
    (action: () => void) => {
      if (creatingNew && editorDirtyRef.current) {
        setDiscardConfirm({
          title: "放弃新建模板草稿？",
          text: "当前新建模板中已有未保存内容，离开将放弃草稿，确定继续吗？",
          confirmLabel: "放弃并离开",
          action,
        });
        return;
      }
      if (!creatingNew && editorDirtyRef.current) {
        setDiscardConfirm({
          title: "放弃未保存修改？",
          text: "当前模板存在未保存改动，切换将放弃草稿，确定继续吗？",
          confirmLabel: "放弃并切换",
          action,
        });
        return;
      }
      action();
    },
    [creatingNew],
  );

  const openCreatePane = useCallback(() => {
    if (creatingNew && !createExiting) {
      if (mode === "list") setMode("split");
      setMobileView("detail");
      return;
    }
    guardUnsavedThen(() => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      createSeqRef.current += 1;
      setJustCreatedId(null);
      setCreateExiting(false);
      setCreatingNew(true);
      if (mode === "list") setMode("split");
      setMobileView("detail");
    });
  }, [creatingNew, createExiting, mode, guardUnsavedThen]);

  const requestCancelCreate = useCallback(() => {
    if (!creatingNew || createExiting || createSubmittingRef.current) return;
    guardUnsavedThen(() => {
      closeCreatePane(() => {
        if (tier === "mobile") setMobileView("list");
      });
    });
  }, [creatingNew, createExiting, guardUnsavedThen, closeCreatePane, tier]);

  const sortOptions = useMemo<FilterSortOption[]>(
    () => [
      { value: "updated", label: t("written.sort.updated", "最近更新") },
      { value: "name", label: t("written.sort.name", "按名称") },
      { value: "members", label: t("written.sort.members", "按成员数") },
    ],
    [locale],
  );

  const { filterFields, userTagSuggestions } = useMemo(() => {
    const tagSet = new Set<string>();
    let localOriginCount = 0;
    let marketOriginCount = 0;
    for (const tpl of templates) {
      for (const t of tpl.userTags ?? []) if (t.trim()) tagSet.add(t.trim());
      if (tpl.market || tpl.source === "market") marketOriginCount += 1;
      else localOriginCount += 1;
    }
    const tags = [...tagSet].sort((a, b) => a.localeCompare(b, "zh-CN"));
    const fields: FilterField[] = [];
    const originField = buildOriginFilterField(localOriginCount, marketOriginCount, { quick: true });
    if (originField) fields.push(originField);
    if (tags.length > 0) {
      fields.push({
        id: "userTag",
        label: t("written.filter.userTags", "我的标签"),
        options: tags.map((value) => ({ value, label: value })),
      });
    }
    return { filterFields: fields, userTagSuggestions: tags };
  }, [locale, templates]);

  const filteredTemplates = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const originFilter = filter.values.origin ?? [];
    const tagFilter = filter.values.userTag ?? [];
    const list = templates.filter((tpl) => {
      if (originFilter.length > 0) {
        const isMarket = Boolean(tpl.market || tpl.source === "market");
        if (!originFilter.includes(isMarket ? "market" : "local")) return false;
      }
      if (tagFilter.length > 0 && !tagFilter.some((t) => (tpl.userTags ?? []).includes(t))) return false;
      if (!q) return true;
      return [
        tpl.name,
        tpl.id,
        tpl.description ?? "",
        ...(tpl.marketCategories ?? []),
        ...(tpl.userTags ?? []),
        ...summarizeTemplateCardModels(tpl.members, catalog.identities, 6),
        ...tpl.members.map((m) => `${memberDisplayName(m, catalog.identities)} ${m.overrideName ?? ""} ${m.name} ${m.role}`),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    return [...list].sort((a, b) => {
      if (filter.sort === "name") return a.name.localeCompare(b.name);
      if (filter.sort === "members") return b.members.length - a.members.length || a.name.localeCompare(b.name);
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }, [templates, filter, catalog.identities]);

  const selectedTemplate = useMemo(() => {
    if (creatingNew) return null;
    if (selectedId) {
      const hit = filteredTemplates.find((t) => t.id === selectedId);
      if (hit) return hit;
      if (editorDirty) {
        const dirtyHit = templates.find((t) => t.id === selectedId);
        if (dirtyHit) return dirtyHit;
      }
    }
    return filteredTemplates[0] ?? null;
  }, [creatingNew, selectedId, filteredTemplates, editorDirty, templates]);
  const selectedTemplateIdRef = useRef<string | null>(selectedTemplate?.id ?? null);
  selectedTemplateIdRef.current = selectedTemplate?.id ?? null;

  const handleCheckMarketUpdate = useCallback(
    async (tpl: GroupTemplateItem) => {
      if (!bridge) {
        toast.push({
          tone: "warn",
          text: t("written.templates.marketCheckFailed", "市场服务暂不可用，无法检查模板更新。"),
        });
        return;
      }
      const templateId = tpl.id;
      const reqSeq = ++adoptedReqSeqRef.current;
      const checkSeq = ++manualCheckSeqRef.current;
      checkingUpdateTemplateIdRef.current = templateId;
      setCheckingUpdateTemplateId(templateId);
      try {
        const res = await bridge.invoke<MarketAdoptedListResponse>("market.adopted.list", { refresh: true });
        const indexed = indexAdoptedGroupTemplateCopies(res);
        if (reqSeq === adoptedReqSeqRef.current) {
          setAdoptedByLocalId(indexed);
        }

        const stillViewingSame =
          checkSeq === manualCheckSeqRef.current &&
          activeRef.current &&
          activeViewRef.current === "mine" &&
          !creatingNewRef.current &&
          selectedTemplateIdRef.current === templateId;
        if (!stillViewingSame) return;

        if (res?.catalogUnavailable) {
          toast.push({
            tone: "warn",
            text: t("written.templates.marketCatalogUnavailable", "市场目录暂不可达，请检查网络或稍后再试。"),
          });
          return;
        }
        const matched = indexed.get(templateId);
        if (matched?.update?.version) {
          const nextVer = formatTemplateVersionTag(matched.update.version);
          toast.push({
            tone: "ok",
            text: t(
              "written.templates.updateFoundToast",
              "发现新版本 {version}，点击「更新至 {version}」前往市场升级。",
              { version: nextVer },
            ),
          });
          return;
        }
        if (matched) {
          const baseVer = formatTemplateVersionTag(matched.base?.version);
          toast.push({
            tone: "info",
            text: baseVer
              ? t("written.templates.upToDateToast", "已是最新版本 {version}", { version: baseVer })
              : t("written.templates.upToDateToastNoVer", "已是最新版本"),
          });
          return;
        }
        toast.push({
          tone: "info",
          text: t(
            "written.templates.marketCopyMissing",
            "未在市场已安装清单中找到该模板副本，请前往市场查看。",
          ),
        });
      } catch {
        const stillViewingSame =
          checkSeq === manualCheckSeqRef.current &&
          activeRef.current &&
          activeViewRef.current === "mine" &&
          !creatingNewRef.current &&
          selectedTemplateIdRef.current === templateId;
        if (stillViewingSame) {
          toast.push({
            tone: "warn",
            text: t("written.templates.marketCheckFailed", "市场服务暂不可用，无法检查模板更新。"),
          });
        }
      } finally {
        if (checkSeq === manualCheckSeqRef.current) {
          checkingUpdateTemplateIdRef.current = null;
          setCheckingUpdateTemplateId((prev) => (prev === templateId ? null : prev));
        }
      }
    },
    [bridge, toast],
  );

  const handleOpenMarketUpdate = useCallback(
    (tpl: GroupTemplateItem) => {
      if (!bridge) {
        toast.push({
          tone: "warn",
          text: t("written.templates.marketOpenUpdateFailed", "官方市场插件未启用，无法打开市场更新页。"),
        });
        return;
      }
      void bridge
        .invoke("shell.navigate", buildMarketTemplateUpdateNavPayload(tpl.id))
        .catch(() => {
          toast.push({
            tone: "warn",
            text: t("written.templates.marketOpenUpdateFailed", "官方市场插件未启用，无法打开市场更新页。"),
          });
        });
    },
    [bridge, toast],
  );

  const handleSaveTemplate = async (payload: TemplateSavePayload): Promise<GroupTemplateItem | void> => {
    if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
    const isCreate = !payload.id;
    const seq = createSeqRef.current;
    if (isCreate) setCreateSubmitting(true);
    try {
      const saved = await bridge.invoke<SavedTemplateRpcResult>("templates.save", { ...payload });
      const savedItem = mergeSavedTemplateItem(
        templates.find((item) => item.id === saved.id),
        payload,
        saved,
      );
      setTemplates((prev) => {
        const existing = prev.find((item) => item.id === saved.id);
        const nextItem = mergeSavedTemplateItem(existing, payload, saved);
        return existing ? prev.map((item) => (item.id === saved.id ? nextItem : item)) : [nextItem, ...prev];
      });
      await loadTemplates();
      if (isCreate) {
        if (createSeqRef.current !== seq || !creatingNewRef.current) {
          onStatus(`模板「${payload.group.name}」已创建。`);
          return savedItem;
        }
        if (filter.query.trim() || Object.keys(filter.values).length > 0) {
          setFilter((prev) => ({ query: "", values: {}, sort: prev.sort }));
        }
        editorDirtyRef.current = false;
        setEditorDirty(false);
        setCreateExiting(false);
        setCreatingNew(false);
        setSelectedId(saved.id);
        setJustCreatedId(saved.id);
        if (justCreatedTimerRef.current !== null) window.clearTimeout(justCreatedTimerRef.current);
        justCreatedTimerRef.current = window.setTimeout(() => {
          justCreatedTimerRef.current = null;
          setJustCreatedId(null);
        }, 550);
        if (mode === "list") setMode("split");
        setMobileView("detail");
        onStatus(
          t("written.templates.createdStatus", "模板「{name}」已创建。", { name: payload.group.name }),
        );
        toast.push({
          tone: "ok",
          title: t("written.templates.createdTitle", "模板已创建"),
          text: t("written.templates.createdText", "「{name}」已落盘，可随时一键实例化项目组", {
            name: payload.group.name,
          }),
        });
        return savedItem;
      }
      setSelectedId(saved.id);
      onStatus(t("written.templates.savedStatus", "模板「{name}」已保存。", { name: payload.group.name }));
      return savedItem;
    } finally {
      if (isCreate) setCreateSubmitting(false);
    }
  };

  const handleCloneTemplate = async (tpl: GroupTemplateItem) => {
    if (!bridge) return;
    if ((tpl.userTags?.length ?? 0) > 32) {
      if (!creatingNew && !editorDirtyRef.current) {
        setSelectedId(tpl.id);
        if (mode === "list") setMode("split");
        setMobileView("detail");
      }
      const msg = `模板「${tpl.name}」含 ${tpl.userTags!.length} 项标签，超过副本上限 32 项，请先在「我的标签」删减至 32 项以内后再克隆。`;
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
      return;
    }
    try {
      const saved = await bridge.invoke<{ id: string }>("templates.save", {
        ...(tpl.description ? { description: tpl.description } : {}),
        ...(tpl.userTags?.length ? { userTags: tpl.userTags } : {}),
        group: { ...extractPortableSeed(tpl), specVersion: "1", name: `${tpl.name}（副本）` },
      });
      await loadTemplates();
      setCreatingNew(false);
      setSelectedId(saved.id);
      const okMsg = `已克隆模板「${tpl.name}（副本）」。`;
      onStatus(okMsg);
      toast.push({ tone: "ok", text: okMsg, sound: "stamp" });
    } catch (err) {
      const msg = formatVortexError(err, {
        TEMPLATE_ID_EXISTS: (e) => {
          const dupId = typeof e.details?.id === "string" && e.details.id.trim() ? e.details.id.trim() : "";
          return dupId
            ? `模板没能保存，ID「${dupId}」已经被使用了。请换一个新 ID，或回到模板列表直接编辑原模板。`
            : "模板没能保存，该 ID 已经被使用了。请换一个新 ID，或回到模板列表直接编辑原模板。";
        },
      });
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    }
  };

  const handleDeleteTemplate = async (tpl: GroupTemplateItem) => {
    if (!bridge || deletingTemplate) return;
    setDeletingTemplate(true);
    try {
      await bridge.invoke("templates.delete", { id: tpl.id });
      setDeleteTarget(null);
      await loadTemplates();
      const okMsg = `已删除模板「${tpl.name}」（不影响已有项目组）。`;
      onStatus(okMsg);
      toast.push({ tone: "ok", text: okMsg, sound: "thud" });
    } catch (err) {
      const msg = formatVortexError(err, {
        TEMPLATE_ID_EXISTS: (e) => {
          const dupId = typeof e.details?.id === "string" && e.details.id.trim() ? e.details.id.trim() : "";
          return dupId
            ? `模板没能保存，ID「${dupId}」已经被使用了。请换一个新 ID，或回到模板列表直接编辑原模板。`
            : "模板没能保存，该 ID 已经被使用了。请换一个新 ID，或回到模板列表直接编辑原模板。";
        },
      });
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setDeletingTemplate(false);
    }
  };

  const handleExtractSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bridge || extracting) return;
    setExtractSubmitAttempted(true);
    if (!extractWsId) {
      toast.push({ tone: "error", text: "请先选择要提取的运行中项目组。" });
      return;
    }
    if (!extractName.trim()) {
      toast.push({ tone: "error", text: "请填写模板名称。" });
      document.getElementById("tpl-extract-name")?.focus();
      return;
    }
    setExtracting(true);
    try {
      const res = await bridge.invoke<{ id: string; template?: { name?: string } }>("templates.extract", {
        workspaceId: extractWsId,
        ...(extractName.trim() ? { name: extractName.trim() } : {}),
        ...(extractDesc.trim() ? { description: extractDesc.trim() } : {}),
      });
      await loadTemplates();
      setCreatingNew(false);
      setSelectedId(res.id);
      setExtractOpen(false);
      setMode("split");
      setMobileView("detail");
      const okMsg = `已从项目组提取模板「${res.template?.name ?? res.id}」。`;
      toast.push({ tone: "ok", text: okMsg, sound: "stamp" });
      onStatus(okMsg);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setExtracting(false);
    }
  };

  const handleInstantiateCreate = async (payload: Record<string, unknown>): Promise<string> => {
    if (!bridge) throw new Error("暂时连不上 Hikoo 后台服务，请稍候或重启 Hikoo 后再试。");
    const createPayload = instantiateTarget?.orgChart
      ? { ...payload, orgChart: instantiateTarget.orgChart }
      : payload;
    const created = await bridge.invoke<import("./types.js").CreateGroupResponse>("groups.create", createPayload);
    await onRefreshCatalog();
    const feedback = formatCreateGroupFeedback(created);
    const firstTask = pendingFirstTaskRef.current;
    pendingFirstTaskRef.current = undefined;
    if (feedback.hasPartialIssue) {
      onStatus(feedback.text, true);
      toast.push({
        tone: "warn",
        title: feedback.title,
        text: feedback.text,
        durationMs: 9000,
      });
    } else {
      onStatus(
        created.startDeferred
          ? feedback.text
          : firstTask
            ? "已按模板创建项目组并填入首条任务，按回车即可发送。"
            : "已按模板实例化新建项目组（与原模板双向独立）。",
      );
    }
    onNavigateSection({
      pageId: "written-chat",
      section: "chat",
      workspaceId: created.workspaceId,
      ...(firstTask ? { firstTask } : {}),
    });
    return created.workspaceId;
  };

  const renderCard = (tpl: GroupTemplateItem): WorkbenchCardProps => {
    const en = locale.startsWith("en");
    const isMarket = Boolean(tpl.market || tpl.source === "market");
    const hasUserTags = (tpl.userTags?.length ?? 0) > 0;
    const leadMember = tpl.members.find((m) => m.id === tpl.leadMemberId);
    const leadLabel = leadMember ? memberDisplayName(leadMember, catalog.identities) || tpl.leadMemberId : tpl.leadMemberId;
    const pendingSetup = inspectTemplatePendingSetup(tpl.members, catalog.identities);
    const overview = formatTemplateCardOverview({
      description: tpl.description,
      members: tpl.members,
      identities: catalog.identities,
      pendingSetup,
      en,
    });
    const roleTags = tpl.members
      .map((m) => m.role?.trim())
      .filter((role): role is string => Boolean(role))
      .slice(0, 4);
    return {
      title: tpl.name,
      leading: <AvatarBadge src={tpl.avatar} name={tpl.name} tone="ink" />,
      meta: t("written.templates.cardMeta", "{n} 个岗位 · 负责人 {lead}", { n: tpl.members.length, lead: leadLabel }),
      badge: originBadgeLabel({ fromMarket: isMarket }),
      status: pendingSetup.hasPending
        ? pendingSetup.hasBlocked
          ? {
              tone: "waiting",
              label: t("written.templates.statusPending", "待配置 · {n} 席", { n: pendingSetup.pendingCount }),
            }
          : {
              tone: "info",
              label: t("written.templates.statusFallbackReady", "替补就绪 · {n} 席", {
                n: pendingSetup.fallbackReadyCount,
              }),
            }
        : undefined,
      summary: overview.summary,
      composition: overview.modelText ? (
        overview.overflowCount ? (
          <p
            className="market-card-composition written-tpl-composition--with-overflow"
            title={overview.compositionText}
          >
            <span className="written-tpl-composition-text">{overview.modelText}</span>
            <span className="written-tpl-composition-overflow">{overview.overflowCount}</span>
          </p>
        ) : (
          <p className="market-card-composition" title={overview.compositionText}>
            {overview.modelText}
          </p>
        )
      ) : undefined,
      tags: hasUserTags ? undefined : roleTags,
      footer: hasUserTags ? (
        <DualTagStrip userTags={tpl.userTags} max={5} />
      ) : undefined,
      metrics: [
        { label: t("written.templates.metricRoles", "岗位"), value: String(tpl.members.length) },
        { label: t("written.templates.metricTools", "共享工具"), value: String(tpl.sharedTools?.length ?? 0) },
      ],
      updated: formatDocTime(tpl.updatedAt),
    };
  };

  const mobileBack = tier === "mobile" ? () => setMobileView("list") : undefined;

  const myTemplatesContent = (
    <div ref={templatesRootRef} className="sp-instrument written-instrument" id="written-templates">
      <ListDetailLayout
        workbench
        persistKey="hikoo.split.templates"
        listTitle={t("written.templates.shortListTitle", "模板")}
        listCount={templates.length}
        listLoading={!loaded || (loading && templates.length === 0)}
        detailLoading={(!loaded || loading) && !creatingNew && !selectedTemplate}
        splitShare={tier === "tablet" ? 42 : 30}
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
        detailSwapKey={creatingNew ? "new" : (selectedTemplate?.id ?? "empty")}
        listActions={
          <>
            {guideTrigger}
            <Button
              size="small"
              data-action="open-templates-market"
              onClick={() => switchTemplatesTab("market")}
            >
              <Icon name="globe" />
              <span>{t("written.market.installFromMarket", "从市场安装")}</span>
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={catalog.groups.length === 0}
              title={
                catalog.groups.length === 0
                  ? t("written.templates.extractDisabledTip", "暂无可用项目组，请先创建项目组后再提取为模板")
                  : undefined
              }
              onClick={() => {
                const first = catalog.groups[0];
                setExtractWsId(first?.workspaceId ?? "");
                setExtractName(first?.name ?? "");
                setExtractDesc("");
                setExtractSubmitAttempted(false);
                setExtractOpen(true);
              }}
            >
              <span>{t("written.templates.extract", "从组提取")}</span>
            </Button>
            <Button
              size="small"
              variant={templates.length === 0 ? "quiet" : "primary"}
              onClick={openCreatePane}
            >
              <Icon name="plus" />
              <span>{t("written.templates.new", "新建模板")}</span>
            </Button>
          </>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={filterFields}
            sorts={sortOptions}
            searchPlaceholder={t("written.templates.search", "搜索模板…")}
            resultCount={filteredTemplates.length}
            density={density}
            onDensityChange={setDensity}
          />
        }
        list={
          <>
            {issues.length > 0 && (
              <Notice tone="warn" text={`跳过 ${issues.length} 个格式异常模板文件（${issues[0]?.file}）。`} />
            )}
            <WorkbenchList
              items={filteredTemplates}
              getKey={(tpl) => tpl.id}
              card={renderCard}
              selectedKey={creatingNew ? null : (selectedTemplate?.id ?? null)}
              density={density}
              justCreatedKey={justCreatedId}
              draft={
                creatingNew ? (
                  <PaperDraftCard
                    title={createDraftPreview.name}
                    leading={
                      <AvatarBadge
                        src={createDraftPreview.avatar}
                        name={createDraftPreview.name || t("written.templates.createTitle", "新建项目组模板")}
                        tone="ink"
                      />
                    }
                    meta={`新建模板 · ${createDraftPreview.memberCount} 个岗位`}
                    exiting={createExiting}
                  />
                ) : undefined
              }
              onOpen={(tpl) => {
                if (creatingNew) {
                  if (createSubmittingRef.current) return;
                  guardUnsavedThen(() => {
                    closeCreatePane(() => {
                      setJustCreatedId(null);
                      setSelectedId(tpl.id);
                      if (mode === "list") setMode("split");
                      setMobileView("detail");
                    });
                  });
                  return;
                }
                if (tpl.id === selectedTemplate?.id) {
                  if (mode === "list") setMode("split");
                  setMobileView("detail");
                  return;
                }
                guardUnsavedThen(() => {
                  setJustCreatedId(null);
                  setSelectedId(tpl.id);
                  if (mode === "list") setMode("split");
                  setMobileView("detail");
                });
              }}
              empty={
                creatingNew ? (
                  <span hidden />
                ) : loadError != null && templates.length === 0 ? (
                  <ActionableErrorNotice
                    error={loadError}
                    overrides={WRITTEN_ERROR_OVERRIDES}
                    onRetry={() => void loadTemplates()}
                  />
                ) : (
                  <EmptyState
                    inline
                    title={
                      loading
                        ? t("written.templates.list.loadingTitle", "正在加载模板…")
                        : templates.length
                          ? t("written.templates.list.noMatchTitle", "没有匹配的模板")
                          : t("written.templates.list.emptyTitle", "还没有项目组模板")
                    }
                    text={
                      templates.length
                        ? t("written.templates.list.noMatchText", "调整关键词试试。")
                        : catalog.groups.length > 0
                          ? t(
                              "written.templates.list.emptyText",
                              "点上方「新建模板」手写蓝图、点「从组提取」沉淀现有项目组，或在右侧直接从市场安装。",
                            )
                          : t(
                              "written.templates.list.emptyNoGroupsText",
                              "点上方「新建模板」手写蓝图，或在右侧直接从市场安装现成模板。",
                            )
                    }
                  />
                )
              }
            />
          </>
        }
        detail={
          creatingNew || selectedTemplate ? (
            <TemplateEditorPane
              key={creatingNew ? "__new__" : `${selectedTemplate!.id}:${selectedTemplate!.market?.lastMergedAt ?? ""}`}
              template={selectedTemplate}
              isNew={creatingNew}
              active={active && activeView === "mine"}
              exiting={createExiting}
              justCreated={!creatingNew && selectedTemplate?.id === justCreatedId}
              identities={catalog.identities}
              toolsCatalog={catalog.tools}
              catalogLoading={!loaded}
              adapterCapabilities={catalog.adapterCapabilities}
              defaultRules={catalog.defaultRules}
              userTagSuggestions={userTagSuggestions}
              onBack={creatingNew ? (tier === "mobile" ? requestCancelCreate : undefined) : mobileBack}
              onSave={handleSaveTemplate}
              onOpenEvaluate={
                isEvaluationFeatureEnabled()
                  ? (tpl) => {
                      if (!isEvaluationFeatureEnabled() || !bridge) return;
                      void bridge
                        .invoke("shell.overlay.setEvaluation", {
                          open: true,
                          request: {
                            action: "group_template",
                            itemId: tpl.id,
                            returnPageId: "written-templates",
                          },
                        })
                        .catch(() => undefined);
                    }
                  : undefined
              }
              onOpenPublish={(tpl) => {
                void openMarketPublishOverlay(bridge, {
                  mode: "group_template",
                  localId: tpl.id,
                  allowedTypes: ["group_template"],
                  returnPageId: "written-templates",
                  onFallback: () => {
                    const msg = t("written.market.publishOverlayUnavailable", "官方市场插件未启用，无法打开发布窗口。");
                    onStatus(msg, true);
                    toast.push({ tone: "warn", text: msg });
                  },
                });
              }}
              onClone={(tpl) => guardUnsavedThen(() => void handleCloneTemplate(tpl))}
              onRequestDelete={(tpl) => setDeleteTarget(tpl)}
              onDirtyChange={handleEditorDirtyChange}
              onPreviewChange={setCreateDraftPreview}
              onInstantiate={(tpl) => setInstantiateTarget(tpl)}
              onReloadTemplates={async () => {
                await Promise.all([loadTemplates(), onRefreshCatalog(), loadAdoptedCopies(false)]);
              }}
              onCancelNew={requestCancelCreate}
              marketAdoptedCopy={selectedTemplate ? (adoptedByLocalId.get(selectedTemplate.id) ?? null) : null}
              checkingMarketUpdate={Boolean(selectedTemplate && checkingUpdateTemplateId === selectedTemplate.id)}
              onCheckMarketUpdate={(tpl) => void handleCheckMarketUpdate(tpl)}
              onOpenMarketUpdate={handleOpenMarketUpdate}
            />
          ) : loadError != null && templates.length === 0 ? (
            <div className="written-empty-center">
              <ActionableErrorNotice
                error={loadError}
                overrides={WRITTEN_ERROR_OVERRIDES}
                onRetry={() => void loadTemplates()}
              />
            </div>
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                title={t("written.templates.empty.title", "项目组模板蓝图库")}
                text={t(
                  "written.templates.empty.text",
                  "把常用多 AI 团队分工、工具与规矩存为独立模板，也可直接去市场挑选现成团队一键套用。",
                )}
                actions={
                  <>
                    <Button variant="primary" data-action="open-templates-market" onClick={() => switchTemplatesTab("market")}>
                      <Icon name="globe" />
                      <span>{t("written.market.installFromMarket", "从市场安装")}</span>
                    </Button>
                    <Button onClick={openCreatePane}>
                      <Icon name="plus" />
                      <span>{t("written.templates.new", "新建模板")}</span>
                    </Button>
                    {catalog.identities.length === 0 && (
                      <Button onClick={() => openScanHarness(() => false)}>
                        <Icon name="search" />
                        <span>{t("written.empty.scanEngine", "扫描本机 AI 工具")}</span>
                      </Button>
                    )}
                  </>
                }
              />
            </div>
          )
        }
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("written.templates.deleteConfirmTitle", "删除模板「{name}」？", { name: deleteTarget?.name ?? "" })}
        text={t(
          "written.templates.deleteConfirmText",
          "永久删除此项目组模板，不影响已按该模板创建的项目组。",
        )}
        confirmLabel={t("written.templates.deleteConfirmBtn", "确认删除")}
        danger
        busy={deletingTemplate}
        onConfirm={() => {
          if (deleteTarget) void handleDeleteTemplate(deleteTarget);
        }}
        onCancel={() => {
          if (!deletingTemplate) setDeleteTarget(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(discardConfirm)}
        title={discardConfirm?.title}
        text={discardConfirm?.text}
        confirmLabel={discardConfirm?.confirmLabel}
        cancelLabel="继续编辑"
        danger
        onConfirm={() => {
          const next = discardConfirm?.action;
          setDiscardConfirm(null);
          next?.();
        }}
        onCancel={() => setDiscardConfirm(null)}
      />

      <GroupFormDrawer
        open={Boolean(instantiateTarget)}
        mode="create"
        editing={null}
        editingGroup={null}
        initialSeed={instantiateTarget ? extractPortableSeed(instantiateTarget) : null}
        initialSeedLabel={instantiateTarget?.name}
        groups={catalog.groups}
        workspaces={catalog.workspaces}
        identities={catalog.identities}
        toolsCatalog={catalog.tools}
        adapterCapabilities={catalog.adapterCapabilities}
        defaultRules={catalog.defaultRules}
        secretaries={catalog.secretaries ?? []}
        onClose={() => setInstantiateTarget(null)}
        onRefreshCatalog={onRefreshCatalog}
        onSubmitCreate={handleInstantiateCreate}
        onSubmitUpdate={async () => undefined}
        onStatus={onStatus}
      />

      <LightDialog
        open={extractOpen}
        size="sm"
        busy={extracting}
        onClose={() => {
          if (!extracting) setExtractOpen(false);
        }}
        eyebrow="一次性提取 · 不影响原项目组"
        title="从已有项目组提取模板"
      >
        <div className="written-drawer-form">
          <form className="sp-form" noValidate onSubmit={(e) => void handleExtractSubmit(e)}>
            <Notice
              tone="info"
              text="仅提取成员岗位、员工手册、岗位/共享工具与组规矩，不带入工作区路径或运行态会话。"
            />
            <Field
              label="来源项目组"
              required
              htmlFor="tpl-extract-ws"
              reserveMessageSlot
              error={extractSubmitAttempted && !extractWsId ? "请先选择要提取的运行中项目组。" : undefined}
            >
              <Select
                id="tpl-extract-ws"
                options={catalog.groups.map((g) => ({ value: g.workspaceId, label: `${g.name} (${g.workspaceId})` }))}
                value={extractWsId}
                onChange={(val) => {
                  setExtractWsId(val);
                  const found = catalog.groups.find((g) => g.workspaceId === val);
                  if (found) setExtractName(found.name);
                }}
              />
            </Field>
            <Field
              label="模板名称"
              required
              htmlFor="tpl-extract-name"
              reserveMessageSlot
              error={extractSubmitAttempted && !extractName.trim() ? "请填写模板名称。" : undefined}
            >
              <input
                id="tpl-extract-name"
                className="sp-input"
                aria-invalid={extractSubmitAttempted && !extractName.trim() ? "true" : undefined}
                value={extractName}
                placeholder="例如：标准研发团队"
                onChange={(e) => setExtractName(e.target.value)}
              />
            </Field>
            <Field label="模板说明（选填）" htmlFor="tpl-extract-desc">
              <input
                id="tpl-extract-desc"
                className="sp-input"
                value={extractDesc}
                placeholder="简述该蓝图的适用场景"
                onChange={(e) => setExtractDesc(e.target.value)}
              />
            </Field>
            <div className="sp-form-actions">
              <Button size="small" disabled={extracting} onClick={() => setExtractOpen(false)}>取消</Button>
              <Button size="small" variant="primary" type="submit" busy={extracting}>确认提取</Button>
            </div>
          </form>
        </div>
      </LightDialog>
    </div>
  );


  const openLocalTemplate = (templateId: string) => {
    setCreatingNew(false);
    setCreateExiting(false);
    setActiveView("mine");
    clearStaleSubViewHash("templates");
    setSelectedId(templateId);
    if (mode === "list") setMode("split");
    setMobileView("detail");
  };

  const switchTemplatesTab = useCallback(
    (nextRaw: string, onCommitted?: () => void, opts?: { fromUser?: boolean }) => {
      const nextView: "mine" | "market" = nextRaw === "market" ? "market" : "mine";
      const fromUser = opts?.fromUser !== false;
      const apply = () => {
        setActiveView(nextView);
        if (fromUser) clearStaleSubViewHash("templates");
        onCommitted?.();
      };
      if (nextView === activeView) {
        if (fromUser) clearStaleSubViewHash("templates");
        onCommitted?.();
        return;
      }
      if (activeView === "mine" && creatingNew && createSubmittingRef.current) return;
      if (activeView === "mine" && (creatingNew || editorDirtyRef.current)) {
        guardUnsavedThen(() => {
          createSeqRef.current += 1;
          setCreatingNew(false);
          setCreateExiting(false);
          editorDirtyRef.current = false;
          setEditorDirty(false);
          apply();
        });
        return;
      }
      apply();
    },
    [activeView, creatingNew, guardUnsavedThen, setActiveView],
  );

  const unifiedMarketContent = (
    <SubPageShell
      backLabel={t("written.templates.backToMinePlain", "返回我的模板")}
      onBack={() => switchTemplatesTab("mine")}
      title={t("written.templates.marketTitle", "项目组模板市场")}
    >
      <MarketPanel
        bookmark="templates"
        active={active && activeView === "market"}
        onInstalled={async ({ target }) => {
          const ids = target.targets.filter((row) => row.kind === "group-template").map((row) => row.id);
          if (!ids.length) throw new Error("安装结果缺少本机项目组模板 ID。");
          await loadTemplates(ids);
          try {
            await onRefreshCatalog({ throwOnError: true });
          } catch {
            const warnText = t(
              "written.templates.installedRefreshWarn",
              "项目组模板已安装，但全局目录刷新失败，请稍后手动刷新。",
            );
            onStatus(warnText, true);
            toast.push({ tone: "warn", text: warnText });
          }
        }}
        renderPostInstallActions={(pkg) =>
          pkg.targets
            .filter((row) => row.kind === "group-template")
            .map((row) => (
              <Button
                key={`handoff-tpl-${row.id}`}
                size="small"
                variant="primary"
                onClick={() => openLocalTemplate(row.id)}
              >
                {t("written.templates.postInstallConfigure", "前往模板页查看与配置")}
              </Button>
            ))
        }
        onViewLocal={(target) => {
          if (target.kind === "group-template") openLocalTemplate(target.id);
        }}
        onUninstallLocal={async (target) => {
          if (!bridge || target.kind !== "group-template") return;
          await bridge.invoke("market.uninstall", { type: "group_template", localId: target.id });
          setSelectedId((prev) => (prev === target.id ? null : prev));
          const settled = await Promise.allSettled([
            loadTemplates({ throwOnError: true }),
            onRefreshCatalog({ throwOnError: true }),
          ]);
          if (settled.some((entry) => entry.status === "rejected")) {
            const warnText = t(
              "written.templates.uninstalledRefreshWarn",
              "已卸载模板「{id}」，但列表刷新失败，请手动刷新。",
              { id: target.id },
            );
            onStatus(warnText, true);
            toast.push({ tone: "warn", text: warnText });
          }
        }}
      />
    </SubPageShell>
  );

  useEffect(() => {
    if (initialTabSeq <= 0 || initialTabSeq === lastTabSeqRef.current) return;
    lastTabSeqRef.current = initialTabSeq;
    const target = resolveTemplatesTabNav(initialTab);
    if (target) switchTemplatesTab(target.tab, undefined, { fromUser: false });
  }, [initialTab, initialTabSeq, switchTemplatesTab]);

  useEffect(() => {
    if (!onboardingBrowseRequest || onboardingBrowseRequest.seq <= handledOnboardingBrowseSeqRef.current) return;
    handledOnboardingBrowseSeqRef.current = onboardingBrowseRequest.seq;
    onOnboardingBrowseHandled?.(onboardingBrowseRequest.seq);
    const target = resolveBrowseTemplatesTarget(onboardingBrowseRequest.tab);
    switchTemplatesTab(target.tab, undefined, { fromUser: false });
  }, [onboardingBrowseRequest, onOnboardingBrowseHandled, switchTemplatesTab]);

  useEffect(() => {
    if (!handoffRequest || handoffRequest.seq <= handledHandoffSeqRef.current) return;
    setActiveView("mine");
    setCreatingNew(false);
    setCreateExiting(false);
    setSelectedId(handoffRequest.templateId);
    if (mode === "list") setMode("split");
    setMobileView("detail");
    const matched = templates.find((item) => item.id === handoffRequest.templateId);
    if (!matched) {
      if (!loading && fetchedHandoffSeqRef.current < handoffRequest.seq) {
        fetchedHandoffSeqRef.current = handoffRequest.seq;
        void loadTemplates();
      } else if (!loading) {
        handledHandoffSeqRef.current = handoffRequest.seq;
        onHandoffHandled?.(handoffRequest.seq);
      }
      return;
    }
    if (!filteredTemplates.some((item) => item.id === matched.id)) {
      setFilter((prev) => ({ ...EMPTY_FILTER_STATE, sort: prev.sort }));
    }
    handledHandoffSeqRef.current = handoffRequest.seq;
    onHandoffHandled?.(handoffRequest.seq);
    setScrollToTemplateRequest({ id: matched.id, seq: handoffRequest.seq });
    if (handoffRequest.instantiate) {
      pendingFirstTaskRef.current = handoffRequest.firstTask ?? defaultGroupFirstTask(matched.name);
      setInstantiateTarget(matched);
    }
  }, [handoffRequest, templates, filteredTemplates, loading, loadTemplates, mode, onHandoffHandled, setActiveView]);

  useEffect(() => {
    if (!scrollToTemplateRequest || activeView !== "mine") return;
    scrollCardKeyIntoView(templatesRootRef.current, scrollToTemplateRequest.id);
  }, [scrollToTemplateRequest, activeView, filteredTemplates]);

  return activeView === "market" ? unifiedMarketContent : myTemplatesContent;
}
