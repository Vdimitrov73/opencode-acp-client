/**
 * Unit tests for the ACP client handshake (src/acp/client.ts).
 *
 * The agent side is the SDK agent app connected in-process through two
 * PassThrough pipes. That makes the wire real (NDJSON framing, JSON-RPC
 * dispatch, error conversion) without spawning a subprocess.
 */

import { PassThrough, Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import { ProtocolError } from "../../src/core/errors.js";
import type { ProcessHandle } from "../../src/core/process.js";
import { AcpClient } from "../../src/acp/index.js";

interface InProcessAgent {
  readonly handle: ProcessHandle;
  readonly initializeParams: () => acp.InitializeRequest | null;
  close(): void;
}

function createInProcessAgent(
  respond: (
    params: acp.InitializeRequest,
    ctx: acp.AgentRequestContext<acp.InitializeRequest>,
  ) => acp.InitializeResponse,
): InProcessAgent {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  let initializeParams: acp.InitializeRequest | null = null;

  const handle: ProcessHandle = {
    pid: 4242,
    stdin: toAgent,
    stdout: toClient,
    stderr: new PassThrough(),
    exited: new Promise<never>(() => undefined),
    startupTimedOut: false,
    running: true,
    onExit: () => () => undefined,
    onStderrLine: () => () => undefined,
    stderrTail: () => [],
    waitForExit: () => new Promise<never>(() => undefined),
    kill: () => true,
  };

  const app = acp.agent({ name: "in-process-agent" });
  app.onRequest(acp.methods.agent.initialize, (ctx) => {
    initializeParams = ctx.params;
    return respond(ctx.params, ctx);
  });
  app.onRequest("*", (ctx) => {
    throw acp.RequestError.methodNotFound(ctx.method);
  });
  const connection = app.connect(
    acp.ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent)),
  );

  return {
    handle,
    initializeParams: () => initializeParams,
    close: () => {
      connection.close();
    },
  };
}

function clientInfo(): { name: string; version: string } {
  return { name: "test-client", version: "0.0.0" };
}

describe("AcpClient capability advertisement", () => {
  it("advertises only capabilities backed by a registered handler", async () => {
    const agent = createInProcessAgent(() => ({
      protocolVersion: 1,
      agentInfo: { name: "test-agent", version: "1.0.0" },
      agentCapabilities: { loadSession: false },
    }));
    const client = new AcpClient({ process: agent.handle, clientInfo: clientInfo() });

    const ledger = await client.start();
    const params = agent.initializeParams();

    expect(params).not.toBeNull();
    // No fs/terminal handlers were supplied, so none may be promised. The SDK
    // normalizes absent capability fields to explicit `false`; what matters is
    // that nothing is advertised as supported.
    const capabilities = params?.clientCapabilities;
    expect(capabilities?.fs?.readTextFile ?? false).toBe(false);
    expect(capabilities?.fs?.writeTextFile ?? false).toBe(false);
    expect(capabilities?.terminal ?? false).toBe(false);
    expect(capabilities?.elicitation ?? null).toBeNull();
    expect(ledger.advertised).toEqual({});
    expect(ledger.protocolVersion).toBe(1);
    expect(client.supports("session.load")).toBe(false);

    await client.close();
    agent.close();
  });

  it("maps agent capabilities into the feature ledger", async () => {
    const agent = createInProcessAgent(() => ({
      protocolVersion: 1,
      agentInfo: { name: "test-agent", version: "2.0.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: {}, close: {} },
        auth: { logout: {} },
      },
      authMethods: [{ id: "browser-auth", name: "Browser" }],
    }));
    const client = new AcpClient({ process: agent.handle, clientInfo: clientInfo() });

    const ledger = await client.start();
    expect([...ledger.supported].sort()).toEqual([
      "auth.logout",
      "prompt.embeddedContext",
      "prompt.image",
      "session.close",
      "session.list",
      "session.load",
    ]);
    expect(ledger.authMethods).toEqual([{ id: "browser-auth", name: "Browser" }]);
    expect(client.agentInfo?.name).toBe("test-agent");

    await client.close();
    agent.close();
  });

  it("closes instead of forcing a newer protocol version", async () => {
    const agent = createInProcessAgent(() => ({
      protocolVersion: 2,
      agentInfo: { name: "future-agent", version: "9.0.0" },
    }));
    const client = new AcpClient({ process: agent.handle, clientInfo: clientInfo() });

    await expect(client.start()).rejects.toBeInstanceOf(ProtocolError);
    expect(client.protocolVersion).toBeNull();
    expect(client.status).toBe("closed");

    agent.close();
  });
});

describe("AcpClient reverse request policy", () => {
  it("answers an unknown agent request with -32601 instead of leaving it hanging", async () => {
    let observed: unknown = null;
    const agent = createInProcessAgent((_params, ctx) => {
      // Fire after initialize has been answered; the client must still answer.
      setTimeout(() => {
        void ctx.client
          .request<unknown, Record<string, never>>("x/unknown-method", {})
          .then(
            () => {
              observed = "resolved";
            },
            (error: unknown) => {
              observed = error;
            },
          );
      }, 10);
      return { protocolVersion: 1, agentInfo: { name: "test-agent", version: "1.0.0" } };
    });
    const client = new AcpClient({ process: agent.handle, clientInfo: clientInfo() });
    await client.start();

    await waitFor(() => observed !== null, 2_000);
    expect(observed).toBeInstanceOf(acp.RequestError);
    expect((observed as acp.RequestError).code).toBe(-32601);

    await client.close();
    agent.close();
  });

  it("answers a permission request cancelled when no handler is registered", async () => {
    let outcome: unknown = null;
    const agent = createInProcessAgent((_params, ctx) => {
      setTimeout(() => {
        void ctx.client
          .request(acp.methods.client.session.requestPermission, {
            sessionId: "s1",
            toolCall: { toolCallId: "tc1", title: "run", kind: "execute" },
            options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
          })
          .then((response: acp.RequestPermissionResponse) => {
            outcome = response.outcome;
          });
      }, 10);
      return { protocolVersion: 1, agentInfo: { name: "test-agent", version: "1.0.0" } };
    });
    const client = new AcpClient({ process: agent.handle, clientInfo: clientInfo() });
    await client.start();

    await waitFor(() => outcome !== null, 2_000);
    expect(outcome).toEqual({ outcome: "cancelled" });

    await client.close();
    agent.close();
  });
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met within timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
