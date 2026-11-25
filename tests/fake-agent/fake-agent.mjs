#!/usr/bin/env node
// Fake ACP v1 agent used by the integration tests of opencode-acp-client.
//
// It speaks NDJSON JSON-RPC over stdio using the official SDK's agent-side API
// (@agentclientprotocol/sdk, v1 stable root export). It is plain ESM JavaScript
// on purpose: no build step, no tsx dependency, `node tests/fake-agent/fake-agent.mjs`
// is all a test needs. It never touches the network and never reads credentials.
//
// Scenario selection is deterministic (argv flags only, no randomness):
//   --scenario <name>   repeatable; comma lists are accepted too
//   --error-code <n>    JSON-RPC code for the `error` scenario (default -31001)
//   --help              print usage
//
// See tests/fake-agent/README.md for the scenario catalogue and env vars.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";

import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";

const AGENT_INFO = {
  name: "fake-vibe",
  title: "Fake Vibe (test)",
  version: "0.0.0-test",
};

// Advertising `browser-auth` mirrors vibe-acp, which offers it even when the
// user is already authenticated. `authenticate` is therefore also implemented.
const AUTH_METHODS = [
  {
    id: "browser-auth",
    name: "Sign in through Mistral AI Studio",
    description: "Fake browser sign-in; no network calls are made.",
  },
];

const CANNED_SESSION_ID = "sess-canned-1";
const CANNED_UPDATED_AT = "2026-11-23T00:00:00.000Z";

// Session ids the fake agent mints, in order: sess-fake-1, sess-fake-2, ...
const sessions = new Map();
let sessionCounter = 0;

const PROMPT_SCENARIOS = new Set([
  "stream",
  "permission",
  "fs",
  "fs-escape",
  "terminal",
  "cancel",
  "error",
  "crash",
  "unknown-update",
  "conn-loss",
  "multi-prompt",
]);

// Scenarios that do not select a prompt behaviour but modify other handlers.
const MODIFIER_SCENARIOS = new Set([
  "auth-required",
  "no-caps",
  "log-requests",
  "forget-session",
  "late-updates",
  "perm-during-cancel",
  "permission-no-once",
  "init-error",
]);

const ALL_SCENARIOS = new Set([...PROMPT_SCENARIOS, ...MODIFIER_SCENARIOS, "default"]);

function logErr(message) {
  process.stderr.write(`fake-agent: ${message}\n`);
}

function usageError(message) {
  process.stderr.write(`fake-agent: ${message}\n${usageText()}`);
  process.exit(2);
}

function usageText() {
  const names = [...ALL_SCENARIOS].sort().join(", ");
  return [
    "usage: node tests/fake-agent/fake-agent.mjs [--scenario <name>]... [--error-code <n>]",
    `scenarios: ${names}`,
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const scenarios = [];
  let errorCode = -31001;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf("=");
    const name = raw.startsWith("--") && eq !== -1 ? raw.slice(0, eq) : raw;
    const inlineValue = raw.startsWith("--") && eq !== -1 ? raw.slice(eq + 1) : null;

    const takeValue = () => {
      if (inlineValue !== null) return inlineValue;
      i += 1;
      const value = argv[i];
      if (value === undefined) usageError(`missing value for ${name}`);
      return value;
    };

    switch (name) {
      case "--scenario": {
        const value = takeValue();
        for (const entry of value.split(",")) {
          const scenario = entry.trim();
          if (scenario === "") continue;
          if (!ALL_SCENARIOS.has(scenario)) usageError(`unknown scenario '${scenario}'`);
          if (!scenarios.includes(scenario)) scenarios.push(scenario);
        }
        break;
      }
      case "--error-code": {
        const value = Number(takeValue());
        if (!Number.isInteger(value) || value >= 0) {
          usageError("--error-code needs a negative integer JSON-RPC code");
        }
        errorCode = value;
        break;
      }
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        usageError(`unknown argument '${raw}'`);
    }
  }

  return { scenarios, errorCode, help };
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(usageText());
  process.exit(0);
}

const scenarios = args.scenarios;
const hasScenario = (name) => scenarios.includes(name);

const promptScenarios = scenarios.filter((name) => PROMPT_SCENARIOS.has(name));
if (promptScenarios.length > 1) {
  usageError(`only one prompt scenario may be selected, got: ${promptScenarios.join(", ")}`);
}
const promptScenario = promptScenarios[0] ?? "default";

// ---------------------------------------------------------------------------
// Request/notification logging (FAKE_AGENT_LOG) and behaviour events
// (FAKE_AGENT_EVENTS). Logging is opt-in so a plain run writes nothing to disk.
// ---------------------------------------------------------------------------

const logPath = process.env.FAKE_AGENT_LOG ? String(process.env.FAKE_AGENT_LOG) : null;
const eventsPath = process.env.FAKE_AGENT_EVENTS ? String(process.env.FAKE_AGENT_EVENTS) : null;
const logActive = logPath !== null || hasScenario("log-requests");

function ensureParentDir(path) {
  const dir = dirname(path);
  if (dir !== "" && dir !== ".") mkdirSync(dir, { recursive: true });
}

function appendJsonl(path, entry) {
  try {
    ensureParentDir(path);
    appendFileSync(path, `${JSON.stringify(entry)}\n`);
  } catch (error) {
    logErr(`cannot append to ${path}: ${error.message}`);
  }
}

if (logPath !== null) {
  try {
    ensureParentDir(logPath);
    if (process.env.FAKE_AGENT_LOG_RESET === "1") writeFileSync(logPath, "");
  } catch (error) {
    logErr(`cannot prepare log file ${logPath}: ${error.message}`);
  }
}

// Log entries are {kind:"recv", method, id}; tests can assert e.g. that no
// session/prompt was ever received by the --check flow.
function logRecv(method, id) {
  if (!logActive) return;
  if (logPath !== null) {
    appendJsonl(logPath, { kind: "recv", method, id: id ?? null });
  } else {
    logErr(`recv ${method} id=${id ?? "null"}`);
  }
}

function recordEvent(event, fields) {
  if (eventsPath === null) return;
  appendJsonl(eventsPath, { event, ...fields });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sendUpdate(ctx, sessionId, update) {
  return ctx.client.notify(methods.client.session.update, { sessionId, update });
}

function textChunk(messageId, text) {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lastKnownCwd() {
  let cwd = null;
  for (const session of sessions.values()) cwd = session.cwd;
  return cwd;
}

function describeError(error) {
  if (error instanceof RequestError) {
    return { code: error.code, message: error.message };
  }
  return { code: null, message: error instanceof Error ? error.message : String(error) };
}

function capabilities() {
  if (hasScenario("no-caps")) {
    // Explicit false: loadSession, session/list and session/close are not offered.
    return { loadSession: false };
  }
  // Session capabilities are objects on the wire ({} means supported); the
  // spec type is not a boolean. `fork` follows vibe-acp but is not part of the
  // SDK 2.9.1 stable SessionCapabilities schema, so a typed client strips it
  // while the raw JSON still carries it.
  return {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true, audio: false },
    sessionCapabilities: { list: {}, close: {}, fork: {} },
  };
}

function supportsLoad() {
  return capabilities().loadSession === true;
}

function supportsList() {
  const caps = capabilities();
  return Boolean(caps.sessionCapabilities && caps.sessionCapabilities.list);
}

// ---------------------------------------------------------------------------
// Prompt behaviours
// ---------------------------------------------------------------------------

async function runDefault(ctx, sessionId) {
  await sendUpdate(ctx, sessionId, textChunk("msg-default-1", "Hello from fake-vibe."));
  return { stopReason: "end_turn" };
}

async function runStream(ctx, sessionId, cwd) {
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Thinking about the fake request." },
    messageId: "msg-thought-1",
  });
  await delay(5);

  const parts = ["Hello", " from", " the", " fake", " agent."];
  for (let i = 0; i < parts.length; i += 1) {
    await sendUpdate(ctx, sessionId, textChunk("msg-stream-1", parts[i]));
    await delay(5);
  }

  const toolPath = join(cwd, "src", "hello.ts");
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-stream-1",
    title: "Edit src/hello.ts",
    name: "edit",
    kind: "edit",
    status: "in_progress",
    locations: [{ path: toolPath }],
    rawInput: { path: toolPath },
  });
  await delay(5);
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-stream-1",
    status: "completed",
    content: [
      { type: "content", content: { type: "text", text: "Updated file." } },
      {
        type: "diff",
        path: toolPath,
        oldText: "const value = 1;\n",
        newText: "const value = 2;\n",
      },
    ],
    rawOutput: { ok: true },
  });
  await delay(5);
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect the project", status: "completed", priority: "high" },
      { content: "Apply the edit", status: "in_progress", priority: "medium" },
      { content: "Run tests", status: "pending", priority: "low" },
    ],
  });
  await delay(5);
  await sendUpdate(ctx, sessionId, textChunk("msg-stream-1", " Done."));
  return { stopReason: "end_turn" };
}

async function runPermission(ctx, sessionId, session) {
  // `permission-no-once` omits every one-time allow option so the client's
  // dynamic allow_once pick has nothing to select and must answer cancelled.
  const options = hasScenario("permission-no-once")
    ? [
        { optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ]
    : [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ];

  const request = ctx.client.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: {
      toolCallId: "tc-perm-1",
      title: "Execute: rm -rf build",
      kind: "execute",
      status: "pending",
    },
    options,
  });
  // A late answer after the race below settles must not become an unhandled
  // rejection; the recorder only needs the first outcome.
  request.catch(() => undefined);

  if (hasScenario("perm-during-cancel")) {
    // Poll for session/cancel while the prompt is waiting for the approval.
    // The client must answer the pending request immediately (cancelled); this
    // loop only records when the cancel arrived, it does not answer.
    void (async () => {
      const deadline = Date.now() + 4_000;
      while (!session.cancelled && Date.now() < deadline) await delay(50);
      recordEvent("permission_cancel_wait", { observed: session.cancelled });
    })();
  }

  let outcome;
  try {
    const response = hasScenario("perm-during-cancel")
      ? await Promise.race([
          request,
          delay(5_000).then(() => {
            recordEvent("permission_answer_timeout", { timeoutMs: 5_000 });
            return { outcome: { outcome: "cancelled" } };
          }),
        ])
      : await request;
    outcome = response.outcome;
  } catch (error) {
    // A client error means the request was not answered; fail closed like vibe.
    const details = describeError(error);
    recordEvent("permission_error", details);
    outcome = { outcome: "cancelled" };
  }

  recordEvent("permission_outcome", { outcome: outcome.outcome, optionId: outcome.optionId ?? null });

  const denied =
    outcome.outcome === "cancelled" ||
    typeof outcome.optionId !== "string" ||
    !outcome.optionId.startsWith("allow");

  if (denied) {
    await sendUpdate(ctx, sessionId, textChunk("msg-perm-1", "Permission denied."));
    return { stopReason: "refusal" };
  }

  await sendUpdate(ctx, sessionId, textChunk("msg-perm-1", "Permission granted."));
  return { stopReason: "end_turn" };
}

async function runFs(ctx, sessionId, cwd) {
  const readPath = join(cwd, "hello.txt");
  const writePath = join(cwd, "out.txt");
  let readOk = false;
  let writeOk = false;

  try {
    const response = await ctx.client.request(methods.client.fs.readTextFile, {
      sessionId,
      path: readPath,
    });
    readOk = true;
    recordEvent("fs_read_ok", {
      path: readPath,
      bytes: typeof response.content === "string" ? response.content.length : 0,
    });
  } catch (error) {
    recordEvent("fs_read_error", { path: readPath, ...describeError(error) });
  }

  try {
    await ctx.client.request(methods.client.fs.writeTextFile, {
      sessionId,
      path: writePath,
      content: "written by fake-agent\n",
    });
    writeOk = true;
    recordEvent("fs_write_ok", { path: writePath });
  } catch (error) {
    recordEvent("fs_write_error", { path: writePath, ...describeError(error) });
  }

  await sendUpdate(
    ctx,
    sessionId,
    textChunk("msg-fs-1", `fs read ok: ${readOk}, fs write ok: ${writeOk}`),
  );
  return { stopReason: "end_turn" };
}

async function runFsEscape(ctx, sessionId, cwd) {
  const extra = process.env.FAKE_AGENT_FS_PATHS
    ? String(process.env.FAKE_AGENT_FS_PATHS)
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : [];
  const paths = ["/etc/passwd", join(cwd, "..", "escape.txt"), ...extra];

  let denied = 0;
  for (const requestedPath of paths) {
    try {
      await ctx.client.request(methods.client.fs.readTextFile, {
        sessionId,
        path: requestedPath,
      });
      recordEvent("fs_escape_allowed", { path: requestedPath });
    } catch (error) {
      denied += 1;
      recordEvent("fs_escape_denied", { path: requestedPath, ...describeError(error) });
    }
  }

  await sendUpdate(
    ctx,
    sessionId,
    textChunk("msg-fs-escape-1", `fs escape requests denied: ${denied}/${paths.length}`),
  );
  return { stopReason: "end_turn" };
}

async function runTerminal(ctx, sessionId, cwd) {
  let summary = "terminal unavailable";

  try {
    const first = await ctx.client.request(methods.client.terminal.create, {
      sessionId,
      command: "echo",
      args: ["hi"],
      cwd,
      outputByteLimit: 65536,
    });
    const terminalId = first.terminalId;
    recordEvent("terminal_created", { terminalId, command: "echo hi" });

    const output = await ctx.client.request(methods.client.terminal.output, {
      sessionId,
      terminalId,
    });
    recordEvent("terminal_output", {
      terminalId,
      bytes: typeof output.output === "string" ? output.output.length : 0,
      truncated: output.truncated === true,
    });

    const exit = await ctx.client.request(methods.client.terminal.waitForExit, {
      sessionId,
      terminalId,
    });
    recordEvent("terminal_exit", {
      terminalId,
      exitCode: exit.exitCode ?? null,
      signal: exit.signal ?? null,
    });

    await ctx.client.request(methods.client.terminal.release, { sessionId, terminalId });

    const second = await ctx.client.request(methods.client.terminal.create, {
      sessionId,
      command: "sleep",
      args: ["30"],
      cwd,
    });
    const secondId = second.terminalId;
    await ctx.client.request(methods.client.terminal.kill, {
      sessionId,
      terminalId: secondId,
    });
    await ctx.client.request(methods.client.terminal.release, {
      sessionId,
      terminalId: secondId,
    });
    recordEvent("terminal_killed", { terminalId: secondId, command: "sleep 30" });

    summary = `terminal exit code: ${exit.exitCode ?? "null"}`;
  } catch (error) {
    recordEvent("terminal_error", describeError(error));
  }

  await sendUpdate(ctx, sessionId, textChunk("msg-terminal-1", summary));
  return { stopReason: "end_turn" };
}

async function runCancel(ctx, sessionId, session) {
  // Roughly 5 seconds of streamed chunks; session/cancel flips session.cancelled
  // and the turn resolves with stopReason "cancelled".
  for (let index = 0; index < 50; index += 1) {
    if (session.cancelled) {
      recordEvent("cancel_observed", { chunk: index });
      if (hasScenario("late-updates")) {
        // d18b70b regression: two notifications AFTER the cancel and BEFORE the
        // prompt result. The client's turn-closed gate must drop both.
        await sendUpdate(ctx, sessionId, textChunk("msg-late-1", "late 1"));
        await delay(50);
        await sendUpdate(ctx, sessionId, textChunk("msg-late-2", "late 2"));
        await delay(50);
        recordEvent("late_updates_sent", { count: 2 });
      }
      return { stopReason: "cancelled" };
    }
    await sendUpdate(ctx, sessionId, textChunk("msg-cancel-1", `chunk ${index} `));
    await delay(100);
  }
  return { stopReason: "end_turn" };
}

async function runConnLoss(ctx, sessionId) {
  // Clean EOF mid-turn: two chunks arrive, then stdout closes and the process
  // exits 0 without answering the prompt (distinct from `crash`, exit 1). The
  // client must treat it as a lost connection, not a cancelled turn.
  await sendUpdate(ctx, sessionId, textChunk("msg-conn-loss-1", "chunk before loss 1 "));
  await delay(100);
  await sendUpdate(ctx, sessionId, textChunk("msg-conn-loss-1", "chunk before loss 2 "));
  recordEvent("conn_loss_simulated", { chunks: 2 });
  logErr("dropping the transport mid-prompt (exit 0) as requested by --scenario conn-loss");
  process.stdout.destroy();
  process.exit(0);
}

async function runMultiPrompt(ctx, sessionId, session) {
  session.turns += 1;
  const turn = session.turns;
  const words = turn === 1 ? "turn one" : turn === 2 ? "turn two" : `turn ${turn}`;
  recordEvent("multi_prompt_turn", { turn });
  await sendUpdate(ctx, sessionId, textChunk(`msg-multi-${turn}`, words));
  return { stopReason: "end_turn" };
}

function runError(errorCode) {
  if (errorCode === -32603) {
    throw new RequestError(errorCode, "Internal error (fake -32603).");
  }
  throw new RequestError(errorCode, "Rate limit exceeded for fake provider.");
}

async function runCrash(ctx, sessionId) {
  await sendUpdate(ctx, sessionId, textChunk("msg-crash-1", "about to crash"));
  logErr("crashing with process.exit(1) as requested by --scenario crash");
  process.exit(1);
}

async function runUnknownUpdate(ctx, sessionId) {
  // Unknown sessionUpdate tag: the v1 stable SDK client drops it while the
  // connection stays alive.
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "fake_unknown_update",
    fakeField: "ignored",
    _meta: { fake: true },
  });
  // Unknown notification method: reaches the client's "*" fallback.
  await ctx.client.notify("x/fake_unknown", {
    sessionId,
    detail: "unknown notification method",
  });
  await sendUpdate(ctx, sessionId, textChunk("msg-unknown-1", "survived unknown updates."));
  return { stopReason: "end_turn" };
}

// ---------------------------------------------------------------------------
// Agent app
// ---------------------------------------------------------------------------

const app = agent({ name: "fake-vibe" });

// Wrap registered handlers so FAKE_AGENT_LOG captures every dispatched request
// and notification, including the ones that fail.
function handleRequest(method, handler) {
  app.onRequest(method, async (ctx) => {
    logRecv(method, ctx.requestId);
    return handler(ctx);
  });
}

function handleNotification(method, handler) {
  app.onNotification(method, (ctx) => {
    logRecv(method, null);
    return handler(ctx);
  });
}

handleRequest(methods.agent.initialize, () => {
  if (hasScenario("init-error")) {
    throw new RequestError(-32603, "initialize refused");
  }
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: capabilities(),
    agentInfo: AGENT_INFO,
    authMethods: AUTH_METHODS,
  };
});

handleRequest(methods.agent.authenticate, (ctx) => {
  if (ctx.params.methodId !== "browser-auth") {
    throw new RequestError(-32602, `Unknown auth method: ${ctx.params.methodId}`);
  }
  // auth-required stays unauthenticated on purpose: session/new always fails.
  return {};
});

handleRequest(methods.agent.session.new, (ctx) => {
  if (hasScenario("auth-required")) {
    throw new RequestError(-32000, "Missing API key for test provider.");
  }
  sessionCounter += 1;
  const sessionId = `sess-fake-${sessionCounter}`;
  const cwd = ctx.params.cwd;
  sessions.set(sessionId, { cwd, cancelled: false, turns: 0 });
  recordEvent("session_new", { sessionId, cwd });
  return { sessionId };
});

handleRequest(methods.agent.session.load, async (ctx) => {
  if (!supportsLoad()) {
    throw new RequestError(-32601, "session/load is not supported by this fake agent");
  }
  const { sessionId } = ctx.params;
  if (sessionId !== CANNED_SESSION_ID && !sessions.has(sessionId)) {
    throw new RequestError(-32602, `Session not found: ${sessionId}`, { sessionId });
  }
  sessions.set(sessionId, { cwd: ctx.params.cwd, cancelled: false, turns: 0 });

  // Replay two canned updates before responding, like vibe-acp's history replay.
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text: "Hello from history" },
    messageId: "hist-1",
  });
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Replayed answer." },
    messageId: "hist-2",
  });
  return {};
});

handleRequest(methods.agent.session.list, (ctx) => {
  if (!supportsList()) {
    throw new RequestError(-32601, "session/list is not supported by this fake agent");
  }
  const cwd = ctx.params.cwd || lastKnownCwd() || process.cwd();
  return {
    sessions: [
      {
        sessionId: CANNED_SESSION_ID,
        cwd,
        title: "Fake canned session",
        updatedAt: CANNED_UPDATED_AT,
      },
    ],
  };
});

handleRequest(methods.agent.session.close, (ctx) => {
  const { sessionId } = ctx.params;
  // vibe-acp 3.1.2 raises SessionNotFoundError (-32602) for a session it does
  // not know (agent.py:1006-1012); an unknown id is an error here too. The
  // forget-session modifier forces that answer for a live id so the client's
  // idempotent-close path is testable.
  if (hasScenario("forget-session") || !sessions.has(sessionId)) {
    sessions.delete(sessionId);
    throw new RequestError(-32602, `Session not found: ${sessionId}`, { sessionId });
  }
  sessions.delete(sessionId);
  recordEvent("session_close", { sessionId });
  return {};
});

handleRequest(methods.agent.session.prompt, async (ctx) => {
  const { sessionId } = ctx.params;
  const session = sessions.get(sessionId);
  if (!session) {
    throw new RequestError(-32002, `Unknown session: ${sessionId}`, { sessionId });
  }
  session.cancelled = false;
  const cwd = session.cwd;

  switch (promptScenario) {
    case "stream":
      return runStream(ctx, sessionId, cwd);
    case "permission":
      return runPermission(ctx, sessionId, session);
    case "fs":
      return runFs(ctx, sessionId, cwd);
    case "fs-escape":
      return runFsEscape(ctx, sessionId, cwd);
    case "terminal":
      return runTerminal(ctx, sessionId, cwd);
    case "cancel":
      return runCancel(ctx, sessionId, session);
    case "error":
      return runError(args.errorCode);
    case "crash":
      return runCrash(ctx, sessionId);
    case "unknown-update":
      return runUnknownUpdate(ctx, sessionId);
    case "conn-loss":
      return runConnLoss(ctx, sessionId);
    case "multi-prompt":
      return runMultiPrompt(ctx, sessionId, session);
    default:
      return runDefault(ctx, sessionId);
  }
});

handleNotification(methods.agent.session.cancel, (ctx) => {
  const { sessionId } = ctx.params;
  const session = sessions.get(sessionId);
  if (session) session.cancelled = true;
  recordEvent("session_cancel", { sessionId });
});

// Unknown notifications: log and ignore (extensibility policy).
app.onNotification("*", (ctx) => {
  logRecv(ctx.method, null);
  recordEvent("unknown_notification", { method: ctx.method });
});

// Unknown requests: explicit -32601, never leave a reverse request unanswered.
app.onRequest("*", (ctx) => {
  logRecv(ctx.method, ctx.requestId);
  throw new RequestError(-32601, `Method not found: ${ctx.method}`);
});

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

const connection = app.connect(stream);

connection.closed.then(() => {
  logErr("connection closed");
  // The transport is gone; do not linger as an orphan in tests.
  process.exit(0);
});

logErr(`ready (scenario: ${promptScenario}${scenarios.length > 1 ? `; flags: ${scenarios.join(",")}` : ""})`);
