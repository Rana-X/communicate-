import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CheckinMilestone } from "../../fsm/states.js";
import type {
  CheckinRow,
  CheckinStatus,
  Milestone,
  ReviewReason,
  WritebackStatus,
} from "../types.js";

/** Columns a patch may set. review_reasons is JSON-encoded on write. */
export type CheckinPatchRow = Partial<
  Omit<CheckinRow, "id" | "person_id" | "milestone" | "due_on" | "review_reasons">
> & { review_reasons?: ReviewReason[] };

const PATCHABLE = new Set<string>([
  "placement_id",
  "status",
  "skip_reason",
  "employed",
  "same_employer",
  "employer_id",
  "employer_text",
  "job_title",
  "wage_cents",
  "pay_basis",
  "pay_amount_cents",
  "hours_per_week",
  "ft_pt",
  "job_started_on",
  "job_started_precision",
  "needs_help",
  "confidence",
  "needs_review",
  "review_reasons",
  "source",
  "staff_employed",
  "staff_wage_cents",
  "staff_decision",
  "staff_decided_at",
  "writeback_status",
  "written_back_at",
  "airtable_id",
  "sent_at",
  "answered_at",
]);

/** Patch -> [column, value] pairs. Skips undefined; refuses unknown keys (they become SQL). */
function patchEntries(patch: CheckinPatchRow): [string, SQLInputValue][] {
  const out: [string, SQLInputValue][] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (!PATCHABLE.has(key)) throw new Error(`updateCheckin: unknown column ${key}`);
    out.push([key, key === "review_reasons" ? JSON.stringify(value) : (value as SQLInputValue)]);
  }
  return out;
}

/** Schedule a check-in. Returns null if (person, milestone) already exists (pulse may repeat). */
export function ensureCheckin(
  db: DatabaseSync,
  c: { personId: number; milestone: Milestone; dueOn: string; placementId?: number },
): number | null {
  // ON CONFLICT DO NOTHING, not INSERT OR IGNORE: OR IGNORE would also swallow CHECK failures.
  const r = db
    .prepare(
      `INSERT INTO checkins(person_id, milestone, due_on, placement_id) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(c.personId, c.milestone, c.dueOn, c.placementId ?? null);
  return r.changes > 0 ? Number(r.lastInsertRowid) : null;
}

/** An already-answered check-in (demo seed, legacy import). Throws if the milestone exists. */
export function insertAnsweredCheckin(
  db: DatabaseSync,
  c: {
    personId: number;
    milestone: CheckinMilestone;
    dueOn: string;
    answeredAt: string;
    source: "text" | "legacy" | "staff";
    patch: CheckinPatchRow;
  },
): number {
  const entries = patchEntries({
    ...c.patch,
    status: "answered",
    answered_at: c.answeredAt,
    source: c.source,
  });
  const cols = ["person_id", "milestone", "due_on", ...entries.map(([k]) => k)];
  const values: SQLInputValue[] = [c.personId, c.milestone, c.dueOn, ...entries.map(([, v]) => v)];
  const r = db
    .prepare(`INSERT INTO checkins(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...values);
  return Number(r.lastInsertRowid);
}

export function getCheckin(db: DatabaseSync, id: number): CheckinRow | undefined {
  return db.prepare("SELECT * FROM checkins WHERE id = ?").get(id) as unknown as
    | CheckinRow
    | undefined;
}

export function listCheckins(
  db: DatabaseSync,
  f: { status?: CheckinStatus; personId?: number; milestone?: Milestone; writeback?: WritebackStatus },
): CheckinRow[] {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (f.status !== undefined) (where.push("status = ?"), args.push(f.status));
  if (f.personId !== undefined) (where.push("person_id = ?"), args.push(f.personId));
  if (f.milestone !== undefined) (where.push("milestone = ?"), args.push(f.milestone));
  if (f.writeback !== undefined) (where.push("writeback_status = ?"), args.push(f.writeback));
  const sql = `SELECT * FROM checkins${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id`;
  return db.prepare(sql).all(...args) as unknown as CheckinRow[];
}

/** The person's most recently answered check-in (by answered_at). */
export function latestAnswered(db: DatabaseSync, personId: number): CheckinRow | undefined {
  return db
    .prepare(
      `SELECT * FROM checkins WHERE person_id = ? AND status = 'answered'
       ORDER BY answered_at DESC, id DESC LIMIT 1`,
    )
    .get(personId) as unknown as CheckinRow | undefined;
}

export function updateCheckin(db: DatabaseSync, id: number, patch: CheckinPatchRow): void {
  const entries = patchEntries(patch);
  if (entries.length === 0) return;
  db.prepare(`UPDATE checkins SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
    ...entries.map(([, v]) => v),
    id,
  );
}
