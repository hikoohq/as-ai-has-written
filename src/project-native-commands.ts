import { constants, type Dirent } from 'node:fs';
import { open, opendir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { HarnessNativeCommand } from '@hikoo-core/ai-law-contracts';
import { parseMarkdownFrontmatter } from '@hikoo-core/ai-scroll-spec';

const MAX_DIRECTORY_ENTRIES = 64;
const MAX_COMMAND_DEPTH = 3;
const HEADER_BYTES = 2048;

type CommandDirectory = { path: string; suffixes: readonly string[]; nested?: boolean; prefix?: string };
type CommandLayout = {
  commands: readonly CommandDirectory[];
  skills: readonly string[];
  dispatch?: 'rpc';
  skillPrefix?: string;
};

const cliLayout = (root: string, suffixes: readonly string[] = ['.md']): CommandLayout => ({
  commands: [{ path: root + '/commands', suffixes, nested: true }],
  skills: [root + '/skills'],
});
const codebuddy = cliLayout('.codebuddy');
const layouts = new Map<string, CommandLayout>([
  ['claude-code-cli', cliLayout('.claude')],
  ['qwen-code-cli', cliLayout('.qwen', ['.toml', '.md'])],
  ['codebuddy-cli', codebuddy],
  ['codebuddy-cn-cli', codebuddy],
  ['gemini-cli', cliLayout('.gemini', ['.toml'])],
  ['cursor-cli', cliLayout('.cursor')],
  ['codex-cli', {
    commands: [{ path: '.codex/prompts', suffixes: ['.md'], prefix: 'prompts:' }],
    skills: ['.codex/skills', '.agents/skills'], dispatch: 'rpc', skillPrefix: 'skill:',
  }],
  ['opencode-cli', {
    commands: ['.opencode/commands', '.opencode/command'].map(path => ({ path, suffixes: ['.md'], nested: true })),
    skills: ['.opencode/skills', '.agents/skills'], dispatch: 'rpc',
  }],
  ['copilot-cli', {
    commands: [{ path: '.github/prompts', suffixes: ['.prompt.md'] }], skills: ['.github/skills'],
  }],
]);

async function workspaceEntry(root: string, path: string) {
  const actual = await realpath(path).catch(() => undefined);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (actual === root || actual?.startsWith(prefix)) return actual;
}

async function directoryEntries(root: string, path: string) {
  const entries: Dirent[] = [];
  const actual = await workspaceEntry(root, path);
  if (!actual) return entries;
  const dir = await opendir(actual).catch(() => undefined);
  if (!dir) return entries;
  for await (const entry of dir) {
    entries.push(entry);
    if (entries.length === MAX_DIRECTORY_ENTRIES) break;
  }
  return entries;
}

function tomlDescription(head: string): string | undefined {
  const fields = /^[ \t]*(?:\[|([\w.-]+)[ \t]*=[ \t]*("""|'''|(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')(?=[ \t]*(?:#|$)))?)/gm;
  for (let field = fields.exec(head); field; field = fields.exec(head)) {
    const [, key, value] = field;
    if (!key) break;
    if (value === '"""' || value === "'''") {
      const start = fields.lastIndex;
      const end = head.indexOf(value, start);
      if (end < 0) break;
      if (key === 'description') return head.slice(start, end);
      fields.lastIndex = end + 3;
    } else if (key === 'description' && value) {
      if (value.startsWith("'")) return value.slice(1, -1);
      try { return JSON.parse(value); } catch { return; }
    }
  }
}

async function commandHeader(root: string, path: string) {
  const actual = await workspaceEntry(root, path);
  if (!actual) return;
  const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return;
  try {
    if (!(await file.stat()).isFile()) return;
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function scanProjectCommands(targetId: string, cwd: string): Promise<HarnessNativeCommand[]> {
  const layout = layouts.get(targetId);
  const root = layout && await realpath(cwd).catch(() => undefined);
  if (!layout || !root) return [];
  const commands: HarnessNativeCommand[] = [];
  const seen = new Set<string>();
  const dispatch = layout.dispatch ?? 'prompt';
  const add = async (name: string, path: string, source: 'project' | 'skill') => {
    if (!name || name.length > 128 || /[\s/\p{Cc}]/u.test(name)) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    const head = await commandHeader(root, path).catch(() => undefined);
    if (head === undefined) return;
    const raw = path.endsWith('.toml') ? tomlDescription(head) : parseMarkdownFrontmatter(head, { stringScalars: true }).description;
    const description = typeof raw === 'string' ? raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim() : undefined;
    seen.add(key);
    commands.push({ name, source, dispatch, ...(description && { description }) });
  };
  const walk = async (rule: CommandDirectory, directory: string, depth: number, namespace = '') => {
    for (const entry of await directoryEntries(root, directory).catch(() => [])) {
      const path = join(directory, entry.name);
      const linked = entry.isSymbolicLink();
      if (depth > 0 && (entry.isDirectory() || linked)) await walk(rule, path, depth - 1, namespace + entry.name + ':');
      if (!entry.isFile() && !linked) continue;
      const suffix = rule.suffixes.find(suffix => entry.name.endsWith(suffix));
      if (!suffix) continue;
      const base = entry.name.slice(0, -suffix.length);
      if (base) await add((rule.prefix ?? '') + namespace + base, path, 'project');
    }
  };
  for (const rule of layout.commands) await walk(rule, join(root, rule.path), rule.nested ? MAX_COMMAND_DEPTH : 0);
  for (const path of layout.skills) {
    const directory = join(root, path);
    for (const entry of await directoryEntries(root, directory).catch(() => [])) {
      if (entry.isDirectory() || entry.isSymbolicLink())
        await add((layout.skillPrefix ?? '') + entry.name, join(directory, entry.name, 'SKILL.md'), 'skill');
    }
  }
  return commands;
}
