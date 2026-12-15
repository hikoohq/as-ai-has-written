import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { busy, failedPrecondition, invalidArgument,
  type HarnessNativeCommand, type HarnessSessionStatus, type HarnessTurnResult } from '@hikoo-core/ai-law-contracts';
import type { Members } from './members.js';
import {
  classifyNativeCommand, parsePrivateSlashCommand, type PrivateCommandResult, type PrivateCommandScope,
  type PrivateCommandMode, type PrivateNativeCommandPolicy, type PrivateNativeCommandsSnapshot,
} from './native-command-policy.js';

type CommandInput = { mode?: PrivateCommandMode; quotes?: readonly unknown[]; attachments?: readonly unknown[] };
type Command = NonNullable<ReturnType<typeof parsePrivateSlashCommand>>;
type Selected = Extract<PrivateNativeCommandPolicy, { kind: 'local' | 'allowed' | 'confirm' }>;
type Session = { id: string; recordId: string };
type CommandCacheAccess = 'observe' | 'read-only';
const commandDirectories: Readonly<Record<string, string>> = {
  'claude-code-cli': '.claude', 'qwen-code-cli': '.qwen', 'codebuddy-cli': '.codebuddy',
};

export const plainCommandText = (text: string) => parsePrivateSlashCommand(text) ? '消息正文\n' + text : text;

export function privateSendCommand(text: string, mode?: PrivateCommandMode) {
  const command = mode === 'text' ? undefined : parsePrivateSlashCommand(text);
  if (!command && mode === 'confirm') throw invalidArgument('没有需要确认的原生命令。');
  return command;
}

export class PrivateCommands {
  private readonly commandsByDirectory = new Map<string, { source: string; commands: Promise<readonly HarnessNativeCommand[]> }>();

  constructor(private readonly members: Pick<Members, 'adapters' | 'call'>) {}

  remember(targetId: string, cwd: string, commands: readonly HarnessNativeCommand[]) {
    return this.projectCommands(targetId, cwd, commands, 'observe');
  }

  private projectCommands(targetId: string, cwd: string, commands: readonly HarnessNativeCommand[], access: CommandCacheAccess) {
    const key = JSON.stringify([targetId, cwd]);
    const source = JSON.stringify(commands);
    const cached = this.commandsByDirectory.get(key);
    if (cached?.source === source) return cached.commands;
    const projected = this.withProjectSources(targetId, cwd, commands);
    if (access === 'read-only') return projected;
    this.commandsByDirectory.delete(key);
    this.commandsByDirectory.set(key, { source, commands: projected });
    if (this.commandsByDirectory.size > 500) this.commandsByDirectory.delete(this.commandsByDirectory.keys().next().value!);
    return projected;
  }

  async snapshot(targetId: string | undefined, cwd: string, status?: HarnessSessionStatus, nativeDesktop = true,
    adapters?: Awaited<ReturnType<Members['adapters']>>, access: CommandCacheAccess = 'observe'): Promise<PrivateNativeCommandsSnapshot> {
    const adapter = targetId ? (adapters ?? await this.members.adapters()).find(row => row.targetId === targetId) : undefined;
    return this.withStatus({
      targetId, displayName: adapter?.displayName, openDesktop: nativeDesktop && adapter?.capabilities?.openDesktop === true,
      openTui: adapter?.capabilities?.openTui, tuiResume: adapter?.capabilities?.tuiResume,
      staticCommands: adapter?.capabilities?.nativeCommands ?? [], sessionActive: false, dynamicCommands: [], dynamicCached: false,
    }, cwd, status, access);
  }

  async withStatus(snapshot: PrivateNativeCommandsSnapshot, cwd: string, status?: HarnessSessionStatus,
    access: CommandCacheAccess = 'observe'): Promise<PrivateNativeCommandsSnapshot> {
    const { targetId } = snapshot;
    const sessionActive = status?.state === 'idle' || status?.state === 'running' || status?.state === 'starting';
    const commands = sessionActive && status?.availableCommands;
    const live = targetId && commands ? this.projectCommands(targetId, cwd, commands, access) : undefined;
    const cached = sessionActive ? undefined : this.commandsByDirectory.get(JSON.stringify([targetId, cwd]))?.commands;
    const dynamicCommands = await (sessionActive ? live : cached) ?? [];
    return { ...snapshot, sessionActive, dynamicCommands, dynamicCached: !sessionActive && dynamicCommands.length > 0 };
  }

  private async withProjectSources(targetId: string | undefined, cwd: string, commands: readonly HarnessNativeCommand[]) {
    const dir = targetId && commandDirectories[targetId];
    if (!dir) return commands;
    return Promise.all(commands.map(async command => {
      if (command.source || !/^[\w-]+(?::[\w-]+)*$/.test(command.name)) return command;
      const parts = command.name.split(':');
      const filename = parts.pop() + '.md';
      const exists = await stat(join(cwd, dir, 'commands', ...parts, filename)).then(info => info.isFile(), () => false);
      return exists ? { ...command, source: 'project' as const } : command;
    }));
  }

  select(command: Command, scope: PrivateCommandScope, input: CommandInput, snapshot?: PrivateNativeCommandsSnapshot) {
    const policy = classifyNativeCommand(command.name, scope, snapshot);
    if (policy.kind === 'blocked') throw failedPrecondition(`请使用 Hikoo 的「${policy.alternative}」。`,
      { code: 'COMMAND_BLOCKED', alternative: policy.alternative, ...(policy.action && { action: policy.action }) });
    if (policy.kind === 'desktop-only') throw failedPrecondition('此命令仅在 Antigravity 原生窗口可用。',
      { code: 'COMMAND_DESKTOP_ONLY', openDesktop: snapshot?.openDesktop === true });
    if (policy.kind === 'unknown') throw failedPrecondition('当前引擎未提供该命令。', { code: 'COMMAND_UNKNOWN' });
    if (policy.kind === 'confirm' && input.mode !== 'confirm')
      throw failedPrecondition('请确认执行此原生命令。', { code: 'COMMAND_CONFIRM_REQUIRED' });
    if (input.mode === 'confirm' && policy.kind !== 'confirm') throw invalidArgument('仅需确认的原生命令接受此参数。');
    if (input.quotes?.length || input.attachments?.length)
      throw invalidArgument('命令不能同时携带引用或图片。', { code: 'COMMAND_HAS_ATTACHMENTS' });
    return policy;
  }

  async run(session: Session, command: Command, policy: Selected): Promise<PrivateCommandResult> {
    if (policy.kind === 'local') throw invalidArgument('该命令由 Hikoo 执行。');
    const native = policy.command;
    const text = '/' + native.name + (command.args ? ' ' + command.args : '');
    const messageId = randomUUID();
    const turn = native.dispatch === 'rpc'
      ? await this.members.call<HarnessTurnResult>('harness.command', { sessionId: session.id, name: native.name, args: command.args, messageId })
      : await this.members.call<HarnessTurnResult>('harness.send', { sessionId: session.id, text, messageId });
    if (!turn.accepted || !turn.complete || turn.error) throw failedPrecondition(turn.error || '原生命令未完成。');
    return { kind: 'native', command: '/' + command.name, text: turn.text, recordId: session.recordId,
      notice: '原生命令已完成。', metrics: turn.metrics };
  }

  async idle(sessionId: string, known?: HarnessSessionStatus) {
    const status = known ?? await this.members.call<HarnessSessionStatus>('harness.status', { sessionId });
    if (status.state !== 'idle') throw busy('请等待当前回合结束或中断后再执行命令。');
    return status;
  }
}
