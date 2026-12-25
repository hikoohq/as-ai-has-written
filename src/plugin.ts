import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { NotificationUpsertInput, UiPreferences } from '@hikoo-core/ai-law-contracts';
import { builtinMcpList, busy, EVALUATION_COMING_SOON_CODE, failedPrecondition, forbidden, hasIdentityNamePlaceholder, HOST_MCP_BY_SCOPE, isEvaluationFeatureEnabled, isHistorianFeatureEnabled, isOfficialPluginId, isVortexError, MARKET_CAPABILITY, notFound, registerErrorRefs, resolveIdentityNameTemplate, SANDBOX_FILE_SCOPES, TERMINAL_TUI_EXITED_EVENT, type ChannelAccountBindSecretaryInput, type ChannelAccountBindSecretaryResponse, type EvaluationFeatureMode, type HarnessAccountsListResult, type HarnessTurnEvent, type HistorianFeatureMode, type HostMcpCatalog, type HostMcpName, type PluginModule, type RpcCallContext, type TerminalTuiExitedEvent } from '@hikoo-core/ai-law-contracts';
import { configDigest, object, readCatalog, resolveHikooHome, resolveWorkspaceArchived, workspacePaths, type Document } from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, parseWithSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { definePlugin, rpcMethod, type RpcMethodSpec } from '@hikoo-core/ai-tide-core/plugin';
import { groupImageScope, imageReadInput, imageUploadInput, readImage, uploadImage, type AttachmentScope } from './attachments.js';
import { AskUserCoordinator, askUserInputs } from './ask-user.js';
import { boundaryApprovalDecideInput, boundaryGrantsTouchSandbox } from './boundary-approvals.js';
import { ECHOES_PLUGIN_ID, GROUP_TOOLS, externalMcpInputs, groupUsageRangeSchema, initialTaskSchema, memberRestartSchema, PLUGIN_ID, PLUGIN_MANIFEST, RELAY_TOOLS, SECRETARY_TOOLS, startModeSchema,
  setupWorkspaceSchema, workspaceInspectTargetsSchema, type WorkspaceCleanupSummary, type WorkspaceInspectTargetsResult } from './contract.js';
import { PLUGIN_ERROR_REGISTRY } from './error-registry.js';
import { createStoreQueue, GroupStore, hasGroupSecretary, id, isActiveGroup, reopenCompletedProgress, text, workspaceBoundToGroup, type InactiveGroupSaved, type ProjectGroup } from './store.js';
import { ScheduledTasksService, type ScheduledTaskHost } from './scheduled-tasks.js';
import { getGroupUsage } from './group-usage.js';
import { getSecretaryUsage } from './secretary-usage.js';
import { HistorianService, historianInputs } from './historian.js';
import {
  EvalScenarioDistiller,
  evalScenarioDistillInputSchema,
  evalScenarioRedactInputSchema,
  evalScenarioSaveInputSchema,
} from './eval-scenario-distill.js';
import { orgChartChangeInput, orgChartGenerateInput, OrgChartService } from './org-chart.js';
import { extractPortableGroupTemplate, GroupTemplates, templateMetadataSchema } from './templates.js';
import { executeIdentityResolutions, identityResolutionSchema, inspectSeatIdentityChains, preflightIdentityResolutions,
  readFallbackInventory, resolveSeatChainImport, type MarketIdentitySlot } from './market-identity-match.js';
import { Members, type SessionSummary } from './members.js';
import { MemberFallback } from './member-fallback.js';
import { DeliveryQueue } from './delivery.js';
import { safeFailureReason } from './delivery-errors.js';
import { Chat, type AfterGroupReceipt, type GroupStopResult } from './chat.js';
import { CliGroupsStore, cliGroupCleanupWorktreeInput, cliGroupDeleteInput, cliGroupInspectInput, cliGroupSaveInput, cliGroupWorktreeInput } from './cli-groups.js';
import { listDocs, readDoc } from './docs.js';
import { localFileReadInput, readLocalFile } from './local-file.js';
import { clearProgress, progressPatchSchema, readProgress, writeProgressPatch } from './progress.js';
import { IdleWatcher } from './idle-watch.js';
import { SessionAutoRotator } from './session-rotation.js';
import { PatrolCoordinator } from './patrol.js';
import { Secretary, secretaryMarketLocalOptions } from './secretary.js';
import { assertActionWorkspace, assertCurrentActionApproval, assertIdleScope, assertManagedGroup, assertSecretaryDispatchTarget, isSecretaryDirectoryMethod, requireGroupActionMember,
  secretaryActionDenied, type SecretaryActionContext } from './secretary-actions.js';
import { listSecretaryGroups } from './secretary-tools.js';
import { chiefSecretaryRequired, requireSecretaryPermission } from './secretary-permissions.js';
import { callEchoes, memberContextInputSchema, readMemberContextView } from './context.js';
import { LiveTurnTracker } from './live-turns.js';
import { ExternalMcpService, externalMcpCaller } from './external-mcp.js';
import { RelayService } from './relay-runner.js';
import { relayInputs } from './relay-types.js';
import { ChannelBridge, channelBindingInputSchema, channelBridgeAccess, channelBridgeInboundInputSchema, type ChannelAccountItem } from './channel-bridge.js';
import { GatewayQuota } from './quota.js';
import { Tasks, taskAssignSchema, taskReassignSchema, taskSetStatusSchema, type TaskActor } from './tasks.js';
import { memberDisplayName, memberRef, resolveMemberIdentityName } from './rules.js';
import { LIST_PREFS_SECTION_IDS, ListPrefsStore, listPrefsSetInput, listPrefsSetManyInput, listPrefsSetSectionOrderInput } from './list-prefs.js';
import {
  SecretaryStore,
  secretaryAttachInputSchema, secretaryChatListInputSchema, secretaryConfigureInputSchema, secretaryCreateInputSchema, secretaryDecideInputSchema,
  secretaryDeleteInputSchema, secretaryDispatchInputSchema,
  secretaryBinding, secretaryDisplayName, secretaryGetInputSchema, secretaryRotateInputSchema, secretarySendInputSchema, secretarySetGroupsInputSchema, secretaryTargetInputSchema,
} from './secretary-store.js';

registerErrorRefs(PLUGIN_ERROR_REGISTRY);

const GROUP_FORBIDDEN = 'Group controls require the host or their own window.';
const MEMBER_FORBIDDEN = 'Member connection required.';
const CHANNEL_FORBIDDEN = 'Channel bridge requires the host or a channel provider.';
const echoesOrOwnUi = { kind: 'plugin', allowPlugins: [ECHOES_PLUGIN_ID], allowOwnUi: true } as const;

function catalogChannel(tools: unknown[]) {
  return { tools, fingerprint: configDigest(tools), count: tools.length };
}
const hostMcpCatalog: HostMcpCatalog = {
  providerPluginId: PLUGIN_ID, providerVersion: PLUGIN_MANIFEST.version,
  channels: {
    [HOST_MCP_BY_SCOPE.member]: catalogChannel(GROUP_TOOLS),
    [HOST_MCP_BY_SCOPE.secretary]: catalogChannel(SECRETARY_TOOLS),
    [HOST_MCP_BY_SCOPE.relay]: catalogChannel(RELAY_TOOLS),
  } satisfies Record<HostMcpName, ReturnType<typeof catalogChannel>>,
};

const workspaceInput = z.object({ workspaceId: hikooIdSchema });
const workspaceQuickCreateInput = setupWorkspaceSchema.extend({ rootPath: z.string().optional() });
const workspaceSetArchivedInput = z.strictObject({
  workspaceId: hikooIdSchema,
  archived: z.boolean(),
  stopActive: z.boolean().optional(),
});
const memberInput = z.object({ workspaceId: hikooIdSchema, memberId: hikooIdSchema });
const memberRestartInput = memberRestartSchema.extend(workspaceInput.shape);
const fallbackApplyInput = memberInput.extend({ identityId: hikooIdSchema.optional() });
const terminalMode = z.enum(['embedded', 'external']).optional();
const interruptIfRunning = z.boolean().optional();
const memberSetDisabledInput = z.object({ workspaceId: hikooIdSchema, memberId: hikooIdSchema, disabled: z.boolean() });
const groupsCreateInput = z.object({
  workspaceId: hikooIdSchema.optional(),
  workspace: z.record(z.string(), z.unknown()).optional(),
  group: z.unknown(),
  orgChart: z.unknown().optional(),
  initialTask: initialTaskSchema.optional(),
  startMode: startModeSchema.optional(),
  fileScope: z.enum(SANDBOX_FILE_SCOPES).optional(),
});
const groupsUpdateInput = workspaceInput.extend({ group: z.unknown(), orgChart: orgChartChangeInput.optional() });
const labelValues = z.array(z.string());
const secretarySetUserTagsInput = secretaryTargetInputSchema.extend({ tags: labelValues });
const templateTarget = z.object({ id: hikooIdSchema });
const seatReplacementTarget = z.strictObject({ kind: z.enum(['group-template', 'secretary-template']), id: hikooIdSchema });
const applySeatReplacementsInput = seatReplacementTarget.extend({
  resolutions: z.record(z.string(), identityResolutionSchema), missingIdentityPolicy: z.enum(['keep', 'clear']).default('keep'),
});

function replacementSlot(slotKey: string, slotLabel: string, binding: { identity?: string; harness?: string;
  role?: string; identityHint?: MarketIdentitySlot['hint']; fallbackIdentities?: string[];
  fallbackIdentityHints?: MarketIdentitySlot['fallbackIdentityHints'] }): MarketIdentitySlot {
  return { slotKey, slotLabel, role: binding.role, missingIdentityId: binding.identity, harnessId: binding.harness,
    hint: binding.identityHint, fallbackIdentities: binding.fallbackIdentities, fallbackIdentityHints: binding.fallbackIdentityHints };
}
const templateInput = templateMetadataSchema.pick({ description: true }).extend({
  id: hikooIdSchema.optional(), userTags: labelValues.optional(),
});
const templateSaveInput = templateInput.extend({ group: z.unknown(), create: z.boolean().optional() });
const marketAccess = { kind: 'plugin', allowPrivileges: ['market', 'evaluation'] } as const;
const marketIdSchema = z.strictObject({ id: hikooIdSchema });
const marketIds = z.strictObject({ ids: z.array(hikooIdSchema).max(500) });
const marketWriteAccess = { kind: 'plugin', allowPrivileges: ['market'] } as const;
const marketApplySchema = marketIdSchema.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable(), document: z.record(z.string(), z.unknown()),
});
const marketTemplateApply = marketApplySchema.extend({
  initialMemberHarnesses: z.record(hikooIdSchema, hikooIdSchema).optional(),
  recommendedMemberHarnesses: z.record(hikooIdSchema, hikooIdSchema).optional(),
  applyRecommendedPermissions: z.boolean().optional(),
});
const marketSecretaryApply = marketApplySchema.extend({
  initialLocalOptions: secretaryMarketLocalOptions.optional(), applyRecommendedGovernance: z.boolean().optional(),
});
const templateExtractInput = templateInput.extend({ workspaceId: hikooIdSchema, name: nonEmptyStringSchema.optional() });
const channelInput = z.object({ pluginId: nonEmptyStringSchema, accountId: hikooIdSchema.optional() });
const channelOwner = hikooIdSchema.nullable();
const channelSettings = channelInput.extend({
  label: z.string().trim().max(120).optional(), secretaryId: channelOwner.optional(), egressNodeId: hikooIdSchema.nullable().optional(),
});
const channelFields = z.record(z.string(), z.unknown());
const channelSaveInput = channelSettings.extend({
  enabled: z.boolean().optional(), fields: channelFields.optional(), secrets: z.record(z.string(), z.string().nullable()).optional(),
});
const chatListInput = workspaceInput.extend({
  afterSeq: z.number().int().nonnegative().optional(),
  beforeSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
const chatSteerInput = z.object({
  workspaceId: hikooIdSchema,
  memberId: hikooIdSchema,
  text: nonEmptyStringSchema,
  attachments: z.never().optional(),
});
function imageScopeInput<T extends z.ZodRawShape>(fields: T) {
  return z.discriminatedUnion('scope', [
    workspaceInput.extend({ ...fields, scope: z.literal('group') }).strict(),
    secretaryTargetInputSchema.extend({ ...fields, scope: z.literal('secretary') }).strict(),
    relayInputs.get.pick({ workspaceId: true, threadId: true }).extend({ ...fields, scope: z.literal('relay') }).strict(),
  ]);
}
const attachmentUploadInput = imageScopeInput(imageUploadInput.shape);
const attachmentReadInput = imageScopeInput(imageReadInput.shape);
type AttachmentTarget = z.infer<ReturnType<typeof imageScopeInput<{}>>>;
const chatResendInput = z.object({
  workspaceId: hikooIdSchema,
  to: hikooIdSchema,
  messageId: nonEmptyStringSchema,
  confirmUncertain: z.boolean().optional(),
});
const queuedChatInput = workspaceInput.extend({ messageId: nonEmptyStringSchema, to: hikooIdSchema.optional() }).strict();
const docReadInput = z.object({ workspaceId: hikooIdSchema, name: nonEmptyStringSchema });
const progressSetInput = z.strictObject({ workspaceId: hikooIdSchema, progress: progressPatchSchema });
const taskOverviewInput = z.strictObject({ workspaceIds: z.array(hikooIdSchema).optional() });
const idleDismissInput = z.object({ workspaceId: hikooIdSchema, escalatedId: nonEmptyStringSchema });
const hostMcpNameSchema = z.enum(Object.values(HOST_MCP_BY_SCOPE));
const hostMcpToolsInput = z.object({ name: hostMcpNameSchema });
const hostMcpCallInput = z.object({
  name: hostMcpNameSchema,
  tool: nonEmptyStringSchema,
  arguments: z.record(z.string(), z.unknown()),
});

function requireHostMcpScope(name: HostMcpName, c: RpcCallContext | undefined) {
  if (!c?.member || c.callerKind !== 'member' || c.member.ownerPluginId !== PLUGIN_ID) {
    throw forbidden(MEMBER_FORBIDDEN);
  }
  const { scope, hostMcpName } = c.member;
  if (!scope || !Object.hasOwn(HOST_MCP_BY_SCOPE, scope) || HOST_MCP_BY_SCOPE[scope] !== name ||
      (hostMcpName !== undefined && hostMcpName !== name)) throw forbidden('Host MCP scope mismatch.');
  return c.member;
}

function normalizeGroupSecretary(group: unknown) {
  if (group && typeof group === 'object' && 'secretaryId' in group && (group.secretaryId === '' || group.secretaryId === null)) {
    const { secretaryId: _unset, ...rest } = group;
    return rest;
  }
  return group;
}

async function groupActivity(root: string) {
  const paths = workspacePaths(root);
  const mtime = (file: string) => stat(file).then(value => value.mtimeMs, () => 0);
  const [{ progress }, eventsAt, groupAt] = await Promise.all([
    readProgress(root), mtime(paths.events), mtime(paths.group),
  ]);
  const latest = Math.max(eventsAt, groupAt, Date.parse(progress?.updatedAt ?? '') || 0);
  const lastActivityAt = latest ? new Date(latest).toISOString() : undefined;
  if (!progress) return { lastActivityAt };
  const { status, steps, updatedAt } = progress, blocked = steps.filter(step => step.status === 'blocked');
  const activeStepTitle = (steps.find(step => step.status === 'in_progress') ?? steps.find(step => step.status === 'queued'))?.title ?? progress.title;
  const blockedTitle = blocked[0]?.title ?? (status === 'blocked' ? progress.summary ?? progress.title : undefined);
  return { lastActivityAt, progress: {
    status, done: steps.filter(step => step.status === 'done').length, total: steps.length, blockedCount: blocked.length,
    activeStepTitle, ...(blockedTitle && { blockedTitle }), updatedAt,
  } };
}

export const createAsAiHasWrittenPlugin = (
  { historianMode, evaluationMode }: { historianMode?: HistorianFeatureMode; evaluationMode?: EvaluationFeatureMode } = {},
): PluginModule => definePlugin(PLUGIN_MANIFEST, (context, kit) => {
  let groupList: { result: ReturnType<GroupStore['list']>; expiresAt: number } | undefined;
  type Notice = Omit<NotificationUpsertInput, 'dedupKey' | 'category'>;
  const notify = (dedupKey: string, build?: () => Notice | undefined | Promise<Notice | undefined>) => {
    void kit.queue.run(`notifications:${dedupKey}`, async () => {
      const notice = await build?.();
      return notice
        ? context.host.callCapability('hikoo.core', 'notifications.upsert', { ...notice, dedupKey, category: 'system' })
        : context.host.callCapability('hikoo.core', 'notifications.resolve', { dedupKey });
    })
      .catch(error => context.logger.warn('Could not update the notification center.', { dedupKey, message: String(error) }));
  };
  const englishNotice = () => context.host.callCapability<Pick<UiPreferences, 'locale'>>('hikoo.core', 'secretary.delegate',
    { target: 'host', method: 'preferences.get' }, { pluginId: 'vortex.core' }).then(prefs => prefs?.locale === 'en', () => false);
  const store = new GroupStore(
    resolveHikooHome(context.homeDir),
    context.host,
    createStoreQueue(kit.queue),
    payload => {
      if (payload.groupChanged) {
        groupList = undefined;
        members.invalidateWorktrees(typeof payload.workspaceId === 'string' ? payload.workspaceId : undefined);
      }
      kit.events.emit('changed', payload);
    },
  );
  const noticeDisplayName = async (name: string, binding: { identity?: string; harness?: string }, fallback: string) => {
    if (!hasIdentityNamePlaceholder(name)) return name;
    const { resources } = await readCatalog(store.home, ['identity', 'harness']);
    return resolveIdentityNameTemplate(name, resolveMemberIdentityName(binding, resources), [fallback]);
  };
  const scheduledTasks: ScheduledTasksService = new ScheduledTasksService({
    async resolveFile(host) {
      if (host.kind === 'secretary') return await secretary.has(host.secretaryId)
        ? join(store.home, 'secretary', 'items', host.secretaryId, 'schedules.json') : undefined;
      const project = await store.workspaceGroup(host.workspaceId).catch(error => {
        if (isVortexError(error) && error.details?.code === 'WORKSPACE_NOT_FOUND') return undefined;
        throw error;
      });
      return project && join(workspacePaths(project.root).hikoo, 'schedules.json');
    },
    async listBootHosts() {
      const [configs, catalog] = await Promise.all([secretary.configs(), readCatalog(store.home, ['workspace'])]);
      const groups = await Promise.all(catalog.resources.flatMap(entry => entry.kind !== 'workspace' ? [] : [
        store.workspaceGroup(entry.id).then(project => project && isActiveGroup(project) ? entry.id : undefined).catch(() => undefined),
      ]));
      return [
        ...configs.filter(config => config.enabled && (config.identity || config.harness))
          .map(({ id }): ScheduledTaskHost => ({ kind: 'secretary', secretaryId: id })),
        ...groups.flatMap((workspaceId): ScheduledTaskHost[] => workspaceId ? [{ kind: 'group', workspaceId }] : []),
      ];
    },
    triggerSecretary: (id, task, isFlightActive) => secretary.deliverScheduledTask(id, task, isFlightActive),
    triggerGroup: (id, task, isFlightActive) => chat.deliverScheduledTask(id, task, isFlightActive),
    logger: context.logger,
  });
  const hasActiveSessions = async (workspaceId: string) => {
    const active = await members.call<unknown[]>('sessions.activeInWorkspace',
      { workspaceId, includePending: true });
    if (!Array.isArray(active)) throw failedPrecondition('未能确认工作区的活动会话。');
    return active.length > 0;
  };
  const reclaimWorkspaceServices = (workspaceId: string) => members.workspaceServices.reclaim(workspaceId);
  const pendingSelfStops = new Map<string, Promise<void>>();
  const runWorkspaceLifecycle = <T>(workspaceId: string, work: () => Promise<T>) => kit.queue.run('group-lifecycle:' + workspaceId, async () => {
    await pendingSelfStops.get(workspaceId);
    return work();
  });
  const stopAllWorkspaceMembers = async (workspaceId: string, { excludeMemberId, previous }: {
    excludeMemberId?: string; previous?: ProjectGroup;
  } = {}): Promise<GroupStopResult & { enumerationFailure?: { error: unknown } }> => {
    chat.cancelWorkspaceDeferredStarts(workspaceId);
    const { group } = await store.project(workspaceId);
    const roster = previous ? [...new Map([...previous.members, ...group.members].map(member => [member.id, member])).values()] : group.members;
    const memberNames = new Map(roster.map(member => [member.id, memberDisplayName(member)]));
    const stopped: string[] = [], failed: GroupStopResult['failed'] = [];
    const onFailure = (memberId: string, error: unknown) => {
      const message = safeFailureReason(error, '停用未能完成');
      members.markStopFailure(workspaceId, memberId, message);
      failed.push({ memberId, memberName: memberNames.get(memberId) ?? memberId, message });
    };
    let pendingStop: string | undefined;
    let enumerationFailure: { error: unknown } | undefined;
    try {
      await members.cancelWorkspaceAutoRecoveries(workspaceId);
      const targets = await members.stoppableMemberIds(workspaceId, { ...group, members: roster }, onFailure, error => {
        enumerationFailure = { error };
        context.logger.error('Could not enumerate all member sessions for stopping.', { workspaceId, message: String(error) });
      })
        .finally(() => members.cancelWorkspaceAutoRecoveries(workspaceId));
      for (const memberId of targets) {
        if (memberId === excludeMemberId) {
          pendingStop = memberId;
          continue;
        }
        try {
          if ((await delivery.stop({ workspaceId, memberId }, { knownSessionsOnly: Boolean(enumerationFailure) })).stopped) stopped.push(memberId);
        } catch (error) { onFailure(memberId, error); }
      }
    } finally {
      await reclaimWorkspaceServices(workspaceId);
    }
    const preserve = new Set(failed.map(row => row.memberId));
    if (pendingStop) preserve.add(pendingStop);
    if (!enumerationFailure) members.clearWorkspaceProblems(workspaceId, preserve);
    return { stopped, failed, ...(pendingStop && { pendingStop }), enumerationFailure };
  };
  const saveGroupAndStop = async <T extends { group: ProjectGroup }>(workspaceId: string,
    save: (onInactiveSaved: InactiveGroupSaved) => Promise<T>, { explicit, caller }: {
      explicit?: boolean; caller?: { memberId: string; afterReceipt: AfterGroupReceipt };
    } = {}): Promise<T & GroupStopResult> => {
    const stop = async (previous: ProjectGroup) => {
      const { enumerationFailure, ...result } = await stopAllWorkspaceMembers(workspaceId, { excludeMemberId: caller?.memberId, previous });
      if (caller && result.pendingStop) {
        const memberId = result.pendingStop;
        pendingSelfStops.set(workspaceId, new Promise<void>(resolve => caller.afterReceipt(async () => {
          try { await delivery.stop({ workspaceId, memberId }, { knownSessionsOnly: Boolean(enumerationFailure) }); }
          catch (error) {
            const message = safeFailureReason(error, '停用未能完成');
            members.markStopFailure(workspaceId, memberId, message);
            context.logger.error('Could not stop the group tool caller.', { workspaceId, memberId, message });
          } finally {
            pendingSelfStops.delete(workspaceId);
            resolve();
          }
        })));
      }
      return result;
    };
    let previousGroup: ProjectGroup | undefined;
    let savedGroup: ProjectGroup | undefined;
    let saved: T;
    try {
      saved = await save((previous, group) => {
        savedGroup = group;
        if (!explicit && previous.lifecycle === group.lifecycle) return;
        previousGroup = previous;
        chat.cancelWorkspaceDeferredStarts(workspaceId);
      });
      savedGroup = saved.group;
    } catch (error) {
      if (previousGroup) await stop(previousGroup).catch(stopError => {
        context.logger.error('Could not stop members after the lifecycle write.', { workspaceId, message: String(stopError) });
      });
      throw error;
    } finally {
      if (savedGroup) await chat.syncScheduledTasks(workspaceId, savedGroup.lifecycle === 'completed');
    }
    const stopped = previousGroup ? await stop(previousGroup) : { stopped: [], failed: [] };
    if (saved.group.lifecycle === 'completed') await chat.boundaryApprovals.closePending(workspaceId);
    return { ...saved, ...stopped };
  };
  const prepareWorkspaceArchive = async (workspaceId: string, stopActive = false, standaloneOnly = false) => {
    await pendingSelfStops.get(workspaceId);
    const { root } = await store.location(workspaceId);
    const project = await store.workspaceGroup(workspaceId);
    if (standaloneOnly && project) throw workspaceBoundToGroup(workspaceId);
    if (!stopActive) {
      await store.requireWorkspaceArchivable(workspaceId, root, hasActiveSessions);
      if (project?.group.members.some(member => members.isChanging(workspaceId, member.id)))
        throw failedPrecondition('工作区的成员会话正在变更，请先停止后再归档。', { code: 'WORKSPACE_ACTIVE_SESSIONS' });
    } else if (project) {
      await members.cancelWorkspaceAutoRecoveries(workspaceId);
      const ids = await members.stoppableMemberIds(workspaceId, project.group, (_, error) => { throw error; })
        .finally(() => members.cancelWorkspaceAutoRecoveries(workspaceId));
      for (const memberId of ids) await members.stop({ workspaceId, memberId }, { quotaFallback: true });
    }
    await relay.stopWorkspace(workspaceId, stopActive);
    if (project) await members.cancelWorkspaceDirectQueues(workspaceId, project.group.members.map(member => member.id));
    await store.requireWorkspaceArchivable(workspaceId, root, hasActiveSessions);
    await members.workspaceServices.reclaim(workspaceId, true);
  };
  const listPrefs: ListPrefsStore = new ListPrefsStore(store, context.dataDir, async (workspaceId, archived) => {
    groupList = undefined;
    if (!archived) await chat.syncScheduledTasks(workspaceId);
    await idleWatch.notifyActivity(workspaceId);
    await patrol.onGroupChanged(workspaceId);
    if (!archived) {
      delivery.kick(workspaceId);
      void fallback.reconcile(workspaceId);
    }
  }, hasActiveSessions, async (workspaceId, stopActive) => {
    try { await prepareWorkspaceArchive(workspaceId, stopActive); }
    catch (error) {
      if (!isVortexError(error) || error.details?.code !== 'WORKSPACE_NOT_FOUND') throw error;
      await members.workspaceServices.reclaim(workspaceId, true);
    }
  }, (items, save) => relay.archiveThreads(items, save));
  const cliGroups = new CliGroupsStore(store, context.dataDir, listPrefs);
  store.setArchiveSyncHandler(async (workspaceId, archived) => {
    await listPrefs.syncGroupArchived(workspaceId, archived, false);
  });
  store.setArchiveRuntimeHooks({
    beforeArchiveWrite: async workspaceId => { await chat.boundaryApprovals.closePending(workspaceId, { archiving: true }); },
    committed: workspaceId => {
      scheduledTasks.disarmHost({ kind: 'group', workspaceId });
      chat.cancelWorkspaceDeferredStarts(workspaceId);
      members.clearWorkspaceProblems(workspaceId, new Set());
    },
    released: workspaces => {
      chat.resumeDeferredLeadStarts(new Set(workspaces));
    },
  });
  const setListPrefs = (items: Parameters<ListPrefsStore['setMany']>[0]) => {
    const workspaces = new Set(items.filter(item => typeof item.archived === 'boolean' && item.key.startsWith('group:'))
      .map(item => item.key.slice('group:'.length)));
    let save = () => listPrefs.setMany(items);
    for (const workspaceId of [...workspaces].sort().reverse()) {
      const next = save;
      save = () => runWorkspaceLifecycle(workspaceId, next);
    }
    return save();
  };
  const listGroups = () => {
    if (groupList && groupList.expiresAt > performance.now()) return groupList.result;
    const result = store.list();
    const entry = groupList = { result, expiresAt: Infinity };
    void result.then(() => { entry.expiresAt = performance.now() + 500; }, () => {
      if (groupList === entry) groupList = undefined;
    });
    return result;
  };
  const setTemplateUserTags = (id: string, tags: string[]) =>
    context.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'template', id, tags });
  const removeResourceTags = (kind: 'template' | 'secretary', id: string) =>
    context.host.callCapability('hikoo.core', 'tags.remove', { kind, id }).catch(error =>
      context.logger.warn('Failed to clear private tags after deletion.', { kind, id, error: String(error) }));
  const forgetMarketReceipt = (type: 'group_template' | 'secretary_template', localId: string) =>
    context.host.callCapability(MARKET_CAPABILITY, 'market.adopted.forget', { type, localId }).catch(() => undefined);
  const templates = new GroupTemplates(store.home, setTemplateUserTags);
  const deleteTemplate = (id: string) => kit.queue.run('templates', async () => {
    const result = await templates.delete(id);
    await removeResourceTags('template', id);
    return result;
  });
  const liveTurns = new LiveTurnTracker();
  const askUser = new AskUserCoordinator(scope => {
    kit.events.emit('askUser.changed', { scope });
    if (scope.startsWith('relay:')) {
      const [, workspaceId, threadId] = scope.split(':');
      kit.events.emit('changed', { workspaceId, threadId, relayChanged: true });
    } else if (scope.startsWith('secretary:')) {
      kit.events.emit('changed', { workspaceId: '', secretaryChanged: true, secretaryId: scope.slice('secretary:'.length) });
    }
  });
  const resumeDeliveries = (recovery?: Parameters<DeliveryQueue['all']>[0]) => {
    void delivery.all(recovery).catch(error => context.logger.error('Could not resume queued deliveries.', { message: String(error) }));
  };
  const quota = new GatewayQuota(context.host, kit.events, () => {
    chat.resumeDeferredLeadStarts();
    resumeDeliveries();
  });
  const members: Members = new Members(store, context.host, PLUGIN_ID, liveTurns, quota, payload => kit.events.emit('direct.failed', payload), {
    busy: key => delivery.sending.has(key) || delivery.steering.has(key) || delivery.isInterrupting(key),
    rotating: (workspaceId, memberId) => delivery.isRotating(workspaceId, memberId),
    fallbackBeforeStart: (workspaceId, memberId, guards) => fallback.reconcile(workspaceId, memberId, 'start', guards),
    resetRuntimeFailures: (workspaceId, memberId) => fallback.resetRuntime(workspaceId, memberId),
    runtimeTurn: (workspaceId, memberId, turn) => delivery.reconcileRuntimeTurn(workspaceId, memberId, turn),
    onIdle: (workspaceId, memberId) => { void fallback.reconcile(workspaceId, memberId); },
    kick: (workspaceId, memberId) => delivery.kick(workspaceId, memberId),
  }, context.logger, context.dataDir || undefined, {
    onSessionProblem: (workspaceId, memberId, active) => notify(`system:written:session:member:${workspaceId}:${memberId}`, active ? async () => {
      const project = await store.workspaceGroup(workspaceId);
      const member = project?.group.members.find(row => row.id === memberId);
      if (!project || !member) return;
      const english = await englishNotice();
      const name = await noticeDisplayName(member.overrideName?.trim() || member.name, member, english ? 'Member' : '成员');
      return { severity: 'error', title: english ? 'Member session problem' : '成员会话异常',
        body: english ? `The session for “${name}” in “${project.group.name}” needs attention.` : `项目组「${project.group.name}」的成员「${name}」会话需要检查。`,
        actions: [{ kind: 'navigate', label: english ? 'Open group chat' : '查看群聊', payload: { pageId: 'written-chat', section: 'chat', workspaceId } }] };
    } : undefined),
  });
  const relay: RelayService = new RelayService(members, liveTurns, askUser, context.logger, ({ workspaceId, threadId }, catalogChanged) => {
    if (catalogChanged) groupList = undefined;
    kit.events.emit('changed', { workspaceId, threadId, relayChanged: true });
  }, quota, ref => listPrefs.read().then(({ archived }) => archived.includes(`relay:${ref.workspaceId}:${ref.threadId}`)));
  const externalMcp = new ExternalMcpService(store, listPrefs, members, quota, relay, askUser, kit.events);
  const historian = new HistorianService(store, context.logger, payload => kit.events.emit('changed', payload), historianMode);
  const evalDistiller = new EvalScenarioDistiller(store.home, context.host);
  const evaluationEnabled = isEvaluationFeatureEnabled(evaluationMode);
  const evaluationHandler = <TInput, TResult>(handler: RpcMethodSpec<TInput, TResult>['handler']) =>
    evaluationEnabled ? handler : () => {
      throw failedPrecondition('评测功能即将上线，当前暂未开放。', { code: EVALUATION_COMING_SOON_CODE });
    };
  const refreshHistorian = (refresh: () => Promise<void>) => {
    if (!isHistorianFeatureEnabled(historianMode)) return;
    void kit.queue.run('historian', refresh).catch(error =>
      context.logger.error('Could not schedule historian jobs.', { message: String(error) }));
  };
  kit.events.onTopic('opendata.changed', payload => {
    groupList = undefined;
    members.invalidateWorktrees();
    const data = payload as { kind?: string; resourceKind?: string } | undefined;
    const kind = data?.kind;
    if (!kind || kind === 'workspace') store.invalidateGroupBindings();
    if (kind === 'network-routing') kit.events.emit('channels.changed', {});
    if (kind === 'workspace') refreshHistorian(() => historian.syncSchedules());
    if (kind === 'user-tags' && data?.resourceKind === 'workspace') {
      kit.events.emit('changed', { workspaceId: '', groupChanged: true });
    }
  });
  kit.events.onTopic('hikoo.library-of-ai.changed', payload => {
    groupList = undefined;
    members.invalidateWorktrees();
    const data = payload as { workspaceId?: string; workspaceChanged?: boolean; tagsChanged?: boolean; archived?: boolean;
      groupSynced?: boolean; removed?: boolean; filesChanged?: boolean; servicesStopped?: boolean } | undefined;
    if (!data?.filesChanged || data.workspaceChanged || data.tagsChanged || data.archived !== undefined || data.groupSynced || data.removed)
      store.invalidateGroupBindings();
    if (!data) return;
    if (typeof data.workspaceId === 'string' && (data.removed === true || data.archived === true))
      chat.cancelWorkspaceDeferredStarts(data.workspaceId);
    if (typeof data.workspaceId === 'string') {
      const host = { kind: 'group', workspaceId: data.workspaceId } as const;
      if (data.removed || data.archived === true) scheduledTasks.disarmHost(host);
      else if (data.archived === false) void chat.syncScheduledTasks(data.workspaceId);
    }
    if (typeof data.workspaceId === 'string' && (data.removed === true || (data.archived === true && !data.servicesStopped)))
      void reclaimWorkspaceServices(data.workspaceId);
    if (typeof data.workspaceId === 'string' && data.removed === true) {
      const wsId = data.workspaceId;
      idleWatch.forget(wsId);
      patrol.forget(wsId);
      liveTurns.forgetGroup(wsId);
      members.forgetWorkspaceMetrics(wsId);
      store.changed(wsId, { groupChanged: true });
      void store.queue.run(wsId, () => secretary.discardWorkspaceApprovals(wsId))
        .catch(error => context.logger.error('Could not discard workspace approvals.', { workspaceId: wsId, message: String(error) }));
      void listPrefs.remove('group:' + wsId).then(() => store.changed(wsId, { listPrefsChanged: true }))
        .catch(error => context.logger.error('Could not remove workspace list preferences.', { workspaceId: wsId, message: String(error) }));
    } else if (typeof data.workspaceId === 'string' && typeof data.archived === 'boolean' && data.groupSynced) {
      const wsId = data.workspaceId;
      const archived = data.archived;
      void listPrefs.syncGroupArchived(wsId, archived, false)
        .then(async () => {
          const progressChanged = !archived && await store.queue.run(wsId, async () => {
            const project = await store.workspaceGroup(wsId);
            return project && isActiveGroup(project) ? reopenCompletedProgress(project.root) : false;
          });
          await idleWatch.notifyActivity(wsId);
          await patrol.onGroupChanged(wsId);
          if (!archived) delivery.kick(wsId);
          store.changed(wsId, { groupChanged: true, listPrefsChanged: true, ...(progressChanged && { progressChanged }) });
        })
        .catch(error => context.logger.error('Could not synchronize workspace archive change.', { workspaceId: wsId, message: String(error) }));
    } else if (data.workspaceChanged || data.tagsChanged || data.filesChanged) {
      store.changed(typeof data.workspaceId === 'string' ? data.workspaceId : '',
        { ...((data.workspaceChanged || data.tagsChanged) && { groupChanged: true }), ...(data.filesChanged && { filesChanged: true }) });
    }
  });
  const delivery: DeliveryQueue = new DeliveryQueue(store, members, context.logger, quota, {
    onMemberStopping: (workspaceId, memberId) => chat.cancelDeferredLeadStart(workspaceId, memberId),
    onMemberStopped: workspaceId => idleWatch.finishCompletedGroup(workspaceId),
    onFallbackCheck: (workspaceId, memberId, trigger) => fallback.reconcile(workspaceId, memberId, trigger),
    onRuntimeTurn: (workspaceId, memberId, turn, requeue) => fallback.runtimeTurn(workspaceId, memberId, turn, requeue),
    liveTurns,
  });
  const fallback = new MemberFallback(delivery, quota, kit.queue);
  const patrol = new PatrolCoordinator(store, delivery, context.logger);
  const idleWatch = new IdleWatcher(store, delivery, context.logger, {
    onUserAlert: (workspaceId, alert, scope) => notify(`system:written:idle:${workspaceId}${scope ? ':' + scope : ''}`, alert ? async () => {
      const stalled = scope?.startsWith('stalled:'), { secretaryId } = alert;
      const english = await englishNotice();
      const summary = (secretaryId || stalled) ? alert.summary : undefined;
      return { severity: 'warn', fingerprint: alert.escalatedId + (secretaryId ? ':secretary' : ''),
        title: english
          ? (secretaryId ? 'Secretary needs your attention' : stalled ? 'Member message delivery stalled' : 'Group is idle')
          : (secretaryId ? '秘书提醒您关注' : stalled ? '成员投递停滞' : '项目组超时空闲'),
        body: english
          ? (summary ? `“${alert.groupName}” — ${summary}` : `Group “${alert.groupName}” ${stalled ? 'has messages waiting to be delivered.' : 'is waiting for next steps.'}`)
          : (summary ? `「${alert.groupName}」：${summary}` : `「${alert.groupName}」${stalled ? '有成员的消息等待投递。' : '正在等待下一步安排。'}`),
        actions: [{ kind: 'navigate', label: english ? (secretaryId ? 'Open secretary' : 'Open group') : (secretaryId ? '查看秘书' : '查看项目组'),
          payload: { pageId: 'written-chat', section: 'chat', ...(secretaryId ? { secretaryId } : { workspaceId }) } }],
      };
    } : undefined),
    onEscalateToSecretary: info => secretary.prepareEscalation(info),
    wasPatrolDeliveredSince: (wsId, sinceMs) => patrol.wasPatrolDeliveredSince(wsId, sinceMs),
    onSnapshot: (snapshot, states, escalatedToL2) => patrol.onSnapshot(snapshot, states, escalatedToL2),
    onCompleted: async workspaceId => {
      await chat.boundaryApprovals.closePending(workspaceId);
      chat.cancelWorkspaceDeferredStarts(workspaceId);
      await chat.syncScheduledTasks(workspaceId, true);
      await reclaimWorkspaceServices(workspaceId);
      await patrol.onGroupChanged(workspaceId);
    },
  });
  const sessionRotator = new SessionAutoRotator(delivery, { onRotation: (workspaceId, memberId, messages) => {
    void idleWatch.notifyActivity(workspaceId, undefined, [memberId]);
    for (const message of messages) void patrol.onGroupMessage(workspaceId, message).catch(error =>
      context.logger.error('Could not update patrol after session rotation.', { workspaceId, message: String(error) }));
  } });
  delivery.setSessionRotator(sessionRotator);
  const chat = new Chat(
    store,
    delivery,
    PLUGIN_ID,
    idleWatch,
    (workspaceId, message, targetSecretaryId, via) => secretary.notifyGroupReply(workspaceId, message, targetSecretaryId, via),
    (wsId, message) => patrol.onGroupMessage(wsId, message),
    wsId => { void patrol.onGroupChanged(wsId); },
    (workspaceId, leadId, input) => secretary.proposeTeamPlan(workspaceId, leadId, input),
    group => secretary.listGroupSecretaries(group),
    liveTurns,
    fallback,
    (workspaceId, save, caller) => runWorkspaceLifecycle(workspaceId, () => saveGroupAndStop(workspaceId, save, { explicit: true, caller })),
    scheduledTasks,
  );
  const tasks = new Tasks(chat);
  const secretary: Secretary = new Secretary(chat, idleWatch, context.logger, liveTurns, tasks, templates, askUser,
    (secretaryId, text, replyTo, attachments) => attachments?.length
      ? channelBridge.sendSecretaryMessage(secretaryId, text, replyTo, attachments)
      : channelBridge.onSecretaryMessage(secretaryId, text, replyTo),
    (secretaryId, messageId, outcome) => channelBridge.onSecretaryFailure(secretaryId, messageId, outcome),
    configs => channelBridge.countBindingsBySecretary(configs), id => channelBridge.hasExplicitBindingsForSecretary(id),
    (id, configs, nextChiefId, registerRollback) => channelBridge.unbindSecretary(id, configs, nextChiefId, registerRollback), quota, historianMode, undefined,
    (secretaryId, active) => notify(`system:written:session:secretary:${secretaryId}`, active ? async () => {
      const config = (await secretary.configs()).find(row => row.id === secretaryId);
      if (!config) return;
      const english = await englishNotice(), fallback = english ? 'Secretary' : '秘书';
      const name = await noticeDisplayName(config.name?.trim() || fallback, config, fallback);
      return { severity: 'error', title: english ? 'Secretary session problem' : '秘书会话异常',
        body: english ? `The session for secretary “${name}” needs attention.` : `秘书「${name}」的会话需要检查。`,
        actions: [{ kind: 'navigate', label: english ? 'Open secretary' : '查看秘书', payload: { pageId: 'written-chat', section: 'chat', secretaryId } }] };
    } : undefined));
  const secretaryUsageStore = new SecretaryStore(store.home);
  const secretaryFallback = secretary.attachFallback(quota, kit.queue);
  quota.setChangeHandler(() => { fallback.quotaChanged(); secretaryFallback.quotaChanged(); });
  quota.setAlertHandler((snapshot, meta) => secretary.notifyQuotaAlert(snapshot, meta));
  const orgChart = new OrgChartService(store, context.host, workspaceId => store.changed(workspaceId, { orgChartChanged: true }),
    async id => {
      const config = (await secretary.configs()).find(item => item.id === id && item.enabled);
      if (config?.identity) return { identity: config.identity };
      if (config?.harness) return { harness: config.harness };
    });
  const onGroupCreated = async (workspaceId: string, chart?: unknown) => {
    const group = (await store.workspaceGroup(workspaceId))?.group;
    await secretary.groupBindingChanged(workspaceId, undefined, [group?.secretaryId, ...(group?.coSecretaryIds ?? [])], false);
    const chartSaved = !chart || await orgChart.seedFromTemplate(workspaceId, chart);
    void patrol.onGroupChanged(workspaceId);
    return chartSaved;
  };
  secretary.attachGroupCreated(onGroupCreated);
  const removeSecretary = ({ secretaryId, handoffToSecretaryId }: z.infer<typeof secretaryDeleteInputSchema>,
    options: { selfDelete?: SecretaryActionContext['afterReceipt']; archiveData?: boolean } = {}) =>
    secretary.delete(secretaryId, { handoffToSecretaryId, ...options,
      afterDelete: async () => {
        await removeResourceTags('secretary', secretaryId);
        await listPrefs.remove('secretary:' + secretaryId);
      },
    });
  const deleteSecretary = (input: z.infer<typeof secretaryDeleteInputSchema>, archiveData = false) =>
    kit.queue.run('secretary-config', () => removeSecretary(input, { archiveData }));
  const secretaryFallbackInput = secretaryTargetInputSchema.extend({ identityId: hikooIdSchema.optional() });
  const channelBridge: ChannelBridge = new ChannelBridge(context, kit.events, secretary, () => store.changed('', { secretaryChanged: true }));
  const requireSecretary = async (id: string) => {
    if (!(await secretary.has(id))) throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
  };
  const withChannelOwner = <T>(secretaryId: string | null | undefined, run: () => Promise<T>) =>
    secretaryId !== undefined ? store.queue.run(async () => {
      if (secretaryId !== null) await requireSecretary(secretaryId);
      return run();
    }) : run();
  const withChannelSettings = <T>(pluginId: string, secretaryId: string | null | undefined, run: () => Promise<T>) =>
    kit.queue.run('channel-settings:' + pluginId, () => withChannelOwner(secretaryId, run));
  const bindChannelSecretary = (pluginId: string, params: ChannelAccountBindSecretaryInput) =>
    channelBridge.callProvider<ChannelAccountBindSecretaryResponse>(pluginId, 'channel.account.bindSecretary', { ...params });

  const ownUi = <TInput, TResult>(
    spec: { input?: z.ZodType<TInput>; handler: (input: TInput, caller: RpcCallContext | undefined) => Promise<TResult> | TResult },
    queue?: 'templates' | 'secretary-config' | 'historian',
  ) => rpcMethod({ access: 'ownUi', forbiddenMessage: GROUP_FORBIDDEN, ...spec,
    handler: (input, caller) => queue ? kit.queue.run(queue, async () => spec.handler(input, caller)) : spec.handler(input, caller) });

  const library = <T = unknown>(method: string, input: Record<string, unknown>) =>
    context.host.callCapability<T>('workspaces', method, input, { pluginId: 'hikoo.library-of-ai' });
  const workspaceFiles = (method: 'list' | 'read' | 'write' | 'trash' | 'reveal') =>
    (input: Record<string, unknown>) => library('workspaces.files.' + method, input);

  const withImageScope = <T>(p: AttachmentTarget, run: (scope: AttachmentScope) => Promise<T>) => {
    if (p.scope === 'group') return store.queue.run(p.workspaceId, async () => run(groupImageScope((await store.project(p.workspaceId)).root)));
    if (p.scope === 'secretary') return store.queue.run(async () => run(await secretary.attachmentScope(p.secretaryId)));
    return relay.withAttachmentScope(p, run);
  };

  const saveTemplate = (input: z.infer<typeof templateSaveInput>, onOverwrite?: () => Error) =>
    templates.save({ ...input, group: normalizeGroupSecretary(input.group) }, { onOverwrite });

  const readReplacementTarget = async ({ kind, id }: z.output<typeof seatReplacementTarget>) => {
    if (kind === 'group-template') {
      const template = await templates.get(id);
      return { interactiveOnly: false as const, template, slots: template.members.map(member =>
        replacementSlot(member.id, member.overrideName ?? member.name, member)) };
    }
    const config = (await secretary.configs()).find(row => row.id === id);
    if (!config) throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
    return { interactiveOnly: true as const, config, slots: [replacementSlot('secretary', secretaryDisplayName(config), config)] };
  };

  const applySeatReplacements = (input: z.output<typeof applySeatReplacementsInput>) =>
    kit.queue.run(input.kind === 'group-template' ? 'templates' : 'secretary-config', async () => {
      const { id, resolutions, missingIdentityPolicy: policy } = input;
      const target = await readReplacementTarget(input), { slots, interactiveOnly } = target;
      const plan = await preflightIdentityResolutions(store.home, context.host, slots, resolutions, interactiveOnly);
      if (!plan.selected.length && policy === 'keep') return { ok: true, updatedBindings: {} };
      const inventory = await readFallbackInventory(store.home, context.host, interactiveOnly);
      const { bindings } = await executeIdentityResolutions(store.home, context.host, plan);
      const updates = new Map(slots.flatMap(slot => {
        const explicitBinding = bindings.get(slot.slotKey);
        if (!explicitBinding && policy === 'keep') return [];
        const resolved = resolveSeatChainImport({ slot, explicitBinding, inventory, policy, interactiveOnly,
          confirmed: Object.hasOwn(resolutions, slot.slotKey) });
        const { binding, identityHint, fallbackIdentities, fallbackIdentityHints } = resolved;
        const patch = { identity: binding?.identity, harness: binding?.harness, identityHint, fallbackIdentities, fallbackIdentityHints };
        const current = { identity: slot.missingIdentityId, harness: slot.harnessId, identityHint: slot.hint,
          fallbackIdentities: slot.fallbackIdentities, fallbackIdentityHints: slot.fallbackIdentityHints };
        return isDeepStrictEqual(current, patch) ? [] : [[slot.slotKey, { patch, binding }] as const];
      }));
      if (!updates.size) return { ok: true, updatedBindings: {} };
      if (target.interactiveOnly) {
        const { slotKey } = slots[0];
        const { patch, binding } = updates.get(slotKey)!;
        const saved = await secretary.configure(id, { ...patch, identity: patch.identity ?? null, harness: patch.harness ?? null,
          fallbackIdentities: patch.fallbackIdentities ?? [], fallbackIdentityHints: patch.fallbackIdentityHints ?? {},
          ...(!binding && { enabled: false }) }, { replaceIdentityHint: true });
        return { ok: true, updatedBindings: { [slotKey]: secretaryBinding(saved.config) ?? null } };
      }
      const { template } = target;
      const members = template.members.map(member => ({ ...member, ...updates.get(member.id)?.patch }));
      await templates.save({ id, description: template.description, group: { ...template, members } }, { replaceIdentityHints: true });
      return { ok: true, updatedBindings: Object.fromEntries([...updates].map(([key, { binding }]) => [key, binding ?? null])) };
    });
  const extractTemplate = async ({ workspaceId, name, ...input }: z.infer<typeof templateExtractInput>, onOverwrite?: () => Error) => {
    const { group } = await store.project(workspaceId);
    const chartResult = await orgChart.get(workspaceId).catch(() => undefined);
    const curatedChart = chartResult && chartResult.chart.source !== 'auto' ? chartResult.chart : undefined;
    return templates.save(
      {
        ...input,
        group: {
          specVersion: '1',
          ...extractPortableGroupTemplate(group),
          name: name ?? group.name,
          ...(curatedChart ? { orgChart: curatedChart } : {}),
        },
      },
      { onOverwrite },
    );
  };

  const updateGroupSettings = (p: z.infer<typeof groupsUpdateInput>, actor?: SecretaryActionContext) => runWorkspaceLifecycle(p.workspaceId, () => kit.queue.run('group-settings:' + p.workspaceId, async () => {
    let bindingChanges: string[] = [];
    const save = (onInactiveSaved: InactiveGroupSaved) => store.updateGroup(
      p.workspaceId,
      current => {
        const normalized = normalizeGroupSecretary(p.group);
        if (!actor) return normalized;
        const group = object(normalized, 'group');
        const secretaryId = Object.hasOwn(object(p.group, 'group'), 'secretaryId') ? group.secretaryId : current.secretaryId;
        if (actor.isChief) return { ...group, secretaryId };
        const { leadFullControl, leadMemberId } = current;
        const locked = { leadFullControl, leadMemberId };
        if (Object.entries(locked).some(([key, value]) => group[key] !== undefined && group[key] !== value))
          throw secretaryActionDenied('groups.update');
        return { ...group, ...locked, secretaryId };
      },
      async ({ snapshot, previous, group, newlyDisabled: disabledIds }) => {
        if (previous.secretaryId !== group.secretaryId || !isDeepStrictEqual(previous.coSecretaryIds ?? [], group.coSecretaryIds ?? [])) {
          await secretary.groupBindingChanged(snapshot.workspaceId, previous.secretaryId,
            [group.secretaryId, ...(previous.coSecretaryIds ?? []), ...(group.coSecretaryIds ?? [])], previous.secretaryId !== group.secretaryId);
        }
        for (const memberId of disabledIds) {
          await delivery.failQueuedForMember(snapshot, memberId, 'MEMBER_DISABLED');
        }
      },
      {
        validateSecretary: requireSecretary,
        onInactiveSaved,
        orgChart: p.orgChart,
        async stageBindings(project, group, catalog) {
          const { memberIds, rollback } = await members.stageBindingChanges(project, group, catalog);
          bindingChanges = memberIds;
          return rollback;
        },
        async authorize(previous, next) {
          if (!actor) return;
          const { isChief } = await secretary.activeGroupActor(actor.secretaryId);
          assertManagedGroup(actor.secretaryId, { group: previous }, isChief, 'groups.update');
          if (!isChief && (previous.leadFullControl !== next.leadFullControl || previous.leadMemberId !== next.leadMemberId ||
              previous.secretaryId !== next.secretaryId || (actor.secretaryId !== previous.secretaryId &&
              !isDeepStrictEqual(previous.coSecretaryIds ?? [], next.coSecretaryIds ?? []))))
            throw secretaryActionDenied('groups.update');
        },
      },
    );
    const { idleActivity, idleActivityMembers, newlyDisabled: _newlyDisabled, stopped, failed, ...result } = await saveGroupAndStop(p.workspaceId, save);
    if (idleActivity) await idleWatch.notifyActivity(result.workspaceId, undefined, idleActivityMembers);
    const stopTargets = [...new Set([
      ...result.removed,
      ...result.group.members.filter(m => m.disabled === true).map(m => m.id),
    ])];
    const stopFailures: { memberId: string; message: string }[] = failed.map(({ memberId, message }) => ({ memberId, message }));
    for (const memberId of stopTargets) {
      if (stopped.includes(memberId) || failed.some(row => row.memberId === memberId)) continue;
      try {
        await delivery.stop({ workspaceId: result.workspaceId, memberId }, { disabledOrRemovedOnly: true });
      } catch (error) {
        context.logger.error('Could not stop a removed or disabled member.', { memberId, message: String(error) });
        stopFailures.push({ memberId, message: safeFailureReason(error, '停用未能完成') });
      }
    }
    for (const memberId of bindingChanges) {
      try {
        await members.rebind(result.workspaceId, memberId);
        delivery.kick(result.workspaceId, memberId);
      } catch (error) {
        context.logger.error('Could not switch the member session binding.', { memberId, message: String(error) });
        stopFailures.push({ memberId, message: safeFailureReason(error, '切换会话未能完成') });
      }
    }
    void patrol.onGroupChanged(result.workspaceId);
    void fallback.reconcile(result.workspaceId);
    delivery.kick(result.workspaceId);
    if (stopFailures.length > 0) {
      throw failedPrecondition(
        `项目组配置已保存，但未能更新以下成员会话：${stopFailures.map(f => `${f.memberId}（${f.message}）`).join('、')}。请重新保存设置后重试。`,
        { code: 'MEMBER_STOP_FAILED', members: stopFailures },
      );
    }
    return result;
  }));

  const methods = kit.rpc({
    'groups.pinLegacyIdentityPermission': rpcMethod({
      capability: 'groups',
      access: caller => caller?.callerKind === 'host' && caller.callerId === 'vortex.core',
      input: z.strictObject({ identityId: hikooIdSchema }),
      handler: ({ identityId }) => secretary.pinLegacyIdentityPermission(identityId),
    }),
    'channelBridge.listTargets': rpcMethod({
      capability: 'channel.bridge',
      access: channelBridgeAccess, forbiddenMessage: CHANNEL_FORBIDDEN, handler: () => channelBridge.listTargets(),
    }),
    'channelBridge.inbound': rpcMethod({
      capability: 'channel.bridge',
      access: channelBridgeAccess, forbiddenMessage: CHANNEL_FORBIDDEN, input: channelBridgeInboundInputSchema,
      handler: (input, caller) => channelBridge.inbound(input, caller),
    }),
    'channels.list': ownUi({ handler: () => channelBridge.listChannels() }),
    'channels.get': ownUi({ input: channelInput, handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.config.get', params) }),
    'channels.save': ownUi({
      input: channelSaveInput,
      handler: ({ pluginId, ...params }) => withChannelSettings(pluginId, params.secretaryId, async () => {
        const saved = await channelBridge.callProvider<ChannelAccountItem>(pluginId, 'channel.config.save', params);
        const { secretaryId } = params;
        const accountId = params.accountId ?? saved?.accountId;
        try {
          if (secretaryId === undefined || saved?.secretaryId === secretaryId) return saved;
          const binding = await bindChannelSecretary(pluginId, { accountId, secretaryId });
          const confirmed = binding?.secretaryId === undefined
            ? await channelBridge.callProvider<ChannelAccountItem>(pluginId, 'channel.config.get', { accountId })
            : { ...saved, ...binding };
          if (confirmed?.secretaryId === secretaryId) return confirmed;
        } catch {
          // The account configuration is already saved, even if binding or readback fails.
        } finally {
          channelBridge.refresh(pluginId, accountId);
        }
        throw failedPrecondition('账号配置已保存但绑定秘书失败，请刷新后重试。', { pluginId, accountId });
      }),
    }),
    'channels.accounts.create': ownUi({
      input: channelSettings.extend({ enabled: z.boolean().optional() }),
      handler: ({ pluginId, ...params }) => withChannelOwner(params.secretaryId, () => channelBridge.callProvider(pluginId, 'channel.accounts.create', params)),
    }),
    'channels.accounts.delete': ownUi({
      input: channelInput.required({ accountId: true }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.accounts.delete', params),
    }),
    'channels.account.bindSecretary': ownUi({
      input: channelInput.extend({ secretaryId: channelOwner }),
      handler: ({ pluginId, ...params }) => withChannelSettings(pluginId, params.secretaryId, async () => {
        const result = await bindChannelSecretary(pluginId, params);
        channelBridge.refresh(pluginId, params.accountId);
        return result;
      }),
    }),
    'channels.secret.reveal': ownUi({
      input: channelInput.extend({ key: nonEmptyStringSchema }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.secret.reveal', params),
    }),
    'channels.auth.action': ownUi({
      input: channelInput.extend({ action: z.enum(['startQr', 'cancelQr', 'startCode', 'logout', 'test', 'webhookSync']), params: channelFields.optional() }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.auth.action', params),
    }),
    'channels.pairing.manage': ownUi({
      input: channelInput.extend({
        action: z.enum(['start', 'addSender', 'revoke']), senderId: z.string().optional(), label: z.string().optional(), privateChatId: z.string().optional(),
      }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.pairing.manage', params),
    }),
    'channels.bindings.set': ownUi({
      input: channelInput.extend({ bindings: z.array(channelBindingInputSchema) }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.bindings.set', params),
    }),
    'channels.bindings.upsert': ownUi({
      input: channelInput.extend({ binding: channelBindingInputSchema, previousExternalChatId: nonEmptyStringSchema.optional() }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.bindings.upsert', params),
    }),
    'channels.bindings.remove': ownUi({
      input: channelInput.extend({ externalChatId: nonEmptyStringSchema }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.bindings.remove', params),
    }),
    'channels.sendTest': ownUi({
      input: channelInput.extend({ externalChatId: nonEmptyStringSchema, text: z.string().optional() }),
      handler: ({ pluginId, ...params }) => channelBridge.callProvider(pluginId, 'channel.sendTest', params),
    }),
    'groups.list': ownUi({
      handler: async () => {
        const { projects, groups: rows, workspaces: rawWorkspaces, tagStore, ...result } = await listGroups();
        const relayIds = rawWorkspaces.filter(ws => ws.hasRelay).map(ws => ws.id);
        const versions = members.captureVersions();
        const [idleAlerts, summaries, adapters, relayThreads, prefs, memberSummaries, activities, terminalGroups] = await Promise.all([
          idleWatch.alerts(rows), secretary.list(rows, result.identities, tagStore), members.adapters().catch(() => []),
          relayIds.length ? relay.list({}, relayIds).catch(() => []) : Promise.resolve([]),
          listPrefs.read().catch(() => ({ pinned: [], archived: [], sectionOrder: [...LIST_PREFS_SECTION_IDS] })),
          members.call<SessionSummary[]>('harness.listSessions').catch(() => undefined)
            .then(sessions => members.summarizeGroups(projects, sessions, versions)),
          Promise.all(projects.map(async project => {
            const { workspaceId } = project;
            const [activity, approvals, completion] = await Promise.allSettled([
              groupActivity(project.root), chat.boundaryApprovals.list(workspaceId)
                .then(({ items }) => items.filter(row => row.status === 'pending' && !row.assignedSecretary).length),
              store.lastUserReplySeq(project),
            ]);
            const issues = [
              ...(activity.status === 'rejected' ? [{ workspaceId, message: '无法读取项目组动态。' }] : []),
              ...(approvals.status === 'rejected' ? [{ workspaceId, message: '无法读取项目组待审批申请。' }] : []),
              ...(completion.status === 'rejected' ? [{ workspaceId, message: '无法读取项目组消息完成游标。' }] : []),
            ];
            const summary = {
              ...(activity.status === 'fulfilled' && activity.value),
              ...(approvals.status === 'fulfilled' && { pendingBoundaryApprovals: approvals.value }),
              ...(completion.status === 'fulfilled' && completion.value > 0 && { lastCompletedSeq: completion.value }),
            };
            return { summary, issues };
          })),
          cliGroups.list().catch(() => []),
        ]);
        const archivedKeys = new Set(prefs.archived);
        const workspaces = rawWorkspaces.map(ws => ({
          ...ws,
          archived: resolveWorkspaceArchived(
            ws.workspaceArchived !== undefined ? { archived: ws.workspaceArchived } : undefined,
            ws.groupLifecycle,
            archivedKeys.has('group:' + ws.id),
          ),
        }));
        const groups = rows.map((row, index) => ({ ...row, ...memberSummaries.get(row.workspaceId), ...activities[index].summary }));
        const issues = [...result.issues, ...activities.flatMap(activity => activity.issues)];
        const adapterCapabilities = Object.fromEntries(adapters.map(adapter => {
          const { targetId, displayName, capabilities } = adapter;
          return [targetId, { displayName, nativeCommands: capabilities?.nativeCommands,
            mcp: capabilities?.mcp === true, skills: capabilities?.skills === true, dispatchOnly: capabilities?.dispatchOnly === true,
            openTui: capabilities?.openTui, tuiResume: capabilities?.tuiResume, openDesktop: capabilities?.openDesktop,
            openDesktopDirectory: capabilities?.openDesktopDirectory, modelOverride: capabilities?.modelOverride,
            reasoningEfforts: capabilities?.reasoningEfforts, contextWindowOverride: capabilities?.contextWindowOverride,
            permissionModes: capabilities?.permissionModes,
            supportedModelProtocols: capabilities?.supportedModelProtocols, quotaMode: capabilities?.quotaMode,
            supportsOfflineQuota: 'supportsOfflineQuota' in adapter && adapter.supportsOfflineQuota === true }];
        }));
        return { ...result, issues, workspaces, groups, idleAlerts, ...summaries, adapterCapabilities, relayThreads, listPrefs: prefs, cliGroups: terminalGroups };
      },
    }),
    'groups.identities.detail': ownUi({ handler: () => store.identityDetails() }),
    'cliGroups.list': ownUi({ handler: async () => ({ cliGroups: await cliGroups.list() }) }),
    'cliGroups.save': ownUi({ input: cliGroupSaveInput, handler: ({ group, requireExisting }) => cliGroups.save(group, requireExisting) }),
    'cliGroups.delete': ownUi({ input: cliGroupDeleteInput, handler: ({ groupId }) => cliGroups.delete(groupId) }),
    'cliGroups.inspectGitCwd': ownUi({ input: cliGroupInspectInput, handler: ({ cwd }) => cliGroups.inspectGitCwd(cwd) }),
    'cliGroups.createPaneWorktree': ownUi({ input: cliGroupWorktreeInput, handler: input => cliGroups.createPaneWorktree(input) }),
    'cliGroups.cleanupPaneWorktree': ownUi({ input: cliGroupCleanupWorktreeInput, handler: input => cliGroups.cleanupPaneWorktree(input) }),
    'workspaces.inspectTargets': rpcMethod({
      access: echoesOrOwnUi, capability: 'groups', forbiddenMessage: GROUP_FORBIDDEN,
      input: workspaceInspectTargetsSchema,
      handler: input => library<WorkspaceInspectTargetsResult>('workspaces.inspectTargets', input),
    }),
    'workspaces.quickCreate': rpcMethod({
      access: echoesOrOwnUi, capability: 'groups', forbiddenMessage: GROUP_FORBIDDEN,
      input: workspaceQuickCreateInput,
      handler: async p => {
        groupList = undefined;
        return store.quickCreateWorkspace(p);
      },
    }),
    'workspaceFiles.list': ownUi({ handler: workspaceFiles('list') }),
    'workspaceFiles.read': ownUi({ handler: workspaceFiles('read') }),
    'workspaceFiles.write': ownUi({ handler: workspaceFiles('write') }),
    'workspaceFiles.trash': ownUi({ handler: workspaceFiles('trash') }),
    'workspaceFiles.reveal': ownUi({ handler: workspaceFiles('reveal') }),
    'workspaceFiles.cleanupSummary': ownUi({
      input: workspaceInput.strict(),
      handler: async (input): Promise<WorkspaceCleanupSummary> => {
        const { workspaceId, totalBytes, totalBytesPartial, recommendedReclaimBytes, groupCompleted, archived,
          ownership = 'unknown', hikooManagedReclaimBytes = 0 } =
          await library<WorkspaceCleanupSummary>('workspaces.cleanup.inspect', input);
        return { workspaceId, totalBytes, totalBytesPartial, recommendedReclaimBytes, ownership, hikooManagedReclaimBytes, groupCompleted, archived };
      },
    }),
    'workspaces.setArchived': rpcMethod({
      access: { kind: 'plugin', allowPlugins: ['hikoo.library-of-ai', ECHOES_PLUGIN_ID], allowOwnUi: true },
      capability: 'groups', forbiddenMessage: GROUP_FORBIDDEN,
      input: workspaceSetArchivedInput,
      handler: ({ workspaceId, archived, stopActive }, caller) => runWorkspaceLifecycle(workspaceId, async () => {
        const standaloneOnly = caller?.callerKind === 'plugin' && caller.callerId === ECHOES_PLUGIN_ID;
        groupList = undefined;
        const result = await store.withArchiving(archived ? [workspaceId] : [], async () => {
          if (archived) await prepareWorkspaceArchive(workspaceId, stopActive, standaloneOnly);
          return store.setWorkspaceArchived(workspaceId, archived, { hasActiveSessions, standaloneOnly });
        });
        if (result.hasGroup) {
          if (!archived) await chat.syncScheduledTasks(workspaceId);
          await idleWatch.notifyActivity(workspaceId);
          await patrol.onGroupChanged(workspaceId);
          if (!archived) {
            delivery.kick(workspaceId);
            void fallback.reconcile(workspaceId);
          }
        }
        return result;
      }),
    }),
    'groups.get': ownUi({
      input: workspaceInput.extend({ includeWorktrees: z.boolean().default(true) }),
      handler: async ({ workspaceId, includeWorktrees }) => {
        const { group, root } = await store.project(workspaceId);
        return { group, workspaceId, rootPath: root,
          worktreesByMember: includeWorktrees ? await members.loadMemberWorktrees(workspaceId, root) : null };
      },
    }),
    'groups.usage.get': ownUi({
      input: workspaceInput.extend({ range: groupUsageRangeSchema.default('all') }),
      handler: ({ workspaceId, range }) => getGroupUsage(store, context.host, workspaceId, range),
    }),
    'usage.quotaAccounts': ownUi({
      handler: async () => {
        const result = await context.host.callCapability<HarnessAccountsListResult>(
          'hikoo.core', 'harnessAccounts.list', {},
        );
        return { accounts: result.accounts.map(({ id, targetId, label, enabled, lastAuthState, priority, quota }) =>
          ({ id, targetId, label, enabled, lastAuthState, ...(priority !== undefined && { priority }), ...(quota !== undefined && { quota }) })) };
      },
    }),
    'groups.historian.get': ownUi({
      input: workspaceInput,
      handler: ({ workspaceId }) => historian.groupGet(workspaceId),
    }),
    'groups.historian.run': ownUi({ input: historianInputs.run, handler: p => historian.groupRun(p) }),
    'historian.config.get': ownUi({ handler: () => historian.configGet() }),
    'historian.config.save': ownUi({ input: historianInputs.save, handler: p => historian.configSave(p) }, 'historian'),
    'historian.config.saveGlobal': ownUi({ input: historianInputs.saveGlobal, handler: p => historian.configSave({ scope: 'global', ...p }) }, 'historian'),
    'historian.config.saveWorkspace': ownUi({ input: historianInputs.saveWorkspace, handler: p => historian.configSave({ scope: 'workspace', ...p }) }, 'historian'),
    'historian.knowledge.list': ownUi({ input: historianInputs.listEntries, handler: p => historian.knowledgeList(p) }),
    'historian.knowledge.read': ownUi({ input: historianInputs.readEntry, handler: p => historian.knowledgeRead(p) }),
    'historian.knowledge.save': ownUi({ input: historianInputs.saveEntry, handler: p => historian.knowledgeSave(p) }),
    'historian.jobs.list': ownUi({ handler: () => historian.jobsList() }),
    'evalScenario.distill': ownUi({
      input: evaluationEnabled ? evalScenarioDistillInputSchema : undefined,
      handler: evaluationHandler(p => evalDistiller.distill(p)),
    }),
    'evalScenario.redact': ownUi({
      input: evaluationEnabled ? evalScenarioRedactInputSchema : undefined,
      handler: evaluationHandler(p => evalDistiller.redact(p)),
    }),
    'evalScenario.save': ownUi({
      input: evaluationEnabled ? evalScenarioSaveInputSchema : undefined,
      handler: evaluationHandler(p => evalDistiller.save(p)),
    }),
    'historian.jobs.get': ownUi({ input: historianInputs.job, handler: p => historian.jobsGet(p.jobId) }),
    'historian.jobs.start': ownUi({ input: historianInputs.jobsStart, handler: p => historian.jobsStart(p) }),
    'historian.jobs.cancel': ownUi({ input: historianInputs.job, handler: p => historian.jobsCancel(p.jobId) }),
    'historian.jobs.saveDraft': ownUi({ input: historianInputs.saveDraft, handler: p => historian.jobsSaveDraft(p) }),
    'historian.echoes.list': ownUi({
      input: historianInputs.echoesList,
      handler: p => callEchoes(context.host, 'echoes.list', p),
    }),
    'historian.jobs.enqueueEchoes': rpcMethod({
      capability: 'groups',
      access: { kind: 'plugin', allowPlugins: ['hikoo.echoes-of-ai'], allowOwnUi: true },
      input: historianInputs.enqueueEchoes, handler: p => historian.jobsEnqueueEchoes(p),
    }),
    'groups.create': ownUi({
      input: groupsCreateInput,
      handler: async p => {
        const created = await store.create({ ...p, group: normalizeGroupSecretary(p.group) }, requireSecretary);
        const templateOrgChart = p.orgChart ?? (
          p.group && typeof p.group === 'object' && !Array.isArray(p.group)
            ? (p.group as Record<string, unknown>).orgChart
            : undefined
        );
        await onGroupCreated(created.workspaceId, templateOrgChart);
        const task = await tasks.assignInitialTask(created, p.initialTask);
        const started = await tasks.startNewGroupMembers(created.workspaceId, p.startMode);
        return { ...created, createdGroup: true, ...task, ...started };
      },
    }),
    'groups.update': ownUi({ input: groupsUpdateInput, handler: p => updateGroupSettings(p) }),
    'groups.boundaryApprovals.list': ownUi({ input: workspaceInput, handler: p => chat.boundaryApprovals.list(p.workspaceId) }),
    'groups.boundaryApprovals.decide': ownUi({
      input: boundaryApprovalDecideInput,
      handler: p => chat.boundaryApprovals.decide(p, { kind: 'user' }),
    }),
    'groups.delete': ownUi({
      input: workspaceInput,
      handler: async ({ workspaceId }) => {
        chat.cancelWorkspaceDeferredStarts(workspaceId);
        const result = await store.delete(workspaceId, async memberIds => {
          for (const memberId of memberIds) await delivery.stop({ workspaceId, memberId });
        }, async group => {
          await reclaimWorkspaceServices(workspaceId);
          patrol.forget(workspaceId);
          liveTurns.forgetGroup(workspaceId);
          members.forgetWorkspaceMetrics(workspaceId);
          await secretary.groupBindingChanged(workspaceId, group.secretaryId, group.coSecretaryIds);
          await secretary.discardWorkspaceApprovals(workspaceId);
          await chat.boundaryApprovals.discardWorkspace(workspaceId);
          groupList = undefined;
        });
        idleWatch.forget(workspaceId);
        scheduledTasks.disarmHost({ kind: 'group', workspaceId });
        await listPrefs.remove('group:' + workspaceId);
        return result;
      },
    }),
    'orgChart.get': ownUi({ input: workspaceInput, handler: ({ workspaceId }) => orgChart.get(workspaceId) }),
    'orgChart.save': ownUi({
      input: workspaceInput.extend({ chart: z.unknown(), baseUpdatedAt: z.string().optional() }),
      handler: ({ workspaceId, chart, baseUpdatedAt }) => orgChart.save(workspaceId, chart, baseUpdatedAt),
    }),
    'orgChart.reset': ownUi({ input: workspaceInput, handler: ({ workspaceId }) => orgChart.reset(workspaceId) }),
    'orgChart.generate': ownUi({
      input: workspaceInput.extend(orgChartGenerateInput.shape),
      handler: ({ workspaceId, ...selection }) => orgChart.generate(workspaceId, selection),
    }),
    'templates.list': ownUi({ handler: () => templates.list() }),
    'identities.inspectPendingSeats': ownUi({
      input: seatReplacementTarget, handler: async input => {
        const { slots, interactiveOnly } = await readReplacementTarget(input);
        return inspectSeatIdentityChains(store.home, context.host, slots, interactiveOnly);
      },
    }),
    'identities.applySeatReplacements': ownUi({ input: applySeatReplacementsInput, handler: applySeatReplacements }),
    'templates.save': ownUi({
      input: templateSaveInput, handler: p => saveTemplate(p),
    }, 'templates'),
    'market.templates.exists': rpcMethod({
      capability: 'groups', access: marketAccess, input: marketIds,
      handler: async ({ ids }) => ({ exists: Object.fromEntries(await Promise.all([...new Set(ids)].map(async id =>
        [id, await templates.has(id)] as const))) }),
    }),
    'market.templates.export': rpcMethod({
      capability: 'groups', access: marketAccess, input: marketIdSchema, handler: ({ id }) => templates.marketExport(id),
    }),
    'market.templates.apply': rpcMethod({
      capability: 'groups', access: marketWriteAccess, input: marketTemplateApply,
      handler: p => kit.queue.run('templates', () => templates.marketApply(p)),
    }),
    'market.templates.delete': rpcMethod({
      capability: 'groups', access: marketWriteAccess, input: marketIdSchema, handler: ({ id }) => deleteTemplate(id),
    }),
    'market.secretaries.inspect': rpcMethod({ capability: 'groups', access: marketAccess, input: marketIdSchema, handler: ({ id }) => secretary.marketInspect(id) }),
    'market.secretaries.exists': rpcMethod({
      capability: 'groups', access: marketAccess, input: marketIds, handler: ({ ids }) => secretary.marketExists(ids),
    }),
    'market.secretaries.export': rpcMethod({
      capability: 'groups', access: marketAccess, input: marketIdSchema, handler: ({ id }) => secretary.marketExport(id),
    }),
    'market.secretaries.apply': rpcMethod({
      capability: 'groups', access: marketWriteAccess, input: marketSecretaryApply,
      handler: p => kit.queue.run('secretary-config', () => secretary.marketApply(p)),
    }),
    'market.secretaries.delete': rpcMethod({
      capability: 'groups', access: marketWriteAccess, input: marketIdSchema,
      handler: ({ id }) => deleteSecretary({ secretaryId: id }, true),
    }),
    'evaluation.groups.inspect': rpcMethod({
      capability: 'groups', access: marketAccess,
      input: evaluationEnabled ? z.strictObject({ workspaceId: hikooIdSchema }) : undefined,
      handler: evaluationHandler(async ({ workspaceId }) => {
        try {
          const { group } = await store.project(workspaceId);
          const document = extractPortableGroupTemplate(group);
          return { workspaceId, revision: configDigest(document), document };
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || (isVortexError(error) && error.code === 'NOT_FOUND')) return null;
          throw error;
        }
      }),
    }),
    'evaluation.localSubjects.list': rpcMethod({
      capability: 'groups', access: marketAccess,
      handler: evaluationHandler(async () => {
        const [secConfigs, { projects }] = await Promise.all([
          secretary.configs(),
          listGroups(),
        ]);
        const resources = secConfigs.some(cfg => cfg.name?.includes('{identity}'))
          ? (await readCatalog(store.home, ['identity', 'harness']).catch(() => undefined))?.resources
          : undefined;
        return {
          secretaries: secConfigs.map(cfg => ({
            id: cfg.id,
            name: cfg.name?.trim()
              ? secretaryDisplayName(cfg, resources ? resolveMemberIdentityName(cfg, resources) : undefined)
              : cfg.id,
            ...(cfg.bio?.trim() ? { summary: cfg.bio.trim() } : {}),
            enabled: cfg.enabled,
          })),
          groups: projects.map(({ workspaceId, group }) => ({
            id: workspaceId,
            name: group.name || workspaceId,
            memberCount: group.members.filter(m => m.disabled !== true).length,
            leadMemberId: group.leadMemberId,
            ...(group.lifecycle ? { lifecycle: group.lifecycle } : {}),
          })),
        };
      }),
    }),
    'templates.setUserTags': ownUi({
      input: templateTarget.extend({ tags: labelValues }), handler: ({ id, tags }) => templates.setUserTags(id, tags),
    }, 'templates'),
    'templates.extract': ownUi({ input: templateExtractInput, handler: p => extractTemplate(p) }, 'templates'),
    'templates.delete': ownUi({
      input: templateTarget, handler: async ({ id }) => {
        const result = await deleteTemplate(id);
        await forgetMarketReceipt('group_template', id);
        return result;
      },
    }),
    'chat.list': ownUi({ input: chatListInput, handler: (p, caller) => chat.list(p, caller?.callerKind !== 'host') }),
    'chat.send': ownUi({ handler: p => chat.send(p) }),
    'attachments.upload': ownUi({ input: attachmentUploadInput, handler: p => {
      const { mimeType, dataBase64, width, height, name } = p;
      return withImageScope(p, scope => uploadImage(scope, { mimeType, dataBase64, width, height, name }));
    } }),
    'attachments.read': ownUi({ input: attachmentReadInput, handler: p => withImageScope(p, scope => readImage(scope, p.id)) }),
    'chat.steer': ownUi({ input: chatSteerInput, handler: p => chat.steer(p) }),
    'chat.resend': ownUi({ input: chatResendInput, handler: p => chat.resend(p) }),
    'chat.promoteQueued': ownUi({ input: queuedChatInput, handler: p => chat.promoteQueued(p) }),
    'chat.cancelQueued': ownUi({ input: queuedChatInput, handler: p => chat.cancelQueued(p) }),
    'members.start': ownUi({
      input: memberInput,
      handler: async ({ workspaceId, memberId }) => {
        const { group } = await store.project(workspaceId);
        if (!group.members.some(member => member.id === memberId)) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
        await idleWatch.notifyActivity(workspaceId, undefined, [memberId]);
        chat.cancelDeferredLeadStart(workspaceId, memberId);
        const opened = await members.start({ workspaceId, memberId });
        delivery.kick(workspaceId);
        return opened;
      },
    }),
    'members.stop': ownUi({
      input: memberInput,
      handler: async ({ workspaceId, memberId }) => {
        const stopped = await delivery.stop({ workspaceId, memberId });
        await idleWatch.notifyActivity(workspaceId, undefined, [memberId]);
        return stopped;
      },
    }),
    'members.setDisabled': ownUi({
      input: memberSetDisabledInput,
      handler: ({ workspaceId, memberId, disabled }) => chat.setMemberDisabled(workspaceId, memberId, disabled),
    }),
    'members.interrupt': ownUi({ input: memberInput, handler: p => members.interrupt(p) }),
    'members.recover': ownUi({
      input: memberInput.extend({ action: z.enum(['reload-mcp', 'reopen-desktop']), confirmed: z.boolean().optional() }),
      handler: p => members.recover(p),
    }),
    'members.restart': ownUi({ input: memberRestartInput, handler: p => chat.restart(p) }),
    'members.status': ownUi({ input: workspaceInput, handler: p => members.status(p) }),
    'members.fallback.apply': ownUi({ input: fallbackApplyInput, handler: p => fallback.act(p, 'apply') }),
    'members.fallback.restore': ownUi({ input: memberInput, handler: p => fallback.act(p, 'restore') }),
    'members.quota.refresh': ownUi({
      input: workspaceInput.extend({ memberId: hikooIdSchema.optional(), auto: z.boolean().optional() }),
      handler: async ({ workspaceId, memberId, auto }) => {
        const [project, catalog] = await Promise.all([store.project(workspaceId), readCatalog(store.home, ['identity', 'harness'])]);
        const targets = project.group.members.filter(member => memberId === undefined ? member.disabled !== true : member.id === memberId);
        if (memberId !== undefined && !targets.length) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
        const states = await members.liveStatuses(project, targets);
        const scopes = await Promise.all(targets.flatMap((member, index) => [
          quota.resolveRefreshScopes(memberRef(member), catalog, states[index].session, auto),
          ...(member.fallbackOrigin ? [quota.resolveRefreshScopes(member.fallbackOrigin, catalog, undefined, auto)] : []),
        ]));
        return quota.refreshScopes(scopes.flat(), { auto });
      },
    }),
    'members.context': ownUi({ input: memberContextInputSchema, handler: p => readMemberContextView({ store, members, liveTurns }, p) }),
    'members.directSend': ownUi({ input: memberInput.extend({ text: nonEmptyStringSchema, commandMode: z.enum(['confirm', 'text']).optional() }),
      handler: p => members.directSend(p) }),
    'members.openTerminal': ownUi({ input: memberInput.extend({ mode: terminalMode }), handler: p => members.openTerminal(p) }),
    'members.enterTui': ownUi({ input: memberInput.extend({ recordId: nonEmptyStringSchema.optional(), interruptIfRunning }), handler: p => members.enterTui(p) }),
    'members.exitTui': ownUi({ input: memberInput, handler: p => members.exitTui(p) }),
    'members.openDesktop': ownUi({ input: memberInput, handler: p => members.openDesktop(p) }),
    'docs.list': ownUi({ input: workspaceInput, handler: async ({ workspaceId }) => { const { root, group } = await store.project(workspaceId); return listDocs(root, group); } }),
    'docs.read': ownUi({ input: docReadInput, handler: async ({ workspaceId, name }) => { const { root, group } = await store.project(workspaceId); return readDoc(root, group, name); } }),
    'localFile.read': ownUi({ input: localFileReadInput, handler: ({ path }) => readLocalFile(path) }),
    'progress.get': ownUi({ input: workspaceInput, handler: async ({ workspaceId }) => { const { root } = await store.project(workspaceId); return readProgress(root); } }),
    'progress.set': ownUi({
      input: progressSetInput,
      handler: async ({ workspaceId, progress }) => {
        const saved = await store.queue.run(workspaceId, async () => {
          const { root } = await store.project(workspaceId);
          return writeProgressPatch(root, progress, 'user');
        });
        if (saved.status === 'completed') {
          await chat.boundaryApprovals.closePending(workspaceId);
          await idleWatch.finishCompletedGroup(workspaceId);
        }
        await idleWatch.notifyActivity(workspaceId);
        store.changed(workspaceId, { progressChanged: true });
        return { progress: saved };
      },
    }),
    'progress.clear': ownUi({
      input: workspaceInput,
      handler: async ({ workspaceId }) => {
        const { cleared } = await store.queue.run(workspaceId, async () => {
          const { root } = await store.project(workspaceId);
          return clearProgress(root);
        });
        if (cleared) {
          await idleWatch.notifyActivity(workspaceId);
          store.changed(workspaceId, { progressChanged: true });
        }
        return { cleared };
      },
    }),
    'tasks.assign': ownUi({ input: taskAssignSchema, handler: p => tasks.assign(p) }),
    'tasks.reassign': ownUi({ input: taskReassignSchema, handler: p => tasks.reassign(p) }),
    'tasks.setStatus': ownUi({ input: taskSetStatusSchema, handler: p => tasks.setStatus(p) }),
    'tasks.overview': ownUi({ input: taskOverviewInput, handler: ({ workspaceIds }) => tasks.overview(workspaceIds) }),
    'idle.dismiss': ownUi({ input: idleDismissInput, handler: p => idleWatch.dismiss(p) }),
    'secretary.list': ownUi({ handler: () => secretary.list() }),
    'secretary.get': ownUi({
      input: secretaryGetInputSchema,
      handler: p => p.beforeSeq === undefined ? secretary.get(p.secretaryId, p.limit) : secretary.getPage(p.secretaryId, p.limit, p.beforeSeq),
    }),
    'secretary.usage.get': ownUi({
      input: secretaryTargetInputSchema.extend({ range: groupUsageRangeSchema.default('all'), includeCurrentSession: z.boolean().default(true) }),
      handler: ({ secretaryId, range, includeCurrentSession }) => getSecretaryUsage(secretaryUsageStore, context.host, secretaryId, range, includeCurrentSession),
    }),
    'secretary.create': ownUi({ input: secretaryCreateInputSchema, handler: p => secretary.create(p) }, 'secretary-config'),
    'secretary.configure': ownUi({ input: secretaryConfigureInputSchema, handler: ({ secretaryId, ...settings }) => secretary.configure(secretaryId, settings) }, 'secretary-config'),
    'secretary.fallback.apply': ownUi({
      input: secretaryFallbackInput, handler: p => secretaryFallback.act(p, 'apply'),
    }),
    'secretary.fallback.restore': ownUi({ input: secretaryTargetInputSchema, handler: p => secretaryFallback.act(p, 'restore') }),
    'secretary.setChief': ownUi({ input: secretaryTargetInputSchema, handler: ({ secretaryId }) => secretary.setChief(secretaryId) }, 'secretary-config'),
    'secretary.delete': ownUi({
      input: secretaryDeleteInputSchema,
      handler: async p => {
        const result = await deleteSecretary(p);
        await forgetMarketReceipt('secretary_template', p.secretaryId);
        return result;
      },
    }),
    'secretary.setUserTags': ownUi({
      input: secretarySetUserTagsInput, handler: ({ secretaryId, tags }) => secretary.setUserTags(secretaryId, tags),
    }, 'secretary-config'),
    'secretary.setGroups': ownUi({
      input: secretarySetGroupsInputSchema, handler: ({ secretaryId, ...bindings }) => secretary.setGroups(secretaryId, bindings),
    }, 'secretary-config'),
    'secretary.chat.send': ownUi({ input: secretarySendInputSchema,
      handler: p => secretary.send(p.secretaryId, p.text ?? '', p.quotes, p.attachments, undefined, p.commandMode, p.busyMode) }),
    'secretary.chat.promoteQueued': ownUi({
      input: z.strictObject({ id: hikooIdSchema, messageId: nonEmptyStringSchema }),
      handler: p => secretary.promoteQueued(p.id, p.messageId),
    }),
    'secretary.chat.cancelQueued': ownUi({
      input: z.strictObject({ id: hikooIdSchema, messageId: nonEmptyStringSchema }),
      handler: p => secretary.cancelQueued(p.id, p.messageId),
    }),
    'secretary.openDesktop': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.openDesktop(p.secretaryId) }),
    'secretary.session.start': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.start(p.secretaryId) }),
    'secretary.session.stop': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.stop(p.secretaryId) }),
    'secretary.session.interrupt': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.interrupt(p.secretaryId) }),
    'secretary.session.reset': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.reset(p.secretaryId) }),
    'secretary.session.rotate': ownUi({
      input: secretaryRotateInputSchema, handler: ({ secretaryId, focus }) => secretary.rotate(secretaryId, focus),
    }),
    'secretary.nativeSessions.list': ownUi({
      input: secretaryTargetInputSchema.extend({ limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(128).optional() }).strict(),
      handler: ({ secretaryId, limit, cursor }) => secretary.nativeCandidates(secretaryId, limit, cursor),
    }),
    'secretary.session.attach': ownUi({ input: secretaryAttachInputSchema, handler: p => secretary.attach(p.secretaryId, p.nativeSessionId, p.cwd) }),
    'secretary.session.detach': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.detach(p.secretaryId) }),
    'secretary.openTerminal': ownUi({ input: secretaryTargetInputSchema.extend({ mode: terminalMode }), handler: p => secretary.openTerminal(p.secretaryId, p.mode) }),
    'secretary.enterTui': ownUi({ input: secretaryTargetInputSchema.extend({ interruptIfRunning }), handler: p => secretary.enterTui(p.secretaryId, p.interruptIfRunning) }),
    'secretary.exitTui': ownUi({ input: secretaryTargetInputSchema, handler: p => secretary.exitTui(p.secretaryId) }),
    'secretary.approvals.approve': ownUi({ input: secretaryDecideInputSchema, handler: p => secretary.decide(p.secretaryId, p.id, true, p.text) }),
    'secretary.approvals.reject': ownUi({ input: secretaryDecideInputSchema, handler: p => secretary.decide(p.secretaryId, p.id, false, p.text) }),
    'relay.list': ownUi({ input: relayInputs.list, handler: p => relay.list(p) }),
    'relay.create': ownUi({ input: relayInputs.create, handler: p => relay.create(p) }),
    'relay.get': ownUi({ input: relayInputs.get, handler: p => relay.get(p) }),
    'relay.nativeCommands': ownUi({ input: relayInputs.nativeCommands, handler: p => relay.nativeCommands(p) }),
    'relay.updatePolicy': ownUi({ input: relayInputs.updatePolicy, handler: p => relay.updatePolicy(p) }),
    'relay.delete': ownUi({
      input: relayInputs.delete,
      handler: async p => {
        const result = await relay.delete(p);
        await listPrefs.remove('relay:' + p.workspaceId + ':' + p.threadId);
        return result;
      },
    }),
    'relay.send': ownUi({ input: relayInputs.send, handler: p => relay.send(p) }),
    'relay.enterTui': ownUi({ input: relayInputs.enterTui, handler: p => relay.enterTui(p) }),
    'relay.exitTui': ownUi({ input: relayInputs.exitTui, handler: p => relay.exitTui(p) }),
    'relay.openDesktop': ownUi({ input: relayInputs.openDesktop, handler: p => relay.openDesktop(p) }),
    'relay.stop': ownUi({ input: relayInputs.stop, handler: p => relay.stop(p) }),
    'relay.promoteQueued': ownUi({ input: relayInputs.promoteQueued, handler: p => relay.promoteQueued(p) }),
    'relay.cancelQueued': ownUi({ input: relayInputs.cancelQueued, handler: p => relay.cancelQueued(p) }),
    'relay.importHandoff': rpcMethod({
      capability: 'groups',
      access: echoesOrOwnUi,
      input: relayInputs.importHandoff, handler: p => relay.importHandoff(p),
    }),
    'externalMcp.tools': rpcMethod({
      access: externalMcpCaller, capability: 'groups', input: externalMcpInputs.tools,
      handler: () => externalMcp.tools(),
    }),
    'externalMcp.call': rpcMethod({
      access: externalMcpCaller, capability: 'groups', input: externalMcpInputs.call,
      handler: (p, caller) => externalMcp.call(p, caller!),
    }),
    'externalMcp.cancel': rpcMethod({
      access: externalMcpCaller, capability: 'groups', input: externalMcpInputs.cancel,
      handler: ({ requestId }, caller) => externalMcp.cancel(requestId, caller!),
    }),
    'hostMcp.catalog': rpcMethod({
      capability: 'groups',
      access: caller => caller?.callerKind === 'host' ||
        (caller?.callerKind === 'plugin' && isOfficialPluginId(caller.callerId)),
      forbiddenMessage: 'Host MCP catalog requires the host or an official plugin.',
      handler: () => hostMcpCatalog,
    }),
    'hostMcp.builtin.list': ownUi({ handler: () => builtinMcpList(hostMcpCatalog) }),
    'askUser.list': ownUi({ input: askUserInputs.list, handler: p => askUser.list(p) }),
    'askUser.answer': ownUi({ input: askUserInputs.answer, handler: p => askUser.answer(p) }),
    'askUser.cancel': ownUi({ input: askUserInputs.cancel, handler: p => askUser.cancel(p) }),
    'hostMcp.tools': rpcMethod({
      access: 'member',
      forbiddenMessage: MEMBER_FORBIDDEN,
      input: hostMcpToolsInput,
      handler: async ({ name }, c) => {
        const binding = requireHostMcpScope(name, c);
        if (binding.scope === 'secretary') return secretary.tools(binding.recordId);
        if (binding.scope === 'relay') return { tools: RELAY_TOOLS };
        const { snapshot: { group }, memberId } = await chat.member(c);
        return { tools: memberId === group.leadMemberId ? GROUP_TOOLS : GROUP_TOOLS.filter(tool => tool.name !== 'list_identities') };
      },
    }),
    'hostMcp.call': rpcMethod({
      access: 'member',
      forbiddenMessage: MEMBER_FORBIDDEN,
      input: hostMcpCallInput,
      handler: async ({ name, tool, arguments: args }, c) => {
        const binding = requireHostMcpScope(name, c);
        const afterReceipt: (() => Promise<void>)[] = [];
        try {
          const result = binding.scope === 'secretary' ? await secretary.tool(tool, args as Document, binding.recordId)
            : binding.scope === 'relay' ? await relay.tool(tool, args, binding.recordId) : await chat.tool(tool, args, c, cleanup => afterReceipt.push(cleanup));
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } finally {
          // Let the tool response propagate before closing the session that requested the stop.
          for (const cleanup of afterReceipt) setImmediate(cleanup).unref();
        }
      },
    }),
    'listPrefs.set': ownUi({ input: listPrefsSetInput, handler: p => setListPrefs([p]) }),
    'listPrefs.setMany': ownUi({ input: listPrefsSetManyInput, handler: ({ items }) => setListPrefs(items) }),
    'listPrefs.setSectionOrder': ownUi({ input: listPrefsSetSectionOrderInput, handler: ({ sectionOrder }) => listPrefs.setSectionOrder(sectionOrder) }),
    'listPrefs.archiveCompleted': ownUi({
      input: z.strictObject({}),
      handler: () => listPrefs.archiveCompleted(),
    }),
    'groups.setLifecycle': ownUi({
      input: workspaceInput.extend({ lifecycle: z.enum(['active', 'paused', 'completed']) }),
      handler: ({ workspaceId, lifecycle }) => runWorkspaceLifecycle(workspaceId, async () => {
        const { group, stopped, failed } = await saveGroupAndStop(workspaceId, onInactiveSaved =>
          store.updateGroup(workspaceId, current => ({ ...current, lifecycle }), undefined, { onInactiveSaved, resumeProgressBy: 'user' }), { explicit: true });
        await idleWatch.notifyActivity(workspaceId);
        await patrol.onGroupChanged(workspaceId);
        if (lifecycle === 'active') {
          delivery.kick(workspaceId);
          void fallback.reconcile(workspaceId);
        }
        return { workspaceId, lifecycle, group, stopped, failed };
      }),
    }),
    'members.stopAll': ownUi({
      input: workspaceInput,
      handler: ({ workspaceId }) => runWorkspaceLifecycle(workspaceId, async () => {
        const { stopped, failed, enumerationFailure } = await stopAllWorkspaceMembers(workspaceId);
        if (!stopped.length) await idleWatch.finishCompletedGroup(workspaceId);
        await idleWatch.notifyActivity(workspaceId);
        if (enumerationFailure) throw enumerationFailure.error;
        return { workspaceId, stopped, failed };
      }),
    }),
  });

  const alwaysBlockedSecretaryMethods = new Set(['channels.secret.reveal', 'secretary.chat.send']);
  const managedActionGroups = async ({ secretaryId, isChief, idleScopeWorkspaceId, patrol }: SecretaryActionContext) => {
    const { groups } = await store.listGroupRows();
    return groups.filter(group => (!idleScopeWorkspaceId || group.workspaceId === idleScopeWorkspaceId) &&
      (patrol ? group.secretaryId === secretaryId : isChief || hasGroupSecretary(group, secretaryId)));
  };
  secretary.attachLocalActionCaller(async (action, params, actor) => {
    const { domain, method } = action, { secretaryId, author } = actor;
    const crossSecretaryAction = method === 'secretary.dispatch' || method === 'secretary.chat.list';
    if (alwaysBlockedSecretaryMethods.has(method) || method.startsWith('secretary.approvals.') ||
        method.startsWith('hostMcp.') || method.startsWith('externalMcp.') || method.startsWith('askUser.') ||
        (!crossSecretaryAction && !Object.hasOwn(methods, method))) throw secretaryActionDenied(method);
    if (!actor.isChief && (action.scope === 'chief' || method.startsWith('secretary.') && !isSecretaryDirectoryMethod(method)))
      throw chiefSecretaryRequired(action.action);
    if (crossSecretaryAction) {
      const authorize = async () => {
        const { config, isChief } = await secretary.activeGroupActor(secretaryId);
        if (!isChief) throw chiefSecretaryRequired(action.action);
        requireSecretaryPermission(config, 'selfAndPreferences');
        assertCurrentActionApproval(config, action, actor.approvalId);
      };
      if (method === 'secretary.dispatch') {
        const input = parseWithSchema(secretaryDispatchInputSchema, params, method);
        assertSecretaryDispatchTarget(secretaryId, input.secretaryId);
        return secretary.dispatch(input, { secretaryId, secretaryName: author.name }, authorize);
      }
      const input = parseWithSchema(secretaryChatListInputSchema, params, method);
      assertSecretaryDispatchTarget(secretaryId, input.secretaryId);
      await authorize();
      return secretary.readDispatchChat(input);
    }
    if (method === 'secretary.configure' || method === 'secretary.delete' || method === 'secretary.setChief' ||
        method === 'secretary.create' || method === 'secretary.setUserTags' || method === 'secretary.setGroups') {
      let deletedSecretaryId: string | undefined;
      const result = await kit.queue.run('secretary-config', async () => {
        const { config, isChief } = await secretary.activeGroupActor(secretaryId);
        if (!isChief) throw chiefSecretaryRequired(action.action);
        assertCurrentActionApproval(config, action, actor.approvalId);
        if (method === 'secretary.create') return secretary.create(parseWithSchema(secretaryCreateInputSchema, params, method), actor.idleScopeWorkspaceId);
        if (method === 'secretary.setChief') return secretary.setChief(parseWithSchema(secretaryTargetInputSchema, params, method).secretaryId);
        if (method === 'secretary.setUserTags') {
          const { secretaryId: targetId, tags } = parseWithSchema(secretarySetUserTagsInput, params, method);
          return secretary.setUserTags(targetId, tags);
        }
        if (method === 'secretary.setGroups') {
          const { secretaryId: targetId, ...bindings } = parseWithSchema(secretarySetGroupsInputSchema, { ...params,
            secretaryId: params.secretaryId === undefined ? secretaryId : params.secretaryId }, method);
          return secretary.setGroups(targetId, bindings, actor.idleScopeWorkspaceId);
        }
        if (method === 'secretary.delete') {
          const input = parseWithSchema(secretaryDeleteInputSchema, params, method);
          const removed = await removeSecretary(input, { selfDelete: input.secretaryId === secretaryId ? actor.afterReceipt : undefined });
          deletedSecretaryId = input.secretaryId;
          return removed;
        }
        const { secretaryId: targetId, ...settings } = parseWithSchema(secretaryConfigureInputSchema, params, method);
        return secretary.configure(targetId, settings, {
          actor: 'chief', idleScopeWorkspaceId: actor.idleScopeWorkspaceId, deferStop: targetId === secretaryId ? actor.afterReceipt : undefined,
        });
      });
      if (deletedSecretaryId) await forgetMarketReceipt('secretary_template', deletedSecretaryId);
      return result;
    }
    if (method.startsWith('secretary.') && !(await secretary.activeGroupActor(secretaryId)).isChief) {
      if (method === 'secretary.list') return { secretaries: await secretary.directory() };
      if (method === 'secretary.get') {
        const { secretaryId: target } = parseWithSchema(secretaryGetInputSchema, params, method);
        return (await secretary.directory(target))[0];
      }
      throw chiefSecretaryRequired(action.action);
    }
    if (params.secretaryId === secretaryId) {
      const options = { deferStop: actor.afterReceipt };
      if (method === 'secretary.session.stop') return secretary.stop(secretaryId, options);
      if (method === 'secretary.session.reset') return secretary.reset(secretaryId, options);
      if (method === 'secretary.session.detach') return secretary.detach(secretaryId, options);
      if (method === 'secretary.session.rotate' && actor.approvalId) {
        const { focus } = parseWithSchema(secretaryRotateInputSchema, params, method);
        return secretary.rotate(secretaryId, focus, actor.approvalId);
      }
      if (actor.approvalId && (method === 'secretary.fallback.apply' || method === 'secretary.fallback.restore')) {
        const apply = method === 'secretary.fallback.apply';
        const input = parseWithSchema(apply ? secretaryFallbackInput : secretaryTargetInputSchema, params, method);
        return secretaryFallback.act(input, apply ? 'apply' : 'restore', actor.approvalId);
      }
      if (method === 'secretary.session.attach' && secretary.isTurnInFlight(secretaryId)) {
        throw busy('不能在当前活跃回合中直接为自己绑定原生会话，请改由用户操作或在其他会话执行。');
      }
    }
    if (method === 'chat.send') {
      const workspaceId = id(params.workspaceId), content = text(params.text, 'text');
      const message = await store.queue.run(workspaceId, async () => {
        const project = (await assertActionWorkspace(store, action, params, actor))!;
        const mentions = chat.mentions(params.mentions, project);
        if (!mentions.length) mentions.push(project.group.leadMemberId);
        return chat.sendAsSecretary(await store.history(project), author, content, mentions, randomUUID());
      });
      await idleWatch.notifyActivity(workspaceId, message);
      return { messageId: message.id, seq: message.seq };
    }
    if (method === 'groups.update') {
      const input = parseWithSchema(groupsUpdateInput, params, method);
      assertIdleScope(actor.idleScopeWorkspaceId, input.workspaceId);
      return updateGroupSettings(input, actor);
    }
    if (method === 'groups.boundaryApprovals.decide') {
      const input = parseWithSchema(boundaryApprovalDecideInput, params, method);
      assertIdleScope(actor.idleScopeWorkspaceId, input.workspaceId);
      return chat.boundaryApprovals.decide(input, { kind: 'secretary', secretaryId, secretaryName: author.name }, async (record, project) => {
        const { config, isChief } = await secretary.activeGroupActor(secretaryId);
        assertManagedGroup(secretaryId, project, isChief, action.action, actor.patrol);
        requireSecretaryPermission(config, 'groupOperations');
        if (boundaryGrantsTouchSandbox(record.grants)) requireSecretaryPermission(config, 'workspaceAndRepos');
      if (record.status === 'pending') assertCurrentActionApproval(config, action, actor.approvalId);
      });
    }
    if (method === 'members.fallback.apply' || method === 'members.fallback.restore') {
      const input = parseWithSchema(fallbackApplyInput, params, method);
      assertIdleScope(actor.idleScopeWorkspaceId, input.workspaceId);
      return fallback.act(input, method === 'members.fallback.apply' ? 'apply' : 'restore', async group => {
        const { isChief } = await secretary.activeGroupActor(actor.secretaryId);
        assertManagedGroup(actor.secretaryId, { group }, isChief, method, actor.patrol);
      });
    }
    await assertActionWorkspace(store, action, params, actor);
    if (method === 'members.restart') {
      const input = parseWithSchema(memberRestartInput, params, method);
      return chat.restart(input, undefined, {
        secretaryAuthor: author,
        beforeExecute: latest => {
          assertManagedGroup(secretaryId, latest, actor.isChief, action.action, actor.patrol);
          requireGroupActionMember(latest, input.memberId);
        },
      });
    }
    if (method === 'chat.steer') {
      return chat.steer(parseWithSchema(chatSteerInput, params, method), author);
    }
    const taskActor: TaskActor = { kind: 'secretary', author };
    if (method === 'tasks.assign') return tasks.assign(parseWithSchema(taskAssignSchema, params, method), taskActor);
    if (method === 'tasks.reassign') return tasks.reassign(parseWithSchema(taskReassignSchema, params, method), taskActor);
    if (method === 'tasks.setStatus') return tasks.setStatus(parseWithSchema(taskSetStatusSchema, params, method), taskActor);
    if (!actor.isChief && (method === 'templates.save' || method === 'templates.extract')) {
      const onOverwrite = () => chiefSecretaryRequired(action.action);
      return kit.queue.run('templates', () => method === 'templates.save'
        ? saveTemplate(parseWithSchema(templateSaveInput, params, method), onOverwrite)
        : extractTemplate(parseWithSchema(templateExtractInput, params, method), onOverwrite));
    }
    if (!actor.isChief && ['historian.config.get', 'historian.config.saveWorkspace', 'historian.knowledge.list',
      'historian.knowledge.read', 'historian.jobs.list'].includes(method)) {
      const workspaceIds = new Set((await managedActionGroups(actor)).map(group => group.workspaceId));
      if (method === 'historian.config.get') return historian.configGet(workspaceIds);
      if (method === 'historian.config.saveWorkspace')
        return kit.queue.run('historian', () => historian.configSave({ scope: 'workspace', ...parseWithSchema(historianInputs.saveWorkspace, params, method) }, workspaceIds));
      if (method === 'historian.knowledge.read')
        return historian.knowledgeRead(parseWithSchema(historianInputs.readEntry, params, method), workspaceIds);
      if (method === 'historian.knowledge.list')
        return historian.knowledgeList(parseWithSchema(historianInputs.listEntries, params, method), workspaceIds);
      return historian.jobsList(workspaceIds);
    }
    if (!actor.isChief && ['historian.jobs.get', 'historian.jobs.cancel', 'historian.jobs.saveDraft'].includes(method)) {
      const { jobId } = parseWithSchema(historianInputs.job, { jobId: params.jobId }, method);
      const { workspaceId } = historian.jobsGet(jobId);
      if (!workspaceId) throw chiefSecretaryRequired(action.action);
      await assertActionWorkspace(store, action, { workspaceId }, actor);
    }
    if (domain === 'groupOperations') {
      if (method === 'groups.list') {
        return listSecretaryGroups(store, idleWatch, actor);
      }
      if (method === 'tasks.overview') {
        const { workspaceIds } = parseWithSchema(taskOverviewInput, params, method);
        if (workspaceIds?.length === 0) return { groups: [] };
        const requested = workspaceIds && new Set(workspaceIds);
        const groups = await managedActionGroups(actor);
        return tasks.overview(groups.filter(group => !requested || requested.has(group.workspaceId)).map(group => group.workspaceId));
      }
      if (method === 'relay.list' && params.workspaceId === undefined && actor.idleScopeWorkspaceId) {
        const input = parseWithSchema(relayInputs.list, params, method);
        return relay.list(input, (await managedActionGroups(actor)).map(group => group.workspaceId));
      }
    }
    return methods[method](params, { callerKind: 'host', callerId: 'secretary-action' });
  });

  kit.events.onTopic('harness.session.event', payload => {
    const data = payload as { sessionId?: string; event?: HarnessTurnEvent } | undefined;
    if (!data) return;
    const { sessionId, event } = data;
    if (sessionId && event?.type === 'turn-completed') {
      const completed = liveTurns.completeGroupTurn(sessionId, event.result);
      if (completed && members.isCurrentSession(completed.workspaceId, completed.notice.memberId, sessionId)) {
        const { workspaceId, notice } = completed;
        void store.queue.run(workspaceId, async () => {
          const project = await store.workspaceGroup(workspaceId);
          if (store.isDeleting(workspaceId) || !project?.group.members.some(row => row.id === notice.memberId && row.disabled !== true)) return;
          const afterSeq = await store.lastMessageSeq(project);
          if (liveTurns.addNotice(workspaceId, { ...notice, afterSeq })) store.changed(workspaceId, { chatChanged: true });
        }).catch(error => context.logger.error('Could not record the unreported turn for display.', { workspaceId, message: String(error) }));
      }
    }
    liveTurns.onSessionEvent(data);
    patrol.onSessionEvent(data);
    members.onSessionEvent(data);
    secretary.onSessionEvent(data);
    relay.onSessionEvent(data);
    if (sessionId && event?.type === 'notice' && event.code === 'STEER_ACCEPTED' && event.messageId)
      void delivery.onSteerAccepted(sessionId, event.messageId).catch(error =>
        context.logger.error('Could not confirm group steering receipt.', { sessionId, message: String(error) }));
    if (event?.type === 'turn-completed' && !event.result.error && data.sessionId) sessionRotator.onTurnCompleted(data.sessionId);
    if (event?.type === 'turn-completed' || event?.type === 'turn-failed') {
      resumeDeliveries(data.sessionId ? { sessionId: data.sessionId, event } : undefined);
    } else if (event?.type === 'session-closed') {
      resumeDeliveries();
    }
  });
  kit.events.onTopic(TERMINAL_TUI_EXITED_EVENT, payload => {
    const event = payload as TerminalTuiExitedEvent | undefined;
    if (!event?.terminalId || !event.meta) return;
    void Promise.all([members.onTerminalExit(event), secretary.onTerminalExit(event), relay.onTerminalExit(event)]).catch(error =>
      context.logger.error('Could not hand back the TUI session.', { message: String(error) }));
  });
  void relay.recoverInterruptedThreads().catch(error =>
    context.logger.error('Could not reconcile interrupted relay threads.', { message: String(error) }));
  void quota.syncAll().then(() => resumeDeliveries());
  void secretary.bootAutoStart().catch(error => context.logger.error('Could not start secretaries.', { message: String(error) }))
    .then(() => scheduledTasks.bootstrap()).catch(error => context.logger.error('Could not restore scheduled tasks.', { message: String(error) }));
  refreshHistorian(() => historian.start());

  kit.onDispose(() => { sessionRotator.close(); });
  kit.onDispose(() => { patrol.close(); });
  kit.onDispose(() => scheduledTasks.dispose());
  kit.onDispose(() => historian.dispose());
  kit.onDispose(() => { idleWatch.close(); });
  kit.onDispose(() => { secretaryFallback.close(); });
  kit.onDispose(() => secretary.dispose());
  kit.onDispose(() => members.dispose());
  kit.onDispose(() => relay.dispose());
  kit.onDispose(() => { delivery.close(); });
  kit.onDispose(() => liveTurns.dispose());
  kit.onDispose(() => channelBridge.dispose());
  kit.onDispose(() => quota.dispose());
  kit.onDispose(() => fallback.close());
  kit.onDispose(() => askUser.dispose());
  kit.onDispose(() => externalMcp.dispose());

  return { methods };
});

export const asAiHasWrittenPlugin = createAsAiHasWrittenPlugin();
export default asAiHasWrittenPlugin;
