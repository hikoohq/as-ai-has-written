import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  supportsEmbeddedTerminal,
  supportsTuiLaunch,
  supportsTuiResume,
  type CoreIdentityRef,
  type TerminalSessionInfo,
} from "@hikoo-core/ai-law-contracts";
import {
  Button,
  ConfirmDialog,
  DirectoryPickerField,
  Field,
  IdentitySelect,
  LightDialog,
  Notice,
  PopoverPortal,
  dialogStack,
  focusFormField,
  formatVortexError,
  targetLabel,
  useAnchoredPopover,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type IdentityOption as PickerIdentityOption,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  EmbeddedTerminalView,
  matchTerminalHostShortcut,
  type TerminalHostShortcutAction,
} from "@hikoo-core/ai-weaver-ui/terminal";
import { t } from "./i18n.js";
import {
  DEFAULT_CLI_SPLIT_RATIO,
  MAX_CLI_GROUP_PANES,
  appendPaneToGroup,
  applyCliPaneConfigureEdit,
  applyCliPaneLaunchResult,
  buildPresetLayout,
  clampCliSplitRatio,
  cycleLayoutPaneId,
  deriveCliPaneRuntime,
  didCliPaneRuntimeConfigChange,
  isCliTerminalMissingError,
  launchCliPaneSession,
  layoutContainsPane,
  makeCliId,
  matchSessionForPane,
  normalizeCwdKey,
  presetPaneCount,
  reconcileCliPaneEdit,
  removePaneFromGroup,
  resolveCliPaneHarnessSummary,
  shortCwdLabel,
  summarizeCliGroupRuntime,
  updateLayoutSplitRatio,
  willCliPaneEditChangeRuntime,
  type CliGroupLayoutPreset,
  type CliGroupOperationCoordinator,
} from "./cli-group-layout.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  Icon,
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  focusActiveCliPaneElement,
  resolveMemberIdentity,
  type AdapterCapabilitiesMap,
  type CliGroup,
  type CliGroupCleanupWorktreeResult,
  type CliGroupCreateWorktreeResult,
  type CliGroupGitInspectResult,
  type CliGroupLayoutNode,
  type CliGroupPane,
  type CliGroupPaneKind,
  type StandardIdentityItem,
  type ToolCatalog,
  type WorkspaceItem,
} from "./types.js";

function SplitRightIcon() {
  return (
    <svg className="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="1.6" />
      <line x1="8" y1="2.5" x2="8" y2="13.5" />
    </svg>
  );
}

function SplitDownIcon() {
  return (
    <svg className="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="1.6" />
      <line x1="2" y1="8" x2="14" y2="8" />
    </svg>
  );
}

function isAbsolutePathLike(value: string): boolean {
  const s = value.trim();
  return s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s);
}

function cleanIdentityRef(ref?: CoreIdentityRef): CoreIdentityRef | undefined {
  if (!ref) return undefined;
  if (typeof ref.identity === "string" && ref.identity.trim()) {
    return { identity: ref.identity.trim() };
  }
  if (typeof ref.harness === "string" && ref.harness.trim()) {
    return { harness: ref.harness.trim() };
  }
  return undefined;
}

export function sanitizeCliGroupForSave(group: CliGroup): CliGroup {
  const panes: CliGroupPane[] = group.panes.slice(0, MAX_CLI_GROUP_PANES).map((pane) => {
    const ref = pane.kind === "tui" ? cleanIdentityRef(pane.identityRef) : undefined;
    const out: CliGroupPane = {
      id: pane.id,
      kind: pane.kind,
      cwd: pane.cwd.trim() || group.defaultCwd?.trim() || "/",
      workspaceIsolation: Boolean(pane.workspaceIsolation),
    };
    if (pane.title?.trim()) out.title = pane.title.trim();
    if (ref) out.identityRef = ref;
    if (pane.worktreePath?.trim()) out.worktreePath = pane.worktreePath.trim();
    if (pane.worktreeBranch?.trim()) out.worktreeBranch = pane.worktreeBranch.trim();
    if (pane.lastNativeSessionId?.trim()) out.lastNativeSessionId = pane.lastNativeSessionId.trim();
    if (pane.lastRecordId?.trim()) out.lastRecordId = pane.lastRecordId.trim();
    if (pane.lastTerminalId?.trim()) out.lastTerminalId = pane.lastTerminalId.trim();
    return out;
  });
  const paneIds = new Set(panes.map((p) => p.id));
  const out: CliGroup = {
    id: group.id,
    name: group.name.trim() || t("written.cli.quickGroupName", "快速终端组"),
    layout: group.layout,
    panes,
    createdAt: group.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (group.defaultCwd?.trim()) out.defaultCwd = group.defaultCwd.trim();
  if (group.workspaceId?.trim()) out.workspaceId = group.workspaceId.trim();
  if (group.activePaneId && paneIds.has(group.activePaneId)) out.activePaneId = group.activePaneId;
  else if (panes[0]) out.activePaneId = panes[0].id;
  if (group.zoomedPaneId && paneIds.has(group.zoomedPaneId)) out.zoomedPaneId = group.zoomedPaneId;
  return out;
}

function decodeIdentityOptionId(value: string): CoreIdentityRef | undefined {
  const decoded = decodeSecretaryIdentityKey(value);
  if (decoded.identity) return { identity: decoded.identity };
  if (decoded.harness) return { harness: decoded.harness };
  return undefined;
}

/**
 * UX-1: Immediately dismiss any background overlay scrollbar thumb when a modal opens so
 * a recently scrolled sidebar scrollbar (z-index 2300) never bleeds across the dialog.
 */
function dismissStaleOverlayScrollbars(): void {
  if (typeof document === "undefined") return;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(".sp-scrollbar.is-visible"))) {
    el.classList.remove("is-visible");
  }
}

/* ---------- AI Pane Harness Quick-Look Badge & Popover --------------------- */

function CliPaneHarnessBadge({
  pane,
  session,
  identities,
  toolsCatalog,
  open,
  onOpenChange,
}: {
  pane: CliGroupPane;
  session?: TerminalSessionInfo;
  identities: readonly StandardIdentityItem[];
  toolsCatalog?: ToolCatalog;
  open: boolean;
  onOpenChange: (nextOpen: boolean) => void;
}) {
  useUiLocale();
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(open, close, {
    align: "start",
    offset: 6,
    matchWidth: false,
  });
  const { identityDetailsLoading, identityDetailsError, ensureIdentityDetails } = useWrittenIdentityContext();

  const summary = useMemo(
    () =>
      resolveCliPaneHarnessSummary({
        pane,
        session,
        identities,
        toolsCatalog,
        formatEngineLabel: (id) => targetLabel(id),
        nativeSupplyLabel: t("written.cli.supplyNative", "本地默认"),
        accountPoolSupplyLabel: t("written.cli.supplyAccountPool", "账号池"),
        fallbackEngineLabel: t("written.cli.kindTuiShort", "AI CLI"),
      }),
    [pane, session, identities, toolsCatalog],
  );

  useEffect(() => {
    if (open && summary.needsIdentityDetails && !identityDetailsError) {
      void ensureIdentityDetails?.();
    }
  }, [open, summary.needsIdentityDetails, identityDetailsError, ensureIdentityDetails]);

  const detailLoading = Boolean(open && summary.needsIdentityDetails && identityDetailsLoading);
  const detailFailed = Boolean(open && summary.needsIdentityDetails && !detailLoading && identityDetailsError);
  const badgeToolCount = summary.toolCount !== null && summary.toolCount > 0 ? summary.toolCount : null;
  const badgeToolText =
    badgeToolCount === null
      ? null
      : badgeToolCount === 1
        ? t("written.cli.harnessToolsCountOne", "工具 1")
        : t("written.cli.harnessToolsCount", "工具 {count}", { count: badgeToolCount });

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="clig-pane-harness-btn"
        data-open={open ? "true" : undefined}
        data-action="pane-harness-info"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={t("written.cli.harnessBadgeTip", "查看 AI 引擎、模型来源与已挂载工具")}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onOpenChange(!open);
        }}
      >
        <span className="clig-pane-harness-name">{summary.engineLabel}</span>
        {badgeToolText && (
          <span className="clig-pane-harness-tools">· {badgeToolText}</span>
        )}
      </button>

      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="clig-harness-popover"
            role="dialog"
            aria-label={t("written.cli.harnessPopoverAria", "AI 窗格引擎与工具速览")}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="clig-harness-pop-row">
              <span className="clig-harness-pop-label">
                {t("written.cli.harnessFieldEngine", "AI 引擎")}
              </span>
              <span className="clig-harness-pop-value">
                <strong>{summary.engineLabel}</strong>
                {summary.model && <span className="clig-harness-pop-muted"> · {summary.model}</span>}
              </span>
            </div>

            <div className="clig-harness-pop-row">
              <span className="clig-harness-pop-label">
                {t("written.cli.harnessFieldSupply", "模型来源")}
              </span>
              <span className="clig-harness-pop-value">{summary.supplySummary}</span>
            </div>

            <div className="clig-harness-pop-row clig-harness-pop-row--stack">
              <div className="clig-harness-pop-head">
                <span className="clig-harness-pop-label">
                  {summary.toolsDrifted
                    ? t("written.cli.harnessFieldRuntimeTools", "当前会话快照")
                    : t("written.cli.harnessFieldTools", "已挂载工具")}
                </span>
                {summary.toolCount !== null && (
                  <span className="clig-harness-pop-count">
                    {t("written.cli.harnessToolsCountShort", "{count} 项", { count: summary.toolCount })}
                  </span>
                )}
              </div>
              {summary.toolsDrifted && (
                <div className="clig-harness-pop-drift-note" data-tools-drifted="true">
                  {t("written.cli.harnessFieldConfigToolsAfterRestart", "当前身份配置（重启此格后生效）")}
                  {summary.configToolCount !== null
                    ? ` · ${t("written.cli.harnessToolsCountShort", "{count} 项", { count: summary.configToolCount })}`
                    : ""}
                </div>
              )}
              {detailLoading ? (
                <div className="clig-harness-pop-muted" role="status">
                  {t("written.cli.harnessToolsLoading", "正在加载已挂载工具…")}
                </div>
              ) : detailFailed && summary.tools.length === 0 ? (
                <div className="clig-harness-pop-error" role="alert">
                  <span>{t("written.cli.harnessToolsError", "工具明细加载失败")}</span>
                  {ensureIdentityDetails && (
                    <button
                      type="button"
                      className="clig-harness-pop-retry"
                      onClick={() => void ensureIdentityDetails({ force: true })}
                    >
                      {t("written.action.retry", "重试")}
                    </button>
                  )}
                </div>
              ) : summary.tools.length > 0 && (!summary.toolsDrifted || summary.configToolCount !== 0) ? (
                <ul className="clig-harness-tool-list">
                  {summary.tools.map((tool) => (
                    <li key={`${tool.kind}:${tool.id}`} className="clig-harness-tool-item">
                      <span className="clig-harness-tool-kind">{tool.kind === "mcp" ? "MCP" : "Skill"}</span>
                      <span className="clig-harness-tool-name" title={tool.name}>
                        {tool.name}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : summary.runtimeToolCount === 0 ? (
                <div className="clig-harness-pop-muted">
                  {t("written.cli.harnessToolsSessionNone", "当前会话启动时未挂载额外工具")}
                </div>
              ) : summary.toolCount && summary.toolCount > 0 ? (
                <div className="clig-harness-pop-muted">
                  {summary.toolCount === 1
                    ? t("written.cli.harnessToolsCountOne", "工具 1")
                    : t("written.cli.harnessToolsCount", "工具 {count}", { count: summary.toolCount })}
                </div>
              ) : (
                <div className="clig-harness-pop-muted">
                  {t("written.cli.harnessToolsNone", "该身份未额外挂载工具")}
                </div>
              )}
            </div>

            {summary.effectiveCwd && (
              <div className="clig-harness-pop-row clig-harness-pop-row--stack">
                <span className="clig-harness-pop-label">
                  {t("written.cli.harnessFieldCwd", "生效目录")}
                </span>
                <div className="clig-harness-pop-cwd" title={summary.effectiveCwd}>
                  {summary.effectiveCwd}
                </div>
                {summary.worktreeBranch && (
                  <span className="clig-pane-branch" title={summary.worktreeBranch}>
                    <Icon name="branch" className="icon" />
                    <span>{summary.worktreeBranch}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </PopoverPortal>
      )}
    </>
  );
}

function toPickerOptions(
  identities: readonly StandardIdentityItem[],
  adapterCapabilities?: AdapterCapabilitiesMap,
): PickerIdentityOption[] {
  return identities
    .filter((item) => {
      const caps = item.targetId ? adapterCapabilities?.[item.targetId] : undefined;
      return !caps || supportsTuiLaunch(caps);
    })
    .map((item) => ({
      id: item.id,
      name: item.name,
      avatar: item.avatar,
      default: item.default,
      description: item.description,
      targetId: item.targetId,
      harnessId: item.harnessId,
      model: item.model,
      gatewayName: item.gatewayName,
      tags: item.tags,
      userTags: item.userTags,
      fromMarket: item.fromMarket,
      pendingSetup: item.pendingSetup,
      issues: item.issues,
    }));
}

function paneActivityLabel(activity: ReturnType<typeof deriveCliPaneRuntime>["activity"]): string {
  switch (activity) {
    case "starting":
      return t("written.cli.stateStarting", "启动中");
    case "active":
      return t("written.cli.stateActive", "活跃输出中");
    case "idle":
      return t("written.cli.stateIdle", "静默待命");
    case "awaiting-input":
      return t("written.cli.stateAwaiting", "疑似等待输入");
    case "exited":
      return t("written.cli.stateExited", "已退出");
    case "stopped":
      return t("written.cli.stateStopped", "未启动");
  }
}

function defaultWorkspaceCwd(workspaces: readonly WorkspaceItem[]): string {
  const first = workspaces.find((w) => !w.archived && !w.rootMissing && w.rootPath?.trim());
  return first?.rootPath?.trim() || workspaces.find((w) => w.rootPath?.trim())?.rootPath?.trim() || "";
}

/* ---------- Create CLI Group Dialog ---------------------------------------- */

export interface CliGroupCreateDialogProps {
  open: boolean;
  workspaces: readonly WorkspaceItem[];
  identities: readonly StandardIdentityItem[];
  adapterCapabilities?: AdapterCapabilitiesMap;
  onClose: () => void;
  onCreate: (group: CliGroup, autoLaunch: boolean) => Promise<void>;
}

interface CreatePaneDraft {
  kind: CliGroupPaneKind;
  identityId: string;
}

function makeInitialPaneDrafts(defaultIdentityId: string): CreatePaneDraft[] {
  const hasTui = Boolean(defaultIdentityId);
  return [
    { kind: hasTui ? "tui" : "shell", identityId: defaultIdentityId },
    { kind: "shell", identityId: defaultIdentityId },
    { kind: "shell", identityId: defaultIdentityId },
    { kind: "shell", identityId: defaultIdentityId },
  ];
}

export function CliGroupCreateDialog({
  open,
  workspaces,
  identities,
  adapterCapabilities,
  onClose,
  onCreate,
}: CliGroupCreateDialogProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const tuiOptions = useMemo(
    () => toPickerOptions(identities, adapterCapabilities),
    [identities, adapterCapabilities],
  );
  const [name, setName] = useState("");
  const [cwd, setCwd] = useState("");
  const [preset, setPreset] = useState<CliGroupLayoutPreset>("columns-2");
  const [paneDrafts, setPaneDrafts] = useState<CreatePaneDraft[]>(() => makeInitialPaneDrafts(""));
  const [workspaceIsolation, setWorkspaceIsolation] = useState(false);
  const [cwdError, setCwdError] = useState<string | null>(null);
  const [slotErrors, setSlotErrors] = useState<Record<number, string>>({});
  const [saving, setSaving] = useState(false);
  const wasOpenRef = useRef(false);

  // B14: Initialize dialog draft strictly on open edge; background catalog refreshes never reset form or saving lock.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const defaultId = tuiOptions[0]?.id ?? "";
    setName("");
    setCwd(defaultWorkspaceCwd(workspaces));
    setPreset("columns-2");
    setPaneDrafts(makeInitialPaneDrafts(defaultId));
    setWorkspaceIsolation(false);
    setCwdError(null);
    setSlotErrors({});
    setSaving(false);
  }, [open, workspaces, tuiOptions]);

  const activeSlotCount = presetPaneCount(preset);
  const defaultTuiId = tuiOptions[0]?.id ?? "";

  const updatePaneDraft = (idx: number, patch: Partial<CreatePaneDraft>) => {
    setSlotErrors((prev) => {
      if (!(idx in prev)) return prev;
      const next = { ...prev };
      delete next[idx];
      return next;
    });
    setPaneDrafts((prev) =>
      prev.map((slot, i) => {
        if (i !== idx) return slot;
        const nextKind = patch.kind ?? slot.kind;
        const nextIdentityId =
          patch.identityId !== undefined
            ? patch.identityId
            : nextKind === "tui" && !slot.identityId
              ? defaultTuiId
              : slot.identityId;
        return { kind: nextKind, identityId: nextIdentityId };
      }),
    );
  };

  const applyKindToAllSlots = (nextKind: CliGroupPaneKind) => {
    setSlotErrors({});
    setPaneDrafts((prev) =>
      prev.map((slot) => ({
        kind: nextKind,
        identityId: nextKind === "tui" && !slot.identityId ? defaultTuiId : slot.identityId,
      })),
    );
  };

  useEffect(() => {
    if (open) dismissStaleOverlayScrollbars();
  }, [open]);

  const handleSubmit = async (autoLaunch: boolean) => {
    if (saving) return;
    const trimmedCwd = cwd.trim();
    if (!trimmedCwd) {
      setCwdError(t("written.cli.cwdRequired", "请选择或输入有效的默认工作目录。"));
      focusFormField("clig-create-cwd");
      return;
    }
    if (!isAbsolutePathLike(trimmedCwd)) {
      setCwdError(t("written.cli.invalidAbsoluteCwd", "请输入有效的绝对目录路径。"));
      focusFormField("clig-create-cwd");
      return;
    }
    setCwdError(null);
    const count = presetPaneCount(preset);
    const activeSlots = paneDrafts.slice(0, count);
    const nextSlotErrors: Record<number, string> = {};
    let firstBadIdx = -1;
    activeSlots.forEach((slot, idx) => {
      if (slot.kind === "tui" && !decodeIdentityOptionId(slot.identityId)) {
        nextSlotErrors[idx] = t(
          "written.cli.identityRequired",
          "请选择该窗格要使用的 AI 身份，或切换为普通终端。",
        );
        if (firstBadIdx < 0) firstBadIdx = idx;
      }
    });
    if (firstBadIdx >= 0) {
      setSlotErrors(nextSlotErrors);
      focusFormField(`clig-create-slot-${firstBadIdx}`);
      return;
    }
    setSlotErrors({});
    const now = new Date().toISOString();
    const groupId = makeCliId("cli");
    const panes: CliGroupPane[] = activeSlots.map((slot) => {
      const ref = slot.kind === "tui" ? decodeIdentityOptionId(slot.identityId) : undefined;
      const useTui = slot.kind === "tui" && Boolean(ref);
      return {
        id: makeCliId("pane"),
        kind: useTui ? "tui" : "shell",
        cwd: trimmedCwd,
        ...(useTui && ref ? { identityRef: ref } : {}),
        workspaceIsolation,
      };
    });
    const layout = buildPresetLayout(
      preset,
      panes.map((p) => p.id),
    );
    const fallbackName = shortCwdLabel(trimmedCwd) || t("written.cli.quickGroupName", "快速终端组");
    const nextGroup: CliGroup = {
      id: groupId,
      name: name.trim() || fallbackName,
      defaultCwd: trimmedCwd,
      layout,
      panes,
      activePaneId: panes[0]!.id,
      createdAt: now,
      updatedAt: now,
    };
    setSaving(true);
    try {
      await onCreate(nextGroup, autoLaunch);
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSaving(false);
    }
  };

  const singleSlot = paneDrafts[0] ?? { kind: "shell" as const, identityId: defaultTuiId };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      busy={saving}
      size="md"
      title={t("written.cli.newGroupTitle", "新建 CLI 组")}
      footer={
        <div className="clig-dialog-actions">
          <Button variant="quiet" onClick={onClose} disabled={saving}>
            {t("written.action.cancel", "取消")}
          </Button>
          <Button onClick={() => void handleSubmit(false)} disabled={saving}>
            {t("written.cli.createOnly", "先不启动")}
          </Button>
          <Button variant="primary" busy={saving} onClick={() => void handleSubmit(true)}>
            {t("written.cli.createAndLaunch", "创建并启动")}
          </Button>
        </div>
      }
    >
      <div className="clig-dialog-form">
        <Field label={t("written.cli.groupNameLabel", "组名称")}>
          <input
            type="text"
            className="sp-input"
            data-drawer-autofocus=""
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("written.cli.groupNamePh", "例如：后端联调终端组")}
            disabled={saving}
          />
        </Field>

        <Field
          label={t("written.cli.defaultCwdLabel", "默认工作目录")}
          htmlFor="clig-create-cwd"
          fieldId="clig-create-cwd"
          error={cwdError ?? undefined}
          reserveMessageSlot
        >
          <DirectoryPickerField
            id="clig-create-cwd"
            invalid={Boolean(cwdError)}
            value={cwd}
            onChange={(val) => {
              setCwd(val);
              if (cwdError) setCwdError(null);
            }}
            placeholder={t("written.cli.cwdPh", "输入或选择本地目录路径")}
            chooseLabel={t("written.cli.pickDir", "选择目录")}
            disabled={saving || !bridge}
          />
        </Field>

        <Field label={t("written.cli.layoutPresetLabel", "初始布局")}>
          <div className="clig-seg-row" role="radiogroup" aria-label={t("written.cli.layoutPresetLabel", "初始布局")}>
            {(
              [
                ["single", t("written.cli.presetSingle", "单格")],
                ["columns-2", t("written.cli.presetCols2", "左右双屏")],
                ["rows-2", t("written.cli.presetRows2", "上下双屏")],
                ["grid-4", t("written.cli.presetGrid4", "四宫格")],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="clig-seg-btn"
                data-active={preset === id ? "true" : undefined}
                onClick={() => {
                  setPreset(id);
                  setSlotErrors({});
                }}
                disabled={saving}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>

        {activeSlotCount === 1 ? (
          <>
            <Field label={t("written.cli.paneKindLabel", "窗格类型")}>
              <div className="clig-seg-row">
                <button
                  type="button"
                  className="clig-seg-btn"
                  data-active={singleSlot.kind === "tui" ? "true" : undefined}
                  onClick={() => updatePaneDraft(0, { kind: "tui" })}
                  disabled={saving}
                >
                  {t("written.cli.kindTui", "AI 身份 CLI")}
                </button>
                <button
                  type="button"
                  className="clig-seg-btn"
                  data-active={singleSlot.kind === "shell" ? "true" : undefined}
                  onClick={() => updatePaneDraft(0, { kind: "shell" })}
                  disabled={saving}
                >
                  {t("written.cli.kindShell", "普通终端 (Shell)")}
                </button>
              </div>
            </Field>

            {singleSlot.kind === "tui" && (
              <Field
                label={t("written.cli.identityLabel", "选择 AI 身份")}
                fieldId="clig-create-slot-0"
                error={slotErrors[0]}
              >
                <IdentitySelect
                  options={tuiOptions}
                  value={singleSlot.identityId}
                  onChange={(nextId) => updatePaneDraft(0, { identityId: nextId })}
                  disabled={saving}
                  emptyHint={t(
                    "written.cli.identityNoTui",
                    "暂无支持内置 TUI 的 AI 身份，可先启动普通终端或前往身份中心接入。",
                  )}
                />
              </Field>
            )}
          </>
        ) : (
          <div className="clig-pane-draft-section">
            <div className="clig-pane-draft-head">
              <span className="clig-pane-draft-label">
                {t("written.cli.panesConfigLabel", "各窗格配置（{count} 格）", { count: activeSlotCount })}
              </span>
              <div className="clig-pane-draft-bulk">
                {tuiOptions.length > 0 && (
                  <button
                    type="button"
                    className="clig-pane-draft-bulk-btn"
                    disabled={saving}
                    onClick={() => applyKindToAllSlots("tui")}
                  >
                    {t("written.cli.setAllTui", "全设 AI CLI")}
                  </button>
                )}
                <button
                  type="button"
                  className="clig-pane-draft-bulk-btn"
                  disabled={saving}
                  onClick={() => applyKindToAllSlots("shell")}
                >
                  {t("written.cli.setAllShell", "全设终端")}
                </button>
              </div>
            </div>
            <div className="clig-pane-draft-list">
              {paneDrafts.slice(0, activeSlotCount).map((slot, idx) => (
                <div
                  key={idx}
                  className="clig-pane-draft-row"
                  data-slot-index={idx}
                  data-field-id={`clig-create-slot-${idx}`}
                >
                  <div className="clig-pane-draft-row-top">
                    <span className="clig-pane-draft-index">
                      {t("written.cli.paneSlotIndex", "第 {index} 格", { index: idx + 1 })}
                    </span>
                    <div className="clig-pane-draft-toggle">
                      <button
                        type="button"
                        className="clig-seg-btn clig-seg-btn--compact"
                        data-active={slot.kind === "tui" ? "true" : undefined}
                        onClick={() => updatePaneDraft(idx, { kind: "tui" })}
                        disabled={saving}
                      >
                        {t("written.cli.kindTuiShort", "AI CLI")}
                      </button>
                      <button
                        type="button"
                        className="clig-seg-btn clig-seg-btn--compact"
                        data-active={slot.kind === "shell" ? "true" : undefined}
                        onClick={() => updatePaneDraft(idx, { kind: "shell" })}
                        disabled={saving}
                      >
                        {t("written.cli.kindShellShort", "终端")}
                      </button>
                    </div>
                  </div>
                  {slot.kind === "tui" && (
                    <div className="clig-pane-draft-identity">
                      <IdentitySelect
                        size="small"
                        options={tuiOptions}
                        value={slot.identityId}
                        onChange={(nextId) => updatePaneDraft(idx, { identityId: nextId })}
                        disabled={saving}
                        emptyHint={t(
                          "written.cli.identityNoTui",
                          "暂无支持内置 TUI 的 AI 身份，可先启动普通终端或前往身份中心接入。",
                        )}
                      />
                      {slotErrors[idx] && (
                        <p className="clig-pane-draft-error" role="alert">
                          {slotErrors[idx]}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        <label className="clig-check-row">
          <input
            type="checkbox"
            checked={workspaceIsolation}
            onChange={(e) => setWorkspaceIsolation(e.target.checked)}
            disabled={saving}
          />
          <span>{t("written.cli.sandboxToggle", "限制仅可写入当前目录（默认关闭）")}</span>
        </label>
      </div>
    </LightDialog>
  );
}

/* ---------- Add / Split / Configure Pane Dialog ---------------------------- */

interface PaneModalRequest {
  mode: "add" | "split" | "configure";
  targetPaneId: string;
  direction?: "horizontal" | "vertical";
  initialPane?: CliGroupPane;
}

interface PaneModalConfirmInput {
  kind: CliGroupPaneKind;
  title?: string;
  cwd: string;
  identityRef?: CoreIdentityRef;
  workspaceIsolation: boolean;
  createWorktree: boolean;
  clearWorktree: boolean;
  worktreeBranch?: string;
  launchNow: boolean;
}

function extractDirtyWorktreeConflict(err: unknown, fallbackPath: string): { path: string } | null {
  if (!err || typeof err !== "object") return null;
  const details = (err as { details?: Record<string, unknown> }).details;
  if (!details || details.code !== "WORKTREE_DIR_EXISTS" || details.dirty !== true) return null;
  const path = typeof details.path === "string" && details.path.trim() ? details.path.trim() : fallbackPath;
  return { path };
}

function isManagedUnregisteredWorktreePath(path: string, groupId: string, paneId: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.endsWith(`/cli-worktrees/${groupId}/${paneId}`);
}

export function DirtyWorktreeConfirmDialog({
  open,
  mode = "cleanup",
  paths,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  mode?: "cleanup" | "switch";
  paths: readonly string[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const text =
    paths.length === 0
      ? ""
      : mode === "switch"
        ? t(
            "written.cli.dirtyWorktreeSwitchText",
            "当前 Worktree 目录「{path}」存在未提交的本地改动，无法直接覆盖切换。要保留原目录并取消切换，还是强制移除后切换到新 Worktree？",
            { path: paths[0]! },
          )
        : paths.length === 1
          ? t(
              "written.cli.dirtyWorktreeSingleText",
              "Worktree 目录「{path}」存在未提交的本地改动，已暂保留在磁盘。要保留该目录，还是强制删除它？",
              { path: paths[0]! },
            )
          : t(
              "written.cli.dirtyWorktreeMultiText",
              "以下 {count} 个 Worktree 目录存在未提交的本地改动，已暂保留在磁盘：{paths}。要保留在磁盘，还是强制删除？",
              { count: paths.length, paths: paths.join("、") },
            );
  return (
    <ConfirmDialog
      open={open && paths.length > 0}
      title={t("written.cli.dirtyWorktreeTitle", "Worktree 存在未提交改动")}
      text={text}
      confirmLabel={
        mode === "switch"
          ? t("written.cli.dirtyWorktreeForceSwitchBtn", "强制移除并切换")
          : t("written.cli.dirtyWorktreeForceBtn", "强制删除 Worktree")
      }
      cancelLabel={t("written.cli.dirtyWorktreeKeepBtn", "保留在磁盘")}
      danger
      busy={busy}
      onCancel={() => {
        if (!busy) onCancel();
      }}
      onConfirm={onConfirm}
    />
  );
}

function CliPaneConfigDialog({
  request,
  group,
  liveSession,
  identities,
  adapterCapabilities,
  onClose,
  onConfirm,
}: {
  request: PaneModalRequest | null;
  group: CliGroup;
  liveSession?: TerminalSessionInfo;
  identities: readonly StandardIdentityItem[];
  adapterCapabilities?: AdapterCapabilitiesMap;
  onClose: () => void;
  onConfirm: (input: PaneModalConfirmInput) => Promise<{ deferredDirtyConfirm?: boolean } | void>;
}) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const baseTuiOptions = useMemo(
    () => toPickerOptions(identities, adapterCapabilities),
    [identities, adapterCapabilities],
  );
  const [kind, setKind] = useState<CliGroupPaneKind>("shell");
  const [title, setTitle] = useState("");
  const [cwd, setCwd] = useState("");
  const [identityId, setIdentityId] = useState("");
  const [workspaceIsolation, setWorkspaceIsolation] = useState(false);
  const [gitInfo, setGitInfo] = useState<CliGroupGitInspectResult | null>(null);
  const [createWorktree, setCreateWorktree] = useState(false);
  const [worktreeBranch, setWorktreeBranch] = useState("");
  const [saving, setSaving] = useState(false);
  const initializedRequestRef = useRef<PaneModalRequest | null>(null);

  const tuiOptions = useMemo<PickerIdentityOption[]>(() => {
    const basePane = request?.initialPane;
    const encoded = encodeSecretaryIdentityKey(basePane?.identityRef);
    if (!encoded || baseTuiOptions.some((opt) => opt.id === encoded)) return baseTuiOptions;
    const fallbackName =
      basePane?.title?.trim() ||
      basePane?.identityRef?.identity ||
      basePane?.identityRef?.harness ||
      encoded;
    return [
      {
        id: encoded,
        name: fallbackName,
        harness: basePane?.identityRef?.harness,
      },
      ...baseTuiOptions,
    ];
  }, [baseTuiOptions, request?.initialPane]);

  // B14 + H3: Initialize only when opening modal or switching target pane; preserve existing worktree & identity state.
  useEffect(() => {
    if (!request) {
      initializedRequestRef.current = null;
      return;
    }
    if (initializedRequestRef.current === request) return;
    initializedRequestRef.current = request;
    const basePane = request.initialPane;
    const nextKind: CliGroupPaneKind =
      basePane?.kind ?? (baseTuiOptions.length > 0 ? "tui" : "shell");
    const encoded = encodeSecretaryIdentityKey(basePane?.identityRef);
    const matchedOption =
      (encoded && baseTuiOptions.find((opt) => opt.id === encoded)?.id) ||
      (basePane?.identityRef?.harness &&
        baseTuiOptions.find(
          (opt) =>
            !opt.id.startsWith("identity:") &&
            (opt.id === `harness:${basePane.identityRef?.harness}` || opt.harness === basePane.identityRef?.harness),
        )?.id) ||
      encoded ||
      baseTuiOptions[0]?.id ||
      "";
    setKind(nextKind);
    setTitle(basePane?.title ?? "");
    setCwd(basePane?.cwd || group.defaultCwd || "");
    setIdentityId(matchedOption);
    setWorkspaceIsolation(Boolean(basePane?.workspaceIsolation));
    setCreateWorktree(Boolean(basePane?.worktreePath));
    setWorktreeBranch(basePane?.worktreeBranch ?? "");
    setGitInfo(null);
    gitInfoCwdKeyRef.current = "";
    setSaving(false);
    dismissStaleOverlayScrollbars();
  }, [request, group.defaultCwd, baseTuiOptions]);

  const gitInfoCwdKeyRef = useRef("");

  useEffect(() => {
    if (!request || !bridge) return;
    const trimmed = cwd.trim();
    const cwdKey = normalizeCwdKey(trimmed);
    if (!isAbsolutePathLike(trimmed)) {
      gitInfoCwdKeyRef.current = "";
      setGitInfo(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void bridge
        .invoke<CliGroupGitInspectResult>("cliGroups.inspectGitCwd", { cwd: trimmed })
        .then((res) => {
          if (!cancelled) {
            gitInfoCwdKeyRef.current = cwdKey;
            setGitInfo(res ?? null);
          }
        })
        .catch(() => {
          if (!cancelled) {
            gitInfoCwdKeyRef.current = "";
            setGitInfo(null);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bridge, cwd, request]);

  const existingWorktreePath =
    request?.mode === "configure" ? request.initialPane?.worktreePath?.trim() || undefined : undefined;
  const existingWorktreeBranch =
    request?.mode === "configure" ? request.initialPane?.worktreeBranch?.trim() || undefined : undefined;
  const existingBaseCwd =
    request?.mode === "configure" ? request.initialPane?.cwd?.trim() || "" : "";
  const cwdChangedFromExisting = Boolean(
    existingWorktreePath && normalizeCwdKey(cwd) !== normalizeCwdKey(existingBaseCwd),
  );
  const keepingExistingWorktree = Boolean(
    existingWorktreePath &&
      createWorktree &&
      !cwdChangedFromExisting &&
      (worktreeBranch.trim() === "" || worktreeBranch.trim() === (existingWorktreeBranch ?? "")),
  );

  const handleConfirm = async (launchNow: boolean) => {
    if (!request || saving) return;
    const trimmedCwd = cwd.trim();
    if (!trimmedCwd) {
      toast.push({ tone: "warn", text: t("written.cli.cwdPh", "输入或选择本地目录路径") });
      return;
    }
    if (!isAbsolutePathLike(trimmedCwd)) {
      toast.push({ tone: "warn", text: t("written.cli.invalidAbsoluteCwd", "请输入有效的绝对目录路径。") });
      return;
    }
    const ref = kind === "tui" ? decodeIdentityOptionId(identityId) : undefined;
    if (kind === "tui" && !ref) {
      toast.push({ tone: "warn", text: t("written.cli.identityLabel", "选择 AI 身份") });
      return;
    }
    setSaving(true);
    try {
      let shouldCreateWorktree = false;
      if (createWorktree && !keepingExistingWorktree) {
        const cwdKey = normalizeCwdKey(trimmedCwd);
        let inspected = gitInfoCwdKeyRef.current === cwdKey ? gitInfo : null;
        if (!inspected && bridge) {
          try {
            inspected = (await bridge.invoke<CliGroupGitInspectResult>("cliGroups.inspectGitCwd", {
              cwd: trimmedCwd,
            })) ?? null;
            gitInfoCwdKeyRef.current = cwdKey;
            setGitInfo(inspected);
          } catch {
            inspected = null;
          }
        }
        if (!inspected?.isGitRepo) {
          toast.push({
            tone: "error",
            text: t(
              "written.cli.worktreeNotGitRepoErr",
              "所选目录不是 Git 仓库或检测失败，无法创建独立 Worktree；请取消勾选或改选 Git 仓库目录。",
            ),
          });
          return;
        }
        shouldCreateWorktree = true;
      }
      const shouldClearWorktree = Boolean(existingWorktreePath && !createWorktree);
      const outcome = await onConfirm({
        kind,
        title: title.trim() || undefined,
        cwd: trimmedCwd,
        identityRef: ref,
        workspaceIsolation,
        createWorktree: shouldCreateWorktree,
        clearWorktree: shouldClearWorktree,
        worktreeBranch: worktreeBranch.trim() || undefined,
        launchNow,
      });
      if (!outcome?.deferredDirtyConfirm) onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSaving(false);
    }
  };

  const isLiveRunning = Boolean(request?.mode === "configure" && liveSession?.status === "running");
  const willCreateNewWorktree = Boolean(createWorktree && !keepingExistingWorktree);
  const willClearWorktree = Boolean(existingWorktreePath && !createWorktree);
  const runningRuntimeChanged = Boolean(
    isLiveRunning &&
      willCliPaneEditChangeRuntime(request?.initialPane, {
        kind,
        identityRef: kind === "tui" ? decodeIdentityOptionId(identityId) : undefined,
        cwd,
        workspaceIsolation,
        willCreateNewWorktree,
        willClearWorktree,
      }),
  );
  const runningUnchanged = isLiveRunning && !runningRuntimeChanged;

  const dialogTitle =
    request?.mode === "configure"
      ? t("written.cli.configurePane", "配置窗格")
      : request?.mode === "add"
        ? t("written.cli.addPane", "新增窗格")
        : request?.direction === "vertical"
          ? t("written.cli.splitDown", "向下拆格")
          : t("written.cli.splitRight", "向右拆格");

  const secondaryActionLabel =
    runningRuntimeChanged
      ? t("written.cli.saveAndStopCurrent", "保存并停止当前")
      : request?.mode === "configure"
        ? t("written.cli.saveOnly", "仅保存")
        : t("written.cli.createOnly", "先不启动");

  const primaryActionLabel =
    runningRuntimeChanged
      ? t("written.cli.saveAndRestart", "保存并重启")
      : runningUnchanged
        ? t("written.cli.saveTitleOnly", "保存修改")
        : request?.mode === "configure"
          ? t("written.cli.saveAndLaunch", "保存并启动")
          : request?.mode === "add"
            ? t("written.cli.addAndLaunch", "新增并启动")
            : t("written.cli.splitAndLaunch", "拆格并启动");

  return (
    <LightDialog
      open={Boolean(request)}
      onClose={onClose}
      busy={saving}
      size="md"
      title={dialogTitle}
    >
      <div className="clig-dialog-form">
        {runningRuntimeChanged && (
          <Notice
            tone="warn"
            text={t(
              "written.cli.runningReconfigWarn",
              "该窗格当前正在运行终端进程。修改类型、AI 身份、目录或沙箱将先终止当前进程，再应用新配置。",
            )}
          />
        )}
        <Field label={t("written.cli.paneKindLabel", "窗格类型")}>
          <div className="clig-seg-row">
            <button
              type="button"
              className="clig-seg-btn"
              data-active={kind === "tui" ? "true" : undefined}
              onClick={() => setKind("tui")}
              disabled={saving}
            >
              {t("written.cli.kindTui", "AI 身份 CLI")}
            </button>
            <button
              type="button"
              className="clig-seg-btn"
              data-active={kind === "shell" ? "true" : undefined}
              onClick={() => setKind("shell")}
              disabled={saving}
            >
              {t("written.cli.kindShell", "普通终端 (Shell)")}
            </button>
          </div>
        </Field>

        {kind === "tui" && (
          <Field label={t("written.cli.identityLabel", "选择 AI 身份")}>
            <IdentitySelect
              options={tuiOptions}
              value={identityId}
              onChange={setIdentityId}
              disabled={saving}
              emptyHint={t(
                "written.cli.identityNoTui",
                "暂无支持内置 TUI 的 AI 身份，可先启动普通终端或前往身份中心接入。",
              )}
            />
          </Field>
        )}

        <Field label={t("written.cli.paneCwdLabel", "工作目录")}>
          <DirectoryPickerField
            value={cwd}
            onChange={setCwd}
            placeholder={t("written.cli.cwdPh", "输入或选择本地目录路径")}
            chooseLabel={t("written.cli.pickDir", "选择目录")}
            disabled={saving || !bridge}
          />
        </Field>

        <Field label={t("written.cli.paneTitleLabel", "窗格标题（可选）")}>
          <input
            type="text"
            className="sp-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("written.cli.paneTitlePh", "留空自动使用目录或身份名")}
            disabled={saving}
          />
        </Field>

        {(gitInfo?.isGitRepo || Boolean(existingWorktreePath)) && (
          <div>
            <label className="clig-check-row">
              <input
                type="checkbox"
                checked={createWorktree}
                onChange={(e) => setCreateWorktree(e.target.checked)}
                disabled={saving}
              />
              <span>
                {t("written.cli.worktreeToggle", "为这格单独建一个 Worktree（防同仓多 AI 并行覆盖）")}
                <div className="clig-check-hint">
                  {keepingExistingWorktree
                    ? t(
                        "written.cli.worktreeExistingHint",
                        "当前已绑定独立 Worktree（分支 {branch}）；取消勾选将改回原目录（不删除磁盘文件）",
                        { branch: existingWorktreeBranch || "HEAD" },
                      )
                    : gitInfo?.isGitRepo
                      ? t("written.cli.worktreeRepoHint", "检测到 Git 仓库：{repo}（当前分支 {branch}）", {
                          repo: gitInfo.repoName || shortCwdLabel(gitInfo.gitRoot),
                          branch: gitInfo.currentBranch || "HEAD",
                        })
                      : t(
                          "written.cli.worktreeDetachedHint",
                          "取消勾选将解除旧 Worktree 引用（不删除磁盘文件）",
                        )}
                </div>
              </span>
            </label>
            {createWorktree && (
              <div style={{ marginTop: 6 }}>
                <input
                  type="text"
                  className="sp-input"
                  value={worktreeBranch}
                  onChange={(e) => setWorktreeBranch(e.target.value)}
                  placeholder={t("written.cli.worktreeBranchPh", "可选分支名（留空自动生成）")}
                  disabled={saving}
                />
              </div>
            )}
          </div>
        )}

        <label className="clig-check-row">
          <input
            type="checkbox"
            checked={workspaceIsolation}
            onChange={(e) => setWorkspaceIsolation(e.target.checked)}
            disabled={saving}
          />
          <span>{t("written.cli.sandboxToggle", "限制仅可写入当前目录（默认关闭）")}</span>
        </label>

        <div className="clig-dialog-actions">
          <Button variant="quiet" onClick={onClose} disabled={saving}>
            {t("written.action.cancel", "取消")}
          </Button>
          {!runningUnchanged && (
            <Button onClick={() => void handleConfirm(false)} disabled={saving}>
              {secondaryActionLabel}
            </Button>
          )}
          <Button
            variant="primary"
            busy={saving}
            onClick={() => void handleConfirm(!runningUnchanged)}
          >
            {primaryActionLabel}
          </Button>
        </div>
      </div>
    </LightDialog>
  );
}

/* ---------- Main Herdr Multi-Pane CLI Group Workspace ---------------------- */

export interface CliGroupWorkspaceViewProps {
  group: CliGroup;
  sessions: readonly TerminalSessionInfo[];
  identities: readonly StandardIdentityItem[];
  toolsCatalog?: ToolCatalog;
  adapterCapabilities?: AdapterCapabilitiesMap;
  visible: boolean;
  coordinator: CliGroupOperationCoordinator;
  focusPaneRequest?: { groupId: string; paneId: string; seq: number } | null;
  quickSwitchFocusSeq?: number;
  onQuickSwitchFocusConsumed?: (seq: number) => void;
  onActivePaneChange?: (groupId: string, paneId: string) => void;
  onBack?: () => void;
  onMutateGroup: (groupId: string, mutator: (latest: CliGroup) => CliGroup | null) => Promise<CliGroup | null>;
  onDeleteGroup: (group: CliGroup) => void;
  onRenameGroup: (group: CliGroup) => void;
  onSessionStarted: (session: TerminalSessionInfo) => void;
  onSessionKilled: (terminalId: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function CliGroupWorkspaceView({
  group,
  sessions,
  identities,
  toolsCatalog,
  adapterCapabilities,
  visible,
  coordinator,
  focusPaneRequest,
  quickSwitchFocusSeq = 0,
  onQuickSwitchFocusConsumed,
  onActivePaneChange,
  onBack,
  onMutateGroup,
  onDeleteGroup,
  onRenameGroup,
  onSessionStarted,
  onSessionKilled,
  onStatus,
}: CliGroupWorkspaceViewProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  // Bear B5: synchronous platform capability check (no per-switch terminal-app probe IPC).
  const embeddedSupported = supportsEmbeddedTerminal(bridge?.platform);

  // Bear B1 + B06: activePaneId & zoomedPaneId are local viewport state (zero disk write / updatedAt jump on click).
  const [activePaneIdState, setActivePaneIdState] = useState<string>(
    () =>
      (group.activePaneId && group.panes.some((p) => p.id === group.activePaneId)
        ? group.activePaneId
        : group.panes[0]?.id) ?? "",
  );
  const [zoomedPaneIdState, setZoomedPaneIdState] = useState<string | undefined>(undefined);
  const [focusNonce, setFocusNonce] = useState(0);
  const [draftLayout, setDraftLayout] = useState<CliGroupLayoutNode>(group.layout);
  const [draggingSplitId, setDraggingSplitId] = useState<string | null>(null);
  const [paneModal, setPaneModal] = useState<PaneModalRequest | null>(null);
  const [openHarnessPaneId, setOpenHarnessPaneId] = useState<string | null>(null);
  const [launchingPaneIds, setLaunchingPaneIds] = useState<ReadonlySet<string>>(() => new Set());
  const [launchingAll, setLaunchingAll] = useState(false);
  const [closePaneConfirm, setClosePaneConfirm] = useState<{ pane: CliGroupPane; session: TerminalSessionInfo } | null>(null);
  const [dirtyWorktreeDialog, setDirtyWorktreeDialog] = useState<
    | { mode: "cleanup"; groupId: string; paneId: string; path: string }
    | { mode: "switch"; path: string; request: PaneModalRequest; input: PaneModalConfirmInput }
    | null
  >(null);
  const [forcingDirtyWorktree, setForcingDirtyWorktree] = useState(false);

  useEffect(() => {
    setDirtyWorktreeDialog(null);
  }, [group.id]);

  const workspaceRef = useRef<HTMLElement | null>(null);
  const groupRef = useRef(group);
  groupRef.current = group;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const draftLayoutRef = useRef(draftLayout);
  draftLayoutRef.current = draftLayout;

  useEffect(() => {
    if (!draggingSplitId) {
      setDraftLayout(group.layout);
    }
  }, [group.layout, draggingSplitId]);

  const paneById = useMemo(() => new Map(group.panes.map((p) => [p.id, p])), [group.panes]);
  const sessionByPaneId = useMemo(() => {
    const map = new Map<string, TerminalSessionInfo>();
    for (const pane of group.panes) {
      const s = matchSessionForPane(group.id, pane, sessions);
      if (s) map.set(pane.id, s);
    }
    return map;
  }, [group.id, group.panes, sessions]);
  const sessionByPaneIdRef = useRef(sessionByPaneId);
  sessionByPaneIdRef.current = sessionByPaneId;

  const runtimeSummary = useMemo(
    () => summarizeCliGroupRuntime(group, sessions),
    [group, sessions],
  );

  const activePaneId =
    (activePaneIdState && paneById.has(activePaneIdState) ? activePaneIdState : group.panes[0]?.id) ?? "";
  const zoomedPaneId =
    zoomedPaneIdState && paneById.has(zoomedPaneIdState) ? zoomedPaneIdState : undefined;
  const activePaneIdRef = useRef(activePaneId);
  activePaneIdRef.current = activePaneId;
  const zoomedPaneIdRef = useRef(zoomedPaneId);
  zoomedPaneIdRef.current = zoomedPaneId;
  const canAddPane = group.panes.length < MAX_CLI_GROUP_PANES;

  useEffect(() => {
    setOpenHarnessPaneId(null);
  }, [group.id, paneModal]);

  useEffect(() => {
    if (activePaneId) onActivePaneChange?.(group.id, activePaneId);
  }, [group.id, activePaneId, onActivePaneChange]);

  const lastFocusSeqRef = useRef(0);
  useEffect(() => {
    if (!focusPaneRequest || focusPaneRequest.seq <= lastFocusSeqRef.current) return;
    if (focusPaneRequest.groupId !== group.id || !paneById.has(focusPaneRequest.paneId)) return;
    lastFocusSeqRef.current = focusPaneRequest.seq;
    setActivePaneIdState(focusPaneRequest.paneId);
    setZoomedPaneIdState((prev) => (prev ? focusPaneRequest.paneId : undefined));
    setFocusNonce((n) => n + 1);
  }, [focusPaneRequest, group.id, paneById]);

  const focusPaneLocally = useCallback((paneId: string, opts?: { updateZoom?: boolean }) => {
    setActivePaneIdState(paneId);
    if (opts?.updateZoom) {
      setZoomedPaneIdState((prev) => (prev ? paneId : undefined));
    }
    setFocusNonce((n) => n + 1);
  }, []);

  const lastQuickSwitchFocusSeqRef = useRef(0);
  useEffect(() => {
    if (!quickSwitchFocusSeq || quickSwitchFocusSeq === lastQuickSwitchFocusSeqRef.current) return;
    if (!visible || !activePaneId || dialogStack.size() > 0) return;
    lastQuickSwitchFocusSeqRef.current = quickSwitchFocusSeq;
    setFocusNonce((n) => n + 1);
    onQuickSwitchFocusConsumed?.(quickSwitchFocusSeq);
  }, [quickSwitchFocusSeq, visible, activePaneId, onQuickSwitchFocusConsumed]);

  // B06 / B07: Synchronously focus only the active pane's xterm textarea (or scroll non-terminal active pane).
  useEffect(() => {
    if (!visible || !activePaneId || dialogStack.size() > 0) return;
    focusActiveCliPaneElement(workspaceRef.current, activePaneId);
  }, [visible, activePaneId, focusNonce]);

  const resolvePaneLabel = useCallback(
    (pane: CliGroupPane) => {
      if (pane.title?.trim()) return pane.title.trim();
      if (pane.kind === "tui" && pane.identityRef) {
        const matched = resolveMemberIdentity(pane.identityRef, identities);
        if (matched?.name) return matched.name;
        return (
          pane.identityRef.identity ||
          (pane.identityRef.harness ? targetLabel(pane.identityRef.harness) : "") ||
          t("written.cli.kindTuiShort", "AI CLI")
        );
      }
      return shortCwdLabel(pane.cwd || pane.worktreePath) || t("written.cli.kindShellShort", "终端");
    },
    [identities],
  );

  const paneCanResume = useCallback(
    (pane: CliGroupPane): boolean => {
      if (pane.kind !== "tui" || !pane.lastNativeSessionId || !pane.identityRef) return false;
      const matched = resolveMemberIdentity(pane.identityRef, identities);
      const targetId = matched?.targetId;
      if (!targetId) return true;
      return supportsTuiResume(adapterCapabilities?.[targetId]);
    },
    [adapterCapabilities, identities],
  );

  const isolationUnsupportedMsg = t(
    "written.cli.externalShellIsolationUnsupported",
    "已启用工作区写边界沙箱的普通终端无法在外部系统终端中保持隔离，请取消勾选沙箱或在内置终端中启动。",
  );

  const startPane = useCallback(
    async (pane: CliGroupPane, options?: { resume?: boolean }): Promise<CliGroup | null> => {
      if (!bridge) return null;
      const groupId = groupRef.current.id;
      const deleteGen = coordinator.getDeleteGeneration(groupId);
      if (!coordinator.tryAcquirePaneLaunch(groupId, pane.id)) return null;
      const prevSession = sessionByPaneIdRef.current.get(pane.id);
      const prevExitedId = prevSession?.status === "exited" ? prevSession.terminalId : undefined;
      const resume = Boolean(options?.resume);

      setLaunchingPaneIds((prev) => new Set(prev).add(pane.id));
      try {
        const outcome = await launchCliPaneSession({
          bridge,
          embeddedSupported,
          groupId,
          pane,
          fallbackCwd: groupRef.current.defaultCwd,
          resume,
          canResume: paneCanResume(pane),
          isolationUnsupportedMessage: isolationUnsupportedMsg,
          missingIdentityMessage: t("written.cli.identityLabel", "选择 AI 身份"),
        });
        if (outcome.mode === "external") {
          toast.push({
            tone: "ok",
            text: t("written.cli.popOutExternal", "已在外部终端打开"),
          });
          return groupRef.current;
        }
        if (coordinator.isStale(groupId, deleteGen)) {
          await bridge.invoke("terminal.kill", { terminalId: outcome.session.terminalId }).catch(() => undefined);
          onSessionKilled(outcome.session.terminalId);
          return null;
        }
        // #171: Register the launched session immediately before awaiting cliGroups.save so
        // fast terminal.exit events arriving mid-save are never dropped or overwritten.
        onSessionStarted(outcome.session);
        let staleLaunchConfig = false;
        const committed = await onMutateGroup(groupId, (latest) => {
          const latestPane = latest.panes.find((p) => p.id === pane.id);
          if (!latestPane || didCliPaneRuntimeConfigChange(pane, latestPane)) {
            staleLaunchConfig = true;
            return null;
          }
          return {
            ...latest,
            panes: latest.panes.map((p) =>
              p.id === pane.id
                ? applyCliPaneLaunchResult(
                    p,
                    {
                      terminalId: outcome.session.terminalId,
                      nativeSessionId: outcome.nativeSessionId,
                      recordId: outcome.recordId,
                    },
                    { resume },
                  )
                : p,
            ),
          };
        });
        if (!committed || staleLaunchConfig) {
          await bridge.invoke("terminal.kill", { terminalId: outcome.session.terminalId }).catch(() => undefined);
          onSessionKilled(outcome.session.terminalId);
          return null;
        }
        focusPaneLocally(pane.id);
        // B10: release previously exited daemon buffer after replacement launch succeeds.
        if (prevExitedId && prevExitedId !== outcome.session.terminalId) {
          await bridge.invoke("terminal.kill", { terminalId: prevExitedId }).catch(() => undefined);
          onSessionKilled(prevExitedId);
        }
        return committed;
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        toast.push({ tone: "error", text: msg });
        return null;
      } finally {
        coordinator.releasePaneLaunch(groupId, pane.id);
        setLaunchingPaneIds((prev) => {
          if (!prev.has(pane.id)) return prev;
          const next = new Set(prev);
          next.delete(pane.id);
          return next;
        });
      }
    },
    [
      bridge,
      coordinator,
      embeddedSupported,
      focusPaneLocally,
      isolationUnsupportedMsg,
      onMutateGroup,
      onSessionKilled,
      onSessionStarted,
      onStatus,
      paneCanResume,
      toast,
    ],
  );

  const openPaneExternally = useCallback(
    async (pane: CliGroupPane) => {
      if (!bridge) return;
      const liveSession = sessionByPaneIdRef.current.get(pane.id);
      try {
        await launchCliPaneSession({
          bridge,
          embeddedSupported,
          groupId: groupRef.current.id,
          pane,
          fallbackCwd: groupRef.current.defaultCwd,
          resume: paneCanResume(pane),
          canResume: paneCanResume(pane),
          liveSession,
          forceExternal: true,
          isolationUnsupportedMessage: isolationUnsupportedMsg,
          missingIdentityMessage: t("written.cli.identityLabel", "选择 AI 身份"),
        });
        toast.push({
          tone: "ok",
          text: t("written.cli.popOutExternal", "已在外部终端打开"),
        });
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, embeddedSupported, isolationUnsupportedMsg, onStatus, paneCanResume, toast],
  );

  const handleLaunchAll = useCallback(async () => {
    if (launchingAll || !bridge) return;
    setLaunchingAll(true);
    const groupId = groupRef.current.id;
    const deleteGen = coordinator.getDeleteGeneration(groupId);
    try {
      const panesSnapshot = [...groupRef.current.panes];
      if (!embeddedSupported) {
        for (const pane of panesSnapshot) {
          if (coordinator.isStale(groupId, deleteGen)) return;
          await openPaneExternally(pane);
        }
        return;
      }
      for (const pane of panesSnapshot) {
        if (coordinator.isStale(groupId, deleteGen)) return;
        const latestPane = groupRef.current.panes.find((p) => p.id === pane.id);
        if (!latestPane) continue;
        const live = matchSessionForPane(groupId, latestPane, sessionsRef.current);
        if (live && live.status === "running") continue;
        await startPane(latestPane, {
          resume: paneCanResume(latestPane),
        });
      }
    } finally {
      setLaunchingAll(false);
    }
  }, [bridge, coordinator, embeddedSupported, launchingAll, openPaneExternally, paneCanResume, startPane]);

  const handleSelectPane = useCallback(
    (paneId: string) => {
      focusPaneLocally(paneId);
    },
    [focusPaneLocally],
  );

  const handleToggleZoom = useCallback((paneId?: string) => {
    const current = groupRef.current;
    const target = paneId || activePaneIdRef.current || current.panes[0]?.id;
    if (!target) return;
    setActivePaneIdState(target);
    setZoomedPaneIdState((prev) => (prev === target ? undefined : target));
    setFocusNonce((n) => n + 1);
  }, []);

  const cleanupDetachedWorktree = useCallback(
    async (groupId: string, paneId: string, worktreePath: string) => {
      if (!bridge || !worktreePath.trim()) return;
      try {
        const res = await bridge.invoke<CliGroupCleanupWorktreeResult>("cliGroups.cleanupPaneWorktree", {
          groupId,
          paneId,
          path: worktreePath,
        });
        if (res?.dirty === true && !res.cleaned) {
          setDirtyWorktreeDialog({ mode: "cleanup", groupId, paneId, path: worktreePath });
        }
      } catch (err) {
        toast.push({ tone: "warn", text: formatVortexError(err) });
      }
    },
    [bridge, toast],
  );

  const executeClosePane = useCallback(
    async (pane: CliGroupPane, session?: TerminalSessionInfo) => {
      // B10: release both running AND exited daemon sessions; keep pane intact if killing a running session fails.
      if (session && bridge) {
        try {
          await bridge.invoke("terminal.kill", { terminalId: session.terminalId });
          onSessionKilled(session.terminalId);
        } catch (err) {
          if (isCliTerminalMissingError(err)) {
            onSessionKilled(session.terminalId);
          } else if (session.status === "running") {
            toast.push({ tone: "error", text: formatVortexError(err) });
            return;
          } else {
            toast.push({ tone: "error", text: formatVortexError(err) });
            return;
          }
        }
      }
      const groupId = groupRef.current.id;
      let removedPane = false;
      const saved = await onMutateGroup(groupId, (current) => {
        if (current.panes.length <= 1) {
          const only = current.panes[0];
          if (!only) return null;
          const resetPane: CliGroupPane = { ...only };
          delete resetPane.lastTerminalId;
          return {
            ...current,
            panes: [resetPane],
            zoomedPaneId: undefined,
          };
        }
        removedPane = true;
        return removePaneFromGroup(current, pane.id);
      });
      setZoomedPaneIdState((prev) => (prev === pane.id ? undefined : prev));
      if (saved && removedPane && pane.worktreePath?.trim()) {
        await cleanupDetachedWorktree(groupId, pane.id, pane.worktreePath.trim());
      }
    },
    [bridge, cleanupDetachedWorktree, onMutateGroup, onSessionKilled, toast],
  );

  const requestClosePane = useCallback(
    (pane: CliGroupPane) => {
      const live = sessionByPaneIdRef.current.get(pane.id);
      if (live && live.status === "running") {
        setClosePaneConfirm({ pane, session: live });
        return;
      }
      void executeClosePane(pane, live);
    },
    [executeClosePane],
  );

  const handleApplyPreset = useCallback(
    async (preset: CliGroupLayoutPreset) => {
      const current = groupRef.current;
      const needed = presetPaneCount(preset);
      if (preset === "single" && current.panes.length > 1) {
        handleToggleZoom(activePaneIdRef.current);
        return;
      }
      setZoomedPaneIdState(undefined);
      await onMutateGroup(current.id, (latest) => {
        let nextPanes = latest.panes;
        if (nextPanes.length < needed) {
          const baseCwd = latest.defaultCwd || latest.panes[0]?.cwd || "/";
          const extras: CliGroupPane[] = Array.from({ length: needed - nextPanes.length }, () => ({
            id: makeCliId("pane"),
            kind: "shell",
            cwd: baseCwd,
            workspaceIsolation: false,
          }));
          nextPanes = [...nextPanes, ...extras].slice(0, MAX_CLI_GROUP_PANES);
        }
        const layout = buildPresetLayout(
          preset,
          nextPanes.map((p) => p.id),
        );
        return {
          ...latest,
          panes: nextPanes,
          layout,
          zoomedPaneId: undefined,
        };
      });
    },
    [handleToggleZoom, onMutateGroup],
  );

  const handleModalConfirm = useCallback(
    async (
      input: PaneModalConfirmInput,
      options?: { forceWorktree?: boolean; requestOverride?: PaneModalRequest },
    ): Promise<{ deferredDirtyConfirm?: boolean }> => {
      const modal = options?.requestOverride ?? paneModal;
      if (!modal) return {};
      const groupId = groupRef.current.id;
      const paneId = modal.mode === "configure" ? modal.targetPaneId : makeCliId("pane");
      const existingBeforeEdit =
        modal.mode === "configure" ? groupRef.current.panes.find((p) => p.id === paneId) : undefined;
      const prevWorktreePath = existingBeforeEdit?.worktreePath?.trim() || undefined;
      const prevWorktreeBranch = existingBeforeEdit?.worktreeBranch?.trim() || undefined;
      const isSamePathReplacement = Boolean(
        modal.mode === "configure" &&
          input.createWorktree &&
          prevWorktreePath &&
          (normalizeCwdKey(input.cwd) === normalizeCwdKey(existingBeforeEdit?.cwd ?? "") ||
            isManagedUnregisteredWorktreePath(prevWorktreePath, groupId, paneId)),
      );

      let preKilledLive = false;
      if (isSamePathReplacement && existingBeforeEdit) {
        if (coordinator.isPaneLaunching(groupId, paneId)) {
          throw new Error(
            t(
              "written.cli.launchingReconfigBlocked",
              "该窗格正在启动中，请稍候启动完成后再修改运行配置。",
            ),
          );
        }
        const liveSession = sessionByPaneIdRef.current.get(paneId);
        if (liveSession && bridge) {
          try {
            await bridge.invoke("terminal.kill", { terminalId: liveSession.terminalId });
          } catch (err) {
            if (!isCliTerminalMissingError(err) && liveSession.status === "running") {
              throw err;
            }
          }
          onSessionKilled(liveSession.terminalId);
          preKilledLive = true;
        }
      }

      let newWorktree: { path: string; branch: string } | undefined;
      if (input.createWorktree && bridge) {
        try {
          const wt = await bridge.invoke<CliGroupCreateWorktreeResult>("cliGroups.createPaneWorktree", {
            cwd: input.cwd,
            groupId,
            paneId,
            ...(input.worktreeBranch ? { branch: input.worktreeBranch } : {}),
            ...(options?.forceWorktree ? { force: true } : {}),
          });
          newWorktree = { path: wt.path, branch: wt.branch };
        } catch (err) {
          if (!options?.forceWorktree) {
            const dirtyConflict = extractDirtyWorktreeConflict(err, prevWorktreePath || input.cwd);
            if (dirtyConflict) {
              setDirtyWorktreeDialog({ mode: "switch", path: dirtyConflict.path, request: modal, input });
              return { deferredDirtyConfirm: true };
            }
          }
          throw err;
        }
      }

      const rollbackNewDraftWorktree = async () => {
        if (!bridge || !newWorktree?.path) return;
        if (newWorktree.path !== prevWorktreePath) {
          await bridge
            .invoke("cliGroups.cleanupPaneWorktree", {
              groupId,
              paneId,
              path: newWorktree.path,
            })
            .catch(() => undefined);
          return;
        }
        if (
          existingBeforeEdit?.cwd &&
          prevWorktreeBranch &&
          (prevWorktreeBranch !== newWorktree.branch ||
            normalizeCwdKey(existingBeforeEdit.cwd) !== normalizeCwdKey(input.cwd))
        ) {
          await bridge
            .invoke("cliGroups.createPaneWorktree", {
              cwd: existingBeforeEdit.cwd,
              groupId,
              paneId,
              branch: prevWorktreeBranch,
            })
            .catch(() => undefined);
        }
      };

      if (modal.mode === "configure") {
        const existing = existingBeforeEdit;
        if (!existing) {
          await rollbackNewDraftWorktree();
          return {};
        }
        const liveSession = preKilledLive ? undefined : sessionByPaneIdRef.current.get(paneId);
        const nextPane = reconcileCliPaneEdit(existing, {
          id: paneId,
          kind: input.kind,
          title: input.title,
          cwd: input.cwd,
          identityRef: input.identityRef,
          workspaceIsolation: input.workspaceIsolation,
          newWorktree,
          clearWorktree: input.clearWorktree,
        });
        if (preKilledLive) {
          delete nextPane.lastTerminalId;
        }
        let outcome: Awaited<ReturnType<typeof applyCliPaneConfigureEdit>>;
        try {
          outcome = await applyCliPaneConfigureEdit({
            existing,
            liveSession,
            isLaunching: coordinator.isPaneLaunching(groupId, paneId),
            launchingErrorMessage: t(
              "written.cli.launchingReconfigBlocked",
              "该窗格正在启动中，请稍候启动完成后再修改运行配置。",
            ),
            nextPane,
            launchNow: input.launchNow,
            killTerminal: async (terminalId) => {
              if (bridge) {
                await bridge.invoke("terminal.kill", { terminalId });
              }
            },
            onSessionKilled,
            commitPane: async (paneToSave) => {
              let committedPane: CliGroupPane | null = null;
              const saved = await onMutateGroup(groupId, (current) => {
                if (!current.panes.some((p) => p.id === paneId)) return null;
                committedPane = paneToSave;
                return {
                  ...current,
                  panes: current.panes.map((p) => (p.id === paneId ? paneToSave : p)),
                };
              });
              return saved && committedPane ? committedPane : null;
            },
            launchPane: async (paneToLaunch) => {
              const started = await startPane(paneToLaunch, { resume: false });
              return Boolean(started);
            },
          });
        } catch (err) {
          await rollbackNewDraftWorktree();
          throw err;
        }
        if (!outcome.committed || !outcome.pane) {
          await rollbackNewDraftWorktree();
          return {};
        }
        focusPaneLocally(outcome.pane.id);
        const nextWtPath = outcome.pane.worktreePath?.trim() || undefined;
        if (prevWorktreePath && prevWorktreePath !== nextWtPath) {
          await cleanupDetachedWorktree(groupId, paneId, prevWorktreePath);
        }
        return {};
      }

      let resolvedPane: CliGroupPane | null = null;
      let maxPanesHit = false;
      let saved: CliGroup | null = null;
      try {
        saved = await onMutateGroup(groupId, (current) => {
          resolvedPane = reconcileCliPaneEdit(undefined, {
            id: paneId,
            kind: input.kind,
            title: input.title,
            cwd: input.cwd,
            identityRef: input.identityRef,
            workspaceIsolation: input.workspaceIsolation,
            newWorktree,
          });
          const nextGroup = appendPaneToGroup(current, resolvedPane, {
            targetPaneId: modal.targetPaneId,
            direction: modal.direction,
          });
          if (!nextGroup) {
            maxPanesHit = true;
            return null;
          }
          return nextGroup;
        });
      } catch (err) {
        await rollbackNewDraftWorktree();
        throw err;
      }
      if (maxPanesHit) {
        await rollbackNewDraftWorktree();
        toast.push({
          tone: "warn",
          text: t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
            max: MAX_CLI_GROUP_PANES,
          }),
        });
        return {};
      }
      if (!saved || !resolvedPane) {
        await rollbackNewDraftWorktree();
        return {};
      }
      setZoomedPaneIdState(undefined);
      focusPaneLocally((resolvedPane as CliGroupPane).id);
      if (input.launchNow) {
        await startPane(resolvedPane, { resume: false });
      }
      return {};
    },
    [bridge, cleanupDetachedWorktree, coordinator, focusPaneLocally, onMutateGroup, onSessionKilled, paneModal, startPane, toast],
  );

  const handleHostShortcut = useCallback(
    (action: TerminalHostShortcutAction): boolean => {
      if (!visible) return false;
      const current = groupRef.current;
      const focusId = activePaneIdRef.current || current.panes[0]?.id;
      if (action === "zoom") {
        handleToggleZoom(focusId);
        return true;
      }
      if (action === "split-right" || action === "split-down") {
        if (current.panes.length >= MAX_CLI_GROUP_PANES) {
          toast.push({
            tone: "warn",
            text: t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
              max: MAX_CLI_GROUP_PANES,
            }),
          });
          return true;
        }
        if (focusId) {
          setPaneModal({
            mode: "split",
            targetPaneId: focusId,
            direction: action === "split-right" ? "horizontal" : "vertical",
          });
        }
        return true;
      }
      if (action === "focus-prev" || action === "focus-next") {
        const nextId = cycleLayoutPaneId(
          current.layout,
          focusId,
          action === "focus-prev" ? -1 : 1,
        );
        if (nextId) {
          focusPaneLocally(nextId, { updateZoom: true });
        }
        return true;
      }
      return false;
    },
    [focusPaneLocally, handleToggleZoom, toast, visible],
  );

  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const action = matchTerminalHostShortcut(event.nativeEvent);
      if (action && handleHostShortcut(action)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [handleHostShortcut],
  );

  const startSplitDrag = useCallback(
    (
      event: ReactPointerEvent<HTMLDivElement>,
      splitId: string,
      direction: "horizontal" | "vertical",
    ) => {
      event.preventDefault();
      const gutter = event.currentTarget;
      const container = gutter.parentElement;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      gutter.setPointerCapture(event.pointerId);
      setDraggingSplitId(splitId);

      const computeRatio = (clientX: number, clientY: number) => {
        if (direction === "horizontal") {
          return rect.width > 0 ? clampCliSplitRatio((clientX - rect.left) / rect.width) : DEFAULT_CLI_SPLIT_RATIO;
        }
        return rect.height > 0 ? clampCliSplitRatio((clientY - rect.top) / rect.height) : DEFAULT_CLI_SPLIT_RATIO;
      };

      const onMove = (ev: PointerEvent) => {
        const nextRatio = computeRatio(ev.clientX, ev.clientY);
        setDraftLayout((prev) => updateLayoutSplitRatio(prev, splitId, nextRatio));
      };
      const onUp = () => {
        gutter.removeEventListener("pointermove", onMove);
        gutter.removeEventListener("pointerup", onUp);
        gutter.removeEventListener("pointercancel", onUp);
        setDraggingSplitId(null);
        const committedLayout = draftLayoutRef.current;
        void onMutateGroup(groupRef.current.id, (latest) => ({ ...latest, layout: committedLayout }));
      };
      gutter.addEventListener("pointermove", onMove);
      gutter.addEventListener("pointerup", onUp);
      gutter.addEventListener("pointercancel", onUp);
    },
    [onMutateGroup],
  );

  const resetSplitRatio = useCallback(
    (splitId: string) => {
      const next = updateLayoutSplitRatio(draftLayoutRef.current, splitId, DEFAULT_CLI_SPLIT_RATIO);
      setDraftLayout(next);
      void onMutateGroup(groupRef.current.id, (latest) => ({ ...latest, layout: next }));
    },
    [onMutateGroup],
  );

  const renderPane = (pane: CliGroupPane, hiddenByZoom: boolean) => {
    const session = sessionByPaneId.get(pane.id);
    const badge = deriveCliPaneRuntime(session);
    const label = resolvePaneLabel(pane);
    const isActive = activePaneId === pane.id;
    const isZoomed = zoomedPaneId === pane.id;
    const isLaunching = launchingPaneIds.has(pane.id);
    const canResume = paneCanResume(pane);
    const paneVisible = visible && !hiddenByZoom;
    const showTextActivityBadge =
      badge.activity === "awaiting-input" ||
      badge.activity === "exited" ||
      badge.activity === "starting";

    return (
      <article
        key={pane.id}
        className={`clig-pane${hiddenByZoom ? " clig-pane--hidden" : ""}`}
        data-pane-id={pane.id}
        data-pane-kind={pane.kind}
        data-pane-activity={badge.activity}
        data-active={isActive ? "true" : undefined}
        data-attention={badge.isErrorExit ? "error" : badge.activity === "awaiting-input" ? "warn" : undefined}
        onMouseDown={() => handleSelectPane(pane.id)}
      >
        <header className="clig-pane-head">
          <div className="clig-pane-head-left">
            <span
              className="clig-pane-dot"
              data-tone={badge.tone}
              title={paneActivityLabel(badge.activity)}
              aria-label={paneActivityLabel(badge.activity)}
            />
            <span className="clig-pane-title" title={label}>
              {label}
            </span>
            {showTextActivityBadge && (
              <span className="clig-pane-badge" data-tone={badge.tone}>
                {paneActivityLabel(badge.activity)}
              </span>
            )}
            {pane.kind === "shell" ? (
              <span className="clig-pane-badge clig-pane-kind-badge">
                {t("written.cli.kindShellShort", "终端")}
              </span>
            ) : (
              <CliPaneHarnessBadge
                pane={pane}
                session={session}
                identities={identities}
                toolsCatalog={toolsCatalog}
                open={openHarnessPaneId === pane.id}
                onOpenChange={(nextOpen) =>
                  setOpenHarnessPaneId((cur) => (nextOpen ? pane.id : cur === pane.id ? null : cur))
                }
              />
            )}
            {pane.worktreeBranch && (
              <span className="clig-pane-branch" title={pane.worktreeBranch}>
                <Icon name="branch" className="icon" />
                <span>{pane.worktreeBranch}</span>
              </span>
            )}
            {pane.workspaceIsolation && (
              <span className="clig-pane-badge">{t("written.cli.sandboxBadge", "沙箱")}</span>
            )}
          </div>

          <div className="clig-pane-actions">
            <button
              type="button"
              className="clig-pane-icon-btn"
              data-action="configure-pane"
              title={t("written.cli.configurePane", "配置窗格")}
              aria-label={t("written.cli.configurePane", "配置窗格")}
              onClick={(e) => {
                e.stopPropagation();
                setPaneModal({ mode: "configure", targetPaneId: pane.id, initialPane: pane });
              }}
            >
              <Icon name="settings" />
            </button>
            <button
              type="button"
              className="clig-pane-icon-btn"
              disabled={!canAddPane}
              title={
                canAddPane
                  ? t("written.cli.splitRightTip", "向右拆格 (⌘/Ctrl+Alt+D)")
                  : t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
                      max: MAX_CLI_GROUP_PANES,
                    })
              }
              aria-label={t("written.cli.splitRightTip", "向右拆格 (⌘/Ctrl+Alt+D)")}
              onClick={(e) => {
                e.stopPropagation();
                setPaneModal({ mode: "split", targetPaneId: pane.id, direction: "horizontal" });
              }}
            >
              <SplitRightIcon />
            </button>
            <button
              type="button"
              className="clig-pane-icon-btn"
              disabled={!canAddPane}
              title={
                canAddPane
                  ? t("written.cli.splitDownTip", "向下拆格 (⌘/Ctrl+Alt+Shift+D)")
                  : t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
                      max: MAX_CLI_GROUP_PANES,
                    })
              }
              aria-label={t("written.cli.splitDownTip", "向下拆格 (⌘/Ctrl+Alt+Shift+D)")}
              onClick={(e) => {
                e.stopPropagation();
                setPaneModal({ mode: "split", targetPaneId: pane.id, direction: "vertical" });
              }}
            >
              <SplitDownIcon />
            </button>
            <button
              type="button"
              className="clig-pane-icon-btn"
              title={
                isZoomed
                  ? t("written.cli.zoomOut", "还原原布局 (⌘/Ctrl+Alt+Enter)")
                  : t("written.cli.zoomIn", "放大此格 (⌘/Ctrl+Alt+Enter)")
              }
              aria-label={
                isZoomed
                  ? t("written.cli.zoomOut", "还原原布局 (⌘/Ctrl+Alt+Enter)")
                  : t("written.cli.zoomIn", "放大此格 (⌘/Ctrl+Alt+Enter)")
              }
              onClick={(e) => {
                e.stopPropagation();
                handleToggleZoom(pane.id);
              }}
            >
              <Icon name={isZoomed ? "minimize" : "maximize"} />
            </button>
            <button
              type="button"
              className="clig-pane-icon-btn"
              title={t("written.cli.popOutExternal", "迁出到外部终端")}
              aria-label={t("written.cli.popOutExternal", "迁出到外部终端")}
              onClick={(e) => {
                e.stopPropagation();
                void openPaneExternally(pane);
              }}
            >
              <Icon name="external" />
            </button>
            <button
              type="button"
              className="clig-pane-icon-btn"
              data-danger="true"
              title={t("written.cli.closePane", "关掉这格")}
              aria-label={t("written.cli.closePane", "关掉这格")}
              onClick={(e) => {
                e.stopPropagation();
                requestClosePane(pane);
              }}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>

        <div className="clig-pane-body">
          {session ? (
            <div className="clig-pane-term-wrap">
              <EmbeddedTerminalView
                terminalId={session.terminalId}
                title={label}
                visible={paneVisible}
                focused={isActive}
                focusNonce={isActive ? focusNonce : 0}
                hideHeader
                scrollback={2000}
                onHostShortcut={handleHostShortcut}
                className="clig-pane-term"
              />
              {badge.isExited && (
                <div className="clig-exited-bar" data-error={badge.isErrorExit ? "true" : undefined} role="status">
                  <span>
                    {session.signal
                      ? t("written.cli.exitedSignal", "已终止（{signal}）", { signal: session.signal })
                      : t("written.cli.exitedCode", "已退出（退出码 {code}）", { code: session.exitCode ?? 0 })}
                  </span>
                  <div className="clig-exited-actions">
                    {canResume && (
                      <Button
                        size="small"
                        variant="primary"
                        busy={isLaunching}
                        onClick={() => void startPane(pane, { resume: true })}
                      >
                        {t("written.cli.resumeSession", "续接上次会话")}
                      </Button>
                    )}
                    <Button
                      size="small"
                      variant={canResume ? "quiet" : "primary"}
                      busy={isLaunching}
                      onClick={() => void startPane(pane, { resume: false })}
                    >
                      <Icon name="refresh" />
                      <span>{t("written.cli.rerunPane", "一键重跑")}</span>
                    </Button>
                    <Button size="small" variant="quiet" onClick={() => requestClosePane(pane)}>
                      {t("written.cli.closePane", "关掉这格")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="clig-skeleton">
              <div className="clig-skeleton-meta">
                <div className="clig-skeleton-title-row">
                  <div className="clig-skeleton-title">{label}</div>
                </div>
                {pane.worktreeBranch && (
                  <div className="clig-skeleton-branch" title={pane.worktreeBranch}>
                    <Icon name="branch" className="icon" />
                    <span>
                      {t("written.cli.worktreeBranchBadge", "Worktree · {branch}", {
                        branch: pane.worktreeBranch,
                      })}
                    </span>
                  </div>
                )}
                {(() => {
                  const cwdShort = shortCwdLabel(pane.cwd) || pane.cwd;
                  return cwdShort && cwdShort !== label ? (
                    <div className="clig-skeleton-cwd" title={pane.cwd}>
                      {cwdShort}
                    </div>
                  ) : null;
                })()}
              </div>
              <div className="clig-skeleton-actions">
                {canResume && (
                  <Button
                    size="small"
                    variant="primary"
                    busy={isLaunching}
                    onClick={() => void startPane(pane, { resume: true })}
                  >
                    <Icon name="play" />
                    <span>{t("written.cli.resumeSession", "续接上次会话")}</span>
                  </Button>
                )}
                <Button
                  size="small"
                  variant={canResume ? "quiet" : "primary"}
                  busy={isLaunching}
                  onClick={() => void startPane(pane, { resume: false })}
                >
                  <Icon name="terminal" />
                  <span>{t("written.cli.startPane", "启动此格")}</span>
                </Button>
                {pane.kind === "shell" && (
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() =>
                      setPaneModal({ mode: "configure", targetPaneId: pane.id, initialPane: pane })
                    }
                  >
                    <Icon name="settings" />
                    <span>{t("written.cli.switchToTuiOrConfig", "切换为 AI CLI")}</span>
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </article>
    );
  };

  // B12: Always keep the exact split tree mounted across Zoom toggles so xterm instances never unmount/remount.
  const renderSplitTree = (node: CliGroupLayoutNode): ReactNode => {
    if (node.type === "leaf") {
      const pane = paneById.get(node.paneId);
      if (!pane) return null;
      return renderPane(pane, Boolean(zoomedPaneId && zoomedPaneId !== pane.id));
    }
    const firstPercent = `${(node.ratio * 100).toFixed(2)}%`;
    const secondPercent = `${((1 - node.ratio) * 100).toFixed(2)}%`;
    const firstHasZoomed = Boolean(zoomedPaneId && layoutContainsPane(node.first, zoomedPaneId));
    const secondHasZoomed = Boolean(zoomedPaneId && layoutContainsPane(node.second, zoomedPaneId));
    return (
      <div
        key={node.id}
        className={`clig-split clig-split--${node.direction}`}
        data-split-id={node.id}
        data-zoom-active={zoomedPaneId ? "true" : undefined}
      >
        <div
          className="clig-split-branch"
          data-has-zoomed={firstHasZoomed ? "true" : undefined}
          data-zoom-hidden={zoomedPaneId && !firstHasZoomed ? "true" : undefined}
          style={{ flexBasis: firstPercent, flexGrow: node.ratio, flexShrink: 1 }}
        >
          {renderSplitTree(node.first)}
        </div>
        <div
          className={`clig-gutter clig-gutter--${node.direction}`}
          data-zoom-hidden={zoomedPaneId ? "true" : undefined}
          role="separator"
          aria-orientation={node.direction === "horizontal" ? "vertical" : "horizontal"}
          data-dragging={draggingSplitId === node.id ? "true" : undefined}
          title={t("written.cli.resetRatioTip", "拖拽调整分屏比例，双击还原 50/50")}
          onPointerDown={(e) => startSplitDrag(e, node.id, node.direction)}
          onDoubleClick={() => resetSplitRatio(node.id)}
        />
        <div
          className="clig-split-branch"
          data-has-zoomed={secondHasZoomed ? "true" : undefined}
          data-zoom-hidden={zoomedPaneId && !secondHasZoomed ? "true" : undefined}
          style={{ flexBasis: secondPercent, flexGrow: 1 - node.ratio, flexShrink: 1 }}
        >
          {renderSplitTree(node.second)}
        </div>
      </div>
    );
  };

  const statusPillTone =
    runtimeSummary.errorExitCount > 0
      ? "error"
      : runtimeSummary.awaitingCount > 0
        ? "warn"
        : runtimeSummary.activeCount > 0
          ? "working"
          : runtimeSummary.runningCount > 0
            ? "ok"
            : "idle";

  const activePresetId: CliGroupLayoutPreset | null = zoomedPaneId
    ? "single"
    : group.panes.length === 1
      ? "single"
      : group.panes.length === 2 && draftLayout.type === "split"
        ? draftLayout.direction === "horizontal"
          ? "columns-2"
          : "rows-2"
        : group.panes.length === 4
          ? "grid-4"
          : null;

  return (
    <section
      ref={workspaceRef}
      className="clig-workspace"
      data-cli-group-id={group.id}
      onKeyDown={handleContainerKeyDown}
    >
      <header className="clig-header">
        <div className="clig-header-left">
          {onBack && (
            <Button size="small" variant="quiet" onClick={onBack} aria-label={t("written.action.back", "返回")}>
              <Icon name="chevron-left" />
            </Button>
          )}
          <div className="clig-header-meta">
            <div className="clig-title-row">
              <Icon name="terminal" />
              <h2 className="clig-title" title={group.name}>
                {group.name}
              </h2>
              <span
                className="clig-status-pill"
                data-tone={statusPillTone}
                title={t(
                  "written.cli.shortcutTooltip",
                  "共 {total} / {max} 个窗格 · 快捷键：⌘/Ctrl+Alt+Enter 放大、⌘/Ctrl+Alt+D/Shift+D 拆格、⌘/Ctrl+Alt+[/] 切格",
                  { total: group.panes.length, max: MAX_CLI_GROUP_PANES },
                )}
              >
                {t("written.sidebar.cliSummaryRunning", "{running}/{total} 格运行中", {
                  running: runtimeSummary.runningCount,
                  total: group.panes.length,
                })}
              </span>
            </div>
            {group.defaultCwd && (
              <span className="clig-cwd-pill" title={group.defaultCwd}>
                <Icon name="folder" className="icon" />
                <span>{shortCwdLabel(group.defaultCwd) || group.defaultCwd}</span>
              </span>
            )}
          </div>
        </div>

        <div className="clig-header-actions">
          {embeddedSupported && (
            <div className="clig-preset-strip" role="group" aria-label={t("written.cli.layoutPresetLabel", "布局")}>
              {(
                [
                  ["single", t("written.cli.presetSingle", "单格")],
                  ["columns-2", t("written.cli.presetCols2", "双列")],
                  ["rows-2", t("written.cli.presetRows2", "双行")],
                  ["grid-4", t("written.cli.presetGrid4", "四宫格")],
                ] as const
              ).map(([presetId, label]) => (
                <button
                  key={presetId}
                  type="button"
                  className="clig-preset-btn"
                  data-active={activePresetId === presetId ? "true" : undefined}
                  onClick={() => void handleApplyPreset(presetId)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          <Button
            size="small"
            variant="primary"
            busy={launchingAll}
            title={t("written.cli.launchAllTip", "启动组内所有未运行的窗格（AI 格有上次会话时自动续接）")}
            onClick={() => void handleLaunchAll()}
          >
            <Icon name="play" />
            <span>
              {embeddedSupported
                ? t("written.cli.launchAll", "全组拉起")
                : t("written.cli.windowsLaunchAll", "一键整组唤起外部终端")}
            </span>
          </Button>

          <Button
            size="small"
            variant="quiet"
            disabled={!canAddPane}
            title={
              canAddPane
                ? t("written.cli.addPaneTip", "新增窗格 (⌘/Ctrl+Alt+D)")
                : t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
                    max: MAX_CLI_GROUP_PANES,
                  })
            }
            onClick={() =>
              setPaneModal({
                mode: "add",
                targetPaneId: activePaneId || group.panes[0]!.id,
                direction: "horizontal",
              })
            }
          >
            <Icon name="plus" />
            <span>{t("written.cli.addPane", "新增窗格")}</span>
          </Button>

          <Button
            size="small"
            variant="quiet"
            title={t("written.cli.renameTitle", "重命名 CLI 组")}
            aria-label={t("written.cli.renameTitle", "重命名 CLI 组")}
            onClick={() => onRenameGroup(group)}
          >
            <Icon name="edit" />
          </Button>

          <Button
            size="small"
            variant="quiet"
            title={t("written.action.delete", "删除")}
            aria-label={t("written.action.delete", "删除")}
            onClick={() => onDeleteGroup(group)}
          >
            <Icon name="trash" />
          </Button>
        </div>
      </header>

      {embeddedSupported && zoomedPaneId && (
        <div className="clig-zoom-banner" role="status">
          <span>{t("written.cli.zoomBanner", "已放大当前窗格，其余窗格仍在后台运行")}</span>
          <Button size="small" variant="quiet" onClick={() => handleToggleZoom(zoomedPaneId)}>
            <Icon name="minimize" />
            <span>{t("written.cli.zoomOut", "还原原布局")}</span>
          </Button>
        </div>
      )}

      {!embeddedSupported ? (
        <div className="clig-win-wrap">
          <div className="clig-win-banner">
            <div>
              <div className="clig-skeleton-title">
                {t("written.cli.windowsBannerTitle", "当前平台使用外部终端模式")}
              </div>
              <div className="clig-check-hint">
                {t(
                  "written.cli.windowsBannerText",
                  "Windows 暂不提供内置终端；你可以单格或一键整组在系统外部终端中启动以下窗格。",
                )}
              </div>
            </div>
            <Button variant="primary" busy={launchingAll} onClick={() => void handleLaunchAll()}>
              <Icon name="external" />
              <span>{t("written.cli.windowsLaunchAll", "一键整组唤起外部终端")}</span>
            </Button>
          </div>
          <div className="clig-win-grid">
            {group.panes.map((pane) => {
              const cardLabel = resolvePaneLabel(pane);
              const cardCwd = shortCwdLabel(pane.cwd) || pane.cwd;
              const isCardActive = pane.id === activePaneId;
              return (
              <div
                key={pane.id}
                className="clig-win-card"
                data-pane-id={pane.id}
                data-active={isCardActive ? "true" : undefined}
                onMouseDown={() => handleSelectPane(pane.id)}
              >
                <div className="clig-title-row">
                  <Icon name="terminal" />
                  <span className="clig-pane-title">{cardLabel}</span>
                  {pane.kind === "shell" ? (
                    <span className="clig-pane-badge">
                      {t("written.cli.kindShellShort", "终端")}
                    </span>
                  ) : (
                    <CliPaneHarnessBadge
                      pane={pane}
                      identities={identities}
                      toolsCatalog={toolsCatalog}
                      open={openHarnessPaneId === pane.id}
                      onOpenChange={(nextOpen) =>
                        setOpenHarnessPaneId((cur) => (nextOpen ? pane.id : cur === pane.id ? null : cur))
                      }
                    />
                  )}
                </div>
                {pane.worktreeBranch && (
                  <span className="clig-pane-branch" title={pane.worktreeBranch}>
                    <Icon name="branch" className="icon" />
                    <span>{pane.worktreeBranch}</span>
                  </span>
                )}
                {cardCwd && cardCwd !== cardLabel && (
                  <div className="clig-skeleton-cwd" title={pane.cwd}>
                    {cardCwd}
                  </div>
                )}
                <div className="clig-skeleton-actions">
                  <Button size="small" variant="primary" onClick={() => void openPaneExternally(pane)}>
                    <Icon name="external" />
                    <span>{t("written.cli.windowsLaunchOne", "外部终端打开")}</span>
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() =>
                      setPaneModal({ mode: "configure", targetPaneId: pane.id, initialPane: pane })
                    }
                  >
                    {t("written.cli.configurePane", "配置窗格")}
                  </Button>
                </div>
              </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="clig-canvas-scroll">
          <div className="clig-canvas-stage" data-zoomed={zoomedPaneId ? "true" : undefined}>
            {renderSplitTree(draftLayout)}
          </div>
        </div>
      )}

      <CliPaneConfigDialog
        request={paneModal}
        group={group}
        liveSession={paneModal?.mode === "configure" ? sessionByPaneId.get(paneModal.targetPaneId) : undefined}
        identities={identities}
        adapterCapabilities={adapterCapabilities}
        onClose={() => setPaneModal(null)}
        onConfirm={handleModalConfirm}
      />

      <ConfirmDialog
        open={Boolean(closePaneConfirm)}
        title={t("written.cli.confirmClosePaneTitle", "关闭运行中的窗格？")}
        text={
          closePaneConfirm
            ? t(
                "written.cli.confirmClosePaneText",
                "窗格「{title}」仍在运行，关闭将终止其终端进程并移除该格布局。",
                { title: resolvePaneLabel(closePaneConfirm.pane) },
              )
            : ""
        }
        confirmLabel={t("written.cli.confirmClosePaneBtn", "终止并关闭")}
        cancelLabel={t("written.action.cancel", "取消")}
        danger
        onCancel={() => setClosePaneConfirm(null)}
        onConfirm={() => {
          const target = closePaneConfirm;
          setClosePaneConfirm(null);
          if (target) void executeClosePane(target.pane, target.session);
        }}
      />

      <DirtyWorktreeConfirmDialog
        open={Boolean(dirtyWorktreeDialog)}
        mode={dirtyWorktreeDialog?.mode ?? "cleanup"}
        paths={dirtyWorktreeDialog ? [dirtyWorktreeDialog.path] : []}
        busy={forcingDirtyWorktree}
        onCancel={() => setDirtyWorktreeDialog(null)}
        onConfirm={() => {
          const target = dirtyWorktreeDialog;
          if (!target || forcingDirtyWorktree) return;
          setForcingDirtyWorktree(true);
          if (target.mode === "cleanup") {
            if (!bridge) {
              setForcingDirtyWorktree(false);
              setDirtyWorktreeDialog(null);
              return;
            }
            void bridge
              .invoke<CliGroupCleanupWorktreeResult>("cliGroups.cleanupPaneWorktree", {
                groupId: target.groupId,
                paneId: target.paneId,
                path: target.path,
                force: true,
              })
              .catch((err) => {
                toast.push({ tone: "error", text: formatVortexError(err) });
              })
              .finally(() => {
                setForcingDirtyWorktree(false);
                setDirtyWorktreeDialog(null);
              });
            return;
          }
          void handleModalConfirm(target.input, {
            forceWorktree: true,
            requestOverride: target.request,
          })
            .then(() => {
              setDirtyWorktreeDialog(null);
              setPaneModal(null);
            })
            .catch((err) => {
              toast.push({ tone: "error", text: formatVortexError(err) });
              setDirtyWorktreeDialog(null);
            })
            .finally(() => {
              setForcingDirtyWorktree(false);
            });
        }}
      />
    </section>
  );
}
