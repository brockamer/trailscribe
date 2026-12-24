import type { CommandResult, ParsedCommand } from "../types.js";
import type { OrchestratorContext } from "../orchestrator.js";
import { reverseGeocode } from "../../adapters/location/geocode.js";
import { currentWeatherDetail } from "../../adapters/location/weather.js";
import { generateNarrative } from "../narrative.js";
import { type CivilTimeInfo, localTimeOfDay } from "../localtime.js";
import { publishPost } from "../../adapters/publish/github-pages.js";
import { recordTransaction } from "../ledger.js";
import { appendEvent } from "../context.js";
import { recordPostForOpenTrack } from "../tracking.js";
import { withCheckpoint, markFailed } from "../idempotency.js";
import { BUDGET_REJECTION_MESSAGE, ESTIMATED_POST_TOKENS, checkBudget } from "../budget.js";
import { log } from "../../adapters/logging/worker-logs.js";

type PostCommand = Extract<ParsedCommand, { type: "post" }>;

export interface HandlePostContext extends OrchestratorContext {
  idemKey: string;
}

/**
 * `!post <note>` end-to-end pipeline (plan P1-16).
 *
 * Composes geocode + weather + narrative + publish + ledger + context-append +
 * reply-build. All side-effecting steps go through `withCheckpoint` so a Garmin
 * webhook replay (post-200, pre-`markCompleted`) skips the expensive ones —
 * we don't republish the blog or burn another OpenRouter call.
 *
 * Skip strategy when no GPS fix:
 *   - geocode + weather are skipped entirely (returning `undefined`).
 *   - narrative receives no `placeName` / `weather` / `lat` / `lon`, so its
 *     prompt omits those lines (no fabricated location detail).
 *   - reply body has no map links (handled by `buildReply` upstream when
 *     `result.lat` / `result.lon` are undefined).
 *
 * On any per-step failure we `markFailed` and return a short error reply; the
 * orchestrator + app.ts will deliver it to the user. A subsequent retry from
 * Garmin re-enters this handler; `withCheckpoint` short-circuits already-done
 * ops so retries cost nothing extra.
 */
export async function handlePost(cmd: PostCommand, ctx: HandlePostContext): Promise<CommandResult> {
  const { env, imei, lat, lon, idemKey } = ctx;

  const budget = await checkBudget(env, ESTIMATED_POST_TOKENS);
  if (!budget.allowed) {
    log({
      event: "post_budget_rejected",
      level: "warn",
      imei,
      remaining: budget.remaining,
    });
    return { body: BUDGET_REJECTION_MESSAGE };
  }

  const hasGps = lat !== undefined && lon !== undefined;

  let placeName: string | undefined;
  let weather: string | undefined;
  let civil: CivilTimeInfo | undefined;
  if (hasGps) {
    const [placeResult, weatherResult] = await Promise.allSettled([
      reverseGeocode(lat, lon, env),
      currentWeatherDetail(lat, lon, env),
    ]);
    if (placeResult.status === "fulfilled") placeName = placeResult.value;
    else
      log({
        event: "post_geocode_failed",
        level: "warn",
        imei,
        error:
          placeResult.reason instanceof Error
            ? placeResult.reason.message
            : String(placeResult.reason),
      });
    if (weatherResult.status === "fulfilled") {
      weather = weatherResult.value.text;
      civil = weatherResult.value.civil;
    } else
      log({
        event: "post_weather_failed",
        level: "warn",
        imei,
        error:
          weatherResult.reason instanceof Error
            ? weatherResult.reason.message
            : String(weatherResult.reason),
      });
  }

  // One time-of-day derivation, shared with `!postimg`'s image prompt (#240).
  const localTime =
    ctx.timeStamp !== undefined && lon !== undefined
      ? localTimeOfDay(ctx.timeStamp, lon, civil)
      : undefined;

  let narrative: Awaited<ReturnType<typeof generateNarrative>>;
  try {
    narrative = await withCheckpoint(env, idemKey, "narrative", () =>
      generateNarrative({
        watch: ctx.watch,
        note: cmd.note,
        placeName,
        weather,
        localTime: localTime?.text,
        isNight: localTime?.isNight,
        clockKnown: localTime?.clockKnown,
        env,
      }),
    );
  } catch (err) {
    return failPipeline(env, idemKey, "narrative", err);
  }

  // Bare-!post fallback (#124): if the LLM produced nothing usable from the
  // metadata-only prompt (e.g. no GPS fix and no place/weather to ground it),
  // synthesize a minimal narrative so the pipeline still produces a journal
  // post. Schema validation already rejects empty title/haiku/body, so this
  // branch is defensive — it triggers only on the title-only edge case where
  // the model returned bare metadata echo.
  if (cmd.note === undefined && narrative.title.trim().length === 0) {
    const fallbackTitle = placeName ? `Posted from ${placeName}` : "Posted from the field";
    narrative = {
      ...narrative,
      title: fallbackTitle,
      haiku: narrative.haiku || fallbackTitle,
      body: narrative.body || fallbackTitle,
    };
  }

  // Bill the LLM call that already happened, BEFORE attempting to publish
  // (#213). recordTransaction used to run after the publish try/catch, so a
  // failed publish silently lost the record of spend the provider had already
  // charged for — under-reporting `!cost` and leaving the budget gate blind.
  // `tracking.ts` has always done it in this order.
  try {
    await recordTransaction({
      command: "post",
      usage: narrative.usage,
      env,
    });
  } catch (err) {
    log({
      event: "post_ledger_write_failed",
      level: "warn",
      imei,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let publishResult: Awaited<ReturnType<typeof publishPost>>;
  try {
    publishResult = await withCheckpoint(env, idemKey, "publish", () =>
      publishPost({
        title: narrative.title,
        haiku: narrative.haiku,
        body: narrative.body,
        lat,
        lon,
        placeName,
        weather,
        words: cmd.note,
        utcOffsetSeconds: civil?.utcOffsetSeconds,
        env,
      }),
    );
  } catch (err) {
    return failPipeline(env, idemKey, "publish", err);
  }

  await recordPostForOpenTrack(env, imei, {
    id: idemKey,
    sentAt: ctx.timeStamp ?? Date.now(),
    title: narrative.title,
    url: publishResult.url,
    caption: cmd.note,
    ...(publishResult.homeHint ? { homeHint: true } : {}),
  });

  // Context append is best-effort: a failure here doesn't block the user
  // reply (which is what they actually care about).

  try {
    await appendEvent(
      imei,
      {
        timestamp: Date.now(),
        lat,
        lon,
        command_type: "post",
        free_text: cmd.note ?? "",
      },
      env,
    );
  } catch (err) {
    log({
      event: "post_context_append_failed",
      level: "warn",
      imei,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return { body: `Posted: ${narrative.title}`, journalUrl: publishResult.url };
}

async function failPipeline(
  env: HandlePostContext["env"],
  idemKey: string,
  step: "narrative" | "publish",
  err: unknown,
): Promise<CommandResult> {
  const msg = err instanceof Error ? err.message : String(err);
  log({ event: `post_${step}_failed`, level: "error", error: msg });
  await markFailed(env, idemKey, `${step}: ${msg}`);
  return { body: `Error: ${msg.slice(0, 80)}` };
}
