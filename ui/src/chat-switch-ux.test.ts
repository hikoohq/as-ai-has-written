import * as assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import type { Root } from "react-dom/client";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import type { ChatMessage, CliGroup, CliGroupPane, GroupSummary, SecretaryMessage } from "./types.js";
import { useProgressiveChatWindow, type UseProgressiveChatWindowResult } from "./useProgressiveChatWindow.js";
import type { UseChatScrollAnchorResult } from "./useChatScrollAnchor.js";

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
      "data:text/javascript,export%20const%20EmbeddedTerminalView%20%3D%20()%20%3D%3E%20null%3Bexport%20const%20matchTerminalHostShortcut%20%3D%20()%20%3D%3E%20null%3B",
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

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument || cur === this.ownerDocument?.documentElement) return true;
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
  private _value = "";
  defaultValue = "";
  checked = false;
  disabled = false;
  tabIndex = 0;
  inert = false;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  private _listeners = new Map<string, Set<{ fn: (...args: unknown[]) => void; capture: boolean }>>();

  get type(): string {
    return this.attributes.get("type") ?? (this.tagName === "INPUT" ? "text" : "");
  }
  set type(v: string) {
    this.attributes.set("type", String(v ?? ""));
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? "");
  }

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

  addEventListener(type: string, fn: (...args: unknown[]) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    for (const entry of set) {
      if (entry.fn === fn && entry.capture === capture) return;
    }
    set.add({ fn, capture });
  }
  removeEventListener(type: string, fn: (...args: unknown[]) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const set = this._listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.fn === fn && entry.capture === capture) {
        set.delete(entry);
        return;
      }
    }
  }
  private _invokeListeners(evt: Record<string, unknown> & { type: string }, capture: boolean): void {
    evt.currentTarget = this;
    for (const entry of [...(this._listeners.get(evt.type) ?? [])]) {
      if (entry.capture === capture) {
        entry.fn(evt);
        if (evt._stopImmediate) break;
      }
    }
  }
  dispatchEvent(rawEvt: Record<string, unknown> & { type: string }): boolean {
    const evt: Record<string, unknown> & { type: string } = {
      bubbles: false,
      cancelable: true,
      defaultPrevented: false,
      target: this,
      srcElement: this,
      currentTarget: this,
      _stop: false,
      _stopImmediate: false,
      preventDefault() { evt.defaultPrevented = true; },
      stopPropagation() { evt._stop = true; },
      stopImmediatePropagation() { evt._stop = true; evt._stopImmediate = true; },
      ...rawEvt,
    };
    const path: FakeElement[] = [];
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) path.push(cur);
      cur = cur.parentNode;
    }
    const doc = this.ownerDocument;
    // Capture phase: document -> outermost -> target
    if (doc && !evt._stop) doc._invokeDocListeners(evt, true);
    for (let i = path.length - 1; i >= 0 && !evt._stop; i -= 1) {
      path[i]!._invokeListeners(evt, true);
    }
    // Bubble phase: target -> outermost -> document
    for (let i = 0; i < path.length && !evt._stop; i += 1) {
      if (i > 0 && !evt.bubbles) break;
      path[i]!._invokeListeners(evt, false);
    }
    if (doc && evt.bubbles && !evt._stop) doc._invokeDocListeners(evt, false);
    return !evt.defaultPrevented;
  }

  click(): void {
    this.dispatchEvent({ type: "click", bubbles: true, cancelable: true, button: 0, detail: 1 });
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
  oninput: unknown = null;
  onchange: unknown = null;
  defaultView: Record<string, unknown> = {};
  private _docListeners = new Map<string, Set<{ fn: (...args: unknown[]) => void; capture: boolean }>>();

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
  addEventListener(type: string, fn: (...args: unknown[]) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    let set = this._docListeners.get(type);
    if (!set) {
      set = new Set();
      this._docListeners.set(type, set);
    }
    for (const entry of set) {
      if (entry.fn === fn && entry.capture === capture) return;
    }
    set.add({ fn, capture });
  }
  removeEventListener(type: string, fn: (...args: unknown[]) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const set = this._docListeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.fn === fn && entry.capture === capture) {
        set.delete(entry);
        return;
      }
    }
  }
  _invokeDocListeners(evt: Record<string, unknown> & { type: string }, capture: boolean): void {
    evt.currentTarget = this;
    for (const entry of [...(this._docListeners.get(evt.type) ?? [])]) {
      if (entry.capture === capture) {
        entry.fn(evt);
        if (evt._stopImmediate) break;
      }
    }
  }
  dispatchEvent(evt: Record<string, unknown> & { type: string }): boolean {
    this._invokeDocListeners(evt, true);
    if (!evt._stop) this._invokeDocListeners(evt, false);
    return true;
  }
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

function dispatchClick(el: FakeElement): void {
  el.click();
}

function dispatchInputValue(inputEl: FakeElement, nextValue: string): void {
  const protoSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, "value")?.set;
  if (protoSetter) protoSetter.call(inputEl, nextValue);
  else inputEl.value = nextValue;
  inputEl.dispatchEvent({ type: "input", bubbles: true, cancelable: true, data: nextValue });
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

let cachedCreateRoot: ((container: Element) => Root) | null = null;

function withFakeDom<T>(
  fn: (ctx: {
    doc: FakeDocument;
    container: FakeElement;
    raf: ReturnType<typeof createFakeRaf>;
    createRoot: (container: Element) => Root;
  }) => Promise<T>,
): Promise<T> {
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
  const winListeners = new Map<string, Set<(...args: unknown[]) => void>>();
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
    addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (evt: Record<string, unknown> & { type: string }) => {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt);
      return true;
    },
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

  return (async () => {
    if (!cachedCreateRoot) {
      const mod = await import("react-dom/client");
      cachedCreateRoot = mod.createRoot as (container: Element) => Root;
    }
    try {
      return await fn({ doc, container, raf, createRoot: cachedCreateRoot });
    } finally {
      for (const k of keys) {
        const entry = saved.get(k)!;
        if (entry.existed) g[k] = entry.value;
        else delete g[k];
      }
    }
  })();
}

describe("v0.1.6 Wave 1 real React 19 evidence: 3-surface frame-1=18, stagger cancel, and sidebar Option 1 + memo", () => {
  it("Counterexample 1A: useProgressiveChatWindow resets synchronously to 18 on same-component switch (60 -> 18, zero leak) and cancels rAF on fast switch", async () => {
    await withFakeDom(async ({ container, raf, createRoot }) => {
      const observed: Array<{ sessionKey: string; visibleCount: number }> = [];
      let latestExpand: ((n: number) => void) | null = null;

      function Probe(props: { sessionKey: string; totalCount: number; steadyCount: number }) {
        const res = useProgressiveChatWindow(props);
        observed.push({ sessionKey: props.sessionKey, visibleCount: res.visibleCount });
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

        await React.act(async () => {
          assert.equal(raf.flushNextFrame(), 1);
        });
        assert.equal(observed.at(-1)?.visibleCount, 60);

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

  it("mounts a very long conversation up to a limit and goes on when the reader scrolls up or jumps", async () => {
    await withFakeDom(async ({ doc, container, raf, createRoot }) => {
      const scroller = doc.createElement("div");
      scroller.clientHeight = 600;
      scroller.scrollTop = 90_000;
      const itemChars = () => 10_000;
      let win: UseProgressiveChatWindowResult | null = null;
      function Probe({ totalCount }: { totalCount: number }) {
        win = useProgressiveChatWindow({
          sessionKey: "relay:long",
          totalCount,
          steadyCount: Number.POSITIVE_INFINITY,
          itemChars,
          scrollRef: { current: scroller as unknown as HTMLElement },
        });
        return null;
      }
      const flushAll = async () => {
        for (let i = 0; i < 40 && raf.pendingCount() > 0; i += 1) await React.act(async () => { raf.flushNextFrame(); });
      };
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => { root.render(React.createElement(Probe, { totalCount: 100 })); });
        await flushAll();
        assert.equal(win!.visibleCount, 22, "200K characters mount on their own (2 at first, then 4 per frame)");

        await React.act(async () => { scroller.dispatchEvent({ type: "scroll" }); });
        assert.equal(raf.pendingCount(), 0, "far from the oldest row nothing more is mounted");

        scroller.scrollTop = 800;
        await React.act(async () => { scroller.dispatchEvent({ type: "scroll" }); });
        await React.act(async () => { assert.equal(raf.flushNextFrame(), 1); });
        assert.equal(win!.visibleCount, 26);

        // Item 40 is the 60th from the end: it renders together with a batch above it, and is ready afterwards.
        let ready = true;
        await React.act(async () => { ready = win!.showItem(40); });
        assert.equal(ready, false);
        assert.equal(win!.visibleCount, 64);
        assert.equal(win!.showItem(40), true);
        assert.equal(win!.showItem(90), true);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("does not pull the page back to the bottom while a jump to a quoted message is under way", async () => {
    ensureUnifiedReactAndTerminalStub();
    const { CHAT_JUMP_EVENT, useChatScrollAnchor } = await import("./useChatScrollAnchor.js");
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const scroller = doc.createElement("div");
      scroller.clientHeight = 600;
      scroller.scrollHeight = 5000;
      let anchor: UseChatScrollAnchorResult | null = null;
      function Probe({ live }: { live: number }) {
        anchor = useChatScrollAnchor({
          sessionKey: "secretary:jump",
          scrollRef: { current: scroller as unknown as HTMLDivElement },
          itemKeys: ["a", "b"],
          ready: true,
          liveSignal: live,
        });
        return null;
      }
      const root = createRoot(container as unknown as Element);
      const grow = async (live: number) => {
        scroller.scrollHeight += 100;
        await React.act(async () => { root.render(React.createElement(Probe, { live })); });
      };
      try {
        await React.act(async () => { root.render(React.createElement(Probe, { live: 0 })); });
        await grow(1);
        assert.equal(scroller.scrollTop, 5100, "follows the newest text at the bottom");

        await React.act(async () => { scroller.dispatchEvent({ type: CHAT_JUMP_EVENT }); });
        // The smooth scroll has only moved one pixel when the next piece of the reply arrives.
        scroller.scrollTop = 5100 - 600 - 1;
        await React.act(async () => { anchor!.handleScroll(); });
        await grow(2);
        assert.equal(scroller.scrollTop, 4499);

        await React.act(async () => { scroller.dispatchEvent({ type: "scrollend" }); });
        assert.equal(anchor!.atBottomRef.current, false);
        await React.act(async () => { anchor!.scrollToBottom(); });
        await grow(3);
        assert.equal(scroller.scrollTop, 5300, "the button brings following back");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("returns to the reading position while the page is still an inert cached preview", async () => {
    ensureUnifiedReactAndTerminalStub();
    const { useChatScrollAnchor } = await import("./useChatScrollAnchor.js");
    await withFakeDom(async ({ doc, container, raf, createRoot }) => {
      const stage = doc.createElement("div");
      const scroller = doc.createElement("div");
      const fold = doc.createElement("div");
      stage.appendChild(scroller);
      scroller.appendChild(fold);
      scroller.scrollHeight = 4000;
      const addRow = (id: string, parent: FakeElement, top: number) => {
        const row = doc.createElement("article");
        row.dataset.msgId = id;
        parent.appendChild(row);
        row.closest = () => (parent === fold ? fold : stage.inert ? stage : null);
        row.getBoundingClientRect = () => {
          const y = top - scroller.scrollTop;
          return { top: y, bottom: y + 1000, left: 0, right: 0, width: 0, height: 1000, x: 0, y } as ReturnType<FakeElement["getBoundingClientRect"]>;
        };
        return row;
      };
      const rows = [addRow("folded", fold, 1000), addRow("a", scroller, 0), addRow("b", scroller, 1000), addRow("c", scroller, 2000)];
      scroller.querySelectorAll = () => rows;
      scroller.querySelector = () => rows[0];

      let anchor: UseChatScrollAnchorResult | null = null;
      function Probe({ session }: { session: string }) {
        anchor = useChatScrollAnchor({
          sessionKey: session,
          scrollRef: { current: scroller as unknown as HTMLDivElement },
          itemKeys: ["a", "b", "c"],
          ready: true,
        });
        return null;
      }
      const root = createRoot(container as unknown as Element);
      const show = (session: string) => React.act(async () => { root.render(React.createElement(Probe, { session })); });
      try {
        await show("group:read");
        scroller.scrollTop = 1300;
        await React.act(async () => { scroller.dispatchEvent({ type: "wheel", deltaY: -1 }); });
        await React.act(async () => { anchor!.handleScroll(); });
        await React.act(async () => { raf.flushNextFrame(); });
        await show("group:other");

        scroller.scrollTop = 0;
        // An older message was loaded meanwhile, so only the message itself tells where to go.
        for (const [i, row] of rows.slice(1).entries()) {
          row.getBoundingClientRect = () => {
            const y = 500 + i * 1000 - scroller.scrollTop;
            return { top: y, bottom: y + 1000, left: 0, right: 0, width: 0, height: 1000, x: 0, y } as ReturnType<FakeElement["getBoundingClientRect"]>;
          };
        }
        stage.inert = true;
        await show("group:read");
        assert.equal(scroller.scrollTop, 1800, "300 px into message b, not into the folded one");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("does not redraw a hidden section and brings it up to date when it is shown", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ useSurfaceScopeActive }, { SectionHost }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./SectionHost.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const drawn: string[] = [];
      function Page({ value }: { value: number }) {
        drawn.push(`${value}:${useSurfaceScopeActive() ? "shown" : "hidden"}`);
        return null;
      }
      const root = createRoot(container as unknown as Element);
      const show = (active: boolean, value: number, visible = true) => React.act(async () => {
        root.render(React.createElement(SectionHost, { active, visible, children: React.createElement(Page, { value }) }));
      });
      try {
        await show(true, 1);
        await show(false, 2);
        await show(false, 3);
        await show(false, 4, false);
        assert.deepEqual(drawn, ["1:shown", "2:hidden"]);
        assert.equal(container.childNodes.length, 1);
        await show(true, 5);
        await show(true, 6, false);
        assert.deepEqual(drawn.slice(2), ["5:shown", "6:hidden"]);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("reloads the open distill job when the list shows a state the page has not seen", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { HistorianJobsTab }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./HistorianJobsTab.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      let state = "running";
      const asked: string[] = [];
      const job = () => ({ jobId: "job-1", state, createdAt: "2026-12-23T00:00:00.000Z", updatedAt: "2026-12-23T00:00:00.000Z" });
      const bridge = createFakeBridge(async (method) => {
        asked.push(method);
        return job();
      });
      const root = createRoot(container as unknown as Element);
      const show = () => React.act(async () => {
        root.render(React.createElement(UiBridgeProvider, {
          bridge,
          children: React.createElement(PaperToastProvider, {
            children: React.createElement(HistorianJobsTab, {
              jobs: [job()], workspaceNames: {}, config: null, onRefreshJobs: () => {}, onOpenDistillDrawer: () => {}, onDraftSaved: () => {}, onStatus: () => {},
            } as unknown as React.ComponentProps<typeof HistorianJobsTab>),
          }),
        }));
      });
      const loads = () => asked.filter((method) => method === "historian.jobs.get").length;
      try {
        await show();
        await show();
        assert.equal(loads(), 1);
        state = "failed";
        await show();
        assert.equal(loads(), 2);
        await show();
        assert.equal(loads(), 2);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("lists file names before folder sizes are known and drops what arrives for another workspace", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { WorkspaceFilesPanel }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./WorkspaceFilesPanel.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const pending: Array<{ key: string; finish: () => void }> = [];
      const bridge = createFakeBridge((_method, params) => {
        const p = params as { workspaceId: string; relativePath?: string; shallow?: boolean };
        const at = p.relativePath ? `${p.relativePath}/` : "";
        const name = `${p.workspaceId}-dir`;
        const listing = {
          workspaceId: p.workspaceId, rootPath: "/ws", relativePath: p.relativePath ?? "", hasDocsDir: false, hiddenCount: 0, repos: [],
          entries: [{ name, relativePath: at + name, kind: "dir", size: p.shallow ? 0 : 2048, sizePartial: p.shallow, mtime: "2026-12-23T00:00:00.000Z" }],
        };
        return new Promise((resolve) => {
          pending.push({ key: `${p.workspaceId}:${p.relativePath ?? ""}:${p.shallow ? "names" : "full"}`, finish: () => resolve(listing) });
        });
      });
      const root = createRoot(container as unknown as Element);
      const show = (workspaceId: string) => React.act(async () => {
        root.render(React.createElement(UiBridgeProvider, {
          bridge,
          children: React.createElement(PaperToastProvider, { children: React.createElement(WorkspaceFilesPanel, { workspaceId, active: true }) }),
        }));
      });
      const answer = async (key: string) => {
        const index = pending.findIndex((call) => call.key === key);
        assert.ok(index >= 0, `${key} was not asked, only ${pending.map((call) => call.key).join(", ")}`);
        const [call] = pending.splice(index, 1);
        await React.act(async () => { call.finish(); });
      };
      const rows = () => findElements(container, (el) => el.hasAttribute("data-file-path")).map((row) =>
        [row.getAttribute("data-file-path"), findElements(row, (el) => el.classList.contains("written-file-size"))[0]!.textContent]);
      try {
        await show("a");
        assert.deepEqual(pending.map((call) => call.key), ["a::names"], "the folder is listed once");
        await answer("a::names");
        assert.deepEqual(rows(), [["a-dir", "—"]]);
        await answer("a::full");
        assert.deepEqual(rows(), [["a-dir", "2.0 KB"]]);

        await React.act(async () => { dispatchClick(findElements(container, (el) => el.classList.contains("written-file-main"))[0]!); });
        await show("b");
        await answer("a:a-dir:names");
        await answer("b::names");
        assert.deepEqual(rows(), [["b-dir", "—"]]);
        assert.deepEqual(pending.map((call) => call.key), ["b::full"], "the folder of the other workspace is not measured any more");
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
    await withFakeDom(async ({ container, raf, createRoot }) => {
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

      // 2) SecretaryChatList (B2): 80 messages -> Frame 1 = 18 -> rAF 63 -> 80; delegates scroll snapshot via onBeforeProgressiveExpand without direct scrollTop mutation.
      const secMsgs: SecretaryMessage[] = Array.from({ length: 80 }, (_, i) => ({
        id: `sm-${i + 1}`,
        seq: i + 1,
        ts: `2026-12-23T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        role: i % 2 === 0 ? "user" : "secretary",
        text: `Secretary message #${i + 1}`,
      }));
      let beforeExpandCalls = 0;
      const renderedCounts: number[] = [];
      const secScrollEl = new FakeElement("div", container.ownerDocument!);
      secScrollEl.scrollTop = 123;
      const root2 = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root2.render(
            wrap(
              groupBridge,
              React.createElement(SecretaryChatList, {
                scrollRef: { current: secScrollEl as unknown as HTMLDivElement },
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
                onBeforeProgressiveExpand: () => { beforeExpandCalls += 1; },
                onProgressiveRenderedCountChange: (n) => { renderedCounts.push(n); },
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
        assert.equal(beforeExpandCalls, 2, "B2: SecretaryChatList must delegate progressive expand snapshots to upper scrollAnchor");
        assert.equal(secScrollEl.scrollTop, 123, "B2: SecretaryChatList must NOT directly mutate scrollTop");
        assert.deepEqual(renderedCounts.slice(-1), [80]);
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

  it("Counterexample 1B (BULL-09): rapid switches G1 -> G2 -> G3 within 100ms cancel all 3 deferred RPCs (docs/services/usage) AND ignore late stale responses", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { ChatPreviews }, { GroupWorkspaceView }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./chat-previews.js"),
      import("./GroupWorkspaceView.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const rpcCalls: Record<string, string[]> = {
        "docs.list": [],
        "workspace.services.list": [],
        "groups.usage.get": [],
      };
      const lateResolvers: Array<() => void> = [];
      let delayG1Responses = false;

      const makeGroupObj = (wsId: string) => ({
        specVersion: "1" as const,
        name: `Team ${wsId}`,
        leadMemberId: "lead",
        rules: "",
        members: [{ id: "lead", name: "Lead", role: "lead", harness: "codex-cli" }],
      });
      const makeSummary = (wsId: string): GroupSummary => ({
        workspaceId: wsId,
        name: `Team ${wsId}`,
        rootPath: `/repo/${wsId}`,
        members: 1,
      });

      const bridge = createFakeBridge(async (method, params) => {
        const wsId = (params as { workspaceId?: string } | undefined)?.workspaceId ?? "";
        if (method === "chat.list") {
          return { group: makeGroupObj(wsId), events: [], cursors: {}, sending: [], steering: [] };
        }
        if (method === "members.status") {
          return { members: [] };
        }
        if (method === "progress.get") {
          return null;
        }
        if (method === "docs.list") {
          rpcCalls["docs.list"]!.push(wsId);
          if (delayG1Responses && wsId === "G1") {
            return await new Promise((resolve) => {
              lateResolvers.push(() =>
                resolve({
                  docsDir: "G1/docs",
                  groups: [{ seq: 1, seqLabel: "001", main: [{ name: "001-stale-g1.md", path: "docs/001-stale-g1.md" }], replies: [] }],
                  ungrouped: [],
                }),
              );
            });
          }
          return { docsDir: `${wsId}/docs`, groups: [], ungrouped: [] };
        }
        if (method === "workspace.services.list") {
          rpcCalls["workspace.services.list"]!.push(wsId);
          if (delayG1Responses && wsId === "G1") {
            return await new Promise((resolve) => {
              lateResolvers.push(() => resolve({ workspaceId: "G1", services: [{ id: "stale-svc", state: "running" }], ports: [] }));
            });
          }
          return { workspaceId: wsId, services: [], ports: [] };
        }
        if (method === "groups.usage.get") {
          rpcCalls["groups.usage.get"]!.push(wsId);
          if (delayG1Responses && wsId === "G1") {
            return await new Promise((resolve) => {
              lateResolvers.push(() =>
                resolve({ workspaceId: "G1", totals: { totalTokens: 999999, requests: 99 } }),
              );
            });
          }
          return { workspaceId: wsId, totals: { totalTokens: 1200, requests: 2 } };
        }
        return {};
      });

      const previews = new ChatPreviews();
      const empty: never[] = [];
      const root = createRoot(container as unknown as Element);
      const renderGroup = async (wsId: string) => {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(GroupWorkspaceView, {
                  previews,
                  summary: makeSummary(wsId),
                  groups: [makeSummary(wsId)],
                  secretaries: empty,
                  catalogIssues: empty,
                  chatSignal: 0,
                  groupChangedSignal: 0,
                  docsSignal: 0,
                  progressSignal: 0,
                  statusSignal: 0,
                  sectionEpoch: 0,
                  visible: true,
                  onOpenSecretary() {},
                  onOpenGroupConfig() {},
                  onOpenWorkspace() {},
                  onRefreshCatalog: async () => {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });
      };

      try {
        // Phase 1: Rapid G1 -> G2 -> G3 within 60ms cancels all 3 deferred timers (120ms / 200ms / 350ms) for G1 & G2!
        await renderGroup("G1");
        await new Promise((r) => setTimeout(r, 30));
        await renderGroup("G2");
        await new Promise((r) => setTimeout(r, 30));
        await renderGroup("G3");
        assert.deepEqual(rpcCalls["docs.list"], []);
        assert.deepEqual(rpcCalls["workspace.services.list"], []);
        assert.deepEqual(rpcCalls["groups.usage.get"], []);

        await React.act(async () => {
          await new Promise((r) => setTimeout(r, 420));
        });
        assert.deepEqual(rpcCalls["docs.list"], ["G3"], "Only settled G3 invokes docs.list (120ms)");
        assert.deepEqual(rpcCalls["workspace.services.list"], ["G3"], "Only settled G3 invokes workspace.services.list (200ms)");
        assert.deepEqual(rpcCalls["groups.usage.get"], ["G3"], "Only settled G3 invokes groups.usage.get (350ms)");

        // Phase 2: In-flight G1 responses that resolve LATE after switching to G3 must NOT overwrite G3 state!
        delayG1Responses = true;
        await renderGroup("G1");
        await React.act(async () => {
          await new Promise((r) => setTimeout(r, 400));
        });
        assert.equal(lateResolvers.length, 3, "All 3 G1 requests should be in-flight before switching away");
        await renderGroup("G3");
        await React.act(async () => {
          await new Promise((r) => setTimeout(r, 420));
        });
        // Now resolve all 3 stale G1 responses late!
        await React.act(async () => {
          for (const res of lateResolvers.splice(0)) res();
        });
        const text = container.textContent;
        assert.equal(text.includes("999.9k") || text.includes("1.0M"), false, "Late stale G1 usage must not overwrite G3 badge");
        assert.equal(text.includes("001-stale-g1.md"), false, "Late stale G1 docs must not leak into G3");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("GroupListPane real React 19 render: Option 1 hides chevron for 0-running groups, excludes stopped/idle, marks active CLI subrow (UX-4), and preserves untouched row identity", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ UiBridgeProvider }, { SessionListPane }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./GroupListPane.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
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

      function Host({
        selectedId,
        activeCliPanesByGroup,
      }: {
        selectedId: string | null;
        activeCliPanesByGroup?: Readonly<Record<string, string>>;
      }) {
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
            activeCliPanesByGroup,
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
          dispatchClick(subrows[0]!);
          dispatchClick(subrows[3]!);
        });
        assert.deepEqual(clickedGroupMembers, [["ws-active", "m-run"]]);
        assert.deepEqual(clickedCliPanes, [["cli-1", "p2"]]);

        // Collapsing ws-active sets data-open="false" and inert on its subbody while keeping cli-1 expanded.
        await React.act(async () => {
          dispatchClick(chevrons[0]!);
        });
        const expandableItems = findElements(container, (el) => el.classList.contains("wsl-expandable-item"));
        assert.equal(expandableItems.length, 2);
        assert.equal(expandableItems[0]!.getAttribute("data-open"), "false");
        assert.equal(chevrons[0]!.getAttribute("aria-expanded"), "false");
        assert.equal(expandableItems[1]!.getAttribute("data-open"), "true");
        assert.equal(chevrons[1]!.getAttribute("aria-expanded"), "true");

        // Switch selection to cli-1 with active pane p2: UX-4 marks p2 active while idle-only row DOM remains untouched.
        const idleRowBefore = findElements(container, (el) => el.classList.contains("wsl-row") && el.textContent.includes("Idle Team"))[0];
        assert.ok(idleRowBefore);

        await React.act(async () => {
          root.render(React.createElement(Host, { selectedId: "__cli__:cli-1", activeCliPanesByGroup: { "cli-1": "p2" } }));
        });

        const idleRowAfter = findElements(container, (el) => el.classList.contains("wsl-row") && el.textContent.includes("Idle Team"))[0];
        assert.strictEqual(idleRowAfter, idleRowBefore);
        const p1Sub = findElements(container, (el) => el.getAttribute("data-sub-id") === "p1")[0];
        const p2Sub = findElements(container, (el) => el.getAttribute("data-sub-id") === "p2")[0];
        assert.equal(p1Sub?.getAttribute("data-active"), null);
        assert.equal(p2Sub?.getAttribute("data-active"), "true");
        assert.equal(p2Sub?.getAttribute("aria-current"), "true");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("UX-2 & BULL-08 regressions: CliGroupWorkspaceView allows strictly one open Harness popover (Esc closes cleanly) and exposes Windows external card badge + active feedback", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { CliGroupWorkspaceView }, { createCliGroupOperationCoordinator }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./CliGroupWorkspaceView.js"),
      import("./cli-group-layout.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const group: CliGroup = {
        id: "cli-ux2",
        name: "Dual Popover Test",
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
          { id: "p1", kind: "tui", title: "Codex Pane", cwd: "/repo/app", identityRef: { harness: "codex-cli" }, workspaceIsolation: false },
          { id: "p2", kind: "tui", title: "Claude Pane", cwd: "/repo/app", identityRef: { harness: "claude-code" }, workspaceIsolation: false },
        ],
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
      };
      const identities = [
        { id: "harness:codex-cli", ref: { harness: "codex-cli" }, name: "Codex", default: true, targetId: "codex-cli", harnessId: "codex-cli", resolvedTools: [], issues: [] },
        { id: "harness:claude-code", ref: { harness: "claude-code" }, name: "Claude Code", default: true, targetId: "claude-code", harnessId: "claude-code", resolvedTools: [], issues: [] },
      ];
      const macBridge = Object.assign(createFakeBridge(async () => ({})), { platform: "darwin" });
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge: macBridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(CliGroupWorkspaceView, {
                  group,
                  sessions: [],
                  identities,
                  visible: true,
                  coordinator: createCliGroupOperationCoordinator(),
                  onMutateGroup: async () => group,
                  onDeleteGroup() {},
                  onRenameGroup() {},
                  onSessionStarted() {},
                  onSessionKilled() {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });

        const badges = findElements(container, (el) => el.classList.contains("clig-pane-harness-btn"));
        assert.equal(badges.length, 2);
        // Click badge 1 -> 1 popover open
        await React.act(async () => { dispatchClick(badges[0]!); });
        assert.equal(findElements(doc.body, (el) => el.classList.contains("clig-harness-popover")).length, 1);
        // Click badge 2 WITHOUT closing badge 1 -> strictly 1 popover open (replaces badge 1!)
        await React.act(async () => { dispatchClick(badges[1]!); });
        const openPops = findElements(doc.body, (el) => el.classList.contains("clig-harness-popover"));
        assert.equal(openPops.length, 1, "UX-2: opening second Harness popover must close the first (afterBoth === 1)");
        assert.ok(openPops[0]!.textContent.includes("Claude Code"));
        // Press Escape -> 0 popovers remain!
        await React.act(async () => {
          doc.dispatchEvent({
            type: "keydown",
            key: "Escape",
            preventDefault() {},
            stopPropagation() {},
            stopImmediatePropagation() {},
          });
        });
        assert.equal(findElements(doc.body, (el) => el.classList.contains("clig-harness-popover")).length, 0, "UX-2: Escape must close the active popover cleanly (afterEsc === 0)");
      } finally {
        await React.act(async () => { root.unmount(); });
      }

      // BULL-08: Windows external cards expose data-pane-id, active highlight, and Harness badge
      const winBridge = Object.assign(createFakeBridge(async () => ({})), { platform: "win32" });
      const winRoot = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          winRoot.render(
            React.createElement(UiBridgeProvider, {
              bridge: winBridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(CliGroupWorkspaceView, {
                  group,
                  sessions: [],
                  identities,
                  visible: true,
                  coordinator: createCliGroupOperationCoordinator(),
                  focusPaneRequest: { groupId: "cli-ux2", paneId: "p2", seq: 1 },
                  onMutateGroup: async () => group,
                  onDeleteGroup() {},
                  onRenameGroup() {},
                  onSessionStarted() {},
                  onSessionKilled() {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });
        const winCards = findElements(container, (el) => el.classList.contains("clig-win-card"));
        assert.equal(winCards.length, 2);
        assert.equal(winCards[1]!.getAttribute("data-pane-id"), "p2");
        assert.equal(winCards[1]!.getAttribute("data-active"), "true");
        assert.equal(findElements(container, (el) => el.classList.contains("clig-pane-harness-btn")).length, 2);
      } finally {
        await React.act(async () => { winRoot.unmount(); });
      }
    });
  });

  it("BULL-06 regression: MembersPane consumes focusMemberRequest by seq so returning via main row never replays highlight, while a second click re-triggers", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { MembersPane }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./MembersPane.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const bridge = createFakeBridge(async () => ({}));
      const groupObj = {
        specVersion: "1" as const,
        name: "Alpha Team",
        leadMemberId: "lead",
        rules: "",
        members: [
          { id: "lead", name: "Lead", role: "lead", harness: "codex-cli" },
          { id: "coder", name: "Coder", role: "coder", harness: "claude-code" },
        ],
      };
      const consumedSeqs: number[] = [];
      const root = createRoot(container as unknown as Element);
      const renderPane = async (req: { workspaceId: string; memberId: string; seq: number } | null) => {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(MembersPane, {
                  workspaceId: "ws-a",
                  group: groupObj,
                  statuses: new Map(),
                  statusesLoaded: true,
                  focusMemberRequest: req,
                  onConsumeFocusMemberRequest: (seq) => consumedSeqs.push(seq),
                  onStartMember: async () => {},
                  onStopMember: async () => {},
                  onOpenMemberContext() {},
                  onOpenGroupConfig() {},
                  onOpenWorkspace() {},
                }),
              }),
            }),
          );
        });
      };
      try {
        // 1. Click member subrow (seq=1) -> highlights coder & consumes seq=1
        await renderPane({ workspaceId: "ws-a", memberId: "coder", seq: 1 });
        assert.deepEqual(consumedSeqs, [1]);
        assert.equal(findElements(container, (el) => el.getAttribute("data-member-id") === "coder")[0]?.getAttribute("data-highlighted"), "true");

        // 2. Simulate unmount/remount returning via normal main row (request now null) -> zero replay!
        await React.act(async () => { root.unmount(); });
        const root2 = createRoot(container as unknown as Element);
        try {
          await React.act(async () => {
            root2.render(
              React.createElement(UiBridgeProvider, {
                bridge,
                children: React.createElement(PaperToastProvider, {
                  children: React.createElement(MembersPane, {
                    workspaceId: "ws-a",
                    group: groupObj,
                    statuses: new Map(),
                    statusesLoaded: true,
                    focusMemberRequest: null,
                    onConsumeFocusMemberRequest: (seq) => consumedSeqs.push(seq),
                    onStartMember: async () => {},
                    onStopMember: async () => {},
                    onOpenMemberContext() {},
                    onOpenGroupConfig() {},
                    onOpenWorkspace() {},
                  }),
                }),
              }),
            );
          });
          assert.equal(findElements(container, (el) => el.getAttribute("data-member-id") === "coder")[0]?.getAttribute("data-highlighted"), null);

          // 3. Clicking same member a second time (seq=2) highlights again & consumes seq=2!
          await React.act(async () => {
            root2.render(
              React.createElement(UiBridgeProvider, {
                bridge,
                children: React.createElement(PaperToastProvider, {
                  children: React.createElement(MembersPane, {
                    workspaceId: "ws-a",
                    group: groupObj,
                    statuses: new Map(),
                    statusesLoaded: true,
                    focusMemberRequest: { workspaceId: "ws-a", memberId: "coder", seq: 2 },
                    onConsumeFocusMemberRequest: (seq) => consumedSeqs.push(seq),
                    onStartMember: async () => {},
                    onStopMember: async () => {},
                    onOpenMemberContext() {},
                    onOpenGroupConfig() {},
                    onOpenWorkspace() {},
                  }),
                }),
              }),
            );
          });
          assert.deepEqual(consumedSeqs, [1, 2]);
          assert.equal(findElements(container, (el) => el.getAttribute("data-member-id") === "coder")[0]?.getAttribute("data-highlighted"), "true");
        } finally {
          await React.act(async () => { root2.unmount(); });
        }
      } catch (err) {
        await React.act(async () => { root.unmount(); });
        throw err;
      }
    });
  });

  it("BULL-02 & BULL-03 regressions: Configure Pane validates absolute cwd and awaits Git inspection for Worktree BEFORE any terminal.kill or save", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { CliGroupWorkspaceView }, { createCliGroupOperationCoordinator }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./CliGroupWorkspaceView.js"),
      import("./cli-group-layout.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const baseGroup: CliGroup = {
        id: "cli-wt",
        name: "Worktree Guard",
        defaultCwd: "/repo/old",
        layout: { type: "leaf", paneId: "p1" },
        panes: [
          {
            id: "p1",
            kind: "shell",
            title: "Shell 1",
            cwd: "/repo/old",
            worktreePath: "/repo/old/.hikoo/wt/p1",
            worktreeBranch: "wt-old",
            lastTerminalId: "term-wt-1",
            workspaceIsolation: false,
          },
        ],
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
      };
      const runningSession = {
        terminalId: "term-wt-1",
        kind: "shell" as const,
        title: "Shell 1",
        cwd: "/repo/old/.hikoo/wt/p1",
        cols: 80,
        rows: 24,
        status: "running" as const,
        createdAt: "2026-12-23T00:00:00.000Z",
        meta: { cliGroupId: "cli-wt", cliPaneId: "p1", workbench: true as const },
      };

      const rpcLog: string[] = [];
      let gitInspectBehavior: "not-git" | "git-ok" = "not-git";
      const bridge = Object.assign(
        createFakeBridge(async (method, params) => {
          rpcLog.push(method);
          if (method === "cliGroups.inspectGitCwd") {
            return gitInspectBehavior === "git-ok"
              ? { isGitRepo: true, gitRoot: (params as { cwd: string }).cwd, repoName: "new", currentBranch: "main" }
              : { isGitRepo: false };
          }
          if (method === "cliGroups.createPaneWorktree") {
            return { path: "/repo/new/.hikoo/wt/p1", branch: "wt-new" };
          }
          if (method === "terminal.open") {
            return { ...runningSession, terminalId: "term-wt-2", cwd: (params as { cwd: string }).cwd };
          }
          return {};
        }),
        { platform: "darwin" },
      );

      let savedPanes: CliGroupPane[] = [];
      const root = createRoot(container as unknown as Element);

      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(CliGroupWorkspaceView, {
                  group: baseGroup,
                  sessions: [runningSession],
                  identities: [],
                  visible: true,
                  coordinator: createCliGroupOperationCoordinator(),
                  onMutateGroup: async (_gid, mut) => {
                    const next = mut(baseGroup);
                    if (next) savedPanes = next.panes;
                    return next;
                  },
                  onDeleteGroup() {},
                  onRenameGroup() {},
                  onSessionStarted() {},
                  onSessionKilled() {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });

        // Open Configure Pane modal
        const cfgBtn = findElements(container, (el) => el.getAttribute("data-action") === "configure-pane")[0];
        assert.ok(cfgBtn);
        await React.act(async () => { dispatchClick(cfgBtn); });

        // Find cwd input inside the modal (DirectoryPickerField renders .sp-directory-input)
        const findCwdInput = () =>
          findElements(doc.body, (el) => el.tagName === "INPUT" && el.classList.contains("sp-directory-input"))[0];
        const findPrimaryBtn = () => {
          const actionBtns = findElements(
            doc.body,
            (el) =>
              el.tagName === "BUTTON" &&
              el.parentNode instanceof FakeElement &&
              el.parentNode.classList.contains("clig-dialog-actions"),
          );
          return actionBtns[actionBtns.length - 1];
        };

        // BULL-03: relative cwd -> blocks BEFORE kill/save/open!
        const cwdInput = findCwdInput();
        assert.ok(cwdInput, "cwd input must exist in Configure Pane dialog");
        await React.act(async () => { dispatchInputValue(cwdInput, "relative"); });
        assert.equal(cwdInput.value, "relative");
        const saveBtn1 = findPrimaryBtn();
        assert.ok(saveBtn1);
        assert.match(saveBtn1.textContent, /保存并重启|Save & Restart/);
        await React.act(async () => { dispatchClick(saveBtn1); });
        assert.deepEqual(rpcLog, [], "BULL-03: invalid relative path must NOT call kill/save/open");
        assert.equal(savedPanes.length, 0);

        // BULL-02A: change cwd to non-git dir while Worktree stays checked, submit immediately BEFORE 180ms timer -> inspects & aborts BEFORE kill!
        gitInspectBehavior = "not-git";
        await React.act(async () => { dispatchInputValue(cwdInput, "/tmp/plain-dir"); });
        await React.act(async () => { dispatchClick(findPrimaryBtn()!); });
        assert.deepEqual(rpcLog, ["cliGroups.inspectGitCwd"], "BULL-02: non-git cwd with Worktree checked must inspect & abort without killing terminal");
        assert.equal(savedPanes.length, 0);

        // BULL-02B: change cwd to valid Git repo, submit immediately BEFORE 180ms timer -> inspects, creates Worktree BEFORE kill, saves worktreePath, then launches!
        rpcLog.length = 0;
        gitInspectBehavior = "git-ok";
        await React.act(async () => { dispatchInputValue(cwdInput, "/repo/new"); });
        await React.act(async () => { dispatchClick(findPrimaryBtn()!); });
        assert.deepEqual(
          rpcLog,
          ["cliGroups.inspectGitCwd", "cliGroups.createPaneWorktree", "terminal.kill", "terminal.open"],
          "BULL-02: valid git cwd submitted before debounce must inspect and create worktree before killing & relaunching",
        );
        assert.equal(savedPanes[0]?.worktreePath, "/repo/new/.hikoo/wt/p1");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });
});
