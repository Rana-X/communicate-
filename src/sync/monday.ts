/**
 * monday.com TaskSink: one board ("Alumni Bot · Tasks"), one item per task.
 * TODO: implement. See docs/design.md §4a.
 *
 * API facts (checked 2026-11-27, developer.monday.com):
 * - POST https://api.monday.com/v2, GraphQL. Header `Authorization: <personal API token>`
 *   (no "Bearer"); optional `API-Version` header to pin a version. The token acts as the
 *   user who owns it (their permissions, their name on notifications): use a staff-owned
 *   account, never a volunteer's.
 * - Limits: Free plan 200 calls/day, Basic/Standard 1,000, Pro 10,000 (resets 00:00 UTC);
 *   complexity 1M points/min on free/NGO accounts. Count calls in sync_state
 *   ('monday_calls:YYYY-MM-DD') and stop at MONDAY_DAILY_CALL_BUDGET.
 * - push        -> create_item(board_id, item_name, column_values: JSON string)
 *                  or change_multiple_column_values when tasks.external_id is set.
 * - notify      -> create_notification(user_id, target_id: <item id>, target_type: Project, text)
 *                  per id in MONDAY_NOTIFY_USER_IDS. Bell + email per the user's settings.
 * - pullUpdates -> boards(ids) { items_page(limit: 100) { cursor items { id updated_at
 *                  column_values(ids: ["status", "decision"]) { id text } } } }
 *                  One call per poll for <= 100 open items. Poll every 15 min, 8am-7pm PT.
 * - Webhooks (create_webhook) need a public URL that answers a challenge. The Mac has none,
 *   so we poll.
 *
 * Board columns (create by hand once, ids go in config): status (Open/Done/Dismissed),
 * decision (Approve/Reject, used by intro_approve), type, priority, person link, local id.
 */
import type { TaskOut, TaskSink, TaskUpdate } from "./taskSink.js";

export class MondayTaskSink implements TaskSink {
  readonly kind = "monday" as const;

  constructor(
    private readonly cfg: { token: string; boardId: string; notifyUserIds: readonly string[] },
  ) {}

  async push(_task: TaskOut): Promise<{ externalId: string }> {
    throw new Error(`MondayTaskSink.push not implemented (board ${this.cfg.boardId})`);
  }

  async notify(_externalId: string, _text: string): Promise<void> {
    throw new Error("MondayTaskSink.notify not implemented");
  }

  async pullUpdates(_sinceIso: string): Promise<TaskUpdate[]> {
    throw new Error("MondayTaskSink.pullUpdates not implemented");
  }
}
