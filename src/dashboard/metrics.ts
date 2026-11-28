/**
 * Graduation-anchored employment metrics by cohort x milestone (g1m..g1y), plus the HSA
 * target "employed within 3 months". All metric definitions live here and nowhere else.
 *
 * DEFINITION STATUS: this is the plan's definition (docs/data-layer.md §4, design §5). The exact
 * HSA definition is still open (design §15 Q5; data-layer §11 Q8 for student / retired / on-call).
 * Label every output that uses it as "plan definition, pending FH confirmation".
 *
 * Graduates: people with program_status = 'graduate', graduated_on set, status <> 'erased'.
 * Only those people's check-ins count. Skipped check-ins count nowhere.
 *
 * Effective employed, per check-in (no value awaiting review is ever counted as confirmed):
 *   1. staff_employed set                    -> staff value (wins over the bot)
 *   2. staff_decision = 'reject'             -> held (not confirmed)
 *   3. needs_review = 1 and not approved     -> held (not confirmed)
 *   4. otherwise                             -> bot `employed` (yes / no / unclear / null)
 * Held rows are listed apart as `needsReview`, like `unclear`; neither is in any denominator.
 *
 * Small-cell suppression is the export's job (export.ts); these functions return true counts
 * for staff. The pay average is the one exception: it is null unless k >= 5 (design §7, §13).
 */
import type { DatabaseSync } from "node:sqlite";
import type { CheckinRow } from "../db/types.js";
import { CHECKIN_MILESTONES, type CheckinMilestone } from "../fsm/states.js";
import { addMonths } from "../util/clock.js";

export interface CohortMilestone {
  cohort: string;
  graduatedOn: string | null;
  milestone: CheckinMilestone;
  graduates: number;
  due: number;
  reached: number;
  employed: number;
  unclear: number;
  /** Answered, but held out: needs review and not yet approved or corrected, or rejected. */
  needsReview: number;
  sameEmployer: number;
  responseRatePct: number | null;
  employedPctOfReached: number | null;
  employedPctOfGraduates: number | null;
  sameEmployerPct: number | null;
  avgWageUsd: number | null;
}

export interface Within3Months {
  cohort: string;
  graduatedOn: string | null;
  graduates: number;
  reached: number;
  employed: number;
  pctOfGraduates: number | null;
  pctOfReached: number | null;
}

/** Pay averages: at least this many people (k) ... */
export const WAGE_MIN_PEOPLE = 5;
/** ... and at least this many distinct employers (design §7). */
export const WAGE_MIN_EMPLOYERS = 2;

export const NO_COHORT = "(no cohort)";

type Effective = "yes" | "no" | "unclear" | "held" | null;

type CheckinFacts = Pick<
  CheckinRow,
  | "person_id"
  | "milestone"
  | "status"
  | "employed"
  | "staff_employed"
  | "staff_decision"
  | "needs_review"
  | "same_employer"
  | "wage_cents"
  | "staff_wage_cents"
  | "employer_id"
  | "employer_text"
  | "job_started_on"
>;

interface Graduate {
  id: number;
  graduatedOn: string;
  cohort: string;
  cohortGraduatedOn: string | null;
}

interface CohortData {
  cohort: string;
  graduatedOn: string | null;
  graduates: Graduate[];
  checkins: CheckinFacts[];
}

const GRADUATE_WHERE = `p.program_status = 'graduate' AND p.graduated_on IS NOT NULL AND p.status <> 'erased'`;

/** Percentage to 1 dp; null when the denominator is 0. */
export function pct(n: number, d: number): number | null {
  return d === 0 ? null : Math.round((n / d) * 1000) / 10;
}

/** The value a report may use for this check-in. See the header for the rules. */
const isAnswered = (c: CheckinFacts) =>
  c.status === "answered" || c.status === "review" || c.staff_employed !== null;

export function effectiveEmployed(c: CheckinFacts): Effective {
  if (c.staff_employed !== null) return c.staff_employed;
  const answered = isAnswered(c) || c.employed !== null;
  if (c.staff_decision === "reject") return answered ? "held" : null;
  const approved = c.staff_decision === "approve" || c.staff_decision === "approve_overwrite";
  if (c.needs_review === 1 && !approved) return answered ? "held" : null;
  return c.employed;
}

/** Graduates and their non-skipped graduation check-ins, grouped by cohort, oldest first. */
function loadCohorts(db: DatabaseSync): CohortData[] {
  const grads = db
    .prepare(
      `SELECT p.id, p.graduated_on AS graduatedOn,
              COALESCE(c.name, '${NO_COHORT}') AS cohort, c.graduated_on AS cohortGraduatedOn
       FROM people p LEFT JOIN cohorts c ON c.id = p.cohort_id
       WHERE ${GRADUATE_WHERE}
       ORDER BY c.graduated_on IS NULL, c.graduated_on, cohort, p.id`,
    )
    .all() as unknown as Graduate[];
  const checkins = db
    .prepare(
      `SELECT ck.person_id, ck.milestone, ck.status, ck.employed, ck.staff_employed, ck.staff_decision,
              ck.needs_review, ck.same_employer, ck.wage_cents, ck.staff_wage_cents, ck.employer_id,
              ck.employer_text, ck.job_started_on
       FROM checkins ck JOIN people p ON p.id = ck.person_id
       WHERE ${GRADUATE_WHERE} AND ck.milestone <> 'pulse' AND ck.status <> 'skipped'
       ORDER BY ck.id`,
    )
    .all() as unknown as CheckinFacts[];

  const byCohort = new Map<string, CohortData>();
  const cohortOfPerson = new Map<number, CohortData>();
  for (const g of grads) {
    let c = byCohort.get(g.cohort);
    if (!c) {
      c = { cohort: g.cohort, graduatedOn: g.cohortGraduatedOn, graduates: [], checkins: [] };
      byCohort.set(g.cohort, c);
    }
    c.graduates.push(g);
    cohortOfPerson.set(g.id, c);
  }
  for (const ck of checkins) cohortOfPerson.get(ck.person_id)?.checkins.push(ck);
  return [...byCohort.values()];
}

/** Mean hourly wage in whole dollars, or null below k people / distinct employers. */
function avgWage(rows: CheckinFacts[]): number | null {
  const wages: number[] = [];
  const employers = new Set<string>();
  for (const r of rows) {
    const w = r.staff_wage_cents ?? r.wage_cents;
    if (w === null) continue;
    wages.push(w);
    const key = r.employer_id !== null ? `id:${r.employer_id}` : r.employer_text?.trim().toLowerCase();
    if (key) employers.add(key);
  }
  if (wages.length < WAGE_MIN_PEOPLE || employers.size < WAGE_MIN_EMPLOYERS) return null;
  const meanCents = wages.reduce((a, b) => a + b, 0) / wages.length;
  return Math.round(meanCents / 100);
}

function milestoneRow(c: CohortData, milestone: CheckinMilestone): CohortMilestone {
  const rows = c.checkins.filter((ck) => ck.milestone === milestone);
  const graduates = c.graduates.length;
  let reached = 0;
  let unclear = 0;
  let needsReview = 0;
  let sameEmployer = 0;
  const employedRows: CheckinFacts[] = [];
  for (const r of rows) {
    const e = effectiveEmployed(r);
    if (e === "yes" || e === "no") reached++;
    if (e === "unclear") unclear++;
    if (e === "held") needsReview++;
    if (e === "yes") {
      employedRows.push(r);
      if (r.same_employer === 1) sameEmployer++;
    }
  }
  const due = rows.length;
  const employed = employedRows.length;
  return {
    cohort: c.cohort,
    graduatedOn: c.graduatedOn,
    milestone,
    graduates,
    due,
    reached,
    employed,
    unclear,
    needsReview,
    sameEmployer,
    responseRatePct: pct(reached, due),
    employedPctOfReached: pct(employed, reached),
    employedPctOfGraduates: pct(employed, graduates),
    sameEmployerPct: pct(sameEmployer, reached),
    avgWageUsd: avgWage(employedRows),
  };
}

function within3Row(c: CohortData): Within3Months {
  let reached = 0;
  let employed = 0;
  for (const g of c.graduates) {
    const mine = c.checkins.filter((ck) => ck.person_id === g.id);
    const early = mine
      .filter((ck) => ck.milestone === "g1m" || ck.milestone === "g3m")
      .map(effectiveEmployed);
    const cutoff = addMonths(g.graduatedOn, 3);
    const startedInTime = mine.some(
      (ck) =>
        isAnswered(ck) &&
        effectiveEmployed(ck) !== "held" &&
        ck.job_started_on !== null &&
        ck.job_started_on <= cutoff,
    );
    const isEmployed = early.includes("yes") || startedInTime;
    // Reached = a confirmed yes/no at g1m or g3m. Someone counted by a dated job start is
    // reached too, so employed never exceeds reached.
    const isReached = early.includes("yes") || early.includes("no") || isEmployed;
    if (isReached) reached++;
    if (isEmployed) employed++;
  }
  const graduates = c.graduates.length;
  return {
    cohort: c.cohort,
    graduatedOn: c.graduatedOn,
    graduates,
    reached,
    employed,
    pctOfGraduates: pct(employed, graduates),
    pctOfReached: pct(employed, reached),
  };
}

/** One row per cohort with graduates, oldest cohort first. */
export function byCohortMilestone(db: DatabaseSync, milestone: CheckinMilestone): CohortMilestone[] {
  return loadCohorts(db).map((c) => milestoneRow(c, milestone));
}

/**
 * The HSA target (plan definition, pending FH confirmation — design §15 Q5): a graduate is
 * employed within 3 months if effective yes at g1m or g3m, or any confirmed answered check-in
 * dates a job start on or before graduation + 3 months. Two denominators: all graduates, and
 * graduates reached.
 */
export function employedWithin3Months(db: DatabaseSync): Within3Months[] {
  return loadCohorts(db).map(within3Row);
}

/** Every cohort x milestone plus within-3-months, from one read of the database. */
export function allMetrics(db: DatabaseSync): {
  cohort: string;
  graduatedOn: string | null;
  milestones: CohortMilestone[];
  within3m: Within3Months;
}[] {
  return loadCohorts(db).map((c) => ({
    cohort: c.cohort,
    graduatedOn: c.graduatedOn,
    milestones: CHECKIN_MILESTONES.map((m) => milestoneRow(c, m)),
    within3m: within3Row(c),
  }));
}
