import { z } from "zod";
import type { Env } from "../env.js";
import { chatCompletion } from "../adapters/ai/openrouter.js";
import { log } from "../adapters/logging/worker-logs.js";
import type { LedgerUsage } from "./ledger.js";
import type { ProviderWatch } from "./types.js";
import { localMoment, type LocalMoment } from "./localtime.js";
import {
  plainWeather,
  spokenDuration,
  spokenFeet,
  spokenMiles,
  knownPlace,
} from "./plain-words.js";
import { withoutDoors } from "./home-hint.js";
import {
  outingSeconds,
  stayedPut,
  type RouteShape,
  type SamplingAssessment,
  type TrackMetrics,
} from "./track-metrics.js";
import type { ActivityKind, ActivityPart } from "./activity.js";
import type { TrackPromptNote, TrackPromptPost } from "./track-notes.js";
import { kmToMi, mToFt } from "./units.js";

/**
 * Narrative module — composes a `!post` event into a structured blog post via
 * the configured LLM (P1-04: model + base URL come from env, defaulting to
 * `anthropic/claude-opus-5.5` on OpenRouter, #263).
 *
 * The orchestrator (P1-16) calls `generateNarrative(input)` once per `!post`,
 * gets back `{ title, haiku, body, usage }`, and:
 *   - feeds `title` + a short summary into the device reply (≤ 160 chars);
 *   - feeds the full `body` (+ frontmatter using title/haiku) into the journal
 *     publish (P1-08).
 *
 * Token usage from the OpenRouter response is propagated as-is — we never use
 * character-count proxies (drift over time, undercounts on multi-byte text).
 */
export interface NarrativeInput {
  /**
   * The user's note text from `!post <note>`. Omitted for bare `!post` (#124),
   * in which case the LLM writes from the enrichment facts alone, with the
   * no-words system prompt.
   */
  note?: string;
  /** Reverse-geocoded place name (P1-09). Optional — omitted prompt when absent. */
  placeName?: string;
  /** Weather summary (P1-10). Optional — omitted prompt when absent. */
  weather?: string;
  /**
   * Local time of day from `localTimeOfDay()`: the civil clock time, e.g.
   * `"03:28 — night"`, or the period alone (`"night"`) when no UTC offset is
   * known (#274). Must be the same value the image prompt receives, so a bare
   * post's text and its image agree on the hour (#240). Omitted prompt line
   * when absent.
   */
  localTime?: string;
  /** True when `localTime` is in the night band; adds an explicit darkness line. */
  isNight?: boolean;
  /**
   * True only when `localTime` is a civil clock time. Otherwise (false or
   * omitted) the prompt line tells the model no clock time is known, so it
   * cannot invent one (#274). Omitted defaults to unknown on purpose: a caller
   * that forgets the flag must not turn an estimate back into a stated time.
   */
  clockKnown?: boolean;
  env: Env;
  /** Credit watch for this request; absent outside a request (#272). */
  watch?: ProviderWatch;
}

export interface NarrativeOutput {
  title: string;
  haiku: string;
  body: string;
  usage: LedgerUsage;
}

/** JSON-schema enforced by the LLM provider's structured-output mode. */
const POST_NARRATIVE_SCHEMA = {
  name: "narrative",
  strict: true,
  schema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 60 },
      haiku: { type: "string", maxLength: 110 },
      body: { type: "string", maxLength: 500 },
    },
    required: ["title", "haiku", "body"],
    additionalProperties: false,
  },
} as const;

const PostContentSchema = z.object({
  title: z.string().min(1).max(60),
  haiku: z.string().min(1).max(110),
  body: z.string().min(1).max(500),
});

/**
 * The one voice all journal writing uses (#393). Each system prompt is this
 * plus one tail: a post with words, a post without, or an outing.
 */
const JOURNAL_VOICE = [
  "You keep an outdoor journal, and you are writing in it at the end of the day. You were there. Below is what you know: FACTS, and YOUR WORDS when you typed any along the way.",
  "",
  "VOICE",
  '- First person. Say "I", and let many sentences drop the subject ("Set out late."). Say "we" only when YOUR WORDS mention company.',
  "- Clipped, plain and dry. Concrete words, short sentences, fragments. Understate.",
  "- One or two figures of speech, each resting on something true below.",
  "- Write about the day: the ground, the weather, the hours, your body. How any of it was measured or written down is not part of the day.",
  "- Start in the middle of things. Stop on one of the facts, plainly said: not on a closing gesture, a summary, a lesson or advice.",
  "",
  "TRUTH",
  "- Everything in FACTS and YOUR WORDS is true.",
  "- You may say how those facts feel: that heat, cold or wind, the light or dark of that hour, legs after a real climb on foot. No aches, stiffness or pain unless YOUR WORDS mention them.",
  "- Add nothing else. No people, animals, plants, landmarks, roads, views, sounds or smells. No clothes or gear. No stops, pauses, gestures or small actions, and no events, thoughts, reasons or destinations that are not below.",
  "- Retell YOUR WORDS, never quote them. Keep the meaning and the attitude, change the wording. Keep them small: add no detail around them, and where they are unclear, say less instead of guessing.",
  '- Never say or hint that a place is home, or where you live or sleep, unless YOUR WORDS say so. An outing starts and ends at a place: write "Set out" or "Out", never "Out the door" or "door to door".',
  "- The weather is one reading at one moment. Do not stretch it over the whole day.",
  "- Light and sky agree with the local time: at night it is dark. Give a clock time only when FACTS gives one and the hour matters.",
  "- Last, check each sentence. If it tells something you did, saw or had, and that is not below, cut it. A short true entry beats a full one.",
  "",
  "NUMBERS",
  "- Three at most, rounded, the way people say them aloud. US units only: miles, feet, °F. No speeds unless YOUR WORDS give one.",
  "",
  "FORM",
  "- Answer with one JSON object that fits the schema, and no text around it.",
  '- "title": 60 characters or fewer. What you would write under a photo of the day. No emoji.',
  '- "haiku": exactly three lines separated by newlines, 5/7/5 syllables, 110 characters or fewer in total. One image from the facts, no numbers.',
].join("\n");

const POST_WITH_WORDS = [
  "This entry is one moment, and YOUR WORDS are the heart of it. Bring in the place, the hour or the weather only where they add to it.",
  '- "body": at most 500 characters.',
].join("\n");

const POST_NO_WORDS = [
  "This entry is one moment, and you typed nothing. Describe where you are, the hour and the weather, in two to four short sentences. Fewer is fine. Do not guess what you were doing there.",
  '- "body": at most 300 characters.',
].join("\n");

/** True of a whole outing's time; replaced when parked time is left out of it (#344). */
const TIME_OUT_WHOLE = "Time out runs from start to finish, stops included.";
const TIME_OUT_LESS_PARKED =
  "Time out does not count the stopped time FACTS gives; the start and finish times do.";

const OUTING = [
  "This entry covers the time from setting out to finishing, told in the order it happened.",
  "- Length follows the day. A drive, run or walk of an hour or less gets one paragraph of two to four sentences. So does a longer one with little to tell. A big day, or one with YOUR WORDS, gets up to three short paragraphs.",
  "- Write it as the Activity in FACTS: a drive reads like a drive, a run like a run, a hike like a hike. Let the verbs, the pace and what the body is doing fit it, and add no events to it. Several parts: tell each as what it was, in that order, with its own figures only.",
  "- YOUR WORDS decide the activity when they say what you were doing, also where the Activity says something else or is not known: write what they say. Only when the facts make that impossible, such as a walk of hundreds of miles, name no activity at all.",
  '- "on foot" may be called a walk, not a hike or a run. When YOUR WORDS do not settle an Activity that is not known, or not on foot, say only that you were out or covered ground. Do not name one, hint at one, or say that it is not known. Pass over a stretch not known.',
  '- "ending back at the start" is all that is known about the route: do not call it a loop, a circuit or an out-and-back. Without it, do not say you got back, came home or returned.',
  `- ${TIME_OUT_WHOLE} Never call it time spent driving, running or walking.`,
  "- Work each of YOUR WORDS in where it belongs in the day. Do not list them.",
  "- If FACTS says the distance is not known, leave distance out and do not mention that it is missing. A stretch you know nothing about says nothing about what you did: say you stopped, rested or waited only when YOUR WORDS do.",
  "- If FACTS says you stayed in one place, write two or three sentences about the place, the weather and how long. That is the whole entry.",
  '- "body": at most 1200 characters.',
].join("\n");

/** Model used when `LLM_MODEL` is empty (#263). */
const DEFAULT_MODEL = "anthropic/claude-opus-5.5";

/**
 * Output caps (#263). The model is a reasoning model: its hidden reasoning tokens
 * (180–560 per narrative call, measured) count against `max_tokens`, and a call
 * that hits the cap returns truncated, non-JSON content. At 600, 3 of 16 post
 * calls failed that way. The largest observed post completion was 725 tokens; a
 * track completion was 974, and a full 3,000-character body adds about 750 more.
 * No `reasoning` parameter is sent, so the caps stay harmless on a non-reasoning
 * model and a rollback is `LLM_MODEL` alone. Do not lower these.
 */
const POST_MAX_TOKENS = 2000;
const TRACK_MAX_TOKENS = 3000;

export class NarrativeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "NarrativeError";
  }
}

interface RunNarrativeCallOpts<T> {
  env: Env;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  responseSchema: { name: string; strict: true; schema: object };
  zodSchema: z.ZodType<T>;
  maxTokens: number;
  diagKind: "post" | "track";
  watch?: ProviderWatch;
}

/**
 * Shared OpenRouter call + response handling for both `!post` and tracking
 * narrative variants. Owns: chatCompletion invocation, missing-content
 * diagnostics, JSON.parse error wrapping, zod validation, usage extraction.
 *
 * Callers supply variant-specific prompts, schemas, and `diagKind` literal so
 * a failed call can be traced back to the originating pipeline in logs.
 */
async function runNarrativeCall<T>(
  opts: RunNarrativeCallOpts<T>,
): Promise<{ data: T; usage: NarrativeOutput["usage"] }> {
  const response = await chatCompletion({
    req: {
      model: opts.model,
      messages: [
        { role: "system", content: opts.systemPrompt },
        { role: "user", content: opts.userPrompt },
      ],
      response_format: { type: "json_schema", json_schema: opts.responseSchema },
      temperature: 0.7,
      max_tokens: opts.maxTokens,
    },
    env: opts.env,
    watch: opts.watch,
    label: `narrative_${opts.diagKind}`,
  });

  const content = response.choices[0]?.message?.content;
  if (typeof content !== "string" || content.length === 0) {
    const choice0 = response.choices[0];
    log({
      event: "narrative_diag",
      level: "warn",
      diag: {
        kind: opts.diagKind,
        model: opts.model,
        choicesLen: response.choices.length,
        finishReason: choice0?.finish_reason ?? null,
        messageKeys: choice0?.message ? Object.keys(choice0.message) : [],
        contentType: typeof choice0?.message?.content,
        contentLen:
          typeof choice0?.message?.content === "string" ? choice0.message.content.length : 0,
        usage: response.usage ?? null,
      },
    });
    // chatCompletion already retried a filtered answer once (#270). The post,
    // postimg and track replies show this message, so name the cause.
    if (choice0?.finish_reason === "content_filter") {
      throw new NarrativeError("LLM answer blocked by the provider's filter.");
    }
    throw new NarrativeError(
      opts.diagKind === "track"
        ? "LLM returned no content for track narrative"
        : "LLM returned no content",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    throw new NarrativeError(`LLM returned non-JSON content: ${content.slice(0, 120)}`, {
      cause: e,
    });
  }

  const validated = opts.zodSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new NarrativeError(
      opts.diagKind === "track"
        ? `Track narrative failed schema: ${issues}`
        : `LLM output failed schema: ${issues}`,
    );
  }

  return {
    data: validated.data,
    usage: {
      prompt_tokens: response.usage.prompt_tokens,
      completion_tokens: response.usage.completion_tokens,
      cost_usd: response.usage.cost,
    },
  };
}

export async function generateNarrative(input: NarrativeInput): Promise<NarrativeOutput> {
  const userPrompt = buildUserPrompt(input);
  const systemPrompt = `${JOURNAL_VOICE}\n\n${hasNote(input) ? POST_WITH_WORDS : POST_NO_WORDS}`;

  const { data: raw, usage } = await runNarrativeCall({
    env: input.env,
    model: input.env.LLM_MODEL || DEFAULT_MODEL,
    systemPrompt,
    userPrompt,
    responseSchema: POST_NARRATIVE_SCHEMA,
    zodSchema: PostContentSchema,
    maxTokens: POST_MAX_TOKENS,
    diagKind: "post",
    watch: input.watch,
  });

  return {
    title: withoutDoors(raw.title),
    haiku: withoutDoors(raw.haiku),
    body: withoutDoors(raw.body),
    usage,
  };
}

/** True when the post came with a non-blank note (bare posts have none). */
function hasNote(input: NarrativeInput): boolean {
  return input.note !== undefined && input.note.trim().length > 0;
}

/**
 * The post's facts and words. A fact that is absent (no GPS fix, a failed
 * geocode or weather lookup) gets no line, never a placeholder that would steer
 * the model toward invented detail. Coordinates are never sent (#393).
 */
function buildUserPrompt(input: NarrativeInput): string {
  const lines: string[] = ["FACTS"];
  const placeName = knownPlace(input.placeName);
  if (placeName !== undefined) lines.push(`Place: ${placeName}`);
  const weather = plainWeather(input.weather);
  if (weather !== undefined) lines.push(`Weather, one reading: ${weather}`);

  if (input.localTime !== undefined && input.localTime.length > 0) {
    lines.push(
      input.clockKnown === true
        ? `Local time: ${input.localTime}`
        : `Local time: ${input.localTime} (clock time unknown — state no clock time)`,
    );
    if (input.isNight) lines.push("It is dark outside: no daylight, sunset or evening light.");
  }

  if (hasNote(input)) lines.push("", "YOUR WORDS", `- ${input.note}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Track-session narrative (Task 3.3)
// ---------------------------------------------------------------------------

export interface TrackNarrativeInput {
  metrics: TrackMetrics;
  /** When `undersampled`, the prompt carries no distance or climbing (#230, #393). */
  sampling?: SamplingAssessment;
  /** What the outing was, in order, from `outingParts`; empty or absent when the track does not say. */
  activity?: readonly ActivityPart[];
  startPlace?: string;
  endPlace?: string;
  /** One reading at the finish. */
  weatherSummary?: string;
  /** Local time at the first and last fix. */
  start?: LocalMoment;
  end?: LocalMoment;
  /**
   * Offset for the clock times beside notes and captions. Set only when start
   * and finish share one; absent, the words keep their order without times.
   */
  wordsUtcOffsetSeconds?: number;
  env: Env;
  /** Credit watch for this request; absent outside a request (#272). */
  watch?: ProviderWatch;
  /** In-window `!note` texts, oldest first (#300). */
  notes?: readonly TrackPromptNote[];
  /** `!post`/`!postimg` posts published in the window, oldest first (#300). */
  posts?: readonly TrackPromptPost[];
}

const TRACK_NARRATIVE_SCHEMA = {
  name: "track_narrative",
  strict: true,
  schema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 60 },
      haiku: { type: "string", maxLength: 110 },
      body: { type: "string", maxLength: 1200 },
    },
    required: ["title", "haiku", "body"],
    additionalProperties: false,
  },
} as const;

// The cap is above the asked 1200 so an overlong body publishes rather than
// failing a post sent from the field.
const TrackContentSchema = z.object({
  title: z.string().min(1).max(60),
  haiku: z.string().min(1).max(110),
  body: z.string().min(1).max(3000),
});

/**
 * Generate a structured journal-post narrative from a closed tracking session.
 * Returns the same `NarrativeOutput` shape as `generateNarrative` so the
 * publish layer can treat both alike.
 */
export async function generateTrackNarrative(input: TrackNarrativeInput): Promise<NarrativeOutput> {
  const outing =
    parkedSeconds(input.metrics) > 0
      ? OUTING.replace(TIME_OUT_WHOLE, TIME_OUT_LESS_PARKED)
      : OUTING;
  const { data: raw, usage } = await runNarrativeCall({
    env: input.env,
    model: input.env.LLM_MODEL || DEFAULT_MODEL,
    systemPrompt: `${JOURNAL_VOICE}\n\n${outing}`,
    userPrompt: buildTrackPrompt(input),
    responseSchema: TRACK_NARRATIVE_SCHEMA,
    zodSchema: TrackContentSchema,
    maxTokens: TRACK_MAX_TOKENS,
    diagKind: "track",
    watch: input.watch,
  });

  return {
    title: withoutDoors(raw.title),
    haiku: withoutDoors(raw.haiku),
    body: withoutDoors(raw.body),
    usage,
  };
}

const ACTIVITY_WORDS: Record<ActivityKind, string> = {
  drive: "a drive",
  flight: "a flight",
  vehicle: "not on foot, or not all of it (on what is not known)",
  run: "a run",
  hike: "a hike",
  "on foot": "on foot",
  unknown: "a stretch not known",
};

/** Share of the outing's distance one part must cover to carry its totals. */
const WHOLE_OUTING_SHARE = 0.85;

const ON_FOOT: readonly ActivityKind[] = ["run", "hike", "on foot"];

/**
 * The outing's parts in order. Each part on foot carries its own figures when
 * the outing's totals describe more than that part.
 */
function activityWords(
  parts: readonly ActivityPart[],
  whole: boolean,
  undersampled: boolean,
): string {
  if (parts.length === 0) return "not known";
  return parts
    .map((p) => {
      const name = ACTIVITY_WORDS[p.kind];
      if (whole || p.seconds === undefined) return name;
      const climb = p.gainM === undefined ? undefined : spokenFeet(mToFt(p.gainM));
      const own = [
        spokenDuration(p.seconds),
        undersampled || p.distanceKm === undefined ? undefined : spokenMiles(kmToMi(p.distanceKm)),
        undersampled || climb === undefined ? undefined : `${climb} of climbing`,
      ].filter(Boolean);
      return `${name} (${own.join(", ")})`;
    })
    .join(", then ");
}

/**
 * `routeShape` cannot tell a loop from a retraced path, so both closed shapes
 * read the same. "point-to-point" only means the ends are over 100 m apart, so
 * it claims nothing; From and To cover a real one-way trip.
 */
const SHAPE_WORDS: Record<RouteShape, string | undefined> = {
  "point-to-point": undefined,
  "out-and-back": "ending back at the start",
  loop: "ending back at the start",
  stationary: undefined,
};

/** Seconds of the span that the outing's stated time leaves out (#344). */
function parkedSeconds(m: TrackMetrics): number {
  return m.durationSeconds - outingSeconds(m);
}

function buildTrackPrompt(input: TrackNarrativeInput): string {
  const m = input.metrics;
  const stayed = stayedPut(m);
  const parts = input.activity ?? [];
  // One part speaks for the outing's totals only when it covers nearly all of the way.
  const only = parts.length === 1 ? parts[0] : undefined;
  const whole =
    only !== undefined &&
    (only.distanceKm === undefined || only.distanceKm >= WHOLE_OUTING_SHARE * m.distanceKm);
  const lines: string[] = ["FACTS"];

  if (stayed) {
    lines.push("Stayed in one place.");
  } else {
    lines.push(`Activity: ${activityWords(parts, whole, input.sampling?.undersampled ?? false)}`);
    const shape = SHAPE_WORDS[m.routeShape];
    if (shape !== undefined) lines.push(`Route: ${shape}`);
  }

  const startPlace = knownPlace(input.startPlace);
  const endPlace = knownPlace(input.endPlace);
  if (stayed || startPlace === endPlace) {
    const place = endPlace || startPlace;
    if (place) lines.push(`Place: ${place}`);
  } else {
    if (startPlace) lines.push(`From: ${startPlace}`);
    if (endPlace) lines.push(`To: ${endPlace}`);
  }

  const { start, end } = input;
  if (start) lines.push(`${stayed ? "There from" : "Set out"}: ${momentWords(start, true)}`);
  if (end) {
    const label = stayed ? "There until" : "Finished";
    lines.push(`${label}: ${momentWords(end, end.dayKey !== start?.dayKey)}`);
  }
  lines.push(`${stayed ? "Time there" : "Time out"}: ${spokenDuration(outingSeconds(m))}`);
  const parked = parkedSeconds(m);
  if (parked > 0)
    lines.push(`Not counted in Time out: ${spokenDuration(parked)} stopped, all stops together.`);

  if (!stayed) {
    if (input.sampling?.undersampled) {
      lines.push("Distance: not known.");
    } else {
      const label = parts.length > 0 && !whole ? "Distance, all parts together" : "Distance";
      lines.push(`${label}: ${spokenMiles(kmToMi(m.distanceKm))}`);
      // Climbing is something you do on foot. A road's climb, or a total over
      // several parts, would read as legwork.
      if (whole && only && ON_FOOT.includes(only.kind)) {
        const up = spokenFeet(mToFt(m.elevation.gainM));
        const down = spokenFeet(mToFt(m.elevation.lossM));
        if (up) lines.push(`Climbing: ${up}`);
        if (down) lines.push(`Descent: ${down}`);
      }
    }
  }

  const weather = plainWeather(input.weatherSummary);
  if (weather !== undefined) lines.push(`Weather, one reading at the finish: ${weather}`);

  const posts = input.posts ?? [];
  const titles = posts.filter((p) => p.caption === undefined).map((p) => p.title);
  if (titles.length > 0) lines.push(`Entries already posted along the way: ${titles.join("; ")}`);

  const words = [
    ...(input.notes ?? []).map((n) => ({ sentAt: n.sentAt, text: n.text, posted: false })),
    ...posts.flatMap((p) =>
      p.caption === undefined ? [] : [{ sentAt: p.sentAt, text: p.caption, posted: true }],
    ),
  ].sort((a, b) => a.sentAt - b.sentAt);
  if (words.length > 0) {
    lines.push("", "YOUR WORDS");
    const offset = input.wordsUtcOffsetSeconds;
    for (const w of words) {
      const clock =
        offset === undefined
          ? undefined
          : localMoment(w.sentAt, 0, { utcOffsetSeconds: offset }).clock;
      const label = [clock, w.posted ? "with a photo or a post" : undefined]
        .filter(Boolean)
        .join(", ");
      lines.push(label ? `- ${label}: ${w.text}` : `- ${w.text}`);
    }
  }
  return lines.join("\n");
}

/** `"Sunday, October 11, 9:06 am (morning)"`, or the band alone with no clock time. */
function momentWords(m: LocalMoment, withDay: boolean): string {
  if (m.clock === undefined) return m.band;
  const when = withDay && m.day !== undefined ? `${m.day}, ${m.clock}` : m.clock;
  return `${when} (${m.band})`;
}
