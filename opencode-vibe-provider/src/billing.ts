/**
 * Account allowance gate (Phase 2, R12), adapted from PVLPM/opencode-vibe-agent
 * `src/acp/sessions.ts` allowance logic (MIT License; see NOTICE).
 *
 * The ONLY account reads in this provider are the two read-only ACP
 * extension methods `_identity/read` and `_account/read` (see the mandate
 * exception in AGENTS.md and the audit allowlist in
 * scripts/audit-mandate.mjs). They return account metadata - identity id,
 * subscription plan, budget view - never credential material, and the raw
 * answers are never logged, persisted or forwarded: only the derived
 * `Balance` (usage share, reset day, PAYG flag) is kept, in memory.
 *
 * Fail closed: anything missing, malformed or unknown (account not ready,
 * plan not the subscription chat plan, organisation-managed Team plan,
 * non-Vibe API key scope, unreadable budget view, non-boolean PAYG
 * setting) refuses the turn before any prompt is sent.
 */

import type { VibeAgent } from "opencode-acp-client/vibe";

/**
 * The only two account reads in the provider (see header). Wired by the
 * plugin entry as the registry's `readIdentity`/`readAccount` deps; the
 * audit restricts these literals to this file.
 */
export function accountReaders(): {
  readonly readIdentity: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly readAccount: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
} {
  // Both extensions take a SessionIdRequest: live vibe-acp rejects a
  // missing sessionId (found in D4 live verification, 2026-12-12).
  return {
    readIdentity: (agent, sessionID) =>
      agent.client.request("_identity/read", { sessionId: sessionID }),
    readAccount: (agent, sessionID) =>
      agent.client.request("_account/read", { sessionId: sessionID }),
  };
}

export interface Balance {
  /** `budget.usagePercentage`: percent of the subscription allowance spent. */
  readonly usage?: number;
  /** `budget.resetAt` as `YYYY-MM-DD`: the day the allowance period resets. */
  readonly reset?: string;
  /** `budget.paygEnabled`: past-allowance usage bills to the top-up credit. */
  readonly payg: boolean;
}

const SUBSCRIPTION_PLAN = "chat";
const VIBE_KEY_SCOPE = "vibe";
const ORGANISATION_PLAN_TITLE = "Team";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

export class AllowanceRefusedError extends Error {
  override readonly name = "AllowanceRefusedError";
}

/** Identity answer must carry an account id; nothing else is read from it. */
export function requireIdentity(identity: unknown): void {
  const id = record(identity)?.["id"];
  if (typeof id !== "string" || id.length === 0) {
    throw new AllowanceRefusedError(
      "vibe-agent: Vibe's identity answer carries no identity, so the request is refused before any inference.",
    );
  }
}

/**
 * Decodes an account answer into the minimum necessary balance, or refuses.
 * `paygEnabled` must be a literal boolean: it is the one answer that says
 * which allowance the next turn draws on.
 */
export function decideAllowance(identity: unknown, account: unknown): Balance {
  requireIdentity(identity);
  const acct = record(account) ?? {};
  if (acct["status"] !== "ready") {
    const status = acct["status"];
    throw new AllowanceRefusedError(
      `vibe-agent: Vibe reports the account status ${typeof status === "string" ? `\`${status}\`` : "as unknown"} for the selected model, so the request is refused before any inference. Sign in with \`vibe --setup\` and retry.`,
    );
  }
  const plan = record(acct["plan"]) ?? {};
  if (plan["kind"] !== SUBSCRIPTION_PLAN) {
    const kind = plan["kind"];
    throw new AllowanceRefusedError(
      `vibe-agent: Vibe reports the plan kind ${typeof kind === "string" ? `\`${kind}\`` : "as missing"}, but only the subscription chat plan on Vibe's official sign-in may run here. Sign in with \`vibe --setup\` on a Vibe subscription account and retry.`,
    );
  }
  if (plan["title"] === ORGANISATION_PLAN_TITLE) {
    throw new AllowanceRefusedError(
      "vibe-agent: Vibe reports the Team plan, an organisation-managed deployment. This provider supports local, non-managed deployments only, so the request is refused.",
    );
  }
  const apiKey = acct["apiKey"];
  if (apiKey !== undefined && apiKey !== null) {
    const scope = record(apiKey)?.["scope"];
    if (scope !== VIBE_KEY_SCOPE) {
      throw new AllowanceRefusedError(
        `vibe-agent: Vibe reports an API key with the scope ${typeof scope === "string" ? `\`${scope}\`` : "missing"}, so the request is refused. Only a Vibe-scoped key or Vibe's own user token may run here.`,
      );
    }
  }
  const budget = record(acct["budget"]);
  if (budget === undefined) {
    throw new AllowanceRefusedError(
      "vibe-agent: Vibe could not read a budget view for this account, so which allowance a turn draws on cannot be established. Check the account at admin.mistral.ai, then retry.",
    );
  }
  const payg = budget["paygEnabled"];
  if (payg !== true && payg !== false) {
    const named = payg === undefined ? "absent" : JSON.stringify(payg);
    throw new AllowanceRefusedError(
      `vibe-agent: Vibe reports no pay-as-you-go setting on this account (budget.paygEnabled is ${named}), so which allowance a turn draws on cannot be established. Set the top-up state in the Mistral dashboard at admin.mistral.ai and retry.`,
    );
  }
  const usageRaw = budget["usagePercentage"];
  const usage =
    typeof usageRaw === "number" && Number.isFinite(usageRaw) ? usageRaw : undefined;
  const resetRaw = budget["resetAt"];
  const reset =
    typeof resetRaw === "string" && /^\d{4}-\d{2}-\d{2}/.test(resetRaw)
      ? resetRaw.slice(0, 10)
      : undefined;
  return {
    ...(usage === undefined ? {} : { usage }),
    ...(reset === undefined ? {} : { reset }),
    payg,
  };
}

export interface AccountReaders {
  readonly readIdentity: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly readAccount: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
}

/** Reads both extensions and derives the balance; throws AllowanceRefusedError. */
export async function readBalance(
  readers: AccountReaders,
  agent: VibeAgent,
  sessionID: string,
): Promise<Balance> {
  const [identity, account] = await Promise.all([
    readers.readIdentity(agent, sessionID),
    readers.readAccount(agent, sessionID),
  ]);
  return decideAllowance(identity, account);
}

/**
 * The pre-dispatch refusal for a spent allowance, or null when the turn
 * may run (under quota, usage unknown, or PAYG enabled by the operator).
 */
export function allowanceRefusal(balance: Balance, allowPayg: boolean): string | null {
  if (balance.usage === undefined || balance.usage < 100 || allowPayg) return null;
  return (
    `vibe-agent: your Vibe subscription allowance is fully spent${
      balance.reset === undefined ? "" : ` (resets ${balance.reset})`
    }. Enable PAYG in vibe-agent.json (allowPayg: true) or wait for the reset; nothing was sent.`
  );
}

/** Whether a reading's allowance period has already reset (UTC calendar day). */
export function allowanceResetPassed(balance: Balance, todayUtc?: string): boolean {
  const today = todayUtc ?? new Date().toISOString().slice(0, 10);
  return balance.reset !== undefined && balance.reset < today;
}

/** The allowance error, translated into what the user can act on. */
export function translatedAllowanceError(balance: Balance | undefined): Error {
  const reset = balance?.reset;
  return new Error(
    "vibe-agent: the Vibe allowance on this account is used up, so Vibe refused the turn. Turn pay-as-you-go on for Vibe in the Mistral dashboard at admin.mistral.ai to bill the next one to your top-up credit" +
      (reset === undefined ? "." : `, or wait for the reset on ${reset}.`),
  );
}
