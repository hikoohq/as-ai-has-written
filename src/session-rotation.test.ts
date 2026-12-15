import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Members } from './members.js';
import { privateHandoffSummary, type CancelHandoff } from './session-rotation.js';
import { deferred } from '../testing/groups.js';

test('private handoff waits five minutes before interrupting and using recent history', async t => {
  const late = deferred(), cancellations = new Set<CancelHandoff>();
  const calls = t.mock.fn(async (method: string) => {
    if (method === 'harness.send') return late.promise;
    if (method === 'harness.history') return { messages: [
      { role: 'user', parts: [{ type: 'text', text: 'Keep the existing decision' }] },
    ] };
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const summary = privateHandoffSummary({ call: calls as Members['call'] }, 'old', undefined, { cancellations });
  t.mock.timers.tick(299_999);
  assert.deepEqual(calls.mock.calls.map(c => c.arguments[0]), ['harness.send']);
  t.mock.timers.tick(1);
  assert.match(await summary, /Keep the existing decision/u);
  assert.deepEqual(calls.mock.calls.map(c => c.arguments[0]), ['harness.send', 'harness.interrupt', 'harness.history']);
  assert.equal(cancellations.size, 0);
  late.resolve();
});

test('completed or failed private handoffs unregister cancellation and clear their timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const accept of [true, false]) {
    const cancellations = new Set<CancelHandoff>();
    const calls = t.mock.fn(async (method: string) => {
      if (method === 'harness.send') {
        if (!accept) throw new Error('Summary unavailable');
        return { accepted: true, complete: true, text: 'Model summary' };
      }
    });
    const result = await privateHandoffSummary({ call: calls as Members['call'] }, 'old', undefined, {
      cancellations, fallback: async () => 'Local summary',
    });
    assert.equal(result, accept ? 'Model summary' : 'Local summary');
    assert.equal(cancellations.size, 0);
    t.mock.timers.tick(300_000);
    assert.ok(!calls.mock.calls.some(c => c.arguments[0] === 'harness.interrupt'));
  }
});

test('cancelling at the summary deadline skips the history fallback', async t => {
  const late = deferred(), cancellations = new Set<CancelHandoff>();
  const calls = t.mock.fn(async (method: string) => {
    if (method === 'harness.send') return late.promise;
    if (method === 'harness.interrupt') for (const cancel of cancellations) cancel();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cancelled = assert.rejects(privateHandoffSummary({ call: calls as Members['call'] }, 'old', undefined, { cancellations }),
    { code: 'FAILED_PRECONDITION' });
  t.mock.timers.tick(300_000);
  await cancelled;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls.mock.calls.map(c => c.arguments[0]), ['harness.send', 'harness.interrupt']);
  assert.equal(cancellations.size, 0);
  late.resolve();
});
