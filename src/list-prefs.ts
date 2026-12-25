import { join } from 'node:path';
import { invalidArgument, isValidHikooId, isVortexError } from '@hikoo-core/ai-law-contracts';
import { readJsonValidated, SerialQueue, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { LIST_PREFS_SECTION_IDS, PLUGIN_ID, type ListPrefs, type SidebarSortableSectionId } from './contract.js';
import type { RelayThreadRef } from './relay-types.js';
import type { GroupStore } from './store.js';

export { LIST_PREFS_SECTION_IDS, type ListPrefs, type SidebarSortableSectionId } from './contract.js';

const LIST_PREFS_ITEM_KINDS = ['secretary', 'group', 'relay', 'cli'] as const;
const listKey = z.string().refine(key => {
  const [kind, ...ids] = key.split(':');
  return ids.length === (kind === 'relay' ? 2 : 1)
    && LIST_PREFS_ITEM_KINDS.some(itemKind => itemKind === kind)
    && ids.every(isValidHikooId);
}, 'Invalid list preference key.');

const sectionId = z.enum(LIST_PREFS_SECTION_IDS);
const storedPrefs = z.object({
  specVersion: z.string().regex(/^1(?:\.\d+){0,2}$/),
  pinned: z.array(listKey).default([]),
  archived: z.array(listKey).default([]),
  sectionOrder: z.unknown().optional(),
});

function normalizeSectionOrder(value: unknown): SidebarSortableSectionId[] {
  const order = new Set<SidebarSortableSectionId>();
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = sectionId.safeParse(item);
      if (parsed.success) order.add(parsed.data);
    }
  }
  for (const id of LIST_PREFS_SECTION_IDS) order.add(id);
  return [...order];
}

export const listPrefsSetInput = z.strictObject({
  key: listKey, pinned: z.boolean().optional(), archived: z.boolean().optional(), stopActive: z.boolean().optional(),
}).refine(({ pinned, archived }) => pinned !== undefined || archived !== undefined, 'Set pinned or archived.');
export const listPrefsSetManyInput = z.strictObject({ items: z.array(listPrefsSetInput).min(1) })
  .refine(({ items }) => new Set(items.map(({ key }) => key)).size === items.length, 'List preference keys must be unique.');
export const listPrefsSetSectionOrderInput = z.strictObject({
  sectionOrder: z.array(sectionId).length(LIST_PREFS_SECTION_IDS.length)
    .refine(order => new Set(order).size === order.length, 'Section IDs must be unique.'),
});

export class ListPrefsStore {
  private readonly file: string;
  private readonly fileQueue = new SerialQueue();

  constructor(
    private readonly store: GroupStore,
    dataDir: string,
    private readonly onGroupArchiveSynced?: (workspaceId: string, archived: boolean) => Promise<void> | void,
    private readonly hasActiveSessions?: (workspaceId: string) => Promise<boolean>,
    private readonly prepareWorkspaceArchive?: (workspaceId: string, stopActive?: boolean) => Promise<void>,
    private readonly archiveRelays?: (items: Array<RelayThreadRef & { stopActive?: boolean }>, save: () => Promise<ListPrefs>) => Promise<ListPrefs>,
  ) {
    this.file = join(dataDir || join(store.home, 'data', PLUGIN_ID), 'list-prefs.json');
  }

  private async readUnlocked(): Promise<ListPrefs> {
    const saved = await readJsonValidated(this.file, storedPrefs);
    const pinned = new Set(saved?.pinned);
    const archived = new Set(saved?.archived.filter(key => !pinned.has(key)));
    return { pinned: [...pinned], archived: [...archived], sectionOrder: normalizeSectionOrder(saved?.sectionOrder) };
  }

  read(): Promise<ListPrefs> {
    return this.fileQueue.run(() => this.readUnlocked());
  }

  private async saveUnlocked(prefs: ListPrefs, emit = true) {
    await writeJsonAtomic(this.file, { specVersion: '1', ...prefs }, { mode: 0o600 });
    if (emit) this.store.changed('', { listPrefsChanged: true });
    return prefs;
  }

  setSectionOrder(sectionOrder: SidebarSortableSectionId[]): Promise<ListPrefs> {
    return this.fileQueue.run(async () => this.saveUnlocked({ ...await this.readUnlocked(), sectionOrder }));
  }

  /**
   * Synchronizes a single group's archived preference directly under `fileQueue` (safe to invoke
   * from inside `store.updateGroup` or `setWorkspaceArchived` without re-entering `store.queue`).
   */
  syncGroupArchived(workspaceId: string, archived: boolean, emit = false): Promise<ListPrefs> {
    const key = 'group:' + workspaceId;
    return this.fileQueue.run(async () => {
      const current = await this.readUnlocked();
      const pinned = new Set(current.pinned), archivedKeys = new Set(current.archived);
      let changed = false;
      if (archived) {
        if (pinned.delete(key)) changed = true;
        if (!archivedKeys.has(key)) { archivedKeys.add(key); changed = true; }
      } else {
        if (archivedKeys.delete(key)) changed = true;
      }
      if (!changed) return current;
      return this.saveUnlocked({ ...current, pinned: [...pinned], archived: [...archivedKeys] }, emit);
    });
  }

  set(item: z.output<typeof listPrefsSetInput>) { return this.setMany([item]); }

  private async requireArchivable(workspaceId: string) {
    const location = await this.store.location(workspaceId).catch(error => {
      if (!isVortexError(error) || (error.code !== 'NOT_FOUND' && error.details?.code !== 'WORKSPACE_NOT_FOUND')) throw error;
    });
    if (location) await this.store.requireWorkspaceArchivable(workspaceId, location.root, this.hasActiveSessions);
    return location !== undefined;
  }

  private async prepareArchiveWrites(workspaceIds: readonly string[]) {
    const found: string[] = [];
    for (const workspaceId of workspaceIds) if (await this.requireArchivable(workspaceId)) found.push(workspaceId);
    for (const workspaceId of found) await this.store.beforeArchiveWrite(workspaceId);
  }

  private async prepareArchive(workspaceId: string, stopActive?: boolean) {
    if (!this.prepareWorkspaceArchive) return this.requireArchivable(workspaceId);
    await this.prepareWorkspaceArchive(workspaceId, stopActive);
  }

  async archiveCompleted() {
    const pending = await this.store.queue.run(async () => {
      const { groups } = await this.store.listGroupRows();
      const prefs = await this.read();
      return groups.filter(row => row.lifecycle === 'completed' && !prefs.archived.includes('group:' + row.workspaceId))
        .map(row => row.workspaceId);
    });
    return this.store.withArchiving(pending, async () => {
      const { groups } = await this.store.listGroupRows();
      const ready = groups.filter(row => row.lifecycle === 'completed' && pending.includes(row.workspaceId)).map(row => row.workspaceId);
      for (const workspaceId of ready) await this.prepareArchive(workspaceId);
      return this.store.queue.run(async () => {
        await this.prepareArchiveWrites(ready);
        const result = await this.fileQueue.run(async () => {
          const prefs = await this.readUnlocked();
          const pinned = new Set(prefs.pinned), archivedKeys = new Set(prefs.archived);
          const archived = ready.flatMap(workspaceId => {
            const key = 'group:' + workspaceId;
            if (archivedKeys.has(key)) return [];
            archivedKeys.add(key);
            return [{ workspaceId, key, wasPinned: pinned.delete(key) }];
          });
          const saved = archived.length ? await this.saveUnlocked({ ...prefs, pinned: [...pinned], archived: [...archivedKeys] }) : prefs;
          return { prefs: saved, archived };
        });
        for (const { workspaceId } of result.archived) await this.store.syncGroupArchivedFromListPrefs(workspaceId, true);
        return { prefs: result.prefs, archived: result.archived.map(({ key, wasPinned }) => ({ key, wasPinned })) };
      });
    });
  }

  async setMany(items: z.output<typeof listPrefsSetManyInput>['items']) {
    if (items.some(({ pinned, archived }) => pinned && archived))
      throw invalidArgument('A list item cannot be pinned and archived.');
    const archives = items.filter(({ key, archived }) => archived === true && key.startsWith('group:'))
      .map(({ key, stopActive }) => ({ workspaceId: key.slice('group:'.length), stopActive }));
    const relays = items.filter(({ key, archived }) => archived === true && key.startsWith('relay:'))
      .map(({ key, stopActive }) => {
        const [, workspaceId, threadId] = key.split(':');
        return { workspaceId, threadId, stopActive };
      });
    return this.store.withArchiving(archives.map(({ workspaceId }) => workspaceId), async () => {
      for (const { workspaceId, stopActive } of archives) if (!stopActive) await this.prepareArchive(workspaceId);
      const save = async () => {
        for (const { workspaceId, stopActive } of archives) if (stopActive) await this.prepareArchive(workspaceId, true);
        return this.saveItems(items, archives);
      };
      return relays.length && this.archiveRelays ? this.archiveRelays(relays, save) : save();
    });
  }

  private async saveItems(items: z.output<typeof listPrefsSetManyInput>['items'], archives: Array<{ workspaceId: string }>) {
    const synced: Array<{ workspaceId: string; archived: boolean }> = [];
    const saved = await this.store.queue.run(async () => {
      await this.prepareArchiveWrites(archives.map(({ workspaceId }) => workspaceId));
      const prefs = await this.fileQueue.run(async () => {
        const current = await this.readUnlocked();
        const pinnedKeys = new Set(current.pinned), archivedKeys = new Set(current.archived);
        for (const { key, pinned, archived } of items) {
          if (pinned === true) pinnedKeys.add(key);
          else if (pinned === false || archived === true) pinnedKeys.delete(key);
          if (archived === true) archivedKeys.add(key);
          else if (archived === false || pinned === true) archivedKeys.delete(key);
        }
        return this.saveUnlocked({ ...current, pinned: [...pinnedKeys], archived: [...archivedKeys] });
      });
      for (const { key, archived } of items) {
        if (typeof archived !== 'boolean' || !key.startsWith('group:')) continue;
        const workspaceId = key.slice('group:'.length);
        const res = await this.store.syncGroupArchivedFromListPrefs(workspaceId, archived);
        if (res.synced) synced.push({ workspaceId, archived });
      }
      return prefs;
    });
    for (const item of synced) {
      await this.onGroupArchiveSynced?.(item.workspaceId, item.archived);
    }
    return saved;
  }

  remove(key: string) {
    return this.store.queue.run(() =>
      this.fileQueue.run(async () => {
        const current = await this.readUnlocked(), { pinned, archived } = current;
        if (pinned.includes(key) || archived.includes(key)) {
          await this.saveUnlocked({ ...current, pinned: pinned.filter(item => item !== key), archived: archived.filter(item => item !== key) });
        }
      }),
    );
  }
}
