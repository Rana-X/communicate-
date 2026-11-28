/**
 * App wiring: deps from env, `--now` / `--days` time travel, one scheduler cycle.
 * src/index.ts runs the loop; scripts/tick.ts runs one cycle. See docs/design.md §6.
 *
 * Owners (Ruling R8): T9 creates this file; T12 adds `sink`; T13b/T16b add `airtable`.
 */
import type { Env } from "./config/env.js";
import { makeChannel } from "./channels/index.js";
import { openDb } from "./db/db.js";
import type { EngineDeps } from "./fsm/engine.js";
import { createNlu, type ExtractFn } from "./nlu/index.js";
import { makeLlmExtract, openRouterModelCall } from "./nlu/llm.js";
import { tick, type TickReport } from "./scheduler/tick.js";
import { offsetClock, systemClock } from "./util/clock.js";

export type AppDeps = EngineDeps; // T12/T13 add optional `sink` and `airtable`

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Value of `--name <v>` or `--name=<v>`. */
function argValue(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === name) return argv[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

/**
 * Demo time travel. Returns the target instant, or null when neither flag is given.
 *   --now <ISO>          e.g. 2026-12-03T18:00:00Z
 *   --now +2d | +3h | -1d   relative to `real`
 *   --days <N>           real + N days (N may be fractional or negative)
 * Throws on a malformed value (a typo must not silently run in real time).
 */
export function parseNowArgs(argv: string[], real: Date): Date | null {
  const now = argValue(argv, "--now");
  if (now !== undefined) {
    const rel = /^([+-]\d+(?:\.\d+)?)([dh])$/.exec(now);
    if (rel) return new Date(real.getTime() + Number(rel[1]) * (rel[2] === "d" ? DAY_MS : HOUR_MS));
    const ms = Date.parse(now);
    if (Number.isNaN(ms)) throw new Error(`--now: want an ISO instant or +Nd / +Nh (got ${now})`);
    return new Date(ms);
  }
  const days = argValue(argv, "--days");
  if (days !== undefined) {
    const n = Number(days);
    if (days.trim() === "" || !Number.isFinite(n)) throw new Error(`--days: want a number (got ${days})`);
    return new Date(real.getTime() + n * DAY_MS);
  }
  return null;
}

export async function makeAppDeps(env: Env, opts: { now?: Date | null }): Promise<AppDeps> {
  // Channel first: a missing iMessage credential fails before the database is opened.
  const channel = await makeChannel(
    env.CHANNEL,
    env.CHANNEL === "imessage" ? { projectId: env.SPECTRUM_PROJECT_ID, projectSecret: env.SPECTRUM_PROJECT_SECRET } : undefined,
  );
  const db = openDb(env.DB_PATH);
  const clock = opts.now ? offsetClock(opts.now) : systemClock;
  const extract: ExtractFn | undefined = env.OPENROUTER_API_KEY
    ? makeLlmExtract({
        call: openRouterModelCall(env.OPENROUTER_API_KEY),
        models: [env.LLM_MODEL, ...env.LLM_FALLBACK_MODELS],
        db,
        clock,
        dailyBudget: env.LLM_DAILY_CALL_BUDGET,
      })
    : undefined;
  // Never log the error itself: it may echo the reply text.
  const nlu = createNlu({ extract, onError: () => console.error("nlu: LLM extract failed (fast path / review used)") });
  return {
    db,
    channel,
    clock,
    nlu,
    cfg: {
      staffName: env.STAFF_FIRST_NAME,
      staffPhone: env.STAFF_PHONE,
      orgName: env.ORG_NAME,
      sendWindow: { start: env.SEND_WINDOW_START, end: env.SEND_WINDOW_END },
      maxSendsPerHour: env.MAX_SENDS_PER_HOUR,
    },
  };
}

/** One scheduler cycle. T9: tick only; T12/T13 extend (task sink drain, Airtable push/pull). */
export async function runCycle(deps: AppDeps): Promise<TickReport> {
  return tick(deps);
}

/**
 * One-at-a-time runner. The engine is not safe to run concurrently for the same person
 * (handleInbound awaits the NLU mid-step), so index.ts sends every inbound message AND every
 * cycle through one of these. A failed job does not block the next one.
 */
export function serialize(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>) => {
    const run = tail.then(() => job());
    tail = run.catch(() => undefined);
    return run;
  };
}
