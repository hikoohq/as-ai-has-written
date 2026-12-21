import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  DirectoryPickerField,
  Field,
  Notice,
  PaperSegmented,
  Select,
  StatusBadge,
  focusFormField,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { formatWrittenError as formatVortexError } from "./written-errors.js";
import {
  validateSecretaryAttachCwd,
  validateSecretaryAttachSessionId,
} from "./secretary-draft-sync.js";
import {
  affectedChannelAccountsForSecretary,
  buildSecretaryDeleteDialogCopy,
  formatSecretaryDeletedStatus,
  resolveDeleteTakeoverSecretary,
  type SecretaryDeleteResponse,
} from "./secretary-delete.js";
import {
  channelAccountKey,
  channelAccountTitle,
  channelStateMeta,
  flattenChannelAccounts,
  formatTime,
  groupCoSecretaryIds,
  Icon,
  isGroupArchived,
  shortNativeId,
  type ChannelPluginGroup,
  type GroupSummary,
  type ListPrefs,
  type MainSectionNavPayload,
  type SecretaryConfig,
  type SecretarySummary,
} from "./types.js";
import { resolveBindableGroups } from "./secretary-archived-filter.js";

type NativeSessionCandidate = { nativeSessionId: string; title?: string; updatedAt?: string; targetId: string };
type NativeSessionsListResult = { items: NativeSessionCandidate[]; nextCursor?: string; status?: "unavailable" | "unsupported" };

export type SecretaryGroupRoleValue = "none" | "co" | "primary";

export interface SecretaryBindingsSectionsProps {
  secretaryId: string;
  config: SecretaryConfig;
  displayName?: string;
  chiefDeleteBlocked?: boolean;
  selectedPrimaryGroups: readonly string[];
  selectedCoGroups: readonly string[];
  groupsDirty: boolean;
  savingAll?: boolean;
  /** False while the group catalog is still loading; suppresses the "no groups yet" hint. */
  catalogLoaded?: boolean;
  groups: GroupSummary[];
  /** Sidebar list prefs (pinned / archived) aligned with the global `isGroupArchived` check. */
  listPrefs?: Pick<ListPrefs, "pinned" | "archived"> | null;
  secretaries: SecretarySummary[];
  channelGroups: ChannelPluginGroup[];
  onChangeGroupRole: (workspaceId: string, role: SecretaryGroupRoleValue) => void;
  onRefresh: () => Promise<void>;
  onOpenChannelTab: (focusKey?: string) => void;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onDeleted: (secretaryId: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function SecretaryBindingsSections({
  secretaryId,
  config,
  displayName,
  chiefDeleteBlocked = false,
  selectedPrimaryGroups,
  selectedCoGroups,
  groupsDirty,
  savingAll = false,
  catalogLoaded = true,
  groups,
  listPrefs,
  secretaries,
  channelGroups,
  onChangeGroupRole,
  onRefresh,
  onOpenChannelTab,
  onNavigateSection,
  onDeleted,
  onStatus,
}: SecretaryBindingsSectionsProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const toast = usePaperToast();
  const allAccounts = useMemo(() => flattenChannelAccounts(channelGroups), [channelGroups]);
  const secNames = useMemo(() => new Map(secretaries.map((s) => [s.id, s.name])), [secretaries]);

  const [mountKey, setMountKey] = useState("");
  const [confirmRemount, setConfirmRemount] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);

  const [attachId, setAttachId] = useState(config.nativeSessionId ?? "");
  const [attachCwd, setAttachCwd] = useState(config.cwd ?? "");
  const [attachSubmitAttempted, setAttachSubmitAttempted] = useState(false);
  const [attachBusy, setAttachBusy] = useState(false);
  const [nativeCandidates, setNativeCandidates] = useState<NativeSessionCandidate[]>([]);
  const [nativeStatus, setNativeStatus] = useState<"unavailable" | "unsupported" | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeLoaded, setNativeLoaded] = useState(false);
  const [nativeNextCursor, setNativeNextCursor] = useState<string | undefined>(undefined);
  const nativeReqRef = useRef(0);

  const loadNativeSessions = async (cursor?: string) => {
    if (!bridge || (cursor && nativeLoading)) return;
    const req = ++nativeReqRef.current;
    setNativeLoading(true);
    try {
      const res = await bridge.invoke<NativeSessionsListResult>("secretary.nativeSessions.list", { secretaryId, limit: 50, ...(cursor ? { cursor } : {}) });
      if (nativeReqRef.current !== req) return;
      setNativeCandidates((prev) => (cursor ? [...prev, ...(res.items ?? [])] : (res.items ?? [])));
      setNativeStatus(res.status ?? null);
      setNativeNextCursor(res.nextCursor);
      setNativeLoaded(true);
    } catch {
      if (nativeReqRef.current !== req) return;
      setNativeStatus("unavailable"); setNativeLoaded(true);
    } finally {
      if (nativeReqRef.current === req) setNativeLoading(false);
    }
  };

  useEffect(() => {
    nativeReqRef.current += 1;
    setNativeCandidates([]); setNativeStatus(null); setNativeNextCursor(undefined); setNativeLoaded(false); setNativeLoading(false);
    return () => { nativeReqRef.current += 1; };
  }, [secretaryId, config.identity, config.harness]);

  const nativeSelectOptions = useMemo(() => nativeCandidates.map((item) => ({
    value: item.nativeSessionId,
    label: item.title?.trim() || shortNativeId(item.nativeSessionId),
    description: [item.targetId, item.updatedAt ? formatTime(item.updatedAt) : ""].filter(Boolean).join(" · "),
  })), [nativeCandidates]);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setAttachId(config.nativeSessionId ?? "");
    setAttachCwd(config.cwd ?? "");
    setAttachSubmitAttempted(false);
    setConfirmDelete(false);
    setConfirmRemount(false);
  }, [secretaryId, config.nativeSessionId, config.cwd]);

  useEffect(() => {
    if (chiefDeleteBlocked) setConfirmDelete(false);
  }, [chiefDeleteBlocked]);

  const attachedAccounts = useMemo(
    () => allAccounts.filter((acc) => acc.secretaryId === secretaryId),
    [allAccounts, secretaryId],
  );

  const affectedDeleteAccounts = useMemo(
    () => affectedChannelAccountsForSecretary(channelGroups, secretaryId),
    [channelGroups, secretaryId],
  );

  const currentSecretarySummary = useMemo(
    () => secretaries.find((sec) => sec.id === secretaryId),
    [secretaries, secretaryId],
  );

  const takeoverSecretary = useMemo(
    () => resolveDeleteTakeoverSecretary(secretaries, secretaryId),
    [secretaries, secretaryId],
  );

  const channelsIncomplete = useMemo(
    () => channelGroups.length === 0 || channelGroups.some((group) => Boolean(group.error)),
    [channelGroups],
  );

  const resolvedSecretaryName = displayName?.trim() || currentSecretarySummary?.name?.trim() || config.name?.trim() || secretaryId;
  const deleteDialogCopy = useMemo(
    () =>
      buildSecretaryDeleteDialogCopy({
        secretaryName: resolvedSecretaryName,
        affectedAccounts: affectedDeleteAccounts,
        fallbackChannelCount: channelsIncomplete ? currentSecretarySummary?.channelCount : undefined,
        takeoverSecretary,
      }),
    [
      resolvedSecretaryName,
      affectedDeleteAccounts,
      channelsIncomplete,
      currentSecretarySummary?.channelCount,
      takeoverSecretary,
      locale,
    ],
  );

  const mountableAccounts = useMemo(
    () => allAccounts.filter((acc) => acc.secretaryId !== secretaryId),
    [allAccounts, secretaryId],
  );

  useEffect(() => {
    if (mountKey && mountableAccounts.some((a) => channelAccountKey(a.pluginId, a.accountId) === mountKey)) return;
    setMountKey(mountableAccounts[0] ? channelAccountKey(mountableAccounts[0].pluginId, mountableAccounts[0].accountId) : "");
    setConfirmRemount(false);
  }, [mountKey, mountableAccounts]);

  const selectedMountAccount = useMemo(
    () => mountableAccounts.find((a) => channelAccountKey(a.pluginId, a.accountId) === mountKey) ?? null,
    [mountableAccounts, mountKey],
  );

  const mountOptions = useMemo(
    () =>
      mountableAccounts.map((acc) => {
        const otherSec = acc.secretaryId ? (secNames.get(acc.secretaryId) ?? acc.secretaryId) : null;
        return {
          value: channelAccountKey(acc.pluginId, acc.accountId),
          label: otherSec
            ? t("written.sec.cardChannels.mountOptionRebind", "{account}（当前归属：{owner} · 将改绑）", {
                account: channelAccountTitle(acc),
                owner: otherSec,
              })
            : t("written.sec.cardChannels.mountOptionFree", "{account}（空闲可挂载）", {
                account: channelAccountTitle(acc),
              }),
        };
      }),
    [mountableAccounts, secNames, locale],
  );

  const selectedPrimarySet = useMemo(() => new Set(selectedPrimaryGroups), [selectedPrimaryGroups]);
  const selectedCoSet = useMemo(() => new Set(selectedCoGroups), [selectedCoGroups]);
  const totalSelectedCount = useMemo(
    () => new Set([...selectedPrimaryGroups, ...selectedCoGroups]).size,
    [selectedPrimaryGroups, selectedCoGroups],
  );
  const [groupQuery, setGroupQuery] = useState("");
  const [showArchivedGroups, setShowArchivedGroups] = useState(false);
  useEffect(() => {
    setGroupQuery("");
    setShowArchivedGroups(false);
  }, [secretaryId]);
  const bindableGroups = useMemo(
    () => resolveBindableGroups(groups, listPrefs, groupQuery, showArchivedGroups),
    [groups, listPrefs, groupQuery, showArchivedGroups],
  );
  const archivedRows = useMemo(
    () => groups.filter((g) => isGroupArchived(g, listPrefs)),
    [groups, listPrefs],
  );
  const hiddenArchivedSelectedCount = useMemo(
    () => (showArchivedGroups || bindableGroups.searching
      ? 0
      : archivedRows.filter((g) => selectedPrimarySet.has(g.workspaceId) || selectedCoSet.has(g.workspaceId)).length),
    [archivedRows, bindableGroups.searching, showArchivedGroups, selectedPrimarySet, selectedCoSet],
  );

  const reassigningGroups = useMemo(
    () => groups.filter((g) => selectedPrimarySet.has(g.workspaceId) && g.secretaryId && g.secretaryId !== secretaryId),
    [groups, selectedPrimarySet, secretaryId],
  );

  const handleMountAccount = async () => {
    if (!bridge || bindingBusy || !selectedMountAccount) return;
    if (selectedMountAccount.secretaryId && !confirmRemount) {
      setConfirmRemount(true);
      return;
    }
    setBindingBusy(true);
    try {
      await bridge.invoke("channels.account.bindSecretary", {
        pluginId: selectedMountAccount.pluginId,
        accountId: selectedMountAccount.accountId,
        secretaryId,
      });
      setConfirmRemount(false);
      await onRefresh();
      const okMsg = t("written.sec.cardChannels.mountedOk", "已将「{account}」挂载至本秘书。", {
        account: channelAccountTitle(selectedMountAccount),
      });
      onStatus(okMsg);
      toast.push({ tone: "ok", text: okMsg, sound: "knock" });
    } catch (err) {
      const msg = formatVortexError(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setBindingBusy(false);
    }
  };

  const handleUnbindAccount = async (pluginId: string, accountId: string, title: string) => {
    if (!bridge || bindingBusy) return;
    setBindingBusy(true);
    try {
      await bridge.invoke("channels.account.bindSecretary", {
        pluginId,
        accountId,
        secretaryId: null,
      });
      await onRefresh();
      const okMsg = t("written.sec.cardChannels.unboundOk", "已解绑渠道账号「{account}」。", { account: title });
      onStatus(okMsg);
      toast.push({ tone: "ok", text: okMsg, sound: "knock" });
    } catch (err) {
      const msg = formatVortexError(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setBindingBusy(false);
    }
  };

  const attachIdError =
    attachSubmitAttempted || attachId.trim().length > 0
      ? validateSecretaryAttachSessionId(attachId) ?? undefined
      : undefined;
  const attachCwdError =
    attachCwd.trim().length > 0 ? validateSecretaryAttachCwd(attachCwd) ?? undefined : undefined;

  const handleAttach = async () => {
    if (!bridge || attachBusy) return;
    setAttachSubmitAttempted(true);
    const idErr = validateSecretaryAttachSessionId(attachId);
    if (idErr) {
      toast.push({ tone: "error", text: idErr });
      focusFormField("sec-edit-native-id");
      return;
    }
    const cwdErr = validateSecretaryAttachCwd(attachCwd);
    if (cwdErr) {
      toast.push({ tone: "error", text: cwdErr });
      return;
    }
    setAttachBusy(true);
    try {
      await bridge.invoke("secretary.session.attach", {
        secretaryId,
        nativeSessionId: attachId.trim(),
        ...(attachCwd.trim() ? { cwd: attachCwd.trim() } : {}),
      });
      setAttachSubmitAttempted(false);
      await onRefresh();
      const msg = t("written.sec.native.attachedOk", "已绑定原生会话（{id}）。", { id: shortNativeId(attachId) });
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus(msg);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setAttachBusy(false);
    }
  };

  const handleDetach = async () => {
    if (!bridge || attachBusy) return;
    setAttachBusy(true);
    try {
      await bridge.invoke("secretary.session.detach", { secretaryId });
      setAttachId("");
      setAttachCwd("");
      await onRefresh();
      const msg = t("written.sec.native.detachedOk", "已解绑原生会话（原原生对话历史未受影响）。");
      toast.push({ tone: "ok", text: msg, sound: "knock" });
      onStatus(msg);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setAttachBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!bridge || deleting || chiefDeleteBlocked) return;
    setDeleting(true);
    const secretaryName = resolvedSecretaryName;
    const fallbackTakeoverName = takeoverSecretary
      ? takeoverSecretary.name?.trim() || takeoverSecretary.id
      : null;
    try {
      const res = await bridge.invoke<SecretaryDeleteResponse>("secretary.delete", { secretaryId });
      setConfirmDelete(false);
      const statusText = formatSecretaryDeletedStatus(
        secretaryName,
        res?.unboundChannels,
        fallbackTakeoverName,
        { secretaryNames: secNames },
      );
      onStatus(statusText);
      toast.push({ tone: "ok", text: statusText });
      onDeleted(secretaryId);
    } catch (err) {
      setConfirmDelete(false);
      const msg = formatVortexError(err);
      onStatus(msg, true);
      toast.push({ tone: "error", text: msg });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <ConfigSectionCard
        title={t("written.sec.cardChannels.title", "已挂载外部渠道账号")}
        count={attachedAccounts.length}
        subtitle={t("written.sec.cardChannels.sub", "挂载或解绑渠道账号会立即生效，无需额外点击其他保存按钮。")}
        ariaLabel={t("written.sec.cardChannels.aria", "外部渠道账号")}
        actions={
          <Button size="small" variant="quiet" onClick={() => onOpenChannelTab()}>
            <Icon name="link" />
            <span>{t("written.sec.cardChannels.manage", "管理外部渠道")}</span>
          </Button>
        }
      >
        {attachedAccounts.length === 0 ? (
          <p className="written-field-hint">
            {t(
              "written.sec.cardChannels.empty",
              "暂未挂载外部渠道账号。同一位秘书可同时挂载多个渠道账号（含同平台多个账号），可在下方一键挂载或前往「外部渠道」新建账号。",
            )}
          </p>
        ) : (
          <div className="written-simple-list">
            {attachedAccounts.map((acc) => {
              const meta = channelStateMeta(acc.state);
              const title = channelAccountTitle(acc);
              const key = channelAccountKey(acc.pluginId, acc.accountId);
              return (
                <div key={key} className="written-simple-item">
                  <div className="written-simple-item-main">
                    <span className="written-simple-item-title">{title}</span>
                    <span className="written-simple-item-sub">
                      {acc.accountId}
                      {acc.accountLabel ? ` · ${acc.accountLabel}` : ""}
                      {acc.bindings.length > 0 ? ` · ${acc.bindings.length}` : ""}
                    </span>
                  </div>
                  <div className="written-simple-item-controls">
                    <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                    <Button size="small" variant="quiet" onClick={() => onOpenChannelTab(key)}>
                      {t("written.sec.cardChannels.configure", "配置账号")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={bindingBusy}
                      onClick={() => void handleUnbindAccount(acc.pluginId, acc.accountId, title)}
                    >
                      {t("written.sec.cardChannels.unbind", "解绑")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {mountableAccounts.length > 0 && (
          <>
            <div className="written-inline-form">
              <Select
                options={mountOptions}
                value={mountKey}
                onChange={(val) => {
                  setMountKey(val);
                  setConfirmRemount(false);
                }}
              />
              <Button
                size="small"
                variant="primary"
                busy={bindingBusy}
                disabled={!selectedMountAccount}
                onClick={() => void handleMountAccount()}
              >
                {confirmRemount
                  ? t("written.sec.cardChannels.confirmRemount", "确认改绑到本秘书")
                  : t("written.sec.cardChannels.mount", "挂载到本秘书")}
              </Button>
            </div>
            {confirmRemount && selectedMountAccount?.secretaryId && (
              <Notice
                tone="warn"
                title={t("written.sec.cardChannels.remountTitle", "确认改绑外部渠道账号")}
                text={t(
                  "written.sec.cardChannels.remountText",
                  "「{account}」当前归属秘书「{owner}」。每个账号仅归属 1 位秘书，确认后将立即切换至本秘书。",
                  {
                    account: channelAccountTitle(selectedMountAccount),
                    owner: secNames.get(selectedMountAccount.secretaryId) ?? selectedMountAccount.secretaryId,
                  },
                )}
              />
            )}
          </>
        )}
      </ConfigSectionCard>

      <div data-wsc-section="groups">
        <ConfigSectionCard
          title={t("written.sec.cardGroups.title", "负责项目组")}
          count={totalSelectedCount}
          dirty={groupsDirty}
          subtitle={
            totalSelectedCount > 0
              ? t(
                  "written.sec.cardGroups.subMultiSummary",
                  "当前已选：主秘书 {primary} 组 · 副秘书 {co} 组。主秘书独占巡检与 IdleWatch 升级，副秘书可阅读与协助群务且不影响现有主秘书；修改后随页面底部「保存」统一生效。",
                  {
                    primary: selectedPrimarySet.size,
                    co: selectedCoSet.size,
                  },
                )
              : t(
                  "written.sec.cardGroups.subMulti",
                  "按组选择本秘书角色：主秘书独占巡检与 IdleWatch 升级，副秘书可阅读与协助群务且不影响现有主秘书；修改后随页面底部「保存」统一生效。",
                )
          }
          ariaLabel={t("written.sec.cardGroups.title", "负责项目组")}
        >
          {!catalogLoaded && groups.length === 0 ? (
            <p className="written-field-hint" role="status" aria-busy="true">
              {t("written.sec.cardGroups.loading", "正在读取项目组…")}
            </p>
          ) : groups.length === 0 ? (
            <p className="written-field-hint">
              {t("written.sec.cardGroups.empty", "当前还没有项目组，可前往「项目组」书签创建。")}
            </p>
          ) : (
            <>
              <div className="written-sec-bind-toolbar">
                <div className="written-sec-bind-search">
                  <input
                    type="search"
                    className="sp-input written-sec-bind-search-input"
                    value={groupQuery}
                    placeholder={t("written.sec.cardGroups.searchPh", "搜索项目组名称（含已归档）…")}
                    aria-label={t("written.sec.cardGroups.searchAria", "搜索项目组")}
                    onChange={(e) => setGroupQuery(e.target.value)}
                  />
                  {groupQuery.trim().length > 0 && (
                    <Button
                      size="small"
                      variant="quiet"
                      className="written-sec-bind-search-clear"
                      onClick={() => setGroupQuery("")}
                    >
                      {t("written.sec.cardGroups.clearSearch", "清除搜索")}
                    </Button>
                  )}
                </div>
                {bindableGroups.searching && (
                  <span className="written-sec-bind-search-meta" role="status">
                    {t("written.sec.cardGroups.searchMeta", "匹配 {n} 项", { n: bindableGroups.visible.length })}
                    {bindableGroups.matchedArchivedCount > 0 ? ` · ${t("written.sec.cardGroups.searchArchivedMeta", "含已归档 {n} 项", { n: bindableGroups.matchedArchivedCount })}` : ""}
                  </span>
                )}
              </div>
              {bindableGroups.visible.length === 0 ? (
                <p className="written-field-hint written-sec-bind-empty" role="status">
                  {bindableGroups.searching
                    ? t("written.sec.cardGroups.searchEmpty", "没有匹配「{query}」的项目组。", { query: groupQuery.trim() })
                    : t("written.sec.cardGroups.noActiveHint", "当前没有活跃项目组；可搜索已归档项目组或展开查看。")}
                </p>
              ) : (
                <div
                  className="written-sec-bind-list"
                  role="list"
                  aria-label={t("written.sec.cardGroups.listAria", "选择负责的项目组")}
                >
                  {bindableGroups.visible.map(({ group: g, archived }) => {
                    const role: SecretaryGroupRoleValue = selectedPrimarySet.has(g.workspaceId)
                      ? "primary"
                      : selectedCoSet.has(g.workspaceId)
                        ? "co"
                        : "none";
                    const isSavedCo = g.secretaryId !== secretaryId && groupCoSecretaryIds(g).includes(secretaryId);
                    const otherSec =
                      g.secretaryId && g.secretaryId !== secretaryId
                        ? (secNames.get(g.secretaryId) ?? g.secretaryId)
                        : null;
                    const subText = `${t("written.sec.cardGroups.membersCount", "{n} 人", { n: g.members })} · ${
                      g.secretaryId === secretaryId
                        ? t("written.sec.role.primaryCurrent", "当前为主秘书")
                        : isSavedCo
                          ? otherSec
                            ? t("written.sec.role.coCurrentWithPrimary", "当前为协管副秘书（主秘书：{name}）", {
                                name: otherSec,
                              })
                            : t("written.sec.role.coCurrent", "当前为协管副秘书")
                          : otherSec
                            ? t("written.sec.role.otherPrimary", "当前主秘书：{name}", { name: otherSec })
                            : t("written.sec.role.unassigned", "未指定主秘书")
                    }`;
                    return (
                      <div
                        key={g.workspaceId}
                        role="listitem"
                        className={`written-sec-bind-row is-role-${role}${archived ? " is-archived" : ""}`}
                        data-bind-ws={g.workspaceId}
                        data-bind-role={role}
                        data-bind-archived={archived ? "true" : "false"}
                      >
                        <div className="written-sec-bind-info">
                          <span className="written-sec-bind-title-line">
                            <span className="written-sec-bind-title" title={g.name}>
                              {g.name}
                            </span>
                            {archived && (
                              <span className="written-archived-badge">
                                {t("written.archived.badge", "已归档")}
                              </span>
                            )}
                          </span>
                          <span className="written-sec-bind-sub" title={subText}>
                            {subText}
                          </span>
                        </div>
                        <div className="written-sec-bind-controls">
                          <PaperSegmented<SecretaryGroupRoleValue>
                            size="small"
                            overflow="wrap"
                            role="radiogroup"
                            disabled={savingAll}
                            className="written-sec-bind-seg"
                            ariaLabel={t("written.sec.role.segAria", "{name} 参与角色", { name: g.name })}
                            value={role}
                            onChange={(next) => onChangeGroupRole(g.workspaceId, next)}
                            options={[
                              { value: "none", label: t("written.sec.role.segNone", "未参与") },
                              { value: "co", label: t("written.sec.role.segCo", "副秘书") },
                              { value: "primary", label: t("written.sec.role.segPrimary", "主秘书") },
                            ]}
                          />
                          <Button
                            size="small"
                            variant="quiet"
                            className="written-sec-bind-view-btn"
                            onClick={() => onNavigateSection({ section: "groups", workspaceId: g.workspaceId })}
                          >
                            {t("written.sec.cardGroups.viewConfig", "查看组配置")}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {!bindableGroups.searching && bindableGroups.showArchivedToggle && (
                <div className="written-sec-bind-archived-row">
                  <button
                    type="button"
                    className="written-sec-bind-archived-toggle"
                    aria-expanded={showArchivedGroups}
                    data-bind-archived-toggle="true"
                    onClick={() => setShowArchivedGroups((prev) => !prev)}
                  >
                    <span>
                      {showArchivedGroups
                        ? t("written.sec.cardGroups.hideArchived", "收起已归档（{count}）", { count: bindableGroups.archivedCount })
                        : t("written.sec.cardGroups.showArchived", "显示已归档（{count}）", { count: bindableGroups.archivedCount })}
                      {hiddenArchivedSelectedCount > 0
                        ? ` · ${t("written.sec.cardGroups.hiddenSelected", "已绑定 {n}", { n: hiddenArchivedSelectedCount })}`
                        : ""}
                    </span>
                    <span className="written-sec-bind-archived-chevron" data-open={showArchivedGroups ? "true" : "false"} aria-hidden="true">▾</span>
                  </button>
                  {!showArchivedGroups && hiddenArchivedSelectedCount > 0 && (
                    <span className="written-sec-bind-archived-note">
                      {t("written.sec.cardGroups.archivedDraftKept", "草稿绑定已保留，展开或搜索可查看")}
                    </span>
                  )}
                </div>
              )}
              {reassigningGroups.length > 0 && (
                <Notice
                  tone="warn"
                  title={t("written.sec.cardGroups.reassignWarnTitle", "保存将改派项目组负责秘书")}
                  text={t("written.sec.cardGroups.reassignWarnText", "以下项目组当前由其他秘书负责，保存后将改派给本秘书：{names}。", {
                    names: reassigningGroups
                      .map((g) => (locale.startsWith("en") ? `"${g.name}"` : `「${g.name}」`))
                      .join(locale.startsWith("en") ? ", " : "、"),
                  })}
                />
              )}
            </>
          )}
        </ConfigSectionCard>
      </div>

      <ConfigSectionCard
        title={t("written.sec.cardDanger.title", "原生会话接管与危险操作")}
        tone="danger"
        subtitle={t("written.sec.cardDanger.sub", "接管本地已有原生会话，或永久删除该秘书。与日常基础配置隔离。")}
        ariaLabel={t("written.sec.cardDanger.aria", "原生会话接管与危险删除")}
      >
        {config.nativeSessionId && (
          <Notice
            tone="info"
            title={t("written.sec.native.boundTitle", "已绑定原生会话：{id}", {
              id: shortNativeId(config.nativeSessionId),
            })}
            text={
              config.cwd
                ? t("written.sec.native.boundTextWithCwd", "完整编号：{id} · 目录：{cwd}", {
                    id: config.nativeSessionId,
                    cwd: config.cwd,
                  })
                : t("written.sec.native.boundText", "完整编号：{id}", { id: config.nativeSessionId })
            }
            actions={
              <Button size="small" variant="quiet" busy={attachBusy} onClick={() => void handleDetach()}>
                {t("written.sec.native.detach", "解绑原生会话")}
              </Button>
            }
          />
        )}
        <Field
          label={t("written.sec.native.pickLabel", "从本机原生会话选择（可选）")}
          hint={t("written.sec.native.pickHint", "选中后仅自动填入下方原生会话编号，不改写工作目录。")}
        >
          <div className="written-native-picker-inline">
            <Select
              searchable
              disabled={nativeLoading || nativeSelectOptions.length === 0}
              value={nativeSelectOptions.some((o) => o.value === attachId) ? attachId : ""}
              options={nativeSelectOptions}
              placeholder={
                !nativeLoaded
                  ? t("written.sec.native.phLoad", "点击右侧「加载列表」读取本机候选会话…")
                  : nativeStatus === "unsupported"
                    ? t("written.sec.native.phUnsupported", "当前路由或引擎不支持自动枚举（请手动填写）")
                    : nativeStatus === "unavailable"
                      ? t("written.sec.native.phUnavailable", "暂无法读取本机原生会话（可重试或手动填写）")
                      : nativeSelectOptions.length === 0
                        ? t("written.sec.native.phEmpty", "暂未发现可选本机原生会话")
                        : t("written.sec.native.phSelect", "选择要接管的本机原生会话…")
              }
              onChange={(val) => setAttachId(val)}
            />
            <Button size="small" variant="quiet" busy={nativeLoading} onClick={() => void loadNativeSessions()}>
              {nativeLoaded ? t("written.action.refresh", "刷新") : t("written.sec.native.loadList", "加载列表")}
            </Button>
            {nativeNextCursor && (
              <Button size="small" variant="quiet" disabled={nativeLoading} onClick={() => void loadNativeSessions(nativeNextCursor)}>
                {t("written.action.more", "更多")}
              </Button>
            )}
          </div>
        </Field>
        <div className="sp-form-row">
          <Field
            label={t("written.sec.native.idLabel", "原生会话编号")}
            htmlFor="sec-edit-native-id"
            error={attachIdError}
          >
            <input
              id="sec-edit-native-id"
              className="sp-input sp-input--mono"
              aria-invalid={attachIdError ? "true" : undefined}
              value={attachId}
              placeholder={t("written.sec.native.idPh", "选择上方会话，或手动粘贴原生会话编号")}
              onChange={(e) => setAttachId(e.target.value)}
            />
          </Field>
          <Field
            label={t("written.sec.native.cwdLabel", "原会话工作目录（选填）")}
            error={attachCwdError}
          >
            <DirectoryPickerField
              value={attachCwd}
              onChange={setAttachCwd}
              title={t("written.sec.native.cwdTitle", "选择原生会话工作目录")}
              placeholder={t("written.sec.native.cwdPh", "留空使用秘书默认目录")}
            />
          </Field>
        </div>
        {chiefDeleteBlocked && (
          <Notice
            tone="warn"
            title={t("written.sec.chief.deleteBlockTitle", "删除前请先移交秘书长")}
            text={t(
              "written.sec.chief.deleteBlockText",
              "当前仍有其他秘书，请先将「秘书长」移交给其他秘书后，再删除本秘书。",
            )}
          />
        )}
        <div className="written-sec-danger-row">
          <Button size="small" busy={attachBusy} disabled={!attachId.trim()} onClick={() => void handleAttach()}>
            {t("written.sec.native.attachBtn", "绑定并接管会话")}
          </Button>
          <Button
            size="small"
            variant="danger"
            disabled={chiefDeleteBlocked || deleting}
            onClick={() => {
              if (!chiefDeleteBlocked && !deleting) setConfirmDelete(true);
            }}
          >
            <Icon name="trash" /><span>{t("written.sec.delete.button", "删除秘书")}</span>
          </Button>
        </div>
      </ConfigSectionCard>

      <ConfirmDialog
        open={confirmDelete && !chiefDeleteBlocked}
        danger
        busy={deleting}
        title={deleteDialogCopy.title}
        text={deleteDialogCopy.text}
        confirmLabel={deleteDialogCopy.confirmLabel}
        cancelLabel={deleteDialogCopy.cancelLabel}
        onCancel={() => {
          if (!deleting) setConfirmDelete(false);
        }}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}
