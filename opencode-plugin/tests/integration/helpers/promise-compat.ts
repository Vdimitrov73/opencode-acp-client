/**
 * Node 20.19 (the repo engine floor) lacks `Promise.withResolvers`, which the
 * `@opencode/client` v2.4.1 SSE subscription implementation calls. The TUI runs
 * on Bun, so the gap only exists in this Node test process. Imported for its
 * side effect before `@opencode/client`; a no-op on newer runtimes.
 */

interface WithResolversCapable {
  withResolvers?: <T>() => {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
}

const target = Promise as unknown as WithResolversCapable;

if (typeof target.withResolvers !== "function") {
  target.withResolvers = <T>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  } => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}
