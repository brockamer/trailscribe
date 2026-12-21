import { describe, test, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import {
  handleStopTrack,
  recordPostForOpenTrack,
  writeLastStop,
  readLastStop,
  readOpenSession,
  readOpenSessionStart,
  readSessionStart,
  recordSessionStart,
} from "../src/core/tracking.js";
import { IDEMPOTENCY_TTL_SECONDS } from "../src/core/idempotency.js";
import { readTrackNotes } from "../src/core/track-notes.js";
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

// #342: a Stop (mc 12) and a Start (mc 10) delivered in one burst, in either
// order, must not corrupt `track_start:<imei>`. Driven through the webhook
// because half of the bug lives in app.ts.

const FIXTURE_KML = readFileSync(
  resolve(__dirname, "fixtures/mapshare/pch-2026-05-02.kml"),
  "utf8",
);
const EMPTY_KML =
  '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>';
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
  vi.restoreAllMocks();
});

describe("Stop and Start out of order (#342)", () => {
  test("Start lands first, Stop has an earlier timestamp: closes the previous outing, new session stays open", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);

    expect(fetchSpy).toHaveBeenCalledWith(expect.anything(), T0, T, expect.anything());
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies()).toHaveLength(1);
    expect(sentReplies()[0]).toMatch(/^Track posted: /);
    expect(sentReplies().join("\n")).not.toMatch(/no breadcrumbs/);
    expect(logged("track_stop_splits_outing")).toHaveLength(1);
    expect(logged("track_stop_closes_previous")).toHaveLength(0);

    // The new session is open, unstamped, and no longer carries the old start.
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([note(T + 60_000, "new outing")]);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toEqual(["new outing"]);
  });

  test("a second stale Stop after that is silent and does not post the old outing twice", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);
    vi.mocked(sendReply).mockClear();
    await deliver([stop(T - 1000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sendReply).not.toHaveBeenCalled();
    expect(logged("track_stop_stale")).toHaveLength(1);
  });

  test("stale Stop with no earlier session: no reply, record untouched, !note still accepted", async () => {
    await deliver([start(T + 15_000)]);
    await deliver([stop(T)]);

    expect(sendReply).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logged("track_stop_stale")).toHaveLength(1);
    expect(logged("track_stop_stale")[0].level).toBe("warn");
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([note(T + 60_000, "still going")]);
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(1);
  });

  test("a Stop older than both starts is stale: it does not close the previous outing", async () => {
    await deliver([start(T0)]);
    await deliver([start(T + 15_000)]);
    // Earlier than T0 itself, so it belongs to neither recorded session.
    await deliver([stop(T0 - 60_000)]);

    expect(sendReply).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logged("track_stop_closes_previous")).toHaveLength(0);
    expect(logged("track_stop_stale")).toHaveLength(1);
    expect(await readSessionStart(env, IMEI)).toEqual({
      startedAt: T0,
      legStarts: [T + 15_000],
    });
  });

  test("identical timestamp, Start first: posts the previous outing with its notes, then no session is open", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "last stretch")]);
    await deliver([start(T)]);
    await deliver([stop(T)]);

    expect(fetchSpy).toHaveBeenCalledWith(expect.anything(), T0, T, expect.anything());
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n: { text: string }) => n.text)).toEqual([
      "last stretch",
    ]);
    expect(narrativeSpy.mock.calls[0][0].metrics.distanceKm).toBeGreaterThan(0);
    expect(sentReplies().some((r) => /^Track posted: /.test(r))).toBe(true);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
    expect((await readTrackNotes(env, IMEI)).notes).toEqual([]);
  });

  test("identical timestamp, Stop first and it refused: the same-timestamp Start is ignored", async () => {
    fetchSpy.mockImplementation(streamStub(EMPTY_KML));
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    expect(sentReplies()[0]).toMatch(/no breadcrumbs/);
    // The refusal leaves the record stamped {T0, stoppedAt: T}.
    await deliver([start(T)]);

    expect(logged("track_session_start_ignored")).toHaveLength(1);
    expect(logged("track_session_start_ignored")[0].reason).toBe("same_as_stop");
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("identical timestamp, Stop first and it finished: the late Start is ignored via the last-stop tombstone", async () => {
    await deliver([start(T0)]);
    await deliver([stop(T)]);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    await deliver([start(T)]);
    expect(logged("track_session_start_ignored").at(-1)?.reason).toBe("same_as_stop");
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("a Start landing during a running Stop keeps the new session and its notes", async () => {
    await deliver([start(T0)]);
    narrativeSpy.mockImplementationOnce(async () => {
      await deliver([start(T + 15_000)]);
      await deliver([note(T + 30_000, "next outing")]);
      return {
        title: "t",
        haiku: "a\nb\nc",
        body: "b",
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    });
    await deliver([stop(T)]);

    expect(sentReplies().some((r) => /^Track posted: /.test(r))).toBe(true);
    expect(logged("track_session_changed_during_stop").length).toBeGreaterThan(0);
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 15_000);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toEqual(["next outing"]);
    await deliver([note(T + 60_000, "and more")]);
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(2);
  });

  test("a !note in the new session does not prune the previous outing's notes before a late Stop", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    await deliver([start(T + 15_000)]);
    await deliver([note(T + 30_000, "new")]);
    await deliver([stop(T)]);

    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["old"]);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toContain("new");
  });

  test("retry variant: Stop throws after stamping, Start and !note follow, the retry still posts the old notes", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-342-notes")).rejects.toThrow();
    await deliver([start(T + 15_000)]);
    await deliver([note(T + 30_000, "new")]);
    await handleStopTrack(stop(T), env, "idem-342-notes");

    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["old"]);
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 15_000);
    expect((await readTrackNotes(env, IMEI)).notes.map((n) => n.text)).toContain("new");
  });

  test("an equal-timestamp Start landing between the window resolution and the stamp is retired, not left open", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    const realPut = env.TS_IDEMPOTENCY.put;
    let injected = false;
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      await realPut.apply(env.TS_IDEMPOTENCY, args);
      if (!injected && String(args[0]).startsWith("track_window:")) {
        injected = true;
        await recordSessionStart(env, IMEI, T);
      }
    } as never);
    await deliver([stop(T)]);

    expect(injected).toBe(true);
    expect(sentReplies().some((r) => /^Track posted: /.test(r))).toBe(true);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    expect((await readTrackNotes(env, IMEI)).notes).toEqual([]);
  });

  test("a retried Stop reuses the checkpointed window even though a Start landed in between", async () => {
    await recordSessionStart(env, IMEI, T0);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-342-retry")).rejects.toThrow(/mapshare down/);

    await recordSessionStart(env, IMEI, T + 15_000);
    await handleStopTrack(stop(T), env, "idem-342-retry");

    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T, expect.anything());
    expect(logged("track_stop_stale")).toHaveLength(0);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
  });

  test("a plain retried Stop finds its own stamp and does not report a changed session", async () => {
    await recordSessionStart(env, IMEI, T0);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-342-plain")).rejects.toThrow(/mapshare down/);
    await handleStopTrack(stop(T), env, "idem-342-plain");

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(logged("track_session_changed_during_stop")).toHaveLength(0);
    expect(await readSessionStart(env, IMEI)).toBeNull();
  });
});

describe("recordSessionStart (#342)", () => {
  test("a re-delivered Start leaves the record unchanged", async () => {
    await recordSessionStart(env, IMEI, T0);
    await recordSessionStart(env, IMEI, T + 1000);
    expect((await recordSessionStart(env, IMEI, T + 1000)).status).toBe("unchanged");
    expect(await readSessionStart(env, IMEI)).toEqual({
      startedAt: T0,
      legStarts: [T + 1000],
    });
  });

  test("an older Start arriving late is ignored", async () => {
    await recordSessionStart(env, IMEI, T);
    const res = await recordSessionStart(env, IMEI, T0);
    expect(res).toEqual({ status: "ignored", reason: "older_than_open" });
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T });
  });

  test("a newer Start over an open one is a resume", async () => {
    await recordSessionStart(env, IMEI, T0);
    expect((await recordSessionStart(env, IMEI, T)).status).toBe("resumed");
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T0, legStarts: [T] });
  });

  test("a Start over a stamped record opens fresh, without previousStartedAt", async () => {
    await env.TS_TRACKS.put(
      `track_start:${IMEI}`,
      JSON.stringify({ startedAt: T0, stoppedAt: T0 + 1000 }),
    );
    await recordSessionStart(env, IMEI, T);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T });
  });

  test("a Start older than a stamped record's stop time is ignored", async () => {
    await env.TS_TRACKS.put(`track_start:${IMEI}`, JSON.stringify({ startedAt: T0, stoppedAt: T }));
    const res = await recordSessionStart(env, IMEI, T - 1000);
    expect(res.status).toBe("ignored");
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });
});

describe("Stop window storage and cleanup (#342 review)", () => {
  test("the Stop does no idem-record write between the seed and the first MapShare fetch", async () => {
    await deliver([start(T0)]);
    const idemPuts: string[] = [];
    const realPut = env.TS_IDEMPOTENCY.put;
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      idemPuts.push(String(args[0]));
      await realPut.apply(env.TS_IDEMPOTENCY, args);
    } as never);
    let putsAtFetch = -1;
    fetchSpy.mockImplementation(async () => {
      putsAtFetch = idemPuts.filter((k) => k.startsWith("idem:")).length;
      return streamStub(FIXTURE_KML)(env, 0, Number.MAX_SAFE_INTEGER, 1e9);
    });
    await deliver([stop(T)]);
    // Only the webhook's own seed write precedes the fetch (KV allows about one
    // write per second per key).
    expect(putsAtFetch).toBe(1);
  });

  test("a Stop that retires the spurious Start and is refused keeps the lower bound for a later Stop", async () => {
    fetchSpy.mockImplementationOnce(streamStub(EMPTY_KML));
    await deliver([start(T0)]);
    await deliver([start(T)]);
    await deliver([stop(T)]);
    expect(sentReplies()[0]).toMatch(/no breadcrumbs/);
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();

    await deliver([stop(T - 60_000)]);
    expect(fetchSpy).toHaveBeenLastCalledWith(expect.anything(), T0, T - 60_000, expect.anything());
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("a Start landing mid-Stop (distinct timestamp) then a stale Stop posts the outing once", async () => {
    await deliver([start(T0)]);
    const realPut = env.TS_IDEMPOTENCY.put;
    let injected = false;
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      await realPut.apply(env.TS_IDEMPOTENCY, args);
      if (!injected && String(args[0]).startsWith("track_window:")) {
        injected = true;
        await recordSessionStart(env, IMEI, T + 15_000);
      }
    } as never);
    await deliver([stop(T)]);
    expect(injected).toBe(true);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readOpenSessionStart(env, IMEI)).toBe(T + 15_000);

    await deliver([stop(T - 1000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("a failing cleanup read after the success reply does not make a re-delivery resend the SMS", async () => {
    await recordSessionStart(env, IMEI, T0);
    const realGet = env.TS_TRACKS.get;
    let failed = false;
    vi.spyOn(env.TS_TRACKS, "get").mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (
        !failed &&
        vi.mocked(sendReply).mock.calls.length > 0 &&
        args[0] === `track_start:${IMEI}`
      ) {
        failed = true;
        throw new Error("kv read failed");
      }
      return (realGet as (...a: unknown[]) => unknown).apply(env.TS_TRACKS, args);
    } as never);
    await handleStopTrack(stop(T), env, "idem-342-cleanup");
    await handleStopTrack(stop(T), env, "idem-342-cleanup");
    expect(failed).toBe(true);
    expect(sentReplies().filter((r) => /^Track posted: /.test(r))).toHaveLength(1);
  });
});

describe("Stop and Start out of order: final batch (#342)", () => {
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

  test("A: the stamp write fails and the Stop is refused; the tombstone still keeps the session closed", async () => {
    fetchSpy.mockImplementation(streamStub(EMPTY_KML));
    await deliver([start(T0)]);
    await deliver([start(T)]);
    const realPut = env.TS_TRACKS.put;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      if (args[0] === `track_start:${IMEI}` && String(args[1]).includes("stoppedAt")) {
        throw new Error("rate limited");
      }
      await realPut.apply(env.TS_TRACKS, args);
    } as never);
    await deliver([stop(T)]);
    expect(logged("track_session_stop_stamp_failed")).toHaveLength(1);
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
    vi.mocked(sendReply).mockClear();
    await deliver([note(T + 60_000, "late")]);
    expect(sentReplies()[0]).toMatch(/No open track/);
  });

  test("B: equal-timestamp Start then Stop with no earlier session retires the Start silently", async () => {
    await deliver([start(T)]);
    await deliver([stop(T)]);
    expect(sendReply).not.toHaveBeenCalled();
    expect(publishSpy).not.toHaveBeenCalled();
    expect(logged("track_stop_stale")).toHaveLength(1);
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
    await deliver([note(T + 60_000, "x")]);
    expect(sentReplies()[0]).toMatch(/No open track/);
  });

  test("B: Stop with no record, then a same-timestamp Start: the Start is ignored", async () => {
    await deliver([stop(T)]);
    expect(sentReplies()[0]).toMatch(/no active session/);
    await deliver([start(T)]);
    expect(logged("track_session_start_ignored").at(-1)?.reason).toBe("same_as_stop");
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });

  test("C: the stored window lives as long as the idempotency record", async () => {
    await deliver([start(T0)]);
    const realPut = env.TS_IDEMPOTENCY.put;
    let ttl: number | undefined;
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      if (String(args[0]).startsWith("track_window:")) {
        ttl = (args[2] as { expirationTtl?: number } | undefined)?.expirationTtl;
      }
      await realPut.apply(env.TS_IDEMPOTENCY, args);
    } as never);
    await deliver([stop(T)]);
    expect(ttl).toBe(IDEMPOTENCY_TTL_SECONDS);
  });

  test("D: a retired stamped record lets a later Stop post the earlier outing, notes included", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    await deliver([start(T)]);
    fetchSpy.mockImplementationOnce(streamStub(EMPTY_KML));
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
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["old"]);
  });

  test("D: after the earlier outing posts, the retired start is gone and a third Stop posts nothing", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    await deliver([start(T)]);
    fetchSpy.mockImplementationOnce(streamStub(EMPTY_KML));
    await deliver([stop(T)]);
    await deliver([stop(T + 300_000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    expect((await readTrackNotes(env, IMEI)).notes).toEqual([]);

    await deliver([stop(T + 600_000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies().at(-1)).toMatch(/no active session/);
  });

  test("B: a start retired by an equal-timestamp Stop is not posted by a later lone Stop", async () => {
    await deliver([start(T)]);
    await deliver([stop(T)]);
    await deliver([stop(T + 600_000)]);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sentReplies().at(-1)).toMatch(/no active session/);
  });

  test("E: a failing window write does not stop the Stop", async () => {
    await deliver([start(T0)]);
    const realPut = env.TS_IDEMPOTENCY.put;
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: unknown,
      ...args: Parameters<KVNamespace["put"]>
    ) {
      if (String(args[0]).startsWith("track_window:")) throw new Error("rate limited");
      await realPut.apply(env.TS_IDEMPOTENCY, args);
    } as never);
    await deliver([stop(T)]);
    expect(logged("track_window_store_failed")).toHaveLength(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("F: another outing's Stop does not delete a failed Stop's notes, and its retry still posts them", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    fetchSpy.mockRejectedValueOnce(new Error("mapshare down"));
    await expect(handleStopTrack(stop(T), env, "idem-342-A")).rejects.toThrow();
    await deliver([start(T + 15_000)]);
    await deliver([note(T + 30_000, "new")]);
    await deliver([stop(T + 600_000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    await handleStopTrack(stop(T), env, "idem-342-A");
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(narrativeSpy.mock.calls[1][0].notes?.map((n) => n.text)).toEqual(["old"]);
  });

  test("G: an older Stop never overwrites a newer tombstone", async () => {
    await writeLastStop(env, IMEI, T + 1000, T0);
    await writeLastStop(env, IMEI, T, T0);
    expect((await readLastStop(env, IMEI))?.closedAt).toBe(T + 1000);
  });

  test("H: a Start landing mid-retire is not left pointing at the retired Start", async () => {
    await deliver([start(T0)]);
    await deliver([start(T)]);
    afterWindowStored(async () => {
      await recordSessionStart(env, IMEI, T + 15_000);
    });
    await deliver([stop(T)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(await readSessionStart(env, IMEI)).toEqual({ startedAt: T + 15_000 });
    await deliver([stop(T + 5000)]);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("I: a !post in the new session keeps the earlier outing's notes and post links for its late Stop", async () => {
    await deliver([start(T0)]);
    await deliver([note(T - 120_000, "old")]);
    await recordPostForOpenTrack(env, IMEI, {
      id: "p-old",
      sentAt: T - 60_000,
      title: "Old post",
      url: "https://x.test/old",
    });
    await deliver([start(T + 15_000)]);
    await recordPostForOpenTrack(env, IMEI, {
      id: "p-new",
      sentAt: T + 30_000,
      title: "New post",
      url: "https://x.test/new",
    });
    await deliver([stop(T)]);
    expect(narrativeSpy.mock.calls[0][0].notes?.map((n) => n.text)).toEqual(["old"]);
    expect(publishSpy.mock.calls[0][0].posts).toEqual([
      { title: "Old post", url: "https://x.test/old" },
    ]);
  });
});

describe("readOpenSession rebase (#350)", () => {
  test("readOpenSession rebases a stale-written record against the tombstone", async () => {
    await env.TS_TRACKS.put(
      `track_start:${IMEI}`,
      JSON.stringify({ startedAt: T0, legStarts: [T + 15_000] }),
    );
    await writeLastStop(env, IMEI, T, T0);
    expect(await readOpenSession(env, IMEI)).toEqual({ startedAt: T + 15_000, floor: T0 });
  });
});
