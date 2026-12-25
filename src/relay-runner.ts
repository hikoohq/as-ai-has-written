import { randomUUID } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { busy, conflict, failedPrecondition, forbidden, HOST_MCP_BY_SCOPE, isValidHikooId, isVortexError, notFound, notSupported,
  supportsTuiLaunch, supportsTuiResume,
  type ChatImageAttachment, type CoreIdentityItem, type CoreIdentityRef, type ExecutionPermissionMode, type HarnessCapabilities, type HarnessImageAttachment,
  type HarnessTurnEvent, type HarnessTurnResult, type IdentitiesListResult,
  type HarnessSessionStatus, type PluginLogger, type SessionSandboxSpec, type TerminalTuiExitedEvent } from '@hikoo-core/ai-law-contracts';
import { memberPaths, readCatalog, readGroup, resolveSessionRoute, subagentWorktreeMemberId, worktreePath, type Document } from '@hikoo-core/ai-scroll-spec';
import { bindChatImages, formatAttachmentPromptBlock, resolveHarnessImages, type AttachmentScope } from './attachments.js';
import { askUserUnavailable, type AskUserCancelReason, type AskUserCoordinator, type AskUserScope } from './ask-user.js';
import { parseRelayTool } from './contract.js';
import { runtimeTurnInterrupted } from './fallback.js';
import type { LiveTurnTracker } from './live-turns.js';
import type { Members } from './members.js';
import type { PrivateCommandResult } from './native-command-policy.js';
import { plainCommandText, privateSendCommand } from './private-commands.js';
import { liveQuotaScope, quotaScopeForRoute, type GatewayQuota } from './quota.js';
import { privateHandoffSummary } from './session-rotation.js';
import { remoteTui, TuiHistory, TuiTakeover } from './tui-takeover.js';
import { chatBody, composePromptWithQuotes } from './quotes.js';
import { buildRelayContext, planRelaySync, relayContextHistory, relayReply } from './relay-context.js';
import { INTERACTIVE_ASK_USER_RULE, NO_BLOCKING_QUESTION_TOOL_RULE, NO_BLOCKING_SCHEDULE_RULE, USER_QUEUE_CANCELLED } from './rules.js';
import { RelayStore, type RelayThreadState } from './relay-store.js';
import { removeWorkspaceWorktree } from './worktree-fallback.js';
import { identityKey, relayHasActiveWork, threadKey,
  type RelayCheckpoint, type RelayCommandReceipt, type RelayEvent, type RelayExternalSource, type RelayIdentityOverride, type RelayInput, type RelayParticipantSession, type RelayScope, type RelaySession,
  type RelaySyncMode, type RelayThreadDetailResponse, type RelayThreadMeta,
  type RelayThreadRef, type RelayThreadSummary } from './relay-types.js';

const fallbackCodes = new Set(['RECORD_NOT_FOUND', 'SESSION_ROUTE_CHANGED', 'LOCATION_REMOVED', 'NATIVE_MODE_CHANGED', 'NOT_SUPPORTED', 'NOT_FOUND', 'BUSY']);
const stamp = () => new Date().toISOString();
const AUTO_CHECKPOINT_TIMEOUT_MS = 15_000, RELAY_HANDOFF_SEED_MAX_CHARS = 11_000;
const RELAY_SUMMARY_PROMPT = '[Hikoo 接力交接] 请停止调用工具，用不超过 2500 字汇总已有任务、决定、结果、未完成事项和必要约束。';
const askScope = ({ workspaceId, threadId }: RelayThreadRef): AskUserScope => `relay:${workspaceId}:${threadId}`;
type Location = Awaited<ReturnType<Members['store']['location']>>;
interface Turn extends RelayScope {
  id: string;
  meta: RelayThreadMeta;
  ref: CoreIdentityRef;
  previousSeq: number;
  anchorSeq: number;
  text: string;
  attachments?: ChatImageAttachment[];
  startedAt: string;
  opening?: Promise<void>;
  closeOnArchive?: true;
  preserveParticipant?: true;
  pendingSessionId?: string;
  session?: RelaySession;
  identity?: CoreIdentityItem;
  appliedOverride?: RelayIdentityOverride;
  context?: { text: string; syncMode: RelaySyncMode; syncedDeltaCount?: number; images: HarnessImageAttachment[]; lastSyncedUserSeq: number };
  summarizingFrom?: string;
  abortSummary?: () => void;
  stopInFlight?: Promise<void>;
  sent?: true;
  delivery?: Promise<HarnessTurnResult>;
  stopping?: boolean;
  drainQueueOnStop?: boolean;
  finishing?: true;
}
type HeldSession = { identityKey: string; identityRef: CoreIdentityRef; displayName?: string; model?: string;
  appliedOverride?: RelayIdentityOverride; session: RelaySession };
const relayPermissionMode = (meta: Pick<RelayThreadMeta, 'permissionMode'>): ExecutionPermissionMode =>
  meta.permissionMode ?? 'full-access';
const relaySandbox = (meta: Pick<RelayThreadMeta, 'workspaceId' | 'workspaceIsolation'>): { sandbox?: SessionSandboxSpec } =>
  meta.workspaceIsolation === undefined ? {} : { sandbox: meta.workspaceIsolation ? { scope: 'workspace', workspaceId: meta.workspaceId } : { scope: 'none' } };
type RelayCommand = { id: string; settled: Promise<void>; status?: HarnessSessionStatus; cancellation?: AbortController; summarizingFrom?: string };
type RelayTakeover = { scope: RelayScope; participant: RelayParticipantSession; title: string; permissionMode: ExecutionPermissionMode; workspaceIsolation?: boolean;
  held?: HeldSession; history: TuiHistory };

type OverridePatch = Pick<RelayInput<'send'>, keyof RelayIdentityOverride>;
type RelayExternalDispatch = Pick<RelayInput<'updatePolicy'>, 'permissionMode' | 'workspaceIsolation'> & {
  source: RelayExternalSource;
  signal: AbortSignal;
};
type RelayUserSubmission = { accepted: true; turnId: string; meta: RelayThreadMeta; userEvent: RelayEvent; queued?: true };

function normalizeOverride(input: OverridePatch | null | undefined): RelayIdentityOverride | undefined {
  const { model, reasoningEffort, contextWindowTokens } = input ?? {};
  if (model == null && reasoningEffort == null && contextWindowTokens == null) return;
  return { ...(model != null && { model }), ...(reasoningEffort != null && { reasoningEffort }),
    ...(contextWindowTokens != null && { contextWindowTokens }) };
}

function supportedOverride(input: RelayIdentityOverride | null | undefined, capabilities?: HarnessCapabilities) {
  const { model, reasoningEffort, contextWindowTokens } = input ?? {};
  const efforts = capabilities?.reasoningEfforts;
  return normalizeOverride({
    model: capabilities?.modelOverride === false ? undefined : model,
    reasoningEffort: reasoningEffort !== undefined && (!Array.isArray(efforts) || efforts.includes(reasoningEffort))
      ? reasoningEffort : undefined,
    contextWindowTokens: capabilities?.contextWindowOverride === true ? contextWindowTokens : undefined,
  });
}

function sameOverride(left?: RelayIdentityOverride, right?: RelayIdentityOverride) {
  return left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort &&
    left?.contextWindowTokens === right?.contextWindowTokens;
}

function setIdentityOverride(meta: RelayThreadMeta, key: string, override?: RelayIdentityOverride) {
  if (override) (meta.identityOverrides ??= {})[key] = override;
  else if (meta.identityOverrides) {
    delete meta.identityOverrides[key];
    if (!Object.keys(meta.identityOverrides).length) delete meta.identityOverrides;
  }
}

function validateIdentityOverride(previous: RelayIdentityOverride | undefined, { model, reasoningEffort, contextWindowTokens }: OverridePatch,
  capabilities?: HarnessCapabilities) {
  const next = normalizeOverride({
    model: model === undefined ? previous?.model : model,
    reasoningEffort: reasoningEffort === undefined ? previous?.reasoningEffort : reasoningEffort,
    contextWindowTokens: contextWindowTokens === undefined ? previous?.contextWindowTokens : contextWindowTokens,
  });
  if (sameOverride(previous, next)) return previous;
  const supported = supportedOverride(next, capabilities);
  if (next?.model !== previous?.model && next?.model !== supported?.model)
    throw notSupported('当前引擎不支持临时覆写模型。');
  if (next?.reasoningEffort !== previous?.reasoningEffort && next?.reasoningEffort !== supported?.reasoningEffort)
    throw notSupported('当前引擎不支持所选的思考程度。');
  if (next?.contextWindowTokens !== previous?.contextWindowTokens && next?.contextWindowTokens !== supported?.contextWindowTokens)
    throw notSupported('当前引擎不支持临时覆写上下文窗口。');
  return next;
}

function updateIdentityOverride(meta: RelayThreadMeta, ref: CoreIdentityRef, patch: OverridePatch, capabilities?: HarnessCapabilities) {
  const key = identityKey(ref), previous = meta.identityOverrides?.[key];
  const next = validateIdentityOverride(previous, patch, capabilities);
  if (sameOverride(previous, next)) return false;
  setIdentityOverride(meta, key, next);
  return true;
}

function buildRelaySystemPrompt(identity: CoreIdentityItem, askUserMounted: boolean) {
  return [identity.systemPrompt?.trim(), askUserMounted ? INTERACTIVE_ASK_USER_RULE : NO_BLOCKING_QUESTION_TOOL_RULE, NO_BLOCKING_SCHEDULE_RULE]
    .filter(Boolean).join('\n\n');
}

export class RelayService {
  private readonly disk = new RelayStore();
  private readonly activeTurns = new Map<string, Turn>();
  private readonly commandThreads = new Map<string, RelayCommand>();
  private readonly sessions = new Map<string, HeldSession>();
  private readonly sessionThreads = new Map<string, RelayThreadRef>();
  private readonly tui: TuiTakeover<Document>;
  private readonly takeovers = new Map<string, RelayTakeover>();
  private readonly archiving = new Set<string>();
  private readonly histories = new Map<string, TuiHistory>();
  private readonly seenAsyncReplies = new Set<string>();
  private disposed = false;

  constructor(private readonly members: Members, private readonly live: LiveTurnTracker, private readonly askUser: AskUserCoordinator,
    private readonly logger: PluginLogger,
    private readonly changed: (scope: RelayScope, catalogChanged?: boolean) => void,
    private readonly quota?: Pick<GatewayQuota, 'isScopeExhaustedForBuckets' | 'resolveModelBuckets' | 'bucketedTargets'>,
    private readonly isThreadArchived?: (ref: RelayThreadRef) => Promise<boolean>,
    private readonly autoCheckpointTimeoutMs = AUTO_CHECKPOINT_TIMEOUT_MS) {
    const remote = remoteTui(members.host);
    const target = (key: string) => this.takeovers.get(key)!;
    this.tui = new TuiTakeover<Document>({
      isRunning: key => this.activeTurns.has(key),
      interruptAndWait: async key => {
        const turn = this.activeTurns.get(key);
        if (turn) await this.stopTurn(turn, 'session_switched', true);
      },
      canAttach: async key => {
        const { participant } = target(key), held = this.sessions.get(key);
        const sessionId = !this.activeTurns.has(key) && held?.session.recordId === participant.recordId ? held.session.id : undefined;
        return remote.requireTakeover(await this.members.adapterCapabilities(participant.targetId), sessionId, '当前接力引擎不支持原位 TUI。');
      },
      stopHeadless: key => this.closeHeld(key, 'session_switched'),
      prepare: async (key, attach) => {
        const { scope, participant, title, permissionMode, workspaceIsolation, history } = target(key);
        await history.start(participant.recordId);
        return remote.prepare({ workspaceId: scope.workspaceId, relayThreadId: scope.threadId,
          recordId: participant.recordId, title, permissionMode,
          ...relaySandbox({ workspaceId: scope.workspaceId, workspaceIsolation }),
          ...(attach && { sessionId: this.sessions.get(key)?.session.id }) }, attach);
      },
      openTerminal: remote.openTerminal,
      closeTerminal: remote.closeTerminal,
      resumeHeadless: async (key, mode) => {
        const { scope, participant, held, permissionMode, workspaceIsolation, history } = target(key);
        await this.requireInteractiveBinding(participant.identityRef);
        await history.finish(participant.recordId);
        if (mode === 'attach' && await remote.canAttach(this.sessions.get(key)?.session.id)) return;
        if (mode === 'attach') await this.closeHeld(key, 'session_switched');
        const session = await this.members.call<RelaySession>('sessions.resume', {
          recordId: participant.recordId,
          permissionMode, ...relaySandbox({ workspaceId: scope.workspaceId, workspaceIsolation }),
        });
        const { appliedOverride } = participant;
        this.hold(target(key).scope, { identityKey: identityKey(participant.identityRef), identityRef: participant.identityRef,
          displayName: held?.displayName, model: appliedOverride?.model ?? held?.model, session,
          ...(appliedOverride && { appliedOverride }) });
      },
      changed: key => this.changed(target(key).scope),
      drainQueue: async (key, stopped) => {
        const { scope } = target(key);
        this.takeovers.delete(key);
        this.changed(scope);
        if (!stopped) await this.disk.withThread(scope, async () => {
          await this.startQueuedTurn(scope, await this.disk.load(scope));
        }).catch(error => this.log(error));
      },
    });
  }

  tool(tool: string, args: unknown, recordId: string) {
    const input = parseRelayTool(tool, args);
    const scope = this.sessionThreads.get(recordId);
    if (!scope || this.disposed) return askUserUnavailable('scope_inactive');
    const key = threadKey(scope), turn = this.activeTurns.get(key);
    if (!turn?.sent || turn.stopping || turn.finishing || turn.session?.recordId !== recordId || this.takeovers.has(key))
      return askUserUnavailable('scope_inactive');
    return this.askUser.ask(askScope(scope), recordId, input);
  }

  private async location(workspaceId: string, options?: { requireUnarchived?: boolean; readOnly?: boolean }) {
    if (this.disposed) throw failedPrecondition('接力工作台已停止。');
    const location = await this.members.store.location(workspaceId);
    if (options?.requireUnarchived && location.workspace.archived)
      throw failedPrecondition('请先恢复已归档的工作区。');
    if (!options?.readOnly) await this.disk.reconcileOrphans(location.root, workspaceId);
    return location;
  }

  async recoverInterruptedThreads() {
    const { resources } = await readCatalog(this.members.store.home, ['workspace']);
    const recover = async (workspaceId: string) => {
      if (this.disposed) return;
      const { root, workspace } = await this.members.store.location(workspaceId);
      for (const scope of await this.disk.reconcileOrphans(root, workspaceId)) {
        await this.disk.withThread(scope, async () => {
          if (this.disposed) return;
          const state = await this.disk.load(scope);
          if (state.meta.queuedUserSeqs?.length) {
            if (workspace.archived || state.meta.status === 'archived' || await readGroup(root))
              await this.cancelQueuedTurns(state, 'restart');
            else if (await this.startQueuedTurn(scope, state)) return;
          }
          this.changed(scope);
        });
      }
    };
    await Promise.all(resources.map(({ id }) => recover(id).catch(error => {
      if (!isVortexError(error) || error.details?.code !== 'WORKSPACE_NOT_FOUND') this.log(error);
    })));
  }

  private async scope({ workspaceId, threadId }: RelayThreadRef): Promise<RelayScope> {
    return { workspaceId, threadId, root: (await this.location(workspaceId)).root };
  }

  async withAttachmentScope<T>({ workspaceId, threadId }: RelayThreadRef, run: (area: AttachmentScope) => Promise<T>) {
    const scope = await this.scope({ workspaceId, threadId });
    return this.disk.withThread(scope, async () => {
      const { paths } = await this.disk.load(scope).catch(error => {
        if (isVortexError(error) && error.code === 'FAILED_PRECONDITION') throw forbidden('图片不在当前会话的附件目录内。');
        throw error;
      });
      return run({ root: scope.root, parent: paths.dir });
    });
  }

  async list(params: RelayInput<'list'> = {}, workspaceIds?: readonly string[]): Promise<RelayThreadSummary[]> {
    const { workspaceId } = params;
    let locations: Location[];
    if (workspaceId) locations = [await this.location(workspaceId)];
    else {
      const ids = workspaceIds ?? (await readCatalog(this.members.store.home, ['workspace'])).resources.map(entry => entry.id);
      const rows = await Promise.all(ids.map(id => this.location(id).catch(() => undefined)));
      locations = rows.filter((row): row is Location => row !== undefined);
    }
    const rows = await Promise.all(locations.map(async ({ root, workspace }) => {
      const summaries: RelayThreadSummary[] = [];
      const threadIds = await this.disk.threadIds(root);
      const load = (threadId: string) => {
        const scope = { root, workspaceId: workspace.id, threadId };
        return this.disk.withThread(scope, async (): Promise<RelayThreadSummary | undefined> => {
          const state = await this.disk.load(scope, { repairMeta: true }).catch(error => {
            if (error?.code !== 'NOT_FOUND' && !(error instanceof SyntaxError)) throw error;
          });
          if (!state) return;
          const { id, title, permissionMode, workspaceIsolation, activeTurnId, lastSeq, lastCompletedSeq, lastCompletedAt,
            currentIdentityRef, externalSource, participantSessions, createdAt, updatedAt } = state.meta;
          const status = state.meta.status === 'archived' ? 'archived' : relayHasActiveWork(state.meta) ? 'active' : 'idle';
          const key = threadKey(scope), turn = this.activeTurns.get(key);
          const activeSince = status === 'active' ? turn?.startedAt ?? updatedAt : undefined;
          const pendingQuestions = this.askUser.list({ scope: askScope(scope) }).items.length;
          return { id, workspaceId: workspace.id, workspaceName: workspace.name, title, status, permissionMode, activeTurnId, lastSeq,
            ...(lastCompletedSeq !== undefined && { lastCompletedSeq, lastCompletedAt }),
            ...(workspaceIsolation !== undefined && { workspaceIsolation }),
            ...(workspace.archived && { workspaceArchived: true }),
            ...(externalSource && { externalSource }),
            ...(pendingQuestions > 0 && { waitingApproval: true, pendingQuestions }),
            currentIdentityRef, participantKeys: Object.keys(participantSessions), createdAt, updatedAt,
            ...(activeSince && { activeSince }), stoppable: Boolean(turn) };
        });
      };
      const concurrency = 4;
      for (let start = 0; start < threadIds.length; start += concurrency) {
        const batch = await Promise.all(threadIds.slice(start, start + concurrency).map(load));
        summaries.push(...batch.filter(summary => summary !== undefined));
      }
      return summaries;
    }));
    return rows.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  private async newThread(p: RelayInput<'create'>, { sourceEchoKey, seedText, externalSource }: {
    sourceEchoKey?: string; seedText?: string; externalSource?: RelayExternalSource;
  } = {}) {
    const { root } = await this.location(p.workspaceId, { requireUnarchived: true }), id = randomUUID(), ts = stamp();
    if (await readGroup(root)) {
      throw failedPrecondition('该工作区已绑定项目组，多身份工作台仅可使用独立工作区，请改选或新建独立工作区。', {
        code: 'WORKSPACE_BOUND_TO_GROUP',
        workspaceId: p.workspaceId,
      });
    }
    if (p.identityRef) await this.requireInteractiveBinding(p.identityRef);
    const scope = { root, threadId: id, workspaceId: p.workspaceId };
    const meta: RelayThreadMeta = { specVersion: '1', id, workspaceId: p.workspaceId, title: p.title || '多身份接力',
      status: 'idle', permissionMode: p.permissionMode ?? 'full-access', lastSeq: 0, currentIdentityRef: p.identityRef,
      participantSessions: {}, sourceEchoKey, workspaceIsolation: p.workspaceIsolation, createdAt: ts, updatedAt: ts,
      ...(externalSource && { externalSource }) };
    await this.disk.create(scope, meta, seedText);
    this.changed(scope, true);
    return meta;
  }
  create(p: RelayInput<'create'>, externalSource?: RelayExternalSource) {
    return this.newThread(p, { externalSource });
  }

  async discardUnsubmittedThread(meta: RelayThreadMeta) {
    try {
      const scope = await this.scope({ workspaceId: meta.workspaceId, threadId: meta.id });
      await this.disk.withThread(scope, async () => {
        const state = await this.disk.load(scope);
        if (state.meta.lastSeq === 0 && state.meta.updatedAt === meta.updatedAt) {
          await this.disk.remove(state);
          this.changed(scope, true);
        }
      });
    } catch (error) { this.log(error); }
  }

  async importHandoff(p: RelayInput<'importHandoff'>) {
    const title = p.title || Array.from(p.sourceSummary?.replace(/\s+/g, ' ').trim() ?? '').slice(0, 120).join('');
    const meta = await this.newThread({ ...p, title }, { sourceEchoKey: p.sourceEchoKey, seedText: p.seedText });
    return { workspaceId: meta.workspaceId, threadId: meta.id, meta };
  }

  async get(p: RelayInput<'get'>, { readOnly = false } = {}): Promise<RelayThreadDetailResponse & { latestUserSeq?: number }> {
    const { workspace, root } = await this.location(p.workspaceId, { readOnly });
    const scope = { workspaceId: p.workspaceId, threadId: p.threadId, root };
    const { meta, events, latestUserSeq, subagents, queuedEvents } = await this.disk.withThread(scope, async () => {
      const state = await this.disk.load(scope);
      if (!readOnly && !workspace.archived) await this.startQueuedTurn(scope, state).catch(error => this.log(error));
      const { meta, paths, subagents } = state;
      const limit = p.limit ?? 500;
      const recent = readOnly ? await this.disk.userAnchoredEvents(paths, limit) : { events: await this.disk.events(paths, limit) };
      return { meta, ...recent, subagents, queuedEvents: readOnly ? [] : await this.disk.queuedEvents(paths, meta.queuedUserSeqs) };
    });
    const detail = { meta, workspaceName: workspace.name, workspaceRootPath: root, events, subagents };
    if (readOnly) return { ...detail, latestUserSeq, ...(workspace.archived && { workspaceArchived: true }) };
    const key = threadKey(scope), ref = meta.currentIdentityRef;
    const held = this.sessions.get(key);
    const session = ref && held?.identityKey === identityKey(ref) ? held.session : undefined;
    const turn = this.activeTurns.get(key), activeSessionId = turn?.session?.id;
    const command = this.commandThreads.get(key), summarizingFrom = turn?.summarizingFrom ?? command?.summarizingFrom;
    const tui = this.tui.status(key);
    const participant = ref && meta.participantSessions[identityKey(ref)];
    const tuiHistory = this.histories.get(key)?.get(participant?.recordId);
    const [identity, status, adapters] = await Promise.all([
      ref ? this.identities().then(items => this.identity(items, ref)).catch(() => undefined) : undefined,
      command ? command.status : session &&
        this.members.call<HarnessSessionStatus>('harness.status', { sessionId: session.id }).catch(() => undefined),
      ref ? this.members.adapters().catch(() => undefined) : undefined,
    ]);
    const targetId = session?.targetId ?? identity?.targetId;
    const nativeCommands = targetId && !adapters ? undefined :
      await this.members.privateCommands.snapshot(targetId, root, status,
        resolveSessionRoute(identity).mode === 'native', adapters).catch(() => undefined);
    const liveTurn = this.live.snapshot(activeSessionId, turn && { messageId: turn.id, seq: turn.anchorSeq }).liveTurn;
    return { ...detail, activeSessionId,
      queuedTurns: queuedEvents.map(({ messageId, seq, text }, index) =>
        ({ messageId: messageId ?? String(seq), seq, position: index + 1, text, canInterrupt: !tui && !command && !turn?.stopping })),
      ...(summarizingFrom && { summarizingFrom }),
      ...(tui && { tui }), ...(tuiHistory && { tuiHistory }), ...(status?.metrics && { activeMetrics: status.metrics }),
      ...(nativeCommands && { nativeCommands }),
      liveTurn: liveTurn?.anchorSeq === undefined ? undefined : liveTurn };
  }

  async nativeCommands({ workspaceId, threadId, identityRef }: RelayInput<'nativeCommands'>):
      Promise<Pick<RelayThreadDetailResponse, 'nativeCommands'>> {
    this.requireRunning();
    const { root } = await this.members.store.location(workspaceId);
    const scope = { workspaceId, threadId, root };
    const { meta } = await this.disk.readMeta(scope);
    const ref = identityRef ?? meta.currentIdentityRef;
    if (!ref) return {};
    const key = threadKey(scope), participantKey = identityKey(ref);
    const held = this.sessions.get(key), participant = meta.participantSessions[participantKey];
    const session = held?.identityKey === participantKey && held.session.recordId === participant?.recordId ? held.session : undefined;
    const command = session && this.commandThreads.get(key);
    const [identities, adapters, status] = await Promise.all([
      this.identities(),
      this.members.adapters(),
      command ? command.status : session && this.members.call<HarnessSessionStatus>('harness.status', {
        sessionId: session.id,
      }).catch(() => undefined),
    ]);
    const identity = this.identity(identities, ref);
    const nativeCommands = await this.members.privateCommands.snapshot(session?.targetId ?? identity.targetId, root, status,
      resolveSessionRoute(identity).mode === 'native', adapters, 'read-only');
    return { nativeCommands };
  }

  async updatePolicy(p: RelayInput<'updatePolicy'>) {
    const scope = await this.scope(p);
    return this.disk.withThread(scope, async () => this.applyPolicy(scope, await this.disk.load(scope), p));
  }

  private async applyPolicy(scope: RelayScope, state: RelayThreadState, p: Omit<RelayInput<'updatePolicy'>, keyof RelayThreadRef>) {
    const { meta } = state, key = threadKey(scope);
    this.requireNoCommand(key);
    if (this.takeovers.has(key)) throw busy('请先退出接力 TUI。');
    const active = relayHasActiveWork(meta) || this.activeTurns.has(key);
    if ((p.currentIdentityRef || p.permissionMode !== undefined || p.workspaceIsolation !== undefined) && active)
      throw busy('请先结束当前接力回合。');
    const selected = p.currentIdentityRef && await this.requireInteractiveBinding(p.currentIdentityRef);
    if (p.identityOverride) {
      const ref = p.identityOverride.identityRef ?? p.currentIdentityRef ?? meta.currentIdentityRef;
      if (!ref) throw failedPrecondition('请先为接力选择一个身份。');
      if (active && meta.currentIdentityRef && identityKey(ref) === identityKey(meta.currentIdentityRef))
        throw busy('请先结束当前接力回合。');
      const binding = selected && identityKey(ref) === identityKey(selected.identity.ref)
        ? selected : await this.resolveBinding(ref);
      if (normalizeOverride(p.identityOverride))
        await this.members.requireInteractiveHarness(binding.identity.targetId, binding.adapters);
      updateIdentityOverride(meta, ref, p.identityOverride, binding.capabilities);
    }
    const permissionChanged = p.permissionMode !== undefined && p.permissionMode !== relayPermissionMode(meta);
    const sandboxChanged = p.workspaceIsolation !== undefined && p.workspaceIsolation !== meta.workspaceIsolation;
    if (p.title) meta.title = p.title;
    if (p.currentIdentityRef) meta.currentIdentityRef = p.currentIdentityRef;
    if (p.permissionMode !== undefined) meta.permissionMode = p.permissionMode;
    if (p.workspaceIsolation !== undefined) meta.workspaceIsolation = p.workspaceIsolation;
    meta.updatedAt = stamp();
    await this.disk.saveMeta(state);
    if (permissionChanged || sandboxChanged) {
      const held = this.sessions.get(key);
      if (held) await this.closeForSwitch(key, held);
    }
    this.changed(scope);
    return meta;
  }

  async delete(p: RelayInput<'delete'>) {
    const scope = await this.scope(p);
    return this.disk.withThread(scope, async () => {
      const key = threadKey(scope);
      this.requireNoCommand(key);
      const state = await this.disk.load(scope);
      if (state.meta.status === 'active' || this.activeTurns.has(key)) throw failedPrecondition('请先停止接力回合。');
      if (this.takeovers.has(key)) throw busy('请先退出接力 TUI。');
      await this.cleanWorktrees(scope, state);
      await this.disk.remove(state);
      const held = this.sessions.get(key);
      if (held) this.retireHeld(key, held);
      this.histories.delete(key);
      this.changed(scope, true);
      return { removed: true };
    });
  }

  private async cleanWorktrees(scope: RelayScope, state: RelayThreadState) {
    const { workspace: { repos } } = await this.members.store.location(scope.workspaceId);
    const canonicalPath = (path: string) => realpath(path).catch(() => resolve(path));
    const repoRoots = new Set(await Promise.all(repos.map(({ path }) => canonicalPath(path))));
    const blocked: { path: string; reason: string }[] = [];
    let dirty = false;
    const hasRepos = async (dir: string) => await this.disk.hasWorktree(dir) &&
      (await readdir(dir, { withFileTypes: true })).some(row => isValidHikooId(row.name) && (row.isDirectory() || row.isSymbolicLink()));
    if (state.unreadableSubagents || state.omittedSubagents?.some(row => row && typeof row === 'object' &&
        ('worktreeMemberId' in row || 'worktreePath' in row || 'repoId' in row || ('mode' in row && row.mode === 'worktree')))) {
      blocked.push({ path: state.paths.subagents, reason: '无法读取工作树归属' });
    }
    for (const run of state.subagents) {
      if (run.cleanupStatus === 'cleaned') continue;
      let path = state.paths.subagents;
      try {
        if (!isValidHikooId(run.id) || (run.threadId !== undefined && run.threadId !== scope.threadId) ||
            (run.workspaceId !== undefined && run.workspaceId !== scope.workspaceId))
          throw failedPrecondition('无法确认历史记录归属。');
        const memberId = subagentWorktreeMemberId(run.id);
        const recordedMemberId = isValidHikooId(run.worktreeMemberId) ? run.worktreeMemberId : memberId;
        path = memberPaths(scope.root, recordedMemberId).worktrees;
        if (run.repoId !== undefined) {
          if (!isValidHikooId(run.repoId)) throw failedPrecondition('仓库标识无效。');
          path = worktreePath(scope.root, recordedMemberId, run.repoId);
        }
        if (run.worktreeMemberId !== undefined && run.worktreeMemberId !== memberId)
          throw failedPrecondition('工作树成员与历史记录不符。');
        if (run.repoId === undefined) {
          if (await hasRepos(path)) throw failedPrecondition('历史记录缺少仓库标识。');
          continue;
        }
        if (await this.disk.hasWorktree(path)) {
          if (run.worktreeMemberId !== memberId) throw failedPrecondition('历史记录缺少工作树成员标识。');
          if (repoRoots.has(await canonicalPath(path))) throw failedPrecondition('工作树路径已登记为工作区仓库根目录。');
          let removalError: unknown;
          try {
            await removeWorkspaceWorktree(this.members.host, scope, memberId, run.repoId);
          } catch (error) { removalError = error; }
          if (await this.disk.hasWorktree(path)) {
            if (removalError !== undefined) {
              this.logger.warn('Could not remove a relay worktree.', { path, message: String(removalError) });
            }
            const dirty = isVortexError(removalError) && Array.isArray(removalError.details?.dirtyWorktrees);
            throw failedPrecondition(dirty ? '工作树有未提交的改动或未跟踪的文件，请先处理。' : '工作树目录仍存在。');
          }
        }
        run.cleanupStatus = 'cleaned';
        run.updatedAt = stamp();
        dirty = true;
      } catch (error) {
        const reason = isVortexError(error) ? error.message : '无法检查工作树目录。';
        blocked.push({ path, reason });
      }
    }
    // An event can identify a leftover but cannot authorize removal without its ledger row.
    const recorded = new Set(state.subagents.map(run => run.id));
    const checked = new Set<string>();
    for (const event of await this.disk.events(state.paths)) {
      if ((event.type !== 'subagent-start' && event.type !== 'subagent-done') || event.mode !== 'worktree' ||
          recorded.has(event.subagentId) || checked.has(event.subagentId) || !isValidHikooId(event.subagentId)) continue;
      checked.add(event.subagentId);
      let path = state.paths.events;
      try {
        path = memberPaths(scope.root, subagentWorktreeMemberId(event.subagentId)).worktrees;
        if (await hasRepos(path)) blocked.push({ path, reason: '缺少工作树归属账本' });
      } catch {
        blocked.push({ path, reason: '无法检查工作树目录。' });
      }
    }
    if (blocked.length) {
      if (dirty) {
        await this.disk.saveSubagents(state);
        this.changed(scope);
      }
      const message = ['历史工作树未能清理，请前往「工作区」处理。', ...blocked.map(({ path, reason }) => path + ' · ' + reason)].join('\n');
      throw failedPrecondition(message, { code: 'RELAY_WORKTREE_CLEANUP_FAILED', paths: [...new Set(blocked.map(row => row.path))] });
    }
  }

  send(p: RelayInput<'send'>, external: RelayExternalDispatch): Promise<RelayUserSubmission>;
  send(p: RelayInput<'send'>): Promise<RelayUserSubmission | Awaited<ReturnType<RelayService['runPrivateCommand']>>>;
  async send(p: RelayInput<'send'>, external?: RelayExternalDispatch) {
    const scope = await this.scope(p), { root } = scope, key = threadKey(scope);
    const commandMode = external ? 'text' : p.commandMode;
    const command = privateSendCommand(p.text ?? '', commandMode);
    const submission = await this.disk.withThread(scope, async () => {
      external?.signal.throwIfAborted();
      this.members.store.requireGroupAvailable(scope.workspaceId);
      if ((await this.members.store.location(scope.workspaceId)).workspace.archived) throw failedPrecondition('请先恢复已归档的工作区。');
      this.requireNoCommand(key);
      const state = await this.disk.load(scope), { meta } = state;
      if (this.disposed || meta.status === 'archived' || this.takeovers.has(key) ||
          this.archiving.has(key) || await this.isThreadArchived?.(scope))
        throw failedPrecondition('当前接力线程无法开始新回合。');
      if (this.activeTurns.get(key)?.stopping) throw busy('接力正在停止当前回合，请稍后重试。');
      if (command && (meta.status !== 'idle' || this.activeTurns.has(key) || meta.queuedUserSeqs?.length))
        throw busy('请先结束当前接力回合。');
      const ref = p.identityRef ?? meta.currentIdentityRef;
      if (!ref) throw failedPrecondition('请先为接力选择一个身份。');
      const { capabilities } = await this.requireInteractiveBinding(ref);
      this.members.store.requireGroupAvailable(scope.workspaceId);
      const turnId = randomUUID();
      if (command) {
        if (command.name === 'handoff') this.members.privateCommands.select(command, 'relay',
          { mode: p.commandMode, quotes: p.quotes, attachments: p.attachments });
        let complete!: () => void;
        const settled = new Promise<void>(resolve => { complete = resolve; });
        this.commandThreads.set(key, { id: turnId, settled, ...(command.name === 'handoff' && { cancellation: new AbortController() }) });
        return { command, meta, ref, turnId, complete };
      }
      const override = validateIdentityOverride(meta.identityOverrides?.[identityKey(ref)], p, capabilities);
      const { quotes } = p;
      const attachments = await bindChatImages(this.members.host, { root, parent: state.paths.dir }, p.attachments);
      this.members.store.requireGroupAvailable(scope.workspaceId);
      const { text, ...flags } = chatBody(p.text, quotes, attachments?.length);
      const { permissionMode, workspaceIsolation } = external ?? {};
      const policy = (permissionMode !== undefined && permissionMode !== relayPermissionMode(meta)) ||
        (workspaceIsolation !== undefined && workspaceIsolation !== meta.workspaceIsolation)
        ? { permissionMode, workspaceIsolation } : undefined;
      if (policy && (relayHasActiveWork(meta) || this.activeTurns.has(key)))
        throw busy('请先结束当前接力回合。');
      const user = await this.disk.append(state, {
        type: 'user', messageId: turnId, text, targetIdentityRef: ref, ...flags, ...(quotes && { quotes }), ...(attachments && { attachments }),
        ...(external && { externalSource: external.source }),
        queued: { ...(override && { override }), ...(commandMode === 'text' && { literalText: true }) },
      }, undefined, { signal: external?.signal, policy });
      const held = policy && this.sessions.get(key);
      if (held) await this.closeForSwitch(key, held);
      const started = await this.startQueuedTurn(scope, state, user).catch(error => this.log(error));
      if (started !== turnId) this.changed(scope);
      return { accepted: true as const, turnId, meta: state.meta, userEvent: user, ...(started !== turnId && { queued: true as const }) };
    });
    if (!submission.command) return submission;
    try {
      return await this.runPrivateCommand(scope, submission.meta, submission.ref, submission.turnId, submission.command, p);
    } finally {
      if (this.commandThreads.get(key)?.id === submission.turnId) this.commandThreads.delete(key);
      submission.complete();
      if (!this.disposed) this.changed(scope);
    }
  }

  private async startQueuedTurn(scope: RelayScope, state: RelayThreadState, submitted?: RelayEvent) {
    const { meta } = state, key = threadKey(scope);
    const [seq, ...remaining] = meta.queuedUserSeqs ?? [];
    const blocked = () => this.disposed || this.archiving.has(key) ||
      this.members.store.isArchiving(scope.workspaceId) || this.members.store.isDeleting(scope.workspaceId);
    if (seq === undefined || blocked() || meta.status !== 'idle' || this.activeTurns.has(key) ||
        this.commandThreads.has(key) || this.takeovers.has(key)) return;
    if ((await this.members.store.location(scope.workspaceId)).workspace.archived || await this.isThreadArchived?.(scope)) return;
    const user = submitted?.seq === seq ? submitted : await this.disk.eventAt(state.paths, seq);
    if (user?.type !== 'user' || !user.messageId || !user.targetIdentityRef || !user.queued)
      throw failedPrecondition('接力队列无法读回对应的用户消息。');
    if (blocked()) return;
    const { messageId: id, targetIdentityRef: ref, ts: startedAt, queued, text, quotes, xQuoteOnly, attachments } = user;
    const nextMeta = { ...meta, status: 'active' as const, activeTurnId: id, currentIdentityRef: ref,
      ...(meta.identityOverrides && { identityOverrides: { ...meta.identityOverrides } }) };
    if (remaining.length) nextMeta.queuedUserSeqs = remaining;
    else delete nextMeta.queuedUserSeqs;
    setIdentityOverride(nextMeta, identityKey(ref), queued.override);
    const { root, workspaceId, threadId } = scope;
    const turn: Turn = { root, workspaceId, threadId, id, meta: nextMeta, ref, previousSeq: meta.lastSeq, anchorSeq: seq,
      text: composePromptWithQuotes(queued.literalText ? plainCommandText(text) : text, quotes, xQuoteOnly), attachments, startedAt };
    await this.disk.saveMeta({ ...state, meta: nextMeta });
    if (blocked()) {
      await this.disk.saveMeta(state);
      return;
    }
    state.meta = nextMeta;
    this.activeTurns.set(key, turn);
    void this.execute(turn).catch(error => this.log(error));
    this.changed(scope);
    return id;
  }

  private async cancelQueuedTurns(state: RelayThreadState, reason?: 'restart') {
    for (const seq of state.meta.queuedUserSeqs ?? [])
      await this.disk.append(state, { type: 'error', cancelledUserSeq: seq, code: USER_QUEUE_CANCELLED, message: reason === 'restart'
        ? '接力工作台重启，当前工作区或线程无法续接，排队中的消息已中断。' : '已取消排队中的接力消息。' });
  }

  async promoteQueued(p: RelayInput<'promoteQueued'>) {
    const scope = await this.scope(p), key = threadKey(scope);
    const active = await this.disk.withThread(scope, async () => {
      this.requireNoCommand(key);
      if (this.takeovers.has(key)) throw busy('请先退出接力 TUI。');
      const state = await this.disk.load(scope), { meta } = state;
      const queue = meta.queuedUserSeqs;
      if (!queue?.includes(p.seq)) throw conflict('这条消息已发送或已撤回，请刷新排队状态。');
      const turn = this.activeTurns.get(key);
      if (turn?.stopping || turn?.finishing) throw busy('接力正在结束当前回合。');
      meta.queuedUserSeqs = [p.seq, ...queue.filter(seq => seq !== p.seq)];
      await this.disk.saveMeta(state);
      this.changed(scope);
      if (!turn) await this.startQueuedTurn(scope, state);
      else {
        turn.stopping = true;
        turn.drainQueueOnStop = true;
      }
      return turn;
    });
    if (active) {
      if (active.session) await this.members.call('harness.interrupt', { sessionId: active.session.id }).catch(error => this.log(error));
      await this.stopTurn(active);
    }
    return { promoted: true };
  }

  async cancelQueued(p: RelayInput<'cancelQueued'>) {
    const scope = await this.scope(p);
    return this.disk.withThread(scope, async () => {
      const state = await this.disk.load(scope);
      if (!state.meta.queuedUserSeqs?.includes(p.seq)) throw conflict('这条消息已发送或已撤回，请刷新排队状态。');
      const userEvent = await this.disk.eventAt(state.paths, p.seq);
      if (userEvent?.type !== 'user') throw failedPrecondition('接力队列无法读回对应的用户消息。');
      await this.disk.append(state, { type: 'error', code: USER_QUEUE_CANCELLED, message: '已撤回排队中的消息。', cancelledUserSeq: p.seq });
      this.changed(scope);
      return { userEvent };
    });
  }

  private requireNoCommand(key: string) {
    if (this.commandThreads.has(key)) throw busy('接力线程正在执行私聊命令。');
  }

  private async runPrivateCommand(scope: RelayScope, meta: RelayThreadMeta, ref: CoreIdentityRef,
    id: string, command: NonNullable<ReturnType<typeof privateSendCommand>>, p: RelayInput<'send'>) {
    const key = threadKey(scope), identityId = identityKey(ref);
    const input = { mode: p.commandMode, quotes: p.quotes, attachments: p.attachments };
    const commands = this.members.privateCommands;
    if (command.name === 'handoff') return this.handoff(scope, meta, ref, this.commandThreads.get(key)!, p, command.args);
    const { identity, adapters, capabilities } = await this.requireInteractiveBinding(ref);
    const held = this.sessions.get(key), participant = meta.participantSessions[identityId];
    const live = held?.identityKey === identityId && held.session.recordId === participant?.recordId ? held.session : undefined;
    const status = live && await this.members.call<HarnessSessionStatus>('harness.status', { sessionId: live.id });
    const snapshot = await commands.snapshot(identity.targetId, scope.root, status, resolveSessionRoute(identity).mode === 'native', adapters);
    let policy = commands.select(command, 'relay', input, snapshot);
    if (!meta.currentIdentityRef || identityKey(meta.currentIdentityRef) !== identityId || !participant?.nativeSessionId || participant.resumeBlocked ||
        participant.lastSyncedSeq < meta.lastSeq)
      throw failedPrecondition('请先让当前执笔身份续接并完成一个正常回合。', { code: 'COMMAND_RELAY_REUSE_REQUIRED' });
    const receipt = { id, ts: stamp(), kind: 'native' as const, command: '/' + command.name, identityRef: ref, targetId: participant.targetId };
    let temporary: RelaySession | undefined;
    try {
      if (!live && held) await this.closeForSwitch(key, held);
      this.requireRunning();
      const session = live ?? (temporary = await this.members.call<RelaySession>('sessions.resume', {
        recordId: participant.recordId,
        permissionMode: relayPermissionMode(meta), ...relaySandbox(meta),
      }));
      const liveStatus = await commands.idle(session.id, status);
      if (session.recordId !== participant.recordId || liveStatus.nativeSessionId !== participant.nativeSessionId)
        throw failedPrecondition('当前原生会话与接力记录不一致。', { code: 'COMMAND_RELAY_REUSE_REQUIRED' });
      this.requireRunning();
      this.commandThreads.get(key)!.status = liveStatus;
      if (temporary) {
        policy = commands.select(command, 'relay', input, await commands.withStatus(snapshot, scope.root, liveStatus));
        this.requireRunning();
        const { appliedOverride } = participant;
        this.hold(scope, { identityKey: identityId, identityRef: ref, displayName: identity.name,
          model: appliedOverride?.model ?? identity.model, session, ...(appliedOverride && { appliedOverride }) });
        temporary = undefined;
      }
      const override = updateIdentityOverride(meta, ref, p, capabilities) ? meta.identityOverrides?.[identityId] ?? null : undefined;
      const commandResult = await commands.run(session, command, policy);
      const { text, notice, recordId, metrics } = commandResult;
      const updatePressure = command.name === 'compact' || metrics?.contextPercent !== undefined;
      const committed = await this.recordCommand(scope, meta.lastSeq, { ...receipt, status: 'ok', text, notice, recordId },
        updatePressure ? { ...participant, lastContextPercent: metrics?.contextPercent } : undefined, override);
      return { accepted: true, turnId: id, meta: committed, commandResult };
    } catch (error) {
      await this.commandFailed(scope, meta.lastSeq, { ...receipt, recordId: participant.recordId }, error);
      throw error;
    } finally {
      if (temporary) void this.retireSession(temporary.id);
    }
  }

  private async handoff(scope: RelayScope, meta: RelayThreadMeta, ref: CoreIdentityRef, command: RelayCommand, patch: OverridePatch, focus?: string) {
    const key = threadKey(scope), identityId = identityKey(ref), { id } = command;
    const signal = command.cancellation!.signal;
    const stopped = () => ({ accepted: false, turnId: id, meta });
    if (signal.aborted) return stopped();
    const cancelled = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
    const previous = meta.participantSessions[identityId];
    const receipt: Omit<RelayCommandReceipt, 'status'> = { id, ts: stamp(), kind: 'handoff', command: '/handoff', identityRef: ref, targetId: previous?.targetId };
    let opening: Promise<RelaySession> | undefined, committed = false;
    try {
      if (!meta.lastSeq) throw failedPrecondition('当前接力线程尚无历史对话可供交接。');
      const binding = await Promise.race([this.requireInteractiveBinding(ref), cancelled]);
      if (!binding || signal.aborted) return stopped();
      const { items, identity, capabilities } = binding;
      receipt.targetId = identity.targetId;
      const staged = await this.disk.withThread(scope, async () => {
        const { state } = await this.commandState(scope, id, meta.lastSeq);
        if (signal.aborted) return;
        if (updateIdentityOverride(state.meta, ref, patch, capabilities)) {
          state.meta.updatedAt = stamp();
          await this.disk.saveMeta(state);
        }
        return state;
      });
      if (!staged || signal.aborted) return stopped();
      meta = staged.meta;
      const desired = supportedOverride(meta.identityOverrides?.[identityId], capabilities);
      const held = this.sessions.get(key), heldParticipant = held && meta.participantSessions[held.identityKey];
      const source = heldParticipant && heldParticipant.recordId === held?.session.recordId && heldParticipant.lastSyncedSeq === meta.lastSeq
        ? heldParticipant : Object.values(meta.participantSessions).find(row => row.nativeSessionId && row.lastSyncedSeq === meta.lastSeq);
      const from = source && items.find(item => identityKey(item.ref) === identityKey(source.identityRef));
      command.summarizingFrom = from?.name ?? identity.name;
      this.changed(scope);
      const { paths } = staged;
      const area = { root: scope.root, parent: paths.dir }, events = await this.disk.events(paths);
      if (signal.aborted) return stopped();
      const permissionMode = relayPermissionMode(meta);
      const modelSummary = source && await this.handoffSummary(scope, source, permissionMode, signal, from, focus, meta.workspaceIsolation);
      if (signal.aborted) return stopped();
      const summary = (modelSummary ?? (await buildRelayContext(area, events, {
        previousSeq: meta.lastSeq, checkpoint: meta.checkpoint, maxChars: 3_500,
      })).replace(/^(?:\[前文摘要\]\n)+/, '').trim()) || '目前没有可用的对话内容。';
      const checkpoint: RelayCheckpoint = { throughSeq: meta.lastSeq + 1, summary, source: 'handoff', createdAt: stamp() };
      const header = '[Hikoo 接力交接] 请吸收背景并等待用户下一条消息。' +
        (focus ? '\n用户指定的重点：' + focus.slice(0, 800) : '');
      const context = await buildRelayContext(area, events, { previousSeq: meta.lastSeq, checkpoint,
        maxChars: RELAY_HANDOFF_SEED_MAX_CHARS - header.length - 2 });
      const current = this.sessions.get(key);
      if (signal.aborted) return stopped();
      if (current && (current.identityKey !== identityId || !sameOverride(current.appliedOverride, desired)))
        await Promise.race([this.closeForSwitch(key, current), cancelled]);
      if (signal.aborted) return stopped();
      this.requireRunning();
      const previousRecordId = previous?.recordId ?? source?.recordId;
      const options = await Promise.race([this.openOptions(scope, identity, meta, desired), cancelled]);
      if (!options || signal.aborted) return stopped();
      opening = this.members.call<RelaySession>('sessions.open', {
        ...ref, ...options, handoff: { prompt: header + '\n\n' + context },
        ...(previousRecordId && { predecessorRecordId: previousRecordId }),
      });
      const session = await Promise.race([opening, cancelled]);
      if (!session || signal.aborted) return stopped();
      const status = session.status?.metrics ? session.status : await Promise.race([
        this.members.call<HarnessSessionStatus>('harness.status', { sessionId: session.id }).catch(() => undefined), cancelled,
      ]);
      if (signal.aborted) return stopped();
      const nativeSessionId = session.nativeSessionId ?? status?.nativeSessionId;
      if (!nativeSessionId) throw failedPrecondition('新接力会话没有返回原生记录。');
      const participant: RelayParticipantSession = { identityRef: ref, recordId: session.recordId, nativeSessionId,
        targetId: session.targetId, sessionId: session.id, lastSyncedSeq: checkpoint.throughSeq,
        ...(desired && { appliedOverride: desired }),
        lastContextPercent: status?.metrics?.contextPercent, updatedAt: checkpoint.createdAt };
      const saved = await this.disk.withThread(scope, async () => {
        const { state } = await this.commandState(scope, id, meta.lastSeq);
        if (signal.aborted) return;
        delete command.cancellation;
        state.meta.checkpoint = checkpoint;
        state.meta.currentIdentityRef = ref;
        state.meta.participantSessions[identityId] = participant;
        state.meta.lastCommandReceipt = { ...receipt, status: 'ok', recordId: session.recordId, previousRecordId };
        await this.disk.append(state, { type: 'handoff', source: 'handoff', throughSeq: checkpoint.throughSeq,
          summary, focus, fromIdentityRef: source?.identityRef ?? meta.currentIdentityRef, fromDisplayName: from?.name,
          toIdentityRef: ref, toDisplayName: identity.name }, checkpoint.createdAt);
        const old = this.sessions.get(key);
        if (old) this.retireHeld(key, old, 'session_switched');
        this.hold(scope, { identityKey: identityId, identityRef: ref, displayName: identity.name,
          model: desired?.model ?? identity.model, session, ...(desired && { appliedOverride: desired }) });
        committed = true;
        return state.meta;
      });
      if (!saved) return stopped();
      const commandResult: PrivateCommandResult = { kind: 'handoff', command: '/handoff', recordId: session.recordId,
        previousRecordId, metrics: status?.metrics };
      return { accepted: true, turnId: id, meta: saved, commandResult };
    } catch (error) {
      if (signal.aborted) return stopped();
      await this.commandFailed(scope, meta.lastSeq, { ...receipt, recordId: previous?.recordId }, error);
      if (signal.aborted) return stopped();
      throw error;
    } finally {
      if (!committed && opening) void opening.then(session => this.retireSession(session.id), () => undefined);
    }
  }

  private async handoffSummary(scope: RelayScope, source: RelayParticipantSession, permissionMode: ExecutionPermissionMode,
    signal: AbortSignal, identity?: CoreIdentityItem, focus?: string, workspaceIsolation?: boolean) {
    const key = threadKey(scope);
    const held = this.sessions.get(key), live = held?.session.recordId === source.recordId ? held.session : undefined;
    const stopped = () => signal.aborted || this.disposed;
    if (source.resumeBlocked || !await this.canSummarize(source, identity, live)) return;
    if (!await this.setSummaryResumeBlocked(scope, source, true, stopped) || stopped()) return;
    const timeoutMs = 30_000, deadline = Date.now() + timeoutMs, waiting = new AbortController();
    const cancellations = new Set<() => void>();
    const cancel = () => {
      waiting.abort();
      for (const abort of cancellations) abort();
      if (live && held) this.retireHeld(key, held, 'session_switched', true);
    };
    let temporary: RelaySession | undefined, summary: string | undefined;
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (stopped()) return;
      if (!live) {
        temporary = await Promise.race([
          this.members.call<RelaySession>('sessions.resume', {
            recordId: source.recordId, permissionMode, ...relaySandbox({ workspaceId: scope.workspaceId, workspaceIsolation }),
          }).then(session => {
            if (!waiting.signal.aborted && !this.disposed) return session;
            void this.retireSession(session.id);
          }),
          delay(timeoutMs, undefined, { signal: waiting.signal, ref: false }),
        ]);
      }
      const session = live ?? temporary;
      if (session?.recordId === source.recordId && !stopped() && Date.now() < deadline)
        summary = await this.requestSummary(session, deadline - Date.now(), focus, cancellations);
      if (summary && !stopped()) await this.setSummaryResumeBlocked(scope, source, false, stopped);
      return summary;
    } catch {
      return undefined;
    } finally {
      waiting.abort();
      signal.removeEventListener('abort', cancel);
      if (temporary) void this.retireSession(temporary.id, !summary);
      if (live && !summary) this.retireHeld(key, held!, 'session_switched', true);
    }
  }

  private requireRunning() {
    if (this.disposed) throw failedPrecondition('接力工作台已停止。');
  }

  private async commandState(scope: RelayScope, id: string, expectedSeq: number) {
    const state = await this.disk.load(scope), command = this.commandThreads.get(threadKey(scope));
    this.requireRunning();
    if (command?.id !== id || state.meta.lastSeq !== expectedSeq)
      throw failedPrecondition('接力记录已更新，请重试。');
    return { state, command };
  }

  private recordCommand(scope: RelayScope, expectedSeq: number, receipt: RelayCommandReceipt, participant?: RelayParticipantSession,
    override?: RelayIdentityOverride | null) {
    return this.disk.withThread(scope, async () => {
      const { state, command } = await this.commandState(scope, receipt.id, expectedSeq);
      if (command.cancellation?.signal.aborted) return state.meta;
      delete command.cancellation;
      const key = identityKey(receipt.identityRef);
      if (participant) state.meta.participantSessions[key] = participant;
      if (override !== undefined) {
        setIdentityOverride(state.meta, key, override ?? undefined);
        state.meta.updatedAt = stamp();
      }
      state.meta.lastCommandReceipt = receipt;
      await this.disk.saveMeta(state);
      return state.meta;
    });
  }

  private async commandFailed(scope: RelayScope, expectedSeq: number, receipt: Omit<RelayCommandReceipt, 'status'>, error: unknown) {
    if (!this.disposed) await this.recordCommand(scope, expectedSeq, { ...receipt, status: 'error',
      notice: error instanceof Error ? error.message : '接力命令未完成。' }).catch(writeError => this.log(writeError));
  }

  async enterTui(p: RelayInput<'enterTui'>) {
    const scope = await this.scope(p), key = threadKey(scope);
    const { entering } = await this.disk.withThread(scope, async () => {
      this.requireNoCommand(key);
      const { meta } = await this.disk.load(scope);
      const ref = p.identityRef ?? meta.currentIdentityRef;
      if (this.takeovers.has(key)) throw busy('接力线程正在切换 TUI。');
      if (meta.status === 'archived' || this.archiving.has(key) || await this.isThreadArchived?.(scope) ||
          !ref || !meta.currentIdentityRef || identityKey(ref) !== identityKey(meta.currentIdentityRef))
        throw failedPrecondition('请先选择当前接力身份。');
      const participant = meta.participantSessions[identityKey(ref)];
      if (!participant?.nativeSessionId || participant.resumeBlocked) throw failedPrecondition('请先完成一个接力回合。');
      const { identity, capabilities } = await this.requireInteractiveBinding(ref);
      const running = this.activeTurns.has(key);
      let held = this.sessions.get(key);
      if (!running && held && held.session.recordId !== participant.recordId) throw busy('接力身份会话正在切换。');
      if (!running && !held && supportsTuiLaunch(capabilities) && !supportsTuiResume(capabilities)) {
        const session = await this.members.call<RelaySession>('sessions.resume', {
          recordId: participant.recordId, permissionMode: relayPermissionMode(meta), ...relaySandbox(meta),
        });
        held = { identityKey: identityKey(ref), identityRef: ref, displayName: identity.name,
          model: participant.appliedOverride?.model ?? identity.model, appliedOverride: participant.appliedOverride, session };
        this.hold(scope, held);
      }
      const history = this.histories.get(key) ?? new TuiHistory(this.members.host, this.logger);
      this.histories.set(key, history);
      this.takeovers.set(key, { scope, participant, title: meta.title, permissionMode: relayPermissionMode(meta), workspaceIsolation: meta.workspaceIsolation, held, history });
      return { entering: this.tui.enterTui(key, { interruptIfRunning: p.interruptIfRunning }) };
    });
    const { terminalId, mode } = await entering;
    return { terminalId, mode };
  }

  async exitTui(p: RelayInput<'exitTui'>) {
    const scope = await this.scope(p);
    await this.disk.load(scope);
    await this.tui.exitTui(threadKey(scope));
    return { exited: true };
  }

  onTerminalExit({ terminalId, meta: { workspaceId, relayThreadId } }: TerminalTuiExitedEvent) {
    if (workspaceId && relayThreadId) return this.tui.onTerminalExit(terminalId, threadKey({ workspaceId, threadId: relayThreadId }));
  }

  async openDesktop(p: RelayInput<'openDesktop'>) {
    const scope = await this.scope(p), { meta } = await this.disk.load(scope);
    const ref = p.identityRef ?? meta.currentIdentityRef;
    if (!ref) throw failedPrecondition('请先选择接力身份。');
    return this.members.host.callCapability('hikoo.core', 'locations.openDesktop', { ...ref, cwd: scope.root });
  }

  private async identities({ includeSystemPrompt = false } = {}) {
    return (await this.members.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list',
      { includeDefault: true, includeSystemPrompt }, { pluginId: 'vortex.core' })).identities;
  }
  private identity(items: CoreIdentityItem[], ref: CoreIdentityRef) {
    const item = items.find(item => identityKey(item.ref) === identityKey(ref));
    if (!item) throw notFound('未找到接力身份。');
    return item;
  }

  private async resolveBinding(ref: CoreIdentityRef) {
    const [items, adapters] = await Promise.all([this.identities({ includeSystemPrompt: true }), this.members.adapters()]);
    const identity = this.identity(items, ref);
    const capabilities = adapters.find(adapter => adapter.targetId === identity.targetId)?.capabilities;
    return { items, identity, adapters, capabilities };
  }

  private async requireInteractiveBinding(ref: CoreIdentityRef) {
    const binding = await this.resolveBinding(ref);
    await this.members.requireInteractiveHarness(binding.identity.targetId, binding.adapters);
    return binding;
  }

  private async openOptions(scope: RelayScope, identity: CoreIdentityItem, meta: RelayThreadMeta, desired?: RelayIdentityOverride) {
    const caps = await this.members.adapterCapabilities(identity.targetId);
    const mounted = caps?.mcp !== false || identity.targetId === 'antigravity';
    return { cwd: scope.root, relayThreadId: scope.threadId, permissionMode: relayPermissionMode(meta), ...relaySandbox(meta),
      ...(mounted && { hostMcp: [{ name: HOST_MCP_BY_SCOPE.relay }] }),
      extra: { title: meta.title, systemPrompt: buildRelaySystemPrompt(identity, mounted), ...desired },
    };
  }

  private async canSummarize(source: RelayParticipantSession, identity?: CoreIdentityItem, session?: RelaySession) {
    const quota = this.quota;
    if (!quota) return true;
    const quotaScope = session?.quotaScope ?? quotaScopeForRoute(resolveSessionRoute(identity), identity?.harnessId ?? source.identityRef.harness);
    const targetId = session?.targetId ?? source.targetId;
    const model = session?.status?.metrics?.model ?? source.appliedOverride?.model ?? identity?.model;
    const scope = liveQuotaScope({ ...session, quotaScope, targetId }, quota.bucketedTargets(), model);
    if (!scope) return true;
    const buckets = scope.scope === 'gateway' ? undefined : await quota.resolveModelBuckets(targetId, model);
    return !quota.isScopeExhaustedForBuckets(scope, buckets);
  }

  private requestSummary(session: RelaySession, timeoutMs: number, focus?: string, cancellations?: Set<() => void>) {
    return privateHandoffSummary(this.members, session.id, focus, { timeoutMs, cancellations,
      prompt: RELAY_SUMMARY_PROMPT, modelOnly: true }).catch(() => undefined);
  }

  private setSummaryResumeBlocked(scope: RelayScope, source: RelayParticipantSession, blocked: boolean, stopped: () => boolean) {
    return this.disk.withThread(scope, async () => {
      const state = await this.disk.load(scope);
      const participant = state.meta.participantSessions[identityKey(source.identityRef)];
      if (stopped() || participant?.recordId !== source.recordId || (participant.resumeBlocked === true) === blocked) return false;
      if (blocked) participant.resumeBlocked = true;
      else delete participant.resumeBlocked;
      await this.disk.saveMeta(state);
      return true;
    }).catch(error => {
      this.log(error);
      return false;
    });
  }

  private async autoCheckpoint(turn: Turn, outgoing: HeldSession, source: RelayParticipantSession, throughSeq: number) {
    const stopped = () => Boolean(turn.stopping || this.disposed);
    if (!await this.setSummaryResumeBlocked(turn, source, true, stopped) || stopped()) return;
    const key = threadKey(turn), cancellations = new Set<() => void>(), deadline = Date.now() + this.autoCheckpointTimeoutMs;
    turn.summarizingFrom = outgoing.displayName ?? outgoing.identityKey;
    turn.abortSummary = () => {
      for (const cancel of cancellations) cancel();
      this.retireHeld(key, outgoing, 'session_switched', true);
    };
    this.changed(turn);
    let summary: string | undefined;
    try {
      if (!stopped()) summary = await this.requestSummary(outgoing.session, Math.max(0, deadline - Date.now()), undefined, cancellations);
      if (summary && !stopped()) await this.setSummaryResumeBlocked(turn, source, false, stopped);
    } finally {
      delete turn.summarizingFrom;
      delete turn.abortSummary;
      const closing = this.retireHeld(key, outgoing, 'session_switched', !summary);
      this.changed(turn);
      const remaining = deadline - Date.now();
      if (closing && summary && !stopped() && remaining > 0)
        await Promise.race([closing, delay(Math.min(3_000, remaining), undefined, { ref: false })]);
    }
    if (summary && !stopped()) return { throughSeq, summary, source: 'auto-switch' as const, createdAt: stamp() };
  }

  private async open(turn: Turn) {
    const { items, identity, capabilities } = await this.requireInteractiveBinding(turn.ref);
    if (turn.stopping) return;
    turn.identity = identity;
    const key = threadKey(turn), identityId = identityKey(turn.ref), held = this.sessions.get(key);
    const { previousSeq, meta: { checkpoint, participantSessions } } = turn;
    const participant = participantSessions[identityId], outgoing = held && participantSessions[held.identityKey];
    const desired = supportedOverride(turn.meta.identityOverrides?.[identityId], capabilities);
    const overrideChanged = (participant && !sameOverride(participant.appliedOverride, desired)) ||
      (held?.identityKey === identityId && !sameOverride(held.appliedOverride, desired));
    const { paths } = await this.disk.load(turn);
    const events = await this.disk.events(paths);
    const pendingUserSeqs = new Set([turn.anchorSeq, ...turn.meta.queuedUserSeqs ?? []]);
    const history = relayContextHistory(events, previousSeq, pendingUserSeqs);
    const lastSyncedUserSeq = history.reduce((highest, event) => event.type === 'user' ? Math.max(highest, event.seq) : highest,
      Math.max(turn.anchorSeq, participant?.lastSyncedUserSeq ?? 0));
    let coveredSeq: number | undefined;
    if (held && held.identityKey !== identityId && outgoing?.recordId === held.session.recordId) {
      const userCursor = outgoing.lastSyncedUserSeq ?? outgoing.lastSyncedSeq;
      const unsynced = new Set([...outgoing.unsyncedUserSeqs ?? [], ...pendingUserSeqs]);
      const unseen = events.find(event => event.type === 'user' && (event.seq > userCursor || unsynced.has(event.seq)));
      coveredSeq = Math.min(outgoing.lastSyncedSeq, unseen ? unseen.seq - 1 : Infinity);
    }
    if (turn.stopping) return;
    const route = { events, previousSeq, pendingUserSeqs, participant, checkpoint, coveredSeq, overrideChanged };
    let plan = planRelaySync(route);
    let session: RelaySession | undefined, nextCheckpoint: RelayCheckpoint | undefined;
    try {
      if ((plan.syncMode === 'reuse' || plan.syncMode === 'delta') && participant) {
        if (held?.identityKey === identityId && held.session.recordId === participant.recordId && this.sessions.get(key) === held) {
          session = held.session;
        } else {
          if (held) await this.closeForSwitch(key, held);
          if (turn.stopping) return;
          try {
            session = await this.members.call<RelaySession>('sessions.resume', {
              recordId: participant.recordId,
              permissionMode: relayPermissionMode(turn.meta), ...relaySandbox(turn.meta),
            });
          }
          catch (error) {
            if (!isVortexError(error) || ![error.code, error.details?.code].some(code => typeof code === 'string' && fallbackCodes.has(code))) throw error;
            plan = planRelaySync({ ...route, resumeFailed: true });
          }
        }
      }
      if (!session && !turn.stopping) {
        if ('summarizeThroughSeq' in plan && plan.summarizeThroughSeq !== undefined && held && outgoing && this.sessions.get(key) === held &&
            await this.canSummarize(outgoing, items.find(item => identityKey(item.ref) === held.identityKey), held.session)) {
          nextCheckpoint = await this.autoCheckpoint(turn, held, outgoing, plan.summarizeThroughSeq);
        }
        if (held) await this.closeForSwitch(key, held);
        if (turn.stopping) return;
        const options = await this.openOptions(turn, identity, turn.meta, desired);
        if (turn.stopping) return;
        session = await this.members.call<RelaySession>('sessions.open', { ...turn.ref, ...options });
      }
      if (!session || turn.stopping) return;
      const opened = session, area = { root: turn.root, parent: paths.dir }, { syncMode } = plan;
      const images = await resolveHarnessImages(area, turn.attachments);
      const instruction = turn.text + formatAttachmentPromptBlock(images);
      const syncedDeltaCount = plan.syncMode === 'delta' ? plan.events.length : undefined;
      const body = plan.syncMode === 'reuse' ? '' : plan.syncMode === 'delta'
        ? await buildRelayContext(area, plan.events, { delta: true })
        : await buildRelayContext(area, events, { previousSeq, pendingUserSeqs, checkpoint: nextCheckpoint ?? checkpoint });
      const header = syncedDeltaCount ? '自你上次发言以来的增量上下文（共 ' + syncedDeltaCount + ' 条）' : '工作区多身份接力 · 历史上下文';
      const text = body ? [header, body, '本轮用户指令', instruction].join('\n\n') : instruction;
      await this.disk.withThread(turn, async () => {
        if (turn.stopping || this.activeTurns.get(key) !== turn) return;
        const state = await this.disk.load(turn);
        const prior = events.slice().reverse().find(event => event.seq <= previousSeq &&
          (event.type === 'assistant' || (event.type === 'handoff' && event.toDisplayName)));
        const from = nextCheckpoint ? held?.identityRef :
          prior?.type === 'assistant' ? prior.identityRef : prior?.type === 'handoff' ? prior.toIdentityRef : undefined;
        const name = nextCheckpoint ? held?.displayName :
          prior?.type === 'assistant' ? prior.displayName : prior?.type === 'handoff' ? prior.toDisplayName : undefined;
        if (nextCheckpoint || (from && identityKey(from) !== identityId)) {
          if (nextCheckpoint) state.meta.checkpoint = nextCheckpoint;
          await this.disk.append(state, { type: 'handoff', fromIdentityRef: from, fromDisplayName: name,
            toIdentityRef: turn.ref, toDisplayName: identity.name, syncMode, syncedDeltaCount, anchorSeq: turn.anchorSeq,
            ...(nextCheckpoint && { source: nextCheckpoint.source, throughSeq: nextCheckpoint.throughSeq, summary: nextCheckpoint.summary }),
          }, nextCheckpoint?.createdAt);
        }
        if (turn.stopping) return;
        turn.session = opened;
        turn.appliedOverride = desired;
        turn.context = { text, syncMode, syncedDeltaCount, images, lastSyncedUserSeq };
        this.hold(turn, { session: opened, identityKey: identityId, identityRef: turn.ref, displayName: identity.name,
          model: desired?.model ?? identity.model, ...(desired && { appliedOverride: desired }) });
        this.changed(turn);
      });
    } finally {
      if (session && turn.session !== session && held?.session !== session) {
        if (turn.closeOnArchive) turn.pendingSessionId = session.id;
        else void this.retireSession(session.id);
      }
    }
  }

  private async execute(turn: Turn) {
    try {
      turn.opening = this.open(turn);
      try { await turn.opening; }
      finally { delete turn.opening; }
      if (turn.stopping || !turn.session || !turn.context) return;
      if (this.members.store.isArchiving(turn.workspaceId)) {
        await this.stopTurn(turn, 'session_stopped', true);
        return;
      }
      turn.sent = true;
      turn.delivery = this.members.call<HarnessTurnResult>('harness.send', {
        sessionId: turn.session.id, messageId: turn.id, text: turn.context.text,
        ...(turn.context.images.length && { attachments: turn.context.images }),
      });
      const result = await turn.delivery;
      if (result.complete || !result.accepted || result.error) await this.finish(turn, result);
    } catch (error) { await this.finish(turn, undefined, error); }
  }

  private async finish(turn: Turn, result?: HarnessTurnResult, error?: unknown) {
    const key = threadKey(turn);
    if (this.activeTurns.get(key) !== turn || (turn.stopping && (result || error))) return;
    turn.finishing = true;
    if (!turn.stopping) this.askUser.cancelScope(askScope(turn), 'session_closed');
    return this.disk.withThread(turn, async () => {
      if (this.activeTurns.get(key) !== turn || (turn.stopping && (result || error))) return;
      const state = await this.disk.load(turn), { meta } = state;
      meta.status = 'idle';
      delete meta.activeTurnId;
      const identityId = identityKey(turn.ref);
      if (result?.accepted && result.complete && !result.error && turn.session && turn.identity && turn.context) {
        const { syncMode, syncedDeltaCount, lastSyncedUserSeq } = turn.context, reply = relayReply(result), session = turn.session;
        const { appliedOverride } = turn;
        meta.participantSessions[identityId] = { identityRef: turn.ref, recordId: session.recordId,
          nativeSessionId: result.nativeSessionId ?? session.status?.nativeSessionId ?? session.nativeSessionId ?? null,
          targetId: session.targetId, sessionId: session.id, lastSyncedSeq: meta.lastSeq + 1, lastSyncedUserSeq, updatedAt: stamp(),
          ...(meta.queuedUserSeqs?.length && { unsyncedUserSeqs: [...meta.queuedUserSeqs] }),
          ...(appliedOverride && { appliedOverride }),
          lastContextPercent: result.metrics?.contextPercent ?? (syncMode === 'reuse' || syncMode === 'delta'
            ? meta.participantSessions[identityId]?.lastContextPercent : undefined) };
        await this.disk.append(state, { type: 'assistant', identityRef: turn.ref, displayName: turn.identity.name, targetId: session.targetId,
          ...reply, model: reply.model ?? appliedOverride?.model ?? turn.identity.model, syncMode, syncedDeltaCount, anchorSeq: turn.anchorSeq });
      } else {
        const participant = meta.participantSessions[identityId];
        if (turn.preserveParticipant && participant?.nativeSessionId) {
          participant.unsyncedUserSeqs = [...new Set([
            ...participant.unsyncedUserSeqs ?? [], turn.anchorSeq, ...meta.queuedUserSeqs ?? [],
          ])];
        } else if (turn.sent) delete meta.participantSessions[identityId];
        const held = this.sessions.get(key);
        if (held && held.session === turn.session) {
          this.forgetHeld(key, held);
          void this.retireSession(held.session.id, Boolean(turn.sent && !turn.drainQueueOnStop));
        }
        if (result || error) {
          const errorMessage = error instanceof Error ? error.message : undefined;
          const interrupted = runtimeTurnInterrupted(error ?? result?.error);
          const code = interrupted ? 'TURN_INTERRUPTED' : isVortexError(error) ? String(error.details?.code ?? error.code) : undefined;
          await this.disk.append(state, { type: 'error', identityRef: turn.ref, code, anchorSeq: turn.anchorSeq,
            message: interrupted ? '已中断本轮回复' : result?.error ?? errorMessage ?? '接力回合未完成。' });
        } else {
          meta.updatedAt = stamp();
          await this.disk.saveMeta(state);
        }
      }
      this.activeTurns.delete(key);
      this.changed(turn);
      if (!turn.stopping || turn.drainQueueOnStop) await this.startQueuedTurn(turn, state).catch(error => this.log(error));
    });
  }

  private hold({ workspaceId, threadId }: RelayThreadRef, held: HeldSession) {
    const scope = { workspaceId, threadId };
    this.sessions.set(threadKey(scope), held);
    this.sessionThreads.set(held.session.recordId, scope);
  }

  private cancelHeldQuestions(held: HeldSession, reason: AskUserCancelReason) {
    const scope = this.sessionThreads.get(held.session.recordId);
    if (scope) this.askUser.cancelScope(askScope(scope), reason);
  }

  private forgetHeld(key: string, held: HeldSession) {
    this.sessions.delete(key);
    this.sessionThreads.delete(held.session.recordId);
  }

  private async closeHeld(key: string, reason: AskUserCancelReason = 'session_stopped') {
    const held = this.sessions.get(key);
    if (!held) return;
    this.cancelHeldQuestions(held, reason);
    await this.closeSession(held.session.id);
    if (this.sessions.get(key) === held) this.forgetHeld(key, held);
  }

  private retireHeld(key: string, held: HeldSession, reason: AskUserCancelReason = 'session_stopped', interrupt = false) {
    if (this.sessions.get(key) !== held) return;
    this.cancelHeldQuestions(held, reason);
    this.forgetHeld(key, held);
    return this.retireSession(held.session.id, interrupt);
  }

  private async closeForSwitch(key: string, held: HeldSession) {
    const closing = this.retireHeld(key, held, 'session_switched');
    if (closing) await Promise.race([closing, delay(3_000, undefined, { ref: false })]);
  }

  private retireSession(sessionId: string, interrupt = false) {
    this.live.clear(sessionId);
    if (interrupt) void this.members.call('harness.interrupt', { sessionId }).catch(() => undefined);
    return this.closeSession(sessionId).catch(error => this.log(error));
  }

  private async closeSession(sessionId: string) {
    try { await this.members.call('harness.closeSession', { sessionId }); }
    catch (error) { if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error; }
    this.live.clear(sessionId);
  }

  private stopTurn(turn: Turn, reason: AskUserCancelReason = 'turn_interrupted', close = false) {
    if (turn.stopInFlight) return turn.stopInFlight;
    const stop = async () => {
      turn.stopping = true;
      if (close) turn.closeOnArchive = true;
      if (reason === 'session_switched') turn.preserveParticipant = true;
      this.askUser.cancelScope(askScope(turn), reason);
      turn.abortSummary?.();
      if (close) {
        await turn.opening?.catch(() => undefined);
        if (turn.pendingSessionId) {
          await this.closeSession(turn.pendingSessionId);
          delete turn.pendingSessionId;
        }
        await this.closeHeld(threadKey(turn), reason);
      }
      await this.finish(turn);
    };
    return turn.stopInFlight = stop().finally(() => { delete turn.stopInFlight; });
  }

  async archiveThreads<T>(items: readonly (RelayThreadRef & { stopActive?: boolean })[], save: () => Promise<T>) {
    const keys = items.map(threadKey);
    if (keys.some(key => this.archiving.has(key))) throw busy('接力线程正在归档。');
    for (const key of keys) this.archiving.add(key);
    let committed = false;
    try {
      for (const item of items) if (!item.stopActive) await this.prepareArchive(item);
      for (const item of items) if (item.stopActive) await this.prepareArchive(item, true);
      const result = await save();
      committed = true;
      return result;
    } finally {
      for (const key of keys) this.archiving.delete(key);
      if (!committed) {
        const resumed = await Promise.allSettled(items.map(async item => {
          const scope = await this.scope(item);
          await this.disk.withThread(scope, async () => this.startQueuedTurn(scope, await this.disk.load(scope)));
        }));
        for (const result of resumed) if (result.status === 'rejected') this.log(result.reason);
      }
    }
  }

  async prepareArchive(ref: RelayThreadRef, stopActive = false) {
    const scope = await this.scope(ref), key = threadKey(scope);
    const { turn, command } = await this.disk.withThread(scope, async () => {
      const state = await this.disk.load(scope);
      const turn = this.activeTurns.get(key), command = this.commandThreads.get(key);
      if (!stopActive && (turn || command || this.takeovers.has(key) || relayHasActiveWork(state.meta)))
        throw failedPrecondition('接力线程仍在运行，请先停止后再归档。', { code: 'RELAY_ACTIVE' });
      if (command && !command.cancellation) throw busy('接力线程正在执行命令，请结束后再归档。');
      await this.cancelQueuedTurns(state);
      return { turn, command };
    });
    if (command) {
      command.cancellation?.abort();
      await command.settled;
    }
    await this.tui.onMemberStop(key);
    if (turn) await this.stopTurn(turn, 'session_stopped', true);
    await this.closeHeld(key);
  }

  async stopWorkspace(workspaceId: string, stopActive = true) {
    const { root } = await this.location(workspaceId);
    // Let submissions already inside their thread queue publish the turn before enumerating.
    for (const threadId of await this.disk.threadIds(root)) {
      await this.disk.withThread({ root, workspaceId, threadId }, async () => undefined);
    }
    const prefix = workspaceId + '/';
    if (!stopActive && ([...this.activeTurns.keys(), ...this.commandThreads.keys()].some(key => key.startsWith(prefix)) ||
        this.tui.listActive().some(({ key }) => key.startsWith(prefix))))
      throw failedPrecondition('工作区仍有活跃的多身份接力，请先停止后再归档。', { code: 'RELAY_ACTIVE' });
    for (const threadId of await this.disk.threadIds(root)) {
      const scope = { root, workspaceId, threadId };
      await this.disk.withThread(scope, async () => this.cancelQueuedTurns(await this.disk.load(scope)));
    }
    for (const [key, command] of this.commandThreads) {
      if (!key.startsWith(prefix)) continue;
      if (!command.cancellation) throw busy('接力线程正在执行命令，请结束后再归档。');
      command.cancellation.abort();
    }
    for (const { key } of this.tui.listActive()) if (key.startsWith(prefix)) await this.tui.onMemberStop(key);
    for (const turn of this.activeTurns.values()) if (turn.workspaceId === workspaceId) await this.stopTurn(turn, 'session_stopped', true);
    for (const key of this.sessions.keys()) if (key.startsWith(prefix)) await this.closeHeld(key);
  }

  async stop(p: RelayInput<'stop'>) {
    const scope = await this.scope(p), key = threadKey(scope);
    const { turn, cancelled } = await this.disk.withThread(scope, async () => {
      const state = await this.disk.load(scope);
      const cancelled = Boolean(state.meta.queuedUserSeqs?.length);
      if (cancelled) {
        await this.cancelQueuedTurns(state);
        this.changed(scope);
      }
      const turn = this.activeTurns.get(key);
      if (turn) turn.stopping = true;
      return { turn, cancelled };
    });
    const command = this.commandThreads.get(key);
    if (turn) await this.stopTurn(turn);
    else if (command?.cancellation) {
      delete command.summarizingFrom;
      command.cancellation.abort();
      return { stopped: true };
    }
    return { stopped: !!turn || cancelled };
  }

  onSessionEvent({ sessionId, event }: { sessionId?: string; event?: HarnessTurnEvent }) {
    if (!sessionId || !event) return;
    if (event.type === 'commands') {
      for (const [key, held] of this.sessions) if (held.session.id === sessionId) {
        const [workspaceId, threadId] = key.split('/');
        void this.members.store.location(workspaceId).then(({ root }) => {
          if (this.disposed || this.sessions.get(key) !== held) return;
          this.members.privateCommands.remember(held.session.targetId, root, event.commands);
          this.changed({ workspaceId, threadId, root });
        }).catch(error => this.log(error));
      }
    }
    if (event.type === 'session-closed') {
      for (const [key, held] of this.sessions) {
        if (held.session.id !== sessionId) continue;
        this.cancelHeldQuestions(held, 'session_closed');
        this.forgetHeld(key, held);
      }
    }
    if (event.type === 'async-reply') {
      for (const [key, held] of this.sessions) {
        if (held.session.id !== sessionId) continue;
        this.recordAsyncReply(key, held, event);
        break;
      }
      return;
    }
    const turn = [...this.activeTurns.values()].find(turn => turn.session?.id === sessionId);
    if (!turn || turn.stopping) return;
    if (event.type === 'session-closed') {
      void this.finish(turn, undefined, new Error(event.reason)).catch(error => this.log(error));
    } else if (event.type === 'turn-completed' && event.result.messageId === turn.id) {
      void Promise.resolve(turn.delivery).catch(() => undefined).then(() => this.finish(turn, event.result)).catch(error => this.log(error));
    } else if (event.type === 'turn-failed' && event.messageId === turn.id) {
      void Promise.resolve(turn.delivery).catch(() => undefined).then(() => this.finish(turn, undefined, new Error(event.error))).catch(error => this.log(error));
    }
  }

  async dispose() {
    this.disposed = true;
    for (const command of this.commandThreads.values()) command.cancellation?.abort();
    await Promise.allSettled(this.tui.listActive().map(({ key }) => this.tui.onMemberStop(key)));
    await Promise.all([...this.activeTurns.values()].map(turn => this.stopTurn(turn).catch(error => this.log(error))));
    await Promise.all([...this.sessions.keys()].map(key => this.closeHeld(key).catch(error => this.log(error))));
  }

  private rememberAsyncReply(dedupKey: string) {
    this.seenAsyncReplies.add(dedupKey);
    if (this.seenAsyncReplies.size > 500) {
      const oldest = this.seenAsyncReplies.values().next().value;
      if (oldest !== undefined) this.seenAsyncReplies.delete(oldest);
    }
  }

  private recordAsyncReply(key: string, held: HeldSession, event: Extract<HarnessTurnEvent, { type: 'async-reply' }>) {
    if (this.disposed || this.activeTurns.has(key) || this.commandThreads.has(key) || this.tui.isInTui(key)) return;
    const replyId = event.replyId.trim();
    const text = event.text.trim();
    if (!replyId || !text) return;
    const dedupKey = `${key}\0${replyId}`;
    if (this.seenAsyncReplies.has(dedupKey)) return;
    this.rememberAsyncReply(dedupKey);
    const sep = key.indexOf('/');
    const workspaceId = key.slice(0, sep), threadId = key.slice(sep + 1);
    let wrote = false;
    void this.scope({ workspaceId, threadId }).then(scope => this.disk.withThread(scope, async () => {
      if (this.disposed || this.sessions.get(key) !== held || this.activeTurns.has(key) || this.commandThreads.has(key) || this.tui.isInTui(key)) {
        this.seenAsyncReplies.delete(dedupKey);
        return;
      }
      const state = await this.disk.load(scope);
      if (state.meta.status !== 'idle') {
        this.seenAsyncReplies.delete(dedupKey);
        return;
      }
      const recent = await this.disk.events(state.paths, 200);
      if (recent.some(row => row.type === 'assistant' && row.asyncReplyId === replyId)) return;
      const participant = state.meta.participantSessions[held.identityKey];
      const identityRef = held.identityRef ?? participant?.identityRef ?? state.meta.currentIdentityRef;
      if (!identityRef) return;
      const displayName = held.displayName
        ?? (await this.identities().catch(() => [])).find(item => identityKey(item.ref) === held.identityKey)?.name
        ?? held.identityKey;
      const model = event.servedModel ?? event.metrics?.model ?? held.model;
      if (participant && participant.recordId === held.session.recordId && participant.lastSyncedSeq === state.meta.lastSeq) {
        participant.lastSyncedSeq = state.meta.lastSeq + 1;
        participant.updatedAt = stamp();
      }
      await this.disk.append(state, {
        type: 'assistant', identityRef, displayName, targetId: held.session.targetId,
        ...(model ? { model } : {}), text, syncMode: 'reuse', asyncReplyId: replyId,
      });
      wrote = true;
      this.changed(scope);
    })).catch(error => {
      if (!wrote) this.seenAsyncReplies.delete(dedupKey);
      this.log(error);
    });
  }

  private log(error: unknown) { this.logger.error('Relay operation failed.', { message: String(error) }); }
}
