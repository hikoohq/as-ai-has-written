import { forbidden } from '@hikoo-core/ai-law-contracts';
import { z } from '@hikoo-core/ai-tide-core';

export const SECRETARY_PERMISSION_DOMAINS = [
  'selfAndPreferences', 'groupOperations', 'knowledgeAndArchive',
  'workspaceAndRepos', 'aiInfraAndTooling', 'channelsAndPlugins',
] as const;
export type SecretaryPermissionDomain = (typeof SECRETARY_PERMISSION_DOMAINS)[number];
export type SecretaryPermissions = Record<SecretaryPermissionDomain, boolean>;
export const CHIEF_ONLY_DOMAINS = ['workspaceAndRepos', 'aiInfraAndTooling', 'channelsAndPlugins'] as const;
export const isChiefOnlyDomain = (domain: SecretaryPermissionDomain) => CHIEF_ONLY_DOMAINS.some(key => key === domain);
export const chiefSecretaryRequired = (action?: string) => forbidden('This action requires the chief secretary.', {
  code: 'CHIEF_SECRETARY_REQUIRED', ...(action && { action }),
});

export const DEFAULT_SECRETARY_PERMISSIONS: Readonly<SecretaryPermissions> = Object.freeze({
  selfAndPreferences: true,
  groupOperations: true,
  knowledgeAndArchive: true,
  workspaceAndRepos: false,
  aiInfraAndTooling: false,
  channelsAndPlugins: false,
});

export const secretaryPermissionsPatchSchema = z.strictObject({
  selfAndPreferences: z.boolean().optional(),
  groupOperations: z.boolean().optional(),
  knowledgeAndArchive: z.boolean().optional(),
  workspaceAndRepos: z.boolean().optional(),
  aiInfraAndTooling: z.boolean().optional(),
  channelsAndPlugins: z.boolean().optional(),
});

type PermissionConfig = { permissions?: Partial<SecretaryPermissions> };

export function resolveSecretaryPermissions(config?: PermissionConfig | null): SecretaryPermissions {
  const defaults = DEFAULT_SECRETARY_PERMISSIONS, saved = config?.permissions;
  return {
    selfAndPreferences: saved?.selfAndPreferences ?? defaults.selfAndPreferences,
    groupOperations: saved?.groupOperations ?? defaults.groupOperations,
    knowledgeAndArchive: saved?.knowledgeAndArchive ?? defaults.knowledgeAndArchive,
    workspaceAndRepos: saved?.workspaceAndRepos ?? defaults.workspaceAndRepos,
    aiInfraAndTooling: saved?.aiInfraAndTooling ?? defaults.aiInfraAndTooling,
    channelsAndPlugins: saved?.channelsAndPlugins ?? defaults.channelsAndPlugins,
  };
}

export function requireSecretaryPermission(config: PermissionConfig, domain: SecretaryPermissionDomain) {
  if (!resolveSecretaryPermissions(config)[domain]) {
    throw forbidden('This permission domain is disabled. Ask the user to enable it in Secretary Settings.', {
      code: 'PERMISSION_DOMAIN_DISABLED', domain,
    });
  }
}

export const secretaryMetaLocked = () => forbidden('Permission switches and approval mode can only be changed by the user in Settings.', {
  code: 'SECRETARY_META_LOCKED',
});
