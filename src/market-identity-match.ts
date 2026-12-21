import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import {
  failedPrecondition, invalidArgument, isValidHikooId, isVortexError, notFound, notSupported,
  type CoreIdentityItem, type CoreIdentityRef, type GatewayProtocol, type HarnessCapabilities, type HarnessListModelsResult,
  type HarnessesListModelsResult, type IdentitiesListResult, type PluginHostBridge,
} from '@hikoo-core/ai-law-contracts';
import {
  assertIdentityIdAvailable, collectGroupModels, collectProviderModels, getGatewayIngressProtocols, isExternalGateway, isGatewayGroup, isProviderGateway,
  readCatalog, validateGateway, type Document, type ExternalGateway, type Gateway, type GatewayEntryKind, type Resource,
} from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { resolveFallbackRef } from './rules.js';

export interface MarketIdentityHint {
  name?: string;
  harness?: string;
  model?: string;
  reasoningEffort?: string;
}

type RouteModelOption = { id: string; label?: string; supportedEfforts?: string[] };
type HarnessCandidate = {
  key: string; harnessId: string; harnessName: string; targetId: string; model: string; reasoningEffort?: string;
  suggestedIdentityId: string; suggestedName: string;
  sameModel?: boolean; requestedReasoningEffort?: string; effortClamped?: boolean;
  supportedEfforts?: string[]; availableModels?: RouteModelOption[];
};
export type IdentityReplacementCandidate =
  | { key: string; tier: 1; source: 'existing-identity'; identityId: string; name: string; harnessId: string;
      targetId?: string; model?: string; reasoningEffort?: string; exactEffortMatch: boolean; gatewayName?: string;
      sameModel: boolean; sameEngine: boolean; recommendedHarness?: string; recommendedEffort?: string; effortDiffers: boolean }
  | (HarnessCandidate & { tier: 2; source: 'local-harness' })
  | (HarnessCandidate & { tier: 3; source: 'gateway-harness'; gatewayId: string; gatewayName: string;
      gatewayEntryKind: GatewayEntryKind; protocol: GatewayProtocol });

export interface MarketIdentitySlot {
  slotKey: string;
  slotLabel: string;
  role?: string;
  missingIdentityId?: string;
  harnessId?: string;
  hint?: MarketIdentityHint;
  fallbackIdentities?: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
}

type MissingSlot = MarketIdentitySlot & { missingIdentityId: string };
export type MissingIdentitySlot = MissingSlot & { candidates: IdentityReplacementCandidate[] };

export interface SeatChainEntryAudit {
  position: number;
  role: 'primary' | 'fallback';
  fallbackRank?: number;
  templateIdentityId: string;
  hint?: MarketIdentityHint;
  status: 'exact' | 'matched-existing' | 'derivable' | 'missing';
  resolvedIdentityId?: string;
  resolvedIdentityName?: string;
  resolvedRef?: CoreIdentityRef;
}

export interface SeatChainAudit {
  slotKey: string;
  slotLabel: string;
  role?: string;
  entries: SeatChainEntryAudit[];
  hasMissing: boolean;
}

export type MissingIdentityPolicy = 'clear' | 'keep';

const deriveFields = {
  harnessId: hikooIdSchema, model: nonEmptyStringSchema, reasoningEffort: nonEmptyStringSchema.optional(),
  name: nonEmptyStringSchema.optional(), id: hikooIdSchema.optional(),
};
export const identityResolutionSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('keep') }),
  z.strictObject({ mode: z.literal('existing'), identityId: hikooIdSchema }),
  z.strictObject({ mode: z.literal('harness'), harnessId: hikooIdSchema }),
  z.strictObject({ ...deriveFields, mode: z.literal('derive-harness') }),
  z.strictObject({ ...deriveFields, mode: z.literal('derive-gateway'), gatewayId: hikooIdSchema }),
]);
export type IdentityResolution = z.output<typeof identityResolutionSchema>;

const hintString = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
const privateHintText = (value: string) => /[\p{Cc}\p{Zl}\p{Zp}\\?#]|:\/\/|:[^\s/]+@/u.test(value)
  || /^(?:[~/]|[a-z]:\/)|(?:^|\/)\.{1,2}(?:\/|$)/iu.test(value)
  || /(?:^|\s)(?:bearer\s|sk-|gh[pousr]_|github_pat_|(?:api[-_ ]?key|authorization|password|secret|token)\s*[:=])/iu.test(value);

function portableHintText(raw: unknown, model = false) {
  const value = hintString(raw);
  return value && !privateHintText(value) && !(model ? /\s/u : /\//u).test(value) ? value : undefined;
}

export function parseMarketIdentityHint(raw: unknown): MarketIdentityHint | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const fields = raw as Document;
  const displayName = portableHintText(hintString(fields.name)?.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim());
  const name = displayName && [...displayName].slice(0, 80).join('').trimEnd();
  const harness = hintString(fields.harness), reasoningEffort = portableHintText(fields.reasoningEffort);
  const model = portableHintText(fields.model, true);
  const hint = {
    ...(name && { name }), ...(isValidHikooId(harness) && { harness }), ...(model && { model }),
    ...(reasoningEffort && { reasoningEffort }),
  };
  if (Object.keys(hint).length) return hint;
}

export function parseFallbackIdentityHints(raw: unknown, allowedIds?: readonly string[]): MarketIdentitySlot['fallbackIdentityHints'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const entries = Object.entries(raw).flatMap(([key, value]) => {
    if (!isValidHikooId(key) || (allowedIds && !allowedIds.includes(key))) return [];
    const hint = parseMarketIdentityHint(value);
    return hint ? [[key, hint] as const] : [];
  });
  if (entries.length) return Object.fromEntries(entries);
}

export function extractIdentityHint(
  identity: { name?: string; harness?: string; model?: string; reasoningEffort?: string },
  harnesses: ReadonlyMap<string, { targetId: string }>,
) {
  const { name, harness, model, reasoningEffort } = identity;
  return parseMarketIdentityHint({ name, harness: harness && harnesses.get(harness)?.targetId, model, reasoningEffort });
}

export function normalizeModelKey(raw?: string) {
  const full = raw?.trim().toLowerCase();
  return full ? { full, bare: full.slice(full.lastIndexOf('/') + 1) } : null;
}

type ModelKey = NonNullable<ReturnType<typeof normalizeModelKey>>;
export function matchNormalizedModel(expected: ModelKey | null, raw?: string): number {
  const actual = normalizeModelKey(raw);
  if (!actual || !expected) return 0;
  if (actual.full === expected.full) return 2;
  return actual.bare && actual.bare === expected.bare ? 1 : 0;
}

function compareId(a: string, b: string) {
  return Number(a > b) - Number(a < b);
}

function bestModel<T extends { id: string }>(models: readonly T[], expected: ModelKey | null) {
  let best: { model: T; score: number } | undefined;
  for (const model of models) {
    const score = matchNormalizedModel(expected, model.id);
    if (score && (!best || score > best.score || (score === best.score && compareId(model.id, best.model.id) < 0))) {
      best = { model, score };
    }
  }
  return best;
}

async function readModelList(host: PluginHostBridge, harnessId: string) {
  const listing = await host.callCapability<HarnessesListModelsResult>('hikoo.core', 'harnesses.listModels', { harnessId })
    .catch(() => undefined);
  return listing && Array.isArray(listing.models) && !('degraded' in listing) ? listing : undefined;
}

const effortRanks = new Map(Object.entries({ off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 }));

export function intersectReasoningEfforts(modelEfforts?: readonly string[], engineEfforts?: readonly string[]) {
  if (!modelEfforts || !engineEfforts) return modelEfforts?.slice() ?? engineEfforts?.slice();
  const engineLevels = new Set(engineEfforts.map(level => level.toLowerCase()));
  return modelEfforts.filter(level => engineLevels.has(level.toLowerCase()));
}

export function clampReasoningEffort(requested?: string | null, supported?: readonly string[] | null): {
  value: string | undefined; clamped: boolean; reason?: 'exact' | 'unsupported-empty' | 'clamped-down' | 'clamped-up-lowest';
} {
  const effort = requested?.trim();
  if (!effort) return { value: undefined, clamped: false };
  if (!supported) return { value: effort, clamped: false };
  const levels = supported.map(level => level.trim()).filter(Boolean);
  if (!levels.length) return { value: undefined, clamped: false, reason: 'unsupported-empty' };
  const normalized = effort.toLowerCase();
  const exact = levels.find(level => level.toLowerCase() === normalized);
  if (exact !== undefined) return { value: exact, clamped: false, reason: 'exact' };
  const requestedRank = effortRanks.get(normalized);
  if (requestedRank === undefined) return { value: undefined, clamped: false };
  const known = levels.flatMap(value => {
    const rank = effortRanks.get(value.toLowerCase());
    return rank === undefined ? [] : [{ value, rank }];
  }).sort((a, b) => b.rank - a.rank);
  const closest = known.find(level => level.rank <= requestedRank);
  if (closest) return { value: closest.value, clamped: true, reason: 'clamped-down' };
  const lowestRank = known.at(-1)?.rank;
  const lowest = known.find(level => level.rank === lowestRank);
  return lowest ? { value: lowest.value, clamped: true, reason: 'clamped-up-lowest' } : { value: undefined, clamped: false };
}

type MatchCapabilities = Partial<Pick<HarnessCapabilities, 'modelOverride' | 'dispatchOnly' | 'reasoningEfforts' | 'supportedModelProtocols'>>;
type MatchAdapter = { targetId: string; capabilities?: MatchCapabilities };
type MatchHarness = { id: string; name: string; targetId: string; available: boolean; granted?: boolean;
  capabilities?: MatchCapabilities; usedBy: readonly { id: string }[] };
type MatchHarnesses = { harnesses: MatchHarness[]; adapters?: MatchAdapter[] };

async function readMarketHarnesses(home: string, host: PluginHostBridge) {
  const core = await host.callCapability<MatchHarnesses>('hikoo.core', 'harnesses.list', {}).catch(() => undefined);
  const adapters = core?.adapters ?? await host.callCapability<MatchAdapter[]>('harness.runtime', 'harness.listAdapters', {})
    .catch(() => []);
  const capabilities = new Map(adapters.map(({ targetId, capabilities }) => [targetId, capabilities]));
  if (core?.harnesses) return { harnesses: core.harnesses, capabilities };

  const { resources } = await readCatalog(home, ['harness', 'identity']);
  const identities = resources.filter(row => row.kind === 'identity');
  const harnesses: MatchHarness[] = await Promise.all(resources.filter(row => row.kind === 'harness').map(async harness => ({
    id: harness.id, name: harness.label ?? harness.name, targetId: harness.targetId,
    available: capabilities.has(harness.targetId) && await access(harness.entryPath, constants.X_OK).then(() => true, () => false),
    usedBy: identities.filter(row => row.harness === harness.id),
  })));
  return { harnesses, capabilities };
}

type ListedGateway = {
  id: string; document: Document; configConfirmed?: boolean; apiKeyConfigured?: boolean; subscriptionAuthorized?: boolean;
};
type GatewayModels = { gateway: Gateway; models: Array<{ id: string; label?: string; protocols: GatewayProtocol[] }> };

function collectExternalModels(gateway: ExternalGateway): GatewayModels['models'] {
  const ids = new Set(gateway.models?.map(({ id }) => id));
  if (gateway.defaultModel) ids.add(gateway.defaultModel);
  return [...ids].map(id => ({ id, protocols: [gateway.protocol] }));
}

async function readMarketGateways(home: string, host: PluginHostBridge) {
  const listed = await host.callCapability<{ gateways: ListedGateway[] }>('gateway', 'gateways.list', {}, { pluginId: 'hikoo.gate-of-ai' })
    .catch(() => undefined);
  const rows = listed?.gateways ? listed.gateways.flatMap(({ id, document, configConfirmed, apiKeyConfigured, subscriptionAuthorized }) => {
    try { return [{ gateway: validateGateway(id, document), configConfirmed, apiKeyConfigured, subscriptionAuthorized }]; }
    catch { return []; }
  }) : (await readCatalog(home, ['gateway'])).resources.filter(row => row.kind === 'gateway')
    .map(gateway => ({ gateway, configConfirmed: true, apiKeyConfigured: false, subscriptionAuthorized: false }));

  const providers = new Map<string, GatewayModels>();
  for (const { gateway, configConfirmed, apiKeyConfigured, subscriptionAuthorized } of rows) {
    if (!isProviderGateway(gateway) || configConfirmed !== true) continue;
    const authorized = gateway.authMode === 'none' ||
      (gateway.authMode === 'subscription' ? subscriptionAuthorized === true : apiKeyConfigured === true);
    if (authorized) providers.set(gateway.id, { gateway, models: collectProviderModels(gateway) });
  }

  const gateways = new Map(providers);
  const authorizedProviders = [...providers.values()].map(({ gateway }) => gateway);
  for (const { gateway, apiKeyConfigured } of rows) {
    if (isExternalGateway(gateway)) {
      if (!gateway.apiKey || apiKeyConfigured === true) gateways.set(gateway.id, { gateway, models: collectExternalModels(gateway) });
      continue;
    }
    if (!isGatewayGroup(gateway)) continue;
    const routes = gateway.virtualModels?.length
      ? gateway.virtualModels.filter(model => model.exposed !== false).flatMap(model => model.routes)
      : gateway.routes;
    if (!routes.some(route => route.enabled !== false && providers.has(route.gatewayId))) continue;
    const models = collectGroupModels(gateway, authorizedProviders).filter(model => model.protocols.length > 0)
      .map(model => ({ ...model, label: model.displayName }));
    gateways.set(gateway.id, { gateway, models });
  }
  return gateways;
}

function slotIdentityId(slot: MarketIdentitySlot, harnessId: string) {
  return `${slot.missingIdentityId ?? slot.slotKey}-${harnessId}`.slice(0, 64);
}

function referencedIdentityIds(slots: readonly MarketIdentitySlot[]) {
  return new Set(slots.flatMap(({ missingIdentityId, fallbackIdentities = [] }) =>
    missingIdentityId ? [missingIdentityId, ...fallbackIdentities] : fallbackIdentities));
}

async function useAvailableIdentityId<T>(home: string, preferred: string, reservedIds: ReadonlySet<string>,
  use: (id: string) => T | Promise<T>): Promise<T> {
  for (let number = 1; ; number += 1) {
    const suffix = number === 1 ? '' : '-' + number;
    const id = preferred.slice(0, 64 - suffix.length) + suffix;
    if (reservedIds.has(id)) continue;
    try {
      await assertIdentityIdAvailable(home, id);
      return await use(id);
    } catch (error) {
      if (!isVortexError(error) || error.code !== 'ALREADY_EXISTS' || error.details?.code !== 'ID_EXISTS') throw error;
    }
  }
}

function suggestedIdentity<T extends { id: string; label?: string }>(slot: MarketIdentitySlot, harness: MatchHarness,
  models: readonly T[], expected: ModelKey | null, supported: (model: T) => string[] | undefined) {
  const ranked = models.map(model => ({ model, score: matchNormalizedModel(expected, model.id) }))
    .sort((a, b) => b.score - a.score || (a.score ? compareId(a.model.id, b.model.id) : 0));
  const top = ranked[0];
  if (!top) return;
  const availableModels = ranked.map(({ model }) => {
    const supportedEfforts = supported(model);
    return { id: model.id, ...(model.label && { label: model.label }), ...(supportedEfforts && { supportedEfforts }) };
  });
  const { supportedEfforts } = availableModels[0];
  const requestedReasoningEffort = slot.hint?.reasoningEffort;
  const effort = clampReasoningEffort(requestedReasoningEffort, supportedEfforts);
  const candidate = {
    harnessId: harness.id, harnessName: harness.name, targetId: harness.targetId, model: top.model.id, sameModel: top.score > 0,
    ...(supportedEfforts && { supportedEfforts }), availableModels,
    ...(requestedReasoningEffort && { requestedReasoningEffort, effortClamped: effort.clamped }),
    ...(effort.value !== undefined && { reasoningEffort: effort.value }),
    suggestedIdentityId: slotIdentityId(slot, harness.id), suggestedName: slot.hint?.name ?? slot.slotLabel,
  };
  return { ...top, candidate };
}

function existingCandidate(item: CoreIdentityItem, score: number, hint?: MarketIdentityHint) {
  const { id: identityId, name, harnessId, targetId, model, reasoningEffort, gatewayName } = item;
  if (!harnessId) return;
  const recommendedHarness = hint?.harness, recommendedEffort = hint?.reasoningEffort;
  const exactEffortMatch = Boolean(recommendedEffort && recommendedEffort.toLowerCase() === reasoningEffort?.toLowerCase());
  return { key: 'existing:' + identityId, tier: 1, source: 'existing-identity',
    identityId, name, harnessId, targetId, model, reasoningEffort, exactEffortMatch, gatewayName, sameModel: score > 0,
    sameEngine: sameTarget(hint, targetId) === 1, recommendedHarness, recommendedEffort,
    effortDiffers: Boolean(recommendedEffort && !exactEffortMatch) } as const;
}

const sameTarget = (hint: MarketIdentityHint | undefined, targetId?: string) => Number(targetId !== undefined && targetId === hint?.harness);

function rankTier1ExistingCandidates(hint: MarketIdentityHint | undefined, expected: ModelKey | null, identities: readonly CoreIdentityItem[]) {
  return identities.flatMap(item => {
    const score = matchNormalizedModel(expected, item.model);
    const candidate = existingCandidate(item, score, hint);
    return candidate ? [{ item, score, candidate }] : [];
  }).sort((a, b) => Number(b.candidate.sameModel) - Number(a.candidate.sameModel) ||
    Number(b.candidate.exactEffortMatch) - Number(a.candidate.exactEffortMatch) ||
    Number(b.candidate.sameEngine) - Number(a.candidate.sameEngine) || b.score - a.score || compareId(a.item.id, b.item.id));
}

function rankCandidates(slot: MissingSlot, expected: ModelKey | null, identities: CoreIdentityItem[], harnesses: MatchHarness[],
  modelLists: Map<string, HarnessListModelsResult>, gateways: Map<string, GatewayModels>, capabilities: Map<string, MatchCapabilities | undefined>,
): IdentityReplacementCandidate[] {
  const first = rankTier1ExistingCandidates(slot.hint, expected, identities);

  const second = harnesses.flatMap(harness => {
    const listing = modelLists.get(harness.id);
    if (!listing) return [];
    const engineEfforts = (harness.capabilities ?? capabilities.get(harness.targetId))?.reasoningEfforts;
    const route = suggestedIdentity(slot, harness, listing.models, expected, model =>
      intersectReasoningEfforts(model.reasoningEfforts ?? listing.reasoningEfforts, engineEfforts));
    if (!route) return [];
    return [{ harness, score: route.score, candidate: { key: `harness:${harness.id}:${route.model.id}`, tier: 2, source: 'local-harness', ...route.candidate } as const }];
  }).sort((a, b) => Number(b.score > 0) - Number(a.score > 0) || Number(a.harness.usedBy.length !== 0) - Number(b.harness.usedBy.length !== 0) ||
    sameTarget(slot.hint, b.harness.targetId) - sameTarget(slot.hint, a.harness.targetId) || b.score - a.score || compareId(a.harness.id, b.harness.id));

  const third = [...gateways.values()].flatMap(({ gateway, models }) => {
    const { id: gatewayId, name: gatewayName } = gateway;
    const gatewayEntryKind = gateway.entryKind ?? 'provider';
    const ingressProtocols = getGatewayIngressProtocols(gateway);
    return harnesses.flatMap(harness => {
      const caps = harness.capabilities ?? capabilities.get(harness.targetId);
      const compatible = ingressProtocols.filter(protocol => caps?.supportedModelProtocols?.includes(protocol));
      if (!compatible.length) return [];
      const listing = modelLists.get(harness.id);
      const route = suggestedIdentity(slot, harness, models, expected, model => {
        const listed = listing && bestModel(listing.models, normalizeModelKey(model.id))?.model;
        return intersectReasoningEfforts(listed?.reasoningEfforts ?? listing?.reasoningEfforts, caps?.reasoningEfforts);
      });
      if (!route) return [];
      const nativeProtocol = compatible.find(protocol => route.model.protocols.includes(protocol));
      const protocol = nativeProtocol ?? compatible[0];
      return [{ score: route.score, native: !!nativeProtocol, group: gatewayEntryKind === 'group', candidate: {
        key: `gateway:${gatewayId}:${harness.id}:${route.model.id}`, tier: 3, source: 'gateway-harness',
        gatewayId, gatewayName, gatewayEntryKind, protocol, ...route.candidate,
      } as const }];
    });
  }).sort((a, b) => Number(b.score > 0) - Number(a.score > 0) || Number(b.native) - Number(a.native) || Number(b.group) - Number(a.group) ||
    sameTarget(slot.hint, b.candidate.targetId) - sameTarget(slot.hint, a.candidate.targetId) ||
    compareId(a.candidate.gatewayId, b.candidate.gatewayId) || compareId(a.candidate.harnessId, b.candidate.harnessId));
  const candidates = [...first.map(row => row.candidate), ...second.map(row => row.candidate), ...third.map(row => row.candidate)];
  return [...candidates.filter(row => row.sameModel), ...candidates.filter(row => !row.sameModel)];
}

function marketTargetUsable(inventory: Awaited<ReturnType<typeof readMarketHarnesses>>, interactiveOnly: boolean) {
  return (targetId?: string) => !interactiveOnly || !targetId || inventory.capabilities.get(targetId)?.dispatchOnly !== true;
}

const readyHarness = (row: MatchHarness) => row.available && row.granted !== false;
const supportsModelOverride = (row: MatchHarness, capabilities: Map<string, MatchCapabilities | undefined>) =>
  (row.capabilities?.modelOverride ?? capabilities.get(row.targetId)?.modelOverride) !== false;

function usableNamedIdentities(identities: CoreIdentityItem[], harnesses: readonly MatchHarness[], usable: (targetId?: string) => boolean) {
  const ready = new Map(harnesses.filter(readyHarness).map(({ id, targetId }) => [id, targetId]));
  return identities.flatMap(row => {
    const targetId = ready.get(row.harnessId ?? '');
    return targetId && usable(targetId) && !row.default && !row.pendingSetup && !row.issues.some(issue => issue.severity === 'error')
      ? [{ ...row, targetId }] : [];
  });
}

export type FallbackInventory = {
  resources: readonly Resource[];
  exact: ReadonlyMap<string, { name: string }>;
  existing: CoreIdentityItem[];
  harnesses: MatchHarness[];
  capabilities: Map<string, MatchCapabilities | undefined>;
};

export async function readFallbackInventory(home: string, host: PluginHostBridge, interactiveOnly: boolean): Promise<FallbackInventory> {
  const [{ resources }, inventory, { identities }] = await Promise.all([
    readCatalog(home, ['identity', 'harness']),
    readMarketHarnesses(home, host),
    host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: false }),
  ]);
  const usable = marketTargetUsable(inventory, interactiveOnly);
  const ready = new Set(inventory.harnesses.filter(row => readyHarness(row) && usable(row.targetId)).map(row => row.id));
  const unready = new Set(identities.filter(row => row.pendingSetup || row.issues.some(issue => issue.severity === 'error')).map(row => row.id));
  const exact = new Map(resources.flatMap(row => {
    return row.kind === 'identity' && row.harness && ready.has(row.harness) && !unready.has(row.id)
      ? [[row.id, { name: row.name }] as const] : [];
  }));
  return { resources, exact, existing: usableNamedIdentities(identities, inventory.harnesses, usable),
    harnesses: inventory.harnesses.filter(row => usable(row.targetId)), capabilities: inventory.capabilities };
}

function auditIdentity(ref: CoreIdentityRef, hint: MarketIdentityHint | undefined, inventory: FallbackInventory | undefined,
  position: number, derivable: boolean): SeatChainEntryAudit {
  const id = ref.identity ?? ref.harness;
  const entry = { position, role: position === 0 ? 'primary' as const : 'fallback' as const, templateIdentityId: id,
    ...(position > 0 && { fallbackRank: position }), ...(hint && { hint }) };
  if (ref.harness) {
    const harness = inventory?.harnesses.find(row => row.id === ref.harness && readyHarness(row));
    return harness ? { ...entry, status: 'exact', resolvedIdentityName: harness.name, resolvedRef: ref }
      : { ...entry, status: 'missing' };
  }
  const exact = inventory?.exact.get(id);
  if (exact) return { ...entry, status: 'exact', resolvedIdentityId: id, resolvedIdentityName: exact.name, resolvedRef: ref };
  const model = normalizeModelKey(hint?.model);
  const match = model && inventory && rankTier1ExistingCandidates(hint, model, inventory.existing).find(row => row.score > 0)?.item;
  if (match) return { ...entry, status: 'matched-existing', resolvedIdentityId: match.id, resolvedIdentityName: match.name,
    resolvedRef: { identity: match.id } };
  return { ...entry, status: derivable ? 'derivable' : 'missing' };
}

function seatChainEntries(slot: MarketIdentitySlot, inventory?: FallbackInventory, derivable = false): SeatChainEntryAudit[] {
  const entries: SeatChainEntryAudit[] = [];
  if (slot.missingIdentityId) entries.push(auditIdentity({ identity: slot.missingIdentityId }, slot.hint, inventory, 0, derivable));
  else if (slot.harnessId) entries.push(auditIdentity({ harness: slot.harnessId }, slot.hint, inventory, 0, false));
  for (const [index, id] of (slot.fallbackIdentities ?? []).entries()) {
    const ref = resolveFallbackRef(inventory?.resources ?? [], id);
    entries.push(auditIdentity(ref, slot.fallbackIdentityHints?.[id], inventory, index + 1, false));
  }
  return entries;
}

function chainHasMissing(entries: readonly SeatChainEntryAudit[]) {
  return entries.some(entry => entry.status === 'missing' || entry.status === 'derivable');
}

export async function inspectSeatIdentityChains(home: string, host: PluginHostBridge, slots: readonly MarketIdentitySlot[], interactiveOnly: boolean) {
  const inventory = slots.length ? await readFallbackInventory(home, host, interactiveOnly) : undefined;
  const missing = slots.filter(slot => slot.missingIdentityId ? !inventory?.exact.has(slot.missingIdentityId)
    : !inventory?.harnesses.some(row => row.id === slot.harnessId && readyHarness(row)))
    .map(slot => ({ ...slot, missingIdentityId: slot.missingIdentityId ?? slot.harnessId ?? slot.slotKey }));
  const missingIdentitySlots = await scanMissingIdentitySlots(home, host, missing, interactiveOnly, inventory, referencedIdentityIds(slots));
  const derivable = new Set(missingIdentitySlots.filter(slot => slot.candidates.some(candidate => candidate.tier > 1 && candidate.sameModel)).map(slot => slot.slotKey));
  const seatChains = slots.flatMap(slot => {
    const { slotKey, slotLabel, role } = slot;
    const entries = seatChainEntries(slot, inventory, derivable.has(slotKey));
    return entries.length ? [{ slotKey, slotLabel, ...(role && { role }), entries,
      hasMissing: chainHasMissing(entries) }] : [];
  });
  return { seatChains, missingIdentitySlots };
}

export async function auditSeatIdentityChains(home: string, host: PluginHostBridge,
  slots: readonly MarketIdentitySlot[], interactiveOnly: boolean): Promise<SeatChainAudit[]> {
  return (await inspectSeatIdentityChains(home, host, slots, interactiveOnly)).seatChains;
}

export async function scanMissingIdentitySlots(
  home: string, host: PluginHostBridge, slots: readonly MissingSlot[], interactiveOnly: boolean, inventory?: FallbackInventory,
  reservedIds = referencedIdentityIds(slots),
): Promise<MissingIdentitySlot[]> {
  if (!slots.length) return [];
  const [local, gateways] = await Promise.all([
    inventory ?? readFallbackInventory(home, host, interactiveOnly),
    readMarketGateways(home, host),
  ]);
  const { capabilities, existing } = local;
  const byId = new Map(local.harnesses.map(row => [row.id, row]));
  const harnesses = [...byId.values()].filter(row => readyHarness(row) && supportsModelOverride(row, capabilities));
  const modelLists = new Map<string, HarnessListModelsResult>();
  await Promise.all(harnesses.map(async ({ id }) => {
    const models = await readModelList(host, id);
    if (models) modelLists.set(id, models);
  }));

  const availableIds = new Map<string, Promise<string>>();
  return Promise.all(slots.map(async slot => {
    const model = normalizeModelKey(slot.hint?.model);
    const ranked = rankCandidates(slot, model, existing, harnesses, modelLists, gateways, capabilities);
    const candidates = await Promise.all(ranked.map(async candidate => {
      if (candidate.tier === 1) return candidate;
      const preferred = candidate.suggestedIdentityId;
      const available = availableIds.get(preferred) ?? useAvailableIdentityId(home, preferred, reservedIds, id => id);
      availableIds.set(preferred, available);
      return { ...candidate, suggestedIdentityId: await available };
    }));
    return { ...slot, candidates };
  }));
}

type Binding = CoreIdentityRef;

export function resolveSeatChainImport({ slot, explicitBinding, inventory, policy, confirmed, interactiveOnly }: {
  slot: MarketIdentitySlot; explicitBinding?: Binding; inventory?: FallbackInventory; policy: MissingIdentityPolicy;
  confirmed: boolean; interactiveOnly: boolean;
}): { binding?: Binding; identityHint?: MarketIdentityHint; fallbackIdentities?: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>; primaryMissing: boolean } {
  const entries = seatChainEntries(slot, inventory);
  const primary = entries.find(entry => entry.role === 'primary');
  const clear = policy === 'clear' && (confirmed || !primary || chainHasMissing(entries));
  const original = slot.missingIdentityId ? { identity: slot.missingIdentityId } : slot.harnessId ? { harness: slot.harnessId } : undefined;
  const retainPrimary = !clear || primary?.status === 'exact' || primary?.status === 'matched-existing';
  let binding = explicitBinding ?? (retainPrimary ? original : undefined);
  let primaryMissing = !explicitBinding && primary?.status !== 'exact';
  let identityHint = slot.hint;
  const fallbacks = new Map<string, MarketIdentityHint | undefined>();
  for (const entry of entries.filter(row => row.role === 'fallback')) {
    const ref = clear ? entry.resolvedRef : resolveFallbackRef(inventory?.resources ?? [], entry.templateIdentityId);
    if (!ref) continue;
    const id = ref.identity ?? ref.harness;
    if (fallbacks.has(id) || id === (ref.identity ? binding?.identity : binding?.harness)) continue;
    if (!binding && clear) {
      binding = ref;
      primaryMissing = false;
      identityHint = entry.hint;
    } else fallbacks.set(id, entry.hint);
    if (fallbacks.size === 8) break;
  }
  if (!interactiveOnly) binding ??= original;
  const fallbackIdentities = [...fallbacks.keys()];
  const fallbackIdentityHints = parseFallbackIdentityHints(Object.fromEntries(fallbacks), fallbackIdentities);
  return { binding, identityHint, primaryMissing, ...(fallbackIdentities.length && { fallbackIdentities }),
    ...(fallbackIdentityHints && { fallbackIdentityHints }) };
}

type DerivedIdentity = { id: string; name: string };
type IdentitySelection = { slot: MarketIdentitySlot; resolution: Exclude<IdentityResolution, { mode: 'keep' }> };
type IdentityResolutionPlan = { selected: IdentitySelection[]; reservedIds: ReadonlySet<string> };

export async function preflightIdentityResolutions(home: string, host: PluginHostBridge, slots: readonly MarketIdentitySlot[],
  resolutions: Readonly<Record<string, IdentityResolution>>, interactiveOnly: boolean): Promise<IdentityResolutionPlan> {
  const byKey = new Map(slots.map(slot => [slot.slotKey, slot]));
  const selected = Object.entries(resolutions).flatMap(([key, resolution]) => {
    const slot = byKey.get(key);
    if (!slot) throw invalidArgument('Unknown template identity slot.', { slotKey: key });
    return resolution.mode === 'keep' ? [] : [{ slot, resolution }];
  });
  const plan = { selected, reservedIds: referencedIdentityIds(slots) };
  if (!selected.length) return plan;

  const hasGateway = selected.some(({ resolution }) => resolution.mode === 'derive-gateway');
  const reuse = selected.some(({ resolution }) => resolution.mode === 'existing');
  const [{ resources }, inventory, gateways, existing] = await Promise.all([
    readCatalog(home, hasGateway ? ['identity', 'harness', 'gateway'] : ['identity', 'harness']),
    readMarketHarnesses(home, host),
    hasGateway ? readMarketGateways(home, host) : undefined,
    reuse ? host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: false }) : undefined,
  ]);
  const listings = new Map<string, Promise<HarnessListModelsResult | undefined>>();
  for (const choice of selected) {
    const { slot, resolution } = choice;
    let harnessId: string;
    if (resolution.mode === 'existing') {
      const identity = resources.find(row => row.kind === 'identity' && row.id === resolution.identityId);
      if (identity?.kind !== 'identity') throw notFound('Replacement identity not found.', { slotKey: slot.slotKey });
      const status = existing?.identities.find(row => row.id === identity.id);
      if (!identity.harness || status?.pendingSetup || status?.issues.some(issue => issue.severity === 'error'))
        throw failedPrecondition('请先为该身份配置可用引擎。', { code: 'HARNESS_UNCONFIGURED', slotKey: slot.slotKey });
      harnessId = identity.harness;
    } else harnessId = resolution.harnessId;
    const harness = resources.find(row => row.kind === 'harness' && row.id === harnessId);
    if (harness?.kind !== 'harness') throw notFound('Replacement Harness not found.', { slotKey: slot.slotKey, harnessId });
    const engine = inventory.harnesses.find(row => row.id === harnessId);
    const caps = engine?.capabilities ?? inventory.capabilities.get(harness.targetId);
    if (interactiveOnly && caps?.dispatchOnly === true)
      throw notSupported('此 Harness 仅支持群聊派发，请选择可等待回复的身份。', { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId: harness.targetId });
    if (!engine || !readyHarness(engine))
      throw failedPrecondition('所选引擎当前不可用。', { code: 'HARNESS_UNCONFIGURED', slotKey: slot.slotKey, harnessId });
    const isDerivation = resolution.mode === 'derive-harness' || resolution.mode === 'derive-gateway';
    if (isDerivation && !supportsModelOverride(engine, inventory.capabilities)) {
      throw notSupported('所选引擎不支持指定模型。', { slotKey: slot.slotKey, harnessId });
    }
    if (resolution.mode === 'derive-gateway') {
      const gateway = resources.find(row => row.kind === 'gateway' && row.id === resolution.gatewayId);
      if (gateway?.kind !== 'gateway') throw notFound('Replacement gateway not found.', { gatewayId: resolution.gatewayId });
      if (!getGatewayIngressProtocols(gateway).some(protocol => caps?.supportedModelProtocols?.includes(protocol)))
        throw failedPrecondition('Gateway protocol is incompatible with the engine.', { code: 'GATEWAY_PROTOCOL_INCOMPATIBLE' });
      const entry = gateways?.get(gateway.id);
      const requiresListedModel = entry && isGatewayGroup(entry.gateway)
        && (Boolean(entry.gateway.virtualModels?.length) || entry.models.length > 0);
      if (!entry || (requiresListedModel && !entry.models.some(model => model.id === resolution.model)))
        throw failedPrecondition('Replacement gateway is not authorized.', { code: 'GATEWAY_AUTH_REQUIRED', gatewayId: gateway.id });
    }
    if (isDerivation && resolution.reasoningEffort !== undefined) {
      const read = listings.get(harnessId) ?? readModelList(host, harnessId);
      listings.set(harnessId, read);
      const listing = await read;
      const model = listing && bestModel(listing.models, normalizeModelKey(resolution.model))?.model;
      const supported = intersectReasoningEfforts(model?.reasoningEfforts ?? listing?.reasoningEfforts, caps?.reasoningEfforts);
      const { value } = clampReasoningEffort(resolution.reasoningEffort, supported);
      const engineSpelling = value && caps?.reasoningEfforts?.find(level => level.toLowerCase() === value.toLowerCase());
      choice.resolution = { ...resolution, reasoningEffort: engineSpelling ?? value };
    }
  }
  return plan;
}

export async function executeIdentityResolutions(home: string, host: PluginHostBridge, { selected, reservedIds }: IdentityResolutionPlan) {
  const bindings = new Map<string, Binding>();
  const derived = new Map<string, DerivedIdentity>();
  for (const { slot, resolution } of selected) {
    const { slotKey } = slot;
    if (resolution.mode === 'existing') { bindings.set(slotKey, { identity: resolution.identityId }); continue; }
    if (resolution.mode === 'harness') { bindings.set(slotKey, { harness: resolution.harnessId }); continue; }
    const { mode, harnessId, model, reasoningEffort } = resolution;
    const route = mode === 'derive-gateway' ? { mode: 'gateway', gatewayId: resolution.gatewayId } : { mode: 'native' };
    const key = JSON.stringify([route, harnessId, model, reasoningEffort]);
    let identity = derived.get(key);
    if (!identity) {
      const name = resolution.name ?? slot.hint?.name ?? slot.slotLabel;
      identity = await useAvailableIdentityId(home, resolution.id ?? slotIdentityId(slot, harnessId), reservedIds, id =>
        host.callCapability<DerivedIdentity>('hikoo.core', 'identities.derive', {
          source: { kind: 'harness', harnessId }, id, name, model, route, ...(reasoningEffort && { reasoningEffort }),
        }));
      derived.set(key, identity);
    }
    bindings.set(slotKey, { identity: identity.id });
  }
  return { bindings, derivedIdentities: [...derived.values()].map(({ id, name }) => ({ id, name })) };
}
