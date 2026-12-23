import type { CallConfig } from "../../core/call/config.js";
import { readCappedText } from "../../core/capped-body.js";
const MAX_FORM_BYTES = 16384;
/** Verify form callbacks against the exact public URL; never trust forwarded host headers. */
export async function verifyTwilioRequest(request: Request, c: CallConfig): Promise<boolean> {
  try {
    const u = new URL(request.url);
    if (u.origin !== new URL(c.CALL_PUBLIC_ORIGIN).origin) return false;
    const signature = request.headers.get("X-Twilio-Signature");
    if (!signature || request.method !== "POST") return false;
    if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded"))
      return false;
    // Refuse a declared oversize before cloning; the route reads the original afterwards.
    if (Number(request.headers.get("Content-Length")) > MAX_FORM_BYTES) return false;
    const raw = await readCappedText(request.clone(), MAX_FORM_BYTES);
    if (raw === null) return false;
    const form = new URLSearchParams(raw);
    let content = request.url;
    for (const key of [...new Set(form.keys())].sort()) {
      // Reject duplicated fields rather than allowing two consumers to interpret them differently.
      const values = form.getAll(key);
      if (values.length !== 1) return false;
      content += key + values[0];
    }
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(c.TWILIO_AUTH_TOKEN),
      { name: "HMAC", hash: "SHA-1" },
      false,
      ["verify"],
    );
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(signature), (x) => x.charCodeAt(0));
    } catch {
      return false;
    }
    return await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(content));
  } catch {
    return false;
  }
}
