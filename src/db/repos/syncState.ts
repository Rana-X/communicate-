import type { DatabaseSync } from "node:sqlite";

/** Cursors, counters and pins (e.g. 'imessage_cursor', 'airtable_calls:2026-11'). */

export function getState(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setState(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    "INSERT INTO sync_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/** Atomically add `by` (default 1) to a counter that starts at 0. Returns the new value. */
export function incrCounter(db: DatabaseSync, key: string, by = 1): number {
  if (!Number.isInteger(by)) throw new Error(`incrCounter: by must be an integer, got ${by}`);
  // node:sqlite binds JS numbers as REAL; cast so the stored text stays '3', not '3.0'.
  const row = db
    .prepare(
      `INSERT INTO sync_state(key, value) VALUES (?, CAST(CAST(? AS INTEGER) AS TEXT))
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + CAST(? AS INTEGER) AS TEXT)
       RETURNING value`,
    )
    .get(key, by, by) as { value: string };
  return Number(row.value);
}
