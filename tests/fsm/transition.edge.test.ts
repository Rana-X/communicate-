import { describe, expect, it } from "vitest";
import type { ConversationKind } from "../../src/db/types.js";
import type { ConvCtx, Effect, Event, State, TimeoutKind } from "../../src/fsm/states.js";
import { PURPOSE, transition, type TransitionInput } from "../../src/fsm/transition.js";
import { en } from "../../src/i18n/en.js";
import type { TemplateId } from "../../src/i18n/index.js";
import type { ReplyExtraction } from "../../src/nlu/schemas.js";
import { T0 } from "../helpers/db.js";

const base = (kind: ConversationKind, state: State, ctx: ConvCtx = { seq: 0 }, nudgesSent = 0): TransitionInput => ({
  kind,
  state,
  ctx,
  nudgesSent,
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

const timeout = (which: TimeoutKind): Event => ({ type: "TIMEOUT", which });
const UNPARSED: Event = { type: "UNPARSED", reason: "llm_failed" };

const ofType = <T extends Effect["type"]>(effects: Effect[], type: T) =>
  effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type);
const sends = (effects: Effect[]) => ofType(effects, "SEND");
const tasks = (effects: Effect[]) => ofType(effects, "TASK");

const known = { seq: 3, milestone: "g3m" as const, employerName: "Sunrise Bakery", firstAskAt: T0 };
const unknown = { seq: 3, milestone: "g1m" as const, employerName: null, firstAskAt: T0 };

/** Every state a person can still be texting in (IDLE = inbound routing state). */
const OPEN: [ConversationKind, State][] = [
  ["consent", "ASK_CONSENT"],
  ["checkin", "ASK_EMPLOYED"],
  ["checkin", "ASK_JOB"],
  ["checkin", "ASK_WAGE"],
  ["checkin", "ASK_HOW"],
  ["checkin", "OFFER"],
  ["inbound", "IDLE"],
  ["inbound", "OFFER"],
];

describe("PURPOSE map", () => {
  it("every TemplateId has a purpose", () => {
    const ids = Object.keys(en) as TemplateId[];
    expect(ids.length).toBeGreaterThan(20);
    for (const id of ids) expect(PURPOSE[id], id).toBeDefined();
  });

  it("open nudges are check-in sends, like the named ones", () => {
    expect(PURPOSE.nudge1_open).toBe("checkin");
    expect(PURPOSE.nudge2_open).toBe("checkin");
  });
});

describe("low confidence / unclear", () => {
  it("low-confidence reply -> thanks + review, never a guess", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "yes", employer: "Mission Deli", wage_per_hour: 24, confidence: 0.5 }));
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "SEND", template: "thanks_review", key: "thanks_review.3", purpose: "reply" },
      { type: "TASK", task: "review", priority: "normal", note: "reply unclear (g3m)" },
      { type: "CHECKIN_STATUS", status: "review" },
      { type: "CLOSE", reason: "review" },
    ]);
    expect(ofType(r.effects, "SAVE_ANSWER")).toEqual([]);
    expect(ofType(r.effects, "NEW_JOB")).toEqual([]);
  });

  it("ASK_EMPLOYED employed unclear (high confidence) or UNPARSED -> same review close", () => {
    for (const ev of [reply({ employed: "unclear", confidence: 0.95 }), UNPARSED]) {
      const r = transition(base("checkin", "ASK_EMPLOYED", unknown), ev);
      expect(r.state).toBe("CLOSED");
      expect(r.effects.map((e) => e.type)).toEqual(["SEND", "TASK", "CHECKIN_STATUS", "CLOSE"]);
      expect(tasks(r.effects)[0]!.note).toBe("reply unclear (g1m)");
    }
  });

  it("a low-confidence 'not working' never opens lost_job", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ employed: "no", confidence: 0.6 }));
    expect(r.state).toBe("CLOSED");
    expect(tasks(r.effects).map((t) => t.task)).toEqual(["review"]);
  });

  it("an unclear reply asking for help keeps the needs_help task, before the send", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ needs_help: true, confidence: 0.4 }));
    expect(r.effects.map((e) => (e.type === "TASK" ? e.task : e.type))).toEqual(["needs_help", "SEND", "review", "CHECKIN_STATUS", "CLOSE"]);
  });

  it("ASK_CONSENT UNPARSED or low-confidence REPLY -> thanks (consent_ask purpose, R13) + review", () => {
    for (const ev of [UNPARSED, reply({ confidence: 0.3 })]) {
      const r = transition(base("consent", "ASK_CONSENT", { seq: 1, firstAskAt: T0 }), ev);
      expect(r.state).toBe("CLOSED");
      expect(r.effects).toEqual([
        { type: "SEND", template: "thanks_review", key: "thanks_review.1", purpose: "consent_ask" },
        { type: "TASK", task: "review", priority: "normal", note: "consent reply unclear" },
        { type: "CLOSE", reason: "review" },
      ]);
    }
  });

  it("a confident non-keyword consent reply ('sure, sounds good') reaches staff, never read as consent (T7-I1)", () => {
    for (const ev of [
      reply({ employed: "yes", confidence: 0.95 }),
      reply({ intent: "other", confidence: 0.9 }),
      { type: "FREE_TEXT" },
      { type: "WAGE", cents: 2400 },
      { type: "CHOICE", option: 3 },
    ] as Event[]) {
      const r = transition(base("consent", "ASK_CONSENT", { seq: 1, firstAskAt: T0 }), ev);
      expect(r.state, ev.type).toBe("CLOSED");
      expect(r.effects).toEqual([
        { type: "SEND", template: "thanks_review", key: "thanks_review.1", purpose: "consent_ask" },
        { type: "TASK", task: "review", priority: "normal", note: "consent reply unclear" },
        { type: "CLOSE", reason: "review" },
      ]);
    }
  });

  it("ASK_CONSENT never records consent from an unclear reply", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1 }), reply({ employed: "yes", confidence: 0.5 }));
    expect(ofType(r.effects, "CONSENT")).toEqual([]);
  });

  it("ASK_WAGE UNPARSED or REPLY without wage -> review 'wage unclear', ask how", () => {
    for (const ev of [UNPARSED, reply({ employed: "yes", intent: "other" })]) {
      const r = transition(base("checkin", "ASK_WAGE", known), ev);
      expect(r.state).toBe("ASK_HOW");
      expect(r.effects).toEqual([
        { type: "SAVE_ANSWER", patch: { needsReview: true, reviewReason: "unparsed" } },
        { type: "TASK", task: "review", priority: "normal", note: "wage unclear" },
        { type: "SEND", template: "ask_how", key: "ask_how.3", purpose: "reply" },
      ]);
    }
  });
});

describe("stop / help / wrong number intents", () => {
  it("'no more texts please' at 0.9 opts out; at 0.6 pauses + review", () => {
    const hi = transition(base("checkin", "ASK_WAGE", known), reply({ intent: "stop", confidence: 0.9 }));
    expect(hi.state).toBe("CLOSED");
    expect(hi.effects).toEqual([
      { type: "OPT_OUT" },
      { type: "SEND", template: "stop_confirm", key: "stop_confirm.3", purpose: "stop_confirm" },
      { type: "CLOSE", reason: "stop" },
    ]);

    const lo = transition(base("checkin", "ASK_WAGE", known), reply({ intent: "stop", confidence: 0.6 }));
    expect(lo.state).toBe("CLOSED");
    expect(lo.effects).toEqual([
      { type: "PAUSE" },
      { type: "TASK", task: "review", priority: "normal", note: "may want to stop" },
      { type: "CLOSE", reason: "review" },
    ]);
  });

  it("stop intent beats an employed answer and works in every open state", () => {
    for (const [kind, state] of OPEN) {
      const r = transition(base(kind, state, known), reply({ employed: "yes", wage_per_hour: 24, intent: "stop", confidence: 0.8 }));
      expect(r.state).toBe("CLOSED");
      expect(r.effects.map((e) => e.type)).toEqual(["OPT_OUT", "SEND", "CLOSE"]);
      expect(ofType(r.effects, "SAVE_ANSWER")).toEqual([]);
    }
  });

  it("stop intent at exactly 0.7 opts out", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), reply({ intent: "stop", confidence: 0.7 }));
    expect(ofType(r.effects, "OPT_OUT")).toHaveLength(1);
  });

  it("wrong number stops without replying", () => {
    for (const ev of [{ type: "WRONG_NUMBER" } as Event, reply({ intent: "wrong_number", employed: "no", needs_help: true })]) {
      const r = transition(base("checkin", "ASK_EMPLOYED", known), ev);
      expect(r.state).toBe("CLOSED");
      expect(r.effects).toEqual([
        { type: "WRONG_NUMBER" },
        { type: "TASK", task: "wrong_number", priority: "normal", note: "says wrong number" },
        { type: "CLOSE", reason: "wrong_number" },
      ]);
      expect(sends(r.effects)).toEqual([]);
    }
  });

  it("wrong number works in every open state", () => {
    for (const [kind, state] of OPEN) {
      const r = transition(base(kind, state, known), { type: "WRONG_NUMBER" });
      expect(r.state).toBe("CLOSED");
      expect(r.effects.map((e) => e.type)).toEqual(["WRONG_NUMBER", "TASK", "CLOSE"]);
    }
  });

  it("REPLY intent help sends help_info and keeps the state", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), reply({ intent: "help" }));
    expect(r.state).toBe("ASK_WAGE");
    expect(r.effects).toEqual([{ type: "SEND", template: "help_info", key: "help_info.3", purpose: "compliance" }]);
  });

  it("REPLY intent help in ASK_CONSENT stays compliance (R13/R14)", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1 }), reply({ intent: "help", confidence: 0.4 }));
    expect(r.state).toBe("ASK_CONSENT");
    expect(sends(r.effects)).toEqual([{ type: "SEND", template: "help_info", key: "help_info.1", purpose: "compliance" }]);
  });

  it("REPLY intent help with needs_help also opens the staff task", () => {
    const r = transition(base("checkin", "ASK_HOW", known), reply({ intent: "help", needs_help: true }));
    expect(r.effects.map((e) => (e.type === "TASK" ? e.task : e.type))).toEqual(["needs_help", "SEND"]);
  });

  it("intent rows never fire in a finished conversation", () => {
    for (const s of ["CLOSED", "OPTED_OUT"] as State[]) {
      const r = transition(base("checkin", s), reply({ intent: "stop", confidence: 0.9 }));
      expect(r.effects).toEqual([]);
      expect(r.state).toBe(s);
    }
  });
});

describe("crisis, media, staff takeover", () => {
  it("crisis sends the static template and an urgent needs_help task", () => {
    const r = transition(base("checkin", "ASK_WAGE", known), { type: "CRISIS" });
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "SEND", template: "crisis", key: "crisis.3", purpose: "compliance" },
      { type: "TASK", task: "needs_help", priority: "urgent", note: "crisis words" },
      { type: "CLOSE", reason: "review" },
    ]);
  });

  it("crisis in every open state (consent ask included) uses purpose compliance", () => {
    for (const [kind, state] of OPEN) {
      const r = transition(base(kind, state, known), { type: "CRISIS" });
      expect(r.state).toBe("CLOSED");
      expect(sends(r.effects)[0]).toMatchObject({ template: "crisis", purpose: "compliance" });
    }
  });

  it("first photo asks them to type it", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", known), { type: "NON_TEXT" });
    expect(r.state).toBe("ASK_EMPLOYED");
    expect(r.effects).toEqual([{ type: "SEND", template: "non_text", key: "non_text.3", purpose: "reply" }]);
    expect(r.ctx).toMatchObject({ nonText: 1, seq: 4 });
  });

  it("first photo during the consent ask uses purpose consent_ask (R13)", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1 }), { type: "NON_TEXT" });
    expect(sends(r.effects)[0]).toMatchObject({ template: "non_text", purpose: "consent_ask" });
  });

  it("second photo opens a review task instead of re-asking", () => {
    const r = transition(base("checkin", "ASK_EMPLOYED", { ...known, nonText: 1 }), { type: "NON_TEXT" });
    expect(r.state).toBe("ASK_EMPLOYED");
    expect(r.effects).toEqual([{ type: "TASK", task: "review", priority: "normal", note: "sent media twice" }]);
    expect(r.ctx.seq).toBe(3);
  });

  it("a photo after the menu asks them to type it (not a quiet close)", () => {
    const r = transition(base("checkin", "OFFER", known), { type: "NON_TEXT" });
    expect(r.state).toBe("OFFER");
    expect(sends(r.effects)[0]!.template).toBe("non_text");
  });

  it("staff takeover closes quietly in every open state", () => {
    for (const [kind, state] of OPEN) {
      const r = transition(base(kind, state, known), { type: "STAFF_TAKEOVER" });
      expect(r.state).toBe("CLOSED");
      expect(r.effects).toEqual([{ type: "CLOSE", reason: "staff_takeover" }]);
    }
  });

  it("crisis / media / takeover do nothing in a finished conversation", () => {
    for (const ev of [{ type: "CRISIS" }, { type: "NON_TEXT" }, { type: "STAFF_TAKEOVER" }, { type: "WRONG_NUMBER" }] as Event[]) {
      expect(transition(base("checkin", "CLOSED"), ev).effects).toEqual([]);
      expect(transition(base("checkin", "OPTED_OUT"), ev).effects).toEqual([]);
    }
  });
});

describe("check-in timeouts", () => {
  it("nudge1 / nudge2 name the employer when known", () => {
    const one = transition(base("checkin", "ASK_EMPLOYED", known, 0), timeout("nudge1"));
    expect(one.state).toBe("ASK_EMPLOYED");
    expect(one.nudgesSent).toBe(1);
    expect(one.effects).toEqual([{ type: "SEND", template: "nudge1", key: "nudge1.3", purpose: "checkin" }]);

    const two = transition(base("checkin", "ASK_EMPLOYED", { ...known, seq: 4 }, 1), timeout("nudge2"));
    expect(two.nudgesSent).toBe(2);
    expect(two.effects).toEqual([{ type: "SEND", template: "nudge2", key: "nudge2.4", purpose: "checkin" }]);
  });

  it("employer unknown -> open nudges", () => {
    expect(sends(transition(base("checkin", "ASK_EMPLOYED", unknown, 0), timeout("nudge1")).effects)[0]).toMatchObject({
      template: "nudge1_open",
      purpose: "checkin",
    });
    expect(sends(transition(base("checkin", "ASK_EMPLOYED", unknown, 1), timeout("nudge2")).effects)[0]).toMatchObject({
      template: "nudge2_open",
      purpose: "checkin",
    });
  });

  it("a nudge already sent is never sent again", () => {
    expect(transition(base("checkin", "ASK_EMPLOYED", known, 1), timeout("nudge1")).effects).toEqual([]);
    expect(transition(base("checkin", "ASK_EMPLOYED", known, 2), timeout("nudge2")).effects).toEqual([]);
  });

  it("noResponse on g3m opens a review task; on g1m it does not", () => {
    const g3m = transition(base("checkin", "ASK_EMPLOYED", known, 2), timeout("noResponse"));
    expect(g3m.state).toBe("CLOSED");
    expect(g3m.effects).toEqual([
      { type: "CHECKIN_STATUS", status: "no_response" },
      { type: "TASK", task: "review", priority: "normal", note: "no reply to g3m" },
      { type: "CLOSE", reason: "timeout" },
    ]);

    const g1m = transition(base("checkin", "ASK_EMPLOYED", unknown, 2), timeout("noResponse"));
    expect(g1m.state).toBe("CLOSED");
    expect(g1m.effects).toEqual([
      { type: "CHECKIN_STATUS", status: "no_response" },
      { type: "CLOSE", reason: "timeout" },
    ]);
  });

  it("mid-flow silence closes, answers kept (no send, no save)", () => {
    for (const [kind, state] of [
      ["checkin", "ASK_JOB"],
      ["checkin", "ASK_WAGE"],
      ["checkin", "ASK_HOW"],
      ["checkin", "OFFER"],
      ["inbound", "OFFER"],
      ["inbound", "IDLE"],
    ] as [ConversationKind, State][]) {
      const r = transition(base(kind, state, known), timeout("midFlowSilence"));
      expect(r.state).toBe("CLOSED");
      expect(r.effects).toEqual([{ type: "CLOSE", reason: "timeout" }]);
    }
  });

  it("timeouts in the wrong state are no-ops", () => {
    const cases: [ConversationKind, State, TimeoutKind][] = [
      ["checkin", "ASK_EMPLOYED", "midFlowSilence"],
      ["checkin", "ASK_WAGE", "nudge1"],
      ["checkin", "ASK_WAGE", "noResponse"],
      ["checkin", "IDLE", "midFlowSilence"],
      ["consent", "IDLE", "consentNudge"],
      ["checkin", "ASK_EMPLOYED", "consentGiveUp"],
      ["consent", "ASK_CONSENT", "nudge1"],
      ["checkin", "CLOSED", "midFlowSilence"],
    ];
    for (const [kind, state, which] of cases) {
      const r = transition(base(kind, state, known), timeout(which));
      expect(r.state, `${state} ${which}`).toBe(state);
      expect(r.effects).toEqual([]);
    }
  });
});

describe("consent timeouts", () => {
  it("consentNudge sends consent_nudge once", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 1, firstAskAt: T0 }, 0), timeout("consentNudge"));
    expect(r.state).toBe("ASK_CONSENT");
    expect(r.nudgesSent).toBe(1);
    expect(r.effects).toEqual([{ type: "SEND", template: "consent_nudge", key: "consent_nudge.1", purpose: "consent_ask" }]);
    expect(transition(base("consent", "ASK_CONSENT", { seq: 2 }, 1), timeout("consentNudge")).effects).toEqual([]);
  });

  it("consent give-up records 'no' so nobody is asked again", () => {
    const r = transition(base("consent", "ASK_CONSENT", { seq: 2 }, 1), timeout("consentGiveUp"));
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "CONSENT", granted: false, source: "no_reply", wording: "consent-ask-v1" },
      { type: "CLOSE", reason: "timeout" },
    ]);
  });
});

describe("inbound / IDLE (grad texts first)", () => {
  const inbound = base("inbound", "IDLE");

  it("grad texting first with an LLM 'lost my job' -> urgent task + lost_job_ack", () => {
    const r = transition(inbound, reply({ employed: "no", language: "es", confidence: 0.9 }));
    expect(r.state).toBe("OFFER");
    expect(r.effects).toEqual([
      { type: "TASK", task: "lost_job", priority: "urgent", note: "texted: lost job" },
      { type: "SEND", template: "lost_job_ack", key: "lost_job_ack.0", purpose: "reply" },
    ]);
  });

  it("low-confidence 'lost my job' gets the menu, no lost_job task", () => {
    const r = transition(inbound, reply({ employed: "no", confidence: 0.5 }));
    expect(r.state).toBe("OFFER");
    expect(r.effects).toEqual([{ type: "SEND", template: "offer_menu", key: "offer_menu.0", purpose: "reply" }]);
  });

  it("CHOICE n acts like the OFFER rows", () => {
    expect(transition(inbound, { type: "CHOICE", option: 1 }).effects.map((e) => (e.type === "SEND" ? e.template : e.type))).toEqual([
      "offer_pay_soon",
      "CLOSE",
    ]);
    expect(transition(inbound, { type: "CHOICE", option: 2 }).effects.map((e) => (e.type === "SEND" ? e.template : e.type))).toEqual([
      "offer_leads_soon",
      "CLOSE",
    ]);
    const three = transition(inbound, { type: "CHOICE", option: 3 });
    expect(three.state).toBe("CLOSED");
    expect(three.effects.map((e) => e.type)).toEqual(["CREATE_INTRO", "SEND", "CLOSE"]);
  });

  it("REPLY wants_intro creates an intro", () => {
    const r = transition(inbound, reply({ intent: "wants_intro" }));
    expect(r.state).toBe("CLOSED");
    expect(r.effects.map((e) => e.type)).toEqual(["CREATE_INTRO", "SEND", "CLOSE"]);
  });

  it("UNPARSED closes with thanks + review (R15)", () => {
    const r = transition(inbound, UNPARSED);
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "SEND", template: "thanks_review", key: "thanks_review.0", purpose: "reply" },
      { type: "TASK", task: "review", priority: "normal", note: "inbound text unclear" },
      { type: "CLOSE", reason: "review" },
    ]);
  });

  it("YES / NO / FREE_TEXT / WAGE / other REPLY -> offer menu", () => {
    for (const ev of [{ type: "YES" }, { type: "NO" }, { type: "FREE_TEXT" }, { type: "WAGE", cents: 2400 }, reply({ intent: "other" }), reply({ employed: "yes" })] as Event[]) {
      const r = transition(inbound, ev);
      expect(r.state).toBe("OFFER");
      expect(r.effects).toEqual([{ type: "SEND", template: "offer_menu", key: "offer_menu.0", purpose: "reply" }]);
    }
  });

  it("help request texted first: menu plus needs_help task", () => {
    const r = transition(inbound, reply({ intent: "other", needs_help: true }));
    expect(r.state).toBe("OFFER");
    expect(r.effects.map((e) => (e.type === "TASK" ? e.task : e.type))).toEqual(["needs_help", "SEND"]);
  });

  it("REPLY intent help texted first behaves like the HELP keyword (answer, close)", () => {
    const r = transition(inbound, reply({ intent: "help" }));
    expect(r.state).toBe("CLOSED");
    expect(r.effects).toEqual([
      { type: "SEND", template: "help_info", key: "help_info.0", purpose: "compliance" },
      { type: "CLOSE", reason: "done" },
    ]);
  });

  it("inbound rows do not fire for a check-in or consent IDLE", () => {
    for (const kind of ["checkin", "consent"] as ConversationKind[]) {
      expect(transition(base(kind, "IDLE"), { type: "YES" }).effects).toEqual([]);
      expect(transition(base(kind, "IDLE"), UNPARSED).effects).toEqual([]);
    }
  });
});

describe("non-checkin conversations never touch the check-in row", () => {
  const events: Event[] = [
    { type: "YES" },
    { type: "NO" },
    { type: "FREE_TEXT" },
    { type: "WAGE", cents: 2400 },
    { type: "CHOICE", option: 1 },
    { type: "NON_TEXT" },
    { type: "CRISIS" },
    { type: "WRONG_NUMBER" },
    { type: "STAFF_TAKEOVER" },
    UNPARSED,
    reply({ employed: "no", confidence: 0.9 }),
    reply({ employed: "yes", wage_per_hour: 24, confidence: 0.9 }),
    reply({ employed: "unclear", confidence: 0.3 }),
    reply({ intent: "stop", confidence: 0.5 }),
    timeout("noResponse"),
    timeout("nudge1"),
    timeout("midFlowSilence"),
    timeout("consentGiveUp"),
  ];

  it.each([
    ["inbound", "IDLE"],
    ["inbound", "OFFER"],
    ["consent", "ASK_CONSENT"],
    ["consent", "IDLE"],
  ] as const)("%s / %s emits no SAVE_ANSWER or CHECKIN_STATUS", (kind, state) => {
    for (const ev of events) {
      const r = transition(base(kind, state, { seq: 0, milestone: "g3m", firstAskAt: T0 }), ev);
      expect(r.effects.filter((e) => e.type === "SAVE_ANSWER" || e.type === "CHECKIN_STATUS"), `${ev.type}`).toEqual([]);
    }
  });
});

describe("purity", () => {
  it("timeouts and edge rows never mutate the input", () => {
    for (const ev of [timeout("nudge1"), { type: "NON_TEXT" } as Event, reply({ intent: "stop", confidence: 0.5 })]) {
      const input = base("checkin", "ASK_EMPLOYED", { ...known }, 0);
      const snap = structuredClone(input);
      const a = transition(input, ev);
      expect(transition(input, ev)).toEqual(a);
      expect(input).toEqual(snap);
    }
  });
});
