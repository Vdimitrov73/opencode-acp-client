/**
 * Real-transport RPC round trip for the live activity contract (w7,
 * architecture.md rev 2 sections 7 and 2.8; research/rpc.md).
 *
 * What is real here: `opencode serve` v2.4.1, HTTP + SSE, the host's input /
 * output / emit schema validation, and the plugin's compiled `dist/rpc.js`,
 * `dist/activity/store.js`, `dist/activity/publisher.js` and
 * `dist/activity/sanitize.js`. The only piece that is test-owned is the
 * registration site: the plugin's singleton activity server is created by its
 * setup and its store is deliberately private, so seeding it would require a
 * billable model prompt through `delegate_to_mistral_vibe`. Instead the
 * `w7-driver` probe package (see helpers/probe-packages.ts) registers the real
 * `VIBE_ACTIVITY_RPC` definition with the real store/publisher/sanitizer and a
 * `w7.control` definition used to seed, publish, re-publish and seal - the same
 * shape as research/rpc.md's server probe. The plugin's own server entry
 * registration is exercised over the same transport by
 * `loading-activity.test.ts`.
 *
 * Failure modes covered: registration/schema drift (handshake, invalid input,
 * unknown method); events reaching one subscription surface but not the other;
 * pre-subscribe loss without a usable replay; subscribe/snapshot overlap
 * double-applying a seq; a disconnected SSE consumer breaking emit; per-session
 * scoping that does not exist in 2.4.1 (asserted as delivery, not denial); a
 * canary or ANSI escape reaching the wire; dispose leaving methods or emits
 * alive. No model prompt is sent and no process survives the file.
 */

import "./helpers/promise-compat.js";

import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenCode } from "@opencode/client/promise";

import { VIBE_ACTIVITY_RPC, VIBE_ACTIVITY_RPC_ID } from "../../src/rpc.js";
import { createActivityClient } from "../../src/tui/client.js";
import {
  authHeaders,
  createWorkspace,
  portIsClosed,
  readJsonl,
  removeWorkspace,
  startServe,
  stopServe,
  waitFor,
  workspacePort,
  type ServeHandle,
  type Workspace,
} from "./helpers/live-harness.js";
import { copyPluginPackage, writeProjectConfig } from "./helpers/probe-packages.js";

const HOST_SESSION = "ses_rpc_activity_1";
const OTHER_SESSION = "ses_rpc_activity_other";
const CANARY = "sk-testcanary1234567890abcdef";

/** Minimal control definition; the driver serves it, the host validates it. */
const CONTROL = {
  id: "w7.control",
  methods: {
    begin: { input: { type: "object" }, output: { type: "object" } },
    append: { input: { type: "object" }, output: { type: "object" } },
    burst: { input: { type: "object" }, output: { type: "object" } },
    publishStored: { input: { type: "object" }, output: { type: "object" } },
    seal: { input: { type: "object" }, output: { type: "object" } },
    afterClose: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const;

interface WireEvent {
  readonly type: string;
  readonly seq: number;
  readonly invocationId: string;
  readonly opencodeSessionID: string;
  readonly [key: string]: unknown;
}

type Client = ReturnType<typeof OpenCode.make>;

let workspace: Workspace;
let serve: ServeHandle;
let client: Client;
let location: { location: { directory: string } };

function clientFor(port: number): Client {
  return OpenCode.make({
    baseUrl: `http://127.0.0.1:${port}`,
    headers: authHeaders(),
  });
}

function rpcFor(target: Client) {
  return target.rpc(VIBE_ACTIVITY_RPC);
}

function controlFor(target: Client) {
  return target.rpc(CONTROL);
}

async function seedInvocation(
  invocationId: string,
  opencodeSessionID = HOST_SESSION,
): Promise<void> {
  await controlFor(client).begin(
    { invocationId, opencodeSessionID },
    location,
  );
}

function dataOf(event: unknown): WireEvent {
  return (event as { data: WireEvent }).data;
}

/**
 * The driver's registration appears after the location's plugin load, so the
 * real method is polled until it answers. The error carries the captured
 * evidence instead of a bare timeout.
 */
async function waitForContract(): Promise<void> {
  const deadline = Date.now() + 90_000;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    try {
      await rpcFor(client).handshake({}, location);
      return;
    } catch (error) {
      lastError = JSON.stringify(error);
      await new Promise<void>((resume) => {
        setTimeout(resume, 500);
      });
    }
  }
  const driverLog = JSON.stringify(
    readJsonl(join(workspace.root, "driver.jsonl")).slice(0, 3),
  );
  throw new Error(
    `the activity contract was never served: ${lastError}\ndriver log: ${driverLog}\nserve log:\n${serve.output()}`,
  );
}

beforeAll(async () => {
  workspace = createWorkspace("rpc-serve-activity");
  const packages = copyPluginPackage(workspace);
  writeProjectConfig(workspace, [{ package: packages.driver }]);
  serve = await startServe(workspace, workspacePort(0));
  client = clientFor(serve.port);
  location = { location: { directory: workspace.project } };
  await waitForContract();
}, 180_000);

afterAll(async () => {
  if (serve !== undefined) {
    await stopServe(serve);
    expect(await portIsClosed(serve.port)).toBe(true);
  }
  if (workspace !== undefined) removeWorkspace(workspace);
}, 60_000);

describe("activity RPC over a real opencode v2.4.1 server", () => {
  it("serves the shared definition with host-side schema validation", async () => {
    const handshake = await rpcFor(client).handshake({}, location);
    expect(handshake).toEqual({
      ok: true,
      plugin: VIBE_ACTIVITY_RPC_ID,
      version: "0.1.0",
    });

    // The host rejects an input the shared schema does not allow.
    await expect(
      rpcFor(client).handshake({ unexpected: true } as never, location),
    ).rejects.toMatchObject({ type: "rpc.invalid_input" });

    // A method the definition does not declare is the host's not-found error.
    const missing = client.rpc({
      id: VIBE_ACTIVITY_RPC_ID,
      methods: { missing: { input: { type: "object" }, output: { type: "object" } } },
      events: {},
    } as const);
    await expect(missing.missing({}, location)).rejects.toMatchObject({
      type: "rpc.method_not_found",
    });

    // Registration side effect in the server process.
    await waitFor(
      () =>
        readJsonl<{ ev?: string }>(join(workspace.root, "driver.jsonl")).some(
          (entry) => entry.ev === "driver-setup",
        ),
      10_000,
      "the driver setup record",
    );
  }, 60_000);

  it("delivers live events to events.on, the events iterable and the raw bus", async () => {
    await seedInvocation("inv-live");

    const viaOn: WireEvent[] = [];
    const unsubscribe = rpcFor(client).events.on("activity", (event) => {
      viaOn.push(dataOf(event));
    });
    const abort = new AbortController();
    const viaIterable: WireEvent[] = [];
    const iterableTask = (async () => {
      for await (const event of rpcFor(client).events.subscribe("activity", {
        signal: abort.signal,
      })) {
        viaIterable.push(dataOf(event));
      }
    })().catch(() => undefined);

    // Raw bus frames: the type string is the client-visible contract, and this
    // is the same channel `ctx.data.on("rpc.<id>.activity")` rides on.
    const abortRaw = new AbortController();
    const viaRaw: WireEvent[] = [];
    const rawTask = (async () => {
      for await (const frame of client.event.subscribe({ signal: abortRaw.signal })) {
        if (frame.type === `rpc.${VIBE_ACTIVITY_RPC_ID}.activity`) {
          viaRaw.push(dataOf(frame));
        }
      }
    })().catch(() => undefined);

    await waitFor(() => viaOn.length >= 0, 1_000, "subscriptions to settle");
    await new Promise<void>((resume) => {
      setTimeout(resume, 500);
    });

    await controlFor(client).append(
      { invocationId: "inv-live", event: { type: "invocation_started" } },
      location,
    );
    await controlFor(client).burst({ invocationId: "inv-live", count: 3 }, location);

    await waitFor(
      () => viaOn.length >= 4 && viaIterable.length >= 4 && viaRaw.length >= 4,
      15_000,
      "all three subscription surfaces to see the burst",
    );

    expect(viaOn.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(viaIterable.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(viaRaw.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    for (const event of [...viaOn, ...viaIterable, ...viaRaw]) {
      expect(event.invocationId).toBe("inv-live");
      expect(event.opencodeSessionID).toBe(HOST_SESSION);
      expect(typeof event["at"]).toBe("number");
    }

    abort.abort();
    abortRaw.abort();
    unsubscribe();
    await Promise.all([iterableTask, rawTask]);
  }, 60_000);

  it("recovers pre-subscribe events through snapshot and getEventsAfter", async () => {
    await seedInvocation("inv-replay");
    // Emitted with no subscriber: the SSE bus is live-only (research/rpc.md (c)).
    await controlFor(client).burst({ invocationId: "inv-replay", count: 3 }, location);
    await new Promise<void>((resume) => {
      setTimeout(resume, 800);
    });

    const live: WireEvent[] = [];
    const unsubscribe = rpcFor(client).events.on("activity", (event) => {
      live.push(dataOf(event));
    });
    await new Promise<void>((resume) => {
      setTimeout(resume, 800);
    });
    expect(live).toHaveLength(0);

    const snapshot = await rpcFor(client).getSnapshot(
      { invocationId: "inv-replay" },
      location,
    );
    expect(snapshot.invocation).toMatchObject({
      invocationId: "inv-replay",
      opencodeSessionID: HOST_SESSION,
      status: "running",
      lastSeq: 3,
      closed: false,
    });
    expect(snapshot.events.map((event) => event.seq)).toEqual([1, 2, 3]);

    const after = await rpcFor(client).getEventsAfter(
      { invocationId: "inv-replay", afterSeq: 2 },
      location,
    );
    expect(after.events.map((event) => event.seq)).toEqual([3]);

    const list = await rpcFor(client).listInvocations({}, location);
    const ids = list.invocations.map((entry) => entry.invocationId);
    expect(ids).toContain("inv-replay");
    expect(ids).toContain("inv-live");

    const latest = await rpcFor(client).getLatestState({}, location);
    expect(latest.invocations[0]?.invocationId).toBe("inv-live");
    expect(
      latest.invocations.find((entry) => entry.invocationId === "inv-replay"),
    ).toMatchObject({ lastSeq: 3, closed: false });

    // The subscription is genuinely live after the replay.
    await controlFor(client).append(
      { invocationId: "inv-replay", event: { type: "assistant_chunk", delta: "late" } },
      location,
    );
    await waitFor(() => live.some((event) => event.seq === 4), 10_000, "seq 4 live");
    unsubscribe();
  }, 60_000);

  it("applies the subscribe-then-snapshot overlap exactly once (dedupe by seq)", async () => {
    await seedInvocation("inv-race");
    await controlFor(client).append(
      { invocationId: "inv-race", event: { type: "assistant_chunk", delta: "A" } },
      location,
    );
    await controlFor(client).append(
      { invocationId: "inv-race", event: { type: "assistant_chunk", delta: "B" } },
      location,
    );

    // The TUI's real race-safe client: subscribe first, then replay. Re-publishing
    // the stored events injects the exact duplicate seqs the overlap produces.
    const activity = createActivityClient(
      {
        client,
        ui: {
          router: { current: () => ({ type: "session", sessionID: HOST_SESSION }) },
          panel: { open: () => true },
        },
      } as unknown as Parameters<typeof createActivityClient>[0],
      { autoOpen: false },
    );
    await activity.ready;
    await controlFor(client).publishStored({ invocationId: "inv-race" }, location);
    await controlFor(client).publishStored({ invocationId: "inv-race" }, location);

    await waitFor(
      () =>
        activity
          .state()
          .invocations.some(
            (model) => model.invocationId === "inv-race" && model.assistant === "AB",
          ),
      15_000,
      "the deduped assistant text",
    );
    const model = activity
      .state()
      .invocations.find((entry) => entry.invocationId === "inv-race");
    expect(model?.assistant).toBe("AB");
    expect(model?.lastSeq).toBe(2);
    activity.dispose();
  }, 60_000);

  it("survives a subscriber disconnecting mid-stream", async () => {
    await seedInvocation("inv-disconnect");
    const abort = new AbortController();
    const received: number[] = [];
    const stream = (async () => {
      for await (const event of rpcFor(client).events.subscribe("activity", {
        signal: abort.signal,
      })) {
        received.push(dataOf(event).seq);
      }
    })().catch(() => undefined);

    await new Promise<void>((resume) => {
      setTimeout(resume, 500);
    });
    await controlFor(client).burst({ invocationId: "inv-disconnect", count: 20 }, location);
    await waitFor(() => received.length > 0, 10_000, "the first burst frames");
    abort.abort();
    await stream;

    // Emit continues against a closed SSE consumer; the server must not throw.
    const burst = await controlFor(client).burst(
      { invocationId: "inv-disconnect", count: 20 },
      location,
    );
    expect(burst).toEqual({ count: 20 });
    await expect(rpcFor(client).handshake({}, location)).resolves.toMatchObject({
      ok: true,
    });
    const snapshot = await rpcFor(client).getSnapshot(
      { invocationId: "inv-disconnect" },
      location,
    );
    expect(snapshot.invocation.lastSeq).toBe(40);
  }, 60_000);

  it("broadcasts to every connected client (no session scoping in 2.4.1)", async () => {
    // Documented honestly: the payload tag is a render filter, not access
    // control (research/rpc.md (e)); delivery, not denial, is asserted.
    const second = clientFor(serve.port);
    const firstSeen: WireEvent[] = [];
    const secondSeen: WireEvent[] = [];
    const unsubscribeFirst = rpcFor(client).events.on("activity", (event) => {
      firstSeen.push(dataOf(event));
    });
    const unsubscribeSecond = rpcFor(second).events.on("activity", (event) => {
      secondSeen.push(dataOf(event));
    });
    await new Promise<void>((resume) => {
      setTimeout(resume, 500);
    });

    await controlFor(client).begin(
      { invocationId: "inv-broadcast", opencodeSessionID: OTHER_SESSION },
      location,
    );
    await controlFor(client).append(
      {
        invocationId: "inv-broadcast",
        event: { type: "assistant_chunk", delta: "for another session" },
      },
      location,
    );

    await waitFor(
      () =>
        firstSeen.some((event) => event.invocationId === "inv-broadcast") &&
        secondSeen.some((event) => event.invocationId === "inv-broadcast"),
      10_000,
      "both clients to receive the other session's event",
    );
    expect(secondSeen.find((event) => event.invocationId === "inv-broadcast")).toMatchObject({
      opencodeSessionID: OTHER_SESSION,
      delta: "for another session",
    });
    unsubscribeFirst();
    unsubscribeSecond();
  }, 60_000);

  it("redacts secrets and strips ANSI on the wire", async () => {
    await seedInvocation("inv-redact");
    const live: WireEvent[] = [];
    const unsubscribe = rpcFor(client).events.on("activity", (event) => {
      live.push(dataOf(event));
    });
    await new Promise<void>((resume) => {
      setTimeout(resume, 500);
    });
    await controlFor(client).append(
      {
        invocationId: "inv-redact",
        event: {
          type: "assistant_chunk",
          delta: `key ${CANARY} \u001b[31mred\u001b[0m`,
        },
      },
      location,
    );
    await waitFor(() => live.length > 0, 10_000, "the redacted chunk");
    const delta = String(live[0]?.["delta"] ?? "");
    expect(delta).toContain("[redacted]");
    expect(delta).not.toContain(CANARY);
    expect(delta).not.toContain("\u001b");
    unsubscribe();
  }, 60_000);

  it("stops serving methods and emitting after unload/dispose", async () => {
    const live: WireEvent[] = [];
    const unsubscribe = rpcFor(client).events.on("activity", (event) => {
      live.push(dataOf(event));
    });
    await new Promise<void>((resume) => {
      setTimeout(resume, 500);
    });

    await expect(controlFor(client).seal({}, location)).resolves.toEqual({
      closed: true,
    });

    await expect(rpcFor(client).handshake({}, location)).rejects.toMatchObject({
      type: "rpc.unavailable",
    });
    // The retained registration must not keep broadcasting once unloaded.
    await expect(
      controlFor(client).afterClose({ invocationId: "inv-live" }, location),
    ).resolves.toEqual({ appended: false });
    await new Promise<void>((resume) => {
      setTimeout(resume, 1_000);
    });
    expect(live).toHaveLength(0);
    unsubscribe();
  }, 60_000);
});
