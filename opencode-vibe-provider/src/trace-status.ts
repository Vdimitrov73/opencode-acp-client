/**
 * Pure trace summarizer for the RPC surface and the standalone status CLI.
 * It reads fixed-vocabulary records only and skips malformed or torn lines.
 */

import {
  TURN_OUTCOMES,
  TURN_REASONS,
  isTurnTraceRecord,
  parseTurnTraceLine,
  type TurnOutcome,
  type TurnReason,
  type TurnTraceRecord,
} from "./turn-trace.js";

export interface TraceSummary {
  readonly total: number;
  readonly valid: number;
  readonly skipped: number;
  readonly reasons: Readonly<Record<TurnReason, number>>;
  readonly outcomes: Readonly<Record<TurnOutcome, number>>;
}

function emptyReasons(): Record<TurnReason, number> {
  return Object.fromEntries(TURN_REASONS.map((reason) => [reason, 0])) as Record<
    TurnReason,
    number
  >;
}

function emptyOutcomes(): Record<TurnOutcome, number> {
  return Object.fromEntries(TURN_OUTCOMES.map((outcome) => [outcome, 0])) as Record<
    TurnOutcome,
    number
  >;
}

export function summarizeTurnRecords(records: readonly TurnTraceRecord[]): TraceSummary {
  const reasons = emptyReasons();
  const outcomes = emptyOutcomes();
  let valid = 0;
  for (const record of records) {
    if (!isTurnTraceRecord(record)) continue;
    valid += 1;
    reasons[record.reason] += 1;
    outcomes[record.outcome] += 1;
  }
  return {
    total: records.length,
    valid,
    skipped: records.length - valid,
    reasons,
    outcomes,
  };
}

export function summarizeTraceText(text: string): TraceSummary {
  const reasons = emptyReasons();
  const outcomes = emptyOutcomes();
  let total = 0;
  let valid = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    total += 1;
    const record = parseTurnTraceLine(line);
    if (record === null) continue;
    valid += 1;
    reasons[record.reason] += 1;
    outcomes[record.outcome] += 1;
  }
  return { total, valid, skipped: total - valid, reasons, outcomes };
}

export function formatTraceSummary(summary: TraceSummary): string {
  const lines = [
    `turns: valid=${summary.valid} skipped=${summary.skipped}`,
    "reasons:",
    ...TURN_REASONS.map((reason) => `  ${reason}: ${summary.reasons[reason]}`),
    "outcomes:",
    ...TURN_OUTCOMES.map((outcome) => `  ${outcome}: ${summary.outcomes[outcome]}`),
  ];
  return `${lines.join("\n")}\n`;
}
