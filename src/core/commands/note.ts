import type { CommandResult, ParsedCommand } from "../types.js";
import type { OrchestratorContext } from "../orchestrator.js";
import { readOpenSession } from "../tracking.js";
import { appendTrackNote, TRACK_NOTES_MAX } from "../track-notes.js";
import { recordTransaction } from "../ledger.js";
import { log } from "../../adapters/logging/worker-logs.js";

type NoteCommand = Extract<ParsedCommand, { type: "note" }>;

const NO_TRACK = "No open track; note not saved. Use !drop for a private note.";

/**
 * `!note <text>` (#300): keep a short note for the open track session's post.
 * Notes go to the track store only; `!drop` stays private. Idempotency lives in
 * `appendTrackNote` (the entry id is the event idempotency key). Read and
 * append errors are not caught: they reach the orchestrator error path.
 */
export async function handleNote(
  cmd: NoteCommand,
  ctx: OrchestratorContext,
): Promise<CommandResult> {
  const { env, imei, idemKey } = ctx;
  const sentAt = ctx.timeStamp ?? Date.now();
  const open = await readOpenSession(env, imei);

  let body = NO_TRACK;
  if (open !== null) {
    const res = await appendTrackNote(
      env,
      imei,
      open.startedAt,
      { id: idemKey, sentAt, text: cmd.text },
      open.floor,
    );
    switch (res.status) {
      case "stored":
      case "duplicate":
        body = `Noted for the track post (${res.count}).`;
        break;
      case "full":
        body = `Track note limit reached (${TRACK_NOTES_MAX}); note not saved.`;
        break;
      case "before_session":
        body = NO_TRACK;
        break;
      default: {
        const unreachable: never = res;
        throw new Error(`unhandled note status: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  await recordNoteLedger(ctx);
  return { body };
}

async function recordNoteLedger(ctx: OrchestratorContext): Promise<void> {
  try {
    await recordTransaction({
      command: "note",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      env: ctx.env,
    });
  } catch (err) {
    log({
      event: "note_ledger_write_failed",
      level: "warn",
      imei: ctx.imei,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
