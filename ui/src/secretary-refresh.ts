import type { QuotaScopeKind, QuotaScopeRef } from "@hikoo-core/ai-law-contracts";
import { resolveIdentityQuotaScope } from "./identity-options.js";
import {
  resolveSecretaryIdentity,
  type SecretaryStateResponse,
  type StandardIdentityItem,
} from "./types.js";

export interface SecretaryQuotaChangedPayload {
  full?: boolean;
  identityChanged?: boolean;
  cleared?: boolean;
  scope?: QuotaScopeKind;
  scopeId?: string;
  bucket?: string;
  gatewayId?: string;
  ids?: readonly string[];
  scopes?: readonly QuotaScopeRef[];
}

export function resolveBindingQuotaScope(
  binding: { identity?: string; harness?: string } | null | undefined,
  identities: readonly StandardIdentityItem[],
): QuotaScopeRef | null {
  if (!binding || (!binding.identity && !binding.harness)) return null;
  const matched = resolveSecretaryIdentity(binding, identities);
  if (matched) {
    const scope = resolveIdentityQuotaScope(matched);
    if (scope) return scope;
  }
  if (binding.harness?.trim()) return { scope: "harness", id: binding.harness.trim() };
  return null;
}

export function collectSecretaryQuotaScopes(
  state: Pick<SecretaryStateResponse, "config" | "quota" | "quotaScope">,
  identities: readonly StandardIdentityItem[],
): QuotaScopeRef[] {
  const scopes: QuotaScopeRef[] = [];
  const current: QuotaScopeRef | null =
    state.quotaScope ??
    (state.quota
      ? {
          scope: state.quota.scope,
          id: state.quota.scopeId,
          ...(state.quota.bucket ? { bucket: state.quota.bucket } : {}),
        }
      : resolveBindingQuotaScope(state.config, identities));
  if (current) scopes.push(current);
  if (state.config.fallbackOrigin) {
    const originScope = resolveBindingQuotaScope(state.config.fallbackOrigin, identities);
    if (originScope) scopes.push(originScope);
  }
  for (const identityId of state.config.fallbackIdentities ?? []) {
    const candidateScope = resolveBindingQuotaScope({ identity: identityId }, identities);
    if (candidateScope) scopes.push(candidateScope);
  }
  return scopes;
}

export function shouldRefreshSecretaryForQuotaEvent(
  payload: SecretaryQuotaChangedPayload | null | undefined,
  state: Pick<SecretaryStateResponse, "config" | "quota" | "quotaScope"> | null,
  loadedSecretaryId: string | null,
  currentSecretaryId: string,
  identities: readonly StandardIdentityItem[],
): boolean {
  if (!payload || payload.full || payload.identityChanged || !payload.scope || !payload.scopeId) {
    return true;
  }
  if (!state || loadedSecretaryId !== currentSecretaryId) {
    return false;
  }
  const watched = collectSecretaryQuotaScopes(state, identities);
  return watched.some(
    (target) =>
      target.scope === payload.scope &&
      target.id === payload.scopeId &&
      (!target.bucket || !payload.bucket || target.bucket === payload.bucket),
  );
}
