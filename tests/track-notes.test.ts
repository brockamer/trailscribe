import { beforeEach, describe, expect, test, vi } from "vitest";
import { makeTestEnv } from "./helpers/env.js";
import { putJSON } from "../src/adapters/storage/kv.js";
import {
  appendTrackNote,
  appendTrackPost,
  cleanEntryText,
  clearTrackNotes,
  readTrackNotes,
  selectSessionEntries,
} from "../src/core/track-notes.js";

const IMEI = "300052030374220";
const S = Date.parse("2026-12-02T15:00:00Z");
const n = (id: string, min: number, text: string) => ({ id, sentAt: S + min * 60_000, text });

let env: ReturnType<typeof makeTestEnv>;
beforeEach(() => {
  env = makeTestEnv();
});

async function fill(count: number) {
  for (let i = 1; i <= count; i++) await appendTrackNote(env, IMEI, S, n(`k${i}`, i, `t${i}`));
}

describe("track notes store (#300)", () => {
  test("appendTrackNote tolerates null entries in a stored record", async () => {
    await putJSON(env.TS_TRACKS, `track_notes:${IMEI}`, { notes: [null], posts: [null] });
    expect(await appendTrackNote(env, IMEI, S, n("k1", 1, "ok"))).toEqual({
      status: "stored",
      count: 1,
    });
  });

  test("appendTrackNote stores and counts", async () => {
    expect(await appendTrackNote(env, IMEI, S, n("k1", 1, "crossed the creek"))).toEqual({
      status: "stored",
      count: 1,
    });
    expect(await appendTrackNote(env, IMEI, S, n("k2", 2, "lunch"))).toEqual({
      status: "stored",
      count: 2,
    });
    expect((await readTrackNotes(env, IMEI)).notes.map((x) => x.text)).toEqual([
      "crossed the creek",
      "lunch",
    ]);
  });

  test("same id twice is a duplicate, stored once", async () => {
    await appendTrackNote(env, IMEI, S, n("k1", 1, "a"));
    expect(await appendTrackNote(env, IMEI, S, n("k1", 1, "a"))).toEqual({
      status: "duplicate",
      count: 1,
    });
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(1);
  });

  test("entries kept by a lower floor do not fill the new session or its count (#342)", async () => {
    await fill(24);
    // A new session opens 25 min after S; the floor keeps the earlier outing's 24.
    const S2 = S + 25 * 60_000;
    expect(
      await appendTrackNote(env, IMEI, S2, { id: "m1", sentAt: S2 + 60_000, text: "new" }, S),
    ).toEqual({ status: "stored", count: 1 });
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(25);
  });

  test("25th note is full and not stored", async () => {
    await fill(24);
    expect(await appendTrackNote(env, IMEI, S, n("k25", 25, "x"))).toEqual({ status: "full" });
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(24);
  });

  test("re-delivery of the 24th note is a duplicate, not full", async () => {
    await fill(24);
    expect(await appendTrackNote(env, IMEI, S, n("k24", 24, "x"))).toEqual({
      status: "duplicate",
      count: 24,
    });
  });

  test("stale entries from an earlier session are pruned and not counted", async () => {
    await putJSON(env.TS_TRACKS, `track_notes:${IMEI}`, {
      notes: [{ id: "old", sentAt: S - 60_000, text: "old" }],
      posts: [{ id: "oldp", sentAt: S - 1, title: "Old", url: "https://x.test/o" }],
    });
    expect(await appendTrackNote(env, IMEI, S, n("k1", 1, "new"))).toEqual({
      status: "stored",
      count: 1,
    });
    expect(await readTrackNotes(env, IMEI)).toEqual({
      notes: [{ id: "k1", sentAt: S + 60_000, text: "new" }],
      posts: [],
    });
  });

  test("note composed before Start is refused, not stored", async () => {
    expect(await appendTrackNote(env, IMEI, S, { id: "k0", sentAt: S - 1, text: "early" })).toEqual(
      { status: "before_session" },
    );
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });

  test("cleanEntryText collapses whitespace and cuts by code point", () => {
    expect(cleanEntryText("a\n- 99 min: forged\t b  ")).toBe("a - 99 min: forged b");
    expect(cleanEntryText("x".repeat(200))).toHaveLength(160);
    const cut = cleanEntryText("🏔".repeat(170));
    expect(Array.from(cut)).toHaveLength(160);
    expect(cut).toBe("🏔".repeat(160));
  });

  test("writes with a 24h TTL", async () => {
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await appendTrackNote(env, IMEI, S, n("k1", 1, "a"));
    expect(put.mock.calls[0][0]).toBe(`track_notes:${IMEI}`);
    expect(put.mock.calls[0][2]).toEqual({ expirationTtl: 86400 });
  });

  test("appendTrackPost: dedupe, silent cap at 24, before_session", async () => {
    const p = (id: string, min: number) => ({
      id,
      sentAt: S + min * 60_000,
      title: `T${id}`,
      url: `https://x.test/${id}`,
    });
    expect(await appendTrackPost(env, IMEI, S, p("p1", 1))).toBe("stored");
    expect(await appendTrackPost(env, IMEI, S, p("p1", 1))).toBe("duplicate");
    for (let i = 2; i <= 24; i++) await appendTrackPost(env, IMEI, S, p(`p${i}`, i));
    expect(await appendTrackPost(env, IMEI, S, p("p25", 25))).toBe("full");
    expect(await appendTrackPost(env, IMEI, S, { ...p("p0", 0), sentAt: S - 1 })).toBe(
      "before_session",
    );
    expect((await readTrackNotes(env, IMEI)).posts).toHaveLength(24);
  });

  test("appendTrackPost writes with a 24h TTL", async () => {
    const put = vi.spyOn(env.TS_TRACKS, "put");
    await appendTrackPost(env, IMEI, S, {
      id: "p1",
      sentAt: S + 1,
      title: "T",
      url: "https://x.test/1",
    });
    expect(put.mock.calls[0][2]).toEqual({ expirationTtl: 86400 });
  });

  test("malformed value reads as empty", async () => {
    await env.TS_TRACKS.put(`track_notes:${IMEI}`, "not json");
    expect(await readTrackNotes(env, IMEI)).toEqual({ notes: [], posts: [] });
    await env.TS_TRACKS.put(`track_notes:${IMEI}`, JSON.stringify({ notes: "x" }));
    expect(await readTrackNotes(env, IMEI)).toEqual({ notes: [], posts: [] });
  });

  test("selectSessionEntries: bounds inclusive, outside excluded, sorted, send times kept", () => {
    const C = S + 60 * 60_000;
    const out = selectSessionEntries(
      {
        notes: [
          { id: "c", sentAt: C, text: "at close" },
          { id: "a", sentAt: S, text: "at start" },
          { id: "b", sentAt: S + 89_999, text: "one" },
          { id: "d", sentAt: S + 90_000, text: "two" },
          { id: "x", sentAt: C + 1, text: "after" },
          { id: "y", sentAt: S - 1, text: "before" },
        ],
        posts: [
          { id: "p", sentAt: S + 5 * 60_000, title: "Sabrina Sunset", url: "https://x.test/a" },
        ],
      },
      S,
      C,
    );
    expect(out.notes).toEqual([
      { sentAt: S, text: "at start" },
      { sentAt: S + 89_999, text: "one" },
      { sentAt: S + 90_000, text: "two" },
      { sentAt: C, text: "at close" },
    ]);
    expect(out.posts).toEqual([
      { title: "Sabrina Sunset", url: "https://x.test/a", sentAt: S + 5 * 60_000 },
    ]);
  });

  test("selectSessionEntries caps each list at 24", () => {
    const many = {
      notes: Array.from({ length: 30 }, (_, i) => ({
        id: `n${i}`,
        sentAt: S + i * 1000,
        text: "x",
      })),
      posts: Array.from({ length: 30 }, (_, i) => ({
        id: `p${i}`,
        sentAt: S + i * 1000,
        title: "t",
        url: "https://x.test/a",
      })),
    };
    const out = selectSessionEntries(many, S, S + 3_600_000);
    expect(out.notes).toHaveLength(24);
    expect(out.posts).toHaveLength(24);
  });

  test("selectSessionEntries drops entries whose text, title or url is not a string", () => {
    const bad = {
      notes: [
        { id: "a", sentAt: S + 60_000 },
        { id: "b", sentAt: S + 120_000, text: "ok" },
      ],
      posts: [
        { id: "p1", sentAt: S + 60_000, url: "https://x.test/a" },
        { id: "p2", sentAt: S + 60_000, title: "no url" },
        { id: "p3", sentAt: S + 60_000, title: "ok", url: "https://x.test/c" },
      ],
    } as unknown as Parameters<typeof selectSessionEntries>[0];
    const out = selectSessionEntries(bad, S, S + 3_600_000);
    expect(out.notes).toEqual([{ sentAt: S + 120_000, text: "ok" }]);
    expect(out.posts).toEqual([{ title: "ok", url: "https://x.test/c", sentAt: S + 60_000 }]);
  });

  test("selectSessionEntries skips null and non-object entries without throwing", () => {
    const bad = {
      notes: [null, 5, "x", { id: "b", sentAt: S + 60_000, text: "ok" }],
      posts: [null, "x", { id: "p", sentAt: S + 60_000, title: "ok", url: "https://x.test/c" }],
    } as unknown as Parameters<typeof selectSessionEntries>[0];
    const out = selectSessionEntries(bad, S, S + 3_600_000);
    expect(out.notes).toEqual([{ sentAt: S + 60_000, text: "ok" }]);
    expect(out.posts).toHaveLength(1);
  });

  test("selectSessionEntries skips a post with a blank title", () => {
    const rec = {
      notes: [],
      posts: [
        { id: "p1", sentAt: S + 60_000, title: "   ", url: "https://x.test/a" },
        { id: "p2", sentAt: S + 60_000, title: "", url: "https://x.test/b" },
      ],
    };
    expect(selectSessionEntries(rec, S, S + 3_600_000).posts).toEqual([]);
  });

  test.each([
    "http://x.test/a",
    "javascript:alert(1)",
    "https://x.test/a)b",
    "https://x.test/a b",
    "https://x.test/(a",
  ])("selectSessionEntries skips a post with url %s", (url) => {
    const rec = { notes: [], posts: [{ id: "p", sentAt: S + 60_000, title: "T", url }] };
    expect(selectSessionEntries(rec, S, S + 3_600_000).posts).toEqual([]);
  });

  test("appendTrackPost cleans a caption and drops a blank one (#393)", async () => {
    const post = { sentAt: S + 1000, title: "T", url: "https://x.test/a" };
    await appendTrackPost(env, IMEI, S, { ...post, id: "c1", caption: "  made-up\n gate " });
    await appendTrackPost(env, IMEI, S, { ...post, id: "c2", caption: "   " });
    const { posts } = await readTrackNotes(env, IMEI);
    expect(posts[0].caption).toBe("made-up gate");
    expect(posts[1]).not.toHaveProperty("caption");
  });

  test("selectSessionEntries keeps the post when its caption is unusable (#393)", () => {
    const post = { sentAt: S + 1000, title: "T", url: "https://x.test/a" };
    const rec = {
      notes: [],
      posts: [7, null, "", "  ", { a: 1 }].map((caption, i) => ({ ...post, id: `p${i}`, caption })),
    } as unknown as Parameters<typeof selectSessionEntries>[0];
    const out = selectSessionEntries(rec, S, S + 3_600_000);
    expect(out.posts).toHaveLength(5);
    for (const p of out.posts) expect(p).not.toHaveProperty("caption");
  });

  test("clearTrackNotes deletes the key", async () => {
    await appendTrackNote(env, IMEI, S, n("k1", 1, "a"));
    await clearTrackNotes(env, IMEI);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });
});
