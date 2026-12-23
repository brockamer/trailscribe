import { describe, test, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parsePings,
  streamMapShareTrack,
  MapShareError,
} from "../src/adapters/location/mapshare.js";
import { makeTestEnv } from "./helpers/env.js";

const FIXTURE_PATH = resolve(__dirname, "fixtures/mapshare/pch-2026-05-02.kml");
const fixtureKml = readFileSync(FIXTURE_PATH, "utf8");

describe("parsePings — PCH 2026-05-02 fixture", () => {
  test("extracts exactly 14 individual breadcrumb pings (excludes LineString)", () => {
    const pings = parsePings(fixtureKml);
    expect(pings).toHaveLength(14);
  });

  test("first ping matches the known 15:51:30Z trailhead position", () => {
    const pings = parsePings(fixtureKml);
    const first = pings[0];
    expect(first.t).toBe(Date.parse("2026-05-02T15:51:30Z"));
    expect(first.lat).toBeCloseTo(34.026825, 5);
    expect(first.lon).toBeCloseTo(-118.760255, 5);
    expect(first.alt).toBeCloseTo(30.76, 1);
    expect(first.velocityKmh).toBe(0);
    expect(first.courseDeg).toBe(0);
    expect(first.validFix).toBe(true);
  });

  test("second ping matches the known 15:53:30Z running-W breadcrumb", () => {
    const pings = parsePings(fixtureKml);
    const p2 = pings[1];
    expect(p2.t).toBe(Date.parse("2026-05-02T15:53:30Z"));
    expect(p2.velocityKmh).toBeCloseTo(12.2, 1);
    expect(p2.courseDeg).toBeCloseTo(247.5, 1);
  });

  test("pings are sorted oldest-first by timestamp", () => {
    const pings = parsePings(fixtureKml);
    for (let i = 1; i < pings.length; i++) {
      expect(pings[i].t).toBeGreaterThanOrEqual(pings[i - 1].t);
    }
  });

  test("returns empty array for KML with no Placemarks", () => {
    const empty = `<?xml version="1.0"?><kml><Document></Document></kml>`;
    expect(parsePings(empty)).toEqual([]);
  });

  test("returns empty array for KML with only a LineString Placemark", () => {
    const onlyLine = `<?xml version="1.0"?><kml><Document>
      <Placemark><name>track log</name>
        <LineString><coordinates>0,0,0 1,1,1</coordinates></LineString>
      </Placemark>
    </Document></kml>`;
    expect(parsePings(onlyLine)).toEqual([]);
  });

  test("strips unit suffixes from Elevation, Velocity, Course", () => {
    const pings = parsePings(fixtureKml);
    for (const p of pings) {
      expect(typeof p.alt).toBe("number");
      expect(typeof p.velocityKmh).toBe("number");
      expect(typeof p.courseDeg).toBe("number");
      expect(Number.isFinite(p.alt)).toBe(true);
      expect(Number.isFinite(p.velocityKmh)).toBe(true);
      expect(Number.isFinite(p.courseDeg)).toBe(true);
    }
  });
});

function streamOf(chunks: Uint8Array[], onCancel?: () => void): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++]);
      else c.close();
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(body, { status: 200 });
}
const enc = new TextEncoder();
const WIDE = { start: 0, end: Date.parse("2030-01-01T00:00:00Z") };
const mark = (when: string, lat: number, extra = "") => `<Placemark>
  <TimeStamp><when>${when}</when></TimeStamp>
  <ExtendedData>
    <Data name="Latitude"><value>${lat}</value></Data>
    <Data name="Longitude"><value>-118.5</value></Data>
    <Data name="Event"><value>${extra || "Tracking message received."}</value></Data>
  </ExtendedData>
</Placemark>`;

describe("streamMapShareTrack", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  const MAX = 1 << 30;

  test("composes the URL from MAPSHARE_BASE + MAPSHARE_KEY + ISO timestamps", async () => {
    const env = makeTestEnv();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("<kml/>", { status: 200 }));
    await streamMapShareTrack(
      env,
      Date.parse("2026-05-02T15:00:00Z"),
      Date.parse("2026-05-02T17:00:00Z"),
      MAX,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl).toBe(
      "https://share.garmin.com/Feed/Share/trailscribe?d1=2026-05-02T15:00:00.000Z&d2=2026-05-02T17:00:00.000Z",
    );
    // Regression for #177: MAPSHARE_BASE must not include the per-tenant slug.
    expect(calledUrl).not.toMatch(/\/trailscribe\/Feed\/Share\/trailscribe/);
  });

  test("collects fixes from the streamed body and reports raw bytes", async () => {
    const env = makeTestEnv();
    const kml = `<kml><Document>${mark("2026-05-02T16:00:00Z", 34.1)}${mark("2026-05-02T16:01:00Z", 34.2)}</Document></kml>`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(kml, { status: 200 }));
    const out = await streamMapShareTrack(env, WIDE.start, WIDE.end, MAX);
    if ("tooLong" in out) throw new Error("unexpected tooLong");
    expect(out.pings.map((p) => p.lat)).toEqual([34.1, 34.2]);
    expect(out.seen).toBe(2);
    expect(out.bytes).toBe(enc.encode(kml).length);
  });

  test("a multi-byte character split across chunks decodes correctly", async () => {
    const env = makeTestEnv();
    const kml = `<kml><Document>${mark("2026-05-02T16:00:00Z", 34.1, "Tracking turned on — café 🏔")}${mark("2026-05-02T16:01:00Z", 34.2)}</Document></kml>`;
    const bytes = enc.encode(kml);
    // One-byte chunks split every multi-byte character.
    const chunks = Array.from(bytes, (b) => Uint8Array.of(b));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(streamOf(chunks));
    const out = await streamMapShareTrack(env, WIDE.start, WIDE.end, MAX);
    if ("tooLong" in out) throw new Error("unexpected tooLong");
    expect(out.events).toEqual([
      [Date.parse("2026-05-02T16:00:00Z"), "Tracking turned on — café 🏔"],
    ]);
    expect(out.bytes).toBe(bytes.length);
  });

  test("over maxBytes: reader cancelled, tooLong marker returned", async () => {
    const env = makeTestEnv();
    const m = enc.encode(mark("2026-05-02T16:00:00Z", 34.1));
    const cancel = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(streamOf([m, m, m, m, m], cancel));
    const out = await streamMapShareTrack(env, WIDE.start, WIDE.end, m.length * 2 + 1);
    expect(out).toMatchObject({ tooLong: true, bytes: m.length * 3 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("a cancel that rejects still returns the tooLong marker", async () => {
    const env = makeTestEnv();
    const m = enc.encode(mark("2026-05-02T16:00:00Z", 34.1));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      streamOf([m, m, m], () => {
        throw new Error("cancel failed");
      }),
    );
    const out = await streamMapShareTrack(env, WIDE.start, WIDE.end, m.length);
    expect(out).toMatchObject({ tooLong: true });
  });

  test("exactly maxBytes is not too long", async () => {
    const env = makeTestEnv();
    const m = enc.encode(mark("2026-05-02T16:00:00Z", 34.1));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(streamOf([m, m]));
    const out = await streamMapShareTrack(env, WIDE.start, WIDE.end, m.length * 2);
    expect("tooLong" in out).toBe(false);
  });

  test("a null body is an empty feed", async () => {
    const env = makeTestEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const out = await streamMapShareTrack(env, WIDE.start, WIDE.end, MAX);
    expect(out).toMatchObject({ pings: [], events: [], seen: 0, kept: 0, bytes: 0 });
  });

  test("throws MapShareError on non-200 status", async () => {
    const env = makeTestEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not found", { status: 404 }));
    await expect(streamMapShareTrack(env, 0, 1, MAX)).rejects.toBeInstanceOf(MapShareError);
  });

  test("MapShareError exposes status code", async () => {
    const env = makeTestEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("server error", { status: 503 }));
    try {
      await streamMapShareTrack(env, 0, 1, MAX);
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(MapShareError);
      expect((e as MapShareError).status).toBe(503);
    }
  });

  test("mapshare_fetch_failed logs the status and not the feed URL", async () => {
    const env = makeTestEnv({
      MAPSHARE_BASE: "https://share.garmin.com",
      MAPSHARE_KEY: "made-up-slug",
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("no", { status: 503 }));
    await expect(streamMapShareTrack(env, 0, 1, MAX)).rejects.toBeInstanceOf(MapShareError);
    const line = [...logSpy.mock.calls, ...errSpy.mock.calls]
      .map((c) => String(c[0]))
      .find((l) => l.includes('"mapshare_fetch_failed"'));
    logSpy.mockRestore();
    errSpy.mockRestore();
    expect(line).toContain('"status":503');
    expect(line).not.toContain("made-up-slug");
  });

  test("MAPSHARE_PASSWORD empty: no Authorization header sent", async () => {
    const env = makeTestEnv({ MAPSHARE_PASSWORD: "" });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("<kml/>", { status: 200 }));
    await streamMapShareTrack(env, 0, 1, MAX);
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as
      | Record<string, string>
      | undefined;
    expect(headers?.Authorization).toBeUndefined();
    expect(headers?.Accept).toBe("application/vnd.google-earth.kml+xml");
  });

  test("MAPSHARE_PASSWORD set: sends Basic Auth with empty user + password (#175)", async () => {
    const env = makeTestEnv({ MAPSHARE_PASSWORD: "headquarters" });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("<kml/>", { status: 200 }));
    await streamMapShareTrack(env, 0, 1, MAX);
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    // Basic <base64(":headquarters")> = Basic OmhlYWRxdWFydGVycw==
    expect(headers.Authorization).toBe(`Basic ${btoa(":headquarters")}`);
  });
});
