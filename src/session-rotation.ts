import { randomUUID } from 'node:crypto';
import { failedPrecondition, type HarnessHistoryResult, type HarnessTurnResult } from '@hikoo-core/ai-law-contracts';
import { readCatalog, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import type { DeliveryQueue } from './delivery.js';
import type { Members } from './members.js';
import { readProgress, type ProgressDocument } from './progress.js';
import { scopedExhausted } from './quota.js';
import { displayLine, memberDisplayName, memberRef, projectMessageText, type Message } from './rules.js';
import { sessionRotationSettings } from './store.js';

type Options = { handoffTimeoutMs?: number; onRotation?: (workspaceId: string, memberId: string, messages: Message[]) => void };
type Rotation = { lead?: string; messages: Message[] };
const clip = (value: string, max: number) => Array.from(value).slice(0, max).join('');
const localHandoff = '由系统基于群聊与进度栏自动拼装，需要细节请 read_member_context 回看前任。';
export const DEFAULT_HANDOFF_TIMEOUT_MS = 300_000;
export type CancelHandoff = (interrupt?: boolean) => void;

const cancelledHandoff = () => failedPrecondition('交接摘要已取消。');

async function withHandoffCancellation<T>(cancellations: Set<CancelHandoff> | undefined, run: (signal?: AbortSignal) => Promise<T>) {
  if (!cancellations) return run();
  const controller = new AbortController();
  let cancel!: CancelHandoff;
  const stopped = new Promise<never>((_, reject) => {
    cancel = (interrupt = false) => {
      reject(cancelledHandoff());
      controller.abort(interrupt);
    };
  });
  cancellations.add(cancel);
  try {
    return await Promise.race([run(controller.signal), stopped]);
  } finally {
    cancellations.delete(cancel);
  }
}

async function requestHandoff(members: Pick<Members, 'call'>, sessionId: string, text: string,
  timeoutMs = DEFAULT_HANDOFF_TIMEOUT_MS, signal?: AbortSignal) {
  if (signal?.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined, stop!: () => void;
  const deadline = new Promise<undefined>(resolve => {
    stop = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      resolve(undefined);
      if (!signal?.aborted || signal.reason === true)
        void members.call('harness.interrupt', { sessionId }).catch(() => undefined);
    };
    timer = setTimeout(stop, timeoutMs).unref();
  });
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const send = members.call<HarnessTurnResult>('harness.send', { sessionId, messageId: randomUUID(), text }).catch(() => undefined);
    const result = await Promise.race([send, deadline]);
    return result?.accepted && result.complete !== false && !result.error ? result.text?.trim() || undefined : undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export async function privateHandoffSummary(members: Pick<Members, 'call'>, sessionId: string, focus?: string,
  { skipModel, fallback, summaryFormat, timeoutMs, cancellations, prompt, modelOnly }: {
    skipModel?: boolean; fallback?: () => Promise<string>; summaryFormat?: string; timeoutMs?: number;
    cancellations?: Set<CancelHandoff>; prompt?: string; modelOnly?: boolean;
  } = {}) {
  return withHandoffCancellation(cancellations, async signal => {
    const prefix = '[私聊会话换代]';
    if (!skipModel) {
      const text = await requestHandoff(members, sessionId,
        (prompt ?? prefix + ' 请停止调用工具，直接用不超过 2500 字汇总当前任务、决定、结果、未完成事项和必要约束。') +
        (summaryFormat ? '\n' + summaryFormat : '') +
        (focus ? '\n用户指定的重点：' + clip(focus, 800) : ''), timeoutMs, signal).catch(error => { if (!fallback) throw error; });
      if (signal?.aborted) throw cancelledHandoff();
      if (text) return clip(text, 3_500);
    }
    if (modelOnly) {
      if (fallback) return fallback();
      throw failedPrecondition('未取得交接摘要。');
    }
    const history = await members.call<HarnessHistoryResult>('harness.history', { sessionId, limit: 12 })
      .catch(error => { if (!fallback) throw error; });
    if (signal?.aborted) throw cancelledHandoff();
    const lines = (history?.messages ?? []).flatMap(message => {
      if (message.role === 'system') return [];
      const text = message.parts.flatMap(part => part.type === 'text' ? [clip(part.text, 450)] : []).join('\n').trim();
      return text && !(message.role === 'user' && text.startsWith(prefix)) ? [message.role + ' · ' + text] : [];
    });
    if (lines.length) return '基于本会话近期历史整理\n' + clip(lines.join('\n'), 3_500);
    if (fallback) return fallback();
    throw failedPrecondition('没有可用于换代的私聊历史。');
  });
}

export function handoffPrompt(summary: string) {
  return '[Hikoo 私聊交接] 以下是原会话摘要。请吸收背景并等待用户下一条消息。\n\n' + summary;
}

function recentMessages(events: readonly GroupEvent[], memberId: string, leadId: string) {
  const lines: string[] = [];
  for (let i = events.length - 1; i >= 0 && lines.length < 10; i--) {
    if (events[i].type !== 'message') continue;
    const row = events[i] as Message;
    const parts = row.parts?.flatMap(part => part.to) ?? [];
    if (row.from !== memberId && !row.mentions.includes(memberId) && !row.cc?.includes(memberId) && !parts.includes(memberId)
      && !(memberId === leadId && row.from === 'user' && row.mentions.length === 0 && parts.length === 0)) continue;
    const body = displayLine(projectMessageText(row, memberId, ''));
    if (body) lines.push(clip(`- #${row.seq} ${displayLine(row.xAuthorSnapshot?.name || row.from)}：${body}`, 200));
  }
  return lines.reverse().join('\n');
}

export function buildRotationContext(events: readonly GroupEvent[], progress: ProgressDocument | null | undefined,
  memberId: string, leadId: string): string | undefined {
  const chat = recentMessages(events, memberId, leadId);
  const task = progress && clip([
    `${displayLine(progress.title)}（${progress.status}）`,
    progress.summary && displayLine(progress.summary),
    ...progress.steps.filter(step => step.status !== 'done').map(step =>
      `- [${step.status}] ${displayLine(step.title)}${step.note ? ' · ' + displayLine(step.note) : ''}`),
  ].filter(Boolean).join('\n'), 700);
  const context = [task && `当前任务\n${task}`, chat && `最近群聊\n${chat}`].filter(Boolean).join('\n\n');
  return context ? clip(context, 1800) : undefined;
}
export class SessionAutoRotator {
  private readonly rotating = new Set<string>();
  private readonly attemptedRecords = new Set<string>();
  private readonly cancelHandoffs = new Set<CancelHandoff>();
  private closed = false;

  constructor(private readonly delivery: DeliveryQueue, private readonly options: Options = {}) {}

  close() {
    this.closed = true;
    for (const cancel of this.cancelHandoffs) cancel(true);
    this.cancelHandoffs.clear();
  }

  isRotating(workspaceId: string, memberId: string) {
    return this.rotating.has(this.delivery.members.key(workspaceId, memberId));
  }

  onTurnCompleted(sessionId: string) {
    const owner = this.delivery.members.ownerOf(sessionId);
    if (owner) this.checkAndRotate(owner.workspaceId, owner.memberId, sessionId);
  }

  checkAndRotate(workspaceId: string, memberId: string, sessionId: string) {
    const key = this.delivery.members.key(workspaceId, memberId);
    if (this.rotating.has(key) || this.blocked(workspaceId, memberId)) return false;
    this.rotating.add(key);
    let rotation: Rotation | undefined;
    void this.rotate(workspaceId, memberId, sessionId).then(result => { rotation = result; })
      .catch(error => {
        if (!this.closed) this.delivery.logger.error('Could not rotate member session.', { workspaceId, memberId, message: String(error) });
      }).finally(() => {
        this.rotating.delete(key);
        if (this.closed) return;
        this.delivery.kick(workspaceId, memberId);
        if (rotation?.lead) this.delivery.kick(workspaceId, rotation.lead);
        if (rotation) this.options.onRotation?.(workspaceId, memberId, rotation.messages);
      });
    return true;
  }

  private blocked(workspaceId: string, memberId: string) {
    const { store, members, sending, steering, activePatrolDelivery } = this.delivery, key = members.key(workspaceId, memberId);
    return this.closed || store.isDeleting(workspaceId) || sending.has(key) || steering.has(key) || activePatrolDelivery.has(key)
      || members.isChanging(workspaceId, memberId) || members.isInTui(workspaceId, memberId);
  }

  private async rotate(workspaceId: string, memberId: string, sessionId: string): Promise<Rotation | undefined> {
    const { store, members } = this.delivery;
    const project = await store.workspaceGroup(workspaceId);
    const member = project?.group.members.find(row => row.id === memberId);
    if (!project || !member || member.disabled || member.memoryMode === 'stateless') return;
    const { enabled, maxBytes, maxFileSizeMb } = sessionRotationSettings(project.group);
    if (!enabled) return;
    const session = await members.find(workspaceId, memberId, undefined, project.root);
    if (!session || session.id !== sessionId || session.status.state !== 'idle' || this.attemptedRecords.has(session.recordId)
      || this.blocked(workspaceId, memberId)) return;
    const bytes = await members.call<number | null>('harness.sessionFileSize', { sessionId }).catch(() => null);
    if (typeof bytes !== 'number' || bytes < maxBytes || this.blocked(workspaceId, memberId)) return;
    const live = await members.find(workspaceId, memberId, undefined, project.root);
    if (live?.id !== sessionId || live.recordId !== session.recordId || live.status.state !== 'idle' || this.blocked(workspaceId, memberId)) return;
    this.attemptedRecords.add(session.recordId);
    if (this.attemptedRecords.size > 1024) this.attemptedRecords.delete(this.attemptedRecords.values().next().value!);
    const sizeMb = `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    const worktreesPromise = members.loadMemberWorktrees(workspaceId, project.root).catch(() => null);
    const quota = this.delivery.quota;
    let quotaExhausted = false;
    if (quota) {
      const catalog = await readCatalog(store.home, ['identity', 'harness']);
      quotaExhausted = await scopedExhausted(quota, memberRef(member), catalog, live);
    }
    if (this.blocked(workspaceId, memberId)) return;
    const reply = quotaExhausted ? undefined
      : await this.requestHandoff(sessionId, `${sizeMb}（阈值 ${maxFileSizeMb} MB）`);
    if (this.closed) return;
    let note = reply;
    if (!note) {
      const [history, { progress }, worktrees] = await Promise.all([
        store.history(project).catch(() => undefined), readProgress(project.root), worktreesPromise,
      ]);
      const chat = recentMessages(history?.events ?? [], memberId, project.group.leadMemberId);
      const blockers = progress?.steps.filter(step => step.status === 'blocked')
        .map(step => `- ${step.title}${step.note ? ' · ' + step.note : ''}`).join('\n');
      const status = progress && clip([`${progress.title}（${progress.status}）`, progress.summary, blockers].filter(Boolean).join('\n'), 700);
      const trees = worktrees?.[memberId]?.map(tree => `- ${tree.branch} · ${tree.path}`).join('\n');
      const reason = quotaExhausted ? '原会话额度耗尽' : '原会话自动交接超时/失联';
      note = [`${reason}，${localHandoff}`, chat && `最近群聊\n${chat}`, status && `进度与阻塞\n${status}`, trees && `工作树\n${trees}`].filter(Boolean).join('\n\n');
    }
    if (this.blocked(workspaceId, memberId)) return;
    const current = await members.find(workspaceId, memberId, undefined, project.root);
    if (current?.id !== sessionId || current.recordId !== session.recordId || this.blocked(workspaceId, memberId)) return;
    const latest = await store.workspaceGroup(workspaceId);
    if (!latest || !latest.group.members.some(member => member.id === memberId && member.disabled !== true)
      || this.blocked(workspaceId, memberId)) return;
    const latestSettings = sessionRotationSettings(latest.group);
    if (!latestSettings.enabled || bytes < latestSettings.maxBytes) return;
    const size = `${sizeMb}（阈值 ${latestSettings.maxFileSizeMb} MB）`;
    const method = reply ? '自动交接' : '本地兜底交接';
    const { recordId, handoff } = await members.restart({
      workspaceId, memberId, newSession: true, handoffNote: clip(`${size} · ${method}\n\n${note}`, 3500),
    }, undefined, { source: 'system', expectedSessionId: sessionId });
    const handoffs = handoff ? [handoff] : [];
    if (this.closed || store.isDeleting(workspaceId)) return { messages: handoffs };
    return store.queue.run(workspaceId, async () => {
      const saved = await store.workspaceGroup(workspaceId);
      if (!saved) return { messages: handoffs };
      const member = saved.group.members.find(row => row.id === memberId);
      const lead = saved.group.members.find(row => row.id === saved.group.leadMemberId && row.id !== memberId && row.disabled !== true)?.id;
      const notice = await store.appendSystemNotice(saved,
        `成员会话已换代 · ${member ? memberDisplayName(member) : memberId} · ${size} · ${method} · ${session.recordId} → ${recordId}。`, lead);
      return { lead, messages: [...handoffs, notice] };
    });
  }

  private async requestHandoff(sessionId: string, size: string) {
    return withHandoffCancellation(this.cancelHandoffs, signal => requestHandoff(this.delivery.members, sessionId,
      `[自动会话换代] 当前主会话文件 ${size}。立即停止改代码和调用工具，直接回复不超过 2500 字的 Markdown 交接单。列出当前分支和 worktree、已完成事项与产出路径、未完成事项与下一步、关键约束。`,
      this.options.handoffTimeoutMs, signal));
  }
}
