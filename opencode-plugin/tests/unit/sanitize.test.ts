import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "opencode-acp-client/vibe";
import {
  LAYER2_CAPS,
  REDACTED,
  SecretRedactor,
  isLayer1Sanitized,
  sanitizeActivityEvent,
  sanitizeActivityText,
  truncateSurrogateSafe,
} from "../../src/activity/sanitize.js";
import { VIBE_ACTIVITY_EVENT_TYPES } from "../../src/rpc.js";

const CANARY = "sk-testcanary1234567890abcdef";

function base(invocationId = "inv_1"): { invocationId: string; at: number } {
  return { invocationId, at: 1 };
}

function delta(text: string): ActivityEvent {
  return { ...base(), type: "assistant_chunk", delta: text };
}

function message(text: string): ActivityEvent {
  return { ...base(), type: "warning", message: text };
}

describe("layer-2 sanitize: redaction", () => {
  it("redacts sk- keys, token= values, Bearer tokens and long hex blobs", () => {
    const dirty =
      `key ${CANARY} token=supersecretvalue Bearer abc.def.ghi ` +
      "0123456789abcdef0123456789abcdef";
    const clean = sanitizeActivityEvent(delta(dirty));

    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta).not.toContain(CANARY);
    expect(clean.delta).not.toContain("supersecretvalue");
    expect(clean.delta).not.toContain("abc.def.ghi");
    expect(clean.delta).not.toContain("0123456789abcdef0123456789abcdef");
    expect(clean.delta).toContain("[redacted]");
  });

  it("redacts the literal value of a sensitive-looking env var via the facade redactor", () => {
    const redactor = new SecretRedactor({ CUSTOM_TOKEN: "envsecretvalue" });
    const clean = sanitizeActivityEvent(message("found envsecretvalue here"), {
      redactor,
    });

    if (clean.type !== "warning") throw new Error("wrong variant");
    expect(clean.message).not.toContain("envsecretvalue");
    expect(clean.message).toContain("[redacted]");
  });

  it("redacts every string field of a tool diff and the permission title", () => {
    const diff = sanitizeActivityEvent({
      ...base(),
      type: "tool_updated",
      toolCallId: "tc_1",
      path: `src/${CANARY}.ts`,
      diff: {
        path: `src/${CANARY}.ts`,
        oldText: `old ${CANARY}`,
        newText: `new ${CANARY}`,
        added: 1,
        removed: 1,
      },
    });
    if (diff.type !== "tool_updated" || diff.diff === undefined) {
      throw new Error("wrong variant");
    }
    expect(diff.diff.path).not.toContain(CANARY);
    expect(diff.diff.oldText).not.toContain(CANARY);
    expect(diff.diff.newText).not.toContain(CANARY);

    const permission = sanitizeActivityEvent({
      ...base(),
      type: "permission_requested",
      requestId: "req_1",
      toolCallId: "tc_2",
      title: `Execute: ${CANARY}`,
      kind: "execute",
    });
    if (permission.type !== "permission_requested") throw new Error("wrong variant");
    expect(permission.title).not.toContain(CANARY);
  });
});

describe("layer-2 sanitize: escape and control stripping", () => {
  it("strips CSI, OSC and C0 control characters but keeps newlines", () => {
    const dirty =
      "\u001B[31mred\u001B[0m \u001B]0;title\u0007\nline\u0001two\tend";
    const clean = sanitizeActivityText(dirty, LAYER2_CAPS.text);

    expect(clean).not.toContain("\u001B");
    expect(clean).not.toContain("\u0007");
    expect(clean).not.toContain("\u0001");
    expect(clean).toContain("red");
    expect(clean).toContain("\nline");
    expect(clean).toContain("\t");
  });

  it("normalizes CRLF and lone CR to LF", () => {
    expect(sanitizeActivityText("a\r\nb\rc", 100)).toBe("a\nb\nc");
  });

  it("sanitizes session ids and cwd from the agent", () => {
    const clean = sanitizeActivityEvent({
      ...base(),
      type: "session_created",
      sessionId: "ses\u001B[31m-1",
      cwd: "/tmp/\u001B]0;x\u0007project",
    });
    if (clean.type !== "session_created") throw new Error("wrong variant");
    expect(clean.sessionId).toBe("ses-1");
    expect(clean.cwd).toBe("/tmp/project");
  });
});

describe("layer-2 sanitize: caps", () => {
  it("caps text fields at 4000 with an explicit marker", () => {
    expect(LAYER2_CAPS.text).toBe(4_000);
    const clean = sanitizeActivityEvent(delta("x".repeat(9_000)));
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta.length).toBeLessThanOrEqual(4_000);
    expect(clean.delta.endsWith("[truncated]")).toBe(true);

    const completed = sanitizeActivityEvent({
      ...base(),
      type: "assistant_completed",
      text: "y".repeat(9_000),
    });
    if (completed.type !== "assistant_completed") throw new Error("wrong variant");
    expect(completed.text.length).toBeLessThanOrEqual(4_000);
  });

  it("caps title fields at 200 and messages at 1000", () => {
    expect(LAYER2_CAPS.title).toBe(200);
    expect(LAYER2_CAPS.message).toBe(1_000);

    const tool = sanitizeActivityEvent({
      ...base(),
      type: "tool_started",
      toolCallId: "tc_1",
      title: "t".repeat(500),
      kind: "other",
      status: "pending",
    });
    if (tool.type !== "tool_started") throw new Error("wrong variant");
    expect(tool.title.length).toBeLessThanOrEqual(200);

    const warning = sanitizeActivityEvent(message("m".repeat(5_000)));
    if (warning.type !== "warning") throw new Error("wrong variant");
    expect(warning.message.length).toBeLessThanOrEqual(1_000);
  });

  it("caps the diff oldText+newText combination at 20000", () => {
    const clean = sanitizeActivityEvent({
      ...base(),
      type: "tool_updated",
      toolCallId: "tc_1",
      diff: {
        path: "src/a.ts",
        oldText: "a".repeat(15_000),
        newText: "b".repeat(15_000),
        added: 1,
        removed: 1,
      },
    });
    if (clean.type !== "tool_updated" || clean.diff === undefined) {
      throw new Error("wrong variant");
    }
    const combined =
      (clean.diff.oldText?.length ?? 0) + clean.diff.newText.length;
    expect(combined).toBeLessThanOrEqual(20_000);
  });

  it("caps plan updates at 100 entries of 500 chars", () => {
    const entries = Array.from({ length: 150 }, (_, index) => ({
      content: `entry-${index}-${"c".repeat(800)}`,
      status: "pending" as const,
      priority: "medium" as const,
    }));
    const clean = sanitizeActivityEvent({
      ...base(),
      type: "plan_updated",
      entries,
    });
    if (clean.type !== "plan_updated") throw new Error("wrong variant");
    expect(clean.entries).toHaveLength(100);
    for (const entry of clean.entries) {
      expect(entry.content.length).toBeLessThanOrEqual(500);
    }
  });

  it("never splits a surrogate pair at the cut point", () => {
    const text = `${"a".repeat(3_990)}\u{1F600}\u{1F600}`;
    const truncated = truncateSurrogateSafe(text, 4_000);
    expect(truncated.length).toBeLessThanOrEqual(4_000);
    const last = truncated.charCodeAt(truncated.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);

    const clean = sanitizeActivityEvent(delta(text));
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta).not.toContain("\uFFFD");
  });

  it("drops unknown properties and normalizes enums and numbers", () => {
    const injected = {
      ...delta("ok"),
      thoughtText: "never",
      extra: { nested: true },
    } as ActivityEvent;
    const clean = sanitizeActivityEvent(injected);
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean).not.toHaveProperty("thoughtText");
    expect(clean).not.toHaveProperty("extra");

    const reasoning = sanitizeActivityEvent({
      ...base(),
      type: "reasoning_activity",
      active: true,
      thoughtText: "never",
    } as ActivityEvent);
    expect(reasoning).toEqual({
      invocationId: "inv_1",
      at: 1,
      type: "reasoning_activity",
      active: true,
    });

    const tool = sanitizeActivityEvent({
      ...base(),
      type: "tool_started",
      toolCallId: "tc_1",
      title: "Run",
      kind: "other",
      status: "made-up",
    } as ActivityEvent);
    if (tool.type !== "tool_started") throw new Error("wrong variant");
    expect(tool.status).toBe("pending");

    const plan = sanitizeActivityEvent({
      ...base(),
      type: "plan_updated",
      entries: [
        { content: "a", status: "weird", priority: "urgent" },
      ],
    } as ActivityEvent);
    if (plan.type !== "plan_updated") throw new Error("wrong variant");
    expect(plan.entries[0]).toEqual({
      content: "a",
      status: "pending",
      priority: "medium",
    });

    const usage = sanitizeActivityEvent({
      ...base(),
      type: "usage_updated",
      contextUsed: Number.NaN,
      contextSize: -5,
      cost: null,
    });
    if (usage.type !== "usage_updated") throw new Error("wrong variant");
    expect(usage.contextUsed).toBe(0);
    expect(usage.contextSize).toBe(0);
    expect(usage.cost).toBeNull();
  });
});

describe("layer-2 sanitize: totality", () => {
  const samples: ActivityEvent[] = [
    { ...base(), type: "invocation_started" },
    { ...base(), type: "process_started", pid: 42 },
    {
      ...base(),
      type: "acp_initialized",
      protocolVersion: 1,
      agentName: "vibe-acp",
      agentVersion: "3.1.2",
    },
    { ...base(), type: "session_created", sessionId: "ses_1", cwd: "/tmp/p" },
    { ...base(), type: "prompt_submitted" },
    { ...base(), type: "completed", stopReason: "end_turn" },
    { ...base(), type: "cancelled" },
    { ...base(), type: "failed", message: "boom" },
    { ...base(), type: "process_exited", code: 0, signal: null, intentional: true },
    { ...base(), type: "assistant_chunk", delta: "hi" },
    { ...base(), type: "assistant_completed", text: "hi" },
    { ...base(), type: "reasoning_activity", active: false },
    {
      ...base(),
      type: "plan_updated",
      entries: [{ content: "a", status: "completed", priority: "high" }],
    },
    {
      ...base(),
      type: "tool_started",
      toolCallId: "tc_1",
      title: "Read",
      kind: "read",
      status: "in_progress",
    },
    { ...base(), type: "tool_updated", toolCallId: "tc_1", status: "completed" },
    { ...base(), type: "tool_completed", toolCallId: "tc_1" },
    { ...base(), type: "tool_failed", toolCallId: "tc_1", message: "no" },
    {
      ...base(),
      type: "permission_requested",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "permission_approved",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "permission_rejected",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "permission_timed_out",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "usage_updated",
      contextUsed: 10,
      contextSize: 100,
      cost: { amount: 0.1, currency: "USD" },
    },
    { ...base(), type: "retrying", attempt: 2, message: "again" },
    { ...base(), type: "warning", message: "w" },
    { ...base(), type: "error", message: "e" },
  ];

  it("covers all 25 types and preserves each type plus the base fields", () => {
    expect(new Set(samples.map((event) => event.type)).size).toBe(25);
    for (const sample of samples) {
      const clean = sanitizeActivityEvent(sample);
      expect(clean.type).toBe(sample.type);
      expect(clean.invocationId).toBe("inv_1");
      expect(clean.at).toBe(1);
    }
  });
});

/**
 * S1 equivalence (plan 20261206-plugin-perf-fixes): the layer-2 fast path that
 * runs for a layer-1-sanitized event must be indistinguishable from the full
 * path it replaces.
 *
 * Failure mode covered: skipping the second strip/redact pass changing a wire
 * byte, losing a cap, or letting unsanitized content through. The corpus is
 * exhaustive per event type and per declared field, with adversarial content in
 * every field, and the "before" input is what layer 1 actually emits (layer 1
 * caps applied, layer-1 marker attached). `invocationId` is not sanitized by
 * layer 1 and is overwritten by the store's authoritative record id, so it is
 * pinned at the wire level in store.test.ts instead.
 */
const LAYER1_MARKER = Symbol.for("opencode-acp-client.activity.layer1-sanitized");
const LAYER1_TOKEN = Symbol.for("opencode-acp-client.activity.layer1-sanitized.token");

/** Marks an event exactly like `src/vibe/activity.ts` emit() does. */
function asLayer1(event: ActivityEvent): ActivityEvent {
  Object.defineProperty(event, LAYER1_MARKER, {
    value: LAYER1_TOKEN,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return event;
}

/** Layer-1 caps per field (src/vibe/activity.ts ACTIVITY_CAPS and identifiers). */
const LAYER1_FIELD_CAPS: Readonly<Record<string, number>> = {
  sessionId: 256,
  agentName: 200,
  agentVersion: 200,
  cwd: 1_000,
  stopReason: 200,
  message: 1_000,
  signal: 200,
  delta: 4_000,
  text: 4_000,
  toolCallId: 200,
  title: 200,
  kind: 200,
  path: 1_000,
  requestId: 200,
  content: 500,
  currency: 200,
  oldText: 20_000,
  newText: 20_000,
};

interface Piece {
  readonly label: string;
  readonly value: string;
}

const ADVERSARIAL_PIECES: readonly Piece[] = [
  { label: "csi", value: "\u001b[31mred\u001b[0m" },
  { label: "osc-bel", value: "\u001b]0;window title\u0007after" },
  { label: "osc-st", value: "\u001b]8;;https://example.test\u001b\\link\u001b]8;;\u001b\\" },
  { label: "crlf-cr", value: "a\r\nb\rc" },
  { label: "c0-c1", value: "\u0000\u0001\u0007\u007f\u0085ctl" },
  { label: "env-secret", value: "envsecretvalue" },
  { label: "bearer", value: "Bearer abc123token" },
  { label: "sk-key", value: "sk-testcanary1234567890abcdef" },
  { label: "hex", value: "0123456789abcdef0123456789abcdef" },
  { label: "surrogate-at-cap", value: "\u{1F600}".repeat(2_100) },
  { label: "over-cap", value: "z".repeat(9_000) },
  { label: "plain", value: "plain-value" },
];

const SECRET_FRAGMENTS: readonly string[] = [
  "envsecretvalue",
  "abc123token",
  "sk-testcanary1234567890abcdef",
  "0123456789abcdef0123456789abcdef",
  "\u001b",
];

describe("layer-2 fast path: equivalence with the full path", () => {
  const layer1Redactor = new SecretRedactor({ MY_TOKEN: "envsecretvalue" });

  /** Layer 1 applied to one hand-built event (same rules, layer-1 caps). */
  function layer1Field(name: string, value: unknown): unknown {
    if (typeof value === "string") {
      const cap = LAYER1_FIELD_CAPS[name] ?? 1_000;
      return sanitizeActivityText(value, cap, layer1Redactor);
    }
    if (Array.isArray(value)) return value.map((item) => layer1Field(name, item));
    if (typeof value === "object" && value !== null) {
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        output[key] = layer1Field(key, entry);
      }
      return output;
    }
    return value;
  }

  function layer1Event(event: ActivityEvent): ActivityEvent {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(event)) {
      output[key] = layer1Field(key, value);
    }
    return output as unknown as ActivityEvent;
  }

  interface FieldSpec {
    readonly name: string;
    readonly build: (piece: string) => unknown;
  }

  const stringField = (name: string): FieldSpec => ({ name, build: (piece) => piece });
  const diffField: FieldSpec = {
    name: "diff",
    build: (piece) => ({ path: piece, oldText: piece, newText: piece, added: 1, removed: 1 }),
  };
  const entriesField: FieldSpec = {
    name: "entries",
    build: (piece) => [{ content: piece, status: "in_progress", priority: "low" }],
  };
  const costField: FieldSpec = {
    name: "cost",
    build: (piece) => ({ amount: 0.25, currency: piece }),
  };

  interface TypeCase {
    readonly template: ActivityEvent;
    readonly fields: readonly FieldSpec[];
  }

  function base(): { invocationId: string; at: number } {
    return { invocationId: "inv_1", at: 1 };
  }

  const CASES: ReadonlyArray<readonly [TypeCase["template"]["type"], TypeCase]> = [
    ["invocation_started", { template: { ...base(), type: "invocation_started" }, fields: [] }],
    [
      "process_started",
      { template: { ...base(), type: "process_started", pid: 42 }, fields: [] },
    ],
    [
      "acp_initialized",
      {
        template: {
          ...base(),
          type: "acp_initialized",
          protocolVersion: 1,
          agentName: "vibe-acp",
          agentVersion: "3.1.2",
        },
        fields: [stringField("agentName"), stringField("agentVersion")],
      },
    ],
    [
      "session_created",
      {
        template: {
          ...base(),
          type: "session_created",
          sessionId: "ses_1",
          cwd: "/tmp/p",
        },
        fields: [stringField("sessionId"), stringField("cwd")],
      },
    ],
    ["prompt_submitted", { template: { ...base(), type: "prompt_submitted" }, fields: [] }],
    [
      "completed",
      {
        template: { ...base(), type: "completed", stopReason: "end_turn" },
        fields: [stringField("stopReason")],
      },
    ],
    ["cancelled", { template: { ...base(), type: "cancelled" }, fields: [] }],
    [
      "failed",
      {
        template: { ...base(), type: "failed", message: "boom" },
        fields: [stringField("message")],
      },
    ],
    [
      "process_exited",
      {
        template: {
          ...base(),
          type: "process_exited",
          code: 0,
          signal: null,
          intentional: true,
        },
        fields: [stringField("signal")],
      },
    ],
    [
      "assistant_chunk",
      {
        template: { ...base(), type: "assistant_chunk", delta: "hi" },
        fields: [stringField("delta")],
      },
    ],
    [
      "assistant_completed",
      {
        template: { ...base(), type: "assistant_completed", text: "hi" },
        fields: [stringField("text")],
      },
    ],
    [
      "reasoning_activity",
      {
        template: { ...base(), type: "reasoning_activity", active: true },
        fields: [],
      },
    ],
    [
      "plan_updated",
      {
        template: {
          ...base(),
          type: "plan_updated",
          entries: [{ content: "a", status: "completed", priority: "high" }],
        },
        fields: [entriesField],
      },
    ],
    [
      "tool_started",
      {
        template: {
          ...base(),
          type: "tool_started",
          toolCallId: "tc_1",
          title: "Read",
          kind: "read",
          status: "in_progress",
        },
        fields: [stringField("toolCallId"), stringField("title"), stringField("kind")],
      },
    ],
    [
      "tool_updated",
      {
        template: {
          ...base(),
          type: "tool_updated",
          toolCallId: "tc_1",
          status: "completed",
          title: "Read",
          kind: "read",
          path: "src/a.ts",
        },
        fields: [
          stringField("toolCallId"),
          stringField("title"),
          stringField("kind"),
          stringField("path"),
          diffField,
        ],
      },
    ],
    [
      "tool_completed",
      {
        template: { ...base(), type: "tool_completed", toolCallId: "tc_1" },
        fields: [stringField("toolCallId")],
      },
    ],
    [
      "tool_failed",
      {
        template: {
          ...base(),
          type: "tool_failed",
          toolCallId: "tc_1",
          message: "no",
        },
        fields: [stringField("toolCallId"), stringField("message")],
      },
    ],
    ...(
      [
        "permission_requested",
        "permission_approved",
        "permission_rejected",
        "permission_timed_out",
      ] as const
    ).map(
      (type): readonly [typeof type, TypeCase] => [
        type,
        {
          template: {
            ...base(),
            type,
            requestId: "req_1",
            toolCallId: "tc_1",
            title: "Execute: ls",
            kind: "execute",
          },
          fields: [
            stringField("requestId"),
            stringField("toolCallId"),
            stringField("title"),
            stringField("kind"),
          ],
        },
      ],
    ),
    [
      "usage_updated",
      {
        template: {
          ...base(),
          type: "usage_updated",
          contextUsed: 10,
          contextSize: 100,
          cost: { amount: 0.1, currency: "USD" },
        },
        fields: [costField],
      },
    ],
    [
      "retrying",
      {
        template: { ...base(), type: "retrying", attempt: 2, message: "again" },
        fields: [stringField("message")],
      },
    ],
    [
      "warning",
      {
        template: { ...base(), type: "warning", message: "w" },
        fields: [stringField("message")],
      },
    ],
    [
      "error",
      {
        template: { ...base(), type: "error", message: "e" },
        fields: [stringField("message")],
      },
    ],
  ];

  it("covers every one of the 25 wire types", () => {
    const types = CASES.map(([type]) => type).sort();
    expect(types).toEqual([...VIBE_ACTIVITY_EVENT_TYPES].sort());
    expect(new Set(types).size).toBe(25);
  });

  it("produces byte-identical output for every type x field x adversarial piece", () => {
    let comparisons = 0;
    for (const [type, testCase] of CASES) {
      const fields: readonly FieldSpec[] = [stringField("sessionId"), ...testCase.fields];
      for (const field of fields) {
        for (const piece of ADVERSARIAL_PIECES) {
          const raw = {
            ...testCase.template,
            [field.name]: field.build(piece.value),
          } as ActivityEvent;
          // What layer 1 emits, and the same content as layer 2 saw before.
          const layer1 = layer1Event(raw);
          const marked = asLayer1(structuredClone(layer1));
          expect(isLayer1Sanitized(marked), `${type}.${field.name}`).toBe(true);
          const fast = sanitizeActivityEvent(marked);
          const full = sanitizeActivityEvent(structuredClone(layer1));

          const where = `${type}.${field.name} [${piece.label}]`;
          expect(JSON.stringify(fast), where).toBe(JSON.stringify(full));
          comparisons += 1;
        }
      }
    }
    expect(comparisons).toBeGreaterThan(300);
  });

  it("leaves no escape sequence or secret fragment in either path", () => {
    for (const [, testCase] of CASES) {
      const fields: readonly FieldSpec[] = [stringField("sessionId"), ...testCase.fields];
      for (const field of fields) {
        const raw = {
          ...testCase.template,
          [field.name]: field.build(
            "envsecretvalue Bearer abc123token sk-testcanary1234567890abcdef 0123456789abcdef0123456789abcdef \u001b[31m",
          ),
        } as ActivityEvent;
        const clean = sanitizeActivityEvent(asLayer1(layer1Event(raw)));
        const serialized = JSON.stringify(clean);
        for (const fragment of SECRET_FRAGMENTS) {
          expect(serialized, `${testCase.template.type}.${field.name}`).not.toContain(fragment);
        }
      }
    }
  });

  it("skips the second strip/redact pass only for a layer-1-sanitized event", () => {
    const trusted = asLayer1({
      ...base(),
      type: "assistant_chunk",
      delta: "Bearer abc123token",
    });
    // The marker is attached by layer 1, which already redacted this string;
    // layer 2 therefore only rebuilds and caps it.
    const fast = sanitizeActivityEvent(trusted);
    if (fast.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(fast.delta).toBe("Bearer abc123token");

    const untrusted = {
      ...base(),
      type: "assistant_chunk",
      delta: "Bearer abc123token",
    } as ActivityEvent;
    const full = sanitizeActivityEvent(untrusted);
    if (full.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(full.delta).toBe("[redacted]");
  });

  it("still caps an over-long layer-1-sanitized field", () => {
    const clean = sanitizeActivityEvent(
      asLayer1({ ...base(), type: "assistant_chunk", delta: "x".repeat(9_000) }),
    );
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta.length).toBeLessThanOrEqual(LAYER2_CAPS.text);
    expect(clean.delta.endsWith("[truncated]")).toBe(true);
  });

  /**
   * Cross-chunk reassembly (P07 finding F1, task P08): two assistant deltas that
   * are benign alone form a secret when joined, so layer 1 re-redacts the join
   * (`src/vibe/activity.ts` flushAssistant). The cap-only fast path must keep
   * that redaction on the wire instead of re-expanding or truncating it.
   */
  it("keeps a cross-chunk reassembled secret redacted on the wire", () => {
    const splits: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["sk-key", ["sk-", "abcdefgh12"]],
      ["bearer", ["Bearer ", "abc.def.ghi"]],
      ["env-secret", ["envsec", "retvalue"]],
      ["hex", ["0123456789abcdef", "0123456789abcdef"]],
    ];
    for (const [label, parts] of splits) {
      const joined = parts.join("");
      // Layer 1 sanitizes each delta alone, then the joined text again.
      for (const part of parts) {
        expect(sanitizeActivityText(part, LAYER1_FIELD_CAPS["delta"] ?? 4_000, layer1Redactor), label)
          .toBe(part);
      }
      const layer1 = sanitizeActivityText(joined, LAYER1_FIELD_CAPS["delta"] ?? 4_000, layer1Redactor);
      expect(layer1, label).not.toContain(joined);
      expect(layer1, label).toContain(REDACTED);

      const fast = sanitizeActivityEvent(
        asLayer1({ ...base(), type: "assistant_completed", text: layer1 }),
      );
      const full = sanitizeActivityEvent({
        ...base(),
        type: "assistant_completed",
        text: layer1,
      });
      expect(JSON.stringify(fast), label).toBe(JSON.stringify(full));
      if (fast.type !== "assistant_completed") throw new Error("wrong variant");
      expect(fast.text, label).not.toContain(joined);
      expect(fast.text, label).toBe(layer1);
    }
  });
});

/**
 * S1 trust marker (plan 20261206-plugin-perf-fixes).
 *
 * Failure mode covered: an event that never passed layer 1 being trusted -
 * through a forged symbol, a plain look-alike property, a spread copy or a JSON
 * round trip - and therefore skipping sanitization on its way to the broadcast.
 */
describe("layer-2 fast path: trust marker", () => {
  it("recognizes only the exact marker attached by the layer-1 emitter", () => {
    expect(isLayer1Sanitized({ ...base(), type: "prompt_submitted" })).toBe(false);
    expect(isLayer1Sanitized(asLayer1({ ...base(), type: "prompt_submitted" }))).toBe(true);
    expect(isLayer1Sanitized(null)).toBe(false);
    expect(isLayer1Sanitized("event")).toBe(false);
  });

  it("does not trust a copy, a look-alike property or a different symbol", () => {
    const marked = asLayer1({ ...base(), type: "prompt_submitted" });
    expect(isLayer1Sanitized({ ...marked })).toBe(false);
    expect(isLayer1Sanitized(Object.assign({}, marked))).toBe(false);
    expect(isLayer1Sanitized(JSON.parse(JSON.stringify(marked)))).toBe(false);
    expect(isLayer1Sanitized({ ...base(), type: "prompt_submitted", layer1Sanitized: true })).toBe(
      false,
    );
    expect(
      isLayer1Sanitized({
        ...base(),
        type: "prompt_submitted",
        [Symbol.for("opencode-acp-client.activity.layer1-sanitize")]: true,
      }),
    ).toBe(false);
  });

  it("keeps the marker out of the rebuilt event", () => {
    const clean = sanitizeActivityEvent(
      asLayer1({ ...base(), type: "warning", message: "hi" }),
    );
    expect(Object.getOwnPropertySymbols(clean)).toEqual([]);
    expect(JSON.stringify(clean)).not.toContain("layer1-sanitized");
  });
});
