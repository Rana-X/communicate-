import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { insertAnsweredCheckin } from "../../src/db/repos/checkins.js";
import { seedDemo } from "../../src/demo/seed.js";
import { FUNDER_CSV_HEADER, funderCsv } from "../../src/dashboard/export.js";
import { byCohortMilestone, employedWithin3Months } from "../../src/dashboard/metrics.js";
import { addMonths } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";

/*
 * Hand count on seedDemo(today = 2026-12-01):
 *   Spring 2026 (people 1–8, graduated 2026-04-01)
 *     g1m: 1–6 yes, 7–8 no                               -> employed 6 / reached 8
 *     g3m: 1–6 yes same employer ($18.00…$26.00/h), 7 yes moved ($20.00/h), 8 no
 *          -> employed 7, same 6, wage mean (1800+1960+2120+2280+2440+2600+2000)/7 = 2171c -> $22
 *   Summer 2026 (people 9–14, graduated 2026-09-03): only person 9 answered g1m (yes)
 *   Fall 2026 (people 15–20, graduated 2026-11-11): nothing answered
 */
let db: DatabaseSync;
let personIds: number[];
const pid = (i: number) => personIds[i - 1]!;

beforeEach(() => {
  db = testDb();
  personIds = seedDemo(db, { today: "2026-12-01", at: T0 }).personIds;
});

const row = (cohort: string, m: "g1m" | "g3m" | "g6m" | "g1y") =>
  byCohortMilestone(db, m).find((r) => r.cohort === cohort);
const within = (cohort: string) => employedWithin3Months(db).find((r) => r.cohort === cohort);
const checkinId = (i: number, m: string) =>
  (db.prepare("SELECT id FROM checkins WHERE person_id = ? AND milestone = ?").get(pid(i), m) as { id: number }).id;
const setRow = (id: number, sql: string, ...args: (string | number | null)[]) =>
  db.prepare(`UPDATE checkins SET ${sql} WHERE id = ?`).run(...args, id);
const gradOf = (i: number) =>
  (db.prepare("SELECT graduated_on FROM people WHERE id = ?").get(pid(i)) as { graduated_on: string }).graduated_on;
const csvLines = () => funderCsv(db).trim().split("\n");
const csvRow = (cohort: string, milestone: string) => {
  const header = FUNDER_CSV_HEADER.split(",");
  const line = csvLines().find((l) => l.startsWith(`${cohort},`) && l.split(",")[2] === milestone);
  if (!line) throw new Error(`no CSV row ${cohort} ${milestone}`);
  const cells = line.split(",");
  return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
};

describe("byCohortMilestone", () => {
  it("matches the hand count for Spring 2026 g3m", () => {
    expect(row("Spring 2026", "g3m")).toMatchObject({
      graduatedOn: "2026-04-01",
      graduates: 8,
      due: 8,
      reached: 8,
      employed: 7,
      unclear: 0,
      sameEmployer: 6,
      responseRatePct: 100,
      employedPctOfReached: 87.5,
      employedPctOfGraduates: 87.5,
      sameEmployerPct: 75,
      avgWageUsd: 22,
    });
  });

  it("Spring 2026 g1m: 6 of 8 employed", () => {
    expect(row("Spring 2026", "g1m")).toMatchObject({
      graduates: 8,
      due: 8,
      reached: 8,
      employed: 6,
      employedPctOfReached: 75,
      employedPctOfGraduates: 75,
      sameEmployer: 0,
      avgWageUsd: null, // no wages at g1m
    });
  });

  it("lists every cohort with graduates, oldest first", () => {
    expect(byCohortMilestone(db, "g3m").map((r) => r.cohort)).toEqual(["Spring 2026", "Summer 2026", "Fall 2026"]);
    expect(row("Summer 2026", "g3m")?.graduates).toBe(6);
    expect(row("Fall 2026", "g3m")?.graduates).toBe(6); // do_not_contact still graduated
  });

  it("a staff correction overrides the bot value", () => {
    setRow(checkinId(1, "g3m"), "staff_employed = 'no'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ reached: 8, employed: 6, sameEmployer: 5 });
    setRow(checkinId(8, "g3m"), "staff_employed = 'yes'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ employed: 7 });
  });

  it("a staff wage correction wins in the average", () => {
    setRow(checkinId(7, "g3m"), "staff_wage_cents = 9000"); // 2000 -> 9000: +7000/7 = +1000c
    expect(row("Spring 2026", "g3m")?.avgWageUsd).toBe(32);
  });

  it("unclear answers are listed apart, not in the denominators", () => {
    setRow(checkinId(8, "g3m"), "employed = 'unclear'");
    expect(row("Spring 2026", "g3m")).toMatchObject({
      due: 8,
      reached: 7,
      employed: 7,
      unclear: 1,
      responseRatePct: 87.5,
      employedPctOfReached: 100,
      employedPctOfGraduates: 87.5,
    });
  });

  it("never counts a needs_review value as confirmed until staff approve or correct it", () => {
    const id = checkinId(1, "g3m");
    setRow(id, "needs_review = 1, status = 'review'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ reached: 7, employed: 6, sameEmployer: 5, needsReview: 1 });
    setRow(id, "staff_decision = 'approve'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ reached: 8, employed: 7, needsReview: 0 });
    setRow(id, "staff_decision = NULL, staff_employed = 'no'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ reached: 8, employed: 6, needsReview: 0 });
  });

  it("a rejected row without a staff value is held out", () => {
    setRow(checkinId(2, "g3m"), "staff_decision = 'reject'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ reached: 7, employed: 6, needsReview: 1 });
  });

  it("skipped check-ins are not due and not counted", () => {
    setRow(checkinId(8, "g3m"), "status = 'skipped', skip_reason = 'staff_done'");
    expect(row("Spring 2026", "g3m")).toMatchObject({ due: 7, reached: 7, employed: 7 });
  });

  it("cohorts with nothing due report nulls, not NaN", () => {
    expect(row("Fall 2026", "g3m")).toMatchObject({
      graduates: 6,
      due: 0,
      reached: 0,
      employed: 0,
      responseRatePct: null,
      employedPctOfReached: null,
      employedPctOfGraduates: 0,
      sameEmployerPct: null,
      avgWageUsd: null,
    });
  });

  it("erased people and non-graduates are not graduates", () => {
    db.prepare("UPDATE people SET status = 'erased' WHERE id = ?").run(pid(8));
    db.prepare("UPDATE people SET program_status = 'other' WHERE id = ?").run(pid(7));
    expect(row("Spring 2026", "g3m")).toMatchObject({ graduates: 6, due: 6, reached: 6, employed: 6 });
  });

  it("wage average needs k >= 5 wages", () => {
    for (const i of [1, 2, 3]) setRow(checkinId(i, "g3m"), "wage_cents = NULL");
    expect(row("Spring 2026", "g3m")?.avgWageUsd).toBeNull(); // 4 wages left
  });
});

describe("employedWithin3Months (HSA target)", () => {
  it("employed within 3 months uses g1m OR g3m, with two denominators", () => {
    const rows = employedWithin3Months(db);
    expect(rows.find((r) => r.cohort === "Spring 2026")).toMatchObject({
      graduates: 8,
      reached: 8,
      employed: 7,
      pctOfGraduates: 87.5,
      pctOfReached: 87.5,
    });
    expect(rows.find((r) => r.cohort === "Summer 2026")).toMatchObject({
      graduates: 6,
      reached: 1,
      employed: 1,
      pctOfGraduates: 16.7,
      pctOfReached: 100,
    });
    expect(rows.find((r) => r.cohort === "Fall 2026")).toMatchObject({
      graduates: 6,
      reached: 0,
      employed: 0,
      pctOfGraduates: 0,
      pctOfReached: null,
    });
  });

  it("a job start within 3 months of graduation counts even without a g1m/g3m yes", () => {
    insertAnsweredCheckin(db, {
      personId: pid(8),
      milestone: "g6m",
      dueOn: addMonths(gradOf(8), 6),
      answeredAt: T0,
      source: "text",
      patch: { employed: "yes", job_started_on: addMonths(gradOf(8), 2), job_started_precision: "day" },
    });
    expect(within("Spring 2026")).toMatchObject({ reached: 8, employed: 8, pctOfGraduates: 100 });
  });

  it("a job start after 3 months does not count", () => {
    insertAnsweredCheckin(db, {
      personId: pid(8),
      milestone: "g6m",
      dueOn: addMonths(gradOf(8), 6),
      answeredAt: T0,
      source: "text",
      patch: { employed: "yes", job_started_on: addMonths(gradOf(8), 4) },
    });
    expect(within("Spring 2026")).toMatchObject({ employed: 7 });
  });

  it("someone counted by a job start is also counted as reached (pct never over 100)", () => {
    // Person 10 (Summer) never answered g1m/g3m; a later answer dates the job inside 3 months.
    insertAnsweredCheckin(db, {
      personId: pid(10),
      milestone: "g6m",
      dueOn: addMonths(gradOf(10), 6),
      answeredAt: T0,
      source: "text",
      patch: { employed: "no", job_started_on: addMonths(gradOf(10), 1) },
    });
    expect(within("Summer 2026")).toMatchObject({ graduates: 6, reached: 2, employed: 2, pctOfReached: 100 });
  });

  it("a job start on a row awaiting review does not count", () => {
    insertAnsweredCheckin(db, {
      personId: pid(8),
      milestone: "g6m",
      dueOn: addMonths(gradOf(8), 6),
      answeredAt: T0,
      source: "text",
      patch: { employed: "yes", job_started_on: addMonths(gradOf(8), 2), needs_review: 1 },
    });
    expect(within("Spring 2026")).toMatchObject({ employed: 7 });
  });

  it("staff corrections apply to the g1m/g3m test", () => {
    setRow(checkinId(1, "g1m"), "staff_employed = 'no'");
    setRow(checkinId(1, "g3m"), "staff_employed = 'no'");
    expect(within("Spring 2026")).toMatchObject({ reached: 8, employed: 6 });
  });
});

describe("funderCsv", () => {
  it("CSV header matches exactly and suppresses small cells", () => {
    const lines = csvLines();
    expect(lines[0]).toBe(FUNDER_CSV_HEADER);
    expect(FUNDER_CSV_HEADER).toBe(
      "cohort,graduated_on,milestone,graduates,due,reached,response_rate_pct,employed,employed_pct_of_reached,employed_pct_of_graduates,same_employer,same_employer_pct,avg_wage_usd",
    );
    // 3 cohorts x (4 milestones + within_3m)
    expect(lines).toHaveLength(1 + 3 * 5);

    expect(csvRow("Summer 2026", "within_3m")).toEqual({
      cohort: "Summer 2026",
      graduated_on: "2026-09-03",
      milestone: "within_3m",
      graduates: "6",
      due: "",
      reached: "<5",
      response_rate_pct: "",
      employed: "<5",
      employed_pct_of_reached: "",
      employed_pct_of_graduates: "",
      same_employer: "",
      same_employer_pct: "",
      avg_wage_usd: "",
    });
  });

  it("writes full rows when reached >= 5", () => {
    expect(csvRow("Spring 2026", "g3m")).toEqual({
      cohort: "Spring 2026",
      graduated_on: "2026-04-01",
      milestone: "g3m",
      graduates: "8",
      due: "8",
      reached: "8",
      response_rate_pct: "100.0",
      employed: "7",
      employed_pct_of_reached: "87.5",
      employed_pct_of_graduates: "87.5",
      same_employer: "6",
      same_employer_pct: "75.0",
      avg_wage_usd: "22",
    });
    expect(csvRow("Spring 2026", "within_3m")).toMatchObject({
      due: "",
      reached: "8",
      employed: "7",
      employed_pct_of_reached: "87.5",
      employed_pct_of_graduates: "87.5",
      same_employer: "",
      avg_wage_usd: "",
    });
  });

  it("rows come in order: g1m, g3m, g6m, g1y, within_3m per cohort", () => {
    const spring = csvLines().filter((l) => l.startsWith("Spring 2026,")).map((l) => l.split(",")[2]);
    expect(spring).toEqual(["g1m", "g3m", "g6m", "g1y", "within_3m"]);
  });

  it("nothing due: zero counts shown, every pct and the wage blank", () => {
    expect(csvRow("Fall 2026", "g3m")).toMatchObject({
      graduates: "6",
      due: "0",
      reached: "0",
      response_rate_pct: "",
      employed: "<5",
      employed_pct_of_reached: "",
      employed_pct_of_graduates: "",
      same_employer: "<5",
      same_employer_pct: "",
      avg_wage_usd: "",
    });
  });

  it("a count of 1–4 is never shown, and neither is its percentage", () => {
    // reached 8, same employer 3 -> same_employer suppressed; employed 7 stays.
    for (const i of [1, 2, 3]) setRow(checkinId(i, "g3m"), "same_employer = 0");
    expect(csvRow("Spring 2026", "g3m")).toMatchObject({
      employed: "7",
      same_employer: "<5",
      same_employer_pct: "",
    });
  });

  it("CSV contains no names or phones", () => {
    const csv = funderCsv(db);
    expect(csv).not.toMatch(/\+1415|555-01|Maria|Rosa|Sunrise|Bakery/);
  });

  it("quotes a cohort name that contains a comma", () => {
    db.prepare("UPDATE cohorts SET name = 'Spring, 2026' WHERE name = 'Spring 2026'").run();
    expect(funderCsv(db)).toContain('"Spring, 2026",2026-04-01,g3m,');
  });
});
