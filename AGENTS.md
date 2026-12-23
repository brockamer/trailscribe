# TrailScribe — Project Context

Living context file for Claude Code. Keep concise; update as decisions are made.

**Canonical PRD:** `docs/PRD.md` (source of truth for product scope, architecture, and phased plan — read it first).
**Input materials:** `materials/` (PDFs + spec + deep research report + Garmin IPC docs). **Only the PDFs and `materials/garmin-spec-revisions.json` are tracked** — `.gitignore:25` ignores `materials/*.txt`, so the extracted text does not survive a fresh clone. Regenerate on demand with `pdftotext -layout "materials/<name>.pdf" out.txt` (a harmless `xref num ... not found` warning on stderr does not affect the output). The tracked PDFs are IPC Inbound 3.1.4 (2026-09-01, refreshed in #282) and IPC Outbound 2.0.10 (2026-09-01). **The current Outbound guide is 2.0.12 (2026-12-02): https://developer.garmin.com/inReach/IPC_Outbound.pdf.** Its PDF is not in the repo, because `private-terms` stops any PR that adds a PDF; what changed is on #392, and `repo_copy` in the JSON names the older copy.
**Spec watch (#283):** `.github/workflows/garmin-spec-watch.yml` downloads both live guides every Monday and opens an issue titled `Garmin IPC spec changed: <guide> <tracked> -> <new>` when a revision table has rows after the version in `materials/garmin-spec-revisions.json`. "After" means later in the table, not a later date: the dates are out of order. A failed download, or a table whose last row is not the title-page version, fails the run and opens nothing. When you replace a guide PDF, update that JSON (last row and sha256) in the same PR, then run `scripts/garmin-spec-watch-test.sh`; it checks the two agree and proves the parser on the 3.1.1 → 3.1.4 change (full clone, `jq`, `pdftotext`). GitHub disables a public repo's scheduled workflows after 60 days without activity, so after a dormancy re-enable the watch on the Actions tab.

## Commands

- `pnpm dev` — `wrangler dev` local Worker
- `pnpm test` / `pnpm test:watch` — Vitest
- `pnpm typecheck` — `tsc --noEmit`
- `pnpm lint` — ESLint
- `pnpm format` — Prettier on **staged files only** (no-op if nothing staged); pass explicit paths to override (`pnpm format docs/PRD.md`). Use `pnpm format:all` for a deliberate whole-repo sweep. Default is scoped per #191 to keep PR diffs tight.
- `pnpm format:check` — `prettier --check .`; reports drift without writing. **CI runs exactly this and fails on drift** (#225, option 2 — chosen 2026-09-12 after 58 files had accumulated unnoticed because nothing gated them). So `pnpm format` before committing is no longer just courtesy. If CI fails here, `pnpm format:all` normally fixes it.
  **If it does not** — the file still fails `format:check` right after a write pass — you have hit a prettier non-convergence, not a stale checkout. The known cause is a Markdown line holding both emphasis (`*x*`) and a bare identifier containing an underscore (`some_file.pdf`): prettier normalizes `*x*` to `_x_`, then on the next pass pairs that underscore with the one in the identifier and rewrites both, corrupting the text. Fix the source, not the formatter — put the identifier in a code span (`` `some_file.pdf` ``). Found and fixed once already, in the Mode B design spec.
- `pnpm deploy:staging` / `pnpm deploy:prod`

## Product

**TrailScribe** is an AI-native serverless agent that turns a Garmin inReach into a command interface for enriched off-grid workflows. User sends short `!command` messages; a Cloudflare Worker parses them, enriches with context (place names, weather, map links), runs an LLM where appropriate, invokes tools (Resend, Todoist, GitHub Pages), and replies via Garmin IPC Inbound in ≤2 SMS.

- **Personas (canonical, from product decks):** Natalie (field botanist, Eastern Sierra), Marcus (expedition guide, PNW/Alaska/Patagonia), Yuki (solo bikepacker/storyteller, Iceland/Mongolia/Patagonia). See PRD §1.
- **Reply contract:** ≤320 chars total, paged at 160 chars per message — except `!ai`, `!brief`, `!camp` and `!help`, which send one message of at most 1600 UTF-8 bytes, cut on a character boundary, with email past that (PRD §8 D16, #336). The API accepts 1600 UTF-8 bytes per message (not characters: an accented letter is 2 bytes, an emoji 4; overflow is cut silently with HTTP 200, #285) and #284 verified intact 300/1600-char ASCII messages over satellite. Any further change to the reply contract needs its own approved design. Idempotency matters — Garmin retries 2/4/8/16/32/64/128s then pauses 12h × 5d.
- **Cost target:** text path <$0.05/tx, $0.03 typical (dominated by the LLM narrative call; non-AI commands are effectively free). Image path (`!postimg`) <$0.23/tx target, $0.28/tx hard ceiling — image-gen capped at $0.20/image plus the same narrative call. Raised from a flat $0.05 on 2026-09-14; see PRD §6. **None of these are enforced at runtime** — the only spend gate is `DAILY_TOKEN_BUDGET`, which counts tokens, and images consume none.
- **Not a safety system.** SOS must go through Garmin native.

## Command grammar

**α-MVP (6 commands):** `!post <note>`, `!mail to:_ subj:_ body:_`, `!todo <task>`, `!ping`, `!help`, `!cost`.

**Shipped in Phase 2:** `!where`, `!weather`, `!drop`, `!brief`, `!ai`, `!camp`, `!blast`, `!share`, `!postimg`. The α-MVP deferral reasons remain in PRD §2 as history.

**Shipped after Phase 2:** `!note <text>` (#300, track notes; PRD §8 D15). Track resume across car restarts, tiny-trip refusal and 24/24 note/post caps shipped in #350 (PRD §8 D18).

Parser is in `src/core/grammar.ts` (salvaged per Verdict B).

## Tech stack

- **Runtime:** Cloudflare Workers (TS, strict, ESM)
- **HTTP:** Hono (not Express)
- **Validation:** zod
- **Storage:** Cloudflare KV (bindings: `TS_IDEMPOTENCY`, `TS_LEDGER`, `TS_CONTEXT`, `TS_CACHE`, `TS_TRACKS`) plus the Cloudflare Images binding `IMAGES` (not KV; `!postimg` device image, #337). Durable Objects + D1 in later phases.
- **Testing:** Vitest + Miniflare (not Jest)
- **Deploy:** Wrangler; `deploy-cloudflare.yml` GitHub Action
- **Package mgr:** pnpm
- **Formatting/lint:** ESLint + Prettier

## Architecture

```
src/
  index.ts                      # Worker entry; exports fetch + scheduled (6-hourly credit check, #272)
  env.ts                        # zod schema; typed env (Workers bindings + secrets)
  core/
    grammar.ts                  # !command parser (salvaged, subset for MVP)
    types.ts                    # ParsedCommand, GarminEvent, TrailContext, LedgerEntry
    orchestrator.ts             # dispatch + checkpointed sub-ops + budget gate
    narrative.ts                # LLM JSON-mode → { title, haiku, body }
    idempotency.ts              # composite key; idem:<key> record; withCheckpoint per-op replay guard
    context.ts                  # rolling window of recent positions/messages per IMEI
    ledger.ts                   # KV-backed ledger; real LLM token usage (post + track cost buckets, #173)
    tracking.ts                 # Mode B tracking sessions: mc=12 Stop Track → KML pull → post (#168)
    track-notes.ts              # per-session !note text + post links for the Stop Track post (#300)
    track-start-record.ts       # track_start record helpers: legStarts, rebase against the last-stop tombstone (#350)
    activity.ts                 # what the outing was (drive, run, hike, mixed), inferred from the track (#393)
    home-hint.ts                # wording that hints a place is home: such a post hides its pin (#404)
    track-metrics.ts            # distance/duration/elevation rollups from MapShare KML points
    unknown-fields.ts           # names of webhook fields the code does not know (#399)
    units.ts                    # imperial rendering helpers (#195)
    budget.ts                   # daily token budget gate
    reply.ts                    # 320-char paged reply + 1600-byte long reply (D16) + cost suffix
    delivery.ts                 # shared reply tail: buildReply + checkpointed send + markCompleted
    fieldlog.ts                 # bounded per-IMEI journal entries (!drop / !brief)
    addressbook.ts              # ADDRESS_BOOK_JSON alias resolution (!share / !blast)
    credit-alerts.ts            # provider-credit alerts: classify, mute in TS_CACHE, email + inReach; /key poll (#272)
    imageprompt.ts              # image-gen prompt builder (!postimg)
    jobs.ts                     # provider-callback job record (job:<key>); existence is the re-delivery lease (#268)
    localtime.ts                # civil local time of day from the Open-Meteo offset (#274)
    plaintext.ts                # plain-text prompt sentence + bold-marker strip for !ai/!camp/!brief replies (#271)
    commands/                   # per-command handlers (one module per !command)
  app.ts                        # Hono app: routes GET / , GET /health, POST /garmin/ipc, POST /replicate/callback;
                                #   bearer auth; env gate (#212); IMEI allowlist gate; idempotency; dispatch
  replicate-callback.ts         # POST /replicate/callback: verify, match, finish !postimg (#268)
  adapters/
    outbound/garmin-ipc-inbound.ts # POST /api/Messaging/Message; X-API-Key
    outbound/garmin-ipc-media.ts # POST /api/Messaging/Media: one multipart AVIF image, one attempt (#337)
    images/device-avif.ts       # IMAGES binding: image to AVIF within 1080x1080 and 1 MB (#337)
    outbound/deliver.ts         # deliver(): text pages to sendReply, media to sendMedia (#337)
    mail/resend.ts              # Resend transactional email API (was mail/gmail.ts in spec)
    tasks/todoist.ts            # real Todoist REST API
    publish/github-pages.ts     # commit markdown to journal repo via GitHub Contents API (was publish/posthaven.ts)
    location/geocode.ts         # Nominatim, cached
    location/weather.ts         # Open-Meteo, cached
    location/mapshare.ts        # MapShare KML feed fetch + parse (Mode B)
    ai/openrouter.ts            # OpenRouter wrapper; real usage
    ai/replicate.ts             # Replicate image generation (!postimg): createPrediction (webhook) + fetchOutput
    ai/replicate-webhook.ts     # Replicate signature check + cached signing secret
    storage/kv.ts               # typed KV helpers
    logging/worker-logs.ts      # structured JSON logfmt
tests/                          # Vitest + Miniflare; fixtures/ for Garmin events
docs/
  PRD.md                        # canonical product/engineering spec
  architecture.md               # updated for Workers
  garmin-setup.md               # updated for IPC Outbound bearer + IPC Inbound X-API-Key
  field-commands.md             # MVP + deferred cmds (operator-facing reference)
  archive/                      # old Pipedream/n8n/Workers-minimal docs (deprecated but kept for ref)
materials/                      # input PDFs + extracted txt; don't edit
plans/                          # per-milestone sprint plans (none active; all archived under archived/2026-MM/)
```

## Status

- **Phase 0 — Workers scaffold:** complete 2026-04-24. All 20 P0 stories shipped.
- **Phase 1 — α-MVP:** complete 2026-04-27. Epic #30 closed 2026-04-26; close gate #111 (production traffic turn-on with the Mini 3 Plus against the production Worker) verified 2026-04-27. All 6 commands (`!post`, `!mail`, `!todo`, `!ping`, `!help`, `!cost`) return real responses on production; replay verification + cost measurement complete; OpenRouter LLM layer live (`anthropic/claude-sonnet-4-6`). Plan archived at `plans/archived/2026-04/phase-1-alpha-mvp.md`.
- **Production-readiness:** complete 2026-04-28. All 8 milestone issues closed: shipped #32, #33 (auto-deploy on push to main re-enabled in #126), #121 (device-side recipient + Include-Location convention pinned in #127); closed-as-not-planned #14, #15, #26 (operator scope decision: personal-project housekeeping, no custom domain).
- **Phase 2 — extended commands + `!postimg`:** complete 2026-04-29. All 9 commands shipped end-to-end on production (`!where`, `!weather`, `!drop`, `!brief`, `!ai`, `!camp`, `!share`, `!blast`, `!postimg`); P2-15 staging burn-in PASSED (84 ledger entries, idempotency confirmed). Epic #98 closed; sub-issues #112–#119 + #125 closed via PR-merge auto-close. Plan archived at `plans/archived/2026-04/phase-2-extended-commands.md`. Real-device verification (P2-16) pending operator + Mini.
- **Mode B — Tracking Sessions:** implementation (#168) shipped 2026-05-04 via PR #164; hardening epic #187 (milestone #8) effectively complete as of 2026-05-18. New surface: IPC Outbound `messageCode: 12` (Stop Track) → MapShare KML pull → `track-metrics` rollup → LLM narrative → journal post. State in `TS_TRACKS` KV (no Durable Object needed — the Phase 3 dependency was dropped 2026-05-03 once pull-on-close was confirmed canonical). Children #173, #174, #175, #170, #186 all closed; follow-ups #195/#197/#199/#201 shipped through 2026-05-18. Spec + plan under `docs/superpowers/`.
- **Phase 3 — DO + D1 migration:** filed as epic #99 (Low-priority Backlog), children #153/#154/#155. Not started. Decoupled from Mode B by design.
- **2026-10-03 — historical sequencing (superseded 2026-11-04).** Milestone #10 closed 17/17. `!call` (#152) tabled indefinitely and closed as not planned; milestone #9 closed. Two new milestones: _Groundwork — current Garmin specs, device probes, async completion_ (#271, #270, #282, #162, #283, #284, #268) and _Media — photo and voice through the device, video posts_ (#246, #275, #285), then Phase 3 in the order #155, #153, #154. Decision record outside the repo; facts in #282 and #284.
- **2026-11-04 — approved current sequence:** #152 `!call` design first (High), then #301 diagnostics, #272 provider-credit alerts, #300 track notes, and #285 outbound-media design (all Medium). #284 remains High Backlog pending a paired phone; #303 incoming phone-photo/voice design is Medium Backlog, blocked by #284. Storage migrations follow concrete requirements; see PRD §9.
- **Historical dormancy:** no commits between 2026-05-18 and 2026-09-11; work resumed in September. Re-entry notes in `docs/resume-2026-09.md`.

## Conventions

- **Strict TS**, JSDoc on exported functions, short focused functions.
- **Reply budget:** total outgoing ≤320 chars including the cost suffix (when `APPEND_COST_SUFFIX=true`); the four D16 commands send one message of ≤1600 UTF-8 bytes, suffix included. Count bytes with `utf8Bytes()`, never `.length`.
- **Idempotency key:** `sha256(imei + ":" + timeStamp + ":" + messageCode + ":" + content_hash)` — Garmin has no `msgId` field, so we derive a composite key (see PRD §5). On a V4 media event `content_hash` hashes `"media:" + mediaId`, never `mediaBytes` (#282).
- **Intercept policy (PRD §8 D10):** non-`!`-prefixed device messages are silent-dropped at the webhook (200 OK, no IPC Inbound reply, structured `intercept_skipped` log). `!`-prefixed unknowns still get `"Try !help"`. Operator's casual messages to friends/family bypass TrailScribe entirely.
- **Env:** validated via zod schema in `src/env.ts`; access via typed `Env` binding in Worker handlers.
- **Tool adapters** live in `src/adapters/*` and accept `{ ...args, env: Env }`.

## Locked decisions (2026-04-22)

- **D1 Inbound auth:** static bearer token (`GARMIN_INBOUND_TOKEN`)
- **D2 Pro tier:** YES — full IPC path enabled
- **D3 Schema:** V4 (amended 2026-10-04; was V2). The production tenant was already sending V4, and the Media work needs it. Code still routes on the V2 fields; V3/V4 fields are typed and logged (#282). Garmin only allows a downgrade to the earliest version the account has used.
- **D4 Token budget:** 50,000/day
- **D6 Reply:** IPC Inbound primary + email fallback (fallback gated by D9)
- **D7 Branch:** rename `master` → `main` at Phase 0
- **Model:** `anthropic/claude-opus-5.5` via OpenRouter (#263, 2026-10-01; supersedes `anthropic/claude-sonnet-4-6`, chosen per #31). A reasoning model: the narrative `max_tokens` (2000 post, 3000 track, in `src/core/narrative.ts`) are sized for its reasoning tokens — do not lower them. Rollback is `LLM_MODEL` plus the two cost values, which since #162 only feed the fallback estimate (PRD §LLM configuration).

## Also locked (2026-04-22)

- **D5 Blog platform:** GitHub Pages + markdown commits via GitHub Contents API. Dedicated journal repo. Theme chosen at Phase 0.
- **D8 Outbound email:** Resend (`trailscribe@resend.dev` for α).
- **D9 Email-fallback reply:** skipped for α.

## External services

**Secrets (Wrangler Secrets):**

- `GARMIN_INBOUND_TOKEN` — static token; verify `X-Outbound-Auth-Token: <token>` on Outbound webhooks (Garmin sends raw token in custom header, not standard `Authorization: Bearer`)
- `GARMIN_IPC_INBOUND_API_KEY` — `X-API-Key` for Garmin IPC Inbound
- `GARMIN_IPC_INBOUND_BASE_URL` — per-tenant; **host only, no path** (e.g. `https://ipcinbound.inreachapp.com`). Code appends `/api/Messaging/Message`. Found in Garmin Explore → IPC → Inbound Settings → "Inbound URL".
- `IMEI_ALLOWLIST` — comma-sep accepted IMEIs (defense-in-depth)
- `LLM_API_KEY` — OpenRouter API key (provider-neutral; supersedes `OPENAI_API_KEY` per #31). Two keys since 2026-10-03: prod on the production Worker only, dev in `.dev.vars` and on staging. Set with `scripts/set-llm-key.sh dev|prod`, never by pasting the value into a command.
- `TODOIST_API_TOKEN`
- `RESEND_API_KEY` — outbound email transactional
- `GITHUB_JOURNAL_TOKEN` — fine-grained PAT with `contents:write` on journal repo
- `GITHUB_JOURNAL_REPO` — e.g. `brockamer/trailscribe-journal`
- `GITHUB_JOURNAL_BRANCH` — `main`
- `IMAGE_API_KEY` — image-gen provider API key (Replicate token in α; `!postimg` only). The same key fetches Replicate's webhook signing secret (`GET /v1/webhooks/default/secret`), cached in `TS_CACHE` as `replicate:webhook-secret`, so there is no separate signing-secret variable (#268)
- `ADDRESS_BOOK_JSON` — alias map for `!share`/`!blast` (Phase 2; e.g. `{"aliases":{"home":"...","all":"a@x,b@y"}}`); the `alerts` alias receives provider-credit alert email (#272)
- `MAPSHARE_KEY` — per-tenant MapShare slug (path component appended to `MAPSHARE_BASE`); `trailscribe` for prod and staging. It is the **device user's** (`trailscribeapp@gmail.com`) MapShare address; the admin account's is `trailscribeadmin` (renamed 2026-09-13 — it had been holding `trailscribe`, which made the name "not available" to the device user). **If the feed answers HTTP 302 with the correct access code (a wrong code still gets 401), the MapShare toggle is OFF** in Garmin Explore → MapShare on the device user's account, not a bad secret — turn it on and accept the consent prompt. Seen twice on 2026-09-12/13. An unknown slug answers 200 with an empty feed, so a stale `MAPSHARE_KEY` looks like "no breadcrumbs", not an error.
- `MAPSHARE_PASSWORD` — MapShare access code (Basic Auth password; empty user). Set in Garmin Explore → MapShare → Access Code. Empty string = unprotected feed (no auth header).

**Vars (non-secret):**

- `TRAILSCRIBE_ENV` — dev/staging/production
- `GOOGLE_MAPS_BASE` — link prefix for Google Maps URLs
- `MAPSHARE_BASE` — Garmin MapShare host root (e.g. `https://share.garmin.com`); per-tenant slug lives in `MAPSHARE_KEY` and is appended at use sites (`${MAPSHARE_BASE}/${MAPSHARE_KEY}` for page URLs, `${MAPSHARE_BASE}/Feed/Share/${MAPSHARE_KEY}` for the KML feed). Empty `MAPSHARE_BASE` disables MapShare links in `!where` / `!share` / `!blast`.
- `LLM_BASE_URL` — `https://openrouter.ai/api/v1` (override for direct-provider routing)
- `LLM_MODEL` — `anthropic/claude-opus-5.5` (OpenRouter format `<provider>/<model>`); its list pricing is `0.004` in / `0.02` out per 1K tokens (#263), which matched OpenRouter's `usage.cost` exactly on 2026-10-04 (#162)
- `LLM_INPUT_COST_PER_1K` / `LLM_OUTPUT_COST_PER_1K` — **estimate only** since #162: the ledger records OpenRouter's `usage.cost` (USD actually charged) and uses these rates only when a response lacks it. Each LLM call logs `ledger_cost` with `cost_source` (`actual`/`estimate`) and both figures. Keep them set from the provider's pricing page so the fallback stays right
- `LLM_PROVIDER_HEADERS_JSON` — optional JSON blob for OpenRouter `HTTP-Referer` + `X-Title` analytics headers
- `APPEND_COST_SUFFIX` — bool (α default: false)
- `DAILY_TOKEN_BUDGET` — `50000`
- `IPC_SCHEMA_VERSION` — `"4"` (records the Portal Connect setting; no code reads it)
- `IPC_INBOUND_SENDER` — `Sender` field for outbound IPC Inbound messages (the on-device "From" string); defaults to `RESEND_FROM_EMAIL` but decoupled
- `RESEND_FROM_EMAIL` — e.g. `trailscribe@resend.dev`
- `RESEND_FROM_NAME` — e.g. `TrailScribe`
- `JOURNAL_POST_PATH_TEMPLATE` — e.g. `_posts/{yyyy}-{mm}-{dd}-{slug}.md`
- `JOURNAL_URL_TEMPLATE` — public URL pattern for committed posts; pinned by P1-20
- `JOURNAL_LOCATION_PRECISION` — decimal places (`0`–`6`) for coordinates in published posts, or `omit` for the place name only. Default `3` (~100 m). Unset or malformed falls back to `3`, never to full precision. Applies to `!post`, `!postimg` and track posts; no writer prompt carries coordinates. A stationary track session (`isStationary()` in `src/core/track-metrics.ts`, total path under `STATIONARY_KM` = 0.2 km) always omits coordinates, whatever this is set to. PRD §8 D11 (#223).
- `IMAGE_PROVIDER` — `replicate` for α (P2-17; `!postimg`)
- `IMAGE_MODEL` — `black-forest-labs/flux-2-max` (swapped from `flux-schnell` in #235 after a real side-by-side bake-off; schnell rendered cartoons and literal lettered sticky notes, flux-2-max produced photorealistic output with blank notes). Billed per output-megapixel: `$0.04` fixed + `$0.03`/MP, so `$0.10` at the `resolution: "2 MP"` the adapter requests. **`IMAGE_COST_PER_CALL_USD` is only correct while that resolution is unchanged** — at 4 MP the same model costs ~$0.16.
- `IMAGE_COST_PER_CALL_USD` — ledger pricing for image-gen; default `0.01`
- `JOURNAL_IMAGE_PATH_TEMPLATE` — e.g. `assets/images/{yyyy}-{mm}-{dd}-{slug}.{ext}` (commits the binary alongside the markdown post; non-underscore so Jekyll serves it)

## Garmin IPC quick-ref (authoritative sources in `materials/`)

- **IPC Outbound v2.0.12** (device → us): HTTPS POST. Schema V2/V3/V4/V5 (the tenant sends V4 since D3 was amended 2026-10-04; routing uses the V2 fields). V5 adds only `serverTimestamp`, the ms-epoch time Garmin received the message; we stay on V4 (#392). Fields we need: `imei` (15-digit; since 2.0.9 a comma-separated list for an Internet message from a multi-device account — see the allowlist rule above), `messageCode` (3=Free Text), `freeText`, `timeStamp` (ms epoch), `point{latitude,longitude,altitude}`, `addresses[]`, `status{lowBattery,...}`. Auth via OAuth bearer OR static token (α uses static bearer). **Must respond 200** or Garmin retries at 2/4/8/16/32/64/128s then 12h pauses × 5 days → suspension. The one deliberate exception is the Stop Track lease 503 (#259, ground rules).
- **IPC Inbound v3.1.4** (us → device): POST `{base}/api/Messaging/Message`. Auth: `X-API-Key` header (new keys expire after 6 months by default). Body: `{ Messages: [{ Recipients: [imei], Sender, Timestamp: "/Date(ms)/", Message }] }`. Returns `{ count: N }`. **Message maximum: 1600 characters at the API level since 3.1.2** (2024-11-27). "160 chars MAX, 422 on overage" was the 3.1.1 text and is no longer the API limit. Satellite probes in #284 delivered 300 and 1600 ASCII characters as one intact device message each. **The limit counts UTF-8 bytes, not characters** (#285, 2026-12-15): a 1600-UTF-16-unit message with accents and an emoji (1616 bytes) reached the Mini as one message cut to its first 1600 bytes, and the API still returned 200 with `count: 1`. Anything that sends longer replies must cap by UTF-8 bytes, on a character boundary. `sendReply` refuses any message over 1600 UTF-8 bytes (`MESSAGE_MAX_BYTES`); paging to 160 (`SMS_MAX`) is `buildReply`'s job, and only the four D16 commands use the one-message path (#336). 3.1.4 also documents `POST /api/Messaging/Media` (multipart/form-data; images AVIF YUV444 ≤1080×1080 ≤1 MB; audio Opus in OGG, 8000 bps VBR, ≤30 s, ≤90 KB). #284 satellite probes opened 66,129 / 309,768 / 969,721-byte AVIF YUV444 images and played an ~10 s, 8,800-byte Opus OGG clip. JSON/data-URI media failed with 422; a multipart binary `Media` file succeeded. TrailScribe now uses `/Media` for the `!postimg` image (#337): multipart, ISO-8601 `Timestamp` (unlike `/Message`'s `/Date(ms)/`), one attempt, 15 s timeout. Incoming paired-phone media remains unverified.
- **Tier requirement:** IPC Outbound + Inbound are **Professional/Enterprise only**. Consumer inReach does not expose these APIs — gates the whole architecture (see PRD §8 D2).
- **Message Codes Table** (IPC Outbound rev 2.0.12, p.9 — the authoritative list; unchanged since 2.0.8). Codes TrailScribe routes: `0` Position Report, `3` Free Text, `4` Declare SOS, `10` Start Track, `11` Track Interval, `12` Stop Track. Codes the device also emits that we silent-drop by design: `2` Locate Response, `13` Unknown Index, `14`–`16` Puck Message 1–3, `17` Map Share, **`20` Mail Check**, **`21` Am I Alive**, `24`–`63` Pre-defined Message, `64`–`69` encrypted/binary classes, `3099` Canned Message.
- **mc=20 ("Mail Check") is the device polling for queued inbound messages** (confirmed 2026-09-16 from the spec table, closing #207). It is routine housekeeping, not an error — silent-drop is correct. **Diagnostic value:** because Iridium cannot push, a reply only reaches the device when the device asks for it, so mc=20 arrival timestamps mark exactly when the mailbox was checked. That is the missing timeline in the open "Worker hands off in <6s but the Mini 3 Plus takes up to 75s" question.
- **Device autonomously flaps tracking interval based on motion** (Mini 3 Plus confirmed 2026-05-17 during #197 investigation): `status.intervalChange` toggles between the configured interval (e.g. 120s) and a long stationary-saver value (observed 14400s = 4hr) when the device detects no motion, then reverts when motion resumes. Emitted as mc=11 ("Track Interval") with the new value in `status.intervalChange` (seconds; 0 = unchanged). Short or mostly-stationary sessions can therefore hit MapShare with very few breadcrumbs even when the UI shows a fast interval. **MapShare KML and IPC Outbound mc=0 stream are independent** — MapShare may carry more pings than IPC Outbound delivers for the same window. See #201 for decoding/persisting the current interval to use in refusal SMS hints.

## Workflow

- **2026-11-05 — #152 implementation:** native implementation authorized under PRD D13. Calls are on in production since #340 (Q-TSCALL-2: $1 a call, $5 a UTC day; prices dated 2026-12-20 expire after 30 days and then every call is refused) and off on staging and dev; see `docs/call-setup.md`. Private populated guides belong only in ignored `data/private/`, never GitHub.

- **jared** manages the board: https://github.com/users/brockamer/projects/3 (see `docs/project-board.md`).
- Active arc (approved 2026-11-04): Up Next is ordered #152, #301, #272, #300, #285. #152 authorizes design of a one-way real phone call that speaks supplied text using ElevenLabs; no recipient listening or transcription. Providers, costs and implementation need later sign-off. #285 designs useful outbound media and does not wait on the remaining phone probes; #303 designs incoming phone photos/voice and remains blocked by #284. No calls or feature implementation are authorized by this roadmap cleanup.
- Backlog: #284 High while the paired phone is unavailable; #153/#259 Medium for concrete duplicate-prevention requirements (pull a prerequisite if the call design needs it; the full storage epic is not a design gate); #281 Medium pending an unresolved cross-project operator-surface decision; #275 Low, to ride image work; #246 Low, video deferred; #289/#297 Low maintenance. #155/#154/#99 Low; migrations follow concrete requirements, with no fixed #155 → #153 → #154 sequence. `monthlyTotals` reads one monthly KV rollup key, and #272 provider-credit alerts do not require D1. `!snap`/`!snapimg` (#150) remains closed as not planned. The Up Next column is kept in work order, so a bare `/jared:jared-start` picks the next item.
- Git: `origin` = `git@github.com:brockamer/trailscribe.git` (SSH on this laptop; the HTTPS form documented before 2026-09-13 was the dev.lan checkout), default branch `main`.
- Commit sign-off: `Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>` (update the model name as sessions change; keep the line).

## Ground rules

- **PRD is canonical.** No scope creep without PRD update + sign-off.
- **No new env vars, services, or dependencies** without PRD justification.
- **Reply budget is sacred:** ≤320 chars out (incl. cost suffix if enabled); ≤1600 UTF-8 bytes in one message for `!ai`, `!brief`, `!camp`, `!help` (PRD §8 D16). Longer content goes to email/blog.
- **Serverless ephemerality:** all state in KV (or later DO/D1). No in-memory idempotency/ledger.
- **Auth before processing:** verify `GARMIN_INBOUND_TOKEN` bearer on every Outbound webhook; IMEI must be in allowlist.
- **A comma-separated `imei` is reduced to one sender** (#282). Since Outbound 2.0.9, a message sent via Internet from an account with several devices carries every account IMEI, comma-separated. `resolveSenderImei()` in `src/env.ts` accepts the event when at least one listed IMEI is allowlisted and takes the first allowlisted one as the sender and reply recipient; `handleEvent()` logs `imei_multi` and rewrites `event.imei` before the idempotency key, so nothing downstream sees the list. No listed IMEI allowlisted → `imei_not_allowed`, as below.
- **A rejected IMEI is silent by design:** `handleEvent()` in `src/app.ts` logs `imei_not_allowed` and returns; the route still answers HTTP 200, so Garmin never retries and the device gets nothing. Identical symptom to a dead network — check this first when replies stop.
- **`ipc_unknown_fields` (warn) means Garmin sent a field the code does not know** (#399). `src/core/unknown-fields.ts` compares each webhook's field names with the documented lists and logs path, kind and message code, never a value. When a guide refresh adds a field, add its name there; when the line appears, check the live guide first.
- **`/garmin/ipc` answers 503 in exactly one case** (#259). A Stop Track (mc 12) runs under a lease, `track_lease:<key>` in `TS_IDEMPOTENCY` (120 s TTL), claimed in `runStopTrack()` in `src/app.ts`, deleted when the handler ends and also passed to `waitUntil`. A re-delivery of the same event that finds the lease live gets 503 and logs `stop_track_lease_busy` (warn, `key`, `leaseAgeMs`), so Garmin retries instead of dropping a post whose first request was cancelled. The TTL bounds the 503s; then a retry completes as a no-op or resumes from the checkpoints. Every other path still answers 200. KV has no compare-and-set, so the lease narrows the overlap window without closing it; #153 is the durable fix. `stop_track_lease_busy` lines for one `key` spanning more than ~180 s (the TTL plus KV's 60 s default read caching) mean a lease is not expiring — investigate.
- **A malformed env stops `/garmin/ipc` with one error line** (#212). `checkEnv()` in `src/env.ts` runs the zod schema on every authenticated webhook; any failure, or `IPC_INBOUND_DRY_RUN=true` in production, logs `env_invalid` (level error, with variable and rule names, never values) and answers HTTP 200 without reading the events. 200 is deliberate: Garmin's retries cannot repair config, and a fault left for 5 days suspends the tenant. Messages sent during the fault are lost and must be resent. The device symptom is the same as a rejected IMEI, so when replies stop, look for `env_invalid` and `imei_not_allowed` in Workers Logs. `GET /health` runs the same check and returns `env_ok` (boolean only; a failure also logs `env_invalid` with the names). Curl it after every deploy or `wrangler secret put` — secrets are write-only, and this is the only read-back.
- **`!postimg` finishes in a second request** (#268, PRD §8 D12). `startPostImg` answers Garmin in seconds and writes `job:<idemKey>`; Replicate's signed callback to `POST /replicate/callback` runs `finishPostImg` inside `waitUntil` and sends the one SMS. The callback answers 413 for a body over 256 KiB (`replicate_body_too_large`), 401 for a bad signature, 503 for a retryable fault (signing secret unavailable, job record not visible yet, invalid env) and 200 for everything else. A `!postimg` that never gets its reply: the reliable marker is a `postimg_deferred` line with no later `postimg_finish_ms` for the same `key` (both log `key`). What explains it: `replicate_signature_failed` (key or secret problem), `replicate_callback_ignored` with `no_key` (query string lost), `replicate_callback_job_missing` (record not visible), `replicate_secret_fetch_failed`, Cloudflare's "waitUntil() tasks did not complete within the allowed time" warning (finish cut off); since #340 neither staging nor production stores automatic invocation logs, so that warning may appear only in `wrangler tail`, and a cut-off finish then shows in stored logs only as the missing `postimg_finish_ms`, and, when `postimg_finish_ms` is there but no SMS arrived, `reply_send_failed`, `postimg_publish_failed` (usually no post, but a failure after the commit can leave one; the Worker then tries an error SMS) or `postimg_finish_error`, all of which carry `key`. When `postimg_finish_ms` is there, no SMS arrived and none of `reply_send_failed`, `postimg_publish_failed` or `postimg_finish_error` appears, `reply_sent` (with `key`) means Garmin accepted the send and the SMS waits for the device's next mailbox check (mc=20); `ipc_inbound_dry_run` (with `key`) means `IPC_INBOUND_DRY_RUN` was on and no SMS was sent at all. `reply_send_failed` follows a published post or a failed publish; check `postimg_publish_failed` for the same `key` to tell which. `replicate_signature_failed` and `replicate_secret_fetch_failed` carry no `key`; match them by time. There is no sweep. Recovery: check the journal first, then resend (a late callback plus a resend gives two posts). The stored Workers Logs can occasionally miss a line (seen 2026-10-14: one staging callback's stored copy lacked its last line, which `wrangler tail` showed was printed), so a missing `postimg_finish_ms` is a reason to check the journal, not proof of failure. **Device image (#337):** the image step runs last in `runFinish`, after the job delete and `postimg_finish_ms`, so `postimg_finish_ms` no longer means everything finished. After a sent text reply it logs `postimg_media_sent`, or one `postimg_media_failed` with `stage` (`claim`, `transform`, `too_large` or `send`; send adds `status`/`code`), or `postimg_media_skipped` (`already_claimed`). None of the three after a sent text reply means the step was cut off or never started (no image on the text-only path). A missing `IMAGES` binding shows as stage `transform`; Images error 9422 (free plan, 5,000 transformations a month) shows as `transform` with `code: 9422`. Claim key `media_claim:<key>` in `TS_IDEMPOTENCY` (48 h) is written before the transform: an ambiguous failure loses the image and never resends. Under `IPC_INBOUND_DRY_RUN` the send logs `ipc_inbound_media_dry_run`; a 200 logs `ipc_inbound_media_sent`; an unreadable 200 body logs `ipc_inbound_media_body_unreadable` (warn, counted as delivered). Never log the signing secret or the `webhook-signature` header.
- **Provider-credit alerts are production only** (#272, PRD §8 D14). The cron `0 */6 * * *` is in `[env.production.triggers]` only; do not add a top-level `[triggers]`, because Wrangler would inherit it into staging and dev. Staging and dev log `credit_alert_suppressed` and send nothing. Call-time alerts leave the request through `waitUntil`, so a slow provider or Resend cannot delay the Garmin or Replicate answer. When an alert is missing, search Workers Logs for `credit_alert_*` and `credit_check_*`. Operator guide: `docs/credit-alerts.md`.
- **Never commit secrets.** Wrangler Secrets only. `.dev.vars` gitignored; `.dev.vars.example` tracked.
- **Salvage aggressively per Verdict B:** keep grammar, `ParsedCommand`, env schema shape, docs, link builders. Rebuild tool adapters, idempotency/ledger stores, Garmin adapters, webhook auth.
- **Test seams with fixtures** (`tests/fixtures/` with recorded Garmin event payloads), not mocks of Garmin's API shape.

## Useful files to read first

1. `docs/PRD.md` — canonical product/engineering spec (sign-off pending)
2. `materials/TrailScribe_ Your AI Companion for Off-Grid Adventures.pptx.txt` — personas + product vision
3. `materials/TrailScribe Deep Research Report.txt` — architecture rationale (Workers, phased KV→DO→D1)
4. `materials/Garmin IPC Outbound.pdf` (v2.0.10; the live guide is 2.0.12) — Outbound webhook contract (auth, schema, retry)
5. `materials/Garmin IPC Inbound.pdf` (v3.1.4) — Inbound API contract (X-API-Key, message limit, media, error codes)
6. `src/core/grammar.ts` — command parser (note: `src/agent/` does not exist)
7. `docs/field-commands.md` — command UX reference (operator-facing)
8. `docs/superpowers/specs/archived/2026-09/2026-05-01-tracking-session-artifacts-design.md` — Mode B tracking design (archived 2026-09-13; plan at `docs/superpowers/plans/archived/2026-09/2026-05-03-tracking-session-artifacts.md`)
9. `docs/resume-2026-09.md` — state of play after the 2026-05 → 2026-09 dormancy
