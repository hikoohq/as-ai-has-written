import { PaperTooltip, type AvatarBadgeProps } from "@hikoo-core/ai-weaver-ui/react";
import {
  resolveFallbackAvatarMeta,
  type FallbackAvatarSource,
  type FallbackStatusSnapshot,
} from "./member-fallback.js";
import type { IdentityOption, StandardIdentityItem } from "./types.js";
import { AvatarBadge, useWrittenIdentityContext } from "./v21-widgets.js";

export interface FallbackAvatarBadgeProps {
  source?: FallbackAvatarSource | null;
  fallbackStatus?: FallbackStatusSnapshot | null;
  identities?: readonly (IdentityOption | StandardIdentityItem)[] | null;
  src?: string | null;
  name: string;
  size?: AvatarBadgeProps["size"];
  tone?: AvatarBadgeProps["tone"];
  shape?: AvatarBadgeProps["shape"];
  status?: AvatarBadgeProps["status"];
  label?: string;
  className?: string;
}

function resolveOriginBadgeSize(size: AvatarBadgeProps["size"]): number {
  if (typeof size === "number" && Number.isFinite(size) && size > 0) {
    return Math.max(13, Math.min(20, Math.round(size * 0.47)));
  }
  switch (size) {
    case "xs":
      return 12;
    case "s":
      return 14;
    case "l":
      return 19;
    case "xl":
      return 22;
    case "m":
    default:
      return 17;
  }
}

/**
 * Unified avatar component for members and secretaries.
 * Renders a standard `AvatarBadge` normally, and overlays a circular ring-bordered
 * original-identity badge at the bottom-right corner with human-readable hover tooltip
 * whenever the seat/secretary is running on a fallback identity (`fallbackOrigin` present).
 */
export function FallbackAvatarBadge({
  source,
  fallbackStatus,
  identities,
  src,
  name,
  size = "m",
  tone = "seal",
  shape = "seal",
  status = "",
  label,
  className = "",
}: FallbackAvatarBadgeProps) {
  const { identities: ctxIdentities } = useWrittenIdentityContext();
  const effectiveIdentities = identities ?? ctxIdentities;
  const meta = resolveFallbackAvatarMeta({
    source,
    fallbackStatus,
    identities: effectiveIdentities,
    displayName: name,
    fallbackPrimarySrc: src ?? undefined,
  });

  if (!meta.active) {
    return (
      <AvatarBadge
        src={meta.primarySrc}
        name={name}
        size={size}
        tone={tone}
        shape={shape}
        status={status}
        label={label}
        className={className}
      />
    );
  }

  const originSize = resolveOriginBadgeSize(size);
  const content = (
    <span
      className={className ? `written-fb-avatar-wrap ${className}` : "written-fb-avatar-wrap"}
      data-fallback-avatar="true"
      data-origin-recovered={meta.originRecovered ? "true" : undefined}
      title={meta.tooltip}
    >
      <AvatarBadge
        src={meta.primarySrc}
        name={meta.primaryName}
        size={size}
        tone={tone}
        shape={shape}
        status={status}
        label={label}
      />
      <span
        className={`written-fb-avatar-origin${meta.originRecovered ? " is-recovered" : ""}`}
        data-fallback-origin-badge=""
        title={meta.tooltip}
      >
        <AvatarBadge
          src={meta.originSrc}
          name={meta.originName}
          size={originSize}
          tone="ink"
          shape="circle"
          className="written-fb-avatar-origin-inner"
        />
      </span>
    </span>
  );

  if (!meta.tooltip) return content;

  return (
    <PaperTooltip label={meta.tooltip} className="written-fb-avatar-tooltip-anchor">
      {content}
    </PaperTooltip>
  );
}
