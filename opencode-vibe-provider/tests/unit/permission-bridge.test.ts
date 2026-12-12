import { describe, expect, it } from "vitest";
import { mapPermissionRequest } from "../../src/permission-bridge.js";

function request(over: {
  name?: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
}) {
  return {
    id: "req-1",
    sessionId: "sess-stub",
    dangerous: false,
    toolCall: {
      toolCallId: "tc-1",
      title: over.title ?? "title",
      kind: over.kind ?? "other",
      name: over.name ?? null,
      ...(over.rawInput === undefined ? {} : { rawInput: over.rawInput }),
    },
  } as never;
}

describe("mapPermissionRequest (F4)", () => {
  it("maps known tools by name with structured resources", () => {
    expect(
      mapPermissionRequest(
        request({ name: "bash", rawInput: { command: "npm test" } }),
      ),
    ).toEqual({ action: "shell", resources: ["npm test"] });
    expect(
      mapPermissionRequest(
        request({ name: "read_file", rawInput: { filePath: "/tmp/opencode/ws/a.txt" } }),
        "/tmp/opencode/ws",
      ),
    ).toEqual({ action: "read", resources: ["a.txt"] });
    expect(
      mapPermissionRequest(
        request({ name: "write_file", rawInput: { filePath: "C:\\ws\\b.txt" } }),
        "C:\\ws",
      ),
    ).toEqual({ action: "edit", resources: ["b.txt"] });
    expect(
      mapPermissionRequest(request({ name: "grep", rawInput: { pattern: "todo" } })),
    ).toEqual({ action: "grep", resources: ["todo"] });
    expect(
      mapPermissionRequest(request({ name: "web_fetch", rawInput: { url: "https://x.test" } })),
    ).toEqual({ action: "webfetch", resources: ["https://x.test"] });
  });

  it("refuses a known tool whose resource field is missing", () => {
    expect(mapPermissionRequest(request({ name: "bash", rawInput: {} }))).toBeNull();
    expect(mapPermissionRequest(request({ name: "bash", title: "Run it" }))).toBeNull();
    expect(
      mapPermissionRequest(request({ name: "read_file", rawInput: { filePath: 3 } })),
    ).toBeNull();
  });

  it("falls back to the kind table with the title for unknown tools", () => {
    expect(
      mapPermissionRequest(request({ kind: "execute", title: "make build" })),
    ).toEqual({ action: "shell", resources: ["make build"] });
    expect(mapPermissionRequest(request({ kind: "search" }))).toBeNull();
  });
});
