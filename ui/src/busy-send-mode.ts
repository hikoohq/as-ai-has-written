import type { BusySendMode, UiPreferences } from "@hikoo-core/ai-law-contracts";

export type { BusySendMode };

export function isBusySendMode(value: unknown): value is BusySendMode {
  return value === "queue" || value === "steer" || value === "interrupt";
}

/**
 * Reads `UiPreferences.busySendMode` with default fallback to `"queue"`.
 */
export function readBusySendMode(preferences?: Pick<UiPreferences, "busySendMode"> | null): BusySendMode {
  const mode = preferences?.busySendMode;
  return isBusySendMode(mode) ? mode : "queue";
}

export interface BusySendControlInput {
  busy: boolean;
  preferredMode: BusySendMode;
  canSteer: boolean;
  canInterrupt: boolean;
}

export interface BusySendControlPlan {
  /** Whether the target is currently busy and busy-send controls should appear. */
  busy: boolean;
  /** Mode executed when pressing Enter / clicking the primary Send button. */
  primaryMode: BusySendMode;
  /** One-click alternate action button(s) shown next to the primary Send button when busy. */
  secondaryModes: BusySendMode[];
  /** True when user preferred `"steer"` or `"interrupt"` but engine lacks that capability and fell back to `"queue"`. */
  degradedFromPreferred: boolean;
}

/**
 * Resolves the primary Enter/submit action and adjacent one-click quick action(s) when
 * sending a message to a busy secretary or running group member.
 */
export function resolveBusySendControls({
  busy,
  preferredMode,
  canSteer,
  canInterrupt,
}: BusySendControlInput): BusySendControlPlan {
  if (!busy) {
    return {
      busy: false,
      primaryMode: "queue",
      secondaryModes: [],
      degradedFromPreferred: false,
    };
  }

  let primaryMode: BusySendMode = "queue";
  let degradedFromPreferred = false;

  if (preferredMode === "steer") {
    if (canSteer) {
      primaryMode = "steer";
    } else {
      primaryMode = "queue";
      degradedFromPreferred = true;
    }
  } else if (preferredMode === "interrupt") {
    if (canInterrupt) {
      primaryMode = "interrupt";
    } else {
      primaryMode = "queue";
      degradedFromPreferred = true;
    }
  }

  const secondaryModes: BusySendMode[] = [];
  if (primaryMode === "queue") {
    if (canSteer) {
      secondaryModes.push("steer");
    } else if (canInterrupt) {
      secondaryModes.push("interrupt");
    }
  } else if (primaryMode === "steer") {
    secondaryModes.push("queue");
    if (canInterrupt) secondaryModes.push("interrupt");
  } else {
    // primaryMode === "interrupt"
    secondaryModes.push("queue");
    if (canSteer) secondaryModes.push("steer");
  }

  return {
    busy: true,
    primaryMode,
    secondaryModes,
    degradedFromPreferred,
  };
}
