import { CHANNEL_ATTACHMENT_KINDS, CHANNEL_BRIDGE_CAPABILITY, EXECUTION_PERMISSION_MODES, invalidArgument, isValidHikooId, MARKET_RESOURCE_KINDS,
  MAX_WORKSPACE_CLONED_PATHS, OFFICIAL_MARKET_CATEGORIES, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type MarketProvenance, type PluginManifest, type RowQuotaConsumptionSummary, type RuntimeUsageTotals,
  type UnifiedQuotaConsumptionSummary, type UnifiedUsageRow, type UnifiedUsageRowSource } from '@hikoo-core/ai-law-contracts';
import { nonEmptyStringSchema, parseWithSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { optionalSingleLine, progressPatchSchema, progressToolSchema, singleLine } from './progress.js';
import { hasQuoteNotes, messageQuotesSchema } from './quotes.js';
import { chatImagesSchema } from './attachments.js';
import { askUserToolSchema } from './ask-user.js';
import { relayExternalClientName } from './relay-types.js';
import { parseFallbackIdentityHints } from './market-identity-match.js';
import { SECRETARY_MENTION_PREFIX } from './rules.js';
import { SECRETARY_PERMISSION_DOMAINS } from './secretary-permissions.js';
import { scheduleTaskInputSchema } from './scheduled-tasks.js';
export type { CliGroup, CliGroupInput, CliGroupLayoutNode, CliGroupPane, CliGroupPaneKind } from './cli-groups.js';
export type { SecretaryMediaAttachment } from './secretary-store.js';
export type { AskUserAnswerEntry, AskUserPendingItem, AskUserQuestion, AskUserScope } from './ask-user.js';
export type { WorkspaceCleanupSummary, WorkspaceInspectTargetsResult, WorkspaceOwnership, WorkspaceTargetMode } from '@hikoo-core/ai-law-contracts';

export const PLUGIN_ID = 'hikoo.as-ai-has-written';
export const LIST_PREFS_SECTION_IDS = ['secretary', 'group', 'relay', 'cli', 'external'] as const;
export type SidebarSortableSectionId = (typeof LIST_PREFS_SECTION_IDS)[number];
export type ListPrefs = { pinned: string[]; archived: string[]; sectionOrder: SidebarSortableSectionId[] };
export type GroupActiveMemberState = 'running' | 'starting' | 'error' | 'exited' | 'unknown';
export interface GroupActiveMemberSummary {
  memberId: string;
  name: string;
  role?: string;
  state: GroupActiveMemberState;
  identity?: string;
  harness?: string;
}

export const ECHOES_PLUGIN_ID = 'hikoo.echoes-of-ai';
export const PLUGIN_NAME = '如AI所书 · As AI Has Written';
export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID, name: PLUGIN_NAME, version: '0.1.9', kind: 'composite', activation: 'eager',
  description: 'Workspace groups, durable chat delivery and authenticated member MCP.',
  platforms: ['any'],
  privileges: ['groups', 'avatar'],
  capabilities: [
    { name: 'groups', version: 1 },
    { name: CHANNEL_BRIDGE_CAPABILITY, version: 1 },
  ],
  entry: { module: './dist/index.js' }, ui: { entry: 'ui/index.html', title: PLUGIN_NAME, modes: ['embedded'] },
};

export const marketProvenanceSchema: z.ZodType<MarketProvenance> = z.object({
  marketId: nonEmptyStringSchema, resourceKind: z.enum(MARKET_RESOURCE_KINDS), upstreamId: hikooIdSchema,
  upstreamPath: nonEmptyStringSchema, baseVersion: nonEmptyStringSchema, baseFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  marketCategories: z.array(z.enum(OFFICIAL_MARKET_CATEGORIES)).optional(),
  forkedAt: nonEmptyStringSchema, lastMergedAt: nonEmptyStringSchema.optional(),
});

export const memberIdsSchema = z.array(hikooIdSchema);
const groupMentionSchema = z.string().refine(token => isValidHikooId(
  token.startsWith(SECRETARY_MENTION_PREFIX) ? token.slice(SECRETARY_MENTION_PREFIX.length) : token,
), 'Expected a Hikoo ID or secretary:<id>.');
const idleWatchMode = z.enum(['team', 'lanes']).optional();
const idleWatchLanes = z.array(z.strictObject({
  id: hikooIdSchema,
  name: singleLine('lane.name', 60),
  memberIds: memberIdsSchema.transform(ids => [...new Set(ids)]).refine(ids => ids.length <= 64, 'A lane can contain at most 64 members.'),
})).max(32).refine(lanes => new Set(lanes.map(lane => lane.id)).size === lanes.length, 'Lane IDs must be unique.');

export const idleWatchConfigSchema = z.object({
  enabled: z.boolean().optional(),
  leadMinutes: z.number().int().min(1).max(1440).optional(),
  escalateMinutes: z.number().int().min(1).max(1440).optional(),
  laneRepeatMinutes: z.number().int().min(0).max(1440).optional(),
  mode: idleWatchMode,
  lanes: idleWatchLanes.optional(),
});
export type GroupIdleWatchConfig = z.output<typeof idleWatchConfigSchema>;
export const groupUsageRangeSchema = z.enum(['today', '7d', '30d', 'all']);
export type GroupUsageRange = z.output<typeof groupUsageRangeSchema>;
export type GroupUsageCoverageNote = 'window_90d' | 'gateway_offline_degraded' | 'history_boundary' | 'subscription_or_unpriced' | 'quota_apportioned';
export type GroupUsageMetrics = RuntimeUsageTotals & { cacheSavedUsd?: number | null };

export interface GroupMemberIdentityUsage extends GroupUsageMetrics {
  identityId?: string;
  identityName: string;
  role: 'primary' | 'fallback' | 'historical' | 'unattributed';
  source: UnifiedUsageRowSource;
  priceSource?: string;
  billing?: UnifiedUsageRow['billing'];
  quotaConsumption?: RowQuotaConsumptionSummary;
}

export interface GroupMemberUsage {
  memberId: string;
  memberName: string;
  memberRole?: string;
  removed?: boolean;
  disabled?: boolean;
  activeIdentityId?: string;
  primaryIdentityId?: string;
  totals: GroupUsageMetrics;
  shareRatio: number | null;
  identities: GroupMemberIdentityUsage[];
  quotaConsumption?: RowQuotaConsumptionSummary;
}

export interface GroupUsageResponse {
  workspaceId: string;
  range: GroupUsageRange;
  fromDate: string;
  toDate: string;
  dataMode: 'full' | 'local-only';
  gatewayAvailable: boolean;
  totals: GroupUsageMetrics;
  members: GroupMemberUsage[];
  coverageNotes: GroupUsageCoverageNote[];
  updatedAt?: string;
  quotaConsumption?: UnifiedQuotaConsumptionSummary;
}

export type SecretaryUsageRange = GroupUsageRange;
export type SecretaryUsageIdentityRow = GroupMemberIdentityUsage;
export interface SecretaryUsageSection {
  totals: GroupUsageMetrics;
  quotaConsumption?: UnifiedQuotaConsumptionSummary;
  identities: SecretaryUsageIdentityRow[];
}
export interface SecretaryUsageResponse {
  secretaryId: string;
  secretaryName: string;
  range: SecretaryUsageRange;
  fromDate: string;
  toDate: string;
  currentSessionRecordId?: string;
  dataMode: 'full' | 'local-only';
  gatewayAvailable: boolean;
  currentSession: SecretaryUsageSection;
  cumulative: SecretaryUsageSection;
  coverageNotes: GroupUsageCoverageNote[];
  updatedAt?: string;
}

export type IdleWatchMode = NonNullable<GroupIdleWatchConfig['mode']>;
export type IdleWatchLane = z.output<typeof idleWatchLanes>[number];

export const sessionRotationConfigSchema = z.object({ maxFileSizeMb: z.number().int().min(0).max(1024).optional() });
export type GroupSessionRotationConfig = z.output<typeof sessionRotationConfigSchema>;

const maxFallbackWaitHours = 720;
const defaultFallbackWaitHours = 10;
const fallbackWaitHours = z.number().nonnegative();
const fallbackConfigFields = { maxWaitHours: fallbackWaitHours.max(maxFallbackWaitHours), mode: z.enum(['prompt', 'auto']) };
export const fallbackConfigSchema = z.strictObject({
  maxWaitHours: fallbackConfigFields.maxWaitHours.default(defaultFallbackWaitHours), mode: fallbackConfigFields.mode.default('prompt'),
});
export const storedFallbackConfigSchema = fallbackConfigSchema.extend({
  maxWaitHours: fallbackWaitHours.transform(value => Math.min(value, maxFallbackWaitHours)).default(defaultFallbackWaitHours),
});
export type GroupFallbackConfig = z.output<typeof fallbackConfigSchema>;
export const fallbackIdentitiesSchema = z.array(hikooIdSchema)
  .transform(ids => [...new Set(ids)]).refine(ids => ids.length <= 8, '最多配置 8 个备选身份。');

const selectionSchema = z.strictObject({
  kind: z.enum(['skill', 'mcp', 'combination']),
  id: hikooIdSchema,
  version: nonEmptyStringSchema.optional(),
});
export const executionPermissionModeSchema = z.enum(EXECUTION_PERMISSION_MODES);
export const memberMemoryModeSchema = z.enum(['continuous', 'stateless']);
export const busySendModeSchema = z.enum(['queue', 'steer', 'interrupt']);
export type BusySendMode = z.output<typeof busySendModeSchema>;
export const isElevatedExecutionPermission = (mode: unknown) => mode === 'edits' || mode === 'full-access';
const memberFields = {
  id: hikooIdSchema, name: nonEmptyStringSchema, role: z.string(),
  instructions: z.string().optional(), tools: z.array(selectionSchema).optional(), cwd: nonEmptyStringSchema.optional(),
  permissionMode: executionPermissionModeSchema.optional(),
  memoryMode: memberMemoryModeSchema.optional(),
};
export const teamPlanMemberSchema = z.strictObject({
  ...memberFields, identity: hikooIdSchema.optional(), harness: hikooIdSchema.optional(), start: z.boolean().optional(),
  fallbackIdentities: fallbackIdentitiesSchema.optional(),
  worktrees: z.array(z.strictObject({
    repoId: hikooIdSchema, branch: nonEmptyStringSchema, from: nonEmptyStringSchema.optional(),
  })).optional(),
}).refine(({ identity, harness }) => (identity !== undefined) !== (harness !== undefined), 'Choose one identity or harness.');
export type TeamPlanMemberSpec = z.output<typeof teamPlanMemberSchema>;
const workspaceTargetModeSchema = z.enum(['isolated-copy', 'in-place']);
export const workspaceInspectTargetsSchema = z.strictObject({
  paths: z.array(z.string()).max(MAX_WORKSPACE_CLONED_PATHS),
  mode: workspaceTargetModeSchema.optional(),
  storageParentDir: z.string().optional(),
});
export const workspaceTargetFields = z.object({
  targets: z.array(z.strictObject({ sourcePath: nonEmptyStringSchema, targetName: hikooIdSchema.optional() })).max(MAX_WORKSPACE_CLONED_PATHS).optional(),
  targetMode: workspaceTargetModeSchema.optional(),
  storageParentDir: nonEmptyStringSchema.optional(),
});
export const setupWorkspaceSchema = z.strictObject({
  id: hikooIdSchema.optional(), name: nonEmptyStringSchema, rootPath: nonEmptyStringSchema.optional(),
  repos: z.array(z.strictObject({ id: hikooIdSchema, path: nonEmptyStringSchema, defaultBranch: nonEmptyStringSchema.optional() })).optional(),
  tags: z.array(z.string()).max(32).optional(), ...workspaceTargetFields.shape,
});
export const setupGroupSchema = z.strictObject({
  name: nonEmptyStringSchema, rules: z.string(), leadMemberId: hikooIdSchema, sharedTools: z.array(selectionSchema).optional(),
  avatar: z.string().nullable().optional(),
  allowNonLeadSecretaryContact: z.boolean().optional(),
  leadDispatchOnly: z.boolean().optional(),
  patrol: z.strictObject({
    enabled: z.boolean().optional(), memberId: hikooIdSchema.optional(), intervalMinutes: z.number().int().min(1).max(60).optional(),
  }).nullable().optional(),
  idleWatch: idleWatchConfigSchema.nullable().optional(),
  orgChart: z.unknown().optional(),
  fallback: fallbackConfigSchema.optional(),
  members: z.array(z.strictObject({
    ...memberFields, identity: hikooIdSchema.optional(), harness: hikooIdSchema.optional(), disabled: z.boolean().optional(),
    overrideName: z.string().optional(), overrideAvatar: z.string().optional(),
    fallbackIdentities: fallbackIdentitiesSchema.optional(),
    fallbackIdentityHints: z.unknown().optional(),
  }).transform(({ fallbackIdentityHints: hints, ...member }) => {
    const fallbackIdentityHints = parseFallbackIdentityHints(hints, member.fallbackIdentities);
    return { ...member, ...(fallbackIdentityHints && { fallbackIdentityHints }) };
  })),
});
export const initialTaskSchema = z.strictObject({
  title: singleLine('initialTask.title', 160), owner: hikooIdSchema.optional(), note: optionalSingleLine('initialTask.note', 240),
});
export const startModeSchema = z.enum(['none', 'lead', 'all']);
const messageFields = {
  text: z.string().optional(),
  parts: z.array(z.strictObject({
    to: memberIdsSchema.min(1),
    text: nonEmptyStringSchema,
  })).min(1).optional(),
  mentions: memberIdsSchema.optional(),
  replyTo: nonEmptyStringSchema.optional(),
};
export const chatSendSchema = z.object({
  workspaceId: hikooIdSchema, ...messageFields, quotes: messageQuotesSchema.optional(), attachments: chatImagesSchema,
  busyMode: busySendModeSchema.optional(), interruptMemberId: hikooIdSchema.optional(),
}).refine(({ text, parts, quotes, attachments }) => Boolean(text?.trim() || parts?.length || hasQuoteNotes(quotes) || attachments?.length),
  'text, parts, a quote note or an image is required.');

function mcpTool<T extends z.ZodType>(
  schema: T, description: string,
  { readOnlyHint = false, idempotentHint = readOnlyHint }: { readOnlyHint?: boolean; idempotentHint?: boolean } = {},
) {
  return { schema, description, annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false, idempotentHint } };
}

const noArgs = z.strictObject({});
const memberTarget = z.strictObject({ memberId: hikooIdSchema });
export const memberRestartSchema = memberTarget.extend({
  newSession: z.boolean().optional(), handoffNote: z.string().optional(),
});
export type MemberRestartInput = z.input<typeof memberRestartSchema> & { workspaceId: string };
const workspaceTarget = z.strictObject({ workspaceId: hikooIdSchema });
const reason = nonEmptyStringSchema.optional();
const readContextSchema = z.strictObject({
  memberId: hikooIdSchema.optional(), recordId: nonEmptyStringSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(), beforeId: nonEmptyStringSchema.optional(),
});
const searchContextSchema = z.strictObject({
  query: nonEmptyStringSchema.max(200), memberId: hikooIdSchema.optional(), limit: z.number().int().min(1).max(50).optional(),
});
export const secretaryMemorySchema = z.string().refine(value => Buffer.byteLength(value) <= 64 * 1024, 'MEMORY.md must be at most 64 KiB.');
const askUserTool = mcpTool(askUserToolSchema,
  'Ask the user one or more questions with selectable options in Hikoo. Waits for the user to answer or cancel. If unavailable, ask in plain text.');
const scheduleDescription = 'Schedule a one-time or recurring Hikoo prompt. Provide exactly one of delayMinutes, runAt, or intervalMinutes. Returns immediately after saving.';
const scheduleActions = {
  list_scheduled_tasks: mcpTool(z.strictObject({ includeInactive: z.boolean().optional() }),
    'List scheduled prompts for this conversation.', { readOnlyHint: true }),
  cancel_scheduled_task: mcpTool(z.strictObject({ taskId: hikooIdSchema }), 'Cancel a scheduled prompt.'),
};
const secretaryTools = {
  schedule_task: mcpTool(scheduleTaskInputSchema.omit({ targetMemberId: true }), scheduleDescription),
  ...scheduleActions,
  ask_user: askUserTool,
  send_attachment: mcpTool(z.strictObject({
    path: z.string().min(1).max(4096), kind: z.enum(CHANNEL_ATTACHMENT_KINDS).optional(),
    filename: z.string().max(1024).optional(), caption: z.string().max(16_000).optional(),
  }), 'Send a local image, audio recording or file from an approved workspace to the user in Hikoo and linked private channels. ' +
    'Use an absolute path. Save screenshots and temporary files you plan to send in your own workspace/ or a project workspace you manage or co-manage. ' +
    'Keep outbound files out of /tmp and $TMPDIR.'),
  read_memory: mcpTool(noArgs, 'Read this secretary’s personal long-term memory.', { readOnlyHint: true }),
  read_previous_context: mcpTool(z.strictObject({
    recordId: nonEmptyStringSchema.optional(), limit: z.number().int().min(1).max(100).default(20),
    beforeId: nonEmptyStringSchema.optional(),
  }), 'Read original messages from a previous session of this secretary. Omit recordId for the immediate predecessor. Pass oldestId as beforeId for the next page.', { readOnlyHint: true }),
  search_previous_context: mcpTool(z.strictObject({
    query: nonEmptyStringSchema.max(200), recordId: nonEmptyStringSchema.optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }), 'Search this secretary’s previous sessions for a keyword, optionally within one record.', { readOnlyHint: true }),
  update_memory: mcpTool(z.strictObject({ content: secretaryMemorySchema, mode: z.enum(['replace', 'append']).default('replace') }),
    'Replace this secretary’s personal long-term memory, or append a Markdown paragraph. Limit: 64 KiB in UTF-8.'),
  list_hikoo_actions: mcpTool(z.strictObject({ domain: z.enum(SECRETARY_PERMISSION_DOMAINS).optional(), query: z.string().optional() }),
    'Find available Hikoo actions and see which permission domains the user has enabled.', { readOnlyHint: true }),
  invoke_hikoo_action: mcpTool(z.strictObject({ action: nonEmptyStringSchema, params: z.record(z.string(), z.unknown()).optional(), reason }),
    'Invoke a registered Hikoo action with its RPC parameters. Some actions require the user’s approval.'),
  list_groups: mcpTool(noArgs, 'List your assigned project groups and their progress and idle alerts.', { readOnlyHint: true }),
  list_setup_resources: mcpTool(noArgs, 'List ungrouped workspaces, the effective default workspace directory, saved group templates and available identities.', { readOnlyHint: true }),
  propose_create_group: mcpTool(z.strictObject({
    workspaceId: hikooIdSchema.optional(), workspace: setupWorkspaceSchema.optional(), templateId: hikooIdSchema.optional(),
    group: setupGroupSchema.partial().extend({
      fallback: z.strictObject(fallbackConfigFields).partial().optional(),
    }).optional(), initialTask: initialTaskSchema.optional(), startMode: startModeSchema.default('lead'), reason,
  }), 'Propose a project group in an existing or new workspace. Omit workspace.rootPath to use the default workspace directory. Provide members or a template. Creates directly only under autonomous control.'),
  decide_team_proposal: mcpTool(workspaceTarget.extend({ proposalId: nonEmptyStringSchema, approve: z.boolean(), note: reason }),
    'Decide a pending team proposal in your assigned group. Approval requires autonomous group control.'),
  read_group_context: mcpTool(workspaceTarget.extend({ messageLimit: z.number().int().min(1).max(50).default(20) }),
    'Read one group’s members, progress, recent messages and available documents. Unread copies addressed to you are included and marked as read.', { readOnlyHint: true }),
  read_group_doc: mcpTool(workspaceTarget.extend({ name: nonEmptyStringSchema }),
    'Read a Markdown document in the specified group’s docs directory.', { readOnlyHint: true }),
  read_member_context: mcpTool(readContextSchema.extend(workspaceTarget.shape),
    'Read session history by member or record in an assigned group.', { readOnlyHint: true }),
  search_member_context: mcpTool(searchContextSchema.extend(workspaceTarget.shape),
    'Search member session history in an assigned group.', { readOnlyHint: true }),
  propose_group_message: mcpTool(workspaceTarget.extend({ text: nonEmptyStringSchema, mentions: memberIdsSchema.optional(), reason }),
    'Send a group message under autonomous control or ask the user to approve it. Omit mentions to address the current group lead.'),
  propose_progress_update: mcpTool(workspaceTarget.extend({
    progress: progressPatchSchema.optional(), clear: z.boolean().optional(), reason,
  }).refine(({ progress, clear }) => clear === true ? progress === undefined : progress !== undefined,
    'Provide either progress or clear: true.'),
    'Update live group progress under autonomous control or ask the user to approve it. Provide progress fields or clear: true.'),
  escalate_to_user: mcpTool(workspaceTarget.extend({ escalatedId: nonEmptyStringSchema.optional(), summary: nonEmptyStringSchema }),
    'Report a group issue to the user in private. Attach escalatedId to hand an active idle alert to the user.'),
  prepare_restart: mcpTool(z.strictObject({
    handoffNote: nonEmptyStringSchema, resumeWorkspaces: z.array(hikooIdSchema).optional(), restartNow: z.boolean().optional(),
  }), 'Save recovery context for the next app launch. Request a restart when needed. Immediate restart requires autonomous control.'),
  manage_group_member: mcpTool(memberRestartSchema.extend({ ...workspaceTarget.shape, action: z.enum(['start', 'stop', 'restart']) }),
    'Start, stop or restart a member session in your assigned group under autonomous control. For restart, pass newSession: true or a handoffNote of up to 4000 characters to start a new session.'),
};

function exportTools(tools: Record<string, ReturnType<typeof mcpTool>>) {
  return Object.entries(tools).map(([name, { schema, ...tool }]) => ({
    name, ...tool, inputSchema: z.toJSONSchema(schema, { io: 'input', target: 'draft-7' }),
  }));
}

export const RELAY_TOOLS = exportTools({ ask_user: askUserTool });
export function parseRelayTool(tool: unknown, input: unknown) {
  if (tool !== 'ask_user') throw invalidArgument('Unknown relay tool.');
  return parseWithSchema(askUserToolSchema, input, tool);
}

const externalThread = z.strictObject({ workspaceId: hikooIdSchema, threadId: hikooIdSchema });
const externalTimeout = z.number().int().min(1).max(300).optional();
const externalTools = {
  list_identities: mcpTool(noArgs, 'List identities and standalone harnesses available to external clients.', { readOnlyHint: true }),
  list_workspaces: mcpTool(z.strictObject({ includeArchived: z.boolean().optional() }),
    'List workspaces and indicate which independent workspaces accept dispatch.', { readOnlyHint: true }),
  dispatch_task: mcpTool(z.strictObject({
    workspaceId: hikooIdSchema, prompt: z.string().max(32_000).refine(prompt => Boolean(prompt.trim()), 'prompt is required.'),
    identityId: hikooIdSchema.optional(), harnessId: hikooIdSchema.optional(), threadId: hikooIdSchema.optional(),
    title: z.string().trim().max(120).optional(), clientName: relayExternalClientName,
    permissionMode: z.enum(EXECUTION_PERMISSION_MODES).optional(), workspaceIsolation: z.boolean().optional(),
    wait: z.boolean().optional(), timeoutSeconds: externalTimeout,
  }).superRefine(({ identityId, harnessId, threadId }, ctx) => {
    if (identityId && harnessId) ctx.addIssue({ code: 'custom', path: ['harnessId'], message: 'Choose either identityId or harnessId.' });
    if (!threadId && !identityId && !harnessId)
      ctx.addIssue({ code: 'custom', path: ['identityId'], message: 'A new task requires identityId or harnessId.' });
  }), 'Dispatch to an independent workspace or continue a relay thread. Set wait to wait for the thread to become idle or ask a question. The snapshot shows the latest thread reply, including while the submitted turn is queued. Compare userSeq with latestReplyAnchorSeq to identify its reply.'),
  get_task: mcpTool(externalThread, 'Read the current task status, reply, and pending question.', { readOnlyHint: true }),
  wait_task: mcpTool(externalThread.extend({ timeoutSeconds: externalTimeout }),
    'Wait for the relay thread to become idle or ask a question, up to timeoutSeconds. Returns the latest thread snapshot, including while turns are queued. Compare latestReplyAnchorSeq with the userSeq from dispatch_task to identify which turn replied.', { readOnlyHint: true }),
  list_tasks: mcpTool(z.strictObject({
    workspaceId: hikooIdSchema.optional(), externalOnly: z.boolean().optional(), includeArchived: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }), 'List relay tasks ordered by most recent update.', { readOnlyHint: true }),
  stop_task: mcpTool(externalThread, 'Stop the active turn and clear queued turns for the task.', { idempotentHint: true }),
};

export const EXTERNAL_MCP_TOOLS = exportTools(externalTools);
type ExternalToolName = keyof typeof externalTools;
export type ExternalToolInput<Name extends ExternalToolName> = z.output<(typeof externalTools)[Name]['schema']>;
type ExternalToolCall = { [Name in ExternalToolName]: { name: Name; input: ExternalToolInput<Name> } }[ExternalToolName];

export function parseExternalMcpTool(tool: string, input: unknown): ExternalToolCall {
  if (!Object.hasOwn(externalTools, tool)) throw invalidArgument('Unknown external MCP tool.');
  const name = tool as ExternalToolName;
  return { name, input: parseWithSchema<unknown>(externalTools[name].schema, input, name) } as ExternalToolCall;
}

const externalRequestId = nonEmptyStringSchema.max(120);
export const externalMcpInputs = {
  tools: noArgs,
  call: z.strictObject({ tool: nonEmptyStringSchema, arguments: z.unknown().optional(), requestId: externalRequestId }),
  cancel: z.strictObject({ requestId: externalRequestId }),
};

export const SECRETARY_TOOLS = exportTools(secretaryTools);
type SecretaryToolName = keyof typeof secretaryTools;
export type SecretaryToolInput<Name extends SecretaryToolName> = z.output<(typeof secretaryTools)[Name]['schema']>;
export type SecretaryToolCall = { [Name in SecretaryToolName]: { name: Name; input: SecretaryToolInput<Name> } }[SecretaryToolName];

export function parseSecretaryTool(tool: unknown, input: unknown): SecretaryToolCall {
  if (typeof tool !== 'string' || !Object.hasOwn(secretaryTools, tool)) throw invalidArgument('Unknown secretary tool.');
  const name = tool as SecretaryToolName;
  return { name, input: parseWithSchema<unknown>(secretaryTools[name].schema, input, name) } as SecretaryToolCall;
}

const boundaryRequestSchema = z.strictObject({
  reason: nonEmptyStringSchema.max(2000),
  fileScope: z.enum(['workspace-plus', 'full-machine']).optional(),
  extraWritePaths: z.array(nonEmptyStringSchema).min(1).max(32).optional(),
  localPortMode: z.literal('all-local').optional(),
  allowedLocalPorts: z.array(z.number().int().min(1).max(65535)).min(1).max(64).optional(),
  seatPermission: z.strictObject({ memberId: hikooIdSchema.optional(), permissionMode: z.enum(['edits', 'full-access']) }).optional(),
}).refine(({ reason: _reason, ...grants }) => Object.values(grants).some(value => value !== undefined), 'Request at least one boundary change.');

type ManageWorktreeInput =
  | { action: 'list'; repoId?: string; memberId?: string }
  | { action: 'create'; repoId: string; memberId?: string; branch: string; from?: string }
  | { action: 'remove'; repoId: string; memberId?: string };

const manageWorktreeSchema = z.strictObject({
  action: z.enum(['list', 'create', 'remove']),
  repoId: hikooIdSchema.optional(),
  memberId: hikooIdSchema.optional(),
  branch: nonEmptyStringSchema.optional(),
  from: nonEmptyStringSchema.optional(),
}).superRefine((input, ctx) => {
  if (input.action === 'create') {
    if (input.repoId === undefined) ctx.addIssue({ code: 'custom', path: ['repoId'], message: 'repoId is required when action is "create".' });
    if (input.branch === undefined) ctx.addIssue({ code: 'custom', path: ['branch'], message: 'branch is required when action is "create".' });
    return;
  }
  if (input.action === 'remove' && input.repoId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['repoId'], message: 'repoId is required when action is "remove".' });
  }
  if (input.branch !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['branch'], message: `branch is not allowed when action is "${input.action}".` });
  }
  if (input.from !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['from'], message: `from is not allowed when action is "${input.action}".` });
  }
}).transform((input): ManageWorktreeInput => {
  if (input.action === 'create') {
    return {
      action: 'create',
      repoId: input.repoId!,
      ...(input.memberId !== undefined ? { memberId: input.memberId } : {}),
      branch: input.branch!,
      ...(input.from !== undefined ? { from: input.from } : {}),
    };
  }
  if (input.action === 'remove') {
    return {
      action: 'remove',
      repoId: input.repoId!,
      ...(input.memberId !== undefined ? { memberId: input.memberId } : {}),
    };
  }
  return {
    action: 'list',
    ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
    ...(input.memberId !== undefined ? { memberId: input.memberId } : {}),
  };
});

const groupTools = {
  schedule_task: mcpTool(scheduleTaskInputSchema, scheduleDescription + ' The lead can name another enabled member as the target.'),
  ...scheduleActions,
  send_message: mcpTool(z.strictObject({
    ...messageFields, mentions: z.array(groupMentionSchema).optional(), cc: z.array(groupMentionSchema).optional(), handledMessageId: nonEmptyStringSchema.optional(),
  }), 'Publish a group message. Only text sent with this tool reaches the group; ordinary session output does not. Provide text, parts, or both (when both are given, text is the shared preamble). Optional parts is an array of { to: string[], text: string } segments rendered in one merged bubble while delivering only the shared preamble plus each recipient’s own segments (members in parts[].to are automatically added to mentions; recipients woken only via mentions or replyTo without a matching segment receive the shared preamble, or the full flattened text if no preamble is given). Member IDs in mentions queue delivery to idle members or steer running members. In an active, unarchived group, an explicit mention also starts an enabled standby member with no session error or quota pause. Use cc to copy recipients without waking them or creating deliveries. The lead and members in groups with allowNonLeadSecretaryContact enabled may also use secretary contact tokens from list_members: mentions wake the secretary, and cc silently supplies context when the secretary next handles this group. Other members should report to the lead. Include only recipients who need to act now. Optional replyTo references an existing message ID to quote and notify its author (distinct from handledMessageId). handledMessageId is the ID of the message being handled; it defaults to the latest message delivered to you.'),
  ack_message: mcpTool(z.strictObject({ messageId: nonEmptyStringSchema }),
    'Acknowledge a group message without a reply.', { idempotentHint: true }),
  read_unread: mcpTool(z.strictObject({ ackSeq: z.number().int().nonnegative().optional() }),
    'Acknowledge only the previously read endSeq, then read up to 50 messages. Omit ackSeq to replay unread messages.', { idempotentHint: true }),
  list_members: mcpTool(noArgs,
    'List group members, bound secretaries, live session states, queued deliveries, cwd, repositories, worktrees, and idle-monitoring settings. Secretary contact tokens are returned to the lead and to other members when allowNonLeadSecretaryContact is enabled.', { readOnlyHint: true }),
  list_identities: mcpTool(noArgs,
    'Lead only: list saved identities and default harness bindings with their availability and capabilities.', { readOnlyHint: true }),
  manage_worktree: mcpTool(manageWorktreeSchema,
    'List, create or remove a worktree for your seat. The lead can specify another member. Read-only seats can list worktrees.'),
  request_boundary_access: mcpTool(boundaryRequestSchema,
    'Request a file, local port or seat permission change. An authorized primary secretary or the user reviews it. Continue when the result arrives.'),
  list_services: mcpTool(noArgs,
    'List services, preview URLs and port leases in your current workspace.', { readOnlyHint: true }),
  manage_service: mcpTool(z.strictObject({
    action: z.enum(['start', 'stop', 'restart', 'logs']),
    serviceId: hikooIdSchema,
    tailLines: z.number().int().min(1).max(300).optional(),
  }), 'Start, stop, restart or read logs for a declared service in your current workspace.'),
  manage_port: mcpTool(z.strictObject({
    action: z.enum(['allocate', 'register', 'release']),
    serviceId: hikooIdSchema,
    port: z.number().int().min(1024).max(65535).optional(),
    preferred: z.number().int().min(1024).max(65535).optional(),
    protocol: z.enum(['http', 'https', 'tcp']).optional(),
    url: z.string().min(1).max(512).optional(),
    pid: z.number().int().positive().optional(),
    label: z.string().min(1).max(80).optional(),
  }), 'Allocate, register or release a port lease for an external service in your current workspace. Register requires port.'),
  read_member_context: mcpTool(readContextSchema,
    'Read your own session history, optionally by record. Group leads must specify a member or record in this group.', { readOnlyHint: true }),
  search_member_context: mcpTool(searchContextSchema,
    'Search your own session history. Group leads can search across this group.', { readOnlyHint: true }),
  add_member: mcpTool(teamPlanMemberSchema,
    'Lead only: add a member from a saved or default identity, optionally creating Git branches and worktrees under that member and starting the session. The workspace root is the default cwd, with or without worktrees. Optional fallbackIdentities lists up to 8 distinct saved or default identity IDs in preference order.'),
  propose_team_plan: mcpTool(z.strictObject({ members: z.array(teamPlanMemberSchema).min(1).max(20), reason }),
    'Lead only: ask the assigned secretary to approve a team plan with identities, optional worktrees and startup preferences. Each member may specify up to 8 distinct saved identity IDs in preference order via fallbackIdentities.'),
  configure_group: mcpTool(z.strictObject({
    name: nonEmptyStringSchema.optional(), rules: z.string().optional(), sharedTools: z.array(selectionSchema).optional(),
    lifecycle: z.enum(['active', 'paused', 'completed']).optional(),
    patrol: z.strictObject({
      enabled: z.boolean().optional(), memberId: hikooIdSchema.nullable().optional(),
      intervalMinutes: z.number().int().min(1).max(60).optional(),
    }).optional(),
    idleWatch: z.strictObject(idleWatchConfigSchema.shape).optional(),
    sessionRotation: z.strictObject(sessionRotationConfigSchema.shape).optional(),
  }), 'Lead full control only: update group name, rules, shared tools, lifecycle, patrol, idle watch or session rotation. Omitted fields are preserved.'),
  configure_member: mcpTool(z.strictObject({
    memberId: hikooIdSchema, name: nonEmptyStringSchema.optional(), role: z.string().optional(),
    identity: hikooIdSchema.optional(),
    instructions: z.string().nullable().optional(), tools: z.array(selectionSchema).optional(),
    permissionMode: executionPermissionModeSchema.nullable().optional(),
    memoryMode: memberMemoryModeSchema.optional(),
    fallbackIdentities: fallbackIdentitiesSchema.optional(),
    disabled: z.boolean().optional(), remove: z.boolean().optional(),
  }), 'Lead full control only: update a member in this group. Set identity to an available ID from list_identities to rebind an idle non-lead member. Use null to clear instructions. The Lead cannot disable or remove itself. Set fallbackIdentities to up to 8 distinct saved identity IDs in preference order, or pass [] to clear it.'),
  start_member: mcpTool(memberTarget.extend({ enable: z.boolean().optional() }),
    'Lead only: start or resume an existing group member session. Pass enable: true to re-enable a disabled member before starting.', { idempotentHint: true }),
  stop_member: mcpTool(memberTarget.extend({ disable: z.boolean().optional(), remove: z.boolean().optional() }),
    'Lead only: stop an existing non-lead member session, optionally disabling it (preserving history and worktrees) or removing it from the group (mutually exclusive with disable).', { idempotentHint: true }),
  interrupt_member: mcpTool(memberTarget,
    'Lead only: interrupt a running turn of another member and keep the session and queue.'),
  restart_member: mcpTool(memberRestartSchema,
    'Lead only: restart another member. Pass newSession: true or a handoffNote of up to 4000 characters to start a new session.'),
  fallback_member: mcpTool(memberTarget.extend({
    action: z.enum(['apply', 'restore']), identityId: hikooIdSchema.optional(),
  }), 'Lead full control only: use the recommended backup identity or return to the recovered original identity.'),
  write_doc: mcpTool(z.strictObject({
    title: nonEmptyStringSchema,
    content: nonEmptyStringSchema,
    to: z.union([hikooIdSchema, memberIdsSchema.min(1)]).optional(),
    replyTo: z.union([nonEmptyStringSchema, z.number().int().positive()]).optional(),
  }), 'Publish a numbered Markdown document under workspace docs/, or reply to an existing document. Recipients default to the group lead.'),
  list_docs: mcpTool(noArgs, 'List Markdown documents in workspace docs/, grouped by document number.', { readOnlyHint: true }),
  read_doc: mcpTool(z.strictObject({ name: nonEmptyStringSchema }),
    'Read a Markdown document in workspace docs/ by filename or docs/ path.', { readOnlyHint: true }),
  get_progress: mcpTool(noArgs,
    'Read the workspace live progress bar stored in .hikoo/progress.json (returns null when not configured).', { readOnlyHint: true }),
  update_progress: mcpTool(progressToolSchema,
    'Create, partially update, or clear the workspace live progress bar in .hikoo/progress.json. Supply title and status when creating; omit unchanged fields when updating. Pass { clear: true } alone to clear.', { idempotentHint: true }),
  set_idle_watch_lanes: mcpTool(z.strictObject({ mode: idleWatchMode, lanes: idleWatchLanes }),
    'Lead only: replace the idle-watch lanes using existing member IDs. Set mode to "lanes" for independent monitoring or "team" for whole-team monitoring. Pass an empty array to clear the lanes. Omitted mode and existing thresholds stay as configured.', { idempotentHint: true }),
};

export const GROUP_TOOLS = exportTools(groupTools);

type GroupToolName = keyof typeof groupTools;
export type GroupToolInput<Name extends GroupToolName> = z.output<(typeof groupTools)[Name]['schema']>;
type GroupToolCall = { [Name in GroupToolName]: { name: Name; input: GroupToolInput<Name> } }[GroupToolName];

export function parseGroupTool(tool: unknown, input: unknown): GroupToolCall {
  if (typeof tool !== 'string' || !Object.hasOwn(groupTools, tool)) throw invalidArgument('Unknown group tool.');
  const name = tool as GroupToolName;
  return { name, input: parseWithSchema<unknown>(groupTools[name].schema, input, name) } as GroupToolCall;
}

export type { ProjectGroup, ProjectGroupMember, GroupPatrolConfig } from './store.js';
export type { BoundaryApprovalAssignee, BoundaryApprovalDecider, BoundaryApprovalGrants, BoundaryApprovalRecord } from './boundary-approvals.js';
export { DEFAULT_SECRETARY_PERMISSIONS, SECRETARY_PERMISSION_DOMAINS, resolveSecretaryPermissions, secretaryPermissionsPatchSchema } from './secretary-permissions.js';
export type { SecretaryPermissionDomain, SecretaryPermissions } from './secretary-permissions.js';
export type {
  AuthorSnapshot, SecretaryApprovalMode, SecretaryConfig, SecretarySessionInfo, SecretarySummary, SecretaryMessage, SecretaryChannelSource, SecretaryDispatchSource,
  CreateGroupDraft, SecretaryApproval, GovernedActionDraft,
} from './secretary-store.js';
export type {
  RelayCheckpoint, RelayCheckpointSource, RelayExternalSource, RelayIdentityOverride, RelayParticipantSession, RelayThreadMeta, RelayThreadSummary, RelaySyncMode, RelaySubagentStatus,
  RelayEventTool, RelayEvent, RelaySubagentRun, RelayThreadDetailResponse, RelayCommandReceipt,
} from './relay-types.js';
export type { MessageQuote } from './quotes.js';
export type { MessagePart, Message, Delivery, SecretaryAuthor } from './rules.js';
export type { ProgressStatus, ProgressStepStatus, ProgressStep, ProgressDocument, ProgressReadResult } from './progress.js';
export type { DocSummary, DocThreadGroup } from './docs.js';
export type { LocalFileReadInput, LocalFileReadResult } from './local-file.js';
export type { TuiHistorySupplement, TuiTakeoverInfo, TuiTakeoverState, TuiTakeoverStatus } from './tui-takeover.js';
export type { LiveTurnSnapshot, ContextNotice } from './live-turns.js';
export type { DirectFailure } from './members.js';
export type { IdleAlert } from './idle-watch.js';
export type { ListedTemplate, TemplateIssue } from './templates.js';
export type { ChannelAccountItem, ChannelListing } from './channel-bridge.js';
export type { GroupHistorianGetResponse, HistorianConfigStateResponse, HistorianIdentityChoice, HistorianWorkspaceConfigItem } from './historian.js';
