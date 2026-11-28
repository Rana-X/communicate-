import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { State } from "../../fsm/states.js";
import type { ConversationKind, ConversationRow } from "../types.js";

const COLS =
  "id, person_id, kind, checkin_id, intro_id, state, ctx_json, nudges_sent, last_out_at, closed_at, close_reason, created_at";

/** Throws if the person already has an active conversation (one at a time, schema-enforced). */
export function openConversation(
  db: DatabaseSync,
  c: {
    personId: number;
    kind: ConversationKind;
    checkinId?: number;
    introId?: number;
    state: State;
    ctxJson?: string;
  },
  at: string,
): number {
  const r = db
    .prepare(
      `INSERT INTO conversations(person_id, kind, checkin_id, intro_id, state, ctx_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      c.personId,
      c.kind,
      c.checkinId ?? null,
      c.introId ?? null,
      c.state,
      c.ctxJson ?? "{}",
      at,
      at,
    );
  return Number(r.lastInsertRowid);
}

export function getConversation(db: DatabaseSync, id: number): ConversationRow | undefined {
  return db.prepare(`SELECT ${COLS} FROM conversations WHERE id = ?`).get(id) as unknown as
    | ConversationRow
    | undefined;
}

export function getActiveConversation(
  db: DatabaseSync,
  personId: number,
): ConversationRow | undefined {
  return db
    .prepare(`SELECT ${COLS} FROM conversations WHERE person_id = ? AND closed_at IS NULL`)
    .get(personId) as unknown as ConversationRow | undefined;
}

export function listOpenConversations(db: DatabaseSync): ConversationRow[] {
  return db
    .prepare(`SELECT ${COLS} FROM conversations WHERE closed_at IS NULL ORDER BY id`)
    .all() as unknown as ConversationRow[];
}

export function saveConversation(
  db: DatabaseSync,
  id: number,
  patch: { state?: State; ctxJson?: string; nudgesSent?: number; lastOutAt?: string },
  at: string,
): void {
  const sets: string[] = [];
  const args: SQLInputValue[] = [];
  if (patch.state !== undefined) (sets.push("state = ?"), args.push(patch.state));
  if (patch.ctxJson !== undefined) (sets.push("ctx_json = ?"), args.push(patch.ctxJson));
  if (patch.nudgesSent !== undefined) (sets.push("nudges_sent = ?"), args.push(patch.nudgesSent));
  if (patch.lastOutAt !== undefined) (sets.push("last_out_at = ?"), args.push(patch.lastOutAt));
  sets.push("updated_at = ?");
  args.push(at);
  db.prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
}

export function closeConversation(db: DatabaseSync, id: number, reason: string, at: string): void {
  db.prepare(
    // Already closed: keep the first close time and reason.
    "UPDATE conversations SET closed_at = ?, close_reason = ?, updated_at = ? WHERE id = ? AND closed_at IS NULL",
  ).run(at, reason, at, id);
}

/** Conversations of these kinds created at or after sinceIso (send rate cap). */
export function countStartedSince(
  db: DatabaseSync,
  sinceIso: string,
  kinds: ConversationKind[],
): number {
  if (kinds.length === 0) return 0;
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM conversations
       WHERE created_at >= ? AND kind IN (${kinds.map(() => "?").join(", ")})`,
    )
    .get(sinceIso, ...kinds) as { n: number };
  return row.n;
}
