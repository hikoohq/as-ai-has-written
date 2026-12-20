import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { UnifiedQuotaConsumptionSummary, UnifiedUsageRow, UnifiedUsageSummary, UnifiedUsageTotals } from '@hikoo-core/ai-law-contracts';
import { writeGroup } from '@hikoo-core/ai-scroll-spec';
import { fixtureContext, fixtureHost, fixturePlugin, group, groupFixture } from '../testing/groups.js';
import type { GroupUsageResponse } from './contract.js';

const metrics = (tokens: number, requests: number): UnifiedUsageTotals => ({
  requests, usageKnownRequests: requests, usageUnknownRequests: 0, unpricedRequests: 0,
  inputTokens: tokens, freshInputTokens: tokens, cacheReadTokens: null, cacheWriteTokens: null,
  outputTokens: 0, visibleOutputTokens: 0, reasoningTokens: null, totalTokens: tokens,
  estimatedCostUsd: null, cacheHitRate: null, cacheSavedUsd: null, reasoningRatio: null,
  errors: 0, failoverSaves: 0, ttftP50Ms: null, ttftP95Ms: null, durationP50Ms: null,
  durationP95Ms: null, avgTps: null, medianTps: null,
  errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 },
});

test('group usage reads Core once per query and keeps local usage when Gate is uninstalled', async t => {
  const f = await groupFixture(t), { workspaceId } = f;
  await writeGroup(f.root, { ...group, members: [
    { id: 'lead', name: 'Lead', role: 'lead', identity: 'backup', fallbackOrigin: { identity: 'primary' } },
    { id: 'paused', name: 'Paused', role: '', harness: 'local', disabled: true },
  ] });
  const row = (key: string, tokens: number, fields: Partial<UnifiedUsageRow>): UnifiedUsageRow => ({
    ...metrics(tokens, 1), key, label: key, gatewayId: '', model: 'model', source: 'native', priceSource: 'unpriced', ...fields,
  });
  const local = [
    row('pool', 40, { memberId: 'lead', identityId: 'backup', accountId: 'account', source: 'account-pool', priceSource: 'default',
      billing: 'subscription', estimatedCostUsd: 0.01, cacheSavedUsd: 0.004,
      quotaConsumption: { fiveHourPercent: 5, attributionMode: 'apportioned' } }),
    row('offline', 30, { memberId: 'lead', identityId: 'former', unpricedRequests: 1 }),
    row('runtime', 20, { memberId: 'lead', identityId: 'primary', priceSource: 'native',
      quotaConsumption: { fiveHourPercent: 3, sevenDayPercent: 1, attributionMode: 'exact' } }),
    row('paused', 10, { memberId: 'paused' }),
    row('removed', 10, { memberId: 'removed' }),
    row('unattributed', 5, {}),
  ];
  const quota: UnifiedQuotaConsumptionSummary = {
    windows: [
      { windowKey: '5h', windowKind: '5h', consumedPercent: 8, attributionMode: 'apportioned' },
      { windowKey: '7d', windowKind: '7d', consumedPercent: 1, attributionMode: 'exact' },
      { windowKey: '7d-opus', windowKind: '7d', windowLabel: 'Opus 7d', consumedPercent: 5, attributionMode: 'exact' },
    ],
    hasApportioned: true,
  };
  const gateway = row('metered', 10, { memberId: 'lead', source: 'gateway', priceSource: 'default', estimatedCostUsd: 0.02 });
  let gatewayAvailable = true;
  const core = t.mock.fn((method, params, capability, pluginId): UnifiedUsageSummary => {
    assert.deepEqual([method, capability, pluginId], ['usage.unified.summary', 'hikoo.core', 'vortex.core']);
    const range = gatewayAvailable ? '90d' : '7d';
    assert.deepEqual(params, { workspaceId, range, source: 'all', groupBy: 'member' });
    return {
      range, source: 'all', groupBy: 'member', gatewayAvailable, fromDate: '2026-11-23', toDate: '2026-11-29',
      totals: { ...metrics(gatewayAvailable ? 125 : 115, gatewayAvailable ? 7 : 6), unpricedRequests: 1,
        estimatedCostUsd: gatewayAvailable ? 0.03 : 0.01, cacheSavedUsd: 0.004 },
      quotaConsumption: quota,
      rows: gatewayAvailable ? [...local, gateway] : local,
      previousTotals: metrics(0, 0), series: [], heatmap: [],
    };
  }) satisfies Parameters<typeof fixtureHost>[0];
  const host = fixtureHost((method, ...args) =>
    method.startsWith('usage.') || method.startsWith('gateway.usage.') ? core(method, ...args) : []);
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, host, f.base));
  const full = await rpc<GroupUsageResponse>('groups.usage.get', { workspaceId });
  assert.deepEqual([full.dataMode, full.gatewayAvailable, full.members[0].totals.totalTokens, full.members[0].shareRatio], ['full', true, 100, 0.8]);
  assert.ok(!full.coverageNotes.includes('gateway_offline_degraded'));
  assert.ok(full.coverageNotes.includes('quota_apportioned'));
  assert.deepEqual(full.quotaConsumption, quota);
  assert.deepEqual(full.members[0].quotaConsumption, { fiveHourPercent: 8, sevenDayPercent: 1, attributionMode: 'apportioned' });
  assert.equal(full.members[0].totals.cacheSavedUsd, 0.004);
  assert.deepEqual(full.members[0].identities.map(item => item.role), ['fallback', 'historical', 'primary', 'unattributed']);
  gatewayAvailable = false;
  const degraded = await rpc<GroupUsageResponse>('groups.usage.get', { workspaceId, range: '7d' });
  assert.equal(core.mock.callCount(), 2);
  assert.deepEqual([degraded.dataMode, degraded.gatewayAvailable, degraded.totals.totalTokens, degraded.totals.estimatedCostUsd],
    ['local-only', false, 115, 0.01]);
  assert.ok(degraded.coverageNotes.includes('gateway_offline_degraded'));
  assert.deepEqual(degraded.members.map(member => [member.memberId, member.disabled, member.removed]),
    [['lead', undefined, false], ['paused', true, false], ['removed', undefined, true], ['__unattributed__', undefined, false]]);
  assert.deepEqual(degraded.members[0].identities, full.members[0].identities.filter(item => item.source !== 'gateway'));
  const [pool] = degraded.members[0].identities;
  assert.deepEqual([pool.source, pool.priceSource, pool.billing, pool.estimatedCostUsd, pool.cacheSavedUsd, pool.unpricedRequests],
    ['account-pool', 'default', 'subscription', 0.01, 0.004, 0]);
});
