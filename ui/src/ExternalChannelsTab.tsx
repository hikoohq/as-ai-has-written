import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  ConfirmDialog,
  EmptyState,
  EMPTY_FILTER_STATE,
  Field,
  FilterBar,
  LightDialog,
  ListDetailLayout,
  Notice,
  ResourceIdField,
  Select,
  focusFormField,
  useCardDensity,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  validateHikooIdInput,
  WorkbenchList,
  formatVortexError,
  type FilterField,
  type FilterState,
  type ListDetailMode,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import { ChannelDetailPane } from "./ChannelDetailPane.js";
import { formatChannelCardSummary, type ChannelAuthFlowLike } from "./wechat-auth-flow.js";
import { t } from "./i18n.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import {
  channelAccountKey,
  channelAccountTitle,
  channelLabelOf,
  channelStateMeta,
  flattenChannelAccounts,
  Icon,
  type ChannelAccountItem,
  type ChannelPluginGroup,
  type NetworkRoutingConfig,
  type SecretarySummary,
} from "./types.js";

export function matchesChannelStateFilter(
  acc: Pick<ChannelAccountItem, "state" | "lastError">,
  stateFilter: readonly string[],
): boolean {
  if (stateFilter.length === 0) return true;
  if (stateFilter.includes(acc.state)) return true;
  if (stateFilter.includes("error") && acc.state === "reconnecting" && Boolean(acc.lastError?.trim())) {
    return true;
  }
  return false;
}

export interface ExternalChannelsTabProps {
  channelGroups: ChannelPluginGroup[];
  networkRouting?: NetworkRoutingConfig;
  loading: boolean;
  loadError?: unknown;
  secretaries: SecretarySummary[];
  active: boolean;
  focusChannelKey?: string | null;
  focusChannelSeq?: number;
  onDirtyChange?: (dirty: boolean, dirtyLabels: string[]) => void;
  onOpenMarket: () => void;
  onRefresh: () => Promise<void>;
  onStatus: (text: string, error?: boolean) => void;
}

export function ExternalChannelsTab({
  channelGroups,
  networkRouting,
  loading,
  loadError,
  secretaries,
  active,
  focusChannelKey,
  focusChannelSeq = 0,
  onDirtyChange,
  onOpenMarket,
  onRefresh,
  onStatus,
}: ExternalChannelsTabProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const locale = useUiLocale();
  const tier = useViewportTier();

  const accounts = useMemo(() => flattenChannelAccounts(channelGroups), [channelGroups]);
  const secretaryNames = useMemo(() => new Map(secretaries.map((s) => [s.id, s.name])), [secretaries]);

  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedKey, setSelectedKey] = useState<string | null>(() =>
    focusChannelKey ?? (accounts[0] ? channelAccountKey(accounts[0].pluginId, accounts[0].accountId) : null),
  );
  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE }));
  const consumedFocusRef = useRef<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createOpenSeq, setCreateOpenSeq] = useState(0);
  const [createPluginId, setCreatePluginId] = useState("");
  const [createLabel, setCreateLabel] = useState("");
  const [createAccountId, setCreateAccountId] = useState("");
  const [createSecretaryId, setCreateSecretaryId] = useState("");
  const [creating, setCreating] = useState(false);
  const detailDirtyRef = useRef<{ dirty: boolean; labels: string[] }>({ dirty: false, labels: [] });
  const [detailDirty, setDetailDirty] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState<{ text: string; action: () => void } | null>(null);

  const handleDetailDirtyChange = useCallback(
    (dirty: boolean, labels: string[]) => {
      detailDirtyRef.current = { dirty, labels };
      setDetailDirty(dirty);
      onDirtyChange?.(dirty, labels);
    },
    [onDirtyChange],
  );

  useEffect(() => () => onDirtyChange?.(false, []), [onDirtyChange]);

  const guardUnsavedThen = useCallback((action: () => void) => {
    if (!detailDirtyRef.current.dirty) {
      action();
      return;
    }
    const area = detailDirtyRef.current.labels.length ? ` (${detailDirtyRef.current.labels.join(", ")})` : "";
    setDiscardConfirm({
      text: t("written.channels.discardText", "当前外部渠道账号存在未保存改动{area}，切换将放弃草稿，确定继续吗？", { area }),
      action,
    });
  }, []);

  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(view);

  useEffect(() => {
    if (!focusChannelKey) return;
    const token = `${focusChannelSeq}:${focusChannelKey}`;
    if (consumedFocusRef.current === token) return;
    const exact = accounts.find((a) => channelAccountKey(a.pluginId, a.accountId) === focusChannelKey);
    const byPlugin = !exact ? accounts.find((a) => a.pluginId === focusChannelKey) : undefined;
    const target = exact ?? byPlugin;
    if (target) {
      consumedFocusRef.current = token;
      setSelectedKey(channelAccountKey(target.pluginId, target.accountId));
      setMobileView("detail");
    }
  }, [focusChannelKey, focusChannelSeq, accounts]);

  useEffect(() => {
    setSelectedKey((prev) => {
      if (prev && accounts.some((a) => channelAccountKey(a.pluginId, a.accountId) === prev)) return prev;
      return accounts[0] ? channelAccountKey(accounts[0].pluginId, accounts[0].accountId) : null;
    });
  }, [accounts]);

  const pluginOptions = useMemo(
    () =>
      channelGroups.map((g) => ({
        value: g.pluginId,
        label: `${channelLabelOf(g)}（已有 ${g.accounts.length} 个账号）`,
      })),
    [channelGroups],
  );

  const secretaryOptions = useMemo(
    () => [
      { value: "", label: "暂不绑定秘书（创建后再配）" },
      ...secretaries.map((s) => ({
        value: s.id,
        label: `${s.name}${secretaries.filter((other) => other.name.trim() === s.name.trim()).length > 1 ? ` · ${t("written.channels.field.secretaryDuplicate", "同名秘书")}` : ""}${!s.enabled ? " · 已停用" : ""}`,
      })),
    ],
    [secretaries],
  );

  const filterFields = useMemo<FilterField[]>(() => {
    const fields: FilterField[] = [
      {
        id: "state",
        label: t("written.filter.status", "状态"),
        quick: true,
        options: [
          { value: "connected", label: t("written.channelState.connected", "已连接") },
          { value: "stopped", label: t("written.channelState.stopped", "已停止") },
          { value: "error", label: t("written.channelState.error", "异常") },
        ],
      },
      {
        id: "bound",
        label: t("written.filter.secretary", "负责秘书"),
        options: [
          { value: "bound", label: t("written.filter.channelBound", "已绑定秘书") },
          { value: "unbound", label: t("written.filter.channelUnbound", "未绑定秘书") },
        ],
      },
    ];
    if (channelGroups.length > 1) {
      fields.push({
        id: "platform",
        label: t("written.filter.platform", "渠道平台"),
        options: channelGroups.map((g) => ({ value: g.pluginId, label: channelLabelOf(g) })),
      });
    }
    return fields;
  }, [locale, channelGroups]);

  const filteredAccounts = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const stateFilter = filter.values.state ?? [];
    const boundFilter = filter.values.bound ?? [];
    const platformFilter = filter.values.platform ?? [];
    return accounts.filter((acc) => {
      if (!matchesChannelStateFilter(acc, stateFilter)) return false;
      if (platformFilter.length > 0 && !platformFilter.includes(acc.pluginId)) return false;
      if (boundFilter.length > 0) {
        const key = acc.secretaryId ? "bound" : "unbound";
        if (!boundFilter.includes(key)) return false;
      }
      if (!q) return true;
      const secName = acc.secretaryId ? (secretaryNames.get(acc.secretaryId) ?? acc.secretaryId) : "";
      return [
        channelAccountTitle(acc),
        acc.pluginId,
        acc.accountId,
        acc.accountLabel ?? "",
        secName,
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [accounts, filter, secretaryNames]);

  const selectedAccount = useMemo(() => {
    if (selectedKey) {
      const hit = filteredAccounts.find((a) => channelAccountKey(a.pluginId, a.accountId) === selectedKey);
      if (hit) return hit;
      if (detailDirty) {
        const dirtyHit = accounts.find((a) => channelAccountKey(a.pluginId, a.accountId) === selectedKey);
        if (dirtyHit) return dirtyHit;
      }
    }
    return filteredAccounts[0] ?? null;
  }, [filteredAccounts, selectedKey, detailDirty, accounts]);

  const activeAccountKey = selectedAccount ? channelAccountKey(selectedAccount.pluginId, selectedAccount.accountId) : null;

  useEffect(() => {
    if (activeAccountKey && activeAccountKey !== selectedKey) {
      setSelectedKey(activeAccountKey);
    }
  }, [activeAccountKey, selectedKey]);

  const existingAccountIdsForPlugin = useMemo(
    () => accounts.filter((a) => a.pluginId === createPluginId).map((a) => a.accountId),
    [accounts, createPluginId],
  );

  const openCreateDrawer = () => {
    setCreatePluginId(channelGroups[0]?.pluginId ?? "");
    setCreateLabel("");
    setCreateAccountId("");
    setCreateSecretaryId("");
    setCreateOpenSeq((n) => n + 1);
    setCreateOpen(true);
  };

  const handleCreateAccount = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bridge || creating) return;
    if (!createPluginId) {
      toast.push({ tone: "error", text: "请选择一个已安装的外部渠道插件。" });
      return;
    }
    const idCheck = validateHikooIdInput(createAccountId, {
      required: false,
      existingIds: existingAccountIdsForPlugin,
    });
    if (!idCheck.valid) {
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField("ch-new-id");
      return;
    }
    setCreating(true);
    try {
      const res = await bridge.invoke<{ account: { accountId: string } }>("channels.accounts.create", {
        pluginId: createPluginId,
        ...(createAccountId.trim() ? { accountId: createAccountId.trim() } : {}),
        ...(createLabel.trim() ? { label: createLabel.trim() } : {}),
        ...(createSecretaryId ? { secretaryId: createSecretaryId } : {}),
        enabled: false,
      });
      await onRefresh();
      const newId = res?.account?.accountId;
      if (newId) {
        setSelectedKey(channelAccountKey(createPluginId, newId));
        setMode("split");
        setMobileView("detail");
      }
      setCreateOpen(false);
      const okMsg = "已新建渠道账号实例，请继续配置凭据或扫码登录。";
      toast.push({ tone: "ok", text: okMsg, sound: "stamp" });
      onStatus(okMsg);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setCreating(false);
    }
  };

  const renderCard = (acc: ChannelAccountItem): WorkbenchCardProps => {
    const meta = channelStateMeta(acc.state, acc.authFlow);
    const title = channelAccountTitle(acc);
    const platform = channelLabelOf(acc);
    const secName = acc.secretaryId ? (secretaryNames.get(acc.secretaryId) ?? acc.secretaryId) : "";

    return {
      title,
      meta: [
        acc.accountLabel || platform,
        secName
          ? t("written.channels.cardSec", "秘书 {name}", { name: secName })
          : t("written.channels.cardNoSec", "未绑定秘书"),
      ]
        .filter(Boolean)
        .join(" · "),
      status: meta,
      summary: formatChannelCardSummary({
        lastError: acc.lastError,
        authFlow: acc.authFlow as ChannelAuthFlowLike | undefined,
        platform,
      }),
      tags: [
        platform,
        acc.enabled ? t("written.sec.status.enabled", "已启用") : t("written.channels.disabledTag", "未启用"),
        secName
          ? t("written.channels.cardOwnerTag", "归属：{name}", { name: secName })
          : t("written.channels.cardNoSecShort", "未绑秘书"),
      ],
      metrics: [
        {
          label: t("written.channels.field.secretaryShort", "归属秘书"),
          value: secName || t("written.channels.unbound", "未绑定"),
        },
        {
          label: t("written.channels.metricAllowlist", "白名单"),
          value: t("written.channels.allowlistCount", "{count} 人", {
            count: acc.pairing?.allowlist.length ?? 0,
          }),
        },
      ],
    };
  };

  const mobileBack = tier === "mobile" ? () => setMobileView("list") : undefined;

  return (
    <div className="sp-instrument written-instrument" id="written-external-channels">
      <ListDetailLayout
        workbench
        persistKey="written.channels"
        listTitle={t("written.channels.listTitle", "外部渠道账号")}
        listCount={accounts.length}
        listLoading={loading && accounts.length === 0}
        detailLoading={loading && !selectedAccount && loadError == null}
        splitShare={tier === "tablet" ? 42 : 30}
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
        detailSwapKey={selectedAccount ? channelAccountKey(selectedAccount.pluginId, selectedAccount.accountId) : "empty"}
        listActions={
          <>
            <Button
              size="small"
              variant={channelGroups.length > 0 ? "default" : "primary"}
              data-action="open-channel-market"
              onClick={() => guardUnsavedThen(onOpenMarket)}
            >
              <Icon name="globe" />
              <span>{t("written.market.installFromMarket", "从市场安装")}</span>
            </Button>
            {channelGroups.length > 0 && (
              <Button size="small" variant="primary" onClick={openCreateDrawer}>
                <Icon name="plus" />
                <span>{t("written.channels.new", "新建账号")}</span>
              </Button>
            )}
            <Button
              size="small"
              variant="quiet"
              busy={loading}
              aria-label={t("written.action.refresh", "刷新")}
              title={t("written.action.refresh", "刷新")}
              onClick={() => void onRefresh()}
            >
              <Icon name="refresh" />
            </Button>
          </>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={filterFields}
            searchPlaceholder={t("written.channels.search", "搜索渠道或账号…")}
            resultCount={filteredAccounts.length}
            density={density}
            onDensityChange={setDensity}
          />
        }
        list={
          <WorkbenchList
            items={filteredAccounts}
            getKey={(acc) => channelAccountKey(acc.pluginId, acc.accountId)}
            card={renderCard}
            selectedKey={selectedAccount ? channelAccountKey(selectedAccount.pluginId, selectedAccount.accountId) : null}
            density={density}
            onOpen={(acc) => {
              const nextKey = channelAccountKey(acc.pluginId, acc.accountId);
              if (nextKey === activeAccountKey) {
                if (mode === "list") setMode("split");
                setMobileView("detail");
                return;
              }
              guardUnsavedThen(() => {
                setSelectedKey(nextKey);
                if (mode === "list") setMode("split");
                setMobileView("detail");
              });
            }}
            empty={
              loadError != null && accounts.length === 0 ? (
                <ActionableErrorNotice
                  error={loadError}
                  overrides={WRITTEN_ERROR_OVERRIDES}
                  onRetry={() => void onRefresh()}
                />
              ) : (
                <EmptyState
                  inline
                  loading={loading}
                  loadingText="正在加载外部渠道账号…"
                  title={
                    accounts.length
                      ? "没有匹配的渠道账号"
                      : channelGroups.length
                        ? t("written.channels.emptyNoAccountsTitle", "还没有外部渠道账号")
                        : t("written.channels.emptyNoPluginsTitle", "尚未安装外部渠道插件")
                  }
                  text={
                    accounts.length
                      ? t("written.channels.noMatchText", "调整状态、平台或关键词筛选试试。")
                      : channelGroups.length
                        ? t(
                            "written.channels.emptyNoAccountsText",
                            "点上方「新建账号」或右侧按钮添加独立机器人/账号并绑定给秘书，也可从市场安装更多渠道插件。",
                          )
                        : t(
                            "written.channels.emptyNoPluginsText",
                            "从外部渠道市场安装官方或社区聊天渠道插件，在手机上随时联系秘书。",
                          )
                  }
                />
              )
            }
          />
        }
        detail={
          selectedAccount ? (
            <ChannelDetailPane
              key={channelAccountKey(selectedAccount.pluginId, selectedAccount.accountId)}
              account={selectedAccount}
              networkRouting={networkRouting}
              secretaries={secretaries}
              active={active}
              onBack={mobileBack ? () => guardUnsavedThen(mobileBack) : undefined}
              onDirtyChange={handleDetailDirtyChange}
              onRefresh={onRefresh}
              onDeleted={() => setSelectedKey(null)}
              onStatus={onStatus}
            />
          ) : loadError != null && accounts.length === 0 ? (
            <div className="written-empty-center">
              <ActionableErrorNotice
                error={loadError}
                overrides={WRITTEN_ERROR_OVERRIDES}
                onRetry={() => void onRefresh()}
              />
            </div>
          ) : (
            <div className="written-empty-center">
              <EmptyState
                center
                title={t("written.channels.emptyCenterTitle", "外部渠道账号管理")}
                text={t(
                  "written.channels.emptyCenterText",
                  "支持同一平台添加多个独立账号，凭据在本地加密隔离保存；每个账号仅绑定 1 位秘书，1 位秘书可同时挂载多个账号。",
                )}
                actions={
                  <>
                    {channelGroups.length > 0 && (
                      <Button variant="primary" onClick={openCreateDrawer}>
                        <Icon name="plus" />
                        <span>{t("written.channels.newLong", "新建渠道账号")}</span>
                      </Button>
                    )}
                    <Button
                      variant={channelGroups.length > 0 ? "default" : "primary"}
                      data-action="open-channel-market"
                      onClick={() => guardUnsavedThen(onOpenMarket)}
                    >
                      <Icon name="globe" />
                      <span>{t("written.market.installFromMarket", "从市场安装")}</span>
                    </Button>
                  </>
                }
              />
            </div>
          )
        }
      />

      <ConfirmDialog
        open={Boolean(discardConfirm)}
        title={t("written.channels.discardTitle", "放弃未保存修改？")}
        text={discardConfirm?.text}
        confirmLabel={t("written.channels.discardOk", "放弃并切换")}
        cancelLabel={t("written.memberModal.keepEditing", "继续编辑")}
        danger
        onConfirm={() => {
          const next = discardConfirm?.action;
          setDiscardConfirm(null);
          next?.();
        }}
        onCancel={() => setDiscardConfirm(null)}
      />

      <LightDialog
        open={createOpen}
        size="md"
        busy={creating}
        eyebrow={t("written.channels.create.eyebrow", "单渠道多账号 · 独立绑定秘书")}
        title={t("written.channels.create.title", "新建外部渠道账号")}
        onClose={() => {
          if (!creating) setCreateOpen(false);
        }}
      >
        <form className="sp-form" noValidate onSubmit={(e) => void handleCreateAccount(e)}>
          <Notice
            tone="info"
            text={t(
              "written.channels.create.notice",
              "同平台可创建任意多个账号（如多个飞书应用、多个 Telegram 机器人），每个账号的凭据与运行态独立加密隔离，且仅绑定 1 位秘书防串线。",
            )}
          />
          <Field label="选择渠道平台" required>
            <Select
              options={pluginOptions}
              value={createPluginId}
              onChange={setCreatePluginId}
            />
          </Field>
          <div className="sp-form-row">
            <Field label="账号显示名称（选填）" htmlFor="ch-new-label" reserveMessageSlot>
              <input
                id="ch-new-label"
                data-drawer-autofocus=""
                className="sp-input"
                value={createLabel}
                placeholder="例如：研发主号 / 运营分身"
                onChange={(e) => setCreateLabel(e.target.value)}
              />
            </Field>
            <ResourceIdField
              id="ch-new-id"
              label="账号 ID（选填）"
              value={createAccountId}
              onChange={setCreateAccountId}
              sourceName={createLabel}
              fallbackPrefix="channel"
              existingIds={existingAccountIdsForPlugin}
              required={false}
              disabled={creating}
              resetKey={`${createOpenSeq}:${createPluginId}`}
              placeholder="如 work-bot"
              hint="仅小写字母、数字与连字符 -，留空或随名称自动生成。"
            />
          </div>
          <Field label="专属归属秘书（选填）" hint="严锁 1 账号最多绑定 1 位秘书；稍后也可随时更换。">
            <Select
              options={secretaryOptions}
              value={createSecretaryId}
              onChange={setCreateSecretaryId}
            />
          </Field>
          <div className="sp-form-actions written-sticky-actions">
            <Button size="small" disabled={creating} onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button size="small" variant="primary" type="submit" busy={creating}>
              创建账号
            </Button>
          </div>
        </form>
      </LightDialog>
    </div>
  );
}
