import { describe, expect, it } from "vitest";
import { VibeLanguageModel, CWD_HEADER } from "../../src/language-model.js";
import {
  GENERATION_HEADER,
  registerGeneration,
  retireGeneration,
  resolveGeneration,
} from "../../src/router.js";
import { createSemaphore } from "../../src/semaphore.js";
import { SessionRegistry } from "../../src/sessions.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

describe("generation router (R9)", () => {
  it("registers, resolves, and retires only the owning registry", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registerGeneration("gen-test-1", registry);
    try {
      expect(resolveGeneration("gen-test-1")).toBe(registry);
      retireGeneration("gen-test-1", {} as SessionRegistry);
      expect(resolveGeneration("gen-test-1")).toBe(registry);
      retireGeneration("gen-test-1", registry);
      expect(resolveGeneration("gen-test-1")).toBeUndefined();
    } finally {
      await registry.disposeAll();
    }
  });

  it("routes a stale model instance to the live generation, or refuses loudly", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registerGeneration("gen-test-2", registry);
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      // No sessions dep: routing must come from the header alone.
    });
    const headers = {
      [CWD_HEADER]: "/tmp/opencode-router",
      [GENERATION_HEADER]: "gen-test-2",
      "x-opencode-session-id": "ses-router-1",
    };
    try {
      const result = await model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers,
      });
      expect(result.content).toMatchObject([{ type: "text", text: "ok" }]);

      retireGeneration("gen-test-2", registry);
      await expect(
        model.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi again" }] }],
          headers,
        }),
      ).rejects.toThrow(/Nothing was sent to Vibe/);
    } finally {
      retireGeneration("gen-test-2", registry);
      await registry.disposeAll();
    }
  });
});
