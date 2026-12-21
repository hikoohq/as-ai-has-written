import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isValidHikooId, type CoreIdentityItem } from '@hikoo-core/ai-law-contracts';
import { writeResource } from '@hikoo-core/ai-scroll-spec';
import { clampReasoningEffort as clampUiEffort } from '@hikoo-core/ai-weaver-ui/react';
import { fixtureContext, fixtureHost, fixturePlugin, group } from '../testing/groups.js';
import type { SecretaryConfig } from './secretary-store.js';
import type { ListedTemplate } from './templates.js';
import {
  auditSeatIdentityChains, clampReasoningEffort, executeIdentityResolutions, extractIdentityHint, intersectReasoningEfforts,
  inspectSeatIdentityChains, matchNormalizedModel, normalizeModelKey, parseMarketIdentityHint,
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

test('the replacement RPCs bind a chosen gateway substitute and resolve a secretary chain through the same entry', async t => {
  const home = await mkdtemp(join(tmpdir(), 'written-market-seat-replacement-'));
  await writeResource(home, 'harness', 'local', { id: 'local', targetId: 'fixture-cli', entryPath: process.execPath });
  await writeResource(home, 'identity', 'pending', { name: 'Pending' });
  await writeResource(home, 'identity', 'backup', { name: 'Backup', harness: 'local', model: 'other-model' });
  const gateway = { specVersion: '1', protocol: 'anthropic-messages', upstreamUrl: 'https://example.invalid', authMode: 'none', defaultModel: 'chat',
    models: [{ id: 'chat' }, { id: 'cheap' }] };
  await writeResource(home, 'gateway', 'provider', gateway);
  const capabilities = { supportedModelProtocols: ['anthropic-messages'], reasoningEfforts: ['low', 'high', 'max'] };
  const adapters = [{ targetId: 'fixture-cli', capabilities }];
  const backup: CoreIdentityItem = { ref: { identity: 'backup' }, id: 'backup', name: 'Backup', harnessId: 'local',
    targetId: 'fixture-cli', model: 'other-model', default: false, issues: [], userTags: [], fromMarket: false, marketCategories: [] };
  const derived: Record<string, unknown>[] = [];
  const host = fixtureHost(async (method, params) => {
    if (method === 'identities.list') return { identities: [backup], issues: [] };
    if (method === 'harness.listAdapters') return adapters;
    if (method === 'harnesses.list') return { harnesses: [{ id: 'local', targetId: 'fixture-cli', name: 'Local', available: true, usedBy: [] }], adapters };
    if (method === 'harnesses.listModels') return { source: 'static', models: [{ id: 'chat', reasoningEfforts: ['high'] },
      { id: 'cheap', reasoningEfforts: ['low'] }] };
    if (method === 'gateways.list') return { gateways: [{ id: 'provider', configConfirmed: true, document: gateway }] };
    if (method === 'identities.derive') {
      derived.push(params);
      const { id, name, model, reasoningEffort } = params;
      await writeResource(home, 'identity', String(id), { name, model, reasoningEffort, harness: 'local', gateway: 'provider' });
      return { id, name };
    }
    return [];
  });
  const { rpc } = await fixturePlugin(t, fixtureContext(home, host));
  const member = { ...group.members[0], harness: undefined, identity: 'pending', fallbackIdentities: ['missing', 'backup', 'local'],
    identityHint: { model: 'author/chat', reasoningEffort: 'max' }, fallbackIdentityHints: { backup: { model: 'other-model' } } };
  const target = { kind: 'group-template', id: 'team' };
  await rpc('templates.save', { id: target.id, group: { ...group, members: [member] } });
  const inspected = await rpc<Awaited<ReturnType<typeof inspectSeatIdentityChains>>>('identities.inspectPendingSeats', target);
  const offered = inspected.missingIdentitySlots[0].candidates.find(row => row.tier === 3);
  assert.deepEqual(offered?.availableModels, [{ id: 'chat', supportedEfforts: ['high'] }, { id: 'cheap', supportedEfforts: ['low'] }]);
  const replacement = { ...target, resolutions: { lead: { mode: 'derive-gateway', harnessId: 'local', gatewayId: 'provider',
    model: 'cheap', reasoningEffort: 'max' } } };
  await assert.rejects(rpc('identities.applySeatReplacements', replacement, { callerKind: 'plugin', callerId: 'hikoo.other' }), { code: 'FORBIDDEN' });
  const applied = await rpc<{ updatedBindings: { lead: { identity: string } } }>('identities.applySeatReplacements', replacement);
  const { templates } = await rpc<{ templates: ListedTemplate[] }>('templates.list');
  assert.deepEqual([templates[0].members[0].identity, templates[0].members[0].fallbackIdentities, templates[0].members[0].fallbackIdentityHints],
    [applied.updatedBindings.lead.identity, ['missing', 'backup', 'local'], { backup: { model: 'other-model' } }]);
  assert.deepEqual(derived.map(row => [row.model, row.reasoningEffort]), [['cheap', 'low']]);

  const pruneTarget = { ...target, id: 'prune' };
  const matched = { ...member, identity: 'pending-match', identityHint: { model: 'other-model' },
    fallbackIdentities: undefined, fallbackIdentityHints: undefined };
  const worker = { ...member, id: 'worker' };
  const reader = { ...worker, id: 'reader', fallbackIdentities: ['missing', 'local', 'backup'], fallbackIdentityHints: undefined };
  await rpc('templates.save', { id: pruneTarget.id, group: { ...group, members: [matched, worker, reader] } });
  const { seatChains } = await rpc<Awaited<ReturnType<typeof inspectSeatIdentityChains>>>('identities.inspectPendingSeats', pruneTarget);
  assert.equal(seatChains[0].entries[0].status, 'matched-existing');
  assert.deepEqual(seatChains[1].entries[3].resolvedRef, { harness: 'local' });
  const pruned = await rpc<{ updatedBindings: Record<string, unknown> }>('identities.applySeatReplacements', {
    ...pruneTarget, resolutions: { lead: { mode: 'keep' }, worker: { mode: 'keep' } }, missingIdentityPolicy: 'clear',
  });
  assert.deepEqual(pruned.updatedBindings, { worker: { identity: 'backup' }, reader: { harness: 'local' } });
  const saved = (await rpc<{ templates: ListedTemplate[] }>('templates.list')).templates.find(row => row.id === pruneTarget.id)!;
  assert.deepEqual(saved.members.map(row => [row.identity, row.harness, row.fallbackIdentities, row.identityHint]),
    [['pending-match', undefined, undefined, { model: 'other-model' }], ['backup', undefined, ['local'], { model: 'other-model' }],
      [undefined, 'local', ['backup'], undefined]]);

  await rpc('secretary.create', { id: 'writer', enabled: false, identity: 'pending', identityHint: { model: 'chat' },
    fallbackIdentities: ['missing', 'local', 'backup'] });
  await rpc('identities.applySeatReplacements', { kind: 'secretary-template', id: 'writer', resolutions: {}, missingIdentityPolicy: 'clear' });
  const { config } = await rpc<{ config: SecretaryConfig }>('secretary.get', { secretaryId: 'writer' });
  assert.deepEqual([config.identity, config.harness, config.identityHint, config.fallbackIdentities, config.enabled],
    [undefined, 'local', undefined, ['backup'], false]);

  await writeResource(home, 'identity', 'local', { name: 'Saved and awaiting setup' });
  const [collision] = await auditSeatIdentityChains(home, host, [{
    slotKey: 'secretary', slotLabel: 'Secretary', fallbackIdentities: ['local'],
  }], true);
  assert.equal(collision.entries[0].status, 'missing');
});

test('backend and rendered candidate effort alignment agree for whitespace and declared restrictions', () => {
  const inputs = [
    ['  ', ['high']], [' max ', ['low', ' high ', ' ']], [' HIGH ', [' High ', 'high']],
    [' minimal ', [' high ', ' low ']], [' max ', []], ['high', [' ']], [' custom ', undefined], ['other', ['high']],
  ] as const;
  for (const [requested, supported] of inputs) {
    assert.deepEqual(clampReasoningEffort(requested, supported), clampUiEffort(requested, supported));
  }
});

test('effort intersection preserves the model catalog and clamps only to declared levels', () => {
  assert.deepEqual(intersectReasoningEfforts(['HIGH', 'low', 'max'], ['high', 'Low']), ['HIGH', 'low']);
  assert.deepEqual(intersectReasoningEfforts([], ['max']), []);
  assert.deepEqual(intersectReasoningEfforts(['high'], []), []);
  assert.deepEqual(clampReasoningEffort('max', ['low', 'high']), { value: 'high', clamped: true, reason: 'clamped-down' });
  assert.deepEqual(clampReasoningEffort('minimal', ['high', 'low']), { value: 'low', clamped: true, reason: 'clamped-up-lowest' });
  assert.deepEqual(clampReasoningEffort('HIGH', ['high']), { value: 'high', clamped: false, reason: 'exact' });
  assert.deepEqual(clampReasoningEffort('custom', undefined), { value: 'custom', clamped: false });
  assert.deepEqual(clampReasoningEffort('custom', ['high']), { value: undefined, clamped: false });
  assert.deepEqual(clampReasoningEffort('max', []), { value: undefined, clamped: false, reason: 'unsupported-empty' });
});

test('market scans rank three tiers, probe once per harness, and filter unavailable or incompatible choices', async t => {
  const home = await mkdtemp(join(tmpdir(), 'written-market-match-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const identity = (id: string, harnessId: string, targetId: string, model: string, extra: Partial<CoreIdentityItem> = {}): CoreIdentityItem =>
    ({ ref: { identity: id }, id, name: id, harnessId, targetId, model, default: false, issues: [],
      userTags: [], fromMarket: false, marketCategories: [], ...extra });
  const identities = [
    identity('higher-effort', 'old', 'other', 'chat', { reasoningEffort: 'max' }),
    identity('bare', 'used', 'native', 'chat'),
    identity('full', 'used', 'native', 'VENDOR/CHAT'),
    identity('gateway-identity', 'bridge', 'bridge', 'chat', { gateway: 'open' }),
    identity('dispatch', 'dispatch', 'dispatch', 'chat', { reasoningEffort: 'high' }),
    identity('bad', 'new', 'native', 'chat', { issues: [{ code: 'MISSING', severity: 'error', details: {} }] }),
    identity('default', 'new', 'native', 'chat', { default: true }),
    identity('wrong-version', 'new', 'native', 'chat-mini'),
    identity('fixed-identity', 'no-override', 'fixed', 'chat-mini'),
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
    { targetId: 'native', capabilities: { supportedModelProtocols: ['openai-chat'], reasoningEfforts: ['high', 'max'] } },
    { targetId: 'bridge', capabilities: { supportedModelProtocols: ['openai-responses'] } },
    { targetId: 'dispatch', capabilities: { supportedModelProtocols: ['openai-chat'], dispatchOnly: true } },
    { targetId: 'fixed', capabilities: { modelOverride: false, supportedModelProtocols: ['openai-chat'] } },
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
      return { models: [{ id: 'a/chat' }, { id: 'vendor/CHAT', reasoningEfforts: ['low', 'high'] },
        { id: 'cheap', label: 'Cheap', reasoningEfforts: [] }], source: 'cli' };
    }
    throw new Error('unexpected RPC ' + method);
  });
  await writeResource(home, 'identity', 'remote-new', { harness: 'new' });
  await writeResource(home, 'harness', 'no-override', { id: 'no-override', targetId: 'fixed', entryPath: process.execPath });
  await writeResource(home, 'gateway', 'open', gateways[0].document);
  const hint = { model: 'vendor/chat', harness: 'native', reasoningEffort: 'max' };
  const slot = { slotKey: 'lead', slotLabel: 'Lead', missingIdentityId: 'remote', hint };
  const [{ candidates }, other] = await scanMissingIdentitySlots(home, host, [slot, { ...slot, slotKey: 'helper', hint: undefined }], true);
  const first = candidates.filter(row => row.tier === 1), second = candidates.filter(row => row.tier === 2);
  const third = candidates.filter(row => row.tier === 3);
  assert.deepEqual(first.map(row => [row.identityId, row.sameModel, row.sameEngine, row.effortDiffers]),
    [['higher-effort', true, false, false], ['full', true, true, true], ['bare', true, true, true],
      ['gateway-identity', true, false, true], ['wrong-version', false, true, true], ['fixed-identity', false, false, true]]);
  assert.deepEqual(second.map(row => [row.harnessId, row.model, row.reasoningEffort]),
    [['new', 'vendor/CHAT', 'high'], ['bare-new', 'other/chat', undefined], ['busy', 'vendor/CHAT', 'high'],
      ['used', 'vendor/CHAT', 'high'], ['old', 'vendor/CHAT', 'high']]);
  assert.equal(second[0].suggestedIdentityId, 'remote-new-2');
  assert.deepEqual(second[0].availableModels, [{ id: 'vendor/CHAT', supportedEfforts: ['high'] },
    { id: 'a/chat', supportedEfforts: ['high', 'max'] }, { id: 'cheap', label: 'Cheap', supportedEfforts: [] }]);
  assert.ok(other.candidates.some(row => row.tier === 1 && row.identityId === 'wrong-version'));
  assert.deepEqual(probes.sort(), ['bare-new', 'bridge', 'busy', 'new', 'old', 'timeout', 'used']);
  assert.deepEqual([...new Set(third.map(row => row.gatewayId))], ['virtual', 'auth', 'bridged', 'open', 'subscription']);
  const last = third.at(-1);
  assert.deepEqual([last?.gatewayId, last?.harnessId, last?.protocol], ['subscription', 'bridge', 'openai-responses']);
  const route = third.find(row => row.gatewayId === 'open' && row.harnessId === 'new');
  assert.deepEqual([route?.reasoningEffort, route?.requestedReasoningEffort, route?.effortClamped, route?.supportedEfforts],
    ['high', 'max', true, ['high']]);
  const sameModels = candidates.filter(row => row.sameModel), alternatives = candidates.filter(row => !row.sameModel);
  assert.deepEqual(candidates, [...sameModels, ...alternatives]);
  assert.deepEqual([...new Set(sameModels.map(row => row.tier))], [1, 2, 3]);
  assert.ok(candidates.every(row => row.tier === 1 || row.harnessId !== 'no-override'));
  for (const resolution of [
    { mode: 'derive-harness', harnessId: 'no-override', model: 'chat' },
    { mode: 'derive-gateway', harnessId: 'no-override', gatewayId: 'open', model: 'chat' },
  ] as const) {
    await assert.rejects(preflightIdentityResolutions(home, host, [slot], { lead: resolution }, true),
      { code: 'NOT_SUPPORTED', details: { slotKey: 'lead', harnessId: 'no-override' } });
  }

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
  const [legacy] = await scanMissingIdentitySlots(home, host,
    [{ slotKey: 'secretary', slotLabel: 'Legacy', missingIdentityId: 'remote' }], true);
  assert.ok(legacy.candidates.some(row => row.tier === 3 && row.model === 'chat' && row.sameModel === false));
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
  assert.deepEqual(preview.flatMap(slot => slot.candidates.flatMap(row => row.tier === 2 && row.sameModel ? [row.suggestedIdentityId] : [])), expected);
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
  assert.deepEqual(scanned.map(slot => slot.candidates.filter(candidate => candidate.sameModel).map(candidate => candidate.key)),
    [['gateway:group:local:exposed'], [], [], ['gateway:flat:local:root', 'gateway:ready:local:root'], [], ['gateway:direct:local:direct-model'], [], []]);
  const direct = scanned.find(slot => slot.slotKey === 'direct-model')?.candidates.find(candidate => candidate.sameModel);
  assert.ok(direct?.tier === 3);
  assert.deepEqual([direct.gatewayEntryKind, direct.protocol], ['external', 'openai-chat']);
  await writeResource(home, 'harness', 'local', { id: 'local', targetId: 'fixture', entryPath: process.execPath });
  await writeResource(home, 'gateway', 'group', gateways.find(row => row.id === 'group')!.document);
  const locked = { mode: 'derive-gateway', harnessId: 'local', gatewayId: 'group', model: 'locked' } as const;
  await assert.rejects(preflightIdentityResolutions(home, host, slots, { locked }, false),
    { details: { code: 'GATEWAY_AUTH_REQUIRED', gatewayId: 'group' } });
});
