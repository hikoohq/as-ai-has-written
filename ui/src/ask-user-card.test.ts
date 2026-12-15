import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  ASK_USER_CHANGED_EVENT,
  ASK_USER_OTHER_MAX_CHARS,
  buildAskUserAnswers,
  buildAskUserReceipt,
  clearAllCachedAskUserDrafts,
  countAnsweredQuestions,
  createEmptyDraftMap,
  createEmptyQuestionDraft,
  deleteCachedAskUserDrafts,
  getCachedAskUserDrafts,
  isAskUserNotFoundError,
  isQuestionAnswered,
  isQuestionOtherTooLong,
  matchesAskUserScopeChange,
  pruneCachedAskUserDraftsForScope,
  reconcileReceiptOnPendingChange,
  setCachedAskUserDrafts,
  setDraftForQuestion,
  toggleQuestionOption,
  toggleQuestionOther,
  updateQuestionOtherText,
} from "./AskUserCard.js";
import { t } from "./i18n.js";
import type { AskUserPendingItem, AskUserQuestion } from "./types.js";

const CJK_RE = /[\u4e00-\u9fff]/;

const SINGLE_Q: AskUserQuestion = {
  id: "q1",
  question: "选择目标发布环境",
  options: [
    { label: "Staging", description: "预发验证环境" },
    { label: "Production", description: "正式线上环境" },
  ],
  multiSelect: false,
  allowOther: true,
};

const MULTI_Q: AskUserQuestion = {
  id: "q2",
  question: "需要同步通知哪些渠道？",
  options: [
    { label: "Slack" },
    { label: "Feishu" },
    { label: "Email" },
  ],
  multiSelect: true,
  allowOther: true,
};

const STRICT_Q: AskUserQuestion = {
  id: "q3",
  question: "是否执行数据迁移？",
  options: [
    { label: "立即执行" },
    { label: "稍后手动执行" },
  ],
  multiSelect: false,
  allowOther: false,
};

describe("AskUserCard state machine, validation, draft persistence, bilingual copy & CSS redlines", () => {
  it("enforces mutual exclusivity between preset option and Other in single-select mode", () => {
    let draft = createEmptyQuestionDraft();
    assert.equal(isQuestionAnswered(SINGLE_Q, draft), false);

    // Invalid option label is ignored safely
    draft = toggleQuestionOption(SINGLE_Q, draft, "Nonexistent");
    assert.deepEqual(draft.selected, []);

    draft = toggleQuestionOption(SINGLE_Q, draft, "Staging");
    assert.deepEqual(draft.selected, ["Staging"]);
    assert.equal(draft.otherEnabled, false);
    assert.equal(isQuestionAnswered(SINGLE_Q, draft), true);

    draft = toggleQuestionOther(SINGLE_Q, draft);
    assert.deepEqual(draft.selected, []);
    assert.equal(draft.otherEnabled, true);
    assert.equal(isQuestionAnswered(SINGLE_Q, draft), false);

    draft = updateQuestionOtherText(SINGLE_Q, draft, "  Canary cluster  ");
    assert.deepEqual(draft.selected, []);
    assert.equal(isQuestionAnswered(SINGLE_Q, draft), true);

    const resOther = buildAskUserAnswers([SINGLE_Q], new Map([["q1", draft]]));
    assert.equal(resOther.ok, true);
    if (resOther.ok) {
      assert.deepEqual(resOther.answers, [
        { questionId: "q1", selected: [], otherText: "Canary cluster" },
      ]);
    }

    // Switching back to preset option clears otherEnabled and omits otherText on submit
    draft = toggleQuestionOption(SINGLE_Q, draft, "Production");
    assert.deepEqual(draft.selected, ["Production"]);
    assert.equal(draft.otherEnabled, false);
    const resPreset = buildAskUserAnswers([SINGLE_Q], new Map([["q1", draft]]));
    assert.equal(resPreset.ok, true);
    if (resPreset.ok) {
      assert.deepEqual(resPreset.answers, [
        { questionId: "q1", selected: ["Production"] },
      ]);
    }
  });

  it("allows preset selections and Other to coexist in multi-select mode and keeps deterministic option order", () => {
    let draft = createEmptyQuestionDraft();
    draft = toggleQuestionOption(MULTI_Q, draft, "Email");
    draft = toggleQuestionOption(MULTI_Q, draft, "Slack");
    draft = toggleQuestionOther(MULTI_Q, draft);
    draft = updateQuestionOtherText(MULTI_Q, draft, "WeCom ops group");

    assert.equal(isQuestionAnswered(MULTI_Q, draft), true);
    const built = buildAskUserAnswers([MULTI_Q], new Map([["q2", draft]]));
    assert.equal(built.ok, true);
    if (built.ok) {
      assert.deepEqual(built.answers, [
        {
          questionId: "q2",
          selected: ["Slack", "Email"],
          otherText: "WeCom ops group",
        },
      ]);
    }

    // Unchecking Other omits previously typed otherText from payload
    draft = toggleQuestionOther(MULTI_Q, draft);
    assert.equal(draft.otherEnabled, false);
    const builtWithoutOther = buildAskUserAnswers([MULTI_Q], new Map([["q2", draft]]));
    assert.equal(builtWithoutOther.ok, true);
    if (builtWithoutOther.ok) {
      assert.deepEqual(builtWithoutOther.answers, [
        { questionId: "q2", selected: ["Slack", "Email"] },
      ]);
    }

    // Unchecking all preset selections makes multi-select unanswered again
    draft = toggleQuestionOption(MULTI_Q, draft, "Slack");
    draft = toggleQuestionOption(MULTI_Q, draft, "Email");
    assert.equal(isQuestionAnswered(MULTI_Q, draft), false);

    // Multi-select with only Other filled is valid
    let otherOnly = createEmptyQuestionDraft();
    otherOnly = updateQuestionOtherText(MULTI_Q, otherOnly, "Telegram alert bot");
    const builtOtherOnly = buildAskUserAnswers([MULTI_Q], new Map([["q2", otherOnly]]));
    assert.equal(builtOtherOnly.ok, true);
    if (builtOtherOnly.ok) {
      assert.deepEqual(builtOtherOnly.answers, [
        { questionId: "q2", selected: [], otherText: "Telegram alert bot" },
      ]);
    }
  });

  it("enforces allowOther=false, max length boundary, prototype-like question IDs, and multi-question required checks", () => {
    let strictDraft = createEmptyQuestionDraft();
    strictDraft = toggleQuestionOther(STRICT_Q, strictDraft);
    assert.equal(strictDraft.otherEnabled, false);
    strictDraft = updateQuestionOtherText(STRICT_Q, strictDraft, "Should be ignored");
    assert.equal(strictDraft.otherEnabled, false);
    assert.equal(strictDraft.otherText, "");

    const exactLimit = "a".repeat(ASK_USER_OTHER_MAX_CHARS);
    const exactDraft = updateQuestionOtherText(SINGLE_Q, createEmptyQuestionDraft(), ` ${exactLimit} `);
    assert.equal(isQuestionOtherTooLong(SINGLE_Q, exactDraft), false);
    assert.equal(isQuestionAnswered(SINGLE_Q, exactDraft), true);

    const overLimit = "x".repeat(ASK_USER_OTHER_MAX_CHARS + 1);
    const longDraft = updateQuestionOtherText(SINGLE_Q, createEmptyQuestionDraft(), overLimit);
    assert.equal(isQuestionOtherTooLong(SINGLE_Q, longDraft), true);
    assert.equal(isQuestionAnswered(SINGLE_Q, longDraft), false);

    let drafts = createEmptyDraftMap([SINGLE_Q, MULTI_Q, STRICT_Q]);
    drafts = setDraftForQuestion(drafts, "q1", longDraft);
    drafts = setDraftForQuestion(drafts, "q2", toggleQuestionOption(MULTI_Q, createEmptyQuestionDraft(), "Feishu"));
    assert.equal(countAnsweredQuestions([SINGLE_Q, MULTI_Q, STRICT_Q], drafts), 1);

    const failed = buildAskUserAnswers([SINGLE_Q, MULTI_Q, STRICT_Q], drafts);
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.deepEqual(failed.tooLongIds, ["q1"]);
      assert.deepEqual(failed.missingIds, ["q3"]);
    }

    // Prototype-like question IDs (e.g. "__proto__", "constructor") must never crash draft updates or validation
    const protoQ: AskUserQuestion = { ...SINGLE_Q, id: "__proto__" };
    const ctorQ: AskUserQuestion = { ...MULTI_Q, id: "constructor" };
    let specialDrafts = createEmptyDraftMap([protoQ, ctorQ]);
    specialDrafts = setDraftForQuestion(
      specialDrafts,
      "constructor",
      toggleQuestionOption(ctorQ, createEmptyQuestionDraft(), "Slack"),
    );
    assert.equal(countAnsweredQuestions([protoQ, ctorQ], specialDrafts), 1);
    specialDrafts = setDraftForQuestion(
      specialDrafts,
      "__proto__",
      updateQuestionOtherText(protoQ, createEmptyQuestionDraft(), "Safe custom value"),
    );
    const specialBuilt = buildAskUserAnswers([protoQ, ctorQ], specialDrafts);
    assert.equal(specialBuilt.ok, true);
    if (specialBuilt.ok) {
      assert.deepEqual(specialBuilt.answers, [
        { questionId: "__proto__", selected: [], otherText: "Safe custom value" },
        { questionId: "constructor", selected: ["Slack"] },
      ]);
    }
  });

  it("only treats structured NOT_FOUND errors as expired and rejects unrelated error messages", () => {
    assert.equal(isAskUserNotFoundError({ code: "NOT_FOUND" }), true);
    assert.equal(isAskUserNotFoundError({ details: { code: "NOT_FOUND" } }), true);
    assert.equal(isAskUserNotFoundError({ code: -32005 }), true);
    assert.equal(isAskUserNotFoundError({ cause: { code: "NOT_FOUND" } }), true);

    // Unrelated RPC/auth errors whose messages happen to mention "not found" or "已失效" must NOT clear drafts
    assert.equal(isAskUserNotFoundError({ code: "UNAVAILABLE", message: "RPC method not found" }), false);
    assert.equal(isAskUserNotFoundError({ code: "FORBIDDEN", message: "访问授权已失效" }), false);
    assert.equal(isAskUserNotFoundError(new Error("ask_user request not found")), false);
    assert.equal(isAskUserNotFoundError("NOT_FOUND"), false);
    assert.equal(isAskUserNotFoundError({ code: "INVALID_ARGUMENT", message: "bad input" }), false);
    assert.equal(isAskUserNotFoundError(null), false);
  });

  it("persists drafts across conversation switches and prunes settled items per scope", () => {
    clearAllCachedAskUserDrafts();
    const relayScope = "relay:ws-1:th-alpha" as const;
    const secScope = "secretary:sec-main" as const;

    const relayItem: AskUserPendingItem = {
      id: "req-relay-1",
      scope: relayScope,
      recordId: "rec-1",
      questions: [SINGLE_Q, MULTI_Q],
      createdAt: "2026-12-14T12:00:00.000Z",
    };
    const secItem: AskUserPendingItem = {
      id: "req-sec-1",
      scope: secScope,
      recordId: "rec-2",
      questions: [SINGLE_Q],
      createdAt: "2026-12-14T12:01:00.000Z",
    };

    let relayDrafts = createEmptyDraftMap(relayItem.questions);
    relayDrafts = setDraftForQuestion(
      relayDrafts,
      "q1",
      updateQuestionOtherText(SINGLE_Q, createEmptyQuestionDraft(), "UX 草稿保留验证"),
    );
    relayDrafts = setDraftForQuestion(
      relayDrafts,
      "q2",
      toggleQuestionOption(MULTI_Q, createEmptyQuestionDraft(), "Slack"),
    );
    setCachedAskUserDrafts(relayScope, relayItem.id, relayDrafts);
    setCachedAskUserDrafts(
      secScope,
      secItem.id,
      setDraftForQuestion(
        createEmptyDraftMap(secItem.questions),
        "q1",
        toggleQuestionOption(SINGLE_Q, createEmptyQuestionDraft(), "Staging"),
      ),
    );

    // Pruning secretary scope leaves relay drafts completely intact
    pruneCachedAskUserDraftsForScope(secScope, []);
    assert.equal(getCachedAskUserDrafts(secScope, secItem.id), undefined);
    const restoredRelay = getCachedAskUserDrafts(relayScope, relayItem.id);
    assert.ok(restoredRelay);
    assert.equal(restoredRelay.get("q1")?.otherText, "UX 草稿保留验证");
    assert.deepEqual(restoredRelay.get("q2")?.selected, ["Slack"]);
    assert.equal(countAnsweredQuestions(relayItem.questions, restoredRelay), 2);

    // Settling relay request clears its cached draft
    deleteCachedAskUserDrafts(relayScope, relayItem.id);
    assert.equal(getCachedAskUserDrafts(relayScope, relayItem.id), undefined);
  });

  it("matches scope-specific chat change events and preserves receipt across empty askUser.changed", () => {
    const relayScope = "relay:ws-1:th-alpha" as const;
    const secScope = "secretary:sec-main" as const;

    assert.equal(ASK_USER_CHANGED_EVENT, "hikoo.as-ai-has-written.askUser.changed");
    assert.equal(
      matchesAskUserScopeChange(relayScope, { relayChanged: true, workspaceId: "ws-1", threadId: "th-alpha" }),
      true,
    );
    assert.equal(
      matchesAskUserScopeChange(relayScope, { relayChanged: true, workspaceId: "ws-1", threadId: "th-other" }),
      false,
    );
    assert.equal(
      matchesAskUserScopeChange(relayScope, { secretaryChanged: true, secretaryId: "sec-main" }),
      false,
    );
    assert.equal(
      matchesAskUserScopeChange(secScope, { secretaryChanged: true, secretaryId: "sec-main" }),
      true,
    );
    assert.equal(
      matchesAskUserScopeChange(secScope, { secretaryChanged: true, secretaryId: "sec-other" }),
      false,
    );

    const item: AskUserPendingItem = {
      id: "req-1",
      scope: relayScope,
      recordId: "rec-1",
      questions: [SINGLE_Q, MULTI_Q],
      createdAt: "2026-12-14T12:00:00.000Z",
    };
    const receipt = buildAskUserReceipt(item, [
      { questionId: "q1", selected: ["Staging"] },
      { questionId: "q2", selected: ["Slack"], otherText: "Ops room" },
    ]);
    assert.equal(receipt.requestId, "req-1");
    assert.equal(receipt.rows.length, 2);
    assert.deepEqual(receipt.rows[1], {
      questionId: "q2",
      question: MULTI_Q.question,
      selected: ["Slack"],
      otherText: "Ops room",
    });

    // Empty pending update immediately after submit must keep receipt visible.
    assert.equal(reconcileReceiptOnPendingChange(receipt, []), receipt);
    // A new pending question supersedes the receipt.
    assert.equal(reconcileReceiptOnPendingChange(receipt, [item]), null);
  });

  it("provides complete bilingual copy with zero CJK leakage in English locale", () => {
    const keys: Array<[string, Record<string, string | number>?]> = [
      ["written.askUser.regionLabel"],
      ["written.askUser.eyebrow"],
      ["written.askUser.queueBadge", { current: 1, total: 3 }],
      ["written.askUser.progress", { answered: 1, total: 3 }],
      ["written.askUser.modeSingle"],
      ["written.askUser.modeMulti"],
      ["written.askUser.questionIndex", { index: 1 }],
      ["written.askUser.otherLabel"],
      ["written.askUser.otherPlaceholder"],
      ["written.askUser.otherHint", { max: 2000 }],
      ["written.askUser.otherTooLong", { max: 2000 }],
      ["written.askUser.otherRequired"],
      ["written.askUser.remainingHint", { count: 2 }],
      ["written.askUser.selectHint"],
      ["written.askUser.cancelAction"],
      ["written.askUser.cancelling"],
      ["written.askUser.submitAction"],
      ["written.askUser.submitting"],
      ["written.askUser.submittedNotice"],
      ["written.askUser.cancelledNotice"],
      ["written.askUser.expiredNotice"],
      ["written.askUser.receiptTitle"],
      ["written.askUser.receiptOtherPrefix"],
      ["written.askUser.receiptDismiss"],
    ];

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      for (const [key, vars] of keys) {
        const val = t(key, "__MISSING__", vars);
        assert.notEqual(val, "__MISSING__", `missing zh-CN key: ${key}`);
      }
      i18n.set("en");
      for (const [key, vars] of keys) {
        const val = t(key, "__MISSING__", vars);
        assert.notEqual(val, "__MISSING__", `missing en key: ${key}`);
        assert.equal(CJK_RE.test(val), false, `CJK leaked into English for ${key}: ${val}`);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("keeps ask-user.css free of hardcoded colors and transition:all", () => {
    const cssPath = path.resolve(process.cwd(), "ui/src/ask-user.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(withoutComments), false, "hardcoded hex color found in ask-user.css");
    assert.equal(/\brgba?\s*\(/i.test(withoutComments), false, "hardcoded rgb/rgba color found in ask-user.css");
    assert.equal(/transition\s*:[^;]*\ball\b/i.test(withoutComments), false, "transition: all found in ask-user.css");
  });
});
