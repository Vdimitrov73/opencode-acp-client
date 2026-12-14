/**
 * Loopback form surface (F13 follow-up), adapted from
 * PVLPM/opencode-vibe-agent `src/acp/forms.ts` (MIT License; see NOTICE).
 *
 * Forms created through the plugin API (`ctx.session.form`) publish
 * `form.created` WITHOUT the location envelope tag that location-scoped
 * GUI/TUI subscribers require, so they never render live in an
 * already-open client (proven on OpenCode 2.5.1; they render only on
 * client open/hydration). PVLPM instead reaches the same form API over
 * the local service's HTTP interface: `Service.discover()` finds the
 * registered local service, `Service.headers()` authenticates, and the
 * PID check (`server.info().pid === process.pid`) proves it is this
 * host process's own service, never a foreign one. HTTP-created forms
 * carry the location tag and render live (verified on 2.5.1).
 *
 * This module only adapts that client to our FormSurface shape. It
 * never logs endpoints or credentials; connect failures report a
 * generic reason class only.
 */

import { isFormNotFoundError, OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import type { FormField } from "./elicitation.js";
import type { FormSurface } from "./forms.js";

/** Bounds one request, never the question: reads/creates retry inside the wait. */
const READ_TIMEOUT_MS = 10_000;
const CREATE_TIMEOUT_MS = 10_000;
const CANCEL_TIMEOUT_MS = 2_000;
const INFO_TIMEOUT_MS = 2_000;

export interface LoopbackEndpoint {
  readonly url: string;
  readonly auth?: { readonly type: "basic"; readonly username: string; readonly password: string } | undefined;
}

/** Structural slice of the promise HTTP client this bridge uses. */
export interface LoopbackClientLike {
  server: {
    info(): Promise<{ readonly pid: number }>;
  };
  session: {
    form: {
      create(input: {
        readonly sessionID: string;
        readonly title: string;
        readonly metadata?: Readonly<Record<string, unknown>>;
        readonly fields: readonly unknown[];
      }): Promise<{ readonly id: string }>;
      get(input: {
        readonly sessionID: string;
        readonly formID: string;
      }): Promise<{
        readonly state:
          | { readonly status: "pending" }
          | { readonly status: "answered"; readonly answer: Record<string, unknown> }
          | { readonly status: "cancelled"; readonly message?: string | undefined };
      }>;
      cancel(input: {
        readonly sessionID: string;
        readonly formID: string;
        readonly message?: string | undefined;
      }): Promise<void>;
    };
  };
  event: {
    subscribe(input: { readonly types: readonly string[] }): AsyncIterable<unknown>;
  };
}

export interface ConnectLoopbackOptions {
  /** When set, the discovered service must be this process. */
  readonly hostPID?: number;
  /** Discovery seam for tests; defaults to Service.discover. */
  readonly discover?: () => Promise<LoopbackEndpoint | undefined>;
  /** Client factory seam for tests; defaults to OpenCode.make over loopback. */
  readonly makeClient?: (endpoint: LoopbackEndpoint) => LoopbackClientLike;
}

export interface LoopbackConnection {
  readonly surface?: FormSurface;
  /** Generic reason class only - never carries endpoints or credentials. */
  readonly disabled?: string;
}

class ClientForms implements FormSurface {
  readonly liveVisible = true;
  private broken = false;

  constructor(private readonly client: LoopbackClientLike) {}

  usable(): boolean {
    return !this.broken;
  }

  async create(input: {
    readonly sessionID: string;
    readonly title: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly fields: readonly FormField[];
  }): Promise<{ readonly id: string }> {
    try {
      const form = await withTimeout(
        this.client.session.form.create({
          sessionID: input.sessionID,
          title: input.title,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          fields: input.fields,
        }),
        CREATE_TIMEOUT_MS,
      );
      return { id: form.id };
    } catch (error) {
      // No form exists: this surface no longer answers. Mark broken so the
      // next question re-probes instead of sending into the same silence.
      this.broken = true;
      throw error;
    }
  }

  async get(
    sessionID: string,
    formID: string,
  ): Promise<
    | { readonly state: { readonly status: "pending" } }
    | { readonly state: { readonly status: "answered"; readonly answer: Record<string, unknown> } }
    | { readonly state: { readonly status: "cancelled" } }
    | undefined
  > {
    let detail: Awaited<ReturnType<LoopbackClientLike["session"]["form"]["get"]>>;
    try {
      detail = await withTimeout(
        this.client.session.form.get({ sessionID, formID }),
        READ_TIMEOUT_MS,
      );
    } catch (cause) {
      if (
        isFormNotFoundError(cause) ||
        (cause instanceof Error && cause.name === "FormNotFoundError")
      ) {
        const gone = new Error("FormNotFoundError: the form no longer exists");
        gone.name = "FormNotFoundError";
        throw gone;
      }
      throw cause;
    }
    const state = detail.state;
    if (state.status === "answered") return { state: { status: "answered", answer: state.answer } };
    if (state.status === "cancelled") return { state: { status: "cancelled" } };
    return { state: { status: "pending" } };
  }

  async cancel(sessionID: string, formID: string): Promise<void> {
    try {
      await withTimeout(
        this.client.session.form.cancel({ sessionID, formID }),
        CANCEL_TIMEOUT_MS,
      );
    } catch {
      // Settled between the last read and this cancel: the wanted end state.
    }
  }

  async subscribe(listener: (event: unknown) => void): Promise<() => void> {
    const controller = new AbortController();
    void (async () => {
      try {
        const events = (
          this.client.event.subscribe as (input: {
            readonly types: readonly string[];
            readonly signal?: AbortSignal;
          }) => AsyncIterable<unknown>
        )({ types: ["form.replied", "form.cancelled"], signal: controller.signal });
        for await (const event of events) {
          if (controller.signal.aborted) break;
          listener(event);
        }
      } catch {
        // Stream unavailable: the waiter's poll re-reads still settle it.
      }
    })();
    return () => controller.abort();
  }
}

/**
 * Finds the local OpenCode service and turns it into a form surface.
 * Activation can race the host's own service registration, so the
 * narrow startup window retries a few times; a foreign service (pid
 * mismatch) is never retried.
 */
export async function connectLoopbackForms(
  options: ConnectLoopbackOptions = {},
): Promise<LoopbackConnection> {
  let last: LoopbackConnection = { disabled: "no local OpenCode service is registered" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await attemptConnect(options);
    if (last.surface !== undefined || last.disabled?.startsWith("the registered service is process")) {
      return last;
    }
    if (attempt < 2) await delay(200);
  }
  return last;
}

async function attemptConnect(options: ConnectLoopbackOptions): Promise<LoopbackConnection> {
  const discover = options.discover ?? (async (): Promise<LoopbackEndpoint | undefined> => Service.discover());
  let endpoint: LoopbackEndpoint | undefined;
  try {
    endpoint = await discover();
  } catch {
    return { disabled: "the local OpenCode service could not be discovered" };
  }
  if (endpoint === undefined) return { disabled: "no local OpenCode service is registered" };

  const makeClient =
    options.makeClient ??
    (async (ep: LoopbackEndpoint): Promise<LoopbackClientLike> =>
      OpenCode.make({
        baseUrl: loopbackUrl(ep.url),
        headers: Service.headers(ep),
      }) as unknown as LoopbackClientLike);
  let client: LoopbackClientLike;
  try {
    client = await makeClient(endpoint);
  } catch {
    return { disabled: "the local OpenCode service client could not be created" };
  }

  let info: { readonly pid: number };
  try {
    info = await withTimeout(client.server.info(), INFO_TIMEOUT_MS);
  } catch {
    return { disabled: "the local OpenCode service did not answer" };
  }
  if (options.hostPID !== undefined && info.pid !== options.hostPID) {
    return {
      disabled: `the registered service is process ${info.pid}, not this host (${options.hostPID})`,
    };
  }
  return { surface: new ClientForms(client) };
}

/** A wildcard bind is not an address a client can connect to; the loopback is. */
export function loopbackUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname === "0.0.0.0" || url.hostname === "::" || url.hostname === "[::]") {
      url.hostname = "127.0.0.1";
    }
    return url.origin;
  } catch {
    return value;
  }
}

/** Bounds one request, never the question. Ref'd on purpose (PVLPM): an unref'd bound must still fire. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause);
      },
    );
  });
}

/** Discovery retry pause. Ref'd on purpose so an idle process still wakes. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
