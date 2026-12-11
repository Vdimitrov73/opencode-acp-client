/**
 * Per-call model selection end to end: the real plugin execute path against
 * the fake agent's `model` scenario (session/new advertises fake-model-a/b,
 * session/set_config_option switches between them). Proves the wire order
 * (set_config_option before session/prompt), the report model line, and that
 * an unknown alias fails before any prompt is sent.
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHarness,
  disposeAll,
  isAlive,
  makeProject,
  resultStatus,
  resultText,
  type Harness,
} from "./helpers/execute-harness.js";

const projects: string[] = [];
const harnesses: Harness[] = [];

function harness(options: Parameters<typeof createHarness>[0]): Harness {
  const created = createHarness(options);
  harnesses.push(created);
  return created;
}

function project(prefix: string): string {
  const dir = makeProject(prefix);
  projects.push(dir);
  return dir;
}

afterEach(async () => {
  for (const created of harnesses.splice(0)) await disposeAll(created);
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function expectReaped(created: Harness): Promise<void> {
  for (const invocation of created.invocations) {
    if (invocation.pid <= 0) continue;
    expect(isAlive(invocation.pid), `orphan fake-agent pid ${invocation.pid}`).toBe(false);
  }
}

describe("delegate_to_mistral_vibe model selection (fake agent)", () => {
  it("selects the requested model before the prompt and reports it", async () => {
    const created = harness({
      scenarios: ["stream", "model"],
      project: project("plugin-model-"),
    });

    const result = await created.execute(
      { task: "say hello", model: "fake-model-b" },
      created.context,
    );

    expect(resultStatus(result)).toBe("completed");
    expect(resultText(result)).toContain("model: fake-model-b");

    const invocation = created.invocations[0];
    expect(invocation).toBeDefined();
    expect(invocation?.events()).toContainEqual(
      expect.objectContaining({
        event: "set_config_option",
        configId: "model",
        value: "fake-model-b",
      }),
    );
    const methods = invocation?.log().map((entry) => entry.method) ?? [];
    expect(methods.indexOf("session/set_config_option")).toBeGreaterThan(-1);
    expect(methods.indexOf("session/set_config_option")).toBeLessThan(
      methods.indexOf("session/prompt"),
    );

    await expectReaped(created);
  });

  it("fails before any prompt when the alias is not advertised", async () => {
    const created = harness({
      scenarios: ["stream", "model"],
      project: project("plugin-model-bad-"),
    });

    const result = await created.execute(
      { task: "say hello", model: "nope" },
      created.context,
    );

    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("unknown model 'nope'");
    expect(resultText(result)).not.toContain("\nmodel:");

    const invocation = created.invocations[0];
    const methods = invocation?.log().map((entry) => entry.method) ?? [];
    expect(methods).not.toContain("session/prompt");

    await expectReaped(created);
  });

  it("omits model selection entirely when model is not given", async () => {
    const created = harness({
      scenarios: ["stream", "model"],
      project: project("plugin-model-default-"),
    });

    const result = await created.execute({ task: "say hello" }, created.context);

    expect(resultStatus(result)).toBe("completed");
    expect(resultText(result)).not.toContain("\nmodel:");

    const invocation = created.invocations[0];
    const methods = invocation?.log().map((entry) => entry.method) ?? [];
    expect(methods).not.toContain("session/set_config_option");

    await expectReaped(created);
  });
});
