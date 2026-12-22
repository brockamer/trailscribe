import { registerCallRoutes } from "./call-routes.js";
import { admitCall } from "./core/call/client.js";
import { CallAdmissionRejected } from "./core/call/errors.js";
import { constantTimeEqual } from "./core/call/policy.js";
import { Hono } from "hono";
import type { Env, EnvProblem } from "./env.js";
import {
  checkEnv,
  imeiAllowSet,
  ipcInboundDryRun,
  logTrackPayloads,
  resolveSenderImei,
} from "./env.js";
import type {
  GarminEnvelope,
  GarminEvent,
  OrchestrateResult,
  ProviderWatch,
} from "./core/types.js";
import {
  idempotencyKey,
  readRecord,
  writeRecord,
  markCompleted,
  markFailed,
} from "./core/idempotency.js";
import { log } from "./adapters/logging/worker-logs.js";
import { deliver } from "./adapters/outbound/deliver.js";
import { makeProviderWatch } from "./core/credit-alerts.js";
import { jobBlocksRedelivery } from "./core/jobs.js";
import { parseCommand, usageHint } from "./core/grammar.js";
import { isDeferred, orchestrate } from "./core/orchestrator.js";
import { buildReply } from "./core/reply.js";
import { deliverCommandResult, sendPagesWithCheckpoint } from "./core/delivery.js";
import { handleReplicateCallback } from "./replicate-callback.js";
import {
  claimStopTrackLease,
  handleStopTrack,
  readStopTrackLease,
  recordSessionStart,
  releaseStopTrackLease,
  recordTrackInterval,
  recordTrackEvent,
} from "./core/tracking.js";
import { recordLowBattery } from "./core/low-battery.js";
import { findUnknownFields } from "./core/unknown-fields.js";

/**
 * Garmin tracking event codes. mc 0 = Position Report, mc 10 = Start Track,
 * mc 11 = Track Interval, mc 12 = Stop Track. mc 12 is routed separately
 * through handleStopTrack above; the others currently log via non_free_text
 * with optional payload capture for diagnostic purposes.
 */
const TRACK_MESSAGE_CODES: readonly number[] = [0, 10, 11, 12] as const;

/**
 * Run an orchestrator with the standard error contract: log on throw, mark the
 * idempotency record completed/failed for observability, never propagate the
 * error (Garmin must receive 200 for an application error; otherwise it
 * triggers the 2/4/8/16/32/64/128s retry escalator + 12h × 5d pause cycle,
 * PRD §5). The one non-200 is the Stop Track lease 503 in handleEvent (#259).
 *
 * Use this for any branch in handleEvent that invokes a side-effecting
 * orchestrator like handleStopTrack. Extends naturally as new tracking events
 * (Start Track, Position Report) get their own routing branches in later cuts.
 */
async function safeOrchestrate(
  opLabel: string,
  fn: () => Promise<void>,
  env: Env,
  key: string,
  imei: string,
): Promise<void> {
  try {
    await fn();
    await markCompleted(env, key);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log({
      event: `${opLabel}_error`,
      level: "error",
      imei,
      error: msg,
      key,
    });
    await markFailed(env, key, msg);
  }
}

/**
 * Run the Stop Track handler under its lease (#259): claim the lease, run, then
 * release it whether the handler succeeded or failed. The run is also passed
 * to `waitUntil`, so if Garmin disconnects and the request is cancelled, the
 * handler keeps up to 30 s to finish its checkpoints and release the lease.
 * A failed claim is logged and the handler runs without a lease, as before.
 */
async function runStopTrack(
  event: GarminEvent,
  env: Env,
  key: string,
  watch: ProviderWatch | undefined,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  let claimed = false;
  try {
    await claimStopTrackLease(env, key);
    claimed = true;
  } catch (err) {
    log({
      event: "stop_track_lease_claim_failed",
      level: "warn",
      imei: event.imei,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const run = (async () => {
    try {
      await safeOrchestrate(
        "stop_track_handler",
        () => handleStopTrack(event, env, key, watch),
        env,
        key,
        event.imei,
      );
    } finally {
      if (claimed) await releaseStopTrackLease(env, key);
    }
  })();
  waitUntil?.(run);
  await run;
}

/**
 * Log a failed env check (#212): variable and rule names only, never values.
 * Level error, so it stands out from the routine warn-level drops.
 */
export function logEnvInvalid(path: string, problems: EnvProblem[]): void {
  log({
    event: "env_invalid",
    level: "error",
    path,
    variables: [...new Set(problems.map((p) => p.variable))],
    problems,
  });
}

/**
 * True for any message that looks like an attempt at `!call` (also `!call:`,
 * `!call2025550123`, `! call`, `!CALL`). Such text carries a phone number and a
 * private note and must never reach a log line. Logging only; dispatch is
 * unchanged.
 */
export function looksLikeCallAttempt(text: string): boolean {
  return /^\s*!\s*cal/i.test(text);
}

function logSafeFreeText(text: string | undefined | null): string | null {
  if (text == null) return null;
  return looksLikeCallAttempt(text) ? "[omitted: private call]" : text;
}

/**
 * Hono app factory. Lives in its own module so tests can call `makeApp()`
 * and drive the handler via `app.request(...)` without Miniflare.
 */
export function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  registerCallRoutes(app);

  app.get("/", (c) => c.text("TrailScribe α-MVP (Phase 0)"));

  // `env_ok` lets the operator confirm write-only secrets after a deploy or a
  // rotation without sending from the device (#212). The body says only
  // whether the env is valid; which variable failed goes to the log.
  app.get("/health", (c) => {
    const envCheck = checkEnv(c.env);
    if (!envCheck.ok) logEnvInvalid("/health", envCheck.problems);
    return c.json({
      ok: true,
      env: c.env.TRAILSCRIBE_ENV,
      timestamp: new Date().toISOString(),
      dry_run: typeof c.env.IPC_INBOUND_DRY_RUN === "string" && ipcInboundDryRun(c.env),
      env_ok: envCheck.ok,
    });
  });

  /**
   * Garmin IPC Outbound receiver.
   *
   * Per PRD §4, §5 + plan P1-01 + P1-13:
   *   1. Verify bearer token (static, configured on Garmin Portal Connect).
   *   2. Validate the env (`checkEnv`, #212); on failure log `env_invalid`
   *      and stop. Then parse body as Garmin V2 envelope.
   *   3. Per event: verify IMEI allowlist; compute idempotency key; on
   *      `status="completed"` replay short-circuit immediately. Other states
   *      (received/processing/failed) fall through; per-op `withCheckpoint`
   *      calls skip already-done sub-ops.
   *   4. Guard 1 — only `messageCode === 3` (Free Text) dispatches. SOS
   *      (`messageCode === 4`) is logged and dropped per PRD §1 ("not a
   *      safety system"). Position Reports (`messageCode === 0`) and other
   *      non-FT events are logged and dropped.
   *   5. Guard 2 — strip lat/lon when there's no GPS fix (Garmin fills zeros
   *      per Outbound v2.0.12 §Event Schema V2).
   *   6. Parse → orchestrate → reply via IPC Inbound. Errors at any step are
   *      logged and the Worker still returns 200, avoiding Garmin's retry
   *      cascade for app-level failures.
   */
  app.post("/garmin/ipc", async (c) => {
    const auth = c.req.header("x-outbound-auth-token");
    const expected = c.env.GARMIN_INBOUND_TOKEN;
    // Constant-time compare (#356). `!expected` is belt and braces: an unset
    // secret encodes to empty bytes, which only an empty header could match,
    // and `!auth` already rejects that.
    if (!auth || !expected || !(await constantTimeEqual(auth, expected))) {
      log({ event: "auth_fail", level: "warn", path: "/garmin/ipc" });
      return c.text("ok", 200);
    }

    // Read the raw text once so we can both parse it and capture a sample for
    // the ipc_received diagnostic. Parsing happens after capture so even an
    // un-parseable body is visible in logs.
    const rawBody = await c.req.text();
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      log({
        event: "bad_json",
        level: "warn",
        bodyBytes: rawBody.length,
        rawBodySample: "[omitted: malformed JSON]",
      });
      return c.text("ok", 200);
    }

    // Diagnostic: log envelope shape on every webhook POST so we can see what
    // Garmin actually sends. Counts events, lists top-level keys, and snapshots
    // the first 1KB of raw body. One log per webhook (low volume — Garmin IPC
    // batches per-device). Not gated on any flag — this is metadata about the
    // shape, not payload contents.
    log({
      event: "ipc_received",
      level: "info",
      bodyBytes: rawBody.length,
      version:
        typeof (body as { Version?: unknown })?.Version === "string"
          ? (body as { Version: string }).Version
          : null,
      topLevelKeys:
        body && typeof body === "object" && !Array.isArray(body)
          ? Object.keys(body as Record<string, unknown>)
          : [],
      eventsLength: Array.isArray((body as { Events?: unknown })?.Events)
        ? (body as { Events: unknown[] }).Events.length
        : null,
      rawBodySample:
        Array.isArray((body as GarminEnvelope)?.Events) &&
        (body as GarminEnvelope).Events.some(
          (e) => typeof e?.freeText === "string" && looksLikeCallAttempt(e.freeText),
        )
          ? "[omitted: private call]"
          : rawBody.slice(0, 1024),
    });

    logUnknownFields(body);

    // Env gate (#212). A malformed secret (a newline-damaged IMEI_ALLOWLIST, a
    // production dry-run) would otherwise degrade to "accept nothing" or "send
    // nothing" with no error. Stop here, after `ipc_received` has put the lost
    // message on record. Still 200: Garmin's retry escalator cannot repair
    // config, and a fault left for 5 days suspends the tenant (decision on #212).
    const envCheck = checkEnv(c.env);
    if (!envCheck.ok) {
      logEnvInvalid("/garmin/ipc", envCheck.problems);
      return c.text("ok", 200);
    }

    if (!isGarminEnvelope(body)) {
      log({ event: "bad_envelope", level: "warn" });
      return c.text("ok", 200);
    }

    const allow = imeiAllowSet(c.env);
    const origin = new URL(c.req.url).origin;
    const waitUntil = requestWaitUntil(c);
    let retry = false;
    for (const event of body.Events) {
      if ((await handleEvent(event, c.env, allow, origin, waitUntil)) === "retry") retry = true;
    }

    // The one exception to always-200 (#259): a Stop Track re-delivery that
    // found its event's lease live. Garmin's retry is the control; the other
    // events in this envelope are already done and replay as no-ops.
    if (retry) return c.text("retry", 503);
    return c.text("ok", 200);
  });

  /**
   * Replicate completion callback (#268). Authenticated by Replicate's
   * signature, not by the Garmin token. An invalid env answers 503 so
   * Replicate retries rather than losing the job.
   */
  app.post("/replicate/callback", async (c) => {
    const envCheck = checkEnv(c.env);
    if (!envCheck.ok) {
      logEnvInvalid("/replicate/callback", envCheck.problems);
      return c.text("env invalid", 503);
    }
    return handleReplicateCallback(c.req.raw, c.env, c.executionCtx);
  });

  return app;
}

/**
 * The request's `waitUntil`, bound to its execution context, or undefined when
 * there is none (tests, scripts). Hono 4.12's `executionCtx` getter throws when
 * absent. The returned function calls `waitUntil` as a method: workerd throws
 * "Illegal invocation" on a detached reference.
 */
function requestWaitUntil(c: {
  readonly executionCtx: ExecutionContext;
}): ((p: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return ctx ? (p) => ctx.waitUntil(p) : undefined;
  } catch {
    return undefined;
  }
}

async function handleEvent(
  incoming: GarminEvent,
  env: Env,
  allow: Set<string>,
  origin: string,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<"retry" | void> {
  const sender = incoming.imei ? resolveSenderImei(incoming.imei, allow) : null;
  if (!sender) {
    log({ event: "imei_not_allowed", level: "warn", imei: incoming.imei });
    return;
  }
  // From here on `event.imei` is one IMEI: the idempotency key, context,
  // ledger and reply recipient never see the comma-separated form (#282).
  const event: GarminEvent = sender === incoming.imei ? incoming : { ...incoming, imei: sender };
  if (event !== incoming) {
    log({
      event: "imei_multi",
      level: "info",
      imei: sender,
      imeiCount: incoming.imei.split(",").length,
      transportMode: incoming.transportMode ?? null,
    });
  }

  const watch = waitUntil ? makeProviderWatch(env, waitUntil) : undefined;
  const key = await idempotencyKey(event);

  if (event.mediaBytes || event.mediaId || event.mediaType || event.transcription) {
    logMediaEvent(event, key);
  }

  if (event.messageCode === 3 && /^!call(?:\s|$)/i.test((event.freeText ?? "").trim())) {
    const command = parseCommand(event.freeText ?? "");
    if (env.CALL_ENABLED !== "true" || command?.type !== "call") {
      await sendCallRefusal(
        env,
        key,
        event.imei,
        buildReply({
          body:
            env.CALL_ENABLED === "true"
              ? "Use !call <US number> <note>."
              : "Calls are not available.",
          env,
        }),
      );
      return;
    }
    let seen: unknown;
    try {
      seen = await readRecord(env, key);
    } catch {
      // Fail closed: without the replay check, admitting could dial twice.
      log({ event: "call_replay_check_failed", level: "error", key });
      return;
    }
    if (seen) {
      log({ event: "call_replay_skipped", key });
      return;
    }
    try {
      await admitCall(
        {
          key,
          imei: event.imei,
          eventAt: event.timeStamp,
          receivedAt: Date.now(),
          number: command.number,
          note: command.note,
        },
        env,
      );
      log({ event: "call_admitted", key });
    } catch (e) {
      const definite = e instanceof CallAdmissionRejected;
      log({
        event: "call_admission_failed",
        level: "error",
        key,
        reason: definite ? "rejected" : "unconfirmed",
      });
      await sendCallRefusal(
        env,
        key,
        event.imei,
        buildReply({
          body: definite
            ? "No call placed: request not accepted."
            : "Call request not confirmed; it may still run. Check before resending.",
          env,
        }),
      );
    }
    return;
  }

  const existing = await readRecord(env, key);
  if (existing?.status === "completed") {
    log({
      event: "idempotent_replay",
      level: "info",
      imei: event.imei,
      messageCode: event.messageCode,
      key,
    });
    return;
  }

  // Lease (#268): a job record means a paid prediction is outstanding for
  // this event; a re-delivery must never buy a second one. See src/core/jobs.ts.
  if (await jobBlocksRedelivery(env, key)) {
    log({
      event: "concurrent_replay_skipped",
      level: "info",
      imei: event.imei,
      messageCode: event.messageCode,
      key,
    });
    return;
  }

  // Stop Track lease (#259). A re-delivery while this event's handler may
  // still be running gets 503, not 200: the first request can have been
  // cancelled when Garmin gave up, leaving the lease behind with nothing to
  // finish the post, and a 200 would end Garmin's retries. The TTL
  // (STOP_TRACK_LEASE_TTL_SECONDS) bounds the 503s; the first retry after it
  // resumes from the checkpoints. Only mc 12 is ever answered 503.
  if (event.messageCode === 12) {
    const lease = await readStopTrackLease(env, key);
    if (lease) {
      log({
        event: "stop_track_lease_busy",
        level: "warn",
        imei: event.imei,
        messageCode: event.messageCode,
        key,
        leaseAgeMs: Date.now() - lease.startedAt,
      });
      return "retry";
    }
  }

  // First delivery (or partial-progress replay): seed/refresh the record.
  // Subsequent withCheckpoint calls and the terminal markCompleted/markFailed
  // overwrite this entry, preserving any completedOps/opResults from a prior
  // partial run. Other codes skip the seed: they finish in one step and are
  // completed below with a single write (KV allows about one write per second
  // per key, #259).
  if (!existing && (event.messageCode === 3 || event.messageCode === 12)) {
    await writeRecord(env, key, { status: "received", receivedAt: Date.now() });
  }

  if (event.messageCode !== 3) {
    // #201: Latch the device's current tracking interval whenever a tracking
    // event carries a nonzero change. Per Garmin IPC Outbound spec, the
    // intervalChange field is nonzero only on actual changes (0 = unchanged),
    // so most events flow past this no-op. Persisted in TS_TRACKS as
    // `track_interval:<imei>` and read by handleStopTrack's refusal branches
    // to surface a (interval: Xh) hint when the device autonomously bumped
    // to a long interval. Runs BEFORE the per-mc dispatch so the value is
    // visible to handleStopTrack on a mc=12 event whose own status carries
    // an intervalChange.
    // Diagnostic history for #201. `recordTrackInterval` below keeps a single
    // number and discards the rest of `status`, which is why the 2026-09-12
    // walking field test could not be explained: the device announced a
    // 14400 s interval two minutes into a walk on a unit set to 2 minutes, and
    // the payload that would say why was already gone.
    //
    // Recorded for every tracking message code, not just those with a nonzero
    // intervalChange — an mc 11 reporting 0 is itself evidence about what that
    // field means. mc 0 matters most of all: MapShare and the IPC Outbound
    // breadcrumb stream are independent, so capturing mc 0 here shows whether
    // the device transmitted position reports at all, regardless of what
    // reached MapShare.
    //
    // Best-effort: a diagnostic write must never fail the request path, or the
    // instrument becomes the outage.
    if (TRACKING_MESSAGE_CODES.has(event.messageCode)) {
      try {
        await recordTrackEvent(env, event.imei, event);
      } catch (err) {
        log({
          event: "track_event_record_failed",
          level: "warn",
          imei: event.imei,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Best-effort, like the history above: only the track record uses it (#400).
    if (TRACKING_MESSAGE_CODES.has(event.messageCode)) {
      try {
        await recordLowBattery(env, event);
      } catch (err) {
        log({
          event: "low_battery_record_failed",
          level: "warn",
          imei: event.imei,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const intervalChange = event.status?.intervalChange;
    if (typeof intervalChange === "number" && intervalChange > 0) {
      try {
        await recordTrackInterval(env, event.imei, intervalChange);
        log({
          event: "track_interval_recorded",
          level: "info",
          imei: event.imei,
          intervalSec: intervalChange,
          messageCode: event.messageCode,
          key,
        });
      } catch (err) {
        log({
          event: "track_interval_record_failed",
          level: "warn",
          imei: event.imei,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (event.messageCode === 4) {
      log({ event: "sos_received_ignored", level: "warn", imei: event.imei, key });
    } else if (event.messageCode === 12) {
      await runStopTrack(event, env, key, watch, waitUntil);
    } else if (event.messageCode === 10) {
      // Start Track — record the session's start timestamp so the next mc 12
      // (Stop Track) for this IMEI uses it as the MapShare KML query's d1
      // lower bound. Without this, closely-spaced sessions conflate.
      try {
        const result = await recordSessionStart(env, event.imei, event.timeStamp);
        if (result.status === "ignored") {
          // Out-of-order Start (#342): a same-timestamp Start after its Stop
          // stamped, or an older Start arriving after a newer open one.
          log({
            event: "track_session_start_ignored",
            level: "info",
            imei: event.imei,
            startedAt: event.timeStamp,
            reason: result.reason,
            key,
          });
        } else if (result.status === "resumed") {
          // A Start while a session is open: another leg of the same outing (#350).
          log({
            event: "track_session_resumed",
            level: "info",
            imei: event.imei,
            startedAt: result.startedAt,
            legStart: event.timeStamp,
            gapSeconds: result.gapSeconds,
            legCount: result.legCount,
            ...(result.droppedLegStart !== undefined
              ? { droppedLegStart: result.droppedLegStart }
              : {}),
            key,
          });
        } else {
          log({
            event: "track_session_start_recorded",
            level: "info",
            imei: event.imei,
            startedAt: event.timeStamp,
            key,
            ...(result.status === "unchanged" ? { unchanged: true } : {}),
          });
        }
      } catch (err) {
        log({
          event: "track_session_start_record_failed",
          level: "warn",
          imei: event.imei,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      const isTrack = TRACK_MESSAGE_CODES.includes(event.messageCode);
      log({
        event: "non_free_text",
        level: "info",
        imei: event.imei,
        messageCode: event.messageCode,
        key,
        // Diagnostic: when LOG_TRACK_PAYLOADS=true, attach the full tracking
        // event so a fixture can be reconstructed from logs. Silent-drop
        // policy is unchanged — this only affects the log line's content.
        ...(isTrack && logTrackPayloads(env) ? { payload: event } : {}),
      });
    }
    // Complete every non-Stop-Track code here (runStopTrack completes mc 12).
    // A 503 envelope (#259) is always re-delivered after the Stop Track has
    // finished. Without this, a replayed Start Track in it would re-create the
    // `track_start` record that the Stop just cleared, and reopen the session.
    // Best-effort, like the diagnostics above: never fail the request path.
    if (event.messageCode !== 12) {
      try {
        await markCompleted(env, key);
      } catch (err) {
        log({
          event: "event_complete_mark_failed",
          level: "warn",
          imei: event.imei,
          messageCode: event.messageCode,
          key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return;
  }

  const point = event.point;
  const hasFix = !!point && point.gpsFix !== 0 && !(point.latitude === 0 && point.longitude === 0);
  const lat = hasFix ? point.latitude : undefined;
  const lon = hasFix ? point.longitude : undefined;
  // Altitude was never extracted before #235, so the image prompt's
  // altitude/local-time clauses had no data behind them.
  const altitude = hasFix ? point.altitude : undefined;

  // Intercept policy (PRD §8 D10): silent-drop messages that don't begin with
  // `!` so casual operator traffic to friends/family is invisible to TrailScribe.
  // `!`-prefixed unknowns still receive "Try !help" so command typos remain
  // recoverable. See #122. A known verb without its argument gets that verb's
  // usage line instead (#294).
  const trimmed = (event.freeText ?? "").trim();
  if (!trimmed.startsWith("!")) {
    log({
      event: "intercept_skipped",
      level: "info",
      imei: event.imei,
      reason: "non-command",
      freeTextPreview: logSafeFreeText(trimmed)?.slice(0, 80) ?? null,
      key,
    });
    await markCompleted(env, key);
    return;
  }

  const command = parseCommand(trimmed);
  const hint = command ? undefined : usageHint(trimmed);
  if (hint) {
    // A known verb with a missing or malformed argument gets that verb's usage
    // line, not "Unknown command" (#294).
    log({
      event: "parse_usage",
      level: "info",
      imei: event.imei,
      verb: hint.verb,
      freeText: logSafeFreeText(event.freeText),
      key,
    });
    await sendPagesWithCheckpoint(env, key, event.imei, buildReply({ body: hint.text, env }));
    await markCompleted(env, key);
    return;
  }
  if (!command) {
    log({
      event: "parse_unknown",
      level: "info",
      imei: event.imei,
      freeText: logSafeFreeText(event.freeText),
      key,
    });
    const messages = buildReply({ body: "Unknown command. Try !help", env });
    await sendPagesWithCheckpoint(env, key, event.imei, messages);
    await markCompleted(env, key);
    return;
  }

  let result: OrchestrateResult;
  try {
    result = await orchestrate(command, {
      env,
      imei: event.imei,
      lat,
      lon,
      altitude,
      timeStamp: event.timeStamp,
      idemKey: key,
      origin,
      watch,
    });
    log({
      event: "orchestrate_ok",
      level: "info",
      imei: event.imei,
      cmd: command.type,
      key,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log({
      event: "orchestrate_error",
      level: "error",
      imei: event.imei,
      cmd: command.type,
      error: msg,
      key,
    });
    await markFailed(env, key, msg);
    const errMessages = buildReply({ body: `Error: ${msg.slice(0, 80)}`, env });
    // Still try to deliver the error reply to the user, but don't mark
    // completed — replay will retry orchestrate.
    await sendPagesWithCheckpoint(env, key, event.imei, errMessages);
    return;
  }

  if (isDeferred(result)) {
    // The reply comes from the provider callback (#268); no markCompleted here.
    log({
      event: "orchestrate_deferred",
      level: "info",
      imei: event.imei,
      cmd: command.type,
      key,
    });
    return;
  }

  await deliverCommandResult(env, key, event.imei, result);
}

/**
 * Message codes that describe a tracking session: 0 position report,
 * 10 Start Track, 11 Track Interval, 12 Stop Track. Free text (3) and SOS (4)
 * are deliberately excluded — they carry no tracking telemetry.
 */
const TRACKING_MESSAGE_CODES = new Set([0, 10, 11, 12]);

/**
 * Log the metadata of a V4 media event (#282) — never the bytes or the
 * transcription text, which may be private. Feeds the device probes in #284:
 * what the paired phone actually sends, over which transport, and how big.
 */
function logMediaEvent(event: GarminEvent, key: string): void {
  log({
    event: "media_event",
    level: "info",
    imei: event.imei,
    messageCode: event.messageCode,
    transportMode: event.transportMode ?? null,
    mediaType: event.mediaType ?? null,
    mediaId: event.mediaId ?? null,
    mediaBytesLength: event.mediaBytes ? base64DecodedLength(event.mediaBytes) : 0,
    transcriptionLength: event.transcription?.length ?? 0,
    key,
  });
}

/** Byte length a Base64 string decodes to, computed without decoding it. */
function base64DecodedLength(b64: string): number {
  const clean = b64.replace(/\s/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

/** One line when the body has fields the code does not know (#399): names and kinds, never values. */
function logUnknownFields(body: unknown): void {
  try {
    const unknown = findUnknownFields(body);
    if (unknown) log({ event: "ipc_unknown_fields", level: "warn", ...unknown });
  } catch {
    // A diagnostic must never fail the request path. The error text is left out: it could quote the body.
    log({ event: "ipc_unknown_fields_failed", level: "warn" });
  }
}

function isGarminEnvelope(body: unknown): body is GarminEnvelope {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { Version?: unknown }).Version === "string" &&
    Array.isArray((body as { Events?: unknown }).Events)
  );
}

/** Replay-guard lifetime for a refused or failed `!call`: 7 days (PRD D13), past Garmin's retry window. */
const CALL_TOMBSTONE_TTL_SECONDS = 7 * 86400;

/**
 * Reply to a refused or failed `!call` (#340). One KV write per key claims the
 * reply and tombstones the event for 7 days, before the send: a failed send
 * still blocks a later admission, and KV's one-write-per-second-per-key limit
 * is not hit. The send is at-most-once (`retryPolicy: "none"`), like the
 * coordinator's result reply, so an ambiguous failure is never repeated. A
 * redelivery that finds the record sends nothing. Never throws.
 */
async function sendCallRefusal(
  env: Env,
  key: string,
  imei: string,
  pages: string[],
): Promise<void> {
  try {
    if (await readRecord(env, key)) return;
  } catch {
    // Fail open for a refusal text: the worst case is one repeated refusal.
  }
  try {
    const now = Date.now();
    await writeRecord(
      env,
      key,
      {
        status: "completed",
        receivedAt: now,
        completedAt: now,
        completedOps: ["reply"],
        opResults: { reply: { claimedAt: now } },
      },
      CALL_TOMBSTONE_TTL_SECONDS,
    );
  } catch {
    log({ event: "call_tombstone_failed", level: "error", key });
  }
  try {
    await deliver(imei, { pages }, env, { key, retryPolicy: "none" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log({ event: "reply_send_failed", level: "error", key, imei, error: msg });
  }
}
