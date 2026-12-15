import { memberDisplayName, type GroupMember, type IdentityOption, type MessagePart } from "./types.js";

export interface ParsedComposerParts {
  preamble?: string;
  parts: MessagePart[];
  recipientIds: string[];
}

const isInlineSpace = (ch: string | undefined): boolean =>
  ch !== undefined && ch !== "\n" && ch !== "\r" && /\s/.test(ch);

function trimBlankEdgeLines(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  return lines.slice(start, end).join("\n");
}

export function parseComposerParts(
  raw: string,
  members: readonly GroupMember[],
  identities?: readonly IdentityOption[],
): ParsedComposerParts | null {
  if (!raw.includes("@") || members.length === 0) return null;
  const candidates: Array<{ token: string; id: string; isId: boolean }> = [];
  for (const m of members) {
    const idLower = m.id.toLowerCase();
    candidates.push({ token: idLower, id: m.id, isId: true });
    const displayLower = memberDisplayName(m, identities).trim().toLowerCase();
    if (displayLower && displayLower !== idLower) {
      candidates.push({ token: displayLower, id: m.id, isId: false });
    }
    const nameLower = m.name.trim().toLowerCase();
    if (nameLower && nameLower !== idLower && nameLower !== displayLower) {
      candidates.push({ token: nameLower, id: m.id, isId: false });
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length || (a.isId === b.isId ? 0 : a.isId ? -1 : 1));

  const matchHeader = (line: string): { to: string[]; rest: string } | null => {
    let idx = 0;
    while (idx < line.length && isInlineSpace(line[idx])) idx++;
    if (line[idx] !== "@") return null;
    const lower = line.toLowerCase();
    const to: string[] = [];
    while (line[idx] === "@") {
      const afterAt = idx + 1;
      const hit = candidates.find(({ token }) => {
        if (!lower.startsWith(token, afterAt)) return false;
        const end = afterAt + token.length;
        return end === line.length || isInlineSpace(line[end]) || line[end] === ":" || line[end] === "：";
      });
      if (!hit) break;
      if (!to.includes(hit.id)) to.push(hit.id);
      idx = afterAt + hit.token.length;
      const beforeWs = idx;
      while (idx < line.length && isInlineSpace(line[idx])) idx++;
      if (line[idx] === "@") continue;
      if (line[idx] === ":" || line[idx] === "：") {
        idx++;
        while (idx < line.length && isInlineSpace(line[idx])) idx++;
        return { to, rest: line.slice(idx) };
      }
      if (idx > beforeWs || idx === line.length) return { to, rest: line.slice(idx) };
      break;
    }
    return to.length > 0 ? { to, rest: line.slice(idx) } : null;
  };

  const preambleLines: string[] = [];
  const segments: Array<{ to: string[]; lines: string[] }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const header = matchHeader(line);
    if (header) {
      segments.push({ to: header.to, lines: header.rest ? [header.rest] : [] });
    } else if (segments.length > 0) {
      segments[segments.length - 1]!.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }

  const parts: MessagePart[] = [];
  const recipientIds: string[] = [];
  for (const seg of segments) {
    const body = trimBlankEdgeLines(seg.lines);
    if (!body.trim()) continue;
    parts.push({ to: seg.to, text: body });
    for (const memberId of seg.to) if (!recipientIds.includes(memberId)) recipientIds.push(memberId);
  }
  if (parts.length < 2) return null;
  const preamble = trimBlankEdgeLines(preambleLines);
  return { ...(preamble.trim() ? { preamble } : {}), parts, recipientIds };
}
