import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  buildDraftQuotesFromMessage,
  checkGroupQueueCancelConflict,
  checkQueueRestoreCapacity,
  countNewIncomingAttachments,
  mergeRestoredDraftText,
  summarizeQueuedText,
} from "./PendingQueueTray.js";
import { buildInlineMentionTargets, formatMentionsToDisplayNames } from "./chat-mentions.js";
import { findMessageElement } from "./quote-helpers.js";
import {
  clearDraftAttachmentsForScope,
  readDraftAttachmentsForScope,
  restoreUploadedDraftAttachments,
} from "./useChatAttachments.js";
import { formatBoundaryGrantTags } from "./GroupBoundaryBanner.js";
import { formatBoundaryDecisionToast } from "./useWorkspaceData.js";
import {
  collectFullyCancelledMessageIds,
  resolveDeliveryStatusInfo,
  sameActiveDeliveries,
  sameBoundaryApprovals,
  sameQueuedDeliveries,
} from "./system-notice-pref.js";
import { areChatRowPropsEqual, type ChatRowMemoPropsLike } from "./chat-timeline-memo.js";
import {
  emptySecretaryDraft,
  resolveSecretarySandboxDefaults,
  resolveSecretarySandboxDraft,
} from "./secretary-draft-sync.js";
import type { BoundaryApprovalRecord, ChatMessage, DeliveryEvent } from "./types.js";

const CJK_RE = /[\u4e00-\u9fff]/;

function makeMemoProps(queueMetaSignature: string): ChatRowMemoPropsLike {
  const msg: ChatMessage = {
    type: "message",
    seq: 10,
    id: "msg-10",
    ts: "2026-01-01T00:00:00.000Z",
    from: "user",
    text: "hello",
    mentions: ["dev"],
    rootUserMessageId: "msg-10",
  };
  const del: DeliveryEvent = {
    type: "delivery",
    seq: 11,
    id: "del-11",
    ts: "2026-01-01T00:00:00.000Z",
    messageId: "msg-10",
    to: "dev",
    auto: false,
    status: "queued",
  };
  const noop = () => undefined;
  return {
    item: {
      msg,
      day: "2026-01-01",
      showDay: false,
      continued: false,
      replyInWindow: false,
      deliveries: [del],
      acks: [],
      queueMetaSignature,
    },
    groupName: "Team",
    groupActive: true,
    leadMemberId: "lead",
    memberNames: new Map([["dev", "开发者"]]),
    activeMemberIds: new Set(["dev"]),
    busyDeliveryKeys: new Set(),
    knownDocNames: new Set(),
    sendingSet: new Set(),
    steeringSet: new Set(),
    highlighted: false,
    quoteFlashed: false,
    actionsOpen: false,
    onOpenDoc: noop,
    onQuote: noop,
    onJumpToMessage: noop,
    onJumpToQuote: noop,
    onForwardOpenChange: noop,
    onStatus: noop,
    onRequestResend: noop,
  };
}

describe("v0.1.5 three-end queue UI, boundary banner, and sandbox helpers", () => {
  it("PendingQueueTray helpers summarize blank/multiline text and safely merge restored drafts without overwriting", () => {
    assert.equal(summarizeQueuedText("  第一行\n  第二行  "), "第一行 第二行");
    assert.equal(summarizeQueuedText("   "), "[引用或附件消息]");

    assert.equal(mergeRestoredDraftText("", "原排队消息"), "原排队消息");
    assert.equal(mergeRestoredDraftText("正在输入的新内容", "原排队消息"), "正在输入的新内容\n\n原排队消息");
    assert.equal(mergeRestoredDraftText("正在输入的新内容", "   "), "正在输入的新内容");

    const quotes = buildDraftQuotesFromMessage([
      { messageId: "m1", seq: 3, author: "后端", excerpt: "摘要" },
    ]);
    assert.equal(quotes.length, 1);
    assert.equal(quotes[0].messageId, "m1");
    assert.ok(quotes[0].localId.startsWith("restored-m1-0-"));
  });

  it("restoreUploadedDraftAttachments restores ready attachments across group/secretary/relay scopes without duplicating or overflowing", () => {
    const scopes = [
      { scope: "group" as const, workspaceId: "ws-att-test" },
      { scope: "secretary" as const, secretaryId: "sec-att-test" },
      { scope: "relay" as const, workspaceId: "ws-att-test", threadId: "thr-att-test" },
    ];
    const att1 = { id: "aaaaaaaaaaaaaaaaaaaaaaaa.png", mimeType: "image/png" as const, bytes: 1234, name: "shot1.png" };
    const att2 = { id: "bbbbbbbbbbbbbbbbbbbbbbbb.webp", mimeType: "image/webp" as const, bytes: 2345, name: "shot2.webp" };
    const att3 = { id: "cccccccccccccccccccccccc.jpg", mimeType: "image/jpeg" as const, bytes: 3456, name: "shot3.jpg" };

    for (const scope of scopes) {
      clearDraftAttachmentsForScope(scope);
      try {
        assert.equal(restoreUploadedDraftAttachments(scope, [att1, att1], { maxCount: 2 }), 1);
        assert.equal(restoreUploadedDraftAttachments(scope, [att1, att2, att3], { maxCount: 2 }), 1);
        const list = readDraftAttachmentsForScope(scope);
        assert.equal(list.length, 2);
        assert.equal(list[0].status, "ready");
        assert.equal(list[0].attachment?.id, att1.id);
        assert.equal(list[1].status, "ready");
        assert.equal(list[1].attachment?.id, att2.id);
      } finally {
        clearDraftAttachmentsForScope(scope);
      }
    }
  });

  it("formatBoundaryGrantTags maps grants to readable bilingual labels using member display names", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const pending: BoundaryApprovalRecord = {
        id: "apr-1",
        workspaceId: "ws-1",
        requestedBy: { memberId: "backend", memberName: "后端" },
        reason: "需要读取相邻仓库和访问本机预览服务",
        grants: {
          extraWritePaths: ["/Users/demo/sibling-repo"],
          allowedLocalPorts: [3000],
          seatPermission: { memberId: "qa", permissionMode: "edits" },
        },
        status: "pending",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      const tags = formatBoundaryGrantTags(
        pending,
        new Map([
          ["backend", "后端小猫"],
          ["qa", "测试小猫"],
        ]),
      );
      assert.equal(tags.length, 3);
      assert.match(tags[0], /\/Users\/demo\/sibling-repo/);
      assert.match(tags[1], /3000/);
      assert.match(tags[2], /测试小猫/);
      assert.doesNotMatch(tags[2], /\bqa\b/);
    } finally {
      i18n.set(prev);
    }
  });

  it("collectFullyCancelledMessageIds hides only fully cancelled messages and preserves partial multi-recipient ones", () => {
    const hidden = collectFullyCancelledMessageIds([
      { messageId: "single-cancelled", status: "failed", reason: "USER_QUEUE_CANCELLED" },
      { messageId: "multi-partial", status: "delivered", reason: "READ_ACKNOWLEDGED" },
      { messageId: "multi-partial", status: "failed", reason: "USER_QUEUE_CANCELLED" },
      { messageId: "multi-all-cancelled", status: "failed", reason: "USER_QUEUE_CANCELLED" },
      { messageId: "multi-all-cancelled", status: "failed", reason: "USER_QUEUE_CANCELLED" },
    ]);
    assert.equal(hidden.has("single-cancelled"), true);
    assert.equal(hidden.has("multi-all-cancelled"), true);
    assert.equal(hidden.has("multi-partial"), false);
  });

  it("chat-timeline-memo invalidates memoized rows on queue position/active transitions and polling comparators detect diffs", () => {
    const prev = makeMemoProps("dev:Q2");
    const same = { ...prev, item: { ...prev.item, queueMetaSignature: "dev:Q2" } };
    const shifted = { ...prev, item: { ...prev.item, queueMetaSignature: "dev:Q1" } };
    const active = { ...prev, item: { ...prev.item, queueMetaSignature: "dev:A" } };
    assert.equal(areChatRowPropsEqual(prev, same), true);
    assert.equal(areChatRowPropsEqual(prev, shifted), false);
    assert.equal(areChatRowPropsEqual(shifted, active), false);

    assert.equal(
      sameActiveDeliveries([{ messageId: "m1", seq: 1, to: "dev" }], [{ messageId: "m2", seq: 2, to: "dev" }]),
      false,
    );
    assert.equal(
      sameQueuedDeliveries(
        [{ messageId: "m2", seq: 2, to: "dev", position: 2, text: "a", canInterrupt: true }],
        [{ messageId: "m2", seq: 2, to: "dev", position: 1, text: "a", canInterrupt: true }],
      ),
      false,
    );
    assert.equal(
      sameBoundaryApprovals([{ id: "a1", status: "pending" }], [{ id: "a1", status: "approved", decidedAt: "t" }]),
      false,
    );
    assert.equal(
      sameBoundaryApprovals(
        [{ id: "a1", status: "pending", assignedSecretary: { secretaryId: "sec-1", secretaryName: "秘书猫猫" } }],
        [{ id: "a1", status: "pending" }],
      ),
      false,
    );
    assert.equal(
      sameBoundaryApprovals(
        [{ id: "a1", status: "pending", assignedSecretary: { secretaryId: "sec-1", secretaryName: "秘书猫猫" } }],
        [{ id: "a1", status: "pending", assignedSecretary: { secretaryId: "sec-1", secretaryName: "秘书猫猫" } }],
      ),
      true,
    );

    // B05: boundary decision toast always reflects authoritative RPC item.status & decidedBy, never contradicting persisted state.
    const prevToastLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        formatBoundaryDecisionToast("reject", {
          status: "approved",
          decidedBy: { kind: "secretary", secretaryId: "sec-1", secretaryName: "秘书猫猫" },
        }),
        /秘书「秘书猫猫」已先行批准/,
      );
      assert.match(
        formatBoundaryDecisionToast("approve", {
          status: "rejected",
          decidedBy: { kind: "secretary", secretaryId: "sec-1", secretaryName: "秘书猫猫" },
        }),
        /秘书「秘书猫猫」已先行拒绝/,
      );
      assert.match(
        formatBoundaryDecisionToast("reject", {
          status: "approved",
          decidedBy: { kind: "secretary", secretaryId: "sec-raw", secretaryName: " " },
        }),
        /秘书「秘书」已先行批准/,
      );
      assert.match(
        formatBoundaryDecisionToast("approve", { status: "approved", decidedBy: { kind: "user" } }),
        /已批准跨界权限申请/,
      );
      assert.match(
        formatBoundaryDecisionToast("reject", { status: "rejected", decidedBy: { kind: "user" } }),
        /已拒绝该条跨界权限申请/,
      );
      i18n.set("en");
      const enSecApproved = formatBoundaryDecisionToast("reject", {
        status: "approved",
        decidedBy: { kind: "secretary", secretaryId: "sec-raw", secretaryName: "Aster" },
      });
      assert.match(enSecApproved, /Aster.*already approved/i);
      assert.equal(CJK_RE.test(enSecApproved), false);
      assert.equal(enSecApproved.includes("sec-raw"), false);
    } finally {
      i18n.set(prevToastLocale);
    }

    const queuedBadge = resolveDeliveryStatusInfo(
      { status: "queued", to: "dev" },
      "开发",
      new Set(),
      new Set(),
      { queuePosition: 2 },
    );
    assert.equal(queuedBadge.tone, "waiting");
    assert.equal(queuedBadge.label, "开发 排队中 #2");

    const activeBadge = resolveDeliveryStatusInfo(
      { status: "delivered", to: "dev" },
      "开发",
      new Set(),
      new Set(),
      { isActive: true },
    );
    assert.equal(activeBadge.tone, "working");
    assert.equal(activeBadge.label, "开发 正在回复");
  });

  it("resolves chief vs specialist secretary sandbox defaults and preserves explicit overrides", () => {
    assert.deepEqual(resolveSecretarySandboxDefaults(true), {
      fileScope: "full-machine",
      localPortMode: "all-local",
    });
    assert.deepEqual(resolveSecretarySandboxDefaults(false), {
      fileScope: "workspace",
      localPortMode: "all-local",
    });
    assert.equal(emptySecretaryDraft().sandboxFileScope, "workspace");
    assert.equal(emptySecretaryDraft().sandboxLocalPortMode, "all-local");
    assert.deepEqual(resolveSecretarySandboxDraft(undefined, false), {
      sandboxFileScope: "workspace",
      sandboxExtraWritePaths: [],
      sandboxLocalPortMode: "all-local",
    });
    assert.deepEqual(
      resolveSecretarySandboxDraft(
        { fileScope: "workspace-plus", extraWritePaths: ["/data/a", "/data/a"], localPortMode: "restricted" },
        false,
      ),
      {
        sandboxFileScope: "workspace-plus",
        sandboxExtraWritePaths: ["/data/a"],
        sandboxLocalPortMode: "restricted",
      },
    );
    assert.deepEqual(
      resolveSecretarySandboxDraft(
        { fileScope: "workspace-plus", extraWritePaths: ["/data/a", "/data/a"], localPortMode: "all-local" },
        false,
      ),
      {
        sandboxFileScope: "workspace-plus",
        sandboxExtraWritePaths: ["/data/a"],
        sandboxLocalPortMode: "all-local",
      },
    );

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhHint = t("written.sec.sandbox.localPortHint", "");
      assert.match(zhHint, /默认放开本机端口.*无头浏览器/);
      assert.match(zhHint, /受控端口/);
      assert.match(zhHint, /受控动作/);

      i18n.set("en");
      const enHint = t("written.sec.sandbox.localPortHint", "");
      assert.match(enHint, /All local ports are allowed by default.*headless browsers/i);
      assert.match(enHint, /Restricted mode/i);
      assert.match(enHint, /governed action/i);
      assert.equal(CJK_RE.test(enHint), false, "English localPortHint must have 0 Han leakage");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("blocks queue cancel pre-flight when draft attachment or quote capacity would overflow (Bull B4)", () => {
    const existingIds = new Set(["att-a"]);
    assert.equal(
      countNewIncomingAttachments(existingIds, [
        { id: "att-a", name: "a.png", mimeType: "image/png", bytes: 10 },
        { id: "att-b", name: "b.png", mimeType: "image/png", bytes: 10 },
      ]),
      1,
    );
    const attOverflow = checkQueueRestoreCapacity({
      currentAttachments: 1,
      incomingAttachments: 1,
      maxAttachments: 1,
      currentQuotes: 0,
      incomingQuotes: 0,
    });
    assert.equal(attOverflow.ok, false);
    if (!attOverflow.ok) {
      assert.equal(attOverflow.reason, "attachments");
      assert.equal(attOverflow.remaining, 0);
    }

    const quoteOverflow = checkQueueRestoreCapacity({
      currentAttachments: 0,
      incomingAttachments: 0,
      maxAttachments: 4,
      currentQuotes: 20,
      incomingQuotes: 1,
    });
    assert.equal(quoteOverflow.ok, false);
    if (!quoteOverflow.ok) {
      assert.equal(quoteOverflow.reason, "quotes");
      assert.equal(quoteOverflow.remaining, 0);
    }

    assert.deepEqual(
      checkQueueRestoreCapacity({
        currentAttachments: 1,
        incomingAttachments: 1,
        maxAttachments: 2,
        currentQuotes: 19,
        incomingQuotes: 1,
      }),
      { ok: true },
    );
  });

  it("preserves original group draft and blocks queue cancel on recipient or replyTo conflict (Bull B3b)", () => {
    assert.deepEqual(
      checkGroupQueueCancelConflict({
        draftText: "发给 A 的草稿",
        draftMentions: ["member-a"],
        draftQuoteCount: 0,
        draftAttachmentCount: 0,
        cancelTargetId: "member-b",
        enabledMemberCount: 2,
        leadMemberId: "member-a",
      }),
      { ok: false, reason: "target-conflict" },
    );
    assert.deepEqual(
      checkGroupQueueCancelConflict({
        draftText: "继续补充 B",
        draftMentions: ["member-b"],
        draftQuoteCount: 0,
        draftAttachmentCount: 0,
        cancelTargetId: "member-b",
        enabledMemberCount: 2,
        leadMemberId: "member-a",
      }),
      { ok: true },
    );
    assert.deepEqual(
      checkGroupQueueCancelConflict({
        draftText: "",
        draftMentions: [],
        draftQuoteCount: 0,
        draftAttachmentCount: 0,
        replyTargetId: "msg-1",
        replyTargetFrom: "member-b",
        cancelTargetId: "member-b",
        cancelReplyTo: "msg-2",
        enabledMemberCount: 2,
        leadMemberId: "member-a",
      }),
      { ok: false, reason: "reply-conflict" },
    );
  });

  it("omits legacy sandbox enabled in SecretaryDetailEditor and binds relay isolation/restored target cleanly (T3)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const secEditor = readFileSync(resolve(repoRoot, "ui/src/SecretaryDetailEditor.tsx"), "utf8");
    const sandboxMatch = /if \(sandboxDirty\) \{[\s\S]*?\}/.exec(secEditor);
    assert.ok(sandboxMatch, "sandboxDirty block must exist");
    assert.doesNotMatch(sandboxMatch[0], /\benabled\s*:/, "SecretaryDetailEditor must not send legacy sandbox.enabled");

    const relaySrc = readFileSync(resolve(repoRoot, "ui/src/RelayWorkspaceView.tsx"), "utf8");
    const stylesSrc = readFileSync(resolve(repoRoot, "ui/src/styles.css"), "utf8");
    assert.doesNotMatch(relaySrc, /\bcanPersistDirectly\b/, "Relay cancel must never mutate persisted policy via updatePolicy");
    assert.match(relaySrc, /relay-isolation-meta-btn\$\{isolationEnabled \? " is-on" : ""\}/);
    assert.match(stylesSrc, /\.relay-isolation-meta-btn\.is-on\b/);
    assert.match(stylesSrc, /\.relay-isolation-dot\b/);
  });

  it("translates raw @memberId mentions in group PendingQueueTray previews into display names", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const src = readFileSync(resolve(repoRoot, "ui/src/GroupWorkspaceView.tsx"), "utf8");
    assert.match(src, /formatMentionsToDisplayNames\(row\.text,\s*queueMentionTargets\)/);
    const targets = buildInlineMentionTargets({
      memberNames: new Map([
        ["frontend", "前端工程"],
        ["backend", "后端工程"],
      ]),
      secretaryNames: new Map([["sec-chief", "星图秘书长"]]),
      primarySecretaryId: "sec-chief",
      coSecretaryIds: [],
      secretaryFallback: "秘书",
    });
    const rendered = formatMentionsToDisplayNames("@frontend @backend 请核对 390px 窄屏样式", targets);
    assert.equal(rendered, "@前端工程 @后端工程 请核对 390px 窄屏样式");
    assert.doesNotMatch(rendered, /@(frontend|backend)\b/);
  });

  it("exposes bilingual v0.1.5 queue, boundary, isolation, and sandbox i18n keys cleanly", () => {
    const prev = i18n.get();
    const cases: Array<[string, Record<string, string | number> | undefined]> = [
      ["written.sec.memoryEyebrow", undefined],
      ["written.sec.sandbox.fileScopeLabel", undefined],
      ["written.sec.sandbox.localPortLabel", undefined],
      ["written.groups.field.fileScope", undefined],
      ["written.groups.fileScope.workspace", undefined],
      ["written.groups.fileScope.fullMachine", undefined],
      ["written.relay.isolation.enableLabel", undefined],
      ["written.relay.isolation.menuLabel", undefined],
      ["written.chat.startingMember", { name: "Dev" }],
      ["written.queue.trayTitle", { count: 2 }],
      ["written.queue.positionBadge", { n: 1 }],
      ["written.queue.positionBadgeFor", { n: 1, target: "Dev" }],
      ["written.queue.promoteBtn", undefined],
      ["written.queue.promoteQueuedHead", undefined],
      ["written.queue.cancelEditBtn", undefined],
      ["written.queue.cancelAttachLimit", { needed: 1, remaining: 0, max: 1 }],
      ["written.queue.cancelQuoteLimit", { needed: 1, remaining: 0, max: 20 }],
      ["written.queue.cancelTargetConflict", undefined],
      ["written.queue.cancelReplyConflict", undefined],
      ["written.relay.queue.restoredTargetBanner", { name: "Claude" }],
      ["written.relay.queue.restoredTargetClear", undefined],
      ["written.relay.queue.restoreTargetUnavailable", undefined],
      ["written.boundary.requestTitle", { name: "Dev" }],
      ["written.boundary.grantSeatPerm", { member: "QA", mode: "Edits" }],
      ["written.boundary.approveBtn", undefined],
      ["written.boundary.rejectBtn", undefined],
      ["written.boundary.alreadyApprovedBySecretary", { name: "Aster" }],
      ["written.boundary.alreadyRejectedBySecretary", { name: "Aster" }],
      ["written.boundary.secretaryReviewing", { name: "Aster" }],
      ["written.boundary.pendingUser", undefined],
      ["written.sec.chat.boundaryApproval", undefined],
      ["written.sec.chat.boundaryApprovalWithGroup", { group: "Alpha" }],
      ["written.sec.dispatch.chiefFallback", undefined],
      ["written.sec.dispatch.fromChiefTag", undefined],
      ["written.sec.dispatch.fromChiefTitle", { name: "Chief" }],
      ["written.sec.genericName", undefined],
      ["written.groups.runtime.pendingCount", { count: 2 }],
      ["written.groups.runtime.pendingItemsCount", { count: 3 }],
      ["written.sidebar.pendingItems", { count: 3 }],
      ["written.sidebar.pendingBoundaryApprovals", { count: 2 }],
      ["written.sidebar.pendingIndicatorAria", { count: 2 }],
      ["written.quoteTray.regionAria", { count: 2 }],
      ["written.quoteTray.countSingle", { count: 1 }],
      ["written.quoteTray.countMulti", { count: 3 }],
      ["written.quoteTray.clearAll", undefined],
      ["written.quoteTray.kindWhole", undefined],
      ["written.quoteTray.kindExcerpt", undefined],
      ["written.quoteTray.notePh", undefined],
      ["written.idleAlert.regionAria", undefined],
      ["written.idleAlert.idle", { group: "Alpha", minutes: 10 }],
      ["written.idleAlert.escalatedWithSummary", { group: "Alpha", summary: "Need input" }],
      ["written.idleAlert.openGroup", undefined],
      ["written.idleAlert.dismiss", undefined],
      ["written.scrollBottom.tooltip", { shortcut: "⌘⇧↓" }],
      ["written.scrollBottom.ariaUnread", { count: 5 }],
      ["written.scrollBottom.newMessageSingle", undefined],
      ["written.scrollBottom.newMessagesPlural", undefined],
      ["written.composer.partsAsWhole", { count: 2 }],
      ["written.composer.partsRouted", { names: "Dev", count: 2 }],
      ["written.composer.partsRestoreBtn", undefined],
      ["written.composer.partsAsWholeBtn", undefined],
    ];
    assert.equal(findMessageElement(null, "msg-1"), null);
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        for (const [key, vars] of cases) {
          const text = t(key, "__MISSING__", vars);
          assert.notEqual(text, "__MISSING__", `${locale} missing key ${key}`);
          assert.equal(/\{[a-zA-Z0-9_]+\}/.test(text), false, `${locale} unresolved placeholder in ${key}: ${text}`);
          if (locale === "en") {
            assert.equal(CJK_RE.test(text), false, `English locale leaked CJK in ${key}: ${text}`);
          }
        }
      }
    } finally {
      i18n.set(prev);
    }
  });
});
