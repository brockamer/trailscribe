import { it, expect } from "vitest";
import { verifyTwilioRequest } from "../src/adapters/telephony/twilio-webhook.js";
import { parseCallConfig } from "../src/core/call/config.js";
import { callBindings } from "./helpers/call.js";
it("rejects a missing signature and unconfigured origin", async () => {
  const c = parseCallConfig(callBindings())!;
  expect(
    await verifyTwilioRequest(
      new Request("https://example.test/t", {
        method: "POST",
        body: new URLSearchParams({ AccountSid: c.TWILIO_ACCOUNT_SID }),
      }),
      c,
    ),
  ).toBe(false);
});
it("validates official Twilio signature example", async () => {
  const c = parseCallConfig(callBindings())!;
  c.TWILIO_AUTH_TOKEN = "12345";
  c.CALL_PUBLIC_ORIGIN = "https://example.com";
  const url = "https://example.com/myapp.php?foo=1&bar=2";
  const body = new URLSearchParams({
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675310",
    Digits: "1234",
    From: "+14158675310",
    To: "+18005551212",
  });
  const request = new Request(url, {
    method: "POST",
    headers: { "X-Twilio-Signature": "L/OH5YylLD5NRKLltdqwSvS0BnU=" },
    body,
  });
  expect(await verifyTwilioRequest(request, c)).toBe(true);
  expect(
    await verifyTwilioRequest(
      new Request(url + "&extra=1", {
        method: "POST",
        headers: { "X-Twilio-Signature": "L/OH5YylLD5NRKLltdqwSvS0BnU=" },
        body,
      }),
      c,
    ),
  ).toBe(false);
});
