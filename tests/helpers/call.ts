import type { CallBindings } from "../../src/core/call/config.js";
/** Synthetic provider configuration; no live credentials. */
export function callBindings(): CallBindings {
  return {
    CALL_ENABLED: "true",
    CALL_FROM_NUMBER: "+12025550123",
    CALL_SENDER_NAME: "Example",
    CALL_PUBLIC_ORIGIN: "https://example.test",
    ELEVENLABS_VOICE_ID: "example",
    ELEVENLABS_MODEL_ID: "eleven_multilingual_v2",
    TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
    TWILIO_AUTH_TOKEN: "x".repeat(32),
    TWILIO_API_KEY_SID: "SK" + "2".repeat(32),
    TWILIO_API_KEY_SECRET: "test-api-secret-" + "3".repeat(32),
    ELEVENLABS_API_KEY: "x".repeat(32),
    CALL_RATES_JSON: JSON.stringify({
      llmInputPer1k: 0.004,
      llmOutputPer1k: 0.02,
      ttsUsdPerCredit: 0.0002,
      ttsCreditsPerChar: 1,
      storageAllowanceUsd: 0.001,
      verifiedAt: Date.now(),
    }),
  };
}
