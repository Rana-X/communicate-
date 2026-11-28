import type { DatabaseSync } from "node:sqlite";

/** Store an inbound text. Returns null if providerId was already stored (duplicate delivery). */
export function insertInbound(
  db: DatabaseSync,
  m: { personId: number | null; conversationId: number | null; body: string; providerId: string; at: string },
): number | null {
  const r = db
    .prepare(
      `INSERT INTO messages(person_id, conversation_id, direction, body, provider_id, status, at)
       VALUES (?, ?, 'in', ?, ?, 'ok', ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(m.personId, m.conversationId, m.body, m.providerId, m.at);
  return r.changes > 0 ? Number(r.lastInsertRowid) : null;
}

/**
 * Reserve an outbound text BEFORE sending (status 'queued'). Returns null if dedupeKey exists:
 * the text was already sent or attempted, so a crash + restart never double-texts.
 */
export function reserveOutbound(
  db: DatabaseSync,
  m: {
    personId: number;
    conversationId: number | null;
    body: string;
    templateId: string;
    dedupeKey: string;
    at: string;
  },
): number | null {
  const r = db
    .prepare(
      `INSERT INTO messages(person_id, conversation_id, direction, body, template_id, dedupe_key, status, at)
       VALUES (?, ?, 'out', ?, ?, ?, 'queued', ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(m.personId, m.conversationId, m.body, m.templateId, m.dedupeKey, m.at);
  return r.changes > 0 ? Number(r.lastInsertRowid) : null;
}

export function markOutbound(db: DatabaseSync, id: number, status: "sent" | "failed"): void {
  db.prepare("UPDATE messages SET status = ? WHERE id = ?").run(status, id);
}

export function setLlmJson(db: DatabaseSync, id: number, json: string): void {
  db.prepare("UPDATE messages SET llm_json = ? WHERE id = ?").run(json, id);
}
