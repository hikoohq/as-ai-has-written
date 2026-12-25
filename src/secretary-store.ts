import { createHash, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, readlink, rename, rm, symlink, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { failedPrecondition, hasIdentityNamePlaceholder, invalidArgument, isValidQuotaBucket, MARKET_MARKER, notFound, resolveIdentityNameTemplate, SANDBOX_FILE_SCOPES, SANDBOX_LOCAL_PORT_MODES, type SandboxPolicy, type ChannelAttachmentKind, type ChatImageAttachment, type CoreIdentityRef, type ExecutionPermissionMode, type HarnessSessionMetrics, type HarnessSessionStatus, type MarketProvenance, type PluginLogger,
  type QuotaAlertLevel, type QuotaScopeKind, type QuotaScopeRef, type QuotaUnit, type SecretarySoulSummary, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readResource, resolveIdentity, validateAvatarUri, type GroupEvent, type Harness, type Identity, type Resource } from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, readJsonFile, readJsonValidated, hikooIdSchema, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { chatImagesSchema } from './attachments.js';
import { busySendModeSchema, executionPermissionModeSchema, fallbackConfigSchema, fallbackIdentitiesSchema, initialTaskSchema, marketProvenanceSchema, secretaryMemorySchema, sessionRotationConfigSchema,
  setupGroupSchema, setupWorkspaceSchema, startModeSchema, storedFallbackConfigSchema, teamPlanMemberSchema,
  type GroupFallbackConfig, type GroupSessionRotationConfig, type TeamPlanMemberSpec } from './contract.js';
import { fallbackOriginSchema, fallbackRunSchema, type FallbackRun, type MemberFallbackStatus } from './fallback.js';
import { jsonlFields, jsonlRows, withJsonlFile } from './jsonl.js';
import { parseFallbackIdentityHints, parseMarketIdentityHint, type MarketIdentityHint } from './market-identity-match.js';
import { hasQuoteNotes, messageQuotesSchema, type MessageQuote } from './quotes.js';
import { resolveMemberIdentityName, secretaryCcContext, snapshotAvatar, type GroupReplyVia, type SecretaryAuthor } from './rules.js';
import { SECRETARY_PERMISSION_DOMAINS, secretaryPermissionsPatchSchema, type SecretaryPermissionDomain, type SecretaryPermissions } from './secretary-permissions.js';
import { withFileLock, type ProjectGroup } from './store.js';
import type { TuiTakeoverInfo } from './tui-takeover.js';

export { DEFAULT_SECRETARY_PERMISSIONS, SECRETARY_PERMISSION_DOMAINS, resolveSecretaryPermissions, secretaryPermissionsPatchSchema } from './secretary-permissions.js';
export type { SecretaryPermissionDomain, SecretaryPermissions } from './secretary-permissions.js';

export const secretaryNameOf = (config: Pick<SecretaryConfig, 'name'>) => config.name?.trim() || '秘书';
export function secretaryDisplayName(
  config: Pick<SecretaryConfig, 'name'> & Partial<Pick<SecretaryConfig, 'id' | 'identity' | 'harness'>>,
  identityName?: string,
): string {
  const raw = secretaryNameOf(config);
  return resolveIdentityNameTemplate(raw, identityName, [config.identity, config.harness, config.id, '秘书']);
}
export async function resolveSecretaryDisplayName(
  home: string,
  config: Pick<SecretaryConfig, 'name'> & Partial<Pick<SecretaryConfig, 'id' | 'identity' | 'harness'>>,
  resources?: readonly Resource[],
): Promise<string> {
  const raw = secretaryNameOf(config);
  if (!hasIdentityNamePlaceholder(raw)) return raw;
  if (resources) {
    return secretaryDisplayName(config, resolveMemberIdentityName(config, resources));
  }
  const identity = await readSecretaryIdentity(home, config).catch(() => undefined);
  const identityName = identity ? (identity.kind === 'identity' ? identity.name : identity.label ?? identity.name) : undefined;
  return secretaryDisplayName(config, identityName);
}
export const secretaryBinding = ({ identity, harness }: Pick<SecretaryConfig, 'identity' | 'harness'>): CoreIdentityRef | undefined =>
  identity ? { identity } : harness ? { harness } : undefined;
export async function resolveSecretaryAuthorSnapshot(home: string, config: SecretaryConfig): Promise<AuthorSnapshot> {
  const ref = secretaryBinding(config);
  const resources = ref ? (await readCatalog(home, ['identity', 'harness'])).resources : [];
  const binding = ref && resolveIdentity(resources, ref, {}, true);
  const harnessId = binding?.harness?.id ?? binding?.identity?.harness ?? ref?.harness;
  const targetId = binding?.harness?.targetId;
  const avatar = config.fallbackOrigin ? undefined : snapshotAvatar(config.avatar);
  return {
    name: secretaryDisplayName(config, resolveMemberIdentityName(config, resources)),
    ...(ref?.identity && { identity: ref.identity }), ...(harnessId && { harnessId }), ...(targetId && { targetId }),
    ...(avatar && { avatar }),
  };
}

export async function resolveSecretaryAuthor(home: string, config: SecretaryConfig): Promise<SecretaryAuthor> {
  return { id: config.id, ...await resolveSecretaryAuthorSnapshot(home, config) };
}

export const secretaryPrimaryIdentity = (config: Pick<SecretaryConfig, 'identity' | 'fallbackOrigin'>) =>
  config.fallbackOrigin ? config.fallbackOrigin.identity : config.identity;
export const escalationChannelNotice = (groupName: string, summary: string) =>
  `[需您关注 · 超时空闲提醒] 「${groupName}」：${summary.replace(/(?:[。.]\s*)+$/u, '')}。请在 Hikoo 中确认处理。`;
export const secretaryApprovalModeSchema = z.enum(['manual', 'auto-routine', 'auto-all']);
export type SecretaryApprovalMode = z.infer<typeof secretaryApprovalModeSchema>;
export const secretaryMarketGovernanceSchema = z.strictObject({
  approvalMode: secretaryApprovalModeSchema.optional(),
  permissions: secretaryPermissionsPatchSchema.pick({ workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: true }).optional(),
  permissionMode: executionPermissionModeSchema.exclude(['inherit']).optional(),
});
const secretaryMarketRecommendations = {
  identityHint: z.unknown().transform(parseMarketIdentityHint).optional(),
  recommendedGovernance: secretaryMarketGovernanceSchema.optional(),
};
export const resolveApprovalMode = (config: Pick<SecretaryConfig, 'approvalMode' | 'autonomousGroupControl'>): SecretaryApprovalMode =>
  config.approvalMode ?? (config.autonomousGroupControl === true ? 'auto-all' : 'manual');
export const resolveSecretaryDispatchOnly = (config: Pick<SecretaryConfig, 'dispatchOnly'>) => config.dispatchOnly !== false;
const seqField = new Set(['seq']);
const quotaAlertFields = new Set(['ts', 'kind']);
export const secretaryIdentityFingerprint = (identity: Identity | Harness, soul: string, dispatchOnly = true,
  permissionMode?: Exclude<ExecutionPermissionMode, 'inherit'>) => createHash('sha256').update(JSON.stringify({
  ...(identity.kind === 'harness' ? { harness: identity.id, targetId: identity.targetId, entryPath: identity.entryPath } : {
    id: identity.id, harness: identity.harness, gateway: identity.gateway ?? null,
    model: identity.model ?? null, reasoningEffort: identity.reasoningEffort ?? null, systemPrompt: identity.systemPrompt ?? null,
  }),
  ...(soul.trim() ? { soul: soul.trim() } : {}),
  ...(dispatchOnly ? { dispatchOnly: true } : {}),
  ...(permissionMode !== undefined && { permissionMode }),
})).digest('hex');

const chatSequence = z.number().int().nonnegative();
const previousSessionSchema = z.object({
  recordId: nonEmptyStringSchema, previousRecordId: nonEmptyStringSchema.optional(),
  afterSeq: chatSequence, throughSeq: chatSequence,
});
export type SecretaryPreviousSession = z.output<typeof previousSessionSchema>;

export interface SecretaryConfig {
  id: string;
  enabled: boolean;
  identity?: string;
  harness?: string;
  identityHint?: MarketIdentityHint;
  recommendedGovernance?: z.output<typeof secretaryMarketGovernanceSchema>;
  name?: string;
  avatar?: string;
  bio?: string;
  tags?: string[];
  marketTemplateTags?: string[];
  [MARKET_MARKER]?: MarketProvenance;
  autoEscalateIdle?: boolean;
  autoStart?: boolean;
  dispatchOnly?: boolean;
  patrolIntervalMinutes?: number;
  sessionRotation?: GroupSessionRotationConfig;
  fallback?: GroupFallbackConfig;
  fallbackIdentities?: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
  fallbackOrigin?: CoreIdentityRef;
  fallbackRun?: FallbackRun;
  approvalMode?: SecretaryApprovalMode;
  permissionMode?: ExecutionPermissionMode;
  sandbox?: SandboxPolicy;
  autonomousGroupControl?: boolean;
  permissions?: Partial<SecretaryPermissions>;
  sessionId?: string;
  sessionRecordId?: string;
  previousRecordId?: string;
  previousSessions?: SecretaryPreviousSession[];
  chatAfterSeq?: number;
  sessionQuotaScope?: QuotaScopeRef;
  identityFingerprint?: string;
  nativeSessionId?: string;
  cwd?: string;
  updatedAt?: string;
}

export type SecretaryProfile = { config: SecretaryConfig; isChief: boolean };

export interface SecretarySessionInfo {
  state: 'stopped' | HarnessSessionStatus['state'];
  sessionId?: string;
  recordId?: string;
  targetId?: string;
  reason?: string;
  warnings: { code: string }[];
  busy: boolean;
  readonly running: boolean;
  capabilities: { interrupt: boolean; steer: boolean };
  metrics?: HarnessSessionMetrics;
  tui?: Omit<TuiTakeoverInfo, 'key'>;
}

export type SecretaryDeliveryMode = 'steered' | 'queued' | 'interrupted' | 'not-sent' | 'unverified';

export interface SecretarySummary {
  id: string;
  isChief: boolean;
  enabled: boolean;
  configured: boolean;
  pendingSetup: boolean;
  identityHint?: MarketIdentityHint;
  recommendedGovernance?: SecretaryConfig['recommendedGovernance'];
  name: string;
  avatar?: string;
  bio?: string;
  tags?: string[];
  userTags: string[];
  fromMarket?: boolean;
  market?: MarketProvenance;
  marketCategories?: string[];
  hasSoul: boolean;
  hasMemory: boolean;
  soulSummary?: SecretarySoulSummary;
  channelCount: number;
  identity?: string;
  harness?: string;
  pendingApprovals: number;
  pendingQuestions?: number;
  groupCount: number;
  state: 'disabled' | SecretarySessionInfo['state'];
  sessionId?: string;
  metrics?: HarnessSessionMetrics;
  busy: boolean;
  activeSince?: string;
  lastActivityAt?: string;
  lastCompletedSeq?: number;
  lastCompletedAt?: string;
  autoStart: boolean;
  patrolIntervalMinutes?: number;
  approvalMode: SecretaryApprovalMode;
  permissionMode?: ExecutionPermissionMode;
  readonly legacyPermissionMode?: Exclude<ExecutionPermissionMode, 'inherit'>;
  autonomousGroupControl: boolean;
  permissions: SecretaryPermissions;
  nativeSessionId?: string;
  quota?: UnifiedQuotaSnapshot;
  fallbackOrigin?: CoreIdentityRef;
  fallbackStatus?: MemberFallbackStatus;
}

export interface SecretaryRecovery {
  specVersion: '1';
  id: string;
  createdAt: string;
  handoffNote: string;
  resumeWorkspaces?: string[];
}

export interface SecretaryQuotaAlert {
  scope: QuotaScopeKind;
  scopeId: string;
  bucket?: string;
  scopeName?: string;
  level: QuotaAlertLevel;
  windowKey: string;
  windowLabel?: string;
  usedPercent?: number;
  remaining?: number;
  limit?: number;
  unit?: QuotaUnit;
  resetsAt?: string;
  affectedNames?: string[];
}

export interface SecretaryChannelSource {
  pluginId: string;
  channelName: string;
  accountId: string;
  accountLabel?: string;
  senderName?: string;
}

export interface SecretaryMediaAttachment {
  id: string;
  kind: ChannelAttachmentKind;
  filename?: string;
  mimeType: string;
  bytes: number;
  transcript?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  /** Runtime-only resolved absolute path hydrated by secretary.get (never persisted in chat.jsonl). */
  path?: string;
}

export interface AuthorSnapshot {
  name: string;
  identity?: string;
  harnessId?: string;
  targetId?: string;
  avatar?: string;
}

export interface SecretaryDispatchSource {
  secretaryId: string;
  secretaryName: string;
}

export interface SecretaryMessage {
  xCancelled?: true;
  seq: number;
  id: string;
  ts: string;
  anchorSeq?: number;
  role: 'user' | 'secretary' | 'system';
  text: string;
  xAuthorSnapshot?: AuthorSnapshot;
  replyToMessageId?: string;
  asyncReplyId?: string;
  quotes?: MessageQuote[];
  xQuoteOnly?: true;
  attachments?: ChatImageAttachment[];
  mediaAttachments?: SecretaryMediaAttachment[];
  xAttachmentOnly?: true;
  kind?: 'chat' | 'escalation' | 'action-result' | 'group-reply' | 'recovery' | 'patrol' | 'team-plan' | 'quota-alert' |
    'channel-delivery-failed' | 'channel-delivery-warning' | 'turn-failed' | 'turn-interrupted' | 'scheduled-task' | 'boundary-approval';
  channelDelivery?: { code?: string; channelName?: string; accountLabel?: string; reason?: string; muted?: boolean };
  channelSource?: SecretaryChannelSource;
  dispatchSource?: SecretaryDispatchSource;
  quotaAlert?: SecretaryQuotaAlert;
  escalation?: { workspaceId: string; groupName: string; escalatedId: string; escalateMinutes: number };
  groupReply?: { workspaceId: string; groupName: string; fromId: string; fromName: string; messageId: string; seq: number; via?: GroupReplyVia };
  teamProposal?: { workspaceId: string; groupName: string; proposalId: string; proposedByName?: string; memberCount?: number; userOnly?: boolean };
  boundaryApproval?: { workspaceId: string; approvalId: string };
  actionResult?: { workspaceId: string; groupName: string; seq?: number; status?: Exclude<SecretaryApproval['status'], 'pending'> };
}

export interface CreateGroupDraft {
  workspaceId?: string;
  workspace?: z.output<typeof setupWorkspaceSchema>;
  plannedRootPath?: string;
  orgChart?: unknown;
  templateId?: string;
  templateName?: string;
  group: ProjectGroup;
  initialTask?: z.output<typeof initialTaskSchema>;
  startMode: z.output<typeof startModeSchema>;
}

export interface GovernedActionDraft {
  domain: SecretaryPermissionDomain;
  action: string;
  level: 'routine' | 'high';
  params?: Record<string, unknown>;
  paramsPreview?: string;
  hasEphemeralSecret?: boolean;
  plannedRootPath?: string;
}

export interface SecretaryApproval {
  id: string;
  kind: 'group-message' | 'progress-update' | 'create-group' | 'team-plan' | 'governed-action';
  createdAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'failed';
  workspaceId: string;
  groupName: string;
  mentions?: string[];
  mentionNames?: string[];
  text?: string;
  progressPatch?: Record<string, unknown>;
  clearProgress?: boolean;
  summaryText?: string;
  reason?: string;
  escalationId?: string;
  decidedAt?: string;
  createGroup?: CreateGroupDraft;
  teamPlan?: { proposedBy: string; proposedByName: string; members: TeamPlanMemberSpec[] };
  governedAction?: GovernedActionDraft;
  userOnly?: boolean;
  result?: {
    messageId?: string; seq?: number; cleared?: boolean; error?: string; note?: string;
    summary?: string; data?: unknown;
    workspaceId?: string; createdGroup?: boolean; initialTaskId?: string; initialTaskError?: string;
    startedMembers?: string[]; failedStarts?: { memberId: string; error: string }[]; startDeferred?: boolean;
    addedMembers?: string[]; failedMembers?: { memberId: string; error: string }[];
  };
}

const compareDecidedApprovals = (a: SecretaryApproval, b: SecretaryApproval) =>
  (b.decidedAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.createdAt);

function compactDecidedApproval({ id, kind, createdAt, status, workspaceId, groupName, decidedAt, summaryText, reason, escalationId, userOnly,
  clearProgress, mentions, mentionNames, text, governedAction, result }: SecretaryApproval): SecretaryApproval {
  return {
    id, kind, createdAt, status, workspaceId, groupName, decidedAt, summaryText, reason, escalationId, userOnly, clearProgress, mentions, mentionNames,
    ...(kind === 'group-message' && { text }),
    ...(governedAction && { governedAction: {
      domain: governedAction.domain, action: governedAction.action, level: governedAction.level,
      ...(governedAction.hasEphemeralSecret && { hasEphemeralSecret: true }),
    } }),
    ...(result && { result: {
      messageId: result.messageId, seq: result.seq, cleared: result.cleared, error: result.error, note: result.note, summary: result.summary,
      workspaceId: result.workspaceId, createdGroup: result.createdGroup, initialTaskId: result.initialTaskId, startedMembers: result.startedMembers,
      initialTaskError: result.initialTaskError, startDeferred: result.startDeferred,
      failedStarts: result.failedStarts, addedMembers: result.addedMembers, failedMembers: result.failedMembers,
    } }),
  };
}

export type SecretaryChatEntry = Omit<SecretaryMessage, 'seq' | 'id' | 'ts' | 'xAuthorSnapshot'>;

function isCompletedSecretaryTurn({ role, kind }: SecretaryChatEntry) {
  return role === 'secretary' ? kind === undefined || kind === 'chat' : role === 'system' && kind === 'turn-failed';
}
export type ApprovalDraft = Omit<SecretaryApproval, 'id' | 'createdAt' | 'status'>;
export type PersistedTurn = { messageId: string; chatSeq?: number; prompt: string; sent?: boolean; escalation?: SecretaryMessage['escalation']; patrol?: true; patrolIssueCount?: number;
  patrolWorkspaceIds?: string[]; groupReplyWorkspaceId?: string; channelSource?: SecretaryChannelSource; scheduledTask?: true; priority?: true;
  dispatchSource?: SecretaryDispatchSource; dispatchSteer?: true; boundaryApproval?: SecretaryMessage['boundaryApproval'];
  teamProposal?: SecretaryMessage['teamProposal'];
  attachments?: ChatImageAttachment[]; mediaAttachments?: SecretaryMediaAttachment[]; xAttachmentOnly?: true };

const versionSchema = z.string().regex(/^1(?:\.\d+){0,2}$/);
const nativeSessionIdSchema = z.string().trim().min(1).max(256).refine(
  value => value !== '.' && value !== '..' && !/[\\/\u0000-\u001f\u007f-\u009f]/.test(value),
  'Invalid nativeSessionId.',
);
const cwdSchema = z.string().refine(isAbsolute, 'cwd must be an absolute path.');
const bioSchema = z.string().trim().refine(value => !/[\r\n\u2028\u2029]/.test(value) && Array.from(value).length <= 160,
  'Bio must fit on one line and contain at most 160 characters.');
const avatarSchema = z.string().transform(value => validateAvatarUri(value));
const tagsSchema = z.array(z.string().trim().min(1).refine(value => Array.from(value).length <= 32,
  'Tags must contain at most 32 characters.')).transform(tags => [...new Set(tags)])
  .refine(tags => tags.length <= 12, 'Use at most 12 distinct tags.');
const patrolIntervalSchema = z.number().int().min(0).max(1440).nullable().transform(value => value ?? 0).optional();
const secretaryFallbackSettings = {
  fallback: fallbackConfigSchema.optional(),
  fallbackIdentities: fallbackIdentitiesSchema.optional(),
  fallbackIdentityHints: z.unknown().transform(raw => parseFallbackIdentityHints(raw)).optional(),
};
const secretarySandboxSchema = z.strictObject({
  fileScope: z.enum(SANDBOX_FILE_SCOPES).optional(),
  extraWritePaths: z.array(z.string()).max(32).optional(),
  localPortMode: z.enum(SANDBOX_LOCAL_PORT_MODES).optional(),
});
const storedSettings = {
  enabled: z.boolean().default(false),
  identity: z.string().optional(),
  harness: hikooIdSchema.optional(),
  ...secretaryMarketRecommendations,
  name: z.string().optional(),
  avatar: avatarSchema.optional(),
  bio: bioSchema.optional(),
  tags: tagsSchema.optional(),
  marketTemplateTags: tagsSchema.optional(),
  [MARKET_MARKER]: marketProvenanceSchema.optional(),
  autoEscalateIdle: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  dispatchOnly: z.boolean().optional(),
  patrolIntervalMinutes: patrolIntervalSchema,
  sessionRotation: sessionRotationConfigSchema.optional(),
  ...secretaryFallbackSettings,
  fallback: storedFallbackConfigSchema.optional(),
  fallbackOrigin: fallbackOriginSchema.optional(),
  fallbackRun: fallbackRunSchema.optional(),
  approvalMode: secretaryApprovalModeSchema.optional(),
  permissionMode: executionPermissionModeSchema.optional(),
  sandbox: secretarySandboxSchema.optional(),
  autonomousGroupControl: z.boolean().optional(),
  permissions: secretaryPermissionsPatchSchema.optional(),
  sessionId: z.string().optional(),
  sessionRecordId: z.string().optional(),
  previousRecordId: nonEmptyStringSchema.optional(),
  previousSessions: z.array(previousSessionSchema).optional(),
  chatAfterSeq: chatSequence.optional(),
  sessionQuotaScope: z.object({ scope: z.enum(['gateway', 'account', 'harness']), id: hikooIdSchema,
    bucket: z.string().refine(isValidQuotaBucket).optional() }).optional(),
  identityFingerprint: z.string().optional(),
  nativeSessionId: nativeSessionIdSchema.optional(),
  cwd: cwdSchema.optional(),
  updatedAt: z.string().optional(),
};
const singleSecretaryIdentity = ({ identity, harness }: { identity?: string | null; harness?: string | null }) =>
  !(identity && harness);
const identityConflict = '请选择自定义身份或默认身份。';
const legacyConfigSchema = z.object({ specVersion: versionSchema.default('1'), ...storedSettings });
const registrySchema = z.object({
  specVersion: versionSchema,
  chiefSecretaryId: hikooIdSchema.optional(),
  items: z.array(z.object({ id: hikooIdSchema, ...storedSettings }).refine(singleSecretaryIdentity, identityConflict)),
});
const registryChief = (items: SecretaryConfig[], chiefSecretaryId?: string) =>
  items.some(item => item.id === chiefSecretaryId) ? chiefSecretaryId : items[0]?.id;
const recoverySchema = z.object({
  specVersion: versionSchema.transform(() => '1' as const),
  id: hikooIdSchema,
  createdAt: z.string(),
  handoffNote: nonEmptyStringSchema,
  resumeWorkspaces: z.array(hikooIdSchema).optional(),
});

// Older approval entries may contain additional fields.
const memberFailureSchema = z.object({ memberId: z.string(), error: z.string() });
const storedApprovalSchema = z.object({
  id: z.string(),
  kind: z.enum(['group-message', 'progress-update', 'create-group', 'team-plan', 'governed-action']),
  createdAt: z.string(),
  status: z.enum(['pending', 'approved', 'rejected', 'failed']),
  workspaceId: z.string(),
  groupName: z.string(),
  mentions: z.array(z.string()).optional(),
  mentionNames: z.array(z.string()).optional(),
  text: z.string().optional(),
  progressPatch: z.record(z.string(), z.unknown()).optional(),
  clearProgress: z.boolean().optional(),
  summaryText: z.string().optional(),
  reason: z.string().optional(),
  escalationId: z.string().optional(),
  decidedAt: z.string().optional(),
  createGroup: z.object({
    workspaceId: hikooIdSchema.optional(), workspace: setupWorkspaceSchema.optional(),
    plannedRootPath: nonEmptyStringSchema.optional(), orgChart: z.unknown().optional(),
    templateId: hikooIdSchema.optional(), templateName: z.string().optional(),
    group: setupGroupSchema.omit({ orgChart: true }).extend({ specVersion: z.string(), avatar: z.string().optional() })
      .transform(({ patrol, idleWatch, ...group }) => ({ ...group, ...(patrol && { patrol }), ...(idleWatch && { idleWatch }) })),
    initialTask: initialTaskSchema.optional(), startMode: startModeSchema,
  }).optional(),
  teamPlan: z.object({ proposedBy: hikooIdSchema, proposedByName: z.string(), members: z.array(teamPlanMemberSchema).min(1).max(20) }).optional(),
  governedAction: z.object({
    domain: z.enum(SECRETARY_PERMISSION_DOMAINS), action: nonEmptyStringSchema, level: z.enum(['routine', 'high']),
    params: z.record(z.string(), z.unknown()).optional(), paramsPreview: z.string().optional(), hasEphemeralSecret: z.boolean().optional(),
    plannedRootPath: nonEmptyStringSchema.optional(),
  }).optional(),
  userOnly: z.boolean().optional(),
  result: z.object({
    messageId: z.string().optional(),
    seq: z.number().optional(),
    cleared: z.boolean().optional(),
    error: z.string().optional(),
    summary: z.string().optional(), data: z.unknown().optional(),
    note: z.string().optional(), workspaceId: z.string().optional(), createdGroup: z.boolean().optional(), initialTaskId: z.string().optional(),
    initialTaskError: z.string().optional(), startDeferred: z.boolean().optional(),
    startedMembers: z.array(z.string()).optional(), failedStarts: z.array(memberFailureSchema).optional(),
    addedMembers: z.array(z.string()).optional(), failedMembers: z.array(memberFailureSchema).optional(),
  }).optional(),
});

const storedApprovalsSchema = z.array(storedApprovalSchema);

export const secretaryTargetInputSchema = z.object({ secretaryId: hikooIdSchema });
export const secretaryDeleteInputSchema = secretaryTargetInputSchema.extend({ handoffToSecretaryId: hikooIdSchema.optional() });
export const secretaryRotateInputSchema = z.strictObject({
  ...secretaryTargetInputSchema.shape, focus: z.string().trim().max(800).optional(),
});
export const secretaryGetInputSchema = secretaryTargetInputSchema.extend({
  limit: z.number().int().min(1).optional(),
  beforeSeq: z.number().int().min(1).optional(),
});
export const secretaryDispatchInputSchema = z.strictObject({
  ...secretaryTargetInputSchema.shape,
  text: z.string().trim().min(1).max(32_000),
  busyMode: busySendModeSchema.optional(),
});
export const secretaryChatListInputSchema = z.strictObject({
  ...secretaryTargetInputSchema.shape,
  limit: z.number().int().min(1).max(50).default(20),
  afterSeq: z.number().int().nonnegative().optional(),
});

const groupBindingsSchema = z.object({
  workspaceIds: z.array(hikooIdSchema),
  coWorkspaceIds: z.array(hikooIdSchema).optional(),
});
export type SecretaryGroupBindings = z.output<typeof groupBindingsSchema>;

export const secretarySettingsSchema = z.object({
  enabled: z.boolean().optional(),
  identity: z.union([hikooIdSchema, z.literal(''), z.null()]).optional(),
  harness: z.union([hikooIdSchema, z.literal(''), z.null()]).optional(),
  ...secretaryMarketRecommendations,
  name: z.string().optional(),
  avatar: z.union([z.null(), z.literal(''), avatarSchema]).optional(),
  bio: bioSchema.nullish(),
  tags: tagsSchema.optional(),
  userTags: z.array(z.string()).optional(),
  soul: z.string().refine(value => Buffer.byteLength(value) <= 32 * 1024, 'SOUL.md must be at most 32 KiB.').optional(),
  memory: secretaryMemorySchema.optional(),
  autoEscalateIdle: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  dispatchOnly: z.boolean().optional(),
  patrolIntervalMinutes: patrolIntervalSchema,
  sessionRotation: sessionRotationConfigSchema.optional(),
  ...secretaryFallbackSettings,
  approvalMode: secretaryApprovalModeSchema.optional(),
  permissionMode: executionPermissionModeSchema.nullable().optional(),
  sandbox: secretarySandboxSchema.optional(),
  autonomousGroupControl: z.boolean().optional(),
  permissions: secretaryPermissionsPatchSchema.optional(),
  groupBindings: groupBindingsSchema.optional(),
});
export type SecretarySettings = z.output<typeof secretarySettingsSchema>;
export const secretarySelfSettingsSchema = z.strictObject(secretarySettingsSchema.pick({
  name: true, bio: true, avatar: true, patrolIntervalMinutes: true, autoEscalateIdle: true, autoStart: true, soul: true, userTags: true,
}).shape);
export const secretaryTemplateInputSchema = secretarySettingsSchema.pick({
  name: true, bio: true, soul: true, memory: true, fallback: true, fallbackIdentities: true, fallbackIdentityHints: true,
});
export const secretaryCreateInputSchema = secretarySettingsSchema.extend({ id: hikooIdSchema.optional() }).refine(singleSecretaryIdentity, identityConflict);
export const secretaryConfigureInputSchema = secretaryTargetInputSchema.extend(secretarySettingsSchema.shape).refine(singleSecretaryIdentity, identityConflict);
export const secretarySetGroupsInputSchema = secretaryTargetInputSchema.extend(groupBindingsSchema.shape);
export const secretaryAttachInputSchema = secretaryTargetInputSchema.extend({
  nativeSessionId: z.unknown().optional(), cwd: z.unknown().optional(),
}).transform(({ secretaryId, nativeSessionId, cwd }) => {
  const session = nativeSessionIdSchema.safeParse(nativeSessionId);
  if (!session.success)
    throw invalidArgument('请输入有效的会话 ID。', { code: 'SECRETARY_ATTACH_SESSION_ID_INVALID', field: 'nativeSessionId' });
  const directory = cwdSchema.optional().safeParse(cwd);
  if (!directory.success || directory.data?.includes('\0'))
    throw invalidArgument('工作目录须为绝对路径。', { code: 'SECRETARY_ATTACH_CWD_INVALID', field: 'cwd' });
  return { secretaryId, nativeSessionId: session.data, cwd: directory.data };
});

export const secretarySendInputSchema = secretaryTargetInputSchema.extend({
  text: z.string().optional(),
  quotes: messageQuotesSchema.optional(),
  attachments: chatImagesSchema,
  commandMode: z.enum(['confirm', 'text']).optional(),
  busyMode: busySendModeSchema.optional(),
}).refine(({ text, quotes, attachments }) => Boolean(text?.trim() || hasQuoteNotes(quotes) || attachments?.length),
  'text, a quote note or an image is required.');

export const secretaryDecideInputSchema = secretaryTargetInputSchema.extend({
  id: nonEmptyStringSchema,
  text: nonEmptyStringSchema.optional(),
});

export const pendingApprovalCount = (approvals: readonly SecretaryApproval[]) =>
  approvals.filter(approval => approval.status === 'pending').length;

export function archiveSessionRecord(config: SecretaryConfig, throughSeq: number,
  recordId = config.sessionRecordId, explicitAfterSeq?: number) {
  if (!recordId) return;
  const sessions = config.previousSessions ?? [];
  const last = sessions.at(-1);
  if (sessions.some(row => row.recordId === recordId)) {
    if (last?.recordId === recordId) config.previousRecordId = recordId;
    return;
  }
  const afterSeq = Math.max(last?.throughSeq ?? 0, explicitAfterSeq ?? config.chatAfterSeq ?? 0);
  const safeThrough = Math.max(afterSeq, throughSeq);
  const previousRecordId = config.previousRecordId;
  config.previousSessions = [...sessions, {
    recordId, ...(previousRecordId && previousRecordId !== recordId ? { previousRecordId } : {}), afterSeq, throughSeq: safeThrough,
  }];
  config.previousRecordId = recordId;
  config.chatAfterSeq = safeThrough;
}

export function clearActiveSession(config: SecretaryConfig, { clearNative = false } = {}) {
  delete config.sessionId;
  delete config.sessionRecordId;
  delete config.sessionQuotaScope;
  delete config.identityFingerprint;
  if (clearNative) {
    delete config.nativeSessionId;
    delete config.cwd;
  }
}

export function clearSessionBinding(config: SecretaryConfig) {
  clearActiveSession(config, { clearNative: true });
  delete config.previousRecordId;
}

export function continuityStartSeq(config: SecretaryConfig) {
  let recordId = config.previousRecordId, afterSeq = config.chatAfterSeq ?? 0;
  if (!recordId || !config.previousSessions?.length) return afterSeq;
  const records = new Map(config.previousSessions.map(row => [row.recordId, row]));
  const visited = new Set<string>();
  while (recordId && !visited.has(recordId)) {
    const record = records.get(recordId);
    if (!record) break;
    visited.add(recordId);
    afterSeq = record.afterSeq;
    recordId = record.previousRecordId;
  }
  return afterSeq;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export async function readSecretaryIdentity(home: string, { identity, harness }: Pick<SecretaryConfig, 'identity' | 'harness'>): Promise<Identity | Harness> {
  try {
    if (identity) return await readResource(home, 'identity', identity) as Identity;
    return await readResource(home, 'harness', harness!) as Harness;
  }
  catch (error) {
    if (!missing(error)) throw error;
    throw notFound('秘书身份不存在。', { code: 'IDENTITY_NOT_FOUND' });
  }
}

const exists = (path: string) => lstat(path).then(() => true, error => {
  if (missing(error)) return false;
  throw error;
});
const ccCursorsSchema = z.record(hikooIdSchema, z.number().int().nonnegative());

export type RegisterDeleteRollback = (target: string, restore: () => Promise<void>) => void;

export class SecretaryStore {
  readonly dir: string;
  private readonly registryFile: string;
  private migration?: Promise<void>;

  constructor(readonly home: string) {
    this.dir = join(home, 'secretary');
    this.registryFile = join(this.dir, 'secretaries.json');
  }

  private async migrate() {
    if (await exists(this.registryFile)) return;
    const legacy = await readJsonValidated(join(this.dir, 'config.json'), legacyConfigSchema);
    if (!legacy) return;
    const { specVersion: _version, ...settings } = legacy;
    const dest = join(this.dir, 'items', 'default');
    await mkdir(dest, { recursive: true, mode: 0o700 });
    for (const name of ['chat.jsonl', 'approvals.json', 'workspace']) {
      const target = join(dest, name);
      if (!(await exists(target))) {
        await rename(join(this.dir, name), target).catch(error => {
          if (!missing(error)) throw error;
        });
      }
    }
    // Existing runtime records resume using the original working directory.
    const oldWorkspace = join(this.dir, 'workspace'), newWorkspace = join(dest, 'workspace');
    if (settings.sessionRecordId && !(await exists(oldWorkspace)) && await exists(newWorkspace)) {
      await symlink(newWorkspace, oldWorkspace, 'junction');
    }
    await this.saveConfigs([{ id: 'default', ...settings }]);
  }

  async readRegistry() {
    await (this.migration ??= this.migrate().catch(error => {
      this.migration = undefined;
      throw error;
    }));
    const { items, chiefSecretaryId } = await readJsonValidated(this.registryFile, registrySchema) ?? { items: [], chiefSecretaryId: undefined };
    return { items, chiefSecretaryId: registryChief(items, chiefSecretaryId) };
  }

  async readConfigs(): Promise<SecretaryConfig[]> {
    return (await this.readRegistry()).items;
  }

  async requireConfig(id: string) {
    return (await this.requireProfile(id)).config;
  }

  async requireProfile(id: string): Promise<SecretaryProfile> {
    const { items, chiefSecretaryId } = await this.readRegistry();
    const config = items.find(item => item.id === id);
    if (!config) throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
    return { config, isChief: id === chiefSecretaryId };
  }

  saveConfigs(items: SecretaryConfig[], chiefSecretaryId?: string) {
    return writeJsonAtomic(this.registryFile, { specVersion: '1', items, chiefSecretaryId: registryChief(items, chiefSecretaryId) }, { mode: 0o600 });
  }

  async saveConfig(config: SecretaryConfig) {
    const { items, chiefSecretaryId } = await this.readRegistry();
    await this.saveConfigs(items.map(item => item.id === config.id ? config : item), chiefSecretaryId);
  }

  private async removeLegacyWorkspaceLink(id: string) {
    if (id !== 'default') return;
    const legacyWorkspace = join(this.dir, 'workspace');
    const target = await readlink(legacyWorkspace).catch(error => {
      if (missing(error) || (error as NodeJS.ErrnoException).code === 'EINVAL') return;
      throw error;
    });
    if (target !== join(this.dir, 'items', id, 'workspace')) return;
    await unlink(legacyWorkspace);
    return target;
  }

  async archiveItem(id: string, registerRollback: RegisterDeleteRollback) {
    const source = join(this.dir, 'items', id), archiveDir = join(this.dir, 'archived');
    await mkdir(archiveDir, { recursive: true, mode: 0o700 });
    if (!(await lstat(archiveDir)).isDirectory()) throw failedPrecondition('秘书归档位置必须是本地目录。');
    const archive = join(archiveDir, id + '-' + randomUUID());
    const moved = await rename(source, archive).then(() => true, error => {
      if (missing(error)) return false;
      throw error;
    });
    let legacyTarget: string | undefined;
    registerRollback('archive', async () => {
      if (moved) await rename(archive, source);
      if (legacyTarget) await symlink(legacyTarget, join(this.dir, 'workspace'), 'junction');
    });
    legacyTarget = await this.removeLegacyWorkspaceLink(id);
    return moved ? readJsonFile<PersistedTurn[]>(join(archive, 'pending-turns.json'), []) : [];
  }

  async removeItem(id: string) {
    await this.removeLegacyWorkspaceLink(id);
    await rm(join(this.dir, 'items', id), { recursive: true, force: true });
  }
}

type ChatTail = { size: number; seq: number; completedSeq?: number; completedAt?: string };

export class SecretaryItemStore {
  readonly dir: string;
  private chatTail?: ChatTail;

  constructor(private readonly registry: SecretaryStore, readonly id: string, private readonly logger: PluginLogger) {
    this.dir = join(registry.dir, 'items', id);
  }

  requireConfig() { return this.registry.requireConfig(this.id); }

  readMarkdown(name: 'SOUL.md' | 'MEMORY.md') {
    return readFile(join(this.dir, name), 'utf8').catch(error => {
      if (missing(error)) return '';
      throw error;
    });
  }

  async writeMarkdown(name: 'SOUL.md' | 'MEMORY.md', content: string) {
    const path = join(this.dir, name);
    if (content === '') {
      await unlink(path).catch(error => { if (!missing(error)) throw error; });
      return;
    }
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.dir, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  writeRecovery(rec: SecretaryRecovery) {
    return writeJsonAtomic(join(this.dir, 'recovery.json'), rec, { mode: 0o600 });
  }

  hasRecovery() { return exists(join(this.dir, 'recovery.json')); }

  clearRecovery() {
    return unlink(join(this.dir, 'recovery.json')).catch(error => { if (!missing(error)) throw error; });
  }

  withWriteLock<T>(task: () => Promise<T>) {
    return withFileLock(join(this.dir, 'pending-turns.lock'), task);
  }

  readPendingTurns() {
    return readJsonFile<PersistedTurn[]>(join(this.dir, 'pending-turns.json'), []);
  }

  savePendingTurns(turns: PersistedTurn[]) {
    const path = join(this.dir, 'pending-turns.json');
    return turns.length ? writeJsonAtomic(path, turns, { mode: 0o600 })
      : unlink(path).catch(error => { if (!missing(error)) throw error; });
  }

  private get ccCursorsFile() { return join(this.dir, 'cc-cursors.json'); }

  async unreadCc(workspaceId: string, events: readonly GroupEvent[], upToSeq?: number) {
    const cursors = await readJsonValidated(this.ccCursorsFile, ccCursorsSchema, {}).catch(error => {
      this.logger.warn('Could not read secretary CC cursors.', { secretaryId: this.id, message: String(error) });
      return undefined;
    });
    if (!cursors) return [];
    const floor = Object.hasOwn(cursors, workspaceId) ? cursors[workspaceId] : 0;
    return secretaryCcContext(events, this.id, floor, upToSeq);
  }

  async advanceCcCursors(sequences: Record<string, number>) {
    const entries = Object.entries(sequences);
    if (!entries.length) return;
    await this.withWriteLock(async () => {
      const cursors = await readJsonValidated(this.ccCursorsFile, ccCursorsSchema, {});
      const updates = entries.filter(([workspaceId, seq]) => !Object.hasOwn(cursors, workspaceId) || seq > cursors[workspaceId]);
      if (updates.length) await writeJsonAtomic(this.ccCursorsFile, { ...cursors, ...Object.fromEntries(updates) }, { mode: 0o600 });
    });
  }

  async consumeRecovery(): Promise<SecretaryRecovery | undefined> {
    const file = join(this.dir, 'recovery.json');
    let content: string;
    try {
      content = await readFile(file, 'utf8');
      await unlink(file);
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    try {
      const recovery = recoverySchema.parse(JSON.parse(content));
      if (recovery.id !== this.id) throw new Error('Recovery belongs to another secretary.');
      return recovery;
    } catch {
      this.logger.warn('Discarded an invalid secretary recovery file.', { secretaryId: this.id });
    }
  }

  readApprovals(): Promise<SecretaryApproval[]> {
    return readJsonValidated<SecretaryApproval[]>(
      join(this.dir, 'approvals.json'),
      storedApprovalsSchema,
      [],
    );
  }

  saveApprovals(approvals: SecretaryApproval[]) {
    const decided = approvals.filter(row => row.status !== 'pending')
      .reverse().sort(compareDecidedApprovals).slice(0, 200);
    const retained = new Set(decided.map(row => row.id));
    return writeJsonAtomic(
      join(this.dir, 'approvals.json'),
      approvals.filter(row => row.status === 'pending' || retained.has(row.id))
        .map(row => row.status === 'pending' ? row : compactDecidedApproval(row)),
      { mode: 0o600 },
    );
  }

  private async readChatFile(): Promise<SecretaryMessage[]> {
    const content = await readFile(join(this.dir, 'chat.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return content.split('\n').filter(Boolean).map(row => JSON.parse(row) as SecretaryMessage);
  }

  async readChat() { return (await this.readChatFile()).filter(row => !row.xCancelled); }

  async markChatCancelled(messageId: string) {
    const rows = await this.readChatFile();
    const row = rows.find(row => row.id === messageId);
    if (!row || row.xCancelled) return;
    row.xCancelled = true;
    const path = join(this.dir, 'chat.jsonl'), temporary = join(this.dir, '.chat-' + randomUUID() + '.tmp');
    try {
      await writeFile(temporary, rows.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
      this.chatTail = undefined;
    } finally {
      await unlink(temporary).catch(missing);
    }
  }

  findChatMessage(messageId: string) {
    return withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { size }) => {
      for await (const { text, terminated } of jsonlRows(file, size)) {
        if (!text || !terminated || !text.includes(messageId)) continue;
        const row = JSON.parse(text) as SecretaryMessage;
        if (row.id === messageId) return row;
      }
    });
  }

  async hasQuotaAlertSince(since: number, matches: (alert: SecretaryQuotaAlert) => boolean): Promise<boolean> {
    return await withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { size }) => {
      for await (const { text, terminated } of jsonlRows(file, size)) {
        if (!text || !terminated || (since <= 0 && !text.includes('"quota-alert"'))) continue;
        const { ts, kind } = jsonlFields(text, quotaAlertFields);
        const time = typeof ts === 'string' ? Date.parse(ts) : NaN;
        if (!Number.isFinite(time)) continue;
        if (time < since) break;
        if (kind !== 'quota-alert') continue;
        const { quotaAlert } = JSON.parse(text) as SecretaryMessage;
        if (quotaAlert && matches(quotaAlert)) return true;
      }
      return false;
    }) ?? false;
  }

  private async readChatTail(file: FileHandle, size: number): Promise<ChatTail> {
    if (this.chatTail?.size === size) return this.chatTail;
    const tail: ChatTail = { size, seq: 0 };
    for await (const { text } of jsonlRows(file, size)) {
      if (!text) continue;
      const row = JSON.parse(text) as SecretaryMessage;
      if (!Number.isSafeInteger(row?.seq) || row.seq <= 0) continue;
      if (tail.seq === 0) tail.seq = row.seq;
      if (typeof row.ts !== 'string' || !isCompletedSecretaryTurn(row)) continue;
      tail.completedSeq = row.seq;
      tail.completedAt = row.ts;
      break;
    }
    return this.chatTail = tail;
  }

  async chatActivity() {
    const activity = await withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { mtime, size }) => {
      const tail = await this.readChatTail(file, size).catch(error => {
        // A damaged chat line should not prevent the catalog from listing this secretary.
        if (!(error instanceof SyntaxError)) throw error;
      });
      return { lastActivityAt: mtime.toISOString(),
        ...(tail?.completedSeq !== undefined && { lastCompletedSeq: tail.completedSeq, lastCompletedAt: tail.completedAt }) };
    });
    if (!activity) this.chatTail = undefined;
    return activity;
  }

  async chatSequence() {
    return await withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { size }) =>
      (await this.readChatTail(file, size)).seq) ?? 0;
  }

  newChatAfterSeq() {
    return this.withWriteLock(async () => {
      const first = (await this.readPendingTurns()).reduce((seq, turn) =>
        turn.sent || turn.chatSeq === undefined ? seq : Math.min(seq, turn.chatSeq), Infinity);
      return Number.isFinite(first) ? first - 1 : await this.chatSequence();
    });
  }

  withChatRows<T>(range: { afterSeq: number; throughSeq: number }, read: (rows: AsyncIterable<SecretaryMessage>) => Promise<T>) {
    return withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { size }) => {
      async function* rows() {
        for await (const { text, terminated } of jsonlRows(file, size)) {
          if (!text || !terminated) continue;
          const row = JSON.parse(text) as SecretaryMessage;
          if (row.seq <= range.afterSeq) return;
          if (!row.xCancelled && row.seq <= range.throughSeq) yield row;
        }
      }
      return read(rows());
    });
  }

  withConversation<T>(range: { afterSeq: number; throughSeq: number }, read: (rows: AsyncIterable<SecretaryMessage>) => Promise<T>) {
    return this.withChatRows(range, rows => read((async function* () {
      for await (const row of rows) {
        if ((row.role !== 'system' || row.kind === 'group-reply') && row.text.trim()) yield row;
      }
    })()));
  }

  async hasAsyncReply(replyId: string, scanLimit = 200): Promise<boolean> {
    return await withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { size }) => {
      let seen = 0;
      for await (const { text, terminated } of jsonlRows(file, size)) {
        if (!text || !terminated) continue;
        if (++seen > scanLimit) break;
        if (!text.includes(replyId)) continue;
        try {
          if ((JSON.parse(text) as SecretaryMessage).asyncReplyId === replyId) return true;
        } catch {}
      }
      return false;
    }) ?? false;
  }

  private async resolveAuthorSnapshot(): Promise<AuthorSnapshot> {
    const config = (await this.registry.readConfigs()).find(row => row.id === this.id);
    return config ? resolveSecretaryAuthorSnapshot(this.registry.home, config) : { name: '秘书' };
  }

  // Writes to chat and pending turns share the item lock during plugin replacement.
  appendChat(entry: SecretaryChatEntry): Promise<SecretaryMessage>;
  appendChat(entry: SecretaryChatEntry, shouldWrite?: () => boolean): Promise<SecretaryMessage | undefined>;
  async appendChat(entry: SecretaryChatEntry, shouldWrite?: () => boolean) {
    const path = join(this.dir, 'chat.jsonl');
    const tail = await withJsonlFile(path, (file, { size }) => this.readChatTail(file, size)) ?? { size: 0, seq: 0 };
    const { mediaAttachments, ...fields } = entry;
    const row: SecretaryMessage = { ...fields,
      ...(mediaAttachments && { mediaAttachments: mediaAttachments.map(({ path: _path, ...item }) => item) }),
      id: randomUUID(), ts: new Date().toISOString(), seq: tail.seq + 1 };
    if (entry.role === 'secretary') row.xAuthorSnapshot = await this.resolveAuthorSnapshot();
    const line = JSON.stringify(row) + '\n';
    if (shouldWrite && !shouldWrite()) return;
    await appendFile(path, line, { mode: 0o600 });
    this.chatTail = { ...tail, size: tail.size + Buffer.byteLength(line), seq: row.seq,
      ...(isCompletedSecretaryTurn(row) && { completedSeq: row.seq, completedAt: row.ts }) };
    return row;
  }

  async readChatPage(pageSize: number, before: number) {
    return await withJsonlFile(join(this.dir, 'chat.jsonl'), async (file, { size }) => {
      const chat: SecretaryMessage[] = [];
      for await (const { text, terminated } of jsonlRows(file, size)) {
        if (!text || !terminated) continue;
        if (before !== Infinity && Number(jsonlFields(text, seqField).seq) >= before) continue;
        if (chat.length === pageSize) {
          if (text.includes('"xCancelled"') && (JSON.parse(text) as SecretaryMessage).xCancelled) continue;
          return { chat: chat.reverse(), hasMore: true };
        }
        const row = JSON.parse(text) as SecretaryMessage;
        if (!row.xCancelled) chat.push(row);
      }
      return { chat: chat.reverse(), hasMore: false };
    }) ?? { chat: [], hasMore: false };
  }

  async readDispatchChatRows(limit: number, afterSeq?: number) {
    return await this.withChatRows({ afterSeq: afterSeq ?? 0, throughSeq: Infinity }, async rows => {
      const chat: SecretaryMessage[] = [];
      let hasMore = false;
      for await (const row of rows) {
        if (chat.length === limit) {
          hasMore = true;
          if (afterSeq === undefined) break;
          chat.shift();
        }
        chat.push(row);
      }
      return { chat: afterSeq === undefined ? chat : chat.reverse(), hasMore };
    }) ?? { chat: [], hasMore: false };
  }

  async readPage(pageSize: number, before: number) {
    const [page, approvals] = await Promise.all([this.readChatPage(pageSize, before), this.readApprovals()]);
    return {
      ...page,
      approvals: approvals.filter(row => row.status === 'pending'),
      recentApprovals: approvals.filter(row => row.status !== 'pending').reverse().sort(compareDecidedApprovals)
        .slice(0, 20).map(compactDecidedApproval),
    };
  }
}
