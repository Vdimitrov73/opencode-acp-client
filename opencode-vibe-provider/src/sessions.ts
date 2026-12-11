/**
 * Persistent Vibe sessions keyed by OpenCode session ID (Tier 2 + Phase 2
 * durability, R11+R13).
 *
 * One facade agent + ACP session per OpenCode session, reused across turns:
 * the first turn seeds it with the full flattened conversation, later turns
 * deliver only undelivered user messages. Delivery lineage is a per-message
 * canonical prompt fingerprint (rendered text + ordered image identities),
 * persisted in versioned session rows (store.ts) alongside the Vibe session
 * id, journal count, usage baseline and spend - ids, counts, hashes and
 * image references only, never message text. Image payloads live in a
 * content-addressed attachment store (attachments.ts); a prompt is never
 * replayed without its original attachments.
 *
 * Failure rules (positive-only reconciliation):
 * - An inflight marker (delivery fingerprints, image refs, journal count
 *   before) is persisted BEFORE the prompt is dispatched; a persist
 *   failure refuses the turn with nothing sent.
 * - Acceptance (the first update that can only follow an accepted prompt)
 *   settles the marker on success. Pre-admission refusals (JSON-RPC
 *   -32600/-32601/-32602, the stale-turn message, allowance exhaustion)
 *   unmark: nothing ran, so the next turn redelivers.
 * - A stale-turn refusal (the reopened session still reports a turn
 *   running) cancels once and resends the identical prompt under bounded
 *   backoff, dropping the abandoned turn's updates meanwhile.
 * - Any other post-dispatch failure leaves the marker unverified: the
 *   child is retired and the next turn must prove delivery against a
 *   `session/load` replay (count + tail text) or the session refuses.
 *   Nothing is resent and no marker clears without that proof.
 *
 * Host compaction is mirrored as before: checkpoint scope is observed by
 * the compaction hook, the next turn asks Vibe to `/compact` once, then
 * delivers the swallowed messages ahead of the new ones.
 */

import type {
  LanguageModelV3Content,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import {
  createVibeAgent,
  type PendingPermission,
  type PromptBlock,
  type SessionUpdateEvent,
  type VibeAgent,
  type VibeCoreOptions,
  type WorkspaceTrust,
} from "opencode-acp-client/vibe";
import {
  AttachmentStore,
  MAX_ATTACHMENT_STORE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  type ImageRef,
} from "./attachments.js";
import {
  allowanceResetPassed,
  decideAllowance,
  translatedAllowanceError,
  type Balance,
} from "./billing.js";
import { textLines, type CompactMessage } from "./compaction.js";
import {
  advance,
  isFreeModel,
  NOTHING,
  round6,
  type Price,
  type Spend,
} from "./cost.js";
import { resolveInstructionSources } from "./instructions.js";
import type { NoticeLevel } from "./notify.js";
import { createPermissionBridge, type PermissionAssertSource } from "./permission-bridge.js";
import {
  extractUserMessages,
  fingerprintOf,
  promptToTask,
  thinkingOptionId,
  type ExtractedImage,
} from "./prompt.js";
import {
  MemorySessionStore,
  type InflightRecord,
  type SessionRow,
  type SessionStore,
} from "./store.js";
import { TurnConverter } from "./stream.js";
import { cleanTitle } from "./title.js";
import { EMPTY_USAGE, UsageTracker, type Counts } from "./usage.js";
import { readingFor } from "./cost.js";

const COMPACT_COMMAND = "/compact";
const CHECKPOINT_OPEN = "<conversation-checkpoint>";
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_ENTRIES = 50;
const RECOVERY_BACKOFF_MS = [250, 500, 1000, 2000, 4000] as const;
const PRE_ADMISSION_CODES = new Set([-32600, -32601, -32602]);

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
  /** Durable session rows; default is a volatile in-memory store. */
  readonly store?: SessionStore;
  /** Content-addressed image payloads; absent disables image forwarding. */
  readonly attachments?: AttachmentStore;
  /** Catalogue vision per model: false forbids image advertisement/sending. */
  readonly visionForModel?: (modelId: string) => boolean | undefined;
  /** Account readers for the billing gate (R12); absent disables the gate. */
  readonly readIdentity?: (agent: VibeAgent) => Promise<unknown>;
  readonly readAccount?: (agent: VibeAgent) => Promise<unknown>;
  /** Whether turns may draw on PAYG credit once the allowance is spent. */
  readonly allowPayg?: boolean;
  /** Diagnostics sink for billing notices (never carries account payloads). */
  readonly onNotice?: (level: NoticeLevel, message: string) => void;
  /**
   * ACP form elicitation handler (R14), wired only when the host form
   * surface is proven. Its presence advertises `elicitation.form`.
   */
  readonly elicitation?: (
    request: unknown,
    ctx: { readonly sessionID: string; readonly signal: AbortSignal },
  ) => Promise<unknown>;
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
  deliveredFingerprints: string[];
  deliveredImages: ImageRef[][];
  messages: number;
  behind: string[];
  mirroredHash?: string;
  unplaced: boolean;
  seedPending: boolean;
  tracker: UsageTracker;
  spend: Spend;
  inflight?: InflightRecord;
  stale: boolean;
  recovering: boolean;
  replayTexts: string[] | null;
  turnSignal?: AbortSignal;
  checkedModel?: string;
  balance?: Balance;
  spentNoticedFor?: string;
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
  deliveredFingerprints: string[];
  deliveredImages: ImageRef[][];
  messages: number;
  behind: string[];
  mirroredHash?: string;
  unplaced?: boolean;
  baseline?: Counts;
  spend?: Spend;
  inflight?: InflightRecord;
  stale?: boolean;
}

type Entry = LiveEntry | RetiredEntry;

export interface DeliveryUnit {
  /** Rendered text of this delivery unit. */
  readonly text: string;
  /** Index into the request's extracted user messages, when it has one. */
  readonly messageIndex?: number;
}

export interface DeliveryPlan {
  readonly seed: boolean;
  readonly restart: boolean;
  readonly units: readonly DeliveryUnit[];
  /** Fingerprint of the host checkpoint to mirror with /compact, when pending. */
  readonly mirrorHash?: string;
  readonly newFingerprints: readonly string[];
}

export interface DeliveryState {
  readonly deliveredFingerprints: readonly string[];
  readonly behind: readonly string[];
  readonly mirroredHash?: string;
  readonly unplaced?: boolean;
}

export interface PlannedMessage {
  readonly fingerprint: string;
  readonly text: string;
}

/**
 * Decides what a turn delivers, purely from delivery state and the
 * request's message fingerprints: seed on first contact or divergence,
 * incremental otherwise, checkpoint catch-up (behind + post-checkpoint)
 * with a one-time mirror.
 */
export function planDelivery(
  state: DeliveryState,
  messages: readonly PlannedMessage[],
): DeliveryPlan {
  const fingerprints = messages.map((message) => message.fingerprint);
  if (state.unplaced === true) {
    return { seed: true, restart: true, units: [], newFingerprints: fingerprints };
  }
  const first = messages[0];
  if (first !== undefined && first.text.startsWith(CHECKPOINT_OPEN)) {
    const checkpointHash = fingerprints[0] as string;
    return {
      seed: false,
      restart: false,
      units: [
        ...state.behind.map((text) => ({ text })),
        ...messages.slice(1).map((message, offset) => ({
          text: message.text,
          messageIndex: offset + 1,
        })),
      ],
      ...(state.mirroredHash === checkpointHash ? {} : { mirrorHash: checkpointHash }),
      newFingerprints: fingerprints,
    };
  }
  const delivered = state.deliveredFingerprints;
  let divergentAt = 0;
  while (
    divergentAt < delivered.length &&
    divergentAt < fingerprints.length &&
    delivered[divergentAt] === fingerprints[divergentAt]
  ) {
    divergentAt += 1;
  }
  if (divergentAt < delivered.length) {
    // History was edited/branched under us: restart seeded from the request.
    return { seed: true, restart: true, units: [], newFingerprints: fingerprints };
  }
  if (delivered.length === 0) {
    return { seed: true, restart: false, units: [], newFingerprints: fingerprints };
  }
  return {
    seed: false,
    restart: false,
    units: [
      ...state.behind.map((text) => ({ text })),
      ...messages.slice(divergentAt).map((message, offset) => ({
        text: message.text,
        messageIndex: divergentAt + offset,
      })),
    ],
    newFingerprints: fingerprints,
  };
}

/** Normalized rendered text of one user message (legacy helper for hooks). */
export function userTextOf(content: unknown): string {
  return textLines(content)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function extractUserTexts(prompt: LanguageModelV3Prompt): string[] {
  return extractUserMessages(prompt).map((message) => message.text);
}

function plannedMessagesOf(prompt: LanguageModelV3Prompt): {
  readonly messages: (PlannedMessage & { readonly images: readonly ExtractedImage[] })[];
} {
  return {
    messages: extractUserMessages(prompt).map((message) => ({
      text: message.text,
      images: message.images,
      fingerprint: fingerprintOf(message.text, message.images),
    })),
  };
}

function errorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStaleTurn(error: unknown): boolean {
  return /a turn is already running/i.test(errorText(error));
}

function isAllowanceExhausted(error: unknown): boolean {
  return /out of vibe allowance/i.test(errorText(error));
}

function isPreAdmission(error: unknown): boolean {
  const code = errorCode(error);
  return (code !== undefined && PRE_ADMISSION_CODES.has(code)) || isStaleTurn(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class SessionRegistry {
  private readonly deps: SessionRegistryDeps;
  private readonly entries = new Map<string, Entry>();
  private readonly locks = new Map<string, Promise<void>>();
  /** Latest cleaned Vibe title per OpenCode session (session_info_update). */
  private readonly titles = new Map<string, string>();
  /** Last title this plugin owns per session (hook-claimed or adopted). */
  private readonly claimedTitles = new Map<string, string>();
  private readonly store: SessionStore;
  private loaded = false;
  private disposed = false;

  constructor(deps: SessionRegistryDeps = {}) {
    this.deps = deps;
    this.store = deps.store ?? new MemorySessionStore();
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
   * re-seed on the next turn instead of guessing. Behind texts stay in
   * memory only (a restart re-seeds instead - see reseed note in turn()).
   */
  observeCompaction(sessionID: string, messages: readonly CompactMessage[]): void {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    const pseudo = messages.map((message) => ({
      role: message.role === "user" ? "user" : "assistant",
      content: message.content,
    })) as unknown as LanguageModelV3Prompt;
    const planned = plannedMessagesOf(pseudo).messages;
    const delivered = entry.deliveredFingerprints;
    const extendsDelivered =
      delivered.length <= planned.length &&
      delivered.every((hash, index) => hash === planned[index]?.fingerprint);
    if (!extendsDelivered) {
      entry.behind = [];
      entry.unplaced = true;
      return;
    }
    entry.behind = planned.slice(delivered.length).map((message) => message.text);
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
    await this.ensureLoaded().catch(() => undefined);
    const entry = this.entries.get(sessionID);
    this.titles.delete(sessionID);
    this.claimedTitles.delete(sessionID);
    if (entry !== undefined) {
      this.entries.delete(sessionID);
      if (entry.kind === "live") await this.disposeLive(entry);
      await this.persistAll().catch(() => undefined);
      this.sweepAttachments();
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    await this.ensureLoaded().catch(() => undefined);
    const entries = [...this.entries.values()];
    for (const [sessionID, entry] of this.entries) {
      if (entry.kind === "live") this.entries.set(sessionID, this.toRetired(entry));
    }
    await this.persistAll().catch(() => undefined);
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
    await this.ensureLoaded();
    const planned = plannedMessagesOf(input.prompt).messages;
    let entry = this.entries.get(input.sessionID);
    if (entry?.stale === true) {
      throw new Error(
        "vibe-agent: this session's delivery state could not be proven after an interrupted turn, so it is refused rather than risking a duplicate. Start a new OpenCode session to continue.",
      );
    }
    let plan = planDelivery(this.stateOf(entry), planned);

    if (entry?.kind === "live" && plan.restart) {
      await this.disposeLive(entry);
      this.entries.delete(input.sessionID);
      entry = undefined;
    }
    if (entry?.kind !== "live") {
      entry = await this.openEntry(input, entry, plan);
      // Opening may have confirmed an inflight delivery (or seeded fresh);
      // re-plan against the state that is actually live now.
      plan = planDelivery(this.stateOf(entry), planned);
      if (plan.restart && !entry.seedPending) {
        await this.disposeLive(entry);
        this.entries.delete(input.sessionID);
        entry = await this.openEntry(input, undefined, plan);
        plan = planDelivery(this.stateOf(entry), planned);
      }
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

    await this.allowanceGate(live);

    const seedNow = live.seedPending;
    if (!seedNow && !plan.seed && plan.mirrorHash !== undefined) {
      await this.mirror(live, input.signal);
      live.mirroredHash = plan.mirrorHash;
    }

    // Build the delivery: seed text or incremental units, plus image
    // blocks for the messages this prompt actually carries.
    const seed = seedNow || plan.seed;
    const runtimeImage =
      (live.agent.ledger.raw as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } })
        .agentCapabilities?.promptCapabilities?.image === true;
    const visionOk = this.deps.visionForModel?.(input.modelId) !== false;
    const forwardImages = runtimeImage && visionOk && this.deps.attachments !== undefined;
    const deliveredImages: ImageRef[][] = planned.map((message) => {
      if (!forwardImages) return [];
      return message.images.map((image) => this.storeImage(image));
    });
    const forwardedRefs: ImageRef[] = [];
    const collectForwarded = (refs: readonly ImageRef[]): void => {
      for (const ref of refs) {
        if (forwardedRefs.length >= MAX_IMAGES_PER_PROMPT) return;
        forwardedRefs.push(ref);
      }
    };
    let taskText: string;
    if (seed) {
      taskText = promptToTask(
        input.prompt,
        input.maxTaskChars,
        resolveInstructionSources(input.cwd, live.workspaceTrust),
      );
      for (const refs of deliveredImages) collectForwarded(refs);
    } else {
      taskText = plan.units.map((unit) => unit.text).join("\n\n");
      for (const unit of plan.units) {
        if (unit.messageIndex !== undefined) {
          collectForwarded(deliveredImages[unit.messageIndex] ?? []);
        }
      }
      if (taskText.trim().length === 0) {
        live.deliveredFingerprints = [...plan.newFingerprints];
        live.deliveredImages = deliveredImages;
        live.behind = [];
        this.touch(live, input.sessionID);
        await this.persistEntry(live).catch(() => undefined);
        return { text: "", content: [], stopReason: "end_turn", usage: EMPTY_USAGE };
      }
    }
    const blocks = this.imageBlocks(live, taskText, forwardedRefs, seed, planned);

    // Inflight marker BEFORE dispatch; a persist failure sends nothing.
    const lastText = seed
      ? (planned[planned.length - 1]?.text ?? "")
      : (plan.units[plan.units.length - 1]?.text ?? planned[planned.length - 1]?.text ?? "");
    live.inflight = {
      deliveredFingerprints: [...plan.newFingerprints],
      imageRefs: [...forwardedRefs],
      messagesBefore: live.messages,
      lastText,
      seed,
    };
    try {
      await this.persistEntry(live);
    } catch (error) {
      live.inflight = undefined;
      throw new Error(
        `vibe-agent: delivery state could not be recorded before dispatch (${errorText(error)}); nothing was sent.`,
      );
    }
    const checkpointDelivery =
      planned[0]?.text.startsWith(CHECKPOINT_OPEN) === true;
    const deliveredImagesNext = seed || checkpointDelivery
      ? deliveredImages
      : [
          ...live.deliveredImages,
          ...planned.slice(live.deliveredFingerprints.length).map((_, i) => {
            const idx = live.deliveredFingerprints.length + i;
            return deliveredImages[idx] ?? [];
          }),
        ];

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
      if (live.recovering) return;
      live.tracker.observe(event);
      for (const part of converter.handle(event)) input.onPart?.(part);
    };
    live.turnSignal = input.signal;
    try {
      live.tracker.beginTurn();
      const result = await this.dispatchWithRecovery(live, blocks, input.signal);
      for (const part of converter.finishParts()) input.onPart?.(part);
      const usage = live.tracker.settle(result.usage);
      live.deliveredFingerprints = [...plan.newFingerprints];
      live.deliveredImages = deliveredImagesNext;
      live.messages = (live.inflight?.messagesBefore ?? live.messages) + 1;
      live.inflight = undefined;
      live.behind = [];
      live.unplaced = false;
      live.seedPending = false;
      this.touch(live, input.sessionID);
      const settled = {
        text: converter.text,
        content: converter.content,
        stopReason: result.stopReason,
        usage,
      };
      await this.persistAfterSettle(live);
      void this.followAccount(live);
      return settled;
    } catch (error) {
      await this.handleDispatchFailure(live, error);
      throw isAllowanceExhausted(error)
        ? translatedAllowanceError(live.balance)
        : error;
    } finally {
      live.bridge.current = null;
      live.onEvent.current = null;
      live.turnSignal = undefined;
      live.recovering = false;
    }
  }

  /**
   * Dispatches one prompt, recovering from a stale-turn refusal: cancel
   * once, drop the abandoned turn's updates, and resend the identical
   * blocks under bounded backoff while the refusal stays that one.
   */
  private async dispatchWithRecovery(
    live: LiveEntry,
    blocks: readonly PromptBlock[],
    signal: AbortSignal | undefined,
  ): Promise<{ stopReason: string; usage?: import("opencode-acp-client/vibe").PromptResult["usage"] }> {
    let cancelled = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await live.agent.runTask(blocks, {
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (!isStaleTurn(error) || attempt >= RECOVERY_BACKOFF_MS.length) throw error;
        if (!cancelled) {
          cancelled = true;
          live.recovering = true;
          try {
            live.agent.cancel();
          } catch {
            // Cancel is best effort; the resend waits below regardless.
          }
        }
        await delay(RECOVERY_BACKOFF_MS[attempt] as number);
        if (signal?.aborted === true) throw error;
        live.recovering = false;
        // A resend that Vibe admits streams its own updates; delivery
        // evidence before the resend belonged to the abandoned turn.
        live.tracker.beginTurn();
      }
    }
  }

  /** Settles a failed dispatch by failure class (see header failure rules). */
  private async handleDispatchFailure(live: LiveEntry, error: unknown): Promise<void> {
    if (isAllowanceExhausted(error)) {
      live.inflight = undefined;
      await this.persistEntry(live).catch(() => undefined);
      return;
    }
    if (isPreAdmission(error)) {
      live.inflight = undefined;
      await this.persistEntry(live).catch(() => undefined);
      return;
    }
    // Unknown outcome: keep the marker, retire the child. The next turn
    // must prove delivery against a replay before sending anything.
    const retired = this.toRetired(live, { keepInflight: true });
    this.entries.set(live.sessionID, retired);
    await this.disposeLive(live);
    await this.persistAll().catch(() => undefined);
  }

  private imageBlocks(
    live: LiveEntry,
    text: string,
    refs: readonly ImageRef[],
    seed: boolean,
    planned: readonly { readonly text: string }[],
  ): PromptBlock[] {
    const blocks: PromptBlock[] = [{ type: "text", text }];
    void live;
    void seed;
    void planned;
    for (const ref of refs) {
      const store = this.deps.attachments;
      if (store === undefined) break;
      const bytes = store.get(ref);
      if (bytes === null) {
        // A reference whose payload vanished must never silently degrade
        // the prompt: the caller stored it moments ago in this turn (or
        // it was recovered during confirm), so absence is corruption.
        throw new Error(
          `vibe-agent: stored image attachment ${ref.sha256.slice(0, 12)} is missing or corrupted; refusing to send the prompt without its original attachments.`,
        );
      }
      blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: ref.mediaType });
    }
    return blocks;
  }

  private storeImage(image: ExtractedImage): ImageRef {
    const store = this.deps.attachments as AttachmentStore;
    if (store.totalBytes() > MAX_ATTACHMENT_STORE_BYTES) {
      this.sweepAttachments();
    }
    return store.put(image.bytes, image.mediaType);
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
      deliveredFingerprints: [...(existing?.deliveredFingerprints ?? [])],
      deliveredImages: (existing?.deliveredImages ?? []).map((refs) => [...refs]),
      messages: existing?.messages ?? 0,
      behind: existing?.behind ?? [],
      ...(existing?.mirroredHash === undefined ? {} : { mirroredHash: existing.mirroredHash }),
      unplaced: existing?.unplaced ?? false,
      seedPending: false,
      tracker: new UsageTracker(existing?.kind === "retired" ? existing.baseline : undefined),
      spend:
        existing?.kind === "retired" && existing.spend !== undefined
          ? existing.spend
          : { ...NOTHING },
      inflight: existing?.inflight,
      stale: existing?.stale ?? false,
      recovering: false,
      replayTexts: null,
      idleTimer: null,
      bridge: { current: null },
      onEvent: { current: null },
    };
    const agent = await createAgent({
      projectDir: input.cwd,
      // No client fs/terminal in plugin mode (see language-model.ts).
      // Elicitation is advertised only when the host form surface was
      // proven and wired by the plugin entry (R14 capability gating).
      handlers: {
        fs: false,
        terminal: false,
        ...(this.deps.elicitation === undefined
          ? {}
          : {
              elicitationCreate: (request: unknown) =>
                this.deps.elicitation?.(request, {
                  sessionID: entry.sessionID,
                  signal: entry.turnSignal ?? new AbortController().signal,
                }) as never,
            }),
      },
      permissionHandler: (request) =>
        entry.bridge.current?.(request) ?? Promise.resolve({ kind: "deny" as const }),
      onEvent: (event) => {
        this.bill(entry, event);
        this.observeTitleEvent(entry.sessionID, event);
        this.captureReplay(entry, event);
        if (entry.onEvent.current === null) {
          // Idle update (e.g. a late usage snapshot): only the baseline moves.
          if (!entry.recovering) entry.tracker.observe(event);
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
    const needsLoad =
      retired !== null &&
      retired.vibeSessionId.length > 0 &&
      (retired.inflight !== undefined || (!plan.seed && !plan.restart));
    let opened = false;
    if (needsLoad && retired !== null) {
      entry.replayTexts = [];
      let loaded: Awaited<ReturnType<VibeAgent["session"]["load"]>> | undefined;
      let loadError: unknown;
      try {
        loaded = await agent.session.load(retired.vibeSessionId);
      } catch (error) {
        loadError = error;
      }
      const replay = entry.replayTexts;
      entry.replayTexts = null;
      if (loaded === undefined) {
        if (retired.inflight !== undefined) {
          await this.refuseUnproven(entry, loadError);
        }
        // Without an inflight marker a failed resume re-seeds (below).
      } else {
        entry.vibeSessionId = loaded.sessionId;
        entry.workspaceTrust = loaded.workspaceTrust;
        opened = true;
        if (retired.inflight !== undefined) {
          this.confirmInflight(entry, retired.inflight, replay ?? []);
          if (entry.stale) {
            await this.refuseUnproven(entry, undefined);
          }
        }
      }
    }
    if (!opened) {
      const created = await agent.createSession();
      entry.vibeSessionId = created.sessionId;
      entry.workspaceTrust = created.workspaceTrust;
      // A fresh session needs a seed this turn, even if the plan expected
      // incremental delivery onto a resumed session (load failed above).
      entry.deliveredFingerprints = [];
      entry.deliveredImages = [];
      entry.messages = 0;
      entry.behind = [];
      entry.mirroredHash = undefined;
      entry.inflight = undefined;
      entry.seedPending = true;
      // A fresh session's cumulative counters start at the known zero.
      entry.tracker = new UsageTracker({ input: 0, cached: 0, output: 0 });
      entry.spend = { ...NOTHING };
    }
    entry.modelId = "";
    entry.thinking = null;
    return entry;
  }

  /** Captures user_message_chunk texts while a session/load replay runs. */
  private captureReplay(entry: LiveEntry, event: SessionUpdateEvent): void {
    if (entry.replayTexts === null) return;
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "user_message_chunk") return;
    const content = update["content"] as { readonly type?: unknown; readonly text?: unknown } | undefined;
    if (content?.type !== "text" || typeof content.text !== "string") return;
    const messageId = typeof update["messageId"] === "string" ? update["messageId"] : undefined;
    entry.replayTexts.push(content.text);
    void messageId;
  }

  /**
   * Settles an inflight marker against a load replay. Proven only when the
   * replay holds exactly one user message more than the marker started
   * from and its last text is the delivered prompt's tail. Anything else
   * keeps the refusal: absence in a trimmed replay is not proof, and a
   * resent prompt could execute twice.
   */
  private confirmInflight(
    entry: LiveEntry,
    inflight: InflightRecord,
    replay: readonly string[],
  ): void {
    const expected = inflight.messagesBefore + 1;
    const last = replay[replay.length - 1] ?? "";
    const tailMatches =
      last === inflight.lastText ||
      (inflight.lastText.length > 0 && (last.endsWith(inflight.lastText) || inflight.lastText.endsWith(last)));
    if (replay.length !== expected || !tailMatches) {
      entry.stale = true;
      entry.inflight = inflight;
      return;
    }
    entry.deliveredFingerprints = [...inflight.deliveredFingerprints];
    entry.messages = expected;
    entry.inflight = undefined;
  }

  private async refuseUnproven(entry: LiveEntry, cause: unknown): Promise<never> {
    entry.stale = true;
    const retired = this.toRetired(entry, { keepInflight: true });
    retired.stale = true;
    this.entries.set(entry.sessionID, retired);
    await this.disposeLive(entry).catch(() => undefined);
    await this.persistAll().catch(() => undefined);
    throw new Error(
      `vibe-agent: the previous turn's outcome could not be proven${
        cause === undefined ? "" : ` (${errorText(cause)})`
      }; refusing to risk a duplicate execution. Start a new OpenCode session to continue.`,
    );
  }

  /**
   * Billing gate (R12): eligibility is established before the first prompt
   * of a session and after every effective model change, from the two
   * allowlisted ACP extension reads only. Failures refuse before dispatch;
   * the raw responses are never logged, persisted or forwarded.
   */
  private async allowanceGate(live: LiveEntry): Promise<void> {
    if (this.deps.readIdentity === undefined || this.deps.readAccount === undefined) return;
    if (live.checkedModel !== live.modelId || live.balance === undefined) {
      const [identity, account] = await Promise.all([
        this.deps.readIdentity(live.agent),
        this.deps.readAccount(live.agent),
      ]);
      live.balance = decideAllowance(identity, account);
      live.checkedModel = live.modelId;
    }
    const balance = live.balance;
    if (balance.usage !== undefined && balance.usage >= 100 && this.deps.allowPayg !== true) {
      // A reset day in the past means the period rolled over: re-read once
      // and judge on the fresh figure; a failed re-read keeps the refusal.
      if (allowanceResetPassed(balance)) {
        try {
          const account = await this.deps.readAccount(live.agent);
          const identity = await this.deps.readIdentity(live.agent);
          live.balance = decideAllowance(identity, account);
          live.checkedModel = live.modelId;
        } catch {
          // Keep the old reading; the refusal below stands.
        }
      }
      const fresh = live.balance;
      if (fresh.usage !== undefined && fresh.usage >= 100) {
        throw new Error(
          `vibe-agent: your Vibe subscription allowance is fully spent${
            fresh.reset === undefined ? "" : ` (resets ${fresh.reset})`
          }. Enable PAYG in vibe-agent.json (allowPayg: true) or wait for the reset; nothing was sent.`,
        );
      }
    }
  }

  /** Post-turn account re-read: notices a spent allowance once per period. */
  private async followAccount(live: LiveEntry): Promise<void> {
    if (this.deps.readAccount === undefined || this.deps.readIdentity === undefined) return;
    try {
      const [identity, account] = await Promise.all([
        this.deps.readIdentity(live.agent),
        this.deps.readAccount(live.agent),
      ]);
      const balance = decideAllowance(identity, account);
      live.balance = balance;
      if (balance.usage !== undefined && balance.usage >= 100 && balance.payg === true) {
        const period = balance.reset ?? "generation";
        if (live.spentNoticedFor !== period) {
          live.spentNoticedFor = period;
          this.deps.onNotice?.(
            "warning",
            `Vibe allowance spent; turns now draw on PAYG top-up credit${
              balance.reset === undefined ? "" : ` (resets ${balance.reset})`
            }.`,
          );
        }
      }
    } catch {
      // Best effort: the next turn's gate re-reads before dispatch.
    }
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

  private stateOf(entry: Entry | undefined): DeliveryState {
    if (entry === undefined) return { deliveredFingerprints: [], behind: [] };
    return {
      deliveredFingerprints: entry.deliveredFingerprints,
      behind: entry.behind,
      ...(entry.mirroredHash === undefined ? {} : { mirroredHash: entry.mirroredHash }),
      unplaced: entry.unplaced ?? false,
    };
  }

  private toRetired(entry: LiveEntry, opts?: { keepInflight?: boolean }): RetiredEntry {
    return {
      kind: "retired",
      vibeSessionId: entry.vibeSessionId,
      ...(entry.workspaceTrust === undefined ? {} : { workspaceTrust: entry.workspaceTrust }),
      cwd: entry.cwd,
      modelId: entry.modelId,
      thinking: entry.thinking,
      deliveredFingerprints: entry.deliveredFingerprints,
      deliveredImages: entry.deliveredImages,
      messages: entry.messages,
      behind: entry.behind,
      ...(entry.mirroredHash === undefined ? {} : { mirroredHash: entry.mirroredHash }),
      ...(entry.unplaced ? { unplaced: true } : {}),
      ...(entry.tracker.currentBaseline === undefined
        ? {}
        : { baseline: entry.tracker.currentBaseline }),
      spend: entry.spend,
      ...(opts?.keepInflight === true && entry.inflight !== undefined
        ? { inflight: entry.inflight }
        : {}),
      ...(entry.stale ? { stale: true } : {}),
    };
  }

  private toRow(entry: Entry, sessionID: string): SessionRow {
    return {
      v: 1,
      sessionID,
      vibeSessionId: entry.vibeSessionId,
      ...(entry.workspaceTrust === undefined ? {} : { workspaceTrust: entry.workspaceTrust }),
      cwd: entry.cwd,
      modelId: entry.modelId,
      thinking: entry.thinking,
      deliveredFingerprints: entry.deliveredFingerprints,
      deliveredImages: entry.deliveredImages,
      messages: entry.messages,
      ...(entry.kind === "live"
        ? entry.tracker.currentBaseline === undefined
          ? {}
          : { baseline: entry.tracker.currentBaseline }
        : entry.baseline === undefined
          ? {}
          : { baseline: entry.baseline }),
      ...(entry.spend === undefined ? {} : { spend: entry.spend }),
      ...(this.titles.get(sessionID) === undefined ? {} : { title: this.titles.get(sessionID) }),
      ...(this.claimedTitles.get(sessionID) === undefined
        ? {}
        : { claimedTitle: this.claimedTitles.get(sessionID) }),
      ...(entry.inflight === undefined ? {} : { inflight: entry.inflight }),
      ...(entry.stale === true ? { stale: true } : {}),
    };
  }

  private async persistEntry(entry: LiveEntry): Promise<void> {
    this.entries.set(entry.sessionID, entry);
    await this.persistAll();
  }

  private async persistAfterSettle(live: LiveEntry): Promise<void> {
    try {
      await this.persistEntry(live);
    } catch {
      // The turn answered, but its delivery could not be recorded: refuse
      // the session from here rather than risk a replay next turn.
      live.stale = true;
      const retired = this.toRetired(live);
      retired.stale = true;
      this.entries.set(live.sessionID, retired);
      try {
        await this.persistAll();
      } catch {
        // Even removal failed; the in-memory stale flag still refuses.
      }
    }
  }

  private async persistAll(): Promise<void> {
    const rows = [...this.entries.entries()]
      .filter(([, entry]) => entry.vibeSessionId.length > 0)
      .map(([sessionID, entry]) => this.toRow(entry, sessionID));
    await this.store.save(rows);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const rows = await Promise.resolve(this.store.load()).catch(
      () => [] as SessionRow[],
    );
    for (const row of rows) {
      if (this.entries.has(row.sessionID)) continue;
      this.entries.set(row.sessionID, {
        kind: "retired",
        vibeSessionId: row.vibeSessionId,
        ...(row.workspaceTrust === undefined ? {} : { workspaceTrust: row.workspaceTrust }),
        cwd: row.cwd,
        modelId: row.modelId,
        thinking: row.thinking,
        deliveredFingerprints: [...row.deliveredFingerprints],
        deliveredImages: row.deliveredImages.map((refs) => [...refs]),
        messages: row.messages,
        behind: [],
        ...(row.baseline === undefined ? {} : { baseline: row.baseline }),
        ...(row.spend === undefined ? {} : { spend: row.spend }),
        ...(row.inflight === undefined ? {} : { inflight: row.inflight }),
        ...(row.stale === true ? { stale: true } : {}),
      });
      if (row.title !== undefined) this.titles.set(row.sessionID, row.title);
      if (row.claimedTitle !== undefined) this.claimedTitles.set(row.sessionID, row.claimedTitle);
    }
    this.sweepAttachments();
  }

  private sweepAttachments(): void {
    const store = this.deps.attachments;
    if (store === undefined) return;
    const keep = new Set<string>();
    for (const entry of this.entries.values()) {
      for (const refs of entry.deliveredImages) {
        for (const ref of refs) keep.add(ref.sha256);
      }
      for (const ref of entry.inflight?.imageRefs ?? []) keep.add(ref.sha256);
    }
    try {
      store.sweep(keep);
    } catch {
      // Best effort: the next load/dispose sweeps again.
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
    // An unverified inflight marker survives retirement: it is the only
    // evidence that can settle the interrupted delivery on resume.
    this.entries.set(sessionID, this.toRetired(entry, { keepInflight: true }));
    await this.disposeLive(entry);
    await this.persistAll().catch(() => undefined);
  }

  private evictOverflow(): void {
    const max = this.deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (this.entries.size <= max) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= max) break;
      if (entry.kind === "retired" && entry.stale !== true && entry.inflight === undefined) {
        this.entries.delete(id);
      }
    }
    void this.persistAll().catch(() => undefined);
    this.sweepAttachments();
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
