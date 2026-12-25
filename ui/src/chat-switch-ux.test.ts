import * as assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import type { Root } from "react-dom/client";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import type { CatalogResponse, ChatMessage, CliGroup, CliGroupPane, GroupSummary, SecretaryMessage, SecretarySummary } from "./types.js";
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

  isEqualNode(other: FakeNode | null): boolean {
    return other === this;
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
    "Text",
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
    Text: FakeText,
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
  g.Text = FakeText;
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

        // All 3 rows (ws-active, ws-idle-only, cli-1) render chevron & sublist so project groups stay left-aligned.
        const chevrons = findElements(container, (el) => el.tagName === "BUTTON" && el.classList.contains("wsl-row-chevron-btn"));
        assert.equal(chevrons.length, 3, "active/idle project groups and CLI group must all render chevron buttons");

        const sublists = findElements(container, (el) => el.classList.contains("wsl-sublist"));
        assert.equal(sublists.length, 3, "idle-only project group renders its default-expanded status sublist");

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

        // Collapsing ws-active sets data-open="false" and inert on its subbody while keeping ws-idle-only & cli-1 expanded.
        await React.act(async () => {
          dispatchClick(chevrons[0]!);
        });
        const expandableItems = findElements(container, (el) => el.classList.contains("wsl-expandable-item"));
        assert.equal(expandableItems.length, 3);
        assert.equal(expandableItems[0]!.getAttribute("data-open"), "false");
        assert.equal(chevrons[0]!.getAttribute("aria-expanded"), "false");
        assert.equal(expandableItems[1]!.getAttribute("data-open"), "true");
        assert.equal(chevrons[1]!.getAttribute("aria-expanded"), "true");
        assert.equal(expandableItems[2]!.getAttribute("data-open"), "true");
        assert.equal(chevrons[2]!.getAttribute("aria-expanded"), "true");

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
          if (method === "cliGroups.cleanupPaneWorktree") {
            return { cleaned: true, dirty: false };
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
          ["cliGroups.inspectGitCwd", "cliGroups.createPaneWorktree", "terminal.kill", "terminal.open", "cliGroups.cleanupPaneWorktree"],
          "BULL-02: valid git cwd submitted before debounce must inspect and create worktree before killing & relaunching, then clean up detached old worktree",
        );
        assert.equal(savedPanes[0]?.worktreePath, "/repo/new/.hikoo/wt/p1");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-8 regression: SystemNoticeTier3AlertCard renders 0 .sn-never-fold-tag and omits empty .sn-card-foot when no actions exist", async () => {
    ensureUnifiedReactAndTerminalStub();
    const { SystemNoticeTier3AlertCard } = await import("./SystemNoticeCards.js");
    await withFakeDom(async ({ container, createRoot }) => {
      const root = createRoot(container as unknown as Element);
      try {
        // Without goto / onOpenWorkspaceSettings / footerExtra -> zero .sn-card-foot and zero .sn-never-fold-tag
        await React.act(async () => {
          root.render(
            React.createElement(SystemNoticeTier3AlertCard, {
              key: "plain",
              msgId: "m-t3-plain",
              level: "error",
              subtype: "delivery-error",
              badge: "投递失败",
              title: "群消息投递失败",
              ts: "2026-12-24T10:00:00.000Z",
              bodyText: "目标成员已停用",
            }),
          );
        });
        assert.equal(findElements(container, (el) => el.classList.contains("sn-never-fold-tag")).length, 0);
        assert.equal(findElements(container, (el) => el.classList.contains("sn-card-foot")).length, 0);
        assert.doesNotMatch(container.textContent, /绝不折叠|Never folded/);

        // With onOpenWorkspaceSettings -> .sn-card-foot renders action button, still zero .sn-never-fold-tag
        await React.act(async () => {
          root.render(
            React.createElement(SystemNoticeTier3AlertCard, {
              key: "act",
              msgId: "m-t3-act",
              level: "error",
              subtype: "sandbox-denied",
              badge: "沙箱边界拦截",
              title: "工作区沙箱拦截",
              ts: "2026-12-24T10:01:00.000Z",
              bodyText: "拒绝写入越界路径",
              onOpenWorkspaceSettings() {},
            }),
          );
        });
        assert.equal(findElements(container, (el) => el.classList.contains("sn-never-fold-tag")).length, 0);
        assert.equal(findElements(container, (el) => el.classList.contains("sn-card-foot")).length, 1);
        assert.equal(findElements(container, (el) => el.getAttribute("data-action") === "open-workspace-sandbox-settings").length, 1);
        assert.doesNotMatch(container.textContent, /绝不折叠|Never folded/);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-9 regression: SessionListPane shows remaining quota on group active subrows, CLI tui subrows, and secretary row with 0 extra RPCs and 0 left-sidebar context/effort", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ UiBridgeProvider }, { SessionListPane }, { WrittenIdentityContext }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./GroupListPane.js"),
      import("./v21-widgets.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const rpcCalls: string[] = [];
      const bridge = createFakeBridge(async (method) => {
        rpcCalls.push(method);
        return {};
      });
      const noop = () => {};
      const nowIso = new Date().toISOString();
      const quotaMap = new Map<string, import("@hikoo-core/ai-law-contracts").UnifiedQuotaSnapshot>([
        [
          "harness:codex-cli",
          {
            scope: "harness",
            scopeId: "codex-cli",
            state: "ok",
            source: "adapter-query",
            checkedAt: nowIso,
            windows: [{ key: "5h", label: "5h", usedPercent: 18 }],
          },
        ],
        [
          "harness:claude-code",
          {
            scope: "harness",
            scopeId: "claude-code",
            state: "low",
            source: "adapter-query",
            checkedAt: nowIso,
            windows: [{ key: "7d", label: "7d", usedPercent: 88 }],
          },
        ],
        [
          "gateway:gw-usd",
          {
            scope: "gateway",
            scopeId: "gw-usd",
            state: "ok",
            source: "adapter-query",
            checkedAt: nowIso,
            remaining: 12.5,
            unit: "usd",
          },
        ],
        [
          "harness:gemini-cli",
          {
            scope: "harness",
            scopeId: "gemini-cli",
            state: "exhausted",
            source: "adapter-query",
            checkedAt: nowIso,
            windows: [{ key: "daily", label: "24h", usedPercent: 100 }],
          },
        ],
        [
          "account:acc-auth",
          {
            scope: "account",
            scopeId: "acc-auth",
            state: "unknown",
            source: "adapter-query",
            checkedAt: nowIso,
            errorKind: "auth",
          },
        ],
        [
          "harness:local-unsup",
          {
            scope: "harness",
            scopeId: "local-unsup",
            state: "unsupported",
            source: "adapter-query",
            checkedAt: nowIso,
          },
        ],
      ]);

      const identities = [
        { id: "harness:codex-cli", ref: { harness: "codex-cli" }, name: "Codex", default: true, targetId: "codex-cli", harnessId: "codex-cli", model: "gpt-5", reasoningEffort: "high", issues: [] },
        { id: "harness:claude-code", ref: { harness: "claude-code" }, name: "Claude Code", default: true, targetId: "claude-code", harnessId: "claude-code", model: "claude-opus", reasoningEffort: "high", issues: [] },
        { id: "identity:gw-member", ref: { identity: "gw-member" }, name: "Gateway Bot", targetId: "codex-cli", harnessId: "codex-cli", gateway: "gw-usd", issues: [] },
        { id: "harness:gemini-cli", ref: { harness: "gemini-cli" }, name: "Gemini CLI", default: true, targetId: "gemini-cli", harnessId: "gemini-cli", issues: [] },
        { id: "identity:auth-err", ref: { identity: "auth-err" }, name: "Auth Seat", targetId: "codex-cli", harnessId: "codex-cli", accountId: "acc-auth", issues: [] },
        { id: "harness:local-unsup", ref: { harness: "local-unsup" }, name: "NoQuota", default: true, targetId: "local-unsup", harnessId: "local-unsup", issues: [] },
      ];

      const groups: GroupSummary[] = [
        {
          workspaceId: "ws-q",
          name: "Quota Team",
          rootPath: "/ws/q",
          members: 5,
          runningCount: 4,
          errorCount: 1,
          activeMembers: [
            { memberId: "m-ok-pct", name: "PctSeat", state: "running", harness: "codex-cli" },
            { memberId: "m-low", name: "LowSeat", state: "running", harness: "claude-code" },
            { memberId: "m-bal", name: "BalSeat", state: "running", identity: "gw-member" },
            { memberId: "m-exh", name: "ExhSeat", state: "error", harness: "gemini-cli" },
            { memberId: "m-auth", name: "AuthSeat", state: "running", identity: "auth-err" },
            { memberId: "m-none", name: "NoQuotaSeat", state: "running", harness: "local-unsup" },
          ],
        },
      ];

      const cliGroups: CliGroup[] = [
        {
          id: "cli-q",
          name: "CLI Quota",
          defaultCwd: "/repo/q",
          layout: {
            type: "split",
            id: "s-q",
            direction: "horizontal",
            ratio: 0.5,
            first: { type: "leaf", paneId: "p-tui" },
            second: { type: "leaf", paneId: "p-shell" },
          },
          panes: [
            { id: "p-tui", kind: "tui", title: "Codex TUI", cwd: "/repo/q", identityRef: { harness: "codex-cli" }, workspaceIsolation: false },
            { id: "p-shell", kind: "shell", title: "Plain Shell", cwd: "/repo/q", workspaceIsolation: false },
          ],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ];

      const baseSecFields = {
        isChief: false,
        pendingSetup: false,
        userTags: [] as string[],
        hasSoul: false,
        hasMemory: false,
        channelCount: 0,
        pendingApprovals: 0,
        autoStart: false,
        approvalMode: "manual" as const,
        autonomousGroupControl: false,
        permissions: {
          selfAndPreferences: false,
          groupOperations: false,
          knowledgeAndArchive: false,
          workspaceAndRepos: false,
          aiInfraAndTooling: false,
          channelsAndPlugins: false,
        },
      };
      const secretaries: import("./types.js").SecretarySummary[] = [
        {
          ...baseSecFields,
          id: "sec-1",
          name: "Lead Secretary",
          configured: true,
          enabled: true,
          state: "idle",
          busy: false,
          groupCount: 1,
          harness: "codex-cli",
          metrics: { contextPercent: 47, contextUsedTokens: 47000, contextWindowTokens: 100000, tokensPerSec: 32, model: "gpt-5" },
        },
        {
          ...baseSecFields,
          id: "sec-empty",
          name: "Unconfigured Sec",
          configured: false,
          enabled: false,
          state: "disabled",
          busy: false,
          groupCount: 0,
        },
      ];

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(WrittenIdentityContext.Provider, {
                value: {
                  quotaMap,
                  quotaAccounts: [],
                  identities,
                  openQuickDerive: noop,
                  openScanHarness: noop,
                },
                children: React.createElement(SessionListPane, {
                  groups,
                  secretaries,
                  relayThreads: [],
                  cliGroups,
                  cliSessions: [],
                  identities,
                  idleAlerts: [],
                  selectedId: "ws-q",
                  search: "",
                  visible: true,
                  busyKeys: new Set<string>(),
                  onSelectGroup: noop,
                  onSelectSecretary: noop,
                  onSelectRelay: noop,
                  onManageSecretaries: noop,
                  onCreateSecretary: noop,
                  onCreateGroup: noop,
                  onOpenSecretaryConfig: noop,
                  onOpenGroupConfig: noop,
                  onCreateRelay: noop,
                  onTogglePin: noop,
                  onToggleArchive: noop,
                  onGroupLifecycle: noop,
                  onGroupAssignTask: noop,
                  onSecretaryQuickAction: noop,
                  onRelayStop: noop,
                  onRelayRename: noop,
                  onRelayDelete: noop,
                }),
              }),
            }),
          );
        });

        // 0 extra RPCs triggered by sidebar rendering
        assert.deepEqual(rpcCalls, [], "W1-9 must trigger 0 extra RPCs");

        // Zero MemberTelemetryChip, context %, or reasoning effort anywhere in the left sidebar
        assert.equal(findElements(container, (el) => el.classList.contains("member-telemetry-chip")).length, 0);
        assert.doesNotMatch(container.textContent, /上下文|47%|tok\/s|\(high\)/);

        const subQuotaOf = (subId: string) => {
          const row = findElements(container, (el) => el.getAttribute("data-sub-id") === subId)[0];
          assert.ok(row, `expected subrow ${subId}`);
          return findElements(row, (el) => el.classList.contains("wsl-subrow-quota"))[0] ?? null;
        };

        // Group active member subrows: ok %, low, ok balance, exhausted, auth, unsupported -> null
        const qPct = subQuotaOf("m-ok-pct");
        assert.equal(qPct?.getAttribute("data-tone"), "ok");
        assert.match(qPct?.textContent ?? "", /82%/);

        const qLow = subQuotaOf("m-low");
        assert.equal(qLow?.getAttribute("data-tone"), "low");
        assert.match(qLow?.textContent ?? "", /剩 12%|12% left/, "UX-4: left-sidebar low quota must use unified remaining format without mixed-language window prefix");
        assert.doesNotMatch(qLow?.textContent ?? "", /^7d /);

        const qBal = subQuotaOf("m-bal");
        assert.equal(qBal?.getAttribute("data-tone"), "ok");
        assert.match(qBal?.textContent ?? "", /\$12\.50/);

        const qExh = subQuotaOf("m-exh");
        assert.equal(qExh?.getAttribute("data-tone"), "exhausted");
        assert.match(qExh?.textContent ?? "", /耗尽|Exhausted/);

        const qAuth = subQuotaOf("m-auth");
        assert.equal(qAuth?.getAttribute("data-tone"), "auth");
        assert.match(qAuth?.textContent ?? "", /凭据异常|Auth Error/);

        assert.equal(subQuotaOf("m-none"), null, "unsupported quota must render zero placeholder node");

        // CLI subrows: tui renders quota badge, plain shell renders zero quota badge
        const qCliTui = subQuotaOf("p-tui");
        assert.equal(qCliTui?.getAttribute("data-tone"), "ok");
        assert.match(qCliTui?.textContent ?? "", /82%/);
        assert.equal(subQuotaOf("p-shell"), null, "plain shell pane must never render quota badge");

        // Secretary row: configured secretary renders concise client + quota line; unconfigured renders zero meta row
        const secRow = findElements(container, (el) => el.getAttribute("data-sec-id") === "sec-1")[0];
        assert.ok(secRow);
        const secMeta = findElements(secRow, (el) => el.classList.contains("wsl-sec-meta"))[0];
        assert.ok(secMeta, "configured secretary row must show concise client + quota meta row");
        const secQuota = findElements(secMeta, (el) => el.classList.contains("wsl-subrow-quota"))[0];
        assert.equal(secQuota?.getAttribute("data-tone"), "ok");
        assert.match(secQuota?.textContent ?? "", /82%/);

        const emptySecRow = findElements(container, (el) => el.getAttribute("data-sec-id") === "sec-empty")[0];
        assert.ok(emptySecRow);
        assert.equal(findElements(emptySecRow, (el) => el.classList.contains("wsl-sec-meta")).length, 0);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-4b (#172) regression: useProgressiveChatWindow keeps tail window on large top history prepend and expands under EXPAND_STEP_CHARS calling onBeforeExpand each frame", async () => {
    const { computeNextProgressiveStep } = await import("./useProgressiveChatWindow.js");
    // B06: single-step budget must check remaining budget before admitting next item (39,000 + 39,000 = 78,000 > 40,000 -> admit 1)
    assert.equal(
      computeNextProgressiveStep(100, 200, 45, () => 39_000),
      101,
      "B06: must not overshoot EXPAND_STEP_CHARS by admitting a second 39,000-char item",
    );
    // Single item larger than budget still guarantees forward progress (+1)
    assert.equal(computeNextProgressiveStep(100, 200, 45, () => 80_000), 101);

    await withFakeDom(async ({ container, raf, createRoot }) => {
      let latestVisible = 0;
      let beforeExpandCalls = 0;
      const expandFnRefs: Array<(n: number) => void> = [];

      function Probe(props: { items: Array<{ id: string; len: number }>; minRequiredCount?: number }) {
        const res = useProgressiveChatWindow({
          sessionKey: "group:prepend-172",
          totalCount: props.items.length,
          oldestItemKey: props.items[0]?.id ?? null,
          steadyCount: Number.POSITIVE_INFINITY,
          minRequiredCount: props.minRequiredCount ?? 0,
          itemChars: (index) => props.items[props.items.length - 1 - index]!.len,
          onBeforeExpand: () => { beforeExpandCalls += 1; },
        });
        latestVisible = res.visibleCount;
        expandFnRefs.push(res.expandToCount);
        return null;
      }

      const initialItems = Array.from({ length: 10 }, (_, i) => ({ id: `m-${101 + i}`, len: 500 }));
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(React.createElement(Probe, { items: initialItems }));
        });
        assert.equal(latestVisible, 10, "initial 10 short items hydrate immediately");

        // Live tail append on hydrated conversation appears immediately without waiting for rAF and keeps expandToCount stable (B1)
        const expandBeforeAppend = expandFnRefs.at(-1);
        const withLiveTail = [...initialItems, { id: "m-111", len: 500 }];
        await React.act(async () => {
          root.render(React.createElement(Probe, { items: withLiveTail }));
        });
        assert.equal(latestVisible, 11, "live tail append must appear immediately");
        assert.equal(expandFnRefs.at(-1), expandBeforeAppend, "B1: live tail append must not recreate expandToCount");

        // Prepend 100 large historical messages (10,000 chars each) WITH non-bottom saved anchor preload (minRequiredCount = 11 + 10 = 21) -> B06 must NOT jump to 21 synchronously before rAF!
        const olderItems = Array.from({ length: 100 }, (_, i) => ({ id: `m-${1 + i}`, len: 10_000 }));
        const prepended = [...olderItems, ...withLiveTail];
        await React.act(async () => {
          root.render(React.createElement(Probe, { items: prepended, minRequiredCount: 21 }));
        });
        assert.equal(
          latestVisible,
          11,
          "B06/#172: prepending 100 large history items with non-bottom anchor preload must NOT jump synchronously before rAF",
        );

        // First animation frame expands by <= EXPAND_STEP_CHARS (4 * 10,000 = 40,000 chars) and calls onBeforeExpand
        await React.act(async () => {
          assert.equal(raf.flushNextFrame(), 1);
        });
        assert.equal(beforeExpandCalls, 1, "onBeforeExpand must fire before frame 1 expansion");
        assert.equal(latestVisible, 15, "frame 1 must add at most 4 items (40,000 chars budget)");

        await React.act(async () => {
          assert.equal(raf.flushNextFrame(), 1);
        });
        assert.equal(beforeExpandCalls, 2, "onBeforeExpand must fire before frame 2 expansion");
        assert.equal(latestVisible, 19, "frame 2 must add at most 4 items (40,000 chars budget)");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-4a/4c B03 regression: loadOlderChat preserves cross-page delivery failure and ack receipts whose seq >= currentOldest so scheduled failure stays Tier 3", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { useWorkspaceData }, { classifyGroupSystemNotice }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./useWorkspaceData.js"),
      import("./system-notice-tiers.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const groupObj = {
        specVersion: "1" as const,
        name: "Receipt Team",
        leadMemberId: "lead",
        rules: "",
        members: [{ id: "lead", name: "Lead", role: "lead", harness: "codex-cli" }],
      };
      const initialPage = Array.from({ length: 100 }, (_, i) => {
        const seq = i === 0 ? 2 : i + 4;
        return {
          type: "message" as const,
          seq,
          ts: "2026-12-24T00:00:00.000Z",
          id: `m-${seq}`,
          text: `msg ${seq}`,
          from: "user",
          mentions: [],
          rootUserMessageId: `m-${seq}`,
        };
      });
      const olderPageWithReceipts = [
        {
          type: "message" as const,
          seq: 1,
          ts: "2026-12-24T00:00:00.000Z",
          id: "m-sched-1",
          text: "@backend 【Hikoo 定时任务】cron-check\n\n检查状态",
          from: "system",
          mentions: ["backend"],
          rootUserMessageId: "m-sched-1",
        },
        {
          type: "delivery" as const,
          seq: 3,
          ts: "2026-12-24T00:00:01.000Z",
          messageId: "m-sched-1",
          to: "backend",
          status: "failed" as const,
          reason: "SCHEDULED_TASK",
          xDeliveryError: { code: "MEMBER_DISABLED" },
        },
        {
          type: "ack" as const,
          seq: 4,
          ts: "2026-12-24T00:00:02.000Z",
          messageId: "m-sched-1",
          from: "lead",
        },
      ];

      const bridge = createFakeBridge(async (method, rawParams) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        if (method === "groups.get") return { workspaceId: "ws-b03", group: groupObj, rootPath: "/ws/b03" };
        if (method === "members.status") return { statuses: [] };
        if (method === "progress.get") return { progress: null };
        if (method === "docs.list") return { docs: [] };
        if (method === "chat.list") {
          if (typeof params.beforeSeq === "number") {
            return {
              group: groupObj,
              events: olderPageWithReceipts,
              cursors: {},
              sending: [],
              steering: [],
              hasMore: false,
              oldestSeq: 1,
            };
          }
          return {
            group: groupObj,
            events: initialPage,
            cursors: {},
            sending: [],
            steering: [],
            hasMore: true,
            oldestSeq: 2,
          };
        }
        return {};
      });

      const summary: GroupSummary = { workspaceId: "ws-b03", name: "Receipt Team", rootPath: "/ws/b03", members: 1 };
      const stableNoop = () => {};
      const stableAsync = async () => {};
      let hookState: ReturnType<typeof useWorkspaceData> | null = null;
      function Probe() {
        hookState = useWorkspaceData({
          summary,
          visible: true,
          chatSignal: 0,
          groupChangedSignal: 0,
          docsSignal: 0,
          progressSignal: 0,
          statusSignal: 0,
          onRefreshCatalog: stableAsync,
          onStatus: stableNoop,
          onNotice: stableNoop,
        });
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, { children: React.createElement(Probe) }),
            }),
          );
        });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        await React.act(async () => { await hookState!.loadOlderChat(); });

        const events = hookState!.chat?.events ?? [];
        assert.equal(events.length, 103, "B03: must keep older message plus cross-page failed delivery (seq=3) and ack (seq=4)");
        assert.ok(events.some((e) => e.seq === 3 && e.type === "delivery"), "B03: cross-page delivery failure receipt must survive");
        assert.ok(events.some((e) => e.seq === 4 && e.type === "ack"), "B03: cross-page ack receipt must survive");
        const schedMsg = events.find((e) => e.type === "message" && e.id === "m-sched-1") as { from: string; text: string };
        const schedDeliveries = events.filter((e) => e.type === "delivery" && e.messageId === "m-sched-1");
        const cls = classifyGroupSystemNotice(schedMsg, schedDeliveries as never);
        assert.equal(cls?.tier, 3, "B03: scheduled message with cross-page failure receipt must remain Tier 3");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-4a (#172) regression: loadOlderChat discards cursor-mismatched page after concurrent full refresh and re-fetches from latest oldestSeq without dropping middle page", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { useWorkspaceData }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./useWorkspaceData.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const makeMsgs = (fromSeq: number, toSeq: number) =>
        Array.from({ length: toSeq - fromSeq + 1 }, (_, i) => {
          const seq = fromSeq + i;
          return {
            type: "message" as const,
            seq,
            ts: "2026-12-24T00:00:00.000Z",
            id: `m-${seq}`,
            text: `msg ${seq}`,
            from: "user",
            mentions: [],
            rootUserMessageId: `m-${seq}`,
          };
        });
      const groupObj = {
        specVersion: "1" as const,
        name: "Page Team",
        leadMemberId: "lead",
        rules: "",
        members: [{ id: "lead", name: "Lead", role: "lead", harness: "codex-cli" }],
      };

      let releaseStaleOlder!: (val: unknown) => void;
      const staleOlderGate = new Promise((resolve) => { releaseStaleOlder = resolve; });
      const beforeSeqCalls: number[] = [];
      let fullCalls = 0;

      const bridge = createFakeBridge(async (method, rawParams) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        if (method === "groups.get") {
          return { workspaceId: "ws-172", group: groupObj, rootPath: "/ws/172" };
        }
        if (method === "members.status") return { statuses: [] };
        if (method === "progress.get") return { progress: null };
        if (method === "docs.list") return { docs: [] };
        if (method === "chat.list") {
          if (typeof params.beforeSeq === "number") {
            beforeSeqCalls.push(params.beforeSeq);
            if (params.beforeSeq === 101) {
              return staleOlderGate;
            }
            if (params.beforeSeq === 201) {
              return {
                group: groupObj,
                events: makeMsgs(101, 200),
                cursors: {},
                sending: [],
                steering: [],
                hasMore: true,
                oldestSeq: 101,
              };
            }
          }
          fullCalls += 1;
          if (fullCalls === 1) {
            return {
              group: groupObj,
              events: makeMsgs(101, 200),
              cursors: {},
              sending: [],
              steering: [],
              hasMore: true,
              oldestSeq: 101,
            };
          }
          // Concurrent full refresh shifts window to [201..300]
          return {
            group: groupObj,
            events: makeMsgs(201, 300),
            cursors: {},
            sending: [],
            steering: [],
            hasMore: true,
            oldestSeq: 201,
          };
        }
        return {};
      });

      const summary: GroupSummary = {
        workspaceId: "ws-172",
        name: "Page Team",
        rootPath: "/ws/172",
        members: 1,
      };
      const stableRefreshCatalog = async () => {};
      const stableStatus = () => {};
      const stableNotice = () => {};
      let hookState: ReturnType<typeof useWorkspaceData> | null = null;
      function Probe({ chatSignal }: { chatSignal: number }) {
        hookState = useWorkspaceData({
          summary,
          visible: true,
          chatSignal,
          groupChangedSignal: 0,
          docsSignal: 0,
          progressSignal: 0,
          statusSignal: 0,
          onRefreshCatalog: stableRefreshCatalog,
          onStatus: stableStatus,
          onNotice: stableNotice,
        });
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(Probe, { chatSignal: 0 }),
              }),
            }),
          );
        });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 20)); });
        assert.equal(hookState!.chat?.oldestSeq, 101);
        assert.equal(hookState!.chat?.events.length, 100);

        // Start loadOlderChat with beforeSeq=101 (hangs in flight)
        let loadOlderPromise!: Promise<void>;
        await React.act(async () => {
          loadOlderPromise = hookState!.loadOlderChat();
        });
        assert.deepEqual(beforeSeqCalls, [101]);

        // Trigger concurrent full refresh (shifts window to [201..300], oldestSeq=201)
        await React.act(async () => {
          await hookState!.refreshAll();
        });
        assert.equal(hookState!.chat?.oldestSeq, 201);

        // Now resolve stale beforeSeq=101 response with [1..100]
        await React.act(async () => {
          releaseStaleOlder({
            group: groupObj,
            events: makeMsgs(1, 100),
            cursors: {},
            sending: [],
            steering: [],
            hasMore: false,
            oldestSeq: 1,
          });
          await loadOlderPromise;
        });

        assert.deepEqual(beforeSeqCalls, [101, 201], "#172: must re-fetch with latest oldestSeq=201 after cursor mismatch");
        const seqs = (hookState!.chat?.events ?? []).map((e) => e.seq);
        assert.equal(seqs[0], 101);
        assert.equal(seqs.at(-1), 300);
        assert.equal(seqs.length, 200, "#172: middle page [101..200] must never be lost");
        for (let i = 1; i < seqs.length; i += 1) {
          assert.equal(seqs[i], seqs[i - 1]! + 1, "merged message sequence must be strictly contiguous");
        }
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-3a (#171) regression: external write-code into existing CLI group deleted during terminal.open does NOT resurrect group and kills orphan terminal", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { ChatWorkbenchPage }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./ChatWorkbenchPage.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const nowIso = "2026-12-24T00:00:00.000Z";
      const existingGroup: CliGroup = {
        id: "cli-target",
        name: "Repo CLI",
        defaultCwd: "/repo/171",
        layout: { type: "leaf", paneId: "p-orig" },
        panes: [{ id: "p-orig", kind: "shell", cwd: "/repo/171", workspaceIsolation: false }],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      let releaseOpen!: (val: unknown) => void;
      const openGate = new Promise((resolve) => { releaseOpen = resolve; });
      const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const killedIds: string[] = [];
      const statusCalls: Array<{ text: string; isError: boolean }> = [];
      let killFailError: Error | null = null;
      let cliGroupsState: CliGroup[] = [existingGroup];

      const bridge = Object.assign(
        createFakeBridge(async (method, rawParams) => {
          const params = (rawParams ?? {}) as Record<string, unknown>;
          rpcCalls.push({ method, params });
          if (method === "terminal.open") return openGate;
          if (method === "cliGroups.delete") {
            cliGroupsState = [];
            return { deleted: true, cliGroups: [] };
          }
          if (method === "cliGroups.save") {
            const g = params.group as CliGroup;
            if (params.requireExisting && !cliGroupsState.some((x) => x.id === g.id)) {
              return { skippedDeleted: true, cliGroups: cliGroupsState };
            }
            cliGroupsState = [...cliGroupsState.filter((x) => x.id !== g.id), g];
            return { group: g, cliGroups: cliGroupsState };
          }
          if (method === "terminal.kill") {
            // Mirror vortex-of-ai TerminalService strictObject({ terminalId, attachId?, signal? })
            const allowedKeys = new Set(["terminalId", "attachId", "signal"]);
            const unknownKey = Object.keys(params).find((k) => !allowedKeys.has(k));
            if (unknownKey) {
              throw new Error(`INVALID_ARGUMENT terminal.kill: Unrecognized key: "${unknownKey}"`);
            }
            if (killFailError) throw killFailError;
            return { killed: true };
          }
          return {};
        }),
        { platform: "darwin" },
      );

      const noop = () => {};
      const stableRefreshCatalog = async () => {};
      const stableOnCliGroupsReplace = (next: CliGroup[]) => { cliGroupsState = next; };
      const stableOnCliSessionKilled = (id: string) => { killedIds.push(id); };
      const emptyIdentities: import("./types.js").StandardIdentityItem[] = [];
      const emptySessions: import("@hikoo-core/ai-law-contracts").TerminalSessionInfo[] = [];
      const renderPage = (
        root: Root,
        groups: CliGroup[],
        navReq: import("./types.js").CliGroupsNavRequest | null,
      ) =>
        root.render(
          React.createElement(UiBridgeProvider, {
            bridge,
            children: React.createElement(PaperToastProvider, {
              children: React.createElement(ChatWorkbenchPage, {
                catalog: {
                  groups: [],
                  secretaries: [],
                  relayThreads: [],
                  cliGroups: groups,
                  identities: [],
                  issues: [],
                  workspaces: [{ id: "ws-171", name: "Repo", rootPath: "/repo/171" }],
                },
                loaded: true,
                selectedId: "__cli__:cli-target",
                onSelectId: noop,
                standardIdentities: emptyIdentities,
                chatSignal: 0,
                groupChangedSignal: 0,
                docsSignal: 0,
                progressSignal: 0,
                statusSignal: 0,
                secretarySignal: 0,
                relaySignal: 0,
                cliSessions: emptySessions,
                cliGroupsNavRequest: navReq,
                onCliGroupsReplace: stableOnCliGroupsReplace,
                onCliSessionKilled: stableOnCliSessionKilled,
                visible: true,
                sectionEpoch: 1,
                onNavigateSection: noop,
                onRefreshCatalog: stableRefreshCatalog,
                onStatus: (text: string, isError?: boolean) => { statusCalls.push({ text, isError: Boolean(isError) }); },
              }),
            }),
          }),
        );

      const root = createRoot(container as unknown as Element);
      try {
        // Trigger external write-code targeting existingGroup (cwd=/repo/171) -> hangs in terminal.open
        await React.act(async () => {
          renderPage(root, cliGroupsState, { seq: 1, action: "write-code", cwd: "/repo/171" });
        });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 15)); });
        assert.ok(rpcCalls.some((c) => c.method === "terminal.open"), "write-code must invoke terminal.open");

        // While terminal.open is hanging, delete cli-target via CliGroupWorkspaceView delete button + confirm dialog
        const delBtn = findElements(container, (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "删除")[0];
        assert.ok(delBtn, "expected delete-group button in CliGroupWorkspaceView");
        await React.act(async () => { dispatchClick(delBtn); });
        const confirmBtn = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.classList.contains("sp-button--danger"),
        )[0];
        assert.ok(confirmBtn, "expected danger confirm button in delete dialog");
        await React.act(async () => { dispatchClick(confirmBtn); });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 15)); });
        assert.equal(cliGroupsState.length, 0, "cli-target must be deleted before terminal.open resolves");

        // Now resolve terminal.open with orphan terminal
        await React.act(async () => {
          releaseOpen({
            session: {
              terminalId: "term-orphan-171",
              kind: "shell",
              title: "Shell",
              cwd: "/repo/171",
              cols: 80,
              rows: 24,
              status: "running",
              activity: "idle",
              createdAt: nowIso,
              meta: { workbench: true, cliGroupId: "cli-target" },
            },
          });
          await new Promise((r) => setTimeout(r, 30));
        });

        assert.equal(
          rpcCalls.filter((c) => c.method === "cliGroups.save").length,
          0,
          "#171: must NOT call cliGroups.save to resurrect deleted CLI group",
        );
        assert.equal(cliGroupsState.length, 0, "#171: deleted CLI group must remain deleted");
        const killCalls = rpcCalls.filter((c) => c.method === "terminal.kill");
        assert.equal(killCalls.length, 1, "B02: orphan terminal must invoke terminal.kill once");
        assert.deepEqual(
          killCalls[0]!.params,
          { terminalId: "term-orphan-171" },
          "#171: terminal.kill must pass strictly { terminalId } without unknown key `remove`",
        );
        assert.deepEqual(killedIds, ["term-orphan-171"]);

        // B02 negative control: non-missing terminal.kill error must NOT silently call onCliSessionKilled and must surface error status
        rpcCalls.length = 0;
        killedIds.length = 0;
        statusCalls.length = 0;
        cliGroupsState = [existingGroup];
        killFailError = new Error("INTERNAL: PTY busy");
        let releaseOpen2!: (val: unknown) => void;
        const openGate2 = new Promise((resolve) => { releaseOpen2 = resolve; });
        const origInvoke = bridge.invoke;
        bridge.invoke = (async (method: string, rawParams?: unknown) => {
          if (method === "terminal.open") {
            rpcCalls.push({ method, params: (rawParams ?? {}) as Record<string, unknown> });
            return openGate2;
          }
          return origInvoke(method, rawParams as Record<string, unknown> | undefined);
        }) as typeof bridge.invoke;
        await React.act(async () => {
          renderPage(root, cliGroupsState, { seq: 2, action: "write-code", cwd: "/repo/171" });
        });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 15)); });
        const delBtn2 = findElements(container, (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "删除")[0];
        assert.ok(delBtn2);
        await React.act(async () => { dispatchClick(delBtn2); });
        const confirmBtn2 = findElements(
          doc.body,
          (el) => el.tagName === "BUTTON" && el.classList.contains("sp-button--danger"),
        )[0];
        assert.ok(confirmBtn2);
        await React.act(async () => { dispatchClick(confirmBtn2); });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 15)); });
        await React.act(async () => {
          releaseOpen2({
            session: {
              terminalId: "term-orphan-busy",
              kind: "shell",
              title: "Shell",
              cwd: "/repo/171",
              cols: 80,
              rows: 24,
              status: "running",
              activity: "idle",
              createdAt: nowIso,
              meta: { workbench: true, cliGroupId: "cli-target" },
            },
          });
          await new Promise((r) => setTimeout(r, 30));
        });
        assert.deepEqual(killedIds, [], "B02: non-missing terminal.kill error must NOT silently hide running session");
        assert.ok(statusCalls.some((s) => s.isError && /PTY busy/.test(s.text)), "B02: real kill failure must be surfaced");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("W1-2c (#170) regression: refreshQuota uses attemptedKeys & failedKeys denominator so 1 fresh + 1 thrown + 1 auth error reports partial failure instead of false all-green, and all-failed reports error instead of empty", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { useWorkspaceData }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./useWorkspaceData.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const t0 = "2026-12-24T09:00:00.000Z";
      const t1 = "2026-12-24T10:00:00.000Z";
      const groupObj = {
        specVersion: "1" as const,
        name: "Quota 170 Team",
        leadMemberId: "m1",
        rules: "",
        members: [
          { id: "m1", name: "GW", role: "lead", harness: "codex-cli" },
          { id: "m2", name: "ACC", role: "dev", harness: "codex-cli" },
          { id: "m3", name: "HAR", role: "qa", harness: "claude-code" },
        ],
      };

      let refreshMode: "partial-with-missing-and-auth" | "all-failed-empty-snapshots" = "partial-with-missing-and-auth";
      const statusCalls: Array<{ text: string; error?: boolean }> = [];
      const bridge = createFakeBridge(async (method) => {
        if (method === "groups.get") return { workspaceId: "ws-170", group: groupObj, rootPath: "/ws/170" };
        if (method === "chat.list") {
          return { group: groupObj, events: [], cursors: {}, sending: [], steering: [], hasMore: false };
        }
        if (method === "members.status") {
          return {
            statuses: [
              { memberId: "m1", state: "idle", quotaScope: { scope: "gateway", id: "gw-1" }, quota: { scope: "gateway", scopeId: "gw-1", state: "ok", source: "adapter-query", checkedAt: t0, remaining: 5, unit: "usd" } },
              { memberId: "m2", state: "idle", quotaScope: { scope: "account", id: "acc-2" } },
              { memberId: "m3", state: "idle", quotaScope: { scope: "harness", id: "h-3" } },
            ],
          };
        }
        if (method === "progress.get") return { progress: null };
        if (method === "docs.list") return { docs: [] };
        if (method === "members.quota.refresh") {
          if (refreshMode === "partial-with-missing-and-auth") {
            // 3 scopes attempted: gw-1 fresh ok, acc-2 threw (omitted from snapshots!), h-3 returned auth error!
            return {
              snapshots: [
                { scope: "gateway", scopeId: "gw-1", state: "ok", source: "adapter-query", checkedAt: t1, remaining: 8, unit: "usd" },
                { scope: "harness", scopeId: "h-3", state: "unknown", source: "adapter-query", checkedAt: t1, errorKind: "auth" },
              ],
              attemptedKeys: ["gateway:gw-1", "account:acc-2", "harness:h-3"],
              failedKeys: ["account:acc-2", "harness:h-3"],
            };
          }
          // All 3 attempted scopes failed and returned 0 snapshots
          return {
            snapshots: [],
            attemptedKeys: ["gateway:gw-1", "account:acc-2", "harness:h-3"],
            failedKeys: ["gateway:gw-1", "account:acc-2", "harness:h-3"],
          };
        }
        return {};
      });

      const summary: GroupSummary = {
        workspaceId: "ws-170",
        name: "Quota 170 Team",
        rootPath: "/ws/170",
        members: 3,
      };
      const stableRefreshCatalog = async () => {};
      const stableStatus = (text: string, error?: boolean) => { statusCalls.push({ text, error }); };
      const stableNotice = () => {};
      let hookState: ReturnType<typeof useWorkspaceData> | null = null;
      function Probe() {
        hookState = useWorkspaceData({
          summary,
          visible: true,
          chatSignal: 0,
          groupChangedSignal: 0,
          docsSignal: 0,
          progressSignal: 0,
          statusSignal: 0,
          onRefreshCatalog: stableRefreshCatalog,
          onStatus: stableStatus,
          onNotice: stableNotice,
        });
        return null;
      }

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(Probe),
              }),
            }),
          );
        });
        await React.act(async () => { await new Promise((r) => setTimeout(r, 20)); });

        // Case 1: 3 attempted (1 fresh, 1 omitted/thrown, 1 auth error) -> must report "1 项成功，2 项未更新" (error=true)!
        statusCalls.length = 0;
        refreshMode = "partial-with-missing-and-auth";
        await React.act(async () => { await hookState!.refreshQuota(); });
        assert.equal(statusCalls.at(-1)?.error, true, "partial failure must be error=true");
        assert.match(
          statusCalls.at(-1)?.text ?? "",
          /1 项成功，2 项未更新|1 updated, 2 unchanged/,
          `expected 1/3 partial feedback using attemptedKeys denominator, got: ${statusCalls.at(-1)?.text}`,
        );

        // Case 2: All 3 attempted scopes failed returning 0 snapshots -> must NOT report harmless "empty"!
        statusCalls.length = 0;
        refreshMode = "all-failed-empty-snapshots";
        await React.act(async () => { await hookState!.refreshQuota(); });
        assert.equal(statusCalls.at(-1)?.error, true, "all-failed refresh must be error=true, never harmless empty");
        assert.doesNotMatch(statusCalls.at(-1)?.text ?? "", /没有可查询|No member quotas/);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Item 3 (UX-SIDEBAR-IDLE-GROUP): aligns all project groups with chevrons, renders grey handoff sub-row with split clicks, handles missing secretary and lifecycle collapse transitions", async () => {
    const [{ UiBridgeProvider }, { SessionListPane }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./GroupListPane.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const bridge = createFakeBridge(async () => ({}));
      const selectedGroups: string[] = [];
      const selectedSecretaries: string[] = [];
      const callbacks = {
        onSelectGroup(wsId: string) { selectedGroups.push(wsId); },
        onSelectSecretary(secId: string) { selectedSecretaries.push(secId); },
        onSelectRelay() {},
        onManageSecretaries() {},
        onCreateSecretary() {},
        onCreateGroup() {},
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
      };
      const secretaries: SecretarySummary[] = [
        {
          id: "sec-neko",
          name: "秘书猫猫",
          isChief: true,
          enabled: true,
          configured: true,
          pendingSetup: false,
          userTags: [],
          hasSoul: false,
          hasMemory: false,
          channelCount: 0,
          pendingApprovals: 0,
          autoStart: false,
          approvalMode: "manual",
          autonomousGroupControl: false,
          permissions: {
            selfAndPreferences: true,
            groupOperations: true,
            knowledgeAndArchive: true,
            workspaceAndRepos: false,
            aiInfraAndTooling: false,
            channelsAndPlugins: false,
          },
          busy: false,
          state: "idle",
          groupCount: 3,
        },
      ];
      const baseGroups: GroupSummary[] = [
        {
          workspaceId: "ws-idle-bound",
          name: "Bound Idle Group",
          rootPath: "/ws/idle-bound",
          members: 4,
          runningCount: 0,
          onlineCount: 0,
          lifecycle: "active",
          secretaryId: "sec-neko",
        },
        {
          workspaceId: "ws-idle-unassigned",
          name: "No Secretary Group",
          rootPath: "/ws/idle-none",
          members: 2,
          runningCount: 0,
          lifecycle: "active",
        },
        {
          workspaceId: "ws-idle-deleted-sec",
          name: "Deleted Secretary Group",
          rootPath: "/ws/idle-del",
          members: 2,
          runningCount: 0,
          lifecycle: "active",
          secretaryId: "sec-deleted-missing",
        },
        {
          workspaceId: "ws-paused",
          name: "Paused Group",
          rootPath: "/ws/paused",
          members: 3,
          runningCount: 0,
          lifecycle: "paused",
          secretaryId: "sec-neko",
        },
        {
          workspaceId: "ws-completed",
          name: "Completed Group",
          rootPath: "/ws/completed",
          members: 3,
          runningCount: 0,
          lifecycle: "completed",
          secretaryId: "sec-neko",
        },
      ];
      const busyKeys = new Set<string>();
      const empty: never[] = [];

      function Host({ groups }: { groups: GroupSummary[] }) {
        return React.createElement(UiBridgeProvider, {
          bridge,
          children: React.createElement(SessionListPane, {
            groups,
            secretaries,
            relayThreads: empty,
            identities: empty,
            idleAlerts: empty,
            selectedId: null,
            search: "",
            visible: true,
            busyKeys,
            ...callbacks,
          }),
        });
      }

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(React.createElement(Host, { groups: baseGroups }));
        });

        const groupRows = findElements(
          container,
          (el) => el.classList.contains("wsl-row") && el.getAttribute("data-kind") === "group",
        );
        assert.equal(groupRows.length, 5);
        for (const row of groupRows) {
          assert.ok(row.classList.contains("wsl-row--expandable"), "every project group row must keep uniform expandable alignment");
          const chevron = findElements(row, (el) => el.tagName === "BUTTON" && el.classList.contains("wsl-row-chevron-btn"));
          assert.equal(chevron.length, 1, `group ${row.getAttribute("data-ws-id")} must render a left chevron button`);
        }

        const itemByWs = (wsId: string) =>
          findElements(container, (el) => el.classList.contains("wsl-expandable-item")).find((el) =>
            findElements(el, (c) => c.getAttribute("data-ws-id") === wsId).length > 0,
          );

        // Default expansion: active idle groups expanded; paused & completed collapsed.
        assert.equal(itemByWs("ws-idle-bound")?.getAttribute("data-open"), "true");
        assert.equal(itemByWs("ws-idle-unassigned")?.getAttribute("data-open"), "true");
        assert.equal(itemByWs("ws-idle-deleted-sec")?.getAttribute("data-open"), "true");
        assert.equal(itemByWs("ws-paused")?.getAttribute("data-open"), "false");
        assert.equal(itemByWs("ws-completed")?.getAttribute("data-open"), "false");

        // Summary deduplication: card line2 does not repeat "秘书 秘书猫猫 · 4 人" or "已暂停 · 秘书 秘书猫猫".
        const boundLine2 = findElements(itemByWs("ws-idle-bound")!, (el) => el.classList.contains("wsl-line2"))[0];
        assert.doesNotMatch(boundLine2?.textContent ?? "", /秘书猫猫/);
        assert.match(boundLine2?.textContent ?? "", /4 位成员待命/);
        const pausedLine2 = findElements(itemByWs("ws-paused")!, (el) => el.classList.contains("wsl-line2"))[0];
        assert.doesNotMatch(pausedLine2?.textContent ?? "", /秘书猫猫/);

        // Active idle bound sub-row copy & split click (secretary link stops propagation; row background opens group).
        const boundSubRow = findElements(itemByWs("ws-idle-bound")!, (el) => el.classList.contains("wsl-idle-subrow"))[0]!;
        assert.match(boundSubRow.textContent, /当前无工作中成员/);
        assert.match(boundSubRow.textContent, /已交接秘书/);
        const boundSecBtn = findElements(boundSubRow, (el) => el.getAttribute("data-action") === "select-handoff-secretary")[0]!;
        assert.equal(boundSecBtn.textContent, "秘书猫猫");

        await React.act(async () => { dispatchClick(boundSecBtn); });
        assert.deepEqual(selectedSecretaries, ["sec-neko"]);
        assert.deepEqual(selectedGroups, [], "clicking secretary link must stopPropagation and NOT open the group");

        await React.act(async () => { dispatchClick(boundSubRow); });
        assert.deepEqual(selectedGroups, ["ws-idle-bound"]);
        assert.deepEqual(selectedSecretaries, ["sec-neko"]);

        // Counterexample: unbound & deleted-secretary groups render plain text with NO secretary link button.
        for (const wsId of ["ws-idle-unassigned", "ws-idle-deleted-sec"]) {
          const subRow = findElements(itemByWs(wsId)!, (el) => el.classList.contains("wsl-idle-subrow"))[0]!;
          assert.equal(subRow.textContent.trim(), "当前无工作中成员");
          const secBtns = findElements(subRow, (el) => el.getAttribute("data-action") === "select-handoff-secretary");
          assert.equal(secBtns.length, 0, `${wsId} must not render an empty/broken secretary link`);
        }

        // Expanding paused & completed groups reveals status + clickable secretary link.
        const pausedChevron = findElements(itemByWs("ws-paused")!, (el) => el.classList.contains("wsl-row-chevron-btn"))[0]!;
        await React.act(async () => { dispatchClick(pausedChevron); });
        assert.equal(itemByWs("ws-paused")?.getAttribute("data-open"), "true");
        const pausedSubRow = findElements(itemByWs("ws-paused")!, (el) => el.classList.contains("wsl-idle-subrow"))[0]!;
        assert.match(pausedSubRow.textContent, /已暂停/);
        assert.match(pausedSubRow.textContent, /秘书/);
        const pausedSecBtn = findElements(pausedSubRow, (el) => el.getAttribute("data-action") === "select-handoff-secretary")[0]!;
        await React.act(async () => { dispatchClick(pausedSecBtn); });
        assert.deepEqual(selectedSecretaries, ["sec-neko", "sec-neko"]);
        assert.deepEqual(selectedGroups, ["ws-idle-bound"]);

        // Counterexample: lifecycle transition active -> paused collapses ws-idle-bound while keeping chevron alignment.
        const transitioned = baseGroups.map((g) =>
          g.workspaceId === "ws-idle-bound" ? { ...g, lifecycle: "paused" as const } : g,
        );
        await React.act(async () => {
          root.render(React.createElement(Host, { groups: transitioned }));
        });
        assert.equal(itemByWs("ws-idle-bound")?.getAttribute("data-open"), "false");
        assert.equal(
          findElements(itemByWs("ws-idle-bound")!, (el) => el.classList.contains("wsl-row-chevron-btn")).length,
          1,
        );
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Item 4 (UX-TEMPLATE-UPDATE-BTN): hides button on local templates, handles 3 update states, navigates to adopted:group_template/{id}, and isolates in-flight checks across template switches", async () => {
    const [{ PaperToastProvider, UiBridgeProvider }, { TemplatesPage }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./TemplatesPage.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const mktTplA = {
        specVersion: "1" as const,
        id: "tpl-mkt-a",
        name: "市场模板 A",
        leadMemberId: "lead",
        rules: "",
        source: "market" as const,
        market: { packageId: "group-templates/demo-a", baseVersion: "1.0.0" },
        members: [{ id: "lead", name: "负责人", role: "统筹", harness: "codex-cli" }],
        updatedAt: "2026-12-25T10:00:00.000Z",
      };
      const localTplB = {
        specVersion: "1" as const,
        id: "tpl-local-b",
        name: "纯本机模板 B",
        leadMemberId: "lead",
        rules: "",
        source: "local" as const,
        members: [{ id: "lead", name: "负责人", role: "统筹", harness: "codex-cli" }],
        updatedAt: "2026-12-25T09:00:00.000Z",
      };
      const mktTplC = {
        specVersion: "1" as const,
        id: "tpl-mkt-c",
        name: "市场模板 C",
        leadMemberId: "lead",
        rules: "",
        source: "market" as const,
        market: { packageId: "group-templates/demo-c", baseVersion: "2.0.0" },
        members: [{ id: "lead", name: "负责人", role: "统筹", harness: "codex-cli" }],
        updatedAt: "2026-12-25T08:00:00.000Z",
      };

      let adoptedMode: "up-to-date" | "has-update" | "unavailable" | "error" | "deferred" = "up-to-date";
      let deferredResolve: ((value: unknown) => void) | null = null;
      const adoptedCalls: Array<{ refresh?: boolean }> = [];
      const navigateCalls: Array<Record<string, unknown>> = [];

      const bridge = createFakeBridge(async (method, params) => {
        if (method === "templates.list") {
          return { templates: [mktTplA, localTplB, mktTplC], issues: [] };
        }
        if (method === "market.adopted.list") {
          const p = (params ?? {}) as { refresh?: boolean };
          adoptedCalls.push(p);
          if (adoptedMode === "error") throw new Error("market offline");
          if (adoptedMode === "unavailable") {
            return {
              copies: [
                { type: "group_template", localId: "tpl-mkt-a", base: { id: "group-templates/demo-a", version: "1.0.0" } },
              ],
              catalogUnavailable: true,
            };
          }
          if (adoptedMode === "deferred") {
            return await new Promise((resolve) => {
              deferredResolve = resolve;
            });
          }
          if (adoptedMode === "has-update") {
            return {
              copies: [
                {
                  type: "group_template",
                  localId: "tpl-mkt-a",
                  base: { id: "group-templates/demo-a", version: "1.0.0" },
                  update: { id: "group-templates/demo-a", version: "1.2.0" },
                },
                {
                  type: "group_template",
                  localId: "tpl-mkt-c",
                  base: { id: "group-templates/demo-c", version: "2.0.0" },
                },
              ],
            };
          }
          return {
            copies: [
              { type: "group_template", localId: "tpl-mkt-a", base: { id: "group-templates/demo-a", version: "1.0.0" } },
              { type: "group_template", localId: "tpl-mkt-c", base: { id: "group-templates/demo-c", version: "2.0.0" } },
            ],
          };
        }
        if (method === "shell.navigate") {
          navigateCalls.push((params ?? {}) as Record<string, unknown>);
          return {};
        }
        return {};
      });

      const catalog: CatalogResponse = {
        groups: [],
        workspaces: [],
        identities: [
          {
            ref: { harness: "codex-cli" },
            name: "Codex",
            default: true,
            targetId: "codex-cli",
            harnessId: "codex-cli",
            issues: [],
          },
        ],
        issues: [],
        idleAlerts: [],
        secretaries: [],
        relayThreads: [],
      };

      const root = createRoot(container as unknown as Element);
      const flush = async () => {
        await React.act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
      };
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(TemplatesPage, {
                  catalog,
                  loaded: true,
                  sectionEpoch: 0,
                  active: true,
                  onNavigateSection() {},
                  onRefreshCatalog: async () => {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });
        await flush();

        // Initial activation silently fetched market.adopted.list({ refresh: false }).
        assert.deepEqual(adoptedCalls, [{ refresh: false }]);

        // Selected first item is mktTplA -> shows "检查更新" button.
        const checkBtnA = findElements(container, (el) => el.getAttribute("data-action") === "check-template-market-update")[0];
        assert.ok(checkBtnA, "market template must render Check Updates button");
        assert.match(checkBtnA.textContent, /检查更新/);

        // State 1: Up-to-date manual check passes refresh:true and shows up-to-date toast.
        await React.act(async () => { dispatchClick(checkBtnA); });
        await flush();
        assert.deepEqual(adoptedCalls.at(-1), { refresh: true });
        assert.match(doc.body.textContent, /已是最新版本 v1\.0\.0/);

        // State 2: Catalog unavailable -> graceful warning toast, no crash.
        adoptedMode = "unavailable";
        await React.act(async () => { dispatchClick(checkBtnA); });
        await flush();
        assert.match(doc.body.textContent, /市场目录暂不可达/);

        // State 3: Update discovered -> button switches to "更新至 v1.2.0" and navigates with adopted:group_template/{id}.
        adoptedMode = "has-update";
        await React.act(async () => { dispatchClick(checkBtnA); });
        await flush();
        const updateBtnA = findElements(container, (el) => el.getAttribute("data-action") === "open-template-market-update")[0];
        assert.ok(updateBtnA, "button must switch to Update when copy.update exists");
        assert.match(updateBtnA.textContent, /更新至 v1\.2\.0/);
        await React.act(async () => { dispatchClick(updateBtnA); });
        assert.deepEqual(navigateCalls, [
          {
            pageId: "market",
            tab: "installed",
            itemId: "adopted:group_template/tpl-mkt-a",
            returnPageId: "written-templates",
          },
        ]);

        // Switch to pure local template B -> MUST NOT render check/update button.
        const cardB = findElements(container, (el) => el.getAttribute("data-card-key") === "tpl-local-b")[0]!;
        const cardBBtn = findElements(cardB, (el) => el.tagName === "BUTTON")[0] ?? cardB;
        await React.act(async () => { dispatchClick(cardBBtn); });
        await flush();
        assert.equal(
          findElements(container, (el) =>
            el.getAttribute("data-action") === "check-template-market-update" ||
            el.getAttribute("data-action") === "open-template-market-update",
          ).length,
          0,
          "pure local template must NEVER show market update button",
        );

        // Counterexample: start in-flight check on Market Template C, immediately switch to Local Template B,
        // then resolve C's check -> B must never show button or C's toast.
        const cardC = findElements(container, (el) => el.getAttribute("data-card-key") === "tpl-mkt-c")[0]!;
        const cardCBtn = findElements(cardC, (el) => el.tagName === "BUTTON")[0] ?? cardC;
        await React.act(async () => { dispatchClick(cardCBtn); });
        await flush();
        const checkBtnC = findElements(container, (el) => el.getAttribute("data-action") === "check-template-market-update")[0]!;
        adoptedMode = "deferred";
        await React.act(async () => { dispatchClick(checkBtnC); });
        assert.ok(deferredResolve, "deferred market.adopted.list request should be in flight");

        // Switch away to pure local template B before deferred resolves.
        await React.act(async () => { dispatchClick(cardBBtn); });
        await flush();
        await React.act(async () => {
          deferredResolve!({
            copies: [
              { type: "group_template", localId: "tpl-mkt-c", base: { id: "group-templates/demo-c", version: "2.0.0" } },
            ],
          });
        });
        await flush();
        assert.equal(
          findElements(container, (el) =>
            el.getAttribute("data-action") === "check-template-market-update" ||
            el.getAttribute("data-action") === "open-template-market-update",
          ).length,
          0,
          "resolving C's in-flight check after switching to local B must not show button on B",
        );
        assert.doesNotMatch(
          doc.body.textContent,
          /已是最新版本 v2\.0\.0/,
          "C's late response must not bleed toast onto template B",
        );
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Item 5.2 (UX-APPROVAL-ASYNC-UNLOCK): GroupBoundaryBanner locks only the clicked approval card so sibling cards can be clicked immediately without waiting", async () => {
    const [{ UiBridgeProvider }, { GroupBoundaryBanner }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./GroupBoundaryBanner.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const bridge = createFakeBridge(async () => ({}));
      const calls: Array<{ id: string; decision: "approve" | "reject" }> = [];
      const resolvers = new Map<string, () => void>();
      const onDecide = (id: string, decision: "approve" | "reject") => {
        calls.push({ id, decision });
        return new Promise<void>((resolve) => {
          resolvers.set(id, resolve);
        });
      };
      const items = [
        {
          id: "ap-1",
          workspaceId: "ws-1",
          requestedBy: { memberId: "backend", memberName: "后端" },
          reason: "需要目录 A",
          grants: { extraWritePaths: ["/repo/a"] },
          status: "pending" as const,
          createdAt: "2026-12-25T10:00:00.000Z",
        },
        {
          id: "ap-2",
          workspaceId: "ws-1",
          requestedBy: { memberId: "qa", memberName: "测试" },
          reason: "需要目录 B",
          grants: { extraWritePaths: ["/repo/b"] },
          status: "pending" as const,
          createdAt: "2026-12-25T10:00:05.000Z",
        },
      ];
      const memberNames = new Map([["backend", "后端大龙女"], ["qa", "测试猫猫"]]);
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(GroupBoundaryBanner, { items, memberNames, onDecide }),
            }),
          );
        });

        const card1 = findElements(container, (el) => el.getAttribute("data-boundary-approval-id") === "ap-1")[0]!;
        const card2 = findElements(container, (el) => el.getAttribute("data-boundary-approval-id") === "ap-2")[0]!;
        const approve1 = findElements(card1, (el) => el.getAttribute("data-action") === "boundary-approve")[0]!;
        const reject1 = findElements(card1, (el) => el.getAttribute("data-action") === "boundary-reject")[0]!;
        const approve2 = findElements(card2, (el) => el.getAttribute("data-action") === "boundary-approve")[0]!;
        const reject2 = findElements(card2, (el) => el.getAttribute("data-action") === "boundary-reject")[0]!;

        // Click approve on card 1 while leaving its promise pending.
        await React.act(async () => { dispatchClick(approve1); });
        assert.deepEqual(calls, [{ id: "ap-1", decision: "approve" }]);
        assert.equal(reject1.hasAttribute("disabled"), true, "card 1 sibling button must be disabled while card 1 is busy");
        assert.equal(approve2.hasAttribute("disabled"), false, "card 2 approve button must stay enabled while card 1 is busy");
        assert.equal(reject2.hasAttribute("disabled"), false, "card 2 reject button must stay enabled while card 1 is busy");

        // Rapid double-click on card 1 is ignored while in-flight.
        await React.act(async () => { dispatchClick(approve1); });
        assert.equal(calls.length, 1);

        // Immediately click reject on card 2 while card 1 is still pending!
        await React.act(async () => { dispatchClick(reject2); });
        assert.deepEqual(calls, [
          { id: "ap-1", decision: "approve" },
          { id: "ap-2", decision: "reject" },
        ]);
        assert.equal(approve2.hasAttribute("disabled"), true, "card 2 sibling button locks only after card 2 is clicked");

        // Resolve card 2 first -> card 2 unlocks while card 1 remains locked.
        await React.act(async () => { resolvers.get("ap-2")!(); });
        assert.equal(approve2.hasAttribute("disabled"), false);
        assert.equal(reject1.hasAttribute("disabled"), true);

        // Resolve card 1 -> card 1 unlocks cleanly.
        await React.act(async () => { resolvers.get("ap-1")!(); });
        assert.equal(reject1.hasAttribute("disabled"), false);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Item 2.4 (UX-SHORTCUT-PREF): SessionListPane handles quickSwitchIndex in visible order, Option+Digit1 preventDefault, 150ms hold badges cleared on blur, modal/off suppression", async () => {
    const [{ UiBridgeProvider }, { SessionListPane }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./GroupListPane.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const prefs: UiPreferences = { ...DEFAULT_PREFS, quickSwitchShortcut: "alt" };
      const prefListeners = new Set<(next: UiPreferences) => void>();
      const macBridge: UiBridge = Object.assign(createFakeBridge(async () => ({})), {
        platform: "darwin",
        getPreferences: async () => ({ ...prefs }),
        setPreferences: async (patch: Partial<UiPreferences>) => {
          Object.assign(prefs, patch);
          for (const fn of prefListeners) fn({ ...prefs });
          return { ...prefs };
        },
        onPreferencesChange: (fn: (next: UiPreferences) => void) => {
          prefListeners.add(fn);
          return () => { prefListeners.delete(fn); };
        },
      });
      const selected: string[] = [];
      const handledSeqs: number[] = [];
      const callbacks = {
        onSelectGroup(wsId: string) { selected.push(`group:${wsId}`); },
        onSelectSecretary(secId: string) { selected.push(`sec:${secId}`); },
        onSelectRelay() {},
        onManageSecretaries() {},
        onCreateSecretary() {},
        onCreateGroup() {},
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
      };
      const secretaries: SecretarySummary[] = [
        {
          id: "sec-1",
          name: "秘书一号",
          isChief: true,
          enabled: true,
          configured: true,
          pendingSetup: false,
          userTags: [],
          hasSoul: false,
          hasMemory: false,
          channelCount: 0,
          pendingApprovals: 0,
          autoStart: false,
          approvalMode: "manual",
          autonomousGroupControl: false,
          permissions: {
            selfAndPreferences: true,
            groupOperations: true,
            knowledgeAndArchive: true,
            workspaceAndRepos: false,
            aiInfraAndTooling: false,
            channelsAndPlugins: false,
          },
          busy: false,
          state: "idle",
          groupCount: 1,
        },
      ];
      const groups: GroupSummary[] = [
        {
          workspaceId: "ws-pinned",
          name: "Pinned Group",
          rootPath: "/ws/pinned",
          members: 2,
          runningCount: 0,
          lifecycle: "active",
        },
        {
          workspaceId: "ws-normal",
          name: "Normal Group",
          rootPath: "/ws/normal",
          members: 2,
          runningCount: 0,
          lifecycle: "active",
        },
      ];
      const listPrefs = { pinned: ["group:ws-pinned"], archived: [], sectionOrder: ["group" as const, "secretary" as const, "relay" as const, "cli" as const, "external" as const] };
      const busyKeys = new Set<string>();
      const empty: never[] = [];

      function Host({ req }: { req?: { index: number; seq: number } | null }) {
        return React.createElement(UiBridgeProvider, {
          bridge: macBridge,
          children: React.createElement(SessionListPane, {
            groups,
            secretaries,
            relayThreads: empty,
            identities: empty,
            idleAlerts: empty,
            listPrefs,
            selectedId: null,
            search: "",
            visible: true,
            listVisible: true,
            quickSwitchRequest: req ?? null,
            onQuickSwitchHandled: (seq) => handledSeqs.push(seq),
            busyKeys,
            ...callbacks,
          }),
        });
      }

      const root = createRoot(container as unknown as Element);
      const win = globalThis.window as unknown as { dispatchEvent: (ev: Record<string, unknown>) => void };
      try {
        await React.act(async () => {
          root.render(React.createElement(Host, { req: null }));
          await new Promise((r) => setTimeout(r, 15));
        });

        // Visible order: #1 pinned ws-pinned, #2 group ws-normal (sectionOrder puts group before secretary), #3 sec-1.
        await React.act(async () => { root.render(React.createElement(Host, { req: { index: 1, seq: 1 } })); });
        await React.act(async () => { root.render(React.createElement(Host, { req: { index: 2, seq: 2 } })); });
        await React.act(async () => { root.render(React.createElement(Host, { req: { index: 3, seq: 3 } })); });
        await React.act(async () => { root.render(React.createElement(Host, { req: { index: 9, seq: 4 } })); });
        assert.deepEqual(selected, ["group:ws-pinned", "group:ws-normal", "sec:sec-1"]);
        assert.deepEqual(handledSeqs, [1, 2, 3, 4]);

        // In-page Option+Digit1 (macOS produces key="¡") calls preventDefault and switches to #1.
        selected.length = 0;
        let prevented = false;
        await React.act(async () => {
          win.dispatchEvent({
            type: "keydown",
            code: "Digit1",
            key: "¡",
            altKey: true,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            preventDefault() { prevented = true; },
          });
        });
        assert.equal(prevented, true);
        assert.deepEqual(selected, ["group:ws-pinned"]);

        // Holding Option for >150ms shows ⌥1, ⌥2, ⌥3 badges; window blur immediately clears them.
        await React.act(async () => {
          win.dispatchEvent({
            type: "keydown",
            key: "Alt",
            code: "AltLeft",
            altKey: true,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            preventDefault() {},
          });
          await new Promise((r) => setTimeout(r, 190));
        });
        const badges = findElements(container, (el) => el.classList.contains("wsl-quick-switch-badge"));
        assert.deepEqual(badges.map((el) => el.textContent), ["⌥1", "⌥2", "⌥3"]);

        await React.act(async () => {
          win.dispatchEvent({ type: "blur" });
        });
        assert.equal(
          findElements(container, (el) => el.classList.contains("wsl-quick-switch-badge")).length,
          0,
          "window blur must clear all quick-switch badges immediately",
        );

        // Modal open blocks in-page quick-switch.
        const mutableDoc = doc as unknown as { querySelector: (selector?: string) => FakeElement | null };
        const origQuerySelector = mutableDoc.querySelector.bind(doc);
        mutableDoc.querySelector = (selector = "") => {
          if (selector.includes("aria-modal") || selector.includes("dialog")) {
            return findElements(doc.body, (el) => el.getAttribute("aria-modal") === "true" || el.getAttribute("role") === "dialog")[0] ?? null;
          }
          return origQuerySelector(selector);
        };
        const modal = doc.createElement("div");
        modal.setAttribute("aria-modal", "true");
        doc.body.appendChild(modal);
        selected.length = 0;
        let modalPrevented = false;
        await React.act(async () => {
          win.dispatchEvent({
            type: "keydown",
            code: "Digit2",
            key: "™",
            altKey: true,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            preventDefault() { modalPrevented = true; },
          });
        });
        assert.equal(modalPrevented, false);
        assert.deepEqual(selected, []);
        doc.body.removeChild(modal);

        // Switching preference to "off" disables both keydown interception and hold badges.
        await React.act(async () => {
          await macBridge.setPreferences({ quickSwitchShortcut: "off" });
          await new Promise((r) => setTimeout(r, 10));
        });
        let offPrevented = false;
        await React.act(async () => {
          win.dispatchEvent({
            type: "keydown",
            code: "Digit1",
            key: "¡",
            altKey: true,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            preventDefault() { offPrevented = true; },
          });
          win.dispatchEvent({
            type: "keydown",
            key: "Alt",
            code: "AltLeft",
            altKey: true,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            preventDefault() {},
          });
          await new Promise((r) => setTimeout(r, 190));
        });
        assert.equal(offPrevented, false);
        assert.deepEqual(selected, []);
        assert.equal(findElements(container, (el) => el.classList.contains("wsl-quick-switch-badge")).length, 0);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Item 6 -> Item 4 linkage: TemplatesPage reacts to MARKET_CATALOG_REFRESHED_EVENT and surfaces Update button live", async () => {
    const [{ MARKET_CATALOG_REFRESHED_EVENT }, { PaperToastProvider, UiBridgeProvider }, { TemplatesPage }] = await Promise.all([
      import("@hikoo-core/ai-law-contracts"),
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./TemplatesPage.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      let hasUpdate = false;
      const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
      const bridge: UiBridge = Object.assign(
        createFakeBridge(async (method) => {
          if (method === "templates.list") {
            return {
              templates: [
                {
                  specVersion: "1",
                  id: "tpl-live",
                  name: "实时感知模板",
                  leadMemberId: "lead",
                  rules: "",
                  source: "market",
                  market: { packageId: "group-templates/live", baseVersion: "1.0.0" },
                  members: [{ id: "lead", name: "负责人", role: "统筹", harness: "codex-cli" }],
                  updatedAt: "2026-12-25T10:00:00.000Z",
                },
              ],
              issues: [],
            };
          }
          if (method === "market.adopted.list") {
            return {
              copies: [
                {
                  type: "group_template",
                  localId: "tpl-live",
                  base: { id: "group-templates/live", version: "1.0.0" },
                  ...(hasUpdate ? { update: { id: "group-templates/live", version: "1.3.0" } } : {}),
                },
              ],
            };
          }
          return {};
        }),
        {
          onEvent: (topic: string, fn: (payload: unknown) => void) => {
            const set = eventHandlers.get(topic) ?? new Set();
            set.add(fn);
            eventHandlers.set(topic, set);
            return () => { set.delete(fn); };
          },
        },
      );
      const catalog: CatalogResponse = {
        groups: [],
        workspaces: [],
        identities: [{ ref: { harness: "codex-cli" }, name: "Codex", default: true, targetId: "codex-cli", harnessId: "codex-cli", issues: [] }],
        issues: [],
        idleAlerts: [],
        secretaries: [],
        relayThreads: [],
      };
      const root = createRoot(container as unknown as Element);
      const flush = async () => { await React.act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(TemplatesPage, {
                  catalog,
                  loaded: true,
                  sectionEpoch: 0,
                  active: true,
                  onNavigateSection() {},
                  onRefreshCatalog: async () => {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });
        await flush();
        assert.equal(findElements(container, (el) => el.getAttribute("data-action") === "check-template-market-update").length, 1);

        // Background 4h poll emits MARKET_CATALOG_REFRESHED_EVENT -> button flips immediately to "更新至 v1.3.0"!
        hasUpdate = true;
        await React.act(async () => {
          for (const fn of eventHandlers.get(MARKET_CATALOG_REFRESHED_EVENT) ?? []) fn({ tip: "new-tip" });
        });
        await flush();
        const updateBtn = findElements(container, (el) => el.getAttribute("data-action") === "open-template-market-update")[0];
        assert.ok(updateBtn, "MARKET_CATALOG_REFRESHED_EVENT must refresh adopted copies and surface Update button");
        assert.match(updateBtn.textContent, /更新至 v1\.3\.0/);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Item 7.4 (UX-SECRETARY-NOTIFY): App emits 0 notices on history reload, plays chime independently of sound=false, invokes shell.nativeNotify, and respects anti-disturb toggles", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ sound }, { PaperToastProvider, UiBridgeProvider }, { App }, { SECRETARY_REPLY_COMPLETED_EVENT }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui"),
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./App.js"),
      import("./secretary-notify.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const fakeWin = globalThis.window as unknown as Record<string, unknown>;
      fakeWin.history = { replaceState() {}, pushState() {} };
      const prefs: UiPreferences = {
        ...DEFAULT_PREFS,
        sound: false,
        secretaryCompleteSound: undefined,
        secretaryCompleteNotification: undefined,
        secretaryNotifyOnlyWhenUnfocused: undefined,
        secretaryNotifySkipAutoPatrol: undefined,
      };
      const prefListeners = new Set<(next: UiPreferences) => void>();
      const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
      const nativeNotifies: Array<Record<string, unknown>> = [];
      let focusState = { focused: false, visible: true, viewVisible: true };

      const bridge: UiBridge = {
        platform: "darwin",
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "groups.list") {
            return {
              groups: [],
              workspaces: [],
              identities: [],
              issues: [],
              idleAlerts: [],
              secretaries: [
                {
                  id: "sec-neko",
                  name: "秘书猫猫",
                  isChief: true,
                  enabled: true,
                  configured: true,
                  pendingSetup: false,
                  userTags: [],
                  hasSoul: false,
                  hasMemory: false,
                  channelCount: 0,
                  pendingApprovals: 0,
                  autoStart: false,
                  approvalMode: "manual",
                  autonomousGroupControl: false,
                  permissions: {
                    selfAndPreferences: true,
                    groupOperations: true,
                    knowledgeAndArchive: true,
                    workspaceAndRepos: false,
                    aiInfraAndTooling: false,
                    channelsAndPlugins: false,
                  },
                  busy: false,
                  state: "idle",
                  groupCount: 0,
                  lastCompletedSeq: 9,
                },
              ],
              relayThreads: [],
              cliGroups: [],
            } as T;
          }
          if (method === "shell.windowFocusState") return focusState as T;
          if (method === "shell.nativeNotify") {
            nativeNotifies.push(params ?? {});
            return { shown: true } as T;
          }
          if (method === "terminal.list") return { sessions: [] } as T;
          if (method === "quota.list") return { items: [] } as T;
          if (method === "usage.quotaAccounts") return { accounts: [] } as T;
          if (method === "secretary.get") return { config: { id: "sec-neko", name: "秘书猫猫" }, messages: [], session: { state: "idle", capabilities: {} }, approvals: [] } as T;
          return {} as T;
        },
        onEvent: (topic: string, fn: (payload: unknown) => void) => {
          const set = eventHandlers.get(topic) ?? new Set();
          set.add(fn);
          eventHandlers.set(topic, set);
          return () => { set.delete(fn); };
        },
        getPreferences: async () => ({ ...prefs }),
        setPreferences: async (patch) => {
          Object.assign(prefs, patch);
          for (const fn of prefListeners) fn({ ...prefs });
          return { ...prefs };
        },
        onPreferencesChange: (fn) => {
          prefListeners.add(fn);
          return () => { prefListeners.delete(fn); };
        },
      };

      const soundPlays: Array<{ cue: string; enabled?: boolean }> = [];
      const origPlay = sound.play;
      sound.play = ((cue: string, opts?: { enabled?: boolean }) => {
        soundPlays.push({ cue, enabled: opts?.enabled });
      }) as typeof sound.play;

      const emit = (topic: string, payload: unknown) => {
        for (const fn of eventHandlers.get(topic) ?? []) fn(payload);
      };
      const flush = async () => { await React.act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(App),
              }),
            }),
          );
        });
        await flush();

        // History load (lastCompletedSeq=9) must trigger ZERO sound or native notifications!
        assert.equal(soundPlays.length, 0, "initial catalog/history load must not emit chime");
        assert.equal(nativeNotifies.length, 0, "initial catalog/history load must not emit nativeNotify");

        // 1. Live reply while unfocused & global sound=false -> fires chime (enabled:true) + nativeNotify with Markdown stripped.
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-neko",
            secretaryName: "秘书猫猫",
            messageId: "msg-10",
            seq: 10,
            text: "## **进展汇报**：已完成 [PR](https://example.com) 验证\n附明细",
            autoPatrolRoutine: false,
          });
        });
        await flush();
        assert.deepEqual(soundPlays, [{ cue: "chime", enabled: true }]);
        assert.deepEqual(nativeNotifies, [
          {
            title: "秘书猫猫",
            body: "进展汇报：已完成 PR 验证",
            navigate: { pageId: "written-chat", section: "chat", secretaryId: "sec-neko" },
          },
        ]);

        // Duplicate delivery of msg-10 is deduplicated.
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-neko",
            secretaryName: "秘书猫猫",
            messageId: "msg-10",
            seq: 10,
            text: "duplicate",
            autoPatrolRoutine: false,
          });
        });
        await flush();
        assert.equal(soundPlays.length, 1);
        assert.equal(nativeNotifies.length, 1);

        // 2. Routine auto-patrol is skipped by default; enabling it allows notification.
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-neko",
            messageId: "msg-11",
            seq: 11,
            text: "巡检正常",
            autoPatrolRoutine: true,
          });
        });
        await flush();
        assert.equal(soundPlays.length, 1);
        assert.equal(nativeNotifies.length, 1);

        // 3. Focused on the same secretary suppresses reminder when onlyWhenUnfocused is default-on.
        focusState = { focused: true, visible: true, viewVisible: true };
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-neko",
            messageId: "msg-12",
            seq: 12,
            text: "你正在看我",
            autoPatrolRoutine: false,
          });
        });
        await flush();
        assert.equal(soundPlays.length, 1, "focused on same secretary must suppress chime by default");
        assert.equal(nativeNotifies.length, 1, "focused on same secretary must suppress notification by default");

        // Disabling onlyWhenUnfocused allows reminder even while viewing that secretary.
        await React.act(async () => {
          await bridge.setPreferences({ secretaryNotifyOnlyWhenUnfocused: false });
        });
        await flush();
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-neko",
            messageId: "msg-13",
            seq: 13,
            text: "允许前台提醒",
            autoPatrolRoutine: false,
          });
        });
        await flush();
        assert.equal(soundPlays.length, 2);
        assert.equal(nativeNotifies.length, 2);
      } finally {
        sound.play = origPlay;
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Stage 5 rework CR-06: manual template update check ignores interleaved MARKET_CATALOG_REFRESHED_EVENT, preserves Toast, and avoids redundant RPC", async () => {
    const [{ MARKET_CATALOG_REFRESHED_EVENT }, { PaperToastProvider, UiBridgeProvider }, { TemplatesPage }] = await Promise.all([
      import("@hikoo-core/ai-law-contracts"),
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./TemplatesPage.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
      const refreshCalls: boolean[] = [];
      let resolveManual: ((v: unknown) => void) | null = null;
      const templatesPayload = {
        templates: [
          {
            id: "tpl-cr06",
            name: "市场模板 CR06",
            description: "desc",
            source: "market" as const,
            members: [{ id: "lead", name: "负责", role: "统筹", identity: "neko" }],
            leadMemberId: "lead",
            rules: "",
          },
        ],
      };
      const adoptedRes = {
        copies: [
          {
            type: "group_template",
            localId: "tpl-cr06",
            localName: "市场模板 CR06",
            base: { version: "1.0.0" },
            update: undefined,
          },
        ],
      };
      const bridge: UiBridge = {
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "templates.list") return templatesPayload as T;
          if (method === "market.adopted.list") {
            const refresh = Boolean(params?.refresh);
            refreshCalls.push(refresh);
            if (refresh) {
              // Simulate real MarketCatalog emitting MARKET_CATALOG_REFRESHED_EVENT BEFORE refresh:true resolves!
              for (const fn of eventHandlers.get(MARKET_CATALOG_REFRESHED_EVENT) ?? []) fn({ tip: "tip-2" });
              return await new Promise<T>((resolve) => { resolveManual = (v) => resolve(v as T); });
            }
            return adoptedRes as T;
          }
          return {} as T;
        },
        onEvent: (topic: string, fn: (payload: unknown) => void) => {
          const set = eventHandlers.get(topic) ?? new Set();
          set.add(fn);
          eventHandlers.set(topic, set);
          return () => { set.delete(fn); };
        },
        getPreferences: async () => DEFAULT_PREFS,
        setPreferences: async (patch) => ({ ...DEFAULT_PREFS, ...patch }),
        onPreferencesChange: () => () => {},
      };
      const root = createRoot(container as unknown as Element);
      const flush = async () => { await React.act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(TemplatesPage, {
                  catalog: { groups: [], workspaces: [], identities: [], issues: [], idleAlerts: [], secretaries: [], relayThreads: [] },
                  loaded: true,
                  sectionEpoch: 0,
                  active: true,
                  onNavigateSection() {},
                  onRefreshCatalog: async () => {},
                  onStatus() {},
                }),
              }),
            }),
          );
        });
        await flush();
        const checkBtn = findElements(container, (el) => el.getAttribute("data-action") === "check-template-market-update")[0];
        assert.ok(checkBtn);
        await React.act(async () => {
          dispatchClick(checkBtn);
          await new Promise((r) => setTimeout(r, 10));
        });
        assert.ok(resolveManual, "manual refresh:true call must be in flight");
        await React.act(async () => {
          resolveManual!(adoptedRes);
          await new Promise((r) => setTimeout(r, 25));
        });
        assert.deepEqual(refreshCalls, [false, true], "interleaved catalog event must NOT fire redundant refresh:false RPC");
        assert.match(doc.body.textContent, /已是最新版本 v1\.0\.0/, "manual check Toast must NOT be swallowed");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("Stage 5 rework CR-03/04/08/16: App gates notify until prefs ready + signals shell.secretaryNotifyReady, cancels stale quickSwitch on explicit secretaryId, and ignores foreign shell.focus", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ sound }, { PaperToastProvider, UiBridgeProvider }, { App }, { SECRETARY_REPLY_COMPLETED_EVENT }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui"),
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./App.js"),
      import("./secretary-notify.js"),
    ]);
    await withFakeDom(async ({ container, createRoot }) => {
      const fakeWin = globalThis.window as unknown as Record<string, unknown>;
      fakeWin.history = { replaceState() {}, pushState() {} };
      const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
      const prefListeners = new Set<(next: UiPreferences) => void>();
      const readyCalls: boolean[] = [];
      const nativeNotifies: Array<Record<string, unknown>> = [];
      const soundPlays: Array<{ cue: string; enabled?: boolean }> = [];
      let resolvePrefs!: (p: UiPreferences) => void;
      let resolveGroups!: (v: unknown) => void;
      const disabledPrefs: UiPreferences = {
        ...DEFAULT_PREFS,
        sound: false,
        secretaryCompleteSound: false,
        secretaryCompleteNotification: false,
      };
      const mkSec = (id: string, name: string) => ({
        id,
        name,
        isChief: id === "sec-a",
        enabled: true,
        configured: true,
        pendingSetup: false,
        userTags: [],
        hasSoul: false,
        hasMemory: false,
        channelCount: 0,
        pendingApprovals: 0,
        autoStart: false,
        approvalMode: "manual" as const,
        autonomousGroupControl: false,
        permissions: {
          selfAndPreferences: true,
          groupOperations: true,
          knowledgeAndArchive: true,
          workspaceAndRepos: false,
          aiInfraAndTooling: false,
          channelsAndPlugins: false,
        },
        busy: false,
        state: "idle" as const,
        groupCount: 0,
      });

      const bridge: UiBridge = {
        platform: "darwin",
        invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
          if (method === "shell.secretaryNotifyReady") {
            readyCalls.push(Boolean(params?.ready));
            return { ok: true } as T;
          }
          if (method === "groups.list") {
            return await new Promise<T>((resolve) => { resolveGroups = (v) => resolve(v as T); });
          }
          if (method === "shell.windowFocusState") return { focused: false, visible: true, viewVisible: true } as T;
          if (method === "shell.nativeNotify") {
            nativeNotifies.push(params ?? {});
            return { shown: true } as T;
          }
          if (method === "terminal.list") return { sessions: [] } as T;
          if (method === "quota.list") return { items: [] } as T;
          if (method === "usage.quotaAccounts") return { accounts: [] } as T;
          if (method === "secretary.get") {
            return { config: { id: String(params?.id ?? "sec-b"), name: String(params?.id ?? "sec-b") }, messages: [], session: { state: "idle", capabilities: {} }, approvals: [] } as T;
          }
          return {} as T;
        },
        onEvent: (topic: string, fn: (payload: unknown) => void) => {
          const set = eventHandlers.get(topic) ?? new Set();
          set.add(fn);
          eventHandlers.set(topic, set);
          return () => { set.delete(fn); };
        },
        getPreferences: () => new Promise<UiPreferences>((resolve) => { resolvePrefs = resolve; }),
        setPreferences: async (patch) => {
          const next = { ...disabledPrefs, ...patch };
          for (const fn of prefListeners) fn(next);
          return next;
        },
        onPreferencesChange: (fn) => {
          prefListeners.add(fn);
          return () => { prefListeners.delete(fn); };
        },
      };

      const origPlay = sound.play;
      sound.play = ((cue: string, opts?: { enabled?: boolean }) => {
        soundPlays.push({ cue, enabled: opts?.enabled });
      }) as typeof sound.play;
      const emit = (topic: string, payload: unknown) => {
        for (const fn of eventHandlers.get(topic) ?? []) fn(payload);
      };
      const flush = async () => { await React.act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };

      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(App, null),
              }),
            }),
          );
        });
        await flush();

        // CR-03/04: Before getPreferences resolves, ready is NOT signaled and disabled reply fires 0 sound / 0 notify!
        assert.deepEqual(readyCalls, []);
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-a",
            secretaryName: "秘书A",
            messageId: "m-early",
            seq: 1,
            text: "私有内容1",
            autoPatrolRoutine: false,
          });
        });
        await flush();
        assert.equal(soundPlays.length, 0, "unloaded prefs must NOT trigger chime");
        assert.equal(nativeNotifies.length, 0, "unloaded prefs must NOT leak private text to nativeNotify");

        // Resolve prefs -> shell.secretaryNotifyReady({ ready: true }) signaled; disabled prefs still suppress!
        await React.act(async () => { resolvePrefs(disabledPrefs); });
        await flush();
        assert.deepEqual(readyCalls, [true]);
        await React.act(async () => {
          emit(SECRETARY_REPLY_COMPLETED_EVENT, {
            secretaryId: "sec-a",
            secretaryName: "秘书A",
            messageId: "m-after",
            seq: 2,
            text: "私有内容2",
            autoPatrolRoutine: false,
          });
        });
        await flush();
        assert.equal(soundPlays.length, 0);
        assert.equal(nativeNotifies.length, 0);

        // CR-08: While groups.list is still pending, send quickSwitchIndex:1 THEN explicit secretaryId:"sec-b".
        await React.act(async () => {
          emit("shell.focus", { pageId: "written-chat", section: "chat", quickSwitchIndex: 1 });
          emit("shell.focus", { pageId: "written-chat", section: "chat", secretaryId: "sec-b" });
        });
        // CR-16: Foreign pageId="market" focus must be ignored without disturbing chat selection.
        await React.act(async () => {
          emit("shell.focus", { pageId: "market", tab: "installed", itemId: "adopted:group_template/tpl-1" });
        });
        await React.act(async () => {
          resolveGroups({
            groups: [],
            workspaces: [],
            identities: [],
            issues: [],
            idleAlerts: [],
            secretaries: [mkSec("sec-a", "秘书A"), mkSec("sec-b", "秘书B")],
            relayThreads: [],
            cliGroups: [],
          });
        });
        await flush();
        const selectedSecRows = findElements(
          container,
          (el) => el.getAttribute("data-kind") === "secretary" && el.getAttribute("data-selected") === "true",
        );
        assert.equal(selectedSecRows.length, 1);
        assert.ok(selectedSecRows[0]!.textContent.includes("秘书B"), "explicit secretaryId must win over stale quickSwitchIndex:1");
      } finally {
        sound.play = origPlay;
        await React.act(async () => { root.unmount(); });
      }
      assert.equal(readyCalls[readyCalls.length - 1], false, "unmount must signal shell.secretaryNotifyReady(false)");
    });
  });
});
