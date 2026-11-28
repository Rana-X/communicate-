/**
 * Pure transition: (kind, state, ctx, event) -> { state, ctx, effects }. See docs/design.md §6.
 *
 * No I/O, no clock reads (time comes in as `now`), no randomness. The input is never mutated.
 * An unknown (state, event) pair returns the state unchanged with no effects; it never throws.
 *
 * Dispatch order:
 *   1. global keywords: STOP (any state but OPTED_OUT), HELP (any state), START (IDLE).
 *      IDLE counts: the runner routes an inbound text with no open conversation through IDLE.
 *   2. REPLY intent rows (stop / wrong_number / help) — Task 7 fills `intentRow`
 *   3. per-state rows (`ROWS[state]`)
 *   4. staff signals: a REPLY asking for help or saying "lost my job" always opens the task,
 *      in any state, unless the row already did (`withStaffSignals`).
 * Task 7 adds edge cases by extending `intentRow`, `globalRow`, or a state's row function.
 */
import type { ConversationKind, ReviewReason } from "../db/types.js";
import { CONSENT_WORDING, type TemplateId } from "../i18n/index.js";
import { MIN_CONFIDENCE, WAGE_REVIEW_BAND, type ReplyExtraction } from "../nlu/schemas.js";
import type { CheckinPatch, ConvCtx, Effect, Event, SendPurpose, State } from "./states.js";

export interface TransitionInput {
  kind: ConversationKind;
  state: State;
  ctx: ConvCtx;
  nudgesSent: number;
  now: string;
}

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

const PURPOSE: Partial<Record<TemplateId, SendPurpose>> = {
  consent_ask: "consent_ask",
  consent_nudge: "consent_ask",
  checkin_ask: "checkin",
  checkin_ask_open: "checkin",
  nudge1: "checkin",
  nudge2: "checkin",
  stop_confirm: "stop_confirm",
  help_info: "compliance", // R14
  crisis: "compliance", // R14
};

/** Purpose for a SEND. `from` is the state the event arrived in. */
function purposeFor(template: TemplateId, from: State): SendPurpose {
  const p = PURPOSE[template] ?? "reply";
  // R13: during the consent ask nothing but consent_yes / stop_confirm / compliance is a reply.
  if (from === "ASK_CONSENT" && template !== "consent_yes" && p !== "stop_confirm" && p !== "compliance") return "consent_ask";
  return p;
}

class Step {
  readonly ctx: ConvCtx;
  readonly effects: Effect[] = [];
  nudgesSent: number;

  constructor(readonly input: TransitionInput) {
    this.ctx = { ...input.ctx };
    this.nudgesSent = input.nudgesSent;
  }

  /** SEND with key `${template}.${seq}`, then seq += 1. The runner prefixes the conversation. */
  send(template: TemplateId): this {
    this.effects.push({ type: "SEND", template, key: `${template}.${this.ctx.seq}`, purpose: purposeFor(template, this.input.state) });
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

/** Intents Task 7 handles before any `employed` / answer row (R21). */
const PREEMPT_INTENTS: readonly ReplyExtraction["intent"][] = ["stop", "wrong_number", "help"];

// ---------------------------------------------------------------------------------------------
// 1. Global keyword rows
// ---------------------------------------------------------------------------------------------

const globalRow: Row = (s, event) => {
  const state = s.input.state;
  // STOP is never dropped (design §6 "ANY STATE"): IDLE = a text with no open conversation.
  if (event.type === "STOP" && state !== "OPTED_OUT") {
    s.emit({ type: "OPT_OUT" }).send("stop_confirm");
    return state === "CLOSED" ? s.stay() : s.emit({ type: "CLOSE", reason: "stop" }).to("CLOSED");
  }
  // HELP is always answered (carrier rule, R14), even after STOP.
  if (event.type === "HELP") {
    s.send("help_info");
    return state === "IDLE" && s.input.kind === "inbound" ? s.emit({ type: "CLOSE", reason: "done" }).to("CLOSED") : s.stay();
  }
  if (event.type === "START" && state === "IDLE") {
    return s.emit({ type: "OPT_IN" }).send("start_confirm").emit({ type: "CLOSE", reason: "done" }).to("CLOSED");
  }
  return null;
};

// ---------------------------------------------------------------------------------------------
// 2. REPLY intent rows (Task 7)
// ---------------------------------------------------------------------------------------------

/**
 * REPLY with intent stop / wrong_number / help, in any open state. Checked before every
 * `employed` and answer row. Task 7 implements these; until then they are a no-op (stay put).
 */
function intentRow(s: Step, x: ReplyExtraction): TransitionResult | null {
  if (!PREEMPT_INTENTS.includes(x.intent)) return null;
  return s.stay(); // TODO(Task 7): stop >= MIN_CONFIDENCE -> opt out; lower -> pause + review; wrong_number; help.
}

// ---------------------------------------------------------------------------------------------
// 3. Per-state rows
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
  return null;
};

const askConsent: Row = (s, event) => {
  if (s.input.kind !== "consent") return null;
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
      if (x.confidence < MIN_CONFIDENCE) return null; // TODO(Task 7): review row
      if (x.employed === "yes") return employedReply(s, x);
      if (x.employed === "no") return notWorking(s, x.confidence);
      return null; // TODO(Task 7): unclear -> review row
    }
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
  if (event.type === "REPLY") {
    const x = event.extraction;
    if (!mentionsPay(x)) return null; // TODO(Task 7): "REPLY without wage" row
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

/** Person-originated events that end the OFFER quietly when they are not a menu choice. */
const OFFER_REPLY_EVENTS: readonly Event["type"][] = ["REPLY", "YES", "NO", "WAGE", "FREE_TEXT", "UNPARSED", "NON_TEXT"];

const offer: Row = (s, event) => {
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
};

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
// 4. Staff signals (any state)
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

export function transition(input: TransitionInput, event: Event): TransitionResult {
  const g = globalRow(new Step(input), event);
  if (g) return g;
  let r: TransitionResult | null = null;
  if (event.type === "REPLY" && acceptsReplies(input.state)) r = intentRow(new Step(input), event.extraction);
  if (!r) {
    const row = ROWS[input.state];
    r = (row && row(new Step(input), event)) ?? unchanged(input);
  }
  return withStaffSignals(input, event, r);
}
