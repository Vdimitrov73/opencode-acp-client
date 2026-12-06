/**
 * Regression test for the docs/opencode-plugin-verify.sh failure
 * "server never answered /api/plugin" (2026-11-26).
 *
 * Root cause, pinned here against a real OpenCode v2 binary:
 *
 * 1. `opencode serve` in 2.4.1 always requires Basic auth
 *    (`opencode:<password>`). When no password is configured it generates a
 *    random one and prints it only to the server log. The old verify script
 *    exported neither OPENCODE_SERVER_PASSWORD nor OPENCODE_PASSWORD into its
 *    isolated env, so every `opencode api ... --server <url>` exited 1
 *    with "Server at <url> requires a password; set OPENCODE_PASSWORD"
 *    (cause: 401 UnauthorizedError) - the endpoint was never unreachable, the
 *    CLI was unauthenticated. The script retried 90 times and misreported this
 *    as "server never answered /api/plugin".
 * 2. Even authenticated, GET /api/plugin is location-scoped and answers
 *    `data: []` until the location's plugin boot has finished, so it can
 *    neither prove readiness nor prove plugin loading (research/tui-api.md
 *    (f) step 3). It is not used for either anymore.
 *
 * The corrected readiness check is GET /api/info (verified here to answer the
 * version `--version` reports - 2.4.1 when the contract was pinned, 2.4.5 on
 * the current host, any v2 release is accepted - with the password supplied),
 * and plugin loading is proven by the probe plugin's ctx.tool.list()
 * (loading-activity.test.ts).
 *
 * No model prompt is sent; all servers are stopped and their ports asserted
 * closed; the global config md5 is asserted unchanged.
 */

import "./helpers/promise-compat.js";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenCode } from "@opencode/client/promise";

import {
  authHeaders,
  binaryVersion,
  createWorkspace,
  GLOBAL_CONFIG,
  majorVersion,
  md5Of,
  OPENCODE_BIN,
  portIsClosed,
  readJsonl,
  removeWorkspace,
  runCommand,
  SERVER_PASSWORD,
  startServe,
  stopServe,
  stripPasswords,
  SUPPORTED_MAJOR,
  waitFor,
  workspaceEnv,
  workspacePort,
  type ServeHandle,
  type Workspace,
} from "./helpers/live-harness.js";

let workspace: Workspace;
let openServer: ServeHandle; // no password configured: random generated one
let authedServer: ServeHandle; // OPENCODE_SERVER_PASSWORD set
let globalConfigBefore = "";
/** /api/plugin body captured before any location-scoped boot. */
let preBootPluginData: unknown;
const startedServes: ServeHandle[] = [];

/** A minimal config-declared package plugin that only logs its setup. */
function writeProbePlugin(workspace: Workspace, logPath: string): void {
  const dir = join(workspace.root, "packages", "readiness-probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "readiness-probe", version: "0.0.0", type: "module", exports: { ".": "./server.js" } }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "server.js"),
    `import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
export default Plugin.define({
  id: "readiness-probe",
  async setup() {
    try {
      appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ ev: "setup" }) + "\\n");
    } catch {}
  },
});
`,
  );
  writeFileSync(
    join(workspace.project, "opencode.json"),
    `${JSON.stringify({ plugins: [{ package: dir }] }, null, 2)}\n`,
  );
}

async function rawGet(url: string, path: string, headers?: Record<string, string>) {
  return fetch(`${url}${path}`, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
}

beforeAll(async () => {
  globalConfigBefore = md5Of(GLOBAL_CONFIG);
  workspace = createWorkspace("serve-readiness");
  const probeLog = join(workspace.root, "probe.jsonl");
  writeProbePlugin(workspace, probeLog);

  openServer = await startServe(workspace, workspacePort(0), {}, { password: false });
  startedServes.push(openServer);
  authedServer = await startServe(workspace, workspacePort(1));
  startedServes.push(authedServer);

  // Before any location-scoped request the server answers /api/plugin with
  // an empty list even though a plugin is declared: captured here as the
  // proof that this endpoint is not a readiness/loading signal.
  const preBoot = await rawGet(authedServer.url, "/api/plugin", authHeaders());
  expect(preBoot.status).toBe(200);
  preBootPluginData = ((await preBoot.json()) as { data?: unknown }).data;

  // Location services boot lazily on the first location-scoped request; the
  // plugin entries load as part of that boot (same as loading-activity).
  const client = OpenCode.make({
    baseUrl: authedServer.url,
    headers: authHeaders(),
  });
  await client.location.get({ location: { directory: workspace.project } });
  await waitFor(
    () =>
      readJsonl(join(workspace.root, "probe.jsonl")).some(
        (e) => (e as { ev?: string }).ev === "setup",
      ),
    90_000,
    `the readiness probe to load (serve log: ${authedServer.output()})`,
  );
}, 180_000);

afterAll(async () => {
  for (const serve of startedServes.splice(0)) {
    await stopServe(serve);
    expect(await portIsClosed(serve.port)).toBe(true);
  }
  if (workspace !== undefined) removeWorkspace(workspace);
}, 60_000);

describe("opencode serve auth and readiness contract (opencode v2)", () => {
  it("enforces Basic auth on every route when no password is configured", async () => {
    const plugin = await rawGet(openServer.url, "/api/plugin");
    expect(plugin.status).toBe(401);
    const info = await rawGet(openServer.url, "/api/info");
    expect(info.status).toBe(401);
  });

  it("fails the CLI with 'requires a password' when no password env is set (root cause)", async () => {
    const env = stripPasswords(workspaceEnv(workspace));
    const result = await runCommand(
      OPENCODE_BIN,
      ["api", "get", "/api/plugin", "--server", openServer.url],
      { cwd: workspace.project, env, timeoutMs: 30_000 },
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("requires a password");
    expect(result.stderr).toContain("OPENCODE_PASSWORD");
  });

  it("answers /api/info with the exact runtime version when authenticated (readiness route)", async () => {
    const response = await rawGet(authedServer.url, "/api/info", authHeaders());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { version?: string };
    // The host updates the binary in place and the user runs two connections,
    // so only the major version is gated: any v2 release must answer here with
    // the same version `--version` reports, which is what a readiness check
    // must compare.
    expect(majorVersion(body.version ?? "")).toBe(SUPPORTED_MAJOR);
    expect(body.version).toBe(binaryVersion());
  });

  it("lets the CLI read /api/info with OPENCODE_SERVER_PASSWORD set", async () => {
    const result = await runCommand(
      OPENCODE_BIN,
      ["api", "get", "/api/info", "--server", authedServer.url],
      { cwd: workspace.project, env: workspaceEnv(workspace), timeoutMs: 30_000 },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ version: binaryVersion() });
  });

  it("answers /api/plugin with an empty list before the location boot (not proof of loading)", async () => {
    // The probe plugin loads only after this response was captured (its setup
    // log is awaited in beforeAll), so data: [] here proves the endpoint
    // cannot be used as a readiness or loading signal.
    expect(preBootPluginData).toEqual([]);

    // The same CLI call the old script used now succeeds once the password is
    // supplied: the old failure was authentication, not endpoint availability.
    const cli = await runCommand(
      OPENCODE_BIN,
      ["api", "get", "/api/plugin", "--server", authedServer.url],
      {
        cwd: workspace.project,
        env: workspaceEnv(workspace, { OPENCODE_PASSWORD: SERVER_PASSWORD }),
        timeoutMs: 30_000,
      },
    );
    expect(cli.code).toBe(0);
    expect(JSON.parse(cli.stdout)).toHaveProperty("location.directory", workspace.project);
  });

  it("leaves the global config unchanged", () => {
    expect(md5Of(GLOBAL_CONFIG)).toBe(globalConfigBefore);
  });
});
