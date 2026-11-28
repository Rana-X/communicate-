/**
 * Generate g1m / g3m / g6m / g1y check-ins from people.graduated_on (their `End Date`),
 * calendar months, clamped. Stale / superseded / staff_done / language rules.
 * See docs/data-layer.md §4 and docs/design.md §6a.
 *
 * Consent, status (paused, opted_out, do_not_contact) and the send window are NOT checked here:
 * canSend and tick decide at send time. This only decides which check-in is worth asking.
 */
import type { DatabaseSync } from "node:sqlite";
import { ensureCheckin, updateCheckin } from "../db/repos/checkins.js";
import type { CheckinRow, PersonRow } from "../db/types.js";
import {
  CHECKIN_MILESTONES,
  MILESTONE_MONTHS,
  STALE_AFTER_DAYS,
  type CheckinMilestone,
} from "../fsm/states.js";
import { addDays, addMonths } from "../util/clock.js";
import { localDate } from "./quietHours.js";

/** Local date the milestone falls due: graduation + N calendar months, clamped. */
export function milestoneDue(graduatedOn: string, m: CheckinMilestone): string {
  return addMonths(graduatedOn, MILESTONE_MONTHS[m]);
}

export interface MilestoneOpts {
  /** True when staff already filled that milestone's block in their Airtable. */
  staffDone?: (personId: number, m: CheckinMilestone) => boolean;
}

export interface MilestoneReport {
  created: number;
  stale: number;
  superseded: number;
  staffDone: number;
  language: number;
}

const isCheckinMilestone = (m: string): m is CheckinMilestone =>
  (CHECKIN_MILESTONES as readonly string[]).includes(m);

/** Idempotent: safe to run every tick. Counts only rows created or skipped by this run. */
export function generateMilestones(db: DatabaseSync, now: Date, o: MilestoneOpts = {}): MilestoneReport {
  const report: MilestoneReport = { created: 0, stale: 0, superseded: 0, staffDone: 0, language: 0 };
  const people = db
    .prepare(
      `SELECT id, tz, graduated_on, lang_supported FROM people
       WHERE program_status = 'graduate' AND graduated_on IS NOT NULL AND status <> 'erased'
       ORDER BY id`,
    )
    .all() as unknown as Pick<PersonRow, "id" | "tz" | "graduated_on" | "lang_supported">[];
  const dueRows = db.prepare(
    "SELECT id, milestone, due_on FROM checkins WHERE person_id = ? AND status = 'due' ORDER BY due_on, id",
  );

  db.exec("SAVEPOINT generate_milestones");
  try {
    for (const p of people) {
      const today = localDate(now, p.tz);

      // (1) Create every milestone that has come due.
      for (const m of CHECKIN_MILESTONES) {
        const dueOn = milestoneDue(p.graduated_on!, m);
        if (dueOn <= today && ensureCheckin(db, { personId: p.id, milestone: m, dueOn }) !== null) {
          report.created++;
        }
      }

      // (2) Skip `due` rows that should never be texted.
      const remaining: Pick<CheckinRow, "id" | "due_on">[] = [];
      for (const c of dueRows.all(p.id) as unknown as Pick<CheckinRow, "id" | "milestone" | "due_on">[]) {
        if (!isCheckinMilestone(c.milestone)) continue; // pulse: employer-side, not ours
        if (p.lang_supported === 0) {
          updateCheckin(db, c.id, { status: "skipped", skip_reason: "language" });
          report.language++;
        } else if (o.staffDone?.(p.id, c.milestone)) {
          updateCheckin(db, c.id, { status: "skipped", skip_reason: "staff_done" });
          report.staffDone++;
        } else if (today > addDays(c.due_on, STALE_AFTER_DAYS[c.milestone])) {
          updateCheckin(db, c.id, { status: "skipped", skip_reason: "stale" });
          report.stale++;
        } else {
          remaining.push(c);
        }
      }

      // (3) One ask per person: the latest due milestone wins (rows are sorted by due_on).
      const current = remaining.filter((c) => c.due_on <= today);
      for (const c of current.slice(0, -1)) {
        updateCheckin(db, c.id, { status: "skipped", skip_reason: "superseded" });
        report.superseded++;
      }
    }
    db.exec("RELEASE generate_milestones");
  } catch (err) {
    db.exec("ROLLBACK TO generate_milestones");
    db.exec("RELEASE generate_milestones");
    throw err;
  }
  return report;
}
