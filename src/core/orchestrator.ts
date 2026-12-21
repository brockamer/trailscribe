import { combinedMonthlyTotals } from "./call/accounting.js";
import type { ParsedCommand, OrchestrateResult, DeferredResult, ProviderWatch } from "./types.js";
import type { Env } from "../env.js";
import { recordTransaction, type LedgerSnapshot } from "./ledger.js";
import { handlePost } from "./commands/post.js";
import { handleMail } from "./commands/mail.js";
import { handleTodo } from "./commands/todo.js";
import { handleWhere } from "./commands/where.js";
import { handleWeather } from "./commands/weather.js";
import { handleDrop } from "./commands/drop.js";
import { handleNote } from "./commands/note.js";
import { handleBrief } from "./commands/brief.js";
import { handleAi } from "./commands/ai.js";
import { handleCamp } from "./commands/camp.js";
import { handleShare } from "./commands/share.js";
import { handleBlast } from "./commands/blast.js";
import { startPostImg } from "./commands/postimg.js";

export interface OrchestratorContext {
  env: Env;
  imei: string;
  lat?: number;
  lon?: number;
  /**
   * Idempotency key for the inbound webhook delivery. Threaded into command
   * handlers so per-op `withCheckpoint` calls (P1-13) can short-circuit on
   * replay. Required from Phase 1 onward.
   */
  idemKey: string;
  /** Device altitude in metres, when the fix carries one (#235). */
  altitude?: number;
  /** Garmin event timestamp in ms epoch, for local-time grounding (#235). */
  timeStamp?: number;
  /**
   * The Worker's public origin (scheme + host), taken from the incoming
   * request URL. `!postimg` builds its callback URL from it (#268).
   */
  origin?: string;
  /**
   * Provider-credit watch for this request (#272). Absent when the request has
   * no execution context; commands pass it to the provider calls.
   */
  watch?: ProviderWatch;
}

/** True when a command deferred its reply to a provider callback (#268). */
export function isDeferred(r: OrchestrateResult): r is DeferredResult {
  return (r as DeferredResult).deferred === true;
}

/**
 * Dispatch a parsed command to its handler.
 *
 * Phase 1 (P1-19): `!ping`/`!help`/`!cost` return real bodies; `!ping` records
 * a 0-cost transaction in the ledger so it counts toward `!cost` totals;
 * `!cost` reads `monthlyTotals(env)` and formats it. The post/mail/todo handlers
 * remain canned until P1-16/17/18 wire their adapter pipelines.
 */
export async function orchestrate(
  command: ParsedCommand,
  ctx: OrchestratorContext,
): Promise<OrchestrateResult> {
  switch (command.type) {
    case "call":
      return { body: "Calls are not available." };
    case "ping":
      await recordTransaction({
        command: "ping",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        env: ctx.env,
      });
      return { body: "pong" };
    case "help":
      return { body: helpText(), long: true };
    case "cost": {
      const totals = await combinedMonthlyTotals(ctx.env);
      const callLine = totals.calls.requests
        ? `\nCalls ~$${totals.calls.estimateUsd.toFixed(2)} usage · ${totals.calls.pending} pending`
        : "";
      return { body: formatCostBody(totals.ledger) + callLine };
    }
    case "post":
      return handlePost(command, ctx);
    case "mail":
      return handleMail(command, ctx);
    case "todo":
      return handleTodo(command, ctx);
    case "where":
      return handleWhere(command, ctx);
    case "weather":
      return handleWeather(command, ctx);
    case "drop":
      return handleDrop(command, ctx);
    case "note":
      return handleNote(command, ctx);
    case "brief":
      return handleBrief(command, ctx);
    case "ai":
      return handleAi(command, ctx);
    case "camp":
      return handleCamp(command, ctx);
    case "share":
      return handleShare(command, ctx);
    case "blast":
      return handleBlast(command, ctx);
    case "postimg":
      return startPostImg(command, ctx);
  }
}

/**
 * Help reply content: every command with a short usage hint, in the wording
 * of the field quick reference (`docs/quick-reference/quick-reference.html`).
 * Sent as one long reply (PRD §8 D16); about 700 bytes, well under 1600.
 * Keep it in step with the quick reference when a command is added.
 */
function helpText(): string {
  return [
    "TrailScribe commands. [ ] optional, < > you supply.",
    "!post [note] - publish a journal post",
    "!postimg [caption] - post with an AI image",
    "!note <text> - add a note to the track post",
    "!mail to:<address> [subj:<subject>] [body:<text>] - send an email",
    "!share to:<address|alias> <note> - email your note, place, weather, map",
    "!blast <note> - email the all group",
    "!call <US number> <note> - a voice reads your note in a call",
    "!drop <note> - private log entry",
    "!brief [Nd] - summary of your log, 1 day or N days",
    "!todo <task> - add a Todoist task",
    "!where - place name and map link",
    "!weather - weather at your position",
    "!ai <question> - answer a question",
    "!camp <question> - camps, water, terrain (can be old)",
    "!ping - check that TrailScribe works",
    "!cost - this month's use and cost",
    "!help - this list",
  ].join("\n");
}

/**
 * Format the `!cost` reply body. Summary line follows plan P1-19:
 *   "<requests> req · <tokens>k tok · $<cost> (since <YYYY-MM-01>)"
 * When the ledger has any commands with non-zero LLM cost, a second line
 * renders the per-command breakdown alphabetically:
 *   "post $0.85 · track $0.38"
 * Free commands (ping/help/cost/etc.) have $0 and are filtered out so they
 * don't pollute the breakdown. Two-line composition (not branching returns)
 * keeps the image-cost variant from drifting from the bare variant. Per #173.
 */
function formatCostBody(snap: LedgerSnapshot): string {
  const totalTokens = snap.prompt_tokens + snap.completion_tokens;
  const tokensK = (totalTokens / 1000).toFixed(1);
  const textCost = snap.usd_cost.toFixed(2);
  const sinceDate = `${snap.period}-01`;
  const imageCost = snap.image_usd_cost ?? 0;

  const summary =
    imageCost > 0
      ? `${snap.requests} req · ${tokensK}k tok · $${textCost} + $${imageCost.toFixed(2)} img (since ${sinceDate})`
      : `${snap.requests} req · ${tokensK}k tok · $${textCost} (since ${sinceDate})`;

  const breakdown = Object.entries(snap.by_command)
    .filter(([, v]) => v.usd_cost > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cmd, v]) => `${cmd} $${v.usd_cost.toFixed(2)}`)
    .join(" · ");

  return breakdown ? `${summary}\n${breakdown}` : summary;
}
