import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Button,
  CommandMenuPopover,
  dialogStack,
  handleCommandMenuKeyDown,
  StatusBadge,
  useUiLocale,
  useUiPreferences,
  type CommandMenuItem,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { hasAnyQuoteNote, type DraftQuoteItem } from "./quote-helpers.js";
import { QuoteQueueTray } from "./QuoteQueueTray.js";
import { PendingQueueTray, type PendingQueueItem } from "./PendingQueueTray.js";
import { ComposerExpandButton } from "./ComposerExpandButton.js";
import { AttachImageButton, ChatAttachmentTray } from "./ChatAttachmentTray.js";
import { useChatAttachments } from "./useChatAttachments.js";
import { t } from "./i18n.js";
import {
  findActiveMentionTrigger,
  replaceMentionTrigger,
  type MentionTriggerMatch,
} from "./mention-trigger.js";
import { isModifiedCommandKey } from "./slash-commands.js";
import { SlashCommandMenu } from "./SlashCommandMenu.js";
import { RunningCommandBar } from "./RunningCommandBar.js";
import {
  PrivateSlashFeedback,
  usePrivateSlash,
  type PrivateSlashAlternativeHandlers,
} from "./usePrivateSlash.js";
import {
  readBusySendMode,
  resolveBusySendControls,
  type BusySendMode,
} from "./busy-send-mode.js";
import { resolveMentionMemberLabel } from "./chat-ux-helpers.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  Icon,
  isSendShortcutTriggered,
  sendShortcutHintPair,
  sendShortcutLabel,
  type ChatAttachmentItem,
  type IdentityOption,
  type PrivateCommandMode,
  type PrivateNativeCommandsSnapshot,
  type ProgressStatus,
  type ProgressStepStatus,
  type TaskOverviewGroup,
} from "./types.js";
import {
  resolveMentionPickerData,
  resolveStatusOverview,
  type GroupInactiveReason,
} from "./secretary-archived-filter.js";

const GROUP_STATUS_META: Record<ProgressStatus, { label: string; tone: StatusTone }> = {
  in_progress: { label: "进行中", tone: "working" },
  waiting: { label: "等待中", tone: "waiting" },
  blocked: { label: "阻塞", tone: "error" },
  paused: { label: "已暂停", tone: "idle" },
  completed: { label: "已完成", tone: "ok" },
};

const STEP_STATUS_SHORT: Record<ProgressStepStatus, string> = {
  done: "已完成",
  in_progress: "进行中",
  queued: "排队中",
  blocked: "阻塞",
};

function statusMetaLabel(status: ProgressStatus): string {
  switch (status) {
    case "in_progress": return t("written.sec.status.progressInProgress", "进行中");
    case "waiting": return t("written.sec.status.progressWaiting", "等待中");
    case "blocked": return t("written.sec.status.progressBlocked", "阻塞");
    case "paused": return t("written.sec.status.progressPaused", "已暂停");
    default: return t("written.sec.status.progressCompleted", "已完成");
  }
}

function stepStatusLabel(status: ProgressStepStatus): string {
  switch (status) {
    case "done": return t("written.sec.status.stepDone", "已完成");
    case "in_progress": return t("written.sec.status.stepInProgress", "进行中");
    case "queued": return t("written.sec.status.stepQueued", "排队中");
    default: return t("written.sec.status.stepBlocked", "阻塞");
  }
}

function ownerDisplayName(
  group: TaskOverviewGroup,
  owner?: string,
  identities?: readonly IdentityOption[],
): string {
  if (!owner) return "";
  const matched = group.members?.find((m) => m.id === owner);
  if (!matched) return owner;
  return resolveMentionMemberLabel({ id: matched.id, name: matched.name }, identities);
}

function archivedReasonLabel(reason: GroupInactiveReason | null): string {
  return reason === "paused"
    ? t("written.sec.groups.statusPaused", "暂停")
    : t("written.archived.badge", "已归档");
}

export interface SecretaryComposerProps {
  secretaryId: string;
  identityScopeKey?: string;
  canSend: boolean;
  busy?: boolean;
  canSteer?: boolean;
  canInterrupt?: boolean;
  sending: boolean;
  runningCommand?: string | null;
  draft: string;
  nativeCommands?: PrivateNativeCommandsSnapshot;
  quotes?: readonly DraftQuoteItem[];
  focusQuoteId?: string | null;
  pendingQueue?: readonly PendingQueueItem[];
  queueBusyKey?: string | null;
  focusComposerSignal?: number;
  managedOverview: readonly TaskOverviewGroup[];
  /** workspaceId → inactive reason for groups archived / paused / completed (from groups + listPrefs). */
  inactiveGroupReasons?: ReadonlyMap<string, GroupInactiveReason>;
  onRefreshOverview: () => void;
  onOpenWorkspace: (workspaceId: string) => void;
  onDraftChange: (value: string) => void;
  onUpdateQuoteNote?: (localId: string, note: string) => void;
  onRemoveQuote?: (localId: string) => void;
  onClearQuotes?: () => void;
  onQuoteFocusHandled?: () => void;
  onPromoteQueued?: (item: PendingQueueItem) => void;
  onCancelEditQueued?: (item: PendingQueueItem) => void;
  onOpenDesktop?: () => Promise<void>;
  alternativeActions?: PrivateSlashAlternativeHandlers;
  onSend: (
    attachments?: ChatAttachmentItem[],
    commandMode?: PrivateCommandMode,
    overrideText?: string,
    busyMode?: BusySendMode,
  ) => Promise<boolean> | boolean | void;
  onStatus: (text: string, error?: boolean) => void;
}

export function SecretaryComposer({
  secretaryId,
  identityScopeKey,
  canSend,
  busy = false,
  canSteer = false,
  canInterrupt = false,
  sending,
  runningCommand,
  draft,
  nativeCommands,
  quotes = [],
  focusQuoteId = null,
  pendingQueue = [],
  queueBusyKey = null,
  focusComposerSignal = 0,
  managedOverview,
  inactiveGroupReasons,
  onRefreshOverview,
  onOpenWorkspace,
  onDraftChange,
  onUpdateQuoteNote,
  onRemoveQuote,
  onClearQuotes,
  onQuoteFocusHandled,
  onPromoteQueued,
  onCancelEditQueued,
  onOpenDesktop,
  alternativeActions,
  onSend,
  onStatus,
}: SecretaryComposerProps) {
  useUiLocale();
  const { identities } = useWrittenIdentityContext();
  const { preferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const preferredBusyMode = readBusySendMode(preferences);
  const sendKeyLabel = sendShortcutLabel(sendShortcut);
  const sendHintPair = sendShortcutHintPair(sendShortcut);
  const [refOpen, setRefOpen] = useState(false);
  const [refQuery, setRefQuery] = useState("");
  const [refActiveIndex, setRefActiveIndex] = useState(0);
  const [statusQuery, setStatusQuery] = useState<string | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [composerBoxEl, setComposerBoxEl] = useState<HTMLDivElement | null>(null);
  const attachScope = useMemo(() => ({ scope: "secretary" as const, secretaryId }), [secretaryId]);
  const attachments = useChatAttachments({
    scope: attachScope,
    disabled: !canSend || sending || Boolean(runningCommand),
    onStatus,
  });

  const searchRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const sendPlainWithAttachments = async (
    commandMode?: PrivateCommandMode,
    overrideText?: string,
    busyMode?: BusySendMode,
  ) => {
    if (!canSend || sending) return;
    if (attachments.hasPending) {
      onStatus(t("written.attach.waitUpload", "图片正在处理或上传，请稍候再发送。"));
      return;
    }
    if (attachments.hasErrors) {
      onStatus(t("written.attach.fixFailed", "存在上传失败的图片，请先重试或移除后再发送。"), true);
      return;
    }
    const activeAttachments = attachments.readyAttachments.length > 0 ? attachments.readyAttachments : undefined;
    const detached = activeAttachments ? attachments.detachForSubmit() : null;
    try {
      const ok = await onSend(activeAttachments, commandMode, overrideText, busyMode);
      if (detached) {
        if (ok === false) attachments.restoreSubmitIfEmpty(detached);
        else attachments.commitSubmit(detached);
      }
    } catch (err) {
      if (detached) attachments.restoreSubmitIfEmpty(detached);
      throw err;
    }
  };

  const slash = usePrivateSlash({
    scope: "secretary",
    scopeKey: identityScopeKey ? `${secretaryId}:${identityScopeKey}` : secretaryId,
    draft,
    snapshot: nativeCommands,
    busy: busy || sending || Boolean(runningCommand),
    hasQuotesOrAttachments: quotes.length > 0 || attachments.items.length > 0,
    onDraftChange,
    textareaRef,
    onExecuteLocalStatus: (query) => {
      setStatusQuery(query);
      onRefreshOverview();
      onDraftChange("");
      onStatus(
        query
          ? t("written.sec.status.noticeFiltered", "已速览「{query}」相关所管项目组进展。", { query })
          : t("written.sec.status.noticeAll", "已本地展开所管项目组进展速览。"),
      );
    },
    onExecuteCommand: async (rawText, mode) => {
      if (!canSend || sending) return;
      if (mode === "text") {
        await sendPlainWithAttachments("text", rawText);
        return;
      }
      await onSend(undefined, mode, rawText);
    },
    onOpenDesktop,
    alternativeActions,
    onStatus,
  });

  const [inlineTrigger, setInlineTrigger] = useState<MentionTriggerMatch | null>(null);
  const refOpenedByInlineRef = useRef(false);

  const closeRefPopover = useCallback(() => {
    refOpenedByInlineRef.current = false;
    setInlineTrigger(null);
    setRefOpen(false);
  }, []);

  useEffect(() => {
    closeRefPopover();
    setRefQuery("");
    setStatusQuery(null);
    setComposerExpanded(false);
  }, [secretaryId, closeRefPopover]);

  const prevQuoteCountRef = useRef(quotes.length);
  useEffect(() => {
    if (quotes.length > prevQuoteCountRef.current && !focusQuoteId && canSend) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
    prevQuoteCountRef.current = quotes.length;
  }, [quotes.length, focusQuoteId, canSend]);

  const prevFocusComposerSignalRef = useRef(0);
  useEffect(() => {
    if (focusComposerSignal > 0 && focusComposerSignal !== prevFocusComposerSignalRef.current) {
      prevFocusComposerSignalRef.current = focusComposerSignal;
      window.requestAnimationFrame(() => {
        if (dialogStack.size() > 0) return;
        const el = textareaRef.current;
        if (!el || el.disabled) return;
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    }
  }, [focusComposerSignal]);

  useEffect(() => {
    if (!refOpen) {
      setRefQuery("");
      setInlineTrigger(null);
      refOpenedByInlineRef.current = false;
      setRefActiveIndex(0);
    }
  }, [refOpen]);

  const isInlineRefMode = Boolean(refOpen && inlineTrigger);
  const effectiveRefQuery = isInlineRefMode ? inlineTrigger!.query : refQuery;

  useEffect(() => {
    setRefActiveIndex(0);
  }, [effectiveRefQuery]);

  const mentionData = useMemo(
    () => resolveMentionPickerData(managedOverview, effectiveRefQuery, inactiveGroupReasons, identities),
    [managedOverview, effectiveRefQuery, inactiveGroupReasons, identities],
  );
  const filteredProjects = mentionData.projects;
  const filteredTasks = mentionData.tasks;
  const filteredMembers = mentionData.members;

  const syncInlineRefTrigger = useCallback(
    (value: string, caret: number, allowOpen: boolean) => {
      if (managedOverview.length === 0) {
        setInlineTrigger(null);
        return;
      }
      const match = findActiveMentionTrigger(value, caret, false);
      setInlineTrigger(match);
      if (match && allowOpen) {
        if (!refOpen) onRefreshOverview();
        slash.dismissMenu();
        refOpenedByInlineRef.current = true;
        setRefOpen(true);
      } else if (!match && refOpenedByInlineRef.current) {
        refOpenedByInlineRef.current = false;
        setRefOpen(false);
      }
    },
    [managedOverview.length, onRefreshOverview, refOpen, slash],
  );

  const insertReference = useCallback((refText: string) => {
    const el = textareaRef.current;
    const current = draftRef.current;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const range = inlineTrigger ?? findActiveMentionTrigger(current, start, false) ?? { start, end };
    const res = replaceMentionTrigger(current, range, refText);
    draftRef.current = res.text;
    onDraftChange(res.text);
    closeRefPopover();
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(res.caret, res.caret);
      }
    });
  }, [closeRefPopover, inlineTrigger, onDraftChange]);

  const { refMenuItems, refActionById } = useMemo(() => {
    const items: CommandMenuItem[] = [];
    const actions = new Map<string, () => void>();
    const activeSectionLabel = t("written.sec.mention.activeSection", "所管项目");
    const tasksSectionLabel = t("written.sec.mention.tasksSection", "所管任务");
    const membersSectionLabel = t("written.sec.mention.membersSection", "所管成员");

    for (const { group: g, inactive, reason } of filteredProjects) {
      const id = `sec-p:${g.workspaceId}`;
      items.push({
        id,
        group: activeSectionLabel,
        label: <span className={inactive ? "is-archived" : undefined}>{g.groupName}</span>,
        badge: inactive ? (
          <span className="written-archived-badge">{archivedReasonLabel(reason)}</span>
        ) : (
          <span className="written-mention-option-tag">{t("written.sec.mention.activeTag", "活跃")}</span>
        ),
      });
      actions.set(id, () => insertReference(`「${g.groupName}」`));
    }

    for (const { group, step, inactive, reason } of filteredTasks) {
      const id = `sec-t:${group.workspaceId}:${step.id}`;
      items.push({
        id,
        group: tasksSectionLabel,
        icon: <span className="written-mention-ref-badge">#{step.id}</span>,
        label: step.title,
        subtitle: `${group.groupName} · ${stepStatusLabel(step.status)}`,
        badge: inactive ? (
          <span className="written-archived-badge">{archivedReasonLabel(reason)}</span>
        ) : undefined,
      });
      actions.set(id, () => insertReference(`「${group.groupName}」#${step.id}（${step.title}）`));
    }

    for (const m of filteredMembers) {
      const id = `sec-m:${m.workspaceId}:${m.id}`;
      const cleanName = resolveMentionMemberLabel(
        { id: m.id, name: m.name, identity: m.identity, harness: m.harness },
        identities,
      );
      items.push({
        id,
        group: membersSectionLabel,
        label: cleanName,
        subtitle: m.groupName,
        badge: m.inactive ? (
          <span className="written-archived-badge">{archivedReasonLabel(m.reason)}</span>
        ) : undefined,
      });
      actions.set(id, () => insertReference(`@${cleanName}（${m.groupName}）`));
    }

    return { refMenuItems: items, refActionById: actions };
  }, [filteredProjects, filteredTasks, filteredMembers, identities, insertReference]);

  const safeRefActiveIndex = refMenuItems.length > 0 ? Math.min(refActiveIndex, refMenuItems.length - 1) : 0;

  const handleSelectRef = useCallback(
    (item: CommandMenuItem) => {
      refActionById.get(item.id)?.();
    },
    [refActionById],
  );

  const handleRefKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>): boolean => {
      if (!refOpen || isModifiedCommandKey(event)) return false;
      return handleCommandMenuKeyDown(event, {
        open: refOpen,
        items: refMenuItems,
        activeIndex: safeRefActiveIndex,
        onActiveIndexChange: setRefActiveIndex,
        onSelect: handleSelectRef,
        onClose: closeRefPopover,
      });
    },
    [refOpen, refMenuItems, safeRefActiveIndex, handleSelectRef, closeRefPopover],
  );

  const isSlashDraft = slash.isSlashDraft;
  const busyPlan = useMemo(
    () =>
      resolveBusySendControls({
        busy: Boolean(busy && !isSlashDraft),
        preferredMode: preferredBusyMode,
        canSteer,
        canInterrupt,
      }),
    [busy, isSlashDraft, preferredBusyMode, canSteer, canInterrupt],
  );

  const handleSubmit = async (explicitBusyMode?: BusySendMode) => {
    if (await slash.interceptSubmit()) return;
    const modeToUse = busyPlan.busy ? (explicitBusyMode ?? busyPlan.primaryMode) : undefined;
    await sendPlainWithAttachments(undefined, undefined, modeToUse);
  };

  const busyActionLabel = (mode: BusySendMode): string => {
    if (mode === "steer") return t("written.composer.btnSteerNow", "中途插话");
    if (mode === "interrupt") return t("written.composer.btnInterruptSend", "打断并立即发送");
    return t("written.composer.btnQueueSend", "排队发送");
  };

  const statusData = useMemo(
    () => (statusQuery === null
      ? null
      : resolveStatusOverview(managedOverview, statusQuery, inactiveGroupReasons)),
    [statusQuery, managedOverview, inactiveGroupReasons],
  );
  const statusGroups = statusData?.groups ?? [];

  return (
    <>
      {statusData !== null && (
        <div
          className="written-sec-status-card"
          role="region"
          aria-label={t("written.sec.status.cardAria", "所管项目组进展速览")}
        >
          <div className="written-sec-status-head">
            <span className="written-sec-status-title">
              {statusData.searching
                ? t("written.sec.status.titleFiltered", "所管项目组进展速览 · 筛选「{query}」", { query: statusQuery ?? "" })
                : t("written.sec.status.title", "所管项目组进展速览")}
              {t("written.sec.status.localOnly", "（纯本地查看，未发消息）")}
            </span>
            <Button size="small" variant="quiet" onClick={() => setStatusQuery(null)}>
              {t("written.sec.status.close", "关闭")}
            </Button>
          </div>
          {statusGroups.length === 0 ? (
            <p className="written-sec-status-empty">
              {statusData.emptyReason === "no-bindings"
                ? t("written.sec.status.emptyNoBindings", "该秘书暂未绑定任何项目组。")
                : statusData.emptyReason === "no-active"
                  ? t("written.sec.status.emptyNoActive", "当前无活跃项目，输入关键词可搜索已归档项目。")
                  : t("written.sec.status.emptyNoMatch", "没有匹配的项目组或任务。")}
            </p>
          ) : (
            <div className="written-sec-status-list">
              {statusGroups.map(({ group, inactive, reason }) => {
                const meta = group.status ? GROUP_STATUS_META[group.status] : null;
                return (
                  <div
                    key={group.workspaceId}
                    className={`written-sec-status-group${inactive ? " is-archived" : ""}`}
                    data-group-inactive={inactive ? "true" : "false"}
                  >
                    <div className="written-sec-status-group-head">
                      <span className="written-sec-status-group-name">{group.groupName}</span>
                      {inactive && (
                        <span className="written-archived-badge">
                          {archivedReasonLabel(reason)}
                        </span>
                      )}
                      {meta ? <StatusBadge tone={meta.tone}>{statusMetaLabel(group.status!)}</StatusBadge> : <span className="written-sec-status-none">{t("written.sec.status.noProgress", "无进展记录")}</span>}
                      <Button size="small" variant="quiet" onClick={() => onOpenWorkspace(group.workspaceId)}>{t("written.sec.status.open", "前往")}</Button>
                    </div>
                    {group.steps.length > 0 && (
                      <ul className="written-sec-status-steps">
                        {group.steps.map((step) => (
                          <li key={step.id}>
                            <span className="written-progress-step-id">#{step.id}</span>
                            <span>{step.title}</span>
                            <span className="written-mention-option-meta">
                              {stepStatusLabel(step.status)}
                              {step.owner ? ` · ${ownerDisplayName(group, step.owner, identities)}` : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="written-composer-wrap">
        <RunningCommandBar command={runningCommand} />
        {pendingQueue.length > 0 && onPromoteQueued && onCancelEditQueued && (
          <PendingQueueTray
            items={pendingQueue}
            busyKey={queueBusyKey}
            disabled={!canSend || sending}
            onPromote={onPromoteQueued}
            onCancelEdit={onCancelEditQueued}
          />
        )}
        <div
          ref={setComposerBoxEl}
          className={`written-composer-box${attachments.isDragging ? " is-dragging" : ""}`}
          {...attachments.dragProps}
        >
          {managedOverview.length > 0 && (
            <div className="written-composer-top">
              <span className="written-composer-at" aria-hidden="true">@</span>
              <div className="written-mention-host written-mention-picker">
                <button
                  type="button"
                  className="written-mention-trigger"
                  aria-expanded={refOpen}
                  aria-label="引用所管项目、任务或成员"
                  onClick={() => {
                    const opening = !refOpen;
                    if (opening) {
                      slash.dismissMenu();
                      refOpenedByInlineRef.current = false;
                      setInlineTrigger(null);
                      setRefOpen(true);
                      onRefreshOverview();
                      requestAnimationFrame(() => searchRef.current?.focus());
                    } else {
                      closeRefPopover();
                    }
                  }}
                >
                  <span className="written-mention-placeholder">输入 @ 或点此引用所管项目 / 任务 / 成员；输入 /status 速览进展</span>
                </button>
                <CommandMenuPopover
                  open={refOpen}
                  anchorEl={composerBoxEl}
                  items={refMenuItems}
                  activeIndex={safeRefActiveIndex}
                  onActiveIndexChange={setRefActiveIndex}
                  onSelect={handleSelectRef}
                  onClose={closeRefPopover}
                  ariaLabel="引用所管项目、任务或成员"
                  maxWidth={560}
                  emptyText={
                    mentionData.showAllArchivedHint
                      ? t("written.sec.mention.emptyAllArchived", "当前无活跃项目，输入关键词可搜索已归档项目")
                      : t("written.sec.mention.emptyNoMatch", "无匹配项")
                  }
                  header={
                    isInlineRefMode ? undefined : (
                      <div onMouseDown={(e) => e.stopPropagation()}>
                        <input
                          ref={searchRef}
                          className="sp-input written-mention-search"
                          type="search"
                          value={refQuery}
                          placeholder={t("written.sec.mention.searchPh", "搜索所管项目、任务或成员（含已归档）…")}
                          aria-label={t("written.sec.mention.searchPh", "搜索所管项目、任务或成员（含已归档）…")}
                          onChange={(e) => setRefQuery(e.target.value)}
                          onKeyDown={handleRefKeyDown}
                        />
                      </div>
                    )
                  }
                />
              </div>
            </div>
          )}

          {slash.hasMenu && (
            <SlashCommandMenu
              anchorEl={composerBoxEl}
              sections={slash.sections}
              activeIndex={slash.activeIndex}
              onHover={slash.setActiveIndex}
              onSelect={slash.applyMenuItem}
              onClose={slash.dismissMenu}
            />
          )}

          {quotes.length > 0 && onUpdateQuoteNote && onRemoveQuote && onClearQuotes && (
            <QuoteQueueTray
              items={quotes}
              focusQuoteId={focusQuoteId}
              disabled={!canSend || sending}
              distillContext={{
                sourceKind: "secretary-chat",
                sourceTitle: `秘书 ${secretaryId}`,
                subjectType: "secretary",
                subjectId: secretaryId,
              }}
              onUpdateNote={onUpdateQuoteNote}
              onRemove={onRemoveQuote}
              onClearAll={onClearQuotes}
              onSubmitShortcut={handleSubmit}
              onFocusHandled={onQuoteFocusHandled}
            />
          )}

          <ChatAttachmentTray
            items={attachments.items}
            maxCount={attachments.maxCount}
            disabled={!canSend || sending}
            isDragging={attachments.isDragging}
            fileInputRef={attachments.fileInputRef}
            onFileInputChange={attachments.handleFileInputChange}
            onRetry={attachments.retryItem}
            onRemove={attachments.removeItem}
          />

          <textarea
            ref={textareaRef}
            className={`written-composer-input${composerExpanded ? " is-expanded" : ""}`}
            id="secretary-composer"
            rows={4}
            disabled={!canSend}
            value={draft}
            placeholder={
              quotes.length > 0
                ? hasAnyQuoteNote(quotes)
                  ? t(
                      "written.composer.placeholderQuoteNotes",
                      "整体补充说明（选填，不填将直接发出以上批注；{key} 发送）",
                      { key: sendKeyLabel },
                    )
                  : t(
                      "written.composer.placeholderQuoteReply",
                      "输入回复内容或上方填单条批注…（{key} 发送）",
                      { key: sendKeyLabel },
                    )
                : managedOverview.length > 0
                  ? t(
                      "written.sec.composer.placeholder",
                      "和秘书私聊，输入 @ 引用项目/任务/成员，或输入 / 使用指令与引擎原生能力…（{key} 发送）",
                      { key: sendKeyLabel },
                    )
                  : t(
                      "written.sec.composer.placeholderNoGroups",
                      "和秘书私聊，输入 / 使用指令与引擎原生能力…（{key} 发送）",
                      { key: sendKeyLabel },
                    )
            }
            onChange={(e) => {
              const nextVal = e.target.value;
              draftRef.current = nextVal;
              onDraftChange(nextVal);
              slash.notifyDraftChanged();
              if (nextVal.startsWith("/") && refOpen) closeRefPopover();
              if (!(e.nativeEvent as InputEvent).isComposing) {
                syncInlineRefTrigger(nextVal, e.target.selectionStart ?? nextVal.length, true);
              }
            }}
            onCompositionEnd={(e) => {
              syncInlineRefTrigger(
                e.currentTarget.value,
                e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                true,
              );
            }}
            onSelect={(e) => {
              if (refOpenedByInlineRef.current) {
                syncInlineRefTrigger(
                  e.currentTarget.value,
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                  false,
                );
              }
            }}
            onPaste={attachments.handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (isInlineRefMode && handleRefKeyDown(e)) return;
              if (refOpen && !isInlineRefMode && e.key === "Escape") {
                e.preventDefault();
                closeRefPopover();
                return;
              }
              if (slash.handleKeyDown(e)) return;
              if (isSendShortcutTriggered(e, sendShortcut)) {
                e.preventDefault();
                void handleSubmit();
                return;
              }
            }}
          />

          <PrivateSlashFeedback controller={slash} />

          <div className="written-composer-foot">
            <div className="written-composer-foot-start">
              <AttachImageButton
                count={attachments.items.length}
                maxCount={attachments.maxCount}
                disabled={!attachments.canAddMore}
                onClick={attachments.openPicker}
              />
              <span className="written-composer-hint">
                {isSlashDraft
                  ? t("written.slash.execHint", "{key} 执行斜杠命令", { key: sendKeyLabel })
                  : busyPlan.busy
                    ? busyPlan.primaryMode === "steer"
                      ? t("written.composer.busyHintSteer", "秘书回复中 · {key} 默认中途插话", { key: sendKeyLabel })
                      : busyPlan.primaryMode === "interrupt"
                        ? t("written.composer.busyHintInterrupt", "秘书回复中 · {key} 默认打断并立即发送", { key: sendKeyLabel })
                        : t("written.composer.busyHintQueue", "秘书回复中 · {key} 默认排队等本轮结束", { key: sendKeyLabel })
                    : t("written.sec.composer.hint", "{shortcut} · 待命时发消息自动唤醒", {
                        shortcut: sendHintPair,
                      })}
              </span>
            </div>
            <div className="written-composer-foot-end">
              <ComposerExpandButton
                expanded={composerExpanded}
                controlsId="secretary-composer"
                onToggle={() => setComposerExpanded((prev) => !prev)}
              />
              {(() => {
                const hasSendableContent = Boolean(
                  draft.trim() ||
                    hasAnyQuoteNote(quotes) ||
                    attachments.readyAttachments.length > 0,
                );
                const sendDisabled =
                  !canSend ||
                  sending ||
                  Boolean(runningCommand) ||
                  !hasSendableContent ||
                  attachments.hasPending ||
                  attachments.hasErrors;
                return (
                  <>
                    {busyPlan.busy &&
                      busyPlan.secondaryModes.map((mode) => (
                        <Button
                          key={mode}
                          size="small"
                          variant="quiet"
                          className="written-busy-alt-btn"
                          data-busy-send-action={mode}
                          disabled={sendDisabled}
                          onClick={() => void handleSubmit(mode)}
                        >
                          <span>{busyActionLabel(mode)}</span>
                        </Button>
                      ))}
                    <Button
                      size="small"
                      variant="primary"
                      id="btn-sec-send"
                      data-busy-send-primary={busyPlan.busy ? busyPlan.primaryMode : "send"}
                      disabled={sendDisabled}
                      busy={sending}
                      onClick={() => void handleSubmit()}
                    >
                      <Icon name="send" />
                      <span>
                        {isSlashDraft
                          ? t("written.slash.execBtn", "执行")
                          : busyPlan.busy
                            ? busyActionLabel(busyPlan.primaryMode)
                            : t("written.composer.btnSend", "发送")}
                      </span>
                    </Button>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
