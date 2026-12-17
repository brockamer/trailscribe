# Track resume and tiny trips — design (#343)

**Status:** operator decisions Q375 A, Q376 A and Q377 A (desk, 2026-12-17T04:10Z), relayed by the foreman. Design approved with one change by Q378 B (desk, 2026-12-17T12:06Z): the note and post-link caps rise to 24 each. Q4 (stops line) is the foreman's call from the operator's record: it moves to #344.

## Intent

When the inReach is powered by a car, each engine restart makes the device resume its track. The device shows one track. TrailScribe sees a new Start Track (message code 10, "mc 10") with no Stop Track (mc 12) before it, and treats it as a new trip. The 2026-12-16 field test had 3 stops of about 65, 15 and 45 min. The Worker got 5 Starts and 1 Stop, and the post covered only the last leg: each new Start pushed the earlier start out. The operator wants one journal post for one outing.

The #339 audit also found 5 tiny trips in 38 track posts (at most 3 points, at most 2 min, about 0 km). They add noise to the journal and contain nothing to read.

## Decisions (operator)

- **Q375 A — resume.** A Start that arrives while a session is open is a resume of the same outing, if it comes less than 24 h after the previous Start. The open-session record already expires 24 h after its last write, and each Start rewrites it, so 24 h is the **gap between Starts**, not the length of the trip. An overnight camp with a restart the next morning gives one post. Restarts that each come within 24 h can chain for several days (for example, after a forgotten Stop). After a gap of 24 h or more, the record has expired: the next Start begins a new outing, and the earlier legs get no post, because no Stop came for them. This is the same as today.
- **Q376 A — a Stop always posts.** A Stop the operator sends, followed by a Start at the same place within about an hour, stays two posts, as today. We do not hold posts back and we do not rewrite published posts.
- **Q377 A — tiny trips.** A session shorter than **2 minutes** that also covers less than **0.2 km** (`STATIONARY_KM`) is not published. The device gets the same "too brief" reply as a one-point session today (#197).
- **Q4 (foreman) — no stops line here.** A merged post does not list its stops. How parked time shows in a post is #344 (duration counts parked time). Until #344 ships, a merged post shows a long duration that includes the stops.

## Goals

- One post per outing for a car-powered device, however many restarts happen in it.
- Notes (`!note`) and `!post`/`!postimg` links from every leg reach the one post (they already do once the outing start is kept; see "Notes").
- No tiny-trip posts.

## Non-goals

- Merging a Stop/Start pair (Q376).
- Showing stops or moving time in the post (#344).
- Posting legs that never got a Stop, after the 24 h record expires.
- The two races deferred in #347, and the durable fix (#153, Durable Object). This design must not make them worse.

## Anti-goals

- Losing a whole outing. #342 fixed the case where a late-delivered Stop for outing 1 arrives after the Start of outing 2. A resume rule that simply ignored "Start while open" would bring that loss back: the late Stop would close outing 1 and take outing 2's start with it. The design below keeps that case working.
- No new env vars, services, dependencies or KV namespaces. No change to the HTTP answers Garmin gets.

## Approaches considered

1. **Outing start plus a list of leg starts (chosen).** `track_start:<imei>` keeps the outing's first start and the start times of its legs. A lone Start appends a leg. A Stop closes the outing from its first start, and any legs that start after the Stop's own time become the next open outing. This generalises #342's one-level `previousStartedAt` to any number of restarts, and it keeps the late-Stop case correct.
2. **Ignore a Start while a session is open.** Smallest change: the record keeps its first start. Rejected: a late-delivered Stop for the previous outing would close and clear the record, and the next outing would lose its start (its Stop then gets "no active session"). That is the #342 failure again.
3. **Wait for #153 (Durable Object).** Would give compare-and-set, but #153 is Low priority and has no date. The resume problem affects every car trip now. Rejected as a gate; the chosen design must move into #153 cleanly.

## Design

### The record

```ts
interface TrackStartRecord {
  startedAt: number; // the outing's first start (device time, ms). Unchanged meaning for readers.
  legStarts?: number[]; // NEW: start times of later legs (resumes), ascending, each > startedAt
  stoppedAt?: number; // unchanged (#300 Q6-A stamp)
  previousStartedAt?: number; // #342; see "Migration from previousStartedAt"
}
```

Bound `legStarts` (proposal: keep the latest 24; a car trip of several days has far fewer restarts). When the list is full, drop the oldest leg start. Dropping one only loses the split point for a late Stop that falls inside that leg, which needs both a very long chain and a late Stop.

### Start (mc 10), `recordSessionStart`

The existing "ignore" checks stay first, unchanged: same timestamp as a Stop (stamp or `track_last_stop` tombstone), re-delivery of a recorded start, older than a stamped stop.

Then:

- **No record, or the record is stamped stopped:** a new outing, `{ startedAt }`. Unchanged.
- **Open record, Start later than `startedAt`:** a **resume**. Keep `startedAt`, add this Start to `legStarts` (no duplicates, kept sorted), rewrite the record with the 24 h TTL. Log `track_session_resumed` (info) with `startedAt`, the new leg start, the gap since the latest earlier start, and the leg count. Return a new status, `resumed`.
- **Open record, Start earlier than `startedAt`:** `ignored: older_than_open`, unchanged (#342 tested it). Extending an outing backwards on a late Start has no evidence behind it and adds race risk.

Check: the 24 h gap rule needs no code. A Start 24 h or more after the last write finds no record and begins a new outing.

### Stop (mc 12), the window

`readOrResolveStopWindow` still resolves the window once and checkpoints it under `track_window:<key>` (#342). With legs:

- `closedAt` after the latest start (the outing's start or its latest leg): the Stop closes the **whole outing**, `[startedAt, closedAt]`. This is the common case and the field test's case.
- `closedAt` earlier than some leg starts: the Stop is a late Stop for the outing up to `closedAt`. It closes `[startedAt, closedAt]`. The starts after `closedAt` become the next open outing: `startedAt` = the earliest of them, `legStarts` = the rest. This replaces the `previous` window kind and the `previousStartedAt` pointer.
- `closedAt` equal to a leg start: the #342 same-timestamp rule. That Start is the spurious one; drop it from `legStarts`, as #342 retires a spurious Start today.
- `closedAt` not after `startedAt`, and no earlier outing to close: stale, unchanged (`track_stop_stale`).

The window that is checkpointed is `[startedAt, closedAt]`. The MapShare (Garmin's map feed of track points) pull uses it unchanged, so one pull covers every leg.

### Split, stamp and cleanup after the Stop

Both outings live in one `track_start` record, so the split must happen **before** anything can refuse or fail. If it waited for the success cleanup, a refused Stop ("no breadcrumbs", one point, too brief, a MapShare or publish error) would never split off the next outing, and stamping first would mark the next outing closed too. Order, right after the window is resolved:

1. Write the `track_last_stop` tombstone `{closedAt, startedAt}` (#342). It is now the only record of the closed outing outside the checkpointed window.
2. **Split or stamp** (#300 Q6-A, so `!note` answers "No open track" for the closed outing):
   - Starts after `closedAt` exist: rewrite `track_start` as the next open outing (`startedAt` = the earliest start after `closedAt`, `legStarts` = the rest, no `stoppedAt`). The split is **idempotent**: it takes every start in the record that is after `closedAt`, `startedAt` included. A retried Stop (after a failure or the #259 lease 503) that finds the record already split, `{startedAt: t2, legStarts: [t3]}`, keeps t2 and t3 as they are and does not promote t3. The closed outing is no longer in the record, so nothing is stamped. The tombstone keeps its notes inside the prune floor while its Stop may be retried.
   - No legs after `closedAt`: stamp `stoppedAt = closedAt` on the record, as today.
3. Pull, refuse or publish, as today.
4. After the success reply, best-effort: re-read and rebase the record (below). If nothing remains but the stamped closed outing, delete it; if the rebase changed the record (a Start appended a leg to the closed outing, or wrote it back without the stamp), write the rebased record. Remove the notes and post links inside `[startedAt, closedAt]`.

**Rebase instead of "leave alone".** A Start can land while a Stop runs, or read the record up to about 60 s stale. It can then append a leg to the record of an outing that is already closed, or write the record back without the stamp. (#347 case 2 is an example: `[Stop(T), Start(T+15 s)]` in one envelope.) Today's cleanup does not simply leave a changed record alone: it drops `previousStartedAt` so the closed outing cannot post twice. The new rule does the same work, in general form. **Every read of `track_start` is rebased against the newest `track_last_stop` tombstone before it is used**: in `recordSessionStart`, in the Stop's window resolution, before the split (so a record that another Stop already stamped is not reopened), in step 4, and in `readOpenSession`. Rebasing on read means a bad record written from a stale read is corrected the next time anyone reads it, even if no Stop-side write follows. It removes `startedAt` and every leg start at or before the tombstone's `closedAt`. If a start remains, the first one becomes `startedAt` of an open outing. If none remains, the record is the closed outing: a Stop-side write stamps or deletes it, and a resume write makes this Start a new outing `{ startedAt }`. A resume write never drops an existing `stoppedAt`: a stamped record means a Start is a new outing, as today. KV has no compare-and-set, so a stale read can still slip between the read and the write. KV also caches a missed lookup, so a freshly written tombstone can read as absent for about 60 s. This narrows the race to the same class as #347 and does not widen it. The same class also covers this case: after a split, the next outing's Stop raises the notes prune floor, so a note sent before a retried late Stop can prune the earlier outing's notes. Accepted. #153 is the durable fix.

### Tiny trips (Q377)

After the MapShare pull, before any geocode, weather or LLM call:

- **Elapsed** is the span of the points, `computeMetrics(pings).durationSeconds` (first point to last point). That is the duration a post shows, and it is what the #339 audit measured: on the 38 current-device posts the rule refuses all 5 known stubs (2–3 points, 0–1 min, at most 0.01 km) and none of the other 33. The Start-to-Stop window is never shorter than the span, so taking it could let a stub through. A parked session that sent only 2 close points is refused too, which is intended: it has nothing to post. (My call; see "Calls made".)
- **Distance** is `computeMetrics(pings).distanceKm`.
- Refuse when elapsed < 120 s **and** distance < `STATIONARY_KM` (0.2 km). Log `track_too_brief` with `pingCount`, `elapsedSeconds` and `distanceKm`. Send the existing one-point reply text, with the true point count. Make no post and no LLM call. Return `{ skipped: "too_brief" }`.
- The one-point rule (`pings.length === 1`) stays as it is, and runs first.
- Notes after a tiny-trip refusal follow D15 exactly as after a one-point refusal: the session is stamped stopped, the notes stay stored, and a second Stop still uses them. (Foreman, 2026-12-17.)

With resume in place, a tiny trip that a car restart caused can no longer happen: the restart is a leg, not a session. The rule catches what is left: a Start and a Stop pressed by hand within a minute or two.

### Notes (`!note`) and post links (#300)

`readOpenSession` returns `startedAt` and a prune floor. With resume, `startedAt` is the outing's first start, so notes from every leg are inside the window. The floor becomes `min(startedAt, track_last_stop.startedAt)`; the `previousStartedAt` term goes away with the field.

`track_notes:<imei>` expires 24 h after its last write (`TRACK_NOTES_TTL_SECONDS`), and a Start does not write it. On an overnight outing, the day-1 notes would expire before the day-2 Stop. **A resume re-puts `track_notes:<imei>` with a fresh 24 h TTL when the key exists**, so the notes live as long as the outing record. That is a best-effort write: a failure is logged and never blocks the Start. The caps now cover the whole outing, not one leg, so they rise from 12 to **24 notes and 24 post links per outing** (operator Q378 B, 2026-12-17: "raise the limits for long outings"; `TRACK_NOTES_MAX` and `TRACK_POSTS_MAX` in `src/core/track-notes.ts`). Each note and each post title is still cut to 160 characters. In the worst case, 12 more notes and 12 more post titles add about 3,840 characters (roughly 1,000 input tokens) to the track narrative prompt, about $0.004 at the current Opus 5.5 rate (§6 text path: $0.05 target). The output `max_tokens` (3000) does not change, because the narrative retells the notes in its own words and does not list them.

### Migration from `previousStartedAt`

Records live at most 24 h. The new code must still read a record that holds `previousStartedAt` (written by the old code just before the deploy) and treat it as an earlier outing whose Stop may still arrive: the same behaviour as today. The builder may either keep the `previous` window kind for old records only, or convert such a record into the new form on first read. After 24 h no old record is left, and a later PR may remove the old path.

### Accepted risks

- **A lost Stop merges two outings.** A lone Start cannot tell a car restart from the start of a new outing whose Stop is late or lost. If the Stop never arrives, both outings become one post. Today, the first outing gets no post at all in that case.
- **Stops delivered in reverse order.** Outing 1's Stop is delayed, outing 2 starts (a leg), and outing 2's Stop arrives first. That Stop closes both outings as one post. Outing 1's late Stop then finds no open outing and is dropped (stale or "no active session"). Satellite delivery is normally in order, so this needs two delayed messages. #153 is the durable fix.

### Logs

New: `track_session_resumed` (info). Changed: `track_too_brief` gains `elapsedSeconds` and `distanceKm`. When a late Stop splits off the next outing, log `track_stop_splits_outing` (info) with `startedAt`, `closedAt` and the next outing's start. It replaces `track_stop_closes_previous` (keep the old name while the migration path exists).

## Tests (what must be shown)

- The field-test sequence as a fixture: 5 Starts and 1 Stop over about 3 h 48 min. The first Start, 3 resumes (one per car stop), then a Start with the same device timestamp as the Stop, in both delivery orders (#342). One post. The MapShare window starts at the first Start. Notes sent in the first and last legs both reach the narrative.
- A late Stop: Start t0, Start t2 (a real new outing), then the Stop t1 (t0 < t1 < t2) arrives. A post for `[t0, t1]` is made; t2 stays open; the next Stop posts `[t2, …]`. This is the #342 regression guard, now with legs.
- A late Stop that falls between two resumes of a 3-leg chain: the split point is the first leg after it.
- A same-timestamp Start and Stop, in both delivery orders (the #342 cases), with a resume before them. Also, a same-timestamp Start that lands after the window was resolved but before the split/stamp.
- A late Stop that is refused (no breadcrumbs, one point, too brief) or fails: the next outing is still split off and open, and `!note` still works for it.
- A Start that lands during a Stop, or writes from a stale read (#347 case 2): the closed outing is not posted a second time (rebase rule).
- An overnight outing: a note on day 1, a resume on day 2 after 20 h, a Stop: the note reaches the post.
- A Start 24 h or more after the last one begins a new outing (record expired).
- Q376: Stop, then Start 5 min later: the Stop posts, and the Start begins a new outing, not a resume.
- Tiny trips (point span): 90 s and 50 m is refused; 90 s and 0.5 km posts; 10 min and 50 m posts (stationary rules of D11 apply); exactly 120 s posts.
- A record written by the old code with `previousStartedAt` still gives today's result.
- The no-resume, no-tiny-trip path publishes exactly what it publishes today.

## PRD

This design PR adds §8 **D18** (resume and tiny trips). The implementation PR, not this one, amends the "Out-of-order Start and Stop (#342)" part of D15 to say that `legStarts` replaces `previousStartedAt`. Update `docs/field-commands.md` (what the operator sees: one post per outing across car restarts; a Start/Stop under 2 min at one spot gets "too brief") and the tracking section of `docs/architecture.md`, so D15 and the operator docs keep describing the live code until the change ships.

## Review and rollout

- This change is on the live delivery path (Stop posts and device replies): Fable reviews the implementation, Opus reviews each task. The final whole-branch review is Fable, with the Codex extra reader.
- Staging check before prod: replay the field-test event sequence (5 Starts, 1 Stop) against staging and confirm one post.
- **Long windows.** One pull now covers `[first Start, Stop]`, which can span days. Before prod, pull a MapShare window of at least 48 h from staging (read-only), and record the point count, the KML size and the Worker CPU time for the parse and the metrics, to show the feed returns the whole window and the Free plan's 10 ms CPU limit (PRD D17) is not hit. `storeTrackRecord` keeps the raw KML in KV, whose value limit is 25 MB: add a size guard that stores the record without the raw KML (and logs it) when the KML is too large, so a long outing never fails the post.
- First real check: the next car trip with restarts.

## Calls made (not decided by the operator)

- **Elapsed for the tiny-trip rule** is the span of the points (the post's duration), checked on the audit data: 5 of 5 stubs refused, 0 of 33 others.
- **State stays in KV** (`track_start:<imei>`); #153 later. (Foreman agreed.)
- **`legStarts` bound** of 24, oldest dropped.
- **An earlier Start while open** stays `ignored`, as today.
- **Approach 1** (outing start plus leg list) over ignoring resumes, because ignoring them brings back the #342 loss.
- **Split before refusal, and the rebase rule** (from the builder check): the split happens right after the window is resolved, and every write rebases against the tombstone.
- **A resume refreshes the notes TTL.** The caps cover the whole outing and rise to 24 notes and 24 post links (Q378 B).
- **A long-window staging pull and a KML size guard** before prod.

## Left to the builder

- Update every place that still says 12 for the caps: `docs/field-commands.md` (the `!note` section), the "each list capped at 12" docstring above `selectSessionEntries` in `src/core/track-notes.ts`, and the cap tests in `tests/track-notes.test.ts` and `tests/note-command.test.ts`.

- Function and type names, and whether `legStarts` lives in the record or beside it.
- How to keep or convert the `previous` path for old records during the 24 h migration.
- The exact log field names beyond those listed.
