import type { DatabaseSync } from "node:sqlite";
import type { PlacementRow } from "../types.js";

/** Job history only: milestones count from people.graduated_on, never from a placement. */

const COLS =
  "id, person_id, employer_id, employer_text, role, started_on, ended_on, end_reason, wage_cents, source";

/** Throws if the person already has an open placement (close it first). */
export function openPlacement(
  db: DatabaseSync,
  p: {
    personId: number;
    employerId?: number;
    employerText?: string;
    role?: string;
    startedOn?: string;
    wageCents?: number;
    source: PlacementRow["source"];
    airtableId?: string;
  },
  at: string,
): number {
  const r = db
    .prepare(
      `INSERT INTO placements(person_id, employer_id, employer_text, role, started_on, wage_cents,
         source, airtable_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      p.personId,
      p.employerId ?? null,
      p.employerText ?? null,
      p.role ?? null,
      p.startedOn ?? null,
      p.wageCents ?? null,
      p.source,
      p.airtableId ?? null,
      at,
      at,
    );
  return Number(r.lastInsertRowid);
}

export function getOpenPlacement(db: DatabaseSync, personId: number): PlacementRow | undefined {
  return db
    .prepare(`SELECT ${COLS} FROM placements WHERE person_id = ? AND ended_on IS NULL`)
    .get(personId) as unknown as PlacementRow | undefined;
}

export function closePlacement(
  db: DatabaseSync,
  id: number,
  endedOn: string,
  reason: string,
  at: string,
): void {
  db.prepare(
    "UPDATE placements SET ended_on = ?, end_reason = ?, updated_at = ? WHERE id = ?",
  ).run(endedOn, reason, at, id);
}

/** The partner employer's name, else the employer as reported. */
export function employerName(db: DatabaseSync, p: PlacementRow): string | null {
  if (p.employer_id !== null) {
    const row = db.prepare("SELECT name FROM employers WHERE id = ?").get(p.employer_id) as
      | { name: string }
      | undefined;
    if (row) return row.name;
  }
  return p.employer_text;
}
