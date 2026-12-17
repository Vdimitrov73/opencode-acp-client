import { describe, expect, it } from "vitest";
import {
  allowanceRefusal,
  allowanceResetPassed,
  AllowanceRefusedError,
  decideAllowance,
} from "../../src/billing.js";
import { SessionRegistry } from "../../src/sessions.js";
import { accountReaders } from "../../src/billing.js";
import { makeStubCreateAgent, type StubConfig } from "../helpers/stub-agent.js";

const readyAccount = (over: Record<string, unknown> = {}) => ({
  status: "ready",
  plan: { kind: "chat", title: "Pro" },
  budget: { usagePercentage: 10, resetAt: "2099-01-01T00:00:00Z", paygEnabled: false },
  ...over,
});

describe("accountReaders", () => {
  it("passes the live session id both extensions require (D4 live fix)", async () => {
    const seen: Array<[string, unknown]> = [];
    const agent = {
      client: {
        request: async (method: string, params: unknown) => {
          seen.push([method, params]);
          return {};
        },
      },
    } as never;
    const readers = accountReaders();
    await readers.readIdentity(agent, "vibe-sess-9");
    await readers.readAccount(agent, "vibe-sess-9");
    expect(seen).toEqual([
      ["_identity/read", { sessionId: "vibe-sess-9" }],
      ["_account/read", { sessionId: "vibe-sess-9" }],
    ]);
  });
});

describe("decideAllowance", () => {
  it("accepts a ready subscription chat account and derives the balance", () => {
    expect(decideAllowance({ id: "a1" }, readyAccount())).toEqual({
      usage: 10,
      reset: "2099-01-01",
      payg: false,
    });
  });

  it("fails closed on every unreadable shape", () => {
    expect(() => decideAllowance({}, readyAccount())).toThrow(AllowanceRefusedError);
    expect(() => decideAllowance({ id: "a" }, readyAccount({ status: "unavailable" }))).toThrow(/status/);
    expect(() =>
      decideAllowance({ id: "a" }, readyAccount({ plan: { kind: "api", title: "API" } })),
    ).toThrow(/plan kind/);
    expect(() =>
      decideAllowance({ id: "a" }, readyAccount({ plan: { kind: "chat", title: "Team" } })),
    ).toThrow(/Team/);
    expect(() => decideAllowance({ id: "a" }, readyAccount({ apiKey: { scope: "workspace" } }))).toThrow(
      /scope/,
    );
    expect(() => decideAllowance({ id: "a" }, readyAccount({ budget: undefined }))).toThrow(/budget/);
    expect(() =>
      decideAllowance({ id: "a" }, readyAccount({ budget: { usagePercentage: 1 } })),
    ).toThrow(/paygEnabled is absent/);
    expect(() =>
      decideAllowance(
        { id: "a" },
        readyAccount({ budget: { usagePercentage: 1, paygEnabled: "yes" } }),
      ),
    ).toThrow(/paygEnabled is "yes"/);
  });

  it("refuses an exhausted allowance when allowPayg is false and names the setting and reset date", () => {
    const spent = decideAllowance(
      { id: "a" },
      readyAccount({
        budget: { usagePercentage: 100, resetAt: "2031-07-09T12:00:00Z", paygEnabled: false },
      }),
    );
    const refusal = allowanceRefusal(spent, false);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("allowPayg");
    expect(refusal).toContain("2031-07-09");
    expect(refusal).toContain("vibe-agent.json");
    expect(allowanceRefusal(spent, true)).toBeNull();
    expect(
      allowanceRefusal({ ...spent, usage: 99 }, false),
    ).toBeNull();
  });

  it("accepts a vibe-scoped api key and computes reset passage in UTC", () => {
    const balance = decideAllowance(
      { id: "a" },
      readyAccount({
        apiKey: { scope: "vibe" },
        budget: { usagePercentage: 100, resetAt: "2020-01-01T00:00:00Z", paygEnabled: true },
      }),
    );
    expect(balance.payg).toBe(true);
    expect(allowanceResetPassed(balance, "2020-01-02")).toBe(true);
    expect(allowanceResetPassed(balance, "2019-12-31")).toBe(false);
  });
});

function gateRegistry(stub: ReturnType<typeof makeStubCreateAgent>, over: Partial<StubConfig> = {}) {
  void over;
  return new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    ...accountReaders(),
    allowPayg: false,
  });
}

const runInput = {
  sessionID: "ses-bill",
  cwd: "/tmp/opencode-billing",
  modelId: "fake-model-a",
  prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }],
};

describe("billing gate in the registry", () => {
  it("runs a ready account and refuses a spent allowance before dispatch", async () => {
    const ok = makeStubCreateAgent({ chunks: ["ok"] });
    const okRegistry = gateRegistry(ok);
    await okRegistry.run(runInput);
    expect(ok.calls.prompts).toHaveLength(1);
    await okRegistry.disposeAll();

    const spent = makeStubCreateAgent({
      chunks: ["ok"],
      account: readyAccount({
        budget: { usagePercentage: 100, resetAt: "2099-01-01T00:00:00Z", paygEnabled: true },
      }),
    });
    const spentRegistry = gateRegistry(spent);
    const refusal = await spentRegistry.run(runInput).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("allowance is fully spent");
    expect((refusal as Error).message).toContain("allowPayg");
    expect((refusal as Error).message).toContain("2099-01-01");
    expect(spent.calls.prompts).toEqual([]);
    await spentRegistry.disposeAll();
  });

  it("refuses a non-chat plan before any prompt", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      account: readyAccount({ plan: { kind: "api", title: "API" } }),
    });
    const registry = gateRegistry(stub);
    await expect(registry.run(runInput)).rejects.toThrow(/plan kind/);
    expect(stub.calls.prompts).toEqual([]);
    await registry.disposeAll();
  });

  it("allows PAYG when enabled and notices once per period", async () => {
    const notices: string[] = [];
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      account: readyAccount({
        budget: { usagePercentage: 100, resetAt: "2099-01-01T00:00:00Z", paygEnabled: true },
      }),
    });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      ...accountReaders(),
      allowPayg: true,
      onNotice: (_level, message) => notices.push(message),
    });
    await registry.run(runInput);
    await registry.run({
      ...runInput,
      prompt: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    } as never);
    // followAccount fires after each answered turn; the second run settles
    // with no account re-read needed for the gate - notice is once per period.
    expect(notices.filter((m) => m.includes("top-up"))).toHaveLength(1);
    await registry.disposeAll();
  });
});
