import { memo, type ReactNode } from "react";
import { SurfaceScopeProvider } from "@hikoo-core/ai-weaver-ui/react";

export interface SectionHostProps {
  /** Whether this section is the one on screen. */
  active: boolean;
  /** Whether the whole page is on screen. */
  visible: boolean;
  children: ReactNode;
}

/**
 * A section that stays mounted while another one is shown. It is not redrawn meanwhile and
 * catches up as soon as it is shown again.
 */
export const SectionHost = memo(
  function SectionHost({ active, visible, children }: SectionHostProps) {
    return (
      <div className="written-section-host" hidden={!active} inert={!active || undefined}>
        <SurfaceScopeProvider active={active && visible}>{children}</SurfaceScopeProvider>
      </div>
    );
  },
  (prev, next) => !prev.active && !next.active,
);
