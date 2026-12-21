import { describe, test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parsePings,
  createPingCollector,
  pingsToTuples,
  tuplesToPings,
  TRACK_MAX_POINTS,
} from "../src/adapters/location/mapshare.js";

const kml = readFileSync(resolve(__dirname, "fixtures/mapshare/pch-2026-05-02.kml"), "utf8");
const WIDE = { startedAtMs: 0, closedAtMs: Date.parse("2100-01-01T00:00:00Z") };

function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
}

function collect(text: string, sizes: number[], opts = WIDE, extra = {}) {
  const c = createPingCollector({ ...opts, ...extra });
  const rnd = lcg(42);
  let i = 0;
  while (i < text.length) {
    const n = sizes[Math.floor(rnd() * sizes.length)];
    c.push(text.slice(i, i + n));
    i += n;
  }
  return c.finish();
}

const first = /<Placemark>[\s\S]*?<\/Placemark>/.exec(kml)![0];
function pm(ms: number, event?: string): string {
  let b = first.replace(/<when>[^<]+<\/when>/, `<when>${new Date(ms).toISOString()}</when>`);
  if (event) b = b.replace(/(<Data name="Event">\s*<value>)[^<]*/, `$1${event}`);
  return b;
}
const feed = (parts: string[]) => `<kml><Document>${parts.join("\n")}</Document></kml>`;
const T0 = Date.parse("2026-05-02T00:00:00Z");

describe("createPingCollector", () => {
  test("parity with parsePings, whole and in random chunks", () => {
    const expected = parsePings(kml);
    expect(createPingCollectorAll(kml).pings).toEqual(expected);
    for (const size of [1, 7, 64, 4096]) {
      expect(collect(kml, [size]).pings).toEqual(expected);
    }
    expect(collect(kml, [1, 7, 64, 4096]).pings).toEqual(expected);
  });

  test("seen counts distinct in-window fixes with coordinates, like parsePings (#361)", () => {
    const noCoords = pm(T0 + 5000).replace(/<Data name="Latitude">[\s\S]*?<\/Data>/, "");
    const parts = [pm(T0), pm(T0 + 1000), pm(T0 + 1000), noCoords, pm(T0 + 2000), pm(T0 + 999999)];
    const text = feed(parts);
    const win = { startedAtMs: T0, closedAtMs: T0 + 10000 };
    const out = collect(text, [4096], win);
    expect(out.seen).toBe(3);
    expect(out.kept).toBe(3);
    const expected = new Set(
      parsePings(text)
        .filter((p) => p.t >= win.startedAtMs && p.t <= win.closedAtMs)
        .map((p) => p.t),
    );
    expect(out.seen).toBe(expected.size);
  });

  test("a thinned feed in descending or shuffled order keeps the earliest and latest fix (#361)", () => {
    const n = 5000;
    const times = Array.from({ length: n }, (_, i) => T0 + i * 1000);
    const rnd = lcg(7);
    const shuffled = [...times].sort(() => rnd() - 0.5);
    for (const order of [[...times].reverse(), shuffled]) {
      const out = collect(feed(order.map((t) => pm(t))), [4096], {
        startedAtMs: T0,
        closedAtMs: T0 + n * 1000,
      });
      expect(out.seen).toBe(n);
      expect(out.kept).toBeLessThanOrEqual(TRACK_MAX_POINTS);
      expect(out.pings[0].t).toBe(times[0]);
      expect(out.pings[out.pings.length - 1].t).toBe(times[n - 1]);
    }
  });

  test("long synthetic feed is thinned within cap, keeps last, sorted, unique", () => {
    const parts: string[] = [];
    for (let i = 0; i < 5760; i++) parts.push(pm(T0 + i * 30000));
    const out = collect(feed(parts), [4096], { startedAtMs: T0, closedAtMs: T0 + 5760 * 30000 });
    expect(out.seen).toBe(5760);
    expect(out.kept).toBeLessThanOrEqual(TRACK_MAX_POINTS);
    for (const cap of [4000, 4001, 5760]) {
      const o = collect(
        feed(parts),
        [4096],
        { startedAtMs: T0, closedAtMs: T0 + 5760 * 30000 },
        { maxPoints: cap },
      );
      expect(o.kept).toBeLessThanOrEqual(cap);
      expect(o.pings.at(-1)!.t).toBe(T0 + 5759 * 30000);
    }
    expect(out.kept).toBeGreaterThanOrEqual(TRACK_MAX_POINTS / 2);
    expect(out.pings.at(-1)!.t).toBe(T0 + 5759 * 30000);
    const ts = out.pings.map((p) => p.t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(new Set(ts).size).toBe(ts.length);
  });

  test("sparse multi-day outing under the cap is not thinned", () => {
    const parts: string[] = [];
    for (let i = 0; i < 300; i++) parts.push(pm(T0 + i * 24 * 60000));
    const text = feed(parts);
    expect(collect(text, [64]).pings).toEqual(parsePings(text));
    expect(collect(text, [64]).seen).toBe(300);
  });

  test("events are never thinned and are capped", () => {
    const parts: string[] = [];
    for (let i = 0; i < 100; i++) {
      parts.push(
        pm(
          T0 + i * 1000,
          i % 10 === 5 ? "Tracking interval received." : "Tracking message received.",
        ),
      );
    }
    const text = feed(parts);
    const out = collect(text, [4096], WIDE, { maxPoints: 8 });
    expect(out.events).toHaveLength(10);
    expect(out.events[0]).toEqual([T0 + 5000, "Tracking interval received."]);
    expect(out.kept).toBeLessThanOrEqual(8);
    const capped = collect(text, [4096], WIDE, { maxPoints: 8, maxEvents: 3 });
    expect(capped.events.map((e) => e[0])).toEqual([T0 + 5000, T0 + 15000, T0 + 25000]);
  });

  test("window bounds are inclusive; outside dropped; duplicate t at chunk edge de-duplicated", () => {
    const parts = [pm(T0 - 1), pm(T0), pm(T0 + 1000), pm(T0 + 1000), pm(T0 + 2000), pm(T0 + 2001)];
    const text = feed(parts);
    const win = { startedAtMs: T0, closedAtMs: T0 + 2000 };
    for (const size of [1, 50, 100000]) {
      const out = collect(text, [size], win);
      expect(out.pings.map((p) => p.t)).toEqual([T0, T0 + 1000, T0 + 2000]);
    }
  });
});

describe("collector edge cases", () => {
  const run = (parts: string[], extra = {}, win = WIDE) => collect(feed(parts), [37], win, extra);

  test("never exceeds maxPoints and keeps last fix (cap 4, 8 placemarks)", () => {
    const out = run(
      Array.from({ length: 8 }, (_, i) => pm(T0 + i * 1000)),
      { maxPoints: 4 },
    );
    expect(out.kept).toBeLessThanOrEqual(4);
    expect(out.pings.at(-1)!.t).toBe(T0 + 7000);
  });

  test("empty first TimeStamp then valid one matches parsePings", () => {
    const b = pm(T0).replace("<TimeStamp>", "<TimeStamp><when></when></TimeStamp><TimeStamp>");
    expect(run([b]).pings).toEqual(parsePings(feed([b])));
  });

  test("latest placemark without coordinates does not lose the previous valid fix", () => {
    const nocoord = pm(T0 + 9000).replace(/<Data name="Latitude">[\s\S]*?<\/Data>/, "");
    const parts = [...Array.from({ length: 6 }, (_, i) => pm(T0 + i * 1000)), nocoord];
    const out = run(parts, { maxPoints: 2 });
    expect(out.pings.at(-1)!.t).toBe(T0 + 5000);
    expect(out.kept).toBeLessThanOrEqual(2);
  });

  test("out-of-window event dropped; empty event skipped", () => {
    const out = run(
      [pm(T0 - 5000, "Tracking turned on from device."), pm(T0, " ")],
      {},
      { startedAtMs: T0, closedAtMs: T0 + 1 },
    );
    expect(out.events).toEqual([]);
  });

  test("out-of-order arrival is sorted; last is latest t", () => {
    const out = run([pm(T0 + 2000), pm(T0), pm(T0 + 1000)]);
    expect(out.pings.map((p) => p.t)).toEqual([T0, T0 + 1000, T0 + 2000]);
  });

  test("numeric prefix value and missing Latitude", () => {
    const a = pm(T0).replace(
      /<Data name="Elevation">[\s\S]*?<\/Data>/,
      '<Data name="Elevation"><value>12.5 m</value></Data>',
    );
    const b = pm(T0 + 1000).replace(/<Data name="Latitude">[\s\S]*?<\/Data>/, "");
    const out = run([a, b]);
    expect(out.pings).toHaveLength(1);
    expect(out.pings[0].alt).toBe(12.5);
    expect(out.pings).toEqual(parsePings(feed([a, b])));
  });
});

describe("tuples", () => {
  test("round-trip", () => {
    const pings = parsePings(kml);
    const tuples = pingsToTuples(pings);
    expect(tuples[0]).toHaveLength(7);
    expect(tuplesToPings(tuples)).toEqual(pings);
  });
});

function createPingCollectorAll(text: string) {
  const c = createPingCollector(WIDE);
  c.push(text);
  return c.finish();
}
