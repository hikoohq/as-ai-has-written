import { invalidArgument, resolveIdentityNameTemplate, type ChatImageAttachment, type CoreIdentityRef } from '@hikoo-core/ai-law-contracts';
import type { Group, GroupEvent, GroupMember, Resource } from '@hikoo-core/ai-scroll-spec';
import type { SandboxWriteDenial } from './delivery-errors.js';
import { chatBody, type MessageQuote } from './quotes.js';
import type { AuthorSnapshot } from './secretary-store.js';
import type { ProjectGroup } from './store.js';
export interface MessagePart { to: string[]; text: string }
type TargetSnapshot = { name: string; targetId?: string };
export type Message = Extract<GroupEvent, { type: 'message' }> & {
  cc?: string[]; replyTo?: string; preamble?: string; parts?: MessagePart[];
  quotes?: MessageQuote[]; xQuoteOnly?: true; xTask?: { stepId: string }; xSecretaryMentions?: string[]; xSecretaryCc?: string[];
  attachments?: ChatImageAttachment[]; xAttachmentOnly?: true;
  xAuthorSnapshot?: AuthorSnapshot;
};
export type Delivery = Extract<GroupEvent, { type: 'delivery' }> & {
  xTargetSnapshot?: TargetSnapshot; xSteerSessionId?: string; xDeliveryError?: SandboxWriteDenial;
};
export interface DeliveryIntent {
  type: 'delivery'; messageId: string; to: string; status: Delivery['status']; auto: boolean; reason?: string;
  xTurnId?: string; xTargetSnapshot?: TargetSnapshot; xSteerSessionId?: string; xDeliveryError?: SandboxWriteDenial;
}
export interface SecretaryAuthor extends AuthorSnapshot { id?: string }
export type GroupReplyVia = 'mention' | 'reply';
export const SECRETARY_ID = 'secretary';
export const SECRETARY_MENTION_PREFIX = SECRETARY_ID + ':';
export const canContactSecretary = (group: Pick<ProjectGroup, 'leadMemberId' | 'allowNonLeadSecretaryContact'>, memberId: string) =>
  memberId === group.leadMemberId || group.allowNonLeadSecretaryContact === true;

export const DEFAULT_GROUP_RULES = [
  '群聊简短说清事项，详细方案和交付记录放在 docs/。',
  '基于事实直说，遇到分歧说明依据。',
  '需要接手时回复收到，只 @ 此刻需要行动的人。',
  '阶段变化后及时更新顶栏进展。',
].join('\n');
export function snapshotAvatar(value?: string) {
  const uri = value?.trim();
  return uri?.startsWith('avatar://') || uri?.startsWith('https://') ? uri : undefined;
}

export function secretaryAuthor(message: GroupEvent): SecretaryAuthor | undefined {
  if (message.type !== 'message' || message.from !== SECRETARY_ID) return;
  const author = message.xSecretary as SecretaryAuthor | undefined;
  if (typeof author?.name === 'string' && author.name.trim()) return author;
}
export type IdleWatchNotice = { cycleId: string; level: 1; laneId?: string } | { cycleId: string; level: 2; recipient: 'user' | 'secretary'; secretaryId?: string };
export const IDLE_WATCH_LEAD = 'IDLE_WATCH_LEAD';
export const IDLE_REMINDER_CANCELLED = 'IDLE_REMINDER_CANCELLED';
export const isIdleReminderCancelled = (reason?: string) => reason === IDLE_REMINDER_CANCELLED || reason === '空闲周期已结束，提醒取消。';
export function idleWatchNotice(event: GroupEvent): IdleWatchNotice | undefined {
  if (event.type !== 'message' || event.from !== 'system' || event.rootUserMessageId !== event.id) return;
  const notice = event.xIdleWatch as Partial<IdleWatchNotice> | undefined;
  if (typeof notice?.cycleId !== 'string') return;
  if (notice.level === 1) return { cycleId: notice.cycleId, level: notice.level,
    ...(typeof notice.laneId === 'string' ? { laneId: notice.laneId } : {}) };
  if (notice.level === 2 && (notice.recipient === 'user' || notice.recipient === 'secretary'))
    return { cycleId: notice.cycleId, level: notice.level, recipient: notice.recipient,
      ...(typeof notice.secretaryId === 'string' ? { secretaryId: notice.secretaryId } : {}) };
}
type MessageMembers = readonly (GroupMember & { disabled?: boolean })[];

export function messageMemberIds(value: string[] | undefined, members: MessageMembers, field: string): string[] {
  const ids = [...new Set(value)];
  for (const memberId of ids) {
    const member = members.find(m => m.id === memberId);
    if (!member) {
      throw invalidArgument(field === 'cc' ? 'CC member does not exist.' : 'Mentioned member does not exist.', { memberId });
    }
    if (member.disabled === true) {
      throw invalidArgument(field === 'cc' ? 'CC member is disabled.' : 'Mentioned member is disabled.', { memberId });
    }
  }
  return ids;
}

function hasLeadingMentions(text: string, memberIds: string[]): boolean {
  const mention = /@([A-Za-z0-9_-]+)(?=$|[^A-Za-z0-9_-])(?:(?!@)[\s\p{P}])*/uy;
  const leading = new Set<string>();
  for (let match = mention.exec(text); match; match = mention.exec(text)) leading.add(match[1]);
  return memberIds.every(id => leading.has(id));
}

export function composeMessage(p: { text?: string; parts?: MessagePart[]; quotes?: MessageQuote[]; attachments?: ChatImageAttachment[] }, members: MessageMembers): {
  content: string; preamble?: string; parts?: MessagePart[]; partTargets: string[]; xQuoteOnly?: true; xAttachmentOnly?: true;
} {
  const preamble = p.text?.trim() ? p.text : undefined;
  if (!p.parts?.length) {
    const { text: content, ...flags } = chatBody(preamble, p.quotes, p.attachments?.length);
    if (!content) throw invalidArgument('text must be a non-empty string.');
    return { content, partTargets: [], ...flags };
  }
  const parts = p.parts.map(part => ({ to: messageMemberIds(part.to, members, 'parts'), text: part.text }));
  const content = [
    preamble,
    ...parts.map(part => {
      const leading = part.text.trimStart();
      return hasLeadingMentions(leading, part.to) ? leading : `${part.to.map(memberId => '@' + memberId).join(' ')} ${part.text}`;
    }),
  ].filter(Boolean).join('\n\n');
  return { content, preamble, parts, partTargets: [...new Set(parts.flatMap(part => part.to))] };
}
export const pair = (messageId: string, to: string) => JSON.stringify([messageId, to]);
export function deliveries(events: readonly GroupEvent[]): Map<string, Delivery> {
  const latest = new Map<string, Delivery>();
  for (const event of events) if (event.type === 'delivery') latest.set(pair(event.messageId, event.to), event);
  return latest;
}
export function isValidRoot(message: GroupEvent, rootId: string): boolean {
  return message.type === 'message' && message.id === rootId
    && (message.from === 'user' || !!secretaryAuthor(message)
      || (message.from === 'system' && message.mentions.length > 0) || idleWatchNotice(message)?.level === 1);
}
export function lastValidRoot(events: GroupEvent[]): Message | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'message' && events.some(root => isValidRoot(root, event.rootUserMessageId))) return event;
  }
  return undefined;
}
export function route(events: GroupEvent[], group: Group, message: Message) {
  const result: DeliveryIntent[] = [], latest = deliveries(events);
  if (message.from === 'system') return { deliveries: result };
  const secretary = secretaryAuthor(message);
  const auto = message.from !== 'user' && !secretary;
  const memberById = new Map(group.members.map(m => [m.id, m as GroupMember & { disabled?: boolean }]));
  const replyTarget = !message.quotes?.length && message.replyTo
    ? events.find((e): e is Message => e.type === 'message' && e.id === message.replyTo)
    : undefined;
  const replyMember = replyTarget ? memberById.get(replyTarget.from) : undefined;
  const replyAuthor = replyTarget
    && !secretaryAuthor(replyTarget)
    && replyMember
    && replyMember.disabled !== true
    && (secretary || replyTarget.from !== message.from)
    ? replyTarget.from
    : undefined;
  const partTargets = message.parts?.flatMap(part => part.to) ?? [];
  const recipients = new Set([...message.mentions, ...partTargets]);
  if (replyAuthor) recipients.add(replyAuthor);
  if (recipients.size === 0 && message.quotes?.length) {
    for (const { messageId } of message.quotes) {
      const target = events.find(e => e.type === 'message' && e.id === messageId);
      if (target?.type !== 'message' || target.from === 'user' || target.from === 'system'
        || target.from === message.from || secretaryAuthor(target)) continue;
      const member = memberById.get(target.from);
      if (member && member.disabled !== true) recipients.add(member.id);
    }
  }
  if (!recipients.size && replyTarget?.from !== SECRETARY_ID && (!auto || message.quotes?.length)) recipients.add(group.leadMemberId);
  for (const to of recipients) {
    const target = memberById.get(to);
    if (!target) throw invalidArgument('Mentioned member does not exist.', { memberId: to });
    if (target.disabled === true) throw invalidArgument('Mentioned member is disabled.', { memberId: to });
    if ((!secretary && to === message.from) || latest.has(pair(message.id, to))) continue;
    result.push({ type: 'delivery', messageId: message.id, to, auto, status: 'queued' });
  }
  return { deliveries: result, replyTarget };
}
export function projectMessageText(message: Message, memberId: string, fallback = message.text): string {
  if (!message.parts?.length) return message.text;
  const mine = message.parts.filter(part => part.to.includes(memberId));
  if (mine.length > 0) {
    return [message.preamble, ...mine.map(part => part.text)].filter(Boolean).join('\n\n');
  }
  return message.preamble || fallback;
}
export function cancelledQueueMessages(events: readonly GroupEvent[], readerMemberId?: string) {
  const cancelled = new Set<string>(), stillVisible = new Set<string>(), cancelledForReader = new Set<string>();
  for (const receipt of deliveries(events).values()) {
    if (receipt.reason === USER_QUEUE_CANCELLED) {
      cancelled.add(receipt.messageId);
      if (receipt.to === readerMemberId) cancelledForReader.add(receipt.messageId);
    } else {
      stillVisible.add(receipt.messageId);
    }
  }
  for (const id of stillVisible) cancelled.delete(id);
  for (const id of cancelledForReader) cancelled.add(id);
  return cancelled;
}

export function readWindow(events: GroupEvent[], cursor: number, ackSeq?: number, readerMemberId?: string): { cursor: number; messages: Message[]; endSeq: number } {
  const max = events.at(-1)?.seq ?? 0;
  if (ackSeq !== undefined && ackSeq > max)
    throw invalidArgument('ackSeq must be an existing sequence number.');
  const nextCursor = Math.max(cursor, ackSeq ?? 0);
  const cancelled = cancelledQueueMessages(events, readerMemberId);
  const messages = events.filter((e): e is Message =>
    e.type === 'message' && e.seq > nextCursor && !cancelled.has(e.id)).slice(0, 50);
  return { cursor: nextCursor, messages, endSeq: messages.at(-1)?.seq ?? nextCursor };
}
export function mustDeliverBehindCursor(reason?: string): boolean {
  return reason === 'USER_REQUESTED_RESEND' || reason === 'STEER_FALLBACK_QUEUED' ||
    reason === AUTO_ROTATE_HANDOFF || reason === RUNTIME_FALLBACK_REQUEUE || reason === SCHEDULED_TASK ||
    reason === USER_QUEUED || reason === USER_INTERRUPT_QUEUED;
}
export const AUTO_ROTATE_HANDOFF = 'AUTO_ROTATE_HANDOFF';
export const RUNTIME_FALLBACK_REQUEUE = 'RUNTIME_FALLBACK_REQUEUE';
export const SCHEDULED_TASK = 'SCHEDULED_TASK';
export const USER_QUEUED = 'USER_QUEUED';
export const USER_INTERRUPT_QUEUED = 'USER_INTERRUPT_QUEUED';
export const USER_QUEUE_CANCELLED = 'USER_QUEUE_CANCELLED';
export const groupDeliveryPriority = (reason?: string) => reason === USER_INTERRUPT_QUEUED ? -1 : reason === AUTO_ROTATE_HANDOFF ? 0 : 1;
export function pendingBatch(events: GroupEvent[], memberId: string, cursor: number): { pending: Delivery[]; messages: Message[]; endSeq: number } {
  const pending = [...deliveries(events).values()].filter(d => d.to === memberId && d.status === 'queued');
  const byMessage = new Map(pending.map(d => [d.messageId, d]));
  const messages = events.filter((e): e is Message => {
    const delivery = e.type === 'message' && byMessage.get(e.id);
    return !!delivery && (e.seq > cursor || mustDeliverBehindCursor(delivery.reason));
  });
  return { pending, messages, endSeq: Math.max(cursor, ...messages.map(m => m.seq)) };
}
const CC_CONTEXT_LIMIT = 20;
export function ccContext(
  events: GroupEvent[],
  memberId: string,
  cursor: number,
  attempts: readonly { message: Message }[],
): { messages: Message[]; total: number } {
  if (!attempts.length) return { messages: [], total: 0 };
  const upToSeq = Math.max(...attempts.map(a => a.message.seq));
  if (upToSeq <= cursor) return { messages: [], total: 0 };
  const messagesById = new Map<string, Message>();
  for (const e of events) if (e.type === 'message') messagesById.set(e.id, e);
  const autoSteerSent = new Set<string>();
  let floor = cursor;
  for (const e of events) {
    if (e.type !== 'delivery' || e.to !== memberId) continue;
    const msg = messagesById.get(e.messageId);
    if (!msg || msg.kind === 'steer') continue;
    if (e.reason === 'STEER_SENDING') autoSteerSent.add(e.messageId);
    if (e.status === 'delivered' && (
      e.reason === 'STEER_INJECTED'
      || e.reason === 'STEER_QUEUED'
      || (e.reason === 'MEMBER_CONFIRMED' && autoSteerSent.has(e.messageId))
    )) {
      floor = Math.max(floor, msg.seq);
    }
  }
  if (upToSeq <= floor) return { messages: [], total: 0 };
  const attemptIds = new Set(attempts.map(a => a.message.id));
  const cancelled = cancelledQueueMessages(events, memberId);
  const matched = events.filter((e): e is Message =>
    e.type === 'message'
    && e.seq > floor && e.seq < upToSeq
    && !attemptIds.has(e.id) && !cancelled.has(e.id)
    && e.from !== memberId
    && Array.isArray((e as Message).cc) && (e as Message).cc!.includes(memberId),
  );
  return { messages: matched.slice(-CC_CONTEXT_LIMIT), total: matched.length };
}
export function secretaryCcContext(events: readonly GroupEvent[], secretaryId: string, floor: number, upToSeq?: number) {
  const cancelled = cancelledQueueMessages(events);
  return events.filter((event): event is Message => event.type === 'message'
    && event.seq > floor && (upToSeq === undefined || event.seq < upToSeq)
    && !cancelled.has(event.id)
    && Array.isArray(event.xSecretaryCc) && event.xSecretaryCc.includes(secretaryId))
    .slice(-CC_CONTEXT_LIMIT)
    .map(message => ({
      messageId: message.id, seq: message.seq, from: message.from,
      text: Array.from(displayLine(message.preamble || message.text)).slice(0, 240).join(''),
    }));
}
export function lastHandled(events: GroupEvent[], memberId: string): Message | undefined {
  const handled = new Set<string>();
  for (const event of events) {
    if (event.type === 'delivery' && event.to === memberId && (event.status === 'delivered' || event.status === 'unverified')
      && event.reason !== 'MEMBER_CONFIRMED') handled.add(event.messageId);
  }
  let latest: Message | undefined;
  for (const event of events) {
    if (event.type === 'message' && handled.has(event.id) && (!latest || event.seq > latest.seq)) latest = event;
  }
  return latest;
}
export function canDispatch(state: string): boolean { return state === 'idle'; }
export const memberRef = (member: GroupMember) => member.identity ? { identity: member.identity } : { harness: member.harness! };
export function resolveFallbackRef(resources: readonly Resource[], id: string): CoreIdentityRef {
  const saved = resources.some(row => row.kind === 'identity' && row.id === id);
  return !saved && resources.some(row => row.kind === 'harness' && row.id === id) ? { harness: id } : { identity: id };
}
export function memberDisplayName(member: GroupMember, identityName?: string) {
  const raw = member.overrideName?.trim() || member.name;
  return resolveIdentityNameTemplate(raw, identityName, [member.identity, member.harness, member.id]);
}
export function resolveMemberIdentityName(member: Pick<GroupMember, 'identity' | 'harness'>, resources: readonly Resource[]) {
  if (member.identity) return resources.find(resource => resource.kind === 'identity' && resource.id === member.identity)?.name;
  const harness = resources.find(resource => resource.kind === 'harness' && resource.id === member.harness);
  return harness?.kind === 'harness' ? harness.label ?? harness.name : undefined;
}
export const memberTools = (group: Group, member: GroupMember) => [...(group.sharedTools ?? []), ...(member.tools ?? [])];
/** Shared logins are made at the CLI's own location; only re-login adapters log in per member. */
export function loginTerminal(workspaceId: string, member: GroupMember, sharing: string | undefined) {
  return sharing === 'relogin' ? { workspaceId, memberId: member.id } : memberRef(member);
}
export function deliveryResult(result?: { accepted: boolean }): Delivery['status'] {
  return result ? result.accepted ? 'delivered' : 'failed' : 'unverified';
}
export const displayLine = (name: string) => name.replace(/[\p{Cc}\s]+/gu, ' ').trim();
const MOUNTED_WORKTREES = '你名下挂载的 Git worktree：';
const GROUP_RULES = '本组规矩：';
const LEGACY_SECRETARY_MENTION_GUIDANCE = '汇报里程碑、收官或升级事项时，在 send_message 的 mentions 中用 "secretary" 通知主秘书，或用 "secretary:<id>" 通知 list_members 列出的本组秘书。';
const SECRETARY_CONTACT_GUIDANCE = '在 send_message 的 mentions 中用 "secretary" 或 list_members 提供的 "secretary:<id>" 会立刻唤醒秘书，仅在汇报里程碑、收官或需秘书立刻介入时使用。将相同标记放在 cc 中会静默抄送，在秘书下次巡检或被该组唤醒时带入上下文。';
const secretaryContactRestriction = (leadMemberId: string) =>
  `本组未开放普通成员直接联系秘书，汇报进展或升级请 @ 本组负责人（${leadMemberId}）。`;
export const NO_BLOCKING_QUESTION_TOOL_RULE =
  '【对话交互约束】当前对话经由 Hikoo 转发，用户看不到原生客户端的交互式弹窗。严禁调用 ask_question、AskUserQuestion 等阻塞式提问工具；如需用户确认、选择或补充信息，请一律以纯文本列出选项并结束本轮，等待用户回复。';
export const NO_BLOCKING_SCHEDULE_RULE =
  '【定时与等待约束】严禁调用引擎私有 schedule、CronCreate、CronList、CronDelete、ScheduleWakeup 等会话内定时/轮询工具，禁止在当前回合用 sleep 循环死等异步任务。需要定时检查或延时提醒时，请调用已挂载的 Hikoo 原生定时工具（schedule_task / list_scheduled_tasks / cancel_scheduled_task）；等待外部或成员异步回复时直接结束本轮，等待系统自动唤醒。';
export const GROUP_CHAT_CHANNEL_RULE =
  '【群聊通道约束】普通文本输出群聊与组长不可见；任何汇报、交棒或收到确认必须调用 hikoo-group-chat 的 send_message 或 ack_message。';
export const INTERACTIVE_ASK_USER_RULE =
  '【对话交互约束】不要调用 ask_question、AskUserQuestion 等引擎原生弹窗工具。Hikoo 桌面对话需要用户确认、选择或补充信息时，使用已挂载的 ask_user。外部渠道、后台回合、工具未挂载或返回不可用时，如需提问，请以纯文本列出选项并结束本轮，等待用户回复。';
export const WORKSPACE_SANDBOX_PREVIEW_RULE =
  '浏览器与 Electron 在当前沙箱内直接运行，临时文件请写入 $TMPDIR（Chromium 内部沙箱已按设计关闭，外层由工作区沙箱隔离）。';
const WORKSPACE_WRITE_BOUNDARY_RULE =
  '【工作区写入范围】请在工作区根目录或自己名下挂载的 worktree 内写入，临时文件请写入 $TMPDIR。不要写入其他路径。';
const SHARED_DOCS_RULE =
  '【共享文档】正式方案、评审和交付记录统一通过 hikoo-group-chat 的 write_doc 写入工作区 docs/。';
export const WORKSPACE_SERVICES_MCP_RULE =
  '【工作区服务与端口】启动/查看本工作区服务与预览地址请统一调用 hikoo-group-chat 的 list_services / manage_service；自定义脚本占用端口请通过 manage_port 申请或登记，禁止私自猜端口或绕过注册簿占用端口。';
export const TEAM_TOOL_REQUEST_RULE =
  '【外部工具能力申请】成员发现缺少外部工具能力（如网页访问/验收、桌面自动化、文档检索等）时，严禁自行下载或安装未知第三方包，应向组长说明所需能力与适用席位；组长汇总后直接 @secretary 发起工具增配申请（写明所需能力与目标席位或全组）。';
export const SECRETARY_TOOL_DISCOVERY_RULE =
  '【工具自发现与增配】无论自身对话遇到能力缺口，还是收到项目组组长 @secretary 的工具增配申请，不要直接回「做不到」：先调 ui.mcp.list / ui.skills.list 查本机已装工具（已装直接按需申请挂载复用）；未装则调 market.list 检索并核对来源，以目录的 id、version、commit_sha（作为 commit）调 market.preview，仅当预览 ready=true 且无待确认项时携同一组参数、previewId 与安装理由调 market.install（遇冲突或待确认项先处理后重新预览）。安装进入待批时向用户或组长说明等待批准，核实安装成功后再按目标席位或项目组申请挂载（groups.update 亦可能需审批），确认挂载完成后再通知组长重启席位生效。若所需动作不可用或无权限，说明需由主秘书处理或请用户在设置中开启对应权限。无头浏览器（Playwright、Headless Chrome、agent-browser）可在当前沙箱内直接运行，临时文件写入 $TMPDIR 或自己的 workspace/。需要用户本人在桌面默认浏览器查看或登录时，通过 invoke_hikoo_action 调用 shell.openExternal（仅支持 http:// 与 https://），勿调系统 open 或 xdg-open。';
export const SECRETARY_OUTBOUND_FILES_RULE =
  '【附件外发】通过 send_attachment 或回复中的 Markdown 图片外发截图和临时产物时，请保存到自己的 workspace/（默认工作目录）或主负责、协管的项目工作区。此类文件请勿写入 /tmp 或 $TMPDIR。';
export const LEAD_DISPATCH_ONLY_RULE = '【负责人分工模式】你仅负责任务拆解、@ 成员分派、协调阻塞与成果验收，不亲自编写、修改业务代码或直接替成员执行具体实现。';
export const SECRETARY_DISPATCH_ONLY_RULE =
  '【秘书统筹派发模式】你是用户的个人统筹与项目组调度秘书。当用户提出「你做/你改/你加」等工程或代码需求时，本质上是安排你组织项目组去实施与验真；你负责需求澄清、只读调研、立项或派发给合适的项目组、监督推进与独立验收，不亲自修改业务代码仓库（除非用户明确要求由你直接动手）。';
export const ROTATION_CONTEXT_HEADER = '【近期群聊与任务承接（自动附带，供参考）】';
const normalizeIntroduction = (prompt: string) =>
  prompt.replace(/^你是项目组「[^\r\n]*?」的成员「[^\r\n]*?」，职责是 /u, '你是项目组成员，职责是 ');

function teamHeader(group: Group, member: GroupMember, identityName?: string) {
  const lead = member.id === group.leadMemberId;
  const lines = [
    `你是项目组「${displayLine(group.name)}」的成员「${displayLine(memberDisplayName(member, identityName))}」，职责是 ${member.role}。`,
    lead ? '你是本组负责人（lead）。' : `本组负责人（lead）ID：${group.leadMemberId}。`,
  ];
  if (group.leadDispatchOnly === true && lead && group.members.filter(row => row.disabled !== true).length > 1)
    lines.push(LEAD_DISPATCH_ONLY_RULE);
  return lines.join('\n');
}

export function teamPrompt(group: Group, memberId: string, worktrees?: string, identityName?: string, sandboxEnabled = false): string {
  const member = group.members.find(m => m.id === memberId)!;
  const lines = [teamHeader(group, member, identityName)];
  if (worktrees !== undefined) lines.push(MOUNTED_WORKTREES + worktrees + '。');
  if (member.instructions?.trim()) lines.push('本岗位说明：' + member.instructions);
  lines.push(GROUP_RULES + group.rules);
  lines.push(canContactSecretary(group, memberId) ? SECRETARY_CONTACT_GUIDANCE : secretaryContactRestriction(group.leadMemberId));
  lines.push(WORKSPACE_SERVICES_MCP_RULE);
  lines.push(TEAM_TOOL_REQUEST_RULE);
  lines.push(WORKSPACE_WRITE_BOUNDARY_RULE, SHARED_DOCS_RULE);
  if (sandboxEnabled) lines.push(WORKSPACE_SANDBOX_PREVIEW_RULE);
  lines.push(NO_BLOCKING_QUESTION_TOOL_RULE, NO_BLOCKING_SCHEDULE_RULE, GROUP_CHAT_CHANNEL_RULE);
  return lines.join('\n');
}

export function normalizePromptForResume(prompt: string | undefined, identityPrompt: string, group: Group, memberId: string) {
  const identityPrefix = identityPrompt ? identityPrompt + '\n\n' : '';
  if (!prompt?.startsWith(identityPrefix)) return prompt;
  let team = prompt.slice(identityPrefix.length);
  const contextStart = team.lastIndexOf('\n\n' + ROTATION_CONTEXT_HEADER + '\n');
  if (contextStart >= 0 && [GROUP_CHAT_CHANNEL_RULE, NO_BLOCKING_SCHEDULE_RULE, NO_BLOCKING_QUESTION_TOOL_RULE]
    .some(rule => team.slice(0, contextStart).endsWith('\n' + rule)))
    team = team.slice(0, contextStart);
  for (const rule of [
    GROUP_CHAT_CHANNEL_RULE, NO_BLOCKING_SCHEDULE_RULE, NO_BLOCKING_QUESTION_TOOL_RULE, WORKSPACE_SANDBOX_PREVIEW_RULE,
    SHARED_DOCS_RULE, WORKSPACE_WRITE_BOUNDARY_RULE,
    TEAM_TOOL_REQUEST_RULE, WORKSPACE_SERVICES_MCP_RULE,
  ]) {
    if (team.endsWith('\n' + rule)) team = team.slice(0, -rule.length - 1);
  }
  const guidance = [LEGACY_SECRETARY_MENTION_GUIDANCE, SECRETARY_CONTACT_GUIDANCE, secretaryContactRestriction(group.leadMemberId)]
    .find(rule => team.endsWith('\n' + rule));
  if (guidance) team = team.slice(0, -guidance.length - 1);
  team = normalizeIntroduction(team);
  const member = group.members.find(m => m.id === memberId)!;
  const header = normalizeIntroduction(teamHeader(group, member)) + '\n';
  if (!team.startsWith(header + MOUNTED_WORKTREES)) return identityPrefix + team;
  const end = team.indexOf('\n', header.length);
  return end < 0 ? prompt : identityPrefix + header + team.slice(end + 1);
}
