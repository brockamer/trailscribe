import { z } from "zod";
import { parseStyleGuide, type StyleGuide } from "./style.js";
export interface CallBindings {
  CALL_ENABLED?: string;
  CALL_FROM_NUMBER?: string;
  CALL_SENDER_NAME?: string;
  CALL_PUBLIC_ORIGIN?: string;
  ELEVENLABS_VOICE_ID?: string;
  ELEVENLABS_MODEL_ID?: string;
  CALL_MAX_USD?: string;
  CALL_DAILY_MAX_USD?: string;
  CALL_RATES_JSON?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_API_KEY_SID?: string;
  TWILIO_API_KEY_SECRET?: string;
  ELEVENLABS_API_KEY?: string;
  CALL_STYLE_JSON?: string;
  TS_CALLS?: DurableObjectNamespace;
  TS_CALL_AUDIO?: R2Bucket;
}
const rate = z.number().finite().nonnegative();
const ratesSchema = z
  .object({
    llmInputPer1k: rate,
    llmOutputPer1k: rate,
    ttsUsdPerCredit: rate.positive(),
    ttsCreditsPerChar: rate.positive(),
    storageAllowanceUsd: rate,
    verifiedAt: z.number().int().positive(),
  })
  .strict();
const schema = z.object({
  CALL_FROM_NUMBER: z.string().regex(/^\+1[2-9]\d{9}$/),
  CALL_SENDER_NAME: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[^\r\n<>]+$/),
  CALL_PUBLIC_ORIGIN: z
    .string()
    .url()
    .refine((s) => {
      const u = new URL(s);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        u.pathname === "/" &&
        !u.search &&
        !u.hash
      );
    }),
  ELEVENLABS_VOICE_ID: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  ELEVENLABS_MODEL_ID: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  CALL_MAX_USD: z.coerce.number().finite().positive().max(1).default(1),
  CALL_DAILY_MAX_USD: z.coerce.number().finite().positive().max(5).default(5),
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-fA-F]{32}$/),
  TWILIO_AUTH_TOKEN: z.string().min(16),
  TWILIO_API_KEY_SID: z.string().regex(/^SK[0-9a-fA-F]{32}$/),
  TWILIO_API_KEY_SECRET: z.string().min(16),
  ELEVENLABS_API_KEY: z.string().min(8),
  CALL_RATES_JSON: z.string(),
});
export type CallConfig = z.infer<typeof schema> & {
  rates: z.infer<typeof ratesSchema>;
  guide?: StyleGuide;
};
/** Parse enabled call settings; errors contain variable names only. */
export function parseCallConfig(env: CallBindings): CallConfig | undefined {
  if (env.CALL_ENABLED === undefined || env.CALL_ENABLED === "false") return undefined;
  if (env.CALL_ENABLED !== "true") throw new Error("CALL_ENABLED");
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(parsed.error.issues.map((i) => String(i.path[0])).join(", "));
  let rates: z.infer<typeof ratesSchema>;
  try {
    rates = ratesSchema.parse(JSON.parse(parsed.data.CALL_RATES_JSON));
  } catch {
    throw new Error("CALL_RATES_JSON");
  }
  let guide: StyleGuide | undefined;
  if (env.CALL_STYLE_JSON) {
    try {
      guide = parseStyleGuide(env.CALL_STYLE_JSON);
    } catch {
      throw new Error("CALL_STYLE_JSON");
    }
  }
  return { ...parsed.data, rates, guide };
}
