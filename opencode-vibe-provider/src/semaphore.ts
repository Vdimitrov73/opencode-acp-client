/**
 * Bounded concurrency gate for vibe-acp calls. One slot is held per model
 * call (one `vibe-acp` subprocess each); `acquire()` resolves with an
 * idempotent release closure so callers can release from a `finally`.
 */

export type Release = () => void;

export interface Semaphore {
  acquire(): Promise<Release>;
}

const DEFAULT_LIMIT = 2;

export function createSemaphore(limit: number): Semaphore {
  const capacity =
    Number.isInteger(limit) && limit >= 1 ? limit : DEFAULT_LIMIT;
  let active = 0;
  const waiters: Array<() => void> = [];

  const grant = (resolve: (release: Release) => void): void => {
    active += 1;
    let released = false;
    resolve(() => {
      if (released) return;
      released = true;
      active -= 1;
      waiters.shift()?.();
    });
  };

  return {
    acquire(): Promise<Release> {
      return new Promise<Release>((resolve) => {
        if (active < capacity && waiters.length === 0) {
          grant(resolve);
          return;
        }
        waiters.push(() => {
          grant(resolve);
        });
      });
    },
  };
}
