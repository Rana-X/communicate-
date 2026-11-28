/**
 * The `Summary` line on a `Bot· Check-ins` row. TEMPLATED BY CODE, never written by an LLM.
 * Spec: docs/data-layer.md §3. Example (synthetic):
 *   "3-month · employed · line cook @ partner · $24.00/h · 32 h/wk · answered 2026-12-01 · high confidence"
 * Never includes: name, phone, message text, help details, consent wording.
 *
 * STUB: signature only. Implemented in plan Task 13.
 */
import type { CheckinMilestone } from "../fsm/states.js";
import type { PayBasis } from "./normalize.js";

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
export function summaryLine(_s: SummaryInput): string {
  throw new Error("summaryLine: not implemented (plan Task 13)");
}
