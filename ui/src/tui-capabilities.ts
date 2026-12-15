import type { HarnessCapabilities } from "@hikoo-core/ai-law-contracts";

export type TuiCapabilityFlags = Pick<HarnessCapabilities, "openTui" | "tuiResume">;

export type TuiCapabilitiesMap = Record<string, TuiCapabilityFlags | undefined>;

export function resolveTuiCapabilities(
  targetId: string | undefined,
  adapterCapabilities: TuiCapabilitiesMap | undefined,
  ...overrides: Array<TuiCapabilityFlags | undefined>
): TuiCapabilityFlags {
  const fromCatalog = targetId ? adapterCapabilities?.[targetId] : undefined;
  let openTui: boolean | undefined;
  let tuiResume: boolean | undefined;
  for (const src of overrides) {
    if (openTui === undefined && src?.openTui !== undefined) openTui = src.openTui;
    if (tuiResume === undefined && src?.tuiResume !== undefined) tuiResume = src.tuiResume;
  }
  return {
    openTui: openTui ?? fromCatalog?.openTui,
    tuiResume: tuiResume ?? fromCatalog?.tuiResume,
  };
}
