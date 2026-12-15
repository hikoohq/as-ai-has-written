import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Button, useUiBridge, useUiEvent, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type {
  AskUserAnswerEntry,
  AskUserPendingItem,
  AskUserQuestion,
  AskUserScope,
  WrittenChangedPayload,
} from "./types.js";
import { formatWrittenError } from "./written-errors.js";

export const ASK_USER_OTHER_MAX_CHARS = 2000;
export const ASK_USER_CHANGED_EVENT = "hikoo.as-ai-has-written.askUser.changed";
const LIST_RETRY_DELAY_MS = 2000;

interface AskUserListResult {
  items: AskUserPendingItem[];
}

interface AskUserChangedEvent {
  scope: AskUserScope;
  items?: AskUserPendingItem[];
}

export interface AskUserQuestionDraft {
  selected: string[];
  otherEnabled: boolean;
  otherText: string;
}

export type AskUserDraftMap = ReadonlyMap<string, AskUserQuestionDraft>;

export interface AskUserReceiptRow {
  questionId: string;
  question: string;
  selected: string[];
  otherText?: string;
}

export interface AskUserReceiptData {
  requestId: string;
  rows: AskUserReceiptRow[];
}

export type AskUserBuildResult =
  | { ok: true; answers: AskUserAnswerEntry[] }
  | { ok: false; missingIds: string[]; tooLongIds: string[] };

// Module-level draft cache keyed by `${scope}\0${requestId}` so switching conversations
// preserves in-progress answers while settled requests are pruned automatically.
const cachedDraftsByKey = new Map<string, AskUserDraftMap>();

function draftCacheKey(scope: AskUserScope, requestId: string): string {
  return `${scope}\0${requestId}`;
}

export function getCachedAskUserDrafts(
  scope: AskUserScope,
  requestId: string,
): AskUserDraftMap | undefined {
  return cachedDraftsByKey.get(draftCacheKey(scope, requestId));
}

export function setCachedAskUserDrafts(
  scope: AskUserScope,
  requestId: string,
  drafts: AskUserDraftMap,
): void {
  cachedDraftsByKey.set(draftCacheKey(scope, requestId), drafts);
}

export function deleteCachedAskUserDrafts(scope: AskUserScope, requestId: string): void {
  cachedDraftsByKey.delete(draftCacheKey(scope, requestId));
}

export function pruneCachedAskUserDraftsForScope(
  scope: AskUserScope,
  items: readonly AskUserPendingItem[],
): void {
  const prefix = `${scope}\0`;
  const validIds = new Set(items.map((item) => item.id));
  for (const key of cachedDraftsByKey.keys()) {
    if (!key.startsWith(prefix)) continue;
    const requestId = key.slice(prefix.length);
    if (!validIds.has(requestId)) cachedDraftsByKey.delete(key);
  }
}

export function clearAllCachedAskUserDrafts(): void {
  cachedDraftsByKey.clear();
}

export function createEmptyQuestionDraft(): AskUserQuestionDraft {
  return { selected: [], otherEnabled: false, otherText: "" };
}

export function createEmptyDraftMap(questions: readonly AskUserQuestion[]): AskUserDraftMap {
  const map = new Map<string, AskUserQuestionDraft>();
  for (const q of questions) {
    map.set(q.id, createEmptyQuestionDraft());
  }
  return map;
}

function readDraft(drafts: AskUserDraftMap, questionId: string): AskUserQuestionDraft {
  return drafts.get(questionId) ?? createEmptyQuestionDraft();
}

export function setDraftForQuestion(
  drafts: AskUserDraftMap,
  questionId: string,
  next: AskUserQuestionDraft,
): AskUserDraftMap {
  const copy = new Map(drafts);
  copy.set(questionId, next);
  return copy;
}

export function toggleQuestionOption(
  question: AskUserQuestion,
  draft: AskUserQuestionDraft,
  label: string,
): AskUserQuestionDraft {
  const valid = question.options.some((opt) => opt.label === label);
  if (!valid) return draft;
  if (!question.multiSelect) {
    // Single-select: preset option and "Other" are mutually exclusive.
    return {
      ...draft,
      selected: [label],
      otherEnabled: false,
    };
  }
  const exists = draft.selected.includes(label);
  const nextSelected = exists
    ? draft.selected.filter((item) => item !== label)
    : [...draft.selected, label];
  return {
    ...draft,
    selected: nextSelected,
  };
}

export function toggleQuestionOther(
  question: AskUserQuestion,
  draft: AskUserQuestionDraft,
): AskUserQuestionDraft {
  if (!question.allowOther) return draft;
  if (!question.multiSelect) {
    return {
      ...draft,
      selected: [],
      otherEnabled: true,
    };
  }
  return {
    ...draft,
    otherEnabled: !draft.otherEnabled,
  };
}

export function updateQuestionOtherText(
  question: AskUserQuestion,
  draft: AskUserQuestionDraft,
  value: string,
): AskUserQuestionDraft {
  if (!question.allowOther) return draft;
  return {
    ...draft,
    selected: question.multiSelect ? draft.selected : [],
    otherEnabled: true,
    otherText: value,
  };
}

export function isQuestionOtherTooLong(
  question: AskUserQuestion,
  draft: AskUserQuestionDraft | undefined,
): boolean {
  if (!question.allowOther || !draft?.otherEnabled) return false;
  return draft.otherText.trim().length > ASK_USER_OTHER_MAX_CHARS;
}

export function isQuestionAnswered(
  question: AskUserQuestion,
  draft: AskUserQuestionDraft | undefined,
): boolean {
  if (!draft) return false;
  const optionLabels = new Set(question.options.map((opt) => opt.label));
  const validSelected = draft.selected.filter((label) => optionLabels.has(label));
  const trimmedOther = question.allowOther && draft.otherEnabled ? draft.otherText.trim() : "";
  if (trimmedOther.length > ASK_USER_OTHER_MAX_CHARS) return false;

  if (!question.multiSelect) {
    if (question.allowOther && draft.otherEnabled) {
      return validSelected.length === 0 && trimmedOther.length > 0;
    }
    return validSelected.length === 1;
  }

  return validSelected.length > 0 || trimmedOther.length > 0;
}

export function countAnsweredQuestions(
  questions: readonly AskUserQuestion[],
  drafts: AskUserDraftMap,
): number {
  let count = 0;
  for (const q of questions) {
    if (isQuestionAnswered(q, drafts.get(q.id))) count += 1;
  }
  return count;
}

export function buildAskUserAnswers(
  questions: readonly AskUserQuestion[],
  drafts: AskUserDraftMap,
): AskUserBuildResult {
  const missingIds: string[] = [];
  const tooLongIds: string[] = [];
  const answers: AskUserAnswerEntry[] = [];

  for (const q of questions) {
    const draft = readDraft(drafts, q.id);
    const trimmedOther = q.allowOther && draft.otherEnabled ? draft.otherText.trim() : "";
    if (trimmedOther.length > ASK_USER_OTHER_MAX_CHARS) {
      tooLongIds.push(q.id);
      continue;
    }

    const selectedSet = new Set(draft.selected);
    const orderedSelected = q.options
      .map((opt) => opt.label)
      .filter((label) => selectedSet.has(label));

    if (!q.multiSelect) {
      if (q.allowOther && draft.otherEnabled) {
        if (!trimmedOther) {
          missingIds.push(q.id);
          continue;
        }
        answers.push({
          questionId: q.id,
          selected: [],
          otherText: trimmedOther,
        });
        continue;
      }
      if (orderedSelected.length !== 1) {
        missingIds.push(q.id);
        continue;
      }
      answers.push({
        questionId: q.id,
        selected: [orderedSelected[0]],
      });
      continue;
    }

    if (orderedSelected.length === 0 && !trimmedOther) {
      missingIds.push(q.id);
      continue;
    }
    answers.push({
      questionId: q.id,
      selected: orderedSelected,
      ...(trimmedOther ? { otherText: trimmedOther } : {}),
    });
  }

  if (tooLongIds.length > 0 || missingIds.length > 0) {
    return { ok: false, missingIds, tooLongIds };
  }
  return { ok: true, answers };
}

export function buildAskUserReceipt(
  item: AskUserPendingItem,
  answers: readonly AskUserAnswerEntry[],
): AskUserReceiptData {
  const answerById = new Map(answers.map((entry) => [entry.questionId, entry]));
  return {
    requestId: item.id,
    rows: item.questions.map((q) => {
      const ans = answerById.get(q.id);
      return {
        questionId: q.id,
        question: q.question,
        selected: ans?.selected ?? [],
        ...(ans?.otherText ? { otherText: ans.otherText } : {}),
      };
    }),
  };
}

export function isAskUserNotFoundError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth <= 1 && cur && typeof cur === "object"; depth += 1) {
    const rec = cur as {
      code?: unknown;
      details?: { code?: unknown };
      cause?: unknown;
    };
    if (rec.code === "NOT_FOUND" || rec.code === -32005 || rec.details?.code === "NOT_FOUND") {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}

export function matchesAskUserScopeChange(
  scope: AskUserScope,
  payload: WrittenChangedPayload | undefined,
): boolean {
  if (!payload) return false;
  if (scope.startsWith("relay:")) {
    if (!payload.relayChanged) return false;
    const parts = scope.split(":");
    const wsId = parts[1];
    const thId = parts[2];
    if (payload.workspaceId && payload.workspaceId !== wsId) return false;
    if (payload.threadId && payload.threadId !== thId) return false;
    return true;
  }
  if (scope.startsWith("secretary:")) {
    if (!payload.secretaryChanged) return false;
    const secId = scope.slice("secretary:".length);
    if (payload.secretaryId && payload.secretaryId !== secId) return false;
    return true;
  }
  return false;
}

export function reconcileReceiptOnPendingChange(
  currentReceipt: AskUserReceiptData | null,
  nextItems: readonly AskUserPendingItem[],
): AskUserReceiptData | null {
  // New pending prompt takes precedence; an empty list event right after submit must preserve the receipt.
  if (nextItems.length > 0) return null;
  return currentReceipt;
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 8.5L6.5 11.5L12.5 5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 4L12 12M12 4L4 12" />
    </svg>
  );
}

function OptionIndicator({ multiSelect }: { multiSelect: boolean }) {
  return (
    <span
      className={`ask-user-indicator ${multiSelect ? "is-checkbox" : "is-radio"}`}
      aria-hidden="true"
    >
      {multiSelect ? <CheckIcon /> : <span className="ask-user-indicator-dot" />}
    </span>
  );
}

export interface AskUserCardProps {
  item: AskUserPendingItem;
  drafts: AskUserDraftMap;
  queueTotal?: number;
  busyAction?: "submit" | "cancel" | null;
  errorText?: string | null;
  onDraftChange: (questionId: string, next: AskUserQuestionDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function AskUserCard({
  item,
  drafts,
  queueTotal = 1,
  busyAction = null,
  errorText = null,
  onDraftChange,
  onSubmit,
  onCancel,
}: AskUserCardProps) {
  useUiLocale();
  const baseId = useId();
  const otherRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

  const totalQuestions = item.questions.length;
  const answeredCount = useMemo(
    () => countAnsweredQuestions(item.questions, drafts),
    [item.questions, drafts],
  );
  const buildPreview = useMemo(
    () => buildAskUserAnswers(item.questions, drafts),
    [item.questions, drafts],
  );
  const busy = busyAction !== null;
  const canSubmit = !busy && buildPreview.ok;
  const remainingCount = Math.max(0, totalQuestions - answeredCount);

  const focusOtherInput = useCallback((questionId: string) => {
    if (typeof window === "undefined") return;
    window.requestAnimationFrame(() => {
      const node = otherRefs.current.get(questionId);
      if (!node) return;
      node.focus();
      const box = node.closest(".ask-user-other-box") ?? node;
      box.scrollIntoView({ block: "nearest" });
    });
  }, []);

  const handleRadioKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>, question: AskUserQuestion) => {
      if (question.multiSelect || busy) return;
      if (
        e.key !== "ArrowDown" &&
        e.key !== "ArrowRight" &&
        e.key !== "ArrowUp" &&
        e.key !== "ArrowLeft"
      ) {
        return;
      }
      const buttons = Array.from(
        e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)'),
      );
      if (buttons.length === 0) return;
      const activeIdx = buttons.findIndex((btn) => btn === document.activeElement);
      if (activeIdx < 0) return;
      e.preventDefault();
      const delta = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
      const nextBtn = buttons[(activeIdx + delta + buttons.length) % buttons.length];
      nextBtn?.focus();
    },
    [busy],
  );

  return (
    <div
      className="ask-user-card"
      data-ask-user-card={item.id}
      data-busy={busy ? "true" : "false"}
    >
      <div className="ask-user-head">
        <div className="ask-user-head-main">
          <span className="ask-user-head-dot" aria-hidden="true" />
          <span className="ask-user-eyebrow">
            {t("written.askUser.eyebrow", "需要你的确认")}
          </span>
        </div>
        <div className="ask-user-head-meta">
          {queueTotal > 1 && (
            <span className="ask-user-pill is-queue" data-ask-user-queue="">
              {t("written.askUser.queueBadge", "待回复 {current}/{total}", {
                current: 1,
                total: queueTotal,
              })}
            </span>
          )}
          {totalQuestions > 1 && (
            <span
              className={`ask-user-pill${answeredCount === totalQuestions ? " is-done" : ""}`}
              data-ask-user-progress=""
            >
              {t("written.askUser.progress", "已答 {answered}/{total}", {
                answered: answeredCount,
                total: totalQuestions,
              })}
            </span>
          )}
        </div>
      </div>

      <div className="ask-user-body">
        {item.questions.map((question, qIndex) => {
          const draft = readDraft(drafts, question.id);
          const answered = isQuestionAnswered(question, draft);
          const tooLong = isQuestionOtherTooLong(question, draft);
          const legendId = `${baseId}-q-${qIndex}`;
          const roleName = question.multiSelect ? "checkbox" : "radio";
          const otherCharCount = draft.otherText.trim().length;
          const showOtherMissingHint =
            question.allowOther &&
            draft.otherEnabled &&
            !tooLong &&
            otherCharCount === 0 &&
            (!question.multiSelect || draft.selected.length === 0);

          return (
            <div
              key={question.id}
              className="ask-user-question"
              data-question-id={question.id}
            >
              <div className="ask-user-question-head">
                <div className="ask-user-question-title-wrap">
                  {totalQuestions > 1 && (
                    <span
                      className={`ask-user-q-badge${answered ? " is-answered" : ""}`}
                      aria-label={t("written.askUser.questionIndex", "问题 {index}", {
                        index: qIndex + 1,
                      })}
                    >
                      {answered ? <CheckIcon /> : qIndex + 1}
                    </span>
                  )}
                  <p id={legendId} className="ask-user-question-text">
                    {question.question}
                  </p>
                </div>
                <span className="ask-user-mode-tag">
                  {question.multiSelect
                    ? t("written.askUser.modeMulti", "多选")
                    : t("written.askUser.modeSingle", "单选")}
                </span>
              </div>

              <div
                className="ask-user-options"
                role={question.multiSelect ? "group" : "radiogroup"}
                aria-labelledby={legendId}
                onKeyDown={(e) => handleRadioKeyDown(e, question)}
              >
                {question.options.map((opt, optIdx) => {
                  const selected = draft.selected.includes(opt.label);
                  return (
                    <button
                      key={`${question.id}-opt-${optIdx}`}
                      type="button"
                      role={roleName}
                      aria-checked={selected}
                      disabled={busy}
                      className={`ask-user-option${selected ? " is-selected" : ""}`}
                      onClick={() =>
                        onDraftChange(
                          question.id,
                          toggleQuestionOption(question, draft, opt.label),
                        )
                      }
                    >
                      <OptionIndicator multiSelect={question.multiSelect} />
                      <span className="ask-user-option-text">
                        <span className="ask-user-option-label">{opt.label}</span>
                        {opt.description && (
                          <span className="ask-user-option-desc">{opt.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}

                {question.allowOther && (
                  <>
                    <button
                      type="button"
                      role={roleName}
                      aria-checked={draft.otherEnabled}
                      disabled={busy}
                      className={`ask-user-option${draft.otherEnabled ? " is-selected" : ""}`}
                      data-ask-user-other-toggle={question.id}
                      onClick={() => {
                        const next = toggleQuestionOther(question, draft);
                        onDraftChange(question.id, next);
                        if (next.otherEnabled) focusOtherInput(question.id);
                      }}
                    >
                      <OptionIndicator multiSelect={question.multiSelect} />
                      <span className="ask-user-option-text">
                        <span className="ask-user-option-label">
                          {t("written.askUser.otherLabel", "其他")}
                        </span>
                      </span>
                    </button>

                    {draft.otherEnabled && (
                      <div className="ask-user-other-box">
                        <textarea
                          ref={(node) => {
                            if (node) otherRefs.current.set(question.id, node);
                            else otherRefs.current.delete(question.id);
                          }}
                          className="ask-user-other-input"
                          rows={2}
                          disabled={busy}
                          aria-invalid={tooLong ? "true" : undefined}
                          aria-label={t("written.askUser.otherLabel", "其他")}
                          placeholder={t(
                            "written.askUser.otherPlaceholder",
                            "输入自定义补充说明…",
                          )}
                          value={draft.otherText}
                          onChange={(e) =>
                            onDraftChange(
                              question.id,
                              updateQuestionOtherText(question, draft, e.target.value),
                            )
                          }
                          onKeyDown={(e) => {
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
                              e.preventDefault();
                              onSubmit();
                            }
                          }}
                        />
                        <div className={`ask-user-other-foot${tooLong ? " is-error" : ""}`}>
                          <span>
                            {tooLong
                              ? t(
                                  "written.askUser.otherTooLong",
                                  "自定义补充内容不能超过 {max} 字。",
                                  { max: ASK_USER_OTHER_MAX_CHARS },
                                )
                              : showOtherMissingHint
                                ? t(
                                    "written.askUser.otherRequired",
                                    "请填写「其他」补充内容，或改选预设选项。",
                                  )
                                : t(
                                    "written.askUser.otherHint",
                                    "支持直接输入补充意见（最多 {max} 字）",
                                    { max: ASK_USER_OTHER_MAX_CHARS },
                                  )}
                          </span>
                          <span className="ask-user-other-count">
                            {otherCharCount}/{ASK_USER_OTHER_MAX_CHARS}
                          </span>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {errorText && (
        <div className="ask-user-error-bar" role="alert">
          {errorText}
        </div>
      )}

      <div className="ask-user-foot">
        <span className="ask-user-foot-hint">
          {!buildPreview.ok && buildPreview.tooLongIds.length > 0
            ? t("written.askUser.otherTooLong", "自定义补充内容不能超过 {max} 字。", {
                max: ASK_USER_OTHER_MAX_CHARS,
              })
            : remainingCount > 0
              ? totalQuestions > 1
                ? t("written.askUser.remainingHint", "还有 {count} 题未作答", {
                    count: remainingCount,
                  })
                : t("written.askUser.selectHint", "请选择选项后提交")
              : null}
        </span>
        <div className="ask-user-foot-actions">
          <Button
            size="small"
            variant="quiet"
            disabled={busy}
            busy={busyAction === "cancel"}
            onClick={onCancel}
            data-ask-user-cancel=""
          >
            {busyAction === "cancel"
              ? t("written.askUser.cancelling", "取消中…")
              : t("written.askUser.cancelAction", "取消 · 改用文字回复")}
          </Button>
          <Button
            size="small"
            variant="primary"
            disabled={!canSubmit}
            busy={busyAction === "submit"}
            onClick={onSubmit}
            data-ask-user-submit=""
          >
            {busyAction === "submit"
              ? t("written.askUser.submitting", "提交中…")
              : t("written.askUser.submitAction", "提交回答")}
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface AskUserReceiptCardProps {
  receipt: AskUserReceiptData;
  onDismiss: () => void;
}

export function AskUserReceiptCard({ receipt, onDismiss }: AskUserReceiptCardProps) {
  useUiLocale();
  return (
    <div className="ask-user-receipt" role="status" data-ask-user-receipt={receipt.requestId}>
      <div className="ask-user-receipt-head">
        <span className="ask-user-receipt-title">
          <span className="ask-user-receipt-check" aria-hidden="true">
            <CheckIcon />
          </span>
          <span>{t("written.askUser.receiptTitle", "已回复提问")}</span>
        </span>
        <button
          type="button"
          className="ask-user-receipt-close"
          aria-label={t("written.askUser.receiptDismiss", "收起回执")}
          onClick={onDismiss}
          data-ask-user-receipt-close=""
        >
          <CloseIcon />
        </button>
      </div>
      <ul className="ask-user-receipt-list">
        {receipt.rows.map((row) => (
          <li key={row.questionId} className="ask-user-receipt-row">
            <span className="ask-user-receipt-q" title={row.question}>
              {row.question}
            </span>
            <div className="ask-user-receipt-answers">
              {row.selected.map((label, idx) => (
                <span key={`${row.questionId}-sel-${idx}`} className="ask-user-receipt-chip">
                  {label}
                </span>
              ))}
              {row.otherText && (
                <span className="ask-user-receipt-chip is-other">
                  {t("written.askUser.receiptOtherPrefix", "其他：")}
                  {row.otherText}
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface AskUserTrayProps {
  scope: AskUserScope;
  onStatus?: (text: string, error?: boolean) => void;
}

export function AskUserTray({ scope, onStatus }: AskUserTrayProps) {
  const bridge = useUiBridge();
  useUiLocale();

  const [items, setItems] = useState<AskUserPendingItem[]>([]);
  const [, setDraftVersion] = useState(0);
  const [receipt, setReceipt] = useState<AskUserReceiptData | null>(null);
  const [busyAction, setBusyAction] = useState<"submit" | "cancel" | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const scopeEpochRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const listSeqRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const applyPendingList = useCallback((targetScope: AskUserScope, nextItems: AskUserPendingItem[]) => {
    itemsRef.current = nextItems;
    pruneCachedAskUserDraftsForScope(targetScope, nextItems);
    setItems(nextItems);
    setDraftVersion((v) => v + 1);
    setReceipt((prev) => reconcileReceiptOnPendingChange(prev, nextItems));
    if (nextItems.length === 0) setErrorText(null);
  }, []);

  const fetchPending = useCallback(
    async (allowRetry = false) => {
      if (!bridge || !scopeRef.current) return;
      clearRetryTimer();
      const reqScope = scopeRef.current;
      const reqEpoch = scopeEpochRef.current;
      const seq = ++listSeqRef.current;
      try {
        const res = await bridge.invoke<AskUserListResult>("askUser.list", { scope: reqScope });
        if (seq !== listSeqRef.current || reqEpoch !== scopeEpochRef.current) return;
        const nextItems = Array.isArray(res?.items) ? res.items : [];
        applyPendingList(reqScope, nextItems);
      } catch {
        if (seq !== listSeqRef.current || reqEpoch !== scopeEpochRef.current) return;
        // Preserve rendered state/drafts; schedule one lightweight retry on cold-start failure.
        if (allowRetry && typeof window !== "undefined") {
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            if (reqEpoch === scopeEpochRef.current) void fetchPending(false);
          }, LIST_RETRY_DELAY_MS);
        }
      }
    },
    [bridge, applyPendingList, clearRetryTimer],
  );

  useEffect(() => {
    scopeEpochRef.current += 1;
    listSeqRef.current += 1;
    clearRetryTimer();
    busyRef.current = false;
    itemsRef.current = [];
    setItems([]);
    setReceipt(null);
    setBusyAction(null);
    setErrorText(null);
    void fetchPending(true);
    return () => {
      clearRetryTimer();
    };
  }, [scope, fetchPending, clearRetryTimer]);

  useUiEvent("throne.reconnected", () => {
    void fetchPending(true);
  });

  useUiEvent<AskUserChangedEvent>(ASK_USER_CHANGED_EVENT, (payload) => {
    if (!payload || payload.scope !== scopeRef.current) return;
    // Narrowed `{ scope }` signal triggers a fresh authoritative `askUser.list` (also invalidating older in-flight lists).
    void fetchPending(false);
  });

  useUiEvent<WrittenChangedPayload>("hikoo.as-ai-has-written.changed", (payload) => {
    if (!matchesAskUserScopeChange(scopeRef.current, payload)) return;
    setReceipt((prev) => (prev ? null : prev));
  });

  const activeItem = items[0] ?? null;
  const activeDrafts: AskUserDraftMap = activeItem
    ? (getCachedAskUserDrafts(scope, activeItem.id) ?? createEmptyDraftMap(activeItem.questions))
    : createEmptyDraftMap([]);

  const handleDraftChange = useCallback(
    (questionId: string, next: AskUserQuestionDraft) => {
      if (!activeItem) return;
      const curScope = scopeRef.current;
      const current =
        getCachedAskUserDrafts(curScope, activeItem.id) ??
        createEmptyDraftMap(activeItem.questions);
      setCachedAskUserDrafts(curScope, activeItem.id, setDraftForQuestion(current, questionId, next));
      setErrorText(null);
      setDraftVersion((v) => v + 1);
    },
    [activeItem],
  );

  const removeExpiredItem = useCallback(
    (reqScope: AskUserScope, requestId: string) => {
      const remaining = itemsRef.current.filter((item) => item.id !== requestId);
      itemsRef.current = remaining;
      deleteCachedAskUserDrafts(reqScope, requestId);
      setItems(remaining);
      setDraftVersion((v) => v + 1);
      setErrorText(null);
      onStatusRef.current?.(
        t("written.askUser.expiredNotice", "该提问已失效或已由会话取消，已自动收起。"),
        false,
      );
      void fetchPending(false);
    },
    [fetchPending],
  );

  const handleSubmit = useCallback(async () => {
    if (!bridge || !activeItem || busyRef.current) return;
    const built = buildAskUserAnswers(activeItem.questions, activeDrafts);
    if (!built.ok) return;

    const reqItem = activeItem;
    const reqScope = scopeRef.current;
    const reqEpoch = scopeEpochRef.current;
    busyRef.current = true;
    setBusyAction("submit");
    setErrorText(null);

    try {
      await bridge.invoke("askUser.answer", {
        requestId: reqItem.id,
        scope: reqScope,
        answers: built.answers,
      });
      deleteCachedAskUserDrafts(reqScope, reqItem.id);
      if (reqEpoch !== scopeEpochRef.current) return;
      const nextReceipt = buildAskUserReceipt(reqItem, built.answers);
      const remaining = itemsRef.current.filter((item) => item.id !== reqItem.id);
      itemsRef.current = remaining;
      setItems(remaining);
      setDraftVersion((v) => v + 1);
      setReceipt(remaining.length === 0 ? nextReceipt : null);
      onStatusRef.current?.(t("written.askUser.submittedNotice", "已提交提问选择。"), false);
    } catch (err) {
      if (reqEpoch !== scopeEpochRef.current) return;
      if (isAskUserNotFoundError(err)) {
        removeExpiredItem(reqScope, reqItem.id);
      } else {
        const msg = formatWrittenError(err);
        setErrorText(msg);
        onStatusRef.current?.(msg, true);
      }
    } finally {
      if (reqEpoch === scopeEpochRef.current) {
        busyRef.current = false;
        setBusyAction(null);
      }
    }
  }, [bridge, activeItem, activeDrafts, removeExpiredItem]);

  const handleCancel = useCallback(async () => {
    if (!bridge || !activeItem || busyRef.current) return;
    const reqItem = activeItem;
    const reqScope = scopeRef.current;
    const reqEpoch = scopeEpochRef.current;
    busyRef.current = true;
    setBusyAction("cancel");
    setErrorText(null);

    try {
      await bridge.invoke("askUser.cancel", {
        requestId: reqItem.id,
        scope: reqScope,
      });
      deleteCachedAskUserDrafts(reqScope, reqItem.id);
      if (reqEpoch !== scopeEpochRef.current) return;
      const remaining = itemsRef.current.filter((item) => item.id !== reqItem.id);
      itemsRef.current = remaining;
      setItems(remaining);
      setDraftVersion((v) => v + 1);
      onStatusRef.current?.(
        t("written.askUser.cancelledNotice", "已取消提问，可直接在下方输入文字回复。"),
        false,
      );
    } catch (err) {
      if (reqEpoch !== scopeEpochRef.current) return;
      if (isAskUserNotFoundError(err)) {
        removeExpiredItem(reqScope, reqItem.id);
      } else {
        const msg = formatWrittenError(err);
        setErrorText(msg);
        onStatusRef.current?.(msg, true);
      }
    } finally {
      if (reqEpoch === scopeEpochRef.current) {
        busyRef.current = false;
        setBusyAction(null);
      }
    }
  }, [bridge, activeItem, removeExpiredItem]);

  if (!activeItem && !receipt) return null;

  return (
    <section
      className="ask-user-tray"
      aria-label={t("written.askUser.regionLabel", "交互式提问卡片")}
      data-ask-user-scope={scope}
    >
      {activeItem ? (
        <AskUserCard
          item={activeItem}
          drafts={activeDrafts}
          queueTotal={items.length}
          busyAction={busyAction}
          errorText={errorText}
          onDraftChange={handleDraftChange}
          onSubmit={() => {
            void handleSubmit();
          }}
          onCancel={() => {
            void handleCancel();
          }}
        />
      ) : receipt ? (
        <AskUserReceiptCard receipt={receipt} onDismiss={() => setReceipt(null)} />
      ) : null}
    </section>
  );
}
