# Long track fetch — design (#361)

Status: approved by the foreman 2026-12-21 (Q1–Q3 yes); built and measured on staging (see Results). Refs #361, #350, PRD §8 D18.

## Problem

#350 refuses a Stop Track whose MapShare KML is over 1 MiB (about 470 fixes). Resume (D18) makes
multi-day outings normal, so long outings get no post. The goal: a Stop of any length posts, with
Worker CPU and memory bounded, and a retry still never posts twice.

## What was measured (2026-12-21)

**MapShare probe** (production feed, read only, 2026-12-16 drive):

- `d1` and `d2` are both inclusive and honour milliseconds. `[00:00, T]` plus `[T, 24:00]` returned
  11 + 18 fixes for a 28-fix day (the fix at `T` came back twice). `d1 = T + 1 ms` excluded it.
- About 2.5 KB of KML per fix, plus a 2.3 KB document header.

**Local cost** (Node 22, real `parsePings` and `computeMetrics`, synthetic 48 h at 30 s = 5,760
fixes, 12.8 MiB; the host was under heavy load, so only the ratios are reliable):

| Step                                                     | Cost                                                 |
| -------------------------------------------------------- | ---------------------------------------------------- |
| `parsePings` (regex, a new `RegExp` per field)           | 640–870 ms                                           |
| Same output, `indexOf` field reader                      | 390–700 ms (same output)                             |
| Scan all placemarks, fully parse every 4th / 12th        | 50–90 ms / 35–42 ms                                  |
| `computeMetrics` on 5,760 fixes                          | 140–170 ms                                           |
| `JSON.stringify` of the raw KML (`track_kml` checkpoint) | 920–1,060 ms                                         |
| `JSON.stringify` of 5,760 fixes as tuples                | 35–60 ms (321 KiB)                                   |
| UTF-8 decode of 12.8 MiB                                 | 200–450 ms wall; 130–260 ms CPU (`process.cpuUsage`) |
| Streamed decode (64 KiB chunks) plus placemark scan      | 140–220 ms CPU                                       |

**The checkpoint record is shared.** `withCheckpoint` keeps every op result in one `idem:<key>`
value. Each later checkpoint on the Stop path (`track_narrative`, `track_ledger`, `track_publish`)
reads and rewrites that value, so a raw KML in `track_kml` is serialised four times, not once.

## Why not time-chunked fetches

Chunking by `d1`/`d2` bounds the memory of one body, but not CPU: every fix is still decoded and
parsed. It also costs one subrequest per chunk, and restarts can chain an outing over several
days. One streamed request gives the same memory bound with one subrequest. Its weakness: it
cannot resume, so a Stop that exceeds the CPU limit fails the same way on every Garmin retry. That
is why the size ceiling (point 5) comes from a staging measurement, not from a guess.

**The CPU floor is the UTF-8 decode** (130–260 ms CPU at 12.8 MiB here), which streaming still
pays. The real Workers Free plan limit is unknown: Stops of 25–49 ms pass today. So a small spike
runs on staging before the full build (see Test). If decode alone fails there, the fallback is to
search the raw bytes for `</Placemark>` and decode only the kept blocks.

## Proposal

1. **Stream the body.** `fetchMapShareKml` is replaced on the Stop path by a reader that pipes
   `res.body` through `TextDecoderStream` and scans complete `<Placemark>…</Placemark>` blocks as
   they arrive. No whole-body string exists, so memory is bounded by one chunk plus the kept fixes.
2. **Thin by stride doubling, while streaming.** Every fix is kept until `TRACK_MAX_POINTS`
   (proposed 2,000) is reached; then every other kept fix is dropped and the stride doubles, so
   from then on only every 2nd (then 4th, …) placemark is fully parsed. Other placemarks get only the time,
   Event, Latitude and Longitude reads. The earliest and latest fixes are always kept. An outing under the cap is unchanged however
   long its window (a sparse multi-day outing is not thinned); a 48-h outing at 30 s keeps 1,440
   fixes (every 4th). Fixes outside `[startedAt, closedAt]` are dropped client-side, and fixes are
   de-duplicated by time and sorted once.
   **Device events are never thinned.** A placemark whose `Event` is not the routine "Tracking
   message received." (for example "Tracking turned on from device.", "Tracking interval
   received.") is kept as an event `[t, text]`, capped at 200. The #339 audit used these.
3. **Faster field reader.** `indexOf` replaces the per-field `RegExp`. A parity test asserts the
   new parser deep-equals `parsePings` on `tests/fixtures/mapshare/pch-2026-05-02.kml` and on the
   synthetic long feed when nothing is thinned.
4. **Checkpoint compact points.** A new op `track_points` stores the kept fixes as tuples
   `[t, lat, lon, alt, velocityKmh, courseDeg, validFix]` (2,000 fixes ≈ 110 KiB), the events,
   and the counts `seen` and `kept`. The post and `pingCount` show `seen` (the real number of
   fixes); metrics use the kept fixes. It replaces `track_kml` for new Stops. Replay of older checkpoints for
   the 48 h an idempotency record lives: a `track_kml` string is parsed as today; a `tooLong`
   marker replays its refusal, shown as "over N". A retry therefore never fetches twice and never posts
   twice (`publish_track` / `track_publish` checkpoints unchanged).
5. **Raise the 1 MiB refusal.** The ceiling becomes a streamed-byte limit set from the staging
   measurement (the target is at least 16 MiB, which covers 48 h at 30 s with margin). Past it the
   reader stops and the Stop is refused with a "Track too long to post (over N points)" reply
   and `track_too_long` log, before any parse of the rest. The staging test runs at the ceiling.
6. **Replace `rawKml` in the track record with the compact points.** The #339 audit
   rebuilt each post's fixes and device events from `rawKml`. The record
   now stores the same tuples and events as the checkpoint, so a later audit can still do that
   (the script needs a small change, which is out of this repo). `track_raw_kml_omitted` goes.
7. **Accepted effect of thinning:** on outings with more than 2,000 fixes, distance and elevation
   gain come from the thinned fixes, so a winding route reads slightly shorter. Below the cap the
   output is unchanged.
8. **Accepted risk:** the stub cannot show whether MapShare itself truncates or times out on a
   real 48-h window at 30-s fixes. A truncated body still posts, from the fixes received.

No new env var, service, dependency or KV namespace; Garmin's HTTP answers do not change. PRD
D18's "KML size guard" paragraph is rewritten to describe the stream, the thinning cap and the
byte ceiling.

## Test

- Unit: parity, thinning (stride doubling, sparse multi-day outing unthinned, last fix kept,
  events never thinned, de-dup, out-of-window fixes dropped), stream split mid-placemark and mid-UTF-8 character, the byte ceiling, replay of all
  three checkpoint shapes, no second publish on retry.
- Staging spike (before the full build): the streamed decode-and-scan alone, at 12.8 MiB and at
  the proposed ceiling, CPU read from the analytics API. It decides the ceiling.
- Staging (acceptance): a 48-h × 30-s synthetic feed served from a temporary stub at
  `MAPSHARE_BASE` (honouring inclusive `d1`/`d2`), journal branch pointed at a missing branch so
  nothing is published (as #350 Test A), `IPC_INBOUND_DRY_RUN=true`. CPU from the analytics API
  (`workersInvocationsAdaptive`, `max.cpuTime`). The stub and all overrides are removed after.

## Questions for the foreman

1. Stream plus thinning in one request, instead of time-chunked fetches (the issue title)?
2. Thinning cap of 2,000 fixes, and a ceiling set from the staging spike (target at least 16 MiB)?
3. A temporary stub Worker on the account (staging only, deleted after) to serve the synthetic
   feed, and a slot for the spike and the acceptance run?

## Results (staging, 2026-12-21)

Dry run, publish refused by a missing journal branch, synthetic feed from a temporary stub (deleted
after). The stub needed the `global_fetch_strictly_public` flag for the test deploy only, because a
Worker cannot fetch another Worker on the same `workers.dev` subdomain.

| Feed                   | Seen  | Kept  | Events | Stop CPU | Wall   |
| ---------------------- | ----- | ----- | ------ | -------- | ------ |
| 48 h at 30 s, 12.3 MiB | 5,759 | 1,441 | 11     | 349 ms   | 22.6 s |
| 62 h at 30 s, 15.8 MiB | 7,399 | 1,851 | 14     | 351 ms   | 25.5 s |

Both requests finished with status success. The ceiling stays at 16 MiB. The Workers Free plan's
nominal 10 ms CPU was not enforced; if it ever is, long Stops fail and the ceiling is the lever.
