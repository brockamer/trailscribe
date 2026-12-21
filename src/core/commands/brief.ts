import type { CommandResult, ParsedCommand } from "../types.js";
import type { OrchestratorContext } from "../orchestrator.js";
import { chatCompletion, LLMError } from "../../adapters/ai/openrouter.js";
import { sendEmail, ResendError } from "../../adapters/mail/resend.js";
import { recordTransaction, monthlyTotals, type LedgerUsage } from "../ledger.js";
import { getEntries, type FieldLogEntry } from "../fieldlog.js";
import { withCheckpoint, markFailed } from "../idempotency.js";
import { BUDGET_REJECTION_MESSAGE, checkBudget } from "../budget.js";
import { log } from "../../adapters/logging/worker-logs.js";
import { stripMarkdownEmphasis } from "../plaintext.js";
import { fitsLongReply } from "../reply.js";

type BriefCommand = Extract<ParsedCommand, { type: "brief" }>;

/**
 * Typical measured total (see `ESTIMATED_POST_TOKENS`): 749–950 on Opus 5.5
 * (#265); 674 on staging with the D16 prompt (#336, 2026-12-21, a 494-byte
 * brief).
 */
const ESTIMATED_BRIEF_TOKENS = 1000;
/**
 * Output cap (#265). Without one, OpenRouter reserves credit for 65,536
 * completion tokens (about $1.31 on Opus 5.5) and returns 402 when the balance
 * is lower. At 2000 it reserves $0.04, the same as a `!post`. Measured
 * completions, the model's hidden reasoning tokens included: 403–604.
 */
const BRIEF_MAX_TOKENS = 2000;
const DEFAULT_WINDOW_DAYS = 1;
const OVERFLOW_REPLY = "Brief sent by email.";
const NO_ENTRIES_REPLY = "No entries to brief on.";

const SYSTEM_PROMPT =
  "You are TrailScribe's field briefing writer. Summarize the operator's " +
  "recent FieldLog entries plus month-to-date activity into a tight " +
  "summary of at most 8 short lines. No preamble, no headers — just the " +
  "lines, separated by newlines. Keep it under about 1,000 characters " +
  "total. Use plain text only.";

/**
 * `!brief [Nd]` pipeline (plan P2-06). Aggregates FieldLog + ledger and asks
 * the LLM for a short summary of at most eight lines. Default window is 24 hours; an optional
 * `windowDays` argument from the grammar overrides it.
 *
 * If the FieldLog is empty for the window, short-circuits with a canned
 * "no entries" reply (no LLM cost). A brief within the long-reply budget
 * (1600 UTF-8 bytes; PRD §8 D16) goes to the device as one message; a longer
 * one gets a pointer and the full brief routes to operator email — same
 * overflow pattern as !ai / !camp.
 */
export async function handleBrief(
  cmd: BriefCommand,
  ctx: OrchestratorContext,
): Promise<CommandResult> {
  const { env, imei, idemKey } = ctx;
  const windowDays = cmd.windowDays ?? DEFAULT_WINDOW_DAYS;
  const since = Date.now() - windowDays * 24 * 60 * 60 * 1000;

  const entries = await getEntries(env, imei, { since });
  if (entries.length === 0) {
    return { body: NO_ENTRIES_REPLY };
  }

  const budget = await checkBudget(env, ESTIMATED_BRIEF_TOKENS);
  if (!budget.allowed) {
    log({ event: "brief_budget_rejected", level: "warn", imei, remaining: budget.remaining });
    return { body: BUDGET_REJECTION_MESSAGE };
  }

  const ledgerSnap = await monthlyTotals(env);
  const userPrompt = buildUserPrompt(entries, ledgerSnap, windowDays);

  let result: {
    content: string;
    filtered?: boolean;
    usage: LedgerUsage;
  };
  try {
    result = await withCheckpoint(env, idemKey, "brief", async () => {
      const completion = await chatCompletion({
        watch: ctx.watch,
        req: {
          model: env.LLM_MODEL,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
          max_tokens: BRIEF_MAX_TOKENS,
        },
        env,
        label: "brief",
      });
      const choice = completion.choices[0];
      const content = choice?.message.content ?? "";
      return {
        content,
        filtered: choice?.finish_reason === "content_filter",
        usage: {
          prompt_tokens: completion.usage.prompt_tokens,
          completion_tokens: completion.usage.completion_tokens,
          cost_usd: completion.usage.cost,
        },
      };
    });
  } catch (err) {
    return failPipeline(env, idemKey, "brief", err, imei);
  }

  try {
    await recordTransaction({ command: "brief", usage: result.usage, env });
  } catch (err) {
    log({
      event: "brief_ledger_write_failed",
      level: "warn",
      imei,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const content = stripMarkdownEmphasis(result.content.trim());
  if (content.length === 0) {
    // The adapter already retried once (#270); the answer was blocked twice.
    if (result.filtered) return { body: "Brief blocked by the provider's filter. Try again." };
    return { body: "Brief returned empty. Try again." };
  }
  if (fitsLongReply(content, env)) {
    return { body: content, long: true };
  }

  // Overflow → email.
  try {
    await withCheckpoint(env, idemKey, "brief_overflow_email", async () => {
      const sendResult = await sendEmail({
        to: env.RESEND_FROM_EMAIL,
        subject: `TrailScribe brief (last ${windowDays}d, ${entries.length} entries)`,
        body: `Window: last ${windowDays}d\n\n${content}`,
        env,
      });
      return { id: sendResult.id };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log({ event: "brief_overflow_email_failed", level: "error", imei, error: msg });
    if (err instanceof ResendError) {
      return { body: `Brief overflow email failed: ${msg.slice(0, 80)}` };
    }
    return { body: `Error: ${msg.slice(0, 80)}` };
  }

  return { body: OVERFLOW_REPLY };
}

function buildUserPrompt(
  entries: FieldLogEntry[],
  ledgerSnap: { requests: number; usd_cost: number },
  windowDays: number,
): string {
  const lines = entries
    .map((e) => {
      const t = new Date(e.ts).toISOString();
      const loc = e.lat !== undefined && e.lon !== undefined ? ` @ ${e.lat},${e.lon}` : "";
      return `- ${t}${loc}: ${e.note}`;
    })
    .join("\n");
  return [
    `Window: last ${windowDays}d. Entries: ${entries.length}.`,
    `Month-to-date: ${ledgerSnap.requests} requests, $${ledgerSnap.usd_cost.toFixed(2)}.`,
    "",
    "FieldLog entries (chronological):",
    lines,
  ].join("\n");
}

async function failPipeline(
  env: OrchestratorContext["env"],
  idemKey: string,
  step: string,
  err: unknown,
  imei: string,
): Promise<CommandResult> {
  const msg = err instanceof Error ? err.message : String(err);
  log({ event: `brief_${step}_failed`, level: "error", imei, error: msg });
  await markFailed(env, idemKey, `${step}: ${msg}`);
  if (err instanceof LLMError) {
    return { body: `Brief failed: ${msg.slice(0, 80)}` };
  }
  return { body: `Error: ${msg.slice(0, 80)}` };
}
