import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { currentConsent } from "../../src/compliance/consent.js";
import { latestAnswered, listCheckins } from "../../src/db/repos/checkins.js";
import { getPerson, primaryChannel } from "../../src/db/repos/people.js";
import type { PersonRow } from "../../src/db/types.js";
import { seedDemo } from "../../src/demo/seed.js";
import { generateMilestones } from "../../src/scheduler/milestones.js";
import { T0, testDb } from "../helpers/db.js";

const today = "2026-12-01";
const o = { today, at: T0 };

let db: DatabaseSync;
beforeEach(() => {
  db = testDb();
});

const people = () => db.prepare("SELECT * FROM people ORDER BY id").all() as unknown as PersonRow[];

describe("seedDemo", () => {
  it("seeds 20 fake alumni with 555-01xx numbers and no case-manager org", () => {
    const r = seedDemo(db, o);
    expect(r.personIds).toHaveLength(20);
    expect(r.demoPersonId).toBe(r.personIds[8]);
    const ps = people();
    expect(ps).toHaveLength(20);
    for (const p of ps) {
      expect(primaryChannel(db, p.id)?.e164).toMatch(/^\+141555501\d\d$/);
      expect(p.case_mgr_org).toBeNull();
      expect(p.program_status).toBe("graduate");
      expect(p.graduated_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(primaryChannel(db, r.personIds[0]!)?.e164).toBe("+14155550101");
    expect(primaryChannel(db, r.personIds[19]!)?.e164).toBe("+14155550120");
    expect(ps.filter((p) => p.lang === "es")).toHaveLength(10);
    expect(ps.filter((p) => p.lang === "en")).toHaveLength(10);
  });

  it("puts people in three cohorts with graduation dates from today", () => {
    const r = seedDemo(db, o);
    const cohorts = db.prepare("SELECT name, graduated_on FROM cohorts ORDER BY id").all();
    expect(cohorts).toEqual([
      { name: "Spring 2026", graduated_on: "2026-04-01" },
      { name: "Summer 2026", graduated_on: "2026-09-03" }, // g3m due 2026-12-03, in 2 days
      { name: "Fall 2026", graduated_on: "2026-11-11" },
    ]);
    const gradOf = (i: number) => getPerson(db, r.personIds[i - 1]!)!.graduated_on;
    expect([1, 8].map(gradOf)).toEqual(["2026-04-01", "2026-04-01"]);
    expect([9, 14].map(gradOf)).toEqual(["2026-09-03", "2026-09-03"]);
    expect([15, 20].map(gradOf)).toEqual(["2026-11-11", "2026-11-11"]);
  });

  it("creates the four partner employers, all leads_ok", () => {
    seedDemo(db, o);
    expect(db.prepare("SELECT name, leads_ok FROM employers ORDER BY id").all()).toEqual([
      { name: "Sunrise Bakery", leads_ok: 1 },
      { name: "Mission Deli", leads_ok: 1 },
      { name: "Bay Kitchen Co", leads_ok: 1 },
      { name: "Green Table", leads_ok: 1 },
    ]);
  });

  it("grants texts consent to 17 people with the demo wording; person 20 is do_not_contact", () => {
    const r = seedDemo(db, o);
    const granted = r.personIds.filter((id) => currentConsent(db, id, "texts") === true);
    expect(granted).toEqual(r.personIds.slice(0, 17));
    for (const id of r.personIds.slice(17)) expect(currentConsent(db, id, "texts")).toBeNull();
    const rows = db
      .prepare("SELECT DISTINCT source, wording FROM consent_events WHERE granted = 1")
      .all();
    expect(rows).toEqual([{ source: "intake_form", wording: "demo-2026-11" }]);
    expect(getPerson(db, r.personIds[19]!)!.status).toBe("do_not_contact");
    expect(people().filter((p) => p.status === "active")).toHaveLength(19);
  });

  it("puts 8 answered g3m check-ins in Spring 2026 (7 employed, 6 same employer)", () => {
    const r = seedDemo(db, o);
    const spring = new Set(r.personIds.slice(0, 8));
    const g3m = listCheckins(db, { milestone: "g3m", status: "answered" }).filter((c) => spring.has(c.person_id));
    expect(g3m).toHaveLength(8);
    expect(g3m.every((c) => c.source === "text" && c.due_on === "2026-07-01")).toBe(true);
    expect(g3m.filter((c) => c.employed === "yes")).toHaveLength(7);
    expect(g3m.filter((c) => c.employed === "yes" && c.same_employer === 1)).toHaveLength(6);
    const same = g3m.filter((c) => c.same_employer === 1).map((c) => c.wage_cents!);
    expect(Math.min(...same)).toBe(1800);
    expect(Math.max(...same)).toBe(2600);
    const moved = g3m.find((c) => c.same_employer === 0)!;
    expect(moved).toMatchObject({ employed: "yes", wage_cents: 2000 });
    expect(moved.person_id).toBe(r.personIds[6]);
    expect(g3m.find((c) => c.employed === "no")!.person_id).toBe(r.personIds[7]);

    const g1m = listCheckins(db, { milestone: "g1m", status: "answered" }).filter((c) => spring.has(c.person_id));
    expect(g1m).toHaveLength(8);
    expect(g1m.filter((c) => c.employed === "yes")).toHaveLength(6);
    // People 1–6 keep the same employer from g1m to g3m.
    for (const c of g3m.filter((x) => x.same_employer === 1)) {
      const first = g1m.find((x) => x.person_id === c.person_id)!;
      expect(first.employer_text).toBe(c.employer_text);
      expect(c.employer_id).not.toBeNull();
    }
  });

  it("gives the demo person a known employer from a legacy g1m", () => {
    const r = seedDemo(db, o);
    expect(r.demoPersonId).toBe(r.personIds[8]);
    expect(latestAnswered(db, r.demoPersonId)).toMatchObject({
      milestone: "g1m",
      employed: "yes",
      employer_text: "Sunrise Bakery",
      wage_cents: 2000,
      source: "legacy",
    });
    for (const id of r.personIds.slice(9)) expect(latestAnswered(db, id)).toBeUndefined();
  });

  it("only g6m is left for Spring and nothing fires today; the demo g3m is due in 2 days", () => {
    const r = seedDemo(db, o);
    const noon = (d: string) => new Date(`${d}T20:00:00.000Z`);
    generateMilestones(db, noon(today));
    expect(listCheckins(db, { status: "due" })).toEqual([]);
    for (const id of r.personIds.slice(0, 8)) {
      expect(listCheckins(db, { personId: id, milestone: "g6m" })[0]).toMatchObject({
        status: "skipped",
        skip_reason: "stale",
      });
    }
    generateMilestones(db, noon("2026-12-03"));
    const due = listCheckins(db, { status: "due" });
    expect(due.map((c) => [c.person_id, c.milestone])).toEqual(
      r.personIds.slice(8, 14).map((id) => [id, "g3m"]),
    );
  });

  it("with a demo phone, only the demo person is active", () => {
    const r = seedDemo(db, { ...o, demoPhone: "+14155550199" });
    const demo = getPerson(db, r.demoPersonId)!;
    expect(primaryChannel(db, demo.id)?.e164).toBe("+14155550199");
    expect(demo).toMatchObject({ lang: "es", status: "active" });
    for (const p of people()) {
      if (p.id === demo.id) continue;
      expect(["paused", "do_not_contact"]).toContain(p.status);
    }
    expect(getPerson(db, r.personIds[19]!)!.status).toBe("do_not_contact");
  });

  it("demoLang picks the demo person's language", () => {
    const r = seedDemo(db, { ...o, demoPhone: "+14155550199", demoLang: "en" });
    expect(getPerson(db, r.demoPersonId)!.lang).toBe("en");
  });

  it("refuses to seed twice", () => {
    seedDemo(db, o);
    expect(() => seedDemo(db, o)).toThrow(/already/);
  });
});
