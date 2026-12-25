import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire, register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import type { BoundaryApprovalRecord, CliGroup } from "./types.js";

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

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = HERE.includes(".test-dist") ? resolve(HERE, "../../../ui/src") : HERE;

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  _text = "";
  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] ?? null : null;
  }
  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur === this.ownerDocument || cur === this.ownerDocument?.documentElement;
  }
  get nodeValue() { return this._text; }
  set nodeValue(v: string) { this._text = String(v ?? ""); }
  get textContent(): string {
    return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3) {
      this._text = String(v ?? "");
    } else {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
    }
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style = { setProperty() {}, removeProperty() {} };
  disabled = false;
  value = "";
  type = "";
  placeholder = "";
  checked = false;
  inert = false;
  _focusedLog: Array<{ id: string; tag: string }>;
  constructor(tag: string, ownerDocument: FakeDocument, focusedLog: Array<{ id: string; tag: string }>) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
    this._focusedLog = focusedLog;
  }
  get id() { return this.attrs.get("id") ?? ""; }
  set id(v: string) { this.attrs.set("id", String(v)); }
  get name() { return this.attrs.get("name") ?? ""; }
  set name(v: string) { this.attrs.set("name", String(v)); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", String(v)); }
  get children() { return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement); }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (cls: string) => tokens().includes(cls),
      add: (...clss: string[]) => { this.className = [...new Set([...tokens(), ...clss])].join(" "); },
      remove: (...clss: string[]) => { this.className = tokens().filter((c) => !clss.includes(c)).join(" "); },
      toggle: (cls: string, force?: boolean) => {
        const has = tokens().includes(cls);
        const want = force ?? !has;
        if (want && !has) this.classList.add(cls);
        else if (!want && has) this.classList.remove(cls);
        return want;
      },
    };
  }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  focus() {
    this._focusedLog.push({ id: this.id, tag: this.tagName });
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {}
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 32, width: 100, height: 32 }; }
  closest(sel: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur instanceof FakeElement) {
      if (sel.startsWith(".") && cur.classList.contains(sel.slice(1))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel: string): FakeElement[] {
    if (sel.startsWith("#")) return this.findAll((el) => el.id === sel.slice(1));
    if (sel.startsWith(".")) return this.findAll((el) => el.classList.contains(sel.slice(1)));
    const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
    if (attrMatch) return this.findAll((el) => el.getAttribute(attrMatch[1]!) === attrMatch[2]);
    return [];
  }
  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class FakeIFrame extends FakeElement {}

class FakeDocument extends FakeNode {
  _focusedLog: Array<{ id: string; tag: string }>;
  activeElement: FakeElement | null = null;
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: unknown = null;
  constructor(focusedLog: Array<{ id: string; tag: string }>) {
    super(9, "#document", null);
    this._focusedLog = focusedLog;
    this.documentElement = new FakeElement("html", this, focusedLog);
    this.body = new FakeElement("body", this, focusedLog);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) { return new FakeElement(tag, this, this._focusedLog); }
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, this, this._focusedLog); }
  createTextNode(text: string) { return new FakeNode(3, "#text", this, text); }
  getElementById(id: string) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
  querySelector(sel: string) { return this.body.querySelector(sel); }
  querySelectorAll(sel: string) { return this.body.querySelectorAll(sel); }
  addEventListener() {}
  removeEventListener() {}
}

async function withFakeDom<T>(
  fn: (ctx: {
    doc: FakeDocument;
    container: FakeElement;
    focusedLog: Array<{ id: string; tag: string }>;
    createRoot: typeof import("react-dom/client").createRoot;
  }) => Promise<T>,
): Promise<T> {
  const { createRoot } = await import("react-dom/client");
  const focusedLog: Array<{ id: string; tag: string }> = [];
  const doc = new FakeDocument(focusedLog);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const cancelRaf = (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const win = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    SVGElement: FakeElement,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  doc.defaultView = win;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "SVGElement",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  for (const k of keys) if (k in g) saved.set(k, g[k]);
  g.window = win;
  g.document = doc;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrame;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.SVGElement = FakeElement;
  g.requestAnimationFrame = raf;
  g.cancelAnimationFrame = cancelRaf;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    return await fn({ doc, container, focusedLog, createRoot });
  } finally {
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  }
}

function reactProps(el: FakeElement): Record<string, (...args: unknown[]) => unknown> {
  const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
  return k ? ((el as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[k] ?? {}) : {};
}

function createFakeBridge(invokeImpl: (method: string, params?: unknown) => Promise<unknown>): UiBridge {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: invokeImpl as UiBridge["invoke"],
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_PREFS,
    setPreferences: async (p) => ({ ...DEFAULT_PREFS, ...p }),
    onPreferencesChange: () => () => {},
  };
}

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
};

describe("as-ai-has-written Wave 1 patrol UI fixes", () => {
  it("UI-03: CliGroupCreateDialog uses fixed LightDialog footer and inline cwd/identity validation with focus (0 Toast)", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { CliGroupCreateDialog }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./CliGroupWorkspaceView.js"),
    ]);
    await withFakeDom(async ({ doc, container, focusedLog, createRoot }) => {
      const created: unknown[] = [];
      const bridge = createFakeBridge(async () => ({}));
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(CliGroupCreateDialog, {
                  open: true,
                  workspaces: [],
                  identities: [],
                  onClose() {},
                  onCreate: async (group) => { created.push(group); },
                }),
              }),
            }),
          );
          await flush();
        });

        // 1) Actions must live inside LightDialog fixed footer (.paper-drawer-foot), outside .paper-drawer-body
        const footer = doc.body.querySelector(".paper-drawer-foot");
        assert.ok(footer, "CliGroupCreateDialog must render actions inside LightDialog footer (.paper-drawer-foot)");
        assert.ok(footer.querySelector(".clig-dialog-actions"), "fixed footer must contain .clig-dialog-actions");
        const body = doc.body.querySelector(".paper-drawer-body");
        assert.ok(body && !body.querySelector(".clig-dialog-actions"), "actions must NOT be inside scrolling .paper-drawer-body");

        // 2) Submit with empty defaultCwd -> inline error + focus #clig-create-cwd + 0 Toast + 0 silent fallback
        const cwdInput = doc.getElementById("clig-create-cwd");
        assert.ok(cwdInput, "DirectoryPickerField must bind id='clig-create-cwd'");
        const submitBtn = footer.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建并启动"))[0];
        assert.ok(submitBtn, "expected submit button in footer");
        focusedLog.length = 0;
        await React.act(async () => {
          await reactProps(submitBtn).onClick?.();
          await flush();
        });
        assert.equal(created.length, 0, "empty cwd must not submit or silently fallback");
        assert.equal(cwdInput.getAttribute("aria-invalid"), "true", "empty cwd must set aria-invalid='true'");
        assert.equal(focusedLog.some((f) => f.id === "clig-create-cwd"), true, "empty cwd must focus #clig-create-cwd");
        const toasts = doc.body.findAll((el) => el.classList.contains("sp-toast") || el.getAttribute("role") === "status");
        assert.equal(
          toasts.some((el) => el.textContent.includes("输入或选择本地目录路径")),
          false,
          "empty cwd must NOT push placeholder Toast",
        );

        // 3) Enter valid cwd, switch slot 0 to TUI with no identities -> inline slot error, 0 Toast
        await React.act(async () => {
          reactProps(cwdInput).onChange?.({ target: { value: "/tmp/valid-dir" } });
          await flush();
        });
        const tuiBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("AI CLI"))[0];
        assert.ok(tuiBtn, "expected AI CLI toggle button");
        await React.act(async () => {
          reactProps(tuiBtn).onClick?.();
          await flush();
        });
        await React.act(async () => {
          await reactProps(submitBtn).onClick?.();
          await flush();
        });
        assert.equal(created.length, 0, "missing TUI identity must block submit");
        const slotAlerts = doc.body.findAll((el) => el.getAttribute("role") === "alert");
        assert.ok(slotAlerts.some((el) => el.textContent.includes("AI 身份")), "missing TUI identity must show inline alert");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("UI-C1: sidebar-list.css reserves right padding for .wsl-section-toggle on hover/focus without hex or transition:all", async () => {
    const sidebarCss = await readFile(join(UI_SRC_DIR, "styles", "sidebar-list.css"), "utf8");
    const listPaneSrc = await readFile(join(UI_SRC_DIR, "GroupListPane.tsx"), "utf8");
    assert.match(listPaneSrc, /data-sortable=\{sortable \? "true" : undefined\}/, "GroupListPane must tag sortable .wsl-section-main");
    assert.match(
      sidebarCss,
      /\.wsl-section-head:hover\s+\.wsl-section-main\[data-sortable="true"\]\s+\.wsl-section-toggle[\s\S]*?padding-inline-end:\s*\d+px/,
      "sidebar-list.css must reserve right padding on hover so .wsl-section-count is never covered by .wsl-section-reorder",
    );
    assert.match(
      sidebarCss,
      /\.wsl-section-head:focus-within\s+\.wsl-section-main\[data-sortable="true"\]\s+\.wsl-section-toggle/,
      "sidebar-list.css must also reserve right padding on focus-within",
    );
    assert.doesNotMatch(sidebarCss, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(sidebarCss, /transition\s*:\s*all\b/i);
  });

  it("UI-C6 + BEAR-04: GroupsConfigPage resolves workspace friendly name from refreshed catalog (including inline-created workspace) without dead void cast", async () => {
    const helpers = await import("./chat-ux-helpers.js");
    const res = helpers.formatCreateGroupFeedback({ workspaceId: "ws-9f3a12bc" }, undefined, "前端精修主仓");
    assert.ok(res.text.includes("前端精修主仓"), `expected workspace name in feedback, got: ${res.text}`);
    assert.ok(!res.text.includes("ws-9f3a12bc"), `must not leak raw workspaceId when name exists, got: ${res.text}`);
    assert.equal(
      helpers.resolveCreatedGroupWorkspaceLabel("ws-inline-1", [{ id: "ws-inline-1", name: "就地新建工作区" }]),
      "就地新建工作区",
    );
    assert.equal(helpers.resolveCreatedGroupWorkspaceLabel("ws-fallback", []), "ws-fallback");
    const [pageSrc, appSrc] = await Promise.all([
      readFile(join(UI_SRC_DIR, "GroupsConfigPage.tsx"), "utf8"),
      readFile(join(UI_SRC_DIR, "App.tsx"), "utf8"),
    ]);
    assert.doesNotMatch(pageSrc, /as\s+CatalogResponse\s*\|\s*null\s*\|\s*void/, "GroupsConfigPage must not cast Promise<void> to CatalogResponse");
    assert.match(appSrc, /onRefreshCatalog=\{refreshCatalogWithResult\}/, "App must pass CatalogResponse-returning refresh callback to GroupsConfigPage");
  });

  it("WRI-02 UI: resolveArchiveStopTargetName resolves real relay thread title and falls back to workspace name instead of raw relay key", async () => {
    const { resolveArchiveStopTargetName } = await import("./chat-ux-helpers.js");
    assert.equal(
      resolveArchiveStopTargetName("relay:ws-abc:rel-99", {
        groups: [],
        relayThreads: [{ workspaceId: "ws-abc", id: "rel-99", title: "发布前回归核对" }],
        workspaces: [{ id: "ws-abc", name: "前端工作区" }],
      }),
      "发布前回归核对",
    );
    assert.equal(
      resolveArchiveStopTargetName("relay:ws-abc:rel-untitled", {
        groups: [],
        relayThreads: [{ workspaceId: "ws-abc", id: "rel-untitled", title: "" }],
        workspaces: [{ id: "ws-abc", name: "前端工作区" }],
      }),
      "前端工作区",
    );
    assert.equal(
      resolveArchiveStopTargetName("group:ws-abc", {
        groups: [{ workspaceId: "ws-abc", name: "研发主组" }],
      }),
      "研发主组",
    );
  });

  it("WRI-03 UI: closing a worktree pane calls cleanupPaneWorktree and prompts Keep vs Force Remove when dirty", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { CliGroupWorkspaceView }, { createCliGroupOperationCoordinator }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./CliGroupWorkspaceView.js"),
      import("./cli-group-layout.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const cleanupCalls: Array<Record<string, unknown>> = [];
      let currentGroup: CliGroup = {
        id: "cli-clean",
        name: "Cleanup Group",
        defaultCwd: "/repo/app",
        layout: {
          type: "split",
          id: "split-1",
          direction: "horizontal",
          ratio: 0.5,
          first: { type: "leaf", paneId: "p1" },
          second: { type: "leaf", paneId: "p2" },
        },
        panes: [
          {
            id: "p1",
            kind: "shell",
            title: "Pane 1",
            cwd: "/repo/app",
            worktreePath: "/home/u/.hikoo/cli-worktrees/cli-clean/p1",
            worktreeBranch: "hikoo/cli/cli-clean/p1",
            workspaceIsolation: false,
          },
          {
            id: "p2",
            kind: "shell",
            title: "Pane 2",
            cwd: "/repo/app",
            workspaceIsolation: false,
          },
        ],
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
      };
      const bridge = createFakeBridge(async (method, params) => {
        if (method === "cliGroups.cleanupPaneWorktree") {
          const p = (params ?? {}) as Record<string, unknown>;
          cleanupCalls.push(p);
          if (p.force) return { cleaned: true, dirty: true };
          return { cleaned: false, dirty: true };
        }
        return {};
      });
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(CliGroupWorkspaceView, {
                  group: currentGroup,
                  sessions: [],
                  identities: [],
                  visible: true,
                  coordinator: createCliGroupOperationCoordinator(),
                  onMutateGroup: async (_gid, mut) => {
                    const next = mut(currentGroup);
                    if (next) currentGroup = next;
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
          await flush();
        });

        // Close pane 1 (has worktreePath) -> invokes cleanupPaneWorktree(force: false) -> dirty confirm opens
        const closeBtns = container.findAll(
          (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "关掉这格",
        );
        assert.ok(closeBtns.length >= 1, "expected close-pane button");
        await React.act(async () => {
          await reactProps(closeBtns[0]!).onClick?.({ stopPropagation() {} });
          await flush();
        });
        assert.equal(cleanupCalls.length, 1, "closing worktree pane must call cliGroups.cleanupPaneWorktree");
        assert.equal(cleanupCalls[0]!.path, "/home/u/.hikoo/cli-worktrees/cli-clean/p1");
        assert.equal(Boolean(cleanupCalls[0]!.force), false);

        // Dirty worktree confirmation dialog must appear and force-clean only upon explicit confirm
        const forceBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("强制删除"))[0];
        assert.ok(forceBtn, "dirty worktree must open ConfirmDialog with force-remove button");
        await React.act(async () => {
          await reactProps(forceBtn).onClick?.();
          await flush();
        });
        assert.equal(cleanupCalls.length, 2, "confirming dirty worktree dialog must retry with force: true");
        assert.equal(cleanupCalls[1]!.force, true);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("WRI-03 UI (delete group): deleting a CLI group cleans up pane worktrees and prompts when dirty", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [{ PaperToastProvider, UiBridgeProvider }, { ChatWorkbenchPage }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./ChatWorkbenchPage.js"),
    ]);
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const cleanupCalls: Array<Record<string, unknown>> = [];
      const cliGroup: CliGroup = {
        id: "cli-del-wt",
        name: "Delete WT Group",
        defaultCwd: "/repo/app",
        layout: { type: "leaf", paneId: "p1" },
        panes: [
          {
            id: "p1",
            kind: "shell",
            title: "Shell 1",
            cwd: "/repo/app",
            worktreePath: "/home/u/.hikoo/cli-worktrees/cli-del-wt/p1",
            worktreeBranch: "hikoo/cli/cli-del-wt/p1",
            workspaceIsolation: false,
          },
        ],
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
      };
      const bridge = createFakeBridge(async (method, params) => {
        if (method === "cliGroups.delete") return { deleted: true, cliGroups: [] };
        if (method === "cliGroups.cleanupPaneWorktree") {
          const p = (params ?? {}) as Record<string, unknown>;
          cleanupCalls.push(p);
          return p.force ? { cleaned: true, dirty: true } : { cleaned: false, dirty: true };
        }
        return {};
      });
      const root = createRoot(container as unknown as Element);
      try {
        await React.act(async () => {
          root.render(
            React.createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: React.createElement(PaperToastProvider, {
                children: React.createElement(ChatWorkbenchPage, {
                  catalog: {
                    groups: [],
                    secretaries: [],
                    relayThreads: [],
                    cliGroups: [cliGroup],
                    identities: [],
                    issues: [],
                    workspaces: [{ id: "ws-1", name: "App", rootPath: "/repo/app" }],
                  },
                  loaded: true,
                  selectedId: "__cli__:cli-del-wt",
                  onSelectId() {},
                  standardIdentities: [],
                  chatSignal: 0,
                  groupChangedSignal: 0,
                  docsSignal: 0,
                  progressSignal: 0,
                  statusSignal: 0,
                  secretarySignal: 0,
                  relaySignal: 0,
                  cliSessions: [],
                  visible: true,
                  sectionEpoch: 1,
                  onNavigateSection() {},
                  onRefreshCatalog: async () => {},
                  onStatus() {},
                }),
              }),
            }),
          );
          await flush();
        });

        const delBtn = container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "删除")[0];
        assert.ok(delBtn, "expected delete-group button");
        await React.act(async () => {
          reactProps(delBtn).onClick?.();
          await flush();
        });
        const confirmDelBtn = doc.body.findAll(
          (el) => el.tagName === "BUTTON" && el.classList.contains("sp-button--danger"),
        )[0];
        assert.ok(confirmDelBtn, "expected delete group confirm button");
        await React.act(async () => {
          await reactProps(confirmDelBtn).onClick?.();
          await flush();
        });
        assert.equal(cleanupCalls.length, 1, "deleting CLI group must invoke cliGroups.cleanupPaneWorktree");
        assert.equal(cleanupCalls[0]!.path, "/home/u/.hikoo/cli-worktrees/cli-del-wt/p1");
        assert.equal(Boolean(cleanupCalls[0]!.force), false);

        const forceBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("强制删除"))[0];
        assert.ok(forceBtn, "dirty worktree on group deletion must prompt before force removal");
        await React.act(async () => {
          await reactProps(forceBtn).onClick?.();
          await flush();
        });
        assert.equal(cleanupCalls.length, 2);
        assert.equal(cleanupCalls[1]!.force, true);
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("WRI-03 rework (多审-02 & 多审-05): same-path branch switch kills running terminal BEFORE mutating worktree, invalidates resume & restarts, and dirty conflict offers Keep vs Force Switch", async () => {
    ensureUnifiedReactAndTerminalStub();
    const [
      { PaperToastProvider, UiBridgeProvider },
      { CliGroupWorkspaceView },
      {
        createCliGroupOperationCoordinator,
        didCliPaneRuntimeConfigChange,
        reconcileCliPaneEdit,
      },
    ] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui/react"),
      import("./CliGroupWorkspaceView.js"),
      import("./cli-group-layout.js"),
    ]);

    // 1) Pure layout/runtime contract check: same path + changed worktreeBranch invalidates resume & flags runtime change
    const existingPane = {
      id: "p1",
      kind: "tui" as const,
      cwd: "/repo/app",
      identityRef: { identity: "neko" },
      worktreePath: "/home/u/.hikoo/cli-worktrees/cli-sw/p1",
      worktreeBranch: "feat-one",
      lastNativeSessionId: "nat-old",
      lastRecordId: "rec-old",
      lastTerminalId: "term-1",
      workspaceIsolation: false,
    };
    const nextPane = reconcileCliPaneEdit(existingPane, {
      id: "p1",
      kind: "tui",
      cwd: "/repo/app",
      identityRef: { identity: "neko" },
      workspaceIsolation: false,
      newWorktree: { path: "/home/u/.hikoo/cli-worktrees/cli-sw/p1", branch: "feat-two" },
    });
    assert.equal(didCliPaneRuntimeConfigChange(existingPane, nextPane), true, "same-path branch change must flag runtime change");
    assert.equal(nextPane.lastNativeSessionId, undefined, "branch change must invalidate lastNativeSessionId");
    assert.equal(nextPane.lastRecordId, undefined, "branch change must invalidate lastRecordId");

    // 2) Live UI check: same-path branch switch kills running terminal first, prompts on dirty conflict, and retries with force:true & relaunches
    await withFakeDom(async ({ doc, container, createRoot }) => {
      const rpcOrder: string[] = [];
      let dirtyOnce = true;
      let currentGroup: CliGroup = {
        id: "cli-sw",
        name: "Branch Switch",
        defaultCwd: "/repo/app",
        layout: { type: "leaf", paneId: "p1" },
        panes: [
          {
            id: "p1",
            kind: "shell",
            title: "Shell 1",
            cwd: "/repo/app",
            worktreePath: "/home/u/.hikoo/cli-worktrees/cli-sw/p1",
            worktreeBranch: "feat-one",
            lastTerminalId: "term-1",
            workspaceIsolation: false,
          },
        ],
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
      };
      let liveSessions: import("@hikoo-core/ai-law-contracts").TerminalSessionInfo[] = [
        {
          terminalId: "term-1",
          kind: "shell",
          title: "Shell 1",
          cwd: "/home/u/.hikoo/cli-worktrees/cli-sw/p1",
          cols: 80,
          rows: 24,
          status: "running",
          createdAt: "2026-12-25T00:00:00.000Z",
          meta: { cliGroupId: "cli-sw", cliPaneId: "p1", workbench: true },
        },
      ];
      const bridge = createFakeBridge(async (method, rawParams) => {
        const params = (rawParams ?? {}) as Record<string, unknown>;
        rpcOrder.push(method === "cliGroups.createPaneWorktree" && params.force ? `${method}:force` : method);
        if (method === "cliGroups.inspectGitCwd") {
          return { isGitRepo: true, gitRoot: "/repo/app", repoName: "app", currentBranch: "main" };
        }
        if (method === "cliGroups.createPaneWorktree") {
          if (dirtyOnce && !params.force) {
            dirtyOnce = false;
            const err = new Error("dirty worktree") as Error & { details?: Record<string, unknown> };
            err.details = {
              code: "WORKTREE_DIR_EXISTS",
              dirty: true,
              path: "/home/u/.hikoo/cli-worktrees/cli-sw/p1",
            };
            throw err;
          }
          return { path: "/home/u/.hikoo/cli-worktrees/cli-sw/p1", branch: String(params.branch ?? "feat-two") };
        }
        if (method === "terminal.open") {
          return {
            session: {
              terminalId: "term-2",
              kind: "shell",
              title: "Shell 1",
              cwd: "/home/u/.hikoo/cli-worktrees/cli-sw/p1",
              cols: 80,
              rows: 24,
              status: "running",
              createdAt: "2026-12-25T00:01:00.000Z",
              meta: { cliGroupId: "cli-sw", cliPaneId: "p1", workbench: true },
            },
          };
        }
        return {};
      });

      const root = createRoot(container as unknown as Element);
      const renderView = () =>
        root.render(
          React.createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: React.createElement(PaperToastProvider, {
              children: React.createElement(CliGroupWorkspaceView, {
                group: currentGroup,
                sessions: liveSessions,
                identities: [],
                visible: true,
                coordinator: createCliGroupOperationCoordinator(),
                onMutateGroup: async (_gid, mut) => {
                  const next = mut(currentGroup);
                  if (next) currentGroup = next;
                  return next;
                },
                onDeleteGroup() {},
                onRenameGroup() {},
                onSessionStarted(s) { liveSessions = [...liveSessions, s]; renderView(); },
                onSessionKilled(tid) { liveSessions = liveSessions.filter((s) => s.terminalId !== tid); renderView(); },
                onStatus() {},
              }),
            }),
          }),
        );

      try {
        await React.act(async () => { renderView(); await flush(); });
        const cfgBtn = container.findAll((el) => el.getAttribute("data-action") === "configure-pane")[0];
        assert.ok(cfgBtn, "expected configure-pane button");
        await React.act(async () => {
          reactProps(cfgBtn).onClick?.({ stopPropagation() {}, preventDefault() {} });
          await flush();
        });

        const branchInput = doc.body.findAll(
          (el) => el.tagName === "INPUT" && (el.placeholder || el.getAttribute("placeholder") || "").includes("分支"),
        )[0];
        assert.ok(branchInput, "expected worktree branch input");
        await React.act(async () => {
          reactProps(branchInput).onChange?.({ target: { value: "feat-two" } });
          await flush();
        });

        const actionBtns = doc.body.findAll(
          (el) =>
            el.tagName === "BUTTON" &&
            el.parentNode instanceof FakeElement &&
            el.parentNode.classList.contains("clig-dialog-actions"),
        );
        const primaryBtn = actionBtns[actionBtns.length - 1];
        assert.ok(primaryBtn, "expected Save & Restart button");
        await React.act(async () => {
          await reactProps(primaryBtn).onClick?.();
          await flush();
        });

        // Must kill terminal BEFORE createPaneWorktree, and dirty conflict opens Keep vs Force Switch confirm
        assert.deepEqual(rpcOrder, ["cliGroups.inspectGitCwd", "terminal.kill", "cliGroups.createPaneWorktree"]);
        const forceSwitchBtn = doc.body.findAll(
          (el) => el.tagName === "BUTTON" && el.textContent.includes("强制移除并切换"),
        )[0];
        assert.ok(forceSwitchBtn, "dirty conflict during branch switch must open Force Remove & Switch dialog");

        await React.act(async () => {
          await reactProps(forceSwitchBtn).onClick?.();
          await flush();
        });
        assert.deepEqual(rpcOrder, [
          "cliGroups.inspectGitCwd",
          "terminal.kill",
          "cliGroups.createPaneWorktree",
          "cliGroups.createPaneWorktree:force",
          "terminal.open",
        ]);
        assert.equal(currentGroup.panes[0]?.worktreeBranch, "feat-two");
      } finally {
        await React.act(async () => { root.unmount(); });
      }
    });
  });

  it("WRI-APPROVAL-CLOSE UI type: BoundaryApprovalRecord status accepts 'expired' at compile time", () => {
    const expiredStatus: BoundaryApprovalRecord["status"] = "expired";
    assert.equal(expiredStatus, "expired");
  });
});
