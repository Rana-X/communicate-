/**
 * monday.com TaskSink: one board ("Alumni Bot · Tasks"), one item per task.
 * MVP: push (create_item) + notify (create_notification). pullUpdates is a later plan.
 * See docs/design.md §4a.
 *
 * API facts (checked 2026-11-27, developer.monday.com):
 * - POST https://api.monday.com/v2, GraphQL. Header `Authorization: <personal API token>`
 *   (no "Bearer"); optional `API-Version` header to pin a version. The token acts as the
 *   user who owns it (their permissions, their name on notifications): use a staff-owned
 *   account, never a volunteer's.
 * - Limits: Free plan 200 calls/day, Basic/Standard 1,000, Pro 10,000 (resets 00:00 UTC);
 *   complexity 1M points/min on free/NGO accounts. Count calls in sync_state
 *   ('monday_calls:YYYY-MM-DD') and stop at MONDAY_DAILY_CALL_BUDGET.
 * - push        -> create_item(board_id, item_name, column_values: JSON string).
 *                  Idempotency lives in drainTaskOutbox: a task with tasks.external_id is never
 *                  pushed again.
 * - notify      -> create_notification(user_id, target_id: <item id>, target_type: Project, text)
 *                  per id in MONDAY_NOTIFY_USER_IDS. Bell + email per the user's settings.
 * - pullUpdates -> (later plan) boards(ids) { items_page(limit: 100) { cursor items { id updated_at
 *                  column_values(ids: ["status", "decision"]) { id text } } } }
 *                  One call per poll for <= 100 open items. Poll every 15 min, 8am-7pm PT.
 * - Webhooks (create_webhook) need a public URL that answers a challenge. The Mac has none,
 *   so we poll.
 *
 * Board columns (create by hand once, ids go in src/config/mondayMap.ts): status
 * (Open/Done/Dismissed), decision (Approve/Reject, used by intro_approve), type, priority, local id.
 *
 * Privacy: the item name is the task title (first name + cohort + task type). The note is never
 * sent. No phone numbers, wages, message text or case-manager org.
 */
import type { DatabaseSync } from "node:sqlite";
import { mondayMap } from "../config/mondayMap.js";
import { getState, incrCounter } from "../db/repos/syncState.js";
import type { Clock } from "../util/clock.js";
import type { TaskOut, TaskSink, TaskUpdate } from "./taskSink.js";

export const MONDAY_API_URL = "https://api.monday.com/v2";

/** Today's monday call budget is spent. The caller stops and leaves work queued. */
export class MondayBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MondayBudgetError";
  }
}

const CREATE_ITEM =
  "mutation ($board: ID!, $name: String!, $cols: JSON!) { create_item (board_id: $board, item_name: $name, column_values: $cols) { id } }";
const CREATE_NOTIFICATION =
  "mutation ($user: ID!, $target: ID!, $text: String!) { create_notification (user_id: $user, target_id: $target, target_type: Project, text: $text) { id } }";

export interface MondayDeps {
  db: DatabaseSync;
  clock: Clock;
  dailyBudget: number;
  fetchFn?: typeof fetch;
}

export class MondayTaskSink implements TaskSink {
  readonly kind = "monday" as const;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly cfg: { token: string; boardId: string; notifyUserIds: readonly string[] },
    private readonly deps: MondayDeps,
  ) {
    this.fetchFn = deps.fetchFn ?? fetch;
  }

  async push(task: TaskOut): Promise<{ externalId: string }> {
    const c = mondayMap.columns;
    const cols = JSON.stringify({
      [c.status]: { label: mondayMap.statusLabels.open },
      [c.type]: task.type,
      [c.priority]: task.priority,
      [c.localId]: String(task.localId),
    });
    const data = (await this.call(CREATE_ITEM, { board: this.cfg.boardId, name: task.title, cols })) as {
      create_item?: { id?: string | number };
    };
    const id = data.create_item?.id;
    if (id === undefined || id === null) throw new Error("monday create_item returned no item id");
    return { externalId: String(id) };
  }

  async notify(externalId: string, text: string): Promise<void> {
    for (const user of this.cfg.notifyUserIds) {
      await this.call(CREATE_NOTIFICATION, { user, target: externalId, text });
    }
  }

  async pullUpdates(_sinceIso: string): Promise<TaskUpdate[]> {
    throw new Error("MondayTaskSink.pullUpdates is in a later plan");
  }

  /** One GraphQL call: budget check + count, POST, then unwrap `data` or throw on `errors`. */
  private async call(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const key = `monday_calls:${this.deps.clock.now().toISOString().slice(0, 10)}`;
    const used = Number(getState(this.deps.db, key) ?? "0");
    if (used >= this.deps.dailyBudget) {
      throw new MondayBudgetError(`monday daily call budget reached (${used}/${this.deps.dailyBudget})`);
    }
    incrCounter(this.deps.db, key);

    const res = await this.fetchFn(MONDAY_API_URL, {
      method: "POST",
      headers: { Authorization: this.cfg.token, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`monday HTTP ${res.status}`);
    const body = (await res.json()) as { data?: unknown; errors?: { message?: string }[]; error_message?: string };
    if (body.errors && body.errors.length > 0) {
      throw new Error(`monday GraphQL error: ${body.errors.map((e) => e.message ?? "unknown").join("; ")}`);
    }
    if (body.error_message) throw new Error(`monday error: ${body.error_message}`);
    if (body.data === undefined || body.data === null) throw new Error("monday response had no data");
    return body.data;
  }
}
