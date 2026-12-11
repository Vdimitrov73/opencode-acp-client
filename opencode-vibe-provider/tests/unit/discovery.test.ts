import { describe, expect, it } from "vitest";
import {
  discoverModels,
  NOT_INSTALLED_MODEL,
  OUTDATED_MODEL,
} from "../../src/discovery.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

describe("discoverModels", () => {
  it("lists every advertised model with its thinking levels and image flag", async () => {
    const stub = makeStubCreateAgent({
      image: true,
      models: ["fake-model-a", "fake-model-b"],
      thinkingByModel: { "fake-model-a": ["low", "high"], "fake-model-b": ["max"] },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery).toEqual({
      kind: "ok",
      image: true,
      models: [
        { id: "fake-model-a", thinking: ["low", "high"] },
        { id: "fake-model-b", thinking: ["max"] },
      ],
    });
    expect(stub.calls.setModel).toEqual(["fake-model-a", "fake-model-b"]);
    expect(stub.calls.prompts).toEqual([]);
    expect(stub.calls.disposed).toBe(1);
  });

  it("returns the outdated placeholder below the runtime floor without prompting", async () => {
    const stub = makeStubCreateAgent({ version: "3.1.2" });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery.kind).toBe("placeholder");
    if (discovery.kind === "placeholder") {
      expect(discovery.modelId).toBe(OUTDATED_MODEL);
      expect(discovery.text).toContain("uv tool upgrade mistral-vibe");
    }
    expect(stub.calls.prompts).toEqual([]);
    expect(stub.calls.disposed).toBe(1);
  });

  it("returns the not-installed placeholder when creation fails", async () => {
    const discovery = await discoverModels({
      createAgent: async () => {
        throw new Error("spawn vibe-acp ENOENT");
      },
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery.kind).toBe("placeholder");
    if (discovery.kind === "placeholder") {
      expect(discovery.modelId).toBe(NOT_INSTALLED_MODEL);
      expect(discovery.text).toContain("uv tool install mistral-vibe");
    }
  });

  it("skips aliases the runtime refuses to switch to", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a", "fake-model-b"],
      failSetModelFor: new Set(["fake-model-b"]),
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery).toMatchObject({
      kind: "ok",
      models: [{ id: "fake-model-a", thinking: [] }],
    });
  });
});
