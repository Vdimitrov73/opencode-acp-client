/**
 * Persistent Vibe sessions keyed by OpenCode session ID (Tier 2).
 *
 * One facade agent + ACP session per OpenCode session, reused across turns:
 * the first turn seeds it with the full flattened conversation, later turns
 * deliver only undelivered user messages (tracked by count + per-message
 * hash), and Vibe's own native compaction works inside the session. Host
 * compaction is mirrored: when OpenCode's deterministic compaction hook
 * (src/compaction.ts) has answered, the next turn first asks Vibe to
 * `/compact` once per checkpoint, then delivers what the checkpoint
 * swallowed. Idle live sessions retire to a tombstone (Vibe session id +
 * delivery state) and resume via `session/load`; a failed resume re-seeds.
 *
 * Failure rule: a turn that throws after its prompt was sent poisons the
 * entry — the agent is disposed and the next turn re-seeds a fresh session
 * rather than risk replaying a prompt that may already have taken effect.
 * A refused `/compact` mirror costs only the mirror, never the turn.
 */

import { createHash } from "node:crypto";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  createVibeAgent,
  type PendingPermission,
  type SessionUpdateEvent,
  type VibeAgent,
  type VibeCoreOptions,
  type WorkspaceTrust,
} from "opencode-acp-client/vibe";
import type { LanguageModelV3Content, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import { textLines, type CompactMessage } from "./compaction.js";
import {
  createPermissionBridge,
  type PermissionAssertSource,
} from "./permission-bridge.js";
import { resolveInstructionSources } from "./instructions.js";
import { promptToTask, thinkingOptionId } from "./prompt.js";
import { TurnConverter } from "./stream.js";
import {
  advance,
  isFreeModel,
  NOTHING,
  round6,
  type Price,
  type Spend,
} from "./cost.js";
import { cleanTitle } from "./title.js";
import { EMPTY_USAGE, UsageTracker, type Counts } from "./usage.js";
import { readingFor } from "./cost.js";

const COMPACT_COMMAND = "/compact";
const CHECKPOINT_OPEN = "<conversation-checkpoint>";
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_ENTRIES = 50;

export type PermissionHandler = (
  request: PendingPermission,
) => Promise<{ readonly kind: "allow_once" } | { readonly kind: "deny" }>;

export interface SessionRunInput {
  readonly sessionID: string;
  readonly cwd: string;
  readonly modelId: string;
  readonly thinking?: string | null;
  readonly prompt: LanguageModelV3Prompt;
  readonly signal?: AbortSignal;
  readonly agentName?: string;
  /** Stream-part sink for streamed calls; absent for doGenerate. */
  readonly onPart?: (part: LanguageModelV3StreamPart) => void;
  /** Flattened-task cap for seed prompts (scaled by the language model). */
  readonly maxTaskChars?: number;
}

export interface SessionRunResult {
  readonly text: string;
  readonly content: readonly LanguageModelV3Content[];
  readonly stopReason: string;
  readonly usage: LanguageModelV3Usage;
}

export interface SessionRegistryDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly executablePath?: string;
  readonly agentArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly permission?: PermissionAssertSource;
  readonly trackAgent?: (agent: VibeAgent) => () => void;
  /**
   * A Vibe title arrived for a session whose current title this plugin owns.
   * The host wiring decides whether the host still carries that title and
   * adopts the new one; a user rename must win (callback clears the claim).
   */
  readonly onVibeTitle?: (sessionID: string, title: string) => Promise<void>;
  /** Mistral API price for a model id (R18 reconstruction), when published. */
  readonly getPrice?: (modelId: string) => Price | undefined;
  /** Session spend moved (USD, 6dp-rounded); fires only on movement. */
  readonly onCost?: (sessionID: string, usd: number) => void;
  /** Idle retirement in ms; 0 disables. Default 15 minutes. */
  readonly idleTimeoutMs?: number;
  readonly maxEntries?: number;
}

interface LiveEntry {
  readonly kind: "live";
  readonly sessionID: string;
  workspaceTrust?: WorkspaceTrust;
  agent: VibeAgent;
  untrack: (() => void) | null;
  vibeSessionId: string;
  cwd: string;
  modelId: string;
  thinking: string | null;
  deliveredHashes: string[];
  behind: string[];
  mirroredHash?: string;
  unplaced: boolean;
  /** A fresh Vibe session was just opened: this turn must seed it. */
  seedPending: boolean;
  tracker: UsageTracker;
  spend: Spend;
  idleTimer: ReturnType<typeof setTimeout> | null;
  bridge: { current: PermissionHandler | null };
  onEvent: { current: ((event: SessionUpdateEvent) => void) | null };
}

interface RetiredEntry {
  readonly kind: "retired";
  vibeSessionId: string;
  workspaceTrust?: WorkspaceTrust;
  cwd: string;
  modelId: string;
  thinking: string | null;
  deliveredHashes: string[];
  behind: string[];
  mirroredHash?: string;
  unplaced?: boolean;
  baseline?: Counts;
  spend?: Spend;
}

type Entry = LiveEntry | RetiredEntry;

export interface DeliveryPlan {
  readonly seed: boolean;
  readonly restart: boolean;
  readonly texts: readonly string[];
  /** Hash of the host checkpoint to mirror with /compact, when not yet done. */
  readonly mirrorHash?: string;
  readonly newDeliveredHashes: readonly string[];
}

export interface DeliveryState {
  readonly deliveredHashes: readonly string[];
  readonly behind: readonly string[];
  readonly mirroredHash?: string;
  readonly unplaced?: boolean;
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Normalized rendered text of one user message (delivery-lineage key input). */
export function userTextOf(content: unknown): string {
  return textLines(content)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function extractUserTexts(prompt: LanguageModelV3Prompt): string[] {
  const texts: string[] = [];
  for (const message of prompt) {
    if (message.role !== "user") continue;
    const text = userTextOf(message.content);
    if (text.length > 0) texts.push(text);
  }
  return texts;
}

/**
 * Decides what a turn delivers, purely from delivery state and the request's
 * user texts: seed on first contact or divergence, incremental otherwise,
 * checkpoint catch-up (behind + post-checkpoint) with a one-time mirror.
 */
export function planDelivery(state: DeliveryState, userTexts: readonly string[]): DeliveryPlan {
  const hashes = userTexts.map(hashText);
  if (state.unplaced === true) {
    return { seed: true, restart: true, texts: [], newDeliveredHashes: hashes };
  }
  const first = userTexts[0];
  if (first !== undefined && first.startsWith(CHECKPOINT_OPEN)) {
    const checkpointHash = hashes[0] as string;
    return {
      seed: false,
      restart: false,
      texts: [...state.behind, ...userTexts.slice(1)],
      ...(state.mirroredHash === checkpointHash ? {} : { mirrorHash: checkpointHash }),
      newDeliveredHashes: hashes,
    };
  }
  const delivered = state.deliveredHashes;
  let divergentAt = 0;
  while (
    divergentAt < delivered.length &&
    divergentAt < hashes.length &&
    delivered[divergentAt] === hashes[divergentAt]
  ) {
    divergentAt += 1;
  }
  if (divergentAt < delivered.length) {
    // History was edited/branched under us: the Vibe session's lineage no
    // longer matches; restart it seeded from the current request.
    return { seed: true, restart: true, texts: [], newDeliveredHashes: hashes };
  }
  if (delivered.length === 0) {
    return { seed: true, restart: false, texts: [], newDeliveredHashes: hashes };
  }
  return {
    seed: false,
    restart: false,
    texts: [...state.behind, ...userTexts.slice(divergentAt)],
    newDeliveredHashes: hashes,
  };
}

export class SessionRegistry {
  private readonly deps: SessionRegistryDeps;
  private readonly entries = new Map<string, Entry>();
  private readonly locks = new Map<string, Promise<void>>();
  /** Latest cleaned Vibe title per OpenCode session (session_info_update). */
  private readonly titles = new Map<string, string>();
  /** Last title this plugin owns per session (hook-claimed or adopted). */
  private readonly claimedTitles = new Map<string, string>();
  private disposed = false;

  constructor(deps: SessionRegistryDeps = {}) {
    this.deps = deps;
  }

  /** Serialized per OpenCode session; different sessions run in parallel. */
  run(input: SessionRunInput): Promise<SessionRunResult> {
    const previous = this.locks.get(input.sessionID) ?? Promise.resolve();
    const next = previous.then(
      () => this.turn(input),
      () => this.turn(input),
    );
    this.locks.set(
      input.sessionID,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /**
   * Records what a host compaction covered (called from the compaction
   * hook): delivered-prefix user messages the checkpoint swallowed, to be
   * delivered ahead of the next turn. Unplaceable checkpoints force a
   * re-seed on the next turn instead of guessing.
   */
  observeCompaction(sessionID: string, messages: readonly CompactMessage[]): void {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    const userTexts = messages
      .filter((message) => message.role === "user")
      .map((message) => userTextOf(message.content))
      .filter((text) => text.length > 0);
    const hashes = userTexts.map(hashText);
    const delivered = entry.deliveredHashes;
    const extendsDelivered =
      delivered.length <= hashes.length &&
      delivered.every((hash, index) => hash === hashes[index]);
    if (!extendsDelivered) {
      entry.behind = [];
      entry.unplaced = true;
      return;
    }
    entry.behind = userTexts.slice(delivered.length);
    entry.unplaced = false;
  }

  /** Latest Vibe-provided title for a session, when one has arrived. */
  titleFor(sessionID: string): string | undefined {
    return this.titles.get(sessionID);
  }

  /** Records that the title hook answered with `title` for this session. */
  claimTitle(sessionID: string, title: string): void {
    this.claimedTitles.set(sessionID, title);
  }

  /** True when `title` is the last title this plugin claimed or adopted. */
  ownsTitle(sessionID: string, title: string): boolean {
    return this.claimedTitles.get(sessionID) === title;
  }

  /** Marks `title` as plugin-owned after the host adopted it. */
  adoptTitle(sessionID: string, title: string): void {
    this.claimedTitles.set(sessionID, title);
  }

  /** Drops ownership (the user renamed the session; their title wins). */
  clearClaimedTitle(sessionID: string): void {
    this.claimedTitles.delete(sessionID);
  }

  /** Accumulated spend for a session (USD), when anything was measured. */
  costFor(sessionID: string): number | undefined {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return undefined;
    const spend = entry.spend;
    if (spend === undefined) return undefined;
    if (isFreeModel(entry.modelId) && entry.modelId.length > 0) return 0;
    return spend.usd > 0 || spend.reading > 0 ? round6(spend.usd) : undefined;
  }

  private bill(entry: LiveEntry, event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "usage_update") return;
    if (entry.modelId.length === 0) return;
    const before = round6(entry.spend.usd);
    if (isFreeModel(entry.modelId)) {
      entry.spend = { usd: 0, reading: 0 };
    } else {
      const reading = readingFor(update, entry.modelId, this.deps.getPrice?.(entry.modelId));
      entry.spend = advance(entry.spend, reading);
    }
    const after = round6(entry.spend.usd);
    if (after !== before) {
      try {
        this.deps.onCost?.(entry.sessionID, after);
      } catch {
        // Reporting never breaks billing.
      }
    }
  }

  private observeTitleEvent(sessionID: string, event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "session_info_update") return;
    const raw = update["title"];
    if (typeof raw !== "string") return;
    const title = cleanTitle(raw);
    if (title === null) return;
    this.titles.set(sessionID, title);
    if (this.claimedTitles.has(sessionID)) {
      void this.deps.onVibeTitle?.(sessionID, title)?.catch(() => undefined);
    }
  }

  async disposeSession(sessionID: string): Promise<void> {
    const entry = this.entries.get(sessionID);
    this.titles.delete(sessionID);
    this.claimedTitles.delete(sessionID);
    if (entry === undefined) return;
    this.entries.delete(sessionID);
    if (entry.kind === "live") await this.disposeLive(entry);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.titles.clear();
    this.claimedTitles.clear();
    await Promise.allSettled(
      entries.map((entry) => (entry.kind === "live" ? this.disposeLive(entry) : Promise.resolve())),
    );
  }

  private async turn(input: SessionRunInput): Promise<SessionRunResult> {
    if (this.disposed) {
      throw new Error("vibe-agent: the session registry is disposed");
    }
    const userTexts = extractUserTexts(input.prompt);
    let entry = this.entries.get(input.sessionID);
    const plan = planDelivery(
      entry === undefined
        ? { deliveredHashes: [], behind: [] }
        : {
            deliveredHashes: entry.deliveredHashes,
            behind: entry.behind,
            ...(entry.mirroredHash === undefined ? {} : { mirroredHash: entry.mirroredHash }),
            unplaced: entry.unplaced ?? false,
          },
      userTexts,
    );

    if (entry?.kind === "live" && plan.restart) {
      await this.disposeLive(entry);
      this.entries.delete(input.sessionID);
      entry = undefined;
    }
    if (entry?.kind !== "live") {
      entry = await this.openEntry(input, entry, plan);
    }
    const live = entry as LiveEntry;

    // Model / thinking pinning: a fresh child always writes both (its
    // modelId/thinking start empty, and Vibe persists both in shared user
    // config, so an unwritten value could be another session's pick);
    // later turns repeat the write only when the value changed. The
    // thinking write resolves its option id by ACP category and is NOT
    // swallowed: the facade confirms the returned snapshot, and a level
    // Vibe does not hold refuses the turn before any prompt is sent rather
    // than silently running at a different effort.
    if (live.modelId !== input.modelId) {
      await live.agent.setModel(input.modelId);
      live.modelId = input.modelId;
      live.thinking = null;
    }
    if (input.thinking !== undefined && input.thinking !== null && live.thinking !== input.thinking) {
      await live.agent.setConfigOption(
        thinkingOptionId(live.agent.session.active?.configOptions),
        input.thinking,
      );
      live.thinking = input.thinking;
    }

    const seedNow = live.seedPending;
    if (!seedNow && !plan.seed && plan.mirrorHash !== undefined) {
      await this.mirror(live, input.signal);
      live.mirroredHash = plan.mirrorHash;
    }

    const task =
      seedNow || plan.seed
        ? promptToTask(
            input.prompt,
            input.maxTaskChars,
            resolveInstructionSources(input.cwd, live.workspaceTrust),
          )
        : plan.texts.join("\n\n");
    if (!seedNow && !plan.seed && task.trim().length === 0) {
      live.deliveredHashes = [...plan.newDeliveredHashes];
      live.behind = [];
      this.touch(live, input.sessionID);
      return { text: "", content: [], stopReason: "end_turn", usage: EMPTY_USAGE };
    }

    const converter = new TurnConverter();
    live.bridge.current =
      this.deps.permission === undefined
        ? null
        : createPermissionBridge({
            assert: (assertInput) =>
              this.deps.permission?.permission.assert(assertInput) ??
              Promise.reject(new Error("permission surface unavailable")),
            context: {
              sessionID: input.sessionID,
              ...(input.agentName === undefined ? {} : { agent: input.agentName }),
            },
            signal: input.signal ?? new AbortController().signal,
          });
    live.onEvent.current = (event) => {
      live.tracker.observe(event);
      for (const part of converter.handle(event)) input.onPart?.(part);
    };
    try {
      live.tracker.beginTurn();
      const result = await live.agent.runTask(task, {
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      for (const part of converter.finishParts()) input.onPart?.(part);
      const usage = live.tracker.settle(result.usage);
      live.deliveredHashes = [...plan.newDeliveredHashes];
      live.behind = [];
      live.unplaced = false;
      live.seedPending = false;
      this.touch(live, input.sessionID);
      return {
        text: converter.text,
        content: converter.content,
        stopReason: result.stopReason,
        usage,
      };
    } catch (error) {
      // The prompt may already have taken effect; never replay it into a
      // session whose delivery state is uncertain.
      await this.poison(input.sessionID, live);
      throw error;
    } finally {
      live.bridge.current = null;
      live.onEvent.current = null;
    }
  }

  private async openEntry(
    input: SessionRunInput,
    existing: Entry | undefined,
    plan: DeliveryPlan,
  ): Promise<LiveEntry> {
    const createAgent = this.deps.createAgent ?? createVibeAgent;
    const entry: LiveEntry = {
      kind: "live",
      sessionID: input.sessionID,
      ...(existing?.workspaceTrust === undefined
        ? {}
        : { workspaceTrust: existing.workspaceTrust }),
      agent: null as unknown as VibeAgent,
      untrack: null,
      vibeSessionId: "",
      cwd: input.cwd,
      modelId: "",
      thinking: null,
      deliveredHashes: existing?.deliveredHashes ?? [],
      behind: existing?.behind ?? [],
      ...(existing?.mirroredHash === undefined ? {} : { mirroredHash: existing.mirroredHash }),
      unplaced: false,
      seedPending: false,
      tracker: new UsageTracker(
        existing?.kind === "retired" ? existing.baseline : undefined,
      ),
      spend: existing?.kind === "retired" && existing.spend !== undefined ? existing.spend : { ...NOTHING },
      idleTimer: null,
      bridge: { current: null },
      onEvent: { current: null },
    };
    const agent = await createAgent({
      projectDir: input.cwd,
      // No client fs/terminal in plugin mode (see language-model.ts).
      handlers: { fs: false, terminal: false },
      permissionHandler: (request) =>
        entry.bridge.current?.(request) ?? Promise.resolve({ kind: "deny" as const }),
      onEvent: (event) => {
        this.bill(entry, event);
        this.observeTitleEvent(entry.sessionID, event);
        if (entry.onEvent.current === null) {
          // Idle update (e.g. a late usage snapshot): only the baseline moves.
          entry.tracker.observe(event);
        } else {
          entry.onEvent.current(event);
        }
      },
      ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
      ...(this.deps.executablePath === undefined ? {} : { executablePath: this.deps.executablePath }),
      ...(this.deps.agentArgs === undefined ? {} : { args: [...this.deps.agentArgs] }),
    });
    entry.agent = agent;
    entry.untrack = this.deps.trackAgent?.(agent) ?? null;
    this.entries.set(input.sessionID, entry);

    const retired = existing?.kind === "retired" ? existing : null;
    let opened = false;
    if (retired !== null && !plan.seed && !plan.restart && retired.vibeSessionId.length > 0) {
      try {
        const loaded = await agent.session.load(retired.vibeSessionId);
        entry.vibeSessionId = loaded.sessionId;
        entry.workspaceTrust = loaded.workspaceTrust;
        // A reopened session's counters replay through the wrapper above
        // and refill the baseline; the retired value is the starting point.
        entry.deliveredHashes = [...retired.deliveredHashes];
        entry.behind = [...retired.behind];
        opened = true;
      } catch {
        // Reopen failed (retired too long, session gone): fall through to a
        // seeded fresh session below; delivery state resets via the plan.
      }
    }
    if (!opened) {
      const created = await agent.createSession();
      entry.vibeSessionId = created.sessionId;
      entry.workspaceTrust = created.workspaceTrust;
      // A fresh session needs a seed this turn, even if the plan expected
      // incremental delivery onto a resumed session (load failed above).
      entry.deliveredHashes = [];
      entry.behind = [];
      entry.mirroredHash = undefined;
      entry.seedPending = true;
      // A fresh session's cumulative counters start at the known zero.
      entry.tracker = new UsageTracker({ input: 0, cached: 0, output: 0 });
    }
    entry.modelId = "";
    entry.thinking = null;
    return entry;
  }

  /** Asks Vibe to compact its session to mirror a host checkpoint. */
  private async mirror(live: LiveEntry, signal: AbortSignal | undefined): Promise<void> {
    try {
      await live.agent.runTask(COMPACT_COMMAND, {
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      // A refused mirror costs the mirror, not the turn.
    }
  }

  private touch(entry: LiveEntry, sessionID: string): void {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    const timeoutMs = this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    entry.idleTimer = null;
    if (!(timeoutMs > 0) || this.disposed) return;
    entry.idleTimer = setTimeout(() => {
      void this.retire(sessionID);
    }, timeoutMs);
    entry.idleTimer.unref?.();
    this.evictOverflow();
  }

  private async retire(sessionID: string): Promise<void> {
    const entry = this.entries.get(sessionID);
    if (entry?.kind !== "live") return;
    this.entries.set(sessionID, {
      kind: "retired",
      vibeSessionId: entry.vibeSessionId,
      ...(entry.workspaceTrust === undefined ? {} : { workspaceTrust: entry.workspaceTrust }),
      cwd: entry.cwd,
      modelId: entry.modelId,
      thinking: entry.thinking,
      deliveredHashes: entry.deliveredHashes,
      behind: entry.behind,
      ...(entry.mirroredHash === undefined ? {} : { mirroredHash: entry.mirroredHash }),
      ...(entry.unplaced ? { unplaced: true } : {}),
      ...(entry.tracker.currentBaseline === undefined
        ? {}
        : { baseline: entry.tracker.currentBaseline }),
      spend: entry.spend,
    });
    await this.disposeLive(entry);
  }

  private evictOverflow(): void {
    const max = this.deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (this.entries.size <= max) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= max) break;
      if (entry.kind === "retired") this.entries.delete(id);
    }
  }

  private async poison(sessionID: string, entry: LiveEntry): Promise<void> {
    if (this.entries.get(sessionID) === entry) this.entries.delete(sessionID);
    await this.disposeLive(entry);
  }

  private async disposeLive(entry: LiveEntry): Promise<void> {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.bridge.current = null;
    entry.onEvent.current = null;
    try {
      await entry.agent.dispose();
    } catch {
      // Bounded facade teardown; nothing else can be done here.
    }
    entry.untrack?.();
  }
}
