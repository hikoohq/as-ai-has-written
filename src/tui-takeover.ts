import { setTimeout as delay } from 'node:timers/promises';
import { busy, failedPrecondition, isVortexError, notSupported, supportsTuiLaunch, supportsTuiResume,
  type HarnessMessage, type PluginHostBridge, type PluginLogger, type SessionsHistoryResult, type TerminalOpenOptions,
  type TerminalSessionInfo, type TuiCapabilityInput, type TuiTakeoverMode } from '@hikoo-core/ai-law-contracts';
import type { Document } from '@hikoo-core/ai-scroll-spec';

export type TuiTakeoverState = 'headless' | 'entering-tui' | 'tui' | 'exiting-tui';
export type TuiTakeoverInfo = {
  key: string;
  state: Exclude<TuiTakeoverState, 'headless'>;
  mode?: TuiTakeoverMode;
  terminalId?: string;
};
export type TuiTakeoverStatus = Omit<TuiTakeoverInfo, 'key'> & { recordId?: string };
export interface TuiHistorySupplement {
  recordId: string;
  messages: HarnessMessage[];
  truncated?: boolean;
}
export interface TuiPreparation<Launch = TerminalOpenOptions> {
  launch: Launch;
  mode: TuiTakeoverMode;
  cleanup(): Promise<void>;
}

export interface TuiTakeoverDependencies<Launch = TerminalOpenOptions> {
  isRunning(key: string): boolean | Promise<boolean>;
  interruptAndWait(key: string): Promise<void>;
  canAttach?(key: string): boolean | Promise<boolean>;
  stopHeadless(key: string): Promise<void>;
  prepare(key: string, attach: boolean): Promise<TuiPreparation<Launch>>;
  openTerminal(launch: Launch): Promise<{ terminalId: string; mode?: TuiTakeoverMode }>;
  closeTerminal(terminalId: string): Promise<void>;
  resumeHeadless(key: string, mode: TuiTakeoverMode): Promise<void>;
  drainQueue(key: string, stopped: boolean): void | Promise<void>;
  changed?(key: string): void;
  settleMs?: number;
}

type Active = TuiTakeoverInfo & {
  suppressAutoResume: boolean;
  releaseLease?: () => Promise<void>;
  entering?: Promise<TuiTakeoverInfo>;
  exiting?: Promise<void>;
  earlyExit?: string;
  opening: boolean;
};

function info({ key, state, mode, terminalId }: TuiTakeoverInfo): TuiTakeoverInfo {
  return { key, state, ...(mode && { mode }), ...(terminalId && { terminalId }) };
}

export class TuiTakeover<Launch = TerminalOpenOptions> {
  private readonly active = new Map<string, Active>();

  constructor(private readonly deps: TuiTakeoverDependencies<Launch>) {}

  getState(key: string): TuiTakeoverState { return this.active.get(key)?.state ?? 'headless'; }
  status(key: string): TuiTakeoverStatus | undefined {
    const entry = this.active.get(key);
    if (entry) {
      const { state, terminalId, mode } = entry;
      return { state, terminalId, mode };
    }
  }
  // The delivery queue must also wait while entering or exiting.
  isInTui(key: string): boolean { return this.active.has(key); }
  listActive(): TuiTakeoverInfo[] { return [...this.active.values()].map(info); }

  async enterTui(key: string, { interruptIfRunning = false } = {}): Promise<TuiTakeoverInfo> {
    if (this.active.has(key)) throw busy('Member is already in TUI takeover.');
    const entry: Active = { key, state: 'entering-tui', suppressAutoResume: false, opening: false };
    this.active.set(key, entry);
    entry.entering = this.enter(entry, interruptIfRunning);
    this.deps.changed?.(key);
    return entry.entering;
  }

  async exitTui(key: string): Promise<void> {
    const entry = this.active.get(key);
    if (!entry) return;
    if (entry.state === 'entering-tui') await entry.entering;
    if (this.active.get(key) === entry) await this.finish(entry, true, true);
  }

  async onTerminalExit(terminalId: string, key?: string): Promise<void> {
    const entry = key === undefined ? [...this.active.values()].find(item => item.terminalId === terminalId) : this.active.get(key);
    if (entry?.opening) {
      // A caller with the member key can route an exit before the open reply arrives.
      entry.earlyExit = terminalId;
    } else if (entry?.terminalId === terminalId) {
      if (entry.exiting) await entry.exiting.catch(() => {});
      if (this.active.get(entry.key) === entry) await this.finish(entry, false, true);
    }
  }

  async onMemberStop(key: string): Promise<void> {
    const entry = this.active.get(key);
    if (!entry) return;
    entry.suppressAutoResume = true;
    await entry.entering?.catch(() => {});
    if (this.active.get(key) === entry) await this.finish(entry, true, false);
  }

  private async enter(entry: Active, interrupt: boolean): Promise<TuiTakeoverInfo> {
    const { key } = entry;
    const requireTakeover = () => { if (entry.suppressAutoResume) throw busy('Member is stopping.'); };
    let stopped = false;
    try {
      const running = await this.deps.isRunning(key);
      if (running && !interrupt) throw failedPrecondition('Member turn is running.', { code: 'MEMBER_TURN_RUNNING' });
      requireTakeover();
      const attach = await this.deps.canAttach?.(key) ?? false;
      requireTakeover();
      if (running) {
        await this.deps.interruptAndWait(key);
        requireTakeover();
      }
      if (!attach) {
        await this.deps.stopHeadless(key);
        stopped = true;
        requireTakeover();
      }
      const prepared = await this.deps.prepare(key, attach);
      entry.mode = prepared.mode;
      entry.releaseLease = () => prepared.cleanup();
      requireTakeover();
      entry.opening = true;
      const { terminalId, mode } = await this.deps.openTerminal(prepared.launch);
      entry.opening = false;
      entry.terminalId = terminalId;
      entry.mode = mode ?? entry.mode;
      if (entry.earlyExit === terminalId) {
        await this.finish(entry, false, true);
        throw failedPrecondition('The TUI terminal exited while opening.');
      }
      requireTakeover();
      entry.state = 'tui';
      this.deps.changed?.(key);
      return info(entry);
    } catch (error) {
      entry.opening = false;
      if (this.active.get(key) === entry) {
        await this.finish(entry, entry.terminalId !== undefined, stopped).catch(() => {});
      }
      throw error;
    }
  }

  private finish(entry: Active, close: boolean, resume: boolean): Promise<void> {
    if (entry.exiting) return entry.exiting;
    entry.state = 'exiting-tui';
    entry.exiting = Promise.resolve().then(async () => {
      if (close && entry.terminalId) {
        try {
          await this.deps.closeTerminal(entry.terminalId);
        } catch (error) {
          entry.exiting = undefined;
          entry.state = 'tui';
          this.deps.changed?.(entry.key);
          throw error;
        }
      }
      try {
        try {
          await entry.releaseLease?.();
        } finally {
          if (resume && !entry.suppressAutoResume) {
            await delay(this.deps.settleMs ?? 150);
            if (!entry.suppressAutoResume) await this.deps.resumeHeadless(entry.key, entry.mode ?? 'resume');
          }
        }
      } finally {
        this.active.delete(entry.key);
        await this.deps.drainQueue(entry.key, entry.suppressAutoResume);
      }
    });
    this.deps.changed?.(entry.key);
    return entry.exiting;
  }
}

export function remoteTui(host: PluginHostBridge) {
  const call = <T>(method: string, params: Document) => host.callCapability<T>('hikoo.core', method, params);
  const canAttach = async (sessionId?: string) =>
    sessionId !== undefined && (await call<{ attachable: boolean }>('sessions.canAttachTui', { sessionId })).attachable;
  return {
    canAttach,
    async requireTakeover(capabilities: TuiCapabilityInput, sessionId: string | undefined, message: string) {
      if (!supportsTuiLaunch(capabilities)) throw notSupported(message);
      const attach = await canAttach(sessionId);
      if (!attach && !supportsTuiResume(capabilities)) throw notSupported(message, { code: 'TUI_RESUME_UNSUPPORTED' });
      return attach;
    },
    prepare: async (launch: Document, attach: boolean): Promise<TuiPreparation<Document>> => ({
      launch, mode: attach ? 'attach' : 'resume', cleanup: async () => {},
    }),
    async openTerminal(launch: Document) {
      const { session, mode } = await call<{
        session: TerminalSessionInfo; mode: TuiTakeoverMode;
      }>('sessions.openTui', launch);
      return { terminalId: session.terminalId, mode };
    },
    async closeTerminal(terminalId: string) { await call('terminal.kill', { terminalId }); },
  };
}

export class TuiHistory {
  private anchor?: { recordId: string; ids: Set<string> };
  private supplement?: TuiHistorySupplement;

  constructor(private readonly host: PluginHostBridge, private readonly logger: Pick<PluginLogger, 'warn'>) {}

  get(recordId?: string) { return recordId === this.supplement?.recordId ? this.supplement : undefined; }

  async start(recordId: string) {
    const initial = await this.read(recordId);
    this.anchor = initial && { recordId, ids: new Set(initial.messages.map(message => message.id)) };
  }

  async finish(recordId: string) {
    const anchor = this.anchor;
    this.anchor = undefined;
    if (anchor?.recordId !== recordId) return;
    const latest = await this.read(recordId);
    if (!latest) return;
    const previous = this.get(recordId);
    const messages = new Map((previous?.messages ?? []).map(message => [message.id, message]));
    for (const message of latest.messages) if (!anchor.ids.has(message.id)) messages.set(message.id, message);
    if (!messages.size) return;
    this.supplement = { recordId, messages: [...messages.values()].slice(-100),
      truncated: previous?.truncated || messages.size > 100 || (latest.truncated && !latest.messages.some(message => anchor.ids.has(message.id))) };
  }

  private read(recordId: string) {
    return this.host.callCapability<SessionsHistoryResult>('harness.runtime', 'sessions.history', { recordId, limit: 100 }).catch(error => {
      this.logger.warn('Could not read TUI history.', { recordId, code: isVortexError(error) ? error.code : undefined });
      return undefined;
    });
  }
}

export async function waitForHeadlessIdle(running: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (await running()) {
    if (Date.now() >= deadline) throw failedPrecondition('Member turn is still running.', { code: 'MEMBER_TURN_RUNNING' });
    await delay(50);
  }
}
