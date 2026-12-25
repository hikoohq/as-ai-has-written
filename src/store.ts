import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  alreadyExists, busy, failedPrecondition, forbidden, invalidArgument, isVortexError, notFound, SANDBOX_FILE_SCOPES, type CoreIdentityIssue, type CoreIdentityRef, type IdentitiesListResult, type PluginHostBridge,
} from '@hikoo-core/ai-law-contracts';
import { isPathWithin, KeyedSerialQueue, hikooIdSchema, z, parseWithSchema, runProcess } from '@hikoo-core/ai-tide-core';
import { appendEvent, canonicalSandboxPath, checkId, createWorkspace, createWorkspaceInDefaultDir, inspectRelayCleanupGuard, normalizeUserTags, object, otherWorkspaceLocations, readCatalog, readCursors, readEvents, readGroup, readResource, readUserTagsFile, readWorkspaceFile, RESERVED_GROUP_MEMBER_IDS, resolveIdentity, resolveResourceUserTags, resolveTools, resolveWorkspaceArchived, validateGroup, validateWorkspaceFile, workspacePaths, writeGroup, writeWorkspaceFile, type Catalog, type Cursors, type Document, type Group, type GroupEvent, type GroupMember, type WorkspaceEntry, type WorkspaceFile, type WorkspaceRepo, type WorkspaceSandboxPolicy } from '@hikoo-core/ai-scroll-spec';
import { DEFAULT_GROUP_RULES, memberDisplayName, memberRef, memberTools, type DeliveryIntent, type IdleWatchNotice, type Message, type MessagePart, type SecretaryAuthor } from './rules.js';
import { ChatEventLog, ChatEventReader, type ChatWindowInput, type InspectChatEvents } from './chat-events.js';
import { fallbackConfigSchema, fallbackIdentitiesSchema, idleWatchConfigSchema, initialTaskSchema, memberMemoryModeSchema, sessionRotationConfigSchema,
  storedFallbackConfigSchema, workspaceTargetFields, type GroupFallbackConfig, type GroupSessionRotationConfig } from './contract.js';
import { fallbackOriginSchema, fallbackRunSchema, type FallbackHarness, type FallbackRun } from './fallback.js';
import { parseFallbackIdentityHints, parseMarketIdentityHint, type MarketIdentityHint } from './market-identity-match.js';
import { prepareOrgChartChange, removeOrgChartFile, type OrgChartChange, type OrgChartGetResult } from './org-chart.js';
import { readProgress, writeProgressPatch } from './progress.js';
import { RelayStore } from './relay-store.js';
export { canContactSecretary } from './rules.js';
type WorkspaceRegistrationInput = { id?: string; name: string; repos: WorkspaceRepo[]; rootPath?: string; tags?: string[]; sandbox?: WorkspaceSandboxPolicy } &
  z.infer<typeof workspaceTargetFields>;
export type QueueLike = {
  run<T>(task: () => Promise<T>): Promise<T>;
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
};

export function createStoreQueue(backing = new KeyedSerialQueue()): QueueLike {
  let barrier = Promise.resolve();
  let active = new Set<Promise<void>>();
  function run<T>(task: () => Promise<T>): Promise<T>;
  function run<T>(key: string, task: () => Promise<T>): Promise<T>;
  function run<T>(key: string | (() => Promise<T>), task?: () => Promise<T>): Promise<T> {
    const pending = active;
    const gate = barrier;
    if (typeof key === 'string') {
      const result = backing.run('ws:' + key, async () => { await gate; return task!(); });
      const done = () => { pending.delete(settled); };
      const settled = result.then(done, done);
      pending.add(settled);
      return result;
    }
    // Later workspace calls wait for the barrier without joining its drain set.
    active = new Set();
    const result = backing.run('__default__', async () => {
      await Promise.all(pending);
      return key();
    });
    barrier = result.then(() => undefined, () => undefined);
    return result;
  }
  return { run };
}
export type EventInput = DeliveryIntent | {
  type: 'message'; from: string; text: string; mentions: string[]; cc?: string[]; replyTo?: string; preamble?: string; parts?: MessagePart[];
  quotes?: Message['quotes']; xQuoteOnly?: true; rootUserMessageId: string; handledMessageId?: string; kind?: 'steer';
  xIdleWatch?: IdleWatchNotice; xSecretary?: SecretaryAuthor; xSecretaryMentions?: string[]; xTask?: Message['xTask']; xAuthorSnapshot?: Message['xAuthorSnapshot'];
  xSecretaryCc?: string[];
} | { type: 'ack'; from: string; messageId: string };
export interface ProjectGroupMember extends GroupMember {
  disabled?: boolean;
  memoryMode?: z.output<typeof memberMemoryModeSchema>;
  identityHint?: MarketIdentityHint;
  recommendedHarness?: string;
  fallbackIdentities?: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
  fallbackOrigin?: CoreIdentityRef;
  fallbackRun?: FallbackRun;
}
export interface GroupPatrolConfig {
  enabled?: boolean;
  memberId?: string;
  intervalMinutes?: number;
}
export interface ProjectGroup extends Group {
  secretaryId?: string;
  coSecretaryIds?: string[];
  leadFullControl?: boolean;
  leadDispatchOnly?: boolean;
  allowNonLeadSecretaryContact?: boolean;
  lifecycle?: 'active' | 'paused' | 'completed';
  idleWatch?: z.output<typeof idleWatchConfigSchema>;
  sessionRotation?: GroupSessionRotationConfig;
  fallback?: Partial<GroupFallbackConfig>;
  patrol?: GroupPatrolConfig;
  members: ProjectGroupMember[];
}
type SecretaryBindings = Pick<ProjectGroup, 'secretaryId' | 'coSecretaryIds'>;
type GroupBindingRow = { workspaceId: string; secretaryId?: string; coSecretaryIds?: readonly string[] };
export function hasGroupSecretary(group: SecretaryBindings, id: string): boolean {
  return group.secretaryId === id || group.coSecretaryIds?.includes(id) === true;
}
function coSecretaries(ids: string[] | undefined, primary: string | undefined) {
  return ids && [...new Set(ids)].filter(id => id !== primary);
}
async function validateSecretaryBindings(group: SecretaryBindings, validate?: (id: string) => Promise<void>) {
  if (!validate) return;
  if (group.secretaryId) await validate(group.secretaryId);
  for (const id of group.coSecretaryIds ?? []) await validate(id);
}
export interface Project { workspaceId: string; root: string; group: ProjectGroup; sandboxEnabled?: boolean; workspaceArchived?: boolean }
export type InactiveGroupSaved = (previous: ProjectGroup, group: ProjectGroup) => void;
export function isActiveGroup(project: Pick<Project, 'group' | 'workspaceArchived'>): boolean {
  return !project.workspaceArchived && (project.group.lifecycle ?? 'active') === 'active';
}

export interface GroupHistory extends Project { events: GroupEvent[] }
export interface Snapshot extends GroupHistory { cursors: Cursors }
export const fileSize = (file: string) => stat(file).then(({ size }) => size, (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return 0;
  throw error;
});

function workspaceLookupError(error: NodeJS.ErrnoException): never {
  if (error.code === 'ENOENT') throw notFound('Workspace not found.', { code: 'WORKSPACE_NOT_FOUND' });
  throw error;
}

export async function withFileLock<T>(lock: string, task: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 5000;
  for (;;) {
    const handle = await open(lock, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (handle) {
      try { await handle.close(); return await task(); }
      finally { await unlink(lock); }
    }
    const info = await stat(lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && Date.now() - info.mtimeMs > 5000) await unlink(lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    else if (Date.now() >= deadline) throw busy('Timed out waiting for a local write.');
    else await delay(10);
  }
}

const withAppendLock = <T>(root: string, task: () => Promise<T>) =>
  withFileLock(join(workspacePaths(root).tmp, 'events.lock'), task);

function mergeDeliveredCursors(group: ProjectGroup, cursors: Cursors, delivered: ReadonlyMap<string, number>) {
  for (const member of group.members) {
    const saved = Object.hasOwn(cursors, member.id) ? cursors[member.id] : 0;
    cursors[member.id] = Math.max(saved, delivered.get(member.id) ?? 0);
  }
  return cursors;
}

export const id = (value: unknown) => { try { return checkId(value); } catch { throw invalidArgument('Invalid resource ID.'); } };
export const isLeadFullControl = (group: Pick<ProjectGroup, 'leadFullControl'>) => group.leadFullControl !== false;
export function requireLeadFullControl(group: ProjectGroup) {
  if (!isLeadFullControl(group)) throw forbidden('Lead full control is disabled for this group.', { code: 'LEAD_FULL_CONTROL_DISABLED' });
}
export function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw invalidArgument(field + ' must be a non-empty string.'); return value;
}
export function requireNewMemberId(memberId: string) {
  if (RESERVED_GROUP_MEMBER_IDS.some(id => id === memberId))
    throw invalidArgument(`Member ID "${memberId}" is reserved.`, { memberId });
}
export const workspaceBoundToGroup = (workspaceId: string) =>
  failedPrecondition('请改选独立工作区。', { code: 'WORKSPACE_BOUND_TO_GROUP', workspaceId });
export function enabledMembers(group: Pick<ProjectGroup, 'members'>): ProjectGroupMember[] {
  return group.members.filter(m => m.disabled !== true);
}
export function idleSettings(group: ProjectGroup) {
  const enabled = group.idleWatch?.enabled !== false;
  return {
    active: (group.lifecycle ?? 'active') === 'active' && enabled,
    enabled,
    mode: group.idleWatch?.mode ?? 'team',
    leadMinutes: group.idleWatch?.leadMinutes ?? 2,
    escalateMinutes: group.idleWatch?.escalateMinutes ?? 10,
    ...(group.idleWatch?.laneRepeatMinutes !== undefined ? { laneRepeatMinutes: group.idleWatch.laneRepeatMinutes } : {}),
    lanes: group.idleWatch?.lanes ?? [],
  };
}
export function sessionRotationSettings(config: Pick<ProjectGroup, 'lifecycle' | 'sessionRotation'>) {
  const maxFileSizeMb = config.sessionRotation?.maxFileSizeMb ?? 20;
  return { enabled: (config.lifecycle ?? 'active') === 'active' && maxFileSizeMb > 0, maxFileSizeMb, maxBytes: maxFileSizeMb * 1024 ** 2 };
}
export function patrolSettings(group: ProjectGroup) {
  const enabled = group.patrol?.enabled === true;
  const custom = group.patrol?.memberId;
  const targetId = custom && group.members.some(m => m.id === custom && m.disabled !== true)
    ? custom
    : group.leadMemberId;
  const intervalMinutes = group.patrol?.intervalMinutes ?? 2;
  return {
    active: (group.lifecycle ?? 'active') === 'active' && enabled && enabledMembers(group).length >= 2,
    enabled,
    targetId,
    intervalMinutes,
  };
}
const groupExtrasSchema = z.object({
  secretaryId: hikooIdSchema.optional(),
  coSecretaryIds: z.array(hikooIdSchema).optional(),
  leadFullControl: z.boolean().optional(),
  leadDispatchOnly: z.boolean().optional(),
  allowNonLeadSecretaryContact: z.boolean().optional(),
  lifecycle: z.enum(['active', 'paused', 'completed']).optional(),
  idleWatch: z.lazy(() => idleWatchConfigSchema).optional(),
  sessionRotation: z.lazy(() => sessionRotationConfigSchema).optional(),
  fallback: fallbackConfigSchema.optional(),
  patrol: z.object({
    enabled: z.boolean().optional(),
    memberId: hikooIdSchema.optional(),
    intervalMinutes: z.number().int().min(1).max(60).optional(),
  }).optional(),
  members: z.array(z.object({ disabled: z.boolean().optional() })),
});
const storedGroupExtrasSchema = groupExtrasSchema.extend({ fallback: storedFallbackConfigSchema.optional() });

export function groupDocument(value: unknown, previous?: ProjectGroup | 'stored', transitionMemberId?: string,
  clearFallbackMemberIds?: ReadonlySet<string>): ProjectGroup {
  if (previous !== 'stored' && value && typeof value === 'object' && !Array.isArray(value)) {
    const document = { ...value } as Document;
    if (document.avatar === '' || document.avatar === null) delete document.avatar;
    if (Array.isArray(document.members)) document.members = document.members.map(member =>
      member && typeof member === 'object' && !Array.isArray(member) && (member.permissionMode === '' || member.permissionMode === null)
        ? { ...member, permissionMode: 'inherit' } : member);
    value = document;
  }
  let group = validateGroup(value) as ProjectGroup;
  if (group.members.some(m => m.id === 'user' || m.id === 'system')) {
    throw invalidArgument('Member IDs user and system are reserved.');
  }
  const { idleWatch, sessionRotation, coSecretaryIds, fallback } = parseWithSchema(
    previous === 'stored' ? storedGroupExtrasSchema : groupExtrasSchema, group, 'group');
  if (coSecretaryIds !== undefined) group.coSecretaryIds = coSecretaries(coSecretaryIds, group.secretaryId);
  if (sessionRotation !== undefined) group.sessionRotation = sessionRotation;
  if (fallback !== undefined) group.fallback = fallback;
  if (group.leadDispatchOnly !== true) delete group.leadDispatchOnly;
  if (group.allowNonLeadSecretaryContact !== true) delete group.allowNonLeadSecretaryContact;
  const lead = group.members.find(m => m.id === group.leadMemberId);
  if (lead?.disabled === true) {
    throw invalidArgument('The group lead cannot be disabled.');
  }
  if (idleWatch !== undefined) {
    group.idleWatch = { ...group.idleWatch, ...idleWatch };
    const { leadMinutes, escalateMinutes } = idleSettings(group);
    if (escalateMinutes <= leadMinutes) throw invalidArgument('idleWatch.escalateMinutes must be greater than leadMinutes.');
  }
  group = { ...group, members: group.members.map(member => {
    const { fallbackRun: run, fallbackOrigin: origin, ...normalized } = member;
    const memoryMode = parseWithSchema(memberMemoryModeSchema.optional(), member.memoryMode, 'member.memoryMode');
    if (memoryMode !== 'stateless') delete normalized.memoryMode;
    const old = previous === 'stored' ? undefined : previous?.members.find(row => row.id === member.id);
    const sameBinding = old && old.identity === member.identity && old.harness === member.harness;
    const readRuntime = previous === 'stored' || transitionMemberId === member.id;
    const clearFallback = clearFallbackMemberIds?.has(member.id);
    const fallbackRun = clearFallback ? undefined : readRuntime
      ? parseWithSchema(fallbackRunSchema.optional(), run, 'member.fallbackRun')
      : sameBinding ? old.fallbackRun : undefined;
    const fallbackOrigin: CoreIdentityRef | undefined = clearFallback ? undefined : readRuntime
      ? parseWithSchema(fallbackOriginSchema.optional(), origin, 'member.fallbackOrigin')
      : sameBinding ? old.fallbackOrigin : undefined;
    const identities = parseWithSchema(fallbackIdentitiesSchema.optional(),
      member.fallbackIdentities === undefined && sameBinding ? old.fallbackIdentities : member.fallbackIdentities,
      'member.fallbackIdentities');
    const primaryIdentity = fallbackOrigin?.identity ?? (fallbackOrigin ? undefined : member.identity);
    if (primaryIdentity && identities?.includes(primaryIdentity)) {
      throw invalidArgument('备选身份不能包含席位的原身份。', { code: 'FALLBACK_SELF_IDENTITY', memberId: member.id, identity: primaryIdentity });
    }
    if (identities?.length) normalized.fallbackIdentities = identities;
    else delete normalized.fallbackIdentities;
    const hints = parseFallbackIdentityHints(member.fallbackIdentityHints ?? old?.fallbackIdentityHints, identities ?? []);
    if (hints) normalized.fallbackIdentityHints = hints;
    else delete normalized.fallbackIdentityHints;
    const identityHint = parseMarketIdentityHint(member.identityHint ?? old?.identityHint);
    if (identityHint) normalized.identityHint = identityHint;
    else delete normalized.identityHint;
    const recommendedHarness = member.recommendedHarness ?? old?.recommendedHarness;
    if (recommendedHarness !== undefined) normalized.recommendedHarness = id(recommendedHarness);
    if (fallbackOrigin) normalized.fallbackOrigin = fallbackOrigin;
    if (fallbackRun) normalized.fallbackRun = fallbackRun;
    if (!normalized.instructions?.trim()) delete normalized.instructions;
    if (!normalized.tools?.length) delete normalized.tools;
    return normalized;
  }) };
  if (!group.sharedTools?.length) delete group.sharedTools;
  delete group.maxAutoForwards;
  return group;
}

export function validateMemberResources({ resources }: Catalog, member: Pick<GroupMember, 'identity' | 'harness' | 'tools'>) {
  if (member.identity && !resources.some(r => r.kind === 'identity' && r.id === member.identity)) throw notFound('Identity template not found.');
  if (member.harness && !resources.some(r => r.kind === 'harness' && r.id === member.harness)) throw notFound('Harness not found.');
  const missing = resolveTools(resources, member.tools ?? []).issues.find(issue => issue.code === 'TOOL_NOT_FOUND');
  if (missing) throw notFound(`Tool not found: ${missing.details.kind}:${missing.details.id}.`, { code: 'TOOL_NOT_FOUND', ...missing.details });
}

export function validateWorktreeRepos(repos: readonly WorkspaceRepo[], worktrees: readonly { repoId: string }[]) {
  const seen = new Set<string>();
  for (const { repoId } of worktrees) {
    if (seen.has(repoId)) throw invalidArgument('Duplicate worktree repoId.');
    if (!repos.some(repo => repo.id === repoId)) throw notFound('Repository not found in workspace.');
    seen.add(repoId);
  }
}

export async function validateGroupToolConflicts(home: string, group: ProjectGroup) {
  const catalog = await readCatalog(home);
  for (const member of enabledMembers(group)) {
    const { issues } = resolveIdentity(catalog.resources, memberRef(member), { tools: memberTools(group, member) });
    const conflict = issues.find(issue => issue.code === 'TOOL_CONFLICT');
    if (conflict) {
      const { target, sources } = conflict.details;
      throw invalidArgument(`成员 ${memberDisplayName(member)} 的工具 ${target} 发生冲突（来源：${sources}）。`,
        { code: 'TOOL_CONFLICT', memberId: member.id, target, sources });
    }
  }
  return catalog;
}

const MAX_EVENT_LOGS = 8, MAX_CHAT_READERS = 16;
const GROUP_BINDINGS_TTL_MS = 29_500;

function remember<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}

export class GroupStore {
  readonly queue: QueueLike;
  private readonly eventLogs = new Map<string, { root: string; log: Promise<ChatEventLog> }>();
  private readonly chatReaders = new Map<string, { root: string; reader: ChatEventReader }>();
  private readonly deletingGroups = new Set<string>();
  private readonly archivingWorkspaces = new Set<string>();
  private readonly relayStore = new RelayStore();
  private groupBindingsCache?: { bindings: readonly GroupBindingRow[]; workspacesSig: string; expiresAt: number };
  private groupBindingsGen = 0;
  private groupRowsInFlight?: {
    generation: number; workspacesSig?: string; result: ReturnType<GroupStore['readAllGroupRows']>;
  };
  private readonly emitChanged?: (payload: Record<string, unknown>) => void;
  private archiveSyncHandler?: (workspaceId: string, archived: boolean) => Promise<void>;
  private archiveRuntimeHooks?: {
    beforeArchiveWrite: (workspaceId: string) => Promise<void>;
    committed: (workspaceId: string) => void;
    released: (workspaces: readonly string[]) => void;
  };
  constructor(readonly home: string, readonly host: PluginHostBridge, queue?: QueueLike, emitChanged?: (payload: Record<string, unknown>) => void) {
    this.queue = queue ?? createStoreQueue();
    this.emitChanged = emitChanged;
  }
  setArchiveSyncHandler(handler: (workspaceId: string, archived: boolean) => Promise<void>) {
    this.archiveSyncHandler = handler;
  }
  setArchiveRuntimeHooks(hooks: NonNullable<GroupStore['archiveRuntimeHooks']>) {
    this.archiveRuntimeHooks = hooks;
  }
  /** The archive writer holds the store queue here. */
  beforeArchiveWrite(workspaceId: string) {
    return this.archiveRuntimeHooks?.beforeArchiveWrite(workspaceId);
  }
  async location(workspaceId: unknown) {
    const entry = await readResource(this.home, 'workspace', id(workspaceId)).catch(workspaceLookupError) as WorkspaceEntry;
    return this.locationFromEntry(entry);
  }
  private async locationFromEntry(entry: WorkspaceEntry) {
    const root = await realpath(entry.rootPath).catch(workspaceLookupError);
    return { entry, root, workspace: await this.readRegisteredWorkspace(root, entry.id) };
  }
  private async readRegisteredWorkspace(root: string, workspaceId: string) {
    const workspace = await readWorkspaceFile(root).catch(error => {
      if (error instanceof SyntaxError || (isVortexError(error) && error.code === 'INVALID_ARGUMENT')) return undefined;
      throw error;
    });
    if (!workspace || workspace.id !== workspaceId) throw failedPrecondition('Workspace registration does not match.', { code: 'WORKSPACE_NOT_FOUND' });
    return workspace;
  }
  async workspaceGroup(workspaceId: unknown): Promise<Project | undefined> {
    const { root, entry, workspace } = await this.location(workspaceId), group = await readGroup(root);
    if (group) return { workspaceId: entry.id, root, group: groupDocument(group, 'stored'),
      sandboxEnabled: workspace.sandbox?.enabled !== false, ...(workspace.archived === true && { workspaceArchived: true }) };
  }
  async project(workspaceId: unknown): Promise<Project> {
    const project = await this.workspaceGroup(workspaceId);
    if (!project) throw notFound('Project group not found.');
    return project;
  }
  private eventLog(project: Project): Promise<ChatEventLog>;
  private eventLog(project: Project, load: false): Promise<ChatEventLog | undefined>;
  private async eventLog({ workspaceId, root }: Project, load = true) {
    const file = workspacePaths(root).events;
    for (let cached = this.eventLogs.get(workspaceId); cached; cached = this.eventLogs.get(workspaceId)) {
      const current = cached.root === root ? await cached.log : undefined;
      if (current && await fileSize(file) === current.size) {
        if (this.eventLogs.get(workspaceId) === cached) remember(this.eventLogs, workspaceId, cached, MAX_EVENT_LOGS);
        return current;
      }
      if (this.eventLogs.get(workspaceId) === cached) this.eventLogs.delete(workspaceId);
    }
    if (!load) return;
    const log = fileSize(file)
      .then(async size => new ChatEventLog(await readEvents(file), size))
      .catch(error => {
        if (this.eventLogs.get(workspaceId)?.log === log) this.eventLogs.delete(workspaceId);
        throw error;
      });
    if (!this.isDeleting(workspaceId)) remember(this.eventLogs, workspaceId, { root, log }, MAX_EVENT_LOGS);
    return log;
  }
  async history(project: Project): Promise<GroupHistory> {
    const { events } = await this.eventLog(project);
    return { ...project, events: events.slice() };
  }
  private async eventSnapshot(workspaceId: unknown) {
    const project = await this.project(workspaceId);
    const [log, cursors] = await Promise.all([this.eventLog(project), readCursors(project.root)]);
    return { project, log, cursors: mergeDeliveredCursors(project.group, cursors, log.deliveredCursors) };
  }
  async snapshot(workspaceId: unknown): Promise<Snapshot> {
    const { project, log, cursors } = await this.eventSnapshot(workspaceId);
    return { ...project, events: log.events.slice(), cursors };
  }
  private chatReader({ workspaceId, root }: Project) {
    const cached = this.chatReaders.get(workspaceId);
    const entry = cached?.root === root ? cached : { root, reader: new ChatEventReader(workspacePaths(root).events) };
    if (!this.isDeleting(workspaceId)) remember(this.chatReaders, workspaceId, entry, MAX_CHAT_READERS);
    return entry.reader;
  }
  inspectEvents<T>(project: Project, read: InspectChatEvents<T>): Promise<T> {
    return this.chatReader(project).inspect(read);
  }
  lastEventSeq(project: Project) {
    return this.inspectEvents(project, log => log.events.at(-1)?.seq ?? 0);
  }
  lastMessageSeq(project: Project) {
    return this.inspectEvents(project, log => {
      for (let i = log.events.length - 1; i >= 0; i--) if (log.events[i].type === 'message') return log.events[i].seq;
      return 0;
    });
  }
  lastUserReplySeq(project: Project) {
    return this.inspectEvents(project, log => {
      for (let i = log.events.length - 1; i >= 0; i--) {
        const event = log.events[i];
        if (event.type !== 'message' || event.from === 'user' || event.from === 'system') continue;
        if (event.replyTo !== undefined) {
          if (log.messageHeader(event.replyTo)?.from === 'user') return event.seq;
        } else if (event.handledMessageId !== undefined && !event.directed && !log.hasMemberDelivery(event.id) &&
            log.messageHeader(event.handledMessageId)?.from === 'user') return event.seq;
      }
      return 0;
    });
  }
  async chatPage(workspaceId: unknown, input: ChatWindowInput) {
    const project = await this.project(workspaceId);
    const [{ deliveredCursors, ...page }, cursors] = await Promise.all([
      this.chatReader(project).pageWithQueue(input), readCursors(project.root),
    ]);
    return { group: project.group, cursors: mergeDeliveredCursors(project.group, cursors, deliveredCursors), ...page };
  }
  private async workspacesSignature(): Promise<string | undefined> {
    try {
      const entries = await readdir(join(this.home, 'workspaces'), { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort().join('\0');
    } catch (error) {
      // Leave diagnostics for unreadable registries to the catalog reader.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    }
  }

  invalidateGroupBindings() {
    ++this.groupBindingsGen;
    this.groupBindingsCache = undefined;
    this.groupRowsInFlight = undefined;
  }

  private async readAllGroupRows() {
    const catalog = await readCatalog(this.home, ['workspace']);
    const workspaces = catalog.resources.filter((resource): resource is WorkspaceEntry => resource.kind === 'workspace');
    return { workspaces, catalogIssues: catalog.errors, rows: await this.readGroupRows(workspaces) };
  }

  private scanGroupRows(generation: number, workspacesSig: string | undefined) {
    const pending = this.groupRowsInFlight;
    if (pending && pending.generation === generation && pending.workspacesSig === workspacesSig) return pending.result;
    const result = this.readAllGroupRows().then(scan => {
      if (generation === this.groupBindingsGen && this.groupRowsInFlight?.result === result &&
        workspacesSig !== undefined && !scan.catalogIssues.length && !scan.rows.issues.length &&
        scan.workspaces.map(({ id }) => id + '.json').sort().join('\0') === workspacesSig) {
        const bindings = scan.rows.groups.map(({ workspaceId, secretaryId, coSecretaryIds }) =>
          ({ workspaceId, secretaryId, coSecretaryIds: coSecretaryIds?.slice() }));
        this.groupBindingsCache = { bindings, workspacesSig, expiresAt: Date.now() + GROUP_BINDINGS_TTL_MS };
      }
      return scan;
    }).finally(() => {
      if (this.groupRowsInFlight?.result === result) this.groupRowsInFlight = undefined;
    });
    if (generation === this.groupBindingsGen) this.groupRowsInFlight = { generation, workspacesSig, result };
    return result;
  }

  private async groupBindingRows(retry = true): Promise<readonly GroupBindingRow[]> {
    const generation = this.groupBindingsGen, workspacesSig = await this.workspacesSignature();
    const cached = this.groupBindingsCache;
    if (generation === this.groupBindingsGen && cached && cached.workspacesSig === workspacesSig &&
      Date.now() < cached.expiresAt) return cached.bindings;
    if (retry && generation !== this.groupBindingsGen) return this.groupBindingRows(false);
    const { rows } = await this.scanGroupRows(generation, workspacesSig);
    return retry && generation !== this.groupBindingsGen ? this.groupBindingRows(false) : rows.groups;
  }

  async secretaryGroupBindings(secretaryId: string) {
    const managedGroupIds: string[] = [], coManagedGroupIds: string[] = [];
    for (const group of await this.groupBindingRows()) {
      if (group.secretaryId === secretaryId) managedGroupIds.push(group.workspaceId);
      else if (group.coSecretaryIds?.includes(secretaryId)) coManagedGroupIds.push(group.workspaceId);
    }
    return { managedGroupIds, coManagedGroupIds };
  }

  async secretaryOutboundProjectRoots(secretaryId: string) {
    const { groups } = await this.listGroupRows();
    const projects: string[] = [], excludedProjects: string[] = [];
    for (const group of groups) {
      (hasGroupSecretary(group, secretaryId) ? projects : excludedProjects).push(group.rootPath);
    }
    return { projects, excludedProjects };
  }

  async listGroupRows(workspaces?: readonly WorkspaceEntry[]) {
    if (workspaces) return this.readGroupRows(workspaces);
    const generation = this.groupBindingsGen, workspacesSig = await this.workspacesSignature();
    return (await this.scanGroupRows(generation, workspacesSig)).rows;
  }

  private async readGroupRows(workspaces: readonly WorkspaceEntry[]) {
    const results = await Promise.all(workspaces.map(async entry => {
      const { id: workspaceId } = entry;
      try {
        const { root, workspace } = await this.locationFromEntry(entry);
        const [group, relayIds] = await Promise.all([
          readGroup(root),
          this.relayStore.threadIds(root).catch(() => [] as string[]),
        ]);
        const workspaceMeta = {
          workspaceId,
          description: workspace.description,
          repoCount: workspace.repos.length,
          ...(relayIds.length > 0 ? { hasRelay: true } : {}),
          ...(typeof workspace.archived === 'boolean' ? { workspaceArchived: workspace.archived } : {}),
        };
        if (!group) return { workspaceMeta };
        const valid = groupDocument(group, 'stored');
        const enabledCount = enabledMembers(valid).length;
        const disabledCount = valid.members.length - enabledCount;
        return {
          workspaceMeta: {
            ...workspaceMeta,
            hasGroup: true,
            groupName: valid.name,
            ...(valid.lifecycle ? { groupLifecycle: valid.lifecycle } : {}),
          },
          project: { workspaceId, root, group: valid, sandboxEnabled: workspace.sandbox?.enabled !== false },
          group: {
            workspaceId, name: valid.name, rootPath: root, members: enabledCount,
            ...(valid.avatar ? { avatar: valid.avatar } : {}),
            ...(disabledCount > 0 ? { disabledMembers: disabledCount } : {}),
            ...(valid.lifecycle ? { lifecycle: valid.lifecycle } : {}),
            ...(typeof workspace.archived === 'boolean' ? { workspaceArchived: workspace.archived } : {}),
            ...(valid.secretaryId ? { secretaryId: valid.secretaryId } : {}),
            ...(valid.coSecretaryIds?.length ? { coSecretaryIds: valid.coSecretaryIds } : {}),
            ...(valid.allowNonLeadSecretaryContact === true && { allowNonLeadSecretaryContact: true }),
          },
        };
      } catch (error) {
        const message = isVortexError(error) ? error.message : '无法读取工作区配置，请检查工作区目录与文件权限。';
        return { workspaceMeta: { workspaceId, rootMissing: true }, issue: { workspaceId, message } };
      }
    }));
    const workspaceMetaById = new Map(results.map(result => [result.workspaceMeta.workspaceId, result.workspaceMeta]));
    return {
      groups: results.flatMap(result => result?.group ? [result.group] : []),
      projects: results.flatMap(result => result?.project ? [result.project] : []),
      issues: results.flatMap(result => result?.issue ? [result.issue] : []),
      workspaceMetaById,
    };
  }

  async list() {
    const generation = this.groupBindingsGen;
    const [{ workspaces: rawWorkspaces, catalogIssues: workspaceIssues, rows }, catalog, core, harnesses, tagStore] = await Promise.all([
      this.workspacesSignature().then(signature => this.scanGroupRows(generation, signature)),
      readCatalog(this.home, ['skill', 'mcp', 'combination']),
      this.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list',
        { includeDefault: true, includeResolvedTools: false, includeSystemPrompt: false }),
      this.host.callCapability<{ harnesses: FallbackHarness[] }>('hikoo.core', 'harnesses.list', {})
        .then(result => result?.harnesses).catch(() => undefined),
      readUserTagsFile(this.home).catch(() => ({ specVersion: '1' as const, items: {} })),
    ]);
    const { groups, projects, issues: groupIssues, workspaceMetaById } = rows;
    const workspaces = rawWorkspaces.map(entry => {
      const meta = workspaceMetaById.get(entry.id);
      const userTags = resolveResourceUserTags(tagStore, 'workspace', entry.id);
      const workspaceArchived = meta && 'workspaceArchived' in meta ? meta.workspaceArchived : undefined;
      const groupLifecycle = meta && 'groupLifecycle' in meta ? meta.groupLifecycle : undefined;
      const hasGroup = Boolean(meta && 'hasGroup' in meta && meta.hasGroup);
      const hasRelay = Boolean(meta && 'hasRelay' in meta && meta.hasRelay);
      const groupName = meta && 'groupName' in meta ? meta.groupName : undefined;
      const description = meta && 'description' in meta ? meta.description : undefined;
      const repoCount = meta && 'repoCount' in meta ? meta.repoCount : undefined;
      const rootMissing = Boolean(meta && 'rootMissing' in meta && meta.rootMissing);
      const archived = resolveWorkspaceArchived(
        workspaceArchived !== undefined ? { archived: workspaceArchived } : undefined,
        groupLifecycle,
      );
      return {
        ...entry,
        userTags,
        archived,
        hasGroup,
        ...(hasRelay ? { hasRelay: true } : {}),
        ...(workspaceArchived !== undefined ? { workspaceArchived } : {}),
        ...(groupName ? { groupName } : {}),
        ...(groupLifecycle ? { groupLifecycle } : {}),
        ...(description ? { description } : {}),
        ...(repoCount !== undefined ? { repoCount } : {}),
        ...(rootMissing ? { rootMissing: true } : {}),
      };
    });
    const catalogIssues = new Map([...workspaceIssues, ...catalog.errors, ...core.issues].map(issue => [`${issue.kind}:${issue.file}`, issue]));
    const issues = [...catalogIssues.values(), ...groupIssues];
    const harnessIssues = new Map<string, CoreIdentityIssue>();
    for (const { id, available, granted } of harnesses ?? []) {
      if (!available || granted === false) harnessIssues.set(id, { severity: 'error',
        code: granted === false ? 'HARNESS_UNGRANTED' : 'HARNESS_UNAVAILABLE', details: { harnessId: id } });
    }
    const identities = core.identities.map(({ ref, name, targetId, harnessId, gateway, gatewayName, issues, userTags, pendingSetup,
      avatar, tags, description, accountId, accountPool, permissionMode, model, quotaBuckets, quotaScopeBucket, reasoningEffort, contextWindowTokens, tools,
      default: isDefault, fromMarket, marketCategories }) => {
      const issue = harnessIssues.get(ref.harness ?? harnessId ?? '');
      return {
        ref, name, targetId, harnessId, gateway, gatewayName, userTags, avatar, tags, description, accountId, model, reasoningEffort,
        issues: issue && !issues.some(row => row.code === issue.code) ? [...issues, issue] : issues,
        ...(pendingSetup !== undefined && { pendingSetup }),
        ...(quotaBuckets?.length && { quotaBuckets }),
        ...(quotaScopeBucket && { quotaScopeBucket }), ...(accountPool === true && { accountPool }),
        ...(permissionMode && permissionMode !== 'inherit' && { legacyPermissionMode: permissionMode }),
        contextWindowTokens, tools, default: isDefault, fromMarket, marketCategories,
      };
    });
    const toolSummary = ({ id, name, targetId, digest }: { id: string; name: string; targetId: string; digest: string }) =>
      ({ id, name, targetId, digest });
    const tools = {
      skills: catalog.resources.filter(r => r.kind === 'skill').map(toolSummary),
      mcps: catalog.resources.filter(r => r.kind === 'mcp').map(toolSummary),
      combinations: catalog.resources.filter(r => r.kind === 'combination').map(({ id, name, items }) =>
        ({ id, name, items: items.map(({ kind, id }) => ({ kind, id })) })),
    };
    return { groups, projects, workspaces, identities, tools, defaultRules: DEFAULT_GROUP_RULES, issues, tagStore };
  }

  async identityDetails() {
    const { identities } = await this.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list',
      { includeDefault: true, includeResolvedTools: true, includeSystemPrompt: true });
    return { identities: identities.map(({ ref, systemPrompt, resolvedTools }) => ({
      ref, ...(systemPrompt !== undefined && { systemPrompt }), ...(resolvedTools !== undefined && { resolvedTools }),
    })) };
  }
  private async provisionWorkspace(rawWorkspace: unknown, sandbox?: WorkspaceSandboxPolicy): Promise<{ id: string; name: string; rootPath: string; userTags: string[] }> {
    const value = object(rawWorkspace, 'workspace');
    const name = text(value.name, 'name');
    if (value.rootPath !== undefined && typeof value.rootPath !== 'string') throw invalidArgument('rootPath must be a string.');
    const rootPath = value.rootPath?.trim() || undefined;
    const tags = value.tags === undefined ? undefined : normalizeUserTags(value.tags);
    const suppliedId = typeof value.id === 'string' && !value.id.trim() ? undefined : value.id;
    const generateId = rootPath !== undefined && suppliedId === undefined && !/[a-z0-9]/i.test(name.normalize('NFKD'));
    const input: WorkspaceRegistrationInput = {
      ...parseWithSchema(workspaceTargetFields, value, 'workspace targets'),
      ...(suppliedId === undefined ? {} : { id: id(suppliedId) }),
      name,
      ...(rootPath !== undefined ? { rootPath } : {}),
      repos: (value.repos ?? []) as WorkspaceRepo[],
      ...(tags?.length ? { tags } : {}),
      ...(sandbox && { sandbox }),
    };
    let created: { id: string; rootPath?: string };
    for (let attempt = 1; ; attempt++) {
      if (generateId) input.id = 'ws-' + randomBytes(4).toString('hex');
      try {
        created = await this.registerWorkspace(input);
        break;
      } catch (error) {
        if (!generateId || attempt === 3 || !isVortexError(error) || error.code !== 'ALREADY_EXISTS') throw error;
        // Retry ID collisions only. An existing workspace at the requested root keeps its error.
        await lstat(join(this.home, 'workspaces', input.id + '.json')).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code === 'ENOENT') throw error;
          throw cause;
        });
      }
    }
    const resolvedRoot = created.rootPath ?? (rootPath
      ? await realpath(rootPath).catch(() => rootPath)
      : (await this.location(created.id)).root);
    return { id: created.id, name, rootPath: resolvedRoot, userTags: tags ?? [] };
  }
  async quickCreateWorkspace(p: Document) {
    return this.queue.run(async () => {
      const created = await this.provisionWorkspace(p);
      this.changed(created.id, { groupChanged: true });
      return { ...created, archived: false, hasGroup: false };
    });
  }
  async create(p: Document, validateSecretary?: (id: string) => Promise<void>) {
    const group = groupDocument(p.group);
    const fileScope = parseWithSchema(z.enum(SANDBOX_FILE_SCOPES).optional(), p.fileScope, 'fileScope');
    const sandbox: WorkspaceSandboxPolicy = { fileScope: fileScope ?? 'workspace', enabled: fileScope !== 'full-machine' };
    const initialTask = parseWithSchema(initialTaskSchema.optional(), p.initialTask, 'initialTask');
    if (initialTask?.owner && !enabledMembers(group).some(member => member.id === initialTask.owner))
      throw invalidArgument('The initial task owner must be an enabled member of the new group.');
    for (const member of group.members) {
      requireNewMemberId(member.id);
      member.permissionMode ??= 'inherit';
    }
    return this.queue.run(async () => {
      await validateSecretaryBindings(group, validateSecretary);
      await validateGroupToolConflicts(this.home, group);
      let workspaceId: string;
      if (p.workspaceId !== undefined) {
        if (p.workspace !== undefined) throw invalidArgument('Choose an existing workspace or create one.'); workspaceId = id(p.workspaceId);
      } else {
        ({ id: workspaceId } = await this.provisionWorkspace(p.workspace, fileScope === undefined ? undefined : sandbox));
      }
      const { root, workspace } = await this.location(workspaceId);
      if (await readGroup(root)) throw alreadyExists('Workspace already contains a project group.');
      if ((await this.relayStore.threadIds(root)).length > 0) {
        throw failedPrecondition('该工作区已用于多身份接力工作台，新建项目组请改选或新建独立工作区。', {
          code: 'WORKSPACE_HAS_RELAY_THREADS',
          workspaceId,
        });
      }
      if (workspace.sandbox === undefined || p.workspaceId !== undefined && fileScope !== undefined)
        await writeWorkspaceFile(root, { ...workspace, sandbox: { ...workspace.sandbox, ...sandbox } });
      await writeGroup(root, group);
      this.eventLogs.delete(workspaceId);
      this.changed(workspaceId, { groupChanged: true, secretaryId: group.secretaryId });
      return { workspaceId, group };
    });
  }
  private async registerWorkspace(input: WorkspaceRegistrationInput): Promise<{ id: string; rootPath?: string }> {
    const library = input.targets?.length || input.storageParentDir !== undefined ? { pluginId: 'hikoo.library-of-ai' } : undefined;
    try {
      return await this.host.callCapability<{ id: string; rootPath?: string }>('workspaces', 'workspaces.create', input, library);
    } catch (error) {
      if (!isVortexError(error) || error.code !== 'NOT_FOUND'
        || error.details?.capability !== 'workspaces' || error.details.code !== undefined) throw error;
    }
    const { tags, rootPath, targets, targetMode: _targetMode, storageParentDir, ...workspaceInput } = input;
    if (targets?.length) throw failedPrecondition('创建带目标目录的工作区需要智识库。', { code: 'WORKSPACE_TARGETS_UNAVAILABLE' });
    if (rootPath && !isAbsolute(rootPath)) throw invalidArgument('Workspace root must be absolute.');
    if (rootPath) {
      const candidate = await canonicalSandboxPath(rootPath);
      const locations = await otherWorkspaceLocations(this.home, '');
      const conflict = locations.find(({ root, repositories }) => [root, ...repositories]
        .some(path => isPathWithin(path, candidate) || isPathWithin(candidate, path)));
      if (conflict) throw failedPrecondition('工作区目录与已登记的工作区或仓库重叠。',
        { code: 'WORKSPACE_ROOT_OVERLAP', workspaceId: conflict.workspaceId });
    }
    const { repos } = validateWorkspaceFile({ ...workspaceInput, specVersion: '1', id: workspaceInput.id ?? 'workspace' });
    for (const repo of repos) {
      const result = await runProcess('git', ['rev-parse', '--git-dir'], { cwd: repo.path, timeoutMs: 30_000 });
      if (result.code !== 0 || result.error || result.timedOut)
        throw failedPrecondition('Git repository is unavailable.', { repoId: repo.id, reason: result.error || result.stderr.trim() });
    }
    const afterRegister = tags?.length ? async (id: string) => {
      try { await this.host.callCapability<string[]>('hikoo.core', 'tags.set', { kind: 'workspace', id, tags }); }
      catch (error) {
        await this.host.callCapability('hikoo.core', 'tags.remove', { kind: 'workspace', id }).catch(() => undefined);
        throw error;
      }
    } : undefined;
    const created = rootPath && storageParentDir === undefined
      ? await createWorkspace(this.home, { ...workspaceInput, rootPath, repos }, afterRegister)
      : await createWorkspaceInDefaultDir(this.home, { ...workspaceInput, repos, storageParentDir }, { rootPath, afterRegister });
    return created;
  }
  /** Internal unlocked helper called from ListPrefsStore while holding the global store queue barrier. */
  async syncGroupArchivedFromListPrefs(workspaceId: string, archived: boolean): Promise<{ synced: boolean; groupChanged: boolean }> {
    let loc;
    try { loc = await this.location(workspaceId); }
    catch (error) {
      if (isVortexError(error) && (error.details?.code === 'WORKSPACE_NOT_FOUND' || error.code === 'NOT_FOUND')) {
        return { synced: false, groupChanged: false };
      }
      throw error;
    }
    const { groupChanged } = await this.writeGroupArchiveState(loc.root, loc.workspace, archived);
    if (archived) this.archiveRuntimeHooks?.committed(workspaceId);
    return { synced: true, groupChanged };
  }
  async requireWorkspaceArchivable(workspaceId: string, root: string, hasActiveSessions?: (workspaceId: string) => Promise<boolean>) {
    if (await hasActiveSessions?.(workspaceId)) {
      throw failedPrecondition('工作区存在运行中的成员会话，请先停止后再归档。', { code: 'WORKSPACE_ACTIVE_SESSIONS' });
    }
    const guard = await inspectRelayCleanupGuard(root);
    if (guard.activeThreads.length || guard.activeSubagents.some(run => run.status === 'queued' || run.status === 'running')) {
      throw failedPrecondition('工作区存在活跃的多身份接力线程或子 Agent，请先停止后再归档。', { code: 'RELAY_ACTIVE', ...guard });
    }
  }

  async setWorkspaceArchived(
    workspaceId: unknown,
    archived: boolean,
    options?: { hasActiveSessions?: (workspaceId: string) => Promise<boolean>; standaloneOnly?: boolean },
  ): Promise<{ workspaceId: string; archived: boolean; hasGroup: boolean; groupChanged: boolean }> {
    const key = id(workspaceId);
    return this.queue.run(key, async () => {
      const { root } = await this.location(key);
      if (options?.standaloneOnly && await readGroup(root)) throw workspaceBoundToGroup(key);
      if (archived) await this.requireWorkspaceArchivable(key, root, options?.hasActiveSessions);
      const workspace = await this.readRegisteredWorkspace(root, key);
      if (archived) await this.beforeArchiveWrite(key);
      const { hasGroup, groupChanged, progressChanged } = await this.writeGroupArchiveState(root, workspace, archived);
      if (archived) this.archiveRuntimeHooks?.committed(key);
      if (hasGroup) await this.archiveSyncHandler?.(key, archived);
      this.changed(key, { groupChanged: true, ...(hasGroup && { listPrefsChanged: true }), ...(progressChanged && { progressChanged }) });
      return { workspaceId: key, archived, hasGroup, groupChanged };
    });
  }

  private async writeGroupArchiveState(root: string, workspace: WorkspaceFile, archived: boolean) {
    const raw = archived ? await readGroup(root).catch(() => undefined) : await readGroup(root);
    const group = raw && groupDocument(raw, 'stored');
    const { progress, error } = group && !archived ? await readProgress(root) : { progress: null };
    if (error) throw failedPrecondition(error);
    const progressChanged = progress?.status === 'completed';
    const lifecycle = archived ? 'completed' : 'active';
    const quotaStopped = archived && group?.members.some(member => member.fallbackRun?.stopped);
    const groupChanged = Boolean(group && (group.lifecycle !== lifecycle || quotaStopped));
    const undo: Array<() => Promise<void>> = [];
    const saveWorkspace = async () => {
      if (workspace.archived === archived) return;
      await writeWorkspaceFile(root, { ...workspace, archived });
      undo.push(() => writeWorkspaceFile(root, workspace));
    };
    try {
      if (archived) await saveWorkspace();
      if (raw && group && groupChanged) {
        const members = quotaStopped ? group.members.map(member => member.fallbackRun?.stopped
          ? { ...member, fallbackRun: { ...member.fallbackRun, stopped: undefined } } : member) : group.members;
        await writeGroup(root, { ...group, lifecycle, members });
        undo.push(() => writeGroup(root, raw));
      }
      if (!archived) await saveWorkspace();
      if (progressChanged) await writeProgressPatch(root, { status: 'in_progress' }, 'user', progress);
    } catch (error) {
      const failures: unknown[] = [];
      for (const rollback of undo.reverse()) await rollback().catch(failure => failures.push(failure));
      if (failures.length) throw new AggregateError([error, ...failures], 'Could not restore workspace archive state.');
      throw error;
    }
    return { hasGroup: Boolean(group), groupChanged, progressChanged };
  }
  isDeleting(workspaceId: string): boolean { return this.deletingGroups.has(workspaceId); }
  isArchiving(workspaceId: string): boolean { return this.archivingWorkspaces.has(workspaceId); }

  async withArchiving<T>(workspaces: readonly string[], run: () => Promise<T>): Promise<T> {
    for (const workspaceId of workspaces) this.requireGroupAvailable(workspaceId);
    for (const workspaceId of workspaces) this.archivingWorkspaces.add(workspaceId);
    try { return await run(); }
    finally {
      for (const workspaceId of workspaces) this.archivingWorkspaces.delete(workspaceId);
      if (workspaces.length) this.archiveRuntimeHooks?.released(workspaces);
    }
  }

  requireGroupAvailable(workspaceId: string): void {
    if (this.isDeleting(workspaceId)) throw busy('项目组正在解绑。');
    if (this.isArchiving(workspaceId)) throw busy('工作区正在归档。');
  }

  async delete(workspaceId: string, stopMembers: (memberIds: string[]) => Promise<void>,
    beforeUnlink: (group: ProjectGroup) => Promise<void>, afterUnlink?: () => Promise<void>) {
    this.requireGroupAvailable(workspaceId);
    this.deletingGroups.add(workspaceId);
    try {
      const { group } = await this.project(workspaceId);
      // Member lifecycle operations may themselves wait for the store queue.
      await stopMembers(group.members.map(member => member.id));
      return await this.queue.run(workspaceId, async () => {
        const { group, root } = await this.project(workspaceId);
        await beforeUnlink(group);
        await unlink(workspacePaths(root).group);
        this.invalidateGroupBindings();
        this.eventLogs.delete(workspaceId);
        this.chatReaders.delete(workspaceId);
        await removeOrgChartFile(root).catch(() => undefined);
        await afterUnlink?.();
        this.changed(workspaceId, { groupChanged: true, secretaryId: group.secretaryId });
        return { workspaceId, removed: true };
      });
    } finally {
      this.deletingGroups.delete(workspaceId);
    }
  }
  update(p: Document) {
    return this.updateGroup(p.workspaceId, () => p.group as ProjectGroup);
  }
  async updateGroup(
    workspaceId: unknown,
    change: (current: ProjectGroup) => unknown,
    afterSave?: (context: { snapshot: GroupHistory; previous: ProjectGroup; group: ProjectGroup; removed: string[]; newlyDisabled: string[] }) => Promise<void>,
    options?: { validateSecretary?: (id: string) => Promise<void>; beforeWrite?: (catalog: Catalog, group: ProjectGroup) => Promise<void>;
      stageBindings?: (project: Project, group: ProjectGroup, catalog?: Catalog) => Promise<() => void>;
      authorize?: (previous: ProjectGroup, next: ProjectGroup) => void | Promise<void>;
      onInactiveSaved?: InactiveGroupSaved;
      orgChart?: OrgChartChange;
      when?: (project: Project) => Promise<boolean>; resumeProgressBy?: string; fallbackTransitionMemberId?: string;
      clearFallbackMemberIds?: ReadonlySet<string> },
  ) {
    const key = id(workspaceId);
    return this.queue.run(key, async () => {
      this.requireGroupAvailable(key);
      const project = await this.project(key);
      const { root, workspaceId: registeredId, group: previous } = project;
      if (options?.when && !await options.when(project)) {
        return { workspaceId: registeredId, group: previous, removed: [], newlyDisabled: [], idleActivity: false, idleActivityMembers: [] };
      }
      const next = groupDocument(await change(previous), previous, options?.fallbackTransitionMemberId, options?.clearFallbackMemberIds);
      const coSecretaryIds = coSecretaries(next.coSecretaryIds ?? previous.coSecretaryIds, next.secretaryId);
      if (coSecretaryIds !== undefined) next.coSecretaryIds = coSecretaryIds;
      await options?.authorize?.(previous, next);
      await validateSecretaryBindings(next, options?.validateSecretary);
      let toolSourcesChanged = Boolean(options?.clearFallbackMemberIds?.size) || !isDeepStrictEqual(previous.sharedTools, next.sharedTools);
      const members = next.members.map(m => {
        const old = previous.members.find(old => old.id === m.id);
        if (!old) requireNewMemberId(m.id);
        if (m.disabled !== true && (!old || old.disabled === true || old.identity !== m.identity
          || old.harness !== m.harness || !isDeepStrictEqual(old.tools, m.tools))) toolSourcesChanged = true;
        const merged: ProjectGroupMember = {
          ...old, ...m, permissionMode: m.permissionMode ?? (old ? old.permissionMode : 'inherit'),
        };
        if (merged.permissionMode === undefined) delete merged.permissionMode;
        if (m.memoryMode === undefined) delete merged.memoryMode;
        if (m.identity !== undefined) delete merged.harness; else delete merged.identity;
        if (m.cwd === undefined) delete merged.cwd;
        if (m.disabled !== true) delete merged.disabled;
        if (m.instructions === undefined) delete merged.instructions;
        if (m.tools === undefined) delete merged.tools;
        if (m.overrideName === undefined) delete merged.overrideName;
        if (m.overrideAvatar === undefined) delete merged.overrideAvatar;
        if (m.fallbackIdentities === undefined) delete merged.fallbackIdentities;
        if (m.fallbackIdentityHints === undefined) delete merged.fallbackIdentityHints;
        if (m.fallbackOrigin === undefined) delete merged.fallbackOrigin;
        if (m.fallbackRun === undefined) delete merged.fallbackRun;
        return merged;
      });
      const group: ProjectGroup = { ...previous, ...next, members };
      if (next.avatar === undefined) delete group.avatar;
      if (group.idleWatch?.lanes) {
        const memberIds = new Set(members.map(member => member.id));
        group.idleWatch = { ...group.idleWatch, lanes: group.idleWatch.lanes.map(lane => ({
          ...lane, memberIds: lane.memberIds.filter(memberId => memberIds.has(memberId)),
        })) };
      }
      if (next.patrol === undefined) delete group.patrol;
      if (next.sessionRotation === undefined) delete group.sessionRotation;
      if (next.secretaryId === undefined) delete group.secretaryId;
      if (!coSecretaryIds?.length) delete group.coSecretaryIds;
      if (next.leadFullControl === undefined) delete group.leadFullControl;
      if (next.leadDispatchOnly !== true) delete group.leadDispatchOnly;
      if (next.allowNonLeadSecretaryContact !== true) delete group.allowNonLeadSecretaryContact;
      if (next.sharedTools === undefined) delete group.sharedTools;
      const catalog = toolSourcesChanged ? await validateGroupToolConflicts(this.home, group) :
        options?.beforeWrite ? await readCatalog(this.home) : undefined;
      if (catalog) await options?.beforeWrite?.(catalog, group);
      const saveOrgChart = options?.orgChart && await prepareOrgChartChange({ ...project, group }, options.orgChart);
      const rollbackBindings = await options?.stageBindings?.(project, group, catalog);
      let orgChart: OrgChartGetResult | undefined;
      let progressChanged = false;
      let groupWritten = false;
      try {
        await writeGroup(root, group);
        if (saveOrgChart) {
          try { orgChart = await saveOrgChart(); }
          catch (error) {
            await writeGroup(root, previous);
            throw error;
          }
        }
        this.invalidateGroupBindings();
        groupWritten = true;
        if (group.lifecycle === 'paused' || group.lifecycle === 'completed') options?.onInactiveSaved?.(previous, group);
        const resumeBy = options?.resumeProgressBy ?? (previous.lifecycle && previous.lifecycle !== 'active' ? 'user' : undefined);
        if (group.lifecycle === 'active' && resumeBy) {
          const { progress } = await readProgress(root);
          if (progress?.status === 'completed') {
            await writeProgressPatch(root, { status: 'in_progress' }, resumeBy, progress);
            progressChanged = true;
          }
        }
        const prevLc = previous.lifecycle ?? 'active';
        const nextLc = group.lifecycle ?? 'active';
        if (nextLc !== prevLc && (nextLc === 'completed' || prevLc === 'completed')) {
          const nextArchived = nextLc === 'completed';
          const wsDoc = await readWorkspaceFile(root).catch(() => undefined);
          if (wsDoc && wsDoc.archived !== nextArchived) {
            await writeWorkspaceFile(root, { ...wsDoc, archived: nextArchived });
          }
          await this.archiveSyncHandler?.(registeredId, nextArchived);
        } else if (nextLc !== 'completed') {
          const wsDoc = await readWorkspaceFile(root).catch(() => undefined);
          if (wsDoc?.archived === true) {
            await writeWorkspaceFile(root, { ...wsDoc, archived: false });
            await this.archiveSyncHandler?.(registeredId, false);
          }
        }
      } catch (error) {
        rollbackBindings?.();
        if (groupWritten) this.changed(registeredId, { groupChanged: true, secretaryId: group.secretaryId });
        throw error;
      }
      this.changed(registeredId, { groupChanged: true, secretaryId: group.secretaryId,
        ...(orgChart && { orgChartChanged: true }), ...(progressChanged && { progressChanged }) });
      const removed = previous.members.filter(m => !next.members.some(n => n.id === m.id)).map(m => m.id);
      const newlyDisabled = members
        .filter(m => m.disabled === true && previous.members.find(old => old.id === m.id)?.disabled !== true)
        .map(m => m.id);
      if (afterSave) {
        const snapshot = await this.history({ workspaceId: registeredId, root, group });
        await afterSave({ snapshot, previous, group, removed, newlyDisabled });
      }
      const before = idleSettings(previous), after = idleSettings(group);
      const globalIdleActivity = (group.lifecycle ?? 'active') !== (previous.lifecycle ?? 'active')
        || before.enabled !== after.enabled || before.mode !== after.mode || before.leadMinutes !== after.leadMinutes
        || before.escalateMinutes !== after.escalateMinutes || previous.leadMemberId !== group.leadMemberId;
      const changedMembers = members.filter(member => {
        const old = previous.members.find(candidate => candidate.id === member.id);
        return !old || (member.disabled === true) !== (old.disabled === true);
      }).map(member => member.id);
      const idleActivityMembers = globalIdleActivity ? undefined : [...removed, ...changedMembers];
      const idleActivity = globalIdleActivity || removed.length > 0 || changedMembers.length > 0 || !isDeepStrictEqual(before.lanes, after.lanes);
      return { workspaceId: registeredId, group, removed, newlyDisabled, idleActivity, idleActivityMembers, ...(orgChart && { orgChart }) };
    });
  }
  // Callers hold the store queue while changing secretary bindings.
  async setSecretaryBindings(project: Project, { secretaryId, coSecretaryIds }: SecretaryBindings) {
    const group = { ...project.group };
    if (secretaryId === undefined) delete group.secretaryId;
    else group.secretaryId = secretaryId;
    const assistants = coSecretaries(coSecretaryIds, secretaryId);
    if (assistants?.length) group.coSecretaryIds = assistants;
    else delete group.coSecretaryIds;
    await writeGroup(project.root, group);
    this.changed(project.workspaceId, { groupChanged: true, secretaryId });
  }

  append(snapshot: GroupHistory, input: EventInput, eventId: string = randomUUID()) {
    return this.appendAt(snapshot, input, eventId, snapshot);
  }
  appendEvent(project: Project, input: EventInput, eventId: string = randomUUID()) {
    return this.appendAt(project, input, eventId);
  }
  appendSystemNotice(project: Project, text: string, to?: string, reason?: string): Promise<Message>;
  appendSystemNotice(project: Project, text: string, to: string, reason: string, shouldWrite: () => boolean): Promise<Message | undefined>;
  async appendSystemNotice(project: Project, text: string, to?: string, reason?: string, shouldWrite?: () => boolean) {
    const messageId = randomUUID();
    const message = await this.appendAt(project, {
      type: 'message', from: 'system', text, mentions: to ? [to] : [], rootUserMessageId: messageId,
    }, messageId, undefined, shouldWrite) as Message | undefined;
    if (!message) return;
    if (to) await this.appendEvent(project, { type: 'delivery', messageId, to, auto: false, status: 'queued', reason });
    return message;
  }
  private appendAt(project: Project, input: EventInput, eventId: string, snapshot?: GroupHistory): Promise<GroupEvent>;
  private appendAt(project: Project, input: EventInput, eventId: string, snapshot: GroupHistory | undefined,
    shouldWrite?: () => boolean): Promise<GroupEvent | undefined>;
  private async appendAt(project: Project, input: EventInput, eventId: string, snapshot?: GroupHistory, shouldWrite?: () => boolean) {
    const file = workspacePaths(project.root).events;
    const event = await withAppendLock(project.root, async () => {
      const log = snapshot ? await this.eventLog(snapshot) : await this.eventLog(project, false);
      const lastSeq = log ? (log.events.at(-1)?.seq ?? 0) : await this.lastEventSeq(project);
      if (snapshot && log && snapshot.events.at(-1) !== log.events.at(-1)) snapshot.events = log.events.slice();
      const event: GroupEvent = { ...input, seq: lastSeq + 1, id: eventId, ts: new Date().toISOString() };
      if (shouldWrite && !shouldWrite()) return;
      await appendEvent(file, event);
      if (log) {
        log.size = await fileSize(file);
        log.append(event);
      }
      snapshot?.events.push(event);
      return event;
    });
    if (event) this.changed(project.workspaceId, { chatChanged: true, eventType: event.type, lastActivityAt: event.ts });
    return event;
  }
  changed(workspaceId: string, details?: { idleAlert?: boolean; docsChanged?: boolean; progressChanged?: boolean; secretaryChanged?: boolean; groupChanged?: boolean; secretaryId?: string; listPrefsChanged?: boolean; orgChartChanged?: boolean;
    cliGroupsChanged?: boolean;
    chatChanged?: boolean; filesChanged?: boolean; eventType?: GroupEvent['type']; lastActivityAt?: string }) {
    if (details?.groupChanged === true) this.invalidateGroupBindings();
    const payload = { workspaceId, ...details };
    if (this.emitChanged) this.emitChanged(payload);
    else this.host.emitEvent('hikoo.as-ai-has-written.changed', payload);
  }
}
