import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import {
  isDispatchOnlyIdentity,
  pickPreferredInteractiveIdentity,
  type IdentityOptionSource,
  type InteractiveAdapterCapabilitiesMap,
} from "./identity-options.js";
import type { MissingIdentitySlot } from "./market-identity-replace.js";
import type { MainSectionNavPayload } from "./types.js";

export const ONBOARDING_NAV_ACTIONS = ["new-secretary", "browse-templates"] as const;
export type WrittenOnboardingAction = (typeof ONBOARDING_NAV_ACTIONS)[number];
export const WRITTEN_QUICK_CREATE_ACTIONS = ["new-group"] as const;
export type WrittenQuickCreateAction = (typeof WRITTEN_QUICK_CREATE_ACTIONS)[number];
export type WrittenOneShotNavAction = WrittenOnboardingAction | WrittenQuickCreateAction;
export const ONBOARDING_DEDUPE_TTL_MS = 1500;

export interface OnboardingIntentDedupeRecord {
  key: string;
  at: number;
}

export function isWrittenOnboardingAction(value: unknown): value is WrittenOnboardingAction {
  return ONBOARDING_NAV_ACTIONS.some((action) => action === value);
}

export function isWrittenOneShotNavAction(value: unknown): value is WrittenOneShotNavAction {
  return isWrittenOnboardingAction(value) || WRITTEN_QUICK_CREATE_ACTIONS.some((action) => action === value);
}

export function stripOnboardingParamsFromHash(rawHash: string): string {
  const queryIndex = rawHash.indexOf("?");
  const plainPrefix = rawHash.startsWith("#") ? "#" : "";
  const query = rawHash.slice(queryIndex >= 0 ? queryIndex + 1 : plainPrefix.length);
  const action = new URLSearchParams(`?${query}`).get("action");
  const stripHarnessId = !action || isWrittenOnboardingAction(action);
  const parts = query.split("&");
  // Decode each name and value for matching while preserving the other parameters verbatim.
  const remaining = parts.filter((part) => {
    const param = new URLSearchParams(`?${part}`);
    return !(stripHarnessId && param.has("selectedHarnessId")) && !isWrittenOneShotNavAction(param.get("action"));
  });
  if (remaining.length === parts.length) return rawHash;

  const nextQuery = remaining.join("&");
  if (queryIndex < 0) return nextQuery ? plainPrefix + nextQuery : "";
  const prefix = rawHash.slice(0, queryIndex);
  return nextQuery ? `${prefix}?${nextQuery}` : prefix;
}

export function resolveBrowseTemplatesTarget(_tab?: string | null): { tab: "market"; source: "cloudstone" } {
  return { tab: "market", source: "cloudstone" };
}

export function buildOnboardingDedupeKey(input: MainSectionNavPayload): string {
  const harnessId = isValidHikooId(input.selectedHarnessId) ? input.selectedHarnessId : null;
  const source = input.action === "browse-templates" ? resolveBrowseTemplatesTarget(input.tab).source : null;
  return JSON.stringify([input.action, harnessId, source]);
}

export function consumeOnboardingIntentDedupe(
  prev: OnboardingIntentDedupeRecord | null | undefined,
  next: MainSectionNavPayload,
  nowMs = Date.now(),
  ttlMs = ONBOARDING_DEDUPE_TTL_MS,
): { accepted: boolean; record: OnboardingIntentDedupeRecord } {
  const key = buildOnboardingDedupeKey(next);
  if (prev?.key === key && nowMs - prev.at < ttlMs) {
    return { accepted: false, record: prev };
  }
  return { accepted: true, record: { key, at: nowMs } };
}

function findNativeHarness(identities: readonly IdentityOptionSource[], harnessId?: string): IdentityOptionSource | undefined {
  if (!isValidHikooId(harnessId)) return undefined;
  return identities.find(({ ref, id }) =>
    ref ? ref.harness === harnessId && !ref.identity : id === `harness:${harnessId}`,
  );
}

export function resolveOnboardingSecretaryHarness(
  identities: readonly IdentityOptionSource[],
  adapterCapabilities: InteractiveAdapterCapabilitiesMap | undefined,
  selectedHarnessId?: string,
): {
  identityKey: string;
  matched: boolean;
  fallbackReason: "matched" | "not-requested" | "not-found" | "dispatch-only" | "no-engines";
} {
  const selected = findNativeHarness(identities, selectedHarnessId);
  if (selected && !isDispatchOnlyIdentity(selected, adapterCapabilities)) {
    return { identityKey: `harness:${selectedHarnessId}`, matched: true, fallbackReason: "matched" };
  }

  const identityKey = pickPreferredInteractiveIdentity(identities, adapterCapabilities, {
    preferredTag: "秘书",
    allowWithIssues: false,
  });
  if (selected) return { identityKey, matched: false, fallbackReason: "dispatch-only" };
  if (!identityKey) return { identityKey, matched: false, fallbackReason: "no-engines" };
  return {
    identityKey,
    matched: false,
    fallbackReason: isValidHikooId(selectedHarnessId) ? "not-found" : "not-requested",
  };
}

export function hasAvailableHarness(identities: readonly IdentityOptionSource[], selectedHarnessId?: string): boolean {
  return findNativeHarness(identities, selectedHarnessId) !== undefined;
}

export function prioritizeSlotsForHarness(
  slots: readonly MissingIdentitySlot[],
  selectedHarnessId?: string,
  available?: boolean,
): readonly MissingIdentitySlot[] {
  if (available === false || !isValidHikooId(selectedHarnessId)) return slots;
  const prioritized = slots.map((slot) => {
    if (!slot.candidates.some((candidate) => candidate.harnessId === selectedHarnessId)) return slot;

    const candidates = [...slot.candidates];
    for (const tier of new Set(candidates.map((candidate) => candidate.tier))) {
      const ranked = slot.candidates
        .filter((candidate) => candidate.tier === tier)
        .sort((left, right) => Number(right.harnessId === selectedHarnessId) - Number(left.harnessId === selectedHarnessId));
      let rank = 0;
      for (const [index, candidate] of slot.candidates.entries()) {
        if (candidate.tier === tier) candidates[index] = ranked[rank++];
      }
    }
    return candidates.some((candidate, index) => candidate !== slot.candidates[index]) ? { ...slot, candidates } : slot;
  });
  return prioritized.some((slot, index) => slot !== slots[index]) ? prioritized : slots;
}

export function prioritizeLocalIdentitiesForHarness<T extends { id: string }>(
  options: readonly T[],
  identities: readonly IdentityOptionSource[],
  selectedHarnessId?: string,
): { options: readonly T[]; preferredOptionIds: ReadonlySet<string> } {
  if (!hasAvailableHarness(identities, selectedHarnessId)) return { options, preferredOptionIds: new Set() };

  const preferredIds = new Set([`harness:${selectedHarnessId}`]);
  for (const item of identities) {
    if (item.harnessId !== selectedHarnessId) continue;
    if (item.ref?.identity) preferredIds.add(`identity:${item.ref.identity}`);
    else if (item.id?.startsWith("identity:")) preferredIds.add(item.id);
  }

  const preferredOptions = options.filter(({ id }) => preferredIds.has(id));
  const preferredOptionIds = new Set(preferredOptions.map(({ id }) => id));
  if (!preferredOptions.length) return { options, preferredOptionIds };
  return {
    options: [...preferredOptions, ...options.filter(({ id }) => !preferredOptionIds.has(id))],
    preferredOptionIds,
  };
}
