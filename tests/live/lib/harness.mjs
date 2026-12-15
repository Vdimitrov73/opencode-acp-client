// Shared harness for tests/live/live-verify.mjs and tests/live/phase4-runner.mjs.
//
// It composes the real production modules directly, in the same order the
// facade wires them (ProcessManager -> AcpClient -> SessionManager ->
// StateStore -> PermissionManager), instead of using the facade, because live verification
// also needs to tap the reverse-request surface (fs/terminal), the raw
// session/update stream and the JSON-RPC request log. Every tap wraps the real
// implementation; nothing in src/ is modified.
//
// Safety rules baked in here:
// - no credential, config or dotenv file is ever read; the vibe-acp child
//   relies on its own authentication;
// - the child env is the production allowlist (src/process/env.ts) because this
//   module passes no spawn env overrides at all;
// - every prompt is billable, so phases install their own prompt counters;
// - teardown always runs the production shutdown ladder (permissions cancel-all
//   -> session close -> ACP close -> process shutdown -> killAllSync).

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AcpClient,
  CLIENT_NAME,
  buildRootSet,
  createFsMethods,
  createTerminalHost,
  isPathInside,
} from "../../../src/acp/index.ts";
import { createStateStore } from "../../../src/state/index.ts";
import { NULL_LOGGER } from "../../../src/logging/index.ts";
import { PermissionManager } from "../../../src/permissions/index.ts";
import { ProcessManager, installExitGuards } from "../../../src/process/index.ts";
import { SessionManager } from "../../../src/session/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..", "..");
export const EVIDENCE_DIR = join(REPO_ROOT, "docs", "review");
export const TMP_ROOT = tmpdir();
export const LIVE_VERSION = readVersion();
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

function readVersion() {
  try {
    const raw = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed.version === "string" ? `${parsed.version}-live` : "0.0.0-live";
  } catch {
    return "0.0.0-live";
  }
}

// ---------------------------------------------------------------------------
// process helpers
// ---------------------------------------------------------------------------

export function sleep(ms) {
  return new Promise((done) => {
    setTimeout(done, ms);
  });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function waitForPidDeath(pid, timeoutMs, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(stepMs);
  }
  return !isPidAlive(pid);
}

export async function waitFor(predicate, timeoutMs, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

export async function withTimeout(promise, timeoutMs, label) {
  // The loser of the race must not surface as an unhandled rejection.
  promise.catch(() => undefined);
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Direct children of `parentPid`; Linux /proc only, [] elsewhere. */
export function listChildPids(parentPid) {
  if (process.platform !== "linux") return [];
  const pids = [];
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    // Fields after "pid (comm)": state ppid ... comm may contain spaces.
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    const fields = stat.slice(close + 2).split(" ");
    if (Number(fields[1]) === parentPid) pids.push(Number(entry));
  }
  return pids;
}

/**
 * Direct children of `parentPid` on win32, read through PowerShell CIM.
 *
 * Phase 4 needs this because vibe 3.1.2 in local mode runs the model's command
 * itself (live finding F2: it never sends `terminal/create`), so "the terminal"
 * is a child of vibe-acp rather than a child of this client. `/proc` is not
 * available on Windows and `tasklist` does not expose parent pids, hence CIM.
 *
 * Returns { ok, children: [{ pid, name, commandLine }], reason, stdout, stderr };
 * `ok: false` with `reason` on every non-win32 host or when the query fails. The
 * command line is truncated so a pathological command cannot blow up evidence.
 */
export async function listChildProcessesWin32(parentPid, timeoutMs = 30_000) {
  if (process.platform !== "win32") {
    return { ok: false, reason: "not-win32", children: [], stdout: "", stderr: "" };
  }
  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    return { ok: false, reason: "invalid-pid", children: [], stdout: "", stderr: "" };
  }
  const script =
    "Get-CimInstance Win32_Process | " +
    `Where-Object { $_.ParentProcessId -eq ${String(parentPid)} } | ` +
    "Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
  const result = await runCommand(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    timeoutMs,
  );
  // ConvertTo-Json emits nothing at all when the filter matches no process.
  const raw = String(result.stdout ?? "").replace(/^\uFEFF/u, "").trim();
  if (raw.length === 0) {
    return { ok: true, reason: null, children: [], stdout: "", stderr: result.stderr ?? "" };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      reason: `unparseable-json: ${describeError(error).message}`,
      children: [],
      stdout: raw.slice(0, 2_000),
      stderr: result.stderr ?? "",
    };
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const children = entries
    .filter((entry) => entry !== null && typeof entry === "object")
    .map((entry) => ({
      pid: typeof entry.ProcessId === "number" ? entry.ProcessId : Number(entry.ProcessId),
      name: typeof entry.Name === "string" ? entry.Name : null,
      commandLine:
        typeof entry.CommandLine === "string" ? entry.CommandLine.slice(0, 300) : null,
    }))
    .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
  return { ok: true, reason: null, children, stdout: "", stderr: result.stderr ?? "" };
}

export function runCommand(command, args, timeoutMs = 15_000) {
  return new Promise((done) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      done({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// evidence
// ---------------------------------------------------------------------------

export function writeEvidence(phase, data) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const path = join(EVIDENCE_DIR, `live-phase${phase}.json`);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return path;
}

export function makeTempProject(tag) {
  mkdirSync(TMP_ROOT, { recursive: true });
  return mkdtempSync(join(TMP_ROOT, `${tag}-`));
}

export function removeDir(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Evidence already recorded; a leftover temp dir is harmless.
  }
}

export function describeError(error) {
  if (error === null || error === undefined) return { message: "unknown error" };
  const out = {
    name: typeof error.name === "string" ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  };
  if (typeof error.code === "number" || typeof error.code === "string") out.code = error.code;
  if (typeof error.detail === "string") out.detail = error.detail;
  if (typeof error.data === "object" && error.data !== null) {
    out.data = error.data;
  }
  return out;
}

// ---------------------------------------------------------------------------
// reverse-request taps
// ---------------------------------------------------------------------------

function createFsTap(rootSet, root) {
  const real = createFsMethods({ rootSet });
  const records = [];
  const note = (entry) => {
    records.push(entry);
    return entry;
  };
  const methods = {
    async readTextFile(params) {
      const entry = note({
        op: "read",
        path: typeof params?.path === "string" ? params.path : null,
        at: Date.now(),
      });
      try {
        const result = await real.readTextFile(params);
        entry.ok = true;
        entry.bytes = result.content.length;
        return result;
      } catch (error) {
        entry.error = describeError(error);
        throw error;
      }
    },
    async writeTextFile(params) {
      const entry = note({
        op: "write",
        path: typeof params?.path === "string" ? params.path : null,
        bytes: typeof params?.content === "string" ? Buffer.byteLength(params.content, "utf8") : null,
        at: Date.now(),
      });
      try {
        const result = await real.writeTextFile(params);
        entry.ok = true;
        return result;
      } catch (error) {
        entry.error = describeError(error);
        throw error;
      }
    },
  };
  return { methods, records, root };
}

function createTerminalTap(rootSet, root) {
  const real = createTerminalHost({ rootSet });
  const records = [];
  const terminalPids = [];

  const snapshot = () => new Set(listChildPids(process.pid));

  return {
    root,
    records,
    terminalPids,
    methods: {
      get count() {
        return real.count;
      },
      async create(params) {
        const before = snapshot();
        const entry = {
          op: "create",
          command: typeof params?.command === "string" ? params.command : null,
          args: Array.isArray(params?.args) ? params.args.map((arg) => String(arg)) : [],
          cwd: typeof params?.cwd === "string" ? params.cwd : null,
          outputByteLimit:
            typeof params?.outputByteLimit === "number" ? params.outputByteLimit : null,
          envNames: Array.isArray(params?.env)
            ? params.env.map((variable) => String(variable?.name ?? ""))
            : [],
          at: Date.now(),
        };
        records.push(entry);
        try {
          const result = await real.create(params);
          entry.ok = true;
          entry.terminalId = result.terminalId;
          const after = snapshot();
          const children = [...after].filter((pid) => !before.has(pid));
          entry.childPids = children;
          for (const pid of children) {
            terminalPids.push({ pid, terminalId: result.terminalId });
          }
          return result;
        } catch (error) {
          entry.error = describeError(error);
          throw error;
        }
      },
      async output(params) {
        try {
          const result = await real.output(params);
          const entry = {
            op: "output",
            terminalId: params?.terminalId ?? null,
            bytes: result.output.length,
            truncated: result.truncated === true,
            output: result.output,
            exitStatus: result.exitStatus ?? null,
            at: Date.now(),
          };
          records.push(entry);
          return result;
        } catch (error) {
          records.push({
            op: "output",
            terminalId: params?.terminalId ?? null,
            error: describeError(error),
            at: Date.now(),
          });
          throw error;
        }
      },
      async waitForExit(params) {
        try {
          const result = await real.waitForExit(params);
          records.push({
            op: "wait_for_exit",
            terminalId: params?.terminalId ?? null,
            exitCode: result.exitCode ?? null,
            signal: result.signal ?? null,
            at: Date.now(),
          });
          return result;
        } catch (error) {
          records.push({
            op: "wait_for_exit",
            terminalId: params?.terminalId ?? null,
            error: describeError(error),
            at: Date.now(),
          });
          throw error;
        }
      },
      async kill(params) {
        const result = await real.kill(params);
        records.push({ op: "kill", terminalId: params?.terminalId ?? null, at: Date.now() });
        return result;
      },
      async release(params) {
        const result = await real.release(params);
        records.push({ op: "release", terminalId: params?.terminalId ?? null, at: Date.now() });
        return result;
      },
      async releaseAll(reason) {
        await real.releaseAll(reason);
        records.push({ op: "releaseAll", reason, at: Date.now() });
      },
    },
  };
}

// ---------------------------------------------------------------------------
// client taps
// ---------------------------------------------------------------------------

function summarizeResult(method, result) {
  if (result === null || result === undefined) return null;
  if (method === "session/new" || method === "session/load") {
    return {
      sessionId: typeof result.sessionId === "string" ? result.sessionId : null,
      modes: Array.isArray(result.modes?.availableModes)
        ? result.modes.availableModes.map((mode) => mode.id)
        : null,
      configOptions: Array.isArray(result.configOptions)
        ? result.configOptions.map((option) => ({
            id: option.id,
            type: option.type,
            currentValue: option.currentValue,
          }))
        : null,
    };
  }
  if (method === "session/list") {
    const sessions = Array.isArray(result.sessions) ? result.sessions : [];
    return {
      count: sessions.length,
      ids: sessions.map((session) => session.sessionId),
      nextCursor: result.nextCursor ?? null,
    };
  }
  if (method === "session/prompt") {
    return {
      stopReason: result.stopReason ?? null,
      usage: result.usage ?? null,
    };
  }
  return {};
}

function tapWire(client) {
  const log = [];
  const originalRequest = client.request.bind(client);
  const originalNotify = client.notify.bind(client);

  client.request = async (method, params, options) => {
    const entry = { method, at: Date.now() };
    if (typeof params?.sessionId === "string") entry.sessionId = params.sessionId;
    if (typeof params?.cwd === "string") entry.cwd = params.cwd;
    log.push(entry);
    try {
      const result = await originalRequest(method, params, options);
      entry.ok = true;
      entry.result = summarizeResult(method, result);
      return result;
    } catch (error) {
      entry.error = describeError(error);
      throw error;
    }
  };

  client.notify = (method, params) => {
    const entry = { method, notification: true, at: Date.now() };
    if (typeof params?.sessionId === "string") entry.sessionId = params.sessionId;
    log.push(entry);
    return originalNotify(method, params);
  };

  return { log };
}

export function recordUpdates(client, maxEntries = 4000) {
  const entries = [];
  const counts = Object.create(null);
  let overflow = 0;
  const unsubscribe = client.onUpdate((event) => {
    const tag = typeof event?.update?.sessionUpdate === "string"
      ? event.update.sessionUpdate
      : "unknown";
    counts[tag] = (counts[tag] ?? 0) + 1;
    if (entries.length >= maxEntries) {
      overflow += 1;
      return;
    }
    entries.push({
      tag,
      sessionId: event.sessionId,
      keys: Object.keys(event.update ?? {}),
      at: Date.now(),
    });
  });
  return {
    entries,
    counts,
    get overflow() {
      return overflow;
    },
    unsubscribe,
    count(tag) {
      return counts[tag] ?? 0;
    },
    seen(tag) {
      return (counts[tag] ?? 0) > 0;
    },
    since(index) {
      return entries.slice(index);
    },
    summary() {
      return { counts: { ...counts }, total: entries.length + overflow, overflow };
    },
  };
}

// ---------------------------------------------------------------------------
// permissions
// ---------------------------------------------------------------------------

function isAllowOption(optionId) {
  // Path-scoped grants are allow options too; "permanent"/"always" variants are
  // wider than the harness needs, so they are only a last resort.
  return optionId.startsWith("allow_");
}

function pickAllowOnce(options) {
  const exact = options.find((option) => option.optionId === "allow_once");
  if (exact !== undefined) return exact.optionId;
  const narrow = options.find(
    (option) => isAllowOption(option.optionId) && !/permanent|always/u.test(option.optionId),
  );
  if (narrow !== undefined) return narrow.optionId;
  const allow = options.find((option) => isAllowOption(option.optionId));
  return allow === undefined ? null : allow.optionId;
}

/**
 * Auto-answers every request_permission with allow_once (or the narrowest
 * offered allow option) and records the request. This is the test harness
 * policy, not the TUI default: the TUI never auto-approves dangerous kinds.
 */
export function attachPermissionAutoAnswer(permissions) {
  const events = [];
  const requests = [];
  const unsubscribe = permissions.subscribe((event) => {
    if (event.type === "request") {
      const permission = event.request;
      const request = {
        requestId: permission.id,
        toolCallId: permission.toolCall.toolCallId,
        title: permission.toolCall.title,
        name: permission.toolCall.name,
        kind: permission.toolCall.kind,
        dangerous: permission.dangerous,
        optionIds: permission.options.map((option) => option.optionId),
        answeredWith: null,
        at: Date.now(),
      };
      requests.push(request);
      const optionId = pickAllowOnce(permission.options);
      if (optionId === null) {
        try {
          permissions.answer(permission.id, "cancelled");
          request.answeredWith = "cancelled (no allow option offered)";
        } catch (error) {
          request.answerError = describeError(error);
        }
      } else {
        try {
          permissions.answer(permission.id, optionId);
          request.answeredWith = optionId;
        } catch (error) {
          request.answerError = describeError(error);
        }
      }
      events.push({ type: "request", requestId: permission.id });
      return;
    }
    events.push({
      type: event.type,
      requestId: event.requestId ?? null,
      outcome: event.outcome ?? null,
      at: Date.now(),
    });
  });
  return { events, requests, unsubscribe };
}

// ---------------------------------------------------------------------------
// live wiring
// ---------------------------------------------------------------------------

export async function connectLive(options) {
  const projectDir = options.projectDir;
  if (!isAbsolute(projectDir)) throw new Error("projectDir must be absolute");
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const manager = new ProcessManager({
    logger: NULL_LOGGER,
    startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
  });

  const discovery = await manager.discover(
    typeof options.executablePath === "string" && options.executablePath.length > 0
      ? { executablePath: options.executablePath }
      : undefined,
  );
  if (!discovery.found || discovery.executablePath === null) {
    throw new Error(
      `vibe-acp not found (source ${discovery.source}, ${discovery.probes.length} candidate(s) probed); ` +
        "pass --vibe-acp <path>",
    );
  }

  const detachGuards = installExitGuards(manager, { reason: "live-verify" });
  let handle = null;
  try {
    handle = await manager.spawnAgent({
      executable: discovery.executablePath,
      args: [],
      cwd: projectDir,
      // No overrides: the production env allowlist is the whole child env.
      env: {},
      startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
      label: "vibe-acp(live-verify)",
    });

    const exits = [];
    handle.onExit((info) => {
      exits.push(info);
    });

    const rootSet = await buildRootSet({ cwd: projectDir });
    const fsTap = createFsTap(rootSet, rootSet.roots[0] ?? projectDir);
    const terminalTap = createTerminalTap(rootSet, rootSet.roots[0] ?? projectDir);

    const client = new AcpClient({
      process: handle,
      clientInfo: { name: CLIENT_NAME, version: LIVE_VERSION },
      projectRoot: projectDir,
      handlers: { fs: fsTap.methods, terminal: terminalTap.methods },
      logger: NULL_LOGGER,
      requestTimeoutMs,
    });

    await client.start();
    const wire = tapWire(client);
    const updates = recordUpdates(client);

    const permissions = new PermissionManager({
      logger: NULL_LOGGER,
      policy: { defaultMode: "ask" },
      // Keep a stuck request well inside the 120s phase budget.
      timeoutMs: 120_000,
    });
    permissions.registerAsHandler(client);
    const permissionLog = attachPermissionAutoAnswer(permissions);

    const store = createStateStore({ projectDir });
    const session = new SessionManager({
      client,
      store,
      logger: NULL_LOGGER,
      projectDir,
    });

    const cancelAllCounts = [];
    const detachCancelHook = session.onCancel(() => {
      const count = permissions.cancelAllPending("session-cancel");
      cancelAllCounts.push(count);
    });

    return {
      projectDir,
      manager,
      discovery,
      handle,
      client,
      ledger: client.ledger,
      fsTap,
      terminalTap,
      wire,
      updates,
      permissions,
      permissionLog,
      store,
      session,
      cancelAllCounts,
      exits,
      detachCancelHook,
      detachGuards,
      get pid() {
        return handle.pid;
      },
      stderrTail(maxLines = 20) {
        try {
          return handle.stderrTail(maxLines);
        } catch {
          return [];
        }
      },
    };
  } catch (error) {
    // Partial wiring: never leave the child behind.
    try {
      if (handle !== null && handle.running) handle.kill("SIGKILL");
    } catch {
      // Best effort.
    }
    manager.killAllSync();
    detachGuards();
    throw error;
  }
}

/**
 * Mirrors the facade teardown ladder (src/vibe/index.ts dispose):
 * cancel-all permissions, session shutdown
 * (cancel -> close -> ACP close -> terminal releaseAll), process shutdown
 * ladder, then a hard killAllSync fallback.
 */
export async function shutdownLive(ctx, reason = "live-verify") {
  const report = {
    reason,
    steps: [],
    pid: ctx.pid,
    exitInfo: null,
    pidAlive: true,
    liveCount: null,
    terminalPidsAlive: [],
    terminalAliveAfterShutdown: false,
    errors: [],
  };

  try {
    const cancelled = ctx.permissions.cancelAllPending("shutdown");
    report.steps.push({ step: "permissions.cancelAllPending", count: cancelled });
  } catch (error) {
    report.errors.push({ step: "permissions", error: describeError(error) });
  }

  try {
    await withTimeout(ctx.session.shutdown(), 20_000, "session shutdown");
    report.steps.push({ step: "session.shutdown", ok: true });
  } catch (error) {
    report.errors.push({ step: "session.shutdown", error: describeError(error) });
  }

  try {
    ctx.detachCancelHook();
  } catch {
    // Best effort.
  }

  try {
    await withTimeout(
      ctx.manager.shutdown(ctx.handle, {
        stdinEndWaitMs: 1_000,
        termWaitMs: 1_000,
        killWaitMs: 500,
        postExitDrainMs: 150,
      }),
      20_000,
      "process shutdown",
    );
    report.steps.push({ step: "process.shutdown", ok: true });
  } catch (error) {
    report.errors.push({ step: "process.shutdown", error: describeError(error) });
  }

  try {
    await ctx.handle.waitForExit(2_000);
  } catch {
    try {
      ctx.handle.kill("SIGKILL");
    } catch {
      // Best effort.
    }
    ctx.manager.killAllSync();
  }
  if (ctx.handle.running) ctx.manager.killAllSync();

  try {
    ctx.store.setConnection("closed", reason);
  } catch {
    // Store teardown is cosmetic here.
  }

  report.pidAlive = !(await waitForPidDeath(ctx.pid, 5_000));
  report.liveCount = ctx.manager.liveCount;
  report.exitInfo = ctx.exits.length > 0 ? ctx.exits[ctx.exits.length - 1] : null;

  const terminalDead = [];
  for (const entry of ctx.terminalTap.terminalPids) {
    const dead = await waitForPidDeath(entry.pid, 5_000);
    terminalDead.push({ pid: entry.pid, terminalId: entry.terminalId, dead });
    if (!dead) {
      try {
        process.kill(entry.pid, "SIGKILL");
      } catch {
        // Already gone or not ours.
      }
    }
  }
  report.terminalPidsAlive = terminalDead.filter((entry) => !entry.dead);
  report.terminalAliveAfterShutdown = terminalDead.some((entry) => !entry.dead);

  try {
    ctx.updates.unsubscribe();
  } catch {
    // Best effort.
  }
  try {
    ctx.permissionLog.unsubscribe();
  } catch {
    // Best effort.
  }
  try {
    ctx.detachGuards();
  } catch {
    // Best effort.
  }
  return report;
}

// ---------------------------------------------------------------------------
// store + step reporting
// ---------------------------------------------------------------------------

function segmentSummary(segment) {
  const base = { kind: segment.kind, id: segment.id, finalized: segment.finalized === true };
  if (segment.kind === "text") return { ...base, text: segment.text };
  if (segment.kind === "reasoning") return { ...base, chars: segment.text.length };
  if (segment.kind === "toolcall") {
    return {
      ...base,
      toolCallId: segment.toolCallId,
      title: segment.title,
      name: segment.name,
      toolKind: segment.toolKind,
      status: segment.status,
      terminalId: segment.terminalId,
      locations: segment.locations,
      outputExcerpt: segment.outputExcerpt,
    };
  }
  if (segment.kind === "diff") {
    return {
      ...base,
      toolCallId: segment.toolCallId,
      path: segment.path,
      oldText: segment.oldText,
      newText: segment.newText,
      added: segment.added,
      removed: segment.removed,
    };
  }
  if (segment.kind === "notice") {
    return { ...base, severity: segment.severity, title: segment.title };
  }
  if (segment.kind === "error") {
    return { ...base, code: segment.code, message: segment.message, fatal: segment.fatal };
  }
  if (segment.kind === "plan") return { ...base, entries: segment.entries.length };
  return base;
}

export function storeSnapshot(store) {
  const state = store.getState();
  const finalized = state.conversation.finalized.flatMap((message) => message.segments);
  const tail = state.conversation.tail?.segments ?? [];
  const segments = [...finalized, ...tail];
  return {
    connection: state.connection,
    activeSessionId: state.activeSessionId,
    sessionTitle: state.sessionTitle,
    lastStopReason: state.lastStopReason,
    hasTail: state.conversation.tail !== null,
    finalizedMessages: state.conversation.finalized.length,
    segments: segments.map(segmentSummary),
    diffs: segments
      .filter((segment) => segment.kind === "diff")
      .map((segment) => ({
        path: segment.path,
        oldText: segment.oldText,
        newText: segment.newText,
      })),
    text: segments
      .filter((segment) => segment.kind === "text")
      .map((segment) => segment.text)
      .join(""),
    toolCalls: Object.values(state.toolCalls).map((toolCall) => ({
      toolCallId: toolCall.toolCallId,
      title: toolCall.title,
      name: toolCall.name,
      toolKind: toolCall.toolKind,
      status: toolCall.status,
      terminalId: toolCall.terminalId,
      locations: toolCall.locations,
    })),
    commands: state.commands.map((command) => command.name),
    configOptions: state.configOptions.map((option) => ({
      id: option.id,
      type: option.type,
      value: option.value,
    })),
    usage: state.usage,
    planEntries: state.plan.length,
    unknownUpdates: state.unknownUpdates.map((record) => record.tag),
    errors: state.errors.map((error) => ({ code: error.code, message: error.message })),
  };
}

export function pathInsideRoot(root, candidate, caseSensitive = process.platform !== "win32") {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  const absolute = isAbsolute(candidate) ? candidate : resolve(root, candidate);
  return isPathInside(root, absolute, caseSensitive);
}

export function makeStepRecorder() {
  const steps = [];
  const results = [];
  return {
    steps,
    results,
    record(step, name, pass, detail = null, data) {
      const entry = { step, name, pass: pass === true, detail };
      if (data !== undefined) entry.data = data;
      steps.push(entry);
      results.push(pass === true);
      return entry;
    },
    inform(step, name, detail = null, data) {
      const entry = { step, name, pass: null, detail };
      if (data !== undefined) entry.data = data;
      steps.push(entry);
      return entry;
    },
    get pass() {
      return results.every(Boolean);
    },
  };
}

export function printSteps(recorder) {
  for (const step of recorder.steps) {
    const marker = step.pass === true ? "[PASS]" : step.pass === false ? "[FAIL]" : "[INFO]";
    const detail = step.detail === null ? "" : `  ${step.detail}`;
    process.stdout.write(`${marker} ${step.step} ${step.name}${detail}\n`);
  }
}

export const PROMPTS = {
  phase2:
    'Read hello.txt. Change the word hello to goodbye in hello.txt. Then run exactly: ' +
    'node -e "console.log(42)". Do not do anything else.',
  phase3:
    'Run exactly: node -e "setInterval(()=>{},1000)" and wait for it. ' +
    "Do not do anything else.",
};
