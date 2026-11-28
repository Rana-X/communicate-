/**
 * Context card: everything code needs to know about one person, built on demand.
 * Spec: docs/data-layer.md §7. Read by CODE (scheduler, FSM, templates). Not stored, so never
 * stale; the slice a conversation used is saved in `conversations.ctx_json` for audit.
 *
 * Excluded, always: last name, phone, email, date of birth, address / zip, gender, pronouns,
 * ethnicity, barriers, housing, baseline income, household, case notes, infractions, referral
 * partner, case_mgr_org, raw message text, any Notes field, Airtable ids, anyone else's data.
 *
 * The engine uses it for the employer-known / employer-unknown ask.
 *
 * Every query below names its columns: no SELECT * on people / contact_channels / checkins, so
 * phone numbers, case_mgr_org, Airtable ids and message bodies are never even read.
 */
import type { DatabaseSync } from "node:sqlite";
import type { CheckinMilestone } from "../fsm/states.js";
import { localDate } from "../scheduler/quietHours.js";
import { addMonths } from "../util/clock.js";
import type { PayBasis } from "./normalize.js";

type Granted = "granted" | "none";

export interface ContextCard {
  person: {
    first_name: string;
    lang: "en" | "es";
    tz: string;
    status: "active" | "paused" | "opted_out" | "unreachable" | "do_not_contact" | "erased";
  };
  program: {
    cohort: string | null;
    graduated_on: string | null;
    months_since_grad: number | null;
  };
  consent: {
    texts: { state: "granted" | "none" | "revoked"; at: string | null };
    intro: Granted;
    wage_stats: Granted;
    employer_contact: Granted;
    /** From the follow-up form's "stay connected" answer. Never consent to check-ins. */
    outreach_ok: "yes" | "no" | "unknown";
    do_not_contact: boolean;
  };
  /** Last known job, from the latest answered check-in (staff corrections win). */
  job: {
    employed: "yes" | "no" | "unknown";
    employer: string | null;
    employer_is_partner: boolean;
    title: string | null;
    wage_cents: number | null;
    pay_basis: PayBasis | null;
    hours_per_week: number | null;
    ft_pt: "ft" | "pt" | "not_working" | null;
    as_of: string | null;
    source: "text" | "staff" | "legacy" | null;
    confidence: number | null;
  };
  last_checkin: {
    milestone: CheckinMilestone;
    status: string;
    answered_on: string | null;
    needs_help: boolean;
  } | null;
  next_checkin: { milestone: CheckinMilestone; due_on: string } | null;
  open: {
    conversation: { kind: string; state: string } | null;
    tasks: string[];
    intro: string | null;
    gift_card_pending: boolean;
  };
  contact: {
    channel_kind: "imessage" | "sms" | null;
    reachable: boolean;
    fail_count: number;
  };
}

/** Whole calendar months from `from` to `to` (both 'YYYY-MM-DD'), month ends clamped. Never negative. */
function wholeMonths(from: string, to: string): number {
  let n = 0;
  while (addMonths(from, n + 1) <= to) n += 1;
  return n;
}

interface PersonCols {
  first_name: string;
  lang: "en" | "es";
  tz: string;
  status: ContextCard["person"]["status"];
  cohort_id: number | null;
  graduated_on: string | null;
}

interface CheckinCols {
  milestone: CheckinMilestone;
  status: string;
  employed: "yes" | "no" | "unclear" | null;
  staff_employed: "yes" | "no" | null;
  employer_id: number | null;
  employer_text: string | null;
  job_title: string | null;
  wage_cents: number | null;
  staff_wage_cents: number | null;
  pay_basis: PayBasis | null;
  hours_per_week: number | null;
  ft_pt: "ft" | "pt" | "not_working" | null;
  confidence: number | null;
  needs_help: number | null;
  source: "text" | "staff" | "employer" | "legacy";
  answered_at: string | null;
}

const CHECKIN_COLS =
  "milestone, status, employed, staff_employed, employer_id, employer_text, job_title, wage_cents, staff_wage_cents, " +
  "pay_basis, hours_per_week, ft_pt, confidence, needs_help, source, answered_at";

type Row = Record<string, unknown> | undefined;

/** Build the card for one person at `now`. Pure read; no writes. */
export function buildContextCard(db: DatabaseSync, personId: number, now: Date): ContextCard {
  const p = db
    .prepare("SELECT first_name, lang, tz, status, cohort_id, graduated_on FROM people WHERE id = ?")
    .get(personId) as unknown as PersonCols | undefined;
  if (!p) throw new Error(`buildContextCard: no person ${personId}`);
  const today = localDate(now, p.tz);

  const cohort =
    p.cohort_id === null
      ? null
      : ((db.prepare("SELECT name FROM cohorts WHERE id = ?").get(p.cohort_id) as Row)?.name as string | undefined) ?? null;

  return {
    person: { first_name: p.first_name, lang: p.lang, tz: p.tz, status: p.status },
    program: {
      cohort,
      graduated_on: p.graduated_on,
      months_since_grad: p.graduated_on === null ? null : wholeMonths(p.graduated_on, today),
    },
    consent: consentPart(db, personId, p.status),
    job: jobPart(db, personId),
    last_checkin: lastCheckin(db, personId),
    next_checkin: nextCheckin(db, personId),
    open: openPart(db, personId),
    contact: contactPart(db, personId, p.status),
  };
}

/** Latest consent row of a type. `texts` ignores airtable_dnc audit rows, like canSend. */
function latestConsent(db: DatabaseSync, personId: number, type: string): { granted: number; at: string } | undefined {
  return db
    .prepare(
      `SELECT granted, at FROM consent_events
       WHERE person_id = ? AND type = ? AND NOT (type = 'texts' AND source = 'airtable_dnc')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(personId, type) as unknown as { granted: number; at: string } | undefined;
}

function consentPart(db: DatabaseSync, personId: number, status: PersonCols["status"]): ContextCard["consent"] {
  const texts = latestConsent(db, personId, "texts");
  const granted = (type: string): Granted => (latestConsent(db, personId, type)?.granted === 1 ? "granted" : "none");
  // Follow-up form: "stay connected" yes = outreach row, no = texts-declined row (data-layer §8).
  const form = db
    .prepare(
      `SELECT type, granted FROM consent_events
       WHERE person_id = ? AND source = 'followup_form' AND type IN ('outreach', 'texts')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(personId) as unknown as { type: string; granted: number } | undefined;
  const outreach_ok = !form ? "unknown" : form.type === "outreach" && form.granted === 1 ? "yes" : form.granted === 0 ? "no" : "unknown";
  return {
    texts: texts ? { state: texts.granted === 1 ? "granted" : "revoked", at: texts.at } : { state: "none", at: null },
    intro: granted("intro"),
    wage_stats: granted("wage_stats"),
    employer_contact: granted("employer_contact"),
    outreach_ok,
    do_not_contact: status === "do_not_contact",
  };
}

const EMPTY_JOB: ContextCard["job"] = {
  employed: "unknown",
  employer: null,
  employer_is_partner: false,
  title: null,
  wage_cents: null,
  pay_basis: null,
  hours_per_week: null,
  ft_pt: null,
  as_of: null,
  source: null,
  confidence: null,
};

/** Last known job from the latest answered check-in. Staff corrections win (COALESCE(staff_*, bot)). */
function jobPart(db: DatabaseSync, personId: number): ContextCard["job"] {
  const c = db
    .prepare(
      `SELECT ${CHECKIN_COLS} FROM checkins WHERE person_id = ? AND status = 'answered'
       ORDER BY answered_at DESC, id DESC LIMIT 1`,
    )
    .get(personId) as unknown as CheckinCols | undefined;
  if (!c) return { ...EMPTY_JOB };

  const employedRaw = c.staff_employed ?? c.employed;
  const employed = employedRaw === "yes" || employedRaw === "no" ? employedRaw : "unknown";
  let employer: string | null = null;
  if (c.employer_id !== null) {
    employer = ((db.prepare("SELECT name FROM employers WHERE id = ?").get(c.employer_id) as Row)?.name as string | undefined) ?? null;
  }
  employer ??= c.employer_text;
  if (employed === "no") employer = null; // not working: "still at X?" would be wrong

  const staffUsed = c.staff_employed !== null || c.staff_wage_cents !== null;
  const source = staffUsed || c.source === "staff" ? "staff" : c.source === "legacy" ? "legacy" : c.source === "text" ? "text" : null;
  return {
    employed,
    employer,
    employer_is_partner: employer !== null && c.employer_id !== null,
    title: c.job_title,
    wage_cents: c.staff_wage_cents ?? c.wage_cents,
    pay_basis: c.pay_basis,
    hours_per_week: c.hours_per_week,
    ft_pt: c.ft_pt,
    as_of: c.answered_at ? c.answered_at.slice(0, 10) : null,
    source,
    confidence: c.confidence,
  };
}

/** The most recent check-in that went out (or was answered some other way). */
function lastCheckin(db: DatabaseSync, personId: number): ContextCard["last_checkin"] {
  const c = db
    .prepare(
      `SELECT milestone, status, answered_at, needs_help FROM checkins
       WHERE person_id = ? AND milestone <> 'pulse' AND status IN ('sent', 'answered', 'no_response', 'review')
       ORDER BY due_on DESC, id DESC LIMIT 1`,
    )
    .get(personId) as unknown as Pick<CheckinCols, "milestone" | "status" | "answered_at" | "needs_help"> | undefined;
  if (!c) return null;
  return {
    milestone: c.milestone,
    status: c.status,
    answered_on: c.answered_at ? c.answered_at.slice(0, 10) : null,
    needs_help: c.needs_help === 1,
  };
}

function nextCheckin(db: DatabaseSync, personId: number): ContextCard["next_checkin"] {
  const c = db
    .prepare(
      `SELECT milestone, due_on FROM checkins
       WHERE person_id = ? AND status = 'due' AND milestone <> 'pulse'
       ORDER BY due_on, id LIMIT 1`,
    )
    .get(personId) as unknown as { milestone: CheckinMilestone; due_on: string } | undefined;
  return c ? { milestone: c.milestone, due_on: c.due_on } : null;
}

function openPart(db: DatabaseSync, personId: number): ContextCard["open"] {
  const conv = db
    .prepare("SELECT kind, state FROM conversations WHERE person_id = ? AND closed_at IS NULL")
    .get(personId) as unknown as { kind: string; state: string } | undefined;
  const tasks = (
    db.prepare("SELECT type FROM tasks WHERE person_id = ? AND status = 'open' ORDER BY id").all(personId) as unknown as { type: string }[]
  ).map((t) => t.type);
  const intro = db
    .prepare("SELECT state FROM intros WHERE requester_id = ? AND state NOT IN ('connected', 'closed') ORDER BY id DESC LIMIT 1")
    .get(personId) as unknown as { state: string } | undefined;
  return {
    conversation: conv ? { kind: conv.kind, state: conv.state } : null,
    tasks,
    intro: intro?.state ?? null,
    gift_card_pending: tasks.includes("gift_card"),
  };
}

/** Channel kind and health only; the number itself is never selected. */
function contactPart(db: DatabaseSync, personId: number, status: PersonCols["status"]): ContextCard["contact"] {
  const ch = db
    .prepare("SELECT kind, fail_count FROM contact_channels WHERE person_id = ? AND active = 1 AND is_primary = 1")
    .get(personId) as unknown as { kind: "imessage" | "sms"; fail_count: number } | undefined;
  return {
    channel_kind: ch?.kind ?? null,
    reachable: ch !== undefined && status !== "unreachable" && status !== "erased",
    fail_count: ch?.fail_count ?? 0,
  };
}

/**
 * The ONLY part of anything person-related that may enter an LLM prompt: the language and the
 * question that was asked. No name, no employer, no cohort.
 */
export function llmSafeSlice(
  card: ContextCard,
  question: string,
): { lang: "en" | "es"; question: string } {
  return { lang: card.person.lang, question };
}
