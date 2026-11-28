/**
 * The `Summary` line on a `Bot· Check-ins` row. TEMPLATED BY CODE, never written by an LLM.
 * Spec: docs/data-layer.md §3. Example (synthetic):
 *   "3-month · employed · line cook @ partner · $24.00/h · 32 h/wk · answered 2026-12-01 · high confidence"
 * Never includes: name, phone, message text, help details, consent wording.
 *
 * Non-hourly pay is shown as stated ("$900.00/week"), never converted to an hourly figure.
 */
import type { CheckinMilestone } from "../fsm/states.js";
import { REVIEW_BELOW, type PayBasis } from "./normalize.js";

export interface SummaryInput {
  milestone: CheckinMilestone;
  employed: "yes" | "no" | "unclear" | null;
  jobTitle: string | null;
  /** Shown as "@ partner" when true, else "@ other" (employer text itself stays in its own column). */
  employerIsPartner: boolean;
  wageCents: number | null;
  payBasis: PayBasis | null;
  payAmountCents: number | null;
  hoursPerWeek: number | null;
  answeredOn: string | null;
  confidence: number | null;
  needsReview: boolean;
}

/** Deterministic: same input, same string. Missing parts are omitted, never guessed. */
export function summaryLine(s: SummaryInput): string {
  const parts: string[] = [MILESTONE_LABEL[s.milestone]];
  if (s.employed) parts.push(EMPLOYED_LABEL[s.employed]);
  const title = s.jobTitle?.trim();
  if (title) parts.push(`${title} @ ${s.employerIsPartner ? "partner" : "other"}`);
  if (s.wageCents !== null) {
    parts.push(`${dollars(s.wageCents)}/h`);
  } else if (s.payAmountCents !== null && s.payBasis && s.payBasis !== "hour" && s.payBasis !== "unknown") {
    parts.push(`${dollars(s.payAmountCents)}/${s.payBasis}`);
  }
  if (s.hoursPerWeek !== null) parts.push(`${Math.round(s.hoursPerWeek * 10) / 10} h/wk`);
  if (s.answeredOn) parts.push(`answered ${s.answeredOn}`);
  if (s.confidence !== null) parts.push(`${confidenceBand(s.confidence)} confidence`);
  if (s.needsReview) parts.push("needs review");
  return parts.join(" · ");
}

const MILESTONE_LABEL: Record<CheckinMilestone, string> = {
  g1m: "1-month",
  g3m: "3-month",
  g6m: "6-month",
  g1y: "1-year",
};

const EMPLOYED_LABEL = { yes: "employed", no: "not working", unclear: "unclear" } as const;

/** At or above: high. Below REVIEW_BELOW (the review threshold): low. Between: medium. */
export const HIGH_CONFIDENCE = 0.9;

function confidenceBand(c: number): "high" | "medium" | "low" {
  if (c >= HIGH_CONFIDENCE) return "high";
  if (c >= REVIEW_BELOW) return "medium";
  return "low";
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
