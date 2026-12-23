import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  publishPost,
  publishPostWithImage,
  publishTrackPost,
} from "../src/adapters/publish/github-pages.js";
import { homeHint, withoutDoors, withoutPlaces } from "../src/core/home-hint.js";
import type { TrackPostLink } from "../src/core/track-notes.js";
import type { TrackMetrics } from "../src/core/track-metrics.js";
import { makeTestEnv } from "./helpers/env.js";

describe("homeHint (#404)", () => {
  test.each([
    "Out the door just after eleven.",
    "Fifty minutes door to door.",
    "Set out from the front step.",
    "Sat on the doorstep.",
    "My usual loop.",
    "Twice round the block.",
    "Back at mine by ten.",
    "I slept late.",
    "We're staying up the hill.",
    "A cul de sac, then the trail.",
    "Past my flat.",
    "Coffee on the patio.",
    "Two balconies, both in shade.",
    "Boots off in my own room.",
    "In by the backdoor.",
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
    "Tired legs on the home stretch.",
    "The lake came into view around the corner.",
    "Our drive took two hours.",
    "The morning run was cold.",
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
    ["Out the front door before dawn.", "Out before dawn."],
    ["Fog. Out the door by six.", "Fog. Out by six."],
    ["Out the door a little after 9.", "Out a little after 9."],
    ["We got out the door by six.", "We got out by six."],
    ["Out the door past eight-thirty.", "Out past eight-thirty."],
    ["Out the door by 6:10 am.", "Out by 6:10 am."],
    ["Out the door at six in the morning.", "Out at six in the morning."],
    ["Out the door late in the morning.", "Out late in the morning."],
    ["I was out the door at 6:10.", "I was out at 6:10."],
    ["out the door\ncold air", "out\ncold air"],
    ["Set out at nine.", "Set out at nine."],
  ])("%j becomes %j", (before, after) => {
    expect(withoutDoors(before)).toBe(after);
    expect(homeHint(after)).toBeUndefined();
  });

  test.each([
    "Out the front door, locked it behind me.",
    "Out the door before the family woke.",
    "Out the door and down the steps.",
    "Figured out the door code.",
    "Figured out the door just before noon.",
    "Shut out the door behind me.",
    "Out the door-way.",
    "Out the door by the garden.",
    "Out the door just as the family woke.",
    "Out the door shortly after the baby woke.",
    "Out the door just after the kids left for school.",
    "Out the door at 14 Elm Street.",
    "Out the door at 14B Elm Street.",
    "My wife was out the door by six.",
    "The kids went out the door at eight.",
    "While the kids slept, out the door at six.",
    "14 Elm Street: out the door at six.",
    "The family woke; out the door at six.",
    "Half an hour door to door.",
    "Forty minutes door to door with the kids asleep.",
    "Out the door at 14, Elm Street.",
    "Out the door at 14 on Elm Street.",
    "Out the door at one Elm Street.",
    "Out the door at Twelve Oaks.",
    "Out the door past 5th Avenue.",
    "Out the door past 6.5 miles.",
    "Out the door after one last hug from the kids.",
    "Out the door before one of the kids woke.",
    "Out the door after Dawn left for school.",
    "Out the door at six while the kids slept.",
    "Out the door at 6 with the family asleep.",
    "Out the door before dawn, kids asleep.",
    "Out the door early in the morning with the kids asleep.",
    "Out the door soon.",
    "From my door to door of the cafe.",
    "Went door to door.",
    "Shut the door behind me.",
  ])("leaves %j as it is, for homeHint to catch", (text) => {
    expect(homeHint(withoutDoors(text))).toMatch(/door/);
  });
});

describe("withoutPlaces (#404)", () => {
  test("a place named after a door is not a hint", () => {
    const text = withoutPlaces("Clear over Door County.", ["Door County, Wisconsin"]);
    expect(homeHint(text)).toBeUndefined();
  });

  test("the hint beside the name is still found", () => {
    expect(homeHint(withoutPlaces("Door County, then home.", ["Door County"]))).toBe("home");
  });

  test.each(["Café House", "École House", "House Café", "Red House (North)"])(
    "a name with an accent or a bracket at its edge is removed: %s",
    (name) => {
      expect(homeHint(withoutPlaces(`Clear at ${name}, cold.`, [name]))).toBeUndefined();
    },
  );

  test("the same words in lower case, or inside others, are still found", () => {
    expect(homeHint(withoutPlaces("Round our new home.", ["New Home, Texas"]))).toBe("home");
    expect(withoutPlaces("Two New Homes.", ["New Home"])).toBe("Two New Homes.");
  });

  test("a one-word name is not removed", () => {
    expect(homeHint(withoutPlaces("Left home.", ["Home, Kansas"]))).toBe("home");
    expect(homeHint(withoutPlaces("Home by noon.", ["Home, Kansas"]))).toBe("home");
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
    movingSeconds: 1980,
    distanceKm: 2.5,
    pace: { avgKmh: 5, p50Kmh: 4, p95Kmh: 12 },
    elevation: { gainM: 35, lossM: 35, minM: 0, maxM: 35 },
    routeShape: "out-and-back",
    activityHint: "mixed",
  };
  const publishers = {
    post: (t: ReturnType<typeof text>, words?: string) => publishPost({ ...t, ...at, words }),
    postimg: (t: ReturnType<typeof text>, words?: string) =>
      publishPostWithImage({
        ...t,
        ...at,
        words,
        image: {
          bytes: new Uint8Array([1]).buffer,
          mimeType: "image/png",
          pathTemplate: "i/{slug}.{ext}",
        },
      }),
    track: (t: ReturnType<typeof text>, words?: string, post: Partial<TrackPostLink> = {}) =>
      publishTrackPost({
        ...t,
        metrics,
        endLat: at.lat,
        endLon: at.lon,
        endPlace: at.placeName,
        env,
        words: words === undefined ? [] : ["Fine so far", words],
        posts: [{ title: "Linked post", url: "https://x.test/a", ...post }],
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
      expect(JSON.parse(hints[0])).toMatchObject({ from: "text" });
      expect(hints[0]).not.toMatch(/door|left home|at nine/);
    });

    test("a hint only in the words sent hides them", async () => {
      await publishers[kind](text("body", false), "home at last");
      expect(committed).not.toMatch(/lat:|x\.test|home at last/);
      expect(lines.join()).toContain('"from":"words"');
    });

    test("a fault in the check hides them and still publishes", async () => {
      const broken = { trim: () => "" } as unknown as string;
      await publishers[kind](text("body", false), broken);
      expect(committed).toContain('place: "Lake Sabrina"');
      expect(committed).not.toMatch(/lat:|x\.test/);
    });
  });

  test.each([{ title: "Left home early" }, { caption: "home at last" }, { homeHint: true }])(
    "a linked post with %j hides them on the track post",
    async (post) => {
      await publishers.track(text("body", false), undefined, post);
      expect(committed).not.toMatch(/lat:|x\.test/);
    },
  );

  test("the result says whether the post hinted", async () => {
    expect((await publishers.post(text("body", true))).homeHint).toBe(true);
    expect((await publishers.postimg(text("body", true))).homeHint).toBe(true);
    expect(await publishers.post(text("body", false))).not.toHaveProperty("homeHint");
    expect(await publishers.postimg(text("body", false))).not.toHaveProperty("homeHint");
  });
});
