/**
 * Injected timer seam for the plugin's two clocks (architecture.md section 8).
 *
 * The progress throttle, the permission wait and the execution cap are all
 * deadlines, so they must be drivable from a test without real waiting. Every
 * handle is `unref()`ed: a plugin deadline never keeps the OpenCode host process
 * alive on its own (the running subprocess does that while a call is in flight).
 */

/** Opaque handle; the node implementation returns a Timeout, a test a token. */
export type TimerHandle = unknown;

export interface Timers {
  set(callback: () => void, ms: number): TimerHandle;
  clear(handle: TimerHandle): void;
}

export const nodeTimers: Timers = {
  set(callback: () => void, ms: number): TimerHandle {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clear(handle: TimerHandle): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};
