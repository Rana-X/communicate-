import { z } from "zod";

const Env = z.object({
  OPENROUTER_API_KEY: z.string().default(""),
  LLM_MODEL: z.string().default("nvidia/nemotron-3.5-super-vl:free"),
  LLM_FALLBACK_MODELS: z
    .string()
    .default("google/gemma-4-31b-it:free,nvidia/nemotron-3-ultra-550b-a55b:free")
    .transform((s) => s.split(",").map((m) => m.trim()).filter(Boolean)),
  AIRTABLE_TOKEN: z.string().default(""),
  AIRTABLE_BASE_ID: z.string().default(""),
  AIRTABLE_MONTHLY_CALL_BUDGET: z.coerce.number().default(900),
  DB_PATH: z.string().default("./data/still-there.db"),
  CHANNEL: z.enum(["console", "imessage"]).default("console"),
  SEND_WINDOW_START: z.coerce.number().min(0).max(23).default(9),
  SEND_WINDOW_END: z.coerce.number().min(1).max(24).default(20),
  STAFF_ALERT_EMAIL: z.string().default(""),
});

export type Env = z.infer<typeof Env>;
export const env: Env = Env.parse(process.env);
