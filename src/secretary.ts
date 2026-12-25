import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveMediaAttachmentPath } from './attachments.js';
import {
  alreadyExists, conflict, failedPrecondition, forbidden, invalidArgument, isQuotaWindowShortLabel, isVortexError, MARKET_MARKER, notFound, summarizeSecretarySoul,
  type ChannelAttachment, type ChatImageAttachment, type HarnessAccountsListResult, type NativeSessionCandidates, type HarnessTurnEvent,
  type HistorianFeatureMode, type PluginLogger,
  type QuotaScopeRef, type TerminalMode, type TerminalTuiExitedEvent, type UnifiedQuotaSnapshot, type UserTagsStoreFile,
} from '@hikoo-core/ai-law-contracts';
import { configDigest, issueCodes, legacyPermissionIdentity, normalizeUserTags, readCatalog, readGroup, readMarketAdoptedIds, readUserTagsFile,
  resolveEffectivePermissionMode, resolveIdentity, resolveResourceUserTags, resolveSessionRoute, resolveWorkspaceExtraWritePaths,
  validateWorkspaceSandboxPolicy, writeGroup, type Catalog, type Document } from '@hikoo-core/ai-scroll-spec';
import { parseWithSchema, SerialQueue, type KeyedSerialQueue, type z } from '@hikoo-core/ai-tide-core';
import type { Chat } from './chat.js';
import { askUserUnavailable, type AskUserCoordinator } from './ask-user.js';
import { boundaryGrantsTouchSandbox, type BoundaryApprovalGrants } from './boundary-approvals.js';
import type { UnboundChannelAccount } from './channel-bridge.js';
import { SECRETARY_TOOLS, type GroupToolInput } from './contract.js';
import type { DeliveryOutcome } from './delivery-errors.js';
import type { Escalation, EscalationDecision, IdleWatcher } from './idle-watch.js';
import { legacyBindingPermissionMode, resolveChainUsability, resolveFallbackRef, type FallbackIdentity } from './fallback.js';
import { stripSessionSpeed, type SessionSummary } from './members.js';
import { parseFallbackIdentityHints } from './market-identity-match.js';
import { deliveries, displayLine, idleWatchNotice, memberDisplayName, memberRef, pendingBatch, resolveMemberIdentityName, SECRETARY_MENTION_PREFIX, type GroupReplyVia, type Message } from './rules.js';
import { patrolDeliveryIssueLine, patrolDeliveryIssues } from './patrol.js';
import { readProgress } from './progress.js';
import { bucketedTargetsFromAdapters, isSameQuotaAlertCycle, quotaAlertCooldownMs, quotaBucketLabel, quotaScopeOf, quotaWarning, scopedQuota,
  type GatewayQuota, type QuotaAlertMeta } from './quota.js';
import type { MessageQuote } from './quotes.js';
import { hasSecretaryFallback, SecretaryFallback } from './secretary-fallback.js';
import type { ScheduledTaskRecord } from './scheduled-tasks.js';
import { SecretarySlot, type ChannelSecretarySend } from './secretary-session.js';
import type { PrivateCommandMode, PrivateCommandResult } from './native-command-policy.js';
import type { BusySendMode } from './contract.js';
import { assertSecretaryBindingScope, isSecretaryApprovalVisible, type AfterSecretaryReceipt, type LocalSecretaryActionCaller } from './secretary-actions.js';
import { dispatchSpeaker } from './secretary-context.js';
import { prepareTeamPlan } from './secretary-h5.js';
import { resolveSecretaryPermissions, secretaryMetaLocked } from './secretary-permissions.js';
import {
  archiveSessionRecord, clearActiveSession, pendingApprovalCount, readSecretaryIdentity, resolveApprovalMode, resolveSecretaryDispatchOnly, resolveSecretaryDisplayName,
  secretaryDisplayName, secretaryMarketGovernanceSchema, secretaryNameOf, secretaryPrimaryIdentity,
  type secretaryChatListInputSchema, type secretaryDispatchInputSchema,
  secretarySelfSettingsSchema, secretarySettingsSchema, SecretaryStore,
  type PersistedTurn, type RegisterDeleteRollback, type SecretaryApproval, type SecretaryConfig, type SecretaryGroupBindings,
  type SecretaryDeliveryMode, type SecretaryDispatchSource, type SecretaryMessage, type SecretaryQuotaAlert, type SecretarySessionInfo, type SecretarySettings, type SecretarySummary,
} from './secretary-store.js';
import { decideSecretaryApproval, notifyPendingApproval, runSecretaryTool, savePendingApproval, type SecretaryToolsDeps } from './secretary-tools.js';
import { enabledMembers, hasGroupSecretary, type Project } from './store.js';
import type { LiveTurnTracker } from './live-turns.js';
import type { Tasks } from './tasks.js';
import type { GroupTemplates } from './templates.js';

export type {
  SecretaryApproval, SecretaryConfig, SecretaryMessage, SecretarySessionInfo, SecretarySummary,
} from './secretary-store.js';

type GroupBinding = Pick<Project['group'], 'secretaryId' | 'coSecretaryIds'> & { workspaceId: string };
const MAX_DISPATCH_READ_MESSAGE_CHARS = 2_000;
const MAX_DISPATCH_READ_TOTAL_CHARS = 16_000;
type AdapterList = Awaited<ReturnType<Chat['delivery']['members']['adapters']>>;
type StopOptions = { deferStop?: AfterSecretaryReceipt };
type SecretarySessionView = ReturnType<SecretarySlot['sessionInfoSnapshot']>;
type RuntimeProbeMeta = {
  nativeCommands: Awaited<ReturnType<SecretarySlot['nativeCommands']>> | undefined;
  pendingSetup: boolean;
  quotaScope: QuotaScopeRef | undefined;
  quota: UnifiedQuotaSnapshot | undefined;
  quotaBuckets: readonly string[] | undefined;
  fallbackStatus: Awaited<ReturnType<SecretaryFallback['status']>>;
};
type RuntimeProbe = {
  result: Promise<RuntimeProbeMeta | undefined>;
  rawStatus: SecretarySessionView['rawStatus'];
  timedOut?: Promise<RuntimeProbeMeta>;
};
type RuntimeBinding = {
  fingerprint: string;
  cached?: { meta: RuntimeProbeMeta; settledAt: number };
  probeInFlight?: RuntimeProbe;
};
const RUNTIME_PROBE_BUDGET_MS = 60;
const RUNTIME_PROBE_TIMEOUT_MS = 15_000;
const RUNTIME_META_TTL_MS = 1_500;
const runtimeTimedOut = Symbol('runtime probe timed out');
const patrolCooldownMs = 60 * 60_000;

function bindingFingerprint(config: SecretaryConfig, session: SecretarySessionInfo) {
  return configDigest([config.enabled, config.identity, config.harness, config.cwd, config.permissionMode,
    config.fallback, config.fallbackOrigin, config.fallbackIdentities, config.fallbackRun, session.sessionId, session.targetId]);
}

function runtimeDeadline<T>(work: Promise<T>, delay: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof runtimeTimedOut>(resolve => {
    timer = setTimeout(() => resolve(runtimeTimedOut), delay);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

class RuntimeProbeRegistry extends SecretaryStore {
  constructor(home: string, private readonly invalidate: () => void) { super(home); }

  override async saveConfigs(items: SecretaryConfig[], chiefSecretaryId?: string) {
    await super.saveConfigs(items, chiefSecretaryId);
    this.invalidate();
  }
}

const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; };
const secretaryMarketExclusions = ['memory', 'harness', 'approvalMode', 'permissions', 'permissionMode'] as const;
export const secretaryMarketLocalOptions = secretaryMarketGovernanceSchema.omit({ permissionMode: true }).extend({
  memory: secretarySettingsSchema.shape.memory,
});
const marketSecretarySettings = secretarySettingsSchema.omit({
  memory: true, harness: true, approvalMode: true, permissions: true, permissionMode: true,
  enabled: true, autonomousGroupControl: true, userTags: true, groupBindings: true,
});

function marketSecretaryFields(config: SecretaryConfig) {
  const {
    id: _id, enabled: _enabled, harness: _harness, approvalMode: _approval, permissions: _permissions, permissionMode: _permissionMode,
    autonomousGroupControl: _autonomy, tags: _tags, [MARKET_MARKER]: _market, marketTemplateTags: tags,
    fallbackOrigin: _origin, fallbackRun: _run, sessionId: _session, sessionRecordId: _record,
    previousRecordId: _previous, previousSessions: _history, chatAfterSeq: _chatAfterSeq, sessionQuotaScope: _quota,
    identityFingerprint: _fingerprint, nativeSessionId: _native, cwd: _cwd, updatedAt: _updated,
    ...document
  } = config;
  return { ...document, identity: secretaryPrimaryIdentity(config), tags };
}

function marketSecretaryRevision(config: SecretaryConfig, soul: string, memory: string) {
  return configDigest({
    document: marketSecretaryFields(config), soul, memory, enabled: config.enabled, harness: config.fallbackOrigin?.harness ?? config.harness,
    approvalMode: resolveApprovalMode(config), permissions: resolveSecretaryPermissions(config), permissionMode: config.permissionMode,
  });
}

function profileLabels(config: SecretaryConfig, tags: UserTagsStoreFile) {
  const market = config[MARKET_MARKER];
  return {
    userTags: resolveResourceUserTags(tags, 'secretary', config.id),
    ...(market && { market, marketCategories: market.marketCategories }),
  };
}

function secretaryPendingSetup(config: SecretaryConfig, catalog: Catalog, context?: Awaited<ReturnType<SecretaryFallback['context']>>) {
  const targets = context?.targets ?? new Set(catalog.resources.flatMap(row => row.kind === 'harness' ? [row.targetId] : []));
  return !resolveChainUsability(config, catalog, targets, context?.unavailable ?? new Set()).anyAvailable;
}

export class Secretary {
  private readonly registry: SecretaryStore;
  private readonly slots = new Map<string, SecretarySlot>();
  private readonly runtimeMetaCache = new Map<string, RuntimeBinding>();
  private readonly stopRuntimeInvalidation: () => void;
  private readonly attachQueue = new SerialQueue();
  private readonly patrolTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastPatrol = new Map<string, { digest: string; sentAt: number }>();
  private readonly patrolling = new Set<string>();
  private readonly pendingCleanups = new Set<() => Promise<void>>();
  private adoption?: Promise<SessionSummary[]>;
  private callLocalAction?: LocalSecretaryActionCaller;
  private onGroupCreated?: SecretaryToolsDeps['onGroupCreated'];
  private fallback?: SecretaryFallback;
  private disposed = false;

  constructor(private readonly chat: Chat, private readonly idleWatch: IdleWatcher, private readonly logger: PluginLogger,
    private readonly liveTurns: LiveTurnTracker, private readonly tasks: Tasks, private readonly templates: GroupTemplates,
    private readonly askUser: AskUserCoordinator,
    private readonly onChannelMessage?: (secretaryId: string, text: string, replyTo?: string, attachments?: ChannelAttachment[]) =>
      void | Promise<{ deliveredChannels: string[]; warnings: string[] }>,
    private readonly onChannelFailure?: (secretaryId: string, messageId: string, outcome: DeliveryOutcome) => void,
    private readonly countChannelBindings?: (configs: SecretaryConfig[]) => Promise<Map<string, number>>,
    private readonly hasExplicitChannelBindings?: (id: string) => Promise<boolean>,
    private readonly unbindChannelBindings?: (id: string, configs: readonly SecretaryConfig[], nextChiefId: string | undefined,
      registerRollback: RegisterDeleteRollback) => Promise<UnboundChannelAccount[]>,
    private readonly quota?: GatewayQuota, private readonly historianMode?: HistorianFeatureMode, private readonly now = () => Date.now(),
    private readonly onSessionProblem?: (secretaryId: string, active: boolean) => void) {
    this.registry = new RuntimeProbeRegistry(chat.store.home, () => this.runtimeMetaCache.clear());
    chat.boundaryApprovals.attachSecretaryRelay({
      assignee: (id, grants) => this.boundaryApprovalAssignee(id, grants),
      enqueue: async (project, record, id) => {
        if (this.disposed) return false;
        await this.slot(id).enqueueBoundaryApproval(project, record);
        return true;
      },
      notify: async (id, text, requireEnabled) => {
        if ((await this.configs()).some(config => config.id === id && (!requireEnabled || config.enabled))) await this.onChannelMessage?.(id, text);
      },
    });
    this.stopRuntimeInvalidation = this.store.host.onEvent('opendata.changed', payload => {
      const kind = (payload as { kind?: string } | undefined)?.kind;
      if (!kind || kind === 'identity' || kind === 'harness' || kind === 'gateway') this.runtimeMetaCache.clear();
    });
  }

  private get store() { return this.chat.store; }

  attachFallback(quota: GatewayQuota, queue: KeyedSerialQueue) {
    const fallback = this.fallback = new SecretaryFallback(this.registry, id => this.slot(id), this.chat.delivery, quota, queue);
    return {
      act: fallback.act.bind(fallback),
      close: () => fallback.close(),
      quotaChanged: () => { this.runtimeMetaCache.clear(); fallback.quotaChanged(); },
    };
  }

  private slot(id: string) {
    const existing = this.slots.get(id);
    if (existing) return existing;
    const slot = new SecretarySlot(id, this.registry, this.chat, this.idleWatch, this.logger, this.liveTurns, this.askUser,
      (text, replyTo, attachments) => this.onChannelMessage?.(id, text, replyTo, attachments), (messageId, outcome) => {
        this.onChannelFailure?.(id, messageId, outcome);
        void slot.item.findChatMessage(messageId).then(row => {
          const proposalId = row?.kind === 'team-plan' ? row.teamProposal?.proposalId : undefined;
          if (proposalId) return this.handoffTeamProposalToUser(slot, proposalId);
        }).catch(error => this.logger.error('Could not hand off an approval to the user.', { secretaryId: id, message: String(error) }));
      }, trigger => this.fallback?.reconcile(id, trigger) ?? Promise.resolve(), this.historianMode,
      (turn, requeue) => this.fallback?.runtimeTurn(id, turn, requeue) ?? Promise.resolve(undefined),
      active => this.onSessionProblem?.(id, active));
    this.slots.set(id, slot);
    return slot;
  }

  private async requireSlot(id: string) {
    await this.registry.requireConfig(id);
    return this.slot(id);
  }

  configs() { return this.registry.readConfigs(); }

  async marketExists(ids: readonly string[]) {
    const { items } = await this.registry.readRegistry();
    const registered = new Set(items.map(({ id }) => id));
    return { exists: Object.fromEntries(ids.map(id => [id, registered.has(id)])) };
  }

  async deliverScheduledTask(id: string, task: ScheduledTaskRecord, isFlightActive: () => boolean) {
    if (this.disposed || !(await this.configs()).some(config => config.id === id && config.enabled)) return 'inactive';
    return this.slot(id).enqueueScheduledTask(task, isFlightActive);
  }

  async activeGroupActor(id: string) {
    const { items, chiefSecretaryId } = await this.registry.readRegistry();
    const config = items.find(item => item.id === id && item.enabled);
    if (!config) throw forbidden('Active secretary required.');
    return { config, isChief: chiefSecretaryId === id };
  }

  attachLocalActionCaller(call: LocalSecretaryActionCaller) { this.callLocalAction = call; }

  attachGroupCreated(handler: SecretaryToolsDeps['onGroupCreated']) { this.onGroupCreated = handler; }

  async has(id: string) {
    return (await this.configs()).some(item => item.id === id);
  }

  async listGroupSecretaries({ secretaryId, coSecretaryIds = [] }: Project['group']) {
    const boundIds = secretaryId ? [secretaryId, ...coSecretaryIds] : coSecretaryIds;
    if (!boundIds.length) return [];
    const configs = await this.configs();
    const matched = boundIds.flatMap(id => {
      const config = configs.find(item => item.id === id);
      return config ? [config] : [];
    });
    const identityCatalog = matched.some(config => secretaryNameOf(config).includes('{identity}'))
      ? await readCatalog(this.store.home, ['identity', 'harness']).catch(() => undefined)
      : undefined;
    return matched.map(config => ({
      id: config.id,
      name: secretaryDisplayName(config, identityCatalog ? resolveMemberIdentityName(config, identityCatalog.resources) : undefined),
      mention: SECRETARY_MENTION_PREFIX + config.id,
      primary: config.id === secretaryId,
      enabled: config.enabled,
    }));
  }

  private async managedGroups(id: string, includeCo = false) {
    return (await this.store.list()).groups
      .filter(group => includeCo ? hasGroupSecretary(group, id) : group.secretaryId === id)
      .map(group => group.workspaceId);
  }

  private bindingCatalog() {
    return readCatalog(this.store.home, this.quota ? ['identity', 'harness', 'gateway'] : ['identity', 'harness']);
  }

  private fallbackContext(configs: SecretaryConfig[], catalog?: Catalog, adapters?: AdapterList, identities?: readonly FallbackIdentity[]) {
    return configs.some(config => config.identity || config.harness || config.fallbackIdentities?.length)
      ? this.fallback?.context(catalog, adapters, identities).catch(() => undefined) : undefined;
  }

  async list(groups?: GroupBinding[], identities?: readonly FallbackIdentity[], tagStore?: UserTagsStoreFile) {
    const [{ items: configs, chiefSecretaryId }, bindings, tags, catalog, adopted] = await Promise.all([
      this.registry.readRegistry(), groups ?? this.store.list().then(result => result.groups),
      tagStore ?? readUserTagsFile(this.store.home), this.bindingCatalog(), readMarketAdoptedIds(this.store.home),
    ]);
    const counts = new Map<string, number>();
    for (const { secretaryId, coSecretaryIds } of bindings) {
      for (const id of new Set([...(coSecretaryIds ?? []), ...(secretaryId ? [secretaryId] : [])]))
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const [channelCounts, fallback] = await Promise.all([this.countChannelBindings?.(configs), this.fallbackContext(configs, catalog, undefined, identities)]);
    return { chiefSecretaryId, secretaries: await Promise.all(configs.map(config =>
      this.summary(config, config.id === chiefSecretaryId, counts.get(config.id) ?? 0, channelCounts?.get(config.id) ?? 0, tags, catalog, fallback, adopted.secretary))) };
  }

  async directory(target?: string) {
    const [{ items, chiefSecretaryId }, { groups }, { resources }] = await Promise.all([
      this.registry.readRegistry(), this.store.listGroupRows(), readCatalog(this.store.home, ['identity', 'harness']),
    ]);
    if (target && !items.some(config => config.id === target))
      throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
    return items.filter(config => !target || config.id === target).map(config => ({
      id: config.id, name: secretaryDisplayName(config, resolveMemberIdentityName(config, resources)),
      bio: config.bio ?? '', isChief: config.id === chiefSecretaryId,
      managedProjects: groups.filter(group => hasGroupSecretary(group, config.id)).map(group => ({
        workspaceId: group.workspaceId, name: group.name, lifecycle: group.lifecycle ?? 'active',
        role: group.secretaryId === config.id ? 'primary' as const : 'co' as const,
      })),
    }));
  }

  private async summary(config: SecretaryConfig, isChief: boolean, groupCount: number, channelCount: number, tags: UserTagsStoreFile,
    catalog: Catalog, fallback: Awaited<ReturnType<Secretary['fallbackContext']>>, adoptedSecretaries: ReadonlySet<string>,
  ): Promise<SecretarySummary & { fallbackIdentities?: string[] }> {
    const slot = this.slot(config.id);
    const { info: session } = slot.sessionInfoSnapshot();
    slot.scheduleStatusRefresh();
    const [approvals, soul, memory, activity] = await Promise.all([
      slot.item.readApprovals(), slot.item.readMarkdown('SOUL.md'), slot.item.readMarkdown('MEMORY.md'),
      slot.item.chatActivity(),
    ]);
    const soulSummary = summarizeSecretarySoul(soul, memory);
    const approvalMode = resolveApprovalMode(config);
    const busy = config.enabled && session.busy;
    const metrics = config.enabled ? session.metrics : stripSessionSpeed(session.metrics);
    const activeSince = busy ? slot.activeSince : undefined, lastActivityAt = activity?.lastActivityAt ?? config.updatedAt;
    const projection = this.quota && await scopedQuota(this.quota, config, catalog, slot.quotaSession(config));
    const { snapshot: quota, buckets: quotaBuckets } = projection ?? {};
    const fallbackStatus = fallback && await this.fallback?.status(config, slot, fallback);
    const legacyPermissionMode = config.permissionMode === undefined ? legacyBindingPermissionMode(config, catalog.resources) : undefined;
    const pendingQuestions = this.askUser.list({ scope: `secretary:${config.id}` }).items.length;
    return {
      id: config.id, isChief, enabled: config.enabled, configured: Boolean(config.identity || config.harness),
      pendingSetup: secretaryPendingSetup(config, catalog, fallback),
      identity: config.identity, harness: config.harness,
      identityHint: config.identityHint, recommendedGovernance: config.recommendedGovernance,
      name: secretaryDisplayName(config, resolveMemberIdentityName(config, catalog.resources)),
      ...(config.avatar ? { avatar: config.avatar } : {}),
      bio: config.bio, tags: config.tags, hasSoul: Boolean(soul), hasMemory: Boolean(memory), channelCount,
      ...(soulSummary && { soulSummary }),
      fromMarket: Boolean(config[MARKET_MARKER] || adoptedSecretaries.has(config.id)),
      ...profileLabels(config, tags),
      pendingApprovals: pendingApprovalCount(approvals.filter(row => isSecretaryApprovalVisible(row, this.historianMode))),
      ...(pendingQuestions > 0 && { pendingQuestions }),
      groupCount, state: config.enabled ? session.state : 'disabled',
      ...(config.enabled && session.sessionId && { sessionId: session.sessionId }), ...(metrics && { metrics }),
      busy, autoStart: config.autoStart === true,
      ...(activeSince && { activeSince }), ...(lastActivityAt && { lastActivityAt }),
      ...(activity?.lastCompletedSeq !== undefined && { lastCompletedSeq: activity.lastCompletedSeq, lastCompletedAt: activity.lastCompletedAt }),
      patrolIntervalMinutes: config.patrolIntervalMinutes ?? 0,
      permissions: resolveSecretaryPermissions(config),
      ...(config.permissionMode !== undefined && { permissionMode: config.permissionMode }),
      ...(legacyPermissionMode !== undefined && { legacyPermissionMode }),
      approvalMode, autonomousGroupControl: approvalMode === 'auto-all', nativeSessionId: config.nativeSessionId,
      ...(quota && { quota }),
      ...(quotaBuckets && { quotaBuckets }),
      ...(config.fallbackOrigin && { fallbackOrigin: config.fallbackOrigin }),
      ...(config.fallbackIdentities?.length && { fallbackIdentities: config.fallbackIdentities }),
      ...(fallbackStatus && { fallbackStatus }),
    };
  }

  async get(id: string, limit = 80) {
    const { config, isChief } = await this.registry.requireProfile(id), slot = this.slot(id);
    const observation = slot.sessionInfoSnapshot(), { info: session } = observation;
    slot.scheduleStatusRefresh();
    const bindingCatalog = this.bindingCatalog();
    const [{ chat: rows, hasMore, approvals: storedApprovals, recentApprovals }, soul, memory, { managedGroupIds, coManagedGroupIds },
      tags, catalog, adopted, queue, { nativeCommands, pendingSetup, quotaScope, quota, quotaBuckets, fallbackStatus }] = await Promise.all([
      slot.item.readPage(Math.min(limit, 200), Infinity),
      slot.item.readMarkdown('SOUL.md'), slot.item.readMarkdown('MEMORY.md'), this.store.secretaryGroupBindings(id),
      readUserTagsFile(this.store.home), bindingCatalog, readMarketAdoptedIds(this.store.home), slot.queueState(),
      this.runtimeMeta(slot, config, observation, bindingCatalog),
    ]);
    const approvals = storedApprovals.filter(row => isSecretaryApprovalVisible(row, this.historianMode));
    const chat = await this.chatWithMediaPaths(slot, rows);
    const liveTurn = slot.liveTurnSnapshot(session.sessionId, chat);
    const tuiHistory = slot.historySupplement(session.recordId ?? config.sessionRecordId);
    const approvalMode = resolveApprovalMode(config), autonomousGroupControl = approvalMode === 'auto-all';
    const permissions = resolveSecretaryPermissions(config);
    const legacyPermissionMode = config.permissionMode === undefined ? legacyBindingPermissionMode(config, catalog.resources) : undefined;
    return { config: { ...config, dispatchOnly: resolveSecretaryDispatchOnly(config),
      patrolIntervalMinutes: config.patrolIntervalMinutes ?? 0, approvalMode, autonomousGroupControl, permissions },
      isChief, approvalMode, autonomousGroupControl, permissions, pendingSetup,
      ...(legacyPermissionMode !== undefined && { legacyPermissionMode }),
      session, soul, memory, chat, hasMore, oldestSeq: chat[0]?.seq ?? null, approvals, recentApprovals, pendingApprovals: pendingApprovalCount(approvals), ...queue,
      ...(nativeCommands && { nativeCommands }), ...(tuiHistory && { tuiHistory }),
      managedGroupIds, coManagedGroupIds, fromMarket: Boolean(config[MARKET_MARKER] || adopted.secretary.has(id)), ...profileLabels(config, tags), nodeId: 'local' as const,
      ...(liveTurn ? { liveTurn } : {}), ...(quotaScope && { quotaScope }), ...(quota && { quota }),
      ...(quotaBuckets && { quotaBuckets }), ...(fallbackStatus && { fallbackStatus }) };
  }

  private localRuntimeMeta(slot: SecretarySlot, config: SecretaryConfig, catalog: Catalog): RuntimeProbeMeta {
    const quotaScope = quotaScopeOf(config, catalog, slot.quotaSession(config));
    return { nativeCommands: undefined, pendingSetup: secretaryPendingSetup(config, catalog), quotaScope,
      quota: quotaScope ? this.quota?.getScopeForBuckets(quotaScope, undefined) : undefined,
      quotaBuckets: undefined, fallbackStatus: undefined };
  }

  private async withRuntimeCommands(meta: RuntimeProbeMeta, slot: SecretarySlot, config: SecretaryConfig,
    status: SecretarySessionView['rawStatus']): Promise<RuntimeProbeMeta> {
    if (!meta.nativeCommands || !status) return meta;
    const cwd = config.cwd || join(slot.item.dir, 'workspace');
    return { ...meta, nativeCommands: await this.chat.delivery.members.privateCommands.withStatus(meta.nativeCommands, cwd, status, 'read-only') };
  }

  private async probeRuntimeMeta(slot: SecretarySlot, config: SecretaryConfig, catalog: Catalog, { info, rawStatus }: SecretarySessionView): Promise<RuntimeProbeMeta> {
    const adapters = this.chat.delivery.members.adapters().catch(() => undefined);
    const context = adapters.then(list => list && this.fallbackContext([config], catalog, list));
    const [nativeCommands, fallback, projection, fallbackStatus] = await Promise.all([
      adapters.then(list => slot.nativeCommands(config, { catalog, status: rawStatus, targetId: info.targetId, adapters: list ?? [] }).catch(() => undefined)),
      context, this.quota && scopedQuota(this.quota, config, catalog, slot.quotaSession(config)),
      context.then(value => value && this.fallback?.status(config, slot, value)),
    ]);
    return { nativeCommands, pendingSetup: secretaryPendingSetup(config, catalog, fallback),
      quotaScope: projection?.scope, quota: projection?.snapshot, quotaBuckets: projection?.buckets, fallbackStatus };
  }

  private startRuntimeProbe(slot: SecretarySlot, config: SecretaryConfig, catalog: Catalog,
    observation: SecretarySessionView, binding: RuntimeBinding): RuntimeProbe {
    const isCurrent = () => !this.disposed && !slot.isDisposed && this.runtimeMetaCache.get(slot.id) === binding;
    const read = this.probeRuntimeMeta(slot, config, catalog, observation).then(async meta => ({
      meta, current: flight.timedOut && isCurrent() ? (await this.registry.readConfigs()).find(item => item.id === slot.id) : config,
    }));
    const flight: RuntimeProbe = {
      rawStatus: observation.rawStatus,
      result: runtimeDeadline(read, RUNTIME_PROBE_TIMEOUT_MS).then(async result => {
        if (result === runtimeTimedOut) return;
        const { meta, current } = result;
        if (current && isCurrent()) {
          const shown = flight.timedOut && await flight.timedOut;
          const updated = shown ? await this.withRuntimeCommands(meta, slot, current, slot.sessionInfoSnapshot().rawStatus) : meta;
          if (isCurrent() && bindingFingerprint(current, slot.sessionInfoSnapshot().info) === binding.fingerprint) {
            binding.cached = { meta: updated, settledAt: this.now() };
            if (shown && !isDeepStrictEqual(shown, updated)) slot.changed();
          }
        }
        // The original reader keeps its own observation, even if a newer binding has taken over.
        return meta;
      }).catch(error => {
        if (isCurrent()) this.logger.warn('Could not refresh secretary runtime metadata.', { secretaryId: slot.id, message: String(error) });
        return undefined;
      }).finally(() => { binding.probeInFlight = undefined; }),
    };
    return flight;
  }

  private async runtimeMeta(slot: SecretarySlot, config: SecretaryConfig, observation: SecretarySessionView,
    bindingCatalog: Promise<Catalog>): Promise<RuntimeProbeMeta> {
    const fingerprint = bindingFingerprint(config, observation.info);
    let binding = this.runtimeMetaCache.get(slot.id);
    if (!this.disposed && binding?.fingerprint !== fingerprint) {
      binding = { fingerprint };
      this.runtimeMetaCache.set(slot.id, binding);
    }
    const catalog = await bindingCatalog;
    if (!binding || this.runtimeMetaCache.get(slot.id) !== binding) return this.localRuntimeMeta(slot, config, catalog);
    const { cached } = binding, { rawStatus } = observation;
    if (cached && this.now() - cached.settledAt < RUNTIME_META_TTL_MS)
      return this.withRuntimeCommands(cached.meta, slot, config, rawStatus);

    const flight = binding.probeInFlight ??= this.startRuntimeProbe(slot, config, catalog, observation, binding);
    const meta = await runtimeDeadline(flight.result, RUNTIME_PROBE_BUDGET_MS);
    if (meta && meta !== runtimeTimedOut) {
      if (rawStatus?.state === flight.rawStatus?.state && rawStatus?.availableCommands === flight.rawStatus?.availableCommands) return meta;
      return this.withRuntimeCommands(meta, slot, config, rawStatus);
    }

    const current = this.runtimeMetaCache.get(slot.id) === binding ? binding.cached?.meta : undefined;
    const shown = this.withRuntimeCommands(current ?? this.localRuntimeMeta(slot, config, catalog), slot, config, rawStatus);
    if (meta === runtimeTimedOut) flight.timedOut ??= shown;
    return shown;
  }

  async getPage(id: string, limit = 80, before = Infinity) {
    const slot = await this.requireSlot(id);
    const { chat: rows, hasMore } = await slot.item.readChatPage(Math.min(limit, 200), before);
    const chat = await this.chatWithMediaPaths(slot, rows);
    return { chat, hasMore, oldestSeq: chat[0]?.seq ?? null };
  }

  async readDispatchChat({ secretaryId, limit, afterSeq }: z.output<typeof secretaryChatListInputSchema>) {
    const config = await this.registry.requireConfig(secretaryId), slot = this.slot(secretaryId);
    const [name, { chat, hasMore }, latestSeq, activity, queue] = await Promise.all([
      resolveSecretaryDisplayName(this.store.home, config), slot.item.readDispatchChatRows(limit, afterSeq),
      slot.item.chatSequence(), slot.item.chatActivity(), slot.queueState(),
    ]);
    const { info } = slot.sessionInfoSnapshot();
    const messages = [];
    let remaining = MAX_DISPATCH_READ_TOTAL_CHARS, truncated = false;
    for (const row of chat) {
      const chars = Array.from(row.text), textTruncated = chars.length > MAX_DISPATCH_READ_MESSAGE_CHARS;
      const size = textTruncated ? MAX_DISPATCH_READ_MESSAGE_CHARS + 1 : chars.length;
      if (size > remaining && messages.length) {
        truncated = true;
        break;
      }
      remaining -= size;
      truncated ||= textTruncated;
      const { seq, id, ts, role, kind, dispatchSource, replyToMessageId, anchorSeq } = row;
      const author = dispatchSource ? dispatchSpeaker(dispatchSource)
        : role === 'user' ? '用户' : role === 'secretary' ? row.xAuthorSnapshot?.name ?? name : '系统';
      messages.push({ seq, id, ts, role, kind, author, dispatchSource, replyToMessageId, anchorSeq,
        text: textTruncated ? chars.slice(0, MAX_DISPATCH_READ_MESSAGE_CHARS).join('') + '…' : row.text,
        ...(textTruncated && { textTruncated: true as const }) });
    }
    const activeTurnSeq = queue.activeTurn?.seq;
    return {
      secretary: { id: secretaryId, name, enabled: config.enabled, state: config.enabled ? info.state : 'disabled' as const,
        busy: config.enabled && info.busy, ...(activeTurnSeq !== undefined && { activeTurnSeq }), queuedCount: queue.queuedTurns.length,
        latestSeq, lastCompletedSeq: activity?.lastCompletedSeq, lastCompletedAt: activity?.lastCompletedAt },
      messages: afterSeq === undefined ? messages.reverse() : messages, truncated, hasMore: hasMore || messages.length < chat.length,
    };
  }

  async promoteQueued(id: string, messageId: string) { return (await this.requireSlot(id)).promoteQueued(messageId); }
  async cancelQueued(id: string, messageId: string) { return (await this.requireSlot(id)).cancelQueued(messageId); }

  private chatWithMediaPaths(slot: SecretarySlot, rows: SecretaryMessage[]): Promise<SecretaryMessage[]> {
    const scope = { root: this.store.home, parent: slot.item.dir };
    return Promise.all(rows.map(async row => row.mediaAttachments?.length ? {
      ...row, mediaAttachments: await Promise.all(row.mediaAttachments.map(async ({ path: _path, ...item }) => {
        const path = item.bytes > 0 ? await resolveMediaAttachmentPath(scope, item.id) : undefined;
        return path ? { ...item, path } : item;
      })),
    } : row));
  }

  async notifyQuotaAlert(snapshot: UnifiedQuotaSnapshot, { level, windowKey, resetsAt, clearedAtMs = 0 }: QuotaAlertMeta): Promise<boolean> {
    if (this.disposed) return false;
    this.runtimeMetaCache.clear();
    const sampledSlots = new Map(this.slots);
    const { scope, scopeId, bucket: scopeBucket } = snapshot;
    const primary = snapshot.windows?.find(window => window.key === windowKey);
    const windowBucket = primary?.bucket;
    const bucket = windowBucket || scopeBucket;
    const windowLabel = isQuotaWindowShortLabel(primary?.label) ? primary.label
      : windowKey === '3p-5h' ? '第三方 5h' : windowKey === '3p-weekly' ? '第三方 7d' : undefined;
    const members = this.chat.delivery.members, versions = members.captureVersions();
    const [{ projects }, catalog, { items, chiefSecretaryId }, adapters] = await Promise.all([
      this.store.listGroupRows(), readCatalog(this.store.home, ['identity', 'harness', 'gateway']), this.registry.readRegistry(),
      scope === 'harness' ? members.adapters().catch(() => undefined) : undefined,
    ]);
    if (!chiefSecretaryId || this.disposed) return false;
    const quota = this.quota;
    const bucketedTargets = adapters ? bucketedTargetsFromAdapters(adapters) : quota?.bucketedTargets();
    const liveSessions = await members.listSessions();
    const matchesFor = async (ref: { identity?: string; harness?: string }, session?: Parameters<typeof scopedQuota>[3]) => {
      const projected = quota && await scopedQuota(quota, ref, catalog, session, bucketedTargets);
      const route = projected ? projected.scope : quotaScopeOf(ref, catalog, session, bucketedTargets);
      if (route?.scope !== scope || route.id !== scopeId) return false;
      if (scopeBucket && route.bucket !== scopeBucket) return false;
      if (!windowBucket || scope === 'gateway') return true;
      const buckets = projected?.buckets;
      return !buckets || buckets.includes(windowBucket);
    };
    const affectedNames = new Set<string>(), owners = new Set<string | undefined>();
    let urgent = level === 'exhausted';
    for (const project of projects) {
      const { group } = project;
      if (group.lifecycle === 'completed') continue;
      const activeMembers = enabledMembers(group);
      const states = await members.liveStatuses(project, activeMembers, liveSessions, versions);
      const owner = items.find(item => item.id === group.secretaryId)?.id;
      const matched = await Promise.all(activeMembers.map((member, index) => matchesFor(memberRef(member), states[index].session)));
      const matching = activeMembers.filter((_, index) => matched[index]);
      if (!urgent && matching.length && (group.lifecycle ?? 'active') === 'active') {
        const { events, cursors } = await this.store.snapshot(project.workspaceId);
        urgent = matching.some(member => states.some(row => row.memberId === member.id && row.status.state === 'running') ||
          pendingBatch(events, member.id, cursors[member.id] ?? 0).pending.length > 0);
      }
      for (const member of matching) {
        owners.add(owner);
        affectedNames.add(memberDisplayName(member));
      }
    }
    const secretaryMatches = await Promise.all(items.map(item => {
      const session = this.slots.get(item.id)?.quotaSession(item) ?? { quotaScope: item.sessionQuotaScope };
      return matchesFor(item, session);
    }));
    const affectedSecretaries = items.filter((_, index) => secretaryMatches[index]);
    if (!urgent) {
      const states = await Promise.all(affectedSecretaries.map(item => this.slots.get(item.id)?.sessionInfo()));
      urgent = states.some(state => state?.busy || state?.state === 'running');
    }
    if (!urgent) return false;
    affectedSecretaries.forEach(item => affectedNames.add(secretaryDisplayName(item, resolveMemberIdentityName(item, catalog.resources))));
    const preferred = owners.size === 1 ? [...owners][0] :
      owners.size === 0 && affectedSecretaries.length === 1 ? affectedSecretaries[0].id : undefined;
    const account = scope === 'account' ? (await this.store.host.callCapability<HarnessAccountsListResult>(
      'hikoo.core', 'harnessAccounts.list', {},
    ).catch(() => undefined))?.accounts.find(item => item.id === scopeId) : undefined;
    const scopeName = account?.label?.trim() || account?.accountLabel?.trim()
      || catalog.resources.find(resource => resource.kind === scope && resource.id === scopeId)?.name || scopeId;
    const quotaAlert: SecretaryQuotaAlert = { scope, scopeId, ...(bucket && { bucket }), scopeName, level, windowKey, resetsAt,
      ...(isQuotaWindowShortLabel(windowLabel) && { windowLabel }),
      usedPercent: primary?.usedPercent, remaining: primary?.remaining ?? snapshot.remaining,
      limit: primary?.limit ?? snapshot.limit, unit: primary?.unit ?? snapshot.unit, affectedNames: [...affectedNames] };
    const scopeLabel = { gateway: '网关', account: '托管账号', harness: '本机 Harness' }[scope];
    const family = scope === 'harness' && scopeBucket ? `的 ${quotaBucketLabel(scopeBucket)} 模型额度` : '';
    const paid = level === 'low' && (primary?.usedPercent ?? 0) >= 100
      && (snapshot.paidCreditsFallback === true || snapshot.message === '订阅窗口已满，当前消耗付费积分' || (snapshot.remaining ?? 0) > 0);
    const status = level === 'exhausted' ? '已耗尽' : quotaAlert.usedPercent === undefined ? '余额偏低' : '';
    const usage = quotaAlert.usedPercent !== undefined ? `${windowLabel ?? windowKey} 已用 ${Math.round(quotaAlert.usedPercent)}%${paid ? '（使用付费积分）' : ''}` :
      quotaAlert.remaining !== undefined ? `剩余 ${quotaAlert.remaining}${quotaAlert.unit ? ' ' + quotaAlert.unit : ''}` : undefined;
    const details = [status && usage, resetsAt && `预计于 ${resetsAt} 重置`,
      affectedNames.size > 0 && `受影响成员或身份包括 ${[...affectedNames].join('、')}`,
      snapshot.burnRate?.projectedExhaustedAt && `按近期用量预计于 ${snapshot.burnRate.projectedExhaustedAt} 触顶`,
      family ? '可在身份设置中切换至有额度的模型' : '可在身份设置中改绑有余量的网关'].filter(Boolean);
    const text = [`${scopeLabel}「${scopeName}」${family}${status || ' ' + usage}`, ...details].join('，') + '。';
    const targetId = preferred ?? chiefSecretaryId;
    if (this.disposed || !(await this.has(targetId))) return false;
    return this.store.queue.run(async () => {
      const stillTarget = preferred === undefined
        ? (await this.registry.readRegistry()).chiefSecretaryId === chiefSecretaryId
        : await this.has(targetId);
      if (this.disposed || !stillTarget) return false;
      const slot = sampledSlots.get(targetId) ?? this.slot(targetId);
      if (slot.isDisposed) return false;
      return slot.item.withWriteLock(async () => {
        if (this.disposed || slot.isDisposed) return false;
        const since = resetsAt ? clearedAtMs : Math.max(clearedAtMs, this.now() - quotaAlertCooldownMs);
        if (await slot.item.hasQuotaAlertSince(since, previous => isSameQuotaAlertCycle(previous,
          level === 'low' && previous.level === 'exhausted' ? { ...quotaAlert, level: 'exhausted' } : quotaAlert))) return true;
        await slot.item.appendChat({ role: 'system', kind: 'quota-alert', text, quotaAlert });
        slot.changed();
        return true;
      });
    });
  }

  async setUserTags(id: string, tags: string[]) {
    await this.registry.requireConfig(id);
    return this.writeUserTags(id, tags);
  }

  private writeUserTags(id: string, tags: string[]) {
    return this.store.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'secretary', id, tags });
  }

  private async applySettings(old: SecretaryConfig, settings: SecretarySettings, replaceIdentityHint = false) {
    const approvalMode = settings.approvalMode ?? resolveApprovalMode(settings.autonomousGroupControl === undefined ? old : settings);
    const identityTouched = settings.identity !== undefined || settings.harness !== undefined;
    const config: SecretaryConfig = {
      ...old,
      enabled: settings.enabled ?? old.enabled,
      identity: identityTouched ? settings.identity || undefined : old.identity,
      harness: identityTouched ? settings.harness || undefined : old.harness,
      identityHint: replaceIdentityHint ? settings.identityHint : settings.identityHint ?? old.identityHint,
      recommendedGovernance: settings.recommendedGovernance ?? old.recommendedGovernance,
      name: settings.name === undefined ? old.name : settings.name.trim() || undefined,
      avatar: settings.avatar === undefined ? old.avatar : settings.avatar || undefined,
      bio: settings.bio === undefined ? old.bio : settings.bio || undefined,
      autoEscalateIdle: settings.autoEscalateIdle ?? old.autoEscalateIdle,
      autoStart: settings.autoStart ?? old.autoStart,
      dispatchOnly: settings.dispatchOnly ?? old.dispatchOnly,
      patrolIntervalMinutes: settings.patrolIntervalMinutes ?? old.patrolIntervalMinutes ?? 0,
      sessionRotation: settings.sessionRotation ?? old.sessionRotation,
      fallback: settings.fallback ?? old.fallback,
      fallbackIdentities: settings.fallbackIdentities ?? old.fallbackIdentities,
      fallbackIdentityHints: parseFallbackIdentityHints(
        settings.fallbackIdentityHints ?? old.fallbackIdentityHints,
        settings.fallbackIdentities ?? old.fallbackIdentities ?? [],
      ),
      approvalMode,
      permissionMode: settings.permissionMode === undefined ? old.permissionMode : settings.permissionMode ?? 'inherit',
      autonomousGroupControl: approvalMode === 'auto-all',
      permissions: settings.permissions ? { ...resolveSecretaryPermissions(old), ...settings.permissions } : old.permissions,
      updatedAt: new Date().toISOString(),
    };
    if (settings.sandbox !== undefined) {
      const sandbox = validateWorkspaceSandboxPolicy(settings.sandbox);
      if (sandbox.extraWritePaths !== undefined)
        sandbox.extraWritePaths = await resolveWorkspaceExtraWritePaths(sandbox.extraWritePaths, this.store.home);
      config.sandbox = { ...old.sandbox, ...sandbox };
    }
    const configured = config.identity || config.harness;
    if (config.enabled && !configured) throw invalidArgument('启用秘书前请先选择身份。');
    const enabling = !old.enabled && config.enabled;
    const identityChanged = config.identity !== old.identity || config.harness !== old.harness;
    if (identityChanged) {
      delete config.fallbackOrigin;
      delete config.fallbackRun;
    }
    if (!config.fallbackIdentities?.length) delete config.fallbackIdentities;
    if (identityChanged || enabling || settings.fallbackIdentities !== undefined) await this.validateFallback(config, old.fallbackIdentities);
    const fallbackNotice = configured && (identityTouched || settings.enabled === true) ? await this.validateConfiguredBinding(config) : undefined;
    return { config, fallbackNotice };
  }

  private async validateFallback(config: SecretaryConfig, previous: readonly string[] = []) {
    if (!config.fallbackIdentities?.length) return;
    const primary = secretaryPrimaryIdentity(config);
    if (primary && config.fallbackIdentities.includes(primary)) {
      throw invalidArgument('备选身份不能包含秘书的原身份。', { code: 'FALLBACK_SELF_IDENTITY', secretaryId: config.id, identity: primary });
    }
    const newIdentities = new Set(config.fallbackIdentities.filter(identity => !previous.includes(identity)));
    const primaryHarness = config.fallbackOrigin ? config.fallbackOrigin.harness : config.harness;
    const checkNativeSelf = primaryHarness !== undefined && config.fallbackIdentities.includes(primaryHarness);
    if (!newIdentities.size && !checkNativeSelf) return;
    const catalog = await readCatalog(this.store.home, ['identity', 'harness']);
    const refs = [...newIdentities].map(id => resolveFallbackRef(catalog.resources, id));
    if (checkNativeSelf && resolveFallbackRef(catalog.resources, primaryHarness).harness === primaryHarness) {
      throw invalidArgument('备选身份不能包含秘书的原身份。', { code: 'FALLBACK_SELF_IDENTITY', secretaryId: config.id, identity: primaryHarness });
    }
    const known = refs.flatMap(ref => {
      const { harness } = resolveIdentity(catalog.resources, ref, {}, true);
      return harness ? [harness.targetId] : [];
    });
    if (!known.length) return;
    const members = this.chat.delivery.members, adapters = await members.adapters();
    for (const targetId of known) await members.requireInteractiveHarness(targetId, adapters);
  }

  private async validateConfiguredBinding(config: SecretaryConfig) {
    if (config.enabled && this.fallback) {
      const replacement = await this.fallback.prepareSetupBinding(config);
      if (replacement) {
        Object.assign(config, { identity: replacement.ref.identity, harness: replacement.ref.harness, nativeSessionId: undefined,
          fallbackOrigin: replacement.origin, fallbackRun: { ...replacement.run, switchedAt: new Date().toISOString() } });
        return replacement.notice;
      }
    }
    try { await this.requireInteractiveBinding(config); }
    catch (error) {
      if (config.enabled || !isVortexError(error) ||
        (error.details?.code !== 'IDENTITY_NOT_FOUND' && error.details?.code !== issueCodes.HARNESS_UNCONFIGURED)) throw error;
    }
  }

  async requireInteractiveBinding(config: Pick<SecretaryConfig, 'identity' | 'harness'>) {
    return this.chat.delivery.members.requireInteractiveResource(await readSecretaryIdentity(this.store.home, config));
  }

  private async appendSetupNotice(slot: SecretarySlot, notice?: string) {
    if (notice) await slot.append({ role: 'system', text: notice }).catch(error =>
      this.logger.warn('Could not append secretary fallback notice.', { message: String(error) }));
  }

  private async saveLabels(config: SecretaryConfig, { tags, userTags = tags }: SecretarySettings) {
    if (userTags === undefined) return;
    const saved = await this.writeUserTags(config.id, normalizeUserTags(userTags));
    delete config.tags;
    return saved;
  }

  private createConfig({ id, groupBindings, ...settings }: SecretarySettings & { id?: string }, fromMarket = false, idleScopeWorkspaceId?: string) {
    return this.store.queue.run(async () => {
      const { items, chiefSecretaryId } = await this.registry.readRegistry();
      const secretaryId = id ?? 'secretary-' + randomUUID();
      if (items.some(item => item.id === secretaryId)) throw alreadyExists('秘书 ID 已存在。');
      const { config, fallbackNotice } = await this.applySettings({ id: secretaryId, enabled: false, permissionMode: fromMarket ? 'inherit' : 'edits' }, settings);
      const saveBindings = groupBindings && await this.prepareBindings(secretaryId, groupBindings, idleScopeWorkspaceId);
      const { item } = this.slot(secretaryId);
      if (fromMarket) {
        await mkdir(dirname(item.dir), { recursive: true, mode: 0o700 });
        await mkdir(item.dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST') throw conflict('Existing secretary files require a different ID.');
          throw error;
        });
        config.marketTemplateTags = settings.tags;
      }
      let userTags: string[] | undefined;
      const revision = fromMarket ? marketSecretaryRevision(config, settings.soul ?? '', settings.memory ?? '') : undefined;
      try {
        if (!fromMarket) userTags = await this.saveLabels(config, settings);
        if (settings.memory !== undefined) await item.writeMarkdown('MEMORY.md', settings.memory);
        if (settings.soul !== undefined) await item.writeMarkdown('SOUL.md', settings.soul);
        await this.registry.saveConfigs([...items, config], chiefSecretaryId);
      } catch (error) {
        if (fromMarket) await rm(item.dir, { recursive: true, force: true });
        if (userTags !== undefined) await this.store.host.callCapability('hikoo.core', 'tags.remove', { kind: 'secretary', id: secretaryId })
          .catch(cleanupError => this.logger.warn('Failed to clear private tags after secretary creation.', { secretaryId, error: String(cleanupError) }));
        throw error;
      }
      await this.appendSetupNotice(this.slot(secretaryId), fallbackNotice);
      const bindings = await saveBindings?.();
      this.schedulePatrol(config);
      return { config, revision, ...(userTags !== undefined && { userTags }), ...(bindings && { groupBindings: bindings }) };
    });
  }

  async create(settings: SecretarySettings & { id?: string }, idleScopeWorkspaceId?: string) {
    if (settings.permissionMode === 'inherit' || settings.permissionMode === null)
      throw invalidArgument('请选择秘书的明确执行权限。');
    const { config, revision: _revision, ...saved } = await this.createConfig(settings, false, idleScopeWorkspaceId);
    const slot = this.slot(config.id);
    slot.changed();
    return { config, session: await slot.sessionInfo(), ...saved };
  }

  private async marketProfile(id: string) {
    const config = (await this.registry.readConfigs()).find(item => item.id === id);
    if (config) return config;
    if (await lstat(join(this.registry.dir, 'items', id)).catch(missing))
      throw conflict('Existing secretary files require a different ID.');
  }

  private async marketSnapshot(config: SecretaryConfig) {
    const { item } = this.slot(config.id);
    const [soul, memory] = await Promise.all([item.readMarkdown('SOUL.md'), item.readMarkdown('MEMORY.md')]);
    return { revision: marketSecretaryRevision(config, soul, memory), document: { ...marketSecretaryFields(config), soul }, memory };
  }

  marketInspect(id: string) {
    return this.store.queue.run(async () => {
      const config = await this.marketProfile(id);
      if (!config) return null;
      const { revision, document, memory } = await this.marketSnapshot(config);
      return { revision, document: { ...document, memory, harness: config.fallbackOrigin?.harness ?? config.harness,
        approvalMode: config.approvalMode, permissions: config.permissions } };
    });
  }

  marketExport(id: string) {
    return this.store.queue.run(async () => {
      const config = await this.marketProfile(id);
      if (!config) return { exists: false, revision: null, document: null, excludedFields: secretaryMarketExclusions };
      const { document, revision } = await this.marketSnapshot(config);
      return { exists: true, revision, document, excludedFields: secretaryMarketExclusions };
    });
  }

  pinLegacyIdentityPermission(identityId: string) {
    return this.store.queue.run(async () => {
      const { resources } = await readCatalog(this.store.home, ['identity']);
      const legacy = legacyPermissionIdentity({ identity: identityId }, resources);
      if (!legacy) return;
      const usesLegacy = (slot: Pick<SecretaryConfig, 'identity' | 'permissionMode'> & { fallbackOrigin?: unknown }) =>
        slot.permissionMode === undefined && legacyPermissionIdentity(slot, resources)?.id === identityId;
      const { projects, issues } = await this.store.listGroupRows();
      if (issues.length) throw failedPrecondition('无法核对已登记工作区的旧执行权限，请恢复工作区访问后重试。',
        { workspaceIds: issues.map(issue => issue.workspaceId) });
      const { items, chiefSecretaryId } = await this.registry.readRegistry();
      const affectedSecretaries = items.filter(usesLegacy);
      for (const { root, group, workspaceId } of projects) {
        if (!group.members.some(usesLegacy)) continue;
        const current = await readGroup(root);
        if (!current?.members.some(usesLegacy)) continue;
        const members = current.members.map(member => usesLegacy(member) ? { ...member, permissionMode: legacy.permissionMode } : member);
        await writeGroup(root, { ...current, members });
        this.store.changed(workspaceId, { groupChanged: true, secretaryId: group.secretaryId });
      }
      if (affectedSecretaries.length) {
        await this.registry.saveConfigs(items.map(config => usesLegacy(config) ? { ...config, permissionMode: legacy.permissionMode } : config), chiefSecretaryId);
        for (const { id } of affectedSecretaries) this.slot(id).changed();
      }
    });
  }

  async marketApply({ id, document, expectedRevision, initialLocalOptions, applyRecommendedGovernance = false }: {
    id: string; document: Document; expectedRevision: string | null; initialLocalOptions?: z.infer<typeof secretaryMarketLocalOptions>;
    applyRecommendedGovernance?: boolean;
  }) {
    const supplied = parseWithSchema(marketSecretarySettings, document, 'market secretary document');
    if (expectedRevision === null) {
      const recommended = supplied.recommendedGovernance?.permissionMode;
      const permissionMode = recommended === 'read-only' || applyRecommendedGovernance ? recommended : undefined;
      const { revision } = await this.createConfig({ ...supplied, ...initialLocalOptions, id, permissionMode }, true);
      this.slot(id).changed();
      return { revision: revision! };
    }

    const result = await this.store.queue.run(async () => {
      const current = await this.marketProfile(id);
      if (!current) throw conflict('Secretary changed after preview.');
      const slot = this.slot(id), before = await this.marketSnapshot(current);
      if (before.revision !== expectedRevision) throw conflict('Secretary changed after preview.');
      const { soul = '', tags, ...settings } = supplied;
      const { soul: previousSoul, tags: _previousTags, ...previousFields } = before.document;
      const identity = settings.identity || undefined;
      const identityChanged = identity !== secretaryPrimaryIdentity(current);
      if (identityChanged && (current.fallbackOrigin?.harness ?? current.harness)) throw conflict('Secretary has a local Harness binding.');
      const next: SecretaryConfig = {
        ...current, ...Object.fromEntries(Object.keys(previousFields).map(key => [key, undefined])), ...settings,
        name: settings.name?.trim() || undefined, avatar: settings.avatar || undefined, bio: settings.bio ?? undefined,
        identity: identityChanged ? identity : current.identity, marketTemplateTags: tags,
        fallbackIdentities: settings.fallbackIdentities?.length ? settings.fallbackIdentities : undefined,
        fallbackIdentityHints: parseFallbackIdentityHints(settings.fallbackIdentityHints, settings.fallbackIdentities ?? []),
        updatedAt: new Date().toISOString(),
      };
      if (identityChanged) {
        if (next.enabled && !next.identity) throw invalidArgument('启用秘书前请先选择身份。');
        delete next.fallbackOrigin;
        delete next.fallbackRun;
      }
      await this.validateFallback(next, current.fallbackIdentities);
      const fallbackNotice = identityChanged && next.identity ? await this.validateConfiguredBinding(next) : undefined;
      const soulChanged = soul !== previousSoul;
      const invalidate = identityChanged || soulChanged || resolveSecretaryDispatchOnly(current) !== resolveSecretaryDispatchOnly(next);
      if (invalidate) {
        archiveSessionRecord(next, await slot.item.chatSequence());
        clearActiveSession(next, { clearNative: identityChanged });
      }
      if (soulChanged) await slot.item.writeMarkdown('SOUL.md', soul);
      try {
        await this.registry.saveConfig(next);
      } catch (error) {
        if (soulChanged) await slot.item.writeMarkdown('SOUL.md', previousSoul);
        throw error;
      }
      let cleanupFailed = false;
      let stopped: Awaited<ReturnType<SecretarySlot['invalidate']>> | undefined;
      const cleanup = async (action: () => void | Promise<void>) => {
        try { await action(); } catch { cleanupFailed = true; }
      };
      await this.appendSetupNotice(slot, fallbackNotice);
      if (identityChanged) await cleanup(() => slot.item.clearRecovery());
      await cleanup(() => slot.syncFallbackPause(next));
      if (invalidate && (current.enabled || current.sessionId))
        await cleanup(async () => { stopped = await slot.invalidate(current.sessionId, true,
          { askUserReason: identityChanged ? 'session_switched' : 'session_stopped' }); });
      await cleanup(() => this.schedulePatrol(next));
      await cleanup(() => slot.changed());
      return { slot, stopped, revision: marketSecretaryRevision(next, soul, before.memory), cleanupFailed };
    });
    if (result.stopped) {
      try { await result.slot.finishStop(result.stopped); }
      catch { result.cleanupFailed = true; }
    }
    return { revision: result.revision, ...(result.cleanupFailed ? { warning: 'SECRETARY_SESSION_CLEANUP_FAILED' } : {}) };
  }

  async configure(id: string, settings: SecretarySettings, options?: StopOptions & {
    actor?: 'ui' | 'secretary' | 'chief'; replaceIdentityHint?: boolean; idleScopeWorkspaceId?: string;
  }) {
    if (options?.actor === 'secretary' && Object.entries(settings).some(([key, value]) =>
      value !== undefined && !Object.hasOwn(secretarySelfSettingsSchema.shape, key))) throw secretaryMetaLocked();
    const deferStop = options?.deferStop;
    const { slot, config, stopped, restart, reconcileFallback, ...saved } = await this.store.queue.run(async () => {
      const old = await this.registry.requireConfig(id);
      const slot = this.slot(id), { config, fallbackNotice } = await this.applySettings(old, settings, options?.replaceIdentityHint);
      const saveBindings = settings.groupBindings && await this.prepareBindings(id, settings.groupBindings, options?.idleScopeWorkspaceId);
      const disabled = old.enabled && !config.enabled;
      const groupOperationsDisabled = resolveSecretaryPermissions(old).groupOperations && !resolveSecretaryPermissions(config).groupOperations;
      const identityChanged = old.identity !== config.identity || old.harness !== config.harness;
      const soulChanged = settings.soul !== undefined && settings.soul !== await slot.item.readMarkdown('SOUL.md');
      const comparePermission = identityChanged || old.permissionMode !== config.permissionMode;
      const resources = comparePermission && (old.permissionMode === undefined || config.permissionMode === undefined)
        ? (await this.bindingCatalog()).resources : [];
      const permissionChanged = comparePermission &&
        resolveEffectivePermissionMode(old.permissionMode, legacyBindingPermissionMode(old, resources)) !==
        resolveEffectivePermissionMode(config.permissionMode, legacyBindingPermissionMode(config, resources));
      const restart = permissionChanged && config.enabled && slot.activeRecordId !== undefined;
      const sessionSettingsChanged = soulChanged || resolveSecretaryDispatchOnly(old) !== resolveSecretaryDispatchOnly(config) || permissionChanged;
      if (identityChanged || disabled || sessionSettingsChanged) {
        archiveSessionRecord(config, await slot.item.chatSequence());
        clearActiveSession(config, { clearNative: identityChanged });
      }
      const userTags = await this.saveLabels(config, settings);
      if (identityChanged) await slot.item.clearRecovery();
      if (settings.memory !== undefined) await slot.item.writeMarkdown('MEMORY.md', settings.memory);
      if (soulChanged) await slot.item.writeMarkdown('SOUL.md', settings.soul!);
      await this.registry.saveConfig(config);
      if (!isDeepStrictEqual(old.sandbox, config.sandbox)) slot.markSandboxChanged();
      const schedules = this.chat.scheduledTasks, host = { kind: 'secretary', secretaryId: id } as const;
      if (disabled) schedules?.disarmHost(host);
      if (!old.enabled && config.enabled && schedules) {
        await schedules.reloadHost(host).catch(error => this.logger.error('Could not reload secretary schedules.', { secretaryId: id, message: String(error) }));
      }
      await this.appendSetupNotice(slot, fallbackNotice);
      const bindings = await saveBindings?.();
      slot.syncFallbackPause(config);
      this.schedulePatrol(config);
      const stopped = disabled || identityChanged || sessionSettingsChanged
        ? await slot.invalidate(old.sessionId, identityChanged || sessionSettingsChanged,
          { deferClose: Boolean(deferStop), askUserReason: identityChanged && !disabled ? 'session_switched' : 'session_stopped' }) : undefined;
      const reconcileFallback = () => {
        if (!slot.isDisposed && this.fallback && hasSecretaryFallback(config)) void this.fallback.reconcile(id);
      };
      if (stopped && deferStop) this.deferCleanup(id, deferStop, async () => {
        try { await slot.finishStop(stopped, restart); }
        finally { reconcileFallback(); }
      });
      if (disabled || groupOperationsDisabled || (old.autoEscalateIdle !== false && config.autoEscalateIdle === false)) {
        if (disabled || groupOperationsDisabled) this.idleWatch.clearSecretaryNotices(id);
        const groups = await this.managedGroups(id);
        for (const workspaceId of groups) await slot.cancelEscalationTurns(workspaceId);
        const reason = disabled ? '秘书已停用' : groupOperationsDisabled
          ? '秘书的项目组与成员管理权限已关闭' : '秘书已关闭超时空闲提醒的自动处理';
        await this.idleWatch.handoffSecretaryCycles(groups, reason + '，原空闲提醒已转交您处理。');
      }
      slot.changed();
      return { slot, config, stopped, restart, reconcileFallback, ...(userTags !== undefined && { userTags }), ...(bindings && { groupBindings: bindings }) };
    });
    if (!stopped || !deferStop) {
      if (stopped) await slot.finishStop(stopped, restart);
      reconcileFallback();
    }
    const current = restart && !deferStop ? await this.registry.requireConfig(id) : config;
    return { config: current, session: await slot.sessionInfo(current), ...saved };
  }

  // Called from the workspace store queue after either side changes a binding.
  async groupBindingChanged(workspaceId: string, previousSecretaryId?: string, affected: readonly (string | undefined)[] = [], primaryChanged = true) {
    for (const id of new Set([previousSecretaryId, ...affected])) if (id) this.slots.get(id)?.markSandboxChanged();
    if (!primaryChanged) return;
    const previous = previousSecretaryId ? this.slots.get(previousSecretaryId) : undefined;
    if (previous && !previous.isDisposed) await previous.cancelEscalationTurns(workspaceId);
    await this.idleWatch.handoffSecretaryCycles([workspaceId], '项目组负责秘书已调整，原空闲提醒已转交您处理。');
  }

  // Call while holding the store queue. Two workspace deletions can still share a secretary.
  async discardWorkspaceApprovals(workspaceId: string) {
    for (const { id } of await this.configs()) {
      const slot = this.slot(id);
      const discarded = await slot.item.withWriteLock(async () => {
        const approvals = await slot.item.readApprovals();
        const pending = approvals.filter(row => row.status === 'pending' &&
          (row.workspaceId === workspaceId || (row.kind === 'governed-action' && row.governedAction?.params?.workspaceId === workspaceId)));
        if (!pending.length) return pending;
        const decidedAt = new Date().toISOString();
        for (const row of pending) {
          row.status = 'failed';
          row.decidedAt = decidedAt;
          row.result = { error: '目标项目组已删除，该待批项已自动失效。' };
        }
        await slot.item.saveApprovals(approvals);
        return pending;
      });
      if (!discarded.length) continue;
      for (const row of discarded) slot.ephemeralActionParams.delete(row.id);
      slot.changed();
      await slot.approvalSettled();
    }
  }

  private async prepareBindings(secretaryId: string, bindings: SecretaryGroupBindings, idleScopeWorkspaceId?: string) {
    const { workspaceIds, coWorkspaceIds } = bindings;
    const desired = new Set(workspaceIds), coDesired = coWorkspaceIds && new Set(coWorkspaceIds.filter(id => !desired.has(id)));
    const current = await this.store.secretaryGroupBindings(secretaryId);
    if (idleScopeWorkspaceId) assertSecretaryBindingScope(idleScopeWorkspaceId, current, bindings);
    const { managedGroupIds, coManagedGroupIds } = current;
    const unbound = managedGroupIds.filter(id => !desired.has(id));
    const affected = new Set([...desired, ...unbound, ...(coDesired ?? []), ...(coDesired ? coManagedGroupIds : [])]);
    const projects = await Promise.all([...affected].map(id => this.store.project(id)));
    return async (deletion?: { registerRollback: RegisterDeleteRollback; notify: (() => Promise<void>)[] }) => {
      const reassigned: string[] = [];
      const changes: Array<{ id: string; previous?: string; next?: string; coChanged: boolean }> = [];
      for (const project of projects) {
        const id = project.workspaceId, previous = project.group.secretaryId;
        const next = desired.has(id) ? secretaryId : previous === secretaryId ? undefined : previous;
        const currentCo = project.group.coSecretaryIds ?? [];
        const addCo = coDesired?.has(id);
        const coChanged = addCo !== undefined && addCo !== currentCo.includes(secretaryId);
        if (previous === next && !coChanged) continue;
        const coSecretaryIds = coChanged ? addCo ? [...currentCo, secretaryId] : currentCo.filter(id => id !== secretaryId) : currentCo;
        deletion?.registerRollback('group:' + id, () => this.store.setSecretaryBindings(project, {
          secretaryId: previous, coSecretaryIds: project.group.coSecretaryIds,
        }));
        await this.store.setSecretaryBindings(project, { secretaryId: next, coSecretaryIds });
        changes.push({ id, previous, next, coChanged });
        if (previous !== next) {
          if (previous && next) reassigned.push(id);
        }
      }
      for (const { id, previous, next, coChanged } of changes) {
        const notify = () => this.groupBindingChanged(id, previous, [next, ...(coChanged ? [secretaryId] : [])], previous !== next);
        if (deletion) deletion.notify.push(notify);
        else await notify();
      }
      return { secretaryId, workspaceIds: [...desired], unbound, reassigned, ...(coDesired && { coWorkspaceIds: [...coDesired] }) };
    };
  }

  setGroups(id: string, bindings: SecretaryGroupBindings, idleScopeWorkspaceId?: string) {
    return this.store.queue.run(async () => {
      const config = await this.registry.requireConfig(id), saveBindings = await this.prepareBindings(id, bindings, idleScopeWorkspaceId);
      const result = await saveBindings();
      this.schedulePatrol(config);
      return result;
    });
  }

  setChief(id: string) {
    return this.store.queue.run(async () => {
      const { items, chiefSecretaryId } = await this.registry.readRegistry();
      if (!items.some(item => item.id === id)) throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
      await this.registry.saveConfigs(items, id);
      if (chiefSecretaryId !== id) {
        if (chiefSecretaryId) this.slot(chiefSecretaryId).markSandboxChanged();
        this.slot(id).markSandboxChanged();
      }
      return { chiefSecretaryId: id };
    });
  }

  private deferCleanup(id: string, afterReceipt: AfterSecretaryReceipt | undefined, cleanup: () => Promise<void>) {
    let completion: Promise<void> | undefined;
    const run = () => completion ??= Promise.resolve().then(cleanup).catch(error => {
      this.logger.error('Deferred secretary cleanup failed.', { secretaryId: id, message: String(error) });
    }).finally(() => { this.pendingCleanups.delete(run); });
    this.pendingCleanups.add(run);
    if (this.disposed) void run();
    else if (afterReceipt) afterReceipt(run);
    else setImmediate(run).unref();
  }

  private async withActionReceipt<T>(action: (afterReceipt: AfterSecretaryReceipt) => Promise<T>) {
    const cleanups: (() => Promise<void>)[] = [];
    try { return await action(cleanup => cleanups.push(cleanup)); }
    finally {
      // Let the RPC response propagate through the promise chain before closing its session.
      for (const cleanup of cleanups) setImmediate(cleanup).unref();
    }
  }

  async delete(id: string, { handoffToSecretaryId, selfDelete, afterDelete, archiveData }: {
    handoffToSecretaryId?: string; selfDelete?: AfterSecretaryReceipt; afterDelete?: () => Promise<void>; archiveData?: boolean;
  } = {}) {
    const { finishStop, nextChiefId, unboundChannels } = await this.store.queue.run(async () => {
      const { items, chiefSecretaryId } = await this.registry.readRegistry();
      const config = items.find(item => item.id === id);
      if (!config) throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
      const deletingChief = id === chiefSecretaryId;
      if (handoffToSecretaryId !== undefined) {
        if (!deletingChief) throw invalidArgument('仅删除当前秘书长时才可指定移交目标。');
        if (handoffToSecretaryId === id) throw invalidArgument('移交目标不能是待删除的当前秘书长。');
        if (!items.some(item => item.id === handoffToSecretaryId)) {
          throw notFound('指定的移交目标秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
        }
      } else if (deletingChief && items.length > 1) {
        throw conflict('请先将秘书长移交给其他秘书，或在删除时指定移交目标。', { code: 'CHIEF_SECRETARY_HANDOFF_REQUIRED' });
      }
      const nextChiefId = deletingChief ? handoffToSecretaryId : chiefSecretaryId;
      const slot = this.slot(id), clearBindings = await this.prepareBindings(id, { workspaceIds: [], coWorkspaceIds: [] });
      const undo: Array<{ target: string; restore: () => Promise<void> }> = [], notify: (() => Promise<void>)[] = [];
      const registerRollback: RegisterDeleteRollback = (target, restore) => { undo.push({ target, restore }); };
      let unboundChannels: UnboundChannelAccount[], cancelledTurns: PersistedTurn[];
      try {
        cancelledTurns = archiveData ? await this.registry.archiveItem(id, registerRollback) : await slot.item.readPendingTurns();
        // An active legacy channel owner may be implicit. Complete the local disk changes before replacing it.
        await this.registry.saveConfigs(items.filter(item => item.id !== id), nextChiefId);
        registerRollback('registry', () => this.registry.saveConfigs(items, chiefSecretaryId));
        await clearBindings({ registerRollback, notify });
        unboundChannels = await this.unbindChannelBindings?.(id, items, nextChiefId, registerRollback) ?? [];
      } catch (error) {
        const failedRollbackTargets: string[] = [];
        for (const { target, restore } of undo.reverse()) {
          try { await restore(); }
          catch (rollbackError) {
            failedRollbackTargets.push(target);
            this.logger.error('Could not roll back secretary deletion.', { secretaryId: id, target, error: String(rollbackError) });
          }
        }
        if (failedRollbackTargets.length) throw failedPrecondition('秘书删除失败，部分更改未能回滚。', { secretaryId: id, failedRollbackTargets });
        throw error;
      }

      const stopped = await slot.retire(config.sessionId, { deferClose: Boolean(selfDelete), emitChanged: false, cancelledTurns });
      this.chat.scheduledTasks?.disarmHost({ kind: 'secretary', secretaryId: id });
      this.stopPatrol(id);
      if (!archiveData) await this.registry.removeItem(id).catch(error => {
        this.logger.error('Could not remove deleted secretary data.', { secretaryId: id, message: String(error) });
      });
      this.slots.delete(id);
      slot.changed();
      for (const notifyGroup of notify) await notifyGroup().catch(error => {
        this.logger.error('Could not notify group after secretary deletion.', { secretaryId: id, message: String(error) });
      });
      if (nextChiefId && nextChiefId !== chiefSecretaryId) this.slot(nextChiefId).markSandboxChanged();
      return { finishStop: () => slot.finishStop(stopped), nextChiefId, unboundChannels };
    });
    if (selfDelete) {
      this.deferCleanup(id, selfDelete, finishStop);
      try { await afterDelete?.(); }
      catch (error) { this.logger.error('Could not clear metadata after secretary deletion.', { secretaryId: id, message: String(error) }); }
    } else {
      try { await finishStop(); }
      finally { await afterDelete?.(); }
    }
    this.idleWatch.clearSecretaryNotices(id);
    return { deleted: true, ...(selfDelete && { selfDeleted: true }), chiefSecretaryId: nextChiefId ?? null,
      ...(unboundChannels.length && { unboundChannels }) };
  }

  async attachmentScope(id: string) {
    return { root: this.store.home, parent: (await this.requireSlot(id)).item.dir };
  }

  async send(id: string, text: string, quotes?: MessageQuote[], images?: ChatImageAttachment[], channel?: ChannelSecretarySend,
    commandMode?: PrivateCommandMode, busyMode?: BusySendMode): Promise<{
      messageId: string; seq: number; commandResult?: PrivateCommandResult; message?: SecretaryMessage;
      deliveryMode?: SecretaryDeliveryMode;
    }> {
    const slot = await this.requireSlot(id);
    const receipt = await slot.send(text, quotes, images, channel, commandMode, busyMode);
    if (!('message' in receipt)) return receipt;
    const [message] = await this.chatWithMediaPaths(slot, [receipt.message]);
    return { ...receipt, message };
  }

  async dispatch({ secretaryId, text, busyMode = 'queue' }: z.output<typeof secretaryDispatchInputSchema>,
    source: SecretaryDispatchSource, authorize: () => Promise<void>) {
    const config = await this.registry.requireConfig(secretaryId);
    const secretaryName = await resolveSecretaryDisplayName(this.store.home, config);
    const { messageId, seq, deliveryMode } = await this.slot(secretaryId).dispatch(text, busyMode, source, authorize);
    return { secretaryId, secretaryName, messageId, seq, deliveryMode };
  }

  async channelDeliveryWarning(id: string, text: string, channelDelivery?: SecretaryMessage['channelDelivery']) {
    await (await this.requireSlot(id)).append({ role: 'system', kind: 'channel-delivery-warning', text, channelDelivery });
  }

  async channelDeliveryFailed(id: string, text: string, channelDelivery?: SecretaryMessage['channelDelivery']) {
    await (await this.requireSlot(id)).append({ role: 'system', kind: 'channel-delivery-failed', text, channelDelivery });
  }
  async openDesktop(id: string) { return (await this.requireSlot(id)).openDesktop(); }
  async start(id: string) { return (await this.requireSlot(id)).start(); }
  private async stopSession(id: string, options?: StopOptions, message?: string) {
    const slot = await this.requireSlot(id);
    const deferStop = options?.deferStop;
    return slot.stop(message, deferStop ? cleanup => this.deferCleanup(id, deferStop, cleanup) : undefined);
  }
  stop(id: string, options?: StopOptions) { return this.stopSession(id, options); }
  async interrupt(id: string) { return (await this.requireSlot(id)).interrupt(); }
  async openTerminal(id: string, mode?: TerminalMode) { return (await this.requireSlot(id)).openTerminal(mode); }
  async enterTui(id: string, interruptIfRunning?: boolean) { return (await this.requireSlot(id)).enterTui(interruptIfRunning); }
  async exitTui(id: string) { return (await this.requireSlot(id)).exitTui(); }
  onTerminalExit({ terminalId, meta: { secretaryId } }: TerminalTuiExitedEvent) {
    if (secretaryId) return this.slots.get(secretaryId)?.onTerminalExit(terminalId);
  }
  reset(id: string, options?: StopOptions) { return this.stopSession(id, options, '已开启新的秘书对话。以上为此前的私聊记录。'); }
  async rotate(id: string, focus?: string, approvalId?: string) { return (await this.requireSlot(id)).rotate(focus, approvalId); }
  detach(id: string, options?: StopOptions) { return this.stopSession(id, options, '已解绑原生会话，原对话历史仍保留。'); }
  isTurnInFlight(id: string) { return this.slots.get(id)?.isTurnInFlight === true; }

  async nativeCandidates(id: string, limit: number, cursor?: string): Promise<NativeSessionCandidates & { nextCursor?: string }> {
    const config = await this.registry.requireConfig(id);
    const ref = config.identity ? { identity: config.identity } : config.harness ? { harness: config.harness } : undefined;
    if (!ref) return { items: [], status: 'unavailable' };
    const catalog = await readCatalog(this.store.home, ['identity', 'harness']);
    const { identity, harness } = resolveIdentity(catalog.resources, ref, {}, true);
    if (!harness) return { items: [], status: 'unavailable' };
    if (resolveSessionRoute(identity).mode !== 'native') return { items: [], status: 'unsupported' };
    const result = await this.chat.delivery.members.call<NativeSessionCandidates>('sessions.nativeCandidates', { harnessId: harness.id })
      .catch((): NativeSessionCandidates => ({ items: [], status: 'unavailable' }));
    if (result.status) return result;
    const others = await this.registry.readConfigs();
    const blocked = new Set(others.filter(item => item.id !== id).map(item => item.nativeSessionId));
    const rows = result.items.filter(item => !blocked.has(item.nativeSessionId));
    const key = (row: typeof rows[number]) => configDigest([id, harness.id, row.updatedAt, row.nativeSessionId]);
    const offset = cursor ? rows.findIndex(row => key(row) === cursor) + 1 : 0;
    if (cursor && !offset) throw invalidArgument('候选列表已变化，请刷新。');
    const items = rows.slice(offset, offset + limit);
    return { items, ...(offset + limit < rows.length && { nextCursor: key(items[items.length - 1]) }) };
  }

  attach(id: string, nativeSessionId: string, cwd?: string) {
    return this.attachQueue.run(async () => {
      const items = await this.registry.readConfigs();
      if (items.some(config => config.id !== id && config.nativeSessionId === nativeSessionId)) {
        throw alreadyExists('该原生会话已绑定其他秘书。', { code: 'NATIVE_SESSION_ALREADY_BOUND' });
      }
      return (await this.requireSlot(id)).attach({ nativeSessionId, cwd });
    });
  }

  async bootAutoStart() {
    const configs = this.registry.readConfigs();
    const liveSessions = await (this.adoption = configs.then(async items => {
      const candidates = items.filter(item => item.enabled && item.sessionId);
      if (this.disposed || !candidates.length) return [];
      const live = await this.chat.delivery.members.call<SessionSummary[]>('harness.listSessions').catch(() => []);
      if (!this.disposed) await Promise.all(candidates.map(config => this.slot(config.id).adoptLive(live)));
      return live;
    }));
    if (this.disposed) return;
    await Promise.all((await configs).map(config => {
      this.schedulePatrol(config);
      return this.slot(config.id).bootAutoStart(liveSessions);
    }));
  }

  private stopPatrol(id: string) {
    clearInterval(this.patrolTimers.get(id));
    this.patrolTimers.delete(id);
    this.lastPatrol.delete(id);
  }

  private schedulePatrol(config: SecretaryConfig) {
    const { id, enabled, patrolIntervalMinutes } = config;
    if (this.disposed || !enabled || !patrolIntervalMinutes || !(config.identity || config.harness) || !resolveSecretaryPermissions(config).groupOperations) {
      this.stopPatrol(id);
      return;
    }
    clearInterval(this.patrolTimers.get(id));
    this.patrolTimers.set(id, setInterval(() => {
      void this.runPatrolCheck(id).catch(error => this.logger.error('Secretary patrol failed.', { secretaryId: id, message: String(error) }));
    }, patrolIntervalMinutes * 60_000).unref());
  }

  async runPatrolCheck(id: string) {
    if (this.disposed || this.patrolling.has(id)) return false;
    this.patrolling.add(id);
    try {
      const config = await this.registry.requireConfig(id);
      if (!config.enabled || !config.patrolIntervalMinutes || !(config.identity || config.harness) || !resolveSecretaryPermissions(config).groupOperations) return false;
      const slot = this.slot(id), session = await slot.sessionInfo();
      if (session.busy || session.state === 'running' || session.state === 'starting') return false;
      const [{ resources }, catalog] = await Promise.all([readCatalog(this.store.home, ['workspace']), this.quota && this.bindingCatalog()]);
      const rows = await Promise.all(resources.map(async ({ id: workspaceId }) => {
        const project = await this.store.workspaceGroup(workspaceId).catch(() => undefined);
        if (!project || project.group.secretaryId !== id || (project.group.lifecycle ?? 'active') !== 'active') return;
        const [states, { progress, error }] = await Promise.all([
          this.chat.delivery.members.liveStatuses(project), readProgress(project.root),
        ]);
        if (this.idleWatch.completedAndStopped(project, progress, states)) {
          await this.idleWatch.finishCompletedGroup(workspaceId);
          return;
        }
        const [{ events }, idleAlerts] = await Promise.all([
          this.store.history(project),
          this.idleWatch.alerts([{ workspaceId, name: project.group.name, rootPath: project.root }]),
        ]);
        const messages = events.filter((event): event is Message => {
          if (event.type !== 'message' || idleWatchNotice(event)) return false;
          const message: Message = event;
          return !(message.xSecretaryCc?.length && !message.mentions.length && !message.xSecretaryMentions?.length && !message.replyTo);
        });
        const messageIds = new Set(messages.map(event => event.id)), queuedByMember = new Map<string, number>();
        const latest = deliveries(events);
        for (const row of latest.values()) if (row.status === 'queued' && messageIds.has(row.messageId))
          queuedByMember.set(row.to, (queuedByMember.get(row.to) ?? 0) + 1);
        const failedDeliveries = patrolDeliveryIssues({ ...project, events }, this.chat.delivery, latest);
        const problems = states.flatMap(({ memberId, status }) => {
          const member = project.group.members.find(item => item.id === memberId), pending = queuedByMember.get(memberId) ?? 0;
          return (pending && (member?.disabled || status.state === 'stopped')) ||
            (!member?.disabled && ['error', 'exited', 'unknown'].includes(status.state))
            ? [{ memberId, status: member?.disabled ? 'disabled' : status.state, pending, reason: status.reason }] : [];
        });
        const blocked = progress?.steps.filter(step => step.status === 'blocked').map(step => step.title) ?? [];
        const queued = [...queuedByMember.values()].reduce((sum, count) => sum + count, 0);
        const running = states.filter(row => row.status.state === 'running').length;
        const quotaWarnings = catalog && this.quota ? (await Promise.all(states.map(async ({ memberId, session, status }) => {
          const member = project.group.members.find(item => item.id === memberId);
          if (!member || member.disabled) return [];
          const snapshot = (await scopedQuota(this.quota!, memberRef(member), catalog, session, this.quota!.bucketedTargets())).snapshot;
          const warning = quotaWarning(snapshot, status.state === 'running' || (queuedByMember.get(memberId) ?? 0) > 0, this.now());
          return warning ? [{ memberId, ...warning }] : [];
        }))).flat() : [];
        const hasIssue = Boolean(error || problems.length || failedDeliveries.length || blocked.length || progress?.status === 'blocked'
          || idleAlerts.length || quotaWarnings.length);
        const st = progress?.status ?? 'active';
        const pulse = `- ${workspaceId} st=${st} seq=${messages.at(-1)?.seq ?? 0} run=${running} q=${queued}（${displayLine(project.group.name)}）`;
        const summary = Array.from(progress?.summary?.replace(/\s+/gu, ' ').trim() ?? '').slice(0, 80).join('');
        const blockedProject = progress?.status === 'blocked' ? summary || progress.title : undefined;
        return { workspaceId, pulse, summary, problems, failedDeliveries, blocked, blockedProject, error, idleAlerts, hasIssue, quotaWarnings };
      }));
      const groups = rows.filter(row => row !== undefined).sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
      if (this.disposed) return false;
      const issues = groups.filter(row => row.hasIssue), issueCount = issues.length;
      if (!issueCount) this.lastPatrol.delete(id);
      if (!groups.length) return false;
      const digest = issueCount ? configDigest(issues.map(({ workspaceId, problems, failedDeliveries, blocked, blockedProject, error, idleAlerts, quotaWarnings }) => ({
        workspaceId, problems, failedDeliveries, blocked, blockedProject, error, idleAlerts,
        quotaWarnings: quotaWarnings.map(({ memberId, bucket, windowKey, state, priority }) => ({ memberId, bucket, windowKey, state, priority })),
      }))) : undefined;
      const prior = this.lastPatrol.get(id);
      const coolingDown = prior !== undefined && prior.digest === digest && this.now() - prior.sentAt < patrolCooldownMs;
      const displayText = issueCount === 0 ? `定时巡检 · ${groups.length} 个活跃组正常`
        : issueCount === groups.length ? `定时巡检 · ${issueCount} 组异常/阻塞`
          : `定时巡检 · ${groups.length} 组中 ${issueCount} 组异常/阻塞`;
      const queued = await slot.enqueuePatrol(groups.map(group => group.workspaceId), Array.from(displayText).slice(0, 30).join(''), mode => {
        const head = `[巡检 mode=${mode}] 深查用 read_group_context：\n`;
        return head + groups.flatMap(({ pulse, summary, problems, failedDeliveries, blocked, error, idleAlerts, quotaWarnings }) => [
          summary ? `${pulse} ${summary}` : pulse,
          ...problems.map(({ memberId, status, pending, reason }) => `  ! ${memberId} st=${status} q=${pending}${reason ? ` ${reason}` : ''}`),
          ...failedDeliveries.map(issue => '  ! ' + patrolDeliveryIssueLine(issue)),
          ...blocked.map(title => `  ! blocked: ${title}`),
          ...idleAlerts.map(({ escalateMinutes, summary, blockedSummary }) =>
            `  ! 空闲告警（${escalateMinutes} 分钟）${blockedSummary || summary ? ' ' + (blockedSummary || summary) : ''}`),
          ...quotaWarnings.map(({ memberId, bucket, state, priority, windowKey, remainingPercent, resetsAt }) => {
            const amount = state === 'exhausted' ? '已耗尽' : remainingPercent === undefined ? '余额偏低' : `剩余 ${Math.round(remainingPercent)}%`;
            return `  ${priority === 'high' ? '! ' : ''}${memberId} ${bucket ? quotaBucketLabel(bucket) + ' ' : ''}额度 ${windowKey} ${amount}${resetsAt ? '，重置 ' + resetsAt : ''}`;
          }),
          ...(error ? [`  ! error: ${error}`] : []),
        ]).join('\n');
      }, { requireUnreadCc: issueCount === 0 || coolingDown, issueCount });
      if (queued && digest !== undefined && !coolingDown) this.lastPatrol.set(id, { digest, sentAt: this.now() });
      return queued;
    } finally { this.patrolling.delete(id); }
  }

  async prepareEscalation(info: Escalation): Promise<EscalationDecision> {
    if (!info.secretaryId || !(await this.has(info.secretaryId))) return { accepted: false };
    return this.slot(info.secretaryId).prepareEscalation(info);
  }

  async notifyGroupReply(workspaceId: string, message: Message, targetSecretaryId?: string, via: GroupReplyVia = 'reply') {
    await this.store.queue.run(workspaceId, async () => {
      const current = await this.store.workspaceGroup(workspaceId);
      const id = targetSecretaryId ?? current?.group.secretaryId;
      if (id && current && hasGroupSecretary(current.group, id) && await this.has(id))
        await this.slot(id).notifyGroupReply(current, message, via);
    }).catch(error => this.logger.error('Could not relay the group reply to its secretary.', { workspaceId, message: String(error) }));
  }

  async proposeTeamPlan(workspaceId: string, leadId: string, input: GroupToolInput<'propose_team_plan'>) {
    const { project, approval, deps } = await this.store.queue.run(async () => {
      const project = await this.store.project(workspaceId);
      const bound = (await this.configs()).find(config => config.id === project.group.secretaryId && config.enabled && (config.identity || config.harness));
      if (!bound || !(await readSecretaryIdentity(this.store.home, bound).catch(() => undefined))) {
        throw failedPrecondition('Bind an enabled secretary with a valid identity before proposing a team.', { code: 'SECRETARY_NOT_BOUND' });
      }
      const draft = await prepareTeamPlan(this.store, project, leadId, input);
      const deps = this.toolDeps(this.slot(bound.id));
      const approval = await savePendingApproval(deps, { ...draft, userOnly: resolveApprovalMode(bound) !== 'auto-all' });
      return { project, approval, deps };
    });
    notifyPendingApproval(deps, approval);
    await this.notifyTeamProposal(project, approval);
    return { approval };
  }

  private async notifyTeamProposal(project: Project, approval: SecretaryApproval) {
    const id = project.group.secretaryId!;
    const slot = this.slot(id);
    try {
      if (await slot.notifyTeamProposal(project, approval)) return;
    } catch (error) {
      this.logger.error('Could not relay a team proposal to its secretary.', { secretaryId: id, message: String(error) });
    }
    await this.handoffTeamProposalToUser(slot, approval.id);
  }

  private async handoffTeamProposalToUser(slot: SecretarySlot, proposalId: string) {
    const updated = await this.store.queue.run(async () => {
      const approvals = await slot.item.readApprovals(), approval = approvals.find(row => row.id === proposalId);
      if (approval?.status !== 'pending' || approval.userOnly !== false) return;
      approval.userOnly = true;
      await slot.item.saveApprovals(approvals);
      slot.changed();
      return approval;
    });
    if (updated) notifyPendingApproval(this.toolDeps(slot), updated);
  }

  private async boundaryApprovalAssignee(secretaryId: string, grants: BoundaryApprovalGrants) {
    const config = (await this.configs()).find(row => row.id === secretaryId);
    if (!config?.enabled || !(config.identity || config.harness) || resolveApprovalMode(config) !== 'auto-all') return;
    const { groupOperations, workspaceAndRepos } = resolveSecretaryPermissions(config);
    if (!groupOperations || (boundaryGrantsTouchSandbox(grants) && !workspaceAndRepos)) return;
    const identity = await readSecretaryIdentity(this.store.home, config).catch(() => undefined);
    if (!identity) return;
    return { secretaryId, secretaryName: secretaryDisplayName(config, identity.kind === 'identity' ? identity.name : identity.label ?? identity.name) };
  }

  private async toolSlot(recordId: string) {
    const find = () => [...this.slots.values()].find(item => recordId && item.activeRecordId === recordId);
    let slot = find();
    if (!slot && this.adoption) {
      await this.adoption.catch(() => undefined);
      slot = find();
    }
    return slot;
  }

  async tools(recordId: string) {
    const slot = await this.toolSlot(recordId);
    if (!slot) throw forbidden('Active secretary connection required.');
    await slot.requireToolSession(recordId);
    return { tools: SECRETARY_TOOLS };
  }

  private toolDeps(slot: SecretarySlot, afterReceipt?: AfterSecretaryReceipt): SecretaryToolsDeps {
    return {
      chat: this.chat, idleWatch: this.idleWatch, tasks: this.tasks, templates: this.templates, item: slot.item,
      scheduledTasks: this.chat.scheduledTasks,
      historianMode: this.historianMode,
      requireToolSession: recordId => slot.requireToolSession(recordId),
      isDisposed: () => slot.isDisposed,
      runningEscalation: () => slot.runningEscalation,
      runningPatrol: () => slot.runningPatrol,
      beginIntentionalRestart: () => slot.beginIntentionalRestart(),
      ephemeralActionParams: slot.ephemeralActionParams,
      actions: {
        host: this.store.host,
        configureSelf: settings => this.configure(slot.id, settings, { actor: 'secretary', deferStop: afterReceipt }),
        callLocal: (action, params, context) => {
          if (!this.callLocalAction) throw failedPrecondition('Local secretary actions are unavailable.');
          return this.callLocalAction(action, params, { ...context, afterReceipt });
        },
      },
      append: entry => slot.append(entry), changed: () => slot.changed(),
      onApprovalSettled: () => { void slot.approvalSettled(); },
      askQuestion: (recordId, input) => slot.askQuestion(recordId, input),
      onGroupCreated: this.onGroupCreated,
      sendAttachment: (recordId, input) => slot.sendAttachment(recordId, input),
      notifyChannel: text => { void this.onChannelMessage?.(slot.id, text); },
    };
  }

  async tool(tool: unknown, input: Document, recordId: string) {
    const slot = await this.toolSlot(recordId);
    if (!slot) {
      if (tool === 'ask_user') return askUserUnavailable('scope_inactive');
      throw forbidden('Active secretary connection required.');
    }
    const trackOutcome = slot.trackPatrolTool(recordId, tool);
    const result = await this.withActionReceipt(afterReceipt => runSecretaryTool(this.toolDeps(slot, afterReceipt), tool, input, recordId));
    trackOutcome?.(result);
    return result;
  }

  async decide(id: string, approvalId: string, approve: boolean, text?: string) {
    const slot = await this.requireSlot(id);
    return this.withActionReceipt(afterReceipt => decideSecretaryApproval({
      ...this.toolDeps(slot, afterReceipt),
      enqueueApprovalFollowUp: (receipt, prompt) => slot.enqueueApprovalFollowUp(receipt, prompt),
    }, () => this.registry.requireProfile(id), approvalId, approve, text));
  }

  onSessionEvent(payload: { sessionId?: string; event?: HarnessTurnEvent }) {
    for (const slot of this.slots.values()) slot.onSessionEvent(payload);
  }

  async dispose() {
    this.disposed = true;
    this.stopRuntimeInvalidation();
    this.runtimeMetaCache.clear();
    for (const id of this.patrolTimers.keys()) this.stopPatrol(id);
    const stopping = Promise.all([...this.slots.values()].map(slot => slot.dispose()));
    const cleaning = Promise.all([...this.pendingCleanups].map(cleanup => cleanup()));
    try { await stopping; }
    finally { await cleaning; }
  }
}
