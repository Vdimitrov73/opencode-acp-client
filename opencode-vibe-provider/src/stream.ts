/**
 * ACP session updates -> AI SDK stream parts for one turn (Phase 1, R6),
 * adapted from PVLPM/opencode-vibe-agent `src/model/convert.ts` and the
 * `track()` mapping in `src/acp/sessions.ts` (MIT License; see NOTICE).
 *
 * Text and thought chunks open/close blocks once each; a tool call is
 * announced exactly once on first sight (only when Vibe names the tool in
 * `_meta.tool_name` and carries its raw input) and settled exactly once on
 * a terminal status; a `plan` becomes a synthetic `todowrite` call plus
 * its empty result, the only shape OpenCode's todo panel reads. Thought
 * text streams as reasoning parts here; it is never fed back into prompts
 * (see prompt.ts).
 */

import { randomBytes } from "node:crypto";
import type {
  LanguageModelV3Content,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import type { SessionUpdateEvent } from "opencode-acp-client/vibe";

const MAX_RESULT_CHARS = 100_000;

interface TrackedCall {
  readonly tool: string;
  settled: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function textOfChunk(content: unknown): string | undefined {
  const chunk = record(content);
  return chunk?.["type"] === "text" && typeof chunk["text"] === "string"
    ? chunk["text"]
    : undefined;
}

function toolNameOf(update: Record<string, unknown>): string | undefined {
  const meta = record(update["_meta"]);
  const name = meta?.["tool_name"];
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

/** Text a terminal tool update carries: content blocks, then raw output. */
function resultText(update: Record<string, unknown>, failure: boolean): string {
  const parts: string[] = [];
  const content = update["content"];
  if (Array.isArray(content)) {
    for (const block of content) {
      const text = record(record(block)?.["content"])?.["text"];
      if (typeof text === "string") parts.push(text);
    }
  }
  const rawOutput = update["rawOutput"];
  if (typeof rawOutput === "string") parts.push(rawOutput);
  if (parts.length === 0) {
    const output = record(rawOutput)?.["output"];
    if (typeof output === "string") parts.push(output);
  }
  const text = parts.join("\n").trim();
  if (text.length === 0) return failure ? "The call failed." : "The call completed.";
  return text.length > MAX_RESULT_CHARS ? text.slice(0, MAX_RESULT_CHARS) : text;
}

/** Stateful one-turn converter; one instance per generation call. */
export class TurnConverter {
  /** Exact assistant text streamed so far (the doGenerate text body). */
  text = "";
  private block: { readonly kind: "text" | "reasoning"; readonly id: string } | undefined;
  private counter = 0;
  private readonly calls = new Map<string, TrackedCall>();
  private readonly planTag = randomBytes(3).toString("hex");
  private planSeq = 0;
  private finished = false;
  private readonly contentParts: LanguageModelV3Content[] = [];
  private openText: { readonly type: "text"; text: string } | undefined;
  private openReasoning: { readonly type: "reasoning"; text: string } | undefined;

  /** Non-streaming content accumulated for doGenerate. */
  get content(): readonly LanguageModelV3Content[] {
    return this.contentParts;
  }

  private closeBlock(): LanguageModelV3StreamPart[] {
    if (this.block === undefined) return [];
    const closed = this.block;
    this.block = undefined;
    this.openText = undefined;
    this.openReasoning = undefined;
    return [{ type: `${closed.kind}-end`, id: closed.id } as LanguageModelV3StreamPart];
  }

  private open(kind: "text" | "reasoning"): LanguageModelV3StreamPart[] {
    if (this.block?.kind === kind) return [];
    const parts = this.closeBlock();
    this.block = { kind, id: `${kind}-${++this.counter}` };
    if (kind === "text") {
      this.openText = { type: "text", text: "" };
      this.contentParts.push(this.openText);
    } else {
      this.openReasoning = { type: "reasoning", text: "" };
      this.contentParts.push(this.openReasoning);
    }
    parts.push({ type: `${kind}-start`, id: this.block.id } as LanguageModelV3StreamPart);
    return parts;
  }

  /** Maps one ACP update to zero or more stream parts, each exactly once. */
  handle(event: SessionUpdateEvent): LanguageModelV3StreamPart[] {
    if (this.finished) return [];
    const update = event.update as unknown as Record<string, unknown>;
    switch (update["sessionUpdate"]) {
      case "agent_message_chunk": {
        const text = textOfChunk(update["content"]);
        if (text === undefined || text.length === 0) return [];
        this.text += text;
        const parts = this.open("text");
        if (this.openText !== undefined) this.openText.text += text;
        parts.push({ type: "text-delta", id: this.block?.id ?? "text-0", delta: text });
        return parts;
      }
      case "agent_thought_chunk": {
        const text = textOfChunk(update["content"]);
        if (text === undefined || text.length === 0) return [];
        const parts = this.open("reasoning");
        if (this.openReasoning !== undefined) this.openReasoning.text += text;
        parts.push({ type: "reasoning-delta", id: this.block?.id ?? "reasoning-0", delta: text });
        return parts;
      }
      case "tool_call":
      case "tool_call_update":
        return this.track(update);
      case "plan":
        return this.plan(update);
      default:
        return [];
    }
  }

  private track(update: Record<string, unknown>): LanguageModelV3StreamPart[] {
    const id = update["toolCallId"];
    if (typeof id !== "string" || id.length === 0) return [];
    let call = this.calls.get(id);
    const parts: LanguageModelV3StreamPart[] = [];
    if (call === undefined) {
      const tool = toolNameOf(update);
      const rawInput = update["rawInput"];
      // An update without a named tool and its input cannot publish a call
      // whose arguments the host must judge; a later update may carry both.
      if (tool === undefined || rawInput === undefined) return [];
      call = { tool, settled: false };
      this.calls.set(id, call);
      parts.push(...this.closeBlock());
      parts.push({
        type: "tool-call",
        toolCallId: id,
        toolName: tool,
        input: JSON.stringify(rawInput ?? {}),
        providerExecuted: true,
      });
      this.contentParts.push({
        type: "tool-call",
        toolCallId: id,
        toolName: tool,
        input: JSON.stringify(rawInput ?? {}),
        providerExecuted: true,
      });
    }
    const status = update["status"];
    if (call.settled || (status !== "completed" && status !== "failed")) return parts;
    call.settled = true;
    const failure = status === "failed";
    const text = resultText(update, failure);
    parts.push(...this.closeBlock());
    parts.push({
      type: "tool-result",
      toolCallId: id,
      toolName: call.tool,
      result: text,
      isError: failure,
    });
    this.contentParts.push({
      type: "tool-result",
      toolCallId: id,
      toolName: call.tool,
      result: text,
      isError: failure,
    });
    return parts;
  }

  private plan(update: Record<string, unknown>): LanguageModelV3StreamPart[] {
    const entries = update["entries"];
    if (!Array.isArray(entries)) return [];
    const todos = entries.map((entry) => {
      const item = record(entry) ?? {};
      return { content: item["content"], status: item["status"] };
    });
    const id = `vibe-plan-${this.planTag}-${++this.planSeq}`;
    const input = JSON.stringify({ todos });
    this.contentParts.push({
      type: "tool-call",
      toolCallId: id,
      toolName: "todowrite",
      input,
      providerExecuted: true,
    });
    this.contentParts.push({
      type: "tool-result",
      toolCallId: id,
      toolName: "todowrite",
      result: "",
      isError: false,
    });
    return [
      ...this.closeBlock(),
      {
        type: "tool-call",
        toolCallId: id,
        toolName: "todowrite",
        input,
        providerExecuted: true,
      },
      { type: "tool-result", toolCallId: id, toolName: "todowrite", result: "", isError: false },
    ];
  }

  /** Parts closing the open block for a park hand-off (no call settling). */
  parkParts(): LanguageModelV3StreamPart[] {
    return this.closeBlock();
  }

  /** A visible text notice block (restart/catch-up markers), streamed once. */
  announceNotice(text: string): LanguageModelV3StreamPart[] {
    const parts = this.open("text");
    if (this.openText !== undefined) this.openText.text += text;
    parts.push({ type: "text-delta", id: this.block?.id ?? "text-0", delta: text });
    return parts;
  }

  /**
   * Closing parts for a finished turn: open block closed, every announced
   * but unsettled call settled as an error exactly once.
   */
  finishParts(): LanguageModelV3StreamPart[] {
    if (this.finished) return [];
    this.finished = true;
    const parts = this.closeBlock();
    for (const [id, call] of this.calls) {
      if (call.settled) continue;
      call.settled = true;
      parts.push({
        type: "tool-result",
        toolCallId: id,
        toolName: call.tool,
        result: "The call did not finish.",
        isError: true,
      });
      this.contentParts.push({
        type: "tool-result",
        toolCallId: id,
        toolName: call.tool,
        result: "The call did not finish.",
        isError: true,
      });
    }
    return parts;
  }
}
