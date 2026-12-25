import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { CHANNEL_PROVIDER_CAPABILITY, channelBindingsChangedTopic, channelStateChangedTopic, failedPrecondition, unavailable,
  type ChannelBinding, type PluginContext, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { createEventBus, createRpcMethods, rpcMethod } from '@hikoo-core/ai-tide-core/plugin';
import { ChannelBridge, channelBridgeAccess, channelBridgeInboundInputSchema, resolveTakeoverSecretaryId } from './channel-bridge.js';
import { deferred, fixtureContext, fixtureHost, logger, secretaryFixture, until } from '../testing/groups.js';

type ChannelPort = ConstructorParameters<typeof ChannelBridge>[2];
const channelPort = (items: Awaited<ReturnType<ChannelPort['configs']>>, failed: ChannelPort['channelDeliveryFailed'] = async () => {}): ChannelPort =>
  ({ configs: async () => items, send: async () => ({ messageId: '', seq: 0 }), channelDeliveryFailed: failed, channelDeliveryWarning: async () => {} });

test('channels.save validates the secretary and refreshes routing for old and new providers', async t => {
  const pluginId = 'fixture-channel', accountId = 'default';
  const account = { pluginId, accountId, nodeId: 'local', secretaryId: 'primary' as string | null, label: 'Before',
    enabled: true, state: 'connected', fields: [], bindings: [{ externalChatId: 'private', target: { kind: 'secretary' } }] };
  let legacy = true;
  let bindFailure: 'ignore' | 'throw' | undefined;
  const f = await secretaryFixture(t, { primary: {}, deputy: {} }, {
    id: pluginId,
    call(method, params) {
      if (method === 'channel.status') return { pluginId, accounts: [structuredClone(account)] };
      if (method === 'channel.config.get') return structuredClone(account);
      if (method === 'channel.config.save') {
        if (typeof params.label === 'string') account.label = params.label;
        if (!legacy && params.secretaryId !== undefined) account.secretaryId = params.secretaryId as string | null;
        return structuredClone(account);
      }
      if (method === 'channel.account.bindSecretary') {
        if (bindFailure === 'ignore') return {};
        account.secretaryId = params.secretaryId as string | null;
        if (bindFailure === 'throw') throw unavailable('Binding response unavailable');
        return legacy ? {} : { accountId, secretaryId: account.secretaryId };
      }
      assert.fail(method);
    },
  });
  const counts = async () => Object.fromEntries((await f.rpc<{ secretaries: { id: string; channelCount: number }[] }>('secretary.list'))
    .secretaries.map(({ id, channelCount }) => [id, channelCount]));
  assert.deepEqual(await counts(), { primary: 1, deputy: 0 });
  await assert.rejects(f.rpc('channels.save', { pluginId, accountId, label: 'Rejected', secretaryId: 'missing' }),
    { details: { code: 'SECRETARY_NOT_FOUND' } });
  assert.deepEqual(f.called('channel.config.save'), []);

  const saved = await f.rpc<typeof account>('channels.save', { pluginId, label: 'After', secretaryId: 'deputy' });
  assert.deepEqual([saved.label, saved.secretaryId], ['After', 'deputy']);
  assert.deepEqual(f.called('channel.account.bindSecretary'), [{ accountId, secretaryId: 'deputy' }]);
  assert.deepEqual(f.called('channel.config.get'), [{ accountId }]);
  assert.deepEqual(await counts(), { primary: 0, deputy: 1 });

  const partialSave = { code: 'FAILED_PRECONDITION', message: /账号配置已保存但绑定秘书失败/ };
  for (const failure of ['ignore', 'throw'] as const) {
    bindFailure = failure;
    const statusReads = f.called('channel.status').length;
    const label = `Saved before ${failure}`;
    await assert.rejects(f.rpc('channels.save', { pluginId, accountId, label, secretaryId: 'primary' }), partialSave);
    const confirmed = await f.rpc<typeof account>('channels.get', { pluginId, accountId });
    assert.deepEqual([confirmed.label, confirmed.secretaryId], [label, failure === 'ignore' ? 'deputy' : 'primary']);
    assert.deepEqual(await counts(), failure === 'ignore' ? { primary: 0, deputy: 1 } : { primary: 1, deputy: 0 });
    assert.ok(f.called('channel.status').length > statusReads);
  }
  bindFailure = undefined;
  legacy = false;
  const binds = f.called('channel.account.bindSecretary').length;
  const cleared = await f.rpc<typeof account>('channels.save', { pluginId, accountId, secretaryId: null });
  assert.equal(cleared.secretaryId, null);
  assert.equal(f.called('channel.account.bindSecretary').length, binds);
  assert.deepEqual(await counts(), { primary: 0, deputy: 0 });
  const bound = await f.rpc('channels.account.bindSecretary', { pluginId, accountId, secretaryId: 'primary' });
  assert.deepEqual(bound, { accountId, secretaryId: 'primary' });
  assert.deepEqual(await counts(), { primary: 1, deputy: 0 });
});

test('channel routes isolate accounts and quote only the originating private chat', async t => {
  const group = { kind: 'group', workspaceId: 'team' }, target = { kind: 'secretary' };
  const caller: RpcCallContext = { callerKind: 'plugin', callerId: 'test-channel' };
  const listeners = new Map<string, (payload: unknown) => void>(), events: unknown[] = [];
  const sent: unknown[] = [], delivered: unknown[] = [], failures: string[] = [], configs = [{ id: 'primary', enabled: true, identity: 'worker' }];
  const account = (accountId: string, externalChatId = 'phone') => ({
    accountId, enabled: true, state: 'connected', secretaryId: 'primary' as string | null | undefined, bindings: [{ externalChatId, target }],
  });
  const status = { pluginId: caller.callerId, nodeId: 'local', accounts: [account('default'), account('second')] };
  let release: ((value: unknown) => void) | undefined;
  let hold = true;
  const host = fixtureHost(async (method, input) => {
    if (method === 'channel.status') return hold ? await new Promise<unknown>(resolve => { release = resolve; }) : status;
    if (method === 'channel.config.get') {
      if (input?.accountId === 'second') return { ...status.accounts[1], fields: [] };
      throw unavailable('Provider unavailable');
    }
    delivered.push(input);
    if (input?.text === 'uncertain') throw unavailable('provider output', { deliveryUncertain: true, deliveredExternalMessageIds: ['part-1'] });
    return { delivered: true, externalMessageIds: [] };
  }, {
    listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId: caller.callerId, capability: { name, version: 1 } }] : [],
    onEvent(topic, fn) { listeners.set(topic, fn); return () => { listeners.delete(topic); }; },
    emitEvent(topic, payload) { events.push({ topic, payload }); },
  });
  const context: PluginContext = { pluginId: 'main', dataDir: '', cacheDir: '', configDir: '', logger, host };
  const bridge = new ChannelBridge(context, createEventBus(context.host, context.pluginId), {
    configs: async () => configs,
    send: async (id, text, _quotes, _images, channel) => {
      sent.push({ id, text });
      const messageId = 'local-' + sent.length;
      assert.equal(channel?.source.pluginId, caller.callerId);
      channel?.onQueued(messageId);
      return { messageId, seq: sent.length };
    },
    channelDeliveryFailed: async (_id, text) => { failures.push(text); },
    channelDeliveryWarning: async () => {},
  }, () => undefined);
  t.after(() => bridge.dispose());
  const { inbound } = createRpcMethods(context, {
    inbound: rpcMethod({ access: channelBridgeAccess, input: channelBridgeInboundInputSchema, handler: (input, caller) => bridge.inbound(input, caller) }),
  });
  const input = { externalChatId: 'phone', externalMessageId: 'network', text: 'Hello', target };
  await assert.rejects(async () => inbound(input, { ...caller, callerId: 'unregistered' }), { code: 'FORBIDDEN' });
  await assert.rejects(async () => inbound({ ...input, target: group }, caller), { details: { code: 'CHANNEL_GROUP_ROUTE_REMOVED' } });
  assert.deepEqual(await bridge.listTargets(), { secretaries: [{ id: 'primary', name: '秘书' }] });
  const pending = bridge.countBindingsBySecretary(configs);
  hold = false;
  listeners.get(channelBindingsChangedTopic(caller.callerId))?.({ accountId: 'second' });
  release!({ ...status, accounts: [account('default', 'stale')] });
  assert.deepEqual(await pending, new Map([['primary', 2]]));
  assert.deepEqual(events.at(-1), { topic: 'main.channels.changed', payload: { pluginId: caller.callerId, accountId: 'second' } });
  const [first, retry] = await Promise.all([inbound(input, caller), inbound(input, caller)]);
  assert.deepEqual(retry, { ...first as object, duplicate: true });
  await inbound({ ...input, accountId: 'second' }, caller); assert.deepEqual(sent, Array(2).fill({ id: 'primary', text: 'Hello' }));
  bridge.onSecretaryMessage('primary', 'Reply', 'local-1');
  await setImmediate();
  assert.deepEqual(delivered, [
    { accountId: 'default', externalChatId: 'phone', text: 'Reply', replyToExternalId: 'network' },
    { accountId: 'second', externalChatId: 'phone', text: 'Reply' },
  ]);
  bridge.onSecretaryMessage('primary', 'uncertain', 'local-1');
  await until(() => failures.length === 2);
  assert.ok(failures.every(reason => /前 1 段已发到.*查看已收到的部分.*补发剩余内容/.test(reason) && !reason.includes('provider output')));
  assert.equal(delivered.length, 4);
  bridge.onSecretaryFailure('primary', 'local-1', 'unverified');
  bridge.onSecretaryFailure('primary', 'local-2', 'not-sent');
  await until(() => delivered.length === 6);
  assert.deepEqual(delivered.slice(4).map(value => {
    const { accountId, text } = value as { accountId: string; text: string };
    return [accountId, /确认未处理后再发/.test(text)];
  }), [['default', true], ['second', false]]);
  status.accounts[0].secretaryId = undefined;
  status.accounts[1].secretaryId = null;
  assert.ok(await bridge.hasExplicitBindingsForSecretary('primary'));
  const [legacy, detached] = (await bridge.listChannels()).channels[0].accounts;
  assert.match(legacy.error ?? '', /「外部渠道」检查账号连接/);
  assert.deepEqual([legacy.secretaryId, detached.secretaryId], ['primary', null]);
  status.accounts[1].secretaryId = undefined;
  assert.equal((await bridge.listChannels()).channels[0].accounts[1].secretaryId, 'primary');
});

test('WeChat first-reply setup is distinguished from an unconfirmed delivery', async t => {
  const pluginId = 'hikoo.channel-wechat', failures: string[] = [];
  const host = fixtureHost((method, input) => {
    if (method === 'channel.status') return { accounts: [{ accountId: 'default', enabled: true,
      bindings: [{ externalChatId: 'private', target: { kind: 'secretary' } }] }] };
    if (input?.text === 'missing context') throw failedPrecondition('private provider text', {
      code: 'WECHAT_CONTEXT_MISSING', deliveryUncertain: false,
    });
    if (input?.text === 'unknown delivery') throw unavailable('private provider text', { deliveryUncertain: true });
    throw failedPrecondition('private provider text');
  }, { listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [] });
  const configs = [{ id: 'primary', enabled: true, identity: 'worker' }];
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'),
    channelPort(configs, async (_id, reason) => { failures.push(reason); }), () => undefined);
  t.after(() => bridge.dispose());
  const cases = [
    ['missing context', /回复没发出，请先在微信聊天里发一条任意消息/],
    ['unknown delivery', /暂时无法确认.*确认没收到再重发/],
    ['generic precondition', /暂时无法确认.*确认没收到再重发/],
  ] as const;
  for (const [index, [text, copy]] of cases.entries()) {
    bridge.onSecretaryMessage('primary', text);
    await until(() => failures.length > index);
    assert.match(failures[index], copy);
    assert.doesNotMatch(failures[index], /private provider text/);
  }
});

test('WeChat reply-window alerts suppress only definite repeat failures and reset on recovery', async t => {
  const pluginId = 'hikoo.channel-wechat', accountId = 'default', externalChatId = 'private';
  const target = { kind: 'secretary' }, failures: string[] = [];
  const notices: Parameters<ChannelPort['channelDeliveryFailed']>[2][] = [];
  const started = deferred(), release = deferred();
  const host = fixtureHost(async (method, input) => {
    if (method === 'channel.status') return { accounts: [{ accountId, enabled: true, bindings: [{ externalChatId, target }] }] };
    if (input?.text === 'success') return { delivered: true, externalMessageIds: ['sent'] };
    if (input?.text === 'partial') throw unavailable('partial', {
      code: 'WECHAT_CONTEXT_MISSING', deliveredExternalMessageIds: ['part'], deliveryUncertain: false,
    });
    if (input?.text === 'unknown') throw unavailable('unknown', { code: 'WECHAT_CONTEXT_MISSING', deliveryUncertain: true });
    if (input?.text === 'held') {
      started.resolve();
      await release.promise;
    }
    throw failedPrecondition('private provider response', {
      code: input?.text === 'token' ? 'WECHAT_CONTEXT_TOKEN_REJECTED' : 'WECHAT_CONTEXT_MISSING', deliveryUncertain: false,
    });
  }, { listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [] });
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'),
    channelPort([{ id: 'primary', enabled: true, identity: 'worker' }], async (_id, text, notice) => {
      failures.push(text);
      notices.push(notice);
    }), () => undefined);
  t.after(() => { release.resolve(); bridge.dispose(); });
  const send = (text: string) => bridge.sendSecretaryMessage('primary', text);
  const inbound = () => bridge.inbound({ accountId, externalChatId, externalMessageId: 'inbound', text: 'Hello', target },
    { callerKind: 'plugin', callerId: pluginId });

  for (const reply of ['token', 'missing', 'missing']) await send(reply);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /2 小时回复窗口.*重复提醒/);
  assert.deepEqual([notices[0]?.code, notices[0]?.channelName, notices[0]?.muted], ['WECHAT_REPLY_WINDOW_EXPIRED', 'WeChat', true]);
  for (const reply of ['partial', 'partial', 'unknown', 'unknown']) await send(reply);
  assert.equal(failures.filter(reason => /前 1 段已发到/.test(reason)).length, 2);
  assert.equal(failures.filter(reason => /暂时无法确认/.test(reason)).length, 2);
  assert.deepEqual(notices.slice(1).map(notice => [notice?.code, notice?.muted]), Array.from({ length: 4 }, () => [undefined, false]));

  const late = send('held');
  await started.promise;
  await inbound();
  release.resolve();
  await late;
  const afterInbound = failures.length;
  await send('missing');
  assert.equal(failures.length, afterInbound + 1, 'an old delivery result must not restore suppression after an inbound message');
  assert.deepEqual((await send('success')).deliveredChannels.length, 1);
  await send('missing');
  assert.equal(failures.length, afterInbound + 2);
  bridge.refresh(pluginId, accountId);
  await send('missing');
  assert.equal(failures.length, afterInbound + 2);
});

test('WeChat account failures coalesce across private chats and recovery clears only that account', async t => {
  const pluginId = 'hikoo.channel-wechat', target = { kind: 'secretary' }, failures: string[] = [];
  const notices: Parameters<ChannelPort['channelDeliveryFailed']>[2][] = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const started = deferred(), release = deferred();
  const host = fixtureHost(async (method, input) => {
    if (method === 'channel.status') return { accounts: ['one', 'two'].map(accountId => ({ accountId, label: accountId, enabled: true,
      bindings: ['first', 'second'].map(externalChatId => ({ externalChatId, target })) })) };
    if (input?.text === 'held' && input.accountId === 'one' && input.externalChatId === 'first') {
      started.resolve();
      await release.promise;
    }
    throw failedPrecondition('expired', { code: 'WECHAT_SESSION_EXPIRED', deliveryUncertain: false });
  }, {
    listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [],
    onEvent(topic, listener) { listeners.set(topic, listener); return () => { listeners.delete(topic); }; },
  });
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'),
    channelPort([{ id: 'primary', enabled: true, identity: 'worker' }], async (_id, text, notice) => {
      failures.push(text);
      notices.push(notice);
    }), () => undefined);
  t.after(() => { release.resolve(); bridge.dispose(); });
  const send = (text = 'reply') => bridge.sendSecretaryMessage('primary', text);
  const state = (state: string) => listeners.get(channelStateChangedTopic(pluginId))!({ accountId: 'one', state });
  await send();
  await send();
  assert.equal(failures.length, 2);
  assert.deepEqual(notices.map(notice => [notice?.code, notice?.channelName, notice?.accountLabel, notice?.muted]).sort(),
    ['one', 'two'].map(accountLabel => ['WECHAT_SESSION_EXPIRED', 'WeChat', accountLabel, true]));
  const late = send('held');
  await started.promise;
  state('reconnecting');
  release.resolve();
  await late;
  await send();
  assert.equal(failures.length, 2, 'a retry event cannot clear account mute during a send');
  state('error');
  await send();
  assert.equal(failures.length, 2, 'a failed retry cannot clear account mute');
  state('connecting');
  await send();
  assert.equal(failures.length, 2);
  state('connected');
  await send();
  await send();
  assert.equal(failures.length, 3, 'the next failure is visible once after recovery');
  assert.match(failures[2], / · one · /);
  state('connected');
  await send();
  assert.equal(failures.length, 3, 'another state event on an already connected account is not a recovery');

  await bridge.inbound({ accountId: 'one', externalChatId: 'second', externalMessageId: 'new', text: 'Hello', target },
    { callerKind: 'plugin', callerId: pluginId });
  await send();
  assert.equal(failures.length, 4);
  assert.match(failures[3], / · one · /);
  listeners.get('throne.plugin.stopped')!({ pluginId });
  listeners.get('throne.plugin.started')!({ pluginId });
  await send();
  assert.equal(failures.length, 4, 'starting a worker is not a connected account');
  state('connected');
  await send();
  assert.equal(failures.length, 5, 'the first connected event after restart can recover the account');
});

test('an empty WeChat reconnect preserves reply-window mute and classifies local route rejection as not sent', async t => {
  const pluginId = 'hikoo.channel-wechat', accountId = 'default', externalChatId = 'private';
  const target = { kind: 'secretary' }, failures: string[] = [];
  let stateChanged: ((payload: unknown) => void) | undefined;
  const host = fixtureHost(async (method, input) => {
    if (method === 'channel.status') return { accounts: [{ accountId, enabled: true, bindings: [{ externalChatId, target }] }] };
    if (input?.text === 'unbound') throw failedPrecondition('Private route unavailable', { deliveryUncertain: false });
    throw failedPrecondition('No reply context', { code: 'WECHAT_CONTEXT_MISSING', deliveryUncertain: false });
  }, {
    listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [],
    onEvent(topic, listener) {
      if (topic === channelStateChangedTopic(pluginId)) stateChanged = listener;
      return () => undefined;
    },
  });
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'),
    channelPort([{ id: 'primary', enabled: true, identity: 'worker' }], async (_id, text) => { failures.push(text); }), () => undefined);
  t.after(() => bridge.dispose());
  const send = (text: string) => bridge.sendSecretaryMessage('primary', text);
  await send('missing');
  stateChanged!({ accountId, state: 'reconnecting' });
  stateChanged!({ accountId, state: 'connected' });
  await send('missing');
  assert.equal(failures.length, 1);
  assert.match(failures[0], /2 小时回复窗口/);
  await send('unbound');
  assert.match(failures[1], /回复没发出/);
  await bridge.inbound({ accountId, externalChatId, externalMessageId: 'inbound', text: 'Hello', target },
    { callerKind: 'plugin', callerId: pluginId });
  await send('missing');
  assert.equal(failures.length, 3);
});

test('rebinding a WeChat chat clears its old mute and ignores a stale in-flight failure', async t => {
  const pluginId = 'hikoo.channel-wechat', accountId = 'default';
  const target = { kind: 'secretary' } as const;
  const first = { externalChatId: 'first', target }, second = { externalChatId: 'second', target };
  let bindings = [first, second];
  let bindingsChanged: ((payload: unknown) => void) | undefined;
  const failures: string[] = [], waiting = deferred(), release = deferred();
  const host = fixtureHost(async (method, input) => {
    if (method === 'channel.status') return { accounts: [{ accountId, enabled: true, bindings }] };
    if (input?.text === 'held' && input.externalChatId === first.externalChatId) {
      waiting.resolve();
      await release.promise;
    }
    throw failedPrecondition('No reply context', { code: 'WECHAT_CONTEXT_MISSING', deliveryUncertain: false });
  }, {
    listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [],
    onEvent(topic, listener) {
      if (topic === channelBindingsChangedTopic(pluginId)) bindingsChanged = listener;
      return () => undefined;
    },
  });
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'),
    channelPort([{ id: 'primary', enabled: true, identity: 'worker' }],
      async (_id, text) => { failures.push(text); }), () => undefined);
  t.after(() => { release.resolve(); bridge.dispose(); });
  const send = (text: string) => bridge.sendSecretaryMessage('primary', text);
  await send('first failure');
  assert.equal(failures.length, 2);

  const held = send('held');
  await waiting.promise;
  bindings = [second];
  bindingsChanged!({ accountId, bindings });
  bindings = [first, second];
  bindingsChanged!({ accountId, bindings });
  release.resolve();
  await held;
  assert.equal(failures.length, 2, 'the removed binding cannot report a late failure');

  await send('rebound');
  assert.equal(failures.length, 3, 'only the rebound chat has a new first failure');
  await send('muted again');
  assert.equal(failures.length, 3);
});

test('cold channels ignore retired bindings and stay asleep after worker exit', async t => {
  const home = await mkdtemp(join(tmpdir(), 'channel-')), directory = join(home, 'channels'), pluginId = 'hikoo.channel-telegram';
  t.after(() => rm(home, { recursive: true, force: true })); await mkdir(directory);
  const configs = [{ id: 'default', enabled: true, identity: 'worker' }], listeners = new Map<string, (payload: unknown) => void>();
  const call = t.mock.fn(() => ({ accounts: [] })), host = fixtureHost(call, {
    listCapabilityProviders: name => [{ pluginId, capability: { name, version: 1 } }],
    onEvent(topic, listener) { listeners.set(topic, listener); return () => { listeners.delete(topic); }; } });
  const save = (accounts: unknown[]) => writeFile(join(directory, 'telegram.json'), JSON.stringify({ specVersion: '1', accounts }));
  const binding = (externalChatId: string, kind: string) => ({ externalChatId, target: { kind } });
  await save([{ accountId: 'default', config: { enabled: false, bindings: [binding('-100123', 'group'), binding('-100456', 'secretary')] } }]);
  const bridge = new ChannelBridge(fixtureContext(home, host), createEventBus(host, 'main'),
    channelPort(configs), () => undefined);
  t.after(() => bridge.dispose());
  assert.deepEqual(await bridge.countBindingsBySecretary(configs), new Map());
  assert.equal(await bridge.hasExplicitBindingsForSecretary('default'), false);
  await save([{ accountId: 'defaults', config: {} }, { accountId: 'private', config: { enabled: false, bindings: [binding('12345', 'secretary')] } }]);
  assert.deepEqual(await bridge.countBindingsBySecretary(configs), new Map([['default', 1]]));
  assert.equal(await bridge.hasExplicitBindingsForSecretary('default'), true);
  await save([]); listeners.get('throne.plugin.started')?.({ pluginId }); listeners.get('throne.worker.exited')?.({ pluginId });
  assert.deepEqual(await bridge.countBindingsBySecretary(configs), new Map()); assert.equal(call.mock.callCount(), 0);
});

test('takeover prefers the first enabled secretary when the chief is disabled', () => {
  const chief = { id: 'chief', enabled: false, identity: 'worker' };
  const a = { id: 'A', enabled: true, identity: 'worker' };
  const b = { id: 'B', enabled: true, identity: 'worker' };
  assert.equal(resolveTakeoverSecretaryId([chief, a, b], chief.id), 'A');
  assert.equal(resolveTakeoverSecretaryId([chief, { ...a, enabled: false }, { ...b, enabled: false }], chief.id), 'chief');
});

test('active channel deletion reassigns explicit and legacy owners and preserves unrelated accounts', async t => {
  const pluginId = 'test-channel', events: string[] = [], writes: string[] = [], deliveries: unknown[] = [];
  const configs = ['default', 'chief', 'other'].map(id => ({ id, enabled: true, identity: 'worker' }));
  const target = { kind: 'secretary' } as const;
  const matching = { externalChatId: 'first', label: 'First contact', target: { ...target, secretaryId: 'default' } };
  const cleaned = { ...matching, target };
  const other = { externalChatId: 'second', label: 'Other contact', target: { ...target, secretaryId: 'other' } };
  const legacy = { externalChatId: 'legacy', target };
  const makeAccount = (accountId: string, secretaryId: string | null | undefined, bindings: ChannelBinding[]) =>
    ({ accountId, label: accountId, enabled: true, secretaryId, bindings });
  const accounts = [
    makeAccount('owned', 'default', [matching, other]), makeAccount('legacy', undefined, [legacy]),
    makeAccount('other', 'other', [matching, other]), makeAccount('detached', null, [matching]),
  ];
  const host = fixtureHost((method, input) => {
    if (method === 'channel.status') return { accounts: accounts.map(account => ({
      ...account, bindings: account.bindings.map(({ externalChatId, target }) => ({ externalChatId, target })),
    })) };
    if (method === 'channel.deliver') { deliveries.push(input); return { delivered: true }; }
    const account = accounts.find(account => account.accountId === input.accountId)!;
    if (method === 'channel.config.get') return structuredClone(account);
    writes.push(method + ':' + account.accountId);
    if (method === 'channel.account.bindSecretary') account.secretaryId = input.secretaryId as string | null;
    else if (method === 'channel.bindings.set') account.bindings = input.bindings as ChannelBinding[];
    else assert.fail(method);
    return {};
  }, {
    listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [],
    emitEvent: topic => { events.push(topic); },
  });
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'), channelPort(configs), () => {});
  t.after(() => bridge.dispose());
  await bridge.countBindingsBySecretary(configs);
  events.length = 0;
  assert.deepEqual(await bridge.unbindSecretary('default', configs, 'chief'), [
    { pluginId, accountId: 'owned', label: 'owned', reassignedToSecretaryId: 'chief' },
    { pluginId, accountId: 'legacy', label: 'legacy', reassignedToSecretaryId: 'chief' },
    { pluginId, accountId: 'other', label: 'other', reassignedToSecretaryId: null },
    { pluginId, accountId: 'detached', label: 'detached', reassignedToSecretaryId: null },
  ]);
  assert.deepEqual(writes, ['channel.account.bindSecretary:owned', 'channel.bindings.set:owned',
    'channel.account.bindSecretary:legacy', 'channel.bindings.set:other', 'channel.bindings.set:detached']);
  assert.deepEqual(accounts, [
    makeAccount('owned', 'chief', [cleaned, other]), makeAccount('legacy', 'chief', [legacy]),
    makeAccount('other', 'other', [cleaned, other]), makeAccount('detached', null, [cleaned]),
  ]);
  assert.ok(events.includes('main.channels.changed'));
  assert.deepEqual(await bridge.unbindSecretary('default', configs, 'chief'), []);
  configs.shift();
  const inbound = await bridge.inbound({ channelPluginId: pluginId, accountId: 'owned', externalChatId: 'first',
    externalMessageId: 'message', text: 'Hello', target }, { callerKind: 'host', callerId: 'host' });
  assert.equal(inbound.routedTo?.secretaryId, 'chief');
  assert.deepEqual((await bridge.sendSecretaryMessage('chief', 'Reply')).deliveredChannels, [pluginId]);
  assert.ok(deliveries.some(value => (value as { accountId: string }).accountId === 'owned'));
});

test('disabled and unregistered built-in channels update only the stored secretary references', async t => {
  const home = await mkdtemp(join(tmpdir(), 'channel-')), directory = join(home, 'channels'), pluginId = 'hikoo.channel-telegram';
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(directory);
  const call = t.mock.fn((method: string) => assert.fail(method)), host = fixtureHost(call, {
    listCapabilityProviders: name => name === CHANNEL_PROVIDER_CAPABILITY ? [{ pluginId, capability: { name, version: 1 } }] : [],
  });
  const removed = { id: 'removed', enabled: true, identity: 'worker' }, chief = { id: 'chief', enabled: false, identity: 'worker' };
  const fallback = { id: 'default', enabled: true, identity: 'worker' };
  const file = (name: string) => join(directory, name + '.json');
  const document = (enabled: boolean) => ({ specVersion: '1', migration: { preserve: true }, accounts: [{
    accountId: 'default', secretaryId: removed.id, label: 'Owner', egressNodeId: 'egress',
    config: { enabled, fields: { key: 'value' }, credentials: { token: 'stored' }, pairing: { allowlist: ['123'] }, bindings: [
      { externalChatId: '123', label: 'Keep label', metadata: { preserve: true }, target: { kind: 'secretary', secretaryId: removed.id } },
      { externalChatId: '-100', label: 'Legacy entry', target: { kind: 'group', workspaceId: 'group' } },
    ] },
  }] });
  const files = [['telegram', document(false)], ['whatsapp', document(true)]] as const;
  for (const [name, data] of files) await writeFile(file(name), JSON.stringify(data));
  const bridge = new ChannelBridge(fixtureContext(home, host), createEventBus(host, 'main'),
    channelPort([removed, chief, fallback]), () => {});
  t.after(() => bridge.dispose());
  for (const [deleting, configs, nextChiefId, takeoverId] of [
    [removed.id, [removed, chief, fallback], chief.id, fallback.id],
    [fallback.id, [fallback], undefined, null],
  ] as const) {
    assert.deepEqual(await bridge.unbindSecretary(deleting, configs, nextChiefId), files.map(([name]) =>
      ({ pluginId: 'hikoo.channel-' + name, accountId: 'default', label: 'Owner', reassignedToSecretaryId: takeoverId })));
    for (const [name, data] of files) {
      const raw = data.accounts[0];
      assert.deepEqual(JSON.parse(await readFile(file(name), 'utf8')), { ...data, accounts: [{
        ...raw, secretaryId: takeoverId, config: { ...raw.config, bindings: [
          { ...raw.config.bindings[0], target: { kind: 'secretary' } }, raw.config.bindings[1],
        ] },
      }] });
    }
  }
  assert.equal(call.mock.callCount(), 0);
});

test('a desktop reply retries the first routing read and reports persistent failure once', { timeout: 17_000 }, async t => {
  const providers = ['flaky', 'unbound', 'offline'];
  const reads = new Map<string, number>(), delivered: string[] = [], failures: string[] = [];
  const reported = deferred();
  const host = fixtureHost((method, _params, _capability, pluginId = '') => {
    if (method === 'channel.deliver') { delivered.push(pluginId); return { delivered: true }; }
    const attempt = (reads.get(pluginId) ?? 0) + 1;
    reads.set(pluginId, attempt);
    if (attempt === 1 || pluginId === 'offline') throw unavailable('status temporarily unavailable');
    return { accounts: pluginId === 'unbound' ? [] : [{ accountId: 'default', enabled: true,
      bindings: [{ externalChatId: 'private', target: { kind: 'secretary' } }] }] };
  }, { listCapabilityProviders: name => providers.map(pluginId => ({ pluginId, capability: { name, version: 1 } })) });
  const port = channelPort([{ id: 'primary', enabled: true, identity: 'worker' }], async (_, text) => { failures.push(text); reported.resolve(); });
  const bridge = new ChannelBridge(fixtureContext('', host), createEventBus(host, 'main'), port, () => undefined);
  t.after(() => bridge.dispose());
  bridge.onSecretaryMessage('primary', 'Desktop reply without a known external chat');
  await reported.promise;
  assert.deepEqual(providers.map(id => reads.get(id)), [2, 2, 3]);
  assert.deepEqual(delivered, ['flaky']);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /offline/);
});

test('channels outside the built-in five wake after a restart if they had an enabled account', async t => {
  const home = await mkdtemp(join(tmpdir(), 'channel-')), pluginId = 'example.channel-matrix'; t.after(() => rm(home, { recursive: true, force: true }));
  const call = t.mock.fn((_method: string) => ({ accounts: [{ accountId: 'default', enabled: true, bindings: [] }] })), host = fixtureHost(call, { listCapabilityProviders: name => [{ pluginId, capability: { name, version: 1 } }] });
  const start = () => new ChannelBridge(fixtureContext(home, host), createEventBus(host, 'main'),
    channelPort([]), () => undefined);
  const first = start(); await setImmediate(); assert.equal(call.mock.callCount(), 0); await first.hasExplicitBindingsForSecretary('default'); first.dispose();
  const second = start(); t.after(() => second.dispose()); await until(() => call.mock.calls.length === 2 && call.mock.calls.every(c => c.arguments[0] === 'channel.status'));
});
