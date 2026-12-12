import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { AttachmentStore, hashBytes } from "../../src/attachments.js";
import { SessionRegistry, type SessionRunInput } from "../../src/sessions.js";
import { FileSessionStore } from "../../src/store.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-persist-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(
  sessionID: string,
  prompt: LanguageModelV3Prompt,
  over: Partial<SessionRunInput> = {},
): SessionRunInput {
  return { sessionID, cwd: "/tmp/opencode-persist", modelId: "fake-model-a", prompt, ...over };
}

function textPrompt(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] }));
}

describe("durable session rows (R11)", () => {
  it("resumes incrementally after a full registry restart", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const stubA = makeStubCreateAgent({ chunks: ["ok"] });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regA.run(input("ses-1", textPrompt("first")));
    await regA.disposeAll();

    const stubB = makeStubCreateAgent({ chunks: ["ok"] });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regB.run(input("ses-1", textPrompt("first", "second")));
    expect(stubB.calls.loads).toEqual(["sess-stub"]);
    expect(stubB.calls.prompts).toEqual(["second"]);
    await regB.disposeAll();
  });

  it("proves an interrupted delivery against the load replay instead of resending", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const stubA = makeStubCreateAgent({ failRunTask: true });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await expect(regA.run(input("ses-1", textPrompt("first")))).rejects.toThrow(/agent exploded/);
    await regA.disposeAll();

    // The replay holds exactly the journaled first prompt: proven, so the
    // next turn delivers only what is genuinely new.
    const stubB = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["first"] });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regB.run(input("ses-1", textPrompt("first", "second")));
    expect(stubB.calls.prompts).toEqual(["second"]);
    await regB.disposeAll();
  });

  it("refuses after restart when the replay cannot prove the interrupted turn", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const stubA = makeStubCreateAgent({ failRunTask: true });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await expect(regA.run(input("ses-1", textPrompt("first")))).rejects.toThrow(/agent exploded/);
    await regA.disposeAll();

    const stubB = makeStubCreateAgent({ chunks: ["ok"] }); // replay: nothing
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await expect(regB.run(input("ses-1", textPrompt("first")))).rejects.toThrow(
      /could not be proven/,
    );
    expect(stubB.calls.prompts).toEqual([]);
    await regB.disposeAll();
  });
});

const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 10, 20]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 30, 40, 50]);

function imagePrompt(bytes: Buffer): LanguageModelV3Prompt {
  return [
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        {
          type: "file",
          mediaType: "image/png",
          data: bytes.toString("base64"),
        } as never,
      ],
    },
  ];
}

describe("cross-process attachment safety (F3)", () => {
  it("sweep keeps payloads referenced only by on-disk rows", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const attachments = new AttachmentStore(join(dir, "att"));
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store: new FileSessionStore(storePath),
      attachments,
    });
    await registry.run(input("ses-mine", textPrompt("hello")));
    const ref = attachments.put(PNG_A, "image/png");
    // Another process writes its row (referencing the payload) AFTER this
    // registry loaded its store state - it is not in this entry map.
    new FileSessionStore(storePath).save([
      {
        v: 1,
        sessionID: "ses-other-process",
        vibeSessionId: "vibe-other",
        cwd: "/tmp/opencode-persist",
        modelId: "fake-model-a",
        thinking: null,
        deliveredFingerprints: ["fp-other"],
        deliveredImages: [[ref]],
        messages: 1,
      },
    ]);
    // Sweeping (via dispose of our own session) must consult disk rows.
    await registry.disposeSession("ses-mine");
    expect(attachments.get(ref)).toEqual(PNG_A);
    await registry.disposeAll();
  });
});

describe("image forwarding (R13)", () => {
  it("forwards accepted images as blocks and re-seeds when the image changes", async () => {
    const dir = tempDir();
    const attachments = new AttachmentStore(join(dir, "att"));
    const stub = makeStubCreateAgent({ chunks: ["ok"], image: true });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      attachments,
    });

    await registry.run(input("ses-1", imagePrompt(PNG_A)));
    const firstBlocks = stub.calls.promptBlocks[0] as Array<Record<string, unknown>>;
    expect(firstBlocks[0]).toMatchObject({ type: "text" });
    expect(firstBlocks[1]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: PNG_A.toString("base64"),
    });

    // Same text, different image: fingerprint diverges, so this re-seeds
    // on a fresh Vibe session instead of delivering nothing.
    await registry.run(input("ses-1", imagePrompt(PNG_B)));
    expect(stub.calls.creates).toBe(2);
    const secondBlocks = stub.calls.promptBlocks[1] as Array<Record<string, unknown>>;
    expect(secondBlocks[1]).toMatchObject({ data: PNG_B.toString("base64") });
    await registry.disposeAll();
  });

  it("refuses to send when a stored attachment is corrupted", async () => {
    const dir = tempDir();
    const real = new AttachmentStore(join(dir, "att"));
    // get() always fails verification (missing/corrupt payloads read null);
    // sweep is a no-op so the load-time sweep cannot heal the fixture.
    const attachments = {
      put: (bytes: Buffer, mediaType: string) => real.put(bytes, mediaType),
      get: () => null,
      sweep: () => undefined,
      totalBytes: () => 0,
      refFor: (bytes: Buffer, mediaType: string) => real.refFor(bytes, mediaType),
    } as unknown as AttachmentStore;
    void hashBytes(PNG_A);
    void writeFileSync;

    const stub = makeStubCreateAgent({ chunks: ["ok"], image: true });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      attachments,
    });
    await expect(registry.run(input("ses-1", imagePrompt(PNG_A)))).rejects.toThrow(
      /missing or corrupted/,
    );
    expect(stub.calls.prompts).toEqual([]);
    await registry.disposeAll();
  });
});
