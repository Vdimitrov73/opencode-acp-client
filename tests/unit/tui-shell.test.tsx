/**
 * Component tests for the TUI shell (src/tui/shell).
 *
 * ink 6 has no `lastFrame()` and no testing library is a dependency, so the
 * harness renders into a writable fake stdout in ink's `debug` mode (each
 * render writes one complete frame) and the last non-ANSI chunk is inspected.
 * Keyboard input is fed through a PassThrough with `isTTY`/`setRawMode`
 * stubbed, which is exactly what ink's `useInput` needs in raw mode.
 *
 * Each test targets a failure mode listed in the T14 acceptance criteria:
 * missing header fields, un-truncated paths, lost multiline input, history
 * regression, double submit while prompting, unanswered permissions, queued
 * permissions, and resize crashes.
 */

import { PassThrough, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Text, render, type Instance } from "ink";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ViewState } from "../../src/core/state.js";
import { toSessionId } from "../../src/core/types.js";
import { PermissionManager } from "../../src/permissions/index.js";
import { ShellApp } from "../../src/tui/shell/App.js";
import { isTTY, plainStatusLines } from "../../src/tui/shell/plain.js";
import { SHORTCUT_HINTS } from "../../src/tui/shell/StatusBar.js";
import type { ShellAppProps } from "../../src/tui/types.js";

const ANSI_CSI = /\u001B\[[0-9;?]*[A-Za-z]/g;
const ANSI_OSC = /\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g;

function stripAnsi(value: string): string {
  return value.replace(ANSI_OSC, "").replace(ANSI_CSI, "");
}

class FakeStdout extends Writable {
  columns = 80;
  rows = 24;
  isTTY = true;
  readonly chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(String(chunk));
    callback();
  }
}

interface FakeStdin extends PassThrough {
  isTTY: boolean;
  setRawMode: (mode: boolean) => void;
  ref: () => void;
  unref: () => void;
}

function makeStdin(): FakeStdin {
  const stdin = new PassThrough() as FakeStdin;
  stdin.isTTY = true;
  stdin.setRawMode = () => undefined;
  stdin.ref = () => undefined;
  stdin.unref = () => undefined;
  return stdin;
}

const mounted: Instance[] = [];
const openStdin: FakeStdin[] = [];

interface MountOptions {
  readonly columns?: number;
}

function mount(node: ReactNode, options: MountOptions = {}): {
  stdout: FakeStdout;
  stdin: FakeStdin;
  instance: Instance;
  frame: () => string;
} {
  const stdout = new FakeStdout();
  stdout.columns = options.columns ?? 80;
  const stdin = makeStdin();
  const instance = render(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
    maxFps: 0,
  });
  mounted.push(instance);
  openStdin.push(stdin);
  const frame = (): string => {
    for (let index = stdout.chunks.length - 1; index >= 0; index -= 1) {
      const text = stripAnsi(stdout.chunks[index] ?? "");
      if (text.trim().length > 0) return text;
    }
    return "";
  };
  return { stdout, stdin, instance, frame };
}

function flush(milliseconds = 25): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * Polls until a condition holds instead of sleeping a fixed interval.
 *
 * ink renders asynchronously and `useInput` handlers update React state, so a
 * fixed sleep races the commit: under CPU contention an assertion can read a
 * stale frame, or the next key can be processed before the previous one is
 * committed (observed as "hello" submitted instead of "hello\nworld").
 */
async function waitFor(
  check: () => boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await flush(10);
  }
}

/**
 * Waits for the first frame and then one macrotask more: ink writes a frame at
 * commit, but `useInput` subscribes from a passive effect, so a key written in
 * between is delivered to no handler at all.
 */
async function ready(app: { frame: () => string }): Promise<void> {
  await waitFor(() => app.frame().length > 0, "the first shell frame");
  await flush();
}

/**
 * Writes one key sequence after a settle tick.
 *
 * `useInput` removes and re-subscribes its stdin listener in a passive effect
 * on every render (the handler identity changes), so a key written between a
 * committed frame and that effect is delivered to no listener and lost.
 */
async function sendKeys(target: { stdin: FakeStdin }, keys: string): Promise<void> {
  await flush();
  target.stdin.write(keys);
}

afterEach(() => {
  for (const instance of mounted.splice(0)) {
    instance.unmount();
    instance.cleanup();
  }
  for (const stdin of openStdin.splice(0)) stdin.destroy();
});

function makeView(overrides: Partial<ViewState> = {}): ViewState {
  return {
    connection: { status: "ready", detail: null },
    agent: null,
    protocolVersion: 1,
    capabilities: null,
    projectDir: "/work/project",
    sessions: [],
    activeSessionId: null,
    sessionTitle: null,
    conversation: { finalized: [], tail: null },
    toolCalls: {},
    plan: [],
    permissions: [],
    commands: [],
    configOptions: [],
    usage: null,
    lastStopReason: null,
    unknownUpdates: [],
    errors: [],
    ...overrides,
  };
}

interface Harness {
  readonly props: ShellAppProps;
  readonly onSubmit: ReturnType<typeof vi.fn>;
  readonly onCancelTurn: ReturnType<typeof vi.fn>;
  readonly onQuit: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<ShellAppProps> = {}): Harness {
  const onSubmit = vi.fn();
  const onCancelTurn = vi.fn();
  const onQuit = vi.fn();
  const props: ShellAppProps = {
    view: makeView(),
    conversationNode: <Text>conversation area</Text>,
    appName: "opencode-acp-client",
    version: "0.1.0",
    onSubmit,
    onCancelTurn,
    onQuit,
    ...overrides,
  };
  return { props, onSubmit, onCancelTurn, onQuit };
}

function permissionRequest(
  title: string,
  options: readonly { readonly optionId: string; readonly kind: acp.PermissionOptionKind }[] = [
    { optionId: "allow_once", kind: "allow_once" },
    { optionId: "allow_always", kind: "allow_always" },
  ],
): acp.RequestPermissionRequest {
  return {
    sessionId: "sess-perm",
    toolCall: {
      toolCallId: `tc-${title}`,
      title,
      kind: "execute",
      status: "pending",
    },
    options: options.map((option) => ({
      optionId: option.optionId,
      name: option.optionId === "allow_once" ? "Allow once" : "Allow always",
      kind: option.kind,
    })),
  };
}

describe("shell header and status bar", () => {
  it("renders app identity, agent fallback, connection, session and conversation slot", async () => {
    const { props } = harness();
    const app = mount(<ShellApp {...props} />);
    await flush();

    const frame = app.frame();
    expect(frame).toContain("opencode-acp-client");
    expect(frame).toContain("vibe-acp");
    expect(frame).toContain("connected");
    expect(frame).toContain("conversation area");
    expect(frame).toContain("session: no session");
    expect(frame).toContain("activity: idle");
    expect(frame).toContain(SHORTCUT_HINTS);
  });

  it("shows agent info, prompting session state and connection error label", async () => {
    const { props } = harness({
      prompting: true,
      view: makeView({
        agent: { name: "vibe-acp", version: "1.2.3" },
        connection: { status: "failed", detail: "handshake timeout" },
        activeSessionId: toSessionId("sess-0123456789abcdef"),
      }),
    });
    const app = mount(<ShellApp {...props} />);
    await flush();

    const frame = app.frame();
    expect(frame).toContain("Vibe vibe-acp 1.2.3");
    expect(frame).toContain("error");
    expect(frame).toContain("session: prompting");
  });

  it("truncates a long project path instead of wrapping the header", async () => {
    const longPath = `/home/user/${"nested-project/".repeat(12)}leaf`;
    const { props } = harness({ view: makeView({ projectDir: longPath }) });
    const app = mount(<ShellApp {...props} />, { columns: 80 });
    await flush();

    const frame = app.frame();
    expect(frame).toContain("...");
    expect(frame).not.toContain(longPath);
    for (const line of frame.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });
});

describe("shell input box", () => {
  it("builds multiline text and submits on Ctrl+Enter", async () => {
    const { props, onSubmit } = harness();
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    await sendKeys(app, "hello");
    await waitFor(() => app.frame().includes("hello"), "the first line to render");
    const rendersBeforeNewline = app.stdout.chunks.length;
    await sendKeys(app, "\r");
    await waitFor(
      () => app.stdout.chunks.length > rendersBeforeNewline,
      "the newline to be committed",
    );
    await sendKeys(app, "world");
    await waitFor(() => app.frame().includes("world"), "the second line to render");

    expect(app.frame()).toContain("hello");
    expect(app.frame()).toContain("world");

    await sendKeys(app, "\u001B[13;5u");
    await waitFor(() => onSubmit.mock.calls.length === 1, "the multiline submit");

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("hello\nworld");
    await waitFor(() => !app.frame().includes("hello"), "the draft to clear after submit");
  });

  it("recalls submitted text with Up and restores the draft with Down", async () => {
    const { props } = harness();
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    await sendKeys(app, "first");
    await waitFor(() => app.frame().includes("first"), "the first draft");
    await sendKeys(app, "\u001B[13;5u");
    await waitFor(() => !app.frame().includes("first"), "the first submit to clear the draft");
    await sendKeys(app, "second");
    await waitFor(() => app.frame().includes("second"), "the second draft");
    await sendKeys(app, "\u001B[13;5u");
    await waitFor(() => !app.frame().includes("second"), "the second submit to clear the draft");

    await sendKeys(app, "draft");
    await waitFor(() => app.frame().includes("draft"), "the draft to render");

    await sendKeys(app, "\u001B[A");
    await waitFor(() => app.frame().includes("second"), "history entry second");

    await sendKeys(app, "\u001B[A");
    await waitFor(() => app.frame().includes("first"), "history entry first");

    await sendKeys(app, "\u001B[B");
    await waitFor(() => app.frame().includes("second"), "history entry second again");

    await sendKeys(app, "\u001B[B");
    await waitFor(() => app.frame().includes("draft"), "the restored draft");
  });

  it("ignores a submit while prompting and shows a notice", async () => {
    const { props, onSubmit } = harness({ prompting: true });
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    await sendKeys(app, "queued twice");
    await waitFor(() => app.frame().includes("queued twice"), "the typed draft");
    await sendKeys(app, "\u001B[13;5u");
    await waitFor(
      () => app.frame().includes("A prompt is in progress"),
      "the in-progress notice",
    );

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("cancels the in-flight turn on Esc and clears the draft when idle", async () => {
    const busy = harness({ prompting: true });
    const busyApp = mount(<ShellApp {...busy.props} />);
    await ready(busyApp);
    await sendKeys(busyApp, "\u001B");
    await waitFor(() => busy.onCancelTurn.mock.calls.length === 1, "the turn cancel");

    const idle = harness();
    const idleApp = mount(<ShellApp {...idle.props} />);
    await ready(idleApp);
    await sendKeys(idleApp, "scratch");
    await waitFor(() => idleApp.frame().includes("scratch"), "the idle draft");
    await sendKeys(idleApp, "\u001B");
    await waitFor(() => !idleApp.frame().includes("scratch"), "the draft to clear on Esc");
    expect(idle.onCancelTurn).not.toHaveBeenCalled();
  });

  it("clears the draft on Ctrl+C instead of exiting", async () => {
    const { props } = harness();
    const app = mount(<ShellApp {...props} />);
    await ready(app);
    await sendKeys(app, "clear me");
    await waitFor(() => app.frame().includes("clear me"), "the typed draft");
    await sendKeys(app, "\u0003");
    await waitFor(() => !app.frame().includes("clear me"), "the draft to clear on Ctrl+C");
  });

  it("routes /quit through the quit intent", async () => {
    const { props, onQuit, onSubmit } = harness();
    const app = mount(<ShellApp {...props} />);
    await ready(app);
    await sendKeys(app, "/quit");
    await waitFor(() => app.frame().includes("/quit"), "the slash command");
    await sendKeys(app, "\u001B[13;5u");
    await waitFor(() => onQuit.mock.calls.length === 1, "the quit intent");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("shell permission prompt", () => {
  it("shows queued requests, answers the chosen option and advances the queue", async () => {
    const manager = new PermissionManager();
    const { props } = harness({ permissions: manager });
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    const first = manager.request(permissionRequest("First task"));
    const second = manager.request(permissionRequest("Second task"));
    await waitFor(() => app.frame().includes("First task"), "the queued permission prompt");
    await flush();

    const frame = app.frame();
    expect(frame).toContain("Permission required");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("(+1 queued)");

    await sendKeys(app, "2");
    await waitFor(() => app.frame().includes("Second task"), "the next queued request");

    expect(await first).toEqual({
      outcome: { outcome: "selected", optionId: "allow_always" },
    });
    expect(app.frame()).not.toContain("(+1 queued)");

    await sendKeys(app, "\u001B");
    expect(await second).toEqual({ outcome: { outcome: "cancelled" } });
    await waitFor(
      () => !app.frame().includes("Permission required"),
      "the permission prompt to close",
    );
  });

  it("keeps the editor disabled while a permission is pending", async () => {
    const manager = new PermissionManager();
    const { props, onSubmit } = harness({ permissions: manager });
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    const answer = manager.request(permissionRequest("Typed while pending"));
    await waitFor(() => app.frame().includes("Typed while pending"), "the pending permission");
    await flush();

    await sendKeys(app, "x");
    await flush();
    await sendKeys(app, "\u001B[13;5u");
    await flush();
    expect(onSubmit).not.toHaveBeenCalled();

    manager.cancelAllPending("session-cancel");
    expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
    await waitFor(
      () => !app.frame().includes("Permission required"),
      "the permission prompt to close",
    );
  });
});

describe("shell resize and non-TTY fallback", () => {
  it("handles a resize event without crashing and re-truncates the frame", async () => {
    const { props } = harness();
    const app = mount(<ShellApp {...props} />, { columns: 80 });
    await flush();

    app.stdout.columns = 40;
    app.stdout.emit("resize");
    await flush();

    const frame = app.frame();
    expect(frame).toContain("opencode-acp-client");
    for (const line of frame.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(40);
    }
  });

  it("detects a non-TTY stream and produces plain status lines", () => {
    expect(isTTY({ isTTY: false })).toBe(false);
    expect(isTTY({})).toBe(false);
    expect(isTTY({ isTTY: true })).toBe(true);

    const lines = plainStatusLines(makeView({ projectDir: "/work/plain" }), {
      version: "9.9.9",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("opencode-acp-client 9.9.9");
    expect(lines[0]).toContain("connected");
    expect(lines[0]).toContain("/work/plain");
    expect(lines[0]).toContain("session: no session");
  });
});
