/**
 * Demo seed: 20 FAKE alumni (made-up first names, 555-01xx numbers). Never real data.
 * Shape is relied on by the tick demo (T9) and the funder report's hand counts (T14).
 */
import type { DatabaseSync } from "node:sqlite";
import { applyAirtableSignals, recordConsent } from "../compliance/consent.js";
import { insertAnsweredCheckin } from "../db/repos/checkins.js";
import {
  addChannel,
  getPerson,
  insertCohort,
  insertEmployer,
  insertPerson,
  setPersonStatus,
} from "../db/repos/people.js";
import type { Lang } from "../db/types.js";
import { addDays, addMonths } from "../util/clock.js";
import { milestoneDue } from "../scheduler/milestones.js";

const FIRST_NAMES = [
  "Rosa", "Tom", "Lucia", "Andre", "Carmen", "Jamal", "Elena", "Kevin", "Maria", "Dana",
  "Jorge", "Priya", "Sofia", "Marcus", "Ana", "Leo", "Isabel", "Nina", "Pablo", "Grace",
] as const;

const EMPLOYERS = ["Sunrise Bakery", "Mission Deli", "Bay Kitchen Co", "Green Table"] as const;

/** Spring g3m hourly wages for people 1–6 (cents): 1800…2600. */
const SPRING_WAGES = [1800, 1960, 2120, 2280, 2440, 2600] as const;

export const DEMO_CONSENT_WORDING = "demo-2026-11";
const DEMO_PERSON = 9;

/** Answered at noon PT the day after the check-in fell due. */
const answeredAt = (dueOn: string) => `${addDays(dueOn, 1)}T20:00:00.000Z`;

export function seedDemo(
  db: DatabaseSync,
  o: { today: string; at: string; demoPhone?: string; demoLang?: Lang },
): { personIds: number[]; demoPersonId: number } {
  const n = (db.prepare("SELECT count(*) AS n FROM people").get() as { n: number }).n;
  if (n > 0) throw new Error(`seedDemo: database already has ${n} people; use --reset`);

  db.exec("SAVEPOINT seed_demo");
  try {
    const out = seed(db, o);
    db.exec("RELEASE seed_demo");
    return out;
  } catch (err) {
    db.exec("ROLLBACK TO seed_demo");
    db.exec("RELEASE seed_demo");
    throw err;
  }
}

function seed(
  db: DatabaseSync,
  o: { today: string; at: string; demoPhone?: string; demoLang?: Lang },
): { personIds: number[]; demoPersonId: number } {
  const cohorts = [
    { name: "Spring 2026", graduatedOn: addMonths(o.today, -8) },
    { name: "Summer 2026", graduatedOn: addDays(addMonths(o.today, -3), 2) }, // g3m due in 2 days
    { name: "Fall 2026", graduatedOn: addDays(o.today, -20) },
  ].map((c) => ({ ...c, id: insertCohort(db, c) }));
  const cohortOf = (i: number) => (i <= 8 ? cohorts[0]! : i <= 14 ? cohorts[1]! : cohorts[2]!);

  const employerId = Object.fromEntries(
    EMPLOYERS.map((name) => [name, insertEmployer(db, { name, leadsOk: true })]),
  ) as Record<(typeof EMPLOYERS)[number], number>;

  const personIds: number[] = [];
  for (let i = 1; i <= 20; i++) {
    const cohort = cohortOf(i);
    const isDemo = i === DEMO_PERSON && o.demoPhone !== undefined;
    const lang: Lang = isDemo ? (o.demoLang ?? "es") : i % 2 === 1 ? "es" : "en";
    const id = insertPerson(
      db,
      {
        firstName: FIRST_NAMES[i - 1]!,
        lang,
        cohortId: cohort.id,
        graduatedOn: cohort.graduatedOn,
        programStatus: "graduate",
      },
      o.at,
    );
    const phone = isDemo ? o.demoPhone! : `+141555501${String(i).padStart(2, "0")}`;
    addChannel(db, id, phone, o.at, { source: "demo_seed" });
    personIds.push(id);
  }
  const pid = (i: number) => personIds[i - 1]!;

  // Spring 2026 (people 1–8): answered g1m and g3m by text.
  const spring = cohorts[0]!.graduatedOn;
  const g1mDue = milestoneDue(spring, "g1m");
  const g3mDue = milestoneDue(spring, "g3m");
  for (let i = 1; i <= 8; i++) {
    const employer = i <= 6 ? EMPLOYERS[(i - 1) % EMPLOYERS.length]! : null;
    insertAnsweredCheckin(db, {
      personId: pid(i),
      milestone: "g1m",
      dueOn: g1mDue,
      answeredAt: answeredAt(g1mDue),
      source: "text",
      patch: employer
        ? { employed: "yes", employer_text: employer, employer_id: employerId[employer] }
        : { employed: "no" },
    });
  }
  for (let i = 1; i <= 6; i++) {
    const employer = EMPLOYERS[(i - 1) % EMPLOYERS.length]!;
    insertAnsweredCheckin(db, {
      personId: pid(i),
      milestone: "g3m",
      dueOn: g3mDue,
      answeredAt: answeredAt(g3mDue),
      source: "text",
      patch: {
        employed: "yes",
        same_employer: 1,
        employer_text: employer,
        employer_id: employerId[employer],
        wage_cents: SPRING_WAGES[i - 1]!,
        pay_basis: "hour",
        pay_amount_cents: SPRING_WAGES[i - 1]!,
      },
    });
  }
  insertAnsweredCheckin(db, {
    personId: pid(7),
    milestone: "g3m",
    dueOn: g3mDue,
    answeredAt: answeredAt(g3mDue),
    source: "text",
    patch: {
      employed: "yes",
      same_employer: 0,
      employer_text: "Green Table",
      employer_id: employerId["Green Table"],
      wage_cents: 2000,
      pay_basis: "hour",
      pay_amount_cents: 2000,
    },
  });
  insertAnsweredCheckin(db, {
    personId: pid(8),
    milestone: "g3m",
    dueOn: g3mDue,
    answeredAt: answeredAt(g3mDue),
    source: "text",
    patch: { employed: "no" },
  });

  // Person 9 (Summer, demo person): g1m read from their legacy column, so the g3m ask names the employer.
  const summerG1m = milestoneDue(cohorts[1]!.graduatedOn, "g1m");
  insertAnsweredCheckin(db, {
    personId: pid(DEMO_PERSON),
    milestone: "g1m",
    dueOn: summerG1m,
    answeredAt: answeredAt(summerG1m),
    source: "legacy",
    patch: {
      employed: "yes",
      employer_text: "Sunrise Bakery",
      employer_id: employerId["Sunrise Bakery"],
      wage_cents: 2000,
      pay_basis: "hour",
      pay_amount_cents: 2000,
    },
  });

  // Consent: texts granted on the intake form for 1–17; none on file for 18–20.
  for (let i = 1; i <= 17; i++) {
    recordConsent(
      db,
      { personId: pid(i), type: "texts", granted: true, source: "intake_form", wording: DEMO_CONSENT_WORDING },
      o.at,
    );
  }
  applyAirtableSignals(db, pid(20), { doNotContact: true, hsaWaiver: false }, o.at);

  // Live demo: only the demo phone may ever be texted.
  if (o.demoPhone !== undefined) {
    for (const id of personIds) {
      if (id === pid(DEMO_PERSON)) continue;
      if (getPerson(db, id)?.status === "active") setPersonStatus(db, id, "paused", o.at);
    }
  }

  return { personIds, demoPersonId: pid(DEMO_PERSON) };
}
