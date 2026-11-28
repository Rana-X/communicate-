/**
 * Task outbox drain: pushes queued `tasks` rows to the TaskSink, notifies on urgent ones.
 * Called by the app cycle after each tick. See docs/design.md §4a.
 *
 * Privacy: TaskOut carries only the task type, priority, a title built from first name + cohort,
 * and the staff note (which by contract holds no raw message text or phone numbers). Never
 * phone, wage, message text or case-manager org.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../config/env.js";
import { getState, setState } from "../db/repos/syncState.js";
import { getTask, setTaskExternal } from "../db/repos/tasks.js";
import type { TaskRow } from "../db/types.js";
import type { Clock } from "../util/clock.js";
import { ConsoleTaskSink } from "./consoleSink.js";
import { MondayBudgetError, MondayTaskSink } from "./monday.js";
import { ack, fail, takeDue } from "./outbox.js";
import type { TaskOut, TaskSink, TaskType } from "./taskSink.js";

const BATCH = 20;
const MAX_BACKOFF_MIN = 24 * 60;

/** Staff-facing title. First name + cohort + task type only; never an amount. */
export function taskTitle(type: TaskType, firstName: string | null, cohort: string | null): string {
  const who = `${firstName ?? "Someone"} (${cohort ?? "no cohort"})`;
  switch (type) {
    case "lost_job":
      return `${who} says they lost their job`;
    case "needs_help":
      return `${who} may need help`;
    case "review":
      return `Review a reply from ${who}`;
    case "intro_approve":
      return `${who} wants to meet another grad`;
    case "wrong_number":
      return `Wrong number for ${who}`;
    case "gift_card":
      return `Send ${who} the check-in gift card`;
    case "sync_error":
      return "Bot sync stopped";
    case "system":
      return "Bot notice";
    default: {
      const unhandled: never = type;
      throw new Error(`taskTitle: unknown task type ${String(unhandled)}`);
    }
  }
}

/** sync_state marker: this urgent task's notify went out (so a retry doesn't skip or repeat it). */
const notifiedKey = (taskId: number) => `task_notified:${taskId}`;

function personLabel(db: DatabaseSync, personId: number | null): { firstName: string | null; cohort: string | null } {
  if (personId === null) return { firstName: null, cohort: null };
  const row = db
    .prepare(
      `SELECT p.first_name AS firstName, c.name AS cohort
       FROM people p LEFT JOIN cohorts c ON c.id = p.cohort_id WHERE p.id = ?`,
    )
    .get(personId) as { firstName: string | null; cohort: string | null } | undefined;
  return { firstName: row?.firstName ?? null, cohort: row?.cohort ?? null };
}

function toTaskOut(db: DatabaseSync, t: TaskRow): TaskOut {
  const { firstName, cohort } = personLabel(db, t.person_id);
  const out: TaskOut = {
    localId: t.id,
    type: t.type,
    priority: t.priority,
    title: taskTitle(t.type, firstName, cohort),
    createdAt: t.created_at,
  };
  if (t.note) out.note = t.note;
  return out;
}

/**
 * Push due `task_sink` outbox rows (urgent first, max 20 per call).
 * - Task already pushed (external_id set) -> only a pending urgent notify, then ack.
 * - Else push -> setTaskExternal -> notify if urgent -> ack.
 * - MondayBudgetError -> stop; the remaining rows stay queued as they are.
 * - Any other error -> fail with backoff of 2^attempts minutes (capped at 24h).
 */
export async function drainTaskOutbox(d: {
  db: DatabaseSync;
  sink: TaskSink;
  clock: Clock;
}): Promise<{ pushed: number; notified: number; failed: number }> {
  const { db, sink, clock } = d;
  const now = clock.now();
  const counts = { pushed: 0, notified: 0, failed: 0 };

  for (const row of takeDue(db, "task_sink", now.toISOString(), BATCH)) {
    const task = row.table_name === "tasks" ? getTask(db, row.row_id) : undefined;
    if (!task) {
      ack(db, row.id); // nothing (left) to push
      continue;
    }
    try {
      const out = toTaskOut(db, task);
      let externalId = task.external_id;
      if (externalId === null) {
        externalId = (await sink.push(out)).externalId;
        setTaskExternal(db, task.id, sink.kind, externalId);
        counts.pushed++;
      }
      if (task.priority === "urgent" && getState(db, notifiedKey(task.id)) === undefined) {
        await sink.notify(externalId, out.title);
        setState(db, notifiedKey(task.id), now.toISOString());
        counts.notified++;
      }
      ack(db, row.id);
    } catch (err) {
      if (err instanceof MondayBudgetError) break;
      const minutes = Math.min(2 ** row.attempts, MAX_BACKOFF_MIN);
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      fail(db, row.id, msg, new Date(now.getTime() + minutes * 60_000).toISOString());
      counts.failed++;
    }
  }
  return counts;
}

/** Build the TaskSink named by TASK_SINK. Env is passed in (only app.ts reads env). */
export function makeTaskSink(
  env: Pick<Env, "TASK_SINK" | "MONDAY_API_TOKEN" | "MONDAY_BOARD_ID" | "MONDAY_NOTIFY_USER_IDS" | "MONDAY_DAILY_CALL_BUDGET">,
  deps: { db: DatabaseSync; clock: Clock; fetchFn?: typeof fetch },
): TaskSink {
  switch (env.TASK_SINK) {
    case "console":
      return new ConsoleTaskSink();
    case "monday":
      if (!env.MONDAY_API_TOKEN || !env.MONDAY_BOARD_ID) {
        throw new Error("TASK_SINK=monday needs MONDAY_API_TOKEN and MONDAY_BOARD_ID");
      }
      return new MondayTaskSink(
        { token: env.MONDAY_API_TOKEN, boardId: env.MONDAY_BOARD_ID, notifyUserIds: env.MONDAY_NOTIFY_USER_IDS },
        { db: deps.db, clock: deps.clock, dailyBudget: env.MONDAY_DAILY_CALL_BUDGET, fetchFn: deps.fetchFn },
      );
    case "airtable":
      throw new Error("TASK_SINK=airtable is in a later plan");
    default: {
      const unhandled: never = env.TASK_SINK;
      throw new Error(`unknown TASK_SINK ${String(unhandled)}`);
    }
  }
}
