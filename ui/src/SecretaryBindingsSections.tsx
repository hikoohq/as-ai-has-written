import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfirmDialog,
  DirectoryPickerField,
  Field,
  Notice,
  PaperSegmented,
  SaveBoundaryPill,
  Select,
  StatusBadge,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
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
  shortNativeId,
  type ChannelPluginGroup,
  type GroupSummary,
  type MainSectionNavPayload,
  type SecretaryConfig,
  type SecretarySummary,
} from "./types.js";

type NativeSessionCandidate = { nativeSessionId: string; title?: string; updatedAt?: string; targetId: string };
type NativeSessionsListResult = { items: NativeSessionCandidate[]; nextCursor?: string; status?: "unavailable" | "unsupported" };

type GroupRoleValue = "none" | "co" | "primary";

function groupSetKey(ids: readonly string[]): string {
  return [...new Set(ids)].sort().join("\0");
}

function groupBindingsKey(primaryIds: readonly string[], coIds: readonly string[]): string {
  return `${groupSetKey(primaryIds)}\u0001${groupSetKey(coIds)}`;
}

export interface SecretaryBindingsSectionsProps {
  secretaryId: string;
  config: SecretaryConfig;
  displayName?: string;
  chiefDeleteBlocked?: boolean;
  managedGroupIds: string[];
  coManagedGroupIds?: string[];
  groups: GroupSummary[];
  secretaries: SecretarySummary[];
  channelGroups: ChannelPluginGroup[];
  onRefresh: () => Promise<void>;
  onOpenChannelTab: (focusKey?: string) => void;
  onNavigateSection: (payload: MainSectionNavPayload) => void;
  onGroupsDirtyChange?: (dirty: boolean) => void;
  onDeleted: (secretaryId: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

export function SecretaryBindingsSections({
  secretaryId,
  config,
  displayName,
  chiefDeleteBlocked = false,
  managedGroupIds,
  coManagedGroupIds,
  groups,
  secretaries,
  channelGroups,
  onRefresh,
  onOpenChannelTab,
  onNavigateSection,
  onGroupsDirtyChange,
  onDeleted,
  onStatus,
}: SecretaryBindingsSectionsProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const toast = usePaperToast();
  const allAccounts = useMemo(() => flattenChannelAccounts(channelGroups), [channelGroups]);
  const secNames = useMemo(() => new Map(secretaries.map((s) => [s.id, s.name])), [secretaries]);

  const serverCoManagedIds = useMemo(() => {
    const primarySet = new Set(managedGroupIds);
    const source =
      coManagedGroupIds ??
      groups.filter((g) => groupCoSecretaryIds(g).includes(secretaryId)).map((g) => g.workspaceId);
    return [...new Set(source)].filter((id) => !primarySet.has(id));
  }, [coManagedGroupIds, groups, managedGroupIds, secretaryId]);

  const [mountKey, setMountKey] = useState("");
  const [confirmRemount, setConfirmRemount] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);

  const [selectedPrimaryGroups, setSelectedPrimaryGroups] = useState<string[]>(managedGroupIds);
  const [selectedCoGroups, setSelectedCoGroups] = useState<string[]>(serverCoManagedIds);
  const [savingGroups, setSavingGroups] = useState(false);
  const [groupsNotice, setGroupsNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [attachId, setAttachId] = useState(config.nativeSessionId ?? "");
  const [attachCwd, setAttachCwd] = useState(config.cwd ?? "");
  const [attachBusy, setAttachBusy] = useState(false);
  const [attachError, setAttachError] = useState("");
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

  const serverBindingsKey = useMemo(
    () => groupBindingsKey(managedGroupIds, serverCoManagedIds),
    [managedGroupIds, serverCoManagedIds],
  );
  const draftBindingsKey = useMemo(
    () => groupBindingsKey(selectedPrimaryGroups, selectedCoGroups),
    [selectedPrimaryGroups, selectedCoGroups],
  );
  const groupsDirty = draftBindingsKey !== serverBindingsKey;
  const draftBindingsKeyRef = useRef(draftBindingsKey);
  draftBindingsKeyRef.current = draftBindingsKey;
  const lastSecIdRef = useRef(secretaryId);
  const lastServerKeyRef = useRef(serverBindingsKey);

  useEffect(() => {
    const switchedSecretary = lastSecIdRef.current !== secretaryId;
    const prevServerKey = lastServerKeyRef.current;
    const serverChanged = prevServerKey !== serverBindingsKey;
    const userEdited = draftBindingsKeyRef.current !== prevServerKey;
    lastSecIdRef.current = secretaryId;
    lastServerKeyRef.current = serverBindingsKey;
    if (switchedSecretary || (serverChanged && !userEdited)) {
      setSelectedPrimaryGroups(managedGroupIds);
      setSelectedCoGroups(serverCoManagedIds);
      if (switchedSecretary) setGroupsNotice(null);
    }
  }, [secretaryId, serverBindingsKey, managedGroupIds, serverCoManagedIds]);

  useEffect(() => {
    onGroupsDirtyChange?.(groupsDirty);
  }, [groupsDirty, onGroupsDirtyChange]);

  useEffect(() => () => onGroupsDirtyChange?.(false), [onGroupsDirtyChange]);

  useEffect(() => {
    setAttachId(config.nativeSessionId ?? "");
    setAttachCwd(config.cwd ?? "");
    setAttachError("");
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
          label: `${channelAccountTitle(acc)}${otherSec ? `（当前归属：${otherSec} · 将改绑）` : "（空闲可挂载）"}`,
        };
      }),
    [mountableAccounts, secNames],
  );

  const selectedPrimarySet = useMemo(() => new Set(selectedPrimaryGroups), [selectedPrimaryGroups]);
  const selectedCoSet = useMemo(() => new Set(selectedCoGroups), [selectedCoGroups]);
  const totalSelectedCount = useMemo(
    () => new Set([...selectedPrimaryGroups, ...selectedCoGroups]).size,
    [selectedPrimaryGroups, selectedCoGroups],
  );

  const reassigningGroups = useMemo(
    () => groups.filter((g) => selectedPrimarySet.has(g.workspaceId) && g.secretaryId && g.secretaryId !== secretaryId),
    [groups, selectedPrimarySet, secretaryId],
  );

  const setGroupRole = (workspaceId: string, role: GroupRoleValue) => {
    setGroupsNotice(null);
    setSelectedPrimaryGroups((prev) => {
      const without = prev.filter((id) => id !== workspaceId);
      return role === "primary" ? [...without, workspaceId] : without;
    });
    setSelectedCoGroups((prev) => {
      const without = prev.filter((id) => id !== workspaceId);
      return role === "co" ? [...without, workspaceId] : without;
    });
  };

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
      onStatus(`已将「${channelAccountTitle(selectedMountAccount)}」挂载至本秘书。`);
    } catch (err) {
      onStatus(formatVortexError(err), true);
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
      onStatus(`已解绑渠道账号「${title}」。`);
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setBindingBusy(false);
    }
  };

  const handleSaveManagedGroups = async () => {
    if (!bridge || savingGroups) return;
    if (!groupsDirty) {
      setGroupsNotice({ tone: "ok", text: "负责项目组当前无未保存改动。" });
      return;
    }
    setSavingGroups(true);
    setGroupsNotice(null);
    const savedPrimary = [...new Set(selectedPrimaryGroups)];
    const primarySet = new Set(savedPrimary);
    const savedCo = [...new Set(selectedCoGroups)].filter((id) => !primarySet.has(id));
    try {
      await bridge.invoke("secretary.setGroups", {
        secretaryId,
        workspaceIds: savedPrimary,
        coWorkspaceIds: savedCo,
      });
      lastServerKeyRef.current = groupBindingsKey(savedPrimary, savedCo);
      await onRefresh();
      setGroupsNotice({ tone: "ok", text: "负责项目组已保存。" });
      onStatus("已更新该秘书负责的项目组。");
    } catch (err) {
      const msg = formatVortexError(err);
      setGroupsNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setSavingGroups(false);
    }
  };

  const handleAttach = async () => {
    if (!bridge || attachBusy || !attachId.trim()) return;
    setAttachBusy(true);
    setAttachError("");
    try {
      await bridge.invoke("secretary.session.attach", {
        secretaryId,
        nativeSessionId: attachId.trim(),
        ...(attachCwd.trim() ? { cwd: attachCwd.trim() } : {}),
      });
      await onRefresh();
      onStatus(`已绑定原生会话（${shortNativeId(attachId)}）。`);
    } catch (err) {
      setAttachError(formatVortexError(err));
    } finally {
      setAttachBusy(false);
    }
  };

  const handleDetach = async () => {
    if (!bridge || attachBusy) return;
    setAttachBusy(true);
    setAttachError("");
    try {
      await bridge.invoke("secretary.session.detach", { secretaryId });
      setAttachId("");
      setAttachCwd("");
      await onRefresh();
      onStatus("已解绑原生会话（原原生对话历史未受影响）。");
    } catch (err) {
      setAttachError(formatVortexError(err));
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
        title={t("written.sec.cardChannels.title", "已挂载外部渠道账号（N:1）")}
        count={attachedAccounts.length}
        badge={<SaveBoundaryPill state="instant" label={t("written.pill.instantMount", "即时挂载 / 解绑")} />}
        subtitle={t("written.sec.cardChannels.sub", "挂载或解绑渠道账号会立即生效，无需额外点击其他保存按钮。")}
        ariaLabel="外部渠道账号"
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
                title="确认改绑外部渠道账号"
                text={`「${channelAccountTitle(selectedMountAccount)}」当前归属秘书「${secNames.get(selectedMountAccount.secretaryId) ?? selectedMountAccount.secretaryId}」。1 个账号仅归属 1 位秘书，确认后将立即切换至本秘书。`}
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
          badge={<SaveBoundaryPill state={groupsDirty ? "dirty" : "active"} />}
          subtitle={t(
            "written.sec.cardGroups.subMulti",
            "按组选择本秘书角色：主秘书独占巡检与 IdleWatch 升级，副秘书可阅读与协助群务且不影响现有主秘书。",
          )}
          ariaLabel="负责项目组"
          footHint={
            groups.length > 0
              ? groupsDirty
                ? `${t("written.sec.cardGroups.summaryRoles", "主责 {primary} · 协管 {co}", { primary: selectedPrimaryGroups.length, co: selectedCoGroups.length })} · ${t("written.sec.cardGroups.footDirty", "已调整负责项目组，请点击保存生效。")}`
                : `${t("written.sec.cardGroups.summaryRoles", "主责 {primary} · 协管 {co}", { primary: selectedPrimaryGroups.length, co: selectedCoGroups.length })} · ${t("written.sec.cardGroups.footClean", "当前负责项目组已与已保存状态一致。")}`
              : undefined
          }
          footActions={
            groups.length > 0 ? (
              <CardSaveBar
                dirty={groupsDirty}
                saving={savingGroups}
                confirmBeforeSave={reassigningGroups.length > 0 ? true : undefined}
                saveLabel={t("written.sec.cardGroups.save", "保存负责项目组")}
                saveConfirmLabel={
                  reassigningGroups.length > 0
                    ? t("written.sec.cardGroups.confirmReassign", "确认改派并保存")
                    : undefined
                }
                changeToken={draftBindingsKey}
                onSave={handleSaveManagedGroups}
                onReset={() => {
                  setSelectedPrimaryGroups(managedGroupIds);
                  setSelectedCoGroups(serverCoManagedIds);
                  setGroupsNotice(null);
                }}
              />
            ) : undefined
          }
        >
          {groups.length === 0 ? (
            <p className="written-field-hint">当前还没有项目组，可前往「项目组」书签创建。</p>
          ) : (
            <>
              <div className="written-sec-bind-list" role="list" aria-label="选择负责的项目组">
                {groups.map((g) => {
                  const role: GroupRoleValue = selectedPrimarySet.has(g.workspaceId)
                    ? "primary"
                    : selectedCoSet.has(g.workspaceId)
                      ? "co"
                      : "none";
                  const isSavedCo = g.secretaryId !== secretaryId && groupCoSecretaryIds(g).includes(secretaryId);
                  const otherSec =
                    g.secretaryId && g.secretaryId !== secretaryId
                      ? (secNames.get(g.secretaryId) ?? g.secretaryId)
                      : null;
                  const subText = `${g.workspaceId} · ${g.members} 人 · ${
                    g.secretaryId === secretaryId
                      ? t("written.sec.role.primaryCurrent", "当前为主秘书")
                      : isSavedCo
                        ? `${t("written.sec.role.coCurrent", "当前为协管副秘书")}${otherSec ? `（主秘书：${otherSec}）` : ""}`
                        : otherSec
                          ? t("written.sec.role.otherPrimary", "当前主秘书：{name}", { name: otherSec })
                          : t("written.sec.role.unassigned", "未指定主秘书")
                  }`;
                  return (
                    <div
                      key={g.workspaceId}
                      role="listitem"
                      className={`written-sec-bind-row is-role-${role}`}
                      data-bind-ws={g.workspaceId}
                      data-bind-role={role}
                    >
                      <div className="written-sec-bind-info">
                        <span className="written-sec-bind-title" title={g.name}>
                          {g.name}
                        </span>
                        <span className="written-sec-bind-sub" title={subText}>
                          {subText}
                        </span>
                      </div>
                      <div className="written-sec-bind-controls">
                        <PaperSegmented<GroupRoleValue>
                          size="small"
                          overflow="wrap"
                          role="radiogroup"
                          disabled={savingGroups}
                          className="written-sec-bind-seg"
                          ariaLabel={`${g.name} 参与角色`}
                          value={role}
                          onChange={(next) => setGroupRole(g.workspaceId, next)}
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
              {reassigningGroups.length > 0 && (
                <Notice
                  tone="warn"
                  title={t("written.sec.cardGroups.reassignWarnTitle", "保存将改派项目组负责秘书")}
                  text={t("written.sec.cardGroups.reassignWarnText", "以下项目组当前由其他秘书负责，保存后将改派给本秘书：{names}。", {
                    names: reassigningGroups.map((g) => `「${g.name}」`).join("、"),
                  })}
                />
              )}
              {groupsNotice && <Notice tone={groupsNotice.tone} text={groupsNotice.text} />}
            </>
          )}
        </ConfigSectionCard>
      </div>

      <ConfigSectionCard
        title={t("written.sec.cardDanger.title", "原生会话接管与危险操作")}
        tone="danger"
        badge={<SaveBoundaryPill state="locked" label={t("written.pill.advanced", "独立高级区")} />}
        subtitle={t("written.sec.cardDanger.sub", "接管本地已有原生会话，或永久删除该秘书。与日常基础配置隔离。")}
        ariaLabel="原生会话接管与危险删除"
      >
        {config.nativeSessionId && (
          <Notice
            tone="info"
            title={`已绑定原生会话：${shortNativeId(config.nativeSessionId)}`}
            text={`完整编号：${config.nativeSessionId}${config.cwd ? ` · 目录：${config.cwd}` : ""}`}
            actions={
              <Button size="small" variant="quiet" busy={attachBusy} onClick={() => void handleDetach()}>
                解绑原生会话
              </Button>
            }
          />
        )}
        <Field label="从本机原生会话选择（可选）" hint="选中后仅自动填入下方原生会话编号，不改写工作目录。">
          <div className="written-native-picker-inline">
            <Select
              searchable
              disabled={nativeLoading || nativeSelectOptions.length === 0}
              value={nativeSelectOptions.some((o) => o.value === attachId) ? attachId : ""}
              options={nativeSelectOptions}
              placeholder={!nativeLoaded ? "点击右侧「加载列表」读取本机候选会话…" : nativeStatus === "unsupported" ? "当前路由或引擎不支持自动枚举（请手动填写）" : nativeStatus === "unavailable" ? "暂无法读取本机原生会话（可重试或手动填写）" : nativeSelectOptions.length === 0 ? "暂未发现可选本机原生会话" : "选择要接管的本机原生会话…"}
              onChange={(val) => setAttachId(val)}
            />
            <Button size="small" variant="quiet" busy={nativeLoading} onClick={() => void loadNativeSessions()}>{nativeLoaded ? "刷新" : "加载列表"}</Button>
            {nativeNextCursor && <Button size="small" variant="quiet" disabled={nativeLoading} onClick={() => void loadNativeSessions(nativeNextCursor)}>更多</Button>}
          </div>
        </Field>
        <div className="sp-form-row">
          <Field label="原生会话编号" htmlFor="sec-edit-native-id">
            <input
              id="sec-edit-native-id"
              className="sp-input sp-input--mono"
              value={attachId}
              placeholder="选择上方会话，或手动粘贴原生会话编号"
              onChange={(e) => setAttachId(e.target.value)}
            />
          </Field>
          <Field label="原会话工作目录（选填）">
            <DirectoryPickerField
              value={attachCwd}
              onChange={setAttachCwd}
              title="选择原生会话工作目录"
              placeholder="留空使用秘书默认目录"
            />
          </Field>
        </div>
        {attachError && <Notice tone="error" text={attachError} />}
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
            绑定并接管会话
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
