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
  type OpenTuiResult,
  type TerminalAppsResult,
  type TerminalExitEvent,
  type TerminalSessionInfo,
} from "@hikoo-core/ai-law-contracts";
import {
  Button,
  ConfirmDialog,
  DirectoryPickerField,
  Field,
  IdentitySelect,
  LightDialog,
  formatVortexError,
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
  buildPresetLayout,
  clampCliSplitRatio,
  collectLayoutPaneIds,
  cycleLayoutPaneId,
  deriveCliPaneRuntime,
  makeCliId,
  matchSessionForPane,
  presetPaneCount,
  removePaneFromGroup,
  shortCwdLabel,
  summarizeCliGroupRuntime,
  updateLayoutSplitRatio,
  type CliGroupLayoutPreset,
} from "./cli-group-layout.js";
import {
  Icon,
  resolveMemberIdentity,
  shortNativeId,
  type AdapterCapabilitiesMap,
  type CliGroup,
  type CliGroupCreateWorktreeResult,
  type CliGroupGitInspectResult,
  type CliGroupLayoutNode,
  type CliGroupPane,
  type CliGroupPaneKind,
  type StandardIdentityItem,
  type WorkspaceItem,
} from "./types.js";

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

function encodeIdentityOptionId(ref?: CoreIdentityRef): string {
  if (!ref) return "";
  if (ref.identity) return `identity:${ref.identity}`;
  if (ref.harness) return `harness:${ref.harness}`;
  return "";
}

function decodeIdentityOptionId(value: string): CoreIdentityRef | undefined {
  if (value.startsWith("identity:") && value.length > 9) return { identity: value.slice(9) };
  if (value.startsWith("harness:") && value.length > 8) return { harness: value.slice(8) };
  return undefined;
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
  const [firstKind, setFirstKind] = useState<CliGroupPaneKind>("tui");
  const [identityId, setIdentityId] = useState("");
  const [workspaceIsolation, setWorkspaceIsolation] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setCwd(defaultWorkspaceCwd(workspaces));
    setPreset("columns-2");
    setFirstKind(tuiOptions.length > 0 ? "tui" : "shell");
    setIdentityId(tuiOptions[0]?.id ?? "");
    setWorkspaceIsolation(false);
    setSaving(false);
  }, [open, workspaces, tuiOptions]);

  const handleSubmit = async (autoLaunch: boolean) => {
    if (saving) return;
    const trimmedCwd = cwd.trim();
    if (!trimmedCwd) {
      toast.push({ tone: "warn", text: t("written.cli.cwdPh", "输入或选择本地目录路径") });
      return;
    }
    const count = presetPaneCount(preset);
    const now = new Date().toISOString();
    const groupId = makeCliId("cli");
    const firstRef = firstKind === "tui" ? decodeIdentityOptionId(identityId) : undefined;
    const panes: CliGroupPane[] = Array.from({ length: count }, (_, idx) => {
      const useTui = idx === 0 && firstKind === "tui" && Boolean(firstRef);
      return {
        id: makeCliId("pane"),
        kind: useTui ? "tui" : "shell",
        cwd: trimmedCwd,
        ...(useTui && firstRef ? { identityRef: firstRef } : {}),
        workspaceIsolation,
      };
    });
    const layout = buildPresetLayout(
      preset,
      panes.map((p) => p.id),
    );
    const fallbackName = shortCwdLabel(trimmedCwd) || t("written.cli.quickGroupName", "快速终端组");
    const nextGroup = sanitizeCliGroupForSave({
      id: groupId,
      name: name.trim() || fallbackName,
      defaultCwd: trimmedCwd,
      layout,
      panes,
      activePaneId: panes[0]!.id,
      createdAt: now,
      updatedAt: now,
    });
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

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      busy={saving}
      size="md"
      title={t("written.cli.newGroupTitle", "新建 CLI 组")}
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

        <Field label={t("written.cli.defaultCwdLabel", "默认工作目录")}>
          <DirectoryPickerField
            value={cwd}
            onChange={setCwd}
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
                onClick={() => setPreset(id)}
                disabled={saving}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>

        <Field label={t("written.cli.firstPaneKind", "首格类型")}>
          <div className="clig-seg-row">
            <button
              type="button"
              className="clig-seg-btn"
              data-active={firstKind === "tui" ? "true" : undefined}
              onClick={() => setFirstKind("tui")}
              disabled={saving}
            >
              {t("written.cli.kindTui", "AI 身份 CLI")}
            </button>
            <button
              type="button"
              className="clig-seg-btn"
              data-active={firstKind === "shell" ? "true" : undefined}
              onClick={() => setFirstKind("shell")}
              disabled={saving}
            >
              {t("written.cli.kindShell", "普通终端 (Shell)")}
            </button>
          </div>
        </Field>

        {firstKind === "tui" && (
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

        <label className="clig-check-row">
          <input
            type="checkbox"
            checked={workspaceIsolation}
            onChange={(e) => setWorkspaceIsolation(e.target.checked)}
            disabled={saving}
          />
          <span>{t("written.cli.sandboxToggle", "启用工作区写边界沙箱（默认关闭，与多身份权限一致）")}</span>
        </label>

        <div className="clig-dialog-actions">
          <Button variant="quiet" onClick={onClose} disabled={saving}>
            {t("written.action.cancel", "取消")}
          </Button>
          <Button onClick={() => void handleSubmit(false)} disabled={saving}>
            {t("written.cli.createOnly", "仅建骨架")}
          </Button>
          <Button variant="primary" busy={saving} onClick={() => void handleSubmit(true)}>
            {t("written.cli.createAndLaunch", "创建并启动")}
          </Button>
        </div>
      </div>
    </LightDialog>
  );
}

/* ---------- Add / Split / Configure Pane Dialog ---------------------------- */

interface PaneModalRequest {
  mode: "split" | "configure";
  targetPaneId: string;
  direction?: "horizontal" | "vertical";
  initialPane?: CliGroupPane;
}

function CliPaneConfigDialog({
  request,
  group,
  identities,
  adapterCapabilities,
  onClose,
  onConfirm,
}: {
  request: PaneModalRequest | null;
  group: CliGroup;
  identities: readonly StandardIdentityItem[];
  adapterCapabilities?: AdapterCapabilitiesMap;
  onClose: () => void;
  onConfirm: (input: {
    kind: CliGroupPaneKind;
    title?: string;
    cwd: string;
    identityRef?: CoreIdentityRef;
    workspaceIsolation: boolean;
    createWorktree: boolean;
    worktreeBranch?: string;
    launchNow: boolean;
  }) => Promise<void>;
}) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const tuiOptions = useMemo(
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

  useEffect(() => {
    if (!request) return;
    const basePane = request.initialPane;
    const nextKind: CliGroupPaneKind =
      basePane?.kind ?? (tuiOptions.length > 0 ? "tui" : "shell");
    setKind(nextKind);
    setTitle(basePane?.title ?? "");
    setCwd(basePane?.cwd || group.defaultCwd || "");
    setIdentityId(encodeIdentityOptionId(basePane?.identityRef) || tuiOptions[0]?.id || "");
    setWorkspaceIsolation(Boolean(basePane?.workspaceIsolation));
    setCreateWorktree(false);
    setWorktreeBranch("");
    setGitInfo(null);
    setSaving(false);
  }, [request, group.defaultCwd, tuiOptions]);

  useEffect(() => {
    if (!request || !bridge) return;
    const trimmed = cwd.trim();
    if (!isAbsolutePathLike(trimmed)) {
      setGitInfo(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void bridge
        .invoke<CliGroupGitInspectResult>("cliGroups.inspectGitCwd", { cwd: trimmed })
        .then((res) => {
          if (!cancelled) setGitInfo(res ?? null);
        })
        .catch(() => {
          if (!cancelled) setGitInfo(null);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bridge, cwd, request]);

  const handleConfirm = async (launchNow: boolean) => {
    if (!request || saving) return;
    const trimmedCwd = cwd.trim();
    if (!trimmedCwd) {
      toast.push({ tone: "warn", text: t("written.cli.cwdPh", "输入或选择本地目录路径") });
      return;
    }
    const ref = kind === "tui" ? decodeIdentityOptionId(identityId) : undefined;
    if (kind === "tui" && !ref) {
      toast.push({ tone: "warn", text: t("written.cli.identityLabel", "选择 AI 身份") });
      return;
    }
    setSaving(true);
    try {
      await onConfirm({
        kind,
        title: title.trim() || undefined,
        cwd: trimmedCwd,
        identityRef: ref,
        workspaceIsolation,
        createWorktree: Boolean(gitInfo?.isGitRepo && createWorktree),
        worktreeBranch: worktreeBranch.trim() || undefined,
        launchNow,
      });
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSaving(false);
    }
  };

  const dialogTitle =
    request?.mode === "configure"
      ? t("written.cli.configurePane", "配置窗格")
      : request?.direction === "vertical"
        ? t("written.cli.splitDown", "向下拆格")
        : t("written.cli.splitRight", "向右拆格");

  return (
    <LightDialog
      open={Boolean(request)}
      onClose={onClose}
      busy={saving}
      size="md"
      title={dialogTitle}
    >
      <div className="clig-dialog-form">
        <Field label={t("written.cli.firstPaneKind", "窗格类型")}>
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

        <Field label={t("written.cli.defaultCwdLabel", "工作目录")}>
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

        {gitInfo?.isGitRepo && (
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
                  {t("written.cli.worktreeRepoHint", "检测到 Git 仓库：{repo}（当前分支 {branch}）", {
                    repo: gitInfo.repoName || shortCwdLabel(gitInfo.gitRoot),
                    branch: gitInfo.currentBranch || "HEAD",
                  })}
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
          <span>{t("written.cli.sandboxToggle", "启用工作区写边界沙箱（默认关闭，与多身份权限一致）")}</span>
        </label>

        <div className="clig-dialog-actions">
          <Button variant="quiet" onClick={onClose} disabled={saving}>
            {t("written.action.cancel", "取消")}
          </Button>
          <Button onClick={() => void handleConfirm(false)} disabled={saving}>
            {t("written.cli.createOnly", "仅保存")}
          </Button>
          <Button variant="primary" busy={saving} onClick={() => void handleConfirm(true)}>
            {t("written.cli.createAndLaunch", "保存并启动")}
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
  adapterCapabilities?: AdapterCapabilitiesMap;
  visible: boolean;
  onBack?: () => void;
  onSaveGroup: (next: CliGroup) => Promise<CliGroup | null>;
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
  adapterCapabilities,
  visible,
  onBack,
  onSaveGroup,
  onDeleteGroup,
  onRenameGroup,
  onSessionStarted,
  onSessionKilled,
  onStatus,
}: CliGroupWorkspaceViewProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const [draftLayout, setDraftLayout] = useState<CliGroupLayoutNode>(group.layout);
  const [draggingSplitId, setDraggingSplitId] = useState<string | null>(null);
  const [paneModal, setPaneModal] = useState<PaneModalRequest | null>(null);
  const [launchingPaneIds, setLaunchingPaneIds] = useState<ReadonlySet<string>>(() => new Set());
  const [launchingAll, setLaunchingAll] = useState(false);
  const [closePaneConfirm, setClosePaneConfirm] = useState<{ pane: CliGroupPane; session: TerminalSessionInfo } | null>(null);
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() => {
    const plat = typeof navigator !== "undefined" ? navigator.platform.toLowerCase() : "";
    if (plat.includes("win")) return false;
    return supportsEmbeddedTerminal(plat.includes("mac") ? "darwin" : "linux");
  });

  const groupRef = useRef(group);
  groupRef.current = group;
  const draftLayoutRef = useRef(draftLayout);
  draftLayoutRef.current = draftLayout;

  useEffect(() => {
    if (!draggingSplitId) {
      setDraftLayout(group.layout);
    }
  }, [group.layout, draggingSplitId]);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    void bridge
      .invoke<TerminalAppsResult>("locations.terminalApps", {})
      .then((res) => {
        if (!cancelled && typeof res?.embeddedSupported === "boolean") {
          setEmbeddedSupported(res.embeddedSupported);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  const paneById = useMemo(() => new Map(group.panes.map((p) => [p.id, p])), [group.panes]);
  const sessionByPaneId = useMemo(() => {
    const map = new Map<string, TerminalSessionInfo>();
    for (const pane of group.panes) {
      const s = matchSessionForPane(group.id, pane, sessions);
      if (s) map.set(pane.id, s);
    }
    return map;
  }, [group.id, group.panes, sessions]);

  const runtimeSummary = useMemo(
    () => summarizeCliGroupRuntime(group, sessions),
    [group, sessions],
  );

  const activePaneId =
    (group.activePaneId && paneById.has(group.activePaneId) ? group.activePaneId : group.panes[0]?.id) ?? "";
  const zoomedPaneId =
    group.zoomedPaneId && paneById.has(group.zoomedPaneId) ? group.zoomedPaneId : undefined;
  const canAddPane = group.panes.length < MAX_CLI_GROUP_PANES;

  const persistGroup = useCallback(
    async (next: CliGroup): Promise<CliGroup | null> => {
      const sanitized = sanitizeCliGroupForSave(next);
      return onSaveGroup(sanitized);
    },
    [onSaveGroup],
  );

  const resolvePaneLabel = useCallback(
    (pane: CliGroupPane) => {
      if (pane.title?.trim()) return pane.title.trim();
      if (pane.kind === "tui" && pane.identityRef) {
        const matched = resolveMemberIdentity(pane.identityRef, identities);
        if (matched?.name) return matched.name;
        return pane.identityRef.identity || pane.identityRef.harness || "AI CLI";
      }
      return shortCwdLabel(pane.worktreePath || pane.cwd) || "Shell";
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

  const startPane = useCallback(
    async (pane: CliGroupPane, options?: { resume?: boolean; latestGroup?: CliGroup }): Promise<CliGroup | null> => {
      if (!bridge) return null;
      const effectiveCwd = pane.worktreePath?.trim() || pane.cwd.trim() || groupRef.current.defaultCwd?.trim() || "";
      setLaunchingPaneIds((prev) => new Set(prev).add(pane.id));
      try {
        let openedSession: TerminalSessionInfo;
        let nextNativeSessionId = pane.lastNativeSessionId;
        let nextRecordId = pane.lastRecordId;
        if (pane.kind === "tui" && pane.identityRef) {
          const ref = cleanIdentityRef(pane.identityRef);
          if (!ref) throw new Error(t("written.cli.identityLabel", "选择 AI 身份"));
          const res = await bridge.invoke<OpenTuiResult>("sessions.openTui", {
            surface: "workbench",
            ...ref,
            cwd: effectiveCwd,
            ...(options?.resume && pane.lastNativeSessionId ? { nativeSessionId: pane.lastNativeSessionId } : {}),
            workspaceIsolation: Boolean(pane.workspaceIsolation),
            cliGroupId: groupRef.current.id,
            cliPaneId: pane.id,
          });
          openedSession = res.session;
          if (res.nativeSessionId) nextNativeSessionId = res.nativeSessionId;
          if (res.session.meta?.recordId) nextRecordId = res.session.meta.recordId;
        } else {
          const res = await bridge.invoke<{ session: TerminalSessionInfo }>("terminal.open", {
            surface: "workbench",
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(pane.title?.trim() ? { title: pane.title.trim() } : {}),
            workspaceIsolation: Boolean(pane.workspaceIsolation),
            cliGroupId: groupRef.current.id,
            cliPaneId: pane.id,
          });
          openedSession = res.session;
        }
        onSessionStarted(openedSession);
        const base = options?.latestGroup ?? groupRef.current;
        const nextGroup: CliGroup = {
          ...base,
          activePaneId: pane.id,
          panes: base.panes.map((p) =>
            p.id === pane.id
              ? {
                  ...p,
                  lastTerminalId: openedSession.terminalId,
                  ...(nextNativeSessionId ? { lastNativeSessionId: nextNativeSessionId } : {}),
                  ...(nextRecordId ? { lastRecordId: nextRecordId } : {}),
                }
              : p,
          ),
        };
        return await persistGroup(nextGroup);
      } catch (err) {
        const msg = formatVortexError(err);
        onStatus(msg, true);
        toast.push({ tone: "error", text: msg });
        return null;
      } finally {
        setLaunchingPaneIds((prev) => {
          if (!prev.has(pane.id)) return prev;
          const next = new Set(prev);
          next.delete(pane.id);
          return next;
        });
      }
    },
    [bridge, onSessionStarted, onStatus, persistGroup, toast],
  );

  const openPaneExternally = useCallback(
    async (pane: CliGroupPane) => {
      if (!bridge) return;
      const liveSession = sessionByPaneId.get(pane.id);
      const effectiveCwd = pane.worktreePath?.trim() || pane.cwd.trim() || group.defaultCwd?.trim() || "";
      try {
        if (pane.kind === "tui" && pane.identityRef) {
          const ref = cleanIdentityRef(pane.identityRef);
          if (liveSession && liveSession.status === "running") {
            await bridge.invoke("sessions.openTuiExternal", {
              terminalId: liveSession.terminalId,
              terminalApp: "auto",
              workspaceIsolation: Boolean(pane.workspaceIsolation),
            });
          } else if (ref) {
            await bridge.invoke("sessions.openTuiExternal", {
              ...ref,
              cwd: effectiveCwd,
              ...(pane.lastNativeSessionId && paneCanResume(pane) ? { nativeSessionId: pane.lastNativeSessionId } : {}),
              workspaceIsolation: Boolean(pane.workspaceIsolation),
              terminalApp: "auto",
            });
          }
        } else {
          await bridge.invoke(
            "terminal.openExternal",
            liveSession ? { terminalId: liveSession.terminalId } : { cwd: effectiveCwd || undefined },
          );
        }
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
    [bridge, group.defaultCwd, onStatus, paneCanResume, sessionByPaneId, toast],
  );

  const handleLaunchAll = useCallback(async () => {
    if (launchingAll || !bridge) return;
    setLaunchingAll(true);
    try {
      if (!embeddedSupported) {
        for (const pane of groupRef.current.panes) {
          await openPaneExternally(pane);
        }
        return;
      }
      let current = groupRef.current;
      for (const pane of current.panes) {
        const live = matchSessionForPane(current.id, pane, sessions);
        if (live && live.status === "running") continue;
        const saved = await startPane(pane, {
          resume: paneCanResume(pane),
          latestGroup: current,
        });
        if (saved) current = saved;
      }
    } finally {
      setLaunchingAll(false);
    }
  }, [bridge, embeddedSupported, launchingAll, openPaneExternally, paneCanResume, sessions, startPane]);

  const handleSelectPane = useCallback(
    (paneId: string) => {
      if (groupRef.current.activePaneId === paneId) return;
      void persistGroup({ ...groupRef.current, activePaneId: paneId });
    },
    [persistGroup],
  );

  const handleToggleZoom = useCallback(
    (paneId?: string) => {
      const current = groupRef.current;
      const target = paneId || current.activePaneId || current.panes[0]?.id;
      if (!target) return;
      const nextZoom = current.zoomedPaneId === target ? undefined : target;
      void persistGroup({
        ...current,
        activePaneId: target,
        zoomedPaneId: nextZoom,
      });
    },
    [persistGroup],
  );

  const executeClosePane = useCallback(
    async (pane: CliGroupPane, session?: TerminalSessionInfo) => {
      if (session && session.status === "running" && bridge) {
        try {
          await bridge.invoke("terminal.kill", { terminalId: session.terminalId });
          onSessionKilled(session.terminalId);
        } catch (err) {
          toast.push({ tone: "error", text: formatVortexError(err) });
          return;
        }
      }
      const current = groupRef.current;
      if (current.panes.length <= 1) {
        // Keep single-pane group skeleton intact rather than leaving a 0-pane invalid group
        const resetPane: CliGroupPane = {
          ...pane,
          lastTerminalId: undefined,
        };
        await persistGroup({
          ...current,
          panes: [resetPane],
          zoomedPaneId: undefined,
        });
        return;
      }
      const next = removePaneFromGroup(current, pane.id);
      if (next) await persistGroup(next);
    },
    [bridge, onSessionKilled, persistGroup, toast],
  );

  const requestClosePane = useCallback(
    (pane: CliGroupPane) => {
      const live = sessionByPaneId.get(pane.id);
      if (live && live.status === "running") {
        setClosePaneConfirm({ pane, session: live });
        return;
      }
      void executeClosePane(pane, live);
    },
    [executeClosePane, sessionByPaneId],
  );

  const handleApplyPreset = useCallback(
    async (preset: CliGroupLayoutPreset) => {
      const current = groupRef.current;
      const needed = presetPaneCount(preset);
      if (preset === "single" && current.panes.length > 1) {
        handleToggleZoom(activePaneId);
        return;
      }
      let nextPanes = current.panes;
      if (nextPanes.length < needed) {
        const baseCwd = current.defaultCwd || current.panes[0]?.cwd || "/";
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
      await persistGroup({
        ...current,
        panes: nextPanes,
        layout,
        zoomedPaneId: undefined,
      });
    },
    [activePaneId, handleToggleZoom, persistGroup],
  );

  const handleModalConfirm = useCallback(
    async (input: {
      kind: CliGroupPaneKind;
      title?: string;
      cwd: string;
      identityRef?: CoreIdentityRef;
      workspaceIsolation: boolean;
      createWorktree: boolean;
      worktreeBranch?: string;
      launchNow: boolean;
    }) => {
      if (!paneModal) return;
      const current = groupRef.current;
      const paneId = paneModal.mode === "configure" ? paneModal.targetPaneId : makeCliId("pane");
      let worktreePath: string | undefined;
      let worktreeBranch: string | undefined;
      if (input.createWorktree && bridge) {
        const wt = await bridge.invoke<CliGroupCreateWorktreeResult>("cliGroups.createPaneWorktree", {
          cwd: input.cwd,
          groupId: current.id,
          paneId,
          ...(input.worktreeBranch ? { branch: input.worktreeBranch } : {}),
        });
        worktreePath = wt.path;
        worktreeBranch = wt.branch;
      }
      let nextGroup: CliGroup | null = null;
      let targetPane: CliGroupPane;
      if (paneModal.mode === "configure") {
        const existing = current.panes.find((p) => p.id === paneId);
        targetPane = {
          ...(existing ?? { id: paneId, kind: input.kind, cwd: input.cwd }),
          kind: input.kind,
          title: input.title,
          cwd: input.cwd,
          identityRef: input.kind === "tui" ? input.identityRef : undefined,
          workspaceIsolation: input.workspaceIsolation,
          ...(worktreePath ? { worktreePath, worktreeBranch } : {}),
          lastTerminalId: undefined,
        };
        nextGroup = {
          ...current,
          activePaneId: paneId,
          panes: current.panes.map((p) => (p.id === paneId ? targetPane : p)),
        };
      } else {
        targetPane = {
          id: paneId,
          kind: input.kind,
          title: input.title,
          cwd: input.cwd,
          identityRef: input.kind === "tui" ? input.identityRef : undefined,
          workspaceIsolation: input.workspaceIsolation,
          ...(worktreePath ? { worktreePath, worktreeBranch } : {}),
        };
        nextGroup = appendPaneToGroup(current, targetPane, {
          targetPaneId: paneModal.targetPaneId,
          direction: paneModal.direction,
        });
      }
      if (!nextGroup) {
        toast.push({
          tone: "warn",
          text: t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
            max: MAX_CLI_GROUP_PANES,
          }),
        });
        return;
      }
      const saved = await persistGroup(nextGroup);
      if (saved && input.launchNow) {
        if (embeddedSupported) {
          await startPane(targetPane, { latestGroup: saved });
        } else {
          await openPaneExternally(targetPane);
        }
      }
    },
    [bridge, embeddedSupported, openPaneExternally, paneModal, persistGroup, startPane, toast],
  );

  const handleHostShortcut = useCallback(
    (action: TerminalHostShortcutAction): boolean => {
      if (!visible) return false;
      const current = groupRef.current;
      const focusId = current.activePaneId || current.panes[0]?.id;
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
        if (nextId && nextId !== focusId) {
          void persistGroup({
            ...current,
            activePaneId: nextId,
            ...(current.zoomedPaneId ? { zoomedPaneId: nextId } : {}),
          });
        }
        return true;
      }
      return false;
    },
    [handleToggleZoom, persistGroup, toast, visible],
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
        void persistGroup({ ...groupRef.current, layout: draftLayoutRef.current });
      };
      gutter.addEventListener("pointermove", onMove);
      gutter.addEventListener("pointerup", onUp);
      gutter.addEventListener("pointercancel", onUp);
    },
    [persistGroup],
  );

  const resetSplitRatio = useCallback(
    (splitId: string) => {
      const next = updateLayoutSplitRatio(draftLayoutRef.current, splitId, DEFAULT_CLI_SPLIT_RATIO);
      setDraftLayout(next);
      void persistGroup({ ...groupRef.current, layout: next });
    },
    [persistGroup],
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

    const handlePaneExit = (_ev: TerminalExitEvent) => {
      // Keep pane in place so error output remains visible with rerun/close controls
    };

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
            <span className="clig-pane-badge" data-tone={badge.tone}>
              {paneActivityLabel(badge.activity)}
            </span>
            {pane.kind === "shell" && (
              <span className="clig-pane-badge">Shell</span>
            )}
            {pane.worktreeBranch && (
              <span className="clig-pane-branch" title={pane.worktreePath || pane.worktreeBranch}>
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
              disabled={!canAddPane}
              title={
                canAddPane
                  ? t("written.cli.splitRight", "向右拆格")
                  : t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
                      max: MAX_CLI_GROUP_PANES,
                    })
              }
              aria-label={t("written.cli.splitRight", "向右拆格")}
              onClick={(e) => {
                e.stopPropagation();
                setPaneModal({ mode: "split", targetPaneId: pane.id, direction: "horizontal" });
              }}
            >
              <Icon name="plus" />
            </button>
            <button
              type="button"
              className="clig-pane-icon-btn"
              disabled={!canAddPane}
              title={t("written.cli.splitDown", "向下拆格")}
              aria-label={t("written.cli.splitDown", "向下拆格")}
              onClick={(e) => {
                e.stopPropagation();
                setPaneModal({ mode: "split", targetPaneId: pane.id, direction: "vertical" });
              }}
            >
              <Icon name="chevron-down" />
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
                hideHeader
                scrollback={2000}
                onHostShortcut={handleHostShortcut}
                onExit={handlePaneExit}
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
                <div className="clig-skeleton-title">{label}</div>
                <div className="clig-skeleton-cwd">{pane.worktreePath || pane.cwd}</div>
                {pane.lastNativeSessionId && (
                  <span className="clig-pane-badge">
                    {t("written.cli.lastSessionTag", "上次会话 {id}", {
                      id: shortNativeId(pane.lastNativeSessionId),
                    })}
                  </span>
                )}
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
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() =>
                    setPaneModal({ mode: "configure", targetPaneId: pane.id, initialPane: pane })
                  }
                >
                  <Icon name="settings" />
                  <span>{t("written.cli.configurePane", "配置窗格")}</span>
                </Button>
              </div>
            </div>
          )}
        </div>
      </article>
    );
  };

  const renderSplitTree = (node: CliGroupLayoutNode): ReactNode => {
    if (node.type === "leaf") {
      const pane = paneById.get(node.paneId);
      if (!pane) return null;
      return renderPane(pane, false);
    }
    const firstPercent = `${(node.ratio * 100).toFixed(2)}%`;
    const secondPercent = `${((1 - node.ratio) * 100).toFixed(2)}%`;
    return (
      <div
        key={node.id}
        className={`clig-split clig-split--${node.direction}`}
        data-split-id={node.id}
      >
        <div className="clig-split-branch" style={{ flexBasis: firstPercent, flexGrow: node.ratio, flexShrink: 1 }}>
          {renderSplitTree(node.first)}
        </div>
        <div
          className={`clig-gutter clig-gutter--${node.direction}`}
          role="separator"
          aria-orientation={node.direction === "horizontal" ? "vertical" : "horizontal"}
          data-dragging={draggingSplitId === node.id ? "true" : undefined}
          title={t("written.cli.resetRatioTip", "拖拽调整分屏比例，双击还原 50/50")}
          onPointerDown={(e) => startSplitDrag(e, node.id, node.direction)}
          onDoubleClick={() => resetSplitRatio(node.id)}
        />
        <div className="clig-split-branch" style={{ flexBasis: secondPercent, flexGrow: 1 - node.ratio, flexShrink: 1 }}>
          {renderSplitTree(node.second)}
        </div>
      </div>
    );
  };

  const orderedPaneIds = useMemo(() => collectLayoutPaneIds(draftLayout), [draftLayout]);
  const statusPillTone =
    runtimeSummary.errorExitCount > 0
      ? "error"
      : runtimeSummary.awaitingCount > 0
        ? "warn"
        : runtimeSummary.runningCount > 0
          ? "working"
          : "idle";

  return (
    <section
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
              <span className="clig-status-pill" data-tone={statusPillTone}>
                {t("written.sidebar.cliSummaryRunning", "{running}/{total} 格运行中", {
                  running: runtimeSummary.runningCount,
                  total: group.panes.length,
                })}
              </span>
            </div>
            {group.defaultCwd && (
              <span className="clig-cwd-pill" title={group.defaultCwd}>
                <Icon name="folder" className="icon" />
                <span>{group.defaultCwd}</span>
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
                  data-active={
                    (presetId === "single" && (group.panes.length === 1 || Boolean(zoomedPaneId))) ||
                    (presetId === "grid-4" && group.panes.length === 4 && !zoomedPaneId)
                      ? "true"
                      : undefined
                  }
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
                ? t("written.cli.addPane", "新增窗格")
                : t("written.cli.maxPanesReached", "单个 CLI 组最多容纳 {max} 个窗格，避免窄屏挤压变形。", {
                    max: MAX_CLI_GROUP_PANES,
                  })
            }
            onClick={() =>
              setPaneModal({
                mode: "split",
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
          <span>{t("written.cli.zoomBanner", "当前已放大单格，其余窗格后台保活不重绘")}</span>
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
                  "Windows 暂不提供内置 PTY；你可以单格或一键整组在系统外部终端中启动以下窗格。",
                )}
              </div>
            </div>
            <Button variant="primary" busy={launchingAll} onClick={() => void handleLaunchAll()}>
              <Icon name="external" />
              <span>{t("written.cli.windowsLaunchAll", "一键整组唤起外部终端")}</span>
            </Button>
          </div>
          <div className="clig-win-grid">
            {group.panes.map((pane) => (
              <div key={pane.id} className="clig-win-card">
                <div className="clig-title-row">
                  <Icon name="terminal" />
                  <span className="clig-pane-title">{resolvePaneLabel(pane)}</span>
                  <span className="clig-pane-badge">
                    {pane.kind === "shell" ? "Shell" : "AI CLI"}
                  </span>
                </div>
                <div className="clig-skeleton-cwd">{pane.worktreePath || pane.cwd}</div>
                {pane.worktreeBranch && (
                  <span className="clig-pane-branch">
                    <Icon name="branch" className="icon" />
                    <span>{pane.worktreeBranch}</span>
                  </span>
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
            ))}
          </div>
        </div>
      ) : (
        <div className="clig-canvas-scroll">
          <div className="clig-canvas-stage">
            {zoomedPaneId ? (
              <>
                {orderedPaneIds.map((pid) => {
                  const pane = paneById.get(pid);
                  if (!pane) return null;
                  return renderPane(pane, pid !== zoomedPaneId);
                })}
              </>
            ) : (
              renderSplitTree(draftLayout)
            )}
          </div>
        </div>
      )}

      {embeddedSupported && (
        <footer className="clig-footer">
          <span>
            {t("written.cli.shortcutHint", "快捷键：⌘/Ctrl+Alt+Enter 放大 · D/⇧D 拆格 · [/] 切格")}
          </span>
          <span>
            {group.panes.length} / {MAX_CLI_GROUP_PANES}
          </span>
        </footer>
      )}

      <CliPaneConfigDialog
        request={paneModal}
        group={group}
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
    </section>
  );
}
