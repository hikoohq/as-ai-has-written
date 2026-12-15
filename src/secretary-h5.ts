import { randomUUID } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { alreadyExists, failedPrecondition, forbidden, invalidArgument, isValidHikooId, isVortexError, notFound, type IdentitiesListResult } from '@hikoo-core/ai-law-contracts';
import { findAvailableWorkspaceId, planWorkspaceRootPath, readCatalog, readDefaultWorkspacesDir, resolveTools,
  validatePlannedWorkspaceRootPath, workspacePaths } from '@hikoo-core/ai-scroll-spec';
import type { GroupToolInput, SecretaryToolInput } from './contract.js';
import type { DeliveryQueue } from './delivery.js';
import type { IdleWatcher } from './idle-watch.js';
import { sanitizePortableOrgChart } from './org-chart.js';
import { DEFAULT_GROUP_RULES, type Message } from './rules.js';
import { resolveSecretaryDisplayName, type ApprovalDraft, type SecretaryApproval } from './secretary-store.js';
import type { SecretaryToolsDeps } from './secretary-tools.js';
import { enabledMembers, groupDocument, requireNewMemberId, validateGroupToolConflicts, validateMemberResources,
  validateWorktreeRepos, type GroupStore, type Project, type ProjectGroup } from './store.js';

const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
type SetupResult = NonNullable<SecretaryApproval['result']>;

async function validateSetupGroup(home: string, group: ProjectGroup) {
  const catalog = await validateGroupToolConflicts(home, group);
  const missing = resolveTools(catalog.resources, group.sharedTools ?? []).issues.find(issue => issue.code === 'TOOL_NOT_FOUND');
  if (missing) throw notFound(`Shared tool not found: ${missing.details.kind}:${missing.details.id}.`, { code: 'TOOL_NOT_FOUND', ...missing.details });
  for (const member of group.members) {
    requireNewMemberId(member.id);
    if (member.disabled !== true) validateMemberResources(catalog, member);
  }
}

function workspaceIdFrom(name: string, rootPath: string) {
  return [name, basename(rootPath)]
    .map(label => label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64))
    .find(isValidHikooId) ?? 'ws-' + randomUUID().slice(0, 8);
}

export function needsPlannedWorkspaceRoot(workspace: Record<string, unknown>) {
  if (workspace.rootPath !== undefined && !(typeof workspace.rootPath === 'string' && !workspace.rootPath.trim())) return false;
  return workspace.storageParentDir !== undefined || workspace.targetMode !== 'in-place' ||
    !Array.isArray(workspace.targets) || workspace.targets.length !== 1;
}

export async function planNewWorkspace(home: string, name: string, requestedId?: string, storageParentDir?: string) {
  const id = requestedId ?? await findAvailableWorkspaceId(home, name);
  const plannedRootPath = await planWorkspaceRootPath(storageParentDir ?? await readDefaultWorkspacesDir(home), id, home);
  return { id, plannedRootPath };
}

export function plannedWorkspaceUnavailable() {
  return failedPrecondition('默认目录已变更或无法使用审批中确认的目标目录，请重新发起提案。', { userFacing: true });
}

export async function approvedWorkspaceLocation(home: string, rootPath: string, parent?: string) {
  try {
    const storageParentDir = await validatePlannedWorkspaceRootPath(rootPath, home, parent);
    return { rootPath, storageParentDir };
  } catch (error) {
    if (isVortexError(error) && (error.code === 'FAILED_PRECONDITION' || error.details?.userFacing === true)) {
      throw plannedWorkspaceUnavailable();
    }
    throw error;
  }
}

export async function listSetupResources({ chat: { store }, templates }: SecretaryToolsDeps) {
  const [{ resources }, saved, core, defaultWorkspacesDir] = await Promise.all([
    readCatalog(store.home, ['workspace']), templates.list(),
    store.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true }),
    readDefaultWorkspacesDir(store.home),
  ]);
  const workspaces = await Promise.all(resources.filter(r => r.kind === 'workspace').map(async ({ id, name }) => {
    try {
      const { root, workspace } = await store.location(id);
      if (!await exists(workspacePaths(root).group)) return { id, name, rootPath: root, repos: workspace.repos };
    } catch { /* Unavailable workspace registrations are not setup targets. */ }
  }));
  const identities = core.identities.filter(item => !item.issues.some(issue => issue.severity === 'error'))
    .map(({ id, ref, default: isDefault, name, harnessId }) => ({ id, ref, default: isDefault, name, harness: harnessId ?? '' }));
  return {
    workspaces: workspaces.filter(row => row !== undefined),
    templates: saved.templates.map(({ userTags: _userTags, ...template }) => template),
    identities,
    defaultWorkspacesDir,
  };
}

export async function prepareCreateGroup({ chat: { store }, templates }: SecretaryToolsDeps,
  input: SecretaryToolInput<'propose_create_group'>): Promise<ApprovalDraft> {
  const { workspaceId, workspace, templateId, group: overrides, initialTask, startMode, reason } = input;
  if ((!workspaceId && !workspace) || (workspaceId && workspace)) throw invalidArgument('Choose an existing workspace or create one.');
  let workspaceName: string;
  let proposedWorkspace = workspace;
  let plannedRootPath: string | undefined;
  if (workspaceId) {
    const { root, entry } = await store.location(workspaceId);
    if (await exists(workspacePaths(root).group)) throw alreadyExists('Workspace already contains a project group.');
    workspaceName = entry.name;
  } else {
    const { rootPath, name, id, storageParentDir, targetMode, targets } = workspace!;
    if (rootPath) {
      if (!isAbsolute(rootPath)) throw invalidArgument('Workspace root must be absolute.');
      const source = targetMode === 'in-place' && targets?.length === 1
        ? await realpath(targets[0].sourcePath).catch(() => undefined) : undefined;
      const direct = source && await realpath(rootPath).catch(() => undefined) === source;
      const managed = storageParentDir !== undefined || Boolean(targets?.length && !direct);
      if (managed && await exists(rootPath)) throw alreadyExists('托管工作区需要使用尚未创建的目录。');
      if (!managed && !(await stat(rootPath).catch(() => undefined))?.isDirectory()) throw failedPrecondition('Workspace directory must exist.');
      const paths = workspacePaths(rootPath);
      if (await exists(paths.workspace) || await exists(paths.group)) throw alreadyExists('Directory already contains a workspace or project group.');
      proposedWorkspace = { ...workspace!, id: id ?? workspaceIdFrom(name, rootPath) };
    } else if (needsPlannedWorkspaceRoot(workspace!)) {
      const plan = await planNewWorkspace(store.home, name, id, storageParentDir);
      plannedRootPath = plan.plannedRootPath;
      proposedWorkspace = { ...workspace!, id: plan.id };
    }
    workspaceName = name;
  }
  const template = templateId ? await templates.get(templateId) : undefined;
  const members = overrides?.members ?? template?.members ?? [];
  const hasOverride = (key: string) => overrides && Object.hasOwn(overrides, key);
  const avatar = hasOverride('avatar') ? overrides?.avatar : template?.avatar;
  const group = groupDocument({
    specVersion: '1', name: overrides?.name ?? template?.name ?? workspaceName, avatar,
    leadMemberId: overrides?.leadMemberId ?? template?.leadMemberId ?? members[0]?.id,
    rules: overrides?.rules ?? template?.rules ?? DEFAULT_GROUP_RULES,
    allowNonLeadSecretaryContact: overrides?.allowNonLeadSecretaryContact ?? template?.allowNonLeadSecretaryContact,
    leadDispatchOnly: hasOverride('leadDispatchOnly') ? overrides?.leadDispatchOnly : template?.leadDispatchOnly,
    patrol: (hasOverride('patrol') ? overrides?.patrol : template?.patrol) ?? undefined,
    idleWatch: (hasOverride('idleWatch') ? overrides?.idleWatch : template?.idleWatch) ?? undefined,
    sharedTools: overrides?.sharedTools ?? template?.sharedTools, fallback: overrides?.fallback ?? template?.fallback, members,
  });
  const selectedChart = hasOverride('orgChart') ? overrides?.orgChart : template?.orgChart;
  const orgChart = sanitizePortableOrgChart(selectedChart, group);
  if (hasOverride('orgChart') && selectedChart != null && !orgChart) throw invalidArgument('Invalid organization chart.');
  await validateSetupGroup(store.home, group);
  if (initialTask?.owner && !enabledMembers(group).some(m => m.id === initialTask.owner)) {
    throw invalidArgument('The initial task owner must be an enabled member of the new group.');
  }
  return {
    kind: 'create-group', workspaceId: workspaceId ?? '', groupName: group.name, reason,
    createGroup: { workspaceId, workspace: proposedWorkspace, plannedRootPath, orgChart,
      templateId, templateName: template?.name, group, initialTask, startMode },
  };
}

export async function prepareTeamPlan(store: GroupStore, project: Project, leadId: string,
  { members, reason }: GroupToolInput<'propose_team_plan'>): Promise<ApprovalDraft> {
  const { workspaceId, group } = project;
  const lead = group.members.find(m => m.id === leadId && m.id === group.leadMemberId && m.disabled !== true);
  if (!lead) throw forbidden('Only the group lead can propose a team.');
  const plannedGroup = groupDocument({ ...group, members: [...group.members, ...members] }, group);
  const catalog = await validateGroupToolConflicts(store.home, plannedGroup);
  const { workspace: { repos } } = await store.location(workspaceId);
  for (const member of members) {
    requireNewMemberId(member.id);
    validateMemberResources(catalog, member);
    validateWorktreeRepos(repos, member.worktrees ?? []);
  }
  return { kind: 'team-plan', workspaceId, groupName: group.name, reason,
    teamPlan: { proposedBy: lead.id, proposedByName: lead.name, members } };
}

async function startMember({ chat: { delivery } }: SecretaryToolsDeps, workspaceId: string, memberId: string) {
  await delivery.members.start({ workspaceId, memberId });
  delivery.kick(workspaceId, memberId);
}

export async function applySetupApproval(deps: SecretaryToolsDeps, approval: SecretaryApproval): Promise<SetupResult> {
  const { chat, tasks, item } = deps;
  if (approval.kind === 'create-group' && approval.createGroup) {
    const { workspaceId: existingId, workspace, plannedRootPath, orgChart, group, initialTask, startMode } = approval.createGroup;
    await validateSetupGroup(chat.store.home, group);
    const create = (target: typeof workspace) => chat.store.create({ workspaceId: existingId, workspace: target,
      group: { ...group, secretaryId: item.id } });
    const { workspaceId } = workspace && !workspace.rootPath && plannedRootPath
      ? await create({ ...workspace, ...await approvedWorkspaceLocation(chat.store.home, plannedRootPath, workspace.storageParentDir) })
      : await create(workspace);
    const result: SetupResult = { workspaceId, createdGroup: true, startedMembers: [], failedStarts: [] };
    const chartSaved = await deps.onGroupCreated?.(workspaceId, orgChart);
    if (orgChart != null && !chartSaved) result.error = '组织架构落盘失败。';
    if (initialTask) {
      try {
        const name = await resolveSecretaryDisplayName(chat.store.home, await item.requireConfig());
        const { step } = await tasks.assign({ workspaceId, title: initialTask.title, note: initialTask.note,
          owner: initialTask.owner ?? group.leadMemberId, status: 'queued', notify: true }, { kind: 'secretary', id: item.id, name });
        result.initialTaskId = step.id;
      } catch (error) {
        return { ...result, error: (result.error ?? '') + '初始任务交办失败：' + messageOf(error) };
      }
    }
    const targets = startMode === 'all' ? enabledMembers(group).map(m => m.id) : startMode === 'lead' ? [group.leadMemberId] : [];
    for (const memberId of targets) {
      try {
        await startMember(deps, workspaceId, memberId);
        result.startedMembers!.push(memberId);
      } catch (error) {
        result.failedStarts!.push({ memberId, error: messageOf(error) });
      }
    }
    return result;
  }
  if (approval.kind !== 'team-plan' || !approval.teamPlan) throw invalidArgument('Approval setup details are missing.');
  const { workspaceId } = approval;
  const addedMembers: string[] = [], startedMembers: string[] = [];
  const failedMembers: { memberId: string; error: string }[] = [], failedStarts: { memberId: string; error: string }[] = [];
  for (const member of approval.teamPlan.members) {
    try {
      await chat.addMemberInternal(workspaceId, { ...member, start: false }, group => {
        if (group.secretaryId !== item.id) throw forbidden('This project group is not assigned to this secretary.');
      });
      addedMembers.push(member.id);
    } catch (error) {
      failedMembers.push({ memberId: member.id, error: messageOf(error) });
      continue;
    }
    if (member.start !== false) {
      try {
        await startMember(deps, workspaceId, member.id);
        startedMembers.push(member.id);
      } catch (error) {
        failedStarts.push({ memberId: member.id, error: messageOf(error) });
      }
    }
  }
  return { workspaceId, addedMembers, failedMembers,
    ...(startedMembers.length ? { startedMembers } : {}), ...(failedStarts.length ? { failedStarts } : {}),
    ...(!addedMembers.length && failedMembers.length ? { error: '组队方案未能加入任何成员。' } : {}) };
}

export function setupResultText(approval: SecretaryApproval) {
  const { result } = approval;
  const startFailures = result?.failedStarts?.map(({ memberId, error }) => `${memberId}（${error}）`).join('、');
  const startSummary = startFailures ? ' 启动失败：' + startFailures + '。' : '';
  if (approval.kind === 'create-group') {
    return '已建成。' + (result?.initialTaskId ? ` 初始任务 #${result.initialTaskId} 已入队。` : '')
      + (result?.startedMembers?.length ? ` 已启动 ${result.startedMembers.length} 位成员。` : '')
      + startSummary;
  }
  const added = result?.addedMembers ?? [], failures = result?.failedMembers ?? [];
  return `已加入 ${added.length} 位成员${added.length ? '：' + added.join('、') : ''}。`
    + (failures.length ? ' 未能加入：' + failures.map(({ memberId, error }) => `${memberId}（${error}）`).join('、') + '。' : '')
    + startSummary;
}

export async function appendTeamSummary(
  { store, delivery, idleWatch }: { store: GroupStore; delivery: DeliveryQueue; idleWatch: IdleWatcher }, approval: SecretaryApproval,
) {
  if (approval.kind !== 'team-plan') return;
  const text = approval.status === 'rejected'
    ? `组队方案已拒绝${approval.result?.note ? `：${approval.result.note}` : '。'}`
    : approval.result?.addedMembers ? '组队方案：' + setupResultText(approval) : undefined;
  if (!text) return;
  const queued = await store.queue.run(approval.workspaceId, async () => {
    const project = await store.workspaceGroup(approval.workspaceId);
    if (!project) return;
    const snapshot = await store.history(project), messageId = randomUUID();
    const lead = project.group.leadMemberId;
    const message = await store.append(snapshot, {
      type: 'message', from: 'system', text, mentions: [lead], rootUserMessageId: messageId,
    }, messageId) as Message;
    if ((project.group.lifecycle ?? 'active') !== 'active') return;
    await store.append(snapshot, { type: 'delivery', messageId, to: lead, auto: false, status: 'queued' });
    return { workspaceId: project.workspaceId, lead, message };
  });
  if (queued) {
    delivery.kick(queued.workspaceId, queued.lead);
    await idleWatch.notifyActivity(queued.workspaceId, queued.message);
  }
}
