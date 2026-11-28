/**
 * Print employment metrics by cohort and write the funder CSV.
 *
 *   DB_PATH=./data/demo.db npm run report
 *
 * The printed tables are for staff (true counts, local only). The CSV is for funders:
 * totals only, small cells suppressed (src/dashboard/export.ts). Writes data/funder-<YYYY-MM-DD>.csv.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "../src/config/env.js";
import { funderCsv } from "../src/dashboard/export.js";
import { allMetrics } from "../src/dashboard/metrics.js";
import { openDb } from "../src/db/db.js";
import { localDate } from "../src/scheduler/quietHours.js";

const pct = (p: number | null) => (p === null ? "—" : `${p.toFixed(1)}%`);
const usd = (n: number | null) => (n === null ? "—" : `$${n}`);

function table(rows: Record<string, string | number>[]): string {
  if (rows.length === 0) return "(none)";
  const cols = Object.keys(rows[0]!);
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const fmt = (cells: string[]) => cells.map((s, i) => s.padEnd(width[i]!)).join("  ").trimEnd();
  return [fmt(cols), fmt(width.map((w) => "-".repeat(w))), ...rows.map((r) => fmt(cols.map((c) => String(r[c]))))].join(
    "\n",
  );
}

const db = openDb(env.DB_PATH);
try {
  const metrics = allMetrics(db);
  console.log("Definitions: plan definition, pending Farming Hope confirmation (design §15 Q5).");
  console.log("Anchor: graduation (End Date). Staff corrections win. Unconfirmed / unclear rows listed apart.\n");

  console.log("Employed within 3 months (HSA target 80%)");
  console.log(
    table(
      metrics.map(({ within3m: w }) => ({
        cohort: w.cohort,
        graduated: w.graduatedOn ?? "—",
        graduates: w.graduates,
        reached: w.reached,
        employed: w.employed,
        "% of grads": pct(w.pctOfGraduates),
        "% of reached": pct(w.pctOfReached),
      })),
    ),
  );

  console.log("\nBy milestone");
  console.log(
    table(
      metrics.flatMap((c) =>
        c.milestones.map((m) => ({
          cohort: m.cohort,
          milestone: m.milestone,
          grads: m.graduates,
          due: m.due,
          reached: m.reached,
          "resp %": pct(m.responseRatePct),
          employed: m.employed,
          "emp % reached": pct(m.employedPctOfReached),
          "emp % grads": pct(m.employedPctOfGraduates),
          "same emp": m.sameEmployer,
          "same %": pct(m.sameEmployerPct),
          unclear: m.unclear,
          review: m.needsReview,
          "avg $/h": usd(m.avgWageUsd),
        })),
      ),
    ),
  );

  const dir = "data";
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `funder-${localDate(new Date(), env.DEFAULT_TZ)}.csv`);
  writeFileSync(path, funderCsv(db));
  console.log(`\nFunder CSV (small cells suppressed): ${path}`);
} finally {
  db.close();
}
