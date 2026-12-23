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
it("stops reading an oversized body without waiting for the other clone branch", async () => {
  const c = parseCallConfig(callBindings())!;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (++pulls > 1000) return ctl.close();
      ctl.enqueue(new Uint8Array(1024).fill(97));
    },
  });
  const request = new Request(new URL("/t", c.CALL_PUBLIC_ORIGIN), {
    method: "POST",
    headers: {
      "X-Twilio-Signature": "AAAA",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
    duplex: "half",
  } as RequestInit);
  expect(await verifyTwilioRequest(request, c)).toBe(false);
  expect(pulls).toBeLessThan(40);
});
