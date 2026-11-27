/**
 * AI SDK `generateText({ output: Output.object({ schema: ReplyExtraction }) })` + OpenRouter + zod.
 * (`generateObject` is deprecated in AI SDK 6+; do not use it.) Read `result.output`;
 * NoObjectGeneratedError => retry once, then next fallback model, then a `review` task.
 * Only the primary model advertises strict structured outputs; always zod-validate.
 * Stop at LLM_DAILY_CALL_BUDGET and send the rest to review.
 * TODO: implement. See docs/design.md.
 */
export {};
