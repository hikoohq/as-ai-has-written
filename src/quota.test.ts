import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, type HarnessAccountsListResult, type QuotaGetResult, type QuotaListResult,
  type QuotaScopeRef, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { createEventBus } from '@hikoo-core/ai-tide-core/plugin';
import { deferred, fixtureHost } from '../testing/groups.js';
import { PLUGIN_ID } from './contract.js';
import { GatewayQuota } from './quota.js';

function quotaFixture(t: TestContext, call: Parameters<typeof fixtureHost>[0] = () => undefined) {
  const listeners = new Map<string, (payload: unknown) => void>();
  const notices: unknown[] = [];
  const host = fixtureHost(call, {
    onEvent(topic, listener) { listeners.set(topic, listener); return () => { listeners.delete(topic); }; },
    emitEvent(topic, payload) { if (topic === `${PLUGIN_ID}.quota.changed`) notices.push(payload); },
  });
  const resume = t.mock.fn(() => {});
  const quota = new GatewayQuota(host, createEventBus(host, PLUGIN_ID), resume);
  t.after(() => quota.dispose());
  const emit = ({ scope, id, bucket }: QuotaScopeRef, snapshot: UnifiedQuotaSnapshot | null) =>
    listeners.get(CORE_QUOTA_CHANGED_EVENT)?.({ scope, scopeId: id, ...(bucket && { bucket }), snapshot });
  const report = ({ scope, id, bucket }: QuotaScopeRef, remaining = 42): UnifiedQuotaSnapshot => ({
    scope, scopeId: id, ...(bucket && { bucket }), remaining, state: 'ok', source: 'adapter-query', checkedAt: new Date().toISOString(),
  });
  return { quota, notices, resume, emit, report };
}

test('CA-05 a core clear event removes only the requested quota bucket or the entire scope', t => {
  const { quota, notices, resume, emit, report } = quotaFixture(t);
  const harness = { scope: 'harness', id: 'work' } as const;
  const gemini = { ...harness, bucket: 'gemini' }, claude = { ...harness, bucket: 'claude' };
  const account = { scope: 'account', id: harness.id } as const;
  const other = { ...harness, id: 'work-extra' };
  for (const ref of [harness, gemini, claude, account, other]) emit(ref, report(ref, ref === gemini ? 8 : 42));
  emit(claude, { ...report(claude), state: 'exhausted', remaining: 0 });
  notices.length = 0;

  emit(gemini, null);
  assert.equal(quota.getScope(gemini)?.remaining, 42, 'the shared snapshot remains available after the bucket is cleared');
  assert.equal(quota.isScopeExhausted(claude), true);
  assert.deepEqual(notices, [{ scope: 'harness', scopeId: 'work', bucket: 'gemini', snapshot: null }]);
  assert.equal(resume.mock.callCount(), 0);

  emit(harness, null);
  assert.deepEqual([quota.getScope(harness), quota.getScope(gemini), quota.getScope(claude)], [undefined, undefined, undefined]);
  assert.equal(quota.getScope(account)?.remaining, 42);
  assert.equal(quota.getScope(other)?.remaining, 42);
  assert.deepEqual(notices.at(-1), { scope: 'harness', scopeId: 'work', snapshot: null });
  assert.equal(resume.mock.callCount(), 1);
});

test('CA-05 a late quota list and refresh cannot refill a cleared scope', { timeout: 5000 }, async t => {
  const listing = deferred<QuotaListResult>(), refreshing = deferred<QuotaGetResult>();
  const listStarted = deferred(), refreshStarted = deferred();
  const { quota, emit, report } = quotaFixture(t, method => {
    if (method === 'quota.list') { listStarted.resolve(); return listing.promise; }
    if (method === 'quota.refresh') { refreshStarted.resolve(); return refreshing.promise; }
  });
  const scope = { scope: 'harness', id: 'work' } as const;
  const previouslyUnknown = { ...scope, bucket: 'claude' };
  const another = { ...scope, id: 'another' };
  const old = report(scope, 81);
  emit(scope, old);
  const list = quota.syncAll();
  const reading = quota.refreshScopes([scope]);
  await Promise.all([listStarted.promise, refreshStarted.promise]);
  emit(scope, null);
  listing.resolve({ items: [old, report(previouslyUnknown, 92), report(another, 57)] });
  await list;
  assert.deepEqual([quota.getScope(scope), quota.getScope(previouslyUnknown)], [undefined, undefined]);
  assert.equal(quota.getScope(another)?.remaining, 57);
  refreshing.resolve({ snapshot: old });
  assert.deepEqual(await reading, { snapshots: [], attemptedKeys: ['harness:work'], failedKeys: ['harness:work'] });
  assert.equal(quota.getScope(scope), undefined);

  emit(scope, report(scope, 23));
  assert.equal(quota.getScope(scope)?.remaining, 23);
});

test('CA-05 a pending pool account listing does not expose quota from before the clear', { timeout: 5000 }, async t => {
  const listing = deferred<HarnessAccountsListResult>();
  let calls = 0;
  const { quota, emit, report } = quotaFixture(t, method => {
    if (method === 'harnessAccounts.list' && ++calls === 1) return listing.promise;
    return { accounts: [] };
  });
  const scope = { scope: 'account', id: 'work' } as const;
  const old: UnifiedQuotaSnapshot = { ...report(scope),
    windows: [{ key: '5h', usedPercent: 10, resetsAt: new Date(Date.now() + 60_000).toISOString() }] };
  const pending = quota.resolvePoolScope('codex');
  emit(scope, null);
  listing.resolve({ accounts: [{
    id: scope.id, targetId: 'codex', label: 'Work', priority: 1, rank: 1, enabled: true, lastAuthState: 'logged-in',
    createdAt: old.checkedAt, updatedAt: old.checkedAt, quota: old, usedBy: [],
  }] });
  assert.deepEqual(await pending, {});
  assert.equal(calls, 2);
});

test('B03 GatewayQuota uses the same availability for undeclared, Codex and Spark model buckets', async t => {
  const scope = { scope: 'account', id: 'work' } as const;
  const checkedAt = new Date().toISOString(), resetsAt = new Date(Date.now() + 60_000).toISOString();
  const mixed: UnifiedQuotaSnapshot = { scope: 'account', scopeId: scope.id, checkedAt, source: 'adapter-query',
    state: 'exhausted', remaining: 15, unit: 'credits', paidCreditsAvailable: true, runtimeErrorBuckets: ['spark'],
    windows: [
      { key: '5h', usedPercent: 100, resetsAt },
      { key: 'spark-5h', bucket: 'spark', status: 'exhausted', resetsAt },
    ] };
  const accounts: HarnessAccountsListResult = { accounts: [{ id: scope.id, targetId: 'codex', label: 'Work', rank: 1,
    enabled: true, createdAt: checkedAt, updatedAt: checkedAt, quota: mixed, usedBy: [] }] };
  const { quota, emit } = quotaFixture(t, method => method === 'harnessAccounts.list' ? accounts : undefined);
  emit(scope, mixed);
  for (const buckets of [undefined, ['codex'], ['spark']]) {
    const blocked = buckets?.[0] === 'spark';
    const selection = await quota.resolvePoolScope('codex', buckets);
    assert.deepEqual(['scope' in selection ? selection.scope : undefined, selection.poolExhausted, selection.poolSnapshot?.state, selection.poolSnapshot?.paidCreditsFallback,
      quota.getScopeForBuckets(scope, buckets)?.state, quota.isScopeExhaustedForBuckets(scope, buckets)],
    blocked ? [undefined, true, 'exhausted', undefined, 'exhausted', true] : [scope, undefined, 'low', true, 'low', false], buckets?.[0] ?? 'undeclared');
  }
  assert.equal(quota.getScope(scope)?.state, 'exhausted');
});
