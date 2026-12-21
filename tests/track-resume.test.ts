import { describe, test, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import {
  handleStopTrack,
  readLastStop,
  readOpenSession,
  readOpenSessionStart,
  readSessionStart,
  recordSessionStart,
  STOP_TRACK_LEASE_TTL_SECONDS,
  TRACK_STREAM_MAX_BYTES,
  TRACK_RECORD_MAX_BYTES,
  storeTrackRecord,
} from "../src/core/tracking.js";
import {
  readTrackNotes,
  TRACK_NOTES_TTL_SECONDS,
  refreshTrackNotesTtl,
} from "../src/core/track-notes.js";
import { idempotencyKey, writeRecord } from "../src/core/idempotency.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
import { streamStub } from "./helpers/stream.js";
import * as mapshareMod from "../src/adapters/location/mapshare.js";
import * as narrativeMod from "../src/core/narrative.js";
import * as publishMod from "../src/adapters/publish/github-pages.js";
import * as geocodeMod from "../src/adapters/location/geocode.js";
import * as weatherMod from "../src/adapters/location/weather.js";
import type { GarminEvent } from "../src/core/types.js";
import type { Env } from "../src/env.js";

vi.mock("../src/adapters/ai/openrouter.js");
vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));

// #350: a Start while a session is open is a resume (one outing, more legs); a
// Stop closes the whole outing and splits off any later legs.

const FIXTURE_KML = readFileSync(
  resolve(__dirname, "fixtures/mapshare/pch-2026-05-02.kml"),
  "utf8",
);
const EMPTY_KML =
  '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>';
const ONE_PING_KML = `<?xml version="1.0"?>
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
const IMEI = "300052030374220";
const T0 = Date.parse("2026-05-02T15:51:30Z");
const T = Date.parse("2026-05-02T16:24:30Z");
const POSTED = {
  url: "https://brockamer.github.io/trailscribe-journal/2026/05/02/pch.html",
  path: "_posts/2026-05-02-pch.md",
  sha: "abc",
};

const stop = (ts: number): GarminEvent => ({ imei: IMEI, messageCode: 12, timeStamp: ts });
const start = (ts: number): GarminEvent => ({ imei: IMEI, messageCode: 10, timeStamp: ts });
const note = (ts: number, text: string): GarminEvent => ({
  imei: IMEI,
  messageCode: 3,
  timeStamp: ts,
  freeText: `!note ${text}`,
});

function deliverer(env: Env) {
  const app = makeApp();
  return (events: GarminEvent[]) =>
    app.request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: JSON.stringify({ Version: "2.0", Events: events }),
      },
      env,
    );
}

const sentReplies = (): string[] => vi.mocked(sendReply).mock.calls.map((c) => c[1][0]);

let lines: Record<string, unknown>[];
const logged = (event: string) => lines.filter((l) => l.event === event);

let env: Env;
let deliver: ReturnType<typeof deliverer>;
let fetchSpy: MockInstance<typeof mapshareMod.streamMapShareTrack>;
let narrativeSpy: MockInstance<typeof narrativeMod.generateTrackNarrative>;
let publishSpy: MockInstance<typeof publishMod.publishTrackPost>;

const seed = (rec: unknown) => env.TS_TRACKS.put(`track_start:${IMEI}`, JSON.stringify(rec));

/** Run `hook` once, right after the Stop's window has been stored. */
function afterWindowStored(hook: () => Promise<void>): void {
  const realPut = env.TS_IDEMPOTENCY.put;
  let done = false;
  vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
    this: unknown,
    ...args: Parameters<KVNamespace["put"]>
  ) {
    await realPut.apply(env.TS_IDEMPOTENCY, args);
    if (!done && String(args[0]).startsWith("track_window:")) {
      done = true;
      await hook();
    }
  } as never);
}

/** Count `track_start:` writes (put) made from now on. */
function countStartPuts(): { n: () => number } {
  const realPut = env.TS_TRACKS.put;
  let n = 0;
  vi.spyOn(env.TS_TRACKS, "put").mockImplementation(async function (
    this: unknown,
    ...args: Parameters<KVNamespace["put"]>
  ) {
    if (args[0] === `track_start:${IMEI}`) n++;
    await realPut.apply(env.TS_TRACKS, args);
  } as never);
  return { n: () => n };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(sendReply).mockReset();
  vi.mocked(sendReply).mockResolvedValue({ count: 1 });
  lines = [];
  const capture = (line: unknown) => {
    try {
      lines.push(JSON.parse(String(line)) as Record<string, unknown>);
    } catch {
      // not a structured line
    }
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
  deliver = deliverer(env);
  fetchSpy = vi
    .spyOn(mapshareMod, "streamMapShareTrack")
    .mockImplementation(streamStub(FIXTURE_KML));
  vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
  vi.spyOn(weatherMod, "currentWeather").mockResolvedValue("Sunny, 18°C");
  narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
    title: "PCH and back",
    haiku: "a\nb\nc",
    body: "Run + beach + return.",
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  });
  publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue(POSTED);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("field test replay (#350)", () => {
  const events = (
    JSON.parse(
      readFileSync(
        resolve(__dirname, "fixtures/garmin-replay/track-resume-2026-12-16.json"),
        "utf8",
      ),
    ) as { Events: GarminEvent[] }
  ).Events;
  const startsAndNotes = events.slice(0, -2);
  const lastStart = events[events.length - 2];
  const theStop = events[events.length - 1];

  async function check(): Promise<void> {
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.anything(),
      events[0].timeStamp,
      theStop.timeStamp,
      expect.anything(),
    );
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual([
      "coffee at the trailhead",
      "last stretch home",
    ]);
    expect(await readSessionStart(env, IMEI)).toBeNull();
  }

  test("5 Starts and 1 Stop (Stop first, the equal Start after): one post from the first Start", async () => {
    for (const e of startsAndNotes) await deliver([e]);
    await deliver([theStop]);
    await deliver([lastStart]);
    await check();
    expect(logged("track_session_resumed")).toHaveLength(3);
    expect(logged("track_session_start_ignored")[0].reason).toBe("same_as_stop");
  });

  test("same-timestamp Start before the Stop: still one post", async () => {
    for (const e of startsAndNotes) await deliver([e]);
    await deliver([lastStart]);
    await deliver([theStop]);
    await check();
    expect(logged("track_session_resumed")).toHaveLength(4);
  });
});

describe("Stop splits an outing (#350)", () => {
  test("foreman: outing 2 Start, late Stop for outing 1, then outing 2's Stop: one post each", async () => {
    const t1 = T;
    const t2 = T + 15_000;
    const t3 = T + 3_600_000;
    await deliver([start(T0)]);
    await deliver([start(t2)]);
    await deliver([stop(t1)]);
    await deliver([stop(t3)]);

    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [T0, t1],
      [t2, t3],
    ]);
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });

  test("late Stop t0<t1<t2: posts [t0,t1], t2 stays open, the next Stop posts [t2,…]", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    expect(logged("track_stop_splits_outing")).toHaveLength(1);
    expect(logged("track_stop_closes_previous")).toHaveLength(0);

    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
    expect(publishSpy).toHaveBeenCalledTimes(2);
  });

  test("a late Stop between two resumes splits at the first leg after it", async () => {
    await deliver([start(T0)]);
    await deliver([start(T - 60_000)]);
    await deliver([start(T + 15_000)]);
    await deliver([start(T + 30_000)]);
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(await readSessionStart(env, IMEI)).toEqual({
      startedAt: T + 15_000,
      legStarts: [T + 30_000],
    });
  });

  test("resume then same-timestamp Start/Stop, Start first: one post, nothing open", async () => {
    await deliver([start(T0)]);
    await deliver([start(T - 600_000)]);
    await deliver([start(T)]);
    await deliver([stop(T)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });

  test("resume then same-timestamp Start/Stop, Stop first: the Start is ignored", async () => {
    await deliver([start(T0)]);
    await deliver([start(T - 600_000)]);
    await deliver([stop(T)]);
    await deliver([start(T)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(logged("track_session_start_ignored").at(-1)?.reason).toBe("same_as_stop");
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("a same-timestamp Start after window resolution, before the split, is dropped from the legs", async () => {
    await deliver([start(T0)]);
    afterWindowStored(async () => {
      expect((await recordSessionStart(env, IMEI, T)).status).toBe("resumed");
    });
    await deliver([stop(T)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("a same-timestamp Start between the tombstone and the split is ignored", async () => {
    await deliver([start(T0)]);
    const realPut = env.TS_TRACKS.put;
    let result: unknown;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      await realPut.apply(env.TS_TRACKS, args);
      if (String(args[0]).startsWith("track_last_stop:") && result === undefined) {
        result = await recordSessionStart(env, IMEI, T);
      }
    } as never);
    await deliver([stop(T)]);
    expect(result).toEqual({ status: "ignored", reason: "same_as_stop" });
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });

  test("a late Stop that is refused (no breadcrumbs) still splits; !note works for the next outing", async () => {
    fetchSpy.mockImplementation(streamStub(EMPTY_KML));
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);
    expect(sentReplies()[0]).toMatch(/no breadcrumbs/);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([note(T + 60_000, "next")]);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toEqual(["next"]);
  });

  test("a late Stop refused with one breadcrumb still splits", async () => {
    fetchSpy.mockImplementation(streamStub(ONE_PING_KML));
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);
    expect(sentReplies()[0]).toMatch(/1 breadcrumb/);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("a late Stop whose MapShare read throws still splits", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("a single Start/Stop writes the record twice and deletes it; no resume or split logs", async () => {
    const puts = countStartPuts();
    const del = vi.spyOn(env.TS_TRACKS, "delete");
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    expect(puts.n()).toBe(2);
    expect(del.mock.calls.filter((c) => c[0] === `track_start:${IMEI}`)).toHaveLength(1);
    expect(logged("track_session_resumed")).toHaveLength(0);
    expect(logged("track_stop_splits_outing")).toHaveLength(0);
  });
});

describe("retried Stops do not rewrite the record (#350)", () => {
  test("a retried late Stop after the split does not promote the next outing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-350-retry")).rejects.toThrow();
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    const puts = countStartPuts();
    await handleStopTrack(stop(T), env, "idem-350-retry");
    expect(puts.n()).toBe(0);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("a retry after the next outing's own Stop stamped it writes nothing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-350-stamped")).rejects.toThrow();
    fetchSpy.mockImplementationOnce(streamStub(EMPTY_KML));
    await deliver([stop(T + 600_000)]);
    const stamped = await readSessionStart(env, IMEI);
    expect(stamped).toEqual({ startedAt: T + 15_000, stoppedAt: T + 600_000 });
    const puts = countStartPuts();
    await handleStopTrack(stop(T), env, "idem-350-stamped");
    expect(puts.n()).toBe(0);
    expect(await readSessionStart(env, IMEI)).toEqual(stamped);
  });

  test("a retry after the next outing's Stop deleted the record does not recreate it", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-350-deleted")).rejects.toThrow();
    await deliver([stop(T + 600_000)]);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    await handleStopTrack(stop(T), env, "idem-350-deleted");
    expect(await readSessionStart(env, IMEI)).toBeNull();
    expect(publishSpy).toHaveBeenCalledTimes(2);
  });

  test("webhook with a stale lease marker: 503, then the retry posts once and leaves the next outing", async () => {
    // Pin the clock near the fixture era so the open record's 24 h deadline is live.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T + 20_000);
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    publishSpy.mockReturnValueOnce(new Promise(() => undefined));
    const t0 = Date.now();
    void deliver([stop(T)]);
    await vi.waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(t0 + 2_000);
    expect((await deliver([stop(T)])).status).toBe(503);
    now.mockReturnValue(t0 + (STOP_TRACK_LEASE_TTL_SECONDS + 1) * 1000);
    expect((await deliver([stop(T)])).status).toBe(200);
    expect(sentReplies().filter((r) => /^Track posted: /.test(r))).toHaveLength(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });
});

describe("stale reads (#347 case 2, #350)", () => {
  test("a Start from a stale read rewrites the record without the stamp; the next Stop still posts only the new outing", async () => {
    await deliver([start(T0)]);
    narrativeSpy.mockImplementationOnce(async () => {
      const staleRecord = JSON.stringify({ startedAt: T0 });
      const realGet = env.TS_TRACKS.get;
      const spy = vi.spyOn(env.TS_TRACKS, "get").mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        if (args[0] === `track_start:${IMEI}`) return staleRecord;
        if (args[0] === `track_last_stop:${IMEI}`) return null;
        return (realGet as (...a: unknown[]) => unknown).apply(env.TS_TRACKS, args);
      } as never);
      try {
        await deliver([start(T + 15_000)]);
      } finally {
        spy.mockRestore();
      }
      return {
        title: "t",
        haiku: "a\nb\nc",
        body: "b",
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    });
    await deliver([stop(T)]);

    // The stale Start resumed over the stamp; reads rebase against the tombstone.
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 15_000);
    await deliver([note(T + 30_000, "new outing")]);
    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
    expect(narrativeSpy.mock.calls.at(-1)?.[0].notes?.map((n) => n.text)).toEqual(["new outing"]);
  });

  test("a stale-written record is corrected on read with no Stop-side write", async () => {
    await seed({ startedAt: T0, legStarts: [T + 15_000] });
    await env.TS_TRACKS.put(
      `track_last_stop:${IMEI}`,
      JSON.stringify({ closedAt: T, startedAt: T0 }),
    );
    const puts = countStartPuts();
    expect(await readOpenSession(env, IMEI)).toEqual({ startedAt: T + 15_000, floor: T0 });
    expect(puts.n()).toBe(0);
  });
});

describe("recordSessionStart (#350)", () => {
  test("a Start over an open record is resumed: one outing, a leg start", async () => {
    await recordSessionStart(env, IMEI, T0);
    const res = await recordSessionStart(env, IMEI, T);
    expect(res).toMatchObject({ status: "resumed", startedAt: T0, legCount: 1 });
    expect(res.gapSeconds).toBe((T - T0) / 1000);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T0, legStarts: [T] });
  });

  test("the resume log reports the leg, the gap and the leg count", async () => {
    await deliver([start(T0)]);
    await deliver([start(T)]);
    const line = logged("track_session_resumed")[0];
    expect(line).toMatchObject({
      imei: IMEI,
      startedAt: T0,
      legStart: T,
      gapSeconds: (T - T0) / 1000,
      legCount: 1,
    });
    expect(logged("track_session_start_recorded")).toHaveLength(1);
  });

  test("a leg dropped at the cap is reported; the new start itself is never reported as dropped", async () => {
    const legs = Array.from({ length: 24 }, (_, i) => T0 + 1000 * (i + 10));
    await seed({ startedAt: T0, legStarts: legs });
    const newest = await recordSessionStart(env, IMEI, T0 + 1000 * 100);
    expect(newest).toMatchObject({ status: "resumed", droppedLegStart: legs[0], legCount: 24 });

    await seed({ startedAt: T0, legStarts: legs });
    const oldest = await recordSessionStart(env, IMEI, T0 + 1000);
    expect(oldest.status).toBe("resumed");
    expect(oldest.droppedLegStart).toBeUndefined();
    expect(oldest.legCount).toBe(24);
  });

  test("a Start older than the last Stop is ignored (older_than_stop)", async () => {
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    const res = await recordSessionStart(env, IMEI, T - 1000);
    expect(res).toEqual({ status: "ignored", reason: "older_than_stop" });
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });

  test("Q376: Stop then a Start 5 minutes later posts, then opens a new outing (not a resume)", async () => {
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    const res = await recordSessionStart(env, IMEI, T + 300_000);
    expect(res.status).toBe("recorded");
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 300_000 });
  });

  test("a Start 24 h+ after the last write begins a new outing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    await recordSessionStart(env, IMEI, T0);
    vi.setSystemTime(T0 + 25 * 3_600_000);
    const res = await recordSessionStart(env, IMEI, T0 + 25 * 3_600_000);
    expect(res.status).toBe("recorded");
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T0 + 25 * 3_600_000 });
  });
});

describe("rebased-record edge cases (#350)", () => {
  test("(b) an emptied unstamped record resolves to no active session; no second post", async () => {
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    // A stale read lets a late leg write {T0, legStarts:[L]} after the delete.
    await seed({ startedAt: T0, legStarts: [T - 60_000] });
    vi.mocked(sendReply).mockClear();
    await deliver([stop(T + 600_000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies().at(-1)).toMatch(/no active session/);
  });

  test("(c) a stamped record plus a later Stop still posts [startedAt, closedAt] (D15)", async () => {
    fetchSpy.mockImplementationOnce(streamStub(EMPTY_KML));
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "kept")]);
    await deliver([stop(T)]);
    expect(sentReplies().at(-1)).toMatch(/no breadcrumbs/);
    await deliver([stop(T + 300_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T0,
      T + 300_000,
      expect.anything(),
    );
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["kept"]);
  });
});

describe("legacy previousStartedAt records (#350)", () => {
  test("legacy {T+15, prev T0} + Stop at T closes [T0,T], logs closes_previous, leaves {T+15}", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0 });
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(logged("track_stop_closes_previous")).toHaveLength(1);
    expect(logged("track_stop_splits_outing")).toHaveLength(0);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("legacy open record + Stop after its start posts [start, stop]", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0 });
    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
    expect(logged("track_stop_closes_previous")).toHaveLength(0);
  });

  test("legacy retired stamp + a later Stop posts [T0, stop] then clears", async () => {
    await seed({ startedAt: T, stoppedAt: T, previousStartedAt: T0 });
    await deliver([stop(T + 300_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T0,
      T + 300_000,
      expect.anything(),
    );
    expect(logged("track_stop_closes_previous")).toHaveLength(1);
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });

  test("legacy floor keeps the earlier outing's notes when the new session appends", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0 });
    await env.TS_TRACKS.put(
      `track_notes:${IMEI}`,
      JSON.stringify({ notes: [{ id: "old-1", sentAt: T - 120_000, text: "old" }], posts: [] }),
    );
    await deliver([note(T + 30_000, "new")]);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toEqual(["old", "new"]);
    expect((await readOpenSession(env, IMEI))?.floor).toBe(T0);
  });

  test("a Start onto a legacy open record keeps previousStartedAt and adds a leg", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0 });
    const res = await recordSessionStart(env, IMEI, T + 60_000);
    expect(res.status).toBe("resumed");
    expect(await readSessionStart(env, IMEI)).toEqual({
      startedAt: T + 15_000,
      legStarts: [T + 60_000],
      previousStartedAt: T0,
    });
  });

  test("a stored old-shape {kind:previous} window is honoured on retry", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0 });
    await env.TS_IDEMPOTENCY.put(
      "track_window:idem-350-old-window",
      JSON.stringify({
        kind: "previous",
        startedAt: T0,
        retireCurrent: false,
        currentStartedAt: T + 15_000,
      }),
    );
    await handleStopTrack(stop(T), env, "idem-350-old-window");
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });
});

describe("tombstone is kept (#350)", () => {
  test("a finished Stop leaves track_last_stop in place", async () => {
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    expect((await readLastStop(env, IMEI))?.closedAt).toBe(T);
  });
});

/** Make the next `put` of a key starting with `prefix` throw once. */
function failPutOnce(kv: KVNamespace, prefix: string): void {
  const realPut = kv.put;
  let done = false;
  vi.spyOn(kv, "put").mockImplementation(async function (
    this: unknown,
    ...args: Parameters<KVNamespace["put"]>
  ) {
    if (!done && String(args[0]).startsWith(prefix)) {
      done = true;
      throw new Error("kv put failed");
    }
    await realPut.apply(kv, args);
  } as never);
}

describe("review fixes (#350)", () => {
  test("1a: window put fails, the split ran, attempt 1 dies: the retry still posts the closed outing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    failPutOnce(env.TS_IDEMPOTENCY, "track_window:");
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-350-w1")).rejects.toThrow();
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await handleStopTrack(stop(T), env, "idem-350-w1");
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("1b: a cached miss of the stored window re-resolves to the same outing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-350-w2")).rejects.toThrow();
    await env.TS_IDEMPOTENCY.delete("track_window:idem-350-w2");
    await handleStopTrack(stop(T), env, "idem-350-w2");
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("2: legacy retire keeps a leg that resumed after it; the next Stop posts from that leg", async () => {
    await seed({ startedAt: T, previousStartedAt: T0 });
    expect((await recordSessionStart(env, IMEI, T + 60_000)).status).toBe("resumed");
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 60_000);
    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 60_000,
      T + 600_000,
      expect.anything(),
    );
    expect(publishSpy).toHaveBeenCalledTimes(2);
  });

  test("3: an old stored current window drops previousStartedAt so outing 1 cannot post twice", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0 });
    await env.TS_IDEMPOTENCY.put(
      "track_window:idem-350-p7",
      JSON.stringify({ kind: "current", startedAt: T0 }),
    );
    await handleStopTrack(stop(T), env, "idem-350-p7");
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([stop(T + 15_000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("4: a retried late Stop does not stamp over a next outing the tombstone has passed", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-350-p3")).rejects.toThrow();
    await env.TS_TRACKS.put(
      `track_last_stop:${IMEI}`,
      JSON.stringify({ closedAt: T + 600_000, startedAt: T + 15_000 }),
    );
    fetchSpy.mockImplementationOnce(streamStub(EMPTY_KML));
    await handleStopTrack(stop(T), env, "idem-350-p3");
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    expect(logged("track_session_changed_during_stop").length).toBeGreaterThan(0);
  });

  test("6: the tombstone write fails: the Stop still replies and the next outing behaves", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    failPutOnce(env.TS_TRACKS, "track_last_stop:");
    await deliver([stop(T)]);
    expect(logged("track_last_stop_write_failed")).toHaveLength(1);
    expect(sentReplies().some((r) => /^Track posted: /.test(r))).toBe(true);
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 15_000);
    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
  });

  test("6: the split write fails: the Stop still replies and a read still opens the next outing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    failPutOnce(env.TS_TRACKS, "track_start:");
    await deliver([stop(T)]);
    expect(logged("track_session_stop_stamp_failed")).toHaveLength(1);
    expect(sentReplies().some((r) => /^Track posted: /.test(r))).toBe(true);
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 15_000);
    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
  });

  test("6: the stamp write fails: the Stop still replies and the session reads as closed", async () => {
    await deliver([start(T0)]);
    failPutOnce(env.TS_TRACKS, "track_start:");
    await deliver([stop(T)]);
    expect(logged("track_session_stop_stamp_failed")).toHaveLength(1);
    expect(sentReplies().some((r) => /^Track posted: /.test(r))).toBe(true);
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("6: a later-timestamp Start between the tombstone and the split survives the split", async () => {
    await deliver([start(T0)]);
    const realPut = env.TS_TRACKS.put;
    let done = false;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      await realPut.apply(env.TS_TRACKS, args);
      if (!done && String(args[0]).startsWith("track_last_stop:")) {
        done = true;
        await recordSessionStart(env, IMEI, T + 15_000);
      }
    } as never);
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([stop(T + 600_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
  });

  test("6: a Stop equal to the outing's first start, with later legs, retires nothing and keeps the legs", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T0)]);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });
});

/** A MapShare share-page KML with one Placemark per `[seconds, lat, lon]`. */
function kmlOf(points: [number, number, number][]): string {
  const base = Date.parse("2026-05-02T16:00:00Z");
  const marks = points
    .map(
      ([sec, lat, lon]) => `<Placemark>
  <TimeStamp><when>${new Date(base + sec * 1000).toISOString().replace(".000", "")}</when></TimeStamp>
  <ExtendedData>
    <Data name="Latitude"><value>${lat}</value></Data>
    <Data name="Longitude"><value>${lon}</value></Data>
    <Data name="Elevation"><value>40.92 m</value></Data>
    <Data name="Velocity"><value>1.5 km/h</value></Data>
    <Data name="Course"><value>247.5</value></Data>
    <Data name="Valid GPS Fix"><value>True</value></Data>
  </ExtendedData>
</Placemark>`,
    )
    .join("\n");
  return `<?xml version="1.0"?>\n<kml><Document>${marks}</Document></kml>`;
}
const LAT = 34.02767;
const LON = -118.75931;
/** About 55 m north per 0.0005 degrees. */
const near = (sec: number): [number, number, number] => [sec, LAT + (sec > 0 ? 0.0005 : 0), LON];

describe("tiny trips (#350)", () => {
  async function stopWith(kml: string, ts = T): Promise<void> {
    fetchSpy.mockImplementation(streamStub(kml));
    await deliver([stop(ts)]);
  }

  test("90 s and 50 m is refused as too brief", async () => {
    await deliver([start(T0)]);
    await stopWith(kmlOf([near(0), near(90)]));
    expect(publishSpy).not.toHaveBeenCalled();
    expect(narrativeSpy).not.toHaveBeenCalled();
    expect(sentReplies()[0]).toContain("Track too brief — 2 breadcrumbs.");
    expect(sentReplies()[0].length).toBeLessThanOrEqual(160);
    expect(logged("track_too_brief")[0]).toMatchObject({
      pingCount: 2,
      elapsedSeconds: 90,
    });
    expect(logged("track_too_brief")[0].distanceKm).toBeLessThan(0.2);
  });

  test("a refusal makes no geocode or weather call", async () => {
    await deliver([start(T0)]);
    await stopWith(kmlOf([near(0), near(90)]));
    expect(geocodeMod.reverseGeocode).not.toHaveBeenCalled();
    expect(weatherMod.currentWeather).not.toHaveBeenCalled();
  });

  test("90 s and 0.5 km posts", async () => {
    await deliver([start(T0)]);
    await stopWith(
      kmlOf([
        [0, LAT, LON],
        [90, LAT + 0.0045, LON],
      ]),
    );
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(logged("track_too_brief")).toHaveLength(0);
  });

  test("10 min and 50 m posts", async () => {
    await deliver([start(T0)]);
    await stopWith(kmlOf([near(0), near(600)]));
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("exactly 120 s and 50 m posts", async () => {
    await deliver([start(T0)]);
    await stopWith(kmlOf([near(0), near(120)]));
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("the one-point rule runs first", async () => {
    await deliver([start(T0)]);
    await stopWith(kmlOf([[0, LAT, LON]]));
    expect(sentReplies()[0]).toContain("1 breadcrumb.");
    expect(logged("track_too_brief")[0].pingCount).toBe(1);
  });

  test("notes survive a tiny-trip refusal and a second Stop uses them", async () => {
    await deliver([start(T0)]);
    await deliver([note(T0 + 30_000, "coffee")]);
    await stopWith(kmlOf([near(0), near(90)]), T0 + 90_000);
    expect(publishSpy).not.toHaveBeenCalled();
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(1);
    await stopWith(kmlOf([near(0), near(600)]), T0 + 600_000);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["coffee"]);
  });

  test("a late Stop refused as too brief still splits the next outing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await stopWith(kmlOf([near(0), near(90)]), T);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await stopWith(kmlOf([near(0), near(600)]), T + 600_000);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      T + 15_000,
      T + 600_000,
      expect.anything(),
    );
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });
});

describe("notes live across an overnight outing (#350)", () => {
  test("note on day 1, resume after 20 h, Stop at 26 h: the note reaches the post", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    await deliver([start(T0)]);
    await deliver([note(T0 + 60_000, "camp one")]);
    vi.setSystemTime(T0 + 20 * 3_600_000);
    await deliver([start(T0 + 20 * 3_600_000)]);
    vi.setSystemTime(T0 + 26 * 3_600_000);
    await deliver([stop(T0 + 26 * 3_600_000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["camp one"]);
  });

  test("a resume refreshes the notes TTL only when the key exists", async () => {
    await recordSessionStart(env, IMEI, T0);
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await recordSessionStart(env, IMEI, T0 + 60_000);
    expect(put.mock.calls.filter((c) => c[0] === `track_notes:${IMEI}`)).toHaveLength(0);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();

    await env.TS_TRACKS.put(`track_notes:${IMEI}`, '{"notes":[],"posts":[]}');
    put.mockClear();
    await recordSessionStart(env, IMEI, T0 + 120_000);
    const call = put.mock.calls.find((c) => c[0] === `track_notes:${IMEI}`);
    expect(call?.[1]).toBe('{"notes":[],"posts":[]}');
    expect(call?.[2]).toEqual({ expirationTtl: TRACK_NOTES_TTL_SECONDS });
  });

  test("refreshTrackNotesTtl does nothing when the key is absent", async () => {
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await refreshTrackNotesTtl(env, IMEI);
    expect(put).not.toHaveBeenCalled();
  });

  test("a TTL refresh failure is logged and the Start still resumes", async () => {
    await deliver([start(T0)]);
    await env.TS_TRACKS.put(`track_notes:${IMEI}`, '{"notes":[],"posts":[]}');
    const realPut = env.TS_TRACKS.put;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      if (args[0] === `track_notes:${IMEI}`) throw new Error("kv down");
      await realPut.apply(env.TS_TRACKS, args);
    } as never);
    const res = await recordSessionStart(env, IMEI, T0 + 60_000);
    expect(res.status).toBe("resumed");
    expect(logged("track_notes_ttl_refresh_failed")).toHaveLength(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T0, legStarts: [T0 + 60_000] });
  });
});

describe("track record (#361)", () => {
  const rec = (extra: Record<string, unknown> = {}) => ({
    sessionId: "s1",
    imei: IMEI,
    startedAt: T0,
    closedAt: T,
    closeReason: "stop" as const,
    pingCount: 2,
    distanceKm: 1,
    elevationGainM: 0,
    durationSeconds: 60,
    journalUrl: null,
    points: [[T0, 34, -118, 10, 5, 90, 1]] as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ][],
    events: [[T0, "Tracking turned on from device."]] as [number, string][],
    ...extra,
  });

  test("stores points and events", async () => {
    await storeTrackRecord(env, rec());
    const stored = JSON.parse((await env.TS_TRACKS.get(`track:${IMEI}:s1`)) as string);
    expect(stored.points).toHaveLength(1);
    expect(stored.events).toEqual([[T0, "Tracking turned on from device."]]);
    expect(stored.rawKml).toBeUndefined();
  });

  test("drops points and events above the backstop and logs it", async () => {
    const big = [[0, 0, 0, 0, 0, 0, 1]] as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ][];
    const events: [number, string][] = [[0, "x".repeat(TRACK_RECORD_MAX_BYTES + 1)]];
    await storeTrackRecord(env, rec({ points: big, events }));
    const stored = JSON.parse((await env.TS_TRACKS.get(`track:${IMEI}:s1`)) as string);
    expect(stored.points).toBeUndefined();
    expect(stored.events).toBeUndefined();
    expect(stored.pingCount).toBe(2);
    expect(logged("track_points_omitted")).toHaveLength(1);
  });
});

describe("Stop Track streamed feed (#361)", () => {
  const tooLongReply = /^Track too long to post \(over \d+ points\)\. Nothing posted\./;
  /** Spy on idem writes; returns everything written so far, joined. */
  const idemWrites = (): (() => string) => {
    const realPut = env.TS_IDEMPOTENCY.put;
    const seen: string[] = [];
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      if (String(args[0]).startsWith("idem:")) seen.push(String(args[1]));
      await realPut.apply(env.TS_IDEMPOTENCY, args);
    } as never);
    return () => seen.join("\n");
  };
  /** The stored closed-session record (the one with a closeReason). */
  const storedRecord = async (): Promise<
    Record<string, unknown> & {
      points: unknown[];
      events: unknown[];
      pingCount: number;
      rawKml?: unknown;
    }
  > => {
    const keys = await env.TS_TRACKS.list({ prefix: `track:${IMEI}:` });
    for (const k of keys.keys) {
      const v = JSON.parse((await env.TS_TRACKS.get(k.name)) as string);
      if (v && typeof v === "object" && v.closeReason === "stop") return v;
    }
    throw new Error("no track record stored");
  };
  const overCeiling = {
    tooLong: true as const,
    bytes: TRACK_STREAM_MAX_BYTES + 1,
    placemarks: 9000,
  };

  test("a new Stop posts, writes a track_points checkpoint and logs the collection", async () => {
    await deliver([start(T0)]);
    const written = idemWrites();
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][3]).toBe(TRACK_STREAM_MAX_BYTES);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    const cp = written();
    expect(cp).toContain('"track_points"');
    expect(cp).toContain('"tuples":[[');
    expect(cp).not.toContain('"track_kml"');
    const l = logged("track_points_collected");
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ level: "info", thinned: false });
    expect(l[0].seen).toBe(l[0].kept);
    expect(typeof l[0].bytes).toBe("number");
    expect(JSON.stringify(l[0])).not.toMatch(/lat|lon/i);
  });

  test("a fix outside the session window is excluded from the count (#361)", async () => {
    await deliver([start(T0)]);
    // kmlOf places fix 0 at 16:00:00; T0 is 15:51:30 and the Stop is at T (16:24:30).
    const inside = [near(0), near(60), near(120)];
    const outside: [number, number, number] = [40 * 3600, LAT, LON];
    fetchSpy.mockImplementation(streamStub(kmlOf([...inside, outside]), { realWindow: true }));
    await deliver([stop(T)]);
    expect(publishSpy.mock.calls[0][0].metrics.pingCount).toBe(3);
    expect(logged("track_points_collected")[0].seen).toBe(3);
    expect(typeof logged("track_points_collected")[0].ms).toBe("number");
  });

  test("the track record keeps points and events, not the raw KML", async () => {
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    const stored = await storedRecord();
    expect(stored.rawKml).toBeUndefined();
    expect(stored.points.length).toBe(stored.pingCount);
    expect(Array.isArray(stored.events)).toBe(true);
  });

  test("a feed over the cap posts the real fix count; metrics use the kept fixes", async () => {
    await deliver([start(T0)]);
    const n = 5000;
    const pings = Array.from({ length: n }, (_, i): [number, number, number] => [
      i,
      LAT + i * 1e-5,
      LON,
    ]);
    fetchSpy.mockImplementation(streamStub(kmlOf(pings)));
    await deliver([stop(Date.parse("2026-05-02T16:00:00Z") + (n + 60) * 1000)]);
    const l = logged("track_points_collected")[0];
    expect(l.seen).toBe(n);
    expect(l.kept).toBeLessThanOrEqual(mapshareMod.TRACK_MAX_POINTS);
    expect(l.thinned).toBe(true);
    const arg = publishSpy.mock.calls[0][0];
    expect(arg.metrics.pingCount).toBe(n);
    const stored = await storedRecord();
    expect(stored.pingCount).toBe(n);
    expect(stored.points.length).toBeLessThanOrEqual(mapshareMod.TRACK_MAX_POINTS);
  });

  test("a retry after the checkpoint does not fetch again; after publish, does not publish again", async () => {
    await deliver([start(T0)]);
    narrativeSpy.mockRejectedValueOnce(new Error("llm down"));
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).not.toHaveBeenCalled();
    fetchSpy.mockRejectedValue(new Error("must not refetch"));
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(logged("track_points_collected")).toHaveLength(1);
  });

  test("over the byte ceiling: refusal reply, no post, small checkpoint", async () => {
    await deliver([start(T0)]);
    fetchSpy.mockResolvedValue(overCeiling);
    const written = idemWrites();
    const res = await deliver([stop(T)]);
    expect(res.status).toBe(200);
    expect(sentReplies()).toHaveLength(1);
    expect(sentReplies()[0]).toMatch(tooLongReply);
    expect(sentReplies()[0]).toContain("(over 9000 points)");
    expect(sentReplies()[0].length).toBeLessThanOrEqual(160);
    const l = logged("track_too_long");
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({
      level: "warn",
      imei: IMEI,
      kmlBytes: TRACK_STREAM_MAX_BYTES + 1,
      placemarks: 9000,
    });
    expect(publishSpy).not.toHaveBeenCalled();
    expect(narrativeSpy).not.toHaveBeenCalled();
    expect(geocodeMod.reverseGeocode).not.toHaveBeenCalled();
    const cp = written();
    expect(cp).toContain('"tooLong":true');
    expect(cp).toContain('"skipped":"too_long"');
    expect(cp.length).toBeLessThan(3000);
  });

  test("a read error mid-stream leaves no checkpoint; the retry fetches again", async () => {
    await deliver([start(T0)]);
    fetchSpy.mockRejectedValueOnce(new Error("stream reset"));
    const written = idemWrites();
    await deliver([stop(T)]);
    expect(written()).not.toContain("track_points");
    expect(publishSpy).not.toHaveBeenCalled();
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(logged("track_points_collected")).toHaveLength(1);
  });

  test("an old track_kml string plus a completed track_publish replays the success: no fetch, no second publish", async () => {
    await deliver([start(T0)]);
    const key = await idempotencyKey(stop(T));
    await writeRecord(env, key, {
      status: "processing",
      receivedAt: Date.now(),
      completedOps: ["track_kml", "track_narrative", "track_ledger", "track_publish"],
      opResults: {
        track_kml: FIXTURE_KML,
        track_narrative: {
          title: "t",
          haiku: "a\nb\nc",
          body: "b",
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        },
        track_ledger: null,
        track_publish: POSTED,
      },
    });
    fetchSpy.mockRejectedValue(new Error("must not refetch"));
    await deliver([stop(T)]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(publishSpy).not.toHaveBeenCalled();
    expect(sentReplies()[0]).toContain("Track posted:");
  });

  test("a retry replays the tooLong marker: no second fetch, same single refusal", async () => {
    await deliver([start(T0)]);
    fetchSpy.mockResolvedValue(overCeiling);
    await deliver([stop(T)]);
    await deliver([stop(T)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(new Set(sentReplies()).size).toBe(1);
  });

  test("a late Stop refused as too long still splits the next outing; !note works", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    fetchSpy.mockResolvedValue(overCeiling);
    await deliver([stop(T)]);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([note(T + 30_000, "next one")]);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toContain("next one");
  });

  test("an old track_kml string checkpoint still parses and posts, with no fetch", async () => {
    await deliver([start(T0)]);
    const key = await idempotencyKey(stop(T));
    await writeRecord(env, key, {
      status: "processing",
      receivedAt: Date.now(),
      completedOps: ["track_kml"],
      opResults: { track_kml: FIXTURE_KML },
    });
    fetchSpy.mockRejectedValue(new Error("must not refetch"));
    await deliver([stop(T)]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(logged("track_too_long")).toHaveLength(0);
    const stored = await storedRecord();
    expect(stored.points.length).toBeGreaterThan(0);
    expect(stored.events).toEqual([]);
  });

  test("an old track_kml tooLong marker replays its refusal with no fetch", async () => {
    await deliver([start(T0)]);
    const key = await idempotencyKey(stop(T));
    await writeRecord(env, key, {
      status: "processing",
      receivedAt: Date.now(),
      completedOps: ["track_kml"],
      opResults: { track_kml: { tooLong: true, bytes: 2_000_000, placemarks: 800 } },
    });
    fetchSpy.mockRejectedValue(new Error("must not refetch"));
    await deliver([stop(T)]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sentReplies()[0]).toMatch(tooLongReply);
    expect(sentReplies()[0]).toContain("(over 800 points)");
    expect(publishSpy).not.toHaveBeenCalled();
  });
});

describe("Codex findings (#350)", () => {
  const H = 3_600_000;

  test("1: a split keeps the restart deadline counted from the newest start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    await deliver([start(T0)]);
    vi.setSystemTime(T0 + H);
    await deliver([start(T0 + H)]);
    vi.setSystemTime(T0 + 3 * H);
    fetchSpy.mockImplementation(streamStub(FIXTURE_KML));
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await deliver([stop(T0 + 30 * 60_000)]);
    const call = put.mock.calls.find(
      (c) =>
        c[0] === `track_start:${IMEI}` && String(c[1]) === JSON.stringify({ startedAt: T0 + H }),
    );
    expect(call).toBeDefined();
    const ttl = (call?.[2] as { expirationTtl: number }).expirationTtl;
    expect(ttl).toBe(24 * 3600 - 2 * 3600);
    vi.setSystemTime(T0 + 26 * H);
    const res = await recordSessionStart(env, IMEI, T0 + 26 * H);
    expect(res.status).toBe("recorded");
  });

  test("2: a legacy pointer does not survive a split", async () => {
    await seed({ startedAt: T + 15_000, previousStartedAt: T0, legStarts: [T + 600_000] });
    await deliver([stop(T + 60_000)]);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 600_000 });
  });

  test("3: a Stop already published is honoured before the tiny-trip refusal", async () => {
    await deliver([start(T0)]);
    const key = await idempotencyKey(stop(T));
    await writeRecord(env, key, {
      status: "processing",
      receivedAt: Date.now(),
      completedOps: ["track_kml", "track_narrative", "track_ledger", "track_publish"],
      opResults: {
        track_kml: kmlOf([near(0), near(90)]),
        track_narrative: {
          title: "t",
          haiku: "a\nb\nc",
          body: "b",
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        },
        track_ledger: null,
        track_publish: POSTED,
      },
    });
    await deliver([stop(T)]);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(sentReplies()[0]).toContain("Track posted:");
    expect(sentReplies()[0]).not.toContain("too brief");
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });
});
