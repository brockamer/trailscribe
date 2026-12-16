#!/usr/bin/env node
// Read-only account inspection. Never print provider payloads or credentials.
const required = ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "ELEVENLABS_MODEL_ID"];
try {
  for (const name of required) if (!process.env[name]) throw new Error(`Missing ${name}`);
  async function get(path) {
    const response = await fetch(`https://api.elevenlabs.io/v1/${path}`, {
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY },
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("Account inspection failed");
    return response.json();
  }
  const subscription = await get("user/subscription");
  const voice = await get(`voices/${encodeURIComponent(process.env.ELEVENLABS_VOICE_ID)}`);
  const models = await get("models");
  const validQuota =
    Number.isFinite(subscription.character_limit) && Number.isFinite(subscription.character_count);
  console.log(
    JSON.stringify(
      {
        active: subscription.status === "active",
        remainingCredits: validQuota
          ? Math.max(0, subscription.character_limit - subscription.character_count)
          : null,
        voiceAvailable: voice.voice_id === process.env.ELEVENLABS_VOICE_ID,
        modelAvailable:
          Array.isArray(models) &&
          models.some(
            (m) => m.model_id === process.env.ELEVENLABS_MODEL_ID && m.can_do_text_to_speech,
          ),
        instantCloning: subscription.can_use_instant_voice_cloning === true,
        professionalCloning: subscription.can_use_professional_voice_cloning === true,
        canExtendQuota: subscription.can_extend_character_limit === true,
        quotaExtensionEnabled: subscription.allowed_to_extend_character_limit === true,
      },
      null,
      2,
    ),
  );
} catch {
  console.error(
    "Call account inspection failed. Check required environment credentials and provider access.",
  );
  process.exitCode = 1;
}
