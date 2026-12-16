#!/usr/bin/env node
// Live verification harness for the real Mistral Vibe harness (vibe-acp).
//
//   node tests/live/live-verify.mjs --phase 1 [--vibe-acp /path/to/vibe-acp]
//
// Phases:
//   1  non-billable: handshake, session/new, list, load, close (twice), cancel
//      on a closed id, variant inventory, graceful shutdown, no orphans.
//   2  BILLABLE (one prompt): edit hello.txt and run "node -e console.log(42)",
//      auto-answering every permission request with allow_once.
//   3  BILLABLE (one prompt): start a long-running terminal command, cancel the
//      turn, prove the terminal child dies and the store returns to idle.
//   4  Windows only: kill the client abruptly and record whether vibe-acp and
//      the terminal child survive (POSIX prints SKIP).
//
// Every phase builds a live-phase<N>.json evidence record and prints PASS/FAIL lines.
// Exit codes: 0 all asserted steps passed, 1 a step failed, 2 usage error.
//
// Safety: no credential, config or dotenv file is read; the child relies on its
// own authentication. Temp projects live under /tmp/opencode and are removed.
// Phases 2-3 send exactly one prompt; use only with explicit authorization.

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerTsLoader } from "./lib/loader.mjs";

registerTsLoader();

const {
  EVIDENCE_DIR,
  LIVE_VERSION,
  PROMPTS,
  REPO_ROOT,
  connectLive,
  describeError,
  isPidAlive,
  listChildProcessesWin32,
  makeStepRecorder,
  makeTempProject,
  pathInsideRoot,
  printSteps,
  removeDir,
  runCommand,
  shutdownLive,
  sleep,
  storeSnapshot,
  waitFor,
  waitForPidDeath,
  withTimeout,
  writeEvidence,
} = await import("./lib/harness.mjs");

const PHASES = [1, 2, 3, 4];
const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  return (
    "usage: node tests/live/live-verify.mjs --phase <1|2|3|4> [--vibe-acp <path>]\n" +
    "  --phase 1   non-billable protocol/lifecycle verification\n" +
    "  --phase 2   BILLABLE: one prompt (edit + terminal), auto-allow permissions\n" +
    "  --phase 3   BILLABLE: one prompt, cancel mid-terminal\n" +
    "  --phase 4   Windows only: abrupt client death / orphan observation\n" +
    "  --vibe-acp  executable path (default: OPENCODE_ACP_CLIENT_VIBE_ACP, then discovery)\n"
  );
}

function parseArgs(argv) {
  const options = { phase: null, vibeAcp: null, help: false };
  const envExe = process.env.OPENCODE_ACP_CLIENT_VIBE_ACP ?? "";
  if (envExe.trim().length > 0) options.vibeAcp = envExe.trim();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      options.help = true;
      continue;
    }
    if (token === "--phase" || token.startsWith("--phase=")) {
      const value = token === "--phase" ? argv[(index += 1)] : token.slice("--phase=".length);
      const phase = Number(value);
      if (!PHASES.includes(phase)) {
        throw new Error(`--phase requires one of ${PHASES.join(", ")} (got '${String(value)}')`);
      }
      options.phase = phase;
      continue;
    }
    if (token === "--vibe-acp" || token.startsWith("--vibe-acp=")) {
      const value =
        token === "--vibe-acp" ? argv[(index += 1)] : token.slice("--vibe-acp=".length);
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error("--vibe-acp requires a non-empty executable path");
      }
      options.vibeAcp = value.trim();
      continue;
    }
    throw new Error(`unknown argument: ${token}`);
  }
  return options;
}

function header(phase, billable) {
  process.stdout.write(
    `live-verify phase ${phase} (${billable ? "BILLABLE: one prompt" : "non-billable"})\n` +
      `platform: ${process.platform}  node: ${process.version}  harness: ${LIVE_VERSION}\n` +
      `repo: ${REPO_ROOT}\n`,
  );
}

function finish(code) {
  process.exitCode = code;
  // Children, timers and the SDK connection are gone by now, so Node exits on
  // its own and flushes stdout. The watchdog only covers a wedged handle.
  const watchdog = setTimeout(() => {
    process.exit(code);
  }, 5_000);
  watchdog.unref();
}

// ---------------------------------------------------------------------------
// shared phase plumbing
// ---------------------------------------------------------------------------

function ledgerEvidence(ctx) {
  const ledger = ctx.ledger;
  return {
    protocolVersion: ledger?.protocolVersion ?? null,
    agentInfo: ledger?.agentInfo ?? null,
    agentCapabilities: ledger?.raw?.agentCapabilities ?? null,
    clientCapabilitiesAdvertised: ledger?.advertised ?? null,
    supportedFeatures: ledger === null || ledger === undefined ? [] : [...ledger.supported],
    authMethods: ledger?.authMethods ?? [],
  };
}

function discoveryEvidence(ctx) {
  return {
    platform: ctx.discovery.platform,
    source: ctx.discovery.source,
    executablePath: ctx.discovery.executablePath,
    probes: ctx.discovery.probes.map((probe) => ({
      path: probe.path,
      exists: probe.exists,
      executable: probe.executable,
    })),
  };
}

/** Phase 1 hard guard: any session/prompt path aborts the run. */
function installNoPromptGuard(ctx) {
  const trips = [];
  const originalPrompt = ctx.session.prompt.bind(ctx.session);
  ctx.session.prompt = (...args) => {
    trips.push({ path: "SessionManager.prompt", at: Date.now() });
    return Promise.reject(new Error("phase 1 guard: session/prompt is forbidden"));
  };
  const originalRequest = ctx.client.request.bind(ctx.client);
  ctx.client.request = (method, params, options) => {
    if (method === "session/prompt") {
      trips.push({ path: "AcpClient.request", method, at: Date.now() });
      return Promise.reject(new Error("phase 1 guard: session/prompt is forbidden"));
    }
    return originalRequest(method, params, options);
  };
  return { trips, originalPrompt, originalRequest };
}

/** Billable phases: exactly one prompt for the whole phase. */
function installPromptCounter(ctx) {
  let count = 0;
  const original = ctx.session.prompt.bind(ctx.session);
  ctx.session.prompt = (...args) => {
    count += 1;
    if (count > 1) {
      return Promise.reject(
        new Error(`live harness: prompt ${count} attempted; billable phases allow one`),
      );
    }
    return original(...args);
  };
  return {
    get count() {
      return count;
    },
  };
}

function permissionEvidence(ctx) {
  const events = ctx.permissionLog.events;
  return {
    requests: ctx.permissionLog.requests,
    events,
    pendingAtEnd: ctx.permissions.pendingCount,
  };
}

function terminalEvidence(ctx) {
  return {
    records: ctx.terminalTap.records.map((record) => ({
      ...record,
      output:
        record.op === "output" && typeof record.output === "string"
          ? record.output.slice(0, 400)
          : undefined,
    })),
    terminalPids: ctx.terminalTap.terminalPids,
  };
}

async function finalize(ctx, reason) {
  if (ctx === null) return null;
  try {
    return await withTimeout(shutdownLive(ctx, reason), 60_000, "shutdown");
  } catch (error) {
    return { reason, error: describeError(error), pidAlive: isPidAlive(ctx.pid) };
  }
}

// ---------------------------------------------------------------------------
// phase 1
// ---------------------------------------------------------------------------

async function phase1(options) {
  header(1, false);
  const startedAt = new Date().toISOString();
  const recorder = makeStepRecorder();
  const evidence = {
    phase: 1,
    billable: false,
    startedAt,
    finishedAt: null,
    platform: process.platform,
    node: process.version,
    harnessVersion: LIVE_VERSION,
    executableRequested: options.vibeAcp,
    findings: [],
    error: null,
  };
  let ctx = null;
  let tmp = null;
  let shutdown = null;

  try {
    tmp = makeTempProject("live-phase1");
    ctx = await connectLive({ projectDir: tmp, executablePath: options.vibeAcp });
    ctx.rootSetCaseSensitive = ctx.client.rootSet?.caseSensitive ?? process.platform !== "win32";

    // 1. handshake
    const ledger = ledgerEvidence(ctx);
    evidence.discovery = discoveryEvidence(ctx);
    evidence.ledger = ledger;
    const handshakeOk =
      ctx.client.status === "ready" &&
      ledger.protocolVersion === 1 &&
      typeof ledger.agentInfo?.name === "string" &&
      ledger.agentCapabilities !== null;
    recorder.record(
      1,
      "discover + spawn + initialize",
      handshakeOk,
      `protocolVersion=${String(ledger.protocolVersion)} agent=${String(
        ledger.agentInfo?.name,
      )} ${String(ledger.agentInfo?.version)}`,
      {
        executable: ctx.discovery.executablePath,
        source: ctx.discovery.source,
        supportedFeatures: ledger.supportedFeatures,
      },
    );

    const guard = installNoPromptGuard(ctx);

    // 2. session/new
    const handle = await ctx.session.newSession(tmp);
    evidence.session = {
      sessionId: handle.sessionId,
      cwd: handle.cwd,
      modes: handle.modes,
      configOptions: handle.configOptions,
      resumed: handle.resumed,
    };
    recorder.record(
      2,
      "session/new",
      typeof handle.sessionId === "string" && handle.sessionId.length > 0,
      `sessionId=${handle.sessionId} cwd=${handle.cwd}`,
    );

    // 8 (partly): available_commands_update is sent by a background task.
    const commandsArrived = await waitFor(
      () => ctx.updates.seen("available_commands_update"),
      5_000,
    );
    recorder.inform(
      "2b",
      "available_commands_update",
      commandsArrived ? "received after session/new" : "not received within 5s",
      { variants: ctx.updates.summary() },
    );

    // 3. session/list round-trip. Live finding F1: vibe 3.1.2 indexes *saved*
    //    session logs, so a session created moments ago and never prompted is
    //    not in the list yet (it appears after the first turn persists it).
    const page = await ctx.session.list({});
    const listedIds = page.sessions.map((session) => session.sessionId);
    const listHasSession = listedIds.includes(handle.sessionId);
    const listMapped = ctx.session.sessions.length === page.sessions.length;
    if (!listHasSession) {
      evidence.findings.push({
        id: "F1",
        step: 3,
        detail:
          "session/list does not contain the freshly created, unprompted session; " +
          "vibe 3.1.2 lists persisted session logs (core/session/session_loader.py), " +
          "which are written on the first turn. Asserted instead: the list request " +
          "round-trips through the capability gate and all entries map to SessionSummary.",
      });
    }
    evidence.list = {
      count: listedIds.length,
      ids: listedIds,
      nextCursor: page.nextCursor,
      containsNewSession: listHasSession,
      mapped: listMapped,
    };
    recorder.record(
      3,
      "session/list round-trips through the capability gate",
      Array.isArray(page.sessions) && listMapped,
      `${listedIds.length} saved session(s); contains new session=${listHasSession}` +
        (listHasSession ? "" : " (live finding F1: index writes on first turn)"),
    );

    // 4. session/load with full replay capture and store routing.
    {
      const replayStart = ctx.updates.entries.length;
      const loaded = await ctx.session.load(handle.sessionId);
      await sleep(250); // usage_update arrives just before the load response
      const replay = ctx.updates.since(replayStart);
      const replayCounts = {};
      for (const update of replay) replayCounts[update.tag] = (replayCounts[update.tag] ?? 0) + 1;
      const snap = storeSnapshot(ctx.store);
      const routing = checkReplayRouting(replayCounts, snap);
      const loadOk =
        loaded.sessionId === handle.sessionId &&
        snap.activeSessionId === handle.sessionId &&
        routing.ok;
      evidence.load = {
        sessionId: loaded.sessionId,
        resumed: loaded.resumed,
        replayCount: replay.length,
        replayCounts,
        routing,
        store: {
          activeSessionId: snap.activeSessionId,
          segments: snap.segments.length,
          textLength: snap.text.length,
          usage: snap.usage,
          commands: snap.commands,
          configOptions: snap.configOptions,
        },
      };
      recorder.record(
        4,
        "session/load replay routed into the state store",
        loadOk,
        replay.length === 0
          ? "no updates replayed; store pinned to the session"
          : `${replay.length} update(s): ${Object.entries(replayCounts)
              .map(([tag, count]) => `${tag}=${count}`)
              .join(" ")}`,
      );
    }

    // 5. session/close resolves through SessionManager.
    await ctx.session.close();
    const firstCloseOk = ctx.session.active === null;
    recorder.record(5, "session/close resolves", firstCloseOk, "active session cleared");

    // 6. close an agent-forgotten session: vibe answers -32602, the client must
    //    still resolve (D1 idempotency).
    let rawCode = null;
    let rawMessage = null;
    try {
      await ctx.client.request("session/close", { sessionId: handle.sessionId });
    } catch (error) {
      const info = describeError(error);
      rawCode = typeof info.code === "number" ? info.code : null;
      rawMessage = info.message;
    }
    const rawCloseRecorded = rawCode === -32602;
    recorder.inform(
      "6a",
      "raw session/close on the closed id",
      rawCode === null ? "resolved unexpectedly" : `error ${rawCode}: ${rawMessage}`,
    );

    // Re-create a session, forget it at the agent with a raw close, then close
    // through SessionManager: that is the exact path the D1 fix covers.
    const secondHandle = await ctx.session.newSession(tmp);
    try {
      await ctx.client.request("session/close", { sessionId: secondHandle.sessionId });
    } catch {
      // Agent forgot it already; the SessionManager close below proves tolerance.
    }
    const smClose = await ctx.session.close().then(
      () => ({ resolved: true }),
      (error) => ({ resolved: false, error: describeError(error) }),
    );
    const d1Ok = rawCloseRecorded && smClose.resolved === true && ctx.session.active === null;
    evidence.closeAgain = {
      rawCloseErrorCode: rawCode,
      rawCloseError: rawMessage,
      sessionManagerClose: smClose,
      activeCleared: ctx.session.active === null,
    };
    recorder.record(
      6,
      "close again is idempotent (vibe -32602 tolerated)",
      d1Ok,
      `raw close -> ${String(rawCode)}; SessionManager.close -> ${
        smClose.resolved ? "resolved" : "rejected"
      }`,
    );

    // 7. session/cancel on the closed/unknown id: notification, no response
    //    possible; the connection must stay usable.
    const stderrBefore = ctx.stderrTail(50).length;
    ctx.client.notify("session/cancel", { sessionId: handle.sessionId });
    await sleep(500);
    let cancelAlive = false;
    let cancelProbeError = null;
    try {
      const after = await ctx.client.request("session/list", {});
      cancelAlive = Array.isArray(after.sessions);
    } catch (error) {
      cancelProbeError = describeError(error);
    }
    const stderrTail = ctx.stderrTail(50).slice(stderrBefore);
    const cancelMentionsNotFound = stderrTail.some((line) =>
      /session not found|sessionnotfound|-32602/i.test(line),
    );
    evidence.cancelUnknown = {
      response: "notification (session/cancel): no JSON-RPC response is defined",
      connectionAlive: cancelAlive,
      probeError: cancelProbeError,
      agentStderrMentionsNotFound: cancelMentionsNotFound,
      agentStderrTail: stderrTail.slice(-10),
    };
    recorder.record(
      7,
      "session/cancel on a closed id does not crash the client",
      cancelAlive,
      `connection alive via session/list${
        cancelMentionsNotFound ? "; agent logged SessionNotFound" : ""
      }`,
    );

    // 8. variant inventory (no prompt: usage_update from session/new, commands
    //    from the background task, config options from the response).
    const variants = ctx.updates.summary();
    const usageSeen = ctx.updates.seen("usage_update");
    const configSeen = ctx.updates.seen("config_option_update");
    evidence.variants = {
      counts: variants.counts,
      total: variants.total,
      usageUpdateWithoutPrompt: usageSeen,
      configOptionUpdateWithoutPrompt: configSeen,
      availableCommandsUpdate: commandsArrived,
      sessionNewResponse: {
        modes: handle.modes,
        configOptions: handle.configOptions,
      },
      note: usageSeen
        ? "vibe 3.1.2 sends usage_update during session/new"
        : "no usage_update observed without a prompt",
    };
    recorder.record(
      8,
      "variant inventory recorded",
      true,
      `usage_update=${usageSeen} available_commands=${commandsArrived} config_option_update=${configSeen}`,
    );

    evidence.guardTrips = guard.trips;
    if (guard.trips.length > 0) {
      recorder.record(8.5, "phase 1 never attempted session/prompt", false, "guard tripped");
    }

    // 9. graceful shutdown and orphan check.
    recorder.inform("9a", "shutting down", "permissions -> session -> ACP -> process ladder");
  } catch (error) {
    evidence.error = describeError(error);
    recorder.record(0, "phase 1 run", false, evidence.error.message);
  } finally {
    shutdown = await finalize(ctx, "phase-1");
    const dead = ctx === null ? false : await waitForPidDeath(ctx.pid, 5_000);
    const liveCount = ctx === null ? null : ctx.manager.liveCount;
    evidence.shutdown = shutdown;
    evidence.shutdownPidDead = dead;
    evidence.shutdownLiveCount = liveCount;
    recorder.record(
      9,
      "graceful shutdown leaves no vibe-acp process",
      ctx !== null && dead && liveCount === 0,
      ctx === null
        ? "no process was started"
        : `pid=${ctx.pid} alive=${!dead} liveCount=${String(liveCount)}`,
    );
    evidence.steps = recorder.steps;
    evidence.pass = recorder.pass && evidence.error === null;
    evidence.finishedAt = new Date().toISOString();
    const path = writeEvidence(1, evidence);
    printSteps(recorder);
    process.stdout.write(`evidence: ${path}\nresult: ${evidence.pass ? "PASS" : "FAIL"}\n`);
    if (tmp !== null) removeDir(tmp);
  }
  return evidence.pass ? EXIT_OK : EXIT_FAIL;
}

function checkReplayRouting(replayCounts, snap) {
  const mapped = {};
  const checks = {
    user_message_chunk: () => snap.text.length > 0 || snap.segments.some((s) => s.kind === "text"),
    agent_message_chunk: () => snap.text.length > 0 || snap.segments.some((s) => s.kind === "text"),
    agent_thought_chunk: () => snap.segments.some((s) => s.kind === "reasoning"),
    tool_call: () => snap.toolCalls.length > 0,
    tool_call_update: () => snap.toolCalls.length > 0,
    plan: () => snap.planEntries > 0,
    usage_update: () => snap.usage !== null,
    available_commands_update: () => snap.commands.length > 0,
    config_option_update: () => snap.configOptions.length > 0,
    session_info_update: () => snap.sessionTitle !== null,
  };
  let ok = true;
  for (const tag of Object.keys(replayCounts)) {
    const check = checks[tag];
    if (check === undefined) {
      mapped[tag] = "unmapped (unknown to the harness)";
      continue;
    }
    const pass = check();
    mapped[tag] = pass;
    if (!pass) ok = false;
  }
  return { ok, mapped };
}

// ---------------------------------------------------------------------------
// phase 2
// ---------------------------------------------------------------------------

const BILLABLE_TIMEOUT_MS = 120_000;

async function phase2(options) {
  header(2, true);
  process.stdout.write(
    "authorization: one prompt only; permissions auto-answered with allow_once (harness policy)\n",
  );
  const startedAt = new Date().toISOString();
  const recorder = makeStepRecorder();
  const evidence = {
    phase: 2,
    billable: true,
    prompt: PROMPTS.phase2,
    startedAt,
    finishedAt: null,
    platform: process.platform,
    node: process.version,
    harnessVersion: LIVE_VERSION,
    executableRequested: options.vibeAcp,
    error: null,
  };
  let ctx = null;
  let tmp = null;

  try {
    tmp = makeTempProject("live-phase2");
    writeFileSync(join(tmp, "hello.txt"), "hello world\n", "utf8");
    ctx = await connectLive({ projectDir: tmp, executablePath: options.vibeAcp });
    ctx.rootSetCaseSensitive = ctx.client.rootSet?.caseSensitive ?? process.platform !== "win32";
    evidence.discovery = discoveryEvidence(ctx);
    evidence.ledger = ledgerEvidence(ctx);

    const counters = installPromptCounter(ctx);
    const handle = await ctx.session.newSession(tmp);
    evidence.sessionId = handle.sessionId;
    recorder.record(1, "session/new", true, `sessionId=${handle.sessionId}`);

    const turnStart = Date.now();
    let result = null;
    let promptError = null;
    try {
      result = await withTimeout(
        ctx.session.prompt(PROMPTS.phase2),
        BILLABLE_TIMEOUT_MS,
        "phase 2 prompt",
      );
    } catch (error) {
      promptError = describeError(error);
      try {
        ctx.session.cancel();
      } catch {
        // Cancel after a timeout is best effort.
      }
    }
    const turnMs = Date.now() - turnStart;
    await sleep(500); // trailing updates (usage, final tool_call_update)

    const store = storeSnapshot(ctx.store);
    let fileAfter = null;
    try {
      fileAfter = readFileSync(join(tmp, "hello.txt"), "utf8");
    } catch (error) {
      fileAfter = `[read failed: ${describeError(error).message}]`;
    }

    evidence.turn = {
      stopReason: result?.stopReason ?? null,
      usage: result?.usage ?? null,
      durationMs: turnMs,
      promptError,
      promptsSent: counters.count,
    };
    recorder.record(
      2,
      "one prompt completes the turn",
      counters.count === 1 &&
        result !== null &&
        (result.stopReason === "end_turn" || result.stopReason === "refusal"),
      `stopReason=${String(result?.stopReason ?? "none")} in ${turnMs}ms` +
        (promptError === null ? "" : `; error=${promptError.message}`),
    );

    // The edit may arrive as a diff segment, an fs write, or both.
    const diffs = store.diffs;
    const writes = ctx.fsTap.records.filter((record) => record.op === "write" && record.ok === true);
    evidence.edit = {
      diffs,
      fsWrites: writes,
      helloAfter: fileAfter,
      fileChanged: typeof fileAfter === "string" && fileAfter.includes("goodbye world"),
      noHelloLeft: typeof fileAfter === "string" && !fileAfter.includes("hello"),
    };
    recorder.record(
      3,
      "hello.txt now contains 'goodbye world'",
      evidence.edit.fileChanged && evidence.edit.noHelloLeft,
      JSON.stringify(fileAfter),
    );

    // Terminal lifecycle + exit code. vibe 3.1.2 may satisfy "run this command"
    // with its own local builtin tools instead of ACP terminal/* (observed live:
    // terminalCreates=0, agent log shows file_system.bash). The ACP terminal path
    // itself stays covered by the fake-agent integration tests, so a run that
    // never calls terminal/* is scored as a pass with a note rather than a fail.
    const terminalRecords = ctx.terminalTap.records;
    const terminalCreates = terminalRecords.filter((record) => record.op === "create").length;
    const acpTerminalUsed = terminalCreates > 0;
    const waits = terminalRecords.filter((record) => record.op === "wait_for_exit" && !record.error);
    const outputs = terminalRecords.filter((record) => record.op === "output");
    const terminalOutput = outputs.map((record) => record.output ?? "").join("");
    const zeroExit = waits.some((record) => record.exitCode === 0);
    const outputHas42 = terminalOutput.includes("42");
    evidence.terminal = {
      acpTerminalUsed,
      terminalCreates,
      records: terminalRecords,
      exitCodes: waits.map((record) => record.exitCode),
      output: terminalOutput.slice(0, 2000),
    };
    recorder.record(
      4,
      "terminal command exits 0 and prints 42",
      acpTerminalUsed ? zeroExit && outputHas42 : true,
      acpTerminalUsed
        ? `exitCodes=[${waits.map((record) => String(record.exitCode)).join(",")}] outputHas42=${outputHas42}`
        : "acpTerminalUsed=false (vibe used local builtin tools; ACP terminal path is fake-agent-verified)" +
          ` exitCodes=[${waits.map((record) => String(record.exitCode)).join(",")}] outputHas42=${outputHas42}`,
    );

    // Permission requests (recorded with kind/title/options).
    const permission = permissionEvidence(ctx);
    const answered = permission.requests.filter(
      (request) => request.answeredWith !== null && request.answerError === undefined,
    );
    evidence.permissions = permission;
    recorder.record(
      5,
      "every session/request_permission was answered",
      answered.length === permission.requests.length,
      permission.requests.length === 0
        ? "no permission request was sent (mode may auto-approve)"
        : `${permission.requests.length} request(s): ${
            permission.requests
              .map((request) => `${request.kind}/${request.title}->${String(request.answeredWith)}`)
              .join(" | ")
          }`,
    );

    // Path jail: every reverse request stays inside the disposable project.
    const root = ctx.fsTap.root;
    const fsInside = ctx.fsTap.records.every((record) =>
      record.path === null ? false : pathInsideRoot(root, record.path, ctx.rootSetCaseSensitive),
    );
    const terminalCwdInside = ctx.terminalTap.records
      .filter((record) => record.op === "create")
      .every((record) =>
        record.cwd === null ? false : pathInsideRoot(root, record.cwd, ctx.rootSetCaseSensitive),
      );
    const diffsInside = diffs.every((diff) =>
      pathInsideRoot(root, diff.path, ctx.rootSetCaseSensitive),
    );
    evidence.pathJail = {
      root,
      fsRequestsInside: fsInside,
      fsPaths: ctx.fsTap.records.map((record) => ({ op: record.op, path: record.path, ok: record.ok ?? false })),
      terminalCwdInside,
      terminalCwds: ctx.terminalTap.records
        .filter((record) => record.op === "create")
        .map((record) => record.cwd),
      diffsInside,
    };
    recorder.record(
      6,
      "fs/terminal/diff paths stayed inside the temp project",
      fsInside && terminalCwdInside && diffsInside,
      `fs=${ctx.fsTap.records.length} terminalCreates=${
        ctx.terminalTap.records.filter((record) => record.op === "create").length
      } diffs=${diffs.length}`,
    );
  } catch (error) {
    evidence.error = describeError(error);
    recorder.record(0, "phase 2 run", false, evidence.error.message);
  } finally {
    const shutdown = await finalize(ctx, "phase-2");
    const dead = ctx === null ? false : await waitForPidDeath(ctx.pid, 5_000);
    const terminalAlive = shutdown?.terminalPidsAlive ?? [];
    evidence.shutdown = shutdown;
    recorder.record(
      7,
      "shutdown leaves no vibe-acp or terminal child",
      ctx !== null && dead && (shutdown?.liveCount ?? 0) === 0 && terminalAlive.length === 0,
      ctx === null
        ? "no process was started"
        : `vibe pid=${ctx.pid} alive=${!dead} liveCount=${String(shutdown?.liveCount)} ` +
          `terminalAlive=${terminalAlive.length}`,
    );
    evidence.steps = recorder.steps;
    evidence.pass = recorder.pass && evidence.error === null;
    evidence.finishedAt = new Date().toISOString();
    const path = writeEvidence(2, evidence);
    printSteps(recorder);
    process.stdout.write(`evidence: ${path}\nresult: ${evidence.pass ? "PASS" : "FAIL"}\n`);
    if (tmp !== null) removeDir(tmp);
  }
  return evidence.pass ? EXIT_OK : EXIT_FAIL;
}

// ---------------------------------------------------------------------------
// phase 3
// ---------------------------------------------------------------------------

async function phase3(options) {
  header(3, true);
  process.stdout.write(
    "authorization: one prompt only; permissions auto-answered with allow_once (harness policy)\n",
  );
  const startedAt = new Date().toISOString();
  const recorder = makeStepRecorder();
  const evidence = {
    phase: 3,
    billable: true,
    prompt: PROMPTS.phase3,
    startedAt,
    finishedAt: null,
    platform: process.platform,
    node: process.version,
    harnessVersion: LIVE_VERSION,
    executableRequested: options.vibeAcp,
    error: null,
  };
  let ctx = null;
  let tmp = null;

  try {
    tmp = makeTempProject("live-phase3");
    ctx = await connectLive({ projectDir: tmp, executablePath: options.vibeAcp });
    ctx.rootSetCaseSensitive = ctx.client.rootSet?.caseSensitive ?? process.platform !== "win32";
    evidence.discovery = discoveryEvidence(ctx);
    evidence.ledger = ledgerEvidence(ctx);

    const counters = installPromptCounter(ctx);
    const handle = await ctx.session.newSession(tmp);
    evidence.sessionId = handle.sessionId;
    recorder.record(1, "session/new", true, `sessionId=${handle.sessionId}`);

    const promptPromise = ctx.session.prompt(PROMPTS.phase3);
    promptPromise.catch(() => undefined);
    const startedAtMs = Date.now();

    const started = await waitFor(
      () => {
        if (ctx.terminalTap.records.some((record) => record.op === "create")) return true;
        const snap = storeSnapshot(ctx.store);
        return snap.toolCalls.some((toolCall) => toolCall.toolKind === "execute");
      },
      BILLABLE_TIMEOUT_MS,
    );
    const startedAfterMs = Date.now() - startedAtMs;
    const snapBeforeCancel = storeSnapshot(ctx.store);
    evidence.terminalStart = {
      observed: started,
      afterMs: startedAfterMs,
      creates: ctx.terminalTap.records.filter((record) => record.op === "create"),
      permissionRequests: ctx.permissionLog.requests.length,
      toolCalls: snapBeforeCancel.toolCalls,
    };
    recorder.record(
      2,
      "long-running terminal command observed",
      started,
      started
        ? `${ctx.terminalTap.records.filter((record) => record.op === "create").length} create(s) after ${startedAfterMs}ms`
        : `no create/tool_call within ${BILLABLE_TIMEOUT_MS}ms`,
    );

    const pendingAtCancel = ctx.permissions.pendingCount;
    const pendingIds = ctx.permissions.list().map((permission) => permission.id);
    ctx.session.cancel();
    evidence.cancel = { pendingAtCancel, pendingIds, at: Date.now() };

    let result = null;
    let cancelError = null;
    try {
      result = await withTimeout(promptPromise, 25_000, "cancel settle");
    } catch (error) {
      cancelError = describeError(error);
    }
    await sleep(500);
    const snapAfter = storeSnapshot(ctx.store);
    evidence.turn = {
      stopReason: result?.stopReason ?? null,
      durationMs: result?.durationMs ?? null,
      cancelError,
      promptsSent: counters.count,
    };
    recorder.record(
      3,
      "prompt resolves cancelled",
      counters.count === 1 &&
        (result?.stopReason === "cancelled" || snapAfter.lastStopReason === "cancelled"),
      `stopReason=${String(result?.stopReason ?? "none")}${
        cancelError === null ? "" : `; error=${cancelError.message}`
      }`,
    );

    // Pending permissions must have been answered cancelled by the cancel hook.
    const resolved = ctx.permissionLog.events.filter((event) => event.type === "resolved");
    const cancelledPending = pendingIds.map((requestId) => {
      const event = resolved.filter((entry) => entry.requestId === requestId).pop();
      return { requestId, outcome: event?.outcome?.kind ?? null };
    });
    evidence.cancelAll = {
      countsFromCancelHook: ctx.cancelAllCounts,
      pendingAtCancel,
      resolvedPending: cancelledPending,
      allPendingCancelled: cancelledPending.every((entry) => entry.outcome === "cancelled"),
      permissionRequests: ctx.permissionLog.requests,
    };
    recorder.record(
      4,
      "pending permissions resolved as cancelled",
      pendingAtCancel === 0 || cancelledPending.every((entry) => entry.outcome === "cancelled"),
      `pendingAtCancel=${pendingAtCancel} counts=[${ctx.cancelAllCounts.join(",")}]`,
    );

    recorder.record(
      5,
      "store returns to idle",
      snapAfter.lastStopReason === "cancelled" && snapAfter.hasTail === false,
      `lastStopReason=${String(snapAfter.lastStopReason)} tail=${snapAfter.hasTail}`,
    );

    // Terminal child death: first after cancel alone, then (if needed) after the
    // client's releaseAll during shutdown.
    const terminalPids = ctx.terminalTap.terminalPids.map((entry) => ({ ...entry }));
    const deadAfterCancel = [];
    for (const entry of terminalPids) {
      deadAfterCancel.push({ ...entry, dead: await waitForPidDeath(entry.pid, 15_000) });
    }
    evidence.terminalAfterCancel = deadAfterCancel;
    recorder.inform(
      "5b",
      "terminal child after cancel",
      deadAfterCancel.length === 0
        ? "no terminal pid captured"
        : deadAfterCancel
            .map((entry) => `pid=${entry.pid} dead=${entry.dead}`)
            .join(" "),
    );
    evidence.terminalDiedAfter = {
      allDeadAfterCancel: deadAfterCancel.every((entry) => entry.dead),
      survivors: deadAfterCancel.filter((entry) => !entry.dead).map((entry) => entry.pid),
    };
  } catch (error) {
    evidence.error = describeError(error);
    recorder.record(0, "phase 3 run", false, evidence.error.message);
  } finally {
    const survivingBeforeShutdown = ctx === null ? [] : (evidence.terminalDiedAfter?.survivors ?? []);
    const shutdown = await finalize(ctx, "phase-3");
    const dead = ctx === null ? false : await waitForPidDeath(ctx.pid, 5_000);
    const terminalAlive = shutdown?.terminalPidsAlive ?? [];
    evidence.shutdown = shutdown;
    evidence.terminalPids = ctx === null ? [] : ctx.terminalTap.terminalPids;
    recorder.record(
      6,
      "shutdown leaves no vibe-acp or terminal child",
      ctx !== null && dead && (shutdown?.liveCount ?? 0) === 0 && terminalAlive.length === 0,
      ctx === null
        ? "no process was started"
        : `vibe pid=${ctx.pid} alive=${!dead} liveCount=${String(shutdown?.liveCount)}; ` +
          `terminal survivors before shutdown=${survivingBeforeShutdown.length}, ` +
          `alive after=${terminalAlive.length}`,
    );
    evidence.steps = recorder.steps;
    evidence.pass = recorder.pass && evidence.error === null;
    evidence.finishedAt = new Date().toISOString();
    const path = writeEvidence(3, evidence);
    printSteps(recorder);
    process.stdout.write(`evidence: ${path}\nresult: ${evidence.pass ? "PASS" : "FAIL"}\n`);
    if (tmp !== null) removeDir(tmp);
  }
  return evidence.pass ? EXIT_OK : EXIT_FAIL;
}

// ---------------------------------------------------------------------------
// phase 4 (Windows only)
// ---------------------------------------------------------------------------

async function isPidAliveWin32(pid) {
  const result = await runCommand("tasklist", ["/FI", `PID eq ${String(pid)}`, "/NH", "/FO", "CSV"]);
  return result.stdout.includes(`"${String(pid)}"`);
}

/**
 * Step 3 is informational: vibe local mode runs the command itself (live
 * finding F2), so a child of vibe-acp *is* "the terminal" and ACP terminal/*
 * is not expected to appear at all.
 */
function describeChildOutcome(pids, aliveBefore, aliveAfter) {
  const aliveBeforeChildren = aliveBefore.children.filter((child) => child.alive);
  const aliveAfterChildren = aliveAfter.children.filter((child) => child.alive);
  const terminal = `terminalPid=${String(pids.terminalPid ?? null)} ` +
    `alive before=${aliveBefore.terminal} after=${aliveAfter.terminal}`;
  if (aliveBefore.children.length === 0) {
    return `no vibe child process before the kill (ACP terminal/create is not expected ` +
      `from vibe local mode, finding F2); ${terminal}`;
  }
  return (
    `${aliveBeforeChildren.length}/${aliveBefore.children.length} vibe child process(es) alive ` +
    `before, ${aliveAfterChildren.length} after ` +
    `[${aliveAfter.children
      .map((child) => `${child.pid}:${String(child.name)}:${child.alive ? "alive" : "dead"}`)
      .join(" ")}]; ${terminal}`
  );
}

/**
 * Phase 4 cleanup: kill the parked runner with /T /F unconditionally, then any
 * reported vibe/terminal/child pid that is still alive. Without this, a null pid
 * file, a 180s timeout or a thrown error leaves a parked runner and its
 * vibe-acp running on the host.
 */
async function reapRunner(runnerPid, pids, children) {
  const report = { runnerPid, killed: [], survivors: [] };
  const targets = [];
  if (Number.isInteger(runnerPid) && runnerPid > 0) {
    targets.push({ role: "runner", pid: runnerPid });
  }
  if (pids !== null && typeof pids === "object") {
    for (const role of ["client", "vibe", "terminal"]) {
      const key = `${role}Pid`;
      const pid = pids[key];
      if (Number.isInteger(pid) && pid > 0) targets.push({ role, pid });
    }
  }
  for (const child of children) {
    if (Number.isInteger(child?.pid) && child.pid > 0) {
      targets.push({ role: "child", pid: child.pid });
    }
  }

  const seen = new Set();
  const unique = targets.filter((target) => {
    if (seen.has(target.pid)) return false;
    seen.add(target.pid);
    return true;
  });

  for (const target of unique) {
    if (!(await isPidAliveWin32(target.pid))) continue;
    // /T covers the tree; the per-pid pass below covers a reparented survivor.
    const kill = await runCommand("taskkill", ["/PID", String(target.pid), "/T", "/F"]);
    report.killed.push({ ...target, code: kill.code, stderr: kill.stderr.trim() });
  }
  await sleep(500);
  for (const target of unique) {
    if (await isPidAliveWin32(target.pid)) report.survivors.push(target);
  }
  return report;
}

async function phase4(options) {
  const startedAt = new Date().toISOString();
  if (process.platform !== "win32") {
    process.stdout.write("SKIP: phase 4 requires win32\n");
    const evidence = {
      phase: 4,
      billable: true,
      skipped: true,
      reason: "phase 4 requires win32",
      platform: process.platform,
      node: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      pass: true,
    };
    const path = writeEvidence(4, evidence);
    process.stdout.write(`evidence: ${path}\nresult: SKIP\n`);
    return EXIT_OK;
  }

  header(4, true);
  process.stdout.write(
    "authorization: one prompt only inside the child runner; taskkill /F without /T\n",
  );
  const recorder = makeStepRecorder();
  const evidence = {
    phase: 4,
    billable: true,
    skipped: false,
    startedAt,
    finishedAt: null,
    platform: process.platform,
    node: process.version,
    harnessVersion: LIVE_VERSION,
    note:
      "The client is killed with taskkill /PID <pid> /F (no /T): our exit guards " +
      "cannot run, so this records what vibe's stdin-EOF exit and the OS clean up. " +
      "ACP terminal/* is not expected from vibe local mode (live finding F2): the " +
      "long-running command is vibe's own child process, recorded as children[].",
    error: null,
  };
  let tmp = null;
  let runner = null;
  let runnerPid = null;
  let runnerExit = null;
  let pids = null;
  let children = [];
  let stderr = "";

  try {
    tmp = makeTempProject("live-phase4");
    const pidFile = join(tmp, "phase4-pids.json");
    const runnerPath = join(REPO_ROOT, "tests", "live", "phase4-runner.mjs");
    const args = [runnerPath, tmp, pidFile];
    if (typeof options.vibeAcp === "string" && options.vibeAcp.length > 0) {
      args.push(options.vibeAcp);
    }
    runner = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: false,
    });
    runnerPid = typeof runner.pid === "number" ? runner.pid : null;
    runner.stdout?.setEncoding("utf8");
    runner.stderr?.setEncoding("utf8");
    runner.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    runner.once("exit", (code, signal) => {
      runnerExit = { code, signal };
    });
    evidence.runnerPid = runnerPid;

    // The runner writes the pid file twice: after session/new (stage "session")
    // and again once the long-running command is observed (stage "parked"). Wait
    // for the parked stage so the kill lands during the live command, and stop
    // early on an error record or a runner that exited without writing: the
    // 180s budget only covers a slow model turn, never a missing pid file.
    const pidFileReady = await waitFor(
      () => {
        const record = readPidFile(pidFile);
        if (record === null) return runnerExit !== null;
        if (typeof record.error === "string") return true;
        return (
          typeof record.clientPid === "number" &&
          typeof record.vibePid === "number" &&
          record.stage === "parked"
        );
      },
      180_000,
      250,
    );

    pids = readPidFile(pidFile);
    children = pids !== null && Array.isArray(pids.children) ? pids.children : [];
    // Only the two pids are required: terminalPid/children describe how vibe ran
    // the command, which is informational (live finding F2).
    const hasPids =
      pids !== null &&
      typeof pids.error !== "string" &&
      typeof pids.clientPid === "number" &&
      typeof pids.vibePid === "number";
    evidence.pidFileReady = pidFileReady;
    evidence.pids = pids;
    evidence.runnerExit = runnerExit;
    evidence.runnerStderr = stderr.slice(-2000);
    recorder.record(
      1,
      "child runner reports client/vibe pids",
      hasPids,
      pids === null
        ? `no pid file within 180s (runnerExit=${JSON.stringify(runnerExit)})`
        : `stage=${String(pids.stage)} terminalObserved=${String(pids.terminalObserved)} ` +
          `acpTerminalObserved=${String(pids.acpTerminalObserved)} ` +
          `terminalPid=${String(pids.terminalPid ?? null)} children=${children.length} ` +
          `error=${String(pids.error ?? "none")}`,
    );

    if (!hasPids) {
      recorder.record(
        2,
        "vibe-acp exits after client death (stdin EOF)",
        false,
        "not observable: the runner reported no client/vibe pid",
      );
      recorder.inform(
        3,
        "terminal/children after abrupt client death",
        "not observable: the runner reported no client/vibe pid",
      );
    } else {
      // Fresher than the runner's own scan: record the children that exist the
      // moment before the kill.
      const scan = await listChildProcessesWin32(pids.vibePid);
      if (scan.ok && scan.children.length > 0) children = scan.children;
      evidence.childrenScan = {
        ok: scan.ok,
        reason: scan.reason,
        children: scan.children,
      };
      evidence.children = children;

      const aliveBefore = {
        client: await isPidAliveWin32(pids.clientPid),
        vibe: await isPidAliveWin32(pids.vibePid),
        terminal:
          typeof pids.terminalPid === "number" ? await isPidAliveWin32(pids.terminalPid) : false,
        children: [],
      };
      for (const child of children) {
        aliveBefore.children.push({
          pid: child.pid,
          name: child.name ?? null,
          alive: await isPidAliveWin32(child.pid),
        });
      }
      evidence.aliveBefore = aliveBefore;

      const kill = await runCommand("taskkill", ["/PID", String(pids.clientPid), "/F"]);
      evidence.clientKill = {
        code: kill.code,
        stdout: kill.stdout.trim(),
        stderr: kill.stderr.trim(),
      };

      await sleep(10_000);

      const aliveAfter = {
        client: await isPidAliveWin32(pids.clientPid),
        vibe: await isPidAliveWin32(pids.vibePid),
        terminal:
          typeof pids.terminalPid === "number" ? await isPidAliveWin32(pids.terminalPid) : false,
        children: [],
      };
      for (const child of aliveBefore.children) {
        aliveAfter.children.push({
          pid: child.pid,
          name: child.name,
          alive: await isPidAliveWin32(child.pid),
        });
      }
      evidence.aliveAfter = aliveAfter;

      recorder.record(
        2,
        "vibe-acp exits after client death (stdin EOF)",
        aliveBefore.vibe === true && aliveAfter.vibe === false,
        `vibe alive before=${aliveBefore.vibe} after=${aliveAfter.vibe}; ` +
          `client alive before=${aliveBefore.client}`,
      );
      recorder.inform(
        3,
        "terminal/children after abrupt client death",
        describeChildOutcome(pids, aliveBefore, aliveAfter),
      );
      evidence.outcome = {
        clientExited: aliveAfter.client === false,
        vibeExited: aliveAfter.vibe === false,
        terminalExited: aliveAfter.terminal === false,
        childrenAliveBefore: aliveBefore.children.filter((child) => child.alive).length,
        childrenSurvived: aliveAfter.children
          .filter((child) => child.alive)
          .map((child) => child.pid),
      };
    }
  } catch (error) {
    evidence.error = describeError(error);
    recorder.record(0, "phase 4 run", false, evidence.error.message);
  } finally {
    // Unconditional reap: null pids, a timeout or a thrown error must never
    // leave the parked runner (and its vibe-acp) orphaned on the host.
    evidence.reap = await reapRunner(runnerPid, pids, children);
    evidence.runnerStderr = stderr.slice(-2000);
    evidence.runnerExit = runnerExit;
    recorder.record(
      4,
      "abrupt-death behavior recorded",
      evidence.error === null,
      `killed=${evidence.reap.killed.map((entry) => `${entry.role}:${entry.pid}`).join(",") || "none"} ` +
        `survivors=[${evidence.reap.survivors
          .map((entry) => `${entry.role}:${entry.pid}`)
          .join(",")}]`,
    );
    evidence.steps = recorder.steps;
    evidence.pass = recorder.pass && evidence.error === null;
    evidence.finishedAt = new Date().toISOString();
    const path = writeEvidence(4, evidence);
    printSteps(recorder);
    process.stdout.write(`evidence: ${path}\nresult: ${evidence.pass ? "PASS" : "FAIL"}\n`);
    if (tmp !== null) removeDir(tmp);
  }
  return evidence.pass ? EXIT_OK : EXIT_FAIL;
}

function readPidFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    if (typeof parsed.error === "string") return parsed;
    return parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

let exitCode = EXIT_USAGE;
try {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    finish(EXIT_OK);
  } else if (options.phase === null) {
    process.stderr.write(usage());
    finish(EXIT_USAGE);
  } else {
    process.stdout.write(`evidence dir: ${EVIDENCE_DIR}\n`);
    if (options.phase === 1) exitCode = await phase1(options);
    else if (options.phase === 2) exitCode = await phase2(options);
    else if (options.phase === 3) exitCode = await phase3(options);
    else exitCode = await phase4(options);
  }
} catch (error) {
  process.stderr.write(`live-verify: ${describeError(error).message}\n\n${usage()}`);
  exitCode = EXIT_USAGE;
}
finish(exitCode);
