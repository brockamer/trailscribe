/**
 * #300 — `!note` end to end through the webhook: stores to the track store,
 * refuses with no open session, caps at 12, stays separate from `!drop`.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { makeApp } from "../src/app.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";
import { monthlyTotals } from "../src/core/ledger.js";
import { readTrackNotes } from "../src/core/track-notes.js";
import { recordSessionStart } from "../src/core/tracking.js";
import { handleNote } from "../src/core/commands/note.js";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";

vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));

const sendReplyMock = vi.mocked(sendReply);

let app: ReturnType<typeof makeApp>;
let env: Env;

const IMEI = "123456789012345";
const T0 = 1700000000000;
const NO_TRACK = "No open track; note not saved. Use !drop for a private note.";

function envelope(freeText: string, opts: { ts?: number } = {}) {
  return {
    Version: "2.0",
    Events: [
      {
        imei: IMEI,
        messageCode: 3,
        freeText,
        timeStamp: opts.ts ?? T0,
        point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0 },
      },
    ],
  };
}

async function postIpc(body: unknown): Promise<Response> {
  return app.request(
    "/garmin/ipc",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
      },
      body: JSON.stringify(body),
    },
    env,
  );
}

beforeEach(() => {
  app = makeApp();
  env = makeTestEnv();
  sendReplyMock.mockReset();
  sendReplyMock.mockResolvedValue({ count: 1 });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const seedSession = () => recordSessionStart(env, IMEI, T0 - 600_000);

describe("#300 !note", () => {
  test("open session: stores and replies with the count", async () => {
    await seedSession();
    await postIpc(envelope("!note crossed the creek", { ts: T0 }));
    expect(sendReplyMock.mock.calls[0][1]).toEqual(["Noted for the track post (1)."]);
    expect((await readTrackNotes(env, IMEI)).notes).toEqual([
      { id: expect.any(String), sentAt: T0, text: "crossed the creek" },
    ]);
  });

  test("no session: nothing stored", async () => {
    await postIpc(envelope("!note hello"));
    expect(sendReplyMock.mock.calls[0][1]).toEqual([NO_TRACK]);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });

  test("13th note -> limit reply", async () => {
    await seedSession();
    for (let i = 1; i <= 13; i++) await postIpc(envelope(`!note n${i}`, { ts: T0 + i }));
    expect(sendReplyMock.mock.calls[12][1]).toEqual([
      "Track note limit reached (12); note not saved.",
    ]);
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(12);
  });

  test("bare !note -> usage hint, nothing stored, no ledger entry", async () => {
    await seedSession();
    await postIpc(envelope("!note"));
    expect(sendReplyMock.mock.calls[0][1]).toEqual([
      "!note needs text. Example: !note crossed the creek at the second bridge",
    ]);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
    expect((await monthlyTotals(env)).by_command["note"]).toBeUndefined();
  });

  test("zero-token ledger entry tagged note", async () => {
    await seedSession();
    await postIpc(envelope("!note a"));
    expect((await monthlyTotals(env)).by_command["note"]).toEqual({ requests: 1, usd_cost: 0 });
  });

  test("refusals also write the ledger entry", async () => {
    await postIpc(envelope("!note no session"));
    expect((await monthlyTotals(env)).by_command["note"]).toEqual({ requests: 1, usd_cost: 0 });
  });

  test("!drop during an open session does not feed the track post (privacy)", async () => {
    await seedSession();
    await postIpc(envelope("!drop private thing", { ts: T0 }));
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });

  test("timeStamp undefined falls back to Date.now()", async () => {
    await seedSession();
    vi.spyOn(Date, "now").mockReturnValue(T0);
    const r = await handleNote({ type: "note", text: "x" }, { env, imei: IMEI, idemKey: "k1" });
    expect(r).toEqual({ body: "Noted for the track post (1)." });
    expect((await readTrackNotes(env, IMEI)).notes[0].sentAt).toBe(T0);
  });

  test("note composed before Start gets the no-open-track reply", async () => {
    await seedSession();
    await postIpc(envelope("!note early", { ts: T0 - 600_001 }));
    expect(sendReplyMock.mock.calls[0][1]).toEqual([NO_TRACK]);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });

  test("append failure takes the command error path", async () => {
    await seedSession();
    const realPut = env.TS_TRACKS.put;
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(function (
      this: KVNamespace,
      key,
      value,
      opts,
    ) {
      if (String(key).startsWith("track_notes:")) return Promise.reject(new Error("KV put failed"));
      return realPut.call(env.TS_TRACKS, key, value, opts);
    });
    await postIpc(envelope("!note boom"));
    expect(String(sendReplyMock.mock.calls[0][1][0])).toMatch(/^Error: /);
  });
});
