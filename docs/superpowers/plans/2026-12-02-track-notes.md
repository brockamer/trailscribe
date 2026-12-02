# Track Notes Implementation Plan (#300)

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to run this plan one task at a time. Steps use checkbox (`- [ ]`) syntax. Implementer subagents make no git writes. The controller commits each task after its review. Full checks (`pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`) run only at the end, when the controller schedules them. Each task runs its own test files and runs `pnpm format <explicit paths>` on the files it touched. A bare `pnpm format` formats staged files only, and implementers stage nothing, so it would do nothing.

**Goal:** During an open tracking session the operator can send public `!note <text>` notes. Notes, plus the titles of `!post`/`!postimg` posts published during the session, feed the Stop Track narrative, and the track post links to those posts. A session with no notes and no posts publishes exactly what it publishes today.

**Architecture:**

- **New storage module `src/core/track-notes.ts`.** It holds the `track_notes:<imei>` key in `TS_TRACKS`: append-by-id, prune, caps, window selection and clear. Every function takes `startedAt` as a parameter, and the module imports nothing from `tracking.ts`.
- **Session helpers in `src/core/tracking.ts`.** It gains `readOpenSessionStart`, `markSessionStopped` (decision Q6-A, confirmed) and `recordPostForOpenTrack`, a best-effort hook that never throws, and it imports from `track-notes.ts`.
- **Callers.** The new `src/core/commands/note.ts` and the post hooks in `post.ts` and `postimg.ts` call into `tracking.ts`.
- **Narrative and publish.** `narrative.ts` gains a `SYSTEM_PROMPT_TRACK_WITH_NOTES` variant, used only when the input has at least one note or post title. `github-pages.ts` renders the link section, suppressed for stationary sessions.
- **Import direction, one way only:** `track-notes.ts` ← `tracking.ts` ← `commands/*`. `narrative.ts` and `github-pages.ts` import only types from `track-notes.ts`.

**Tech Stack:** Cloudflare Workers (TypeScript strict, ESM), Hono, Cloudflare KV, Vitest with the in-memory KV in `tests/helpers/env.ts` (`makeTestEnv`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-02-track-notes-design.md` (decisions 1–9; read it first). Issue #300.

## Global Constraints

- **KV key:** `track_notes:<imei>` in `TS_TRACKS`.
  - Value: `{ notes: [{ id, sentAt, text }], posts: [{ id, sentAt, title, url }] }`.
  - `expirationTtl: 86400`, refreshed on every write.
- **Caps:**
  - `TRACK_NOTES_MAX = 12`. The 13th note is refused and not stored.
  - `TRACK_POSTS_MAX = 12`. Later posts are silently not stored.
  - Note text is cut to `TRACK_NOTE_TEXT_MAX = 160` code points when stored.
- **Ids and timestamps:**
  - `id` is the event idempotency key (`ctx.idemKey` / `idemKey`).
  - `sentAt` is the device `timeStamp` (`ctx.timeStamp ?? Date.now()`).
  - For `!postimg`, `sentAt` is the original event's timestamp, carried as `PostImgJob.sentAt`. When the job lacks it, fall back to `job.createdAt`.
- **Pruning:** every append first drops note and post entries with `sentAt < startedAt`, where `startedAt` is the current session's. Idempotency by `id` is checked **before** the cap check.
- **Session open (Q6-A, confirmed):** a `track_start:<imei>` record exists and has no `stoppedAt`.
  - `handleStopTrack` stamps `{ startedAt, stoppedAt: closedAt }` with `expirationTtl: 86400` immediately after `readSessionStart` returns a record. That is before `readTrackInterval` and before any branch that can return or throw.
  - The stamp is written only when `stoppedAt === undefined`. It is best-effort (warn, never blocks).
  - `handleStopTrack` never branches on `stoppedAt`.
  - A new mc=10 Start overwrites the record via the unchanged `recordSessionStart`.
- **Window at Stop:** an entry is used when `startedAt <= sentAt <= closedAt` (both bounds inclusive).
  - `startedAt` comes from `track_start`, not `metrics.startedAt`. `closedAt` is `event.timeStamp`.
  - Entries are sorted by `sentAt`.
  - `minutesIn = Math.round((sentAt - startedAt) / 60000)`.
- **Replies (exact text):**
  - `Noted for the track post (N).`
  - `No open track; note not saved. Use !drop for a private note.`
  - `Track note limit reached (12); note not saved.`
  - Usage hint: `!note needs text. Example: !note crossed the creek at the second bridge`
- **Ledger:** every handled `!note` writes a zero-token entry, `recordTransaction({ command: "note", usage: { prompt_tokens: 0, completion_tokens: 0 }, env })`. It is best-effort and logs `note_ledger_write_failed` (warn) on failure. `!note` is not added to `AI_COMMANDS`, and `!help` is unchanged.
- **Prompt format (exact):**
  - Notes block: heading `Notes the operator sent during the session:`, then lines `- <M> min: <text>`.
  - Posts block: heading `Posts published during the session:`, then lines `- <title>`.
  - Both blocks are appended after every existing line, notes first, and each is omitted when empty.
- **Link section (exact):** `\n\n## Posts from this outing\n\n- [<title>](<url>)` per post, appended after the body.
  - In titles, `\` → `\\`, `[` → `\[`, `]` → `\]`. Backslash is escaped first.
  - No posts means no section.
  - **A stationary session (`isStationary(metrics)`) never gets the section.** No setting overrides this (PRD §8 D11). Post titles still reach the narrative.
- **No change without notes:** with no notes and no post titles (undefined or empty arrays), the track system prompt and user prompt are byte-identical to today.
- **Failures:** storage failures on the `!post`, `!postimg` and Stop paths log a warn and never block. A `!note` whose session read or append throws takes the normal orchestrator error path (`Error: <msg>`).
- **Log events (exact names):**
  - `track_session_stop_stamp_failed` (warn)
  - `track_outing` (info: `noteCount`, `postCount`)
  - `track_notes_read_failed` (warn)
  - `track_notes_clear_failed` (warn)
  - `track_post_record_failed` (warn)
  - `note_ledger_write_failed` (warn)
- **Scope:** no new env vars, bindings, services or dependencies. `TS_TRACKS` is unchanged.
- **Docs:** PRD decision number is **D15**. D13 is reserved by another branch, and the gap is intentional.

## Review Focus (five input classes most likely to bite)

1. **Garmin re-delivery, including at the cap.**
   - A re-delivered 12th note must reply `Noted for the track post (12).`, not the limit refusal.
   - A replayed `!post`/`!postimg` (the publish checkpoint returns the cached result, so the hook runs again) stores one entry.
   - Pinned by: Task 1 "re-delivery of the 12th note is a duplicate, not full"; Task 2 "replay of the same !post stores one post" and "finishPostImg twice stores one post".
2. **Timestamps at or outside the session bounds.**
   - A note written before Start but delivered after it (`sentAt < startedAt`) would be pruned by its own append, yet told "Noted". The plan refuses it with the no-open-track reply; see Open questions.
   - Entries exactly on `startedAt`/`closedAt` are included; entries after `closedAt` are excluded.
   - Pinned by: Task 1 "note composed before Start is refused, not stored"; Task 1 "selectSessionEntries: bounds inclusive, outside excluded, sorted"; Task 3 "Stop feeds only in-window entries".
3. **A Stop has run but the record was not cleared (Q6-A).**
   - Cases: a no-pings, too-brief or failed Stop followed by `!note`; a `!postimg` finishing after the stamp; a re-delivered Stop after a fetch failure; a fresh Start after a stamp.
   - Pinned by: Task 1 "no-pings Stop then !note → No open track", "re-delivered Stop after fetch failure uses original startedAt", "fresh Start reopens"; Task 2 "postimg finishing after Stop stamp is not linked".
4. **Hostile text.**
   - Newlines in a note or title could forge prompt lines.
   - Text over 160 characters or with astral (surrogate-pair) characters.
   - Titles containing `[`, `]` or `\` in the markdown link list.
   - A stationary session with stored posts.
   - Pinned by: Task 1 "cleanEntryText collapses whitespace and cuts by code point"; Task 3 "link titles escape \ [ ]" and "stationary session never gets the link section".
5. **Legacy, missing or failing data.**
   - `ctx.timeStamp` undefined.
   - A `PostImgJob` without `sentAt`, plus the start-half text-only path that has no job record.
   - A malformed `track_notes` value.
   - KV failures on the stamp, read, append and clear: Stop still publishes and replies once, and `!post` still replies.
   - Pinned by: Task 1 "timeStamp undefined falls back to Date.now()", "malformed value reads as empty"; Task 2 "legacy job falls back to createdAt", "start-half text-only fallback records with ctx.timeStamp", "append failure never blocks"; Task 3 "store read failure → empty outing, byte-identical prompt input", "clear failure after success reply does not resend".

## Open questions (resolved by the controller 2026-12-02: A and B as planned; C stays out of scope, #259)

- **A. `!note` whose device `timeStamp` predates the current `startedAt`.** Planned: `appendTrackNote` returns `{ status: "before_session" }` and the handler replies `No open track; note not saved. Use !drop for a private note.`. The spec says only that such notes count toward neither N nor the limit; it does not say what to reply. The alternative is to answer "Noted" for a note that can never reach the post, which breaks decision 1's "every Noted note feeds the post".
- **B. Ledger on refusal branches.** Planned: every handled `!note` writes the zero-token ledger entry, including the refusals. This matches `!ping`/`!drop` (one request, one entry).
- **C. Out of scope (#259 class).** A re-delivered old Stop that arrives after a new Start would stamp the new session. This behaviour exists today (the old Stop would already use the new `startedAt`). It is not addressed here.

---

## Task 1: Store module, Q6-A stamp, and the `!note` command

**Files:**

- Create: `src/core/track-notes.ts`, `src/core/commands/note.ts`, `tests/track-notes.test.ts`, `tests/note-command.test.ts`
- Modify: `src/core/tracking.ts`, `src/core/types.ts`, `src/core/grammar.ts`, `src/core/orchestrator.ts`, `tests/grammar.test.ts`, `tests/tracking.test.ts`

**Interfaces**

Consumes:

- `getJSON`/`putJSON` (`src/adapters/storage/kv.ts`)
- `recordTransaction` (`src/core/ledger.ts`)
- `log`
- `OrchestratorContext` (where `timeStamp?: number` is optional)
- `CommandResult`

Produces, in `src/core/track-notes.ts` (JSDoc on every export):

```ts
export const TRACK_NOTES_TTL_SECONDS = 86_400;
export const TRACK_NOTES_MAX = 12;
export const TRACK_POSTS_MAX = 12;
export const TRACK_NOTE_TEXT_MAX = 160;
export interface TrackNoteEntry {
  id: string;
  sentAt: number;
  text: string;
}
export interface TrackPostEntry {
  id: string;
  sentAt: number;
  title: string;
  url: string;
}
export interface TrackNotesRecord {
  notes: TrackNoteEntry[];
  posts: TrackPostEntry[];
}
export type AppendNoteResult =
  | { status: "stored"; count: number }
  | { status: "duplicate"; count: number }
  | { status: "full" }
  | { status: "before_session" };
export type AppendPostStatus = "stored" | "duplicate" | "full" | "before_session";
export interface TrackPromptNote {
  minutesIn: number;
  text: string;
}
export interface TrackPostLink {
  title: string;
  url: string;
}
export interface TrackOuting {
  notes: TrackPromptNote[];
  posts: TrackPostLink[];
}
/** Collapse every whitespace run to one space, trim, cut to `max` code points (Array.from). */
export function cleanEntryText(text: string, max?: number): string; // default TRACK_NOTE_TEXT_MAX
/** `{notes:[],posts:[]}` when absent, unparseable, or arrays missing. KV get errors propagate. */
export async function readTrackNotes(env: Env, imei: string): Promise<TrackNotesRecord>;
export async function appendTrackNote(
  env: Env,
  imei: string,
  startedAt: number,
  note: TrackNoteEntry,
): Promise<AppendNoteResult>;
export async function appendTrackPost(
  env: Env,
  imei: string,
  startedAt: number,
  post: TrackPostEntry,
): Promise<AppendPostStatus>;
/** Pure. Inclusive window, sorted by sentAt, each list capped at 12. */
export function selectSessionEntries(
  record: TrackNotesRecord,
  startedAt: number,
  closedAt: number,
): TrackOuting;
export async function clearTrackNotes(env: Env, imei: string): Promise<void>;
```

Order of operations in `appendTrackNote`:

1. Read the record and prune entries with `sentAt < startedAt`.
2. If `note.sentAt < startedAt`, return `before_session` (no write).
3. If the id already exists, return `duplicate` with the current count.
4. If there are already 12 notes, return `full` (no write).
5. Otherwise push `{ ...note, text: cleanEntryText(note.text) }`, write with the TTL, and return `stored` with the new count.

`appendTrackPost` runs the same steps, cleaning the title with `cleanEntryText(title)`. `readTrackNotes` reads the raw string with `env.TS_TRACKS.get(key)` and parses it inside a try/catch.

Produces, in `src/core/tracking.ts`:

```ts
export interface TrackStartRecord {
  startedAt: number;
  stoppedAt?: number;
} // was private, now exported + optional stoppedAt
/** startedAt when a track_start record exists and is not stamped stopped; else null. */
export async function readOpenSessionStart(env: Env, imei: string): Promise<number | null>;
/** Q6-A: write {startedAt, stoppedAt} with the 24h TTL; no-op when record.stoppedAt is already set. Throws on KV failure. */
export async function markSessionStopped(
  env: Env,
  imei: string,
  record: TrackStartRecord,
  stoppedAt: number,
): Promise<void>;
```

Also produced:

- `src/core/types.ts`: `ParsedCommand` gains `| { type: "note"; text: string }`.
- `src/core/commands/note.ts`: `export async function handleNote(cmd: Extract<ParsedCommand, { type: "note" }>, ctx: OrchestratorContext): Promise<CommandResult>`.
- `src/core/orchestrator.ts`: `case "note": return handleNote(command, ctx);`.

**Steps**

- [ ] **1.1 Store tests (`tests/track-notes.test.ts`).** Use `makeTestEnv()`, `IMEI = "300052030374220"`, `S = Date.parse("2026-12-02T15:00:00Z")`, and `n = (id, min, text) => ({ id, sentAt: S + min * 60_000, text })`.
  ```ts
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
  test("13th note is full and not stored", async () => {
    /* 12 stored k1..k12 */
    expect(await appendTrackNote(env, IMEI, S, n("k13", 13, "x"))).toEqual({ status: "full" });
    expect((await readTrackNotes(env, IMEI)).notes).toHaveLength(12);
  });
  test("re-delivery of the 12th note is a duplicate, not full", async () => {
    /* 12 stored */
    expect(await appendTrackNote(env, IMEI, S, n("k12", 12, "x"))).toEqual({
      status: "duplicate",
      count: 12,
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
  test("appendTrackPost: dedupe, silent cap at 12, before_session", async () => {
    const p = (id: string, min: number) => ({
      id,
      sentAt: S + min * 60_000,
      title: `T${id}`,
      url: `https://x.test/${id}`,
    });
    expect(await appendTrackPost(env, IMEI, S, p("p1", 1))).toBe("stored");
    expect(await appendTrackPost(env, IMEI, S, p("p1", 1))).toBe("duplicate");
    for (let i = 2; i <= 12; i++) await appendTrackPost(env, IMEI, S, p(`p${i}`, i));
    expect(await appendTrackPost(env, IMEI, S, p("p13", 13))).toBe("full");
    expect(await appendTrackPost(env, IMEI, S, { ...p("p0", 0), sentAt: S - 1 })).toBe(
      "before_session",
    );
    expect((await readTrackNotes(env, IMEI)).posts).toHaveLength(12);
  });
  test("malformed value reads as empty", async () => {
    await env.TS_TRACKS.put(`track_notes:${IMEI}`, "not json");
    expect(await readTrackNotes(env, IMEI)).toEqual({ notes: [], posts: [] });
    await env.TS_TRACKS.put(`track_notes:${IMEI}`, JSON.stringify({ notes: "x" }));
    expect(await readTrackNotes(env, IMEI)).toEqual({ notes: [], posts: [] });
  });
  test("selectSessionEntries: bounds inclusive, outside excluded, sorted, minutes rounded", () => {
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
      { minutesIn: 0, text: "at start" },
      { minutesIn: 1, text: "one" },
      { minutesIn: 2, text: "two" },
      { minutesIn: 60, text: "at close" },
    ]);
    expect(out.posts).toEqual([{ title: "Sabrina Sunset", url: "https://x.test/a" }]);
  });
  test("clearTrackNotes deletes the key", async () => {
    /* append, clear, get → null */
  });
  ```
  Run `pnpm test -- tests/track-notes.test.ts` and confirm it fails (the module does not exist yet).
- [ ] **1.2 Implement `src/core/track-notes.ts`** with the signatures above.
  - Key builder: `` const trackNotesKey = (imei: string) => `track_notes:${imei}` `` (private).
  - JSDoc carries the same single-operator read-modify-write caveat as `fieldlog.ts`.
  - Run the store tests and confirm they pass.
- [ ] **1.3 Q6-A tests (add to `tests/tracking.test.ts`).**
  - Hoist `stubHappyPath` and `sentReplies` from the #219 describe to module scope so the new describes can reuse them (they take no extra arguments; `IMEI` becomes a module constant).
  - Then add `describe("Q6-A: Stop stamps the session stopped (#300)")`:
  ```ts
  test("no-pings Stop stamps the record with stoppedAt = closedAt", async () => {
    // seed S = Date.parse("2026-05-02T15:51:30Z"); fetchMapShareKml → "<kml/>"
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-nopings");
    expect(await readSessionStart(env, IMEI)).toEqual({
      startedAt: S,
      stoppedAt: STOP_EVENT.timeStamp,
    });
    expect(await readOpenSessionStart(env, IMEI)).toBeNull();
  });
  test("no-pings Stop then !note → No open track", async () => {
    // same setup, then:
    const r = await handleNote(
      { type: "note", text: "late" },
      { env, imei: IMEI, idemKey: "k-late", timeStamp: STOP_EVENT.timeStamp + 60_000 },
    );
    expect(r).toEqual({ body: "No open track; note not saved. Use !drop for a private note." });
  });
  test("re-delivered Stop after a fetch failure uses the original startedAt", async () => {
    const fetchMock = vi
      .spyOn(mapshareMod, "fetchMapShareKml")
      .mockRejectedValueOnce(new Error("MapShare 401"))
      .mockResolvedValue(FIXTURE_KML_E2E);
    await expect(handleStopTrack(STOP_EVENT, env, "idem-q6a-retry")).rejects.toThrow(/401/);
    await handleStopTrack(STOP_EVENT, env, "idem-q6a-retry");
    expect(fetchMock.mock.calls[1][1]).toBe(S);
  });
  test("the stamp is written once across re-deliveries", async () => {
    // count TS_TRACKS.put calls whose key === `track_start:${IMEI}` over the two runs above → 1
  });
  test("a stamp failure does not block the Stop", async () => {
    // TS_TRACKS.put rejects only for key `track_start:${IMEI}`; handleStopTrack resolves; sentReplies()[0] matches /^Track posted: /
  });
  test("a fresh Start reopens the session", async () => {
    await markSessionStopped(env, IMEI, { startedAt: S }, S + 1000);
    await recordSessionStart(env, IMEI, S + 5000);
    expect(await readOpenSessionStart(env, IMEI)).toBe(S + 5000);
  });
  ```
  **Also update the existing test "record-store failure: SMS says the post is live…".** Its `mockRejectedValueOnce` on `TS_TRACKS.put` would now be consumed by the stamp write. Replace it with a key filter:
  ```ts
  const realPut = env.TS_TRACKS.put;
  let failed = false;
  vi.spyOn(env.TS_TRACKS, "put").mockImplementation(function (this: KVNamespace, key, value, opts) {
    if (!failed && String(key).startsWith("track:")) {
      failed = true;
      return Promise.reject(new Error("KV put failed"));
    }
    return realPut.call(env.TS_TRACKS, key, value, opts);
  });
  ```
  Update the comment to say the stamp also writes to `TS_TRACKS`.
- [ ] **1.4 Implement in `tracking.ts`.**
  - Export `TrackStartRecord` with `stoppedAt?: number`.
  - Add `readOpenSessionStart` and `markSessionStopped` (use `TRACK_START_TTL_SECONDS`).
  - In `handleStopTrack`, directly after `const startRecord = await readSessionStart(...)`:
    ```ts
    if (startRecord) {
      try { await markSessionStopped(env, event.imei, startRecord, closedAt); }
      catch (err) { log({ event: "track_session_stop_stamp_failed", level: "warn", imei: event.imei, idemKey, error: … }); }
    }
    ```
    This sits before `readTrackInterval`. Leave every later line unchanged.
  - Update the `clearSessionStart` and `recordSessionStart` JSDoc to mention the stamp.
- [ ] **1.5 Grammar tests (`tests/grammar.test.ts`).**
  ```ts
  expect(parseCommand("!note crossed the creek")).toEqual({
    type: "note",
    text: "crossed the creek",
  });
  expect(parseCommand("!NOTE  two  spaces ")).toEqual({ type: "note", text: "two  spaces" });
  expect(parseCommand("!note")).toBeUndefined();
  expect(usageHint("!note")).toEqual({
    verb: "note",
    text: "!note needs text. Example: !note crossed the creek at the second bridge",
  });
  expect(usageHint("!notes hi")).toBeUndefined();
  ```
  Also add `"!note"` to the existing "every hint ≤160" loop, if that loop enumerates verbs.
- [ ] **1.6 Implement grammar and type.**
  - `case "note": { if (!rest) return undefined; return { type: "note", text: rest }; }`
  - Add `note` to `USAGE_HINTS`.
  - Add a `!note <text>` line to the grammar doc comment.
  - Add the `ParsedCommand` member.
- [ ] **1.7 Command tests (`tests/note-command.test.ts`, modelled on `p2-05-drop.test.ts`: `makeApp`, `envelope`, mocked `sendReply`).** Seed with `recordSessionStart(env, IMEI, 1700000000000 - 600_000)`.
  ```ts
  test("open session: stores and replies with the count", async () => {
    await postIpc(envelope("!note crossed the creek", { ts: 1700000000000 }));
    expect(sendReplyMock.mock.calls[0][1]).toEqual(["Noted for the track post (1)."]);
    expect((await readTrackNotes(env, IMEI)).notes).toEqual([{ id: expect.any(String), sentAt: 1700000000000, text: "crossed the creek" }]);
  });
  test("no session: nothing stored", async () => { /* no seed */
    expect(sendReplyMock.mock.calls[0][1]).toEqual(["No open track; note not saved. Use !drop for a private note."]);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });
  test("13th note → limit reply", async () => { /* 12 notes ts +1..+12, then 13th */
    expect(sendReplyMock.mock.calls[12][1]).toEqual(["Track note limit reached (12); note not saved."]);
  });
  test("bare !note → usage hint, nothing stored", …["!note needs text. Example: !note crossed the creek at the second bridge"]);
  test("zero-token ledger entry tagged note", async () => {
    expect((await monthlyTotals(env)).by_command["note"]).toEqual({ requests: 1, usd_cost: 0 });
  });
  test("!drop during an open session does not feed the track post (privacy)", async () => {
    await postIpc(envelope("!drop private thing", { ts: 1700000000000 }));
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });
  test("timeStamp undefined falls back to Date.now()", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const r = await handleNote({ type: "note", text: "x" }, { env, imei: IMEI, idemKey: "k1" });
    expect(r).toEqual({ body: "Noted for the track post (1)." });
    expect((await readTrackNotes(env, IMEI)).notes[0].sentAt).toBe(1700000000000);
  });
  test("note composed before Start gets the no-open-track reply", async () => { /* envelope ts = startedAt - 1 */ });
  test("append failure takes the command error path", async () => {
    // TS_TRACKS.put rejects for track_notes key → reply[0] starts with "Error: "
  });
  ```
- [ ] **1.8 Implement `src/core/commands/note.ts` and wire the orchestrator.**
  - `handleNote` sets `sentAt = ctx.timeStamp ?? Date.now()`, then `startedAt = await readOpenSessionStart(env, imei)`.
  - If `startedAt` is null, reply no-track.
  - Otherwise call `appendTrackNote(env, imei, startedAt, { id: idemKey, sentAt, text: cmd.text })` and map the status:
    - `stored` / `duplicate` → `Noted for the track post (${count}).`
    - `full` → limit reply.
    - `before_session` → no-track reply.
  - Write the ledger entry in every branch that returns (best-effort `note_ledger_write_failed`, like `drop.ts`'s `recordDropLedger`).
  - Do not catch read/append errors; they reach the orchestrator error path.
  - Add `case "note": return handleNote(command, ctx);` in `orchestrate`. Typecheck enforces exhaustiveness.
- [ ] **1.9 Verify.** Run `pnpm test -- tests/track-notes.test.ts tests/note-command.test.ts tests/grammar.test.ts tests/tracking.test.ts tests/p2-05-drop.test.ts`, then `pnpm format src/core/track-notes.ts src/core/commands/note.ts src/core/tracking.ts src/core/grammar.ts src/core/types.ts src/core/orchestrator.ts tests/track-notes.test.ts tests/note-command.test.ts tests/grammar.test.ts tests/tracking.test.ts`.
- [ ] **Controller commits.**

---

## Task 2: Post-recording hooks (`!post`, `!postimg`, job `sentAt`)

**Files:**

- Modify: `src/core/tracking.ts`, `src/core/commands/post.ts`, `src/core/commands/postimg.ts`, `src/core/jobs.ts`, `tests/p1-16-post-pipeline.test.ts`, `tests/postimg-async.test.ts`, `tests/jobs.test.ts`

**Interfaces**

Consumes (from Task 1): `readOpenSessionStart`, `appendTrackPost`, `TrackPostEntry`.

Produces:

```ts
// tracking.ts
/** Best-effort: when a session is open, append the post (idempotent by id). Never throws; logs track_post_record_failed (warn). */
export async function recordPostForOpenTrack(env: Env, imei: string, post: TrackPostEntry): Promise<void>;
// jobs.ts — PostImgJob gains:
/** Device timeStamp (ms) of the originating Garmin event (#300). Absent on records written before #300; readers fall back to createdAt. */
sentAt?: number;
// postimg.ts (private): publishTextOnly(env, idemKey, job, sentAt: number)
```

**Steps**

- [ ] **2.1 `!post` tests (add to `tests/p1-16-post-pipeline.test.ts` with its `makeFetchRouter` and `envelope`).**
  ```ts
  describe("#300 !post during an open track", () => {
    test("records title + journal URL with the device timeStamp", async () => {
      await recordSessionStart(env, IMEI, TS - 600_000);  // TS = the envelope ts used
      await postIpc(envelope("!post at the lake", { ts: TS, gps }));
      const { posts } = await readTrackNotes(env, IMEI);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ sentAt: TS, title: <router narrative title> });
      expect(posts[0].url).toMatch(/^https:\/\/brockamer\.github\.io\/trailscribe-journal\//);
    });
    test("no open session: nothing recorded", …expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull());
    test("stamped (stopped) session: nothing recorded", …markSessionStopped first…);
    test("replay of the same !post stores one post", …post the same envelope twice after a failed first reply → posts length 1);
    test("append failure never blocks the reply", async () => {
      // TS_TRACKS.put rejects for track_notes key; reply[0] starts with "Posted: "; a log line contains "track_post_record_failed"
    });
  });
  ```
- [ ] **2.2 Implement `recordPostForOpenTrack`** in `tracking.ts`: read the open start; if null, return; otherwise `appendTrackPost`; wrap the whole body in try/catch with a warn log.
  - In `post.ts`, call it right after the publish succeeds and before `appendEvent`:
    ```ts
    await recordPostForOpenTrack(env, imei, {
      id: idemKey,
      sentAt: ctx.timeStamp ?? Date.now(),
      title: narrative.title,
      url: publishResult.url,
    });
    ```
- [ ] **2.3 Job tests (`tests/jobs.test.ts`).**
  - A record with `sentAt: 1700000000000` round-trips.
  - A record without `sentAt` still reads as valid.
  - A record with `sentAt: "x"` reads as valid with `sentAt` undefined.
- [ ] **2.4 `!postimg` tests (add to `tests/postimg-async.test.ts`).** `JOB` has `createdAt: 1` and no `sentAt`; define `T = 1700000000000`.
  ```ts
  test("startPostImg writes sentAt = ctx.timeStamp on the job", async () => {
    routeFetch(); await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect((await readJob(env, KEY))?.sentAt).toBe(T);
  });
  test("finish with an open session records the post with job.sentAt", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000); routeFetch();
    const r = await finishPostImg({ env, idemKey: KEY, job: { ...JOB, sentAt: T }, prediction: SUCCEEDED });
    expect((await readTrackNotes(env, JOB.imei)).posts).toEqual([{ id: KEY, sentAt: T, title: "Sabrina Sunset", url: r.journalUrl }]);
  });
  test("legacy job without sentAt falls back to createdAt", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000); routeFetch();
    await finishPostImg({ env, idemKey: KEY, job: { ...JOB, createdAt: T }, prediction: SUCCEEDED });
    expect((await readTrackNotes(env, JOB.imei)).posts[0].sentAt).toBe(T);
  });
  test("text-only fallback in finish records the post", … prediction status "failed" → posts length 1);
  test("start-half text-only fallback records with ctx.timeStamp", async () => {
    await recordSessionStart(env, "123456789012345", T - 600_000);
    routeFetch({ replicateCreate: () => json({ detail: "boom" }, 500) });
    await startPostImg({ type: "postimg", caption: "sunset" }, ctx());
    expect((await readTrackNotes(env, "123456789012345")).posts[0]).toMatchObject({ id: KEY, sentAt: T });
  });
  test("postimg finishing after Stop stamp is not linked", async () => {
    await recordSessionStart(env, JOB.imei, T - 600_000);
    await markSessionStopped(env, JOB.imei, { startedAt: T - 600_000 }, T + 60_000);
    routeFetch(); await finishPostImg({ env, idemKey: KEY, job: { ...JOB, sentAt: T }, prediction: SUCCEEDED });
    expect(await env.TS_TRACKS.get("track_notes:123456789012345")).toBeNull();
  });
  test("finishPostImg twice stores one post", …);
  test("append failure never blocks the finish", … r.body === "Posted: Sabrina Sunset");
  ```
- [ ] **2.5 Implement the job and `!postimg` changes.**
  - `jobs.ts`: add `sentAt?: number` to `PostImgJob`. In `readJob`, accept a record with or without `sentAt`, and return `{ ...p, sentAt: typeof p.sentAt === "number" ? p.sentAt : undefined }`.
  - `startPostImg`: compute `const sentAt = ctx.timeStamp ?? Date.now();`, put `sentAt` on the `job` literal, and change `textOnly` to `() => publishTextOnly(env, idemKey, job, sentAt)`.
  - `finishPostImg`: compute `const sentAt = job.sentAt ?? job.createdAt;` and pass it to both `publishTextOnly(env, idemKey, job, sentAt)` and the image path.
  - Image path: after the publish checkpoint succeeds, call `await recordPostForOpenTrack(env, job.imei, { id: idemKey, sentAt, title: job.narrative.title, url: published.url });`.
  - `publishTextOnly`: same call after its publish succeeds, before `appendPostImgContext`.
- [ ] **2.6 Verify.** Run `pnpm test -- tests/p1-16-post-pipeline.test.ts tests/postimg-async.test.ts tests/p2-18-postimg.test.ts tests/jobs.test.ts tests/replicate-callback.test.ts`, then `pnpm format` on the touched files.
- [ ] **Controller commits.**

---

## Task 3: Narrative variant, Stop wiring, link list, and clearing

**Files:**

- Modify: `src/core/narrative.ts`, `src/core/tracking.ts`, `src/adapters/publish/github-pages.ts`, `tests/narrative.test.ts`, `tests/tracking.test.ts`

**Interfaces**

Consumes (from Task 1): `readTrackNotes`, `selectSessionEntries`, `clearTrackNotes`, and the types `TrackPromptNote`, `TrackPostLink`, `TrackOuting`.

Produces:

```ts
// narrative.ts — TrackNarrativeInput gains:
/** In-window operator notes, oldest first; minutesIn is from the track_start startedAt (#300). */
notes?: readonly TrackPromptNote[];
/** Titles of !post/!postimg posts published in the window, oldest first (#300). */
postTitles?: readonly string[];
// private: SYSTEM_PROMPT_TRACK_WITH_NOTES; built from the same line array as SYSTEM_PROMPT_TRACK with ONLY the "body" line (index 5) replaced
// github-pages.ts — PublishTrackPostArgs gains:
/** Posts to link under "## Posts from this outing". Ignored for a stationary session (D11). */
posts?: readonly TrackPostLink[];
// private: escapeLinkText(s: string): string
```

Pinned replacement body line for `SYSTEM_PROMPT_TRACK_WITH_NOTES`:

```text
- "body": ≤3000 characters. Describe the route, place, conditions, and pace. Use long stops as paragraph breaks. The operator's notes and the titles of posts published during the session are sources: use what they say, near the time they were sent, in your own words, and add nothing they do not say. Do not list the notes verbatim. Do not invent companions, motivations, or destinations not present in the metrics, place names, notes, or post titles.
```

**Steps**

- [ ] **3.1 Characterization test first (`tests/narrative.test.ts`).** Run it against the **unmodified** `narrative.ts` and confirm it passes before changing any code. The literals below are copied from the current code.
  ```ts
  const TODAY_TRACK_SYSTEM = [
    "You write field-journal entries from a backcountry tracking session. Given metrics, start/end places, and weather, produce a polished post.",
    "Always return valid JSON matching the schema. No prose outside the JSON.",
    "Constraints:",
    '- "title": ≤60 characters, evocative, anchored to place + activity. No clickbait, no emoji.',
    '- "haiku": exactly three lines separated by newlines, in 5/7/5 syllables, ≤110 characters total. Plain English, observational.',
    '- "body": ≤3000 characters. Describe the route, place, conditions, and pace. Use long stops as paragraph breaks. Do not invent companions, motivations, or destinations not present in the metrics or place names.',
    '- If the input carries a "Data quality" note, obey it: it means the recorded fixes are sparse, so gaps in the data are not events in the field.',
    "- Use US customary units exclusively in the body: miles, feet, °F, mph. Never kilometers, meters, °C, or km/h. The numbers in the input are already imperial — render them in the body using the same units shown.",
  ].join("\n");
  const TODAY_TRACK_USER =
    "Tracking session metrics:\n- Distance: 6.21 mi\n- Duration: 33 minutes\n- Elevation gain: 328 ft\n- Activity: bike, route shape: out-and-back\n- Average speed: 9.9 mph, p95: 12.4 mph\nStart: Avalon, CA\nEnd: Topanga, CA\nWeather: Sunny, 64°F";
  // metrics = the #195 fixture (distanceKm 10, durationSeconds 1980, gainM 100, avg 16, p95 20, bike, out-and-back)
  test.each([
    ["absent", {}],
    ["empty arrays", { notes: [], postTitles: [] }],
  ])(
    "no notes/posts (%s): system and user prompts are byte-identical to today",
    async (_l, extra) => {
      const { sys, user } = await trackPrompts({
        metrics,
        startPlace: "Avalon, CA",
        endPlace: "Topanga, CA",
        weatherSummary: "Sunny, 64°F",
        env,
        ...extra,
      });
      expect(sys).toBe(TODAY_TRACK_SYSTEM);
      expect(user).toBe(TODAY_TRACK_USER);
    },
  );
  ```
  `trackPrompts` is a local helper: mock one `jsonResponse`, call `generateTrackNarrative`, and return the system and user `messages` contents (same pattern as the #240 `promptsFor`). For the absent case it passes before the change. The empty-arrays case needs the new fields to typecheck, so add the input fields first if needed. The assertion values never change.
- [ ] **3.2 With-notes tests.**
  ```ts
  test("notes and post titles: appended blocks + WITH_NOTES system prompt", async () => {
    const { sys, user } = await trackPrompts({ …same…, notes: [{ minutesIn: 12, text: "crossed the creek" }, { minutesIn: 47, text: "lunch at the saddle" }], postTitles: ["Sabrina Sunset"] });
    expect(user).toBe(TODAY_TRACK_USER + "\nNotes the operator sent during the session:\n- 12 min: crossed the creek\n- 47 min: lunch at the saddle\nPosts published during the session:\n- Sabrina Sunset");
    const expected = TODAY_TRACK_SYSTEM.split("\n"); expected[5] = WITH_NOTES_BODY_LINE; // the pinned line above
    expect(sys).toBe(expected.join("\n"));
  });
  test("only a post title still switches the system prompt; no notes heading", … user ends with "\nPosts published during the session:\n- Sabrina Sunset", not.toContain("Notes the operator"), sys !== TODAY_TRACK_SYSTEM);
  test("only notes: no posts heading", …);
  ```
- [ ] **3.3 Implement the narrative changes.**
  - Refactor `SYSTEM_PROMPT_TRACK` into a private `trackSystemPrompt(bodyLine: string)` over the shared lines. `SYSTEM_PROMPT_TRACK = trackSystemPrompt(<today's body line>)` and `SYSTEM_PROMPT_TRACK_WITH_NOTES = trackSystemPrompt(<pinned line>)`.
  - Add a private `hasTrackNotes(input)`, true when `notes` or `postTitles` has length > 0.
  - `generateTrackNarrative` chooses the system prompt by `hasTrackNotes`.
  - `buildTrackPrompt` appends the two blocks after the existing lines, only when each is non-empty.
  - Update the JSDoc on `SYSTEM_PROMPT_TRACK` to name the fourth variant.
- [ ] **3.4 Publish tests (`tests/tracking.test.ts`, "publishTrackPost — published location (#223)" describe).** Extend `publishedMarkdown(metrics, precision, endPlace?, posts?)` to pass `posts`.
  ```ts
  const POSTS = [
    { title: "Sabrina Sunset", url: "https://x.test/a" },
    { title: "a\\b [c]", url: "https://x.test/b" },
  ];
  test("moving session ends with the link section; titles escape \\ [ ]", async () => {
    const md = await publishedMarkdown(MOVING_METRICS, "3", "Avalon, CA", POSTS);
    expect(
      md.endsWith(
        "B\n\n## Posts from this outing\n\n- [Sabrina Sunset](https://x.test/a)\n- [a\\\\b \\[c\\]](https://x.test/b)",
      ),
    ).toBe(true);
  });
  test("no posts → no section; body is the last line", async () => {
    expect((await publishedMarkdown(MOVING_METRICS, "3", "Avalon, CA", [])).endsWith("\nB")).toBe(
      true,
    );
    expect(await publishedMarkdown(MOVING_METRICS, "3", "Avalon, CA")).not.toContain(
      "Posts from this outing",
    );
  });
  test("stationary session never gets the link section (D11), whatever the precision", async () => {
    for (const p of ["6", "3", "omit"]) {
      const md = await publishedMarkdown(STATIONARY_METRICS, p, "Avalon, CA", POSTS);
      expect(md).not.toContain("Posts from this outing");
      expect(md).not.toContain("https://x.test/a");
    }
  });
  ```
- [ ] **3.5 Implement the publish changes** in `github-pages.ts`.
  - In `publishTrackPost`, next to the `isStationary` precision rule, pass `posts: isStationary(metrics) ? [] : (args.posts ?? [])`. Add a comment that names D11: a linked post page carries coordinates.
  - `renderTrackMarkdown` takes `posts: readonly TrackPostLink[]`. After `lines.push(a.body)`, when `posts.length > 0`, push `""`, `"## Posts from this outing"`, `""`, then `` `- [${escapeLinkText(p.title)}](${p.url})` `` for each post.
  - `escapeLinkText`: `s.replace(/\\/g, "\\\\").replace(/[[\]]/g, "\\$&")`.
  - URLs are not escaped; they come from `renderUrl`'s slug and cannot contain `)`. State this in a comment.
- [ ] **3.6 Stop wiring tests (`tests/tracking.test.ts`).** Add a new `describe("handleStopTrack — track notes (#300)")` using the hoisted `stubHappyPath`. `S = Date.parse("2026-05-02T15:51:30Z")`, `C = STOP_EVENT.timeStamp`.
  ```ts
  test("Stop feeds only in-window entries to narrative and publish, then clears the store", async () => {
    const { narrativeSpy, publishSpy } = await stubHappyPath(env);
    await putJSON(env.TS_TRACKS, `track_notes:${IMEI}`, {
      notes: [
        { id: "late", sentAt: C + 60_000, text: "after stop" },
        { id: "n2", sentAt: S + 20 * 60_000, text: "lunch at the saddle" },
        { id: "stale", sentAt: S - 60_000, text: "old session" },
        { id: "n1", sentAt: S + 12 * 60_000, text: "crossed the creek" },
      ],
      posts: [{ id: "p1", sentAt: S + 5 * 60_000, title: "Sabrina Sunset", url: "https://x.test/a" }],
    });
    await handleStopTrack(STOP_EVENT, env, "idem-300-window");
    expect(narrativeSpy.mock.calls[0][0].notes).toEqual([{ minutesIn: 12, text: "crossed the creek" }, { minutesIn: 20, text: "lunch at the saddle" }]);
    expect(narrativeSpy.mock.calls[0][0].postTitles).toEqual(["Sabrina Sunset"]);
    expect(publishSpy.mock.calls[0][0].posts).toEqual([{ title: "Sabrina Sunset", url: "https://x.test/a" }]);
    expect(await env.TS_TRACKS.get(`track_notes:${IMEI}`)).toBeNull();
  });
  test("no store: narrative input carries empty notes and postTitles", … toEqual([]) for both, publish posts toEqual([]));
  test("store read failure → empty outing, post still published", async () => {
    // TS_TRACKS.get rejects only for `track_notes:${IMEI}` (call the real get otherwise)
    // narrative notes toEqual([]); sentReplies()[0] matches /^Track posted: /; a log contains "track_notes_read_failed"
  });
  test("clear failure after the success reply does not resend", async () => {
    // TS_TRACKS.delete rejects for `track_notes:${IMEI}`; handleStopTrack resolves; run it again with the same key; sentReplies() has length 1
  });
  test("refused Stop (no pings) keeps the store", … "<kml/>" → track_notes value still present);
  test("stationary session: titles still reach the narrative", … parsePings → stationary pings; narrative postTitles == ["Sabrina Sunset"]);
  ```
  The stationary link suppression is pinned at the publish level in 3.4, because `publishTrackPost` is spied here.
- [ ] **3.7 Implement in `handleStopTrack`.**
  - Just before `let journalUrl`, add `const outing = await readOutingBestEffort(env, event.imei, startedAt, closedAt, idemKey);`. This is a private helper: `selectSessionEntries(await readTrackNotes(...), startedAt, closedAt)`, logging `track_outing` (info, with `noteCount` and `postCount`). On a throw it logs `track_notes_read_failed` (warn) and returns `{ notes: [], posts: [] }`.
  - Pass `notes: outing.notes` and `postTitles: outing.posts.map((p) => p.title)` to `generateTrackNarrative`.
  - Pass `posts: outing.posts` to `publishTrackPost`.
  - After `await clearSessionStart(...)`, add `try { await clearTrackNotes(env, event.imei); } catch (err) { log({ event: "track_notes_clear_failed", level: "warn", … }); }`.
  - Fix the stale comment above `clearSessionStart` ("falls back to the lookback heuristic"): it now refuses with no active session.
- [ ] **3.8 Verify.** Run `pnpm test -- tests/narrative.test.ts tests/tracking.test.ts tests/github-pages.test.ts`, then `pnpm format src/core/narrative.ts src/core/tracking.ts src/adapters/publish/github-pages.ts tests/narrative.test.ts tests/tracking.test.ts`.
- [ ] **Controller commits.**

---

## Task 4: Docs

**Files:**

- Modify: `docs/field-commands.md`, `docs/PRD.md`, `AGENTS.md`

**Prettier trap:** never put emphasis (`*x*` or `_x_`) and a bare identifier containing an underscore on the same Markdown line. Put every identifier in a code span: `` `track_notes:<imei>` ``, `` `track_start:<imei>` ``, `` `JOURNAL_LOCATION_PRECISION` ``, `` `SYSTEM_PROMPT_TRACK_WITH_NOTES` ``. Run `pnpm format docs/field-commands.md docs/PRD.md AGENTS.md`, which re-pads the tables, then confirm with `pnpm exec prettier --check docs/field-commands.md docs/PRD.md AGENTS.md`. If a file still fails right after a write pass, fix the source line (the non-convergence described in AGENTS.md); do not fight the formatter.

**Steps**

- [ ] **4.1 `docs/field-commands.md`.**
  - **Command summary row** after `!drop`: `` `!note` | `!note <text>` | ``. The description says:
    - It adds a public note to the open tracking session's post.
    - It is accepted only between Start Track and Stop Track.
    - Replies are `Noted for the track post (N).`, `No open track; note not saved. Use !drop for a private note.`, and `Track note limit reached (12); note not saved.`
    - It makes no LLM call.
  - **Notes bullet** ("A command without its text gets a usage line"): add `` `!note` `` to the list of bare commands.
  - **New section `## Tracking sessions: track notes`** after the "error replies" section, covering:
    - `!note` is public and `!drop` stays private.
    - Notes and the titles of `!post`/`!postimg` posts published during the session feed the track narrative. There is no verbatim list.
    - The post ends with a "Posts from this outing" list linking those posts, except on a stationary session, which never links them (it would re-attach the location the stationary post hides).
    - A `!postimg` that finishes after Stop Track is not linked.
    - Limits: 12 notes (each cut to 160 characters) and 12 linked posts.
    - Once Stop Track runs, even one that answered "no breadcrumbs", "too brief" or an error, `!note` answers "No open track" until the next Start Track.
    - **Caveat:** a track with no Stop at all (for example, the battery died) keeps accepting notes for up to 24 hours. They are answered "Noted" but never used.
- [ ] **4.2 `docs/PRD.md`.**
  - **Header:** replace `**Updated:** 2026-12-01 (` with ``**Updated:** 2026-12-02 (track notes, #300: §2 `!note`; §3 `TS_TRACKS` `track_notes:<imei>`; §8 D15). Previous: 2026-12-01 (``.
  - **§2:** after the deferrals table, add a short `### Added after Phase 2` subsection with one row or sentence: `` `!note <text>` `` is a public note for the open tracking session's post (#300, §8 D15).
  - **§3 KV table, `TS_TRACKS` row:** append `` / `track_notes:<imei>` `` to the keys and `/ 24h` to the TTLs. Mention track notes in the purpose column.
  - **§8:** add a new `### Resolved 2026-12-02` heading after the D14 block (before "Original decision text"), with **D15. Track notes (#300, 2026-12-02).** The paragraph covers:
    - The verb, and that it works only in an open session.
    - The Q6-A stamp definition.
    - The store, its TTL and its idempotency.
    - The 12/12/160 caps.
    - The inclusive window by device time.
    - The prompt variant, and that nothing changes without notes.
    - The link list and the stationary exclusion, citing D11.
    - Non-fatal failures.
    - Plain text stays silent-dropped (D10 unchanged), `!drop` stays private, and `!help` is unchanged.
    - "D13 is reserved by another branch."
- [ ] **4.3 `AGENTS.md`.**
  - **Command grammar:** add `**Shipped after Phase 2:** `!note <text>` (#300, track notes; PRD §8 D15).`
  - **Architecture tree:** after `tracking.ts`, add `track-notes.ts  # per-session !note text + post links for the Stop Track post (#300)`.
  - The `TS_TRACKS` binding line is unchanged.
- [ ] **4.4 Verify** formatting as above, then `grep -n "D13" docs/PRD.md` (expect no new D13 heading).
- [ ] **Controller commits.**

---

### Critical Files for Implementation

- /home/brockamer/Code/trailscribe-300/src/core/track-notes.ts (new)
- /home/brockamer/Code/trailscribe-300/src/core/tracking.ts
- /home/brockamer/Code/trailscribe-300/src/core/narrative.ts
- /home/brockamer/Code/trailscribe-300/src/core/commands/postimg.ts
- /home/brockamer/Code/trailscribe-300/src/adapters/publish/github-pages.ts

Also touched:

- /home/brockamer/Code/trailscribe-300/src/core/commands/note.ts (new)
- /home/brockamer/Code/trailscribe-300/src/core/commands/post.ts
- /home/brockamer/Code/trailscribe-300/src/core/jobs.ts
- /home/brockamer/Code/trailscribe-300/src/core/grammar.ts
- /home/brockamer/Code/trailscribe-300/src/core/types.ts
- /home/brockamer/Code/trailscribe-300/src/core/orchestrator.ts
- /home/brockamer/Code/trailscribe-300/tests/tracking.test.ts — the existing "record-store failure" test must switch to a key-filtered `TS_TRACKS.put` mock, because the new stamp write would otherwise consume its `mockRejectedValueOnce`.
