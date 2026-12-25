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

describe("MemberFallbackChainField 0-candidate quick-derive CTA (#125)", () => {
  it("exposes clickable '+ 快速派生身份' / '+ Quick-derive identity' when 0 backup candidates exist, breaking the gray dead-end", async () => {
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
    };
    const singleEngineOnly: IdentityOption[] = [
      { name: "Codex Native", default: true, harnessId: "codex", targetId: "codex-cli", ref: { harness: "codex" }, issues: [] },
      { name: "Cursor Dispatch", default: true, harnessId: "cursor-desktop", targetId: "cursor", ref: { harness: "cursor-desktop" }, issues: [] },
    ];

    try {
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
              fallbackIdentities: [],
              identities: singleEngineOnly,
              interactiveOnly: true,
              onChange: () => undefined,
            }),
          }),
        ),
      );
      assert.ok(zhHtml.includes('data-action="fallback-quick-derive"'));
      assert.ok(zhHtml.includes("+ 快速派生身份"));
      assert.equal(zhHtml.includes("暂无可添加的替补身份"), false);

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
              fallbackIdentities: [],
              identities: singleEngineOnly,
              interactiveOnly: true,
              onChange: () => undefined,
            }),
          }),
        ),
      );
      assert.ok(enHtml.includes('data-action="fallback-quick-derive"'));
      assert.ok(enHtml.includes("+ Quick Derive Identity"));
      assert.equal(/[\u4e00-\u9fff]/.test(enHtml), false, `EN markup must not leak CJK: ${enHtml}`);
    } finally {
      i18n.set(prevLocale);
    }
  });
});
