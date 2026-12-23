import { describe, test, expect, vi, beforeEach } from "vitest";
import {
  storeTrackRecord,
  handleStopTrack,
  recordTrackInterval,
  readTrackInterval,
  recordTrackEvent,
  readTrackEvents,
  formatInterval,
  readSessionStart,
  recordSessionStart,
  readOpenSessionStart,
  markSessionStopped,
  type TrackSessionRecord,
} from "../src/core/tracking.js";
import { putJSON } from "../src/adapters/storage/kv.js";
import { handleNote } from "../src/core/commands/note.js";
import { generateTrackNarrative } from "../src/core/narrative.js";
import { chatCompletion } from "../src/adapters/ai/openrouter.js";
import { makeTestEnv } from "./helpers/env.js";
import { makeApp } from "../src/app.js";
import { publishTrackPost } from "../src/adapters/publish/github-pages.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
import { monthlyTotals } from "../src/core/ledger.js";
import { streamPings, streamStub } from "./helpers/stream.js";
import * as mapshareMod from "../src/adapters/location/mapshare.js";
import * as activityMod from "../src/core/activity.js";
import * as narrativeMod from "../src/core/narrative.js";
import * as publishMod from "../src/adapters/publish/github-pages.js";
import * as geocodeMod from "../src/adapters/location/geocode.js";
import * as weatherMod from "../src/adapters/location/weather.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { GarminEvent } from "../src/core/types.js";
import { isStationary, type TrackMetrics } from "../src/core/track-metrics.js";

vi.mock("../src/adapters/ai/openrouter.js");
vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));

describe("track_interval KV helpers (#201)", () => {
  test("recordTrackInterval + readTrackInterval round-trips a value", async () => {
    const env = makeTestEnv();
    await recordTrackInterval(env, "300052030374220", 14400);
    const got = await readTrackInterval(env, "300052030374220");
    expect(got).not.toBeNull();
    expect(got!.intervalSec).toBe(14400);
    expect(got!.recordedAt).toBeGreaterThan(0);
  });

  test("readTrackInterval returns null when never written", async () => {
    const env = makeTestEnv();
    expect(await readTrackInterval(env, "300052030374220")).toBeNull();
  });

  test("recordTrackInterval overwrites previous value (last-write-wins)", async () => {
    const env = makeTestEnv();
    await recordTrackInterval(env, "300052030374220", 14400);
    await recordTrackInterval(env, "300052030374220", 120);
    const got = await readTrackInterval(env, "300052030374220");
    expect(got!.intervalSec).toBe(120);
  });

  // #201 diagnosis: the 2026-09-12 walking field test could not be explained,
  // because the Worker keeps only `intervalSec` and discards everything else the
  // device reported. The device claimed a 14400 s interval two minutes into a
  // walk on a unit configured for 2 minutes, and we cannot tell whether that was
  // power saving, a plan limit, or our own decode being wrong. `status` is never
  // zod-parsed (app.ts uses a type guard), so unknown fields are present at
  // runtime — they just have to be persisted.
  test("recordTrackEvent keeps status fields absent from the typed interface", async () => {
    const env = makeTestEnv();
    await recordTrackEvent(env, "300052030374220", {
      imei: "300052030374220",
      messageCode: 11,
      timeStamp: 1789214580000,
      status: {
        intervalChange: 14400,
        lowBattery: 0,
        // Not in the GarminEvent["status"] interface. Exactly the kind of field
        // that would answer the open question, and exactly what we drop today.
        batteryPercent: 41,
        sendInterval: 14400,
      },
    } as unknown as GarminEvent);

    const events = await readTrackEvents(env, "300052030374220");
    expect(events).toHaveLength(1);
    expect(events[0].messageCode).toBe(11);
    expect(events[0].status).toEqual({
      intervalChange: 14400,
      lowBattery: 0,
      batteryPercent: 41,
      sendInterval: 14400,
    });
  });

  // The whole reason this is a history and not a latest-value: in a real
  // session the mc 12 (Stop Track) arrives after the mc 11 (interval change),
  // so a single-slot store would overwrite the event being investigated with
  // the one that ends the session.
  test("a later Stop Track event does not overwrite the earlier interval event", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    await recordTrackEvent(env, imei, {
      imei,
      messageCode: 11,
      status: { intervalChange: 14400 },
    } as unknown as GarminEvent);
    await recordTrackEvent(env, imei, {
      imei,
      messageCode: 12,
      status: { intervalChange: 0 },
    } as unknown as GarminEvent);

    const events = await readTrackEvents(env, imei);
    expect(events.map((e) => e.messageCode)).toEqual([11, 12]);
    expect(events[0].status.intervalChange).toBe(14400);
  });

  // The reader returns the newest 25; older keys age out by their 7-day TTL.
  test("the history is bounded and keeps the most recent entries", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    for (let i = 0; i < 30; i++) {
      await recordTrackEvent(env, imei, {
        imei,
        messageCode: 11,
        timeStamp: i,
        status: { intervalChange: i },
      } as unknown as GarminEvent);
    }

    const events = await readTrackEvents(env, imei);
    expect(events).toHaveLength(25);
    // Oldest five dropped, newest retained.
    expect(events[0].timeStamp).toBe(5);
    expect(events[24].timeStamp).toBe(29);
  });

  // #346: four deliveries in one second used to overwrite each other, because
  // each request read the list, appended and wrote it back.
  test("events recorded together are all kept (#346)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    const t = 1789214580000;
    await Promise.all(
      [0, 10, 11, 12].map((mc) =>
        recordTrackEvent(env, imei, {
          imei,
          messageCode: mc,
          timeStamp: t,
          status: { mc },
        } as unknown as GarminEvent),
      ),
    );
    const events = await readTrackEvents(env, imei);
    expect(events.map((e) => e.messageCode).sort((a, b) => a! - b!)).toEqual([0, 10, 11, 12]);
  });

  test("the webhook write is one put and no read (#346)", async () => {
    const env = makeTestEnv();
    const get = vi.spyOn(env.TS_TRACKS, "get");
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await recordTrackEvent(env, "300052030374220", {
      imei: "300052030374220",
      messageCode: 11,
      timeStamp: 1789214580000,
      status: {},
    } as unknown as GarminEvent);
    expect(get).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0][0]).toBe("track_event:300052030374220:1789214580000:11");
    // The TTL is the only bound on these keys.
    expect(put.mock.calls[0][2]).toEqual({ expirationTtl: 7 * 24 * 3600 });
  });

  test("a re-delivery of the same event rewrites its key, not a copy (#346)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    for (const v of [1, 2]) {
      await recordTrackEvent(env, imei, {
        imei,
        messageCode: 11,
        timeStamp: 1789214580000,
        status: { v },
      } as unknown as GarminEvent);
    }
    const events = await readTrackEvents(env, imei);
    expect(events).toHaveLength(1);
    expect(events[0].status.v).toBe(2);
  });

  test("the reader pages past 1000 keys and returns the newest 25 by device time (#346)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    for (let i = 0; i < 1100; i++) {
      await recordTrackEvent(env, imei, {
        imei,
        messageCode: 0,
        timeStamp: 1789214580000 + i * 1000,
        status: { i },
      } as unknown as GarminEvent);
    }
    const events = await readTrackEvents(env, imei);
    expect(events).toHaveLength(25);
    expect(events[0].status.i).toBe(1075);
    expect(events[24].status.i).toBe(1099);
  });

  test("a pre-#346 list is still read and merged by device time until it expires", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    await env.TS_TRACKS.put(
      `track_events:${imei}`,
      JSON.stringify([{ at: 1, messageCode: 10, timeStamp: 1000, status: { old: true } }]),
    );
    await recordTrackEvent(env, imei, {
      imei,
      messageCode: 12,
      timeStamp: 2000,
      status: {},
    } as unknown as GarminEvent);
    const events = await readTrackEvents(env, imei);
    expect(events.map((e) => e.messageCode)).toEqual([10, 12]);
    expect(events[0].status.old).toBe(true);
  });

  test("another IMEI's events are not listed", async () => {
    const env = makeTestEnv();
    await recordTrackEvent(env, "300052030374220", {
      imei: "300052030374220",
      messageCode: 11,
      timeStamp: 1,
      status: {},
    } as unknown as GarminEvent);
    expect(await readTrackEvents(env, "300052030374221")).toEqual([]);
  });

  // Integration: the helper is worthless unless the webhook actually calls it.
  // Today app.ts records only `intervalChange` and only when it is > 0, so a
  // mc 11 carrying extra status fields is seen and discarded.
  test("the webhook records the full status of a tracking event", async () => {
    const env = makeTestEnv();
    const app = makeApp();
    const imei = "123456789012345";

    const res = await app.request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: JSON.stringify({
          Version: "2.0",
          Events: [
            {
              imei,
              messageCode: 11,
              timeStamp: 1789214580000,
              point: { latitude: 34.02, longitude: -118.83, altitude: 10, gpsFix: 2 },
              status: { intervalChange: 14400, lowBattery: 0, batteryPercent: 41 },
            },
          ],
        }),
      },
      env,
    );
    expect(res.status).toBe(200);

    const events = await readTrackEvents(env, imei);
    expect(events).toHaveLength(1);
    expect(events[0].messageCode).toBe(11);
    expect(events[0].status.batteryPercent).toBe(41);
  });

  test("formatInterval compacts seconds into h/m/s suffixes", () => {
    expect(formatInterval(14400)).toBe("4h");
    expect(formatInterval(7200)).toBe("2h");
    expect(formatInterval(3600)).toBe("1h");
    expect(formatInterval(1800)).toBe("30m");
    expect(formatInterval(600)).toBe("10m");
    expect(formatInterval(120)).toBe("2m");
    expect(formatInterval(60)).toBe("1m");
    expect(formatInterval(30)).toBe("30s");
    expect(formatInterval(5)).toBe("5s");
    // Floor-rounded: 5400s = 1.5h → "1h"
    expect(formatInterval(5400)).toBe("1h");
  });
});

describe("storeTrackRecord", () => {
  test("writes the record under track:<imei>:<sessionId>", async () => {
    const env = makeTestEnv();
    const record: TrackSessionRecord = {
      sessionId: "deadbeef",
      imei: "300052030374220",
      startedAt: 1730000000000,
      closedAt: 1730003600000,
      closeReason: "stop",
      pingCount: 14,
      distanceKm: 2.5,
      elevationGainM: 40,
      durationSeconds: 3600,
      journalUrl: "https://brockamer.github.io/trailscribe-journal/2026/05/02/x.html",
      points: [[1730000000000, 34, -118, 10, 5, 90, 1]],
      events: [[1730000100000, "Tracking turned on from device."]],
    };
    await storeTrackRecord(env, record);
    const raw = await env.TS_TRACKS.get("track:300052030374220:deadbeef", "json");
    expect(raw).toEqual(record);
  });
});

describe("generateTrackNarrative", () => {
  beforeEach(() => {
    vi.mocked(chatCompletion).mockReset();
  });

  function makeTestTrackMetrics() {
    return {
      pingCount: 14,
      startedAt: Date.parse("2026-05-02T15:51:30Z"),
      closedAt: Date.parse("2026-05-02T16:24:30Z"),
      durationSeconds: 1980,
      movingSeconds: 1980,
      distanceKm: 2.5,
      pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
      elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
      routeShape: "out-and-back" as const,
      activityHint: "mixed" as const,
    };
  }

  test("calls OpenRouter with track system prompt + structured JSON schema", async () => {
    const env = makeTestEnv();
    vi.mocked(chatCompletion).mockResolvedValue({
      id: "x",
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({
              title: "PCH and back",
              haiku: "Sand under wet shoes\nWaves take the line we ran past\nBack uphill, sun high",
              body: "A short out-and-back along PCH and the beach.",
            }),
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });

    const result = await generateTrackNarrative({
      metrics: makeTestTrackMetrics(),
      startPlace: "Avalon, CA",
      endPlace: "Avalon, CA",
      env,
    });

    expect(result.title).toBe("PCH and back");
    expect(result.haiku).toContain("\n");
    expect(result.body).toBe("A short out-and-back along PCH and the beach.");
    expect(result.usage).toEqual({ prompt_tokens: 100, completion_tokens: 50 });
    const callArgs = vi.mocked(chatCompletion).mock.calls[0][0];
    const sysMsg = callArgs.req.messages.find((m) => m.role === "system");
    expect(sysMsg?.content).toContain("This entry covers the time from setting out to finishing");
  });

  test("throws NarrativeError when LLM returns no content", async () => {
    const env = makeTestEnv();
    vi.mocked(chatCompletion).mockResolvedValue({
      id: "x",
      choices: [
        {
          message: { role: "assistant", content: "" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    });

    await expect(
      generateTrackNarrative({
        metrics: makeTestTrackMetrics(),
        env,
      }),
    ).rejects.toThrow(/no content/);
  });

  test("throws NarrativeError when LLM returns non-JSON", async () => {
    const env = makeTestEnv();
    vi.mocked(chatCompletion).mockResolvedValue({
      id: "x",
      choices: [
        {
          message: { role: "assistant", content: "not json at all" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });

    await expect(
      generateTrackNarrative({
        metrics: makeTestTrackMetrics(),
        env,
      }),
    ).rejects.toThrow(/non-JSON/);
  });

  test("throws NarrativeError when LLM JSON fails schema (missing body)", async () => {
    const env = makeTestEnv();
    vi.mocked(chatCompletion).mockResolvedValue({
      id: "x",
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({
              title: "Just a title",
              haiku: "Lines one\nLines two\nLines three",
              // body missing
            }),
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });

    await expect(
      generateTrackNarrative({
        metrics: makeTestTrackMetrics(),
        env,
      }),
    ).rejects.toThrow(/Track narrative failed schema/);
  });
});

describe("publishTrackPost", () => {
  test("commits markdown with type:track frontmatter via existing publishPost path", async () => {
    const env = makeTestEnv();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: { sha: "abc", path: "_posts/2026-05-02-pch.md", html_url: "x" },
            commit: { sha: "deadbeef" },
          }),
          { status: 200 },
        ),
      );

    const result = await publishTrackPost({
      title: "PCH and back",
      haiku: "a\nb\nc",
      body: "A nice run.",
      metrics: {
        pingCount: 14,
        startedAt: Date.parse("2026-05-02T15:51:30Z"),
        closedAt: Date.parse("2026-05-02T16:24:30Z"),
        durationSeconds: 1980,
        movingSeconds: 1500,
        distanceKm: 2.5,
        pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
        elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
        routeShape: "out-and-back",
        activityHint: "mixed",
      },
      endLat: 34.0269,
      endLon: -118.7603,
      startPlace: "Avalon, CA",
      endPlace: "Avalon, CA",
      env,
    });

    expect(result.url).toMatch(/trailscribe-journal/);
    expect(result.path).toContain("2026-05-02");
    expect(result.url).toContain("2026/05/02");
    const putCall = fetchMock.mock.calls[1];
    const body = JSON.parse((putCall[1]?.body ?? "{}") as string);
    const decoded = atob(body.content);
    expect(decoded).toContain("type: track");
    // Wall-clock span and moving time both recorded (#344).
    expect(decoded).toContain("duration_seconds: 1980\n");
    expect(decoded).toContain("moving_seconds: 1500\n");
    // 2.5 km → 1.55 mi (kmToMi(2.5) = 1.5534...); 35 m → 115 ft (mToFt(35) = 114.83...).
    // See #195 — frontmatter renamed to imperial.
    expect(decoded).toContain("distance_mi: 1.55");
    expect(decoded).toContain("elevation_gain_ft: 115");
    expect(decoded).toContain("route_shape: out-and-back");
    expect(decoded).toContain('start_place: "Avalon, CA"');
    expect(decoded).toContain('end_place: "Avalon, CA"');
    // Default JOURNAL_LOCATION_PRECISION=3 (#223).
    expect(decoded).toContain('location: { lat: 34.027, lon: -118.760, place: "Avalon, CA" }');
    // Haiku rendered with CommonMark soft-breaks (#195).
    expect(decoded).toContain("a  \nb  \nc");
  });
});

describe("publishTrackPost — published location (#223)", () => {
  const MOVING_METRICS: TrackMetrics = {
    pingCount: 14,
    startedAt: Date.parse("2026-05-02T15:51:30Z"),
    closedAt: Date.parse("2026-05-02T16:24:30Z"),
    durationSeconds: 1980,
    movingSeconds: 1980,
    distanceKm: 2.5,
    pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
    elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
    routeShape: "out-and-back",
    activityHint: "mixed",
  };

  // The 2026-09-12 shape: 4 pings, 4h17m45s, 0.019 km.
  const STATIONARY_METRICS: TrackMetrics = {
    ...MOVING_METRICS,
    pingCount: 4,
    durationSeconds: 15465,
    movingSeconds: 15465,
    closedAt: MOVING_METRICS.startedAt + 15465 * 1000,
    distanceKm: 0.019,
    routeShape: "stationary",
    activityHint: "stationary",
  };

  async function publishedMarkdown(
    metrics: TrackMetrics,
    precision: string,
    endPlace?: string,
    posts?: { title: string; url: string }[],
    sampling?: Parameters<typeof publishTrackPost>[0]["sampling"],
  ): Promise<string> {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ content: { sha: "a", path: "p", html_url: "x" }, commit: { sha: "c" } }),
          { status: 200 },
        ),
      );
    await publishTrackPost({
      title: "Where I stopped",
      haiku: "a\nb\nc",
      body: "B",
      metrics,
      endLat: 34.026912,
      endLon: -118.760301,
      startPlace: endPlace,
      endPlace,
      posts,
      sampling,
      env: makeTestEnv({ JOURNAL_LOCATION_PRECISION: precision }),
    });
    const body = JSON.parse((fetchMock.mock.calls[1][1]?.body ?? "{}") as string);
    fetchMock.mockRestore();
    return new TextDecoder().decode(Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0)));
  }

  const POSTS = [
    { title: "Sabrina Sunset", url: "https://x.test/a" },
    { title: "a\\b [c]", url: "https://x.test/b" },
  ];

  test("moving session ends with the link section; titles escape \\ [ ] as entities (#322)", async () => {
    const md = await publishedMarkdown(MOVING_METRICS, "3", "Avalon, CA", POSTS);
    expect(
      md.endsWith(
        "</small>\n\n## Posts from this outing\n\n- [Sabrina Sunset](https://x.test/a)\n- [a&#92;b &#91;c&#93;](https://x.test/b)",
      ),
    ).toBe(true);
  });

  test("no posts -> no section; the figures line is last", async () => {
    expect(await publishedMarkdown(MOVING_METRICS, "3", "Avalon, CA", [])).toMatch(
      /\nB\n\n<small>[^\n]+<\/small>$/,
    );
    expect(await publishedMarkdown(MOVING_METRICS, "3", "Avalon, CA")).not.toContain(
      "Posts from this outing",
    );
  });

  test("figures line: parked time is left out, except where the outing never left (#344)", async () => {
    const parked = { ...MOVING_METRICS, durationSeconds: 1980 + 8 * 3600, movingSeconds: 1980 };
    expect(await publishedMarkdown(parked, "3")).toContain("<small>1.6 mi · 33 min");
    const stayed = { ...STATIONARY_METRICS, durationSeconds: 8 * 3600, movingSeconds: 0 };
    expect(await publishedMarkdown(stayed, "3")).toContain("<small>8 h</small>");
  });

  test("figures line: moving, rough and stationary shapes (#393)", async () => {
    const moving = {
      ...MOVING_METRICS,
      durationSeconds: 8100,
      movingSeconds: 8100,
      distanceKm: 11.91,
    };
    moving.elevation = { gainM: 378, lossM: 0, minM: 0, maxM: 378 };
    expect(await publishedMarkdown(moving, "3")).toContain(
      "\nB\n\n<small>7.4 mi · 2 h 15 min · 1,240 ft up</small>",
    );
    const rough = {
      undersampled: true,
      speedRatio: 8,
      estimatedDistanceKm: 99,
      maxGapSeconds: 900,
    };
    expect(await publishedMarkdown(moving, "3", undefined, undefined, rough)).toContain(
      "<small>2 h 15 min</small>",
    );
    const flown = {
      ...moving,
      distanceKm: 4000,
      pace: { avgKmh: 270, p50Kmh: 100, p95Kmh: 880 },
    };
    expect(await publishedMarkdown(flown, "3")).toContain("<small>2,485.5 mi · 2 h 15 min</small>");
    const high = { ...moving, elevation: { ...moving.elevation, gainM: 1000 } };
    expect(await publishedMarkdown(high, "3")).toContain("· 3,281 ft up</small>");
    for (const sampling of [undefined, rough]) {
      expect(
        await publishedMarkdown(STATIONARY_METRICS, "3", undefined, undefined, sampling),
      ).toContain("\n<small>4 h 18 min</small>");
    }
    // Stationary by route shape alone also gets the time only.
    const shape = { ...moving, routeShape: "stationary" as const };
    expect(await publishedMarkdown(shape, "3")).toContain("<small>2 h 15 min</small>");
  });

  test("stationary session never gets the link section (D11), whatever the precision", async () => {
    for (const p of ["6", "3", "omit"]) {
      const md = await publishedMarkdown(STATIONARY_METRICS, p, "Avalon, CA", POSTS);
      expect(md).not.toContain("Posts from this outing");
      expect(md).not.toContain("https://x.test/a");
    }
  });

  test("stationary session omits coordinates even when precision is 6", async () => {
    const md = await publishedMarkdown(STATIONARY_METRICS, "6", "Avalon, CA");
    expect(md).toContain('location: { place: "Avalon, CA" }');
    expect(md).toContain("activity_hint: stationary");
    expect(md).toContain("route_shape: stationary");
    expect(md).not.toContain("lat:");
    expect(md).not.toContain("lon:");
  });

  test("stationary session with no place name publishes no location key", async () => {
    const md = await publishedMarkdown(STATIONARY_METRICS, "3");
    expect(md).not.toContain("location:");
  });

  test("under-sampled track flags the distance as a lower bound in frontmatter (#230)", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ content: { sha: "a", path: "p", html_url: "x" }, commit: { sha: "c" } }),
          { status: 200 },
        ),
      );
    await publishTrackPost({
      title: "Fog",
      haiku: "a\nb\nc",
      body: "B",
      metrics: STATIONARY_METRICS,
      sampling: {
        undersampled: true,
        speedRatio: 8.8,
        estimatedDistanceKm: 0.5,
        maxGapSeconds: 780,
      },
      endLat: 34.0,
      endLon: -118.0,
      env: makeTestEnv(),
    });
    const body = JSON.parse((fetchMock.mock.calls[1][1]?.body ?? "{}") as string);
    fetchMock.mockRestore();
    const md = atob(body.content);
    expect(md).toContain("distance_mi: 0.01");
    expect(md).toContain("distance_is_lower_bound: true");
    expect(md).toContain("estimated_distance_mi: 0.31");
  });

  test("moving session honours the configured precision", async () => {
    const md = await publishedMarkdown(MOVING_METRICS, "4", "Avalon, CA");
    expect(md).toContain('location: { lat: 34.0269, lon: -118.7603, place: "Avalon, CA" }');
  });

  test("moving session with 'omit' keeps only the place name", async () => {
    const md = await publishedMarkdown(MOVING_METRICS, "omit", "Avalon, CA");
    expect(md).toContain('location: { place: "Avalon, CA" }');
    expect(md).not.toContain("lat:");
  });
});

const FIXTURE_KML_E2E = readFileSync(
  resolve(__dirname, "fixtures/mapshare/pch-2026-05-02.kml"),
  "utf8",
);

async function sessionIdFor(imei: string, closedAtMs: number): Promise<string> {
  const buf = new TextEncoder().encode(`${imei}:${closedAtMs}`);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("session start window (#175 follow-up)", () => {
  test("Stop Track uses recordSessionStart's timestamp as d1 instead of the 12h lookback", async () => {
    const env = makeTestEnv();
    const { recordSessionStart } = await import("../src/core/tracking.js");
    const fetchMock = vi
      .spyOn(mapshareMod, "streamMapShareTrack")
      .mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "x",
      haiku: "a\nb\nc",
      body: "y",
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://x",
      path: "p",
      sha: "s",
    });

    const startedAt = Date.parse("2026-05-04T22:01:00Z");
    const closedAt = Date.parse("2026-05-04T22:05:00Z");
    await recordSessionStart(env, "300052030374220", startedAt);

    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: closedAt },
      env,
      "idem-window-1",
    );

    // streamMapShareTrack(env, startedAtMs, closedAtMs) — 4-min window, NOT a 12h lookback.
    const callArgs = fetchMock.mock.calls[0];
    expect(callArgs[1]).toBe(startedAt);
    expect(callArgs[2]).toBe(closedAt);
  });

  test("Stop Track without a recorded start refuses to publish (no lookback fallback)", async () => {
    vi.mocked(sendReply).mockClear();
    const env = makeTestEnv();
    const mapshareSpy = vi.spyOn(mapshareMod, "streamMapShareTrack");
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative");
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost");

    const closedAt = Date.parse("2026-05-04T22:43:45Z");
    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: closedAt },
      env,
      "idem-no-start",
    );

    // None of the publish-pipeline side effects should fire.
    expect(mapshareSpy).not.toHaveBeenCalled();
    expect(narrativeSpy).not.toHaveBeenCalled();
    expect(publishSpy).not.toHaveBeenCalled();
    // Operator gets the no-active-session SMS reply.
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendReply).mock.calls[0][1][0]).toContain("no active session");
  });

  test("Stop Track clears the start record so the next Stop without a fresh Start uses fallback", async () => {
    const env = makeTestEnv();
    const { recordSessionStart, readSessionStart } = await import("../src/core/tracking.js");
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "x",
      haiku: "a\nb\nc",
      body: "y",
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://x",
      path: "p",
      sha: "s",
    });

    await recordSessionStart(env, "300052030374220", Date.parse("2026-05-04T22:00:00Z"));
    expect(await readSessionStart(env, "300052030374220")).not.toBeNull();

    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: Date.parse("2026-05-04T22:05:00Z") },
      env,
      "idem-clear-1",
    );

    // After successful Stop Track, the start record is gone.
    expect(await readSessionStart(env, "300052030374220")).toBeNull();
  });
});

describe("handleStopTrack — end to end", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(sendReply).mockReset();
    vi.mocked(sendReply).mockResolvedValue({ count: 1 });
  });

  // Helper: seed a fresh mc 10 (Start Track) record before each handleStopTrack
  // invocation, since the production path always requires this — there is no
  // longer a lookback fallback (#175 fix).
  async function seedSessionStart(env: ReturnType<typeof makeTestEnv>, imei: string, atMs: number) {
    const { recordSessionStart } = await import("../src/core/tracking.js");
    await recordSessionStart(env, imei, atMs);
  }

  test("under-sampled track: lower-bound distance reaches prompt, post and SMS (#230)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    await seedSessionStart(env, imei, Date.parse("2026-09-12T12:01:00Z"));
    await recordTrackInterval(env, imei, 14400);
    // The recorded 2026-09-12 walk: 3 fixes over 900 s, device speeds 0 / 3 / 3 km/h.
    const ping = (iso: string, lat: number, velocityKmh: number) => ({
      t: Date.parse(iso),
      lat,
      lon: -118.0,
      alt: 10,
      velocityKmh,
      courseDeg: 0,
      validFix: true,
    });
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(
      streamPings([
        ping("2026-09-12T12:01:00Z", 34.0, 0),
        ping("2026-09-12T12:03:00Z", 34.0002545, 3),
        ping("2026-09-12T12:16:00Z", 34.000509, 3),
      ]),
    );
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Fog, 15°C" });
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "Fog",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://example.test/fog",
      path: "_posts/fog.md",
      sha: "abc",
    });

    await handleStopTrack(
      { imei, messageCode: 12, timeStamp: Date.parse("2026-09-12T12:16:00Z") },
      env,
      "idem-undersampled",
    );

    expect(narrativeSpy.mock.calls[0][0].sampling?.undersampled).toBe(true);
    expect(publishSpy.mock.calls[0][0].sampling?.undersampled).toBe(true);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply).toContain("Track posted: 0.0+mi (sparse fixes, interval 4h)");
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("parked tail: SMS and narrative get the drive's moving time, not the parked span (#344)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    await seedSessionStart(env, imei, Date.parse("2026-05-02T15:51:30Z"));
    // The recorded PCH drive, then the device left tracking in the parked car for 8 h.
    const drive = mapshareMod.parsePings(FIXTURE_KML_E2E);
    const last = drive[drive.length - 1];
    const at = (h: number) => ({ ...last, t: last.t + h * 3600 * 1000, velocityKmh: 0 });
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(
      streamPings([...drive, at(4), at(8)]),
    );
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 20°C" });
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "PCH",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://example.test/pch",
      path: "_posts/pch.md",
      sha: "abc",
    });

    await handleStopTrack(
      { imei, messageCode: 12, timeStamp: Date.parse("2026-05-03T00:24:30Z") },
      env,
      "idem-parked-tail",
    );

    const m = narrativeSpy.mock.calls[0][0].metrics;
    expect(m.durationSeconds).toBe(1980 + 8 * 3600);
    expect(m.movingSeconds).toBe(1980);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply.split("\n")[0]).toMatch(/^Track posted: .*, 33min$/);
    expect(reply).not.toContain("8h");
    // Parked hours must not make the drive look under-sampled (#344).
    expect(reply).not.toContain("+");
    expect(reply).not.toContain("(sparse fixes");
    expect(narrativeSpy.mock.calls[0][0].sampling?.undersampled).toBe(false);
    expect(publishSpy.mock.calls[0][0].sampling?.undersampled).toBe(false);
  });

  test("parked all along: still posted, not refused as too brief (#344)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    const start = Date.parse("2026-05-02T15:51:30Z");
    await seedSessionStart(env, imei, start);
    // No moving time at all: the reply gives the whole time, as the post does. The tiny-trip gate goes by the whole span.
    const pings = [0, 8 * 3600].map((sec) => ({
      t: start + sec * 1000,
      lat: 34,
      lon: -118,
      alt: 0,
      velocityKmh: 0,
      courseDeg: 0,
      validFix: true,
    }));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamPings(pings));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 20°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "Parked",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://example.test/parked",
      path: "_posts/parked.md",
      sha: "abc",
    });

    await handleStopTrack(
      { imei, messageCode: 12, timeStamp: start + 8 * 3600 * 1000 },
      env,
      "idem-parked-all",
    );

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendReply).mock.calls[0][1][0]).toContain(", 8h0m");
  });

  test("the weather call's UTC offset reaches the track publish (#345)", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    await seedSessionStart(env, imei, Date.parse("2026-09-12T12:01:00Z"));
    const ping = (iso: string, lat: number, velocityKmh: number) => ({
      t: Date.parse(iso),
      lat,
      lon: -118.0,
      alt: 10,
      velocityKmh,
      courseDeg: 0,
      validFix: true,
    });
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(
      streamPings([
        ping("2026-09-12T12:01:00Z", 34.011111, 4),
        ping("2026-09-12T12:03:00Z", 34.055555, 4),
        ping("2026-09-12T12:05:00Z", 34.099999, 4),
      ]),
    );
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({
      text: "Fog, 15°C",
      civil: { utcOffsetSeconds: -25200 },
    });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "Fog",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://example.test/fog",
      path: "_posts/fog.md",
      sha: "abc",
    });

    await handleStopTrack(
      { imei, messageCode: 12, timeStamp: Date.parse("2026-09-12T12:05:00Z") },
      env,
      "idem-offset",
    );

    expect(publishSpy.mock.calls[0][0].utcOffsetSeconds).toBe(-25200);
    // This Stop is long past its finish, so the reading's text is dropped (#393).
    expect(publishSpy.mock.calls[0][0].weather).toBeUndefined();
  });

  test("handleStopTrack passes its watch to generateTrackNarrative", async () => {
    const env = makeTestEnv();
    const imei = "300052030374220";
    await seedSessionStart(env, imei, Date.parse("2026-09-12T12:01:00Z"));
    await recordTrackInterval(env, imei, 14400);
    const ping = (iso: string, lat: number, velocityKmh: number) => ({
      t: Date.parse(iso),
      lat,
      lon: -118.0,
      alt: 10,
      velocityKmh,
      courseDeg: 0,
      validFix: true,
    });
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(
      streamPings([
        ping("2026-09-12T12:01:00Z", 34.0, 0),
        ping("2026-09-12T12:03:00Z", 34.0002545, 3),
        ping("2026-09-12T12:16:00Z", 34.000509, 3),
      ]),
    );
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Fog, 15°C" });
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "Fog",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://example.test/fog",
      path: "_posts/fog.md",
      sha: "abc",
    });
    const watch = { creditError: vi.fn(), success: vi.fn() };

    await handleStopTrack(
      { imei, messageCode: 12, timeStamp: Date.parse("2026-09-12T12:16:00Z") },
      env,
      "idem-watch",
      watch,
    );

    expect(narrativeSpy.mock.calls[0][0].watch).toBe(watch);
  });

  test("worst-case URL + under-sampled note: every page fits and the URL arrives whole (#249)", async () => {
    // Before #249 this reply was one 184-char string; sendReply's length guard
    // threw after the post was committed, so the device got nothing at all.
    const env = makeTestEnv();
    const imei = "300052030374220";
    await seedSessionStart(env, imei, Date.parse("2026-09-12T12:01:00Z"));
    await recordTrackInterval(env, imei, 14400);
    const ping = (iso: string, lat: number, velocityKmh: number) => ({
      t: Date.parse(iso),
      lat,
      lon: -118.0,
      alt: 10,
      velocityKmh,
      courseDeg: 0,
      validFix: true,
    });
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(
      streamPings([
        ping("2026-09-12T12:01:00Z", 34.0, 0),
        ping("2026-09-12T12:03:00Z", 34.0002545, 3),
        ping("2026-09-12T12:16:00Z", 34.000509, 3),
      ]),
    );
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Fog, 15°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "Alpenglow over the Sawtooth crest after a long, cold climb!",
      haiku: "a\nb\nc",
      body: "B",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const worstUrl =
      "https://brockamer.github.io/trailscribe-journal/2026/09/12/alpenglow-over-the-sawtooth-crest-after-a-long-col-10.html";
    vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: worstUrl,
      path: "_posts/x.md",
      sha: "abc",
    });

    await handleStopTrack(
      { imei, messageCode: 12, timeStamp: Date.parse("2026-09-12T12:16:00Z") },
      env,
      "idem-249-worst",
    );

    const pages = vi.mocked(sendReply).mock.calls[0][1];
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(160);
    expect(pages.filter((p) => p.includes(worstUrl))).toHaveLength(1);
    expect(pages[0]).toContain("Track posted: 0.0+mi (sparse fixes, interval 4h)");
    expect(pages.join("")).toContain("(live in ~1 min)");
  });

  test("fetches KML, generates narrative, publishes, replies, persists record", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode")
      .mockResolvedValueOnce("Avalon, CA") // start
      .mockResolvedValueOnce("Avalon, CA"); // end
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "PCH and back",
      haiku: "a\nb\nc",
      body: "Run + beach + return.",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://brockamer.github.io/trailscribe-journal/2026/05/02/pch.html",
      path: "_posts/2026-05-02-pch.md",
      sha: "abc",
    });

    const stopEvent: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    vi.spyOn(Date, "now").mockReturnValue(stopEvent.timeStamp + 60_000);
    await handleStopTrack(stopEvent, env, "idem-key-1");

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sendReply).toHaveBeenCalledTimes(1);
    const replyArgs = vi.mocked(sendReply).mock.calls[0];
    expect(replyArgs[0]).toBe("300052030374220");
    expect(replyArgs[1][0]).toContain("Track posted");
    expect(replyArgs[1][0]).toContain("trailscribe-journal");

    // F2: assert enrichment values flowed through to narrative
    const narrativeArgs = narrativeSpy.mock.calls[0][0];
    expect(narrativeArgs.startPlace).toBe("Avalon, CA");
    expect(narrativeArgs.endPlace).toBe("Avalon, CA");
    expect(narrativeArgs.weatherSummary).toBe("Sunny, 18°C");

    // F2: assert enrichment values flowed through to publish (F1)
    const publishArgs = publishSpy.mock.calls[0][0];
    expect(publishArgs.startPlace).toBe("Avalon, CA");
    expect(publishArgs.endPlace).toBe("Avalon, CA");

    const sessionId = await sessionIdFor("300052030374220", stopEvent.timeStamp);
    const stored = (await env.TS_TRACKS.get(
      `track:300052030374220:${sessionId}`,
      "json",
    )) as TrackSessionRecord;
    expect(stored).not.toBeNull();
    expect(stored.pingCount).toBe(14);
    expect(stored.journalUrl).toBe(
      "https://brockamer.github.io/trailscribe-journal/2026/05/02/pch.html",
    );

    // #173: LLM cost records under by_command.track (not .post) so !cost can
    // disaggregate publish-class commands.
    const ledger = await monthlyTotals(env);
    expect(ledger.by_command.track).toMatchObject({ requests: 1 });
    expect(ledger.by_command.post).toBeUndefined();
  });

  test("empty KML: logs warning, sends 'no breadcrumbs' reply, no publish", async () => {
    const env = makeTestEnv();
    const closedAt = Date.now();
    await seedSessionStart(env, "300052030374220", closedAt - 5 * 60 * 1000);
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub("<kml/>"));
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost");

    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: closedAt },
      env,
      "idem-key-2",
    );

    expect(publishSpy).not.toHaveBeenCalled();
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendReply).mock.calls[0][1][0]).toContain("no breadcrumbs");
  });

  test("single-ping KML: sends 'too brief' reply, no publish, no narrative (#197)", async () => {
    const env = makeTestEnv();
    const closedAt = Date.now();
    await seedSessionStart(env, "300052030374220", closedAt - 5 * 60 * 1000);

    // Minimal one-Placemark KML — mirrors the Garmin MapShare share-page shape
    // that produced the ghost-post bug (Session 1 on 2026-05-17: pingCount=1,
    // distance=0, but a real per-ping velocity that flowed through to the LLM
    // as a defensible-but-meaningless "drive at 65.6 mph" narrative).
    const singlePingKml = `<?xml version="1.0"?>
<kml><Document><Placemark>
  <TimeStamp><when>2026-05-18T03:09:30Z</when></TimeStamp>
  <ExtendedData>
    <Data name="Latitude"><value>34.02767</value></Data>
    <Data name="Longitude"><value>-118.75931</value></Data>
    <Data name="Elevation"><value>40.92 m</value></Data>
    <Data name="Velocity"><value>65.5 km/h</value></Data>
    <Data name="Course"><value>247.5</value></Data>
    <Data name="Valid GPS Fix"><value>True</value></Data>
  </ExtendedData>
</Placemark></Document></kml>`;

    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(singlePingKml));
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost");
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative");

    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: closedAt },
      env,
      "idem-key-too-brief",
    );

    expect(narrativeSpy).not.toHaveBeenCalled();
    expect(publishSpy).not.toHaveBeenCalled();
    expect(sendReply).toHaveBeenCalledTimes(1);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply).toContain("Track too brief");
    expect(reply).toContain("1 breadcrumb");
    // Reply must fit Garmin's 160-char Iridium limit
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("MapShare fetch failure sends a visible error reply (e.g. wrong access code after a device swap)", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    // A 401 from the KML feed is what a stale MAPSHARE_PASSWORD looks like — the
    // likeliest failure right after replacing the device, since the slug and
    // access code are bound to the Garmin device/account.
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockRejectedValue(
      new Error("MapShare feed returned 401"),
    );

    const stopEvent: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    // Same contract as the publish guard: reply first, then rethrow so
    // safeOrchestrate still markFailed()s and the checkpoint stays uncompleted.
    await expect(handleStopTrack(stopEvent, env, "idem-fetch-fail")).rejects.toThrow(/401/);

    expect(sendReply).toHaveBeenCalledTimes(1);
    const [imei, [reply]] = vi.mocked(sendReply).mock.calls[0];
    expect(imei).toBe("300052030374220");
    expect(reply).toContain("MapShare");
    expect(reply).toContain("401");
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("publish failure sends a visible error reply (device previously got nothing)", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "PCH and back",
      haiku: "a\nb\nc",
      body: "Run + beach + return.",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    vi.spyOn(publishMod, "publishTrackPost").mockRejectedValue(new Error("403 Bad credentials"));

    const stopEvent: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    // Must still propagate: safeOrchestrate (app.ts) needs the throw to
    // markFailed(), and the outer `publish_track` checkpoint must NOT cache
    // a completed result so a genuine Garmin retry re-attempts the publish
    // (see the #172 test below for that bound). The new behavior is the
    // sendReply call that now happens *before* the rethrow.
    await expect(handleStopTrack(stopEvent, env, "idem-publish-fail")).rejects.toThrow(
      /Bad credentials/,
    );

    expect(sendReply).toHaveBeenCalledTimes(1);
    const [imei, [reply]] = vi.mocked(sendReply).mock.calls[0];
    expect(imei).toBe("300052030374220");
    expect(reply).toContain("Bad credentials");
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("publish failure error reply truncates a long message but preserves the (interval: Xh) tag", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    await recordTrackInterval(env, "300052030374220", 14400);
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "PCH and back",
      haiku: "a\nb\nc",
      body: "Run + beach + return.",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    // A realistic GitHub Contents API 403 body is routinely 200+ chars —
    // long enough that a naive prefix + message concat would blow past
    // Garmin's 160-char Iridium cap once the (interval: 4h) tag is appended.
    const longMsg =
      "403 Forbidden: " +
      "Resource not accessible by personal access token. ".repeat(4) +
      "(request id: abc123)";
    vi.spyOn(publishMod, "publishTrackPost").mockRejectedValue(new Error(longMsg));

    const stopEvent: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    await expect(handleStopTrack(stopEvent, env, "idem-publish-fail-long")).rejects.toThrow();

    expect(sendReply).toHaveBeenCalledTimes(1);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply.length).toBeLessThanOrEqual(160);
    // Proves the interval-hint reserve worked — the tag survived truncation
    // rather than being silently clipped off the end.
    expect(reply.endsWith("(interval: 4h)")).toBe(true);
  });

  test("publish failure: if sendReply itself throws, the ORIGINAL publish error still propagates", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "PCH and back",
      haiku: "a\nb\nc",
      body: "Run + beach + return.",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    vi.spyOn(publishMod, "publishTrackPost").mockRejectedValue(new Error("403 Bad credentials"));
    // Reply delivery itself fails (dead link / bad API key). If this
    // rejection replaced the publish error, the idempotency record's
    // `error` field — what a replay/operator actually reads — would show
    // the IPC failure instead of the real cause. Worse than silent-void.
    vi.mocked(sendReply).mockRejectedValueOnce(new Error("network error: fetch failed"));

    const stopEvent: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    await expect(handleStopTrack(stopEvent, env, "idem-publish-fail-reply-down")).rejects.toThrow(
      /Bad credentials/,
    );
  });

  test("inner-LLM checkpoint: narrative cached when publish fails, re-run avoids fresh LLM call (#172)", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "PCH and back",
      haiku: "a\nb\nc",
      body: "Run + beach + return.",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    // First publish call throws (e.g. journal PAT expired); second succeeds.
    const publishSpy = vi
      .spyOn(publishMod, "publishTrackPost")
      .mockRejectedValueOnce(new Error("403 Bad credentials"))
      .mockResolvedValueOnce({
        url: "https://brockamer.github.io/trailscribe-journal/2026/05/02/pch.html",
        path: "_posts/2026-05-02-pch.md",
        sha: "abc",
      });

    const stopEvent: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    // First call: narrative succeeds, publish throws → outer checkpoint
    // doesn't cache `publish_track`, but inner `track_narrative` IS cached.
    await expect(handleStopTrack(stopEvent, env, "idem-cost-bound")).rejects.toThrow(
      /Bad credentials/,
    );
    expect(narrativeSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sendReply).toHaveBeenCalledTimes(1); // visible error reply on the failed attempt

    // Second call (Garmin retry): narrative cache hit → LLM NOT re-called;
    // publish runs again and succeeds this time.
    await handleStopTrack(stopEvent, env, "idem-cost-bound");
    expect(narrativeSpy).toHaveBeenCalledTimes(1); // <-- the bound: still 1, not 2
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(sendReply).toHaveBeenCalledTimes(2); // error reply + eventual success reply
  });

  // #201: refusal-SMS branches surface the device's last-known tracking
  // interval as a (interval: Xh) paren-tag when known. Latched on prior
  // events by recordTrackInterval (wired in src/app.ts non_free_text path).
  test("refusal SMS no_active_session: appends (interval: Xh) when known (#201)", async () => {
    const env = makeTestEnv();
    await recordTrackInterval(env, "300052030374220", 14400);
    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: Date.now() },
      env,
      "idem-201-noactive",
    );
    expect(sendReply).toHaveBeenCalledTimes(1);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply).toContain("no active session");
    expect(reply).toContain("(interval: 4h)");
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("refusal SMS no_pings: appends (interval: Xh) when known (#201)", async () => {
    const env = makeTestEnv();
    const closedAt = Date.now();
    await seedSessionStart(env, "300052030374220", closedAt - 5 * 60 * 1000);
    await recordTrackInterval(env, "300052030374220", 14400);
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub("<kml/>"));

    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: closedAt },
      env,
      "idem-201-nopings",
    );

    expect(sendReply).toHaveBeenCalledTimes(1);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply).toContain("no breadcrumbs");
    expect(reply).toContain("(interval: 4h)");
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("refusal SMS too_brief: appends (interval: Xh) when known (#201)", async () => {
    const env = makeTestEnv();
    const closedAt = Date.now();
    await seedSessionStart(env, "300052030374220", closedAt - 5 * 60 * 1000);
    await recordTrackInterval(env, "300052030374220", 14400);
    const singlePingKml = `<?xml version="1.0"?>
<kml><Document><Placemark>
  <TimeStamp><when>2026-05-18T03:09:30Z</when></TimeStamp>
  <ExtendedData>
    <Data name="Latitude"><value>34.02767</value></Data>
    <Data name="Longitude"><value>-118.75931</value></Data>
    <Data name="Elevation"><value>40.92 m</value></Data>
    <Data name="Velocity"><value>65.5 km/h</value></Data>
    <Data name="Course"><value>247.5</value></Data>
    <Data name="Valid GPS Fix"><value>True</value></Data>
  </ExtendedData>
</Placemark></Document></kml>`;
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(singlePingKml));

    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: closedAt },
      env,
      "idem-201-toobrief",
    );

    expect(sendReply).toHaveBeenCalledTimes(1);
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply).toContain("Track too brief");
    expect(reply).toContain("(interval: 4h)");
    expect(reply.length).toBeLessThanOrEqual(160);
  });

  test("refusal SMS: omits (interval: …) tag when never recorded (#201)", async () => {
    const env = makeTestEnv();
    await handleStopTrack(
      { imei: "300052030374220", messageCode: 12, timeStamp: Date.now() },
      env,
      "idem-201-nointerval",
    );
    const reply = vi.mocked(sendReply).mock.calls[0][1][0];
    expect(reply).toContain("no active session");
    expect(reply).not.toContain("interval:");
  });

  test("idempotent on replay: second handleStopTrack call short-circuits", async () => {
    const env = makeTestEnv();
    await seedSessionStart(env, "300052030374220", Date.parse("2026-05-02T15:51:30Z"));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
    vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
    vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
    vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
      title: "x",
      haiku: "a\nb\nc",
      body: "y",
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
      url: "https://x",
      path: "p",
      sha: "s",
    });

    const event: GarminEvent = {
      imei: "300052030374220",
      messageCode: 12,
      timeStamp: Date.parse("2026-05-02T16:24:30Z"),
    };

    const { writeRecord } = await import("../src/core/idempotency.js");
    await writeRecord(env, "idem-replay", { status: "received", receivedAt: Date.now() });

    await handleStopTrack(event, env, "idem-replay");
    await handleStopTrack(event, env, "idem-replay");

    expect(publishSpy).toHaveBeenCalledTimes(1);
  });
});

const IMEI = "300052030374220";
const STOP_EVENT: GarminEvent = {
  imei: IMEI,
  messageCode: 12,
  timeStamp: Date.parse("2026-05-02T16:24:30Z"),
};

/** Seed the session start and stub every external call on the happy path. */
async function stubHappyPath(env: ReturnType<typeof makeTestEnv>) {
  await recordSessionStart(env, IMEI, Date.parse("2026-05-02T15:51:30Z"));
  vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML_E2E));
  vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
  vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
  const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
    title: "PCH and back",
    haiku: "a\nb\nc",
    body: "Run + beach + return.",
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  });
  const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue({
    url: "https://brockamer.github.io/trailscribe-journal/2026/05/02/pch.html",
    path: "_posts/2026-05-02-pch.md",
    sha: "abc",
  });
  return { narrativeSpy, publishSpy };
}

/** Every SMS body handed to `sendReply`, in call order. */
function sentReplies(): string[] {
  return vi.mocked(sendReply).mock.calls.map((call) => call[1][0]);
}

// #219: every stage of the `publish_track` callback must either tell the
// device what failed or be unable to repeat a side effect on replay. The
// success-path reply runs after the journal commit, so before this fix a reply
// that threw left `publish_track` incomplete and a replay committed the post a
// second time (and recorded the LLM spend twice).
describe("handleStopTrack — failures around the publish (#219)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(sendReply).mockReset();
    vi.mocked(sendReply).mockResolvedValue({ count: 1 });
  });

  test("success reply fails, event replayed: the journal post is committed once", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    vi.mocked(sendReply).mockRejectedValueOnce(new Error("network error: fetch failed"));

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-reply")).rejects.toThrow(
      /fetch failed/,
    );
    await handleStopTrack(STOP_EVENT, env, "idem-219-reply");

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies()).toHaveLength(2);
    expect(sentReplies()[1]).toMatch(/^Track posted: /);
  });

  test("success reply fails, event replayed: the LLM spend is recorded once", async () => {
    const env = makeTestEnv();
    await stubHappyPath(env);
    vi.mocked(sendReply).mockRejectedValueOnce(new Error("network error: fetch failed"));

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-ledger")).rejects.toThrow();
    await handleStopTrack(STOP_EVENT, env, "idem-219-ledger");

    const ledger = await monthlyTotals(env);
    expect(ledger.by_command.track).toMatchObject({ requests: 1 });
  });

  test("success reply fails, replay: MapShare is not read again, so a feed error cannot refuse a live post", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    // The replay's feed would fail (password changed, feed down). It must not be read.
    const fetchSpy = vi
      .spyOn(mapshareMod, "streamMapShareTrack")
      .mockImplementationOnce(streamStub(FIXTURE_KML_E2E))
      .mockRejectedValue(new Error("MapShare 401"));
    vi.mocked(sendReply).mockRejectedValueOnce(new Error("network error: fetch failed"));

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-kml")).rejects.toThrow(/fetch failed/);
    await handleStopTrack(STOP_EVENT, env, "idem-219-kml");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies()[1]).toMatch(/^Track posted: /);
  });

  test("narrative failure: device gets an error SMS and the error propagates", async () => {
    const env = makeTestEnv();
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    narrativeSpy.mockRejectedValue(new Error("OpenRouter 502"));

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-narrative")).rejects.toThrow(
      /OpenRouter 502/,
    );

    expect(publishSpy).not.toHaveBeenCalled();
    expect(sentReplies()).toEqual(["Track publish failed: OpenRouter 502"]);
  });

  test("narrative blocked twice by the provider's filter: the error SMS names the filter (#270)", async () => {
    const env = makeTestEnv();
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    // Run the real narrative. The adapter is mocked in this file, so return what
    // chatCompletion gives after its one retry is also filtered (retry tested in
    // openrouter.test.ts).
    narrativeSpy.mockRestore();
    vi.mocked(chatCompletion).mockResolvedValue({
      id: "chatcmpl-test",
      choices: [
        {
          message: { role: "assistant", content: "" },
          finish_reason: "content_filter",
          native_finish_reason: "refusal",
        },
      ],
      usage: { prompt_tokens: 480, completion_tokens: 628, total_tokens: 1108 },
    });

    await expect(handleStopTrack(STOP_EVENT, env, "idem-270-filter")).rejects.toThrow(
      /blocked by the provider's filter/,
    );

    expect(publishSpy).not.toHaveBeenCalled();
    expect(sentReplies()).toEqual([
      "Track publish failed: LLM answer blocked by the provider's filter.",
    ]);
  });

  test("ledger failure: device gets an error SMS and the error propagates", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    vi.spyOn(env.TS_LEDGER, "put").mockRejectedValueOnce(new Error("KV put failed"));

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-ledger-fail")).rejects.toThrow(
      /KV put failed/,
    );

    expect(publishSpy).not.toHaveBeenCalled();
    expect(sentReplies()).toEqual(["Track publish failed: KV put failed"]);
  });

  test("record-store failure: SMS says the post is live; replay stores it without re-posting", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    // Armed after the session-start seed. The Q6-A stamp also writes to
    // TS_TRACKS (the `track_start:` key), so fail only storeTrackRecord's
    // `track:` write.
    const realPut = env.TS_TRACKS.put;
    let failed = false;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(function (
      this: KVNamespace,
      key,
      value,
      opts,
    ) {
      if (!failed && String(key).startsWith("track:")) {
        failed = true;
        return Promise.reject(new Error("KV put failed"));
      }
      return realPut.call(env.TS_TRACKS, key, value, opts);
    });

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-store")).rejects.toThrow(
      /KV put failed/,
    );
    expect(sentReplies()).toEqual(["Track posted, save failed: KV put failed"]);

    await handleStopTrack(STOP_EVENT, env, "idem-219-store");
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies()[1]).toMatch(/^Track posted: /);
  });

  test("an undeliverable error SMS is logged at error level", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    publishSpy.mockRejectedValue(new Error("403 Bad credentials"));
    vi.mocked(sendReply).mockRejectedValueOnce(new Error("network error: fetch failed"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(handleStopTrack(STOP_EVENT, env, "idem-219-loglevel")).rejects.toThrow();

    const records = errSpy.mock.calls.map((call) => JSON.parse(String(call[0])));
    expect(records).toContainEqual(
      expect.objectContaining({ event: "track_publish_error_reply_failed", level: "error" }),
    );
  });

  test("through the webhook: a re-delivered Stop Track after a failed reply posts once", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { publishSpy } = await stubHappyPath(env);
    vi.mocked(sendReply).mockRejectedValueOnce(new Error("network error: fetch failed"));
    const app = makeApp();
    const deliver = () =>
      app.request(
        "/garmin/ipc",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
          },
          body: JSON.stringify({ Version: "2.0", Events: [STOP_EVENT] }),
        },
        env,
      );

    expect((await deliver()).status).toBe(200);
    expect((await deliver()).status).toBe(200);

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies()).toHaveLength(2);
    expect(sentReplies()[1]).toMatch(/^Track posted: /);
  });
});

describe("Q6-A: Stop stamps the session stopped (#300)", () => {
  const S0 = Date.parse("2026-05-02T15:51:30Z");

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(sendReply).mockReset();
    vi.mocked(sendReply).mockResolvedValue({ count: 1 });
  });

  async function seedNoPings() {
    const env = makeTestEnv();
    await recordSessionStart(env, IMEI, S0);
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub("<kml/>"));
    return env;
  }

  test("no-pings Stop stamps the record with stoppedAt = closedAt", async () => {
    const env = await seedNoPings();
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-nopings");
    expect(await readSessionStart(env, IMEI)).toEqual({
      startedAt: S0,
      stoppedAt: STOP_EVENT.timeStamp,
    });
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("the stamp write uses a 24h TTL", async () => {
    const env = await seedNoPings();
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-ttl");
    const stamp = put.mock.calls.find((c) => c[0] === `track_start:${IMEI}`);
    expect(stamp?.[2]).toEqual({ expirationTtl: 86400 });
  });

  test("no-pings Stop then !note -> No open track", async () => {
    const env = await seedNoPings();
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-late");
    const r = await handleNote(
      { type: "note", text: "late" },
      { env, imei: IMEI, idemKey: "k-late", timeStamp: STOP_EVENT.timeStamp + 60_000 },
    );
    expect(r).toEqual({ body: "No open track; note not saved. Use !drop for a private note." });
  });

  test("re-delivered Stop after a fetch failure uses the original startedAt", async () => {
    const env = makeTestEnv();
    await stubHappyPath(env);
    const fetchMock = vi
      .spyOn(mapshareMod, "streamMapShareTrack")
      .mockRejectedValueOnce(new Error("MapShare 401"))
      .mockImplementation(streamStub(FIXTURE_KML_E2E));
    await expect(handleStopTrack(STOP_EVENT, env, "idem-q6a-retry")).rejects.toThrow(/401/);
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-retry");
    expect(fetchMock.mock.calls[1][1]).toBe(S0);
  });

  test("the stamp is written once across re-deliveries", async () => {
    const env = makeTestEnv();
    await stubHappyPath(env);
    vi.spyOn(mapshareMod, "streamMapShareTrack")
      .mockRejectedValueOnce(new Error("MapShare 401"))
      .mockImplementation(streamStub(FIXTURE_KML_E2E));
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await expect(handleStopTrack(STOP_EVENT, env, "idem-q6a-once")).rejects.toThrow(/401/);
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-once");
    const stamps = put.mock.calls.filter((c) => c[0] === `track_start:${IMEI}`);
    expect(stamps).toHaveLength(1);
  });

  test("a stamp failure does not block the Stop", async () => {
    const env = makeTestEnv();
    await stubHappyPath(env);
    const realPut = env.TS_TRACKS.put;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(function (
      this: KVNamespace,
      key,
      value,
      opts,
    ) {
      if (key === `track_start:${IMEI}`) return Promise.reject(new Error("KV put failed"));
      return realPut.call(env.TS_TRACKS, key, value, opts);
    });
    const errSpy = vi.mocked(console.error);
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-stampfail");
    expect(sentReplies()[0]).toMatch(/^Track posted: /);
    const stampLines = errSpy.mock.calls
      .map((c) => JSON.parse(String(c[0])) as { event: string; level: string })
      .filter((l) => l.event === "track_session_stop_stamp_failed");
    expect(stampLines).toHaveLength(1);
    expect(stampLines[0].level).toBe("warn");
  });

  test("a fresh Start reopens the session", async () => {
    const env = makeTestEnv();
    await recordSessionStart(env, IMEI, S0);
    await markSessionStopped(env, IMEI, { startedAt: S0 }, S0 + 1000);
    await recordSessionStart(env, IMEI, S0 + 5000);
    expect(await readOpenSessionStart(env, IMEI)).toBe(S0 + 5000);
  });
});

describe("handleStopTrack — track notes (#300)", () => {
  const S = Date.parse("2026-05-02T15:51:30Z");
  const C = STOP_EVENT.timeStamp;
  const KEY = `track_notes:${IMEI}`;
  // The session starts 3 min before the first fixture ping, so metrics.startedAt
  // (the first ping) differs from the track_start startedAt.
  const SS = S - 3 * 60_000;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(sendReply).mockReset();
    vi.mocked(sendReply).mockResolvedValue({ count: 1 });
  });

  const errLines = () =>
    vi
      .mocked(console.error)
      .mock.calls.map((c) => JSON.parse(String(c[0])) as { event: string; level: string });

  test("Stop feeds only in-window entries to narrative and publish, then clears the store", async () => {
    const env = makeTestEnv();
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    // #342: an older Start no longer overwrites an open newer one, so drop the
    // helper's seeded session before recording the earlier one.
    await env.TS_TRACKS.delete(`track_start:${IMEI}`);
    await recordSessionStart(env, IMEI, SS);
    await putJSON(env.TS_TRACKS, KEY, {
      notes: [
        { id: "late", sentAt: C + 60_000, text: "after stop" },
        { id: "n2", sentAt: S + 20 * 60_000, text: "lunch at the saddle" },
        { id: "stale", sentAt: SS - 60_000, text: "old session" },
        { id: "n1", sentAt: S + 12 * 60_000, text: "crossed the creek" },
      ],
      posts: [
        { id: "p1", sentAt: S + 5 * 60_000, title: "Sabrina Sunset", url: "https://x.test/a" },
      ],
    });
    await handleStopTrack(STOP_EVENT, env, "idem-300-window");
    expect(narrativeSpy.mock.calls[0][0].notes).toEqual([
      { sentAt: S + 12 * 60_000, text: "crossed the creek" },
      { sentAt: S + 20 * 60_000, text: "lunch at the saddle" },
    ]);
    const sabrina = {
      title: "Sabrina Sunset",
      url: "https://x.test/a",
      sentAt: S + 5 * 60_000,
    };
    expect(narrativeSpy.mock.calls[0][0].posts).toEqual([sabrina]);
    expect(publishSpy.mock.calls[0][0].posts).toEqual([sabrina]);
    // #342: the cleanup is scoped to the closed outing, so entries outside
    // [startedAt, closedAt] (a later session's, an earlier outing's) stay.
    const left = JSON.parse((await env.TS_TRACKS.get(KEY)) as string) as {
      notes: { id: string }[];
      posts: unknown[];
    };
    expect(left.notes.map((n) => n.id).sort()).toEqual(["late", "stale"]);
    expect(left.posts).toEqual([]);
  });

  test("Stop passes the notes and a post's home mark to the publisher (#404)", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    const post = { sentAt: S + 5 * 60_000, title: "A", url: "https://x.test/a", homeHint: true };
    await putJSON(env.TS_TRACKS, KEY, {
      notes: [{ id: "n", sentAt: S + 12 * 60_000, text: "home soon" }],
      posts: [{ id: "p", ...post }],
    });
    await handleStopTrack(STOP_EVENT, env, "idem-404");
    expect(publishSpy.mock.calls[0][0].words).toEqual(["home soon"]);
    expect(publishSpy.mock.calls[0][0].posts).toEqual([post]);
  });

  test("no store: narrative input carries empty notes and posts", async () => {
    const env = makeTestEnv();
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    await handleStopTrack(STOP_EVENT, env, "idem-300-empty");
    expect(narrativeSpy.mock.calls[0][0].notes).toEqual([]);
    expect(narrativeSpy.mock.calls[0][0].posts).toEqual([]);
    expect(publishSpy.mock.calls[0][0].posts).toEqual([]);
  });

  test("store read failure -> empty outing, post still published", async () => {
    const env = makeTestEnv();
    const { narrativeSpy } = await stubHappyPath(env);
    const realGet = env.TS_TRACKS.get;
    vi.spyOn(env.TS_TRACKS, "get").mockImplementation(function (
      this: KVNamespace,
      ...args: unknown[]
    ) {
      if (args[0] === KEY) return Promise.reject(new Error("KV get failed"));
      return (realGet as (...a: unknown[]) => unknown).call(env.TS_TRACKS, ...args);
    } as never);
    await handleStopTrack(STOP_EVENT, env, "idem-300-readfail");
    expect(narrativeSpy.mock.calls[0][0].notes).toEqual([]);
    expect(sentReplies()[0]).toMatch(/^Track posted: /);
    expect(errLines().map((l) => l.event)).toContain("track_notes_read_failed");
  });

  test("clear failure after the success reply does not resend", async () => {
    const env = makeTestEnv();
    await stubHappyPath(env);
    const realDelete = env.TS_TRACKS.delete;
    vi.spyOn(env.TS_TRACKS, "delete").mockImplementation(function (this: KVNamespace, key: string) {
      if (key === KEY) return Promise.reject(new Error("KV delete failed"));
      return realDelete.call(env.TS_TRACKS, key);
    });
    await handleStopTrack(STOP_EVENT, env, "idem-300-clearfail");
    await handleStopTrack(STOP_EVENT, env, "idem-300-clearfail");
    expect(sentReplies()).toHaveLength(1);
    expect(errLines().map((l) => l.event)).toContain("track_notes_clear_failed");
  });

  test("refused Stop (no pings) keeps the store", async () => {
    const env = makeTestEnv();
    await recordSessionStart(env, IMEI, S);
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub("<kml/>"));
    const rec = {
      notes: [{ id: "n1", sentAt: S + 60_000, text: "kept" }],
      posts: [],
    };
    await putJSON(env.TS_TRACKS, KEY, rec);
    await handleStopTrack(STOP_EVENT, env, "idem-300-refused");
    expect(JSON.parse((await env.TS_TRACKS.get(KEY)) as string)).toEqual(rec);
  });

  test("stationary session: titles still reach the narrative", async () => {
    const env = makeTestEnv();
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    const real = mapshareMod.parsePings(FIXTURE_KML_E2E);
    const still = real.map((p) => ({ ...p, lat: real[0].lat, lon: real[0].lon }));
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamPings(still));
    await putJSON(env.TS_TRACKS, KEY, {
      notes: [],
      posts: [
        { id: "p1", sentAt: S + 5 * 60_000, title: "Sabrina Sunset", url: "https://x.test/a" },
      ],
    });
    await handleStopTrack(STOP_EVENT, env, "idem-300-stationary");
    expect(narrativeSpy.mock.calls[0][0].posts?.map((x) => x.title)).toEqual(["Sabrina Sunset"]);
    expect(isStationary(publishSpy.mock.calls[0][0].metrics)).toBe(true);
  });

  test("replay after a publish failure re-sends the same posts; store cleared only after success", async () => {
    const env = makeTestEnv();
    const { publishSpy } = await stubHappyPath(env);
    await putJSON(env.TS_TRACKS, KEY, {
      notes: [],
      posts: [
        { id: "p1", sentAt: S + 5 * 60_000, title: "Sabrina Sunset", url: "https://x.test/a" },
      ],
    });
    publishSpy.mockRejectedValueOnce(new Error("GitHub 502"));
    await expect(handleStopTrack(STOP_EVENT, env, "idem-300-replay")).rejects.toThrow(/502/);
    expect(await env.TS_TRACKS.get(KEY)).not.toBeNull();
    await handleStopTrack(STOP_EVENT, env, "idem-300-replay");
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(publishSpy.mock.calls[1][0].posts).toEqual([
      { title: "Sabrina Sunset", url: "https://x.test/a", sentAt: S + 5 * 60_000 },
    ]);
    expect(await env.TS_TRACKS.get(KEY)).toBeNull();
  });
});

describe("handleStopTrack — where the weather and the clock come from (#393)", () => {
  const S = Date.parse("2026-05-02T15:51:30Z");
  const C = STOP_EVENT.timeStamp;
  const PDT = -7 * 3600;

  // Start, middle and finish far apart, so each lookup is told apart by latitude.
  const fix = (minute: number, lat: number, lon: number, velocityKmh: number) => ({
    t: S + minute * 60_000,
    lat,
    lon,
    alt: 10,
    velocityKmh,
    courseDeg: 0,
    validFix: true,
  });
  const MOVING = [
    fix(0, 34.011111, -118.111111, 5),
    fix(15, 34.055555, -118.155555, 5),
    fix(30, 34.099999, -118.199999, 5),
  ];
  const STILL = [
    fix(0, 34.011111, -118.111111, 0),
    fix(15, 34.011122, -118.111133, 0),
    fix(30, 34.011133, -118.111144, 0),
  ];
  const name = (lat: number) =>
    lat < 34.03 ? "Start Town, CA" : lat < 34.08 ? "Middle Town, CA" : "Finish Town, CA";

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(C + 60_000);
    vi.mocked(sendReply).mockReset();
    vi.mocked(sendReply).mockResolvedValue({ count: 1 });
    vi.mocked(chatCompletion).mockReset();
    vi.mocked(chatCompletion).mockResolvedValue({
      id: "x",
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({ title: "T", haiku: "a\nb\nc", body: "B" }),
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });

  async function run(
    pings: typeof MOVING,
    opts: { offsets?: (number | undefined)[]; posts?: object[]; failLookups?: boolean } = {},
  ) {
    const env = makeTestEnv({ JOURNAL_LOCATION_PRECISION: "3" });
    await recordSessionStart(env, IMEI, S);
    await putJSON(env.TS_TRACKS, `track_notes:${IMEI}`, {
      notes: [{ id: "n1", sentAt: S + 10 * 60_000, text: "made-up note" }],
      posts: opts.posts ?? [],
    });
    vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamPings(pings));
    vi.spyOn(geocodeMod, "reverseGeocode").mockImplementation(async (lat) =>
      opts.failLookups ? "unknown location" : name(lat),
    );
    const [startOffset, endOffset] = opts.offsets ?? [PDT, PDT];
    const weather = vi.spyOn(weatherMod, "currentWeatherDetail").mockImplementation(async (lat) => {
      const offset = lat === pings[0].lat ? startOffset : endOffset;
      return {
        text: opts.failLookups
          ? "weather unavailable"
          : `${lat === pings.at(-1)!.lat ? "70" : "50"}°F, 4mph, clear`,
        civil: offset === undefined ? undefined : { utcOffsetSeconds: offset },
      };
    });
    let md = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method !== "PUT") return new Response("not found", { status: 404 });
      const content = (JSON.parse(init.body as string) as { content: string }).content;
      md = new TextDecoder().decode(Uint8Array.from(atob(content), (c) => c.charCodeAt(0)));
      return new Response(
        JSON.stringify({ content: { sha: "a", path: "p", html_url: "x" }, commit: { sha: "c" } }),
        { status: 200 },
      );
    });
    await handleStopTrack({ ...STOP_EVENT, timeStamp: C }, env, `idem-393-${Math.random()}`);
    const prompt = vi.mocked(chatCompletion).mock.calls[0][0].req.messages[1].content as string;
    return { md, prompt, weather };
  }

  test("weather is read at the finish; places, location and coarsening are as before", async () => {
    const { md, prompt, weather } = await run(MOVING);
    expect(weather.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      [34.099999, -118.199999],
      [34.011111, -118.111111],
    ]);
    expect(md).toContain('weather: "70°F, 4mph, clear"');
    expect(md).toContain('  start_place: "Start Town, CA"');
    expect(md).toContain('  end_place: "Finish Town, CA"');
    expect(md).toContain('location: { lat: 34.100, lon: -118.200, place: "Finish Town, CA" }');
    expect(md).not.toMatch(/34\.0999|118\.1999|34\.011|Middle/);
    expect(prompt).toContain("Weather, one reading at the finish: 70°F, light wind, clear");
    expect(prompt).toContain("From: Start Town, CA\nTo: Finish Town, CA");
    expect(prompt).not.toMatch(/34\.\d|118\.\d|Middle/);
    expect(prompt).toContain("Set out: Saturday, May 2, 8:51 am (morning)\nFinished: 9:21 am");
    expect(prompt).toContain("- 9:01 am: made-up note");
  });

  test("a Stop delivered hours late does not call today's weather the finish's", async () => {
    vi.spyOn(Date, "now").mockReturnValue(C + 3 * 3_600_000);
    const { md, prompt } = await run(MOVING);
    expect(md).not.toMatch(/^weather:/m);
    expect(prompt).not.toContain("Weather");
    expect(prompt).toContain("Finished: 9:21 am");
    // The old reading's UTC offset still dates the post by the local day (#345).
    expect(md).toMatch(/^date: 2026-05-02 09:21:\d\d$/m);
    expect(md).toMatch(/^date_utc: 2026-05-02T16:21:\d\d\.000Z$/m);
  });

  test("the post is dated by the finish's offset, not the start's (#345)", async () => {
    const { md } = await run(MOVING, { offsets: [PDT + 3600, PDT] });
    expect(md).toMatch(/^date: 2026-05-02 09:21:\d\d$/m);
  });

  test("no offset at the finish: the post is dated by UTC (#345)", async () => {
    const { md } = await run(MOVING, { offsets: [PDT, undefined] });
    expect(md).toMatch(/^date: 2026-05-02T16:21:\d\d\.000Z$/m);
    expect(md).not.toMatch(/^date_utc:/m);
  });

  test("the writer is told what the track shows the outing was", async () => {
    const running = Array.from({ length: 16 }, (_, i) => fix(i * 2, 34 + i * 0.00285, -118.1, 9.5));
    expect((await run(running)).prompt).toContain("FACTS\nActivity: a run\n");
    vi.mocked(chatCompletion).mockClear();
    expect((await run(MOVING)).prompt).toContain("FACTS\nActivity: not on foot, or not all of it");
  });

  test("an outing flown in part shows no climb, however few fixes were in the air", async () => {
    // One 14 km hop in a minute among road fixes: p95 and the average stay at road speed.
    const road = (n: number, m0: number, lat0: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...fix(m0 + i * 0.5, lat0 + i * 0.006, -118.1, 80),
        alt: 100 + i * 20,
      }));
    const { md } = await run([...road(25, 0, 34), ...road(12, 13, 34.27)]);
    expect(md).toMatch(/<small>[\d,.]+ mi · \d+ min<\/small>/);
  });

  test("a stray position is left out of the figures", async () => {
    const walk = Array.from({ length: 16 }, (_, i) => fix(i * 2, 34 + i * 0.0015, -118.1, 5));
    const strayed = walk.map((p, i) => (i === 7 ? { ...p, lat: p.lat + 0.4 } : p));
    const clean = (await run(walk)).md.match(/<small>.*<\/small>/)![0];
    expect((await run(strayed)).md).toContain(clean);
  });

  async function runWithFault(
    fn: "dropStrays" | "outingParts",
    pings: typeof MOVING,
    opts?: Parameters<typeof run>[1],
  ) {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) => void lines.push(String(line)));
    vi.spyOn(activityMod, fn).mockImplementation(() => {
      throw new Error("made-up fault");
    });
    const out = await run(pings, opts);
    expect(vi.mocked(sendReply).mock.calls.at(-1)![1][0]).toMatch(/^Track posted: /);
    const skipped = lines.filter((l) => l.includes("track_step_skipped"));
    expect(skipped).toHaveLength(1);
    expect(JSON.parse(skipped[0])).toMatchObject({ level: "warn", error: "made-up fault" });
    return { ...out, step: (JSON.parse(skipped[0]) as { step: string }).step };
  }

  test("a throw in outingParts still posts, with no activity and no climb", async () => {
    // Climbs, so a climb figure would show if the outing were known not to be flown.
    const hilly = Array.from({ length: 16 }, (_, i) => ({
      ...fix(i * 2, 34 + i * 0.00285, -118.1, 9.5),
      alt: 100 + i * 20,
    }));
    expect((await run(hilly)).md).toContain(" ft up</small>");
    vi.mocked(chatCompletion).mockClear();
    const { md, prompt, step } = await runWithFault("outingParts", hilly);
    expect(step).toBe("outing_parts");
    expect(prompt).toContain("Activity: not known");
    expect(md).toMatch(/<small>3\.0 mi · 30 min<\/small>/);
  });

  test("a throw in dropStrays still posts, and never a parked location", async () => {
    // Parked, after a stale first fix 50 km away that would read as a trip.
    const parked = [
      fix(0, 34.5, -118.1, 0),
      ...Array.from({ length: 15 }, (_, i) => fix(2 + i * 2, 34.011111, -118.111111, 0)),
    ];
    const posts = [{ sentAt: S + 5 * 60_000, title: "Linked", url: "https://x.test/a" }];
    const { md, prompt, step } = await runWithFault("dropStrays", parked, { posts });
    expect(step).toBe("drop_strays");
    expect(md).not.toMatch(/lat:|lon:|34\.0|118\.1|x\.test|distance_mi| mi\b/);
    expect(md).toContain("<small>30 min</small>");
    expect(prompt).toContain("Activity: not known");
    expect(prompt).toContain("Distance: not known.");
    expect(prompt).not.toMatch(/flight|\d+ miles/);
  });

  test("failed lookups are left out of the page and the prompt", async () => {
    const { md, prompt } = await run(MOVING, { failLookups: true });
    for (const text of [md, prompt]) {
      expect(text).not.toMatch(/unknown location|weather unavailable/);
    }
    expect(md).toContain("location: { lat: 34.100, lon: -118.200 }");
  });

  test("start and finish in one weather cell share a single lookup", async () => {
    const { prompt, weather } = await run(STILL);
    expect(weather).toHaveBeenCalledTimes(1);
    // These fixes also share one place-name cell, so one lookup serves both.
    expect(geocodeMod.reverseGeocode).toHaveBeenCalledTimes(1);
    expect(prompt).toContain("There from: Saturday, May 2, 8:51 am (morning)");
    expect(prompt).toContain("There until: 9:21 am");
  });

  test("stationary: no coordinates anywhere in the file or the prompt", async () => {
    const { md, prompt } = await run(STILL);
    expect(md).toContain('location: { place: "Start Town, CA" }');
    for (const text of [md, prompt]) {
      expect(text).not.toMatch(/34\.\d|118\.\d|\blat\b|\blon\b/);
    }
    expect(prompt).toContain("Stayed in one place.");
  });

  test("captions reach the writer; old and bad captions keep the post link", async () => {
    const post = (id: string, minute: number, extra: object) => ({
      id,
      sentAt: S + minute * 60_000,
      title: `Title ${id}`,
      url: `https://x.test/${id}`,
      ...extra,
    });
    const { md, prompt } = await run(MOVING, {
      posts: [
        post("new", 12, { caption: "made-up\nred bridge" }),
        post("old", 13, {}),
        post("number", 14, { caption: 7 }),
        post("blank", 15, { caption: "   " }),
      ],
    });
    expect(prompt).toContain("- 9:03 am, with a photo or a post: made-up red bridge");
    expect(prompt).toContain(
      "Entries already posted along the way: Title old; Title number; Title blank",
    );
    for (const id of ["new", "old", "number", "blank"]) {
      expect(md).toContain(`[Title ${id}](https://x.test/${id})`);
    }
    expect(md.indexOf("<small>")).toBeLessThan(md.indexOf("## Posts from this outing"));
  });

  test.each([
    ["offsets differ", [-6 * 3600, PDT], "Set out: Saturday, May 2, 9:51 am"],
    [
      "no start offset",
      [undefined, PDT],
      "Set out: early morning\nFinished: Saturday, May 2, 9:21 am",
    ],
    ["no finish offset", [PDT, undefined], "Set out: Saturday, May 2, 8:51 am"],
    ["no offset at all", [undefined, undefined], "Set out: early morning\nFinished: morning"],
  ])("%s: the words carry no clock times", async (_label, offsets, facts) => {
    const { prompt } = await run(MOVING, { offsets });
    expect(prompt).toContain(facts);
    expect(prompt).toContain("YOUR WORDS\n- made-up note");
  });
});
