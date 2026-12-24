import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { finishPostImg, startPostImg } from "../src/core/commands/postimg.js";
import { readJob, writeJob, type PostImgJob } from "../src/core/jobs.js";
import { monthlyTotals } from "../src/core/ledger.js";
import { readTrackNotes } from "../src/core/track-notes.js";
import { markSessionStopped, recordSessionStart } from "../src/core/tracking.js";
import { makeTestEnv } from "./helpers/env.js";
import type { Env } from "../src/env.js";

const LAT = 37.1682;
const LON = -118.5891;
const KEY = "idem-key-1";
const T = 1700000000000;
const ORIGIN = "https://w.test";
const originalFetch = globalThis.fetch;

let env: Env;
let calls: Array<{ url: string; init?: RequestInit }>;

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}
const NARRATIVE = {
  id: "c",
  choices: [
    {
      message: {
        role: "assistant",
        content: JSON.stringify({
          title: "Sabrina Sunset",
          haiku: "a\nb\nc",
          body: "Light fading.",
        }),
      },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
};

/** Route fetches; `replicateCreate` and `download` let a test choose failures. */
function routeFetch(
  opts: { replicateCreate?: () => Response; download?: () => Response; weather?: unknown } = {},
) {
  calls = [];
  globalThis.fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    calls.push({ url: u, init });
    if (u.includes("nominatim"))
      return json({ address: { locality: "Lake Sabrina", state: "Washington" } });
    if (u.includes("api.open-meteo.com"))
      return json(opts.weather ?? { current: { temperature_2m: 42, weather_code: 0 } });
    if (u.includes("/chat/completions")) return json(NARRATIVE);
    if (u.includes("api.replicate.com") && u.endsWith("/predictions")) {
      return opts.replicateCreate
        ? opts.replicateCreate()
        : json({ id: "pred-1", status: "starting" }, 201);
    }
    if (u.includes("replicate.delivery")) {
      return opts.download
        ? opts.download()
        : new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "image/webp" },
          });
    }
    if (u.includes("api.github.com/repos/") && u.includes("?ref="))
      return new Response("nf", { status: 404 });
    if (u.includes("api.github.com/repos/")) {
      return json({
        content: { sha: "s", path: "_posts/x.md", html_url: "x" },
        commit: { sha: "c" },
      });
    }
    if (u.includes("api.github.com/graphql")) {
      const q = (JSON.parse((init?.body as string) ?? "{}") as { query: string }).query;
      if (q.includes("createCommitOnBranch")) {
        return json({
          data: { createCommitOnBranch: { commit: { oid: "o", url: "https://github.com/x" } } },
        });
      }
      return json({ data: { repository: { ref: { target: { oid: "head" } } } } });
    }
    throw new Error(`unmatched fetch: ${u}`);
  }) as unknown as typeof fetch;
}

const ctx = (over: Partial<Parameters<typeof startPostImg>[1]> = {}) => ({
  env,
  imei: "123456789012345",
  lat: LAT,
  lon: LON,
  idemKey: KEY,
  timeStamp: 1700000000000,
  origin: ORIGIN,
  ...over,
});
const createCalls = () => calls.filter((c) => c.url.includes("api.replicate.com"));
const commits = () =>
  calls.filter(
    (c) => c.url.includes("graphql") && String(c.init?.body).includes("createCommitOnBranch"),
  );
const contentsPuts = () =>
  calls.filter((c) => c.url.includes("api.github.com/repos/") && c.init?.method === "PUT");

const JOB: PostImgJob = {
  kind: "postimg",
  imei: "123456789012345",
  createdAt: 1,
  predictionId: "pred-1",
  caption: "sunset",
  narrative: { title: "Sabrina Sunset", haiku: "a\nb\nc", body: "Light fading." },
  lat: LAT,
  lon: LON,
  placeName: "Lake Sabrina, Washington",
  weather: "42°F",
};

beforeEach(() => {
  env = makeTestEnv();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("startPostImg (#268)", () => {
  test("creates the prediction with the webhook, writes the job, defers, and publishes nothing", async () => {
    routeFetch();
    const r = await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect(r).toEqual({ deferred: true });

    const body = JSON.parse(createCalls()[0].init!.body as string);
    expect(body.webhook).toBe(`${ORIGIN}/replicate/callback?key=${KEY}`);
    expect(body.webhook_events_filter).toEqual(["completed"]);
    expect((createCalls()[0].init!.headers as Record<string, string>).Prefer).toBeUndefined();

    const job = await readJob(env, KEY);
    expect(job).toMatchObject({
      kind: "postimg",
      predictionId: "pred-1",
      imei: "123456789012345",
      caption: "sunset",
    });
    expect(job?.narrative.title).toBe("Sabrina Sunset");
    expect(commits()).toHaveLength(0);
    expect(contentsPuts()).toHaveLength(0);
    expect((await monthlyTotals(env)).by_command["postimg"].requests).toBe(1);
  });

  test("a failed create publishes text-only now with the fallback reply, and writes no job", async () => {
    routeFetch({ replicateCreate: () => new Response("upstream", { status: 502 }) });
    const r = await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect(r).toMatchObject({ body: "Posted: Sabrina Sunset (no image — retry !postimg)" });
    expect(contentsPuts()).toHaveLength(1);
    expect(await readJob(env, KEY)).toBeUndefined();
  });

  test("a failed job write publishes text-only now with the fallback reply", async () => {
    routeFetch();
    const realPut = env.TS_IDEMPOTENCY.put;
    vi.spyOn(env.TS_IDEMPOTENCY, "put").mockImplementation(async function (
      this: KVNamespace,
      key: string,
      value: string,
      opts?: KVNamespacePutOptions,
    ) {
      if (key.startsWith("job:")) throw new Error("KV 429");
      return realPut.call(this, key, value, opts);
    } as KVNamespace["put"]);
    const r = await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect(r).toMatchObject({ body: "Posted: Sabrina Sunset (no image — retry !postimg)" });
    expect(contentsPuts()).toHaveLength(1);
  });

  test("no origin falls back to text-only rather than creating an unreachable webhook", async () => {
    routeFetch();
    const r = await startPostImg(
      { type: "postimg", caption: "sunset" },
      ctx({ origin: undefined }),
    );
    expect(r).toMatchObject({ body: "Posted: Sabrina Sunset (no image — retry !postimg)" });
    expect(createCalls()).toHaveLength(0);
  });

  test("no GPS fix and no caption still refuses before any spend", async () => {
    routeFetch();
    const r = await startPostImg({ type: "postimg" }, ctx({ lat: undefined, lon: undefined }));
    expect(r).toEqual({ body: "Need GPS fix or a caption — try again outdoors." });
    expect(calls).toHaveLength(0);
  });
});

describe("finishPostImg (#268)", () => {
  beforeEach(async () => {
    await writeJob(env, KEY, JOB);
  });

  test("succeeded: one atomic commit with the image, image ledger, success body", async () => {
    routeFetch();
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: JOB,
      prediction: {
        id: "pred-1",
        status: "succeeded",
        output: "https://replicate.delivery/a.webp",
      },
    });
    expect(r.body).toBe("Posted: Sabrina Sunset");
    expect(r.journalUrl).toMatch(/^https:\/\/brockamer\.github\.io\/trailscribe-journal\//);
    expect(commits()).toHaveLength(1);
    expect((await monthlyTotals(env)).image_requests).toBe(1);
  });

  test("the job keeps the weather call's UTC offset for the callback (#345)", async () => {
    routeFetch({
      weather: { current: { temperature_2m: 42, weather_code: 0 }, utc_offset_seconds: -25200 },
    });
    await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect((await readJob(env, KEY))?.utcOffsetSeconds).toBe(-25200);
  });

  test("a failed picture's text post is dated by the job's local day too (#345)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-03T02:24:30Z")); // 19:24 PDT on 2 May
    try {
      routeFetch();
      const r = await finishPostImg({
        env,
        idemKey: KEY,
        job: { ...JOB, utcOffsetSeconds: -25200 },
        prediction: { id: "pred-1", status: "failed", error: "x" },
      });
      expect(r.journalUrl).toContain("/2026/05/02/");
    } finally {
      vi.useRealTimers();
    }
  });

  test("the callback dates the commit by the job's local day (#345)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-03T02:24:30Z")); // 19:24 PDT on 2 May
    try {
      routeFetch();
      await finishPostImg({
        env,
        idemKey: KEY,
        job: { ...JOB, utcOffsetSeconds: -25200 },
        prediction: {
          id: "pred-1",
          status: "succeeded",
          output: "https://replicate.delivery/a.webp",
        },
      });
    } finally {
      vi.useRealTimers();
    }
    const body = String(commits()[0].init?.body);
    expect(body).toContain("_posts/2026-05-02-");
    expect(body).toContain("assets/images/2026-05-02-");
    expect(body).not.toContain("2026-05-03-");
  });

  test("Review Focus 3: failed, canceled and aborted each give text-only and the fallback body", async () => {
    for (const status of ["failed", "canceled", "aborted"]) {
      env = makeTestEnv();
      routeFetch();
      const r = await finishPostImg({
        env,
        idemKey: KEY,
        job: JOB,
        prediction: { id: "pred-1", status, error: "x" },
      });
      expect(r.body).toBe("Posted: Sabrina Sunset (no image — retry !postimg)");
      expect(contentsPuts()).toHaveLength(1);
      expect(commits()).toHaveLength(0);
    }
  });

  test("a failed download gives text-only and the fallback body", async () => {
    routeFetch({ download: () => new Response("gone", { status: 404 }) });
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: JOB,
      prediction: {
        id: "pred-1",
        status: "succeeded",
        output: "https://replicate.delivery/a.webp",
      },
    });
    expect(r.body).toBe("Posted: Sabrina Sunset (no image — retry !postimg)");
  });

  test("image_gen_failed carries the idempotency key on the render and download stages (#319)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const lines = () =>
      errSpy.mock.calls
        .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
        .filter((e) => e.event === "image_gen_failed");
    routeFetch();
    await finishPostImg({
      env,
      idemKey: KEY,
      job: JOB,
      prediction: { id: "pred-1", status: "failed", error: "x" },
    });
    env = makeTestEnv();
    routeFetch({ download: () => new Response("gone", { status: 404 }) });
    await finishPostImg({
      env,
      idemKey: KEY,
      job: JOB,
      prediction: {
        id: "pred-1",
        status: "succeeded",
        output: "https://replicate.delivery/a.webp",
      },
    });
    expect(lines().map((e) => [e.stage, e.key])).toEqual([
      ["render", KEY],
      ["download", KEY],
    ]);
  });

  test("running twice commits once and records the image once (checkpoints)", async () => {
    routeFetch();
    const p = { id: "pred-1", status: "succeeded", output: "https://replicate.delivery/a.webp" };
    await finishPostImg({ env, idemKey: KEY, job: JOB, prediction: p });
    await finishPostImg({ env, idemKey: KEY, job: JOB, prediction: p });
    expect(commits()).toHaveLength(1);
    expect((await monthlyTotals(env)).image_requests).toBe(1);
  });
});

describe("#300 !postimg records the post in the open track", () => {
  const SUCCEEDED = {
    id: "pred-1",
    status: "succeeded",
    output: "https://replicate.delivery/a.webp",
  };
  const IMEI = "123456789012345";

  test("startPostImg writes sentAt = ctx.timeStamp on the job", async () => {
    routeFetch();
    await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect((await readJob(env, KEY))?.sentAt).toBe(T);
  });

  test("finish with an open session records the post with job.sentAt", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    routeFetch();
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: { ...JOB, sentAt: T },
      prediction: SUCCEEDED,
    });
    expect((await readTrackNotes(env, JOB.imei)).posts).toEqual([
      { id: KEY, sentAt: T, title: "Sabrina Sunset", url: r.journalUrl, caption: "sunset" },
    ]);
  });

  test("legacy job without sentAt falls back to createdAt", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    routeFetch();
    await finishPostImg({
      env,
      idemKey: KEY,
      job: { ...JOB, createdAt: T },
      prediction: SUCCEEDED,
    });
    expect((await readTrackNotes(env, JOB.imei)).posts[0].sentAt).toBe(T);
  });

  test("text-only fallback in finish records the post", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    routeFetch();
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: { ...JOB, sentAt: T },
      prediction: { id: "pred-1", status: "failed", error: "x" },
    });
    expect((await readTrackNotes(env, JOB.imei)).posts).toEqual([
      { id: KEY, sentAt: T, title: "Sabrina Sunset", url: r.journalUrl, caption: "sunset" },
    ]);
  });

  test("legacy job without sentAt: finish text-only falls back to createdAt", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    routeFetch();
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: { ...JOB, createdAt: T },
      prediction: { id: "pred-1", status: "failed", error: "x" },
    });
    expect((await readTrackNotes(env, JOB.imei)).posts).toEqual([
      { id: KEY, sentAt: T, title: "Sabrina Sunset", url: r.journalUrl, caption: "sunset" },
    ]);
  });

  test("start-half text-only fallback records with ctx.timeStamp", async () => {
    await recordSessionStart(env, IMEI, T - 600_000);
    routeFetch({ replicateCreate: () => json({ detail: "boom" }, 500) });
    await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect((await readTrackNotes(env, IMEI)).posts[0]).toMatchObject({ id: KEY, sentAt: T });
  });

  test.each([SUCCEEDED, { id: "pred-1", status: "failed", error: "x" }])(
    "a caption that says home hides the pin and marks the stored post (#404): $status",
    async (prediction) => {
      await recordSessionStart(env, JOB.imei, T - 600_000);
      routeFetch();
      const job = { ...JOB, caption: "home at last", sentAt: T };
      await finishPostImg({ env, idemKey: KEY, job, prediction });
      const sent = JSON.parse(String([...commits(), ...contentsPuts()][0].init?.body)) as {
        content?: string;
        variables?: { input: { fileChanges: { additions: { contents: string }[] } } };
      };
      const page = sent.content ?? sent.variables?.input.fileChanges.additions[0].contents ?? "";
      expect(atob(page)).toContain("title:");
      expect(atob(page)).not.toContain("lat:");
      expect((await readTrackNotes(env, IMEI)).posts[0].homeHint).toBe(true);
    },
  );

  test("postimg finishing after Stop stamp is not linked", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    await markSessionStopped(env, JOB.imei, { startedAt: T - 600_000 }, T + 60_000);
    routeFetch();
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: { ...JOB, sentAt: T },
      prediction: SUCCEEDED,
    });
    expect(r.body).toBe("Posted: Sabrina Sunset");
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });

  test("finishPostImg twice stores one post", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    routeFetch();
    const args = { env, idemKey: KEY, job: { ...JOB, sentAt: T }, prediction: SUCCEEDED };
    await finishPostImg(args);
    await finishPostImg(args);
    expect((await readTrackNotes(env, JOB.imei)).posts).toHaveLength(1);
  });

  test("append failure never blocks the finish", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    const realPut = env.TS_TRACKS.put.bind(env.TS_TRACKS);
    vi.spyOn(env.TS_TRACKS, "put").mockImplementation(async (k, ...rest) => {
      if (String(k).startsWith("track_notes:")) throw new Error("kv down");
      return realPut(k, ...(rest as [never]));
    });
    routeFetch();
    const r = await finishPostImg({
      env,
      idemKey: KEY,
      job: { ...JOB, sentAt: T },
      prediction: SUCCEEDED,
    });
    expect(r.body).toBe("Posted: Sabrina Sunset");
    const events = vi
      .mocked(console.error)
      .mock.calls.map((c) => (JSON.parse(String(c[0])) as { event: string }).event);
    expect(events).toContain("track_post_record_failed");
  });
});
