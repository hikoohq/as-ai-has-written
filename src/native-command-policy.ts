import type { HarnessNativeCommand, HarnessSessionMetrics } from '@hikoo-core/ai-law-contracts';

export type PrivateCommandScope = 'secretary' | 'member' | 'relay';
export type PrivateCommandMode = 'confirm' | 'text';
export type PrivateCommandAction = 'handoff' | 'tui' | 'stop' | 'config';

export interface PrivateNativeCommandsSnapshot {
  targetId?: string;
  displayName?: string;
  sessionActive: boolean;
  openDesktop?: boolean;
  openTui?: boolean;
  tuiResume?: boolean;
  staticCommands: readonly HarnessNativeCommand[];
  dynamicCommands: readonly HarnessNativeCommand[];
  dynamicCached: boolean;
}

export interface PrivateCommandResult {
  kind: 'native' | 'handoff';
  command: string;
  text?: string;
  notice?: string;
  recordId?: string;
  previousRecordId?: string;
  metrics?: HarnessSessionMetrics;
}

const allowed = new Set(['compact', 'compress', 'summarize', 'summary', 'cost', 'context', 'usage', 'diff', 'btw', 'review', 'plan', 'init']);
const confirmed = new Set(['yolo', 'afk', 'add-dir', 'undo', 'revert']);
const desktopOnly = new Set(['goal', 'plan', 'compact', 'boost', 'schedule', 'grill-me', 'teamwork', 'learn', 'browser']);

const blocked = new Map<string, readonly [string, PrivateCommandAction?]>([
  ['clear', ['新建或换代会话', 'handoff']], ['new', ['新建或换代会话', 'handoff']], ['reset', ['新建或换代会话', 'handoff']],
  ['resume', ['会话历史或绑定']], ['sessions', ['会话历史或绑定']], ['fork', ['会话历史或绑定']], ['branch', ['会话历史或绑定']],
  ['exit', ['关闭当前对话会话', 'stop']], ['quit', ['关闭当前对话会话', 'stop']],
  ['login', ['账号管理']], ['logout', ['账号管理']],
  ['model', ['身份配置', 'config']], ['models', ['身份配置', 'config']],
  ['mcp', ['身份工具配置', 'config']], ['config', ['身份配置', 'config']], ['permissions', ['身份权限配置', 'config']],
  ['theme', ['原生 TUI', 'tui']], ['themes', ['原生 TUI', 'tui']], ['vim', ['原生 TUI', 'tui']], ['editor', ['原生 TUI', 'tui']],
  ['hooks', ['身份工具配置', 'config']], ['connect', ['身份配置', 'config']], ['share', ['会话历史']],
]);

export const isSlashCommandToken = (token: string) => token.startsWith('/') && !token.includes('/', 1);

export function parsePrivateSlashCommand(text: string) {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match || match[1].length < 2 || !isSlashCommandToken(match[1])) return;
  const name = match[1].slice(1).toLowerCase();
  return { name, args: match[2]?.trim() };
}

export type PrivateNativeCommandPolicy =
  | { kind: 'local'; command: 'status' | 'handoff' }
  | { kind: 'allowed' | 'confirm'; command: HarnessNativeCommand }
  | { kind: 'blocked'; alternative: string; action?: PrivateCommandAction }
  | { kind: 'desktop-only' }
  | { kind: 'unknown' };

export function classifyNativeCommand(name: string, scope: PrivateCommandScope,
  snapshot?: PrivateNativeCommandsSnapshot): PrivateNativeCommandPolicy {
  if (name === 'handoff' || (name === 'status' && scope === 'secretary')) return { kind: 'local', command: name };
  const replacement = blocked.get(name);
  if (replacement) {
    const [alternative, action] = replacement;
    return { kind: 'blocked', alternative, ...(action && { action }) };
  }
  if (snapshot?.targetId === 'antigravity-desktop' && desktopOnly.has(name)) return { kind: 'desktop-only' };
  const command = snapshot?.dynamicCommands.find(row => row.name.toLowerCase() === name) ??
    snapshot?.staticCommands.find(row => row.name.toLowerCase() === name);
  if (command) {
    if (confirmed.has(name)) return { kind: 'confirm', command };
    if (allowed.has(name) || command.source === 'project' || command.source === 'skill' || name.startsWith('skill:'))
      return { kind: 'allowed', command };
  }
  return { kind: 'unknown' };
}
