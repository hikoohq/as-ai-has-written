import * as assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { IdentityOption } from "./types.js";

let hooksRegistered = false;
function ensureUnifiedReact(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;
  const req = createRequire(import.meta.url);
  const resolvedMap: Record<string, string> = {
    react: pathToFileURL(req.resolve("react")).href,
    "react/jsx-runtime": pathToFileURL(req.resolve("react/jsx-runtime")).href,
    "react/jsx-dev-runtime": pathToFileURL(req.resolve("react/jsx-dev-runtime")).href,
    "react-dom": pathToFileURL(req.resolve("react-dom")).href,
    "react-dom/server": pathToFileURL(req.resolve("react-dom/server")).href,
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

describe("MemberFallbackChainField 0-candidate quick-derive, saved unavailable labels & single CTA (#125 / BULL-5 / BEAR-4)", () => {
  it("exposes clickable quick-derive on 0 ready candidates, labels saved ungranted/unavailable fallbacks, and avoids duplicate link when candidates exist", async () => {
    ensureUnifiedReact();
    const [{ i18n }, { PaperToastProvider }, { MemberFallbackChainField }, { WrittenIdentityContext }] =
      await Promise.all([
        import("@hikoo-core/ai-weaver-ui"),
        import("@hikoo-core/ai-weaver-ui/react"),
        import("./MemberFallbackChainField.js"),
        import("./v21-widgets.js"),
        import("./i18n.js"),
      ]);

    const prevLocale = i18n.get();
    const caps = {
      cursor: { mcp: true, skills: true, modelOverride: true, dispatchOnly: true },
      "codex-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
      "claude-code-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
    };
    const noReadyBackupList: IdentityOption[] = [
      { name: "Codex Native", default: true, harnessId: "codex", targetId: "codex-cli", ref: { harness: "codex" }, issues: [] },
      { name: "Cursor Dispatch", default: true, harnessId: "cursor-desktop", targetId: "cursor", ref: { harness: "cursor-desktop" }, issues: [] },
      { name: "Untrusted Engine", default: true, harnessId: "untrusted-cli", targetId: "claude-code-cli", ref: { harness: "untrusted-cli" }, issues: [{ severity: "error", code: "HARNESS_UNGRANTED", message: "Not trusted" }] },
      { name: "Missing Binary Engine", default: true, harnessId: "missing-cli", targetId: "claude-code-cli", ref: { harness: "missing-cli" }, issues: [{ severity: "error", code: "HARNESS_UNAVAILABLE", message: "Unavailable" }] },
    ];

    try {
      // 1) ZH: 0 ready backup candidates (only primary, dispatchOnly, ungranted, unavailable) -> direct quick-derive CTA + saved unavailable pills
      i18n.set("zh-CN");
      const zhHtml = renderToStaticMarkup(
        createElement(
          PaperToastProvider,
          null,
          createElement(WrittenIdentityContext.Provider, {
            value: {
              quotaMap: new Map(),
              adapterCapabilities: caps,
              openQuickDerive: () => undefined,
              openScanHarness: () => undefined,
            },
            children: createElement(MemberFallbackChainField, {
              identityRef: "harness:codex",
              fallbackIdentities: ["untrusted-cli", "missing-cli"],
              identities: noReadyBackupList,
              interactiveOnly: true,
              onChange: () => undefined,
            }),
          }),
        ),
      );
      assert.ok(zhHtml.includes('data-action="fallback-quick-derive"'));
      assert.ok(zhHtml.includes("+ 快速派生身份"));
      assert.ok(zhHtml.includes('data-fallback-unavailable="true"'));
      assert.ok(zhHtml.includes("本机引擎未授权，运行时将跳过"));
      assert.ok(zhHtml.includes("本机引擎暂不可用，运行时将跳过"));
      assert.equal(zhHtml.includes("暂无可添加的替补身份"), false);

      // 2) EN: zero CJK leak for both CTA and saved ungranted/unavailable warnings
      i18n.set("en");
      const enHtml = renderToStaticMarkup(
        createElement(
          PaperToastProvider,
          null,
          createElement(WrittenIdentityContext.Provider, {
            value: {
              quotaMap: new Map(),
              adapterCapabilities: caps,
              openQuickDerive: () => undefined,
              openScanHarness: () => undefined,
            },
            children: createElement(MemberFallbackChainField, {
              identityRef: "harness:codex",
              fallbackIdentities: ["untrusted-cli", "missing-cli"],
              identities: noReadyBackupList,
              interactiveOnly: true,
              onChange: () => undefined,
            }),
          }),
        ),
      );
      assert.ok(enHtml.includes('data-action="fallback-quick-derive"'));
      assert.ok(enHtml.includes("+ Quick Derive Identity"));
      assert.ok(enHtml.includes("Local engine is not trusted and will be skipped at runtime"));
      assert.ok(enHtml.includes("Local engine is currently unavailable and will be skipped at runtime"));
      assert.equal(/[\u4e00-\u9fff]/.test(enHtml), false, `EN markup must not leak CJK: ${enHtml}`);

      // 3) BEAR-4: when ready candidates exist, NO duplicate outside link button (only IdentitySelect footerAction)
      const withReadyCandidate: IdentityOption[] = [
        ...noReadyBackupList,
        { name: "Claude Ready", default: true, harnessId: "claude-code", targetId: "claude-code-cli", ref: { harness: "claude-code" }, issues: [] },
      ];
      const withCandHtml = renderToStaticMarkup(
        createElement(
          PaperToastProvider,
          null,
          createElement(WrittenIdentityContext.Provider, {
            value: {
              quotaMap: new Map(),
              adapterCapabilities: caps,
              openQuickDerive: () => undefined,
              openScanHarness: () => undefined,
            },
            children: createElement(MemberFallbackChainField, {
              identityRef: "harness:codex",
              fallbackIdentities: [],
              identities: withReadyCandidate,
              interactiveOnly: true,
              onChange: () => undefined,
            }),
          }),
        ),
      );
      assert.equal(withCandHtml.includes("written-fb-quick-derive-link"), false);
      assert.equal(withCandHtml.includes('data-action="fallback-quick-derive"'), false);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("interactive click on 0-candidate quick-derive appends newly derived interactive identity and blocks dispatchOnly for secretaries (BULL-5)", async () => {
    ensureUnifiedReact();
    const [{ act }, { createRoot }, { PaperToastProvider }, { MemberFallbackChainField }, { WrittenIdentityContext }] =
      await Promise.all([
        import("react"),
        import("react-dom/client"),
        import("@hikoo-core/ai-weaver-ui/react"),
        import("./MemberFallbackChainField.js"),
        import("./v21-widgets.js"),
        import("./i18n.js"),
      ]);

    // Minimal host DOM sufficient for React 19 createRoot
    class NodeStub {
      parentNode: NodeStub | null = null;
      childNodes: NodeStub[] = [];
      constructor(public nodeType: number, public nodeName: string, public ownerDocument: DocStub | null, public _t = "") {}
      get firstChild() { return this.childNodes[0] ?? null; }
      get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
      get nextSibling(): NodeStub | null {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
      }
      get nodeValue() { return this._t; }
      set nodeValue(v: string) { this._t = String(v ?? ""); }
      get textContent(): string {
        return this.nodeType === 3 || this.nodeType === 8 ? this._t : this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        if (this.nodeType === 3 || this.nodeType === 8) { this._t = String(v ?? ""); return; }
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (v) this.appendChild(new NodeStub(3, "#text", this.ownerDocument, String(v)));
      }
      appendChild(c: NodeStub) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      }
      insertBefore(c: NodeStub, ref: NodeStub | null) {
        if (!ref) return this.appendChild(c);
        if (c.parentNode) c.parentNode.removeChild(c);
        const i = this.childNodes.indexOf(ref);
        c.parentNode = this;
        if (i < 0) this.childNodes.push(c);
        else this.childNodes.splice(i, 0, c);
        return c;
      }
      removeChild(c: NodeStub) {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) this.childNodes.splice(i, 1);
        c.parentNode = null;
        return c;
      }
    }
    class ElStub extends NodeStub {
      attrs = new Map<string, string>();
      style = { setProperty() {}, removeProperty() { return ""; } };
      constructor(public tagName: string, doc: DocStub, public namespaceURI = "http://www.w3.org/1999/xhtml") {
        super(1, tagName.toUpperCase(), doc);
        this.tagName = tagName.toUpperCase();
      }
      get className() { return this.attrs.get("class") ?? ""; }
      set className(v: string) { this.attrs.set("class", String(v)); }
      setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
      removeAttribute(k: string) { this.attrs.delete(k); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      addEventListener() {}
      removeEventListener() {}
      findAll(pred: (el: ElStub) => boolean): ElStub[] {
        const out: ElStub[] = [];
        const walk = (n: NodeStub) => {
          for (const c of n.childNodes) {
            if (c instanceof ElStub) {
              if (pred(c)) out.push(c);
              walk(c);
            }
          }
        };
        walk(this);
        return out;
      }
    }
    class DocStub extends NodeStub {
      documentElement: ElStub;
      body: ElStub;
      defaultView: unknown = null;
      constructor() {
        super(9, "#document", null);
        this.documentElement = new ElStub("html", this);
        this.body = new ElStub("body", this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(tag: string) { return new ElStub(tag, this); }
      createElementNS(ns: string, tag: string) { return new ElStub(tag, this, ns); }
      createTextNode(t: string) { return new NodeStub(3, "#text", this, String(t)); }
      createComment(t: string) { return new NodeStub(8, "#comment", this, String(t)); }
      addEventListener() {}
      removeEventListener() {}
    }

    const g = globalThis as Record<string, unknown>;
    const envKeys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "SVGElement", "IS_REACT_ACT_ENVIRONMENT"];
    const saved = new Map<string, unknown>();
    for (const k of envKeys) if (k in g) saved.set(k, g[k]);

    class IFrameStub extends ElStub {}
    const doc = new DocStub();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const win = { document: doc, Node: NodeStub, Element: ElStub, HTMLElement: ElStub, HTMLIFrameElement: IFrameStub, SVGElement: ElStub, addEventListener() {}, removeEventListener() {} };
    doc.defaultView = win;
    Object.assign(g, { window: win, document: doc, Node: NodeStub, Element: ElStub, HTMLElement: ElStub, HTMLIFrameElement: IFrameStub, SVGElement: ElStub, IS_REACT_ACT_ENVIRONMENT: true });

    const rProps = (el: ElStub) => {
      const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
      return k ? (el as unknown as Record<string, Record<string, (...args: unknown[]) => void>>)[k] : undefined;
    };

    const caps = {
      cursor: { mcp: true, skills: true, modelOverride: true, dispatchOnly: true },
      "codex-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
      "claude-code-cli": { mcp: true, skills: true, modelOverride: true, dispatchOnly: false },
    };
    const onlyPrimary: IdentityOption[] = [
      { name: "Codex Native", default: true, harnessId: "codex", targetId: "codex-cli", ref: { harness: "codex" }, issues: [] },
    ];
    let pendingOnCreated: ((created: { id: string; name: string; ref: { identity: string }; targetId?: string }) => void) | undefined;
    const onChangeCalls: string[][] = [];

    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          createElement(
            PaperToastProvider,
            null,
            createElement(WrittenIdentityContext.Provider, {
              value: {
                quotaMap: new Map(),
                adapterCapabilities: caps,
                openQuickDerive: (onCreated) => { pendingOnCreated = onCreated; },
                openScanHarness: () => undefined,
              },
              children: createElement(MemberFallbackChainField, {
                identityRef: "harness:codex",
                fallbackIdentities: [],
                identities: onlyPrimary,
                interactiveOnly: true,
                onChange: (next) => { onChangeCalls.push(next); },
              }),
            }),
          ),
        );
      });

      const cta = container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "fallback-quick-derive")[0];
      assert.ok(cta, "expected clickable 0-candidate quick-derive button");

      // Click CTA -> openQuickDerive fires -> dispatchOnly identity is rejected for secretary
      await act(async () => {
        rProps(cta)?.onClick?.();
      });
      assert.ok(pendingOnCreated, "clicking quick-derive button must invoke openQuickDerive");
      await act(async () => {
        pendingOnCreated?.({ id: "cursor-derived", name: "Cursor Derived", ref: { identity: "cursor-derived" }, targetId: "cursor" });
      });
      assert.deepEqual(onChangeCalls, [], "dispatchOnly derived identity must not be appended for interactiveOnly secretary");

      // Interactive derived identity IS appended into fallbackIdentities draft
      await act(async () => {
        rProps(cta)?.onClick?.();
      });
      await act(async () => {
        pendingOnCreated?.({ id: "claude-backup", name: "Claude Backup", ref: { identity: "claude-backup" }, targetId: "claude-code-cli" });
      });
      assert.deepEqual(onChangeCalls, [["claude-backup"]]);
    } finally {
      await act(async () => { root.unmount(); });
      for (const k of envKeys) {
        if (saved.has(k)) g[k] = saved.get(k);
        else delete g[k];
      }
    }
  });
});
