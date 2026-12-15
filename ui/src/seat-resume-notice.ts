export interface StatusBarSnapshot {
  readonly text: string;
  readonly error: boolean;
}

export interface NoticeSnapshot {
  readonly tone: "info" | "warn" | "error";
  readonly text: string;
}

export function clearStatusIfMatching(
  current: StatusBarSnapshot,
  expectedText: string | null | undefined,
): StatusBarSnapshot {
  if (!expectedText || current.text !== expectedText) return current;
  return { text: "", error: false };
}

export function clearNoticeIfMatching(
  current: NoticeSnapshot | null,
  expectedText: string | null | undefined,
): NoticeSnapshot | null {
  if (!current || !expectedText || current.text !== expectedText) return current;
  return null;
}

export function memberBindingKey(member: { identity?: string; harness?: string }): string {
  return member.identity ? `identity:${member.identity}` : member.harness ? `harness:${member.harness}` : "";
}

export function decideLiveContextReload(p: {
  prevSessionId?: string; nextSessionId?: string; prevBindingKey: string; nextBindingKey: string;
  hasSnapshot: boolean; snapshotHasSession: boolean;
}): { reload: false } | { reload: true; clearLiveTurn: boolean; note?: string } {
  if (p.prevBindingKey !== p.nextBindingKey) return { reload: true, clearLiveTurn: true, note: "成员身份已更新，已同步最新上下文。" };
  if (p.prevSessionId && p.nextSessionId && p.prevSessionId !== p.nextSessionId) return { reload: true, clearLiveTurn: true, note: "会话已重连，已同步最新上下文。" };
  if (p.prevSessionId && !p.nextSessionId) return { reload: true, clearLiveTurn: true };
  if (!p.prevSessionId && p.nextSessionId && p.hasSnapshot && !p.snapshotHasSession) return { reload: true, clearLiveTurn: false };
  return { reload: false };
}
