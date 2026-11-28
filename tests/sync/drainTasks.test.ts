import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { recordConsent } from "../../src/compliance/consent.js";
import { ensureCheckin, insertAnsweredCheckin } from "../../src/db/repos/checkins.js";
import { addChannel, insertCohort, insertPerson } from "../../src/db/repos/people.js";
import { getTask, listTasks, openTask } from "../../src/db/repos/tasks.js";
import { handleInbound, startCheckin } from "../../src/fsm/engine.js";
import type { ExtractFn } from "../../src/nlu/index.js";
import { ConsoleTaskSink } from "../../src/sync/consoleSink.js";
import { drainTaskOutbox, makeTaskSink, taskTitle } from "../../src/sync/drainTasks.js";
import { MondayBudgetError, MondayTaskSink } from "../../src/sync/monday.js";
import { enqueue, takeDue } from "../../src/sync/outbox.js";
import type { TaskOut, TaskSink, TaskUpdate } from "../../src/sync/taskSink.js";
import { FakeClock } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";
import { makeDeps } from "../helpers/fixtures.js";

class RecordingSink implements TaskSink {
  readonly kind = "console" as const;
  pushed: TaskOut[] = [];
  notified: { externalId: string; text: string }[] = [];
  failPush: Error | null = null;
  failNotify: Error | null = null;
  async push(task: TaskOut) {
    if (this.failPush) throw this.failPush;
    this.pushed.push(task);
    return { externalId: `ext-${task.localId}` };
  }
  async notify(externalId: string, text: string) {
    if (this.failNotify) throw this.failNotify;
    this.notified.push({ externalId, text });
  }
  async pullUpdates(): Promise<TaskUpdate[]> {
    return [];
  }
}

let db: DatabaseSync;
let clock: FakeClock;
let sink: RecordingSink;

beforeEach(() => {
  db = testDb();
  clock = new FakeClock(T0);
  sink = new RecordingSink();
});

function person(o: { cohort?: string | null; caseMgrOrg?: string } = {}): number {
  const cohortId = o.cohort === null ? undefined : insertCohort(db, { name: o.cohort ?? "Summer 2026" });
  return insertPerson(
    db,
    { firstName: "Maria", lang: "en", graduatedOn: "2026-09-01", programStatus: "graduate", cohortId, caseMgrOrg: o.caseMgrOrg },
    "2026-09-01T18:00:00.000Z",
  );
}

function queueTask(personId: number | null, type: TaskOut["type"], priority: TaskOut["priority"], note = "n"): number {
  const { id } = openTask(db, { personId, type, priority, note }, T0);
  enqueue(db, "task_sink", "tasks", id, priority === "urgent");
  return id;
}

const outboxRows = () =>
  db.prepare("SELECT row_id, attempts, next_attempt_at, last_error FROM outbox WHERE target = 'task_sink'").all() as {
    row_id: number;
    attempts: number;
    next_attempt_at: string | null;
    last_error: string | null;
  }[];

describe("taskTitle", () => {
  it("uses first name, cohort and the task type only", () => {
    expect(taskTitle("lost_job", "Maria", "Summer 2026")).toBe("Maria (Summer 2026) says they lost their job");
    expect(taskTitle("needs_help", "Maria", "Summer 2026")).toBe("Maria (Summer 2026) may need help");
    expect(taskTitle("review", "Maria", "Summer 2026")).toBe("Review a reply from Maria (Summer 2026)");
    expect(taskTitle("intro_approve", "Maria", "Summer 2026")).toBe("Maria (Summer 2026) wants to meet another grad");
    expect(taskTitle("wrong_number", "Maria", "Summer 2026")).toBe("Wrong number for Maria (Summer 2026)");
    expect(taskTitle("sync_error", null, null)).toBe("Bot sync stopped");
    expect(taskTitle("system", null, null)).toBe("Bot notice");
  });

  it("says 'no cohort' when the cohort is missing", () => {
    expect(taskTitle("lost_job", "Maria", null)).toBe("Maria (no cohort) says they lost their job");
  });
});

describe("drainTaskOutbox", () => {
  it("pushes queued tasks once and notifies only urgent ones", async () => {
    const a = queueTask(person(), "lost_job", "urgent");
    const b = queueTask(person(), "review", "normal");
    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 2, notified: 1, failed: 0 });
    expect(sink.pushed.map((t) => t.localId)).toEqual([a, b]);
    expect(sink.pushed[0]).toMatchObject({
      localId: a,
      type: "lost_job",
      priority: "urgent",
      title: "Maria (Summer 2026) says they lost their job",
      createdAt: T0,
    });
    expect(sink.notified).toEqual([{ externalId: `ext-${a}`, text: "Maria (Summer 2026) says they lost their job" }]);
    expect(getTask(db, a)).toMatchObject({ sink: "console", external_id: `ext-${a}` });
    expect(outboxRows()).toEqual([]);

    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 0, notified: 0, failed: 0 });
    expect(sink.pushed).toHaveLength(2);
  });

  it("acks a task that already has an external id without pushing again", async () => {
    const a = queueTask(person(), "review", "normal");
    db.prepare("UPDATE tasks SET sink = 'console', external_id = 'x1' WHERE id = ?").run(a);
    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 0, notified: 0, failed: 0 });
    expect(sink.pushed).toEqual([]);
    expect(outboxRows()).toEqual([]);
  });

  it("never sends phone, wage, message text or case-manager org to the sink", async () => {
    const personId = person({ caseMgrOrg: "Org X" });
    addChannel(db, personId, "+14155550101", "2026-09-01T18:00:00.000Z", { source: "airtable" });
    recordConsent(db, { personId, type: "texts", granted: true, source: "text_reply" }, "2026-09-01T18:00:00.000Z");
    insertAnsweredCheckin(db, {
      personId,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-02T18:00:00.000Z",
      source: "legacy",
      patch: { employed: "yes", employer_text: "Sunrise Bakery", wage_cents: 2400, pay_basis: "hour" },
    });
    const extract: ExtractFn = async () => ({
      ok: true,
      json: "{}",
      extraction: {
        employed: "no",
        employer: null,
        job_title: null,
        wage_per_hour: null,
        hours_per_week: null,
        pay_basis: null,
        pay_amount: null,
        language: "es",
        needs_help: true,
        intent: "answer",
        confidence: 0.95,
      },
    });
    const deps = makeDeps(db, clock, { extract });
    const checkinId = ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })!;
    expect(await startCheckin(deps, checkinId)).toBe("started");
    await handleInbound(deps, { providerId: randomUUID(), from: "+14155550101", body: "perdí mi trabajo", receivedAt: clock.now() });
    expect(listTasks(db).some((t) => t.type === "lost_job")).toBe(true);

    const r = await drainTaskOutbox({ db, sink, clock });
    expect(r.pushed).toBeGreaterThan(0);
    const payload = JSON.stringify([sink.pushed, sink.notified]);
    for (const s of ["4155550101", "555-0101", "2400", "$24", "perdí", "Org X", "Sunrise"]) expect(payload).not.toContain(s);
  });

  it("backs off a failing push", async () => {
    const a = queueTask(person(), "lost_job", "urgent");
    sink.failPush = new Error("boom");
    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 0, notified: 0, failed: 1 });
    const [row] = outboxRows();
    expect(row).toMatchObject({ row_id: a, attempts: 1, last_error: "boom" });
    expect(row!.next_attempt_at! > T0).toBe(true);
    expect(row!.next_attempt_at).toBe("2026-12-01T18:01:00.000Z"); // 2^0 minutes
    expect(takeDue(db, "task_sink", T0, 10)).toEqual([]);
    expect(getTask(db, a)!.external_id).toBeNull();
  });

  it("stops at the monday budget and leaves rows queued untouched", async () => {
    queueTask(person(), "lost_job", "urgent");
    queueTask(person(), "review", "normal");
    sink.failPush = new MondayBudgetError("budget");
    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 0, notified: 0, failed: 0 });
    expect(outboxRows().map((r) => r.attempts)).toEqual([0, 0]);
    expect(takeDue(db, "task_sink", T0, 10)).toHaveLength(2);
  });

  it("an urgent task whose notify failed is notified on retry, not pushed twice", async () => {
    const a = queueTask(person(), "lost_job", "urgent");
    sink.failNotify = new Error("notify down");
    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 1, notified: 0, failed: 1 });
    expect(getTask(db, a)!.external_id).toBe(`ext-${a}`);
    sink.failNotify = null;
    clock.set("2026-12-01T18:05:00.000Z");
    expect(await drainTaskOutbox({ db, sink, clock })).toEqual({ pushed: 0, notified: 1, failed: 0 });
    expect(sink.pushed).toHaveLength(1);
    expect(sink.notified).toHaveLength(1);
    expect(outboxRows()).toEqual([]);
  });
});

describe("ConsoleTaskSink", () => {
  it("prints one line per task and returns a console id", async () => {
    let out = "";
    const w = new Writable({
      write(chunk, _enc, cb) {
        out += String(chunk);
        cb();
      },
    });
    const s = new ConsoleTaskSink(w);
    const r = await s.push({
      localId: 12,
      type: "lost_job",
      priority: "urgent",
      title: "Maria (Summer 2026) says they lost their job",
      createdAt: T0,
    });
    expect(r).toEqual({ externalId: "console-12" });
    expect(out).toMatch(/^\[task 12\] urgent lost_job — Maria \(Summer 2026\)/);
    expect(await s.pullUpdates(T0)).toEqual([]);
  });
});

describe("makeTaskSink", () => {
  const base = {
    TASK_SINK: "console" as const,
    MONDAY_API_TOKEN: "",
    MONDAY_BOARD_ID: "",
    MONDAY_NOTIFY_USER_IDS: [] as string[],
    MONDAY_DAILY_CALL_BUDGET: 150,
  };

  it("builds the console sink by default", () => {
    expect(makeTaskSink(base, { db, clock })).toBeInstanceOf(ConsoleTaskSink);
  });

  it("builds the monday sink from env", () => {
    const s = makeTaskSink({ ...base, TASK_SINK: "monday", MONDAY_API_TOKEN: "t", MONDAY_BOARD_ID: "1" }, { db, clock });
    expect(s).toBeInstanceOf(MondayTaskSink);
    expect(s.kind).toBe("monday");
  });

  it("airtable is a later plan", () => {
    expect(() => makeTaskSink({ ...base, TASK_SINK: "airtable" }, { db, clock })).toThrow("TASK_SINK=airtable is in a later plan");
  });
});
