/**
 * Unit tests for the ACP client handshake (src/acp/client.ts).
 *
 * The agent side is the SDK agent app connected in-process through two
 * PassThrough pipes. That makes the wire real (NDJSON framing, JSON-RPC
 * dispatch, error conversion) without spawning a subprocess.
 */

import { PassThrough, Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { StartupTimeoutError } from "../../src/core/errors.js";
import * as acp from "@agentclientprotocol/sdk";
import {
  AppError,
  ConnectionClosedError,
  ElicitationRefusedConnectionEndedError,
  PromptIdleTimeoutError,
  ProtocolError,
} from "../../src/core/errors.js";
import type { ProcessHandle } from "../../src/core/process.js";
import { AcpClient } from "../../src/acp/index.js";

interface InProcessAgent {
  readonly handle: ProcessHandle;
  readonly initializeParams: () => acp.InitializeRequest | null;
  close(): void;
  /** Abruptly ends both pipes (transport death, no protocol close). */
  killTransport(): void;
}

function createInProcessAgent(
  respond: (
    params: acp.InitializeRequest,
    ctx: acp.AgentRequestContext<acp.InitializeRequest>,
  ) => acp.InitializeResponse | Promise<acp.InitializeResponse>,
  onPrompt?: (
    ctx: acp.AgentRequestContext<acp.PromptRequest>,
  ) => Promise<acp.PromptResponse>,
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
  if (onPrompt !== undefined) {
    app.onRequest(acp.methods.agent.session.prompt, onPrompt);
  }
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
    killTransport: () => {
      toClient.end();
      toAgent.destroy();
      try {
        connection.close();
      } catch {
        // Already closed.
      }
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

describe("AcpClient prompt idle timeout", () => {
  const initOk = (): acp.InitializeResponse => ({
    protocolVersion: 1,
    agentInfo: { name: "test-agent", version: "1.0.0" },
  });

  async function chunk(
    ctx: acp.AgentRequestContext<acp.PromptRequest>,
    sessionId: string,
    text: string,
  ): Promise<void> {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        messageId: "msg-idle-1",
      },
    });
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
    });
  }

  it("completes a prompt that outlives the fixed request timeout while updates arrive", async () => {
    const agent = createInProcessAgent(initOk, async (ctx) => {
      for (let index = 0; index < 6; index += 1) {
        await chunk(ctx, "s1", `chunk ${index} `);
        await delay(90);
      }
      return { stopReason: "end_turn" };
    });
    // Fixed timeout (250 ms) is far below the ~540 ms stream; only the
    // activity-reset idle window (2 s) lets the prompt complete.
    const client = new AcpClient({
      process: agent.handle,
      clientInfo: clientInfo(),
      requestTimeoutMs: 250,
    });
    await client.start();
    let updates = 0;
    const off = client.onUpdate(() => {
      updates += 1;
    });

    const response = await client.request<{ stopReason: string }>(
      acp.methods.agent.session.prompt,
      { sessionId: "s1", prompt: [{ type: "text", text: "go" }] },
      { idleTimeoutMs: 2_000, idleSessionId: "s1" },
    );

    expect(response.stopReason).toBe("end_turn");
    expect(updates).toBe(6);
    off();
    await client.close();
    agent.close();
  });

  it("times out on inactivity; updates for other sessions do not reset the timer", async () => {
    const agent = createInProcessAgent(initOk, async (ctx) => {
      for (let index = 0; index < 30; index += 1) {
        try {
          await chunk(ctx, "other-session", "noise ");
        } catch {
          break;
        }
        await delay(50);
      }
      return { stopReason: "end_turn" };
    });
    const client = new AcpClient({
      process: agent.handle,
      clientInfo: clientInfo(),
      requestTimeoutMs: 10_000,
    });
    await client.start();

    await expect(
      client.request(
        acp.methods.agent.session.prompt,
        { sessionId: "s1", prompt: [{ type: "text", text: "go" }] },
        { idleTimeoutMs: 350, idleSessionId: "s1" },
      ),
    ).rejects.toBeInstanceOf(PromptIdleTimeoutError);

    await client.close();
    agent.close();
  });

  it("counts a reverse request for the session as activity", async () => {
    const agent = createInProcessAgent(initOk, async (ctx) => {
      await delay(400);
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: "s1",
        toolCall: { toolCallId: "tc1", title: "run", kind: "execute" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      });
      await delay(1_000);
      await chunk(ctx, "s1", "after permission ");
      await delay(100);
      return { stopReason: "end_turn" };
    });
    const client = new AcpClient({
      process: agent.handle,
      clientInfo: clientInfo(),
      requestTimeoutMs: 10_000,
    });
    await client.start();

    // Idle 1.2 s from t=0 would fire at 1.2 s, before the 1.4 s chunk; the
    // reverse request at 0.4 s (and the chunk itself) must hold it open.
    const response = await client.request<{ stopReason: string }>(
      acp.methods.agent.session.prompt,
      { sessionId: "s1", prompt: [{ type: "text", text: "go" }] },
      { idleTimeoutMs: 1_200, idleSessionId: "s1" },
    );
    expect(response.stopReason).toBe("end_turn");

    await client.close();
    agent.close();
  });

  it("keeps the fixed timeout for requests without idle options", async () => {
    const agent = createInProcessAgent(initOk, async () => {
      await delay(700);
      return { stopReason: "end_turn" };
    });
    const client = new AcpClient({
      process: agent.handle,
      clientInfo: clientInfo(),
      requestTimeoutMs: 200,
    });
    await client.start();

    const failure: unknown = await client
      .request(acp.methods.agent.session.prompt, {
        sessionId: "s1",
        prompt: [{ type: "text", text: "go" }],
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(AppError);
    expect(failure).not.toBeInstanceOf(PromptIdleTimeoutError);
    expect((failure as AppError).message).toContain("timed out after 200ms");

    await client.close();
    agent.close();
  });
});

describe("AcpClient initialize startup budget", () => {
  it("uses startupTimeoutMs for initialize and reports a StartupTimeoutError", async () => {
    const agent = createInProcessAgent(
      () => new Promise<acp.InitializeResponse>(() => undefined),
    );
    const client = new AcpClient({
      process: agent.handle,
      clientInfo: clientInfo(),
      requestTimeoutMs: 10_000,
      startupTimeoutMs: 100,
    });

    const failure: unknown = await client.start().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(StartupTimeoutError);
    expect((failure as StartupTimeoutError).code).toBe("startup-timeout");
    expect((failure as StartupTimeoutError).message).toContain("ACP initialize timed out after 100ms");
    await client.close().catch(() => undefined);
    agent.close();
  });
});

describe("AcpClient elicitation handshake recovery (N7)", () => {
  const okResponse = (): acp.InitializeResponse => ({
    protocolVersion: 1,
    agentInfo: { name: "test-agent", version: "1.0.0" },
    agentCapabilities: { loadSession: false },
  });

  function elicitationClient(agent: InProcessAgent): AcpClient {
    return new AcpClient({
      process: agent.handle,
      clientInfo: clientInfo(),
      handlers: { elicitationCreate: async () => ({ action: "decline" }) },
    });
  }

  it("retries once without elicitation when a live connection refuses it", async () => {
    let attempts = 0;
    const agent = createInProcessAgent((params) => {
      attempts += 1;
      if (params.clientCapabilities?.elicitation !== undefined) {
        throw new acp.RequestError(-32602, "elicitation.form is not supported");
      }
      return okResponse();
    });
    const client = elicitationClient(agent);

    const ledger = await client.start();

    expect(attempts).toBe(2);
    expect(ledger.advertised.elicitation).toBeUndefined();
    expect(ledger.protocolVersion).toBe(1);

    await client.close();
    agent.close();
  });

  it("surfaces the typed replacement signal when the refusal ends the connection (no retry on the corpse)", async () => {
    let attempts = 0;
    let agentRef: InProcessAgent | undefined;
    const error = new acp.RequestError(-32602, "elicitation.form is not supported");
    const agent = createInProcessAgent((_params, ctx) => {
      attempts += 1;
      // Write the refusal frame and end the agent->client pipe in one
      // ordered stream operation: FIFO delivers the refusal then EOF with
      // no wall-clock race against the client's grace window.
      const output = agentRef?.handle.stdout as unknown as PassThrough;
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: ctx.requestId,
          error: error.toErrorResponse(),
        })}\n`,
      );
      output.end();
      return new Promise<acp.InitializeResponse>(() => undefined);
    });
    agentRef = agent;
    const client = elicitationClient(agent);

    const failure: unknown = await client.start().then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ElicitationRefusedConnectionEndedError);
    expect(attempts).toBe(1);
  });

  it("never retries transport death (no JSON-RPC code on the failure)", async () => {
    let attempts = 0;
    let agentRef: InProcessAgent | undefined;
    const agent = createInProcessAgent(() => {
      attempts += 1;
      setTimeout(() => agentRef?.killTransport(), 0);
      return new Promise<acp.InitializeResponse>(() => undefined);
    });
    agentRef = agent;
    const client = elicitationClient(agent);

    const failure: unknown = await client.start().then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ConnectionClosedError);
    expect(failure).not.toBeInstanceOf(ElicitationRefusedConnectionEndedError);
    expect(attempts).toBe(1);
  });

  it("does not retry a refusal when elicitation was never advertised", async () => {
    let attempts = 0;
    const agent = createInProcessAgent(() => {
      attempts += 1;
      throw new acp.RequestError(-32602, "nope");
    });
    const client = new AcpClient({ process: agent.handle, clientInfo: clientInfo() });

    const failure: unknown = await client.start().then(
      () => null,
      (error: unknown) => error,
    );

    expect((failure as { code?: unknown }).code).toBe(-32602);
    expect(attempts).toBe(1);
    agent.close();
  });

  it("retries at most once: a persistent finite-code refusal still fails startup", async () => {
    let attempts = 0;
    const agent = createInProcessAgent(() => {
      attempts += 1;
      throw new acp.RequestError(-32603, "initialize refused");
    });
    const client = elicitationClient(agent);

    const failure: unknown = await client.start().then(
      () => null,
      (error: unknown) => error,
    );

    expect((failure as { code?: unknown }).code).toBe(-32603);
    expect(attempts).toBe(2);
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
