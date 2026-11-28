/**
 * Context card: everything code needs to know about one person, built on demand.
 * Spec: docs/data-layer.md §7. Read by CODE (scheduler, FSM, templates). Not stored, so never
 * stale; the slice a conversation used is saved in `conversations.ctx_json` for audit.
 *
 * Excluded, always: last name, phone, email, date of birth, address / zip, gender, pronouns,
 * ethnicity, barriers, housing, baseline income, household, case notes, infractions, referral
 * partner, case_mgr_org, raw message text, any Notes field, Airtable ids, anyone else's data.
 *
 * STUB: types and signatures only. Implemented in plan Task 6 (engine uses it for the
 * employer-known / employer-unknown ask).
 */
import type { DatabaseSync } from "node:sqlite";
import type { CheckinMilestone } from "../fsm/states.js";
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

/** Build the card for one person at `now`. Pure read; no writes. */
export function buildContextCard(_db: DatabaseSync, _personId: number, _now: Date): ContextCard {
  throw new Error("buildContextCard: not implemented (plan Task 6)");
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
