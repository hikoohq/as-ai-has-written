import * as assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { isOrgChartConflictError } from "./OrgChartEditorSection.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function collectFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe("Track 2 unified bottom PageSaveBar & single-save RPC migration", () => {
  it("eliminates deprecated card-save primitives and styles across UI", () => {
    const uiFiles = collectFiles(resolve(repoRoot, "ui/src"), [".ts", ".tsx", ".css"]);
    const bannedTokens = [
      ["Card", "SaveBar"].join(""),
      ["Save", "BoundaryPill"].join(""),
      ["useSection", "CardState"].join(""),
      ["merge", "CardPatch"].join(""),
      ["spc-", "pill"].join(""),
      ["spc-", "save-bar"].join(""),
    ];
    const forbidden = new RegExp(`\\b(${bannedTokens.slice(0, 4).join("|")})\\b|${bannedTokens.slice(4).join("|")}`);
    for (const file of uiFiles) {
      const content = readFileSync(file, "utf8");
      assert.doesNotMatch(content, forbidden, `${file} must not reference deprecated card-save primitives`);
    }
  });

  it("wires all 5 settings pages to unified PageSaveBar and consolidated save RPCs", () => {
    const pageFiles = [
      "ui/src/GroupEditorForm.tsx",
      "ui/src/TemplateEditorPane.tsx",
      "ui/src/SecretaryDetailEditor.tsx",
      "ui/src/SecretaryCreatePane.tsx",
      "ui/src/HistorianConfigTab.tsx",
      "ui/src/HistorianJobsTab.tsx",
      "ui/src/ChannelDetailPane.tsx",
    ];
    for (const rel of pageFiles) {
      const src = readFileSync(resolve(repoRoot, rel), "utf8");
      assert.match(src, /\bPageSaveBar\b/, `${rel} must render unified PageSaveBar`);
    }

    const oldRpcChecks: Array<[string, RegExp]> = [
      ["ui/src/OrgChartEditorSection.tsx", /["']orgChart\.(save|reset)["']/],
      ["ui/src/GroupsConfigPage.tsx", /["']orgChart\.(save|reset)["']/],
      ["ui/src/SecretaryDetailEditor.tsx", /["']secretary\.(setGroups|setUserTags)["']/],
      ["ui/src/SecretaryBindingsSections.tsx", /["']secretary\.(setGroups|setUserTags)["']/],
      ["ui/src/TemplatesPage.tsx", /["']templates\.setUserTags["']/],
      ["ui/src/TemplateEditorPane.tsx", /["']templates\.setUserTags["']/],
      ["ui/src/HistorianConfigTab.tsx", /["']historian\.config\.save(Global|Workspace)["']/],
      ["ui/src/ChannelDetailPane.tsx", /["']channels\.account\.bindSecretary["']/],
    ];
    for (const [rel, pattern] of oldRpcChecks) {
      const src = readFileSync(resolve(repoRoot, rel), "utf8");
      assert.doesNotMatch(src, pattern, `${rel} must not call deprecated split save RPC`);
    }

    assert.match(
      readFileSync(resolve(repoRoot, "ui/src/HistorianConfigTab.tsx"), "utf8"),
      /["']historian\.config\.save["']/,
    );
    assert.match(
      readFileSync(resolve(repoRoot, "ui/src/OrgChartEditorSection.tsx"), "utf8"),
      /draftOnly:\s*true/,
    );
    assert.match(
      readFileSync(resolve(repoRoot, "ui/src/ChannelDetailPane.tsx"), "utf8"),
      /["']channels\.save["']/,
    );
  });

  it("detects ORG_CHART_CONFLICT errors accurately", () => {
    assert.equal(isOrgChartConflictError({ code: "ORG_CHART_CONFLICT" }), true);
    assert.equal(isOrgChartConflictError({ details: { code: "ORG_CHART_CONFLICT" } }), true);
    assert.equal(isOrgChartConflictError(new Error("ORG_CHART_CONFLICT: stale version")), true);
    assert.equal(isOrgChartConflictError(new Error("network timeout")), false);
    assert.equal(isOrgChartConflictError(null), false);
  });

  it("provides bilingual zh-CN and en strings for unified save bar messages", () => {
    const prev = i18n.get();
    try {
      const keys = [
        "written.groups.savedAll",
        "written.templates.savedAll",
        "written.sec.savedAll",
        "written.channels.savedAll",
        "written.channels.field.enabled",
        "written.channels.vaultPendingClear",
        "written.channels.vaultPendingWrite",
        "written.channels.vaultUndoClear",
        "written.historian.draftPendingStatus",
        "written.historian.resetDraft",
        "written.org.generatedDraft",
        "written.org.pendingResetNotice",
        "written.org.cancelResetAuto",
        "written.org.conflictTitle",
        "written.tags.overLimit",
        "written.tags.tooLong",
        "written.sec.err.soulTooLarge",
      ];
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        for (const key of keys) {
          const rendered = t(key, "__MISSING__");
          assert.notEqual(rendered, "__MISSING__", `${key} missing for ${locale}`);
          assert.ok(rendered.trim().length > 0, `${key} empty for ${locale}`);
        }
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("keeps historian.css token-pure and pins PageSaveBar flex layout", () => {
    const historianCss = readFileSync(resolve(repoRoot, "ui/src/styles/historian.css"), "utf8");
    assert.doesNotMatch(historianCss, /#[0-9a-fA-F]{3,8}\b/, "historian.css must have 0 hardcoded hex colors");
    assert.doesNotMatch(historianCss, /transition\s*:\s*all\b/i, "historian.css must have 0 transition: all");
    assert.match(historianCss, /\.written-historian-instrument\s+\.sld-detail-inner/);

    const mainCss = readFileSync(resolve(repoRoot, "ui/src/styles.css"), "utf8");
    assert.match(mainCss, /\.written-root\s+\.sp-page-save-bar/);
    assert.match(mainCss, /\.written-drawer-form\s+\.sp-page-save-bar/);
  });
});
