import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DESKTOP_APPROVAL_STALL_CODE, type HarnessMessagePart } from '@hikoo-core/ai-law-contracts';
import { LiveTurnTracker } from './live-turns.js';

function countStallParts(parts?: readonly HarnessMessagePart[]): number {
  if (!parts) return 0;
  return parts.filter((part) => part.type === 'notice' && part.code === DESKTOP_APPROVAL_STALL_CODE).length;
}

describe('LiveTurnTracker desktop approval stall deduplication & cleanup', () => {
  it('dedupes repeated stall notices in place, clears on progress, and never writes stall into recentNotices', () => {
    const tracker = new LiveTurnTracker();
    const sessionId = 'sec-stall-1';

    tracker.onSessionEvent({ sessionId, event: { type: 'turn-started', messageId: 'm1' } });
    assert.equal(countStallParts(tracker.snapshot(sessionId).liveTurn?.parts), 0);
    assert.equal(tracker.snapshot(sessionId).recentNotices, undefined);

    tracker.onSessionEvent({
      sessionId,
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm1', text: 'stall-1' },
    });
    assert.equal(countStallParts(tracker.snapshot(sessionId).liveTurn?.parts), 1);
    assert.equal(tracker.snapshot(sessionId).recentNotices, undefined);

    tracker.onSessionEvent({
      sessionId,
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm1', text: 'stall-2' },
    });
    const afterRepeat = tracker.snapshot(sessionId);
    assert.equal(countStallParts(afterRepeat.liveTurn?.parts), 1);
    assert.equal(afterRepeat.liveTurn?.parts[0]?.type === 'notice' ? afterRepeat.liveTurn.parts[0].text : undefined, 'stall-2');
    assert.equal(afterRepeat.recentNotices, undefined);

    tracker.onSessionEvent({ sessionId, event: { type: 'text-delta', messageId: 'm1', delta: 'OK' } });
    const afterProgress = tracker.snapshot(sessionId);
    assert.equal(countStallParts(afterProgress.liveTurn?.parts), 0);
    assert.deepEqual(afterProgress.liveTurn?.parts, [{ type: 'text', text: 'OK' }]);
    assert.equal(afterProgress.recentNotices, undefined);

    // Re-triggering stall after real progress re-inserts a single stall part; next text-delta strips and merges cleanly.
    tracker.onSessionEvent({
      sessionId,
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm1', text: 'stall-3' },
    });
    const afterRestall = tracker.snapshot(sessionId);
    assert.equal(countStallParts(afterRestall.liveTurn?.parts), 1);
    assert.equal(afterRestall.recentNotices, undefined);

    tracker.onSessionEvent({ sessionId, event: { type: 'text-delta', messageId: 'm1', delta: '!' } });
    assert.deepEqual(tracker.snapshot(sessionId).liveTurn?.parts, [{ type: 'text', text: 'OK!' }]);

    // Tool-update and reasoning-delta also strip stale stall cards.
    tracker.onSessionEvent({
      sessionId,
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm1', text: 'stall-4' },
    });
    assert.equal(countStallParts(tracker.snapshot(sessionId).liveTurn?.parts), 1);
    tracker.onSessionEvent({
      sessionId,
      event: { type: 'tool-update', messageId: 'm1', callId: 'c1', name: 'read', status: 'running' },
    });
    assert.equal(countStallParts(tracker.snapshot(sessionId).liveTurn?.parts), 0);

    tracker.onSessionEvent({
      sessionId,
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm1', text: 'stall-5' },
    });
    assert.equal(countStallParts(tracker.snapshot(sessionId).liveTurn?.parts), 1);
    tracker.onSessionEvent({ sessionId, event: { type: 'reasoning-delta', messageId: 'm1', delta: 'thinking' } });
    assert.equal(countStallParts(tracker.snapshot(sessionId).liveTurn?.parts), 0);
    assert.equal(tracker.snapshot(sessionId).recentNotices, undefined);
  });

  it('clears stall cards on turn-completed, turn-failed, session-closed and ignores foreign-turn or idle stall notices', () => {
    const tracker = new LiveTurnTracker();

    // Idle session ignores stall notices completely.
    tracker.onSessionEvent({
      sessionId: 'idle-session',
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm0', text: 'orphan' },
    });
    assert.deepEqual(tracker.snapshot('idle-session'), {});

    // Foreign messageId stall notice is ignored when another turn is active.
    tracker.onSessionEvent({ sessionId: 's-foreign', event: { type: 'turn-started', messageId: 'm-active' } });
    tracker.onSessionEvent({
      sessionId: 's-foreign',
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm-old', text: 'late' },
    });
    assert.equal(countStallParts(tracker.snapshot('s-foreign').liveTurn?.parts), 0);
    assert.equal(tracker.snapshot('s-foreign').recentNotices, undefined);

    // 1) turn-completed clears liveTurn and leaves 0 stall remnants in recentNotices.
    tracker.onSessionEvent({ sessionId: 's-complete', event: { type: 'turn-started', messageId: 'm1' } });
    tracker.onSessionEvent({
      sessionId: 's-complete',
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm1', text: 'stall' },
    });
    tracker.onSessionEvent({
      sessionId: 's-complete',
      event: {
        type: 'turn-completed',
        result: { messageId: 'm1', nativeSessionId: 'ns1', accepted: true, complete: true, text: 'done' },
      },
    });
    assert.equal(tracker.snapshot('s-complete').liveTurn, undefined);
    assert.equal(tracker.snapshot('s-complete').recentNotices, undefined);

    // 2) turn-failed clears liveTurn and keeps only the real failure notice (no stall code).
    tracker.onSessionEvent({ sessionId: 's-fail', event: { type: 'turn-started', messageId: 'm2' } });
    tracker.onSessionEvent({
      sessionId: 's-fail',
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm2', text: 'stall' },
    });
    tracker.onSessionEvent({ sessionId: 's-fail', event: { type: 'turn-failed', messageId: 'm2', error: 'boom' } });
    const failedSnap = tracker.snapshot('s-fail');
    assert.equal(failedSnap.liveTurn, undefined);
    assert.equal(
      (failedSnap.recentNotices ?? []).some((n) => n.code === DESKTOP_APPROVAL_STALL_CODE),
      false,
    );

    // 3) session-closed clears liveTurn and keeps no stall remnants.
    tracker.onSessionEvent({ sessionId: 's-closed', event: { type: 'turn-started', messageId: 'm3' } });
    tracker.onSessionEvent({
      sessionId: 's-closed',
      event: { type: 'notice', level: 'warn', code: DESKTOP_APPROVAL_STALL_CODE, messageId: 'm3', text: 'stall' },
    });
    tracker.onSessionEvent({ sessionId: 's-closed', event: { type: 'session-closed', reason: 'eof' } });
    const closedSnap = tracker.snapshot('s-closed');
    assert.equal(closedSnap.liveTurn, undefined);
    assert.equal(
      (closedSnap.recentNotices ?? []).some((n) => n.code === DESKTOP_APPROVAL_STALL_CODE),
      false,
    );
  });
});
