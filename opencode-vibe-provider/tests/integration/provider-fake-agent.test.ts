/**
 * The provider against the real fake agent (scenarios `stream` + `model`):
 * discovery lists both advertised models, and a language-model call selects
 * its model over ACP before prompting — over the production facade and
 * process manager, with no network and no model.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { discoverModels } from "../../src/discovery.js";
import { VibeLanguageModel } from "../../src/language-model.js";
import { buildCatalog } from "../../src/publish.js";
import { createSemaphore } from "../../src/semaphore.js";

const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);
const AGENT_ARGS = [FAKE_AGENT, "--scenario", "stream", "--scenario", "model"] as const;

const dirs: string[] = [];

function project(): string {
  const dir = mkdtempSync(join("/tmp/opencode", "vibe-provider-int-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeAgentProcesses(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("pgrep", ["-f", "fake-agent.mjs"], { shell: false });
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve(0));
    child.on("exit", (code) => {
      resolve(code === 0 ? out.split("\n").filter((line) => line.trim().length > 0).length : 0);
    });
  });
}

describe("vibe provider against the fake agent", () => {
  it("discovers all advertised models and publishes them on the provider", async () => {
    const discovery = await discoverModels({
      projectDir: project(),
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
      // The fake agent reports version 0.0.0-test by design; the floor is
      // production behaviour and covered by the unit tests.
      minVersion: null,
    });

    expect(discovery.kind).toBe("ok");
    if (discovery.kind !== "ok") return;
    expect(discovery.models.map((model) => model.id)).toEqual([
      "fake-model-a",
      "fake-model-b",
    ]);

    const catalog = buildCatalog(discovery);
    const info = catalog.info as unknown as Record<string, unknown>;
    expect(info["id"]).toBe("vibe-agent");
    expect(catalog.models).toHaveLength(2);
    expect(
      catalog.models.map((model) => (model as unknown as Record<string, unknown>)["name"]),
    ).toEqual(["fake-model-a", "fake-model-b"]);
  });

  it("serves a streamed generation on the selected model and reaps the child", async () => {
    const before = await fakeAgentProcesses();
    const model = new VibeLanguageModel("fake-model-b", {
      semaphore: createSemaphore(1),
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
    });

    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "say hello" }] }],
      headers: { "x-vibe-agent-cwd": project() },
    });
    const parts: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }

    const deltas = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join("");
    expect(deltas.length).toBeGreaterThan(0);
    const finish = parts[parts.length - 1];
    expect(finish?.type).toBe("finish");
    if (finish?.type === "finish") {
      expect(finish.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
    }
    expect(await fakeAgentProcesses()).toBeLessThanOrEqual(before);
  });

  it("serves doGenerate with the same wire path", async () => {
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
    });

    const result = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "say hello" }] }],
      headers: { "x-vibe-agent-cwd": project() },
    });

    expect(result.content[0]?.type).toBe("text");
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text.length).toBeGreaterThan(0);
    expect(result.finishReason.unified).toBe("stop");
    expect(dirname(FAKE_AGENT)).toContain("fake-agent");
  });
});
