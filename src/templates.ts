import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { alreadyExists, conflict, failedPrecondition, invalidArgument, isExecutionPermissionMode, isValidHikooId,
  MARKET_MARKER, notFound, type MarketProvenance } from '@hikoo-core/ai-law-contracts';
import { checkId, configDigest, normalizeUserTags, object, readMarketAdoptedIds, readUserTagsFile, resolveResourceUserTags,
  type Document, type Selection } from '@hikoo-core/ai-scroll-spec';
import { parseWithSchema, readJsonFile, SerialQueue, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { marketProvenanceSchema, storedFallbackConfigSchema } from './contract.js';
import { sanitizePortableOrgChart, type OrgChartDocument } from './org-chart.js';
import { memberRef } from './rules.js';
import { groupDocument, type ProjectGroup } from './store.js';
import { parseFallbackIdentityHints, parseMarketIdentityHint } from './market-identity-match.js';

const portableTools = (tools: Selection[]) => tools.map(({ kind, id, version }) =>
  ({ kind, id, ...(version === undefined ? {} : { version }) }));

export function extractPortableGroupTemplate(group: ProjectGroup) {
  const { name, avatar, leadMemberId, rules, sharedTools, patrol, leadDispatchOnly, allowNonLeadSecretaryContact, fallback } = group;
  const idleWatch = group.idleWatch && { ...group.idleWatch };
  if (idleWatch?.lanes) {
    const disabledIds = new Set(group.members.filter(member => member.disabled === true).map(member => member.id));
    idleWatch.lanes = idleWatch.lanes.map(lane => ({ ...lane, memberIds: lane.memberIds.filter(id => !disabledIds.has(id)) }));
  }
  return {
    name, leadMemberId, rules,
    ...(avatar === undefined ? {} : { avatar }),
    ...(leadDispatchOnly === true && { leadDispatchOnly }),
    ...(allowNonLeadSecretaryContact === true && { allowNonLeadSecretaryContact }),
    ...(sharedTools?.length ? { sharedTools: portableTools(sharedTools) } : {}),
    ...(patrol && { patrol: { ...patrol } }),
    ...(idleWatch && { idleWatch }),
    ...(fallback && { fallback: { ...fallback } }),
    members: group.members.filter(member => member.disabled !== true).map(member => {
      const { id, name, role, overrideName, overrideAvatar, instructions, tools, identityHint, recommendedHarness, permissionMode, memoryMode,
        fallbackIdentities, fallbackOrigin } = member;
      const fallbackIdentityHints = parseFallbackIdentityHints(member.fallbackIdentityHints, fallbackIdentities ?? []);
      return {
        id, name, role, ...(fallbackOrigin ?? memberRef(member)),
        ...(identityHint && { identityHint }),
        ...(recommendedHarness && { recommendedHarness }),
        ...(permissionMode && permissionMode !== 'inherit' && { permissionMode }),
        ...(memoryMode === 'stateless' && { memoryMode }),
        ...(fallbackIdentities && { fallbackIdentities: [...fallbackIdentities] }),
        ...(fallbackIdentityHints && { fallbackIdentityHints }),
        ...(overrideName === undefined ? {} : { overrideName }),
        ...(overrideAvatar === undefined ? {} : { overrideAvatar }),
        ...(instructions?.trim() ? { instructions } : {}),
        ...(tools?.length ? { tools: portableTools(tools) } : {}),
      };
    }),
  };
}

export const templateMetadataSchema = z.object({
  description: z.string().trim().optional(),
  categories: z.array(z.string()).optional(),
  source: z.enum(['local', 'market']).optional(),
  orgChart: z.unknown().optional(),
  [MARKET_MARKER]: marketProvenanceSchema.optional(),
});
type TemplateMetadata = Omit<z.output<typeof templateMetadataSchema>, 'orgChart'> & {
  orgChart?: OrgChartDocument;
};

function extractOrgChart(raw: unknown, group: ProjectGroup): OrgChartDocument | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return sanitizePortableOrgChart((raw as Record<string, unknown>).orgChart, group);
}

export type GroupTemplateRecord = ReturnType<typeof extractPortableGroupTemplate> & TemplateMetadata & {
  specVersion: '1';
  updatedAt: string;
};
export type TemplateIssue = { id?: string; file: string; message: string };
export type ListedTemplate = GroupTemplateRecord & {
  id: string; userTags: string[]; marketCategories?: string[]; market?: MarketProvenance;
};
const statIfPresent = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
});

async function createTemplateFile(path: string, document: Document) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(document, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await link(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

function readTemplate(value: unknown): GroupTemplateRecord {
  const document = object(value, 'template');
  const { specVersion, updatedAt } = document;
  if (typeof specVersion !== 'string' || !/^1(?:\.\d+){0,2}$/.test(specVersion)
    || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
    throw invalidArgument('Invalid group template metadata.');
  }
  const { orgChart: _rawOrgChart, ...metadata } = parseWithSchema(templateMetadataSchema, value, 'group template metadata');
  const fallback = parseWithSchema(storedFallbackConfigSchema.optional(), document.fallback, 'group template fallback');
  const parsedGroup = groupDocument({ ...document, fallback });
  const orgChart = extractOrgChart(value, parsedGroup);
  return {
    specVersion: '1', updatedAt, ...metadata, source: metadata[MARKET_MARKER] ? 'market' : metadata.source ?? 'local',
    ...(orgChart ? { orgChart } : {}),
    ...extractPortableGroupTemplate(parsedGroup),
  };
}

const excludedFields = ['members[].harness', 'members[].recommendedHarness'] as const;

function marketTemplateFields(document: Document) {
  const portable = { ...document };
  for (const field of ['id', 'source', 'createdAt', 'updatedAt', 'userTags', 'localCategories',
    'workspaceId', 'secretaryId', 'coSecretaryIds', 'lifecycle', MARKET_MARKER]) delete portable[field];
  return portable;
}

export class GroupTemplates {
  private readonly queue = new SerialQueue();
  constructor(readonly home: string, private readonly writeUserTags?: (id: string, tags: string[]) => Promise<string[]>) {}

  private async directory(create = false) {
    const parent = join(this.home, 'templates'), dir = join(parent, 'groups');
    for (const path of [parent, dir]) {
      let info = await statIfPresent(path);
      if (!info && create) {
        await mkdir(path, { recursive: true, mode: 0o700 });
        info = await lstat(path);
      }
      if (!info) return;
      if (!info.isDirectory()) throw failedPrecondition('Expected a real group template directory.');
    }
    return dir;
  }

  private async read(dir: string, id: string) {
    const path = join(dir, checkId(id) + '.json'), info = await statIfPresent(path);
    if (!info) throw notFound('Group template not found.');
    if (!info.isFile()) throw failedPrecondition('Expected a regular group template file.');
    return readTemplate(await readJsonFile(path));
  }

  async get(id: string) {
    const dir = await this.directory();
    if (!dir) throw notFound('Group template not found.');
    return this.read(dir, id);
  }

  setUserTags(id: string, tags: string[]) {
    return this.queue.run(async () => {
      await this.get(id);
      return this.writeUserTags?.(id, normalizeUserTags(tags));
    });
  }

  async has(id: string) {
    const dir = await this.directory();
    return !!dir && !!(await statIfPresent(join(dir, checkId(id) + '.json')));
  }

  async list() {
    const templates: ListedTemplate[] = [], issues: TemplateIssue[] = [];
    try {
      const [dir, tagStore] = await Promise.all([this.directory(), readUserTagsFile(this.home)]);
      if (!dir) return { templates, issues };
      const [files, adopted] = await Promise.all([
        readdir(dir).then(list => list.filter(file => file.endsWith('.json')).sort()),
        readMarketAdoptedIds(this.home),
      ]);
      const results = await Promise.all(files.map(async file => {
        const id = file.slice(0, -5);
        try {
          const row = await this.read(dir, id);
          const market = row[MARKET_MARKER];
          const fromMarket = Boolean(market || row.source === 'market' || adopted.groupTemplate.has(id));
          const marketCategories = market?.marketCategories ?? (fromMarket ? row.categories : undefined);
          return { template: {
            id, ...row, source: fromMarket ? 'market' as const : row.source, userTags: resolveResourceUserTags(tagStore, 'template', id),
            ...(market && { market }), ...(marketCategories && { marketCategories }),
          } };
        } catch (error) {
          return { issue: { ...(isValidHikooId(id) ? { id } : {}), file, message: String(error) } };
        }
      }));
      for (const { template, issue } of results) {
        if (issue) issues.push(issue);
        else templates.push(template);
      }
    } catch (error) {
      issues.push({ file: 'templates/groups', message: String(error) });
    }
    return { templates, issues };
  }

  save(input: { id?: string; group: unknown; description?: string; userTags?: string[]; create?: boolean },
    { onOverwrite, replaceIdentityHints = false }: { onOverwrite?: () => Error; replaceIdentityHints?: boolean } = {}) {
    return this.queue.run(async () => {
      const parsedGroup = groupDocument(input.group);
      const group = extractPortableGroupTemplate(parsedGroup);
      const { description } = parseWithSchema(templateMetadataSchema, input, 'group template metadata');
      const userTags = input.userTags === undefined ? undefined : normalizeUserTags(input.userTags);
      let id = input.id === undefined
        ? group.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-|-$/g, '')
        : checkId(input.id);
      const dir = (await this.directory(true))!;
      if (input.id === undefined && (!isValidHikooId(id) || await statIfPresent(join(dir, id + '.json')))) {
        do { id = 'tpl-' + randomUUID().slice(0, 8); } while (await statIfPresent(join(dir, id + '.json')));
      }
      const path = join(dir, checkId(id) + '.json'), info = await statIfPresent(path);
      if (info && input.create) throw alreadyExists('Group template ID already exists.', { code: 'TEMPLATE_ID_EXISTS', id });
      if (info && onOverwrite) throw onOverwrite();
      if (info && !info.isFile()) throw failedPrecondition('Expected a regular group template file.');
      const prior = info ? object(await readJsonFile(path), 'group template') : undefined;
      const previous = prior && parseWithSchema(templateMetadataSchema, prior, 'group template metadata');
      if (Array.isArray(prior?.members)) {
        const previousMembers = new Map((prior.members as ProjectGroup['members']).map(member => [member.id, member]));
        group.members = group.members.map(member => {
          const previous = previousMembers.get(member.id);
          const identityHint = member.identityHint ?? (replaceIdentityHints ? undefined : parseMarketIdentityHint(previous?.identityHint));
          const recommendedHarness = member.recommendedHarness ?? previous?.recommendedHarness;
          const fallbackIdentityHints = parseFallbackIdentityHints(
            member.fallbackIdentityHints ?? previous?.fallbackIdentityHints,
            member.fallbackIdentities ?? [],
          );
          return { ...member, ...(identityHint && { identityHint }),
            ...(isValidHikooId(recommendedHarness) && { recommendedHarness }),
            ...(fallbackIdentityHints && { fallbackIdentityHints }) };
        });
      }
      const market = previous?.[MARKET_MARKER];
      const sourceMarket = !market && previous?.source === 'market';
      const incomingHasOrgChart = Boolean(
        input.group && typeof input.group === 'object' && !Array.isArray(input.group)
        && Object.hasOwn(input.group as Record<string, unknown>, 'orgChart'),
      );
      const resolvedOrgChart = incomingHasOrgChart
        ? extractOrgChart(input.group, parsedGroup)
        : sanitizePortableOrgChart(previous?.orgChart, parsedGroup);
      const template: GroupTemplateRecord = {
        specVersion: '1', updatedAt: new Date().toISOString(), source: market ? 'market' : previous?.source ?? 'local',
        ...(description ? { description } : {}), ...(market && { [MARKET_MARKER]: market }),
        ...(sourceMarket && previous?.categories && { categories: previous.categories }),
        ...(resolvedOrgChart ? { orgChart: resolvedOrgChart } : {}),
        ...group,
      };
      if (input.create || onOverwrite) {
        try { await createTemplateFile(path, template); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw onOverwrite?.() ?? alreadyExists('Group template ID already exists.', { code: 'TEMPLATE_ID_EXISTS', id });
          throw error;
        }
      } else await writeJsonAtomic(path, template, { mode: 0o600 });
      let savedUserTags: string[] | undefined;
      if (userTags !== undefined) {
        try {
          savedUserTags = await this.writeUserTags?.(id, userTags);
        } catch (error) {
          if (prior) await writeJsonAtomic(path, prior, { mode: 0o600 });
          else await unlink(path);
          throw error;
        }
      }
      return { id, template, ...(savedUserTags !== undefined && { userTags: savedUserTags }) };
    });
  }

  private async marketSnapshot(path: string): Promise<{ document: Document; revision: string } | undefined> {
    const info = await statIfPresent(path);
    if (!info) return;
    if (!info.isFile()) throw failedPrecondition('Expected a regular group template file.');
    const document = object(await readJsonFile(path), 'group template');
    const { fallback } = readTemplate(document);
    return { document: { ...document, ...(fallback && { fallback }) }, revision: configDigest({ ...document, updatedAt: undefined }) };
  }

  async marketExport(id: string) {
    const dir = await this.directory();
    const current = dir ? await this.marketSnapshot(join(dir, checkId(id) + '.json')) : undefined;
    if (!current) return { exists: false, revision: null, document: null, excludedFields };
    const members = (current.document.members as Document[]).map(({ harness: _harness, recommendedHarness: _recommendation, permissionMode, ...member }) => ({
      ...member, ...(isExecutionPermissionMode(permissionMode) && permissionMode !== 'inherit' && { permissionMode }),
    }));
    return { exists: true, revision: current.revision, document: { ...marketTemplateFields(current.document), members }, excludedFields };
  }

  marketApply({ id, document, expectedRevision, initialMemberHarnesses, recommendedMemberHarnesses, applyRecommendedPermissions = false }: {
    id: string; document: Document; expectedRevision: string | null; initialMemberHarnesses?: Record<string, string>;
    recommendedMemberHarnesses?: Record<string, string>; applyRecommendedPermissions?: boolean;
  }) {
    return this.queue.run(async () => {
      const filename = checkId(id) + '.json';
      const dir = await this.directory();
      const previous = dir ? await this.marketSnapshot(join(dir, filename)) : undefined;
      if ((previous?.revision ?? null) !== expectedRevision) throw conflict('Group template changed after preview.');
      if (!Array.isArray(document.members)) throw invalidArgument('Group template members must be an array.');
      const previousMembers = new Map((previous?.document.members as Document[] | undefined)?.map(member => [member.id, member]));
      const members = document.members.map(value => {
        const { harness: packageHarness, recommendedHarness: _fromPackage, permissionMode, ...member } = object(value, 'template member');
        if (permissionMode !== undefined && !isExecutionPermissionMode(permissionMode)) throw invalidArgument('Invalid member.permissionMode.');
        const memberId = checkId(member.id);
        const previous = previousMembers.get(memberId);
        const localPermissionMode = previous ? previous.permissionMode
          : (permissionMode === 'read-only' || applyRecommendedPermissions) ? permissionMode ?? 'inherit' : 'inherit';
        if (localPermissionMode !== undefined) member.permissionMode = localPermissionMode;
        const harness = previous ? previous.harness : initialMemberHarnesses?.[memberId];
        if (harness !== undefined) {
          delete member.identity;
          return { ...member, harness, recommendedHarness: previous?.recommendedHarness };
        }
        if (member.identity !== undefined) return member;
        if (previous?.identity !== undefined) return { ...member, identity: previous.identity };
        const targetId = recommendedMemberHarnesses?.[memberId] ?? packageHarness;
        return targetId === undefined ? member : { ...member, harness: targetId, recommendedHarness: targetId };
      });
      const draft = { ...marketTemplateFields(document), members };
      const group = groupDocument(draft);
      const { description, categories } = parseWithSchema(templateMetadataSchema, draft, 'group template metadata');
      const record = {
        ...group, specVersion: '1', description, categories, orgChart: extractOrgChart(draft, group),
        source: 'market', updatedAt: new Date().toISOString(), [MARKET_MARKER]: previous?.document[MARKET_MARKER],
      };
      const path = join(dir ?? (await this.directory(true))!, filename);
      if (previous) await writeJsonAtomic(path, record, { mode: 0o600 });
      else {
        try { await createTemplateFile(path, record); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict('Group template already exists.');
          throw error;
        }
      }
      return { revision: configDigest({ ...record, updatedAt: undefined }) };
    });
  }

  delete(id: string) {
    return this.queue.run(async () => {
      checkId(id);
      const dir = await this.directory();
      const path = dir && join(dir, id + '.json'), info = path ? await statIfPresent(path) : undefined;
      if (!path || !info) throw notFound('Group template not found.');
      if (!info.isFile()) throw failedPrecondition('Expected a regular group template file.');
      await unlink(path);
      return { deleted: true };
    });
  }
}
