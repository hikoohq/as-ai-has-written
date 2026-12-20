import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isModifiedCommandKey } from "./slash-commands.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const req = createRequire(join(REPO_ROOT, "package.json"));

interface BundledUiHarness {
  act: (cb: () => void | Promise<void>) => Promise<void>;
  createElement: (...args: unknown[]) => unknown;
  useState: <T>(initial: T) => [T, (next: T) => void];
  createRoot: (container: Element) => { render: (el: unknown) => void; unmount: () => void };
  GroupEditorForm: unknown;
  TemplateEditorPane: unknown;
  SecretaryComposer: unknown;
}

class MiniMessageChannel {
  port1: { onmessage: ((ev: { data: unknown }) => void) | null } = { onmessage: null };
  port2 = {
    postMessage: (data: unknown) => {
      const id = setTimeout(() => this.port1.onmessage?.({ data }), 0);
      id.unref();
    },
  };
}

async function loadUnifiedReactHarness(): Promise<{ mod: BundledUiHarness; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "written-waveb-rework-"));
  const entry = join(dir, "entry.ts");
  const outfile = join(dir, "harness.mjs");
  const reactDir = dirname(req.resolve("react/package.json"));
  const reactDomDir = dirname(req.resolve("react-dom/package.json"));
  const esbuildBin = join(REPO_ROOT, "node_modules/.bin/esbuild");
  writeFileSync(
    entry,
    [
      'export { act, createElement, useState } from "react";',
      'export { createRoot } from "react-dom/client";',
      `export { GroupEditorForm } from ${JSON.stringify(join(REPO_ROOT, "ui/src/GroupEditorForm.tsx"))};`,
      `export { TemplateEditorPane } from ${JSON.stringify(join(REPO_ROOT, "ui/src/TemplateEditorPane.tsx"))};`,
      `export { SecretaryComposer } from ${JSON.stringify(join(REPO_ROOT, "ui/src/SecretaryComposer.tsx"))};`,
    ].join("\n"),
    "utf8",
  );
  execFileSync(
    esbuildBin,
    [
      entry,
      "--bundle",
      "--format=esm",
      "--platform=browser",
      "--jsx=automatic",
      `--outfile=${outfile}`,
      `--alias:react=${reactDir}`,
      `--alias:react-dom=${reactDomDir}`,
      '--define:process.env.NODE_ENV="development"',
      "--log-level=error",
    ],
    { cwd: REPO_ROOT, stdio: "pipe" },
  );
  const g = globalThis as Record<string, unknown>;
  const prevMC = g.MessageChannel;
  g.MessageChannel = MiniMessageChannel;
  let mod: BundledUiHarness;
  try {
    mod = (await import(pathToFileURL(outfile).href)) as BundledUiHarness;
  } finally {
    if (prevMC !== undefined) g.MessageChannel = prevMC;
  }
  return {
    mod,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function withMiniDom<T>(run: (env: { container: Element; doc: Document }) => Promise<T>): Promise<T> {
  class MiniNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: MiniDoc | null;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    constructor(nodeType: number, nodeName: string, ownerDocument: MiniDoc | null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
    }
    get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
    get lastChild(): MiniNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
    }
    appendChild<C extends MiniNode>(child: C): C {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<C extends MiniNode>(child: C, ref: MiniNode | null): C {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    removeChild<C extends MiniNode>(child: C): C {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    contains(other: MiniNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class MiniText extends MiniNode {
    nodeValue: string;
    constructor(text: string, doc: MiniDoc) {
      super(3, "#text", doc);
      this.nodeValue = text;
    }
  }

  class MiniEl extends MiniNode {
    tagName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    attrs = new Map<string, string>();
    dataset: Record<string, string> = {};
    style: Record<string, unknown> = {
      setProperty(k: string, v: string) { this[k] = String(v); },
      removeProperty(k: string) { delete this[k]; },
    };
    value = "";
    defaultValue = "";
    checked = false;
    selectionStart = 0;
    selectionEnd = 0;
    hidden = false;
    disabled = false;
    tabIndex = -1;
    offsetLeft = 0;
    offsetTop = 0;
    offsetWidth = 80;
    offsetHeight = 32;
    clientWidth = 400;
    clientHeight = 200;
    scrollWidth = 400;
    scrollHeight = 200;
    listeners = new Map<string, Set<(ev: unknown) => void>>();
    constructor(tag: string, doc: MiniDoc) {
      super(1, tag.toUpperCase(), doc);
      this.tagName = tag.toUpperCase();
    }
    get children(): MiniEl[] {
      return this.childNodes.filter((n): n is MiniEl => n instanceof MiniEl);
    }
    get parentElement(): MiniEl | null {
      return this.parentNode instanceof MiniEl ? this.parentNode : null;
    }
    scrollIntoView() {}
    closest() { return null; }
    matches() { return false; }
    get id() { return this.attrs.get("id") ?? ""; }
    set id(v: string) { this.attrs.set("id", String(v)); }
    get className() { return this.attrs.get("class") ?? ""; }
    set className(v: string) { this.attrs.set("class", String(v)); }
    get textContent(): string {
      return this.childNodes.map((n) => (n instanceof MiniText ? n.nodeValue : (n as MiniEl).textContent ?? "")).join("");
    }
    set textContent(v: string) {
      this.childNodes = v ? [new MiniText(String(v), this.ownerDocument!)] : [];
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
      if (k === "value") this.value = String(v);
      if (k === "hidden") this.hidden = true;
    }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    removeAttribute(k: string) {
      this.attrs.delete(k);
      if (k === "hidden") this.hidden = false;
    }
    hasAttribute(k: string) { return this.attrs.has(k); }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = this.listeners.get(type);
      if (!set) { set = new Set(); this.listeners.set(type, set); }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: { type: string }) {
      for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
      return true;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200, x: 0, y: 0, toJSON() {} };
    }
    querySelector(selector: string): MiniEl | null {
      const idMatch = /^#(.+)$/.exec(selector);
      const attrMatch = /^\[([a-z0-9-]+)="([^"]*)"\]$/i.exec(selector);
      const tagMatch = /^[a-z]+$/i.exec(selector);
      const stack: MiniNode[] = [...this.childNodes];
      while (stack.length) {
        const node = stack.shift()!;
        if (node instanceof MiniEl) {
          if (idMatch && node.id === idMatch[1]) return node;
          if (attrMatch && node.getAttribute(attrMatch[1]) === attrMatch[2]) return node;
          if (tagMatch && node.tagName === selector.toUpperCase()) return node;
        }
        stack.unshift(...node.childNodes);
      }
      return null;
    }
    querySelectorAll(selector: string): MiniEl[] {
      const hit = this.querySelector(selector);
      return hit ? [hit] : [];
    }
  }

  class MiniDoc extends MiniNode {
    defaultView: unknown = null;
    body: MiniEl;
    documentElement: MiniEl;
    activeElement: MiniEl | null = null;
    hidden = false;
    constructor() {
      super(9, "#document", null);
      this.documentElement = new MiniEl("html", this);
      this.body = new MiniEl("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string) { return new MiniEl(tag, this); }
    createElementNS(_ns: string, tag: string) { return new MiniEl(tag, this); }
    createTextNode(text: string) { return new MiniText(text, this); }
    getElementById(id: string) { return this.body.querySelector(`#${id}`); }
    querySelector(sel: string) { return this.body.querySelector(sel); }
    addEventListener() {}
    removeEventListener() {}
  }

  class MiniIFrame extends MiniEl {}
  const store = new Map<string, string>();
  const doc = new MiniDoc();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const activeRafs = new Set<ReturnType<typeof setTimeout>>();
  const win = {
    document: doc,
    Node: MiniNode,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLTextAreaElement: MiniEl,
    HTMLInputElement: MiniEl,
    HTMLIFrameElement: MiniIFrame,
    innerWidth: 1280,
    innerHeight: 800,
    location: { hash: "#embedded?section=groups", pathname: "/", search: "" },
    history: { replaceState: () => {} },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: (t: number) => void) => {
      const id = setTimeout(() => {
        activeRafs.delete(id);
        cb(Date.now());
      }, 0);
      id.unref();
      activeRafs.add(id);
      return id as unknown as number;
    },
    cancelAnimationFrame: (id: number) => {
      const handle = id as unknown as ReturnType<typeof setTimeout>;
      activeRafs.delete(handle);
      clearTimeout(handle);
    },
    setTimeout,
    clearTimeout,
    addEventListener: () => {},
    removeEventListener: () => {},
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  doc.defaultView = win;

  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement",
    "HTMLTextAreaElement", "HTMLInputElement", "HTMLIFrameElement",
    "localStorage", "requestAnimationFrame", "cancelAnimationFrame",
    "ResizeObserver", "MessageChannel", "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const k of keys) if (k in g) saved.set(k, g[k]);

  g.window = win;
  g.document = doc;
  g.Node = MiniNode;
  g.Element = MiniEl;
  g.HTMLElement = MiniEl;
  g.HTMLTextAreaElement = MiniEl;
  g.HTMLInputElement = MiniEl;
  g.HTMLIFrameElement = MiniIFrame;
  g.localStorage = win.localStorage;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;
  g.ResizeObserver = win.ResizeObserver;
  g.MessageChannel = MiniMessageChannel;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return run({ container: container as unknown as Element, doc: doc as unknown as Document }).finally(() => {
    for (const id of activeRafs) clearTimeout(id);
    activeRafs.clear();
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  });
}

describe("Wave B Track 1 rework regressions", () => {
  it("mounts GroupEditorForm (create & edit), TemplateEditorPane (create), and SecretaryComposer inline @ without React #321", async () => {
    const { mod, cleanup } = await loadUnifiedReactHarness();
    const { act, createElement, useState, createRoot, GroupEditorForm, TemplateEditorPane, SecretaryComposer } = mod;

    try {
      // 1. TemplateEditorPane create mode mounts and exposes tpl-members-panel and tpl-edit-tags anchors
      await withMiniDom(async ({ container }) => {
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(TemplateEditorPane, {
                template: null,
                isNew: true,
                active: true,
                identities: [],
                onSave: async () => undefined,
              }),
            );
          });
          assert.ok(container.querySelector('[data-field-id="tpl-members-panel"]'), "create mode has tpl-members-panel");
          assert.ok(container.querySelector('[data-field-id="tpl-edit-tags"]'), "create mode has tpl-edit-tags");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 2. GroupEditorForm mounts through commit + passive useEffects in both create and edit modes
      const sampleGroup = {
        specVersion: "1" as const,
        name: "演练项目组",
        leadMemberId: "lead",
        rules: "保持简洁",
        members: [
          { id: "lead", name: "组长", role: "统筹", identity: "demo-agent" },
          { id: "dev", name: "研发", role: "实现", identity: "demo-agent" },
        ],
      };
      const sampleSummary = {
        workspaceId: "ws-demo",
        name: "演练项目组",
        rootPath: "/tmp/demo",
        members: 2,
      };

      await withMiniDom(async ({ container }) => {
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(GroupEditorForm, {
                active: true,
                mode: "create",
                editing: null,
                editingGroup: null,
                groups: [sampleSummary],
                workspaces: [],
                identities: [],
                onSubmitCreate: async () => "ws-new",
                onSubmitUpdate: async () => undefined,
              }),
            );
          });
          assert.ok(container.querySelector("#grp-name"), "create mode mounts #grp-name without throwing in useEffect");

          await act(async () => {
            root.render(
              createElement(GroupEditorForm, {
                active: true,
                mode: "edit",
                editing: sampleSummary,
                editingGroup: sampleGroup,
                groups: [sampleSummary],
                workspaces: [],
                identities: [],
                onSubmitCreate: async () => "ws-new",
                onSubmitUpdate: async () => undefined,
              }),
            );
          });
          assert.ok(container.querySelector("#grp-name"), "edit mode mounts #grp-name without throwing in useEffect");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 3. SecretaryComposer inline @ filters/replaces "@乙" with "「乙」 " and releases Enter when "@" is deleted
      const overview = [
        { workspaceId: "ws-a", groupName: "甲", status: "in_progress", steps: [], members: [] },
        { workspaceId: "ws-b", groupName: "乙", status: "in_progress", steps: [], members: [] },
      ];
      let latestDraft = "";
      let sentCount = 0;

      function ComposerHarness() {
        const [draft, setDraft] = useState("");
        latestDraft = draft;
        return createElement(SecretaryComposer, {
          secretaryId: "sec-1",
          canSend: true,
          sending: false,
          draft,
          managedOverview: overview,
          onRefreshOverview: () => {},
          onOpenWorkspace: () => {},
          onDraftChange: (v: string) => {
            latestDraft = v;
            setDraft(v);
          },
          onSend: async () => {
            sentCount += 1;
            return true;
          },
          onStatus: () => {},
        });
      }

      await withMiniDom(async ({ container }) => {
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(createElement(ComposerHarness));
          });
          const ta = container.querySelector("#secretary-composer") as unknown as {
            value: string;
            selectionStart: number;
            selectionEnd: number;
            [k: string]: unknown;
          };
          assert.ok(ta, "textarea #secretary-composer mounted");
          const propsKey = Object.keys(ta).find((k) => k.startsWith("__reactProps$"));
          assert.ok(propsKey, "React props attached to textarea");
          const getProps = () => ta[propsKey!] as {
            onChange: (e: unknown) => void;
            onKeyDown: (e: unknown) => void;
          };

          await act(async () => {
            ta.value = "@乙";
            ta.selectionStart = 2;
            ta.selectionEnd = 2;
            getProps().onChange({ target: ta, currentTarget: ta, nativeEvent: { isComposing: false } });
          });
          await act(async () => {
            getProps().onKeyDown({
              key: "Enter",
              keyCode: 13,
              ctrlKey: false,
              metaKey: false,
              altKey: false,
              shiftKey: false,
              nativeEvent: { isComposing: false },
              currentTarget: ta,
              preventDefault: () => {},
            });
          });
          assert.equal(latestDraft, "「乙」 ");
          assert.equal(sentCount, 0);

          await act(async () => {
            ta.value = "@";
            ta.selectionStart = 1;
            ta.selectionEnd = 1;
            getProps().onChange({ target: ta, currentTarget: ta, nativeEvent: { isComposing: false } });
          });
          await act(async () => {
            ta.value = "正文";
            ta.selectionStart = 2;
            ta.selectionEnd = 2;
            getProps().onChange({ target: ta, currentTarget: ta, nativeEvent: { isComposing: false } });
          });
          await act(async () => {
            getProps().onKeyDown({
              key: "Enter",
              keyCode: 13,
              ctrlKey: false,
              metaKey: false,
              altKey: false,
              shiftKey: false,
              nativeEvent: { isComposing: false },
              currentTarget: ta,
              preventDefault: () => {},
            });
          });
          assert.equal(latestDraft, "正文");
          assert.equal(sentCount, 1);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      cleanup();
    }
  });

  it("identifies modified Enter/Tab command keys cleanly", () => {
    assert.equal(isModifiedCommandKey({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }), false);
    assert.equal(isModifiedCommandKey({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: true }), true);
    assert.equal(isModifiedCommandKey({ key: "Enter", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }), true);
    assert.equal(isModifiedCommandKey({ key: "Tab", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }), true);
    assert.equal(isModifiedCommandKey({ key: "Tab", ctrlKey: false, metaKey: false, altKey: false, shiftKey: true }), false);
  });
});
