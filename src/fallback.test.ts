import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, failedPrecondition, HARNESS_ACCOUNTS_CHANGED_EVENT, timeoutError, unavailable, type HarnessAccountSummary, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readGroup, writeGroup, writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { JsonRpcPeer, LineTransport, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { fallbackConfigSchema, GROUP_TOOLS, type TeamPlanMemberSpec } from './contract.js';
import { classifyRuntimeTurnError, decideFallback, memberFallbackStatus, resolveChainUsability, runtimeResult, runtimeTurnInterrupted, RuntimeFailures, withCaughtRuntimeError } from './fallback.js';
import { bucketedTargetsFromAdapters, quotaScopeOf, scopedExhausted, scopedQuota } from './quota.js';
import { SecretaryStore } from './secretary-store.js';
import { GroupTemplates, extractPortableGroupTemplate } from './templates.js';
import { capabilityStub, group, groupFixture, stamp, until } from '../testing/groups.js';

const nowMs = Date.UTC(2026, 0, 1);
const after = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();
const exhausted: UnifiedQuotaSnapshot = {
  scope: 'harness', scopeId: 'test-cli', checkedAt: after(0), source: 'harness-event', state: 'exhausted',
};
const policyInput = {
  nowMs, member: { identity: 'primary', fallbackIdentities: ['gone', 'limited', 'backup'] },
  resolveCandidate: (id: string) => ({ exists: id !== 'gone', quota: id === 'limited' ? exhausted : undefined }),
};

test('fallback wait configuration accepts 0 through 720 hours', () => {
  for (const maxWaitHours of [0, 720]) assert.equal(fallbackConfigSchema.parse({ maxWaitHours }).maxWaitHours, maxWaitHours);
  for (const maxWaitHours of [721, 1e30, -1]) assert.equal(fallbackConfigSchema.safeParse({ maxWaitHours }).success, false);
});

test('existing groups, templates, and secretaries can read an older wait threshold', async t => {
  const { home, root, store, workspaceId } = await groupFixture(t);
  const fallback = { maxWaitHours: 1e30, mode: 'auto' as const };
  await writeGroup(root, { ...group, fallback });
  await writeJsonAtomic(join(home, 'templates', 'groups', 'existing.json'), { ...group, fallback, updatedAt: stamp });
  const secretaries = new SecretaryStore(home);
  await secretaries.saveConfigs([{ id: 'existing', enabled: true, fallback }]);

  const groupFallback = (await store.project(workspaceId)).group.fallback;
  const templates = new GroupTemplates(home);
  assert.equal(groupFallback?.maxWaitHours, 720);
  assert.equal((await templates.get('existing')).fallback?.maxWaitHours, 720);
  const exported = (await templates.marketExport('existing')).document;
  assert.ok(exported && 'fallback' in exported);
  assert.deepEqual(exported.fallback, { ...fallback, maxWaitHours: 720 });
  assert.equal((await secretaries.requireConfig('existing')).fallback?.maxWaitHours, 720);
  assert.equal(decideFallback({ ...policyInput, groupFallback, currentQuota: { ...exhausted, resetsAt: after(721) } })?.decision, 'fallback');
});

test('turn interruption recognizes explicit stop outcomes and preserves transport or timeout failures', () => {
  for (const error of ['Turn interrupted.', 'The turn was interrupted before dispatch.', new Error('Turn cancelled')])
    assert.equal(runtimeTurnInterrupted(error), true);
  for (const error of [
    timeoutError('The operation was aborted due to timeout'),
    timeoutError('Turn interrupted.'),
    Object.assign(new Error('Turn interrupted.'), { code: 'ETIMEDOUT' }),
    new Error('The operation was aborted due to timeout'),
    unavailable('Turn cancelled.'),
    unavailable('Turn cancelled because the connection closed'),
    failedPrecondition('Turn interrupted.', { code: 'DAEMON_STOPPED' }),
    'Turn cancelled after ECONNRESET',
    'The adapter aborted delivery before accepting the message',
  ]) assert.equal(runtimeTurnInterrupted(error), false);
});

test('runtime failures bypass quota waiting, redact diagnostics, and count each failed turn once', () => {
  const error = "API Error: 400 Model 'claude-opus' isn't included in subscribed plan, authorization=Bearer sk-fixture-secret";
  const model = classifyRuntimeTurnError(error)!;
  assert.equal(model.kind, 'model_unsupported');
  assert.match(model.summary, /claude-opus.*REDACTED/);
  assert.doesNotMatch(model.summary, /sk-fixture-secret/);
  assert.equal(classifyRuntimeTurnError('HTTP 401 invalid API key')?.kind, 'auth_failed');
  assert.equal(classifyRuntimeTurnError('HTTP status 403')?.kind, 'auth_failed');
  assert.equal(classifyRuntimeTurnError('API Error: 429 Too Many Requests')?.kind, 'rate_limited');
  assert.equal(classifyRuntimeTurnError('quota_exhausted')?.kind, 'rate_limited');
  assert.equal(classifyRuntimeTurnError('Turn interrupted.'), undefined);
  const runtimeFault = { ...model, at: after(0), identityFingerprint: 'original-model' };
  const decision = decideFallback({ ...policyInput, currentQuota: { ...exhausted, resetsAt: after(1) }, runtimeFault });
  assert.equal(decision?.decision === 'fallback' && decision.recommendedFallback, 'backup');

  const failures = new RuntimeFailures();
  const record = (messageId: string, error?: string, failed = true, fingerprint = 'first') =>
    failures.observe('seat', { sessionId: 'session', messageId, failed, error }, fingerprint);
  assert.equal(record('one', 'engine error'), undefined);
  assert.equal(record('one', 'engine error'), undefined);
  assert.equal(record('interrupt', 'Turn interrupted.'), undefined);
  const cancelled = runtimeResult('session', 'before-dispatch', { messageId: 'before-dispatch', nativeSessionId: 'native',
    accepted: false, complete: false, error: 'The turn was interrupted before dispatch.' });
  assert.ok(cancelled);
  assert.equal(failures.observe('seat', cancelled, 'first'), undefined);
  assert.equal(record('two', 'engine error')?.kind, 'consecutive_failures');
  assert.equal(record('three', undefined, false), undefined);
  assert.equal(record('four', 'engine error'), undefined);
  assert.equal(record('five', 'engine error', true, 'other-model'), undefined);
});

test('local transport faults leave the streak alone while structured upstream statuses still classify', () => {
  const failures = new RuntimeFailures(), sessionId = 'session', fingerprint = 'primary';
  const local = [timeoutError('Request timed out'), unavailable('Background service closed', { code: 'DAEMON_STOPPED' }),
    unavailable('Command was not sent', { code: 'NOT_SENT' }), unavailable('Transport stalled', { sysCode: 'ETIMEDOUT' }),
    failedPrecondition('Desktop permission denied', { code: 'MACOS_PERMISSION_DENIED' })];
  for (const [index, error] of local.entries()) {
    const messageId = 'local-' + index;
    const observed = { sessionId, messageId, failed: true, error: 'Request failed' };
    assert.equal(failures.observe('seat', withCaughtRuntimeError(sessionId, messageId, error, observed)!, fingerprint), undefined);
  }
  assert.equal(failures.observe('seat', { sessionId, messageId: 'exit', failed: true, error: 'Adapter process exited.' }, fingerprint), undefined);
  const failed = (messageId: string, error: string) => failures.observe('seat', { sessionId, messageId, failed: true, error }, fingerprint);
  assert.equal(failed('upstream-one', 'Unexpected upstream timeout'), undefined);
  assert.equal(failed('upstream-two', 'Unexpected upstream timeout')?.kind, 'consecutive_failures');
  const denied = withCaughtRuntimeError(sessionId, 'denied', unavailable('Request rejected', { status: 401, code: 'NOT_SENT' }))!;
  assert.equal(failures.observe('other-seat', denied, fingerprint)?.kind, 'auth_failed');
});

test('Node pipe failures wrapped by JsonRpcPeer do not count against the member binding', async () => {
  const failures = new RuntimeFailures();
  for (const [syscall, code] of [['write', 'EPIPE'], ['read', 'ECONNRESET'], ['read', 'ETIMEDOUT']]) {
    const input = new PassThrough(), output = new PassThrough();
    const rpc = new JsonRpcPeer(new LineTransport({ input, output }));
    const pending = rpc.call('adapter.session.send');
    const message = `${syscall} ${code}`;
    output.destroy(Object.assign(new Error(message), { code, syscall }));
    await assert.rejects(pending, (error: unknown) => {
      const turn = withCaughtRuntimeError('session', code, error, { sessionId: 'session', messageId: code, failed: true, error: 'Request failed' });
      assert.deepEqual([turn?.code, turn?.error, turn?.sysCode], ['UNAVAILABLE', message, undefined]);
      assert.equal(failures.observe('seat', turn!, 'primary'), undefined);
      return true;
    });
  }
  assert.equal(failures.observe('seat', { sessionId: 'session', messageId: 'engine-error', failed: true, error: 'Engine failed' }, 'primary'), undefined);
});

test('decides from blocking windows only and treats a missing blocking reset as indefinite', () => {
  const windows = [{ key: '5h', usedPercent: 100, resetsAt: after(2) }, { key: '7d', remaining: 0, resetsAt: after(18) },
    { key: 'daily', remaining: 4, resetsAt: after(24) }];
  const currentQuota = { ...exhausted, windows, resetsAt: after(2) };
  const fallback = decideFallback({ ...policyInput, currentQuota });
  assert.deepEqual(fallback, { decision: 'fallback', reason: 'threshold_exceeded', mode: 'prompt', maxWaitHours: 10,
    waitHours: 18, resetsAt: after(18), recommendedFallback: 'backup' });
  assert.deepEqual(decideFallback({ ...policyInput, currentQuota, groupFallback: { maxWaitHours: 18 } }),
    { decision: 'wait', reason: 'within_threshold', mode: 'prompt', maxWaitHours: 18, waitHours: 18, resetsAt: after(18) });
  const indefinite = decideFallback({ ...policyInput, currentQuota: { ...currentQuota, windows: [...windows, { key: 'balance', remaining: 0 }] } });
  assert.equal(indefinite?.decision, 'fallback');
  assert.equal(indefinite?.waitHours, null);
  assert.equal(indefinite?.resetsAt, null);
  assert.equal(decideFallback({ ...policyInput, currentQuota: { ...exhausted, source: 'response-header', remaining: 3 } }), undefined);
  assert.equal(decideFallback({ ...policyInput, currentQuota: { ...exhausted, state: 'low' } }), undefined);
  assert.equal(decideFallback({ ...policyInput, currentQuota: { ...exhausted, resetsAt: after(2) }, groupFallback: { maxWaitHours: 0 } })?.decision, 'fallback');
});

test('a recovered earlier backup stays eligible until used in the current run', () => {
  const member = { identity: 'second', fallbackOrigin: { identity: 'primary' },
    fallbackIdentities: ['first', 'second', 'primary', 'visited', 'third'] };
  const input = { nowMs, currentQuota: exhausted, groupFallback: { mode: 'auto' as const }, member,
    triedIdentities: ['visited'], resolveCandidate: () => ({ exists: true }) };
  const decision = decideFallback(input);
  assert.equal(decision?.decision === 'fallback' && decision.recommendedFallback, 'first');
  assert.deepEqual(decideFallback({ ...input, triedIdentities: ['first', 'visited', 'third'] }),
    { decision: 'none_available', reason: 'all_candidates_unavailable', mode: 'auto', maxWaitHours: 10, waitHours: null, resetsAt: null });
  assert.equal(decideFallback({ ...input, member: { ...member, fallbackIdentities: [] } })?.reason, 'no_candidates_configured');
});

test('an unavailable current identity bypasses the quota wait and distinguishes a missing chain', () => {
  const input = { ...policyInput, primaryUnavailable: true,
    currentQuota: { ...exhausted, resetsAt: after(1) } };
  assert.deepEqual(decideFallback(input), { decision: 'fallback', reason: 'primary_unavailable', mode: 'prompt', maxWaitHours: 10,
    waitHours: null, resetsAt: null, recommendedFallback: 'backup' });
  assert.deepEqual(decideFallback({ ...input, member: { identity: 'primary' } }),
    { decision: 'none_available', reason: 'no_candidates_configured', mode: 'prompt', maxWaitHours: 10,
      primaryUnavailable: true, waitHours: null, resetsAt: null });
});

test('chain setup skips missing, pending and unavailable harness bindings in order', async t => {
  const f = await groupFixture(t);
  await writeResource(f.home, 'harness', 'offline', { id: 'offline', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'pending', { name: 'Pending' });
  await writeResource(f.home, 'identity', 'offline', { harness: 'offline' });
  await writeResource(f.home, 'identity', 'ready', { harness: 'test-cli' });
  const catalog = await readCatalog(f.home);
  const targets = new Set(['test-cli']), unavailable = new Set(['harness:offline']);
  assert.deepEqual(resolveChainUsability({ identity: 'pending', fallbackIdentities: ['missing', 'offline', 'ready'] }, catalog, targets, unavailable),
    { currentAvailable: false, currentReason: 'unconfigured', anyAvailable: true, firstAvailableFallback: 'ready' });
  assert.deepEqual(resolveChainUsability({ identity: 'offline', fallbackIdentities: ['missing', 'pending'] }, catalog, targets, unavailable),
    { currentAvailable: false, currentReason: 'unavailable', anyAvailable: false });
});

test('a capable native session uses the served model, stored bucket and identity model in that order', async t => {
  const f = await groupFixture(t);
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'family-worker', { harness: 'test-cli', model: 'gemini-4-neon-xhigh' });
  const catalog = await readCatalog(f.home);
  const ref = { identity: 'family-worker' };
  const shared = { scope: 'harness', id: 'test-cli' } as const;
  const claude = { ...shared, bucket: 'claude' };
  const split = bucketedTargetsFromAdapters([{ targetId: 'test-cli', capabilities: { quotaBuckets: 'model-family' } }]);
  assert.deepEqual(quotaScopeOf(ref, catalog, undefined, split), { ...shared, bucket: 'gemini' });
  assert.deepEqual(quotaScopeOf(ref, catalog, { quotaScope: claude }, split), claude);
  assert.deepEqual(quotaScopeOf(ref, catalog, { quotaScope: claude, status: { metrics: { model: 'gpt-5' } },
    servedModel: 'deepseek-v4' }, split), { ...shared, bucket: 'deepseek' });
  assert.deepEqual(quotaScopeOf(ref, catalog, { quotaScope: claude, servedModel: 'claude-opus-5-5-high' }), shared);
  const quota = f.delivery.quota!;
  const emit = (bucket?: string, state: UnifiedQuotaSnapshot['state'] = 'exhausted') => f.emit(CORE_QUOTA_CHANGED_EVENT, {
    scope: 'harness', scopeId: shared.id, bucket, snapshot: { scope: 'harness', scopeId: shared.id, bucket, state,
      source: bucket ? 'runtime-error' : 'adapter-query', checkedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 60_000).toISOString() },
  });
  emit(undefined, 'ok');
  emit('claude');
  assert.equal(quota.getScope({ ...shared, bucket: 'gemini' })?.state, 'ok');
  assert.equal(quota.getScope(claude)?.state, 'exhausted');
  emit('gemini');
  assert.equal(quota.getScope({ ...shared, bucket: 'gemini' })?.bucket, 'gemini');
  assert.equal(quota.getScope(claude)?.bucket, 'claude');
  assert.equal(quota.getScope(shared)?.state, 'ok');
});

test('auto restore requires quota evidence applicable to the original model', async t => {
  const f = await groupFixture(t);
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'original', { harness: 'test-cli', model: 'gemini-4-neon-xhigh' });
  const catalog = await readCatalog(f.home);
  const targets = new Set(['test-cli']), origin = { identity: 'original' };
  const worker = { ...group.members[1], fallbackOrigin: origin };
  const unrelated = { key: 'claude-5h', bucket: 'claude', usedPercent: 20 };
  for (const { windows, ready } of [
    { windows: [unrelated], ready: false },
    { windows: [unrelated, { key: 'shared', usedPercent: 20 }], ready: true },
    { windows: [unrelated, { key: 'gemini-5h', bucket: 'gemini', usedPercent: 20 }], ready: true },
  ]) {
    const snapshot: UnifiedQuotaSnapshot = { ...exhausted, source: 'adapter-query', state: 'ok', windows };
    f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: snapshot.scope, scopeId: snapshot.scopeId, snapshot });
    const status = await memberFallbackStatus(group, worker, catalog, targets, new Set(), f.delivery.quota!, undefined, targets);
    assert.deepEqual([status?.originRecovered, status?.originAutoRestoreReady], [true, ready]);
  }
});

test('pool quota selects the healthy model bucket, follows the live account and blocks exhausted backups', async t => {
  const f = await groupFixture(t);
  const quota = f.delivery.quota!, targetId = 'test-cli';
  const model = 'claude-sonnet', ref = { identity: 'pool' };
  await writeResource(f.home, 'harness', targetId, { id: targetId, targetId, entryPath: process.execPath });
  await writeResource(f.home, 'identity', ref.identity, { harness: targetId, accountPool: true, model });
  const catalog = await readCatalog(f.home);
  const checkedAt = new Date().toISOString();
  const reset = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const snapshot = (scopeId: string, usedPercent: number, claudeHours: number): UnifiedQuotaSnapshot => ({
    scope: 'account', scopeId, source: 'adapter-query', checkedAt, state: usedPercent === 100 ? 'exhausted' : 'ok', windows: [
      { key: 'gemini-5h', bucket: 'gemini', usedPercent: 20, resetsAt: reset(1) },
      { key: '3p-5h', bucket: '3p', usedPercent, resetsAt: reset(claudeHours) },
    ],
  });
  const first = snapshot('first', 100, 12);
  let next = snapshot('next', 25, 14);
  let reads = 0;
  const original = f.store.host.callCapability.bind(f.store.host);
  t.mock.method(f.store.host, 'callCapability', capabilityStub((method, params, capability, pluginId) => {
    if (method === 'harnesses.resolveModelQuotaBuckets') return { quotaBuckets: params.model === model ? ['3p'] : ['gemini'] };
    if (method === 'harnessAccounts.list') {
      reads++;
      return { accounts: [next, first].map(row => ({ id: row.scopeId, targetId, label: row.scopeId, quota: row, priority: row.scopeId === 'first' ? 0 : 1 })) };
    }
    return original(capability, method, params, { pluginId });
  }));
  const get = () => scopedQuota(quota, ref, catalog);
  const selected = await get();
  assert.deepEqual([selected.scope, selected.snapshot?.windows], [{ scope: 'account', id: 'next' }, next.windows?.slice(1)]);
  assert.equal((await get()).snapshot?.state, 'ok');
  assert.equal(reads, 1);
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: 'account', scopeId: 'first', snapshot: first });
  assert.equal((await scopedQuota(quota, ref, catalog, { quotaScope: { scope: 'account', id: 'first' } })).snapshot?.state, 'exhausted');

  next = snapshot('next', 100, 14);
  f.emit(HARNESS_ACCOUNTS_CHANGED_EVENT, { action: 'updated', accountId: 'next', targetId });
  const blocked = await get();
  assert.deepEqual([blocked.scope, blocked.snapshot?.state, blocked.snapshot?.resetsAt, reads], [undefined, 'exhausted', first.windows?.[1].resetsAt, 2]);
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: 'harness', scopeId: targetId, snapshot: { ...exhausted, checkedAt } });
  const worker = { ...group.members[1], fallbackIdentities: [ref.identity] };
  const result = await memberFallbackStatus(group, worker, catalog, new Set([targetId]), new Set(), quota);
  assert.equal(result?.decision?.decision, 'none_available');
});

test('pool quota distinguishes auth from quota exhaustion', async t => {
  const f = await groupFixture(t, null);
  const quota = f.delivery.quota!, targetId = 'test-cli', ref = { identity: 'pool' };
  await writeResource(f.home, 'harness', targetId, { id: targetId, targetId, entryPath: process.execPath });
  await writeResource(f.home, 'identity', ref.identity, { harness: targetId, accountPool: true });
  const catalog = await readCatalog(f.home);
  const now = Date.now();
  const checkedAt = new Date(now - 60_000).toISOString();
  const auth: UnifiedQuotaSnapshot = {
    scope: 'account', scopeId: 'auth', source: 'adapter-query', checkedAt, state: 'unknown', errorKind: 'auth',
  };
  const full: UnifiedQuotaSnapshot = { ...exhausted, scope: 'account', scopeId: 'full', source: 'adapter-query',
    checkedAt, resetsAt: new Date(now + 7_200_000).toISOString() };
  const cooldown: UnifiedQuotaSnapshot = { ...full, scopeId: 'cooldown', source: 'runtime-error',
    resetsAt: new Date(now + 3_600_000).toISOString() };
  const account = (id: string, fields: Partial<HarnessAccountSummary>): HarnessAccountSummary => ({
    id, targetId, label: id, rank: 1, enabled: true, usedBy: [], createdAt: checkedAt, updatedAt: checkedAt, ...fields,
  });
  const authAccount = account(auth.scopeId, { quota: auth });
  const loggedOut = account('logged-out', { lastAuthState: 'logged-out' });
  const depleted = account(full.scopeId, { quota: full });
  const disabled = { ...authAccount, enabled: false };
  let accounts: HarnessAccountSummary[] = [];
  const original = f.store.host.callCapability.bind(f.store.host);
  t.mock.method(f.store.host, 'callCapability', capabilityStub((method, params, capability, pluginId) =>
    method === 'harnessAccounts.list' ? { accounts } : original(capability, method, params, { pluginId })));
  const resolvePool = (...rows: HarnessAccountSummary[]) => {
    accounts = rows;
    f.emit(HARNESS_ACCOUNTS_CHANGED_EVENT, { action: 'updated', accountId: rows[0].id, targetId });
    return quota.resolvePoolScope(targetId);
  };

  for (const { name, rows, authId } of [
    { name: 'auth snapshot', rows: [authAccount], authId: authAccount.id },
    { name: 'logged-out account without a snapshot', rows: [loggedOut], authId: loggedOut.id },
    { name: 'mixed auth and exhausted accounts', rows: [depleted, loggedOut, authAccount], authId: authAccount.id },
    { name: 'auth snapshot with an exhausted state', rows: [account(auth.scopeId, { quota: { ...auth, state: 'exhausted' } })], authId: authAccount.id },
  ]) {
    await t.test(name, async () => {
      const { poolExhausted, poolSnapshot } = await resolvePool(...rows);
      assert.ok(!poolExhausted);
      assert.equal(await scopedExhausted(quota, ref, catalog), false);
      assert.equal(poolSnapshot?.errorKind, 'auth');
      assert.equal(poolSnapshot.scopeId, authId);
      assert.equal(poolSnapshot.state, 'unknown');
      if (authId === auth.scopeId) assert.deepEqual(poolSnapshot, auth);
    });
  }
  await t.test('exhausted and cooling-down accounts report the earliest reset', async () => {
    const { poolExhausted, poolSnapshot } = await resolvePool(disabled, depleted, account(cooldown.scopeId, { quota: cooldown }));
    assert.equal(poolExhausted, true);
    assert.equal(poolSnapshot?.state, 'exhausted');
    assert.equal(poolSnapshot?.resetsAt, cooldown.resetsAt);
    assert.equal(await scopedExhausted(quota, ref, catalog), true);
  });
  await t.test('an all-disabled pool projects no quota', async () => {
    assert.deepEqual(await resolvePool(disabled), {});
    assert.equal(await scopedExhausted(quota, ref, catalog), false);
  });
});

test('validates seat configuration and restores a portable template from the active bindings', async t => {
  const f = await groupFixture(t);
  for (const id of ['primary', 'backup', 'other']) await writeResource(f.home, 'identity', id, { name: id, harness: 'test-cli' });
  const edit = (ids: string[]) => f.store.updateGroup(f.workspaceId, g => ({ ...g, fallback: { maxWaitHours: 200, mode: 'auto' },
    members: g.members.map(member => member.id === 'worker' ? { ...member, harness: undefined, identity: 'primary', fallbackIdentities: ids } : member) }));
  await assert.rejects(edit(['primary']), { code: 'INVALID_ARGUMENT', details: { code: 'FALLBACK_SELF_IDENTITY', memberId: 'worker', identity: 'primary' } });
  assert.deepEqual((await edit(['missing'])).group.members[1].fallbackIdentities, ['missing']);
  await assert.rejects(edit(['wrong/id']), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(edit(Array.from({ length: 9 }, (_, index) => 'id-' + index)), { code: 'INVALID_ARGUMENT' });
  const configured = await edit(['backup', 'other', 'backup']);
  assert.deepEqual(configured.group.members[1].fallbackIdentities, ['backup', 'other']);
  await f.store.updateGroup(f.workspaceId, g => ({ ...g, members: g.members.map(member => member.id === 'worker' ? {
    ...member, identity: 'backup', fallbackOrigin: { identity: 'primary' }, fallbackRun: { tried: ['backup'] },
  } : member) }), undefined, { fallbackTransitionMemberId: 'worker' });
  const { group: active } = await f.store.project(f.workspaceId);
  const templates = new GroupTemplates(f.home);
  const { id } = await templates.save({ group: { specVersion: '1', ...extractPortableGroupTemplate(active) } });
  const saved = await templates.get(id);
  assert.deepEqual(saved.fallback, { maxWaitHours: 200, mode: 'auto' });
  assert.deepEqual(saved.members[1], { id: 'worker', name: 'worker', role: '', identity: 'primary', fallbackIdentities: ['backup', 'other'] });
  const next = await f.store.create({ workspace: { ...f.workspace, id: 'template-copy', rootPath: f.base }, group: saved });
  assert.deepEqual((await f.store.project(next.workspaceId)).group, next.group);
  const unchanged = await f.store.updateGroup(f.workspaceId, current => ({ ...current, name: group.name + ' changed' }));
  assert.deepEqual(unchanged.group.members[1].fallbackOrigin, { identity: 'primary' });
  await edit([]);
  assert.equal((await readGroup(f.root))?.members[1].fallbackOrigin, undefined);
  assert.equal((await readGroup(f.root))?.members[1].fallbackIdentities, undefined);
});

test('group MCP tools advertise optional fallback identities', () => {
  for (const name of ['add_member', 'propose_team_plan', 'configure_member']) {
    const tool = GROUP_TOOLS.find(tool => tool.name === name);
    assert.ok(tool, name);
    const members = tool.inputSchema.properties?.members;
    const schema = name === 'propose_team_plan' && typeof members === 'object' ? members.items : tool.inputSchema;
    assert.ok(typeof schema === 'object' && !Array.isArray(schema), name);
    const field = schema.properties?.fallbackIdentities;
    assert.ok(typeof field === 'object' && field.type === 'array', name);
    assert.ok(!schema.required?.includes('fallbackIdentities'), name);
    assert.match(tool.description, /\bfallbackIdentities\b/, name);
  }
});

test('add_member saves ordered fallback identities and rejects self-reference before creating worktrees', async t => {
  const f = await groupFixture(t, null);
  await f.store.create({ workspace: { ...f.workspace, repos: [{ id: 'repo', path: f.root }] }, group });
  await writeResource(f.home, 'harness', 'test-cli', { id: 'test-cli', targetId: 'test-cli', entryPath: process.execPath });
  for (const id of ['primary', 'backup', 'other']) await writeResource(f.home, 'identity', id, { name: id, harness: 'test-cli' });
  const add = (id: string, input: Partial<TeamPlanMemberSpec>) =>
    f.chat.tool('add_member', { id, name: id, role: '', start: false, ...input }, f.caller('lead'));
  await add('saved', { identity: 'primary', fallbackIdentities: ['backup', 'other', 'backup'] });
  await add('pending', { harness: 'test-cli', fallbackIdentities: ['missing'] });
  await add('empty', { identity: 'primary', fallbackIdentities: [] });

  const capability = t.mock.method(f.store.host, 'callCapability');
  await assert.rejects(add('rejected', { identity: 'primary', fallbackIdentities: ['primary'], worktrees: [{ repoId: 'repo', branch: 'rejected' }] }),
    { code: 'INVALID_ARGUMENT', details: { code: 'FALLBACK_SELF_IDENTITY', memberId: 'rejected', identity: 'primary' } });
  assert.ok(!capability.mock.calls.some(({ arguments: [name, method] }) => name === 'workspaces' &&
    (method === 'branches.create' || method === 'worktrees.create')));
  const { members } = (await readGroup(f.root))!;
  assert.deepEqual(members.find(member => member.id === 'saved')?.fallbackIdentities, ['backup', 'other']);
  assert.deepEqual(members.find(member => member.id === 'pending')?.fallbackIdentities, ['missing']);
  assert.ok(!Object.hasOwn(members.find(member => member.id === 'empty')!, 'fallbackIdentities'));
  assert.ok(!members.some(member => member.id === 'rejected'));
});

test('configure_member updates or clears fallback identities and preserves the active binding', async t => {
  const f = await groupFixture(t);
  const fallbackOrigin = { identity: 'primary' }, fallbackRun = { tried: ['backup'] };
  const fallbackIdentityHints = { backup: { name: 'Backup' }, other: { name: 'Other' } };
  await f.store.updateGroup(f.workspaceId, current => ({ ...current, members: current.members.map(member => member.id === 'worker' ? {
    ...member, harness: undefined, identity: 'backup', fallbackIdentities: ['backup', 'other'], fallbackIdentityHints, fallbackOrigin, fallbackRun,
  } : member) }), undefined, { fallbackTransitionMemberId: 'worker' });
  const configure = (patch: Document) => f.chat.tool('configure_member', { memberId: 'worker', ...patch }, f.caller('lead'));
  const worker = async () => (await readGroup(f.root))!.members.find(member => member.id === 'worker')!;

  await configure({ role: 'Review' });
  assert.deepEqual((await worker()).fallbackIdentities, ['backup', 'other']);
  await configure({ fallbackIdentities: ['backup', 'reserve', 'backup'] });
  await assert.rejects(configure({ fallbackIdentities: ['primary'] }),
    { code: 'INVALID_ARGUMENT', details: { code: 'FALLBACK_SELF_IDENTITY', memberId: 'worker', identity: 'primary' } });
  const updated = await worker();
  assert.deepEqual(updated.fallbackIdentities, ['backup', 'reserve']);
  assert.deepEqual(updated.fallbackIdentityHints, { backup: fallbackIdentityHints.backup });
  assert.deepEqual([updated.identity, updated.fallbackOrigin, updated.fallbackRun], ['backup', fallbackOrigin, fallbackRun]);

  await configure({ fallbackIdentities: [] });
  const cleared = await worker();
  assert.deepEqual([cleared.identity, cleared.fallbackOrigin, cleared.fallbackRun], ['backup', fallbackOrigin, fallbackRun]);
  assert.equal(cleared.fallbackIdentities, undefined);
  assert.equal(cleared.fallbackIdentityHints, undefined);
});

test('a saved pending group backup is skipped until the same identity is installed', async t => {
  const f = await groupFixture(t);
  await writeResource(f.home, 'harness', 'reserve-cli', { id: 'reserve-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'available', { harness: 'reserve-cli' });
  const { group: saved } = await f.store.updateGroup(f.workspaceId, current => ({ ...current,
    members: current.members.map(member => member.id === 'worker' ? { ...member, fallbackIdentities: ['pending', 'available'] } : member),
  }));
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: 'harness', scopeId: 'test-cli', snapshot: { ...exhausted, checkedAt: new Date().toISOString() } });
  const recommendation = async () => {
    const status = await memberFallbackStatus(saved, saved.members[1], await readCatalog(f.home), new Set(['test-cli']), new Set(), f.delivery.quota!);
    return status?.decision?.decision === 'fallback' ? status.decision.recommendedFallback : undefined;
  };
  assert.equal(await recommendation(), 'available');
  await writeResource(f.home, 'identity', 'pending', { harness: 'reserve-cli' });
  assert.equal(await recommendation(), 'pending');
});

test('IdleWatch keeps a group-level quota wait quiet even for a seat without a backup', async t => {
  const f = await groupFixture(t, group, { worker: 'worker-quota' });
  await f.store.updateGroup(f.workspaceId, current => ({ ...current, fallback: { mode: 'prompt', maxWaitHours: 10 } }));
  f.open('lead');
  f.open('worker');
  f.states.set('worker', 'error');
  const quota = (state: UnifiedQuotaSnapshot['state']) => f.emit(CORE_QUOTA_CHANGED_EVENT,
    { scope: 'gateway', scopeId: 'worker-quota', snapshot: { scope: 'gateway', scopeId: 'worker-quota',
      state, checkedAt: stamp, source: 'adapter-query', resetsAt: new Date(Date.now() + 60_000).toISOString() } });
  quota('exhausted');
  const project = await f.store.project(f.workspaceId);
  await f.store.appendEvent(project, { type: 'message', from: 'user', text: 'Work waiting on quota', mentions: ['worker'], rootUserMessageId: 'pending' }, 'pending');
  await f.store.appendEvent(project, { type: 'delivery', messageId: 'pending', to: 'worker', auto: false, status: 'queued' });
  let polls = 0;
  const watcher = f.watch({ intervalMs: 10, stalledMinutes: 0, onSnapshot: () => { polls++; } });
  await until(() => polls >= 2);
  const stalled = async () => (await f.snapshot()).events.some(event => event.type === 'message' && event.id.startsWith('stalled-worker-'));
  assert.equal(await stalled(), false);
  quota('ok');
  await until(stalled);
  watcher.close();
  await f.store.queue.run(f.workspaceId, async () => {});
});
