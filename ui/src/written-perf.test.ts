import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  identityRefDetailKey,
  indexIdentityHeavyDetails,
  isIdentityDetailOpenDataKind,
  mergeIdentityDetails,
  replaceSessionOwnersForScope,
  shouldRefreshCatalogOnDocumentVisible,
  shouldRefreshCurrentGroupStatusForSessionEvent,
  shouldReuseInFlightCatalogOnVisible,
  type IdentityHeavyDetail,
} from "./written-perf-model.js";
import type { IdentityOption } from "./types.js";

function makeIdentity(id: string, extra: Partial<IdentityOption> = {}): IdentityOption {
  return {
    ref: { identity: id },
    name: `Identity ${id}`,
    targetId: "codex-cli",
    harnessId: "codex-cli",
    issues: [],
    ...extra,
  };
}

describe("Item 3: as-ai-has-written frontend load & event noise reduction", () => {
  it("3A: reuses in-flight groups.list on hidden->visible with no dirty event (2 -> 1), but preserves trailing refresh on dirty event or prior failure", () => {
    // Hidden mount -> visible while first groups.list is still in flight and 0 dirty events: reuse!
    assert.equal(
      shouldReuseInFlightCatalogOnVisible({ inFlight: true, hiddenCatalogDirty: false, catalogFailed: false }),
      true,
    );

    // Counterexample 1: dirty event arrived while hidden & in-flight -> MUST NOT skip trailing refresh!
    assert.equal(
      shouldReuseInFlightCatalogOnVisible({ inFlight: true, hiddenCatalogDirty: true, catalogFailed: false }),
      false,
    );

    // Counterexample 2: prior fetch failed -> MUST retry on visible!
    assert.equal(
      shouldReuseInFlightCatalogOnVisible({ inFlight: true, hiddenCatalogDirty: false, catalogFailed: true }),
      false,
    );

    // Normal visible revisit with no in-flight fetch -> still refreshes.
    assert.equal(
      shouldReuseInFlightCatalogOnVisible({ inFlight: false, hiddenCatalogDirty: false, catalogFailed: false }),
      false,
    );

    // Document visibilitychange: no dirty & no failure -> 0 spurious second call.
    assert.equal(
      shouldRefreshCatalogOnDocumentVisible({
        documentHidden: false,
        viewVisible: true,
        hiddenCatalogDirty: false,
        catalogFailed: false,
      }),
      false,
    );
    // Document visibilitychange with dirty while view is visible -> triggers refresh.
    assert.equal(
      shouldRefreshCatalogOnDocumentVisible({
        documentHidden: false,
        viewVisible: true,
        hiddenCatalogDirty: true,
        catalogFailed: false,
      }),
      true,
    );
    // Document visibilitychange while shell tab itself is hidden -> stays quiet.
    assert.equal(
      shouldRefreshCatalogOnDocumentVisible({
        documentHidden: false,
        viewVisible: false,
        hiddenCatalogDirty: true,
        catalogFailed: false,
      }),
      false,
    );
  });

  it("3B: merges on-demand groups.identities.detail strictly by identity ref without cross-contamination and classifies invalidation kinds", () => {
    const idA = makeIdentity("alpha");
    const idB = makeIdentity("beta");
    const harnessDefault: IdentityOption = {
      ref: { harness: "claude-code" },
      name: "Claude Default",
      targetId: "claude-code",
      harnessId: "claude-code",
      issues: [],
    };

    assert.equal(identityRefDetailKey(idA.ref), "identity:alpha");
    assert.equal(identityRefDetailKey(harnessDefault.ref), "harness:claude-code");

    const details: IdentityHeavyDetail[] = [
      {
        ref: { identity: "alpha" },
        systemPrompt: "Prompt for Alpha",
        resolvedTools: [{ kind: "skill", id: "sk-1", name: "Skill One", targetId: "sk-1", digest: "sha256:sk1", sources: ["direct"] }],
      },
      {
        ref: { identity: "beta" },
        systemPrompt: "Prompt for Beta",
        resolvedTools: [],
      },
      {
        ref: { harness: "claude-code" },
        systemPrompt: "Claude Harness Prompt",
        resolvedTools: [{ kind: "mcp", id: "mcp-1", name: "MCP One", targetId: "mcp-1", digest: "sha256:mcp1", sources: ["direct"] }],
      },
    ];

    const indexed = indexIdentityHeavyDetails(details);
    const merged = mergeIdentityDetails([idA, idB, harnessDefault], indexed);

    assert.equal(merged[0]?.systemPrompt, "Prompt for Alpha");
    assert.equal(merged[0]?.resolvedTools?.length, 1);
    assert.equal(merged[0]?.resolvedTools?.[0]?.id, "sk-1");

    // Switching to identity B receives B's own prompt & empty resolvedTools ([] rather than undefined), never Alpha's.
    assert.equal(merged[1]?.systemPrompt, "Prompt for Beta");
    assert.deepEqual(merged[1]?.resolvedTools, []);

    assert.equal(merged[2]?.systemPrompt, "Claude Harness Prompt");
    assert.equal(merged[2]?.resolvedTools?.[0]?.id, "mcp-1");

    // Re-fetching after Alpha's systemPrompt was cleared removes the stale prompt.
    const cleared = mergeIdentityDetails(
      merged,
      indexIdentityHeavyDetails([{ ref: { identity: "alpha" }, resolvedTools: [] }]),
    );
    assert.equal(cleared[0]?.systemPrompt, undefined);
    assert.deepEqual(cleared[0]?.resolvedTools, []);

    // BULL/B-07 & BEAR/B-8: invalidation clears the heavy-detail map so subsequent lightweight catalog rows
    // do NOT inherit stale systemPrompt/resolvedTools from an invalidated generation.
    const invalidated = mergeIdentityDetails([idA, idB, harnessDefault], new Map());
    assert.equal(invalidated[0]?.systemPrompt, undefined);
    assert.equal(invalidated[0]?.resolvedTools, undefined);

    // Invalidation kinds:
    for (const kind of [undefined, "identity", "harness", "skill", "mcp", "combination"]) {
      assert.equal(isIdentityDetailOpenDataKind(kind), true, String(kind));
    }
    for (const ignored of ["workspace", "gateway", "user-tags", "echoes"]) {
      assert.equal(isIdentityDetailOpenDataKind(ignored), false, ignored);
    }
  });

  it("3C: suppresses current-group statusSignal for known secretary / other-workspace / relay sessions (1 -> 0) while keeping safe fallback for unknown sessionIds", () => {
    const ownerMap = new Map<string, string>();
    replaceSessionOwnersForScope(ownerMap, "ws-current", ["sess-cur-1", "sess-cur-2"]);
    replaceSessionOwnersForScope(ownerMap, "ws-other", ["sess-other-1"]);
    replaceSessionOwnersForScope(ownerMap, "relay:ws-other:th-1", ["sess-relay-1"]);

    const secretaries = [{ sessionId: "sess-sec-chief" }, { sessionId: "sess-sec-ops" }];

    // Known secretary session -> skip current-group members.status refresh (1 -> 0).
    assert.equal(
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: "sess-sec-chief",
        currentWorkspaceId: "ws-current",
        secretaries,
        sessionOwnerById: ownerMap,
      }),
      false,
    );

    // Known other-workspace member session -> skip (1 -> 0).
    assert.equal(
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: "sess-other-1",
        currentWorkspaceId: "ws-current",
        secretaries,
        sessionOwnerById: ownerMap,
      }),
      false,
    );

    // Known relay session -> skip (1 -> 0).
    assert.equal(
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: "sess-relay-1",
        currentWorkspaceId: "ws-current",
        secretaries,
        sessionOwnerById: ownerMap,
      }),
      false,
    );

    // Current workspace's own member session -> MUST refresh!
    assert.equal(
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: "sess-cur-1",
        currentWorkspaceId: "ws-current",
        secretaries,
        sessionOwnerById: ownerMap,
      }),
      true,
    );

    // Counterexample 3: unknown sessionId (e.g. newly started member not yet in statuses) -> safe fallback TRUE!
    assert.equal(
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: "sess-brand-new-unknown",
        currentWorkspaceId: "ws-current",
        secretaries,
        sessionOwnerById: ownerMap,
      }),
      true,
    );
    assert.equal(
      shouldRefreshCurrentGroupStatusForSessionEvent({
        sessionId: undefined,
        currentWorkspaceId: "ws-current",
        secretaries,
        sessionOwnerById: ownerMap,
      }),
      true,
    );

    // Replacing sessions for ws-current removes stale closed session IDs without erasing ws-other.
    replaceSessionOwnersForScope(ownerMap, "ws-current", ["sess-cur-3"]);
    assert.equal(ownerMap.has("sess-cur-1"), false);
    assert.equal(ownerMap.get("sess-cur-3"), "ws-current");
    assert.equal(ownerMap.get("sess-other-1"), "ws-other");
  });
});
