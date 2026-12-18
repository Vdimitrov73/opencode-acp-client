/**
 * Form waiting for ACP elicitation (Phase 2, R14), adapted from
 * PVLPM/opencode-vibe-agent `src/acp/forms.ts` (MIT License; see NOTICE).
 *
 * The surface is the host's own `ctx.session.form` domain, injected by the
 * plugin entry: creating a form there is in-process by construction, so
 * the "same host process" proof PVLPM needs for its discovered HTTP
 * service is inherent - a surface that is absent disables the capability
 * instead of being probed. The wait is event-driven where the host event
 * stream is available (form.replied/form.cancelled wake the read), with a
 * bounded re-read loop behind it, no shorter overall clock than the
 * caller's 30-minute bound, and cancellation on abort.
 *
 * Visibility fallback (F13): on OpenCode 2.5.1, forms created through the
 * plugin API publish `form.created` WITHOUT the location envelope tag
 * that HTTP-created forms carry (verified against a real serve: the
 * plugin event bus and list/get/reply all work, but location-scoped
 * GUI/TUI subscribers never receive the live event; the form renders
 * only when a client opens/hydrates the session). The form API exposes
 * no viewed/answered-pending signal, so an unanswered form is cancelled
 * after `unseenGraceMs` and the elicitation resolves as `cancel`: Vibe
 * then continues by restating the question in ordinary chat instead of
 * the session hanging for the full bound. Answers arriving inside the
 * grace window (including after a client hydrates the form) are
 * accepted normally.
 */

import {
  answerOf,
  mapElicitation,
  type FormField,
  type FormRequest,
} from "./elicitation.js";

export const DEFAULT_ELICITATION_TIMEOUT_MS = 30 * 60_000;
/**
 * How long a form may stay unanswered before it is cancelled as unseen
 * (see the header note). Long enough to switch sessions / reopen the
 * client so hydration renders it, short enough that an invisible form
 * never stalls the conversation.
 */
export const DEFAULT_UNSEEN_GRACE_MS = 120_000;
/** Pending-form poll cadence while waiting for a wake event. */
export const DEFAULT_UNSEEN_POLL_MS = 500;
const READ_TIMEOUT_MS = 10_000;
const BACKOFF_MS = [250, 500, 1000, 2000, 5000] as const;

export interface FormSurface {
  create(input: {
    readonly sessionID: string;
    readonly title: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly fields: readonly FormField[];
  }): Promise<{ readonly id: string }>;
  get(
    sessionID: string,
    formID: string,
  ): Promise<
    | {
        readonly state:
          | { readonly status: "pending" }
          | { readonly status: "answered"; readonly answer: Record<string, unknown> }
          | { readonly status: "cancelled" };
      }
    | undefined
  >;
  cancel(sessionID: string, formID: string): Promise<void>;
  /** Optional wake subscription; resolves with an unsubscribe function. */
  subscribe?: (listener: (event: unknown) => void) => Promise<() => void>;
  /**
   * True when forms created here are live-visible in attached clients
   * (loopback HTTP surface: location-tagged events). The unseen grace
   * applies only to surfaces without this proof (plugin-ctx fallback).
   */
  readonly liveVisible?: boolean;
  /** False once this surface has failed (create unreachable); re-probe next question. */
  usable?: () => boolean;
}

export type ElicitationOutcome =
  | { readonly action: "accept"; readonly content: Record<string, string | number | boolean | readonly string[]> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), ms);
      timer.unref?.();
    }),
  ]);
}

/**
 * Handles one ACP elicitation request against a proven form surface.
 * Refusals and unsupported shapes decline; abort/timeout cancels the form
 * and answers cancel; a gone form declines.
 */
export async function handleElicitation(
  surface: FormSurface,
  request: unknown,
  ctx: { readonly sessionID: string; readonly signal: AbortSignal },
  timeoutMs: number = DEFAULT_ELICITATION_TIMEOUT_MS,
  unseenGraceMs: number = DEFAULT_UNSEEN_GRACE_MS,
  pollIntervalMs: number = DEFAULT_UNSEEN_POLL_MS,
): Promise<ElicitationOutcome> {
  const mapped = mapElicitation(request);
  if (mapped.kind === "refuse") return { action: "decline" };
  const form: FormRequest = mapped.form;
  let created: { readonly id: string };
  try {
    created = await surface.create({
      sessionID: ctx.sessionID,
      title: form.title,
      metadata: form.metadata,
      fields: form.fields,
    });
  } catch {
    return { action: "decline" };
  }
  const formID = created.id;

  let wake: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  if (surface.subscribe !== undefined) {
    try {
      unsubscribe = await surface.subscribe(() => wake?.());
    } catch {
      unsubscribe = undefined;
    }
  }

  const deadline = Date.now() + timeoutMs;
  // Live-visible surfaces (loopback HTTP) show the form in attached
  // clients, so an unanswered form there is a user who has not answered
  // yet - never grace-cancel it. The grace exists only for the plugin
  // fallback surface whose forms clients cannot see live (F13).
  const graceDeadline = surface.liveVisible === true ? deadline : Date.now() + unseenGraceMs;
  let backoff = 0;
  try {
    for (;;) {
      if (ctx.signal.aborted || Date.now() >= deadline) {
        await surface.cancel(ctx.sessionID, formID).catch(() => undefined);
        return { action: "cancel" };
      }
      let detail: Awaited<ReturnType<FormSurface["get"]>>;
      try {
        detail = await withTimeout(surface.get(ctx.sessionID, formID), READ_TIMEOUT_MS);
      } catch (error) {
        if (/not\s*found|404/i.test(error instanceof Error ? error.message : String(error))) {
          return { action: "decline" };
        }
        detail = undefined;
      }
      if (detail === undefined) {
        // One slow/failed read is not an answer: back off and re-read
        // inside the same wait; only the deadline ends it.
        const wait = BACKOFF_MS[Math.min(backoff, BACKOFF_MS.length - 1)] ?? 250;
        backoff += 1;
        await delay(wait, ctx.signal);
        continue;
      }
      backoff = 0;
      const state = detail.state;
      if (state.status === "answered") {
        const content = answerOf(form.fields, state.answer);
        return content === undefined ? { action: "decline" } : { action: "accept", content };
      }
      if (state.status === "cancelled") return { action: "cancel" };
      if (Date.now() >= graceDeadline) {
        // Still pending past the grace window: the form was never answered
        // (on affected hosts it was never visible live). Cancel it
        // host-side so nothing lingers, and resolve as cancel so the
        // agent continues in chat instead of hanging.
        await surface.cancel(ctx.sessionID, formID).catch(() => undefined);
        return { action: "cancel" };
      }
      // Pending: wait for an event wake or a short poll tick.
      await Promise.race([
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
        delay(pollIntervalMs, ctx.signal),
      ]);
      wake = undefined;
    }
  } finally {
    try {
      unsubscribe?.();
    } catch {
      // Subscription teardown is best effort.
    }
  }
}
