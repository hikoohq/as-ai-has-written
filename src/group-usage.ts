import type { PluginHostBridge, UnifiedUsageRow, UnifiedUsageSummary } from '@hikoo-core/ai-law-contracts';
import { readCatalog } from '@hikoo-core/ai-scroll-spec';
import type { GroupMemberIdentityUsage, GroupMemberUsage, GroupUsageMetrics, GroupUsageRange, GroupUsageResponse } from './contract.js';
import { memberDisplayName, resolveMemberIdentityName } from './rules.js';
import type { GroupStore } from './store.js';

const UNATTRIBUTED = '__unattributed__';

function sumMetrics(rows: readonly GroupUsageMetrics[]): GroupUsageMetrics {
  const total: GroupUsageMetrics = {
    requests: 0, usageKnownRequests: 0, unpricedRequests: 0,
    inputTokens: null, freshInputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    outputTokens: null, visibleOutputTokens: null, reasoningTokens: null, totalTokens: null, estimatedCostUsd: null, cacheHitRate: null,
  };
  const fields = ['inputTokens', 'freshInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens',
    'visibleOutputTokens', 'reasoningTokens', 'totalTokens', 'estimatedCostUsd'] as const;
  for (const row of rows) {
    total.requests += row.requests;
    total.usageKnownRequests += row.usageKnownRequests;
    total.unpricedRequests += row.unpricedRequests;
    for (const field of fields) {
      if (row[field] !== null) total[field] = (total[field] ?? 0) + row[field];
    }
  }
  if (total.inputTokens && total.cacheReadTokens !== null) total.cacheHitRate = total.cacheReadTokens / total.inputTokens;
  return total;
}

export async function getGroupUsage(store: Pick<GroupStore, 'home' | 'project'>,
  host: Pick<PluginHostBridge, 'callCapability'>, workspaceId: string, range: GroupUsageRange = 'all'): Promise<GroupUsageResponse> {
  const [{ group }, { resources }] = await Promise.all([
    store.project(workspaceId), readCatalog(store.home, ['identity', 'harness']),
  ]);
  const ids = new Map(group.members.map(member => [member.id, member]));
  const identityNames = new Map(resources.flatMap(resource => resource.kind === 'identity' ? [[resource.id, resource.name] as const] : []));
  const window = range === 'all' ? '90d' : range;
  const report = await host.callCapability<UnifiedUsageSummary>('hikoo.core', 'usage.unified.summary',
    { workspaceId, range: window, source: 'all', groupBy: 'member' }, { pluginId: 'vortex.core' });

  const rowsByMember = new Map<string, UnifiedUsageRow[]>();
  for (const row of report.rows) {
    const key = row.memberId ?? UNATTRIBUTED;
    const rows = rowsByMember.get(key);
    if (rows) rows.push(row);
    else rowsByMember.set(key, [row]);
  }
  const totals = sumMetrics([report.totals]);
  const members = [...rowsByMember].map(([memberId, rows]): GroupMemberUsage => {
    const member = ids.get(memberId);
    const primaryIdentityId = member?.fallbackOrigin ? member.fallbackOrigin.identity : member?.identity;
    const fallbackIds = new Set(member?.fallbackIdentities);
    if (member?.fallbackOrigin && member.identity) fallbackIds.add(member.identity);
    const identities = rows.map((row): GroupMemberIdentityUsage => {
      const { identityId } = row;
      return {
        ...sumMetrics([row]), identityId, identityName: identityId ? identityNames.get(identityId) ?? identityId : '',
        role: !identityId ? 'unattributed' : identityId === primaryIdentityId ? 'primary' :
          fallbackIds.has(identityId) ? 'fallback' : 'historical',
        source: row.source, priceSource: row.priceSource,
      };
    }).sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1));
    const subtotal = sumMetrics(rows);
    return {
      memberId, memberName: member ? memberDisplayName(member, resolveMemberIdentityName(member, resources))
        : memberId === UNATTRIBUTED ? '' : memberId,
      memberRole: member?.role, removed: memberId !== UNATTRIBUTED && !member, disabled: member?.disabled,
      activeIdentityId: member?.identity, primaryIdentityId, totals: subtotal,
      shareRatio: totals.totalTokens && subtotal.totalTokens !== null ? subtotal.totalTokens / totals.totalTokens : null,
      identities,
    };
  }).sort((a, b) => Number(a.removed || a.memberId === UNATTRIBUTED) - Number(b.removed || b.memberId === UNATTRIBUTED)
    || (b.totals.totalTokens ?? -1) - (a.totals.totalTokens ?? -1) || a.memberId.localeCompare(b.memberId));

  return {
    workspaceId, range, fromDate: report.fromDate, toDate: report.toDate, updatedAt: report.updatedAt,
    dataMode: report.gatewayAvailable ? 'full' : 'local-only', gatewayAvailable: report.gatewayAvailable, totals, members,
    coverageNotes: ['window_90d', 'history_boundary',
      ...(!report.gatewayAvailable ? ['gateway_offline_degraded'] as const : []),
      ...(totals.requests ? ['subscription_or_unpriced'] as const : [])],
  };
}
