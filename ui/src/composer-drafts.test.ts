import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as drafts from "./composer-drafts.js";

function withMockStorage(fn: () => void) {
  const prev = (globalThis as { localStorage?: Storage }).localStorage;
  const store = new Map<string, string>();
  const mock = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
    key(i: number) { return [...store.keys()][i] ?? null; },
    removeItem(k: string) { store.delete(k); },
    setItem(k: string, v: string) { store.set(k, String(v)); },
  } as Storage;
  (globalThis as { localStorage?: Storage }).localStorage = mock;
  try {
    fn();
  } finally {
    if (prev === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
    else (globalThis as { localStorage?: Storage }).localStorage = prev;
  }
}

describe("composer-drafts (B13 & B14)", () => {
  it("persists and clears chat, steer, secretary, relay, and direct drafts independently per key", () => {
    withMockStorage(() => {
      drafts.saveChatDraft("ws-1", "hello team", ["lead", "dev"], true);
      drafts.saveSteerDraft("ws-1", "dev", "check edge case");
      drafts.saveSecretaryDraft("sec-1", "summarize inbox");
      drafts.saveRelayDraft("ws-1", "th-1", "continue patch");
      drafts.saveDirectDraft("ws-1", "lead", "quick ping");

      assert.deepEqual(drafts.readChatDraft("ws-1"), { text: "hello team", mentions: ["lead", "dev"], sendAsWhole: true });
      assert.equal(drafts.readSteerDraft("ws-1", "dev"), "check edge case");
      assert.equal(drafts.readSecretaryDraft("sec-1"), "summarize inbox");
      assert.equal(drafts.readRelayDraft("ws-1", "th-1"), "continue patch");
      assert.equal(drafts.readDirectDraft("ws-1", "lead"), "quick ping");

      // Synchronous submit clear leaves other sessions untouched.
      drafts.saveRelayDraft("ws-1", "th-1", "");
      drafts.saveDirectDraft("ws-1", "lead", "");
      assert.equal(drafts.readRelayDraft("ws-1", "th-1"), "");
      assert.equal(drafts.readDirectDraft("ws-1", "lead"), "");
      assert.equal(drafts.readSecretaryDraft("sec-1"), "summarize inbox");
    });
  });

  it("persists quote queues per conversation scope and filters corrupt entries", () => {
    withMockStorage(() => {
      const sample = [
        { localId: "q-1", messageId: "m-1", seq: 4, author: "Lead", excerpt: "ship it", note: "agree" },
      ];
      drafts.saveQuoteDraft("group:ws-1", sample);
      drafts.saveQuoteDraft("secretary:sec-1", [{ localId: "q-2", messageId: "m-9", excerpt: "status?" }]);
      assert.deepEqual(drafts.readQuoteDraft("group:ws-1"), sample);
      assert.equal(drafts.readQuoteDraft("secretary:sec-1").length, 1);

      drafts.saveQuoteDraft("group:ws-1", []);
      assert.deepEqual(drafts.readQuoteDraft("group:ws-1"), []);

      localStorage.setItem("quote-draft:bad", JSON.stringify([{ localId: "", messageId: "x", excerpt: "y" }, "oops"]));
      assert.deepEqual(drafts.readQuoteDraft("bad"), []);
      localStorage.setItem("quote-draft:broken", "{not-json");
      assert.deepEqual(drafts.readQuoteDraft("broken"), []);
    });
  });

  it("clears stored mentions/sendAsWhole and notifies mounted composer when clearMentions is set", () => {
    withMockStorage(() => {
      drafts.saveChatDraft("ws-1", "old draft", ["lead"], true);
      const notices: drafts.DraftPrefillNotice[] = [];
      const unsub = drafts.subscribeDraftPrefill((n) => notices.push(n));
      try {
        drafts.prefillChatDraft("ws-1", "new handoff task", { clearMentions: true });
      } finally {
        unsub();
      }
      assert.deepEqual(drafts.readChatDraft("ws-1"), { text: "new handoff task", mentions: [], sendAsWhole: false });
      assert.deepEqual(notices, [{ key: "chat:ws-1", text: "new handoff task", clearMentions: true }]);
    });
  });
});
