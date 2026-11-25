/**
 * Wire-event factory for store/publisher/sanitize tests. Type-only imports, so
 * nothing is loaded from the facade at runtime.
 */

import type { ActivityEvent } from "opencode-acp-client/vibe";
import type { WireActivityEvent } from "../../src/activity/store.js";

export function wire<T extends ActivityEvent>(
  event: T,
  seq = 0,
  opencodeSessionID = "ses_test",
): T & { readonly seq: number; readonly opencodeSessionID: string } {
  return { ...event, seq, opencodeSessionID };
}

export function chunk(
  delta: string,
  seq = 0,
  invocationId = "inv_1",
): WireActivityEvent {
  return wire(
    { invocationId, at: 1, type: "assistant_chunk", delta },
    seq,
  );
}
