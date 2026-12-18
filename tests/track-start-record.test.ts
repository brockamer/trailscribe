import { describe, test, expect } from "vitest";
import {
  TRACK_LEG_STARTS_MAX,
  outingStarts,
  rebaseStartRecord,
  sameStartRecord,
  startsAfter,
  withLegStart,
  type TrackStartRecord,
} from "../src/core/track-start-record.js";

const t = (n: number): number => 1_000_000 + n * 1000;

describe("outingStarts", () => {
  test("sorts, dedupes, drops non-finite and legs <= startedAt", () => {
    const rec = {
      startedAt: t(10),
      legStarts: [t(30), t(20), t(20), Number.NaN, t(5), t(10), Infinity, "x"],
    } as unknown as TrackStartRecord;
    expect(outingStarts(rec)).toEqual([t(10), t(20), t(30)]);
  });

  test("tolerates a legStarts that is not an array", () => {
    const rec = { startedAt: t(1), legStarts: "oops" } as unknown as TrackStartRecord;
    expect(outingStarts(rec)).toEqual([t(1)]);
  });
});

describe("withLegStart", () => {
  it("ignores a non-finite start", () => {
    expect(withLegStart([t(20)], Number.NaN)).toEqual({ legStarts: [t(20)] });
  });
  test("inserts sorted and ignores duplicates", () => {
    expect(withLegStart([t(20), t(40)], t(30)).legStarts).toEqual([t(20), t(30), t(40)]);
    expect(withLegStart([t(20)], t(20))).toEqual({ legStarts: [t(20)] });
  });

  test("drops the oldest past the cap", () => {
    const full = Array.from({ length: TRACK_LEG_STARTS_MAX }, (_, i) => t(100 + i));
    const r = withLegStart(full, t(500));
    expect(r.legStarts).toHaveLength(TRACK_LEG_STARTS_MAX);
    expect(r.legStarts[0]).toBe(t(101));
    expect(r.legStarts.at(-1)).toBe(t(500));
    expect(r.dropped).toBe(t(100));
  });

  test("tolerates malformed existing legStarts", () => {
    expect(withLegStart("bad" as unknown as number[], t(5)).legStarts).toEqual([t(5)]);
  });
});

describe("rebaseStartRecord", () => {
  const rec: TrackStartRecord = { startedAt: t(0), legStarts: [t(10), t(20)] };

  test("no cutoff leaves an open record unchanged", () => {
    expect(rebaseStartRecord(rec, undefined)).toEqual({
      kind: "open",
      startedAt: t(0),
      legStarts: [t(10), t(20)],
    });
  });

  test("a cutoff before all starts leaves it unchanged", () => {
    expect(rebaseStartRecord(rec, t(-5))).toEqual({
      kind: "open",
      startedAt: t(0),
      legStarts: [t(10), t(20)],
    });
  });

  test("removes startedAt and legs <= cutoff; the first remaining becomes startedAt", () => {
    expect(rebaseStartRecord(rec, t(10))).toEqual({
      kind: "open",
      startedAt: t(20),
      legStarts: [],
    });
    expect(rebaseStartRecord(rec, t(5))).toEqual({
      kind: "open",
      startedAt: t(10),
      legStarts: [t(20)],
    });
  });

  test("nothing left is closed with the raw record", () => {
    expect(rebaseStartRecord(rec, t(20))).toEqual({ kind: "closed", record: rec });
  });

  test("a stamped record is always closed", () => {
    const stamped: TrackStartRecord = { startedAt: t(0), stoppedAt: t(5) };
    expect(rebaseStartRecord(stamped, undefined)).toEqual({ kind: "closed", record: stamped });
    expect(rebaseStartRecord(stamped, t(-1))).toEqual({ kind: "closed", record: stamped });
  });

  test("previousStartedAt is not touched", () => {
    const legacy: TrackStartRecord = { startedAt: t(10), previousStartedAt: t(0) };
    const r = rebaseStartRecord(legacy, t(5));
    expect(r).toEqual({ kind: "open", startedAt: t(10), legStarts: [] });
    expect(legacy.previousStartedAt).toBe(t(0));
  });
});

describe("startsAfter", () => {
  test("is idempotent on an already split record", () => {
    const rec: TrackStartRecord = { startedAt: t(2), legStarts: [t(3)] };
    expect(startsAfter(rec, t(1))).toEqual(rec);
  });

  test("an equal start is excluded", () => {
    const rec: TrackStartRecord = { startedAt: t(1), legStarts: [t(2), t(3)] };
    expect(startsAfter(rec, t(2))).toEqual({ startedAt: t(3) });
    expect(startsAfter(rec, t(3))).toBeNull();
  });

  test("keeps previousStartedAt", () => {
    const rec: TrackStartRecord = { startedAt: t(1), legStarts: [t(2)], previousStartedAt: t(0) };
    expect(startsAfter(rec, t(1))).toEqual({ startedAt: t(2), previousStartedAt: t(0) });
  });
});

describe("sameStartRecord", () => {
  test("treats [] and undefined legStarts as equal", () => {
    expect(sameStartRecord({ startedAt: t(1), legStarts: [] }, { startedAt: t(1) })).toBe(true);
  });

  test("detects differences", () => {
    expect(sameStartRecord({ startedAt: t(1) }, { startedAt: t(2) })).toBe(false);
    expect(sameStartRecord({ startedAt: t(1), legStarts: [t(2)] }, { startedAt: t(1) })).toBe(
      false,
    );
    expect(sameStartRecord({ startedAt: t(1), stoppedAt: t(2) }, { startedAt: t(1) })).toBe(false);
  });
});
