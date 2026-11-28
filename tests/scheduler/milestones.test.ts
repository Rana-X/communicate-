import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { ensureCheckin, listCheckins } from "../../src/db/repos/checkins.js";
import { insertPerson, setPersonStatus } from "../../src/db/repos/people.js";
import type { CheckinRow } from "../../src/db/types.js";
import { generateMilestones, milestoneDue } from "../../src/scheduler/milestones.js";
import { T0, testDb } from "../helpers/db.js";

/** Noon PST on a local date, so the local date is unambiguous. */
const noon = (date: string) => new Date(`${date}T20:00:00.000Z`);

let db: DatabaseSync;
beforeEach(() => {
  db = testDb();
});

function grad(graduatedOn: string | undefined, o: { programStatus?: "graduate" | "other"; langSupported?: boolean } = {}) {
  return insertPerson(
    db,
    { firstName: "Test", graduatedOn, programStatus: o.programStatus ?? "graduate", langSupported: o.langSupported },
    T0,
  );
}

const rows = (personId: number) => listCheckins(db, { personId });
const byMilestone = (personId: number) =>
  Object.fromEntries(rows(personId).map((r) => [r.milestone, r])) as Partial<Record<string, CheckinRow>>;

describe("milestoneDue", () => {
  it("g3m is due 3 calendar months after End Date, clamped", () => {
    expect(milestoneDue("2026-08-31", "g3m")).toBe("2026-11-30");
    expect(milestoneDue("2026-09-01", "g1y")).toBe("2027-09-01");
    expect(milestoneDue("2026-01-31", "g1m")).toBe("2026-02-28");
  });
});

describe("generateMilestones", () => {
  it("creates g3m on its due date and not before", () => {
    const p = grad("2026-09-01");
    const r1 = generateMilestones(db, noon("2026-11-30"));
    let m = byMilestone(p);
    expect(m.g3m).toBeUndefined();
    expect(m.g1m).toMatchObject({ status: "skipped", skip_reason: "stale", due_on: "2026-10-01" });
    expect(r1).toMatchObject({ created: 1, stale: 1 });

    const r2 = generateMilestones(db, noon("2026-12-01"));
    m = byMilestone(p);
    expect(m.g3m).toMatchObject({ status: "due", due_on: "2026-12-01" });
    expect(r2.created).toBe(1);
  });

  it("uses the person's local date, not UTC", () => {
    const p = grad("2026-09-01");
    // 2026-12-01T05:00Z is still Nov 30 in Los Angeles.
    generateMilestones(db, new Date("2026-12-01T05:00:00.000Z"));
    expect(byMilestone(p).g3m).toBeUndefined();
  });

  it("first import never fires a backlog", () => {
    const p = grad("2025-10-27"); // 13 months before 2026-11-27
    const r = generateMilestones(db, noon("2026-11-27"));
    const m = byMilestone(p);
    expect(m.g1m).toMatchObject({ status: "skipped", skip_reason: "stale" });
    expect(m.g3m).toMatchObject({ status: "skipped", skip_reason: "stale" });
    expect(m.g6m).toMatchObject({ status: "skipped", skip_reason: "stale" });
    expect(m.g1y).toMatchObject({ status: "due", due_on: "2026-10-27" }); // 31 days late, < 60
    expect(r).toMatchObject({ created: 4, stale: 3, superseded: 0 });
  });

  it("a check-in exactly at its stale limit is still due; one day later it is stale", () => {
    const p = grad("2026-09-01"); // g1m due 2026-10-01, stale after 14 days
    generateMilestones(db, noon("2026-10-15"));
    expect(byMilestone(p).g1m?.status).toBe("due");
    generateMilestones(db, noon("2026-10-16"));
    expect(byMilestone(p).g1m).toMatchObject({ status: "skipped", skip_reason: "stale" });
  });

  it("two milestones due at once: latest wins, older superseded", () => {
    const p = grad("2026-09-01");
    ensureCheckin(db, { personId: p, milestone: "g1m", dueOn: "2026-11-30" });
    ensureCheckin(db, { personId: p, milestone: "g3m", dueOn: "2026-12-01" });
    const r = generateMilestones(db, noon("2026-12-01"));
    const m = byMilestone(p);
    expect(m.g1m).toMatchObject({ status: "skipped", skip_reason: "superseded" });
    expect(m.g3m?.status).toBe("due");
    expect(r).toMatchObject({ created: 0, superseded: 1 });
  });

  it("staff already filled their column -> skipped staff_done", () => {
    const p = grad("2026-09-01");
    const seen: [number, string][] = [];
    const r = generateMilestones(db, noon("2026-12-01"), {
      staffDone: (personId, m) => {
        seen.push([personId, m]);
        return m === "g3m";
      },
    });
    expect(byMilestone(p).g3m).toMatchObject({ status: "skipped", skip_reason: "staff_done" });
    expect(r).toMatchObject({ created: 2, staffDone: 1 });
    expect(seen).toContainEqual([p, "g3m"]);
  });

  it("no bot check-ins for unsupported languages", () => {
    const p = grad("2026-09-01", { langSupported: false });
    const r = generateMilestones(db, noon("2026-12-01"));
    const m = byMilestone(p);
    expect(m.g1m).toMatchObject({ status: "skipped", skip_reason: "language" });
    expect(m.g3m).toMatchObject({ status: "skipped", skip_reason: "language" });
    expect(r).toMatchObject({ language: 2, stale: 0 });
  });

  it("non-graduates, people without End Date and erased people get nothing", () => {
    const other = grad("2026-09-01", { programStatus: "other" });
    const noDate = grad(undefined);
    const erased = grad("2026-09-01");
    setPersonStatus(db, erased, "erased", T0);
    const r = generateMilestones(db, noon("2026-12-01"));
    expect(rows(other)).toEqual([]);
    expect(rows(noDate)).toEqual([]);
    expect(rows(erased)).toEqual([]);
    expect(r.created).toBe(0);
  });

  it("still schedules for paused people (consent and status are checked at send time)", () => {
    const p = grad("2026-09-01");
    setPersonStatus(db, p, "paused", T0);
    generateMilestones(db, noon("2026-12-01"));
    expect(byMilestone(p).g3m?.status).toBe("due");
  });

  it("leaves sent and answered check-ins alone", () => {
    const p = grad("2026-09-01");
    const id = ensureCheckin(db, { personId: p, milestone: "g1m", dueOn: "2026-10-01" })!;
    db.prepare("UPDATE checkins SET status = 'sent' WHERE id = ?").run(id);
    generateMilestones(db, noon("2026-12-01"));
    expect(byMilestone(p).g1m?.status).toBe("sent");
  });

  it("is idempotent", () => {
    grad("2026-09-01");
    grad("2025-10-27");
    const now = noon("2026-12-01");
    expect(generateMilestones(db, now).created).toBeGreaterThan(0);
    expect(generateMilestones(db, now)).toEqual({ created: 0, stale: 0, superseded: 0, staffDone: 0, language: 0 });
  });
});
