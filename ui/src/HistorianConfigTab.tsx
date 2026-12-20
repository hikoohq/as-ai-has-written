import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  DetailBar,
  EmptyState,
  Field,
  IdentitySelect,
  ListDetailLayout,
  Notice,
  PageSaveBar,
  PaperSegmented,
  StatusBadge,
  formatVortexError,
  usePageDraftState,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type ListDetailMode,
  type PageSaveValidationIssue,
  type PaperSegmentedOption,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { makeEmptyScanAction, toIdentityOptions, useWrittenIdentityContext } from "./v21-widgets.js";
import {
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  type HistorianConfigMode,
  type HistorianConfigStateResponse,
  type HistorianWorkspaceConfigItem,
} from "./types.js";

const GLOBAL_KEY = "__global__";

interface GlobalDraft {
  enabled: boolean;
  identityKey: string;
  overrideName: string;
  overrideAvatar: string;
  promptOnClose: boolean;
  autoIntervalMinutes: string;
  repoDocsRelPath: string;
  defaultInstruction: string;
}

interface WorkspaceDraft {
  mode: HistorianConfigMode;
  enabled: boolean;
  identityKey: string;
  overrideName: string;
  overrideAvatar: string;
  promptOnClose: boolean;
  autoIntervalMinutes: string;
  repoDocsRelPath: string;
  defaultInstruction: string;
}

function buildGlobalDraft(cfg: HistorianConfigStateResponse["global"]): GlobalDraft {
  return {
    enabled: cfg.enabled,
    identityKey: encodeSecretaryIdentityKey({ identity: cfg.identityId, harness: cfg.harnessId }),
    overrideName: cfg.overrideName ?? "",
    overrideAvatar: cfg.overrideAvatar ?? "",
    promptOnClose: cfg.promptOnClose,
    autoIntervalMinutes: String(cfg.autoIntervalMinutes ?? 0),
    repoDocsRelPath: cfg.repoDocsRelPath ?? "",
    defaultInstruction: cfg.defaultInstruction ?? "",
  };
}

function buildWorkspaceDraft(item: HistorianWorkspaceConfigItem): WorkspaceDraft {
  const src = item.effective.config;
  const ov = item.override;
  const effectiveMode = item.effective.mode;
  return {
    mode: effectiveMode,
    enabled: effectiveMode === "disabled" ? false : (ov?.enabled ?? src.enabled),
    identityKey: encodeSecretaryIdentityKey({
      identity: ov?.identityId !== undefined ? ov.identityId : src.identityId,
      harness: ov?.harnessId !== undefined ? ov.harnessId : src.harnessId,
    }),
    overrideName: ov?.overrideName ?? src.overrideName ?? "",
    overrideAvatar: ov?.overrideAvatar ?? src.overrideAvatar ?? "",
    promptOnClose: ov?.promptOnClose ?? src.promptOnClose,
    autoIntervalMinutes: String(ov?.autoIntervalMinutes ?? src.autoIntervalMinutes ?? 0),
    repoDocsRelPath: ov?.repoDocsRelPath !== undefined ? ov.repoDocsRelPath : (src.repoDocsRelPath ?? ""),
    defaultInstruction: ov?.defaultInstruction !== undefined ? ov.defaultInstruction : (src.defaultInstruction ?? ""),
  };
}

function parseMinutes(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0 || num > 10080) {
    throw new Error(t("written.historian.autoIntervalHint", "填 0 表示关闭定时沉淀（范围 0–10080）"));
  }
  return num;
}

type HistorianScopeDraft =
  | { scope: "global"; data: GlobalDraft }
  | { scope: "workspace"; data: WorkspaceDraft };

export interface HistorianConfigTabProps {
  config: HistorianConfigStateResponse | null;
  loading: boolean;
  focusWorkspaceId?: string | null;
  focusSeq?: number;
  onConfigUpdated: (next: HistorianConfigStateResponse) => void;
  onRefresh: () => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function HistorianConfigTab({
  config,
  loading,
  focusWorkspaceId,
  focusSeq = 0,
  onConfigUpdated,
  onRefresh,
  onStatus,
}: HistorianConfigTabProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const tier = useViewportTier();
  const fieldPrefix = useId();

  const [selectedKey, setSelectedKey] = useState<string>(GLOBAL_KEY);
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [pendingSelectKey, setPendingSelectKey] = useState<string | null>(null);

  const selectedWorkspace = useMemo(
    () => (selectedKey === GLOBAL_KEY ? null : config?.workspaces.find((w) => w.workspaceId === selectedKey) ?? null),
    [config?.workspaces, selectedKey],
  );

  const effectiveKey = config && selectedKey !== GLOBAL_KEY && !selectedWorkspace ? GLOBAL_KEY : selectedKey;

  useEffect(() => {
    if (config && selectedKey !== GLOBAL_KEY && !selectedWorkspace) {
      setSelectedKey(GLOBAL_KEY);
    }
  }, [config, selectedKey, selectedWorkspace]);

  const serverScopeDraft = useMemo<HistorianScopeDraft | null>(() => {
    if (!config) return null;
    if (effectiveKey === GLOBAL_KEY || !selectedWorkspace) {
      return { scope: "global", data: buildGlobalDraft(config.global) };
    }
    return { scope: "workspace", data: buildWorkspaceDraft(selectedWorkspace) };
  }, [config, effectiveKey, selectedWorkspace]);

  const pageDraft = usePageDraftState<HistorianScopeDraft | null>(serverScopeDraft, {
    entityKey: effectiveKey,
  });

  const isDirty = pageDraft.dirty;
  const globalDraft = pageDraft.draft?.scope === "global" ? pageDraft.draft.data : null;
  const wsDraft = pageDraft.draft?.scope === "workspace" ? pageDraft.draft.data : null;

  useEffect(() => {
    setSaveError("");
  }, [effectiveKey]);

  const updateGlobalDraft = useCallback(
    (patch: Partial<GlobalDraft>) => {
      setSaveError("");
      pageDraft.setDraft((prev) =>
        prev?.scope === "global" ? { scope: "global", data: { ...prev.data, ...patch } } : prev,
      );
    },
    [pageDraft],
  );

  const updateWsDraft = useCallback(
    (patch: Partial<WorkspaceDraft>) => {
      setSaveError("");
      pageDraft.setDraft((prev) =>
        prev?.scope === "workspace" ? { scope: "workspace", data: { ...prev.data, ...patch } } : prev,
      );
    },
    [pageDraft],
  );

  useEffect(() => {
    if (!focusSeq) return;
    const nextKey = focusWorkspaceId || GLOBAL_KEY;
    setSelectedKey(nextKey);
    if (tier === "mobile") setMobileView("detail");
  }, [focusSeq, focusWorkspaceId, tier]);

  const { quotaMap, quotaAccounts, openScanHarness } = useWrittenIdentityContext();
  const identityOptions = useMemo(() => {
    if (!config) return [];
    const sorted = [...config.identities].sort((a, b) => Number(Boolean(b.default)) - Number(Boolean(a.default)));
    return toIdentityOptions(sorted, quotaMap, (item) => encodeSecretaryIdentityKey(item.ref), quotaAccounts);
  }, [config, quotaMap, quotaAccounts]);

  const modeOptions = useMemo<PaperSegmentedOption<HistorianConfigMode>[]>(
    () => [
      { value: "inherit", label: t("written.historian.modeInherit", "继承全局") },
      { value: "override", label: t("written.historian.modeOverride", "工作区覆写") },
      { value: "disabled", label: t("written.historian.modeDisabled", "本工作区关闭"), tone: "danger" },
    ],
    [locale],
  );

  const applySelection = useCallback(
    (nextKey: string) => {
      setSelectedKey(nextKey);
      setPendingSelectKey(null);
      if (tier === "mobile") setMobileView("detail");
    },
    [tier],
  );

  const requestSelection = useCallback(
    (nextKey: string) => {
      if (nextKey === selectedKey) {
        if (tier === "mobile") setMobileView("detail");
        return;
      }
      if (isDirty) {
        setPendingSelectKey(nextKey);
        return;
      }
      applySelection(nextKey);
    },
    [applySelection, isDirty, selectedKey, tier],
  );

  const handleSaveGlobal = useCallback(async () => {
    if (!bridge || !globalDraft || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const minutes = parseMinutes(globalDraft.autoIntervalMinutes);
      const ref = decodeSecretaryIdentityKey(globalDraft.identityKey);
      const next = await bridge.invoke<HistorianConfigStateResponse>("historian.config.save", {
        scope: "global",
        enabled: globalDraft.enabled,
        ...(ref.identity ? { identityId: ref.identity } : { identityId: "" }),
        ...(ref.harness ? { harnessId: ref.harness } : { harnessId: "" }),
        overrideName: globalDraft.overrideName.trim(),
        overrideAvatar: globalDraft.overrideAvatar.trim(),
        promptOnClose: globalDraft.promptOnClose,
        autoIntervalMinutes: minutes,
        repoDocsRelPath: globalDraft.repoDocsRelPath.trim(),
        defaultInstruction: globalDraft.defaultInstruction.trim(),
      });
      onConfigUpdated(next);
      pageDraft.replace({ scope: "global", data: buildGlobalDraft(next.global) });
      onStatus(t("written.historian.savedGlobal", "已保存全局默认忆庭策略。"));
    } catch (err) {
      const msg = formatVortexError(err);
      setSaveError(msg);
      onStatus(msg, true);
    } finally {
      setSaving(false);
    }
  }, [bridge, globalDraft, onConfigUpdated, onStatus, pageDraft, saving]);

  const handleSaveWorkspace = useCallback(async () => {
    if (!bridge || !selectedWorkspace || !wsDraft || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const mode: HistorianConfigMode = wsDraft.mode;
      let payload: Record<string, unknown> = {
        scope: "workspace",
        workspaceId: selectedWorkspace.workspaceId,
        mode,
      };
      if (mode === "override") {
        const base =
          pageDraft.baseline?.scope === "workspace"
            ? pageDraft.baseline.data
            : buildWorkspaceDraft(selectedWorkspace);
        const override: Record<string, unknown> = {};
        if (wsDraft.enabled !== base.enabled || selectedWorkspace.effective.mode === "disabled") {
          override.enabled = wsDraft.enabled;
        }
        if (wsDraft.identityKey !== base.identityKey) {
          const ref = decodeSecretaryIdentityKey(wsDraft.identityKey);
          if (ref.identity) override.identityId = ref.identity;
          else if (ref.harness) override.harnessId = ref.harness;
          else {
            override.identityId = "";
            override.harnessId = "";
          }
        }
        if (wsDraft.overrideName.trim() !== base.overrideName.trim()) {
          override.overrideName = wsDraft.overrideName.trim();
        }
        if (wsDraft.overrideAvatar.trim() !== base.overrideAvatar.trim()) {
          override.overrideAvatar = wsDraft.overrideAvatar.trim();
        }
        if (wsDraft.promptOnClose !== base.promptOnClose) {
          override.promptOnClose = wsDraft.promptOnClose;
        }
        if (wsDraft.autoIntervalMinutes.trim() !== base.autoIntervalMinutes.trim()) {
          override.autoIntervalMinutes = parseMinutes(wsDraft.autoIntervalMinutes);
        }
        if (wsDraft.repoDocsRelPath.trim() !== base.repoDocsRelPath.trim()) {
          override.repoDocsRelPath = wsDraft.repoDocsRelPath.trim();
        }
        if (wsDraft.defaultInstruction.trim() !== base.defaultInstruction.trim()) {
          override.defaultInstruction = wsDraft.defaultInstruction.trim();
        }
        payload = {
          scope: "workspace",
          workspaceId: selectedWorkspace.workspaceId,
          mode: "override",
          override,
        };
      }
      const next = await bridge.invoke<HistorianConfigStateResponse>("historian.config.save", payload);
      onConfigUpdated(next);
      const updatedWs = next.workspaces.find((w) => w.workspaceId === selectedWorkspace.workspaceId);
      if (updatedWs) pageDraft.replace({ scope: "workspace", data: buildWorkspaceDraft(updatedWs) });
      onStatus(t("written.historian.savedWorkspace", "已保存工作区忆庭策略。"));
    } catch (err) {
      const msg = formatVortexError(err);
      setSaveError(msg);
      onStatus(msg, true);
    } finally {
      setSaving(false);
    }
  }, [bridge, onConfigUpdated, onStatus, pageDraft, saving, selectedWorkspace, wsDraft]);

  const handleReset = useCallback(() => {
    setSaveError("");
    pageDraft.reset();
  }, [pageDraft]);

  const badgeForWorkspace = (item: HistorianWorkspaceConfigItem): { label: string; tone: StatusTone } => {
    if (item.effective.mode === "disabled") {
      return { label: t("written.historian.badgeDisabled", "已关闭"), tone: "idle" };
    }
    if (item.effective.mode === "override") {
      return {
        label: t("written.historian.badgeOverride", "工作区覆写"),
        tone: item.effective.config.enabled ? "ok" : "idle",
      };
    }
    return item.effective.config.enabled
      ? { label: t("written.historian.badgeInheritOn", "继承全局（已开启）"), tone: "ok" }
      : { label: t("written.historian.badgeInheritOff", "继承全局（未开启）"), tone: "idle" };
  };

  const renderPolicyFieldGroups = (
    draft: GlobalDraft | WorkspaceDraft,
    update: (patch: Partial<GlobalDraft>) => void,
    enableLabel: string,
    missingBanner: boolean,
  ) => (
    <>
      {missingBanner && (
        <div className="written-historian-missing-banner" role="status">
          <span className="written-historian-missing-banner-text">
            {t("written.historian.missingIdBanner", "尚未配置忆庭底层身份。请先在下方选择一个自定义身份或本机原生引擎，保存后即可启动知识提炼。")}
          </span>
        </div>
      )}

      <label className="sp-check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => update({ enabled: e.target.checked })}
        />
        <span>{enableLabel}</span>
      </label>

      <Field fieldId={`${fieldPrefix}-identity`} label={t("written.historian.identityLabel", "忆庭底层身份")}>
        <div className="written-historian-identity-row">
          <div className="written-historian-identity-picker">
            <IdentitySelect
              label={t("written.historian.identityLabel", "忆庭底层身份")}
              options={identityOptions}
              value={draft.identityKey}
              onChange={(val) => update({ identityKey: val })}
              allowEmpty
              emptyLabel={t("written.historian.identityClear", "清除选择")}
              placeholder={t("written.historian.identityPlaceholder", "选择用于执行提炼的身份或原生引擎…")}
              emptyAction={makeEmptyScanAction(() =>
                openScanHarness((harnessId) => {
                  update({ identityKey: `harness:${harnessId}` });
                  return true;
                }),
              )}
            />
          </div>
          {draft.identityKey && (
            <Button size="small" variant="quiet" onClick={() => update({ identityKey: "" })}>
              {t("written.historian.identityClear", "清除选择")}
            </Button>
          )}
        </div>
      </Field>

      <div className="written-historian-field-grid">
        <Field label={t("written.historian.overrideName", "覆盖显示名（可选）")} htmlFor={`${fieldPrefix}-name`}>
          <input
            id={`${fieldPrefix}-name`}
            className="sp-input"
            maxLength={80}
            value={draft.overrideName}
            placeholder={t("written.historian.overrideNamePh", "例如：忆庭司书")}
            onChange={(e) => update({ overrideName: e.target.value })}
          />
        </Field>
        <Field label={t("written.historian.overrideAvatar", "覆盖头像地址（可选）")} htmlFor={`${fieldPrefix}-avatar`}>
          <input
            id={`${fieldPrefix}-avatar`}
            className="sp-input sp-input--mono"
            value={draft.overrideAvatar}
            placeholder="https://... / data:image/..."
            onChange={(e) => update({ overrideAvatar: e.target.value })}
          />
        </Field>
      </div>

      <label className="sp-check">
        <input
          type="checkbox"
          checked={draft.promptOnClose}
          onChange={(e) => update({ promptOnClose: e.target.checked })}
        />
        <span>{t("written.historian.promptOnClose", "项目组暂停或结项时弹出忆庭归档提醒")}</span>
      </label>

      <div className="written-historian-field-grid">
        <Field
          label={t("written.historian.autoInterval", "自动周期沉淀间隔（分钟）")}
          htmlFor={`${fieldPrefix}-interval`}
          hint={t("written.historian.autoIntervalHint", "填 0 表示关闭定时沉淀（范围 0–10080）；仅在有新群聊或文档变更时自动触发。")}
        >
          <input
            id={`${fieldPrefix}-interval`}
            type="number"
            min={0}
            max={10080}
            step={1}
            className="sp-input sp-input--mono"
            value={draft.autoIntervalMinutes}
            onChange={(e) => update({ autoIntervalMinutes: e.target.value })}
          />
        </Field>

        <Field
          label={t("written.historian.repoDocsRelPath", "L2 仓库知识自定义路径（可选）")}
          htmlFor={`${fieldPrefix}-repodocs`}
          hint={t("written.historian.repoDocsRelPathHint", "留空默认写入工作区隔离目录 .hikoo/repo-knowledge/<repoId>/，不触碰 Git 仓库；仅显式填写相对路径后写入对应仓库目录。")}
        >
          <input
            id={`${fieldPrefix}-repodocs`}
            className="sp-input sp-input--mono"
            value={draft.repoDocsRelPath}
            placeholder="docs/knowledge"
            onChange={(e) => update({ repoDocsRelPath: e.target.value })}
          />
        </Field>
      </div>

      <Field
        label={t("written.historian.defaultInstruction", "默认提炼指令（可选，≤400 字）")}
        htmlFor={`${fieldPrefix}-inst`}
        hint={
          <span className="written-historian-char-count">
            {draft.defaultInstruction.length} / 400
          </span>
        }
      >
        <textarea
          id={`${fieldPrefix}-inst`}
          className="sp-textarea"
          rows={3}
          maxLength={400}
          value={draft.defaultInstruction}
          placeholder={t("written.historian.defaultInstructionPh", "例如：提炼架构决策、避坑经验与待跟进项，保留来源引用。")}
          onChange={(e) => update({ defaultInstruction: e.target.value })}
        />
      </Field>
    </>
  );

  const listPane = (
    <div className="written-historian-list" role="listbox" aria-label={t("written.historian.configListAria", "忆庭策略范围列表")}>
      {config && (
        <button
          type="button"
          role="option"
          aria-selected={selectedKey === GLOBAL_KEY}
          className={`written-historian-list-row is-global${selectedKey === GLOBAL_KEY ? " is-selected" : ""}`}
          onClick={() => requestSelection(GLOBAL_KEY)}
        >
          <div className="written-historian-row-top">
            <span className="written-historian-row-title">
              ★ {t("written.historian.globalLabel", "全局默认")}
            </span>
            <StatusBadge tone={config.global.enabled ? "ok" : "idle"}>
              {config.global.enabled
                ? t("written.historian.badgeGlobalOn", "全局已启用")
                : t("written.historian.badgeGlobalOff", "全局未启用")}
            </StatusBadge>
          </div>
          <div className="written-historian-row-badges">
            <span className="written-historian-row-sub">
              {config.globalIdentityName || "~/.hikoo/historian.json"}
            </span>
            {(config.globalMissingIdentity || !(config.global.identityId || config.global.harnessId)) && (
              <StatusBadge tone="waiting">{t("written.historian.badgeMissingId", "未配身份")}</StatusBadge>
            )}
          </div>
        </button>
      )}

      {(config?.workspaces ?? []).map((ws) => {
        const active = selectedKey === ws.workspaceId;
        const badge = badgeForWorkspace(ws);
        return (
          <button
            key={ws.workspaceId}
            type="button"
            role="option"
            aria-selected={active}
            className={`written-historian-list-row${active ? " is-selected" : ""}`}
            onClick={() => requestSelection(ws.workspaceId)}
          >
            <div className="written-historian-row-top">
              <span className="written-historian-row-title">{ws.name}</span>
              <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            </div>
            <div className="written-historian-row-badges">
              <span className="written-historian-row-sub" title={ws.rootPath || ws.workspaceId}>
                {ws.rootPath || t("written.historian.rowSubHint", "工作区策略")}
              </span>
              {ws.running && <StatusBadge tone="working">{t("written.historian.badgeRunning", "运行中")}</StatusBadge>}
              {ws.rootMissing && <StatusBadge tone="error">{t("written.historian.badgeMissingRoot", "目录缺失")}</StatusBadge>}
              {!ws.rootMissing &&
                ws.effective.mode !== "disabled" &&
                (ws.missingIdentity || !(ws.effective.config.identityId || ws.effective.config.harnessId)) && (
                <StatusBadge tone="waiting">{t("written.historian.badgeMissingId", "未配身份")}</StatusBadge>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );

  const buildPolicyValidationIssues = (draft: GlobalDraft | WorkspaceDraft): PageSaveValidationIssue[] => {
    const issues: PageSaveValidationIssue[] = [];
    if (draft.enabled && !draft.identityKey) {
      issues.push({
        fieldId: `${fieldPrefix}-identity`,
        label: t("written.historian.identityLabel", "忆庭底层身份"),
        message: t("written.historian.errIdentityRequired", "启用忆庭前请先选择底层身份或本机原生引擎。"),
      });
    }
    const rawMin = draft.autoIntervalMinutes.trim();
    if (rawMin !== "") {
      const parsed = Number(rawMin);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10080) {
        issues.push({
          fieldId: `${fieldPrefix}-interval`,
          label: t("written.historian.autoInterval", "自动周期沉淀间隔（分钟）"),
          message: t("written.historian.errIntervalRange", "定时沉淀间隔须为 0–10080 的整数。"),
        });
      }
    }
    return issues;
  };

  const globalValidationIssues = isDirty && globalDraft ? buildPolicyValidationIssues(globalDraft) : [];
  const workspaceValidationIssues =
    isDirty && wsDraft && wsDraft.mode === "override" ? buildPolicyValidationIssues(wsDraft) : [];

  const detailPane = !config ? (
    <div className="written-empty-center">
      {loading ? (
        <EmptyState
          center
          loading
          loadingText={t("written.historian.configLoading", "正在读取忆庭配置…")}
        />
      ) : (
        <EmptyState
          center
          title={t("written.historian.globalTitle", "全局默认忆庭策略")}
          text={t("written.historian.globalSub", "存储于 ~/.hikoo/historian.json，所有选择「继承全局」的工作区与回响默认沿用此策略。")}
        />
      )}
    </div>
  ) : effectiveKey === GLOBAL_KEY && globalDraft ? (
    <>
      <DetailBar
        className="written-detail-bar"
        title={`★ ${t("written.historian.globalTitle", "全局默认忆庭策略")}`}
        subtitle="~/.hikoo/historian.json"
        onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
        backLabel={t("written.historian.configListTitle", "策略范围")}
        meta={
          <StatusBadge tone={config.global.enabled ? "ok" : "idle"}>
            {config.global.enabled
              ? t("written.historian.badgeGlobalOn", "全局已启用")
              : t("written.historian.badgeGlobalOff", "全局未启用")}
          </StatusBadge>
        }
      />
      <div className="written-historian-detail-scroll">
        {config.globalDiagnostic && (
          <Notice tone="warn" text={`${config.globalDiagnostic.file}: ${config.globalDiagnostic.message}`} />
        )}
        <ConfigSectionCard
          title={t("written.historian.secPolicy.title", "忆庭身份与自动化策略")}
          subtitle={t("written.historian.secPolicy.sub", "配置忆庭底层身份、启用状态、结项提醒、定时周期、L2 仓库知识目录与默认提炼提示词。")}
          dirty={isDirty}
        >
          {renderPolicyFieldGroups(
            globalDraft,
            updateGlobalDraft,
            t("written.historian.enableGlobal", "启用全局默认忆庭"),
            !globalDraft.identityKey,
          )}
        </ConfigSectionCard>
      </div>
      <PageSaveBar
        dirty={isDirty}
        saving={saving}
        validationIssues={globalValidationIssues.length > 0 ? globalValidationIssues : undefined}
        errorText={saveError || undefined}
        dirtySections={
          isDirty
            ? [{ id: "global-policy", label: t("written.historian.secPolicy.title", "忆庭身份与自动化策略") }]
            : undefined
        }
        saveLabel={t("written.historian.saveGlobal", "保存全局策略")}
        changeToken={pageDraft.changeToken}
        onSave={handleSaveGlobal}
        onReset={handleReset}
      />
    </>
  ) : selectedWorkspace && wsDraft ? (
    <>
      <DetailBar
        className="written-detail-bar"
        title={selectedWorkspace.name}
        subtitle={selectedWorkspace.rootPath}
        onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
        backLabel={t("written.historian.configListTitle", "策略范围")}
        meta={(() => {
          const badge = badgeForWorkspace(selectedWorkspace);
          return <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>;
        })()}
      />
      <div className="written-historian-detail-scroll">
        {selectedWorkspace.rootMissing && (
          <Notice tone="warn" text={t("written.historian.rootMissingNotice", "该工作区目录当前不存在或不可访问，周期调度已自动跳过。")} />
        )}

        <ConfigSectionCard
          title={t("written.historian.secMode.title", "工作区生效模式与策略")}
          subtitle={t("written.historian.secMode.sub", "选择继承全局默认、按本工作区覆写参数，或在此工作区显式关闭忆庭。")}
          dirty={isDirty}
        >
          <PaperSegmented
            fullWidth
            overflow="wrap"
            ariaLabel={t("written.historian.secMode.title", "工作区生效模式")}
            options={modeOptions}
            value={wsDraft.mode}
            onChange={(nextMode) =>
              updateWsDraft({
                mode: nextMode,
                ...(nextMode === "override" ? { enabled: true } : {}),
              })
            }
          />
          {wsDraft.mode === "disabled" && (
            <Notice tone="info" text={t("written.historian.disabledNotice", "本工作区已显式关闭忆庭：结项提醒与周期沉淀均不会触发，随时可切回「继承全局」或「工作区覆写」。")} />
          )}
          {wsDraft.mode === "override" &&
            renderPolicyFieldGroups(
              wsDraft,
              updateWsDraft,
              t("written.historian.enableWorkspace", "在本工作区启用忆庭"),
              !wsDraft.identityKey,
            )}
        </ConfigSectionCard>

        {wsDraft.mode === "inherit" && (
          <ConfigSectionCard
            title={t("written.historian.secInherited.title", "当前继承生效参数")}
            subtitle={t("written.historian.secInherited.sub", "以下参数自动同步自「全局默认」，修改全局默认后立即生效。")}
            actions={
              <Button size="small" variant="quiet" onClick={() => requestSelection(GLOBAL_KEY)}>
                {t("written.historian.goGlobalConfig", "前往全局默认配置 →")}
              </Button>
            }
          >
            {(config.globalMissingIdentity || !(config.global.identityId || config.global.harnessId)) && (
              <div className="written-historian-missing-banner" role="status">
                <span className="written-historian-missing-banner-text">
                  {t("written.historian.missingIdInherit", "全局默认尚未配置忆庭身份，当前工作区继承该设置将无法发起提炼。")}
                </span>
                <Button size="small" variant="primary" onClick={() => requestSelection(GLOBAL_KEY)}>
                  {t("written.historian.goGlobalConfig", "前往全局默认配置 →")}
                </Button>
              </div>
            )}
            <div className="written-historian-kv-grid">
              <div className="written-historian-kv">
                <span className="written-historian-kv-label">{t("written.filter.status", "状态")}</span>
                <span className="written-historian-kv-value">
                  {config.global.enabled
                    ? t("written.historian.badgeGlobalOn", "全局已启用")
                    : t("written.historian.badgeGlobalOff", "全局未启用")}
                </span>
              </div>
              <div className="written-historian-kv">
                <span className="written-historian-kv-label">{t("written.historian.identityLabel", "忆庭底层身份")}</span>
                <span className="written-historian-kv-value">
                  {config.globalIdentityName || t("written.historian.badgeMissingId", "未配身份")}
                </span>
              </div>
              <div className="written-historian-kv">
                <span className="written-historian-kv-label">{t("written.historian.autoInterval", "自动周期沉淀间隔（分钟）")}</span>
                <span className="written-historian-kv-value">{config.global.autoIntervalMinutes || 0}</span>
              </div>
              <div className="written-historian-kv">
                <span className="written-historian-kv-label">{t("written.historian.repoDocsRelPath", "L2 仓库知识自定义路径（可选）")}</span>
                <span className="written-historian-kv-value">
                  {config.global.repoDocsRelPath || ".hikoo/repo-knowledge/<repoId>/"}
                </span>
              </div>
            </div>
          </ConfigSectionCard>
        )}
      </div>
      <PageSaveBar
        dirty={isDirty}
        saving={saving}
        validationIssues={workspaceValidationIssues.length > 0 ? workspaceValidationIssues : undefined}
        errorText={saveError || undefined}
        dirtySections={
          isDirty
            ? [{ id: "workspace-policy", label: t("written.historian.secMode.title", "工作区生效模式与策略") }]
            : undefined
        }
        saveLabel={t("written.historian.saveWorkspace", "保存工作区策略")}
        changeToken={pageDraft.changeToken}
        onSave={handleSaveWorkspace}
        onReset={handleReset}
      />
    </>
  ) : null;

  return (
    <div className="written-historian-tab-body">
      <ListDetailLayout
        className="written-historian-instrument"
        persistKey="written.historian.config"
        listTitle={t("written.historian.configListTitle", "策略范围")}
        listCount={(config?.workspaces.length ?? 0) + (config ? 1 : 0)}
        listLoading={loading && !config}
        listLoadingLabel={t("written.historian.configListLoading", "正在读取策略范围…")}
        resizable
        splitShare={tier === "tablet" ? 40 : 32}
        mode={desktopMode}
        onModeChange={setDesktopMode}
        mobileView={mobileView}
        listActions={
          <Button size="small" variant="quiet" onClick={onRefresh}>
            {t("written.action.refresh", "刷新")}
          </Button>
        }
        list={listPane}
        detailSwapKey={selectedKey}
        detail={detailPane}
      />

      <ConfirmDialog
        open={Boolean(pendingSelectKey)}
        title={t("written.historian.unsavedTitle", "放弃未保存的忆庭策略改动？")}
        text={t("written.historian.unsavedText", "当前策略表单存在未保存改动，切换目标将丢失这些编辑。")}
        confirmLabel={t("written.historian.discardSwitch", "放弃并切换")}
        cancelLabel={t("written.historian.stayHere", "留在当前")}
        danger
        onCancel={() => setPendingSelectKey(null)}
        onConfirm={() => {
          if (pendingSelectKey) applySelection(pendingSelectKey);
        }}
      />
    </div>
  );
}
