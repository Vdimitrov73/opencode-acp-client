/**
 * Plugin side of the private host-tool bridge (Phase 3, R15), adapted from
 * PVLPM/opencode-vibe-agent `src/acp/bridge.ts` (MIT License; see NOTICE).
 *
 * One listener per plugin generation on a random local pipe (named pipe on
 * Windows, unix socket elsewhere). Vibe spawns `bridge.mjs` per session
 * from the `mcpServers` descriptor `servers()` builds: pipe path and
 * OpenCode session id in argv, per-session HMAC token in env only. A
 * connection presenting anything else is closed before binding. All
 * decisions (advertising, parking, answering) live in the registry; this
 * module owns transport + descriptor only. Bind failure disables the
 * bridge (provider keeps serving native-tool turns) via `onDisabled`.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServerEntry } from "opencode-acp-client/vibe";

export const BRIDGE_TOKEN_ENV = "VIBE_AGENT_BRIDGE_TOKEN";
export const BRIDGE_SERVER = "opencode-host";
export const SOCKET_PATH_MAX = 103;
export const ENDPOINT_TTL_MS = 30 * 60 * 1000;
const PROBE_MS = 1000;
const SWEEP_LIMIT = 200;
const ENDPOINT_FILE = /^vibe-agent-bridge-[0-9a-f]{16}\.sock$/;
const ENDPOINT_DIRECTORY = /^vibe-agent-[0-9a-f]{16}$/;

export interface BridgeEndpoint {
  readonly path: string;
  readonly directory?: string;
}

export function bridgeEndpoint(
  platform: NodeJS.Platform,
  temp: string,
  name: string,
): BridgeEndpoint {
  if (platform === "win32") return { path: `\\\\.\\pipe\\vibe-agent-bridge-${name}` };
  const trimmed = temp.endsWith("/") ? temp.slice(0, -1) : temp;
  const nested = `${trimmed}/vibe-agent-bridge-${name}.sock`;
  if (Buffer.byteLength(nested) <= SOCKET_PATH_MAX) return { path: nested };
  const directory = `/tmp/vibe-agent-${name}`;
  return { path: `${directory}/s.sock`, directory };
}

export interface BridgeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export type BridgeBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export type BridgeResult =
  | { readonly ok: true; readonly content: readonly BridgeBlock[] }
  | { readonly ok: false; readonly isError: true; readonly content: readonly BridgeBlock[] };

export interface BridgeTransport {
  readonly id: object;
  reply(rpcId: string, result: BridgeResult): void;
  tools(list: readonly BridgeTool[]): void;
}

export interface BridgeHandlers {
  onHello(sessionID: string, transport: BridgeTransport): void;
  onCall(sessionID: string, rpcId: string, tool: string, input: unknown): void;
  onCancel(sessionID: string, rpcId: string): void;
  onClose(sessionID: string): void;
}

export interface BridgeOptions {
  readonly binary: string;
  readonly script: string;
  readonly name?: string;
  readonly onDisabled?: (message: string) => void;
}

function alive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const done = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(true), PROBE_MS); // timeout = treated alive
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      done(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/** Removes dead leftover endpoints in `root` (shape + age + liveness probe). */
export async function sweepStaleEndpoints(root: string, now: number = Date.now()): Promise<void> {
  if (process.platform === "win32") return;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const horizon = now - ENDPOINT_TTL_MS;
  const uid = process.getuid?.();
  const leftovers: Array<{ path: string; socket: string }> = [];
  for (const name of names) {
    if (leftovers.length >= SWEEP_LIMIT) break;
    const directory = ENDPOINT_DIRECTORY.test(name);
    if (!directory && !ENDPOINT_FILE.test(name)) continue;
    const path = join(root, name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || stat.mtimeMs >= horizon) continue;
    if (uid !== undefined && stat.uid !== uid) continue;
    leftovers.push({
      path,
      socket: directory ? join(path, "s.sock") : path,
    });
  }
  const answers = await Promise.all(leftovers.map((entry) => alive(entry.socket)));
  for (const [index, entry] of leftovers.entries()) {
    if (answers[index] === true) continue;
    try {
      rmSync(entry.path, { recursive: true, force: true });
    } catch {
      // Next activation asks again.
    }
  }
}

interface BoundSocket {
  readonly sessionID: string;
  readonly socket: Socket;
  readonly transport: BridgeTransport;
}

export class HostBridge {
  readonly path: string;
  private readonly secret = randomBytes(32);
  private readonly endpoint: BridgeEndpoint;
  private server: Server | undefined;
  private started: Promise<void> | undefined;
  private readonly bound = new Map<string, BoundSocket>();
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly options: BridgeOptions,
    private readonly handlers: BridgeHandlers,
  ) {
    const name = options.name ?? randomBytes(8).toString("hex");
    this.endpoint = bridgeEndpoint(process.platform, tmpdir(), name);
    this.path = this.endpoint.path;
  }

  get prefix(): string {
    return `mcp_${BRIDGE_SERVER.replace(/[^A-Za-z0-9_]/g, "_")}.`;
  }

  tokenFor(sessionID: string): string {
    return createHmac("sha256", this.secret).update(sessionID).digest("hex");
  }

  private presents(presented: string, sessionID: string): boolean {
    const expected = this.tokenFor(sessionID);
    if (presented.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"));
  }

  /** Descriptor Vibe spawns for one session; `[]` while the bridge is disabled. */
  servers(sessionID: string): McpServerEntry[] {
    if (this.server === undefined) return [];
    return [
      {
        name: BRIDGE_SERVER,
        command: this.options.binary,
        args: [this.options.script, `--socket=${this.path}`, `--session=${sessionID}`],
        env: [{ name: BRIDGE_TOKEN_ENV, value: this.tokenFor(sessionID) }],
      },
    ];
  }

  /** Sends the advertised tool list to a bound session's bridge, if connected. */
  sendTools(sessionID: string, tools: readonly BridgeTool[]): void {
    this.writeFrame(sessionID, { kind: "tools", tools: [...tools] });
  }

  reply(sessionID: string, rpcId: string, result: BridgeResult): void {
    this.writeFrame(sessionID, { kind: "result", rpcId, ...result });
  }

  private writeFrame(sessionID: string, frame: unknown): void {
    const target = this.bound.get(sessionID);
    if (target === undefined) return;
    try {
      target.socket.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // The park's abandonment paths settle its caller.
    }
  }

  async start(): Promise<void> {
    this.started ??= (async () => {
      await sweepStaleEndpoints(dirname(this.endpoint.directory ?? this.path));
      if (this.endpoint.directory !== undefined) {
        mkdirSync(this.endpoint.directory, { recursive: true, mode: 0o700 });
      }
      const server = createServer((socket) => this.accept(socket));
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.path, () => {
          server.removeAllListeners("error");
          server.on("error", () => undefined);
          resolve();
        });
      });
    })();
    try {
      await this.started;
    } catch (error) {
      this.server = undefined;
      this.options.onDisabled?.(
        `host-tools bridge could not listen on ${this.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let boundSession: string | undefined;
    socket.once("close", () => {
      this.sockets.delete(socket);
      if (boundSession !== undefined) {
        this.bound.delete(boundSession);
        try {
          this.handlers.onClose(boundSession);
        } catch {
          // Registry teardown settles parks itself.
        }
      }
    });
    socket.on("error", () => undefined);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length === 0) continue;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (boundSession === undefined) {
          if (frame["kind"] !== "hello") continue;
          const session = frame["session"];
          const token = frame["token"];
          if (
            typeof session !== "string" ||
            typeof token !== "string" ||
            !this.presents(token, session)
          ) {
            socket.destroy();
            return;
          }
          boundSession = session;
          const transport: BridgeTransport = {
            id: socket,
            reply: (rpcId, result) => this.reply(session, rpcId, result),
            tools: (list) => this.sendTools(session, list),
          };
          this.bound.set(session, { sessionID: session, socket, transport });
          try {
            this.handlers.onHello(session, transport);
          } catch {
            // Hello handling must never kill the transport.
          }
          continue;
        }
        if (frame["kind"] === "call" && typeof frame["rpcId"] === "string" && typeof frame["tool"] === "string") {
          this.handlers.onCall(boundSession, frame["rpcId"], frame["tool"], frame["input"]);
        } else if (frame["kind"] === "cancel" && typeof frame["rpcId"] === "string") {
          this.handlers.onCancel(boundSession, frame["rpcId"]);
        }
      }
    });
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.bound.clear();
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    if (process.platform !== "win32") {
      try {
        rmSync(this.path, { force: true });
      } catch {
        // Left socket file is swept by the next generation.
      }
      if (this.endpoint.directory !== undefined) {
        try {
          rmSync(this.endpoint.directory, { recursive: true, force: true });
        } catch {
          // As above.
        }
      }
    }
  }
}
