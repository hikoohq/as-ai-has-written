import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, failedPrecondition, notFound, quotaScopeKey, timeoutError, unavailable, type CoreIdentityIssue, type HarnessSessionStatus, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { createWorkspace, readEvents, readGroup, readResource, readWorkspaceFile, workspacePaths, writeGroup, writeResource,
  writeWorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import type { MemberFallbackStatus } from './fallback.js';
import { MemberFallback } from './member-fallback.js';
import { Members } from './members.js';
import type { Secretary } from './secretary.js';
import { deliveries, pair, RUNTIME_FALLBACK_REQUEUE, type Message } from './rules.js';
import { GroupStore, type ProjectGroup } from './store.js';
import { deferred, fixtureContext, fixtureHost, fixtureMcp, fixturePlugin, group, groupCaller, stamp, until } from '../testing/groups.js';

async function fixture(t: TestContext, mode: 'auto' | 'prompt', memberIds = ['worker'], modelFamilies = false) {
  const base = await mkdtemp(join(tmpdir(), 'fallback-')), home = join(base, 'home'), root = join(base, 'project with spaces');
  await mkdir(root);
  const workspaceId = 'fallback-group';
  await createWorkspace(home, { id: workspaceId, name: 'Fallback', rootPath: root, repos: [] });
  const familyHarness = 'family-native', familyTarget = 'fixture-desktop';
  const identities = [
    { id: 'original', name: '猫猫', model: 'gemini-4-neon-xhigh' },
    { id: 'backup', name: '大圣女（AG）', model: 'claude-opus-5-5-high' },
    { id: 'other', name: '大肥鱼', model: 'whale-max' },
  ];
  const target = (harness: string) => harness === familyHarness ? familyTarget : 'test-cli';
  if (modelFamilies) await writeResource(home, 'harness', familyHarness, { id: familyHarness, targetId: familyTarget, entryPath: process.execPath });
  for (const { id, name, model } of identities) {
    const harness = modelFamilies && id !== 'other' ? familyHarness : id;
    if (harness === id) await writeResource(home, 'harness', id, { specVersion: '1', id, targetId: 'test-cli', entryPath: process.execPath });
    await writeResource(home, 'identity', id, { name: modelFamilies ? name : id, harness, ...(modelFamilies && { model }) });
  }
  const configured: ProjectGroup = { ...group, fallback: { mode, maxWaitHours: 10 },
    members: [group.members[0], ...memberIds.map(id => modelFamilies && id === 'reader'
      ? { id, name: '同引擎 Claude 成员', role: '', identity: 'backup' }
      : { id, name: modelFamilies ? '猫猫' : id, role: '', identity: 'original', fallbackIdentities: ['backup', 'other'] })] };
  await writeGroup(root, configured);
  const snapshots = new Map<string, UnifiedQuotaSnapshot>(), errors = new Map<string, CoreIdentityIssue['code']>();
  type Live = { id: string; memberId: string; recordId: string; targetId: string; nativeSessionId: string; status: HarnessSessionStatus; warnings: [] };
  const live = new Map<string, Live>(), listeners = new Map<string, Set<(payload: unknown) => void>>();
  const opened: { id: string; identity: string; memberId: string; prompt: string }[] = [];
  const closed: string[] = [], sent: string[] = [];
  let failNextOpen = false, failNextClose = false;
  const host = fixtureHost(async (method, params) => {
    if (method === 'quota.list') return { items: [...snapshots.values()] };
    if (method === 'quota.refresh') return { snapshot: snapshots.get(quotaScopeKey({
      scope: 'harness', id: String(params.scopeId), bucket: params.bucket as string | undefined,
    })) ?? null };
    if (method === 'identities.list') return { identities: identities.map(({ id }) => ({
      ref: { identity: id }, issues: errors.has(id) ? [{ code: errors.get(id), severity: 'error', details: {} }] : [],
    })), issues: [] };
    if (method === 'harness.listAdapters') return [{ targetId: 'test-cli' },
      ...(modelFamilies ? [{ targetId: familyTarget, capabilities: { quotaBuckets: 'model-family' } }] : [])];
    if (method === 'harness.listSessions' || method === 'sessions.activeInWorkspace') return [...live.values()];
    if (method === 'harness.closeSession') {
      if (failNextClose) { failNextClose = false; throw Error('Temporary close failure'); }
      const id = String(params.sessionId); closed.push(id); return live.delete(id);
    }
    if (method === 'sessions.openMember') {
      if (failNextOpen) { failNextOpen = false; throw Error('Temporary adapter startup failure'); }
      const { memberId } = params as { memberId: string };
      const identity = (await readGroup(root))!.members.find(member => member.id === memberId)!.identity!;
      const id = 'session-' + (opened.length + 1);
      const harness = modelFamilies && identity !== 'other' ? familyHarness : identity;
      const row: Live = { id, memberId, recordId: id, nativeSessionId: id, targetId: target(harness),
        status: { state: 'idle', nativeSessionId: id }, warnings: [] };
      opened.push({ id, memberId, identity, prompt: (params.extra as { systemPrompt: string }).systemPrompt });
      live.set(id, row);
      return row;
    }
    if (method === 'harness.send') { sent.push(String(params.sessionId)); return { accepted: true, complete: true }; }
    return [];
  }, { onEvent(topic, listener) {
    const handlers = listeners.get(topic) ?? new Set();
    handlers.add(listener);
    listeners.set(topic, handlers);
    return () => { handlers.delete(listener); };
  } });
  const context = fixtureContext(home, host, base);
  const logError = t.mock.fn<(message?: string, details?: Record<string, unknown>) => void>();
  const { rpc } = await fixturePlugin(t, { ...context, logger: { ...context.logger, error: logError } });
  const input = (memberId = 'worker') => ({ workspaceId, memberId });
  const quota = (scopeId: string, state: UnifiedQuotaSnapshot['state'], resetsAt?: string, bucket?: string) => {
    const scope = 'harness' as const;
    const snapshot: UnifiedQuotaSnapshot = { scope, scopeId, bucket, state, resetsAt,
      source: bucket ? 'runtime-error' : 'harness-event', checkedAt: bucket ? new Date().toISOString() : stamp };
    snapshots.set(quotaScopeKey({ scope, id: scopeId, bucket }), snapshot);
    listeners.get(CORE_QUOTA_CHANGED_EVENT)?.forEach(handler => handler({ scope, scopeId, bucket, snapshot }));
  };
  const status = async (memberId = 'worker') => (await rpc<{ memberId: string; status: HarnessSessionStatus; fallback?: MemberFallbackStatus }[]>(
    'members.status', { workspaceId })).find(row => row.memberId === memberId)!;
  const send = async (memberId = 'worker') => (await rpc<{ messageId: string }>(
    'chat.send', { workspaceId, text: 'Continue the queued task', mentions: [memberId] })).messageId;
  const events = async () => (await rpc<{ events: Message[] }>('chat.list', { workspaceId })).events;
  const worker = async () => (await readGroup(root) as ProjectGroup).members.find(member => member.id === 'worker')!;
  const deliveryStatus = async (messageId: string) => deliveries(await events()).get(pair(messageId, 'worker'))?.status;
  const leadTool = (tool: string, args = {}) => fixtureMcp(rpc, groupCaller(workspaceId), 'hikoo-group-chat', tool, { memberId: 'worker', ...args });
  return { home, root, configured, host, rpc, input, quota, status, opened, closed, sent, live, errors, send, events,
    logError, worker, deliveryStatus, leadTool,
    emit: (sessionId: string, event: unknown) => listeners.get('harness.session.event')?.forEach(handler => handler({ sessionId, event })),
    failOpen: () => { failNextOpen = true; }, failClose: () => { failNextClose = true; } };
}

type FallbackFixture = Awaited<ReturnType<typeof fixture>>;

async function registerScanWorkspace(f: FallbackFixture, id: string) {
  const root = join(dirname(f.root), `${id} workspace`);
  await mkdir(root);
  await createWorkspace(f.home, { id, name: id, rootPath: root, repos: [] });
  await writeGroup(root, group);
  return root;
}

test('T-165-1 quota scans skip archived and missing workspaces while switching the active member', async t => {
  const f = await fixture(t, 'auto');
  const archived = await registerScanWorkspace(f, 'archived-manifest');
  const catalogOnly = await registerScanWorkspace(f, 'archived-catalog');
  await f.rpc('workspaces.setArchived', { workspaceId: 'archived-manifest', archived: true });
  await writeResource(f.home, 'workspace', 'archived-catalog', { archived: true });
  assert.equal((await readWorkspaceFile(archived))?.archived, true);
  assert.equal((await readWorkspaceFile(catalogOnly))?.archived, undefined);
  assert.equal((await readResource(f.home, 'workspace', 'archived-catalog')).document.archived, true);
  await rm(await registerScanWorkspace(f, 'deleted'), { recursive: true });
  const mismatched = await registerScanWorkspace(f, 'mismatched');
  await writeWorkspaceFile(mismatched, { ...(await readWorkspaceFile(mismatched))!, id: 'different-workspace' });
  await f.rpc('members.start', f.input());

  const scans = t.mock.method(MemberFallback.prototype, 'quotaChanged');
  const reads = t.mock.method(GroupStore.prototype, 'workspaceGroup');
  for (let scan = 0; scan < 3; scan++) {
    f.quota('original', 'exhausted');
    const scanning = (scans.mock.calls.at(-1)?.this as MemberFallback | undefined)?.['scanning'];
    assert.ok(scanning);
    await scanning;
  }
  assert.deepEqual(f.opened.map(row => row.identity), ['original', 'backup']);
  assert.deepEqual({
    archivedReads: reads.mock.calls.map(call => String(call.arguments[0])).filter(id => id.startsWith('archived-')),
    errors: f.logError.mock.calls.map(call => call.arguments[1]?.workspaceId),
  }, { archivedReads: [], errors: [] });
});

test('T-165-2 a quota scan logs a malformed project group', async t => {
  const f = await fixture(t, 'auto');
  const corrupt = await registerScanWorkspace(f, 'corrupt');
  await writeFile(workspacePaths(corrupt).group, '{');
  const scans = t.mock.method(MemberFallback.prototype, 'quotaChanged');
  f.quota('original', 'exhausted');
  const scanning = (scans.mock.calls.at(-1)?.this as MemberFallback | undefined)?.['scanning'];
  assert.ok(scanning);
  await scanning;
  const rows = f.logError.mock.calls.map(call => call.arguments[1]).filter(details => details?.workspaceId === 'corrupt');
  assert.equal(rows.length, 1);
  assert.match(String(rows[0]?.message), /SyntaxError/);
});

test('M6 a quota scan reports missing capabilities and executables in active groups', async t => {
  for (const method of ['identities.list', 'sessions.openMember']) {
    await t.test(method, async t => {
      const f = await fixture(t, 'auto'), { workspaceId } = f.input();
      await f.rpc('members.start', f.input());
      const call = f.host.callCapability;
      t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
        if (args[1] !== method) return call(...args);
        if (method === 'identities.list') throw notFound('Fixture provider is unavailable.', { capability: 'hikoo.core' });
        await readFile(join(f.root, 'fixture CLI executable'));
        return call(...args);
      });
      const scans = t.mock.method(MemberFallback.prototype, 'quotaChanged');
      f.quota('original', 'exhausted');
      const scanning = (scans.mock.calls.at(-1)?.this as MemberFallback | undefined)?.['scanning'];
      assert.ok(scanning);
      await scanning;
      const errors = f.logError.mock.calls.map(call => call.arguments[1]).filter(details => details?.workspaceId === workspaceId);
      assert.equal(errors.length, 1);
      assert.match(String(errors[0]?.message), method === 'identities.list' ? /Fixture provider is unavailable/ : /ENOENT.*fixture CLI executable/);
    });
  }
});

test('M6 a quota scan logs malformed workspace manifests and skips missing workspace directories', async t => {
  const f = await fixture(t, 'auto');
  const badJson = await registerScanWorkspace(f, 'bad-json');
  await writeFile(workspacePaths(badJson).workspace, '{');
  const badManifest = await registerScanWorkspace(f, 'bad-manifest');
  await writeFile(workspacePaths(badManifest).workspace, '{}');
  await rm(await registerScanWorkspace(f, 'missing-directory'), { recursive: true });
  const scans = t.mock.method(MemberFallback.prototype, 'quotaChanged');
  f.quota('original', 'exhausted');
  const scanning = (scans.mock.calls.at(-1)?.this as MemberFallback | undefined)?.['scanning'];
  assert.ok(scanning);
  await scanning;
  const errors = f.logError.mock.calls.map(call => call.arguments[1]);
  assert.deepEqual(errors.map(details => details?.workspaceId), ['bad-json', 'bad-manifest']);
  assert.match(String(errors[0]?.message), /SyntaxError/);
});

const authFailure = 'HTTP 401 Unauthorized';
const unsupportedModel = "API Error: 400 Model 'fixture' isn't included in subscribed plan";

function runtimeFailure(t: TestContext, f: FallbackFixture, initialError: string) {
  let error: string | undefined = initialError;
  const call = f.host.callCapability;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => args[1] === 'harness.send' && error
    ? { accepted: true, complete: false, error } : call(...args));
  return (next?: string) => { error = next; };
}

async function runtimePausedFixture(t: TestContext, error = authFailure) {
  const f = await fixture(t, 'auto');
  await f.rpc('members.start', f.input());
  f.errors.set('backup', 'ACCOUNT_NOT_FOUND');
  f.errors.set('other', 'ACCOUNT_NOT_FOUND');
  const setFailure = runtimeFailure(t, f, error);
  const failed = await f.send();
  await until(async () => await f.deliveryStatus(failed) === 'failed' && f.live.size === 0);
  const paused = (await f.worker()).fallbackRun;
  assert.equal(paused?.stopped, true);
  assert.equal(paused?.originRuntimeFault?.kind, error === authFailure ? 'auth_failed' : 'model_unsupported');
  return { ...f, setFailure };
}

test('M1 real quota exhaustion within the wait threshold still blocks an explicit unlock', async t => {
  for (const method of ['members.start', 'members.restart']) {
    await t.test(method, async t => {
      const f = await runtimePausedFixture(t);
      const paused = (await f.worker()).fallbackRun;
      const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
      for (const identity of ['original', 'backup', 'other']) {
        f.errors.delete(identity);
        f.quota(identity, 'exhausted', resetsAt);
      }
      assert.equal((await f.status()).fallback?.decision?.decision, 'wait');
      await assert.rejects(f.rpc(method, f.input()), {
        code: 'FAILED_PRECONDITION', details: { code: 'QUOTA_EXHAUSTED', memberId: 'worker' },
      });
      assert.equal(f.opened.length, 1);
      assert.deepEqual((await f.worker()).fallbackRun, paused);
    });
  }
});

test('M2 a failed attempt to open the origin keeps the backup paused and requires another explicit unlock', async t => {
  for (const method of ['members.start', 'members.restart']) {
    await t.test(method, { timeout: 10_000 }, async t => {
      const f = await fixture(t, 'auto');
      await f.rpc('members.start', f.input());
      f.errors.set('other', 'ACCOUNT_NOT_FOUND');
      const setFailure = runtimeFailure(t, f, authFailure);
      const failed = await f.send();
      await until(async () => await f.deliveryStatus(failed) === 'failed' && f.live.size === 0);
      const paused = await f.worker();
      assert.deepEqual([paused.identity, paused.fallbackOrigin, paused.fallbackRun?.stopped, paused.fallbackRun?.originRuntimeFault?.kind],
        ['backup', { identity: 'original' }, true, 'auth_failed']);
      const pending = await f.send();
      setFailure();

      const opened = deferred(), release = deferred();
      let failing = true, tries = 0;
      const call = f.host.callCapability;
      t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
        if (args[1] !== 'sessions.openMember' || !failing) return call(...args);
        tries++;
        opened.resolve();
        await release.promise;
        throw Error('Origin adapter could not open a session');
      });
      t.after(() => release.resolve());
      const attempt = assert.rejects(f.rpc(method, f.input()), /Origin adapter could not open a session/);
      const during = await Promise.race([opened.promise.then(() => f.worker()), attempt.then(() => undefined)]).finally(() => release.resolve());
      await attempt;
      const after = await f.worker();
      assert.deepEqual({ tries, during: during?.fallbackRun,
        after: [after.identity, after.fallbackOrigin, after.fallbackRun] },
      { tries: 1, during: paused.fallbackRun, after: [paused.identity, paused.fallbackOrigin, paused.fallbackRun] });
      failing = false;
      await assert.rejects(f.rpc('members.directSend', { ...f.input(), text: 'Still paused after the failed open' }),
        { code: 'FAILED_PRECONDITION', details: { code: 'MEMBER_RUNTIME_AUTH_FAILED', memberId: 'worker', localized: true } });
      assert.equal(await f.deliveryStatus(pending), 'queued');
      await f.rpc(method, f.input());
      await until(async () => await f.deliveryStatus(pending) === 'delivered');
      assert.deepEqual(f.opened.map(row => row.identity), ['original', 'backup', 'original']);
    });
  }
});

test('M3 queued work resumes automatically after the paused model binding changes', async t => {
  const reconciles = t.mock.method(MemberFallback.prototype, 'reconcile');
  const f = await runtimePausedFixture(t, unsupportedModel), { workspaceId, memberId } = f.input();
  const fallback = reconciles.mock.calls[0].this as MemberFallback;
  const pending = await f.send();
  await fallback.reconcile(workspaceId, memberId, 'queued');
  assert.equal((await f.worker()).fallbackRun?.stopped, true);
  assert.equal(await f.deliveryStatus(pending), 'queued');
  assert.equal(f.opened.length, 1);

  f.setFailure();
  await writeResource(f.home, 'identity', 'original', { model: 'fixed-model' });
  await fallback.reconcile(workspaceId, memberId, 'queued');
  assert.deepEqual([f.opened.map(row => row.identity), (await f.worker()).fallbackRun?.stopped],
    [['original', 'original'], undefined]);
  await until(async () => await f.deliveryStatus(pending) === 'delivered');
  assert.equal((await f.events()).some(row => row.from === 'system' && row.text?.includes('当前身份额度已恢复')), false);
});

test('M4 healthy backup lifecycle operations retain the unresolved origin fault after cooldown', async t => {
  for (const method of ['members.start', 'members.restart']) {
    await t.test(method, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await fixture(t, 'auto');
      const { id: originSession } = await f.rpc<{ id: string }>('members.start', f.input());
      const call = f.host.callCapability;
      t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) =>
        args[1] === 'harness.send' && args[2]?.sessionId === originSession
          ? { accepted: true, complete: false, error: unsupportedModel } : call(...args));
      const delivered = await f.send();
      await until(async () => await f.deliveryStatus(delivered) === 'delivered');
      const originFault = (await f.worker()).fallbackRun?.originRuntimeFault;
      assert.equal(originFault?.kind, 'model_unsupported');
      assert.equal((await f.worker()).identity, 'backup');
      assert.equal((await f.worker()).fallbackRun?.stopped, undefined);

      await f.rpc(method, f.input());
      const faultAfterStart = (await f.worker()).fallbackRun?.originRuntimeFault;
      t.mock.timers.tick(60_001);
      const scans = t.mock.method(MemberFallback.prototype, 'quotaChanged');
      f.quota('original', 'ok');
      const scanning = (scans.mock.calls.at(-1)?.this as MemberFallback | undefined)?.['scanning'];
      assert.ok(scanning);
      await scanning;
      assert.deepEqual({ faultAfterStart, identity: (await f.worker()).identity, newest: f.opened.at(-1)?.identity },
        { faultAfterStart: originFault, identity: 'backup', newest: 'backup' });
    });
  }
});

const requestSeatPermission = (f: FallbackFixture) => fixtureMcp<{ approvalId: string }>(
  f.rpc, groupCaller(f.input().workspaceId, f.input().memberId), 'hikoo-group-chat', 'request_boundary_access',
  { reason: 'Fixture seat permission request', seatPermission: { permissionMode: 'edits' } },
);

test('M5 rejecting a boundary approval leaves an auth-paused notification queued', async t => {
  const f = await fixture(t, 'auto');
  await f.rpc('members.start', f.input());
  const { approvalId } = await requestSeatPermission(f);
  f.errors.set('backup', 'ACCOUNT_NOT_FOUND');
  f.errors.set('other', 'ACCOUNT_NOT_FOUND');
  const setFailure = runtimeFailure(t, f, authFailure);
  const failed = await f.send();
  await until(async () => await f.deliveryStatus(failed) === 'failed' && f.live.size === 0);
  const paused = (await f.worker()).fallbackRun;
  assert.equal(paused?.originRuntimeFault?.kind, 'auth_failed');
  setFailure();

  const { item } = await f.rpc<{ item: { status: string } }>('groups.boundaryApprovals.decide',
    { workspaceId: f.input().workspaceId, approvalId, decision: 'reject' });
  assert.equal(item.status, 'rejected');
  assert.deepEqual({ run: (await f.worker()).fallbackRun, opens: f.opened.length, sends: f.sent },
    { run: paused, opens: 1, sends: [] });
  assert.equal(await f.deliveryStatus(approvalId), 'queued');
});

test('M5 approving a healthy member still retries a pending rebind to deliver the notification', async t => {
  const f = await fixture(t, 'prompt');
  const { id: original } = await f.rpc<{ id: string }>('members.start', f.input());
  const { approvalId } = await requestSeatPermission(f);
  f.quota('original', 'exhausted');
  f.failClose();
  await assert.rejects(f.rpc('members.fallback.apply', f.input()), /Temporary close failure/);
  f.quota('original', 'ok');
  f.failClose();
  const rebind = t.mock.method(Members.prototype, 'rebind');
  const { item } = await f.rpc<{ item: { status: string } }>('groups.boundaryApprovals.decide',
    { workspaceId: f.input().workspaceId, approvalId, decision: 'approve' });
  assert.equal(item.status, 'approved');
  assert.equal((await f.worker()).permissionMode, 'edits');
  await until(async () => await f.deliveryStatus(approvalId) === 'delivered');
  assert.deepEqual(rebind.mock.calls.map(call => call.arguments.slice(0, 2)), [[f.input().workspaceId, f.input().memberId]]);
  assert.ok(f.closed.includes(original));
  assert.equal(f.opened.at(-1)?.identity, 'backup');
  assert.deepEqual(f.sent, [f.opened.at(-1)!.id]);
});

test('T-166-1 runtime pause reports its cause and accepts an explicit start after recovery', async t => {
  for (const [error, code, message] of [
    [authFailure, 'MEMBER_RUNTIME_AUTH_FAILED', /身份认证失败.*。$/],
    [unsupportedModel, 'MEMBER_RUNTIME_MODEL_UNSUPPORTED', /模型不受支持或不可用.*。$/],
  ] as const) {
    await t.test(`${code} on a direct send`, async t => {
      const f = await runtimePausedFixture(t, error);
      await assert.rejects(f.rpc('members.directSend', { ...f.input(), text: 'While paused' }), {
        code: 'FAILED_PRECONDITION', message, details: { code, memberId: 'worker', localized: true },
      });
      assert.equal(f.opened.length, 1);
      assert.equal((await f.worker()).fallbackRun?.stopped, true);
    });
  }
  for (const viaLead of [false, true]) {
    await t.test(viaLead ? 'start_member' : 'members.start', async t => {
      const f = await runtimePausedFixture(t);
      const pending = await f.send();
      assert.equal(await f.deliveryStatus(pending), 'queued');
      f.setFailure();
      if (viaLead) await f.leadTool('start_member');
      else await f.rpc('members.start', f.input());
      assert.equal((await f.worker()).fallbackRun, undefined);
      await until(async () => await f.deliveryStatus(pending) === 'delivered');
      assert.deepEqual(f.opened.map(row => row.identity), ['original', 'original']);
      assert.deepEqual(f.sent, [f.opened[1].id]);
      assert.equal((await f.events()).some(row => row.from === 'system' && row.text?.includes('当前身份额度已恢复')), false);
    });
  }
});

test('T-166-2 explicit restart clears the runtime pause before delivery resumes', async t => {
  for (const viaLead of [false, true]) {
    await t.test(viaLead ? 'restart_member' : 'members.restart', async t => {
      const f = await runtimePausedFixture(t);
      const pending = await f.send();
      assert.equal(await f.deliveryStatus(pending), 'queued');
      f.setFailure();
      if (viaLead) await f.leadTool('restart_member', { newSession: true });
      else await f.rpc('members.restart', { ...f.input(), newSession: true });
      assert.equal((await f.worker()).fallbackRun, undefined);
      await until(async () => await f.deliveryStatus(pending) === 'delivered');
      assert.equal((await f.status()).status.state, 'idle');
      assert.deepEqual(f.opened.map(row => row.identity), ['original', 'original']);
      assert.deepEqual(f.sent, [f.opened[1].id]);
    });
  }

  await t.test('restart of an idle session carrying a persisted pause', async t => {
    const f = await runtimePausedFixture(t);
    const saved = await readGroup(f.root) as ProjectGroup;
    const unpaused = { ...saved, members: saved.members.map(member => member.id === 'worker'
      ? { ...member, fallbackRun: undefined } : member) };
    f.setFailure();
    await writeGroup(f.root, unpaused);
    await f.rpc('members.start', f.input());
    await writeGroup(f.root, saved);
    const pending = await f.send();
    assert.equal(await f.deliveryStatus(pending), 'queued');
    await f.rpc('members.restart', { ...f.input(), newSession: true });
    assert.equal((await f.worker()).fallbackRun?.stopped, undefined);
    assert.equal((await f.worker()).fallbackRun?.originRuntimeFault, undefined);
    await until(async () => await f.deliveryStatus(pending) === 'delivered');
    assert.deepEqual(f.sent, [f.opened[2].id]);
  });

  for (const method of ['members.start', 'members.restart']) {
    await t.test(`${method} returns from a paused backup to the available origin`, async t => {
      const f = await fixture(t, 'auto');
      await f.rpc('members.start', f.input());
      f.errors.set('other', 'ACCOUNT_NOT_FOUND');
      const setFailure = runtimeFailure(t, f, authFailure);
      const failed = await f.send();
      await until(async () => await f.deliveryStatus(failed) === 'failed' && f.live.size === 0);
      const paused = await f.worker();
      assert.deepEqual([paused.identity, paused.fallbackOrigin, paused.fallbackRun?.stopped, paused.fallbackRun?.originRuntimeFault?.kind],
        ['backup', { identity: 'original' }, true, 'auth_failed']);
      const pending = await f.send();
      setFailure();
      await f.rpc(method, f.input());
      const restored = await f.worker();
      assert.deepEqual([restored.identity, restored.fallbackOrigin, restored.fallbackRun], ['original', undefined, undefined]);
      await until(async () => await f.deliveryStatus(pending) === 'delivered');
      assert.deepEqual(f.opened.map(row => row.identity), ['original', 'backup', 'original']);
    });
  }

  await t.test('a failed open retains the pause and a second runtime 401 can pause again', async t => {
    const f = await runtimePausedFixture(t);
    const paused = (await f.worker()).fallbackRun;
    f.errors.set('original', 'ACCOUNT_NOT_FOUND');
    f.failOpen();
    await assert.rejects(f.rpc('members.start', f.input()), /Temporary adapter startup failure/);
    assert.deepEqual((await f.worker()).fallbackRun, paused);
    f.errors.delete('original');
    await f.rpc('members.start', f.input());
    assert.equal((await f.worker()).fallbackRun, undefined);
    const failed = await f.send();
    await until(async () => await f.deliveryStatus(failed) === 'failed' && f.live.size === 0);
    assert.equal((await f.worker()).fallbackRun?.originRuntimeFault?.kind, 'auth_failed');
    assert.equal((await f.worker()).fallbackRun?.stopped, true);
    assert.equal(f.opened.length, 2);
  });
});

test('T-166-3 real quota exhaustion still blocks both explicit entry points', async t => {
  const f = await runtimePausedFixture(t);
  for (const identity of ['original', 'backup', 'other']) {
    f.errors.delete(identity);
    f.quota(identity, 'exhausted');
  }
  for (const method of ['members.start', 'members.restart']) {
    await assert.rejects(f.rpc(method, f.input()), {
      code: 'FAILED_PRECONDITION', details: { code: 'QUOTA_EXHAUSTED', memberId: 'worker' },
    });
  }
  assert.equal(f.opened.length, 1);
  assert.equal((await f.worker()).fallbackRun?.stopped, true);
});

test('T-166-3 an exhausted single identity stays stopped when an older group has no backup chain', async t => {
  for (const method of ['members.start', 'members.restart']) {
    await t.test(method, async t => {
      const f = await fixture(t, 'auto');
      await writeGroup(f.root, { ...f.configured, members: f.configured.members.map(member => member.id === 'worker'
        ? { ...member, fallbackIdentities: undefined, fallbackRun: { tried: [], stopped: true } } : member) });
      f.quota('original', 'exhausted');
      await assert.rejects(f.rpc(method, f.input()), {
        code: 'FAILED_PRECONDITION', details: { code: 'QUOTA_EXHAUSTED', memberId: 'worker' },
      });
      assert.equal(f.opened.length, 0);
      assert.equal((await f.worker()).fallbackRun?.stopped, true);
    });
  }
});

test('an accepted model error requeues the original group message and blocks restoration until the binding changes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t, 'auto');
  const { id: original } = await f.rpc<{ id: string }>('members.start', f.input());
  const call = f.host.callCapability, first = t.mock.fn();
  const error = "API Error: 400 Model 'claude-opus' isn't included in subscribed plan";
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === original && !first.mock.callCount()) {
      first(params.messageId);
      f.emit(original, { type: 'turn-failed', messageId: params.messageId, error });
      return { accepted: true, complete: false, error };
    }
    return call(...args);
  });
  const messageId = await f.send();
  await until(async () => deliveries(await f.events()).get(pair(messageId, 'worker'))?.status === 'delivered');
  const receipts = (await readEvents(workspacePaths(f.root).events)).filter(row => row.type === 'delivery' && row.messageId === messageId);
  assert.ok(receipts.some(row => row.status === 'queued' && row.reason === RUNTIME_FALLBACK_REQUEUE));
  assert.equal(receipts.some(row => row.status === 'failed'), false);
  assert.deepEqual(f.opened.map(row => row.identity), ['original', 'backup']);
  assert.deepEqual(f.sent, [f.opened[1].id]);
  assert.equal((await readGroup(f.root) as ProjectGroup).members[1].fallbackRun?.originRuntimeFault?.kind, 'model_unsupported');
  t.mock.timers.tick(60_001);
  f.quota('original', 'ok');
  assert.equal((await f.status()).fallback?.originAutoRestoreReady, false);
  await writeResource(f.home, 'identity', 'original', { model: 'fixed-model' });
  assert.equal((await f.status()).fallback?.originAutoRestoreReady, true);
});

test('a runtime quota failure requeues once in either scan and RPC order', async t => {
  for (const scanFirst of [false, true]) {
    await t.test(scanFirst ? 'quota scan enters the queue first' : 'send RPC returns first', async t => {
      const f = await fixture(t, 'auto'), { workspaceId, memberId } = f.input();
      const { id: original } = await f.rpc<{ id: string }>('members.start', f.input());
      const rpcMayReturn = deferred();
      const publishQuota = () => f.quota('original', 'exhausted', new Date(Date.now() + 135 * 3_600_000).toISOString());
      if (scanFirst) {
        const reconcile = MemberFallback.prototype.reconcile;
        t.mock.method(MemberFallback.prototype, 'reconcile', function (this: MemberFallback, ...args: Parameters<typeof reconcile>) {
          const result = reconcile.apply(this, args);
          if (args[0] === workspaceId && args[1] === undefined) rpcMayReturn.resolve();
          return result;
        });
      } else {
        const runtimeTurn = MemberFallback.prototype.runtimeTurn;
        t.mock.method(MemberFallback.prototype, 'runtimeTurn', function (this: MemberFallback, ...args: Parameters<typeof runtimeTurn>) {
          const result = runtimeTurn.apply(this, args);
          if (args[2].sessionId === original && args[2].failed) publishQuota();
          return result;
        });
      }
      const call = f.host.callCapability;
      t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
        const [, method, params] = args;
        if (method !== 'harness.send' || params?.sessionId !== original) return call(...args);
        const error = 'Quota exhausted (rate_limit): ⚠ Third-party quota reached.';
        if (scanFirst) publishQuota();
        f.emit(original, { type: 'turn-failed', messageId: params.messageId, error });
        if (scanFirst) await rpcMayReturn.promise;
        return { accepted: true, complete: false, error };
      });
      const messageId = await f.send(), key = pair(messageId, memberId);
      await until(async () => ['delivered', 'failed'].includes(deliveries(await f.events()).get(key)?.status ?? ''));
      const receipts = (await readEvents(workspacePaths(f.root).events))
        .filter(row => row.type === 'delivery' && row.messageId === messageId && row.to === memberId);
      assert.deepEqual([f.opened.map(row => row.identity), f.sent, receipts.filter(row => row.reason === RUNTIME_FALLBACK_REQUEUE).length,
        receipts.at(-1)?.status], [['original', 'backup'], [f.opened[1]?.id], 1, 'delivered']);
    });
  }
});

test('a startup failure on the first backup keeps the 400 batch queued for the next backup', async t => {
  const f = await fixture(t, 'auto');
  const { id: original } = await f.rpc<{ id: string }>('members.start', f.input());
  const call = f.host.callCapability;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === original) {
      f.failOpen();
      return { accepted: true, complete: false, error: "API Error: 400 Model 'fixture' isn't included in subscribed plan" };
    }
    return call(...args);
  });
  const messageId = await f.send();
  await until(async () => deliveries(await f.events()).get(pair(messageId, 'worker'))?.status === 'delivered');
  const receipts = (await readEvents(workspacePaths(f.root).events)).filter(row => row.type === 'delivery' && row.messageId === messageId);
  assert.ok(receipts.some(row => row.status === 'queued' && row.reason === RUNTIME_FALLBACK_REQUEUE));
  assert.equal(receipts.some(row => row.status === 'failed'), false);
  const active = (await readGroup(f.root) as ProjectGroup).members[1];
  assert.deepEqual([active.identity, active.fallbackRun?.tried], ['other', ['backup', 'other']]);
  assert.deepEqual(f.sent, [f.opened.at(-1)?.id]);
});

test('runtime prompt recommends once and manual fallback can select a usable backup with healthy quota', async t => {
  const f = await fixture(t, 'prompt');
  await f.rpc('members.start', f.input());
  const call = f.host.callCapability;
  const error = 'HTTP 401 authentication failed: api_key=sk-fixture-secret-value';
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) =>
    args[1] === 'harness.send' ? { accepted: true, complete: false, error } : call(...args));
  for (let index = 0; index < 2; index++) {
    const messageId = await f.send();
    await until(async () => deliveries(await f.events()).get(pair(messageId, 'worker'))?.status === 'failed');
  }
  const notices = (await f.events()).filter(event => event.from === 'system' && event.text.includes('建议切换至备选身份'));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /HTTP 401.*REDACTED/);
  assert.equal(f.opened.length, 1);
  await assert.rejects(f.rpc('members.fallback.apply', { ...f.input(), identityId: 'missing' }),
    { details: { code: 'FALLBACK_RECOMMENDATION_CHANGED', memberId: 'worker' } });
  await f.rpc('members.fallback.apply', { ...f.input(), identityId: 'other' });
  const active = (await readGroup(f.root) as ProjectGroup).members[1];
  assert.equal(active.identity, 'other');
  assert.equal(active.fallbackRun?.manualOverride, true);
  assert.equal((await f.status()).fallback?.originAutoRestoreReady, false);
});

test('an exhausted runtime fallback chain stops the member and keeps the failed receipt', async t => {
  const f = await fixture(t, 'auto');
  await f.rpc('members.start', f.input());
  f.errors.set('backup', 'ACCOUNT_NOT_FOUND');
  f.errors.set('other', 'ACCOUNT_NOT_FOUND');
  const call = f.host.callCapability;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) =>
    args[1] === 'harness.send' ? { accepted: true, complete: false, error: 'API Error: 429 Too Many Requests' } : call(...args));
  const messageId = await f.send();
  await until(async () => deliveries(await f.events()).get(pair(messageId, 'worker'))?.status === 'failed');
  assert.equal((await readGroup(f.root) as ProjectGroup).members[1].fallbackRun?.stopped, true);
  assert.equal(f.opened.length, 1);
  assert.ok((await f.events()).some(row => row.from === 'system' && row.text.includes('暂无可用备选身份，已暂停运行')));
});

test('a create-429 queues the original message and delivers it after automatic Claude fallback', async t => {
  const f = await fixture(t, 'auto', ['worker'], true);
  const { id: original } = await f.rpc<{ id: string }>('members.start', f.input());
  const call = f.host.callCapability;
  const firstAttempt = t.mock.fn(() => {
    f.quota('family-native', 'exhausted', new Date(Date.now() + 12 * 3_600_000).toISOString(), 'gemini');
    throw unavailable('CreateConversation rejected', { status: 429, code: 'NOT_SENT' });
  });
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === original) return firstAttempt();
    return call(...args);
  });
  const messageId = await f.send();
  const events = () => readEvents(workspacePaths(f.root).events);
  await until(async () => deliveries(await events()).get(pair(messageId, 'worker'))?.status === 'delivered');
  const receipts = (await events()).filter(row => row.type === 'delivery' && row.messageId === messageId && row.to === 'worker');
  const attempted = receipts.findIndex(row => row.status === 'unverified');
  assert.ok(attempted >= 0 && receipts.slice(attempted + 1, -1).some(row => row.status === 'queued'));
  assert.ok(receipts.every(row => row.status !== 'failed'));
  assert.equal(firstAttempt.mock.callCount(), 1);
  const backup = f.opened.find(row => row.identity === 'backup');
  assert.ok(backup);
  assert.deepEqual(f.sent, [backup.id]);
});

test('group delivery preserves local failure receipts and switches for a real create-429 with healthy quota', async t => {
  const f = await fixture(t, 'auto');
  f.quota('original', 'ok');
  const start = () => f.rpc<{ id: string }>('members.start', f.input());
  let { id: original } = await start();
  const call = f.host.callCapability;
  const faults = [timeoutError('Local RPC timed out'), unavailable('Background service closed', { code: 'DAEMON_STOPPED' }),
    unavailable('CreateConversation rejected', { status: 429, code: 'NOT_SENT' })];
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === original && faults.length) {
      f.emit(original, { type: 'turn-failed', messageId: params.messageId, error: 'Request failed' });
      throw faults.shift();
    }
    return call(...args);
  });
  const receipt = async (id: string) => deliveries(await f.events()).get(pair(id, 'worker'));
  for (let index = 0; index < 2; index++) {
    const id = await f.send();
    await until(async () => (await receipt(id))?.status === 'failed');
    assert.equal((await f.status()).status.state, 'error');
    ({ id: original } = await start());
  }
  const active = async () => (await readGroup(f.root) as ProjectGroup).members[1];
  assert.equal((await active()).identity, 'original');
  assert.equal((await active()).fallbackRun, undefined);
  const id = await f.send();
  await until(async () => (await receipt(id))?.status === 'delivered');
  assert.deepEqual(f.opened.map(row => row.identity), ['original', 'original', 'original', 'backup']);
  assert.equal((await active()).fallbackRun?.originRuntimeFault?.kind, 'rate_limited');
  assert.deepEqual(f.sent, [f.opened.at(-1)?.id]);
});

test('member direct sends merge early terminal events with local daemon and upstream 429 RPC errors', async t => {
  const f = await fixture(t, 'auto');
  f.quota('original', 'ok');
  const { id: sessionId } = await f.rpc<{ id: string }>('members.start', f.input());
  const runtime = t.mock.method(MemberFallback.prototype, 'runtimeTurn');
  const call = f.host.callCapability;
  const faults = [unavailable('Background service closed', { code: 'DAEMON_STOPPED' }),
    unavailable('Background service closed', { code: 'DAEMON_STOPPED' }),
    unavailable('CreateConversation rejected', { status: 429, code: 'NOT_SENT' })];
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === sessionId) {
      f.emit(sessionId, { type: 'turn-failed', messageId: params.messageId, error: 'Request failed' });
      throw faults.shift();
    }
    return call(...args);
  });
  const input = { ...f.input(), text: 'Direct message' };
  const awaitRuntime = async (count: number) => {
    await until(() => runtime.mock.callCount() >= count);
    await runtime.mock.calls[count - 1].result;
  };
  const active = async () => (await readGroup(f.root) as ProjectGroup).members[1];
  for (let count = 1; count <= 2; count++) {
    await assert.rejects(f.rpc('members.directSend', input), { code: 'UNAVAILABLE', details: { code: 'DAEMON_STOPPED' } });
    await awaitRuntime(count);
  }
  assert.equal((await active()).identity, 'original');
  assert.equal((await active()).fallbackRun, undefined);
  await assert.rejects(f.rpc('members.directSend', input), { code: 'UNAVAILABLE', details: { code: 'NOT_SENT', status: 429 } });
  await awaitRuntime(3);
  assert.equal(runtime.mock.callCount(), 3);
  assert.deepEqual(f.opened.map(row => row.identity), ['original', 'backup']);
  assert.equal((await active()).fallbackRun?.originRuntimeFault?.kind, 'rate_limited');
  assert.deepEqual(f.sent, []);
});

test('a lead with an unconfigured primary starts on the ready backup for a queued message in prompt mode', async t => {
  const f = await fixture(t, 'prompt');
  await writeResource(f.home, 'identity', 'original', { specVersion: '1', name: 'Pending' }, { replace: true });
  await writeGroup(f.root, { ...f.configured, leadMemberId: 'worker' });
  const messageId = await f.send();
  await until(async () => deliveries(await f.events()).get(pair(messageId, 'worker'))?.status === 'delivered');
  assert.deepEqual(f.opened.map(row => row.identity), ['backup']);
  const active = (await readGroup(f.root) as ProjectGroup).members[1];
  assert.deepEqual([active.identity, active.fallbackOrigin, active.fallbackRun?.tried], ['backup', { identity: 'original' }, ['backup']]);
  assert.ok(Number.isFinite(Date.parse(active.fallbackRun?.switchedAt ?? '')));
  assert.ok((await f.events()).some(event => event.from === 'system' && /当前身份.+已切换至备选身份 backup/.test(event.text)));
  await writeResource(f.home, 'identity', 'original', { harness: 'original' });
  assert.equal((await f.status()).fallback?.originRecovered, true);
  assert.equal(f.opened.length, 1);
});

test('manual start reports setup when the chain is unavailable and retries without entering quota pause', async t => {
  const f = await fixture(t, 'auto');
  await writeResource(f.home, 'identity', 'original', { specVersion: '1', name: 'Pending' }, { replace: true });
  for (const id of ['backup', 'other']) f.errors.set(id, 'ACCOUNT_NOT_FOUND');
  await assert.rejects(f.rpc('members.start', f.input()), { details: { code: 'HARNESS_UNCONFIGURED', memberId: 'worker' } });
  assert.equal((await readGroup(f.root))!.members[1].fallbackRun, undefined);
  assert.equal(f.opened.length, 0);
  f.errors.delete('backup');
  await f.rpc('members.start', f.input());
  assert.deepEqual(f.opened.map(row => row.identity), ['backup']);
});

test('a seat without backups converts core setup issues to a setup error', async t => {
  const f = await fixture(t, 'prompt');
  await writeGroup(f.root, { ...f.configured, members: f.configured.members.map(member =>
    ({ ...member, fallbackIdentities: undefined })) });
  const call = f.host.callCapability;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    if (args[1] === 'sessions.openMember') throw failedPrecondition('Resolve identity issues before continuing.', {
      issues: [{ code: 'HARNESS_UNCONFIGURED', severity: 'error' }],
    });
    return call(...args);
  });
  await assert.rejects(f.rpc('members.start', f.input()), { details: { code: 'HARNESS_UNCONFIGURED', memberId: 'worker' } });
  assert.equal((await readGroup(f.root))!.members[1].fallbackRun, undefined);
});

test('cold direct send and restart switch once before opening the member session', async t => {
  for (const [method, settings] of [
    ['members.directSend', { text: 'Send on the available identity' }],
    ['members.restart', { newSession: true }],
  ] as const) {
    await t.test(method, { timeout: 5000 }, async subtest => {
      const f = await fixture(subtest, 'prompt');
      await writeResource(f.home, 'identity', 'original', { specVersion: '1', name: 'Pending' }, { replace: true });
      f.errors.set('backup', 'ACCOUNT_NOT_FOUND');
      f.errors.set('other', 'ACCOUNT_NOT_FOUND');
      const input = { ...f.input(), ...settings };
      await assert.rejects(f.rpc(method, input, { callerKind: 'plugin', callerId: 'hikoo.other' }), { code: 'FORBIDDEN' });
      await assert.rejects(f.rpc(method, input), { details: { code: 'HARNESS_UNCONFIGURED', memberId: 'worker' } });
      assert.equal((await readGroup(f.root))!.members[1].fallbackRun, undefined);
      assert.equal(f.opened.length, 0);

      f.errors.delete('backup');
      const result = await f.rpc<{ sessionId: string }>(method, input);
      assert.deepEqual(f.opened.map(row => [row.id, row.identity]), [[result.sessionId, 'backup']]);
      assert.deepEqual(f.closed, []);
      const active = (await readGroup(f.root) as ProjectGroup).members[1];
      assert.deepEqual([active.fallbackOrigin, active.fallbackRun?.tried], [{ identity: 'original' }, ['backup']]);
      assert.equal((await f.events()).filter(row => row.from === 'system' && row.text.includes('已切换至备选身份 backup')).length, 1);
      if (method === 'members.directSend') assert.deepEqual(f.sent, [result.sessionId]);
    });
  }
});

test('Gemini exhaustion switches to Claude on the same harness, then to the shared fallback and recovers Gemini independently', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t, 'auto', ['worker', 'reader'], true);
  await f.rpc('secretary.create', { id: 'quota-observer', identity: 'other', enabled: true });
  await f.rpc('members.start', f.input());
  const reader = await f.rpc<{ id: string }>('members.start', f.input('reader'));
  const reset = new Date(Date.now() + 12 * 3_600_000).toISOString();
  const state = () => f.rpc<Awaited<ReturnType<Secretary['get']>>>('secretary.get', { secretaryId: 'quota-observer' });
  const notices = async () => (await f.events()).filter(event => event.from === 'system').map(event => event.text);
  f.quota('family-native', 'ok', undefined, 'claude');
  f.quota('family-native', 'exhausted', reset, 'gemini');
  await until(() => f.opened.some(row => row.memberId === 'worker' && row.identity === 'backup'));
  await until(async () => (await notices()).some(text => text.includes('Gemini 模型额度耗尽') && text.includes('大圣女（AG）')));
  await until(async () => (await state()).chat.some(row => row.quotaAlert?.bucket === 'gemini'));
  const geminiAlert = (await state()).chat.find(row => row.quotaAlert?.bucket === 'gemini')!;
  assert.match(geminiAlert.text, /本机 Harness「[^」]+」的 Gemini 模型额度已耗尽/);
  assert.ok(!geminiAlert.quotaAlert?.affectedNames?.includes('同引擎 Claude 成员'));
  assert.ok(f.live.has(reader.id));
  const refreshed = await f.rpc<{ snapshots: UnifiedQuotaSnapshot[] }>('members.quota.refresh', f.input());
  assert.deepEqual(refreshed.snapshots.map(row => row.bucket).sort(), ['claude', 'gemini']);

  f.quota('family-native', 'exhausted', reset, 'claude');
  await until(async () => (await notices()).some(text => text.includes('Claude 模型额度耗尽') && text.includes('大肥鱼')));
  await until(async () => (await state()).chat.some(row => row.quotaAlert?.bucket === 'claude'));
  assert.deepEqual(f.opened.filter(row => row.memberId === 'worker').map(row => row.identity), ['original', 'backup', 'other']);
  assert.equal((await f.status()).fallback?.originRecovered, false);
  f.quota('family-native', 'ok', undefined, 'gemini');
  await until(async () => (await f.status()).fallback?.originAutoRestoreReady === true);
  assert.equal(f.opened.at(-1)?.identity, 'other');
  t.mock.timers.tick(60_000);
  f.quota('family-native', 'ok', undefined, 'gemini');
  await until(async () => (await notices()).some(text => text.includes('已自动切回原身份')));
  assert.equal(f.opened.at(-1)?.identity, 'original');
  assert.equal((await f.status()).fallback?.origin, undefined);
  const stillExhausted = await f.rpc<{ snapshots: UnifiedQuotaSnapshot[] }>('members.quota.refresh', f.input('reader'));
  assert.deepEqual(stillExhausted.snapshots.map(row => [row.bucket, row.state]), [['claude', 'exhausted']]);
});

test('member auto restore waits for a running delivery and retries a failed close', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t, 'auto');
  await f.rpc('members.start', f.input());
  f.quota('original', 'exhausted');
  await until(async () => (await f.events()).some(event => event.text?.includes('已切换至备选身份')));
  const backup = f.opened.at(-1)!;
  const entered = deferred(), finish = deferred(), closeFailed = deferred(), call = f.host.callCapability;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'harness.send' && params?.sessionId === backup.id) {
      entered.resolve();
      await finish.promise;
    }
    try { return await call(...args); }
    catch (error) {
      if (method === 'harness.closeSession' && params?.sessionId === backup.id) closeFailed.resolve();
      throw error;
    }
  });
  await f.send();
  try {
    await entered.promise;
    t.mock.timers.tick(60_000);
    f.quota('original', 'ok');
    await until(async () => (await f.status()).fallback?.originAutoRestoreReady === true);
    assert.equal(f.live.has(backup.id), true);
    f.failClose();
  } finally { finish.resolve(); }
  await closeFailed.promise;
  await until(async () => {
    const member = (await readGroup(f.root) as ProjectGroup).members[1];
    return member.identity === 'backup' && member.fallbackOrigin?.identity === 'original';
  });
  assert.ok(!(await f.events()).some(event => event.text?.includes('已自动切回原身份')));
  t.mock.timers.tick(60_000);
  f.quota('original', 'ok');
  await until(async () => (await f.events()).some(event => event.text?.includes('已自动切回原身份')));
  assert.equal(f.opened.at(-1)?.identity, 'original');
});

test('known exhaustion is acted on at start and delivery without waiting for a new quota event', async t => {
  const f = await fixture(t, 'auto', ['worker', 'reader']);
  f.quota('original', 'exhausted');
  f.quota('backup', 'exhausted');
  await f.rpc('members.start', f.input());
  assert.deepEqual(f.opened.map(row => row.identity), ['other']);
  await writeGroup(f.root, { ...f.configured, fallback: { mode: 'prompt' },
    members: (await readGroup(f.root))!.members });
  const original = await f.rpc<{ id: string }>('members.start', f.input('reader'));
  await writeGroup(f.root, { ...f.configured, members: (await readGroup(f.root))!.members });
  const messageId = await f.send('reader');
  await until(async () => deliveries(await f.events()).get(pair(messageId, 'reader'))?.status === 'delivered');
  assert.deepEqual(f.closed, [original.id]);
  assert.deepEqual(f.sent, [f.opened.at(-1)!.id]);
  assert.match(f.opened.at(-1)!.prompt, /Continue the queued task/);
  f.quota('backup', 'ok');
  f.quota('other', 'exhausted');
  f.quota('other', 'exhausted');
  await until(async () => (await f.events()).filter(event => event.from === 'system' && event.text.includes('已切换至备选身份 backup')).length === 2);
  assert.deepEqual(f.opened.filter(row => row.identity === 'backup').map(row => row.memberId).sort(), ['reader', 'worker']);
  assert.deepEqual(f.sent, [f.opened[2].id]);
});

test('policy-stopped seats resume queued work after quota recovers and a manual stop cancels that resume', async t => {
  const f = await fixture(t, 'auto', ['worker', 'reader']);
  for (const id of ['backup', 'other']) f.quota(id, 'exhausted');
  await f.rpc('members.start', f.input());
  await f.rpc('members.start', f.input('reader'));
  f.quota('original', 'exhausted');
  await until(() => f.live.size === 0);
  const messageId = await f.send();
  const stoppedId = await f.send('reader');
  await f.rpc('members.stop', f.input('reader'));
  f.quota('backup', 'ok');
  await until(async () => deliveries(await f.events()).get(pair(messageId, 'worker'))?.status === 'delivered');
  assert.deepEqual(f.opened.filter(row => row.identity === 'backup').map(row => row.memberId), ['worker']);
  assert.equal(deliveries(await f.events()).get(pair(stoppedId, 'reader'))?.status, 'queued');
});

test('a rejected single or batch archive keeps a deferred mention eligible for quota recovery', async t => {
  const f = await fixture(t, 'prompt'), { workspaceId, memberId } = f.input();
  const blocked = 'blocked-group', root = join(dirname(f.root), blocked);
  await mkdir(root);
  await createWorkspace(f.home, { id: blocked, name: 'Blocked group', rootPath: root, repos: [] });
  await writeGroup(root, group);
  f.quota('original', 'exhausted');
  const messageId = await f.send();
  const call = f.host.callCapability;
  let activeWorkspace = workspaceId;
  t.mock.method(f.host, 'callCapability', async (...args: Parameters<typeof call>) => {
    const [, method, params] = args;
    if (method === 'sessions.activeInWorkspace' && params?.workspaceId === activeWorkspace) return [{ id: 'busy' }];
    return call(...args);
  });
  const needsConfirmation = (error: unknown) => (error as { details?: { code?: string } }).details?.code === 'WORKSPACE_ACTIVE_SESSIONS';
  await assert.rejects(f.rpc('workspaces.setArchived', { workspaceId, archived: true }), needsConfirmation);
  activeWorkspace = blocked;
  await assert.rejects(f.rpc('listPrefs.setMany', { items: [workspaceId, blocked].map(id => ({ key: `group:${id}`, archived: true })) }), needsConfirmation);
  assert.equal(f.opened.length, 0);
  f.quota('original', 'ok');
  await until(async () => deliveries(await f.events()).get(pair(messageId, memberId))?.status === 'delivered');
  assert.deepEqual(f.opened.map(row => row.identity), ['original']);
});

test('archive clears stopped member errors and quota resume markers while keeping the queued message', async t => {
  for (const stopActive of [false, true]) {
    const f = await fixture(t, 'auto'), { workspaceId, memberId } = f.input();
    f.failOpen();
    await assert.rejects(f.rpc('members.start', f.input()), /Temporary adapter startup failure/);
    assert.equal((await f.status()).status.state, 'error');
    await writeGroup(f.root, { ...f.configured, lifecycle: 'paused', members: f.configured.members.map(member => member.id === memberId
      ? { ...member, fallbackRun: { tried: [], stopped: true } } : member) });
    const messageId = await f.send();
    if (stopActive) await f.rpc('workspaces.setArchived', { workspaceId, archived: true, stopActive });
    else await f.rpc('listPrefs.set', { key: `group:${workspaceId}`, archived: true });
    await f.rpc('workspaces.setArchived', { workspaceId, archived: false });
    const saved = await readGroup(f.root) as ProjectGroup;
    assert.equal(saved.members.find(member => member.id === memberId)?.fallbackRun?.stopped, undefined);
    assert.equal((await f.status()).status.state, 'stopped');
    assert.equal(deliveries(await f.events()).get(pair(messageId, memberId))?.status, 'queued');
    assert.equal(f.opened.length, 0);
  }
});

test('manual stop clears a quota pause committed while the member is stopping', { timeout: 5000 }, async t => {
  const f = await fixture(t, 'auto'), { memberId } = f.input();
  for (const id of ['original', 'backup', 'other']) f.quota(id, 'exhausted');
  const staged = deferred(), commit = deferred(), stopping = deferred(), stage = Members.prototype.stageBindingChanges;
  t.mock.method(Members.prototype, 'stageBindingChanges', async function (this: Members, ...args: Parameters<Members['stageBindingChanges']>) {
    const result = await stage.apply(this, args);
    if (args[1].members.some(member => member.id === memberId && member.fallbackRun?.stopped)) {
      staged.resolve();
      await commit.promise;
    }
    return result;
  });
  const messageId = await f.send();
  let stopped: Promise<unknown> | undefined;
  try {
    await staged.promise;
    const list = Members.prototype.listSessions;
    t.mock.method(Members.prototype, 'listSessions', function (this: Members) {
      stopping.resolve();
      return list.call(this);
    });
    stopped = f.rpc('members.stop', f.input());
    await stopping.promise;
  } finally { commit.resolve(); }
  await stopped;
  await until(async () => (await f.events()).some(event => event.text?.includes('暂无可用备选身份')));
  f.quota('backup', 'ok');
  const saved = await readGroup(f.root) as ProjectGroup;
  assert.equal(saved.members.find(member => member.id === memberId)?.fallbackRun?.stopped, undefined);
  assert.equal(deliveries(await f.events()).get(pair(messageId, memberId))?.status, 'queued');
  assert.equal(f.opened.length, 0);
});

test('an explicit mention wakes the restored origin when the standby backup is exhausted', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t, 'auto'), { memberId } = f.input();
  const configured: ProjectGroup = { ...f.configured, lifecycle: 'paused', members: f.configured.members.map(member => member.id === memberId
    ? { ...member, identity: 'backup', fallbackOrigin: { identity: 'original' }, fallbackRun: { tried: ['backup'], switchedAt: new Date().toISOString() } }
    : member) };
  await writeGroup(f.root, configured);
  const checks = t.mock.method(MemberFallback.prototype, 'reconcile');
  for (const [identity, state] of [['original', 'ok'], ['backup', 'exhausted']] as const) {
    const before = checks.mock.callCount();
    f.quota(identity, state);
    await until(() => checks.mock.callCount() > before);
    await checks.mock.calls.at(-1)?.result;
  }
  await writeGroup(f.root, { ...configured, lifecycle: 'active' });
  t.mock.timers.tick(60_000);
  const messageId = await f.send();
  await until(async () => deliveries(await f.events()).get(pair(messageId, memberId))?.status === 'delivered');
  assert.deepEqual(f.opened.map(row => row.identity), ['original']);
});

test('a previously used backup can resume queued work after policy stoppage and quota recovery', async t => {
  const f = await fixture(t, 'auto');
  await f.rpc('members.start', f.input());
  f.quota('original', 'exhausted');
  await until(() => f.opened.at(-1)?.identity === 'backup');
  f.quota('backup', 'exhausted');
  await until(() => f.opened.at(-1)?.identity === 'other');
  f.quota('other', 'exhausted');
  await until(() => f.live.size === 0);
  const messageId = await f.send();
  f.quota('backup', 'ok');
  await until(async () => {
    const events = await f.events();
    return deliveries(events).get(pair(messageId, 'worker'))?.status === 'delivered'
      && events.filter(event => event.from === 'system' && event.text.includes('已切换至备选身份 backup')).length === 2;
  });
  assert.deepEqual(f.opened.map(row => row.identity), ['original', 'backup', 'other', 'backup']);
  assert.deepEqual(f.sent, [f.opened.at(-1)!.id]);
});

test('skips invalid accounts and permits recovery after a failed startup, with a busy return guard', async t => {
  const f = await fixture(t, 'prompt');
  f.errors.set('backup', 'ACCOUNT_NOT_FOUND');
  f.quota('original', 'exhausted');
  const original = await f.rpc<{ id: string }>('members.start', f.input());
  const recommended = (await f.status()).fallback?.decision;
  assert.equal(recommended?.decision === 'fallback' && recommended.recommendedFallback, 'other');
  f.failOpen();
  await assert.rejects(f.rpc('members.fallback.apply', f.input()), /Temporary adapter startup failure/);
  assert.deepEqual(f.closed, [original.id]);
  assert.deepEqual((await f.status()).fallback?.origin, { identity: 'original' });
  const backup = await f.rpc<{ id: string }>('members.start', f.input());
  f.errors.set('original', 'ACCOUNT_TARGET_MISMATCH');
  f.quota('original', 'ok');
  assert.equal((await f.status()).fallback?.originRecovered, false);
  await assert.rejects(f.rpc('members.fallback.restore', f.input()), { details: { code: 'FALLBACK_ORIGIN_UNAVAILABLE', memberId: 'worker' } });
  f.errors.delete('original');
  assert.equal((await f.status()).fallback?.originRecovered, true);
  const running = f.live.get(backup.id)!;
  running.status = { ...running.status, state: 'running' };
  await assert.rejects(f.rpc('members.fallback.restore', f.input()), { code: 'BUSY', details: { code: 'MEMBER_TURN_BUSY', memberId: 'worker' } });
  running.status = { ...running.status, state: 'idle' };
  await f.rpc('members.fallback.restore', f.input());
  assert.equal(f.opened.at(-1)!.identity, 'original');
  assert.equal((await f.status()).fallback, undefined);
});

test('a failed close can be retried through start or restore after the owned old turn finishes', async t => {
  const f = await fixture(t, 'prompt');
  f.quota('original', 'exhausted');
  const { id: original } = await f.rpc<{ id: string }>('members.start', f.input());
  f.failClose();
  await assert.rejects(f.rpc('members.fallback.apply', f.input()), /Temporary close failure/);
  f.quota('original', 'ok');
  const live = f.live.get(original)!;
  live.status = { ...live.status, state: 'running' };
  const busy = { code: 'BUSY', details: { code: 'MEMBER_TURN_BUSY', memberId: 'worker' } };
  await assert.rejects(f.rpc('members.fallback.restore', f.input()), busy);
  await assert.rejects(f.rpc('members.start', f.input()), busy);
  assert.deepEqual(f.closed, []);
  live.status = { ...live.status, state: 'idle' };
  await f.rpc('members.fallback.restore', f.input());
  assert.equal(f.opened.length, 1);
  f.quota('original', 'exhausted');
  f.failClose();
  await assert.rejects(f.rpc('members.fallback.apply', f.input()), /Temporary close failure/);
  await f.rpc('members.start', f.input());
  assert.deepEqual(f.closed, [original]);
  assert.equal(f.opened.at(-1)!.identity, 'backup');
});
