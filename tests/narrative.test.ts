import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  generateNarrative,
  generateTrackNarrative,
  NarrativeError,
  type TrackNarrativeInput,
} from "../src/core/narrative.js";
import { computeMetrics } from "../src/core/track-metrics.js";
import type { Env } from "../src/env.js";
import { makeTestEnv } from "./helpers/env.js";

let env: Env;
// Workers' fetch overload signature confuses vitest's MockInstance generic;
// type as MockedFunction of the basic global fetch shape.
let fetchSpy: ReturnType<typeof vi.fn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
const originalFetch = globalThis.fetch;

const NATALIE_NOTE =
  "Lake Sabrina basin glowing pink at sunset, alpenglow on the granite walls. Cold wind off the cirque.";

function jsonResponse(
  content: object | string,
  opts: Partial<{ status: number; usage: object }> = {},
) {
  const body = {
    id: "chatcmpl-test",
    choices: [
      {
        message: {
          role: "assistant",
          content: typeof content === "string" ? content : JSON.stringify(content),
        },
        finish_reason: "stop",
      },
    ],
    usage: opts.usage ?? { prompt_tokens: 240, completion_tokens: 180, total_tokens: 420 },
  };
  return new Response(JSON.stringify(body), {
    status: opts.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  env = makeTestEnv();
  fetchSpy = vi.fn();
  globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe("generateNarrative — happy path", () => {
  test("returns parsed { title, haiku, body, usage } from a well-formed JSON response", async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        title: "Alpenglow at Lake Sabrina",
        haiku: "Granite walls glow pink\nWind drops off the cirque\nCold breath turns mist",
        body: "Pink light bleeds across the basin walls as the day dies behind the crest.",
      }),
    );

    const out = await generateNarrative({ note: NATALIE_NOTE, env });

    expect(out.title).toBe("Alpenglow at Lake Sabrina");
    expect(out.haiku.split("\n")).toHaveLength(3);
    expect(out.body).toContain("Pink light");
    expect(out.usage).toEqual({ prompt_tokens: 240, completion_tokens: 180 });
  });

  test("posts to LLM_BASE_URL/chat/completions with bearer auth", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: "x", env });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect((init as RequestInit).method).toBe("POST");

    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${env.LLM_API_KEY}`);
    expect(headers["Content-Type"]).toBe("application/json");
  });

  test("passes LLM_MODEL from env through as the request model", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: "x", env });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { model: string };
    expect(body.model).toBe("anthropic/claude-sonnet-4-6");
  });

  test("requests json_schema structured output", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: "x", env });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      response_format: { type: string; json_schema: { name: string } };
    };
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.name).toBe("narrative");
  });
});

describe("generateNarrative — prompt composition", () => {
  test("with lat/lon/placeName/weather → prompt includes Place + Weather lines", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({
      note: NATALIE_NOTE,
      placeName: "Lake Sabrina, Inyo County, CA",
      weather: "Clear · 8°C · wind 12 km/h W",
      env,
    });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
    expect(userMsg).toContain(`YOUR WORDS\n- ${NATALIE_NOTE}`);
    expect(userMsg).toContain("Place: Lake Sabrina, Inyo County, CA\n");
    expect(userMsg).toContain("Weather, one reading: Clear · 8°C · wind 12 km/h W");
  });

  test("without GPS → prompt OMITS Location line entirely (no '(0, 0)' placeholder)", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: NATALIE_NOTE, env });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
    expect(userMsg).toContain(`YOUR WORDS\n- ${NATALIE_NOTE}`);
    expect(userMsg).not.toContain("Place:");
    expect(userMsg).not.toContain("0, 0");
    expect(userMsg).not.toContain("(unknown)");
  });

  test("bare !post (no note, #124) → user prompt OMITS YOUR WORDS; system prompt forbids invention", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({
      placeName: "Lake Sabrina, Inyo County, CA",
      weather: "Clear · 8°C · wind 12 km/h W",
      env,
    });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
    const sysMsg = body.messages.find((m) => m.role === "system")?.content ?? "";

    expect(userMsg).not.toContain("YOUR WORDS");
    expect(userMsg).toContain("Place: Lake Sabrina");
    expect(userMsg).toContain("Weather, one reading: Clear");

    expect(sysMsg).toContain("you typed nothing");
    expect(sysMsg).toContain("Add nothing else.");
  });

  test("whitespace-only note → treated as bare (no-note prompt path)", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: "   ", placeName: "X", env });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const sysMsg = body.messages.find((m) => m.role === "system")?.content ?? "";
    const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";

    expect(sysMsg).toContain("you typed nothing");
    expect(userMsg).not.toContain("YOUR WORDS");
  });

  test("with-note path → system prompt puts the words at the heart", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: "feeling great", env });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const sysMsg = body.messages.find((m) => m.role === "system")?.content ?? "";

    expect(sysMsg).not.toContain("you typed nothing");
    expect(sysMsg).toContain("YOUR WORDS are the heart of it");
  });
});

describe("generateNarrative — error paths", () => {
  test("malformed JSON in choices[0].message.content → NarrativeError", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse("Here's your post: {bogus"));

    await expect(generateNarrative({ note: "x", env })).rejects.toBeInstanceOf(NarrativeError);
  });

  test("schema-violating JSON (missing field) → NarrativeError listing the issue", async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ title: "T", body: "B" }), // missing haiku
    );

    await expect(generateNarrative({ note: "x", env })).rejects.toThrow(/haiku/);
  });

  test("title too long → NarrativeError", async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ title: "x".repeat(61), haiku: "a\nb\nc", body: "B" }),
    );

    await expect(generateNarrative({ note: "x", env })).rejects.toBeInstanceOf(NarrativeError);
  });

  test("empty content string → NarrativeError", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(""));
    await expect(generateNarrative({ note: "x", env })).rejects.toThrow(/no content/);
  });

  test("4xx response surfaces immediately (no retry)", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(generateNarrative({ note: "x", env })).rejects.toThrow(/HTTP 401/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("chatCompletion — retry behavior (via narrative)", () => {
  test("5xx then 200 → retries once, returns success", async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response("internal error", { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    // Inject zero-delay so the test doesn't actually wait 1s.
    // Wire through the env's ai layer is not exposed; we rely on the global
    // fetch mock and accept the test sleep is 1s. Mark slow.
    const out = await generateNarrative({ note: "x", env });
    expect(out.title).toBe("T");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  }, 10000);

  test("network error then 200 → retries", async () => {
    fetchSpy
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    const out = await generateNarrative({ note: "x", env });
    expect(out.title).toBe("T");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  }, 10000);
});

describe("LLM_PROVIDER_HEADERS_JSON — analytics passthrough", () => {
  test("merges parsed headers when env var is non-empty JSON", async () => {
    env.LLM_PROVIDER_HEADERS_JSON = JSON.stringify({
      "HTTP-Referer": "https://trailscribe.workers.dev",
      "X-Title": "TrailScribe",
    });
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateNarrative({ note: "x", env });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["HTTP-Referer"]).toBe("https://trailscribe.workers.dev");
    expect(headers["X-Title"]).toBe("TrailScribe");
  });

  test("malformed JSON in env var is silently ignored (no throw)", async () => {
    env.LLM_PROVIDER_HEADERS_JSON = "{not valid json";
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    const out = await generateNarrative({ note: "x", env });
    expect(out.title).toBe("T");
  });
});

describe("generateTrackNarrative — imperial units in LLM input (#195)", () => {
  test("buildTrackPrompt sends rounded miles and feet; system prompt instructs US units", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    await generateTrackNarrative({
      metrics: {
        pingCount: 14,
        startedAt: Date.parse("2026-05-02T15:51:30Z"),
        closedAt: Date.parse("2026-05-02T16:24:30Z"),
        durationSeconds: 1980,
        movingSeconds: 1980,
        distanceKm: 8.1,
        pace: { avgKmh: 16, p50Kmh: 15, p95Kmh: 20 },
        elevation: { gainM: 100, lossM: 80, minM: 0, maxM: 100 },
        routeShape: "out-and-back",
        activityHint: "bike",
      },
      activity: [{ kind: "run", seconds: 1980, distanceKm: 8.1, gainM: 100 }],
      startPlace: "Avalon, CA",
      endPlace: "Topanga, CA",
      env,
    });

    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
    const sysMsg = body.messages.find((m) => m.role === "system")?.content ?? "";

    // No metric units, and no speeds, reach the model.
    expect(userMsg).not.toMatch(/\bkm\b|km\/h|\bmeters?\b|mph/);

    // Imperial and rounded: 10 km → 6.21 mi; 100 m → 328 ft; 80 m → 262 ft.
    expect(userMsg).toContain("Distance: about 5 miles");
    expect(userMsg).toContain("Climbing: about 330 feet\nDescent: about 260 feet");
    expect(userMsg).toContain("Activity: a run\nRoute: ending back at the start");
    expect(userMsg).toContain("Time out: about 35 minutes");

    expect(sysMsg).toContain("US units only: miles, feet, °F.");
  });
});

describe("generateTrackNarrative — under-sampled tracks (#230)", () => {
  const metrics = {
    pingCount: 3,
    startedAt: Date.parse("2026-09-12T12:01:00Z"),
    closedAt: Date.parse("2026-09-12T12:16:00Z"),
    durationSeconds: 900,
    movingSeconds: 900,
    distanceKm: 0.0566,
    pace: { avgKmh: 2, p50Kmh: 3, p95Kmh: 3 },
    elevation: { gainM: 0, lossM: 0, minM: 10, maxM: 10 },
    routeShape: "loop" as const,
    activityHint: "walk" as const,
  };
  async function userPrompt(sampling?: { undersampled: boolean }): Promise<string> {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateTrackNarrative({
      metrics,
      sampling: sampling && {
        undersampled: sampling.undersampled,
        speedRatio: 8.8,
        estimatedDistanceKm: 0.5,
        maxGapSeconds: 780,
      },
      env,
    });
    const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    return body.messages.find((m) => m.role === "user")?.content ?? "";
  }

  test("leaves distance and climbing out and forbids inferring pauses", async () => {
    const msg = await userPrompt({ undersampled: true });
    expect(msg).toContain("Distance: not known.");
    expect(msg).not.toMatch(/\d[^\n]*miles?\b|quarter mile|half a mile|a mile/);
    expect(msg).not.toContain("Climbing");
    const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit;
    const sys = (JSON.parse(init.body as string) as { messages: Array<{ content: string }> })
      .messages[0].content;
    expect(sys).toContain("say you stopped, rested or waited only when YOUR WORDS do");
  });

  test("a well-sampled track states the rounded distance", async () => {
    const msg = await userPrompt({ undersampled: false });
    expect(msg).toContain("Distance: less than a quarter mile");
    expect(msg).not.toContain("Distance: not known");
  });
});

describe("no post hints that a place is home (#404)", () => {
  const DOORS = {
    title: "Out the door by six",
    haiku: "out the door\nb\nc",
    body: "Out the door.",
  };
  const PLAIN = { title: "Out by six", haiku: "out\nb\nc", body: "Out." };
  const metrics = {
    pingCount: 9,
    startedAt: Date.parse("2026-09-12T12:01:00Z"),
    closedAt: Date.parse("2026-09-12T12:16:00Z"),
    durationSeconds: 900,
    movingSeconds: 900,
    distanceKm: 1.5,
    pace: { avgKmh: 6, p50Kmh: 6, p95Kmh: 7 },
    elevation: { gainM: 0, lossM: 0, minM: 10, maxM: 10 },
    routeShape: "loop" as const,
    activityHint: "walk" as const,
  };

  test.each([
    ["short", () => generateNarrative({ note: "x", env })],
    ["track", () => generateTrackNarrative({ metrics, env })],
  ] as const)("%s: the writer is told, and the door phrases are reworded", async (_k, run) => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(DOORS));
    expect(await run()).toMatchObject(PLAIN);
    const body = String((fetchSpy.mock.calls[0][1] as RequestInit).body);
    expect(body).toContain("Never say or hint that a place is home");
  });
});

describe("generateNarrative — bare post voice and time grounding (#240)", () => {
  async function promptsFor(input: Parameters<typeof generateNarrative>[0]) {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateNarrative(input);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    return {
      sys: body.messages.find((m) => m.role === "system")?.content ?? "",
      user: body.messages.find((m) => m.role === "user")?.content ?? "",
    };
  }

  test("no-note system prompt never says 'traveller' — the word leaks into the post", async () => {
    const { sys } = await promptsFor({ placeName: "X", env });
    expect(sys.toLowerCase()).not.toContain("traveller");
    expect(sys.toLowerCase()).not.toContain("traveler");
  });

  test("no-note system prompt asks for the operator's own first-person voice, not third-person", async () => {
    const { sys } = await promptsFor({ placeName: "X", env });
    expect(sys.toLowerCase()).not.toContain("third-person");
    expect(sys.toLowerCase()).not.toContain("observational");
    expect(sys.toLowerCase()).toContain("first person");
  });

  test("no-note system prompt keeps every anti-hallucination constraint", async () => {
    const { sys } = await promptsFor({ placeName: "X", env });
    expect(sys).toContain("Add nothing else. No people,");
    expect(sys).toContain("A short true entry beats a full one.");
  });

  test("system prompt ties light and sky to the local time", async () => {
    const { sys } = await promptsFor({ placeName: "X", env });
    expect(sys).toContain("Light and sky agree with the local time: at night it is dark.");
  });

  test("localTime reaches the user prompt as a 'Local time:' line", async () => {
    const { user } = await promptsFor({
      placeName: "Avalon, CA",
      weather: "Clear · 66°F",
      localTime: "21:17 — night",
      isNight: true,
      clockKnown: true,
      env,
    });
    expect(user).toMatch(/^Local time: 21:17 — night/m);
  });

  test("isNight adds an explicit darkness line so the model cannot read 'evening' into clear skies", async () => {
    const { user } = await promptsFor({
      placeName: "Avalon, CA",
      weather: "Clear · 66°F",
      localTime: "21:17 — night",
      isNight: true,
      clockKnown: true,
      env,
    });
    expect(user.toLowerCase()).toContain("dark");
  });

  test("a daytime localTime does not claim darkness", async () => {
    const { user } = await promptsFor({
      placeName: "Avalon, CA",
      localTime: "13:05 — midday",
      isNight: false,
      clockKnown: true,
      env,
    });
    expect(user).toMatch(/^Local time: 13:05 — midday/m);
    expect(user.toLowerCase()).not.toContain("dark");
  });

  test("a civil clock time reaches the prompt as fact, not as an approximation (#274)", async () => {
    const { user } = await promptsFor({
      placeName: "Avalon, CA",
      localTime: "03:28 — night",
      isNight: true,
      clockKnown: true,
      env,
    });
    expect(user).toMatch(/^Local time: 03:28 — night$/m);
    expect(user).not.toContain("mean solar");
    expect(user).not.toContain("approximate");
  });

  test("with no clock time known, the line gives the period and forbids stating a time (#274)", async () => {
    const { user } = await promptsFor({
      placeName: "Avalon, CA",
      localTime: "night",
      isNight: true,
      clockKnown: false,
      env,
    });
    expect(user).toMatch(/^Local time: night \(clock time unknown — state no clock time\)$/m);
  });

  test("a caller that omits clockKnown gets the safe line — no clock time asserted (#274)", async () => {
    const { user } = await promptsFor({
      placeName: "Avalon, CA",
      localTime: "night",
      isNight: true,
      env,
    });
    expect(user).toMatch(/^Local time: night \(clock time unknown — state no clock time\)$/m);
  });

  test("the system rule allows a clock time only when FACTS gives one (#274)", async () => {
    const { sys } = await promptsFor({ placeName: "X", env });
    expect(sys).toContain("Give a clock time only when FACTS gives one");
  });

  test("no localTime → no 'Local time:' line (nothing fabricated)", async () => {
    const { user } = await promptsFor({ placeName: "X", env });
    expect(user).not.toContain("Local time");
  });
});

describe("reasoning-model token caps (#263)", () => {
  // Opus 5.5 spends a hidden 180–560 reasoning tokens per narrative call, and they count
  // against max_tokens. At the old 600 cap, 3 of 16 calls ended finish_reason: length.
  const TRACK_METRICS = {
    pingCount: 14,
    startedAt: Date.parse("2026-05-02T15:51:30Z"),
    closedAt: Date.parse("2026-05-02T16:24:30Z"),
    durationSeconds: 1980,
    movingSeconds: 1980,
    distanceKm: 3,
    pace: { avgKmh: 4.5, p50Kmh: 4.2, p95Kmh: 12 },
    elevation: { gainM: 33, lossM: 33, minM: 0, maxM: 35 },
    routeShape: "loop" as const,
    activityHint: "mixed" as const,
  };

  function sentBody(): { max_tokens?: number; reasoning?: unknown; model: string } {
    const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit;
    return JSON.parse(init.body as string) as {
      max_tokens?: number;
      reasoning?: unknown;
      model: string;
    };
  }

  test("a post narrative leaves room for reasoning tokens: max_tokens 2000", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateNarrative({ note: "x", env });
    expect(sentBody().max_tokens).toBe(2000);
  });

  test("a track narrative leaves room for reasoning tokens: max_tokens 3000", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateTrackNarrative({ metrics: TRACK_METRICS, env });
    expect(sentBody().max_tokens).toBe(3000);
  });

  test("sends no reasoning parameter, so a rollback to a non-reasoning model is config-only", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateNarrative({ note: "x", env });
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateTrackNarrative({ metrics: TRACK_METRICS, env });
    for (const [, init] of fetchSpy.mock.calls) {
      expect(JSON.parse((init as RequestInit).body as string)).not.toHaveProperty("reasoning");
    }
  });

  test("falls back to anthropic/claude-opus-5.5 when LLM_MODEL is empty", async () => {
    env = makeTestEnv({ LLM_MODEL: "" });
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateNarrative({ note: "x", env });
    expect(sentBody().model).toBe("anthropic/claude-opus-5.5");
    fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateTrackNarrative({ metrics: TRACK_METRICS, env });
    expect(sentBody().model).toBe("anthropic/claude-opus-5.5");
  });

  test("a track narrative call names itself in the llm_finish_reason log (#270)", async () => {
    fetchSpy
      .mockResolvedValueOnce(filteredResponse())
      .mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
    await generateTrackNarrative({ metrics: TRACK_METRICS, env });
    expect(finishLogLabels()).toEqual(["narrative_track"]);
  });
});

// #270: the provider's safety filter stops about 1 in 20 identical requests
// with no content. The adapter retries once; on a second block the narrative
// error must say so, because post, postimg and track replies show its message.
function filteredResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      choices: [
        {
          message: { role: "assistant", content: "" },
          finish_reason: "content_filter",
          native_finish_reason: "refusal",
        },
      ],
      usage: { prompt_tokens: 240, completion_tokens: 314, total_tokens: 554 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function finishLogLabels(): unknown[] {
  return errSpy.mock.calls
    .map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>)
    .filter((l: Record<string, unknown>) => l.event === "llm_finish_reason")
    .map((l: Record<string, unknown>) => l.label);
}

describe("generateNarrative — provider content filter (#270)", () => {
  test("a post narrative filtered once is retried and returned", async () => {
    fetchSpy
      .mockResolvedValueOnce(filteredResponse())
      .mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));

    const out = await generateNarrative({ note: "x", env });

    expect(out.title).toBe("T");
    expect(out.usage.completion_tokens).toBe(314 + 180);
    expect(finishLogLabels()).toEqual(["narrative_post"]);
  });

  test("a post narrative filtered twice throws a NarrativeError naming the provider's filter", async () => {
    fetchSpy.mockResolvedValueOnce(filteredResponse()).mockResolvedValueOnce(filteredResponse());

    await expect(generateNarrative({ note: "x", env })).rejects.toThrow(
      /blocked by the provider's filter/,
    );
  });
});

const OUTING_METRICS = {
  pingCount: 14,
  startedAt: Date.parse("2026-10-11T16:06:00Z"),
  closedAt: Date.parse("2026-10-11T18:21:00Z"),
  durationSeconds: 8100,
  movingSeconds: 8100,
  distanceKm: 12,
  pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
  elevation: { gainM: 378, lossM: 10, minM: 0, maxM: 378 },
  routeShape: "point-to-point",
  activityHint: "hike",
} as TrackNarrativeInput["metrics"];

const PDT = -7 * 3600;
const at = (iso: string) => Date.parse(iso);

async function sentPrompts(run: () => Promise<unknown>) {
  fetchSpy.mockResolvedValueOnce(jsonResponse({ title: "T", haiku: "a\nb\nc", body: "B" }));
  await run();
  const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit;
  const body = JSON.parse(init.body as string) as {
    messages: Array<{ role: string; content: string }>;
  };
  return { sys: body.messages[0].content, user: body.messages[1].content };
}

const outing = (extra: Partial<TrackNarrativeInput> = {}) =>
  sentPrompts(() =>
    generateTrackNarrative({
      metrics: OUTING_METRICS,
      activity: [{ kind: "hike", seconds: 8100, distanceKm: 12, gainM: 378 }],
      startPlace: "Avalon, CA",
      endPlace: "Topanga, CA",
      weatherSummary: "73°F, 4mph, clear",
      start: {
        band: "morning",
        clock: "9:06 am",
        day: "Sunday, October 11",
        dayKey: "2026-10-11",
      },
      end: { band: "midday", clock: "11:21 am", day: "Sunday, October 11", dayKey: "2026-10-11" },
      env,
      ...extra,
    }),
  );

const NOTES = [{ sentAt: at("2026-10-11T17:18:00Z"), text: "made-up creek crossing" }];
const POSTS = [
  {
    sentAt: at("2026-10-11T17:25:00Z"),
    title: "Captioned",
    url: "https://x.test/a",
    caption: "made-up blue gate",
  },
  { sentAt: at("2026-10-11T16:25:00Z"), title: "Untold One", url: "https://x.test/b" },
  { sentAt: at("2026-10-11T16:35:00Z"), title: "Untold Two", url: "https://x.test/c" },
];

describe("generateTrackNarrative — facts and words (#393)", () => {
  test("states the facts in plain words", async () => {
    const { user } = await outing();
    expect(user).toBe(
      [
        "FACTS",
        "Activity: a hike",
        "From: Avalon, CA",
        "To: Topanga, CA",
        "Set out: Sunday, October 11, 9:06 am (morning)",
        "Finished: 11:21 am (midday)",
        "Time out: about 2 hours 15 minutes",
        "Distance: about 7 and a half miles",
        "Climbing: about 1,200 feet",
        "Weather, one reading at the finish: 73°F, light wind, clear",
      ].join("\n"),
    );
  });

  test("notes and captions merge by time; only uncaptioned posts are listed by title", async () => {
    const { user } = await outing({ notes: NOTES, posts: POSTS, wordsUtcOffsetSeconds: PDT });
    expect(user).toContain("\nEntries already posted along the way: Untold One; Untold Two\n");
    expect(user).not.toContain("Captioned");
    expect(
      user.endsWith(
        "\n\nYOUR WORDS\n- 10:18 am: made-up creek crossing\n- 10:25 am, with a photo or a post: made-up blue gate",
      ),
    ).toBe(true);
  });

  test("without a shared offset the words keep their order and carry no times", async () => {
    const { user } = await outing({ notes: NOTES, posts: POSTS });
    expect(
      user.endsWith(
        "YOUR WORDS\n- made-up creek crossing\n- with a photo or a post: made-up blue gate",
      ),
    ).toBe(true);
  });

  test("no clock time known: the band only; a later finish date is named", async () => {
    const bandOnly = await outing({ start: { band: "morning" }, end: { band: "midday" } });
    expect(bandOnly.user).toContain("Set out: morning\nFinished: midday\n");
    const nextDay = await outing({
      end: { band: "night", clock: "1:05 am", day: "Monday, October 12", dayKey: "2026-10-12" },
    });
    expect(nextDay.user).toContain("Finished: Monday, October 12, 1:05 am (night)");
  });

  test("stayed in one place: no distance, climbing or shape", async () => {
    const { user, sys } = await outing({
      metrics: { ...OUTING_METRICS, routeShape: "stationary", activityHint: "stationary" },
    });
    expect(user).toContain("FACTS\nStayed in one place.\nPlace: Topanga, CA\nThere from: ");
    expect(user).toContain("\nThere until: ");
    expect(user).not.toMatch(
      /Activity:|Route:|From:|To:|Set out|Finished|Distance|Climbing|Descent/,
    );
    expect(sys).toContain("If FACTS says you stayed in one place");
  });

  test("one part is named alone; climbing is given only for one part on foot", async () => {
    for (const kind of ["drive", "flight", "vehicle"] as const) {
      const { user } = await outing({ activity: [{ kind }] });
      expect(user).toMatch(/\nActivity: (a drive|a flight|not on foot, or not all of it)/);
      expect(user).toContain("\nDistance: about 7 and a half miles");
      expect(user).not.toMatch(/Climbing|Descent/);
    }
  });

  test("several parts carry their own figures, and the total is labelled as one", async () => {
    const hike = { kind: "hike" as const, seconds: 5400, distanceKm: 6.5, gainM: 260 };
    const mixed = await outing({ activity: [{ kind: "drive" }, hike] });
    expect(mixed.user).toContain(
      "Activity: a drive, then a hike (about 1 hour 30 minutes, about 4 miles, about 850 feet of climbing)\n",
    );
    expect(mixed.user).toContain("\nDistance, all parts together: about 7 and a half miles");
    expect(mixed.user).not.toMatch(/^(Climbing|Descent):/m);
    const sparse = await outing({
      activity: [{ kind: "drive" }, hike],
      sampling: { undersampled: true, speedRatio: 9, estimatedDistanceKm: 90, maxGapSeconds: 900 },
    });
    expect(sparse.user).toContain("Activity: a drive, then a hike (about 1 hour 30 minutes)\n");
    expect(sparse.user).not.toMatch(/miles|feet/);
  });

  test("one named part that is not the whole way carries its own figures", async () => {
    // 12 km out, of which 4 km were the walk.
    const { user } = await outing({
      activity: [{ kind: "on foot", seconds: 3600, distanceKm: 4, gainM: 20 }],
    });
    expect(user).toContain("Activity: on foot (about 1 hour, about 2 and a half miles");
    expect(user).toContain("\nDistance, all parts together: about 7 and a half miles");
    expect(user).not.toMatch(/^(Climbing|Descent):/m);
    const mixed = await outing({ activity: [{ kind: "drive" }, { kind: "unknown" }] });
    expect(mixed.user).toContain("Activity: a drive, then a stretch not known\n");
  });

  test("the words sent decide the activity, and an unknown one is not guessed", async () => {
    const { sys } = await outing();
    expect(sys).toContain(
      "YOUR WORDS decide the activity when they say what you were doing, also where",
    );
    expect(sys).toContain("say only that you were out or covered ground. Do not name one");
    expect(sys).toContain("Never call it time spent driving, running or walking.");
    expect(sys).toContain("do not call it a loop, a circuit or an out-and-back.");
    expect(sys).toContain("No aches, stiffness or pain unless YOUR WORDS mention them.");
  });

  test("a failed place lookup is left out, not stated as a place", async () => {
    const both = await outing({ startPlace: "unknown location", endPlace: "unknown location" });
    expect(both.user).not.toMatch(/unknown location|Place:|From:|To:/);
    const one = await outing({ startPlace: "unknown location" });
    expect(one.user).toContain("\nTo: Topanga, CA\n");
    expect(one.user).not.toMatch(/unknown location|From:/);
    const post = await sentPrompts(() =>
      generateNarrative({ note: "x", placeName: "unknown location", env }),
    );
    expect(post.user).not.toContain("unknown location");
  });

  test("an unknown activity is said to be unknown and keeps the shape; equal places give one line", async () => {
    const { user } = await outing({
      activity: [],
      metrics: { ...OUTING_METRICS, routeShape: "loop" },
      endPlace: "Avalon, CA",
    });
    expect(user).toContain(
      "FACTS\nActivity: not known\nRoute: ending back at the start\nPlace: Avalon, CA\n",
    );
  });

  test("notes are retold, not listed, and asked length follows the day", async () => {
    const { sys } = await outing({ notes: NOTES });
    expect(sys).toContain(
      "Work each of YOUR WORDS in where it belongs in the day. Do not list them.",
    );
    expect(sys).toContain('"body": at most 1200 characters.');
    const init = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit;
    const req = JSON.parse(init.body as string) as {
      response_format: { json_schema: { schema: { properties: { body: object } } } };
    };
    expect(req.response_format.json_schema.schema.properties.body).toEqual({
      type: "string",
      maxLength: 1200,
    });
  });

  test("a 2,000-character body is still accepted", async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ title: "T", haiku: "a\nb\nc", body: "x".repeat(2000) }),
    );
    const out = await generateTrackNarrative({ metrics: OUTING_METRICS, env });
    expect(out.body).toHaveLength(2000);
  });
});

/** The same outing with 8 h more on the clock, spent parked. */
const PARKED_METRICS = { ...OUTING_METRICS, durationSeconds: 8100 + 8 * 3600 };

describe("generateTrackNarrative — parked time (#344)", () => {
  test("one more fact line under Time out, and nothing else in the facts changes", async () => {
    const plain = await outing();
    const parked = await outing({ metrics: PARKED_METRICS });
    expect(parked.user).toBe(
      plain.user.replace(
        "Time out: about 2 hours 15 minutes\n",
        "Time out: about 2 hours 15 minutes\nNot counted in Time out: about 8 hours stopped, all stops together.\n",
      ),
    );
    expect(parked.user).not.toBe(plain.user);
  });

  test("the writer is not told that Time out includes stops when it does not", async () => {
    const plain = await outing();
    const parked = await outing({ metrics: PARKED_METRICS });
    const whole = "Time out runs from start to finish, stops included.";
    expect(plain.sys).toContain(`- ${whole} Never call it time spent driving, running or walking.`);
    expect(parked.sys).toBe(
      plain.sys.replace(
        whole,
        "Time out does not count the stopped time FACTS gives; the start and finish times do.",
      ),
    );
    expect(parked.sys).not.toBe(plain.sys);
  });

  test("an outing that stayed in one place keeps the whole time there", async () => {
    const pings = [0, 8 * 3600].map((sec) => ({
      t: Date.parse("2026-10-11T16:06:00Z") + sec * 1000,
      lat: 34,
      lon: -118,
      alt: 0,
      velocityKmh: 0,
      courseDeg: 0,
      validFix: true,
    }));
    const metrics = computeMetrics(pings);
    expect(metrics.movingSeconds).toBe(0);
    const { user, sys } = await outing({ metrics, activity: [] });
    expect(user).toContain("\nTime there: about 8 hours");
    expect(user).not.toContain("Not counted");
    expect(sys).toContain("Time out runs from start to finish, stops included.");
  });
});

describe("writer prompts carry no telemetry vocabulary (#393)", () => {
  const BANNED = [
    "operator",
    "traveller",
    "traveler",
    "session",
    "tracker",
    "tracking",
    "fixes",
    "p95",
    "percentile",
    "metrics",
    "data",
    "record",
    "point-to-point",
    "coordinates",
  ];
  const sparse = { undersampled: true, speedRatio: 8, estimatedDistanceKm: 30, maxGapSeconds: 900 };

  test("every system and user prompt is clean", async () => {
    const built = [
      await sentPrompts(() =>
        generateNarrative({
          note: "made-up note",
          placeName: "Avalon, CA",
          weather: "60°F, 1mph, fog",
          localTime: "night",
          isNight: true,
          env,
        }),
      ),
      await sentPrompts(() => generateNarrative({ env })),
      await outing({ notes: NOTES, posts: POSTS, sampling: sparse }),
      await outing({ metrics: PARKED_METRICS }),
    ];
    for (const activityHint of ["walk", "hike", "run", "bike", "drive", "mixed", "stationary"]) {
      for (const routeShape of ["point-to-point", "out-and-back", "loop", "stationary"]) {
        built.push(
          await outing({
            metrics: { ...OUTING_METRICS, activityHint, routeShape } as typeof OUTING_METRICS,
          }),
        );
      }
    }
    for (const { sys, user } of built) {
      const text = `${sys}\n${user}`.toLowerCase();
      for (const word of BANNED) expect(text).not.toContain(word);
      // One shared voice section.
      expect(sys.startsWith("You keep an outdoor journal")).toBe(true);
    }
  });
});
