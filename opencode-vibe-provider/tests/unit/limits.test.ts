import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMetadataIndex,
  outputLimitsFor,
  parseAdminModels,
  parseCatalogueModels,
  parseManagedModels,
  readModelMetadata,
} from "../../src/limits.js";
import { buildCatalog } from "../../src/publish.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-home-"));
  dirs.push(dir);
  return dir;
}

const CATALOGUE = JSON.stringify({
  abc123: {
    stored_at_timestamp: 1,
    payload: {
      models: [
        {
          id: "mistral-large-4-0",
          aliases: ["mistral-large-4"],
          max_context_length: 1048576,
          capabilities: { vision: true, completion_chat: true },
        },
        {
          id: "zai-glm-5-3",
          aliases: ["glm-5-3", "zai-glm-5"],
          max_context_length: 1048576,
          capabilities: { vision: false },
        },
        {
          id: "zai-glm-5-3-flash",
          aliases: [],
          max_context_length: 1048576,
          capabilities: { vision: true },
        },
        {
          id: "zai-glm-5-3-flash-vibe-free",
          aliases: ["zai-glm-5-3-flash"],
          max_context_length: 262144,
          capabilities: { vision: true },
        },
      ],
    },
  },
});

const ADMIN_TOML = `
default_approval_policy = "smart-approve"

[utility_models]
smart_approve = "deepseek-4.1"

[[models]]
name = "mistral-large-4-0"
provider = "mistral"
alias = "mistral-large-4"
thinking = "high"
max_context_length = 1048576
supports_images = true

[[models]]
name = "deepseek-v4-1-flash-1017"
provider = "mistral"
alias = "deepseek-4.1"
max_context_length = 1048576
supports_images = true

[mcp_servers.example]
url = "https://example.invalid"

[[models]]
name = "zai-glm-5-4"
provider = "mistral"
alias = "glm-5.4"
max_context_length = 1048576
`;

describe("parseCatalogueModels", () => {
  it("reads id, aliases, context and vision from the wrapped payload", () => {
    const models = parseCatalogueModels(CATALOGUE);
    expect(models).toEqual([
      { id: "mistral-large-4-0", aliases: ["mistral-large-4"], context: 1048576, vision: true },
      { id: "zai-glm-5-3", aliases: ["glm-5-3", "zai-glm-5"], context: 1048576, vision: false },
      { id: "zai-glm-5-3-flash", aliases: [], context: 1048576, vision: true },
      {
        id: "zai-glm-5-3-flash-vibe-free",
        aliases: ["zai-glm-5-3-flash"],
        context: 262144,
        vision: true,
      },
    ]);
  });

  it("returns [] for malformed input", () => {
    expect(parseCatalogueModels("")).toEqual([]);
    expect(parseCatalogueModels("not json")).toEqual([]);
    expect(parseCatalogueModels("{}")).toEqual([]);
  });
});

describe("parseAdminModels", () => {
  it("reads only the [[models]] metadata fields and stops at other sections", () => {
    expect(parseAdminModels(ADMIN_TOML)).toEqual([
      { name: "mistral-large-4-0", alias: "mistral-large-4", context: 1048576, vision: true },
      { name: "deepseek-v4-1-flash-1017", alias: "deepseek-4.1", context: 1048576, vision: true },
      { name: "zai-glm-5-4", alias: "glm-5.4", context: 1048576 },
    ]);
  });
});

describe("buildMetadataIndex", () => {
  it("maps aliases to canonical metadata, with exact ids winning collisions", () => {
    const index = buildMetadataIndex(
      parseCatalogueModels(CATALOGUE),
      parseAdminModels(ADMIN_TOML),
    );
    expect(index.byAnyId.get("mistral-large-4")).toMatchObject({
      canonicalId: "mistral-large-4-0",
      preferredId: "mistral-large-4",
      context: 1048576,
      vision: true,
    });
    expect(index.byAnyId.get("deepseek-4.1")).toMatchObject({
      canonicalId: "deepseek-v4-1-flash-1017",
      context: 1048576,
    });
    // zai-glm-5-3-flash is an exact id AND the vibe-free model's alias:
    // the exact id's metadata must win.
    expect(index.byAnyId.get("zai-glm-5-3-flash")).toMatchObject({
      canonicalId: "zai-glm-5-3-flash",
      context: 1048576,
    });
    expect(index.byAnyId.get("zai-glm-5-3")?.vision).toBe(false);
    expect(index.byAnyId.get("glm-5.4")).toMatchObject({
      canonicalId: "zai-glm-5-4",
      context: 1048576,
    });
  });

  it("drops ambiguous aliases claimed by two models", () => {
    const index = buildMetadataIndex(
      [
        { id: "model-a", aliases: ["shared"] },
        { id: "model-b", aliases: ["shared"] },
      ],
      [],
    );
    expect(index.byAnyId.get("shared")).toBeUndefined();
    expect(index.byAnyId.get("model-a")?.canonicalId).toBe("model-a");
  });
});

describe("parseManagedModels", () => {
  it("reads TOML payloads oldest-first so newer values win the merge", () => {
    const older = '[[models]]\nname = "deepseek-v4-1-flash-1017"\nalias = "deepseek-4.1"\nmax_context_length = 1000000\n';
    const newer =
      '[[models]]\nname = "deepseek-v4-1-flash-1017" # comment\nalias = "deepseek-4.1"\nmax_context_length = 1048576\nsupports_images = true\n';
    const text = JSON.stringify({
      oldhash: { stored_at_timestamp: 10, payload: older },
      newhash: { stored_at_timestamp: 20, payload: newer },
    });
    const parsed = parseManagedModels(text);
    expect(parsed).toHaveLength(2);

    const index = buildMetadataIndex([], parsed);
    expect(index.byAnyId.get("deepseek-4.1")).toMatchObject({
      canonicalId: "deepseek-v4-1-flash-1017",
      context: 1048576,
      vision: true,
    });
  });
});

describe("readModelMetadata", () => {
  it("reads both files from a vibe home and tolerates missing files", () => {
    const home = tempHome();
    writeFileSync(join(home, "model_catalog_cache.json"), CATALOGUE);
    writeFileSync(join(home, "config.toml"), ADMIN_TOML);
    writeFileSync(
      join(home, "managed_config_cache.json"),
      JSON.stringify({
        managedhash: {
          stored_at_timestamp: 30,
          payload:
            '[[models]]\nname = "zai-glm-5-4"\nalias = "glm-5.4"\nmax_context_length = 1048576\n',
        },
      }),
    );
    const index = readModelMetadata(home);
    expect(index.byAnyId.get("deepseek-4.1")?.context).toBe(1048576);
    expect(index.byAnyId.get("glm-5.4")).toMatchObject({
      canonicalId: "zai-glm-5-4",
      context: 1048576,
    });

    const missing = tempHome();
    expect(readModelMetadata(missing).byAnyId.size).toBe(0);
  });
});

describe("outputLimitsFor + publish defaults (R8/R10)", () => {
  const mistral = new Map<string, unknown>([
    ["mistral-large-4", { limit: { output: 4096 } }],
    ["deepseek-v4-1", { limit: { output: 8192 } }],
    ["conflict-a", { limit: { output: 111 } }],
    ["conflict-b", { limit: { output: 222 } }],
  ]);

  it("matches exact ids, then agreeing aliases, and refuses conflicts", () => {
    const limits = outputLimitsFor(
      [
        { id: "mistral-large-4" },
        { id: "deepseek-4.1", aliases: ["deepseek-4.1", "deepseek-v4-1"] },
        { id: "conflicted", aliases: ["conflict-a", "conflict-b"] },
        { id: "unknown-model" },
      ],
      mistral,
    );
    expect(limits.get("mistral-large-4")).toBe(4096);
    expect(limits.get("deepseek-4.1")).toBe(8192);
    expect(limits.has("conflicted")).toBe(false);
    expect(limits.has("unknown-model")).toBe(false);
  });

  it("publishes output limits and thinking defaults, defaulting output to 32000", () => {
    const catalog = buildCatalog(
      {
        kind: "ok",
        image: false,
        models: [
          { id: "mistral-large-4", thinking: ["low", "high"] },
          { id: "other-model", thinking: ["low"] },
        ],
      },
      {
        outputLimits: new Map([["mistral-large-4", 4096]]),
        thinkingFor: (id) => (id === "mistral-large-4" ? "low" : null),
      },
    );
    const [first, second] = catalog.models as unknown as Array<Record<string, unknown>>;
    expect(first["limit"]).toMatchObject({ output: 4096 });
    expect(first["settings"]).toMatchObject({ thinking: "low" });
    expect(second["limit"]).toMatchObject({ output: 32000 });
    const secondSettings = second["settings"] as Record<string, unknown> | undefined;
    expect(secondSettings?.["thinking"]).toBeUndefined();
  });
});
