import { describe, expect, test } from "vitest";
import type { KmlPing } from "../src/adapters/location/mapshare.js";
import { dropStrays, outingParts } from "../src/core/activity.js";

/** One gap between fixes: minutes, speed over the ground, and the device's reading if it differs. */
type Leg = { min: number; kmh: number; reads?: number; climb?: number };

function track(legs: Leg[]): KmlPing[] {
  let t = Date.parse("2026-10-11T16:00:00Z");
  let lat = 40;
  let alt = 100;
  const pings = [{ t, lat, lon: -100, alt, velocityKmh: 0 }] as KmlPing[];
  for (const l of legs) {
    t += l.min * 60_000;
    lat += (l.kmh * l.min) / 60 / 111.195;
    alt += l.climb ?? 0;
    pings.push({ t, lat, lon: -100, alt, velocityKmh: l.reads ?? l.kmh } as KmlPing);
  }
  return pings;
}
const go = (n: number, kmh: number, climb = 0, min = 2): Leg[] =>
  Array.from({ length: n }, () => ({ min, kmh, climb }));
const parked = (min: number): Leg => ({ min, kmh: 0 });
const kindsOf = (pings: KmlPing[]) => outingParts(dropStrays(pings)).map((p) => p.kind);
const kinds = (legs: Leg[]) => kindsOf(track(legs));

describe("outingParts (#393)", () => {
  test.each<[string, Leg[], string[]]>([
    ["a run", go(15, 9.5), ["run"]],
    ["a run with walking breaks", [...go(9, 10), ...go(5, 5)], ["run"]],
    ["a hike: slow, with real climbing", go(30, 5, 10), ["hike"]],
    ["a walk or a flat hike", go(20, 5, 1), ["on foot"]],
    [
      "a drive with stops and slow traffic",
      [...go(5, 90), ...go(4, 8), parked(25), ...go(5, 60)],
      ["drive"],
    ],
    ["a steady 14 km/h: a slow ride or a fast run", go(20, 14), []],
    ["a bike ride", go(20, 24), ["vehicle"]],
    ["a bike ride with two fast descents", [...go(16, 22), ...go(2, 58)], ["vehicle"]],
    ["faster than people drive", go(10, 200), ["vehicle"]],
    ["too few fixes", go(3, 5), []],
    ["one middling reading", [...go(2, 5), ...go(1, 28), parked(4)], []],
  ])("%s", (_name, legs, expected) => {
    expect(kinds(legs)).toEqual(expected);
  });

  test("mixed outings are split, not averaged", () => {
    expect(kinds([...go(10, 80), parked(5), ...go(40, 5, 8), parked(5), ...go(10, 80)])).toEqual([
      "drive",
      "hike",
      "drive",
    ]);
    // The flight itself has no fixes: 1,200 km in two hours.
    expect(kinds([{ min: 120, kmh: 600, reads: 0 }, parked(20), ...go(10, 90)])).toEqual([
      "flight",
      "drive",
    ]);
  });

  test("hours parked do not count as time on foot", () => {
    const [run, drive] = outingParts(track([...go(13, 9), parked(240), ...go(10, 80)]));
    expect(drive.kind).toBe("drive");
    expect(run.kind).toBe("run");
    expect(run.seconds! / 60).toBeLessThan(30);
    expect(run.distanceKm!).toBeCloseTo(3.9, 1);
  });

  test("a long stop between two runs is left out of the time", () => {
    const parts = outingParts(track([...go(10, 9), parked(240), ...go(10, 9)]));
    expect(parts.map((p) => p.kind)).toEqual(["run"]);
    expect(parts[0].seconds! / 60).toBeLessThan(45);
  });

  test.each<[string, Leg[], string[]]>([
    ["creeping traffic", [...go(5, 90), ...go(12, 9), ...go(5, 60)], ["drive", "unknown", "drive"]],
    [
      "a rough climbing road",
      [...go(10, 80), ...go(30, 6.5, 13), ...go(10, 80)],
      ["drive", "unknown", "drive"],
    ],
    [
      "a hike with too few fixes",
      [...go(10, 80), parked(5), ...go(4, 5, 50, 10), parked(5), ...go(10, 80)],
      ["drive", "unknown", "drive"],
    ],
    ["the slow halves of a ride", [...go(20, 9, 5), ...go(5, 28), ...go(20, 9, 5)], ["vehicle"]],
    [
      "the slow halves of a ride with stops",
      [...go(20, 9), parked(5), ...go(5, 28), parked(5), ...go(20, 9)],
      ["vehicle"],
    ],
    [
      "a walk with one fast leg",
      [{ min: 26, kmh: 54 }, parked(6), ...go(30, 4.5)],
      ["unknown", "on foot"],
    ],
  ])("%s beside something faster is not named", (_name, legs, expected) => {
    expect(kinds(legs)).toEqual(expected);
  });

  test("a stray position does not put a drive or a flight into a walk", () => {
    for (const km of [2, 9, 40]) {
      const pings = track(go(30, 5));
      pings[12] = { ...pings[12], lat: pings[12].lat + km / 111 };
      expect(kindsOf(pings)).toEqual(["on foot"]);
    }
    const stale = track(go(30, 5));
    stale[0] = { ...stale[0], lat: stale[0].lat - 1 };
    expect(kindsOf(stale)).toEqual(["on foot"]);
  });

  test("sparse fixes on a real drive are never strays", () => {
    const drive = track([
      { min: 10, kmh: 6, reads: 5 },
      { min: 10, kmh: 60, reads: 0 },
      { min: 10, kmh: -60, reads: 5 },
      { min: 10, kmh: 6, reads: 5 },
    ]);
    expect(dropStrays(drive)).toHaveLength(drive.length);
  });

  test("a slow ride after a hike is not added to the hike", () => {
    const hike = go(60, 4, 6);
    const ride = go(22, 14);
    expect(kinds([...hike, parked(40), ...ride])).toEqual(["hike", "unknown"]);
    expect(kinds([...ride, parked(40), ...hike])).toEqual(["unknown", "hike"]);
  });

  test("two quicker legs do not turn a queue into a run", () => {
    const queue = [...go(3, 9), ...go(1, 18), ...go(12, 9), ...go(1, 18), ...go(3, 9)];
    expect(kinds([...go(10, 80), ...queue, ...go(10, 80)])).not.toContain("run");
  });

  test("a short drive to a stop and back is not a stray", () => {
    const there = track([
      parked(2),
      { min: 2, kmh: 40, reads: 0 },
      { min: 2, kmh: -40, reads: 0 },
      parked(2),
    ]);
    expect(dropStrays(there)).toHaveLength(there.length);
  });

  test.each<[string, Leg[], string[]]>([
    [
      "a queue that stops at both ends is not a run",
      [...go(5, 90), parked(2), ...go(12, 9), parked(2), ...go(5, 60)],
      ["drive", "unknown", "drive"],
    ],
    [
      "ten-minute fixes hide the stops around a hike",
      [...go(3, 75, 0, 10), ...go(30, 3.5, 20, 10), ...go(3, 75, 0, 10)],
      ["drive", "hike", "drive"],
    ],
    [
      "two odd readings do not unname a long hike",
      [
        ...go(70, 4.5, 6),
        { min: 2, kmh: 4.5, reads: 18 },
        ...go(5, 4.5, 6),
        { min: 2, kmh: 4.5, reads: 18 },
        ...go(70, 4.5, 6),
      ],
      ["hike"],
    ],
    [
      "a lunch stop does not cut a hike short",
      [...go(15, 3.5, 20, 10), parked(10), parked(10), parked(10), ...go(4, 3.5, 20, 10)],
      ["hike"],
    ],
    [
      "a run reached by a town drive",
      [...go(8, 40), parked(6), ...go(15, 9.5), parked(6), ...go(8, 40)],
      ["vehicle", "run", "vehicle"],
    ],
  ])("%s", (_name, legs, expected) => {
    expect(kinds(legs)).toEqual(expected);
  });

  test("ground covered too fast for walking is not part of the hike", () => {
    const parts = outingParts(
      track([...go(20, 4.8, 9), { min: 28, kmh: 18, reads: 4 }, ...go(20, 4.8, 9)]),
    );
    expect(parts.map((p) => p.kind)).toEqual(["hike"]);
    expect(parts[0].distanceKm!).toBeLessThan(7);
  });

  test("a parked device with a jittery reading is not on foot", () => {
    const pings = track(go(300, 0)).map((p, i) => ({
      ...p,
      lat: p.lat + (i % 2) * 0.00005,
      velocityKmh: i % 5 < 3 ? 1.5 : 0,
    }));
    expect(outingParts(pings)).toEqual([]);
  });

  test("ten slow minutes beside a drive are traffic, not a walk", () => {
    expect(kinds([...go(5, 80), ...go(6, 6), ...go(5, 80)])).toEqual(["drive"]);
  });

  test("one impossible reading inside a walk is ignored", () => {
    const legs = go(20, 5);
    legs[10] = { min: 2, kmh: 5, reads: 66 };
    expect(kinds(legs)).toEqual(["on foot"]);
  });

  test("stayed put, or no fixes: nothing is named", () => {
    expect(kinds([parked(60), parked(60)])).toEqual([]);
    expect(outingParts([])).toEqual([]);
  });
});

describe("a part's own time leaves out parked gaps (#344)", () => {
  // 20 minutes in one spot, under the half hour that ends a stretch on foot.
  const sat: Leg[] = [parked(2), parked(20)];

  test("inside time on foot", () => {
    const [walk] = outingParts(track([...go(10, 5), ...sat, ...go(10, 5)]));
    expect(walk.kind).toBe("on foot");
    expect(walk.seconds).toBe(42 * 60);
  });

  test("inside a short piece that joins the time on foot beside it", () => {
    const parts = outingParts(track([...go(15, 5), parked(40), ...go(3, 5), ...sat, ...go(1, 5)]));
    expect(parts.map((p) => p.kind)).toEqual(["on foot"]);
    // 30 minutes walked first, then 10 more once the 18 parked minutes are out.
    expect(parts[0].seconds).toBe(40 * 60);
  });
});
