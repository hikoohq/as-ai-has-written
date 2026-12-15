export interface MentionTriggerMatch { start: number; end: number; sigil: "@" | "#"; query: string; }

export function findActiveMentionTrigger(text: string, caret: number, allowHash = false): MentionTriggerMatch | null {
  if (caret <= 0 || caret > text.length) return null;
  const match = text.slice(0, caret).match(allowHash ? /(?:^|\s)([@#][^\s@#:：]*)$/ : /(?:^|\s)(@[^\s@:：]*)$/);
  if (!match) return null;
  const token = match[1];
  return { start: caret - token.length, end: caret, sigil: token[0] as "@" | "#", query: token.slice(1) };
}

export function stripMentionTrigger(text: string, range: Pick<MentionTriggerMatch, "start" | "end">): { text: string; caret: number } {
  const head = text.slice(0, range.start), tail = text.slice(range.end);
  if (!head) return { text: tail.replace(/^[ \t]+/, ""), caret: 0 };
  if (/[ \t]$/.test(head) && /^[ \t]/.test(tail)) return { text: `${head}${tail.replace(/^[ \t]+/, "")}`, caret: head.length };
  return { text: `${head}${tail}`, caret: head.length };
}

export function replaceMentionTrigger(text: string, range: Pick<MentionTriggerMatch, "start" | "end">, replacement: string): { text: string; caret: number } {
  const head = text.slice(0, range.start), tail = text.slice(range.end);
  const inserted = `${head.length > 0 && !/\s$/.test(head) ? " " : ""}${replacement} `;
  return { text: `${head}${inserted}${tail.replace(/^[ \t]+/, "")}`, caret: head.length + inserted.length };
}
