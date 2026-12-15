import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildRelayContext, planRelaySync } from './relay-context.js';
import type { RelayCheckpoint, RelayEvent, RelayParticipantSession } from './relay-types.js';

const ts = new Date(0).toISOString(), identityRef = { identity: 'first' };
const user = (seq: number, text = 'question') => ({ seq, ts, type: 'user' as const, text });
const checkpoint = (throughSeq: number, summary = 'Prior decisions'): RelayCheckpoint => ({ throughSeq, summary, source: 'handoff', createdAt: ts });
const participant: RelayParticipantSession = {
  identityRef, recordId: 'previous', nativeSessionId: 'native', targetId: 'engine', lastSyncedSeq: 5, updatedAt: ts,
};

test('relay sync stops delta at checkpoint, count, character and pressure boundaries', () => {
  const delta = Array.from({ length: 16 }, (_, i) => user(i + 6, 'x'.repeat(750)));
  const metadata: RelayEvent[] = [
    { type: 'error', seq: 22, ts, message: 'not a transcript entry' },
    { type: 'handoff', seq: 23, ts, summary: 'already included once' },
  ];
  const cases = [
    { events: [], expected: 'reuse' },
    { events: metadata, expected: 'reuse' },
    { events: delta, checkpoint: checkpoint(5), expected: 'delta' },
    { events: delta, checkpoint: checkpoint(6), expected: 'rebuild' },
    { events: [...delta, user(22)], expected: 'rebuild' },
    { events: [...delta.slice(1), user(22, 'x'.repeat(751))], expected: 'rebuild' },
    { events: delta, participant: { ...participant, lastContextPercent: 80 }, expected: 'rebuild' },
    { events: [], participant: { ...participant, lastContextPercent: 80 }, expected: 'reuse' },
    { events: delta, resumeFailed: true, expected: 'fallback-full' },
    { events: [], participant: { ...participant, resumeBlocked: true }, expected: 'rebuild' },
    { events: delta, participant: { ...participant, resumeBlocked: true }, expected: 'rebuild' },
    { events: [], overrideChanged: true, expected: 'rebuild' },
    { events: delta, overrideChanged: true, expected: 'rebuild' },
  ] as const;
  for (const { expected, ...input } of cases)
    assert.equal(planRelaySync({ participant, previousSeq: 23, ...input }).syncMode, expected);
});

test('auto-checkpoint requires enough new context delivered to the outgoing participant', () => {
  for (const [count, charsPerEvent, shouldSummarize] of [
    [4, 750, false],
    [1, 9_999, false],
    [1, 10_000, true],
    [15, 300, false],
    [16, 249, false],
    [16, 250, true],
  ] as const) {
    const events = Array.from({ length: count }, (_, i) => user(i + 1, 'x'.repeat(charsPerEvent)));
    assert.deepEqual(planRelaySync({ events, previousSeq: count, coveredSeq: count }),
      { syncMode: 'full', ...(shouldSummarize && { summarizeThroughSeq: count }) });
  }

  const events = [user(1, 'x'.repeat(5_000)), user(2, 'x'.repeat(5_000)), user(3, 'x'.repeat(5_000))];
  assert.deepEqual(planRelaySync({ events, previousSeq: 2, coveredSeq: 3 }), { syncMode: 'full', summarizeThroughSeq: 2 });
  assert.deepEqual(planRelaySync({ events, previousSeq: 3, coveredSeq: 1 }), { syncMode: 'full' });
  assert.deepEqual(planRelaySync({ events, previousSeq: 2, coveredSeq: 3, checkpoint: checkpoint(1) }), { syncMode: 'full' });
});

test('context bounds checkpoint plus suffix without duplicating covered events or splitting seed seq', async () => {
  const area = { root: '', parent: '' };
  const seed: RelayEvent = { ts, seq: 2, type: 'handoff', note: 'Imported excerpt\n\n### Reader\nSeed section one\n\n### Reviewer\nSeed section two' };
  const events = [user(1, 'original covered'), seed, user(3, 'suffix question'), user(4, 'next instruction')];
  const context = await buildRelayContext(area, events, { previousSeq: 3, checkpoint: checkpoint(1) });
  assert.match(context, /Prior decisions[\s\S]*Seed section one[\s\S]*Seed section two[\s\S]*suffix question/);
  assert.doesNotMatch(context, /original covered|next instruction|近期原文参考/);
  const afterSeed = await buildRelayContext(area, events, { previousSeq: 3, checkpoint: checkpoint(2) });
  assert.doesNotMatch(afterSeed, /Seed section one|Seed section two/);
  const reference = await buildRelayContext(area, events, { previousSeq: 3, checkpoint: checkpoint(3, 'Prior\n\n### Decisions\nDetails') });
  assert.match(reference, /Prior\s+### Decisions\nDetails\s+\[近期原文参考\][\s\S]*original covered[\s\S]*suffix question/);

  const long = user(1, '前'.repeat(3_000) + '尾');
  const clipped = await buildRelayContext(area, [long]);
  assert.match(clipped, /已截断/);
  assert.doesNotMatch(clipped, /尾/);
  assert.match(long.text, /尾$/);
  assert.match(await buildRelayContext(area, [long], { delta: true }), /尾$/);
  const oversizedSeed = await buildRelayContext(area, [seed, ...Array.from({ length: 20 }, (_, i) => user(i + 3, 'x'.repeat(2_100)))],
    { checkpoint: checkpoint(1, 'y'.repeat(5_000)), maxChars: 11_000 });
  assert.ok(oversizedSeed.length <= 11_000);
  assert.match(oversizedSeed, /已截断/);
});
