/**
 * LLM extraction: AI SDK 7 `generateText({ output: Output.object({ schema }) })` over OpenRouter.
 * (`generateObject` is deprecated in AI SDK 6+; do not use it.)
 *
 * The model ONLY parses one redacted reply into `ReplyExtraction`. It never writes messages.
 * Per model: up to 2 attempts (a throw such as NoObjectGeneratedError, or a zod failure, uses
 * one). Then the next fallback model. Then `{ ok: false, reason: "failed" }`, so the FSM re-asks
 * or opens a review task. Every attempt counts against LLM_DAILY_CALL_BUDGET (UTC day).
 *
 * Free models only: any model id not ending in ":free" is refused, and OpenRouter routing is
 * pinned to a zero max price with no provider fallbacks, so a paid route is never used.
 * See docs/design.md §6 and docs/data-layer.md §7.
 */
import type { DatabaseSync } from "node:sqlite";
import { createOpenRouter, type OpenRouterChatSettings } from "@openrouter/ai-sdk-provider";
import { generateText, Output } from "ai";
import { getState, incrCounter } from "../db/repos/syncState.js";
import type { Clock } from "../util/clock.js";
import type { ExtractFn, ExtractResult, LlmSlice } from "./index.js";
import { ReplyExtraction } from "./schemas.js";

/** The model's own confidence is never trusted above this. */
export const LLM_CONFIDENCE_CAP = 0.9;

const ATTEMPTS_PER_MODEL = 2;
const CALL_TIMEOUT_MS = 15_000;

/** Raw object from the model (validated by the caller). */
export type ModelCall = (modelId: string, text: string) => Promise<unknown>;

export const EXTRACTION_INSTRUCTIONS =
  "You read ONE text message from a graduate of a job-training program, replying to a check-in about their job. " +
  "Fill only the schema fields. " +
  'employed: "yes" if they say they are working, "no" if not, else "unclear". ' +
  "employer: the workplace name if they name one, else null. " +
  "job_title: their role if they name one, else null. " +
  "wage_per_hour: hourly pay in US dollars only if stated as hourly or as a bare number, else null (never convert weekly or monthly pay). " +
  'pay_basis: "hour" for hourly or a bare number; "day", "week", "month", "year" when they say so; "gig" for tips, percentage or per-job pay; else null. ' +
  "pay_amount: the stated amount for non-hourly pay (per pay_basis), else null. " +
  "hours_per_week: a number only if they state hours per week, else null. " +
  'language: "en" or "es". ' +
  "needs_help: true if they ask for help or describe a problem. " +
  'intent: "stop" if they want no more texts; "wrong_number" if this is not the person; "wants_intro" if they want to meet another grad; "wants_raise" if they ask about raises; "help" if they ask what this is; "answer" for a normal reply; else "other". ' +
  "confidence: 0 to 1. " +
  'In Spanish, "me dieron de baja" means they were let go (employed "no"), not a stop request.';

/** OpenRouter routing that can never reach a paid endpoint, plus JSON repair. */
export const FREE_ONLY_SETTINGS = {
  provider: { max_price: { prompt: 0, completion: 0 }, allow_fallbacks: false },
  plugins: [{ id: "response-healing" }],
} as const satisfies OpenRouterChatSettings;

/** Throws unless `modelId` is an OpenRouter free model (`...:free`). */
export function assertFreeModel(modelId: string): void {
  if (!modelId.endsWith(":free")) {
    throw new Error(`LLM model "${modelId}" is not a free model; only ids ending in ":free" are allowed`);
  }
}

/** The ONLY text the model sees: language, question asked, and the redacted reply. */
export function buildPrompt(redactedBody: string, slice?: LlmSlice): string {
  const lines: string[] = [];
  if (slice) lines.push(`Language: ${slice.lang}`);
  if (slice?.question) lines.push(`Question asked: ${slice.question}`);
  lines.push(`Reply: ${redactedBody}`);
  return lines.join("\n");
}

/** Real model call. `fetch` is injectable for tests only. */
export function openRouterModelCall(apiKey: string, opts: { fetch?: typeof fetch } = {}): ModelCall {
  const openrouter = createOpenRouter({ apiKey, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  return async (modelId, text) => {
    assertFreeModel(modelId);
    const result = await generateText({
      model: openrouter.chat(modelId, structuredClone(FREE_ONLY_SETTINGS) as OpenRouterChatSettings),
      output: Output.object({ schema: ReplyExtraction }),
      instructions: EXTRACTION_INSTRUCTIONS,
      prompt: text,
      maxRetries: 0, // we retry ourselves
      abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    return result.output;
  };
}

export function makeLlmExtract(o: {
  call: ModelCall;
  models: string[];
  db: DatabaseSync;
  clock: Clock;
  dailyBudget: number;
}): ExtractFn {
  const { call, db, clock, dailyBudget } = o;
  const models = [...o.models];
  if (models.length === 0) throw new Error("makeLlmExtract: at least one model is required");
  models.forEach(assertFreeModel);

  return async (redactedBody, slice): Promise<ExtractResult> => {
    const text = buildPrompt(redactedBody, slice);
    for (const model of models) {
      for (let attempt = 0; attempt < ATTEMPTS_PER_MODEL; attempt++) {
        const key = `llm_calls:${clock.now().toISOString().slice(0, 10)}`;
        if (Number(getState(db, key) ?? 0) >= dailyBudget) return { ok: false, reason: "budget" };
        incrCounter(db, key);

        let raw: unknown;
        try {
          raw = await call(model, text);
        } catch {
          continue; // never log the error: it may echo the reply text
        }
        const parsed = ReplyExtraction.safeParse(raw);
        if (!parsed.success) continue;

        const extraction = { ...parsed.data, confidence: Math.min(parsed.data.confidence, LLM_CONFIDENCE_CAP) };
        return { ok: true, extraction, json: JSON.stringify(extraction) };
      }
    }
    return { ok: false, reason: "failed" };
  };
}
