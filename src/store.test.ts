import { strict as assert } from 'node:assert';
import { realpathSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { notSupported, type CoreIdentityItem, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { appendEvent, createWorkspace, memberPaths, readEvents, readGroup, readResource, readSessionIndex, readWorkspaceFile, userTagsPath, workspacePaths, writeCursors, writeGroup,
  writeResource, writeSessionIndex, writeWorkspaceFile, type Document, type GroupEvent, type Mcp, type Skill } from '@hikoo-core/ai-scroll-spec';
import { readJsonFile, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { ListPrefsStore } from './list-prefs.js';
import { readDoc, writeDoc } from './docs.js';
import { clearProgress, MAX_STEPS, readProgress, updateProgress } from './progress.js';
import { PLUGIN_ID } from './contract.js';
import { ChatEventReader } from './chat-events.js';
import { Members } from './members.js';
import { composeMessage, deliveries, GROUP_CHAT_CHANNEL_RULE, LEAD_DISPATCH_ONLY_RULE, memberDisplayName, NO_BLOCKING_QUESTION_TOOL_RULE, NO_BLOCKING_SCHEDULE_RULE, normalizePromptForResume, pair,
  ROTATION_CONTEXT_HEADER, TEAM_TOOL_REQUEST_RULE, teamPrompt, USER_INTERRUPT_QUEUED, WORKSPACE_SANDBOX_PREVIEW_RULE, WORKSPACE_SERVICES_MCP_RULE,
  type Message } from './rules.js';
import { buildRotationContext } from './session-rotation.js';
import { GroupStore, type EventInput, type ProjectGroup } from './store.js';
import { extractPortableGroupTemplate, GroupTemplates } from './templates.js';
import { inferAutoOrgChart, orgChartPath, OrgChartService, reconcileOrgChart, type OrgChartGetResult } from './org-chart.js';
import { Tasks } from './tasks.js';
import { capabilityStub, deferred, fixtureContext, fixtureHost, fixturePlugin, group, groupCaller, groupFixture, secretaryFixture, secretaryGroup, stamp, until } from '../testing/groups.js';

function mockNoActiveWorkspaceSessions(t: TestContext) {
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    return method === 'sessions.activeInWorkspace' ? Promise.resolve([]) : call.call(this, method, params);
  });
}

test('workspace archiving preserves service settings saved during the archive checks', async t => {
  const { store, root, workspaceId } = await groupFixture(t);
  const workspace = (await readWorkspaceFile(root))!;
  const serviceSettings = {
    services: [{ id: 'preview', name: 'Preview', command: ['preview'] }],
    portRange: { start: 4200, end: 4210 },
    'x-workspace-settings': { retained: true },
  };
  await store.setWorkspaceArchived(workspaceId, true, {
    hasActiveSessions: async () => {
      await writeWorkspaceFile(root, { ...workspace, ...serviceSettings });
      return false;
    },
  });
  assert.deepEqual(await readWorkspaceFile(root), { ...workspace, ...serviceSettings, archived: true });
});

test('seat names render the current identity in the prompt and preserve static names', () => {
  const member = { ...group.members[0], name: '架构{identity}' };
  const project = { ...group, members: [member, ...group.members.slice(1)] };
  for (const name of ['大圣女', '猫猫', '大肥鱼']) {
    assert.equal(memberDisplayName(member, name), '架构' + name);
    assert.ok(teamPrompt(project, member.id, undefined, name).includes('成员「架构' + name + '」'));
  }
  assert.equal(memberDisplayName({ ...member, overrideName: '  静态  岗位  ' }, '猫猫'), '静态  岗位');
  assert.equal(memberDisplayName({ ...member, name: '  静态  岗位  ' }, '猫猫'), '  静态  岗位  ');
  assert.equal(memberDisplayName({ ...member, overrideName: '常识裁判 {identity} A' }), '常识裁判 A');
  assert.equal(memberDisplayName({ ...member, overrideName: '{identity}' }), member.harness);
});

test('a cached log reloads after external and other instance appends', async t => {
  const f = await groupFixture(t), another = new GroupStore(f.home, f.store.host);
  const [old, next] = await Promise.all([f.snapshot(), another.snapshot(f.workspaceId)]);
  const note = (id: string): EventInput => ({ type: 'message', from: 'user', text: id, mentions: [], rootUserMessageId: id });
  await f.store.append(old, note('one'), 'one'); const file = workspacePaths(f.root).events;
  await appendEvent(file, { ...note('external'), id: 'external', seq: 2, ts: new Date().toISOString() });
  assert.deepEqual((await f.snapshot()).events.map(event => event.id), ['one', 'external']);
  await Promise.all([another.append(next, note('three'), 'three'), f.store.append(old, note('four'), 'four')]);
  const events = await readEvents(file); assert.deepEqual(events.map(event => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(events.map(event => event.id).sort(), ['external', 'four', 'one', 'three']);
  const reader = new GroupStore(f.home, f.store.host), parse = t.mock.method(JSON, 'parse').mock;
  const parsed = () => parse.calls.filter(call => call.result?.type === 'message').length, tail = await reader.chatPage(f.workspaceId, { limit: 1 });
  assert.deepEqual([tail.events[0].id, tail.totalMessages, tail.hasMore, parsed()], [events[3].id, 4, true, 1]);
  await appendEvent(file, { ...note('delta'), id: 'delta', seq: 5, ts: stamp });
  const { events: delta, totalMessages } = await reader.chatPage(f.workspaceId, { afterSeq: 4 });
  assert.deepEqual([delta.map(event => event.id), totalMessages, parsed()], [['delta'], 5, 2]);
});

test('chat pages read one log snapshot for their window, previews, queue and cursors', async t => {
  const { store, root, workspaceId } = await groupFixture(t);
  const { group } = await store.project(workspaceId);
  const message = (id: string, seq: number): GroupEvent =>
    ({ type: 'message', id, seq, ts: stamp, from: 'user', text: id, mentions: [], rootUserMessageId: id });
  const original = message('original', 1), priority = message('priority', 3), delivered = message('delivered', 5);
  const events: GroupEvent[] = [
    original,
    { type: 'delivery', id: 'queued', seq: 2, ts: stamp, messageId: original.id, to: 'worker', status: 'queued', auto: false },
    priority,
    { type: 'delivery', id: 'interrupt', seq: 4, ts: stamp, messageId: priority.id, to: 'worker', status: 'queued', auto: false, reason: USER_INTERRUPT_QUEUED },
    delivered,
    { type: 'delivery', id: 'promoted', seq: 6, ts: stamp, messageId: delivered.id, to: 'worker', status: 'queued', auto: false, reason: USER_INTERRUPT_QUEUED },
    { type: 'delivery', id: 'sent', seq: 7, ts: stamp, messageId: delivered.id, to: 'worker', status: 'delivered', auto: false },
    { type: 'message', id: 'reply', seq: 8, ts: stamp, from: 'lead', text: 'Reply', mentions: [], rootUserMessageId: original.id, replyTo: original.id },
    { type: 'delivery', id: 'sending', seq: 9, ts: stamp, messageId: priority.id, to: 'lead', status: 'unverified', auto: false, reason: 'SENDING' },
  ];
  const file = workspacePaths(root).events, next = message('next', 10), line = JSON.stringify(next);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, [...events.map(row => JSON.stringify(row)), line.slice(0, -1)].join('\n'));
  await writeCursors(root, { lead: 2 });
  const inspect = t.mock.method(ChatEventReader.prototype, 'inspect').mock;
  const queue = {
    activeDeliveries: [{ messageId: 'priority', to: 'lead', seq: 3 }],
    queuedDeliveries: [
      { messageId: 'priority', seq: 3, to: 'worker', position: 1, text: 'priority' },
      { messageId: 'original', seq: 1, to: 'worker', position: 2, text: 'original' },
    ],
  };
  const common = { group, cursors: { lead: 2, worker: 0, reader: 0 }, ...queue };
  const replyPreviews = { original: { id: 'original', seq: 1, from: 'user', text: 'original' } };
  assert.deepEqual(await store.chatPage(workspaceId, { limit: 3 }), {
    ...common, events: events.slice(2), totalMessages: 4, hasMore: true, oldestSeq: 3, replyPreviews,
  });
  const first = inspect.callCount();
  assert.deepEqual(await store.chatPage(workspaceId, { beforeSeq: 3, limit: 1 }), {
    ...common, events: events.slice(0, 2), totalMessages: 4, hasMore: false, oldestSeq: 1,
  });
  const second = inspect.callCount();
  await appendFile(file, '}\n');
  assert.deepEqual(await store.chatPage(workspaceId, { afterSeq: 7 }), {
    ...common, events: [...events.slice(7), next], totalMessages: 5, replyPreviews,
  });
  assert.deepEqual([first, second - first, inspect.callCount() - second], [1, 1, 1]);
});

test('dispatch-only policy follows the lead and persists for multi-member groups', async t => {
  const f = await groupFixture(t);
  const update = (leadDispatchOnly: boolean) => f.store.updateGroup(f.workspaceId, current => ({ ...current, leadDispatchOnly }));
  const { group: enabled } = await update(true);
  assert.equal((await readGroup(f.root))?.leadDispatchOnly, true);
  assert.equal(extractPortableGroupTemplate(enabled).leadDispatchOnly, true);
  assert.ok(teamPrompt(enabled, 'lead').includes(LEAD_DISPATCH_ONLY_RULE));
  assert.equal(normalizePromptForResume(teamPrompt(enabled, 'lead', 'repo：branch'), '', enabled, 'lead'),
    normalizePromptForResume(teamPrompt(enabled, 'lead'), '', enabled, 'lead'));
  assert.ok(!teamPrompt(enabled, 'worker').includes(LEAD_DISPATCH_ONLY_RULE));
  assert.ok(teamPrompt({ ...enabled, leadMemberId: 'worker' }, 'worker').includes(LEAD_DISPATCH_ONLY_RULE));
  assert.ok(!teamPrompt({ ...enabled, members: [enabled.members[0]] }, 'lead').includes(LEAD_DISPATCH_ONLY_RULE));
  await update(false);
  assert.equal((await readGroup(f.root))?.leadDispatchOnly, undefined);
});

test('rotation context is bounded, projects private segments and is ignored for resume matching', () => {
  const worker = 'worker';
  const events = Array.from({ length: 11 }, (_, n): Message => ({ type: 'message', seq: n + 1,
    id: 'm' + n, ts: stamp, rootUserMessageId: 'm' + n, from: 'user', mentions: [worker, 'reader'],
    text: 'Private reader segment', preamble: 'Shared', parts: [{ to: [worker], text: 'Worker work ' + n },
      { to: ['reader'], text: 'Private reader segment' }], xAuthorSnapshot: { name: 'Original' } }));
  const context = buildRotationContext(events, { specVersion: '1', title: 'Tasks', status: 'in_progress', updatedAt: stamp,
    updatedBy: 'lead', steps: [{ id: 'work', title: 'Continue work', status: 'in_progress' },
      { id: 'done', title: 'Completed step', status: 'done' }] }, worker, 'lead')!;
  assert.match(context, /Continue work[\s\S]*#11 Original：Shared Worker work 10/);
  assert.doesNotMatch(context, /Private reader segment|Completed step|#1 Original/);
  const long = events.map(row => ({ ...row, preamble: '长'.repeat(300) }));
  assert.ok(Array.from(buildRotationContext(long, null, worker, 'lead')!).length <= 1800);
  const prompt = teamPrompt(group, worker);
  const normalized = normalizePromptForResume(prompt, '', group, worker);
  const previous = prompt.replace('\n' + NO_BLOCKING_SCHEDULE_RULE, '');
  assert.ok(prompt.includes(NO_BLOCKING_SCHEDULE_RULE));
  for (const version of [prompt, previous, previous.replace('\n' + GROUP_CHAT_CHANNEL_RULE, '')]) {
    assert.equal(normalizePromptForResume(version, '', group, worker), normalized);
    assert.equal(normalizePromptForResume(version + '\n\n' + ROTATION_CONTEXT_HEADER + '\n' + context, '', group, worker), normalized);
  }
});

test('combined message prefixes include every target without repeating complete leading mentions', () => {
  const members = ['t1', 't2', 't1-track-lead'].map(id => ({ ...group.members[0], id }));
  for (const [to, text, expected] of [
    [['t1'], '  @t1，确认', '@t1，确认'],
    [['t1', 't2'], '@t2,\n@t1：检查', '@t2,\n@t1：检查'],
    [['t1', 't2'], '@t1 确认', '@t1 @t2 @t1 确认'],
    [['t1'], '@t1-track-lead 确认', '@t1 @t1-track-lead 确认'],
  ] as [string[], string, string][]) {
    const message = composeMessage({ parts: [{ to, text }] }, members);
    assert.deepEqual([message.content, message.partTargets], [expected, to]);
  }
});

test('documents resolve a workspace alias and reject traversal and escaping symlinks', async t => {
  const f = await groupFixture(t), { name } = await writeDoc(f.root, group, 'lead', { title: 'Decision', content: 'Approved.' });
  const root = realpathSync(f.root), parent = dirname(root), workspaceAlias = join(parent, 'workspace-alias');
  await symlink(root, workspaceAlias, 'junction');
  assert.equal((await readDoc(workspaceAlias, group, name)).content, 'Approved.');

  const outside = join(parent, 'outside.md'), alias = '002-lead-worker-outside.md';
  await writeFile(outside, 'Outside');
  await symlink(outside, join(root, 'docs', alias));
  await assert.rejects(readDoc(workspaceAlias, group, '../outside.md'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(readDoc(workspaceAlias, group, alias), { code: 'FAILED_PRECONDITION' });
});

test('document numbering continues from older two-digit filenames', async t => {
  const f = await groupFixture(t), docs = join(f.root, 'docs');
  await mkdir(docs, { recursive: true });
  await Promise.all(['00', '01', '02'].map(seq => writeFile(join(docs, seq + '-lead-worker-previous.md'), 'Previous note')));
  const saved = await writeDoc(f.root, group, 'lead', { title: 'Decision', content: 'Approved.' });
  assert.equal(saved.name, '003-lead-lead-Decision.md');
});
test('tasks use the progress bar and preserve it on failed assignment or startup', async t => {
  const f = await groupFixture(t, { ...group, members: [...group.members.slice(0, 2), { ...group.members[2], disabled: true }] });
  const { workspaceId, root } = f, tasks = new Tasks(f.chat),
    input = { workspaceId, title: 'Verify', owner: 'worker', notify: true, status: 'queued' as const };
  const { progress, step, message: assignment, needsStart } = await tasks.assign(input);
  assert.deepEqual([progress.title, progress.status, step.status, needsStart], [group.name, 'in_progress', 'queued', true]);
  const remaining = Array.from({ length: MAX_STEPS - 1 }, (_, i) => ({ title: 'Queued', status: 'queued', owner: ['各线', 'reader'][i] }));
  const { steps } = await updateProgress(root, { steps: [step, ...remaining] }, 'lead'), saved = await updateProgress(root, { summary: 'Ready for review' }, 'lead');
  assert.deepEqual([saved.title, saved.status, saved.steps], [progress.title, progress.status, steps]);
  await assert.rejects(tasks.assign(input), { code: 'FAILED_PRECONDITION', details: { code: 'TASK_LIMIT_REACHED', maxSteps: MAX_STEPS } });
  const start = (stepId: string, expectedOwner?: string) => tasks.setStatus({ workspaceId, stepId, startOwner: true, expectedOwner });
  await assert.rejects(start(saved.steps[1].id), { code: 'INVALID_ARGUMENT', details: { code: 'INVALID_TASK_OWNER' } });
  await assert.rejects(start(saved.steps[2].id), { code: 'FAILED_PRECONDITION', details: { code: 'MEMBER_DISABLED', memberId: 'reader' } });
  t.mock.method(f.members, 'start', async () => { throw Error('Harness failed to start'); });
  await assert.rejects(start(step.id, 'lead'), { details: { code: 'TASK_OWNER_CHANGED', expectedOwner: 'lead', currentOwner: 'worker' } });
  await assert.rejects(start(step.id), { message: 'Harness failed to start' }); assert.deepEqual((await readProgress(root)).progress, saved);
  const reassign = (stepId: string) => tasks.reassign({ workspaceId, stepId, owner: 'lead', notify: true });
  const { previousOwner, step: next, message: receipt } = await reassign(step.id),
    message = (await f.snapshot()).events.find(event => event.type === 'message' && event.id === receipt?.id);
  assert.deepEqual([previousOwner, next.owner, message?.mentions, message?.cc], ['worker', 'lead', ['lead'], ['worker']]);
  assert.equal((await f.receipts()).get(pair(assignment!.id, 'worker'))?.reason, 'TASK_SUPERSEDED');
  await assert.rejects(reassign('missing'), { code: 'NOT_FOUND', details: { code: 'STEP_NOT_FOUND', stepId: 'missing' } });
  assert.deepEqual((await tasks.overview()).groups[0].steps[0], { ...step, owner: 'lead' });
  assert.deepEqual([await clearProgress(root), await clearProgress(root), (await readProgress(root)).progress],
    [{ cleared: true }, { cleared: false }, null]);
  await writeFile(join(workspacePaths(root).hikoo, 'progress.json'), '{'); assert.deepEqual((await tasks.overview()).groups[0].steps, []);
});
const tool = { kind: 'mcp', id: 'notes' } as const;
test('an unreadable member index does not cause another summary to backfill an external session', async t => {
  const { store, members, root, workspaceId, states } = await groupFixture(t);
  const index = (await readSessionIndex(root, 'worker'))!;
  await writeFile(memberPaths(root, 'worker').sessionIndex, '{');
  const external = 'external';
  states.set(external, 'idle');
  states.set('reader', 'idle');
  const project = await store.project(workspaceId), live = await members.listSessions();
  const summarize = () => members.summarizeGroups([project], live);
  assert.equal((await summarize()).get(workspaceId)?.onlineCount, 1);
  assert.deepEqual(members.ownerOf('reader'), { workspaceId, memberId: 'reader' });

  index.records[0].nativeSessionId = external;
  await writeSessionIndex(root, 'worker', index);
  assert.equal((await summarize()).get(workspaceId)?.onlineCount, 1);
  assert.equal(members.ownerOf(external), undefined);
});

test('group summaries include only enabled active seats and count TUI takeover as running', async t => {
  const lead = { ...group.members[0], overrideName: '  Shift lead  ', role: 'Review' };
  const starting = { id: 'booting', name: 'Booting', identity: 'worker', role: '' };
  const f = await groupFixture(t, { ...group, members: [lead, starting,
    ...['failed', 'exited', 'unknown', 'idle', 'stopped', 'disabled', 'tui', 'tui-attached']
      .map(id => ({ id, name: id, role: '', harness: 'test-cli' })),
  ] });
  const { members, store, workspaceId, states, listSessions } = f;
  states.set('disabled', 'running');
  await members.summarizeGroups([await store.project(workspaceId)], await members.listSessions());
  assert.equal(members.currentSessionId(workspaceId, 'disabled'), 'disabled');
  await store.updateGroup(workspaceId, current => ({ ...current, members: current.members.map(member =>
    member.id === 'disabled' ? { ...member, disabled: true } : member) }));
  const project = await store.project(workspaceId);
  states.set('lead', 'running');
  states.set('booting', 'starting');
  states.set('failed', 'error');
  states.set('exited', 'exited');
  states.set('unknown', 'unknown');
  states.set('idle', 'idle');
  states.set('tui-attached', 'idle');
  t.mock.method(members, 'isInTui', (id: string, memberId: string) =>
    id === workspaceId && (memberId === 'tui' || memberId === 'tui-attached'));
  const live = await members.listSessions(), calls = listSessions.mock.callCount();
  const { activeSince, ...summary } = (await members.summarizeGroups([project], live)).get(workspaceId)!;
  assert.ok(activeSince);
  assert.deepEqual(summary, {
    runningCount: 4, onlineCount: 5, errorCount: 3,
    activeMembers: [
      { memberId: 'lead', name: 'Shift lead', role: 'Review', harness: 'test-cli', state: 'running' },
      { memberId: 'booting', name: 'Booting', identity: 'worker', state: 'starting' },
      { memberId: 'failed', name: 'failed', harness: 'test-cli', state: 'error' },
      { memberId: 'exited', name: 'exited', harness: 'test-cli', state: 'exited' },
      { memberId: 'unknown', name: 'unknown', harness: 'test-cli', state: 'unknown' },
      { memberId: 'tui', name: 'tui', harness: 'test-cli', state: 'running' },
      { memberId: 'tui-attached', name: 'tui-attached', harness: 'test-cli', state: 'running' },
    ],
  });
  const quiet = { ...project, group: { ...project.group, members: project.group.members.filter(({ id }) => id === 'idle' || id === 'stopped') } };
  assert.deepEqual((await members.summarizeGroups([quiet], live)).get(workspaceId), { runningCount: 0, onlineCount: 1, errorCount: 0 });
  assert.equal(listSessions.mock.callCount(), calls);
});

test('member sessions compare configuration and write handoffs outside the prompt', async t => {
  const member = { id: 'worker', name: 'Worker', identity: 'worker', role: 'Plan\nReview',
    instructions: 'Check\n你名下挂载的 Git worktree：原文。' };
  const project = { ...group, members: [group.members[0], member], sharedTools: [tool], rules: 'Rule one\nRule two' };
  const f = await groupFixture(t, project), input = { workspaceId: f.workspaceId, memberId: member.id };
  const setTool = (command: string) => writeResource(f.home, 'mcp', tool.id, { name: tool.id, command });
  await setTool('first'); await writeResource(f.home, 'identity', member.identity, { name: member.name, harness: 'test-cli', tools: [tool] });
  const saved = await readResource(f.home, 'mcp', tool.id); assert.ok(saved.kind === 'mcp');
  const systemPrompt = teamPrompt(project, member.id, 'repo：branch');
  const normalized = normalizePromptForResume(systemPrompt, '', project, member.id)!;
  assert.ok(systemPrompt.includes(TEAM_TOOL_REQUEST_RULE));
  const beforeToolRequests = systemPrompt.replace('\n' + TEAM_TOOL_REQUEST_RULE, '');
  assert.equal(normalizePromptForResume(beforeToolRequests, '', project, member.id), normalized);
  assert.ok(normalized.endsWith('本岗位说明：Check\n你名下挂载的 Git worktree：原文。\n本组规矩：Rule one\nRule two'));
  const previewPrompt = teamPrompt(project, member.id, 'repo：branch', undefined, true);
  assert.ok(previewPrompt.endsWith([WORKSPACE_SANDBOX_PREVIEW_RULE, NO_BLOCKING_QUESTION_TOOL_RULE, NO_BLOCKING_SCHEDULE_RULE, GROUP_CHAT_CHANNEL_RULE].join('\n')));
  assert.equal(normalizePromptForResume(previewPrompt + '\n\n' + ROTATION_CONTEXT_HEADER + '\nContext', '', project, member.id), normalized);
  const saveRecord = (routeAndTools: Document, prompt = systemPrompt) => writeSessionIndex(f.root, member.id, { specVersion: '1', current: 'record', records: [{
    id: 'record', identity: member.identity, harnessDir: f.root, harnessId: 'test-cli', targetId: 'test-cli', nativeSessionId: 'thread', createdAt: stamp,
    'x-vortex': { ownerPluginId: PLUGIN_ID, extra: { systemPrompt: prompt }, ...routeAndTools }, }] });
  const resumeError = new Error('Cannot resume member session');
  let failResume = true;
  const calls = t.mock.method(f.store.host, 'callCapability', async <T>(_capability: string, method: string) => {
    if (failResume && method === 'sessions.resume') throw resumeError;
    return (method.startsWith('sessions.') ? { id: method, recordId: 'new-record', status: { state: 'idle' } } : []) as T;
  });
  const legacyPrompt = beforeToolRequests
    .replace('\n' + WORKSPACE_SERVICES_MCP_RULE, '').replace('\n' + NO_BLOCKING_QUESTION_TOOL_RULE, '')
    .replace('\n' + NO_BLOCKING_SCHEDULE_RULE, '').replace('\n' + GROUP_CHAT_CHANNEL_RULE, '');
  await saveRecord({}, legacyPrompt);
  await assert.rejects(f.members.start(input), error => error === resumeError);
  assert.equal(calls.mock.calls.some(call => call.arguments[1] === 'workspace.services.list'), false);
  failResume = false;
  assert.equal((await f.members.start(input)).id, 'sessions.resume');
  assert.equal(calls.mock.calls.some(call => call.arguments[1] === 'workspace.services.list'), true);
  await writeResource(f.home, 'identity', member.identity, { accountId: 'work' }); assert.equal((await f.members.start(input)).id, 'sessions.openMember');
  const started = calls.mock.calls.find(call => call.arguments[1] === 'sessions.openMember')!.arguments[2]?.extra as { systemPrompt: string };
  assert.match(started.systemPrompt, /list_services \/ manage_service.*manage_port/u);
  assert.equal(started.systemPrompt.includes(WORKSPACE_SANDBOX_PREVIEW_RULE), process.platform === 'darwin');
  await saveRecord({ route: { mode: 'account', accountId: 'work' },
    resolvedTools: [{ kind: saved.kind, targetId: saved.targetId, digest: saved.digest }] });
  assert.equal((await f.members.restart(input, 'lead')).resumed, true);
  await setTool('changed');
  await writeWorkspaceFile(f.root, { ...(await readWorkspaceFile(f.root))!, sandbox: { enabled: false } });
  assert.equal((await f.store.listGroupRows()).projects.find(row => row.workspaceId === f.workspaceId)?.sandboxEnabled, false);
  const rotated = await f.members.restart({ ...input, handoffNote: '  Continue.  ' });
  assert.deepEqual([rotated.resumed, rotated.predecessorRecordId, rotated.recordId], [false, 'record', 'new-record']);
  const opened = calls.mock.calls.filter(call => call.arguments[1] === 'sessions.openMember').at(-1);
  assert.equal(opened!.arguments[2]?.predecessorRecordId, 'record');
  assert.ok(!(opened!.arguments[2]?.extra as { systemPrompt: string }).systemPrompt.includes(WORKSPACE_SANDBOX_PREVIEW_RULE));
  assert.doesNotMatch(JSON.stringify(opened!.arguments[2]), /Continue\./);
  const [message, delivery] = (await f.snapshot()).events; assert.ok(message.type === 'message' && delivery.type === 'delivery');
  assert.deepEqual([message.id, message.from, message.mentions, delivery.messageId, delivery.status],
    [rotated.handoffMessageId, 'user', ['worker'], rotated.handoffMessageId, 'queued']);
  assert.match(message.text, /^\[换代交接\] Continue\.\n.*recordId=record/u);
});
test('groups.list maps core identity options, labels and tools alongside local tool summaries', async t => {
  const { home, store } = await groupFixture(t), skillPath = join(home, 'skills', 'brief'); await mkdir(skillPath, { recursive: true });
  await writeFile(join(skillPath, 'SKILL.md'), '---\nname: brief\ndescription: Summarize a review.\n---\nSummarize the review.\n');
  await writeResource(home, 'mcp', 'notes', { name: 'Notes', command: 'notes' }); await writeFile(join(home, 'mcp', 'broken.json'), '{');
  const issue = { kind: 'mcp', file: 'broken.json', message: 'Invalid MCP resource' };
  const resolvedTools = (await Promise.all([readResource(home, 'mcp', 'notes'), readResource(home, 'skill', 'brief')]) as (Mcp | Skill)[])
    .map(({ kind, id, name, targetId, digest }) => ({ kind, id, name, targetId, digest, sources: [kind + ':' + id] }));
  const identity = { ref: { identity: 'reviewer' }, id: 'reviewer', name: 'Reviewer', default: false, harnessId: 'test-cli', targetId: 'test-cli',
    avatar: 'avatar://local.png', tags: ['Legacy'], description: 'Read and review changes.',
    gateway: 'review-gateway', gatewayName: 'Review Gateway', model: 'review-model', reasoningEffort: 'high',
    contextWindowTokens: 512_000, systemPrompt: 'Summarize findings.',
    tools: resolvedTools.map(({ kind, id }) => ({ kind, id })), resolvedTools, issues: [],
    userTags: ['Private'], fromMarket: true, marketCategories: ['研发'] } satisfies CoreIdentityItem;
  const { gateway: _gateway, gatewayName: _label, ...native } = identity;
  const account = { ...native, ref: { identity: 'managed' }, id: 'managed', accountId: 'review-account' };
  const pending = { ...native, ref: { identity: 'pending' }, id: 'pending', harnessId: undefined, targetId: undefined, pendingSetup: true };
  t.mock.method(store.host, 'callCapability', async (capability: string, method: string, params: Document) => {
    if (method === 'harnesses.list') return { harnesses: [] };
    assert.deepEqual([capability, method, params], ['hikoo.core', 'identities.list',
      { includeDefault: true, includeResolvedTools: false, includeSystemPrompt: false }]);
    return { identities: [identity, account, pending], issues: [issue] };
  });
  const { identities: [row, managed, pendingRow], issues, tools } = await store.list();
  const { id: _id, systemPrompt: _prompt, resolvedTools: _resolvedTools, ...expected } = identity;
  assert.deepEqual(row, { ...expected, accountId: undefined }); assert.deepEqual(issues, [issue]);
  assert.equal(managed.accountId, 'review-account');
  assert.equal(pendingRow.pendingSetup, true);
  assert.deepEqual([tools.mcps, tools.skills], resolvedTools.map(({ id, name, targetId, digest }) => [{ id, name, targetId, digest }]));
});

test('groups list shares one tag read and the editor fetches identity details on demand', async t => {
  const base = await mkdtemp(join(tmpdir(), 'written-identity-details-')), home = join(base, 'home');
  const file = userTagsPath(home);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ specVersion: '1', items: { 'workspace:fixture': ['phase-one-tag'] } }));
  const identity = { ref: { identity: 'editor' }, name: 'Editor', systemPrompt: 'p'.repeat(30_000), resolvedTools: [] };
  const { systemPrompt, resolvedTools, ...summary } = identity;
  const calls: Document[] = [];
  const host = fixtureHost((method, params) => {
    if (method !== 'identities.list') return [];
    calls.push(params);
    return { identities: [params.includeSystemPrompt ? identity : summary], issues: [] };
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(home, host, base));
  const parse = JSON.parse.bind(JSON);
  let tagReads = 0;
  t.mock.method(JSON, 'parse', (source: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (typeof source === 'string' && source.includes('phase-one-tag')) tagReads++;
    return parse(source, reviver);
  });
  const result = await rpc<{ identities: Document[] }>('groups.list');
  assert.equal(tagReads, 1);
  assert.equal(Object.hasOwn(result, 'tagStore'), false);
  assert.equal(Object.hasOwn(result.identities[0], 'systemPrompt'), false);
  assert.equal(Object.hasOwn(result.identities[0], 'resolvedTools'), false);
  t.diagnostic(`groups.list tag reads: ${tagReads}; identity bytes with/without heavy fields: ${Buffer.byteLength(JSON.stringify(identity))}/${Buffer.byteLength(JSON.stringify(result.identities[0]))}`);
  await assert.rejects(rpc('groups.identities.detail', {}, { callerKind: 'ui', callerId: 'other' }), { code: 'FORBIDDEN' });
  assert.deepEqual(await rpc('groups.identities.detail'), { identities: [{ ref: identity.ref, systemPrompt, resolvedTools }] });
  assert.deepEqual(calls, [
    { includeDefault: true, includeResolvedTools: false, includeSystemPrompt: false },
    { includeDefault: true, includeResolvedTools: true, includeSystemPrompt: true },
  ]);
});

test('groups.list projects registered harness availability onto native and named identities', async t => {
  const { home } = await groupFixture(t);
  const warning = { code: 'MODEL_UNVERIFIED', severity: 'warning' as const, details: {} };
  const ungranted = { code: 'HARNESS_UNGRANTED', severity: 'error' as const, details: { harnessId: 'restricted' } };
  const identities = [
    { ref: { harness: 'offline' }, issues: [] },
    { ref: { identity: 'reviewer' }, harnessId: 'offline', issues: [warning] },
    { ref: { harness: 'restricted' }, harnessId: 'restricted', issues: [] },
    { ref: { identity: 'restricted-reviewer' }, harnessId: 'restricted', issues: [ungranted] },
    { ref: { harness: 'ready' }, issues: [] },
    { ref: { identity: 'ready-reviewer' }, harnessId: 'ready', issues: [warning] },
    { ref: { identity: 'unregistered' }, harnessId: 'unlisted', issues: [] },
    { ref: { identity: 'profile-only' }, pendingSetup: true, issues: [] },
  ];
  const identitiesReady = deferred();
  let inventoryStarted = false;
  let failInventory = false;
  const host = fixtureHost(async method => {
    if (method === 'identities.list') {
      await identitiesReady.promise;
      return { identities, issues: [] };
    }
    assert.equal(method, 'harnesses.list');
    inventoryStarted = true;
    if (failInventory) throw new Error('harness inventory unavailable');
    return { harnesses: [
      { id: 'offline', available: false },
      { id: 'restricted', available: false, granted: false },
      { id: 'ready', available: true },
    ] };
  });
  const store = new GroupStore(home, host);
  const unavailable = { code: 'HARNESS_UNAVAILABLE', severity: 'error', details: { harnessId: 'offline' } };
  const issues = async () => (await store.list()).identities.map(row => row.issues);
  const listing = issues();
  try { await until(() => inventoryStarted); }
  finally { identitiesReady.resolve(); }
  assert.deepEqual(await listing, [[unavailable], [warning, unavailable], [ungranted], [ungranted], [], [warning], [], []]);
  failInventory = true;
  assert.deepEqual(await issues(), identities.map(row => row.issues));
});

test('opendata.changed invalidates a warm groups.list cache before its TTL', async t => {
  const base = await mkdtemp(join(tmpdir(), 'written-catalog-')), root = join(base, 'project'), home = join(base, 'home');
  await Promise.all([mkdir(root), mkdir(home)]);
  t.mock.method(performance, 'now', () => 0);
  const change = new Set<(payload: unknown) => void>();
  const host = fixtureHost(method => method === 'identities.list' ? { identities: [], issues: [] } : [], {
    onEvent(topic, listener) {
      if (topic === 'opendata.changed') change.add(listener);
      return () => { change.delete(listener); };
    },
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(home, host, base));
  const workspaceIds = async () => (await rpc<{ workspaces: { id: string }[] }>('groups.list')).workspaces.map(row => row.id);
  assert.deepEqual(await workspaceIds(), []);
  await createWorkspace(home, { id: 'new-workspace', name: 'New', rootPath: root, repos: [] });
  assert.deepEqual(await workspaceIds(), []);
  for (const listener of change) listener({ kind: 'workspace', id: 'new-workspace' });
  assert.deepEqual(await workspaceIds(), ['new-workspace']);
});
test('groups provision through workspaces, reject tool conflicts and allow clearing saved configuration', async t => {
  const f = await groupFixture(t, null), member = { id: 'new', name: 'New member', role: '', identity: 'writer' };
  const calls = t.mock.method(f.store.host, 'callCapability');
  await writeResource(f.home, 'mcp', tool.id, { name: 'Notes', targetId: 'notes', command: 'first' });
  await writeResource(f.home, 'mcp', 'other', { name: 'Other', targetId: 'notes', command: 'second' });
  await writeResource(f.home, 'identity', member.identity, { name: member.name, harness: 'test-cli', tools: [tool] });
  const tools = [{ kind: 'mcp', id: 'other' }];
  const conflict = { message: /New member.*mcp:notes.*mcp:notes,mcp:other/, details: { code: 'TOOL_CONFLICT', memberId: member.id,
    target: 'mcp:notes', sources: ['mcp:notes', 'mcp:other'] } };
  await assert.rejects(f.store.create({ workspace: f.workspace, group: { ...group, members: [...group.members, { ...member, tools }] } }), conflict);
  assert.equal(calls.mock.callCount(), 0);
  await f.store.create({ workspace: { ...f.workspace, repos: [{ id: 'repo', path: f.root }] }, group });
  await assert.rejects(f.chat.tool('add_member', { ...member, tools, worktrees: [{ repoId: 'repo', branch: 'new' }] }, f.caller('lead')), conflict);
  const created = { ...group, members: group.members.map(member => ({ ...member, permissionMode: 'inherit' })) };
  assert.equal(calls.mock.callCount(), 1); assert.deepEqual((await f.snapshot()).group, created);
  const [lead, ...others] = group.members;
  const update = (instructions: string, tools: typeof tool[], rules: string) => f.store.update({ workspaceId: f.workspaceId,
    group: { ...group, rules, sharedTools: tools, members: [{ ...lead, instructions, tools }, ...others] } });
  await update('Instructions', [tool], 'Old rule'); await update(' \n ', [], '');
  assert.deepEqual((await f.snapshot()).group, created);
});

test('group RPCs round-trip avatars and clear them without reviving saved values', async t => {
  const f = await groupFixture(t, null);
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host));
  const target = { workspaceId: f.workspaceId };
  const get = async () => (await rpc<{ group: ProjectGroup }>('groups.get', target)).group;
  const list = async () => (await rpc<{ groups: { avatar?: string }[] }>('groups.list')).groups[0];
  const update = (avatar?: string | null) => rpc<{ group: ProjectGroup }>('groups.update', {
    ...target, group: avatar === undefined ? group : { ...group, avatar },
  });
  const local = 'avatar://team.png', remote = 'https://example.invalid/team.webp';
  await assert.rejects(rpc('groups.create', { workspace: f.workspace, group: { ...group, rules: false } }), {
    code: 'INVALID_ARGUMENT', message: 'rules must be a string',
  });
  await assert.rejects(rpc('groups.create', { group }), { code: 'INVALID_ARGUMENT', message: 'workspace must be an object' });
  const { group: created } = await rpc<{ group: ProjectGroup }>('groups.create', { workspace: f.workspace, group: { ...group, avatar: local } });
  assert.deepEqual([created.avatar, (await get()).avatar, (await list()).avatar], [local, local, local]);

  assert.equal((await update(remote)).group.avatar, remote);
  await rpc('groups.setLifecycle', { ...target, lifecycle: 'paused' });
  await assert.rejects(update(' '), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual([(await get()).avatar, (await list()).avatar], [remote, remote]);

  for (const avatar of ['', null, undefined]) {
    await update(local);
    await update(avatar);
    assert.equal(Object.hasOwn(await get(), 'avatar'), false);
  }
  assert.equal(Object.hasOwn(await list(), 'avatar'), false);
});

test('group create and update reject reserved member IDs and invalid working directories', async t => {
  const f = await groupFixture(t, null);
  const workspaceId = f.workspaceId;
  const create = (draft: ProjectGroup) => f.store.create({ workspace: f.workspace, group: draft });
  const update = (draft: ProjectGroup) => f.store.update({ workspaceId, group: draft });
  const withMember = (member: Partial<ProjectGroup['members'][number]>) =>
    ({ ...group, members: [...group.members, { ...group.members[1], id: 'new', ...member }] });
  const rejectInvalid = async (save: typeof create | typeof update) => {
    await assert.rejects(save(withMember({ id: 'all' })), { code: 'INVALID_ARGUMENT', details: { memberId: 'all' } });
    const cwd = 'subdir/../../outside';
    await assert.rejects(save(withMember({ cwd })), {
      code: 'INVALID_ARGUMENT', details: { code: 'MEMBER_CWD_OUTSIDE_WORKSPACE', cwd },
    });
  };
  await rejectInvalid(create);
  await create(group);
  await rejectInvalid(update);
  assert.deepEqual((await f.snapshot()).group.members.map(member => member.id), group.members.map(member => member.id));
});

test('creating a group reports a readable registration mismatch without persisting the group', async t => {
  const f = await groupFixture(t, null);
  const { rpc } = await fixturePlugin(t, fixtureContext(f.home, f.store.host, join(f.base, 'plugin')));
  const create = () => rpc('groups.create', { workspaceId: f.workspaceId, group });
  await assert.rejects(create(), { message: 'Workspace not found.', details: { code: 'WORKSPACE_NOT_FOUND' } });
  await createWorkspace(f.home, f.workspace);
  const metadata = workspacePaths(f.root).workspace, original = await readFile(metadata, 'utf8');
  await writeFile(metadata, '{invalid');
  await assert.rejects(create(), { message: 'Workspace registration does not match.', details: { code: 'WORKSPACE_NOT_FOUND' } });
  assert.equal(await readGroup(f.root), undefined);
  await writeFile(metadata, original);
  await create();
  assert.equal((await readGroup(f.root))?.leadMemberId, group.leadMemberId);
});

test('saving a new engine rotates started and failed members, preserves queued work and isolates quota', async t => {
  const base = await mkdtemp(join(tmpdir(), 'written-rebind-')), root = join(base, 'project'), home = join(base, 'home');
  const workspaceId = 'team', oldHarness = 'test-cli', nextHarness = 'replacement';
  await mkdir(root);
  await createWorkspace(home, { id: workspaceId, name: 'Project', rootPath: root, repos: [] });
  const original = { ...group, members: [...group.members, { ...group.members[1], id: 'failed', name: 'Failed' }] };
  await writeGroup(root, original);
  const register = (id: string, targetId = id) => writeResource(home, 'harness', id, { id, targetId, entryPath: process.execPath });
  await Promise.all([register(oldHarness), register(nextHarness)]);
  const oldQuota = { scope: 'harness', scopeId: oldHarness, state: 'exhausted', source: 'harness-event', checkedAt: stamp } satisfies UnifiedQuotaSnapshot;
  const live = new Map<string, { id: string; memberId: string; recordId: string; nativeSessionId: string; targetId: string; status: { state: 'idle' }; warnings: [] }>();
  const sent: unknown[] = [], opened: string[] = [], prompts = new Map<string, string>(), predecessors = new Map<string, unknown>();
  let failClose = true, sequence = 0;
  let closeGate: { entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> } | undefined;
  let listGate: typeof closeGate;
  const host = fixtureHost(async (method, params) => {
    if (method === 'quota.list') return { items: [oldQuota] };
    if (method === 'identities.list') return { identities: [], issues: [] };
    if (method === 'harness.listSessions' || method === 'sessions.activeInWorkspace') {
      const sampled = [...live.values()];
      if (method === 'harness.listSessions' && listGate) {
        const gate = listGate;
        listGate = undefined;
        gate.entered.resolve();
        await gate.release.promise;
      }
      return sampled;
    }
    if (method === 'sessions.history' || method === 'echoes.readMemberContext') return { messages: [], truncated: false, nodeId: 'local', source: 'offline' };
    if (method === 'sessions.openMember') {
      const memberId = String(params.memberId), current = (await readGroup(root))!.members.find(row => row.id === memberId)!;
      const harness = current.harness!;
      if (memberId === 'failed' && harness === oldHarness) throw Error('Original engine could not start');
      const resource = await readResource(home, 'harness', harness);
      assert.equal(resource.kind, 'harness');
      const targetId = String(resource.targetId), id = `session-${++sequence}`;
      prompts.set(id, String((params.extra as Document).systemPrompt));
      predecessors.set(id, params.predecessorRecordId);
      const nativeSessionId = id, recordId = `record-${sequence}`;
      const records = (await readSessionIndex(root, memberId))?.records ?? [];
      // Some adapters announce the native session only on the first turn.
      if (memberId !== 'worker' || targetId !== nextHarness) {
        await writeSessionIndex(root, memberId, { specVersion: '1', current: recordId, records: [...records, {
          id: recordId, harness, harnessId: harness, targetId, harnessDir: root, nativeSessionId, createdAt: stamp,
          'x-vortex': { ownerPluginId: PLUGIN_ID, route: { mode: 'native' } },
        }] });
      }
      const session = { id, memberId, recordId, nativeSessionId, targetId, status: { state: 'idle' }, warnings: [] } as const;
      opened.push(memberId);
      live.set(id, { ...session, warnings: [] });
      return session;
    }
    if (method === 'harness.closeSession') {
      if (live.get(String(params.sessionId))?.memberId === 'worker') {
        if (failClose) throw Error('Old session still open');
        if (closeGate) {
          closeGate.entered.resolve();
          await closeGate.release.promise;
        }
      }
      return live.delete(String(params.sessionId));
    }
    if (method === 'harness.send') { sent.push(params.sessionId); return { accepted: true, complete: true }; }
    return [];
  }, { listCapabilityProviders: name => name === 'sessions.archive'
    ? [{ pluginId: 'hikoo.echoes-of-ai', capability: { name, version: 1 } }] : [] });
  const { rpc } = await fixturePlugin(t, fixtureContext(home, host, base));
  const start = (memberId: string) => rpc<{ id: string; recordId: string }>('members.start', { workspaceId, memberId });
  const old = await start('worker');
  assert.doesNotMatch(prompts.get(old.id)!, /近期群聊与任务承接/);
  const lead = await start('lead');
  await assert.rejects(start('failed'), /Original engine could not start/);
  const statuses = () => rpc<{ memberId: string; sessionId?: string; status: { state: string }; quota?: UnifiedQuotaSnapshot }[]>('members.status', { workspaceId });
  await until(async () => (await statuses()).find(row => row.memberId === 'worker')?.quota?.state === 'exhausted');
  const { messageId } = await rpc<{ messageId: string }>('chat.send', { workspaceId, mentions: ['worker'], text: 'Finish on the new engine' });
  const receipt = async () => deliveries((await rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId })).events).get(pair(messageId, 'worker'));
  assert.equal((await receipt())?.status, 'queued');
  const changed = { ...original, members: original.members.map(member => member.id === 'lead' ? member : { ...member, harness: nextHarness }) };
  const save = () => rpc('groups.update', { workspaceId, group: changed });
  await assert.rejects(save(), {
    code: 'FAILED_PRECONDITION',
    message: /项目组配置已保存.*切换会话未能完成/,
    details: { code: 'MEMBER_STOP_FAILED', members: [{ memberId: 'worker', message: '切换会话未能完成' }] },
  });
  assert.equal(live.has(old.id), true);
  assert.deepEqual(sent, []);
  const context = (recordId?: string) => rpc<{ targetId?: string; sessionId?: string }>('members.context', { workspaceId, memberId: 'worker', ...(recordId && { recordId }) });
  assert.equal((await context()).targetId, nextHarness);
  assert.equal((await context(old.recordId)).targetId, oldHarness);
  failClose = false;
  const stale = listGate = { entered: deferred(), release: deferred() };
  const delayed = statuses();
  await stale.entered.promise;
  try { await Promise.all([save(), save()]); }
  finally { stale.release.resolve(); }
  const delayedWorker = (await delayed).find(row => row.memberId === 'worker');
  const replacement = [...live.values()].find(row => row.memberId === 'worker');
  assert.ok(replacement);
  assert.equal(predecessors.get(old.id), undefined);
  assert.equal(predecessors.get(replacement.id), old.recordId);
  assert.match(prompts.get(replacement.id)!, /近期群聊与任务承接[\s\S]*Finish on the new engine/);
  assert.deepEqual([delayedWorker?.sessionId, delayedWorker?.status.state], [replacement.id, 'idle']);
  await until(async () => (await receipt())?.status === 'delivered');
  const rows = await statuses(), worker = rows.find(row => row.memberId === 'worker')!;
  assert.equal(live.has(old.id), false);
  assert.equal(live.has(lead.id), true);
  assert.equal(rows.find(row => row.memberId === 'lead')?.quota?.state, 'exhausted');
  assert.equal(worker.quota, undefined);
  assert.deepEqual(sent, [worker.sessionId]);
  assert.deepEqual(opened, ['worker', 'lead', 'failed', 'worker']);
  assert.equal((await readSessionIndex(root, 'worker'))?.current, old.recordId);
  assert.equal((await context()).targetId, nextHarness);
  await register(nextHarness, 'retargeted');
  await save();
  assert.equal(live.has(worker.sessionId!), false);
  assert.equal((await context()).targetId, 'retargeted');

  const workerOpens = opened.filter(memberId => memberId === 'worker').length;
  await register(nextHarness, 'blocked-retarget');
  closeGate = { entered: deferred(), release: deferred() };
  const saving = save();
  await closeGate.entered.promise;
  const disabling = rpc('members.setDisabled', { workspaceId, memberId: 'worker', disabled: true });
  try {
    await until(async () => (await readGroup(root))?.members.some(member => member.id === 'worker' && member.disabled === true) === true);
  } finally { closeGate.release.resolve(); }
  await Promise.all([saving, disabling]);
  assert.equal(opened.filter(memberId => memberId === 'worker').length, workerOpens);
  assert.ok([...live.values()].every(row => row.memberId !== 'worker'));
});
test('templates keep portable settings and isolate bad files and links', async t => {
  const f = await groupFixture(t, null), templates = new GroupTemplates(f.home);
  const source = { ...group, lifecycle: 'paused', secretaryId: 'secretary', idleWatch: { enabled: true },
    members: group.members.map(m => ({ ...m, cwd: 'src', disabled: m.id !== group.leadMemberId })) };
  const { id, template } = await templates.save({ group: source });
  assert.deepEqual(template, { ...group, idleWatch: source.idleWatch, members: group.members.filter(m => m.id === group.leadMemberId),
    updatedAt: template.updatedAt, source: 'local' });
  const dir = join(f.home, 'templates', 'groups'); const { source: _source, ...legacy } = template;
  await writeFile(join(dir, id + '.json'), JSON.stringify(legacy)); assert.deepEqual(await templates.get(id), template);
  await writeFile(join(f.home, 'user-tags.json'), JSON.stringify({ specVersion: '1', items: { ['template:' + id]: ['Local review'] } }));
  await writeFile(join(dir, 'broken.json'), '{'); await symlink(join(dir, id + '.json'), join(dir, 'alias.json'));
  const { templates: listed, issues } = await templates.list();
  assert.deepEqual([listed, issues.map(issue => issue.id)], [[{ id, ...template, userTags: ['Local review'] }], ['alias', 'broken']]);
});

test('group updates clear the previous memory mode and templates only export stateless', async t => {
  const { home, root, workspaceId, store } = await groupFixture(t);
  const templates = new GroupTemplates(home);
  const updated = (lead: ProjectGroup['members'][number]) => ({ ...group, members: [lead, ...group.members.slice(1)] });
  const set = (lead: ProjectGroup['members'][number]) => store.update({ workspaceId, group: updated(lead) });
  const [lead, worker] = group.members;
  const stateless = { ...lead, memoryMode: 'stateless' as const };
  await set(stateless);
  assert.equal((await store.project(workspaceId)).group.members[0].memoryMode, 'stateless');

  await set(lead);
  assert.ok(!Object.hasOwn((await readGroup(root))!.members[0], 'memoryMode'));
  await set(stateless);
  await set({ ...lead, memoryMode: 'continuous' });
  assert.ok(!Object.hasOwn((await readGroup(root))!.members[0], 'memoryMode'));

  const { id } = await templates.save({ group: { ...group, members: [stateless, { ...worker, memoryMode: 'continuous' }] } });
  const { members } = await templates.get(id);
  assert.equal(members[0].memoryMode, 'stateless');
  assert.ok(!Object.hasOwn(members[1], 'memoryMode'));
});

test('templates.save returns normalized tags and restores the template if tags cannot be written', async t => {
  const { dir, rpc } = await secretaryFixture(t), home = dirname(dir);
  const id = 'delivery', path = join(home, 'templates', 'groups', id + '.json'), tagsPath = join(home, 'user-tags.json');
  const save = (name: string, userTags: string[], target = id) => rpc<{ userTags: string[] }>('templates.save', {
    id: target, group: { ...secretaryGroup, name }, userTags,
  });
  assert.deepEqual((await save('First', [' delivery ', 'delivery'])).userTags, ['delivery']);
  assert.deepEqual((await save('Edited', [])).userTags, []);
  assert.deepEqual(await rpc('templates.setUserTags', { id, tags: ['local'] }), ['local']);
  const original = await readFile(path, 'utf8');
  await assert.rejects(save('Invalid', ['a'.repeat(41)]), { code: 'INVALID_ARGUMENT' });
  assert.equal(await readFile(path, 'utf8'), original);
  await writeFile(tagsPath, '{');
  await assert.rejects(save('Should roll back', ['new']), SyntaxError);
  await assert.rejects(save('Should not exist', ['new'], 'new-template'), SyntaxError);
  assert.equal(await readFile(path, 'utf8'), original);
  await assert.rejects(stat(join(dirname(path), 'new-template.json')), { code: 'ENOENT' });
});

test('list preferences read 1.x and persist mutually exclusive flags and removal', async t => {
  const { home, store } = await groupFixture(t), key = 'group:team';
  const file = join(home, 'data', PLUGIN_ID, 'list-prefs.json'), prefs = new ListPrefsStore(store, '');
  await writeJsonAtomic(file, { specVersion: '1.2', pinned: [key], archived: [] }); assert.deepEqual(await prefs.read(), {
    pinned: [key], archived: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
  });
  await assert.rejects(prefs.set({ key, pinned: true, archived: true }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual([await prefs.set({ key, archived: true }), await prefs.set({ key, pinned: true })], [
    { pinned: [], archived: [key], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'] },
    { pinned: [key], archived: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'] },
  ]);
  await prefs.remove(key); assert.deepEqual(await readJsonFile(file), {
    specVersion: '1', pinned: [], archived: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
  });
});

test('batch list preferences archive and restore more than two hundred rows with one change per atomic batch', async t => {
  const { rpc, reload } = await secretaryFixture(t);
  const changed = t.mock.method(GroupStore.prototype, 'changed').mock;
  const writes = () => changed.calls.filter(({ arguments: [, detail] }) => detail?.listPrefsChanged).length;
  const batch = (items: Document[]) => rpc('listPrefs.setMany', { items });
  const key = 'group:originally-pinned', extra = 'secretary:unrelated';
  await rpc('listPrefs.set', { key, pinned: true });
  await rpc('listPrefs.set', { key: extra, archived: true });
  const archived = [key, ...Array.from({ length: 200 }, (_, index) => 'group:completed-' + index)];
  for (const bad of [
    [{ key: archived[1], archived: true }, { key: archived[1], pinned: true }],
    [{ key: archived[1], archived: true }, { key, archived: true, pinned: true }],
  ]) await assert.rejects(batch(bad), { code: 'INVALID_ARGUMENT' });
  assert.equal(writes(), 2);
  assert.deepEqual((await rpc('groups.list') as { listPrefs: unknown }).listPrefs, {
    pinned: [key], archived: [extra], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
  });
  assert.deepEqual(await batch(archived.map(key => ({ key, archived: true }))), {
    pinned: [], archived: [extra, ...archived], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
  });
  assert.equal(writes(), 3);
  await reload();
  assert.deepEqual((await rpc('groups.list') as { listPrefs: unknown }).listPrefs, {
    pinned: [], archived: [extra, ...archived], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
  });
  assert.deepEqual(await batch(archived.map(item => ({ key: item, pinned: item === key, archived: false }))),
    { pinned: [key], archived: [extra], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'] });
  assert.equal(writes(), 4);
});

test('sidebar RPCs update lifecycle, reconcile activity and stop only live members', async t => {
  const { rpc, live, emit } = await secretaryFixture(t), workspaceId = 'main', memberId = 'lead';
  const summary = async () => (await rpc<{ groups: Record<string, unknown>[] }>('groups.list')).groups[0];
  const { lifecycle } = await rpc<{ lifecycle: string }>('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  assert.deepEqual([lifecycle, (await summary()).lifecycle], ['paused', 'paused']);
  await rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
  const { id } = await rpc<{ id: string }>('members.start', { workspaceId, memberId }), session = live.get(id)!;
  session.status = { ...session.status, state: 'starting' };
  const starting = await summary(); assert.deepEqual([starting.runningCount, starting.onlineCount, starting.errorCount], [1, 1, 0]);
  session.status = { ...session.status, state: 'running' };
  emit(id, { type: 'turn-started', messageId: 'turn' });
  const running = await summary(); assert.deepEqual([running.runningCount, running.onlineCount, typeof running.activeSince], [1, 1, 'string']);
  session.status = { ...session.status, state: 'unknown' };
  const disconnected = await summary();
  assert.deepEqual([disconnected.runningCount, disconnected.onlineCount, disconnected.errorCount], [0, 0, 1]);
  session.status = { ...session.status, state: 'error' };
  emit(id, { type: 'turn-failed', messageId: 'turn', error: 'Fixture adapter failed' });
  assert.equal((await summary()).errorCount, 1);
  session.status = { ...session.status, state: 'idle' };
  const { runningCount, activeSince } = await summary(); assert.deepEqual([runningCount, activeSince], [0, undefined]);
  const stop = () => rpc('members.stopAll', { workspaceId });
  assert.deepEqual([await stop(), live.has(id), await stop()], [{ workspaceId, stopped: [memberId], failed: [] }, false, { workspaceId, stopped: [], failed: [] }]);
});

test('groups.list counts user-owned pending boundary approvals and omits assigned or settled requests', async t => {
  const f = await secretaryFixture(t, { primary: { approvalMode: 'auto-all' } });
  const workspaceId = 'main';
  const summary = async () => (await f.rpc<{ groups: Document[] }>('groups.list')).groups[0];
  const request = (grants: Document) => f.tool<{ approvalId: string }>('lead', 'request_boundary_access', { reason: 'Preview', ...grants },
    groupCaller(workspaceId));
  const decide = (approvalId: string, decision: 'approve' | 'reject') =>
    f.rpc('groups.boundaryApprovals.decide', { workspaceId, approvalId, decision });
  assert.equal((await summary()).pendingBoundaryApprovals, 0);
  const { approvalId: unbound } = await request({ seatPermission: { permissionMode: 'edits' } });
  assert.equal((await summary()).pendingBoundaryApprovals, 1);
  await decide(unbound, 'reject');
  assert.equal((await summary()).pendingBoundaryApprovals, 0);
  await f.bind('primary', workspaceId);
  const review = deferred<Document>(), completion = { accepted: true, complete: true };
  const call = Members.prototype.call;
  t.after(() => review.resolve(completion));
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send' && String(params.text).includes('通过 invoke_hikoo_action 调用 groups.boundaryApprovals.decide')) {
      return review.promise;
    }
    return call.call(this, method, params);
  });
  const { approvalId: assigned } = await request({ seatPermission: { permissionMode: 'edits' } });
  const { items } = await f.rpc<{ items: Document[] }>('groups.boundaryApprovals.list', { workspaceId });
  assert.deepEqual(items.find(row => row.id === assigned)?.assignedSecretary, { secretaryId: 'primary', secretaryName: 'primary' });
  assert.equal((await summary()).pendingBoundaryApprovals, 0);
  const { approvalId: userOnly } = await request({ allowedLocalPorts: [41200] });
  assert.equal((await summary()).pendingBoundaryApprovals, 1);
  await decide(userOnly, 'approve');
  assert.equal((await summary()).pendingBoundaryApprovals, 0);
  review.resolve(completion);
  await until(async () => (await summary()).pendingBoundaryApprovals === 1);
});

test('groups.list isolates broken event logs and approval files while keeping healthy group summaries', async t => {
  const f = await secretaryFixture(t, { writer: {} });
  const brokenApprovals = 'broken-approvals', healthy = 'healthy';
  const [brokenRoot, healthyRoot] = await Promise.all([f.workspace(brokenApprovals), f.workspace(healthy)]);
  for (const [workspaceId, root] of [[brokenApprovals, brokenRoot], [healthy, healthyRoot]]) {
    const { messageId } = await f.rpc<{ messageId: string }>('chat.send', { workspaceId, text: 'Ask', mentions: [] });
    const events = await readEvents(workspacePaths(root).events);
    await appendEvent(workspacePaths(root).events, { id: 'reply', seq: events.at(-1)!.seq + 1, ts: stamp, type: 'message',
      from: 'lead', text: 'Direct answer', mentions: [], replyTo: messageId, rootUserMessageId: messageId });
    await f.tool('lead', 'request_boundary_access', { reason: 'Preview', seatPermission: { permissionMode: 'edits' } }, groupCaller(workspaceId));
  }
  await f.rpc('chat.send', { workspaceId: 'main', text: 'Before log corruption', mentions: [] });
  await appendFile(workspacePaths(f.root).events, '{"id":"bad","type":"message"}\n');
  const brokenFile = join(dirname(f.dir), 'plugins', PLUGIN_ID, 'data', 'boundary-approvals', brokenApprovals + '.json');
  await writeFile(brokenFile, '{');
  const { groups, issues, secretaries } = await f.rpc<{ groups: Document[]; issues: Document[]; secretaries: Document[] }>('groups.list');
  const row = (id: string) => groups.find(group => group.workspaceId === id)!;
  assert.equal(secretaries[0].id, 'writer');
  assert.deepEqual([row('main').lastCompletedSeq, row('main').pendingBoundaryApprovals], [undefined, 0]);
  assert.equal(row(brokenApprovals).pendingBoundaryApprovals, undefined);
  assert.ok(Number(row(brokenApprovals).lastCompletedSeq) > 0);
  assert.equal(row(healthy).pendingBoundaryApprovals, 1);
  assert.ok(Number(row(healthy).lastCompletedSeq) > 0);
  assert.ok(issues.some(issue => issue.workspaceId === 'main' && /消息完成游标/u.test(String(issue.message))));
  assert.ok(issues.some(issue => issue.workspaceId === brokenApprovals && /待审批申请/u.test(String(issue.message))));
});

test('groups.list advances lastCompletedSeq only for direct replies to user messages', async t => {
  const f = await secretaryFixture(t);
  const file = workspacePaths(f.root).events;
  const last = async () => (await f.rpc<{ groups: Document[] }>('groups.list')).groups[0].lastCompletedSeq;
  const message = (seq: number, from: string, references: Pick<Message, 'replyTo' | 'handledMessageId' | 'xSecretaryMentions'> & { mentions?: string[]; text?: string } = {}) =>
    appendEvent(file, { id: `m${seq}`, seq, ts: stamp, type: 'message', from, text: 'Fixture message',
      mentions: [], rootUserMessageId: from === 'user' ? `m${seq}` : seq > 6 ? 'm6' : 'm1', ...references });
  assert.equal(await last(), undefined);
  await message(1, 'user');
  await message(2, 'system', { replyTo: 'm1' });
  await message(3, 'lead');
  assert.equal(await last(), undefined);
  await message(4, 'lead', { replyTo: 'm1' });
  assert.equal(await last(), 4);
  await message(5, 'reviewer', { replyTo: 'm4', handledMessageId: 'm4' });
  await message(6, 'user', { replyTo: 'm4' });
  assert.equal(await last(), 4);
  await message(7, 'secretary', { handledMessageId: 'm6' });
  assert.equal(await last(), 7);
  await message(8, 'reviewer', { replyTo: 'm7', handledMessageId: 'm7' });
  const parses = t.mock.method(JSON, 'parse').mock;
  assert.equal(await last(), 7);
  await message(9, 'lead', { handledMessageId: 'm6', mentions: ['reviewer'] });
  await message(10, 'lead', { handledMessageId: 'm6', xSecretaryMentions: ['deputy'] });
  await message(11, 'lead', { handledMessageId: 'm6' });
  await appendEvent(file, { type: 'delivery', id: 'm12', seq: 12, ts: stamp, messageId: 'm11', to: 'reviewer', status: 'queued', auto: false });
  await message(13, 'reviewer', { replyTo: 'm9', handledMessageId: 'm6' });
  assert.equal(await last(), 7);
  await message(14, 'reviewer', { handledMessageId: 'm6', xSecretaryMentions: [], text: 'A quoted fragment: {"mentions":["reviewer"]}' });
  assert.equal(await last(), 14);
  await message(15, 'lead', { replyTo: 'm6', handledMessageId: 'm9', mentions: ['reviewer'] });
  assert.equal(await last(), 15);
  assert.equal(parses.calls.filter(call => call.result?.type === 'message').length, 0);
});

test('a member handling user work can assign a teammate without completing the user reply', async t => {
  const f = await groupFixture(t);
  f.open('lead');
  const { messageId, seq } = await f.send({ text: 'Please review this', mentions: ['lead'], busyMode: 'queue' });
  await f.deliveredPrompt(messageId, 'lead');
  const caller = f.caller('lead');
  await f.chat.tool('read_unread', { ackSeq: seq }, caller);
  const post = (params: Document) => f.chat.tool('send_message', params, caller) as Promise<{ messageId: string; seq: number }>;
  const assigned = await post({ text: 'Review the tests', mentions: ['worker'] });
  const { events } = await f.snapshot();
  const assignedEvent = events.find(event => event.type === 'message' && event.id === assigned.messageId);
  assert.equal(assignedEvent?.type, 'message');
  assert.deepEqual([assignedEvent.replyTo, assignedEvent.handledMessageId, assignedEvent.mentions], [undefined, messageId, ['worker']]);
  const latest = () => f.store.project(f.workspaceId).then(project => f.store.lastUserReplySeq(project));
  assert.equal(await latest(), 0);
  const reply = await post({ text: 'Review completed', replyTo: messageId, mentions: ['worker'] });
  assert.equal(await latest(), reply.seq);
});

test('archiveCompleted uses the committed lifecycle inside the list preferences mutation', async t => {
  mockNoActiveWorkspaceSessions(t);
  const f = await secretaryFixture(t);
  await f.workspace('ready');
  type Archived = { prefs: { pinned: string[]; archived: string[] }; archived: { key: string; wasPinned: boolean }[] };
  const lifecycle = (workspaceId: string, lifecycle: string) => f.rpc('groups.setLifecycle', { workspaceId, lifecycle });
  await Promise.all([lifecycle('main', 'completed'), lifecycle('ready', 'completed')]);
  await f.rpc('listPrefs.set', { key: 'group:ready', pinned: true });
  await f.rpc('groups.list');
  const changed = t.mock.method(GroupStore.prototype, 'changed').mock;
  const archive = () => f.rpc<Archived>('listPrefs.archiveCompleted');
  // Start the lifecycle mutation first, then issue archiving from the stale list.
  const writing = lifecycle('main', 'active');
  const [first] = await Promise.all([archive(), writing]);
  assert.deepEqual(first, {
    prefs: { archived: ['group:ready'], pinned: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'] },
    archived: [{ key: 'group:ready', wasPinned: true }],
  });
  assert.deepEqual(await archive(), { prefs: first.prefs, archived: [] });
  assert.equal(changed.calls.filter(call => call.arguments[1]?.listPrefsChanged).length, 1);
  const undo = first.archived.map(({ key, wasPinned }) => ({ key, archived: false, pinned: wasPinned }));
  assert.deepEqual(await f.rpc('listPrefs.setMany', { items: undo }), {
    pinned: ['group:ready'], archived: [], sectionOrder: ['secretary', 'group', 'relay', 'cli', 'external'],
  });
  await assert.rejects(f.rpc('listPrefs.archiveCompleted', { keys: ['group:main'] }), { code: 'INVALID_ARGUMENT' });
});

test('repeated user starts keep the live session while its native index is missing', async t => {
  const { rpc, live, root, called } = await secretaryFixture(t), memberId = 'lead';
  const input = { workspaceId: 'main', memberId };
  const captured = deferred(), release = deferred(), listSessions = Members.prototype.listSessions;
  let hold = true;
  t.mock.method(Members.prototype, 'listSessions', async function (this: Members) {
    const sessions = await listSessions.call(this);
    if (hold) {
      hold = false;
      captured.resolve();
      await release.promise;
    }
    return sessions;
  });
  const delayed = rpc('members.context', input);
  await captured.promise;
  const start = () => rpc<{ id: string }>('members.start', input);
  let first: { id: string };
  try { first = await start(); }
  finally { release.resolve(); }
  await delayed;
  assert.equal((await readSessionIndex(root, memberId))?.current, undefined);
  const [second, third] = await Promise.all([start(), start()]);
  assert.deepEqual([second.id, third.id, ...live.keys()], [first.id, first.id, first.id]);
  assert.equal(called('sessions.openMember').length, 1);
});

test('bulk stop includes members with rejected deliveries and reports real close failures', async t => {
  const { rpc, live } = await secretaryFixture(t), workspaceId = 'main';
  const lead = secretaryGroup.members[0];
  await rpc('groups.update', { workspaceId, group: { ...secretaryGroup, members: [lead, { ...lead, id: 'helper', name: 'Helper' }] } });
  const start = async (memberId: string) => (await rpc<{ id: string }>('members.start', { workspaceId, memberId })).id;
  const leadSession = await start('lead'), helperSession = await start('helper');
  const closeError = 'Harness could not close this session';
  let failLeadClose = true;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send' && params.sessionId === leadSession) return { accepted: false, error: 'Delivery rejected' };
    if (method === 'harness.closeSession' && params.sessionId === leadSession && failLeadClose) throw new Error(closeError);
    return call.call(this, method, params);
  });
  const { messageId } = await rpc<{ messageId: string }>('chat.send', { workspaceId, text: 'Deliver to Lead', mentions: ['lead'] });
  await until(async () => {
    const { events } = await rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
    return deliveries(events).get(pair(messageId, 'lead'))?.status === 'failed';
  });
  assert.deepEqual([live.get(leadSession)?.status.state, live.get(helperSession)?.status.state], ['idle', 'idle']);
  const stop = () => rpc<{ workspaceId: string; stopped: string[]; failed: { memberId: string; message: string }[] }>(
    'members.stopAll', { workspaceId });

  assert.deepEqual(await stop(), { workspaceId, stopped: ['helper'], failed: [{ memberId: 'lead', memberName: 'Lead', message: '停用未能完成' }] });
  assert.equal(live.has(leadSession), true);
  assert.equal(live.has(helperSession), false);

  const restartedHelper = await start('helper');
  failLeadClose = false;
  const result = await stop();
  assert.deepEqual({ ...result, stopped: result.stopped.sort() }, { workspaceId, stopped: ['helper', 'lead'], failed: [] });
  assert.equal(live.has(leadSession), false);
  assert.equal(live.has(restartedHelper), false);
});

const chartMember = (id: string, role: string, disabled = false) => ({ id, role, name: id, harness: 'local', disabled });
const chartGroup: ProjectGroup = { specVersion: '1', name: '灰度验收', rules: '', leadMemberId: 'lead',
  members: [chartMember('lead', '统筹，安排发布'), chartMember('dev', '研发，提交补丁'), chartMember('qa', '检验'), chartMember('off', '设计', true)],
  idleWatch: { mode: 'lanes', lanes: [{ id: 'delivery', name: '交付线', memberIds: ['lead', 'dev', 'off'] }] },
};
const manual = { ...inferAutoOrgChart(chartGroup), source: 'manual' as const };
async function fixture(t: TestContext, call: (method: string, params?: Record<string, unknown>) => unknown = () => assert.fail()) {
  const { root, store, workspaceId } = await groupFixture(t, chartGroup);
  const events: string[] = [], service = new OrgChartService(store, { callCapability: capabilityStub(call) }, id => events.push(id));
  return { root: await realpath(root), store, workspaceId, path: orgChartPath(root), service, events };
}

test('auto derives roles and lane placement, with bounded squads for a large unconfigured team', () => {
  const chart = inferAutoOrgChart(chartGroup); assert.deepEqual(chart, inferAutoOrgChart(chartGroup));
  const leadRole = chart.roles.find(role => role.id === chart.nodes.lead.roleId);
  assert.deepEqual([chart.top, chart.squads, leadRole?.tone, chart.nodes.dev.duty], [
    { leadId: 'lead', staffIds: ['qa'] }, [{ id: 'delivery', name: '交付线', memberIds: ['dev'], standbyIds: ['off'] }], 'brand', '提交补丁',
  ]);
  const members = [chartGroup.members[0], ...Array.from({ length: 31 }, (_, i) => chartMember(`m-${i}`, `岗位 ${i}`))];
  const { squads } = inferAutoOrgChart({ ...chartGroup, idleWatch: undefined, members });
  assert.deepEqual([squads.length > 1, squads.every(s => s.memberIds.length <= 5), squads.flatMap(s => s.memberIds).length], [true, true, 31]);
});

test('reconcile moves seats both ways and clears removed members, stale edges and bad references', () => {
  const changed = { ...chartGroup, members: [chartMember('lead', '统筹', true), chartMember('dev', '研发', true), chartMember('off', '设计'), chartMember('new', '交接')] };
  const result = reconcileOrgChart({ ...manual, nodes: { ...manual.nodes, off: { duty: '设计', roleId: 'lost' } } }, changed);
  const { top, squads, nodes, relations } = result.chart;
  assert.deepEqual([result.stale, top.leadId, squads[0].standbyIds, nodes.off.roleId, relations], [true, undefined, ['dev', 'lead'], undefined, []]);
  assert.ok(!Object.hasOwn(nodes, 'qa') && nodes.new.roleId);
  const restored = reconcileOrgChart(result.chart, { ...changed, members: changed.members.map(m => ({ ...m, disabled: false })) });
  assert.deepEqual([restored.stale, restored.chart.top.leadId], [true, 'lead']);
  assert.ok(restored.chart.squads[0].memberIds.includes('dev') && !restored.chart.squads[0].standbyIds?.length);
  assert.equal(reconcileOrgChart(result.chart, changed).stale, false);
});

test('versioned saves preserve the winner, repair invalid files, and clean up on group deletion', async t => {
  const { store, workspaceId, path, service, events } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const previous = (await service.save(workspaceId, manual, manual.updatedAt)).chart.updatedAt;
  const saved = await service.save(workspaceId, manual, previous), bytes = await readFile(path, 'utf8');
  await assert.rejects(service.save(workspaceId, { ...manual, summary: '旧草稿' }, previous), { details: { code: 'ORG_CHART_CONFLICT' } });
  assert.deepEqual([await readFile(path, 'utf8'), events, (await stat(path)).mode & 0o777], [bytes, [workspaceId, workspaceId], 0o600]);
  for (const invalid of ['{', '{"nodes":[],"edges":[]}', 'x'.repeat(128 * 1024 + 1)]) {
    await writeFile(path, invalid);
    const { chart, stale, warning } = await service.get(workspaceId); assert.deepEqual([chart.source, stale, !!warning], ['auto', false, true]);
    await service.save(workspaceId, manual, saved.chart.updatedAt);
  }
  await store.delete(workspaceId, async () => {}, async () => {}); await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('groups.update preflights a chart against candidate members and commits the group and chart together', async t => {
  const { rpc, root } = await secretaryFixture(t), workspaceId = 'main';
  const paths = [workspacePaths(root).group, orgChartPath(root)];
  const readSettings = () => Promise.all(paths.map(path => readFile(path, 'utf8')));
  const auto = await rpc<OrgChartGetResult>('orgChart.get', { workspaceId });
  const initial = await rpc<OrgChartGetResult>('orgChart.save', { workspaceId, chart: auto.chart, baseUpdatedAt: auto.chart.updatedAt });
  const before = await readSettings();
  const next = { ...secretaryGroup, name: 'Release', members: [...secretaryGroup.members, { ...secretaryGroup.members[0], id: 'reviewer', name: 'Reviewer' }] };
  const chart = { ...inferAutoOrgChart(next), summary: 'Release team' };
  const save = { action: 'save', source: 'ai', baseUpdatedAt: initial.chart.updatedAt, chart };
  const update = (orgChart: Document) => rpc<{ group: ProjectGroup; orgChart: OrgChartGetResult }>('groups.update', {
    workspaceId, group: next, orgChart,
  });
  await assert.rejects(update({ ...save, chart: { ...chart, nodes: { ...chart.nodes, missing: { duty: 'Review' } } } }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(update({ ...save, baseUpdatedAt: auto.chart.updatedAt }), { details: { code: 'ORG_CHART_CONFLICT' } });
  assert.deepEqual(await readSettings(), before);

  const saved = await update(save);
  assert.deepEqual(await readGroup(root), saved.group);
  assert.deepEqual(await rpc('orgChart.get', { workspaceId }), saved.orgChart);
  assert.equal(saved.orgChart.chart.source, 'ai');
  assert.ok(saved.orgChart.chart.nodes.reviewer);
  const reset = await update({ action: 'reset' });
  assert.deepEqual(reset.orgChart.chart, inferAutoOrgChart(reset.group));
  await assert.rejects(stat(paths[1]), { code: 'ENOENT' });
});

test('AI uses a tool-free session, handles fenced JSON and preserves the original on prompt drift', async t => {
  let drift = false, closed = 0;
  const { root, store, workspaceId, path, service, events } = await fixture(t, async (method, params) => {
    if (method === 'sessions.open') { assert.deepEqual(params, { harness: 'local', cwd: root, omitTools: true }); return { id: 'draft' }; }
    if (method === 'harness.send') {
      if (drift) await store.update({ workspaceId, group: { ...chartGroup, leadMemberId: 'dev' } });
      return { accepted: true, complete: true, text: '\x60\x60\x60json\n' + JSON.stringify(manual) + '\n\x60\x60\x60' };
    }
    assert.equal(method, 'harness.closeSession'); assert.deepEqual(params, { sessionId: 'draft' }); closed++;
  });
  const draft = await service.generate(workspaceId, { harness: 'local', draftOnly: true });
  assert.equal(draft.chart.source, 'ai');
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.deepEqual(events, []);
  assert.equal((await service.generate(workspaceId, { harness: 'local' })).chart.source, 'ai');
  const original = await readFile(path, 'utf8');
  drift = true;
  await assert.rejects(service.generate(workspaceId, { harness: 'local' }), /生成期间项目组资料已变化/);
  assert.deepEqual([await readFile(path, 'utf8'), closed, ...events], [original, 3, workspaceId]);
});

test('AI chart generation skips unusable identities and prefers the secretary, then the lead', async t => {
  const { root, store, workspaceId } = await groupFixture(t, { ...chartGroup, secretaryId: 'main' });
  const secretary = { identity: 'assistant' }, lead = { harness: 'local' }, backup = { identity: 'backup' };
  let secretaryReady = false, leadReady = false;
  const opened: Document[] = [];
  const host = fixtureHost((method, params) => {
    if (method === 'identities.list') return { identities: [
      { ref: secretary, targetId: 'secretary-engine', issues: [] },
      { ref: { identity: 'unhealthy' }, targetId: 'cli', issues: [{ code: 'HARNESS_UNAVAILABLE' }] },
      { ref: backup, targetId: 'cli', issues: [] },
      { ref: lead, targetId: 'lead-engine', issues: [] },
    ], issues: [] };
    if (method === 'harness.listAdapters') return [
      { targetId: 'secretary-engine', capabilities: { launch: secretaryReady, openDesktop: true, toolFreeSessions: secretaryReady } },
      { targetId: 'lead-engine', capabilities: { launch: true, toolFreeSessions: leadReady } },
      { targetId: 'cli', capabilities: { launch: true, toolFreeSessions: true } },
    ];
    if (method === 'sessions.open') { opened.push(params); return { id: 'chart' }; }
    if (method === 'harness.send') return { accepted: true, complete: true, text: JSON.stringify(manual) };
    assert.equal(method, 'harness.closeSession');
  });
  const service = new OrgChartService(store, host, () => {}, async () => secretary);
  await service.generate(workspaceId, { draftOnly: true });
  leadReady = true;
  await service.generate(workspaceId, { draftOnly: true });
  secretaryReady = true;
  await service.generate(workspaceId, { draftOnly: true });
  const cwd = await realpath(root);
  assert.deepEqual(opened, [backup, lead, secretary].map(ref => ({ ...ref, cwd, omitTools: true })));
});

test('AI chart generation gives a clear error when headless sessions are unavailable', async t => {
  let opens = 0;
  const { service, workspaceId } = await fixture(t, method => {
    if (method === 'identities.list') return { identities: [{ ref: { harness: 'local' }, targetId: 'desktop', issues: [] }], issues: [] };
    if (method === 'harness.listAdapters') return [{ targetId: 'desktop', capabilities: { openDesktop: true, launch: false } }];
    assert.equal(method, 'sessions.open');
    opens++;
    throw notSupported('Fixture cannot open a tool-free session.', { code: 'ADAPTER_TOOL_FREE_UNSUPPORTED' });
  });
  const expected = { code: 'FAILED_PRECONDITION', message: /没有支持后台会话的可用 AI 引擎身份.*「身份」.*CLI/, details: { userFacing: true } };
  await assert.rejects(service.generate(workspaceId, { draftOnly: true }), expected);
  assert.equal(opens, 0);
  await assert.rejects(service.generate(workspaceId, { harness: 'local', draftOnly: true }), expected);
  assert.equal(opens, 1);
});

for (const draftOnly of [true, false]) {
  test(`group and chart saves can finish during ${draftOnly ? 'draft-only' : 'legacy'} AI generation`, { timeout: 5000 }, async t => {
    const { base, home, workspaceId, store: { host } } = await groupFixture(t);
    const sent = deferred(), reply = deferred();
    t.signal.addEventListener('abort', () => reply.resolve(), { once: true });
    const call = host.callCapability.bind(host);
    const draft = inferAutoOrgChart(group);
    host.callCapability = capabilityStub(async (method, params, capability, pluginId) => {
      if (method === 'sessions.open') return { id: 'chart-session' };
      if (method === 'harness.send' && params.sessionId === 'chart-session') {
        sent.resolve();
        await reply.promise;
        return { accepted: true, complete: true, text: JSON.stringify(draft) };
      }
      return call(capability, method, params, pluginId ? { pluginId } : undefined);
    });
    const { rpc } = await fixturePlugin(t, fixtureContext(home, host, base));
    const generation = rpc<OrgChartGetResult>('orgChart.generate', { workspaceId, harness: 'test-cli', draftOnly });
    const chart = { ...draft, summary: 'Reviewed' };
    try {
      await Promise.race([sent.promise, generation]);
      await rpc('groups.update', { workspaceId, group, orgChart: { action: 'save', chart } });
      if (draftOnly) await rpc('orgChart.save', { workspaceId, chart });
    } finally {
      reply.resolve();
    }
    if (draftOnly) assert.equal((await generation).chart.source, 'ai');
    else await assert.rejects(generation, { details: { code: 'ORG_CHART_CONFLICT' } });
    const saved = await rpc<OrgChartGetResult>('orgChart.get', { workspaceId });
    assert.deepEqual([saved.chart.source, saved.chart.summary], ['manual', chart.summary]);
  });
}

test('late sessions.open is closed once after the 60-second timeout', async t => {
  let expire!: () => void;
  const opened = deferred(), pending = deferred<unknown>(), closed: unknown[] = [];
  const { workspaceId, service, path } = await fixture(t, (method, params) => {
    if (method === 'sessions.open') { opened.resolve(); return pending.promise; }
    assert.equal(method, 'harness.closeSession'); closed.push(params);
  });
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => { assert.equal(ms, 60_000); expire = callback; });
  const result = assert.rejects(service.generate(workspaceId, { harness: 'local' }), /60 秒/);
  await opened.promise;
  expire();
  await result;
  pending.resolve({ id: 'late' });
  await setImmediate(); assert.deepEqual(closed, [{ sessionId: 'late' }]);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('workspaces.quickCreate tags workspaces and 3-way archive sync keeps workspace, group and listPrefs aligned', async t => {
  mockNoActiveWorkspaceSessions(t);
  const f = await secretaryFixture(t);
  await assert.rejects(f.rpc('workspaces.quickCreate', { name: 'Overlapping', rootPath: f.root }), {
    code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_ROOT_OVERLAP', workspaceId: 'main' },
  });
  const quickRoot = join(f.dir, 'quick-ws');
  await mkdir(quickRoot, { recursive: true });

  const created = await f.rpc<{
    id: string;
    name: string;
    rootPath: string;
    userTags: string[];
    archived: boolean;
    hasGroup: boolean;
  }>('workspaces.quickCreate', {
    name: 'Quick Studio',
    id: 'quick-studio',
    rootPath: quickRoot,
    tags: ['产品', '核心'],
  });
  assert.equal(created.id, 'quick-studio');
  assert.equal(created.name, 'Quick Studio');
  assert.deepEqual(created.userTags, ['产品', '核心']);
  assert.equal(created.archived, false);
  assert.equal(created.hasGroup, false);

  const list0 = await f.rpc<{
    groups: Array<{ workspaceId: string; lifecycle?: string; workspaceArchived?: boolean }>;
    workspaces: Array<{ id: string; userTags?: string[]; archived?: boolean; hasGroup?: boolean; groupLifecycle?: string }>;
    listPrefs: { pinned: string[]; archived: string[] };
  }>('groups.list');
  const quickEntry = list0.workspaces.find(w => w.id === 'quick-studio');
  assert.deepEqual(quickEntry?.userTags, ['产品', '核心']);
  assert.equal(quickEntry?.archived, false);
  assert.equal(quickEntry?.hasGroup, false);

  // 1) Sidebar listPrefs.set archived -> syncs workspace.archived + group.lifecycle
  await f.rpc('listPrefs.set', { key: 'group:main', archived: true });
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
  assert.equal((await readGroup(f.root))?.lifecycle, 'completed');

  const list1 = await f.rpc<typeof list0>('groups.list');
  assert.equal(list1.workspaces.find(w => w.id === 'main')?.archived, true);
  assert.equal(list1.groups.find(g => g.workspaceId === 'main')?.workspaceArchived, true);
  assert.ok(list1.listPrefs.archived.includes('group:main'));

  // 2) Sidebar listPrefs.set archived:false -> unarchives workspace + restores group.lifecycle to active
  await f.rpc('listPrefs.set', { key: 'group:main', archived: false });
  assert.equal((await readWorkspaceFile(f.root))?.archived, false);
  assert.equal((await readGroup(f.root))?.lifecycle, 'active');

  // 3) groups.setLifecycle completed <-> active -> syncs workspace.archived + listPrefs.archived
  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'completed' });
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
  assert.ok((await f.rpc<typeof list0>('groups.list')).listPrefs.archived.includes('group:main'));

  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'active' });
  assert.equal((await readWorkspaceFile(f.root))?.archived, false);
  assert.ok(!(await f.rpc<typeof list0>('groups.list')).listPrefs.archived.includes('group:main'));

  // 4) workspaces.setArchived -> syncs workspace.archived + group.lifecycle + listPrefs
  await f.rpc('workspaces.setArchived', { workspaceId: 'main', archived: true });
  assert.equal((await readWorkspaceFile(f.root))?.archived, true);
  assert.equal((await readGroup(f.root))?.lifecycle, 'completed');
  assert.ok((await f.rpc<typeof list0>('groups.list')).listPrefs.archived.includes('group:main'));

  await f.rpc('workspaces.setArchived', { workspaceId: 'main', archived: false });
  assert.equal((await readWorkspaceFile(f.root))?.archived, false);
  assert.equal((await readGroup(f.root))?.lifecycle, 'active');
  assert.ok(!(await f.rpc<typeof list0>('groups.list')).listPrefs.archived.includes('group:main'));
});
