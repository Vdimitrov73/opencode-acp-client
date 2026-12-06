#!/usr/bin/env bash
#
# Headless verification of the OpenCode plugin load (delegate_to_mistral_vibe)
# plus the TUI live-activity entry, without sending a model prompt and without
# touching the global OpenCode config.
#
# Root cause of the previous "server never answered /api/plugin" failure
# (fixed 2026-11-26, pinned by opencode-plugin/tests/integration/serve-readiness.test.ts):
#   1. `opencode serve` in 2.4.1 always requires Basic auth
#      (opencode:<password>); with nothing configured it generates a random
#      password and prints it only to the server log. The old script exported
#      no password variable, so every `opencode api ... --server <url>` exited 1
#      with "Server at <url> requires a password; set OPENCODE_PASSWORD"
#      (cause: 401). The endpoint was never down; the CLI was unauthenticated,
#      and the script's tail -n 3 hid that.
#   2. Even authenticated, GET /api/plugin answers 200 with data: [] for
#      config-declared plugins in 2.4.1 (research/tui-api.md (f)), so it can
#      neither prove readiness nor prove plugin loading. It is not used here.
#
# What this script proves:
#   1. OpenCode v2 binary (any v2 release: the gate is the major version, so the
#      Windows and Debian WSL connections both pass on their own binary),
#      isolated project config parsing, and server readiness via the verified
#      route `opencode api get /api/info` (answers {"version":"2.4.5",...} on the
#      installed runtime; any v2 major is accepted), with the throwaway password
#      supplied via OPENCODE_SERVER_PASSWORD/OPENCODE_PASSWORD;
#   2. server plugin loading: a probe plugin's ctx.tool.list() contains exactly
#      one tool id, delegate_to_mistral_vibe, and no namespaced variant;
#   3. /openapi.json exposes no /api/tool route (the verified v2 releases have
#      none, so the probe is the only truthful proof of the id);
#   4. `opencode plugin list` never reports a namespaced id (it may report
#      "No plugins found" for project-config local dirs in 2.4.1 even when the
#      plugin is loaded, so that output is not treated as a failure);
#   5. TUI entry loading, the session.panel claim rendering, the
#      /vibe-activity slash command, the ctrl+shift+v binding, the RPC
#      handshake and round-trip, snapshot + event replay, and broken-TUI-entry
#      isolation - all proven by the existing integration suites
#      (tests/integration/loading-activity.test.ts,
#      rpc-serve-activity.test.ts, serve-readiness.test.ts), which this script
#      runs against the same binary;
#   6. the real global config file hash is unchanged before and after.
#
# Everything runs in a throwaway project under /tmp/opencode with full env
# isolation (OPENCODE_CONFIG_DIR, OPENCODE_DB, XDG_*). No `opencode run`, no
# model prompt, no `plugin add/remove`. `opencode --standalone` is avoided: in
# 2.4.1 it SIGTERMs its private server about 0.1 s after listen, before plugins
# load. A long-lived `opencode serve --port N --hostname 127.0.0.1` plus
# authenticated `opencode api get ... --server` is used instead.
#
# Diagnostics: on any failure the stage name is printed, the full stderr
# captures, the server log (password lines redacted) and the HTTP status +
# body of /api/info are dumped, and the temporary diagnostic directory is
# PRESERVED (its path is printed). On success the server is terminated and the
# temporary directory is removed. No credential or environment value is ever
# printed.
#
# Usage:
#   bash docs/opencode-plugin-verify.sh
#   OPENCODE_BIN=/path/to/opencode bash docs/opencode-plugin-verify.sh
#
# Exit code 0 = all checks passed; non-zero = the first failed check.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/opencode-plugin"
GLOBAL_CONFIG="${OPENCODE_GLOBAL_CONFIG:-$HOME/.config/opencode/opencode.json}"

if [ -n "${OPENCODE_BIN:-}" ]; then
  OC="$OPENCODE_BIN"
elif [ -x "$HOME/.opencode/bin/opencode" ]; then
  OC="$HOME/.opencode/bin/opencode"
else
  OC="$(command -v opencode || true)"
fi
if [ -z "$OC" ] || [ ! -x "$OC" ]; then
  echo "FAIL: opencode binary not found (set OPENCODE_BIN)" >&2
  exit 2
fi

mkdir -p /tmp/opencode
WORK="$(mktemp -d /tmp/opencode/plugin-verify.XXXXXX)"
PROJECT="$WORK/proj"
CFG="$WORK/cfg"
DATA="$WORK/data"
CACHE="$WORK/cache"
STATE="$WORK/state"
PROBE_LOG="$WORK/probe-log.jsonl"
SERVER_LOG="$WORK/server.log"
OPENAPI_JSON="$WORK/openapi.json"
INTEGRATION_LOG="$WORK/integration-tests.log"
SERVER_PID=""
URL=""
KEEP_WORK=0
PORT=$((47000 + ($$ % 2000)))
# Throwaway password for the isolated server only; never printed, and any
# log line mentioning a password is redacted in the failure dump.
SERVER_PW="plugin-verify-throwaway-pw"

STAGE="preconditions"

say() {
  printf '%s\n' "$*"
}

# Redact any line that could carry the generated/served password.
scrub() {
  sed -E 's/^(.*)(password|Password|PASSWORD)(.*)$/\1\2=<redacted>\3/I' "$1" 2>/dev/null || true
}

dump_diagnostics() {
  echo "--- diagnostics (stage: $STAGE) ---" >&2
  echo "diagnostic directory preserved: $WORK" >&2
  local f
  for f in "$WORK"/*.err "$WORK"/*.stderr; do
    if [ -e "$f" ]; then
      echo "--- full $f ---" >&2
      cat "$f" >&2
    fi
  done
  if [ -f "$SERVER_LOG" ]; then
    echo "--- full $SERVER_LOG (password lines redacted) ---" >&2
    scrub "$SERVER_LOG" >&2
  fi
  if [ -f "$INTEGRATION_LOG" ]; then
    echo "--- tail of $INTEGRATION_LOG ---" >&2
    tail -n 60 "$INTEGRATION_LOG" >&2
  fi
  if [ -n "$URL" ] && command -v curl >/dev/null 2>&1; then
    local auth code
    auth="$(printf 'opencode:%s' "$SERVER_PW" | base64)"
    code="$(curl -s -o "$WORK/diag-api-info.body" -w '%{http_code}' \
      -H "Authorization: Basic $auth" --max-time 10 "$URL/api/info" || echo 000)"
    echo "--- GET $URL/api/info (authenticated) -> HTTP $code ---" >&2
    head -c 2000 "$WORK/diag-api-info.body" >&2 || true
    echo >&2
  fi
}

fail() {
  echo "FAIL [$STAGE]: $*" >&2
  KEEP_WORK=1
  dump_diagnostics
  exit 1
}

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      sleep 0.1
    done
    kill -9 "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "$KEEP_WORK" = "1" ]; then
    echo "diagnostic directory kept: $WORK" >&2
  else
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

file_md5() {
  if [ -f "$1" ]; then
    md5sum "$1" | cut -d ' ' -f1
  else
    echo "absent"
  fi
}

# Preconditions: built plugin, root dist facade available to the plugin, and a
# local vitest for the TUI/RPC integration suites.
[ -f "$PLUGIN_DIR/package.json" ] || fail "missing $PLUGIN_DIR/package.json"
[ -f "$PLUGIN_DIR/dist/index.js" ] || fail "missing $PLUGIN_DIR/dist/index.js (run npm run build in opencode-plugin)"
[ -f "$PLUGIN_DIR/dist/tui/index.js" ] || fail "missing $PLUGIN_DIR/dist/tui/index.js (run npm run build in opencode-plugin)"
[ -d "$PLUGIN_DIR/node_modules/opencode-acp-client/dist/vibe" ] ||
  fail "plugin cannot resolve opencode-acp-client/vibe (run npm ci in opencode-plugin)"
[ -x "$PLUGIN_DIR/node_modules/.bin/vitest" ] ||
  fail "missing vitest in opencode-plugin/node_modules (run npm ci in opencode-plugin)"

STAGE="global-config-hash"
GLOBAL_BEFORE="$(file_md5 "$GLOBAL_CONFIG")"
say "global config: $GLOBAL_CONFIG ($GLOBAL_BEFORE)"

# Throwaway project with a project-local plugins entry.
STAGE="isolated-project"
mkdir -p "$PROJECT/.opencode/plugins/probe" "$CFG" "$DATA" "$CACHE" "$STATE"
cat >"$PROJECT/opencode.json" <<JSON
{
  "plugins": [
    {
      "package": "$PLUGIN_DIR",
      "options": { "concurrency": 1 }
    }
  ]
}
JSON
git -C "$PROJECT" init -q

# Probe plugin: samples ctx.tool.list() so the snapshot is taken after every
# plugin finished setup, not during the first one.
cat >"$PROJECT/.opencode/plugins/probe/index.js" <<'JS'
import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
const log = process.env.PROBE_LOG;
export default Plugin.define({
  id: "probe",
  async setup(ctx) {
    const tick = async () => {
      try {
        const ids = (await ctx.tool.list()).map((tool) => tool.id);
        appendFileSync(log, JSON.stringify({ ev: "tools", ids }) + "\n");
      } catch {
        // The server may be shutting down; the reader takes the last line.
      }
      setTimeout(tick, 1000).unref();
    };
    setTimeout(tick, 250).unref();
  },
});
JS

export OPENCODE_CONFIG_DIR="$CFG"
export OPENCODE_DB="$WORK/opencode.db"
export XDG_DATA_HOME="$DATA"
export XDG_CACHE_HOME="$CACHE"
export XDG_STATE_HOME="$STATE"
export OPENCODE_SERVER_PASSWORD="$SERVER_PW"
export OPENCODE_PASSWORD="$SERVER_PW"
export OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true
export PROBE_LOG
export PATH="$(dirname "$OC"):$PATH"

# Every opencode CLI call runs with the throwaway project as cwd: project
# resolution is cwd-based, and running from elsewhere resolves another project
# (or a server connection) instead of this one.
cd "$PROJECT"

STAGE="opencode-version"
# Any OpenCode v2 release is supported (V2 plugin API). The user runs the
# plugin on two connections (Windows host and Debian WSL) whose binaries update
# independently, so the gate is the major version, not a release pin: v1 (no V2
# plugin API) and v3+ (unverified) are rejected.
VERSION_LINE="$("$OC" --version | tr -d '\r')"
say "opencode: $VERSION_LINE ($OC)"
VERSION_MAJOR="$(printf '%s\n' "$VERSION_LINE" |
  sed -n 's/^opencode v\([0-9][0-9]*\)\.[0-9][0-9]*\(\.[0-9][0-9]*\)\{0,1\}\([-.+][0-9A-Za-z.+-]*\)\{0,1\}$/\1/p')"
[ -n "$VERSION_MAJOR" ] ||
  fail "cannot read an 'opencode vX.Y.Z' version from '$VERSION_LINE'"
[ "$VERSION_MAJOR" = "2" ] ||
  fail "supported major version is opencode v2.x, found '$VERSION_LINE'"
say "OK: opencode major version 2 (any v2 release is supported)"

# The project config is parsed and the exact entry survives.
STAGE="project-config-parse"
"$OC" debug config --standalone >"$WORK/debug-config.json" 2>"$WORK/debug-config.err" ||
  fail "opencode debug config failed"
node --input-type=commonjs -e '
const fs = require("node:fs");
const [file, pluginDir] = process.argv.slice(1);
const sources = JSON.parse(fs.readFileSync(file, "utf8"));
const doc = sources.find((s) => s && s.type === "document" && s.path.endsWith("opencode.json"));
const entry = doc && doc.info && doc.info.plugins && doc.info.plugins[0];
if (!entry || entry.package !== pluginDir || entry.options.concurrency !== 1) {
  console.error("parsed plugin entry does not match: " + JSON.stringify(entry));
  process.exit(1);
}
' "$WORK/debug-config.json" "$PLUGIN_DIR" || fail "project opencode.json plugins entry not parsed as written"
say "OK: project config parses the plugins entry"

# Long-lived server so plugins finish loading (see the header comment).
STAGE="server-start"
"$OC" serve --port "$PORT" --hostname 127.0.0.1 >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 450); do
  grep -Eq 'http://127\.0\.0\.1:[0-9]+' "$SERVER_LOG" && break
  kill -0 "$SERVER_PID" 2>/dev/null || fail "opencode serve exited early"
  sleep 0.1
done
URL="$(grep -Eo 'http://127\.0\.0\.1:[0-9]+' "$SERVER_LOG" | head -n 1)"
[ -n "$URL" ] || fail "no server URL in $SERVER_LOG after 45 s"
say "server: $URL"

# Readiness via the verified route /api/info (NOT /api/plugin: 2.4.1 answers
# /api/plugin with data: [] for config-declared plugins, and without a password
# every api call fails with 401). A printed URL is not readiness: poll a real
# authenticated route and check the reported runtime version.
STAGE="server-readiness"
READY=0
for _ in $(seq 1 90); do
  if "$OC" api get /api/info --server "$URL" >"$WORK/api-info.json" 2>"$WORK/api-info.err"; then
    READY=1
    break
  fi
  kill -0 "$SERVER_PID" 2>/dev/null || fail "opencode serve exited during readiness polling"
  sleep 0.5
done
[ "$READY" = "1" ] || fail "server never answered authenticated GET /api/info"
node --input-type=commonjs -e '
const fs = require("node:fs");
const [file] = process.argv.slice(1);
const info = JSON.parse(fs.readFileSync(file, "utf8"));
const version = typeof info.version === "string" ? info.version : "";
const major = /^([0-9]+)\./.exec(version);
if (major === null || major[1] !== "2") {
  console.error(
    "server reports version " + JSON.stringify(info.version) + ", expected an opencode v2 release (major 2)",
  );
  process.exit(1);
}
' "$WORK/api-info.json" || fail "server /api/info does not report an opencode v2 release"
say "OK: server ready, GET /api/info reports an opencode v2 release"

# Trigger the lazy location boot: plugins load as part of the first
# location-scoped request (proven: GET /api/location boots them, POST
# /api/session does not). /api/plugin is NOT used here: it answers data: []
# until the boot finishes, so it is no readiness or loading signal.
STAGE="location-boot"
"$OC" api get /api/location --server "$URL" --param "directory=$PROJECT" \
  >"$WORK/location.json" 2>"$WORK/location.err" ||
  fail "location boot (GET /api/location) failed"

# Wait for the probe to observe the tool id (plugins load after the routes).
STAGE="server-plugin-tool-id"
OBSERVED=0
for _ in $(seq 1 450); do
  if [ -f "$PROBE_LOG" ] && grep -q 'delegate_to_mistral_vibe' "$PROBE_LOG"; then
    OBSERVED=1
    break
  fi
  kill -0 "$SERVER_PID" 2>/dev/null || fail "opencode serve exited while waiting for the probe"
  sleep 0.1
done
[ "$OBSERVED" = "1" ] || fail "probe never observed delegate_to_mistral_vibe"

# Exactly one id, and it is the namespace-less one.
node --input-type=commonjs -e '
const fs = require("node:fs");
const [file] = process.argv.slice(1);
const snapshots = fs
  .readFileSync(file, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => { try { return JSON.parse(line); } catch { return null; } })
  .filter((entry) => entry && entry.ev === "tools" && Array.isArray(entry.ids));
if (snapshots.length === 0) {
  console.error("no tool-list snapshot recorded");
  process.exit(1);
}
const ids = snapshots[snapshots.length - 1].ids;
const delegates = ids.filter((id) => id.includes("delegate_to_mistral_vibe"));
if (delegates.length !== 1 || delegates[0] !== "delegate_to_mistral_vibe") {
  console.error("expected exactly [delegate_to_mistral_vibe], got " + JSON.stringify(delegates));
  process.exit(1);
}
const namespaced = ids.filter((id) => id !== "delegate_to_mistral_vibe" && id.endsWith("delegate_to_mistral_vibe"));
if (namespaced.length !== 0) {
  console.error("namespaced variant registered: " + JSON.stringify(namespaced));
  process.exit(1);
}
' "$PROBE_LOG" || fail "tool id check failed"
say "OK: ctx.tool.list() registers exactly delegate_to_mistral_vibe"

STAGE="plugin-list"
# plugin list must never show a namespaced id. "No plugins found" is accepted
# for project-config local dirs in 2.4.1 (it misreports them).
"$OC" plugin list --server "$URL" >"$WORK/plugin-list.txt" 2>"$WORK/plugin-list.err" ||
  fail "opencode plugin list failed"
if grep -q '_delegate_to_mistral_vibe' "$WORK/plugin-list.txt"; then
  fail "plugin list reports a namespaced tool id"
fi
if ! grep -q 'No plugins found' "$WORK/plugin-list.txt"; then
  grep -q "$PLUGIN_DIR" "$WORK/plugin-list.txt" || fail "plugin list does not mention $PLUGIN_DIR"
  say "OK: plugin list mentions the plugin directory"
else
  say "OK: plugin list reports no plugins (known 2.4.1 misreport for project configs)"
fi

STAGE="openapi"
# The verified v2 releases expose no tool route; the probe above is the proof
# of the id, so a route appearing here is a contract change worth failing on.
"$OC" api get /openapi.json --server "$URL" >"$OPENAPI_JSON" 2>"$WORK/openapi.err" ||
  fail "GET /openapi.json failed"
TOOL_ROUTES="$(grep -c '/api/tool' "$OPENAPI_JSON" || true)"
[ "$TOOL_ROUTES" = "0" ] || fail "unexpected /api/tool route count: $TOOL_ROUTES"
say "OK: /openapi.json exposes no /api/tool route"

# TUI entry, panel claim, /vibe-activity slash, ctrl+shift+v binding, RPC
# handshake + round-trip, snapshot + event replay and broken-TUI-entry
# isolation: proven by the existing integration suites against the same
# binary (they boot their own isolated servers under /tmp/opencode).
STAGE="tui-rpc-integration-tests"
say "running integration suites: loading-activity, rpc-serve-activity, serve-readiness"
# The suites manage their own isolated servers and passwords; strip this
# script's throwaway password vars so they cannot leak into the test env.
if ! (cd "$PLUGIN_DIR" && env -u OPENCODE_SERVER_PASSWORD -u OPENCODE_PASSWORD \
    OPENCODE_TEST_BIN="$OC" OPENCODE_TEST_GLOBAL_CONFIG="$GLOBAL_CONFIG" \
    ./node_modules/.bin/vitest run \
      tests/integration/loading-activity.test.ts \
      tests/integration/rpc-serve-activity.test.ts \
      tests/integration/serve-readiness.test.ts) >"$INTEGRATION_LOG" 2>&1; then
  fail "integration suites failed (full log kept in the diagnostic directory)"
fi
tail -n 25 "$INTEGRATION_LOG"
say "OK: TUI entry, panel, /vibe-activity, keybind, RPC round-trip, snapshot/replay, broken-TUI isolation"

STAGE="global-config-hash"
GLOBAL_AFTER="$(file_md5 "$GLOBAL_CONFIG")"
[ "$GLOBAL_AFTER" = "$GLOBAL_BEFORE" ] || fail "global config changed ($GLOBAL_BEFORE -> $GLOBAL_AFTER)"
say "OK: global config unchanged ($GLOBAL_AFTER)"

say "PASS: server + TUI plugin verified, tool id exact, no billable prompt sent"
