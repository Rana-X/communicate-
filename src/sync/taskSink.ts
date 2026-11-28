/**
 * Where staff see and resolve tasks (lost_job, needs_help, review, intro_approve, gift_card, ...).
 *
 * The local `tasks` table is the truth. A TaskSink only displays a task and reports back
 * what staff did with it. Swap sinks with TASK_SINK=console|monday|airtable.
 * Decision and reasoning: docs/design.md §4a.
 *
 * Privacy contract for every sink: first name + task type + a link to the person's Airtable
 * record. Never phone numbers, raw message text, wages, or case-manager org.
 */
export type TaskType =
  | "lost_job"
  | "needs_help"
  | "review"
  | "intro_approve"
  | "wrong_number"
  | "sync_error"
  | "system"
  /** After an answered check-in: staff send the gift card. The bot never touches money or gift-card fields. */
  | "gift_card";

export interface TaskOut {
  /** tasks.id — the sink stores it so a retried push is an update, not a duplicate. */
  localId: number;
  type: TaskType;
  priority: "urgent" | "normal" | "low";
  /** Short staff-facing title, e.g. "Maria (Fall 2026) says she lost her job". */
  title: string;
  note?: string;
  /** Deep link to the person's Airtable record, if known. */
  personUrl?: string;
  createdAt: string;
}

export interface TaskUpdate {
  externalId: string;
  status: "open" | "done" | "dismissed";
  /** intro_approve only. */
  resolution?: "approved" | "rejected";
  /** Who changed it in the sink, for the audit trail. */
  by?: string;
}

export interface TaskSink {
  readonly kind: "console" | "monday" | "airtable";
  /** Create or update the staff-facing item. Must be idempotent on localId. */
  push(task: TaskOut): Promise<{ externalId: string }>;
  /** Tell a human now (urgent tasks, bot-is-broken alerts). Best effort. */
  notify(externalId: string, text: string): Promise<void>;
  /** Status changes staff made since `sinceIso`. Polled; we have no public URL for webhooks. */
  pullUpdates(sinceIso: string): Promise<TaskUpdate[]>;
}
