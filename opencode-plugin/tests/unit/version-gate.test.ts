/**
 * Version gate for the live suites (plan 20261206-opencode-v2-any).
 *
 * The plugin targets any OpenCode v2 runtime, so the gate is the major version,
 * not a release pin. Catches a regression back to an exact `2.4.1` comparison,
 * a lexicographic minor compare (`2.10.0 < 2.4.1`), a gate that accepts v1/v3
 * runtimes, and one that treats an unparsable `--version` output as v2.
 */

import { describe, expect, it } from "vitest";

import {
  majorVersion,
  opencodeMajorOf,
  SUPPORTED_MAJOR,
} from "../integration/helpers/live-harness.js";

describe("opencode version gate", () => {
  it("accepts every v2 release, including minors past the last verified one", () => {
    expect(SUPPORTED_MAJOR).toBe(2);
    for (const version of ["2.0.0", "2.4.1", "2.4.5", "2.10.0", "2.99.99"]) {
      expect(majorVersion(version)).toBe(2);
      expect(opencodeMajorOf(`opencode v${version}`)).toBe(2);
    }
  });

  it("reads the major of a pre-release or build-suffixed v2 release", () => {
    expect(majorVersion("2.5.0-beta.1")).toBe(2);
    expect(opencodeMajorOf("opencode v2.5.0-rc.2+build.7")).toBe(2);
    // A CRLF host prints a trailing carriage return through a pipe.
    expect(opencodeMajorOf("opencode v2.4.5\r")).toBe(2);
  });

  it("reports the major of a v1 or v3 runtime so the gate can reject it", () => {
    for (const output of ["opencode v1.9.9", "opencode v3.0.0"]) {
      expect(opencodeMajorOf(output)).not.toBe(SUPPORTED_MAJOR);
    }
    expect(majorVersion("1.9.9")).toBe(1);
    expect(majorVersion("3.0.0")).toBe(3);
  });

  it("returns null instead of a major for anything that is not X.Y.Z", () => {
    for (const output of [
      "",
      "opencode v2",
      "2.4.5",
      "opencode 2.4.5",
      "opencode v2.4",
      "v2.4.5",
    ]) {
      expect(opencodeMajorOf(output)).toBeNull();
    }
    for (const version of ["", "v2.4.5", "2", "2.4", "two.4.5"]) {
      expect(majorVersion(version)).toBeNull();
    }
  });
});
