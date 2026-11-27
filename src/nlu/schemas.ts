import { z } from "zod";

/**
 * What the LLM extracts from ONE inbound reply.
 * The LLM only ever sees the reply text (redacted). It never writes messages.
 * See docs/design.md §6.
 */
export const ReplyExtraction = z.object({
  employed: z.enum(["yes", "no", "unclear"]),
  employer: z.string().nullable(),
  wage_per_hour: z.number().positive().max(200).nullable(),
  language: z.enum(["en", "es"]),
  needs_help: z.boolean(),
  intent: z.enum(["answer", "stop", "help", "wants_raise", "wants_intro", "other"]),
  confidence: z.number().min(0).max(1),
});

export type ReplyExtraction = z.infer<typeof ReplyExtraction>;

/** Below this, a human reviews instead of the bot acting. */
export const MIN_CONFIDENCE = 0.7;
