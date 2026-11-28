/**
 * Pure transition: (kind, state, ctx, event) -> { state, ctx, effects }. See docs/design.md §6.
 *
 * No I/O, no clock reads (time comes in as `now`), no randomness. The input is never mutated.
 * An unknown (state, event) pair returns the state unchanged with no effects; it never throws.
 *
 * Dispatch order:
 *   1. global rows: STOP (any state but OPTED_OUT), HELP (any state), START (IDLE); and in any
 *      open state CRISIS, WRONG_NUMBER, NON_TEXT, STAFF_TAKEOVER (§6a).
 *      IDLE counts: the runner routes an inbound text with no open conversation through IDLE.
 *   2. REPLY intent rows (stop / wrong_number / help), before any answer row (`intentRow`, R21)
 *   3. TIMEOUT rows (`timeoutRow`); which one is due is decided by timeouts.ts `dueTimeout`
 *   4. per-state rows (`ROWS[state]`)
 *   5. staff signals: a REPLY asking for help or saying "lost my job" always opens the task,
 *      in any state, unless the row already did (`withStaffSignals`).
 */
import type { ConversationKind, ReviewReason } from "../db/types.js";
import { CONSENT_WORDING, type TemplateId } from "../i18n/index.js";
import { MIN_CONFIDENCE, WAGE_REVIEW_BAND, type ReplyExtraction } from "../nlu/schemas.js";
import type { CheckinPatch, ConvCtx, Effect, Event, SendPurpose, State, TimeoutKind } from "./states.js";
import { MID_FLOW_STATES } from "./timeouts.js";

export interface TransitionInput {
  kind: ConversationKind;
  state: State;
  ctx: ConvCtx;
  nudgesSent: number;
  now: string;
  /**
   * The person's current `texts` consent (compliance/consent.ts `currentConsent`): null = nothing
   * on file. Read only by inbound / IDLE (C2): with nothing on file, the reply to a text-first
   * message IS the consent ask. Omitted (undefined) = not known, old behaviour.
   */
  textsConsent?: boolean | null;
}

/**
 * ConvCtx keys Task 7 adds. Persisted in ctx_json like `card` (the engine keeps extra keys).
 * `consentRetries`: unclear replies to the consent ask so far (I1: one consent_retry, then review).
 */
type Ctx = ConvCtx & { consentRetries?: number };

/**
 * Templates the FSM may send. `consent_retry` is added to i18n by another task (integration I1);
 * until it lands it is not in `TemplateId`, so it is listed here too. Same union once it lands.
 */
type FsmTemplate = TemplateId | "consent_retry";

export interface TransitionResult {
  state: State;
  ctx: ConvCtx;
  nudgesSent: number;
  effects: Effect[];
}

// ---------------------------------------------------------------------------------------------
// Employer matching
// ---------------------------------------------------------------------------------------------

/** Lowercase, strip accents and punctuation, collapse spaces. For matching only. */
function employerKey(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Did they name the employer we already have? `null` reported (they said "yes" without a name)
 * counts as the same. Otherwise accent/case-insensitive, either name containing the other.
 * Code decides this, never the model (design §6).
 */
export function sameEmployer(reported: string | null, current: string | null | undefined): boolean {
  if (reported === null) return true;
  const r = employerKey(reported);
  if (r === "") return true;
  if (current === null || current === undefined) return false;
  const c = employerKey(current);
  if (c === "") return false;
  return r.includes(c) || c.includes(r);
}

// ---------------------------------------------------------------------------------------------
// Builder: accumulates effects on a copy of ctx
// ---------------------------------------------------------------------------------------------

/** Default purpose per template. Complete on purpose: a new TemplateId must pick one (tsc + test). */
export const PURPOSE: Readonly<Record<FsmTemplate, SendPurpose>> = {
  consent_ask: "consent_ask",
  consent_nudge: "consent_ask",
  consent_retry: "consent_ask",
  consent_yes: "reply",
  checkin_ask: "checkin",
  checkin_ask_open: "checkin",
  ask_job: "reply",
  nudge1: "checkin",
  nudge2: "checkin",
  nudge1_open: "checkin",
  nudge2_open: "checkin",
  ask_wage: "reply",
  ask_how: "reply",
  offer_menu: "reply",
  lost_job_ack: "reply",
  offer_pay_soon: "reply",
  offer_leads_soon: "reply",
  intro_requested: "reply",
  thanks_review: "reply",
  stop_confirm: "stop_confirm",
  start_confirm: "reply",
  help_info: "compliance", // R14
  non_text: "reply",
  crisis: "compliance", // R14
};

/** Purpose for a SEND. `from` is the state the event arrived in. */
function purposeFor(template: FsmTemplate, from: State): SendPurpose {
  const p = PURPOSE[template];
  // R13: during the consent ask nothing but consent_yes / stop_confirm / compliance is a reply.
  if (from === "ASK_CONSENT" && template !== "consent_yes" && p !== "stop_confirm" && p !== "compliance") return "consent_ask";
  return p;
}

class Step {
  readonly ctx: Ctx;
  readonly effects: Effect[] = [];
  nudgesSent: number;

  constructor(readonly input: TransitionInput) {
    this.ctx = { ...input.ctx };
    this.nudgesSent = input.nudgesSent;
  }

  /** SEND with key `${template}.${seq}`, then seq += 1. The runner prefixes the conversation. */
  send(template: FsmTemplate): this {
    // Cast: only `consent_retry` can be outside TemplateId, and only until its i18n text lands.
    this.effects.push({ type: "SEND", template: template as TemplateId, key: `${template}.${this.ctx.seq}`, purpose: purposeFor(template, this.input.state) });
    this.ctx.seq += 1;
    return this;
  }

  emit(...effects: Effect[]): this {
    this.effects.push(...effects);
    return this;
  }

  save(patch: CheckinPatch): this {
    return this.emit({ type: "SAVE_ANSWER", patch });
  }

  task(task: Extract<Effect, { type: "TASK" }>["task"], priority: "urgent" | "normal" | "low", note: string): this {
    return this.emit({ type: "TASK", task, priority, note });
  }

  to(state: State): TransitionResult {
    return { state, ctx: this.ctx, nudgesSent: this.nudgesSent, effects: this.effects };
  }

  stay(): TransitionResult {
    return this.to(this.input.state);
  }
}

/** Unchanged state, no effects. Still a fresh object: callers may not alias the input. */
function unchanged(input: TransitionInput): TransitionResult {
  return { state: input.state, ctx: { ...input.ctx }, nudgesSent: input.nudgesSent, effects: [] };
}

type Row = (s: Step, event: Event) => TransitionResult | null;

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

/** States where a person's text is acted on: everything but a finished conversation (IDLE included). */
const acceptsReplies = (s: State) => s !== "CLOSED" && s !== "OPTED_OUT";

/** Staff note with the milestone, e.g. "job unclear (g3m)". No milestone (inbound) -> bare note. */
const withM = (note: string, ctx: ConvCtx) => (ctx.milestone ? `${note} (${ctx.milestone})` : note);

/** Mark a patch as needing review. The first reason wins (most specific is passed first). */
function flag(patch: CheckinPatch, reason: ReviewReason): CheckinPatch {
  patch.needsReview = true;
  if (!patch.reviewReason) patch.reviewReason = reason;
  return patch;
}

const BAND_NOTE = `wage outside ${WAGE_REVIEW_BAND.min}-${WAGE_REVIEW_BAND.max}`;
const inBandCents = (cents: number) => cents >= WAGE_REVIEW_BAND.min * 100 && cents <= WAGE_REVIEW_BAND.max * 100;

/** A stated non-hourly basis ("$900 a week", salary, gig, unknown). Never converted to hourly. */
const isNonHourly = (x: ReplyExtraction) => x.pay_basis !== null && x.pay_basis !== "hour";
/** Does the reply say anything about pay or hours? */
const mentionsPay = (x: ReplyExtraction) => x.wage_per_hour !== null || x.hours_per_week !== null || isNonHourly(x);

interface Review {
  reason: ReviewReason;
  note: string;
}

/**
 * The one pay rule, used by ASK_EMPLOYED, ASK_JOB and ASK_WAGE.
 * - Non-hourly basis: save `payBasis` + `payAmountCents` (R2), review `pay not hourly`.
 * - Hourly (basis "hour", or none given next to an hourly number): in band -> `wageCents` +
 *   `payBasis: "hour"`; out of band -> nothing saved as the wage, review.
 * - Hours are saved whenever stated.
 * `hasPay` = the pay question is answered (possibly into review), so ASK_WAGE can be skipped.
 */
function payFromReply(x: ReplyExtraction): { patch: CheckinPatch; review: Review | null; hasPay: boolean } {
  const patch: CheckinPatch = {};
  let review: Review | null = null;
  let hasPay = false;
  if (isNonHourly(x)) {
    hasPay = true;
    patch.payBasis = x.pay_basis!;
    if (x.pay_amount !== null) patch.payAmountCents = Math.round(x.pay_amount * 100); // R2
    review = { reason: "pay_not_hourly", note: "pay not hourly" };
  } else if (x.wage_per_hour !== null) {
    hasPay = true;
    const cents = Math.round(x.wage_per_hour * 100);
    if (inBandCents(cents)) {
      patch.wageCents = cents;
      patch.payBasis = "hour";
    } else {
      review = { reason: "wage_out_of_band", note: BAND_NOTE };
    }
  }
  if (x.hours_per_week !== null) patch.hoursPerWeek = x.hours_per_week;
  if (review) flag(patch, review.reason);
  return { patch, review, hasPay };
}

/** Low-confidence answer: save nothing from it, flag the row, open a review task. */
function lowConfidence(s: Step): Step {
  return s.save(flag({}, "low_confidence")).task("review", "normal", withM("low confidence", s.ctx));
}

// ---------------------------------------------------------------------------------------------
// 1. Global keyword rows
// ---------------------------------------------------------------------------------------------

/** STOP keyword, or intent stop >= MIN_CONFIDENCE: opt out, one confirmation, close (answers kept). */
function optOut(s: Step): TransitionResult {
  s.emit({ type: "OPT_OUT" }).send("stop_confirm");
  return s.input.state === "CLOSED" ? s.stay() : s.emit({ type: "CLOSE", reason: "stop" }).to("CLOSED");
}

/** HELP keyword or intent help: always answered (carrier rule, R14). A text-first HELP closes. */
function help(s: Step): TransitionResult {
  s.send("help_info");
  return s.input.state === "IDLE" && s.input.kind === "inbound" ? s.emit({ type: "CLOSE", reason: "done" }).to("CLOSED") : s.stay();
}

/** Not our person: no reply. Channel off + person unreachable (engine), staff task. */
function wrongNumber(s: Step): TransitionResult {
  return s
    .emit({ type: "WRONG_NUMBER" })
    .task("wrong_number", "normal", "says wrong number")
    .emit({ type: "CLOSE", reason: "wrong_number" })
    .to("CLOSED");
}

const globalRow: Row = (s, event) => {
  const state = s.input.state;
  // STOP is never dropped (design §6 "ANY STATE"): IDLE = a text with no open conversation.
  if (event.type === "STOP" && state !== "OPTED_OUT") return optOut(s);
  // HELP is always answered (carrier rule, R14), even after STOP.
  if (event.type === "HELP") return help(s);
  if (event.type === "START" && state === "IDLE") {
    return s.emit({ type: "OPT_IN" }).send("start_confirm").emit({ type: "CLOSE", reason: "done" }).to("CLOSED");
  }
  if (!acceptsReplies(state)) return null;
  switch (event.type) {
    case "CRISIS": // static template with staff phone + 988; the bot is not watched 24/7 (§6a)
      return s.send("crisis").task("needs_help", "urgent", "crisis words").emit({ type: "CLOSE", reason: "review" }).to("CLOSED");
    case "WRONG_NUMBER":
      return wrongNumber(s);
    case "NON_TEXT": // photo / voice memo / tapback: ask once, then hand to staff
      if ((s.ctx.nonText ?? 0) === 0) {
        s.ctx.nonText = 1;
        return s.send("non_text").stay();
      }
      return s.task("review", "normal", "sent media twice").stay();
    case "STAFF_TAKEOVER": // a human typed in the thread: close and stay quiet
      return s.emit({ type: "CLOSE", reason: "staff_takeover" }).to("CLOSED");
    default:
      return null;
  }
};

// ---------------------------------------------------------------------------------------------
// 2. REPLY intent rows
// ---------------------------------------------------------------------------------------------

/**
 * REPLY with intent stop / wrong_number / help, in any open state. Checked before every
 * `employed` and answer row (R21), so "stop texting me, I'm at Tartine" saves nothing.
 */
function intentRow(s: Step, x: ReplyExtraction): TransitionResult | null {
  switch (x.intent) {
    case "stop": // "no more texts please" (no keyword): sure -> opt out; unsure -> pause + staff look
      if (x.confidence >= MIN_CONFIDENCE) return optOut(s);
      return s.emit({ type: "PAUSE" }).task("review", "normal", "may want to stop").emit({ type: "CLOSE", reason: "review" }).to("CLOSED");
    case "wrong_number":
      return wrongNumber(s);
    case "help":
      return help(s);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// 3. TIMEOUT rows (dueTimeout in timeouts.ts decides which one fires)
// ---------------------------------------------------------------------------------------------

function timeoutRow(s: Step, which: TimeoutKind): TransitionResult | null {
  const { state, kind } = s.input;
  if (which === "midFlowSilence") {
    // Partial answers were saved as they came in; closing keeps them.
    const midFlow = MID_FLOW_STATES.has(state) || (state === "IDLE" && kind === "inbound");
    return midFlow ? s.emit({ type: "CLOSE", reason: "timeout" }).to("CLOSED") : null;
  }
  if (state === "ASK_EMPLOYED" && kind === "checkin") {
    const open = !s.ctx.employerName; // employer unknown: the open nudges, like checkin_ask_open
    if (which === "nudge1" && s.nudgesSent < 1) {
      s.nudgesSent = 1;
      return s.send(open ? "nudge1_open" : "nudge1").stay();
    }
    if (which === "nudge2" && s.nudgesSent < 2) {
      s.nudgesSent = 2;
      return s.send(open ? "nudge2_open" : "nudge2").stay();
    }
    if (which === "noResponse") {
      s.emit({ type: "CHECKIN_STATUS", status: "no_response" });
      if (s.ctx.milestone === "g3m") s.task("review", "normal", "no reply to g3m");
      return s.emit({ type: "CLOSE", reason: "timeout" }).to("CLOSED");
    }
    return null;
  }
  if (state === "ASK_CONSENT" && consentKind(kind)) {
    const replied = (s.ctx.consentRetries ?? 0) > 0;
    if (which === "consentNudge" && s.nudgesSent < 1) {
      s.nudgesSent = 1;
      // They already replied and got consent_retry: that was the second ask; no nudge on top.
      return replied ? s.stay() : s.send("consent_nudge").stay();
    }
    if (which === "consentGiveUp") {
      // They replied (unclear) and then went quiet: not a "no". Staff follow up; nothing recorded.
      if (replied) return s.task("review", "normal", "consent reply unclear").emit({ type: "CLOSE", reason: "review" }).to("CLOSED");
      // Silence is never consent: record "no" so nobody asks again. No text.
      return s
        .emit({ type: "CONSENT", granted: false, source: "no_reply", wording: CONSENT_WORDING })
        .emit({ type: "CLOSE", reason: "timeout" })
        .to("CLOSED");
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// 4. Per-state rows
// ---------------------------------------------------------------------------------------------

const idle: Row = (s, event) => {
  const { kind } = s.input;
  if (kind === "consent" && event.type === "BEGIN_CONSENT") {
    s.ctx.firstAskAt = s.input.now;
    return s.send("consent_ask").to("ASK_CONSENT");
  }
  if (kind === "checkin" && event.type === "MILESTONE_DUE") {
    s.ctx.milestone = event.milestone;
    s.ctx.firstAskAt = s.input.now;
    return s
      .send(s.ctx.employerName ? "checkin_ask" : "checkin_ask_open")
      .emit({ type: "CHECKIN_STATUS", status: "sent" })
      .to("ASK_EMPLOYED");
  }
  if (kind === "inbound") return inboundIdle(s, event);
  return null;
};

/** Person-originated events that get the menu when a grad texts first (§6a "Never ignore"). */
const INBOUND_MENU_EVENTS: readonly Event["type"][] = ["REPLY", "YES", "NO", "FREE_TEXT", "WAGE"];

/**
 * Grad texts first ("perdí mi trabajo"): act (task) or send the menu. Never a SAVE_ANSWER or
 * CHECKIN_STATUS: there is no check-in row behind an inbound conversation.
 */
function inboundIdle(s: Step, event: Event): TransitionResult | null {
  // C2: no texts consent on file -> staff tasks still open, but the only text is the consent ask
  // (purpose consent_ask) and the conversation waits in ASK_CONSENT. A reply-purpose text would
  // be blocked by the gate and leave them with no answer.
  const noConsent = s.input.textsConsent === null;
  const askConsent = () => {
    s.ctx.firstAskAt = s.input.now;
    return s.send("consent_ask").to("ASK_CONSENT");
  };
  if (event.type === "REPLY" && event.extraction.employed === "no" && event.extraction.confidence >= MIN_CONFIDENCE) {
    s.task("lost_job", "urgent", "texted: lost job");
    return noConsent ? askConsent() : s.send("lost_job_ack").to("OFFER");
  }
  if (event.type === "CHOICE" || (event.type === "REPLY" && event.extraction.intent === "wants_intro")) {
    return noConsent ? askConsent() : offer(s, event);
  }
  if (event.type === "UNPARSED") {
    if (noConsent) return s.task("review", "normal", "inbound text unclear") && askConsent();
    return s.send("thanks_review").task("review", "normal", "inbound text unclear").emit({ type: "CLOSE", reason: "review" }).to("CLOSED");
  }
  if (INBOUND_MENU_EVENTS.includes(event.type)) return noConsent ? askConsent() : s.send("offer_menu").to("OFFER");
  return null;
}

/** Person events in ASK_CONSENT that are not a clear YES / NO (W3 review T7-I1). */
const CONSENT_UNCLEAR_EVENTS: readonly Event["type"][] = ["UNPARSED", "REPLY", "FREE_TEXT", "WAGE", "CHOICE"];

/** Consent asks run in a consent conversation, or in an inbound one when they texted first (C2). */
const consentKind = (kind: ConversationKind) => kind === "consent" || kind === "inbound";

const askConsent: Row = (s, event) => {
  if (!consentKind(s.input.kind)) return null;
  if (event.type === "YES") {
    return s
      .emit({ type: "CONSENT", granted: true, source: "text_reply", wording: CONSENT_WORDING })
      .send("consent_yes")
      .emit({ type: "CLOSE", reason: "done" })
      .to("CLOSED");
  }
  if (event.type === "NO") {
    return s.emit({ type: "OPT_OUT" }).send("stop_confirm").emit({ type: "CLOSE", reason: "declined" }).to("CLOSED");
  }
  // Anything but YES / NO (UNPARSED, any REPLY — "sure, sounds good" at 0.9 included — free text,
  // a number, a menu digit): the LLM never grants consent (ruling I1). Explicit affirmatives come
  // from the fast path as YES. First unclear reply: one consent_retry (asks SÍ / NO), stay.
  // Second: thanks + staff review + close. All texts here go out as consent_ask (R13).
  // stop / help / wrong_number REPLYs were already taken by intentRow.
  if (CONSENT_UNCLEAR_EVENTS.includes(event.type)) {
    if ((s.ctx.consentRetries ?? 0) === 0) {
      s.ctx.consentRetries = 1;
      return s.send("consent_retry").stay();
    }
    return s.send("thanks_review").task("review", "normal", "consent reply unclear").emit({ type: "CLOSE", reason: "review" }).to("CLOSED");
  }
  return null;
};

/** "No, not working": urgent lost_job task, ack with the menu, OFFER. */
function notWorking(s: Step, confidence: number): TransitionResult {
  return s
    .save({ employed: "no", confidence })
    .emit({ type: "CHECKIN_STATUS", status: "answered" })
    .task("lost_job", "urgent", withM("said not working", s.ctx))
    .send("lost_job_ack")
    .to("OFFER");
}

/** Employed yes from a parsed reply: save what they said, then ask what is still missing. */
function employedReply(s: Step, x: ReplyExtraction): TransitionResult {
  const current = s.ctx.employerName ?? null;
  const pay = payFromReply(x);
  const patch: CheckinPatch = { employed: "yes", confidence: x.confidence, employerText: x.employer, jobTitle: x.job_title, ...pay.patch };
  let same: boolean | null = null;
  if (current !== null) {
    same = sameEmployer(x.employer, current);
    patch.sameEmployer = same ? 1 : 0;
  }

  s.save(patch);
  if (same === false && x.employer !== null) s.emit({ type: "NEW_JOB", employerText: x.employer });
  s.emit({ type: "CHECKIN_STATUS", status: "answered" });
  if (pay.review) s.task("review", "normal", pay.review.note);

  if (current === null && x.employer === null) return s.send("ask_job").to("ASK_JOB");
  return pay.hasPay ? s.send("ask_how").to("ASK_HOW") : s.send("ask_wage").to("ASK_WAGE");
}

/**
 * Low confidence, "employed" unclear, or LLM down while asking "still working?": thank them,
 * hand the reply to staff, close. Nothing is saved from it — never a guess (§6).
 */
function unclearCheckin(s: Step, reason: ReviewReason): TransitionResult {
  // I3: status review always comes with needsReview + a reason, so the staff row shows the flag.
  return s
    .save(flag({}, reason))
    .send("thanks_review")
    .task("review", "normal", withM("reply unclear", s.ctx))
    .emit({ type: "CHECKIN_STATUS", status: "review" })
    .emit({ type: "CLOSE", reason: "review" })
    .to("CLOSED");
}

const askEmployed: Row = (s, event) => {
  if (s.input.kind !== "checkin") return null;
  switch (event.type) {
    case "YES":
      if (s.ctx.employerName) {
        return s
          .save({ employed: "yes", sameEmployer: 1, confidence: 1 })
          .emit({ type: "CHECKIN_STATUS", status: "answered" })
          .send("ask_wage")
          .to("ASK_WAGE");
      }
      return s.save({ employed: "yes", confidence: 1 }).emit({ type: "CHECKIN_STATUS", status: "answered" }).send("ask_job").to("ASK_JOB");
    case "NO":
      return notWorking(s, 1);
    case "REPLY": {
      const x = event.extraction;
      if (x.confidence < MIN_CONFIDENCE) return unclearCheckin(s, "low_confidence");
      if (x.employed === "yes") return employedReply(s, x);
      if (x.employed === "no") return notWorking(s, x.confidence);
      return unclearCheckin(s, "unparsed");
    }
    case "UNPARSED":
      return unclearCheckin(s, "unparsed");
    default:
      return null;
  }
};

const askJob: Row = (s, event) => {
  if (s.input.kind !== "checkin") return null;
  if (event.type === "REPLY") {
    const x = event.extraction;
    if (x.confidence < MIN_CONFIDENCE) return lowConfidence(s).send("ask_wage").to("ASK_WAGE");
    const pay = payFromReply(x);
    const patch: CheckinPatch = { employerText: x.employer, jobTitle: x.job_title, ...pay.patch };
    const reviews: Review[] = pay.review ? [pay.review] : [];
    if (x.employer === null && x.job_title === null) reviews.push({ reason: "unparsed", note: withM("job unclear", s.ctx) });
    for (const r of reviews) flag(patch, r.reason);
    s.save(patch);
    for (const r of reviews) s.task("review", "normal", r.note);
    return pay.hasPay ? s.send("ask_how").to("ASK_HOW") : s.send("ask_wage").to("ASK_WAGE");
  }
  if (event.type === "FREE_TEXT" || event.type === "UNPARSED") {
    return s.save(flag({}, "unparsed")).task("review", "normal", withM("job unclear", s.ctx)).send("ask_wage").to("ASK_WAGE");
  }
  return null;
};

const askWage: Row = (s, event) => {
  if (s.input.kind !== "checkin") return null;
  if (event.type === "WAGE") {
    if (inBandCents(event.cents)) s.save({ wageCents: event.cents, payBasis: "hour" });
    else s.save(flag({}, "wage_out_of_band")).task("review", "normal", BAND_NOTE);
    return s.send("ask_how").to("ASK_HOW");
  }
  // No pay in the reply, or LLM down: flag the row, staff follow up, keep going (like "job unclear").
  const wageUnclear = () => s.save(flag({}, "unparsed")).task("review", "normal", "wage unclear").send("ask_how").to("ASK_HOW");
  if (event.type === "UNPARSED") return wageUnclear();
  if (event.type === "REPLY") {
    const x = event.extraction;
    if (!mentionsPay(x)) return wageUnclear();
    if (x.confidence < MIN_CONFIDENCE) return lowConfidence(s).send("ask_how").to("ASK_HOW");
    const pay = payFromReply(x);
    if (Object.keys(pay.patch).length > 0) s.save(pay.patch);
    if (pay.review) s.task("review", "normal", pay.review.note);
    return s.send("ask_how").to("ASK_HOW");
  }
  return null;
};

const askHow: Row = (s, event) => {
  if (s.input.kind !== "checkin") return null;
  if (event.type === "FREE_TEXT") return s.send("offer_menu").to("OFFER");
  if (event.type === "REPLY") {
    const x = event.extraction;
    s.save({ needsHelp: x.needs_help });
    if (x.needs_help) s.task("needs_help", "normal", "asked for help");
    return s.send("offer_menu").to("OFFER");
  }
  return null;
};

/** Person-originated events that end the OFFER quietly when they are not a menu choice. NON_TEXT: global row. */
const OFFER_REPLY_EVENTS: readonly Event["type"][] = ["REPLY", "YES", "NO", "WAGE", "FREE_TEXT", "UNPARSED"];

function offer(s: Step, event: Event): TransitionResult | null {
  const close = () => s.emit({ type: "CLOSE", reason: "done" }).to("CLOSED");
  if (event.type === "CHOICE" && event.option === 1) return s.send("offer_pay_soon") && close();
  if (event.type === "CHOICE" && event.option === 2) return s.send("offer_leads_soon") && close();
  if ((event.type === "CHOICE" && event.option === 3) || (event.type === "REPLY" && event.extraction.intent === "wants_intro")) {
    return s.emit({ type: "CREATE_INTRO" }).send("intro_requested") && close();
  }
  // Never ignore (§6a): an unreadable reply still reaches staff. Help requests: `withStaffSignals`.
  if (event.type === "UNPARSED") s.task("review", "low", "reply after menu unclear");
  if (OFFER_REPLY_EVENTS.includes(event.type)) return close();
  return null;
}

const ROWS: Partial<Record<State, Row>> = {
  IDLE: idle,
  ASK_CONSENT: askConsent,
  ASK_EMPLOYED: askEmployed,
  ASK_JOB: askJob,
  ASK_WAGE: askWage,
  ASK_HOW: askHow,
  OFFER: offer,
};

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// 5. Staff signals (any state)
// ---------------------------------------------------------------------------------------------

/**
 * A REPLY that asks for help, or says they are not working, always opens the staff task —
 * whatever the state, even when no row handled the reply (§6a "Never ignore"). Skipped when
 * the row already opened that task type. The task goes before the first SEND / CLOSE.
 * Not in ASK_CONSENT for "not working": "no" there answers the consent question.
 * Never for intent wrong_number.
 */
function withStaffSignals(input: TransitionInput, event: Event, r: TransitionResult): TransitionResult {
  if (event.type !== "REPLY" || !acceptsReplies(input.state)) return r;
  const x = event.extraction;
  if (x.intent === "wrong_number") return r; // not our person: their "no" / "help" is not a signal
  const has = (t: string) => r.effects.some((e) => e.type === "TASK" && e.task === t);
  const extra: Effect[] = [];
  if (x.needs_help && !has("needs_help")) extra.push({ type: "TASK", task: "needs_help", priority: "normal", note: "asked for help" });
  if (x.employed === "no" && x.confidence >= MIN_CONFIDENCE && input.state !== "ASK_CONSENT" && !has("lost_job")) {
    extra.push({ type: "TASK", task: "lost_job", priority: "urgent", note: withM("said not working", input.ctx) });
  }
  if (extra.length === 0) return r;
  const at = r.effects.findIndex((e) => e.type === "SEND" || e.type === "CLOSE");
  const effects = at === -1 ? [...r.effects, ...extra] : [...r.effects.slice(0, at), ...extra, ...r.effects.slice(at)];
  return { ...r, effects };
}

/**
 * C2: an open inbound conversation always has a clock. If no text ever goes out (the gate blocked
 * it: paused, declined, DNC), `lastOutAt` stays null; `dueTimeout` then counts mid-flow silence
 * from `firstAskAt`, so the conversation still closes and never blocks check-ins for good.
 */
function withClock(input: TransitionInput, r: TransitionResult): TransitionResult {
  if (input.kind !== "inbound" || !acceptsReplies(r.state) || r.ctx.firstAskAt) return r;
  if (r.state === "IDLE" && r.effects.length === 0) return r; // nothing happened: the engine closes it
  return { ...r, ctx: { ...r.ctx, firstAskAt: input.now } };
}

export function transition(input: TransitionInput, event: Event): TransitionResult {
  const g = globalRow(new Step(input), event);
  if (g) return withClock(input, g);
  let r: TransitionResult | null = null;
  if (event.type === "REPLY" && acceptsReplies(input.state)) r = intentRow(new Step(input), event.extraction);
  if (event.type === "TIMEOUT") r = timeoutRow(new Step(input), event.which) ?? unchanged(input);
  if (!r) {
    const row = ROWS[input.state];
    r = (row && row(new Step(input), event)) ?? unchanged(input);
  }
  return withClock(input, withStaffSignals(input, event, r));
}
