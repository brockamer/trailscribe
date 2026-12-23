import type { Hono } from "hono";
import type { Env } from "./env.js";
import { parseCallConfig } from "./core/call/config.js";
import { verifyTwilioRequest } from "./adapters/telephony/twilio-webhook.js";
/** Register authenticated provider control routes and capability-protected audio. */
export function registerCallRoutes(app: Hono<{ Bindings: Env }>): void {
  for (const kind of ["twiml", "status", "finished"]) {
    app.post("/twilio/call/" + kind, async (c) => {
      let config;
      try {
        config = parseCallConfig({ ...c.env, CALL_ENABLED: "true" });
      } catch {
        return c.body(null, 503);
      }
      if (!config || !c.env.TS_CALLS) return c.body(null, 503);
      if (!(await verifyTwilioRequest(c.req.raw, config))) return c.body(null, 403);
      const form = new URLSearchParams(await c.req.text());
      const data = Object.fromEntries(form);
      data.key = c.req.query("key") ?? "";
      data.token = c.req.query("token") ?? "";
      data.kind = kind;
      return c.env.TS_CALLS.get(c.env.TS_CALLS.idFromName("calls-v1")).fetch(
        "https://internal/event",
        { method: "POST", body: JSON.stringify(data) },
      );
    });
  }
  app.on(["GET", "HEAD"], "/call/audio/:key", async (c) => {
    // Call keys are idempotency keys (SHA-256 hex); anything else never reaches the DO.
    if (!c.env.TS_CALLS || !/^[a-f0-9]{64}$/.test(c.req.param("key"))) return c.body(null, 404);
    return c.env.TS_CALLS.get(c.env.TS_CALLS.idFromName("calls-v1")).fetch(
      `https://internal/media?key=${encodeURIComponent(c.req.param("key"))}&token=${encodeURIComponent(c.req.query("token") ?? "")}`,
      {
        method: c.req.method,
        headers: c.req.header("range") ? { Range: c.req.header("range")! } : {},
      },
    );
  });
  app.post("/twilio/incoming", async (c) => {
    let config;
    try {
      config = parseCallConfig({ ...c.env, CALL_ENABLED: "true" });
    } catch {
      return c.body(null, 503);
    }
    if (!config || !(await verifyTwilioRequest(c.req.raw, config))) return c.body(null, 403);
    return c.body(
      "<Response><Say>This line sends automated messages and cannot receive messages.</Say><Hangup/></Response>",
      200,
      { "Content-Type": "text/xml" },
    );
  });
}
