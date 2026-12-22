import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { UnifiedUsageSummary, UnifiedUsageTotals } from '@hikoo-core/ai-law-contracts';
import { fixtureContext, fixtureHost, fixturePlugin, groupFixture, secretaryFixture } from '../testing/groups.js';
import { PLUGIN_ID, type SecretaryUsageResponse } from './contract.js';
import { SecretaryStore } from './secretary-store.js';

const metrics = (tokens: number): UnifiedUsageTotals => ({
  requests: 1, usageKnownRequests: 1, usageUnknownRequests: 0, unpricedRequests: 0,
  inputTokens: tokens, freshInputTokens: tokens, cacheReadTokens: null, cacheWriteTokens: null,
  outputTokens: 0, visibleOutputTokens: 0, reasoningTokens: null, totalTokens: tokens,
  estimatedCostUsd: 0.02, cacheSavedUsd: 0.001, cacheHitRate: null, reasoningRatio: null,
  errors: 0, failoverSaves: 0, ttftP50Ms: null, ttftP95Ms: null, durationP50Ms: null, durationP95Ms: null,
  avgTps: null, medianTps: null, errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 },
});

test('secretary usage reads the current record and separately scopes cumulative usage by secretary', async t => {
  const { home, base } = await groupFixture(t);
  await new SecretaryStore(home).saveConfigs([
    { id: 'helper', name: 'Assistant', enabled: true, identity: 'fallback', fallbackOrigin: { identity: 'primary' }, sessionRecordId: 'record-2' },
    { id: 'idle', enabled: true },
  ]);
  const core = t.mock.fn((method, params, capability, pluginId): UnifiedUsageSummary => {
    assert.deepEqual([method, capability, pluginId], ['usage.unified.summary', 'hikoo.core', 'vortex.core']);
    const range = params.recordId || params.secretaryId === 'idle' ? '90d' : 'today';
    const tokens = params.recordId || params.secretaryId === 'idle' ? 10 : 30;
    const rowQuota = { fiveHourPercent: 3, attributionMode: 'apportioned' } as const;
    return {
      range, source: 'all', groupBy: 'identity', gatewayAvailable: false, fromDate: '2026-12-18', toDate: '2026-12-18',
      totals: metrics(tokens), previousTotals: metrics(0), series: [], heatmap: [],
      rows: [{ ...metrics(tokens), identityId: params.recordId ? 'fallback' : 'primary', key: 'identity',
        label: 'Identity', model: '', gatewayId: '', source: 'account-pool', priceSource: 'default', billing: 'subscription', quotaConsumption: rowQuota }],
      quotaConsumption: { windows: [{ windowKey: '5h', windowKind: '5h', consumedPercent: 3,
        attributionMode: 'apportioned' }], hasApportioned: true },
    };
  }) satisfies Parameters<typeof fixtureHost>[0];
  const host = fixtureHost((method, ...args) => method === 'usage.unified.summary' ? core(method, ...args) : []);
  const { rpc } = await fixturePlugin(t, fixtureContext(home, host, base));
  const report = await rpc<SecretaryUsageResponse>('secretary.usage.get', { secretaryId: 'helper', range: 'today' });
  assert.deepEqual(core.mock.calls.map(call => call.arguments[1]), [
    { secretaryId: 'helper', groupBy: 'identity', source: 'all', range: 'today' },
    { recordId: 'record-2', groupBy: 'identity', source: 'all', range: '90d' },
  ]);
  assert.deepEqual([report.secretaryName, report.currentSessionRecordId, report.dataMode], ['Assistant', 'record-2', 'local-only']);
  assert.deepEqual([report.currentSession.totals.totalTokens, report.cumulative.totals.totalTokens, report.cumulative.totals.cacheSavedUsd],
    [10, 30, 0.001]);
  assert.deepEqual([report.currentSession.identities[0]?.role, report.cumulative.identities[0]?.role], ['fallback', 'primary']);
  assert.equal(report.currentSession.identities[0]?.billing, 'subscription');
  assert.equal(report.cumulative.quotaConsumption?.windows[0]?.consumedPercent, 3);
  assert.ok(report.coverageNotes.includes('quota_apportioned'));
  assert.ok(report.coverageNotes.includes('gateway_offline_degraded'));
  const idle = await rpc<SecretaryUsageResponse>('secretary.usage.get', { secretaryId: 'idle' });
  assert.deepEqual([idle.range, idle.currentSessionRecordId, idle.currentSession.totals.requests, idle.currentSession.identities], ['all', undefined, 0, []]);
  assert.equal(core.mock.callCount(), 3);

  const badge = await rpc<SecretaryUsageResponse>('secretary.usage.get', { secretaryId: 'helper', range: 'today', includeCurrentSession: false });
  assert.deepEqual(core.mock.calls.slice(3).map(call => call.arguments[1]), [
    { secretaryId: 'helper', groupBy: 'identity', source: 'all', range: 'today' },
  ]);
  assert.equal(badge.currentSessionRecordId, undefined);
  assert.deepEqual(badge.currentSession, idle.currentSession);
  assert.deepEqual(badge.cumulative.totals, report.cumulative.totals);

  await assert.rejects(rpc('secretary.usage.get', { secretaryId: 'missing' }), { code: 'NOT_FOUND' });
  await assert.rejects(rpc('secretary.usage.get', { secretaryId: 'helper' }, { callerKind: 'plugin', callerId: PLUGIN_ID }),
    { code: 'FORBIDDEN' });
});

test('opening and resuming a secretary session supply its stable secretary ID', async t => {
  const f = await secretaryFixture(t, { helper: {} });
  const opened = await f.start('helper');
  assert.equal(f.called('sessions.open').at(-1)?.secretaryId, 'helper');
  await f.secretary('helper', 'session.stop');
  const resumed = await f.start('helper');
  assert.equal(resumed.session.recordId, opened.session.recordId);
  const params = f.called('sessions.resume').at(-1);
  assert.deepEqual([params?.secretaryId, params?.recordId], ['helper', opened.session.recordId]);
});
