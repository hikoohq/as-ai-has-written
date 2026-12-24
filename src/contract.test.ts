import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { isVortexError } from '@hikoo-core/ai-law-contracts';
import { EXTERNAL_MCP_TOOLS, GROUP_TOOLS, parseExternalMcpTool, parseGroupTool, RELAY_TOOLS, SECRETARY_TOOLS } from './contract.js';

function assertInvalidManageWorktree(input: unknown, expectedPaths?: readonly string[]) {
  assert.throws(
    () => parseGroupTool('manage_worktree', input),
    (error: unknown) => {
      assert.ok(isVortexError(error), `Expected VortexError for ${JSON.stringify(input)}`);
      assert.equal(error.code, 'INVALID_ARGUMENT');
      if (expectedPaths) {
        const issues = Array.isArray(error.details?.issues) ? error.details.issues : [];
        const paths = issues.map((issue: unknown) => {
          const path = (issue as { path?: unknown }).path;
          return Array.isArray(path) ? path.join('.') : '';
        });
        for (const expected of expectedPaths) {
          assert.ok(paths.includes(expected), `Expected issue path "${expected}" in ${JSON.stringify(paths)} for ${JSON.stringify(input)}`);
        }
      }
      return true;
    },
  );
}

test('all exported MCP tools expose top-level object inputSchema without union wrappers', () => {
  const suites = [
    ['GROUP_TOOLS', GROUP_TOOLS],
    ['SECRETARY_TOOLS', SECRETARY_TOOLS],
    ['RELAY_TOOLS', RELAY_TOOLS],
    ['EXTERNAL_MCP_TOOLS', EXTERNAL_MCP_TOOLS],
  ] as const;

  let total = 0;
  for (const [suite, tools] of suites) {
    assert.ok(tools.length > 0, `${suite} must not be empty`);
    for (const tool of tools) {
      total += 1;
      const schema = tool.inputSchema;
      assert.equal(schema.type, 'object', `${suite}.${tool.name}: inputSchema.type must be "object"`);
      assert.equal(schema.oneOf, undefined, `${suite}.${tool.name}: inputSchema must not have top-level oneOf`);
      assert.equal(schema.anyOf, undefined, `${suite}.${tool.name}: inputSchema must not have top-level anyOf`);
      assert.ok(
        schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties),
        `${suite}.${tool.name}: inputSchema.properties must be an object`,
      );
    }
  }
  assert.equal(total, GROUP_TOOLS.length + SECRETARY_TOOLS.length + RELAY_TOOLS.length + EXTERNAL_MCP_TOOLS.length);

  const worktree = GROUP_TOOLS.find(tool => tool.name === 'manage_worktree');
  assert.ok(worktree);
  assert.equal(worktree.inputSchema.type, 'object');
  assert.equal(worktree.inputSchema.additionalProperties, false);
  assert.deepEqual(worktree.inputSchema.required, ['action']);
  assert.deepEqual(Object.keys(worktree.inputSchema.properties ?? {}).sort(), ['action', 'branch', 'from', 'memberId', 'repoId']);
  const actionSchema = worktree.inputSchema.properties?.action;
  assert.ok(actionSchema && typeof actionSchema === 'object' && !Array.isArray(actionSchema));
  assert.deepEqual(actionSchema.enum, ['list', 'create', 'remove']);
});

test('external MCP exposes seven strict tool objects and requires an unambiguous new-task identity', () => {
  assert.deepEqual(EXTERNAL_MCP_TOOLS.map(({ name }) => name),
    ['list_identities', 'list_workspaces', 'dispatch_task', 'get_task', 'wait_task', 'list_tasks', 'stop_task']);
  for (const { inputSchema } of EXTERNAL_MCP_TOOLS) assert.equal(inputSchema.additionalProperties, false);
  const task = { workspaceId: 'independent', prompt: 'Review this workspace.' };
  for (const patch of [{}, { harnessId: 'cli', identityId: 'developer' }, { harnessId: 'cli', extra: true }])
    assert.throws(() => parseExternalMcpTool('dispatch_task', { ...task, ...patch }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(parseExternalMcpTool('dispatch_task', { ...task, threadId: 'existing' }).input, { ...task, threadId: 'existing' });
  assert.throws(() => parseExternalMcpTool('wait_task', { workspaceId: 'independent', threadId: 'existing', timeoutSeconds: 301 }),
    { code: 'INVALID_ARGUMENT' });
});

test('manage_worktree validates list, create and remove inputs strictly', () => {
  // Valid list cases
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'list' }), {
    name: 'manage_worktree', input: { action: 'list' },
  });
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'list', repoId: 'app' }), {
    name: 'manage_worktree', input: { action: 'list', repoId: 'app' },
  });
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'list', memberId: 'worker' }), {
    name: 'manage_worktree', input: { action: 'list', memberId: 'worker' },
  });
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'list', repoId: 'app', memberId: 'worker' }), {
    name: 'manage_worktree', input: { action: 'list', repoId: 'app', memberId: 'worker' },
  });

  // Valid create cases
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'create', repoId: 'app', branch: 'feat/work' }), {
    name: 'manage_worktree', input: { action: 'create', repoId: 'app', branch: 'feat/work' },
  });
  assert.deepEqual(
    parseGroupTool('manage_worktree', { action: 'create', repoId: 'app', memberId: 'worker', branch: 'feat/work', from: 'main' }),
    { name: 'manage_worktree', input: { action: 'create', repoId: 'app', memberId: 'worker', branch: 'feat/work', from: 'main' } },
  );

  // Valid remove cases
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'remove', repoId: 'app' }), {
    name: 'manage_worktree', input: { action: 'remove', repoId: 'app' },
  });
  assert.deepEqual(parseGroupTool('manage_worktree', { action: 'remove', repoId: 'app', memberId: 'worker' }), {
    name: 'manage_worktree', input: { action: 'remove', repoId: 'app', memberId: 'worker' },
  });

  // Missing / unknown action and unknown keys
  assertInvalidManageWorktree(null);
  assertInvalidManageWorktree({});
  assertInvalidManageWorktree({ action: 'reset' });
  assertInvalidManageWorktree({ action: 'list', extra: true });
  assertInvalidManageWorktree({ action: 'create', repoId: 'app', branch: 'feat/work', extra: true });
  assertInvalidManageWorktree({ action: 'remove', repoId: 'app', extra: true });

  // list forbids branch and from
  assertInvalidManageWorktree({ action: 'list', branch: 'feat/work' }, ['branch']);
  assertInvalidManageWorktree({ action: 'list', from: 'main' }, ['from']);
  assertInvalidManageWorktree({ action: 'list', branch: 'feat/work', from: 'main' }, ['branch', 'from']);

  // create requires repoId and branch, and validates formats
  assertInvalidManageWorktree({ action: 'create' }, ['repoId', 'branch']);
  assertInvalidManageWorktree({ action: 'create', repoId: 'app' }, ['branch']);
  assertInvalidManageWorktree({ action: 'create', branch: 'feat/work' }, ['repoId']);
  assertInvalidManageWorktree({ action: 'create', repoId: 'app', branch: '   ' }, ['branch']);
  assertInvalidManageWorktree({ action: 'create', repoId: 'app', branch: 'feat/work', from: '   ' }, ['from']);
  assertInvalidManageWorktree({ action: 'create', repoId: '../bad', branch: 'feat/work' }, ['repoId']);

  // remove requires repoId and forbids branch and from
  assertInvalidManageWorktree({ action: 'remove' }, ['repoId']);
  assertInvalidManageWorktree({ action: 'remove', memberId: 'worker' }, ['repoId']);
  assertInvalidManageWorktree({ action: 'remove', repoId: 'app', branch: 'feat/work' }, ['branch']);
  assertInvalidManageWorktree({ action: 'remove', repoId: 'app', from: 'main' }, ['from']);
  assertInvalidManageWorktree({ action: 'remove', repoId: 'app', branch: 'feat/work', from: 'main' }, ['branch', 'from']);
  assertInvalidManageWorktree({ action: 'remove', branch: 'feat/work', from: 'main' }, ['repoId', 'branch', 'from']);

  // Invalid IDs on optional fields
  assertInvalidManageWorktree({ action: 'list', repoId: '../bad' }, ['repoId']);
  assertInvalidManageWorktree({ action: 'list', memberId: '../bad' }, ['memberId']);
  assertInvalidManageWorktree({ action: 'remove', repoId: 'app', memberId: '../bad' }, ['memberId']);
});
