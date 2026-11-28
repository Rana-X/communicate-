import type { DatabaseSync } from "node:sqlite";
import type { ChannelRow, Lang, PersonRow, PersonStatus } from "../types.js";

const PERSON_COLS =
  "id, airtable_id, first_name, lang, lang_supported, tz, cohort_id, graduated_on, program_status, case_mgr_org, status";
const CHANNEL_COLS = "id, person_id, kind, e164, is_primary, active, fail_count";

// ---- cohorts ----

export function insertCohort(
  db: DatabaseSync,
  c: { name: string; graduatedOn?: string; airtableId?: string },
): number {
  const r = db
    .prepare("INSERT INTO cohorts(name, graduated_on, airtable_id) VALUES (?, ?, ?)")
    .run(c.name, c.graduatedOn ?? null, c.airtableId ?? null);
  return Number(r.lastInsertRowid);
}

export function findCohortByName(db: DatabaseSync, name: string): number | null {
  const row = db.prepare("SELECT id FROM cohorts WHERE name = ? ORDER BY id LIMIT 1").get(name) as
    | { id: number }
    | undefined;
  return row?.id ?? null;
}

// ---- employers ----

export function insertEmployer(
  db: DatabaseSync,
  e: { name: string; airtableId?: string; partnershipLevel?: string; leadsOk?: boolean },
): number {
  const r = db
    .prepare(
      "INSERT INTO employers(name, airtable_id, partnership_level, leads_ok) VALUES (?, ?, ?, ?)",
    )
    .run(e.name, e.airtableId ?? null, e.partnershipLevel ?? null, e.leadsOk === false ? 0 : 1);
  return Number(r.lastInsertRowid);
}

export function findEmployerByName(db: DatabaseSync, name: string): number | null {
  const row = db
    .prepare("SELECT id FROM employers WHERE name = ? ORDER BY id LIMIT 1")
    .get(name) as { id: number } | undefined;
  return row?.id ?? null;
}

/** All employers, for exact-name matching (data-layer §6). */
export function listPartners(db: DatabaseSync): { id: number; name: string }[] {
  return db.prepare("SELECT id, name FROM employers ORDER BY id").all() as unknown as {
    id: number;
    name: string;
  }[];
}

// ---- people ----

export function insertPerson(
  db: DatabaseSync,
  p: {
    firstName: string;
    lang?: Lang;
    langSupported?: boolean;
    tz?: string;
    cohortId?: number;
    graduatedOn?: string;
    programStatus?: "graduate" | "other";
    airtableId?: string;
    caseMgrOrg?: string;
    status?: PersonStatus;
  },
  at: string,
): number {
  const r = db
    .prepare(
      `INSERT INTO people(first_name, lang, lang_supported, tz, cohort_id, graduated_on,
         program_status, airtable_id, case_mgr_org, status, created_at, updated_at)
       VALUES (?, ?, ?, coalesce(?, 'America/Los_Angeles'), ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      p.firstName,
      p.lang ?? "en",
      p.langSupported === false ? 0 : 1,
      p.tz ?? null,
      p.cohortId ?? null,
      p.graduatedOn ?? null,
      p.programStatus ?? null,
      p.airtableId ?? null,
      p.caseMgrOrg ?? null,
      p.status ?? "active",
      at,
      at,
    );
  return Number(r.lastInsertRowid);
}

export function getPerson(db: DatabaseSync, id: number): PersonRow | undefined {
  return db.prepare(`SELECT ${PERSON_COLS} FROM people WHERE id = ?`).get(id) as unknown as
    | PersonRow
    | undefined;
}

export function findPersonByAirtableId(db: DatabaseSync, airtableId: string): PersonRow | undefined {
  return db
    .prepare(`SELECT ${PERSON_COLS} FROM people WHERE airtable_id = ?`)
    .get(airtableId) as unknown as PersonRow | undefined;
}

export function setPersonStatus(db: DatabaseSync, id: number, status: PersonStatus, at: string): void {
  db.prepare("UPDATE people SET status = ?, updated_at = ? WHERE id = ?").run(status, at, id);
}

// ---- contact channels ----

/**
 * Add a number as the person's primary channel. Numbers are never overwritten: the current
 * primary is deactivated first. All-or-nothing, so a number already active for someone else
 * throws and leaves the old primary in place.
 */
export function addChannel(
  db: DatabaseSync,
  personId: number,
  e164: string,
  at: string,
  opts: { kind?: "imessage" | "sms"; source?: string } = {},
): number {
  return inSavepoint(db, "add_channel", () => {
    db.prepare(
      `UPDATE contact_channels SET active = 0, deactivated_at = ?
       WHERE person_id = ? AND active = 1 AND is_primary = 1`,
    ).run(at, personId);
    const r = db
      .prepare(
        `INSERT INTO contact_channels(person_id, kind, e164, is_primary, active, source, created_at)
         VALUES (?, ?, ?, 1, 1, ?, ?)`,
      )
      .run(personId, opts.kind ?? "imessage", e164, opts.source ?? null, at);
    return Number(r.lastInsertRowid);
  });
}

export function deactivateChannel(db: DatabaseSync, channelId: number, at: string): void {
  db.prepare("UPDATE contact_channels SET active = 0, deactivated_at = ? WHERE id = ?").run(
    at,
    channelId,
  );
}

export function primaryChannel(db: DatabaseSync, personId: number): ChannelRow | undefined {
  return db
    .prepare(
      `SELECT ${CHANNEL_COLS} FROM contact_channels
       WHERE person_id = ? AND active = 1 AND is_primary = 1`,
    )
    .get(personId) as unknown as ChannelRow | undefined;
}

/** Inbound routing: the person an active number belongs to. */
export function findPersonByNumber(db: DatabaseSync, e164: string): PersonRow | undefined {
  const cols = PERSON_COLS.split(", ")
    .map((c) => `p.${c}`)
    .join(", ");
  return db
    .prepare(
      `SELECT ${cols} FROM people p
       JOIN contact_channels c ON c.person_id = p.id
       WHERE c.e164 = ? AND c.active = 1`,
    )
    .get(e164) as unknown as PersonRow | undefined;
}

/** Run fn atomically. SAVEPOINT nests inside a caller's transaction, unlike BEGIN. */
function inSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const out = fn();
    db.exec(`RELEASE ${name}`);
    return out;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw err;
  }
}
