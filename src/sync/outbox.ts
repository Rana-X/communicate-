/**
 * Sync queue (outbox table). Rows say "this local row needs pushing to <target>".
 * Airtable pushes are batched 10 records/call a few times a day; urgent rows go first.
 * The pushers (sync/airtable.ts, task sink drain) own batching and backoff; this is the queue.
 * See docs/design.md and docs/data-layer.md §2.
 */
import type { DatabaseSync } from "node:sqlite";
import type { OutboxRow } from "../db/types.js";

type Target = OutboxRow["target"];

/** Queue a row once. Re-enqueueing is a no-op, except it can upgrade the row to urgent. */
export function enqueue(
  db: DatabaseSync,
  target: Target,
  table: string,
  rowId: number,
  urgent = false,
): void {
  db.prepare(
    `INSERT INTO outbox(target, table_name, row_id, urgent) VALUES (?, ?, ?, ?)
     ON CONFLICT(target, table_name, row_id) DO UPDATE SET urgent = max(urgent, excluded.urgent)`,
  ).run(target, table, rowId, urgent ? 1 : 0);
}

/** Rows ready to push now (never tried, or retry time reached). Urgent first, then oldest. */
export function takeDue(db: DatabaseSync, target: Target, nowIso: string, limit: number): OutboxRow[] {
  return db
    .prepare(
      `SELECT id, target, table_name, row_id, urgent, attempts FROM outbox
       WHERE target = ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY urgent DESC, id ASC
       LIMIT ?`,
    )
    .all(target, nowIso, limit) as unknown as OutboxRow[];
}

/** Pushed: remove from the queue. */
export function ack(db: DatabaseSync, id: number): void {
  db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
}

/** Push failed: count the attempt and hold the row until nextAttemptAt. */
export function fail(db: DatabaseSync, id: number, error: string, nextAttemptAt: string): void {
  db.prepare(
    "UPDATE outbox SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?",
  ).run(error, nextAttemptAt, id);
}
