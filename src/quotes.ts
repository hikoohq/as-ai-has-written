import type { ChannelAttachmentKind } from '@hikoo-core/ai-law-contracts';
import { nonEmptyStringSchema, z } from '@hikoo-core/ai-tide-core';

export const messageQuotesSchema = z.array(z.object({
  messageId: nonEmptyStringSchema.max(128),
  seq: z.number().int().min(1).optional(),
  author: z.string().max(120).optional(),
  excerpt: nonEmptyStringSchema.max(2000),
  note: z.string().trim().max(1000).transform(note => note || undefined).optional(),
  prefix: z.string().max(32).optional(),
  suffix: z.string().max(32).optional(),
  whole: z.boolean().optional(),
})).min(1).max(20);

export type MessageQuote = z.infer<typeof messageQuotesSchema>[number];

export function hasQuoteNotes(quotes?: readonly MessageQuote[]): boolean {
  return quotes?.some(quote => Boolean(quote.note?.trim())) ?? false;
}

export function quoteFallbackText(quotes?: readonly MessageQuote[]): string {
  return quotes?.map(quote => quote.note?.trim()).filter(Boolean).join('\n\n') ?? '';
}

export function chatBody(text?: string, quotes?: MessageQuote[], imageCount = 0, media?: readonly { kind: ChannelAttachmentKind }[]) {
  if (text?.trim()) return { text };
  const count = imageCount + (media?.length ?? 0);
  if (count && !hasQuoteNotes(quotes)) {
    const kinds = new Set(media?.map(item => item.kind));
    if (imageCount) kinds.add('image');
    const kind = kinds.size === 1 ? kinds.values().next().value : undefined;
    const summary = kind === 'image' ? `图片 ×${count}` : kind === 'file' ? `文件 ×${count}`
      : kind === 'audio' && count === 1 ? '语音' : `附件 ×${count}`;
    return { text: `[${summary}]`, xAttachmentOnly: true as const };
  }
  return { text: quoteFallbackText(quotes), xQuoteOnly: true as const };
}

export function formatQuotesForPrompt(quotes: readonly MessageQuote[]): string {
  const entries = quotes.map(({ author, seq, excerpt, note }, index) => {
    const source = (author?.trim() || '未知作者') + (seq === undefined ? '' : `(#${seq})`);
    const quoted = excerpt.split(/\r?\n/).map(line => `> ${line}`).join('\n');
    const annotation = note?.trim();
    return `${index + 1}. 来自 ${source}：\n${quoted}${annotation ? `\n   批注：${annotation}` : ''}`;
  });
  return ['[引用与批注]', ...entries].join('\n');
}

export function composePromptWithQuotes(text: string, quotes?: readonly MessageQuote[], xQuoteOnly?: boolean): string {
  if (!quotes?.length) return text;
  const block = formatQuotesForPrompt(quotes);
  return xQuoteOnly === true ? block : `${block}\n\n${text}`;
}
