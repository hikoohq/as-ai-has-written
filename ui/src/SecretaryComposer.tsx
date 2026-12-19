import { useEffect, useMemo, useRef, useState } from "react";
import { Button, StatusBadge, dialogStack, useUiLocale, useUiPreferences, type StatusTone } from "@hikoo-core/ai-weaver-ui/react";
import { hasAnyQuoteNote, type DraftQuoteItem } from "./quote-helpers.js";
import { QuoteQueueTray } from "./QuoteQueueTray.js";
import { ComposerExpandButton } from "./ComposerExpandButton.js";
import { AttachImageButton, ChatAttachmentTray } from "./ChatAttachmentTray.js";
import { useChatAttachments } from "./useChatAttachments.js";
import { t } from "./i18n.js";
import { SlashCommandMenu } from "./SlashCommandMenu.js";
import {
  PrivateSlashFeedback,
  usePrivateSlash,
  type PrivateSlashAlternativeHandlers,
} from "./usePrivateSlash.js";
import {
  Icon,
  isSendShortcutTriggered,
  sendShortcutHintPair,
  sendShortcutLabel,
  type ChatAttachmentItem,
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

function ownerDisplayName(group: TaskOverviewGroup, owner?: string): string {
  if (!owner) return "";
  return group.members?.find((m) => m.id === owner)?.name ?? owner;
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
  sending: boolean;
  draft: string;
  nativeCommands?: PrivateNativeCommandsSnapshot;
  quotes?: readonly DraftQuoteItem[];
  focusQuoteId?: string | null;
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
  onOpenDesktop?: () => Promise<void>;
  alternativeActions?: PrivateSlashAlternativeHandlers;
  onSend: (
    attachments?: ChatAttachmentItem[],
    commandMode?: PrivateCommandMode,
    overrideText?: string,
  ) => Promise<boolean> | boolean | void;
  onStatus: (text: string, error?: boolean) => void;
}

export function SecretaryComposer({
  secretaryId,
  identityScopeKey,
  canSend,
  busy = false,
  sending,
  draft,
  nativeCommands,
  quotes = [],
  focusQuoteId = null,
  managedOverview,
  inactiveGroupReasons,
  onRefreshOverview,
  onOpenWorkspace,
  onDraftChange,
  onUpdateQuoteNote,
  onRemoveQuote,
  onClearQuotes,
  onQuoteFocusHandled,
  onOpenDesktop,
  alternativeActions,
  onSend,
  onStatus,
}: SecretaryComposerProps) {
  useUiLocale();
  const { preferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const sendKeyLabel = sendShortcutLabel(sendShortcut);
  const sendHintPair = sendShortcutHintPair(sendShortcut);
  const [refOpen, setRefOpen] = useState(false);
  const [refQuery, setRefQuery] = useState("");
  const [statusQuery, setStatusQuery] = useState<string | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const attachScope = useMemo(() => ({ scope: "secretary" as const, secretaryId }), [secretaryId]);
  const attachments = useChatAttachments({
    scope: attachScope,
    disabled: !canSend || sending,
    onStatus,
  });

  const pickerRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const sendPlainWithAttachments = async (commandMode?: PrivateCommandMode, overrideText?: string) => {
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
      const ok = await onSend(activeAttachments, commandMode, overrideText);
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
    busy: busy || sending,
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

  useEffect(() => {
    setRefOpen(false);
    setRefQuery("");
    setStatusQuery(null);
    setComposerExpanded(false);
  }, [secretaryId]);

  const prevQuoteCountRef = useRef(quotes.length);
  useEffect(() => {
    if (quotes.length > prevQuoteCountRef.current && !focusQuoteId && canSend) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
    prevQuoteCountRef.current = quotes.length;
  }, [quotes.length, focusQuoteId, canSend]);

  useEffect(() => {
    if (!refOpen) {
      setRefQuery("");
      return;
    }
    const unregOverlay = dialogStack.registerOverlay();
    const onPointer = (event: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) setRefOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRefOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      unregOverlay();
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [refOpen]);

  const mentionData = useMemo(
    () => resolveMentionPickerData(managedOverview, refQuery, inactiveGroupReasons),
    [managedOverview, refQuery, inactiveGroupReasons],
  );
  const filteredProjects = mentionData.projects;
  const filteredTasks = mentionData.tasks;
  const filteredMembers = mentionData.members;

  const insertReference = (refText: string) => {
    const el = textareaRef.current;
    const current = draftRef.current;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const replaceTriggerAt = start > 0 && current[start - 1] === "@" && (start === 1 || /\s/.test(current[start - 2] ?? ""));
    const head = replaceTriggerAt ? current.slice(0, start - 1) : current.slice(0, start);
    const tail = current.slice(end);
    const spacerBefore = head.length > 0 && !/\s$/.test(head) ? " " : "";
    const spacerAfter = tail.length > 0 && !/^\s/.test(tail) ? " " : " ";
    const inserted = `${spacerBefore}${refText}${spacerAfter}`;
    const next = `${head}${inserted}${tail}`;
    const caret = head.length + inserted.length;
    onDraftChange(next);
    setRefOpen(false);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(caret, caret);
      }
    });
  };

  const handleSubmit = async () => {
    if (await slash.interceptSubmit()) return;
    await sendPlainWithAttachments();
  };

  const statusData = useMemo(
    () => (statusQuery === null
      ? null
      : resolveStatusOverview(managedOverview, statusQuery, inactiveGroupReasons)),
    [statusQuery, managedOverview, inactiveGroupReasons],
  );
  const statusGroups = statusData?.groups ?? [];

  const isSlashDraft = slash.isSlashDraft;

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
                              {step.owner ? ` · ${ownerDisplayName(group, step.owner)}` : ""}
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
        <div
          className={`written-composer-box${attachments.isDragging ? " is-dragging" : ""}`}
          {...attachments.dragProps}
        >
          {managedOverview.length > 0 && (
            <div className="written-composer-top">
              <span className="written-composer-at" aria-hidden="true">@</span>
              <div className="written-mention-host written-mention-picker" ref={pickerRef}>
                <button
                  type="button"
                  className="written-mention-trigger"
                  aria-expanded={refOpen}
                  aria-label="引用所管项目、任务或成员"
                  onClick={() => {
                    const opening = !refOpen;
                    setRefOpen(opening);
                    if (opening) {
                      onRefreshOverview();
                      requestAnimationFrame(() => searchRef.current?.focus());
                    }
                  }}
                >
                  <span className="written-mention-placeholder">输入 @ 或点此引用所管项目 / 任务 / 成员；输入 /status 速览进展</span>
                </button>
                {refOpen && (
                  <div className="written-mention-popover" role="dialog" aria-label="引用所管项目、任务或成员">
                    <input
                      ref={searchRef}
                      className="sp-input written-mention-search"
                      type="search"
                      value={refQuery}
                      placeholder={t("written.sec.mention.searchPh", "搜索所管项目、任务或成员（含已归档）…")}
                      aria-label={t("written.sec.mention.searchPh", "搜索所管项目、任务或成员（含已归档）…")}
                      onChange={(e) => setRefQuery(e.target.value)}
                    />
                    <div className="written-mention-list">
                      {filteredProjects.length > 0 && (
                        <>
                          <div className="written-mention-section">{t("written.sec.mention.activeSection", "所管项目")}</div>
                          {filteredProjects.map(({ group: g, inactive, reason }) => (
                            <button
                              key={`sec-p:${g.workspaceId}`}
                              type="button"
                              className={`written-mention-option${inactive ? " is-archived" : ""}`}
                              data-mention-archived={inactive ? "true" : "false"}
                              onClick={() => insertReference(`「${g.groupName}」`)}
                            >
                              <span className="written-mention-ref-title">{g.groupName}</span>
                              {inactive ? (
                                <span className="written-archived-badge">{archivedReasonLabel(reason)}</span>
                              ) : (
                                <span className="written-mention-option-tag">{t("written.sec.mention.activeTag", "活跃")}</span>
                              )}
                            </button>
                          ))}
                        </>
                      )}

                      {filteredTasks.length > 0 && (
                        <>
                          <div className="written-mention-section">{t("written.sec.mention.tasksSection", "所管任务")}</div>
                          {filteredTasks.map(({ group, step, inactive, reason }) => (
                            <button
                              key={`sec-t:${group.workspaceId}:${step.id}`}
                              type="button"
                              className={`written-mention-option${inactive ? " is-archived" : ""}`}
                              data-mention-archived={inactive ? "true" : "false"}
                              onClick={() => insertReference(`「${group.groupName}」#${step.id}（${step.title}）`)}
                            >
                              <span className="written-mention-ref-badge">#{step.id}</span>
                              <span className="written-mention-ref-title">{step.title}</span>
                              <span className="written-mention-option-meta">
                                {group.groupName} · {stepStatusLabel(step.status)}
                              </span>
                              {inactive && (
                                <span className="written-archived-badge">{archivedReasonLabel(reason)}</span>
                              )}
                            </button>
                          ))}
                        </>
                      )}

                      {filteredMembers.length > 0 && (
                        <>
                          <div className="written-mention-section">{t("written.sec.mention.membersSection", "所管成员")}</div>
                          {filteredMembers.map((m) => (
                            <button
                              key={`sec-m:${m.workspaceId}:${m.id}`}
                              type="button"
                              className={`written-mention-option${m.inactive ? " is-archived" : ""}`}
                              data-mention-archived={m.inactive ? "true" : "false"}
                              onClick={() => insertReference(`@${m.name}（${m.groupName}）`)}
                            >
                              <span className="written-mention-ref-title">{m.name}</span>
                              <span className="written-mention-option-meta">{m.groupName}</span>
                              {m.inactive && (
                                <span className="written-archived-badge">{archivedReasonLabel(m.reason)}</span>
                              )}
                            </button>
                          ))}
                        </>
                      )}

                      {!mentionData.hasResults && (
                        <div className="written-mention-empty" role="status">
                          {mentionData.showAllArchivedHint
                            ? t("written.sec.mention.emptyAllArchived", "当前无活跃项目，输入关键词可搜索已归档项目")
                            : t("written.sec.mention.emptyNoMatch", "无匹配项")}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {slash.hasMenu && (
            <SlashCommandMenu
              sections={slash.sections}
              activeIndex={slash.activeIndex}
              onHover={slash.setActiveIndex}
              onSelect={slash.applyMenuItem}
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
                : t(
                    "written.sec.composer.placeholder",
                    "和秘书私聊，输入 @ 引用项目/任务/成员，或输入 / 使用指令与引擎原生能力…（{key} 发送）",
                    { key: sendKeyLabel },
                  )
            }
            onChange={(e) => {
              onDraftChange(e.target.value);
              slash.notifyDraftChanged();
            }}
            onPaste={attachments.handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (slash.handleKeyDown(e)) return;
              if (isSendShortcutTriggered(e, sendShortcut)) {
                e.preventDefault();
                void handleSubmit();
                return;
              }
              if (managedOverview.length > 0 && e.key === "@" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const pos = e.currentTarget.selectionStart ?? 0;
                if (pos === 0 || /\s/.test(e.currentTarget.value[pos - 1] ?? "")) {
                  onRefreshOverview();
                  setRefOpen(true);
                }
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
              <Button
                size="small"
                variant="primary"
                id="btn-sec-send"
                disabled={!canSend || sending}
                busy={sending}
                onClick={() => void handleSubmit()}
              >
                <Icon name="send" />
                <span>
                  {isSlashDraft
                    ? t("written.slash.execBtn", "执行")
                    : t("written.composer.btnSend", "发送")}
                </span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
