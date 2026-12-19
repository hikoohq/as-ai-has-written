import { failedPrecondition, isVortexError } from '@hikoo-core/ai-law-contracts';
import { readCatalog, type Catalog } from '@hikoo-core/ai-scroll-spec';
import type { KeyedSerialQueue } from '@hikoo-core/ai-tide-core';
import type { DeliveryQueue } from './delivery.js';
import { AutoRestoreCooldown, bindingConfigFingerprint, defaultFallbackConfig, fallbackSetupRequired, fallbackSwitchNotice, resolveChainUsability,
  resolveManualFallbackTarget, runtimeFallbackPaused, runtimeTurnInterrupted, RuntimeFailures, secretaryFallbackStatus, unavailableFallbackBindings,
  type FallbackDecision, type RuntimeFallbackFault, type RuntimeFallbackOutcome, type RuntimeTurnObservation } from './fallback.js';
import { bucketedTargetsFromAdapters, quotaBucketLabel, scopedQuota, type GatewayQuota } from './quota.js';
import { resolveMemberIdentityName } from './rules.js';
import type { SecretaryFallbackTrigger, SecretarySlot } from './secretary-session.js';
import { secretaryBinding, secretaryDisplayName, type SecretaryConfig, type SecretaryStore } from './secretary-store.js';

export function hasSecretaryFallback(config: SecretaryConfig) {
  return config.enabled && Boolean(config.fallback || config.fallbackIdentities?.length || config.fallbackOrigin || config.fallbackRun?.stopped);
}

type FallbackContext = { catalog: Catalog; targets: ReadonlySet<string>; unavailable: ReadonlySet<string>; bucketedTargets: ReadonlySet<string> };
type Target = { secretaryId: string; identityId?: string };

export class SecretaryFallback {
  private scanning?: Promise<void>;
  private scanAgain = false;
  private closed = false;
  private readonly cooldown: AutoRestoreCooldown;
  private readonly runtime = new RuntimeFailures();

  constructor(private readonly registry: SecretaryStore, private readonly slot: (id: string) => SecretarySlot,
    private readonly delivery: DeliveryQueue, private readonly quota: GatewayQuota, private readonly queue: KeyedSerialQueue, cooldownMs?: number) {
    this.cooldown = new AutoRestoreCooldown(cooldownMs);
  }

  close() { this.closed = true; this.cooldown.close(); }

  private log(error: unknown, secretaryId?: string) {
    if (isVortexError(error) && (error.code === 'BUSY' || error.details?.code === 'SECRETARY_NOT_FOUND')) return;
    this.delivery.logger.error('Could not update a secretary identity fallback.', { secretaryId, message: String(error) });
  }

  async context(catalog?: Catalog, adapterList?: Awaited<ReturnType<DeliveryQueue['members']['adapters']>>): Promise<FallbackContext> {
    const { store, members } = this.delivery;
    const [resources, adapters, unavailable] = await Promise.all([
      catalog ?? readCatalog(store.home, ['identity', 'harness', 'gateway']), adapterList ?? members.adapters(), unavailableFallbackBindings(store.host),
    ]);
    return { catalog: resources, targets: new Set(adapters.filter(row => row.capabilities?.dispatchOnly !== true).map(row => row.targetId)),
      unavailable, bucketedTargets: bucketedTargetsFromAdapters(adapters) };
  }

  status(config: SecretaryConfig, slot: SecretarySlot | undefined, { catalog, targets, unavailable, bucketedTargets }: FallbackContext,
    runtimeFault?: RuntimeFallbackFault) {
    return secretaryFallbackStatus(config, catalog, targets, unavailable, this.quota, slot?.quotaSession(config), bucketedTargets, runtimeFault);
  }

  async prepareSetupBinding(config: SecretaryConfig) {
    const context = await this.context();
    if (resolveChainUsability(config, context.catalog, context.targets, context.unavailable).currentAvailable) return;
    const status = await this.status(config, undefined, context), decision = status?.decision;
    if (decision?.decision !== 'fallback' || decision.reason !== 'primary_unavailable')
      throw fallbackSetupRequired();
    const binding = this.backupBinding(config, decision.recommendedFallback);
    const name = secretaryDisplayName(config, resolveMemberIdentityName(config, context.catalog.resources));
    return { ...binding, notice: fallbackSwitchNotice(name, status?.recommendedLabel ?? decision.recommendedFallback, decision) };
  }

  quotaChanged() {
    this.scanAgain = true;
    if (this.scanning || this.closed) return;
    this.scanning = this.scan().catch(error => this.log(error)).finally(() => {
      this.scanning = undefined;
      if (this.scanAgain && !this.closed) this.quotaChanged();
    });
  }

  private async scan() {
    while (this.scanAgain && !this.closed) {
      this.scanAgain = false;
      for (const config of (await this.registry.readConfigs()).filter(hasSecretaryFallback)) {
        if (this.closed) return;
        await this.reconcile(config.id);
      }
    }
  }

  act({ secretaryId, identityId }: Target, action: 'apply' | 'restore', approvalId?: string) {
    return this.queue.run('secretary-config', async () => {
      const config = await this.registry.requireConfig(secretaryId);
      if (!config.enabled) throw failedPrecondition('请先启用秘书。', { code: 'FALLBACK_SECRETARY_INACTIVE', secretaryId });
      const context = await this.context(), slot = this.slot(secretaryId), status = await this.status(config, slot, context);
      const displayName = secretaryDisplayName(config, resolveMemberIdentityName(config, context.catalog.resources));
      if (action === 'restore') {
        if (!status?.origin || !status.originRecovered)
          throw failedPrecondition('原身份尚未恢复可用。', { code: 'FALLBACK_ORIGIN_UNAVAILABLE', secretaryId });
        const result = await slot.switchFallback(config, { ref: status.origin }, `${displayName} 已切回原身份 ${status.originLabel}。`, { approvalId });
        this.cooldown.clear(secretaryId);
        this.runtime.reset(secretaryId);
        return result;
      }
      const decision = status?.decision;
      const identity = await resolveManualFallbackTarget({
        slot: config, requestedIdentityId: identityId, decision, catalog: context.catalog, adapterTargets: context.targets,
        unavailable: context.unavailable, quota: this.quota, bucketedTargets: context.bucketedTargets,
      });
      if (!identity)
        throw failedPrecondition('额度或备选身份状态已变化，请刷新后重试。', { code: 'FALLBACK_RECOMMENDATION_CHANGED', secretaryId });
      if (decision?.decision === 'fallback' && identity === decision.recommendedFallback)
        return this.switchToBackup(slot, config, decision, status?.currentBucket, status?.recommendedLabel, { approvalId }, displayName);
      const label = context.catalog.resources.find(row => row.kind === 'identity' && row.id === identity)?.name ?? identity;
      const result = await slot.switchFallback(config, this.backupBinding(config, identity, { manual: true }),
        `${displayName} 已手动切换至备选身份 ${label} 续跑。`, { approvalId });
      this.runtime.reset(secretaryId);
      return result;
    });
  }

  private async switchToBackup(slot: SecretarySlot, config: SecretaryConfig,
    decision: Extract<FallbackDecision, { decision: 'fallback' }>, bucket: string | undefined,
    label = decision.recommendedFallback, options?: { automatic?: boolean; approvalId?: string }, displayName = secretaryDisplayName(config)) {
    const result = await slot.switchFallback(config, this.backupBinding(config, decision.recommendedFallback, { fault: decision.runtimeFault }),
      fallbackSwitchNotice(displayName, label, decision, bucket), options);
    this.runtime.reset(config.id);
    return result;
  }

  private backupBinding(config: SecretaryConfig, identity: string, { fault, manual }: { fault?: RuntimeFallbackFault; manual?: boolean } = {}) {
    const origin = config.fallbackOrigin ?? secretaryBinding(config);
    if (!origin) throw failedPrecondition('请先选择秘书身份。');
    const originFault = config.fallbackRun?.originRuntimeFault ?? (config.fallbackOrigin ? undefined : fault);
    const run = { ...config.fallbackRun, tried: [...new Set([...(config.fallbackRun?.tried ?? []), identity])], stopped: undefined,
      ...(originFault && { originRuntimeFault: originFault }), ...(manual && { manualOverride: true as const }) };
    return { ref: { identity }, origin, run, ...(fault && { runtimeFailure: true as const }) };
  }

  runtimeTurn(secretaryId: string, turn: RuntimeTurnObservation, requeue: () => Promise<boolean>): Promise<RuntimeFallbackOutcome> {
    return this.queue.run('secretary-config', async () => {
      if (this.closed) return;
      let config = await this.registry.requireConfig(secretaryId);
      if (!config.enabled || config.sessionId !== turn.sessionId) return;
      if (!turn.failed) { this.runtime.observe(secretaryId, turn); return; }
      const ref = secretaryBinding(config);
      if (!ref || !hasSecretaryFallback(config) || runtimeTurnInterrupted(turn.error)) return;
      const context = await this.context();
      const fault = this.runtime.observe(secretaryId, turn, bindingConfigFingerprint(ref, context.catalog));
      if (!fault) return;
      const slot = this.slot(secretaryId);
      let status = await this.status(config, slot, context, fault);
      const name = secretaryDisplayName(config, resolveMemberIdentityName(config, context.catalog.resources));
      if (status?.decision?.mode === 'prompt') {
        if (status.decision.decision === 'fallback' && this.runtime.shouldPrompt(secretaryId, turn.sessionId)) {
          await slot.updateFallbackRun(config, { tried: [], ...config.fallbackRun, runtimePromptNotifiedAt: fault.at },
            `${name} 运行时出错（${fault.summary}），建议切换至备选身份 ${status.recommendedLabel ?? status.decision.recommendedFallback} 续跑。`);
          this.runtime.prompted(secretaryId, turn.sessionId);
        }
        return;
      }
      if (status?.decision?.decision === 'fallback' && await requeue()) {
        while (status?.decision?.decision === 'fallback') {
          const { recommendedFallback } = status.decision;
          try {
            await this.switchToBackup(slot, config, status.decision, undefined, status.recommendedLabel, { automatic: true }, name);
            return 'switched';
          } catch (error) {
            const latest = await this.registry.requireConfig(secretaryId);
            if (latest.sessionId !== config.sessionId || !latest.fallbackRun?.tried.includes(recommendedFallback)) throw error;
            config = latest;
            this.log(error, secretaryId);
            status = await this.status(config, slot, context, fault);
          }
        }
      }
      if (status?.decision?.decision === 'none_available') {
        await slot.updateFallbackRun(config, { tried: [], ...config.fallbackRun, stopped: true,
          originRuntimeFault: config.fallbackRun?.originRuntimeFault ?? fault },
        `${name} 运行时出错（${fault.summary}），且暂无可用备选身份，已暂停运行。请检查模型或身份配置后重试。`);
        return 'stopped';
      }
    }).catch(error => { this.log(error, secretaryId); return undefined; });
  }

  reconcile(secretaryId: string, trigger?: SecretaryFallbackTrigger) {
    return this.queue.run('secretary-config', async () => {
      if (this.closed) return;
      let config = await this.registry.requireConfig(secretaryId);
      if (!config.enabled || (trigger !== 'start' && !hasSecretaryFallback(config))) return;
      const slot = this.slot(secretaryId);
      slot.syncFallbackPause(config);
      const stopped = config.fallbackRun?.stopped === true;
      try {
        const context = await this.context();
        let status = await this.status(config, slot, context);
        const mode = config.fallback?.mode ?? defaultFallbackConfig.mode;
        const retry = () => { void this.reconcile(secretaryId); };
        if (mode === 'auto' && status?.origin && status.originAutoRestoreReady && !slot.isTurnInFlight) {
          const session = await slot.sessionInfo(config);
          if (!session.busy && !session.tui && (session.state === 'idle' || session.state === 'stopped') &&
              this.cooldown.ready(secretaryId, config.fallbackRun?.switchedAt, retry)) {
            const name = secretaryDisplayName(config, resolveMemberIdentityName(config, context.catalog.resources));
            try {
              await slot.switchFallback(config, { ref: status.origin }, `${name} 的原身份 ${status.originLabel} 额度已恢复健康，已自动切回原身份。`,
                { automatic: true, keepStopped: session.state === 'stopped' && !stopped });
              this.cooldown.clear(secretaryId);
              this.runtime.reset(secretaryId);
              return false;
            } catch (error) {
              if (!this.closed && (!isVortexError(error) || error.code !== 'BUSY')) this.cooldown.failed(secretaryId, retry);
              throw error;
            }
          }
        }
        const ref = secretaryBinding(config);
        if (ref && runtimeFallbackPaused(config, ref, context.catalog)) return true;
        const shouldSwitch = stopped || trigger === 'start' || trigger === 'queued' || slot.hasSessionActivity || Boolean(config.sessionId);
        while (shouldSwitch && status?.decision?.decision === 'fallback' &&
          (status.decision.mode === 'auto' || status.decision.reason === 'primary_unavailable')) {
          const { recommendedFallback } = status.decision;
          try {
            const displayName = secretaryDisplayName(config, resolveMemberIdentityName(config, context.catalog.resources));
            await this.switchToBackup(slot, config, status.decision, status.currentBucket, status.recommendedLabel, { automatic: true }, displayName);
            return false;
          } catch (error) {
            const latest = await this.registry.requireConfig(secretaryId);
            if (!latest.fallbackRun?.tried.includes(recommendedFallback) || latest.sessionId !== config.sessionId) throw error;
            this.log(error, secretaryId);
            config = latest;
            status = await this.status(config, slot, context);
          }
        }
        const decision = status?.decision, name = secretaryDisplayName(config, resolveMemberIdentityName(config, context.catalog.resources));
        const run = { tried: [], ...config.fallbackRun };
        if (shouldSwitch && decision?.decision === 'none_available' && decision.primaryUnavailable) {
          if (trigger === 'start') throw fallbackSetupRequired();
          return stopped;
        }
        if (shouldSwitch && decision?.mode === 'auto' && decision.decision === 'none_available' && !stopped) {
          const quota = status?.currentBucket ? `${quotaBucketLabel(status.currentBucket)} 模型额度` : '额度';
          await slot.updateFallbackRun(config, { ...run, stopped: true }, `${name} ${quota}耗尽，暂无可用备选身份，已暂停运行。`);
          return true;
        }
        const current = stopped && (await scopedQuota(this.quota, config, context.catalog, slot.quotaSession(config), context.bucketedTargets)).snapshot;
        const recovered = current && !current.stale && !current.errorKind && (current.state === 'ok' || current.state === 'low');
        if (stopped && (config.fallback?.mode !== 'auto' || !decision && recovered)) {
          await slot.updateFallbackRun(config, { ...run, tried: [], stopped: undefined }, `${name} 已解除额度暂停，继续处理排队消息。`);
          return false;
        }
        if (mode === 'prompt' && status?.originRecovered && !run.recoveryNotified) {
          await slot.updateFallbackRun(config, { ...run, recoveryNotified: true }, `${name} 的原身份 ${status.originLabel} 已恢复，可切回原身份。`);
        }
      } catch (error) {
        if (trigger === 'start' && isVortexError(error) && error.details?.code === 'HARNESS_UNCONFIGURED') throw error;
        this.log(error, secretaryId);
      }
      return stopped;
    }).catch(error => {
      if (trigger === 'start' && isVortexError(error) && error.details?.code === 'HARNESS_UNCONFIGURED') throw error;
      this.log(error, secretaryId);
    });
  }
}
