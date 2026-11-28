import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { getState, setState } from "../../src/db/repos/syncState.js";
import { createNlu } from "../../src/nlu/index.js";
import {
  type AttemptError,
  buildPrompt,
  EXTRACTION_INSTRUCTIONS,
  FREE_ONLY_SETTINGS,
  LLM_CONFIDENCE_CAP,
  LLM_PRIVACY_NOTICE,
  LLM_TOTAL_TIME_BUDGET_MS,
  makeLlmExtract,
  openRouterModelCall,
  type ModelCall,
} from "../../src/nlu/llm.js";
import { FakeClock } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";

const good = {
  employed: "yes",
  employer: "Tartine",
  job_title: null,
  wage_per_hour: 24,
  pay_basis: "hour",
  hours_per_week: null,
  pay_amount: null,
  language: "es",
  needs_help: false,
  intent: "answer",
  confidence: 0.85,
};

const A = "a/model:free";
const B = "b/model:free";

let db: DatabaseSync;
let clock: FakeClock;

beforeEach(() => {
  db = testDb();
  clock = new FakeClock(T0); // 2026-12-01 UTC
});

/** A fake ModelCall that records model ids and replays scripted outcomes (Error = throw). */
function scripted(outcomes: unknown[]): { call: ModelCall; calls: string[]; texts: string[] } {
  const calls: string[] = [];
  const texts: string[] = [];
  let i = 0;
  const call: ModelCall = async (m, text) => {
    calls.push(m);
    texts.push(text);
    const next = outcomes[Math.min(i++, outcomes.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  };
  return { call, calls, texts };
}

describe("makeLlmExtract", () => {
  it("returns a parsed extraction from the first model", async () => {
    const f = scripted([good]);
    const ex = makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 });
    const r = await ex("sí, sigo en Tartine, $24");
    expect(r).toMatchObject({ ok: true, extraction: good });
    expect(f.calls).toEqual([A]);
    if (r.ok) expect(JSON.parse(r.json)).toEqual(r.extraction);
  });

  it("fills pay_amount with null when the model omits it", async () => {
    const { pay_amount: _omit, ...noAmount } = good;
    const f = scripted([noAmount]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(r.ok && r.extraction.pay_amount).toBeNull();
  });

  it("caps model confidence at 0.9", async () => {
    const f = scripted([{ ...good, confidence: 0.99 }]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(LLM_CONFIDENCE_CAP).toBe(0.9);
    expect(r.ok && r.extraction.confidence).toBe(0.9);
    if (r.ok) expect(JSON.parse(r.json).confidence).toBe(0.9);
  });

  it("keeps confidence below the cap unchanged", async () => {
    const f = scripted([{ ...good, confidence: 0.5 }]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(r.ok && r.extraction.confidence).toBe(0.5);
  });

  it("sends the model exactly buildPrompt(body, slice)", async () => {
    const f = scripted([good]);
    await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("sí, $24", {
      lang: "es",
      question: "ask_wage",
    });
    expect(f.texts).toEqual(["Language: es\nQuestion asked: ask_wage\nReply: sí, $24"]);
  });

  it("retries once on a bad object, then succeeds", async () => {
    const f = scripted([{}, good]);
    const r = await makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 })("x");
    expect(r.ok).toBe(true);
    expect(f.calls).toEqual([A, A]);
  });

  it("treats a schema violation (wage over 200) as a bad object", async () => {
    const f = scripted([{ ...good, wage_per_hour: 1900 }, good]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(r.ok).toBe(true);
    expect(f.calls).toEqual([A, A]);
  });

  it("falls back to the next model after two failures", async () => {
    const f = scripted([new Error("NoObjectGenerated"), new Error("NoObjectGenerated"), good]);
    const r = await makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 })("x");
    expect(r.ok).toBe(true);
    expect(f.calls).toEqual([A, A, B]);
  });

  it("gives up with 'failed' after every model fails", async () => {
    const f = scripted([new Error("boom")]);
    const r = await makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 })("x");
    expect(r).toEqual({ ok: false, reason: "failed" });
    expect(f.calls).toEqual([A, A, B, B]);
  });

  it("counts every attempt against today's UTC counter", async () => {
    const f = scripted([{}, good]);
    await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(getState(db, "llm_calls:2026-12-01")).toBe("2");
  });

  it("stops at the daily budget without calling the model", async () => {
    setState(db, "llm_calls:2026-12-01", "45");
    const f = scripted([good]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(r).toEqual({ ok: false, reason: "budget" });
    expect(f.calls).toEqual([]);
  });

  it("hits the budget mid-retry and stops with 'budget'", async () => {
    setState(db, "llm_calls:2026-12-01", "44");
    const f = scripted([new Error("boom")]);
    const r = await makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 })("x");
    expect(r).toEqual({ ok: false, reason: "budget" });
    expect(f.calls).toEqual([A]);
  });

  it("the budget resets on the next UTC day", async () => {
    setState(db, "llm_calls:2026-12-01", "45");
    clock.advanceDays(1);
    const f = scripted([good]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(r.ok).toBe(true);
    expect(getState(db, "llm_calls:2026-12-02")).toBe("1");
  });

  it("reports sanitized attempt errors: name and status, never the message", async () => {
    const leak = Object.assign(new Error("echo: sí, sigo en Tartine"), { name: "AI_APICallError", statusCode: 500 });
    const f = scripted([leak, {}, good]);
    const seen: AttemptError[] = [];
    const ex = makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45, onAttemptError: (i) => seen.push(i) });
    expect((await ex("x")).ok).toBe(true);
    expect(seen).toEqual([
      { model: A, kind: "AI_APICallError", status: 500 },
      { model: A, kind: "schema" },
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/Tartine/);
  });

  it("stops at once on 401/403 (bad key), without trying other models", async () => {
    for (const statusCode of [401, 403]) {
      const f = scripted([Object.assign(new Error("unauthorized"), { statusCode }), good]);
      const r = await makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 })("x");
      expect(r).toEqual({ ok: false, reason: "failed" });
      expect(f.calls).toEqual([A]);
    }
  });

  it("skips to the next model on 429 instead of retrying", async () => {
    const f = scripted([Object.assign(new Error("rate limited"), { statusCode: 429 }), good]);
    const r = await makeLlmExtract({ call: f.call, models: [A, B], db, clock, dailyBudget: 45 })("x");
    expect(r.ok).toBe(true);
    expect(f.calls).toEqual([A, B]);
  });

  it("fails closed on a corrupt counter", async () => {
    setState(db, "llm_calls:2026-12-01", "garbage");
    const f = scripted([good]);
    const r = await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("x");
    expect(r).toEqual({ ok: false, reason: "budget" });
    expect(f.calls).toEqual([]);
  });

  it("starts no new attempt after the per-message time budget", async () => {
    const calls: string[] = [];
    const slow: ModelCall = async (m) => {
      calls.push(m);
      clock.advanceHours(20 / 3600); // each attempt takes 20 s
      throw new Error("timeout");
    };
    const r = await makeLlmExtract({ call: slow, models: [A, B], db, clock, dailyBudget: 45 })("x");
    expect(LLM_TOTAL_TIME_BUDGET_MS).toBe(25_000);
    expect(r).toEqual({ ok: false, reason: "failed" });
    expect(calls).toEqual([A, A]); // t=0 and t=20s start; t=40s does not
  });

  it("the model only ever sees redacted text, end to end through createNlu", async () => {
    const f = scripted([good]);
    const nlu = createNlu({ extract: makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 }) });
    await nlu.parse("sigo en Tartine $24, llámame al 415 555 0123 o ana@example.com", "ASK_EMPLOYED", {
      lang: "es",
      question: "ask_wage",
    });
    expect(f.texts).toHaveLength(1);
    expect(f.texts[0]).not.toMatch(/555|ana@example/);
    expect(f.texts[0]).toContain("[phone]");
    expect(f.texts[0]).toContain("$24");
  });

  it("redacts again even if a caller passes raw text", async () => {
    const f = scripted([good]);
    await makeLlmExtract({ call: f.call, models: [A], db, clock, dailyBudget: 45 })("call 415-555-0123");
    expect(f.texts).toEqual(["Reply: call [phone]"]);
  });

  it("refuses any model id that is not ':free' at construction", () => {
    const f = scripted([good]);
    const mk = (models: string[]) => () => makeLlmExtract({ call: f.call, models, db, clock, dailyBudget: 45 });
    expect(mk([A, "openai/gpt-5"])).toThrow(/free/);
    expect(mk(["google/gemma-4-31b-it:free-ish"])).toThrow(/free/);
    expect(mk([])).toThrow();
    expect(f.calls).toEqual([]);
  });
});

describe("buildPrompt", () => {
  it("the prompt is the reply plus lang and question, nothing else", () => {
    expect(buildPrompt("sí, $24", { lang: "es", question: "ask_wage" })).toBe(
      "Language: es\nQuestion asked: ask_wage\nReply: sí, $24",
    );
  });

  it("omits what it does not know", () => {
    expect(buildPrompt("yes", { lang: "en", question: null })).toBe("Language: en\nReply: yes");
    expect(buildPrompt("yes")).toBe("Reply: yes");
  });
});

describe("EXTRACTION_INSTRUCTIONS", () => {
  it("instructions explain 'me dieron de baja'", () => {
    expect(EXTRACTION_INSTRUCTIONS).toMatch(/me dieron de baja/);
  });

  it("explains pay_amount (ruling R2)", () => {
    expect(EXTRACTION_INSTRUCTIONS).toContain(
      "pay_amount: the stated amount for non-hourly pay (per pay_basis), else null.",
    );
  });
});

describe("openRouterModelCall (fake fetch, never the network)", () => {
  type Captured = { url: string; body: Record<string, unknown> };

  function fakeFetch(content: string, captured: Captured[]): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          id: "gen-test",
          object: "chat.completion",
          created: 1_764_000_000,
          model: "a/model:free",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
  }

  it("pins zero max price, no provider fallbacks and response healing", () => {
    expect(FREE_ONLY_SETTINGS).toEqual({
      provider: { max_price: { prompt: 0, completion: 0 }, allow_fallbacks: false },
      plugins: [{ id: "response-healing" }],
    });
  });

  it("sends the free-only routing in the request and returns the parsed object", async () => {
    const captured: Captured[] = [];
    const call = openRouterModelCall("test-key-not-real", { log: () => {}, fetch:fakeFetch(JSON.stringify(good), captured) });
    const out = await call(A, "Language: es\nReply: sí");
    expect(out).toMatchObject({ employed: "yes", wage_per_hour: 24 });
    expect(captured).toHaveLength(1);
    const body = captured[0]!.body;
    expect(body.model).toBe(A);
    expect(body.provider).toEqual({ max_price: { prompt: 0, completion: 0 }, allow_fallbacks: false });
    expect(body.plugins).toEqual([{ id: "response-healing" }]);
    expect(JSON.stringify(body.messages)).toContain("me dieron de baja");
    expect(JSON.stringify(body.messages)).toContain("Language: es\\nReply: sí");
  });

  it("throws when the model returns no valid object", async () => {
    const captured: Captured[] = [];
    const call = openRouterModelCall("test-key-not-real", { log: () => {}, fetch:fakeFetch("not json at all", captured) });
    await expect(call(A, "x")).rejects.toThrow();
  });

  it("logs the free-route privacy notice once at construction", () => {
    const lines: string[] = [];
    openRouterModelCall("test-key-not-real", { log: (l) => lines.push(l), fetch: fakeFetch("{}", []) });
    expect(lines).toEqual([`[llm] ${LLM_PRIVACY_NOTICE}`]);
    expect(LLM_PRIVACY_NOTICE).toMatch(/fake data only until Farming Hope approves/);
  });

  it("refuses a paid model id before any request", async () => {
    const captured: Captured[] = [];
    const call = openRouterModelCall("test-key-not-real", { log: () => {}, fetch:fakeFetch(JSON.stringify(good), captured) });
    await expect(call("openai/gpt-5", "x")).rejects.toThrow(/free/);
    expect(captured).toEqual([]);
  });
});
