import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { BridgeResult } from "../../src/bridge.js";
import { SessionRegistry } from "../../src/sessions.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function makeRegistry(stub: ReturnType<typeof makeStubCreateAgent>, replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}>) {
  const registry = new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    prestart: false,
    hostTools: ["subagent", "question"],
    bridge: {
      servers: () => [],
      reply: (sessionID, rpcId, result) => replies.push({ sessionID, rpcId, result }),
    },
  });
  registries.push(registry);
  return registry;
}

const toolSpecs = [
  { name: "subagent", description: "spawn", inputSchema: { type: "object" } },
  { name: "bash", description: "native dup", inputSchema: { type: "object" } },
  { name: "question", inputSchema: { type: "object" } },
  { name: "bad name!", inputSchema: { type: "object" } },
];

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("host-tools bridge parks (R15)", () => {
  it("advertises only eligible tools, parks one call, and continues with its result", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parts: LanguageModelV3StreamPart[] = [];

    const first = registry.run({
      sessionID: "ses-1",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));

    // Unadvertised + native-duplicate tools never reach the model.
    registry.handleBridgeCall("ses-1", "r0", "bash", {});
    registry.handleBridgeCall("ses-1", "r1", "subagent", { task: "x" });
    const parkedResult = await first;
    expect(parkedResult.parked).toBe(true);
    expect(parkedResult.stopReason).toBe("tool_calls");
    expect(parts.some((p) => p.type === "tool-call" && (p as { toolName?: string }).toolName === "subagent")).toBe(true);
    expect(replies.map((r) => r.rpcId)).toEqual(["r0"]);
    expect(replies[0]?.result).toMatchObject({ ok: false, isError: true });

    // One park per turn: a second call while parked is refused.
    registry.handleBridgeCall("ses-1", "r2", "question", {});
    expect(replies.at(-1)).toMatchObject({ rpcId: "r2", result: { ok: false, isError: true } });

    // Release the held ACP turn; the continuation resolves the park.
    stub.calls.releaseRunTask?.();
    const continued = await registry.run({
      sessionID: "ses-1",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [
        user("go"),
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "host-1",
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
              toolCallId: "host-1",
              toolName: "subagent",
              output: { type: "text", value: "native result" },
            } as never,
          ],
        },
      ],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    expect(continued.text).toBe("after");
    expect(replies.find((r) => r.rpcId === "r1")?.result).toMatchObject({ ok: true });
    // The native result text reached Vibe through the bridge reply.
    const replyText = JSON.stringify(replies.find((r) => r.rpcId === "r1")?.result);
    expect(replyText).toContain("native result");
  });

  it("refuses a park on a non-streaming call", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const running = registry.run({
      sessionID: "ses-2",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-2", "r9", "subagent", {});
    expect(replies.at(-1)).toMatchObject({ rpcId: "r9", result: { ok: false, isError: true } });
    stub.calls.releaseRunTask?.();
    await running;
  });

  it("fails the park when the session is disposed mid-park (F8)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const running = registry.run({
      sessionID: "ses-abandon",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-abandon", "r-abandon", "subagent", { task: "x" });
    const parked = await running;
    expect(parked.parked).toBe(true);

    await registry.disposeSession("ses-abandon");
    expect(replies.at(-1)).toMatchObject({
      rpcId: "r-abandon",
      result: { ok: false, isError: true },
    });
    expect(JSON.stringify(replies.at(-1)?.result)).toContain("abandoned");
  });

  it("answers a missing continuation result as failed and resumes the turn (F8)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["resumed"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const first = registry.run({
      sessionID: "ses-abandon-2",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-abandon-2", "r-late", "subagent", { task: "x" });
    await first;
    stub.calls.releaseRunTask?.();

    // Ordinary prompt instead of a continuation: no tool result for the
    // park, so the bridge gets an error reply and the turn resumes.
    const resumed = await registry.run({
      sessionID: "ses-abandon-2",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go"), user("next question")],
      tools: toolSpecs,
    });
    expect(replies.find((r) => r.rpcId === "r-late")?.result).toMatchObject({
      ok: false,
      isError: true,
    });
    expect(resumed.text).toContain("resumed");
  });

  it("steer cancels a live accepted turn", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    registry.observeContext("ses-3", [{ id: "m1", role: "user" }]);
    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
      // Acceptance evidence arrives with the first chunk after release; the
      // stub emits it inside runTask, so publish the steer after a tick via
      // the held turn's own events path: cancel is recorded before release
      // only when already accepted - here we assert the recorded-steer path
      // by steering before release and observing one cancel call.
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.steer("ses-3", "inbox-9");
    stub.calls.releaseRunTask?.();
    await running;
    expect(stub.calls.cancels).toBe(1);
  });

  it("a steer withdrawn before acceptance does not cancel the turn (N6)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    registry.observeContext("ses-3", [{ id: "m1", role: "user" }]);
    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.steer("ses-3", "inbox-9");
    registry.withdrawSteer("ses-3", "inbox-9");
    stub.calls.releaseRunTask?.();
    await running;
    expect(stub.calls.cancels).toBe(0);
  });

  it("one withdrawn steer of two still fires the recorded cancel (N6)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    registry.observeContext("ses-3", [{ id: "m1", role: "user" }]);
    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.steer("ses-3", "inbox-9");
    registry.steer("ses-3", "inbox-10");
    registry.withdrawSteer("ses-3", "inbox-9");
    registry.withdrawSteer("ses-3", "inbox-never-recorded");
    stub.calls.releaseRunTask?.();
    await running;
    expect(stub.calls.cancels).toBe(1);
  });

  it("pending steers are bounded per turn (N6)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    registry.observeContext("ses-3", [{ id: "m1", role: "user" }]);
    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    for (let i = 1; i <= 17; i += 1) registry.steer("ses-3", `inbox-${i}`);
    for (let i = 1; i <= 16; i += 1) registry.withdrawSteer("ses-3", `inbox-${i}`);
    stub.calls.releaseRunTask?.();
    await running;
    // The 17th steer was never recorded (bound 16), so withdrawing the
    // recorded sixteen leaves nothing to fire.
    expect(stub.calls.cancels).toBe(0);
  });

  it("surfaces _session/retrying as a sanitized text line during a live turn (N10)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parts: LanguageModelV3StreamPart[] = [];
    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    stub.calls.fireUnknownNotification("_session/retrying", {
      sessionId: "sess-stub",
      category: "rate-limit",
      detail: "slow\u0007 down " + "x".repeat(400),
    });
    stub.calls.releaseRunTask?.();
    await running;
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join("");
    expect(text).toContain("[Vibe is retrying (rate-limit): slow down");
    expect(text).not.toContain("\u0007");
    expect(text).not.toContain("x".repeat(201));
  });

  it("drops retrying notices for other sessions and outside a live turn (N10)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parts: LanguageModelV3StreamPart[] = [];

    // No entry/no turn yet: must be a harmless no-op.
    stub.calls.fireUnknownNotification("_session/retrying", {
      sessionId: "sess-stub",
      detail: "early",
    });

    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    stub.calls.fireUnknownNotification("_session/retrying", {
      sessionId: "some-other-session",
      detail: "not ours",
    });
    stub.calls.releaseRunTask?.();
    await running;
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join("");
    expect(text).not.toContain("retrying");
  });

  it("an unsolicited config_option_update forces model re-write and allowance re-check next turn (N10)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      eventsOnRun: [
        {
          sessionUpdate: "config_option_update",
          configOptions: [
            { id: "model", name: "Model", type: "select", currentValue: "fake-model-b" },
          ],
        },
      ],
    });
    const registry = makeRegistry(stub, replies);
    const runInput = {
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
    };
    await registry.run(runInput);
    const afterFirst = stub.calls.setModel.length;
    await registry.run({ ...runInput, prompt: [user("go"), user("again")] });
    // Without invalidation the pin would skip the write on turn two.
    expect(stub.calls.setModel.length).toBeGreaterThan(afterFirst);
    expect(stub.calls.setModel.at(-1)).toBe("fake-model-a");
  });

  it("intersects pending wakes with the request and refuses replays", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub, replies);
    await registry.run({
      sessionID: "ses-4",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
    });
    registry.noteWake("ses-4", "wake-1");
    const carried = registry.observeContext("ses-4", [
      { id: "m1", role: "user" },
      { id: "wake-1", role: "user" },
    ]);
    expect(carried).toEqual(["wake-1"]);
    await registry.run({
      sessionID: "ses-4",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go"), user("background done")],
      tools: toolSpecs,
      wakes: carried,
    });
    await expect(
      registry.run({
        sessionID: "ses-4",
        cwd: "/tmp/opencode-host-tools",
        modelId: "fake-model-a",
        prompt: [user("go"), user("background done")],
        tools: toolSpecs,
        wakes: ["wake-1"],
      }),
    ).rejects.toThrow(/already delivered/);
  });
});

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
