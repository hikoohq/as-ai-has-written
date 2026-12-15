import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActionMenu,
  AvatarBadge,
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfigSubTabPanel,
  ConfigSubTabs,
  ConfirmDialog,
  deepEqualSlice,
  DetailBar,
  Field,
  Notice,
  SaveBoundaryPill,
  Select,
  StatusBadge,
  useSectionCardState,
  formatVortexError,
  useUiBridge,
  useUiLocale,
  type ActionMenuItem,
  type ConfigSubTabItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { ChannelAccessSections } from "./ChannelAccessSections.js";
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
  const serverLabel = account.label ?? "";
  const serverFields = useMemo(() => {
    const next: Record<string, string | boolean> = {};
    for (const f of account.fields) {
      if (f.kind === "secret" || f.value === undefined) continue;
      next[f.key] = f.kind === "number" ? String(f.value) : (f.value as string | boolean);
    }
    return next;
  }, [account.fields]);
  const labelCard = useSectionCardState(serverLabel, { entityKey: accountKey });
  const fieldsCard = useSectionCardState(serverFields, { entityKey: accountKey });
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, string>>({});
  const [revealingKey, setRevealingKey] = useState<string | null>(null);
  const revealEpochRef = useRef(0);
  const [savingFields, setSavingFields] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingRebindSecId, setPendingRebindSecId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<ChannelActionNoticeInput | null>(null);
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
    setSecretDrafts({});
    setActionNotice(null);
    setPhoneNumber("");
    setConfirmDelete(false);
    setPendingRebindSecId(null);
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
        label: `${s.name} (${s.id})${!s.enabled ? " · 已停用" : ""}`,
      })),
    ];
    if (account.secretaryId && !secretaries.some((s) => s.id === account.secretaryId)) {
      opts.push({ value: account.secretaryId, label: `${account.secretaryId}（已不存在）` });
    }
    return opts;
  }, [locale, secretaries, account.secretaryId]);

  const boundSecretaryName = useMemo(
    () => (account.secretaryId ? (secretaries.find((s) => s.id === account.secretaryId)?.name ?? account.secretaryId) : undefined),
    [secretaries, account.secretaryId],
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
    if (account.egressNodeId) {
      return t(
        "written.channels.egressPinnedHint",
        "已为该账号固定出站节点；清空或切回「跟随出口路由规则」后将按「万径通 → 网络代理」顺序自动裁决。",
      );
    }
    return describeChannelMatchedEgress(pluginId, networkRouting, account.fields);
  }, [locale, account.egressNodeId, account.fields, pluginId, networkRouting]);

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
        setActionNotice(null);
        return;
      }
      const notice = !account.enabled
        ? {
            tone: "info" as const,
            text: "扫码/设备关联成功，当前渠道处于停用状态，如需启用请点击右上角「启用」。",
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
      setActionNotice(notice);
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

  const handleToggleEnabled = async () => {
    if (!bridge || busyAction) return;
    if (account.enabled) {
      linkingRef.current = { accountKey, active: false, wasDisabled: false };
    }
    setBusyAction("toggle");
    setActionNotice(null);
    try {
      await bridge.invoke("channels.save", { pluginId, accountId, enabled: !account.enabled });
      await onRefresh();
      onStatus(`${displayTitle} 已${account.enabled ? "停用" : "启用"}。`);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleChangeEgressNode = async (nextNodeId: string) => {
    const current = account.egressNodeId ?? "";
    if (!bridge || busyAction || nextNodeId === current) return;
    setBusyAction("egress");
    setActionNotice(null);
    try {
      await bridge.invoke("channels.save", {
        pluginId,
        accountId,
        egressNodeId: nextNodeId || null,
      });
      await onRefresh();
      const targetLabel = egressNodeOptions.find((o) => o.value === nextNodeId)?.label ?? nextNodeId;
      const msg = nextNodeId
        ? `已将「${displayTitle}」出口节点设为「${targetLabel}」。`
        : `已将「${displayTitle}」切回跟随出口路由规则。`;
      setActionNotice({ tone: "ok", text: msg });
      onStatus(msg);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveLabel = async () => {
    if (!bridge || busyAction) return;
    const submitted = labelCard.draft.trim();
    const submittedKey = accountKey;
    setBusyAction("label");
    setActionNotice(null);
    try {
      await bridge.invoke("channels.save", { pluginId, accountId, label: submitted });
      labelCard.setDraft((cur) => (cur.trim() === submitted ? submitted : cur));
      labelCard.commit(submitted, submittedKey);
      await onRefresh();
      setActionNotice({ tone: "ok", text: "账号备注名已保存。" });
      onStatus(`${platformName} 账号备注名已更新。`);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectSecretary = (nextSecId: string) => {
    const currentId = account.secretaryId ?? "";
    if (nextSecId === currentId || busyAction) return;
    if (currentId && nextSecId) {
      setPendingRebindSecId(nextSecId);
      return;
    }
    void handleBindSecretary(nextSecId);
  };

  const handleBindSecretary = async (nextSecId: string) => {
    if (!bridge || busyAction) return;
    setBusyAction("bind-secretary");
    setActionNotice(null);
    try {
      await bridge.invoke("channels.account.bindSecretary", {
        pluginId,
        accountId,
        secretaryId: nextSecId || null,
      });
      setPendingRebindSecId(null);
      await onRefresh();
      const targetName = nextSecId ? (secretaries.find((s) => s.id === nextSecId)?.name ?? nextSecId) : "";
      const msg = nextSecId ? `已将「${displayTitle}」专属绑定至秘书「${targetName}」。` : `已解除「${displayTitle}」的秘书绑定。`;
      setActionNotice({ tone: "ok", text: msg });
      onStatus(msg);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteAccount = async () => {
    if (!bridge || busyAction) return;
    setBusyAction("delete");
    setActionNotice(null);
    try {
      await bridge.invoke("channels.accounts.delete", { pluginId, accountId });
      setConfirmDelete(false);
      onStatus(`已删除渠道账号「${displayTitle}」并清空其 Vault 凭据与登录态。`);
      onDeleted?.(pluginId, accountId);
      await onRefresh();
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveRegularFields = async () => {
    if (!bridge || savingFields) return;
    const submittedSnapshot = { ...fieldsCard.draft };
    const submittedKey = accountKey;
    setSavingFields(true);
    setActionNotice(null);
    try {
      const payloadFields: Record<string, unknown> = {};
      const savedSnapshot: Record<string, string | boolean> = { ...submittedSnapshot };
      for (const f of regularFields) {
        if (f.readOnly) continue;
        const val = submittedSnapshot[f.key];
        if (f.kind === "number") {
          const text = String(val ?? "").trim();
          if (text !== "") {
            const num = Number(text);
            payloadFields[f.key] = num;
            if (Number.isFinite(num)) savedSnapshot[f.key] = String(num);
          }
        } else {
          payloadFields[f.key] = val;
        }
      }
      await bridge.invoke("channels.save", { pluginId, accountId, fields: payloadFields });
      fieldsCard.setDraft((cur) => (deepEqualSlice(cur, submittedSnapshot) ? savedSnapshot : cur));
      fieldsCard.commit(savedSnapshot, submittedKey);
      await onRefresh();
      setActionNotice({ tone: "ok", text: "账号参数已保存。" });
      onStatus(`${displayTitle} 参数已保存。`);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSavingFields(false);
    }
  };

  const handleSaveSecret = async (key: string) => {
    if (!bridge || busyAction) return;
    const raw = (secretDrafts[key] ?? "").trim();
    if (!raw) {
      setActionNotice({ tone: "warn", text: "请先输入新的凭据值。" });
      return;
    }
    setBusyAction(`secret:${key}`);
    setActionNotice(null);
    try {
      revealEpochRef.current += 1;
      setRevealingKey(null);
      await bridge.invoke("channels.save", { pluginId, accountId, secrets: { [key]: raw } });
      revealEpochRef.current += 1;
      setRevealingKey(null);
      setSecretDrafts((prev) => ({ ...prev, [key]: "" }));
      setRevealedSecrets((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      await onRefresh();
      setActionNotice({ tone: "ok", text: `凭据已加密写入本地 Vault（账号 ${accountId} 独立隔离）。` });
      onStatus(`${displayTitle} 凭据已保存至 Vault。`);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearSecret = async (key: string) => {
    if (!bridge || busyAction) return;
    setBusyAction(`clear:${key}`);
    setActionNotice(null);
    try {
      revealEpochRef.current += 1;
      setRevealingKey(null);
      await bridge.invoke("channels.save", { pluginId, accountId, secrets: { [key]: null } });
      revealEpochRef.current += 1;
      setRevealingKey(null);
      setRevealedSecrets((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      await onRefresh();
      setActionNotice({ tone: "info", text: "已从本地 Vault 清除该账号的对应凭据。" });
      onStatus(`已清除 ${displayTitle} 凭据。`);
    } catch (err) {
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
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
    if (!bridge || !active || revealingKey || busyAction === `secret:${key}` || busyAction === `clear:${key}`) return;
    const epoch = revealEpochRef.current;
    setRevealingKey(key);
    setActionNotice(null);
    try {
      const res = await bridge.invoke<ChannelSecretRevealResponse>("channels.secret.reveal", { pluginId, accountId, key });
      if (revealEpochRef.current !== epoch) return;
      setRevealedSecrets((prev) => ({ ...prev, [key]: res.value }));
    } catch (err) {
      if (revealEpochRef.current !== epoch) return;
      const msg = formatVortexError(err);
      setActionNotice({ tone: "error", text: msg });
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
    setActionNotice(null);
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
        setActionNotice({ tone: feedback.tone, text: feedback.text, source: "other" });
        onStatus(`${displayTitle}：${feedback.text}`, feedback.isError);
        await onRefresh();
      } else {
        const okText = formatAuthActionSuccessText(action, params);
        const isLinkStart = action === "startCode";
        if (!isLinkStart || (linkingRef.current.active && linkingRef.current.accountKey === accountKey)) {
          setActionNotice({ tone: "ok", text: okText, source: "other" });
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
        setActionNotice({ tone: "error", text: msg, source: "other" });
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
    setActionNotice(feedback.notice);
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
    actionNotice,
    authBannerVisible: effectiveSubTab === "connection" && hasAuthFlowSection,
  });

  const prevAuthReasonRef = useRef<string | null>(null);
  useEffect(() => {
    const nextReason = authFlowView.reason;
    if (nextReason && nextReason !== prevAuthReasonRef.current) {
      setActionNotice((prev) => (prev?.tone === "ok" ? null : prev));
    }
    prevAuthReasonRef.current = nextReason;
  }, [authFlowView.reason]);

  const hasSecretDraft = Object.values(secretDrafts).some((v) => v.trim().length > 0);
  const dirtyLabels = useMemo(() => {
    const labels: string[] = [];
    if (labelCard.dirty) labels.push(t("written.channels.tab.connection", "归属与连接"));
    if (hasSecretDraft) labels.push(t("written.channels.tab.secrets", "加密凭据"));
    if (fieldsCard.dirty) labels.push(t("written.channels.tab.params", "参数配置"));
    return labels;
  }, [locale, labelCard.dirty, hasSecretDraft, fieldsCard.dirty]);

  useEffect(() => {
    onDirtyChange?.(dirtyLabels.length > 0, dirtyLabels);
  }, [dirtyLabels, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false, []), [onDirtyChange]);

  const subTabItems: ConfigSubTabItem<"connection" | "secrets" | "params">[] = [
    { id: "connection", label: t("written.channels.tab.connection", "归属与连接"), dirty: labelCard.dirty },
    {
      id: "secrets",
      label: t("written.channels.tab.secrets", "加密凭据"),
      dirty: hasSecretDraft,
      hidden: secretFields.length === 0,
    },
    {
      id: "params",
      label: t("written.channels.tab.params", "参数配置"),
      dirty: fieldsCard.dirty,
      hidden: regularFields.length === 0,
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
          <>
            <Button
              size="small"
              variant={account.enabled ? "quiet" : "primary"}
              busy={busyAction === "toggle"}
              onClick={() => void handleToggleEnabled()}
            >
              {account.enabled ? t("written.action.disable", "停用") : t("written.action.enable", "启用")}
            </Button>
            <ActionMenu
              ariaLabel={t("written.channels.moreActions", "更多渠道操作")}
              items={channelMoreItems}
            />
          </>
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
          {actionNotice && !authFlowView.suppressActionNotice && (
            <Notice tone={actionNotice.tone} text={actionNotice.text} />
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
              title={t("written.channels.secOwner.title", "账号归属、出口与专属秘书")}
              dirty={labelCard.dirty}
              badge={<SaveBoundaryPill state={labelCard.dirty ? "dirty" : "active"} />}
              subtitle={t("written.channels.secOwner.sub", "严格 N:1 归属（1 账号 ≤ 1 秘书）；切换秘书或出口节点立即生效，账号显示名独立保存。")}
              footHint={
                labelCard.dirty
                  ? t("written.pill.unsavedChanges", "有未保存改动")
                  : t("written.channels.secOwner.sub", "严格 N:1 归属（1 账号 ≤ 1 秘书）；切换秘书或出口节点立即生效，账号显示名独立保存。")
              }
              footActions={
                <CardSaveBar
                  dirty={labelCard.dirty}
                  saving={busyAction === "label"}
                  saveLabel={t("written.channels.saveLabel", "保存名称")}
                  changeToken={labelCard.changeToken}
                  onSave={handleSaveLabel}
                  onReset={labelCard.reset}
                />
              }
            >
              <div className="sp-form-row">
                <Field
                  label={t("written.channels.field.secretary", "归属秘书（独占防串线）")}
                  hint={t("written.channels.field.secretaryHint", "同一位秘书可同时挂载多个渠道账号（含同平台多个账号）。")}
                >
                  <Select
                    options={secretaryOptions}
                    value={account.secretaryId ?? ""}
                    disabled={busyAction === "bind-secretary"}
                    onChange={handleSelectSecretary}
                  />
                </Field>
                <Field
                  label={t("written.channels.field.label", "账号显示名称（选填）")}
                  hint={t("written.channels.field.labelHint", "实例 ID：{id}（所属渠道 {platform}）", {
                    id: accountId,
                    platform: platformName,
                  })}
                >
                  <input
                    className="sp-input"
                    value={labelCard.draft}
                    placeholder={t("written.channels.field.labelPh", "例如：研发主号 / 个人分身")}
                    onChange={(e) => labelCard.setDraft(e.target.value)}
                  />
                </Field>
              </div>
              <Field label={t("written.channels.field.egress", "出口节点（网络代理）")} hint={egressHint} className="written-half-field">
                <Select
                  options={egressNodeOptions}
                  value={account.egressNodeId ?? ""}
                  disabled={busyAction === "egress"}
                  onChange={(val) => void handleChangeEgressNode(val)}
                />
              </Field>
            </ConfigSectionCard>

            {hasAuthFlowSection && (
              <ConfigSectionCard
                title={t("written.channels.secAuth.title", "扫码与设备关联")}
                badge={<SaveBoundaryPill state="instant" />}
                subtitle={t("written.channels.secAuth.sub", "按需刷新二维码或配对码完成设备关联，所有登录操作即时同步。")}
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
              onNotice={setActionNotice}
              onStatus={onStatus}
              onCopy={copyText}
            />
          </ConfigSubTabPanel>

          {secretFields.length > 0 && (
            <ConfigSubTabPanel id="secrets" activeValue={effectiveSubTab} idPrefix="wch" keepMounted>
              <ConfigSectionCard
                title={`${t("written.channels.secVault.title", "加密凭据")} · ${accountId}`}
                count={secretFields.length}
                dirty={hasSecretDraft}
                badge={
                  hasSecretDraft ? (
                    <SaveBoundaryPill state="dirty" />
                  ) : (
                    <SaveBoundaryPill state="locked" label={t("written.pill.vaultIsolated", "独立加密落盘 Vault")} />
                  )
                }
                subtitle={t("written.channels.secVault.sub", "明文凭据仅加密写入本机 Vault，各账号物理隔离，点击对应「保存凭据」即刻生效。")}
              >
                <div className="written-secret-list">
                  {secretFields.map((field) => {
                    const revealed = revealedSecrets[field.key];
                    const isRevealed = revealed !== undefined;
                    return (
                      <div key={field.key} className="written-secret-row">
                        <div className="written-secret-head">
                          <span className="written-secret-label">
                            {field.label}
                            {field.required && <span aria-hidden="true"> *</span>}
                          </span>
                          <StatusBadge tone={field.configured ? "ok" : "idle"}>
                            {field.configured
                              ? t("written.channels.vaultStored", "已存入 Vault")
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
                              disabled={busyAction === `secret:${field.key}` || busyAction === `clear:${field.key}`}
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
                              variant="danger"
                              busy={busyAction === `clear:${field.key}`}
                              onClick={() => void handleClearSecret(field.key)}
                            >
                              {t("written.action.clear", "清除")}
                            </Button>
                          </div>
                        )}

                        <div className="written-inline-form">
                          <input
                            type="password"
                            className="sp-input sp-input--mono"
                            value={secretDrafts[field.key] ?? ""}
                            placeholder={
                              field.configured
                                ? t("written.channels.vaultOverwritePh", "输入新值覆盖该账号 Vault 凭据…")
                                : (field.placeholder ?? field.label)
                            }
                            autoComplete="off"
                            onChange={(e) => setSecretDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))}
                          />
                          <Button
                            size="small"
                            variant="primary"
                            busy={busyAction === `secret:${field.key}`}
                            onClick={() => void handleSaveSecret(field.key)}
                          >
                            {t("written.channels.vaultSave", "保存凭据")}
                          </Button>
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
              <ConfigSectionCard
                title={t("written.channels.secParams.title", "账号参数配置")}
                dirty={fieldsCard.dirty}
                badge={<SaveBoundaryPill state={fieldsCard.dirty ? "dirty" : "active"} />}
                subtitle={t("written.channels.secParams.sub", "调整平台连接参数后点击底部「保存账号参数」生效。")}
                footHint={
                  hasEditableRegular
                    ? fieldsCard.dirty
                      ? t("written.channels.paramsDirty", "账号参数有未保存改动，点击保存后写入配置。")
                      : t("written.channels.paramsClean", "当前账号参数已保存。")
                    : undefined
                }
                footActions={
                  hasEditableRegular ? (
                    <CardSaveBar
                      dirty={fieldsCard.dirty}
                      saving={savingFields}
                      saveLabel={t("written.channels.saveParams", "保存账号参数")}
                      changeToken={fieldsCard.changeToken}
                      onSave={handleSaveRegularFields}
                      onReset={fieldsCard.reset}
                    />
                  ) : undefined
                }
              >
                {regularFields.map((field) => {
                  const val = fieldsCard.draft[field.key];
                  if (field.readOnly) {
                    const textVal = String(val ?? "");
                    return (
                      <Field key={field.key} label={field.label} hint={field.description}>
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
                      <label key={field.key} className="written-checkbox-field">
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          onChange={(e) => fieldsCard.patchDraft({ [field.key]: e.target.checked })}
                        />
                        <span>{field.label}</span>
                      </label>
                    );
                  }
                  if (field.kind === "select" && field.options) {
                    return (
                      <Field key={field.key} label={field.label} required={field.required} hint={field.description}>
                        <Select
                          options={field.options}
                          value={String(val ?? "")}
                          onChange={(next) => fieldsCard.patchDraft({ [field.key]: next })}
                        />
                      </Field>
                    );
                  }
                  return (
                    <Field key={field.key} label={field.label} required={field.required} hint={field.description}>
                      <input
                        type={field.kind === "number" ? "number" : "text"}
                        className="sp-input sp-input--mono"
                        value={String(val ?? "")}
                        placeholder={field.placeholder}
                        onChange={(e) => fieldsCard.patchDraft({ [field.key]: e.target.value })}
                      />
                    </Field>
                  );
                })}
              </ConfigSectionCard>
            </ConfigSubTabPanel>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={pendingRebindSecId !== null}
        title="确认改绑外部渠道账号？"
        text={
          pendingRebindSecId
            ? `账号「${displayTitle}」当前已专属绑定给秘书「${boundSecretaryName ?? account.secretaryId}」。确认改绑给「${secretaries.find((s) => s.id === pendingRebindSecId)?.name ?? pendingRebindSecId}」后，该账号将从原秘书解绑，后续外部消息统一路由至新秘书。`
            : ""
        }
        confirmLabel="确认改绑"
        busy={busyAction === "bind-secretary"}
        onCancel={() => {
          if (busyAction !== "bind-secretary") setPendingRebindSecId(null);
        }}
        onConfirm={() => {
          if (pendingRebindSecId) void handleBindSecretary(pendingRebindSecId);
        }}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={`删除渠道账号「${displayTitle}」？`}
        text={`删除后将立即停止该账号连接，并彻底清除账号「${accountId}」对应的本地 Vault 凭据、扫码登录态与会话白名单（不影响同渠道其他账号及秘书历史）。`}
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
