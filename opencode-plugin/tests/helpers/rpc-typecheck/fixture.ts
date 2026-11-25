/**
 * Typecheck-only fixture (never executed, never bundled).
 *
 * Proves the shared literal is accepted by BOTH entrypoint shapes at the same
 * time:
 * - the server entry (`ctx.rpc.register`) constrains the definition to
 *   `Rpc.PortableDefinition` from `@opencode/plugin`;
 * - the TUI entry (`ctx.client.rpc`) constrains it to `RpcApi` from
 *   `@opencode/client/promise/api`.
 *
 * tests/unit/rpc.test.ts runs `tsc --noEmit` over this project.
 */

import type { RpcApi } from "@opencode/client/promise/api";
import type { Rpc } from "@opencode/plugin";
import type { WireActivityEvent } from "../../../src/activity/store.js";
import { VIBE_ACTIVITY_RPC } from "../../../src/rpc.js";

declare const serverRegister: <const D extends Rpc.PortableDefinition>(
  definition: D,
) => Promise<unknown>;
declare const tuiRpc: RpcApi;
declare const emitActivity: (
  name: "activity",
  data: Readonly<Record<string, unknown>>,
) => Promise<void>;
declare const wireEvent: WireActivityEvent;

serverRegister(VIBE_ACTIVITY_RPC);
tuiRpc(VIBE_ACTIVITY_RPC);
// The publisher's emit boundary: registration.events.emit("activity", event).
emitActivity("activity", wireEvent);
