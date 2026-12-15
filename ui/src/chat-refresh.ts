// Publish the current read even under a continuous stream of changes.
// Merge later requests into one follow-up, keeping full reads and visible errors.
interface ChatRefreshOptions {
  silent?: boolean;
  full?: boolean;
}

type ChatRefreshTask = (opts: Required<ChatRefreshOptions>) => Promise<{ sawTerminal?: boolean } | void>;

export interface ChatRefreshRunner {
  run: (
    key: string,
    opts: ChatRefreshOptions,
    task: ChatRefreshTask,
  ) => Promise<void>;
  cancel: (key?: string) => void;
}

export function createChatRefreshRunner(): ChatRefreshRunner {
  let activeKey: string | null = null;
  let generation = 0;
  let trailing: {
    silent: boolean;
    full: boolean;
    task: ChatRefreshTask;
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  } | null = null;

  const clearTrailing = () => {
    if (!trailing) return;
    const pending = trailing;
    trailing = null;
    pending.resolve();
  };

  return {
    run(key, opts, task) {
      const { silent = false, full = false } = opts;
      if (activeKey === key) {
        if (!trailing) {
          let resolve!: () => void;
          let reject!: (err: unknown) => void;
          const promise = new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          trailing = { silent, full, task, promise, resolve, reject };
        } else {
          trailing.silent = trailing.silent && silent;
          trailing.full ||= full;
          trailing.task = task;
        }
        return trailing.promise;
      }

      clearTrailing();
      const myGen = ++generation;
      activeKey = key;

      let resolveInitial!: () => void;
      let rejectInitial!: (err: unknown) => void;
      const initialPromise = new Promise<void>((res, rej) => {
        resolveInitial = res;
        rejectInitial = rej;
      });

      void (async () => {
        let nextSilent = silent;
        let nextFull = full;
        let nextTask = task;
        let settle: { resolve: () => void; reject: (err: unknown) => void } | null = {
          resolve: resolveInitial,
          reject: rejectInitial,
        };
        try {
          for (;;) {
            let result: { sawTerminal?: boolean } | void;
            try {
              result = await nextTask({ silent: nextSilent, full: nextFull });
              settle?.resolve();
            } catch (err) {
              settle?.reject(err);
              result = undefined;
            } finally {
              settle = null;
            }
            if (generation !== myGen) return;
            if (trailing) {
              const queued = trailing;
              trailing = null;
              nextSilent = queued.silent;
              nextFull = queued.full;
              nextTask = queued.task;
              settle = { resolve: queued.resolve, reject: queued.reject };
              continue;
            }
            if (result?.sawTerminal) {
              nextSilent = true;
              nextFull = false;
              continue;
            }
            return;
          }
        } finally {
          settle?.resolve();
          if (generation === myGen) {
            activeKey = null;
            clearTrailing();
          }
        }
      })();

      return initialPromise;
    },
    cancel(key) {
      if (key !== undefined && activeKey !== key) return;
      generation++;
      activeKey = null;
      clearTrailing();
    },
  };
}
