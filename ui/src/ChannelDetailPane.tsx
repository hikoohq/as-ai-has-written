import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AdvancedSection,
  AvatarBadge,
  Button,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  ConfirmDialog,
  deepEqualSlice,
  DetailBar,
  Field,
  HelpTip,
  Notice,
  PageSaveBar,
  Select,
  StatusBadge,
  usePageDraftState,
  usePaperToast,
  formatVortexError,
  useUiBridge,
  useUiLocale,
  type ActionMenuItem,
  type AdvancedSummaryItem,
  type ConfigSubTabItem,
  type PageSaveBarDirtySection,
  type PageSaveValidationIssue,
} from "@hikoo-core/ai-weaver-ui/react";
import { ChannelAccessSections } from "./ChannelAccessSections.js";
import {
  formatChannelError,
  resolveChannelFieldPlaceholder,
} from "./channel-field-validation.js";
import {
  formatAuthActionSuccessText,
  parseChannelAuthFailureReason,
  resolveAuthFlowHintTone,
  resolveChannelAuthFlowPresentation,
  resolvePostQrActionFeedback,
  resolveWebhookSyncActionFeedback,
  sanitizeChannelAuthText,
  selectAuthActionFailureMessage,
  type ChannelActionNoticeInput,
  type ChannelAuthFlowLike,
} from "./wechat-auth-flow.js";
import { t } from "./i18n.js";
import {
  channelAccountKey,
  channelAccountTitle,
  channelLabelOf,
  channelStateMeta,
  describeChannelMatchedEgress,
  Icon,
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  type ChannelAccountItem,
  type ChannelAuthActionInput,
  type ChannelConfigField,
  type ChannelSecretRevealResponse,
  type NetworkRoutingConfig,
  type QrMatrixData,
  type SecretarySummary,
} from "./types.js";

function QrMatrixSvg({ qr }: { qr: QrMatrixData }) {
  const { size, modules } = qr;
  if (!size || modules.length < size * size) return null;
  const cells: string[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y * size + x] === "1") cells.push(`M${x},${y}h1v1h-1z`);
    }
  }
  return (
    <div className="written-qr-frame" role="img" aria-label="渠道登录二维码">
      <svg viewBox={`-2 -2 ${size + 4} ${size + 4}`} className="written-qr-svg" shapeRendering="crispEdges">
        <rect x={-2} y={-2} width={size + 4} height={size + 4} className="written-qr-bg" />
        <path d={cells.join("")} className="written-qr-fg" />
      </svg>
    </div>
  );
}

export interface ChannelDetailPaneProps {
  account: ChannelAccountItem;
  networkRouting?: NetworkRoutingConfig;
  secretaries: SecretarySummary[];
  active: boolean;
  onBack?: () => void;
  onRefresh: () => Promise<void>;
  onDirtyChange?: (dirty: boolean, dirtyLabels: string[]) => void;
  onDeleted?: (pluginId: string, accountId: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export interface ChannelPageDraft {
  label: string;
  secretaryId: string;
  egressNodeId: string;
  enabled: boolean;
  fields: Record<string, string | boolean>;
  /** Pending Vault mutations: non-empty string = set/overwrite, null = clear, absent = unchanged. */
  secrets: Record<string, string | null>;
}

export function normalizeSecretDrafts(
  secrets: Readonly<Record<string, string | null>>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(secrets)) {
    if (val === null) {
      out[key] = null;
    } else if (val.trim().length > 0) {
      out[key] = val.trim();
    }
  }
  return out;
}

function equalChannelDraft(a: ChannelPageDraft, b: ChannelPageDraft): boolean {
  return (
    a.label === b.label &&
    a.secretaryId === b.secretaryId &&
    a.egressNodeId === b.egressNodeId &&
    a.enabled === b.enabled &&
    deepEqualSlice(a.fields, b.fields) &&
    deepEqualSlice(normalizeSecretDrafts(a.secrets), normalizeSecretDrafts(b.secrets))
  );
}

/**
 * 3-way server refresh merge: fields untouched by the user (draft === prevBaseline)
 * absorb server updates (e.g. QR login auto-enabling account) without clobbering on save.
 */
export function mergeChannelServerRefresh(
  draft: ChannelPageDraft,
  prevBaseline: ChannelPageDraft,
  nextBaseline: ChannelPageDraft,
): ChannelPageDraft {
  const mergedFields: Record<string, string | boolean> = {};
  const allKeys = new Set([
    ...Object.keys(draft.fields),
    ...Object.keys(prevBaseline.fields),
    ...Object.keys(nextBaseline.fields),
  ]);
  for (const key of allKeys) {
    const val =
      draft.fields[key] === prevBaseline.fields[key] ? nextBaseline.fields[key] : draft.fields[key];
    if (val !== undefined) mergedFields[key] = val;
  }
  return {
    label: draft.label === prevBaseline.label ? nextBaseline.label : draft.label,
    secretaryId: draft.secretaryId === prevBaseline.secretaryId ? nextBaseline.secretaryId : draft.secretaryId,
    egressNodeId: draft.egressNodeId === prevBaseline.egressNodeId ? nextBaseline.egressNodeId : draft.egressNodeId,
    enabled: draft.enabled === prevBaseline.enabled ? nextBaseline.enabled : draft.enabled,
    fields: mergedFields,
    secrets: draft.secrets,
  };
}

export interface ChannelValidationError {
  tab: "secrets" | "params";
  fieldKey: string;
  label: string;
  kind: "secret" | "required" | "number" | "format";
  message?: string;
}

export function validateChannelSaveDraft(params: {
  pluginId?: string;
  enabled: boolean;
  secretFields: readonly ChannelConfigField[];
  regularFields: readonly ChannelConfigField[];
  fields: Readonly<Record<string, string | boolean>>;
  normalizedSecrets: Readonly<Record<string, string | null>>;
}): ChannelValidationError | null {
  const { pluginId = "", enabled, secretFields, regularFields, fields, normalizedSecrets } = params;
  if (enabled) {
    for (const field of secretFields) {
      if (!field.required) continue;
      const pending = normalizedSecrets[field.key];
      const willExist = pending === null ? false : typeof pending === "string" || Boolean(field.configured);
      if (!willExist) {
        return { tab: "secrets", fieldKey: field.key, label: field.label, kind: "secret" };
      }
    }
    for (const field of regularFields) {
      if (field.readOnly || !field.required || field.kind === "boolean") continue;
      if (String(fields[field.key] ?? "").trim() === "") {
        return { tab: "params", fieldKey: field.key, label: field.label, kind: "required" };
      }
    }
  }
  for (const field of regularFields) {
    if (field.readOnly || field.kind !== "number") continue;
    const text = String(fields[field.key] ?? "").trim();
    if (text !== "" && !Number.isFinite(Number(text))) {
      return { tab: "params", fieldKey: field.key, label: field.label, kind: "number" };
    }
  }
  return null;
}

export function ChannelDetailPane({
  account,
  networkRouting,
  secretaries,
  active,
  onBack,
  onRefresh,
  onDirtyChange,
  onDeleted,
  onStatus,
}: ChannelDetailPaneProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const { pluginId, accountId } = account;
  const accountKey = channelAccountKey(pluginId, accountId);
  const platformName = channelLabelOf(account);
  const displayTitle = channelAccountTitle(account);
  const stateMeta = channelStateMeta(account.state, account.authFlow);

  const [subTab, setSubTab] = useState<"connection" | "secrets" | "params">("connection");
  const serverFields = useMemo(() => {
    const next: Record<string, string | boolean> = {};
    for (const f of account.fields) {
      if (f.kind === "secret" || f.value === undefined) continue;
      next[f.key] = f.kind === "number" ? String(f.value) : (f.value as string | boolean);
    }
    return next;
  }, [account.fields]);
  const serverDraft = useMemo<ChannelPageDraft>(
    () => ({
      label: account.label ?? "",
      secretaryId: account.secretaryId ?? "",
      egressNodeId: account.egressNodeId ?? "",
      enabled: account.enabled,
      fields: serverFields,
      secrets: {},
    }),
    [account.label, account.secretaryId, account.egressNodeId, account.enabled, serverFields],
  );
  const pageDraft = usePageDraftState<ChannelPageDraft>(serverDraft, {
    entityKey: accountKey,
    isEqual: equalChannelDraft,
  });
  const syncedBaselineRef = useRef<{ key: string; snapshot: ChannelPageDraft }>({
    key: accountKey,
    snapshot: serverDraft,
  });
  useLayoutEffect(() => {
    const prev = syncedBaselineRef.current;
    if (prev.key !== accountKey) {
      syncedBaselineRef.current = { key: accountKey, snapshot: serverDraft };
      return;
    }
    if (!equalChannelDraft(prev.snapshot, serverDraft)) {
      const prevBase = prev.snapshot;
      syncedBaselineRef.current = { key: accountKey, snapshot: serverDraft };
      pageDraft.setDraft((cur) => {
        const merged = mergeChannelServerRefresh(cur, prevBase, serverDraft);
        return equalChannelDraft(cur, merged) ? cur : merged;
      });
    }
  }, [accountKey, serverDraft, pageDraft.setDraft]);
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, string>>({});
  const [revealingKey, setRevealingKey] = useState<string | null>(null);
  const revealEpochRef = useRef(0);
  const [savingPage, setSavingPage] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRebindSave, setConfirmRebindSave] = useState(false);
  const toast = usePaperToast();
  const pushActionNotice = (notice: ChannelActionNoticeInput | null) => {
    if (!notice || !notice.text) return;
    const preview = resolveChannelAuthFlowPresentation({
      authFlow: account.authFlow as ChannelAuthFlowLike | undefined,
      actions,
      lastError: account.lastError,
      actionNotice: notice,
      authBannerVisible: effectiveSubTab === "connection" && hasAuthFlowSection,
    });
    if (!preview.suppressActionNotice) {
      toast.push({
        tone: notice.tone,
        text: notice.text,
        ...(notice.tone === "ok" ? { sound: "knock" as const } : {}),
      });
    }
  };
  const [pendingQrResult, setPendingQrResult] = useState<{
    seq: number;
    accountKey: string;
    kind: "startQr" | "recheckQr";
    outcome: "ok" | "error";
    errorMessage?: string;
  } | null>(null);
  const qrResultSeqRef = useRef(0);
  const linkingRef = useRef<{ accountKey: string; active: boolean; wasDisabled: boolean }>({
    accountKey,
    active: false,
    wasDisabled: false,
  });

  useEffect(() => {
    revealEpochRef.current += 1;
    linkingRef.current = { accountKey, active: false, wasDisabled: false };
    setSubTab("connection");
    setRevealedSecrets({});
    setRevealingKey(null);
    setSaveError("");
    setPhoneNumber("");
    setConfirmDelete(false);
    setConfirmRebindSave(false);
  }, [accountKey]);

  useEffect(() => {
    if (!active) {
      revealEpochRef.current += 1;
      setRevealedSecrets({});
      setRevealingKey(null);
    }
  }, [active]);

  useEffect(() => () => {
    revealEpochRef.current += 1;
    setRevealedSecrets({});
  }, []);

  const secretaryOptions = useMemo(() => {
    const opts = [
      { value: "", label: t("written.channels.field.secretaryNone", "暂不绑定秘书") },
      ...secretaries.map((s) => ({
        value: s.id,
        label: `${s.name}${secretaries.filter((other) => other.name.trim() === s.name.trim()).length > 1 ? ` · ${t("written.channels.field.secretaryDuplicate", "同名秘书")}` : ""}${!s.enabled ? " · 已停用" : ""}`,
      })),
    ];
    if (account.secretaryId && !secretaries.some((s) => s.id === account.secretaryId)) {
      opts.push({ value: account.secretaryId, label: t("written.channels.field.secretaryMissing", "已移除的秘书（原 ID：{id}）", { id: account.secretaryId }) });
    }
    return opts;
  }, [locale, secretaries, account.secretaryId]);

  const boundSecretaryName = useMemo(
    () =>
      account.secretaryId
        ? (secretaries.find((s) => s.id === account.secretaryId)?.name ?? t("written.channels.field.secretaryMissingShort", "已移除的秘书"))
        : undefined,
    [locale, secretaries, account.secretaryId],
  );

  const egressNodeOptions = useMemo(() => {
    const opts = [
      { value: "", label: t("written.channels.field.egressAuto", "跟随出口路由规则（推荐）") },
      { value: PROXY_NODE_DIRECT, label: t("written.channels.field.egressDirect", "直连（DIRECT）") },
      { value: PROXY_NODE_SYSTEM, label: t("written.channels.field.egressSystem", "跟随系统代理（SYSTEM）") },
      ...(networkRouting?.nodes ?? [])
        .filter((node) => node.enabled !== false)
        .map((node) => ({
          value: node.id,
          label: `${node.name} (${node.protocol.toUpperCase()} ${node.host}:${node.port})`,
        })),
    ];
    if (account.egressNodeId && !opts.some((o) => o.value === account.egressNodeId)) {
      const disabledNode = networkRouting?.nodes.find((n) => n.id === account.egressNodeId);
      opts.push({
        value: account.egressNodeId,
        label: disabledNode
          ? `${disabledNode.name}（已停用）`
          : `${account.egressNodeId}（节点已不存在）`,
      });
    }
    return opts;
  }, [locale, networkRouting, account.egressNodeId]);

  const egressHint = useMemo(() => {
    if (pageDraft.draft.egressNodeId) {
      return t(
        "written.channels.egressPinnedHint",
        "已为该账号固定出站节点；清空或切回「跟随出口路由规则」后将按「网关 → 网络代理」顺序自动裁决。",
      );
    }
    return describeChannelMatchedEgress(pluginId, networkRouting, account.fields);
  }, [locale, pageDraft.draft.egressNodeId, account.fields, pluginId, networkRouting]);

  const secretFields = useMemo(
    () => account.fields.filter((f): f is Extract<ChannelConfigField, { kind: "secret" }> => f.kind === "secret"),
    [account.fields],
  );
  const regularFields = useMemo(() => account.fields.filter((f) => f.kind !== "secret"), [account.fields]);
  const hasEditableRegular = useMemo(() => regularFields.some((f) => !f.readOnly), [regularFields]);
  const actions = account.actions ?? [];
  const hasActiveAuthFlow = Boolean(
    account.authFlow?.qr || account.authFlow?.pairingCode || actions.includes("cancelQr"),
  );
  const isLinked =
    actions.includes("logout") &&
    !actions.includes("startQr") &&
    !actions.includes("cancelQr") &&
    !account.authFlow?.qr &&
    !account.authFlow?.pairingCode;

  useEffect(() => {
    if (linkingRef.current.accountKey !== accountKey) {
      linkingRef.current = { accountKey, active: false, wasDisabled: false };
    }
    if (hasActiveAuthFlow) {
      if (!linkingRef.current.active) {
        linkingRef.current = { accountKey, active: true, wasDisabled: !account.enabled };
      }
      return;
    }
    if (!linkingRef.current.active) return;

    if (isLinked) {
      const { wasDisabled } = linkingRef.current;
      linkingRef.current = { accountKey, active: false, wasDisabled: false };
      if (account.state === "error") {
        return;
      }
      const notice = !account.enabled
        ? {
            tone: "info" as const,
            text: "扫码/设备关联成功，当前渠道处于停用状态，如需启用请勾选「启用此渠道账号」并保存。",
          }
        : wasDisabled
          ? { tone: "ok" as const, text: "扫码/设备关联成功，渠道已自动启用。" }
          : {
              tone: "ok" as const,
              text:
                account.state === "connected"
                  ? "扫码/设备关联成功，渠道已恢复连接。"
                  : "扫码/设备关联成功，渠道已启用，正在恢复连接。",
            };
      pushActionNotice(notice);
      onStatus(`${displayTitle}：${notice.text}`);
      return;
    }

    if (
      account.state === "error" &&
      busyAction !== "action:startQr" &&
      busyAction !== "action:recheckQr" &&
      busyAction !== "action:startCode"
    ) {
      linkingRef.current = { accountKey, active: false, wasDisabled: false };
    }
  }, [accountKey, hasActiveAuthFlow, isLinked, account.enabled, account.state, busyAction, displayTitle, onStatus]);

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      onStatus(`已复制${label}。`);
    } catch {
      onStatus(`无法自动复制${label}，请手动选取复制。`, true);
    }
  };

  const setSecretInput = (key: string, value: string) => {
    setSaveError("");
    pageDraft.setDraft((prev) => {
      const nextSecrets = { ...prev.secrets };
      if (value.length === 0) {
        delete nextSecrets[key];
      } else {
        nextSecrets[key] = value;
      }
      return { ...prev, secrets: nextSecrets };
    });
  };

  const toggleClearSecret = (key: string) => {
    setSaveError("");
    pageDraft.setDraft((prev) => {
      const nextSecrets = { ...prev.secrets };
      if (nextSecrets[key] === null) {
        delete nextSecrets[key];
      } else {
        nextSecrets[key] = null;
      }
      return { ...prev, secrets: nextSecrets };
    });
  };

  const labelDirty = pageDraft.draft.label !== pageDraft.baseline.label;
  const secretaryDirty = pageDraft.draft.secretaryId !== pageDraft.baseline.secretaryId;
  const egressDirty = pageDraft.draft.egressNodeId !== pageDraft.baseline.egressNodeId;
  const enabledDirty = pageDraft.draft.enabled !== pageDraft.baseline.enabled;
  const connectionDirty = labelDirty || secretaryDirty || egressDirty || enabledDirty;
  const normalizedSecrets = useMemo(
    () => normalizeSecretDrafts(pageDraft.draft.secrets),
    [pageDraft.draft.secrets],
  );
  const secretsDirty = Object.keys(normalizedSecrets).length > 0;
  const fieldsDirty = useMemo(
    () => !deepEqualSlice(pageDraft.draft.fields, pageDraft.baseline.fields),
    [pageDraft.draft.fields, pageDraft.baseline.fields],
  );

  const channelIssueMessage = (issue: NonNullable<ReturnType<typeof validateChannelSaveDraft>>) =>
    issue.kind === "format" && issue.message
      ? issue.message
      : issue.kind === "secret"
        ? t(
            "written.channels.requiredSecret",
            "启用此渠道前必须配置必填凭据「{label}」（如需清除请先取消启用）。",
            { label: issue.label },
          )
        : issue.kind === "required"
          ? t("written.channels.requiredField", "启用此渠道前必须填写必填参数「{label}」。", {
              label: issue.label,
            })
          : t("written.channels.invalidNumber", "参数「{label}」请输入有效数字。", { label: issue.label });

  const validateBeforeSave = (
    submitted: ChannelPageDraft,
    submittedSecrets: Record<string, string | null>,
  ): boolean => {
    const issue = validateChannelSaveDraft({
      pluginId,
      enabled: submitted.enabled,
      secretFields,
      regularFields,
      fields: submitted.fields,
      normalizedSecrets: submittedSecrets,
    });
    if (!issue) return true;
    const msg = channelIssueMessage(issue);
    setSubTab(issue.tab);
    setSaveError(msg);
    onStatus(msg, true);
    return false;
  };

  const performSavePage = async () => {
    if (!bridge || savingPage) return;
    const submittedKey = accountKey;
    const submitted = pageDraft.draft;
    const submittedLabel = submitted.label.trim();
    const submittedSecrets = normalizeSecretDrafts(submitted.secrets);

    if (!validateBeforeSave(submitted, submittedSecrets)) return;

    const payloadFields: Record<string, unknown> = {};
    const savedFields: Record<string, string | boolean> = { ...submitted.fields };
    if (fieldsDirty && hasEditableRegular) {
      for (const f of regularFields) {
        if (f.readOnly) continue;
        const val = submitted.fields[f.key];
        if (f.kind === "number") {
          const text = String(val ?? "").trim();
          if (text !== "") {
            const num = Number(text);
            payloadFields[f.key] = num;
            savedFields[f.key] = String(num);
          }
        } else {
          payloadFields[f.key] = val;
        }
      }
    }

    const payload: Record<string, unknown> = { pluginId, accountId };
    if (submitted.label !== pageDraft.baseline.label) payload.label = submittedLabel;
    if (submitted.secretaryId !== pageDraft.baseline.secretaryId) payload.secretaryId = submitted.secretaryId || null;
    if (submitted.egressNodeId !== pageDraft.baseline.egressNodeId) payload.egressNodeId = submitted.egressNodeId || null;
    if (submitted.enabled !== pageDraft.baseline.enabled) {
      payload.enabled = submitted.enabled;
      if (!submitted.enabled) {
        linkingRef.current = { accountKey, active: false, wasDisabled: false };
      }
    }
    if (fieldsDirty && hasEditableRegular) payload.fields = payloadFields;
    if (Object.keys(submittedSecrets).length > 0) payload.secrets = submittedSecrets;

    setSavingPage(true);
    setSaveError("");
    try {
      if (Object.keys(submittedSecrets).length > 0) {
        revealEpochRef.current += 1;
        setRevealingKey(null);
      }
      await bridge.invoke("channels.save", payload);
      setConfirmRebindSave(false);
      if (Object.keys(submittedSecrets).length > 0) {
        revealEpochRef.current += 1;
        setRevealingKey(null);
        setRevealedSecrets((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(submittedSecrets)) delete next[key];
          return next;
        });
      }
      const committedSnapshot: ChannelPageDraft = {
        label: submittedLabel,
        secretaryId: submitted.secretaryId,
        egressNodeId: submitted.egressNodeId,
        enabled: submitted.enabled,
        fields: savedFields,
        secrets: {},
      };
      syncedBaselineRef.current = { key: submittedKey, snapshot: committedSnapshot };
      pageDraft.setDraft((cur) => (equalChannelDraft(cur, submitted) ? committedSnapshot : cur));
      pageDraft.commit(committedSnapshot, submittedKey);
      await onRefresh();
      pushActionNotice({ tone: "ok", text: t("written.channels.savedAll", "渠道账号配置已保存。") });
      onStatus(`${displayTitle}：${t("written.channels.savedAll", "渠道账号配置已保存。")}`);
    } catch (err) {
      const msg = formatChannelError(err);
      setSaveError(msg);
      onStatus(msg, true);
    } finally {
      setSavingPage(false);
    }
  };

  const handleSavePage = async () => {
    if (!bridge || savingPage) return;
    const submitted = pageDraft.draft;
    const submittedSecrets = normalizeSecretDrafts(submitted.secrets);
    if (!validateBeforeSave(submitted, submittedSecrets)) return;
    const prevSecId = account.secretaryId ?? "";
    const nextSecId = submitted.secretaryId;
    if (prevSecId && nextSecId && prevSecId !== nextSecId) {
      setConfirmRebindSave(true);
      return;
    }
    await performSavePage();
  };

  const handleResetPage = () => {
    setSaveError("");
    setConfirmRebindSave(false);
    pageDraft.reset();
  };

  const handleDeleteAccount = async () => {
    if (!bridge || busyAction) return;
    setBusyAction("delete");
    try {
      await bridge.invoke("channels.accounts.delete", { pluginId, accountId });
      setConfirmDelete(false);
      onStatus(t("written.channels.deletedStatus", "已删除渠道账号「{title}」并清空其本地加密凭据与登录态。", { title: displayTitle }));
      onDeleted?.(pluginId, accountId);
      await onRefresh();
    } catch (err) {
      const msg = formatVortexError(err);
      pushActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleReveal = async (key: string) => {
    if (key in revealedSecrets) {
      revealEpochRef.current += 1;
      setRevealingKey(null);
      setRevealedSecrets((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    if (!bridge || !active || revealingKey || savingPage) return;
    const epoch = revealEpochRef.current;
    setRevealingKey(key);
    try {
      const res = await bridge.invoke<ChannelSecretRevealResponse>("channels.secret.reveal", { pluginId, accountId, key });
      if (revealEpochRef.current !== epoch) return;
      setRevealedSecrets((prev) => ({ ...prev, [key]: res.value }));
    } catch (err) {
      if (revealEpochRef.current !== epoch) return;
      const msg = formatVortexError(err);
      pushActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      if (revealEpochRef.current === epoch) setRevealingKey(null);
    }
  };

  const runAuthAction = async (action: ChannelAuthActionInput["action"], params?: Record<string, unknown>) => {
    if (!bridge || busyAction) return;
    const isRecheck = action === "startQr" && params?.recheck === true;
    const busyKey = isRecheck ? "action:recheckQr" : `action:${action}`;
    if (action === "startQr" || action === "startCode") {
      if (!linkingRef.current.active || linkingRef.current.accountKey !== accountKey) {
        linkingRef.current = { accountKey, active: true, wasDisabled: !account.enabled };
      }
    } else if (action === "cancelQr" || action === "logout") {
      linkingRef.current = { accountKey, active: false, wasDisabled: false };
    }
    setBusyAction(busyKey);
    setPendingQrResult(null);
    try {
      const actionResult = await bridge.invoke("channels.auth.action", { pluginId, accountId, action, ...(params ? { params } : {}) });
      if (action === "startQr") {
        await onRefresh();
        setPendingQrResult({
          seq: ++qrResultSeqRef.current,
          accountKey,
          kind: isRecheck ? "recheckQr" : "startQr",
          outcome: "ok",
        });
      } else if (action === "webhookSync") {
        const feedback = resolveWebhookSyncActionFeedback(actionResult);
        pushActionNotice({ tone: feedback.tone, text: feedback.text, source: "other" });
        onStatus(`${displayTitle}：${feedback.text}`, feedback.isError);
        await onRefresh();
      } else {
        const okText = formatAuthActionSuccessText(action, params);
        const isLinkStart = action === "startCode";
        if (!isLinkStart || (linkingRef.current.active && linkingRef.current.accountKey === accountKey)) {
          pushActionNotice({ tone: "ok", text: okText, source: "other" });
          onStatus(`${displayTitle}：${okText}`);
        }
        await onRefresh();
      }
    } catch (err) {
      if ((action === "startQr" && !isRecheck) || action === "startCode") {
        linkingRef.current = { accountKey, active: false, wasDisabled: false };
      }
      const msg = selectAuthActionFailureMessage(err, formatVortexError(err));
      if (action === "startQr") {
        await onRefresh().catch(() => undefined);
        setPendingQrResult({
          seq: ++qrResultSeqRef.current,
          accountKey,
          kind: isRecheck ? "recheckQr" : "startQr",
          outcome: "error",
          errorMessage: msg,
        });
      } else {
        pushActionNotice({ tone: "error", text: msg, source: "other" });
        onStatus(msg, true);
        await onRefresh().catch(() => undefined);
      }
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    if (!pendingQrResult) return;
    if (pendingQrResult.accountKey !== accountKey) {
      setPendingQrResult(null);
      return;
    }
    const feedback = resolvePostQrActionFeedback({
      kind: pendingQrResult.kind,
      outcome: pendingQrResult.outcome,
      displayTitle,
      errorMessage: pendingQrResult.errorMessage,
      authFlow: account.authFlow as ChannelAuthFlowLike | undefined,
      actions,
      lastError: account.lastError,
    });
    pushActionNotice(feedback.notice);
    if (feedback.statusText) {
      onStatus(feedback.statusText, feedback.statusError);
    }
    setPendingQrResult(null);
  }, [pendingQrResult, accountKey, displayTitle, account.authFlow, actions, account.lastError, onStatus]);

  const effectiveSubTab: "connection" | "secrets" | "params" =
    (subTab === "secrets" && secretFields.length === 0) || (subTab === "params" && regularFields.length === 0)
      ? "connection"
      : subTab;

  const hasAuthFlowSection =
    Boolean(
      account.authFlow?.qr ||
        account.authFlow?.pairingCode ||
        parseChannelAuthFailureReason((account.authFlow as ChannelAuthFlowLike | undefined)?.reason),
    ) ||
    actions.some((a) => a === "startQr" || a === "cancelQr" || a === "startCode" || a === "logout");

  const authFlowView = resolveChannelAuthFlowPresentation({
    authFlow: account.authFlow as ChannelAuthFlowLike | undefined,
    actions,
    lastError: account.lastError,
    authBannerVisible: effectiveSubTab === "connection" && hasAuthFlowSection,
  });

  const dirtySections = useMemo<PageSaveBarDirtySection[]>(() => {
    const out: PageSaveBarDirtySection[] = [];
    if (connectionDirty) {
      out.push({
        id: "connection",
        label: t("written.channels.tab.connection", "归属与连接"),
        onJump: () => setSubTab("connection"),
      });
    }
    if (secretsDirty && secretFields.length > 0) {
      out.push({
        id: "secrets",
        label: t("written.channels.tab.secrets", "加密凭据"),
        onJump: () => setSubTab("secrets"),
      });
    }
    if (fieldsDirty && regularFields.length > 0) {
      out.push({
        id: "params",
        label: t("written.channels.tab.params", "参数配置"),
        onJump: () => setSubTab("params"),
      });
    }
    return out;
  }, [locale, connectionDirty, secretsDirty, secretFields.length, fieldsDirty, regularFields.length]);

  const dirtyLabels = useMemo(() => dirtySections.map((s) => s.label), [dirtySections]);

  useEffect(() => {
    onDirtyChange?.(pageDraft.dirty, dirtyLabels);
  }, [pageDraft.dirty, dirtyLabels, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false, []), [onDirtyChange]);

  const validationIssues = useMemo<PageSaveValidationIssue[]>(() => {
    if (!pageDraft.dirty) return [];
    const issue = validateChannelSaveDraft({
      pluginId,
      enabled: pageDraft.draft.enabled,
      secretFields,
      regularFields,
      fields: pageDraft.draft.fields,
      normalizedSecrets,
    });
    if (!issue) return [];
    const message = channelIssueMessage(issue);
    return [
      {
        fieldId: issue.kind === "secret" ? `wch-secret-${issue.fieldKey}` : `wch-field-${issue.fieldKey}`,
        label: issue.label,
        message,
        tabId: issue.tab,
      },
    ];
  }, [pluginId, pageDraft.dirty, pageDraft.draft.enabled, pageDraft.draft.fields, secretFields, regularFields, normalizedSecrets, locale]);

  const countChTabIssues = (tab: "connection" | "secrets" | "params") =>
    validationIssues.filter((i) => i.tabId === tab).length;

  const subTabItems: ConfigSubTabItem<"connection" | "secrets" | "params">[] = [
    { id: "connection", label: t("written.channels.tab.connection", "归属与连接"), dirty: connectionDirty },
    {
      id: "secrets",
      label: t("written.channels.tab.secrets", "加密凭据"),
      dirty: secretsDirty,
      hidden: secretFields.length === 0,
      ...(countChTabIssues("secrets") > 0 ? { badge: countChTabIssues("secrets"), badgeTone: "error" as const } : {}),
    },
    {
      id: "params",
      label: t("written.channels.tab.params", "参数配置"),
      dirty: fieldsDirty,
      hidden: regularFields.length === 0,
      ...(countChTabIssues("params") > 0 ? { badge: countChTabIssues("params"), badgeTone: "error" as const } : {}),
    },
  ];

  const channelMoreItems: ActionMenuItem[] = [
    {
      id: "test",
      label: t("written.channels.testConn", "测试连接"),
      disabled: busyAction === "action:test",
      hidden: !actions.includes("test"),
      onSelect: () => void runAuthAction("test"),
    },
    {
      id: "webhookSync",
      label: t("written.channels.syncWebhook", "同步 Webhook"),
      disabled: busyAction === "action:webhookSync",
      hidden: !actions.includes("webhookSync"),
      onSelect: () => void runAuthAction("webhookSync"),
    },
    {
      id: "refresh",
      label: t("written.action.refresh", "刷新"),
      icon: <Icon name="refresh" />,
      separatorBefore: actions.includes("test") || actions.includes("webhookSync"),
      onSelect: () => void onRefresh(),
    },
    {
      id: "delete",
      label: t("written.channels.deleteAccount", "删除账号"),
      icon: <Icon name="trash" />,
      danger: true,
      separatorBefore: true,
      onSelect: () => setConfirmDelete(true),
    },
  ];

  return (
    <>
      <DetailBar
        className="written-detail-bar"
        onBack={onBack}
        backLabel={t("written.action.back", "返回")}
        leading={<AvatarBadge name={platformName} tone="ink" />}
        title={displayTitle}
        subtitle={`${accountId}${account.accountLabel ? ` · ${account.accountLabel}` : ""}`}
        actions={
          <ActionMenu
            ariaLabel={t("written.channels.moreActions", "更多渠道操作")}
            items={channelMoreItems}
          />
        }
        meta={<StatusBadge tone={stateMeta.tone}>{stateMeta.label}</StatusBadge>}
      />

      <ConfigSubTabs
        items={subTabItems}
        value={effectiveSubTab}
        onChange={setSubTab}
        idPrefix="wch"
        ariaLabel={t("written.channels.tab.aria", "外部渠道账号配置分区")}
        dirtyLabel={t("written.pill.unsavedChanges", "有未保存改动")}
      />

      <div className="paper-scroll-body written-config-scroll">
        <div className="sp-form">
          {account.error && <Notice tone="error" title="无法读取账号状态" text={account.error} />}
          {authFlowView.topAuthBanner && (
            <Notice
              tone={authFlowView.topAuthBanner.tone}
              title={authFlowView.topAuthBanner.title}
              text={authFlowView.topAuthBanner.text}
            />
          )}
          {account.lastError && !authFlowView.suppressTopLastError && (
            <Notice tone="warn" title="最近连接提示" text={sanitizeChannelAuthText(account.lastError)} />
          )}
          {account.authFlow?.hint && !authFlowView.authBanner && (
            <Notice
              tone={resolveAuthFlowHintTone({ state: account.state, authFlow: account.authFlow as ChannelAuthFlowLike | undefined })}
              title={account.authFlow.status}
              text={account.authFlow.hint}
            />
          )}

          <ConfigSubTabPanel id="connection" activeValue={effectiveSubTab} idPrefix="wch" keepMounted>
            <ConfigSectionCard
              title={t("written.channels.secOwner.titleShort", "账号归属与专属秘书")}
              dirty={labelDirty || secretaryDirty || enabledDirty}
            >
              <label className="written-checkbox-field">
                <input
                  type="checkbox"
                  checked={pageDraft.draft.enabled}
                  onChange={(e) => {
                    setSaveError("");
                    pageDraft.patchDraft({ enabled: e.target.checked });
                  }}
                />
                <span>{t("written.channels.field.enabled", "启用此渠道账号")}</span>
              </label>
              <div className="sp-form-row">
                <Field
                  label={t("written.channels.field.secretaryShort", "归属秘书")}
                  helpTip={
                    <HelpTip
                      fieldLabel={t("written.channels.field.secretaryShort", "归属秘书")}
                      content={t("written.channels.field.secretaryHint", "同一位秘书可同时挂载多个渠道账号（含同平台多个账号）。")}
                    />
                  }
                >
                  <Select
                    options={secretaryOptions}
                    value={pageDraft.draft.secretaryId}
                    onChange={(nextSecId) => {
                      setSaveError("");
                      pageDraft.patchDraft({ secretaryId: nextSecId });
                    }}
                  />
                </Field>
                <Field
                  label={t("written.channels.field.labelShort", "账号名称")}
                  helpTip={
                    <HelpTip
                      fieldLabel={t("written.channels.field.labelShort", "账号名称")}
                      content={t("written.channels.field.labelHint", "实例 ID：{id}（所属渠道 {platform}）", {
                        id: accountId,
                        platform: platformName,
                      })}
                    />
                  }
                >
                  <input
                    className="sp-input"
                    value={pageDraft.draft.label}
                    placeholder={t("written.channels.field.labelPh", "例如：研发主号 / 个人分身")}
                    onChange={(e) => {
                      setSaveError("");
                      pageDraft.patchDraft({ label: e.target.value });
                    }}
                  />
                </Field>
              </div>
            </ConfigSectionCard>

            <AdvancedSection
              id={`wch-egress-${accountKey}`}
              title={t("written.channels.field.egress", "出口节点（网络代理）")}
              dirty={egressDirty}
              summaryItems={
                pageDraft.draft.egressNodeId
                  ? [
                      {
                        key: "egress",
                        label:
                          pageDraft.draft.egressNodeId === PROXY_NODE_DIRECT
                            ? t("written.adv.sum.egressDirect", "直连")
                            : pageDraft.draft.egressNodeId === PROXY_NODE_SYSTEM
                              ? t("written.adv.sum.egressSystem", "系统代理")
                              : networkRouting?.nodes.find((n) => n.id === pageDraft.draft.egressNodeId)?.name ??
                                t("written.adv.sum.egressCustom", "指定节点"),
                      },
                    ]
                  : []
              }
            >
              <Field
                label={t("written.channels.field.egress", "出口节点（网络代理）")}
                helpTip={
                  <HelpTip
                    fieldLabel={t("written.channels.field.egress", "出口节点（网络代理）")}
                    content={egressHint}
                  />
                }
                className="written-half-field"
              >
                <Select
                  options={egressNodeOptions}
                  value={pageDraft.draft.egressNodeId}
                  onChange={(val) => {
                    setSaveError("");
                    pageDraft.patchDraft({ egressNodeId: val });
                  }}
                />
              </Field>
            </AdvancedSection>

            {hasAuthFlowSection && (
              <ConfigSectionCard
                title={t("written.channels.secAuth.title", "扫码与设备关联")}
              >
                <div className="written-channel-auth-box">
                  {account.authFlow?.qr && <QrMatrixSvg qr={account.authFlow.qr} />}
                  {account.authFlow?.pairingCode && (
                    <div className="written-code-callout">
                      <span className="written-code-label">配对码</span>
                      <code className="written-code-value">{account.authFlow.pairingCode}</code>
                      <Button size="small" variant="quiet" onClick={() => void copyText(account.authFlow!.pairingCode!, "配对码")}>
                        <Icon name="copy" /><span>{t("written.action.copy", "复制")}</span>
                      </Button>
                    </div>
                  )}
                  {authFlowView.authBanner && (
                    <Notice
                      tone={authFlowView.authBanner.tone}
                      title={authFlowView.authBanner.title}
                      text={authFlowView.authBanner.text}
                    />
                  )}
                  {authFlowView.plainStatus && (
                    <p className="written-field-hint">{authFlowView.plainStatus}</p>
                  )}

                  <div className="written-inline-actions">
                    {authFlowView.qrButtons.map((btn) => (
                      <Button
                        key={btn.key}
                        size="small"
                        variant={btn.variant}
                        busy={busyAction === btn.busyKey}
                        disabled={Boolean(busyAction) && busyAction !== btn.busyKey}
                        onClick={() => void runAuthAction("startQr", btn.params)}
                      >
                        {btn.label}
                      </Button>
                    ))}
                    {actions.includes("cancelQr") && (
                      <Button
                        size="small"
                        variant="quiet"
                        busy={busyAction === "action:cancelQr"}
                        disabled={Boolean(busyAction) && busyAction !== "action:cancelQr"}
                        onClick={() => void runAuthAction("cancelQr")}
                      >
                        取消扫码
                      </Button>
                    )}
                    {actions.includes("logout") && (
                      <Button
                        size="small"
                        variant="danger"
                        busy={busyAction === "action:logout"}
                        disabled={Boolean(busyAction) && busyAction !== "action:logout"}
                        onClick={() => void runAuthAction("logout")}
                      >
                        退出登录
                      </Button>
                    )}
                  </div>

                  {actions.includes("startCode") && (
                    <div className="written-inline-form">
                      <input
                        className="sp-input sp-input--mono"
                        value={phoneNumber}
                        placeholder="国际手机号（含国家码，如 +8613800138000）"
                        onChange={(e) => setPhoneNumber(e.target.value)}
                      />
                      <Button
                        size="small"
                        busy={busyAction === "action:startCode"}
                        onClick={() => void runAuthAction("startCode", { phoneNumber: phoneNumber.trim() })}
                      >
                        获取配对码
                      </Button>
                    </div>
                  )}
                </div>
              </ConfigSectionCard>
            )}

            <ChannelAccessSections
              key={accountKey}
              account={account}
              secretaryName={boundSecretaryName}
              onRefresh={onRefresh}
              onNotice={pushActionNotice}
              onStatus={onStatus}
              onCopy={copyText}
            />
          </ConfigSubTabPanel>

          {secretFields.length > 0 && (
            <ConfigSubTabPanel id="secrets" activeValue={effectiveSubTab} idPrefix="wch" keepMounted>
              <ConfigSectionCard
                title={`${t("written.channels.secVault.title", "加密凭据")} · ${accountId}`}
                count={secretFields.length}
                dirty={secretsDirty}
                actions={
                  <HelpTip
                    fieldLabel={t("written.channels.secVault.title", "加密凭据")}
                    content={t("written.channels.secVault.sub", "明文凭据仅加密写入本机安全存储（各账号独立隔离），新增、覆盖或标记清除均随页面底部「保存」一次落盘。")}
                  />
                }
              >
                <div className="written-secret-list">
                  {secretFields.map((field) => {
                    const revealed = revealedSecrets[field.key];
                    const isRevealed = revealed !== undefined;
                    const draftSecret = pageDraft.draft.secrets[field.key];
                    const markedClear = draftSecret === null;
                    const inputVal = typeof draftSecret === "string" ? draftSecret : "";
                    const hasNewInput = inputVal.trim().length > 0;
                    return (
                      <div key={field.key} className="written-secret-row">
                        <div className="written-secret-head">
                          <span className="written-secret-label">
                            {field.label}
                            {field.required && <span aria-hidden="true"> *</span>}
                          </span>
                          <StatusBadge
                            tone={markedClear ? "waiting" : hasNewInput ? "working" : field.configured ? "ok" : "idle"}
                          >
                            {markedClear
                              ? t("written.channels.vaultPendingClear", "待清除")
                              : hasNewInput
                                ? t("written.channels.vaultPendingWrite", "待加密保存")
                                : field.configured
                                  ? t("written.channels.vaultStored", "已加密保存")
                                  : t("written.channels.vaultMissing", "未配置")}
                          </StatusBadge>
                        </div>
                        {field.description && <p className="written-field-hint">{field.description}</p>}

                        {field.configured && (
                          <div className="written-secret-reveal-row">
                            <code className="written-secret-value">
                              {isRevealed ? revealed : "••••••••••••••••••••"}
                            </code>
                            <Button
                              size="small"
                              variant="quiet"
                              busy={revealingKey === field.key}
                              disabled={savingPage}
                              onClick={() => void handleToggleReveal(field.key)}
                            >
                              <Icon name={isRevealed ? "eye-off" : "eye"} />
                              <span>
                                {isRevealed
                                  ? t("written.channels.vaultHide", "隐藏")
                                  : t("written.channels.vaultReveal", "显示明文")}
                              </span>
                            </Button>
                            {isRevealed && (
                              <Button size="small" variant="quiet" onClick={() => void copyText(revealed, field.label)}>
                                <Icon name="copy" /><span>{t("written.action.copy", "复制")}</span>
                              </Button>
                            )}
                            <Button
                              size="small"
                              variant={markedClear ? "quiet" : "danger"}
                              disabled={savingPage}
                              onClick={() => toggleClearSecret(field.key)}
                            >
                              {markedClear
                                ? t("written.channels.vaultUndoClear", "撤销清除")
                                : t("written.action.clear", "清除")}
                            </Button>
                          </div>
                        )}

                        <div className="written-inline-form">
                          <input
                            id={`wch-secret-${field.key}`}
                            type="password"
                            className="sp-input sp-input--mono"
                            value={inputVal}
                            placeholder={
                              markedClear
                                ? t("written.channels.vaultMarkedClearPh", "已标记清除（点击底部保存生效，或输入新值覆盖）…")
                                : field.configured
                                  ? t("written.channels.vaultOverwritePh", "输入新值覆盖该账号已保存的凭据…")
                                  : (field.placeholder ?? field.label)
                            }
                            autoComplete="off"
                            onChange={(e) => setSecretInput(field.key, e.target.value)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </ConfigSectionCard>
            </ConfigSubTabPanel>
          )}

          {regularFields.length > 0 && (
            <ConfigSubTabPanel id="params" activeValue={effectiveSubTab} idPrefix="wch" keepMounted>
              {(() => {
                const renderRegularField = (field: ChannelConfigField) => {
                  const val = pageDraft.draft.fields[field.key];
                  const tip = field.description ? <HelpTip fieldLabel={field.label} content={field.description} /> : undefined;
                  if (field.readOnly) {
                    const textVal = String(val ?? "");
                    return (
                      <Field key={field.key} label={field.label} helpTip={tip}>
                        <div className="written-inline-form">
                          <input className="sp-input sp-input--mono" value={textVal} readOnly />
                          <Button size="small" variant="quiet" onClick={() => void copyText(textVal, field.label)}>
                            <Icon name="copy" /><span>{t("written.action.copy", "复制")}</span>
                          </Button>
                        </div>
                      </Field>
                    );
                  }
                  if (field.kind === "boolean") {
                    return (
                      <div key={field.key} className="written-toggle-row">
                        <label className="written-checkbox-field">
                          <input
                            type="checkbox"
                            checked={Boolean(val)}
                            onChange={(e) => {
                              setSaveError("");
                              pageDraft.setDraft((prev) => ({
                                ...prev,
                                fields: { ...prev.fields, [field.key]: e.target.checked },
                              }));
                            }}
                          />
                          <span>{field.label}</span>
                        </label>
                        {tip}
                      </div>
                    );
                  }
                  if (field.kind === "select" && field.options) {
                    return (
                      <Field key={field.key} fieldId={`wch-field-${field.key}`} label={field.label} required={field.required} helpTip={tip}>
                        <Select
                          options={field.options}
                          value={String(val ?? "")}
                          onChange={(next) => {
                            setSaveError("");
                            pageDraft.setDraft((prev) => ({
                              ...prev,
                              fields: { ...prev.fields, [field.key]: next },
                            }));
                          }}
                        />
                      </Field>
                    );
                  }
                  const fieldText = String(val ?? "");
                  return (
                    <Field
                      key={field.key}
                      htmlFor={`wch-field-${field.key}`}
                      label={field.label}
                      required={field.required}
                      helpTip={tip}
                    >
                      <input
                        id={`wch-field-${field.key}`}
                        type={field.kind === "number" ? "number" : "text"}
                        className="sp-input sp-input--mono"
                        value={fieldText}
                        placeholder={resolveChannelFieldPlaceholder(pluginId, field)}
                        onChange={(e) => {
                          setSaveError("");
                          pageDraft.setDraft((prev) => ({
                            ...prev,
                            fields: { ...prev.fields, [field.key]: e.target.value },
                          }));
                        }}
                      />
                    </Field>
                  );
                };

                const requiredParams = regularFields.filter((f) => f.required && !f.readOnly);
                const optionalParams = regularFields.filter((f) => !f.required || f.readOnly);
                const shouldFoldOptional = regularFields.length > 3 && requiredParams.length > 0 && optionalParams.length > 0;
                const optionalDirty = optionalParams.some(
                  (f) => pageDraft.draft.fields[f.key] !== pageDraft.baseline.fields[f.key],
                );
                const optionalHasError = validationIssues.some(
                  (issue) => issue.tabId === "params" && optionalParams.some((f) => issue.fieldId === `wch-field-${f.key}`),
                );
                const optionalConfiguredCount = optionalParams.filter((f) => {
                  const v = pageDraft.draft.fields[f.key];
                  return typeof v === "boolean" ? v : String(v ?? "").trim().length > 0;
                }).length;
                const optionalSummary: AdvancedSummaryItem[] = optionalConfiguredCount > 0
                  ? [{ key: "opt", label: t("written.adv.sum.paramsSet", "已设 {count}项", { count: optionalConfiguredCount }) }]
                  : [];

                return (
                  <>
                    <ConfigSectionCard
                      title={t("written.channels.secParams.title", "账号参数配置")}
                      dirty={fieldsDirty}
                    >
                      {(shouldFoldOptional ? requiredParams : regularFields).map(renderRegularField)}
                    </ConfigSectionCard>
                    {shouldFoldOptional && (
                      <AdvancedSection
                        id={`wch-params-opt-${accountKey}`}
                        title={t("written.adv.channelOptionalParams", "更多可选参数")}
                        summaryItems={optionalSummary}
                        dirty={optionalDirty}
                        hasError={optionalHasError}
                      >
                        {optionalParams.map(renderRegularField)}
                      </AdvancedSection>
                    )}
                  </>
                );
              })()}
            </ConfigSubTabPanel>
          )}
        </div>
      </div>

      <PageSaveBar
        dirty={pageDraft.dirty}
        saving={savingPage}
        dirtySections={dirtySections}
        validationIssues={validationIssues}
        onSwitchTab={(tabId) => setSubTab(tabId as "connection" | "secrets" | "params")}
        errorText={saveError || undefined}
        changeToken={pageDraft.changeToken}
        onSave={handleSavePage}
        onReset={handleResetPage}
      />

      <ConfirmDialog
        open={confirmRebindSave}
        title="确认改绑外部渠道账号？"
        text={
          confirmRebindSave
            ? `账号「${displayTitle}」当前已专属绑定给秘书「${boundSecretaryName ?? account.secretaryId}」。确认改绑给「${secretaries.find((s) => s.id === pageDraft.draft.secretaryId)?.name ?? pageDraft.draft.secretaryId}」后，该账号将从原秘书解绑，后续外部消息统一路由至新秘书。`
            : ""
        }
        confirmLabel="确认改绑并保存"
        busy={savingPage}
        onCancel={() => {
          if (!savingPage) setConfirmRebindSave(false);
        }}
        onConfirm={() => {
          void performSavePage();
        }}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={`删除渠道账号「${displayTitle}」？`}
        text={t(
          "written.channels.deleteConfirmText",
          "删除后将立即停止该账号连接，并彻底清除账号「{id}」对应的本地加密凭据、扫码登录态与会话白名单（不影响同渠道其他账号及秘书历史）。",
          { id: accountId },
        )}
        confirmLabel="确认删除"
        busy={busyAction === "delete"}
        onCancel={() => {
          if (busyAction !== "delete") setConfirmDelete(false);
        }}
        onConfirm={() => void handleDeleteAccount()}
      />
    </>
  );
}
