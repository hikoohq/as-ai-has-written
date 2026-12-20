export interface TopMentionBadge {
  kind: "member" | "secretary";
  key: string;
  id: string;
  label: string;
  title: string;
}

export interface InlineMentionTarget {
  token: string;
  label: string;
  title: string;
  isSecretary: boolean;
}

export interface InlineMentionSpan {
  start: number;
  end: number;
  token: string;
  label: string;
  title: string;
  isSecretary: boolean;
}

const EMPTY_TOP_BADGES: readonly TopMentionBadge[] = [];
const EMPTY_INLINE_TARGETS: readonly InlineMentionTarget[] = [];

const MENTION_TOKEN_RE = /^@(secretary(?::[A-Za-z0-9_-]+)?|[A-Za-z0-9_-]+)/;
const MENTION_LEFT_DISALLOWED = /[A-Za-z0-9_.+\-/\\@]/;
const MENTION_RIGHT_DISALLOWED = /[A-Za-z0-9_\-/\\]/;
const MENTION_DOT_FOLLOW_DISALLOWED = /[A-Za-z0-9_]/;
const SECRETARY_COLON_FOLLOW_DISALLOWED = /[A-Za-z0-9_-]/;

export function buildTopMentionBadges(params: {
  isSystem: boolean;
  hasParts: boolean;
  mentions?: readonly string[];
  secretaryMentions?: readonly string[];
  memberNames: ReadonlyMap<string, string>;
  secretaryNames?: ReadonlyMap<string, string>;
  secretaryFallback: string;
}): readonly TopMentionBadge[] {
  const {
    isSystem,
    hasParts,
    mentions,
    secretaryMentions,
    memberNames,
    secretaryNames,
    secretaryFallback,
  } = params;
  if (isSystem) return EMPTY_TOP_BADGES;

  const items: TopMentionBadge[] = [];

  if (!hasParts && mentions?.length) {
    const seenMembers = new Set<string>();
    for (const id of mentions) {
      if (!id || seenMembers.has(id)) continue;
      seenMembers.add(id);
      const label = memberNames.get(id)?.trim() || id;
      items.push({
        kind: "member",
        key: `m:${id}`,
        id,
        label,
        title: `@${id}`,
      });
    }
  }

  if (secretaryMentions?.length) {
    const seenSecretaries = new Set<string>();
    for (const secId of secretaryMentions) {
      if (!secId || seenSecretaries.has(secId)) continue;
      seenSecretaries.add(secId);
      const label = secretaryNames?.get(secId)?.trim() || secretaryFallback;
      items.push({
        kind: "secretary",
        key: `s:${secId}`,
        id: secId,
        label,
        title: label === secId ? `@secretary:${secId}` : `@${label} (@secretary:${secId})`,
      });
    }
  }

  return items.length > 0 ? items : EMPTY_TOP_BADGES;
}

export function buildInlineMentionTargets(params: {
  memberNames: ReadonlyMap<string, string>;
  secretaryNames?: ReadonlyMap<string, string>;
  primarySecretaryId?: string;
  coSecretaryIds?: readonly string[];
  secretaryFallback: string;
}): readonly InlineMentionTarget[] {
  const {
    memberNames,
    secretaryNames,
    primarySecretaryId,
    coSecretaryIds,
    secretaryFallback,
  } = params;
  const seenTokens = new Set<string>();
  const targets: InlineMentionTarget[] = [];

  const pushTarget = (target: InlineMentionTarget) => {
    if (!target.token || seenTokens.has(target.token)) return;
    seenTokens.add(target.token);
    targets.push(target);
  };

  const primary = primarySecretaryId?.trim() ?? "";
  if (primary) {
    const label = secretaryNames?.get(primary)?.trim() || secretaryFallback;
    pushTarget({
      token: `secretary:${primary}`,
      label,
      title: `@secretary:${primary}`,
      isSecretary: true,
    });
    pushTarget({
      token: "secretary",
      label,
      title: "@secretary",
      isSecretary: true,
    });
  }

  if (coSecretaryIds?.length) {
    for (const rawId of coSecretaryIds) {
      const coId = rawId.trim();
      if (!coId) continue;
      const label = secretaryNames?.get(coId)?.trim() || secretaryFallback;
      pushTarget({
        token: `secretary:${coId}`,
        label,
        title: `@secretary:${coId}`,
        isSecretary: true,
      });
    }
  }

  for (const [id, rawName] of memberNames) {
    if (!id) continue;
    const label = rawName.trim() || id;
    pushTarget({
      token: id,
      label,
      title: `@${id}`,
      isSecretary: false,
    });
  }

  if (targets.length === 0) return EMPTY_INLINE_TARGETS;
  targets.sort((a, b) => b.token.length - a.token.length);
  return targets;
}

function isCoveredPrefixToken(
  token: string,
  mentionSet: ReadonlySet<string>,
  secretarySet: ReadonlySet<string>,
): boolean {
  if (token === "secretary") {
    return secretarySet.size > 0;
  }
  if (token.startsWith("secretary:")) {
    const secId = token.slice("secretary:".length);
    return secId.length > 0 && secretarySet.has(secId);
  }
  return mentionSet.has(token);
}

function isBarePrefixTokenBoundaryOk(text: string, end: number, token: string): boolean {
  if (end >= text.length) return true;
  const ch = text[end]!;
  if (token === "secretary" && ch === ":" && end + 1 < text.length && SECRETARY_COLON_FOLLOW_DISALLOWED.test(text[end + 1]!)) {
    return false;
  }
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === ":" ||
    ch === "：" ||
    ch === "," ||
    ch === "，" ||
    ch === "、"
  );
}

function parseLeadingMentionPrefix(text: string): { tokens: string[]; end: number } | null {
  let idx = 0;
  while (idx < text.length && (text[idx] === " " || text[idx] === "\t")) idx++;
  if (idx >= text.length) return null;

  if (text[idx] === "[" || text[idx] === "【") {
    const tokens: string[] = [];
    let cursor = idx;
    let prevEnd = -1;

    while (cursor < text.length && (text[cursor] === "[" || text[cursor] === "【")) {
      const open = text[cursor]!;
      const close = open === "[" ? "]" : "】";
      let p = cursor + 1;
      while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
      const blockTokens: string[] = [];
      let closed = false;

      while (p < text.length) {
        const match = MENTION_TOKEN_RE.exec(text.slice(p));
        if (!match) break;
        blockTokens.push(match[1]!);
        p += match[0].length;

        const beforeWs = p;
        while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
        if (text[p] === close) {
          p += 1;
          closed = true;
          break;
        }
        if (p < text.length && /[,，、/;；]/.test(text[p]!)) {
          p += 1;
          while (p < text.length && (text[p] === " " || text[p] === "\t")) p++;
          continue;
        }
        if (p > beforeWs && text[p] === "@") {
          continue;
        }
        break;
      }

      if (!closed || blockTokens.length === 0) {
        if (tokens.length === 0) return null;
        if (cursor === prevEnd && open === "[") return null;
        break;
      }
      if (open === "[" && text[p] === "(") {
        if (tokens.length > 0 && cursor > prevEnd) break;
        return null;
      }

      tokens.push(...blockTokens);
      prevEnd = p;

      let next = p;
      while (next < text.length && (text[next] === " " || text[next] === "\t")) next++;
      if (next < text.length && (text[next] === "[" || text[next] === "【")) {
        cursor = next;
        continue;
      }
      break;
    }

    if (tokens.length === 0 || prevEnd < 0) return null;
    let end = prevEnd;
    if (end < text.length && /[:：,，]/.test(text[end]!)) {
      end += 1;
    }
    while (end < text.length && (text[end] === " " || text[end] === "\t")) end++;
    if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
    else if (text[end] === "\n") end += 1;
    return { tokens, end };
  }

  if (text[idx] === "@") {
    const tokens: string[] = [];
    let p = idx;
    let lastTokenEnd = idx;

    while (p < text.length && text[p] === "@") {
      const match = MENTION_TOKEN_RE.exec(text.slice(p));
      if (!match) break;
      const token = match[1]!;
      const tokenEnd = p + match[0].length;
      if (!isBarePrefixTokenBoundaryOk(text, tokenEnd, token)) {
        if (tokens.length === 0) return null;
        break;
      }
      tokens.push(token);
      lastTokenEnd = tokenEnd;

      let next = tokenEnd;
      const beforeWs = next;
      while (next < text.length && (text[next] === " " || text[next] === "\t")) next++;
      if (next < text.length && /[,，、]/.test(text[next]!)) {
        let afterSep = next + 1;
        while (afterSep < text.length && (text[afterSep] === " " || text[afterSep] === "\t")) afterSep++;
        if (afterSep < text.length && text[afterSep] === "@") {
          p = afterSep;
          continue;
        }
        break;
      }
      if (next > beforeWs && next < text.length && text[next] === "@") {
        p = next;
        continue;
      }
      break;
    }

    if (tokens.length === 0) return null;

    let end = lastTokenEnd;
    if (end < text.length && /[:：,，]/.test(text[end]!)) {
      end += 1;
      while (end < text.length && (text[end] === " " || text[end] === "\t")) end++;
      if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
      else if (text[end] === "\n") end += 1;
    } else {
      const wsStart = end;
      while (end < text.length && (text[end] === " " || text[end] === "\t")) end++;
      if (text[end] === "\r" && text[end + 1] === "\n") {
        end += 2;
      } else if (text[end] === "\n") {
        end += 1;
      } else if (end === wsStart) {
        return null;
      }
    }
    return { tokens, end };
  }

  return null;
}

export function stripLeadingMentionPrefix(
  text: string,
  mentions?: readonly string[],
  secretaryMentions?: readonly string[],
): string {
  if (!text) return text;
  const hasMembers = Boolean(mentions?.length);
  const hasSecretaries = Boolean(secretaryMentions?.length);
  if (!hasMembers && !hasSecretaries) return text;

  const parsed = parseLeadingMentionPrefix(text);
  if (!parsed) return text;

  const mentionSet = new Set(mentions ?? []);
  const secretarySet = new Set(secretaryMentions ?? []);
  for (const token of parsed.tokens) {
    if (!isCoveredPrefixToken(token, mentionSet, secretarySet)) {
      return text;
    }
  }

  const stripped = text.slice(parsed.end);
  return stripped.trim().length > 0 ? stripped : text;
}

function isMentionRightBoundaryOk(text: string, end: number, token: string): boolean {
  if (end >= text.length) return true;
  const next = text[end]!;
  // Allow slash-delimited parallel mentions like `@judge-a/@judge-b` without matching package paths like `@scope/pkg`.
  if (next === "/" && end + 1 < text.length && text[end + 1] === "@") {
    return true;
  }
  if (MENTION_RIGHT_DISALLOWED.test(next)) return false;
  if (next === "." && end + 1 < text.length && MENTION_DOT_FOLLOW_DISALLOWED.test(text[end + 1]!)) {
    return false;
  }
  if (token === "secretary" && next === ":" && end + 1 < text.length && SECRETARY_COLON_FOLLOW_DISALLOWED.test(text[end + 1]!)) {
    return false;
  }
  return true;
}

export function findInlineMentionMatches(
  text: string,
  targets: readonly InlineMentionTarget[],
  rangeStart = 0,
  rangeEnd = text.length,
): InlineMentionSpan[] {
  if (!text || targets.length === 0 || rangeEnd <= rangeStart) return [];
  const matches: InlineMentionSpan[] = [];
  let pos = rangeStart;

  while (pos < rangeEnd) {
    const atIdx = text.indexOf("@", pos);
    if (atIdx === -1 || atIdx >= rangeEnd) break;

    if (atIdx > 0 && MENTION_LEFT_DISALLOWED.test(text[atIdx - 1]!)) {
      // Allow `@judge-b` immediately following `@judge-a/` (slash-joined parallel mentions).
      const prevMatch = matches.at(-1);
      const isSlashJoined = text[atIdx - 1] === "/" && prevMatch !== undefined && prevMatch.end === atIdx - 1;
      if (!isSlashJoined) {
        pos = atIdx + 1;
        continue;
      }
    }

    const tokenStart = atIdx + 1;
    let hit: InlineMentionTarget | null = null;
    for (const target of targets) {
      const end = tokenStart + target.token.length;
      if (end > rangeEnd) continue;
      if (!text.startsWith(target.token, tokenStart)) continue;
      if (!isMentionRightBoundaryOk(text, end, target.token)) continue;
      hit = target;
      break;
    }

    if (hit) {
      const end = tokenStart + hit.token.length;
      matches.push({
        start: atIdx,
        end,
        token: hit.token,
        label: hit.label,
        title: hit.title,
        isSecretary: hit.isSecretary,
      });
      pos = end;
    } else {
      pos = atIdx + 1;
    }
  }

  return matches;
}

const BACKTICK_MENTION_DELIM_RE = /^[\s/,，、;；]+$/;

/**
 * Checks whether an inline backtick payload consists exclusively of one or more known `@mentions`
 * separated only by whitespace or delimiters (e.g. `` `@backend` `` or `` `@judge-a/@judge-b` ``).
 * Code snippets like `` `git @backend` `` return `null` so code stays untouched.
 */
function matchPureMentionBacktickInner(
  inner: string,
  targets: readonly InlineMentionTarget[],
): InlineMentionSpan[] | null {
  const trimmed = inner.trim();
  if (!trimmed.startsWith("@")) return null;
  const spans = findInlineMentionMatches(trimmed, targets, 0, trimmed.length);
  if (spans.length === 0) return null;
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      const gap = trimmed.slice(cursor, span.start);
      if (!BACKTICK_MENTION_DELIM_RE.test(gap)) return null;
    }
    cursor = span.end;
  }
  if (cursor < trimmed.length) return null;
  return spans;
}

/**
 * Transforms inline code spans that ONLY wrap known `@member` / `@a/@b` mentions in Markdown
 * (outside fenced code blocks) into plain `@member` tokens so `MarkdownContent`'s `appendText`
 * renders them as unified Chinese display-name mention badges. Real code spans remain intact.
 */
export function normalizeBacktickMentionsInMarkdown(
  markdown: string,
  targets: readonly InlineMentionTarget[],
): string {
  if (!markdown || targets.length === 0 || !markdown.includes("`") || !markdown.includes("@")) {
    return markdown;
  }
  const lines = markdown.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let changed = false;

  const outLines = lines.map((line) => {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as "`" | "~";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
        fenceChar = null;
        fenceLen = 0;
      }
      return line;
    }
    if (fenceChar || !line.includes("`") || !line.includes("@")) return line;

    // Replace single-backtick inline spans whose content is purely known `@mention` token(s).
    let out = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        out += line[i];
        i += 1;
        continue;
      }
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
      const tickCount = tickEnd - i;
      const closeIdx = line.indexOf("`".repeat(tickCount), tickEnd);
      if (closeIdx === -1) {
        out += line.slice(i);
        break;
      }
      const inner = line.slice(tickEnd, closeIdx);
      if (tickCount === 1 && matchPureMentionBacktickInner(inner, targets)) {
        out += inner.trim();
        changed = true;
      } else {
        out += line.slice(i, closeIdx + tickCount);
      }
      i = closeIdx + tickCount;
    }
    return out;
  });

  return changed ? outLines.join("\n") : markdown;
}

function translatePlainMentionSegment(
  segment: string,
  targets: readonly InlineMentionTarget[],
): string {
  if (!segment || !segment.includes("@")) return segment;
  const matches = findInlineMentionMatches(segment, targets, 0, segment.length);
  if (matches.length === 0) return segment;
  let out = "";
  let cursor = 0;
  for (const span of matches) {
    if (span.start > cursor) out += segment.slice(cursor, span.start);
    out += `@${span.label}`;
    cursor = span.end;
  }
  if (cursor < segment.length) out += segment.slice(cursor);
  return out;
}

/**
 * Single unified mention display translator for plain-text and preview contexts (reply previews,
 * quote previews, approval summaries, progress updates). Translates plain `@id`, slash-joined
 * `@a/@b`, and mention-only backticks `` `@id` `` into `@DisplayName` while keeping real inline
 * code spans (e.g. `` `git @worker --stat` ``), fenced code blocks, paths, and emails intact.
 */
export function formatMentionsToDisplayNames(
  text: string,
  targets: readonly InlineMentionTarget[],
): string {
  if (!text || targets.length === 0 || !text.includes("@")) return text;
  const lines = text.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  const outLines = lines.map((line) => {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as "`" | "~";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
        fenceChar = null;
        fenceLen = 0;
      }
      return line;
    }
    if (fenceChar || !line.includes("@")) return line;
    if (!line.includes("`")) {
      return translatePlainMentionSegment(line, targets);
    }

    let out = "";
    let plainStart = 0;
    let i = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        i += 1;
        continue;
      }
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
      const tickCount = tickEnd - i;
      const closeIdx = line.indexOf("`".repeat(tickCount), tickEnd);
      if (closeIdx === -1) {
        break;
      }
      if (i > plainStart) {
        out += translatePlainMentionSegment(line.slice(plainStart, i), targets);
      }
      const inner = line.slice(tickEnd, closeIdx);
      if (tickCount === 1 && matchPureMentionBacktickInner(inner, targets)) {
        out += translatePlainMentionSegment(inner.trim(), targets);
      } else {
        out += line.slice(i, closeIdx + tickCount);
      }
      i = closeIdx + tickCount;
      plainStart = i;
    }
    if (plainStart < line.length) {
      out += translatePlainMentionSegment(line.slice(plainStart), targets);
    }
    return out;
  });

  return outLines.join("\n");
}
