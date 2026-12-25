import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, notFound, quotaScopeKey, timeoutError, unavailable, type HarnessTurnEvent, type QuotaState, type RpcCallContext, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, writeGroup, writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { deferred, fixtureContext, fixtureHost, fixtureMcp, fixturePlugin, groupCaller, until } from '../testing/groups.js';
import { PLUGIN_ID } from './contract.js';
import type { Secretary } from './secretary.js';
import type { SecretaryApproval, SecretarySummary } from './secretary-store.js';

type View = Awaited<ReturnType<Secretary['get']>>;

async function fixture(t: TestContext, modelFamilies = false) {
  const dir = await mkdtemp(join(tmpdir(), 'secretary-fallback-')), home = join(dir, 'home');
  const listeners = new Set<(payload: unknown) => void>(), live = new Map<string, string>();
  const sessionListeners = new Set<(payload: unknown) => void>();
  const snapshots = new Map<string, UnifiedQuotaSnapshot>(), ungranted = new Set<string>();
  const models: Record<string, string> = { primary: 'gemini-4-neon-xhigh', backup: 'claude-opus-5-5-high' };
  const harnessOf = (id: string) => modelFamilies && models[id] ? 'family-native' : id + '-cli';
  const opened: Document[] = [], closed: string[] = [], archived: string[] = [], sent: Document[] = [];
  let gate: { entered: ReturnType<typeof deferred<void>>; release: Promise<void> } | undefined, failBackup = false;
  const host = fixtureHost(async (method, params) => {
    switch (method) {
      case 'identities.list': return { identities: [], issues: [] };
      case 'harnesses.list': return { harnesses: [...ungranted].map(id => ({ id, available: true, granted: false })) };
      case 'quota.list': return { items: [...snapshots.values()] };
      case 'harness.listAdapters': return [
        { targetId: 'test-cli', ...(modelFamilies && { capabilities: { quotaBuckets: 'model-family' } }) },
        { targetId: 'dispatch-cli', capabilities: { dispatchOnly: true } },
      ];
      case 'sessions.open': {
        opened.push(params);
        const id = 'session-' + opened.length, recordId = 'record-' + opened.length;
        if (params.identity === 'backup') {
          if (failBackup) throw new Error('Backup startup failed');
          gate?.entered.resolve();
          await gate?.release;
        }
        live.set(id, recordId);
        return { id, recordId, targetId: 'test-cli', warnings: [] };
      }
      case 'harness.status':
        if (!live.has(String(params.sessionId))) throw notFound('Session was closed.');
        return { state: 'idle', nativeSessionId: 'thread' };
      case 'harness.listSessions':
        return [...live].map(([id, recordId]) => ({ id, recordId, targetId: 'test-cli', status: { state: 'idle', nativeSessionId: 'thread' } }));
      case 'harness.closeSession':
        closed.push(String(params.sessionId));
        return live.delete(String(params.sessionId));
      case 'sessions.archive':
        archived.push(String(params.recordId));
        return { archived: true };
      case 'harness.send':
        sent.push(params);
        return { accepted: true, complete: true, text: 'Completed reply' };
      default: return {};
    }
  }, { onEvent: (topic, listener) => {
    const handlers = topic === CORE_QUOTA_CHANGED_EVENT ? listeners : topic === 'harness.session.event' ? sessionListeners : undefined;
    handlers?.add(listener);
    return () => { handlers?.delete(listener); };
  } });
  for (const id of ['primary', 'backup', 'dispatch']) {
    const harness = harnessOf(id);
    await writeResource(home, 'harness', harness, { id: harness, targetId: id === 'dispatch' ? 'dispatch-cli' : 'test-cli', entryPath: process.execPath });
    await writeResource(home, 'identity', id, { harness, name: id, ...(modelFamilies && models[id] && { model: models[id] }) });
  }
  const { rpc, reload } = await fixturePlugin(t, fixtureContext(home, host, dir));
  const target = { secretaryId: 'writer' };
  function quota(id: string, state: QuotaState) {
    const scope = 'harness' as const, scopeId = harnessOf(id);
    const bucket = modelFamilies ? id === 'primary' ? 'gemini' : 'claude' : undefined;
    const snapshot = { scope, scopeId, bucket, state, checkedAt: new Date().toISOString(), source: 'harness-event' } as const;
    snapshots.set(quotaScopeKey({ scope, id: scopeId, bucket }), snapshot);
    for (const listener of listeners) listener({ scope, scopeId, bucket, snapshot });
  }
  return { home, rpc, reload, quota, target, opened, closed, archived, sent, ungranted, host,
    emit: (sessionId: string, event: HarnessTurnEvent) => sessionListeners.forEach(handler => handler({ sessionId, event })),
    recoveryPath: join(home, 'secretary', 'items', 'writer', 'recovery.json'),
    installIdentity: (id: string) => writeResource(home, 'identity', id, { harness: 'backup-cli' }),
    create: (settings: Document = {}) => rpc('secretary.create', { id: 'writer', identity: 'primary', enabled: true, fallbackIdentities: ['backup'], ...settings }),
    state: () => rpc<View>('secretary.get', target),
    blockBackup: () => {
      const entered = deferred(), release = deferred();
      gate = { entered, release: release.promise };
      return { entered: entered.promise, unblock: () => release.resolve() };
    },
    failBackup: (fail: boolean) => { failBackup = fail; },
  };
}

test('secretary runtime fallback retains the queued message identity and supports explicit restoration', async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  const started = await f.rpc<View>('secretary.session.start', f.target);
  const call = f.host.callCapability, failed = t.mock.fn();
  const error = "API Error: 400 Model 'fixture' isn't included in subscribed plan";
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params && params.sessionId === started.config.sessionId) {
      failed(params.messageId, params.text);
      return { accepted: true, complete: false, error };
    }
    return call(...args);
  });
  const original = await f.rpc<{ messageId: string }>('secretary.chat.send', { ...f.target, text: 'Finish the same request' });
  await until(async () => (await f.state()).chat.some(row => row.replyToMessageId === original.messageId && row.text === 'Completed reply'));
  assert.deepEqual(failed.mock.calls.map(row => row.arguments), [[original.messageId, 'Finish the same request']]);
  assert.equal(f.sent.filter(row => row.messageId === original.messageId).length, 1);
  assert.equal((await f.state()).config.fallbackRun?.originRuntimeFault?.kind, 'model_unsupported');
  f.quota('primary', 'ok');
  assert.equal((await f.state()).fallbackStatus?.originAutoRestoreReady, false);
  await f.rpc('secretary.fallback.restore', f.target);
  assert.equal((await f.state()).config.identity, 'primary');
  assert.equal((await f.state()).config.fallbackRun, undefined);
  assert.equal((await f.state()).chat.find(row => row.text.includes('已切回原身份'))?.kind, undefined);
});

test('secretary keeps dispatching on the original identity after local IPC failures', async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  const { session } = await f.rpc<View>('secretary.session.start', f.target);
  const call = f.host.callCapability;
  const faults = [timeoutError('Local RPC timed out'), unavailable('Background service closed', { code: 'DAEMON_STOPPED' })];
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && session.sessionId && params?.sessionId === session.sessionId && faults.length) {
      f.emit(session.sessionId, { type: 'turn-failed', messageId: String(params.messageId), error: 'Request failed' });
      throw faults.shift();
    }
    return call(...args);
  });
  for (let index = 1; index <= 2; index++) {
    await f.rpc('secretary.chat.send', { ...f.target, text: 'Attempt ' + index });
    await until(async () => (await f.state()).chat.filter(row => row.kind === 'turn-failed').length === index);
  }
  const { messageId } = await f.rpc<{ messageId: string }>('secretary.chat.send', { ...f.target, text: 'After recovery' });
  await until(async () => (await f.state()).chat.some(row => row.replyToMessageId === messageId && row.text === 'Completed reply'));
  const { config } = await f.state();
  assert.deepEqual([config.identity, config.fallbackRun, f.opened.length], ['primary', undefined, 1]);
});

test('manual secretary fallback validates the requested backup and holds it with healthy quota', async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  await assert.rejects(f.rpc('secretary.fallback.apply', { ...f.target, identityId: 'missing' }),
    { details: { code: 'FALLBACK_RECOMMENDATION_CHANGED', secretaryId: 'writer' } });
  await f.rpc('secretary.fallback.apply', { ...f.target, identityId: 'backup' });
  assert.equal((await f.state()).config.identity, 'backup');
  assert.equal((await f.state()).config.fallbackRun?.manualOverride, true);
  assert.equal((await f.state()).fallbackStatus?.originAutoRestoreReady, false);
});

test('secretary pauses an exhausted runtime chain and finalizes the failed message', async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  await f.rpc('secretary.session.start', f.target);
  f.ungranted.add('backup-cli');
  const call = f.host.callCapability;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) =>
    args[1] === 'harness.send' ? { accepted: true, complete: false, error: 'HTTP status 403' } : call(...args));
  await f.rpc('secretary.chat.send', { ...f.target, text: 'Request with no usable fallback' });
  await until(async () => (await f.state()).chat.some(row => row.kind === 'turn-failed' && row.text.includes('403')));
  const state = await f.state();
  assert.equal(state.config.fallbackRun?.stopped, true);
  assert.equal(state.config.fallbackRun?.originRuntimeFault?.kind, 'auth_failed');
  assert.ok(state.chat.some(row => row.text.includes('暂无可用备选身份，已暂停运行')));
});

test('the secretary automatically switches model families on one harness and pauses for the exhausted backup family', async t => {
  const f = await fixture(t, true);
  await f.create({ fallback: { mode: 'auto' } });
  const started = await f.rpc<View>('secretary.session.start', f.target);
  assert.deepEqual(started.config.sessionQuotaScope, { scope: 'harness', id: 'family-native', bucket: 'gemini' });
  f.quota('backup', 'ok');
  f.quota('primary', 'exhausted');
  await until(async () => (await f.state()).chat.some(row => row.text.includes('Gemini 模型额度') && row.text.includes('已切换至备选身份')));
  const switched = await f.state();
  assert.equal(switched.config.identity, 'backup');
  assert.deepEqual(switched.config.sessionQuotaScope, { scope: 'harness', id: 'family-native', bucket: 'claude' });
  assert.deepEqual(f.closed, [started.config.sessionId]);
  f.quota('backup', 'exhausted');
  await until(async () => (await f.state()).chat.some(row => row.text.includes('Claude 模型额度耗尽') && row.text.includes('已暂停运行')));
  assert.equal((await f.state()).config.fallbackRun?.stopped, true);
});

test('secretary auto restore keeps a standby seat cold and preserves its conversation record', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  await f.rpc('secretary.session.start', f.target);
  f.quota('primary', 'exhausted');
  await until(async () => (await f.state()).chat.some(row => row.text.includes('已切换至备选身份')));
  const stopped = await f.rpc<View>('secretary.session.stop', f.target), opened = f.opened.length;
  t.mock.timers.tick(60_000);
  f.quota('primary', 'unknown');
  assert.equal((await f.state()).fallbackStatus?.originAutoRestoreReady, false);
  f.quota('primary', 'ok');
  await until(async () => (await f.state()).chat.some(row => row.text.includes('已自动切回原身份')));
  assert.equal((await f.state()).chat.find(row => row.text.includes('已自动切回原身份'))?.kind, 'recovery');
  const { config, session } = await f.state();
  assert.deepEqual([config.identity, config.sessionRecordId, config.fallbackOrigin, session.state, f.opened.length],
    ['primary', stopped.config.sessionRecordId, undefined, 'stopped', opened]);
});

test('secretary fallback validates configuration and silently keeps a cold session until the user chooses a backup', async t => {
  const f = await fixture(t);
  await assert.rejects(f.create({ fallbackIdentities: ['primary'] }), { details: { code: 'FALLBACK_SELF_IDENTITY', secretaryId: 'writer', identity: 'primary' } });
  await assert.rejects(f.create({ fallbackIdentities: ['wrong/id'] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.create({ fallbackIdentities: ['dispatch'] }), { details: { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId: 'dispatch-cli' } });
  await f.create({ fallbackIdentities: ['pending', 'backup', 'backup'], fallbackIdentityHints: { pending: { model: 'chat' }, unrelated: { model: 'other' } },
    fallbackOrigin: { identity: 'dispatch' }, fallbackRun: { tried: ['dispatch'] } });
  assert.deepEqual((await f.state()).config.fallbackIdentities, ['pending', 'backup']);
  assert.deepEqual((await f.state()).config.fallbackIdentityHints, { pending: { model: 'chat' } });
  assert.equal((await f.state()).config.fallbackOrigin, undefined);
  f.quota('primary', 'exhausted');
  assert.equal((await f.state()).fallbackStatus?.decision?.decision, 'fallback');
  assert.equal((await f.state()).config.identity, 'primary');
  assert.equal(f.opened.length, 0);
  await f.rpc('secretary.fallback.apply', { ...f.target, identityId: 'backup' });
  assert.equal((await f.state()).config.identity, 'backup');
  assert.equal(f.opened.length, 0);
  await assert.rejects(f.rpc('secretary.configure', { ...f.target, fallbackIdentities: ['primary'] }), { details: { code: 'FALLBACK_SELF_IDENTITY', secretaryId: 'writer', identity: 'primary' } });
  await f.rpc('secretary.configure', { ...f.target, name: 'New name' });
  assert.deepEqual((await f.state()).config.fallbackOrigin, { identity: 'primary' });
  await f.rpc('secretary.configure', { ...f.target, identity: 'primary', fallbackIdentities: [] });
  const { config } = await f.state();
  assert.equal(config.fallbackIdentities, undefined);
  assert.equal(config.fallbackOrigin, undefined);
  assert.equal(config.fallbackRun, undefined);
  assert.equal(config.fallbackIdentityHints, undefined);
});

test('a disabled secretary can save a pending primary and enable it once installed', async t => {
  const f = await fixture(t);
  await f.create({ identity: 'pending', enabled: false, fallbackIdentities: ['pending-backup'] });
  assert.equal((await f.state()).config.identity, 'pending');
  const enable = () => f.rpc('secretary.configure', { ...f.target, enabled: true });
  await assert.rejects(enable(), { details: { code: 'HARNESS_UNCONFIGURED' } });
  await assert.rejects(f.rpc('secretary.session.start', f.target), { code: 'FAILED_PRECONDITION' });
  await assert.rejects(f.rpc('secretary.chat.send', { ...f.target, text: 'Wait until configured' }), { code: 'FAILED_PRECONDITION' });
  await f.installIdentity('pending');
  await enable();
  await f.rpc('secretary.session.start', f.target);
  assert.equal(f.opened[0].identity, 'pending');
});

test('secretary fallback accepts a configured harness as the native backup', async t => {
  const f = await fixture(t);
  await assert.rejects(f.create({ identity: undefined, harness: 'primary-cli', fallbackIdentities: ['primary-cli'] }), {
    details: { code: 'FALLBACK_SELF_IDENTITY', secretaryId: 'writer', identity: 'primary-cli' },
  });
  await f.create({ fallbackIdentities: ['backup-cli'] });
  await f.rpc('secretary.fallback.apply', { ...f.target, identityId: 'backup-cli' });
  const { config } = await f.state();
  assert.deepEqual([config.identity, config.harness, config.fallbackOrigin], [undefined, 'backup-cli', { identity: 'primary' }]);
  await f.rpc('secretary.session.start', f.target);
  assert.equal(f.opened[0].harness, 'backup-cli');
});

test('enabling with a pending primary adopts the ready backup in prompt mode and retains the original', async t => {
  const f = await fixture(t);
  await writeResource(f.home, 'identity', 'primary', { specVersion: '1', name: 'Pending' }, { replace: true });
  await f.create({ enabled: false, fallback: { mode: 'prompt' }, fallbackIdentities: ['missing', 'backup'] });
  const { secretaries } = await f.rpc<{ secretaries: SecretarySummary[] }>('secretary.list');
  assert.equal(secretaries[0].pendingSetup, false);
  assert.equal((await f.state()).pendingSetup, false);
  await f.rpc('secretary.configure', { ...f.target, enabled: true });
  const enabled = await f.state();
  assert.deepEqual([enabled.config.identity, enabled.config.fallbackOrigin, enabled.config.fallbackRun?.tried],
    ['backup', { identity: 'primary' }, ['backup']]);
  assert.ok(enabled.chat.some(row => row.role === 'system' && /当前身份.+已切换至备选身份 backup/.test(row.text)));
  assert.equal(f.opened.length, 0);
  await f.rpc('secretary.session.start', f.target);
  await writeResource(f.home, 'identity', 'primary', { harness: 'primary-cli' });
  assert.equal((await f.state()).fallbackStatus?.originRecovered, true);
  assert.deepEqual(f.opened.map(row => row.identity), ['backup']);
});

test('a configured secretary starts through the backup if the primary later becomes unavailable', async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'prompt' } });
  await writeResource(f.home, 'identity', 'primary', { specVersion: '1', name: 'Pending' }, { replace: true });
  const started = await f.rpc<View>('secretary.session.start', f.target);
  assert.equal(started.config.identity, 'backup');
  assert.deepEqual(f.opened.map(row => row.identity), ['backup']);
});

test('enabling skips existing dispatch-only or ungranted backups while rejecting a newly added dispatch-only identity', async t => {
  const f = await fixture(t);
  await writeResource(f.home, 'harness', 'ungranted-cli', { id: 'ungranted-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'ungranted', { harness: 'ungranted-cli' });
  await f.installIdentity('later');
  const fallbackIdentities = ['backup', 'ungranted', 'later'];
  await f.create({ enabled: false, fallbackIdentities });
  await writeResource(f.home, 'identity', 'primary', { specVersion: '1', name: 'Pending' }, { replace: true });
  await writeResource(f.home, 'identity', 'backup', { harness: 'dispatch-cli' });
  f.ungranted.add('ungranted-cli');
  f.ungranted.add('backup-cli');
  const enable = (settings: Document = {}) => f.rpc('secretary.configure', { ...f.target, enabled: true, ...settings });
  await assert.rejects(enable({ fallbackIdentities: [...fallbackIdentities, 'dispatch'] }),
    { details: { code: 'DISPATCH_ONLY_UNSUPPORTED', targetId: 'dispatch-cli' } });
  await assert.rejects(enable(), { details: { code: 'HARNESS_UNCONFIGURED' } });
  assert.equal((await f.state()).config.enabled, false);
  f.ungranted.delete('backup-cli');
  await enable({ fallbackIdentities });
  const { config } = await f.state();
  assert.deepEqual([config.identity, config.fallbackOrigin, config.fallbackRun?.tried, config.fallbackIdentities],
    ['later', { identity: 'primary' }, ['later'], fallbackIdentities]);
});

test('prompt switching stages a handoff outside the store queue, preserves the old session on failure and supports return', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.create();
  const started = await f.rpc<View>('secretary.session.start', f.target);
  await f.rpc('secretary.chat.send', { ...f.target, text: 'The pending decision' });
  await until(async () => (await f.state()).chat.some(row => row.role === 'secretary'));
  f.quota('primary', 'exhausted');
  await assert.rejects(f.rpc('secretary.fallback.apply', f.target, groupCaller('team')), { code: 'FORBIDDEN' });
  await assert.rejects(f.rpc('secretary.fallback.apply', { ...f.target, identityId: 'dispatch' }), {
    details: { code: 'FALLBACK_RECOMMENDATION_CHANGED', secretaryId: 'writer' },
  });
  f.failBackup(true);
  await assert.rejects(f.rpc('secretary.fallback.apply', f.target), /Backup startup failed/);
  assert.equal((await f.state()).config.sessionId, started.config.sessionId);
  assert.deepEqual(f.closed, []);

  f.failBackup(false);
  const blocked = f.blockBackup(), applying = f.rpc<View>('secretary.fallback.apply', f.target);
  await blocked.entered;
  const configuring = f.rpc('secretary.configure', { ...f.target, name: 'Updated while switching' });
  try {
    assert.equal((await f.state()).config.identity, 'primary');
    assert.equal((await f.state()).config.name, undefined);
  } finally { blocked.unblock(); }
  const switched = await applying;
  await configuring;
  assert.equal(switched.config.identity, 'backup');
  assert.equal(switched.config.previousRecordId, started.config.sessionRecordId);
  assert.equal(switched.config.previousSessions?.[0].recordId, started.config.sessionRecordId);
  assert.deepEqual(switched.config.fallbackRun?.tried, ['backup']);
  assert.deepEqual(f.closed, [started.config.sessionId]);
  assert.deepEqual(f.archived, [started.config.sessionRecordId]);
  assert.equal(f.opened.at(-1)?.predecessorRecordId, started.config.sessionRecordId);
  assert.match(String((f.opened.at(-1)?.handoff as Document).prompt), /The pending decision/);
  assert.ok(!f.sent.some(row => String(row.text).includes('[私聊会话换代]')));
  const { secretaries } = await f.rpc<{ secretaries: SecretarySummary[] }>('secretary.list');
  assert.deepEqual(secretaries[0].fallbackOrigin, { identity: 'primary' });
  assert.equal(secretaries[0].fallbackStatus?.originRecovered, false);
  await assert.rejects(f.rpc('secretary.fallback.restore', f.target), { details: { code: 'FALLBACK_ORIGIN_UNAVAILABLE', secretaryId: 'writer' } });
  f.quota('primary', 'ok');
  await until(async () => Boolean((await f.state()).config.fallbackRun?.recoveryNotified));
  f.quota('primary', 'ok');
  const restored = await f.rpc<View>('secretary.fallback.restore', f.target);
  assert.equal(restored.config.identity, 'primary');
  assert.equal(restored.config.fallbackOrigin, undefined);
  assert.equal(restored.config.previousRecordId, switched.config.sessionRecordId);
  const notices = (await f.state()).chat.filter(row => row.text.includes('已恢复，可切回原身份'));
  assert.deepEqual(notices.map(row => row.kind), ['recovery']);
});

test('the chief can approve their own fallback switch and restore', async t => {
  const f = await fixture(t);
  await f.create({ approvalMode: 'manual' });
  await f.rpc('secretary.session.start', f.target);
  const invoke = async (action: string) => {
    const { session: { recordId } } = await f.state();
    const caller: RpcCallContext = { callerKind: 'member', callerId: 'secretary',
      member: { scope: 'secretary', workspaceId: '', memberId: '', recordId: recordId!, ownerPluginId: PLUGIN_ID } };
    return fixtureMcp<{ approval: SecretaryApproval }>(f.rpc, caller, 'hikoo-secretary', 'invoke_hikoo_action', { action, params: f.target });
  };
  f.quota('primary', 'exhausted');
  for (const [action, identity] of [['secretary.fallback.apply', 'backup'], ['secretary.fallback.restore', 'primary']]) {
    const { approval } = await invoke(action);
    assert.equal(approval.status, 'pending');
    const decided = await f.rpc<{ approval: SecretaryApproval }>('secretary.approvals.approve', { ...f.target, id: approval.id });
    assert.equal(decided.approval.status, 'approved', decided.approval.result?.error);
    assert.equal((await f.state()).config.identity, identity);
    if (identity === 'backup') {
      f.quota('primary', 'ok');
      await f.rpc('secretary.configure', { ...f.target, approvalMode: 'auto-routine' });
    }
  }
});

test('a pending approval keeps the runtime-failed turn queued until the approved switch can replay it', async t => {
  const f = await fixture(t);
  await f.create({ approvalMode: 'manual', fallback: { mode: 'auto' } });
  const started = await f.rpc<View>('secretary.session.start', f.target);
  const caller: RpcCallContext = { callerKind: 'member', callerId: 'secretary',
    member: { scope: 'secretary', workspaceId: '', memberId: '', recordId: started.session.recordId!, ownerPluginId: PLUGIN_ID } };
  const { approval } = await fixtureMcp<{ approval: SecretaryApproval }>(f.rpc, caller, 'hikoo-secretary',
    'invoke_hikoo_action', { action: 'secretary.fallback.apply', params: f.target });
  assert.equal(approval.status, 'pending');

  const call = f.host.callCapability, failed = t.mock.fn();
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === started.config.sessionId) {
      failed();
      return { accepted: true, complete: false, error: "API Error: 400 Model 'fixture' isn't included in subscribed plan" };
    }
    return call(...args);
  });
  const { messageId } = await f.rpc<{ messageId: string }>('secretary.chat.send', { ...f.target, text: 'Keep the approval-blocked request' });
  const pendingFile = join(f.home, 'secretary', 'items', 'writer', 'pending-turns.json');
  await until(async () => {
    const [head] = JSON.parse(await readFile(pendingFile, 'utf8').catch(() => '[]'));
    return failed.mock.callCount() === 1 && head?.messageId === messageId && head.sent === false;
  });
  const result = await f.rpc<{ approval: SecretaryApproval }>('secretary.approvals.approve', { ...f.target, id: approval.id });
  assert.equal(result.approval.status, 'approved', result.approval.result?.error);
  await until(async () => (await f.state()).chat.some(row => row.replyToMessageId === messageId && row.text === 'Completed reply'));
  await until(() => f.sent.length >= 2);
  const state = await f.state();
  assert.equal(state.config.identity, 'backup');
  assert.equal(state.chat.some(row => row.kind === 'turn-failed'), false);
  const receipt = state.chat.find(row => row.actionResult?.status === 'approved');
  assert.ok(receipt);
  assert.deepEqual(f.sent.map(row => row.messageId), [messageId, receipt.id]);
});

test('B07 deleting the last target with pending approvals resumes secretary fallback', async t => {
  const f = await fixture(t);
  await f.create({ approvalMode: 'manual', fallback: { mode: 'auto' } });
  const started = await f.rpc<View>('secretary.session.start', f.target);
  const caller: RpcCallContext = { callerKind: 'member', callerId: 'secretary',
    member: { scope: 'secretary', workspaceId: '', memberId: '', recordId: started.session.recordId!, ownerPluginId: PLUGIN_ID } };
  for (const workspaceId of ['first', 'last']) {
    const root = join(dirname(f.home), workspaceId);
    await mkdir(root);
    await createWorkspace(f.home, { id: workspaceId, name: workspaceId, repos: [], rootPath: root });
    await writeGroup(root, { specVersion: '1', name: workspaceId, leadMemberId: 'lead', rules: '', secretaryId: 'writer',
      members: [{ id: 'lead', name: 'Lead', role: 'Lead', identity: 'primary' }] });
    const { approval } = await fixtureMcp<{ approval: SecretaryApproval }>(f.rpc, caller, 'hikoo-secretary',
      'invoke_hikoo_action', { action: 'groups.setLifecycle', params: { workspaceId, lifecycle: 'paused' } });
    assert.equal(approval.status, 'pending');
  }
  const call = f.host.callCapability, failed = t.mock.fn();
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'sessions.resume') throw notFound('Fixture record is unavailable.', { code: 'RECORD_NOT_FOUND' });
    if (method === 'harness.send' && f.opened.some((open, index) =>
      open.identity === 'primary' && params?.sessionId === `session-${index + 1}`)) {
      failed();
      return { accepted: true, complete: false, error: "API Error: 400 Model 'fixture' isn't included in subscribed plan" };
    }
    return call(...args);
  });
  const { messageId } = await f.rpc<{ messageId: string }>('secretary.chat.send', { ...f.target, text: 'Resume after approval cleanup' });
  const pendingFile = join(f.home, 'secretary', 'items', 'writer', 'pending-turns.json');
  await until(async () => {
    const [head] = JSON.parse(await readFile(pendingFile, 'utf8').catch(() => '[]'));
    return failed.mock.callCount() === 1 && head?.messageId === messageId && head.sent === false;
  });
  await f.rpc('groups.delete', { workspaceId: 'first' });
  assert.equal((await f.state()).pendingApprovals, 1);
  assert.equal(f.sent.length, 0);
  const [queued] = JSON.parse(await readFile(pendingFile, 'utf8'));
  assert.deepEqual([queued?.messageId, queued?.sent], [messageId, false]);
  await f.rpc('groups.delete', { workspaceId: 'last' });
  assert.equal((await f.state()).pendingApprovals, 0);
  await until(async () => (await f.state()).chat.some(row => row.replyToMessageId === messageId && row.text === 'Completed reply'));
  assert.equal((await f.state()).config.identity, 'backup');
  assert.equal(f.sent.filter(row => row.messageId === messageId).length, 1);
});

test('auto mode pauses queued delivery while exhausted and sends it once after recovery', async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  f.quota('backup', 'exhausted');
  f.quota('primary', 'exhausted');
  await f.rpc('secretary.chat.send', { ...f.target, text: 'Keep this turn queued' });
  await until(async () => Boolean((await f.state()).config.fallbackRun?.stopped));
  assert.equal(f.sent.length, 0);
  assert.equal((await f.state()).session.state, 'stopped');
  await f.reload();
  await until(async () => (await f.state()).fallbackStatus?.decision?.decision === 'none_available');
  f.quota('primary', 'ok');
  await until(async () => (await f.state()).chat.some(row => row.role === 'secretary'));
  assert.deepEqual(f.sent.map(row => row.text), ['Keep this turn queued']);
  assert.equal((await f.state()).config.fallbackRun?.stopped, undefined);
  f.quota('backup', 'ok');
  f.quota('primary', 'exhausted');
  await until(async () => (await f.state()).config.identity === 'backup');
  assert.deepEqual((await f.state()).config.fallbackOrigin, { identity: 'primary' });
});

test('a concurrent stop prevents committing a staged secretary session', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.create();
  await f.rpc('secretary.session.start', f.target);
  f.quota('primary', 'exhausted');
  const blocked = f.blockBackup();
  const rejected = assert.rejects(f.rpc('secretary.fallback.apply', f.target), { code: 'FAILED_PRECONDITION' });
  try {
    await blocked.entered;
    const stopping = f.rpc('secretary.session.stop', f.target);
    await until(async () => !(await f.state()).config.sessionId);
    blocked.unblock();
    await Promise.all([rejected, stopping]);
  } finally { blocked.unblock(); }
  assert.equal((await f.state()).config.identity, 'primary');
  assert.equal((await f.state()).config.fallbackOrigin, undefined);
  assert.deepEqual(f.closed.sort(), ['session-1', 'session-2']);
});

test('automatic fallback records a failed candidate and switches to the next one in the same pass', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.installIdentity('next');
  await f.create({ fallback: { mode: 'auto' }, fallbackIdentities: ['backup', 'next'] });
  f.failBackup(true);
  f.quota('primary', 'exhausted');
  await f.rpc('secretary.session.start', f.target);
  assert.equal((await f.state()).config.identity, 'next');
  assert.deepEqual((await f.state()).config.fallbackRun?.tried, ['backup', 'next']);
  assert.deepEqual(f.opened.map(row => row.identity), ['backup', 'next']);
});

test('boot keeps a recovery handoff on disk while quota-paused and sends it once after recovery', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.create({ fallback: { mode: 'auto' } });
  const recovery = { specVersion: '1', id: 'writer', createdAt: new Date().toISOString(),
    handoffNote: 'Continue the handoff', resumeWorkspaces: ['pending-project'] };
  await writeJsonAtomic(f.recoveryPath, recovery);
  f.quota('backup', 'exhausted');
  f.quota('primary', 'exhausted');
  await f.reload();
  await until(async () => Boolean((await f.state()).config.fallbackRun?.stopped));
  assert.deepEqual(JSON.parse(await readFile(f.recoveryPath, 'utf8')), recovery);
  assert.equal(f.sent.length, 0);
  await f.reload();
  f.quota('primary', 'ok');
  await until(async () => (await f.state()).chat.some(row => row.role === 'secretary'));
  assert.deepEqual(f.sent.map(row => row.text), ['应用已重启。恢复交接：\nContinue the handoff\n\n待恢复项目组：pending-project']);
  await assert.rejects(stat(f.recoveryPath), { code: 'ENOENT' });
  await f.reload();
  assert.equal((await f.state()).chat.filter(row => row.kind === 'recovery').length, 1);
});
