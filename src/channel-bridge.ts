import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, DEFAULT_CHANNEL_ACCOUNT_ID, channelBindingsChangedTopic, channelStateChangedTopic,
  failedPrecondition, invalidArgument, isVortexError, notFound, unavailable, type ChannelAccountStatus, type ChannelConfigGetResponse,
  type ChannelAttachment, type ChannelBridgeInboundInput, type ChannelBridgeInboundResponse, type ChannelBridgeTargetsResponse,
  type ChannelDeliverInput, type ChannelDeliverResponse, type ChannelStatusResponse, type NetworkRoutingConfig, type PluginContext, type RpcCallContext,
} from '@hikoo-core/ai-law-contracts';
import { readCatalog, resolveHikooHome } from '@hikoo-core/ai-scroll-spec';
import { KeyedSerialQueue, nonEmptyStringSchema, readJsonFile, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import type { PluginEventBus } from '@hikoo-core/ai-tide-core/plugin';
import { deliveryIssue, safeFailureReason, type DeliveryOutcome } from './delivery-errors.js';
import { resolveMemberIdentityName } from './rules.js';
import { secretaryDisplayName, secretaryNameOf, type RegisterDeleteRollback, type SecretaryConfig } from './secretary-store.js';
import type { Secretary } from './secretary.js';

const secretaryTarget = z.object({ kind: z.literal('secretary'), secretaryId: hikooIdSchema.optional() });
export const channelBridgeInboundInputSchema = z.object({
  channelPluginId: nonEmptyStringSchema.optional(), accountId: hikooIdSchema.default(DEFAULT_CHANNEL_ACCOUNT_ID),
  externalChatId: nonEmptyStringSchema, externalMessageId: nonEmptyStringSchema,
  senderId: z.string().optional(), senderName: z.string().optional(), text: z.string().trim(),
  // Check each item at the storage boundary so an invalid attachment cannot discard the rest of the message.
  attachments: z.array(z.unknown()).optional(),
  target: z.looseObject({ kind: z.string() }),
}).refine(({ text, attachments }) => Boolean(text || attachments?.length), 'A text message or attachment is required.');
export const channelBindingInputSchema = z.object({
  externalChatId: nonEmptyStringSchema, label: z.string().optional(), target: secretaryTarget,
});
export const channelBridgeAccess = (caller: RpcCallContext | undefined, { host }: PluginContext) =>
  caller?.callerKind === 'host' || (caller?.callerKind === 'plugin'
    && host.listCapabilityProviders(CHANNEL_PROVIDER_CAPABILITY).some(p => p.pluginId === caller.callerId));

const BUILTIN_CHANNELS: Readonly<Record<string, { file: string; displayName: string; chatId?: RegExp }>> = {
  'hikoo.channel-lark': { file: 'lark.json', displayName: 'Lark / 飞书' },
  'hikoo.channel-line': { file: 'line.json', displayName: 'LINE', chatId: /^U[0-9a-fA-F]{32}$/ },
  'hikoo.channel-telegram': { file: 'telegram.json', displayName: 'Telegram', chatId: /^[1-9]\d{0,31}$/ },
  'hikoo.channel-wechat': { file: 'wechat.json', displayName: '微信（WeChat）' },
  'hikoo.channel-whatsapp': { file: 'whatsapp.json', displayName: 'WhatsApp' },
};
const diskAccounts = z.object({
  specVersion: z.literal('1'),
  accounts: z.array(z.object({
    accountId: hikooIdSchema, secretaryId: hikooIdSchema.nullish(),
    label: z.string().optional().catch(undefined), accountLabel: z.string().optional().catch(undefined),
    config: z.object({
      enabled: z.boolean().default(false),
      bindings: z.preprocess(
        raw => Array.isArray(raw) ? raw.filter(binding => binding?.target?.kind !== 'group') : raw,
        z.array(z.object({ externalChatId: z.string(), target: secretaryTarget })).default([]),
      ),
    }),
  })),
});

const wakeListSchema = z.object({ specVersion: z.literal('1'), pluginIds: z.array(nonEmptyStringSchema) });

type ChannelOrigin = Pick<ChannelBridgeInboundInput, 'externalChatId' | 'externalMessageId'> & { channelPluginId: string; accountId: string };
export type ChannelAccountItem = ChannelConfigGetResponse & { egressNodeId?: string | null; error?: string };
export type ChannelListing = { pluginId: string; displayName: string; error?: string; accounts: ChannelAccountItem[] };
export type UnboundChannelAccount = { pluginId: string; accountId: string; label?: string; reassignedToSecretaryId: string | null };
type SecretaryBinding = { target: { secretaryId?: string } };
type RawChannelDisk = { accounts: { secretaryId?: string | null; config: { bindings?: SecretaryBinding[] } }[] };
type InboundEntry = { origin: ChannelOrigin; expiresAt: number; result: Promise<ChannelBridgeInboundResponse> };
type DeliveryReport = { delivered?: string; warnings?: string[]; accountLabel?: string; failure?: string };
type DeliveryRoute = { secretaryId: string; pluginId: string; accountId?: string; externalChatId?: string };
type PendingDelivery = DeliveryRoute & { recovered?: 'account' | 'chat'; bindingRemoved?: true };

type ProviderRoutes = {
  running: boolean;
  revision: number;
  states: Map<string, ChannelAccountStatus['state']>;
  displayName?: string;
  revisionLoaded?: number;
  accounts?: Map<string, ChannelAccountStatus>;
  pending?: { revision: number; result: Promise<void> };
  restart?: { at: number; attempt: number };
  unsubscribe(): void;
};

const inboundTtlMs = 24 * 60 * 60 * 1000;
const deliveryRetryDelays = [2000, 10_000];
const routesUnavailable = () => unavailable('暂时读不到渠道配置，请在「外部渠道」确认账号与绑定。', { code: 'CHANNEL_ROUTES_UNAVAILABLE', deliveryUncertain: false });
const isEnabled = (config: SecretaryConfig) => config.enabled && Boolean(config.identity || config.harness);
const secretaryDisabled = () => failedPrecondition('请先配置并启用秘书。', { code: 'SECRETARY_DISABLED' });
const channelReadFailed = (error: unknown) => safeFailureReason(error, '暂时读不到渠道配置，请在「外部渠道」检查账号连接。');

function defaultSecretary(configs: readonly SecretaryConfig[]) {
  const enabled = configs.filter(isEnabled);
  return enabled.length === 1 ? enabled[0] : enabled.find(config => config.id === 'default');
}

export function resolveTakeoverSecretaryId(remaining: readonly SecretaryConfig[], nextChiefId?: string): string | null {
  const chief = remaining.find(config => config.id === nextChiefId);
  if (chief && isEnabled(chief)) return chief.id;
  return defaultSecretary(remaining)?.id ?? remaining.find(isEnabled)?.id ?? chief?.id ?? remaining[0]?.id ?? null;
}

async function readChannelDisk(file: string, chatId?: RegExp) {
  try {
    if (!(await lstat(file)).isFile()) return;
    const raw = JSON.parse(await readFile(file, 'utf8')) as RawChannelDisk;
    const parsed = diskAccounts.safeParse(raw);
    if (!parsed.success) return;
    const accounts: ChannelAccountStatus[] = parsed.data.accounts.map(({ config, ...account }) => ({
      ...account, enabled: config.enabled, state: 'stopped' as const,
      bindings: chatId ? config.bindings.filter(binding => chatId.test(binding.externalChatId.trim())) : config.bindings,
    }));
    return { raw, accounts, hasEnabled: accounts.some(account => account.enabled) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { accounts: [], hasEnabled: false };
  }
}

function boundSecretary(account: ChannelAccountStatus, defaultId?: string) {
  if (account.secretaryId !== undefined) return account.secretaryId;
  const explicit = new Set(account.bindings.flatMap(({ target }) => target.secretaryId ? [target.secretaryId] : []));
  if (explicit.size > 1) return null;
  return explicit.values().next().value ?? (account.bindings.length ? defaultId : undefined);
}

function withBoundSecretary<T extends ChannelAccountStatus>(account: T, defaultId?: string): T {
  if (account.secretaryId !== undefined || !account.bindings.length) return account;
  return { ...account, secretaryId: boundSecretary(account, defaultId) };
}

function unboundAccount(pluginId: string, account: ChannelAccountStatus, reassignedToSecretaryId: string | null): UnboundChannelAccount {
  const label = account.label || account.accountLabel;
  return { pluginId, accountId: account.accountId, ...(label && { label }), reassignedToSecretaryId };
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  map.set(key, value);
  if (map.size > 500) map.delete(map.keys().next().value!);
}

const sameAccount = (pluginId: string, accountId: string, origin: ChannelOrigin) =>
  origin.channelPluginId === pluginId && origin.accountId === accountId;
const sameChat = (pluginId: string, accountId: string, externalChatId: string, origin: ChannelOrigin) =>
  sameAccount(pluginId, accountId, origin) && origin.externalChatId === externalChatId;

export class ChannelBridge {
  private readonly inboundMessages = new Map<string, InboundEntry>();
  private readonly inboundOrigins = new Map<string, ChannelOrigin>();
  private readonly providers = new Map<string, ProviderRoutes>();
  private readonly suppressedFailures = new Map<string, { route: DeliveryRoute; count: number }>();
  private readonly pendingDeliveries = new Set<PendingDelivery>();
  private readonly outbound = new KeyedSerialQueue();
  private readonly lifecycleSubs: (() => void)[];
  private readonly lifetime = new AbortController();
  private readonly wakeWrites = new SerialQueue();
  private wakeIds?: Promise<Set<string>>;

  constructor(private readonly context: Pick<PluginContext, 'host' | 'logger' | 'homeDir' | 'dataDir'>, private readonly events: Pick<PluginEventBus, 'onTopic' | 'emit'>,
    private readonly secretary: Pick<Secretary, 'configs' | 'send' | 'channelDeliveryFailed' | 'channelDeliveryWarning'>, private readonly bindingsChanged: () => void) {
    const refresh = (payload: unknown, running: boolean) => {
      this.syncProviders();
      const pluginId = (payload as { pluginId?: string } | undefined)?.pluginId;
      if (!pluginId) return;
      const provider = this.providers.get(pluginId);
      if (!provider) return;
      provider.running = running;
      if (!running) {
        provider.states.clear();
        provider.accounts = undefined;
        provider.restart = undefined;
      }
      this.refresh(pluginId);
      if (!running) void this.wakeIfEnabled(pluginId);
    };
    const stopped = (payload: unknown) => {
      const pluginId = (payload as { pluginId?: string } | undefined)?.pluginId;
      if (!pluginId) return;
      const provider = this.providers.get(pluginId);
      if (!provider) return;
      provider.running = false;
      provider.revision++;
      provider.states.clear();
      provider.accounts = undefined;
      this.bindingsChanged();
      return { pluginId, provider };
    };
    this.lifecycleSubs = [
      events.onTopic('throne.registry.changed', () => this.syncProviders()),
      events.onTopic('throne.plugin.started', payload => refresh(payload, true)),
      events.onTopic('throne.plugin.updated', payload => refresh(payload, false)),
      events.onTopic('throne.plugin.stopped', payload => {
        const state = stopped(payload);
        if (state) state.provider.restart = undefined;
      }),
      events.onTopic('throne.worker.exited', payload => {
        const state = stopped(payload);
        if (state) this.scheduleRestart(state.pluginId, state.provider);
      }),
    ];
    this.syncProviders();
  }

  async listTargets(): Promise<ChannelBridgeTargetsResponse> {
    const configs = await this.secretary.configs();
    const resources = this.context.homeDir && configs.some(config => secretaryNameOf(config).includes('{identity}'))
      ? (await readCatalog(resolveHikooHome(this.context.homeDir), ['identity', 'harness']).catch(() => undefined))?.resources
      : undefined;
    return {
      secretaries: configs.map(config => ({
        id: config.id,
        name: secretaryDisplayName(config, resources ? resolveMemberIdentityName(config, resources) : undefined),
      })),
    };
  }

  private providerIds() {
    return this.context.host.listCapabilityProviders(CHANNEL_PROVIDER_CAPABILITY).map(p => p.pluginId);
  }

  private markRunning(pluginId: string) {
    const provider = this.providers.get(pluginId);
    if (provider) provider.running = true;
  }

  private channelFile(pluginId: string) {
    const { homeDir } = this.context;
    if (!homeDir || !Object.hasOwn(BUILTIN_CHANNELS, pluginId)) return;
    const { file, chatId } = BUILTIN_CHANNELS[pluginId];
    return { path: join(resolveHikooHome(homeDir), 'channels', file), chatId };
  }

  private readDisk(pluginId: string) {
    const file = this.channelFile(pluginId), provider = this.providers.get(pluginId);
    if (!file || !provider || provider.running) return;
    return readChannelDisk(file.path, file.chatId)
      .then(disk => this.providers.get(pluginId) === provider && !provider.running ? disk : undefined);
  }

  /** Channels outside the built-in five have no account file to read, so remember which ones had an enabled account. */
  private wakeFile() {
    return this.context.dataDir ? join(this.context.dataDir, 'channel-wake.json') : undefined;
  }

  private wakeList() {
    const file = this.wakeFile();
    return this.wakeIds ??= (file ? readJsonFile<unknown>(file) : Promise.resolve(undefined))
      .then(raw => new Set(wakeListSchema.safeParse(raw).data?.pluginIds), () => new Set<string>());
  }

  private async rememberEnabled(pluginId: string, enabled: boolean) {
    const file = this.wakeFile();
    if (!file || Object.hasOwn(BUILTIN_CHANNELS, pluginId)) return;
    await this.wakeWrites.run(async () => {
      const ids = await this.wakeList();
      if (ids.has(pluginId) === enabled) return;
      if (enabled) ids.add(pluginId);
      else ids.delete(pluginId);
      await writeJsonAtomic(file, { specVersion: '1', pluginIds: [...ids].sort() });
    }).catch(error => this.warn('Could not save which channels to wake.', error, pluginId));
  }

  /** True for a stopped channel outside the built-in five that had an enabled account when it last ran. */
  private async rememberedAsEnabled(pluginId: string) {
    return !Object.hasOwn(BUILTIN_CHANNELS, pluginId) && !this.providers.get(pluginId)?.running &&
      (await this.wakeList()).has(pluginId);
  }

  private async wakeIfEnabled(pluginId: string) {
    if (this.lifetime.signal.aborted) return;
    const reading = this.readDisk(pluginId);
    if (!reading) {
      if (await this.rememberedAsEnabled(pluginId)) await this.routes(pluginId, true).catch(() => undefined);
      return;
    }
    const disk = await reading;
    if ((!disk || disk.hasEnabled) && !this.providers.get(pluginId)?.running) {
      await this.routes(pluginId, true).catch(() => undefined);
    }
  }

  private scheduleRestart(pluginId: string, provider: ProviderRoutes) {
    const at = Date.now(), previous = provider.restart;
    const attempt = previous && at - previous.at < 60_000 ? previous.attempt + 1 : 0;
    const restart = provider.restart = { at, attempt };
    const waitMs = deliveryRetryDelays[attempt];
    if (!waitMs) return;
    void delay(waitMs, undefined, { signal: this.lifetime.signal, ref: false }).then(() => {
      if (this.providers.get(pluginId) === provider && provider.restart === restart && !provider.running)
        return this.wakeIfEnabled(pluginId);
    }).catch(error => {
      if (!this.lifetime.signal.aborted) this.warn('Could not restart the channel worker.', error, pluginId);
    });
  }

  async callProvider<T>(pluginId: string, method: (typeof CHANNEL_MANAGER_METHODS)[number], params: Record<string, unknown> = {}) {
    if (!this.providerIds().includes(pluginId)) throw notFound('外部渠道未安装。', { pluginId });
    const result = await this.context.host.callCapability<T>(CHANNEL_PROVIDER_CAPABILITY, method, params, { pluginId });
    this.markRunning(pluginId);
    return result;
  }

  refresh(pluginId: string, accountId?: string, deleted = false) {
    const provider = this.providers.get(pluginId);
    if (!provider) return;
    if (accountId && deleted) {
      provider.states.delete(accountId);
      this.clearRemovedBindings(pluginId, accountId, []);
      this.clearDeliveryFailures(pluginId, accountId);
      provider.accounts?.delete(accountId);
      for (const [key, entry] of this.inboundMessages) if (sameAccount(pluginId, accountId, entry.origin)) this.inboundMessages.delete(key);
      for (const [key, origin] of this.inboundOrigins) if (sameAccount(pluginId, accountId, origin)) this.inboundOrigins.delete(key);
    }
    provider.revision++;
    this.events.emit('channels.changed', { pluginId, ...(accountId ? { accountId } : {}) });
    this.bindingsChanged();
  }

  private async status(pluginId: string) {
    const provider = this.providers.get(pluginId), revision = provider?.revision;
    const status = await this.context.host.callCapability<ChannelStatusResponse>(CHANNEL_PROVIDER_CAPABILITY, 'channel.status', {}, { pluginId });
    if (!Array.isArray(status?.accounts)) throw failedPrecondition('请升级外部渠道插件。', { pluginId });
    if (provider && this.providers.get(pluginId) === provider && provider.revision === revision) {
      provider.running = true;
      await this.rememberEnabled(pluginId, status.accounts.some(account => account.enabled));
    }
    return status;
  }

  async listChannels() {
    const networkRouting = this.context.host.callCapability<NetworkRoutingConfig>('hikoo.core', 'network.routing.get', {})
      .catch(() => undefined);
    const defaultId = defaultSecretary(await this.secretary.configs())?.id;
    const channels = await Promise.all(this.providerIds().map(async (pluginId): Promise<ChannelListing> => {
      try {
        const disk = await this.readDisk(pluginId);
        if (disk?.accounts.length === 0) return { pluginId, displayName: BUILTIN_CHANNELS[pluginId].displayName, accounts: [] };
        const { displayName = pluginId, nodeId, accounts } = await this.status(pluginId);
        return { pluginId, displayName, accounts: await Promise.all(accounts.map(async account => {
          try {
            const detail = await this.callProvider<ChannelConfigGetResponse>(pluginId, 'channel.config.get', { accountId: account.accountId });
            return withBoundSecretary(detail, defaultId);
          } catch (error) {
            return { ...withBoundSecretary(account, defaultId), pluginId, displayName, nodeId, fields: [], error: channelReadFailed(error) };
          }
        })) };
      } catch (error) {
        return { pluginId, displayName: pluginId, accounts: [], error: channelReadFailed(error) };
      }
    }));
    return { channels, networkRouting: await networkRouting };
  }

  async countBindingsBySecretary(configs: SecretaryConfig[]) {
    const defaultId = defaultSecretary(configs)?.id, counts = new Map<string, number>();
    const ids = new Set(configs.map(config => config.id));
    for (const routes of await Promise.all([...this.providers.keys()].map(pluginId => this.routes(pluginId)))) {
      for (const account of routes?.values() ?? []) {
        const id = boundSecretary(account, defaultId);
        if (id && ids.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return counts;
  }

  async hasExplicitBindingsForSecretary(id: string) {
    const [configs, accountLists] = await Promise.all([
      this.secretary.configs(), Promise.all(this.providerIds().map(async pluginId => {
        const disk = await this.readDisk(pluginId);
        return disk && !disk.hasEnabled ? disk.accounts : (await this.status(pluginId)).accounts;
      })),
    ]);
    const defaultId = defaultSecretary(configs)?.id;
    return accountLists.some(accounts => accounts.some(account =>
      boundSecretary(account, defaultId) === id || account.bindings.some(({ target }) => target.secretaryId === id)));
  }

  async unbindSecretary(id: string, configs: readonly SecretaryConfig[], nextChiefId?: string,
    registerRollback?: RegisterDeleteRollback): Promise<UnboundChannelAccount[]> {
    const defaultId = defaultSecretary(configs)?.id;
    const takeoverId = resolveTakeoverSecretaryId(configs.filter(config => config.id !== id), nextChiefId);
    const registered = new Set(this.providerIds()), result: UnboundChannelAccount[] = [];
    const matches = ({ target }: SecretaryBinding) => target.secretaryId === id;

    for (const pluginId of new Set([...registered, ...Object.keys(BUILTIN_CHANNELS)])) {
      const file = this.channelFile(pluginId), hasProvider = registered.has(pluginId);
      const disk = file && !this.providers.get(pluginId)?.running ? await readChannelDisk(file.path, file.chatId) : undefined;
      if (file && disk && (!hasProvider || (!disk.hasEnabled && !this.providers.get(pluginId)?.running))) {
        if (!disk.raw) continue;
        const original = disk.raw, next = structuredClone(original);
        const affected: UnboundChannelAccount[] = [];
        for (const [index, account] of disk.accounts.entries()) {
          // The routing view filters legacy or invalid chats. Edit the original document to preserve all stored fields.
          const rawAccount = next.accounts[index];
          const bindings = rawAccount.config.bindings?.filter(matches) ?? [];
          const reassign = boundSecretary(account, defaultId) === id;
          if (!reassign && !bindings.length) continue;
          if (reassign) rawAccount.secretaryId = takeoverId;
          for (const binding of bindings) delete binding.target.secretaryId;
          affected.push(unboundAccount(pluginId, account, reassign ? takeoverId : null));
        }
        if (affected.length) {
          await writeJsonAtomic(file.path, next);
          registerRollback?.('channel:' + pluginId, async () => {
            await writeJsonAtomic(file.path, original);
            this.refresh(pluginId);
          });
          this.refresh(pluginId);
          result.push(...affected);
        }
        continue;
      }
      if (!hasProvider) {
        if (file) throw routesUnavailable();
        continue;
      }
      let changed = false;
      try {
        for (const account of (await this.status(pluginId)).accounts) {
          const { accountId } = account, reassign = boundSecretary(account, defaultId) === id;
          if (!reassign && !account.bindings.some(matches)) continue;
          // channel.status only guarantees routing fields. Use config.get before replacing bindings to preserve labels.
          const { bindings, secretaryId } = await this.callProvider<ChannelConfigGetResponse>(pluginId, 'channel.config.get', { accountId });
          const nextBindings = bindings.some(matches) ? bindings.map(binding => {
            if (!matches(binding)) return binding;
            const { secretaryId: _removed, ...target } = binding.target;
            return { ...binding, target };
          }) : undefined;
          if (!reassign && !nextBindings) continue;
          registerRollback?.(`channel:${pluginId}/${accountId}`, async () => {
            try {
              const current = await this.callProvider<ChannelConfigGetResponse>(pluginId, 'channel.config.get', { accountId });
              const ownerChanged = reassign && current.secretaryId !== secretaryId;
              if (ownerChanged) await this.callProvider(pluginId, 'channel.account.bindSecretary', {
                accountId, secretaryId: secretaryId === undefined ? id : secretaryId,
              });
              if (ownerChanged || !isDeepStrictEqual(current.bindings, bindings)) {
                await this.callProvider(pluginId, 'channel.bindings.set', { accountId, bindings });
              }
              if (ownerChanged && secretaryId === undefined) throw new Error('The channel owner could only be restored as an explicit binding.');
            } finally {
              this.refresh(pluginId);
            }
          });
          changed = true;
          if (reassign) await this.callProvider(pluginId, 'channel.account.bindSecretary', { accountId, secretaryId: takeoverId });
          if (nextBindings) await this.callProvider(pluginId, 'channel.bindings.set', { accountId, bindings: nextBindings });
          result.push(unboundAccount(pluginId, account, reassign ? takeoverId : null));
        }
      } finally {
        if (changed) this.refresh(pluginId);
      }
    }
    return result;
  }

  async inbound({ target, text, accountId, attachments, ...input }: z.output<typeof channelBridgeInboundInputSchema>, caller: RpcCallContext | undefined): Promise<ChannelBridgeInboundResponse> {
    if (target.kind !== 'secretary') {
      throw invalidArgument('外部渠道仅支持连接秘书，已取消直连项目组路由。', { code: 'CHANNEL_GROUP_ROUTE_REMOVED' });
    }
    const channelPluginId = caller?.callerKind === 'plugin' ? caller.callerId : input.channelPluginId;
    if (!channelPluginId) throw invalidArgument('缺少外部渠道。');
    if (caller?.callerKind === 'plugin') this.markRunning(channelPluginId);
    const { externalChatId, externalMessageId } = input;
    const origin = { channelPluginId, accountId, externalChatId, externalMessageId };
    const key = JSON.stringify([channelPluginId, accountId, externalChatId, externalMessageId]), now = Date.now();
    const previous = this.inboundMessages.get(key);
    if (previous && previous.expiresAt > now) return previous.result.then(result => ({ ...result, duplicate: true }));
    const result = this.routeInbound(text, origin, input.senderName, attachments).catch(error => {
      if (this.inboundMessages.get(key)?.result === result) this.inboundMessages.delete(key);
      throw error;
    });
    remember(this.inboundMessages, key, { origin, expiresAt: now + inboundTtlMs, result });
    return result;
  }

  private async routeInbound(text: string, origin: ChannelOrigin, senderName?: string, attachments?: unknown[]): Promise<ChannelBridgeInboundResponse> {
    const { channelPluginId, accountId, externalChatId } = origin;
    const configs = await this.secretary.configs();
    const accounts = await this.routes(channelPluginId);
    if (!accounts) throw routesUnavailable();
    const account = accounts.get(accountId);
    if (!account?.enabled || !account.bindings.some(binding => binding.externalChatId === externalChatId)) {
      throw failedPrecondition('该渠道账号或私聊尚未启用绑定。', { code: 'CHANNEL_ACCOUNT_NOT_BOUND' });
    }
    const secretaryId = boundSecretary(account, defaultSecretary(configs)?.id);
    if (secretaryId === null) throw failedPrecondition('请先为渠道账号绑定秘书。', { code: 'CHANNEL_ACCOUNT_NOT_BOUND' });
    const selected = configs.find(config => config.id === secretaryId);
    if (!selected && secretaryId) throw notFound('秘书不存在。', { code: 'SECRETARY_NOT_FOUND' });
    if (!selected && configs.some(isEnabled)) throw failedPrecondition('有多位可用秘书，请指定一位。', { code: 'SECRETARY_AMBIGUOUS' });
    if (!selected || !isEnabled(selected)) throw secretaryDisabled();
    this.clearDeliveryFailures(channelPluginId, accountId, externalChatId);
    const accountLabel = account.label || account.accountLabel;
    const { messageId } = await this.secretary.send(selected.id, text, undefined, undefined, {
      source: { pluginId: channelPluginId, channelName: this.channelName(channelPluginId), accountId,
        ...(accountLabel && { accountLabel }), ...(senderName && { senderName: senderName.slice(0, 160) }) },
      ...(attachments?.length && { attachments }),
      onQueued: id => remember(this.inboundOrigins, id, origin),
    });
    return { accepted: true, messageId, routedTo: { kind: 'secretary', secretaryId: selected.id } };
  }

  private syncProviders() {
    const ids = new Set(this.providerIds());
    for (const [pluginId, provider] of this.providers) if (!ids.has(pluginId)) {
      provider.unsubscribe();
      this.providers.delete(pluginId);
      this.clearDeliveryFailures(pluginId);
      this.events.emit('channels.changed', { pluginId });
      this.bindingsChanged();
    }
    for (const pluginId of ids) if (!this.providers.has(pluginId)) {
      const state = this.events.onTopic(channelStateChangedTopic(pluginId), payload => {
        this.markRunning(pluginId);
        const provider = this.providers.get(pluginId);
        const event = payload as Partial<Pick<ChannelAccountStatus, 'accountId' | 'state'>> | undefined;
        if (provider && event?.accountId && event.state) {
          const previous = provider.states.get(event.accountId) ?? provider.accounts?.get(event.accountId)?.state;
          provider.states.set(event.accountId, event.state);
          if (event.state === 'connected' && previous !== 'connected') this.clearDeliveryFailures(pluginId, event.accountId, undefined, true);
        }
        this.refresh(pluginId, event?.accountId);
      });
      const bindings = this.events.onTopic(channelBindingsChangedTopic(pluginId), payload => {
        this.markRunning(pluginId);
        const event = payload as { accountId?: string; deleted?: boolean; bindings?: ChannelAccountStatus['bindings'] } | undefined;
        if (event?.accountId && Array.isArray(event.bindings) && event.bindings.every(binding => typeof binding?.externalChatId === 'string')) {
          this.clearRemovedBindings(pluginId, event.accountId, event.bindings);
        }
        this.refresh(pluginId, event?.accountId, event?.deleted);
      });
      this.providers.set(pluginId, { running: false, revision: 0, states: new Map(), unsubscribe: () => { state(); bindings(); } });
      this.events.emit('channels.changed', { pluginId });
      void this.wakeIfEnabled(pluginId);
    }
  }

  private async routes(pluginId: string, skipDisk = false): Promise<Map<string, ChannelAccountStatus> | undefined> {
    if (this.lifetime.signal.aborted) return;
    const provider = this.providers.get(pluginId);
    if (!provider) return;
    const reading = skipDisk ? undefined : this.readDisk(pluginId);
    if (reading) {
      const disk = await reading;
      if (this.lifetime.signal.aborted || this.providers.get(pluginId) !== provider) return;
      if (disk && !disk.hasEnabled) return new Map(disk.accounts.map(account => [account.accountId, account]));
    }
    const restarting = provider.restart;
    if (!skipDisk && !provider.running && restarting && Date.now() - restarting.at < (deliveryRetryDelays[restarting.attempt] ?? 60_000))
      return;
    while (this.providers.get(pluginId) === provider && provider.revisionLoaded !== provider.revision) {
      const { revision } = provider;
      if (provider.pending?.revision !== revision) {
        const result = this.status(pluginId).then(({ accounts, displayName }) => {
          if (provider.revision !== revision) return;
          provider.displayName = displayName;
          provider.accounts = new Map(accounts.map(account => [account.accountId, account]));
          provider.revisionLoaded = revision;
        }).catch(error => {
          if (provider.revision === revision) this.warn('Could not read channel accounts.', error, pluginId);
        }).finally(() => { if (provider.pending?.result === result) provider.pending = undefined; });
        provider.pending = { revision, result };
      }
      await provider.pending.result;
      if (provider.revision === revision && provider.revisionLoaded !== revision) return;
    }
    if (this.providers.get(pluginId) === provider) return provider.accounts;
  }

  onSecretaryMessage(secretaryId: string, text: string, messageId?: string, onlyOrigin?: ChannelOrigin) {
    void this.sendSecretaryMessage(secretaryId, text, messageId, undefined, onlyOrigin);
  }

  async sendSecretaryMessage(secretaryId: string, text: string, messageId?: string, attachments?: ChannelAttachment[], onlyOrigin?: ChannelOrigin) {
    const deliveredChannels = new Set<string>(), warnings = new Set<string>();
    try {
      if (this.providers.size) {
        const defaultId = defaultSecretary(await this.secretary.configs())?.id;
        const origin = messageId ? this.inboundOrigins.get(messageId) : undefined;
        const plugins = onlyOrigin ? [onlyOrigin.channelPluginId] : [...this.providers.keys()];
        const reports = await Promise.all(plugins.map(async pluginId => {
          try {
            const queued = await this.outbound.run(pluginId, () => this.pushToPlugin(pluginId, secretaryId, defaultId, text, origin, onlyOrigin, attachments));
            return await Promise.all(queued);
          } catch (error) {
            if (!this.lifetime.signal.aborted) this.warn('Could not schedule channel delivery.', error, pluginId);
            return [];
          }
        }));
        const deliveries = reports.flat();
        for (const report of deliveries) {
          if (report?.delivered) deliveredChannels.add(report.delivered);
          for (const warning of report?.warnings ?? []) warnings.add(warning);
        }
        if (warnings.size) {
          const warned = deliveries.filter(report => report?.warnings?.length);
          const first = warned[0];
          const channelName = warned.every(report => report?.delivered === first?.delivered) ? first?.delivered : undefined;
          const accountLabel = channelName && warned.every(report => report?.accountLabel === first?.accountLabel) ? first?.accountLabel : undefined;
          const text = [...warnings].join('\n');
          await this.secretary.channelDeliveryWarning(secretaryId, text, { channelName, accountLabel, reason: text, muted: false });
        }
        for (const report of deliveries) if (report?.failure) warnings.add(report.failure);
      }
    } catch (error) {
      this.warn('Could not finish reporting channel delivery.', error);
      warnings.add('暂时无法读取或记录渠道投递结果，请在 Hikoo 中查看。');
    }
    return { deliveredChannels: [...deliveredChannels], warnings: [...warnings] };
  }

  onSecretaryFailure(secretaryId: string, messageId: string, outcome: DeliveryOutcome) {
    const origin = this.inboundOrigins.get(messageId);
    if (!origin) return;
    const message = outcome === 'not-sent'
      ? '秘书暂时没能处理这条消息，请打开 Hikoo 查看原因后再试。'
      : outcome === 'follow-up-failed'
        ? '秘书已处理这条消息，但后续操作未能完成。请打开 Hikoo 查看已有结果，无需重发。'
        : '秘书处理过程中连接中断，暂时无法确认是否已执行。请打开 Hikoo 查看结果，确认未处理后再发。';
    this.onSecretaryMessage(secretaryId, message, messageId, origin);
  }

  private async pushToPlugin(pluginId: string, secretaryId: string, defaultId: string | undefined, text: string,
    origin?: ChannelOrigin, onlyOrigin?: ChannelOrigin, attachments?: ChannelAttachment[]): Promise<Promise<DeliveryReport | undefined>[]> {
    const { signal } = this.lifetime;
    const provider = this.providers.get(pluginId);
    if (!provider) return [];
    const targets = new Map<string, { accountId: string; externalChatId: string; accountLabel?: string }>();
    for (let attempt = 0; ; attempt++) {
      const current = await this.routes(pluginId);
      if (signal.aborted || this.providers.get(pluginId) !== provider) return [];
      for (const account of (current ?? provider.accounts)?.values() ?? []) {
        if (!account.enabled || boundSecretary(account, defaultId) !== secretaryId) continue;
        for (const { externalChatId } of account.bindings) {
          if (onlyOrigin && !sameChat(pluginId, account.accountId, externalChatId, onlyOrigin)) continue;
          targets.set(account.accountId + '\0' + externalChatId,
            { accountId: account.accountId, externalChatId, accountLabel: account.label || account.accountLabel });
        }
      }
      if (!current && origin?.channelPluginId === pluginId) {
        const { accountId, externalChatId } = origin;
        const key = accountId + '\0' + externalChatId;
        if (!targets.has(key)) targets.set(key, { accountId, externalChatId });
      }
      if (current || targets.size) break;
      const waitMs = deliveryRetryDelays[attempt];
      if (!waitMs) {
        const failure = await this.deliveryFailed({ secretaryId, pluginId }, undefined, routesUnavailable(), false);
        return [Promise.resolve({ failure })];
      }
      await delay(waitMs, undefined, { signal });
    }
    return [...targets.values()].map(({ accountId, externalChatId, accountLabel }) => {
      const target: PendingDelivery = { secretaryId, pluginId, accountId, externalChatId };
      this.pendingDeliveries.add(target);
      let attempted = false;
      return this.outbound.run<DeliveryReport | undefined>(pluginId + '\0' + accountId, async () => {
        const input: ChannelDeliverInput = { accountId, externalChatId, text, ...(attachments?.length && { attachments }),
          ...(origin && sameChat(pluginId, accountId, externalChatId, origin) ? { replyToExternalId: origin.externalMessageId } : {}) };
        for (let attempt = 0; !signal.aborted && !target.bindingRemoved; attempt++) {
          if (!this.providers.has(pluginId)) return;
          try {
            attempted = false;
            const currentDefault = defaultSecretary(await this.secretary.configs())?.id;
            const routes = await this.routes(pluginId);
            if (!routes) throw routesUnavailable();
            const account = routes.get(accountId);
            if (signal.aborted || target.bindingRemoved || !account?.enabled || boundSecretary(account, currentDefault) !== secretaryId ||
                !account.bindings.some(binding => binding.externalChatId === externalChatId)) return;
            attempted = true;
            target.recovered = undefined;
            const result = await this.context.host.callCapability<ChannelDeliverResponse>(CHANNEL_PROVIDER_CAPABILITY, 'channel.deliver', { ...input }, { pluginId });
            if (target.bindingRemoved) return;
            if (result?.delivered && this.providers.get(pluginId) === provider) this.clearDeliveryFailures(pluginId, accountId, externalChatId);
            const warnings = Array.isArray(result?.warnings) ? result.warnings.filter(warning => typeof warning === 'string')
              .map(warning => warning.trim()).filter(Boolean) : undefined;
            if (warnings?.length) this.context.logger.warn('Channel delivery warnings.', { pluginId, accountId, warnings });
            const channel = this.channelName(pluginId);
            return { delivered: channel, warnings: warnings?.map(warning => `${channel} · ${warning}`), accountLabel };
          } catch (error) {
            if (target.bindingRemoved) return;
            const waitMs = deliveryRetryDelays[attempt];
            if (!waitMs || !isVortexError(error) || (error.code !== 'UNAVAILABLE' && error.code !== 'TIMEOUT') ||
                error.details?.deliveryUncertain !== false ||
                (Array.isArray(error.details.deliveredExternalMessageIds) && error.details.deliveredExternalMessageIds.length)) throw error;
            await delay(waitMs, undefined, { signal });
          }
        }
      }).catch(async error => {
        if (!signal.aborted && !target.bindingRemoved) return { failure: await this.deliveryFailed(target, accountLabel, error, attempted) };
      }).finally(() => { this.pendingDeliveries.delete(target); });
    });
  }

  private channelName(pluginId: string) {
    return this.providers.get(pluginId)?.displayName || BUILTIN_CHANNELS[pluginId]?.displayName || pluginId;
  }

  private clearRemovedBindings(pluginId: string, accountId: string, bindings: ChannelAccountStatus['bindings']) {
    const chats = new Set(bindings.map(binding => binding.externalChatId));
    const removed = (route: DeliveryRoute) => route.pluginId === pluginId && route.accountId === accountId &&
      route.externalChatId !== undefined && !chats.has(route.externalChatId);
    for (const [key, { route }] of this.suppressedFailures) if (removed(route)) this.suppressedFailures.delete(key);
    for (const pending of this.pendingDeliveries) if (removed(pending)) pending.bindingRemoved = true;
  }

  private clearDeliveryFailures(pluginId: string, accountId?: string, externalChatId?: string, accountOnly = false) {
    const accountMatches = (route: DeliveryRoute) => route.pluginId === pluginId &&
      (accountId === undefined || route.accountId === undefined || route.accountId === accountId);
    const chatMatches = (route: DeliveryRoute) => route.externalChatId === undefined ||
      (!accountOnly && (externalChatId === undefined || route.externalChatId === externalChatId));
    for (const [key, { route }] of this.suppressedFailures) {
      if (accountMatches(route) && chatMatches(route)) this.suppressedFailures.delete(key);
    }
    for (const pending of this.pendingDeliveries) {
      if (accountMatches(pending)) {
        if (!accountOnly && chatMatches(pending)) pending.recovered = 'chat';
        else pending.recovered ??= 'account';
      }
    }
  }

  private async deliveryFailed(target: PendingDelivery, accountLabel: string | undefined, error: unknown, attempted: boolean) {
    const { secretaryId, pluginId, accountId } = target;
    const rpcError = isVortexError(error) ? error : undefined;
    const { ret, errcode, httpStatus, deliveryUncertain } = rpcError?.details ?? {};
    const { outcome, reason, code, detailCode, delivered } = deliveryIssue(error, attempted);
    const wechat = pluginId === 'hikoo.channel-wechat';
    const windowExpired = wechat && (detailCode === 'WECHAT_CONTEXT_TOKEN_REJECTED' || detailCode === 'WECHAT_CONTEXT_MISSING');
    const externalChatId = wechat && detailCode === 'WECHAT_SESSION_EXPIRED' ? undefined : target.externalChatId;
    const route: DeliveryRoute = { secretaryId, pluginId, accountId, externalChatId };
    const failureKey = outcome === 'not-sent'
      ? windowExpired ? 'WECHAT_REPLY_WINDOW_EXPIRED' : code + ':' + (detailCode ?? reason) : undefined;
    const recovered = target.recovered === 'chat' || (externalChatId === undefined && target.recovered === 'account');
    const key = failureKey && !recovered ? JSON.stringify([secretaryId, pluginId, accountId, externalChatId, failureKey]) : undefined;
    const repeat = key ? this.suppressedFailures.get(key) : undefined;
    this.context.logger.warn('Channel delivery failed.', {
      pluginId, accountId, code: rpcError?.code, delivered, deliveryUncertain,
      ...(failureKey && { failureKey }), ...(repeat && { repeatCount: ++repeat.count }),
      ...(typeof ret === 'number' && { ret }), ...(typeof errcode === 'number' && { errcode }),
      ...(typeof httpStatus === 'number' && { httpStatus }),
    });
    const channel = this.channelName(pluginId);
    const diagnosis = outcome === 'follow-up-failed'
      ? `前 ${delivered} 段已发到 ${channel}，后续内容未能发出。请先在渠道聊天里查看已收到的部分，再决定是否补发剩余内容。`
      : outcome === 'unverified'
        ? '暂时无法确认这条回复是否送达。请先打开对应的渠道聊天，确认没收到再重发。'
        : windowExpired
          ? '回复没发出，请先在微信聊天里发一条任意消息即可自动恢复。微信 2 小时回复窗口已失效，同类失败会暂停重复提醒。'
          : `回复没发出，${reason}。`;
    const text = [channel, accountLabel, diagnosis].filter(Boolean).join(' · ');
    if (repeat) return text;
    const first = { route, count: 1 };
    if (key) remember(this.suppressedFailures, key, first);
    try {
      await this.secretary.channelDeliveryFailed(secretaryId, text, {
        ...(outcome === 'not-sent' && { code: windowExpired ? 'WECHAT_REPLY_WINDOW_EXPIRED' : detailCode ?? code }),
        channelName: wechat ? 'WeChat' : channel, accountLabel, reason, muted: !!key,
      });
    } catch (failure) {
      if (key && this.suppressedFailures.get(key) === first) this.suppressedFailures.delete(key);
      this.warn('Could not record channel delivery failure.', failure, pluginId);
    }
    return text;
  }

  private warn(message: string, error: unknown, pluginId?: string) {
    this.context.logger.warn(message, { pluginId, code: isVortexError(error) ? error.code : undefined });
  }

  dispose() {
    this.lifetime.abort();
    for (const off of this.lifecycleSubs) off();
    for (const { unsubscribe } of this.providers.values()) unsubscribe();
    this.providers.clear();
  }
}
