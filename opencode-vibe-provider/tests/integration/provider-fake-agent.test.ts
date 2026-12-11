/**
 * The provider against the real fake agent (scenarios `stream` + `model`):
 * discovery lists both advertised models, and a language-model call selects
 * its model over ACP before prompting — over the production facade and
 * process manager, with no network and no model.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { discoverModels } from "../../src/discovery.js";
import { VibeLanguageModel } from "../../src/language-model.js";
import { buildCatalog } from "../../src/publish.js";
import { createSemaphore } from "../../src/semaphore.js";
import { SessionRegistry } from "../../src/sessions.js";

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

function readJsonl(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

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
    // Phase 1 R6: the stream scenario's thought, tool and plan updates map
    // to reasoning/tool parts exactly once each.
    const types = parts.map((part) => part.type);
    expect(types).toContain("reasoning-delta");
    const toolCalls = parts.filter(
      (part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> =>
        part.type === "tool-call",
    );
    expect(toolCalls.map((part) => part.toolName)).toEqual(["edit", "todowrite"]);
    expect(toolCalls.every((part) => part.providerExecuted === true)).toBe(true);
    const toolResults = parts.filter((part) => part.type === "tool-result");
    expect(toolResults).toHaveLength(2);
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

    // R6: content now opens with the stream scenario's reasoning part.
    expect(result.content[0]?.type).toBe("reasoning");
    const textPart = result.content.find((part) => part.type === "text");
    const text = textPart?.type === "text" ? textPart.text : "";
    expect(text.length).toBeGreaterThan(0);
    expect(result.finishReason.unified).toBe("stop");
    expect(dirname(FAKE_AGENT)).toContain("fake-agent");
  });

  it("reuses one Vibe session across same-session provider calls", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const logPath = join(dir, ".requests.jsonl");
    const before = await fakeAgentProcesses();
    const registry = new SessionRegistry({
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
      env: {
        FAKE_AGENT_EVENTS: eventsPath,
        FAKE_AGENT_LOG: logPath,
        FAKE_AGENT_LOG_RESET: "1",
      },
    });
    const model = new VibeLanguageModel("fake-model-b", {
      semaphore: createSemaphore(2),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-persist-1",
      "x-vibe-agent-cwd": dir,
    };

    try {
      const first = await model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "first message" }] }],
        headers,
      });
      expect(first.content.some((part) => part.type === "text")).toBe(true);

      const second = await model.doGenerate({
        prompt: [
          { role: "user", content: [{ type: "text", text: "first message" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "first reply" }],
          },
          { role: "user", content: [{ type: "text", text: "second message" }] },
        ],
        headers,
      });
      expect(second.content.some((part) => part.type === "text")).toBe(true);
    } finally {
      await registry.disposeAll();
    }

    const events = readJsonl(eventsPath);
    expect(events.filter((event) => event["event"] === "session_new")).toHaveLength(1);
    const requests = readJsonl(logPath);
    const initialize = requests.find((entry) => entry["method"] === "initialize");
    const capabilities = initialize?.["clientCapabilities"] as
      | Record<string, unknown>
      | null
      | undefined;
    // Phase 0 R4: provider children do not offer client fs/terminal. The
    // SDK may still serialise fs with false flags; offered means true.
    const fs = capabilities?.["fs"] as Record<string, unknown> | undefined;
    expect(fs?.["readTextFile"]).not.toBe(true);
    expect(fs?.["writeTextFile"]).not.toBe(true);
    expect(capabilities?.["terminal"]).not.toBe(true);
    const methods = requests.map((entry) => entry["method"]);
    expect(methods.filter((method) => method === "session/prompt")).toHaveLength(2);
    expect(methods.filter((method) => method === "session/set_config_option")).toHaveLength(1);
    expect(await fakeAgentProcesses()).toBeLessThanOrEqual(before);
  });
});
