import { conflict, DETAIL_CODES, invalidArgument, isVortexError, type PluginHostBridge, type PluginLogger,
  type WorkspaceServicesRpc } from '@hikoo-core/ai-law-contracts';
import type { GroupToolInput } from './contract.js';

interface AutoStartCycle {
  inFlightStart?: Promise<unknown>;
}

export class WorkspaceServices {
  private readonly autoStarts = new Map<string, AutoStartCycle>();
  private readonly stops = new Map<string, Promise<void>>();

  constructor(private readonly host: PluginHostBridge, private readonly logger: Pick<PluginLogger, 'warn'>) {}

  private call<Method extends keyof WorkspaceServicesRpc>(method: Method, params: WorkspaceServicesRpc[Method]['input']) {
    return this.host.callCapability<WorkspaceServicesRpc[Method]['result']>('hikoo.core', method, { ...params });
  }

  private read(workspaceId: string) {
    return this.call('workspace.services.list', { workspaceId });
  }

  async list(workspaceId: string) {
    const { portRange, services, ports } = await this.read(workspaceId);
    return {
      workspaceId, portRange, ports,
      services: services.map(({ spec, status, port, url, fallbackFromPreferred, pid, startedAt, exitCode, lastError }) => ({
        id: spec.id, name: spec.name, status, protocol: spec.port?.protocol ?? 'http',
        port, url, fallbackFromPreferred, pid, autoStart: spec.autoStart, healthPath: spec.healthPath,
        startedAt, exitCode, lastError,
      })),
    };
  }

  manageService(
    workspaceId: string, { action, serviceId, tailLines }: GroupToolInput<'manage_service'>,
  ): Promise<WorkspaceServicesRpc[`workspace.services.${GroupToolInput<'manage_service'>['action']}`]['result']> {
    return this.call(`workspace.services.${action}`, { workspaceId, serviceId, ...(action === 'logs' && { tailLines: tailLines ?? 80 }) });
  }

  async managePort(
    workspaceId: string, { action, serviceId, port, preferred, protocol, url, pid, label }: GroupToolInput<'manage_port'>,
  ): Promise<WorkspaceServicesRpc[`workspace.ports.${GroupToolInput<'manage_port'>['action']}`]['result']> {
    if (action === 'allocate') return this.call('workspace.ports.allocate', { workspaceId, serviceId, preferred, protocol, label, pid });
    if (action === 'release') return this.call('workspace.ports.release', { workspaceId, serviceId });
    if (port === undefined) throw invalidArgument('register requires a port.');
    try {
      return await this.call('workspace.ports.register', { workspaceId, serviceId, port, protocol, url, pid, label });
    } catch (error) {
      if (!isVortexError(error) || error.code !== 'CONFLICT' || error.details?.code !== DETAIL_CODES.PORT_CONFLICT) throw error;
      const suggestedPort = typeof error.details.suggestedPort === 'number' ? error.details.suggestedPort : undefined;
      throw conflict(`Port ${port} is already registered.` + (suggestedPort === undefined ? '' : ` Suggested port: ${suggestedPort}.`),
        { code: DETAIL_CODES.PORT_CONFLICT, port, ...(suggestedPort !== undefined && { suggestedPort }) });
    }
  }

  autoStart(workspaceId: string, isActive: () => Promise<boolean>) {
    if (this.autoStarts.has(workspaceId) || this.stops.has(workspaceId)) return;
    const cycle: AutoStartCycle = {};
    this.autoStarts.set(workspaceId, cycle);
    void this.startDeclared(workspaceId, cycle, isActive);
  }

  private async startDeclared(workspaceId: string, cycle: AutoStartCycle, isActive: () => Promise<boolean>) {
    try {
      const result = await this.read(workspaceId);
      const services = (result?.services ?? []).filter(({ spec, status }) => spec.autoStart === true && status === 'stopped');
      if (!services.length || this.autoStarts.get(workspaceId) !== cycle) return;
      if (!await isActive()) {
        if (this.autoStarts.get(workspaceId) === cycle) this.autoStarts.delete(workspaceId);
        return;
      }
      for (const { spec: { id: serviceId } } of services) {
        if (this.autoStarts.get(workspaceId) !== cycle) return;
        try {
          cycle.inFlightStart = this.call('workspace.services.start', { workspaceId, serviceId, waitReadyMs: 0 });
          await cycle.inFlightStart;
        } catch (error) {
          this.logger.warn('Could not auto-start workspace service.', { workspaceId, serviceId, error: String(error) });
        } finally {
          cycle.inFlightStart = undefined;
        }
      }
    } catch (error) {
      this.logger.warn('Could not inspect workspace services for auto-start.', { workspaceId, error: String(error) });
    }
  }

  reclaim(workspaceId: string, strict = false) {
    let stopping = this.stops.get(workspaceId);
    if (!stopping) {
      const inFlightStart = this.autoStarts.get(workspaceId)?.inFlightStart;
      this.autoStarts.delete(workspaceId);
      stopping = this.stopAll(workspaceId, inFlightStart);
      this.stops.set(workspaceId, stopping);
    }
    return strict ? stopping : stopping.catch(error => this.logger.warn('Could not reclaim workspace services and ports.',
      { workspaceId, error: String(error) }));
  }

  private async stopAll(workspaceId: string, inFlightStart?: Promise<unknown>) {
    try {
      // The canceled cycle can't submit more starts. Let an already submitted start settle before stopping.
      await inFlightStart?.catch(() => undefined);
      await this.call('workspace.services.stop', { workspaceId, releaseAllPorts: true });
    } finally {
      this.stops.delete(workspaceId);
    }
  }
}
