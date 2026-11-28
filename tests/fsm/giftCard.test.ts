import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureCheckin, getCheckin } from "../../src/db/repos/checkins.js";
import { getConversation } from "../../src/db/repos/conversations.js";
import { listTasks } from "../../src/db/repos/tasks.js";
import { handleInbound, startCheckin } from "../../src/fsm/engine.js";
import { runEffects } from "../../src/fsm/effects.js";
import { taskTitle } from "../../src/sync/drainTasks.js";
import { takeDue } from "../../src/sync/outbox.js";
import { FakeClock } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";
import { makeDeps, makePerson } from "../helpers/fixtures.js";

let db: DatabaseSync;
let clock: FakeClock;
let deps: ReturnType<typeof makeDeps>;

beforeEach(() => {
  db = testDb();
  clock = new FakeClock(T0);
  deps = makeDeps(db, clock);
});

const giftCards = () => listTasks(db, { type: "gift_card" });

describe("gift_card task", () => {
  it("an answered check-in opens one gift_card task", async () => {
    const { personId, phone } = makePerson(db);
    const id = ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })!;
    expect(await startCheckin(deps, id)).toBe("started");
    for (const b of ["yes", "$24", "pretty good", "3"]) {
      await handleInbound(deps, { providerId: randomUUID(), from: phone, body: b, receivedAt: clock.now() });
    }
    expect(getCheckin(db, id)!.status).toBe("answered");
    expect(giftCards()).toHaveLength(1);
    expect(giftCards()[0]).toMatchObject({ person_id: personId, checkin_id: id, priority: "low", status: "open" });
    const gc = giftCards()[0]!;
    expect(gc.note ?? "").not.toMatch(/\$|\d{2,}/); // never an amount
    const queued = takeDue(db, "task_sink", T0, 20).find((r) => r.row_id === gc.id);
    expect(queued).toMatchObject({ table_name: "tasks", urgent: 0 });

    // A second "answered" on the same check-in opens none, even once the first is done.
    db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(gc.id);
    const convId = (db.prepare("SELECT id FROM conversations WHERE checkin_id = ?").get(id) as { id: number }).id;
    await runEffects(deps, getConversation(db, convId)!, [{ type: "CHECKIN_STATUS", status: "answered" }]);
    expect(giftCards()).toHaveLength(1);
  });

  it("other check-in statuses open no gift_card task", async () => {
    const { personId } = makePerson(db);
    const id = ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })!;
    expect(await startCheckin(deps, id)).toBe("started");
    expect(getCheckin(db, id)!.status).toBe("sent");
    expect(giftCards()).toHaveLength(0);
  });

  it("the gift card title has no amount", () => {
    expect(taskTitle("gift_card", "Maria", "Summer 2026")).toBe("Send Maria (Summer 2026) the check-in gift card");
  });
});
