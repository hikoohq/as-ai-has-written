import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failedPrecondition, forbidden, notFound, type NotificationUpsertInput, type SandboxPolicy } from '@hikoo-core/ai-law-contracts';
import { readCatalog, resolveSandboxPolicy, resolveWorkspaceExtraWritePaths } from '@hikoo-core/ai-scroll-spec';
import { hikooIdSchema, nonEmptyStringSchema, readJsonFile, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { deliveryKey } from './chat-events.js';
import type { GroupToolInput } from './contract.js';
import type { DeliveryQueue } from './delivery.js';
import { memberWakeCancelled } from './members.js';
import { readProgress } from './progress.js';
import { deliveries, memberDisplayName, pair, resolveMemberIdentityName, type Message } from './rules.js';
import { id, isActiveGroup, type GroupStore, type Project, type ProjectGroupMember } from './store.js';

export interface BoundaryApprovalGrants {
  fileScope?: 'workspace-plus' | 'full-machine';
  extraWritePaths?: string[];
  localPortMode?: 'all-local';
  allowedLocalPorts?: number[];
  seatPermission?: { memberId: string; permissionMode: 'edits' | 'full-access' };
}

export function boundaryGrantsTouchSandbox(grants: BoundaryApprovalGrants) {
  return grants.fileScope !== undefined || Boolean(grants.extraWritePaths?.length) ||
    grants.localPortMode !== undefined || Boolean(grants.allowedLocalPorts?.length);
}

export interface BoundaryApprovalAssignee {
  secretaryId: string;
  secretaryName: string;
}

export interface BoundaryApprovalDecider {
  kind: 'user' | 'secretary';
  secretaryId?: string;
  secretaryName?: string;
}

export interface BoundaryApprovalRecord {
  id: string;
  workspaceId: string;
  requestedBy: { memberId: string; memberName: string };
  reason: string;
  grants: BoundaryApprovalGrants;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  decidedAt?: string;
  assignedSecretary?: BoundaryApprovalAssignee;
  decidedBy?: BoundaryApprovalDecider;
  decisionNote?: string;
}

export const boundaryApprovalDecideInput = z.strictObject({
  workspaceId: hikooIdSchema, approvalId: nonEmptyStringSchema, decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(500).optional(),
});

const pluginId = 'hikoo.as-ai-has-written';
const notificationKey = ({ workspaceId, id }: BoundaryApprovalRecord) => 'system:BOUNDARY_APPROVAL:' + workspaceId + ':' + id;
type SeatPermission = NonNullable<BoundaryApprovalGrants['seatPermission']>;
type PermissionMode = ProjectGroupMember['permissionMode'];
type GrantWrite = {
  sandbox?: { before: SandboxPolicy; patch: SandboxPolicy };
  seat?: SeatPermission & { before: NonNullable<PermissionMode> | null };
};
type StoredApproval = BoundaryApprovalRecord & { grantWrite?: GrantWrite; refreshMemberIds?: string[] };
type BoundarySecretaryRelay = {
  assignee: (secretaryId: string, grants: BoundaryApprovalGrants) => Promise<BoundaryApprovalAssignee | undefined>;
  enqueue: (project: Project, record: BoundaryApprovalRecord, secretaryId: string) => Promise<boolean>;
  notify: (secretaryId: string, text: string, requireEnabled: boolean) => Promise<void>;
};

function decisionActor(record: BoundaryApprovalRecord) {
  const { decidedBy } = record;
  return decidedBy?.kind === 'secretary' ? `秘书「${decidedBy.secretaryName || decidedBy.secretaryId}」` : '用户';
}

export function boundaryApprovalAlreadyDecided(item: BoundaryApprovalRecord) {
  return { item, applied: false as const,
    summary: item.status === 'expired' ? '权限申请已失效。'
      : `${decisionActor(item)}已${item.status === 'approved' ? '批准' : '拒绝'}权限申请。本次未重复执行。` };
}

const publicRecord = ({ grantWrite, refreshMemberIds, ...record }: StoredApproval): BoundaryApprovalRecord => record;

function restoreGrantedEntries<T>(current: T[], before: T[] = [], patch?: T[]) {
  if (!patch) return;
  if (isDeepStrictEqual(current, patch)) return isDeepStrictEqual(current, before) ? undefined : before;
  const granted = new Set(patch.filter(value => !before.includes(value)));
  const retained = current.filter(value => !granted.has(value));
  return retained.length < current.length ? retained : undefined;
}

export class BoundaryApprovals {
  private relay?: BoundarySecretaryRelay;
  private readonly backgroundTasks = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly store: GroupStore, private readonly delivery: DeliveryQueue,
    private readonly applySeatPermission: (project: Project, memberId: string, patch: { permissionMode: PermissionMode }) => Promise<void>) {}

  attachSecretaryRelay(relay: BoundarySecretaryRelay) { this.relay = relay; }

  private file(workspaceId: string) {
    return join(this.store.home, 'plugins', pluginId, 'data', 'boundary-approvals', id(workspaceId) + '.json');
  }

  private async save(workspaceId: string, records: StoredApproval[]) {
    const file = this.file(workspaceId);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(file, records, { mode: 0o600 });
  }

  private read(workspaceId: string) {
    return readJsonFile<StoredApproval[]>(this.file(workspaceId), []);
  }

  private async completed(project?: Project) {
    return project !== undefined && (project.group.lifecycle === 'completed' ||
      (await readProgress(project.root)).progress?.status === 'completed');
  }

  async list(workspaceId: string) {
    const items = await this.read(workspaceId);
    if (!items.some(item => item.status === 'pending') || !await this.completed(await this.store.workspaceGroup(workspaceId)))
      return { items: items.map(publicRecord) };
    return { items: (await this.closePending(workspaceId)).map(publicRecord) };
  }

  async requireRecord(workspaceId: string, approvalId: string) {
    const { items } = await this.list(workspaceId);
    const record = items.find(row => row.id === approvalId);
    if (!record) throw notFound('未找到权限申请。');
    return record;
  }

  // Secretary preflight may already hold the store queue.
  async peekRecord(workspaceId: string, approvalId: string): Promise<BoundaryApprovalRecord> {
    const record = (await this.read(workspaceId)).find(row => row.id === approvalId);
    if (!record) throw notFound('未找到权限申请。');
    const visible = publicRecord(record);
    if (record.status === 'pending' && await this.completed(await this.store.workspaceGroup(workspaceId)))
      return { ...visible, status: 'expired' };
    return visible;
  }

  private async expirePending(workspaceId: string, items: StoredApproval[]) {
    const pending = items.filter(item => item.status === 'pending');
    if (!pending.length) return;
    const decidedAt = new Date().toISOString();
    for (const item of pending) {
      item.status = 'expired';
      item.decidedAt = decidedAt;
    }
    await this.save(workspaceId, items);
    this.store.changed(workspaceId, { groupChanged: true });
    await Promise.all(pending.map(item => this.notify('notifications.resolve', { dedupKey: notificationKey(item) })));
  }

  closePending(workspaceId: string) {
    return this.store.queue.run(workspaceId, async () => {
      const items = await this.read(workspaceId);
      if (items.some(item => item.status === 'pending') && await this.completed(await this.store.workspaceGroup(workspaceId)))
        await this.expirePending(workspaceId, items);
      return items;
    });
  }

  // Completion and archive writers already hold the workspace queue.
  async closePendingUnderLock(workspaceId: string) {
    await this.expirePending(workspaceId, await this.read(workspaceId));
  }

  async discardWorkspace(workspaceId: string) {
    const items = await this.read(workspaceId);
    if (!items.length) return;
    await this.save(workspaceId, []);
    await Promise.all(items.filter(item => item.status === 'pending').map(item =>
      this.notify('notifications.resolve', { dedupKey: notificationKey(item) })));
  }

  async request(project: Project, memberId: string, { reason, seatPermission, extraWritePaths, allowedLocalPorts, ...scope }:
    GroupToolInput<'request_boundary_access'>) {
    const { workspaceId, group } = project;
    this.store.requireGroupAvailable(workspaceId);
    if (await this.completed(project)) throw failedPrecondition('项目组已结项，权限申请已关闭。');
    const member = group.members.find(row => row.id === memberId)!;
    const targetId = seatPermission?.memberId ?? memberId;
    if (seatPermission && targetId !== memberId && memberId !== group.leadMemberId)
      throw forbidden('只有项目组负责人可以替其他席位申请权限。');
    if (seatPermission && !group.members.some(row => row.id === targetId)) throw notFound('未找到要申请权限的成员。');
    const grants: BoundaryApprovalGrants = {
      ...scope,
      ...(extraWritePaths && { extraWritePaths: (await resolveWorkspaceExtraWritePaths(extraWritePaths, this.store.home)).sort() }),
      ...(allowedLocalPorts && { allowedLocalPorts: [...new Set(allowedLocalPorts)].sort((a, b) => a - b) }),
      ...(seatPermission && { seatPermission: { memberId: targetId, permissionMode: seatPermission.permissionMode } }),
    };
    const items = await this.read(workspaceId);
    const existing = items.find(item => item.status === 'pending' && item.requestedBy.memberId === memberId && isDeepStrictEqual(item.grants, grants));
    if (existing) return { record: publicRecord(existing), isNew: false };
    const { resources } = await readCatalog(this.store.home, ['identity', 'harness']);
    const memberName = memberDisplayName(member, resolveMemberIdentityName(member, resources));
    const record: BoundaryApprovalRecord = { id: randomUUID(), workspaceId, requestedBy: { memberId, memberName },
      reason, grants, status: 'pending', createdAt: new Date().toISOString() };
    const assigned = group.secretaryId && await this.relay?.assignee(group.secretaryId, grants);
    if (assigned) record.assignedSecretary = assigned;
    await this.save(workspaceId, [...items, record]);
    this.store.changed(workspaceId, { groupChanged: true });
    return { record, isNew: true };
  }

  async canDeliverReview(workspaceId: string, approvalId: string, secretaryId: string) {
    const record = (await this.read(workspaceId)).find(row => row.id === approvalId);
    if (record?.status !== 'pending' || record.assignedSecretary?.secretaryId !== secretaryId) return false;
    const project = await this.store.workspaceGroup(workspaceId);
    return project?.group.secretaryId === secretaryId && !!await this.relay?.assignee(secretaryId, record.grants);
  }

  async routeReview(workspaceId: string, approvalId: string, assignedSecretaryId?: string) {
    if (!assignedSecretaryId) return this.handoffToUser(workspaceId, approvalId);
    const route = await this.store.queue.run(async () => {
      const items = await this.read(workspaceId);
      const record = items.find(row => row.id === approvalId);
      if (record?.status !== 'pending' || record.assignedSecretary?.secretaryId !== assignedSecretaryId) return;
      const project = await this.store.workspaceGroup(workspaceId), relay = this.relay;
      const primary = project?.group.secretaryId;
      const assignee = primary && await relay?.assignee(primary, record.grants);
      if (!project || !relay || !assignee) return { handoff: assignedSecretaryId };
      const { secretaryId } = assignee;
      if (secretaryId !== assignedSecretaryId) {
        record.assignedSecretary = assignee;
        await this.save(workspaceId, items);
        this.store.changed(workspaceId, { groupChanged: true });
      }
      const accepted = await relay.enqueue(project, publicRecord(record), secretaryId).catch(error => {
        this.delivery.logger.warn('Could not relay the boundary approval to its secretary.', { workspaceId, approvalId, message: String(error) });
        return false;
      });
      if (!accepted) return { handoff: secretaryId };
      const { memberName } = record.requestedBy;
      return { secretaryId,
        text: `[抄送 · 发给秘书] 「${project.group.name}」的 ${memberName} 申请调整访问范围（理由：${record.reason}）。秘书正在审核处理，您知悉即可（如需干预可随时在 Hikoo 接管）。` };
    });
    if (route?.handoff) await this.handoffToUser(workspaceId, approvalId, route.handoff);
    else if (route?.secretaryId) await this.channelNotice(route.secretaryId, route.text);
  }

  async handoffToUser(workspaceId: string, approvalId: string, assignedSecretaryId?: string) {
    const notice = await this.store.queue.run(workspaceId, async () => {
      const items = await this.read(workspaceId);
      const record = items.find(row => row.id === approvalId);
      if (record?.status !== 'pending' || record.assignedSecretary?.secretaryId !== assignedSecretaryId) return;
      const project = await this.store.workspaceGroup(workspaceId);
      if (!project) return;
      if (record.assignedSecretary) {
        delete record.assignedSecretary;
        await this.save(workspaceId, items);
        this.store.changed(workspaceId, { groupChanged: true });
      }
      const { group } = project, { memberName } = record.requestedBy;
      const body = `「${group.name}」的 ${memberName} 申请调整访问范围。`;
      await this.notify('notifications.upsert', {
        dedupKey: notificationKey(record), category: 'system', severity: 'info', title: '项目组权限申请',
        body: body + record.reason,
        actions: [{ kind: 'navigate', label: '查看权限申请', payload: { pageId: 'written-chat', section: 'chat', workspaceId } }],
      });
      return { secretaryId: group.secretaryId, text: `[需您处理 · 待您审批] ${body}理由：${record.reason}。请在 Hikoo 中确认处理。` };
    });
    if (notice?.secretaryId)
      await this.channelNotice(notice.secretaryId, notice.text, notice.secretaryId !== assignedSecretaryId);
  }

  private async channelNotice(secretaryId: string, text: string, requireEnabled = true) {
    await this.relay?.notify(secretaryId, text, requireEnabled).catch(error =>
      this.delivery.logger.warn('Could not send the boundary approval channel notice.', { secretaryId, message: String(error) }));
  }

  async decide({ workspaceId, approvalId, decision, note }: z.output<typeof boundaryApprovalDecideInput>,
    decidedBy: BoundaryApprovalDecider = { kind: 'user' }, authorize?: (record: BoundaryApprovalRecord, project: Project) => Promise<void>) {
    const { record, applied } = await this.store.queue.run(workspaceId, async () => {
      this.store.requireGroupAvailable(workspaceId);
      const items = await this.read(workspaceId);
      await this.recoverGrantWrites(workspaceId, items);
      let record = items.find(row => row.id === approvalId);
      if (!record) throw notFound('未找到权限申请。');
      const snapshot = await this.store.snapshot(workspaceId);
      await authorize?.(record, snapshot);
      if (record.status === 'expired') throw failedPrecondition('项目组权限申请已关闭。');
      if (record.status === 'pending' && await this.completed(snapshot)) {
        await this.expirePending(workspaceId, items);
        throw failedPrecondition('项目组权限申请已关闭。');
      }
      const applied = record.status === 'pending';
      if (applied) {
        const decided: StoredApproval = { ...record, status: decision === 'approve' ? 'approved' : 'rejected',
          decidedAt: new Date().toISOString(), decidedBy, ...(note !== undefined && { decisionNote: note }) };
        if (decided.status === 'approved') {
          const { seatPermission } = record.grants;
          const memberIds = boundaryGrantsTouchSandbox(record.grants) ? snapshot.group.members.map(row => row.id)
            : seatPermission ? [seatPermission.memberId] : [];
          if (memberIds.length) decided.refreshMemberIds = memberIds;
        }
        const grants = decision === 'approve' ? await this.prepareGrantWrite(snapshot, record.grants) : undefined;
        if (grants) {
          // Keep the compensation on disk until the decision commits, including across a reload.
          record.grantWrite = grants;
          await this.save(workspaceId, items);
        }
        try {
          if (grants?.sandbox) await this.writeSandbox(workspaceId, grants.sandbox.patch);
          if (grants?.seat) await this.applySeatPermission(snapshot, grants.seat.memberId, { permissionMode: grants.seat.permissionMode });
          await this.save(workspaceId, items.map(row => row.id === approvalId ? decided : row));
        } catch (error) {
          if (grants) await this.recoverGrantWrites(workspaceId, items);
          throw error;
        }
        record = decided;
        this.store.changed(workspaceId, { groupChanged: true });
      }
      const { memberId } = record.requestedBy;
      const member = snapshot.group.members.find(row => row.id === memberId && row.disabled !== true);
      const existing = snapshot.events.find(row => row.type === 'message' && row.id === approvalId) as Message | undefined;
      const approved = record.status === 'approved';
      const actor = decisionActor(record);
      const noteSuffix = record.decisionNote ? `（${record.decisionNote}）` : '';
      if (!existing) await this.store.append(snapshot, {
        type: 'message', from: 'system', rootUserMessageId: approvalId, mentions: member ? [memberId] : [],
        ...(snapshot.group.leadMemberId !== memberId && { cc: [snapshot.group.leadMemberId] }),
        text: approved ? `@${memberId} ${actor}已批准权限申请${noteSuffix}，可以按更新后的工作区策略继续。`
          : `@${memberId} ${actor}已拒绝权限申请${noteSuffix}，请在现有访问范围内调整方案。`,
      }, approvalId);
      const delivery = deliveries(snapshot.events).get(pair(approvalId, memberId));
      if (member && !delivery) {
        await this.store.append(snapshot, { type: 'delivery', messageId: approvalId, to: memberId, auto: false, status: 'queued', reason: 'USER_QUEUED' });
        this.store.changed(workspaceId, { chatChanged: true });
      }
      const wake = member && isActiveGroup(snapshot) && (!delivery || (record.refreshMemberIds && delivery.status === 'queued'));
      this.runPostDecisionWake(workspaceId, approvalId, wake ? memberId : undefined, record.refreshMemberIds);
      return { record: publicRecord(record), applied };
    });
    await this.notify('notifications.resolve', { dedupKey: notificationKey(record) });
    return applied ? { item: record } : boundaryApprovalAlreadyDecided(record);
  }

  private runPostDecisionWake(workspaceId: string, approvalId: string, memberId?: string, refreshMembers?: string[]) {
    if (this.disposed || this.backgroundTasks.has(approvalId) || (!memberId && !refreshMembers?.length)) return;
    const task = (async () => {
      if (refreshMembers?.length) {
        await this.delivery.members.invalidateWorkspaceSandbox(workspaceId, refreshMembers);
        await this.store.queue.run(workspaceId, async () => {
          const items = await this.read(workspaceId);
          const record = items.find(row => row.id === approvalId);
          if (!record?.refreshMemberIds) return;
          delete record.refreshMemberIds;
          await this.save(workspaceId, items);
        });
      }
      if (!memberId || this.disposed) return;
      const validateWake = async (project: Project) => {
        const member = project.group.members.find(row => row.id === memberId);
        if (this.disposed || !isActiveGroup(project) || this.store.isArchiving(workspaceId) || this.store.isDeleting(workspaceId) ||
            !member || member.disabled || member.fallbackRun?.stopped ||
            !await this.store.inspectEvents(project, log => log.queuedDeliveries.has(deliveryKey(approvalId, memberId))))
          throw memberWakeCancelled;
      };
      try {
        const project = await this.store.workspaceGroup(workspaceId);
        if (!project) return;
        await validateWake(project);
        await this.delivery.members.start({ workspaceId, memberId }, { allowRuntimeUnlock: false, retryBinding: true, validateWake });
      } catch (error) {
        if (error === memberWakeCancelled) return;
        this.delivery.logger.warn('Could not start the boundary approval recipient.', { workspaceId, memberId, message: String(error) });
      }
      if (!this.disposed) this.delivery.kick(workspaceId, memberId);
    })().catch(error => {
      this.delivery.logger.warn('Could not refresh the sandbox after a boundary approval.', { workspaceId, message: String(error) });
    }).finally(() => { this.backgroundTasks.delete(approvalId); });
    this.backgroundTasks.set(approvalId, task);
  }

  async dispose() {
    this.disposed = true;
    await Promise.allSettled(this.backgroundTasks.values());
  }

  private writeSandbox(workspaceId: string, sandbox: SandboxPolicy) {
    return this.store.host.callCapability('workspaces', 'workspaces.updateSandbox', { workspaceId, sandbox }, { pluginId: 'hikoo.library-of-ai' });
  }

  private async prepareGrantWrite(project: Project, grants: BoundaryApprovalGrants): Promise<GrantWrite | undefined> {
    const { workspaceId } = project;
    const { seatPermission, extraWritePaths, allowedLocalPorts, fileScope, localPortMode } = grants;
    const changes: GrantWrite = {};
    if (seatPermission) {
      const member = project.group.members.find(row => row.id === seatPermission.memberId);
      if (!member) throw notFound('未找到要调整权限的成员。');
      if (member.permissionMode !== seatPermission.permissionMode)
        changes.seat = { ...seatPermission, before: member.permissionMode ?? null };
    }
    if (boundaryGrantsTouchSandbox(grants)) {
      const { workspace } = await this.store.location(workspaceId);
      const effective = resolveSandboxPolicy(workspace.sandbox);
      const scope: typeof effective.fileScope = effective.fileScope === 'full-machine' || fileScope === 'full-machine' ? 'full-machine'
        : fileScope || extraWritePaths?.length ? 'workspace-plus' : effective.fileScope;
      const enablingExtraPaths = scope === 'workspace-plus' && effective.fileScope !== 'workspace-plus';
      const patch = {
        ...(scope !== effective.fileScope && { fileScope: scope }),
        ...((extraWritePaths?.length || enablingExtraPaths) && { extraWritePaths: [...new Set([...effective.extraWritePaths, ...(extraWritePaths ?? [])])] }),
        ...(allowedLocalPorts?.length && { allowedLocalPorts: [...new Set([...effective.allowedLocalPorts, ...allowedLocalPorts])] }),
        ...(localPortMode && localPortMode !== effective.localPortMode && { localPortMode }),
      };
      const keys = Object.keys(patch) as Array<keyof typeof patch>;
      const previous = { ...effective, extraWritePaths: workspace.sandbox?.extraWritePaths ?? effective.extraWritePaths };
      if (keys.some(key => !isDeepStrictEqual(patch[key], previous[key])))
        changes.sandbox = { patch, before: Object.fromEntries(keys.map(key => [key, previous[key]])) };
    }
    return changes.seat || changes.sandbox ? changes : undefined;
  }

  private async recoverGrantWrites(workspaceId: string, items: StoredApproval[]) {
    const unfinished = items.filter(record => record.grantWrite);
    if (!unfinished.length) return;
    try {
      for (const record of unfinished) {
        const { seat, sandbox } = record.grantWrite!;
        const writes = await Promise.allSettled([
          seat && this.restoreSeat(workspaceId, seat), sandbox && this.restoreSandbox(workspaceId, sandbox),
        ]);
        const failed = writes.find(row => row.status === 'rejected');
        if (failed) throw failed.reason;
        delete record.grantWrite;
      }
      await this.save(workspaceId, items);
    } catch (error) {
      this.delivery.logger.error('Could not roll back an unfinished boundary approval.', { workspaceId, message: String(error) });
      throw failedPrecondition('权限申请的变更回滚尚未完成，请重试。');
    }
  }

  private async restoreSeat(workspaceId: string, seat: NonNullable<GrantWrite['seat']>) {
    const project = await this.store.project(workspaceId);
    if (project.group.members.find(row => row.id === seat.memberId)?.permissionMode === seat.permissionMode)
      await this.applySeatPermission(project, seat.memberId, { permissionMode: seat.before ?? undefined });
  }

  private async restoreSandbox(workspaceId: string, { before, patch }: NonNullable<GrantWrite['sandbox']>) {
    const { workspace } = await this.store.location(workspaceId);
    const current = resolveSandboxPolicy(workspace.sandbox);
    const extraWritePaths = restoreGrantedEntries(workspace.sandbox?.extraWritePaths ?? [], before.extraWritePaths, patch.extraWritePaths);
    const allowedLocalPorts = restoreGrantedEntries(current.allowedLocalPorts, before.allowedLocalPorts, patch.allowedLocalPorts);
    const restore = {
      ...(patch.fileScope === current.fileScope && before.fileScope && { fileScope: before.fileScope }),
      ...(patch.localPortMode === current.localPortMode && before.localPortMode && { localPortMode: before.localPortMode }),
      ...(extraWritePaths && { extraWritePaths }), ...(allowedLocalPorts && { allowedLocalPorts }),
    };
    if (Object.keys(restore).length) await this.writeSandbox(workspaceId, restore);
  }

  private async notify(method: 'notifications.upsert' | 'notifications.resolve', input: NotificationUpsertInput | { dedupKey: string }) {
    await this.store.host.callCapability('hikoo.core', method, input).catch(error =>
      this.delivery.logger.warn('Could not update the boundary approval notification.', { dedupKey: input.dedupKey, message: String(error) }));
  }
}
