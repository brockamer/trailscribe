import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  publishPost,
  publishPostWithImage,
  publishTrackPost,
} from "../src/adapters/publish/github-pages.js";
import { homeHint, withoutDoors } from "../src/core/home-hint.js";
import type { TrackMetrics } from "../src/core/track-metrics.js";
import { makeTestEnv } from "./helpers/env.js";

describe("homeHint (#404)", () => {
  test.each([
    "Out the door just after eleven.",
    "Fifty minutes door to door.",
    "Set out from the front step, then the doorstep.",
    "Left home before dawn.",
    "Back home by noon.",
    "Heading homeward now.",
    "Pulled out of the driveway at nine.",
    "Rolled into the garage.",
    "Started from the house.",
    "Coffee on the porch first.",
    "Ran around the neighborhood.",
    "Three times round the neighbourhood.",
    "Up my street and round again.",
    "Up my own street and round again.",
    "Finished on our block.",
    "Straight out of bed and off.",
    "Past where I live.",
    "OUT THE DOOR",
    "Left\nhome early",
    "Back at my place by ten.",
  ])("finds the hint in %j", (text) => {
    expect(homeHint("A title", text)).toBeDefined();
  });

  test.each([
    "Set out a little after nine.",
    "Ended back where I started.",
    "The river bed was dry.",
    "Traffic crawled past the road block.",
    "Stayed outdoors all day.",
    "A few hundred yards of gravel.",
    "Homestead Valley, clear and warm.",
    "The whole place was quiet.",
  ])("leaves %j alone", (text) => {
    expect(homeHint(text)).toBeUndefined();
  });

  test("returns the wording it found, from any of the texts", () => {
    expect(homeHint("Clear", "Fine", "Left Home early")).toBe("home");
  });
});

describe("withoutDoors (#404)", () => {
  test.each([
    ["Out the door just after nine.", "Out just after nine."],
    ["Went out the front door into fog.", "Went out into fog."],
    ["Half an hour door to door.", "Half an hour start to finish."],
    ["Set out at nine.", "Set out at nine."],
  ])("%j becomes %j", (before, after) => {
    expect(withoutDoors(before)).toBe(after);
    expect(homeHint(after)).toBeUndefined();
  });

  test("leaves other door wording for homeHint to catch", () => {
    expect(homeHint(withoutDoors("Shut the door behind me."))).toBe("door");
  });
});

describe("a post that hints at home publishes no coordinates (#404)", () => {
  const originalFetch = globalThis.fetch;
  const NOW = new Date("2026-04-25T17:30:00Z");
  const env = makeTestEnv({
    GITHUB_JOURNAL_REPO: "a/b",
    GITHUB_JOURNAL_BRANCH: "main",
    GITHUB_JOURNAL_TOKEN: "x",
    JOURNAL_LOCATION_PRECISION: "3",
  });
  const PLAIN = "Set out at nine.";
  const HINT = "Out the door at nine.";
  let committed = "";
  let lines: string[] = [];

  beforeEach(() => {
    committed = "";
    lines = [];
    vi.spyOn(console, "error").mockImplementation((l) => void lines.push(String(l)));
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body === "") return new Response(null, { status: 404 });
      const contents = /"contents?":"([^"]+)"/.exec(body)?.[1];
      if (contents !== undefined) {
        committed = new TextDecoder().decode(
          Uint8Array.from(atob(contents), (c) => c.charCodeAt(0)),
        );
      }
      return new Response(
        JSON.stringify({
          content: { sha: "s", path: "p", html_url: "x" },
          commit: { sha: "c" },
          data: {
            repository: { ref: { target: { oid: "h" } } },
            createCommitOnBranch: { commit: { oid: "c", url: "u" } },
          },
        }),
      );
    }) as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const text = (field: string, hint: boolean) => ({
    title: hint && field === "title" ? "Out the door" : "Clear morning",
    haiku: hint && field === "haiku" ? "left home\nin\ndark" : "a\nb\nc",
    body: hint && field === "body" ? HINT : PLAIN,
  });
  const at = { lat: 37.168249, lon: -118.589137, placeName: "Lake Sabrina", env, now: () => NOW };
  const metrics: TrackMetrics = {
    pingCount: 14,
    startedAt: Date.parse("2026-05-02T15:51:30Z"),
    closedAt: Date.parse("2026-05-02T16:24:30Z"),
    durationSeconds: 1980,
    distanceKm: 2.5,
    pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
    elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
    routeShape: "out-and-back",
    activityHint: "mixed",
  };
  const publishers = {
    post: (t: ReturnType<typeof text>) => publishPost({ ...t, ...at }),
    postimg: (t: ReturnType<typeof text>) =>
      publishPostWithImage({
        ...t,
        ...at,
        image: {
          bytes: new Uint8Array([1]).buffer,
          mimeType: "image/png",
          pathTemplate: "i/{slug}.{ext}",
        },
      }),
    track: (t: ReturnType<typeof text>, linked = "Linked post") =>
      publishTrackPost({
        ...t,
        metrics,
        endLat: at.lat,
        endLon: at.lon,
        endPlace: at.placeName,
        env,
        posts: [{ title: linked, url: "https://x.test/a" }],
      }),
  };

  describe.each(["post", "postimg", "track"] as const)("%s", (kind) => {
    test("without a hint the coordinates are published", async () => {
      await publishers[kind](text("body", false));
      expect(committed).toContain("lat: 37.168, lon: -118.589");
      if (kind === "track") expect(committed).toContain("https://x.test/a");
      expect(lines.join()).not.toContain("journal_home_hint");
    });

    test.each(["title", "haiku", "body"])("a hint in the %s hides them", async (field) => {
      await publishers[kind](text(field, true));
      expect(committed).toContain('place: "Lake Sabrina"');
      expect(committed).not.toMatch(/lat:|lon:|37\.1|118\.5|x\.test/);
      const hints = lines.filter((l) => l.includes("journal_home_hint"));
      expect(hints).toHaveLength(1);
      expect(JSON.parse(hints[0])).toMatchObject({ level: "warn", kind });
      expect(hints[0]).not.toContain("at nine");
    });
  });

  test("a hint in a linked post's title hides them on the track post", async () => {
    await publishers.track(text("body", false), "Left home early");
    expect(committed).not.toMatch(/lat:|x\.test/);
  });
});
