/**
 * Unit tests for the terminal host (src/acp/terminal.ts).
 *
 * These cover the two behaviors the fake-agent integration test cannot isolate:
 * the optional wait_for_exit timeout and byte-limit truncation at a character
 * boundary. Real children are spawned so the exit path is genuine.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CreateTerminalRequest,
  WaitForTerminalExitRequest,
} from "@agentclientprotocol/sdk";
import {
  buildRootSet,
  createTerminalHost,
  type RootSet,
  type TerminalHost,
} from "../../src/acp/index.js";

const TMP_ROOT = tmpdir();
const dirs: string[] = [];
const hosts: TerminalHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.releaseAll("test-cleanup");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createFixture(): Promise<{ project: string; rootSet: RootSet }> {
  const project = mkdtempSync(join(TMP_ROOT, "acp-terminal-"));
  dirs.push(project);
  return { project, rootSet: await buildRootSet({ cwd: project }) };
}

function makeHost(rootSet: RootSet, killGraceMs?: number): TerminalHost {
  const host = createTerminalHost({
    rootSet,
    ...(killGraceMs === undefined ? {} : { killGraceMs }),
  });
  hosts.push(host);
  return host;
}

function createRequest(
  project: string,
  args: readonly string[],
  outputByteLimit?: number,
): CreateTerminalRequest {
  return {
    sessionId: "s1",
    command: process.execPath,
    args: [...args],
    cwd: project,
    ...(outputByteLimit === undefined ? {} : { outputByteLimit }),
  };
}

describe("terminal host", () => {
  it("honors a wait_for_exit timeout", async () => {
    const { project, rootSet } = await createFixture();
    const host = makeHost(rootSet, 100);

    const created = await host.create(
      createRequest(project, ["-e", "setTimeout(() => undefined, 5000)"]),
    );
    const params = {
      sessionId: "s1",
      terminalId: created.terminalId,
      timeoutMs: 50,
    } as WaitForTerminalExitRequest & { timeoutMs: number };

    await expect(host.waitForExit(params)).rejects.toMatchObject({ code: -32002 });
    await host.release({ sessionId: "s1", terminalId: created.terminalId });
    expect(host.count).toBe(0);
  });

  it("returns the tail of the output within outputByteLimit and reports truncation", async () => {
    const { project, rootSet } = await createFixture();
    const host = makeHost(rootSet);

    const created = await host.create(
      createRequest(project, ["-e", "process.stdout.write('abcdef')"], 3),
    );
    const exit = await host.waitForExit({ sessionId: "s1", terminalId: created.terminalId });
    expect(exit.exitCode).toBe(0);
    expect(exit.signal).toBeNull();

    const output = await host.output({ sessionId: "s1", terminalId: created.terminalId });
    expect(output.output).toBe("def");
    expect(output.truncated).toBe(true);
    expect(output.exitStatus?.exitCode).toBe(0);

    await host.release({ sessionId: "s1", terminalId: created.terminalId });
    // Release is idempotent.
    await expect(
      host.release({ sessionId: "s1", terminalId: created.terminalId }),
    ).resolves.toEqual({});
    await expect(
      host.output({ sessionId: "s1", terminalId: created.terminalId }),
    ).rejects.toMatchObject({ code: -32002 });
  });

  it("refuses a cwd outside the root and an empty command", async () => {
    const { rootSet } = await createFixture();
    const host = makeHost(rootSet);

    await expect(
      host.create({ sessionId: "s1", command: process.execPath, cwd: "/etc" }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(host.create({ sessionId: "s1", command: "   " })).rejects.toMatchObject({
      code: -32602,
    });
  });
});
