import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isExecutionPermissionMode, type ExecutionPermissionMode } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  Field,
  LightDialog,
  Notice,
  Select,
  focusFormField,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  resolveInlineWorkspaceForSubmit,
  validateInlineWorkspaceBeforeSubmit,
} from "./inline-workspace-submit.js";
import { buildRelayPermissionOptions, RELAY_DEFAULT_PERMISSION_MODE } from "./relay-presentation.js";
import { formatWrittenError } from "./written-errors.js";
import {
  EmptyEngineScanBar,
  IdentitySelect,
  WorkspaceSelect,
  makeEmptyScanAction,
  makeInteractiveScanHandler,
  pickPreferredInteractiveIdentity,
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  resolveQuickDeriveInteractiveKey,
  toInteractiveIdentityOptions,
  toWorkspaceSelectOption,
  useWrittenIdentityContext,
  type WorkspaceQuickCreateInput,
  type WorkspaceQuickCreateResult,
  type WorkspaceSelectHandle,
} from "./v21-widgets.js";
import {
  decodeSecretaryIdentityKey,
  type RelayIdentityRef,
  type RelayThreadMeta,
  type StandardIdentityItem,
  type WorkspaceItem,
} from "./types.js";

export interface RelayCreateDrawerProps {
  open: boolean;
  defaultWorkspaceId?: string;
  workspaces: readonly WorkspaceItem[];
  identities: readonly StandardIdentityItem[];
  onClose: () => void;
  onRefreshCatalog?: () => Promise<void>;
  onCreated: (meta: RelayThreadMeta) => void;
}

function pickInitialRelayWorkspace(
  workspaces: readonly WorkspaceItem[],
  defaultWorkspaceId?: string,
): string {
  if (defaultWorkspaceId && workspaces.some((ws) => ws.id === defaultWorkspaceId && !ws.archived)) {
    return defaultWorkspaceId;
  }
  const active = workspaces.filter((ws) => !ws.archived);
  const recent = readRecentWorkspaceIds();
  for (const id of recent) {
    if (active.some((ws) => ws.id === id)) return id;
  }
  return active[0]?.id ?? "";
}

export function RelayCreateDrawer({
  open,
  defaultWorkspaceId,
  workspaces,
  identities,
  onClose,
  onRefreshCatalog,
  onCreated,
}: RelayCreateDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [workspaceId, setWorkspaceId] = useState("");
  const [identityKey, setIdentityKey] = useState("");
  const [permissionMode, setPermissionMode] = useState<ExecutionPermissionMode>(RELAY_DEFAULT_PERMISSION_MODE);
  const [workspaceIsolation, setWorkspaceIsolation] = useState(false);
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [localCreatedWorkspaces, setLocalCreatedWorkspaces] = useState<WorkspaceItem[]>([]);
  const [unarchivedWorkspaceIds, setUnarchivedWorkspaceIds] = useState<string[]>([]);

  const wasOpenRef = useRef(false);
  const { quotaMap, quotaAccounts, adapterCapabilities, openQuickDerive, openScanHarness } = useWrittenIdentityContext();
  const handleScanHarness = makeInteractiveScanHandler(
    openScanHarness,
    (key) => {
      setIdentityKey(key);
    },
    (text) => toast.push({ tone: "error", text }),
  );

  const mergedWorkspaces = useMemo(() => {
    const unarchivedSet = new Set(unarchivedWorkspaceIds);
    const known = new Set(workspaces.map((ws) => ws.id));
    const extras = localCreatedWorkspaces.filter((ws) => !known.has(ws.id));
    const combined = extras.length ? [...extras, ...workspaces] : workspaces;
    if (unarchivedSet.size === 0) return combined;
    return combined.map((ws) => (unarchivedSet.has(ws.id) ? { ...ws, archived: false } : ws));
  }, [localCreatedWorkspaces, unarchivedWorkspaceIds, workspaces]);

  const standaloneWorkspaces = useMemo(
    () => mergedWorkspaces.filter((ws) => !ws.hasGroup),
    [mergedWorkspaces],
  );

  const workspaceOptions = useMemo(
    () => standaloneWorkspaces.map(toWorkspaceSelectOption),
    [standaloneWorkspaces],
  );

  const allWorkspaceOptions = useMemo(
    () => mergedWorkspaces.map(toWorkspaceSelectOption),
    [mergedWorkspaces],
  );

  const { options: richIdentityOptions } = useMemo(
    () => toInteractiveIdentityOptions(identities, quotaMap, adapterCapabilities, undefined, undefined, quotaAccounts),
    [identities, quotaMap, quotaAccounts, adapterCapabilities],
  );

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      setSubmitAttempted(false);
      setSaving(false);
      setLocalCreatedWorkspaces([]);
      setUnarchivedWorkspaceIds([]);
      return;
    }
    const preferredWs = pickInitialRelayWorkspace(standaloneWorkspaces, defaultWorkspaceId);
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      const preferredIdentity = pickPreferredInteractiveIdentity(identities, adapterCapabilities, {
        allowWithIssues: true,
      });
      setWorkspaceId(preferredWs);
      setIdentityKey(preferredIdentity);
      setPermissionMode(RELAY_DEFAULT_PERMISSION_MODE);
      setWorkspaceIsolation(false);
      setTitle("");
      setSubmitAttempted(false);
      return;
    }
    if (preferredWs) {
      setWorkspaceId((prev) =>
        prev && standaloneWorkspaces.some((ws) => ws.id === prev) ? prev : preferredWs,
      );
    } else {
      setWorkspaceId((prev) => (prev && standaloneWorkspaces.some((ws) => ws.id === prev) ? prev : ""));
    }
  }, [open, defaultWorkspaceId, standaloneWorkspaces, identities, adapterCapabilities]);

  const handleQuickCreateWorkspace = useCallback(
    async (input: WorkspaceQuickCreateInput): Promise<WorkspaceQuickCreateResult> => {
      if (!bridge) throw new Error(t("written.relay.create.notConnected", "当前未连接到本地服务。"));
      const explicitRoot = input.rootPath?.trim();
      const storageParentDir = input.storageParentDir?.trim();
      const created = await bridge.invoke<WorkspaceItem>("workspaces.quickCreate", {
        name: input.name,
        ...(explicitRoot ? { rootPath: explicitRoot } : {}),
        ...(input.id ? { id: input.id } : {}),
        ...(input.targets?.length ? { targets: input.targets, ...(input.targetMode ? { targetMode: input.targetMode } : {}) } : {}),
        ...(storageParentDir ? { storageParentDir } : {}),
        ...(input.tags?.length ? { tags: input.tags } : {}),
      });
      setLocalCreatedWorkspaces((prev) => [
        { ...created, archived: false, hasGroup: false },
        ...prev.filter((item) => item.id !== created.id),
      ]);
      setWorkspaceId(created.id);
      if (onRefreshCatalog) {
        await onRefreshCatalog().catch(() => undefined);
      }
      return created;
    },
    [bridge, onRefreshCatalog],
  );

  const handleUnarchiveWorkspace = useCallback(
    async (targetWorkspaceId: string) => {
      if (!bridge) throw new Error(t("written.relay.create.notConnected", "当前未连接到本地服务。"));
      await bridge.invoke("workspaces.setArchived", { workspaceId: targetWorkspaceId, archived: false });
      setUnarchivedWorkspaceIds((prev) => (prev.includes(targetWorkspaceId) ? prev : [...prev, targetWorkspaceId]));
      if (onRefreshCatalog) {
        await onRefreshCatalog().catch(() => undefined);
      }
    },
    [bridge, onRefreshCatalog],
  );

  const workspaceSelectRef = useRef<WorkspaceSelectHandle | null>(null);
  const titleTooLongError =
    Array.from(title.trim()).length > 120
      ? t("written.relay.rename.tooLongErr", "标题不超过 120 字。")
      : undefined;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bridge || saving) return;
    setSubmitAttempted(true);
    const wsPreflight = validateInlineWorkspaceBeforeSubmit(workspaceSelectRef.current, workspaceId);
    if (!wsPreflight.ok) {
      if (wsPreflight.reason === "missing-workspace") {
        toast.push({
          tone: "error",
          text: t("written.relay.create.workspaceRequiredErr", "请先选择一个工作区，或点击右侧「+ 新建工作区」就地创建。"),
        });
        focusFormField("relay-create-ws");
      }
      return;
    }
    if (titleTooLongError) {
      toast.push({ tone: "error", text: titleTooLongError });
      focusFormField("relay-create-title");
      return;
    }
    const decoded = decodeSecretaryIdentityKey(identityKey);
    const identityRef: RelayIdentityRef | undefined = decoded.identity
      ? { identity: decoded.identity }
      : decoded.harness
        ? { harness: decoded.harness }
        : undefined;

    setSaving(true);
    try {
      const wsResolved = await resolveInlineWorkspaceForSubmit(workspaceSelectRef.current, workspaceId);
      if (!wsResolved.ok) {
        if (wsResolved.reason === "missing-workspace") {
          toast.push({
            tone: "error",
            text: t("written.relay.create.workspaceRequiredErr", "请先选择一个工作区，或点击右侧「+ 新建工作区」就地创建。"),
          });
          focusFormField("relay-create-ws");
        }
        return;
      }
      const resolvedWorkspaceId = wsResolved.workspaceId;
      const meta = await bridge.invoke<RelayThreadMeta>("relay.create", {
        workspaceId: resolvedWorkspaceId,
        permissionMode,
        ...(workspaceIsolation ? { workspaceIsolation: true } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(identityRef ? { identityRef } : {}),
      });
      recordRecentWorkspace(resolvedWorkspaceId);
      onCreated(meta);
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatWrittenError(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <LightDialog
      open={open}
      size="md"
      className="written-relay-create-dialog"
      busy={saving}
      onClose={onClose}
      eyebrow={t("written.relay.create.eyebrow", "多身份接力工作台 · <workspace>/.hikoo/relay/")}
      title={t("written.relay.create.title", "新建多身份接力线程")}
      footer={
        <>
          {!workspaceId && (
            <span className="written-relay-create-footer-hint">
              {t(
                "written.relay.create.footerNoWsHint",
                "请先选择工作区，或填写上方「新建工作区」后直接创建",
              )}
            </span>
          )}
          <Button size="small" disabled={saving} onClick={onClose}>
            {t("written.action.cancel", "取消")}
          </Button>
          <Button
            size="small"
            variant="primary"
            type="submit"
            form="relay-create-form"
            busy={saving}
          >
            {t("written.relay.create.submit", "创建接力线程")}
          </Button>
        </>
      }
    >
      <div className="written-drawer-form">
        <form id="relay-create-form" className="sp-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <Notice
            tone="info"
            text={t(
              "written.relay.create.notice",
              "接力工作台在同一对话流中随时切换不同 AI 身份或原生引擎，自动通过统一检查点与增量原文衔接上下文，并支持 /handoff [焦点] 随时开启纯净新会话。",
            )}
          />

          <Field
            label={t("written.relay.create.workspaceLabel", "绑定工作区")}
            htmlFor="relay-create-ws"
            required
            reserveMessageSlot
            error={
              submitAttempted && !workspaceId && !workspaceSelectRef.current?.isCreateOpen()
                ? t("written.relay.create.workspaceRequiredErr", "请先选择一个工作区，或点击右侧「+ 新建工作区」就地创建。")
                : undefined
            }
            hint={t("written.relay.create.workspaceHint", "仅展示未绑定项目组的独立工作区；支持搜索、标签筛选与就地新建工作区")}
          >
            <WorkspaceSelect
              id="relay-create-ws"
              actionRef={workspaceSelectRef}
              size="small"
              label={t("written.relay.create.workspaceLabel", "绑定工作区")}
              hideLabel
              options={workspaceOptions}
              allWorkspaces={allWorkspaceOptions}
              value={workspaceId}
              placeholder={t("written.relay.create.workspacePlaceholder", "搜索或选择独立工作区…")}
              emptyHint={t(
                "written.relay.create.workspaceEmptyHint",
                "暂无可用独立工作区（已绑定项目组的工作区不可用于多身份工作台），请点击右侧「+ 新建工作区」就地创建。",
              )}
              onChange={(nextId) => {
                setWorkspaceId(nextId);
              }}
              onCreateWorkspace={handleQuickCreateWorkspace}
              onUnarchiveWorkspace={handleUnarchiveWorkspace}
              duplicateUnavailableHint={(existing) =>
                existing.hasGroup
                  ? t(
                      "written.relay.create.workspaceBoundDup",
                      "该目录已绑定项目组「{name}」，多身份工作台仅可使用独立工作区，请改选或新建其他目录。",
                      { name: existing.groupName ?? existing.name },
                    )
                  : null
              }
            />
          </Field>

          <Field
            label={t("written.relay.create.identityLabel", "初始执笔身份（可选）")}
            hint={t("written.relay.create.identityHint", "每发一轮前均可直接在输入框旁切换其他身份，原会话自动保活")}
          >
            <IdentitySelect
              options={richIdentityOptions}
              value={identityKey}
              allowEmpty
              emptyLabel={t("written.relay.create.identityEmptyLabel", "（进入后自选）")}
              placeholder={t("written.relay.create.identityPlaceholder", "请选择本机原生引擎或自定义身份")}
              emptyAction={makeEmptyScanAction(handleScanHarness)}
              onChange={setIdentityKey}
              footerAction={{
                label: t("written.relay.composer.quickDerive", "+ 快速派生身份"),
                onClick: () =>
                  openQuickDerive((created) => {
                    const nextKey = resolveQuickDeriveInteractiveKey(created, adapterCapabilities);
                    if (!nextKey) {
                      toast.push({
                        tone: "error",
                        text: t(
                          "written.relay.composer.quickDeriveDispatchOnly",
                          "刚派生的身份属于「仅群聊派发」桌面适配器，不支持用于接力；身份已创建但未换绑。",
                        ),
                      });
                      return;
                    }
                    setIdentityKey(nextKey);
                  }),
              }}
            />
            <EmptyEngineScanBar visible={richIdentityOptions.length === 0} onScan={handleScanHarness} />
          </Field>

          <Field
            label={t("written.relay.permission.label", "执行权限")}
            htmlFor="relay-create-permission"
            hint={t(
              "written.relay.permission.createHint",
              "控制接力线程内 AI 身份读写文件与执行终端命令的授权级别；默认完全自主执行，创建后可在空闲时随时切换。",
            )}
          >
            <Select
              id="relay-create-permission"
              ariaLabel={t("written.relay.permission.aria", "线程执行权限")}
              options={buildRelayPermissionOptions()}
              value={permissionMode}
              disabled={saving}
              onChange={(next) => {
                if (isExecutionPermissionMode(next)) setPermissionMode(next);
              }}
            />
          </Field>

          <label className="sp-check" data-relay-create-isolation="">
            <input
              type="checkbox"
              checked={workspaceIsolation}
              disabled={saving}
              onChange={(e) => setWorkspaceIsolation(e.target.checked)}
            />
            <span>{t("written.relay.isolation.enableLabel", "启用工作区隔离")}</span>
            <small>
              {t(
                "written.relay.isolation.createHint",
                "默认不套外层沙箱；开启后按该工作区的沙箱策略限制文件与本机端口（创建后可在空闲时切换）。",
              )}
            </small>
          </label>

          <Field
            label={t("written.relay.create.titleLabel", "线程标题（可选）")}
            htmlFor="relay-create-title"
            error={titleTooLongError}
          >
            <input
              id="relay-create-title"
              data-drawer-autofocus=""
              className="sp-input"
              aria-invalid={titleTooLongError ? "true" : undefined}
              value={title}
              placeholder={t("written.relay.create.titlePlaceholder", "例如：架构排查与补丁联调（留空自动取首条消息）")}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
        </form>
      </div>
    </LightDialog>
  );
}
