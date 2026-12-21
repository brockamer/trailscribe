import { sha256Hex } from "../idempotency.js";
import { z } from "zod";
import type { Env } from "../../env.js";
import { parseCallConfig, type CallConfig } from "./config.js";
import type { CallRecord, CallRequest, CallTotals, CallOutcome } from "./types.js";
import { nextWake } from "./schedule.js";
import { admissionRefusal, constantTimeEqual, estimateCallMicroUsd } from "./policy.js";
import {
  callScriptRequest,
  generateCallScript,
  scriptCost,
  isValidUsage,
  CallScriptError,
} from "./script.js";
import { normalizeUlaw, ulawToWav } from "./audio.js";
import {
  lookupDestination,
  createCallOnce,
  readCall,
  TwilioRejected,
} from "../../adapters/telephony/twilio.js";
import { inspectSubscription, synthesizeOnce } from "../../adapters/ai/elevenlabs.js";
import { buildReply } from "../reply.js";
import { settleWithin } from "./settle.js";
import { makeProviderWatch } from "../credit-alerts.js";
import { sendReply } from "../../adapters/outbound/garmin-ipc-inbound.js";
import { BUDGET_REJECTION_MESSAGE, checkBudget } from "../budget.js";
import { appendCostSuffix } from "../../env.js";
import { monthlyTotals } from "../ledger.js";
import { CallNotPlaced } from "./errors.js";
import { formatCallOutcome, classifyStepError } from "./outcome.js";
import { applyCreateResult, MONITOR_AFTER_DIAL_MS, type CreateResult } from "./create-result.js";
import { usageTotals, accountingOwed, blankCallTotals as blank } from "./accounting.js";
const requestSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  imei: z.string().regex(/^\d{15}$/),
  eventAt: z.number().finite(),
  receivedAt: z.number().finite(),
  number: z.string().max(32),
  note: z.string().max(1600),
});
// Twilio TimeLimit is 250 s and machine detection can take 60 s: 1 + 2*80 + 60 = 221,
// leaving ~29 s for media fetch so the <Redirect> to `finished` still runs.
const MAX_LOOPED_AUDIO_SECONDS = 80;
/** How long a served audio link stays valid after the request arrived. */
const MEDIA_TTL_MS = 900000;
/** Time the call itself needs the media: 60 s ring, 59 s detection, pause and fetch. */
const DIAL_MEDIA_MARGIN_MS = 180000;
const terminalStatuses = ["completed", "busy", "failed", "no-answer", "canceled"];
/** Deployment-scoped durable owner of admission, paid-stage claims and call results. */
export class CallCoordinator {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}
  private async schedule(at = Date.now() + 1000): Promise<void> {
    const old = await this.state.storage.getAlarm();
    if (old === null || old > at) await this.state.storage.setAlarm(at);
  }
  private async change(key: string, fn: (r: CallRecord) => void): Promise<CallRecord | undefined> {
    return this.state.storage.transaction(async (tx) => {
      const r = await tx.get<CallRecord>("call:" + key);
      if (!r) return;
      fn(r);
      await tx.put("call:" + key, r);
      const alarm = await tx.getAlarm();
      const next = r.stage === "terminal" || !r.claimed ? Date.now() + 1000 : r.deadline;
      if (r.stage !== "terminal" && (alarm === null || alarm > next)) await tx.setAlarm(next);
      return r;
    });
  }
  /** Internal binding API; the public Worker authenticates before forwarding. */
  async fetch(request: Request): Promise<Response> {
    const u = new URL(request.url);
    if (u.pathname === "/admit") {
      const p = requestSchema.safeParse(await request.json());
      if (!p.success) return new Response(null, { status: 400 });
      await this.admit(p.data);
      return Response.json({ accepted: true });
    }
    if (u.pathname === "/totals") {
      const records = await this.state.storage.list<CallRecord>({ prefix: "call:" });
      for (const r of records.values()) await this.account(r);
      return Response.json(
        (await this.state.storage.get("totals:" + (u.searchParams.get("period") ?? ""))) ?? blank(),
      );
    }
    if (u.pathname === "/event") {
      return this.event((await request.json()) as Record<string, string>);
    }
    if (u.pathname === "/media") {
      const r = await this.state.storage.get<CallRecord>("call:" + u.searchParams.get("key"));
      if (
        !r ||
        r.stage === "terminal" ||
        !r.mediaToken ||
        !(await constantTimeEqual(r.mediaToken, u.searchParams.get("token") ?? "")) ||
        Date.now() > r.receivedAt + MEDIA_TTL_MS ||
        !r.audioKey
      )
        return new Response(null, { status: 404 });
      const range = request.method === "HEAD" ? null : request.headers.get("Range");
      if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))
        return new Response(null, { status: 416 });
      let object: R2ObjectBody | null | undefined;
      try {
        object = await this.env.TS_CALL_AUDIO?.get(
          r.audioKey,
          range ? { range: request.headers } : undefined,
        );
      } catch {
        return new Response(null, { status: range ? 416 : 503 });
      }
      if (!object) return new Response(null, { status: 404 });
      const part = range ? object.range : undefined;
      const offset = part ? ("suffix" in part ? object.size - part.suffix : (part.offset ?? 0)) : 0;
      const length = part
        ? "suffix" in part
          ? part.suffix
          : (part.length ?? object.size - offset)
        : object.size;
      // Only a GET reaching the end of the object counts as served; a HEAD or short range proves nothing about playback.
      if (request.method === "GET" && offset + length >= object.size) {
        try {
          await this.change(r.key, (current) => {
            if (current.stage !== "terminal") current.mediaServed = true;
          });
        } catch {
          // A missing mark is the safe failure: "finished" is simply not claimed.
          console.warn(
            JSON.stringify({ event: "call_media_marker_failed", level: "warn", key: r.key }),
          );
        }
      }
      return new Response(request.method === "HEAD" ? null : object.body, {
        status: range ? 206 : 200,
        headers: {
          "Content-Type": "audio/wav",
          "Content-Length": String(length),
          "Cache-Control": "private, no-store",
          "Accept-Ranges": "bytes",
          ...(range
            ? { "Content-Range": `bytes ${offset}-${offset + length - 1}/${object.size}` }
            : {}),
        },
      });
    }
    return new Response(null, { status: 404 });
  }
  private async admit(q: CallRequest): Promise<void> {
    await this.state.storage.transaction(async (tx) => {
      if (await tx.get("call:" + q.key)) return;
      const active = await tx.get<string>("active");
      const now = Date.now();
      const reason = admissionRefusal(q.eventAt, now, !!active);
      const r: CallRecord = {
        ...q,
        receivedAt: now,
        stage: reason ? "terminal" : "admitted",
        step: reason ? "done" : "preflight",
        claimed: false,
        generation: 0,
        deadline: now + 30000,
        day: new Date(now).toISOString().slice(0, 10),
        reservation: 0,
        costs: {},
        ...(reason ? { reason, outcome: "refused", terminalAt: now } : {}),
      };
      await tx.put("call:" + q.key, r);
      if (!reason) await tx.put("active", q.key);
      await tx.setAlarm(now + 1000);
    });
  }
  private async finish(
    key: string,
    outcome: CallOutcome,
    reason?: string,
    terminalStatus?: string,
    failedStep?: CallRecord["failedStep"],
    options: { createRejected?: boolean; stepNotStarted?: boolean } = {},
  ): Promise<void> {
    await this.state.storage.transaction(async (tx) => {
      const r = await tx.get<CallRecord>("call:" + key);
      if (!r || r.stage === "terminal") return;
      const wasUnstarted = !r.claimed && r.step === failedStep;
      const preDial = outcome === "not_placed" || outcome === "preparation_uncertain";
      const dialMayHaveHappened =
        !!r.sid ||
        r.stage === "active" ||
        (r.stage === "dial_submitted" && !(options.createRejected && !r.sid));
      const downgrade = !terminalStatus && preDial && dialMayHaveHappened;
      if (downgrade)
        console.log(
          JSON.stringify({
            event: "call_outcome_downgraded",
            level: "warn",
            key,
            from: outcome,
            stage: r.stage,
          }),
        );
      r.stage = "terminal";
      r.step = "done";
      r.outcome = terminalStatus
        ? this.outcome(r, terminalStatus)
        : downgrade
          ? "unknown"
          : outcome;
      r.reason = downgrade ? undefined : reason;
      if (failedStep) r.failedStep = failedStep;
      if (options.stepNotStarted && wasUnstarted) r.stepNotStarted = true;
      r.terminalAt = Date.now();
      r.token = undefined;
      r.tokenHash = undefined;
      r.mediaToken = undefined;
      await tx.put("call:" + key, r);
      if ((await tx.get("active")) === key) await tx.delete("active");
      await tx.setAlarm(Date.now() + 1000);
    });
    await this.schedule();
  }
  /** Alarms resume only unclaimed stages and reconcile claimed ones without paid retries. */
  async alarm(): Promise<void> {
    const records = await this.state.storage.list<CallRecord>({ prefix: "call:" });
    for (const record of records.values()) {
      try {
        if (record.stage === "terminal") {
          await this.cleanupAndReport(record);
          continue;
        }
        if (record.claimed) {
          if (Date.now() >= record.deadline) {
            if (record.step === "dial" || record.step === "monitor") await this.monitor(record);
            else await this.finish(record.key, "preparation_uncertain");
          }
        } else await this.run(record);
      } catch (e) {
        console.log(
          JSON.stringify({
            event: "call_step_failed",
            level: "error",
            key: record.key,
            step: record.step,
            error: e instanceof Error ? e.message.slice(0, 120) : "unknown",
          }),
        );
        // Not finish() for a terminal record (#373): it changes nothing there, but
        // it re-arms the alarm at now + 1 s, which would defeat nextWake's backoff,
        // and a storage reject inside it would end alarm() before the next alarm.
        if (record.stage === "terminal") continue;
        const { outcome, reason } = classifyStepError(e, record.step);
        const failedStep =
          record.step === "monitor" || record.step === "done" ? "dial" : record.step;
        // A reject here must not end alarm() before the next alarm is set (#377).
        try {
          await this.finish(record.key, outcome, reason, undefined, failedStep);
        } catch (f) {
          console.log(
            JSON.stringify({
              event: "call_finish_failed",
              level: "error",
              key: record.key,
              step: record.step,
              error: f instanceof Error ? f.message.slice(0, 120) : "unknown",
            }),
          );
        }
      }
    }
    const remaining = (await this.state.storage.list<CallRecord>({ prefix: "call:" })).values();
    let wake = Infinity;
    for (const r of remaining) {
      // A throw here must not reject alarm() before the next alarm is set: the
      // runtime gives up on a rejected alarm and strands the record (#373).
      // account() is idempotent, so the next wake retries it.
      let latest = r;
      try {
        latest = (await this.account(r)) ?? r;
      } catch (e) {
        console.log(
          JSON.stringify({
            event: "call_account_failed",
            level: "error",
            key: r.key,
            error: e instanceof Error ? e.message.slice(0, 120) : "unknown",
          }),
        );
      }
      wake = Math.min(wake, nextWake(latest, Date.now()));
    }
    // Earliest real duty, never sooner than 1 s from now (bounds a past-due duty to one run a second).
    // `schedule` keeps any earlier alarm that another path set during this run.
    if (wake !== Infinity) await this.schedule(Math.max(wake, Date.now() + 1000));
  }
  private async claim(
    r: CallRecord,
    timeout: number,
    onStale?: (stale: boolean) => void,
  ): Promise<CallRecord | undefined> {
    let claimed = false;
    const result = await this.change(r.key, (current) => {
      claimed = false;
      onStale?.(false);
      if (current.stage === "terminal" || current.claimed || current.generation !== r.generation)
        return;
      // A paid step is never claimed for a message that can no longer play.
      if (
        onStale &&
        (current.step === "script" || current.step === "audio") &&
        Date.now() > current.receivedAt + MEDIA_TTL_MS - DIAL_MEDIA_MARGIN_MS
      ) {
        onStale(true);
        return;
      }
      current.claimed = true;
      current.generation++;
      current.deadline = Date.now() + timeout;
      if (current.step === "audio") current.audioKey = "call/" + current.key + ".wav";
      claimed = true;
    });
    if (!claimed) return;
    await this.schedule(result!.deadline);
    return result;
  }
  private async advance(r: CallRecord, fn: (current: CallRecord) => void): Promise<boolean> {
    let applied = false;
    await this.change(r.key, (current) => {
      applied = false;
      if (
        current.stage === "terminal" ||
        current.generation !== r.generation ||
        Date.now() > current.deadline
      )
        return;
      fn(current);
      current.claimed = false;
      current.generation++;
      applied = true;
    });
    if (applied) await this.schedule();
    return applied;
  }
  private config(): CallConfig {
    const c = parseCallConfig({ ...this.env, CALL_ENABLED: "true" });
    if (!c) throw new Error("Calls disabled");
    return c;
  }
  private async run(original: CallRecord): Promise<void> {
    if (this.env.CALL_ENABLED !== "true") {
      await this.finish(original.key, "refused", "Calls disabled. No call placed.");
      return;
    }
    const c = this.config();
    const timeout = original.step === "script" ? 90000 : original.step === "audio" ? 180000 : 30000;
    let tooOld = false;
    const r = await this.claim(original, timeout, (stale) => (tooOld = stale));
    if (tooOld) {
      // A script or audio step is claimed once and a claimed step never returns to unclaimed,
      // so an unclaimed record here has sent no paid request for this step.
      await this.finish(
        original.key,
        "not_placed",
        "No call placed: the message got too old to play. Resend if still needed.",
        undefined,
        original.step as "script" | "audio",
        { stepNotStarted: true },
      );
      return;
    }
    if (!r) return;
    const signal = AbortSignal.timeout(timeout);
    if (r.step === "preflight") {
      const quote = await lookupDestination(r.number, c);
      const entitlement = await inspectSubscription(c);
      if (entitlement.remainingCredits < 2400 * c.rates.ttsCreditsPerChar)
        throw new CallNotPlaced("No call placed: voice credits are low.");
      const inputBound =
        new TextEncoder().encode(JSON.stringify(callScriptRequest(r.note, c, this.env))).length +
        256;
      const budget = await checkBudget(
        { ...this.env, TS_CALLS: undefined },
        inputBound + 3000,
        r.day,
      );
      const daily = (await this.state.storage.get<CallTotals>("totals:" + r.day)) ?? blank();
      if (!budget.allowed || budget.remaining - daily.tokens < inputBound + 3000)
        throw new CallNotPlaced("No call placed. " + BUDGET_REJECTION_MESSAGE);
      const reserve = estimateCallMicroUsd(inputBound, c, quote);
      const ok = await this.state.storage.transaction(async (tx) => {
        const current = await tx.get<CallRecord>("call:" + r.key);
        if (
          !current ||
          current.generation !== r.generation ||
          current.stage === "terminal" ||
          Date.now() > current.deadline
        )
          return false;
        const used = (await tx.get<number>("reserved:" + r.day)) ?? 0;
        if (
          reserve > Math.floor(c.CALL_MAX_USD * 1e6) ||
          used + reserve > Math.floor(c.CALL_DAILY_MAX_USD * 1e6)
        )
          return false;
        await tx.put("reserved:" + r.day, used + reserve);
        current.reservation = reserve;
        current.held = reserve;
        current.tokenReservation = inputBound + 3000;
        current.quote = quote;
        current.number = quote.e164;
        current.step = "script";
        current.stage = "preparing_script";
        current.claimed = false;
        current.generation++;
        await tx.put("call:" + r.key, current);
        await tx.setAlarm(Date.now() + 1000);
        return true;
      });
      if (!ok) {
        await this.finish(
          r.key,
          "refused",
          "Call refused: cost, budget or preparation deadline exceeded.",
        );
        return;
      }
      await this.schedule();
    } else if (r.step === "script") {
      let script: Awaited<ReturnType<typeof generateCallScript>>;
      // A Durable Object has no request waitUntil: collect the alert work and settle it here.
      const pending: Promise<unknown>[] = [];
      const watch = makeProviderWatch(this.env, (p) => pending.push(p));
      const settleAlerts = () =>
        settleWithin(pending, 10_000, () =>
          console.warn(
            JSON.stringify({ event: "call_credit_alert_wait_timeout", level: "warn", key: r.key }),
          ),
        );
      {
        try {
          script = await generateCallScript(r.note, c, this.env, signal, watch);
        } catch (e) {
          // A response was billed even though its content failed validation: record the spend
          // before the record reaches terminal so accounting can release the reservation.
          const usage = e instanceof CallScriptError ? e.usage : undefined;
          // Deliberately no generation/deadline guard: billed usage must never be dropped.
          if (isValidUsage(usage)) {
            try {
              await this.change(r.key, (current) => {
                if (current.stage !== "terminal") current.costs.script = scriptCost(usage, c.rates);
              });
            } catch {
              // Keep the original script error; a storage fault must not change the outcome.
              console.warn(
                JSON.stringify({
                  event: "call_script_cost_write_failed",
                  level: "warn",
                  key: r.key,
                }),
              );
            }
          }
          await settleAlerts();
          throw e;
        }
      }
      // Persist the paid result first; alert work is awaited afterwards and never changes it.
      // The wait sits in a finally so a failed write still lets pending alerts finish.
      try {
        await this.advance(r, (current) => {
          current.script = script.text;
          current.costs.script = scriptCost(script.usage, c.rates);
          current.stage = "preparing_audio";
          current.step = "audio";
        });
      } finally {
        await settleAlerts();
      }
    } else if (r.step === "audio") {
      const quota = await inspectSubscription(c);
      if (quota.remainingCredits < r.script!.length * c.rates.ttsCreditsPerChar)
        throw new CallNotPlaced("No call placed: voice credits are low.");
      // The quota lookup took time: re-check freshness before the paid synthesis.
      if (Date.now() > r.receivedAt + MEDIA_TTL_MS - DIAL_MEDIA_MARGIN_MS) {
        await this.finish(
          r.key,
          "not_placed",
          "No call placed: the message got too old to play. Resend if still needed.",
          undefined,
          "audio",
        );
        return;
      }
      const speech = await synthesizeOnce(r.script!, c, signal);
      const audio = ulawToWav(normalizeUlaw(speech.ulaw));
      const audioKey = "call/" + r.key + ".wav";
      if (!this.env.TS_CALL_AUDIO) throw new Error();
      await this.env.TS_CALL_AUDIO.put(audioKey, audio.bytes);
      const token = crypto.randomUUID() + crypto.randomUUID();
      const tokenHash = await sha256Hex(token);
      const applied = await this.advance(r, (current) => {
        current.audioKey = audioKey;
        current.audioSeconds = audio.durationSeconds;
        current.token = token;
        current.tokenHash = tokenHash;
        current.mediaToken = crypto.randomUUID() + crypto.randomUUID();
        current.costs.audio = {
          estimateUsd: r.script!.length * c.rates.ttsCreditsPerChar * c.rates.ttsUsdPerCredit,
          credits: r.script!.length * c.rates.ttsCreditsPerChar,
          source: "estimate",
        };
        // Stored audio keeps its storage allowance in the settled cost.
        current.costs.storage = { estimateUsd: c.rates.storageAllowanceUsd, source: "estimate" };
        current.stage = "audio_ready";
        current.step = "dial";
      });
      if (!applied) await this.env.TS_CALL_AUDIO.delete(audioKey);
    } else if (r.step === "dial") {
      // Durable submitted state exists before POST; a callback can bind SID immediately.
      let mayDial = false;
      let tooOld = false;
      await this.change(r.key, (current) => {
        mayDial = false;
        tooOld = false;
        if (
          current.stage !== "terminal" &&
          current.generation === r.generation &&
          Date.now() <= current.deadline &&
          Date.now() > current.receivedAt + MEDIA_TTL_MS - DIAL_MEDIA_MARGIN_MS
        ) {
          tooOld = true;
          return;
        }
        if (
          current.stage === "terminal" ||
          current.generation !== r.generation ||
          Date.now() > current.deadline
        )
          return;
        current.stage = "dial_submitted";
        current.token = undefined;
        mayDial = true;
      });
      if (tooOld) {
        await this.finish(
          r.key,
          "not_placed",
          "No call placed: the message got too old to play. Resend if still needed.",
          undefined,
          "dial",
        );
        return;
      }
      if (!mayDial) return;
      const base = c.CALL_PUBLIC_ORIGIN.replace(/\/$/, "");
      const query = `?key=${r.key}&token=${r.token}`;
      let result: CreateResult;
      try {
        const created = await createCallOnce(
          {
            to: r.number,
            twimlUrl: base + "/twilio/call/twiml" + query,
            statusUrl: base + "/twilio/call/status" + query,
          },
          c,
          signal,
        );
        result = { sid: created.sid };
      } catch (e) {
        result = e instanceof TwilioRejected ? { rejected: e.status } : { ambiguous: true };
      }
      let rejectedStatus: number | undefined;
      try {
        await this.change(r.key, (current) => {
          rejectedStatus = undefined;
          const d = applyCreateResult(current, result, Date.now());
          if (d.action === "reject") rejectedStatus = d.status;
        });
      } catch {
        // Twilio may have accepted the call. Never finish here: that would clear the
        // token and free the slot while the phone rings. Leave the dial_submitted
        // record; its alarm deadline routes it to monitor(). Never dial again.
        console.log(
          JSON.stringify({
            event: "call_create_result_write_failed",
            level: "error",
            key: r.key,
            step: "dial",
          }),
        );
        return;
      }
      if (rejectedStatus !== undefined) {
        console.log(
          JSON.stringify({
            event: "call_create_rejected",
            level: "warn",
            key: r.key,
            status: rejectedStatus,
          }),
        );
        await this.finish(
          r.key,
          "not_placed",
          "No call placed: the phone provider refused the call. No retry.",
          undefined,
          "dial",
          { createRejected: true },
        );
        return;
      }
      await this.schedule(Date.now() + MONITOR_AFTER_DIAL_MS);
    }
  }
  private async monitor(r: CallRecord): Promise<void> {
    if (r.sid) {
      try {
        const status = await readCall(r.sid, this.config());
        if (status.priceUsd !== undefined)
          await this.change(r.key, (current) => {
            current.costs.telephony = {
              estimateUsd: status.priceUsd!,
              actualUsd: status.priceUsd,
              source: "actual",
            };
          });
        if (terminalStatuses.includes(status.status)) {
          await this.finish(r.key, "unknown", undefined, r.terminalStatus ?? status.status);
          return;
        }
      } catch {
        /* read-only reconciliation can run again */
      }
    }
    // Signed terminal evidence is sufficient for the outcome even if price polling fails.
    const latest = await this.state.storage.get<CallRecord>("call:" + r.key);
    if (latest?.terminalStatus) {
      await this.finish(r.key, "unknown", undefined, latest.terminalStatus);
      return;
    }
    const attempt = (r.monitorAttempt ?? 0) + 1;
    if (attempt >= 3) {
      await this.finish(r.key, "unknown");
      return;
    }
    await this.change(r.key, (current) => {
      current.monitorAttempt = attempt;
      current.deadline = Date.now() + (attempt === 1 ? 240000 : 600000);
    });
  }
  private outcome(r: CallRecord, status: string): CallOutcome {
    if (status === "busy") return "busy";
    if (status === "no-answer") return "no_answer";
    if (status === "failed" || status === "canceled") return "failed";
    return r.sequenceFinished
      ? r.detection?.startsWith("machine")
        ? "voicemail_sequence_finished"
        : "sequence_finished"
      : "playback_unconfirmed";
  }
  private async event(data: Record<string, string>): Promise<Response> {
    const r = await this.state.storage.get<CallRecord>("call:" + data.key);
    const tokenHash = await sha256Hex(data.token ?? "");
    if (
      !r ||
      !r.tokenHash ||
      !(await constantTimeEqual(r.tokenHash, tokenHash)) ||
      r.stage === "terminal"
    )
      return new Response(null, { status: 404 });
    const c = this.config();
    if (
      data.AccountSid !== c.TWILIO_ACCOUNT_SID ||
      data.To !== r.number ||
      data.From !== c.CALL_FROM_NUMBER ||
      !/^CA[0-9a-f]{32}$/i.test(data.CallSid) ||
      (r.sid && r.sid !== data.CallSid)
    )
      return new Response(null, { status: 403 });
    if (!["dial_submitted", "active"].includes(r.stage)) return new Response(null, { status: 409 });
    let bound = false;
    const updated = await this.change(r.key, (current) => {
      bound = false;
      if (
        current.stage === "terminal" ||
        // Plain compare: re-checks a digest already matched in constant time above (it can
        // differ only if a redial rotated the stored hash); change() cannot await.
        current.tokenHash !== tokenHash ||
        (current.sid && current.sid !== data.CallSid)
      )
        return;
      bound = true;
      current.sid = data.CallSid;
      if (data.kind === "twiml" && data.AnsweredBy) current.detection = data.AnsweredBy;
      // Twilio still follows the <Redirect> after a hang-up mid-<Play>; only a live call proves playback ended.
      if (
        data.kind === "finished" &&
        current.twimlClaimed &&
        current.mediaServed &&
        data.CallStatus === "in-progress"
      )
        current.sequenceFinished = true;
    });
    if (!bound) return new Response(null, { status: 403 });
    if (data.kind === "twiml") {
      console.log(
        JSON.stringify({
          event: "call_answered_by",
          level: "info",
          key: r.key,
          answeredBy: String(data.AnsweredBy ?? "").slice(0, 40),
        }),
      );
      if (updated!.twimlClaimed) return this.xml("<Hangup/>");
      if (data.AnsweredBy !== "human" && !data.AnsweredBy?.startsWith("machine_end")) {
        await this.finish(r.key, "playback_unconfirmed");
        return this.xml("<Hangup/>");
      }
      let acquired = false;
      await this.change(r.key, (current) => {
        acquired = false;
        if (current.twimlClaimed) return;
        current.twimlClaimed = true;
        acquired = true;
      });
      if (!acquired) return this.xml("<Hangup/>");
      const base = c.CALL_PUBLIC_ORIGIN.replace(/\/$/, "");
      const media = base + `/call/audio/${r.key}?token=${r.mediaToken}`;
      const finished = base + `/twilio/call/finished?key=${r.key}&token=${data.token}`;
      const play =
        updated!.audioSeconds !== undefined && updated!.audioSeconds <= MAX_LOOPED_AUDIO_SECONDS
          ? '<Play loop="2">'
          : "<Play>";
      return this.xml(
        `<Pause length="1"/>${play}${media.replaceAll("&", "&amp;")}</Play><Redirect method="POST">${finished.replaceAll("&", "&amp;")}</Redirect><Hangup/>`,
      );
    }
    if (data.kind === "finished") {
      console.log(
        JSON.stringify({
          event: "call_sequence_end",
          level: "info",
          key: r.key,
          callStatus: String(data.CallStatus ?? "").slice(0, 20),
        }),
      );
      await this.change(r.key, (current) => {
        current.step = "monitor";
        current.claimed = true;
        current.deadline = Date.now() + 30000;
        current.mediaToken = undefined;
      });
      return this.xml("<Hangup/>");
    }
    if (terminalStatuses.includes(data.CallStatus)) {
      await this.change(r.key, (current) => {
        current.terminalStatus ??= data.CallStatus;
        current.statusObservedAt ??= Date.now();
        current.step = "monitor";
        current.claimed = true;
        current.deadline = current.statusObservedAt! + 30000;
      });
      await this.schedule(Date.now() + 30000);
    }
    return new Response(null, { status: 200 });
  }
  private xml(body: string): Response {
    return new Response(`<Response>${body}</Response>`, {
      headers: { "Content-Type": "text/xml" },
    });
  }
  private async cleanupAndReport(r: CallRecord): Promise<void> {
    // Erasure is independent of R2, provider reads and delivery availability.
    // Keep only non-identifying evidence needed for stable financial totals.
    if (Date.now() - r.receivedAt >= 86400000)
      await this.change(r.key, (current) => {
        current.hadCallSid ||= !!current.sid;
        current.number = "";
        current.note = "";
        current.script = undefined;
        current.imei = "";
        current.sid = undefined;
        current.token = undefined;
        current.tokenHash = undefined;
        current.mediaToken = undefined;
        if (current.quote) current.quote.e164 = "";
      });

    if (
      r.sid &&
      !r.costs.telephony &&
      Date.now() < r.receivedAt + 86400000 &&
      Date.now() >= (r.priceCheckAt ?? 0) &&
      (r.priceChecks ?? 0) < 8
    ) {
      const update = await this.change(r.key, (current) => {
        current.priceChecks = (current.priceChecks ?? 0) + 1;
        current.priceCheckAt = Date.now() + 3600000;
      });
      if (update) r = update;
      try {
        const status = await readCall(r.sid!, this.config());
        if (status.priceUsd !== undefined) {
          const corrected = await this.change(r.key, (current) => {
            current.costs.telephony = {
              estimateUsd: status.priceUsd!,
              actualUsd: status.priceUsd,
              source: "actual",
            };
          });
          if (corrected) r = corrected;
        }
      } catch {
        /* bounded read-only reconciliation; keep estimate */
      }
    }
    let audioDeleted = !r.audioKey;
    if (r.audioKey) {
      try {
        if (!this.env.TS_CALL_AUDIO) throw new Error("Audio binding unavailable");
        await this.env.TS_CALL_AUDIO.delete(r.audioKey);
        await this.change(r.key, (current) => {
          current.audioKey = undefined;
        });
        audioDeleted = true;
      } catch {
        /* retain cleanup key for a later alarm; do not block the result */
      }
    }
    await this.account(r);
    if (!r.reported && r.imei) {
      let costUsdMtd: number | undefined;
      if (appendCostSuffix(this.env)) {
        // The suffix is optional (#357): a failed read sends the result without
        // it, as delivery.ts does. Thrown, it would leave the record unreported
        // and the alarm retrying once a second. Error name only.
        try {
          const ledger = await monthlyTotals(this.env);
          const calls = await this.state.storage.get<CallTotals>("totals:" + ledger.period);
          costUsdMtd = ledger.usd_cost + (calls?.estimateUsd ?? 0);
        } catch (e) {
          console.log(
            JSON.stringify({
              event: "cost_suffix_unavailable",
              level: "warn",
              source: "call",
              key: r.key,
              reason: e instanceof Error ? e.name : "unknown",
            }),
          );
        }
      }
      const pages = buildReply({
        body: formatCallOutcome(r),
        env: this.env,
        costUsdMtd,
        costEstimated: true,
      });
      for (let i = 0; i < pages.length; i++) {
        let claim = false;
        await this.change(r.key, (current) => {
          claim = false;
          current.replyClaims ??= [];
          if (current.replyClaims[i]) return;
          current.replyClaims[i] = true;
          claim = true;
        });
        if (!claim) continue;
        try {
          await sendReply(r.imei, [pages[i]], this.env, { retryPolicy: "none" });
          await this.change(r.key, (current) => {
            current.replySent ??= [];
            current.replySent[i] = true;
          });
        } catch {
          /* ambiguous delivery must not repeat */
        }
      }
      await this.change(r.key, (current) => {
        current.reported = true;
      });
    }
    if (Date.now() - r.receivedAt >= 7 * 86400000 && audioDeleted)
      await this.state.storage.delete("call:" + r.key);
  }

  /** Returns the record as stored after the pass, so callers see what is still owed (#377). */
  private async account(r: CallRecord): Promise<CallRecord | undefined> {
    return this.state.storage.transaction(async (tx) => {
      const current = await tx.get<CallRecord>("call:" + r.key);
      if (!current) return undefined;
      const totals = usageTotals(current);
      const old = current.accounted ?? blank();
      const held = current.held ?? current.reservation;
      const target = current.reservation > 0 ? Math.ceil(totals.estimateUsd * 1e6 - 1e-6) : held;
      if (!accountingOwed(current)) return current;
      for (const period of [r.day, r.day.slice(0, 7)]) {
        const aggregate = (await tx.get<CallTotals>("totals:" + period)) ?? blank();
        for (const k of Object.keys(totals) as (keyof CallTotals)[])
          aggregate[k] += totals[k] - old[k];
        await tx.put("totals:" + period, aggregate);
      }
      current.accounted = totals;
      if (current.reservation > 0) {
        if (target !== held) {
          const used = (await tx.get<number>("reserved:" + r.day)) ?? 0;
          const next = used + target - held;
          if (next < 0)
            console.log(
              JSON.stringify({ event: "call_reserved_clamped", level: "warn", day: r.day, next }),
            );
          await tx.put("reserved:" + r.day, Math.max(0, next));
        }
        current.held = target;
      }
      await tx.put("call:" + r.key, current);
      return current;
    });
  }
}
