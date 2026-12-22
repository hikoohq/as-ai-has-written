import { access, constants, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  failedPrecondition, HISTORIAN_COMING_SOON_CODE, invalidArgument, isHistorianFeatureEnabled, isVortexError, notFound,
  type CoreIdentityRef, type GlobalHistorianConfig, type HistorianFeatureMode,
  type EffectiveHistorianConfig, type HistorianDistillRequest, type HistorianJobSnapshot, type HistorianJobSummary,
  type HistorianSource, type HistorianSourceKind, type IdentitiesListResult, type KnowledgeWriteMode, type PluginLogger,
  type WorkspaceHistorianConfig,
} from '@hikoo-core/ai-law-contracts';
import {
  DEFAULT_GLOBAL_HISTORIAN_CONFIG, globalKnowledgeDir, isMarkdownPath, KnowledgeBase, readCatalog, readEvents, readGroup,
  readKnowledgeEntry, readGlobalHistorianConfigWithDiagnostic, readResource, readUserTagsFile, relayThreadPaths,
  resolveEffectiveHistorianConfig, resolveResourceUserTags, resolveWorkspaceArchived,
  scanKnowledge, workspacePaths, writeGlobalHistorianConfig, writeWorkspaceFile,
  type GlobalHistorianDiagnostic, type KnowledgeFolder, type KnowledgeScope, type KnowledgeWorkspaceTarget, type WorkspaceEntry,
} from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { HistorianJobRunner } from '@hikoo-core/ai-tide-core/knowledge-jobs';
import { callEchoes } from './context.js';
import { RelayStore } from './relay-store.js';
import { cancelledQueueMessages, USER_QUEUE_CANCELLED } from './rules.js';
import { chiefSecretaryRequired } from './secretary-permissions.js';
import type { GroupStore } from './store.js';

const tier = z.enum(['global', 'workspace', 'repo']);
const workspaceId = hikooIdSchema;
const scopeFields = { workspaceId: workspaceId.optional(), repoId: hikooIdSchema.optional() };
const emptyToUndefined = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : value;
const optionalId = z.preprocess(emptyToUndefined, hikooIdSchema.optional());
const optionalText = z.preprocess(emptyToUndefined, z.string().optional());
type Selection = Pick<HistorianDistillRequest, 'identityId' | 'harnessId'>;
const onlyOne = ({ identityId, harnessId }: Selection) => !identityId || !harnessId;
const identityMessage = 'Choose an identity or a Harness, or inherit the default.';
const identityFields = { identityId: optionalId, harnessId: optionalId };
const configFields = {
  enabled: z.boolean().optional(),
  ...identityFields,
  overrideName: optionalText,
  overrideAvatar: optionalText,
  promptOnClose: z.boolean().optional(),
  autoIntervalMinutes: z.number().int().min(0).max(10080).optional(),
  repoDocsRelPath: optionalText,
  defaultInstruction: z.preprocess(emptyToUndefined, z.string().max(400).optional()),
};
const trim = (value: unknown) => typeof value === 'string' ? value.trim() : value;
const optionalOverrideId = z.preprocess(trim, z.union([z.literal(''), hikooIdSchema]).optional());
const optionalOverrideText = z.preprocess(trim, z.string().optional());
const workspaceConfig = z.strictObject({
  ...configFields,
  identityId: optionalOverrideId,
  harnessId: optionalOverrideId,
  overrideName: optionalOverrideText,
  overrideAvatar: optionalOverrideText,
  repoDocsRelPath: optionalOverrideText,
  defaultInstruction: z.preprocess(trim, z.string().max(400).optional()),
}).refine(onlyOne, identityMessage);
const notePath = z.string().refine(isMarkdownPath, 'Expected a relative Markdown path.');
const mode = z.enum(['create', 'overwrite', 'append']).default('create');
const readEntry = z.strictObject({ ...scopeFields, tier, relativePath: notePath });
const job = z.strictObject({ jobId: nonEmptyStringSchema });
const source = z.strictObject({
  id: nonEmptyStringSchema, title: nonEmptyStringSchema, content: nonEmptyStringSchema,
  kind: z.enum(['session', 'group', 'doc']), provider: optionalText, workspaceId: workspaceId.optional(), createdAt: optionalText,
});
const startFields = { ...scopeFields, ...identityFields, instruction: optionalText, topic: optionalText };
const jobsStart = z.strictObject({
  ...startFields, targetTier: tier, maxMessages: z.number().int().nonnegative().optional(), sources: z.array(source).min(1).optional(),
}).refine(onlyOne, identityMessage);
const saveGlobal = z.strictObject({ ...configFields, specVersion: z.literal('1').optional() }).refine(onlyOne, identityMessage);
const saveWorkspace = z.strictObject({ workspaceId, mode: z.enum(['inherit', 'override', 'disabled']), override: workspaceConfig.optional() });
export const historianInputs = {
  saveGlobal,
  saveWorkspace,
  save: z.discriminatedUnion('scope', [
    saveGlobal.safeExtend({ scope: z.literal('global') }),
    saveWorkspace.extend({ scope: z.literal('workspace') }),
  ]),
  listEntries: z.strictObject({ ...scopeFields, tier: tier.optional(), query: optionalText }),
  readEntry,
  saveEntry: readEntry.extend({ content: z.string(), mode }),
  job,
  jobsStart,
  saveDraft: readEntry.extend({ jobId: nonEmptyStringSchema, content: z.string().optional(), mode }),
  echoesList: z.strictObject({
    query: z.string().max(200).optional(), sourceKind: z.enum(['workspace', 'relay', 'standalone', 'native']).optional(),
    workspaceId: workspaceId.optional(), targetId: hikooIdSchema.optional(),
  }),
  enqueueEchoes: z.strictObject({
    ...startFields, targetTier: tier.default('global'), sources: z.array(source).min(1).max(20).optional(),
    sessionLocators: z.array(z.looseObject({ echoKey: nonEmptyStringSchema.max(320) })).min(1).max(20).optional(),
  }).refine(onlyOne, identityMessage)
    .refine(({ sources, sessionLocators }) => Boolean(sources) !== Boolean(sessionLocators), 'Provide either sources or sessionLocators.'),
  run: z.strictObject({ workspaceId, scope: tier.optional(), repoId: hikooIdSchema.optional(), reason: optionalText, note: optionalText,
    maxMessages: z.number().int().nonnegative().optional() }),
};
type StartInput = z.infer<typeof jobsStart>;
type Location = Awaited<ReturnType<GroupStore['location']>>;
type Changed = {
  workspaceId?: string; historianChanged?: true; knowledgeChanged?: true; distillJob?: Omit<HistorianJobSnapshot, 'draft'>;
};

export interface HistorianIdentityChoice {
  id: string; ref: CoreIdentityRef; default?: boolean; name: string; harness: string;
  targetId?: string; avatar?: string; description?: string; model?: string; userTags?: string[];
}
export interface HistorianWorkspaceConfigItem {
  workspaceId: string; name: string; rootPath: string; repos: Array<{ id: string; name?: string; path?: string }>;
  userTags?: string[]; archived?: boolean; hasGroup?: boolean; groupName?: string; groupLifecycle?: 'active' | 'paused' | 'completed';
  override?: WorkspaceHistorianConfig; effective: EffectiveHistorianConfig;
  effectiveIdentityName?: string; missingIdentity: boolean; lastRunAt?: string; running: boolean; rootMissing?: boolean;
}
export interface HistorianConfigStateResponse {
  global: GlobalHistorianConfig; globalDiagnostic?: GlobalHistorianDiagnostic; globalIdentityName?: string;
  globalMissingIdentity: boolean; workspaces: HistorianWorkspaceConfigItem[]; identities: HistorianIdentityChoice[];
}
export interface GroupHistorianGetResponse {
  workspaceId: string; mode: EffectiveHistorianConfig['mode']; enabled: boolean; promptOnClose: boolean;
  effectiveConfig: EffectiveHistorianConfig['config']; identityName?: string; missingIdentity: boolean; running: boolean; lastRunAt?: string;
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const missingWorkspace = (error: unknown) => absent(error) || (isVortexError(error) && error.details?.code === 'WORKSPACE_NOT_FOUND');
const defaultInstruction = '提炼可核对的结论、决策与后续事项，保留必要来源。';
const numberedDoc = /^\d{3,}(?:re\d*)?-.+\.md$/i;

function identityChoice(selection: Selection, choices: readonly HistorianIdentityChoice[]) {
  const { identityId, harnessId } = selection;
  return choices.find(({ ref }) => identityId ? ref.identity === identityId : Boolean(harnessId && ref.harness === harnessId));
}

async function preflightTarget({ root, directory }: KnowledgeFolder) {
  const anchor = await realpath(root);
  if (!(await lstat(root)).isDirectory()) throw invalidArgument('Expected a knowledge root directory without symbolic links.');
  for (let cursor = directory; ; cursor = dirname(cursor)) {
    const stat = await lstat(cursor).catch(error => { if (!absent(error) || cursor === root) throw error; });
    if (!stat) continue;
    const actual = await realpath(cursor);
    if (!stat.isDirectory() || actual !== resolve(anchor, relative(root, cursor)))
      throw invalidArgument('Expected a knowledge directory without symbolic links.');
    await access(actual, constants.W_OK | constants.X_OK);
    return;
  }
}

class WorkspaceKnowledgeBase extends KnowledgeBase {
  override resolveFolder(scope: KnowledgeScope, workspaces: readonly KnowledgeWorkspaceTarget[] = []): KnowledgeFolder {
    const folder = super.resolveFolder(scope, workspaces);
    if (scope.tier === 'global') return folder;
    const workspace = workspaces.find(ws => ws.workspaceId === scope.workspaceId)!;
    const { hikoo } = workspacePaths(workspace.workspaceRoot);
    // T7 may create children of its anchor. Anchoring at the existing .hikoo prevents recreating it after cleanup.
    return folder.directory === hikoo || folder.directory.startsWith(hikoo + sep) ? { ...folder, root: hikoo } : folder;
  }
}

async function collectSources({ root, workspace }: Location, relays: RelayStore, maxMessages = 80): Promise<HistorianSource[]> {
  const { docs, events } = workspacePaths(root);
  const eventDir = dirname(events);
  const messages = maxMessages ? await realpath(eventDir).then(path => {
    if (path !== eventDir) throw invalidArgument('Workspace messages must stay inside their directory.');
    return readEvents(events);
  }).catch(error => { if (absent(error)) return []; throw error; }) : [];
  const group = await readGroup(root);
  const cancelledMessages = cancelledQueueMessages(messages);
  const chat: HistorianSource[] = messages.flatMap(event => event.type === 'message' && !cancelledMessages.has(event.id) && event.text.trim() ? [{
    id: event.id, kind: 'group', workspaceId: workspace.id, createdAt: event.ts, title: workspace.name + ' · ' + event.from,
    content: event.text,
  }] : []);
  const sessions: HistorianSource[] = [];
  if (maxMessages) for (const threadId of await relays.threadIds(root)) {
    const { events: file } = relayThreadPaths(root, threadId);
    const actual = await realpath(file).catch(error => { if (!absent(error)) throw error; });
    if (actual !== file) continue;
    const events = await relays.events(relayThreadPaths(root, threadId), maxMessages);
    const cancelled = new Set(events.flatMap(event =>
      event.type === 'error' && event.code === USER_QUEUE_CANCELLED && event.cancelledUserSeq !== undefined ? [event.cancelledUserSeq] : []));
    for (const event of events) {
      if (event.type === 'user' && cancelled.has(event.seq)) continue;
      const content = event.type === 'subagent-done' ? event.summary : event.type === 'user' || event.type === 'assistant' ? event.text : undefined;
      if (content?.trim()) sessions.push({
        id: threadId + ':' + event.seq, kind: 'session', workspaceId: workspace.id, createdAt: event.ts,
        title: '多身份接力 · ' + threadId, content,
      });
    }
  }
  const folder: KnowledgeFolder = { tier: 'workspace', workspaceId: workspace.id, root, directory: docs };
  const documents = await scanKnowledge(folder, false);
  const notes = documents.filter(entry => numberedDoc.test(entry.relativePath));
  if (!group) notes.push(...documents.filter(entry => !numberedDoc.test(entry.relativePath)).slice(0, Math.max(0, 30 - notes.length)));
  const files = await Promise.all(notes.slice(0, 30).map(async ({ relativePath, sizeBytes, title, excerpt }): Promise<HistorianSource> => {
    const entry = sizeBytes <= 512 * 1024 ? await readKnowledgeEntry(folder, relativePath).catch(error => {
      if (absent(error) || (isVortexError(error) && ['INVALID_ARGUMENT', 'NOT_FOUND'].includes(error.code))) return undefined;
      throw error;
    }) : undefined;
    return { id: relativePath, kind: 'doc', workspaceId: workspace.id, title: entry?.title ?? title, content: entry?.content ?? title + '\n' + excerpt };
  }));
  const recent = maxMessages ? [...chat, ...sessions].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')).slice(-maxMessages) : [];
  const all = [...recent, ...files];
  if (!all.length) throw failedPrecondition(group ? '当前项目组暂无群聊消息或编号文档可提炼。' : '当前工作区暂无可提炼的 Markdown 文档。',
    { code: group ? 'HISTORIAN_NO_GROUP_SOURCES' : 'HISTORIAN_NO_DOCS_SOURCES' });
  return all;
}

type JobOrigin = { root?: string; automatic?: boolean; saving?: boolean; error?: string };
type Schedule = { minutes: number; timer: NodeJS.Timeout };

export class HistorianService {
  private readonly knowledge: KnowledgeBase;
  private readonly runner: HistorianJobRunner;
  private readonly origins = new Map<string, JobOrigin>();
  private readonly lastRun = new Map<string, string>();
  private readonly schedules = new Map<string, Schedule>();
  private readonly ticking = new Set<string>();
  private disposed = false;

  private readonly relays = new RelayStore();

  constructor(private readonly store: GroupStore, private readonly logger: PluginLogger,
    private readonly changed: (event: Changed) => void, private readonly historianMode?: HistorianFeatureMode) {
    this.knowledge = new WorkspaceKnowledgeBase(store.home);
    this.runner = new HistorianJobRunner(store.host, snapshot => this.onJob(snapshot));
  }

  private requireFeatureEnabled() {
    if (!isHistorianFeatureEnabled(this.historianMode))
      throw failedPrecondition('知识库功能即将上线，当前暂未开放。', { code: HISTORIAN_COMING_SOON_CODE });
  }

  private global() { return readGlobalHistorianConfigWithDiagnostic(this.store.home); }

  private async locations(only?: string, workspaceIds?: ReadonlySet<string>) {
    const catalog = await readCatalog(this.store.home, ['workspace']);
    const entries = catalog.resources.filter((row): row is WorkspaceEntry =>
      row.kind === 'workspace' && (!only || row.id === only) && (!workspaceIds || workspaceIds.has(row.id)));
    return Promise.all(entries.map(async entry => ({
      entry, location: await this.store.location(entry.id).catch(error => { if (!missingWorkspace(error)) throw error; return undefined; }),
    })));
  }

  private target({ root, workspace }: Location, global: GlobalHistorianConfig): KnowledgeWorkspaceTarget {
    const { config } = resolveEffectiveHistorianConfig(global, workspace.historian);
    return { workspaceId: workspace.id, workspaceRoot: root, repos: workspace.repos, repoDocsRelPath: config.repoDocsRelPath };
  }

  private async identities(): Promise<HistorianIdentityChoice[]> {
    const { identities } = await this.store.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true });
    return identities.flatMap(({ harnessId, ...entry }) => harnessId ? [{
      harness: harnessId, id: entry.id, ref: entry.ref, default: entry.default, name: entry.name,
      targetId: entry.targetId, avatar: entry.avatar, description: entry.description, model: entry.model, userTags: entry.userTags,
    }] : []);
  }

  private running(workspaceId: string) {
    return this.runner.list().some(job => job.workspaceId === workspaceId && (job.state === 'running' || this.origins.get(job.jobId)?.saving));
  }

  async configGet(workspaceIds?: ReadonlySet<string>): Promise<HistorianConfigStateResponse> {
    const [{ config: global, diagnostic }, rows, identities, tagStore] = await Promise.all([
      this.global(),
      this.locations(undefined, workspaceIds),
      this.identities(),
      readUserTagsFile(this.store.home).catch(() => ({ specVersion: '1' as const, items: {} })),
    ]);
    const selected = identityChoice(global, identities);
    const workspaces = await Promise.all(rows.map(async ({ entry, location }) => {
      const { id: workspaceId, rootPath, name } = entry;
      const override = location?.workspace.historian, effective = resolveEffectiveHistorianConfig(global, override);
      const choice = identityChoice(effective.config, identities);
      const group = location ? await readGroup(location.root).catch(() => undefined) : undefined;
      const groupLifecycle: 'active' | 'paused' | 'completed' | undefined =
        group?.lifecycle === 'active' || group?.lifecycle === 'paused' || group?.lifecycle === 'completed'
          ? group.lifecycle
          : undefined;
      const userTags = resolveResourceUserTags(tagStore, 'workspace', workspaceId);
      const archived = resolveWorkspaceArchived(location?.workspace, groupLifecycle);
      return {
        workspaceId, name: location?.workspace.name ?? name, rootPath: location?.root ?? rootPath,
        repos: (location?.workspace.repos ?? []).map(({ id, path }) => ({ id, path })),
        userTags,
        archived,
        hasGroup: Boolean(group),
        ...(group?.name ? { groupName: group.name } : {}),
        ...(groupLifecycle ? { groupLifecycle } : {}),
        override, effective,
        effectiveIdentityName: choice?.name, missingIdentity: !choice,
        lastRunAt: this.lastRun.get(workspaceId), running: this.running(workspaceId), ...(!location && { rootMissing: true }),
      };
    }));
    return {
      global, globalDiagnostic: diagnostic, globalIdentityName: selected?.name,
      globalMissingIdentity: !selected, identities, workspaces,
    };
  }

  configSave(input: z.infer<typeof historianInputs.save>, workspaceIds?: ReadonlySet<string>) {
    this.requireFeatureEnabled();
    if (input.scope === 'workspace') return this.configSaveWorkspace(input, workspaceIds);
    const { scope: _scope, ...global } = input;
    return this.configSaveGlobal(global);
  }

  private async configSaveGlobal(input: z.infer<typeof saveGlobal>) {
    await writeGlobalHistorianConfig(this.store.home, { ...DEFAULT_GLOBAL_HISTORIAN_CONFIG, ...input, specVersion: '1' });
    await this.syncSchedules();
    this.changed({ historianChanged: true });
    return this.configGet();
  }

  private async configSaveWorkspace({ workspaceId, mode, override }: z.infer<typeof saveWorkspace>, workspaceIds?: ReadonlySet<string>) {
    const [{ root, workspace }, { config: global }] = await Promise.all([this.store.location(workspaceId), this.global()]);
    const { historian: previous, ...document } = workspace;
    let historian: WorkspaceHistorianConfig | undefined;
    if (mode === 'disabled') {
      historian = { enabled: false };
    } else if (mode === 'override') {
      const { identityId, harnessId, ...fields } = override ?? {};
      const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
      const next: WorkspaceHistorianConfig = { ...previous, ...defined };
      if (next.overrideName === '') delete next.overrideName;
      if (next.overrideAvatar === '') delete next.overrideAvatar;
      if (identityId !== undefined || harnessId !== undefined) {
        delete next.identityId;
        delete next.harnessId;
        if (identityId) next.identityId = identityId;
        else if (harnessId) next.harnessId = harnessId;
      }
      if ((next.enabled === false && override?.enabled === undefined) || Object.keys(next).length === 0) next.enabled = true;
      historian = next;
    }
    resolveEffectiveHistorianConfig(global, historian);
    const { hikoo } = workspacePaths(root);
    await preflightTarget({ tier: 'workspace', root: hikoo, directory: hikoo });
    await writeWorkspaceFile(root, { ...document, ...(historian && { historian }) });
    await this.syncSchedules(workspaceId);
    this.changed({ workspaceId, historianChanged: true });
    return this.configGet(workspaceIds);
  }

  async groupGet(workspaceId: string): Promise<GroupHistorianGetResponse> {
    const [location, { config: global }, identities] = await Promise.all([this.store.location(workspaceId), this.global(), this.identities()]);
    const { mode, config: effectiveConfig } = resolveEffectiveHistorianConfig(global, location.workspace.historian);
    const choice = identityChoice(effectiveConfig, identities);
    return { workspaceId, mode, enabled: effectiveConfig.enabled, promptOnClose: effectiveConfig.promptOnClose, effectiveConfig,
      identityName: choice?.name, missingIdentity: !choice,
      running: this.running(workspaceId), lastRunAt: this.lastRun.get(workspaceId) };
  }

  async knowledgeList({ query, ...filter }: z.infer<typeof historianInputs.listEntries>, workspaceIds?: ReadonlySet<string>) {
    if (workspaceIds && filter.tier === 'global') throw chiefSecretaryRequired('historian.knowledge.list');
    const [{ config: global }, rows] = await Promise.all([this.global(), this.locations(undefined, workspaceIds)]);
    const targets = rows.flatMap(({ location }) => location ? [this.target(location, global)] : []);
    const workspaceNames = Object.fromEntries(rows.map(({ entry, location }) => [entry.id, location?.workspace.name ?? entry.name]));
    const search = query?.toLowerCase();
    const entries = (await this.knowledge.list(targets, filter)).filter(entry =>
      (!workspaceIds || (entry.tier !== 'global' && entry.workspaceId !== undefined && workspaceIds.has(entry.workspaceId))) &&
      (!search || [entry.title, entry.relativePath, entry.excerpt, entry.frontmatter?.topic].some(text => text?.toLowerCase().includes(search))),
    ).slice(0, 300);
    return { entries, workspaceNames };
  }

  private async entryTargets(scope: KnowledgeScope, startRoot?: string) {
    if (scope.tier === 'global') return [];
    if (!scope.workspaceId) throw invalidArgument('A workspace is required for this knowledge tier.');
    const [current, { config: global }] = await Promise.all([this.store.location(scope.workspaceId), this.global()]);
    if (startRoot && current.root !== startRoot)
      throw failedPrecondition('工作区根目录已变化，请重新发起提炼。', { code: 'HISTORIAN_WORKSPACE_CHANGED' });
    return [this.target(current, global)];
  }

  async knowledgeRead(params: z.infer<typeof historianInputs.readEntry>, workspaceIds?: ReadonlySet<string>) {
    if (workspaceIds && (params.tier === 'global' || !params.workspaceId || !workspaceIds.has(params.workspaceId)))
      throw chiefSecretaryRequired('historian.knowledge.read');
    return this.knowledge.read(params, params.relativePath, await this.entryTargets(params));
  }

  private async writeEntry(scope: KnowledgeScope, relativePath: string, content: string, mode: KnowledgeWriteMode, startRoot?: string) {
    const targets = await this.entryTargets(scope, startRoot);
    if (scope.tier !== 'global') await preflightTarget(this.knowledge.resolveFolder(scope, targets));
    if (this.disposed) throw failedPrecondition('知识库已停止。');
    return this.knowledge.save(scope, relativePath, content, mode, targets);
  }

  async knowledgeSave(params: z.infer<typeof historianInputs.saveEntry>) {
    this.requireFeatureEnabled();
    const saved = await this.writeEntry(params, params.relativePath, params.content, params.mode);
    this.changed({ ...(params.workspaceId && { workspaceId: params.workspaceId }), knowledgeChanged: true });
    return saved;
  }

  async jobsList(workspaceIds?: ReadonlySet<string>) {
    const { resources } = await readCatalog(this.store.home, ['workspace']);
    const inScope = (workspaceId?: string) => !workspaceIds || (workspaceId !== undefined && workspaceIds.has(workspaceId));
    const workspaceNames = Object.fromEntries(resources.filter(entry => inScope(entry.id)).map(entry => [entry.id, entry.name]));
    const jobs: HistorianJobSummary[] = this.runner.list().filter(row => inScope(row.workspaceId)).map(row => {
      const origin = this.origins.get(row.jobId);
      if (origin?.error) return { ...row, state: 'failed', error: origin.error, hasDraft: false, draftTitle: undefined };
      if (origin?.saving) return { ...row, state: 'running', finishedAt: undefined, hasDraft: false, draftTitle: undefined };
      return row;
    });
    return { jobs, workspaceNames };
  }

  jobsGet(jobId: string): HistorianJobSnapshot {
    const snapshot = this.runner.get(jobId);
    if (!snapshot) throw notFound('Historian job not found.');
    const origin = this.origins.get(jobId);
    if (origin?.error) return { ...snapshot, state: 'failed', draft: undefined, error: origin.error };
    return origin?.saving ? { ...snapshot, state: 'running', draft: undefined, finishedAt: undefined } : snapshot;
  }

  jobsCancel(jobId: string) {
    this.requireFeatureEnabled();
    this.runner.cancel(jobId);
    const { draft: _draft, ...status } = this.jobsGet(jobId);
    return status;
  }

  async jobsSaveDraft(params: z.infer<typeof historianInputs.saveDraft>) {
    this.requireFeatureEnabled();
    const job = this.jobsGet(params.jobId);
    if (job.state !== 'ready' || !job.draft) throw failedPrecondition('提炼草稿尚未就绪。', { code: 'HISTORIAN_DRAFT_NOT_READY' });
    const startRoot = job.workspaceId === params.workspaceId ? this.origins.get(job.jobId)?.root : undefined;
    const saved = await this.writeEntry(params, params.relativePath, params.content ?? job.draft.markdown, params.mode, startRoot);
    this.changed({ ...(params.workspaceId && { workspaceId: params.workspaceId }), knowledgeChanged: true, historianChanged: true });
    return saved;
  }

  jobsStart(input: StartInput) { return this.startJob(input, 'manual'); }

  async jobsEnqueueEchoes({ sessionLocators, ...input }: z.infer<typeof historianInputs.enqueueEchoes>) {
    this.requireFeatureEnabled();
    const sources = sessionLocators
      ? await callEchoes<HistorianSource[]>(this.store.host, 'echoes.historian.collectSources', { sources: sessionLocators })
      : input.sources;
    return this.startJob({ ...input, sources }, 'echoes');
  }

  async groupRun({ workspaceId, scope = 'workspace', repoId, reason, note, maxMessages }: z.infer<typeof historianInputs.run>) {
    this.requireFeatureEnabled();
    if (this.running(workspaceId) || this.ticking.has(workspaceId))
      throw failedPrecondition('该工作区已有知识库归档任务正在运行，请稍候。', { code: 'HISTORIAN_BUSY' });
    const hint = [reason && '触发原因：' + reason, note].filter(Boolean).join('\n');
    this.ticking.add(workspaceId);
    try {
      const started = await this.startJob({ targetTier: scope, workspaceId, repoId, topic: reason, maxMessages }, 'workspace', hint);
      return { ...started, workspaceId };
    } finally {
      this.ticking.delete(workspaceId);
    }
  }

  private async checkedIdentity(selection: Selection) {
    const { identityId, harnessId } = selection, id = identityId ?? harnessId;
    if (!id) throw failedPrecondition('请先选择知识库身份或默认 Harness。', { code: 'HISTORIAN_IDENTITY_REQUIRED' });
    await readResource(this.store.home, identityId ? 'identity' : 'harness', id).catch(error => {
      if (absent(error)) throw notFound('知识库身份不存在，请重新选择。', { code: 'HISTORIAN_IDENTITY_NOT_FOUND' });
      throw error;
    });
    return { identityId, harnessId };
  }

  private async startJob(input: StartInput, sourceKind: HistorianSourceKind, hint?: string, automatic?: boolean) {
    this.requireFeatureEnabled();
    const { workspaceId, repoId, targetTier, maxMessages, topic } = input;
    const [{ config: global }, location] = await Promise.all([this.global(), workspaceId ? this.store.location(workspaceId) : undefined]);
    const effective = resolveEffectiveHistorianConfig(global, location?.workspace.historian);
    const selected = input.identityId || input.harnessId ? input : effective.config;
    const identity = await this.checkedIdentity(selected);
    if (targetTier !== 'global') this.knowledge.resolveFolder({ tier: targetTier, workspaceId, repoId }, location ? [this.target(location, global)] : []);
    if (!input.sources && !location) throw invalidArgument('A workspace or explicit sources are required.');
    const sources = input.sources ?? await collectSources(location!, this.relays, maxMessages);
    const defaultCwd = globalKnowledgeDir(this.store.home);
    if (!location || sourceKind === 'echoes') {
      await mkdir(defaultCwd, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if (!(await lstat(defaultCwd)).isDirectory()) throw invalidArgument('Expected a global knowledge directory.');
    }
    if (this.disposed) throw failedPrecondition('知识库已停止。');
    const instruction = [input.instruction ?? effective.config.defaultInstruction ?? defaultInstruction, hint].filter(Boolean).join('\n');
    const started = this.runner.start({ ...identity, instruction, sources, sourceKind, targetTier, workspaceId, repoId, cwd: location?.root, defaultCwd, topic });
    if (location) this.origins.set(started.jobId, { root: location.root, automatic });
    this.pruneOrigins();
    this.emit(this.runner.get(started.jobId)!);
    return started;
  }

  private emit(snapshot: HistorianJobSnapshot) {
    const { draft: _draft, ...distillJob } = snapshot, { workspaceId } = snapshot;
    if (!this.disposed) this.changed({ ...(workspaceId && { workspaceId }), distillJob });
  }

  private pruneOrigins() {
    const active = new Set(this.runner.list().map(job => job.jobId));
    for (const [id, origin] of this.origins) if (!origin.saving && !active.has(id)) this.origins.delete(id);
  }

  private onJob(snapshot: HistorianJobSnapshot) {
    const origin = this.origins.get(snapshot.jobId);
    if (snapshot.state === 'ready' && origin?.automatic) {
      void this.saveAutomatic(snapshot, origin);
      return;
    }
    if (snapshot.state === 'ready' && snapshot.sourceKind === 'workspace') this.recordRun(snapshot);
    this.emit(snapshot);
    if (snapshot.state !== 'running') this.pruneOrigins();
  }

  private recordRun({ workspaceId, startedAt }: HistorianJobSnapshot) {
    if (workspaceId && startedAt > (this.lastRun.get(workspaceId) ?? '')) this.lastRun.set(workspaceId, startedAt);
  }

  private async saveAutomatic(job: HistorianJobSnapshot, origin: JobOrigin) {
    origin.saving = true;
    try {
      const draft = job.draft!;
      const relativePath = draft.suggestedFileName.replace(/\.md$/i, '-' + job.jobId.slice(0, 8) + '.md');
      await this.writeEntry({ tier: 'workspace', workspaceId: job.workspaceId }, relativePath, draft.markdown, 'create', origin.root);
      this.recordRun(job);
      if (!this.disposed) this.changed({ workspaceId: job.workspaceId, knowledgeChanged: true, historianChanged: true });
    } catch (error) {
      if (job.workspaceId && missingWorkspace(error)) this.clearSchedule(job.workspaceId);
      else origin.error = error instanceof Error ? error.message : String(error);
    } finally {
      origin.saving = false;
      this.emit(origin.error ? { ...job, draft: undefined, state: 'failed', error: origin.error } : job);
      this.pruneOrigins();
    }
  }

  start() { return this.syncSchedules(); }

  async syncSchedules(only?: string) {
    if (!isHistorianFeatureEnabled(this.historianMode)) {
      this.clearSchedules();
      return;
    }
    const [{ config: global }, rows] = await Promise.all([this.global(), this.locations(only)]);
    if (this.disposed) return;
    const desired = new Map(rows.flatMap(({ location }) => {
      if (!location) return [];
      const { config } = resolveEffectiveHistorianConfig(global, location.workspace.historian);
      return config.enabled && config.autoIntervalMinutes ? [[location.workspace.id, config.autoIntervalMinutes] as const] : [];
    }));
    for (const id of this.schedules.keys()) if ((!only || id === only) && !desired.has(id)) this.clearSchedule(id);
    for (const [id, minutes] of desired) {
      if (this.schedules.get(id)?.minutes === minutes) continue;
      this.clearSchedule(id);
      const timer = setInterval(() => {
        void this.tick(id).catch(error => this.logger.warn('知识库周期提炼失败。', { workspaceId: id, message: String(error) }));
      }, minutes * 60_000).unref();
      this.schedules.set(id, { minutes, timer });
    }
  }

  private clearSchedule(id: string) {
    clearInterval(this.schedules.get(id)?.timer);
    this.schedules.delete(id);
  }

  private clearSchedules() {
    for (const id of this.schedules.keys()) this.clearSchedule(id);
  }

  private async tick(id: string) {
    if (!isHistorianFeatureEnabled(this.historianMode) || this.disposed || this.ticking.has(id) || this.running(id)) return;
    this.ticking.add(id);
    try {
      const [location, { config: global }] = await Promise.all([this.store.location(id), this.global()]);
      const { config } = resolveEffectiveHistorianConfig(global, location.workspace.historian);
      if (!config.enabled || !config.autoIntervalMinutes) { this.clearSchedule(id); return; }
      if (!config.identityId && !config.harnessId) return;
      const { events, docs } = workspacePaths(location.root);
      const [notes, relayIds] = await Promise.all([
        readdir(docs, { withFileTypes: true }).catch(error => { if (absent(error)) return []; throw error; }),
        this.relays.threadIds(location.root),
      ]);
      const files = [events, docs, ...notes.filter(entry => entry.isFile() && /\.md$/i.test(entry.name)).map(entry => join(docs, entry.name)),
        ...relayIds.map(threadId => relayThreadPaths(location.root, threadId).events)];
      const times = await Promise.all(files.map(path => lstat(path).then(stat => stat.mtimeMs).catch(error => {
        if (absent(error)) return 0;
        throw error;
      })));
      const last = this.lastRun.get(id);
      if (!this.disposed && !this.running(id) && Math.max(...times) > (last ? Date.parse(last) : 0))
        await this.startJob({ workspaceId: id, targetTier: 'workspace', topic: '自动提炼' }, 'workspace', undefined, true);
    } catch (error) {
      if (missingWorkspace(error)) this.clearSchedule(id);
      else if (!(isVortexError(error) && ['HISTORIAN_NO_GROUP_SOURCES', 'HISTORIAN_NO_DOCS_SOURCES'].includes(String(error.details?.code)))) throw error;
    } finally {
      this.ticking.delete(id);
    }
  }

  dispose() {
    this.disposed = true;
    this.clearSchedules();
    this.runner.dispose();
  }
}
