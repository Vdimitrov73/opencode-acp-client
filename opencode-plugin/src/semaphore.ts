/**
 * Bounded concurrency gate (architecture.md section 4).
 *
 * One invocation holds exactly one slot; `acquire()` resolves with the release
 * closure so the caller can release it from a `finally` regardless of how the
 * invocation failed. Releasing twice is a no-op, so a failed create or a
 * double-cleanup can never over-release and let an extra invocation through.
 */

/** Releases one slot; idempotent. */
export type Release = () => void;

export interface Semaphore {
  /** Waits for a free slot and resolves with its release closure. */
  acquire(): Promise<Release>;
}

const DEFAULT_LIMIT = 1;

export function createSemaphore(limit: number): Semaphore {
  // The plugin option arrives verbatim from the OpenCode config entry, so it
  // may be any JSON value: anything that is not a finite integer >= 1 falls
  // back to strict serialization instead of failing or running unbounded.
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
