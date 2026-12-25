import { randomUUID } from 'node:crypto';
import { failedPrecondition, forbidden, invalidArgument, isValidHikooId, isVortexError, notFound, type HistorianFeatureMode } from '@hikoo-core/ai-law-contracts';
import { object, readCatalog } from '@hikoo-core/ai-scroll-spec';
import { parseWithSchema } from '@hikoo-core/ai-tide-core';
import { boundaryApprovalAlreadyDecided, boundaryApprovalDecideInput, boundaryGrantsTouchSandbox } from './boundary-approvals.js';
import type { Chat } from './chat.js';
import { parseSecretaryTool, secretaryMemorySchema, type SecretaryToolCall, type SecretaryToolInput } from './contract.js';
import { callEchoesReadMemberContext, callEchoesSearchWorkspace } from './context.js';
import { readPreviousContext, searchPreviousContext } from './secretary-context.js';
import { listDocs, readDoc } from './docs.js';
import { safeFailureReason } from './delivery-errors.js';
import type { IdleWatcher } from './idle-watch.js';
import { clearProgress, previewProgressUpdate, readProgress, updateProgress, type ProgressDocument } from './progress.js';
import { memberDisplayName, memberRef, messageMemberIds, pendingBatch, resolveMemberIdentityName, SECRETARY_ID, type Message } from './rules.js';
import { quotaWarning, scopedQuota } from './quota.js';
import {
  actionParams, assertActionWorkspace, assertCurrentActionApproval, assertIdleScope, assertManagedGroup, executeSecretaryAction, governedActionDraft,
  listSecretaryActions, marketInstallApproval, needsActionApproval, redactSecretaryAction, requireCreateGroupWorkspaceAccess,
  requireGroupActionMember, requireSecretaryAction,
  type SecretaryAction, type SecretaryActionContext, type SecretaryActionServices,
} from './secretary-actions.js';
import { appendTeamSummary, applySetupApproval, approvedWorkspaceLocation, listSetupResources, needsPlannedWorkspaceRoot,
  plannedWorkspaceUnavailable, planNewWorkspace, prepareCreateGroup, setupResultText } from './secretary-h5.js';
import { chiefSecretaryRequired, requireSecretaryPermission, resolveSecretaryPermissions } from './secretary-permissions.js';
import {
  escalationChannelNotice, resolveApprovalMode, resolveSecretaryAuthor, secretaryDisplayName, SecretaryStore, type ApprovalDraft, type SecretaryApproval, type SecretaryChatEntry, type SecretaryConfig,
  type SecretaryItemStore, type SecretaryMessage, type SecretaryProfile,
} from './secretary-store.js';
import { hasGroupSecretary, id, text as requiredText, type Project } from './store.js';
import type { Tasks } from './tasks.js';
import type { GroupTemplates } from './templates.js';
import type { RestartIntentHandle } from './secretary-turns.js';
import type { ScheduledTasksService } from './scheduled-tasks.js';

export interface SecretaryToolsDeps {
  readonly chat: Chat;
  readonly idleWatch: IdleWatcher;
  readonly templates: GroupTemplates;
  readonly tasks: Tasks;
  readonly item: SecretaryItemStore;
  readonly scheduledTasks?: ScheduledTasksService;
  readonly historianMode?: HistorianFeatureMode;
  readonly requireToolSession: (recordId: string) => Promise<SecretaryProfile>;
  readonly isDisposed: () => boolean;
  readonly runningEscalation: () => SecretaryMessage['escalation'];
  readonly runningPatrol: () => boolean;
  readonly beginIntentionalRestart?: () => RestartIntentHandle | undefined;
  readonly ephemeralActionParams: Map<string, Record<string, unknown>>;
  readonly actions: SecretaryActionServices;
  readonly append: (entry: SecretaryChatEntry) => Promise<SecretaryMessage>;
  readonly changed: () => void;
  readonly onApprovalSettled: () => void;
  readonly enqueueApprovalFollowUp?: (receipt: SecretaryMessage, prompt: string) => Promise<void>;
  readonly askQuestion: (recordId: string, input: SecretaryToolInput<'ask_user'>) => Promise<unknown>;
  readonly onGroupCreated?: (workspaceId: string, orgChart?: unknown) => Promise<boolean>;
  readonly sendAttachment?: (recordId: string, input: SecretaryToolInput<'send_attachment'>) => Promise<unknown>;
  readonly notifyChannel?: (text: string) => void;
}

export async function listSecretaryGroups(store: Chat['store'], idleWatch: IdleWatcher,
  { secretaryId, isChief, idleScopeWorkspaceId, patrol }: Pick<SecretaryActionContext, 'secretaryId' | 'isChief' | 'idleScopeWorkspaceId' | 'patrol'>) {
  const { groups } = await store.listGroupRows();
  const managed = groups.filter(group => (!idleScopeWorkspaceId || idleScopeWorkspaceId === group.workspaceId) &&
    (patrol ? group.secretaryId === secretaryId : isChief || hasGroupSecretary(group, secretaryId)));
  const idleAlerts = await idleWatch.alerts(managed);
  const configured = await Promise.all(managed.map(async ({ rootPath, ...group }) => ({
    ...group, managed: true as const, memberCount: group.members,
    progress: (await readProgress(rootPath)).progress, idleAlert: idleAlerts.find(alert => alert.workspaceId === group.workspaceId),
  })));
  if (patrol || idleScopeWorkspaceId || isChief) return { groups: configured, idleAlerts };
  const [contacts, catalog] = await Promise.all([
    new SecretaryStore(store.home).readConfigs(), readCatalog(store.home, ['identity', 'harness']),
  ]);
  const names = new Map(contacts.map(config => [config.id, secretaryDisplayName(config, resolveMemberIdentityName(config, catalog.resources))]));
  const managedIds = new Set(managed.map(group => group.workspaceId));
  const others = groups.filter(group => !managedIds.has(group.workspaceId))
    .map(({ workspaceId, name, lifecycle = 'active', secretaryId, coSecretaryIds = [] }) =>
      ({ workspaceId, name, lifecycle, managed: false as const, secretaryId, secretaryName: secretaryId && names.get(secretaryId), coSecretaryIds }));
  return { groups: [...configured, ...others], idleAlerts };
}

async function groupContext(deps: SecretaryToolsDeps, workspaceId: string, limit: number, isChief: boolean) {
  const { store, delivery } = deps.chat;
  const snapshot = assertManagedGroup(deps.item.id, await store.snapshot(workspaceId), isChief, 'read_group_context', deps.runningPatrol());
  const { root, group, events, cursors } = snapshot;
  const [statuses, progress, docs, alerts, catalog] = await Promise.all([
    delivery.members.liveStatuses(snapshot).catch(() =>
      group.members.map(m => ({
        memberId: m.id, session: undefined, status: { state: 'unknown' as const, reason: '无法获取实时状态' },
      }))),
    readProgress(root), listDocs(root, group),
    deps.idleWatch.alerts([{ workspaceId, name: group.name, rootPath: root }]),
    delivery.quota && readCatalog(store.home, ['identity', 'harness', 'gateway']).catch(() => undefined),
  ]);
  const unreadCc = hasGroupSecretary(group, deps.item.id) ? await store.queue.run(workspaceId, async () => {
    if (deps.isDisposed()) return [];
    const current = await store.workspaceGroup(workspaceId);
    if (!current || !hasGroupSecretary(current.group, deps.item.id)) return [];
    const copies = await deps.item.unreadCc(workspaceId, events);
    const lastCopy = copies.at(-1);
    if (lastCopy && !deps.isDisposed()) await deps.item.advanceCcCursors({ [workspaceId]: lastCopy.seq });
    return copies;
  }) : [];
  return {
    workspaceId, group, members: (await Promise.all(statuses.map(async ({ memberId, status, session }) => {
      const member = group.members.find(m => m.id === memberId);
      const queued = pendingBatch(events, memberId, cursors[memberId] ?? 0).pending.length;
      const snapshot = catalog && member && !member.disabled && delivery.quota
        ? (await scopedQuota(delivery.quota, memberRef(member), catalog, session)).snapshot : undefined;
      const warning = quotaWarning(snapshot, status.state === 'running' || queued > 0);
      return { memberId, state: status.state, disabled: member?.disabled === true, queued,
        ...(status.reason && { reason: status.reason }), ...(warning && { quota: warning }) };
    }))),
    progress: progress.progress, docs, messages: events.filter(event => event.type === 'message').slice(-limit),
    idleAlert: alerts[0], unreadCc,
  };
}

async function prepareRestart(deps: SecretaryToolsDeps, input: SecretaryToolInput<'prepare_restart'>, recordId: string) {
  const { handoffNote, resumeWorkspaces: rawWorkspaces, restartNow } = input;
  const resumeWorkspaces = rawWorkspaces ? [...new Set(rawWorkspaces)] : undefined;
  const { store } = deps.chat;
  const { autonomous, restartIntent } = await store.queue.run(async () => {
    const { config, isChief } = await deps.requireToolSession(recordId);
    if (restartNow === true && !isChief) throw chiefSecretaryRequired('prepare_restart');
    requireSecretaryPermission(config, 'groupOperations');
    const escalation = deps.runningEscalation(), patrol = deps.runningPatrol();
    for (const workspaceId of resumeWorkspaces ?? []) {
      assertIdleScope(escalation?.workspaceId, workspaceId);
      assertManagedGroup(config.id, await store.project(workspaceId), isChief, 'prepare_restart', patrol);
    }
    await deps.item.writeRecovery({
      specVersion: '1', id: config.id, createdAt: new Date().toISOString(), handoffNote,
      ...(resumeWorkspaces?.length ? { resumeWorkspaces } : {}),
    });
    const isAutonomous = resolveApprovalMode(config) === 'auto-all';
    const notice = restartNow
      ? (isAutonomous ? '已保存恢复上下文，正在重启应用…' : '已保存恢复上下文。您可以在需要时手动重启应用。')
      : '已保存恢复上下文，下次重启应用后将继续处理。';
    await deps.append({ role: 'system', kind: 'action-result', text: notice });
    return { autonomous: isAutonomous, restartIntent: restartNow && isAutonomous ? deps.beginIntentionalRestart?.() : undefined };
  });
  if (!restartNow) return { saved: true, restarted: false };
  if (!autonomous) {
    return { saved: true, restarted: false, requiresApproval: true, message: '恢复上下文已保存，请由用户确认重启。' };
  }
  try {
    await store.host.callCapability('hikoo.core', 'app.restart', {});
  } catch (error) {
    await restartIntent?.rollback();
    throw error;
  }
  await restartIntent?.commit();
  return { saved: true, restarted: true };
}

async function manageGroupMember(deps: SecretaryToolsDeps, input: SecretaryToolInput<'manage_group_member'>, recordId: string) {
  const { workspaceId, memberId, action, newSession, handoffNote } = input;
  const { store, delivery } = deps.chat;
  const { config, isChief } = await deps.requireToolSession(recordId);
  if (resolveApprovalMode(config) !== 'auto-all') throw forbidden('Autonomous group control is required.');
  if (action !== 'restart' && (newSession !== undefined || handoffNote !== undefined)) {
    throw invalidArgument('newSession and handoffNote are only supported for action "restart".');
  }
  const idleScopeWorkspaceId = deps.runningEscalation()?.workspaceId, patrol = deps.runningPatrol();
  assertIdleScope(idleScopeWorkspaceId, workspaceId);
  const project = assertManagedGroup(config.id, await store.project(workspaceId), isChief, 'manage_group_member', patrol);
  const member = requireGroupActionMember(project, memberId);
  const { group } = project;
  const target = { workspaceId, memberId };
  let result;
  if (action === 'start') {
    await deps.idleWatch.notifyActivity(workspaceId, undefined, [memberId]);
    deps.chat.cancelDeferredLeadStart(workspaceId, memberId);
    const opened = await delivery.members.start(target);
    delivery.kick(workspaceId);
    result = { memberId, sessionId: opened.id, status: opened.status };
  } else if (action === 'stop') {
    result = { memberId, ...await delivery.stop(target) };
    await deps.idleWatch.notifyActivity(workspaceId, undefined, [memberId]);
  } else {
    result = await deps.chat.restart({ ...target, newSession, handoffNote }, undefined, {
      secretaryAuthor: await resolveSecretaryAuthor(store.home, config),
      beforeExecute: latest => {
        assertManagedGroup(config.id, latest, isChief, 'manage_group_member', patrol);
        requireGroupActionMember(latest, memberId);
      },
    });
  }
  await store.queue.run(async () => {
    await deps.append({
      role: 'system', kind: 'action-result', actionResult: { workspaceId, groupName: group.name },
      text: `「${group.name}」已${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}成员「${memberDisplayName(member)}」。`,
    });
  }).catch(() => undefined);
  return result;
}

async function escalateToUser(deps: SecretaryToolsDeps, input: SecretaryToolInput<'escalate_to_user'>, recordId: string) {
  const { workspaceId, summary } = input;
  const { store } = deps.chat;
  const { escalatedId, groupName, secretaryId, escalation } = await store.queue.run(async () => {
    const { config, isChief } = await deps.requireToolSession(recordId), escalation = deps.runningEscalation();
    assertIdleScope(escalation?.workspaceId, workspaceId);
    const { group } = assertManagedGroup(config.id, await store.project(workspaceId), isChief, 'escalate_to_user');
    return { escalatedId: input.escalatedId ?? escalation?.escalatedId, groupName: group.name, secretaryId: config.id, escalation };
  });
  if (escalatedId && !await deps.idleWatch.handoffToUser(workspaceId, escalatedId, secretaryId, summary, 'secretary-escalated'))
    throw forbidden('Only the responsible primary secretary may hand off this idle alert.');
  const notice = await deps.append({
    role: 'secretary', kind: 'escalation', text: `「${groupName}」：${summary}`,
    escalation: escalation?.escalatedId === escalatedId ? escalation : undefined,
  });
  if (!escalatedId && !deps.isDisposed()) await deps.idleWatch.notifySecretaryEscalation(workspaceId, secretaryId, notice.id, summary);
  deps.notifyChannel?.(escalationChannelNotice(groupName, summary));
  return { ok: true };
}

type Applied = { message?: Message; progressChanged?: boolean; progress?: ProgressDocument; result?: SecretaryApproval['result'] };
const inFlightApprovals = new Set<string>();
const approvalLabels = {
  'group-message': '群消息', 'progress-update': '进展更新', 'create-group': '新建项目组', 'team-plan': '组队方案',
  'governed-action': '受控操作',
} as const;

async function applyAction(
  chat: Chat, project: Project, config: SecretaryConfig, draft: ApprovalDraft, eventId: string, edit?: string,
): Promise<Applied> {
  if (draft.kind === 'group-message') {
    const [history, author] = await Promise.all([
      chat.store.history(project),
      resolveSecretaryAuthor(chat.store.home, config),
    ]);
    const message = await chat.sendAsSecretary(history, author, edit ?? draft.text!, draft.mentions!, eventId);
    return { message, result: { messageId: message.id, seq: message.seq } };
  }
  if (draft.clearProgress) {
    const result = await clearProgress(project.root);
    return { result, progressChanged: result.cleared };
  }
  const progress = await updateProgress(project.root, draft.progressPatch, SECRETARY_ID);
  if (progress.status === 'completed') await chat.boundaryApprovals.closePendingUnderLock(project.workspaceId);
  return { progress, progressChanged: true };
}

async function publishAction(deps: SecretaryToolsDeps, workspaceId: string, { message, progressChanged, progress }: Applied) {
  if (progress?.status === 'completed') await deps.idleWatch.finishCompletedGroup(workspaceId);
  if (message || progressChanged) await deps.idleWatch.notifyActivity(workspaceId, message);
  if (progressChanged) deps.chat.store.changed(workspaceId, { progressChanged: true, secretaryId: deps.item.id });
}

function approvalTitle(draft: ApprovalDraft) {
  return draft.kind === 'governed-action' ? draft.summaryText ?? approvalLabels[draft.kind] : approvalLabels[draft.kind];
}

function actionResult(draft: ApprovalDraft & { status?: SecretaryApproval['status'] }, result: string, message?: Message): SecretaryChatEntry {
  const { groupName } = draft;
  const workspaceId = draft.kind === 'create-group' ? draft.result?.workspaceId ?? '' : draft.workspaceId;
  const status = draft.status === 'pending' ? undefined : draft.status;
  return {
    role: 'system', kind: 'action-result', actionResult: { workspaceId, groupName, ...(message && { seq: message.seq }), ...(status && { status }) },
    text: `「${groupName}」${approvalTitle(draft)} ${result}`,
  };
}

function appliedMessage(draft: ApprovalDraft, message?: Message) {
  return message ? `已发到群（#${message.seq}），待投递。` : draft.clearProgress ? '已清空进展。' : '已更新进展。';
}

const pendingApproval = (draft: ApprovalDraft): SecretaryApproval =>
  ({ ...draft, id: randomUUID(), createdAt: new Date().toISOString(), status: 'pending' });

export async function savePendingApproval(deps: SecretaryToolsDeps, draft: ApprovalDraft) {
  const approval = pendingApproval(draft);
  await deps.item.saveApprovals([...await deps.item.readApprovals(), approval]);
  deps.changed();
  return approval;
}

export function notifyPendingApproval(deps: SecretaryToolsDeps, { groupName, kind, text, mentionNames, summaryText, reason, teamPlan, userOnly }: SecretaryApproval) {
  if (kind === 'team-plan' && userOnly === false) {
    const memberCount = teamPlan?.members.length ?? 0;
    deps.notifyChannel?.(`[抄送 · 发给秘书] 「${groupName}」收到 ${memberCount} 人组队方案${reason ? `（理由：${reason}）` : ''}。秘书正在审核处理，您知悉即可（如需干预可随时在 Hikoo 接管）。`);
    return;
  }
  const action = kind === 'group-message' ? `发群消息，提及 ${mentionNames?.join('、') ?? ''}。「${text}」`
    : kind === 'progress-update' || kind === 'governed-action' ? summaryText ?? approvalLabels[kind] : approvalLabels[kind];
  deps.notifyChannel?.(`[需您处理 · 待您审批] 「${groupName}」${action}${reason ? ` 理由：${reason}` : ''}。请在 Hikoo 中确认处理。`);
}

async function recordDecision(deps: SecretaryToolsDeps, approvals: SecretaryApproval[], approval: SecretaryApproval, result: string, message?: Message) {
  if (approval.status !== 'failed' && !approval.result?.summary) approval.result = { ...approval.result, summary: result };
  await deps.item.saveApprovals([...approvals.filter(item => item.id !== approval.id), approval]);
  const receipt = await deps.item.withWriteLock(() => deps.item.appendChat(actionResult(approval, result, message)));
  if (deps.enqueueApprovalFollowUp && approval.governedAction?.action !== 'app.restart') {
    const outcome = { approvalId: approval.id, kind: approval.kind, title: approvalTitle(approval), status: approval.status, result };
    await deps.enqueueApprovalFollowUp(receipt, `【Hikoo 用户审批回执】\n${JSON.stringify(outcome)}`);
  }
}

type GovernedExecution = { action: SecretaryAction; params: Record<string, unknown>; context: SecretaryActionContext };

function workspaceForDefaultDirectory(action: string, params: Record<string, unknown>) {
  let workspace: Record<string, unknown>;
  if (action === 'groups.create') {
    if (params.workspaceId !== undefined || params.workspace === undefined) return;
    workspace = object(params.workspace, 'workspace');
  } else if (action === 'workspaces.create' || action === 'workspaces.quickCreate') {
    workspace = params;
  } else {
    return;
  }
  if (needsPlannedWorkspaceRoot(workspace)) return workspace;
}

function withWorkspaceParams(action: string, params: Record<string, unknown>, patch: Record<string, unknown>) {
  return action === 'groups.create'
    ? { ...params, workspace: { ...object(params.workspace, 'workspace'), ...patch } }
    : { ...params, ...patch };
}

function firstResultText(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
}

function dispatchUnverified(action: string | undefined, value: unknown) {
  return action === 'secretary.dispatch' && value !== null && typeof value === 'object' &&
    'deliveryMode' in value && value.deliveryMode === 'unverified'
    ? '送达尚未确认。请先查看专项秘书会话，确认未收到后再决定是否重发。' : undefined;
}

function governedResult(value: unknown, action?: string): NonNullable<SecretaryApproval['result']> {
  const { sanitized } = redactSecretaryAction(value);
  const data = sanitized && typeof sanitized === 'object' ? sanitized as Record<string, unknown> : {};
  if (data.ok === false) {
    const issue = data.error && typeof data.error === 'object' ? data.error as Record<string, unknown> : undefined;
    const code = issue?.code ?? data.errorCode ?? data.code;
    const message = issue?.message ?? (typeof data.error === 'string' ? data.error : data.message);
    const error = [code, message].filter(item => typeof item === 'string' && item.trim()).join('：');
    return { error: error || '操作未完成。', data: sanitized };
  }
  let summary = dispatchUnverified(action, value) ?? firstResultText(data.summary, data.message);
  if (!summary && Array.isArray(data.models)) {
    const names = data.models.slice(0, 3).map(model => model?.name ?? model?.id)
      .filter(name => typeof name === 'string' && name.trim());
    summary = data.models.length + ' 个模型' + (names.length ? '（' + names.join('、') + '）' : '') + '。';
  } else if (!summary && data.ok === true && typeof data.latencyMs === 'number') {
    summary = '网关已连通，耗时 ' + data.latencyMs + ' ms。';
  }
  const issueNumber = firstResultText(data.issueNumber, data.publicIssueNumber);
  const reference = issueNumber ? `Issue #${issueNumber}` : firstResultText(data.feedbackId, data.ticket_no, data.id);
  const url = [data.issueUrl, data.publicIssueUrl, data.url]
    .find((value): value is string => typeof value === 'string' && /^https?:\/\/\S+$/i.test(value.trim()))?.trim();
  return { summary: [summary, reference, url].filter(Boolean).join(' ') || '操作完成。', data: sanitized };
}

function skippedBoundaryDecision(action: SecretaryAction, result: unknown) {
  if (action.action === 'groups.boundaryApprovals.decide' && result && typeof result === 'object' &&
      'applied' in result && result.applied === false && 'summary' in result && typeof result.summary === 'string') return result.summary;
}

const PERMISSION_DOMAIN_LABELS: Readonly<Record<string, string>> = {
  selfAndPreferences: '个人与偏好',
  groupOperations: '项目组事务',
  knowledgeAndArchive: '知识与归档',
  workspaceAndRepos: '工作区与代码仓库',
  aiInfraAndTooling: 'AI 底座与工具',
  channelsAndPlugins: '渠道与插件',
};

function formatApprovalFailure(cause: unknown, actionTitle: string): string {
  const title = actionTitle.trim() || '该操作';
  if (isVortexError(cause)) {
    const detailCode = typeof cause.details?.code === 'string' ? cause.details.code : undefined;
    if (detailCode === 'PERMISSION_DOMAIN_DISABLED') {
      const domainKey = typeof cause.details?.domain === 'string' ? cause.details.domain : '';
      const permName = PERMISSION_DOMAIN_LABELS[domainKey] || '对应';
      return `审批已通过，但「${title}」未能执行，因为这位秘书没有对应权限。请在秘书设置里开启「${permName}」权限后重新发起。`;
    }
    if (detailCode === 'CHIEF_SECRETARY_REQUIRED') {
      return `审批已通过，但「${title}」未能执行，因为该操作仅限主秘书执行。请改用主秘书后重新发起。`;
    }
    if (cause.code === 'FORBIDDEN' || cause.code === 'UNAUTHORIZED') {
      return `审批已通过，但「${title}」未能执行，因为这位秘书没有对应权限。请在秘书设置里检查权限后重新发起。`;
    }
    if (cause.code === 'NOT_FOUND' || cause.code === 'CONFLICT') {
      return `审批已通过，但「${title}」未能执行，因为目标对象已变化或被删除。请刷新页面确认最新状态后再发起。`;
    }
    const rawMsg = cause.message.trim();
    const mapped = safeFailureReason(cause, '');
    const reason = mapped
      || (/[\u4e00-\u9fff]/.test(rawMsg) && !/\b(?:ECONNREFUSED|ENOENT|EACCES|FORBIDDEN|INTERNAL)\b/.test(rawMsg)
        ? rawMsg.replace(/[。！!]$/, '')
        : '执行时遇到异常');
    return `审批已通过，但「${title}」执行失败：${reason}。请根据提示排查后重新发起。`;
  }
  const fallback = safeFailureReason(cause, '执行时遇到异常');
  return `审批已通过，但「${title}」执行失败：${fallback}。请根据提示排查后重新发起。`;
}

// Run outside the store queue. Local RPCs may enter it again.
async function executeClaimedApproval(deps: SecretaryToolsDeps, approval: SecretaryApproval, note?: string, governed?: GovernedExecution) {
  const { store, delivery } = deps.chat;
  try {
    let error: unknown;
    let skipped: string | undefined;
    try {
      if (governed) {
        const { action, params, context } = governed;
        const execute = (input: Record<string, unknown>) => executeSecretaryAction(deps.actions, action, input, context);
        const workspace = workspaceForDefaultDirectory(action.action, params);
        if (workspace) {
          const planned = approval.governedAction?.plannedRootPath;
          if (!planned) throw plannedWorkspaceUnavailable();
          const parent = workspace.storageParentDir === undefined ? undefined : requiredText(workspace.storageParentDir, 'storageParentDir');
          const location = await approvedWorkspaceLocation(store.home, planned, parent);
          approval.result = governedResult(await execute(withWorkspaceParams(action.action, params, location)), action.action);
        } else {
          const result = await execute(params);
          skipped = skippedBoundaryDecision(action, result);
          approval.result = governedResult(result, action.action);
        }
      } else {
        approval.result = await applySetupApproval(deps, approval);
        approval.workspaceId = approval.result.workspaceId ?? approval.workspaceId;
      }
    } catch (cause) {
      error = cause;
      const actionTitle = governed?.action.title ?? approvalLabels[approval.kind];
      approval.result = { error: formatApprovalFailure(cause, actionTitle) };
    }
    if (note !== undefined) approval.result.note = note;
    approval.status = approval.result.error ? 'failed' : 'approved';
    approval.decidedAt = new Date().toISOString();
    if (deps.isDisposed()) return error;
    const status = approval.result.error ? '执行失败：' + approval.result.error
      : governed ? skipped ?? dispatchUnverified(governed.action.action, approval.result.data) ?? '已执行：' + approval.result.summary
        : setupResultText(approval);
    await store.queue.run(async () => {
      if (deps.isDisposed()) return;
      const approvals = await deps.item.readApprovals();
      if (governed && !approvals.some(row => row.id === approval.id)) return;
      await recordDecision(deps, approvals, approval, status);
    });
    if (deps.isDisposed()) return error;
    deps.changed();
    await appendTeamSummary({ store, delivery, idleWatch: deps.idleWatch }, approval);
    return error;
  } finally {
    inFlightApprovals.delete(approval.id);
    if (governed) deps.ephemeralActionParams.delete(approval.id);
  }
}

async function assertGovernedInputAccess(
  { chat, templates }: SecretaryToolsDeps, config: SecretaryConfig, isChief: boolean, action: string, params: Record<string, unknown>,
) {
  if (action === 'groups.create') requireCreateGroupWorkspaceAccess(config, params);
  if (action === 'groups.boundaryApprovals.decide') {
    const { workspaceId, approvalId } = parseWithSchema(boundaryApprovalDecideInput, params, action);
    const record = await chat.boundaryApprovals.peekRecord(workspaceId, approvalId);
    if (boundaryGrantsTouchSandbox(record.grants)) requireSecretaryPermission(config, 'workspaceAndRepos');
    return record;
  }
  if (!isChief && (action === 'templates.save' || action === 'templates.extract') && isValidHikooId(params.id) && await templates.has(params.id))
    throw chiefSecretaryRequired(action);
}

async function invokeHikooAction(deps: SecretaryToolsDeps, input: SecretaryToolInput<'invoke_hikoo_action'>, recordId: string) {
  const prepare = (previewRequiresApproval?: boolean) => deps.chat.store.queue.run(async () => {
    const { config, isChief } = await deps.requireToolSession(recordId);
    const inputParams = input.params ?? {};
    const action = requireSecretaryAction(config, input.action, isChief, inputParams, deps.historianMode);
    const idleScopeWorkspaceId = deps.runningEscalation()?.workspaceId, patrol = deps.runningPatrol();
    const params = actionParams(action, inputParams, config.id, isChief);
    const author = await resolveSecretaryAuthor(deps.chat.store.home, config);
    const context = { secretaryId: config.id, author, isChief, idleScopeWorkspaceId, patrol };
    const target = await assertActionWorkspace(deps.chat.store, action, params, context);
    const draft = {
      kind: 'governed-action' as const, workspaceId: target?.workspaceId ?? '', groupName: author.name,
      summaryText: action.action === 'market.install' ? `${action.title}：${params.id}@${params.version}` : action.title,
    };
    const boundary = await assertGovernedInputAccess(deps, config, isChief, action.action, params);
    if (boundary && boundary.status !== 'pending') return { skipped: boundaryApprovalAlreadyDecided(boundary) };
    if (action.level === 'read') return { action, params, draft, context };
    const marketDraft = action.action === 'market.install' ? governedActionDraft(action, params) : undefined;
    if (marketDraft && !marketDraft.hasEphemeralSecret && !input.reason?.trim()) {
      throw invalidArgument('market.install requires a non-empty reason explaining the target and purpose.');
    }
    const marketApproval = marketDraft && marketInstallApproval(params);
    const needsApproval = needsActionApproval(config, action) || marketApproval === 'required' || previewRequiresApproval === true;
    if (!needsApproval && marketApproval === 'preview' && previewRequiresApproval === undefined) {
      const { previewId: _previewId, ...request } = params;
      return { preview: { action: requireSecretaryAction(config, 'market.preview', isChief, request, deps.historianMode), request, context } };
    }
    if (!needsApproval) return { action, params, draft, context };
    const workspace = workspaceForDefaultDirectory(action.action, params);
    let plannedRootPath: string | undefined;
    let approvalParams = params;
    if (workspace) {
      const requestedId = action.action === 'groups.create' && typeof workspace.id === 'string' && !workspace.id.trim()
        ? undefined : workspace.id;
      const parent = workspace.storageParentDir === undefined ? undefined : requiredText(workspace.storageParentDir, 'storageParentDir');
      const plan = await planNewWorkspace(deps.chat.store.home, requiredText(workspace.name, 'name'),
        requestedId === undefined ? undefined : id(requestedId), parent);
      plannedRootPath = plan.plannedRootPath;
      approvalParams = withWorkspaceParams(action.action, params, { id: plan.id });
    }
    const governedAction = { ...(marketDraft ?? governedActionDraft(action, approvalParams)), ...(plannedRootPath && { plannedRootPath }) };
    const approval = await savePendingApproval(deps, {
      ...draft, governedAction, reason: governedAction.hasEphemeralSecret ? undefined : input.reason,
    });
    if (governedAction.hasEphemeralSecret) deps.ephemeralActionParams.set(approval.id, approvalParams);
    return { approval };
  });
  const initial = await prepare();
  let ready = initial;
  if (initial.preview) {
    const { action, request, context } = initial.preview;
    const preview = await executeSecretaryAction(deps.actions, action, request, context) as {
      previewId?: string; gateways?: unknown[]; packages?: Array<{ id?: unknown; type?: unknown }>;
    } | undefined;
    const needsApproval = typeof preview?.previewId !== 'string' || !preview.previewId ||
      !Array.isArray(preview.gateways) || !Array.isArray(preview.packages) ||
      preview.gateways.length > 0 || preview.packages.some(pkg =>
        pkg?.type === 'provider_preset' || (typeof pkg?.id === 'string' && pkg.id.startsWith('provider-presets/')));
    ready = await prepare(needsApproval);
  }
  if (ready.approval) {
    notifyPendingApproval(deps, ready.approval);
    return { approval: ready.approval };
  }
  if (ready.skipped) return { applied: false, result: ready.skipped };
  const { action, context, draft, params } = ready;
  if (!action) throw failedPrecondition('The market preview did not settle the approval requirement.');
  let status = '执行失败。';
  try {
    if (ready.action.level !== 'read') {
      const { config, isChief } = await deps.requireToolSession(recordId);
      const action = requireSecretaryAction(config, ready.action.action, isChief, ready.params, deps.historianMode);
      assertCurrentActionApproval(config, action);
    }
    const result = await executeSecretaryAction(deps.actions, ready.action, ready.params, ready.context);
    const skipped = skippedBoundaryDecision(ready.action, result);
    if (skipped) {
      status = skipped;
      return { applied: false, result };
    }
    if (action.action === 'market.install' && result !== null && typeof result === 'object' && 'ok' in result && result.ok === false) {
      status = '执行失败：' + governedResult(result).error;
      return { applied: false, result };
    }
    status = dispatchUnverified(action.action, result) ?? '已执行。';
    return { applied: true, result };
  } finally {
    if (!deps.isDisposed()) await deps.chat.store.queue.run(async () => {
      if (!deps.isDisposed()) await deps.append(actionResult(draft, status));
    });
  }
}

async function proposeCreateGroup(deps: SecretaryToolsDeps, input: SecretaryToolInput<'propose_create_group'>, recordId: string) {
  const { approval, execute } = await deps.chat.store.queue.run(async () => {
    const { config } = await deps.requireToolSession(recordId);
    assertIdleScope(deps.runningEscalation()?.workspaceId, input.workspaceId ?? '');
    requireCreateGroupWorkspaceAccess(config, input);
    const draft = await prepareCreateGroup(deps, input);
    if (resolveApprovalMode(config) !== 'auto-all') return { approval: await savePendingApproval(deps, draft), execute: false };
    const approval = pendingApproval(draft);
    inFlightApprovals.add(approval.id);
    return { approval, execute: true };
  });
  if (!execute) {
    notifyPendingApproval(deps, approval);
    return { approval };
  }
  const error = await executeClaimedApproval(deps, approval);
  if (error !== undefined) throw error;
  return { applied: approval.status === 'approved', ...approval.result, approval };
}

type Proposal = Extract<SecretaryToolCall, { name: 'propose_group_message' | 'propose_progress_update' }>;

async function propose(deps: SecretaryToolsDeps, tool: Proposal, recordId: string) {
  const { store } = deps.chat;
  const { name, input } = tool;
  const { workspaceId, reason } = input;
  const { result, applied } = await store.queue.run(async () => {
    const { config, isChief } = await deps.requireToolSession(recordId), escalation = deps.runningEscalation();
    const autoRoutine = resolveApprovalMode(config) !== 'manual';
    assertIdleScope(escalation?.workspaceId, workspaceId);
    const project = assertManagedGroup(config.id, await store.project(workspaceId), isChief, name, deps.runningPatrol()), { group } = project;
    const base = { workspaceId, groupName: group.name, reason, escalationId: escalation?.escalatedId };
    let draft: ApprovalDraft;
    if (name === 'propose_group_message') {
      const mentions = messageMemberIds(input.mentions, group.members, 'mentions');
      if (!mentions.length) mentions.push(group.leadMemberId);
      const { resources } = await readCatalog(store.home, ['identity', 'harness']);
      draft = {
        ...base, kind: 'group-message', text: input.text, mentions,
        mentionNames: mentions.map(memberId => {
          const member = group.members.find(row => row.id === memberId)!;
          return memberDisplayName(member, resolveMemberIdentityName(member, resources));
        }),
      };
    } else if (input.clear === true) {
      draft = { ...base, kind: 'progress-update', clearProgress: true, summaryText: '清空项目组实时进展' };
    } else {
      const progressPatch = input.progress!;
      draft = {
        ...base, kind: 'progress-update', progressPatch,
        summaryText: autoRoutine ? undefined : await previewProgressUpdate(project.root, progressPatch),
      };
    }
    if (autoRoutine) {
      const applied = await applyAction(deps.chat, project, config, draft, randomUUID());
      await deps.append(actionResult(draft, appliedMessage(draft, applied.message), applied.message));
      const result = applied.message ? { sent: true, ...applied.result }
        : { applied: true, ...applied.result, ...(applied.progress ? { progress: applied.progress } : {}) };
      return { result, applied };
    }
    return { result: { approval: await savePendingApproval(deps, draft) } };
  });
  if (applied) await publishAction(deps, workspaceId, applied);
  if ('approval' in result) notifyPendingApproval(deps, result.approval);
  return result;
}

export async function runSecretaryTool(deps: SecretaryToolsDeps, toolName: unknown, args: unknown, recordId: string): Promise<unknown> {
  const tool = parseSecretaryTool(toolName, args);
  const { name, input } = tool;
  if (name === 'ask_user') return deps.askQuestion(recordId, input);
  if (name === 'schedule_task' || name === 'list_scheduled_tasks' || name === 'cancel_scheduled_task') {
    const schedules = deps.scheduledTasks;
    if (!schedules) throw failedPrecondition('定时任务服务暂不可用。');
    await deps.requireToolSession(recordId);
    const host = { kind: 'secretary', secretaryId: deps.item.id } as const;
    const actor = { actorId: deps.item.id };
    if (name === 'schedule_task') return schedules.schedule(host, input, actor);
    if (name === 'list_scheduled_tasks') return schedules.list(host, input.includeInactive);
    return schedules.cancel(host, input.taskId, actor);
  }
  if (name === 'send_attachment') {
    if (!deps.sendAttachment) throw failedPrecondition('Secretary attachment delivery is unavailable.');
    return deps.sendAttachment(recordId, input);
  }
  if (name === 'read_previous_context' || name === 'search_previous_context') {
    const { config } = await deps.requireToolSession(recordId);
    requireSecretaryPermission(config, 'selfAndPreferences');
    return name === 'read_previous_context' ? readPreviousContext(deps.item, config, input)
      : searchPreviousContext(deps.item, config, input);
  }
  if (name === 'read_memory') {
    await deps.requireToolSession(recordId);
    return { memory: await deps.item.readMarkdown('MEMORY.md') };
  }
  if (name === 'update_memory') return deps.chat.store.queue.run(async () => {
    await deps.requireToolSession(recordId);
    const previous = input.mode === 'append' ? await deps.item.readMarkdown('MEMORY.md') : '';
    const memory = parseWithSchema(secretaryMemorySchema, [previous, input.content].filter(Boolean).join('\n\n'), 'MEMORY.md');
    await deps.item.writeMarkdown('MEMORY.md', memory);
    deps.changed();
    return { saved: true, length: memory.length };
  });
  if (name === 'list_hikoo_actions') {
    const { config, isChief } = await deps.requireToolSession(recordId);
    return listSecretaryActions(config, input, isChief, deps.historianMode);
  }
  if (name === 'invoke_hikoo_action') return invokeHikooAction(deps, input, recordId);
  if (name === 'prepare_restart') return prepareRestart(deps, input, recordId);
  return runGroupTool({
    ...deps,
    requireToolSession: async id => {
      const profile = await deps.requireToolSession(id);
      requireSecretaryPermission(profile.config, 'groupOperations');
      return profile;
    },
  }, tool, recordId);
}

type GroupTool = Exclude<SecretaryToolCall, {
  name: 'ask_user' | 'send_attachment' | 'read_memory' | 'read_previous_context' | 'search_previous_context' | 'update_memory' |
    'list_hikoo_actions' | 'invoke_hikoo_action' | 'prepare_restart' | 'schedule_task' | 'list_scheduled_tasks' | 'cancel_scheduled_task';
}>;

async function runGroupTool(deps: SecretaryToolsDeps, tool: GroupTool, recordId: string) {
  const { name, input } = tool;
  if (name === 'manage_group_member') return manageGroupMember(deps, input, recordId);
  if (name === 'list_groups' || name === 'list_setup_resources') {
    const { isChief } = await deps.requireToolSession(recordId);
    return name === 'list_groups' ? listSecretaryGroups(deps.chat.store, deps.idleWatch, {
      secretaryId: deps.item.id, isChief, patrol: deps.runningPatrol(), idleScopeWorkspaceId: deps.runningEscalation()?.workspaceId,
    }) : listSetupResources(deps);
  }
  if (name === 'propose_create_group') return proposeCreateGroup(deps, input, recordId);
  if (name === 'decide_team_proposal') {
    return decideSecretaryApproval(deps, () => deps.requireToolSession(recordId), input.proposalId, input.approve, undefined, input);
  }
  if (name === 'escalate_to_user') return escalateToUser(deps, input, recordId);
  if (name === 'propose_group_message' || name === 'propose_progress_update') return propose(deps, tool, recordId);
  const { workspaceId } = input;
  const { config, isChief } = await deps.requireToolSession(recordId);
  assertIdleScope(deps.runningEscalation()?.workspaceId, workspaceId);
  if (name === 'read_group_context') return groupContext(deps, workspaceId, input.messageLimit, isChief);
  const { store } = deps.chat;
  const { root, group } = assertManagedGroup(config.id, await store.project(workspaceId), isChief, name, deps.runningPatrol());
  if (name === 'read_member_context') return callEchoesReadMemberContext(store.host, input, store.home);
  if (name === 'search_member_context') return callEchoesSearchWorkspace(store.host, input, store.home);
  return readDoc(root, group, input.name);
}

export async function decideSecretaryApproval(
  deps: SecretaryToolsDeps, readProfile: () => Promise<SecretaryProfile>, approvalId: string, approve: boolean, edit?: string,
  teamDecision?: { workspaceId: string; note?: string },
): Promise<{ approval: SecretaryApproval }> {
  const { store, delivery } = deps.chat;
  const { approval, applied, execute, governed } = await store.queue.run(async () => {
    const { config, isChief } = await readProfile(), approvals = await deps.item.readApprovals(), approval = approvals.find(item => item.id === approvalId);
    if (!approval) throw notFound('Secretary approval not found.');
    if (approval.status !== 'pending') throw failedPrecondition('Secretary approval was already decided.');
    if (inFlightApprovals.has(approval.id)) throw failedPrecondition('Secretary approval is already being executed.');
    if (edit !== undefined && approval.kind !== 'group-message') throw invalidArgument('Only group message text can be edited.');
    const settleMissingTarget = async (cause: unknown) => {
      if (!isVortexError(cause) || cause.code !== 'NOT_FOUND') throw cause;
      const error = formatApprovalFailure(cause, approvalTitle(approval));
      approval.status = 'failed';
      approval.decidedAt = new Date().toISOString();
      approval.result = { error, ...(teamDecision?.note !== undefined && { note: teamDecision.note }) };
      await recordDecision(deps, approvals, approval, '执行失败：' + error);
      deps.ephemeralActionParams.delete(approval.id);
      return { approval, execute: false as const };
    };
    if (teamDecision) {
      if (approval.kind !== 'team-plan' || approval.workspaceId !== teamDecision.workspaceId) throw notFound('Team proposal not found.');
      assertIdleScope(deps.runningEscalation()?.workspaceId, teamDecision.workspaceId);
      if (approval.userOnly !== false || resolveApprovalMode(config) !== 'auto-all') {
        throw forbidden('Ask the user to decide this team proposal in Hikoo.');
      }
      try {
        assertManagedGroup(config.id, await store.project(teamDecision.workspaceId), isChief, 'decide_team_proposal', deps.runningPatrol());
      } catch (error) { return settleMissingTarget(error); }
    }
    if (approve && approval.kind === 'governed-action') {
      const draft = approval.governedAction;
      if (!draft) throw failedPrecondition('Governed action details are missing.');
      const params = draft.hasEphemeralSecret ? deps.ephemeralActionParams.get(approval.id) : draft.params ?? {};
      if (!params) throw failedPrecondition('Credentials expired. Ask the secretary to submit the action again.', { code: 'SECRETARY_ACTION_SECRET_EXPIRED' });
      const action = requireSecretaryAction(config, draft.action, isChief, params, deps.historianMode);
      const author = await resolveSecretaryAuthor(store.home, config);
      const context = { secretaryId: config.id, author, isChief, approvalId: approval.id };
      const governed = { action, params: actionParams(action, params, config.id, isChief), context };
      try {
        if (action.domain === 'knowledgeAndArchive' || action.method === 'groups.boundaryApprovals.decide')
          await assertActionWorkspace(store, action, governed.params, context);
        await assertGovernedInputAccess(deps, config, isChief, action.action, governed.params);
      } catch (error) { return settleMissingTarget(error); }
      inFlightApprovals.add(approval.id);
      return { approval, execute: true, governed };
    }
    if (approve && !resolveSecretaryPermissions(config).groupOperations) {
      approval.decidedAt = new Date().toISOString();
      approval.status = 'failed';
      approval.result = { error: '未开启「项目组与成员管理」权限，无法执行该提案。' };
      await recordDecision(deps, approvals, approval, '执行失败：' + approval.result.error);
      return { approval, execute: false };
    }
    if (approve && (approval.kind === 'create-group' || approval.kind === 'team-plan')) {
      if (approval.kind === 'create-group' && approval.createGroup)
        requireCreateGroupWorkspaceAccess(config, approval.createGroup);
      if (approval.kind === 'team-plan' && !teamDecision) {
        try {
          assertManagedGroup(config.id, await store.project(approval.workspaceId), isChief, 'secretary.approvals.approve');
        } catch (error) { return settleMissingTarget(error); }
      }
      inFlightApprovals.add(approval.id);
      return { approval, execute: true };
    }
    let applied: Applied = {};
    approval.decidedAt = new Date().toISOString();
    approval.status = approve ? 'approved' : 'rejected';
    if (approve) {
      try {
        const tool = approval.kind === 'group-message' ? 'propose_group_message' : 'propose_progress_update';
        const project = assertManagedGroup(config.id, await store.project(approval.workspaceId), isChief, tool);
        applied = await applyAction(deps.chat, project, config, approval, approval.id, edit);
        if (applied.message) approval.text = applied.message.text;
        approval.result = applied.result;
      } catch (error) {
        approval.status = 'failed';
        approval.result = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (teamDecision?.note !== undefined) approval.result = { ...approval.result, note: teamDecision.note };
    const status = approval.status === 'failed' ? '执行失败：' + approval.result?.error
      : approval.status === 'rejected' ? '已拒绝。' : appliedMessage(approval, applied.message);
    await recordDecision(deps, approvals, approval, status, applied.message);
    if (approval.kind === 'governed-action') deps.ephemeralActionParams.delete(approval.id);
    return { approval, applied, execute: false };
  });
  if (execute) {
    await executeClaimedApproval(deps, approval, teamDecision?.note, governed);
  } else if (!deps.isDisposed()) {
    deps.changed();
    await publishAction(deps, approval.workspaceId, applied ?? {});
    await appendTeamSummary({ store, delivery, idleWatch: deps.idleWatch }, approval);
  }
  if (!deps.isDisposed()) deps.onApprovalSettled();
  return { approval };
}
