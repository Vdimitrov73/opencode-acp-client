/**
 * Deterministic timer seam for the plugin's two clocks (permission wait and
 * execution cap) plus the progress throttle. Nothing here waits wall time.
 */
export interface ManualTimers {
  readonly timers: {
    set(callback: () => void, ms: number): unknown;
    clear(handle: unknown): void;
  };
  /** Advances the fake clock without firing timers (for `now()`). */
  advance(ms: number): void;
  /** The fake clock, suitable as the plugin `now` injection. */
  now(): number;
  /** Runs every pending timer scheduled with exactly `ms`. */
  fireDelay(ms: number): void;
  /** Runs every pending timer, oldest first. */
  fireAll(): void;
  /** Delays currently scheduled, in insertion order. */
  delays(): number[];
  pendingCount(): number;
}

export function createManualTimers(): ManualTimers {
  let nextId = 1;
  let clock = 0;
  const pending = new Map<number, { callback: () => void; ms: number }>();

  const timers = {
    set(callback: () => void, ms: number): unknown {
      const id = nextId;
      nextId += 1;
      pending.set(id, { callback, ms });
      return id;
    },
    clear(handle: unknown): void {
      pending.delete(handle as number);
    },
  };

  const fire = (id: number): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    entry.callback();
  };

  return {
    timers,
    advance(ms: number): void {
      clock += ms;
    },
    now(): number {
      return clock;
    },
    fireDelay(ms: number): void {
      for (const [id, entry] of [...pending.entries()]) {
        if (entry.ms === ms) fire(id);
      }
    },
    fireAll(): void {
      for (const id of [...pending.keys()]) fire(id);
    },
    delays(): number[] {
      return [...pending.values()].map((entry) => entry.ms);
    },
    pendingCount(): number {
      return pending.size;
    },
  };
}
