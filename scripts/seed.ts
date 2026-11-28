/**
 * Seed 20 FAKE alumni with graduation dates. Never real data in the demo.
 *
 *   npm run seed -- [--demo-phone +1…] [--lang es|en] [--reset]
 *
 * --reset deletes the database file at DB_PATH first.
 * --demo-phone gives the demo person (#9) that number and pauses everyone else,
 * so only the demo phone is ever texted.
 */
import "dotenv/config";
import { rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { env } from "../src/config/env.js";
import { openDb } from "../src/db/db.js";
import type { Lang } from "../src/db/types.js";
import { seedDemo } from "../src/demo/seed.js";
import { localDate } from "../src/scheduler/quietHours.js";
import { normalizeUsPhone } from "../src/util/phone.js";

const { values } = parseArgs({
  options: {
    "demo-phone": { type: "string" },
    lang: { type: "string" },
    reset: { type: "boolean", default: false },
  },
});

const lang = values.lang;
if (lang !== undefined && lang !== "es" && lang !== "en") {
  console.error(`--lang must be es or en (got ${lang})`);
  process.exit(1);
}

let demoPhone: string | undefined;
if (values["demo-phone"] !== undefined) {
  const e164 = normalizeUsPhone(values["demo-phone"]);
  if (!e164) {
    console.error("--demo-phone is not a valid US number");
    process.exit(1);
  }
  demoPhone = e164;
}

if (values.reset && env.DB_PATH !== ":memory:") {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${env.DB_PATH}${suffix}`, { force: true });
}

const db = openDb(env.DB_PATH);
try {
  const now = new Date();
  const r = seedDemo(db, {
    today: localDate(now, env.DEFAULT_TZ),
    at: now.toISOString(),
    demoPhone,
    demoLang: lang as Lang | undefined,
  });
  const demoNo = r.personIds.indexOf(r.demoPersonId) + 1;
  console.log(`seeded ${r.personIds.length} alumni (demo person #${demoNo})`);
} finally {
  db.close();
}
