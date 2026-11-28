import type { DatabaseSync } from "node:sqlite";

/**
 * Open an intro request waiting for staff approval. Returns null if the requester already has
 * an open intro (one at a time, schema-enforced).
 */
export function openIntro(
  db: DatabaseSync,
  requesterId: number,
  expiresAt: string,
  at: string,
): number | null {
  const r = db
    .prepare(
      `INSERT INTO intros(requester_id, state, expires_at, created_at, updated_at)
       VALUES (?, 'awaiting_staff', ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(requesterId, expiresAt, at, at);
  return r.changes > 0 ? Number(r.lastInsertRowid) : null;
}
