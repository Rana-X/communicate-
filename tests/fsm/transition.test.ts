import { describe, expect, it } from "vitest";
import type { ConversationKind } from "../../src/db/types.js";
import type { ConvCtx, Effect, Event, State } from "../../src/fsm/states.js";
import { sameEmployer, transition, type TransitionInput } from "../../src/fsm/transition.js";
import type { ReplyExtraction } from "../../src/nlu/schemas.js";
import { T0 } from "../helpers/db.js";

const base = (kind: ConversationKind, state: State, ctx: ConvCtx = { seq: 0 }): TransitionInput => ({
  kind,
  state,
  ctx,
  nudgesSent: 0,
  now: T0,
});

const reply = (over: Partial<ReplyExtraction> = {}): Event => ({
  type: "REPLY",
  extraction: {
    employed: "unclear",
    employer: null,
    job_title: null,
    wage_per_hour: null,
    hours_per_week: null,
    pay_basis: null,
    pay_amount: null,
    language: "en",
    needs_help: false,
    intent: "answer",
    confidence: 0.9,
    ...over,
  },
});

const ofType = <T extends Effect["type"]>(effects: Effect[], type: T) =>
  effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type);
const sends = (effects: Effect[]) => ofType(effects, "SEND");
const saves = (effects: Effect[]) => ofType(effects, "SAVE_ANSWER");
const tasks = (effects: Effect[]) => ofType(effects, "TASK");

const known = { seq: 0, milestone: "g3m" as const, employerName: "Sunrise Bakery" };
const unknown = { seq: 0, milestone: "g3m" as const, employerName: null };

describe("transition: consent", () => {
  it("BEGIN_CONSENT sends the consent ask and records the first ask time", () => {
    const r = transition(base("consent", "IDLE"), { type: "BEGIN_CONSENT" });
    expect(r.state).toBe("ASK_CONSENT");
    expect(r.effects).toEqual([{ type: "SEND", template: "consent_ask", key: "consent_ask.0", purpose: "consent_ask" }]);
    expect(r.ctx).toMatchObject({ seq: 1, firstAskAt: T0 });
  });

  it("consent YES records the wording version", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1 }), { type: "YES" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "CONSENT", granted: true, source: "text_reply", wording: "consent-ask-v1" },
      { type: "SEND", template: "consent_yes", key: "consent_yes.1", purpose: "reply" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("consent NO opts out, confirms, closes declined", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1 }), { type: "NO" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "OPT_OUT" },
      { type: "SEND", template: "stop_confirm", key: "stop_confirm.1", purpose: "stop_confirm" },
      { type: "CLOSE", reason: "declined" },
    ]);
  });

  it("HELP during the consent ask uses purpose compliance (R13/R14)", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1 }), { type: "HELP" });
    expect(r.state).toBe("ASK_CONSENT");
    expect(r.effects).toEqual([{ type: "SEND", template: "help_info", key: "help_info.1", purpose: "compliance" }]);
  });

  it("consent rows do not fire for a check-in conversation", () => {
    const r = transition(base("checkin", "IDLE"), { type: "BEGIN_CONSENT" });
    expect(r.effects).toEqual([]);
    expect(r.state).toBe("IDLE");
  });
});

describe("transition: check-in happy path", () => {
  it("starts a check-in with the ask and marks it sent", () => {
    const r = transition(base("checkin", "IDLE", { seq: 0, employerName: "Sunrise Bakery" }), { type: "MILESTONE_DUE", milestone: "g3m" });
    expect(r.state).toBe("ASK_EMPLOYED");
    expect(r.effects).toEqual([
      { type: "SEND", template: "checkin_ask", key: "checkin_ask.0", purpose: "checkin" },
      { type: "CHECKIN_STATUS", status: "sent" },
    ]);
    expect(r.ctx).toMatchObject({ seq: 1, milestone: "g3m", firstAskAt: T0 });
  });

  it("employer unknown: open ask, then YES -> ASK_JOB", () => {
    const start = transition(base("checkin", "IDLE", { seq: 0, employerName: null }), { type: "MILESTONE_DUE", milestone: "g1m" });
    expect(sends(start.effects)[0]).toMatchObject({ template: "checkin_ask_open", purpose: "checkin" });

    const r = transition({ ...base("checkin", start.state, start.ctx) }, { type: "YES" });
    expect(r.state).toBe("ASK_JOB");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { employed: "yes", confidence: 1 } },
      { type: "CHECKIN_STATUS", status: "answered" },
      { type: "SEND", template: "ask_job", key: "ask_job.1", purpose: "reply" },
    ]);
    expect(saves(r.effects)[0]!.patch).not.toHaveProperty("sameEmployer");
  });

  it("missing employerName (undefined) also gets the open ask", () => {
    const r = transition(base("checkin", "IDLE"), { type: "MILESTONE_DUE", milestone: "g6m" });
    expect(sends(r.effects)[0]!.template).toBe("checkin_ask_open");
  });

  it("YES -> ASK_WAGE, saves employed+retained", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", { ...known, seq: 1 }), { type: "YES" });
    expect(r.state).toBe("ASK_WAGE");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { employed: "yes", sameEmployer: 1, confidence: 1 } },
      { type: "CHECKIN_STATUS", status: "answered" },
      { type: "SEND", template: "ask_wage", key: "ask_wage.1", purpose: "reply" },
    ]);
  });

  it("NO -> urgent lost_job task + lost_job_ack, state OFFER", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", { ...known, seq: 1 }), { type: "NO" });
    expect(r.state).toBe("OFFER");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { employed: "no", confidence: 1 } },
      { type: "CHECKIN_STATUS", status: "answered" },
      { type: "TASK", task: "lost_job", priority: "urgent", note: "said not working (g3m)" },
      { type: "SEND", template: "lost_job_ack", key: "lost_job_ack.1", purpose: "reply" },
    ]);
  });

  it("REPLY employed no (conf >= 0.7) behaves like NO with the model's confidence", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "no", confidence: 0.85 }));
    expect(r.state).toBe("OFFER");
    expect(saves(r.effects)[0]!.patch).toEqual({ employed: "no", confidence: 0.85 });
    expect(tasks(r.effects)[0]).toMatchObject({ task: "lost_job", priority: "urgent" });
    expect(sends(r.effects).at(-1)!.template).toBe("lost_job_ack");
  });

  it("REPLY at the same employer (accents/case) is retained and asks wage", () => {
    const r = transition(
      base("checkin", "ASK_EMPLOYED", { ...known, employerName: "La Cocina Café" }),
      reply({ employed: "yes", employer: "la cocina cafe", job_title: "line cook", pay_basis: "hour", confidence: 0.9 }),
    );
    expect(r.state).toBe("ASK_WAGE");
    expect(r.effects).toEqual([
      {
        type: "SAVE_ANSWER",
        patch: { employed: "yes", confidence: 0.9, employerText: "la cocina cafe", jobTitle: "line cook", sameEmployer: 1 },
      },
      { type: "CHECKIN_STATUS", status: "answered" },
      { type: "SEND", template: "ask_wage", key: "ask_wage.0", purpose: "reply" },
    ]);
  });

  it("REPLY at a new employer opens a new job and counts as not retained", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", employer: "Mission Deli", confidence: 0.9 }));
    expect(saves(r.effects)[0]!.patch).toMatchObject({ employed: "yes", sameEmployer: 0, employerText: "Mission Deli" });
    expect(r.effects.map((e) => e.type)).toEqual(["SAVE_ANSWER", "NEW_JOB", "CHECKIN_STATUS", "SEND"]);
    expect(ofType(r.effects, "NEW_JOB")[0]).toEqual({ type: "NEW_JOB", employerText: "Mission Deli" });
    expect(r.state).toBe("ASK_WAGE");
  });

  it("REPLY with an in-band wage skips ASK_WAGE", () => {
    const r = transition(
      base("checkin", "ASK_EMPLOYED", known),
      reply({ employed: "yes", wage_per_hour: 24, hours_per_week: 32, pay_basis: "hour", confidence: 0.9 }),
    );
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects)[0]!.patch).toMatchObject({ wageCents: 2400, payBasis: "hour", hoursPerWeek: 32, sameEmployer: 1 });
    expect(sends(r.effects)[0]!.template).toBe("ask_how");
  });

  it("REPLY yes with an hourly number and no stated basis counts as hourly (one pay rule)", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", wage_per_hour: 24 }));
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects)[0]!.patch).toMatchObject({ wageCents: 2400, payBasis: "hour" });
  });

  it("REPLY yes with an out-of-band wage: not saved, row flagged, review, skips ASK_WAGE", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", wage_per_hour: 12, pay_basis: "hour" }));
    expect(r.state).toBe("ASK_HOW");
    const patch = saves(r.effects)[0]!.patch;
    expect(patch).not.toHaveProperty("wageCents");
    expect(patch).toMatchObject({ needsReview: true, reviewReason: "wage_out_of_band" });
    expect(tasks(r.effects)).toEqual([{ type: "TASK", task: "review", priority: "normal", note: "wage outside 16-75" }]);
  });

  it("'$900 a week' in ASK_EMPLOYED keeps amount + basis, reviews, skips ASK_WAGE", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", pay_basis: "week", pay_amount: 900 }));
    expect(r.state).toBe("ASK_HOW");
    const patch = saves(r.effects)[0]!.patch;
    expect(patch).toMatchObject({ employed: "yes", payBasis: "week", payAmountCents: 90000, needsReview: true, reviewReason: "pay_not_hourly" });
    expect(patch).not.toHaveProperty("wageCents");
    expect(r.effects.map((e) => e.type)).toEqual(["SAVE_ANSWER", "CHECKIN_STATUS", "TASK", "SEND"]);
    expect(tasks(r.effects)[0]).toMatchObject({ task: "review", note: "pay not hourly" });
    expect(sends(r.effects)[0]!.template).toBe("ask_how");
  });

  it("a clean answer never sets needsReview", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", wage_per_hour: 24, pay_basis: "hour" }));
    expect(saves(r.effects)[0]!.patch).not.toHaveProperty("needsReview");
    expect(saves(r.effects)[0]!.patch).not.toHaveProperty("reviewReason");
  });

  it("REPLY yes with no employer known or named -> ASK_JOB, no sameEmployer", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", unknown), reply({ employed: "yes", confidence: 0.8 }));
    expect(r.state).toBe("ASK_JOB");
    expect(saves(r.effects)[0]!.patch).not.toHaveProperty("sameEmployer");
    expect(ofType(r.effects, "NEW_JOB")).toEqual([]);
    expect(sends(r.effects)[0]!.template).toBe("ask_job");
  });

  it("REPLY yes naming an employer when none was known -> ASK_WAGE, no sameEmployer, no NEW_JOB", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", unknown), reply({ employed: "yes", employer: "Tartine" }));
    expect(r.state).toBe("ASK_WAGE");
    expect(saves(r.effects)[0]!.patch).toMatchObject({ employerText: "Tartine" });
    expect(saves(r.effects)[0]!.patch).not.toHaveProperty("sameEmployer");
    expect(ofType(r.effects, "NEW_JOB")).toEqual([]);
  });

  it("R21: employed yes with intent wants_raise still advances", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", intent: "wants_raise" }));
    expect(r.state).toBe("ASK_WAGE");
  });

  it("employed rows never fire on low confidence, unclear, or stop/help/wrong_number intents (Task 7 rows win)", () => {
    for (const ev of [
      reply({ employed: "yes", confidence: 0.5 }),
      reply({ employed: "unclear" }),
      reply({ employed: "yes", intent: "stop" }),
      reply({ employed: "no", intent: "wrong_number" }),
      reply({ employed: "yes", intent: "help" }),
    ]) {
      const r = transition(base("checkin", "ASK_EMPLOYED", known), ev);
      // At most the review flag (I3): never an answer value.
      for (const sv of saves(r.effects)) expect(Object.keys(sv.patch).sort()).toEqual(["needsReview", "reviewReason"]);
      expect(tasks(r.effects).filter((t) => t.task === "lost_job")).toEqual([]);
      expect(r.state).not.toBe("ASK_WAGE");
    }
  });

  it("ASK_JOB REPLY saves employer and title, then asks wage", () => {
    const r = transition(
      base("checkin", "ASK_JOB", { ...unknown, seq: 2 }),
      reply({ employed: "yes", employer: "Mission Deli", job_title: "prep cook" }),
    );
    expect(r.state).toBe("ASK_WAGE");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { employerText: "Mission Deli", jobTitle: "prep cook" } },
      { type: "SEND", template: "ask_wage", key: "ask_wage.2", purpose: "reply" },
    ]);
  });

  it("ASK_JOB REPLY with an in-band hourly wage goes straight to ASK_HOW", () => {
    const r = transition(
      base("checkin", "ASK_JOB", unknown),
      reply({ employer: "Mission Deli", job_title: "prep cook", wage_per_hour: 22, hours_per_week: 30, pay_basis: "hour" }),
    );
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects)[0]!.patch).toEqual({
      employerText: "Mission Deli",
      jobTitle: "prep cook",
      wageCents: 2200,
      payBasis: "hour",
      hoursPerWeek: 30,
    });
    expect(sends(r.effects)[0]!.template).toBe("ask_how");
  });

  it("'$900 a week' in ASK_JOB keeps amount + basis, reviews, skips ASK_WAGE", () => {
    const r = transition(base("checkin", "ASK_JOB", unknown), reply({ employer: "Mission Deli", job_title: "prep cook", pay_basis: "week", pay_amount: 900 }));
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects)[0]!.patch).toEqual({
      employerText: "Mission Deli",
      jobTitle: "prep cook",
      payBasis: "week",
      payAmountCents: 90000,
      needsReview: true,
      reviewReason: "pay_not_hourly",
    });
    expect(tasks(r.effects)).toEqual([{ type: "TASK", task: "review", priority: "normal", note: "pay not hourly" }]);
  });

  it("ASK_JOB low-confidence REPLY: nothing saved but the flag, review, ask wage", () => {
    const r = transition(base("checkin", "ASK_JOB", unknown), reply({ employer: "Mission Deli", wage_per_hour: 24, pay_basis: "hour", confidence: 0.4 }));
    expect(r.state).toBe("ASK_WAGE");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { needsReview: true, reviewReason: "low_confidence" } },
      { type: "TASK", task: "review", priority: "normal", note: "low confidence (g3m)" },
      { type: "SEND", template: "ask_wage", key: "ask_wage.0", purpose: "reply" },
    ]);
  });

  it("ASK_JOB REPLY with neither employer nor title: flagged unparsed + job unclear task", () => {
    const r = transition(base("checkin", "ASK_JOB", unknown), reply({}));
    expect(r.state).toBe("ASK_WAGE");
    expect(saves(r.effects)[0]!.patch).toMatchObject({ needsReview: true, reviewReason: "unparsed" });
    expect(tasks(r.effects)).toEqual([{ type: "TASK", task: "review", priority: "normal", note: "job unclear (g3m)" }]);
  });

  it("ASK_JOB FREE_TEXT or UNPARSED -> review task, ask wage", () => {
    for (const ev of [{ type: "FREE_TEXT" }, { type: "UNPARSED", reason: "llm_failed" }] as Event[]) {
      const r = transition(base("checkin", "ASK_JOB", unknown), ev);
      expect(r.state).toBe("ASK_WAGE");
      expect(r.effects).toEqual([
        { type: "SAVE_ANSWER", patch: { needsReview: true, reviewReason: "unparsed" } },
        { type: "TASK", task: "review", priority: "normal", note: "job unclear (g3m)" },
        { type: "SEND", template: "ask_wage", key: "ask_wage.0", purpose: "reply" },
      ]);
    }
  });

  it("ASK_WAGE WAGE in band saves wageCents", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), { type: "WAGE", cents: 2400 });
    expect(r.state).toBe("ASK_HOW");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { wageCents: 2400, payBasis: "hour" } },
      { type: "SEND", template: "ask_how", key: "ask_how.0", purpose: "reply" },
    ]);
  });

  it("wage 12/h is never auto-accepted", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), { type: "WAGE", cents: 1200 });
    expect(r.state).toBe("ASK_HOW");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { needsReview: true, reviewReason: "wage_out_of_band" } },
      { type: "TASK", task: "review", priority: "normal", note: "wage outside 16-75" },
      { type: "SEND", template: "ask_how", key: "ask_how.0", purpose: "reply" },
    ]);
  });

  it("band edges: $16 and $75 accepted, $75.01 not", () => {
    const wageOf = (cents: number) => saves(transition(base("checkin", "ASK_WAGE", known), { type: "WAGE", cents }).effects)[0]!.patch.wageCents;
    expect(wageOf(1600)).toBe(1600);
    expect(wageOf(7500)).toBe(7500);
    expect(wageOf(7501)).toBeUndefined();
  });

  it("ASK_WAGE REPLY in band saves wage and hours", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ wage_per_hour: 22.5, hours_per_week: 30, pay_basis: "hour" }));
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects)[0]!.patch).toEqual({ wageCents: 2250, payBasis: "hour", hoursPerWeek: 30 });
    expect(tasks(r.effects)).toEqual([]);
  });

  it("ASK_WAGE REPLY out of band: review task, hours still saved, wage not", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ wage_per_hour: 190, hours_per_week: 40, pay_basis: "hour" }));
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects).map((s) => s.patch)).toEqual([{ hoursPerWeek: 40, needsReview: true, reviewReason: "wage_out_of_band" }]);
    expect(tasks(r.effects)).toEqual([{ type: "TASK", task: "review", priority: "normal", note: "wage outside 16-75" }]);
  });

  it("ASK_WAGE low-confidence REPLY: wage never saved, flagged, review, ask how", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ wage_per_hour: 40, hours_per_week: 30, pay_basis: "hour", confidence: 0.3 }));
    expect(r.state).toBe("ASK_HOW");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { needsReview: true, reviewReason: "low_confidence" } },
      { type: "TASK", task: "review", priority: "normal", note: "low confidence (g3m)" },
      { type: "SEND", template: "ask_how", key: "ask_how.0", purpose: "reply" },
    ]);
  });

  it("ASK_WAGE REPLY with hours only saves hours", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ hours_per_week: 25 }));
    expect(r.state).toBe("ASK_HOW");
    expect(saves(r.effects)[0]!.patch).toEqual({ hoursPerWeek: 25 });
    expect(tasks(r.effects)).toEqual([]);
  });

  it("'$900 a week' is stored as pay basis week, never as an hourly wage", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ wage_per_hour: null, pay_basis: "week", pay_amount: 900 }));
    expect(r.state).toBe("ASK_HOW");
    const patch = saves(r.effects)[0]!.patch;
    expect(patch).toEqual({ payBasis: "week", payAmountCents: 90000, needsReview: true, reviewReason: "pay_not_hourly" });
    expect(patch).not.toHaveProperty("wageCents");
    expect(tasks(r.effects)).toEqual([{ type: "TASK", task: "review", priority: "normal", note: "pay not hourly" }]);
    expect(sends(r.effects)[0]!.template).toBe("ask_how");
  });

  it("non-hourly pay never becomes wageCents, even if the model filled wage_per_hour", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ wage_per_hour: 22.5, pay_basis: "week", pay_amount: 900 }));
    expect(saves(r.effects)[0]!.patch).not.toHaveProperty("wageCents");
  });

  it("ASK_HOW REPLY saves needsHelp and opens a needs_help task when asked", () => {
    const r = transition(base("checkin", "ASK_HOW", known), reply({ needs_help: true }));
    expect(r.state).toBe("OFFER");
    expect(r.effects).toEqual([
      { type: "SAVE_ANSWER", patch: { needsHelp: true } },
      { type: "TASK", task: "needs_help", priority: "normal", note: "asked for help" },
      { type: "SEND", template: "offer_menu", key: "offer_menu.0", purpose: "reply" },
    ]);
  });

  it("ASK_HOW REPLY without help: no task", () => {
    const r = transition(base("checkin", "ASK_HOW", known), reply({ needs_help: false }));
    expect(r.effects.map((e) => e.type)).toEqual(["SAVE_ANSWER", "SEND"]);
  });

  it("ASK_HOW FREE_TEXT -> offer menu", () => {
    const r = transition(base("checkin", "ASK_HOW", known), { type: "FREE_TEXT" });
    expect(r.state).toBe("OFFER");
    expect(r.effects).toEqual([{ type: "SEND", template: "offer_menu", key: "offer_menu.0", purpose: "reply" }]);
  });
});

describe("transition: OFFER", () => {
  it("OFFER 1 / 2 send the 'soon' texts and close", () => {
    const one = transition(base("checkin", "OFFER"), { type: "CHOICE", option: 1 });
    expect(one.state).toBe("CLOSED");
    expect(one.effects).toEqual([
      { type: "SEND", template: "offer_pay_soon", key: "offer_pay_soon.0", purpose: "reply" },
      { type: "CLOSE", reason: "done" },
    ]);
    const two = transition(base("inbound", "OFFER"), { type: "CHOICE", option: 2 });
    expect(two.effects.map((e) => (e.type === "SEND" ? e.template : e.type))).toEqual(["offer_leads_soon", "CLOSE"]);
  });

  it("OFFER 3 creates an intro", () => {
    const r = transition(base("checkin", "OFFER"), { type: "CHOICE", option: 3 });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "CREATE_INTRO" },
      { type: "SEND", template: "intro_requested", key: "intro_requested.0", purpose: "reply" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("OFFER REPLY intent wants_intro creates an intro", () => {
    const r = transition(base("checkin", "OFFER"), reply({ intent: "wants_intro" }));
    expect(r.effects.map((e) => e.type)).toEqual(["CREATE_INTRO", "SEND", "CLOSE"]);
  });

  it("OFFER: a help request opens a needs_help task before closing (no send)", () => {
    const r = transition(base("checkin", "OFFER", known), reply({ intent: "other", needs_help: true }));
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "TASK", task: "needs_help", priority: "normal", note: "asked for help" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("OFFER: UNPARSED opens a low review task before closing", () => {
    const r = transition(base("checkin", "OFFER"), { type: "UNPARSED", reason: "llm_unavailable" });
    expect(r.effects).toEqual([
      { type: "TASK", task: "review", priority: "low", note: "reply after menu unclear" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("OFFER anything else closes quietly", () => {
    for (const ev of [reply({ intent: "other" }), { type: "FREE_TEXT" }, { type: "YES" }] as Event[]) {
      const r = transition(base("checkin", "OFFER"), ev);
      expect(r.state).toBe("CLOSED");
      expect(r.effects).toEqual([{ type: "CLOSE", reason: "done" }]);
    }
  });
});

describe("transition: global keywords", () => {
  it("STOP mid-flow opts out, confirms once, closes, keeps answers", () => {
    const r = transition(base("checkin", "ASK_HOW", { ...known, seq: 4 }), { type: "STOP" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "OPT_OUT" },
      { type: "SEND", template: "stop_confirm", key: "stop_confirm.4", purpose: "stop_confirm" },
      { type: "CLOSE", reason: "stop" },
    ]);
  });

  it("STOP works in every open state, incl. OFFER", () => {
    for (const s of ["ASK_CONSENT", "ASK_EMPLOYED", "ASK_JOB", "ASK_WAGE", "OFFER"] as State[]) {
      const r = transition(base("checkin", s), { type: "STOP" });
      expect(r.effects.map((e) => e.type)).toEqual(["OPT_OUT", "SEND", "CLOSE"]);
    }
  });

  it("HELP mid-flow sends help_info (compliance) and keeps the state", () => {
    const r = transition(base("checkin", "ASK_WAGE", { ...known, seq: 2 }), { type: "HELP" });
    expect(r.state).toBe("ASK_WAGE");
    expect(r.effects).toEqual([{ type: "SEND", template: "help_info", key: "help_info.2", purpose: "compliance" }]);
    expect(r.ctx.seq).toBe(3);
  });

  it("START from IDLE opts in, confirms, closes", () => {
    const r = transition(base("inbound", "IDLE"), { type: "START" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "OPT_IN" },
      { type: "SEND", template: "start_confirm", key: "start_confirm.0", purpose: "reply" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("inbound / IDLE STOP (no open conversation) opts out, confirms, closes", () => {
    const r = transition(base("inbound", "IDLE"), { type: "STOP" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "OPT_OUT" },
      { type: "SEND", template: "stop_confirm", key: "stop_confirm.0", purpose: "stop_confirm" },
      { type: "CLOSE", reason: "stop" },
    ]);
  });

  it("inbound / IDLE HELP sends help_info (compliance) and closes", () => {
    const r = transition(base("inbound", "IDLE"), { type: "HELP" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "SEND", template: "help_info", key: "help_info.0", purpose: "compliance" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("STOP in a CLOSED conversation still opts out (no re-close); OPTED_OUT is a no-op", () => {
    expect(transition(base("checkin", "CLOSED"), { type: "STOP" }).effects.map((e) => e.type)).toEqual(["OPT_OUT", "SEND"]);
    expect(transition(base("checkin", "OPTED_OUT"), { type: "STOP" }).effects).toEqual([]);
  });

  it("HELP is answered in any state, even after opt-out", () => {
    for (const s of ["CLOSED", "OPTED_OUT"] as State[]) {
      const r = transition(base("checkin", s), { type: "HELP" });
      expect(r.state).toBe(s);
      expect(r.effects).toEqual([{ type: "SEND", template: "help_info", key: "help_info.0", purpose: "compliance" }]);
    }
  });
});

describe("transition: staff signals in any state", () => {
  it("needs_help mid-flow opens a needs_help task, before the send", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ wage_per_hour: 24, pay_basis: "hour", needs_help: true }));
    expect(r.effects.map((e) => e.type)).toEqual(["SAVE_ANSWER", "TASK", "SEND"]);
    expect(tasks(r.effects)).toEqual([{ type: "TASK", task: "needs_help", priority: "normal", note: "asked for help" }]);
  });

  it("ASK_HOW needs_help is not doubled", () => {
    const r = transition(base("checkin", "ASK_HOW", known), reply({ needs_help: true }));
    expect(tasks(r.effects).filter((t) => t.task === "needs_help")).toHaveLength(1);
  });

  it("'lost my job' after the menu opens an urgent lost_job task", () => {
    const r = transition(base("checkin", "OFFER", known), reply({ employed: "no", intent: "other", confidence: 0.9 }));
    expect(r.effects).toEqual([
      { type: "TASK", task: "lost_job", priority: "urgent", note: "said not working (g3m)" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("ASK_EMPLOYED NO-reply is not doubled", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "no", confidence: 0.9 }));
    expect(tasks(r.effects).filter((t) => t.task === "lost_job")).toHaveLength(1);
  });

  it("a help request is never dropped, even on an unclear reply", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "unclear", needs_help: true, confidence: 0.4 }));
    expect(tasks(r.effects)[0]).toEqual({ type: "TASK", task: "needs_help", priority: "normal", note: "asked for help" });
  });

  it("no signals for wrong_number, low-confidence 'no', or 'no' to the consent ask", () => {
    expect(tasks(transition(base("checkin", "OFFER"), reply({ employed: "no", needs_help: true, intent: "wrong_number" })).effects).map((t) => t.task)).toEqual([
      "wrong_number",
    ]);
    expect(tasks(transition(base("checkin", "OFFER"), reply({ employed: "no", confidence: 0.5 })).effects)).toEqual([]);
    expect(tasks(transition(base("consent", "ASK_CONSENT"), reply({ employed: "no" })).effects).filter((t) => t.task === "lost_job")).toEqual([]);
  });
});

describe("transition: contract", () => {
  it("an unknown (state, event) pair is a no-op", () => {
    const r = transition(base("checkin", "ASK_WAGE"), { type: "CHOICE", option: 2 });
    expect(r.effects).toEqual([]);
    expect(r.state).toBe("ASK_WAGE");
  });

  it("an unrecognized event type never throws", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), { type: "BOGUS" } as unknown as Event);
    expect(r).toEqual({ state: "ASK_EMPLOYED", ctx: known, nudgesSent: 0, effects: [] });
  });

  it("is pure: same input, same output", () => {
    const input = base("checkin", "ASK_EMPLOYED", { ...known, seq: 3 });
    const ev = reply({ employed: "yes", employer: "Mission Deli", wage_per_hour: 24, pay_basis: "hour" });
    const snapshot = structuredClone(input);
    const a = transition(input, ev);
    const b = transition(input, ev);
    expect(a).toEqual(b);
    expect(input).toEqual(snapshot);
    expect(a.ctx).not.toBe(input.ctx);
  });
});

describe("sameEmployer", () => {
  it("sameEmployer ignores case and accents", () => {
    expect(sameEmployer("la cocina café", "La Cocina Cafe")).toBe(true);
    expect(sameEmployer(null, "X")).toBe(true);
    expect(sameEmployer("Mission Deli", "Sunrise Bakery")).toBe(false);
  });

  it("either name may contain the other", () => {
    expect(sameEmployer("Tartine", "Tartine Bakery & Cafe")).toBe(true);
    expect(sameEmployer("Sunrise Bakery Inc.", "sunrise bakery")).toBe(true);
  });

  it("a reported name with no current employer is not the same", () => {
    expect(sameEmployer("Tartine", null)).toBe(false);
    expect(sameEmployer("Tartine", undefined)).toBe(false);
  });
});
