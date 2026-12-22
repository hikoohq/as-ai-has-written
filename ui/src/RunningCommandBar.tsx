import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { formatRunningCommandLabel } from "./running-command.js";

export interface RunningCommandBarProps {
  command: string | null | undefined;
  className?: string;
}

export function RunningCommandBar({ command, className }: RunningCommandBarProps) {
  useUiLocale();
  const clean = command?.trim();
  if (!clean) return null;

  return (
    <div
      className={className ? `written-slash-running-bar ${className}` : "written-slash-running-bar"}
      role="status"
      aria-live="polite"
      data-running-command={clean}
    >
      <span className="written-slash-spinner" aria-hidden="true" />
      <span className="written-slash-running-text">{formatRunningCommandLabel(clean)}</span>
    </div>
  );
}
