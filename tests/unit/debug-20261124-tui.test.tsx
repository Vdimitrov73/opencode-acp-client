/**
 * Debug repro tests for plan 20261124-win-tui-debug, symptoms B/C and
 * questions 3-6 (win32 input mangling, redraw, status repeats, resize).
 *
 * Harness: same pattern as tests/unit/tui-shell.test.tsx (fake TTY stdout +
 * PassThrough stdin in ink raw mode). Two render modes are used:
 *  - debug:true writes one full frame per commit (component behavior tests);
 *  - debug:false + incrementalRendering:true (the production options from
 *    src/tui/types.ts TUI_RENDER_OPTIONS, src/app.ts:276-281) to observe the
 *    raw byte stream a win32 conhost without VT processing would receive.
 *
 * Evidence notes:
 *  - src/tui/shell/App.tsx:87-93 sets InputBox active={!hasPermission} and
 *    src/tui/shell/PermissionPrompt.tsx:57 activates its useInput only while
 *    a request is pending, so the two hooks are not both live (test C3).
 *  - ink 6.8 delivers stdin through a single 'readable' listener
 *    (node_modules/ink/build/components/App.js:105-108) and parses keys with
 *    parse-keypress; on legacy win32 conhost Ctrl+Enter arrives as a bare
 *    "\r" (parse-keypress.js:412-416 sets name 'return', ctrl=false), so the
 *    send branch at src/tui/shell/InputBox.tsx:72 is unreachable there and
 *    the "\r" falls into the newline branch at InputBox.tsx:89-94 (test C1).
 *  - ink's redraw writes ANSI eraseLines/cursorUp (node_modules/ink/build/
 *    log-update.js) which a conhost without ENABLE_VIRTUAL_TERMINAL_PROCESSING
 *    does not honor, so frames accumulate (test C5). No code in src/tui or
 *    src/app.ts detects win32 or checks ANSI/VT support; the only gate is
 *    isTTY (src/app.ts:228, src/tui/shell/plain.ts:21-23).
 */

import { PassThrough, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Text, render, type Instance } from "ink";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ViewState } from "../../src/core/state.js";
import { PermissionManager } from "../../src/permissions/index.js";
import { ShellApp } from "../../src/tui/shell/App.js";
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
  readonly debug?: boolean;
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
    debug: options.debug ?? true,
    patchConsole: false,
    exitOnCtrlC: false,
    incrementalRendering: true,
    maxFps: 1_000,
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

async function ready(app: { frame: () => string }): Promise<void> {
  await waitFor(() => app.frame().length > 0, "the first shell frame");
  await flush();
}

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

function permissionRequest(title: string): acp.RequestPermissionRequest {
  return {
    sessionId: "sess-perm",
    toolCall: {
      toolCallId: `tc-${title}`,
      title,
      kind: "execute",
      status: "pending",
    },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  };
}

describe("debug 20261124 question 3: win32 key delivery through InputBox", () => {
  it("win32 conhost Ctrl+Enter (bare \\r, no ctrl flag) must send exactly once and insert no newline", async () => {
    // Legacy win32 conhost delivers Ctrl+Enter as a plain carriage return:
    // ink parse-keypress.js:412-416 maps "\r" to name 'return' with
    // ctrl=false, so InputBox.tsx:72 (key.ctrl && key.return) never matches
    // and the key falls through to the newline branch at InputBox.tsx:89.
    const { props, onSubmit } = harness();
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    await sendKeys(app, "hello");
    await waitFor(() => app.frame().includes("hello"), "the draft to render");
    // This is the byte sequence conhost produces for Ctrl+Enter on win32.
    await sendKeys(app, "\r");
    await waitFor(() => onSubmit.mock.calls.length === 1, "the win32 Ctrl+Enter submit");

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("hello");
    expect(onSubmit.mock.calls[0]?.[0]).not.toContain("\n");
  });

  it("kitty Ctrl+Enter (CSI 13;5u) sends exactly once and inserts no newline", async () => {
    const { props, onSubmit } = harness();
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    await sendKeys(app, "hello");
    await waitFor(() => app.frame().includes("hello"), "the draft to render");
    await sendKeys(app, "\u001B[13;5u");
    await waitFor(() => onSubmit.mock.calls.length === 1, "the kitty submit");

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("hello");
  });

  it("on a simulated win32 platform each key event is delivered exactly once", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { props, onSubmit } = harness();
      const app = mount(<ShellApp {...props} />);
      await ready(app);

      await sendKeys(app, "ab");
      await waitFor(() => app.frame().includes("ab"), "the draft to render");
      // Ctrl+S (0x13) is the send fallback; a double-delivered key would
      // submit "aabb" instead of "ab".
      await sendKeys(app, "\u0013");
      await waitFor(() => onSubmit.mock.calls.length === 1, "the Ctrl+S submit");

      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith("ab");
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(process, "platform", descriptor);
      }
    }
  });

  it("while a permission is pending the editor stays inactive (no double-handled keys)", async () => {
    const manager = new PermissionManager();
    const { props, onSubmit } = harness({ permissions: manager });
    const app = mount(<ShellApp {...props} />);
    await ready(app);

    const answer = manager.request(permissionRequest("Typed while pending"));
    await waitFor(() => app.frame().includes("Typed while pending"), "the pending permission");
    await flush();

    await sendKeys(app, "1");
    await waitFor(() => !app.frame().includes("Permission required"), "the prompt to close");
    expect(await answer).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(app.frame()).not.toContain("> 1");
  });
});

describe("debug 20261124 question 4: win32 redraw without VT processing", () => {
  it("on a VT-less console a header change must not append a second full header frame", async () => {
    // Production render path: debug:false + incrementalRendering:true (what
    // src/app.ts:276-281 passes to ink). ink's log-update then redraws with
    // ANSI eraseLines/cursorUp (node_modules/ink/build/log-update.js), which
    // a win32 conhost without ENABLE_VIRTUAL_TERMINAL_PROCESSING ignores.
    // Simulate that console by stripping CSI/OSC sequences from the bytes.
    const { props } = harness();
    const app = mount(<ShellApp {...props} />, { debug: false });
    await waitFor(() => app.stdout.chunks.length > 0, "the first production frame");

    // Header content changes (connected -> connecting), forcing a redraw of
    // the header line.
    app.instance.rerender(
      <ShellApp
        {...props}
        view={makeView({ connection: { status: "starting", detail: null } })}
      />,
    );
    await waitFor(
      () => stripAnsi(app.stdout.chunks.join("")).includes("connecting"),
      "the changed header to be written",
    );
    await flush(50);

    const visible = stripAnsi(app.stdout.chunks.join(""));
    const headerCount = visible.split("opencode-acp-client").length - 1;
    // Intended: on a terminal that cannot process the erase sequences, the
    // client must not rely on cursor-relative redraws (plain-line fallback or
    // alternate screen), so the header appears once in the visible output.
    expect(headerCount).toBe(1);
  });
});

describe("debug 20261124 question 6: resize handling", () => {
  it("re-truncates on resize and removes the listener on unmount (no duplicates after remount)", async () => {
    const { props } = harness();
    const app = mount(<ShellApp {...props} />, { columns: 80 });
    await ready(app);
    const listenersWhileMounted = app.stdout.listenerCount("resize");
    expect(listenersWhileMounted).toBeGreaterThanOrEqual(1);

    app.stdout.columns = 40;
    app.stdout.emit("resize");
    await waitFor(() => {
      const frame = app.frame();
      return (
        frame.includes("opencode-acp-client") &&
        frame.split("\n").every((line) => line.length <= 40)
      );
    }, "the frame to re-truncate to 40 columns");

    app.instance.unmount();
    app.instance.cleanup();
    expect(app.stdout.listenerCount("resize")).toBe(0);

    // Remounting on the same stdout must not stack resize listeners.
    const second = mount(<ShellApp {...props} />, { columns: 80 });
    await ready(second);
    expect(second.stdout.listenerCount("resize")).toBe(listenersWhileMounted);
  });
});
