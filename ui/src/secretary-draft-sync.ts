import type { SandboxFileScope, SandboxLocalPortMode, SandboxPolicy } from "@hikoo-core/ai-law-contracts";
import { deepEqualSlice } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { parseGroupFallbackInput, resolveFallbackDraftValues } from "./member-fallback.js";
import {
  resolveSecretaryApprovalMode,
  resolveSecretaryDispatchOnly,
} from "./SecretaryApprovalModeField.js";
import { secretaryPermissionsEqual } from "./SecretaryPermissionsField.js";
import {
  DEFAULT_SECRETARY_PERMISSIONS,
  SCOPED_SECRETARY_DOMAINS,
  SECRETARY_PERMISSION_DOMAINS,
  decodeSecretaryIdentityKey,
  encodeSecretaryIdentityKey,
  groupCoSecretaryIds,
  resolveSecretaryPermissions,
  type ExecutionPermissionMode,
  type GroupFallbackMode,
  type GroupSummary,
  type SecretaryApprovalMode,
  type SecretaryPermissions,
  type SecretaryStateResponse,
} from "./types.js";

export const DEFAULT_SECRETARY_ROTATION_MB = 20;

export interface SecretaryPageDraft {
  name: string;
  avatar: string;
  bio: string;
  identity: string;
  enabled: boolean;
  dispatchOnly: boolean;
  autoEscalateIdle: boolean;
  autoStart: boolean;
  patrolIntervalMinutes: number;
  rotationEnabled: boolean;
  rotationMbInput: string;
  fallbackIdentities: string[];
  fallbackMaxWaitHours: string;
  fallbackMode: GroupFallbackMode;
  permissions: SecretaryPermissions;
  approvalMode: SecretaryApprovalMode;
  permissionMode?: ExecutionPermissionMode;
  sandboxFileScope: SandboxFileScope;
  sandboxExtraWritePaths: string[];
  sandboxLocalPortMode: SandboxLocalPortMode;
  userTags: string[];
  soul: string;
  memory: string;
  primaryGroupIds: string[];
  coGroupIds: string[];
}

export function normalizeSortedUniqueIds(ids: readonly string[] | undefined): string[] {
  return [...new Set(ids ?? [])].sort();
}

export function fallbackChainKey(ids?: readonly string[]): string {
  return Array.isArray(ids) && ids.length > 0 ? ids.join("\0") : "";
}

export function fallbackPolicyKey(maxWaitHours: string, mode: GroupFallbackMode): string {
  return `${mode}:${maxWaitHours.trim()}`;
}

export function resolveServerRotationMb(cfg: SecretaryStateResponse["config"]): number {
  const raw = cfg.sessionRotation?.maxFileSizeMb;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : DEFAULT_SECRETARY_ROTATION_MB;
}

export function rotationKey(enabled: boolean, mbInput: string): string {
  return enabled ? `on:${mbInput.trim()}` : "off";
}

export function groupSetKey(ids: readonly string[]): string {
  return normalizeSortedUniqueIds(ids).join("\0");
}

export function groupBindingsKey(primaryIds: readonly string[], coIds: readonly string[]): string {
  return `${groupSetKey(primaryIds)}\u0001${groupSetKey(coIds)}`;
}

export function resolveSecretarySandboxDefaults(isChief?: boolean): {
  fileScope: SandboxFileScope;
  localPortMode: SandboxLocalPortMode;
} {
  return isChief
    ? { fileScope: "full-machine", localPortMode: "all-local" }
    : { fileScope: "workspace", localPortMode: "all-local" };
}

export function resolveSecretarySandboxDraft(
  sandbox?: SandboxPolicy,
  isChief?: boolean,
): {
  sandboxFileScope: SandboxFileScope;
  sandboxExtraWritePaths: string[];
  sandboxLocalPortMode: SandboxLocalPortMode;
} {
  const defaults = resolveSecretarySandboxDefaults(isChief);
  const extraWritePaths = [...new Set((sandbox?.extraWritePaths ?? []).map((p) => p.trim()).filter(Boolean))];
  const fileScope: SandboxFileScope =
    sandbox?.fileScope ??
    (sandbox?.enabled === false ? "full-machine" : extraWritePaths.length > 0 ? "workspace-plus" : defaults.fileScope);
  return {
    sandboxFileScope: fileScope,
    sandboxExtraWritePaths: extraWritePaths,
    sandboxLocalPortMode: sandbox?.localPortMode ?? defaults.localPortMode,
  };
}

export function secretarySandboxKey(
  fileScope: SandboxFileScope,
  extraWritePaths: readonly string[],
  localPortMode: SandboxLocalPortMode,
): string {
  return `${fileScope}\u0001${localPortMode}\u0001${extraWritePaths.join("\0")}`;
}

export function buildSecretarySandboxPatch(
  submitted: Pick<SecretaryPageDraft, "sandboxFileScope" | "sandboxExtraWritePaths" | "sandboxLocalPortMode">,
  base: Pick<SecretaryPageDraft, "sandboxFileScope" | "sandboxExtraWritePaths" | "sandboxLocalPortMode">,
): SandboxPolicy | undefined {
  const fileChanged =
    submitted.sandboxFileScope !== base.sandboxFileScope ||
    submitted.sandboxExtraWritePaths.join("\0") !== base.sandboxExtraWritePaths.join("\0");
  const portChanged = submitted.sandboxLocalPortMode !== base.sandboxLocalPortMode;
  if (!fileChanged && !portChanged) return undefined;
  return {
    ...(fileChanged
      ? {
          fileScope: submitted.sandboxFileScope,
          extraWritePaths:
            submitted.sandboxFileScope === "workspace-plus" ? [...submitted.sandboxExtraWritePaths] : [],
        }
      : {}),
    ...(portChanged ? { localPortMode: submitted.sandboxLocalPortMode } : {}),
  };
}

export function reconcileSavedSecretarySandbox(
  savedDraft: SecretaryPageDraft,
  persistedConfig?: { sandbox?: SandboxPolicy } | null,
  isChief?: boolean,
): SecretaryPageDraft {
  if (!persistedConfig) return savedDraft;
  return {
    ...savedDraft,
    ...resolveSecretarySandboxDraft(persistedConfig.sandbox, isChief),
  };
}

export function countSecretaryVisiblePermissionDomains(
  permissions: SecretaryPermissions,
  isChief?: boolean,
): { enabled: number; total: number } {
  const visible = isChief ? SECRETARY_PERMISSION_DOMAINS : SCOPED_SECRETARY_DOMAINS;
  return {
    enabled: visible.filter((domain) => permissions[domain]).length,
    total: visible.length,
  };
}

export function emptySecretaryDraft(): SecretaryPageDraft {
  return {
    name: "",
    avatar: "",
    bio: "",
    identity: "",
    enabled: false,
    dispatchOnly: true,
    autoEscalateIdle: true,
    autoStart: false,
    patrolIntervalMinutes: 0,
    rotationEnabled: true,
    rotationMbInput: String(DEFAULT_SECRETARY_ROTATION_MB),
    fallbackIdentities: [],
    fallbackMaxWaitHours: "10",
    fallbackMode: "prompt",
    permissions: { ...DEFAULT_SECRETARY_PERMISSIONS },
    approvalMode: "manual",
    permissionMode: undefined,
    sandboxFileScope: "workspace",
    sandboxExtraWritePaths: [],
    sandboxLocalPortMode: "all-local",
    userTags: [],
    soul: "",
    memory: "",
    primaryGroupIds: [],
    coGroupIds: [],
  };
}

export function buildServerSecretaryDraft(
  state: SecretaryStateResponse | null,
  groups: readonly GroupSummary[],
): SecretaryPageDraft {
  if (!state) return emptySecretaryDraft();
  const cfg = state.config;
  const mb = resolveServerRotationMb(cfg);
  const fb = resolveFallbackDraftValues(cfg.fallback);
  const primaryGroupIds = normalizeSortedUniqueIds(state.managedGroupIds ?? []);
  const primarySet = new Set(primaryGroupIds);
  const coSource =
    state.coManagedGroupIds ??
    groups.filter((g) => groupCoSecretaryIds(g).includes(cfg.id)).map((g) => g.workspaceId);
  const coGroupIds = normalizeSortedUniqueIds(coSource).filter((id) => !primarySet.has(id));
  return {
    name: cfg.name ?? "秘书",
    avatar: cfg.avatar ?? "",
    bio: cfg.bio ?? "",
    identity: encodeSecretaryIdentityKey(cfg),
    enabled: Boolean(cfg.enabled),
    dispatchOnly: resolveSecretaryDispatchOnly(cfg),
    autoEscalateIdle: cfg.autoEscalateIdle !== false,
    autoStart: Boolean(cfg.autoStart),
    patrolIntervalMinutes: cfg.patrolIntervalMinutes ?? 0,
    rotationEnabled: mb > 0,
    rotationMbInput: String(mb > 0 ? mb : DEFAULT_SECRETARY_ROTATION_MB),
    fallbackIdentities: Array.isArray(cfg.fallbackIdentities) ? [...cfg.fallbackIdentities] : [],
    fallbackMaxWaitHours: fb.maxWaitHours,
    fallbackMode: fb.mode,
    permissions: resolveSecretaryPermissions(cfg),
    approvalMode: resolveSecretaryApprovalMode(cfg),
    permissionMode: cfg.permissionMode,
    ...resolveSecretarySandboxDraft(cfg.sandbox, state.isChief),
    userTags: state.userTags ? [...state.userTags] : [],
    soul: state.soul ?? "",
    memory: state.memory ?? "",
    primaryGroupIds,
    coGroupIds,
  };
}

export function isBasicDraftDirty(draft: SecretaryPageDraft, baseline: SecretaryPageDraft): boolean {
  return (
    draft.name !== baseline.name ||
    draft.avatar !== baseline.avatar ||
    draft.bio !== baseline.bio ||
    draft.identity !== baseline.identity ||
    draft.enabled !== baseline.enabled ||
    draft.dispatchOnly !== baseline.dispatchOnly ||
    draft.autoEscalateIdle !== baseline.autoEscalateIdle ||
    draft.autoStart !== baseline.autoStart ||
    draft.patrolIntervalMinutes !== baseline.patrolIntervalMinutes ||
    rotationKey(draft.rotationEnabled, draft.rotationMbInput) !==
      rotationKey(baseline.rotationEnabled, baseline.rotationMbInput) ||
    fallbackChainKey(draft.fallbackIdentities) !== fallbackChainKey(baseline.fallbackIdentities) ||
    fallbackPolicyKey(draft.fallbackMaxWaitHours, draft.fallbackMode) !==
      fallbackPolicyKey(baseline.fallbackMaxWaitHours, baseline.fallbackMode)
  );
}

export function equalSecretaryDraft(a: SecretaryPageDraft, b: SecretaryPageDraft): boolean {
  return (
    !isBasicDraftDirty(a, b) &&
    a.approvalMode === b.approvalMode &&
    a.permissionMode === b.permissionMode &&
    secretarySandboxKey(a.sandboxFileScope, a.sandboxExtraWritePaths, a.sandboxLocalPortMode) ===
      secretarySandboxKey(b.sandboxFileScope, b.sandboxExtraWritePaths, b.sandboxLocalPortMode) &&
    secretaryPermissionsEqual(a.permissions, b.permissions) &&
    deepEqualSlice(a.userTags, b.userTags) &&
    a.soul === b.soul &&
    a.memory === b.memory &&
    groupBindingsKey(a.primaryGroupIds, a.coGroupIds) === groupBindingsKey(b.primaryGroupIds, b.coGroupIds)
  );
}

/**
 * 3-way server refresh merge: fields/slices untouched by the user (draft === prevBaseline)
 * absorb fresh server values so partial edits never clobber concurrent memory/binding updates.
 */
export function mergeSecretaryServerRefresh(
  draft: SecretaryPageDraft,
  prevBaseline: SecretaryPageDraft,
  nextBaseline: SecretaryPageDraft,
): SecretaryPageDraft {
  const rotationUnchanged =
    rotationKey(draft.rotationEnabled, draft.rotationMbInput) ===
    rotationKey(prevBaseline.rotationEnabled, prevBaseline.rotationMbInput);
  const fallbackPolicyUnchanged =
    fallbackPolicyKey(draft.fallbackMaxWaitHours, draft.fallbackMode) ===
    fallbackPolicyKey(prevBaseline.fallbackMaxWaitHours, prevBaseline.fallbackMode);
  const groupsUnchanged =
    groupBindingsKey(draft.primaryGroupIds, draft.coGroupIds) ===
    groupBindingsKey(prevBaseline.primaryGroupIds, prevBaseline.coGroupIds);
  const sandboxFileUnchanged =
    draft.sandboxFileScope === prevBaseline.sandboxFileScope &&
    draft.sandboxExtraWritePaths.join("\0") === prevBaseline.sandboxExtraWritePaths.join("\0");
  const sandboxPortUnchanged = draft.sandboxLocalPortMode === prevBaseline.sandboxLocalPortMode;
  return {
    name: draft.name === prevBaseline.name ? nextBaseline.name : draft.name,
    avatar: draft.avatar === prevBaseline.avatar ? nextBaseline.avatar : draft.avatar,
    bio: draft.bio === prevBaseline.bio ? nextBaseline.bio : draft.bio,
    identity: draft.identity === prevBaseline.identity ? nextBaseline.identity : draft.identity,
    enabled: draft.enabled === prevBaseline.enabled ? nextBaseline.enabled : draft.enabled,
    dispatchOnly: draft.dispatchOnly === prevBaseline.dispatchOnly ? nextBaseline.dispatchOnly : draft.dispatchOnly,
    autoEscalateIdle:
      draft.autoEscalateIdle === prevBaseline.autoEscalateIdle
        ? nextBaseline.autoEscalateIdle
        : draft.autoEscalateIdle,
    autoStart: draft.autoStart === prevBaseline.autoStart ? nextBaseline.autoStart : draft.autoStart,
    patrolIntervalMinutes:
      draft.patrolIntervalMinutes === prevBaseline.patrolIntervalMinutes
        ? nextBaseline.patrolIntervalMinutes
        : draft.patrolIntervalMinutes,
    rotationEnabled: rotationUnchanged ? nextBaseline.rotationEnabled : draft.rotationEnabled,
    rotationMbInput: rotationUnchanged ? nextBaseline.rotationMbInput : draft.rotationMbInput,
    fallbackIdentities:
      fallbackChainKey(draft.fallbackIdentities) === fallbackChainKey(prevBaseline.fallbackIdentities)
        ? nextBaseline.fallbackIdentities
        : draft.fallbackIdentities,
    fallbackMaxWaitHours: fallbackPolicyUnchanged ? nextBaseline.fallbackMaxWaitHours : draft.fallbackMaxWaitHours,
    fallbackMode: fallbackPolicyUnchanged ? nextBaseline.fallbackMode : draft.fallbackMode,
    permissions: secretaryPermissionsEqual(draft.permissions, prevBaseline.permissions)
      ? nextBaseline.permissions
      : draft.permissions,
    approvalMode: draft.approvalMode === prevBaseline.approvalMode ? nextBaseline.approvalMode : draft.approvalMode,
    permissionMode:
      draft.permissionMode === prevBaseline.permissionMode ? nextBaseline.permissionMode : draft.permissionMode,
    sandboxFileScope: sandboxFileUnchanged ? nextBaseline.sandboxFileScope : draft.sandboxFileScope,
    sandboxExtraWritePaths: sandboxFileUnchanged ? nextBaseline.sandboxExtraWritePaths : draft.sandboxExtraWritePaths,
    sandboxLocalPortMode: sandboxPortUnchanged ? nextBaseline.sandboxLocalPortMode : draft.sandboxLocalPortMode,
    userTags: deepEqualSlice(draft.userTags, prevBaseline.userTags) ? nextBaseline.userTags : draft.userTags,
    soul: draft.soul === prevBaseline.soul ? nextBaseline.soul : draft.soul,
    memory: draft.memory === prevBaseline.memory ? nextBaseline.memory : draft.memory,
    primaryGroupIds: groupsUnchanged ? nextBaseline.primaryGroupIds : draft.primaryGroupIds,
    coGroupIds: groupsUnchanged ? nextBaseline.coGroupIds : draft.coGroupIds,
  };
}

/**
 * Applies a successfully persisted `SecretaryPageDraft` back onto the local `SecretaryStateResponse`
 * snapshot so `serverDraft` advances in lockstep with `pageDraft.commit` and never reverts to stale
 * pre-save values when unrelated catalog props refresh before `secretary.get` settles.
 */
export function applySavedSecretaryDraftToState(
  state: SecretaryStateResponse | null,
  savedDraft: SecretaryPageDraft,
): SecretaryStateResponse | null {
  if (!state) return null;
  const decoded = decodeSecretaryIdentityKey(savedDraft.identity);
  const parsedMb = Number.parseInt(savedDraft.rotationMbInput.trim(), 10);
  const maxFileSizeMb = savedDraft.rotationEnabled
    ? Number.isSafeInteger(parsedMb) && parsedMb >= 1 && parsedMb <= 1024
      ? parsedMb
      : DEFAULT_SECRETARY_ROTATION_MB
    : 0;
  const parsedFallback = parseGroupFallbackInput(savedDraft.fallbackMaxWaitHours, savedDraft.fallbackMode);
  const nextPrimary = normalizeSortedUniqueIds(savedDraft.primaryGroupIds);
  const primarySet = new Set(nextPrimary);
  const nextCo = normalizeSortedUniqueIds(savedDraft.coGroupIds).filter((id) => !primarySet.has(id));
  return {
    ...state,
    config: {
      ...state.config,
      name: savedDraft.name,
      avatar: savedDraft.avatar || undefined,
      bio: savedDraft.bio || undefined,
      identity: decoded.identity ?? undefined,
      harness: decoded.harness ?? undefined,
      enabled: savedDraft.enabled,
      dispatchOnly: savedDraft.dispatchOnly,
      autoEscalateIdle: savedDraft.autoEscalateIdle,
      autoStart: savedDraft.autoStart,
      patrolIntervalMinutes: savedDraft.patrolIntervalMinutes,
      sessionRotation: { maxFileSizeMb },
      fallbackIdentities: [...savedDraft.fallbackIdentities],
      ...(parsedFallback.ok ? { fallback: parsedFallback.config } : {}),
      permissions: { ...savedDraft.permissions },
      approvalMode: savedDraft.approvalMode,
      autonomousGroupControl: savedDraft.approvalMode === "auto-all",
      permissionMode: savedDraft.permissionMode,
      sandbox: {
        enabled: savedDraft.sandboxFileScope !== "full-machine",
        fileScope: savedDraft.sandboxFileScope,
        ...(savedDraft.sandboxExtraWritePaths.length > 0
          ? { extraWritePaths: [...savedDraft.sandboxExtraWritePaths] }
          : {}),
        localPortMode: savedDraft.sandboxLocalPortMode,
      },
    },
    userTags: [...savedDraft.userTags],
    soul: savedDraft.soul,
    memory: savedDraft.memory,
    managedGroupIds: nextPrimary,
    coManagedGroupIds: nextCo,
  };
}

export function applySecretaryGroupRoleChange(
  draft: SecretaryPageDraft,
  workspaceId: string,
  role: "none" | "co" | "primary",
): SecretaryPageDraft {
  const nextPrimary = draft.primaryGroupIds.filter((id) => id !== workspaceId);
  const nextCo = draft.coGroupIds.filter((id) => id !== workspaceId);
  if (role === "primary") nextPrimary.push(workspaceId);
  else if (role === "co") nextCo.push(workspaceId);
  return {
    ...draft,
    primaryGroupIds: normalizeSortedUniqueIds(nextPrimary),
    coGroupIds: normalizeSortedUniqueIds(nextCo),
  };
}

export function validateSecretaryAttachSessionId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return t("written.sec.native.errSessionIdRequired", "请填写原生会话编号。");
  }
  if (
    trimmed.length > 256 ||
    trimmed === "." ||
    trimmed === ".." ||
    /[\\/\u0000-\u001f\u007f-\u009f]/.test(trimmed)
  ) {
    return t("written.sec.native.errSessionIdInvalid", "原生会话编号不能包含路径分隔符或控制字符。");
  }
  return null;
}

export function validateSecretaryAttachCwd(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isAbs = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  if (!isAbs || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return t("written.sec.native.errCwdInvalid", "工作目录须为有效的绝对路径。");
  }
  return null;
}
