import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { BridgeResult } from "../../src/bridge.js";
import { SessionRegistry, type SessionRunInput } from "../../src/sessions.js";
import { TurnTrace, parseTurnTraceLine } from "../../src/turn-trace.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function userPrompt(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
  }));
}

function runInput(
  sessionID: string,
  texts: string[],
  overrides: Partial<SessionRunInput> = {},
): SessionRunInput {
  return {
    sessionID,
    cwd: "/tmp/opencode-trace",
    modelId: "fake-model-a",
    prompt: userPrompt(...texts),
    ...overrides,
  };
}

function traced(
  stub: ReturnType<typeof makeStubCreateAgent>,
  options: Partial<ConstructorParameters<typeof SessionRegistry>[0]> = {},
) {
  const trace = new TurnTrace({ ringLimit: 100 });
  const registry = new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    prestart: false,
    trace,
    ...options,
  });
  registries.push(registry);
  return { registry, trace };
}

async function viWaitFor(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

describe("per-turn trace reasons", () => {
  it("records created_initial then reused", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry, trace } = traced(stub);
    await registry.run(runInput("ses-1", ["one"]));
    await registry.run(runInput("ses-1", ["one", "two"]));
    expect(trace.list().map((entry) => [entry.reason, entry.outcome])).toEqual([
      ["created_initial", "ok"],
      ["reused", "ok"],
    ]);
  });

  it("records adopted_prewarm when the first turn uses the spare", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const trace = new TurnTrace({ ringLimit: 10 });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: true,
      trace,
    });
    registries.push(registry);
    registry.warmSpare("/tmp/opencode-trace-spare");
    await viWaitFor(() => expect(stub.calls.creates).toBe(1));
    await registry.run(
      runInput("ses-spare", ["one"], { cwd: "/tmp/opencode-trace-spare" }),
    );
    expect(trace.list()).toHaveLength(1);
    expect(trace.list()[0]).toMatchObject({
      reason: "adopted_prewarm",
      outcome: "ok",
    });
  });

  it("records resumed_loaded and rebuilt_load_failed across an idle retirement", async () => {
    const resumedStub = makeStubCreateAgent({ chunks: ["ok"] });
    const resumed = traced(resumedStub, { idleTimeoutMs: 20 });
    await resumed.registry.run(runInput("ses-resume", ["first"]));
    await viWaitFor(() => expect(resumedStub.calls.disposed).toBe(1));
    await resumed.registry.run(runInput("ses-resume", ["first", "second"]));
    expect(resumed.trace.list().at(-1)).toMatchObject({
      reason: "resumed_loaded",
      outcome: "ok",
    });

    const failedStub = makeStubCreateAgent({ chunks: ["ok"], failLoad: true });
    const failed = traced(failedStub, { idleTimeoutMs: 20 });
    await failed.registry.run(runInput("ses-failed", ["first"]));
    await viWaitFor(() => expect(failedStub.calls.disposed).toBe(1));
    await failed.registry.run(runInput("ses-failed", ["first", "second"]));
    expect(failed.trace.list().at(-1)).toMatchObject({
      reason: "rebuilt_load_failed",
      outcome: "ok",
    });
  });

  it("records rebuilt_transcript_diverged and rebuilt_history_unplaced", async () => {
    const divergedStub = makeStubCreateAgent({ chunks: ["ok"] });
    const diverged = traced(divergedStub);
    await diverged.registry.run(runInput("ses-diverge", ["first", "second"]));
    await diverged.registry.run(runInput("ses-diverge", ["first", "changed"]));
    expect(diverged.trace.list().at(-1)).toMatchObject({
      reason: "rebuilt_transcript_diverged",
      outcome: "ok",
    });

    const unplacedStub = makeStubCreateAgent({ chunks: ["ok"] });
    const unplaced = traced(unplacedStub);
    await unplaced.registry.run(runInput("ses-unplaced", ["first"]));
    unplaced.registry.observeCompaction("ses-unplaced", [
      { role: "user", content: [{ type: "text", text: "different" }] },
    ]);
    await unplaced.registry.run(runInput("ses-unplaced", ["first"]));
    expect(unplaced.trace.list().at(-1)).toMatchObject({
      reason: "rebuilt_history_unplaced",
      outcome: "ok",
    });
  });

  it("records rebuilt_fork_fallback after an unmappable fork boundary", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry, trace } = traced(stub);
    await registry.run(runInput("ses-fork", ["first"]));
    registry.observeContext("ses-fork", [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant", providerID: "vibe-agent" },
    ]);
    await registry.applyFork("ses-fork", "missing-boundary");
    await registry.run(runInput("ses-fork", ["first", "two"]));
    expect(trace.list().at(-1)).toMatchObject({
      reason: "rebuilt_fork_fallback",
      outcome: "ok",
    });
  });

  it("records continued_parked once across parking and a steered follow-up", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const trace = new TurnTrace({ ringLimit: 10 });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      trace,
      hostTools: ["subagent"],
      bridge: {
        servers: () => [],
        reply: (sessionID, rpcId, result) => replies.push({ sessionID, rpcId, result }),
      },
    });
    registries.push(registry);
    const tools = [{ name: "subagent", description: "spawn", inputSchema: { type: "object" } }];
    const parts: LanguageModelV3StreamPart[] = [];
    const first = registry.run(
      runInput("ses-park", ["go"], {
        tools,
        onPart: (part) => parts.push(part),
      }),
    );
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-park", "r1", "subagent", { task: "x" });
    const parked = await first;
    expect(parked.parked).toBe(true);
    expect(trace.list()).toHaveLength(0);
    const toolCall = parts.find((part) => part.type === "tool-call");
    if (toolCall === undefined || toolCall.type !== "tool-call") {
      throw new Error("missing parked tool call");
    }
    const continuation: LanguageModelV3Prompt = [
      ...userPrompt("go"),
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: toolCall.toolCallId,
            toolName: "subagent",
            input: JSON.stringify({ task: "x" }),
          } as never,
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: toolCall.toolCallId,
            toolName: "subagent",
            output: { type: "text", value: "native result" },
          } as never,
        ],
      },
      ...userPrompt("also"),
    ];
    stub.calls.releaseRunTask?.();
    const continued = await registry.run(
      runInput("ses-park", [], { tools, prompt: continuation }),
    );
    expect(continued.text).toContain("after");
    expect(trace.list()).toHaveLength(1);
    expect(trace.list()[0]).toMatchObject({
      reason: "continued_parked",
      outcome: "ok",
    });
    // Park continuation + steered follow-up both contribute to one record.
    expect(stub.calls.prompts.length).toBeGreaterThanOrEqual(2);
    expect(replies.some((reply) => reply.rpcId === "r1" && reply.result.ok)).toBe(true);
  });

  it("writes no prompt, cwd, session id, path, or error text to the JSONL trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-trace-privacy-"));
    const path = join(dir, "trace.jsonl");
    const stub = makeStubCreateAgent({ failRunTask: true });
    const trace = new TurnTrace({ path });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      trace,
    });
    registries.push(registry);
    try {
      await expect(
        registry.run({
          sessionID: "ses-secret-session-id",
          cwd: join(dir, "secret-cwd-path"),
          modelId: "fake-model-a",
          prompt: [
            {
              role: "user",
              content: [{ type: "text", text: "SECRET_PROMPT_MARKER" }],
            },
          ],
        }),
      ).rejects.toThrow();
      await trace.flush();
      const text = readFileSync(path, "utf8");
      for (const forbidden of [
        "SECRET_PROMPT_MARKER",
        "secret-cwd-path",
        "ses-secret-session-id",
        "agent exploded",
        dir,
      ]) {
        expect(text).not.toContain(forbidden);
      }
      const lines = text.split("\n").filter((line) => line.length > 0);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => parseTurnTraceLine(line) !== null)).toBe(true);
    } finally {
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records refused_unproven and refused_stale outcomes", async () => {
    const stub = makeStubCreateAgent({ failRunTask: true });
    const { registry, trace } = traced(stub);
    await expect(registry.run(runInput("ses-refuse", ["first"]))).rejects.toThrow(
      /agent exploded/,
    );
    await expect(registry.run(runInput("ses-refuse", ["first"]))).rejects.toThrow(
      /could not be proven/,
    );
    await expect(registry.run(runInput("ses-refuse", ["first"]))).rejects.toThrow(
      /could not be proven/,
    );
    expect(trace.list().map((entry) => [entry.reason, entry.outcome])).toEqual([
      ["created_initial", "failed"],
      ["refused_unproven", "refused"],
      ["refused_stale", "refused"],
    ]);
  });
});
