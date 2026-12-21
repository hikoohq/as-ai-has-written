export interface DocRefSpan {
  start: number;
  end: number;
  docName: string;
  label: string;
}

const LEFT_DISALLOWED = /[A-Za-z0-9_./\\-]/;
const RIGHT_DISALLOWED = /[A-Za-z0-9_.-]/;

export function isSafeDocName(name: string): boolean {
  if (!name || !name.toLowerCase().endsWith(".md")) return false;
  if (name === "." || name === ".." || name.includes("..")) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  if (/[\u0000-\u001f\u007f]/.test(name)) return false;
  return true;
}

export function normalizeDocName(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith("`") && value.endsWith("`") && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/^(?:\.\/)+/, "").replace(/^docs\//, "");
  return isSafeDocName(value) ? value : null;
}

function addCandidate(
  out: DocRefSpan[],
  start: number,
  end: number,
  docName: string,
  label: string,
): void {
  if (!isSafeDocName(docName) || end <= start) return;
  out.push({ start, end, docName, label });
}

function matchLiteralToken(
  text: string,
  needle: string,
  docName: string,
  out: DocRefSpan[],
  requireBoundary: boolean,
): void {
  if (!needle) return;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) break;
    const end = idx + needle.length;
    const leftOk = !requireBoundary || idx === 0 || !LEFT_DISALLOWED.test(text[idx - 1]);
    const rightOk = !requireBoundary || end >= text.length || !RIGHT_DISALLOWED.test(text[end]);
    if (leftOk && rightOk) {
      addCandidate(out, idx, end, docName, needle);
    }
    pos = idx + needle.length;
  }
}

interface CachedKnownNameEntry {
  name: string;
  docsPath: string;
  dotDocsPath: string;
  backtickDocsPath: string;
  backtickDotDocsPath: string;
  backtickName: string;
}

const knownNamesCache = new WeakMap<ReadonlySet<string>, readonly CachedKnownNameEntry[]>();

function getCachedKnownNameEntries(knownNames: ReadonlySet<string>): readonly CachedKnownNameEntry[] {
  const hit = knownNamesCache.get(knownNames);
  if (hit) return hit;
  const entries = [...knownNames]
    .filter(isSafeDocName)
    .sort((a, b) => b.length - a.length)
    .map((name) => ({
      name,
      docsPath: `docs/${name}`,
      dotDocsPath: `./docs/${name}`,
      backtickDocsPath: `\`docs/${name}\``,
      backtickDotDocsPath: `\`./docs/${name}\``,
      backtickName: `\`${name}\``,
    }));
  knownNamesCache.set(knownNames, entries);
  return entries;
}

export function findDocRefMatches(
  text: string,
  knownNames: ReadonlySet<string>,
  options: { includeBacktick?: boolean } = {},
): DocRefSpan[] {
  if (!text) return [];
  const includeBacktick = options.includeBacktick !== false;
  const candidates: DocRefSpan[] = [];

  if (includeBacktick) {
    const backtickDocsRe = /`(?:\.\/)?docs\/([^`/\r\n\\\0]+?\.md)`/gi;
    for (const match of text.matchAll(backtickDocsRe)) {
      const start = match.index ?? -1;
      const rawName = match[1]?.trim() ?? "";
      if (start >= 0 && isSafeDocName(rawName)) {
        addCandidate(candidates, start, start + match[0].length, rawName, `docs/${rawName}`);
      }
    }
  }

  const bareDocsRe =
    /(?:\.\/)?docs\/([^\s"'`<>()[\]{}（）【】「」『』《》，。、；：！？,;:!?/\\]+\.md)/gi;
  for (const match of text.matchAll(bareDocsRe)) {
    const start = match.index ?? -1;
    const rawName = match[1] ?? "";
    if (start < 0 || !isSafeDocName(rawName)) continue;
    const leftOk = start === 0 || !LEFT_DISALLOWED.test(text[start - 1]);
    const end = start + match[0].length;
    const rightOk = end >= text.length || !RIGHT_DISALLOWED.test(text[end]);
    if (leftOk && rightOk) {
      addCandidate(candidates, start, end, rawName, match[0]);
    }
  }

  if (knownNames.size > 0) {
    const entries = getCachedKnownNameEntries(knownNames);
    for (const entry of entries) {
      if (includeBacktick) {
        matchLiteralToken(text, entry.backtickDocsPath, entry.name, candidates, false);
        matchLiteralToken(text, entry.backtickDotDocsPath, entry.name, candidates, false);
      }
      matchLiteralToken(text, entry.docsPath, entry.name, candidates, true);
      matchLiteralToken(text, entry.dotDocsPath, entry.name, candidates, true);
      if (includeBacktick) {
        matchLiteralToken(text, entry.backtickName, entry.name, candidates, false);
      }
      matchLiteralToken(text, entry.name, entry.name, candidates, true);
    }
  }

  if (candidates.length === 0) return [];

  candidates.sort((a, b) => (a.start !== b.start ? a.start - b.start : b.end - a.end));
  const merged: DocRefSpan[] = [];
  let cursor = 0;
  for (const span of candidates) {
    if (span.start < cursor) continue;
    merged.push(span);
    cursor = span.end;
  }
  return merged;
}

export function extractDocRefs(text: string, knownNames: ReadonlySet<string>): string[] {
  const matches = findDocRefMatches(text, knownNames);
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const match of matches) {
    if (!seen.has(match.docName)) {
      seen.add(match.docName);
      refs.push(match.docName);
    }
  }
  return refs;
}
