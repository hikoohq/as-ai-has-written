import type { GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import {
  clampReasoningEffort,
  matchNormalizedModelKey,
  normalizeModelKey,
  type ClampReasoningEffortResult,
} from "@hikoo-core/ai-weaver-ui/react";
import { MAX_FALLBACK_IDENTITIES, type FallbackPolicyConfig } from "./member-fallback.js";
import { memberDisplayName } from "./types.js";

/** Fallback visible label for identity slots with no resolved or template name; raw IDs stay in tooltips. */
export const UNNAMED_IDENTITY_LABEL = "未命名身份";

export interface MarketIdentityHint {
  name?: string;
  harness?: string;
  model?: string;
  reasoningEffort?: string;
}

export type MissingIdentityPolicy = "clear" | "keep";
export const DEFAULT_MISSING_IDENTITY_POLICY: MissingIdentityPolicy = "keep";

export interface SeatChainEntryAudit {
  position: number;
  role: "primary" | "fallback";
  fallbackRank?: number;
  templateIdentityId: string;
  hint?: MarketIdentityHint;
  status: "exact" | "matched-existing" | "derivable" | "missing";
  resolvedIdentityId?: string;
  resolvedIdentityName?: string;
}

export interface SeatChainAudit {
  slotKey: string;
  slotLabel: string;
  role?: string;
  entries: SeatChainEntryAudit[];
  hasMissing: boolean;
}

export interface RouteModelOption {
  id: string;
  label?: string;
  supportedEfforts?: string[];
}

export type IdentityReplacementCandidate =
  | {
      key: string;
      tier: 1;
      source: "existing-identity";
      identityId: string;
      name: string;
      harnessId: string;
      targetId?: string;
      model?: string;
      reasoningEffort?: string;
      exactEffortMatch: boolean;
      gatewayName?: string;
      sameModel?: boolean;
      sameEngine?: boolean;
      recommendedHarness?: string;
      recommendedEffort?: string;
      effortDiffers?: boolean;
    }
  | {
      key: string;
      tier: 2;
      source: "local-harness";
      harnessId: string;
      harnessName: string;
      targetId: string;
      model: string;
      reasoningEffort?: string;
      suggestedIdentityId: string;
      suggestedName: string;
      sameModel?: boolean;
      requestedReasoningEffort?: string;
      effortClamped?: boolean;
      supportedEfforts?: string[];
      availableModels?: RouteModelOption[];
    }
  | {
      key: string;
      tier: 3;
      source: "gateway-harness";
      gatewayId: string;
      gatewayName: string;
      gatewayEntryKind: "provider" | "group";
      protocol: GatewayProtocol;
      harnessId: string;
      harnessName: string;
      targetId: string;
      model: string;
      reasoningEffort?: string;
      suggestedIdentityId: string;
      suggestedName: string;
      sameModel?: boolean;
      requestedReasoningEffort?: string;
      effortClamped?: boolean;
      supportedEfforts?: string[];
      availableModels?: RouteModelOption[];
    };

export interface MissingIdentitySlot {
  slotKey: string;
  slotLabel: string;
  role?: string;
  missingIdentityId: string;
  hint?: MarketIdentityHint;
  candidates: IdentityReplacementCandidate[];
}

export type IdentityResolutionChoice =
  | { mode: "keep" }
  | { mode: "existing"; identityId: string }
  | { mode: "harness"; harnessId: string }
  | {
      mode: "derive-harness";
      harnessId: string;
      model: string;
      reasoningEffort?: string;
      name?: string;
      id?: string;
    }
  | {
      mode: "derive-gateway";
      gatewayId: string;
      harnessId: string;
      model: string;
      reasoningEffort?: string;
      name?: string;
      id?: string;
    };

export interface SlotReplacementState {
  /** Selected candidate key, "manual", or "keep". */
  selectedKey: string;
  /** Manual local identity key ("identity:<id>" | "harness:<id>") when selectedKey === "manual". */
  manualKey: string;
  resolution: IdentityResolutionChoice;
}

export type SlotReplacementMap = Record<string, SlotReplacementState>;

export interface PlannedDerivedIdentity {
  dedupeKey: string;
  source: "local-harness" | "gateway-harness";
  suggestedId: string;
  suggestedName: string;
  harnessId: string;
  harnessName?: string;
  gatewayId?: string;
  gatewayName?: string;
  model: string;
  reasoningEffort?: string;
  requestedReasoningEffort?: string;
  effortClamped?: boolean;
  slotLabels: string[];
}

export type RouteEffortClampResult = ClampReasoningEffortResult;

export function clampRouteReasoningEffort(
  requested: string | undefined,
  supported: readonly string[] | undefined,
): RouteEffortClampResult {
  return clampReasoningEffort(requested, supported);
}

export function isSameModelCandidate(candidate: IdentityReplacementCandidate): boolean {
  return candidate.sameModel !== false;
}

/**
 * Orders candidates so same-model matches across all tiers (Tier 1 -> 2 -> 3) come first,
 * followed by non-same-model substitutes preserving intra-group order.
 */
export function partitionSlotCandidates(candidates: readonly IdentityReplacementCandidate[]): {
  sameModel: IdentityReplacementCandidate[];
  substitutes: IdentityReplacementCandidate[];
} {
  const sameModel: IdentityReplacementCandidate[] = [];
  const substitutes: IdentityReplacementCandidate[] = [];
  for (const cand of candidates) {
    if (isSameModelCandidate(cand)) sameModel.push(cand);
    else substitutes.push(cand);
  }
  return { sameModel, substitutes };
}

export interface CandidateLiveView {
  activeModel?: string;
  activeEffort?: string;
  activeSameModel: boolean;
  requestedEffort?: string;
  isClamped: boolean;
  isEffortUnsupportedEmpty: boolean;
}

/**
 * Single source of truth for a candidate card's live model, same-model badge, and Contract A
 * clamping state (recomputed immediately when the user switches derived route models).
 */
export function resolveCandidateLiveView(
  candidate: IdentityReplacementCandidate,
  slot: Pick<MissingIdentitySlot, "hint">,
  state: SlotReplacementState,
): CandidateLiveView {
  const checked = state.selectedKey === candidate.key;
  if (candidate.tier === 1) {
    return {
      activeModel: candidate.model,
      activeEffort: candidate.reasoningEffort,
      activeSameModel: isSameModelCandidate(candidate),
      requestedEffort: candidate.recommendedEffort ?? slot.hint?.reasoningEffort,
      isClamped: false,
      isEffortUnsupportedEmpty: false,
    };
  }

  const isDerivedSelected =
    checked && (state.resolution.mode === "derive-harness" || state.resolution.mode === "derive-gateway");
  const activeModel =
    isDerivedSelected && (state.resolution.mode === "derive-harness" || state.resolution.mode === "derive-gateway")
      ? state.resolution.model
      : candidate.model;
  const activeEffort =
    isDerivedSelected && (state.resolution.mode === "derive-harness" || state.resolution.mode === "derive-gateway")
      ? state.resolution.reasoningEffort
      : candidate.reasoningEffort;

  const expectedModel = normalizeModelKey(slot.hint?.model);
  const activeSameModel =
    isDerivedSelected && activeModel !== candidate.model
      ? Boolean(expectedModel && matchNormalizedModelKey(expectedModel, activeModel) > 0)
      : isSameModelCandidate(candidate);

  const requestedEffort = candidate.requestedReasoningEffort ?? slot.hint?.reasoningEffort;
  const matchedModelOpt = candidate.availableModels?.find((m) => m.id === activeModel);
  const supportedEfforts = matchedModelOpt ? matchedModelOpt.supportedEfforts : candidate.supportedEfforts;
  const liveClamp =
    requestedEffort && supportedEfforts !== undefined
      ? clampReasoningEffort(requestedEffort, supportedEfforts)
      : undefined;
  const isClamped = Boolean(
    (liveClamp ? liveClamp.clamped : Boolean(candidate.effortClamped)) && requestedEffort && activeEffort,
  );
  const isEffortUnsupportedEmpty = Boolean(
    requestedEffort &&
      !activeEffort &&
      (liveClamp?.reason === "unsupported-empty" ||
        (supportedEfforts !== undefined && supportedEfforts.length === 0)),
  );

  return {
    activeModel,
    activeEffort,
    activeSameModel,
    requestedEffort,
    isClamped,
    isEffortUnsupportedEmpty,
  };
}

export const KEEP_SELECTION_KEY = "keep";
export const MANUAL_SELECTION_KEY = "manual";

export function makeKeepSelection(): SlotReplacementState {
  return {
    selectedKey: KEEP_SELECTION_KEY,
    manualKey: "",
    resolution: { mode: "keep" },
  };
}

/**
 * Initialize per-slot selections to explicit "keep" (never silently opt into replacing
 * or deriving local identities without user action).
 */
export function createInitialSlotSelections(slots: readonly MissingIdentitySlot[]): SlotReplacementMap {
  const map: SlotReplacementMap = {};
  for (const slot of slots) {
    map[slot.slotKey] = makeKeepSelection();
  }
  return map;
}

function resolutionFromCandidate(candidate: IdentityReplacementCandidate): IdentityResolutionChoice {
  if (candidate.tier === 1) {
    return { mode: "existing", identityId: candidate.identityId };
  }
  if (candidate.tier === 2) {
    return {
      mode: "derive-harness",
      harnessId: candidate.harnessId,
      model: candidate.model,
      ...(candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
      ...(candidate.suggestedName ? { name: candidate.suggestedName } : {}),
      ...(candidate.suggestedIdentityId ? { id: candidate.suggestedIdentityId } : {}),
    };
  }
  return {
    mode: "derive-gateway",
    gatewayId: candidate.gatewayId,
    harnessId: candidate.harnessId,
    model: candidate.model,
    ...(candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
    ...(candidate.suggestedName ? { name: candidate.suggestedName } : {}),
    ...(candidate.suggestedIdentityId ? { id: candidate.suggestedIdentityId } : {}),
  };
}

export function selectCandidateForSlot(
  prev: SlotReplacementMap,
  slotKey: string,
  candidate: IdentityReplacementCandidate,
): SlotReplacementMap {
  const current = prev[slotKey] ?? makeKeepSelection();
  return {
    ...prev,
    [slotKey]: {
      ...current,
      selectedKey: candidate.key,
      resolution: resolutionFromCandidate(candidate),
    },
  };
}

/**
 * Switches the target model on an already-selected Tier 2/3 derivation route (allowing any
 * substitute model supported by that route) and re-clamps reasoningEffort per Contract A.
 */
export function updateDerivedCandidateModel(
  prev: SlotReplacementMap,
  slotKey: string,
  candidate: Extract<IdentityReplacementCandidate, { tier: 2 | 3 }>,
  nextModelId: string,
  requestedReasoningEffort?: string,
): SlotReplacementMap {
  const trimmedModel = nextModelId.trim();
  if (!trimmedModel) return prev;
  const current = prev[slotKey] ?? makeKeepSelection();
  const matchedModel = candidate.availableModels?.find((item) => item.id === trimmedModel);
  const supportedEfforts = matchedModel ? matchedModel.supportedEfforts : candidate.supportedEfforts;
  const requested = requestedReasoningEffort?.trim() || candidate.requestedReasoningEffort?.trim();
  const clamped = clampRouteReasoningEffort(requested, supportedEfforts);
  const base = resolutionFromCandidate(candidate);
  if (base.mode !== "derive-harness" && base.mode !== "derive-gateway") return prev;
  const nextResolution: IdentityResolutionChoice =
    base.mode === "derive-harness"
      ? {
          mode: "derive-harness",
          harnessId: base.harnessId,
          model: trimmedModel,
          ...(clamped.value ? { reasoningEffort: clamped.value } : {}),
          ...(base.name ? { name: base.name } : {}),
          ...(base.id ? { id: base.id } : {}),
        }
      : {
          mode: "derive-gateway",
          gatewayId: base.gatewayId,
          harnessId: base.harnessId,
          model: trimmedModel,
          ...(clamped.value ? { reasoningEffort: clamped.value } : {}),
          ...(base.name ? { name: base.name } : {}),
          ...(base.id ? { id: base.id } : {}),
        };
  return {
    ...prev,
    [slotKey]: {
      ...current,
      selectedKey: candidate.key,
      resolution: nextResolution,
    },
  };
}

export function selectKeepForSlot(prev: SlotReplacementMap, slotKey: string): SlotReplacementMap {
  const current = prev[slotKey] ?? makeKeepSelection();
  return {
    ...prev,
    [slotKey]: {
      ...current,
      selectedKey: KEEP_SELECTION_KEY,
      resolution: { mode: "keep" },
    },
  };
}

function resolutionFromManualIdentityKey(manualKey: string): IdentityResolutionChoice {
  const trimmed = manualKey.trim();
  if (trimmed.startsWith("identity:") && trimmed.length > "identity:".length) {
    return { mode: "existing", identityId: trimmed.slice("identity:".length) };
  }
  if (trimmed.startsWith("harness:") && trimmed.length > "harness:".length) {
    return { mode: "harness", harnessId: trimmed.slice("harness:".length) };
  }
  return { mode: "keep" };
}

export function selectManualForSlot(
  prev: SlotReplacementMap,
  slotKey: string,
  manualKey: string,
): SlotReplacementMap {
  const trimmed = manualKey.trim();
  return {
    ...prev,
    [slotKey]: {
      selectedKey: MANUAL_SELECTION_KEY,
      manualKey: trimmed,
      resolution: resolutionFromManualIdentityKey(trimmed),
    },
  };
}

export function applyTopRecommendations(
  prev: SlotReplacementMap,
  slots: readonly MissingIdentitySlot[],
): SlotReplacementMap {
  const next: SlotReplacementMap = { ...prev };
  for (const slot of slots) {
    const top = slot.candidates.find(isSameModelCandidate);
    if (!top) continue;
    const current = next[slot.slotKey] ?? makeKeepSelection();
    next[slot.slotKey] = {
      ...current,
      selectedKey: top.key,
      resolution: resolutionFromCandidate(top),
    };
  }
  return next;
}

function derivationDedupeKey(res: Extract<IdentityResolutionChoice, { mode: "derive-harness" | "derive-gateway" }>): string {
  return JSON.stringify([
    res.mode,
    res.harnessId,
    res.mode === "derive-gateway" ? res.gatewayId : "",
    res.model.trim().toLowerCase(),
    res.reasoningEffort?.trim().toLowerCase() ?? "",
  ]);
}

/**
 * Deduplicate planned local identity creations using the exact same semantic key
 * as the backend batch deduplication (mode + harnessId + gatewayId + model + reasoningEffort).
 */
export function summarizePlannedDerivations(
  slots: readonly MissingIdentitySlot[],
  selections: SlotReplacementMap,
): PlannedDerivedIdentity[] {
  const byKey = new Map<string, PlannedDerivedIdentity>();
  const ordered: PlannedDerivedIdentity[] = [];

  for (const slot of slots) {
    const state = selections[slot.slotKey];
    const res = state?.resolution;
    if (!res || (res.mode !== "derive-harness" && res.mode !== "derive-gateway")) continue;

    const key = derivationDedupeKey(res);
    const existing = byKey.get(key);
    const label = slot.slotLabel.trim() || slot.slotKey;
    if (existing) {
      if (!existing.slotLabels.includes(label)) existing.slotLabels.push(label);
      continue;
    }

    const matchedCandidate = slot.candidates.find((c) => c.key === state.selectedKey);
    const liveView = matchedCandidate ? resolveCandidateLiveView(matchedCandidate, slot, state) : undefined;
    const requestedEffort = liveView?.requestedEffort ?? slot.hint?.reasoningEffort;
    const effortClamped = Boolean(liveView?.isClamped);
    const entry: PlannedDerivedIdentity = {
      dedupeKey: key,
      source: res.mode === "derive-harness" ? "local-harness" : "gateway-harness",
      suggestedId:
        res.id ||
        (matchedCandidate && matchedCandidate.tier !== 1 ? matchedCandidate.suggestedIdentityId : "") ||
        `${slot.missingIdentityId}-${res.harnessId}`,
      suggestedName:
        res.name ||
        (matchedCandidate && matchedCandidate.tier !== 1 ? matchedCandidate.suggestedName : "") ||
        slot.hint?.name ||
        slot.missingIdentityId,
      harnessId: res.harnessId,
      harnessName:
        matchedCandidate && matchedCandidate.tier !== 1 ? matchedCandidate.harnessName : res.harnessId,
      ...(res.mode === "derive-gateway"
        ? {
            gatewayId: res.gatewayId,
            gatewayName:
              matchedCandidate && matchedCandidate.tier === 3 ? matchedCandidate.gatewayName : res.gatewayId,
          }
        : {}),
      model: res.model,
      ...(res.reasoningEffort ? { reasoningEffort: res.reasoningEffort } : {}),
      ...(requestedEffort ? { requestedReasoningEffort: requestedEffort } : {}),
      ...(effortClamped ? { effortClamped: true } : {}),
      slotLabels: [label],
    };
    byKey.set(key, entry);
    ordered.push(entry);
  }

  return ordered;
}

export function countResolvedSlots(
  slots: readonly MissingIdentitySlot[],
  selections: SlotReplacementMap,
): { resolved: number; total: number } {
  let resolved = 0;
  for (const slot of slots) {
    const mode = selections[slot.slotKey]?.resolution.mode ?? "keep";
    if (mode !== "keep") resolved += 1;
  }
  return { resolved, total: slots.length };
}

export function buildTemplateImportResolutions(
  slots: readonly MissingIdentitySlot[],
  selections: SlotReplacementMap,
): Record<string, IdentityResolutionChoice> | undefined {
  if (slots.length === 0) return undefined;
  const out: Record<string, IdentityResolutionChoice> = {};
  let hasNonKeep = false;
  for (const slot of slots) {
    const res = selections[slot.slotKey]?.resolution ?? { mode: "keep" };
    if (res.mode !== "keep") hasNonKeep = true;
    out[slot.slotKey] = res;
  }
  return hasNonKeep ? out : undefined;
}

export function buildSecretaryImportIdentityParams(input: {
  missingSlot?: MissingIdentitySlot | null;
  slotState?: SlotReplacementState | null;
  fallbackManualKey?: string;
}): {
  identityResolution?: IdentityResolutionChoice;
  identity?: string | null;
  harness?: string | null;
} {
  if (input.missingSlot) {
    const res = input.slotState?.resolution ?? { mode: "keep" };
    return { identityResolution: res };
  }
  const manual = input.fallbackManualKey?.trim() ?? "";
  if (!manual) return {};
  if (manual.startsWith("identity:") && manual.length > "identity:".length) {
    return { identity: manual.slice("identity:".length), harness: null };
  }
  if (manual.startsWith("harness:") && manual.length > "harness:".length) {
    return { identity: null, harness: manual.slice("harness:".length) };
  }
  return {};
}

export function resolutionFromManualKey(manualKey?: string): IdentityResolutionChoice | undefined {
  const trimmed = manualKey?.trim() ?? "";
  if (!trimmed) return undefined;
  const resolved = resolutionFromManualIdentityKey(trimmed);
  return resolved.mode === "keep" ? undefined : resolved;
}

export function parseFallbackIdentitiesPreview(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function parseFallbackPolicyPreview(raw: unknown): FallbackPolicyConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode === "auto" ? "auto" : obj.mode === "prompt" ? "prompt" : undefined;
  const maxWaitHours =
    typeof obj.maxWaitHours === "number" &&
    Number.isFinite(obj.maxWaitHours) &&
    obj.maxWaitHours >= 0 &&
    obj.maxWaitHours <= 720
      ? obj.maxWaitHours
      : undefined;
  if (mode === undefined && maxWaitHours === undefined) return undefined;
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(maxWaitHours !== undefined ? { maxWaitHours } : {}),
  };
}

export function shouldRenderSeatChainAuditPanel(
  seatChains: readonly SeatChainAudit[],
  policy?: FallbackPolicyConfig,
): boolean {
  if (policy) return true;
  return seatChains.some((seat) => seat.hasMissing || seat.entries.length > 1);
}

export function formatMarketSlotLabel(
  slotLabel: string | undefined,
  slotKey: string,
  resolvedIdentityName?: string,
): string {
  const base = slotLabel?.trim() || slotKey;
  const name = memberDisplayName({ id: slotKey, name: base }, resolvedIdentityName ?? "");
  if (name && name !== slotKey) return name;
  const stripped = base.replace(/\{identity\}/g, "").replace(/\s+/g, " ").trim();
  return stripped || UNNAMED_IDENTITY_LABEL;
}

export interface SeatChainAuditSummary {
  missingLabels: string[];
  availableLabels: string[];
  promptText: string;
  hasMissing: boolean;
}

function joinNaturalList(items: readonly string[], locale: "zh-CN" | "en"): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (locale === "en") {
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
  }
  if (items.length === 2) return `${items[0]}和${items[1]}`;
  return `${items.slice(0, -1).join("、")}和${items[items.length - 1]}`;
}

function seatEntryLabel(entry: SeatChainEntryAudit, locale: "zh-CN" | "en"): string {
  if (entry.role === "primary") {
    return locale === "en" ? "primary identity" : "主身份";
  }
  const rank = entry.fallbackRank ?? entry.position;
  return locale === "en" ? `fallback #${rank}` : `${rank} 号副身份`;
}

/**
 * Produces a concise human-readable audit summary for a seat's ordered identity chain
 * `[primary, fallback #1, #2, ...]`.
 */
export function summarizeSeatChainAudit(
  audit: SeatChainAudit,
  resolution?: IdentityResolutionChoice,
  locale: "zh-CN" | "en" = "zh-CN",
): SeatChainAuditSummary {
  const missingLabels: string[] = [];
  const availableLabels: string[] = [];
  const hasExplicitPrimary = Boolean(resolution && resolution.mode !== "keep");

  for (const entry of audit.entries) {
    const label = seatEntryLabel(entry, locale);
    const available =
      entry.role === "primary"
        ? hasExplicitPrimary || entry.status === "exact" || entry.status === "matched-existing"
        : entry.status === "exact" || entry.status === "matched-existing";
    if (available) availableLabels.push(label);
    else missingLabels.push(label);
  }

  const hasMissing = missingLabels.length > 0;
  let promptText = "";
  if (hasMissing) {
    const missingStr = joinNaturalList(missingLabels, locale);
    if (availableLabels.length > 0) {
      const availStr = joinNaturalList(availableLabels, locale);
      promptText =
        locale === "en"
          ? `You are missing ${missingStr}, but you have ${availStr}. Clear the missing identities?`
          : `你没有${missingStr}，但你有${availStr}，是否要清除没有的身份？`;
    } else {
      promptText =
        locale === "en"
          ? `You are missing ${missingStr} (no identities available locally). Clear the missing identities?`
          : `你没有${missingStr}（本机暂均不可用），是否要清除没有的身份？`;
    }
  }

  return { missingLabels, availableLabels, promptText, hasMissing };
}

export interface SeatChainPreviewPrimary {
  id?: string;
  label: string;
  status: "available" | "pending" | "empty";
  promotedFromRank?: number;
  hintModel?: string;
}

export interface SeatChainPreviewFallback {
  id: string;
  label: string;
  status: "available" | "mapped" | "pending";
  sourceRank: number;
  hintModel?: string;
}

export interface SeatChainResolutionPreview {
  primary: SeatChainPreviewPrimary;
  fallbacks: SeatChainPreviewFallback[];
}

function explicitPrimaryPreview(
  resolution: Exclude<IdentityResolutionChoice, { mode: "keep" }>,
): SeatChainPreviewPrimary {
  if (resolution.mode === "existing") {
    return {
      id: resolution.identityId,
      label: resolution.identityId,
      status: "available",
    };
  }
  if (resolution.mode === "harness") {
    return {
      label: resolution.harnessId,
      status: "available",
    };
  }
  return {
    ...(resolution.id ? { id: resolution.id } : {}),
    label: resolution.name || resolution.id || resolution.model,
    status: "available",
  };
}

/**
 * Live preview of how a seat's ordered identity chain resolves under `policy = 'clear' | 'keep'`
 * (1:1 mirror of the backend `resolveSeatChainImport`).
 */
export function previewSeatChainResolution(
  audit: SeatChainAudit,
  policy: MissingIdentityPolicy,
  resolution?: IdentityResolutionChoice,
): SeatChainResolutionPreview {
  const primaryEntry = audit.entries.find((e) => e.role === "primary");
  const fallbackEntries = audit.entries.filter((e) => e.role === "fallback");
  const explicitPrimary =
    resolution && resolution.mode !== "keep" ? explicitPrimaryPreview(resolution) : undefined;

  if (policy === "clear") {
    let primary: SeatChainPreviewPrimary | undefined = explicitPrimary;
    if (!primary && primaryEntry) {
      if (primaryEntry.status === "exact") {
        const id = primaryEntry.resolvedIdentityId ?? primaryEntry.templateIdentityId;
        primary = {
          id,
          label: primaryEntry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
          status: "available",
        };
      } else if (primaryEntry.status === "matched-existing") {
        // U1: only explicit user selection changes a matched-existing primary; 'clear' preserves original binding
        primary = {
          id: primaryEntry.templateIdentityId,
          label: primaryEntry.resolvedIdentityName || primaryEntry.templateIdentityId || UNNAMED_IDENTITY_LABEL,
          status: "pending",
          ...(primaryEntry.hint?.model ? { hintModel: primaryEntry.hint.model } : {}),
        };
      }
    }

    const usedIds = new Set<string>(primary?.id ? [primary.id] : []);
    const availableFallbacks: SeatChainPreviewFallback[] = [];
    for (const entry of fallbackEntries) {
      if (entry.status !== "exact" && entry.status !== "matched-existing") continue;
      const id = entry.resolvedIdentityId ?? entry.templateIdentityId;
      if (!id || usedIds.has(id)) continue;
      usedIds.add(id);
      availableFallbacks.push({
        id,
        label: entry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
        status: entry.status === "matched-existing" ? "mapped" : "available",
        sourceRank: entry.fallbackRank ?? entry.position,
        ...(entry.hint?.model ? { hintModel: entry.hint.model } : {}),
      });
    }

    if (!primary) {
      const promoted = availableFallbacks.shift();
      if (promoted) {
        primary = {
          id: promoted.id,
          label: promoted.label,
          status: "available",
          promotedFromRank: promoted.sourceRank,
          ...(promoted.hintModel ? { hintModel: promoted.hintModel } : {}),
        };
      } else if (primaryEntry) {
        primary = {
          id: primaryEntry.resolvedIdentityId ?? primaryEntry.templateIdentityId,
          label: primaryEntry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
          status: "empty",
          ...(primaryEntry.hint?.model ? { hintModel: primaryEntry.hint.model } : {}),
        };
      } else {
        primary = { label: "", status: "empty" };
      }
    }

    return {
      primary,
      fallbacks: availableFallbacks.slice(0, MAX_FALLBACK_IDENTITIES),
    };
  }

  // policy === "keep": preserve full ordered chain (including missing IDs + hints), never silently replace primary
  let primary: SeatChainPreviewPrimary;
  if (explicitPrimary) {
    primary = explicitPrimary;
  } else if (primaryEntry?.status === "exact") {
    const id = primaryEntry.resolvedIdentityId ?? primaryEntry.templateIdentityId;
    primary = {
      id,
      label: primaryEntry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
      status: "available",
    };
  } else if (primaryEntry) {
    primary = {
      id: primaryEntry.templateIdentityId,
      label: primaryEntry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
      status: "pending",
      ...(primaryEntry.hint?.model ? { hintModel: primaryEntry.hint.model } : {}),
    };
  } else {
    primary = { label: "", status: "empty" };
  }

  const seen = new Set<string>(primary.id ? [primary.id] : []);
  const fallbacks: SeatChainPreviewFallback[] = [];
  for (const entry of fallbackEntries) {
    if (fallbacks.length >= MAX_FALLBACK_IDENTITIES) break;
    const rawId = entry.templateIdentityId;
    const sourceRank = entry.fallbackRank ?? entry.position;
    const hintModel = entry.hint?.model;

    if (entry.status === "exact") {
      const id = entry.resolvedIdentityId ?? rawId;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      fallbacks.push({
        id,
        label: entry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
        status: "available",
        sourceRank,
        ...(hintModel ? { hintModel } : {}),
      });
    } else if (entry.status === "matched-existing") {
      const mappedId = entry.resolvedIdentityId;
      if (mappedId && !seen.has(mappedId)) {
        seen.add(mappedId);
        fallbacks.push({
          id: mappedId,
          label: entry.resolvedIdentityName || UNNAMED_IDENTITY_LABEL,
          status: "mapped",
          sourceRank,
          ...(hintModel ? { hintModel } : {}),
        });
      } else if (rawId && !seen.has(rawId)) {
        seen.add(rawId);
        fallbacks.push({
          id: rawId,
          label: UNNAMED_IDENTITY_LABEL,
          status: "pending",
          sourceRank,
          ...(hintModel ? { hintModel } : {}),
        });
      }
    } else if (rawId && !seen.has(rawId)) {
      seen.add(rawId);
      fallbacks.push({
        id: rawId,
        label: UNNAMED_IDENTITY_LABEL,
        status: "pending",
        sourceRank,
        ...(hintModel ? { hintModel } : {}),
      });
    }
  }

  return { primary, fallbacks };
}
