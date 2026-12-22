import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import { makeExecCtx } from "./helpers/exec-ctx.js";
import { idempotencyKey, readRecord } from "../src/core/idempotency.js";
import {
  claimStopTrackLease,
  readSessionStart,
  readStopTrackLease,
  recordSessionStart,
  STOP_TRACK_LEASE_TTL_SECONDS,
  stopTrackLeaseKey,
} from "../src/core/tracking.js";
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

// #259: two overlapping deliveries of one Stop Track must not both publish.
// A KV lease marker (`track_lease:<key>`, 120 s TTL) is written before the
// handler runs and deleted when it ends. A delivery that finds it live gets
// HTTP 503, the one exception to the always-200 rule, so Garmin retries it:
// a request that was cancelled when Garmin gave up never clears its marker,
// and a 200 would end the retries and lose the post.

const FIXTURE_KML = readFileSync(
  resolve(__dirname, "fixtures/mapshare/pch-2026-05-02.kml"),
  "utf8",
);
const IMEI = "300052030374220";
const STOP_EVENT: GarminEvent = {
  imei: IMEI,
  messageCode: 12,
  timeStamp: Date.parse("2026-05-02T16:24:30Z"),
};
const TEXT_EVENT: GarminEvent = {
  imei: IMEI,
  messageCode: 3,
  timeStamp: Date.parse("2026-05-02T16:30:00Z"),
  freeText: "on my way home",
};

/** A promise and the function that settles it, to hold a stub open. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolveFn!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolveFn = r;
  });
  return { promise, resolve: resolveFn };
}

const POSTED = {
  url: "https://brockamer.github.io/trailscribe-journal/2026/05/02/pch.html",
  path: "_posts/2026-05-02-pch.md",
  sha: "abc",
};

/** Seed the session start and stub every external call on the happy path. */
async function stubHappyPath(env: Env) {
  await recordSessionStart(env, IMEI, Date.parse("2026-05-02T15:51:30Z"));
  vi.spyOn(mapshareMod, "streamMapShareTrack").mockImplementation(streamStub(FIXTURE_KML));
  vi.spyOn(geocodeMod, "reverseGeocode").mockResolvedValue("Avalon, CA");
  vi.spyOn(weatherMod, "currentWeatherDetail").mockResolvedValue({ text: "Sunny, 18°C" });
  const narrativeSpy = vi.spyOn(narrativeMod, "generateTrackNarrative").mockResolvedValue({
    title: "PCH and back",
    haiku: "a\nb\nc",
    body: "Run + beach + return.",
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  });
  const publishSpy = vi.spyOn(publishMod, "publishTrackPost").mockResolvedValue(POSTED);
  return { narrativeSpy, publishSpy };
}

function deliverer(env: Env, ctx?: ExecutionContext) {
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
      ctx,
    );
}

/** Every SMS body handed to `sendReply`, in call order. */
function sentReplies(): string[] {
  return vi.mocked(sendReply).mock.calls.map((call) => call[1][0]);
}

let lines: Record<string, unknown>[];

function logged(event: string): Record<string, unknown>[] {
  return lines.filter((l) => l.event === event);
}

describe("Stop Track in-flight lease (#259)", () => {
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
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a delivery that overlaps a running Stop Track gets 503 and publishes nothing", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { publishSpy } = await stubHappyPath(env);
    const held = deferred<typeof POSTED>();
    publishSpy.mockReturnValueOnce(held.promise);
    const deliver = deliverer(env);

    const first = deliver([STOP_EVENT]);
    await vi.waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));

    const second = await deliver([STOP_EVENT]);
    expect(second.status).toBe(503);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sendReply).not.toHaveBeenCalled();

    held.resolve(POSTED);
    expect((await first).status).toBe(200);

    // Garmin's next retry finds the record completed.
    expect((await deliver([STOP_EVENT])).status).toBe(200);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(sentReplies()).toHaveLength(1);
    expect(sentReplies()[0]).toMatch(/^Track posted: /);
    expect(logged("idempotent_replay")).toHaveLength(1);
  });

  test("the dropped delivery logs stop_track_lease_busy with its key, at warn", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { publishSpy } = await stubHappyPath(env);
    const held = deferred<typeof POSTED>();
    publishSpy.mockReturnValueOnce(held.promise);
    const deliver = deliverer(env);

    const first = deliver([STOP_EVENT]);
    await vi.waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    await deliver([STOP_EVENT]);
    held.resolve(POSTED);
    await first;

    const busy = logged("stop_track_lease_busy");
    expect(busy).toHaveLength(1);
    expect(busy[0]).toMatchObject({
      level: "warn",
      imei: IMEI,
      key: await idempotencyKey(STOP_EVENT),
    });
    expect(typeof busy[0].leaseAgeMs).toBe("number");
    // Its own name: not the 200-drop line the !postimg job lease writes.
    expect(logged("concurrent_replay_skipped")).toHaveLength(0);
  });

  test("the lease is written with a 120 s TTL and removed when the handler ends", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    await stubHappyPath(env);
    const put = vi.spyOn(env.TS_IDEMPOTENCY, "put");
    const key = await idempotencyKey(STOP_EVENT);

    expect((await deliverer(env)([STOP_EVENT])).status).toBe(200);

    expect(STOP_TRACK_LEASE_TTL_SECONDS).toBe(120);
    const leaseWrite = put.mock.calls.find((c) => c[0] === stopTrackLeaseKey(key));
    expect(leaseWrite?.[2]).toEqual({ expirationTtl: 120 });
    expect(await readStopTrackLease(env, key)).toBeUndefined();
  });

  test("a failed handler also removes the lease, and the device gets its error SMS", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    narrativeSpy.mockRejectedValue(new Error("OpenRouter 502"));
    const key = await idempotencyKey(STOP_EVENT);

    expect((await deliverer(env)([STOP_EVENT])).status).toBe(200);

    expect(publishSpy).not.toHaveBeenCalled();
    expect(sentReplies()).toEqual(["Track publish failed: OpenRouter 502"]);
    expect(await readStopTrackLease(env, key)).toBeUndefined();
    expect((await readRecord(env, key))?.status).toBe("failed");
  });

  test("stale marker (first request cancelled, no finally): 503 until the TTL, then resumes from the checkpoints", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    // The first request is cancelled inside the publish: its promise never
    // settles, so nothing after it (the finally included) runs.
    publishSpy.mockReturnValueOnce(new Promise(() => undefined));
    const deliver = deliverer(env);
    const t0 = Date.now();

    void deliver([STOP_EVENT]);
    await vi.waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    const key = await idempotencyKey(STOP_EVENT);
    expect(await readStopTrackLease(env, key)).toBeDefined();

    // Garmin's retries inside the TTL: each one 503, nothing re-run.
    const now = vi.spyOn(Date, "now");
    for (const offsetSec of [2, 30, 119]) {
      now.mockReturnValue(t0 + offsetSec * 1000);
      expect((await deliver([STOP_EVENT])).status).toBe(503);
    }
    expect(logged("stop_track_lease_busy")).toHaveLength(3);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(narrativeSpy).toHaveBeenCalledTimes(1);

    // The first retry after the TTL resumes: the narrative and ledger
    // checkpoints hold, so only the publish and the reply run again.
    now.mockReturnValue(t0 + (STOP_TRACK_LEASE_TTL_SECONDS + 1) * 1000);
    expect((await deliver([STOP_EVENT])).status).toBe(200);
    expect(narrativeSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(sentReplies()).toHaveLength(1);
    expect(sentReplies()[0]).toMatch(/^Track posted: /);
    expect((await readRecord(env, key))?.status).toBe("completed");
  });

  test("a non-Stop-Track event never gets 503 while a Stop Track lease is live", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const deliver = deliverer(env);
    await claimStopTrackLease(env, await idempotencyKey(STOP_EVENT));

    const position: GarminEvent = { imei: IMEI, messageCode: 0, timeStamp: STOP_EVENT.timeStamp };
    const start: GarminEvent = { imei: IMEI, messageCode: 10, timeStamp: STOP_EVENT.timeStamp };
    for (const ev of [TEXT_EVENT, position, start]) {
      expect((await deliver([ev])).status).toBe(200);
    }
    expect(logged("stop_track_lease_busy")).toHaveLength(0);
  });

  test("a lease marker under a non-Stop-Track event's own key is ignored", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const deliver = deliverer(env);
    const ts = STOP_EVENT.timeStamp;
    const others: GarminEvent[] = [
      TEXT_EVENT,
      { imei: IMEI, messageCode: 0, timeStamp: ts },
      { imei: IMEI, messageCode: 10, timeStamp: ts },
      { imei: IMEI, messageCode: 11, timeStamp: ts },
    ];
    for (const ev of others) {
      await claimStopTrackLease(env, await idempotencyKey(ev));
      expect((await deliver([ev])).status).toBe(200);
    }
    expect(logged("stop_track_lease_busy")).toHaveLength(0);
    expect(logged("intercept_skipped")).toHaveLength(1);
  });

  test("a one-step event (mc 0/10/11) is completed with a single KV write", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const put = vi.spyOn(env.TS_IDEMPOTENCY, "put");
    const deliver = deliverer(env);
    for (const messageCode of [0, 10, 11]) {
      const ev: GarminEvent = { imei: IMEI, messageCode, timeStamp: STOP_EVENT.timeStamp };
      const key = await idempotencyKey(ev);
      expect((await deliver([ev])).status).toBe(200);
      expect(put.mock.calls.filter((c) => c[0] === `idem:${key}`)).toHaveLength(1);
      expect((await readRecord(env, key))?.status).toBe("completed");
    }
  });

  test("a 503'd envelope holding Start and Stop does not reopen the session on replay", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { publishSpy } = await stubHappyPath(env);
    const held = deferred<typeof POSTED>();
    publishSpy.mockReturnValueOnce(held.promise);
    const startEvent: GarminEvent = {
      imei: IMEI,
      messageCode: 10,
      timeStamp: Date.parse("2026-05-02T15:51:30Z"),
    };
    const deliver = deliverer(env);

    const first = deliver([startEvent, STOP_EVENT]);
    await vi.waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    expect((await deliver([startEvent, STOP_EVENT])).status).toBe(503);
    held.resolve(POSTED);
    expect((await first).status).toBe(200);
    expect(await readSessionStart(env, IMEI)).toBeNull();

    // Garmin's retry of the 503'd envelope: both events are no-ops.
    expect((await deliver([startEvent, STOP_EVENT])).status).toBe(200);
    expect(await readSessionStart(env, IMEI)).toBeNull();
    // One replay of the Start inside the 503'd delivery, then both events here.
    expect(logged("idempotent_replay")).toHaveLength(3);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  test("an envelope with a leased Stop Track still processes its other events, then answers 503", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const deliver = deliverer(env);
    await claimStopTrackLease(env, await idempotencyKey(STOP_EVENT));

    expect((await deliver([STOP_EVENT, TEXT_EVENT])).status).toBe(503);
    expect(logged("intercept_skipped")).toHaveLength(1);
    expect((await readRecord(env, await idempotencyKey(TEXT_EVENT)))?.status).toBe("completed");

    // The re-delivered envelope replays the finished event as a no-op.
    await deliver([STOP_EVENT, TEXT_EVENT]);
    expect(logged("intercept_skipped")).toHaveLength(1);
    expect(logged("idempotent_replay")).toHaveLength(1);
  });

  test("the Stop Track handler is registered with waitUntil while it runs", async () => {
    const env = makeTestEnv({ IMEI_ALLOWLIST: IMEI });
    const { publishSpy } = await stubHappyPath(env);
    const held = deferred<typeof POSTED>();
    publishSpy.mockReturnValueOnce(held.promise);
    const exec = makeExecCtx();
    const deliver = deliverer(env, exec.ctx);

    const first = deliver([STOP_EVENT]);
    await vi.waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    expect(exec.count()).toBe(1);

    held.resolve(POSTED);
    expect((await first).status).toBe(200);
    await exec.drain();
    expect(await readStopTrackLease(env, await idempotencyKey(STOP_EVENT))).toBeUndefined();
  });
});
