/**
 * NLU entry point: fast path first, then (optionally) an LLM extractor that only ever sees
 * redacted reply text plus a minimal slice. Works fully offline when no extractor is given.
 * See docs/design.md §6 and docs/data-layer.md §7.
 */
import type { Event, State } from "../fsm/states.js";
import type { TemplateId } from "../i18n/index.js";
import { fastPath } from "./fastpath.js";
import { redact } from "./redact.js";
import type { ReplyExtraction } from "./schemas.js";

export type ExtractResult = { ok: true; extraction: ReplyExtraction; json: string } | { ok: false; reason: "budget" | "failed" };

/** The ONLY person context an LLM may see (data-layer §7). */
export interface LlmSlice {
  lang: "en" | "es";
  question: TemplateId | null;
}

export type ExtractFn = (redactedBody: string, slice?: LlmSlice) => Promise<ExtractResult>;

export interface ParseResult {
  event: Event;
  llmJson?: string;
}

export interface Nlu {
  parse(body: string, state: State | null, slice?: LlmSlice): Promise<ParseResult>;
}

/**
 * `onError` sees extractor throws for logging. It never receives the message body;
 * callers must not log `err` contents that could echo it.
 */
export function createNlu(opts: { extract?: ExtractFn; onError?: (err: unknown) => void }): Nlu {
  const { extract, onError } = opts;
  return {
    async parse(body, state, slice) {
      const fast = fastPath(body, state);
      if (fast) return { event: fast };

      let result: ExtractResult | undefined;
      if (extract) {
        try {
          result = await extract(redact(body), slice);
        } catch (err) {
          onError?.(err);
          result = { ok: false, reason: "failed" };
        }
      }

      if (result?.ok) return { event: { type: "REPLY", extraction: result.extraction }, llmJson: result.json };
      // "How's it going?" accepts any text when the LLM is absent, over budget or failed.
      if (state === "ASK_HOW") return { event: { type: "FREE_TEXT" } };
      if (!result || result.reason === "budget") return { event: { type: "UNPARSED", reason: "llm_unavailable" } };
      return { event: { type: "UNPARSED", reason: "llm_failed" } };
    },
  };
}
