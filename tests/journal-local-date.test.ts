import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  journalDate,
  publishPost,
  publishPostWithImage,
  publishTrackPost,
} from "../src/adapters/publish/github-pages.js";
import type { TrackMetrics } from "../src/core/track-metrics.js";
import type { Env } from "../src/env.js";
import { makeTestEnv } from "./helpers/env.js";

/** 19:24:30 PDT on 2 May is already 3 May in UTC: an evening outing in the western US. */
const EVENING_UTC = new Date("2026-05-03T02:24:30Z");
const PDT = -7 * 3600;

let env: Env;
let fetchSpy: ReturnType<typeof vi.fn>;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  env = makeTestEnv({
    GITHUB_JOURNAL_REPO: "brockamer/trailscribe-journal",
    GITHUB_JOURNAL_BRANCH: "main",
    GITHUB_JOURNAL_TOKEN: "ghp_test_token_xyz123",
    JOURNAL_POST_PATH_TEMPLATE: "_posts/{yyyy}-{mm}-{dd}-{slug}.md",
    JOURNAL_URL_TEMPLATE:
      "https://brockamer.github.io/trailscribe-journal/{yyyy}/{mm}/{dd}/{slug}.html",
  });
  fetchSpy = vi.fn();
  globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function decodeUtf8(b64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
}

/** GET free + PUT ok; returns the committed markdown after the call. */
function stubContentsPut(): () => string {
  fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(
    new Response(
      JSON.stringify({ content: { sha: "b", path: "p", html_url: "x" }, commit: { sha: "c" } }),
      {
        status: 200,
      },
    ),
  );
  return () => {
    const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string) as {
      content: string;
    };
    return decodeUtf8(body.content);
  };
}

function frontLine(md: string, key: string): string | undefined {
  return md.split("\n").find((l) => l.startsWith(`${key}: `));
}

describe("journalDate (#345)", () => {
  test("no offset: the UTC instant, unchanged from before", () => {
    const d = journalDate(EVENING_UTC);
    expect(d.date).toBe("2026-05-03T02:24:30.000Z");
    expect(d.dateUtc).toBeUndefined();
    expect(d.pathDate.getUTCDate()).toBe(3);
  });

  test("an evening west of UTC keeps the local day, written with no zone", () => {
    const d = journalDate(EVENING_UTC, PDT);
    expect(d.date).toBe("2026-05-02 19:24:30");
    expect(d.dateUtc).toBe("2026-05-03T02:24:30.000Z");
    expect(d.pathDate.getUTCDate()).toBe(2);
  });

  test("a morning east of UTC moves forward to the local day", () => {
    const d = journalDate(new Date("2026-05-02T20:30:00Z"), 10 * 3600);
    expect(d.date).toBe("2026-05-03 06:30:00");
    expect(d.pathDate.getUTCDate()).toBe(3);
  });

  test("an offset of 0 is a real offset (Iceland), not a missing one", () => {
    const d = journalDate(EVENING_UTC, 0);
    expect(d.date).toBe("2026-05-03 02:24:30");
    expect(d.dateUtc).toBe("2026-05-03T02:24:30.000Z");
  });

  test("a half-hour offset keeps its minutes", () => {
    expect(journalDate(EVENING_UTC, 5.5 * 3600).date).toBe("2026-05-03 07:54:30");
  });

  test.each([Number.NaN, 1e9, -15 * 3600])("an offset of %d s falls back to UTC", (offset) => {
    expect(journalDate(EVENING_UTC, offset).date).toBe("2026-05-03T02:24:30.000Z");
  });
});

describe("publish paths agree on the local day (#345)", () => {
  test("!post: path, URL, date and date_utc for an evening that crosses UTC midnight", async () => {
    const markdown = stubContentsPut();
    const r = await publishPost({
      title: "Sunset at the Pier",
      haiku: "a\nb\nc",
      body: "B",
      env,
      now: () => EVENING_UTC,
      utcOffsetSeconds: PDT,
    });
    expect(r.path).toBe("_posts/2026-05-02-sunset-at-the-pier.md");
    expect(r.url).toBe(
      "https://brockamer.github.io/trailscribe-journal/2026/05/02/sunset-at-the-pier.html",
    );
    const md = markdown();
    expect(frontLine(md, "date")).toBe("date: 2026-05-02 19:24:30");
    expect(frontLine(md, "date_utc")).toBe("date_utc: 2026-05-03T02:24:30.000Z");
  });

  test("!post without an offset: UTC day and no date_utc, as before", async () => {
    const markdown = stubContentsPut();
    const r = await publishPost({
      title: "Sunset at the Pier",
      haiku: "a\nb\nc",
      body: "B",
      env,
      now: () => EVENING_UTC,
    });
    expect(r.path).toBe("_posts/2026-05-03-sunset-at-the-pier.md");
    const md = markdown();
    expect(frontLine(md, "date")).toBe("date: 2026-05-03T02:24:30.000Z");
    expect(frontLine(md, "date_utc")).toBeUndefined();
  });

  test("track post: dated by the local day of the session close", async () => {
    const markdown = stubContentsPut();
    const metrics: TrackMetrics = {
      pingCount: 14,
      startedAt: EVENING_UTC.getTime() - 1980_000,
      closedAt: EVENING_UTC.getTime(),
      durationSeconds: 1980,
      movingSeconds: 1980,
      distanceKm: 2.5,
      pace: { avgKmh: 5, p50Kmh: 5, p95Kmh: 6 },
      elevation: { gainM: 35, lossM: 30, minM: 0, maxM: 40 },
      routeShape: "out-and-back",
      activityHint: "walk",
    };
    const r = await publishTrackPost({
      title: "Evening Walk",
      haiku: "a\nb\nc",
      body: "B",
      metrics,
      endLat: 34.03,
      endLon: -118.76,
      env,
      utcOffsetSeconds: PDT,
    });
    expect(r.path).toBe("_posts/2026-05-02-evening-walk.md");
    expect(r.url).toContain("/2026/05/02/evening-walk.html");
    const md = markdown();
    expect(frontLine(md, "date")).toBe("date: 2026-05-02 19:24:30");
    expect(frontLine(md, "date_utc")).toBe("date_utc: 2026-05-03T02:24:30.000Z");
  });

  test("!postimg: the post and its image share the local day", async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { repository: { ref: { target: { oid: "h" } } } } })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: { createCommitOnBranch: { commit: { oid: "c1", url: "u" } } } }),
        ),
      );
    const r = await publishPostWithImage({
      title: "Alpenglow",
      haiku: "a\nb\nc",
      body: "B",
      env,
      now: () => EVENING_UTC,
      utcOffsetSeconds: PDT,
      image: {
        bytes: new Uint8Array([1, 2, 3]).buffer,
        mimeType: "image/png",
        pathTemplate: "assets/images/{yyyy}-{mm}-{dd}-{slug}.{ext}",
      },
    });
    expect(r.path).toBe("_posts/2026-05-02-alpenglow.md");
    const vars = JSON.parse((fetchSpy.mock.calls[2][1] as RequestInit).body as string) as {
      variables: {
        input: { fileChanges: { additions: Array<{ path: string; contents: string }> } };
      };
    };
    const adds = vars.variables.input.fileChanges.additions;
    expect(adds.map((a) => a.path)).toContain("assets/images/2026-05-02-alpenglow.png");
    const md = decodeUtf8(adds.find((a) => a.path.endsWith(".md"))!.contents);
    expect(frontLine(md, "date")).toBe("date: 2026-05-02 19:24:30");
    expect(frontLine(md, "date_utc")).toBe("date_utc: 2026-05-03T02:24:30.000Z");
  });
});
