import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = HERE.includes(".test-dist") ? resolve(HERE, "../../../ui/src") : HERE;
const requireFromTest = createRequire(import.meta.url);
const THEME_CSS_PATH = requireFromTest.resolve("@hikoo-core/ai-weaver-ui/styles/theme.css");
const MOTION_CSS_PATH = requireFromTest.resolve("@hikoo-core/ai-weaver-ui/styles/motion.css");
const WRITTEN_STYLES_PATH = resolve(UI_SRC_DIR, "styles.css");
const CLI_GROUPS_CSS_PATH = resolve(UI_SRC_DIR, "styles/cli-groups.css");

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `expected CSS block for ${selector}`);
  return match[1];
}

function parseTokens(block: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of block.matchAll(/(--sp-[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens.set(match[1], match[2].trim());
  }
  return tokens;
}

type Rgb = [number, number, number];

function parseHexRgb(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  assert.ok(m, `expected 6-digit hex color, got: ${hex}`);
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function resolveSelfMixColor(declValue: string, selfInk: Rgb, baseBg: Rgb): Rgb {
  const trimmed = declValue.trim();
  if (trimmed === "var(--spt-self-ink)") return selfInk;
  const mixMatch =
    /^color-mix\(\s*in\s+srgb\s*,\s*var\(--spt-self-ink\)\s+(\d+(?:\.\d+)?)%\s*,\s*transparent\s*\)$/i.exec(trimmed);
  assert.ok(mixMatch, `expected var(--spt-self-ink) or color-mix with --spt-self-ink, got: ${declValue}`);
  const alpha = Number.parseFloat(mixMatch[1]) / 100;
  return compositeOver(selfInk, alpha, baseBg);
}

describe("Wave 1 patrol2 CSS fixes (F-08 & F-09)", () => {
  const themeCss = readFileSync(THEME_CSS_PATH, "utf8");
  const motionCss = readFileSync(MOTION_CSS_PATH, "utf8");
  const motionTokens = parseTokens(extractCssBlock(motionCss, ":root"));
  const dayTokens = new Map([...motionTokens, ...parseTokens(extractCssBlock(themeCss, ":root"))]);
  const nightTokens = new Map([
    ...dayTokens,
    ...parseTokens(extractCssBlock(themeCss, ':root[data-sp-theme="night"]')),
  ]);

  it("F-08: self-bubble .written-reply-quote uses --spt-self-ink tokens with >= 4.5:1 contrast in day & night (rest & hover)", () => {
    const css = readFileSync(WRITTEN_STYLES_PATH, "utf8");
    const prefix = '.spt-root:not([data-spt-mode="history"]):not([data-spt-layout="editorial"]) .spt-message.is-user';
    const baseBlock = extractCssBlock(css, `${prefix} .written-reply-quote`);
    const hoverBlock = extractCssBlock(css, `${prefix} .written-reply-quote:hover`);
    const metaBlock = extractCssBlock(css, `${prefix} .written-reply-quote-meta`);

    for (const [name, block] of [
      ["base", baseBlock],
      ["hover", hoverBlock],
      ["meta", metaBlock],
    ] as const) {
      assert.doesNotMatch(block, /\brgba?\s*\(/i, `${name} must not hardcode rgb/rgba colors`);
      assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b/i, `${name} must not hardcode hex colors`);
    }

    const baseBgDecl = /(?:^|[\s;])background\s*:\s*([^;]+);/i.exec(baseBlock)?.[1];
    const baseBorderDecl = /(?:^|[\s;])border-left-color\s*:\s*([^;]+);/i.exec(baseBlock)?.[1];
    const baseColorDecl = /(?:^|[\s;])color\s*:\s*([^;]+);/i.exec(baseBlock)?.[1];
    const hoverBgDecl = /(?:^|[\s;])background\s*:\s*([^;]+);/i.exec(hoverBlock)?.[1];
    const metaColorDecl = /(?:^|[\s;])color\s*:\s*([^;]+);/i.exec(metaBlock)?.[1];
    assert.ok(baseBgDecl && baseBorderDecl && baseColorDecl && hoverBgDecl && metaColorDecl);

    for (const [themeName, tokens] of [
      ["day", dayTokens],
      ["night", nightTokens],
    ] as const) {
      const bubbleBg = parseHexRgb(tokens.get("--sp-action")!);
      const selfInk = parseHexRgb(tokens.get("--sp-action-ink")!);
      // Verify border-left-color is also valid --spt-self-ink mix
      resolveSelfMixColor(baseBorderDecl, selfInk, bubbleBg);

      const restSurface = resolveSelfMixColor(baseBgDecl, selfInk, bubbleBg);
      const hoverSurface = resolveSelfMixColor(hoverBgDecl, selfInk, bubbleBg);
      const restText = resolveSelfMixColor(baseColorDecl, selfInk, restSurface);
      const hoverText = resolveSelfMixColor(baseColorDecl, selfInk, hoverSurface);
      const metaText = resolveSelfMixColor(metaColorDecl, selfInk, restSurface);

      const restTextRatio = contrastRatio(restText, restSurface);
      const restMetaRatio = contrastRatio(metaText, restSurface);
      const hoverTextRatio = contrastRatio(hoverText, hoverSurface);
      const hoverMetaRatio = contrastRatio(metaText, hoverSurface);

      assert.ok(restTextRatio >= 4.5, `${themeName} rest body contrast ${restTextRatio.toFixed(2)}:1 < 4.5`);
      assert.ok(restMetaRatio >= 4.5, `${themeName} rest meta contrast ${restMetaRatio.toFixed(2)}:1 < 4.5`);
      assert.ok(hoverTextRatio >= 4.5, `${themeName} hover body contrast ${hoverTextRatio.toFixed(2)}:1 < 4.5`);
      assert.ok(hoverMetaRatio >= 4.5, `${themeName} hover meta contrast ${hoverMetaRatio.toFixed(2)}:1 < 4.5`);
    }

    // Anti-case: legacy hardcoded light cream rgba on night bubble (#a7beff) drops below 2.0:1
    const nightBubble = parseHexRgb(nightTokens.get("--sp-action")!);
    const legacySurface = compositeOver([255, 248, 233], 0.14, nightBubble);
    const legacyText = compositeOver([255, 248, 233], 0.88, legacySurface);
    assert.ok(
      contrastRatio(legacyText, legacySurface) < 2.0,
      "anti-case confirms legacy hardcoded rgba fails catastrophically in night theme",
    );
  });

  it("F-09: cli-groups.css references zero undefined --sp-* tokens and zero hardcoded hex colors", () => {
    const cliCss = readFileSync(CLI_GROUPS_CSS_PATH, "utf8");
    const undefinedRefs: string[] = [];
    for (const match of cliCss.matchAll(/var\(\s*(--sp-[a-z0-9-]+)/gi)) {
      const token = match[1];
      if (!dayTokens.has(token) || !nightTokens.has(token)) {
        undefinedRefs.push(token);
      }
    }
    assert.deepEqual(
      undefinedRefs,
      [],
      `expected 0 undefined --sp-* tokens in cli-groups.css, found ${undefinedRefs.length}: ${[...new Set(undefinedRefs)].join(", ")}`,
    );

    // Anti-case: 0 hardcoded hex colors introduced in cli-groups.css
    assert.doesNotMatch(cliCss, /#[0-9a-f]{3,8}\b/i, "cli-groups.css must contain 0 hardcoded hex colors");
  });
});
