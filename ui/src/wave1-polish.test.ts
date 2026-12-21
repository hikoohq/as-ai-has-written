import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { formatVortexError } from "@hikoo-core/ai-weaver-ui/react";
import { getAvatarUriValidationError } from "./AvatarPickerField.js";
import {
  areChatRowPropsEqual,
  buildForwardTargetsSignature,
  reconcileMemberNamesMap,
  reconcileStableValue,
} from "./chat-timeline-memo.js";
import { findDocRefMatches } from "./doc-refs.js";
import { matchesChannelStateFilter } from "./ExternalChannelsTab.js";
import { buildQuotaAuthLoginNavPayload } from "./identity-jump.js";
import {
  hasAuthQuotaError,
  pickPreferredInteractiveIdentity,
  toIdentityOption,
  type QuotaPoolAccountSummary,
} from "./identity-options.js";
import {
  buildMemberTelemetryDisplay,
  resolveEffectiveModelEffort,
  resolveRelayHeaderTelemetry,
} from "./MemberTelemetryChip.js";
import { isSecretaryIdentityReady } from "./pending-setup.js";
import {
  normalizeProgressDocName,
  PROGRESS_MAX_STEP_NOTE_CHARS,
  PROGRESS_MAX_TITLE_CHARS,
  resolveProgressErrorFieldLabel,
  unicodeCharLength,
  validateProgressStepRow,
  validateProgressSummary,
  validateProgressTitle,
} from "./ProgressEditorDrawer.js";
import { formatMemberQuotaPill } from "./quota-alert-model.js";
import { INTERNAL_DELIVERY_REASONS, type StandardIdentityItem } from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const UI_SRC_DIR = join(REPO_ROOT, "ui/src");

const HAN_RE = /[\u4e00-\u9fff]/;

function stripCommentsAndLocalizedFallbacks(src: string): string {
  const noComments = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return noComments.replace(/\bt\(\s*["'][A-Za-z0-9_.-]+["']\s*,\s*"(?:[^"\\]|\\.)*"/g, 't("key", ""');
}

function walkUiSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkUiSourceFiles(full));
    } else if (
      /\.(ts|tsx)$/.test(ent.name) &&
      !ent.name.endsWith(".test.ts") &&
      !ent.name.endsWith(".test.tsx")
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("Wave 1 Track 1 polish regressions (as-ai-has-written)", () => {
  it("U-4: INTERNAL_DELIVERY_REASONS covers normal queued delivery codes", () => {
    for (const code of [
      "SENDING",
      "STEER_SENDING",
      "STEER_INJECTED",
      "STEER_QUEUED",
      "STEER_FALLBACK_QUEUED",
      "USER_QUEUED",
      "USER_INTERRUPT_QUEUED",
      "READ_ACKNOWLEDGED",
      "USER_REQUESTED_RESEND",
      "IDLE_WATCH_LEAD",
      "MEMBER_CONFIRMED",
    ]) {
      assert.equal(INTERNAL_DELIVERY_REASONS.has(code), true, `missing internal reason: ${code}`);
    }
    assert.equal(INTERNAL_DELIVERY_REASONS.has("SESSION_CRASHED"), false);
  });

  it("U-5: resolveEffectiveModelEffort applies precedence and MemberTelemetryChip renders standby model+effort", () => {
    assert.deepEqual(resolveEffectiveModelEffort({}), {});

    assert.deepEqual(
      resolveEffectiveModelEffort({
        activeIdentity: { model: "claude-sonnet-4-6", reasoningEffort: "high" },
      }),
      {
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
        label: "claude-sonnet-4-6 (high)",
      },
    );

    assert.deepEqual(
      resolveEffectiveModelEffort({
        metrics: { model: "claude-opus-4-6" },
        activeIdentity: { model: "claude-sonnet-4-6", reasoningEffort: "medium" },
      }),
      {
        model: "claude-opus-4-6",
        reasoningEffort: "medium",
        label: "claude-opus-4-6 (medium)",
      },
    );

    assert.deepEqual(
      resolveEffectiveModelEffort({
        overrideModel: "gpt-5.4",
        overrideEffort: "xhigh",
        metrics: { model: "claude-opus-4-6" },
        activeIdentity: { model: "claude-sonnet-4-6", reasoningEffort: "low" },
      }),
      {
        model: "gpt-5.4",
        reasoningEffort: "xhigh",
        label: "gpt-5.4 (xhigh)",
      },
    );

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const emptyDisplay = buildMemberTelemetryDisplay({ variant: "compact" });
      assert.equal(emptyDisplay, null);

      const compactDisplay = buildMemberTelemetryDisplay({
        variant: "compact",
        activeIdentity: { model: "gpt-5.4", reasoningEffort: "high" },
      });
      assert.ok(compactDisplay);
      assert.equal(compactDisplay.effectiveModel.label, "gpt-5.4 (high)");
      assert.match(compactDisplay.tooltipLabel, /gpt-5\.4/);
      assert.match(compactDisplay.tooltipLabel, /high/);

      i18n.set("en");
      const headerEn = buildMemberTelemetryDisplay({
        variant: "header",
        activeIdentity: { model: "claude-opus-4-6", reasoningEffort: "high" },
      });
      assert.ok(headerEn);
      assert.equal(headerEn.effectiveModel.label, "claude-opus-4-6 (high)");
      assert.match(headerEn.tooltipLabel, /Model claude-opus-4-6/);
      assert.match(headerEn.tooltipLabel, /Effort high/);
      assert.equal(HAN_RE.test(headerEn.tooltipLabel), false, `EN telemetry tooltip leaked Han: ${headerEn.tooltipLabel}`);
    } finally {
      i18n.set(prevLocale);
    }

    // Relay header must not mix active running turn A's model with composer pre-selected identity B's effort
    const activeA = { model: "claude-opus-4-6", reasoningEffort: "low" };
    const nextB = { model: "gpt-5.4", reasoningEffort: "xhigh" };
    const runningTelemetry = resolveRelayHeaderTelemetry({
      isActiveTurn: true,
      activeMetrics: { model: "claude-opus-4-6" },
      persistedIdentityKey: "identity:a",
      persistedIdentity: activeA,
      persistedOverride: { reasoningEffort: "medium" },
      selectedIdentityKey: "identity:b",
      selectedIdentity: nextB,
      selectedOverride: { model: "gpt-5.4", reasoningEffort: "xhigh" },
    });
    assert.deepEqual(resolveEffectiveModelEffort(runningTelemetry), {
      model: "claude-opus-4-6",
      reasoningEffort: "medium",
      label: "claude-opus-4-6 (medium)",
    });

    // When idle and composer pre-selected B != last persisted A, drop A's stale metrics so B renders cleanly
    const idleSwitchedTelemetry = resolveRelayHeaderTelemetry({
      isActiveTurn: false,
      activeMetrics: { model: "claude-opus-4-6" },
      persistedIdentityKey: "identity:a",
      persistedIdentity: activeA,
      selectedIdentityKey: "identity:b",
      selectedIdentity: nextB,
      selectedOverride: { reasoningEffort: "xhigh" },
    });
    assert.equal(idleSwitchedTelemetry.metrics, undefined);
    assert.deepEqual(resolveEffectiveModelEffort(idleSwitchedTelemetry), {
      model: "gpt-5.4",
      reasoningEffort: "xhigh",
      label: "gpt-5.4 (xhigh)",
    });
  });

  it("U-6: areChatRowPropsEqual preserves memo hits across stable refs and WeakMap doc-refs cache stays exact", () => {
    const memberNames = new Map([["lead", "Lead"]]);
    const activeMemberIds = new Set(["lead"]);
    const secretaryNames = new Map<string, string>();
    const knownDocNames = new Set(["001-plan.md", "001-plan-v2.md", "notes.md"]);
    const emptySet = new Set<string>();
    const noop = () => undefined;

    const baseProps = {
      item: {
        msg: {
          type: "message" as const,
          id: "m1",
          seq: 1,
          ts: "2026-01-01T00:00:00.000Z",
          from: "user",
          text: "hello",
          mentions: [],
          rootUserMessageId: "m1",
        },
        day: "2026-01-01",
        showDay: true,
        continued: false,
        replyInWindow: false,
        deliveries: [],
        acks: [],
      },
      attachmentScope: { scope: "group" as const, workspaceId: "ws-1" },
      groupName: "Team",
      groupActive: true,
      leadMemberId: "lead",
      memberNames,
      activeMemberIds,
      statuses: new Map(),
      busyDeliveryKeys: emptySet,
      secretaryNames,
      primarySecretaryId: undefined,
      coSecretaryIds: [],
      knownDocNames,
      sendingSet: emptySet,
      steeringSet: emptySet,
      highlighted: false,
      quoteFlashed: false,
      actionsOpen: false,
      onOpenDoc: noop,
      onQuote: noop,
      onReplyMessage: noop,
      onJumpToMessage: noop,
      onJumpToQuote: noop,
      onForwardOpenChange: noop,
      onStatus: noop,
      onRequestResend: noop,
      onRetryDelivery: noop,
      onStartMember: noop,
      onApplyFallback: noop,
      onOpenLightbox: noop,
    };

    assert.equal(areChatRowPropsEqual(baseProps, { ...baseProps }), true);
    assert.equal(
      areChatRowPropsEqual(baseProps, { ...baseProps, onRetryDelivery: () => undefined }),
      false,
    );
    assert.equal(
      areChatRowPropsEqual(baseProps, { ...baseProps, memberNames: new Map([["lead", "Lead"]]) }),
      false,
    );

    const cache1 = reconcileMemberNamesMap({ sig: "", map: new Map() }, [["lead", "Lead"], ["dev", "Dev"]]);
    const cache2 = reconcileMemberNamesMap(cache1, [["lead", "Lead"], ["dev", "Dev"]]);
    assert.equal(cache2.map, cache1.map, "unchanged member names should keep identical Map reference");
    const cache3 = reconcileMemberNamesMap(cache2, [["lead", "Lead"], ["dev", "Dev Renamed"]]);
    assert.notEqual(cache3.map, cache2.map, "changed member name should produce a fresh Map");
    assert.equal(cache3.map.get("dev"), "Dev Renamed");

    // Simulate background refreshCatalog() producing fresh arrays/objects with identical content:
    // stabilized secretaryNames and forwardTargets keep identical references so ChatMessageRow memo hits.
    const secCache1 = reconcileMemberNamesMap({ sig: "", map: new Map() }, [["sec-1", "Chief"]]);
    const secCache2 = reconcileMemberNamesMap(secCache1, [["sec-1", "Chief"]]);
    assert.equal(secCache2.map, secCache1.map);

    const catalogSnapshot1 = {
      groups: [{ workspaceId: "ws-1", name: "Team", lifecycle: "active", members: 2 }],
      secretaries: [{ id: "sec-1", name: "Chief", enabled: true, configured: true }],
      relayThreads: [
        { workspaceId: "ws-2", id: "rel-1", title: "Relay", status: "idle", workspaceName: "Repo", currentIdentityRef: { identity: "dev" } },
      ],
      loading: false,
    };
    const catalogSnapshot2 = {
      groups: [{ workspaceId: "ws-1", name: "Team", lifecycle: "active", members: 2 }],
      secretaries: [{ id: "sec-1", name: "Chief", enabled: true, configured: true }],
      relayThreads: [
        { workspaceId: "ws-2", id: "rel-1", title: "Relay", status: "idle", workspaceName: "Repo", currentIdentityRef: { identity: "dev" } },
      ],
      loading: false,
    };
    const fwd1 = reconcileStableValue(null, buildForwardTargetsSignature(catalogSnapshot1), () => catalogSnapshot1);
    const fwd2 = reconcileStableValue(fwd1, buildForwardTargetsSignature(catalogSnapshot2), () => catalogSnapshot2);
    assert.equal(fwd2.value, fwd1.value, "refreshCatalog with identical data must keep forwardTargets reference");

    const rowBeforeRefresh = { ...baseProps, secretaryNames: secCache1.map, forwardTargets: fwd1.value };
    const rowAfterRefresh = { ...baseProps, secretaryNames: secCache2.map, forwardTargets: fwd2.value };
    assert.equal(areChatRowPropsEqual(rowBeforeRefresh, rowAfterRefresh), true);

    // Real catalog mutation breaks memo cleanly
    const catalogSnapshot3 = {
      ...catalogSnapshot2,
      groups: [{ workspaceId: "ws-1", name: "Team Renamed", lifecycle: "active", members: 2 }],
    };
    const fwd3 = reconcileStableValue(fwd2, buildForwardTargetsSignature(catalogSnapshot3), () => catalogSnapshot3);
    assert.notEqual(fwd3.value, fwd2.value);
    assert.equal(areChatRowPropsEqual(rowAfterRefresh, { ...rowAfterRefresh, forwardTargets: fwd3.value }), false);

    const text = "See `docs/001-plan-v2.md`, ./docs/001-plan.md, and notes.md for details.";
    const first = findDocRefMatches(text, knownDocNames);
    const second = findDocRefMatches(text, knownDocNames);
    assert.deepEqual(second, first);
    assert.deepEqual(
      first.map((span) => span.docName),
      ["001-plan-v2.md", "001-plan.md", "notes.md"],
    );
  });

  it("#19: propagates auth quota errors cleanly and avoids picking auth-broken default identities", () => {
    const now = Date.parse("2026-06-01T00:00:00.000Z");
    const authQuota: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-auth",
      state: "unknown",
      source: "adapter-query",
      checkedAt: "2026-06-01T00:00:00.000Z",
      errorKind: "auth",
      message: "Token expired",
    };
    const exhaustedQuota: UnifiedQuotaSnapshot = {
      scope: "account",
      scopeId: "acc-ex",
      state: "exhausted",
      source: "adapter-query",
      checkedAt: "2026-06-01T00:00:00.000Z",
      resetsAt: "2026-06-01T05:00:00.000Z",
    };

    const accounts: QuotaPoolAccountSummary[] = [
      { id: "acc-auth", targetId: "codex", enabled: true, priority: 1, lastAuthState: "logged-out", quota: authQuota },
      { id: "acc-ex", targetId: "codex", enabled: true, priority: 2, lastAuthState: "logged-in", quota: exhaustedQuota },
    ];
    const poolIdentity = {
      id: "identity:codex-pool",
      ref: { identity: "codex-pool" },
      name: "Codex Pool",
      targetId: "codex",
      accountPool: true,
      issues: [],
    };
    const healthyIdentity = {
      id: "identity:claude-ok",
      ref: { identity: "claude-ok" },
      name: "Claude OK",
      targetId: "claude-code",
      issues: [],
    };

    const opt = toIdentityOption(poolIdentity, undefined, undefined, accounts, now);
    assert.equal(opt.quotaState, undefined);
    assert.equal(opt.hasIssue, true);
    assert.equal(opt.quota?.errorKind, "auth");
    assert.equal(hasAuthQuotaError(poolIdentity, undefined, accounts, now), true);

    const picked = pickPreferredInteractiveIdentity([poolIdentity, healthyIdentity], undefined, {
      quotaAccounts: accounts,
      nowMs: now,
    });
    assert.equal(picked, "identity:claude-ok");

    const pill = formatMemberQuotaPill(authQuota, null, now);
    assert.ok(pill);
    assert.equal(pill.level, "auth");

    const authLoginNav = buildQuotaAuthLoginNavPayload(
      { identity: "codex-pool" },
      [{ ref: { identity: "codex-pool" }, name: "Codex Pool", default: false }],
      "written-chat",
    );
    assert.deepEqual(authLoginNav, {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: "codex-pool",
      action: "login",
      returnPageId: "written-chat",
    });
    assert.equal("section" in authLoginNav, false, "shell.navigate to path-of-ai must never pass invalid section");

    const fallbackLoginNav = buildQuotaAuthLoginNavPayload({ identity: "unknown" }, [], "written-chat");
    assert.deepEqual(fallbackLoginNav, {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      returnPageId: "written-chat",
    });
  });

  it("#73: isSecretaryIdentityReady distinguishes draft/pending vs ready identities", () => {
    const pendingIdent = {
      id: "identity:draft-id",
      ref: { identity: "draft-id" },
      name: "Draft ID",
      pendingSetup: true,
      issues: [],
    } as unknown as StandardIdentityItem;
    const readyIdent = {
      id: "identity:ready-id",
      ref: { identity: "ready-id" },
      name: "Ready ID",
      targetId: "codex",
      issues: [],
    } as unknown as StandardIdentityItem;

    assert.equal(isSecretaryIdentityReady({ identity: null, harness: null }, [readyIdent]), false);
    assert.equal(isSecretaryIdentityReady({ identity: "draft-id" }, [pendingIdent, readyIdent]), false);
    assert.equal(isSecretaryIdentityReady({ identity: "ready-id" }, [pendingIdent, readyIdent]), true);
    assert.equal(
      isSecretaryIdentityReady(
        { identity: "draft-id", fallbackIdentities: ["ready-id"] },
        [pendingIdent, readyIdent],
      ),
      true,
    );
  });

  it("#76: getAvatarUriValidationError validates avatar URLs consistently", () => {
    assert.equal(getAvatarUriValidationError(""), undefined);
    assert.equal(getAvatarUriValidationError("https://example.com/a.png"), undefined);
    assert.equal(getAvatarUriValidationError("HTTPS://example.com/a.png"), undefined);
    assert.equal(getAvatarUriValidationError("avatar://abc.png"), undefined);
    assert.ok(getAvatarUriValidationError("vortex://avatars/abc.png"));
    assert.ok(getAvatarUriValidationError("http://example.com/a.png"));
    assert.ok(getAvatarUriValidationError("javascript:alert(1)"));
    assert.ok(getAvatarUriValidationError("not-a-url"));
  });

  it("#81: ProgressEditorDrawer counts Unicode codepoints and maps progress.* fieldLabels", () => {
    const emoji160 = "🚀".repeat(PROGRESS_MAX_TITLE_CHARS);
    assert.equal(unicodeCharLength(emoji160), PROGRESS_MAX_TITLE_CHARS);
    assert.equal(validateProgressTitle(emoji160, true), undefined);
    assert.ok(validateProgressTitle(`${emoji160}x`, true));
    assert.ok(validateProgressTitle("line1\nline2", true));

    assert.equal(validateProgressSummary("✨".repeat(400)), undefined);
    assert.ok(validateProgressSummary("✨".repeat(401)));

    const stepOk = validateProgressStepRow(
      { title: "Step 1", owner: "lead", doc: "001.md", note: "🔥".repeat(PROGRESS_MAX_STEP_NOTE_CHARS) },
      0,
      true,
    );
    assert.deepEqual(stepOk, {
      titleErr: undefined,
      ownerErr: undefined,
      docErr: undefined,
      noteErr: undefined,
    });
    const stepBad = validateProgressStepRow(
      { title: "Step 1", owner: "lead", doc: "../escape.md", note: "🔥".repeat(PROGRESS_MAX_STEP_NOTE_CHARS + 1) },
      0,
      true,
    );
    assert.ok(stepBad.docErr);
    assert.ok(stepBad.noteErr);

    // #81: strict lowercase .md alignment with backend src/primitives.ts:isDocName
    assert.equal(normalizeProgressDocName("NOTES.MD"), null, "uppercase .MD must be rejected to match backend");
    assert.equal(normalizeProgressDocName("docs/plan.md"), "plan.md");
    assert.equal(normalizeProgressDocName("sub/plan.md"), null);
    assert.ok(
      validateProgressStepRow({ title: "Step", owner: "", doc: "NOTES.MD", note: "" }, 0, true).docErr,
      "uppercase NOTES.MD must fail frontend validation",
    );
    assert.equal(
      validateProgressStepRow({ title: "Step", owner: "", doc: "docs/plan.md", note: "" }, 0, true).docErr,
      undefined,
    );

    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const zhMsg = formatVortexError(
        {
          code: "INVALID_ARGUMENT",
          message: "Invalid input",
          details: {
            issues: [
              { path: ["progress", "title"], message: "too long" },
              { path: ["progress", "steps", 0, "doc"], message: "invalid" },
            ],
          },
        },
        undefined,
        { fieldLabels: resolveProgressErrorFieldLabel },
      );
      assert.match(zhMsg, /进展标题/);
      assert.match(zhMsg, /第 1 项步骤 · 关联文档/);
      assert.equal(zhMsg.includes("progress.steps.0.doc"), false, `raw indexed path leaked: ${zhMsg}`);

      i18n.set("en");
      const enMsg = formatVortexError(
        {
          code: "INVALID_ARGUMENT",
          message: "Invalid input",
          details: {
            issues: [
              { path: ["progress", "title"], message: "too long" },
              { path: ["progress", "steps", 0, "doc"], message: "invalid" },
            ],
          },
        },
        undefined,
        { fieldLabels: resolveProgressErrorFieldLabel },
      );
      assert.match(enMsg, /Progress Title/);
      assert.match(enMsg, /Step 1 · Linked Doc/);
      assert.equal(enMsg.includes("progress.steps.0.doc"), false, `raw indexed path leaked in EN: ${enMsg}`);
      assert.equal(HAN_RE.test(enMsg), false, `EN fieldLabels leaked Han: ${enMsg}`);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("#102: matchesChannelStateFilter includes reconnecting accounts with lastError under error filter", () => {
    assert.equal(matchesChannelStateFilter({ state: "error" }, ["error"]), true);
    assert.equal(
      matchesChannelStateFilter({ state: "reconnecting", lastError: "401 Unauthorized" }, ["error"]),
      true,
    );
    assert.equal(matchesChannelStateFilter({ state: "reconnecting", lastError: "  " }, ["error"]), false);
    assert.equal(matchesChannelStateFilter({ state: "connected", lastError: "old" }, ["error"]), false);
    assert.equal(matchesChannelStateFilter({ state: "stopped" }, []), true);
  });

  it("#17/#53/#72/#79: static fs guard enforces zero legacy names, zero Han in EN, zero bare Han in target TSX, zero unregistered keys, and vortex.ref alignment", () => {
    const vortexRef = readFileSync(join(REPO_ROOT, "vortex.ref"), "utf8").trim();
    assert.match(vortexRef, /^[0-9a-f]{40}$/, `vortex.ref must be a 40-char git SHA: ${vortexRef}`);
    const siblingVortex = resolve(REPO_ROOT, "../vortex-of-ai");
    if (existsSync(join(siblingVortex, ".git"))) {
      const expectedSha = execFileSync("git", ["-C", siblingVortex, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      assert.equal(vortexRef, expectedSha, "vortex.ref must match sibling vortex-of-ai HEAD");
    }

    const bareHanTargets = [
      "SecretaryBindingsSections.tsx",
      "ProgressEditorDrawer.tsx",
      "DirtyNavigationDialog.tsx",
      "AvatarPickerField.tsx",
      "MembersPane.tsx",
    ];
    for (const fileName of bareHanTargets) {
      const raw = readFileSync(join(UI_SRC_DIR, fileName), "utf8");
      const stripped = stripCommentsAndLocalizedFallbacks(raw);
      const match = stripped.match(/[^\n]*[\u4e00-\u9fff][^\n]*/);
      assert.equal(match, null, `Bare Chinese found outside t() in ${fileName}: ${match?.[0]}`);
    }

    const legacyRe =
      /万径通|AI之手|AI 之手|友AI之馆|友 AI 之馆|命途|AI的回响|AI 的回响|忆庭|Gate of AI|Hand of AI|Library of AI|Path of AI|Echoes of AI|0\.3\.23/;

    const html = readFileSync(join(REPO_ROOT, "ui/index.html"), "utf8");
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    assert.ok(titleMatch, "ui/index.html must contain a <title>");
    assert.equal(legacyRe.test(titleMatch[1]), false, `legacy name in <title>: ${titleMatch[1]}`);

    const i18nSrc = readFileSync(join(UI_SRC_DIR, "i18n.ts"), "utf8");
    const definedKeys = new Set([...i18nSrc.matchAll(/"(written\.[^"]+)":\s*\{/g)].map((m) => m[1]));
    assert.ok(definedKeys.size > 500, "i18n.ts should define written.* messages");

    // Zero Han in any English translation in i18n.ts
    for (const m of i18nSrc.matchAll(/\ben:\s*"((?:[^"\\]|\\.)*)"/g)) {
      assert.equal(HAN_RE.test(m[1]), false, `Han character leaked in EN i18n string: ${m[1]}`);
    }

    const legacyHits: string[] = [];
    const missingKeys: string[] = [];

    for (const filePath of walkUiSourceFiles(UI_SRC_DIR)) {
      const src = readFileSync(filePath, "utf8");
      const rel = filePath.slice(REPO_ROOT.length + 1);
      const legacyMatch = src.match(legacyRe);
      if (legacyMatch) {
        legacyHits.push(`${rel}: ${legacyMatch[0]}`);
      }
      for (const m of src.matchAll(/\bt\(\s*"(written\.[^"]+)"/g)) {
        if (!definedKeys.has(m[1])) {
          missingKeys.push(`${rel}: ${m[1]}`);
        }
      }
    }

    for (const rel of [
      "src/delivery-errors.ts",
      "src/delivery.ts",
      "src/relay-runner.ts",
      "src/context.ts",
      "src/historian.ts",
      "src/secretary-actions.ts",
    ]) {
      const stripped = readFileSync(join(REPO_ROOT, rel), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      const legacyMatch = stripped.match(legacyRe);
      if (legacyMatch) {
        legacyHits.push(`${rel}: ${legacyMatch[0]}`);
      }
    }

    assert.deepEqual(legacyHits, [], `Legacy brand names found:\n${legacyHits.join("\n")}`);
    assert.deepEqual(missingKeys, [], `Unregistered t("written.*") keys found:\n${missingKeys.join("\n")}`);
  });
});
