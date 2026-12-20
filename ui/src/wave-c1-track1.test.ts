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
  computeSelectionBarPosition,
  isTouchingChatBottom,
  NEAR_BOTTOM_PX,
  resolveMentionMemberLabel,
  TOUCH_BOTTOM_PX,
} from "./chat-ux-helpers.js";
import { reconcileMemberModalEdit, type ReconcileMemberDraftLike } from "./member-fallback.js";
import { formatMemberQuotaPill } from "./quota-alert-model.js";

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
    }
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
      resolveSequencedLiveTurnIndex(visible, { messageId: "sys2", anchorSeq: 2, parts: [] }, info, {
        allPersistedSeqs: [1, 2],
        allPersistedIds: new Set(["m1", "sys2"]),
      }),
      1,
    );
  });

  it("decouples sending from activeBusy in SecretaryView so submitting never draws a fake running card", () => {
    const secViewSrc = readUi("SecretaryView.tsx");
    assert.equal(secViewSrc.includes("activeBusy={Boolean(session.busy) || sending}"), false);
    assert.equal(secViewSrc.includes("activeBusy={Boolean(session.busy)}"), true);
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

  it("translates plain text previews across plain, backtick, slash-joined, and secretary mentions", () => {
    const preview = formatMentionsToDisplayNames(
      "交棒 `@backend` 与 @judge-a/@judge-b，抄送 @secretary 核查。",
      targets,
    );
    assert.equal(
      preview,
      "交棒 @方向1纯后端大龙女 与 @方向1常识裁判大肥鱼 A/@方向1常识裁判大肥鱼 B，抄送 @秘书猫猫 核查。",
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
});
