import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  reconcileCatalogChatSelection,
  type PendingExplicitChatFocus,
} from "./secretary-convergence.js";
import { secretarySelection } from "./types.js";

describe("reconcileCatalogChatSelection out-of-order notification focus guard (BULL-4)", () => {
  const archived = new Set<string>();

  it("keeps newly clicked secretary B across a stale in-flight catalog response and converges when fresh catalog lands", () => {
    const targetB = secretarySelection("sec-b");
    let pending: PendingExplicitChatFocus | null = { selectionId: targetB, requestedAtEpoch: 1 };

    // 1) Stale in-flight groups.list (epoch 1) returns only sec-a: MUST NOT overwrite targetB!
    const staleOutcome = reconcileCatalogChatSelection({
      prevSelectedId: targetB,
      responseEpoch: 1,
      pendingFocus: pending,
      groups: [],
      secretaries: [{ id: "sec-a", isChief: true }],
      relays: [],
      cliGroups: [],
      archivedKeys: archived,
      selectFirst: false,
      pickFallback: () => secretarySelection("sec-a"),
    });
    assert.equal(staleOutcome.nextSelectedId, targetB);
    assert.deepEqual(staleOutcome.nextPendingFocus, pending);
    pending = staleOutcome.nextPendingFocus;

    // 2) Fresh trailing groups.list (epoch 2) arrives with sec-a + sec-b: locks sec-b and clears pending intent.
    const freshOutcome = reconcileCatalogChatSelection({
      prevSelectedId: staleOutcome.nextSelectedId,
      responseEpoch: 2,
      pendingFocus: pending,
      groups: [],
      secretaries: [
        { id: "sec-a", isChief: true },
        { id: "sec-b", isChief: false },
      ],
      relays: [],
      cliGroups: [],
      archivedKeys: archived,
      selectFirst: false,
      pickFallback: () => secretarySelection("sec-a"),
    });
    assert.equal(freshOutcome.nextSelectedId, targetB);
    assert.equal(freshOutcome.nextPendingFocus, null);
  });

  it("keeps newly clicked workspace B across a stale response, and falls back if fresh response confirms deletion", () => {
    let pending: PendingExplicitChatFocus | null = { selectionId: "ws-b", requestedAtEpoch: 3 };

    const staleOutcome = reconcileCatalogChatSelection({
      prevSelectedId: "ws-b",
      responseEpoch: 3,
      pendingFocus: pending,
      groups: [{ workspaceId: "ws-a" }],
      secretaries: [],
      relays: [],
      cliGroups: [],
      archivedKeys: archived,
      selectFirst: false,
      firstActiveGroupId: "ws-a",
      pickFallback: () => "ws-a",
    });
    assert.equal(staleOutcome.nextSelectedId, "ws-b");
    assert.deepEqual(staleOutcome.nextPendingFocus, pending);
    pending = staleOutcome.nextPendingFocus;

    // Fresh response (epoch 4) confirms ws-b was actually deleted -> gracefully falls back to ws-a and clears intent.
    const deletedOutcome = reconcileCatalogChatSelection({
      prevSelectedId: staleOutcome.nextSelectedId,
      responseEpoch: 4,
      pendingFocus: pending,
      groups: [{ workspaceId: "ws-a" }],
      secretaries: [],
      relays: [],
      cliGroups: [],
      archivedKeys: archived,
      selectFirst: false,
      firstActiveGroupId: "ws-a",
      pickFallback: () => "ws-a",
    });
    assert.equal(deletedOutcome.nextSelectedId, "ws-a");
    assert.equal(deletedOutcome.nextPendingFocus, null);
  });

  it("honors a mid-flight manual user switch over an earlier pending notification focus", () => {
    const pending: PendingExplicitChatFocus = { selectionId: "ws-b", requestedAtEpoch: 5 };
    const outcome = reconcileCatalogChatSelection({
      prevSelectedId: "ws-c",
      responseEpoch: 5,
      pendingFocus: pending,
      groups: [{ workspaceId: "ws-a" }, { workspaceId: "ws-c" }],
      secretaries: [],
      relays: [],
      cliGroups: [],
      archivedKeys: archived,
      selectFirst: false,
      firstActiveGroupId: "ws-a",
      pickFallback: () => "ws-a",
    });
    assert.equal(outcome.nextSelectedId, "ws-c");
    assert.equal(outcome.nextPendingFocus, null);
  });
});
