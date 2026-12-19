import { randomUUID } from 'node:crypto';
import { failedPrecondition, forbidden, invalidArgument, notFound, type PluginLogger } from '@hikoo-core/ai-law-contracts';
import { hikooIdSchema, KeyedSerialQueue, parseWithSchema, readJsonValidated, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';

export const MAX_ACTIVE_SCHEDULED_TASKS = 20;
export const MIN_SCHEDULE_INTERVAL_MINUTES = 1;
export const MAX_SCHEDULE_PROMPT_CHARS = 2000;
export const ONCE_OVERDUE_GRACE_MS = 10 * 60_000;
const minute = 60_000;
const maxInterval = 43_200;
const maxTimerDelay = 2_147_483_647;
const optionalDate = z.iso.datetime({ offset: true }).optional();
const intervalMinutes = z.number().int().min(MIN_SCHEDULE_INTERVAL_MINUTES).max(maxInterval);
const maxRuns = z.number().int().min(1).max(1000);
const prompt = z.string().trim().min(1).max(MAX_SCHEDULE_PROMPT_CHARS);

export const scheduleTaskInputSchema = z.strictObject({
  prompt, label: z.string().trim().optional(), delayMinutes: z.number().min(1).max(maxInterval).optional(),
  runAt: optionalDate, intervalMinutes: intervalMinutes.optional(), maxRuns: maxRuns.optional(),
  targetMemberId: hikooIdSchema.optional(),
});
export type ScheduleTaskInput = z.output<typeof scheduleTaskInputSchema>;
export type ScheduledTaskHost = { kind: 'secretary'; secretaryId: string } | { kind: 'group'; workspaceId: string };

const recordSchema = z.object({
  id: hikooIdSchema, hostKind: z.enum(['secretary', 'group']), hostId: hikooIdSchema,
  scheduleType: z.enum(['once', 'interval']), prompt, label: z.string().optional(), runAt: optionalDate,
  intervalMinutes: intervalMinutes.optional(), maxRuns: maxRuns.optional(), runCount: z.number().int().nonnegative(),
  nextRunAt: z.iso.datetime({ offset: true }).nullable(), lastRunAt: optionalDate, createdBy: hikooIdSchema,
  targetMemberId: hikooIdSchema.optional(), status: z.enum(['active', 'completed', 'cancelled']),
  createdAt: z.iso.datetime({ offset: true }), updatedAt: z.iso.datetime({ offset: true }),
}).refine(row => (row.status === 'active') === (row.nextRunAt !== null) &&
  (row.scheduleType === 'interval' ? row.intervalMinutes !== undefined : row.runAt !== undefined));
const tasksSchema = z.array(recordSchema);
export type ScheduledTaskRecord = z.output<typeof recordSchema>;
type TriggerResult = 'delivered' | 'busy' | 'inactive';
type Actor = { actorId: string; isLead?: boolean; validMemberIds?: ReadonlySet<string> };
type ArmedHost = { host: ScheduledTaskHost; key: string; timer?: NodeJS.Timeout };

export interface ScheduledTasksDeps {
  resolveFile(host: ScheduledTaskHost): Promise<string | undefined>;
  listBootHosts(): Promise<ScheduledTaskHost[]>;
  triggerSecretary(secretaryId: string, task: ScheduledTaskRecord): Promise<TriggerResult>;
  triggerGroup(workspaceId: string, task: ScheduledTaskRecord): Promise<TriggerResult>;
  logger: PluginLogger;
  now?: () => number;
  overdueGraceMs?: number;
}

const hostId = (host: ScheduledTaskHost) => host.kind === 'group' ? host.workspaceId : host.secretaryId;
const hostKey = (host: ScheduledTaskHost) => host.kind + ':' + hostId(host);
const iso = (time: number) => new Date(time).toISOString();
const taskNotFound = () => notFound('找不到定时任务。', { code: 'SCHEDULED_TASK_NOT_FOUND' });
const taskForbidden = () => forbidden('无权指定该成员或取消该定时任务。', { code: 'SCHEDULED_TASK_FORBIDDEN' });

export class ScheduledTasksService {
  private readonly writes = new KeyedSerialQueue();
  private readonly armed = new Map<string, ArmedHost>();
  private readonly inFlight = new Set<string>();
  private disposed = false;
  constructor(private readonly deps: ScheduledTasksDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  async bootstrap() {
    const hosts = await this.deps.listBootHosts();
    await Promise.all(hosts.map(host => this.reloadHost(host).catch(error => this.log(host, error))));
  }

  schedule(host: ScheduledTaskHost, raw: ScheduleTaskInput, actor: Actor) {
    const input = parseWithSchema(scheduleTaskInputSchema, raw, 'schedule_task');
    const { delayMinutes, intervalMinutes, runAt, maxRuns, label, prompt, targetMemberId } = input;
    if ([delayMinutes, intervalMinutes, runAt].filter(value => value !== undefined).length !== 1 ||
        (maxRuns !== undefined && intervalMinutes === undefined))
      throw invalidArgument('须指定一种定时方式，maxRuns 仅适用于周期任务。');
    if (host.kind === 'secretary' && targetMemberId !== undefined) throw invalidArgument('仅项目组支持 targetMemberId。');
    if (host.kind === 'group' && targetMemberId !== undefined &&
        ((!actor.isLead && targetMemberId !== actor.actorId) || !actor.validMemberIds?.has(targetMemberId))) throw taskForbidden();
    return this.writes.run(hostKey(host), async () => {
      const state = this.attach(host);
      const { file, rows } = await this.read(host);
      if (!file || !this.current(state)) throw failedPrecondition('定时任务宿主已停用。');
      if (rows.filter(row => row.status === 'active').length >= MAX_ACTIVE_SCHEDULED_TASKS)
        throw failedPrecondition('活跃定时任务已达上限。', { code: 'SCHEDULED_TASK_LIMIT_REACHED' });
      const now = this.now(), createdAt = iso(now);
      const due = runAt === undefined ? now + (delayMinutes ?? intervalMinutes!) * minute : Date.parse(runAt);
      if (!Number.isFinite(due) || due <= now + 1000 || due > now + 365 * 24 * 60 * minute)
        throw invalidArgument('定时时间须至少晚于当前时间 1 秒且在未来 365 天内。');
      const id = randomUUID(), scheduleType = intervalMinutes === undefined ? 'once' : 'interval', nextRunAt = iso(due);
      const target = host.kind === 'group' ? targetMemberId ?? actor.actorId : undefined;
      rows.push({
        id, hostKind: host.kind, hostId: hostId(host), scheduleType, prompt, ...(label && { label }),
        ...(scheduleType === 'once' ? { runAt: nextRunAt } : { intervalMinutes, maxRuns }),
        runCount: 0, nextRunAt, createdBy: actor.actorId, ...(target && { targetMemberId: target }),
        status: 'active', createdAt, updatedAt: createdAt,
      });
      await this.write(file, rows);
      this.arm(state, rows);
      return { taskId: id, scheduleType, nextRunAt, status: 'active' as const, ...(target && { targetMemberId: target }) };
    });
  }

  list(host: ScheduledTaskHost, includeInactive = false) {
    return this.writes.run(hostKey(host), async () => {
      const { rows } = await this.read(host);
      const active = rows.filter(row => row.status === 'active');
      return { tasks: includeInactive ? rows : active, activeCount: active.length, maxActive: MAX_ACTIVE_SCHEDULED_TASKS };
    });
  }

  cancel(host: ScheduledTaskHost, taskId: string, actor: Actor) {
    return this.writes.run(hostKey(host), async () => {
      const { file, rows } = await this.read(host);
      const task = rows.find(row => row.id === taskId);
      if (!file || !task) throw taskNotFound();
      if (task.createdBy !== actor.actorId && !actor.isLead) throw taskForbidden();
      if (task.status !== 'active') return { taskId, cancelled: false, status: task.status };
      this.finish(task, 'cancelled', this.now());
      await this.write(file, rows);
      const state = this.armed.get(hostKey(host));
      if (state) this.arm(state, rows);
      return { taskId, cancelled: true, status: 'cancelled' as const };
    });
  }

  async reloadHost(host: ScheduledTaskHost) {
    if (this.disposed) return;
    const state = this.attach(host);
    await this.writes.run(state.key, async () => this.arm(state, (await this.read(host)).rows));
  }

  disarmHost(host: ScheduledTaskHost) {
    const key = hostKey(host), state = this.armed.get(key);
    clearTimeout(state?.timer);
    this.armed.delete(key);
  }

  async cancelHost(host: ScheduledTaskHost) {
    this.disarmHost(host);
    await this.writes.run(hostKey(host), async () => {
      const { file, rows } = await this.read(host);
      const active = rows.filter(row => row.status === 'active');
      if (!file || !active.length) return;
      for (const row of active) this.finish(row, 'cancelled', this.now());
      await this.write(file, rows);
    });
  }

  removeHost(host: ScheduledTaskHost) { this.disarmHost(host); }

  dispose() {
    this.disposed = true;
    for (const state of this.armed.values()) clearTimeout(state.timer);
    this.armed.clear();
  }

  private attach(host: ScheduledTaskHost) {
    if (this.disposed) throw failedPrecondition('定时任务服务已关闭。');
    const key = hostKey(host), state = this.armed.get(key) ?? { host, key };
    this.armed.set(key, state);
    return state;
  }

  private current(state: ArmedHost) { return this.armed.get(state.key) === state; }

  private async read(host: ScheduledTaskHost) {
    const file = await this.deps.resolveFile(host);
    const rows = file ? await readJsonValidated(file, tasksSchema) ?? [] : [];
    if (rows.some(row => row.hostId !== hostId(host) || row.hostKind !== host.kind))
      throw failedPrecondition('定时任务存档归属发生变化。');
    return { file, rows };
  }

  private write(file: string, rows: ScheduledTaskRecord[]) { return writeJsonAtomic(file, rows, { mode: 0o600 }); }

  private ready(state: ArmedHost, rows: ScheduledTaskRecord[]) {
    return rows.filter(row => row.status === 'active' && !this.inFlight.has(state.key + ':' + row.id))
      .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0];
  }

  private arm(state: ArmedHost, rows: ScheduledTaskRecord[]) {
    if (!this.current(state)) return;
    clearTimeout(state.timer);
    const next = this.ready(state, rows);
    state.timer = next ? setTimeout(() => {
      void this.fire(state).catch(error => this.log(state.host, error));
    }, Math.min(maxTimerDelay, Math.max(0, Date.parse(next.nextRunAt!) - this.now()))).unref() : undefined;
  }

  private log(host: ScheduledTaskHost, error: unknown) {
    this.deps.logger.error('Could not process a scheduled task.', { host: hostKey(host), message: String(error) });
  }

  private finish(task: ScheduledTaskRecord, status: 'completed' | 'cancelled', now: number) {
    task.status = status;
    task.nextRunAt = null;
    task.updatedAt = iso(now);
  }

  private async fire(state: ArmedHost) {
    const { host, key } = state;
    const task = await this.writes.run(key, async () => {
      if (!this.current(state)) return;
      const { file, rows } = await this.read(host);
      if (!file || !this.current(state)) return;
      const next = this.ready(state, rows), now = this.now();
      if (!next || Date.parse(next.nextRunAt!) > now) return this.arm(state, rows);
      if (now - Date.parse(next.nextRunAt!) > (this.deps.overdueGraceMs ?? ONCE_OVERDUE_GRACE_MS)) {
        this.advance(next, 'busy', now);
        await this.write(file, rows);
        return this.arm(state, rows);
      }
      this.inFlight.add(key + ':' + next.id);
      return next;
    });
    if (!task) return;
    let outcome: TriggerResult = 'inactive';
    try {
      if (this.current(state)) outcome = host.kind === 'group'
        ? await this.deps.triggerGroup(host.workspaceId, task)
        : await this.deps.triggerSecretary(host.secretaryId, task);
    } catch (error) {
      this.log(host, error);
      outcome = 'busy';
    }
    await this.writes.run(key, async () => {
      this.inFlight.delete(key + ':' + task.id);
      if (outcome === 'inactive' && this.current(state)) this.disarmHost(host);
      const { file, rows } = await this.read(host);
      const current = rows.find(row => row.id === task.id && row.status === 'active' && row.nextRunAt === task.nextRunAt);
      if (file && current && outcome !== 'inactive') {
        this.advance(current, outcome, this.now());
        await this.write(file, rows);
      }
      const armed = this.armed.get(key);
      if (armed) this.arm(armed, rows);
    });
  }

  private advance(task: ScheduledTaskRecord, outcome: Exclude<TriggerResult, 'inactive'>, now: number) {
    if (outcome === 'delivered') {
      task.runCount += 1;
      task.lastRunAt = iso(now);
    }
    if (task.scheduleType === 'once' || (task.maxRuns !== undefined && task.runCount >= task.maxRuns))
      this.finish(task, outcome === 'delivered' ? 'completed' : 'cancelled', now);
    else {
      task.updatedAt = iso(now);
      task.nextRunAt = iso(now + task.intervalMinutes! * minute);
    }
  }
}
