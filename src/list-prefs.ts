import { join } from 'node:path';
import { invalidArgument, isValidHikooId, isVortexError } from '@hikoo-core/ai-law-contracts';
import { readJsonValidated, SerialQueue, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { PLUGIN_ID } from './contract.js';
import type { GroupStore } from './store.js';

const listKey = z.string().refine(key => {
  const [kind, ...ids] = key.split(':');
  return ids.length === (kind === 'relay' ? 2 : 1)
    && (kind === 'group' || kind === 'secretary' || kind === 'relay')
    && ids.every(isValidHikooId);
}, 'Invalid list preference key.');

const storedPrefs = z.object({
  specVersion: z.string().regex(/^1(?:\.\d+){0,2}$/),
  pinned: z.array(listKey).default([]),
  archived: z.array(listKey).default([]),
});

export type ListPrefs = { pinned: string[]; archived: string[] };

export const listPrefsSetInput = z.strictObject({
  key: listKey, pinned: z.boolean().optional(), archived: z.boolean().optional(),
}).refine(({ pinned, archived }) => pinned !== undefined || archived !== undefined, 'Set pinned or archived.');
export const listPrefsSetManyInput = z.strictObject({ items: z.array(listPrefsSetInput).min(1) })
  .refine(({ items }) => new Set(items.map(({ key }) => key)).size === items.length, 'List preference keys must be unique.');

export class ListPrefsStore {
  private readonly file: string;
  private readonly fileQueue = new SerialQueue();

  constructor(
    private readonly store: GroupStore,
    dataDir: string,
    private readonly onGroupArchiveSynced?: (workspaceId: string, archived: boolean) => Promise<void> | void,
    private readonly hasActiveSessions?: (workspaceId: string) => Promise<boolean>,
    private readonly reclaimServices?: (workspaceId: string) => Promise<void>,
  ) {
    this.file = join(dataDir || join(store.home, 'data', PLUGIN_ID), 'list-prefs.json');
  }

  private async readUnlocked(): Promise<ListPrefs> {
    const saved = await readJsonValidated(this.file, storedPrefs);
    const pinned = new Set(saved?.pinned);
    const archived = new Set(saved?.archived.filter(key => !pinned.has(key)));
    return { pinned: [...pinned], archived: [...archived] };
  }

  read(): Promise<ListPrefs> {
    return this.fileQueue.run(() => this.readUnlocked());
  }

  private async saveUnlocked(prefs: ListPrefs, emit = true) {
    await writeJsonAtomic(this.file, { specVersion: '1', ...prefs }, { mode: 0o600 });
    if (emit) this.store.changed('', { listPrefsChanged: true });
    return prefs;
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
      return this.saveUnlocked({ pinned: [...pinned], archived: [...archivedKeys] }, emit);
    });
  }

  set(item: z.output<typeof listPrefsSetInput>) { return this.setMany([item]); }

  private async requireArchivable(workspaceId: string) {
    const location = await this.store.location(workspaceId).catch(error => {
      if (!isVortexError(error) || (error.code !== 'NOT_FOUND' && error.details?.code !== 'WORKSPACE_NOT_FOUND')) throw error;
    });
    if (location) await this.store.requireWorkspaceArchivable(workspaceId, location.root, this.hasActiveSessions);
  }

  archiveCompleted() {
    return this.store.queue.run(async () => {
      const { groups } = await this.store.listGroupRows();
      const result = await this.fileQueue.run(async () => {
        const prefs = await this.readUnlocked();
        const pinned = new Set(prefs.pinned), archivedKeys = new Set(prefs.archived);
        const archived = [];
        for (const { workspaceId, lifecycle } of groups) {
          const key = 'group:' + workspaceId;
          if (lifecycle !== 'completed' || archivedKeys.has(key)) continue;
          archivedKeys.add(key);
          archived.push({ key, workspaceId, wasPinned: pinned.delete(key) });
        }
        for (const { workspaceId } of archived) await this.requireArchivable(workspaceId);
        const saved = archived.length
          ? await this.saveUnlocked({ pinned: [...pinned], archived: [...archivedKeys] }, true)
          : prefs;
        return { prefs: saved, archived };
      });
      for (const item of result.archived) {
        await this.store.syncGroupArchivedFromListPrefs(item.workspaceId, true);
      }
      return {
        prefs: result.prefs,
        archived: result.archived.map(({ key, wasPinned }) => ({ key, wasPinned })),
      };
    });
  }

  async setMany(items: z.output<typeof listPrefsSetManyInput>['items']) {
    if (items.some(({ pinned, archived }) => pinned && archived))
      throw invalidArgument('A list item cannot be pinned and archived.');
    const archiveIds = items.filter(({ key, archived }) => archived === true && key.startsWith('group:'))
      .map(({ key }) => key.slice('group:'.length));
    const synced: Array<{ workspaceId: string; archived: boolean }> = [];
    let prefsSaved = false;
    const saved = await this.store.queue.run(async () => {
      for (const workspaceId of archiveIds) await this.requireArchivable(workspaceId);
      const prefs = await this.fileQueue.run(async () => {
        const current = await this.readUnlocked();
        const pinnedKeys = new Set(current.pinned), archivedKeys = new Set(current.archived);
        for (const { key, pinned, archived } of items) {
          if (pinned === true) pinnedKeys.add(key);
          else if (pinned === false || archived === true) pinnedKeys.delete(key);
          if (archived === true) archivedKeys.add(key);
          else if (archived === false || pinned === true) archivedKeys.delete(key);
        }
        return this.saveUnlocked({ pinned: [...pinnedKeys], archived: [...archivedKeys] }, true);
      });
      prefsSaved = true;
      for (const { key, archived } of items) {
        if (typeof archived !== 'boolean' || !key.startsWith('group:')) continue;
        const workspaceId = key.slice('group:'.length);
        const res = await this.store.syncGroupArchivedFromListPrefs(workspaceId, archived);
        if (res.synced) synced.push({ workspaceId, archived });
      }
      return prefs;
    }).finally(async () => {
      if (prefsSaved) await Promise.all(archiveIds.map(workspaceId => this.reclaimServices?.(workspaceId)));
    });
    for (const item of synced) {
      await this.onGroupArchiveSynced?.(item.workspaceId, item.archived);
    }
    return saved;
  }

  remove(key: string) {
    return this.store.queue.run(() =>
      this.fileQueue.run(async () => {
        const { pinned, archived } = await this.readUnlocked();
        if (pinned.includes(key) || archived.includes(key)) {
          await this.saveUnlocked({ pinned: pinned.filter(item => item !== key), archived: archived.filter(item => item !== key) }, true);
        }
      }),
    );
  }
}
