import type { SessionLiveTurn } from "@hikoo-core/ai-weaver-ui/react";
import type { ChatMessage } from "./types.js";

export interface AnchoredSequencedMessage {
  seq: number;
  anchorSeq?: number;
}

export interface SequencedItemInfo {
  maxSeq: number;
  /** Optional persisted anchorSeq when an assistant reply belongs to an earlier trigger seq. */
  anchorSeq?: number;
  ids?: readonly string[];
}

function effectiveAnchorSeq(seq: number, anchorSeq: number | undefined, minWindowSeq: number): number {
  if (
    typeof anchorSeq === "number" &&
    Number.isFinite(anchorSeq) &&
    anchorSeq < seq &&
    anchorSeq >= minWindowSeq
  ) {
    return anchorSeq;
  }
  return seq;
}

/**
 * Orders sequenced messages (Secretary chat / Relay thread) so anchored events (`handoff` / `assistant`)
 * carrying a persisted `anchorSeq` stay anchored right below their triggering message even after user
 * interjections and page reloads, while keeping physical `seq` strictly monotonic for cursors and
 * pagination. When `anchorSeq` lies before the currently loaded page window, falls back to physical `seq`.
 *
 * `roleRank` maps each item to its ordering tier within the same anchor (`0` = user/other, `1` = handoff,
 * `2` = assistant; passing a boolean predicate treats `true` as `2` and `false` as `0`).
 */
export function sortSequencedChatByAnchor<T extends AnchoredSequencedMessage>(
  items: readonly T[],
  roleRank: (item: T) => boolean | number,
): T[] {
  if (items.length <= 1) return items.slice();
  let minWindowSeq = Infinity;
  let hasAnchored = false;
  for (const item of items) {
    if (item.seq < minWindowSeq) minWindowSeq = item.seq;
    if (typeof item.anchorSeq === "number" && Number.isFinite(item.anchorSeq) && item.anchorSeq < item.seq) {
      hasAnchored = true;
    }
  }
  if (!hasAnchored) return items.slice();
  const resolveRank = (item: T): number => {
    const r = roleRank(item);
    return typeof r === "boolean" ? (r ? 2 : 0) : r;
  };
  return items.slice().sort((a, b) => {
    const aRank = resolveRank(a);
    const bRank = resolveRank(b);
    const aAnchor = aRank > 0 ? effectiveAnchorSeq(a.seq, a.anchorSeq, minWindowSeq) : a.seq;
    const bAnchor = bRank > 0 ? effectiveAnchorSeq(b.seq, b.anchorSeq, minWindowSeq) : b.seq;
    if (aAnchor !== bAnchor) return aAnchor - bAnchor;
    if (aRank !== bRank) return aRank - bRank;
    return a.seq - b.seq;
  });
}

/**
 * Resolves the insertion index for an active `liveTurn` inside a sequenced message list.
 * Uses the same effective-anchor ordering as `sortSequencedChatByAnchor` so streaming, persisted,
 * and reloaded timelines produce the exact same order across back-to-back interjections.
 * When `anchorSeq` falls outside (before) the currently loaded page window, appends at `items.length`
 * so streaming matches persisted fallback order without jumping from top to bottom on completion.
 */
export function resolveSequencedLiveTurnIndex<T>(
  items: readonly T[],
  liveTurn: SessionLiveTurn | null | undefined,
  getInfo: (item: T) => SequencedItemInfo,
): number {
  if (!liveTurn) return -1;
  if (typeof liveTurn.anchorSeq === "number" && Number.isFinite(liveTurn.anchorSeq)) {
    if (items.length === 0) return 0;
    let minWindowSeq = Infinity;
    for (const item of items) {
      const s = getInfo(item).maxSeq;
      if (s < minWindowSeq) minWindowSeq = s;
    }
    if (liveTurn.anchorSeq < minWindowSeq) {
      return items.length;
    }
    let lastAtOrBefore = -1;
    for (let i = 0; i < items.length; i += 1) {
      const info = getInfo(items[i]);
      const eff = effectiveAnchorSeq(info.maxSeq, info.anchorSeq, minWindowSeq);
      if (eff <= liveTurn.anchorSeq) {
        lastAtOrBefore = i;
      }
    }
    return lastAtOrBefore + 1;
  }
  const anchorId =
    liveTurn.anchorMessageId?.trim() ||
    (liveTurn.messageId && liveTurn.messageId !== "pending" ? liveTurn.messageId : "");
  if (anchorId) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const info = getInfo(items[i]);
      if (info.ids && info.ids.includes(anchorId)) {
        let insertAt = i + 1;
        while (insertAt < items.length && getInfo(items[insertAt]).anchorSeq === info.maxSeq) {
          insertAt += 1;
        }
        return insertAt;
      }
    }
  }
  return items.length;
}

/**
 * Composes full raw Markdown text for a group chat message, preserving preamble, original whitespace
 * (indented code blocks / trailing hard line breaks), and every `@target` segment when `msg.parts` is present.
 */
export function composeGroupMessageMarkdown(
  msg: Pick<ChatMessage, "text" | "preamble" | "parts">,
  memberNames?: ReadonlyMap<string, string>,
): string {
  if (!msg.parts || msg.parts.length === 0) return msg.text;
  const sections: string[] = [];
  if (typeof msg.preamble === "string" && msg.preamble.trim().length > 0) {
    sections.push(msg.preamble);
  }
  for (const part of msg.parts) {
    const targets = Array.from(new Set(part.to))
      .map((memberId) => `@${memberNames?.get(memberId)?.trim() || memberId}`)
      .join(" ");
    const hasBody = part.text.trim().length > 0;
    const block = [targets, hasBody ? part.text : ""].filter(Boolean).join("\n");
    if (block) sections.push(block);
  }
  return sections.join("\n\n") || msg.text;
}
