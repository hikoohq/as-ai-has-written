import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { secretaryFixture as fixture, secretaryGroup as group } from '../testing/groups.js';
import { SECRETARY_DISPATCH_ONLY_RULE } from './rules.js';
import { SecretarySlot } from './secretary-session.js';
import { SecretaryStore, type SecretarySummary } from './secretary-store.js';
import type { ListedTemplate } from './templates.js';

const forbidden = { code: 'FORBIDDEN' };
const marketCaller: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.market', callerPrivileges: ['market'] };

type Exported = { revision: string; document: Document };
const exportSecretary = (f: Awaited<ReturnType<typeof fixture>>, id: string) =>
  f.rpc<Exported>('market.secretaries.export', { id }, marketCaller);
const applySecretary = (f: Awaited<ReturnType<typeof fixture>>, id: string, before: Exported, patch: Document) =>
  f.rpc<{ revision: string; warning?: string }>('market.secretaries.apply', { id, expectedRevision: before.revision,
    document: { ...before.document, ...patch } }, marketCaller);

test('Market secretary persists setup recommendations while activation requires a bound Harness', async t => {
  const f = await fixture(t), id = 'downloaded', home = dirname(f.dir);
  await writeResource(home, 'identity', 'pending', { name: 'Pending' });
  await writeResource(home, 'identity', 'pending-fallback', { name: 'Pending fallback' });
  const identityHint = { name: 'Pending', harness: 'test-cli', model: 'market-model' };
  const recommendedGovernance = { approvalMode: 'auto-all', permissions: { workspaceAndRepos: true } };
  await f.rpc('market.secretaries.apply', { id, expectedRevision: null,
    document: { identity: 'pending', identityHint, recommendedGovernance, fallbackIdentities: ['pending-fallback'] } }, marketCaller);
  await f.secretary(id, 'configure', { bio: 'Local edit' });
  const { secretaries } = await f.rpc<{ secretaries: SecretarySummary[] }>('secretary.list');
  const summary = secretaries.find(row => row.id === id)!;
  assert.equal(summary.pendingSetup, true);
  assert.equal(summary.enabled, false);
  assert.deepEqual(summary.identityHint, identityHint);
  assert.deepEqual(summary.recommendedGovernance, recommendedGovernance);
  assert.equal(summary.approvalMode, 'manual');
  assert.equal(summary.permissions.workspaceAndRepos, false);
  assert.equal((await f.state(id)).pendingSetup, true);
  await assert.rejects(f.secretary(id, 'configure', { enabled: true }), { code: 'FAILED_PRECONDITION', details: { code: 'HARNESS_UNCONFIGURED' } });
  await writeResource(home, 'identity', 'pending', { harness: 'test-cli' });
  await f.secretary(id, 'configure', { enabled: true });
  assert.equal((await f.state(id)).pendingSetup, false);
});

test('Market group templates retain direct seat recommendations and local bindings', async t => {
  const f = await fixture(t), id = 'downloaded-team';
  const identityHint = { name: 'Worker', harness: 'test-cli', model: 'market-model' };
  const lead = { ...group.members[0], identityHint };
  const direct = { id: 'direct', name: 'Direct', role: '' };
  const bundled = { id: 'bundled', name: 'Bundled', role: '', harness: 'bundled-cli' };
  const mapped = { id: 'mapped', name: 'Mapped', role: '' };
  const document = { ...group, members: [lead, direct, bundled, mapped] };
  await f.rpc('market.templates.apply', { id, document, expectedRevision: null,
    initialMemberHarnesses: { mapped: 'test-cli' }, recommendedMemberHarnesses: { direct: 'new-cli', mapped: 'other-cli' } }, marketCaller);
  const list = async () => (await f.rpc<{ templates: ListedTemplate[] }>('templates.list')).templates.find(row => row.id === id)!.members;
  assert.deepEqual((await list()).map(row => [row.id, row.harness, row.recommendedHarness, row.identityHint]), [
    ['lead', undefined, undefined, identityHint], ['direct', 'new-cli', 'new-cli', undefined],
    ['bundled', 'bundled-cli', 'bundled-cli', undefined], ['mapped', 'test-cli', undefined, undefined],
  ]);
  await f.rpc('templates.save', { id, group: { ...group, members: [group.members[0],
    { ...direct, harness: 'test-cli' }, bundled, { ...mapped, harness: 'test-cli' }] } });
  const saved = await list();
  assert.deepEqual(saved.find(row => row.id === 'lead')?.identityHint, identityHint);
  assert.equal(saved.find(row => row.id === 'direct')?.recommendedHarness, 'new-cli');
  const { revision, document: exported } = await f.rpc<Exported>('market.templates.export', { id }, marketCaller);
  const exportedDirect = (exported.members as Document[]).find(row => row.id === 'direct')!;
  assert.equal(Object.hasOwn(exportedDirect, 'harness'), false);
  assert.equal(Object.hasOwn(exportedDirect, 'recommendedHarness'), false);
  await f.rpc('market.templates.apply', { id, document, expectedRevision: revision, recommendedMemberHarnesses: { direct: 'other-cli' } }, marketCaller);
  assert.equal((await list()).find(row => row.id === 'direct')?.harness, 'test-cli');
});

test('Market secretary fallback and dispatch settings round-trip without changing runtime memory', async t => {
  const f = await fixture(t), id = 'market-fields';
  const inspect = () => exportSecretary(f, id);
  await f.rpc('market.secretaries.apply', { id, expectedRevision: null, initialLocalOptions: { memory: 'Private' },
    document: { identity: 'worker', fallbackIdentities: ['replacement', 'replacement'], dispatchOnly: false } }, marketCaller);
  const memoryPath = join(f.dir, 'items', id, 'MEMORY.md'), memory = await readFile(memoryPath);
  const initial = await inspect();
  assert.deepEqual([initial.document.fallbackIdentities, initial.document.dispatchOnly], [['replacement'], false]);
  await assert.rejects(applySecretary(f, id, initial, { fallbackIdentities: ['worker'] }),
    (error: { code?: string; details?: { code?: string } }) =>
      error.code === 'INVALID_ARGUMENT' && error.details?.code === 'FALLBACK_SELF_IDENTITY');
  await applySecretary(f, id, initial, { memory: 'Overwrite', identity: 'replacement', fallbackIdentities: ['worker'], dispatchOnly: true });
  const next = await inspect();
  assert.deepEqual([next.document.identity, next.document.fallbackIdentities, next.document.dispatchOnly], ['replacement', ['worker'], true]);
  await applySecretary(f, id, next, { fallbackIdentities: undefined, dispatchOnly: undefined });
  const empty = await inspect();
  assert.equal(empty.document.fallbackIdentities, undefined);
  assert.equal(empty.document.dispatchOnly, undefined);
  assert.deepEqual(await readFile(memoryPath), memory);
});

test('Market dispatch changes rebuild an active session only when the effective prompt changes', async t => {
  const f = await fixture(t, { profile: { dispatchOnly: true } }), id = 'profile';
  const original = await f.start(id);
  const prompt = () => String((f.called('sessions.open').at(-1)?.extra as Document).systemPrompt);
  assert.ok(prompt().includes(SECRETARY_DISPATCH_ONLY_RULE));
  await applySecretary(f, id, await exportSecretary(f, id), { dispatchOnly: undefined });
  assert.equal((await f.state(id)).session.sessionId, original.session.sessionId);
  assert.equal((await f.state(id)).config.previousRecordId, original.config.previousRecordId);
  await applySecretary(f, id, await exportSecretary(f, id), { dispatchOnly: false });
  const after = await f.state(id);
  assert.equal(after.session.sessionId, undefined);
  assert.equal(after.config.previousRecordId, original.session.recordId);
  assert.equal(f.live.has(original.session.sessionId!), false);
  await f.start(id);
  assert.ok(!prompt().includes(SECRETARY_DISPATCH_ONLY_RULE));
});

test('Market exposes the configured primary while a secretary runs on a fallback', async t => {
  const f = await fixture(t, { profile: { memory: 'Private fallback memory' } }), id = 'profile';
  const original = await f.start(id);
  const store = new SecretaryStore(dirname(f.dir)), config = await store.requireConfig(id);
  await store.saveConfig({ ...config, identity: 'replacement', fallbackOrigin: { identity: 'worker' }, fallbackIdentities: ['replacement'] });
  const memoryPath = join(f.dir, 'items', id, 'MEMORY.md');
  const memory = await readFile(memoryPath);
  const before = await f.rpc<{ revision: string; document: Document }>('market.secretaries.inspect', { id }, marketCaller);
  assert.deepEqual([before.document.identity, before.document.fallbackIdentities], ['worker', ['replacement']]);
  await applySecretary(f, id, before, { identity: 'worker', bio: 'Updated' });
  const after = await f.state(id);
  assert.deepEqual([after.config.identity, after.config.fallbackOrigin, after.session.sessionId],
    ['replacement', { identity: 'worker' }, original.session.sessionId]);
  assert.deepEqual(await readFile(memoryPath), memory);
});

test('Market secretary updates distinguish pre-commit errors from post-commit cleanup failures', async t => {
  const f = await fixture(t, { profile: { dispatchOnly: true, soul: 'Original', memory: 'Private' } }), id = 'profile';
  const original = await f.start(id);
  const inspect = () => exportSecretary(f, id);
  const before = await inspect();
  const failSave = t.mock.method(SecretaryStore.prototype, 'saveConfig', async () => { throw new Error('save failed'); });
  await assert.rejects(applySecretary(f, id, before, { soul: 'Uncommitted' }));
  failSave.mock.restore();
  assert.equal((await inspect()).revision, before.revision);
  assert.equal((await f.state(id)).soul, 'Original');
  t.mock.method(SecretarySlot.prototype, 'finishStop', async () => { throw new Error('private cleanup detail'); });
  const result = await applySecretary(f, id, before, { dispatchOnly: false });
  assert.equal(result.warning, 'SECRETARY_SESSION_CLEANUP_FAILED');
  assert.doesNotMatch(JSON.stringify(result), /private cleanup detail/);
  const after = await f.state(id);
  assert.equal(after.config.dispatchOnly, false);
  assert.equal(after.config.previousRecordId, original.session.recordId);
  assert.equal(after.session.sessionId, undefined);
  assert.equal(after.memory, 'Private');
  assert.equal((await inspect()).revision, result.revision);
});

test('Market writes require Market privilege and reject stale revisions', async t => {
  const f = await fixture(t), id = 'market-secretary';
  const other: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.other' };
  const input = { id, expectedRevision: null, document: { name: 'Market', identity: 'worker', soul: 'Soul' },
    initialLocalOptions: { memory: 'Memory', permissions: { workspaceAndRepos: true, groupOperations: false, channelsAndPlugins: true } } };
  await assert.rejects(f.rpc('market.secretaries.apply', input, other), forbidden);
  await assert.rejects(f.rpc('market.secretaries.apply', { ...input,
    initialLocalOptions: { permissions: { aiInfraAndTooling: true } } }, marketCaller), { code: 'INVALID_ARGUMENT' });
  const created = await f.rpc<{ revision: string }>('market.secretaries.apply', input, marketCaller);
  await f.secretary(id, 'configure', { memory: 'User edit' });
  await assert.rejects(applySecretary(f, id, { ...created, document: input.document }, { name: 'Ignored' }), { code: 'CONFLICT' });
  await applySecretary(f, id, await exportSecretary(f, id), { name: 'Reviewed', soul: 'Reviewed soul' });
  const after = await f.state(id);
  assert.deepEqual([after.config.name, after.config.identity, after.soul, after.memory], ['Reviewed', 'worker', 'Reviewed soul', 'User edit']);

  const template = { id: 'market-team', document: group, expectedRevision: null };
  await assert.rejects(f.rpc('market.templates.apply', template, other), forbidden);
  await f.rpc('market.templates.apply', template, marketCaller);
  await assert.rejects(f.rpc('market.templates.apply', template, marketCaller), { code: 'CONFLICT' });
});
