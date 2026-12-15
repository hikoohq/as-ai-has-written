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

export type SecretaryRefreshTask = (opts: { silent: boolean }) => Promise<{ sawTerminal?: boolean } | void>;

export interface SecretaryRefreshRunner {
  run: (
    secretaryId: string,
    opts: { silent?: boolean },
    task: SecretaryRefreshTask,
  ) => Promise<void>;
  cancel: (secretaryId?: string) => void;
}

export function createSecretaryRefreshRunner(): SecretaryRefreshRunner {
  let activeSecretaryId: string | null = null;
  let generation = 0;
  let trailing: {
    silent: boolean;
    task: SecretaryRefreshTask;
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  } | null = null;

  const clearTrailing = () => {
    if (!trailing) return;
    const pending = trailing;
    trailing = null;
    pending.resolve();
  };

  return {
    run(secretaryId, opts, task) {
      const silent = opts.silent ?? false;
      if (activeSecretaryId === secretaryId) {
        if (!trailing) {
          let resolve!: () => void;
          let reject!: (err: unknown) => void;
          const promise = new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          trailing = { silent, task, promise, resolve, reject };
        } else {
          trailing.silent = trailing.silent && silent;
          trailing.task = task;
        }
        return trailing.promise;
      }

      clearTrailing();
      const myGen = ++generation;
      activeSecretaryId = secretaryId;

      let resolveInitial!: () => void;
      let rejectInitial!: (err: unknown) => void;
      const initialPromise = new Promise<void>((res, rej) => {
        resolveInitial = res;
        rejectInitial = rej;
      });

      void (async () => {
        let nextSilent = silent;
        let nextTask = task;
        let settle: { resolve: () => void; reject: (err: unknown) => void } | null = {
          resolve: resolveInitial,
          reject: rejectInitial,
        };
        try {
          for (;;) {
            let result: { sawTerminal?: boolean } | void;
            try {
              result = await nextTask({ silent: nextSilent });
              settle?.resolve();
            } catch (err) {
              settle?.reject(err);
              result = undefined;
            } finally {
              settle = null;
            }
            if (generation !== myGen) return;
            if (trailing) {
              const queued = trailing;
              trailing = null;
              nextSilent = queued.silent;
              nextTask = queued.task;
              settle = { resolve: queued.resolve, reject: queued.reject };
              continue;
            }
            if (result?.sawTerminal) {
              nextSilent = true;
              continue;
            }
            return;
          }
        } finally {
          settle?.resolve();
          if (generation === myGen) {
            activeSecretaryId = null;
            clearTrailing();
          }
        }
      })();

      return initialPromise;
    },
    cancel(secretaryId) {
      if (secretaryId !== undefined && activeSecretaryId !== secretaryId) return;
      generation++;
      activeSecretaryId = null;
      clearTrailing();
    },
  };
}
