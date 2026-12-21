import { isSafeDocName } from "./doc-refs.js";

export interface PreviewLinkEvent {
  readonly type: string;
  readonly seq: number;
  readonly text?: string;
  readonly preamble?: string;
  readonly parts?: readonly { readonly text?: string }[];
}

export type PreviewViewportMode = "desktop" | "mobile";

export interface DetectedPreviewLink {
  readonly url: string;
  readonly label: string;
  readonly seq: number;
}

const PREVIEW_URL_KEY_PREFIX = "written.preview.url:";
const PREVIEW_VIEWPORT_KEY_PREFIX = "written.preview.viewport:";
const URL_SEG_CJK = "[\\u3400-\\u9fff][^\\s<>\"'`\\)\\]}?&#/=_+\\-\\u3000-\\u303f\\uff00-\\uffef]*";
const URL_SEG_ASCII = "[^\\s<>\"'`\\)\\]}?&#/=_+\\-\\u3000-\\u303f\\u3400-\\u9fff\\uff00-\\uffef]*";
const URL_TAIL = `(?:[/?#](?:${URL_SEG_CJK}|${URL_SEG_ASCII})(?:[/?=&#_+\\-](?:${URL_SEG_CJK}|${URL_SEG_ASCII}))*)?`;
const LOCALHOST_SCHEME_RE = new RegExp(
  `\\bhttps?:\\/\\/(?:localhost|127\\.0\\.0\\.1|\\[::1\\]|0\\.0\\.0\\.0)(?::\\d{1,5})?${URL_TAIL}`,
  "gi",
);
const LOCALHOST_BARE_RE = new RegExp(
  `(?<![a-zA-Z0-9._:/@-])((?:localhost|127\\.0\\.0\\.1|\\[::1\\]|0\\.0\\.0\\.0):\\d{1,5}${URL_TAIL})`,
  "gi",
);

function stripTrailingPunctuation(raw: string): string {
  let out = raw;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === "]" && /\[::1\]$/i.test(out)) break;
    if (/[.,;:!?)'"\]}>，。；！？、]/.test(last)) {
      out = out.slice(0, -1);
      continue;
    }
    break;
  }
  return out.replace(/([A-Za-z0-9])[\u3400-\u9fff]+$/, "$1");
}

function rewriteZeroBindHost(url: URL): string {
  if (url.hostname === "0.0.0.0") {
    url.hostname = "127.0.0.1";
  }
  return url.href;
}

export function normalizePreviewUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; reason: "empty" | "unsupported_scheme" | "credentials" | "invalid" } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  let candidate = trimmed;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d{1,5})?(?:[/?#]|$)/i.test(candidate)) {
    candidate = `http://${candidate}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d{1,5})?(?:[/?#]|$)/.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return { ok: false, reason: "invalid" };
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "unsupported_scheme" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials" };
  }
  return { ok: true, url: rewriteZeroBindHost(parsed) };
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatPreviewLinkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname && parsed.pathname !== "/" ? safeDecodeUriComponent(parsed.pathname).replace(/\/+$/, "") : "";
    const query = parsed.search ? safeDecodeUriComponent(parsed.search) : "";
    const hash = parsed.hash ? safeDecodeUriComponent(parsed.hash) : "";
    return `${parsed.host}${path}${query}${hash}`;
  } catch {
    return url;
  }
}

export function extractRecentLocalhostUrls(
  events: readonly PreviewLinkEvent[] | null | undefined,
  limit = 6,
): DetectedPreviewLink[] {
  if (!events?.length) return [];
  const seen = new Set<string>();
  const out: DetectedPreviewLink[] = [];

  const collectText = (text: string | undefined, seq: number) => {
    if (!text) return;
    const candidates: string[] = [];
    for (const match of text.matchAll(LOCALHOST_SCHEME_RE)) {
      if (match[0]) candidates.push(match[0]);
    }
    for (const match of text.matchAll(LOCALHOST_BARE_RE)) {
      if (match[1]) candidates.push(match[1]);
    }
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const cleaned = stripTrailingPunctuation(candidates[i]);
      const normalized = normalizePreviewUrl(cleaned);
      if (!normalized.ok) continue;
      if (seen.has(normalized.url)) continue;
      seen.add(normalized.url);
      out.push({
        url: normalized.url,
        label: formatPreviewLinkLabel(normalized.url),
        seq,
      });
      if (out.length >= limit) return;
    }
  };

  for (let i = events.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== "message") continue;
    if (ev.parts?.length) {
      for (let p = ev.parts.length - 1; p >= 0 && out.length < limit; p -= 1) {
        collectText(ev.parts[p]?.text, ev.seq);
      }
      if (out.length < limit) collectText(ev.preamble, ev.seq);
    }
    if (out.length < limit) collectText(ev.text, ev.seq);
  }
  return out;
}

export function readStoredPreviewUrl(workspaceId: string): string {
  try {
    const raw = window.localStorage.getItem(`${PREVIEW_URL_KEY_PREFIX}${workspaceId}`) ?? "";
    if (!raw) return "";
    const parsed = normalizePreviewUrl(raw);
    return parsed.ok ? parsed.url : "";
  } catch {
    return "";
  }
}

export function writeStoredPreviewUrl(workspaceId: string, url: string): void {
  try {
    const key = `${PREVIEW_URL_KEY_PREFIX}${workspaceId}`;
    if (!url.trim()) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, url.trim());
  } catch {
    // Ignore storage quota errors
  }
}

export function readStoredPreviewViewport(workspaceId: string): PreviewViewportMode {
  try {
    return window.localStorage.getItem(`${PREVIEW_VIEWPORT_KEY_PREFIX}${workspaceId}`) === "mobile"
      ? "mobile"
      : "desktop";
  } catch {
    return "desktop";
  }
}

export function writeStoredPreviewViewport(workspaceId: string, mode: PreviewViewportMode): void {
  try {
    window.localStorage.setItem(`${PREVIEW_VIEWPORT_KEY_PREFIX}${workspaceId}`, mode);
  } catch {
    // Ignore storage quota errors
  }
}

export function buildPreviewCaptureFilename(url?: string): string {
  let hostPart = "preview";
  if (url) {
    try {
      const parsed = new URL(url);
      hostPart = parsed.host.replace(/[^a-zA-Z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "preview";
    } catch {
      hostPart = "preview";
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `preview-${hostPart}-${stamp}.png`;
}

export function dataUrlToPngFile(dataUrl: string, filename: string): File {
  const comma = dataUrl.indexOf(",");
  if (comma === -1 || !dataUrl.slice(0, comma).includes("base64")) {
    throw new Error("Invalid PNG data URL from preview capture.");
  }
  const base64 = dataUrl.slice(comma + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: "image/png" });
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function buildScopedPreviewId(prefix: "sec" | "relay", rawId: string): string {
  const clean = rawId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "view";
  const candidate = `${prefix}-${clean}`;
  if (candidate.length <= 64) return candidate;
  return `${candidate.slice(0, 55).replace(/-+$/, "")}-${fnv1aHex(rawId)}`;
}

function normalizePathSlashes(raw: string): string {
  const slashed = raw.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(slashed) ? `${slashed[0].toLowerCase()}${slashed.slice(1)}` : slashed;
}

export function matchWorkspaceDocName(
  filePath: string,
  rootPath: string | null | undefined,
): string | null {
  if (!filePath || !rootPath) return null;
  const normFile = normalizePathSlashes(filePath);
  const normRoot = normalizePathSlashes(rootPath).replace(/\/+$/, "");
  if (!normRoot) return null;
  const docsPrefix = `${normRoot}/docs/`;
  if (!normFile.startsWith(docsPrefix)) return null;
  const docName = normFile.slice(docsPrefix.length);
  return docName.endsWith(".md") && isSafeDocName(docName) ? docName : null;
}

const LINE_HASH_RE = /^#L(\d+)(?:-L?(\d+))?$/i;

export function parseLineRangeHash(hash?: string): { start: number; end: number } | null {
  if (!hash) return null;
  const match = LINE_HASH_RE.exec(hash.trim());
  if (!match) return null;
  const start = Number.parseInt(match[1], 10);
  const end = match[2] ? Number.parseInt(match[2], 10) : start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    return null;
  }
  return { start, end };
}

export function readStoredSidebarWidth(key: string, min: number): number | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= min && parsed <= 2400 ? parsed : null;
  } catch {
    return null;
  }
}

export function writeStoredSidebarWidth(key: string, value: number | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // Ignore storage quota errors
  }
}
