import { randomUUID } from 'node:crypto';
import { failedPrecondition, invalidArgument, isVortexError, notFound } from '@hikoo-core/ai-law-contracts';
import { readCatalog } from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import type { Chat } from './chat.js';
import type { initialTaskSchema, startModeSchema } from './contract.js';
import { safeFailureReason } from './delivery-errors.js';
import { MAX_STEPS, STEP_STATUSES, optionalDocName, optionalSingleLine, readProgress, singleLine, writeProgressPatch,
  type ProgressDocument, type ProgressStep } from './progress.js';
import { deliveries, memberDisplayName, memberRef, resolveMemberIdentityName, SECRETARY_ID, type Message, type SecretaryAuthor } from './rules.js';
import { enabledMembers, isActiveGroup, type GroupHistory, type Project, type ProjectGroup } from './store.js';

const taskFields = { workspaceId: hikooIdSchema, note: optionalSingleLine('step.note', 240) };
const ownerFields = { owner: hikooIdSchema, notify: z.boolean().default(true) };
const stepId = nonEmptyStringSchema;
export const taskAssignSchema = z.strictObject({ ...taskFields, ...ownerFields, title: singleLine('step.title', 160),
  doc: optionalDocName, status: z.enum(['queued', 'in_progress']).default('queued') });
export const taskReassignSchema = z.strictObject({ ...taskFields, ...ownerFields, stepId });
export const taskSetStatusSchema = z.strictObject({ ...taskFields, stepId, status: z.enum(STEP_STATUSES).optional(),
  startOwner: z.boolean().optional(), expectedOwner: hikooIdSchema.optional() });

export type TaskActor = { kind: 'user' } | { kind: 'secretary'; author: SecretaryAuthor };

function taskOwner(group: ProjectGroup, owner: string | undefined, starting = false) {
  const member = group.members.find(m => m.id === owner);
  if (!member) {
    if (starting) throw invalidArgument('该任务未指定本组有效负责人，无法启动。', { code: 'INVALID_TASK_OWNER' });
    throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
  }
  if (member.disabled === true) throw failedPrecondition('Member is disabled.', { code: 'MEMBER_DISABLED', memberId: member.id });
  return member.id;
}

async function taskProgress(root: string) {
  const { progress, error } = await readProgress(root);
  if (error !== undefined) throw failedPrecondition(error);
  return progress;
}

async function findStep(root: string, stepId: string) {
  const progress = await taskProgress(root), index = progress?.steps.findIndex(step => step.id === stepId) ?? -1;
  if (!progress || index < 0) throw notFound('Step not found.', { code: 'STEP_NOT_FOUND', stepId });
  return { progress, index, step: progress.steps[index] };
}

function writeStep(root: string, current: ProgressDocument, index: number, step: ProgressStep, actor?: TaskActor) {
  const steps = current.steps.slice();
  steps[index] = step;
  return writeProgressPatch(root, { steps }, actor?.kind === 'secretary' ? SECRETARY_ID : 'user', current);
}

const ownerChanged = (expectedOwner: string, currentOwner?: string) =>
  failedPrecondition('该任务负责人已变更，请刷新后重新确认启动。', { code: 'TASK_OWNER_CHANGED', expectedOwner, currentOwner });

export class Tasks {
  constructor(private readonly chat: Chat) {}

  async assignInitialTask({ workspaceId, group }: Pick<Project, 'workspaceId' | 'group'>,
    task?: z.output<typeof initialTaskSchema>, actor?: TaskActor) {
    if (!task) return {};
    try {
      const { step } = await this.assign({ workspaceId, ...task, owner: task.owner ?? group.leadMemberId,
        status: 'queued', notify: true }, actor);
      return { initialTaskId: step.id };
    } catch (error) {
      const initialTaskError = isVortexError(error) && error.details?.code === 'TASK_LIMIT_REACHED' ? error.message
        : safeFailureReason(error, '初始任务交办失败，请在项目组内重试。');
      return { initialTaskError };
    }
  }

  async startNewGroupMembers(workspaceId: string, startMode: z.output<typeof startModeSchema> = 'none') {
    const startedMembers: string[] = [], failedStarts: { memberId: string; error: string }[] = [];
    const { delivery, store } = this.chat;
    const project = await store.project(workspaceId);
    if (!isActiveGroup(project)) return { startedMembers, failedStarts, startDeferred: startMode !== 'none' };
    const { group } = project;
    const targets = startMode === 'all' ? enabledMembers(group).map(member => member.id)
      : startMode === 'lead' ? [group.leadMemberId] : [];
    for (const memberId of targets) {
      try {
        await delivery.members.start({ workspaceId, memberId }, { validateWake: current => {
          if (!isActiveGroup(current)) throw failedPrecondition('请先恢复项目组再启动成员。');
        } });
        delivery.kick(workspaceId, memberId);
        startedMembers.push(memberId);
      } catch (error) {
        failedStarts.push({ memberId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { startedMembers, failedStarts };
  }

  async assign({ workspaceId, owner, title, note, doc, status, notify }: z.output<typeof taskAssignSchema>, actor?: TaskActor) {
    const { store } = this.chat;
    const result = await store.queue.run(workspaceId, async () => {
      const project = await store.project(workspaceId);
      taskOwner(project.group, owner);
      const current = await taskProgress(project.root), steps = current?.steps ?? [];
      if (steps.length >= MAX_STEPS) {
        throw failedPrecondition('当前进展栏已达 30 项任务上限，请先清理已完成项后再交办。', { code: 'TASK_LIMIT_REACHED', maxSteps: MAX_STEPS });
      }
      const initial = current ? {} : {
        title: Array.from(project.group.name.replace(/[\x00\r\n]+/g, ' ').trim()).slice(0, 160).join('') || title,
        status: 'in_progress' as const,
      };
      const progress = await writeProgressPatch(project.root, { ...initial, steps: [...steps, { title, owner, note, doc, status }] },
        actor?.kind === 'secretary' ? SECRETARY_ID : 'user', current);
      const step = progress.steps.at(-1)!;
      const notified = notify ? await this.queueNotice(await store.history(project), step.id, owner, [
        '[任务交办 #' + step.id + '] ' + title, note && '说明：' + note, doc && '文档：docs/' + doc,
      ], actor) : undefined;
      return { progress, step, notified };
    });
    return this.assignmentResult(workspaceId, owner, result);
  }

  async reassign({ workspaceId, stepId, owner, note, notify }: z.output<typeof taskReassignSchema>, actor?: TaskActor) {
    const { store } = this.chat;
    const { previousOwner, ...result } = await store.queue.run(workspaceId, async () => {
      const project = await store.project(workspaceId);
      taskOwner(project.group, owner);
      const { progress: current, index, step: previous } = await findStep(project.root, stepId);
      const previousOwner = previous.owner, step = { ...previous, owner, ...(note !== undefined ? { note } : {}) };
      const progress = await writeStep(project.root, current, index, step, actor);
      const snapshot = await store.history(project);
      await this.supersedeQueuedTask(snapshot, stepId);
      const cc = previousOwner !== owner && project.group.members.some(m => m.id === previousOwner && m.disabled !== true) ? previousOwner : undefined;
      const notified = notify ? await this.queueNotice(snapshot, stepId, owner, [
        '[任务改派 #' + step.id + '] ' + step.title, previousOwner && '原负责人：' + previousOwner, note && '说明：' + note,
      ], actor, cc) : undefined;
      return { progress, step, notified, previousOwner };
    });
    return { ...await this.assignmentResult(workspaceId, owner, result), ...(previousOwner ? { previousOwner } : {}) };
  }

  async setStatus({ workspaceId, stepId, status, note, startOwner, expectedOwner }: z.output<typeof taskSetStatusSchema>, actor?: TaskActor) {
    const nextStatus = startOwner ? 'in_progress' : status;
    if (nextStatus === undefined) throw invalidArgument('status is required unless startOwner is true.');
    const { store, delivery } = this.chat;
    let startedOwner: string | undefined;
    if (startOwner) {
      const project = await store.project(workspaceId), { step } = await findStep(project.root, stepId);
      if (expectedOwner && step.owner !== expectedOwner) throw ownerChanged(expectedOwner, step.owner);
      startedOwner = taskOwner(project.group, step.owner, true);
      await delivery.members.start({ workspaceId, memberId: startedOwner });
    }
    const { ownerMemberId, ...result } = await store.queue.run(workspaceId, async () => {
      const project = await store.project(workspaceId);
      const { progress: current, index, step: previous } = await findStep(project.root, stepId);
      if (startedOwner && previous.owner !== startedOwner) throw ownerChanged(startedOwner, previous.owner);
      const step = { ...previous, status: nextStatus, ...(note !== undefined ? { note } : {}) };
      const ownerMemberId = step.owner && project.group.members.some(m => m.id === step.owner) ? step.owner : undefined;
      const progress = await writeStep(project.root, current, index, step, actor);
      if (nextStatus === 'done') await this.supersedeQueuedTask(await store.history(project), stepId);
      return { progress, step, ownerMemberId };
    });
    await this.progressChanged(workspaceId, undefined, startedOwner, ownerMemberId);
    return { ...result, ...(startedOwner ? { started: true } : {}) };
  }

  async overview(workspaceIds?: readonly string[]) {
    if (workspaceIds?.length === 0) return { groups: [] };
    const { store } = this.chat;
    const projects = workspaceIds === undefined ? (await store.listGroupRows()).projects
      : (await Promise.all([...new Set(workspaceIds)].map(id => store.workspaceGroup(id).catch(() => undefined))))
        .filter(project => project !== undefined);
    const { resources } = await readCatalog(store.home, ['identity', 'harness']);
    return { groups: await Promise.all(projects.map(async ({ workspaceId, root, group }) => {
      const { progress } = await readProgress(root);
      const members = enabledMembers(group).map(member => ({
        id: member.id, name: memberDisplayName(member, resolveMemberIdentityName(member, resources)), ...memberRef(member),
      }));
      return { workspaceId, groupName: group.name, status: progress?.status ?? null, members,
        steps: (progress?.steps ?? []).map(({ id, title, status, owner }) => ({ id, title, status, ...(owner ? { owner } : {}) })) };
    })) };
  }

  private async supersedeQueuedTask(snapshot: GroupHistory, stepId: string) {
    const taskMessages = new Set(snapshot.events.filter(event =>
      event.type === 'message' && (event as Message).xTask?.stepId === stepId).map(event => event.id));
    for (const { messageId, to, auto, status } of deliveries(snapshot.events).values()) {
      if (status === 'queued' && taskMessages.has(messageId)) {
        await this.chat.store.append(snapshot, { type: 'delivery', messageId, to, auto, status: 'failed', reason: 'TASK_SUPERSEDED' });
      }
    }
  }

  private async queueNotice(snapshot: GroupHistory, stepId: string, owner: string, lines: (string | undefined)[], actor?: TaskActor, cc?: string) {
    const id = randomUUID();
    const author = actor?.kind === 'secretary' ? actor.author : undefined;
    const { message } = await this.chat.appendMessage(snapshot, { id, type: 'message', seq: 0, ts: '', from: author ? SECRETARY_ID : 'user',
      text: lines.filter(Boolean).join('\n'), mentions: [owner], ...(cc ? { cc: [cc] } : {}),
      ...(author ? { xSecretary: author } : {}), rootUserMessageId: id, xTask: { stepId } });
    return message;
  }

  private progressChanged(workspaceId: string, notified?: Message, memberId?: string, activityMemberId = memberId) {
    this.chat.store.changed(workspaceId, { progressChanged: true });
    return this.chat.finishUserActivity(workspaceId, notified, memberId, activityMemberId);
  }

  private async assignmentResult(workspaceId: string, owner: string, { progress, step, notified }: {
    progress: ProgressDocument; step: ProgressStep; notified?: Message;
  }) {
    await this.progressChanged(workspaceId, notified, notified ? owner : undefined, owner);
    const targetState = await this.chat.delivery.members.liveStatus(workspaceId, owner)
      .then(({ status }) => status.state, () => 'unknown' as const);
    return { progress, step, ...(notified ? { message: { id: notified.id, seq: notified.seq } } : {}),
      targetState, needsStart: targetState === 'stopped' || targetState === 'exited' || targetState === 'error' };
  }
}
