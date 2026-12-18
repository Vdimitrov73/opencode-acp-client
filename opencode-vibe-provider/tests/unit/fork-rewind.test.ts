import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { SessionRegistry, type SessionRunInput } from "../../src/sessions.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function input(sessionID: string, prompt: LanguageModelV3Prompt): SessionRunInput {
  return { sessionID, cwd: "/tmp/opencode-fork", modelId: "fake-model-a", prompt };
}

const snapshot = [
  { id: "u1", role: "user" },
  { id: "a1", role: "assistant", providerID: "vibe-agent" },
  { id: "u2", role: "user" },
  { id: "a2", role: "assistant", providerID: "vibe-agent" },
  { id: "u3", role: "user" },
];

describe("native fork/rewind lineage (R16)", () => {
  it("falls back to a seeded restart when the packed seed has no before edge (N4)", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);

    // Legacy string boundary = before(u2). The seed journal entry packs
    // one+two, so no journal edge ends at or before u2's index: PVLPM
    // edge semantics fall back to a seeded restart (previously this
    // forked at the packed entry and trimmed lineage inside it).
    await registry.applyFork("ses-1", "u2");
    expect(stub.calls.forks).toEqual([]);

    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    const lastPrompt = stub.calls.prompts.at(-1) ?? "";
    expect(lastPrompt).toContain("User: one");
    expect(lastPrompt).toContain("User: two");
  });

  it("rewinds at the boundary and redelivers only the cut tail", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);

    // Boundary at u3: _rewind/to drops the entry CONTAINING u3 (the
    // follow-up entry, replay-1) and everything after it, keeping
    // "one"+"two" (N4 corrected semantics - named entry is removed).
    await registry.applyRevert("ses-1", "u3");
    expect(stub.calls.rewinds).toEqual(["replay-1"]);

    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("falls back to a seeded restart when the boundary is unmappable", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one")]));
    registry.observeContext("ses-1", snapshot);
    await registry.applyFork("ses-1", "nope-not-in-snapshot");
    const createsBefore = stub.calls.creates;
    await registry.run(input("ses-1", [user("one"), user("two")]));
    // Seeded restart (the prompt is the full transcript again, not an
    // incremental "two"); the prestart spare may satisfy the spawn.
    expect(stub.calls.creates).toBeGreaterThanOrEqual(createsBefore);
    expect(stub.calls.prompts.at(-1)).toContain("User: one");
    expect(stub.calls.prompts.at(-1)).toContain("User: two");
  });
});

describe("fork boundaries before/through (N4)", () => {
  async function seededRegistry() {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);
    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);
    return { stub, registry };
  }

  // Journal shape in these tests: the seed entry (replay-0) packs
  // one+two (covers 2); the follow-up entry (replay-1) carries three.

  it("through a user boundary retains that user (fork at its journal entry)", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-1", { type: "through", messageID: "u2" });
    expect(stub.calls.forks).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("through an assistant boundary retains the turn it ended", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-1", { type: "through", messageID: "a2" });
    expect(stub.calls.forks).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("before an assistant boundary keeps the same edge as through", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-1", { type: "before", messageID: "a2" });
    expect(stub.calls.forks).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("revert to a user boundary rewinds the entry containing it (packed seed goes whole)", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyRevert("ses-1", "u2");
    // Real _rewind/to drops the named entry and everything after it. u2
    // sits in the packed seed entry, so the whole entry goes and the
    // next prompt re-seeds [one, two] into the emptied session.
    expect(stub.calls.rewinds).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two")]));
    const lastPrompt = stub.calls.prompts.at(-1) ?? "";
    expect(lastPrompt).toContain("User: one");
    expect(lastPrompt).toContain("User: two");
  });

  it("revert to an assistant boundary rewinds the following entry", async () => {
    const { stub, registry } = await seededRegistry();
    // To a2 (the answer after u2): nothing after a2 is retained, so the
    // entry carrying u3 is the one removed.
    await registry.applyRevert("ses-1", "a2");
    expect(stub.calls.rewinds).toEqual(["replay-1"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("parent->child fork: child adopts the forked session trimmed, parent untouched", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-child", { type: "through", messageID: "u2" }, "ses-1");
    expect(stub.calls.forks).toEqual(["replay-0"]);

    // Child host history after a through-u2 fork is [one, two]; the next
    // ask continues the forked Vibe session instead of re-seeding.
    await registry.run(input("ses-child", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");

    // Parent lineage is not trimmed by the child's fork.
    await registry.run(input("ses-1", [user("one"), user("two"), user("three"), user("four")]));
    expect(stub.calls.prompts.at(-1)).toBe("four");
  });
});

describe("thinking state reset on lineage changes", () => {
  it("re-applies thinking after a fork", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);
    const withThinking = (texts: LanguageModelV3Prompt) =>
      registry.run({ ...input("ses-1", texts), thinking: "high" });

    await withThinking([user("one"), user("two")]);
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(1);
    registry.observeContext("ses-1", snapshot);
    await registry.applyFork("ses-1", { type: "through", messageID: "u2" });
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(2);
  });

  it("re-applies thinking after a revert", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);
    const withThinking = (texts: LanguageModelV3Prompt) =>
      registry.run({ ...input("ses-1", texts), thinking: "high" });

    await withThinking([user("one"), user("two")]);
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(1);
    registry.observeContext("ses-1", snapshot);
    await registry.applyRevert("ses-1", "u3");
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(2);
  });
});

describe("foreign catch-up (R16)", () => {
  it("delivers another provider's turns ahead of the new ask without re-seeding", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one")]));
    const before = stub.calls.creates;

    const prompt: LanguageModelV3Prompt = [
      user("one"),
      {
        role: "assistant",
        content: [{ type: "text", text: "foreign answer" }],
      } as never,
      user("two"),
      user("three"),
    ];
    registry.observeContext("ses-1", [
      { id: "u1", role: "user" },
      { id: "foreign-1", role: "assistant", providerID: "anthropic" },
      { id: "u2", role: "user" },
      { id: "u3", role: "user" },
    ]);
    await registry.run(input("ses-1", prompt));

    expect(stub.calls.creates).toBe(before);
    const delivered = stub.calls.prompts.at(-1) ?? "";
    expect(delivered).toContain("foreign answer");
    expect(delivered).toContain("two");
    expect(delivered).toContain("three");
    expect(delivered).not.toContain("User: one");
  });
});

describe("prestart spare elicitation (F1)", () => {
  it("keeps elicitation available on an adopted spare", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      elicitOnRun: { mode: "form", message: "Pick" },
    });
    const seen: unknown[] = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      elicitation: async (request, ctx) => {
        seen.push([ctx.sessionID, request]);
        return { action: "accept", content: { q: "a" } };
      },
    });
    registries.push(registry);

    registry.warmSpare("/tmp/opencode-spare");
    await viWaitFor(() => {
      if (stub.calls.creates !== 1) throw new Error("spare not warmed");
    });
    // The spare was created WITH an elicitation handler present, so the
    // capability was advertised at its initialize.
    expect(typeof stub.calls.options[0]?.handlers?.elicitationCreate).toBe("function");

    await registry.run({ ...input("ses-1", [user("hi")]), cwd: "/tmp/opencode-spare" });
    expect(stub.calls.elicitations).toEqual([{ action: "accept", content: { q: "a" } }]);
    expect(seen).toEqual([["ses-1", { mode: "form", message: "Pick" }]]);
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
