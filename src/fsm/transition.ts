/**
 * Pure transition: (kind, state, ctx, event) -> { state, ctx, effects }. See docs/design.md §6.
 *
 * No I/O, no clock reads (time comes in as `now`), no randomness. The input is never mutated.
 * An unknown (state, event) pair returns the state unchanged with no effects; it never throws.
 *
 * Dispatch order:
 *   1. global keywords (STOP / HELP in open states, START in IDLE)
 *   2. REPLY intent rows (stop / wrong_number / help) — Task 7 fills `intentRow`
 *   3. per-state rows (`ROWS[state]`)
 * Task 7 adds edge cases by extending `intentRow`, `globalRow`, or a state's row function.
 */
import type { ConversationKind } from "../db/types.js";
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
    .replace(/[̀-ͯ]/g, "")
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

const OPEN_EXCLUDED: readonly State[] = ["IDLE", "CLOSED", "OPTED_OUT"];
const isOpen = (s: State) => !OPEN_EXCLUDED.includes(s);

const milestoneOf = (ctx: ConvCtx) => ctx.milestone ?? "?";

const BAND_NOTE = `wage outside ${WAGE_REVIEW_BAND.min}-${WAGE_REVIEW_BAND.max}`;
const inBandCents = (cents: number) => cents >= WAGE_REVIEW_BAND.min * 100 && cents <= WAGE_REVIEW_BAND.max * 100;

/** Stated as hourly: basis "hour", or no basis given alongside an hourly number. */
const isHourly = (x: ReplyExtraction) => x.pay_basis === "hour" || x.pay_basis === null;
/** A stated non-hourly basis ("$900 a week", salary, gig, unknown). Never converted to hourly. */
const isNonHourly = (x: ReplyExtraction) => x.pay_basis !== null && x.pay_basis !== "hour";

/** Hourly wage in cents, only when hourly and inside WAGE_REVIEW_BAND; else null. */
function acceptedWageCents(x: ReplyExtraction): number | null {
  if (x.wage_per_hour === null || !isHourly(x)) return null;
  const cents = Math.round(x.wage_per_hour * 100);
  return inBandCents(cents) ? cents : null;
}

/** Intents Task 7 handles before any `employed` / answer row (R21). */
const PREEMPT_INTENTS: readonly ReplyExtraction["intent"][] = ["stop", "wrong_number", "help"];

// ---------------------------------------------------------------------------------------------
// 1. Global keyword rows
// ---------------------------------------------------------------------------------------------

const globalRow: Row = (s, event) => {
  const state = s.input.state;
  if (event.type === "STOP" && isOpen(state)) {
    return s.emit({ type: "OPT_OUT" }).send("stop_confirm").emit({ type: "CLOSE", reason: "stop" }).to("CLOSED");
  }
  if (event.type === "HELP" && isOpen(state)) return s.send("help_info").stay();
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
    .task("lost_job", "urgent", `said not working (${milestoneOf(s.ctx)})`)
    .send("lost_job_ack")
    .to("OFFER");
}

/** Employed yes from a parsed reply: save what they said, then ask what is still missing. */
function employedReply(s: Step, x: ReplyExtraction): TransitionResult {
  const current = s.ctx.employerName ?? null;
  const patch: CheckinPatch = { employed: "yes", confidence: x.confidence, employerText: x.employer, jobTitle: x.job_title };
  if (x.hours_per_week !== null) patch.hoursPerWeek = x.hours_per_week;
  if (x.pay_basis !== null) patch.payBasis = x.pay_basis;
  let same: boolean | null = null;
  if (current !== null) {
    same = sameEmployer(x.employer, current);
    patch.sameEmployer = same ? 1 : 0;
  }
  const wage = acceptedWageCents(x);
  if (wage !== null && x.pay_basis === "hour") patch.wageCents = wage;

  s.save(patch);
  if (same === false && x.employer !== null) s.emit({ type: "NEW_JOB", employerText: x.employer });
  s.emit({ type: "CHECKIN_STATUS", status: "answered" });

  if (current === null && x.employer === null) return s.send("ask_job").to("ASK_JOB");
  if (patch.wageCents !== undefined) return s.send("ask_how").to("ASK_HOW");
  return s.send("ask_wage").to("ASK_WAGE");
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
    const patch: CheckinPatch = { employerText: x.employer, jobTitle: x.job_title };
    const wage = acceptedWageCents(x);
    if (wage !== null) patch.wageCents = wage;
    if (x.hours_per_week !== null) patch.hoursPerWeek = x.hours_per_week;
    s.save(patch);
    return wage !== null ? s.send("ask_how").to("ASK_HOW") : s.send("ask_wage").to("ASK_WAGE");
  }
  if (event.type === "FREE_TEXT" || event.type === "UNPARSED") {
    return s.task("review", "normal", `job unclear (${milestoneOf(s.ctx)})`).send("ask_wage").to("ASK_WAGE");
  }
  return null;
};

const askWage: Row = (s, event) => {
  if (s.input.kind !== "checkin") return null;
  if (event.type === "WAGE") {
    if (inBandCents(event.cents)) s.save({ wageCents: event.cents });
    else s.task("review", "normal", BAND_NOTE);
    return s.send("ask_how").to("ASK_HOW");
  }
  if (event.type === "REPLY") {
    const x = event.extraction;
    if (x.wage_per_hour === null && x.hours_per_week === null && !isNonHourly(x)) return null; // nothing about pay
    const patch: CheckinPatch = {};
    let note: string | null = null;
    if (isNonHourly(x)) {
      patch.payBasis = x.pay_basis!;
      if (x.pay_amount !== null) patch.payAmountCents = Math.round(x.pay_amount * 100); // R2
      note = "pay not hourly";
    } else if (x.wage_per_hour !== null) {
      const wage = acceptedWageCents(x);
      if (wage !== null) patch.wageCents = wage;
      else note = BAND_NOTE;
    }
    if (x.hours_per_week !== null) patch.hoursPerWeek = x.hours_per_week;
    if (Object.keys(patch).length > 0) s.save(patch);
    if (note !== null) s.task("review", "normal", note);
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
  if (event.type === "CHOICE") {
    if (event.option === 1) return s.send("offer_pay_soon").emit({ type: "CLOSE", reason: "done" }).to("CLOSED");
    if (event.option === 2) return s.send("offer_leads_soon").emit({ type: "CLOSE", reason: "done" }).to("CLOSED");
  }
  if ((event.type === "CHOICE" && event.option === 3) || (event.type === "REPLY" && event.extraction.intent === "wants_intro")) {
    return s.emit({ type: "CREATE_INTRO" }).send("intro_requested").emit({ type: "CLOSE", reason: "done" }).to("CLOSED");
  }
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

export function transition(input: TransitionInput, event: Event): TransitionResult {
  const g = globalRow(new Step(input), event);
  if (g) return g;
  if (event.type === "REPLY" && isOpen(input.state)) {
    const i = intentRow(new Step(input), event.extraction);
    if (i) return i;
  }
  const row = ROWS[input.state];
  return (row && row(new Step(input), event)) ?? unchanged(input);
}
