import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMsg(seq, role = seq % 2 === 1 ? "user" : "secretary") {
  return {
    id: `m-${seq}`,
    seq,
    ts: `2026-12-23T02:00:${String(seq).padStart(2, "0")}.000Z`,
    role,
    text: `message #${seq}`,
  };
}

function makeState(id, chat) {
  return {
    config: { id, name: `Secretary ${id}`, enabled: true, identity: "id-1" },
    session: { state: "idle", sessionId: `sess-${id}`, warnings: [], busy: false, capabilities: { interrupt: false } },
    chat,
    hasMore: false,
    oldestSeq: chat[0]?.seq ?? null,
    approvals: [],
    pendingApprovals: 0,
    managedGroupIds: [],
    soul: "",
    memory: "",
  };
}

async function loadSecretaryViewHarness() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const stubPlugin = {
    name: "secretary-view-issue149-stubs",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: [
          "let slots = [];",
          "let idx = 0;",
          "let pendingEffects = [];",
          "let cleanups = new Map();",
          "export function __unmount() {",
          "  for (const fn of cleanups.values()) fn?.();",
          "  slots = []; idx = 0; pendingEffects = []; cleanups.clear();",
          "}",
          "export function __beginRender() { idx = 0; pendingEffects = []; }",
          "export function __flushEffects() {",
          "  for (const eff of pendingEffects) {",
          "    const prev = cleanups.get(eff.slot);",
          "    if (prev) prev();",
          "    const next = eff.fn();",
          "    cleanups.set(eff.slot, typeof next === 'function' ? next : null);",
          "  }",
          "  pendingEffects = [];",
          "}",
          "const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));",
          "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
          "export const Fragment = Symbol.for('react.fragment');",
          "export function useState(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) {",
          "    const entry = { value: typeof init === 'function' ? init() : init, set: null };",
          "    entry.set = (v) => { entry.value = typeof v === 'function' ? v(entry.value) : v; };",
          "    slots[i] = entry;",
          "  }",
          "  return [slots[i].value, slots[i].set];",
          "}",
          "export function useRef(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) slots[i] = { current: init };",
          "  return slots[i];",
          "}",
          "export function useEffect(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) {",
          "    slots[i] = { deps };",
          "    pendingEffects.push({ slot: i, fn });",
          "  }",
          "}",
          "export const useLayoutEffect = useEffect;",
          "export function useMemo(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() };",
          "  return slots[i].value;",
          "}",
          "export function useCallback(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn };",
          "  return slots[i].value;",
          "}",
          "export const useSyncExternalStore = (_sub, getSnap) => getSnap();",
          "export const memo = (fn) => fn;",
          "export const forwardRef = (fn) => fn;",
          "export const jsx = createElement;",
          "export const jsxs = createElement;",
          "export default { createElement, Fragment, memo, forwardRef, useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef, useSyncExternalStore };",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react-stub",
        namespace: "weaver-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "let activeBridge = null;",
          "const listeners = new Map();",
          "export function __setBridge(b) { activeBridge = b; }",
          "export function __clearEvents() { listeners.clear(); }",
          "const stableToast = { push() {} };",
          "const stablePrefs = { preferences: { locale: 'zh-CN', theme: 'day', sendShortcut: 'enter' }, setPreferences() {} };",
          "const passthrough = (props) => ({ type: 'stub', props });",
          "export const ActionMenu = passthrough;",
          "export const ActionableErrorNotice = passthrough;",
          "export const AnimatedCollapse = passthrough;",
          "export const Button = (props) => ({ type: 'Button', props });",
          "export const ConfirmDialog = passthrough;",
          "export const CountUpMetric = passthrough;",
          "export const DetailBar = (props) => ({ type: 'DetailBar', props });",
          "export const EmptyState = (props) => ({ type: 'EmptyState', props });",
          "export const Field = passthrough;",
          "export const HelpTip = passthrough;",
          "export const LightDialog = passthrough;",
          "export const Notice = (props) => ({ type: 'Notice', props });",
          "export const PaperSegmented = passthrough;",
          "export const PaperSelect = passthrough;",
          "export const PopoverPortal = passthrough;",
          "export const Select = passthrough;",
          "export const StatusBadge = (props) => ({ type: 'StatusBadge', props });",
          "export const dialogStack = { size: () => 0, overlayCount: () => 0, subscribe: () => () => {}, registerOverlay: () => () => {}, topLayer: () => null };",
          "export const sound = { play() {} };",
          "export const isFreshValidQuotaSnapshot = () => false;",
          "export const supportsTuiResume = () => false;",
          "export const useAnchoredPopover = () => ({ anchorRef: { current: null }, popoverRef: { current: null }, place() {} });",
          "export const useAutoQuotaRefresh = () => {};",
          "export const usePaperToast = () => stableToast;",
          "export const useUiBridge = () => activeBridge;",
          "export const useUiLocale = () => 'zh-CN';",
          "export const useUiPreferences = () => stablePrefs;",
          "export const formatVortexError = (e) => (e instanceof Error ? e.message : String(e ?? ''));",
          "export const applyTurnEventToLiveTurn = (cur) => cur;",
          "export const deepEqualSlice = (a, b) => JSON.stringify(a) === JSON.stringify(b);",
          "export const buildQuotaTooltipWindows = () => [];",
          "export const formatQuotaWindowLabel = () => '';",
          "export const isPaidCreditsQuotaFallback = () => false;",
          "export const shouldOmitQuotaBucketPrefix = () => false;",
          "export const stripQuotaWindowBucketPrefix = (s) => s ?? '';",
          "export const isSnapshotAutoRefreshSkippable = () => false;",
          "export const resolveAutoRefreshResetsAt = () => null;",
          "export const resolveHarnessAutoRefreshTier = () => 'standard';",
          "export const prepareChatImageUpload = async () => ({});",
          "export const handleCommandMenuKeyDown = () => false;",
          "export const fmtEquivUsd = () => '$0';",
          "export const formatRowQuotaConsumption = () => '';",
          "export const formatQuotaWindowConsumption = () => '';",
          "export const quotaAttributionLabel = () => '';",
          "export const quotaAttributionTip = () => '';",
          "export const quotaAttributionTone = () => 'neutral';",
          "export function useUiEvent(topic, handler) {",
          "  let set = listeners.get(topic);",
          "  if (!set) listeners.set(topic, (set = new Set()));",
          "  set.clear();",
          "  set.add(handler);",
          "}",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/terminal$/ }, () => ({
        path: "term-stub",
        namespace: "term-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "term-stub" }, () => ({
        contents: "export const EmbeddedTerminalView = () => null;",
        loader: "js",
      }));
      b.onResolve(
        {
          filter:
            /^\.\/(?:SecretaryChatList|SecretaryApprovals|SecretaryUsageDrawer|SecretaryManagedGroupsBar|GroupFallbackBanner|MemberTelemetryChip|QuotaAlertPill|RightPreviewPane|FallbackAvatarBadge)\.js$/,
        },
        (args) => ({ path: args.path, namespace: "child-stub" }),
      );
      b.onLoad({ filter: /.*/, namespace: "child-stub" }, () => ({
        contents: [
          "let lastChatListProps = null;",
          "export function __getChatListProps() { return lastChatListProps; }",
          "export const SecretaryChatList = (props) => { lastChatListProps = props; return { type: 'SecretaryChatList', props }; };",
          "export const SecretaryApprovals = () => null;",
          "export const SecretaryUsageDrawer = () => null;",
          "export const SecretaryManagedGroupsBar = () => null;",
          "export const SecretaryFallbackBanner = () => null;",
          "export const MemberTelemetryChip = () => null;",
          "export const QuotaAlertPill = () => null;",
          "export const buildSecretaryQuotaRefreshCall = () => null;",
          "export const RightPreviewPane = () => null;",
          "export const FallbackAvatarBadge = () => null;",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/v21-widgets\.js$/ }, () => ({
        path: "widgets-stub",
        namespace: "widgets-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "widgets-stub" }, () => ({
        contents:
          "const stableCtx = { adapterCapabilities: {}, mergeQuotaSnapshots() {}, quotaMap: new Map() }; export const useWrittenIdentityContext = () => stableCtx; export const AvatarBadge = () => null;",
        loader: "js",
      }));
    },
  };
  const built = await esbuild({
    stdin: {
      contents:
        'export { __unmount, __beginRender, __flushEffects } from "react";\n' +
        'export { __setBridge, __clearEvents } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { __getChatListProps } from "./SecretaryChatList.js";\n' +
        'export { clearSecretarySnapshots, readSecretarySnapshot, writeSecretarySnapshot, appendMessageToSecretarySnapshot } from "./secretary-snapshot.ts";\n' +
        'export { SecretaryView } from "./SecretaryView.tsx";\n',
      resolveDir,
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [stubPlugin],
  });
  const code = built.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

function walkTree(node, fn) {
  if (!node || typeof node !== "object") return;
  fn(node);
  if (typeof node.type === "function") {
    walkTree(node.type(node.props ?? {}), fn);
  }
  const props = node.props ?? {};
  for (const key of ["children", "meta", "actions", "trailing"]) {
    const val = props[key];
    if (Array.isArray(val)) val.forEach((c) => walkTree(c, fn));
    else if (val && typeof val === "object") walkTree(val, fn);
  }
  if (Array.isArray(node.children)) node.children.forEach((c) => walkTree(c, fn));
}

describe("Issue #149 real SecretaryView component mount/unmount/retry/send counterexamples", () => {
  let mod;
  let prevWindow;
  let prevDocument;

  beforeEach(async () => {
    mod = await loadSecretaryViewHarness();
    mod.__unmount();
    mod.__clearEvents();
    mod.clearSecretarySnapshots();
    prevWindow = globalThis.window;
    prevDocument = globalThis.document;
    globalThis.window = {
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
    };
  });

  function renderView(overrides = {}) {
    mod.__beginRender();
    const tree = mod.SecretaryView({
      secretaryId: "sec-1",
      groups: [],
      identities: [{ id: "identity:id-1", ref: { identity: "id-1" }, name: "Neko", targetId: "codex-cli", harnessId: "codex-cli", issues: [] }],
      refreshSignal: 0,
      visible: true,
      onRefreshList: async () => {},
      onOpenWorkspace() {},
      onOpenSecretaryConfig() {},
      onStatus() {},
      ...overrides,
    });
    mod.__flushEffects();
    walkTree(tree, () => {});
    return tree;
  }

  it("Counterexample 1: unmounting while initial stale-snapshot refresh is pending does NOT overwrite cache, and remounting converges to seq 1..3", async () => {
    try {
      const stale = [makeMsg(1), makeMsg(2)];
      mod.writeSecretarySnapshot("sec-1", {
        state: makeState("sec-1", stale),
        chatMessages: stale,
        hasMore: false,
        oldestSeq: 1,
      });

      const getDeferred1 = createDeferred();
      let getCount = 0;
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") {
            getCount += 1;
            if (getCount === 1) return getDeferred1.promise;
            return makeState("sec-1", [makeMsg(1), makeMsg(2), makeMsg(3, "secretary")]);
          }
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });

      // Mount #1 hydrates stale snapshot seq 1..2 while secretary.get #1 stays pending.
      renderView();
      assert.deepEqual(mod.__getChatListProps().messages.map((m) => m.seq), [1, 2]);

      // Meanwhile cache advances to seq 1..3 (e.g. from another action/send) BEFORE mount #1 unmounts.
      mod.appendMessageToSecretarySnapshot("sec-1", makeMsg(3, "user"));

      // User switches away immediately while secretary.get #1 is still in flight!
      mod.__unmount();

      // Cache MUST NOT have been clobbered back to stale [1, 2]!
      assert.deepEqual(mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq), [1, 2, 3]);

      // Late settle of cancelled getDeferred1 has no effect; remount fetches fresh [1, 2, 3].
      getDeferred1.resolve(makeState("sec-1", stale));
      await new Promise((r) => setTimeout(r, 0));

      renderView();
      await new Promise((r) => setTimeout(r, 10));
      renderView();
      assert.deepEqual(mod.__getChatListProps().messages.map((m) => m.seq), [1, 2, 3]);
    } finally {
      mod.__unmount();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it("Counterexample 2: stale snapshot refresh failure preserves readable history, renders sync-error notice with Retry button, and converges on retry", async () => {
    try {
      const stale = [makeMsg(1), makeMsg(2)];
      mod.writeSecretarySnapshot("sec-1", {
        state: makeState("sec-1", stale),
        chatMessages: stale,
        hasMore: false,
        oldestSeq: 1,
      });

      let getCalls = 0;
      const statusCalls = [];
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") {
            getCalls += 1;
            if (getCalls === 1) throw new Error("backend sync timeout");
            return makeState("sec-1", [makeMsg(1), makeMsg(2), makeMsg(3), makeMsg(4)]);
          }
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });

      renderView({
        catalogLastCompletedSeq: 4,
        onStatus: (text, isErr) => statusCalls.push({ text, isErr }),
      });
      await new Promise((r) => setTimeout(r, 10));

      const afterFailTree = renderView({
        catalogLastCompletedSeq: 4,
        onStatus: (text, isErr) => statusCalls.push({ text, isErr }),
      });

      // Old messages remain visible (zero empty-state flash!).
      assert.deepEqual(mod.__getChatListProps().messages.map((m) => m.seq), [1, 2]);
      assert.ok(statusCalls.some((c) => c.isErr && /backend sync timeout/.test(c.text)));

      // Explicit sync-error notice and Retry button MUST be rendered!
      let syncErrorNode = null;
      let retryBtn = null;
      walkTree(afterFailTree, (node) => {
        if (node.props?.["data-secretary-sync-error"] === "true") syncErrorNode = node;
        if (node.props?.["data-action"] === "retry-secretary-sync") retryBtn = node;
      });
      assert.ok(syncErrorNode, "Expected data-secretary-sync-error notice");
      assert.ok(retryBtn?.props?.onClick, "Expected retry-secretary-sync button");

      // Click Retry -> succeeds with seq 1..4 and clears error notice!
      retryBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
      const afterRetryTree = renderView({ catalogLastCompletedSeq: 4 });
      assert.deepEqual(mod.__getChatListProps().messages.map((m) => m.seq), [1, 2, 3, 4]);
      let stillHasError = false;
      walkTree(afterRetryTree, (node) => {
        if (node.props?.["data-secretary-sync-error"] === "true") stillHasError = true;
      });
      assert.equal(stillHasError, false);
    } finally {
      mod.__unmount();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it("Counterexample 3: handleSend followed by immediate unmount still writes res.message into cache so remount shows seq 3 on Frame 1, and commandResult without message evicts cache", async () => {
    try {
      const initial = [makeMsg(1), makeMsg(2)];
      mod.writeSecretarySnapshot("sec-1", {
        state: makeState("sec-1", initial),
        chatMessages: initial,
        hasMore: false,
        oldestSeq: 1,
      });

      const sendDeferred = createDeferred();
      const getDeferred = createDeferred();
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") return getDeferred.promise;
          if (method === "secretary.chat.send") return sendDeferred.promise;
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });

      renderView();
      const sendPromise = mod.__getChatListProps().onSend(undefined, undefined, "new prompt before switch");

      // User immediately switches away (unmounts) BEFORE secretary.chat.send settles!
      mod.__unmount();

      // RPC now returns the persisted seq 3 message.
      sendDeferred.resolve({ messageId: "m-3", seq: 3, message: makeMsg(3, "user") });
      await sendPromise;

      // Snapshot cache MUST immediately include seq 3!
      assert.deepEqual(mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq), [1, 2, 3]);

      // Remounting SecretaryView shows seq 3 on Frame 1 (even while secretary.get is still pending)!
      renderView();
      assert.deepEqual(mod.__getChatListProps().messages.map((m) => m.seq), [1, 2, 3]);
      mod.__unmount();

      // Sub-case: commandResult without res.message (e.g. /handoff) after unmount evicts stale snapshot!
      const cmdDeferred = createDeferred();
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") return createDeferred().promise;
          if (method === "secretary.chat.send") return cmdDeferred.promise;
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });
      renderView();
      const cmdPromise = mod.__getChatListProps().onSend(undefined, "slash", "/handoff");
      mod.__unmount();
      cmdDeferred.resolve({ commandResult: { kind: "handoff", command: "/handoff", notice: "ok" } });
      await cmdPromise;
      assert.equal(mod.readSecretarySnapshot("sec-1"), null);
    } finally {
      mod.__unmount();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it("BULL/B-01: pre-send in-flight secretary.get resolving after send receipt does NOT regress cached [1,2,3] back to [1,2]", async () => {
    try {
      let getCall = 0;
      const staleGet2 = createDeferred();
      const postSendGet3 = createDeferred();
      const sendDef = createDeferred();

      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") {
            getCall += 1;
            if (getCall === 1) return makeState("sec-1", [makeMsg(1), makeMsg(2)]);
            if (getCall === 2) return staleGet2.promise;
            return postSendGet3.promise;
          }
          if (method === "secretary.chat.send") return sendDef.promise;
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });

      // 1. Initial fresh load [1,2].
      renderView();
      await new Promise((r) => setTimeout(r, 15));
      renderView();
      assert.deepEqual(mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq), [1, 2]);

      // 2. Trigger a background refresh (get #2 hangs) and then send a new message (seq 3).
      renderView({ refreshSignal: 1 });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(getCall, 2);

      const sendPromise = mod.__getChatListProps().onSend(undefined, undefined, "seq 3 prompt");
      sendDef.resolve({ messageId: "m-3", seq: 3, message: makeMsg(3, "user") });
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq), [1, 2, 3]);

      // 3. Stale get #2 (started BEFORE send receipt) now resolves with [1,2] while post-send get #3 is still in flight!
      staleGet2.resolve(makeState("sec-1", [makeMsg(1), makeMsg(2)]));
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(
        mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq),
        [1, 2, 3],
        "stale pre-send secretary.get must NOT roll cache back to [1,2]",
      );

      // 4. Unmount before post-send get #3 returns -> cache MUST still preserve [1,2,3], and remount Frame 1 shows [1,2,3].
      mod.__unmount();
      postSendGet3.resolve(makeState("sec-1", [makeMsg(1), makeMsg(2), makeMsg(3, "user")]));
      await sendPromise;
      assert.deepEqual(mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq), [1, 2, 3]);

      renderView();
      assert.deepEqual(mod.__getChatListProps().messages.map((m) => m.seq), [1, 2, 3]);
    } finally {
      mod.__unmount();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it("BULL/B-01 (/handoff) & BEAR/B-4: /handoff revokes unmount snapshot write-back; sending before fresh load then unmounting never overwrites cache with stale stateRef", async () => {
    try {
      // Part A: Fresh [1,2], then /handoff returns commandResult (no message), immediately unmount before post-handoff get resolves.
      let getCall = 0;
      const postHandoffGet = createDeferred();
      const handoffSend = createDeferred();
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") {
            getCall += 1;
            if (getCall === 1) return makeState("sec-1", [makeMsg(1), makeMsg(2)]);
            return postHandoffGet.promise;
          }
          if (method === "secretary.chat.send") return handoffSend.promise;
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });
      renderView();
      await new Promise((r) => setTimeout(r, 15));
      renderView();
      assert.deepEqual(mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq), [1, 2]);

      const handoffPromise = mod.__getChatListProps().onSend(undefined, "slash", "/handoff");
      handoffSend.resolve({ commandResult: { kind: "handoff", command: "/handoff", notice: "ok" } });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(mod.readSecretarySnapshot("sec-1"), null, "/handoff must evict cached snapshot");

      // Unmount while post-handoff secretary.get is still pending -> MUST NOT write back pre-handoff [1,2]!
      mod.__unmount();
      postHandoffGet.resolve(makeState("sec-1", []));
      await handoffPromise;
      assert.equal(mod.readSecretarySnapshot("sec-1"), null, "unmount after /handoff eviction must NOT restore stale [1,2] snapshot");

      // Part B (BEAR/B-4): Hydrated from stale snapshot [1,2] with initial get still pending; send seq 3 while mounted then unmount!
      mod.writeSecretarySnapshot("sec-1", {
        state: makeState("sec-1", [makeMsg(1), makeMsg(2)]),
        chatMessages: [makeMsg(1), makeMsg(2)],
        hasMore: false,
        oldestSeq: 1,
      });
      const pendingInitGet = createDeferred();
      const pendingPostSendGet = createDeferred();
      let b4GetCalls = 0;
      const sendB4 = createDeferred();
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "secretary.get") {
            b4GetCalls += 1;
            return b4GetCalls === 1 ? pendingInitGet.promise : pendingPostSendGet.promise;
          }
          if (method === "secretary.chat.send") return sendB4.promise;
          if (method === "secretary.usage.get") return { secretaryId: "sec-1", cumulative: { totals: { totalTokens: 0, requests: 0 } } };
          return {};
        },
      });
      renderView();
      const b4SendPromise = mod.__getChatListProps().onSend(undefined, undefined, "send while stale");
      sendB4.resolve({ messageId: "m-3", seq: 3, message: makeMsg(3, "user") });
      await new Promise((r) => setTimeout(r, 15));
      // Unmount BEFORE fresh secretary.get settles: unmount must NOT write stale stateRef ([1,2]) back over cached [1,2,3]!
      mod.__unmount();
      pendingInitGet.resolve(makeState("sec-1", [makeMsg(1), makeMsg(2)]));
      pendingPostSendGet.resolve(makeState("sec-1", [makeMsg(1), makeMsg(2), makeMsg(3, "user")]));
      await b4SendPromise;
      assert.deepEqual(
        mod.readSecretarySnapshot("sec-1").state.chat.map((m) => m.seq),
        [1, 2, 3],
        "unmount before fresh load after send must preserve [1,2,3] and never overwrite with stale stateRef",
      );
    } finally {
      mod.__unmount();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });
});
