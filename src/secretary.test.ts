import { strict as assert } from 'node:assert';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { failedPrecondition, internalError, notFound, timeoutError, unavailable, type HarnessNativeCommand, type HarnessSessionStatus,
  type WorkspaceInspectTargetsInput, type WorkspaceInspectTargetsResult } from '@hikoo-core/ai-law-contracts';
import { appendEvent, createWorkspace, readGroup, readResource, workspacePaths, writeGroup, writeResource,
  type Document, type GroupEvent } from '@hikoo-core/ai-scroll-spec';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { ChannelBridge } from './channel-bridge.js';
import { PLUGIN_ID, type AskUserPendingItem, type TeamPlanMemberSpec } from './contract.js';
import { deliveryUnverifiedMessage } from './delivery-errors.js';
import { Members } from './members.js';
import { createAsAiHasWrittenPlugin } from './plugin.js';
import { OrgChartService, orgChartPath } from './org-chart.js';
import { IdleWatcher } from './idle-watch.js';
import { PrivateCommands } from './private-commands.js';
import { MAX_STEPS, readProgress, writeProgressPatch } from './progress.js';
import { GatewayQuota, quotaBucketLabel } from './quota.js';
import { deliveries, idleWatchNotice, INTERACTIVE_ASK_USER_RULE, NO_BLOCKING_SCHEDULE_RULE, pair, resolveFallbackRef, SECRETARY_DISPATCH_ONLY_RULE,
  SECRETARY_OUTBOUND_FILES_RULE, SECRETARY_TOOL_DISCOVERY_RULE, type Message } from './rules.js';
import { SecretaryFallback } from './secretary-fallback.js';
import { SecretarySlot } from './secretary-session.js';
import { readSecretaryIdentity, secretaryDisplayName, secretaryIdentityFingerprint, SecretaryItemStore, SecretaryStore,
  type PersistedTurn, type SecretaryChatEntry, type SecretaryMessage, type SecretarySummary } from './secretary-store.js';
import { SecretaryTurns } from './secretary-turns.js';
import { Secretary, type SecretaryApproval } from './secretary.js';
import { GroupStore, type ProjectGroup } from './store.js';
import { deferred, fixtureContext, fixtureHost, fixturePlugin, groupCaller, logger, stamp,
  secretaryFixture as fixture, secretaryGroup as group, secretaryIdle as idle, until } from '../testing/groups.js';

const forbidden = { code: 'FORBIDDEN' };

function withNoticeLocale(locale?: 'en') {
  const plugin = createAsAiHasWrittenPlugin();
  return { ...plugin, activate(context: Parameters<typeof plugin.activate>[0]) {
    const call = context.host.callCapability;
    return plugin.activate({ ...context, host: { ...context.host, async callCapability<T>(...args: Parameters<typeof call>) {
      if (args[1] === 'secretary.delegate' && args[2]?.method === 'preferences.get') {
        assert.deepEqual(args, ['hikoo.core', 'secretary.delegate', { target: 'host', method: 'preferences.get' }, { pluginId: 'vortex.core' }]);
        if (!locale) throw unavailable('Preferences are unavailable.');
        return { locale } as T;
      }
      return call<T>(...args);
    } } });
  } };
}

test('secretary promotes only the named message and preserves interrupted streaming text', async t => {
  const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
  const started = deferred<Document>(), completed = deferred<Document>();
  const sent: string[] = [];
  t.after(() => completed.resolve({ accepted: true, complete: false }));
  t.mock.method(Members.prototype, 'call', async function(this: Members, method: string, params: Document = {}) {
    if (method === 'harness.interrupt') {
      completed.resolve({ accepted: true, complete: false, error: 'Turn interrupted.' });
      return;
    }
    if (method !== 'harness.send') return call.call(this, method, params);
    sent.push(String(params.text));
    if (sent.length === 1) { started.resolve(params); return completed.promise; }
    if (params.text === 'Interrupt without text') return { accepted: true, complete: false, error: 'Turn interrupted.' };
    return { accepted: true, complete: true, text: 'reply' };
  });
  const send = (text: string) => f.secretary<{ messageId: string }>('writer', 'chat.send', { text, busyMode: 'queue' });
  const first = await send('In progress');
  const { sessionId } = await started.promise;
  f.emit(String(sessionId), { type: 'text-delta', messageId: first.messageId, delta: '已读正文。' });
  const one = await send('First queued'), two = await send('Second queued'), removed = await send('Discarded');
  await assert.rejects(f.rpc('secretary.chat.cancelQueued', { id: 'writer', messageId: first.messageId }), { code: 'CONFLICT' });
  const { message } = await f.rpc<{ message: SecretaryMessage }>('secretary.chat.cancelQueued', { id: 'writer', messageId: removed.messageId });
  assert.equal(message.text, 'Discarded');
  await f.rpc('secretary.chat.promoteQueued', { id: 'writer', messageId: two.messageId });
  await until(async () => (await f.state('writer')).chat.some(row => row.replyToMessageId === one.messageId));
  assert.deepEqual(sent, ['In progress', 'Second queued', 'First queued']);
  const { chat } = await f.state('writer');
  assert.ok(chat.some(row => row.role === 'secretary' && row.replyToMessageId === first.messageId && row.text === '已读正文。\n\n（已中断）'));
  assert.ok(!chat.some(row => row.id === removed.messageId));
  await send('Interrupt without text');
  await until(async () => (await f.state('writer')).chat.some(row => row.role === 'system' && row.text === '已中断本轮回复'));
});

test('cross-secretary dispatch follows busy modes and supports withdrawal before delivery', { timeout: 5000 }, async t => {
  const f = await fixture(t, { chief: { name: 'Planner', approvalMode: 'auto-routine' }, deputy: {} });
  const { session: chief } = await f.start('chief');
  const original = deferred<Document>(), interrupted = deferred<Document>();
  t.after(() => interrupted.resolve({ accepted: true, complete: true }));
  const call = Members.prototype.call;
  const sends: unknown[] = [];
  let interruptCount = 0;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true, interrupt: true } }];
    if (method === 'harness.send') {
      sends.push(params.messageId);
      if (params.text === 'Existing user turn') {
        original.resolve(params);
        return interrupted.promise;
      }
      return { accepted: true, complete: true, text: 'Done' };
    }
    if (method === 'harness.interrupt') {
      interruptCount++;
      interrupted.resolve({ accepted: true, complete: false, error: 'Turn interrupted.' });
      return {};
    }
    if (method === 'harness.steer') {
      assert.match(String(params.text), /^【来自秘书长交办 · Planner（chief）】/u);
      if (String(params.text).endsWith('Retry after busy')) return { accepted: false, outcome: 'not-sent' };
      return { accepted: true, mode: 'native' };
    }
    return call.call(this, method, params);
  });
  const { messageId: runningId } = await f.secretary<{ messageId: string }>('deputy', 'chat.send', { text: 'Existing user turn' });
  await original.promise;
  type Receipt = { messageId: string; deliveryMode: string };
  const invoke = <T>(action: string, params: Document) =>
    f.tool<{ applied: boolean; result: T }>(chief.recordId!, 'invoke_hikoo_action', { action, params });
  const dispatch = async (text: string, busyMode?: string) => {
    const { applied, result } = await invoke<Receipt>('secretary.dispatch', { secretaryId: 'deputy', text, busyMode });
    assert.equal(applied, true);
    return result;
  };
  const removed = await dispatch('Withdraw this'), queued = await dispatch('Wait in queue');
  const fallback = await dispatch('Retry after busy', 'steer');
  const steered = await dispatch('Guide the active turn', 'steer');
  assert.deepEqual([removed.deliveryMode, queued.deliveryMode, fallback.deliveryMode, steered.deliveryMode],
    ['queued', 'queued', 'not-sent', 'steered']);
  const { session } = await f.state('deputy');
  const question = await f.tool<Document>(session.recordId!, 'ask_user', {
    questions: [{ question: 'Need input?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  });
  assert.deepEqual([question.status, question.reason], ['unavailable', 'background_turn']);
  assert.deepEqual(await f.rpc('askUser.list', { scope: 'secretary:deputy' }), { items: [] });
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'deputy', logger);
  const pending = await item.readPendingTurns();
  assert.deepEqual(pending.filter(row => !row.sent).map(row => [row.messageId, row.dispatchSource]),
    [removed, queued, fallback].map(({ messageId }) => [messageId, { secretaryId: 'chief', secretaryName: 'Planner' }]));
  await f.rpc('secretary.chat.cancelQueued', { id: 'deputy', messageId: removed.messageId });
  const { result: progress } = await invoke<{ secretary: Document; messages: Document[] }>('secretary.chat.list', { secretaryId: 'deputy' });
  assert.equal(progress.secretary.queuedCount, 2);
  assert.ok(!progress.messages.some(row => row.id === removed.messageId));
  assert.equal((await item.findChatMessage(removed.messageId))?.xCancelled, true);

  const priority = await dispatch('Act now', 'interrupt');
  assert.equal(priority.deliveryMode, 'interrupted');
  await until(async () => (await f.state('deputy')).chat.some(row => row.replyToMessageId === fallback.messageId));
  assert.deepEqual(sends, [runningId, priority.messageId, queued.messageId, fallback.messageId]);
  assert.equal(interruptCount, 1);
});

test('approved secretary dispatch records the uncertain delivery without asking to resend blindly', async t => {
  const f = await fixture(t, { chief: { approvalMode: 'manual' }, deputy: {} });
  const { session } = await f.start('chief');
  const started = deferred(), release = deferred<Document>();
  t.after(() => release.resolve({ accepted: true, complete: true }));
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true } }];
    if (method === 'harness.send') { started.resolve(); return release.promise; }
    if (method === 'harness.steer') return { accepted: false, outcome: 'unverified' };
    return call.call(this, method, params);
  });
  await f.secretary('deputy', 'chat.send', { text: 'First turn' });
  await started.promise;
  const { approval } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'invoke_hikoo_action', {
    action: 'secretary.dispatch', params: { secretaryId: 'deputy', text: 'Review this', busyMode: 'steer' },
  });
  const { approval: approved } = await f.secretary<{ approval: SecretaryApproval }>('chief', 'approvals.approve', { id: approval.id });
  const receipt = approved.result?.data as Document;
  assert.equal(receipt.deliveryMode, 'unverified');
  assert.equal(typeof receipt.messageId, 'string');
  assert.equal(typeof receipt.seq, 'number');
  assert.match(approved.result?.summary ?? '', /送达尚未确认.*先查看专项秘书会话/u);
  assert.match((await f.state('chief')).chat.find(row => row.kind === 'action-result')?.text ?? '', /送达尚未确认/u);
});

test('a specialist writes the reply to an internal dispatch without broadcasting it to channels', async t => {
  const push = t.mock.method(ChannelBridge.prototype, 'sendSecretaryMessage', async () => ({ deliveredChannels: [], warnings: [] }));
  const f = await fixture(t, { chief: { approvalMode: 'auto-all' }, deputy: {} });
  const { session } = await f.start('chief');
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send') return { accepted: true, complete: true, text: 'Reviewed' };
    return call.call(this, method, params);
  });
  const { result } = await f.tool<{ result: { messageId: string } }>(session.recordId!, 'invoke_hikoo_action', {
    action: 'secretary.dispatch', params: { secretaryId: 'deputy', text: 'Review internally' },
  });
  await until(async () => (await f.state('deputy')).chat.some(row => row.replyToMessageId === result.messageId && row.text === 'Reviewed'));
  assert.equal(push.mock.calls.filter(({ arguments: [secretaryId] }) => secretaryId === 'deputy').length, 0);
});

test('confirmed internal steers keep terminal and async replies inside the session after adoption', async t => {
  for (const mode of ['live', 'adopted', 'buffered terminal', 'not-sent']) await t.test(mode, { timeout: 5000 }, async t => {
    const push = t.mock.method(ChannelBridge.prototype, 'sendSecretaryMessage', async () => ({ deliveredChannels: [], warnings: [] }));
    const f = await fixture(t, { chief: { approvalMode: 'auto-all' }, deputy: {} });
    const sendStarted = deferred(), steerStarted = deferred(), finish = deferred<Document>(), receipt = deferred<Document>();
    t.after(() => {
      finish.resolve({ accepted: true, complete: true });
      receipt.resolve({ accepted: false, outcome: 'not-sent' });
    });
    const call = Members.prototype.call;
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
      if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true } }];
      if (method === 'harness.steer') {
        steerStarted.resolve();
        return receipt.promise;
      }
      if (method === 'harness.send' && params.text === 'User input') {
        sendStarted.resolve();
        return finish.promise;
      }
      return call.call(this, method, params);
    });
    const chief = (await f.start('chief')).session.recordId!;
    const { recordId, sessionId } = (await f.start('deputy')).session;
    const { messageId } = await f.secretary<{ messageId: string }>('deputy', 'chat.send', { text: 'User input' });
    await sendStarted.promise;
    const dispatch = f.tool<{ result: { deliveryMode: string } }>(chief, 'invoke_hikoo_action', {
      action: 'secretary.dispatch', params: { secretaryId: 'deputy', text: 'Internal instruction', busyMode: 'steer' },
    });
    await steerStarted.promise;
    if (mode === 'adopted') {
      f.live.get(sessionId!)!.status = { ...idle, state: 'running' };
      await f.reload();
      await f.tools(recordId!);
    }
    receipt.resolve(mode === 'not-sent' ? { accepted: false, outcome: 'not-sent' } : { accepted: true, mode: 'native' });
    assert.equal((await dispatch).result.deliveryMode, mode === 'not-sent' ? mode : 'steered');
    const asyncText = 'Async result', terminalText = 'Terminal result';
    const asyncReply = { type: 'async-reply', replyId: 'dispatch-async', text: asyncText };
    const response = { messageId, nativeSessionId: 'thread', accepted: true, complete: true, text: terminalText };
    const completed = { type: 'turn-completed', result: response };
    if (mode === 'buffered terminal') {
      const adopt = SecretaryTurns.prototype.adopt;
      t.mock.method(SecretaryTurns.prototype, 'adopt', function (this: SecretaryTurns, ...args: Parameters<typeof adopt>) {
        if (args[0].id === sessionId) {
          f.emit(sessionId, asyncReply);
          f.emit(sessionId, completed);
        }
        return adopt.apply(this, args);
      });
      await f.reload();
      await f.tools(recordId!);
    } else {
      f.emit(sessionId, asyncReply);
      await until(async () => (await f.state('deputy')).chat.some(row => row.text === asyncText));
      if (mode === 'adopted') f.emit(sessionId, completed);
      else finish.resolve(response);
    }
    await until(async () => {
      const { chat, session } = await f.state('deputy');
      return !session.busy && chat.some(row => row.text === asyncText) &&
        chat.some(row => row.replyToMessageId === messageId && row.text === terminalText);
    });
    assert.deepEqual(push.mock.calls.filter(({ arguments: [id] }) => id === 'deputy').map(({ arguments: [, text] }) => text),
      mode === 'not-sent' ? [asyncText, terminalText] : []);
  });
});

for (const adoptWhileWaiting of [false, true]) test(
  'only a confirmed native dispatch steer blocks questions with hot adoption ' + (adoptWhileWaiting ? 'before' : 'after') + ' the receipt',
  { timeout: 8000 }, async t => {
  const f = await fixture(t, { chief: { approvalMode: 'auto-all' }, deputy: {} });
  const first = deferred(), next = deferred(), confirm = deferred<Document>(), steered = deferred();
  const finishFirst = deferred<Document>(), finishNext = deferred<Document>(), call = Members.prototype.call;
  t.after(() => {
    confirm.resolve({ accepted: true, mode: 'native' });
    finishFirst.resolve({ accepted: true, complete: true });
    finishNext.resolve({ accepted: true, complete: true });
  });
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true, interrupt: true } }];
    if (method === 'harness.send' && params.text === 'Human first') { first.resolve(); return finishFirst.promise; }
    if (method === 'harness.send' && params.text === 'Human next') { next.resolve(); return finishNext.promise; }
    if (method === 'harness.steer') {
      const text = String(params.text);
      if (text.endsWith('queued')) return { accepted: true, mode: 'queued' };
      if (text.endsWith('not-sent')) return { accepted: false, outcome: 'not-sent' };
      if (text.endsWith('unverified')) return { accepted: false, outcome: 'unverified' };
      if (text.endsWith('throws')) throw unavailable('Fixture lost steer receipt');
      steered.resolve();
      return confirm.promise;
    }
    return call.call(this, method, params);
  });
  const chief = (await f.start('chief')).session.recordId!;
  const { recordId, sessionId } = (await f.start('deputy')).session;
  const original = await f.secretary<{ messageId: string }>('deputy', 'chat.send', { text: 'Human first' });
  await first.promise;
  const scope = 'secretary:deputy';
  const ask = (question: string) => f.tool<Document>(recordId!, 'ask_user', {
    questions: [{ id: 'q', question, options: [{ label: 'Yes' }, { label: 'No' }] }],
  });
  const questions = () => f.rpc<{ items: AskUserPendingItem[] }>('askUser.list', { scope });
  const answer = async (text: string) => {
    const question = ask(text);
    await until(async () => (await questions()).items.length === 1);
    const { id: requestId } = (await questions()).items[0];
    await f.rpc('askUser.answer', { scope, requestId, answers: [{ questionId: 'q', selected: ['Yes'] }] });
    assert.equal((await question).status, 'answered');
  };
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'deputy', logger);
  const dispatch = (text: string) => f.tool<{ applied: boolean; result: { deliveryMode: string } }>(chief, 'invoke_hikoo_action', {
    action: 'secretary.dispatch', params: { secretaryId: 'deputy', text, busyMode: 'steer' },
  });
  for (const [input, mode] of [['queued', 'queued'], ['not-sent', 'not-sent'], ['unverified', 'unverified'], ['throws', 'unverified']]) {
    assert.equal((await dispatch(input)).result.deliveryMode, mode);
    await answer('Still ask after ' + input + '?');
    assert.equal((await item.readPendingTurns())[0].dispatchSteer, undefined);
  }
  const native = dispatch('native');
  await steered.promise;
  await answer('Ask before acknowledgement?');
  assert.equal((await item.readPendingTurns())[0].dispatchSteer, undefined);
  const adopt = async () => {
    Object.assign(f.live.get(sessionId!)!, { status: { ...idle, state: 'running' } });
    await f.reload(true);
    await f.tools(recordId!);
    const adopted = (await f.state('deputy')).session;
    assert.deepEqual([adopted.recordId, adopted.sessionId, (await item.readPendingTurns())[0].messageId], [recordId, sessionId, original.messageId]);
  };
  if (adoptWhileWaiting) {
    await adopt();
    await answer('Ask while the adopted turn still awaits acknowledgement?');
  }
  confirm.resolve({ accepted: true, mode: 'native' });
  assert.equal((await native).result.deliveryMode, 'steered');
  const active = (await item.readPendingTurns())[0];
  assert.deepEqual([active.messageId, active.sent, active.dispatchSteer], [original.messageId, true, true]);
  const blocked = async (text: string) => {
    const result = await ask(text);
    assert.deepEqual([result.status, result.reason], ['unavailable', 'background_turn']);
  };
  await blocked('Ask after acknowledgement?');

  if (!adoptWhileWaiting) await adopt();
  await blocked('Ask after adoption?');
  assert.deepEqual(await questions(), { items: [] });

  await f.secretary('deputy', 'chat.send', { text: 'Human next' });
  Object.assign(f.live.get(sessionId!)!, { status: idle });
  f.emit(sessionId, { type: 'turn-completed', result: { ...original, accepted: true, complete: true, text: 'First finished' } });
  await next.promise;
  await answer('Ask in the next human turn?');
  assert.equal((await item.readPendingTurns())[0].dispatchSteer, undefined);
  finishNext.resolve({ accepted: true, complete: true, text: 'Second finished' });
  await until(async () => (await f.state('deputy')).chat.some(row => row.text === 'Second finished'));
});

test('secretary approvals claim the planned workspace and apply template governance and initial task authorship', async t => {
  const f = await fixture(t, { chief: { name: 'Planner', permissions: { workspaceAndRepos: true } } });
  const secretaryId = 'chief';
  const home = dirname(f.dir), base = join(await realpath(dirname(f.root)), 'managed');
  await writeJsonAtomic(join(home, 'desktop', 'ui-preferences.json'), { defaultWorkspacesDir: base });
  const patrol = { enabled: true, memberId: 'lead', intervalMinutes: 17 };
  const idleWatch = { enabled: true, leadMinutes: 10, escalateMinutes: 20 };
  const reviewer = { ...group.members[0], id: 'reviewer', memoryMode: 'stateless' };
  const members = [...group.members, reviewer];
  const orgChart = { summary: 'Template chart', top: { leadId: 'lead', staffIds: [] }, roles: [], squads: [], nodes: {}, relations: [] };
  const { id: templateId } = await f.rpc<{ id: string }>('templates.save', {
    id: 'governed', group: { ...group, members, leadDispatchOnly: true, patrol, idleWatch, orgChart },
  });
  const recordId = (await f.start(secretaryId)).session.recordId!;
  const setup = await f.tool<{ defaultWorkspacesDir: string }>(recordId, 'list_setup_resources');
  assert.equal(setup.defaultWorkspacesDir, base);
  const propose = (name: string, overrides?: Document) => f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_create_group', {
    workspace: { name }, templateId, startMode: 'none', initialTask: { title: 'Review', owner: reviewer.id }, ...(overrides && { group: overrides }),
  }).then(({ approval }) => approval);
  const approve = async (id: string) => {
    const result = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id });
    await until(async () => !(await f.state(secretaryId)).session.busy);
    return result;
  };

  const inherited = await propose('New workspace');
  const root = join(base, 'new-workspace');
  assert.equal(inherited.createGroup?.plannedRootPath, root);
  assert.equal(inherited.createGroup?.workspace?.rootPath, undefined);
  await assert.rejects(stat(base), { code: 'ENOENT' });
  const { approval } = await approve(inherited.id);
  assert.equal(approval.status, 'approved');
  const workspace = await readResource(home, 'workspace', approval.result!.workspaceId!);
  assert.equal(workspace.kind === 'workspace' && workspace.rootPath, root);
  const saved = await readGroup(root) as ProjectGroup;
  assert.deepEqual([saved.leadDispatchOnly, saved.patrol, saved.idleWatch], [true, patrol, idleWatch]);
  assert.equal(saved.members[1].memoryMode, 'stateless');
  assert.deepEqual(approval.result?.startedMembers, []);
  assert.equal(JSON.parse(await readFile(orgChartPath(root), 'utf8')).summary, orgChart.summary);
  const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId: workspace.id });
  const initialTask = events.find((event): event is Message => event.type === 'message' && Boolean(event.xTask));
  assert.deepEqual([initialTask?.from, initialTask?.xSecretary, initialTask?.xTask?.stepId],
    ['secretary', { id: secretaryId, name: 'Planner', identity: 'worker', harnessId: 'test-cli', targetId: 'test-cli' }, approval.result?.initialTaskId]);
  assert.equal((await readProgress(root)).progress?.updatedBy, 'secretary');

  const cleared = await propose('Reset governance', { leadDispatchOnly: false, patrol: null, idleWatch: null, orgChart: null });
  assert.equal((await approve(cleared.id)).approval.status, 'approved');
  const clearedRoot = cleared.createGroup!.plannedRootPath!;
  const clearedGroup = await readGroup(clearedRoot) as ProjectGroup;
  assert.deepEqual([clearedGroup.leadDispatchOnly, clearedGroup.patrol, clearedGroup.idleWatch], [undefined, undefined, undefined]);
  await assert.rejects(stat(orgChartPath(clearedRoot)), { code: 'ENOENT' });

  t.mock.method(OrgChartService.prototype, 'seedFromTemplate', async () => false);
  const partial = await propose('Chart write failure');
  const failed = (await approve(partial.id)).approval;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result?.createdGroup, true);
  assert.match(failed.result?.error ?? '', /组织架构落盘失败/);
  assert.ok(await readGroup(partial.createGroup!.plannedRootPath!));

  const direct = await f.rpc<{ workspaceId: string; initialTaskId: string; startedMembers: string[]; failedStarts: unknown[] }>('groups.create', {
    workspace: { name: 'Direct project' }, group: { ...group, members }, startMode: 'lead',
    initialTask: { title: 'Check the new project', owner: reviewer.id },
  });
  const registered = await readResource(home, 'workspace', direct.workspaceId);
  assert.equal(registered.kind === 'workspace' && registered.rootPath, join(base, 'direct-project'));
  assert.equal(Object.hasOwn(f.called('workspaces.create').at(-1)!, 'rootPath'), false);
  assert.deepEqual([direct.initialTaskId, direct.startedMembers, direct.failedStarts], ['step-1', ['lead'], []]);
  assert.equal((await readProgress(join(base, 'direct-project'))).progress?.steps[0].owner, reviewer.id);
});

test('groups.create starts only the selected members and defers launch for inactive groups', async t => {
  const f = await fixture(t);
  const reviewer = { ...group.members[0], id: 'reviewer' };
  const members = [...group.members, reviewer, { ...reviewer, id: 'disabled', disabled: true }];
  for (const lifecycle of ['active', 'paused', 'completed'] as const) {
    for (const startMode of ['none', 'lead', 'all'] as const) {
      const workspaceId = `${lifecycle}-${startMode}`;
      const root = await f.workspace(workspaceId, { grouped: false });
      const result = await f.rpc<NonNullable<SecretaryApproval['result']>>('groups.create', {
        workspaceId, group: { ...group, lifecycle, members }, startMode, initialTask: { title: 'First task', owner: reviewer.id },
      });
      const expected = lifecycle !== 'active' || startMode === 'none' ? [] : startMode === 'lead' ? ['lead'] : ['lead', reviewer.id];
      assert.deepEqual([result.createdGroup, result.initialTaskId, result.startedMembers, result.failedStarts, result.startDeferred],
        [true, 'step-1', expected, [], lifecycle === 'active' ? undefined : startMode !== 'none']);
      assert.deepEqual(f.called('sessions.openMember').filter(row => row.workspaceId === workspaceId).map(row => row.memberId), expected);
      assert.equal((await readProgress(root)).progress?.steps[0].owner, reviewer.id);
    }
  }
});

test('initial task and startup failures leave a usable created group and persist approval details', async t => {
  const f = await fixture(t, { chief: { permissions: { workspaceAndRepos: true } } });
  const capped = await f.workspace('task-limit', { grouped: false });
  const steps = Array.from({ length: MAX_STEPS }, (_, index) => ({ title: 'Task ' + index, status: 'queued' as const }));
  await writeProgressPatch(capped, { title: 'Existing tasks', status: 'in_progress', steps }, 'user');
  const limit = await f.rpc<NonNullable<SecretaryApproval['result']>>('groups.create', {
    workspaceId: 'task-limit', group, initialTask: { title: 'One more task' }, startMode: 'none',
  });
  assert.deepEqual([limit.workspaceId, limit.createdGroup, limit.startedMembers, limit.failedStarts], ['task-limit', true, [], []]);
  assert.match(limit.initialTaskError ?? '', /30 项任务上限/u);
  assert.equal(limit.initialTaskId, undefined);
  assert.equal((await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId: 'task-limit' })).group.name, group.name);
  assert.equal((await readProgress(capped)).progress?.steps.length, MAX_STEPS);

  await f.workspace('start-failure', { grouped: false });
  const recordId = (await f.start('chief')).session.recordId!;
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'sessions.openMember' && params.memberId === 'reviewer') throw unavailable('Reviewer could not start');
    return call.call(this, method, params);
  });
  const members = [...group.members, { ...group.members[0], id: 'reviewer' }];
  const created = await f.rpc<NonNullable<SecretaryApproval['result']>>('groups.create', {
    workspaceId: 'start-failure', group: { ...group, members }, startMode: 'all', initialTask: { title: 'Review', owner: 'reviewer' },
  });
  assert.deepEqual([created.initialTaskId, created.startedMembers, created.failedStarts],
    ['step-1', ['lead'], [{ memberId: 'reviewer', error: 'Reviewer could not start' }]]);

  const approvalRoot = await f.workspace('approval-limit', { grouped: false });
  await writeProgressPatch(approvalRoot, { title: 'Existing tasks', status: 'in_progress', steps }, 'user');
  const { approval: draft } = await f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_create_group',
    { workspaceId: 'approval-limit', group: { members: group.members }, initialTask: { title: 'One more task' }, startMode: 'none' });
  const { approval } = await f.secretary<{ approval: SecretaryApproval }>('chief', 'approvals.approve', { id: draft.id });
  assert.deepEqual([approval.status, approval.result?.createdGroup, approval.result?.initialTaskError], ['approved', true, limit.initialTaskError]);
  await f.reload();
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'chief', logger);
  const persisted = (await item.readApprovals()).find(row => row.id === approval.id);
  assert.equal(persisted?.result?.initialTaskError, limit.initialTaskError);
  assert.ok((await f.state('chief')).chat.some(row => row.kind === 'action-result' && row.text.includes('初始任务未交办')));
});

test('task overview and secretary approval mentions resolve both identity and harness names', async t => {
  const f = await fixture(t, { chief: { approvalMode: 'manual' } });
  const home = dirname(f.dir), workspaceId = 'main';
  await writeResource(home, 'identity', 'dragon', { name: '大龙女', harness: 'test-cli' });
  await writeResource(home, 'harness', 'test-cli', { label: '小猫猫', targetId: 'test-cli', entryPath: process.execPath });
  const members = [
    { ...group.members[0], name: '方向1后端{identity}', identity: 'dragon' },
    { id: 'reviewer', name: '多头审查{identity}', role: '', harness: 'test-cli' },
  ];
  await f.rpc('groups.update', { workspaceId, group: { ...group, secretaryId: 'chief', members } });
  const overview = await f.rpc<{ groups: { members: unknown[] }[] }>('tasks.overview', { workspaceIds: [workspaceId] });
  assert.deepEqual(overview.groups[0].members, [
    { id: 'lead', name: '方向1后端大龙女', identity: 'dragon' }, { id: 'reviewer', name: '多头审查小猫猫', harness: 'test-cli' },
  ]);
  const recordId = (await f.start('chief')).session.recordId!;
  const { approval } = await f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_group_message',
    { workspaceId, text: '请核对方案', mentions: ['lead', 'reviewer'] });
  assert.deepEqual(approval.mentionNames, ['方向1后端大龙女', '多头审查小猫猫']);
});

test('secretary task and steer actions add an authenticated author while manual RPCs use the user', async t => {
  const f = await fixture(t, { chief: { name: 'Planner', approvalMode: 'auto-all' } });
  const workspaceId = 'main', memberId = 'lead';
  await f.rpc('groups.update', { workspaceId, group: { ...group, members: [...group.members,
    { id: 'review', name: 'Reviewer', role: 'Review', harness: 'test-cli' }] } });
  const recordId = (await f.start('chief')).session.recordId!;
  const invoke = async <T>(action: string, params: Document) => {
    const reply = await f.tool<{ applied: boolean; result: T }>(recordId, 'invoke_hikoo_action', { action, params });
    assert.equal(reply.applied, true);
    return reply.result;
  };
  type Assigned = { progress: { updatedBy: string }; step: { id: string } };
  const manual = await f.rpc<Assigned>('tasks.assign', { workspaceId, owner: memberId, title: 'Manual task' });
  assert.equal(manual.progress.updatedBy, 'user');
  const assigned = await invoke<Assigned>('tasks.assign', { workspaceId, owner: memberId, title: 'Secretary task' });
  const reassigned = await invoke<Assigned>('tasks.reassign', { workspaceId, stepId: assigned.step.id, owner: 'review' });
  const status = await invoke<Assigned>('tasks.setStatus', { workspaceId, stepId: assigned.step.id, status: 'done' });
  assert.deepEqual([assigned, reassigned, status].map(row => row.progress.updatedBy), ['secretary', 'secretary', 'secretary']);
  assert.equal((await readProgress(f.root)).progress?.updatedBy, 'secretary');

  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method === 'harness.listAdapters') return Promise.resolve([{ targetId: 'test-cli', capabilities: { steer: true } }]);
    if (method === 'harness.steer') return Promise.resolve({ accepted: true, outcome: 'sent' });
    return call.call(this, method, params);
  });
  const { id } = await f.rpc<{ id: string }>('members.start', { workspaceId, memberId });
  f.live.get(id)!.listedStatus = { state: 'running', nativeSessionId: 'thread' };
  type Steered = { messageId: string; message: Message };
  const userSteer = await f.rpc<Steered>('chat.steer', { workspaceId, memberId, text: 'Manual steering' });
  const secretarySteer = await invoke<Steered>('chat.steer', { workspaceId, memberId, text: 'Secretary steering' });
  const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
  const messages = events.filter((event): event is Message => event.type === 'message');
  const who = (message: Message) => [message.from, message.xSecretary];
  const planner = ['secretary', { id: 'chief', name: 'Planner', identity: 'worker', harnessId: 'test-cli', targetId: 'test-cli' }];
  assert.deepEqual(who(messages.find(row => row.xTask?.stepId === manual.step.id)!), ['user', undefined]);
  const taskNotices = messages.filter(row => row.xTask?.stepId === assigned.step.id);
  assert.deepEqual(taskNotices.map(who), [planner, planner]);
  assert.deepEqual(taskNotices[1].cc, [memberId]);
  assert.deepEqual([userSteer, secretarySteer].map(({ messageId, message }) => {
    const row = messages.find(message => message.id === messageId)!;
    assert.deepEqual(row, message);
    return [row.kind, who(row)];
  }), [['steer', ['user', undefined]], ['steer', planner]]);
});

test('secretary chat and group announcements retain their authors across fallback and restoration', async t => {
  const id = 'writer', workspaceId = 'main', avatar = 'https://example.test/writer.png';
  const f = await fixture(t, { [id]: { name: '秘书{identity}', avatar, fallbackIdentities: ['replacement'], approvalMode: 'auto-all' } });
  const home = dirname(f.dir), inlineAvatar = 'data:image/png;base64,YQ==';
  await writeResource(home, 'identity', 'worker', { avatar: inlineAvatar });
  await writeResource(home, 'identity', 'replacement', { avatar: inlineAvatar });
  await f.bind(id, workspaceId);
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    return method === 'harness.send' ? Promise.resolve({ accepted: true, complete: true, text: `Reply to ${params?.text}` })
      : call.call(this, method, params);
  });
  const reply = async (text: string) => {
    const { messageId } = await f.secretary<{ messageId: string }>(id, 'chat.send', { text });
    await until(async () => (await f.state(id)).chat.some(row => row.replyToMessageId === messageId));
  };
  const announce = (recordId: string, text: string) => f.tool<{ messageId: string }>(recordId, 'propose_group_message', { workspaceId, text });
  const primaryBinding = { name: '秘书Worker', identity: 'worker', harnessId: 'test-cli', targetId: 'test-cli' };
  const primary = { ...primaryBinding, avatar };
  const backup = { name: '秘书Replacement', identity: 'replacement', harnessId: 'test-cli', targetId: 'test-cli' };
  const original = await f.start(id);
  await reply('Original question');
  f.emit(original.session.sessionId!, { type: 'async-reply', replyId: 'background', text: 'Background result' });
  await until(async () => (await f.state(id)).chat.some(row => row.asyncReplyId === 'background'));
  await f.tool(original.session.recordId!, 'escalate_to_user', { workspaceId, summary: 'Needs attention' });
  const before = await announce(original.session.recordId!, 'Original announcement');
  await f.secretary(id, 'fallback.apply', { identityId: 'replacement' });
  await reply('Backup question');
  const acting = await f.state(id);
  const during = await announce(acting.session.recordId!, 'Backup announcement');
  await f.secretary(id, 'fallback.restore');
  await reply('Restored question');
  await f.secretary(id, 'configure', { avatar: inlineAvatar });
  await reply('Question with inline seat avatar');
  const inline = await announce((await f.state(id)).session.recordId!, 'Announcement with inline seat avatar');

  const raw = await readFile(join(f.dir, 'items', id, 'chat.jsonl'), 'utf8');
  const rows = raw.trimEnd().split('\n').map(row => JSON.parse(row) as SecretaryMessage);
  assert.deepEqual(rows.filter(row => row.role === 'secretary').map(row => row.xAuthorSnapshot), [primary, primary, primary, backup, primary, primaryBinding]);
  assert.doesNotMatch(raw, /data:image/);
  assert.doesNotMatch(await readFile(workspacePaths(f.root).events, 'utf8'), /data:image/);
  const { events } = await f.rpc<{ events: Message[] }>('chat.list', { workspaceId });
  assert.deepEqual([before, during, inline].map(({ messageId }) => events.find(row => row.id === messageId)?.xSecretary),
    [{ id, ...primary }, { id, ...backup }, { id, ...primaryBinding }]);
});

test('governed workspace creation approves the displayed directory and rejects an occupied or changed target', async t => {
  const f = await fixture(t, { chief: { approvalMode: 'manual', permissions: { workspaceAndRepos: true } } });
  const home = dirname(f.dir), base = join(await realpath(dirname(f.root)), 'approved');
  const setDefault = (path: string) => writeJsonAtomic(join(home, 'desktop', 'ui-preferences.json'), { defaultWorkspacesDir: path });
  await setDefault(base);
  const recordId = (await f.start('chief')).session.recordId!;
  const propose = (action: string, params: Document) => f.tool<{ approval: SecretaryApproval }>(recordId,
    'invoke_hikoo_action', { action, params }).then(({ approval }) => approval);
  const approve = (proposal: SecretaryApproval) => f.secretary<{ approval: SecretaryApproval }>('chief',
    'approvals.approve', { id: proposal.id }).then(({ approval }) => approval);
  const planned = (draft: SecretaryApproval) => draft.governedAction!.plannedRootPath!;

  const project = await propose('groups.create', { workspace: { name: 'New Project' }, group });
  const quick = await propose('workspaces.quickCreate', { name: 'Quick workspace' });
  const library = await propose('workspaces.create', { name: 'Library workspace' });
  assert.deepEqual([project, quick, library].map(planned), ['new-project', 'quick-workspace', 'library-workspace'].map(name => join(base, name)));
  await assert.rejects(stat(base), { code: 'ENOENT' });

  assert.equal((await approve(project)).status, 'approved');
  const registered = await readResource(home, 'workspace', 'new-project');
  assert.equal(registered.kind === 'workspace' && registered.rootPath, planned(project));
  assert.ok(await readGroup(planned(project)));

  const renamed = join(dirname(base), 'changed-default');
  await setDefault(renamed);
  const refused = await approve(quick);
  assert.equal(refused.status, 'failed');
  assert.match(refused.result?.error ?? '', /重新发起提案/);
  await assert.rejects(stat(planned(quick)), { code: 'ENOENT' });
  await assert.rejects(stat(renamed), { code: 'ENOENT' });

  await setDefault(base);
  const { specVersion: _specVersion, ...setupGroup } = group;
  const occupied = await f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_create_group', {
    workspace: { name: 'Occupied' }, group: setupGroup, startMode: 'none',
  }).then(({ approval }) => approval);
  const occupiedPath = occupied.createGroup!.plannedRootPath!;
  await mkdir(occupiedPath);
  const failed = await approve(occupied);
  assert.equal(failed.status, 'failed');
  assert.match(failed.result?.error ?? '', /重新发起提案/);
  assert.equal((await stat(occupiedPath)).isDirectory(), true);
  assert.equal(await readGroup(occupiedPath), undefined);

  const badRepo = await propose('workspaces.quickCreate', { name: 'Missing repo',
    repos: [{ id: 'missing', path: join(base, 'missing-repository') }] });
  assert.equal((await approve(badRepo)).status, 'failed');
  await assert.rejects(stat(planned(badRepo)), { code: 'ENOENT' });

  assert.equal((await approve(library)).status, 'approved');
  assert.deepEqual(f.called('secretary.delegate').at(-1), { target: 'plugin', pluginId: 'hikoo.library-of-ai',
    method: 'workspaces.create', params: { name: 'Library workspace', id: 'library-workspace', rootPath: planned(library), storageParentDir: base } });

  const storageParentDir = join(dirname(base), 'custom'), targets = [{ sourcePath: join(dirname(base), 'repo') }];
  const structured = await propose('workspaces.create', { name: 'Isolated workspace', targets, targetMode: 'isolated-copy', storageParentDir });
  assert.equal(planned(structured), join(storageParentDir, 'isolated-workspace'));
  await assert.rejects(stat(storageParentDir), { code: 'ENOENT' });
  assert.equal((await approve(structured)).status, 'approved');
  assert.deepEqual(f.called('secretary.delegate').at(-1)?.params, {
    name: 'Isolated workspace', id: 'isolated-workspace', rootPath: planned(structured), storageParentDir, targets, targetMode: 'isolated-copy',
  });
});

async function writerSummary(f: Awaited<ReturnType<typeof fixture>>) {
  const { secretaries } = await f.rpc<{ secretaries: SecretarySummary[] }>('groups.list');
  const writer = secretaries.find(row => row.id === 'writer');
  assert.ok(writer);
  return writer;
}

test('groups.list reuses its core identities for a configured secretary', async t => {
  const f = await fixture(t, { writer: {} });
  const previous = f.called('identities.list').length;
  const writer = await writerSummary(f);
  assert.equal(writer.configured, true);
  assert.deepEqual(f.called('identities.list').slice(previous), [
    { includeDefault: true, includeResolvedTools: false, includeSystemPrompt: false },
  ]);
});

test('secretary catalog progresses on a formal reply and a failed turn', async t => {
  const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
  let fail = false;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    if (fail) return Promise.reject(timeoutError('Fixture timeout'));
    return Promise.resolve({ accepted: true, complete: true, text: 'A completed reply' });
  });
  await f.secretary('writer', 'chat.send', { text: 'First question' });
  await until(async () => Boolean((await f.state('writer')).chat.some(row => row.role === 'secretary')));
  const reply = (await f.state('writer')).chat.at(-1)!;
  const afterReply = await writerSummary(f);
  assert.deepEqual([afterReply.lastCompletedSeq, afterReply.lastCompletedAt], [reply.seq, reply.ts]);

  fail = true;
  await f.secretary('writer', 'chat.send', { text: 'Second question' });
  await until(async () => Boolean((await f.state('writer')).chat.some(row => row.kind === 'turn-failed')));
  const failure = (await f.state('writer')).chat.at(-1)!;
  const afterFailure = await writerSummary(f);
  assert.equal(failure.role, 'system');
  assert.ok(failure.seq > reply.seq);
  assert.deepEqual([afterFailure.lastCompletedSeq, afterFailure.lastCompletedAt], [failure.seq, failure.ts]);
});

test('an empty secretary interruption stays neutral while engine failures still report and advance progress', { timeout: 5000 }, async t => {
  const f = await fixture(t, { writer: {} });
  const onFailure = t.mock.method(ChannelBridge.prototype, 'onSecretaryFailure').mock;
  const interrupted = deferred<Document>(), started = deferred();
  t.after(() => interrupted.resolve({ accepted: true, complete: false, error: 'Turn interrupted.' }));
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.interrupt') {
      interrupted.resolve({ accepted: true, complete: false, error: 'Turn interrupted.' });
      return {};
    }
    if (method !== 'harness.send') return call.call(this, method, params);
    switch (params.text) {
      case 'Interrupt this turn':
        started.resolve();
        return interrupted.promise;
      case 'Timeout': throw timeoutError('Fixture engine request timed out');
      case 'Disconnect': throw unavailable('Fixture engine connection closed');
      case 'Aborted structured timeout': throw timeoutError('The operation was aborted due to timeout');
      case 'Aborted plain timeout': throw new Error('The operation was aborted due to timeout');
      case 'Cancelled disconnect': return { accepted: true, complete: false, error: 'Turn cancelled because the connection closed' };
      case 'Crash': return { accepted: true, complete: false, error: 'Fixture engine crashed' };
      case 'Not sent': return { accepted: false, error: 'Fixture adapter rejected this turn' };
      default: return { accepted: true, complete: true, text: 'Finished' };
    }
  });
  const send = (text: string) => f.secretary<{ messageId: string }>('writer', 'chat.send', { text });
  await send('Initial turn');
  await until(async () => Boolean((await writerSummary(f)).lastCompletedSeq));
  const before = await writerSummary(f);
  await send('Interrupt this turn');
  await started.promise;
  await f.secretary('writer', 'session.interrupt');
  await until(async () => (await f.state('writer')).chat.some(row => row.text === '已中断本轮回复'));
  const info = (await f.state('writer')).chat.at(-1)!;
  assert.deepEqual([info.role, info.kind, info.text], ['system', 'turn-interrupted', '已中断本轮回复']);
  const after = await writerSummary(f);
  assert.deepEqual([after.lastCompletedSeq, after.lastCompletedAt, onFailure.callCount()],
    [before.lastCompletedSeq, before.lastCompletedAt, 0]);
  for (const text of ['Timeout', 'Disconnect', 'Crash', 'Not sent', 'Aborted structured timeout', 'Aborted plain timeout', 'Cancelled disconnect']) {
    const { messageId } = await send(text);
    await until(() => onFailure.calls.some(({ arguments: [, id] }) => id === messageId));
    const failure = (await f.state('writer')).chat.at(-1)!;
    assert.equal(failure.kind, 'turn-failed');
    assert.equal((await writerSummary(f)).lastCompletedSeq, failure.seq);
  }
});

test('an interactive secretary question updates both summaries and emits a secretary change on open and answer', { timeout: 5000 }, async t => {
  const f = await fixture(t, { writer: {}, peer: {} });
  const projects = t.mock.method(GroupStore.prototype, 'project');
  await f.rpc('groups.get', { workspaceId: 'main' });
  const { host } = projects.mock.calls[0].this as GroupStore;
  const events = t.mock.method(host, 'emitEvent').mock;
  const { session } = await f.start('writer'), scope = 'secretary:writer';
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send') {
      await f.tool(session.recordId!, 'ask_user', { questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
      return { accepted: true, complete: true, text: 'Confirmed' };
    }
    return call.call(this, method, params);
  });
  const pending = () => f.rpc<{ items: AskUserPendingItem[] }>('askUser.list', { scope });
  const summary = async (method: 'groups.list' | 'secretary.list', id = 'writer') =>
    (await f.rpc<{ secretaries: Document[] }>(method)).secretaries.find(row => row.id === id)!;
  const notifications = () => events.calls.flatMap(({ arguments: [topic, event] }, i) =>
    topic === `${PLUGIN_ID}.askUser.changed` && (event as Document).scope === scope ? [events.calls[i + 1]?.arguments] : []);
  const changed = [`${PLUGIN_ID}.changed`, { workspaceId: '', secretaryChanged: true, secretaryId: 'writer' }];
  assert.equal((await summary('secretary.list')).pendingQuestions, undefined);
  await f.secretary('writer', 'chat.send', { text: 'Check with me first' });
  await until(async () => (await pending()).items.length === 1);
  for (const method of ['groups.list', 'secretary.list'] as const) {
    const writer = await summary(method);
    assert.deepEqual([writer.pendingQuestions, writer.pendingApprovals, (await summary(method, 'peer')).pendingQuestions], [1, 0, undefined]);
  }
  assert.deepEqual(notifications(), [changed]);
  const { id: requestId } = (await pending()).items[0];
  await f.rpc('askUser.answer', { scope, requestId, answers: [{ questionId: 'q', selected: ['Yes'] }] });
  assert.equal((await summary('groups.list')).pendingQuestions, undefined);
  assert.deepEqual(notifications(), [changed, changed]);
  await until(async () => (await f.state('writer')).chat.some(row => row.text === 'Confirmed'));
});

test('secretary persists the live anchor through interjection, completion and reload', async t => {
  const f = await fixture(t, { writer: {} });
  const started = deferred<Document>(), finish = deferred<Document>();
  const call = Members.prototype.call;
  let once = true;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method === 'harness.listAdapters') return Promise.resolve([{ targetId: 'test-cli', capabilities: { steer: true } }]);
    if (method === 'harness.steer') return Promise.resolve({ accepted: true, mode: 'native' });
    if (method !== 'harness.send' || !once) return call.call(this, method, params);
    once = false;
    started.resolve(params!);
    return finish.promise;
  });
  t.after(() => finish.resolve({ accepted: true, complete: true, text: 'Answer' }));
  type Receipt = { messageId: string; message: SecretaryMessage; deliveryMode: string };
  const first = await f.secretary<Receipt>('writer', 'chat.send', { text: 'First question' });
  const { sessionId, messageId } = await started.promise;
  assert.ok(typeof sessionId === 'string' && typeof messageId === 'string');
  f.emit(sessionId, { type: 'turn-started', messageId });
  f.emit(sessionId, { type: 'reasoning-delta', messageId, delta: 'Thinking' });
  await assert.rejects(f.secretary('writer', 'chat.send', { text: 'Cannot interrupt', busyMode: 'interrupt' }), { code: 'NOT_SUPPORTED' });
  const injected = await f.secretary<Receipt>('writer', 'chat.send', { text: 'Interjection', busyMode: 'steer' });

  const { chat, liveTurn, session } = await f.state('writer');
  const trigger = chat.find(row => row.id === first.messageId)!;
  const interjection = chat.find(row => row.text === 'Interjection')!;
  assert.deepEqual([session.capabilities, first.message, injected.message, injected.deliveryMode],
    [{ interrupt: false, steer: true }, trigger, interjection, 'steered']);
  assert.equal(session.running, true);
  assert.deepEqual(chat.filter(row => row.role === 'user').map(row => row.id), [trigger.id, interjection.id]);
  assert.ok(interjection.seq > trigger.seq);
  assert.deepEqual([liveTurn?.anchorSeq, liveTurn?.anchorMessageId, liveTurn?.parts[0]],
    [trigger.seq, trigger.id, { type: 'reasoning', text: 'Thinking' }]);
  finish.resolve({ accepted: true, complete: true, text: 'Answer' });
  const answer = async () => (await f.state('writer')).chat.find(row => row.replyToMessageId === trigger.id && row.text === 'Answer');
  await until(async () => Boolean(await answer()));
  const persisted = (await answer())!;
  assert.equal(persisted.anchorSeq, liveTurn?.anchorSeq);
  assert.ok(persisted.seq > interjection.seq);
  await f.reload();
  assert.deepEqual(await answer(), persisted);
});

test('secretary reports actual steer outcomes and only auto-sends an explicitly undelivered interjection', { timeout: 5000 }, async t => {
  const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
  const opening = deferred(), opened = deferred(), begun = deferred<Document>(), finish = deferred<Document>(), drained = deferred();
  const sent: string[] = [];
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'sessions.open') {
      opening.resolve();
      await opened.promise;
    }
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true } }];
    if (method === 'harness.steer') {
      if (params.text === 'Engine queued') return { accepted: true, mode: 'queued' };
      if (params.text === 'Missed') return { accepted: false, outcome: 'not-sent', reason: 'STEER_TURN_ENDED' };
      if (params.text === 'Unconfirmed') return { accepted: false, outcome: 'unverified', reason: 'STEER_UNVERIFIED' };
      throw timeoutError('Steer timed out');
    }
    if (method !== 'harness.send') return call.call(this, method, params);
    sent.push(String(params.messageId));
    if (sent.length === 1) {
      begun.resolve(params);
      return finish.promise;
    }
    if (params.text === 'Normal follow-up') drained.resolve();
    return { accepted: true, complete: true };
  });
  t.after(() => { opened.resolve(); finish.resolve({ accepted: true, complete: true }); });
  type Receipt = { messageId: string; message: SecretaryMessage; deliveryMode: string };
  const send = (text: string, busyMode?: 'steer') => f.secretary<Receipt>('writer', 'chat.send', { text, busyMode });
  const first = await send('First request');
  await opening.promise;
  const waiting = (await f.state('writer')).session;
  assert.deepEqual([waiting.busy, waiting.running], [true, false]);
  opened.resolve();
  const { sessionId, messageId } = await begun.promise;
  f.live.get(String(sessionId))!.status = { state: 'running', nativeSessionId: 'thread' };
  f.emit(String(sessionId), { type: 'turn-started', messageId });
  assert.equal((await f.state('writer')).session.running, true);

  const engineQueued = await send('Engine queued', 'steer');
  const missed = await send('Missed', 'steer');
  const unverified = await send('Unconfirmed', 'steer');
  const timedOut = await send('Timed out', 'steer');
  const normal = await send('Normal follow-up');
  assert.deepEqual([engineQueued, missed, unverified, timedOut].map(row => row.deliveryMode),
    ['queued', 'not-sent', 'unverified', 'unverified']);
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'writer', logger);
  assert.deepEqual((await item.readPendingTurns()).map(turn => turn.messageId), [first.messageId, missed.messageId, normal.messageId]);
  f.live.get(String(sessionId))!.status = idle;
  finish.resolve({ accepted: true, complete: true });
  await drained.promise;
  assert.deepEqual(sent, [first.messageId, missed.messageId, normal.messageId]);
  const { chat } = await f.state('writer');
  assert.deepEqual(chat.filter(row => row.role === 'user'), [first, engineQueued, missed, unverified, timedOut, normal].map(row => row.message));
  assert.deepEqual(chat.filter(row => row.role === 'system').map(row => [row.replyToMessageId, row.anchorSeq]),
    [unverified, timedOut].map(({ message }) => [message.id, message.seq]));
});

for (const interruptFails of [false, true]) {
  test(`secretary sends the durable interrupt request next even if interruption ${interruptFails ? 'fails' : 'succeeds'}`,
    { timeout: 5000 }, async t => {
      const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
      const firstStarted = deferred<Document>(), firstFinished = deferred<Document>(), nextStarted = deferred<Document>(), drained = deferred<Document>();
      const questions = t.mock.method(SecretaryTurns.prototype, 'stopQuestions');
      let turn = 0, savedAtInterrupt: SecretaryMessage | undefined;
      t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
        if (method === 'harness.listAdapters') return [{ targetId: 'test-cli', capabilities: { steer: true, interrupt: true } }];
        if (method === 'harness.steer') return { accepted: false, outcome: 'not-sent', reason: 'STEER_TURN_ENDED' };
        if (method === 'harness.interrupt') {
          savedAtInterrupt = (await f.state('writer')).chat.find(row => row.text === 'Priority instruction');
          if (interruptFails) throw unavailable('Interrupt failed');
          firstFinished.resolve({ accepted: true, complete: false });
          return;
        }
        if (method !== 'harness.send') return call.call(this, method, params);
        if (++turn === 1) {
          firstStarted.resolve(params);
          return firstFinished.promise;
        }
        if (turn === 2) nextStarted.resolve(params);
        else drained.resolve(params);
        return { accepted: true, complete: true };
      });
      t.after(() => firstFinished.resolve({ accepted: true, complete: true }));
      type Receipt = { message: SecretaryMessage; deliveryMode: string };
      const send = (text: string, busyMode?: string) => f.secretary<Receipt>('writer', 'chat.send', { text, busyMode });
      await send('First instruction');
      await firstStarted.promise;
      const fallback = await send('Queue after the missed steer', 'steer');
      const priority = await send('Priority instruction', 'interrupt');
      assert.deepEqual([fallback.deliveryMode, priority.deliveryMode], ['not-sent', interruptFails ? 'queued' : 'interrupted']);
      assert.deepEqual(savedAtInterrupt, priority.message);
      assert.ok(questions.mock.calls.some(row => row.arguments[0] === 'turn_interrupted'));
      firstFinished.resolve({ accepted: true, complete: false });
      assert.equal((await nextStarted.promise).messageId, priority.message.id);
      assert.equal((await drained.promise).messageId, fallback.message.id);
    });
}

test('workspace proxies pin Library and allow Echoes to manage independent workspaces', async t => {
  const base = await mkdtemp(join(tmpdir(), 'workspace-proxies-'));
  const calls: Array<{ method: string; params: Document; pluginId?: string }> = [];
  const summary = { workspaceId: 'project', totalBytes: 40, totalBytesPartial: false, ownership: 'managed',
    recommendedReclaimBytes: 10, hikooManagedReclaimBytes: 10, groupCompleted: true, archived: true };
  const volumeRoot = join(base, 'external');
  const sourcePath = join(volumeRoot, 'project'), storageParentDir = join(base, 'managed');
  const suggestedStorageParentDir = join(volumeRoot, 'hikoo-workspaces');
  const targetInput = { paths: [sourcePath], mode: 'isolated-copy', storageParentDir } satisfies WorkspaceInspectTargetsInput;
  const inspection: WorkspaceInspectTargetsResult = {
    normalizedTargets: [{ sourcePath, suggestedName: 'project', isGitRepo: true, relation: 'standalone', crossVolume: true }],
    warnings: [], errors: [],
    crossVolume: {
      storageParentDir, suggestedStorageParentDir, crossVolumeSourcePaths: [sourcePath], multipleSourceVolumes: false,
      volumes: [{ volumeRoot, suggestedStorageParentDir, sourcePaths: [sourcePath], matchesStorage: false }],
    },
  };
  const host = fixtureHost(async (method, params, capability, pluginId) => {
    if (capability !== 'workspaces') return [];
    calls.push({ method, params, pluginId });
    if (method === 'workspaces.cleanup.inspect') return { ...summary, categories: [] };
    if (method === 'workspaces.inspectTargets') return inspection;
    if (method === 'workspaces.create') {
      const id = String(params.id), rootPath = join(base, id);
      await mkdir(rootPath);
      return { ...await createWorkspace(base, { id, rootPath, name: String(params.name), repos: [], ownership: 'managed' }), rootPath };
    }
    return params;
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(base, host));
  const params = { workspaceId: 'project', paths: ['draft.md'], confirmDirtyGit: true, confirmToken: 'current' };
  await assert.rejects(rpc('workspaceFiles.trash', params, { callerKind: 'plugin', callerId: 'example.other' }), forbidden);
  assert.equal(calls.length, 0);
  assert.deepEqual(await rpc('workspaceFiles.trash', params), params);
  assert.deepEqual(await rpc('workspaces.inspectTargets', targetInput), inspection);
  assert.deepEqual(calls.at(-1)?.params, targetInput);
  assert.deepEqual(await rpc('workspaceFiles.cleanupSummary', { workspaceId: 'project' }), summary);
  assert.deepEqual(calls.map(call => [call.method, call.pluginId]), [
    ['workspaces.files.trash', 'hikoo.library-of-ai'], ['workspaces.inspectTargets', 'hikoo.library-of-ai'],
    ['workspaces.cleanup.inspect', 'hikoo.library-of-ai'],
  ]);
  const workspace = { name: 'Target project', targets: [{ sourcePath: join(base, 'target'), targetName: 'target' }],
    targetMode: 'isolated-copy', storageParentDir: join(base, 'managed') };
  const echoes = { callerKind: 'plugin', callerId: 'hikoo.echoes-of-ai' } as const;
  assert.deepEqual(await rpc('workspaces.inspectTargets', targetInput, echoes), inspection);
  await rpc('workspaces.quickCreate', { ...workspace, id: 'quick' }, echoes);
  const { workspaceId } = await rpc<{ workspaceId: string }>('groups.create', { workspace: { ...workspace, id: 'group' }, group });
  assert.ok(await readGroup(join(base, workspaceId)));
  for (const [call, id] of calls.slice(-2).map((call, index) => [call, ['quick', 'group'][index]] as const)) {
    assert.deepEqual(call, { method: 'workspaces.create', pluginId: 'hikoo.library-of-ai', params: { ...workspace, id, repos: [] } });
  }
  const archive = (id: string, archived: boolean) =>
    rpc<{ archived: boolean }>('workspaces.setArchived', { workspaceId: id, archived }, echoes);
  assert.equal((await archive('quick', true)).archived, true);
  assert.equal((await archive('quick', false)).archived, false);
  await assert.rejects(archive(workspaceId, true), {
    code: 'FAILED_PRECONDITION', details: { code: 'WORKSPACE_BOUND_TO_GROUP', workspaceId },
  });
});

test('secretary catalog ignores user messages, silent patrols and system notices', async t => {
  const f = await fixture(t, { writer: {} });
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'writer', logger);
  const append = (entry: SecretaryChatEntry) => item.withWriteLock(() => item.appendChat(entry));
  await append({ role: 'user', text: 'A question' });
  const before = await writerSummary(f);
  assert.equal(Object.hasOwn(before, 'lastCompletedSeq'), false);
  assert.equal(Object.hasOwn(before, 'lastCompletedAt'), false);

  const reply = await append({ role: 'secretary', kind: 'chat', text: 'A reply' });
  const notes: SecretaryChatEntry['kind'][] = [
    'patrol', 'quota-alert', 'action-result', 'escalation', 'group-reply', 'team-plan', 'recovery', 'channel-delivery-failed', undefined,
  ];
  for (const kind of notes) await append({ role: 'system', kind, text: 'A system notice' });
  await append({ role: 'user', text: 'Question still pending' });
  const after = await writerSummary(f);
  assert.deepEqual([after.lastCompletedSeq, after.lastCompletedAt], [reply.seq, reply.ts]);
});

test('secretary chat pages skip the unfinished final JSONL row', async t => {
  const f = await fixture(t, { writer: {} });
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'writer', logger);
  const [older, latest] = await item.withWriteLock(async () => [
    await item.appendChat({ role: 'user', text: 'First complete row' }),
    await item.appendChat({ role: 'secretary', text: 'Complete row with quoted "seq": 999' }),
  ]);
  await appendFile(join(item.dir, 'chat.jsonl'), '{"seq":3,"text":"Still writing');
  assert.deepEqual(await item.readChatPage(1, Infinity), { chat: [latest], hasMore: true });
  assert.deepEqual(await item.readChatPage(1, latest.seq), { chat: [older], hasMore: false });
});

test('secretary chat lookups skip an unfinished tail and stop at the matching row or time boundary', async t => {
  const home = await mkdtemp(join(tmpdir(), 'chat-lookups-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const item = new SecretaryItemStore(new SecretaryStore(home), 'writer', logger);
  await mkdir(item.dir, { recursive: true });
  const ts = '2026-12-01T00:01:00.000Z', since = Date.parse(ts);
  const plan = { id: 'plan', seq: 2, ts, role: 'system', kind: 'team-plan', text: 'Proposal' };
  const alert = { id: 'alert', seq: 3, ts, role: 'system', kind: 'quota-alert', text: 'Low balance',
    quotaAlert: { scope: 'harness', scopeId: 'test-cli', level: 'low', windowKey: 'balance' } };
  const message = { id: 'message', seq: 4, ts, role: 'user', text: 'Regular chat' };
  await writeFile(join(item.dir, 'chat.jsonl'), [
    '{"id":"plan","ts":"2026-12-01T00:00:00.000Z","kind":"quota-alert","text":',
    JSON.stringify(plan), JSON.stringify(alert), JSON.stringify(message), '{"id":"plan","ts":"' + ts + '","kind":"quota-alert","text":',
  ].join('\n'));

  assert.deepEqual(await item.findChatMessage('plan'), plan);
  assert.equal(await item.hasQuotaAlertSince(0, row => row.level === 'low'), true);
  assert.equal(await item.hasQuotaAlertSince(since, row => row.level === 'low'), true);
  assert.equal(await item.hasQuotaAlertSince(since, row => row.level === 'exhausted'), false);
});

test('saving legacy approvals compacts decided drafts and preserves pending drafts and caller data', async t => {
  const home = await mkdtemp(join(tmpdir(), 'approval-history-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const item = new SecretaryItemStore(new SecretaryStore(home), 'writer', logger);
  const file = join(item.dir, 'approvals.json');
  const body = 'Historical draft text. '.repeat(4_096);
  const summary = { summary: 'Saved project', note: 'Reviewed', workspaceId: 'main', startedMembers: ['lead'] };
  const draft = { domain: 'groupOperations', action: 'groups.create', level: 'high', hasEphemeralSecret: true } as const;
  const decided = { id: 'decided', kind: 'governed-action', status: 'approved', createdAt: '2026-12-01T00:00:00.000Z',
    workspaceId: 'main', groupName: 'Project', decidedAt: '2026-12-01T00:01:00.000Z' } as const;
  const legacy: SecretaryApproval = { ...decided, text: body,
    createGroup: { group: { ...group, rules: body }, startMode: 'none' },
    teamPlan: { proposedBy: 'lead', proposedByName: 'Lead', members: group.members },
    progressPatch: { summary: body }, governedAction: { ...draft, params: { rules: body }, paramsPreview: body },
    result: { ...summary, data: { body } },
  };
  const pending: SecretaryApproval = { id: 'pending', kind: 'progress-update', status: 'pending', createdAt: decided.createdAt,
    workspaceId: 'main', groupName: 'Project', progressPatch: { summary: body }, text: 'Draft explanation' };
  const message: SecretaryApproval = { ...decided, id: 'message', kind: 'group-message', text: 'Keep the user-visible message', mentions: ['lead'] };
  await writeJsonAtomic(file, [legacy, pending, message]);

  const approvals = await item.readApprovals();
  assert.deepEqual(approvals, [legacy, pending, message]);
  await item.saveApprovals(approvals);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [{ ...decided, governedAction: draft, result: summary }, pending, message]);
  assert.deepEqual(approvals[0], legacy);
});

test('secretary home reads the saved profile while a config write is blocked', async t => {
  const f = await fixture(t, { writer: {} });
  const entered = deferred(), release = deferred(), saveConfig = SecretaryStore.prototype.saveConfig;
  t.mock.method(SecretaryStore.prototype, 'saveConfig', async function (this: SecretaryStore, ...args: Parameters<typeof saveConfig>) {
    entered.resolve();
    await release.promise;
    await saveConfig.apply(this, args);
  }, { times: 1 });
  const writing = f.secretary('writer', 'configure', { name: 'Updated' });
  await entered.promise;
  let savedName: string | undefined;
  const reading = f.state('writer').then(state => { savedName = state.config.name; });
  try {
    await until(() => savedName !== undefined);
    assert.equal(savedName, 'writer');
  } finally {
    release.resolve();
    await Promise.all([writing, reading]);
  }
  assert.equal((await f.state('writer')).config.name, 'Updated');
});

test('secretary.get keeps the full home response and reads only chat on older pages', async t => {
  const f = await fixture(t, { writer: {} });
  await f.bind('writer', 'main');
  const { session } = await f.start('writer');
  const command = { name: 'fixture-command', dispatch: 'prompt' };
  f.emit(session.sessionId, { type: 'commands', commands: [command] });
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'writer', logger);
  const [older, newer] = await item.withWriteLock(async () => [
    await item.appendChat({ role: 'user', text: 'Earlier message' }),
    await item.appendChat({ role: 'user', text: 'Current message' }),
  ]);
  f.calls.length = 0;
  const home = await f.state('writer');
  assert.deepEqual([home.config.id, home.managedGroupIds, home.approvals, home.chat], ['writer', ['main'], [], [older, newer]]);
  assert.deepEqual(home.quotaScope, { scope: 'harness', id: 'test-cli' });
  assert.deepEqual(home.nativeCommands?.dynamicCommands, [command]);
  assert.equal(Object.hasOwn(home.session, 'availableCommands'), false);
  assert.equal(f.called('harness.status').length, 0);

  f.calls.length = 0;
  type Page = Awaited<ReturnType<Secretary['getPage']>>;
  assert.deepEqual(await f.secretary<Page>('writer', 'get', { beforeSeq: newer.seq, limit: 1 }), {
    chat: [older], hasMore: false, oldestSeq: older.seq,
  });
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.secretary<Page>('missing', 'get', { beforeSeq: 1 }), { details: { code: 'SECRETARY_NOT_FOUND' } });
});

test('secretary.get returns local chat within 150 ms while each runtime probe is stalled', async t => {
  const probes = ['adapters', 'commands', 'context', 'quota', 'fallback'] as const;
  for (const probe of probes) await t.test(probe, async t => {
    const f = await fixture(t, { writer: { approvalMode: 'manual', permissions: { groupOperations: false },
      soul: 'Saved soul', memory: 'Saved memory' } });
    const home = dirname(f.dir), item = new SecretaryItemStore(new SecretaryStore(home), 'writer', logger);
    await writeResource(home, 'identity', 'worker', { name: 'Worker', harness: 'test-cli', model: 'fixture-model' });
    const reply = await item.withWriteLock(() => item.appendChat({ role: 'secretary', text: 'Latest saved reply' }));
    const quota = { scope: 'harness', scopeId: 'test-cli', state: 'ok', source: 'harness-event', checkedAt: stamp, remaining: 80 } as const;
    const localQuota = { ...quota, remaining: 75 };
    const fallbackStatus = { active: true, origin: { identity: 'replacement' } };
    const release = deferred(), stalled = t.mock.fn(() => release.promise);
    const slowTimer = setTimeout(release.resolve, 11_000);
    const waitIf = (key: typeof probe) => key === probe ? stalled() : undefined;
    const adapter = { targetId: 'test-cli', displayName: 'Fixture engine' };
    const adapters = t.mock.method(Members.prototype, 'adapters', async () => { await waitIf('adapters'); return [adapter]; });
    const commands = SecretarySlot.prototype.nativeCommands, context = SecretaryFallback.prototype.context;
    t.mock.method(SecretarySlot.prototype, 'nativeCommands', async function (this: SecretarySlot, ...args: Parameters<typeof commands>) {
      await waitIf('commands');
      return commands.apply(this, args);
    });
    t.mock.method(SecretaryFallback.prototype, 'context', async function (this: SecretaryFallback, ...args: Parameters<typeof context>) {
      await waitIf('context');
      return context.apply(this, args);
    });
    t.mock.method(GatewayQuota.prototype, 'resolveModelBuckets', async () => { await waitIf('quota'); return ['codex']; });
    t.mock.method(GatewayQuota.prototype, 'getScopeForBuckets',
      (...[, buckets]: Parameters<GatewayQuota['getScopeForBuckets']>) => buckets ? quota : localQuota);
    t.mock.method(SecretaryFallback.prototype, 'status', async () => { await waitIf('fallback'); return fallbackStatus; });
    const changes = t.mock.method(GroupStore.prototype, 'changed');
    const notifications = () => changes.mock.calls.filter(({ arguments: [, details] }) =>
      details?.secretaryChanged && details.secretaryId === 'writer').length;

    const start = performance.now();
    const reads = Promise.all([f.state('writer'), f.state('writer')]);
    let limitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fast = await Promise.race([reads, new Promise<never>((_, reject) => {
        limitTimer = setTimeout(() => reject(new Error('Local chat did not return within 150 ms')), 150);
      })]);
      clearTimeout(limitTimer);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 150);
      t.diagnostic(`Two local responses in ${elapsed.toFixed(1)} ms with ${probe} still pending`);
      assert.equal(stalled.mock.callCount(), 1);
      for (const state of fast) {
        assert.deepEqual([state.chat, state.soul, state.memory, state.approvalMode, state.permissions.groupOperations],
          [[reply], 'Saved soul', 'Saved memory', 'manual', false]);
        assert.deepEqual([state.nativeCommands, state.fallbackStatus, state.quotaScope, state.quota, state.pendingSetup],
          [undefined, undefined, { scope: 'harness', id: 'test-cli' }, localQuota, false]);
      }
      assert.equal(notifications(), 0);
      release.resolve();
      await until(() => notifications() > 0);
      for (const state of await Promise.all([f.state('writer'), f.state('writer')])) {
        assert.deepEqual([state.nativeCommands?.displayName, state.fallbackStatus, state.quota, state.quotaBuckets],
          [adapter.displayName, fallbackStatus, quota, ['codex']]);
      }
      assert.deepEqual([adapters.mock.callCount(), notifications()], [1, 1]);
    } finally {
      clearTimeout(limitTimer);
      clearTimeout(slowTimer);
      release.resolve();
      await reads.catch(() => undefined);
    }
  });
});

test('secretary runtime metadata invalidates after configure and a fallback round trip inside its fresh window', async t => {
  const f = await fixture(t, { writer: { fallbackIdentities: ['replacement'] } });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let displayName = 'Original engine';
  t.mock.method(Members.prototype, 'adapters', async () => [{ targetId: 'test-cli', displayName }]);
  assert.equal((await f.state('writer')).nativeCommands?.displayName, 'Original engine');

  displayName = 'Reconfigured engine';
  await f.secretary('writer', 'configure', { name: 'New display name' });
  const configured = await f.state('writer');
  assert.deepEqual([configured.config.identity, configured.config.name, configured.nativeCommands?.displayName],
    ['worker', 'New display name', displayName]);

  await f.secretary('writer', 'fallback.apply', { identityId: 'replacement' });
  await f.secretary('writer', 'fallback.restore');
  displayName = 'Restored engine';
  const restored = await f.state('writer');
  assert.deepEqual([restored.config.identity, restored.config.fallbackOrigin, restored.nativeCommands?.displayName],
    ['worker', undefined, displayName]);
});

test('a fast secretary runtime probe uses its command result without rereading the registry', async t => {
  const f = await fixture(t, { writer: {} }), { session } = await f.start('writer');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const current: HarnessNativeCommand = { name: 'current-command', dispatch: 'prompt' };
  const updated: HarnessNativeCommand = { name: 'updated-command', dispatch: 'prompt' };
  f.emit(session.sessionId, { type: 'commands', commands: [current] });
  const registry = t.mock.method(SecretaryStore.prototype, 'readConfigs');
  const commands = t.mock.method(PrivateCommands.prototype, 'withStatus');
  assert.deepEqual((await f.state('writer')).nativeCommands?.dynamicCommands, [current]);
  const reads = registry.mock.callCount(), projections = commands.mock.callCount();
  t.diagnostic(`fast probe registry rereads: ${reads}; command projections: ${projections}`);
  assert.deepEqual([reads, projections], [0, 1]);

  f.emit(session.sessionId, { type: 'commands', commands: [updated] });
  assert.deepEqual((await f.state('writer')).nativeCommands?.dynamicCommands, [updated]);
  assert.deepEqual([registry.mock.callCount(), commands.mock.callCount()], [0, 2]);
});

test('bulk secretary registry saves invalidate warmed metadata immediately', async t => {
  const f = await fixture(t, { writer: {}, deputy: {} }), now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let displayName = 'Warm engine';
  t.mock.method(Members.prototype, 'adapters', async () => [{ targetId: 'test-cli', displayName }]);
  const read = async () => Promise.all(['writer', 'deputy'].map(async id => {
    const state = await f.state(id);
    return [state.isChief, state.nativeCommands?.displayName];
  }));
  assert.deepEqual(await read(), [[true, displayName], [false, displayName]]);
  displayName = 'Engine after handoff';
  await f.secretary('deputy', 'setChief');
  assert.deepEqual(await read(), [[false, displayName], [true, displayName]]);
});

test('secretary runtime probe preserves a same-binding snapshot, suppresses equal updates and can retry after its safety timeout', async t => {
  const f = await fixture(t, { writer: {} });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const commands = SecretarySlot.prototype.nativeCommands;
  let gate: ReturnType<typeof deferred<void>> | undefined, displayName = 'Original engine';
  const probes = t.mock.method(SecretarySlot.prototype, 'nativeCommands',
    async function (this: SecretarySlot, ...args: Parameters<typeof commands>) {
      const name = displayName;
      await gate?.promise;
      return { ...await commands.apply(this, args), displayName: name };
    });
  const changes = t.mock.method(GroupStore.prototype, 'changed');
  const notifications = () => changes.mock.calls.filter(({ arguments: [, details] }) => details?.secretaryChanged).length;
  const timers = t.mock.method(globalThis, 'setTimeout');
  const first = (await f.state('writer')).nativeCommands;
  assert.equal(first?.displayName, displayName);
  now += 1_499;
  assert.deepEqual((await f.state('writer')).nativeCommands, first);
  assert.equal(probes.mock.callCount(), 1);

  const equal = gate = deferred();
  const hung = deferred();
  const watchdog = setTimeout(() => { equal.resolve(); hung.resolve(); }, 3_000);
  try {
    now += 1;
    assert.deepEqual((await f.state('writer')).nativeCommands, first);
    assert.equal(probes.mock.callCount(), 2);
    equal.resolve();
    assert.deepEqual((await f.state('writer')).nativeCommands, first);
    assert.equal(notifications(), 0);

    now += 1_500;
    gate = hung;
    displayName = 'Expired engine';
    assert.deepEqual((await f.state('writer')).nativeCommands, first);
    const deadline = timers.mock.calls.filter(call => call.arguments[1] === 15_000).at(-1);
    assert.ok(deadline);
    assert.equal(deadline.result?.hasRef(), false);
    deadline.arguments[0]();
    await setImmediate();
    gate = undefined;
    displayName = 'Current engine';
    assert.equal((await f.state('writer')).nativeCommands?.displayName, displayName);
    hung.resolve();
    assert.equal((await f.state('writer')).nativeCommands?.displayName, displayName);
    assert.deepEqual([probes.mock.callCount(), notifications()], [4, 0]);
  } finally {
    clearTimeout(watchdog);
    equal.resolve();
    hung.resolve();
  }
});

test('secretary ignores a late runtime probe after its binding changes', async t => {
  const f = await fixture(t, { writer: {} });
  const release = deferred();
  const watchdog = setTimeout(release.resolve, 3_000);
  const commands = SecretarySlot.prototype.nativeCommands;
  t.mock.method(SecretarySlot.prototype, 'nativeCommands', async function (this: SecretarySlot, ...args: Parameters<typeof commands>) {
    if (args[0].identity === 'worker') await release.promise;
    return { ...await commands.apply(this, args), displayName: args[0].identity };
  });
  const changes = t.mock.method(GroupStore.prototype, 'changed');
  try {
    assert.equal((await f.state('writer')).nativeCommands, undefined);
    await f.secretary('writer', 'configure', { identity: 'replacement' });
    const changed = changes.mock.callCount();
    assert.equal((await f.state('writer')).nativeCommands?.displayName, 'replacement');
    release.resolve();
    assert.equal((await f.state('writer')).nativeCommands?.displayName, 'replacement');
    assert.equal(changes.mock.callCount(), changed);
  } finally {
    clearTimeout(watchdog);
    release.resolve();
  }
});

test('secretary reads bypass a single background status probe and publish material changes', { timeout: 5_000 }, async t => {
  const f = await fixture(t, { writer: {} });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { session } = await f.start('writer');
  const slow = deferred<HarnessSessionStatus>();
  const command: HarnessNativeCommand = { name: 'fixture-command', dispatch: 'prompt' };
  const running: HarnessSessionStatus = { state: 'running', nativeSessionId: 'thread', availableCommands: [command],
    metrics: { contextPercent: 32 } };
  t.after(() => slow.resolve(running));
  let respond = () => slow.promise;
  const probe = t.mock.fn(() => respond()), call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    return method === 'harness.status' && params?.sessionId === session.sessionId ? probe() : call.call(this, method, params);
  });
  const changes = t.mock.method(GroupStore.prototype, 'changed');
  const notifications = () => changes.mock.calls.filter(({ arguments: [, details] }) =>
    details?.secretaryChanged && details.secretaryId === 'writer').length;

  now += 3_000;
  const [first, second, summary] = await Promise.all([f.state('writer'), f.state('writer'), writerSummary(f)]);
  assert.deepEqual([first.session.state, second.session.state, summary.state, probe.mock.callCount()], ['idle', 'idle', 'idle', 1]);
  const commandsAt = now;
  f.emit(session.sessionId, { type: 'commands', commands: [command] });
  now += 100;
  slow.resolve({ ...running, availableCommands: [{ ...command, name: 'older-command' }] });
  await setImmediate();
  const current = await f.state('writer');
  assert.deepEqual([current.session.state, current.session.metrics?.contextPercent, current.nativeCommands?.dynamicCommands,
    notifications()], ['running', 32, [command], 2]);

  now = commandsAt + 2_999;
  await f.state('writer');
  assert.equal(probe.mock.callCount(), 1);
  now += 1;
  respond = async () => ({ ...running, availableCommands: [{ ...command }] });
  await f.state('writer');
  assert.deepEqual([probe.mock.callCount(), notifications()], [2, 2]);

  const superseded = deferred<HarnessSessionStatus>();
  t.after(() => superseded.resolve(running));
  now += 3_000;
  respond = () => superseded.promise;
  await f.state('writer');
  f.emit(session.sessionId, { type: 'turn-failed', messageId: 'ended', error: 'Fixture turn ended' });
  superseded.resolve(running);
  await setImmediate();
  assert.equal((await f.state('writer')).session.state, 'idle');

  for (const error of [timeoutError('Fixture timeout'), unavailable('Fixture deadline', { code: 'DEADLINE_EXCEEDED' })]) {
    now += 3_000;
    respond = async () => { throw error; };
    await f.state('writer');
    assert.deepEqual([(await f.state('writer')).session.state, notifications()], ['idle', 2]);
  }
  assert.equal(probe.mock.callCount(), 5);

  now += 3_000;
  respond = async () => { throw notFound('Session removed'); };
  await f.state('writer');
  assert.deepEqual([(await f.state('writer')).session.state, notifications()], ['unknown', 3]);
});

test('late control status preserves newer turn and command events', { timeout: 5_000 }, async t => {
  const f = await fixture(t, { writer: {} });
  const { session } = await f.start('writer');
  const waiting = deferred(), release = deferred<HarnessSessionStatus>(), call = Members.prototype.call;
  const command: HarnessNativeCommand = { name: 'new-command', dispatch: 'prompt' };
  const outdated: HarnessSessionStatus = { ...idle, state: 'idle', availableCommands: [{ ...command, name: 'older-command' }] };
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.status') return call.call(this, method, params);
    waiting.resolve();
    return release.promise;
  });
  const configuring = f.secretary('writer', 'configure', { name: 'Updated' });
  t.after(() => release.resolve(outdated));
  await waiting.promise;
  f.emit(session.sessionId, { type: 'turn-started', messageId: 'live-turn' });
  f.emit(session.sessionId, { type: 'commands', commands: [command] });
  release.resolve(outdated);
  assert.equal((await configuring).session.state, 'running');
  const latest = await f.state('writer');
  assert.deepEqual([latest.session.state, latest.nativeCommands?.dynamicCommands], ['running', [command]]);
});

test('secretary control timeouts are reported and TUI leaves the headless session active', async t => {
  const f = await fixture(t, { writer: {} });
  const { session } = await f.start('writer');
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    return method === 'harness.status' ? Promise.reject(timeoutError('Fixture status timeout')) : call.call(this, method, params);
  });
  const { session: control } = await f.secretary('writer', 'configure', { name: 'Updated' });
  assert.equal(control.state, 'unknown');
  assert.ok(control.reason);
  await assert.rejects(f.secretary('writer', 'enterTui', { interruptIfRunning: true }), {
    code: 'FAILED_PRECONDITION', message: control.reason,
  });
  const { session: display } = await f.state('writer');
  assert.deepEqual([display.sessionId, display.state, f.called('harness.closeSession')], [session.sessionId, 'idle', []]);
});

test('a delayed secretary home read cannot overwrite newer commands after the session stops', { timeout: 5_000 }, async t => {
  const f = await fixture(t, { writer: {} });
  const { session } = await f.start('writer');
  const previous: HarnessNativeCommand = { name: 'old-command', dispatch: 'prompt' };
  const current: HarnessNativeCommand = { name: 'new-command', dispatch: 'prompt' };
  const waiting = deferred(), release = deferred(), adapters = Members.prototype.adapters;
  t.mock.method(Members.prototype, 'adapters', async function (this: Members) {
    waiting.resolve();
    await release.promise;
    return adapters.call(this);
  }, { times: 1 });

  f.emit(session.sessionId, { type: 'commands', commands: [previous] });
  const olderRead = f.state('writer');
  t.after(() => release.resolve());
  await waiting.promise;
  try {
    f.emit(session.sessionId, { type: 'commands', commands: [current] });
    await f.secretary('writer', 'session.stop');
  } finally { release.resolve(); }
  assert.deepEqual((await olderRead).nativeCommands?.dynamicCommands, [previous]);
  const offline = (await f.state('writer')).nativeCommands;
  assert.deepEqual([offline?.dynamicCached, offline?.dynamicCommands], [true, [current]]);
});

test('incomplete binding scans leave primary and co-managed groups visible after recovery', async t => {
  const f = await fixture(t, { writer: {}, helper: {} });
  await writeGroup(f.root, { ...group, secretaryId: 'writer', coSecretaryIds: ['helper'] });
  const home = dirname(f.dir), moved = f.root + '-moved';
  const host = fixtureHost(() => ({ identities: [], issues: [] }));
  for (const scan of [
    (store: GroupStore) => store.secretaryGroupBindings('writer'),
    (store: GroupStore) => store.listGroupRows(),
    (store: GroupStore) => store.list(),
  ]) {
    const store = new GroupStore(home, host);
    await rename(f.root, moved);
    try { await scan(store); }
    finally { await rename(moved, f.root); }
    assert.deepEqual((await store.secretaryGroupBindings('writer')).managedGroupIds, ['main']);
    assert.deepEqual((await store.secretaryGroupBindings('helper')).coManagedGroupIds, ['main']);
  }

  const store = new GroupStore(home, host), registration = join(home, 'workspaces', 'main.json');
  const valid = await readFile(registration);
  await writeFile(registration, '{');
  assert.ok((await store.list()).issues.some(issue => 'file' in issue && issue.file === 'main.json'));
  await writeFile(registration, valid);
  assert.deepEqual((await store.secretaryGroupBindings('writer')).managedGroupIds, ['main']);
});

test('groups.list prewarms secretary bindings and writes and data events invalidate cached reads', async t => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>(), plugin = createAsAiHasWrittenPlugin();
  const emit = (topic: string, payload: unknown) => listeners.get(topic)?.forEach(listener => listener(payload));
  const f = await fixture(t, { writer: {}, helper: {} }, undefined, {
    ...plugin,
    activate: context => plugin.activate({ ...context, host: { ...context.host, onEvent(topic, listener) {
      if (topic !== 'opendata.changed' && topic !== 'hikoo.library-of-ai.changed') return context.host.onEvent(topic, listener);
      const handlers = listeners.get(topic) ?? new Set();
      handlers.add(listener);
      listeners.set(topic, handlers);
      return () => { handlers.delete(listener); };
    } } }),
  });
  const workspaceIds = Array.from({ length: 89 }, (_, i) => 'workspace-' + String(i + 1).padStart(2, '0'));
  await Promise.all(workspaceIds.map(id => f.workspace(id, { secretaryId: 'writer' })));
  const primary = { ...group, secretaryId: 'writer' }, secondary = { ...group, secretaryId: 'helper', coSecretaryIds: ['writer'] };
  await writeGroup(f.root, primary);
  let now = Date.now(), adapterName = 'Original engine';
  t.mock.method(Date, 'now', () => now);
  const adapters = t.mock.method(Members.prototype, 'adapters', async () => [{ targetId: 'test-cli', displayName: adapterName }]);
  await f.rpc('groups.list');
  await writeGroup(f.root, secondary);
  const adapterReads = adapters.mock.callCount();
  const snapshot = () => f.state('writer');
  const [warm, repeated] = await Promise.all([snapshot(), snapshot()]);
  assert.deepEqual([warm.managedGroupIds, repeated.coManagedGroupIds, repeated.nativeCommands?.displayName, adapters.mock.callCount()],
    [['main', ...workspaceIds], [], 'Original engine', adapterReads + 1]);

  adapterName = 'Updated engine';
  emit('opendata.changed', { kind: 'identity' });
  emit('opendata.changed', { kind: 'user-tags', resourceKind: 'workspace' });
  emit('hikoo.library-of-ai.changed', { workspaceId: 'main', filesChanged: true });
  const afterFiles = await snapshot();
  assert.deepEqual([afterFiles.managedGroupIds, afterFiles.nativeCommands?.displayName],
    [['main', ...workspaceIds], 'Updated engine']);
  emit('opendata.changed', { kind: 'workspace' });
  const updated = await snapshot();
  assert.deepEqual([updated.managedGroupIds, updated.coManagedGroupIds, updated.nativeCommands?.displayName],
    [workspaceIds, ['main'], 'Updated engine']);

  await writeGroup(f.root, primary);
  emit('hikoo.library-of-ai.changed', { workspaceId: 'main', workspaceChanged: true });
  assert.deepEqual((await snapshot()).managedGroupIds, ['main', ...workspaceIds]);
  await f.rpc('groups.update', { workspaceId: 'main', group: secondary });
  assert.deepEqual((await snapshot()).coManagedGroupIds, ['main']);

  await f.workspace('added', { secretaryId: 'writer' });
  assert.deepEqual((await snapshot()).managedGroupIds, ['added', ...workspaceIds]);
  await unlink(join(dirname(f.dir), 'workspaces', 'added.json'));
  assert.deepEqual((await snapshot()).managedGroupIds, workspaceIds);

  await writeGroup(f.root, primary);
  now += 30_000;
  assert.deepEqual((await snapshot()).managedGroupIds, ['main', ...workspaceIds]);
});

test('secretary catalog recovers the last completion from a cold legacy chat', async t => {
  const f = await fixture(t, { writer: {} });
  const path = join(f.dir, 'items', 'writer', 'chat.jsonl');
  const reply = { id: 'reply', seq: 3, ts: '2026-12-01T01:00:00.000Z', role: 'secretary', text: 'Older completed reply' };
  const rows = [reply, { id: 'user', seq: 4, ts: '2026-12-01T01:01:00.000Z', role: 'user', text: 'Still waiting' },
    { id: 'binding', seq: 5, ts: '2026-12-01T01:02:00.000Z', role: 'system', text: 'Session binding changed' }];
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(row => JSON.stringify(row) + '\n').join(''));
  await f.reload();
  const summary = await writerSummary(f);
  assert.deepEqual([summary.lastCompletedSeq, summary.lastCompletedAt], [reply.seq, reply.ts]);
});

test('secretary refuses dispatch-only bindings and can disable existing bindings', async t => {
  const f = await fixture(t, { legacy: {} });
  t.mock.method(Members.prototype, 'adapters', async () => [
    { targetId: 'test-cli', capabilities: { dispatchOnly: true } },
  ]);
  const denied = { code: 'NOT_SUPPORTED', details: { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId: 'test-cli' } };
  await assert.rejects(f.rpc('secretary.create', { identity: 'worker' }), denied);
  await assert.rejects(f.secretary('legacy', 'chat.send', { text: 'blocked' }), denied);
  await f.secretary('legacy', 'configure', { enabled: false });
  assert.equal((await f.state('legacy')).config.enabled, false);
  assert.equal(f.called('sessions.open').length, 0);
});

test('secretary fallback uses a saved native engine and skips dispatch-only backups at runtime', async t => {
  const secretaryId = 'chief', f = await fixture(t, { [secretaryId]: {} }), home = dirname(f.dir);
  for (const [id, targetId] of [['native-backup', 'native-cli'], ['dispatch-backup', 'dispatch-cli'], ['replacement', 'dispatch-cli']]) {
    await writeResource(home, 'harness', id, { specVersion: '1', id, targetId, entryPath: process.execPath });
  }
  const resources = await Promise.all([readResource(home, 'harness', 'native-backup'), readResource(home, 'harness', 'replacement'),
    readResource(home, 'identity', 'replacement')]);
  assert.deepEqual(resolveFallbackRef(resources, 'native-backup'), { harness: 'native-backup' });
  assert.deepEqual(resolveFallbackRef(resources, 'replacement'), { identity: 'replacement' });
  let dispatchOnly = true;
  t.mock.method(Members.prototype, 'adapters', async () => [
    { targetId: 'test-cli', capabilities: {} },
    { targetId: 'native-cli', capabilities: {} },
    { targetId: 'dispatch-cli', capabilities: { dispatchOnly } },
  ]);
  const fallbackIdentities = ['dispatch-backup', 'native-backup'];
  const configure = () => f.secretary(secretaryId, 'configure', { fallbackIdentities });
  await assert.rejects(configure(), { code: 'NOT_SUPPORTED', details: { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId: 'dispatch-cli' } });
  dispatchOnly = false;
  assert.deepEqual((await configure()).config.fallbackIdentities, fallbackIdentities);
  await f.start(secretaryId);
  dispatchOnly = true;
  await assert.rejects(f.secretary(secretaryId, 'fallback.apply', { identityId: 'dispatch-backup' }),
    { details: { code: 'FALLBACK_RECOMMENDATION_CHANGED', secretaryId } });
  await f.secretary(secretaryId, 'fallback.apply');
  const { config } = await f.state(secretaryId);
  assert.deepEqual([config.identity, config.harness, config.fallbackOrigin], [undefined, 'native-backup', { identity: 'worker' }]);
  assert.equal(f.called('sessions.open').at(-1)?.harness, 'native-backup');
});

test('secretary native candidates paginate the saved engine and exclude another secretary’s binding', async t => {
  const f = await fixture(t, { first: {}, second: {} });
  await f.secretary('second', 'session.attach', { nativeSessionId: 'thread', cwd: f.root });
  const items = ['thread', 'latest', 'older'].map(nativeSessionId => ({ nativeSessionId, targetId: 'test-cli' }));
  const call = Members.prototype.call;
  let available = true;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'sessions.nativeCandidates') return call.call(this, method, params);
    assert.deepEqual(params, { harnessId: 'test-cli' });
    return available ? Promise.resolve({ items }) : Promise.reject(new Error('Adapter offline'));
  });
  const list = (params = {}) => f.secretary<{ items: typeof items; nextCursor?: string; status?: string }>('first', 'nativeSessions.list', params);
  const first = await list({ limit: 1 });
  assert.deepEqual(first.items, [items[1]]);
  assert.ok(first.nextCursor);
  assert.deepEqual(await list({ limit: 1, cursor: first.nextCursor }), { items: [items[2]] });
  await assert.rejects(list({ cwd: f.root }), { code: 'INVALID_ARGUMENT' });
  available = false;
  assert.deepEqual(await list(), { items: [], status: 'unavailable' });
});

test('secretary stays busy during finalization and clears busy after a failed write', async t => {
  const f = await fixture(t, { writer: {} }), observations: boolean[] = [];
  const busy = async () => (await f.rpc<{ secretaries: { busy: boolean }[] }>('secretary.list')).secretaries[0].busy;
  const save = SecretaryItemStore.prototype.savePendingTurns;
  t.mock.method(SecretaryItemStore.prototype, 'savePendingTurns', async function (this: SecretaryItemStore, turns: PersistedTurn[]) {
    if (turns.length === 0) observations.push(await busy());
    if (!turns.length && observations.length === 2) throw new Error('Fixture write failure');
    return save.call(this, turns);
  });
  for (const [index, text] of ['successful write', 'failed write'].entries()) {
    await f.secretary('writer', 'chat.send', { text }); await until(async () => observations.length > index && !await busy());
  }
  assert.deepEqual(observations, [true, true]);
});

test('secretary records and forwards delivery certainty without writing transport diagnostics', async t => {
  const failure = t.mock.method(ChannelBridge.prototype, 'onSecretaryFailure', () => {});
  const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method !== 'harness.send') return call.call(this, method, params);
    const raw = 'fixture token at /private/path TIMEOUT UNAVAILABLE Harness';
    if (params?.text === 'missed acknowledgement') return Promise.reject(timeoutError(raw));
    if (params?.text === 'rejected before sending') return Promise.reject(unavailable(raw, { code: 'NOT_SENT' }));
    if (params?.text === 'internal with delivery detail') return Promise.reject(internalError(raw, { code: 'NOT_SENT' }));
    if (params?.text === 'desktop not connected') return Promise.reject(unavailable(
      '未连接到 Antigravity 桌面端（可能尚未启动）。请打开 Antigravity Desktop 并确认 Hikoo 桥接已启用后重试。',
      { code: 'NOT_SENT' },
    ));
    return Promise.resolve({ accepted: true, complete: true, error: raw });
  });
  for (const [index, [text, outcome, copy]] of [
    ['missed acknowledgement', 'unverified', /先查看对应会话/],
    ['rejected before sending', 'not-sent', /消息没发出/],
    ['internal with delivery detail', 'not-sent', /消息没发出/],
    ['desktop not connected', 'not-sent', /消息没发出.*请打开 Antigravity Desktop 并确认 Hikoo 桥接已启用/],
    ['completed before follow-up failed', 'follow-up-failed', /已处理.*无需重发/],
  ].entries()) {
    await f.secretary('writer', 'chat.send', { text });
    await until(() => failure.mock.callCount() > index);
    assert.equal(failure.mock.calls[index].arguments[2], outcome);
    const latest = (await f.state('writer')).chat.at(-1)?.text ?? '';
    assert.match(latest, copy as RegExp);
    assert.doesNotMatch(latest, /fixture token|\/private\/path|TIMEOUT|UNAVAILABLE|Harness/);
  }
});
async function secretaryColdStartFixture(t: TestContext, ...openErrors: Error[]) {
  const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
  const open = t.mock.fn();
  const send = t.mock.fn((messageId: unknown) => ({ accepted: true, complete: true, text: `Reply to ${messageId}` }));
  t.mock.method(Members.prototype, 'call', async function(this: Members, method: string, params?: Document) {
    if (method === 'sessions.open') {
      open();
      const error = openErrors.shift();
      if (error) throw error;
    }
    if (method === 'harness.send') return send(params?.messageId);
    return call.call(this, method, params);
  });
  const enqueue = () => f.secretary<{ messageId: string }>('writer', 'chat.send', { text: 'Cold start', busyMode: 'queue' });
  const view = () => f.state('writer');
  const settled = async () => {
    await until(async () => !(await view()).session.busy);
    return view();
  };
  return { ...f, open, send, enqueue, view, settled };
}

test('T-164-2 a secretary retries the cold open and sends the queued message once', async t => {
  const f = await secretaryColdStartFixture(t, timeoutError('Fixture timeout', { code: 'ACP_INITIALIZE_TIMEOUT' }));
  const { messageId } = await f.enqueue();
  const { session, chat } = await f.settled();
  assert.deepEqual({ opens: f.open.mock.callCount(), state: session.state, reason: session.reason,
    failures: chat.filter(row => row.kind === 'turn-failed').map(row => row.text) },
  { opens: 2, state: 'idle', reason: undefined, failures: [] });
  assert.deepEqual(f.send.mock.calls.map(row => row.arguments), [[messageId]]);
  assert.equal(chat.find(row => row.replyToMessageId === messageId)?.text, `Reply to ${messageId}`);
});

test('T-164-3 a second cold open timeout reports that the secretary message was never sent', async t => {
  const f = await secretaryColdStartFixture(t, unavailable('Fixture deadline', { code: 'DEADLINE_EXCEEDED' }),
    timeoutError('Fixture timeout', { code: 'ACP_SESSION_OPEN_TIMEOUT' }));
  await f.enqueue();
  const { session, chat } = await f.settled();
  const reason = 'AI 引擎启动或响应超时，请稍后重试';
  assert.deepEqual({ opens: f.open.mock.callCount(), sends: f.send.mock.callCount(), state: session.state, reason: session.reason,
    failures: chat.filter(row => row.kind === 'turn-failed').map(row => row.text) },
  { opens: 2, sends: 0, state: 'error', reason, failures: [`消息没发出，${reason}。`] });
});

test('T-164-4 secretary cancellation and stop during backoff prevent a second cold open', async t => {
  for (const action of ['cancel', 'stop'] as const) {
    await t.test(action, async t => {
      const f = await secretaryColdStartFixture(t, timeoutError('Fixture timeout'));
      const slot = SecretarySlot.prototype as unknown as { open: SecretarySlot['open'] };
      const turns = SecretaryTurns.prototype as unknown as { dispatch: SecretaryTurns['dispatch']; finish: SecretaryTurns['finish'] };
      const open = t.mock.method(slot, 'open'), dispatch = t.mock.method(turns, 'dispatch'), finish = t.mock.method(turns, 'finish');
      const { messageId } = await f.enqueue();
      await until(() => open.mock.callCount() > 0);
      const firstOpen = open.mock.calls[0].result;
      assert.ok(firstOpen);
      await assert.rejects(firstOpen, { code: 'TIMEOUT' });
      await setImmediate();
      assert.equal(finish.mock.callCount(), 0, 'the first timeout must leave the turn waiting for retry');

      if (action === 'stop') await f.secretary('writer', 'session.stop');
      else await f.rpc('secretary.chat.cancelQueued', { id: 'writer', messageId });

      const dispatched = dispatch.mock.calls[0].result;
      assert.ok(dispatched);
      let dispatchDone = false;
      await Promise.all([dispatched.then(() => { dispatchDone = true; }), until(() => dispatchDone)]);
      const { session, chat, queuedTurns } = await f.view();
      assert.equal(f.open.mock.callCount(), 1);
      assert.equal(f.send.mock.callCount(), 0);
      assert.equal(chat.some(row => row.kind === 'turn-failed'), false);
      assert.deepEqual(queuedTurns, []);
      if (action === 'stop') assert.equal(session.state, 'stopped');
    });
  }
});

test('M7 an adapter probe timeout on a live secretary leaves a healthy session and fails the turn once', async t => {
  const f = await fixture(t, { writer: {} });
  const { session: active } = await f.start('writer');
  assert.equal(active.state, 'idle');
  const slots = SecretarySlot.prototype as unknown as { open: SecretarySlot['open'] };
  const originalOpen = slots.open;
  let opening = false;
  const open = t.mock.method(slots, 'open', async function(this: SecretarySlot, ...args: Parameters<typeof originalOpen>) {
    opening = true;
    try { return await originalOpen.apply(this, args); }
    finally { opening = false; }
  });
  const call = Members.prototype.call, interactive = Members.prototype.requireInteractiveHarness;
  let checkingInteractive = false, timedOut = false;
  t.mock.method(Members.prototype, 'requireInteractiveHarness', async function(this: Members, ...args: Parameters<typeof interactive>) {
    checkingInteractive = true;
    try { return await interactive.apply(this, args); }
    finally { checkingInteractive = false; }
  });
  t.mock.method(Members.prototype, 'call', async function(this: Members, method: string, params?: Document) {
    if (method === 'harness.listAdapters' && opening && checkingInteractive && !timedOut) {
      timedOut = true;
      throw timeoutError('Adapter probe timed out');
    }
    return call.call(this, method, params);
  });

  await f.secretary('writer', 'chat.send', { text: 'Send on the existing session', busyMode: 'queue' });
  await until(async () => !(await f.state('writer')).session.busy);
  const { session, chat } = await f.state('writer');
  const slot = open.mock.calls[0].this as SecretarySlot;
  assert.equal(timedOut, true);
  assert.deepEqual({ openCalls: open.mock.callCount(), startupCalls: f.called('sessions.open').length, sends: f.called('harness.send').length,
    state: session.state, sessionId: session.sessionId, staleProblem: slot['problem']?.state, reported: slot['sessionProblemReported'],
    failures: chat.filter(row => row.kind === 'turn-failed').length },
  { openCalls: 1, startupCalls: 1, sends: 0, state: 'idle', sessionId: active.sessionId, staleProblem: undefined, reported: false, failures: 1 });
  assert.equal(f.called('notifications.upsert').some(row => row.dedupKey === 'system:written:session:secretary:writer'), false);
});

test('B-1 a restored sent turn settles an open timeout without reopening or sending again', async t => {
  const sessionInfo = t.mock.method(SecretarySlot.prototype, 'sessionInfoSnapshot');
  // The second rejection keeps the regression finite if the restored head is dispatched again.
  const f = await secretaryColdStartFixture(t, timeoutError('Cold open timed out'), unavailable('Unexpected second open'));
  const { config } = await f.view();
  const slot = sessionInfo.mock.calls.at(-1)?.this as SecretarySlot;
  await mkdir(slot.item.dir, { recursive: true });
  const row = await slot.item.appendChat({ role: 'user', kind: 'chat', text: 'Already dispatched' });
  await slot.item.savePendingTurns([{ messageId: row.id, chatSeq: row.seq, prompt: row.text, sent: true }]);
  slot.syncFallbackPause({ ...config, fallbackRun: { stopped: true, tried: [] } });
  await slot['turns'].restoreQueued(slot['sessionEpoch']);
  assert.equal(f.open.mock.callCount(), 0);
  await slot.approvalSettled();
  const { chat } = await f.settled();
  assert.deepEqual({ opens: f.open.mock.callCount(), sends: f.send.mock.callCount(), pending: await slot.item.readPendingTurns(),
    failures: chat.filter(entry => entry.kind === 'turn-failed').map(entry => entry.text) },
  { opens: 1, sends: 0, pending: [], failures: [deliveryUnverifiedMessage] });
});

test('a secretary declining idle takeover leaves one visible notice and can take over later', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const prepare = t.mock.method(SecretarySlot.prototype, 'prepareEscalation');
  const workspaceId = 'main', secretaryId = 'chief';
  const f = await fixture(t, { [secretaryId]: { autoEscalateIdle: false, approvalMode: 'auto-all' } });
  await f.bind(secretaryId, workspaceId);
  await f.start(secretaryId);
  const messageId = 'release-review', eventPath = workspacePaths(f.root).events, ts = new Date().toISOString();
  await appendEvent(eventPath, { id: messageId, seq: 1, ts, type: 'message', from: 'secretary', text: 'Review the pending release',
    mentions: ['lead'], rootUserMessageId: messageId, xSecretary: { id: secretaryId, name: 'Chief' } });
  await appendEvent(eventPath, { id: 'pending-delivery', seq: 2, ts, type: 'delivery', messageId, to: 'lead', auto: false, status: 'queued' });
  const page = async () => (await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId })).events;
  assert.equal(deliveries(await page()).get(pair(messageId, 'lead'))?.status, 'queued');

  t.mock.timers.tick(180_001);
  await until(() => prepare.mock.callCount() > 0);
  assert.deepEqual(await prepare.mock.calls[0].result, { accepted: false });
  await until(async () => (await page()).some(idleWatchNotice));
  t.mock.timers.tick(15_000);
  await until(() => prepare.mock.callCount() > 1);
  assert.deepEqual(await prepare.mock.calls[1].result, { accepted: false });
  assert.equal(f.called('harness.send').length, 0);

  await f.secretary(secretaryId, 'configure', { autoEscalateIdle: true });
  t.mock.timers.tick(15_000);
  await until(async () => (await f.state(secretaryId)).chat.some(row => row.kind === 'escalation'));
  const events = await page();
  const notices = events.filter((row): row is Message => row.type === 'message' && row.from === 'system');
  assert.deepEqual(notices.map(row => row.mentions), [[]]);
  assert.match(notices[0].text, /成员投递滞留.*1 条待投递/);
  assert.deepEqual(events.flatMap(row => row.type === 'delivery' ? [[row.messageId, row.to, row.status]] : []),
    [[messageId, 'lead', 'queued']]);
});
test('secretary patrol checks only the current primary and clears its timer', async t => {
  const original = setInterval, check = t.mock.method(Secretary.prototype, 'runPatrolCheck'), clear = t.mock.method(globalThis, 'clearInterval');
  let tick: (() => void) | undefined, timer: NodeJS.Timeout | undefined;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => {
    const handle = original(fn, ms);
    if (ms === 60_000) { tick = fn; timer = handle; }
    return handle;
  });
  const f = await fixture(t, { patroller: { patrolIntervalMinutes: 1 }, deputy: { patrolIntervalMinutes: 2 } });
  const legacyRoot = await f.workspace('old-progress', { secretaryId: 'patroller' });
  await f.workspace('old-lifecycle', { secretaryId: 'patroller' }); await f.rpc('groups.setLifecycle', { workspaceId: 'old-lifecycle', lifecycle: 'completed' });
  const bind = (secretaryId: string, coSecretaryIds: string[]) => f.rpc('groups.update', { workspaceId: 'main', group: { ...group, secretaryId, coSecretaryIds } });
  await bind('patroller', ['deputy']);
  const progress = (workspaceId: string, data: Document) => f.rpc('progress.set', { workspaceId, progress: { title: 'Progress', ...data } });
  for (const workspaceId of ['old-progress', 'main']) {
    await progress(workspaceId, { status: 'completed' }); tick!();
    assert.deepEqual([await check.mock.calls.at(-1)?.result, f.called('harness.send').length], [false, 0]);
  }
  await progress('main', { status: 'in_progress', summary: 'Work in progress' });
  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'active' });
  tick!();
  assert.deepEqual([await check.mock.calls.at(-1)?.result, f.called('harness.send').length], [false, 0]);
  let patrolQuestion: Document | undefined;
  const send = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function(this: Members, method: string, params?: Document) {
    if (method === 'harness.send' && !patrolQuestion) {
      const { session } = await f.state('patroller');
      patrolQuestion = await f.tool<Document>(session.recordId!, 'ask_user', {
        questions: [{ question: 'Follow up?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      });
    }
    return send.call(this, method, params);
  });
  const blocked = ['堵'.repeat(159) + '甲', '卡'.repeat(159) + '乙'];
  await progress('main', { status: 'blocked', steps: blocked.map((title, i) => ({ id: `block-${i}`, title, status: 'blocked' })) });
  const { id } = await f.rpc<{ id: string }>('members.start', { workspaceId: 'main', memberId: 'lead' });
  f.live.get(id)!.status = { ...idle, state: 'error' };
  assert.equal(quotaBucketLabel('other'), '其他');
  const getScope = GatewayQuota.prototype.getScope;
  t.mock.method(GatewayQuota.prototype, 'getScope', function (this: GatewayQuota, scope?: Parameters<typeof getScope>[0]) {
    if (scope?.scope === 'harness' && scope.id === 'test-cli') return {
      scope: 'harness', scopeId: scope.id, bucket: 'gemini', state: 'exhausted', source: 'harness-event', checkedAt: new Date().toISOString(),
    };
    return getScope.call(this, scope);
  });
  await writeFile(join(workspacePaths(legacyRoot).hikoo, 'progress.json'), '{');
  await f.rpc('groups.setLifecycle', { workspaceId: 'old-progress', lifecycle: 'active' });
  tick!(); assert.equal(await check.mock.calls.at(-1)?.result, true);
  await until(async () => f.called('harness.send').length === 1 && !(await f.state('patroller')).session.busy);
  assert.deepEqual([patrolQuestion?.status, patrolQuestion?.reason], ['unavailable', 'background_turn']);
  assert.deepEqual(await f.rpc('askUser.list', { scope: 'secretary:patroller' }), { items: [] });
  const alert = String(f.called('harness.send').at(-1)?.text), { error } = await readProgress(legacyRoot);
  const row = (await f.state('patroller')).chat.find(entry => entry.kind === 'patrol');
  assert.match(alert, /^\[巡检 mode=manual\] 深查用 read_group_context/u);
  assert.doesNotMatch(alert, /old-lifecycle/u);
  assert.deepEqual([row?.role, row?.text], ['system', '定时巡检 · 2 组异常/阻塞']);
  assert.ok(blocked.every(title => alert.includes(title)) && alert.includes('lead st=error') && error && alert.includes(error));
  assert.match(alert, /lead Gemini 额度 balance 已耗尽/);
  const service = check.mock.calls.at(-1)!.this as Secretary;
  assert.equal(await service.runPatrolCheck('deputy'), false);
  await until(async () => !(await f.state('patroller')).session.busy);
  await progress('main', { summary: 'Changed before binding check' });
  const enqueue = SecretarySlot.prototype.enqueuePatrol;
  t.mock.method(SecretarySlot.prototype, 'enqueuePatrol', async function (this: SecretarySlot, ...args: Parameters<typeof enqueue>) {
    await bind('deputy', ['patroller']);
    return enqueue.apply(this, args);
  }, { times: 1 });
  assert.equal(await service.runPatrolCheck('patroller'), false);
  await f.secretary('patroller', 'configure', { patrolIntervalMinutes: null }); assert.ok(clear.mock.calls.some(row => row.arguments[0] === timer));
});

test('secretary patrol reports idle alerts and wakes again when a low quota is exhausted', async t => {
  const f = await fixture(t, { watch: {} }), workspaceId = 'main';
  const configuring = t.mock.method(Secretary.prototype, 'configure');
  await f.secretary('watch', 'configure', { patrolIntervalMinutes: 1 });
  const service = configuring.mock.calls[0].this as Secretary;
  await f.bind('watch', workspaceId);
  await f.rpc('members.start', { workspaceId, memberId: 'lead' });
  const scan = () => service.runPatrolCheck('watch');
  assert.equal(await scan(), false);

  let idleAlert = true;
  t.mock.method(IdleWatcher.prototype, 'alerts', async () => idleAlert ? [{
    workspaceId, groupName: 'Project', escalatedId: 'cycle', idleSinceMs: 0, escalatedAt: 300_000,
    escalateMinutes: 5, summary: '等待负责人确认',
  }] : []);
  assert.equal(await scan(), true);
  await until(async () => f.called('harness.send').length === 1 && !(await f.state('watch')).session.busy);
  assert.match(String(f.called('harness.send')[0].text), /空闲告警（5 分钟） 等待负责人确认/);

  idleAlert = false;
  let quotaState: 'low' | 'exhausted' = 'low';
  t.mock.method(GatewayQuota.prototype, 'getScope', () => ({
    scope: 'harness', scopeId: 'test-cli', state: quotaState, source: 'harness-event', checkedAt: new Date().toISOString(),
  }));
  assert.equal(await scan(), true);
  await until(async () => f.called('harness.send').length === 2 && !(await f.state('watch')).session.busy);
  assert.match(String(f.called('harness.send')[1].text), /lead 额度 balance 余额偏低/);
  const store = service['store'];
  await store.append(await store.snapshot(workspaceId), {
    type: 'message', from: 'lead', text: 'Ordinary group update', mentions: [], rootUserMessageId: 'ordinary',
  }, 'ordinary');
  assert.equal(await scan(), false);
  quotaState = 'exhausted';
  assert.equal(await scan(), true);
  await until(async () => f.called('harness.send').length === 3 && !(await f.state('watch')).session.busy);
  assert.match(String(f.called('harness.send')[2].text), /lead 额度 balance 已耗尽/);
  assert.equal(await scan(), false);
});

test('secretary patrol reports only the latest unresolved delivery receipts', async t => {
  const f = await fixture(t, { watch: {} }), workspaceId = 'main';
  const configuring = t.mock.method(Secretary.prototype, 'configure');
  await f.secretary('watch', 'configure', { patrolIntervalMinutes: 1 });
  const service = configuring.mock.calls[0].this as Secretary;
  const store = service['store'], delivery = service['chat'].delivery;
  await f.bind('watch', workspaceId);
  const work = await store.append(await store.snapshot(workspaceId), {
    type: 'message', from: 'user', text: 'Work to deliver', mentions: ['lead'], rootUserMessageId: 'work',
  }, 'work');
  const receipt = async (status: 'unverified' | 'failed' | 'delivered', reason: string) => store.append(await store.snapshot(workspaceId), {
    type: 'delivery', messageId: work.id, to: 'lead', auto: false, status, reason,
  });
  const scan = () => service.runPatrolCheck('watch');
  await receipt('unverified', 'SENDING');
  const key = delivery.members.key(workspaceId, 'lead');
  delivery.sending.add(key);
  assert.equal(await scan(), false);
  delivery.sending.delete(key);
  await receipt('unverified', 'Delivery was not confirmed');
  assert.equal(await scan(), true);
  await until(async () => f.called('harness.send').length === 1 && !(await f.state('watch')).session.busy);
  assert.match(String(f.called('harness.send')[0].text), new RegExp(`lead #${work.seq} 投递待核实：Delivery was not confirmed`));
  assert.equal(await scan(), false);

  await receipt('failed', 'Adapter refused the message');
  assert.equal(await scan(), true);
  await until(async () => f.called('harness.send').length === 2 && !(await f.state('watch')).session.busy);
  assert.match(String(f.called('harness.send')[1].text), new RegExp(`lead #${work.seq} 投递失败：Adapter refused the message`));
  assert.doesNotMatch(String(f.called('harness.send')[1].text), /Delivery was not confirmed/);
  await receipt('delivered', 'MEMBER_CONFIRMED');
  assert.equal(await scan(), false);
});
test('completed project closes after the last stop and leaves historical deliveries undisturbed', async t => {
  const f = await fixture(t, { watch: { patrolIntervalMinutes: 1 } });
  const workspaceId = 'main';
  const groups = await f.workspace('legacy', { secretaryId: 'watch' });
  await writeProgressPatch(groups, { title: 'Legacy completed project', status: 'completed' }, 'user');
  await f.rpc('groups.update', { workspaceId, group: { ...group, secretaryId: 'watch',
    members: [...group.members, { ...group.members[0], id: 'helper', name: 'Helper' }] } });
  const check = t.mock.method(Secretary.prototype, 'runPatrolCheck');
  const interval = setInterval;
  let tick!: () => void;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => {
    if (ms === 60_000) tick = fn;
    return interval(fn, ms);
  });
  await f.secretary('watch', 'configure', { patrolIntervalMinutes: 1 });
  const messageId = 'undelivered-work', eventPath = workspacePaths(f.root).events;
  await appendEvent(eventPath, { id: messageId, seq: 1, ts: stamp, type: 'message', from: 'user', text: 'Undelivered work',
    mentions: ['helper'], rootUserMessageId: messageId });
  await appendEvent(eventPath, { id: 'pending-delivery', seq: 2, ts: stamp, type: 'delivery', messageId, to: 'helper', auto: false, status: 'queued' });
  await f.rpc('members.start', { workspaceId, memberId: 'lead' });
  const progress = { title: 'Complete project', status: 'completed' };
  const lifecycle = async (workspaceId: string) =>
    (await f.rpc<{ group: { lifecycle?: string } }>('groups.get', { workspaceId })).group.lifecycle;
  await f.rpc('progress.set', { workspaceId, progress });
  assert.notEqual(await lifecycle(workspaceId), 'completed');
  const idleFile = join(dirname(workspacePaths(f.root).events), 'idle-watch.json');
  await writeJsonAtomic(idleFile, { stalled: { helper: { sinceMs: 1, highestQueuedSeq: 1 } } });
  await f.rpc('members.stopAll', { workspaceId });
  await f.rpc('progress.set', { workspaceId, progress });
  tick();
  assert.equal(await check.mock.calls.at(-1)!.result, false);
  assert.deepEqual(await Promise.all([lifecycle(workspaceId), lifecycle('legacy')]), ['completed', 'completed']);
  const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
  assert.equal(deliveries(events).get(pair(messageId, 'helper'))?.status, 'queued');
  assert.equal(events.filter(row => row.type === 'message' && String(row.text).includes('项目组已自动收口')).length, 1);
  assert.equal(events.some(idleWatchNotice), false);
  assert.equal(JSON.parse(await readFile(idleFile, 'utf8')), null);
  assert.equal(f.called('harness.send').length, 0);
});
test('a refused delivery stays visible without closing a completed project with an online member', async t => {
  const check = t.mock.method(Secretary.prototype, 'runPatrolCheck'), interval = setInterval;
  let tick!: () => void;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => {
    if (ms === 60_000) tick = fn;
    return interval(fn, ms);
  });
  const f = await fixture(t, { watch: { patrolIntervalMinutes: 1 } }), workspaceId = 'main';
  await f.bind('watch', workspaceId);
  const member = { workspaceId, memberId: 'lead' };
  const { id: sessionId } = await f.rpc<{ id: string }>('members.start', member);
  const failure = 'Adapter refused this delivery';
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send' && params.sessionId === sessionId) return Promise.resolve({ accepted: false, error: failure });
    return call.call(this, method, params);
  });
  const { messageId } = await f.rpc<{ messageId: string }>('chat.send', { workspaceId, text: 'Deliver this', mentions: ['lead'] });
  const events = async () => (await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId })).events;
  await until(async () => deliveries(await events()).get(pair(messageId, 'lead'))?.status === 'failed');
  await f.rpc('groups.list');
  await f.rpc('progress.set', { workspaceId, progress: { title: 'Work completed', status: 'completed' } });
  const lifecycle = async () => (await f.rpc<{ group: { lifecycle?: string } }>('groups.get', { workspaceId })).group.lifecycle ?? 'active';
  assert.equal(await lifecycle(), 'active');
  assert.equal(f.live.get(sessionId)?.status.state, 'idle');
  const [memberStatus] = await f.rpc<{ status: { state: string; reason?: string } }[]>('members.status', { workspaceId });
  assert.equal(memberStatus.status.state, 'error');
  assert.match(memberStatus.status.reason ?? '', /所选服务暂未接收请求/);

  tick();
  assert.equal(await check.mock.calls.at(-1)!.result, true);
  await until(() => f.called('harness.send').some(row => String(row.text).includes('所选服务暂未接收请求')));
  const patrol = String(f.called('harness.send').at(-1)?.text);
  assert.ok(!patrol.includes(failure));
  assert.match(patrol, /main st=completed/);
  assert.doesNotMatch(patrol, /lead st=stopped/);
  assert.equal(await lifecycle(), 'active');
  const closeNotices = async () => (await events()).filter(row => row.type === 'message' && String(row.text).includes('项目组已自动收口'));
  assert.equal((await closeNotices()).length, 0);

  await f.rpc('members.stop', member);
  assert.equal(await lifecycle(), 'completed');
  assert.equal((await closeNotices()).length, 1);
});
test('secretary patrol cools an unchanged issue and wakes for a changed digest', async t => {
  const interval = setInterval, check = t.mock.method(Secretary.prototype, 'runPatrolCheck');
  let tick!: () => void, now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => {
    if (ms === 60_000) tick = fn;
    return interval(fn, ms);
  });
  const f = await fixture(t, { watch: { patrolIntervalMinutes: 1 } });
  await f.bind('watch', 'main');
  const scan = () => { tick(); return check.mock.calls.at(-1)!.result; };
  const blocked = (summary: string) => f.rpc('progress.set', {
    workspaceId: 'main', progress: { title: 'Project', status: 'blocked', summary },
  });
  const sent = (count: number) => until(async () => f.called('harness.send').length === count && !(await f.state('watch')).session.busy);
  await blocked('First issue');
  assert.equal(await scan(), true);
  await sent(1);
  now += 10 * 60_000;
  assert.equal(await scan(), false);
  await blocked('Changed issue');
  assert.equal(await scan(), true);
  await sent(2);
  assert.match(String(f.called('harness.send').at(-1)?.text), /Changed issue/);
  now += 59 * 60_000;
  assert.equal(await scan(), false);
  now += 60_000;
  assert.equal(await scan(), true);
  await sent(3);
  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'paused' });
  assert.equal(await scan(), false);
  assert.equal(f.called('harness.send').length, 3);
});
test('manually reopened group preserves progress and stays active through secretary patrol', async t => {
  const interval = setInterval, check = t.mock.method(Secretary.prototype, 'runPatrolCheck');
  let tick!: () => void;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => {
    if (ms === 60_000) tick = fn;
    return interval(fn, ms);
  });
  const f = await fixture(t, { watch: { patrolIntervalMinutes: 1 } }), workspaceId = 'main';
  await f.bind('watch', workspaceId);
  const progress = { title: 'Work', summary: 'Keep this summary', status: 'completed',
    steps: [{ id: 'done', title: 'Keep this step', note: 'Keep this note', status: 'done' }] };
  const lifecycle = async () => (await f.rpc<{ group: { lifecycle?: string } }>('groups.get', { workspaceId })).group.lifecycle;
  await f.rpc('progress.set', { workspaceId, progress });
  assert.equal(await lifecycle(), 'completed');
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'active' });
  const saved = (await readProgress(f.root)).progress!;
  assert.deepEqual({ title: saved.title, summary: saved.summary, steps: saved.steps, status: saved.status },
    { ...progress, status: 'in_progress' });
  tick();
  assert.equal(await check.mock.calls.at(-1)!.result, false);
  assert.equal(await lifecycle(), 'active');
  const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
  assert.equal(events.filter(row => row.type === 'message' && String(row.text).includes('项目组已自动收口')).length, 1);
});
test('a paused group stays paused when progress completes and after members stop', async t => {
  const f = await fixture(t), workspaceId = 'main';
  const lifecycle = async () => (await f.rpc<{ group: { lifecycle?: string } }>('groups.get', { workspaceId })).group.lifecycle;
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  await f.rpc('progress.set', { workspaceId, progress: { title: 'Completed during pause', status: 'completed' } });
  assert.equal(await lifecycle(), 'paused');

  await f.rpc('members.start', { workspaceId, memberId: 'lead' });
  await f.rpc('members.stop', { workspaceId, memberId: 'lead' });
  assert.equal(await lifecycle(), 'paused');
  assert.equal((await readProgress(f.root)).progress?.status, 'completed');
  const { events } = await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId });
  assert.equal(events.some(row => row.type === 'message' && String(row.text).includes('项目组已自动收口')), false);
});
test('a secretary starting during the patrol copy read leaves the patrol and cursor untouched', { timeout: 5000 }, async t => {
  const f = await fixture(t, { watch: {} }), id = 'watch', workspaceId = 'main';
  const configuring = t.mock.method(Secretary.prototype, 'configure');
  await f.secretary(id, 'configure', { patrolIntervalMinutes: 1 });
  const service = configuring.mock.calls[0].this as Secretary;
  await f.bind(id, workspaceId);
  await f.rpc('progress.set', { workspaceId, progress: { title: 'Needs attention', status: 'blocked' } });
  await appendEvent(workspacePaths(f.root).events, { id: 'copy', seq: 1, ts: new Date().toISOString(), type: 'message', from: 'lead',
    text: 'Silent group copy', mentions: [], rootUserMessageId: 'copy', xSecretaryCc: [id] });

  const read = deferred<number>(), resumeRead = deferred(), opening = deferred(), resumeOpen = deferred();
  const unreadCc = SecretaryItemStore.prototype.unreadCc, call = Members.prototype.call;
  t.mock.method(SecretaryItemStore.prototype, 'unreadCc', async function (this: SecretaryItemStore, ...args: Parameters<typeof unreadCc>) {
    const copies = await unreadCc.apply(this, args);
    read.resolve(copies.length);
    await resumeRead.promise;
    return copies;
  }, { times: 1 });
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'sessions.open') {
      opening.resolve();
      await resumeOpen.promise;
    }
    return call.call(this, method, params);
  });
  t.after(() => { resumeRead.resolve(); resumeOpen.resolve(); });
  const patrol = service.runPatrolCheck(id);
  let start: ReturnType<typeof f.start> | undefined;
  try {
    assert.equal(await read.promise, 1);
    start = f.start(id);
    await opening.promise;
    resumeRead.resolve();
    assert.equal(await patrol, false);
    const { chat, session } = await f.state(id);
    assert.equal(session.state, 'starting');
    assert.equal(chat.some(row => row.kind === 'patrol'), false);
    await assert.rejects(stat(join(f.dir, 'items', id, 'cc-cursors.json')), { code: 'ENOENT' });
  } finally {
    resumeRead.resolve();
    resumeOpen.resolve();
    await Promise.allSettled([patrol, start]);
  }
});

for (const [name, settings] of [
  ['the interval is paused', { patrolIntervalMinutes: 0 }],
  ['group operations are disabled', { permissions: { groupOperations: false } }],
] as const) {
  test(`a queued patrol is skipped when ${name} before dispatch`, async t => {
    const interval = setInterval, check = t.mock.method(Secretary.prototype, 'runPatrolCheck');
    let tick!: () => void;
    t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => {
      if (ms === 60_000) tick = fn;
      return interval(fn, ms);
    });
    const f = await fixture(t, { watch: { patrolIntervalMinutes: 1 } });
    await f.bind('watch', 'main');
    await f.rpc('progress.set', { workspaceId: 'main', progress: { title: 'Needs attention', status: 'blocked' } });
    const opening = deferred(), release = deferred(), call = Members.prototype.call;
    t.after(() => release.resolve());
    t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
      if (method === 'sessions.open') {
        opening.resolve();
        await release.promise;
      }
      return call.call(this, method, params);
    });
    tick();
    assert.equal(await check.mock.calls.at(-1)!.result, true);
    await opening.promise;
    await f.secretary('watch', 'configure', settings);
    release.resolve();
    await f.secretary('watch', 'chat.send', { text: 'Continue normal chat' });
    await until(async () => !(await f.state('watch')).session.busy);
    assert.deepEqual(f.called('harness.send').map(row => row.text), ['Continue normal chat']);
  });
}
test('v1 migrates into default without altering existing groups', async t => {
  const f = await fixture(t), file = workspacePaths(f.root).group, oldGroup = await readFile(file, 'utf8');
  await writeJsonAtomic(join(f.dir, 'config.json'), { specVersion: '1.2', enabled: true, name: 'Legacy', identity: 'worker', autonomousGroupControl: true });
  const row = { id: 'old', seq: 1, ts: new Date().toISOString(), role: 'user', text: 'Old chat' };
  await writeFile(join(f.dir, 'chat.jsonl'), [row, { ...row, id: 'next', seq: 2 }].map(value => JSON.stringify(value) + '\n').join(''), { mode: 0o600 });
  await f.reload();
  const parse = t.mock.method(JSON, 'parse').mock, page = await f.secretary('default', 'get', { limit: 1 });
  assert.deepEqual([page.chat[0].seq, page.hasMore, parse.calls.filter(call => call.result?.role === 'user').length], [2, true, 1]);
  const { config, chat, soul, memory, isChief } = await f.state('default');
  assert.deepEqual([config.name, config.approvalMode, config.autonomousGroupControl, chat[0].text, soul, memory, isChief, await readFile(file, 'utf8')],
    ['Legacy', 'auto-all', true, 'Old chat', '', '', true, oldGroup]);
});
test('secretary records stay private while delegated group access follows the saved bindings', async t => {
  const f = await fixture(t, { first: { approvalMode: 'auto-all' }, second: { approvalMode: 'auto-all' } });
  let workspaceId = 'main';
  const bindings = { ...group, secretaryId: 'first' };
  const update = (group: Document) => f.rpc('groups.update', { workspaceId, group });
  const read = async () => (await f.rpc<{ group: { secretaryId?: string; coSecretaryIds?: string[] } }>('groups.get', { workspaceId })).group;
  await update(bindings);
  const [one, two] = await Promise.all(['first', 'second'].map(async id => (await f.start(id)).session.recordId!));
  await assert.rejects(f.tools('stale'), forbidden); await assert.rejects(f.tool(two, 'read_group_context', { workspaceId: 'main' }), forbidden);
  for (const [tool, args] of [['read_member_context', { memberId: 'lead' }], ['search_member_context', { query: 'note' }]] as const) {
    const input = { workspaceId: 'main', ...args };
    await assert.rejects(f.tool(two, tool, input), forbidden); assert.deepEqual(await f.tool(one, tool, input), { ...input, limit: 20 });
  }
  await f.secretary('first', 'chat.send', { text: 'Only first' });
  const readProfiles = () => Promise.all(['first', 'second'].map(f.state));
  assert.deepEqual((await readProfiles()).map(({ chat }) => chat.map(({ text }) => text)), [['Only first'], []]);
  const secondRoot = await f.workspace('other', { secretaryId: 'first' });
  for (const [root, workspaceId] of [[f.root, 'main'], [secondRoot, 'other']]) {
    await writeJsonAtomic(join(dirname(workspacePaths(root).events), 'idle-watch.json'), {
      cycleId: workspaceId, idleSinceMs: 1, startSeq: 0, escalatedId: workspaceId, escalatedAt: 2,
      leadReminderId: null, leadNotifiedAt: null, recipient: 'secretary', secretaryId: 'first', userAlertDismissedAt: null, });
  }
  assert.deepEqual(await f.bind('second', 'main'), { secretaryId: 'second', workspaceIds: ['main'], unbound: [], reassigned: ['main'] });
  assert.deepEqual((await readProfiles()).map(row => row.managedGroupIds), [['other'], ['main']]);
  workspaceId = 'other';
  for (const change of [{ ...bindings, coSecretaryIds: ['second', 'first', 'second'] }, bindings]) await update(change);
  assert.deepEqual((await read()).coSecretaryIds, ['second']);
  const handoff = (record: string, workspaceId: string) => f.tool(record, 'escalate_to_user', { workspaceId, escalatedId: workspaceId, summary: 'Needs attention' });
  await Promise.all([handoff(one, 'main'), handoff(two, 'other')].map(attempt => assert.rejects(attempt, forbidden)));
  assert.deepEqual(await handoff(one, 'other'), { ok: true });
  const { idleAlerts } = await f.rpc<{ idleAlerts: { workspaceId: string; secretaryId?: string; source?: string }[] }>('groups.list');
  assert.deepEqual(idleAlerts.map(alert => [alert.workspaceId, alert.secretaryId, alert.source]).sort(),
    [['main', 'first', 'secretary-failed'], ['other', 'first', 'secretary-escalated']]);
  await f.tool(two, 'read_group_context', { workspaceId });
  const revise = (record: string, group: Document) => f.tool(record, 'invoke_hikoo_action', { action: 'groups.update', params: { workspaceId, group } });
  await assert.rejects(revise(two, { ...bindings, secretaryId: 'second' }), forbidden);
  await assert.rejects(revise(two, { ...bindings, coSecretaryIds: [] }), forbidden);
  await revise(two, { ...bindings, rules: 'Review together' });
  const announce = (record: string, text: string) => f.tool<{ messageId: string }>(record, 'propose_group_message', { workspaceId, text });
  const [primary, deputy] = await Promise.all([announce(one, 'Primary note'), announce(two, 'Deputy note')]);
  await f.tool('lead', 'send_message', { text: 'Reply to deputy', replyTo: deputy.messageId, handledMessageId: primary.messageId }, groupCaller(workspaceId));
  const replies = async () => (await readProfiles()).map(({ chat }) => chat.filter(row => row.kind === 'group-reply').map(row => row.text));
  assert.deepEqual(await replies(), [[], ['Reply to deputy']]);
  await f.secretary('second', 'configure', { enabled: false });
  const replyToDeputy = (text: string) => f.rpc('chat.send', { workspaceId, text, replyTo: deputy.messageId });
  await replyToDeputy('Disabled deputy');
  await f.secretary('second', 'configure', { enabled: true });
  await revise(one, { ...bindings, coSecretaryIds: [] });
  await replyToDeputy('Unbound deputy');
  assert.deepEqual(await replies(), [[], ['Reply to deputy']]);
  await f.rpc('secretary.setChief', { secretaryId: 'second' });
  await update({ ...group, secretaryId: 'second', coSecretaryIds: ['first'] });
  await f.secretary('first', 'delete');
  assert.deepEqual([(await read()).secretaryId, (await read()).coSecretaryIds], ['second', undefined]);
});
test('one binding update reconciles primary and deputy groups and legacy calls preserve deputies', async t => {
  const f = await fixture(t, { first: {}, second: {} });
  const support = await f.workspace('support', { secretaryId: 'second' });
  await f.rpc('groups.update', { workspaceId: 'main', group: { ...group, secretaryId: 'second', coSecretaryIds: ['first'] } });
  const set = (workspaceIds: string[], coWorkspaceIds?: string[]) => f.secretary('first', 'setGroups', { workspaceIds, coWorkspaceIds });
  const check = async (primary: string[], deputy: string[]) => {
    const { managedGroupIds, coManagedGroupIds } = await f.state('first');
    const { secretaries } = await f.rpc<{ secretaries: { id: string; groupCount: number }[] }>('secretary.list');
    assert.deepEqual([managedGroupIds, coManagedGroupIds], [primary, deputy]);
    assert.equal(secretaries.find(row => row.id === 'first')?.groupCount, primary.length + deputy.length);
  };
  await set(['main', 'main'], ['main', 'support', 'support']);
  await check(['main'], ['support']);
  assert.equal((JSON.parse(await readFile(workspacePaths(support).group, 'utf8'))).secretaryId, 'second');
  await f.bind('first');
  await check([], ['support']);
  await assert.rejects(set(['main'], ['missing']));
  await check([], ['support']);
  await set(['support'], ['main']);
  await check(['support'], ['main']);
  await set(['support'], []);
  await check(['support'], []);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(workspacePaths(f.root).group, 'utf8')), 'coSecretaryIds'), false);
  await f.rpc('groups.update', { workspaceId: 'main', group: { ...group, secretaryId: 'second', coSecretaryIds: ['first'] } });
  await f.rpc('groups.update', { workspaceId: 'main', group: { ...group, secretaryId: 'first' } });
  assert.equal(Object.hasOwn(JSON.parse(await readFile(workspacePaths(f.root).group, 'utf8')), 'coSecretaryIds'), false);
  await check(['main', 'support'], []);
});

test('secretary create and configure preflight group bindings before changing the profile', async t => {
  const f = await fixture(t, { owner: {} });
  const support = await f.workspace('support', { secretaryId: 'owner' });
  await f.bind('owner', 'main');
  const secretaryId = 'writer';
  const groupBindings = { workspaceIds: ['main'], coWorkspaceIds: ['support'] };
  const profile = { name: 'Writer', soul: 'Original SOUL', memory: 'Original memory', userTags: [' writing ', 'writing'], groupBindings };
  const missingCoGroup = { ...groupBindings, coWorkspaceIds: ['support', 'missing'] };
  type SaveResult = { userTags: string[]; groupBindings: typeof groupBindings & { reassigned: string[] } };
  const create = (p: Document) => f.rpc<SaveResult>('secretary.create', { id: secretaryId, ...p });
  const configure = (p: Document) => f.secretary<SaveResult>(secretaryId, 'configure', p);
  await assert.rejects(create({ ...profile, groupBindings: missingCoGroup }), { code: 'NOT_FOUND' });
  await assert.rejects(f.state(secretaryId), { details: { code: 'SECRETARY_NOT_FOUND' } });
  assert.equal((await readGroup(f.root))?.secretaryId, 'owner');
  const created = await create(profile);
  assert.deepEqual(created.userTags, ['writing']);
  assert.deepEqual(created.groupBindings.reassigned, ['main']);

  const changes = { name: 'Edited', soul: 'Edited SOUL', memory: 'Edited memory', userTags: ['revision'],
    groupBindings: { workspaceIds: ['support'], coWorkspaceIds: [] } };
  await assert.rejects(configure({ ...changes, groupBindings: missingCoGroup }), { code: 'NOT_FOUND' });
  await assert.rejects(configure({ ...changes, userTags: ['x'.repeat(41)] }), { code: 'INVALID_ARGUMENT' });
  const original = await f.state(secretaryId);
  assert.deepEqual([original.config.name, original.soul, original.memory, original.userTags, original.managedGroupIds, original.coManagedGroupIds],
    [profile.name, profile.soul, profile.memory, ['writing'], ['main'], ['support']]);
  const saved = await configure(changes);
  assert.deepEqual([saved.userTags, saved.groupBindings.workspaceIds, saved.groupBindings.coWorkspaceIds], [['revision'], ['support'], []]);
  const edited = await f.state(secretaryId);
  assert.deepEqual([edited.config.name, edited.soul, edited.memory, edited.userTags, edited.managedGroupIds, edited.coManagedGroupIds],
    [changes.name, changes.soul, changes.memory, ['revision'], ['support'], []]);
  assert.deepEqual([(await readGroup(f.root))?.secretaryId, (await readGroup(support))?.secretaryId], [undefined, secretaryId]);
});

test('secretary Markdown is persisted and Soul changes invalidate the live session', async t => {
  const f = await fixture(t, { profile: { soul: 'Soul', memory: 'Memory', userTags: ['focus', 'focus'] }, plain: {} });
  const configure = (settings: Document) => f.secretary('profile', 'configure', settings);
  const { session } = await f.start('profile'), record = session.recordId!;
  const prompt = () => (f.called('sessions.open').at(-1)?.extra as Document).systemPrompt;
  const rules = [SECRETARY_DISPATCH_ONLY_RULE, SECRETARY_TOOL_DISCOVERY_RULE, INTERACTIVE_ASK_USER_RULE, NO_BLOCKING_SCHEDULE_RULE,
    SECRETARY_OUTBOUND_FILES_RULE].join('\n\n');
  assert.equal(prompt(), 'Standard prompt\n\n# 秘书人格（SOUL.md）\n\nSoul\n\n# 个人长期记忆（MEMORY.md）\n\nMemory\n\n' +
    rules);
  assert.deepEqual(await f.tool(record, 'update_memory', { content: 'Next', mode: 'append' }), { saved: true, length: 12 });
  await assert.rejects(f.tool(record, 'update_memory', { content: '字'.repeat(21845), mode: 'append' }), { code: 'INVALID_ARGUMENT' });
  const current = await configure({ bio: 'One line', soul: 'Soul' }), file = join(f.dir, 'items', 'profile', 'MEMORY.md');
  assert.equal(await readFile(file, 'utf8'), 'Memory\n\nNext'); assert.deepEqual(await f.tool(record, 'read_memory'), { memory: 'Memory\n\nNext' });
  assert.deepEqual([current.session.sessionId, current.config.bio, (await f.state('profile')).userTags], [session.sessionId, 'One line', ['focus']]);
  const reset = await configure({ soul: 'New Soul', memory: '' }); await assert.rejects(readFile(file), { code: 'ENOENT' });
  await assert.rejects(f.tool(record, 'read_memory'), forbidden); assert.equal(reset.config.sessionRecordId, undefined);
  assert.notEqual((await f.start('profile')).session.sessionId, session.sessionId);
  assert.equal(prompt(), 'Standard prompt\n\n# 秘书人格（SOUL.md）\n\nNew Soul\n\n' + rules);
  await f.start('plain');
  assert.equal(prompt(), 'Standard prompt\n\n' + rules);
});

test('secretary dispatch mode replaces the session only when its effective value changes', async t => {
  const f = await fixture(t, { profile: {} }), id = 'profile';
  const configure = (settings: Document) => f.secretary(id, 'configure', settings);
  const prompt = () => String((f.called('sessions.open').at(-1)?.extra as Document).systemPrompt);
  const hasDispatchRule = () => prompt().includes(SECRETARY_DISPATCH_ONLY_RULE);
  let current = await f.start(id);
  assert.equal((await f.state(id)).config.dispatchOnly, true);
  assert.ok(hasDispatchRule());
  const same = await configure({ dispatchOnly: true });
  assert.equal(same.session.sessionId, current.session.sessionId);
  assert.equal(same.config.identityFingerprint, current.config.identityFingerprint);

  for (const dispatchOnly of [false, true]) {
    const { identityFingerprint, sessionRecordId, sessionId } = current.config;
    const stopped = await configure({ dispatchOnly });
    assert.equal(stopped.config.previousRecordId, sessionRecordId);
    assert.equal(stopped.session.sessionId, undefined);
    assert.equal(f.live.has(sessionId!), false);

    await configure({ bio: 'One line' });
    await f.reload();
    assert.equal((await f.state(id)).config.dispatchOnly, dispatchOnly);
    const started = await f.start(id);
    assert.ok(started.config.identityFingerprint);
    assert.notEqual(started.config.identityFingerprint, identityFingerprint);
    assert.equal(hasDispatchRule(), dispatchOnly);
    assert.ok(prompt().includes(SECRETARY_TOOL_DISCOVERY_RULE));
    current = await f.secretary(id, 'session.rotate');
    assert.equal(current.config.identityFingerprint, started.config.identityFingerprint);
    assert.equal(hasDispatchRule(), dispatchOnly);
  }
});

test('legacy secretary execution access survives fallback and resume until explicitly reset to the engine default', async t => {
  const f = await fixture(t, { profile: {} }), id = 'profile', home = dirname(f.dir);
  await writeResource(home, 'identity', 'worker', { permissionMode: 'full-access' });
  const store = new SecretaryStore(home);
  const original = await store.requireConfig(id);
  await store.saveConfig({ ...original, identity: 'replacement', fallbackOrigin: { identity: 'worker' }, permissionMode: undefined });
  assert.equal((await f.state(id)).legacyPermissionMode, 'full-access');

  const started = await f.start(id);
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'full-access');
  await f.secretary(id, 'session.stop');
  const oldConfig = await store.requireConfig(id);
  oldConfig.identityFingerprint = secretaryIdentityFingerprint(await readSecretaryIdentity(home, oldConfig), '');
  await store.saveConfig(oldConfig);
  const resumed = await f.start(id);
  assert.equal(resumed.session.recordId, started.session.recordId);
  assert.equal(f.called('sessions.resume').at(-1)?.permissionMode, 'full-access');
  assert.equal(resumed.config.identityFingerprint, started.config.identityFingerprint);
  const pinned = await f.secretary(id, 'configure', { permissionMode: 'full-access' });
  assert.equal(pinned.session.sessionId, resumed.session.sessionId);

  const reset = await f.secretary(id, 'configure', { permissionMode: null });
  assert.equal(reset.config.permissionMode, 'inherit');
  assert.ok(reset.session.sessionId && reset.session.sessionId !== resumed.session.sessionId);
  assert.equal(f.live.has(resumed.session.sessionId!), false);
  const restarted = await f.start(id);
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'inherit');
  assert.notEqual(restarted.config.identityFingerprint, resumed.config.identityFingerprint);
  await f.reload();
  assert.equal((await f.state(id)).config.permissionMode, 'inherit');
});

test('a pre-upgrade live secretary session is rebuilt with the dispatch prompt and prior conversation', async t => {
  const f = await fixture(t, { legacy: { dispatchOnly: false } }), id = 'legacy';
  const text = 'Remember the earlier decision';
  await f.start(id);
  await f.secretary(id, 'chat.send', { text });
  await until(async () => !(await f.state(id)).session.busy);
  const store = new SecretaryStore(dirname(f.dir));
  const config = await store.requireConfig(id);
  assert.ok(f.live.has(config.sessionId!));
  delete config.dispatchOnly;
  await store.saveConfig(config);
  await f.reload();

  const profile = await f.state(id);
  assert.equal(profile.config.dispatchOnly, true);
  assert.equal(profile.session.sessionId, undefined);
  const { config: rebuilt } = await f.start(id);
  assert.notEqual(rebuilt.sessionRecordId, config.sessionRecordId);
  assert.equal(rebuilt.previousRecordId, config.sessionRecordId);
  const persisted = await store.requireConfig(id);
  assert.ok(persisted.identityFingerprint);
  assert.notEqual(persisted.identityFingerprint, config.identityFingerprint);
  const prompt = String((f.called('sessions.open').at(-1)?.extra as Document).systemPrompt);
  assert.ok(prompt.includes(SECRETARY_DISPATCH_ONLY_RULE));
  assert.ok(prompt.includes(text));
});

test('upgrading a live secretary sends each queued private message once after rebuilding', async t => {
  const f = await fixture(t, { legacy: { dispatchOnly: false, autoStart: true } }), id = 'legacy';
  const { session } = await f.start(id), oldSessionId = session.sessionId!;
  const store = new SecretaryStore(dirname(f.dir)), item = new SecretaryItemStore(store, id, logger);
  const pendingFile = join(item.dir, 'pending-turns.json');
  const firstSend = deferred<{ accepted: true; complete: true }>(), call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params?: Document) {
    const result = await call.call(this, method, params);
    if (method === 'harness.send' && params?.sessionId === oldSessionId) return firstSend.promise;
    return result;
  });

  try {
    const sentText = 'Already sent before upgrade', queuedText = 'Queued during the old turn';
    const send = (text: string) => f.secretary<{ messageId: string }>(id, 'chat.send', { text });
    const sent = await send(sentText);
    await until(() => f.called('harness.send').some(row => row.messageId === sent.messageId));
    f.live.get(oldSessionId)!.status = { ...idle, state: 'running' };
    const queued = await send(queuedText);
    assert.deepEqual((await item.readPendingTurns()).map(turn => [turn.messageId, Boolean(turn.sent)]),
      [[sent.messageId, true], [queued.messageId, false]]);
    const config = await store.requireConfig(id);
    delete config.dispatchOnly;
    await store.saveConfig(config);
    f.calls.length = 0;
    await f.reload(true);

    await until(async () => f.called('harness.send').length > 0 && !(await f.state(id)).session.busy);
    const rebuilt = await f.state(id);
    assert.notEqual(rebuilt.session.sessionId, oldSessionId);
    const prompt = String((f.called('sessions.open').at(-1)?.extra as Document).systemPrompt);
    assert.ok(prompt.includes(SECRETARY_DISPATCH_ONLY_RULE));
    assert.ok(prompt.includes(sentText));
    assert.ok(!prompt.includes(queuedText));
    assert.deepEqual(f.called('harness.send').map(({ sessionId, messageId, text }) => [sessionId, messageId, text]),
      [[rebuilt.session.sessionId, queued.messageId, queuedText]]);
    assert.ok(rebuilt.chat.some(row => row.role === 'system' && row.text === '秘书会话已变更，待处理事项已取消。'));
    await assert.rejects(stat(pendingFile), { code: 'ENOENT' });
  } finally {
    firstSend.resolve({ accepted: true, complete: true });
  }
});
test('secretary takeover validates its fields before changing an active session', async t => {
  const f = await fixture(t, { native: {} }), id = 'native';
  const { session } = await f.start(id);
  f.calls.length = 0;
  const attach = (nativeSessionId: string, cwd: string) => f.secretary(id, 'session.attach', { nativeSessionId, cwd });
  await assert.rejects(attach(' ', f.root), {
    code: 'INVALID_ARGUMENT', details: { code: 'SECRETARY_ATTACH_SESSION_ID_INVALID', field: 'nativeSessionId' },
  });
  const badCwd = { code: 'INVALID_ARGUMENT', details: { code: 'SECRETARY_ATTACH_CWD_INVALID', field: 'cwd' } };
  await assert.rejects(attach('thread', 'relative'), badCwd);
  await assert.rejects(attach('thread', join(f.root, 'missing')), badCwd);
  assert.equal((await f.state(id)).session.sessionId, session.sessionId);
  assert.equal(f.called('harness.closeSession').length, 0);
  assert.equal(f.called('sessions.open').length, 0);
});

test('hot reload adopts an attached live session, and explicit stop, failed resume and detach preserve the binding contract', async t => {
  const f = await fixture(t, { native: {} }), secretaryId = 'native';
  const { config } = await f.secretary(secretaryId, 'session.attach', { nativeSessionId: 'thread', cwd: f.root });
  Object.assign(f.live.get(config.sessionId!)!, { status: { ...idle, metrics: { tokensPerSec: 45.5, speedBasis: 'turn' } } });
  f.calls.length = 0; await f.reload(); await f.tools(config.sessionRecordId!);
  f.emit(config.sessionId, { type: 'turn-failed', messageId: 'failed-turn', error: 'Fixture failure' });
  const { session: afterFailure } = await f.state(secretaryId); assert.deepEqual([afterFailure.sessionId, afterFailure.metrics], [config.sessionId, undefined]);
  f.emit(config.sessionId, { type: 'metrics', metrics: { contextPercent: 72, tokensPerSec: 48 } });
  const statusReads = f.called('harness.status').length;
  const { session: stopped } = await f.secretary(secretaryId, 'session.stop');
  assert.deepEqual([stopped.metrics?.contextPercent, stopped.metrics?.tokensPerSec, f.called('harness.status').length], [72, undefined, statusReads]);
  assert.deepEqual([(await f.state(secretaryId)).config.sessionId, f.called('harness.closeSession').at(-1)?.sessionId], [undefined, config.sessionId]);
  f.failResume('SESSION_ROUTE_CHANGED'); await assert.rejects(f.start(secretaryId), { details: { code: 'SESSION_ROUTE_CHANGED' } });
  assert.deepEqual([(await f.state(secretaryId)).config.nativeSessionId, f.called('sessions.open').length], ['thread', 0]);
  const { nativeSessionId, sessionRecordId, sessionId, cwd } = (await f.secretary(secretaryId, 'session.detach')).config;
  assert.deepEqual([nativeSessionId, sessionRecordId, sessionId, cwd], [undefined, undefined, undefined, undefined]);
  f.emit((await f.start(secretaryId)).session.sessionId, { type: 'metrics', metrics: { contextPercent: 50 } });
  assert.equal((await f.secretary(secretaryId, 'session.reset')).session.metrics, undefined);
});
test('session alerts use display names and resolve when the secretary starts again', async t => {
  const f = await fixture(t, { chief: { name: '助理 · {identity}' } }, undefined, withNoticeLocale('en'));
  const { id: memberSessionId } = await f.rpc<{ id: string }>('members.start', { workspaceId: 'main', memberId: 'lead' });
  const memberKey = 'system:written:session:member:main:lead';
  f.live.delete(memberSessionId);
  f.emit(memberSessionId, { type: 'session-closed', reason: 'Fixture disconnected.' });
  await until(() => f.called('notifications.upsert').some(params => params.dedupKey === memberKey));
  const memberNotice = f.called('notifications.upsert').find(params => params.dedupKey === memberKey);
  assert.deepEqual([memberNotice?.title, memberNotice?.body],
    ['Member session problem', 'The session for “Lead” in “Project” needs attention.']);
  assert.deepEqual(memberNotice?.actions, [{ kind: 'navigate', label: 'Open group chat',
    payload: { pageId: 'written-chat', section: 'chat', workspaceId: 'main' } }]);
  await f.rpc('members.start', { workspaceId: 'main', memberId: 'lead' });
  await until(() => f.called('notifications.resolve').some(params => params.dedupKey === memberKey));
  const { session } = await f.start('chief');
  const sessionId = session.sessionId!;
  const dedupKey = 'system:written:session:secretary:chief';
  f.live.delete(sessionId);
  f.emit(sessionId, { type: 'session-closed', reason: 'Fixture disconnected.' });
  await until(() => f.called('notifications.upsert').some(params => params.dedupKey === dedupKey));
  const [notice] = f.called('notifications.upsert').filter(params => params.dedupKey === dedupKey);
  assert.equal(notice.category, 'system');
  assert.deepEqual([notice.title, notice.body], ['Secretary session problem', 'The session for secretary “助理 · Worker” needs attention.']);
  assert.deepEqual(notice.actions, [{ kind: 'navigate', label: 'Open secretary',
    payload: { pageId: 'written-chat', section: 'chat', secretaryId: 'chief' } }]);
  await f.start('chief');
  await until(() => f.called('notifications.resolve').some(params => params.dedupKey === dedupKey));
});

test('a secretary escalation opens the secretary conversation and resolves when the group resumes', async t => {
  const f = await fixture(t, { chief: {} }, undefined, withNoticeLocale('en')), workspaceId = 'main', secretaryId = 'chief';
  await f.bind(secretaryId, workspaceId);
  const { session } = await f.start(secretaryId);
  const notify = (summary: string) => f.tool(session.recordId!, 'escalate_to_user', { workspaceId, summary });
  const key = 'system:written:idle:main:secretary:chief';
  const notices = () => f.called('notifications.upsert').filter(row => row.dedupKey === key);
  const resolved = () => f.called('notifications.resolve').filter(row => row.dedupKey === key);
  await notify('请确认发布内容');
  await until(() => notices().length === 1);
  assert.deepEqual([notices()[0].title, notices()[0].body], ['Secretary needs your attention', '“Project” — 请确认发布内容']);
  assert.deepEqual(notices()[0].actions, [{ kind: 'navigate', label: 'Open secretary',
    payload: { pageId: 'written-chat', section: 'chat', secretaryId } }]);
  await f.rpc('chat.send', { workspaceId, text: 'Release reviewed.' });
  await until(() => resolved().length === 1);
  await notify('Please confirm the launch');
  await until(() => notices().length === 2);
  await f.rpc('groups.setLifecycle', { workspaceId, lifecycle: 'paused' });
  await until(() => resolved().length === 2);
});

test('an L2 idle notification follows a secretary handoff and resolves on dismissal', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, { chief: {} }, undefined, withNoticeLocale()), workspaceId = 'main', secretaryId = 'chief', escalatedId = 'current-alert';
  await f.bind(secretaryId, workspaceId);
  const { session } = await f.start(secretaryId);
  await f.rpc('members.start', { workspaceId, memberId: 'lead' });
  const timestamp = Date.now(), cycleId = 'current-cycle', { events } = workspacePaths(f.root);
  const previous = (await f.rpc<{ events: GroupEvent[] }>('chat.list', { workspaceId })).events.at(-1)?.seq ?? 0;
  await appendEvent(events, { id: escalatedId, seq: previous + 1, ts: new Date(timestamp).toISOString(), type: 'message', from: 'system',
    text: 'Waited for group activity', mentions: [], rootUserMessageId: escalatedId, xIdleWatch: { cycleId, level: 2, recipient: 'secretary', secretaryId } });
  await writeJsonAtomic(join(dirname(events), 'idle-watch.json'), {
    cycleId, idleSinceMs: timestamp - 600_000, startSeq: previous, leadReminderId: null,
    leadNotifiedAt: null, escalatedId, escalatedAt: timestamp, recipient: 'secretary', secretaryId, userAlertDismissedAt: null,
  });
  const key = 'system:written:idle:main';
  const alerts = () => f.called('notifications.upsert').filter(row => row.dedupKey === key);
  t.mock.timers.tick(15_000);
  await until(() => alerts().length === 1);
  assert.deepEqual([alerts()[0].title, alerts()[0].body], ['项目组超时空闲', '「Project」正在等待下一步安排。']);
  assert.deepEqual(alerts()[0].actions, [{ kind: 'navigate', label: '查看项目组', payload: { pageId: 'written-chat', section: 'chat', workspaceId } }]);
  await f.tool(session.recordId!, 'escalate_to_user', { workspaceId, escalatedId, summary: 'Needs attention' });
  await until(() => alerts().length === 2);
  assert.deepEqual(alerts()[1].actions, [{ kind: 'navigate', label: '查看秘书', payload: { pageId: 'written-chat', section: 'chat', secretaryId } }]);
  assert.notEqual(alerts()[0].fingerprint, alerts()[1].fingerprint);
  await f.rpc('idle.dismiss', { workspaceId, escalatedId });
  await until(() => f.called('notifications.resolve').some(row => row.dedupKey === key));
});

test('an unattended lead stall opens the group chat and resolves on pause or deletion', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  const removed = await f.workspace('remove');
  for (const root of [f.root, removed]) {
    const { events } = workspacePaths(root);
    await appendEvent(events, { type: 'message', from: 'user', text: 'Review pending', mentions: ['lead'],
      rootUserMessageId: 'review', id: 'review', seq: 1, ts: stamp });
    await appendEvent(events, { type: 'delivery', messageId: 'review', to: 'lead', status: 'queued',
      auto: false, id: 'queued', seq: 2, ts: stamp });
  }
  const pausedKey = 'system:written:idle:main:stalled:lead', removedKey = 'system:written:idle:remove:stalled:lead';
  const notices = () => f.called('notifications.upsert').filter(row => row.dedupKey === pausedKey || row.dedupKey === removedKey);
  t.mock.timers.tick(15_000);
  await until(() => notices().length === 2);
  for (const notice of notices()) {
    const workspaceId = notice.dedupKey === pausedKey ? 'main' : 'remove';
    assert.deepEqual([notice.title, notice.category, notice.fingerprint], ['成员投递停滞', 'system', 'stalled-lead-1']);
    assert.deepEqual(notice.actions, [{ kind: 'navigate', label: '查看项目组',
      payload: { pageId: 'written-chat', section: 'chat', workspaceId } }]);
  }
  await f.rpc('groups.setLifecycle', { workspaceId: 'main', lifecycle: 'paused' });
  await f.rpc('groups.delete', { workspaceId: 'remove' });
  await until(() => {
    const keys = f.called('notifications.resolve').map(row => row.dedupKey);
    return keys.includes(pausedKey) && keys.includes(removedKey);
  });
  assert.equal(notices().length, 2);
});

test('live secretary adoption applies buffered starts, terminal events and commands in order', async t => {
  const f = await fixture(t, { writer: {} });
  const { session: { sessionId, recordId } } = await f.start('writer');
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), 'writer', logger);
  const active = { messageId: 'ongoing', prompt: 'Resume this turn', sent: true };
  await item.savePendingTurns([active]);
  const adopt = SecretaryTurns.prototype.adopt;
  const command = { name: 'adopted-command', dispatch: 'prompt' };
  t.mock.method(SecretaryTurns.prototype, 'adopt', function (this: SecretaryTurns, ...args: Parameters<typeof adopt>) {
    for (const event of [
      { type: 'turn-started', messageId: 'earlier' },
      { type: 'turn-failed', messageId: 'earlier', error: 'Earlier turn ended' },
      { type: 'commands', commands: [command] },
      { type: 'turn-started', messageId: active.messageId },
    ]) f.emit(sessionId, event);
    return adopt.apply(this, args);
  }, { times: 1 });

  await f.reload();
  await f.tools(recordId!);
  const snapshot = await f.state('writer');
  assert.deepEqual([snapshot.session.state, snapshot.nativeCommands?.dynamicCommands], ['running', [command]]);
  assert.deepEqual(await item.readPendingTurns(), [active]);
});

test('hot replacement preserves patrol scope and resumes chat and recovery once', async t => {
  const f = await fixture(t, { watch: { autonomousGroupControl: true, autoStart: true }, recover: {} }), secretaryId = 'watch';
  await f.workspace('other'); await f.bind(secretaryId, 'main', 'other');
  const { session: { sessionId, recordId } } = await f.start(secretaryId); Object.assign(f.live.get(sessionId!)!, { status: { ...idle, state: 'running', metrics: { contextPercent: 52 } }, listedStatus: idle });
  const pending = join(f.dir, 'items', secretaryId, 'pending-turns.json');
  const item = new SecretaryItemStore(new SecretaryStore(dirname(f.dir)), secretaryId, logger);
  const escalation = { workspaceId: 'main', groupName: 'Project', escalatedId: 'cycle', escalateMinutes: 10 };
  const patrol = await item.withWriteLock(() => item.appendChat({ role: 'system', kind: 'escalation', text: 'Inspect', escalation }));
  await writeJsonAtomic(pending, [{ messageId: patrol.id, prompt: 'Inspect', sent: true, escalation }]);
  const adopt = SecretaryTurns.prototype.adopt;
  t.mock.method(SecretaryTurns.prototype, 'adopt', function (this: SecretaryTurns, ...args: Parameters<typeof adopt>) {
    f.emit(sessionId, { type: 'metrics', metrics: { contextPercent: 91 } });
    return adopt.apply(this, args);
  }, { times: 1 });
  await f.secretary(secretaryId, 'chat.send', { text: 'Queued private message' }); await f.reload(true);
  await assert.rejects(f.tool(recordId!, 'invoke_hikoo_action', { action: 'members.stopAll', params: { workspaceId: 'other' } }),
    { code: 'FORBIDDEN', message: /triggering group/ });
  await assert.rejects(f.tool(recordId!, 'search_member_context', { workspaceId: 'other', query: 'note' }), forbidden);
  await f.tool(recordId!, 'read_group_context', { workspaceId: 'main' }); assert.equal(f.called('harness.send').length, 0);
  f.emit(sessionId!, { type: 'text-delta', messageId: patrol.id, delta: 'Working' });
  const changes = t.mock.method(SecretarySlot.prototype, 'changed');
  f.emit(sessionId, { type: 'metrics', metrics: { tokensPerSec: 41 } });
  const latest = await f.state(secretaryId);
  const older = await f.secretary<Awaited<ReturnType<Secretary['getPage']>>>(secretaryId, 'get', { beforeSeq: 1 });
  assert.deepEqual([latest.liveTurn?.anchorMessageId, latest.liveTurn?.anchorSeq, Object.hasOwn(older, 'liveTurn')], [patrol.id, patrol.seq, false]);
  assert.deepEqual([latest.session.metrics?.contextPercent, latest.session.metrics?.tokensPerSec, changes.mock.callCount()], [91, 41, 0]);
  Object.assign(f.live.get(sessionId!)!, { status: { ...idle, metrics: { tokensPerSec: 45.5, speedBasis: 'turn' } } });
  f.emit(sessionId, { type: 'turn-failed', messageId: 'failed-turn', error: 'Fixture failure' });
  const failed = (await f.state(secretaryId)).session.metrics;
  const completed = { type: 'turn-completed', result: { messageId: patrol.id, nativeSessionId: 'thread', accepted: true, complete: true, text: 'Patrol reply' } };
  for (const event of [{ type: 'metrics', metrics: { tokensPerSec: 41 } }, completed, completed]) f.emit(sessionId, event);
  await until(async () => f.called('harness.send').length === 1 && !(await f.state(secretaryId)).session.busy);
  assert.deepEqual([failed?.contextPercent, failed?.tokensPerSec, f.called('harness.send').map(params => params.text)], [91, undefined, ['Queued private message']]);
  const [{ chat, session }] = await Promise.all([f.state(secretaryId), assert.rejects(stat(pending), { code: 'ENOENT' })]);
  assert.deepEqual([chat.filter(row => row.text === 'Patrol reply').length, session.metrics?.contextPercent, session.metrics?.tokensPerSec], [1, 91, undefined]);
  f.calls.length = 0; await f.bind('recover', 'main');
  const record = (await f.start('recover')).session.recordId!, note = { handoffNote: 'Recover handoff', resumeWorkspaces: ['main'], restartNow: true };
  await assert.rejects(f.tool(record, 'prepare_restart', note), { code: 'FORBIDDEN', details: { code: 'CHIEF_SECRETARY_REQUIRED', action: 'prepare_restart' } });
  await assert.rejects(f.tool(record, 'prepare_restart', { ...note, resumeWorkspaces: ['other'], restartNow: false }),
    { code: 'FORBIDDEN', details: { code: 'CHIEF_SECRETARY_REQUIRED', action: 'prepare_restart' } });
  await f.secretary('recover', 'setChief');
  const progress = { workspaceId: 'main', progress: { title: 'Planned progress', status: 'in_progress' } };
  const member = { workspaceId: 'main', memberId: 'lead', action: 'start' };
  const requestRestart = () => f.tool<{ requiresApproval: boolean }>(record, 'prepare_restart', note);
  assert.deepEqual([(await requestRestart()).requiresApproval, (await f.state('recover')).approvalMode], [true, 'manual']);
  for (const [name, args] of [['propose_group_message', { workspaceId: 'main', text: 'Draft' }], ['propose_progress_update', progress]] as const)
    assert.equal((await f.tool<{ approval: SecretaryApproval }>(record, name, args)).approval.status, 'pending');
  await assert.rejects(f.tool(record, 'manage_group_member', member), forbidden);
  await f.reload(); await f.tools(record); assert.equal(f.called('harness.send').length, 0);
  f.live.clear();
  await f.reload(); await until(async () => (await f.state('watch')).session.state === 'idle' && f.called('harness.send').length === 1);
  assert.match(String(f.called('harness.send')[0].text), /Recover handoff/);
  const absentRecovery = () => assert.rejects(stat(join(f.dir, 'items', 'recover', 'recovery.json')), { code: 'ENOENT' });
  await absentRecovery();
  await f.reload(); await f.tools(record); assert.equal(f.called('harness.send').length, 1);
  const approvals = () => readFile(join(f.dir, 'items', 'recover', 'approvals.json'), 'utf8'), queued = await approvals();
  const routine = await f.secretary('recover', 'configure', { approvalMode: 'auto-routine', autonomousGroupControl: true });
  assert.deepEqual([routine.config.approvalMode, routine.config.autonomousGroupControl], ['auto-routine', false]);
  assert.equal((await f.tool<{ sent: boolean }>(record, 'propose_group_message', { workspaceId: 'main', text: 'Send' })).sent, true);
  assert.equal((await f.tool<{ progress: { title: string } }>(record, 'propose_progress_update', progress)).progress.title, 'Planned progress');
  for (const action of ['start', 'stop', 'restart']) await assert.rejects(f.tool(record, 'manage_group_member', { ...member, action }), forbidden);
  assert.deepEqual([(await requestRestart()).requiresApproval, f.called('app.restart').length, await approvals()], [true, 0, queued]);
  const all = await f.secretary('recover', 'configure', { autonomousGroupControl: true });
  assert.deepEqual([all.config.approvalMode, all.config.autonomousGroupControl, await approvals()], ['auto-all', true, queued]);
  assert.deepEqual(await f.tool(record, 'prepare_restart', note), { saved: true, restarted: true }); assert.equal(f.called('app.restart').length, 1);
  await rm(join(dirname(f.dir), 'identities', 'worker.json'));
  assert.equal((await f.secretary('recover', 'configure', { approvalMode: 'manual' })).config.approvalMode, 'manual');
  const { approval } = await f.tool<{ approval: SecretaryApproval }>(record, 'propose_progress_update', { ...progress, progress: { title: 'Needs approval' } });
  assert.deepEqual([approval.status, (await readProgress(f.root)).progress?.title], ['pending', 'Planned progress']);
  await f.secretary('recover', 'configure', { identity: 'replacement' }); await absentRecovery();
});
async function restartFixture(t: TestContext) {
  const plugin = createAsAiHasWrittenPlugin();
  let restart = async () => {};
  const f = await fixture(t, { chief: { approvalMode: 'auto-all' } }, undefined, {
    ...plugin, activate(context) {
      const call = context.host.callCapability;
      return plugin.activate({ ...context, host: { ...context.host, async callCapability<T>(...args: Parameters<typeof call>) {
        if (args[0] === 'hikoo.core' && args[1] === 'app.restart') await restart();
        return call<T>(...args);
      } } });
    },
  });
  await f.secretary('chief', 'setChief');
  const { session: { sessionId, recordId } } = await f.start('chief');
  const begin = t.mock.method(SecretarySlot.prototype, 'beginIntentionalRestart');
  const failures = t.mock.method(ChannelBridge.prototype, 'onSecretaryFailure');
  const entered = deferred<string>(), release = deferred<'disconnected' | 'incomplete' | 'completed'>();
  t.after(() => release.resolve('disconnected'));
  const call = Members.prototype.call;
  const send = t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method !== 'harness.send' || params.sessionId !== sessionId) return call.call(this, method, params);
    entered.resolve(String(params.messageId));
    const outcome = await release.promise;
    if (outcome === 'completed') return { accepted: true, complete: true, text: 'Final reply' };
    if (outcome === 'incomplete') return { accepted: true, complete: false, text: 'Partial reply' };
    throw unavailable('Fixture disconnected.');
  });
  const { messageId } = await f.secretary<{ messageId: string }>('chief', 'chat.send', { text: 'Restart the app' });
  assert.equal(await entered.promise, messageId);
  const prepare = (mock: () => Promise<void> = async () => {}) => {
    restart = mock;
    return f.tool(recordId!, 'prepare_restart', { handoffNote: 'Resume the work', restartNow: true });
  };
  return { ...f, prepare, release, failures, send, sessionId, messageId,
    pendingFile: join(f.dir, 'items', 'chief', 'pending-turns.json'),
    slot: () => begin.mock.calls[0].this as SecretarySlot,
    terminal: (type: 'turn-failed' | 'session-closed') => {
      if (type === 'session-closed') f.live.delete(sessionId!);
      f.emit(sessionId, { type, messageId, error: 'Fixture disconnected.', reason: 'Fixture disconnected.' });
    },
  };
}

for (const ending of ['session-closed', 'turn-failed', 'disconnected', 'incomplete', 'completed'] as const) {
  test(`intentional secretary restart handles ${ending}`, async t => {
    const f = await restartFixture(t);
    assert.deepEqual(await f.prepare(), { saved: true, restarted: true });
    if (ending === 'session-closed' || ending === 'turn-failed') {
      f.terminal(ending);
      await until(async () => stat(f.pendingFile).then(() => false, error => error.code === 'ENOENT'));
      f.release.resolve('disconnected');
    } else f.release.resolve(ending);
    await until(async () => !(await f.state('chief')).session.busy);
    await assert.rejects(stat(f.pendingFile), { code: 'ENOENT' });
    const { chat } = await f.state('chief');
    assert.equal(chat.filter(row => row.kind === 'turn-failed').length, 0);
    assert.equal(f.failures.mock.callCount(), 0);
    assert.deepEqual(chat.filter(row => row.role === 'secretary').map(row => row.text), ending === 'completed' ? ['Final reply'] : []);
  });
}

for (const terminalFirst of [true, false]) {
  test(`a rejected restart reports one failure with the terminal event arriving ${terminalFirst ? 'before' : 'after'} rejection`, async t => {
    const f = await restartFixture(t);
    await assert.rejects(f.prepare(async () => {
      if (terminalFirst) {
        f.terminal('turn-failed');
        await f.slot()['store'].queue.run(async () => {});
        assert.equal((await f.state('chief')).chat.filter(row => row.kind === 'turn-failed').length, 0);
      }
      throw unavailable('Fixture restart rejected.');
    }), /Fixture restart rejected/);
    if (!terminalFirst) f.terminal('session-closed');
    f.release.resolve('disconnected');
    await until(async () => !(await f.state('chief')).session.busy && f.failures.mock.callCount() > 0);
    await f.slot()['store'].queue.run(async () => {});
    assert.equal((await f.state('chief')).chat.filter(row => row.kind === 'turn-failed').length, 1);
    assert.deepEqual(f.failures.mock.calls.map(call => call.arguments.slice(0, 2)), [['chief', f.messageId]]);
    await assert.rejects(stat(f.pendingFile), { code: 'ENOENT' });
  });
}

test('secretary disposal clears the confirmed restart turn and keeps the queued turn for cold start', async t => {
  const f = await restartFixture(t);
  const queued = await f.secretary<{ messageId: string }>('chief', 'chat.send', { text: 'Keep this question' });
  assert.deepEqual(await f.prepare(), { saved: true, restarted: true });
  const slot = f.slot();
  const bootPending = deferred<PersistedTurn[]>();
  const boot = SecretarySlot.prototype.bootAutoStart;
  t.mock.method(SecretarySlot.prototype, 'bootAutoStart', async function (this: SecretarySlot, ...args: Parameters<typeof boot>) {
    bootPending.resolve(await this.item.readPendingTurns());
    return boot.apply(this, args);
  });
  const entered = deferred(), releaseQueue = deferred();
  const holding = slot['store'].queue.run('other-workspace', async () => {
    entered.resolve();
    await releaseQueue.promise;
  });
  let reload: Promise<void> | undefined;
  try {
    await entered.promise;
    f.terminal('session-closed');
    reload = f.reload();
    await until(() => slot.isDisposed);
  } finally {
    releaseQueue.resolve();
    f.release.resolve('disconnected');
    await Promise.all([holding, reload]);
  }
  assert.deepEqual((await bootPending.promise).map(turn => turn.messageId), [queued.messageId]);
  const sentIds = () => f.send.mock.calls.filter(call => call.arguments[0] === 'harness.send')
    .map(call => call.arguments[1]?.messageId);
  await until(async () => sentIds().includes(queued.messageId) && !(await f.state('chief')).session.busy);
  assert.equal(sentIds().filter(id => id === f.messageId).length, 1);
  assert.equal((await f.state('chief')).chat.some(row => row.text.includes('待处理事项已取消')), false);
  assert.equal(f.failures.mock.callCount(), 0);
});

test('secretary group approvals persist inherited, overridden and cleared avatars', async t => {
  const f = await fixture(t, { writer: { approvalMode: 'manual' } });
  const recordId = (await f.start('writer')).session.recordId!;
  const local = 'avatar://template.png', remote = 'https://example.invalid/team.webp', templateId = 'avatar-template';
  await f.rpc('templates.save', { id: templateId, group: { ...group, avatar: local } });
  const propose = (workspaceId: string, avatar?: string | null) =>
    f.tool<{ approval: SecretaryApproval }>(recordId, 'propose_create_group', {
      workspaceId, templateId, startMode: 'none', ...(avatar === undefined ? {} : { group: { avatar } }),
    });

  await f.workspace('invalid', { grouped: false });
  await assert.rejects(propose('invalid', 'http://example.invalid/team.png'), { code: 'INVALID_ARGUMENT' });
  const drafts = [];
  for (const [workspaceId, avatar, expected] of [
    ['inherit', undefined, local], ['replace', remote, remote], ['clear-empty', '', undefined], ['clear-null', null, undefined],
  ] as const) {
    await f.workspace(workspaceId, { grouped: false });
    const { approval } = await propose(workspaceId, avatar);
    drafts.push({ workspaceId, id: approval.id, expected });
  }
  await f.reload();
  for (const { workspaceId, id, expected } of drafts) {
    const { approval } = await f.secretary<{ approval: SecretaryApproval }>('writer', 'approvals.approve', { id });
    assert.equal(approval.status, 'approved');
    const { group } = await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId });
    assert.equal(group.avatar, expected, workspaceId);
  }
});

test('secretary group actions forward avatar writes and clears', async t => {
  const f = await fixture(t, { writer: { approvalMode: 'auto-all' } }), workspaceId = 'action-team';
  await f.workspace(workspaceId, { grouped: false });
  const recordId = (await f.start('writer')).session.recordId!;
  for (const [action, avatar] of [
    ['groups.create', 'avatar://created.png'], ['groups.update', 'https://example.invalid/updated.webp'], ['groups.update', null],
  ] as const) {
    const result = await f.tool<{ applied: boolean }>(recordId, 'invoke_hikoo_action', {
      action, params: { workspaceId, group: { ...group, avatar } },
    });
    assert.equal(result.applied, true);
    const saved = await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId });
    assert.equal(saved.group.avatar, avatar ?? undefined);
  }
});

test('H-5 discovers setup resources and executes create and team approvals', { timeout: 5000 }, async t => {
  const push = t.mock.method(ChannelBridge.prototype, 'onSecretaryMessage', () => {}), lastPush = () => push.mock.calls.at(-1)?.arguments[1] ?? '';
  const f = await fixture(t, { chief: {}, h5: {} }), secretaryId = 'h5';
  await f.workspace('free', { grouped: false });
  const recordId = (await f.start(secretaryId)).session.recordId!, tool = <T>(name: string, args?: Document) => f.tool<T>(recordId, name, args);
  await f.secretary(secretaryId, 'configure', { approvalMode: 'auto-routine' });
  const fallback = { mode: 'prompt', maxWaitHours: 12 }, fallbackIdentities = ['replacement'];
  const display = { overrideName: '架构{identity}', overrideAvatar: 'avatar://review.png',
    fallbackIdentityHints: { replacement: { name: '备用', model: 'backup-model' } } };
  await f.rpc('groups.update', { workspaceId: 'main', group: {
    ...group, fallback, members: group.members.map(member => ({ ...member, fallbackIdentities, permissionMode: 'edits', ...display })),
  } });
  const { id: templateId } = await f.rpc<{ id: string }>('templates.extract', {
    workspaceId: 'main', name: 'Extracted', description: 'Portable', userTags: [' 研发 ', '研发', '审校'], });
  const { workspaces, templates: saved, identities } = await tool<Record<'workspaces' | 'templates' | 'identities', { id: string }[]>>('list_setup_resources');
  assert.deepEqual([workspaces, saved, identities].map(rows => rows.map(row => row.id)), [['free'], [templateId], ['worker', 'test-cli']]);
  assert.deepEqual(f.called('identities.list').at(-1), { includeDefault: true });
  const draftInput = { workspaceId: 'free', templateId, initialTask: { title: 'First task' }, startMode: 'none' };
  const { approval: draft } = await tool<{ approval: SecretaryApproval }>('propose_create_group', draftInput); assert.equal(draft.status, 'pending');
  await f.reload();
  const pending = (await f.state(secretaryId)).approvals.find(approval => approval.id === draft.id);
  assert.deepEqual(pending?.createGroup?.group.members[0].fallbackIdentityHints, display.fallbackIdentityHints);
  assert.equal(pending?.createGroup?.group.members[0].permissionMode, 'edits');
  assert.equal(pending?.summaryText, undefined);
  assert.match(lastPush(), /新建项目组/u);
  assert.equal((await f.rpc<{ secretaries: SecretarySummary[] }>('secretary.list')).secretaries.find(row => row.id === secretaryId)?.pendingApprovals, 1);
  await f.rpc('templates.save', { id: templateId, group: { ...group, name: 'Changed' } });
  const { templates } = await f.rpc<{ templates: { userTags: string[]; source: string }[] }>('templates.list');
  assert.deepEqual([templates[0].userTags, templates[0].source], [['研发', '审校'], 'local']);
  for (const userTags of [['长'.repeat(41)], Array.from({ length: 33 }, (_, i) => String(i))])
    await assert.rejects(f.rpc('templates.save', { group, userTags }), { code: 'INVALID_ARGUMENT' });
  const { approval: created } = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id: draft.id });
  assert.deepEqual([created.status, created.result?.workspaceId, created.result?.initialTaskId, created.result?.startedMembers], ['approved', 'free', 'step-1', []]);
  const createdGroup = (await f.rpc<{ group: ProjectGroup }>(
    'groups.get', { workspaceId: 'free' })).group;
  const { overrideName, overrideAvatar, fallbackIdentityHints } = createdGroup.members[0];
  assert.deepEqual([createdGroup.name, createdGroup.fallback, createdGroup.members[0].fallbackIdentities, { overrideName, overrideAvatar, fallbackIdentityHints }],
    ['Extracted', fallback, fallbackIdentities, display]);
  assert.equal(createdGroup.members[0].permissionMode, 'edits');
  const propose = (workspaceId: string) => f.tool<{ approval: SecretaryApproval }>('lead', 'propose_team_plan', { reason: '补充成员',
    members: [{ id: 'helper', name: 'Helper', harness: 'test-cli', role: 'Review', worktrees: [{ repoId: 'repo', branch: 'review' }], start: false }],
  }, groupCaller(workspaceId));
  await assert.rejects(propose('main'), { details: { code: 'SECRETARY_NOT_BOUND' } });
  const { approval: { id: proposalId } } = await propose('free');
  const decide = (id: string, approve: boolean) => tool<{ approval: SecretaryApproval }>('decide_team_proposal',
    { workspaceId: 'free', proposalId: id, approve, note: 'Confirmed' });
  const checkUserOnly = () => Promise.all([true, false].map(approve => assert.rejects(decide(proposalId, approve), forbidden)));
  const proposal = (await f.state(secretaryId)).chat.find(row => row.kind === 'team-plan' && row.text.includes(proposalId)); assert.equal(proposal?.role, 'system');
  assert.deepEqual(proposal?.teamProposal, { workspaceId: 'free', groupName: 'Extracted', proposalId, proposedByName: 'Lead', memberCount: 1, userOnly: true });
  assert.doesNotMatch(proposal!.text, /[（(]free[)）]/u); assert.match(lastPush(), /^\[需您处理 · 待您审批\].*理由：补充成员。请在 Hikoo 中确认处理。$/u);
  await checkUserOnly(); await f.secretary(secretaryId, 'configure', { approvalMode: 'auto-all' });
  await checkUserOnly(); assert.equal((await f.state(secretaryId)).approvals.find(row => row.id === proposalId)?.userOnly, true);
  const approvalsFile = join(f.dir, 'items', secretaryId, 'approvals.json');
  const stored = JSON.parse(await readFile(approvalsFile, 'utf8')) as SecretaryApproval[];
  await writeJsonAtomic(approvalsFile, stored.map(row => row.id === proposalId ? { ...row, userOnly: undefined } : row)); await checkUserOnly();
  const automatic = (await propose('free')).approval; assert.match(lastPush(), /^\[抄送 · 发给秘书\] 「Extracted」收到 1 人组队方案（理由：补充成员）。秘书正在审核处理/u);
  assert.deepEqual((await decide(automatic.id, true)).approval.result?.addedMembers, ['helper']);
  await tool('escalate_to_user', { workspaceId: 'free', summary: '仍待确认。。' }); assert.equal(lastPush(), '[需您关注 · 超时空闲提醒] 「Extracted」：仍待确认。请在 Hikoo 中确认处理。');
  assert.equal(f.calls.some(call => call.method === 'branches.create' || call.method === 'worktrees.create'), false);
});

test('auto-all team plans preserve elevated permissions across reload and older user-only plans still require the user', async t => {
  const secretaryId = 'planner';
  const f = await fixture(t, { [secretaryId]: { approvalMode: 'auto-all' } });
  await f.bind(secretaryId, 'main');
  await f.start(secretaryId);
  const member = { id: 'helper', name: 'Helper', identity: 'worker', role: '', start: false, permissionMode: 'full-access' } as const;
  const propose = (members: TeamPlanMemberSpec[]) =>
    f.tool<{ approval: SecretaryApproval }>('lead', 'propose_team_plan', { members }, groupCaller('main'));
  await assert.rejects(propose([{ ...member, fallbackIdentities: ['worker'] }]),
    { code: 'INVALID_ARGUMENT', details: { code: 'FALLBACK_SELF_IDENTITY', memberId: 'helper', identity: 'worker' } });
  assert.deepEqual((await f.state(secretaryId)).approvals, []);

  const { approval } = await propose([
    { ...member, fallbackIdentities: ['replacement', 'pending', 'replacement'] },
    { ...member, id: 'editor', permissionMode: 'edits' },
  ]);
  const stored = JSON.parse(await readFile(join(f.dir, 'items', secretaryId, 'approvals.json'), 'utf8')) as SecretaryApproval[];
  const helper = stored.find(row => row.id === approval.id)?.teamPlan?.members.find(row => row.id === member.id);
  assert.deepEqual(helper?.fallbackIdentities, ['replacement', 'pending']);
  assert.equal(helper?.permissionMode, 'full-access');
  assert.equal(approval.summaryText, undefined);
  assert.equal(approval.userOnly, false);
  await until(async () => !(await f.state(secretaryId)).session.busy);
  await f.secretary(secretaryId, 'configure', { approvalMode: 'auto-routine' });
  const { approval: manual } = await propose([{ ...member, id: 'manual-helper' }]);
  assert.equal(manual.userOnly, true);
  await until(async () => !(await f.state(secretaryId)).session.busy);
  await f.secretary(secretaryId, 'configure', { approvalMode: 'auto-all' });
  await f.reload();
  const { session: { recordId } } = await f.start(secretaryId);
  const decide = (proposalId: string) => f.tool<{ approval: SecretaryApproval }>(recordId!, 'decide_team_proposal',
    { workspaceId: 'main', proposalId, approve: true });
  await assert.rejects(decide(manual.id), forbidden);
  await assert.rejects(decide(approval.id), forbidden);
  const { approval: approved } = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, 'approvals.approve', { id: approval.id });
  assert.deepEqual(approved.result?.addedMembers, ['helper', 'editor']);
  const { group } = await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId: 'main' });
  assert.deepEqual(group.members.find(row => row.id === 'helper')?.fallbackIdentities, ['replacement', 'pending']);
  assert.equal(group.members.find(row => row.id === 'helper')?.permissionMode, 'full-access');
  assert.equal(group.members.find(row => row.id === 'editor')?.permissionMode, 'edits');
});

test('an active auto-all team review can approve its permissions and fallback chain', async t => {
  const id = 'planner';
  const f = await fixture(t, { [id]: { approvalMode: 'auto-all' } });
  await f.bind(id, 'main');
  const { session } = await f.start(id);
  const entered = deferred(), release = deferred<Document>();
  t.after(() => release.resolve({ accepted: true, complete: true }));
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send' && String(params.text).includes('组队方案')) {
      entered.resolve();
      return release.promise;
    }
    return call.call(this, method, params);
  });
  const spec = { id: 'helper', name: 'Helper', identity: 'worker', role: '', start: false,
    permissionMode: 'full-access', fallbackIdentities: ['replacement'] };
  const { approval } = await f.tool<{ approval: SecretaryApproval }>('lead', 'propose_team_plan', { members: [spec] }, groupCaller('main'));
  await entered.promise;
  const { approval: approved } = await f.tool<{ approval: SecretaryApproval }>(session.recordId!, 'decide_team_proposal', {
    workspaceId: 'main', proposalId: approval.id, approve: true,
  });
  release.resolve({ accepted: true, complete: true });
  assert.deepEqual(approved.result?.addedMembers, ['helper']);
  const { group } = await f.rpc<{ group: ProjectGroup }>('groups.get', { workspaceId: 'main' });
  const member = group.members.find(row => row.id === 'helper');
  assert.deepEqual([member?.permissionMode, member?.fallbackIdentities], ['full-access', ['replacement']]);
});

test('a cold start hands an unresolved team proposal back even when its old turn lacks proposal metadata', async t => {
  const id = 'planner';
  const f = await fixture(t, { [id]: { approvalMode: 'auto-all' } });
  await f.bind(id, 'main');
  const started = deferred(), release = deferred<Document>();
  t.after(() => release.resolve({ accepted: true, complete: true }));
  const call = Members.prototype.call;
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method === 'harness.send' && String(params.text).includes('组队方案')) {
      started.resolve();
      return release.promise;
    }
    return call.call(this, method, params);
  });
  const { approval } = await f.tool<{ approval: SecretaryApproval }>('lead', 'propose_team_plan', {
    members: [{ id: 'helper', name: 'Helper', identity: 'worker', role: '', start: false }],
  }, groupCaller('main'));
  await started.promise;
  const list = async () => (await f.rpc<{ secretaries: SecretarySummary[] }>('secretary.list')).secretaries.find(row => row.id === id);
  assert.equal(approval.userOnly, false);
  assert.equal((await list())?.pendingApprovals, 0);
  const pendingFile = join(f.dir, 'items', id, 'pending-turns.json');
  const turns = JSON.parse(await readFile(pendingFile, 'utf8')) as Array<{ teamProposal?: { proposalId: string } }>;
  assert.equal(turns[0]?.teamProposal?.proposalId, approval.id);
  await writeJsonAtomic(pendingFile, turns.map(({ teamProposal: _, ...turn }) => turn));
  f.live.clear();
  await f.reload();
  await until(async () => (await f.state(id)).approvals.find(row => row.id === approval.id)?.userOnly === true);
  assert.equal((await list())?.pendingApprovals, 1);
});

test('group member RPCs and templates preserve explicit access and distinguish the engine default from legacy fallback', async t => {
  const f = await fixture(t), home = dirname(f.dir), groupId = 'main';
  await writeResource(home, 'identity', 'worker', { permissionMode: 'full-access' });
  const tool = <T>(method: string, params: Document = {}) => f.tool<T>('lead', method, params, groupCaller(groupId));
  const helper = { id: 'helper', name: 'Helper', identity: 'worker', role: 'Review', start: false, permissionMode: 'read-only' };
  await tool('add_member', helper);
  await assert.rejects(tool('configure_member', { memberId: 'lead', permissionMode: null }), forbidden);
  await tool('configure_member', { memberId: 'helper', permissionMode: 'full-access' });
  await tool('add_member', { ...helper, id: 'editor', permissionMode: 'edits' });
  assert.deepEqual((await readGroup(f.root))?.members.map(row => row.permissionMode), [undefined, 'full-access', 'edits']);
  await tool('configure_member', { memberId: 'helper', permissionMode: 'read-only' });
  await tool('configure_member', { memberId: 'editor', remove: true });
  await f.rpc('groups.update', { workspaceId: groupId, group: { ...(await readGroup(f.root))!, leadFullControl: false } });
  await assert.rejects(tool('add_member', { ...helper, id: 'new', permissionMode: 'edits' }),
    { ...forbidden, details: { code: 'LEAD_FULL_CONTROL_DISABLED' } });
  await assert.rejects(tool('configure_member', { memberId: 'helper', permissionMode: 'full-access' }),
    { ...forbidden, details: { code: 'LEAD_FULL_CONTROL_DISABLED' } });
  await f.rpc('groups.update', { workspaceId: groupId, group: { ...(await readGroup(f.root))!, leadFullControl: true } });
  await tool('add_member', { ...helper, id: 'new', permissionMode: undefined });
  const modes = async () => (await tool<{ members: { id: string; permissionMode?: string; legacyPermissionMode?: string }[] }>('list_members'))
    .members.map(({ id, permissionMode, legacyPermissionMode }) => [id, permissionMode, legacyPermissionMode]);
  assert.deepEqual(await modes(), [['lead', undefined, 'full-access'], ['helper', 'read-only', undefined], ['new', 'inherit', undefined]]);
  const savedGroup = (await readGroup(f.root))!;
  assert.deepEqual(savedGroup.members.map(row => row.permissionMode), [undefined, 'read-only', 'inherit']);
  const { id } = await f.rpc<{ id: string }>('templates.save', { group: savedGroup });
  const { templates } = await f.rpc<{ templates: { id: string; members: Document[] }[] }>('templates.list');
  assert.deepEqual(templates.find(row => row.id === id)?.members.map(row => row.permissionMode), [undefined, 'read-only', undefined]);

  const root = await f.workspace('setup', { grouped: false });
  await f.rpc('groups.create', { workspaceId: 'setup', group: { ...group, members: [{ ...group.members[0], permissionMode: '' }] } });
  assert.equal((await readGroup(root))?.members[0].permissionMode, 'inherit');
  await f.rpc('groups.update', { workspaceId: 'setup', group: { ...group, members: [{ ...group.members[0], permissionMode: 'edits' }] } });
  assert.equal((await readGroup(root))?.members[0].permissionMode, 'edits');
  await f.rpc('groups.update', { workspaceId: 'setup', group: { ...group, members: [{ ...group.members[0], permissionMode: null }] } });
  assert.equal((await readGroup(root))?.members[0].permissionMode, 'inherit');
});

test('host identity migration pins only seats and secretaries currently using that legacy permission', async t => {
  const f = await fixture(t, { old: {}, explicit: {} }), home = dirname(f.dir);
  await writeResource(home, 'identity', 'worker', { permissionMode: 'read-only' });
  await writeResource(home, 'identity', 'other', { harness: 'test-cli', permissionMode: 'edits' });
  const lead = group.members[0];
  await writeGroup(f.root, { ...group, maxAutoForwards: 3, members: [lead,
    { ...lead, id: 'covered-origin', identity: 'replacement', fallbackOrigin: { identity: 'worker' } },
    { ...lead, id: 'current-wins', identity: 'other', fallbackOrigin: { identity: 'worker' } },
    { ...lead, id: 'explicit', permissionMode: 'inherit' },
  ] });
  const registry = new SecretaryStore(home);
  await registry.saveConfig({ ...await registry.requireConfig('old'), identity: 'replacement', fallbackOrigin: { identity: 'worker' }, permissionMode: undefined });
  await registry.saveConfig({ ...await registry.requireConfig('explicit'), permissionMode: 'inherit' });
  const input = { identityId: 'worker' };
  await assert.rejects(f.rpc('groups.pinLegacyIdentityPermission', input), forbidden);
  const core = { callerKind: 'host', callerId: 'vortex.core' } as const;
  await f.rpc('groups.pinLegacyIdentityPermission', input, core);
  const saved = (await readGroup(f.root))!, pinned = saved.members;
  assert.equal(saved.maxAutoForwards, 3);
  assert.deepEqual(pinned.map(row => [row.id, row.permissionMode]),
    [['lead', 'read-only'], ['covered-origin', 'read-only'], ['current-wins', undefined], ['explicit', 'inherit']]);
  assert.equal((await registry.requireConfig('old')).permissionMode, 'read-only');
  assert.equal((await registry.requireConfig('explicit')).permissionMode, 'inherit');
  await f.rpc('groups.pinLegacyIdentityPermission', input, core);
  assert.deepEqual((await readGroup(f.root))?.members, pinned);
  await writeResource(home, 'identity', 'worker', { permissionMode: undefined });
  await f.start('old');
  assert.equal(f.called('sessions.open').at(-1)?.permissionMode, 'read-only');
});

test('secretary persists typed channel warnings and failures with their delivery details', async t => {
  const pluginId = 'fixture-channel', accountLabel = 'Ops';
  const f = await fixture(t, { writer: {} }, {
    id: pluginId,
    call(method, params) {
      if (method === 'channel.status') return { pluginId, displayName: 'Fixture', accounts: [
        { accountId: 'desk', label: accountLabel, enabled: true, secretaryId: 'writer',
          bindings: [{ externalChatId: 'private', target: { kind: 'secretary' } }] },
      ] };
      assert.equal(method, 'channel.deliver');
      if (params.text === 'reply-with-warning')
        return { delivered: true, externalMessageIds: ['sent'], warnings: ['Attachment shared as a link.'] };
      throw failedPrecondition('private provider message', { code: 'NOT_SENT', deliveryUncertain: false });
    },
  });
  const { session } = await f.start('writer');
  const warning = 'Fixture · Attachment shared as a link.';
  const failure = 'Fixture · Ops · 回复没发出，所选服务暂未接收请求。';
  for (const [reply, text] of [['reply-with-warning', warning], ['reply-with-failure', failure]]) {
    f.emit(session.sessionId!, { type: 'async-reply', replyId: reply, text: reply });
    await until(async () => (await f.state('writer')).chat.some(row => row.role === 'system' && row.text === text));
  }
  const { chat } = await f.state('writer');
  const delivery = chat.filter(row => row.text === warning || row.text === failure);
  assert.deepEqual(delivery.map(({ kind, text, channelDelivery }) => ({ kind, text, channelDelivery })), [
    { kind: 'channel-delivery-warning', text: warning, channelDelivery: { channelName: 'Fixture', accountLabel, reason: warning, muted: false } },
    { kind: 'channel-delivery-failed', text: failure,
      channelDelivery: { code: 'NOT_SENT', channelName: 'Fixture', accountLabel, reason: '所选服务暂未接收请求', muted: true } },
  ]);
  await f.reload();
  assert.deepEqual((await f.state('writer')).chat.filter(row => row.text === warning || row.text === failure), delivery);
});

test('reply completion is emitted once after persistence, and only normal automated patrols are marked routine', { timeout: 8000 }, async t => {
  const plugin = createAsAiHasWrittenPlugin();
  const completions: Document[] = [];
  const f = await fixture(t, { watch: { name: 'Ops' } }, undefined, {
    ...plugin,
    activate(context) {
      return plugin.activate({ ...context, host: { ...context.host,
        emitEvent(topic, payload) {
          if (topic === PLUGIN_ID + '.secretary.replyCompleted') completions.push(payload as Document);
          context.host.emitEvent(topic, payload);
        },
      } });
    },
  });
  const secretaryId = 'watch', workspaceId = 'main';
  const configure = t.mock.method(Secretary.prototype, 'configure');
  await f.secretary(secretaryId, 'configure', { patrolIntervalMinutes: 1, approvalMode: 'manual' });
  const service = configure.mock.calls[0].this as Secretary;
  await f.bind(secretaryId, workspaceId);
  const { session: { recordId, sessionId } } = await f.start(secretaryId);
  const normal = '巡检完成，各组正常。';
  const original = Members.prototype.call;
  let scenario = 'user';
  t.mock.method(Members.prototype, 'call', async function (this: Members, method: string, params: Document = {}) {
    if (method !== 'harness.send') return original.call(this, method, params);
    if (scenario === 'question') {
      const result = await f.tool<Document>(recordId!, 'ask_user', {
        questions: [{ id: 'q', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      });
      assert.equal(result.reason, 'background_turn');
    } else if (scenario === 'approval') {
      const { approval } = await f.tool<{ approval: SecretaryApproval }>(recordId!, 'propose_group_message',
        { workspaceId, text: 'Needs approval' });
      assert.equal(approval.status, 'pending');
    } else if (scenario === 'escalation') {
      assert.deepEqual(await f.tool(recordId!, 'escalate_to_user', { workspaceId, summary: 'Needs a person' }), { ok: true });
    }
    const text = scenario === 'alert' ? '有 1 个项目组阻塞。' : normal;
    return { accepted: true, complete: scenario !== 'incomplete', text };
  });
  const checkReply = async (count: number, routine: boolean) => {
    await until(async () => completions.length === count && !(await f.state(secretaryId)).session.busy);
    const latest = completions.at(-1)!;
    const row = (await f.state(secretaryId)).chat.find(row => row.id === latest.messageId);
    assert.ok(row);
    assert.deepEqual(latest, {
      secretaryId, secretaryName: 'Ops', messageId: row.id, seq: row.seq, text: row.text, autoPatrolRoutine: routine,
    });
  };
  await f.secretary(secretaryId, 'chat.send', { text: 'User prompted a check' });
  await checkReply(1, false);
  for (const [i, kind] of ['routine', 'alert', 'question', 'approval', 'incomplete', 'escalation', 'input-issue'].entries()) {
    scenario = kind;
    const id = 'copy-' + i;
    await appendEvent(workspacePaths(f.root).events, { id, seq: i + 1, ts: new Date().toISOString(), type: 'message',
      from: 'lead', text: 'Patrol context', mentions: [], rootUserMessageId: id, xSecretaryCc: [secretaryId] });
    if (kind === 'input-issue')
      await f.rpc('progress.set', { workspaceId, progress: { title: 'Blocked', status: 'blocked' } });
    assert.equal(await service.runPatrolCheck(secretaryId), true, kind);
    await checkReply(i + 2, kind === 'routine');
  }

  const asynchronous = { type: 'async-reply', replyId: 'async-1', text: 'Background reply' } as const;
  f.emit(sessionId!, asynchronous);
  f.emit(sessionId!, asynchronous);
  await checkReply(9, false);
  await f.reload();
  await until(async () => (await f.state(secretaryId)).session.sessionId === sessionId);
  f.emit(sessionId!, asynchronous);
  const errors = deferred();
  const release = deferred();
  const hasAsyncReply = SecretaryItemStore.prototype.hasAsyncReply;
  t.mock.method(SecretaryItemStore.prototype, 'hasAsyncReply', async function (this: SecretaryItemStore, replyId: string) {
    if (replyId === 'async-cancelled') { errors.resolve(); await release.promise; }
    return hasAsyncReply.call(this, replyId);
  });
  f.emit(sessionId!, { ...asynchronous, replyId: 'async-cancelled' });
  try {
    await errors.promise;
    f.emit(sessionId!, { type: 'session-closed', reason: 'Switched session' });
  } finally {
    release.resolve();
  }
  await until(async () => (await f.state(secretaryId)).session.sessionId !== sessionId);
  const chat = (await f.state(secretaryId)).chat;
  assert.equal(chat.filter(row => row.asyncReplyId === asynchronous.replyId).length, 1);
  assert.equal(chat.some(row => row.asyncReplyId === 'async-cancelled'), false);
  assert.equal(completions.length, 9);
});

async function patrolNotifications(t: TestContext) {
  const plugin = createAsAiHasWrittenPlugin();
  const completions: Document[] = [];
  const f = await fixture(t, { watch: {} }, undefined, {
    ...plugin,
    activate(context) {
      return plugin.activate({ ...context, host: { ...context.host,
        emitEvent(topic, payload) {
          if (topic === PLUGIN_ID + '.secretary.replyCompleted') completions.push(payload as Document);
          context.host.emitEvent(topic, payload);
        },
      } });
    },
  });
  const configure = t.mock.method(Secretary.prototype, 'configure');
  await f.secretary('watch', 'configure', { patrolIntervalMinutes: 1 });
  const service = configure.mock.calls[0].this as Secretary;
  await f.bind('watch', 'main');
  const appendPatrol = async (seq: number) => {
    const id = 'patrol-context-' + seq;
    await appendEvent(workspacePaths(f.root).events, { id, seq, ts: new Date().toISOString(), type: 'message',
      from: 'lead', text: 'Patrol context', mentions: [], rootUserMessageId: id, xSecretaryCc: ['watch'] });
    assert.equal(await service.runPatrolCheck('watch'), true);
  };
  return { ...f, completions, appendPatrol };
}

test('patrol notices allow varied normal reports and keep warnings and pending confirmation visible', { timeout: 6000 }, async t => {
  const f = await patrolNotifications(t);
  await f.start('watch');
  const original = Members.prototype.call;
  let text: string;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    return method === 'harness.send' ? Promise.resolve({ accepted: true, complete: true, text }) : original.call(this, method, params);
  });
  const reports = [
    ['巡检正常：2 个项目组均运行健康。', true],
    ['未发现异常、阻塞或问题。', true],
    ['巡检完成，发现告警。', false],
    ['巡检完成，发布窗口待确认。', false],
  ] as const;
  for (const [i, [report, routine]] of reports.entries()) {
    text = report;
    await f.appendPatrol(i + 1);
    await until(async () => f.completions.length === i + 1 && !(await f.state('watch')).session.busy);
    assert.equal(f.completions.at(-1)?.autoPatrolRoutine, routine, report);
  }
});

for (const [mode, deliveryMode, routine] of [
  ['native', 'steered', false], ['queued', 'queued', true], ['not-sent', 'not-sent', true],
] as const) {
  test('patrol completion accounts for a ' + mode + ' interjection receipt after the reply is stored', { timeout: 6000 }, async t => {
    const f = await patrolNotifications(t);
    const original = Members.prototype.call;
    const sendEntered = deferred(), reply = deferred<Document>(), steerEntered = deferred(), steerReceipt = deferred<Document>();
    const text = '巡检完成，各组正常。';
    t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
      if (method === 'harness.listAdapters') return Promise.resolve([{ targetId: 'test-cli', capabilities: { steer: true } }]);
      if (method === 'harness.steer') {
        steerEntered.resolve();
        return steerReceipt.promise;
      }
      if (method === 'harness.send' && params?.text !== 'User interjection') {
        sendEntered.resolve();
        return reply.promise;
      }
      return original.call(this, method, params);
    });
    try {
      await f.start('watch');
      await f.appendPatrol(1);
      await sendEntered.promise;
      const interjection = f.secretary<{ deliveryMode: string }>('watch', 'chat.send', { text: 'User interjection', busyMode: 'steer' });
      await steerEntered.promise;
      reply.resolve({ accepted: true, complete: true, text });
      await until(async () => (await f.state('watch')).chat.some(row => row.role === 'secretary' && row.text === text));
      steerReceipt.resolve(mode === 'not-sent' ? { accepted: false, outcome: 'not-sent' } : { accepted: true, mode });
      assert.equal((await interjection).deliveryMode, deliveryMode);
      await until(() => f.completions.length === 1);
      assert.equal(f.completions[0].autoPatrolRoutine, routine);
    } finally {
      reply.resolve({ accepted: true, complete: true });
      steerReceipt.resolve({ accepted: false, outcome: 'not-sent' });
    }
  });
}

test('secretary persists async-reply idempotently, forwards to channels, updates metrics, and leaves pending queue untouched', async t => {
  const push = t.mock.method(ChannelBridge.prototype, 'onSecretaryMessage', () => {});
  const f = await fixture(t, { writer: {} }), call = Members.prototype.call;
  const pendingSend = deferred<{ accepted: true; complete: true; text: string }>();
  let holdNextSend = false, sendEntered = false;
  t.mock.method(Members.prototype, 'call', function (this: Members, method: string, params?: Document) {
    if (method === 'harness.send' && holdNextSend) {
      holdNextSend = false;
      sendEntered = true;
      return pendingSend.promise;
    }
    return call.call(this, method, params);
  });
  const started = await f.start('writer');
  const sessionId = started.session.sessionId!;
  const asyncEvent = {
    type: 'async-reply' as const,
    replyId: 'ag-async:conv-1:100',
    text: 'Background task conclusion',
    servedModel: 'gemini-3',
    metrics: { model: 'gemini-3', contextUsedTokens: 4200, contextWindowTokens: 1_000_000, contextPercent: 0 },
  };
  f.emit(sessionId, asyncEvent);
  f.emit(sessionId, asyncEvent);
  await until(async () => (await f.state('writer')).chat.some(row => row.asyncReplyId === asyncEvent.replyId));
  const afterFirst = await f.state('writer');
  const asyncRows = afterFirst.chat.filter(row => row.asyncReplyId === asyncEvent.replyId);
  assert.equal(asyncRows.length, 1);
  assert.deepEqual([asyncRows[0].role, asyncRows[0].kind, asyncRows[0].text], ['secretary', 'chat', 'Background task conclusion']);
  assert.equal(afterFirst.session.metrics?.contextUsedTokens, 4200);
  assert.deepEqual(push.mock.calls.map(c => c.arguments.slice(0, 3)), [['writer', 'Background task conclusion', undefined]]);
  const summary = await writerSummary(f);
  assert.deepEqual([summary.lastCompletedSeq, summary.lastCompletedAt], [asyncRows[0].seq, asyncRows[0].ts]);

  // Reload clears in-memory dedup cache; disk check must still deduplicate the same replyId.
  await f.reload();
  await until(async () => (await f.state('writer')).session.sessionId === sessionId);
  const reloadedSessionId = (await f.state('writer')).session.sessionId!;
  assert.equal(reloadedSessionId, sessionId);
  f.emit(reloadedSessionId, asyncEvent);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal((await f.state('writer')).chat.filter(row => row.asyncReplyId === asyncEvent.replyId).length, 1);
  assert.equal(push.mock.callCount(), 1);

  // An async-reply arriving while a regular turn is pending must not disturb pending-turns.json or the running turn.
  holdNextSend = true;
  const pendingFile = join(f.dir, 'items', 'writer', 'pending-turns.json');
  await f.secretary('writer', 'chat.send', { text: 'Regular question' });
  await until(() => sendEntered);
  f.emit(reloadedSessionId, { type: 'async-reply', replyId: 'ag-async:conv-1:250', text: 'Second background update' });
  await until(async () => (await f.state('writer')).chat.some(row => row.asyncReplyId === 'ag-async:conv-1:250'));
  const pendingTurns = JSON.parse(await readFile(pendingFile, 'utf8')) as PersistedTurn[];
  assert.equal(pendingTurns.length, 1);
  assert.equal(pendingTurns[0].sent, true);
  assert.equal(push.mock.callCount(), 2);

  pendingSend.resolve({ accepted: true, complete: true, text: 'Regular reply' });
  await until(async () => (await f.state('writer')).chat.some(row => row.text === 'Regular reply'));
  await assert.rejects(stat(pendingFile), { code: 'ENOENT' });
  assert.equal(push.mock.callCount(), 3);
});

test('secretary {identity} display name resolves dynamically in list while keeping stored template intact', async t => {
  assert.equal(secretaryDisplayName({ id: 'neko-sec', name: '秘书{identity}', identity: 'neko' }, '猫猫'), '秘书猫猫');
  assert.equal(secretaryDisplayName({ id: 'neko-sec', name: '秘书{identity}', identity: 'neko' }, undefined), '秘书');
  assert.equal(secretaryDisplayName({ id: 'neko-sec', name: '{identity}', identity: 'neko' }, undefined), 'neko');
  assert.equal(secretaryDisplayName({ id: 'chief', name: '管理秘书', identity: 'neko' }, '猫猫'), '管理秘书');

  const f = await fixture(t, { writer: { name: '秘书{identity}' } });
  const summary = await writerSummary(f);
  assert.equal(summary.name, '秘书Worker');
  const detail = await f.state('writer');
  assert.equal(detail.config.name, '秘书{identity}');
});
