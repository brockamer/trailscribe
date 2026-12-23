import { describe, test, expect, beforeEach, vi } from "vitest";
import { makeApp } from "../src/app.js";
import { makeTestEnv, kvSize, kvKeys } from "./helpers/env.js";
import type { Env } from "../src/env.js";
import fixture from "./fixtures/garmin/free-text-ping.json";
import multiImeiFixture from "./fixtures/garmin/free-text-internet-multi-imei.json";
import mediaFixture from "./fixtures/garmin/v4-media-audio.json";
import { sendReply } from "../src/adapters/outbound/garmin-ipc-inbound.js";
import { handleStopTrack } from "../src/core/tracking.js";
import { makeExecCtx } from "./helpers/exec-ctx.js";

vi.mock("../src/adapters/outbound/garmin-ipc-inbound.js", () => ({
  sendReply: vi.fn().mockResolvedValue({ count: 1 }),
}));

vi.mock("../src/core/tracking.js", async () => {
  const actual =
    await vi.importActual<typeof import("../src/core/tracking.js")>("../src/core/tracking.js");
  return {
    ...actual,
    handleStopTrack: vi.fn().mockResolvedValue(undefined),
  };
});

const sendReplyMock = vi.mocked(sendReply);

let app: ReturnType<typeof makeApp>;
let env: Env;

beforeEach(() => {
  app = makeApp();
  env = makeTestEnv();
  sendReplyMock.mockReset();
  sendReplyMock.mockResolvedValue({ count: 1 });
});

async function postIpc(body: unknown, opts: { bearer?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.bearer !== undefined) {
    headers["x-outbound-auth-token"] = opts.bearer;
  }
  return app.request(
    "/garmin/ipc",
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
    env,
  );
}

describe("Worker /garmin/ipc — Phase 0 behavior", () => {
  test("accepts authorized V2 envelope and writes an idempotency entry", async () => {
    const res = await postIpc(fixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(1);
    expect(kvKeys(env.TS_IDEMPOTENCY)[0]).toMatch(/^idem:[0-9a-f]{64}$/);
  });

  test("short-circuits duplicate delivery of the same event", async () => {
    const bearer = env.GARMIN_INBOUND_TOKEN;
    await postIpc(fixture, { bearer });
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(1);
    const keysAfterFirst = kvKeys(env.TS_IDEMPOTENCY);

    const second = await postIpc(fixture, { bearer });
    expect(second.status).toBe(200);
    // Still exactly one record — second call short-circuited before write.
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(1);
    expect(kvKeys(env.TS_IDEMPOTENCY)).toEqual(keysAfterFirst);
  });

  test("rejects missing bearer silently (200 + no KV write, avoids Garmin retry cascade)", async () => {
    const res = await postIpc(fixture);
    expect(res.status).toBe(200);
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
  });

  test("rejects wrong bearer silently (200, no KV write)", async () => {
    const res = await postIpc(fixture, { bearer: "wrong-token" });
    expect(res.status).toBe(200);
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
  });

  test("drops events whose IMEI is not in the allowlist", async () => {
    const rogue = {
      ...fixture,
      Events: [{ ...fixture.Events[0], imei: "999999999999999" }],
    };
    const res = await postIpc(rogue, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
  });

  test("tolerates malformed JSON (200 OK, no crash)", async () => {
    const res = await app.request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: "{ this is not json",
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
  });

  test("tolerates envelopes with unexpected shape (200 OK, no crash)", async () => {
    const res = await postIpc({ foo: "bar" }, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
  });

  test("idempotency key is deterministic across independent envs", async () => {
    await postIpc(fixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    const keysEnv1 = kvKeys(env.TS_IDEMPOTENCY);

    const env2 = makeTestEnv();
    const app2 = makeApp();
    await app2.request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env2.GARMIN_INBOUND_TOKEN,
        },
        body: JSON.stringify(fixture),
      },
      env2,
    );
    const keysEnv2 = kvKeys(env2.TS_IDEMPOTENCY);

    expect(keysEnv1).toEqual(keysEnv2);
  });
});

describe("Worker /garmin/ipc — intercept policy (PRD §8 D10, #122)", () => {
  function envelopeWithFreeText(freeText: string) {
    return {
      ...fixture,
      Events: [{ ...fixture.Events[0], freeText, timeStamp: 1700000000000 }],
    };
  }

  test("non-! text is silent-dropped: 200 OK, no IPC reply, idempotency key still recorded", async () => {
    const res = await postIpc(envelopeWithFreeText("hi mom, made it to camp"), {
      bearer: env.GARMIN_INBOUND_TOKEN,
    });
    expect(res.status).toBe(200);
    expect(sendReplyMock).not.toHaveBeenCalled();
    // Idempotency record exists so Garmin retries short-circuit.
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(1);
  });

  test("the intercept_skipped log carries none of the message text", async () => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await postIpc(envelopeWithFreeText("lunch by the blue gate"), {
      bearer: env.GARMIN_INBOUND_TOKEN,
    });
    const line = consoleLog.mock.calls
      .map((args) => String(args[0]))
      .find((l) => l.includes('"intercept_skipped"'));
    consoleLog.mockRestore();
    expect(line).toBeDefined();
    expect(line).not.toContain("blue gate");
    expect(line).not.toContain("freeTextPreview");
  });

  test("empty freeText is silent-dropped: 200 OK, no IPC reply", async () => {
    const res = await postIpc(envelopeWithFreeText(""), { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(sendReplyMock).not.toHaveBeenCalled();
  });

  test("whitespace-only freeText is silent-dropped: 200 OK, no IPC reply", async () => {
    const res = await postIpc(envelopeWithFreeText("   \t  "), {
      bearer: env.GARMIN_INBOUND_TOKEN,
    });
    expect(res.status).toBe(200);
    expect(sendReplyMock).not.toHaveBeenCalled();
  });

  test("!-prefixed unknown verb still gets 'Try !help' (typo recoverability preserved)", async () => {
    const res = await postIpc(envelopeWithFreeText("!pst hi"), {
      bearer: env.GARMIN_INBOUND_TOKEN,
    });
    expect(res.status).toBe(200);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
    const [, messages] = sendReplyMock.mock.calls[0];
    expect(messages.join(" ")).toContain("Try !help");
  });

  test("leading whitespace before ! is tolerated (treated as command, not silent-dropped)", async () => {
    const res = await postIpc(envelopeWithFreeText("  !ping"), {
      bearer: env.GARMIN_INBOUND_TOKEN,
    });
    expect(res.status).toBe(200);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
  });
});

describe("Worker /garmin/ipc — ipc_received envelope-shape diagnostic", () => {
  let consoleLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  function ipcReceivedLog(): Record<string, unknown> | undefined {
    return consoleLog.mock.calls
      .map((args) => {
        try {
          return JSON.parse(String(args[0])) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry): entry is Record<string, unknown> => entry?.event === "ipc_received");
  }

  test("logs ipc_received with body shape on every authorized POST", async () => {
    const res = await postIpc(fixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const log = ipcReceivedLog();
    expect(log).toBeDefined();
    expect(log!.version).toBe("2.0");
    expect(log!.eventsLength).toBe(1);
    expect(log!.topLevelKeys).toEqual(expect.arrayContaining(["Version", "Events"]));
    expect(typeof log!.bodyBytes).toBe("number");
    expect(log!.messageCodes).toEqual([fixture.Events[0].messageCode]);
  });

  test("no log line carries the text, address or position of an intercepted message", async () => {
    const body = structuredClone(fixture);
    Object.assign(body.Events[0], {
      freeText: "lunch by the blue gate",
      addresses: [{ address: "pat.doe@example.com" }],
      point: { ...body.Events[0].point, latitude: 45.1234567, longitude: -110.7654321 },
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await postIpc(body, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(ipcReceivedLog()).toBeDefined();
    const all = JSON.stringify([...consoleLog.mock.calls, ...consoleError.mock.calls]);
    consoleError.mockRestore();
    for (const s of ["blue gate", "pat.doe", "45.1234567", "110.7654321"])
      expect(all).not.toContain(s);
  });

  test("logs ipc_received even when Events array is empty", async () => {
    const res = await postIpc({ Version: "4.0", Events: [] }, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const log = ipcReceivedLog();
    expect(log).toBeDefined();
    expect(log!.version).toBe("4.0");
    expect(log!.eventsLength).toBe(0);
  });

  test("logs ipc_received with extra top-level fields when Garmin sends them (V4 hypothesis)", async () => {
    const v4Body = {
      Version: "4.0",
      Events: [],
      // hypothetical sibling field — what we suspect V4 may add
      Tracks: [{ imei: "123456789012345", points: [{ lat: 34.0, lon: -118.5 }] }],
    };
    const res = await postIpc(v4Body, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const log = ipcReceivedLog();
    expect(log).toBeDefined();
    expect(log!.topLevelKeys).toEqual(expect.arrayContaining(["Version", "Events", "Tracks"]));
    expect(log!.eventsLength).toBe(0);
  });
});

describe("Worker /garmin/ipc — LOG_TRACK_PAYLOADS diagnostic", () => {
  let consoleLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  function trackEvent(messageCode: number) {
    return {
      Version: "2.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode,
          timeStamp: 1739753925000,
          point: {
            latitude: 34.0379,
            longitude: -118.6916,
            altitude: 12,
            gpsFix: 2,
            course: 215,
            speed: 8.4,
          },
          status: { autonomous: 1, lowBattery: 0, intervalChange: 0, resetDetected: 0 },
        },
      ],
    };
  }

  function nonFreeTextLogs(): Array<Record<string, unknown>> {
    return consoleLog.mock.calls
      .map((args) => {
        try {
          return JSON.parse(String(args[0])) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, unknown> => entry?.event === "non_free_text");
  }

  test("default (LOG_TRACK_PAYLOADS=false): non_free_text log omits payload", async () => {
    const res = await postIpc(trackEvent(0), { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const logs = nonFreeTextLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toHaveProperty("payload");
    expect(logs[0].messageCode).toBe(0);
  });

  // mc 10 is excluded — it now has its own dispatch branch that records the
  // session start to TS_TRACKS KV (see "messageCode 10 records session start"
  // test below) and emits a `track_session_start_recorded` log line, NOT a
  // `non_free_text` line. mc 0 and mc 11 still pass through non_free_text.
  test.each([0, 11])(
    "LOG_TRACK_PAYLOADS=true: messageCode %i carries full event payload in log",
    async (messageCode) => {
      env = makeTestEnv({ LOG_TRACK_PAYLOADS: "true" });
      const res = await postIpc(trackEvent(messageCode), {
        bearer: env.GARMIN_INBOUND_TOKEN,
      });
      expect(res.status).toBe(200);
      const logs = nonFreeTextLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toHaveProperty("payload");
      expect((logs[0].payload as { messageCode: number }).messageCode).toBe(messageCode);
      expect((logs[0].payload as { point?: { latitude: number } }).point?.latitude).toBe(34.0379);
    },
  );

  test("LOG_TRACK_PAYLOADS=true does NOT attach payload for non-tracking codes (e.g. 64)", async () => {
    env = makeTestEnv({ LOG_TRACK_PAYLOADS: "true" });
    const res = await postIpc(trackEvent(64), { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const logs = nonFreeTextLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toHaveProperty("payload");
  });
});

describe("Worker sanity routes", () => {
  test("GET / returns banner", async () => {
    const res = await app.request("/", {}, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("TrailScribe");
  });

  test("GET /health returns env + timestamp + dry_run JSON", async () => {
    const res = await app.request("/health", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      env: string;
      timestamp: string;
      dry_run: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.env).toBe("test");
    expect(typeof body.timestamp).toBe("string");
    expect(body.dry_run).toBe(false);
  });
});

describe("Worker /garmin/ipc — Stop Track routing", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(handleStopTrack).mockReset();
    vi.mocked(handleStopTrack).mockResolvedValue(undefined);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  function stopTrackErrorLog(): Record<string, unknown> | undefined {
    return consoleError.mock.calls
      .map((args) => {
        try {
          return JSON.parse(String(args[0])) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(
        (entry): entry is Record<string, unknown> => entry?.event === "stop_track_handler_error",
      );
  }

  test("messageCode 12 invokes handleStopTrack", async () => {
    const stopEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 12,
          timeStamp: Date.parse("2026-05-02T16:24:30Z"),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 0, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(stopEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(handleStopTrack).toHaveBeenCalledTimes(1);
    const args = vi.mocked(handleStopTrack).mock.calls[0];
    expect(args[0].messageCode).toBe(12);
  });

  test("mc=12 with an execution context passes a watch to handleStopTrack", async () => {
    const stopEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 12,
          timeStamp: Date.parse("2026-05-02T16:24:30Z"),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 0, resetDetected: 0 },
        },
      ],
    };
    const exec = makeExecCtx();
    const withCtx = await app.request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: JSON.stringify(stopEvent),
      },
      env,
      exec.ctx,
    );
    expect(withCtx.status).toBe(200);
    const watch = vi.mocked(handleStopTrack).mock.calls[0][3];
    expect(typeof watch?.creditError).toBe("function");
    expect(typeof watch?.success).toBe("function");

    vi.mocked(handleStopTrack).mockClear();
    const noCtx = await postIpc(
      { ...stopEvent, Events: [{ ...stopEvent.Events[0], timeStamp: 1 }] },
      { bearer: env.GARMIN_INBOUND_TOKEN },
    );
    expect(noCtx.status).toBe(200);
    expect(vi.mocked(handleStopTrack).mock.calls[0][3]).toBeUndefined();
  });

  test("messageCode 10 (Start Track) does NOT invoke handleStopTrack", async () => {
    const startEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 10,
          timeStamp: Date.now(),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 120, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(startEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(handleStopTrack).not.toHaveBeenCalled();
  });

  // #201 — every non-FT tracking event whose status.intervalChange > 0
  // latches the value into TS_TRACKS as `track_interval:<imei>` BEFORE
  // dispatching to the per-mc handler. Single capture point covers
  // mc 0 / 10 / 11 / 12.
  test("messageCode 11 with intervalChange > 0 latches track_interval:<imei> (#201)", async () => {
    const intervalEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 11,
          timeStamp: Date.now(),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 14400, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(intervalEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const stored = (await env.TS_TRACKS.get("track_interval:123456789012345", "json")) as {
      intervalSec: number;
      recordedAt: number;
    } | null;
    expect(stored).not.toBeNull();
    expect(stored!.intervalSec).toBe(14400);
  });

  test("messageCode 10 with intervalChange > 0 also latches the interval (#201)", async () => {
    const startEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 10,
          timeStamp: Date.now(),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 120, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(startEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const stored = (await env.TS_TRACKS.get("track_interval:123456789012345", "json")) as {
      intervalSec: number;
      recordedAt: number;
    } | null;
    expect(stored).not.toBeNull();
    expect(stored!.intervalSec).toBe(120);
  });

  test("messageCode 12 with intervalChange > 0 latches BEFORE handleStopTrack dispatch (#201)", async () => {
    // Critical ordering invariant — the KV write site sits at the top of the
    // non-FT branch precisely so a Stop Track event whose own status carries
    // an interval change is visible to handleStopTrack's refusal-SMS hint.
    // Capture the KV value at the moment the mock is invoked.
    let intervalAtDispatch: unknown = "<handleStopTrack-not-called>";
    vi.mocked(handleStopTrack).mockImplementationOnce(async () => {
      intervalAtDispatch = await env.TS_TRACKS.get("track_interval:123456789012345", "json");
    });
    const stopEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 12,
          timeStamp: Date.parse("2026-05-02T16:24:30Z"),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 14400, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(stopEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(handleStopTrack).toHaveBeenCalledTimes(1);
    expect(intervalAtDispatch).toMatchObject({ intervalSec: 14400 });
  });

  test("intervalChange === 0 does NOT write track_interval (no-op, 0 = unchanged) (#201)", async () => {
    const positionEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 0,
          timeStamp: Date.now(),
          point: { latitude: 34.0, longitude: -118.0, altitude: 0, gpsFix: 1, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 0, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(positionEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const stored = await env.TS_TRACKS.get("track_interval:123456789012345", "json");
    expect(stored).toBeNull();
  });

  test("messageCode 12: handleStopTrack throw is logged and webhook still returns 200", async () => {
    vi.mocked(handleStopTrack).mockRejectedValueOnce(new Error("mapshare 503"));
    const stopEvent = {
      Version: "4.0",
      Events: [
        {
          imei: "123456789012345",
          messageCode: 12,
          timeStamp: Date.parse("2026-05-02T16:24:30Z"),
          point: { latitude: 0, longitude: 0, altitude: 0, gpsFix: 0, course: 0, speed: 0 },
          status: { autonomous: 0, lowBattery: 0, intervalChange: 0, resetDetected: 0 },
        },
      ],
    };
    const res = await postIpc(stopEvent, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const errLog = stopTrackErrorLog();
    expect(errLog).toBeDefined();
    expect(errLog!.error).toBe("mapshare 503");
    expect(errLog!.imei).toBe("123456789012345");
  });
});

/** Every JSON log line written to `spy`, parsed. */
function loggedLines(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map((args) => {
      try {
        return JSON.parse(String(args[0])) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}

describe("Worker /garmin/ipc — comma-separated imei (Outbound v2.0.9, #282)", () => {
  let consoleLog: ReturnType<typeof vi.spyOn>;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  test("accepts the event and replies to the first allowlisted IMEI", async () => {
    const res = await postIpc(multiImeiFixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
    expect(sendReplyMock.mock.calls[0][0]).toBe("123456789012345");
    const multi = loggedLines(consoleLog).find((l) => l.event === "imei_multi");
    expect(multi).toMatchObject({ imei: "123456789012345", imeiCount: 2 });
  });

  test("with several allowlisted IMEIs, the first listed one is the sender", async () => {
    env = makeTestEnv({ IMEI_ALLOWLIST: "123456789012345,999999999999999" });
    await postIpc(multiImeiFixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(sendReplyMock.mock.calls[0][0]).toBe("999999999999999");
  });

  test("keys idempotency on the resolved sender, so a redelivery short-circuits", async () => {
    const bearer = env.GARMIN_INBOUND_TOKEN;
    await postIpc(multiImeiFixture, { bearer });
    await postIpc(multiImeiFixture, { bearer });
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(1);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
  });

  test("drops the event when no listed IMEI is allowlisted", async () => {
    const event = { ...multiImeiFixture.Events[0], imei: "999999999999999,888888888888888" };
    const res = await postIpc(
      { ...multiImeiFixture, Events: [event] },
      { bearer: env.GARMIN_INBOUND_TOKEN },
    );
    expect(res.status).toBe(200);
    expect(sendReplyMock).not.toHaveBeenCalled();
    expect(kvSize(env.TS_IDEMPOTENCY)).toBe(0);
    const rejected = loggedLines(consoleError).find((l) => l.event === "imei_not_allowed");
    expect(rejected?.imei).toBe("999999999999999,888888888888888");
  });
});

describe("Worker /garmin/ipc — media_event diagnostic (Outbound V4, #282)", () => {
  let consoleLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  test("logs the media metadata and never the bytes or the transcription", async () => {
    const res = await postIpc(mediaFixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(res.status).toBe(200);
    const lines = loggedLines(consoleLog);
    const media = lines.find((l) => l.event === "media_event");
    expect(media).toMatchObject({
      imei: "123456789012345",
      messageCode: 3,
      mediaType: "audio/ogg",
      mediaId: "01082758-4cfb-451d-a273-2e4bf462c37d",
      mediaBytesLength: 69,
      transcriptionLength: "This is an audio message".length,
      transportMode: null,
    });
    const event = mediaFixture.Events[0];
    for (const line of lines) {
      const text = JSON.stringify(line);
      expect(text).not.toContain(event.mediaBytes);
      expect(text).not.toContain(event.transcription);
    }
  });

  test.each([
    ["QUJD", 3],
    ["QUI=", 2],
    ["QQ==", 1],
  ])("mediaBytesLength counts Base64 padding: %s → %i bytes", async (mediaBytes, bytes) => {
    const event = { ...mediaFixture.Events[0], mediaBytes };
    await postIpc({ ...mediaFixture, Events: [event] }, { bearer: env.GARMIN_INBOUND_TOKEN });
    const media = loggedLines(consoleLog).find((l) => l.event === "media_event");
    expect(media?.mediaBytesLength).toBe(bytes);
  });

  test("a media event whose text has no ! prefix is still silent-dropped", async () => {
    await postIpc(mediaFixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(sendReplyMock).not.toHaveBeenCalled();
  });

  test("an event without media fields logs no media_event", async () => {
    await postIpc(fixture, { bearer: env.GARMIN_INBOUND_TOKEN });
    expect(loggedLines(consoleLog).some((l) => l.event === "media_event")).toBe(false);
  });

  test("seam (#268): a 1 MB-class V4 media body is read whole and accepted", async () => {
    const bigB64 = "QUJD".repeat(350_000); // 1,400,000 Base64 chars = 1,050,000 bytes
    const event = { ...mediaFixture.Events[0], mediaBytes: bigB64 };
    const res = await postIpc(
      { ...mediaFixture, Events: [event] },
      { bearer: env.GARMIN_INBOUND_TOKEN },
    );
    expect(res.status).toBe(200);
    const media = loggedLines(consoleLog).find((l) => l.event === "media_event");
    expect(media?.mediaBytesLength).toBe(1_050_000);
  });
});

describe("Worker /garmin/ipc — bad_json keeps the body out of the logs (#340 D6)", () => {
  test("a malformed !call body logs the omitted marker and no number or note", async () => {
    const spies = [
      vi.spyOn(console, "log").mockImplementation(() => undefined),
      vi.spyOn(console, "warn").mockImplementation(() => undefined),
      vi.spyOn(console, "error").mockImplementation(() => undefined),
    ];
    const res = await app.request(
      "/garmin/ipc",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-outbound-auth-token": env.GARMIN_INBOUND_TOKEN,
        },
        body: '{"freeText": "!call 2025550123 PRIVATE',
      },
      env,
    );
    expect(res.status).toBe(200);
    const lines = spies.flatMap((s) => s.mock.calls.map((a) => String(a[0])));
    const bad = lines.filter((l) => l.includes("bad_json"));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain("[omitted: malformed JSON]");
    expect(lines.join("\n")).not.toMatch(/\d{7,}/);
    expect(lines.join("\n")).not.toContain("PRIVATE");
  });
});
