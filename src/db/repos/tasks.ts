import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { TaskType } from "../../sync/taskSink.js";
import type { TaskRow } from "../types.js";

const COLS =
  "id, person_id, checkin_id, intro_id, type, priority, status, note, sink, external_id, created_at";

/**
 * Open a staff task. If the person already has an open task of this type, returns that one
 * (created: false) instead of stacking a duplicate. Person-less tasks are never deduped.
 */
export function openTask(
  db: DatabaseSync,
  t: {
    personId: number | null;
    type: TaskType;
    priority: "urgent" | "normal" | "low";
    note?: string;
    checkinId?: number;
    introId?: number;
  },
  at: string,
): { id: number; created: boolean } {
  const r = db
    .prepare(
      `INSERT INTO tasks(person_id, type, priority, note, checkin_id, intro_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(t.personId, t.type, t.priority, t.note ?? null, t.checkinId ?? null, t.introId ?? null, at);
  if (r.changes > 0) return { id: Number(r.lastInsertRowid), created: true };

  const existing = db
    .prepare("SELECT id FROM tasks WHERE person_id = ? AND type = ? AND status = 'open'")
    .get(t.personId, t.type) as { id: number } | undefined;
  if (!existing) throw new Error(`openTask: insert ignored but no open ${t.type} task found`);
  return { id: existing.id, created: false };
}

export function getTask(db: DatabaseSync, id: number): TaskRow | undefined {
  return db.prepare(`SELECT ${COLS} FROM tasks WHERE id = ?`).get(id) as unknown as
    | TaskRow
    | undefined;
}

export function listTasks(
  db: DatabaseSync,
  f: { status?: "open" | "done" | "dismissed"; type?: TaskType } = {},
): TaskRow[] {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (f.status !== undefined) (where.push("status = ?"), args.push(f.status));
  if (f.type !== undefined) (where.push("type = ?"), args.push(f.type));
  const sql = `SELECT ${COLS} FROM tasks${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id`;
  return db.prepare(sql).all(...args) as unknown as TaskRow[];
}

/** Record the sink's item id once pushed, so a retry updates instead of duplicating. */
export function setTaskExternal(db: DatabaseSync, id: number, sink: string, externalId: string): void {
  db.prepare("UPDATE tasks SET sink = ?, external_id = ? WHERE id = ?").run(sink, externalId, id);
}
