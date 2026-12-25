import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { failedPrecondition, forbidden, notFound, type NotificationUpsertInput, type SandboxPolicy } from '@hikoo-core/ai-law-contracts';
import { readCatalog, resolveSandboxPolicy, resolveWorkspaceExtraWritePaths } from '@hikoo-core/ai-scroll-spec';
import { readJsonFile, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import type { GroupToolInput } from './contract.js';
import type { DeliveryQueue } from './delivery.js';
import { readProgress } from './progress.js';
import { deliveries, memberDisplayName, pair, resolveMemberIdentityName, type Message } from './rules.js';
import { id, isActiveGroup, type GroupStore, type Project } from './store.js';

export interface BoundaryApprovalGrants {
  fileScope?: 'workspace-plus' | 'full-machine';
  extraWritePaths?: string[];
  localPortMode?: 'all-local';
  allowedLocalPorts?: number[];
  seatPermission?: { memberId: string; permissionMode: 'edits' | 'full-access' };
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
}

const pluginId = 'hikoo.as-ai-has-written';
const notificationKey = ({ workspaceId, id }: BoundaryApprovalRecord) => 'system:BOUNDARY_APPROVAL:' + workspaceId + ':' + id;
type SeatPermission = NonNullable<BoundaryApprovalGrants['seatPermission']>;

export class BoundaryApprovals {
  constructor(private readonly store: GroupStore, private readonly delivery: DeliveryQueue,
    private readonly applySeatPermission: (project: Project, memberId: string, patch: Pick<SeatPermission, 'permissionMode'>) => Promise<void>) {}

  private file(workspaceId: string) {
    return join(this.store.home, 'plugins', pluginId, 'data', 'boundary-approvals', id(workspaceId) + '.json');
  }

  private async save(workspaceId: string, records: BoundaryApprovalRecord[]) {
    const file = this.file(workspaceId);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(file, records, { mode: 0o600 });
  }

  private read(workspaceId: string) {
    return readJsonFile<BoundaryApprovalRecord[]>(this.file(workspaceId), []);
  }

  private async completed(project?: Project) {
    return project !== undefined && (project.group.lifecycle === 'completed' ||
      (await readProgress(project.root)).progress?.status === 'completed');
  }

  async list(workspaceId: string) {
    const items = await this.read(workspaceId);
    if (!items.some(item => item.status === 'pending') || !await this.completed(await this.store.workspaceGroup(workspaceId)))
      return { items };
    void this.closePending(workspaceId).catch(error =>
      this.delivery.logger.error('Could not close completed boundary approvals.', { workspaceId, message: String(error) }));
    const decidedAt = new Date().toISOString();
    return { items: items.map(item => item.status === 'pending' ? { ...item, status: 'expired' as const, decidedAt } : item) };
  }

  private async expirePending(workspaceId: string, items: BoundaryApprovalRecord[]) {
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
    });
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
    if (existing) return { approvalId: existing.id, status: 'pending' as const };
    const { resources } = await readCatalog(this.store.home, ['identity', 'harness']);
    const memberName = memberDisplayName(member, resolveMemberIdentityName(member, resources));
    const record: BoundaryApprovalRecord = { id: randomUUID(), workspaceId, requestedBy: { memberId, memberName },
      reason, grants, status: 'pending', createdAt: new Date().toISOString() };
    await this.save(workspaceId, [...items, record]);
    this.store.changed(workspaceId, { groupChanged: true });
    const notification: NotificationUpsertInput = {
      dedupKey: notificationKey(record), category: 'system', severity: 'info', title: '项目组权限申请',
      body: `「${group.name}」的 ${memberName} 申请调整访问范围。${reason}`,
      actions: [{ kind: 'navigate', label: '查看权限申请', payload: { pageId: 'written-chat', section: 'chat', workspaceId } }],
    };
    await this.notify('notifications.upsert', notification);
    return { approvalId: record.id, status: 'pending' as const };
  }

  async decide({ workspaceId, approvalId, decision }: { workspaceId: string; approvalId: string; decision: 'approve' | 'reject' }) {
    const { record, wakeMember, refreshing } = await this.store.queue.run(workspaceId, async () => {
      this.store.requireGroupAvailable(workspaceId);
      const items = await this.read(workspaceId);
      const record = items.find(row => row.id === approvalId);
      if (!record) throw notFound('未找到权限申请。');
      const snapshot = await this.store.snapshot(workspaceId);
      if (record.status === 'expired') throw failedPrecondition('项目组权限申请已关闭。');
      if (record.status === 'pending' && await this.completed(snapshot)) {
        await this.expirePending(workspaceId, items);
        throw failedPrecondition('项目组权限申请已关闭。');
      }
      let refreshing: Promise<void> | undefined;
      if (record.status === 'pending') {
        if (decision === 'approve') await this.applyGrants(snapshot, record.grants);
        record.status = decision === 'approve' ? 'approved' : 'rejected';
        record.decidedAt = new Date().toISOString();
        await this.save(workspaceId, items);
        if (record.status === 'approved') {
          const { seatPermission, ...workspaceGrants } = record.grants;
          const memberIds = Object.keys(workspaceGrants).length ? snapshot.group.members.map(row => row.id) : seatPermission ? [seatPermission.memberId] : [];
          refreshing = this.delivery.members.invalidateWorkspaceSandbox(workspaceId, memberIds);
        }
        this.store.changed(workspaceId, { groupChanged: true });
      }
      const { memberId } = record.requestedBy;
      const member = snapshot.group.members.find(row => row.id === memberId && row.disabled !== true);
      const existing = snapshot.events.find(row => row.type === 'message' && row.id === approvalId) as Message | undefined;
      const approved = record.status === 'approved';
      if (!existing) await this.store.append(snapshot, {
        type: 'message', from: 'system', rootUserMessageId: approvalId, mentions: member ? [memberId] : [],
        ...(snapshot.group.leadMemberId !== memberId && { cc: [snapshot.group.leadMemberId] }),
        text: approved ? `@${memberId} 用户已批准权限申请，可以按更新后的工作区策略继续。`
          : `@${memberId} 用户已拒绝权限申请，请在现有访问范围内调整方案。`,
      }, approvalId);
      const queued = member && !deliveries(snapshot.events).has(pair(approvalId, memberId));
      if (queued) {
        await this.store.append(snapshot, { type: 'delivery', messageId: approvalId, to: memberId, auto: false, status: 'queued', reason: 'USER_QUEUED' });
        this.store.changed(workspaceId, { chatChanged: true });
      }
      return { record, wakeMember: queued && isActiveGroup(snapshot) ? memberId : undefined, refreshing };
    });
    await this.notify('notifications.resolve', { dedupKey: notificationKey(record) });
    await refreshing;
    if (wakeMember) {
      await this.delivery.members.start({ workspaceId, memberId: wakeMember }, { allowRuntimeUnlock: false }).catch(error =>
        this.delivery.logger.warn('Could not start the boundary approval recipient.', { workspaceId, memberId: wakeMember, message: String(error) }));
      this.delivery.kick(workspaceId, wakeMember);
    }
    return { item: record };
  }

  private async applyGrants(project: Project, { seatPermission, extraWritePaths, allowedLocalPorts, fileScope, localPortMode }: BoundaryApprovalGrants) {
    const { workspaceId } = project;
    if (seatPermission && !project.group.members.some(member => member.id === seatPermission.memberId))
      throw notFound('未找到要调整权限的成员。');
    const saveSandbox = (sandbox: SandboxPolicy) =>
      this.store.host.callCapability('workspaces', 'workspaces.updateSandbox', { workspaceId, sandbox }, { pluginId: 'hikoo.library-of-ai' });
    let previous: SandboxPolicy | undefined;
    if (extraWritePaths || allowedLocalPorts || fileScope || localPortMode) {
      const { workspace } = await this.store.location(workspaceId);
      const effective = resolveSandboxPolicy(workspace.sandbox);
      const scope: typeof effective.fileScope = effective.fileScope === 'full-machine' || fileScope === 'full-machine' ? 'full-machine'
        : fileScope || extraWritePaths ? 'workspace-plus' : effective.fileScope;
      const enablingExtraPaths = scope === 'workspace-plus' && effective.fileScope !== 'workspace-plus';
      const sandbox = {
        ...(scope !== effective.fileScope && { fileScope: scope }),
        ...((extraWritePaths || enablingExtraPaths) && { extraWritePaths: [...new Set([...effective.extraWritePaths, ...(extraWritePaths ?? [])])] }),
        ...(allowedLocalPorts && { allowedLocalPorts: [...new Set([...effective.allowedLocalPorts, ...allowedLocalPorts])] }),
        ...(localPortMode && { localPortMode }),
      };
      const keys = Object.keys(sandbox) as Array<keyof typeof sandbox>;
      if (keys.length) {
        previous = Object.fromEntries(keys.map(key => [key, effective[key]]));
        await saveSandbox(sandbox);
      }
    }
    if (!seatPermission) return;
    try {
      await this.applySeatPermission(project, seatPermission.memberId, { permissionMode: seatPermission.permissionMode });
    } catch (error) {
      if (previous) await saveSandbox(previous).catch(rollbackError => {
        this.delivery.logger.error('Could not roll back the workspace sandbox after a failed seat permission change.', {
          workspaceId, error: String(error), rollbackError: String(rollbackError),
        });
        throw failedPrecondition('席位权限保存失败，工作区沙箱回滚未完成。');
      });
      throw error;
    }
  }

  private async notify(method: 'notifications.upsert' | 'notifications.resolve', input: NotificationUpsertInput | { dedupKey: string }) {
    await this.store.host.callCapability('hikoo.core', method, input).catch(error =>
      this.delivery.logger.warn('Could not update the boundary approval notification.', { dedupKey: input.dedupKey, message: String(error) }));
  }
}
