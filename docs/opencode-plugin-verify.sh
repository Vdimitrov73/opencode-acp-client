#!/usr/bin/env bash
#
# Headless verification of the OpenCode plugin load (delegate_to_mistral_vibe).
#
# What it proves, without sending a model prompt and without touching your
# global OpenCode config:
#   1. OpenCode v2.4.1 parses a project-local "plugins" entry pointing at
#      opencode-plugin/ and serves its API for that project;
#   2. a probe plugin's ctx.tool.list() contains exactly one tool id,
#      delegate_to_mistral_vibe, and no namespaced variant of it;
#   3. /openapi.json exposes no /api/tool route (2.4.1 has none, so the probe
#      is the only truthful proof of the id);
#   4. opencode plugin list never reports a namespaced id (it may report
#      "No plugins found" for project-config local dirs in 2.4.1 even when the
#      plugin is loaded, so that output is not treated as a failure);
#   5. the real global config file hash is unchanged before and after.
#
# Everything runs in a throwaway project under /tmp/opencode with full env
# isolation (OPENCODE_CONFIG_DIR, OPENCODE_DB, XDG_*). No `opencode run`, no
# model prompt, no `plugin add/remove`. `opencode --standalone` is avoided: in
# 2.4.1 it SIGTERMs its private server about 0.1 s after listen, before plugins
# load. A long-lived `opencode serve --port N --hostname 127.0.0.1` plus
# `opencode api get ... --server` is used instead.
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
SERVER_PID=""
PORT=$((47000 + ($$ % 2000)))

say() {
  printf '%s\n' "$*"
}

fail() {
  echo "FAIL: $*" >&2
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
  rm -rf "$WORK"
}
trap cleanup EXIT

file_md5() {
  if [ -f "$1" ]; then
    md5sum "$1" | cut -d' ' -f1
  else
    echo "absent"
  fi
}

# Preconditions: built plugin, root dist facade available to the plugin.
[ -f "$PLUGIN_DIR/package.json" ] || fail "missing $PLUGIN_DIR/package.json"
[ -f "$PLUGIN_DIR/dist/index.js" ] || fail "missing $PLUGIN_DIR/dist/index.js (run npm run build in opencode-plugin)"
[ -d "$PLUGIN_DIR/node_modules/opencode-acp-client/dist/vibe" ] ||
  fail "plugin cannot resolve opencode-acp-client/vibe (run npm ci in opencode-plugin)"

GLOBAL_BEFORE="$(file_md5 "$GLOBAL_CONFIG")"
say "global config: $GLOBAL_CONFIG ($GLOBAL_BEFORE)"

# Throwaway project with a project-local plugins entry.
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
export PROBE_LOG
export PATH="$(dirname "$OC"):$PATH"

# Every opencode CLI call runs with the throwaway project as cwd: project
# resolution is cwd-based, and running from elsewhere resolves another project
# (or a server connection) instead of this one.
cd "$PROJECT"

VERSION="$("$OC" --version | tr -d '\r')"
say "opencode: $VERSION ($OC)"
[ "$VERSION" = "opencode v2.4.1" ] || fail "supported version is opencode v2.4.1, found '$VERSION'"

# The project config is parsed and the exact entry survives. `--standalone`
# keeps this off the shared background service port.
"$OC" debug config --standalone >"$WORK/debug-config.json" 2>"$WORK/debug-config.err" ||
  fail "opencode debug config failed: $(tail -n 3 "$WORK/debug-config.err")"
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
"$OC" serve --port "$PORT" --hostname 127.0.0.1 >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 450); do
  grep -Eq 'http://127\.0\.0\.1:[0-9]+' "$SERVER_LOG" && break
  kill -0 "$SERVER_PID" 2>/dev/null || fail "opencode serve exited early: $(tail -n 5 "$SERVER_LOG")"
  sleep 0.1
done
URL="$(grep -Eo 'http://127\.0\.0\.1:[0-9]+' "$SERVER_LOG" | head -n 1)"
[ -n "$URL" ] || fail "no server URL in $SERVER_LOG after 45 s"
say "server: $URL"

# A printed URL is not readiness: poll a real route. /mnt/c watchers can add
# several seconds before the location services answer.
READY=0
for _ in $(seq 1 90); do
  if "$OC" api get /api/plugin --server "$URL" >"$WORK/plugin-state.json" 2>"$WORK/plugin-state.err"; then
    READY=1
    break
  fi
  sleep 0.5
done
[ "$READY" = "1" ] || fail "server never answered /api/plugin: $(tail -n 3 "$WORK/plugin-state.err")"
node --input-type=commonjs -e '
const fs = require("node:fs");
const [file, project] = process.argv.slice(1);
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const dir = state && state.location && state.location.directory;
if (dir !== project) {
  console.error("server project directory is " + dir + ", expected " + project);
  process.exit(1);
}
' "$WORK/plugin-state.json" "$PROJECT" || fail "server is not serving the throwaway project"
say "OK: server answers /api/plugin for the throwaway project"

# Wait for the probe to observe the tool id (plugins load after the routes).
OBSERVED=0
for _ in $(seq 1 450); do
  if [ -f "$PROBE_LOG" ] && grep -q 'delegate_to_mistral_vibe' "$PROBE_LOG"; then
    OBSERVED=1
    break
  fi
  sleep 0.1
done
[ "$OBSERVED" = "1" ] || fail "probe never observed delegate_to_mistral_vibe: $(tail -n 10 "$SERVER_LOG")"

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

# plugin list must never show a namespaced id. "No plugins found" is accepted
# for project-config local dirs in 2.4.1 (it misreports them).
"$OC" plugin list --server "$URL" >"$WORK/plugin-list.txt" 2>"$WORK/plugin-list.err" ||
  fail "opencode plugin list failed: $(tail -n 3 "$WORK/plugin-list.err")"
if grep -q '_delegate_to_mistral_vibe' "$WORK/plugin-list.txt"; then
  fail "plugin list reports a namespaced tool id"
fi
if ! grep -q 'No plugins found' "$WORK/plugin-list.txt"; then
  grep -q "$PLUGIN_DIR" "$WORK/plugin-list.txt" || fail "plugin list does not mention $PLUGIN_DIR"
  say "OK: plugin list mentions the plugin directory"
else
  say "OK: plugin list reports no plugins (known 2.4.1 misreport for project configs)"
fi

# No tool route exists in 2.4.1; the probe above is the proof of the id.
"$OC" api get /openapi.json --server "$URL" >"$OPENAPI_JSON" 2>"$WORK/openapi.err" ||
  fail "GET /openapi.json failed: $(tail -n 3 "$WORK/openapi.err")"
TOOL_ROUTES="$(grep -c '/api/tool' "$OPENAPI_JSON" || true)"
[ "$TOOL_ROUTES" = "0" ] || fail "unexpected /api/tool route count: $TOOL_ROUTES"
say "OK: /openapi.json exposes no /api/tool route"

GLOBAL_AFTER="$(file_md5 "$GLOBAL_CONFIG")"
[ "$GLOBAL_AFTER" = "$GLOBAL_BEFORE" ] || fail "global config changed ($GLOBAL_BEFORE -> $GLOBAL_AFTER)"
say "OK: global config unchanged ($GLOBAL_AFTER)"

say "PASS: plugin loaded, tool id exact, no billable prompt sent"
