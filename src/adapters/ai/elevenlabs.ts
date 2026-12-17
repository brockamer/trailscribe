import { z } from "zod";
import type { CallConfig } from "../../core/call/config.js";
import { AUDIO_TOO_LONG } from "../../core/call/errors.js";
import { isTimeout } from "../../core/call/outcome.js";
export interface VoiceEntitlements {
  remainingCredits: number;
  instantCloning: boolean;
  professionalCloning: boolean;
}
async function get(path: string, c: CallConfig): Promise<unknown> {
  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/${path}`, {
      headers: { "xi-api-key": c.ELEVENLABS_API_KEY },
      signal: AbortSignal.timeout(10000),
      redirect: "manual",
    });
    if (!r.ok) throw new Error(`ElevenLabs ${path.split("/")[0]} HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    throw new Error(
      e instanceof Error && e.message.startsWith("ElevenLabs ")
        ? e.message
        : isTimeout(e)
          ? `ElevenLabs ${path.split("/")[0]} timeout`
          : "ElevenLabs account unavailable",
      { cause: e },
    );
  }
}
/** Inspect current quota and verify configured voice/model access; never infer from tier name. */
export async function inspectSubscription(c: CallConfig): Promise<VoiceEntitlements> {
  const p = z
    .object({
      character_count: z.number().nonnegative(),
      character_limit: z.number().nonnegative(),
      status: z.literal("active"),
      can_use_instant_voice_cloning: z.boolean().optional(),
      can_use_professional_voice_cloning: z.boolean().optional(),
    })
    .safeParse(await get("user/subscription", c));
  if (!p.success) throw new Error("ElevenLabs credits unavailable");
  // Exhausted quota is valid data: report zero remaining so callers refuse with the credits reply.
  if (p.data.character_count >= p.data.character_limit)
    return { remainingCredits: 0, instantCloning: false, professionalCloning: false };
  const voice = z
    .object({ voice_id: z.literal(c.ELEVENLABS_VOICE_ID) })
    .safeParse(await get(`voices/${c.ELEVENLABS_VOICE_ID}`, c));
  const models = z
    .array(z.object({ model_id: z.string(), can_do_text_to_speech: z.boolean() }))
    .safeParse(await get("models", c));
  if (
    !voice.success ||
    !models.success ||
    !models.data.some((m) => m.model_id === c.ELEVENLABS_MODEL_ID && m.can_do_text_to_speech)
  )
    throw new Error("ElevenLabs voice or model unavailable");
  return {
    remainingCredits: p.data.character_limit - p.data.character_count,
    instantCloning: p.data.can_use_instant_voice_cloning === true,
    professionalCloning: p.data.can_use_professional_voice_cloning === true,
  };
}
/** Generate speech once, bounding both response duration and memory. */
export async function synthesizeOnce(
  text: string,
  c: CallConfig,
  signal: AbortSignal,
): Promise<{ ulaw: Uint8Array; credits?: number; requestId?: string }> {
  try {
    if (!text || text.length > 2400) throw new Error();
    const r = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${c.ELEVENLABS_VOICE_ID}?output_format=ulaw_8000`,
      {
        method: "POST",
        headers: { "xi-api-key": c.ELEVENLABS_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ text, model_id: c.ELEVENLABS_MODEL_ID }),
        signal,
        redirect: "manual",
      },
    );
    if (!r.ok || !r.body) throw new Error(`ElevenLabs tts HTTP ${r.status}`);
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > 1440000) {
          await reader.cancel();
          throw new Error(AUDIO_TOO_LONG);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (!length) throw new Error();
    const ulaw = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      ulaw.set(chunk, offset);
      offset += chunk.length;
    }
    return { ulaw, requestId: r.headers.get("request-id") ?? undefined };
  } catch (e) {
    throw new Error(
      e instanceof Error &&
        (e.message.startsWith("ElevenLabs tts HTTP ") || e.message === AUDIO_TOO_LONG)
        ? e.message
        : isTimeout(e)
          ? "ElevenLabs tts timeout"
          : "ElevenLabs request failed",
      { cause: e },
    );
  }
}
