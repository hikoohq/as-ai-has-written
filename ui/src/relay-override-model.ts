import {
  CONTEXT_WINDOW_PRESETS,
  toCascadingModelOptions,
  toModelComboboxOptions,
  type CascadingModelOption,
  type ModelCandidateItem,
  type ModelEffortCapabilities,
  type ModelSupplyMode,
  type PaperComboboxOption,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { AdapterCapabilitiesEntry, RelayIdentityOverride, StandardIdentityItem } from "./types.js";

export type { RelayIdentityOverride };
export { CONTEXT_WINDOW_PRESETS };

export interface RelayIdentityOverridePatch {
  model?: string | null;
  reasoningEffort?: string | null;
  contextWindowTokens?: number | null;
}

export const RELAY_OVERRIDE_MODEL_MAX_LEN = 200;

function validPositiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function cleanSingleLine(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  if (/[\r\n\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeRelayOverride(
  raw?: RelayIdentityOverride | null,
): RelayIdentityOverride | undefined {
  if (!raw) return undefined;
  const model = cleanSingleLine(raw.model, RELAY_OVERRIDE_MODEL_MAX_LEN);
  const reasoningEffort = cleanSingleLine(raw.reasoningEffort, 64);
  const contextWindowTokens = validPositiveSafeInt(raw.contextWindowTokens);
  if (!model && !reasoningEffort && contextWindowTokens === undefined) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  };
}

export function areRelayOverridesEqual(
  a?: RelayIdentityOverride | null,
  b?: RelayIdentityOverride | null,
): boolean {
  const na = normalizeRelayOverride(a);
  const nb = normalizeRelayOverride(b);
  return (
    na?.model === nb?.model &&
    na?.reasoningEffort === nb?.reasoningEffort &&
    na?.contextWindowTokens === nb?.contextWindowTokens
  );
}

export function isRelayOverridePendingNextTurn(
  desired?: RelayIdentityOverride | null,
  participant?: { recordId?: string; appliedOverride?: RelayIdentityOverride } | null,
): boolean {
  if (!participant?.recordId) return false;
  return !areRelayOverridesEqual(desired, participant.appliedOverride);
}

export function formatExactContextWindowTokens(tokens?: number): string {
  const valid = validPositiveSafeInt(tokens);
  if (valid === undefined) return "";
  if (valid >= 1_000_000 && valid % 1_000_000 === 0) {
    return `${valid / 1_000_000}M`;
  }
  if (valid >= 1_000 && valid % 1_000 === 0) {
    return `${valid / 1_000}K`;
  }
  return String(valid);
}

/**
 * Strictly parses user-entered context window tokens:
 * - Only whitespace/empty clears to `null`.
 * - Plain positive safe integers or strict thousands-grouped integers (e.g. `300,000`).
 * - Exact K (up to 3 decimals) / M (up to 6 decimals) scaled to a positive safe integer without rounding.
 */
export function parseContextWindowInput(
  raw: string,
): { ok: true; tokens: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, tokens: null };

  if (/^\d+$/.test(trimmed) || /^\d{1,3}(?:,\d{3})+$/.test(trimmed)) {
    const tokens = Number(trimmed.replaceAll(",", ""));
    return validPositiveSafeInt(tokens) !== undefined ? { ok: true, tokens } : { ok: false };
  }

  const unitMatch = /^(\d+)(?:\.(\d+))?\s*([kKmM])$/.exec(trimmed);
  if (unitMatch) {
    const wholePart = unitMatch[1];
    const fracPart = unitMatch[2] ?? "";
    const scaleDigits = unitMatch[3].toUpperCase() === "M" ? 6 : 3;
    if (fracPart.length > scaleDigits) return { ok: false };
    const tokens = Number(wholePart + fracPart.padEnd(scaleDigits, "0"));
    return validPositiveSafeInt(tokens) !== undefined ? { ok: true, tokens } : { ok: false };
  }

  return { ok: false };
}

export function buildContextWindowComboboxOptions(defaultTokens?: number): PaperComboboxOption[] {
  const defaultValid = validPositiveSafeInt(defaultTokens);
  const defaultTag = t("written.relay.override.defaultTag", "默认");
  return CONTEXT_WINDOW_PRESETS.map((preset) => {
    const formattedCount = preset.tokens.toLocaleString("en-US");
    const parts = [formattedCount, defaultValid === preset.tokens ? defaultTag : ""].filter(Boolean);
    return {
      value: preset.label,
      description: parts.join(" · "),
    };
  });
}

export function resolveIdentitySupplyMode(
  identity?: Pick<StandardIdentityItem, "gateway" | "accountId"> | null,
): ModelSupplyMode {
  if (identity?.gateway) return "gateway";
  if (identity?.accountId) return "account";
  return "native";
}

export function resolveMergedRelayCapabilities(
  targetId?: string,
  primary?: Record<string, Partial<AdapterCapabilitiesEntry & ModelEffortCapabilities>> | null,
  secondary?: Record<string, Partial<AdapterCapabilitiesEntry & ModelEffortCapabilities>> | null,
): ModelEffortCapabilities | undefined {
  if (!targetId) return undefined;
  const a = primary?.[targetId];
  const b = secondary?.[targetId];
  if (!a && !b) return undefined;
  const merged = { ...b, ...a };
  return {
    ...(merged.modelOverride !== undefined ? { modelOverride: merged.modelOverride } : {}),
    ...(merged.reasoningEfforts !== undefined ? { reasoningEfforts: merged.reasoningEfforts } : {}),
    ...(merged.supportedModelProtocols !== undefined
      ? { supportedModelProtocols: merged.supportedModelProtocols }
      : {}),
    ...(merged.contextWindowOverride !== undefined
      ? { contextWindowOverride: merged.contextWindowOverride }
      : {}),
  };
}

export function resolveRelayDefaultContextWindow(input: {
  identity?: Pick<StandardIdentityItem, "model" | "contextWindowTokens"> | null;
  effectiveModel?: string;
  candidates: readonly ModelCandidateItem[];
}): number | undefined {
  const fromIdentity = validPositiveSafeInt(input.identity?.contextWindowTokens);
  if (fromIdentity !== undefined) return fromIdentity;
  const targetModel = input.effectiveModel?.trim() ?? "";
  if (!targetModel) return undefined;
  const matched = input.candidates.find((c) => c.id === targetModel);
  return validPositiveSafeInt(matched?.contextLength ?? matched?.contextWindowTokens);
}

export function toRelayModelComboboxOptions(
  candidates: readonly ModelCandidateItem[],
  defaultModelHint?: string,
): PaperComboboxOption[] {
  const base = toModelComboboxOptions(candidates, defaultModelHint);
  const byId = new Map(candidates.map((c) => [c.id, c]));
  return base.map((opt) => {
    const candidate = byId.get(opt.value);
    const ctxTokens = validPositiveSafeInt(candidate?.contextLength ?? candidate?.contextWindowTokens);
    const ctxLabel = ctxTokens !== undefined ? formatExactContextWindowTokens(ctxTokens) : "";
    if (!ctxLabel) return opt;
    const desc = [opt.description ?? "", ctxLabel].filter(Boolean).join(" · ");
    return { ...opt, description: desc };
  });
}

export function toRelayCascadingModelOptions(
  candidates: readonly ModelCandidateItem[],
  defaultModelHint?: string,
): CascadingModelOption[] {
  return toCascadingModelOptions(candidates, defaultModelHint);
}

export interface RelayOverrideSaveQueue {
  /** Enqueues a serialized save; returns true when persisted, false if skipped/failed. */
  enqueue(task: () => Promise<void>, onError?: (error: unknown) => void): Promise<boolean>;
  /** Waits for all queued saves to settle; returns false if the last save batch failed. */
  waitForSettled(): Promise<boolean>;
  /** Cancels pending failure flag when switching threads or resetting state. */
  reset(): void;
}

/**
 * Serializes temporary override writes per relay thread so rapid edits (e.g. pick model -> reset
 * or pick model -> send) always execute in strict user intent order and abort later queued writes
 * in the same batch if an earlier write fails.
 */
export function createRelayOverrideSaveQueue(): RelayOverrideSaveQueue {
  let tail: Promise<void> = Promise.resolve();
  let generation = 0;
  let lastFailed = false;
  let inFlight = 0;

  return {
    enqueue(task, onError) {
      if (inFlight === 0) lastFailed = false;
      const batchGen = generation;
      inFlight += 1;
      let succeeded = false;
      const run = tail.then(async () => {
        if (batchGen !== generation) return;
        try {
          await task();
          if (batchGen === generation) {
            succeeded = true;
            lastFailed = false;
          }
        } catch (err) {
          if (batchGen === generation) {
            generation += 1;
            lastFailed = true;
            onError?.(err);
          }
        }
      });
      tail = run.finally(() => {
        inFlight = Math.max(0, inFlight - 1);
      });
      return tail.then(() => succeeded);
    },
    async waitForSettled() {
      await tail;
      return !lastFailed;
    },
    reset() {
      generation += 1;
      lastFailed = false;
      inFlight = 0;
      tail = Promise.resolve();
    },
  };
}
