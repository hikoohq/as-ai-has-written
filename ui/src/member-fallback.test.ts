import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  formatCompactRelativeTime,
  formatRunDuration,
  labelForSecretaryState,
  memberDisplayName,
  resolveMemberAvatar,
  resolveSecretaryAvatar,
  secretaryDisplayName,
  statusLabel,
  statusTone,
  toneForSecretaryState,
  type IdentityOption,
  type StandardIdentityItem,
} from "./types.js";
import { t } from "./i18n.js";
import { formatLifecycleChangeFeedback } from "./group-runtime-status.js";
import {
  appendFallbackIdentity,
  buildMemberFallbackChainSummary,
  collectChatFallbackAlerts,
  DEFAULT_FALLBACK_MAX_WAIT_HOURS,
  DEFAULT_FALLBACK_MODE,
  fallbackOriginDisplayLabel,
  filterFallbackCandidateIdentities,
  findMemberIndexByKeyOrId,
  formatFallbackHoursCompact,
  formatFallbackWaitHours,
  getFallbackActionGuard,
  indexFallbackIdentityCatalog,
  isActiveFallbackCandidate,
  MAX_FALLBACK_IDENTITIES,
  memberDraftContentSignature,
  moveFallbackIdentity,
  normalizeFallbackIdentities,
  parseGroupFallbackInput,
  primarySeatAvatarHint,
  reconcileMemberModalEdit,
  removeFallbackIdentity,
  resolveFallbackAvatarMeta,
  resolveFallbackCandidateId,
  resolveFallbackDraftValues,
  resolveGroupMessageAvatar,
  resolvePrimaryFallbackKey,
  resolvePrimaryIdentityId,
  resolveSecretaryMessageAuthor,
  resolveSnapshotAvatar,
  validateMemberFallbackIdentities,
  type FallbackStatusSnapshot,
  type ReconcileMemberDraftLike,
} from "./member-fallback.js";

describe("group fallback policy parsing (#1 UI)", () => {
  it("resolves default values and accepts 0, integers, decimals, and large finite hours", () => {
    assert.deepEqual(resolveFallbackDraftValues(undefined), {
      maxWaitHours: String(DEFAULT_FALLBACK_MAX_WAIT_HOURS),
      mode: DEFAULT_FALLBACK_MODE,
    });
    assert.deepEqual(resolveFallbackDraftValues({ maxWaitHours: 0, mode: "auto" }), {
      maxWaitHours: "0",
      mode: "auto",
    });

    assert.deepEqual(parseGroupFallbackInput("", "prompt"), {
      ok: true,
      config: { maxWaitHours: 10, mode: "prompt" },
    });
    assert.deepEqual(parseGroupFallbackInput("0", "auto"), {
      ok: true,
      config: { maxWaitHours: 0, mode: "auto" },
    });
    assert.deepEqual(parseGroupFallbackInput("1.5", "prompt"), {
      ok: true,
      config: { maxWaitHours: 1.5, mode: "prompt" },
    });
    assert.deepEqual(parseGroupFallbackInput("240", "auto"), {
      ok: true,
      config: { maxWaitHours: 240, mode: "auto" },
    });
    assert.deepEqual(parseGroupFallbackInput("720", "prompt"), {
      ok: true,
      config: { maxWaitHours: 720, mode: "prompt" },
    });
  });

  it("rejects negative, over-limit (> 720), NaN, and non-finite maxWaitHours", () => {
    assert.deepEqual(parseGroupFallbackInput("-1", "prompt"), {
      ok: false,
      code: "INVALID_MAX_WAIT_HOURS",
    });
    assert.deepEqual(parseGroupFallbackInput("721", "prompt"), {
      ok: false,
      code: "INVALID_MAX_WAIT_HOURS",
    });
    assert.deepEqual(parseGroupFallbackInput("1e30", "auto"), {
      ok: false,
      code: "INVALID_MAX_WAIT_HOURS",
    });
    assert.deepEqual(parseGroupFallbackInput("abc", "auto"), {
      ok: false,
      code: "INVALID_MAX_WAIT_HOURS",
    });
    assert.deepEqual(parseGroupFallbackInput("Infinity", "prompt"), {
      ok: false,
      code: "INVALID_MAX_WAIT_HOURS",
    });
  });
});

describe("seat fallback identity chain helpers (#1 UI)", () => {
  it("resolves primary identity from fallbackOrigin while on fallback duty, or from identityRef otherwise", () => {
    assert.equal(resolvePrimaryIdentityId({ identityRef: "identity:claude-a" }), "claude-a");
    assert.equal(resolvePrimaryIdentityId({ identityRef: "harness:codex" }), undefined);
    assert.equal(
      resolvePrimaryIdentityId({
        identityRef: "identity:backup-b",
        fallbackOrigin: { identity: "claude-a" },
      }),
      "claude-a",
    );
    assert.equal(
      resolvePrimaryIdentityId({
        identityRef: "identity:backup-b",
        fallbackOrigin: { harness: "codex" },
      }),
      undefined,
    );
  });

  it("deduplicates, excludes primary identity, caps at 8, and supports reorder + remove", () => {
    const normalized = normalizeFallbackIdentities(
      ["id-a", "id-b", "id-a", "id-self", " ", "id-c"],
      "id-self",
    );
    assert.deepEqual(normalized, ["id-a", "id-b", "id-c"]);

    const appended = appendFallbackIdentity(normalized, "id-d", "id-self");
    assert.deepEqual(appended, ["id-a", "id-b", "id-c", "id-d"]);
    assert.deepEqual(appendFallbackIdentity(appended, "id-self", "id-self"), appended);
    assert.deepEqual(appendFallbackIdentity(appended, "id-b", "id-self"), appended);

    // Move up / down and boundary no-op
    assert.deepEqual(moveFallbackIdentity(appended, 2, -1), ["id-a", "id-c", "id-b", "id-d"]);
    assert.deepEqual(moveFallbackIdentity(appended, 0, -1), appended);
    assert.deepEqual(moveFallbackIdentity(appended, 3, 1), appended);
    assert.deepEqual(removeFallbackIdentity(appended, 1), ["id-a", "id-c", "id-d"]);

    // Cap at MAX_FALLBACK_IDENTITIES (8)
    const many = Array.from({ length: 12 }, (_, i) => `id-${i}`);
    assert.equal(normalizeFallbackIdentities(many).length, MAX_FALLBACK_IDENTITIES);
    assert.equal(appendFallbackIdentity(many.slice(0, 8), "id-extra").length, MAX_FALLBACK_IDENTITIES);
  });

  it("allows pending not-yet-installed fallback IDs while enforcing format, self-exclusion, and cap", () => {
    const known = new Set(["id-a", "id-b", "id-c"]);
    assert.deepEqual(validateMemberFallbackIdentities(["id-b", "id-c"], "id-a", known), {
      ok: true,
      ids: ["id-b", "id-c"],
    });
    assert.deepEqual(validateMemberFallbackIdentities(["id-b", "id-a"], "id-a", known), {
      ok: false,
      code: "FALLBACK_SELF_IDENTITY",
      identityId: "id-a",
    });
    // Missing/pending valid hikooId is allowed so users can keep full template chains without blocking save
    assert.deepEqual(validateMemberFallbackIdentities(["id-b", "id-pending"], "id-a", known), {
      ok: true,
      ids: ["id-b", "id-pending"],
    });
    // Malformed IDs are still rejected
    assert.deepEqual(validateMemberFallbackIdentities(["../bad-id"], "id-a", known), {
      ok: false,
      code: "FALLBACK_INVALID_ID",
      identityId: "../bad-id",
    });
  });
});

describe("fallback wait formatting & group chat alert collection (#1 UI)", () => {
  it("formats wait hours and thresholds cleanly without near-threshold contradictions", () => {
    assert.equal(formatFallbackHoursCompact(0), "0h");
    assert.equal(formatFallbackHoursCompact(10), "10h");
    assert.equal(formatFallbackHoursCompact(0.25), "0.25h");
    assert.equal(formatFallbackHoursCompact(1.25), "1.25h");

    assert.equal(formatFallbackWaitHours(null, "zh-CN"), "长期受限");
    assert.equal(formatFallbackWaitHours(null, "en"), "long-term limit");
    assert.equal(formatFallbackWaitHours(0.5, "zh-CN"), "约 30 分钟");
    assert.equal(formatFallbackWaitHours(0.5, "en"), "~30m");
    assert.equal(formatFallbackWaitHours(18, "zh-CN"), "约 18h");
    assert.equal(formatFallbackWaitHours(18, "en"), "~18h");

    // Near-threshold exceeds: must never round down to the same value as threshold
    assert.equal(
      formatFallbackWaitHours(10.01, "zh-CN", { thresholdHours: 10, exceedsThreshold: true }),
      "约 10h 1m",
    );
    assert.equal(
      formatFallbackWaitHours(10.01, "en", { thresholdHours: 10, exceedsThreshold: true }),
      "~10h 1m",
    );
    assert.equal(
      formatFallbackWaitHours(10.04, "zh-CN", { thresholdHours: 10, exceedsThreshold: true }),
      "约 10h 3m",
    );
    assert.equal(
      formatFallbackWaitHours(10.0001, "zh-CN", { thresholdHours: 10, exceedsThreshold: true }),
      "约 10h 1m",
    );
    assert.equal(
      formatFallbackWaitHours(1.501, "zh-CN", { thresholdHours: 1.5, exceedsThreshold: true }),
      "约 1h 31m",
    );
    assert.equal(
      formatFallbackWaitHours(0.501, "zh-CN", { thresholdHours: 0.5, exceedsThreshold: true }),
      "约 31 分钟",
    );
    assert.equal(
      formatFallbackWaitHours(0.501, "en", { thresholdHours: 0.5, exceedsThreshold: true }),
      "~31m",
    );
    assert.equal(
      formatFallbackWaitHours(0.26, "zh-CN", { thresholdHours: 0.25, exceedsThreshold: true }),
      "约 16 分钟",
    );
    assert.equal(
      formatFallbackWaitHours(0.005, "zh-CN", { thresholdHours: 0, exceedsThreshold: true }),
      "不足 1 分钟",
    );
    assert.equal(
      formatFallbackWaitHours(0.002, "en", { thresholdHours: 0.001, exceedsThreshold: true }),
      "> 0.001h",
    );

    // Near-threshold within: stays clearly below threshold when strictly less
    assert.equal(
      formatFallbackWaitHours(9.98, "zh-CN", { thresholdHours: 10, exceedsThreshold: false }),
      "约 9h 58m",
    );
    assert.equal(
      formatFallbackWaitHours(10, "zh-CN", { thresholdHours: 10, exceedsThreshold: false }),
      "约 10h",
    );
  });

  it("identifies active fallback candidate row and enforces action guards for busy members or inactive groups", () => {
    assert.equal(
      isActiveFallbackCandidate("backup-1", {
        identityRef: "identity:backup-1",
        fallbackOrigin: { identity: "main-1" },
      }),
      true,
    );
    assert.equal(
      isActiveFallbackCandidate("backup-2", {
        identityRef: "identity:backup-1",
        fallbackOrigin: { identity: "main-1" },
      }),
      false,
    );
    assert.equal(isActiveFallbackCandidate("main-1", { identityRef: "identity:main-1" }), false);
    assert.equal(isActiveFallbackCandidate("codex", { identityRef: "harness:codex" }), false);
    assert.equal(
      isActiveFallbackCandidate("codex", {
        identityRef: "harness:codex",
        fallbackOrigin: { identity: "main-1" },
      }),
      true,
    );

    assert.deepEqual(getFallbackActionGuard({ groupActive: true, memberBusy: false }), {
      disabled: false,
      reason: null,
    });
    assert.deepEqual(getFallbackActionGuard({ groupActive: true, memberBusy: true }), {
      disabled: true,
      reason: "member_busy",
    });
    assert.deepEqual(getFallbackActionGuard({ groupActive: false, memberBusy: false }), {
      disabled: true,
      reason: "group_inactive",
    });
    assert.deepEqual(getFallbackActionGuard({ groupActive: false, memberBusy: true }), {
      disabled: true,
      reason: "group_inactive",
    });
  });

  it("orders decision cards before origin-recovered prompts and skips disabled members", () => {
    const recoveredStatus: FallbackStatusSnapshot = {
      active: true,
      origin: { identity: "orig-1" },
      originLabel: "Claude 主力",
      originRecovered: true,
    };
    const decisionStatus: FallbackStatusSnapshot = {
      active: false,
      decision: {
        decision: "fallback",
        reason: "threshold_exceeded",
        mode: "prompt",
        maxWaitHours: 10,
        waitHours: 18,
        resetsAt: "2026-12-07T12:00:00.000Z",
        recommendedFallback: "backup-1",
      },
      recommendedLabel: "Codex 备选",
    };

    const members = [
      { id: "m-rec", name: "小恢", disabled: false },
      { id: "m-disabled", name: "已停用", disabled: true },
      { id: "m-exh", name: "小耗", overrideName: "主力开发", disabled: false },
    ];
    const statuses = new Map([
      ["m-rec", { status: { state: "running" }, fallback: recoveredStatus }],
      ["m-disabled", { status: { state: "stopped" }, fallback: decisionStatus }],
      ["m-exh", { status: { state: "idle" }, fallback: decisionStatus }],
    ]);

    const alerts = collectChatFallbackAlerts(members, statuses);
    assert.equal(alerts.length, 2);
    assert.equal(alerts[0].memberId, "m-exh");
    assert.equal(alerts[0].memberName, "主力开发");
    assert.equal(alerts[0].kind, "decision");
    assert.equal(alerts[0].memberBusy, false);

    assert.equal(alerts[1].memberId, "m-rec");
    assert.equal(alerts[1].kind, "recovered");
    assert.equal(alerts[1].memberBusy, true);
    assert.equal(fallbackOriginDisplayLabel(recoveredStatus), "Claude 主力");
  });

  it("emits both decision and origin-recovered prompts when active fallback exhausts after origin recovers", () => {
    const dualStatus: FallbackStatusSnapshot = {
      active: true,
      origin: { identity: "orig-a" },
      originLabel: "主力 A",
      originRecovered: true,
      decision: {
        decision: "none_available",
        reason: "all_candidates_unavailable",
        mode: "prompt",
        maxWaitHours: 10,
        waitHours: null,
        resetsAt: null,
      },
    };
    const alerts = collectChatFallbackAlerts(
      [{ id: "dev1", name: "小开", disabled: false }],
      new Map([["dev1", { status: { state: "idle" }, fallback: dualStatus }]]),
    );
    assert.deepEqual(
      alerts.map((a) => [a.memberId, a.kind]),
      [
        ["dev1", "decision"],
        ["dev1", "recovered"],
      ],
    );
  });
});

function sampleDraft(overrides: Partial<ReconcileMemberDraftLike> = {}): ReconcileMemberDraftLike {
  return {
    key: "member-1",
    id: "dev1",
    name: "Claude 主力",
    overrideName: "",
    overrideAvatar: "",
    identityRef: "identity:id-a",
    fallbackIdentities: ["id-b"],
    role: "前端开发",
    instructions: "",
    tools: [],
    cwd: "",
    disabled: false,
    ...overrides,
  };
}

describe("member modal edit reconciliation across regenerated keys & concurrent fallback (#1 UI)", () => {
  it("matches by stable member id when draft keys regenerate and merges background auto-fallback without losing edits", () => {
    const initial = sampleDraft({ key: "member-1", id: "dev1" });
    const other = sampleDraft({ key: "member-2", id: "qa1", name: "QA" });

    // Background auto-fallback switched id-a -> id-b, regenerated keys, and preserved seat display name via overrideName
    const liveAfterFallback = sampleDraft({
      key: "member-9",
      id: "dev1",
      name: "Claude 主力",
      overrideName: "Claude 主力",
      identityRef: "identity:id-b",
      fallbackOrigin: { identity: "id-a" },
      fallbackIdentities: ["id-b"],
      role: "前端开发",
    });

    // User edited role and fallback chain while modal stayed open
    const userDraft: ReconcileMemberDraftLike = {
      ...initial,
      role: "前端总控",
      fallbackIdentities: ["id-b", "id-c"],
    };

    assert.equal(findMemberIndexByKeyOrId([liveAfterFallback, other], initial.key, initial.id), 0);

    const res = reconcileMemberModalEdit([liveAfterFallback, other], initial, userDraft);
    assert.equal(res.status, "ok");
    if (res.status !== "ok") return;
    assert.equal(res.matchedKey, "member-9");
    assert.equal(res.merged.key, "member-9");
    assert.equal(res.merged.role, "前端总控");
    assert.deepEqual(res.merged.fallbackIdentities, ["id-b", "id-c"]);
    assert.equal(res.merged.identityRef, "identity:id-b");
    assert.deepEqual(res.merged.fallbackOrigin, { identity: "id-a" });
    assert.equal(res.merged.overrideName, "Claude 主力");

    // User also explicitly renaming overrideName during background identity swap should not false-conflict
    const renameDraft: ReconcileMemberDraftLike = { ...userDraft, overrideName: "前端主程" };
    const renameRes = reconcileMemberModalEdit([liveAfterFallback, other], initial, renameDraft);
    assert.equal(renameRes.status, "ok");
    if (renameRes.status !== "ok") return;
    assert.equal(renameRes.merged.overrideName, "前端主程");
    assert.equal(renameRes.merged.identityRef, "identity:id-b");
    assert.deepEqual(renameRes.merged.fallbackOrigin, { identity: "id-a" });
  });

  it("flags conflicting edits on the same field, preserves draft, and allows confirmed overwrite without leaking stale fallbackOrigin", () => {
    const initial = sampleDraft({ key: "member-1", id: "dev1", identityRef: "identity:id-a" });
    const liveAfterFallback = sampleDraft({
      key: "member-11",
      id: "dev1",
      identityRef: "identity:id-b",
      fallbackOrigin: { identity: "id-a" },
      cwd: "packages/web",
    });
    const userDraft: ReconcileMemberDraftLike = {
      ...initial,
      identityRef: "identity:id-c",
      fallbackOrigin: undefined,
      role: "架构师",
    };

    const firstAttempt = reconcileMemberModalEdit([liveAfterFallback], initial, userDraft);
    assert.equal(firstAttempt.status, "conflict");
    if (firstAttempt.status !== "conflict") return;
    assert.deepEqual(firstAttempt.conflictingFields, ["identityRef"]);
    assert.equal(memberDraftContentSignature(firstAttempt.live), memberDraftContentSignature(liveAfterFallback));

    // Explicit second-click confirmation keeps user's new identity & clears stale fallbackOrigin while keeping untouched server cwd
    const confirmed = reconcileMemberModalEdit([liveAfterFallback], initial, userDraft, {
      forceOverwriteConflicts: true,
    });
    assert.equal(confirmed.status, "ok");
    if (confirmed.status !== "ok") return;
    assert.equal(confirmed.merged.key, "member-11");
    assert.equal(confirmed.merged.identityRef, "identity:id-c");
    assert.equal(confirmed.merged.fallbackOrigin, undefined);
    assert.equal(confirmed.merged.role, "架构师");
    assert.equal(confirmed.merged.cwd, "packages/web");
  });

  it("blocks same-binding primary promotion while seat is actively on fallback for that identity (even with forceOverwriteConflicts)", () => {
    const initial = sampleDraft({
      key: "member-1",
      id: "dev1",
      identityRef: "identity:id-a",
      fallbackIdentities: ["id-b", "id-c"],
    });
    const liveAfterFallback = sampleDraft({
      key: "member-12",
      id: "dev1",
      identityRef: "identity:id-b",
      fallbackOrigin: { identity: "id-a" },
      fallbackIdentities: ["id-b", "id-c"],
    });
    const userPickedSameFallbackAsPrimary: ReconcileMemberDraftLike = {
      ...initial,
      identityRef: "identity:id-b",
      fallbackOrigin: undefined,
      fallbackIdentities: ["id-c"],
    };

    const first = reconcileMemberModalEdit([liveAfterFallback], initial, userPickedSameFallbackAsPrimary);
    assert.deepEqual(first, { status: "fallback-same-binding", live: liveAfterFallback });

    const forced = reconcileMemberModalEdit([liveAfterFallback], initial, userPickedSameFallbackAsPrimary, {
      forceOverwriteConflicts: true,
    });
    assert.deepEqual(forced, { status: "fallback-same-binding", live: liveAfterFallback });

    // Also blocks when modal opened during active fallback and user toggled away & back to clear fallbackOrigin
    const toggledBack: ReconcileMemberDraftLike = {
      ...liveAfterFallback,
      fallbackOrigin: undefined,
      fallbackIdentities: ["id-c"],
    };
    assert.deepEqual(reconcileMemberModalEdit([liveAfterFallback], liveAfterFallback, toggledBack), {
      status: "fallback-same-binding",
      live: liveAfterFallback,
    });
  });

  it("reports missing when the member was removed externally while modal was open", () => {
    const initial = sampleDraft({ key: "member-1", id: "dev1" });
    const other = sampleDraft({ key: "member-2", id: "qa1" });
    const res = reconcileMemberModalEdit([other], initial, { ...initial, role: "新职责" });
    assert.deepEqual(res, { status: "missing" });
  });

  it("rejects dispatch-only fallback identities for secretaries while allowing interactive named identities", () => {
    const known = new Set(["sec-main", "sec-backup", "desktop-dispatch"]);
    const dispatchOnly = new Set(["desktop-dispatch"]);
    assert.deepEqual(
      validateMemberFallbackIdentities(["sec-backup"], "sec-main", known, dispatchOnly),
      { ok: true, ids: ["sec-backup"] },
    );
    assert.deepEqual(
      validateMemberFallbackIdentities(["sec-backup", "desktop-dispatch"], "sec-main", known, dispatchOnly),
      { ok: false, code: "FALLBACK_DISPATCH_ONLY", identityId: "desktop-dispatch" },
    );
  });

  it("expands {identity} placeholders dynamically for bound identities and follows fallback swaps", () => {
    const identities: IdentityOption[] = [
      { name: "大圣女", ref: { identity: "id-saint" }, issues: [] },
      { name: "猫猫", ref: { identity: "id-neko" }, issues: [] },
      { name: "大肥鱼", ref: { identity: "id-whale" }, issues: [] },
      { name: "Codex 原生", default: true, ref: { harness: "codex" }, issues: [] },
    ];

    assert.equal(
      memberDisplayName({ id: "arch", name: "架构", overrideName: "架构{identity}", identity: "id-saint" }, identities),
      "架构大圣女",
    );
    // After fallback swap id-saint -> id-neko -> id-whale, display name updates automatically without rewriting overrideName
    assert.equal(
      memberDisplayName({ id: "arch", name: "架构", overrideName: "架构{identity}", identity: "id-neko" }, identities),
      "架构猫猫",
    );
    assert.equal(
      memberDisplayName({ id: "judge-a", name: "裁判 A", overrideName: "常识裁判{identity} A", identity: "id-whale" }, identities),
      "常识裁判大肥鱼 A",
    );
    // Direct string identityName & harness binding & special '$' / recursive safety
    assert.equal(
      memberDisplayName({ id: "arch", name: "架构{identity}" }, "大圣女"),
      "架构大圣女",
    );
    assert.equal(
      memberDisplayName({ id: "arch", name: "架构{identity}", harness: "codex" }, identities),
      "架构Codex 原生",
    );
    assert.equal(
      memberDisplayName({ id: "arch", name: "架构{identity}" }, "$&{identity}猫猫"),
      "架构$&猫猫",
    );
  });

  it("strips {identity} cleanly when identity is missing/pending or omitted and leaves static names untouched", () => {
    const identities: IdentityOption[] = [
      { name: "猫猫", ref: { identity: "id-neko" }, issues: [] },
    ];

    // Missing/pending identity strips placeholder & collapses whitespace; never leaks raw {identity}
    assert.equal(
      memberDisplayName({ id: "arch", name: "架构", overrideName: "架构{identity}", identity: "missing-id" }, identities),
      "架构",
    );
    assert.equal(
      memberDisplayName({ id: "judge-a", name: "裁判", overrideName: "常识裁判{identity} A", identity: "missing-id" }, identities),
      "常识裁判 A",
    );
    // Single-arg compatibility safely strips {identity}
    assert.equal(
      memberDisplayName({ id: "judge-a", name: "裁判", overrideName: "Lead {identity} A" }),
      "Lead A",
    );
    // Pure placeholder falls back to identity -> harness -> id
    assert.equal(
      memberDisplayName({ id: "seat-1", name: "{identity}", identity: "missing-id" }, identities),
      "missing-id",
    );
    assert.equal(
      memberDisplayName({ id: "seat-1", name: "{identity}", harness: "codex" }, []),
      "codex",
    );
    assert.equal(
      memberDisplayName({ id: "seat-1", name: "{identity}" }),
      "seat-1",
    );
    // Static names without {identity} stay 100% unchanged
    assert.equal(
      memberDisplayName({ id: "dev", name: "方向负责猫猫", overrideName: "方向负责猫猫", identity: "id-neko" }, identities),
      "方向负责猫猫",
    );
  });

  it("uses dynamic {identity} display names in collectChatFallbackAlerts", () => {
    const identities: IdentityOption[] = [
      { name: "大肥鱼", ref: { identity: "id-whale" }, issues: [] },
    ];
    const alerts = collectChatFallbackAlerts(
      [{ id: "arch", name: "架构", overrideName: "架构{identity}", identity: "id-whale", disabled: false }],
      new Map([
        [
          "arch",
          {
            status: { state: "idle" },
            fallback: {
              active: true,
              origin: { identity: "id-saint" },
              originLabel: "大圣女",
              originRecovered: true,
            },
          },
        ],
      ]),
      identities,
    );
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.memberName, "架构大肥鱼");
  });

  it("expands {identity} placeholder in secretaryDisplayName and gracefully strips when missing", () => {
    const identities: StandardIdentityItem[] = [
      { id: "identity:neko", name: "猫猫", ref: { identity: "neko" }, issues: [] },
      { id: "identity:saintess", name: "大圣女", ref: { identity: "saintess" }, issues: [] },
      { id: "harness:codex", name: "Codex 原生", ref: { harness: "codex" }, issues: [] },
    ];
    assert.equal(secretaryDisplayName({ id: "neko-sec", name: "秘书{identity}", identity: "neko" }, identities), "秘书猫猫");
    assert.equal(secretaryDisplayName({ id: "neko-sec", name: "秘书{identity}", identity: "saintess" }, identities), "秘书大圣女");
    assert.equal(secretaryDisplayName({ id: "neko-sec", name: "秘书{identity}", harness: "codex" }, identities), "秘书Codex 原生");
    assert.equal(secretaryDisplayName({ id: "neko-sec", name: "秘书{identity}", identity: "missing" }, identities), "秘书");
    assert.equal(secretaryDisplayName({ id: "neko-sec", name: "{identity}", identity: "missing" }, identities), "missing");
    assert.equal(secretaryDisplayName({ id: "chief", name: "管理秘书", identity: "neko" }, identities), "管理秘书");
  });

  it("allows fallback restore on paused groups while blocking apply on paused and all actions on completed", () => {
    assert.deepEqual(
      getFallbackActionGuard({ groupLifecycle: "paused", action: "restore", memberBusy: false }),
      { disabled: false, reason: null },
    );
    assert.deepEqual(
      getFallbackActionGuard({ groupLifecycle: "paused", action: "restore", memberBusy: true }),
      { disabled: true, reason: "member_busy" },
    );
    assert.deepEqual(
      getFallbackActionGuard({ groupLifecycle: "paused", action: "apply", memberBusy: false }),
      { disabled: true, reason: "group_inactive" },
    );
    assert.deepEqual(
      getFallbackActionGuard({ groupLifecycle: "completed", action: "restore", memberBusy: false }),
      { disabled: true, reason: "group_inactive" },
    );
    assert.deepEqual(
      getFallbackActionGuard({ groupLifecycle: "active", action: "apply", memberBusy: false }),
      { disabled: false, reason: null },
    );
  });

  it("resolves fallback dual-avatar metadata for members and secretaries without colliding with overrideAvatar", () => {
    const identities: StandardIdentityItem[] = [
      { id: "identity:orig", name: "主力猫猫（Desktop / CLI）", avatar: "avatar://orig.png", ref: { identity: "orig" }, issues: [] },
      { id: "identity:backup", name: "顶班大龙 (CLI / Desktop)", avatar: "avatar://backup.png", ref: { identity: "backup" }, issues: [] },
      { id: "identity:no-pic", name: "无图原身", ref: { identity: "no-pic" }, issues: [] },
    ];

    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const memberMeta = resolveFallbackAvatarMeta({
        source: {
          identity: "backup",
          overrideAvatar: "avatar://seat-custom.png",
          fallbackOrigin: { identity: "orig" },
        },
        fallbackStatus: {
          active: true,
          origin: { identity: "orig" },
          originLabel: "主力猫猫",
          originRecovered: false,
        },
        identities,
        displayName: "方向负责猫猫",
        fallbackPrimarySrc: "avatar://seat-custom.png",
      });
      assert.equal(memberMeta.active, true);
      assert.equal(memberMeta.primarySrc, "avatar://backup.png");
      assert.equal(memberMeta.originSrc, "avatar://orig.png");
      assert.equal(memberMeta.originName, "主力猫猫");
      assert.equal(memberMeta.currentName, "顶班大龙");
      assert.equal(memberMeta.originRecovered, false);
      assert.equal(memberMeta.tooltip, "原身份「主力猫猫」额度受限/待配，当前由「顶班大龙」顶班");

      const secRecovered = resolveFallbackAvatarMeta({
        source: {
          identity: "backup",
          avatar: "avatar://sec-custom.png",
          fallbackOrigin: { identity: "no-pic" },
        },
        fallbackStatus: {
          active: true,
          origin: { identity: "no-pic" },
          originRecovered: true,
        },
        identities,
        displayName: "统筹秘书",
      });
      assert.equal(secRecovered.active, true);
      assert.equal(secRecovered.primarySrc, "avatar://backup.png");
      assert.equal(secRecovered.originSrc, undefined);
      assert.equal(secRecovered.originName, "无图原身");
      assert.equal(secRecovered.originRecovered, true);
      assert.equal(secRecovered.tooltip, "原身份「无图原身」已恢复可用，当前仍由「顶班大龙」顶班");

      i18n.set("en");
      const enMeta = resolveFallbackAvatarMeta({
        source: { identity: "backup", fallbackOrigin: { identity: "orig" } },
        fallbackStatus: { active: true, origin: { identity: "orig" }, originRecovered: false },
        identities,
        displayName: "Lead",
      });
      assert.equal(
        enMeta.tooltip,
        'Original identity "主力猫猫" is quota-limited/unconfigured; currently covered by "顶班大龙"',
      );

      const normalMeta = resolveFallbackAvatarMeta({
        source: { identity: "orig", overrideAvatar: "avatar://seat-custom.png" },
        identities,
        displayName: "普通成员",
        fallbackPrimarySrc: "avatar://seat-custom.png",
      });
      assert.equal(normalMeta.active, false);
      assert.equal(normalMeta.primarySrc, "avatar://seat-custom.png");
      assert.equal(normalMeta.tooltip, undefined);
    } finally {
      i18n.set(prev);
    }
  });

  it("maps member and secretary 4-state labels and tones consistently in zh-CN and en", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(statusLabel("stopped"), "待命");
      assert.equal(statusTone("stopped"), "idle");
      assert.equal(statusLabel("running"), "工作中");
      assert.equal(statusLabel("starting"), "工作中");
      assert.equal(statusTone("running"), "working");
      assert.equal(statusLabel("idle"), "空闲");
      assert.equal(statusTone("idle"), "ok");
      assert.equal(statusLabel("error"), "异常");
      assert.equal(statusLabel("exited"), "异常");
      assert.equal(statusLabel("unknown"), "异常");
      assert.equal(statusTone("error"), "error");
      assert.equal(statusTone("exited"), "error");
      assert.equal(statusTone("unknown"), "error");

      assert.equal(labelForSecretaryState("stopped", false), "待命");
      assert.equal(labelForSecretaryState("idle", false), "空闲");
      assert.equal(labelForSecretaryState("running", false), "工作中");
      assert.equal(labelForSecretaryState("idle", true), "工作中");
      assert.equal(labelForSecretaryState("exited", false), "异常");
      assert.equal(toneForSecretaryState("exited", false), "error");
      assert.equal(toneForSecretaryState("unknown", false), "error");

      i18n.set("en");
      assert.equal(statusLabel("stopped"), "Standby");
      assert.equal(statusLabel("running"), "Working");
      assert.equal(statusLabel("idle"), "Idle");
      assert.equal(statusLabel("exited"), "Error");
      assert.equal(labelForSecretaryState("stopped", false), "Standby");
      assert.equal(labelForSecretaryState("idle", false), "Idle");
      assert.equal(labelForSecretaryState("running", false), "Working");
      assert.equal(labelForSecretaryState("unknown", false), "Error");
    } finally {
      i18n.set(prev);
    }
  });

  it("never leaks raw identity/harness IDs in fallback avatar meta or avoids glyph-vs-origin collision (R-F1)", () => {
    const prev = i18n.get();
    try {
      const identities: StandardIdentityItem[] = [
        {
          id: "identity:orig",
          name: "主力猫猫",
          avatar: "avatar://orig.png",
          ref: { identity: "orig" },
          issues: [],
        },
        {
          id: "identity:backup-nopic",
          name: "无图顶班龙",
          ref: { identity: "backup-nopic" },
          issues: [],
        },
      ];

      i18n.set("zh-CN");
      // Missing origin identity from catalog: must never leak raw origin.identity or origin.harness
      const missingOrigin = resolveFallbackAvatarMeta({
        source: {
          identity: "ghost-backup-id",
          harness: "claude-code-cli",
          fallbackOrigin: { identity: "deleted-orig-id" },
        },
        fallbackStatus: {
          active: true,
          origin: { identity: "deleted-orig-id" },
          originLabel: "deleted-orig-id",
        },
        identities,
        displayName: "测试席位",
      });
      assert.equal(missingOrigin.originName, "原身份");
      assert.equal(missingOrigin.currentName, "测试席位");
      assert.ok(!missingOrigin.tooltip?.includes("deleted-orig-id"));
      assert.ok(!missingOrigin.tooltip?.includes("ghost-backup-id"));
      assert.ok(!missingOrigin.tooltip?.includes("claude-code-cli"));
      assert.equal(
        fallbackOriginDisplayLabel({ active: true, origin: { identity: "deleted-orig-id" } }),
        "",
      );
      assert.equal(
        fallbackOriginDisplayLabel({
          active: true,
          origin: { identity: "deleted-orig-id" },
          originLabel: "deleted-orig-id",
        }),
        "",
      );

      // Matched covering identity without avatar image must render glyph instead of seat's origin avatar
      const noCollision = resolveFallbackAvatarMeta({
        source: {
          identity: "backup-nopic",
          overrideAvatar: "avatar://orig.png",
          fallbackOrigin: { identity: "orig" },
        },
        fallbackStatus: { active: true, origin: { identity: "orig" } },
        identities,
        displayName: "席位名称",
        fallbackPrimarySrc: "avatar://orig.png",
      });
      assert.equal(noCollision.primarySrc, undefined);
      assert.equal(noCollision.primaryName, "无图顶班龙");
      assert.equal(noCollision.originSrc, "avatar://orig.png");

      // Chinese inline fallback badge tip must name fallback as covering and origin as original
      assert.equal(
        t("written.fallback.badge.activeTip", "", { origin: "主力猫猫" }),
        "当前由备选身份顶班，原身份为「主力猫猫」",
      );

      i18n.set("en");
      const enMissing = resolveFallbackAvatarMeta({
        source: { identity: "ghost-id", fallbackOrigin: { identity: "deleted-orig-id" } },
        fallbackStatus: { active: true, origin: { identity: "deleted-orig-id" } },
        identities,
        displayName: "Dev Seat",
      });
      assert.equal(enMissing.originName, "Original identity");
      assert.ok(!enMissing.tooltip?.includes("deleted-orig-id"));
    } finally {
      i18n.set(prev);
    }
  });

  it("formats lifecycle feedback and relative/work durations cleanly in zh-CN and en (R-F6)", () => {
    const prev = i18n.get();
    try {
      const now = Date.parse("2026-12-17T12:10:00Z");
      const eightMinAgo = "2026-12-17T12:02:00Z";

      i18n.set("zh-CN");
      assert.equal(formatCompactRelativeTime(eightMinAgo, now), "8分钟前");
      assert.equal(formatRunDuration(eightMinAgo, now), "工作 8m");
      const zhPaused = formatLifecycleChangeFeedback("paused", "星河核心", { stopped: ["a", "b"] });
      assert.equal(zhPaused.isError, false);
      assert.equal(zhPaused.toastTone, "ok");
      assert.ok(zhPaused.text.includes("星河核心") && zhPaused.text.includes("2"));

      i18n.set("en");
      assert.equal(formatCompactRelativeTime(eightMinAgo, now), "8m ago");
      assert.equal(formatRunDuration(eightMinAgo, now), "Worked 8m");
      const enPaused = formatLifecycleChangeFeedback("paused", "Galaxy", { stopped: ["a"] });
      assert.equal(enPaused.isError, false);
      assert.ok(enPaused.text.includes("Paused") && enPaused.text.includes("Galaxy"));
      const enFailed = formatLifecycleChangeFeedback("paused", "Galaxy", {
        failed: [{ memberId: "m1", memberName: "Lead", message: "timeout" }],
      });
      assert.equal(enFailed.isError, true);
      assert.equal(enFailed.toastTone, "error");
      assert.ok(enFailed.text.includes("Lead") && enFailed.text.includes("timeout"));
      const enResumed = formatLifecycleChangeFeedback("active", "Galaxy");
      assert.equal(enResumed.text, 'Resumed "Galaxy".');
    } finally {
      i18n.set(prev);
    }
  });
});

describe("member card flattened fallback chain display (TODO #AB)", () => {
  const identities: IdentityOption[] = [
    { name: "主力猫猫 (CLI / Desktop)", ref: { identity: "raw-primary-id" }, harnessId: "claude-code", targetId: "claude-code-cli", issues: [] },
    { name: "备用仓鼠", ref: { identity: "raw-backup-one" }, harnessId: "codex", targetId: "codex-cli", issues: [] },
    { name: "备用熊猫", ref: { identity: "raw-backup-two" }, harnessId: "gemini", targetId: "gemini-cli", issues: [] },
    { name: "备用狐狸", ref: { identity: "raw-backup-three" }, harnessId: "qwen", targetId: "qwen-code", issues: [] },
    { name: "Codex (Desktop / CLI)", ref: { harness: "native-harness-hidden-id" }, default: true, harnessId: "native-harness-hidden-id", issues: [] },
  ];

  it("flattens primary + backups into display names and never leaks raw identity/harness IDs", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const chain = buildMemberFallbackChainSummary({
        identityRef: "identity:raw-primary-id",
        fallbackIdentities: ["raw-backup-one", "raw-backup-two", "raw-backup-three"],
        identities,
      });
      assert.equal(chain.primary.role, "primary");
      assert.equal(chain.primary.displayName, "主力猫猫");
      assert.equal(chain.primary.pending, false);
      assert.deepEqual(
        chain.fallbacks.map((f) => ({ rank: f.rank, name: f.displayName, pending: f.pending })),
        [
          { rank: 1, name: "备用仓鼠", pending: false },
          { rank: 2, name: "备用熊猫", pending: false },
          { rank: 3, name: "备用狐狸", pending: false },
        ],
      );
      // Inline preview shows primary + up to 2 backups; the rest collapse into "+N"
      assert.equal(chain.preview.length, 3);
      assert.equal(chain.hiddenFallbackCount, 1);
      assert.equal(chain.tooltip, "主担当：主力猫猫 → 备用 1：备用仓鼠 → 备用 2：备用熊猫 → 备用 3：备用狐狸");

      const flattened = [
        chain.tooltip,
        ...chain.preview.map((n) => n.displayName),
      ].join(" | ");
      for (const rawId of ["raw-primary-id", "raw-backup-one", "raw-backup-two", "raw-backup-three", "claude-code", "identity:", "harness:"]) {
        assert.equal(flattened.includes(rawId), false, `raw id leaked: ${rawId}`);
      }

      i18n.set("en");
      const enChain = buildMemberFallbackChainSummary({
        identityRef: "identity:raw-primary-id",
        fallbackIdentities: ["raw-backup-one"],
        identities,
      });
      assert.equal(enChain.tooltip, "Primary: 主力猫猫 → Backup 1: 备用仓鼠");
      assert.equal(enChain.hiddenFallbackCount, 0);
      assert.equal(enChain.preview.length, 2);
    } finally {
      i18n.set(prev);
    }
  });

  it("stays concise with only the primary when no fallbacks are configured", () => {
    const chain = buildMemberFallbackChainSummary({
      identityRef: "identity:raw-primary-id",
      fallbackIdentities: [],
      identities,
    });
    assert.equal(chain.preview.length, 1);
    assert.equal(chain.fallbacks.length, 0);
    assert.equal(chain.hiddenFallbackCount, 0);
    assert.equal(chain.tooltip, "主担当：主力猫猫");
  });

  it("uses human-readable pending/unbound labels for missing, hinted, harness-only, and active-covering chains", () => {
    const pendingChain = buildMemberFallbackChainSummary({
      identityRef: "identity:ghost-primary-secret-id",
      fallbackIdentities: ["ghost-backup-secret-id", "raw-backup-one"],
      fallbackIdentityHints: { "ghost-backup-secret-id": { name: "远方的龙" } },
      primaryHint: { name: "待安装主力" },
      identities,
    });
    assert.equal(pendingChain.primary.displayName, "待安装主力");
    assert.equal(pendingChain.primary.pending, true);
    assert.equal(pendingChain.fallbacks[0].displayName, "远方的龙");
    assert.equal(pendingChain.fallbacks[0].pending, true);
    assert.equal(pendingChain.fallbacks[1].displayName, "备用仓鼠");
    assert.equal(pendingChain.tooltip, "主担当：待安装主力（待配） → 备用 1：远方的龙（待配） → 备用 2：备用仓鼠");
    assert.equal(pendingChain.tooltip.includes("ghost-primary-secret-id"), false);
    assert.equal(pendingChain.tooltip.includes("ghost-backup-secret-id"), false);

    // No hint at all -> pending label, never the raw id
    const noHint = buildMemberFallbackChainSummary({
      identityRef: "identity:ghost-primary-secret-id",
      fallbackIdentities: ["ghost-backup-secret-id"],
      identities,
    });
    assert.equal(noHint.primary.displayName, "待配身份");
    assert.equal(noHint.fallbacks[0].displayName, "待配身份");
    assert.equal(noHint.tooltip.includes("ghost-"), false);

    // Unbound seat -> localized unbound label
    const unbound = buildMemberFallbackChainSummary({ identityRef: "", fallbackIdentities: [], identities });
    assert.equal(unbound.primary.displayName, "未选身份");
    assert.equal(unbound.tooltip, "主担当：未选身份（待配）");

    // Harness-only binding resolves the native default display name without the raw harness id
    const harnessOnly = buildMemberFallbackChainSummary({
      identityRef: "harness:native-harness-hidden-id",
      fallbackIdentities: [],
      identities,
    });
    assert.equal(harnessOnly.primary.displayName, "Codex");
    assert.equal(harnessOnly.primary.pending, false);

    // While covering on a fallback, the original primary stays shown and the active backup is tagged
    const covering = buildMemberFallbackChainSummary({
      identityRef: "identity:raw-backup-one",
      fallbackOrigin: { identity: "raw-primary-id" },
      fallbackIdentities: ["raw-backup-one", "raw-backup-two"],
      identities,
    });
    assert.equal(covering.primary.displayName, "主力猫猫");
    assert.equal(covering.fallbacks[0].active, true);
    assert.equal(covering.fallbacks[1].active, false);
    assert.equal(covering.tooltip, "主担当：主力猫猫 → 备用 1：备用仓鼠（当前顶班） → 备用 2：备用熊猫");
  });
});

describe("author snapshot avatar resolution & fallback seat avatar precedence", () => {
  const identities: StandardIdentityItem[] = [
    {
      id: "identity:neko",
      name: "猫猫",
      avatar: "avatar://neko.png",
      default: false,
      ref: { identity: "neko", harness: "h-neko" },
      harnessId: "h-neko",
    } as StandardIdentityItem,
    {
      id: "identity:whale",
      name: "大肥鱼",
      avatar: "avatar://whale.png",
      default: false,
      ref: { identity: "whale", harness: "h-whale" },
      harnessId: "h-whale",
    } as StandardIdentityItem,
    {
      id: "identity:plain",
      name: "无图猫",
      default: false,
      ref: { identity: "plain", harness: "h-plain" },
      harnessId: "h-plain",
    } as StandardIdentityItem,
    {
      id: "harness:codex",
      name: "Codex",
      avatar: "avatar://codex.png",
      default: true,
      ref: { harness: "codex" },
      harnessId: "codex",
    } as StandardIdentityItem,
  ];

  it("resolves per-message historical avatars, deleted identities, primary inline fallback, and legacy messages", () => {
    // 1. Missing snapshot (legacy chat.jsonl / xSecretary without cues) falls back to legacy avatar
    assert.equal(
      resolveSnapshotAvatar(undefined, identities, "avatar://whale.png"),
      "avatar://whale.png",
    );

    // 2. Explicit non-base64 URI on snapshot wins directly
    assert.equal(
      resolveSnapshotAvatar(
        { identity: "neko", avatar: "avatar://custom-seat.png" },
        identities,
        "avatar://whale.png",
      ),
      "avatar://custom-seat.png",
    );

    // 3. Same timeline: original neko message keeps neko avatar, covering whale message uses whale avatar
    assert.equal(
      resolveSnapshotAvatar(
        { identity: "neko", harnessId: "h-neko" },
        identities,
        "avatar://whale.png",
      ),
      "avatar://neko.png",
    );
    assert.equal(
      resolveSnapshotAvatar(
        { identity: "whale", harnessId: "h-whale" },
        identities,
        "avatar://whale.png",
      ),
      "avatar://whale.png",
    );

    // 4. Deleted historical identity returns undefined (initial badge), never leaks current covering avatar
    assert.equal(
      resolveSnapshotAvatar(
        { identity: "deleted-fox", harnessId: "h-neko" },
        identities,
        "avatar://whale.png",
      ),
      undefined,
    );

    // 5. Name-only snapshot without identity cues returns undefined (initial badge)
    assert.equal(
      resolveSnapshotAvatar({}, identities, "avatar://whale.png"),
      undefined,
    );

    // 6. Primary seat inline customAvatar is reused only when snapshot matches primary origin and identity lacks own avatar
    const primarySeat = primarySeatAvatarHint(
      { identity: "whale", fallbackOrigin: { identity: "plain" } },
      "data:image/png;base64,INLINE_PRIMARY",
    );
    assert.equal(
      resolveSnapshotAvatar({ identity: "plain", harnessId: "h-plain" }, identities, "avatar://whale.png", primarySeat),
      "data:image/png;base64,INLINE_PRIMARY",
    );
    assert.equal(
      resolveSnapshotAvatar({ identity: "whale", harnessId: "h-whale" }, identities, "avatar://whale.png", primarySeat),
      "avatar://whale.png",
    );
    assert.equal(
      resolveSnapshotAvatar({ identity: "other-no-avatar" }, identities, "avatar://whale.png", primarySeat),
      undefined,
    );

    // 7. Native harness snapshot resolves the default harness entry without matching custom identities on same harness
    assert.equal(
      resolveSnapshotAvatar({ harnessId: "codex" }, identities, "avatar://whale.png"),
      "avatar://codex.png",
    );
  });

  it("prefers covering identity avatar over seat custom avatar during fallback duty", () => {
    const memberOptions: IdentityOption[] = identities.map((item) => ({
      id: item.id,
      name: item.name,
      avatar: item.avatar,
      default: item.default,
      ref: item.ref?.identity ? { identity: item.ref.identity } : { harness: item.ref?.harness ?? item.harnessId ?? "" },
      issues: [],
    })) as IdentityOption[];

    assert.equal(
      resolveSecretaryAvatar(
        { avatar: "avatar://custom-primary.png", identity: "neko" },
        identities,
      ),
      "avatar://custom-primary.png",
    );
    assert.equal(
      resolveSecretaryAvatar(
        { avatar: "avatar://custom-primary.png", identity: "whale", fallbackOrigin: { identity: "neko" } },
        identities,
      ),
      "avatar://whale.png",
    );
    assert.equal(
      resolveSecretaryAvatar(
        { avatar: "avatar://custom-primary.png", identity: "plain", fallbackOrigin: { identity: "neko" } },
        identities,
      ),
      undefined,
    );

    assert.equal(
      resolveMemberAvatar(
        { overrideAvatar: "avatar://seat-custom.png", identity: "neko" },
        memberOptions,
      ),
      "avatar://seat-custom.png",
    );
    assert.equal(
      resolveMemberAvatar(
        { overrideAvatar: "avatar://seat-custom.png", identity: "whale", fallbackOrigin: { identity: "neko" } },
        memberOptions,
      ),
      "avatar://whale.png",
    );
    assert.equal(
      resolveMemberAvatar(
        { overrideAvatar: "avatar://seat-custom.png", identity: "plain", fallbackOrigin: { identity: "neko" } },
        memberOptions,
      ),
      undefined,
    );
  });

  it("routes secretary author labels and group timeline member/secretary avatars including legacy xSecretary", () => {
    assert.equal(
      resolveSecretaryMessageAuthor(
        {
          role: "secretary",
          kind: "chat",
          xAuthorSnapshot: { name: "秘书猫猫", identity: "neko" },
        },
        "秘书大肥鱼",
      ),
      "秘书猫猫",
    );
    assert.equal(
      resolveSecretaryMessageAuthor(
        {
          role: "secretary",
          kind: "escalation",
          escalation: { workspaceId: "ws-1", groupName: "研发组", escalatedId: "e1", escalateMinutes: 30 },
          xAuthorSnapshot: { name: "秘书猫猫", identity: "neko" },
        },
        "秘书大肥鱼",
      ),
      "秘书猫猫 · 研发组",
    );
    assert.equal(
      resolveSecretaryMessageAuthor({ role: "secretary", kind: "chat" }, "秘书大肥鱼"),
      "秘书大肥鱼",
    );
    assert.equal(
      resolveSecretaryMessageAuthor({ role: "user", kind: "chat" }, "秘书大肥鱼"),
      "我",
    );
    assert.equal(
      resolveSecretaryMessageAuthor(
        {
          role: "user",
          kind: "chat",
          dispatchSource: { secretaryId: "chief-neko", secretaryName: "秘书长猫猫" },
        },
        "专项秘书",
      ),
      "秘书长猫猫",
    );
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(
        resolveSecretaryMessageAuthor(
          { role: "user", kind: "chat", dispatchSource: { secretaryId: "chief", secretaryName: "  " } },
          "专项秘书",
        ),
        "秘书长",
      );
      assert.equal(
        resolveSecretaryMessageAuthor({ role: "system", kind: "turn-interrupted", text: "已中断本轮回复" }, "秘书"),
        "已中断",
      );
      assert.equal(
        resolveSecretaryMessageAuthor({ role: "system", kind: "turn-failed", text: "已中断本轮回复" }, "秘书"),
        "已中断",
      );
      assert.equal(
        resolveSecretaryMessageAuthor({ role: "system", kind: "boundary-approval", text: "申请" }, "秘书"),
        "边界权限申请",
      );
      i18n.set("en");
      assert.equal(
        resolveSecretaryMessageAuthor(
          { role: "user", kind: "chat", dispatchSource: { secretaryId: "chief", secretaryName: "" } },
          "Specialist",
        ),
        "Chief Secretary",
      );
      assert.equal(
        resolveSecretaryMessageAuthor({ role: "system", kind: "turn-interrupted", text: "已中断本轮回复" }, "Sec"),
        "Interrupted",
      );
      assert.equal(
        resolveSecretaryMessageAuthor({ role: "system", kind: "boundary-approval", text: "req" }, "Sec"),
        "Boundary Access Request",
      );
    } finally {
      i18n.set(prevLocale);
    }

    const memberAvatars = new Map([["dev", "avatar://whale.png"]]);
    const secretaryAvatars = new Map([["sec-main", "avatar://whale.png"]]);
    assert.equal(
      resolveGroupMessageAvatar({
        msg: { from: "dev", xAuthorSnapshot: { identity: "neko", harnessId: "h-neko" } },
        identities,
        memberAvatars,
        secretaryAvatars,
      }),
      "avatar://neko.png",
    );
    assert.equal(
      resolveGroupMessageAvatar({
        msg: { from: "secretary", xSecretary: { id: "sec-main", identity: "neko", harnessId: "h-neko" } },
        identities,
        memberAvatars,
        secretaryAvatars,
      }),
      "avatar://neko.png",
    );
    assert.equal(
      resolveGroupMessageAvatar({
        msg: { from: "secretary", xSecretary: { id: "sec-main" } },
        identities,
        memberAvatars,
        secretaryAvatars,
      }),
      "avatar://whale.png",
    );
  });

  it("indexes native default engines in fallback catalog with saved-identity precedence (#125)", () => {
    const identities: IdentityOption[] = [
      { name: "Codex 原生", default: true, ref: { harness: "codex" }, issues: [] },
      { name: "Claude 原生", default: true, ref: { harness: "claude-code" }, issues: [] },
      { name: "自定义 Codex", ref: { identity: "codex" }, issues: [] },
      { name: "猫猫", ref: { identity: "neko" }, issues: [] },
    ];
    const catalog = indexFallbackIdentityCatalog(identities);
    assert.equal(catalog.get("claude-code")?.name, "Claude 原生");
    // Saved identity wins when ID collides with native harness ID
    assert.equal(catalog.get("codex")?.name, "自定义 Codex");
    assert.equal(resolveFallbackCandidateId(identities[1]!), "claude-code");
    assert.equal(resolvePrimaryFallbackKey({ identityRef: "harness:codex" }), "codex");
    assert.equal(
      isActiveFallbackCandidate("claude-code", {
        identityRef: "harness:claude-code",
        fallbackOrigin: { identity: "neko" },
      }),
      true,
    );
    const summary = buildMemberFallbackChainSummary({
      identityRef: "identity:neko",
      fallbackIdentities: ["claude-code"],
      identities,
    });
    assert.equal(summary.fallbacks[0]?.displayName, "Claude 原生");
    assert.equal(summary.fallbacks[0]?.pending, false);
  });

  it("aligns fallback candidates with ready local engines/identities and excludes unready/ungranted/unavailable/dispatchOnly (#125 / BULL-5)", () => {
    const identities: IdentityOption[] = [
      { name: "Codex 原生", default: true, harnessId: "codex", targetId: "codex-cli", ref: { harness: "codex" }, issues: [] },
      { name: "Claude 原生", default: true, harnessId: "claude-code", targetId: "claude-code-cli", ref: { harness: "claude-code" }, issues: [] },
      { name: "桌面派发引擎", default: true, harnessId: "cursor-desktop", targetId: "cursor", ref: { harness: "cursor-desktop" }, issues: [] },
      { name: "未授权原生引擎", default: true, harnessId: "ungranted-h", targetId: "codex-cli", ref: { harness: "ungranted-h" }, issues: [{ severity: "error", code: "HARNESS_UNGRANTED", message: "未授权" }] },
      { name: "不可用原生引擎", default: true, harnessId: "unavail-h", targetId: "codex-cli", ref: { harness: "unavail-h" }, issues: [{ severity: "error", code: "HARNESS_UNAVAILABLE", message: "不可用" }] },
      { name: "绑定未授权引擎身份", harnessId: "ungranted-h", targetId: "codex-cli", ref: { identity: "named-on-ungranted" }, issues: [{ severity: "error", code: "HARNESS_UNGRANTED", message: "未授权" }] },
      { name: "猫猫", harnessId: "antigravity", targetId: "antigravity-cli", ref: { identity: "neko" }, issues: [] },
      { name: "待配模板身份", pendingSetup: true, ref: { identity: "pending-id" }, issues: [{ code: "HARNESS_UNCONFIGURED" }] },
      { name: "断连失效身份", harnessId: "gone-h", targetId: "codex-cli", ref: { identity: "broken-id" }, issues: [{ severity: "error", code: "HARNESS_NOT_FOUND" }] },
    ];
    const caps = {
      cursor: { mcp: true, skills: true, modelOverride: true, dispatchOnly: true },
      "codex-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
      "claude-code-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
      "antigravity-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
    };

    // Group/template (interactiveOnly=false): excludes primary, selected, pending, broken, HARNESS_UNGRANTED, HARNESS_UNAVAILABLE (both native & named).
    const groupCandidates = filterFallbackCandidateIdentities({
      identities,
      primaryFallbackKey: "codex",
      selectedFallbacks: ["neko"],
      interactiveOnly: false,
      adapterCapabilities: caps,
    });
    assert.deepEqual(
      groupCandidates.map((item) => resolveFallbackCandidateId(item)),
      ["claude-code", "cursor-desktop"],
    );

    // Secretary (interactiveOnly=true): also excludes dispatchOnly engine ("cursor-desktop").
    const secCandidates = filterFallbackCandidateIdentities({
      identities,
      primaryFallbackKey: "codex",
      selectedFallbacks: ["neko"],
      interactiveOnly: true,
      adapterCapabilities: caps,
    });
    assert.deepEqual(
      secCandidates.map((item) => resolveFallbackCandidateId(item)),
      ["claude-code"],
    );

    // Saved unavailable/ungranted fallback IDs remain preserved in summary but marked pending=true (BULL-5).
    const summary = buildMemberFallbackChainSummary({
      identityRef: "harness:codex",
      fallbackIdentities: ["ungranted-h", "unavail-h", "claude-code"],
      identities,
    });
    assert.equal(summary.fallbacks[0]?.pending, true);
    assert.equal(summary.fallbacks[1]?.pending, true);
    assert.equal(summary.fallbacks[2]?.pending, false);
  });
});
