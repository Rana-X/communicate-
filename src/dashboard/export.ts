/**
 * Funder CSV: totals only, per cohort x milestone, plus the HSA "employed within 3 months" row.
 * No names, no phones, no employers, no person-level rows. Definitions: ./metrics.ts
 * (plan definition, pending FH confirmation — design §15 Q5).
 *
 * Small-cell suppression (design §13: never show a cell with fewer than 5 people):
 *   - reached < 5          -> employed and same_employer written "<5"; every pct and the wage blank.
 *   - any count of 1..4    -> "<5", and every percentage built on it is blank.
 *   - zero stays 0 (no person in that cell) except employed / same_employer under the first rule.
 *   - avg_wage_usd only when k >= 5 wages (metrics.ts), blank otherwise.
 */
import type { DatabaseSync } from "node:sqlite";
import { allMetrics, type CohortMilestone, type Within3Months } from "./metrics.js";

export const FUNDER_CSV_HEADER =
  "cohort,graduated_on,milestone,graduates,due,reached,response_rate_pct,employed,employed_pct_of_reached,employed_pct_of_graduates,same_employer,same_employer_pct,avg_wage_usd" as const;

/** Smallest count that may be shown. */
export const MIN_CELL = 5;
const SUPPRESSED = "<5";

const isSmall = (n: number) => n > 0 && n < MIN_CELL;
const count = (n: number) => (isSmall(n) ? SUPPRESSED : String(n));
const pctCell = (p: number | null) => (p === null ? "" : p.toFixed(1));

function csvField(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

type Cells = Record<string, string>;

function milestoneCells(r: CohortMilestone): Cells {
  const tiny = r.reached < MIN_CELL;
  const empHidden = tiny || isSmall(r.employed);
  const sameHidden = tiny || isSmall(r.sameEmployer);
  return {
    graduates: count(r.graduates),
    due: count(r.due),
    reached: count(r.reached),
    response_rate_pct: tiny ? "" : pctCell(r.responseRatePct),
    employed: empHidden ? SUPPRESSED : String(r.employed),
    employed_pct_of_reached: empHidden ? "" : pctCell(r.employedPctOfReached),
    employed_pct_of_graduates: empHidden ? "" : pctCell(r.employedPctOfGraduates),
    same_employer: sameHidden ? SUPPRESSED : String(r.sameEmployer),
    same_employer_pct: sameHidden ? "" : pctCell(r.sameEmployerPct),
    avg_wage_usd: tiny || r.avgWageUsd === null ? "" : String(r.avgWageUsd),
  };
}

function within3Cells(r: Within3Months): Cells {
  const tiny = r.reached < MIN_CELL;
  const empHidden = tiny || isSmall(r.employed);
  return {
    graduates: count(r.graduates),
    due: "",
    reached: count(r.reached),
    response_rate_pct: "",
    employed: empHidden ? SUPPRESSED : String(r.employed),
    employed_pct_of_reached: empHidden ? "" : pctCell(r.pctOfReached),
    employed_pct_of_graduates: empHidden ? "" : pctCell(r.pctOfGraduates),
    same_employer: "",
    same_employer_pct: "",
    avg_wage_usd: "",
  };
}

const COLUMNS = FUNDER_CSV_HEADER.split(",");

function line(cohort: string, graduatedOn: string | null, milestone: string, cells: Cells): string {
  const all: Cells = { cohort, graduated_on: graduatedOn ?? "", milestone, ...cells };
  return COLUMNS.map((c) => csvField(all[c] ?? "")).join(",");
}

/** Per cohort: g1m, g3m, g6m, g1y rows, then a "within_3m" row. Ends with a newline. */
export function funderCsv(db: DatabaseSync): string {
  const out: string[] = [FUNDER_CSV_HEADER];
  for (const c of allMetrics(db)) {
    for (const m of c.milestones) out.push(line(c.cohort, c.graduatedOn, m.milestone, milestoneCells(m)));
    out.push(line(c.cohort, c.graduatedOn, "within_3m", within3Cells(c.within3m)));
  }
  return `${out.join("\n")}\n`;
}
