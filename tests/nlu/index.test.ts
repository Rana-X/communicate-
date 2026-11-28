import { describe, expect, it } from "vitest";
import { createNlu, type ExtractFn, type LlmSlice } from "../../src/nlu/index.js";
import type { ReplyExtraction } from "../../src/nlu/schemas.js";

const extraction: ReplyExtraction = {
  employed: "yes",
  employer: "Tartine",
  job_title: null,
  wage_per_hour: 24,
  hours_per_week: null,
  pay_basis: "hour",
  pay_amount: null,
  language: "es",
  needs_help: false,
  intent: "answer",
  confidence: 0.9,
};

describe("createNlu", () => {
  it("never sends unredacted text to the LLM", async () => {
    const seen: string[] = [];
    const nlu = createNlu({
      extract: async (t) => {
        seen.push(t);
        return { ok: false, reason: "failed" };
      },
    });
    await nlu.parse("text me at 415 555 0123", "ASK_EMPLOYED");
    expect(seen[0]).not.toMatch(/555/);
  });

  it("fast path hits skip the LLM", async () => {
    let calls = 0;
    const nlu = createNlu({
      extract: async () => {
        calls++;
        return { ok: false, reason: "failed" };
      },
    });
    expect(await nlu.parse("BAJA", "ASK_EMPLOYED")).toEqual({ event: { type: "STOP" } });
    expect(calls).toBe(0);
  });

  it("without an LLM, unclear text is UNPARSED", async () =>
    expect((await createNlu({}).parse("más o menos", "ASK_EMPLOYED")).event).toEqual({
      type: "UNPARSED",
      reason: "llm_unavailable",
    }));

  it("without an LLM, ASK_HOW text is accepted as FREE_TEXT", async () =>
    expect((await createNlu({}).parse("todo bien", "ASK_HOW")).event).toEqual({ type: "FREE_TEXT" }));

  it("in ASK_HOW, a failed or over-budget LLM still yields FREE_TEXT", async () => {
    for (const reason of ["failed", "budget"] as const) {
      const nlu = createNlu({ extract: async () => ({ ok: false, reason }) });
      expect((await nlu.parse("todo bien", "ASK_HOW")).event).toEqual({ type: "FREE_TEXT" });
    }
  });

  it("an extraction becomes a REPLY with llmJson, and the slice is passed through", async () => {
    let gotSlice: LlmSlice | undefined;
    const json = JSON.stringify(extraction);
    const extract: ExtractFn = async (_t, slice) => {
      gotSlice = slice;
      return { ok: true, extraction, json };
    };
    const slice: LlmSlice = { lang: "es", question: null };
    const res = await createNlu({ extract }).parse("sí, sigo en Tartine, $24", "ASK_EMPLOYED", slice);
    expect(res).toEqual({ event: { type: "REPLY", extraction }, llmJson: json });
    expect(gotSlice).toEqual(slice);
  });

  it("budget -> UNPARSED llm_unavailable; failed -> UNPARSED llm_failed", async () => {
    const budget = createNlu({ extract: async () => ({ ok: false, reason: "budget" }) });
    const failed = createNlu({ extract: async () => ({ ok: false, reason: "failed" }) });
    expect((await budget.parse("más o menos", "ASK_EMPLOYED")).event).toEqual({
      type: "UNPARSED",
      reason: "llm_unavailable",
    });
    expect((await failed.parse("más o menos", "ASK_EMPLOYED")).event).toEqual({
      type: "UNPARSED",
      reason: "llm_failed",
    });
  });

  it("onError receives extractor throws", async () => {
    const errs: unknown[] = [];
    const boom = new Error("boom");
    const nlu = createNlu({
      extract: async () => {
        throw boom;
      },
      onError: (e) => errs.push(e),
    });
    await nlu.parse("más o menos", "ASK_EMPLOYED");
    expect(errs).toEqual([boom]);
  });

  it("an extractor that throws counts as failed", async () => {
    const nlu = createNlu({
      extract: async () => {
        throw new Error("boom");
      },
    });
    expect((await nlu.parse("más o menos", "ASK_EMPLOYED")).event).toEqual({ type: "UNPARSED", reason: "llm_failed" });
    expect((await nlu.parse("todo bien", "ASK_HOW")).event).toEqual({ type: "FREE_TEXT" });
  });
});
