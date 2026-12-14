import { describe, expect, it } from "vitest";
import {
  connectLoopbackForms,
  loopbackUrl,
  type LoopbackClientLike,
  type LoopbackEndpoint,
} from "../../src/form-service.js";

const endpoint: LoopbackEndpoint = {
  url: "http://0.0.0.0:4096",
  auth: { type: "basic", username: "opencode", password: "test-pw" },
};

function fakeClient(overrides: {
  pid?: number;
  createError?: Error;
  getError?: Error;
} = {}): LoopbackClientLike & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    server: {
      info: async () => {
        calls.push("info");
        return { pid: overrides.pid ?? 4242 };
      },
    },
    session: {
      form: {
        create: async () => {
          calls.push("create");
          if (overrides.createError !== undefined) throw overrides.createError;
          return { id: "frm-1" };
        },
        get: async () => {
          calls.push("get");
          if (overrides.getError !== undefined) throw overrides.getError;
          return { state: { status: "pending" as const } };
        },
        cancel: async () => {
          calls.push("cancel");
        },
      },
    },
    event: {
      subscribe: () => {
        calls.push("subscribe");
        return (async function* () {
          yield { type: "form.replied", data: { id: "frm-1", sessionID: "ses-1", answer: { q0: "json" } } };
        })();
      },
    },
  };
}

describe("connectLoopbackForms", () => {
  it("connects to the PID-verified service and delegates form calls", async () => {
    const client = fakeClient();
    const connection = await connectLoopbackForms({
      hostPID: 4242,
      discover: async () => endpoint,
      makeClient: () => client,
    });
    expect(connection.disabled).toBeUndefined();
    const surface = connection.surface!;
    expect(surface.liveVisible).toBe(true);
    expect(surface.usable?.()).toBe(true);

    const created = await surface.create({
      sessionID: "ses-1",
      title: "Which format?",
      fields: [{ key: "q0", type: "string", title: "Which format?", required: true, custom: true }],
    });
    expect(created.id).toBe("frm-1");

    const detail = await surface.get("ses-1", "frm-1");
    expect(detail?.state.status).toBe("pending");

    await surface.cancel("ses-1", "frm-1");
    expect(client.calls).toContain("cancel");

    const events: unknown[] = [];
    const unsubscribe = await surface.subscribe?.((event) => events.push(event));
    // Let the fake stream deliver its one event.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toHaveLength(1);
    unsubscribe?.();
  });

  it("refuses a foreign service by PID without exposing its endpoint", async () => {
    const client = fakeClient({ pid: 9999 });
    const connection = await connectLoopbackForms({
      hostPID: 4242,
      discover: async () => endpoint,
      makeClient: () => client,
    });
    expect(connection.surface).toBeUndefined();
    expect(connection.disabled).toContain("the registered service is process 9999");
    expect(connection.disabled).not.toContain("4096");
    expect(connection.disabled).not.toContain("test-pw");
  });

  it("reports generic disabled reasons for missing, throwing, and silent services", async () => {
    const missing = await connectLoopbackForms({ discover: async () => undefined });
    expect(missing.disabled).toBe("no local OpenCode service is registered");

    const throwing = await connectLoopbackForms({
      discover: async () => {
        throw new Error("registry unreadable");
      },
    });
    expect(throwing.disabled).toBe("the local OpenCode service could not be discovered");

    const silent = await connectLoopbackForms({
      hostPID: 4242,
      discover: async () => endpoint,
      makeClient: () =>
        ({
          server: {
            info: async () => {
              throw new Error("connection refused");
            },
          },
        }) as unknown as LoopbackClientLike,
    });
    expect(silent.disabled).toBe("the local OpenCode service did not answer");
  });

  it("marks the surface unusable after a create failure", async () => {
    const client = fakeClient({ createError: new Error("service gone") });
    const connection = await connectLoopbackForms({
      hostPID: 4242,
      discover: async () => endpoint,
      makeClient: () => client,
    });
    const surface = connection.surface!;
    expect(surface.usable?.()).toBe(true);
    await expect(
      surface.create({ sessionID: "ses-1", title: "Q?", fields: [] }),
    ).rejects.toThrow("service gone");
    expect(surface.usable?.()).toBe(false);
  });

  it("maps a host FormNotFoundError to a gone-form error the waiter declines on", async () => {
    const notFound = new Error("no such form");
    notFound.name = "FormNotFoundError";
    const client = fakeClient({ getError: notFound });
    const connection = await connectLoopbackForms({
      hostPID: 4242,
      discover: async () => endpoint,
      makeClient: () => client,
    });
    const surface = connection.surface!;
    await expect(surface.get("ses-1", "frm-gone")).rejects.toThrow(/not\s*found/i);
  });
});

describe("loopbackUrl", () => {
  it("rewrites wildcard binds to loopback and leaves concrete hosts alone", () => {
    expect(loopbackUrl("http://0.0.0.0:4096")).toBe("http://127.0.0.1:4096");
    expect(loopbackUrl("http://[::]:4096")).toBe("http://127.0.0.1:4096");
    expect(loopbackUrl("http://127.0.0.1:4096")).toBe("http://127.0.0.1:4096");
    expect(loopbackUrl("not a url")).toBe("not a url");
  });
});
