import type { Env } from "../env.js";
import { putJSON } from "../adapters/storage/kv.js";

/** Notes and post links live as long as an open track session can (24h). */
export const TRACK_NOTES_TTL_SECONDS = 86_400;
/** Most `!note` entries kept per session. */
export const TRACK_NOTES_MAX = 24;
/** Most `!post` links kept per session. */
export const TRACK_POSTS_MAX = 24;
/** Longest note or title text kept, in code points. */
export const TRACK_NOTE_TEXT_MAX = 160;

/** One `!note` the operator sent during an open track session. */
export interface TrackNoteEntry {
  id: string;
  sentAt: number;
  text: string;
}

/** One `!post` published during an open track session. */
export interface TrackPostEntry {
  id: string;
  sentAt: number;
  title: string;
  url: string;
  /** The words sent with the post, retold in the track post (#393). */
  caption?: string;
  /** The post hints that a place is home, so its own page has no pin (#404). */
  homeHint?: boolean;
}

/** The stored value under `track_notes:<imei>`. */
export interface TrackNotesRecord {
  notes: TrackNoteEntry[];
  posts: TrackPostEntry[];
}

/** Outcome of `appendTrackNote`. */
export type AppendNoteResult =
  | { status: "stored"; count: number }
  | { status: "duplicate"; count: number }
  | { status: "full" }
  | { status: "before_session" };

/** Outcome of `appendTrackPost`. */
export type AppendPostStatus = "stored" | "duplicate" | "full" | "before_session";

/** A note as the track narrative prompt sees it. */
export interface TrackPromptNote {
  sentAt: number;
  text: string;
}

/** A post link as the track post sees it. */
export interface TrackPostLink {
  title: string;
  url: string;
  /** The words sent with the post. */
  caption?: string;
  /** The post hints that a place is home, so its own page has no pin (#404). */
  homeHint?: boolean;
}

/** A post of the outing, with what the track narrative needs from it (#393). */
export interface TrackPromptPost extends TrackPostLink {
  sentAt: number;
}

/** The notes and posts that belong to one closed track session. */
export interface TrackOuting {
  notes: TrackPromptNote[];
  posts: TrackPromptPost[];
}

const trackNotesKey = (imei: string): string => `track_notes:${imei}`;

/** Collapse every whitespace run to one space, trim, cut to `max` code points. */
export function cleanEntryText(text: string, max: number = TRACK_NOTE_TEXT_MAX): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return Array.from(collapsed).slice(0, max).join("");
}

/**
 * Read the notes record for an IMEI. Returns `{notes:[],posts:[]}` when the
 * key is absent, unparseable, or an array is missing. KV get errors propagate.
 */
export async function readTrackNotes(env: Env, imei: string): Promise<TrackNotesRecord> {
  const raw = await env.TS_TRACKS.get(trackNotesKey(imei));
  if (raw === null) return { notes: [], posts: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<TrackNotesRecord> | null;
    if (!parsed || !Array.isArray(parsed.notes) || !Array.isArray(parsed.posts)) {
      return { notes: [], posts: [] };
    }
    return { notes: parsed.notes, posts: parsed.posts };
  } catch {
    return { notes: [], posts: [] };
  }
}

async function readPruned(env: Env, imei: string, floor: number): Promise<TrackNotesRecord> {
  const rec = await readTrackNotes(env, imei);
  return {
    notes: rec.notes.filter(
      (e) => !!e && typeof e === "object" && typeof e.sentAt === "number" && e.sentAt >= floor,
    ),
    posts: rec.posts.filter(
      (e) => !!e && typeof e === "object" && typeof e.sentAt === "number" && e.sentAt >= floor,
    ),
  };
}

/**
 * Append a `!note` to the open session's record under `track_notes:<imei>`.
 *
 * Entries older than `floor` (default `startedAt`; lower while an earlier
 * outing's Stop may still arrive, #342) are pruned first. A note
 * composed before the session started is refused. A repeated `id` is a
 * duplicate (Garmin re-delivery); a 25th note is `full`.
 *
 * Read-modify-write per call. KV is eventually consistent; same single-operator
 * caveat as `fieldlog.ts`: at one device and under one message a second it does
 * not bite. Phase 3 (#99) migrates to D1 for transactional updates.
 */
export async function appendTrackNote(
  env: Env,
  imei: string,
  startedAt: number,
  note: TrackNoteEntry,
  floor: number = startedAt,
): Promise<AppendNoteResult> {
  const rec = await readPruned(env, imei, Math.min(floor, startedAt));
  if (note.sentAt < startedAt) return { status: "before_session" };
  if (rec.notes.some((e) => e.id === note.id)) {
    return {
      status: "duplicate",
      count: rec.notes.filter((e) => e.sentAt >= startedAt).length,
    };
  }
  // The cap and the count cover this session's entries only: entries kept by a
  // lower floor belong to an earlier outing and must not fill the new one (#342).
  const own = rec.notes.filter((e) => e.sentAt >= startedAt).length;
  if (own >= TRACK_NOTES_MAX) return { status: "full" };
  rec.notes.push({ ...note, text: cleanEntryText(note.text) });
  await putJSON(env.TS_TRACKS, trackNotesKey(imei), rec, {
    expirationTtl: TRACK_NOTES_TTL_SECONDS,
  });
  return { status: "stored", count: own + 1 };
}

/**
 * Append a published `!post` link to the open session's record. Same steps and
 * caveats as `appendTrackNote`; the title and caption are cleaned with
 * `cleanEntryText`, and a blank caption is dropped.
 */
export async function appendTrackPost(
  env: Env,
  imei: string,
  startedAt: number,
  post: TrackPostEntry,
  floor: number = startedAt,
): Promise<AppendPostStatus> {
  const rec = await readPruned(env, imei, Math.min(floor, startedAt));
  if (post.sentAt < startedAt) return "before_session";
  if (rec.posts.some((e) => e.id === post.id)) return "duplicate";
  if (rec.posts.filter((e) => e.sentAt >= startedAt).length >= TRACK_POSTS_MAX) return "full";
  const { caption, ...entry } = post;
  const words = cleanEntryText(caption ?? "");
  rec.posts.push({
    ...entry,
    title: cleanEntryText(post.title),
    ...(words !== "" ? { caption: words } : {}),
  });
  await putJSON(env.TS_TRACKS, trackNotesKey(imei), rec, {
    expirationTtl: TRACK_NOTES_TTL_SECONDS,
  });
  return "stored";
}

/**
 * Pure. The entries sent within `[startedAt, closedAt]` (inclusive), sorted by
 * `sentAt`, each list capped at 24. A post's unusable caption is left out; the
 * post stays.
 */
export function selectSessionEntries(
  record: TrackNotesRecord,
  startedAt: number,
  closedAt: number,
): TrackOuting {
  // readTrackNotes checks only that the arrays exist, so each stored entry is
  // untrusted: skip non-objects, and entries whose text, title or url is unusable.
  // No `undefined` may reach a prompt, and a url must be a plain https link.
  const within = <T extends { sentAt: number }>(list: unknown[], valid: (e: T) => boolean): T[] =>
    (list as T[])
      .filter(
        (e) =>
          typeof e === "object" &&
          e !== null &&
          typeof e.sentAt === "number" &&
          e.sentAt >= startedAt &&
          e.sentAt <= closedAt &&
          valid(e),
      )
      .sort((a, b) => a.sentAt - b.sentAt);
  return {
    notes: within<TrackNoteEntry>(record.notes, (e) => typeof e.text === "string")
      .slice(0, TRACK_NOTES_MAX)
      .map((e) => ({ sentAt: e.sentAt, text: e.text })),
    posts: within<TrackPostEntry>(
      record.posts,
      (e) =>
        typeof e.title === "string" &&
        e.title.trim() !== "" &&
        typeof e.url === "string" &&
        /^https:\/\/[^\s()]+$/.test(e.url),
    )
      .slice(0, TRACK_POSTS_MAX)
      .map((e) => {
        const words = typeof e.caption === "string" ? cleanEntryText(e.caption) : "";
        return {
          title: e.title,
          url: e.url,
          sentAt: e.sentAt,
          ...(words !== "" ? { caption: words } : {}),
          ...(e.homeHint === true ? { homeHint: true } : {}),
        };
      }),
  };
}

/** Delete the notes record for an IMEI. Idempotent. */
export async function clearTrackNotes(env: Env, imei: string): Promise<void> {
  await env.TS_TRACKS.delete(trackNotesKey(imei));
}

/**
 * Delete only the entries of the closed outing, `startedAt <= sentAt <= closedAt`
 * (#342), and keep the rest: a newer session's entries (later) and an earlier
 * outing's still-retryable ones (before). Removes the key when nothing is left.
 */
export async function clearTrackNotesBetween(
  env: Env,
  imei: string,
  startedAt: number,
  closedAt: number,
): Promise<void> {
  const rec = await readTrackNotes(env, imei);
  const keep = <T extends { sentAt: number }>(list: T[]): T[] =>
    list.filter(
      (e) =>
        !(
          !!e &&
          typeof e === "object" &&
          typeof e.sentAt === "number" &&
          e.sentAt >= startedAt &&
          e.sentAt <= closedAt
        ),
    );
  const next = { notes: keep(rec.notes), posts: keep(rec.posts) };
  if (next.notes.length === 0 && next.posts.length === 0) {
    await clearTrackNotes(env, imei);
    return;
  }
  await putJSON(env.TS_TRACKS, trackNotesKey(imei), next, {
    expirationTtl: TRACK_NOTES_TTL_SECONDS,
  });
}

/**
 * Re-put the notes record with a fresh 24h TTL so a resumed outing keeps its
 * notes (#350). A no-op when the key is absent.
 *
 * Read-modify-write: a `!note` appended between the get and the put is lost.
 * KV reads can be about 60 s stale, so the window is up to about a minute: a
 * `!note` sent just before a car restart can be overwritten by the resume's
 * re-put. Same race class as #347 (KV has no compare-and-set); this narrows it
 * and does not close it. #153 is the durable fix.
 */
export async function refreshTrackNotesTtl(env: Env, imei: string): Promise<void> {
  const raw = await env.TS_TRACKS.get(trackNotesKey(imei));
  if (raw === null) return;
  await env.TS_TRACKS.put(trackNotesKey(imei), raw, { expirationTtl: TRACK_NOTES_TTL_SECONDS });
}
