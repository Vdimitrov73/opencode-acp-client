/**
 * Bridge interpreter resolution (N5): PATH hit, known-location fallback
 * for GUI-like restricted PATHs, win32 `.exe` handling, override
 * validation (valid, bare-name, and invalid-without-fallthrough), and
 * the missing-everywhere path (which must stay missing even though
 * `process.execPath` exists - it is never a fallback).
 */

import { describe, expect, it } from "vitest";
import type { DiscoveryProbe } from "opencode-acp-client/vibe";
import {
  BRIDGE_BINARY_ENV,
  resolveBridgeBinary,
} from "../../src/bridge-binary.js";

function probeFor(usable: ReadonlySet<string>) {
  return async (candidate: string): Promise<DiscoveryProbe> => {
    const executable = usable.has(candidate);
    return { path: candidate, exists: executable, executable };
  };
}

describe("resolveBridgeBinary (N5)", () => {
  it("finds node on PATH and returns an absolute path", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "linux",
      env: { PATH: "/usr/bin" },
      knownLocations: [],
      probe: probeFor(new Set(["/usr/bin/node"])),
    });
    expect(resolution).toEqual({ ok: true, binary: "/usr/bin/node", source: "path" });
  });

  it("falls back to known locations when PATH is restricted (GUI-like host)", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "darwin",
      env: { PATH: "/usr/bin/empty" },
      knownLocations: ["/opt/homebrew/bin"],
      probe: probeFor(new Set(["/opt/homebrew/bin/node"])),
    });
    expect(resolution).toEqual({
      ok: true,
      binary: "/opt/homebrew/bin/node",
      source: "known-location",
    });
  });

  it("finds node.exe on win32 PATH entries", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "win32",
      env: { PATH: "C:\\Tools;D:\\other" },
      knownLocations: [],
      probe: probeFor(new Set(["C:\\Tools\\node.exe"])),
    });
    expect(resolution).toEqual({ ok: true, binary: "C:\\Tools\\node.exe", source: "path" });
  });

  it("honors a valid absolute override even with an empty PATH", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "linux",
      env: { PATH: "", [BRIDGE_BINARY_ENV]: "/opt/custom/my-node" },
      knownLocations: [],
      probe: probeFor(new Set(["/opt/custom/my-node"])),
    });
    expect(resolution).toEqual({ ok: true, binary: "/opt/custom/my-node", source: "override" });
  });

  it("resolves a bare-name override through PATH", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "linux",
      env: { PATH: "/usr/local/bin", [BRIDGE_BINARY_ENV]: "node" },
      knownLocations: [],
      probe: probeFor(new Set(["/usr/local/bin/node"])),
    });
    expect(resolution).toEqual({ ok: true, binary: "/usr/local/bin/node", source: "override" });
  });

  it("rejects an invalid override without falling through to PATH", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "linux",
      env: { PATH: "/usr/bin", [BRIDGE_BINARY_ENV]: "/missing/node" },
      knownLocations: ["/opt/homebrew/bin"],
      probe: probeFor(new Set(["/usr/bin/node", "/opt/homebrew/bin/node"])),
    });
    expect(resolution.ok).toBe(false);
    if (!resolution.ok) {
      expect(resolution.reason).toBe("override-invalid");
      expect(resolution.detail).toContain("/missing/node");
      expect(resolution.detail).toContain("host-tools bridge is disabled");
    }
  });

  it("reports not-found when node is nowhere (execPath is never consulted)", async () => {
    const resolution = await resolveBridgeBinary({
      platform: "linux",
      env: { PATH: "/nothing-here" },
      knownLocations: [],
      probe: probeFor(new Set()),
    });
    expect(resolution.ok).toBe(false);
    if (!resolution.ok) {
      expect(resolution.reason).toBe("not-found");
      expect(resolution.detail).toContain("host-tools bridge is disabled");
      expect(resolution.detail).toContain(BRIDGE_BINARY_ENV);
    }
  });
});
