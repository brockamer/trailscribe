# Track notes — design (#300)

**Status:** decisions approved by the foreman 2026-12-02 (recorded on #300), including the note limit, the stopped stamp and the stationary rule. Ready for a plan.

## Intent

Track posts read as dry statistics, because the track narrative sees only metrics, sampling quality, places and weather. The operator wants to add context while a tracking session is recording, so the post at Stop Track carries the story of the outing.

## Goals

- The operator can send short public notes during an open tracking session.
- `!post` and `!postimg` posts published during the session also feed the track narrative, and the track post links to them.
- A session with no notes and no posts publishes exactly what it publishes today.

## Non-goals

- Plain text without `!` stays silent-dropped (PRD §8 D10 unchanged). That text includes the operator's messages to family.
- Other commands (`!mail`, `!todo`, `!ai`, `!camp`, `!where`, ...) do not feed the track post.
- No verbatim list of notes in the post.
- `!help` does not change. It lists only the α commands.

## Anti-goals

- Anything that is private today must not become public. `!drop` notes stay private: only `!brief` reads them back, to the device.
- No new env vars, services or dependencies.

## Approaches considered

1. **New verb `!note` (chosen).** Explicit public intent. `!drop` keeps its private meaning.
2. **Reuse `!drop`.** No new verb, but every private note sent during a session would be published without warning. Rejected for privacy.
3. **Both `!note` and `!drop` feed the post.** Same privacy problem as 2. Rejected.

For storage: a dedicated `TS_TRACKS` key, `track_notes:<imei>`, rather than the FieldLog (`fieldlog:<imei>`). The FieldLog is the private `!drop`/`!brief` store, and the AI-generated title of a post has no place there. The per-session key is also easy to clear after a publish.

## Decisions

1. **`!note <text>`.** It is accepted only while a session is open: a `track_start:<imei>` record exists and is not stamped stopped. `handleStopTrack` stamps the record (`stoppedAt`) as soon as it runs, before any branch that can return or throw, and keeps `startedAt` for a re-delivery. After that, `!note` and the post recording treat the session as closed. A new Start Track overwrites the record and opens a fresh session. Without the stamp, a Stop that answered "no breadcrumbs" or "too brief", or a Stop that failed, would leave the record for up to 24h, and a later `!note` would be told "Noted" without reaching a post. The one gap left is a track with no Stop at all (the battery died): notes then say "Noted" for up to 24h and are never used. `docs/field-commands.md` documents it.
   - In a session: store the note, then reply `Noted for the track post (N).`, where N is the number of notes stored for the open session.
   - No open session: store nothing, reply `No open track; note not saved. Use !drop for a private note.`
   - A bare `!note` gets the usage hint `!note needs text. Example: !note crossed the creek at the second bridge`.
   - No LLM call. A zero-token ledger entry with command `note`, like `!drop`.
   - The 13th and later note in one session is refused and not stored: `Track note limit reached (12); note not saved.` Every note the device was told "Noted" about then really feeds the post.
   - N and the limit count only the notes in the open session, meaning `sentAt >= startedAt`. A stale note from an abandoned session counts toward neither.
2. **Posts feed the narrative.** When a `!post` or `!postimg` is published while a session is open, its title and journal URL are stored. A `!postimg` is stored when its post finishes (the callback path). If it finishes after Stop Track, it is not linked. At most 12 posts are stored per session; later ones are not linked.
3. **Narrative input only.** Notes and post titles go into the track prompt. When at least one note or post title is present, a separate system prompt (`SYSTEM_PROMPT_TRACK_WITH_NOTES`) replaces the line that forbids inventing anything. The replacement allows the notes as a source and tells the model to use only what they say. This follows the existing `SYSTEM_PROMPT_POST_WITH_NOTE` / `_NO_NOTE` pattern. With nothing present, the system prompt and the user prompt are byte-identical to today.
4. **Code-built link list.** When posts were stored, the track post body ends with:

   ```text
   ## Posts from this outing

   - [<title>](<url>)
   ```

   Titles have `[`, `]` and `\` escaped. No posts means no section.

   A stationary session (`isStationary(metrics)`) never gets the section, and no setting overrides that. The reason is privacy: PRD §8 D11 omits a stationary session's coordinates because its end fix is a dwelling or a campsite, and the post publishes unattended. Each linked `!post` page carries coordinates at `JOURNAL_LOCATION_PRECISION` (~100 m by default), so a link from the stationary post would re-attach the location that post deliberately hides. Post titles still go into the narrative, since titles carry no coordinates.

5. **Session window by device time.** Each entry stores the device `timeStamp` of the event that created it (`sentAt`). For a `!postimg`, that is the original Garmin event's timestamp, carried on the job record as `sentAt`. Old job records that lack it fall back to `createdAt`. At Stop Track, only entries with `startedAt <= sentAt <= closedAt` are used, where `startedAt` comes from `track_start` and `closedAt` is the Stop Track event's `timeStamp`. A stale entry from an abandoned session falls outside the window.
6. **Bounds.** Each note is cut to 160 characters when stored. The prompt lists notes in time order as `- <M> min: <text>`, where M is the minutes after the session start, under the heading `Notes the operator sent during the session:`. Post titles go under `Posts published during the session:`.
7. **Storage.** One key, `track_notes:<imei>` in `TS_TRACKS`, holds `{ notes: [{ id, sentAt, text }], posts: [{ id, sentAt, title, url }] }`. The TTL is 24h, the same as `track_start`, and it is refreshed on write. Each append is idempotent by `id`, the event's idempotency key, so a Garmin re-delivery stores nothing twice. The store is read-modify-write, with the same single-operator caveat as `fieldlog.ts`.
8. **Clearing.** After the successful Stop Track reply, `handleStopTrack` deletes `track_notes:<imei>`, next to `clearSessionStart`. A duplicate Stop Track delivery short-circuits on the completed `publish_track` checkpoint. A re-delivery after a partial failure reads the store again: the store is cleared only on success, and the narrative and publish are already checkpointed.
9. **Failures are never fatal.** A failure to read or append the store logs a warning and does not stop the `!post`, `!postimg` or Stop Track flow. A `!note` whose append throws replies with the normal error path for a command failure.

## Constraints

- Reply budget: both `!note` replies fit in one SMS.
- `JOURNAL_LOCATION_PRECISION` and the stationary rule are unaffected. Notes carry no coordinates.
- #259 (overlapping Stop Track deliveries) is unchanged by this work.

## Docs

- `docs/field-commands.md`: the `!note` row, and a short "Track notes" section.
- `docs/PRD.md`: §2 command list, the `TS_TRACKS` row in §3, new §8 D15, and the header "Updated" line.

## Left to the builder

- Module and function names, and test file layout (follow `tests/tracking.test.ts` and `tests/p2-05-drop.test.ts`).
- The exact wording of the replacement system-prompt line, within decision 3.

## Acceptance (from #300)

- Notes and post titles sent between Start and Stop for the same IMEI reach the narrative. Entries outside the window are excluded (tested).
- The prompt is bounded. With no notes, the prompt is unchanged (tested).
- Device test: the operator runs it (parked with the foreman).
- `docs/field-commands.md` and the PRD are updated.
