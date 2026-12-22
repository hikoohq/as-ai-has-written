import type { PluginHostBridge, UnifiedUsageSummary } from '@hikoo-core/ai-law-contracts';
import { readCatalog } from '@hikoo-core/ai-scroll-spec';
import type { SecretaryUsageRange, SecretaryUsageResponse, SecretaryUsageSection } from './contract.js';
import { readUsageReport, sumUsageMetrics, usageCoverageNotes, usageIdentityNames, usageIdentityRows } from './group-usage.js';
import { resolveSecretaryDisplayName, type SecretaryStore } from './secretary-store.js';

export async function getSecretaryUsage(store: Pick<SecretaryStore, 'home' | 'requireConfig'>,
  host: Pick<PluginHostBridge, 'callCapability'>, secretaryId: string, range: SecretaryUsageRange = 'all',
  includeCurrentSession = true): Promise<SecretaryUsageResponse> {
  const config = await store.requireConfig(secretaryId), recordId = config.sessionRecordId;
  const [cumulativeReport, currentReport, catalog] = await Promise.all([
    readUsageReport(host, { secretaryId, range: range === 'all' ? '90d' : range, groupBy: 'identity' }),
    includeCurrentSession && recordId !== undefined ? readUsageReport(host, { recordId, range: '90d', groupBy: 'identity' }) : undefined,
    includeCurrentSession ? readCatalog(store.home, ['identity', 'harness']) : undefined,
  ]);
  const resources = catalog?.resources;
  const identityNames = usageIdentityNames(resources ?? []);
  const primary = config.fallbackOrigin ? config.fallbackOrigin.identity : config.identity;
  const fallbacks = new Set(config.fallbackIdentities);
  if (config.fallbackOrigin && config.identity) fallbacks.add(config.identity);
  const section = (report?: UnifiedUsageSummary): SecretaryUsageSection => ({
    totals: sumUsageMetrics(report ? [report.totals] : []),
    ...(report?.quotaConsumption && { quotaConsumption: report.quotaConsumption }),
    identities: usageIdentityRows(report?.rows ?? [], identityNames, primary, fallbacks),
  });
  const { fromDate, toDate } = cumulativeReport;
  const gatewayAvailable = cumulativeReport.gatewayAvailable && (currentReport?.gatewayAvailable ?? true);
  const currentSession = section(currentReport), cumulative = section(cumulativeReport);
  const updatedAt = [cumulativeReport.updatedAt, currentReport?.updatedAt].flatMap(ts => ts ?? []).sort().at(-1);
  return {
    secretaryId, secretaryName: await resolveSecretaryDisplayName(store.home, config, resources),
    range, fromDate, toDate, ...(includeCurrentSession && recordId && { currentSessionRecordId: recordId }),
    gatewayAvailable, dataMode: gatewayAvailable ? 'full' : 'local-only',
    currentSession, cumulative, updatedAt,
    coverageNotes: usageCoverageNotes(gatewayAvailable, currentSession.totals.requests + cumulative.totals.requests,
      currentSession.quotaConsumption?.hasApportioned || cumulative.quotaConsumption?.hasApportioned),
  };
}
