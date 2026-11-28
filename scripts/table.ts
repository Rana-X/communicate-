/**
 * Demo table: one row per grad with their latest check-in.
 *   DB_PATH=./data/demo.db npm run table [-- --all]
 * Default shows the first 12 grads; --all shows everyone. Fake seed data only.
 */
import "dotenv/config";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.DB_PATH ?? "./data/still-there.db");
const all = process.argv.includes("--all");

const rows = db
  .prepare(
    `SELECT p.id, p.first_name AS name, p.lang, co.name AS cohort, p.status,
            c.milestone, c.status AS checkin, c.employed, c.wage_cents, c.hours_per_week,
            c.needs_review, c.employer_text AS employer, c.job_title AS job, substr(c.answered_at, 1, 16) AS answered
       FROM people p
       LEFT JOIN cohorts co ON co.id = p.cohort_id
       LEFT JOIN checkins c ON c.id = (
         SELECT id FROM checkins WHERE person_id = p.id AND status <> 'skipped' ORDER BY due_on DESC LIMIT 1)
      ORDER BY p.id ${all ? "" : "LIMIT 12"}`,
  )
  .all() as Record<string, string | number | null>[];

const show = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));
const table = rows.map((r) => ({
  "#": r.id,
  grad: r.name,
  lang: r.lang,
  cohort: show(r.cohort),
  milestone: show(r.milestone),
  "check-in": show(r.checkin),
  employed: show(r.employed),
  employer: show(r.employer),
  "$/hr": r.wage_cents ? `$${(Number(r.wage_cents) / 100).toFixed(2)}` : "—",
  "hrs/wk": show(r.hours_per_week),
  review: r.needs_review ? "⚠️" : "",
  answered: show(r.answered),
}));

console.log("\nStill There? — grads and their latest check-in\n");
console.table(table);
