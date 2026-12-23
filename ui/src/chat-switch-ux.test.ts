import * as assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import type { ChatMessage, CliGroup, GroupSummary, SecretaryMessage } from "./types.js";
import { useProgressiveChatWindow } from "./useProgressiveChatWindow.js";

let hooksRegistered = false;
function ensureUnifiedReactAndTerminalStub(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;
  const req = createRequire(import.meta.url);
  const resolvedMap: Record<string, string> = {
    react: pathToFileURL(req.resolve("react")).href,
    "react/jsx-runtime": pathToFileURL(req.resolve("react/jsx-runtime")).href,
    "react/jsx-dev-runtime": pathToFileURL(req.resolve("react/jsx-dev-runtime")).href,
    "react-dom": pathToFileURL(req.resolve("react-dom")).href,
    "react-dom/client": pathToFileURL(req.resolve("react-dom/client")).href,
    "@hikoo-core/ai-weaver-ui/terminal":
      "data:text/javascript,export%20const%20EmbeddedTerminalView%20%3D%20()%20%3D%3E%20null%3B",
  };
  const loaderSource = `
    const resolvedMap = ${JSON.stringify(resolvedMap)};
    export async function resolve(specifier, context, nextResolve) {
      if (Object.prototype.hasOwnProperty.call(resolvedMap, specifier)) {
        return { url: resolvedMap[specifier], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript;base64,${Buffer.from(loaderSource).toString("base64")}`);
}

const DEFAULT_PREFS: UiPreferences = {
  locale: "zh-CN",
  theme: "day",
  density: "comfortable",
  motion: "system",
  sound: false,
  startupLanding: "catalog",
  sendShortcut: "enter",
  tabTransition: "partition",
  windowFrame: "book",
  transcriptLayout: "editorial",
  aiContextBadgeIcon: "spark",
  chatImageLimit: 10,
  showEvalDistillActions: false,
  quotaAutoRefresh: false,
  confirmBeforeSave: false,
  feedbackOrb: false,
};

function createFakeRaf() {
  let seq = 0;
  const queue = new Map<number, () => void>();
  let cancelledCount = 0;
  return {
    requestAnimationFrame(cb: () => void): number {
      const id = ++seq;
      queue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number): void {
      if (queue.delete(id)) cancelledCount += 1;
    },
    flushNextFrame(): number {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, cb] of entries) cb();
      return entries.length;
    },
    pendingCount: () => queue.size,
    cancelledCount: () => cancelledCount,
  };
}

class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument | null = null;

  constructor(nodeType: number, ownerDocument: FakeDocument | null = null) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  append(...nodes: Array<FakeNode | string>): void {
    for (const item of nodes) {
      if (typeof item === "string") {
        if (this.ownerDocument) this.appendChild(new FakeText(item, this.ownerDocument));
      } else if (item) {
        if (item.nodeType === 11) {
          for (const child of [...item.childNodes]) this.appendChild(child);
        } else {
          this.appendChild(item);
        }
      }
    }
  }

  replaceChildren(...nodes: Array<FakeNode | string>): void {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...nodes);
  }

  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  private _value: string;
  constructor(value: string, doc: FakeDocument) {
    super(3, doc);
    this._value = String(value);
  }
  get nodeValue(): string { return this._value; }
  set nodeValue(v: string) { this._value = String(v); }
  get data(): string { return this._value; }
  set data(v: string) { this._value = String(v); }
  get textContent(): string { return this._value; }
  set textContent(v: string) { this._value = String(v); }
}

class FakeComment extends FakeNode {
  nodeValue: string;
  constructor(value: string, doc: FakeDocument) {
    super(8, doc);
    this.nodeValue = String(value);
  }
}

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

class FakeElement extends FakeNode {
  tagName: string;
  nodeName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> & {
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
    getPropertyValue: (k: string) => string;
  };
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 1000;
  clientHeight = 600;
  clientWidth = 1000;
  offsetHeight = 40;
  offsetWidth = 200;
  value = "";
  checked = false;
  disabled = false;
  tabIndex = 0;
  inert = false;
  private _listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  readonly dataset: Record<string, string | undefined>;
  readonly classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };

  constructor(tag: string, doc: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.namespaceURI = ns;

    const self = this;
    const styleMap = new Map<string, string>();
    this.style = Object.assign({} as Record<string, unknown>, {
      setProperty(k: string, v: string) {
        styleMap.set(k, String(v));
        (this as Record<string, unknown>)[k] = String(v);
      },
      removeProperty(k: string) {
        styleMap.delete(k);
        delete (this as Record<string, unknown>)[k];
      },
      getPropertyValue(k: string) {
        return styleMap.get(k) ?? "";
      },
    });
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        return self.attributes.get(`data-${camelToKebab(prop)}`);
      },
      set(_t, prop, val) {
        if (typeof prop === "string") {
          self.attributes.set(`data-${camelToKebab(prop)}`, String(val));
        }
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === "string") {
          self.attributes.delete(`data-${camelToKebab(prop)}`);
        }
        return true;
      },
    });

    this.classList = {
      add: (...names) => {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        self.className = [...set].join(" ");
      },
      remove: (...names) => {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        self.className = [...set].join(" ");
      },
      toggle: (name, force) => {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        const has = set.has(name);
        const next = force !== undefined ? force : !has;
        if (next) set.add(name);
        else set.delete(name);
        self.className = [...set].join(" ");
        return next;
      },
      contains: (name) => self.className.split(/\s+/).filter(Boolean).includes(name),
    };
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(v: string) {
    this.attributes.set("class", String(v ?? ""));
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(v: string) {
    this.attributes.set("id", String(v ?? ""));
  }

  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof FakeText ? c.nodeValue : c instanceof FakeElement ? c.textContent : ""))
      .join("");
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== "" && v != null && this.ownerDocument) {
      this.appendChild(new FakeText(String(v), this.ownerDocument));
    }
  }

  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(v: string) {
    this.textContent = String(v ?? "");
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) ?? null) : null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  addEventListener(type: string, fn: (...args: unknown[]) => void): void {
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (...args: unknown[]) => void): void {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(evt: { type: string }): boolean {
    for (const fn of this._listeners.get(evt.type) ?? []) fn(evt);
    return true;
  }

  focus(): void {}
  blur(): void {}
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 200, bottom: 40, width: 200, height: 40, x: 0, y: 0, toJSON() { return this; } };
  }
  getClientRects() { return []; }
  closest(): FakeElement | null { return null; }
  matches(): boolean { return false; }
  querySelector(): FakeElement | null { return null; }
  querySelectorAll(): FakeElement[] { return []; }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  activeElement: FakeElement | null = null;
  hidden = false;
  defaultView: Record<string, unknown> = {};

  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }
  createTextNode(v: string): FakeText {
    return new FakeText(v, this);
  }
  createComment(v: string): FakeComment {
    return new FakeComment(v, this);
  }
  createDocumentFragment(): FakeNode {
    return new FakeNode(11, this);
  }
  getElementById(): FakeElement | null { return null; }
  querySelector(): FakeElement | null { return null; }
  querySelectorAll(): FakeElement[] { return []; }
  addEventListener(): void {}
  removeEventListener(): void {}
}

function findElements(root: FakeNode, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) out.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return out;
}

function invokeReactOnClick(el: FakeElement): void {
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (!propsKey) throw new Error(`Missing __reactProps$ on <${el.tagName}>`);
  const props = (el as unknown as Record<string, Record<string, unknown>>)[propsKey];
  if (typeof props?.onClick !== "function") {
    throw new Error(`Missing onClick handler on <${el.tagName}>`);
  }
  (props.onClick as (e: unknown) => void)({
    preventDefault() {},
    stopPropagation() {},
    currentTarget: el,
    target: el,
  });
}

function createFakeBridge(invokeImpl: (method: string, params?: unknown) => Promise<unknown>): UiBridge {
  return {
    invoke: invokeImpl as UiBridge["invoke"],
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_PREFS,
    setPreferences: async (patch) => ({ ...DEFAULT_PREFS, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

function withFakeDom<T>(fn: (ctx: { doc: FakeDocument; container: FakeElement; raf: ReturnType<typeof createFakeRaf> }) => Promise<T>): Promise<T> {
  const raf = createFakeRaf();
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  class StubIFrame extends FakeElement {}
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const keys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "document",
    "window",
    "Element",
    "HTMLElement",
    "Node",
    "HTMLIFrameElement",
    "ResizeObserver",
    "IntersectionObserver",
    "MutationObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
    "matchMedia",
    "getComputedStyle",
  ] as const;
  const saved = new Map<string, { existed: boolean; value: unknown }>();
  const g = globalThis as Record<string, unknown>;
  for (const k of keys) {
    saved.set(k, { existed: Object.prototype.hasOwnProperty.call(g, k), value: g[k] });
  }

  const fakeStorage = {
    _data: new Map<string, string>(),
    getItem(k: string) { return this._data.get(k) ?? null; },
    setItem(k: string, v: string) { this._data.set(k, String(v)); },
    removeItem(k: string) { this._data.delete(k); },
  };
  const fakeWindow: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: StubIFrame,
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    ResizeObserver: StubResizeObserver,
    IntersectionObserver: StubResizeObserver,
    MutationObserver: StubResizeObserver,
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: fakeStorage,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 2,
    location: { hash: "", href: "http://127.0.0.1/" },
  };
  doc.defaultView = fakeWindow;

  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.window = fakeWindow;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.Node = FakeNode;
  g.HTMLIFrameElement = StubIFrame;
  g.ResizeObserver = StubResizeObserver;
  g.IntersectionObserver = StubResizeObserver;
  g.MutationObserver = StubResizeObserver;
  g.requestAnimationFrame = raf.requestAnimationFrame;
  g.cancelAnimationFrame = raf.cancelAnimationFrame;
  g.localStorage = fakeStorage;
  g.matchMedia = fakeWindow.matchMedia;
  g.getComputedStyle = fakeWindow.getComputedStyle;

  return fn({ doc, container, raf }).finally(() => {
    for (const k of keys) {
      const entry = saved.get(k)!;
      if (entry.existed) g[k] = entry.value;
      else delete g[k];
    }
  });
}

describe("v0.1.6 Wave 1 real React 19 evidence: 3-surface frame-1=18, stagger cancel, and sidebar Option 1 + memo", () => {
  it("Counterexample 1A: useProgressiveChatWindow resets synchronously to 18 on same-component switch (60 -> 18, zero leak) and cancels rAF on fast switch", async () => {
    await withFakeDom(async ({ container, raf }) => {
      const observed: Array<{ sessionKey: string; visibleCount: number; isHydrating: boolean }> = [];
      let latestExpand: ((n: number) => void) | null = null;

      function Probe(props: { sessionKey: string; totalCount: number; steadyCount: number }) {
        const res = useProgressiveChatWindow(props);
        observed.push({ sessionKey: props.sessionKey, visibleCount: res.visibleCount, isHydrating: res.isHydrating });
        latestExpand = res.expandToCount;
        return React.createElement("div", { "data-visible": String(res.visibleCount) });
      }

      const root = createRoot(container as unknown as Element);
      try {
        // Session A (80 msgs, Group steadyCount=60): Frame 1 = 18, after 1 rAF = 60.
        await React.act(async () => {
          root.render(React.createElement(Probe, { sessionKey: "group:A", totalCount: 80, steadyCount: 60 }));
        });
        assert.equal(observed.at(-1)?.visibleCount, 18);
        assert.equal(observed.at(-1)?.isHydrating, true);

        await React.act(async () => {
          assert.equal(raf.flushNextFrame(), 1);
        });
        assert.equal(observed.at(-1)?.visibleCount, 60);
        assert.equal(observed.at(-1)?.isHydrating, false);

        // Switch SAME component instance A (60) -> B (80): Frame 1 MUST be synchronously 18 (zero 60-row leak)!
        const beforeSwitchLen = observed.length;
        await React.act(async () => {
          root.render(React.createElement(Probe, { sessionKey: "group:B", totalCount: 80, steadyCount: 60 }));
        });
        const firstRenderOfB = observed[beforeSwitchLen];
        assert.equal(firstRenderOfB?.sessionKey, "group:B");
        assert.equal(firstRenderOfB?.visibleCount, 18, "First render after switch must synchronously clamp to 18");
        assert.equal(raf.pendingCount(), 1);

        // Fast switch B -> C before B's rAF fires: B's rAF MUST be cancelled!
        await React.act(async () => {
          root.render(React.createElement(Probe, { sessionKey: "secretary:C", totalCount: 80, steadyCount: Number.POSITIVE_INFINITY }));
        });
        assert.equal(observed.at(-1)?.visibleCount, 18);
        assert.ok(raf.cancelledCount() >= 1);

        // Hydrate C: 18 -> 63 -> 80 across 2 rAFs.
        await React.act(async () => { assert.equal(raf.flushNextFrame(), 1); });
        assert.equal(observed.at(-1)?.visibleCount, 63);
        await React.act(async () => { assert.equal(raf.flushNextFrame(), 1); });
        assert.equal(observed.at(-1)?.visibleCount, 80);
        assert.equal(observed.at(-1)?.isHydrating, false);

        // Incoming message #81 appears immediately once hydrated.
        await React.act(async () => {
          root.render(React.createElement(Probe, { sessionKey: "secretary:C", totalCount: 81, steadyCount: Number.POSITIVE_INFINITY }));
        });
        assert.equal(observed.at(-1)?.visibleCount, 81);

        // Quote jump expandToCount(80) on fresh session expands immediately.
        await React.act(async () => {
          root.render(React.createElement(Probe, { sessionKey: "relay:D", totalCount: 80, steadyCount: Number.POSITIVE_INFINITY }));
        });
        assert.equal(observed.at(-1)?.visibleCount, 18);
        await React.act(async () => { latestExpand!(80); });
        assert.equal(observed.at(-1)?.visibleCount, 80);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Three-surface real React 19 render: ChatTimeline, SecretaryChatList, and RelayWorkspaceView each render strictly 18 rows on frame 1 (out of 80) and hydrate to 60/80 via rAF", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { ChatPreviews }, { ChatTimeline }, { SecretaryChatList }, { RelayWorkspaceView }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./chat-previews.js"),
      import("./ChatTimeline.js"),
      import("./SecretaryChatList.js"),
      import("./RelayWorkspaceView.js"),
    ]);
    await withFakeDom(async ({ container, raf }) => {
      const countRenderedMessages = () =>
        findElements(container, (el) => el.tagName === "ARTICLE" && el.hasAttribute("data-msg-id")).length;

      const wrap = (bridge: UiBridge, child: React.ReactElement) =>
        React.createElement(UiBridgeProvider, {
          bridge,
          children: React.createElement(PaperToastProvider, { children: child }),
        });

      // 1) ChatTimeline (Group chat): 80 messages -> Frame 1 = 18 rows -> rAF 1 = 60 rows.
      const groupBridge = createFakeBridge(async () => ({}));
      const groupMsgs: ChatMessage[] = Array.from({ length: 80 }, (_, i) => ({
        type: "message",
        seq: i + 1,
        id: `gm-${i + 1}`,
        ts: `2026-12-23T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        from: i % 2 === 0 ? "user" : "lead",
        text: `Group message #${i + 1}`,
        mentions: [],
        rootUserMessageId: "gm-1",
      }));
      const groupObj = {
        specVersion: "1" as const,
        name: "Perf Group",
        leadMemberId: "lead",
        rules: "",
        members: [{ id: "lead", name: "Lead", role: "lead", harness: "codex-cli" }],
      };
      const root1 = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root1.render(
            wrap(
              groupBridge,
              React.createElement(ChatTimeline, {
                workspaceId: "ws-perf",
                group: groupObj,
                chat: { group: groupObj, events: groupMsgs, cursors: {}, sending: [], steering: [] },
                knownDocNames: new Set<string>(),
                scrollSignal: 0,
                onOpenDoc() {},
                onQuote() {},
                onResend: async () => {},
                onStatus() {},
              }),
            ),
          );
        });
        assert.equal(countRenderedMessages(), 18, "ChatTimeline frame 1 must render strictly 18 rows");
        await React.act(async () => { assert.ok(raf.flushNextFrame() >= 1); });
        assert.equal(countRenderedMessages(), 60, "ChatTimeline frame 2 must hydrate to 60 rows");
      } finally {
        await React.act(async () => { root1.unmount(); });
      }

      // 2) SecretaryChatList: 80 messages -> Frame 1 = 18 rows -> rAF 1 = 63 -> rAF 2 = 80 rows.
      const secMsgs: SecretaryMessage[] = Array.from({ length: 80 }, (_, i) => ({
        id: `sm-${i + 1}`,
        seq: i + 1,
        ts: `2026-12-23T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        role: i % 2 === 0 ? "user" : "secretary",
        text: `Secretary message #${i + 1}`,
      }));
      const root2 = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root2.render(
            wrap(
              groupBridge,
              React.createElement(SecretaryChatList, {
                scrollRef: { current: null },
                secretaryId: "sec-perf",
                secretaryName: "Neko",
                messages: secMsgs,
                allMessages: secMsgs,
                hasMore: false,
                loadingMore: false,
                activeBusy: false,
                liveTurn: null,
                canSend: true,
                sending: false,
                draft: "",
                managedOverview: [],
                onRefreshOverview() {},
                onScroll() {},
                onLoadOlder() {},
                onOpenWorkspace() {},
                onDraftChange() {},
                onSend() {},
                onStatus() {},
              }),
            ),
          );
        });
        assert.equal(countRenderedMessages(), 18, "SecretaryChatList frame 1 must render strictly 18 rows");
        await React.act(async () => { assert.ok(raf.flushNextFrame() >= 1); });
        assert.equal(countRenderedMessages(), 63);
        await React.act(async () => { assert.ok(raf.flushNextFrame() >= 1); });
        assert.equal(countRenderedMessages(), 80, "SecretaryChatList hydrates cleanly to all 80 rows");
      } finally {
        await React.act(async () => { root2.unmount(); });
      }

      // 3) RelayWorkspaceView: 80 cached preview events -> Frame 1 = 18 rows -> rAF 1 = 63 -> rAF 2 = 80 rows.
      const relayEvents = Array.from({ length: 80 }, (_, i) =>
        i % 2 === 0
          ? { type: "user" as const, seq: i + 1, ts: "2026-12-23T01:00:00.000Z", text: `User ${i + 1}` }
          : {
              type: "assistant" as const,
              seq: i + 1,
              ts: "2026-12-23T01:00:01.000Z",
              displayName: "Neko",
              identityRef: { harness: "codex-cli" },
              text: `Assistant ${i + 1}`,
              syncMode: "delta" as const,
            },
      );
      const relayDetail = {
        meta: {
          specVersion: "1" as const,
          workspaceId: "ws-r",
          id: "th-1",
          title: "Relay Perf",
          status: "idle" as const,
          lastSeq: 80,
          participantSessions: {},
          createdAt: "2026-12-23T00:00:00.000Z",
          updatedAt: "2026-12-23T01:00:00.000Z",
        },
        workspaceRootPath: "/repo",
        events: relayEvents,
        subagents: [],
      };
      const previews = new ChatPreviews();
      previews.saveRelay(relayDetail);
      const relayBridge = createFakeBridge(async () => relayDetail);
      const root3 = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root3.render(
            wrap(
              relayBridge,
              React.createElement(RelayWorkspaceView, {
                previews,
                workspaceId: "ws-r",
                threadId: "th-1",
                identities: [],
                refreshSignal: 0,
                visible: true,
                onOpenWorkspace() {},
                onRefreshCatalog: async () => {},
                onDeleted() {},
                onStatus() {},
              }),
            ),
          );
        });
        assert.equal(countRenderedMessages(), 18, "RelayWorkspaceView frame 1 must render strictly 18 rows");
        await React.act(async () => { assert.ok(raf.flushNextFrame() >= 1); });
        assert.equal(countRenderedMessages(), 63);
        await React.act(async () => { assert.ok(raf.flushNextFrame() >= 1); });
        assert.equal(countRenderedMessages(), 80, "RelayWorkspaceView hydrates cleanly to all 80 rows");
      } finally {
        await React.act(async () => { root3.unmount(); });
      }
    });
  });

  it("Counterexample 1B: rapid project group switches G1 -> G2 -> G3 within 100ms cancel deferred docs.list with 0 wasted calls and 0 stale data", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ UiBridgeProvider }, { useWorkspaceDocs }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./useWorkspaceDocs.js"),
    ]);
    await withFakeDom(async ({ container }) => {
      const requestedWorkspaces: string[] = [];
      const bridge = createFakeBridge(async (method, params) => {
        if (method === "docs.list") {
          const wsId = (params as { workspaceId: string }).workspaceId;
          requestedWorkspaces.push(wsId);
          return { docsDir: `${wsId}/docs`, groups: [], ungrouped: [] };
        }
        return {};
      });

      function DocsProbe({ wsId }: { wsId: string }) {
        useWorkspaceDocs(wsId, 0, { immediate: false, ready: true, delayMs: 80 });
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        const renderWs = async (wsId: string) => {
          await React.act(async () => {
            root.render(
              React.createElement(UiBridgeProvider, {
                bridge,
                children: React.createElement(DocsProbe, { wsId }),
              }),
            );
          });
        };

        await renderWs("G1");
        await new Promise((r) => setTimeout(r, 25));
        await renderWs("G2");
        await new Promise((r) => setTimeout(r, 25));
        await renderWs("G3");
        assert.deepEqual(requestedWorkspaces, [], "No deferred docs.list should fire before stagger settles");

        await React.act(async () => {
          await new Promise((r) => setTimeout(r, 120));
        });
        assert.deepEqual(requestedWorkspaces, ["G3"], "Only settled workspace G3 may invoke docs.list (0 wasted calls for G1/G2)");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("GroupListPane real React 19 render: Option 1 hides chevron for 0-running groups, excludes stopped/idle, exposes CLI panes, and keeps non-changing rows memoized across selectedId switches", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ UiBridgeProvider }, { SessionListPane }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./GroupListPane.js"),
    ]);
    await withFakeDom(async ({ container }) => {
      const bridge = createFakeBridge(async () => ({}));
      const clickedCliPanes: Array<[string, string]> = [];
      const clickedGroupMembers: Array<[string, string]> = [];
      const stableCallbacks = {
        onSelectGroup() {},
        onSelectGroupMember(wsId: string, memberId: string) { clickedGroupMembers.push([wsId, memberId]); },
        onSelectSecretary() {},
        onSelectRelay() {},
        onSelectCliGroup() {},
        onSelectCliPane(gId: string, pId: string) { clickedCliPanes.push([gId, pId]); },
        onManageSecretaries() {},
        onCreateSecretary() {},
        onCreateGroup() {},
        onCreateCliGroup() {},
        onOpenSecretaryConfig() {},
        onOpenGroupConfig() {},
        onCreateRelay() {},
        onTogglePin() {},
        onToggleArchive() {},
        onGroupLifecycle() {},
        onGroupAssignTask() {},
        onSecretaryQuickAction() {},
        onRelayStop() {},
        onRelayRename() {},
        onRelayDelete() {},
        onCliGroupRename() {},
        onCliGroupDelete() {},
      };

      const groups: GroupSummary[] = [
        {
          workspaceId: "ws-active",
          name: "Active Team",
          rootPath: "/ws/active",
          members: 5,
          runningCount: 1,
          errorCount: 1,
          activeMembers: [
            { memberId: "m-run", name: "Coder", state: "running", harness: "codex-cli" },
            { memberId: "m-err", name: "Broken", state: "error", harness: "claude-code" },
            // Adversarial stopped/idle entries MUST be filtered out even if leaked
            { memberId: "m-idle", name: "IdleOne", state: "idle" as never },
            { memberId: "m-stop", name: "StoppedOne", state: "stopped" as never },
          ],
        },
        {
          workspaceId: "ws-idle-only",
          name: "Idle Team",
          rootPath: "/ws/idle",
          members: 3,
          runningCount: 0,
          onlineCount: 2,
          activeMembers: [
            { memberId: "m-idle2", name: "IdleOnly", state: "idle" as never },
            { memberId: "m-stop2", name: "StoppedOnly", state: "stopped" as never },
          ],
        },
      ];
      const cliGroups: CliGroup[] = [
        {
          id: "cli-1",
          name: "Dev Terminals",
          defaultCwd: "/repo/app",
          layout: {
            type: "split",
            id: "s1",
            direction: "horizontal",
            ratio: 0.5,
            first: { type: "leaf", paneId: "p1" },
            second: { type: "leaf", paneId: "p2" },
          },
          panes: [
            { id: "p1", kind: "tui", title: "Codex Main", cwd: "/repo/app", identityRef: { harness: "codex-cli" }, workspaceIsolation: false },
            { id: "p2", kind: "shell", title: "Dev Server", cwd: "/repo/app", workspaceIsolation: false },
          ],
          createdAt: "2026-12-23T00:00:00.000Z",
          updatedAt: "2026-12-23T00:00:00.000Z",
        },
      ];
      const identities = [
        { id: "harness:codex-cli", ref: { harness: "codex-cli" }, name: "Codex", default: true, targetId: "codex-cli", harnessId: "codex-cli", issues: [] },
        { id: "harness:claude-code", ref: { harness: "claude-code" }, name: "Claude Code", default: true, targetId: "claude-code", harnessId: "claude-code", issues: [] },
      ];
      const busyKeys = new Set<string>();
      const empty: never[] = [];

      // Verify React.memo keeps untouched rows from rebuilding DOM & preserves Option 1 DOM structure
      const renderCount = { total: 0 };
      function Host({ selectedId }: { selectedId: string | null }) {
        useEffect(() => { renderCount.total += 1; });
        return React.createElement(UiBridgeProvider, {
          bridge,
          children: React.createElement(SessionListPane, {
            groups,
            secretaries: empty,
            relayThreads: empty,
            cliGroups,
            cliSessions: empty,
            identities,
            idleAlerts: empty,
            selectedId,
            search: "",
            visible: true,
            busyKeys,
            ...stableCallbacks,
          }),
        });
      }

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(React.createElement(Host, { selectedId: "ws-active" }));
        });

        // Strictly 2 chevrons: ws-active (project group) + cli-1 (CLI group); ws-idle-only has NO chevron & NO sublist!
        const chevrons = findElements(container, (el) => el.tagName === "BUTTON" && el.classList.contains("wsl-row-chevron-btn"));
        assert.equal(chevrons.length, 2, "0-running project group must render NO chevron button");

        const sublists = findElements(container, (el) => el.classList.contains("wsl-sublist"));
        assert.equal(sublists.length, 2, "0-running project group must render NO sublist DOM");

        const subrows = findElements(container, (el) => el.tagName === "BUTTON" && el.classList.contains("wsl-subrow"));
        assert.deepEqual(
          subrows.map((el) => `${el.getAttribute("data-subkind")}:${el.getAttribute("data-sub-id")}`),
          ["group-member:m-run", "group-member:m-err", "cli-pane:p1", "cli-pane:p2"],
          "stopped/idle members must never appear; CLI panes must appear in layout order",
        );

        // Clicking subrows triggers exact focus callbacks.
        await React.act(async () => {
          invokeReactOnClick(subrows[0]!);
          invokeReactOnClick(subrows[3]!);
        });
        assert.deepEqual(clickedGroupMembers, [["ws-active", "m-run"]]);
        assert.deepEqual(clickedCliPanes, [["cli-1", "p2"]]);

        // Collapsing ws-active sets data-open="false" and inert on its subbody while keeping cli-1 expanded.
        await React.act(async () => {
          invokeReactOnClick(chevrons[0]!);
        });
        const expandableItems = findElements(container, (el) => el.classList.contains("wsl-expandable-item"));
        assert.equal(expandableItems.length, 2);
        assert.equal(expandableItems[0]!.getAttribute("data-open"), "false");
        assert.equal(chevrons[0]!.getAttribute("aria-expanded"), "false");
        assert.equal(expandableItems[1]!.getAttribute("data-open"), "true");
        assert.equal(chevrons[1]!.getAttribute("aria-expanded"), "true");

        // Capture idle-only row DOM element before switching selectedId (ws-active -> __cli__:cli-1).
        const idleRowBefore = findElements(container, (el) => el.classList.contains("wsl-row") && el.textContent.includes("Idle Team"))[0];
        assert.ok(idleRowBefore);
        const reactPropsKeyBefore = Object.keys(idleRowBefore).find((k) => k.startsWith("__reactProps$"));
        const reactPropsBefore = reactPropsKeyBefore ? (idleRowBefore as unknown as Record<string, unknown>)[reactPropsKeyBefore] : null;

        await React.act(async () => {
          root.render(React.createElement(Host, { selectedId: "__cli__:cli-1" }));
        });

        // Untouched Idle Team row was NOT re-rendered by React.memo (same DOM element + exact same __reactProps object)!
        const idleRowAfter = findElements(container, (el) => el.classList.contains("wsl-row") && el.textContent.includes("Idle Team"))[0];
        assert.strictEqual(idleRowAfter, idleRowBefore);
        const reactPropsAfter = reactPropsKeyBefore ? (idleRowAfter as unknown as Record<string, unknown>)[reactPropsKeyBefore] : null;
        assert.strictEqual(reactPropsAfter, reactPropsBefore, "Untouched SessionRow must not re-render across selectedId switch");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });
});
