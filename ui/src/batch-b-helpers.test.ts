import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t as trWritten } from "./i18n.js";
import { findActiveMentionTrigger, replaceMentionTrigger, stripMentionTrigger } from "./mention-trigger.js";
import {
  authorSnapshotEngineTag,
  canConfirmResendDelivery,
  deliveryResendButtonLabel,
  formatFriendlyDeliveryReason,
  HIDDEN_DELIVERY_REASONS,
  isUncertainDelivery,
  messageSenderKey,
  NON_RETRYABLE_DELIVERY_REASONS,
  reconcileSavedDraft,
  resolveDeliveryStatusInfo,
} from "./system-notice-pref.js";
import {
  clearSecretarySnapshots,
  isSecretaryRotating,
  setSecretaryRotating,
  subscribeSecretaryRotating,
} from "./secretary-snapshot.js";
import { CHIEF_ONLY_SECRETARY_DOMAINS, SCOPED_SECRETARY_DOMAINS } from "./types.js";
import { inspectSecretarySetup } from "./pending-setup.js";
import {
  formatDirectFailureReason,
  formatDirectFailureToast,
  formatWrittenError,
  isLoginRequiredError,
  mergeNormalizedDirectFailures,
  normalizeDirectFailure,
  resolveDirectFailurePresentation,
} from "./written-errors.js";

describe("mention-trigger (#B4)", () => {
  it("detects active @ and # triggers only at boundary and stops on space or colon", () => {
    assert.deepEqual(findActiveMentionTrigger("@小", 2), { start: 0, end: 2, sigil: "@", query: "小" });
    assert.deepEqual(findActiveMentionTrigger("请帮忙 @dev1", 9), { start: 4, end: 9, sigil: "@", query: "dev1" });
    assert.equal(findActiveMentionTrigger("mail@dev.com", 12), null);
    assert.equal(findActiveMentionTrigger("@小 ", 3), null);
    assert.equal(findActiveMentionTrigger("@小:", 3), null);
    assert.equal(findActiveMentionTrigger("@小：", 3), null);
    assert.equal(findActiveMentionTrigger("/done #1", 8, false), null);
    assert.deepEqual(findActiveMentionTrigger("/done #1", 8, true), { start: 6, end: 8, sigil: "#", query: "1" });
  });

  it("strips @query cleanly and collapses duplicate adjacent spaces", () => {
    assert.deepEqual(stripMentionTrigger("@小 请看下这个", { start: 0, end: 2 }), { text: "请看下这个", caret: 0 });
    assert.deepEqual(stripMentionTrigger("请 @小 看下", { start: 2, end: 4 }), { text: "请 看下", caret: 2 });
    assert.deepEqual(stripMentionTrigger("先给 @a 再找 @小", { start: 9, end: 11 }), { text: "先给 @a 再找 ", caret: 9 });
  });

  it("replaces @/# trigger cleanly for command and reference insertions", () => {
    assert.deepEqual(replaceMentionTrigger("/done #1", { start: 6, end: 8 }, "#step-1"), { text: "/done #step-1 ", caret: 14 });
    assert.deepEqual(replaceMentionTrigger("看 @t   后续", { start: 2, end: 4 }, "#1（修单测）"), { text: "看 #1（修单测） 后续", caret: 10 });
  });
});

describe("Batch B snapshot, delivery filters, uncertain retry guard & clock (#B1 #B2 #B6 #B9)", () => {
  it("separates continued-message grouping across member rename, identity fallback, or engine switch", () => {
    const a = messageSenderKey({ from: "dev", xAuthorSnapshot: { name: "Engine A", targetId: "claude-code" } });
    const b = messageSenderKey({ from: "dev", xAuthorSnapshot: { name: "Engine B", targetId: "codex" } });
    assert.notEqual(a, b);
    // Same display name & same target engine, different covering identity -> must not collapse avatar bar
    const sameNameOrig = messageSenderKey({
      from: "dev",
      xAuthorSnapshot: { name: "工程师", identity: "neko", targetId: "antigravity-cli" },
    });
    const sameNameFallback = messageSenderKey({
      from: "dev",
      xAuthorSnapshot: { name: "工程师", identity: "whale", targetId: "antigravity-cli" },
    });
    assert.notEqual(sameNameOrig, sameNameFallback);
    // Group secretary messages with same secretary id but different snapshot identity/name must not collapse
    const secOrig = messageSenderKey({
      from: "secretary",
      xSecretary: { id: "sec-1", name: "秘书猫猫", identity: "neko" },
    });
    const secFallback = messageSenderKey({
      from: "secretary",
      xSecretary: { id: "sec-1", name: "秘书大肥鱼", identity: "whale" },
    });
    const secSame = messageSenderKey({
      from: "secretary",
      xSecretary: { id: "sec-1", name: "秘书猫猫", identity: "neko" },
    });
    assert.notEqual(secOrig, secFallback);
    assert.equal(secOrig, secSame);
    assert.equal(authorSnapshotEngineTag("前端研发", { targetId: "claude-code" }), "claude-code");
    assert.equal(authorSnapshotEngineTag("Claude Code", { targetId: "claude-code" }), null);
  });

  it("identifies uncertain deliveries for xTurnId, legacy steer unconfirmed, and Turn interrupted.", () => {
    assert.equal(isUncertainDelivery({ xTurnId: "turn-1", reason: "TIMEOUT" }), true);
    assert.equal(isUncertainDelivery({ reason: "STEER_BRIDGE_UNCONFIRMED: 无法确认送达" }), true);
    assert.equal(isUncertainDelivery({ reason: "Turn interrupted." }), true);
    assert.equal(isUncertainDelivery({ reason: "CONNECTION_REFUSED" }), false);
    assert.equal(deliveryResendButtonLabel(true), "核实后重发…");
    assert.equal(deliveryResendButtonLabel(false), "重新发送…");
  });

  it("hides both IDLE_REMINDER_CANCELLED and legacy Chinese cancel reason", () => {
    assert.equal(HIDDEN_DELIVERY_REASONS.has("IDLE_REMINDER_CANCELLED"), true);
    assert.equal(HIDDEN_DELIVERY_REASONS.has("空闲周期已结束，提醒取消。"), true);
    assert.equal(NON_RETRYABLE_DELIVERY_REASONS.has("MEMBER_DISABLED"), true);
    assert.equal(NON_RETRYABLE_DELIVERY_REASONS.has("STEER_UNSUPPORTED"), true);
  });
});

describe("formatWrittenError (#B8)", () => {
  it("humanizes WORKSPACE_NOT_FOUND registration mismatch without echoing host paths", () => {
    const err = {
      code: "NOT_FOUND",
      message: "Workspace registration does not match at /Users/secret/private-dir/.hikoo/workspace.json",
      details: { code: "WORKSPACE_NOT_FOUND" },
    };
    const msg = formatWrittenError(err);
    assert.match(msg, /登记记录不一致/);
    assert.equal(msg.includes("/Users/secret"), false);
  });

  it("humanizes written-specific codes and raw backend errors", () => {
    assert.match(formatWrittenError({ code: "FAILED_PRECONDITION", message: "quota", details: { code: "QUOTA_EXHAUSTED" } }), /额度已耗尽/);
    assert.match(formatWrittenError({ code: "FAILED_PRECONDITION", message: "confirm", details: { code: "RESEND_CONFIRMATION_REQUIRED" } }), /送达状态不明/);
    assert.match(formatWrittenError(new Error("Workspace already contains a project group.")), /已绑定其他项目组/);
    assert.match(formatWrittenError("VortexError: Workspace registration does not match."), /登记记录不一致/);
    assert.equal(formatWrittenError("VortexError: Workspace registration does not match.").includes("Workspace registration"), false);
  });

  it("localizes resource ID rules and reserved member names in both locales", () => {
    const resourceErrors = [
      new Error("Invalid resource ID."),
      new Error("Invalid resource ID: foo_bar"),
      { code: "INVALID_ARGUMENT", details: { issues: [{ path: ["memberId"], message: "Invalid Hikoo resource ID." }] } },
      { code: "INVALID_ARGUMENT", message: "Invalid local adapter ID." },
    ];
    const reservedError = { code: "INVALID_ARGUMENT", message: "Member IDs user, system and secretary are reserved." };
    const previousLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      for (const error of resourceErrors) {
        const message = formatWrittenError(error);
        assert.match(message, /小写字母、数字和连字符.*1–64.*系统保留名/);
        assert.doesNotMatch(message, /下划线|foo_bar|Invalid .* ID/i);
      }
      const reservedZh = formatWrittenError(reservedError);
      assert.match(reservedZh, /成员 ID.*保留名.*user、system、secretary/);
      assert.doesNotMatch(reservedZh, /下划线/);

      i18n.set("en");
      for (const error of resourceErrors) {
        const message = formatWrittenError(error);
        assert.match(message, /1–64 lowercase letters, digits, or hyphens.*no underscores or reserved names/i);
        assert.doesNotMatch(message, /[\u4e00-\u9fff]|foo_bar/);
      }
      const reservedEn = formatWrittenError(reservedError);
      assert.match(reservedEn, /Member ID.*reserved names.*user, system, secretary/i);
      assert.doesNotMatch(reservedEn, /[\u4e00-\u9fff]/);

      for (const [key, fallback] of [
        ["written.groups.err.nameRequired", "请填写项目组名称。"],
        ["written.groups.err.workspaceRequired", "请先选择目标工作区或点击「+ 新建工作区」就地创建。"],
        ["written.groups.field.workspaceSelect", "所属工作区"],
        ["written.groups.source.blank", "空白新建"],
        ["written.sec.err.nameRequired", "请先选择身份或填写秘书名称。"],
        ["written.sec.err.identityRequired", "启用秘书前请先选择一个默认或自定义身份。"],
        ["written.sec.field.name", "秘书名称"],
      ] as const) {
        const enText = trWritten(key, fallback);
        assert.ok(enText.length > 0 && enText !== fallback);
        assert.doesNotMatch(enText, /[\u4e00-\u9fff]/);
      }
      i18n.set("zh-CN");
      assert.equal(trWritten("written.groups.err.nameRequired", ""), "请填写项目组名称。");
      assert.equal(trWritten("written.sec.err.nameRequired", ""), "请先选择身份或填写秘书名称。");
    } finally {
      i18n.set(previousLocale);
    }
  });
});

describe("reconcileSavedDraft (#B7 in-flight list/modal race)", () => {
  const eq = (a: { id: string; disabled: boolean }[], b: { id: string; disabled: boolean }[]) =>
    a.length === b.length && a.every((x, i) => x.id === b[i].id && x.disabled === b[i].disabled);

  it("applies saved response when draft stayed equal to submission base (list or modal direct-save)", () => {
    const base = [{ id: "dev", disabled: false }];
    const modalSaved = [{ id: "dev", disabled: true }];
    assert.deepEqual(reconcileSavedDraft(base, base, modalSaved, eq), modalSaved);
  });

  it("preserves newer in-flight draft edits instead of overwriting with stale save response", () => {
    const submittedDisabled = [{ id: "dev", disabled: true }];
    const inFlightReEnabled = [{ id: "dev", disabled: false }];
    assert.deepEqual(reconcileSavedDraft(inFlightReEnabled, submittedDisabled, submittedDisabled, eq), inFlightReEnabled);
  });
});

describe("W5-B LOGIN_REQUIRED detection and direct-failure Toast humanization (#5)", () => {
  it("detects LOGIN_REQUIRED from structured details.code even after Chinese translation", () => {
    const err = {
      code: "FAILED_PRECONDITION",
      message: "Account authentication required.",
      details: { code: "LOGIN_REQUIRED" },
    };
    const translated = formatWrittenError(err);
    assert.doesNotMatch(translated, /LOGIN_REQUIRED|Log in with the CLI/i);
    assert.equal(isLoginRequiredError(err), true);
    assert.equal(isLoginRequiredError({ cause: err }), true);
    assert.equal(isLoginRequiredError(new Error("Please Log in with the CLI first.")), true);
    assert.equal(isLoginRequiredError({ code: "FAILED_PRECONDITION", details: { code: "HARNESS_UNAVAILABLE" } }), false);
    assert.equal(isLoginRequiredError(null), false);
  });

  it("formats direct-failure Toast with member display name and humanized Chinese reason", () => {
    const names = new Map([["sol1", "索尔"]]);
    const resolve = (_ws: string | undefined, id: string) => names.get(id);

    const toast = formatDirectFailureToast(
      { workspaceId: "ws-1", memberId: "sol1", outcome: "not-sent", error: "Member did not accept the message." },
      resolve,
    );
    assert.ok(toast);
    assert.match(toast, /单独发给成员「索尔」的消息未送达/);
    assert.doesNotMatch(toast, /sol1|Member did not accept/);
    assert.match(toast, /成员暂未接收该消息/);

    const withDirectName = formatDirectFailureToast({
      workspaceId: "ws-1",
      memberId: "sol1",
      memberName: "索尔（后端）",
      outcome: "unverified",
      error: "TIMEOUT",
    });
    assert.ok(withDirectName);
    assert.match(withDirectName, /单独发给成员「索尔（后端）」的消息状态待核实/);
    assert.match(withDirectName, /超时/);
    assert.doesNotMatch(withDirectName, /TIMEOUT/);

    const interrupted = formatDirectFailureToast(
      { workspaceId: "ws-1", memberId: "sol1", outcome: "follow-up-failed", error: "Turn interrupted." },
      resolve,
    );
    assert.ok(interrupted);
    assert.match(interrupted, /单独发给成员「索尔」的消息已收到，但回复中断/);
    assert.doesNotMatch(interrupted, /未送达|Turn interrupted/);

    const withoutName = formatDirectFailureToast({
      workspaceId: "ws-unknown",
      memberId: "mem_internal_id",
      error: "Some raw upstream exception",
    });
    assert.ok(withoutName);
    assert.match(withoutName, /单独发给该成员的消息状态待核实/);
    assert.doesNotMatch(withoutName, /mem_internal_id|upstream exception/);

    assert.match(formatDirectFailureReason({ error: "LOGIN_REQUIRED" }), /登录认证/);
    assert.match(formatDirectFailureReason({ error: "消息没发出，因为 Antigravity 客户端还没打开。" }), /Antigravity 客户端还没打开/);
    assert.doesNotMatch(formatDirectFailureReason({ error: "发送失败（INTERNAL · 500）" }), /INTERNAL/);
    assert.equal(formatDirectFailureToast({ workspaceId: "ws-1", memberId: "sol1", error: "   " }, resolve), null);
  });

  it("aligns uncertain failed deliveries across badge, friendly reason, and confirm-resend button (#W5-B delta #1)", () => {
    const empty = new Set<string>();
    const legacyUncertain = { status: "failed", to: "worker", xTurnId: "turn-9", reason: "TIMEOUT: 无法确认送达" };
    assert.equal(isUncertainDelivery(legacyUncertain), true);
    const info = resolveDeliveryStatusInfo(legacyUncertain, "worker", empty, empty);
    assert.deepEqual(info, {
      tone: "waiting",
      label: "worker 待核实",
      canResend: false,
    });
    assert.equal(canConfirmResendDelivery(legacyUncertain, undefined, info.canResend), true);
    assert.equal(canConfirmResendDelivery(legacyUncertain, "steer", info.canResend), false);
    assert.equal(deliveryResendButtonLabel(true), "核实后重发…");
    const reasonText = formatFriendlyDeliveryReason(legacyUncertain.reason, true);
    assert.match(reasonText, /无法确认是否已送达.*核实/);
    assert.doesNotMatch(reasonText, /TIMEOUT/);
    assert.doesNotMatch(formatFriendlyDeliveryReason("TIMEOUT", true), /TIMEOUT/);

    const unverifiedSteer = { status: "unverified", to: "worker", reason: "STEER_UNVERIFIED" };
    const unverifiedInfo = resolveDeliveryStatusInfo(unverifiedSteer, "worker", empty, empty);
    assert.equal(unverifiedInfo.canResend, true);
    assert.equal(canConfirmResendDelivery(unverifiedSteer, "steer", unverifiedInfo.canResend), true);

    const confirmedNotSent = { status: "failed", to: "worker", reason: "CONNECTION_REFUSED" };
    assert.equal(isUncertainDelivery(confirmedNotSent), false);
    assert.deepEqual(resolveDeliveryStatusInfo(confirmedNotSent, "worker", empty, empty), {
      tone: "error",
      label: "worker 未送达",
      canResend: false,
    });
  });

  it("maps direct failure outcome to notice tone/title and hides blind retry unless not-sent (#W5-B delta #2)", () => {
    const notSent = resolveDirectFailurePresentation("not-sent");
    assert.equal(notSent.tone, "error");
    assert.equal(notSent.title, "单独发送未送达");
    assert.equal(notSent.allowRetry, true);

    const unverified = resolveDirectFailurePresentation("unverified");
    assert.equal(unverified.tone, "warn");
    assert.equal(unverified.title, "单独发送状态待核实");
    assert.equal(unverified.allowRetry, false);

    const interrupted = resolveDirectFailurePresentation("follow-up-failed");
    assert.equal(interrupted.tone, "warn");
    assert.equal(interrupted.title, "消息已送达，回复中断");
    assert.equal(interrupted.allowRetry, false);
    assert.ok(interrupted.guidance && /查看/.test(interrupted.guidance));

    const missing = resolveDirectFailurePresentation(undefined);
    assert.equal(missing.tone, "warn");
    assert.equal(missing.allowRetry, false);
  });

  it("normalizes members.context readback direct failures so reopen/merge stays Chinese (#W5-B delta #3)", () => {
    const liveItem = normalizeDirectFailure({
      messageId: "msg-42",
      error: "Member did not accept the message.",
      ts: "2026-12-06T20:00:00.000Z",
      outcome: "not-sent" as const,
    });
    assert.match(liveItem.error, /成员暂未接收该消息/);
    assert.doesNotMatch(liveItem.error, /Member did not accept/);

    const reopenedRaw: Array<{ messageId: string; error: string; ts: string; outcome?: "not-sent" | "unverified" | "follow-up-failed" }> = [
      {
        messageId: "msg-42",
        error: "Member did not accept the message.",
        ts: "2026-12-06T20:00:00.000Z",
      },
    ];
    const merged = mergeNormalizedDirectFailures([liveItem], reopenedRaw);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.error, liveItem.error);
    assert.equal(merged[0]?.outcome, "not-sent");
    assert.doesNotMatch(merged[0]?.error ?? "", /Member did not accept/);
  });

  it("formats SANDBOX_WRITE_DENIED with path for group and direct failures (#143③, F4/F5/F9)", () => {
    const err = { code: "FORBIDDEN", message: "EPERM", details: { code: "SANDBOX_WRITE_DENIED", path: "/tmp/out.txt" } };
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zh = formatWrittenError(err);
      assert.match(zh, /\/tmp\/out\.txt/);
      assert.match(zh, /工作区设置/);
      assert.doesNotMatch(zh, /EPERM|写边界沙箱/);

      const directZh = formatDirectFailureReason({
        error: "EPERM",
        details: { code: "SANDBOX_WRITE_DENIED", path: "/tmp/out.txt" },
      });
      assert.equal(directZh, zh);

      i18n.set("en");
      const en = formatWrittenError(err);
      assert.match(en, /\/tmp\/out\.txt/);
      assert.match(en, /Workspace Settings/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("treats ready native default harness in fallback chain as usable for secretary setup (F7)", () => {
    const identities = [
      { id: "identity:pending-main", ref: { identity: "pending-main" }, name: "待配主身份", pendingSetup: true, issues: [] },
      { id: "harness:codex-cli", ref: { harness: "codex-cli" }, name: "Codex · 本机原生", default: true, harnessId: "codex-cli", targetId: "codex-cli", issues: [] },
      { id: "harness:cursor-desktop", ref: { harness: "cursor-desktop" }, name: "Cursor · 本机原生", default: true, harnessId: "cursor-desktop", targetId: "cursor-desktop", issues: [] },
    ];
    const caps = {
      "codex-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
      "cursor-desktop": { mcp: true, skills: true, modelOverride: false, dispatchOnly: true },
    };
    const withDispatchOnly = inspectSecretarySetup(
      { identity: "pending-main", fallbackIdentities: ["cursor-desktop"] },
      identities,
      caps,
    );
    assert.equal(withDispatchOnly.hasUsableFallback, undefined);

    const withNativeInteractive = inspectSecretarySetup(
      { identity: "pending-main", fallbackIdentities: ["cursor-desktop", "codex-cli"] },
      identities,
      caps,
    );
    assert.equal(withNativeInteractive.hasUsableFallback, true);
    assert.equal(withNativeInteractive.usableFallbackId, "codex-cli");
  });

  it("aligns scoped secretary permission domains with backend (#144)", () => {
    assert.equal(SCOPED_SECRETARY_DOMAINS.includes("workspaceAndRepos"), true);
    assert.equal(SCOPED_SECRETARY_DOMAINS.includes("aiInfraAndTooling"), true);
    assert.equal(SCOPED_SECRETARY_DOMAINS.includes("channelsAndPlugins"), false);
    assert.deepEqual(CHIEF_ONLY_SECRETARY_DOMAINS, ["channelsAndPlugins"]);
  });

  it("tracks per-secretary rotating state independently across view switches (C1)", () => {
    clearSecretarySnapshots();
    let notifications = 0;
    const unsub = subscribeSecretaryRotating(() => {
      notifications += 1;
    });
    try {
      assert.equal(isSecretaryRotating("sec-a"), false);
      setSecretaryRotating("sec-a", true);
      assert.equal(isSecretaryRotating("sec-a"), true);
      assert.equal(isSecretaryRotating("sec-b"), false);
      assert.equal(notifications, 1);

      setSecretaryRotating("sec-a", false);
      assert.equal(isSecretaryRotating("sec-a"), false);
      assert.equal(notifications, 2);
    } finally {
      unsub();
      clearSecretarySnapshots();
    }
  });
});
