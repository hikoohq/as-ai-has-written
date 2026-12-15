import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CORE_QUOTA_CHANGED_EVENT, type UnifiedQuotaSnapshot } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readGroup, writeResource } from '@hikoo-core/ai-scroll-spec';
import { decideFallback, memberFallbackStatus } from './fallback.js';
import { bucketedTargetsFromAdapters, quotaScopeOf } from './quota.js';
import { GroupTemplates, extractPortableGroupTemplate } from './templates.js';
import { group, groupFixture, stamp, until } from '../testing/groups.js';

const nowMs = Date.UTC(2026, 0, 1);
const after = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();
const exhausted: UnifiedQuotaSnapshot = {
  scope: 'harness', scopeId: 'test-cli', checkedAt: after(0), source: 'harness-event', state: 'exhausted',
};
const policyInput = {
  nowMs, member: { identity: 'primary', fallbackIdentities: ['gone', 'limited', 'backup'] },
  resolveCandidate: (id: string) => ({ exists: id !== 'gone', quota: id === 'limited' ? exhausted : undefined }),
};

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

test('a saved pending group backup is skipped until the same identity is installed', async t => {
  const f = await groupFixture(t);
  await writeResource(f.home, 'harness', 'reserve-cli', { id: 'reserve-cli', targetId: 'test-cli', entryPath: process.execPath });
  await writeResource(f.home, 'identity', 'available', { harness: 'reserve-cli' });
  const { group: saved } = await f.store.updateGroup(f.workspaceId, current => ({ ...current,
    members: current.members.map(member => member.id === 'worker' ? { ...member, fallbackIdentities: ['pending', 'available'] } : member),
  }));
  f.emit(CORE_QUOTA_CHANGED_EVENT, { scope: 'harness', scopeId: 'test-cli', snapshot: { ...exhausted, checkedAt: new Date().toISOString() } });
  const recommendation = async () => {
    const status = memberFallbackStatus(saved, saved.members[1], await readCatalog(f.home), new Set(['test-cli']), new Set(), f.delivery.quota!);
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
  await f.send({ text: 'Work waiting on quota', mentions: ['worker'] });
  let polls = 0;
  f.watch({ intervalMs: 10, stalledMinutes: 0, onSnapshot: () => { polls++; } });
  await until(() => polls >= 2);
  const stalled = async () => (await f.snapshot()).events.some(event => event.type === 'message' && event.id.startsWith('stalled-worker-'));
  assert.equal(await stalled(), false);
  quota('ok');
  await until(stalled);
});
