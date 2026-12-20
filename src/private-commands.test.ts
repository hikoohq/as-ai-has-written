import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failedPrecondition, type HarnessNativeCommand } from '@hikoo-core/ai-law-contracts';
import { classifyNativeCommand, mergeSnapshotCommands, type PrivateNativeCommandsSnapshot } from './native-command-policy.js';
import { PrivateCommands, privateSendCommand } from './private-commands.js';
import { scanProjectCommands } from './project-native-commands.js';

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'private-commands-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file: string, contents: string) => {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
    return path;
  };
  return { root, put };
}

test('private command policy permits declared commands and preserves the highest priority dispatch', () => {
  const dynamicOnly = { name: 'release-notes', dispatch: 'prompt' } as const;
  const snapshot: PrivateNativeCommandsSnapshot = { targetId: 'opencode-cli', sessionActive: true, dynamicCached: false,
    dynamicCommands: [{ name: 'Security-Review', dispatch: 'prompt' }, dynamicOnly],
    projectCommands: [{ name: 'security-review', dispatch: 'rpc', source: 'project', description: 'Project review' }],
    staticCommands: [
      { name: 'security-review', dispatch: 'rpc', description: 'Engine review', argHint: '[base]', source: 'builtin' },
      ...['settings', 'drop', 'status', 'handoff', 'plan'].map(name => ({ name, dispatch: 'prompt' as const })),
    ],
  };
  const merged = mergeSnapshotCommands(snapshot);
  const command = { name: 'Security-Review', dispatch: 'prompt', source: 'project', description: 'Project review', argHint: '[base]' };
  assert.deepEqual(merged.slice(0, 2), [{ command, fromDynamicOnly: false }, { command: dynamicOnly, fromDynamicOnly: true }]);
  assert.deepEqual(classifyNativeCommand('security-review', 'relay', snapshot), { kind: 'allowed', command });
  assert.deepEqual(classifyNativeCommand('security-review', 'relay', snapshot, merged[0].command), { kind: 'allowed', command });
  assert.deepEqual(classifyNativeCommand('release-notes', 'member', snapshot), { kind: 'allowed', command: dynamicOnly });
  assert.deepEqual(classifyNativeCommand('Settings', 'relay', snapshot), { kind: 'blocked', alternative: '身份配置', action: 'config' });
  assert.equal(classifyNativeCommand('drop', 'member', snapshot).kind, 'confirm');
  assert.deepEqual(classifyNativeCommand('handoff', 'member', snapshot), { kind: 'local', command: 'handoff' });
  assert.deepEqual(classifyNativeCommand('status', 'secretary', snapshot), { kind: 'local', command: 'status' });
  assert.equal(classifyNativeCommand('status', 'relay', snapshot).kind, 'allowed');
  assert.equal(classifyNativeCommand('plan', 'relay', { ...snapshot, targetId: 'antigravity-desktop' }).kind, 'desktop-only');
  assert.equal(classifyNativeCommand('missing', 'relay', snapshot).kind, 'unknown');
});

test('cold discovery reads the configured engine layouts and exact dispatch names', async t => {
  const { root, put } = await workspace(t);
  const markdown = '---\ndescription: >-\n  Review the current\n  changes.\n---\nbody';
  const toml = 'prompt = """\ndescription = "inside prompt"\n"""\ndescription = "Review the current changes." # metadata\n';
  const fixtures = [
    { target: 'claude-code-cli', path: '.claude/commands/git/claude.md', name: 'git:claude' },
    { target: 'qwen-code-cli', path: '.qwen/commands/git/qwen.toml', name: 'git:qwen' },
    { target: 'qwen-code-cli', path: '.qwen/commands/qwen-md.md', name: 'qwen-md' },
    { target: 'codebuddy-cli', path: '.codebuddy/skills/buddy/SKILL.md', name: 'buddy', source: 'skill' },
    { target: 'codebuddy-cn-cli', path: '.codebuddy/skills/buddy/SKILL.md', name: 'buddy', source: 'skill' },
    { target: 'gemini-cli', path: '.gemini/commands/git/gemini.toml', name: 'git:gemini' },
    { target: 'cursor-cli', path: '.cursor/commands/cursor.md', name: 'cursor' },
    { target: 'codex-cli', path: '.codex/prompts/codex.md', name: 'prompts:codex', dispatch: 'rpc' },
    { target: 'codex-cli', path: '.codex/skills/codex/SKILL.md', name: 'skill:codex', source: 'skill', dispatch: 'rpc' },
    { target: 'codex-cli', path: '.agents/skills/shared/SKILL.md', name: 'skill:shared', source: 'skill', dispatch: 'rpc' },
    { target: 'opencode-cli', path: '.opencode/commands/git/open.md', name: 'git:open', dispatch: 'rpc' },
    { target: 'opencode-cli', path: '.opencode/command/check.md', name: 'check', dispatch: 'rpc' },
    { target: 'opencode-cli', path: '.agents/skills/shared/SKILL.md', name: 'shared', source: 'skill', dispatch: 'rpc' },
    { target: 'copilot-cli', path: '.github/prompts/check.test.prompt.md', name: 'check.test' },
    { target: 'copilot-cli', path: '.github/skills/copilot/SKILL.md', name: 'copilot', source: 'skill' },
  ];
  for (const { path } of fixtures) await put(path, path.endsWith('.toml') ? toml : markdown);
  await put('.gemini/commands/nested-field.toml', '[metadata]\ndescription = "non-top-level"\n');
  for (const target of new Set(fixtures.map(row => row.target))) {
    const found = await scanProjectCommands(target, root);
    for (const { name, source = 'project', dispatch = 'prompt' } of fixtures.filter(row => row.target === target)) {
      assert.deepEqual(found.find(row => row.name === name), { name, source, dispatch, description: 'Review the current changes.' });
    }
    if (target === 'gemini-cli') assert.deepEqual(found.find(row => row.name === 'nested-field'),
      { name: 'nested-field', dispatch: 'prompt', source: 'project' });
  }
  assert.deepEqual(await scanProjectCommands('unrelated-cli', root), []);
});

test('project command discovery confines file reads and bounds directory traversal', async t => {
  const { root, put } = await workspace(t), cwd = join(root, 'workspace');
  const outside = await put('workspace-outside/leak.md', '---\ndescription: Outside\n---\n');
  const own = await put('workspace/.claude/commands/own.md', '---\ndescription: Inside\n---\n');
  await symlink(outside, join(dirname(own), 'outside.md'), 'file');
  await symlink(dirname(outside), join(dirname(own), 'outside-dir'), 'dir');
  await symlink(own, join(dirname(own), 'inside.md'), 'file');
  await symlink(dirname(outside), join(cwd, '.cursor'), 'dir');
  await put('workspace/.claude/commands/a/b/c/deep.md', 'Deep');
  await put('workspace/.claude/commands/a/b/c/d/too-deep.md', 'Too deep');
  await put('workspace/.claude/commands/long.md', '---\n#' + 'x'.repeat(2048) + '\ndescription: Too far\n---\n');
  const names = await scanProjectCommands('claude-code-cli', cwd);
  assert.deepEqual(names.map(command => command.name).sort(), ['a:b:c:deep', 'inside', 'long', 'own']);
  assert.equal(names.find(command => command.name === 'long')?.description, undefined);
  assert.deepEqual(await scanProjectCommands('cursor-cli', cwd), []);
  for (let index = 0; index < 66; index++) await put('workspace/.qwen/commands/cmd-' + index + '.md', 'Command');
  assert.equal((await scanProjectCommands('qwen-code-cli', cwd)).length, 64);
});

test('cold snapshots retain project commands and the last observed dynamic list independently', async t => {
  const { root, put } = await workspace(t);
  await put('.claude/commands/format.md', '---\ndescription: Format the workspace\n---\n');
  const commands = new PrivateCommands({ adapters: async () => [], call: async () => { throw new Error('Unexpected RPC'); } });
  const read = () => commands.snapshot('claude-code-cli', root);
  const cold = await read();
  assert.deepEqual([cold.sessionActive, cold.dynamicCached, cold.dynamicCommands], [false, false, []]);
  assert.deepEqual(cold.projectCommands, [{ name: 'format', dispatch: 'prompt', description: 'Format the workspace', source: 'project' }]);
  const availableCommands: HarnessNativeCommand[] = [{ name: 'Format', dispatch: 'prompt' }, { name: 'learn', dispatch: 'prompt' }];
  await commands.withStatus(cold, root, { state: 'idle', nativeSessionId: 'fixture', availableCommands });
  const cached = await read();
  assert.deepEqual([cached.projectCommands, cached.dynamicCached, cached.dynamicCommands],
    [cold.projectCommands, true, availableCommands]);
  assert.deepEqual(mergeSnapshotCommands(cached).find(row => row.command.name === 'Format')?.command,
    { ...availableCommands[0], source: 'project', description: 'Format the workspace' });
  await commands.withStatus(cold, root, { state: 'idle', nativeSessionId: 'fixture', availableCommands: [] }, 'read-only');
  assert.deepEqual((await read()).dynamicCommands, cached.dynamicCommands);
  await commands.withStatus(cold, root, { state: 'idle', nativeSessionId: 'fixture', availableCommands: [] });
  const cleared = await read();
  assert.deepEqual([cleared.projectCommands, cleared.dynamicCached, cleared.dynamicCommands], [cold.projectCommands, false, []]);
});

test('project prompt dispatch marks native intent and propagates a preflight refusal', async t => {
  const { root, put } = await workspace(t);
  await put('.gemini/commands/brief.toml', 'description = "Summarize the current work"');
  const refusal = failedPrecondition('Send a regular message first', { deliveryUncertain: false });
  const calls: Array<{ method: string; text: unknown; nativeCommand: unknown }> = [];
  const commands = new PrivateCommands({ adapters: async () => [],
    async call<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, text: params.text, nativeCommand: params.nativeCommand });
      if (calls.length === 1) throw refusal;
      if (calls.length === 2) return { accepted: true, complete: true, error: 'Adapter diagnostic: /tmp/native-command' } as T;
      return { accepted: true, complete: true } as T;
    },
  });
  const snapshot = await commands.snapshot('gemini-cli', root);
  const command = privateSendCommand('/brief notes')!;
  const run = () => commands.run({ id: 'fixture', recordId: 'record' }, command, commands.select(command, 'member', {}, snapshot));
  await assert.rejects(run(), error => error === refusal);
  await assert.rejects(run(), {
    code: 'FAILED_PRECONDITION', message: '原生命令未完成，请查看对应会话确认执行结果。',
    details: { code: 'COMMAND_EXECUTION_FAILED', userFacing: true },
  });
  assert.equal((await run()).kind, 'native');
  assert.deepEqual(calls, [
    { method: 'harness.send', text: '/brief notes', nativeCommand: true },
    { method: 'harness.send', text: '/brief notes', nativeCommand: true },
    { method: 'harness.send', text: '/brief notes', nativeCommand: true },
  ]);
});

test('active project RPC commands require current RPC declarations, including after a dynamic update', async t => {
  const { root, put } = await workspace(t);
  await put('.agents/skills/brief/SKILL.md', '---\ndescription: Brief the team\n---\n');
  const calls: Array<{ method: string; name: unknown }> = [];
  const commands = new PrivateCommands({ adapters: async () => [],
    async call<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, name: params.name });
      return { accepted: true, complete: true } as T;
    },
  });
  const cold = await commands.snapshot('codex-cli', root);
  const command = privateSendCommand('/skill:brief')!;
  const send = async (view: PrivateNativeCommandsSnapshot) =>
    commands.run({ id: 'fixture', recordId: 'record' }, command, commands.select(command, 'member', {}, view));
  assert.equal(classifyNativeCommand(command.name, 'member', cold).kind, 'allowed');
  assert.equal(mergeSnapshotCommands(cold)[0]?.command.name, 'skill:brief');

  const idle = { state: 'idle', nativeSessionId: 'fixture', availableCommands: [] } as const;
  const unreported = await commands.withStatus(cold, root, idle);
  assert.equal(unreported.projectCommands, undefined);
  const patched = { ...cold, sessionActive: true, dynamicCommands: [] };
  assert.deepEqual(mergeSnapshotCommands(patched), []);
  for (const view of [unreported, patched])
    await assert.rejects(send(view), { code: 'FAILED_PRECONDITION', details: { code: 'COMMAND_UNKNOWN' } });
  assert.equal(calls.length, 0);

  const declared = { name: 'skill:Brief', dispatch: 'rpc' } as const;
  const active = await commands.withStatus(cold, root, { ...idle, availableCommands: [declared] });
  assert.equal(mergeSnapshotCommands(active)[0]?.command.description, 'Brief the team');
  await send(active);
  const fromStatic = await commands.withStatus({ ...cold, staticCommands: [declared] }, root, idle);
  await send(fromStatic);
  assert.deepEqual(calls, [
    { method: 'harness.command', name: declared.name },
    { method: 'harness.command', name: declared.name },
  ]);

  const asPrompt = { ...patched, dynamicCommands: [{ name: 'skill:brief', dispatch: 'prompt' as const }] };
  const [prompt] = mergeSnapshotCommands(asPrompt);
  assert.deepEqual(prompt, { command: asPrompt.dynamicCommands[0], fromDynamicOnly: true });
  assert.deepEqual(classifyNativeCommand(command.name, 'member', asPrompt, prompt.command), { kind: 'allowed', command: prompt.command });
});
