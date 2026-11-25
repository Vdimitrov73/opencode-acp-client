/**
 * Test double for `ctx.rpc` (server side) and the client emit shape.
 *
 * It mirrors the 2.4.1 contract the plugin relies on: `register(definition,
 * handlers)` returns `{ dispose, events: { emit } }`, `emit` rejects unknown
 * event names, and a configured failure rejects (the host validates the payload
 * against the event schema and rejects on mismatch). No SDK runtime import.
 */

export interface EmittedEvent {
  readonly name: string;
  readonly data: Record<string, unknown>;
}

export interface FakeRpcRegistration {
  readonly events: {
    emit(name: string, data: Record<string, unknown>): Promise<void>;
  };
  dispose(): Promise<void>;
}

export interface FakeDefinition {
  readonly id: string;
  readonly methods: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, unknown>>;
}

export interface FakeRpcDomain {
  readonly registrations: number;
  readonly disposeCount: () => number;
  readonly lastDefinition: FakeDefinition | null;
  readonly lastHandlers: Readonly<Record<string, unknown>> | null;
  readonly emitted: readonly EmittedEvent[];
  /** Makes the next and later emits reject (host schema rejection shape). */
  failEmit(error: Error | null): void;
  register(
    definition: FakeDefinition,
    handlers: Readonly<Record<string, unknown>>,
  ): Promise<FakeRpcRegistration>;
}

export function createFakeRpcDomain(): FakeRpcDomain {
  let registrations = 0;
  let disposals = 0;
  let lastDefinition: FakeDefinition | null = null;
  let lastHandlers: Readonly<Record<string, unknown>> | null = null;
  let emitError: Error | null = null;
  const emitted: EmittedEvent[] = [];

  const registration: FakeRpcRegistration = {
    events: {
      async emit(name: string, data: Record<string, unknown>): Promise<void> {
        if (lastDefinition === null || !(name in lastDefinition.events)) {
          throw new Error(`Unknown RPC event: ${name}`);
        }
        if (emitError !== null) throw emitError;
        emitted.push({ name, data });
      },
    },
    async dispose(): Promise<void> {
      disposals += 1;
    },
  };

  return {
    get registrations(): number {
      return registrations;
    },
    disposeCount: (): number => disposals,
    get lastDefinition(): FakeDefinition | null {
      return lastDefinition;
    },
    get lastHandlers(): Readonly<Record<string, unknown>> | null {
      return lastHandlers;
    },
    get emitted(): readonly EmittedEvent[] {
      return emitted;
    },
    failEmit(error: Error | null): void {
      emitError = error;
    },
    async register(
      definition: FakeDefinition,
      handlers: Readonly<Record<string, unknown>>,
    ): Promise<FakeRpcRegistration> {
      registrations += 1;
      lastDefinition = definition;
      lastHandlers = handlers;
      return registration;
    },
  };
}
