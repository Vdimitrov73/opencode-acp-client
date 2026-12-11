import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverModels,
  NOT_INSTALLED_MODEL,
  OUTDATED_MODEL,
} from "../../src/discovery.js";
import { buildMetadataIndex } from "../../src/limits.js";
import { buildCatalog } from "../../src/publish.js";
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
      version: "3.2.2",
      models: [
        { id: "fake-model-a", thinking: ["low", "high"], aliases: ["fake-model-a"] },
        { id: "fake-model-b", thinking: ["max"], aliases: ["fake-model-b"] },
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

  it("collapses alias/name pairs to one model carrying catalogue context and vision", async () => {
    const stub = makeStubCreateAgent({
      models: [
        "mistral-large-4",
        "mistral-large-4-0",
        "deepseek-4.1",
        "deepseek-v4-1-flash-1017",
        "glm-5.4",
      ],
      thinkingByModel: {
        "mistral-large-4": ["low", "high"],
        "deepseek-4.1": ["off", "high", "max"],
        "glm-5.4": ["low", "high", "max"],
      },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      metadata: buildMetadataIndex(
        [
          { id: "mistral-large-4-0", aliases: ["mistral-large-4"], context: 1048576, vision: true },
        ],
        [
          { name: "mistral-large-4-0", alias: "mistral-large-4", context: 1048576, vision: true },
          { name: "deepseek-v4-1-flash-1017", alias: "deepseek-4.1", context: 1048576, vision: true },
          { name: "zai-glm-5-4", alias: "glm-5.4", context: 1048576 },
        ],
      ),
    });

    expect(discovery).toEqual({
      kind: "ok",
      image: false,
      version: "3.2.2",
      models: [
        {
          id: "mistral-large-4",
          thinking: ["low", "high"],
          context: 1048576,
          vision: true,
          aliases: ["mistral-large-4", "mistral-large-4-0"],
        },
        {
          id: "deepseek-4.1",
          thinking: ["off", "high", "max"],
          context: 1048576,
          vision: true,
          aliases: ["deepseek-4.1", "deepseek-v4-1-flash-1017"],
        },
        {
          id: "glm-5.4",
          thinking: ["low", "high", "max"],
          context: 1048576,
          aliases: ["glm-5.4"],
        },
      ],
    });

    const catalog = buildCatalog(discovery);
    const first = catalog.models[0] as unknown as Record<string, unknown>;
    expect(first["limit"]).toMatchObject({ context: 1048576 });
    expect(first["capabilities"]).toMatchObject({ input: ["text", "image"] });
  });

  it("publishes catalogue vision=false as text-only even when the runtime takes images", () => {
    const catalog = buildCatalog({
      kind: "ok",
      image: true,
      models: [{ id: "zai-glm-5-3", thinking: ["high"], context: 1048576, vision: false }],
    });
    const model = catalog.models[0] as unknown as Record<string, unknown>;
    expect(model["limit"]).toMatchObject({ context: 1048576 });
    expect(model["capabilities"]).toMatchObject({ input: ["text"] });
  });

  it("reads thinking levels from _meta without switching models (R8)", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a", "fake-model-b"],
      thinkingLevelsByModel: { "fake-model-a": ["low", "high"], "fake-model-b": ["max"] },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });
    expect(discovery.kind).toBe("ok");
    if (discovery.kind === "ok") {
      expect(discovery.models.map((m) => m.thinking)).toEqual([
        ["low", "high"],
        ["max"],
      ]);
    }
    // No per-model switch was needed to learn the levels.
    expect(stub.calls.setModel).toEqual([]);
  });

  it("serves a fresh catalogue cache without spawning, and misses when stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-catcache-"));
    const cachePath = join(dir, "catalog.json");
    try {
      const stub = makeStubCreateAgent({
        models: ["fake-model-a"],
        thinkingByModel: { "fake-model-a": ["high"] },
      });
      const first = await discoverModels({
        createAgent: stub.createAgent,
        projectDir: "/tmp/opencode-discovery",
        cachePath,
        cacheKey: "path-default",
        now: () => 1_000_000,
      });
      expect(first.kind).toBe("ok");
      expect(stub.calls.creates).toBe(1);

      const second = await discoverModels({
        createAgent: stub.createAgent,
        projectDir: "/tmp/opencode-discovery",
        cachePath,
        cacheKey: "path-default",
        now: () => 1_000_000 + 60_000,
      });
      expect(second).toEqual(first);
      expect(stub.calls.creates).toBe(1);

      // Past the 6 h TTL (and under a different binary key) it discovers again.
      await discoverModels({
        createAgent: stub.createAgent,
        projectDir: "/tmp/opencode-discovery",
        cachePath,
        cacheKey: "path-default",
        now: () => 1_000_000 + 7 * 60 * 60_000,
      });
      expect(stub.calls.creates).toBe(2);
      await discoverModels({
        createAgent: stub.createAgent,
        projectDir: "/tmp/opencode-discovery",
        cachePath,
        cacheKey: "/other/vibe-acp",
        now: () => 1_000_000 + 7 * 60 * 60_000 + 1_000,
      });
      expect(stub.calls.creates).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
