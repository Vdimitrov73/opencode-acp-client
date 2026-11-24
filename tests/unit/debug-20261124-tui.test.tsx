/**
 * Debug repro tests for plan 20261124-win-tui-debug, symptoms B/C and
 * questions 3-6 (win32 input mangling, redraw, status repeats, resize).
 *
 * Harness: same pattern as tests/unit/tui-shell.test.tsx (fake TTY stdout +
 * PassThrough stdin in ink raw mode). Component tests render in ink's `debug`
 * mode (one full frame per commit) so a single frame can be inspected.
 *
 * Evidence notes:
 *  - Legacy win32 conhost delivers Ctrl+Enter as a bare "\r"; ink's
 *    parse-keypress maps that to name 'return' with ctrl=false
 *    (node_modules/ink/build/parse-keypress.js:412-416). A bare "\r" is
 *    therefore ALWAYS a newline, never a submit - on every platform.
 *  - Decision (this fix): on win32 the documented send key is Ctrl+S (0x13).
 *    Raw mode disables XOFF, so the byte reaches useInput as key.ctrl with
 *    input "s"; Ctrl+Enter keeps working where the terminal reports it as the
 *    Kitty CSI-u sequence ESC[13;5u (ctrl+return).
 *  - ink's redraw writes ANSI eraseLines/cursorUp (node_modules/ink/build/
 *    log-update.js) which a conhost without ENABLE_VIRTUAL_TERMINAL_PROCESSING
 *    does not honor, so frames accumulate. The fix is capability detection in
 *    src/tui/shell/plain.ts (detectAnsiSupport) fed to src/app.ts
 *    (selectRenderMode), which falls back to the plain line renderer.
 *  - src/tui/shell/App.tsx no longer reads ViewState.permissions (the reducer
 *    never populates it); the pending-permission state comes from the
 *    PermissionManager subscription only.
 */

import { PassThrough, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Text, render, type Instance } from "ink";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../../src/core/errors.js";
import type { ViewState } from "../../src/core/state.js";
import { PermissionManager } from "../../src/permissions/index.js";
import { parseClientConfig, toAppConfig } from "../../src/config/index.js";
import { selectRenderMode } from "../../src/app.js";
import { ShellApp } from "../../src/tui/shell/App.js";
import { detectAnsiSupport } from "../../src/tui/shell/plain.js";
import {
  SHORTCUT_HINTS,
  shortcutHints,
} from "../../src/tui/shell/StatusBar.js";
import {
  inputPlaceholder,
  sendKeyName,
  supportsKittyKeys,
  type ShellAppProps,
} from "../../src/tui/types.js";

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

/** Runs `run` with process.platform win32 and no Kitty markers in the env. */
async function withWin32<T>(run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const savedTerm = process.env.TERM;
  const savedKitty = process.env.KITTY_WINDOW_ID;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  delete process.env.TERM;
  delete process.env.KITTY_WINDOW_ID;
  try {
    return await run();
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(process, "platform", descriptor);
    }
    if (savedTerm !== undefined) process.env.TERM = savedTerm;
    if (savedKitty !== undefined) process.env.KITTY_WINDOW_ID = savedKitty;
  }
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
  it("win32 conhost: bare Enter inserts one newline and Ctrl+S sends exactly once", async () => {
    // Failure mode caught: treating the win32 conhost Ctrl+Enter byte ("\r")
    // as a submit would send on every Enter and swallow the newline; treating
    // it as send also loses the draft. Expected: "\r" is only a newline and
    // Ctrl+S (0x13) is the send key on win32.
    await withWin32(async () => {
      const { props, onSubmit } = harness();
      const app = mount(<ShellApp {...props} />);
      await ready(app);

      await sendKeys(app, "hello");
      await waitFor(() => app.frame().includes("hello"), "the first draft line");
      await sendKeys(app, "\r");
      await flush(100);
      expect(onSubmit).not.toHaveBeenCalled();

      await sendKeys(app, "world");
      await waitFor(() => app.frame().includes("world"), "the second draft line");
      await sendKeys(app, "\u0013");
      await waitFor(() => onSubmit.mock.calls.length === 1, "the Ctrl+S submit");

      expect(onSubmit).toHaveBeenCalledTimes(1);
      // Exactly one newline: a duplicated Enter would submit "hello\n\nworld".
      expect(onSubmit).toHaveBeenCalledWith("hello\nworld");
    });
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
    await withWin32(async () => {
      const { props, onSubmit } = harness();
      const app = mount(<ShellApp {...props} />);
      await ready(app);

      await sendKeys(app, "ab");
      await waitFor(() => app.frame().includes("ab"), "the draft to render");
      // A double-delivered key would submit "aabb" instead of "ab".
      await sendKeys(app, "\u0013");
      await waitFor(() => onSubmit.mock.calls.length === 1, "the Ctrl+S submit");

      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith("ab");
    });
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

describe("debug 20261124 question 3b: platform-aware send key hints", () => {
  it("advertises Ctrl+S on legacy win32 and Ctrl+Enter where it is distinguishable", () => {
    expect(sendKeyName({ platform: "win32", env: {} })).toBe("Ctrl+S");
    expect(sendKeyName({ platform: "linux", env: {} })).toBe("Ctrl+Enter");
    expect(sendKeyName({ platform: "win32", env: { KITTY_WINDOW_ID: "1" } })).toBe("Ctrl+Enter");

    expect(supportsKittyKeys({ env: { TERM: "xterm-kitty" } })).toBe(true);
    expect(supportsKittyKeys({ env: { TERM: "dumb" } })).toBe(false);

    expect(inputPlaceholder({ platform: "win32", env: {} })).toContain("Ctrl+S to send");
    expect(inputPlaceholder({ platform: "win32", env: {} })).not.toContain("Ctrl+Enter");
    expect(inputPlaceholder({ platform: "linux", env: {} })).toContain("Ctrl+Enter to send");

    expect(shortcutHints({ platform: "win32", env: {} })).not.toContain("Ctrl+Enter");
    expect(shortcutHints({ platform: "win32", env: {} })).toContain("Ctrl+S send");
    expect(shortcutHints({ platform: "linux", env: {} })).toBe(SHORTCUT_HINTS);
  });

  it("renders the Ctrl+S placeholder in the editor on a simulated win32 platform", async () => {
    await withWin32(async () => {
      const { props } = harness();
      const app = mount(<ShellApp {...props} />);
      await ready(app);

      expect(app.frame()).toContain("Ctrl+S to send");
      expect(app.frame()).not.toContain("Ctrl+Enter");
    });
  });
});

describe("debug 20261124 question 4: VT capability detection and mode selection", () => {
  it("detects ANSI support from platform markers and fails closed", () => {
    // Non-TTY can never interpret escape sequences.
    expect(detectAnsiSupport({ isTTY: false, platform: "linux", env: { TERM: "xterm" } })).toBe(
      false,
    );
    expect(detectAnsiSupport({ isTTY: true, platform: "linux", env: {} })).toBe(true);

    // win32 legacy conhost: no marker -> plain mode.
    expect(detectAnsiSupport({ isTTY: true, platform: "win32", env: {} })).toBe(false);
    expect(detectAnsiSupport({ isTTY: true, platform: "win32", env: { WT_SESSION: "session" } })).toBe(
      true,
    );
    expect(detectAnsiSupport({ isTTY: true, platform: "win32", env: { ANSICON: "1" } })).toBe(true);
    expect(
      detectAnsiSupport({ isTTY: true, platform: "win32", env: { ConEmuANSI: "ON" } }),
    ).toBe(true);
    expect(
      detectAnsiSupport({ isTTY: true, platform: "win32", env: { ConEmuANSI: "OFF" } }),
    ).toBe(false);
    expect(
      detectAnsiSupport({ isTTY: true, platform: "win32", env: { TERM: "xterm-256color" } }),
    ).toBe(true);
    expect(detectAnsiSupport({ isTTY: true, platform: "win32", env: { TERM: "dumb" } })).toBe(false);
  });

  it("selects plain mode for auto on a VT-less console and ink on a VT console", () => {
    const tty = { stdoutTTY: true, stdinTTY: true };
    expect(selectRenderMode("auto", { ...tty, ansiSupported: false })).toBe("plain");
    expect(selectRenderMode("auto", { ...tty, ansiSupported: true })).toBe("ink");
    expect(selectRenderMode("auto", { stdoutTTY: false, stdinTTY: true, ansiSupported: true })).toBe(
      "plain",
    );
    expect(selectRenderMode("none", { ...tty, ansiSupported: true })).toBe("none");
    // A forced mode is honoured even when the console cannot redraw; the app
    // logs a warning instead of silently overriding the user.
    expect(selectRenderMode("ink", { ...tty, ansiSupported: false })).toBe("ink");
    expect(selectRenderMode("plain", { ...tty, ansiSupported: true })).toBe("plain");
  });

  it("keeps tuiMode in the runtime config, defaults to auto and rejects invalid values", () => {
    // Failure mode caught: toAppConfig re-parses with the strict core schema,
    // which would drop or reject the renderer preference on the CLI path.
    expect(parseClientConfig({}).tuiMode).toBeUndefined();
    expect(toAppConfig(parseClientConfig({ tuiMode: "ink" })).tuiMode).toBe("ink");
    expect(toAppConfig(parseClientConfig({ tuiMode: "plain" })).tuiMode).toBe("plain");

    const vtless = { stdoutTTY: true, stdinTTY: true, ansiSupported: false };
    const configured = parseClientConfig({ tuiMode: "auto" });
    expect(selectRenderMode(configured.tuiMode ?? "auto", vtless)).toBe("plain");

    expect(() => parseClientConfig({ tuiMode: "bogus" })).toThrow(ConfigError);
    expect(() => parseClientConfig({ tuiMode: "ink", surprise: true })).toThrow(ConfigError);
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
