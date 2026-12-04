# Outbound media — design (#285)

**Status:** draft, 2026-12-02. Foreman rulings recorded: B (device image for `!postimg`) proceeds on the Cloudflare Images free path, gated on one device test; D (spoken replies) is deferred. Operator, 2026-12-04: A1 (replies up to 1600 characters as one message) and C1 (a route map in the journal track post). The account is on the Workers Free plan (F1). Still open: round 2 (image cost, device tests P1 and P2). Nothing here is approved for implementation yet.

## Intent

The #284 satellite probes proved that TrailScribe can put more on the inReach than two 160-character pages: one 1600-character text message, AVIF images up to 1 MB and short Opus clips. This design decides which of those capabilities are worth using, and how, for the four consumers named in #285:

1. Longer text replies (A).
2. The generated `!postimg` image sent to the device (B).
3. Maps: a position map for `!where`, a route map for track posts (C).
4. Spoken `!brief` / `!ai` output (D).

## Goals

- Use each capability only where it serves the operator in the field better than what exists today.
- No change to a command's behavior until its consumer is approved, its PRD amendment is signed off and any device test it depends on has passed.
- Every new path fails soft: a media failure never loses the post, the text reply or the journal link.

## Non-goals

- Incoming photos and voice from the paired phone. That is #303, still blocked by #284.
- Video (#246).
- Implementing more than one consumer at a time. Each accepted consumer becomes its own child issue.

## Anti-goals

- No new paid plan or paid service without the operator's approval. The foreman ruled that nothing may depend on the Workers Paid plan until the operator states which plan the account has (F1 below).
- No location exposure beyond PRD §8 D11 without an explicit operator decision.

## Facts this design rests on

**Garmin IPC Inbound 3.1.4** (`materials/Garmin IPC Inbound.pdf`, error table and "IPC V2 Media Message Specifications"):

- `POST /api/Messaging/Message`: a text message may not be empty and has a maximum length of 1600 characters (error 5, `InvalidMessageError`). The guide states no character-encoding rule.
- `/Message` also accepts a `ReferencePoint` (coordinates plus an optional label). The device shows it as a point on its own map. No image is involved.
- `POST /api/Messaging/Media`: multipart/form-data with `Recipients`, `Sender`, `Message` (a text caption) and `Timestamp`, plus the media file.
- Images: AVIF, at most 1080×1080, pixel format YUV444, at most 1 MB. "Set the encoder quality as necessary to fit the size constraint." The guide names no bit depth.
- Audio: Opus (libopus) in OGG, 8000 bps VBR, at most 30 s and 90 KB. "Internally, audio files are encoded as OGG 8000 Hz, VBR, mono."

**#284 satellite probes** ([results](https://github.com/brockamer/trailscribe/issues/284#issuecomment-6639362208)): 300 and 1600 ASCII characters each arrived as one message. AVIF YUV444 images of 66,129, 309,768 and 969,721 bytes opened. A 10 s, 8,800-byte Opus/OGG clip played. JSON and data-URI media returned 422; a multipart binary part named `Media` succeeded (HTTP 200 in 2.7–3.9 s for the images). Device receive times were not recorded. The #284 comment still says "#285 remains gated"; the #285 body and the 2026-11-04 split supersede it, so this design does not wait on the phone probes.

**Today's code:** `SMS_MAX` and `MAX_MESSAGE_CHARS` are 160 (`src/core/reply.ts`, `src/adapters/outbound/garmin-ipc-inbound.ts`). `buildReply` makes at most two pages and keeps links whole. `!ai`, `!brief` and `!camp` send anything over 320 characters to email. `deliver()` in `src/adapters/outbound/deliver.ts` is the media seam and throws for media today. `!weather` already sends `°`, so at least that non-ASCII character reaches the device in a short message.

**Replicate output:** `!postimg` requests `flux-2-max` at `resolution: "2 MP"` and receives WebP. The three most recent journal images are 1424×1424 WebP, YUV 4:2:0, 169–482 KB.

**Workers plan (Free; F1, operator 2026-12-04):** the Free plan allows 10 ms CPU per request, which rules out any AVIF or Opus encoder that runs inside the Worker (for example `@jsquash/avif`). The Paid plan ($5/month) allows 30 s by default.

## Measurement: AVIF through the Cloudflare Images binding (2026-12-02)

A throwaway Worker (`trailscribe-avif-spike`, deleted after the run) on the same account converted the three journal WebP images with `env.IMAGES.input(bytes).transform({ width: 1080, height: 1080, fit: "scale-down" }).output({ format: "image/avif", quality })`.

| Image (source WebP) | Quality | AVIF bytes | Wall time |
| ------------------- | ------- | ---------- | --------- |
| slow-road (169 KB)  | 75      | 57,681     | 0.66 s    |
| slow-road           | 50      | 30,810     | 0.15 s    |
| clear-wind (482 KB) | 75      | 225,157    | 0.48 s    |
| clear-wind          | 50      | 147,629    | 0.25 s    |
| holy-hell (438 KB)  | 75      | 206,292    | 0.49 s    |
| holy-hell           | 50      | 127,928    | 0.22 s    |

- **Chroma: YUV444**, at 1080×1080, every output. Checked with `ffprobe` on the output bytes, after confirming `ffprobe` reports `yuv444p` and `yuv420p` correctly on two AVIFs encoded locally with libaom.
- **Bit depth: 10-bit** (`yuv444p10le`, AV1 High profile). The binding has no bit-depth option. The #284 test images' bit depth was not recorded, so whether the device decodes 10-bit AVIF is **unverified**. This is the gate for B (device test P2 below).
- **CPU: 2–3 ms per request.** The encode runs in Cloudflare's image service, not in the Worker, so the path fits the Free plan's 10 ms limit.
- **Inside `waitUntil`:** the same transform run after the response (the `!postimg` callback's shape) finished in 0.56–0.73 s with 3–5 ms CPU (`clear-wind`, quality 75 and 60: 225,157 and 178,733 bytes). Read from the stored Workers Logs.
- **Cost:** the binding counts as an Images transformation. The Free plan includes 5,000 unique transformations a month; past that, new transformations return error 9422 and nothing is charged ([pricing](https://developers.cloudflare.com/images/pricing/)). One `!postimg` uses one.
- All outputs are 4–30 times under the 1 MB cap at quality 75.

## A — Longer replies (operator: A1)

**Decided 2026-12-04 (operator, through the foreman): A1.** The long-answer commands reply in one message of up to 1600 characters, with no paging. Device test P1 (non-ASCII text) is still a precondition for the build.

Options sent to the operator through the foreman:

1. **A1 (recommended): one message of up to 1600 characters** for the long-answer commands (`!ai`, `!brief`, `!camp`, `!help`). No `(1/2)` paging. Links stay whole. Email only when the answer passes 1600. Precondition: device test P1 (non-ASCII text).
2. **A2: one message of up to about 640 characters**, email past that.
3. **A3: keep the 320-character, two-page contract.**

What A1 or A2 would change, for the builder:

- `SMS_MAX` / `MAX_MESSAGE_CHARS`, `buildReply` and its link rules, and the `REPLY_MAX` overflow thresholds in `ai.ts`, `brief.ts` and `camp.ts`. The prompts that ask the model for a short answer would change with them.
- The PRD §2 "Reply budget (hard contract)", the AGENTS.md reply contract and `docs/field-commands.md`.
- The cost suffix stays on the last (only) message.
- Commands whose replies already fit in 160 characters do not change.

The taste question is the operator's: how much text they want to read on the Mini's screen, and whether a long answer is better there than in email.

## B — `!postimg` image to the device (foreman: proceed on the free path; gated on P2)

**Data path.** `finishPostImg` (the Replicate callback, inside `waitUntil`, PRD §8 D12) already holds the WebP bytes from `fetchOutput`. After the journal commit and the text reply, which are unchanged:

1. Transform the bytes with the Images binding: fit inside 1080×1080 (a 4:3 image from #275 becomes 1080×810), AVIF, quality 75. If the result is over 1 MB, retry once at quality 50; if still over, skip the image.
2. `deliver(imei, { pages: [], media })` sends one multipart `POST /api/Messaging/Media`: the AVIF as the `Media` file part, the post title as the `Message` caption (at most 160 characters), `Recipients`, `Sender` and an ISO-8601 `Timestamp`, as in the #284 probe.
3. This step runs under its own `withCheckpoint` (`media`), so a re-delivered callback does not send the image twice.

**Reply behavior.** The text reply stays as it is today (`Posted: <title>` plus the journal link), and is sent first, so the operator gets the same confirmation even if the image fails. The image follows as a second message.

**Failure.** Any transform or `/Media` failure logs one `postimg_media_failed` line (with `key`, the stage, and the HTTP status or error code; never the bytes) and ends the command normally. The post and the text reply are already done. There is no retry beyond the IPC adapter's existing policy.

**Time.** About 0.2–0.7 s for the transform plus 2.7–3.9 s for the `/Media` upload (#284), well inside the time left after the response.

**Cost.** Images: $0 within 5,000 transformations a month. Garmin: depends on F2. No ledger entry for the transform. No new LLM or image-generation spend.

**Privacy and retention.** The image is already public in the journal. Sending it to the device adds Garmin as a holder of the image, under the same account that already carries the operator's messages. The Worker holds the bytes in memory only.

**Configuration.** One new binding, `[images] binding = "IMAGES"`, in each `wrangler.toml` environment. No new secret, env var or package dependency. This is a new Cloudflare product in use, so it needs a PRD amendment (the PRD lists "Image Resizing" as an option, not approved infrastructure).

**Gates before a child issue is filed:** device test P2 passes; F2 is answered; the operator approves the PRD amendment.

## C — Maps (operator: C1)

**Decided 2026-12-04 (operator, through the foreman): C1.** A route map in the journal track post, from a new map service on its free tier with a sign-up API key. No `!where` device map. The map trims the start and end of each track, and a stationary session gets no map. This changes PRD §8 D11: the child issue's design writes the D11 amendment, with the provider pick and the trim distance. The `omit` precision case below was not part of the question; that design proposes it.

Options sent to the operator through the foreman:

1. **C1 (recommended): a route map in the journal track post; no `!where` device map.** A journal image is PNG or JPEG and needs no AVIF step. The device already shows its own position, and the `!where` reply already carries Google Maps and MapShare links.
2. **C2: C1 plus a `!where` map image to the device** (through the B path).
3. **C3: no maps.**

Either C1 or C2 needs:

- **A map provider with an API key** (a new service and a new secret). Candidates, all with a free tier that fits a hobby project: Mapbox Static Images (50,000 a month free, polyline and GeoJSON overlays, up to 1280×1280), Thunderforest (Hobby plan free, has outdoor and landscape styles, each static map counts as 10 tile requests), Geoapify (3,000 credits a day). Which provider is a later pick.
- **A privacy rule.** A route map shows exactly what `JOURNAL_LOCATION_PRECISION` rounding and the stationary rule hide (PRD §8 D11), and it sends the route's coordinates to the map provider. A starting proposal: no map for a stationary session; no map when precision is `omit`; trim the first and last part of the route (for example 500 m) so the map does not show where the operator slept or parked. The rule is the operator's to set.

**Not pursued now:** an IPC `ReferencePoint` (a waypoint on the device's own map) is a no-image, no-provider way to send a place to the device. No current command needs it; it is recorded here for a later design.

## D — Spoken `!brief` / `!ai` (foreman: defer)

Deferred, with no ElevenLabs spend. The reasons:

- **Less content than text.** 30 s at 8 kbps holds about 75 spoken words, about 400 characters. A1 would allow 1600 characters as text.
- **No proven encode path.** ElevenLabs's lowest Opus output is 48 kHz at 32 kbps (`opus_48000_32`), so a 30 s clip is about 120 KB, over the 90 KB cap. Its documentation does not say whether the Opus output is in an OGG container. Getting to 8 kbps would need an Opus encoder in the Worker (no wasm encoder has been shown to run in Workers, and it needs the Paid plan's CPU) or a Garmin-side re-encode that the guide hints at ("internally, audio files are encoded as OGG 8000 Hz") but nobody has tested.
- **Cost class.** TTS adds $0.04–0.08 per 1,000 characters (ElevenLabs pricing), a new cost class for a reply.

Revisit when there is a real eyes-free use (for example while riding) or when #152 makes a TTS path available. A cheap first step then would be one device test of an unconverted `opus_48000_32` clip of 20 s or less.

## Facts the operator holds

- **F1.** Is the Cloudflare account on the Workers Free or Paid plan? Nothing in this design needs Paid; D and any in-Worker encoder would. **Answer (2026-12-04): Free.** The operator's billing email holds one Cloudflare invoice, the 2026-04-23 domain registration, and no Workers Paid or other recurring charge. The Cloudflare API could not confirm it: the deploy token has no billing permission (error 10000). **Constraint for the build:** the #272 credit check already uses about 7 ms of the 10 ms CPU limit. Every slice that adds Worker CPU (link handling for 1600-character replies, the map request and image handling, the B transform call) measures its CPU on staging from the stored Workers Logs, and is flagged to the operator before merge if a request would pass about 8 ms.
- **F2.** Does the Garmin Professional Unlimited plan make media messages to the device $0, or only text?

## Device tests (operator, $0 if F2 says so)

- **P1 (for A).** One message of about 1600 characters with non-ASCII text (`°`, `é`, `’`, `—` and one emoji). Pass: it arrives as one message with every character shown correctly. If not, A1 normalizes replies to ASCII-safe characters first.
- **P2 (for B).** One `/Media` message carrying a 10-bit YUV444 AVIF from the Images binding (the 225 KB `clear-wind` output above), with a caption. Pass: the image opens and the caption shows. If it fails, B needs an 8-bit encoder, which means an in-Worker encoder (Paid plan) or another service, and comes back to the operator.

Delivery time for long text and for media over satellite has never been recorded. P1 and P2 should record the device receive time.

## Child issues (after approval)

File only what is accepted, each with native dependency edges:

- B: `!postimg` image to the device. Blocked by P2 and the PRD amendment.
- A: the new reply contract, if A1 or A2 is chosen. Blocked by P1.
- C: the journal track map, if chosen. Its own provider pick and privacy rule go in that issue's design.

## Left to the builder

- The exact caption text, inside the 160-character cap.
- Whether the media step shares the text reply's checkpoint record or has its own key (it must not resend on a re-delivered callback).
- Test seams: a recorded `/Media` 200 response and 422 body as fixtures, following the project's fixture rule.
