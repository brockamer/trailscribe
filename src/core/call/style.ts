import { z } from "zod";
const items = z.array(z.string().max(1000)).max(12);
const schema = z
  .object({
    version: z.literal(1),
    tone: items,
    phrasing: items,
    spoken_rules: items,
    avoid: items,
    examples: items.optional().default([]),
  })
  .strict();
export type StyleGuide = z.infer<typeof schema>;
/** Validate private instructions without including their contents in errors. */
export function parseStyleGuide(raw: string): StyleGuide {
  try {
    if (new TextEncoder().encode(raw).length > 8192) throw new Error();
    return schema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Invalid call style guide");
  }
}
