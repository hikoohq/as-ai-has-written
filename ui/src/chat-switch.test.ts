import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ChatPreviews } from "./chat-previews.js";
import { createChatRefreshRunner } from "./chat-refresh.js";
import type { CatalogResponse, ChatListResponse, RelayThreadDetailResponse } from "./types.js";

test("changes during the first read do not starve it or downgrade a pending full refresh", async () => {
  const runner = createChatRefreshRunner();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const published: string[] = [];
  const first = runner.run("a", {}, async () => {
    await gate;
    published.push("first page");
  });
  const update = (full: boolean) => runner.run("a", { full }, async (options) => {
    published.push(options.full ? "full" : "delta");
  });
  const pending = [update(false), update(true), update(false)];
  assert.deepEqual(published, []);
  release();
  await Promise.all([first, ...pending]);
  assert.deepEqual(published, ["first page", "full"]);
});

test("disconnect discards queued reads and a new connection can load before the old read settles", async () => {
  const runner = createChatRefreshRunner();
  let release!: () => void;
  const pending = runner.run("a", {}, () => new Promise<void>((resolve) => { release = resolve; }));
  const queued = runner.run("a", {}, async () => { assert.fail("stale refresh"); });
  runner.cancel();
  let refreshed = false;
  await runner.run("a", {}, async () => { refreshed = true; });
  assert.ok(refreshed);
  release();
  await Promise.all([pending, queued]);
});

test("a failed read does not lose a queued refresh or its completion notification", async () => {
  const runner = createChatRefreshRunner();
  const failure = runner.run("a", {}, async () => { throw new Error("offline"); });
  let reads = 0;
  const retry = runner.run("a", {}, async () => ({ sawTerminal: ++reads === 1 }));
  await assert.rejects(failure, /offline/);
  await retry;
  assert.equal(reads, 2);
});

const ts = new Date(0).toISOString();
const group = { workspaceId: "project", name: "Project", members: 1, rootPath: "workspace" };
const page: ChatListResponse = {
  group: { specVersion: "1", name: group.name, members: [{ id: "lead", name: "Lead", role: "", harness: "local" }],
    leadMemberId: "lead", rules: "" },
  events: [{ type: "message", seq: 1, ts, id: "first", text: "hello", from: "user", mentions: [], rootUserMessageId: "first" }],
  cursors: { lead: 1 }, sending: ["lead"], steering: [],
};

test("group previews retain recent history, never live delivery state or history from a replaced root", () => {
  const cache = new ChatPreviews();
  const messages = Array.from({ length: 1000 }, (_, i) => ({ ...page.events[0], seq: i + 1, id: String(i) }));
  cache.saveGroup(group, { ...page, events: messages });
  const preview = cache.group(group)!;
  assert.ok(preview.events.length < messages.length);
  assert.equal(preview.events.at(-1)?.id, messages.at(-1)?.id);
  assert.equal(preview.oldestSeq, preview.events[0].seq);
  assert.equal(preview.hasMore, true);
  assert.deepEqual(preview.sending, []);
  assert.deepEqual(page.sending, ["lead"]);
  assert.equal(cache.group({ ...group, rootPath: "replacement" }), null);
  cache.saveGroup(group, { ...page, events: [] });
  assert.equal(cache.group(group), null);
  cache.saveGroup(group, page);
  cache.prune({ groups: [], identities: [], issues: [], workspaces: [] });
  assert.equal(cache.group(group), null);
});

test("relay previews are scoped to workspace, thread and creation, and never restore live sessions", () => {
  const cache = new ChatPreviews();
  const thread: RelayThreadDetailResponse = {
    meta: { specVersion: "1", workspaceId: "r", id: "shared", title: "Thread", status: "idle", lastSeq: 1,
      participantSessions: {}, createdAt: ts, updatedAt: ts },
    workspaceRootPath: "relay-root", events: [{ type: "user", text: "hello", seq: 1, ts }],
    subagents: [], activeSessionId: "old",
  };
  const catalog: CatalogResponse = {
    workspaces: [{ id: "r", name: "R", rootPath: thread.workspaceRootPath }], groups: [], identities: [], issues: [],
    relayThreads: [{ ...thread.meta, participantKeys: [] }],
  };
  cache.saveRelay(thread);
  cache.prune(catalog);
  assert.deepEqual(cache.relay("r", "shared")?.events, thread.events);
  assert.equal(cache.relay("r", "shared")?.activeSessionId, undefined);
  assert.equal(cache.relay("other", "shared"), null);
  cache.prune({ ...catalog, relayThreads: [{ ...catalog.relayThreads![0], createdAt: new Date(1).toISOString() }] });
  assert.equal(cache.relay("r", "shared"), null);
  cache.saveRelay(thread);
  cache.saveGroup(group, page);
  cache.clear();
  assert.equal(cache.relay("r", "shared"), null);
  assert.equal(cache.group(group), null);
});
