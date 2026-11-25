/**
 * Mocked TUI Context for the panel unit tests (plan 20261125-vibe-live-activity
 * w6). It mirrors only the 2.4.1 surface this plugin uses, records call order
 * (to prove subscribe-before-replay and close-without-cancel) and lets a test
 * drive the `activity` handler and keymap commands directly.
 */

import { vi } from "vitest";

import type { ActivityEvent, InvocationSnapshot, InvocationSummary } from "../../src/tui/types.js";
import type { TuiContext } from "../../src/tui/context.js";

export interface RouteLike {
  readonly type: "home" | "session";
  readonly sessionID?: string;
}

export interface KeymapActiveLike {
  readonly key: string;
  readonly title?: string;
  readonly continues: boolean;
}

export interface TuiFixtureOptions {
  readonly route?: RouteLike;
  readonly summaries?: readonly InvocationSummary[];
  readonly snapshots?: Readonly<Record<string, InvocationSnapshot>>;
  readonly eventsAfter?: Readonly<Record<string, readonly ActivityEvent[]>>;
  readonly active?: readonly KeymapActiveLike[];
  readonly autoOpenResult?: boolean;
  readonly throwSlot?: boolean;
  readonly keybind?: string;
}

export interface SlotClaimLike {
  readonly append?: string;
  readonly render: (input: unknown) => unknown;
}

export interface TuiFixture {
  readonly context: TuiContext;
  readonly calls: string[];
  readonly slotClaims: SlotClaimLike[];
  readonly layers: unknown[];
  readonly panel: {
    open: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    current: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  };
  readonly keymap: {
    layer: ReturnType<typeof vi.fn>;
    dispatch: ReturnType<typeof vi.fn>;
    active: ReturnType<typeof vi.fn>;
    commands: ReturnType<typeof vi.fn>;
    shortcuts: ReturnType<typeof vi.fn>;
  };
  readonly toast: ReturnType<typeof vi.fn>;
  emit(data: unknown): void;
  setRoute(route: RouteLike): void;
  unsubscribed(): number;
  slotDisposed(): number;
}

export function wireEvent(overrides: Partial<ActivityEvent> & { type: ActivityEvent["type"] }): ActivityEvent {
  return {
    invocationId: "inv-1",
    at: 1_000,
    opencodeSessionID: "ses-1",
    seq: 1,
    ...overrides,
  };
}

export function invocationSummary(
  overrides: Partial<InvocationSummary> & { invocationId: string },
): InvocationSummary {
  return {
    opencodeSessionID: "ses-1",
    status: "running",
    startedAt: 1_000,
    lastSeq: 0,
    closed: false,
    ...overrides,
  };
}

export function createTuiFixture(options: TuiFixtureOptions = {}): TuiFixture {
  let route: RouteLike = options.route ?? { type: "home" };
  let currentPanel: { name: string; sessionID: string } | undefined;
  let unsubscribes = 0;
  let slotDisposals = 0;
  const calls: string[] = [];
  const slotClaims: SlotClaimLike[] = [];
  const layers: unknown[] = [];
  const handlers = new Map<string, (data: unknown) => void>();

  const panel = {
    open: vi.fn((name: string) => {
      calls.push(`panel.open:${name}`);
      currentPanel = { name, sessionID: "ses-1" };
      return options.autoOpenResult ?? true;
    }),
    close: vi.fn(() => {
      calls.push("panel.close");
      currentPanel = undefined;
    }),
    current: vi.fn(() => currentPanel),
    focus: vi.fn(() => {
      calls.push("panel.focus");
    }),
  };

  const keymap = {
    layer: vi.fn((factory: () => unknown) => {
      layers.push(factory());
    }),
    dispatch: vi.fn(),
    active: vi.fn(() => options.active ?? []),
    commands: vi.fn(() => []),
    shortcuts: vi.fn(() => []),
  };

  const toast = vi.fn();

  const raw = {
    options: options.keybind === undefined ? {} : { keybind: options.keybind },
    location: { directory: "/tmp/project" },
    app: { version: "2.4.1", channel: "stable" },
    renderer: { height: 30, width: 120 },
    client: {
      rpc: vi.fn(() => {
        calls.push("rpc");
        return {
          events: {
            on: vi.fn((name: string, handler: (data: unknown) => void) => {
              calls.push(`events.on:${name}`);
              handlers.set(name, handler);
              return () => {
                unsubscribes += 1;
                handlers.delete(name);
              };
            }),
          },
          listInvocations: vi.fn(async () => {
            calls.push("listInvocations");
            return { invocations: [...(options.summaries ?? [])] };
          }),
          getSnapshot: vi.fn(async (input: { invocationId: string }) => {
            calls.push(`getSnapshot:${input.invocationId}`);
            return options.snapshots?.[input.invocationId];
          }),
          getEventsAfter: vi.fn(async (input: { invocationId: string; afterSeq: number }) => {
            calls.push(`getEventsAfter:${input.invocationId}:${input.afterSeq}`);
            return { events: [...(options.eventsAfter?.[input.invocationId] ?? [])] };
          }),
        };
      }),
    },
    data: { on: vi.fn(() => () => undefined) },
    attention: { notify: vi.fn(async () => ({ ok: true, notification: false, sound: false })) },
    theme: {},
    themeMode: "dark" as const,
    markdown: { registerCodeBlockRenderer: vi.fn(() => () => undefined) },
    keymap,
    storage: {
      store: vi.fn(() => {
        throw new Error("storage.store must never be used by the activity panel");
      }),
      memory: vi.fn(() => [{}, () => undefined]),
    },
    ui: {
      dialog: {},
      toast: { show: toast },
      format: { path: (value: string) => value },
      router: {
        register: vi.fn(() => () => undefined),
        navigate: vi.fn(),
        current: vi.fn(() => route),
      },
      panel,
      tabs: {},
      model: {},
      slot: vi.fn((claim: SlotClaimLike) => {
        calls.push("slot");
        if (options.throwSlot === true) throw new Error("slot registration failed");
        slotClaims.push(claim);
        return () => {
          slotDisposals += 1;
        };
      }),
    },
  };

  return {
    context: raw as unknown as TuiContext,
    calls,
    slotClaims,
    layers,
    panel,
    keymap,
    toast,
    emit(data: unknown): void {
      handlers.get("activity")?.(data);
    },
    setRoute(next: RouteLike): void {
      route = next;
    },
    unsubscribed(): number {
      return unsubscribes;
    },
    slotDisposed(): number {
      return slotDisposals;
    },
  };
}

export interface CommandLike {
  readonly id?: string;
  readonly title?: string;
  readonly bind?: false | string;
  readonly palette?: true;
  readonly slash?: { readonly name: string; readonly aliases?: readonly string[] };
  readonly run: (input?: string) => void | false | Promise<void>;
}

export interface LayerLike {
  readonly mode?: string;
  readonly priority?: number;
  readonly enabled?: boolean | (() => boolean);
  readonly target?: () => unknown;
  readonly commands?: readonly CommandLike[];
}

export function layerCommand(layer: unknown, id: string): CommandLike {
  const commands = (layer as LayerLike).commands ?? [];
  const command = commands.find((entry) => entry.id === id);
  if (command === undefined) throw new Error(`command ${id} not registered`);
  return command;
}
