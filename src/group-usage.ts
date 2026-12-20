import type { PluginHostBridge, RowQuotaConsumptionSummary, UnifiedUsageQuery, UnifiedUsageRow, UnifiedUsageSummary } from '@hikoo-core/ai-law-contracts';
import { readCatalog, type Resource } from '@hikoo-core/ai-scroll-spec';
import type { GroupMemberIdentityUsage, GroupMemberUsage, GroupUsageCoverageNote, GroupUsageMetrics, GroupUsageRange, GroupUsageResponse } from './contract.js';
import { memberDisplayName, resolveMemberIdentityName } from './rules.js';
import type { GroupStore } from './store.js';

const UNATTRIBUTED = '__unattributed__';

export function sumUsageMetrics(rows: readonly GroupUsageMetrics[]): GroupUsageMetrics {
  const total: GroupUsageMetrics = {
    requests: 0, usageKnownRequests: 0, unpricedRequests: 0,
    inputTokens: null, freshInputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    outputTokens: null, visibleOutputTokens: null, reasoningTokens: null, totalTokens: null, estimatedCostUsd: null,
    cacheHitRate: null, cacheSavedUsd: null,
  };
  const fields = ['inputTokens', 'freshInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens',
    'visibleOutputTokens', 'reasoningTokens', 'totalTokens', 'estimatedCostUsd', 'cacheSavedUsd'] as const;
  for (const row of rows) {
    total.requests += row.requests;
    total.usageKnownRequests += row.usageKnownRequests;
    total.unpricedRequests += row.unpricedRequests;
    for (const field of fields) {
      const value = row[field];
      if (value != null) total[field] = (total[field] ?? 0) + value;
    }
  }
  if (total.inputTokens && total.cacheReadTokens !== null) total.cacheHitRate = total.cacheReadTokens / total.inputTokens;
  return total;
}

function sumQuota(rows: readonly UnifiedUsageRow[]): RowQuotaConsumptionSummary | undefined {
  let total: RowQuotaConsumptionSummary | undefined;
  for (const { quotaConsumption: quota } of rows) {
    if (!quota) continue;
    total ??= { attributionMode: quota.attributionMode };
    if (quota.fiveHourPercent !== undefined) total.fiveHourPercent = (total.fiveHourPercent ?? 0) + quota.fiveHourPercent;
    if (quota.sevenDayPercent !== undefined) total.sevenDayPercent = (total.sevenDayPercent ?? 0) + quota.sevenDayPercent;
    if (quota.attributionMode === 'apportioned' || total.attributionMode === 'exact') total.attributionMode = quota.attributionMode;
  }
  return total;
}

export function usageIdentityNames(resources: readonly Resource[]) {
  return new Map(resources.flatMap(resource => resource.kind === 'identity' ? [[resource.id, resource.name] as const] : []));
}

export function usageIdentityRows(rows: readonly UnifiedUsageRow[], names: ReadonlyMap<string, string>,
  primaryIdentityId: string | undefined, fallbacks: ReadonlySet<string>): GroupMemberIdentityUsage[] {
  return rows.map((row): GroupMemberIdentityUsage => {
    const { identityId, billing, quotaConsumption } = row;
    return {
      ...sumUsageMetrics([row]), identityId, identityName: identityId ? names.get(identityId) ?? identityId : '',
      role: !identityId ? 'unattributed' : identityId === primaryIdentityId ? 'primary' :
        fallbacks.has(identityId) ? 'fallback' : 'historical',
      source: row.source, priceSource: row.priceSource,
      ...(billing && { billing }), ...(quotaConsumption && { quotaConsumption }),
    };
  }).sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1));
}

export function readUsageReport(host: Pick<PluginHostBridge, 'callCapability'>, query: UnifiedUsageQuery) {
  return host.callCapability<UnifiedUsageSummary>('hikoo.core', 'usage.unified.summary',
    { source: 'all', ...query }, { pluginId: 'vortex.core' });
}

export function usageCoverageNotes(gatewayAvailable: boolean, requests: number, hasApportioned?: boolean): GroupUsageCoverageNote[] {
  return ['window_90d', 'history_boundary',
    ...(!gatewayAvailable ? ['gateway_offline_degraded'] as const : []),
    ...(requests ? ['subscription_or_unpriced'] as const : []),
    ...(hasApportioned ? ['quota_apportioned'] as const : [])];
}

export async function getGroupUsage(store: Pick<GroupStore, 'home' | 'project'>,
  host: Pick<PluginHostBridge, 'callCapability'>, workspaceId: string, range: GroupUsageRange = 'all'): Promise<GroupUsageResponse> {
  const [{ group }, { resources }] = await Promise.all([
    store.project(workspaceId), readCatalog(store.home, ['identity', 'harness']),
  ]);
  const ids = new Map(group.members.map(member => [member.id, member]));
  const identityNames = usageIdentityNames(resources);
  const report = await readUsageReport(host, { workspaceId, range: range === 'all' ? '90d' : range, groupBy: 'member' });

  const rowsByMember = new Map<string, UnifiedUsageRow[]>();
  for (const row of report.rows) {
    const key = row.memberId ?? UNATTRIBUTED;
    const rows = rowsByMember.get(key);
    if (rows) rows.push(row);
    else rowsByMember.set(key, [row]);
  }
  const totals = sumUsageMetrics([report.totals]);
  const members = [...rowsByMember].map(([memberId, rows]): GroupMemberUsage => {
    const member = ids.get(memberId);
    const primaryIdentityId = member?.fallbackOrigin ? member.fallbackOrigin.identity : member?.identity;
    const fallbackIds = new Set(member?.fallbackIdentities);
    if (member?.fallbackOrigin && member.identity) fallbackIds.add(member.identity);
    const identities = usageIdentityRows(rows, identityNames, primaryIdentityId, fallbackIds);
    const subtotal = sumUsageMetrics(rows), quotaConsumption = sumQuota(rows);
    return {
      memberId, memberName: member ? memberDisplayName(member, resolveMemberIdentityName(member, resources))
        : memberId === UNATTRIBUTED ? '' : memberId,
      memberRole: member?.role, removed: memberId !== UNATTRIBUTED && !member, disabled: member?.disabled,
      activeIdentityId: member?.identity, primaryIdentityId, totals: subtotal,
      shareRatio: totals.totalTokens && subtotal.totalTokens !== null ? subtotal.totalTokens / totals.totalTokens : null,
      identities,
      ...(quotaConsumption && { quotaConsumption }),
    };
  }).sort((a, b) => Number(a.removed || a.memberId === UNATTRIBUTED) - Number(b.removed || b.memberId === UNATTRIBUTED)
    || (b.totals.totalTokens ?? -1) - (a.totals.totalTokens ?? -1) || a.memberId.localeCompare(b.memberId));

  return {
    workspaceId, range, fromDate: report.fromDate, toDate: report.toDate, updatedAt: report.updatedAt,
    dataMode: report.gatewayAvailable ? 'full' : 'local-only', gatewayAvailable: report.gatewayAvailable, totals, members,
    ...(report.quotaConsumption && { quotaConsumption: report.quotaConsumption }),
    coverageNotes: usageCoverageNotes(report.gatewayAvailable, totals.requests, report.quotaConsumption?.hasApportioned),
  };
}
