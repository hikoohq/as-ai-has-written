import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isValidHikooId, type CoreIdentityItem } from '@hikoo-core/ai-law-contracts';
import { writeResource } from '@hikoo-core/ai-scroll-spec';
import { fixtureHost } from '../testing/groups.js';
import {
  auditSeatIdentityChains, executeIdentityResolutions, extractIdentityHint, matchNormalizedModel, normalizeModelKey, parseMarketIdentityHint,
  preflightIdentityResolutions, scanMissingIdentitySlots,
} from './market-identity-match.js';

test('identity hints select portable fields and model matching keeps version distinctions', () => {
  const identity = { name: '  Public\n' + '界'.repeat(90), harness: 'local-engine', model: ' Vendor/CHAT ', reasoningEffort: 'high',
    gateway: 'private-route', accountId: 'private-account', entryPath: 'private/path', avatar: 'avatar://private.png',
    systemPrompt: 'private prompt', permissionMode: 'full-access', $secret: 'private key' };
  const name = 'Public ' + '界'.repeat(73);
  assert.deepEqual(extractIdentityHint(identity, new Map([['local-engine', { targetId: 'test-cli' }]])),
    { name, harness: 'test-cli', model: 'Vendor/CHAT', reasoningEffort: 'high' });
  assert.deepEqual(parseMarketIdentityHint({ name: null, model: ' chat ', reasoningEffort: ['high'], harness: '/private/path', gateway: 'hidden' }),
    { model: 'chat' });
  assert.equal(parseMarketIdentityHint({ name: '   ', model: 1 }), undefined);
  assert.equal(normalizeModelKey('  '), null);
  const model = normalizeModelKey(' Outer/Vendor/Chat-5 ')!;
  assert.deepEqual(model, { full: 'outer/vendor/chat-5', bare: 'chat-5' });
  assert.deepEqual(['outer/vendor/CHAT-5', 'another/chat-5', 'chat-5-mini', 'chat'].map(actual => matchNormalizedModel(model, actual)),
    [2, 1, 0, 0]);
});

test('market scans rank three tiers, probe once per harness, and filter unavailable or incompatible choices', async t => {
  const home = await mkdtemp(join(tmpdir(), 'written-market-match-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const identity = (id: string, harnessId: string, targetId: string, model: string, extra: Partial<CoreIdentityItem> = {}): CoreIdentityItem =>
    ({ ref: { identity: id }, id, name: id, harnessId, targetId, model, default: false, issues: [],
      userTags: [], fromMarket: false, marketCategories: [], ...extra });
  const identities = [
    identity('higher-effort', 'old', 'other', 'chat', { reasoningEffort: 'high' }),
    identity('bare', 'used', 'native', 'chat'),
    identity('full', 'used', 'native', 'VENDOR/CHAT'),
    identity('gateway-identity', 'bridge', 'bridge', 'chat', { gateway: 'open' }),
    identity('dispatch', 'dispatch', 'dispatch', 'chat', { reasoningEffort: 'high' }),
    identity('bad', 'new', 'native', 'chat', { issues: [{ code: 'MISSING', severity: 'error', details: {} }] }),
    identity('default', 'new', 'native', 'chat', { default: true }),
    identity('wrong-version', 'new', 'native', 'chat-mini'),
  ];
  const harness = (id: string, targetId: string, usedBy: { id: string }[] = [], available = true) =>
    ({ id, name: id, targetId, usedBy, available });
  const harnesses = [
    harness('old', 'other', [{ id: 'higher-effort' }]), harness('used', 'native', [{ id: 'full' }]),
    harness('new', 'native'), harness('new', 'native'), harness('bare-new', 'native'), harness('busy', 'native', [{ id: 'different' }]),
    harness('bridge', 'bridge'), harness('dispatch', 'dispatch'), harness('unavailable', 'native', [], false),
    harness('no-override', 'fixed'), harness('timeout', 'other'),
  ];
  const adapters = [
    { targetId: 'native', capabilities: { supportedModelProtocols: ['openai-chat'], reasoningEfforts: ['high'] } },
    { targetId: 'bridge', capabilities: { supportedModelProtocols: ['openai-responses'] } },
    { targetId: 'dispatch', capabilities: { supportedModelProtocols: ['openai-chat'], dispatchOnly: true } },
    { targetId: 'fixed', capabilities: { modelOverride: false } },
  ];
  const provider = { specVersion: '1', protocol: 'openai-chat', upstreamUrl: 'https://example.invalid', defaultModel: 'Vendor/Chat' };
  const group = { specVersion: '1', entryKind: 'group', protocol: 'openai-chat' };
  const gateways = [
    { id: 'open', configConfirmed: true, document: { ...provider, authMode: 'none',
      endpoints: { 'openai-responses': { upstreamUrl: 'https://example.invalid/compat' } } } },
    { id: 'auth', configConfirmed: true, apiKeyConfigured: true, document: provider },
    { id: 'subscription', configConfirmed: true, subscriptionAuthorized: true,
      document: { ...provider, authMode: 'subscription', subscriptionTarget: 'test' } },
    { id: 'no-key', configConfirmed: true, document: provider },
    { id: 'not-confirmed', document: { ...provider, authMode: 'none' } },
    { id: 'virtual', document: { ...group, virtualModels: [{ id: 'chat', routes: [{ gatewayId: 'open' }] }] } },
    { id: 'hidden', document: { ...group, virtualModels: [{ id: 'chat', exposed: false, routes: [{ gatewayId: 'open' }] }] } },
    { id: 'broken', document: { ...group, defaultModel: 'chat', routes: [{ gatewayId: 'no-key' }, { gatewayId: 'open', enabled: false }] } },
    { id: 'bridged', configConfirmed: true, document: { ...provider, authMode: 'none',
      endpoints: { 'openai-responses': { upstreamUrl: 'https://example.invalid/compat' } } } },
  ];
  const probes: unknown[] = [];
  const host = fixtureHost((method, input, capability, pluginId) => {
    if (method === 'identities.list') return { identities, issues: [] };
    if (method === 'harnesses.list') return { harnesses, adapters };
    if (method === 'gateways.list') {
      assert.deepEqual([capability, pluginId], ['gateway', 'hikoo.gate-of-ai']);
      return { gateways };
    }
    if (method === 'harnesses.listModels') {
      const id = input.harnessId;
      probes.push(id);
      if (id === 'timeout') throw new Error('model discovery timed out');
      if (id === 'bare-new') return { models: [{ id: 'other/chat', reasoningEfforts: ['low'] }], source: 'cli' };
      if (id === 'bridge') return { models: [], degraded: true };
      return { models: [{ id: 'a/chat' }, { id: 'vendor/CHAT' }], source: 'cli' };
    }
    throw new Error('unexpected RPC ' + method);
  });
  await writeResource(home, 'identity', 'remote-new', { harness: 'new' });
  const hint = { model: 'vendor/chat', harness: 'native', reasoningEffort: 'high' };
  const slot = { slotKey: 'lead', slotLabel: 'Lead', missingIdentityId: 'remote', hint };
  const [{ candidates }, other] = await scanMissingIdentitySlots(home, host, [slot, { ...slot, slotKey: 'helper', hint: undefined }], true);
  const first = candidates.filter(row => row.tier === 1), second = candidates.filter(row => row.tier === 2);
  const third = candidates.filter(row => row.tier === 3);
  assert.deepEqual(first.map(row => [row.identityId, row.exactEffortMatch]),
    [['higher-effort', true], ['full', false], ['bare', false], ['gateway-identity', false]]);
  assert.deepEqual(second.map(row => [row.harnessId, row.model, row.reasoningEffort]),
    [['new', 'vendor/CHAT', 'high'], ['bare-new', 'other/chat', undefined], ['busy', 'vendor/CHAT', 'high']]);
  assert.equal(second[0].suggestedIdentityId, 'remote-new-2');
  assert.deepEqual(other.candidates, []);
  assert.deepEqual(probes.sort(), ['bare-new', 'bridge', 'busy', 'new', 'old', 'timeout', 'used']);
  assert.deepEqual([...new Set(third.map(row => row.gatewayId))], ['virtual', 'auth', 'bridged', 'open', 'subscription']);
  const last = third.at(-1);
  assert.deepEqual([last?.gatewayId, last?.harnessId, last?.protocol], ['subscription', 'bridge', 'openai-responses']);
  assert.ok(!third.some(row => row.gatewayId === 'open' && row.harnessId === 'bridge'));
  assert.deepEqual(candidates.map(row => row.tier), [...candidates.map(row => row.tier)].sort());

  const missingIdentityId = 'x'.repeat(64);
  const [groupSlot] = await scanMissingIdentitySlots(home, host, [{ ...slot, missingIdentityId }], false);
  assert.ok(groupSlot.candidates.some(row => row.tier === 1 && row.identityId === 'dispatch'));
  assert.ok(groupSlot.candidates.some(row => row.tier === 3 && row.harnessId === 'dispatch'));
  assert.ok(groupSlot.candidates.every(row => row.tier === 1 || isValidHikooId(row.suggestedIdentityId)));
});

test('offline scanning uses registered harnesses and gateways without credentials', async t => {
  const home = await mkdtemp(join(tmpdir(), 'written-market-offline-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeResource(home, 'harness', 'local', { id: 'local', targetId: 'fixture', entryPath: process.execPath });
  await writeResource(home, 'identity', 'remote', { name: 'Downloaded', model: 'chat' });
  await writeResource(home, 'identity', 'spare', { name: 'Unavailable', harness: 'unknown', model: 'chat' });
  const provider = { protocol: 'openai-chat', upstreamUrl: 'https://example.invalid', defaultModel: 'chat' };
  await writeResource(home, 'gateway', 'open', { ...provider, authMode: 'none' });
  await writeResource(home, 'gateway', 'missing-key', provider);
  await writeResource(home, 'gateway', 'direct', { entryKind: 'external', protocol: 'openai-chat', endpoint: 'https://example.invalid', defaultModel: 'chat' });
  const host = fixtureHost(method => {
    if (method === 'identities.list') return { identities: [], issues: [] };
    if (method === 'harness.listAdapters') return [{ targetId: 'fixture', capabilities: { supportedModelProtocols: ['openai-chat'] } }];
    throw new Error('capability unavailable');
  });
  const [slot] = await scanMissingIdentitySlots(home, host, [
    { slotKey: 'secretary', slotLabel: 'Secretary', missingIdentityId: 'remote', hint: { model: 'chat' } },
  ], true);
  assert.deepEqual(slot.candidates.map(row => row.key), ['gateway:direct:local:chat', 'gateway:open:local:chat']);
  const [chain] = await auditSeatIdentityChains(home, host, [{
    slotKey: 'secretary', slotLabel: 'Secretary', missingIdentityId: 'remote', hint: { model: 'chat' },
    fallbackIdentities: ['spare'], fallbackIdentityHints: { spare: { model: 'chat' } },
  }], true);
  assert.deepEqual(chain.entries.map(row => row.status), ['derivable', 'missing']);
  const [legacy] = await scanMissingIdentitySlots(home, fixtureHost(() => { throw new Error('unexpected discovery'); }),
    [{ slotKey: 'secretary', slotLabel: 'Legacy', missingIdentityId: 'remote' }], true);
  assert.deepEqual(legacy.candidates, []);
});

test('identity hints omit local model paths and keep portable model IDs', () => {
  const identity = { name: 'Local model', harness: 'local', reasoningEffort: 'high' };
  const harnesses = new Map([['local', { targetId: 'fixture-cli' }]]);
  const safe = { name: 'Local model', harness: 'fixture-cli', reasoningEffort: 'high' };
  for (const model of [' /models/chat ', '~/models/chat', './models/chat', '../models/chat', 'C:/models/chat',
    'd:\\models\\chat', '\\models\\chat', 'models\\chat']) {
    assert.deepEqual(extractIdentityHint({ ...identity, model }, harnesses), safe);
    assert.equal(parseMarketIdentityHint({ model }), undefined);
  }
  for (const model of ['vendor/chat', 'chat']) {
    assert.deepEqual(extractIdentityHint({ ...identity, model }, harnesses), { ...safe, model });
  }
});

test('preview and confirmed derivation skip every original template identity reference', async t => {
  const home = await mkdtemp(join(tmpdir(), 'written-market-reserved-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeResource(home, 'harness', 'local', { id: 'local', targetId: 'fixture', entryPath: process.execPath });
  const longId = 'x'.repeat(64), keepId = 'remote-local';
  const slots = [
    { slotKey: 'lead', slotLabel: 'Lead', missingIdentityId: 'remote', hint: { model: 'chat' } },
    { slotKey: 'keep', slotLabel: 'Keep', missingIdentityId: keepId },
    { slotKey: 'long', slotLabel: 'Long', missingIdentityId: longId, hint: { model: 'long-chat' } },
  ];
  const host = fixtureHost(async (method, { id, name }) => {
    if (method === 'identities.list') return { identities: [], issues: [] };
    if (method === 'harness.listAdapters') return [{ targetId: 'fixture' }];
    if (method === 'harnesses.listModels') return { source: 'static', models: [{ id: 'chat' }, { id: 'long-chat' }] };
    if (method === 'identities.derive') {
      await writeResource(home, 'identity', String(id), { name, harness: 'local' }, { createOnly: true });
      return { id, name };
    }
    throw new Error('capability unavailable');
  });
  const expected = [keepId + '-2', 'x'.repeat(62) + '-2'];
  const preview = await scanMissingIdentitySlots(home, host, slots, false);
  assert.deepEqual(preview.flatMap(slot => slot.candidates.flatMap(row => row.tier === 2 ? [row.suggestedIdentityId] : [])), expected);
  const plan = await preflightIdentityResolutions(home, host, slots, {
    lead: { mode: 'derive-harness', harnessId: 'local', model: 'chat', id: keepId },
    keep: { mode: 'keep' },
    long: { mode: 'derive-harness', harnessId: 'local', model: 'long-chat' },
  }, false);
  const result = await executeIdentityResolutions(home, host, plan);
  assert.deepEqual(result.derivedIdentities.map(row => row.id), expected);
  assert.equal(result.bindings.has('keep'), false);
});

test('model groups only suggest exposed virtual models with authorized routes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'written-market-group-models-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ready = { gatewayId: 'ready' }, missingKey = { gatewayId: 'missing-key' };
  const provider = { specVersion: '1', protocol: 'anthropic-messages', upstreamUrl: 'https://example.invalid', defaultModel: 'root' };
  const external = { specVersion: '1', entryKind: 'external', protocol: 'openai-chat', endpoint: 'https://example.invalid' };
  const gateways = [
    { id: 'ready', configConfirmed: true, document: { ...provider, authMode: 'none' } },
    { id: 'missing-key', configConfirmed: true, document: provider },
    { id: 'direct', apiKeyConfigured: false, document: { ...external, defaultModel: 'direct-model', models: [{ id: 'direct-model' }] } },
    { id: 'locked-external', apiKeyConfigured: false, document: { ...external, defaultModel: 'locked-model',
      apiKey: { $secret: 'gateway/locked-external/apiKey' } } },
    { id: 'external-route', document: { specVersion: '1', entryKind: 'group', protocol: 'openai-chat',
      routes: [{ gatewayId: 'direct', model: 'invalid-route' }] } },
    { id: 'flat', document: { specVersion: '1', entryKind: 'group', protocol: 'openai-chat',
      routes: [ready, { ...missingKey, model: 'no-key' }] } },
    { id: 'group', document: { specVersion: '1', entryKind: 'group', routes: [], defaultModel: 'hidden',
      virtualModels: [
        { id: 'exposed', routes: [ready] },
        { id: 'locked', routes: [missingKey, { ...ready, enabled: false }] },
        { id: 'hidden', exposed: false, routes: [ready] },
      ],
    } },
  ];
  const host = fixtureHost(method => {
    if (method === 'identities.list') return { identities: [], issues: [] };
    if (method === 'gateways.list') return { gateways };
    if (method === 'harnesses.list') return {
      harnesses: [{ id: 'local', name: 'Local', targetId: 'fixture', available: true, usedBy: [] }],
      adapters: [{ targetId: 'fixture', capabilities: { supportedModelProtocols: ['openai-chat'] } }],
    };
    throw new Error('capability unavailable');
  });
  const models = ['exposed', 'locked', 'hidden', 'root', 'no-key', 'direct-model', 'locked-model', 'invalid-route'];
  const slots = models.map(model => ({ slotKey: model, slotLabel: model, missingIdentityId: model, hint: { model } }));
  const scanned = await scanMissingIdentitySlots(home, host, slots, false);
  assert.deepEqual(scanned.map(slot => slot.candidates.map(candidate => candidate.key)),
    [['gateway:group:local:exposed'], [], [], ['gateway:flat:local:root', 'gateway:ready:local:root'], [], ['gateway:direct:local:direct-model'], [], []]);
  const direct = scanned.find(slot => slot.slotKey === 'direct-model')?.candidates[0];
  assert.ok(direct?.tier === 3);
  assert.deepEqual([direct.gatewayEntryKind, direct.protocol], ['external', 'openai-chat']);
  await writeResource(home, 'harness', 'local', { id: 'local', targetId: 'fixture', entryPath: process.execPath });
  await writeResource(home, 'gateway', 'group', gateways.find(row => row.id === 'group')!.document);
  const locked = { mode: 'derive-gateway', harnessId: 'local', gatewayId: 'group', model: 'locked' } as const;
  await assert.rejects(preflightIdentityResolutions(home, host, slots, { locked }, false),
    { details: { code: 'GATEWAY_AUTH_REQUIRED', gatewayId: 'group' } });
});
