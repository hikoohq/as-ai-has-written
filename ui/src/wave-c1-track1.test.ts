import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { readBusySendMode, resolveBusySendControls } from "./busy-send-mode.js";
import {
  buildInlineMentionTargets,
  findInlineMentionMatches,
  formatMentionsToDisplayNames,
  normalizeBacktickMentionsInMarkdown,
} from "./chat-mentions.js";
import {
  isLiveTurnCausallyReady,
  resolveSequencedLiveTurnIndex,
} from "./live-turn-anchor.js";
import {
  canDirectSteerGroupTarget,
  classifyGroupSteerReceipt,
  computeSelectionBarPosition,
  formatCreateGroupFeedback,
  isTouchingChatBottom,
  mergeChatEventsBySeq,
  NEAR_BOTTOM_PX,
  resolveMentionMemberLabel,
  TOUCH_BOTTOM_PX,
} from "./chat-ux-helpers.js";
import {
  buildMemberFallbackChainSummary,
  reconcileMemberModalEdit,
  resolvePrimaryIdentityCandidate,
  resolvePrimaryIdentityRef,
  type ReconcileMemberDraftLike,
} from "./member-fallback.js";
import { inspectMemberSeatSetup } from "./pending-setup.js";
import { formatMemberQuotaPill, formatQuotaTelemetrySnippet } from "./quota-alert-model.js";
import { resolveMentionPickerData } from "./secretary-archived-filter.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";

const UI_SRC_DIR = resolve(process.cwd(), "ui/src");
const readUi = (rel: string) => readFileSync(resolve(UI_SRC_DIR, rel), "utf8");

describe("Wave C1 Track 1: Member list persistent quota pill (no permission badges)", () => {
  it("formats ok percentage, ok balance, low/exhausted alerts, and returns null for unsupported/empty", () => {
    const baseQuota = { source: "adapter-query" as const, checkedAt: "2026-12-21T10:00:00Z" };
    const okPct: UnifiedQuotaSnapshot = {
      ...baseQuota,
      scope: "account",
      scopeId: "acc-1",
      state: "ok",
      windows: [{ key: "5h", label: "5h", usedPercent: 18, resetsAt: "2026-12-21T12:00:00Z" }],
    };
    const okPill = formatMemberQuotaPill(okPct, null, Date.parse("2026-12-21T10:00:00Z"));
    assert.ok(okPill);
    assert.equal(okPill.level, "ok");
    assert.match(okPill.compactLabel, /82%/);
    assert.match(okPill.tooltip, /82%/);

    const okBalance: UnifiedQuotaSnapshot = {
      ...baseQuota,
      scope: "gateway",
      scopeId: "gw-1",
      state: "ok",
      remaining: 12.5,
      unit: "usd",
    };
    const balPill = formatMemberQuotaPill(okBalance);
    assert.ok(balPill);
    assert.equal(balPill.level, "ok");
    assert.match(balPill.compactLabel, /\$12\.50/);

    const lowSnap: UnifiedQuotaSnapshot = {
      ...baseQuota,
      scope: "account",
      scopeId: "acc-1",
      state: "low",
      windows: [{ key: "5h", label: "5h", usedPercent: 92 }],
    };
    const lowPill = formatMemberQuotaPill(lowSnap);
    assert.ok(lowPill);
    assert.equal(lowPill.level, "low");

    const exhaustedSnap: UnifiedQuotaSnapshot = {
      ...baseQuota,
      scope: "account",
      scopeId: "acc-1",
      state: "exhausted",
      windows: [{ key: "5h", label: "5h", usedPercent: 100 }],
    };
    const exPill = formatMemberQuotaPill(exhaustedSnap);
    assert.ok(exPill);
    assert.equal(exPill.level, "exhausted");

    assert.equal(formatMemberQuotaPill({ ...baseQuota, scope: "harness", scopeId: "h1", state: "unsupported" }), null);
    assert.equal(formatMemberQuotaPill({ ...baseQuota, scope: "harness", scopeId: "h1", state: "unknown" }), null);
    assert.equal(formatMemberQuotaPill(null), null);
  });

  it("keeps pill and tooltip consistent on multi-window snapshots and renders window-only absolute remaining (#13)", () => {
    const baseQuota = { source: "adapter-query" as const, checkedAt: "2026-12-21T10:00:00Z" };
    const multiWin: UnifiedQuotaSnapshot = {
      ...baseQuota,
      scope: "harness",
      scopeId: "claude-code-cli",
      state: "ok",
      remaining: 82,
      limit: 100,
      unit: "percent",
      windows: [
        { key: "5h", label: "5小时窗口", usedPercent: 18, resetsAt: "2026-12-21T13:00:00Z" },
        { key: "7d", label: "7天窗口", usedPercent: 32, resetsAt: "2026-12-25T10:00:00Z" },
      ],
    };
    const pill = formatMemberQuotaPill(multiWin, null, Date.parse("2026-12-21T10:00:00Z"));
    assert.ok(pill);
    assert.match(pill.compactLabel, /68%/);
    assert.equal(pill.tooltip.includes("剩余 82%"), false);

    const windowAbsOnly: UnifiedQuotaSnapshot = {
      ...baseQuota,
      scope: "account",
      scopeId: "acc-req",
      state: "ok",
      windows: [{ key: "5h", label: "5h", remaining: 12, unit: "requests" }],
    };
    const absPill = formatMemberQuotaPill(windowAbsOnly);
    assert.ok(absPill);
    assert.equal(absPill.level, "ok");
    assert.match(absPill.compactLabel, /12/);
    const absSnippet = formatQuotaTelemetrySnippet(windowAbsOnly);
    assert.ok(absSnippet);
    assert.match(absSnippet.inlineValue, /12/);
  });

  it("removes permissionMode badge from MembersPane and enables persistent alwaysShow quota pill", () => {
    const src = readUi("MembersPane.tsx");
    assert.equal(src.includes("written-mcompact-perm"), false);
    assert.equal(src.includes("permissionModeBadgeLabel"), false);
    assert.equal(src.includes("alwaysShow"), true);
  });
});

describe("Wave C1 Track 1: Role-first config, chained tier cards & stateless memoryMode", () => {
  it("reconciles memoryMode cleanly across non-overlapping and conflicting edits", () => {
    const base: ReconcileMemberDraftLike = {
      key: "k1",
      id: "bull-reviewer",
      name: "多头审查",
      identityRef: "identity:dragon",
      fallbackIdentities: ["neko"],
      memoryMode: undefined,
      role: "审查",
      instructions: "",
      tools: [],
      cwd: "",
    };
    const live = { ...base, role: "独立审查" };
    const draft = { ...base, memoryMode: "stateless" as const };
    const res = reconcileMemberModalEdit([live], base, draft);
    assert.equal(res.status, "ok");
    if (res.status === "ok") {
      assert.equal(res.merged.memoryMode, "stateless");
      assert.equal(res.merged.role, "独立审查");
    }

    const revert = reconcileMemberModalEdit([{ ...base, memoryMode: "stateless" }], { ...base, memoryMode: "stateless" }, { ...base, memoryMode: undefined });
    assert.equal(revert.status, "ok");
    if (revert.status === "ok") {
      assert.equal(revert.merged.memoryMode, undefined);
      // Applying patch onto an existing stateless draft must clear memoryMode cleanly (#7)
      const existingStateless = { ...base, memoryMode: "stateless" as const };
      const patched = {
        ...existingStateless,
        ...revert.merged,
        memoryMode: revert.merged.memoryMode === "stateless" ? "stateless" : undefined,
      };
      if (patched.memoryMode !== "stateless") delete patched.memoryMode;
      assert.equal(patched.memoryMode, undefined);
      assert.equal(Object.hasOwn(patched, "memoryMode"), false);
    }
  });

  it("uses original primary identity or default harness on fallback primary card while backup is covering (#10)", () => {
    const identities = [
      { id: "identity:a", ref: { identity: "a" }, name: "主中肥鱼", default: false, harnessId: "claude-code-cli", targetId: "claude-code-cli" },
      { id: "identity:b", ref: { identity: "b" }, name: "替补大龙女", default: false, harnessId: "codex-cli", targetId: "codex-cli" },
      { id: "harness:codex-cli", ref: { harness: "codex-cli" }, name: "Codex 默认引擎", default: true, harnessId: "codex-cli", targetId: "codex-cli" },
    ];
    // Original named primary A, currently covering with backup B
    assert.equal(
      resolvePrimaryIdentityRef({ identityRef: "identity:b", fallbackOrigin: { identity: "a" } }),
      "identity:a",
    );
    assert.equal(
      resolvePrimaryIdentityCandidate({ identityRef: "identity:b", fallbackOrigin: { identity: "a" }, identities })?.name,
      "主中肥鱼",
    );
    // Original default harness C, currently covering with backup B
    assert.equal(
      resolvePrimaryIdentityRef({ identityRef: "identity:b", fallbackOrigin: { harness: "codex-cli" } }),
      "harness:codex-cli",
    );
    const harnessSummary = buildMemberFallbackChainSummary({
      identityRef: "identity:b",
      fallbackOrigin: { harness: "codex-cli" },
      fallbackIdentities: ["b"],
      identities,
    });
    assert.equal(harnessSummary.primary.id, "codex-cli");
    assert.equal(harnessSummary.primary.displayName, "Codex 默认引擎");
    assert.equal(harnessSummary.fallbacks[0]?.active, true);
  });

  it("renders role-first layout with chained tier cards in GroupMemberFields and MemberFallbackChainField", () => {
    const memberFieldsSrc = readUi("GroupMemberFields.tsx");
    const chainSrc = readUi("MemberFallbackChainField.tsx");
    assert.equal(memberFieldsSrc.includes('data-role-first-layout="true"'), true);
    assert.equal(memberFieldsSrc.includes('data-member-modal-section="role"'), true);
    assert.equal(memberFieldsSrc.includes('data-member-modal-section="tier"'), true);
    assert.equal(memberFieldsSrc.includes("memoryMode"), true);
    assert.equal(chainSrc.includes('data-tier-cards="true"'), true);
    assert.equal(chainSrc.includes('data-tier-role="primary"'), true);
  });
});

describe("Wave C1 Track 1: Busy send mode preference helper & control resolution", () => {
  it("reads busySendMode narrowly with safe fallback to queue", () => {
    assert.equal(readBusySendMode(undefined), "queue");
    assert.equal(readBusySendMode({}), "queue");
    assert.equal(readBusySendMode({ busySendMode: "invalid" }), "queue");
    assert.equal(readBusySendMode({ busySendMode: "queue" }), "queue");
    assert.equal(readBusySendMode({ busySendMode: "steer" }), "steer");
    assert.equal(readBusySendMode({ busySendMode: "interrupt" }), "interrupt");
  });

  it("resolves primary & quick alternate actions accurately across engine capabilities", () => {
    assert.deepEqual(
      resolveBusySendControls({ busy: false, preferredMode: "steer", canSteer: true, canInterrupt: true }),
      { busy: false, primaryMode: "queue", secondaryModes: [], degradedFromPreferred: false },
    );

    // Default queue + steer-capable engine -> primary queue, alt steer
    assert.deepEqual(
      resolveBusySendControls({ busy: true, preferredMode: "queue", canSteer: true, canInterrupt: true }),
      { busy: true, primaryMode: "queue", secondaryModes: ["steer"], degradedFromPreferred: false },
    );

    // Default queue + non-steer interrupt-capable engine (e.g. Antigravity) -> primary queue, alt interrupt
    assert.deepEqual(
      resolveBusySendControls({ busy: true, preferredMode: "queue", canSteer: false, canInterrupt: true }),
      { busy: true, primaryMode: "queue", secondaryModes: ["interrupt"], degradedFromPreferred: false },
    );

    // Preferred steer on non-steer engine -> degrades to queue + alt interrupt
    assert.deepEqual(
      resolveBusySendControls({ busy: true, preferredMode: "steer", canSteer: false, canInterrupt: true }),
      { busy: true, primaryMode: "queue", secondaryModes: ["interrupt"], degradedFromPreferred: true },
    );

    // Preferred interrupt on interrupt-capable engine -> primary interrupt + alt queue
    assert.deepEqual(
      resolveBusySendControls({ busy: true, preferredMode: "interrupt", canSteer: false, canInterrupt: true }),
      { busy: true, primaryMode: "interrupt", secondaryModes: ["queue"], degradedFromPreferred: false },
    );
  });

  it("classifies group steer receipts truthfully and restricts direct steer to sole busy target without reply (#3/#4/#5)", () => {
    assert.equal(classifyGroupSteerReceipt({ status: "delivered" }), "steered");
    assert.equal(classifyGroupSteerReceipt({ status: "unverified", reason: "STEER_SENDING" }), "submitting");
    assert.equal(classifyGroupSteerReceipt({ status: "unverified", reason: "STEER_UNVERIFIED" }), "unverified");
    assert.equal(classifyGroupSteerReceipt({ status: "queued" }), "queued");

    // Sole busy steer-capable target with no reply/parts/quotes/attachments -> allowed
    assert.equal(
      canDirectSteerGroupTarget({
        effectiveTargetIds: ["a"],
        busyTargetIds: ["a"],
        hasReplyTarget: false,
        hasParts: false,
        hasQuotes: false,
        hasAttachments: false,
        targetSupportsSteer: true,
      }),
      true,
    );
    // Multi-recipient (A busy + B idle) -> must NOT drop B via single-member steer
    assert.equal(
      canDirectSteerGroupTarget({
        effectiveTargetIds: ["a", "b"],
        busyTargetIds: ["a"],
        hasReplyTarget: false,
        hasParts: false,
        hasQuotes: false,
        hasAttachments: false,
        targetSupportsSteer: true,
      }),
      false,
    );
    // Reply target present -> must NOT drop replyTo / secretary callback
    assert.equal(
      canDirectSteerGroupTarget({
        effectiveTargetIds: ["a"],
        busyTargetIds: ["a"],
        hasReplyTarget: true,
        hasParts: false,
        hasQuotes: false,
        hasAttachments: false,
        targetSupportsSteer: true,
      }),
      false,
    );

    // #5: send return merges 12/13 without advancing cursor, then incremental afterSeq=10 inserts missing 11 cleanly
    const afterSync10 = [{ seq: 10, label: "m10" }];
    const afterSend = mergeChatEventsBySeq(afterSync10, [
      { seq: 12, label: "m12" },
      { seq: 13, label: "d13-sending" },
    ]);
    assert.deepEqual(afterSend.events.map((e) => e.seq), [10, 12, 13]);
    const afterIncremental = mergeChatEventsBySeq(afterSend.events, [
      { seq: 11, label: "m11-other" },
      { seq: 12, label: "m12" },
      { seq: 13, label: "d13-delivered" },
    ]);
    assert.deepEqual(afterIncremental.events.map((e) => `${e.seq}:${e.label}`), [
      "10:m10",
      "11:m11-other",
      "12:m12",
      "13:d13-delivered",
    ]);
  });
});

describe("Wave C1 Track 1: Causal order guardrail (send -> persisted -> liveTurn)", () => {
  type Row = { id: string; seq: number; anchorSeq?: number };
  const info = (r: Row) => ({ maxSeq: r.seq, anchorSeq: r.anchorSeq, ids: [r.id] });

  it("blocks liveTurn from rendering before its triggering message lands in the list", () => {
    const existing: Row[] = [
      { id: "m1", seq: 1 },
      { id: "m2", seq: 2 },
    ];
    // Triggered by seq=3 which has not arrived yet -> must return -1
    assert.equal(
      resolveSequencedLiveTurnIndex(existing, { messageId: "m3", anchorSeq: 3, parts: [] }, info),
      -1,
    );
    // Stream event arrived with messageId="m3" (no anchorSeq yet) before persisted message landed -> must return -1
    assert.equal(
      resolveSequencedLiveTurnIndex(existing, { messageId: "m3", parts: [] }, info),
      -1,
    );
    // Generic pending placeholder while submission is still in flight -> must return -1
    assert.equal(
      resolveSequencedLiveTurnIndex(existing, { messageId: "pending", parts: [] }, info, { submitting: true }),
      -1,
    );
    // Empty timeline with unlanded anchor -> must return -1
    assert.equal(
      isLiveTurnCausallyReady([], { messageId: "m1", anchorSeq: 1, parts: [] }, info),
      false,
    );

    // Once m3 (seq=3) lands in list, liveTurn immediately anchors right after m3 (index 3)
    const afterLand: Row[] = [...existing, { id: "m3", seq: 3 }];
    assert.equal(
      resolveSequencedLiveTurnIndex(afterLand, { messageId: "m3", anchorSeq: 3, parts: [] }, info),
      3,
    );
    assert.equal(
      resolveSequencedLiveTurnIndex(afterLand, { messageId: "m3", parts: [] }, info),
      3,
    );
  });

  it("allows liveTurn when trigger message is persisted in allMessages even if hidden by system-notice filter", () => {
    const visible: Row[] = [{ id: "m1", seq: 1 }];
    assert.equal(
      resolveSequencedLiveTurnIndex(visible, { messageId: "sys2", anchorSeq: 2, anchorMessageId: "sys2", parts: [] }, info, {
        allPersistedEntries: [
          { seq: 1, id: "m1" },
          { seq: 2, id: "sys2" },
        ],
      }),
      1,
    );
  });

  it("verifies in-window anchorSeq + anchorMessageId and blocks unanchored pending when no active run (#6)", () => {
    const gapped: Row[] = [
      { id: "a", seq: 1 },
      { id: "c", seq: 3 },
    ];
    // Missing seq=2 in [a/1, c/3] must return false / -1
    assert.equal(
      isLiveTurnCausallyReady(gapped, { messageId: "b", anchorSeq: 2, anchorMessageId: "b", parts: [] }, info),
      false,
    );
    assert.equal(
      resolveSequencedLiveTurnIndex(gapped, { messageId: "b", anchorSeq: 2, anchorMessageId: "b", parts: [] }, info),
      -1,
    );
    // Mismatched ID at existing seq=2 must return false
    const wrongId: Row[] = [
      { id: "a", seq: 1 },
      { id: "x", seq: 2 },
      { id: "c", seq: 3 },
    ];
    assert.equal(
      isLiveTurnCausallyReady(wrongId, { messageId: "b", anchorSeq: 2, anchorMessageId: "b", parts: [] }, info),
      false,
    );
    // Out-of-window anchorSeq < minWindowSeq respects hasMore boundary
    const laterPage: Row[] = [
      { id: "m5", seq: 5 },
      { id: "m6", seq: 6 },
    ];
    assert.equal(
      isLiveTurnCausallyReady(laterPage, { messageId: "m2", anchorSeq: 2, anchorMessageId: "m2", parts: [] }, info, { hasMore: true }),
      true,
    );
    assert.equal(
      isLiveTurnCausallyReady(laterPage, { messageId: "m2", anchorSeq: 2, anchorMessageId: "m2", parts: [] }, info, { hasMore: false }),
      false,
    );
    // Unanchored pending placeholder blocked when hasActiveRun is false (only queue/private command/history)
    assert.equal(
      isLiveTurnCausallyReady(gapped, { messageId: "pending", parts: [] }, info, { hasActiveRun: false }),
      false,
    );
    assert.equal(
      isLiveTurnCausallyReady(gapped, { messageId: "pending", parts: [] }, info, { hasActiveRun: true, submitting: false }),
      true,
    );
  });

  it("decouples sending from activeBusy and uses activeRunning for pending running card in SecretaryView", () => {
    const secViewSrc = readUi("SecretaryView.tsx");
    assert.equal(secViewSrc.includes("activeBusy={Boolean(session.busy) || sending}"), false);
    assert.equal(secViewSrc.includes("activeBusy={Boolean(session.busy)}"), true);
    assert.equal(secViewSrc.includes("activeRunning={Boolean(session.running ?? session.state === \"running\")}"), true);
  });
});

describe("Wave C1 Track 1: Unified Chinese display names for all @mention forms", () => {
  const memberNames = new Map<string, string>([
    ["backend", "方向1纯后端大龙女"],
    ["judge-a", "方向1常识裁判大肥鱼 A"],
    ["judge-b", "方向1常识裁判大肥鱼 B"],
    ["lead", "项目组负责中肥鱼"],
  ]);
  const targets = buildInlineMentionTargets({
    memberNames,
    primarySecretaryId: "neko-sec",
    secretaryNames: new Map([["neko-sec", "秘书猫猫"]]),
    secretaryFallback: "秘书",
  });

  it("matches slash-joined @judge-a/@judge-b without matching scoped npm paths", () => {
    const text = "请 @judge-a/@judge-b 复核 @hikoo-core/ai-law 契约";
    const spans = findInlineMentionMatches(text, targets);
    assert.deepEqual(
      spans.map((s) => `${s.token}->${s.label}`),
      ["judge-a->方向1常识裁判大肥鱼 A", "judge-b->方向1常识裁判大肥鱼 B"],
    );
  });

  it("normalizes mention-only backticks while keeping real code spans and fenced blocks untouched", () => {
    const md = [
      "请 `@backend` 和 `@judge-a/@judge-b` 确认，不要动 `git checkout @backend`。",
      "```bash",
      "echo `@backend`",
      "```",
    ].join("\n");
    const normalized = normalizeBacktickMentionsInMarkdown(md, targets);
    assert.equal(
      normalized,
      [
        "请 @backend 和 @judge-a/@judge-b 确认，不要动 `git checkout @backend`。",
        "```bash",
        "echo `@backend`",
        "```",
      ].join("\n"),
    );
  });

  it("translates plain text previews across plain, backtick, slash-joined, and secretary mentions while protecting real code (#12)", () => {
    const preview = formatMentionsToDisplayNames(
      [
        "交棒 `@backend` 与 @judge-a/@judge-b，抄送 @secretary 核查；保留 `git @backend --stat` 原样。",
        "```sh",
        "echo @backend @judge-a",
        "```",
      ].join("\n"),
      targets,
    );
    assert.equal(
      preview,
      [
        "交棒 @方向1纯后端大龙女 与 @方向1常识裁判大肥鱼 A/@方向1常识裁判大肥鱼 B，抄送 @秘书猫猫 核查；保留 `git @backend --stat` 原样。",
        "```sh",
        "echo @backend @judge-a",
        "```",
      ].join("\n"),
    );
  });
});

describe("Wave C1 Track 1: UX polish (4 kitten details & secretary states)", () => {
  it("never leaks raw {identity} placeholders in MentionPicker labels", () => {
    assert.equal(
      resolveMentionMemberLabel({ id: "dev", name: "研发{identity}", identity: "id-neko" }, [
        { ref: { identity: "id-neko" }, default: false, name: "猫猫", issues: [] },
      ]),
      "研发猫猫",
    );
    const stripped = resolveMentionMemberLabel({ id: "dev", name: "研发{identity}" }, []);
    assert.equal(stripped.includes("{identity}"), false);
    assert.equal(stripped, "研发");
  });

  it("hides scroll-to-bottom button immediately when touching bottom within TOUCH_BOTTOM_PX", () => {
    assert.equal(isTouchingChatBottom(0, false), true);
    assert.equal(isTouchingChatBottom(TOUCH_BOTTOM_PX, false), true);
    assert.equal(isTouchingChatBottom(TOUCH_BOTTOM_PX + 1, false), false);
    assert.equal(isTouchingChatBottom(NEAR_BOTTOM_PX, true), true);
    assert.equal(isTouchingChatBottom(NEAR_BOTTOM_PX + 1, true), false);
  });

  it("repositions SelectionQuoteBar away from colliding message action bar", () => {
    const selRect = { left: 400, top: 120, right: 560, bottom: 140, width: 160 };
    const barSize = { width: 150, height: 34 };
    const viewport = { width: 1024, height: 768 };
    // Action bar sits right where the top selection toolbar wants to go (top=78..112, left=410..530)
    const actionBar = { left: 410, top: 78, right: 530, bottom: 112 };

    const placed = computeSelectionBarPosition(selRect, barSize, viewport, [actionBar]);
    assert.equal(placed.placement, "bottom");
    assert.ok(placed.top >= selRect.bottom);
  });

  it("verifies single primary login recovery action and dynamic @ placeholder when no managed groups", () => {
    const secViewSrc = readUi("SecretaryView.tsx");
    assert.equal(secViewSrc.includes("hasSessionError && !needsLogin"), true);
    assert.equal(secViewSrc.includes('data-sec-login-recovery="primary"'), true);

    const secCompSrc = readUi("SecretaryComposer.tsx");
    assert.equal(secCompSrc.includes("written.sec.composer.placeholderNoGroups"), true);
  });

  it("resolves {identity} templates in secretary mention picker, formats partial create-group feedback, and validates unconfigured default harness (#8/#9/#11/#14)", () => {
    const identities = [
      { id: "identity:id-codex", ref: { identity: "id-codex" }, default: false, name: "大龙女", issues: [] },
      {
        id: "harness:antigravity-cli",
        ref: { harness: "antigravity-cli" },
        default: true,
        name: "Antigravity CLI · 本机原生",
        harnessId: "antigravity-cli",
        issues: [{ code: "HARNESS_UNCONFIGURED", severity: "error" }],
      },
    ];
    // #11: secretary @ picker resolves full Chinese name and matches query by resolved identity name
    const picker = resolveMentionPickerData(
      [
        {
          workspaceId: "ws-1",
          groupName: "演示组",
          status: null,
          steps: [],
          members: [{ id: "backend", name: "方向1后端{identity}", identity: "id-codex" }],
        },
      ],
      "大龙女",
      undefined,
      identities,
    );
    assert.equal(picker.members.length, 1);
    assert.equal(picker.members[0]?.name, "方向1后端大龙女");

    // #8/#9: partial-success feedback preserves created workspace while surfacing initialTaskError / failedStarts / startDeferred
    const partial = formatCreateGroupFeedback({
      workspaceId: "ws-1",
      createdGroup: true,
      initialTaskError: "已达 30 项任务上限",
      failedStarts: [{ memberId: "lead", error: "未配置引擎" }],
    });
    assert.equal(partial.tone, "warn");
    assert.equal(partial.hasPartialIssue, true);
    assert.match(partial.text, /ws-1/);
    assert.match(partial.text, /30 项任务上限/);
    assert.match(partial.text, /未配置引擎/);

    const deferred = formatCreateGroupFeedback({ workspaceId: "ws-2", startDeferred: true });
    assert.equal(deferred.tone, "ok");
    assert.equal(deferred.hasPartialIssue, false);
    assert.match(deferred.text, /非活动状态/);

    // #14: default harness with error issue detected as pending setup, and HARNESS_UNCONFIGURED uses「身份」
    const setup = inspectMemberSeatSetup({ identityRef: "harness:antigravity-cli" }, identities);
    assert.equal(setup.pending, true);
    const harnessErrMsg =
      typeof WRITTEN_ERROR_OVERRIDES.HARNESS_UNCONFIGURED === "function"
        ? WRITTEN_ERROR_OVERRIDES.HARNESS_UNCONFIGURED({} as never)
        : String(WRITTEN_ERROR_OVERRIDES.HARNESS_UNCONFIGURED ?? "");
    assert.equal(harnessErrMsg.includes("「身份」"), true);
    assert.equal(harnessErrMsg.includes("「命途」"), false);
  });
});
