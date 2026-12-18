import { describe, expect, it } from "vitest";
import { answerOf, mapElicitation } from "../../src/elicitation.js";
import {
  DEFAULT_UNSEEN_GRACE_MS,
  handleElicitation,
  type FormSurface,
} from "../../src/forms.js";

function formRequest(properties: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    mode: "form",
    message: "Which one?",
    requestedSchema: { type: "object", properties, required: Object.keys(properties), ...extra },
  };
}

describe("mapElicitation", () => {
  it("maps Vibe ask_user_question shapes to a question form", () => {
    const mapped = mapElicitation(
      formRequest({
        q0: {
          type: "string",
          title: "Format",
          description: "Which format?",
          oneOf: [
            { const: "json", title: "JSON" },
            { const: "yaml", title: "YAML" },
          ],
        },
        q1: {
          type: "array",
          description: "Pick toppings",
          items: { anyOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] },
        },
        q2: { type: "string", description: "Free text?" },
      }),
    );
    expect(mapped.kind).toBe("form");
    if (mapped.kind !== "form") return;
    expect(mapped.form.title).toBe("Which one?");
    expect(mapped.form.metadata.kind).toBe("question");
    expect(mapped.form.fields[0]).toMatchObject({
      key: "q0",
      type: "string",
      title: "Format",
      description: "Which format?",
      required: true,
      custom: true,
    });
    expect(mapped.form.fields[0]?.options).toEqual([
      { value: "json", label: "JSON" },
      { value: "yaml", label: "YAML" },
    ]);
    // No header: the question text is the label, never the raw key.
    expect(mapped.form.fields[1]).toMatchObject({ key: "q1", type: "multiselect", title: "Pick toppings", minItems: 1 });
    expect(mapped.form.fields[2]).toMatchObject({ key: "q2", title: "Free text?" });
  });

  it("uses mcp-elicitation kind and drops custom for non-question shapes", () => {
    const mapped = mapElicitation({
      mode: "form",
      message: "Numbers",
      requestedSchema: {
        type: "object",
        description: "footer note",
        properties: {
          count: { type: "integer", title: "Count", minimum: 1, maximum: 9 },
          label: {
            type: "string",
            title: "Label",
            enum: ["x", "y"],
          },
        },
        required: ["count"],
      },
    });
    expect(mapped.kind).toBe("form");
    if (mapped.kind !== "form") return;
    expect(mapped.form.metadata).toEqual({ kind: "mcp-elicitation", message: "footer note" });
    expect(mapped.form.fields[0]).toMatchObject({ type: "integer", minimum: 1, maximum: 9 });
    expect(mapped.form.fields[1]).toMatchObject({ type: "string", custom: false });
  });

  it("refuses password fields, URL mode, missing schemas and unsupported types", () => {
    expect(
      mapElicitation(formRequest({ secret: { type: "string", format: "password" } })),
    ).toMatchObject({ kind: "refuse" });
    expect(mapElicitation({ mode: "url", url: "https://example.com" })).toMatchObject({
      kind: "refuse",
    });
    expect(mapElicitation({ mode: "form", message: "m" })).toMatchObject({ kind: "refuse" });
    expect(mapElicitation(formRequest({ blob: { type: "object" } }))).toMatchObject({
      kind: "refuse",
    });
    // A label mentioning a token is not a password declaration.
    expect(
      mapElicitation(formRequest({ budget: { type: "string", title: "What token budget?" } })),
    ).toMatchObject({ kind: "form" });
  });
});

describe("answerOf", () => {
  it("declines when a required field is absent or an empty selection", () => {
    const fields = [
      { key: "a", type: "string" as const, required: true },
      { key: "b", type: "multiselect" as const, required: true, minItems: 1 },
      { key: "c", type: "string" as const },
    ];
    expect(answerOf(fields, { a: "x", b: ["y"] })).toEqual({ a: "x", b: ["y"] });
    expect(answerOf(fields, { b: ["y"] })).toBeUndefined();
    expect(answerOf(fields, { a: "x", b: [] })).toBeUndefined();
    expect(answerOf(fields, { a: "x", b: ["y"], c: "z" })).toEqual({ a: "x", b: ["y"], c: "z" });
  });
});

function fakeSurface(answers: Array<Record<string, unknown> | "pending" | "cancelled">): FormSurface & {
  created: unknown[];
  cancelled: number;
} {
  let calls = 0;
  const surface = {
    created: [] as unknown[],
    cancelled: 0,
    create: async (input: unknown) => {
      surface.created.push(input);
      return { id: "form-1" };
    },
    get: async () => {
      const next = answers[Math.min(calls, answers.length - 1)];
      calls += 1;
      if (next === "pending" || next === undefined) return { state: { status: "pending" as const } };
      if (next === "cancelled") return { state: { status: "cancelled" as const } };
      return { state: { status: "answered" as const, answer: next } };
    },
    cancel: async () => {
      surface.cancelled += 1;
    },
  };
  return surface as FormSurface & { created: unknown[]; cancelled: number };
}

describe("handleElicitation", () => {
  const ctx = { sessionID: "ses-1", signal: new AbortController().signal };
  const FAST_POLL_MS = 5;

  function elicit(
    surface: FormSurface,
    request: unknown,
    requestCtx: { readonly sessionID: string; readonly signal: AbortSignal } = ctx,
    timeoutMs = 5_000,
    unseenGraceMs = DEFAULT_UNSEEN_GRACE_MS,
  ) {
    return handleElicitation(
      surface,
      request,
      requestCtx,
      timeoutMs,
      unseenGraceMs,
      FAST_POLL_MS,
    );
  }

  it("accepts an answered form with mapped content", async () => {
    const surface = fakeSurface(["pending", { q0: "json" }]);
    const outcome = await elicit(
      surface,
      formRequest({ q0: { type: "string", description: "Format?", enum: ["json", "yaml"] } }),
    );
    expect(outcome).toEqual({ action: "accept", content: { q0: "json" } });
    expect(surface.created).toHaveLength(1);
  });

  it("cancels the form on abort and on timeout, declines unknown forms", async () => {
    const abort = new AbortController();
    const surface = fakeSurface(["pending"]);
    const pending = elicit(
      surface,
      formRequest({ q0: { type: "string", description: "?" } }),
      { sessionID: "ses-1", signal: abort.signal },
      60_000,
    );
    abort.abort();
    expect(await pending).toEqual({ action: "cancel" });
    expect(surface.cancelled).toBe(1);

    const timed = fakeSurface(["pending"]);
    const timedOutcome = await elicit(
      timed,
      formRequest({ q0: { type: "string", description: "?" } }),
      ctx,
      30,
    );
    expect(timedOutcome).toEqual({ action: "cancel" });
    expect(timed.cancelled).toBe(1);

    const refused = fakeSurface([]);
    expect(
      await elicit(refused, { mode: "url" }, ctx, 1_000),
    ).toEqual({ action: "decline" });
    expect(refused.created).toEqual([]);
  });

  it("cancels an unanswered form after the unseen grace instead of waiting out the full bound (F13)", async () => {
    const surface = fakeSurface(["pending"]);
    const outcome = await elicit(
      surface,
      formRequest({ q0: { type: "string", description: "?" } }),
      ctx,
      60_000,
      30,
    );
    expect(outcome).toEqual({ action: "cancel" });
    expect(surface.created).toHaveLength(1);
    expect(surface.cancelled).toBe(1);
  });

  it("declines when form creation is unavailable, and cancels on user-cancelled form state", async () => {
    const unavailable: FormSurface = {
      create: async () => {
        throw new Error("form domain unavailable");
      },
      get: async () => undefined,
      cancel: async () => undefined,
    };
    expect(
      await elicit(
        unavailable,
        formRequest({ q0: { type: "string", description: "?" } }),
      ),
    ).toEqual({ action: "decline" });

    const dismissed = fakeSurface(["cancelled"]);
    expect(
      await elicit(
        dismissed,
        formRequest({ q0: { type: "string", description: "?" } }),
      ),
    ).toEqual({ action: "cancel" });
  });

  it("never grace-cancels a live-visible surface: a slow answer still accepts", async () => {
    const surface = fakeSurface(["pending", "pending", "pending", { q0: "json" }]);
    surface.liveVisible = true;
    const outcome = await elicit(
      surface,
      formRequest({ q0: { type: "string", description: "Format?", enum: ["json", "yaml"] } }),
      ctx,
      60_000,
      50,
    );
    expect(outcome).toEqual({ action: "accept", content: { q0: "json" } });
    expect(surface.cancelled).toBe(0);
  });

  it("still accepts an answer that arrives inside the unseen grace window", async () => {
    const surface = fakeSurface(["pending", "pending", { q0: "json" }]);
    const outcome = await elicit(
      surface,
      formRequest({ q0: { type: "string", description: "Format?", enum: ["json", "yaml"] } }),
      ctx,
      60_000,
      5_000,
    );
    expect(outcome).toEqual({ action: "accept", content: { q0: "json" } });
    expect(surface.cancelled).toBe(0);
  });
});
