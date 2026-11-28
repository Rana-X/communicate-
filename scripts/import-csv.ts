/**
 * First load: import an `Apprentice Dashboard` CSV export into the local database (0 API calls).
 *
 *   npm run import:csv -- <file.csv>
 *
 * Reads allow-listed columns only (docs/data-layer.md §5a); every other column is dropped right
 * after parsing. Prints counts and skip reasons with CSV row numbers, never a cell value.
 * Re-running the same file is a no-op ("exists").
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { env } from "../src/config/env.js";
import { openDb } from "../src/db/db.js";
import { importApprenticeCsv } from "../src/sync/csvImport.js";

const file = process.argv.slice(2).find((a) => a !== "--");
if (!file) {
  console.error("usage: npm run import:csv -- <file.csv>");
  process.exit(1);
}

const db = openDb(env.DB_PATH);
try {
  const r = importApprenticeCsv(db, readFileSync(file, "utf8"), {
    at: new Date().toISOString(),
    defaultTz: env.DEFAULT_TZ,
  });
  console.log(`imported: ${r.imported}`);
  console.log(`skipped: ${r.skipped.length}`);
  const byReason = new Map<string, number[]>();
  for (const s of r.skipped) byReason.set(s.reason, [...(byReason.get(s.reason) ?? []), s.row]);
  for (const [reason, rows] of byReason) console.log(`  ${reason}: ${rows.length} (rows ${rows.join(", ")})`);
  console.log(`ignored columns: ${r.ignoredColumns}`);
} catch (err) {
  // Errors from the importer name a column, never a value.
  console.error(err instanceof Error ? err.message : "import failed");
  process.exitCode = 1;
} finally {
  db.close();
}
