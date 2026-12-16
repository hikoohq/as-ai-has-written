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
  projectCommands?: readonly HarnessNativeCommand[];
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

const confirmed = new Set(['yolo', 'afk', 'add-dir', 'undo', 'revert', 'drop']);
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
  ['settings', ['身份配置', 'config']], ['auth', ['账号管理']], ['bye', ['关闭当前对话会话', 'stop']],
  ['rewind', ['会话历史或绑定']], ['keybindings', ['原生 TUI', 'tui']], ['terminal-setup', ['原生 TUI', 'tui']],
  ['statusline', ['原生 TUI', 'tui']], ['ide', ['原生 TUI', 'tui']],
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

export function eligibleProjectCommands(snapshot: PrivateNativeCommandsSnapshot): readonly HarnessNativeCommand[] {
  const { projectCommands = [], sessionActive } = snapshot;
  if (!sessionActive || !projectCommands.length) return projectCommands;

  const rpcNames = new Map<string, string>();
  for (const { name, dispatch } of [...snapshot.staticCommands, ...snapshot.dynamicCommands]) {
    if (dispatch === 'rpc') rpcNames.set(name.toLowerCase(), name);
  }
  return projectCommands.flatMap(command => {
    if (command.dispatch !== 'rpc') return [command];
    const name = rpcNames.get(command.name.toLowerCase());
    if (name === undefined) return [];
    return [name === command.name ? command : { ...command, name }];
  });
}

function commandLayers(snapshot: PrivateNativeCommandsSnapshot) {
  return [snapshot.dynamicCommands, eligibleProjectCommands(snapshot), snapshot.staticCommands] as const;
}

function fillCommandMetadata(command: HarnessNativeCommand, fallback: HarnessNativeCommand): HarnessNativeCommand {
  return { ...command,
    ...(!command.description && fallback.description && { description: fallback.description }),
    ...(!command.argHint && fallback.argHint && { argHint: fallback.argHint }),
    ...(!command.source && fallback.source && { source: fallback.source }),
  };
}

export function mergeSnapshotCommands(snapshot: PrivateNativeCommandsSnapshot) {
  const merged = new Map<string, { command: HarnessNativeCommand; fromDynamicOnly: boolean }>();
  for (const [index, layer] of commandLayers(snapshot).entries()) {
    const fromDynamicOnly = index === 0;
    const seen = new Set<string>();
    for (const command of layer) {
      const name = command.name.toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      const current = merged.get(name);
      if (!current) merged.set(name, { command, fromDynamicOnly });
      else {
        current.command = fillCommandMetadata(current.command, command);
        current.fromDynamicOnly &&= fromDynamicOnly;
      }
    }
  }
  return [...merged.values()];
}

/** A resolved row comes from mergeSnapshotCommands for the same snapshot. */
export function classifyNativeCommand(name: string, scope: PrivateCommandScope,
  snapshot?: PrivateNativeCommandsSnapshot, resolved?: HarnessNativeCommand): PrivateNativeCommandPolicy {
  name = name.toLowerCase();
  if (name === 'handoff' || (name === 'status' && scope === 'secretary')) return { kind: 'local', command: name };
  const replacement = blocked.get(name);
  if (replacement) {
    const [alternative, action] = replacement;
    return { kind: 'blocked', alternative, ...(action && { action }) };
  }
  if (snapshot?.targetId === 'antigravity-desktop' && desktopOnly.has(name)) return { kind: 'desktop-only' };
  let command = resolved?.name.toLowerCase() === name ? resolved : undefined;
  if (!command && snapshot) {
    for (const layer of commandLayers(snapshot)) {
      const match = layer.find(row => row.name.toLowerCase() === name);
      if (match) command = command ? fillCommandMetadata(command, match) : match;
    }
  }
  return command ? { kind: confirmed.has(name) ? 'confirm' : 'allowed', command } : { kind: 'unknown' };
}
