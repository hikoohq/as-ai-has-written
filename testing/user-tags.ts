import type { RpcHandler, UserTagKind } from '@hikoo-core/ai-law-contracts';
import { normalizeUserTags, readUserTagsFile, userTagKey, userTagsPath, type Document } from '@hikoo-core/ai-scroll-spec';
import { SerialQueue, writeJsonAtomic } from '@hikoo-core/ai-tide-core';

export function fixtureLabels(home: string): Record<string, RpcHandler> {
  const writes = new SerialQueue();
  const change = ({ kind, id }: Document, values?: string[]) => writes.run(async () => {
    const store = await readUserTagsFile(home), key = userTagKey(kind as UserTagKind, id);
    if (values !== undefined) {
      store.items[key] = values;
      (store.categories ??= {})[key] = [];
    } else {
      if (!Object.hasOwn(store.items, key) && !Object.hasOwn(store.categories ?? {}, key)) return false;
      delete store.items[key];
      if (store.categories) {
        delete store.categories[key];
        if (!Object.keys(store.categories).length) delete store.categories;
      }
    }
    await writeJsonAtomic(userTagsPath(home), store); return values ?? true;
  });
  return { 'tags.set': p => change(p, normalizeUserTags(p.tags)), 'tags.remove': p => change(p) };
}
