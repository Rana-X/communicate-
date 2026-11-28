import { z } from "zod";

const Env = z
  .object({
    OPENROUTER_API_KEY: z.string().default(""),
    LLM_MODEL: z.string().default("nvidia/nemotron-3.5-super-vl:free"),
    LLM_FALLBACK_MODELS: z
      .string()
      .default("google/gemma-4-31b-it:free,nvidia/nemotron-3-ultra-550b-a55b:free")
      .transform((s) => s.split(",").map((m) => m.trim()).filter(Boolean)),
    /** Free tier: 50 requests/day (1,000/day once the account has bought >= $10 credits). */
    LLM_DAILY_CALL_BUDGET: z.coerce.number().int().positive().default(45),

    AIRTABLE_TOKEN: z.string().default(""),
    AIRTABLE_BASE_ID: z.string().default(""),
    /** Hard stop below the Free-plan cap of 1,000 calls/month per workspace. */
    AIRTABLE_MONTHLY_CALL_BUDGET: z.coerce.number().int().positive().default(900),

    /** Where staff see tasks/alerts. See docs/design.md §4a. */
    TASK_SINK: z.enum(["console", "monday", "airtable"]).default("console"),
    MONDAY_API_TOKEN: z.string().default(""),
    MONDAY_BOARD_ID: z.string().default(""),
    /** monday user ids to notify on urgent tasks, comma-separated. */
    MONDAY_NOTIFY_USER_IDS: z
      .string()
      .default("")
      .transform((s) => s.split(",").map((m) => m.trim()).filter(Boolean)),
    /** Free plan allows 200 calls/day; stay under it. */
    MONDAY_DAILY_CALL_BUDGET: z.coerce.number().int().positive().default(150),

    /** Photon Spectrum cloud project (iMessage). See scripts/spectrum-echo.ts. */
    SPECTRUM_PROJECT_ID: z.string().default(""),
    SPECTRUM_PROJECT_SECRET: z.string().default(""),
    /** Staff contact shown in HELP / crisis templates. Fill in on site (design §15 Q11). */
    STAFF_FIRST_NAME: z.string().default("Sam"),
    STAFF_PHONE: z.string().default("(415) 555-0100"),
    ORG_NAME: z.string().default("Farming Hope"),
    /** Minutes between Airtable pushes (default 12h). */
    AIRTABLE_PUSH_INTERVAL_MIN: z.coerce.number().int().positive().default(720),

    DB_PATH: z.string().default("./data/still-there.db"),
    CHANNEL: z.enum(["console", "imessage"]).default("console"),

    /** Local hours in the person's timezone; end is exclusive. */
    SEND_WINDOW_START: z.coerce.number().int().min(0).max(23).default(9),
    SEND_WINDOW_END: z.coerce.number().int().min(1).max(24).default(20),
    DEFAULT_TZ: z.string().default("America/Los_Angeles"),
    /** Throttle new outbound conversations so the sender is not flagged as spam. */
    MAX_SENDS_PER_HOUR: z.coerce.number().int().positive().default(20),

    /** Dead-man's switch: GET this URL after every successful tick. Empty = off. */
    HEARTBEAT_URL: z.string().default(""),
    STAFF_ALERT_EMAIL: z.string().default(""),
  })
  .refine((e) => e.SEND_WINDOW_START < e.SEND_WINDOW_END, {
    message: "SEND_WINDOW_START must be before SEND_WINDOW_END",
  })
  .refine((e) => e.TASK_SINK !== "monday" || (e.MONDAY_API_TOKEN && e.MONDAY_BOARD_ID), {
    message: "TASK_SINK=monday needs MONDAY_API_TOKEN and MONDAY_BOARD_ID",
  });

export type Env = z.infer<typeof Env>;
export const env: Env = Env.parse(process.env);
