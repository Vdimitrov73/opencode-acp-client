import { connect } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  bridgeEndpoint,
  HostBridge,
  type BridgeHandlers,
} from "../../src/bridge.js";

describe("bridgeEndpoint", () => {
  it("uses a named pipe on Windows and bounds unix paths to sun_path", () => {
    expect(bridgeEndpoint("win32", "C:\\Temp", "abc").path).toBe(
      "\\\\.\\pipe\\vibe-agent-bridge-abc",
    );
    const short = bridgeEndpoint("linux", "/tmp", "abc123");
    expect(short.path).toBe("/tmp/vibe-agent-bridge-abc123.sock");
    const deep = bridgeEndpoint("darwin", "/very/deep/" + "x".repeat(120), "abc123");
    expect(deep.path).toBe("/tmp/vibe-agent-abc123/s.sock");
    expect(deep.directory).toBe("/tmp/vibe-agent-abc123");
  });
});

function recorder() {
  const calls: Array<{ sessionID: string; rpcId: string; tool: string; input: unknown }> = [];
  const hellos: string[] = [];
  const handlers: BridgeHandlers = {
    onHello: (sessionID) => hellos.push(sessionID),
    onCall: (sessionID, rpcId, tool, input) => calls.push({ sessionID, rpcId, tool, input }),
    onCancel: () => undefined,
    onClose: () => undefined,
  };
  return { handlers, calls, hellos };
}

async function connectBridge(bridge: HostBridge): Promise<{ write: (line: string) => void; lines: () => string[]; close: () => void }> {
  const socket = connect(bridge.path);
  socket.setEncoding("utf8");
  const received: string[] = [];
  let buffer = "";
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) received.push(line);
    }
  });
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  return {
    write: (line) => socket.write(`${line}\n`),
    lines: () => [...received],
    close: () => socket.destroy(),
  };
}

describe("HostBridge handshake", () => {
  it("binds only the token's session, carries calls, and replies", async () => {
    const { handlers, calls, hellos } = recorder();
    const bridge = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "test01" },
      handlers,
    );
    await bridge.start();
    try {
      expect(bridge.servers("ses-1")[0]).toMatchObject({
        name: "opencode-host",
        env: [{ name: "VIBE_AGENT_BRIDGE_TOKEN", value: bridge.tokenFor("ses-1") }],
      });
      expect(bridge.servers("ses-1")[0]?.args).toContain("--session=ses-1");

      const rogue = await connectBridge(bridge);
      rogue.write(JSON.stringify({ kind: "hello", token: "wrong", session: "ses-1" }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(hellos).toEqual([]);

      const client = await connectBridge(bridge);
      client.write(
        JSON.stringify({ kind: "hello", token: bridge.tokenFor("ses-1"), session: "ses-1" }),
      );
      await vi.waitFor(() => expect(hellos).toEqual(["ses-1"]));
      bridge.sendTools("ses-1", [{ name: "subagent", inputSchema: { type: "object" } }]);
      await vi.waitFor(() => expect(client.lines().some((l) => l.includes('"tools"'))).toBe(true));

      client.write(JSON.stringify({ kind: "call", rpcId: "7", tool: "subagent", input: { task: "x" } }));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ sessionID: "ses-1", rpcId: "7", tool: "subagent" });

      bridge.reply("ses-1", "7", { ok: true, content: [{ type: "text", text: "done" }] });
      await vi.waitFor(() =>
        expect(client.lines().some((l) => l.includes('"done"'))).toBe(true),
      );
      client.close();
      rogue.close();
    } finally {
      await bridge.stop();
    }
  });

  it("disables cleanly when the endpoint cannot be bound", async () => {
    const disabled: string[] = [];
    const { handlers } = recorder();
    const first = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "dupe01", onDisabled: (m) => disabled.push(m) },
      handlers,
    );
    const second = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "dupe01", onDisabled: (m) => disabled.push(m) },
      handlers,
    );
    await first.start();
    try {
      await second.start();
      expect(disabled).toHaveLength(1);
      expect(second.servers("ses-1")).toEqual([]);
    } finally {
      await first.stop();
      await second.stop();
    }
  });
});
