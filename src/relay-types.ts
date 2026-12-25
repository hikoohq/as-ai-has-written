import { EXECUTION_PERMISSION_MODES, type ChatImageAttachment, type CoreIdentityRef, type ExecutionPermissionMode, type HarnessSessionMetrics, type HarnessSessionStatus, type QuotaScopeRef } from '@hikoo-core/ai-law-contracts';
import { nonEmptyStringSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { chatImagesSchema } from './attachments.js';
import type { LiveTurnSnapshot } from './live-turns.js';
import type { PrivateNativeCommandsSnapshot } from './native-command-policy.js';
import { optionalSingleLine } from './progress.js';
import type { TuiHistorySupplement, TuiTakeoverStatus } from './tui-takeover.js';
import { hasQuoteNotes, messageQuotesSchema, type MessageQuote } from './quotes.js';

export type RelayCheckpointSource = 'auto-switch' | 'handoff';
export interface RelayCheckpoint {
  throughSeq: number;
  summary: string;
  source: RelayCheckpointSource;
  createdAt: string;
}
export interface RelayIdentityOverride {
  model?: string;
  reasoningEffort?: string;
  contextWindowTokens?: number;
}
export interface RelayParticipantSession {
  identityRef: CoreIdentityRef;
  recordId: string;
  nativeSessionId: string | null;
  targetId: string;
  sessionId?: string;
  lastSyncedSeq: number;
  lastSyncedUserSeq?: number;
  unsyncedUserSeqs?: number[];
  lastContextPercent?: number;
  appliedOverride?: RelayIdentityOverride;
  resumeBlocked?: true;
  updatedAt: string;
}
export interface RelayCommandReceipt {
  id: string;
  ts: string;
  kind: 'native' | 'handoff';
  command: string;
  identityRef: CoreIdentityRef;
  targetId?: string;
  status: 'ok' | 'error';
  text?: string;
  notice?: string;
  recordId?: string;
  previousRecordId?: string;
}
export interface RelayExternalSource {
  kind: 'external-mcp';
  clientName?: string;
}

export const relayExternalClientName = optionalSingleLine('clientName', 80)
  .refine(value => value === undefined || !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value), 'clientName must be a single line.');

export interface RelayThreadMeta {
  specVersion: '1';
  id: string;
  workspaceId: string;
  title: string;
  status: 'idle' | 'active' | 'archived';
  permissionMode?: ExecutionPermissionMode;
  workspaceIsolation?: boolean;
  activeTurnId?: string;
  queuedUserSeqs?: number[];
  lastSeq: number;
  lastCompletedSeq?: number;
  lastCompletedAt?: string;
  currentIdentityRef?: CoreIdentityRef;
  checkpoint?: RelayCheckpoint;
  participantSessions: Record<string, RelayParticipantSession>;
  identityOverrides?: Record<string, RelayIdentityOverride>;
  lastCommandReceipt?: RelayCommandReceipt;
  sourceEchoKey?: string;
  externalSource?: RelayExternalSource;
  createdAt: string;
  updatedAt: string;
}
export interface RelayThreadSummary extends Pick<RelayThreadMeta,
  'id' | 'workspaceId' | 'title' | 'status' | 'permissionMode' | 'workspaceIsolation' | 'activeTurnId' | 'lastSeq' | 'lastCompletedSeq' | 'lastCompletedAt' |
  'currentIdentityRef' | 'externalSource' | 'createdAt' | 'updatedAt'> {
  workspaceName?: string;
  workspaceArchived?: true;
  activeSince?: string;
  waitingApproval?: boolean;
  pendingQuestions?: number;
  stoppable?: boolean;
  participantKeys: string[];
}
export type RelaySyncMode = 'reuse' | 'delta' | 'full' | 'rebuild' | 'fallback-full';
export type RelaySubagentStatus = 'queued' | 'running' | 'completed' | 'stopped' | 'failed';
type RelaySubagentMode = 'readonly' | 'worktree';
export interface RelayEventTool { callId?: string; name: string; title?: string; status?: string; input?: string; output?: string }
type RelayEventData =
  | { type: 'user'; text: string; messageId?: string; targetIdentityRef?: CoreIdentityRef; quotes?: MessageQuote[]; xQuoteOnly?: true;
      attachments?: ChatImageAttachment[]; xAttachmentOnly?: true;
      externalSource?: RelayExternalSource;
      queued?: { override?: RelayIdentityOverride; literalText?: true } }
  | { type: 'assistant'; identityRef: CoreIdentityRef; displayName: string; targetId?: string; model?: string; text: string;
      thinking?: string; tools?: RelayEventTool[]; changedFiles?: string[]; syncMode: RelaySyncMode; syncedDeltaCount?: number;
      asyncReplyId?: string; anchorSeq?: number }
  | { type: 'handoff'; source?: RelayCheckpointSource; throughSeq?: number; summary?: string; focus?: string;
      fromIdentityRef?: CoreIdentityRef; fromDisplayName?: string; toIdentityRef?: CoreIdentityRef; toDisplayName?: string;
      syncMode?: RelaySyncMode; syncedDeltaCount?: number; note?: string; anchorSeq?: number }
  | { type: 'subagent-start' | 'subagent-done'; subagentId: string; role: string; identityRef: CoreIdentityRef; displayName: string;
      mode: RelaySubagentMode; repoId?: string; branch?: string; status: RelaySubagentStatus; summary?: string; changedFiles?: string[]; error?: string }
  | { type: 'error'; message: string; code?: string; identityRef?: CoreIdentityRef; anchorSeq?: number; cancelledUserSeq?: number };
export type RelayEvent = RelayEventData & { seq: number; ts: string };
export interface RelaySubagentRun {
  id: string;
  threadId: string;
  workspaceId: string;
  role: string;
  task: string;
  identityRef: CoreIdentityRef;
  displayName: string;
  targetId?: string;
  model?: string;
  mode: RelaySubagentMode;
  status: RelaySubagentStatus;
  sessionId?: string;
  recordId?: string;
  worktreeMemberId?: string;
  repoId?: string;
  branch?: string;
  worktreePath?: string;
  cleanupStatus?: 'pending' | 'cleaned';
  summary?: string;
  changedFiles?: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}
export interface RelayThreadDetailResponse {
  meta: RelayThreadMeta;
  workspaceName?: string;
  workspaceArchived?: true;
  workspaceRootPath: string;
  events: RelayEvent[];
  queuedTurns?: { messageId: string; seq: number; position: number; text: string; canInterrupt: boolean }[];
  subagents: RelaySubagentRun[];
  activeSessionId?: string;
  tui?: TuiTakeoverStatus;
  tuiHistory?: TuiHistorySupplement;
  activeMetrics?: HarnessSessionMetrics;
  nativeCommands?: PrivateNativeCommandsSnapshot;
  liveTurn?: LiveTurnSnapshot;
  summarizingFrom?: string;
}

export type RelaySession = { id: string; recordId: string; targetId: string; nativeSessionId?: string | null;
  status?: HarnessSessionStatus; quotaScope?: QuotaScopeRef; warnings?: Array<{ code: string }> };
export type RelayThreadRef = { workspaceId: string; threadId: string };
export type RelayScope = RelayThreadRef & { root: string };
export const identityKey = (ref: CoreIdentityRef) => ref.identity ? 'identity:' + ref.identity : 'harness:' + ref.harness;
export const threadKey = ({ workspaceId, threadId }: RelayThreadRef) => workspaceId + '/' + threadId;
export const relayHasActiveWork = (meta: Pick<RelayThreadMeta, 'status' | 'activeTurnId' | 'queuedUserSeqs'>) =>
  meta.status === 'active' || Boolean(meta.activeTurnId) || Boolean(meta.queuedUserSeqs?.length);

const coreIdentityRefSchema = z.union([z.strictObject({ identity: hikooIdSchema }), z.strictObject({ harness: hikooIdSchema })]);
const title = z.string().trim().max(120).optional();
const workspaceId = hikooIdSchema;
const threadInput = z.strictObject({ workspaceId, threadId: hikooIdSchema });
const relayOverrideText = (maxLength: number) => z.string()
  .refine(value => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value), 'Expected a single line without control characters.')
  .trim().min(1).max(maxLength);
const relayModelSchema = relayOverrideText(200);
const relayEffortSchema = relayOverrideText(64);
const relayContextWindowSchema = z.number().int().positive().safe();
const relayOverrideFields = {
  model: relayModelSchema.nullable().optional(),
  reasoningEffort: relayEffortSchema.nullable().optional(),
  contextWindowTokens: relayContextWindowSchema.nullable().optional(),
};
const permissionModeSchema = z.enum(EXECUTION_PERMISSION_MODES);
export const relayInputs = {
  list: z.strictObject({ workspaceId: workspaceId.optional() }),
  create: z.strictObject({ workspaceId, title, identityRef: coreIdentityRefSchema.optional(), permissionMode: permissionModeSchema.optional(),
    workspaceIsolation: z.boolean().optional() }),
  get: threadInput.extend({ limit: z.number().int().min(1).max(500).optional() }),
  nativeCommands: threadInput.extend({ identityRef: coreIdentityRefSchema.optional() }),
  updatePolicy: threadInput.extend({
    title, currentIdentityRef: coreIdentityRefSchema.optional(),
    permissionMode: permissionModeSchema.optional(),
    workspaceIsolation: z.boolean().optional(),
    identityOverride: z.strictObject({ identityRef: coreIdentityRefSchema.optional(), ...relayOverrideFields }).optional(),
  }),
  delete: threadInput,
  send: threadInput.extend({
    text: z.string().max(32_000).optional(), quotes: messageQuotesSchema.optional(), identityRef: coreIdentityRefSchema.optional(),
    attachments: chatImagesSchema,
    commandMode: z.enum(['confirm', 'text']).optional(),
    ...relayOverrideFields,
  }).refine(({ text, quotes, attachments }) => Boolean(text?.trim() || hasQuoteNotes(quotes) || attachments?.length), 'text, a quote note or an image is required.'),
  stop: threadInput,
  promoteQueued: threadInput.extend({ seq: z.number().int().positive() }),
  cancelQueued: threadInput.extend({ seq: z.number().int().positive() }),
  enterTui: threadInput.extend({ identityRef: coreIdentityRefSchema.optional(), interruptIfRunning: z.boolean().optional() }),
  exitTui: threadInput,
  openDesktop: threadInput.extend({ identityRef: coreIdentityRefSchema.optional() }),
  importHandoff: z.strictObject({ workspaceId, title, identityRef: coreIdentityRefSchema.optional(),
    seedText: nonEmptyStringSchema.max(48_000), sourceEchoKey: z.string().max(320).optional(), sourceSummary: z.string().optional() }),
};
export type RelayInput<K extends keyof typeof relayInputs> = z.infer<(typeof relayInputs)[K]>;
export type RelayEventInput = RelayEventData;
