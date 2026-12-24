# TrailScribe — Product Requirements Document

**Status:** Signed off 2026-04-22. Phase 0 (scaffolding) shipped 2026-04-24. Phase 1 (α-MVP, six commands end-to-end on production) shipped 2026-04-26 with the prod-traffic close gate (#111) verified 2026-04-27. Phase 2 (eight extended commands + `!postimg`, epic #98) shipped 2026-04-29. Mode B tracking sessions (#168) shipped 2026-05-04, hardening epic #187 work complete 2026-05-18 (closed 2026-09-11). **Current sequence (approved 2026-11-04):** design `!call` (#152), then diagnostics (#301), provider-credit alerts (#272), track notes (#300), and outbound-media design (#285). Paired-phone probes (#284) wait for the phone; incoming-media design (#303) is blocked by those probes. Storage migrations follow concrete requirements. #268 shipped 2026-10-14. The #152 design was approved 2026-11-05; its implementation plan is under review. Shipped plans are archived under `plans/archived/` and `docs/superpowers/plans/archived/`.
**Owner:** Brock Amer
**Updated:** 2026-12-22 (one journal voice, #393: §8 D20, with amendments to D11, D15 and the LLM configuration note; journal posts dated by the local day, #345: §8 D19). Previous: 2026-12-21 (long replies shipped, #336: §1, §2 reply budget, §4 message body, §6 cost suffix, §8 D16 as built; long tracks stream and thin to 2,000 fixes, #361: §8 D18). Previous: 2026-12-18 (track resume and tiny trips shipped, #350: §8 D15 and D18). Previous: 2026-12-17 (track resume and tiny trips, #343: §8 D18). Previous: 2026-12-16 (one-way calls, #152: §8 D13 voice, 8 kHz μ-law audio, 80 s repeat, ring timing; outbound media, #285: §2 reply budget; §3 Cloudflare Images binding; §4 1600-byte limit and `/api/Messaging/Media`; §6 media cost; §8 D16 and D17; §9). Previous: 2026-12-02 (track notes, #300: §2 `!note`; §3 `TS_TRACKS` `track_notes:<imei>`; §8 D15). Previous: 2026-12-01 (provider-credit alerts, #272: §3 scheduled handler and `TS_CACHE` alert keys; §4 Outbound: operator alerts; §6 Cost visibility; §8 D14). Previous: 2026-11-05 (#152 one-way call design approved; D13). Previous: 2026-11-04 (operator-approved roadmap reshape: design-first #152, diagnostics/credits/track notes, split outbound and incoming media, requirement-led storage; §9). Previous: 2026-10-13 (§8 D12 added — job completion by provider webhook; `POST /replicate/callback`; KV `job:<key>` replaces `imgpend:<key>`, #268). Previous: 2026-10-04 (§8 D3 amended to Event Schema V4; §4 schema paragraph). Previous: 2026-10-04 (Garmin specs refreshed to Inbound 3.1.4 and Outbound 2.0.10, #282 — §4 comma-separated `imei` rule, V4 media logging, 1600-char API limit with the code kept at 160; §5 `mediaId` in the idempotency key). Previous: 2026-10-02 (documentation catch-up, #226 and #224 — this header; archived plan paths; §8 Override cost-per-1K corrected; `wrangler.toml` named as the source of ledger pricing); 2026-10-02 (§8 D11, env gate on the webhook path, #212); 2026-10-01 (§LLM configuration — narrative model switched to Opus 5.5, #263; every LLM call sends `max_tokens`, #265); 2026-09-24 (§8 D11 added — published location precision, `JOURNAL_LOCATION_PRECISION`, #223); 2026-09-14 (§6 Cost Model amended — image-path cost ceiling raised to $0.20/image; text-path target and ceiling unchanged. Operator sign-off per CLAUDE.md "PRD is canonical".)
**Scope:** α-MVP (Phase 1) is the canonical scope of this document. Phase 2 (the eight deferred commands) is detailed in `plans/archived/2026-04/phase-2-extended-commands.md`; Phase 3+ referenced here for alignment, not specified in full.

---

## 1. Product Summary

### Problem

Satellite messengers (Garmin inReach) keep off-grid users safe but isolate them from modern digital tools. Users can send 160-character texts; they cannot journal, file tasks, email with context, or leverage AI from the field. Today's workarounds — manual transcription after a trip, terse `OK AT CAMP` messages, entire rest days spent catching up in cafés — destroy productivity and erode the connection that motivates satellite ownership in the first place.

### Product

TrailScribe is an AI-native serverless agent that transforms satellite messages into rich, actionable workflows. From an inReach, a user sends a compact `!command`; TrailScribe receives the webhook, enriches context (location → place name, weather, map links), invokes an LLM where appropriate, performs the action (publish blog post, send email, create task), and replies with a concise confirmation that fits satellite size limits.

### Core value proposition

- **One command** replaces a manual sequence that previously required cell coverage.
- **AI narrative generation** turns GPS + short note into a publishable blog entry.
- **Under $0.05 per transaction for text workflows** — less than a single premium satellite message. Image-bearing commands (`!postimg`) carry a separate ceiling of $0.28/tx to cover a dedicated image-generation call; see §6.
- **Zero configuration in the field** — all integrations pre-wired; no device-side setup during the trip.
- **Bandwidth-respecting** — replies capped at two SMS (≤320 chars) including cost suffix; four question-and-answer commands send one message of up to 1600 bytes (§8 D16).

### Personas (from product decks — canonical)

**Natalie — Field Botanist, Eastern Sierra.** 10–15 days/month at 8k–13k ft, documenting rare plant populations. Uses `!post` for timestamped, geotagged field entries and `!mail lab@university.edu` to enrich specimen-ID requests with coordinates, elevation, and weather. Eliminates 4–6 hrs/trip of post-trip transcription. Her winning outcome: the field journal writes itself.

**Marcus — Expedition Guide, PNW / Alaska / Patagonia.** 8–12 day trips, 6–10 clients. Sends evening `!post` updates that families can follow; uses `!mail ops@company.com` when conditions change. Each update publishes to a private expedition blog. Displaces multiple $0.50 fragmented messages per operational event. Winning outcome: professional-grade client communication from the backcountry.

**Yuki — Solo Bikepacker and Digital Storyteller.** 3–6 week trips through Iceland, Mongolia, Patagonia. Has 45k followers; sponsor income depends on consistency. `!post` publishes a narrative the moment she sees something, with elevation/weather/place name auto-attached. Eliminates café data-entry days. Winning outcome: blog never goes dark.

### Non-goals (MVP)

- No web dashboard, no photo upload, no multi-user/team features, no SOS integration, no voice, no offline-device logic. **Design scope amended 2026-11-04:** #152 explores a one-way real phone call speaking supplied text using ElevenLabs, without recipient listening or transcription; #285 designs useful outbound media using the passed satellite probes; #303 designs incoming paired-phone photos/voice after the remaining #284 probes. The #152 design and its service/configuration/cost scope were approved 2026-11-05 in D13. The media items are design authorizations. New services, providers, fees, dependencies, env vars and cost ceilings still require explicit PRD justification and later sign-off before implementation. §8 D17 (2026-12-16) approves one outbound media use: the `!postimg` image sent to the device.
- No `!where`, `!weather`, `!drop`, `!brief`, `!ai`, `!camp`, `!share`, `!blast` commands during α-MVP. All eight deferred to Phase 2 (see §2 deferrals table and `plans/archived/2026-04/phase-2-extended-commands.md`).
- No Pipedream / n8n / generic deploy. Workers-only for α.
- No non-inReach device support. Architecture is adapter-based; other devices deferred.

---

## 2. MVP Scope

### Commands (α-MVP)

| Command                                       | Purpose                                                                                                                                                                                                         | External calls                                                                             | Owner in decks        |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------- |
| `!post <note>`                                | Journaling. Enriches position → narrative `{title, haiku, body}` → publishes to GitHub Pages journal.                                                                                                           | LLM (OpenRouter), Nominatim (cached), Open-Meteo (cached), GitHub Pages (markdown commits) | Natalie, Marcus, Yuki |
| `!mail (to\|t):_ [(subj\|s):_] [(body\|b):_]` | Enriched email. Long keys (`to:`/`subj:`/`body:`) and short aliases (`t:`/`s:`/`b:`) interchangeable; `subj` and `body` independently optional. Appends coordinates, place name, elevation, weather, map links. | Nominatim (cached), Open-Meteo (cached), Resend                                            | Natalie, Marcus       |
| `!todo <task>`                                | Creates a task in Todoist with GPS + timestamp in note.                                                                                                                                                         | Todoist                                                                                    | Natalie               |
| `!ping`                                       | Health check → `pong`.                                                                                                                                                                                          | —                                                                                          | operational           |
| `!help`                                       | Command summary.                                                                                                                                                                                                | —                                                                                          | operational           |
| `!cost`                                       | Month-to-date request count, tokens, USD.                                                                                                                                                                       | —                                                                                          | operational           |

### Explicit deferrals (with reason)

The eight commands deferred from α-MVP all ship in **Phase 2** (epic #98) — see `plans/archived/2026-04/phase-2-extended-commands.md` for sequencing and per-command acceptance. The "why deferred" column captures why each was _not_ in α-MVP; the "Phase 2 shape" column notes how Phase 2 absorbs the original concern. Earlier versions of this table split these across Phases 2/3/4 by complexity; that split has been collapsed into a single Phase 2 with internal sequencing because the transport boundary (Workers + KV + same orchestrator) is identical for all eight.

| Command / feature  | Deferred to | Why deferred from α                                                                                                                                                                                                                                             | Phase 2 shape                                                                                                                                      |
| ------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `!where`           | Phase 2     | Bandwidth-expensive pure-read; replaces MapShare (user already has). Low marginal value vs. map links in every reply.                                                                                                                                           | Story P2-03; reuses `reverseGeocode`.                                                                                                              |
| `!weather`         | Phase 2     | Referenced in Marcus's deck example; not in the "three commands" summary. Cheap to add post-α once `context` module is real.                                                                                                                                    | Story P2-04; reuses `currentWeather`.                                                                                                              |
| `!drop` (FieldLog) | Phase 2     | Requires persistent FieldLog store. MVP punts structured journaling; unstructured `!post` covers the journaling narrative.                                                                                                                                      | Story P2-05; FieldLog on KV with bounded retention (P2-01). D1 migration stays in Phase 3.                                                         |
| `!brief`           | Phase 2     | Depends on FieldLog + ledger + message history aggregation. Nothing to summarize until `!drop`/`!post` volume exists.                                                                                                                                           | Story P2-06; LLM summarization with overflow-to-email path.                                                                                        |
| `!ai <q>`          | Phase 2     | Large AI replies chunked to SMS is a UX research problem (see radio-llm precedent). MVP embeds AI in `!post`'s narrative where structure is constrained.                                                                                                        | Story P2-07; ≤320 char on device, longer answers route to email via Resend (mirrors `!post`'s overflow pattern).                                   |
| `!camp`            | Phase 2     | Real web search integration is heavy on tokens and latency; fails satellite UX without tight constraints.                                                                                                                                                       | Story P2-08 ships LLM-only first cut with "may be outdated" disclaimer. Real web search is filed as P2-08b follow-up — not blocking Phase 2 close. |
| `!share`           | Phase 2     | Variant of `!mail`; adds contact-book config. Marginal over `!mail` with a manual address.                                                                                                                                                                      | Story P2-10; alias resolution via env-var address book (P2-09).                                                                                    |
| `!blast`           | Phase 2     | Broadcast to groups needs address-book config + multi-recipient error handling. Not blocking MVP.                                                                                                                                                               | Story P2-11; per-recipient send with partial-failure tolerance.                                                                                    |
| Photos / media     | Design (§9) | α proved text workflows first. V4 and outbound satellite media are verified; incoming paired-phone media still needs #284. Sending the `!postimg` image to the device is approved in §8 D17 (Cloudflare Images binding); R2 is still an option, not a decision. | Out of scope for Phase 2.                                                                                                                          |
| Web dashboard      | Post-v1.0   | Trip visualization is a separate product surface. MVP is headless.                                                                                                                                                                                              | Out of scope for Phase 2.                                                                                                                          |

### Added after Phase 2

`!note <text>` is a public note for the open tracking session's post (#300, §8 D15).

### Reply budget (hard contract)

- **Max total reply: 320 characters** (up to 2 messages, paged at 160 chars each). Applies to every command's reply, including `!post` confirmation and `!cost`, except the four D16 commands below.
- If `APPEND_COST_SUFFIX=true`, the `· $X.XX` suffix counts against the budget.
- When coordinates exist, the reply includes Google Maps + MapShare links (counted against budget). Reply body is truncated to fit.
- Longer content (narratives, full help) goes to email/blog, not the device reply.
- **Amended by §8 D16 (2026-12-16, #285):** `!ai`, `!brief`, `!camp` and `!help` reply in one message of at most **1600 UTF-8 bytes** (not characters), with no paging; email only past that. Every other command keeps the 320-character, two-page contract above. Shipped in #336 (2026-12-21).

### Success criteria for α-MVP

- 6 commands work end-to-end with real APIs.
- Per-transaction cost ≤ $0.05 measured across 20 real transactions.
- Delivery success rate ≥ 99% over 50 transactions (excluding Iridium/Garmin outages).
- Idempotency: zero duplicate side-effects on duplicate webhook delivery across 10 intentional-replay tests.
- Budget: month-to-date cost visible via `!cost` and always matches ledger.

---

## 3. Architecture

### Target: Cloudflare Workers + KV (Phase 1)

Endorsed by the deep research report and consistent with the original engineering spec. Workers give us:

- **Serverless idempotency** via KV bindings (no stateful server to manage).
- **Secrets management** via `wrangler secret put` (vs. `.env` leakage risk).
- **Global edge** — cold-start insensitive, suitable for Garmin's near-real-time webhook latency tolerance.
- **Cost model** at MVP scale is effectively $0 infrastructure (Free tier covers expected volume; LLM + email API dominate).

### Layered architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Layer 1 — Inbound Gateway                                      │
│  Cloudflare Worker (Hono) — POST /garmin/ipc                    │
│  also POST /replicate/callback, signed by Replicate (§4)        │
│  also scheduled() every 6 h — provider-credit check (#272)      │
│  • Verify X-Outbound-Auth-Token (static shared secret, D1)      │
│  • Parse Garmin Event Schema V2/V3                              │
│  • Enforce IMEI allowlist                                       │
│  • Idempotency check (KV) — short-circuit on duplicate          │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│  Layer 2 — Command Processor                                    │
│  parseCommand(freeText) → ParsedCommand                         │
│  • Salvaged from pre-rewrite src/agent/grammar.ts (bugfixed)    │
│  • Typed discriminated union                                    │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│  Layer 3 — Orchestrator                                         │
│  Dispatch by command type → pipeline                            │
│  • Partial-failure checkpoints (KV state per sub-op)            │
│  • Budget check against ledger before expensive ops             │
│  • Accurate token accounting via LLM usage field                │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│  Layer 4 — Tool Adapters                                        │
│  • narrative.ts      (LLM via OpenRouter, JSON → t/h/b)         │
│  • mail/resend.ts    (Resend API)                               │
│  • todoist.ts        (Todoist REST API)                         │
│  • publish/github-pages.ts  (GitHub Contents API)               │
│  • geocode.ts        (Nominatim, cached 24h)                    │
│  • weather.ts        (Open-Meteo, cached 1h)                    │
│  • garmin-ipc-inbound.ts (POST /api/Messaging/Message)          │
└─────────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────┐
│  Layer 5 — Outbound Reply                                       │
│  Garmin IPC Inbound /api/Messaging/Message (X-API-Key auth)     │
│  α: on failure, log degraded_reply (no email-fallback per D9)   │
└─────────────────────────────────────────────────────────────────┘
```

### KV namespaces

| Binding          | Purpose                                                                                                                        | Key pattern                                                                                                                                                                         | TTL                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `TS_IDEMPOTENCY` | Message record per composite key (§5), with op-level checkpoints inside it; job record for provider-callback completion (#268) | `idem:<key>` / `job:<key>`                                                                                                                                                          | 48h                                                                 |
| `TS_LEDGER`      | Monthly and daily usage (req count, tokens, USD; separate image bucket)                                                        | `ledger:<YYYY-MM>` / `ledger:<YYYY-MM-DD>`                                                                                                                                          | monthly — / daily 8d                                                |
| `TS_CONTEXT`     | Per-IMEI rolling window (last 5 positions/messages); FieldLog for `!drop` / `!brief`                                           | `ctx:<imei>` / `fieldlog:<imei>`                                                                                                                                                    | 30d                                                                 |
| `TS_CACHE`       | Geocode + weather cache; Replicate webhook signing secret (#268); provider-credit alert mutes (#272)                           | `geo:<lat:4>:<lon:4>` / `wx:v2:<lat:2>:<lon:2>` / `replicate:webhook-secret` / `alert:credit-low:openrouter` / `alert:credit-refused:<provider>` / `alert:credit-warned:<provider>` | geo 24h / wx 1h / secret: none / alert: low none, refused/warned 7d |
| `TS_TRACKS`      | Mode B tracking-session state and published-session records; per-session `!note` text and post links (#300)                    | `track_start:<imei>` / `track_interval:<imei>` / `track_event:<imei>:<ms>:<mc>` (#346) / `track:<imei>:<sessionId>` / `track_notes:<imei>`                                          | 24h / 24h / 7d / 365d / 24h                                         |

### Phased evolution (for alignment beyond α)

- **Phase 2 — Extended commands + `!postimg`.** Ship the eight α-deferred commands (see §2 deferrals table) **and `!postimg`** (image-augmented journal post; folded in 2026-04-28 from #125). Plan: `plans/archived/2026-04/phase-2-extended-commands.md`; epic #98. Single-operator scope. Storage stays on KV; FieldLog is per-IMEI bounded list (P2-01). Address book is env-var JSON. One new external dependency: an image-gen provider (Replicate Flux schnell locked for the first cut; provider-upgrade decision filed as P2-18b conditional on field-quality assessment — since swapped to `flux-2-max`, #235). Complete 2026-04-29.
- **Storage migration (Phase 3, epic #99; Backlog).** Candidates remain `TS_IDEMPOTENCY` → Durable Object (#153, serialized replay-storm handling), `TS_CONTEXT` and FieldLog → Durable Objects (#154, consistency for rapid message sequences), and `TS_LEDGER` → D1 (#155, queryable analytics). Pull migrations against concrete requirements, with no fixed #155 → #153 → #154 sequence. #153 and pending-operation work #259 are Medium; pull a specific duplicate-prevention prerequisite if #152 design needs one. The full storage epic is not a call-design gate. `monthlyTotals` already reads one monthly KV rollup key; provider-credit alerts (#272) do not require D1. `TS_CACHE` stays on KV; Queues remain deferred.
- **Current design work (§9).** #152 designs one-way text-to-phone calling using ElevenLabs. #285 designs useful outbound media; #303 designs incoming paired-phone photos/voice, blocked by #284. The Cloudflare Images binding is approved for one use (§8 D17); R2 remains an option to evaluate, not an approved addition. Image generation (`!postimg`, #125) shipped in Phase 2 and commits binary images directly into the journal repo without R2. No new service, provider or implementation is approved by this sequencing change.

### Tech stack (α)

- **Runtime:** Cloudflare Workers
- **Language:** TypeScript (strict, ESM)
- **HTTP framework:** Hono (portable across Workers/Node/Bun; replaces Express from existing code)
- **Validation:** zod (env schema, request body validation)
- **Testing:** Vitest + Miniflare (replaces Jest — Workers-native)
- **Build/Deploy:** Wrangler via the `.github/workflows/deploy-cloudflare.yml` GitHub Action
- **Image transform:** Cloudflare Images binding (`IMAGES`), for the `!postimg` device image only (§8 D17; not yet in `wrangler.toml`)

### Salvaged from existing repo

Per Verdict B in onboarding (preserved). The source paths on the left are from the pre-rewrite repo and no longer exist.

- `src/agent/grammar.ts` → `src/core/grammar.ts` (subset commands; fix `!mail subj` regex)
- `ParsedCommand` discriminated union → `src/core/types.ts`
- `src/tools/links.ts` → `src/core/links.ts`, deleted in #95 (Google Maps links are built inline in `src/core/commands/where.ts`, `share.ts` and `blast.ts`; MapShare URLs come from `MAPSHARE_BASE` + `MAPSHARE_KEY`)
- Zod env-schema pattern → `src/env.ts` (expanded)
- All `docs/*` (updated for Workers target; n8n/Pipedream docs move to `docs/archive/`)
- Wiring diagram (update to show Workers instead of generic "webhook")

### Rebuilt (per Verdict B)

Every `src/tools/*.ts`, `src/runtime/*.ts`, `src/http/*.ts`. CI workflow. Pipedream/n8n/Workers examples (the Workers example becomes the canonical `src/index.ts`).

---

## 4. Transport

### Inbound: Garmin IPC Outbound webhook → Cloudflare Worker

**Authoritative source:** Garmin IPC Outbound Developer Guide v2.0.12 (2026-12-02). Its schema V5 adds only `serverTimestamp` (when Garmin received the message); the tenant stays on V4 (#392).

**Endpoint:** `POST https://trailscribe.<subdomain>.workers.dev/garmin/ipc`

**Schema version: V4 since 2026-10-04 (D3 amended; V2 for α).** Original α rationale: simplest payload, covers all fields we need (`imei`, `messageCode`, `freeText`, `timeStamp`, `point{latitude,longitude,altitude}`, `addresses`, `status`). V3 adds only `transportMode` (satellite|internet); not worth the cost of having to handle two schemas at once. V4 adds media — deferred with photos. **We will configure Portal Connect for V2; code will tolerate V3/V4 fields if present.** _The production tenant was found on V4 on 2026-10-04 and D3 now says V4 (§8)._ Routing ignores them; a V4 media event logs `media_event` (`mediaType`, `mediaId`, decoded byte length, transcription length, `messageCode`, `transportMode` — never the bytes or the transcription text), and `mediaId` replaces the text in the idempotency key (§5) (#282).

**Request contract (Garmin → us):**

- `Content-Type: application/json`
- Body = `{ "Version": "2.0", "Events": [ <event>, ... ] }` — array may have >1 event
- We parse each event in the array independently; a failure on one event does not fail the others
- Response: **200 OK** (with body `"ok"`), with one exception below. Anything else triggers Garmin's retry cycle (2/4/8/16/32/64/128s, then 12h pauses × 5 days → suspension). We do NOT want Garmin to retry for application-level errors; internal errors are swallowed, logged, and reported to the device via IPC Inbound reply.
- **The one exception: 503 for a Stop Track whose lease is live** ([#259](https://github.com/brockamer/trailscribe/issues/259)). The handler for a Stop Track (mc 12) runs under a lease marker, `track_lease:<key>` in `TS_IDEMPOTENCY` with a 120 s TTL, written before the handler and deleted when it ends. A delivery of the same event that finds the marker live gets **503** and logs `stop_track_lease_busy` (warn, with `key` and `leaseAgeMs`); the rest of the envelope is still processed. A 200 there could lose the post: Garmin re-delivers only after it gives up on the first request, Cloudflare may cancel that request when the client disconnects, and a cancelled request never deletes its marker. With 503, Garmin's retry is the control, as on `/replicate/callback`. The TTL bounds the 503s to about 3 minutes (120 s, plus up to 60 s of KV's default read caching), far from the 5-day suspension; the first retry after it finds the record completed (no-op) or resumes from the checkpoints (§5). 120 s covers Garmin's give-up (about 71 s, inferred and not measured as a re-delivery) plus the 30 s `waitUntil` grace, under which the handler also runs. If Garmin holds a connection longer than the TTL, the lease expires mid-run and a re-delivery can overlap it, as before #259. Every event that is neither free text (mc 3) nor a Stop Track is marked completed after dispatch, with a single KV write, so a re-delivered 503 envelope replays them as no-ops (a replayed Start Track cannot reopen a session the Stop closed). Every other path, every other message code included, answers 200. The lease is best-effort: KV is eventually consistent and has no compare-and-set, so two requests can still both miss each other's marker. It narrows the overlap window and does not close it; a Durable Object per IMEI (#153) is the durable fix. A stale read after the delete costs one more retry, bounded by the TTL.

**Auth (inbound):**
Garmin's IPC Outbound supports two auth modes per their docs:

1. **OAuth bearer** — Garmin calls customer's OAuth server, obtains token, includes in header. Requires running an OAuth endpoint.
2. **Static token** — customer provides a fixed token via Portal Connect; Garmin sends it in HTTP headers on every POST.

**Decision: static bearer token.** Rationale:

- OAuth adds an endpoint to build and a cert to rotate for zero security gain at MVP scale.
- Static token is a strong random secret stored in Wrangler Secrets (`GARMIN_INBOUND_TOKEN`).
- We verify `Authorization: Bearer <token>` on every POST; missing/mismatched → 200 OK with logged warning (to avoid triggering retry cascade on attacker probing) but short-circuits before any processing.

**⚠️ Conflict with task prompt:** You asked for HMAC on inbound. Garmin does not support HMAC signatures on IPC Outbound — the options are OAuth or static token. **Recommend static token for MVP** (swap to OAuth later if we need rotation automation). If you require HMAC behavior, we'd have to proxy Garmin's webhook through a second gateway we control — added complexity without materially different security properties.

**IMEI allowlist (defense-in-depth):**
Even with a valid token, we verify incoming `imei` is in `IMEI_ALLOWLIST` env var. Single-operator MVP has exactly one IMEI. Reject silently (200 OK) on miss. Since Outbound v2.0.9, a message sent via Internet from an account with several devices carries every account IMEI in `imei`, comma-separated. The event is accepted when at least one listed IMEI is allowlisted; the first allowlisted one becomes the sender and reply recipient (decision on #282 — the allowlist is defense in depth behind the token).

### Inbound: Replicate completion callback (`POST /replicate/callback`)

Replicate completion callback — authenticated by Replicate's Standard-Webhooks signature, not by the Garmin token. Added for `!postimg` (#268, §8 D12). Replicate calls `POST /replicate/callback?key=<idempotency key>` once, when a prediction reaches a terminal state. The Worker reads the raw body once, checks the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers (HMAC-SHA256 with the account signing secret, timestamp within 300 s), then matches the prediction id against the job record and finishes the post inside `waitUntil`. Unlike `/garmin/ipc`, this route does not always answer 200, because Replicate's retries are the control: **413** for a body over 256 KiB, **401** for a missing or bad signature, **503** when the Worker should be asked again (the signing secret could not be fetched, the job record is not visible yet, or the env check fails), **200** for everything else, including a duplicate, an unrelated prediction and a body that is not a prediction. Design: `docs/superpowers/specs/archived/2026-10/2026-10-13-async-postimg-replicate-webhook-design.md`.

### Outbound: Cloudflare Worker → Garmin IPC Inbound

**Authoritative source:** Garmin IPC Inbound Developer Guide v3.1.4 (2026-09-01).

**Endpoint:** `POST https://{tenant}.inreachapp.com/api/Messaging/Message` (IPCv2) or `https://{tenant-base}/IPCInbound/V1/Messaging.svc` (v1). We target **IPCv2** (`Messaging/Message`).

**Auth:** `X-API-Key: <key>` header. Key generated via explore.garmin.com Settings → Portal Connect → Inbound Settings → V2 Setup → New API Key; default expiry 6 months. Stored in `GARMIN_IPC_INBOUND_API_KEY`.

**Request body:**

```json
{
  "Messages": [
    {
      "Recipients": ["<15-digit IMEI>"],
      "Sender": "trailscribe@<domain>",
      "Timestamp": "/Date(1666666666000)/",
      "Message": "<≤160 chars>"
    }
  ]
}
```

**Critical limits:**

- **Message body: at most 1600 UTF-8 bytes; 160 characters on the paged path.** Inbound v3.1.1 made 160 the API maximum (422 `InvalidMessageError` on overage); v3.1.2 raised it to 1600. **The 1600 limit counts UTF-8 bytes, not characters** (#285, 2026-12-15): a 1616-byte message reached the device cut to its first 1600 bytes while the API returned 200 with `count: 1`, and an exactly-1600-byte message arrived whole. Satellite probes in #284 delivered 300 and 1600 ASCII characters as one intact device message each. §8 D16 (shipped in #336) sends one message of up to 1600 bytes for `!ai`, `!brief`, `!camp` and `!help`; every other reply keeps 160-char paging and the ≤320-char contract. `sendReply` refuses any message over 1600 UTF-8 bytes, because Garmin would cut it silently.
- **Reply budget: 320 chars total** (except the D16 commands) → we send **two messages** per reply when content exceeds 160. Reply builder pages content; each page gets a `(1/2)` / `(2/2)` suffix to preserve integrity across out-of-order delivery.
- **Timestamp:** `/Date(ms)/` format, must be now-ish (not future, not before 2011).
- **Response:** `{ "count": N }` on 200 OK. Error responses carry `{ Code, Message, Description, URL, IMEI }`.

**Media (§8 D17, approved 2026-12-16, not yet built):** `POST {base}/api/Messaging/Media`, multipart/form-data with `Recipients`, `Sender`, `Message` (a caption, at most 160 characters), `Timestamp` and the binary file as the part named `Media`. Images: AVIF, YUV444, at most 1080×1080 and 1 MB. JSON and data-URI bodies return 422 (#284). The device opened 8-bit (#284) and 10-bit (#285 P2) YUV444 AVIF.

**Reply-delivery failure.** Per D9 (§8), email-fallback to the device is **permanently skipped** under the single-operator assumption (`plans/archived/2026-04/phase-2-extended-commands.md`). If IPC Inbound returns 5xx/429 after 3 retries with exponential backoff, we write a ledger entry `reply_delivery: failed` and return 200 OK to Garmin. Side effects (blog post, email, task) still persist — only the reply confirmation failed. Surfaced via `!cost` and log inspection.

### Outbound: operator alerts

Two things raise an alert (#272, §8 D14). A Cloudflare cron, `scheduled()` every 6 hours at 00, 06, 12 and 18 UTC, reads the OpenRouter key limit with `GET /api/v1/key` and alerts once when it falls under `LOW_WATER_USD` ($5). A provider adapter that sees a credit refusal (OpenRouter 402, or 403 on credit, budget or limit; Replicate 402) or the Replicate under-$10 warning (429) during a command reports it, and the alert is raised once per incident. Each alert is one email to the `alerts` alias in `ADDRESS_BOOK_JSON` and one inReach message to every IMEI in `IMEI_ALLOWLIST`. Alerts are sent from production only; elsewhere `credit_alert_suppressed` is logged.

Mutes live in `TS_CACHE` (§3): a low alert re-arms when the balance is back at $5 or more, a refusal is muted until the next success from that provider (7-day backstop), and a warning is muted for 7 days. Call-time sends run in `waitUntil`, so neither the Garmin webhook answer nor the Replicate callback answer waits for them. Operator guide: `docs/credit-alerts.md`. Design: `docs/superpowers/specs/2026-12-01-provider-credit-alerts-design.md`.

### Retry / failure handling

- **Inbound-from-Garmin:** we never NACK for app errors (would cascade retries). We 200 OK and surface errors to the user via IPC Inbound reply (e.g., `"Error: Todoist auth failed"`). The only non-200 is the Stop Track lease 503 (§4 Response, #259), which asks for a retry while the same event may still be running; it is not an error report. The 503s use Garmin's retry steps (2–128 s, about 254 s in total). A stale lease from a cancelled request costs about four of them; if two more runs are also slow or cancelled, the steps run out and the next attempt comes after Garmin's 12 h pause. The post is then late, not lost.
- **Outbound-to-Garmin (IPC Inbound):** 3 retries with backoff 1s/4s/16s. After failure, log `reply_delivery: failed` to the ledger and return 200 OK upstream (no email-fallback in α — per D9). Side effects already persisted; only the reply confirmation is lost.

### Garmin Professional tier requirement

**⚠️ PREREQUISITE.** IPC Outbound + Inbound are Professional/Enterprise features only. Consumer inReach plans do not expose these APIs. This gates the entire architecture. If user does not have a Professional account, we must fall back to **Cloudflare Email Workers** as the inbound path (Garmin can forward device messages to an email, which CF Email Workers can ingest). This is a strict decision point — see §8.

---

## 5. Idempotency Spec

### Why this matters

Garmin's retry schedule is 2/4/8/16/32/64/128 seconds on non-200 response, then 12-hour pauses × 5 days. Users manually retry on slow replies. LLM/Resend/Todoist/GitHub Pages are all side-effect-bearing — a duplicate blog post or duplicate email is a real UX failure and real dollar cost (duplicate LLM call ≈ $0.03).

### Idempotency key derivation

```
idempotency_key = sha256( imei || ":" || timeStamp || ":" || messageCode || ":" || content_hash )
  where content_hash = sha256( "media:" + mediaId )         on a V4 media event
                     = sha256( freeText || payload || "" )   otherwise
```

- `timeStamp` is Garmin's milliseconds-since-epoch — deterministic per device transmission.
- `messageCode` distinguishes Position Report (0) from Free Text (3); prevents accidental collisions across event types.
- `content_hash` covers `freeText` (most events) and `payload` (binary) — a device never re-sends identical content at identical timestamp unless it's a retry. A V4 media event hashes its `mediaId` GUID instead, so the multi-megabyte `mediaBytes` is never hashed (#282).
- `imei` is the single sender resolved from the allowlist (§4), never the comma-separated list.
- No `msgId` field exists in Garmin's schema — the composite above replaces what the deep research called "message_id".

### Storage

- **KV key:** `idem:<idempotency_key>`
- **TTL:** 48 hours. Covers Garmin's 5-day worst-case? No — but Garmin's retry cycle only aggressively retries for the first ~4 minutes (128s back-off plateau); after that, pauses are 12h. The 48h window covers 100% of fast-retry cases and ~95% of user manual retries. A later deduplication is acceptable — a 72h-old message re-delivering is so rare we can log-and-proceed. **Trade-off:** TTL too long → KV cost. Too short → dupes. 48h is a pragmatic middle.

### Message lifecycle

Each event traverses:

```
received → processing → (per-op) checkpoints → completed | failed
```

- On receipt: write `idem:<key> = { status: "processing", receivedAt }` with TTL 48h.
- On each sub-op completion (e.g., `narrative_generated`, `blog_published`, `reply_sent`), overwrite with `{ status, <op>: true, ... }`.
- On final completion: `{ status: "completed", completedAt }`.
- On failure: `{ status: "failed", error, failedAt, completedOps: [...] }`.

### Partial-failure recovery

If the same webhook replays after partial completion:

- Read `idem:<key>`. If `status="completed"` → 200 OK, noop, send no new reply.
- If `status="processing"` or `"failed"` → consult completed sub-ops. Skip already-done ops, retry remainder.
- Example: `!post` completed `narrative_generated` + `blog_published` but failed on `reply_sent`. On replay, skip narrative + blog, only retry reply. Prevents duplicate blog posts / duplicate LLM calls.
- A Stop Track (mc 12) re-delivery that finds the event's lease live (`track_lease:<key>`, 120 s TTL) is answered 503 so Garmin retries it (§4 Response, #259). After the TTL, a retry resumes from the checkpoints above.
- A deferred command (§8 D12) ends the Garmin request without a reply and without completing the record. While its `job:<key>` record exists, a replay of the same event is skipped (`concurrent_replay_skipped`), so a second paid provider job is never started. The callback sends the reply, completes the record and deletes the job record.

### Guarantees

- **At-least-once for outbound side-effects** (reply delivery) because we accept best-effort and log degraded replies.
- **At-most-once for expensive side-effects** (LLM calls, blog publishes, email sends, task creation) via op-level checkpoints.
- **Exactly-once** is a Phase 3 target (Durable Objects give strong consistency; epic #99). KV's eventual consistency is acceptable through Phase 2 at single-operator volume (<1 msg/second).

### Cost of idempotency

~$0.00001 per message in KV ops. Trivial vs. the $0.03 cost of a single duplicate LLM call. Pays for itself on the first prevented duplicate.

---

## 6. Cost Model

> **Amended 2026-09-14** (operator sign-off, per CLAUDE.md "PRD is canonical. No scope creep without PRD update + sign-off"): the image-generation cost ceiling is raised to **$0.20 per image**, replacing the original flat $0.05/tx figure for image-bearing commands. Text-path commands are unaffected — their target and hard ceiling are unchanged.

### Text-path target: <$0.05 per transaction, $0.03 typical

Applies to `!post`, `!mail`, `!todo`, `!ping`, `!help`, `!cost`, and every other command whose external calls are LLM-text-only or free (`!where`, `!weather`, `!drop`, `!brief`, `!ai`, `!camp`, `!share`, `!blast`).

### Image-path target: <$0.23 per transaction; hard ceiling $0.28

Applies to `!postimg` and the planned `!snapimg` (#150). These run the same narrative LLM call as `!post` **plus** an image-generation call, so they get their own budget rather than inheriting the text-path number.

**Arithmetic.** The figures are derived additively, not by scaling the text-path ratio — scaling the total would imply the image component itself could drift above the authorized cap, which it may not:

| Component            | Typical   | Hard ceiling                      |
| -------------------- | --------- | --------------------------------- |
| Image generation     | —         | **$0.20** (authorized cap, fixed) |
| Narrative LLM call   | $0.03     | $0.08                             |
| **Image-path total** | **$0.23** | **$0.28**                         |

The $0.20 image cap is a ceiling on the _provider price of the configured model_, not a runtime gate — see the enforcement note below.

**Enforcement status.** No code path compares a dollar amount against any of these figures. The only runtime spend gate is `DAILY_TOKEN_BUDGET` (`src/core/budget.ts`), which counts **LLM tokens**, and image generation consumes none — so image spend is governed by model selection and by the job-record lease (§8 D12: while a `job:<key>` record exists, a Garmin re-delivery cannot buy a second image), not by a ledger gate. `IMAGE_COST_PER_CALL_USD` is a bookkeeping rate used to record cost for `!cost`; it caps nothing. Every figure in this section is a design target enforced by review, not by the running Worker.

### Outbound media to the device (§8 D17)

Sending the `!postimg` image to the device adds $0 per transaction. The Cloudflare Images binding is free for 5,000 unique transformations a month; past that it returns error 9422 and charges nothing, and the image step fails soft. Satellite photo and voice messages are unlimited on the operator's inReach Flex Premier plan (confirmed 2026-12-15). No ledger entry is written for the transform.

### Per-command cost breakdown (estimated)

| Command | LLM          | Publish/Email         | Todoist   | Nominatim   | Open-Meteo  | CF Infra | **Total**        |
| ------- | ------------ | --------------------- | --------- | ----------- | ----------- | -------- | ---------------- |
| `!post` | $0.020–0.030 | $0 (GitHub Pages)     | —         | $0 (free)   | $0 (free)   | $0.001   | **$0.021–0.031** |
| `!mail` | —            | $0 (Resend free tier) | —         | $0 (cached) | $0 (cached) | $0.0005  | **~$0.001**      |
| `!todo` | —            | —                     | $0 (free) | —           | —           | $0.0002  | **~$0.0002**     |
| `!ping` | —            | —                     | —         | —           | —           | $0.0002  | **~$0.0002**     |
| `!help` | —            | —                     | —         | —           | —           | $0.0002  | **~$0.0002**     |
| `!cost` | —            | —                     | —         | —           | —           | $0.0002  | **~$0.0002**     |

Image-bearing commands sit on the separate image-path budget above:

| Command    | LLM          | Image gen       | Publish           | CF Infra | **Total**                         |
| ---------- | ------------ | --------------- | ----------------- | -------- | --------------------------------- |
| `!postimg` | $0.020–0.030 | ≤$0.20 (capped) | $0 (GitHub Pages) | $0.001   | **≤$0.23 typical, $0.28 ceiling** |

The LLM column is the original α estimate. Measured on Opus 5.5 (2026-09-30, #263): about $0.012 per `!post` narrative and $0.021 per track narrative (§LLM configuration).

**Headline:** on the text path `!post` dominates cost, and non-AI commands are effectively free. On the image path the image-generation call dominates by an order of magnitude, so model selection — not prompt length — is the cost lever.

### LLM configuration

> Per issue [#31](https://github.com/brockamer/trailscribe/issues/31), the AI layer routes through **OpenRouter** rather than OpenAI directly. OpenRouter exposes one HTTPS API and one API key while letting us pick any model from many providers — same OpenAI-compatible request/response shape, different base URL and auth header. Lets us swap models without code changes.

- **Model:** `anthropic/claude-opus-5.5` (OpenRouter format `<provider>/<model>`), per [#263](https://github.com/brockamer/trailscribe/issues/263). It replaced `anthropic/claude-sonnet-4-6`, which kept writing specifics the prompt forbids: terrain absent from the data (chaparral, the Owens Valley, cypress on a bluff) and, on track posts, reading "tracking session" as animal tracking. Opus 5.5 kept to the caption and data in a comparison through the Worker's own `generateNarrative` on 2026-09-30. Sonnet 4.6 had itself replaced the brief `openai/gpt-5-mini` direction (2026-04-22 → 2026-04-25).
- **Reasoning tokens.** Opus 5.5 is a _reasoning model_, and OpenRouter will not disable its reasoning (`HTTP 400: Reasoning is mandatory`). Its hidden reasoning tokens count against `max_tokens` — the failure class that removed `openai/gpt-5-mini` on 2026-04-25, when P1-21 burn-in showed it spending _all_ completion tokens on chain-of-thought and returning empty content. Opus 5.5 differs in degree: it spends a bounded 180–560 reasoning tokens per narrative call, so the caps are sized for that — `max_tokens` 2000 for `!post`/`!postimg` (largest observed completion 725) and 3000 for track posts (largest observed 974, and a full 3,000-character body adds about 750; since D20 the asked length is 1,200 characters, and the schema check still accepts 3,000). At the old 600 cap, 3 of 16 calls ended `finish_reason: length` and failed as non-JSON. **Do not lower these caps.** No `reasoning` parameter is sent: `effort: "low"` removes the reasoning tokens but weakens the output, and it turns thinking on for Sonnet 4.6, which would break a rollback that changes only `LLM_MODEL`.
- **Every LLM call sends `max_tokens`** ([#265](https://github.com/brockamer/trailscribe/issues/265)). Without one, OpenRouter reserves credit for 65,536 completion tokens (about $1.31 on Opus 5.5) before it runs the call and returns `HTTP 402` when the prepaid balance is lower, though a real answer costs under a cent. The free-text commands send 3000 for `!ai` (a long-form answer measured 1,733 completion tokens, 615 of them reasoning; long answers overflow to email) and 2000 for `!camp` and `!brief` (largest measured 465 and 604). The reservation is then $0.04–$0.06. A cut-off answer is still delivered and logs `llm_finish_reason` (below).
- **A provider content filter is retried once** ([#270](https://github.com/brockamer/trailscribe/issues/270)). About 1 in 20 identical, benign `!brief` requests on Opus 5.5 came back `finish_reason: content_filter` (`native_finish_reason: refusal`, Anthropic's safety classifier) with no content, and was billed (measured 2026-10-04). `chatCompletion()` retries such an answer once for every caller and reports the usage of both attempts to the ledger. A second block reaches the device as a reply naming the filter (`!ai`, `!camp`, `!brief`) or as the post or track failure message. Every finish other than `stop` logs one `llm_finish_reason` warn line with the caller label, `finish_reason`, `native_finish_reason`, `max_tokens`, `completion_tokens` and the attempt number.
- **Cost and time (measured 2026-09-30):** about $0.012 per `!post` narrative and $0.021 per track narrative; about 1,100 tokens per `!post` call; narrative latency median 8.8 s.
- **Rollback:** set `LLM_MODEL` to `anthropic/claude-sonnet-4-6` and `LLM_INPUT_COST_PER_1K` / `LLM_OUTPUT_COST_PER_1K` to `0.003` / `0.015` in all three `wrangler.toml` blocks. Nothing else; the raised caps are harmless on a non-reasoning model. The ledger records OpenRouter's `usage.cost` either way, so the two rates only keep the fallback estimate correct (#162).
- **Output mode:** JSON mode with schema `{ title: string ≤60ch, haiku: string ≤80ch, body: string ≤500ch }`.
- **Prompt:** Concise system prompt with explicit length directives ("Respond in under 150 tokens", "haiku must be exactly 5-7-5").
- **Target token use:** the α target was ≤300 tokens per `!post` narrative (prompt + response) on a non-reasoning model. On Opus 5.5 a call measures about 1,100, reasoning tokens included (above, #263); the daily budget (§8 D4) and `ESTIMATED_POST_TOKENS` use that figure. **Design assumes the narrative-LLM cost remains under $0.05/tx, with a hard ceiling of $0.08 for the narrative call on either path (§6); alert if drift above $0.03 sustained.**
- **Ledger pricing — OpenRouter's `usage.cost` is the source** ([#162](https://github.com/brockamer/trailscribe/issues/162)). Every non-streaming OpenRouter response carries `usage.cost`, the USD actually charged, with no request flag (probed 2026-10-04 on Opus 5.5, plain and JSON mode). The ledger records that figure. The two env rates, `LLM_INPUT_COST_PER_1K` and `LLM_OUTPUT_COST_PER_1K` in the three `[vars]` blocks of `wrangler.toml`, are now an **estimate only**: the ledger uses them when a response has no valid `usage.cost` (a direct-provider `LLM_BASE_URL`, or a filtered attempt plus retry where one of the two lacks it). Each LLM call logs one `ledger_cost` line with `cost_source` (`actual` or `estimate`), `usd_cost` and `estimate_usd`, so a gap between the two shows in Workers Logs. On 2026-10-04 the two agreed exactly (list price, `provider: "Claude Platform on AWS"`, no cached tokens). They can diverge when OpenRouter routes to a provider with a different price, when prompt caching discounts input tokens, or when the provider changes its price. Reasoning tokens are already inside `completion_tokens`, so they are not a source of drift. Keep the env rates current anyway, from the provider's pricing page, so the fallback and the logged estimate stay meaningful. Under BYOK (a provider key held at OpenRouter) `usage.cost` would be OpenRouter's fee only; TrailScribe does not use BYOK. Values quoted in this document are a recipe (the rollback above) or a dated record of what a past commit pinned (§8 Override), never the current rate — read that from `wrangler.toml`.

### Token accounting (ground truth)

- Read `usage.prompt_tokens` and `usage.completion_tokens` from the LLM response (OpenRouter mirrors the OpenAI response shape). **Never use character-count proxies** (as existing code does).
- Read `usage.cost` for the USD charged (#162); the env-rate estimate is the fallback when it is absent (§LLM configuration).
- Ledger records: `{ command, timestamp, prompt_tokens, completion_tokens, usd_cost, command_tags }`.
- Monthly rollup via `ledger:<YYYY-MM>` KV key.

### Daily budget enforcement

- `DAILY_TOKEN_BUDGET` env var (integer, 0 = unlimited).
- Before `!post` dispatches to the LLM, orchestrator checks today's token total. If `tokens_today + estimated_prompt > budget`, the command returns `"Daily AI budget reached. Retry tomorrow or raise DAILY_TOKEN_BUDGET."` and does NOT call the LLM.
- Non-AI commands (`!mail`, `!todo`, etc.) are not budget-gated — they have trivial cost.
- **My recommended default:** `DAILY_TOKEN_BUDGET=50000` (≈ 45 `!post` narratives/day at the measured ~1,100 tokens each (Opus 5.5); kept at 50,000 by [#263](https://github.com/brockamer/trailscribe/issues/263)). You'll want to set this with real numbers after one week of usage data.

### Reply cost suffix

- `APPEND_COST_SUFFIX=true` appends ` · $X.XX` (≤9 chars) to every reply.
- Suffix counts against the 320-char reply budget, or against the 1600 bytes of a D16 long reply (those commands reserve 16 bytes for it and send the answer to email when it would not fit).
- Recommended: **false** for α (saves 9 chars on every reply), add later after user feedback.

### Cost visibility

- `!cost` reply format: summary line followed by an optional per-command breakdown when any command has non-zero LLM cost (#173).
  - Summary only (no LLM cost yet): `"0 req · 0.0k tok · $0.00 (since 2026-04-01)"`.
  - With breakdown: `"2 req · 3.2k tok · $0.46 (since 2026-04-01)\npost $0.30 · track $0.16"` — second line is alphabetical by command, $0-cost commands filtered out. Both lines fit comfortably inside the 320-char reply budget.
- Provider-credit alerts (#272, §8 D14): alerts track provider balances, separate from `DAILY_TOKEN_BUDGET` and ledger spend. Each alert costs $0 on Garmin and one Resend send, and writes no ledger entry. They do not require D1. `monthlyTotals` reads the existing monthly KV rollup key. See `docs/credit-alerts.md`.

---

## 7. Success Metrics

### Launch criteria for α-MVP (tight definition of "shipping")

- [ ] All 6 commands working end-to-end with real APIs (not stubs).
- [ ] First real satellite transaction from user's inReach → worker → reply on device.
- [ ] Idempotency verified: 10 manually replayed webhooks produce 0 duplicate side-effects.
- [ ] Cost: ≥20 real `!post` transactions show <$0.05 each in ledger.
- [ ] Secrets are in Wrangler Secrets (not committed, not in `.env` in staging).
- [ ] CI green on `main`, staging deployed, production deployed.

### Operational KPIs (track monthly)

- **Per-transaction cost, text path** (`!post`, `!mail`, `!todo`, `!ping`, `!help`, `!cost`, `!where`, `!weather`, `!drop`, `!brief`, `!ai`, `!camp`, `!share`, `!blast`) — target <$0.05; hard ceiling $0.08
- **Per-transaction cost, image path** (`!postimg`, and `!snapimg` once #150 ships) — target <$0.23; hard ceiling $0.28 (§6). Directly measurable today: the ledger records text and image cost in separate buckets per transaction (`recordTransaction` + `recordImageTransaction`, #173), so `!cost` output can be checked against this KPI without new instrumentation.
- **Delivery success rate** — inbound-received vs. reply-delivered (target ≥99% excluding Iridium/Garmin outages)
- **Command usage frequency** — per-command counts; informs Phase 2 scope
- **Idempotency hit rate** — should be <5% of inbound volume in steady state (higher = Garmin/Iridium retries = investigate)
- **Uptime** — Workers baseline is ~99.99%; target 99.5% for our code (excludes external API failures)
- **p50/p95 latency** — inbound-received to reply-sent. Target p95 <10s (AI calls dominate)
- **LLM token efficiency** — avg tokens per `!post`. Target ≤300 input+output; alert on drift.

### Non-launch-blocking but tracked

- Monthly active commands
- Blog post publish success rate (GitHub Contents API accepts the commit)
- Email delivery success rate (Resend doesn't bounce)
- Todoist task creation success rate

---

## 8. Risks & Open Decisions

### Resolved by new materials

- **License:** MIT, open source. ✅ (Confirmed by both decks.)
- **Deploy target:** Cloudflare Workers. ✅ (Endorsed by deep research.)
- **MVP commands:** `!post`, `!mail`, `!todo` + operational (`!ping`, `!help`, `!cost`). ✅ (From decks.)
- **Idempotency storage:** KV for α, Durable Objects later. ✅ (Deep research.)
- **Architecture direction:** Verdict B (selective rebuild) stands. ✅

### Signed off (2026-04-22)

- **D1. Inbound auth:** Static token stored as `GARMIN_INBOUND_TOKEN` Wrangler Secret. Garmin IPC Outbound sends the token as a raw value in the `X-Outbound-Auth-Token` header (not the standard `Authorization: Bearer` form — verified against the live Garmin gateway 2026-04-25). Rotation yearly.
- **D2. Garmin Professional tier:** Available. Full IPC Outbound + IPC Inbound path enabled.
- **D3. Schema version:** V2 for α. Code tolerant of V3/V4 fields. **Amended 2026-10-04 (operator sign-off): V4.** The production tenant was found set to Event Schema V4 in Explore, V4 carries the media fields the Media work (#284, #285, #303) needs, and nothing persists whole events, so a large `mediaBytes` costs only the request body. `IPC_SCHEMA_VERSION` = `"4"` records the setting; no code reads it.
- **D4. Daily token budget:** `DAILY_TOKEN_BUDGET=50000` tokens/day (≈ 45 `!post` narratives/day at the measured ~1,100 tokens each (Opus 5.5); kept at 50,000 by [#263](https://github.com/brockamer/trailscribe/issues/263)). Revise after one week of real usage.
- **D6. IPC Inbound primary reply + email fallback.** (Email fallback implementation depends on D9 — see below.)
- **D7. Branch rename:** `master` → `main` at Phase 0. Update `origin/HEAD`, GitHub default branch, CI target.

### Override (2026-04-22)

- **Model:** `claude-sonnet-4-6` (reverted from the brief `gpt-5-mini` swap after empirical burn-in failure on 2026-04-25 — see §LLM configuration). Per [#31](https://github.com/brockamer/trailscribe/issues/31), routed through OpenRouter as `anthropic/claude-sonnet-4-6`; env var is `LLM_MODEL` (provider-neutral). Superseded by [#263](https://github.com/brockamer/trailscribe/issues/263): `anthropic/claude-opus-5.5`, see §LLM configuration.
  > **Corrected 2026-10-02 ([#224](https://github.com/brockamer/trailscribe/issues/224)).** This entry used to read "Cost per 1K pinned in `wrangler.toml`: `0.00015` input, `0.0006` output (OpenRouter pass-through pricing)". Those figures were never deployed: no commit on any ref of `wrangler.toml` ever held them (`git log --all -S`). The pin went from `"0.00"` placeholders (`77be978`) to `0.003` / `0.015`, the Sonnet 4.6 rate (`b098eb7`), and to `0.004` / `0.02` for Opus 5.5 (#263). This corrects the record; it is not a price change, and recorded ledger costs were always right because the ledger reads `wrangler.toml`, not this document. For the rates in use, see the `wrangler.toml` [vars] blocks (§LLM configuration).

### Resolved 2026-04-22 (replaces "Still open" section below)

- **D5. Blog platform:** **GitHub Pages + markdown commits via GitHub Contents API.** Journal lives in a dedicated repo (e.g., `brockamer/trailscribe-journal`); Worker commits `_posts/YYYY-MM-DD-<slug>.md` with frontmatter. Theme TBD at Phase 0 (default: Jekyll `minima` for zero-config, swap to Hugo later if desired).
  - **Generated text is escaped before it is committed** ([#322](https://github.com/brockamer/trailscribe/issues/322)). The journal is built by the legacy GitHub Pages builder (`github-pages` gem: Jekyll 3.10, Liquid 4.0.4, kramdown 2.4.0 with GFM input), which runs Liquid over every post body before Markdown. An unknown tag would fail the Pages build, and every later post would stay unpublished until it was fixed. `render_with_liquid: false` needs Jekyll 4.0+, so it is not available. `escapeJournalText()` in `src/adapters/publish/github-pages.ts` escapes each generated value instead: every `{`, `<`, `[`, `]` and `\` becomes an HTML entity (`&#123;`, `&lt;`, `&#91;`, `&#93;`, `&#92;`), and the browser shows the original character. This stops Liquid (`{{ … }}`, `{% … %}`), HTML tags, kramdown attribute lists and extensions (`{: onclick="…"}`, which add an HTML attribute) and Markdown links and images (`[x](javascript:…)`). It does not stop all Markdown: emphasis, headings, lists, blockquotes, tables, smart quotes and typographic dashes still render, and `$$…$$` renders as math. None of these produces a tag attribute or a link. It applies to the haiku, the narrative body, the `!postimg` image alt text and the track post's link titles, in all three renderers, and to the front-matter `title`, which the minimal-mistakes theme renders with `markdownify`. Escaping per value was chosen over a `{% raw %}` wrapper, which text containing `{% endraw %}` would break. Every single-line front-matter value (title, place, start and end place, weather) has its line breaks (including U+0085, U+2028 and U+2029) collapsed to one space, so a value cannot hold a `---` line that ends the front matter early and turns the rest into a Liquid-rendered body. Those values also get `<` as `&lt;`, because the journal's `post-meta.html` include prints `page.location.place` and `page.weather` unescaped and the place name comes from OpenStreetMap. Every front-matter string drops the control characters YAML forbids in a quoted value; otherwise Jekyll 3.10 discards the whole front matter without failing the build, and the post loses its title and date. Known limits: inside a Markdown code span or code block an entity shows as written (`&lt;`), and `&` passes through, so an entity such as `&copy;` in generated text shows as its character. The theme's `_includes/post_pagination.html` prints the previous/next post title into an HTML `title` attribute without escaping, and kramdown can output a raw `"` there, which no escaping on this side can prevent (Jekyll's `entity_output: as_char` turns `&quot;` back into `"`). So the journal repo carries an override of that one include: the minimal-mistakes 4.28.0 file with `| escape_once` added to both title attributes. **When the journal's `remote_theme` pin changes, re-diff that override against the new theme's file.** Verified by rendering each renderer's output with Liquid 4.0.4 and kramdown 2.4.0. Forward-only: earlier posts are unchanged.
- **D8. Outbound email:** **Resend.** `RESEND_API_KEY` secret; `RESEND_FROM_EMAIL=trailscribe@resend.dev` for α, move to own-domain later. Replaces all Gmail OAuth bindings in §3.
- **D9. Email-fallback reply:** **permanently skipped** under the single-operator assumption. If IPC Inbound returns 5xx after 3 retries (1s/4s/16s backoff), write ledger entry `reply_delivery: failed` and return 200 OK to Garmin. Side effects (blog post, email, task) still persist. (Reconciled 2026-04-29 per `plans/archived/2026-04/phase-2-extended-commands.md` — was previously noted as "revisit in Phase 2.")

### Resolved 2026-04-29

- **D10. Intercept policy.** The Worker silent-drops messages whose `freeText` does not start with `!` (after trim) — no IPC Inbound reply, structured `intercept_skipped` log only, idempotency key recorded so Garmin retries short-circuit. `!`-prefixed messages with unknown verbs still receive `"Try !help"` so command typos remain recoverable. A known verb whose argument is missing or malformed (bare `!camp`, `!mail` without `to:`) receives that verb's one-line usage hint instead, logged as `parse_usage` (#294, 2026-10-04). Decided 2026-04-29 (#122) after operator surfaced clutter from "Try !help" replies to casual messages during the #111 production turn-on. Recipient-gating (option 3 in #122 — only reply when device's `addresses[]` includes the TrailScribe contact) was deferred — revisit only if field experience surfaces a case where an `!`-prefixed message accidentally addressed to a non-TrailScribe contact produces unwanted replies.

### Resolved 2026-09-24

- **D11. Published location precision.** The journal (D5) is public and track posts publish unattended from the field, so a post must never carry a coordinate that resolves to a dwelling. On 2026-09-12 a 4h17m stationary track published a six-decimal (~0.1 m) end fix; it was redacted by hand in `trailscribe-journal@ac111ea`. New var `JOURNAL_LOCATION_PRECISION`: `0`–`6` decimal places, or `omit` for the place name only; default `3` (~100 m). Unset or malformed falls back to `3`, never to full precision. (Since #212 the `/garmin/ipc` env gate refuses a malformed value before any publish; the fallback remains for callers outside that route.) It applies to every publish path (`!post`, `!postimg`, track) and, until D20, to the coordinates the `!post` narrative prompt saw, since the post body is public too (since D20 no writer prompt carries coordinates). A stationary track session — total path under `STATIONARY_KM` (0.2 km) — always omits coordinates, and no setting overrides that: the case the fix exists for is the unattended one. Justification for a new env var: the right precision is a per-deployment privacy choice, not a code constant. Coordinates are rounded (`toFixed`), not truncated; both lose the same precision. Forward-only: earlier posts are unchanged. (#223) **2026-12-22 (#404):** the words count too. A post that says or hints that a place is home (a door, a driveway, "left home") publishes the place name only, and a track post then links no other posts. The writer is told not to hint at it unless the words sent say so. `homeHint()` in `src/core/home-hint.ts` checks the finished title, haiku and body whatever the prompt achieved, the words sent with the command, and for a track post its notes, captions, linked titles and whether a linked post hinted; a find logs `journal_home_hint`. Place names the post was given are not hints. Before that check, `withoutDoors()` rewords "out the door", which the writer keeps using, only where it is the whole sentence, with or without a time, so an ordinary run keeps its map location. The word list is broad on purpose: a false match costs one post its map location.

### Resolved 2026-10-13

- **D12. Job completion by provider webhook (#268, 2026-10-13).** A command whose provider work outlasts Garmin's ~71 s re-delivery window answers Garmin first and finishes from the provider's signed completion callback. First user: `!postimg` (Replicate). The Garmin request writes one KV job record (`job:<key>` in `TS_IDEMPOTENCY`, 48 h) after the provider job exists; the callback route `POST /replicate/callback` verifies the signature, matches the prediction id, answers 200 and finishes inside `waitUntil`. No new secret: the signing secret is fetched with `IMAGE_API_KEY` and cached in `TS_CACHE`. A callback that never succeeds is logged and the operator resends; no sweep. No Durable Object, Queue or cron. Spec: `docs/superpowers/specs/archived/2026-10/2026-10-13-async-postimg-replicate-webhook-design.md`. Signed off by the operator 2026-10-14 (approved with the merge of PR #299).

### Approved 2026-11-05 — D13: One-way phone messages (#152)

The operator approved the [one-way call design](superpowers/specs/archived/2026-12/2026-11-05-one-way-call-design.md). The [implementation plan](superpowers/plans/archived/2026-12/2026-11-05-one-way-call.md) shipped disabled on 2026-12-16 (PR #338; staging live acceptance passed). Production activation followed [call setup](call-setup.md) and #340: calls were switched on in production by operator decision (Q-TSCALL-2), within $1 a call and $5 a UTC day.

- `!call <number> <note>` expands the supplied note into natural speech without inventing facts. Accept ordinary US geographic/mobile and toll-free numbers without a contact allowlist; validate country, not merely the +1 prefix. No recipient conversation, recording or transcription. Machine detection may inspect sound only to distinguish a human from voicemail and detect the greeting end.
- Generate audio with ElevenLabs before dialing through Twilio. Use a stock ElevenLabs library voice, set in `ELEVENLABS_VOICE_ID`: "David - The Movie Trailer" since 2026-12-16 (operator; it replaced the operator's own cloned voice, so the replacement-clone task is dropped; "Brother Wayne" was tried first). Synthesize with `eleven_flash_v2_5` as 8 kHz μ-law (`ulaw_8000`, the phone network's native format), peak-normalized by at most +12 dB. Twilio pauses 1 second before playback and plays the message twice when it is 80 seconds or shorter. Include an automated-message introduction. Maximum audio is 180 seconds including the introduction; a 2,400-character script cap is an additional preparation bound, not a duration estimate. Leave the message on voicemail where detection permits it.
- One call attempt per command, one outstanding attempt per deployment. Report busy/no-answer/failure or uncertainty; the operator decides whether to issue a new command. No automatic repeat of an ambiguous paid request. Reports distinguish completion of playback instructions from proof a person heard the message. The existing 320-character reply contract and 160-character pages remain unchanged.
- Approve a call-specific Durable Object for atomic admission, stage claims, reservations, alarms and call accounting. This meets a concrete duplicate-prevention requirement without requiring the entire #99 migration. Use seven-day minimal replay tombstones, a 24-hour event freshness limit, 90-second script and 180-second synthesis deadlines, and bounded post-call reconciliation. The guarantee is at most one automatic create attempt, not exactly-once external delivery.
- Approve private R2 storage for generated audio, accessed through short-lived scoped Worker URLs. Revoke access at terminal state, delete by alarm, and use one-day object lifecycle cleanup. Erase sensitive request fields within 24 hours. Provider retention is separate. Never publish notes, scripts, voice samples, populated guides or receipt details in the repository or logs.
- An optional user-created local style guide uses a versioned format and is gitignored. Only its empty template and schema documentation are tracked. An explicit setup command uploads a runtime copy as a Wrangler secret through stdin; the LLM receives style instructions and ElevenLabs receives the final script. This private runtime transfer is approved.
- New cost class: $0.50 target, $1 maximum estimated economic usage per attempt and $5 daily reserved usage ceiling (UTC). Include bounded LLM, synthesis, telephony/detection and storage estimates. Value consumed subscription credits explicitly; do not treat them as free or label allocations as actual charges. Unknown spend retains its conservative reservation. Fixed subscriptions, number rental and taxes are separate. Reject unknown destination rates or insufficient credits. This is an admission estimate, not a provider-invoice guarantee.
- Justification for new configuration: call enablement, provider credentials, originating number and sender identity, ElevenLabs voice/model, private guide, spending limits and verified rate inputs are deployment-specific. The call DO and audio R2 bindings are justified by concurrent replay safety and pre-generated private audio. Use the existing OpenRouter service; no new model provider for script expansion. Twilio basic lookup/pricing endpoints support destination validation and cost admission. During setup the operator chose API keys: `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET` authenticate outbound Twilio requests; `TWILIO_AUTH_TOKEN` is retained for webhook signature verification only. Restricted keys cannot read Voice Pricing (Twilio code 70051, 2026-12-16), so each environment uses its own Standard key by operator decision (staging 2026-12-16, production 2026-12-18, Q391); there is no automatic fallback to the primary Auth Token. Staging uses a SQLite-backed call Durable Object namespace, supported on the Workers Free plan. No new package dependency is approved by this amendment.

Implementation must preserve all existing commands while calls are disabled. Provider account creation, number purchase, subscription changes, paid probes, real recipient calls and production activation are separate operator steps. Verify account entitlements, rates, provider terms and applicable consent requirements before activation. Do not infer quota or cloning rights from the subscription name. No release is claimed by this amendment.

### Resolved 2026-12-01

- **D14. Provider-credit alerts (#272, 2026-12-01).** A new `scheduled` export runs a production-only cron, `0 */6 * * *` (`[env.production.triggers]`; no top-level `[triggers]`, which Wrangler would inherit into staging). It calls `GET /api/v1/key` with the existing `LLM_API_KEY` and alerts when the remaining limit is under the constant `LOW_WATER_USD` ($5; changed by PR). Three alert kinds, muted in `TS_CACHE` (spec Q7/F1): low balance (one alert per downward crossing, re-armed at $5 or more), refusal (OpenRouter 402, or 403 on credit, budget or limit; Replicate 402; muted until the next success from that provider, 7-day backstop) and warning (Replicate 429 credit message; muted 7 days). Recipients (spec Q4/F2): inReach to every IMEI in `IMEI_ALLOWLIST`, email to the `alerts` alias in `ADDRESS_BOOK_JSON`. Sends run from `waitUntil` and only in production. No new env var, secret, KV namespace, service or dependency. Spec: `docs/superpowers/specs/2026-12-01-provider-credit-alerts-design.md`. Operator guide: `docs/credit-alerts.md`. Design approved 2026-12-01.

### Resolved 2026-12-02

- **D15. Track notes (#300, 2026-12-02).** `!note <text>` adds a public note to the open tracking session's post. A session is open while `track_start:<imei>` exists and is not stamped stopped: `handleStopTrack` stamps `stoppedAt` on the session it closes as soon as it has resolved its window, before any branch that can return or throw, so after a Stop that closes a session (including "no breadcrumbs", "too brief" (a one-point session, or the tiny-trip rule in D18) or an error) `!note` answers "No open track" until the next Start Track overwrites the record. A stale Stop (earlier than the open session, no earlier outing to close) stamps nothing and leaves the open session alone, and a same-timestamp Start is retired. Also, `!note` answers "No open track" for a Start whose timestamp equals the last Stop's (`track_last_stop:<imei>`), even if the stamp write failed. A track with no Stop at all keeps accepting notes for up to 24h, answered "Noted" but never used. Notes, and the titles and captions of `!post`/`!postimg` posts published in the session, live in `TS_TRACKS` under `track_notes:<imei>` (24h TTL; a successful Stop removes the entries inside the window it closed), with writes made idempotent per event; caps are 24 notes (each cut to 160 characters) and 24 linked posts per outing (#350; were 12). At Stop Track an entry counts when `startedAt <= sentAt <= closedAt`, inclusive, by device time (a `!postimg` carries the original event's timestamp on its job record). The narrative retells them in its own words, with no verbatim list; since D20 one outing prompt is used with or without them. The track post ends with a "Posts from this outing" link list of plain https post links, never on a stationary session (D11): its end fix is a dwelling or campsite and a linked post page carries coordinates, so a link would re-attach the location. A `!post` or `!postimg` still publishing when Stop Track arrives (the hook sees the session stamped stopped) is not linked, and its title does not reach the narrative. After a Stop that answered "no breadcrumbs" or "too brief" the notes stay stored and a second Stop still uses them; a new Start Track begins a fresh session that does not use them. Storage failures never block a post. `!note` makes no LLM call and writes a zero-cost ledger entry under `note`. Plain text without `!` stays silent-dropped (D10 unchanged), `!drop` stays private and never feeds a track post, and `!help` is unchanged. **Out-of-order Start and Stop (#342):** the Stop resolves its session window once, stored under `track_window:<key>` in `TS_IDEMPOTENCY` for as long as the event's idempotency record (48h), and stamps and clears only the session it closes. A Stop after the outing's first start but before a later leg start closes `[first start, Stop]` and splits the later legs off as the next open outing (`legStarts`, which replaces the #342 `previousStartedAt` pointer; D18); a Stop not after the first start is dropped silently (`track_stop_stale`). A Stop closing `[first start, Stop]` splits any later starts off as the next open outing (`track_stop_splits_outing`). A Start retired this way is no session: a later lone Stop gets "no active session", and once a later Stop posts the earlier outing the retired Start is cleared. A Start is ignored (`track_session_start_ignored`) when it has the same timestamp as a Stop, whether the record is stamped or the Stop already cleared it (tombstone `track_last_stop:<imei>`, 24h), or when it is older than the open or stamped session. `!note` and `!post` in the new session prune only below the earlier outing's start, so a late Stop still finds that outing's entries. Cleanup after the success reply is best-effort. Cleanup of notes after a Stop removes only that outing's entries. KV reads can be up to about 60 s stale and there is no compare-and-set, so these guards narrow the races but do not close them; a failed stamp write is logged (`track_session_stop_stamp_failed`) and covered by the tombstone. #153 is the durable fix. Spec: `docs/superpowers/specs/2026-12-02-track-notes-design.md`. Design approved 2026-12-02.

### Resolved 2026-12-16

- **D16. One-message long replies, capped by bytes (#285, A1).** `!ai`, `!brief`, `!camp` and `!help` reply in one message of at most 1600 UTF-8 bytes, cut on a character boundary, with no `(1/2)` paging. Links stay whole. Email takes over only when an answer is longer. The cap counts bytes because IPC Inbound does: device probes P1 and P3 (2026-12-15) showed a 1616-byte message cut silently to its first 1600 bytes with HTTP 200, and an exactly-1600-byte message arriving whole; accented letters, `°`, `’`, `—` and an emoji all rendered. Every other command keeps the 320-character, two-page contract (§2). The cost suffix, when enabled, goes on the one message and counts against the 1600 bytes. No new env var, service, dependency or cost class; longer answers may use more output tokens, and the build checks them against the §6 text-path target. **As built (#336, 2026-12-21):** `SMS_MAX` stays 160 for the paged path; a new `MESSAGE_MAX_BYTES` (1600) and `buildReply({ long: true })` send the one message, and `sendReply` checks every message against 1600 UTF-8 bytes in place of `MAX_MESSAGE_CHARS`. A command decides email or device with `fitsLongReply`, which reserves 16 bytes for the cost suffix when it is on. The prompts ask for at most about 1,400 characters (`!brief`: 8 lines, about 1,000). `!help` lists every command, in the wording of the field quick reference. Design and probe results: #285.
- **D17. `!postimg` image to the device (#285, B).** After the journal commit and the unchanged text reply, `finishPostImg` converts the generated image with the Cloudflare Images binding (fit within 1080×1080, AVIF, quality 75; one retry at quality 50 if over 1 MB, else skip) and sends it with `POST /api/Messaging/Media`, the post title as the caption. The step runs under its own checkpoint, so a re-delivered callback does not send the image twice. Any transform or `/Media` failure logs one `postimg_media_failed` line (with `key`, never the bytes) and ends the command normally: the post and the text reply are already done. **Justification for a new Cloudflare product:** the account is on the Workers Free plan, whose 10 ms CPU limit rules out an AVIF encoder inside the Worker; the binding encodes in Cloudflare's image service (2–3 ms Worker CPU, measured 2026-12-02) and outputs 10-bit YUV444 AVIF, which device probe P2 opened on 2026-12-15. Configuration: one `[images] binding = "IMAGES"` per `wrangler.toml` environment; no new secret, env var or package. Cost: $0 (§6). Privacy: the image is already public in the journal; Garmin becomes one more holder, and the Worker keeps the bytes in memory only. The build measures the callback's CPU on staging from the stored Workers Logs and flags any request over about 8 ms to the operator before merge. Nothing changes until the child issue ships. Design: #285.

### Resolved 2026-12-17

- **D18. Track resume and tiny trips (#343).** Operator answers Q375 A, Q376 A and Q377 A (2026-12-17); design approved with the raised caps, Q378 B (2026-12-17). **Resume:** a Start Track (mc 10) that arrives while a session is open is a restart of the same outing, not a new one. The car field test of 2026-12-16 showed that each car restart sends one Start and no Stop. `track_start:<imei>` keeps the outing's first start and a bounded list of later leg starts (`legStarts`, which replaces the #342 `previousStartedAt` pointer). The record expires 24 h after its newest start (each Start rewrites it with a fresh 24 h; a Stop-side rewrite keeps the deadline of the newest start), so a restart less than 24 h after the previous Start joins the outing; restarts can chain over several days. After 24 h or more the next Start begins a new outing, and the earlier legs get no post (no Stop came for them; unchanged). A Stop closes `[first start, Stop]` with one MapShare pull. Legs that start after the Stop's device time (a late-delivered Stop) are split off as the next open outing before anything can refuse or fail, and every read rebases against the `track_last_stop` tombstone, so a closed outing does not post twice while the tombstone is readable (24 h; a stale or cached-miss read can still slip through, #347/#153). A resume refreshes the `track_notes:<imei>` TTL, so notes from every leg reach the post. The caps cover the whole outing and rise from 12 to 24 notes and 24 post links (Q378 B; each note still cut to 160 characters). **A Stop always posts:** a Stop followed by a Start within minutes stays two posts (Q376); we never hold or rewrite a post. **Tiny trips:** a session whose points span under 2 minutes (the full span, parked time included) and whose distance is under `STATIONARY_KM` (0.2 km) is not published; the device gets the same "too brief" reply as a one-point session (#197), and notes follow D15 as after that refusal. A merged post shows no stops line. Since #344 the duration it states is moving time: a gap of 15 min or more that moves under 0.5 km, with a fix at rest at either end, is parked time and is left out (D20 gives the details). Accepted risks: a lost Stop merges two outings into one post (today the first one gets none), and two Stops delivered in reverse order can merge two outings; #153 is the durable fix. No new env var, service, dependency or KV namespace. Spec: `docs/superpowers/specs/2026-12-17-track-resume-and-tiny-trips-design.md`. **Shipped in #350 (2026-12-18).** A resume is logged `track_session_resumed`; `legStarts` holds at most 24 entries and the oldest is dropped. Every read of `track_start` is rebased against `track_last_stop`. **Older than the last Stop (foreman Q1 A):** a Start older than the tombstone's `closedAt` (the Stop's device time) with no open outing is ignored as `older_than_stop`. An unstamped record that the tombstone empties gets "no active session" from a later Stop, so it does not post twice; a stamped record plus a later Stop still posts (D15). Accepted cost: if a Stop's read of the record was stale and it answered "no active session", a second Stop also gets "no active session" (the old code posted it). The tiny-trip rule is 120 s of point span and under 0.2 km. **Long tracks (#361, replaces the 1 MiB KML guard of foreman D-12-18):** a Stop makes one streamed MapShare fetch, scanned placemark by placemark, so no whole feed is held in memory. At most 2,000 fixes are kept, by stride doubling: when the cap is reached every other kept fix is dropped and the stride doubles. The earliest and latest fixes are always kept, and device events (for example "Tracking turned on from device.") are never thinned. On an outing over the cap, distance and gain come from the kept fixes, so a winding route reads slightly shorter. Posts show the real fix count. New Stops count a repeated timestamp once and drop fixes outside the session window. The `track_points` checkpoint holds the compact fixes, the device events and the counts, and an older `track_kml` checkpoint still replays (it can exist for 48 h). A Stop whose feed is over the byte ceiling (16 MiB, about 62 h of 30-s fixes; on staging on 2026-12-21 a 12.3 MiB feed used 349 ms of Worker CPU and a 15.8 MiB feed 351 ms, both finished, #361) is refused with "Track too long to post (over N points). Nothing posted.", with the `track_too_long` log, and Garmin gets 200. This reply replaces the old "(N points)" text. N counts the fixes seen before the reader stopped, so it is a lower bound; a replayed old marker shows its exact count as "over N". The track record keeps the compact fixes and device events in place of the raw KML. Like the other refusals it runs after the split and stamp, and a Stop the old code already published is not refused. `storeTrackRecord` drops the fixes and events above 20 MiB (`track_points_omitted`) as a backstop. The migration path for #342 records (`previousStartedAt`, window kind `previous`) was removed in #363. KV has no compare-and-set, so the guards narrow the races and do not close them (#347, #153).

### Resolved 2026-12-21

- **D19. Journal posts carry the local date (#345, foreman ruling A, 2026-12-21).** Jekyll files a post under the day of its front-matter `date:`, converted to the site timezone, and the journal sets none, so GitHub Pages builds in UTC; a date written with an offset still lands on the UTC day. When the Open-Meteo call (`timezone=auto`) gave a UTC offset, a new `!post`, `!postimg` or track post writes `date:` as the local wall-clock time with no zone, takes its path, URL and image path from the same local day, and keeps the instant in `date_utc:`. `!postimg` carries the offset in its `job:` record to the callback. A track post uses the offset from the finish fix's weather call, dated by the time of the last track point; it is used even when the Stop is handled more than 2 hours after the finish and D20 drops the weather text. The offset is the one in force at lookup time (up to 1 h cached), not at the finish: if the clocks changed in between, `date:` is an hour off, and the day is wrong for a finish within an hour of local midnight. Without an offset (the weather call failed) the post is dated by UTC, as before. Existing posts and links do not change. Accepted costs: RSS feed and sitemap times are off by the offset, and posts from different time zones, or a local-dated post beside a UTC-dated one, can sort a few hours out of order. A post from east of UTC carries a `date:` up to 14 h ahead of the build clock, so it relies on the GitHub Pages build default `future: true`; with plain Jekyll or `future: false` in the journal config, such a post would not appear until a later rebuild. Do not set `timezone:` in the journal config: it would move the days and break links already sent. No new env var, service or dependency.

### Resolved 2026-12-22

- **D20. One journal voice (#393, 2026-12-22).** Owner decisions:
  - Facts stay fixed; the language is free. Figures of speech may sit on true facts. Nothing seen, met or done is added: the rule against stating specifics absent from the input still holds.
  - Voice: a first-person trail journal, clipped and dry. "I", mixed with lines that skip the subject. "We" only when the words sent from the field mention company. One shared voice section serves every writer prompt in `src/core/narrative.ts`.
  - A few rounded figures in the prose. Exact figures move to one small line under the track post, written by the publisher, not the model. No speeds, percentiles or point counts in the prose.
  - Notes and captions sent during the outing reach the track writer and are retold, not quoted.
  - Length follows the day: two to four sentences for a small outing, up to three short paragraphs for a big one or one with notes. The track body is asked at 1,200 characters or fewer; up to 3,000 is still accepted, so an overlong answer publishes.
  - When the distance is very rough, the prose leaves it out.
  - The writing follows the activity: a drive reads like a drive, a run like a run, a hike like a hike. Where the activity type is not available, it is inferred from the speed, the place, the time of day and the rest of the track.
  - No aches or pains unless the words sent mention them.
  - An outing that stayed in one place gets two or three lines about the place and the weather.

  As built: the figures line reads `<small>7.4 mi · 2 h 15 min · 1,240 ft up</small>`; a sparse track gets the time only; a stationary session gets the time only; a sparse track, and an outing whose speeds show that part of it was flown, get no climbing figure. The track weather is one reading taken at the finish fix, and is labelled as one reading; neither the writer nor the page gets one when the Stop is handled more than 2 hours after the finish. The facts claim no more than the data shows: a loop and an out-and-back both read "ending back at the start", because `routeShape` cannot tell them apart, a one-way shape is not claimed, and a failed place or weather lookup is left out of the prompt and the page. Garmin sends no activity type (checked against IPC Outbound 2.0.12 and the MapShare feed), so it is inferred for every outing. It is named only when the track clearly fits, an outing with several parts is told part by part, and words sent from the field override the inference when they name an activity (a build decision, not an owner ruling). The activity comes from `outingParts()` in `src/core/activity.ts`: speeds over each gap, climb, and the order of the parts. A walk and a flat hike stay "on foot"; a fast stretch that is not clearly a car stays unnamed; a stretch the track does not explain is "not known", not folded into its neighbour; parked time is not time on foot, and slow going beside a drive is named only when a stop of 5 minutes, or a gap that long between fixes, sets it apart. Positions far off a slow path are left out of the activity and of every figure, but not out of the published places. Climbing reaches the writer only for time on foot. Known limits, which words sent from the field settle: speed cannot tell a car from a train, a ferry or a small plane at road speeds, or time on foot from a slow ride or a small boat. Place and time of day reach the writer but do not decide the name, because places are towns and counties. Captions are stored, cut to 160 characters, in the 24 h `track_notes:<imei>` record. Notes and captions carry clock times only when the start and finish UTC offsets are both known and equal. Since #344 the time out in the prompt and on the figures line is moving time, without parked gaps (as D18 defines them), and so is each part's own time. When parked time is left out, one more fact line says how long it was and the writer is told that the time out does not count it; otherwise both prompts are unchanged. An outing that stayed in one place keeps the whole time from start to finish. So does one with under a minute of moving time, where nearly all of the outing is one gap. The device reply gives the same time as the post. The front matter keeps `duration_seconds` as the full span and adds `moving_seconds`; the tiny-trip rule (D18) uses the full span. No writer prompt carries coordinates; published coordinates stay coarsened as in D11.

### Original decision text (for reference)

**D5. Blog platform (Posthaven cancelled).**
Requirements: programmatic publish from a Worker, public blog, low setup/cost, clean reader UX.

Options considered:
| Platform | API | Cost | Reader UX | Setup |
|---|---|---|---|---|
| **GitHub Pages + markdown commits** | GitHub REST (you already have token) | $0 | Depends on theme (Jekyll/Hugo) | Add repo + theme |
| **Ghost (Pro)** | Ghost Admin API | $9/mo | Best-in-class | Account + API key |
| **Ghost (self-host)** | Ghost Admin API | Infra cost | Best-in-class | Real ops burden |
| **Bear Blog** | Limited (email-post add-on) | Free / $2 mo | Minimal / excellent | Account |
| **micro.blog** | MicroPub (IndieWeb) | $5/mo | Clean / IndieWeb-flavored | Account |
| **Substack** | Limited | Free | Email-first | Account |

→ **My recommendation: GitHub Pages + markdown commits via GitHub Contents API.**

- Reasons: you already have GitHub SSH/token set up; zero subscription; posts are durable markdown in a repo (easy to migrate, easy to audit, easy to edit after); Worker commits a file, done; satisfies Yuki-style "blog never dark" without vendor lock-in.
- Tradeoff: requires picking a theme (Hugo minimal theme like `hugo-theme-terminal` or Jekyll `minima` — 30min setup) and wiring a deploy action (GitHub's built-in Pages auto-builds Jekyll; Hugo needs one Action). Theme/deploy setup happens once at Phase 0; not in the hot path.
- Binding: repo name → `trailscribe-journal` or similar, public, branch `main`, path `_posts/YYYY-MM-DD-<slug>.md`.

→ **Thumbs-up / thumbs-down, or name a different platform.** If thumbs-up, I'll default the adapter to GitHub Pages in the Phase 0 plan and you can later swap for Ghost with a single-file change.

**D8. Dedicated outbound email (decoupled from personal Gmail).**
Your direction: decouple.

Options:
| Provider | Auth | Free tier | Worker fit | Sender domain |
|---|---|---|---|---|
| **Resend** | API key | 3k emails/mo, 100/day | Native (fetch + JSON) | `trailscribe@resend.dev` free, or own domain |
| **Postmark** | API key | 100/mo | Native (fetch) | Own domain required after trial |
| **SendGrid** | API key | 100/day | Native | Own domain |
| **New Gmail account** | OAuth refresh token | Free | Awkward in Workers | `<name>@gmail.com` |
| **Mailgun / SES** | API key | Paid-ish | Native | Own domain |

→ **My recommendation: Resend** with sender `trailscribe@resend.dev` for α (migrate to your own domain later when you have one).

- Reasons: API-key auth (no OAuth-refresh dance, which is miserable in Workers); generous free tier for a solo user; clean JSON API; fully decouples TrailScribe email from your personal identity; sender label `TrailScribe <trailscribe@resend.dev>` matches the product name.
- Caveat: Posthaven-style email-to-blog doesn't apply (we're using GitHub Pages per D5). Resend is the transactional path for `!mail` replies and (if enabled in D9) email-fallback.
- Implications for variable names: replace `GMAIL_SENDER` / `GMAIL_CLIENT_ID` / `GMAIL_REFRESH_TOKEN` / etc. with `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `RESEND_FROM_NAME`.

→ **Thumbs-up / thumbs-down, or name a different provider.** If you already have Mailgun/SES/Postmark in another project, say so and we'll reuse.

**D9. Device email for fallback reply (when IPC Inbound fails)?**
With D2=yes, IPC Inbound is the reliable path. Email fallback is belt-and-suspenders.

→ **My recommendation: skip email-fallback for α.** If IPC Inbound returns 5xx after 3 retries (1s/4s/16s backoff), log to ledger with `reply_delivery: failed`. The side-effect (blog post, email, task) still went through — only the reply confirmation failed. You'll see this via `!cost` or log inspection. Email-fallback adds complexity (need device email address + format assumptions) for a rare case. Revisit in Phase 2 if IPC Inbound reliability turns out to be a real problem.

→ **Thumbs-up** = no email-fallback for α. **Or** provide device email and I'll wire it.

### Non-blocking but worth flagging

- **Hono vs Express.** Hono is Workers-native, Express isn't. I'll use Hono. Mentioning so you don't reach for Express reflexively.
- **Vitest vs Jest.** Workers testing works much better with Vitest + Miniflare. Swapping at Phase 0.
- **Node-specific deps in existing code.** `express`, `ts-node-dev`, `axios` all go away. `zod` stays. No user decision needed.
- **MIT license boilerplate email / CoC email.** Both files use placeholder `[your‑email@example.com]`. I'll substitute your GitHub-email-of-record at Phase 0 unless you object.
- **README gets a substantial rewrite at Phase 0** to reflect Workers-first reality and kill the broken Pipedream example.

---

## 9. Roadmap (forward arc beyond shipped phases)

For alignment only — each phase gets its own PRD/plan when promoted to In Progress. This is the canonical short summary; §3 carries the engineering shape and `plans/` carries the per-phase sequencing. Milestones on the [project board](https://github.com/users/brockamer/projects/3) are the authoritative status; this section narrates the _why_.

### Shipped

- **Phase 0 — Workers scaffold + provisioning.** Closed 2026-04-24 (epic #29, milestone #1).
- **Phase 1 — α-MVP.** Six commands (`!post`, `!mail`, `!todo`, `!ping`, `!help`, `!cost`) end-to-end on production. Closed 2026-04-26 (epic #30, milestone #2).
- **Production-readiness.** Auto-deploy gated to main; secrets pinned; device-side recipient + Include-Location convention pinned. Closed 2026-04-28 (milestone #3).
- **Phase 2 — Extended commands + `!postimg`.** Eight α-deferred commands + image-augmented journaling. Closed 2026-04-29 (epic #98, milestone #4).

- **Phase 2.5 — Field UX polish.** Intercept policy (#122), `!mail` aliases (#123), and bare `!post` metadata narrative (#124) shipped; milestone #6 is historical.
- **Mode B and field reliability.** Tracking shipped 2026-05-04; hardening work completed 2026-05-18 (epic #187 closed 2026-09-11). Milestone #10 closed 17/17 on 2026-10-03.
- **Groundwork delivered.** Current Garmin specs (#282), spec watch (#283), plain-text replies (#271), content-filter retry (#270), actual provider costs (#162), and async `!postimg` completion (#268; shipped 2026-10-14). Remaining phone probes (#284) are Backlog, not a gate on every media design.

### Up Next (approved 2026-11-04, in pull order)

1. **#152 — `!call` design (High).** A one-way real phone call speaks the operator's message using ElevenLabs. No recipient listening or transcription. Design first: resolve the telephony provider, voice/model configuration, lifecycle, duplicate prevention, consent and cost questions for later sign-off. This roadmap approval places no call. Full epic #99 is not a design prerequisite; pull a concrete #153/#259 prerequisite only if the design requires it.
2. **#301 — Diagnostics (Medium).** Improve diagnosis of field failures.
3. **#272 — Provider-credit alerts (Medium).** Surface provider-credit risk; D1 is not a prerequisite.
4. **#300 — Track notes (Medium).** Bring field notes into tracking workflows.
5. **#285 — Outbound-media design (Medium).** Design useful images, voice and maps for the device from the passed satellite probes. This is design only and has no blanket dependency on the remaining paired-phone probes. **2026-12-16:** D16 (long replies) and D17 (device image) approved; each becomes its own child issue. Maps (C) need their own design and a D11 amendment; spoken replies (D) are deferred.

The 2026-11-04 roadmap amendment introduced no runtime services, package dependencies, env vars or cost ceilings. The subsequent 2026-11-05 call design approval authorizes the scope documented in D13; its implementation passed staging live acceptance and was switched on in production under #340. No release dates or new milestones were set. Implementation follows approved designs and any required PRD amendments. The ≤320-char reply contract, 160-char paging, existing budgets and security rules remain in force.

### Backlog and gates

- **#284 — Remaining device probes (High).** Wait for the paired phone. Satellite outbound probes passed: 300 and 1600 ASCII characters each arrived as one intact device message; AVIF YUV444 images of 66,129 / 309,768 / 969,721 bytes opened; an ~10 s, 8,800-byte Opus OGG clip played. JSON/data-URI media returned 422; a multipart binary `Media` file succeeded. These results establish transport capability, not a new reply contract.
- **#303 — Incoming phone-photo/voice design (Medium).** Native-blocked by #284 until paired-phone incoming-media behavior is verified. Separate from outbound design #285.
- **#153 / #259 — Duplicate prevention (Medium).** Pull concrete prerequisites when a design establishes the need; do not make the entire storage migration a call-design gate.
- **#281 — Operator surface (Medium).** Cross-project prerequisite remains unresolved; operator is not sure yet. D1 is not established as its next step.
- **#275 — Image work (Low).** Ride related image work. **#246 — Video (Low).** Deferred from the near-term media scope. **#289 / #297 — Maintenance (Low).** Remain deferrable.
- **#155 / #154 / #99 — Storage migration (Low).** D1 ledger, context DO and the storage epic remain Backlog, with no fixed migration order. Existing monthly totals read one KV rollup key; provider-credit alerts do not depend on D1.
- **Future product surfaces:** web dashboard, multi-user, paid tier and mobile companion app remain outside current scope. R2 is a possible media-design option, not approved infrastructure; the Cloudflare Images binding is approved only for §8 D17.

### Phasing rationale (history)

The original 2026-04-22 preview split the eight α-deferred commands across Phases 2/3/4 by complexity. That split was collapsed into a single Phase 2 because the transport boundary (Workers + KV + same orchestrator) is identical for all eight; see §2 deferrals table for the per-command Phase 2 shape.

The 2026-04-29 structural reshape introduced Phase 2.5 (UX polish, decoupled from infra) and Phase 4 (new command verbs `!snap`, `!call`). Earlier drafts mis-labeled `!snap` and `!call` as "Phase 3" by title prefix; titles corrected to `feat:` and the work assigned to its own milestone so Phase 3 stays focused on storage migration.

On 2026-10-03, `!call` (#152) was tabled and milestone #9 closed; Groundwork → Media (including video) → #155/#153/#154 became the proposed arc. The operator-approved 2026-11-04 reshape supersedes that sequence: reopen #152 for one-way call design, defer video, split outbound and incoming media, and pull storage changes only against concrete requirements. Earlier voice-bridge assumptions (a default telephony provider and a mandatory DO lifecycle) are not current design decisions.

---

## 10. Approval

**Reviewer:** Brock Amer
**Sign-off action:** Answer D1–D9 in §8, with any edits to the PRD. Once sign-off is recorded (in chat or by editing this file), we proceed to Phase 0 scaffolding plan (`plans/archived/2026-04/phase-0-scaffolding.md`).

**Out of scope for this PRD:** code. No implementation until sign-off.
