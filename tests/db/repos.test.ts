import { beforeEach, describe, expect, it } from "vitest";
import { listCheckins, updateCheckin, ensureCheckin } from "../../src/db/repos/checkins.js";
import {
  closeConversation,
  countStartedSince,
  getActiveConversation,
  getConversation,
  listOpenConversations,
  openConversation,
  saveConversation,
} from "../../src/db/repos/conversations.js";
import { markOutbound, reserveOutbound, setLlmJson } from "../../src/db/repos/messages.js";
import {
  findCohortByName,
  findEmployerByName,
  findPersonByAirtableId,
  getPerson,
  insertCohort,
  insertEmployer,
  insertPerson,
  listPartners,
  setPersonStatus,
} from "../../src/db/repos/people.js";
import { employerName, getOpenPlacement, openPlacement } from "../../src/db/repos/placements.js";
import { getState, incrCounter, setState } from "../../src/db/repos/syncState.js";
import { getTask, listTasks, openTask, setTaskExternal } from "../../src/db/repos/tasks.js";
import { ack, enqueue, fail, takeDue } from "../../src/sync/outbox.js";
import { T0, testDb } from "../helpers/db.js";

type Db = ReturnType<typeof testDb>;

describe("outbox", () => {
  let db: Db;
  beforeEach(() => {
    db = testDb();
  });

  it("outbox takeDue returns urgent first and skips future retries", () => {
    enqueue(db, "airtable", "checkins", 1);
    enqueue(db, "airtable", "checkins", 2, true);
    enqueue(db, "airtable", "checkins", 3);
    const c = takeDue(db, "airtable", T0, 10).find((r) => r.row_id === 3)!;
    fail(db, c.id, "x", "2026-12-02T18:00:00.000Z");
    expect(takeDue(db, "airtable", T0, 10).map((r) => r.row_id)).toEqual([2, 1]);
    // once the retry time passes it comes back, with the attempt counted
    const later = takeDue(db, "airtable", "2026-12-02T18:00:00.000Z", 10);
    expect(later.map((r) => r.row_id)).toEqual([2, 1, 3]);
    expect(later[2]).toMatchObject({ attempts: 1, urgent: 0 });
  });

  it("enqueue is idempotent and upgrades to urgent, never down", () => {
    enqueue(db, "task_sink", "tasks", 7);
    enqueue(db, "task_sink", "tasks", 7, true);
    enqueue(db, "task_sink", "tasks", 7);
    const rows = takeDue(db, "task_sink", T0, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target: "task_sink", table_name: "tasks", row_id: 7, urgent: 1 });
    expect(takeDue(db, "airtable", T0, 10)).toEqual([]);
  });

  it("takeDue honours the limit and ack deletes", () => {
    for (let i = 1; i <= 3; i++) enqueue(db, "airtable", "checkins", i);
    const two = takeDue(db, "airtable", T0, 2);
    expect(two.map((r) => r.row_id)).toEqual([1, 2]);
    ack(db, two[0]!.id);
    expect(takeDue(db, "airtable", T0, 10).map((r) => r.row_id)).toEqual([2, 3]);
  });
});

describe("syncState", () => {
  it("incrCounter counts from zero", () => {
    const db = testDb();
    expect(incrCounter(db, "k")).toBe(1);
    expect(incrCounter(db, "k", 2)).toBe(3);
    expect(getState(db, "k")).toBe("3");
  });

  it("getState / setState upsert", () => {
    const db = testDb();
    expect(getState(db, "imessage_cursor")).toBeUndefined();
    setState(db, "imessage_cursor", "a");
    setState(db, "imessage_cursor", "b");
    expect(getState(db, "imessage_cursor")).toBe("b");
  });
});

describe("people, cohorts, employers", () => {
  it("inserts and finds cohorts, employers and partners", () => {
    const db = testDb();
    const cohort = insertCohort(db, { name: "Spring 2026", graduatedOn: "2026-06-01" });
    expect(findCohortByName(db, "Spring 2026")).toBe(cohort);
    expect(findCohortByName(db, "Nope")).toBeNull();
    const bakery = insertEmployer(db, { name: "Sunrise Bakery", partnershipLevel: "partner" });
    insertEmployer(db, { name: "No Leads Co", leadsOk: false });
    expect(findEmployerByName(db, "Sunrise Bakery")).toBe(bakery);
    expect(findEmployerByName(db, "Nope")).toBeNull();
    expect(listPartners(db)).toEqual([
      { id: bakery, name: "Sunrise Bakery" },
      { id: bakery + 1, name: "No Leads Co" },
    ]);
  });

  it("insertPerson applies defaults and setPersonStatus updates", () => {
    const db = testDb();
    const id = insertPerson(db, { firstName: "Maria", airtableId: "recA" }, T0);
    expect(getPerson(db, id)).toEqual({
      id,
      airtable_id: "recA",
      first_name: "Maria",
      lang: "en",
      lang_supported: 1,
      tz: "America/Los_Angeles",
      cohort_id: null,
      graduated_on: null,
      program_status: null,
      case_mgr_org: null,
      status: "active",
    });
    expect(findPersonByAirtableId(db, "recA")?.id).toBe(id);
    setPersonStatus(db, id, "opted_out", "2026-12-02T00:00:00.000Z");
    expect(getPerson(db, id)?.status).toBe("opted_out");
    const ts = db.prepare("SELECT created_at, updated_at FROM people WHERE id = ?").get(id);
    expect({ ...ts }).toEqual({ created_at: T0, updated_at: "2026-12-02T00:00:00.000Z" });
  });

  it("insertPerson stores lang_supported = 0", () => {
    const db = testDb();
    const id = insertPerson(db, { firstName: "Wei", langSupported: false }, T0);
    expect(getPerson(db, id)?.lang_supported).toBe(0);
  });
});

describe("placements", () => {
  it("employerName prefers the partner name, else the free text", () => {
    const db = testDb();
    const p1 = insertPerson(db, { firstName: "Maria" }, T0);
    const p2 = insertPerson(db, { firstName: "Luis" }, T0);
    const bakery = insertEmployer(db, { name: "Sunrise Bakery" });
    openPlacement(db, { personId: p1, employerId: bakery, source: "airtable" }, T0);
    openPlacement(db, { personId: p2, employerText: "Tartine", wageCents: 2400, source: "checkin" }, T0);
    expect(employerName(db, getOpenPlacement(db, p1)!)).toBe("Sunrise Bakery");
    expect(employerName(db, getOpenPlacement(db, p2)!)).toBe("Tartine");
    expect(getOpenPlacement(db, p2)).toMatchObject({ wage_cents: 2400, ended_on: null, source: "checkin" });
  });
});

describe("checkins", () => {
  it("listCheckins filters by status, milestone and writeback", () => {
    const db = testDb();
    const p = insertPerson(db, { firstName: "Maria" }, T0);
    const a = ensureCheckin(db, { personId: p, milestone: "g1m", dueOn: "2026-11-01" })!;
    const b = ensureCheckin(db, { personId: p, milestone: "g3m", dueOn: "2027-01-01" })!;
    updateCheckin(db, a, { status: "sent", sent_at: T0, writeback_status: "pending" });
    expect(listCheckins(db, { status: "due" }).map((c) => c.id)).toEqual([b]);
    expect(listCheckins(db, { milestone: "g1m" }).map((c) => c.id)).toEqual([a]);
    expect(listCheckins(db, { writeback: "pending" }).map((c) => c.id)).toEqual([a]);
    expect(listCheckins(db, {}).map((c) => c.id)).toEqual([a, b]);
  });

  it("updateCheckin ignores undefined and refuses unknown columns", () => {
    const db = testDb();
    const p = insertPerson(db, { firstName: "Maria" }, T0);
    const id = ensureCheckin(db, { personId: p, milestone: "g1m", dueOn: "2026-11-01" })!;
    updateCheckin(db, id, {});
    updateCheckin(db, id, { employed: "yes", job_title: undefined });
    expect(listCheckins(db, {})[0]).toMatchObject({ employed: "yes", job_title: null });
    expect(() => updateCheckin(db, id, { ["bogus; DROP TABLE checkins" as "employed"]: "yes" })).toThrow(
      /unknown column/,
    );
  });
});

describe("conversations", () => {
  it("saves, lists, closes and counts conversations", () => {
    const db = testDb();
    const p1 = insertPerson(db, { firstName: "Maria" }, T0);
    const p2 = insertPerson(db, { firstName: "Luis" }, T0);
    const c1 = openConversation(db, { personId: p1, kind: "consent", state: "ASK_CONSENT" }, T0);
    const c2 = openConversation(
      db,
      { personId: p2, kind: "checkin", state: "ASK_EMPLOYED", ctxJson: '{"m":"g3m"}' },
      "2026-12-02T18:00:00.000Z",
    );
    expect(getConversation(db, c1)).toMatchObject({
      kind: "consent",
      ctx_json: "{}",
      nudges_sent: 0,
      created_at: T0,
      closed_at: null,
    });
    saveConversation(db, c2, { state: "ASK_WAGE", nudgesSent: 1, lastOutAt: T0 }, T0);
    expect(getActiveConversation(db, p2)).toMatchObject({
      id: c2,
      state: "ASK_WAGE",
      nudges_sent: 1,
      last_out_at: T0,
      ctx_json: '{"m":"g3m"}',
    });
    expect(listOpenConversations(db).map((c) => c.id)).toEqual([c1, c2]);
    expect(countStartedSince(db, T0, ["checkin", "consent"])).toBe(2);
    expect(countStartedSince(db, "2026-12-02T00:00:00.000Z", ["checkin"])).toBe(1);
    expect(countStartedSince(db, T0, ["inbound"])).toBe(0);
    expect(countStartedSince(db, T0, [])).toBe(0);
    closeConversation(db, c1, "timeout", "2026-12-03T00:00:00.000Z");
    expect(getActiveConversation(db, p1)).toBeUndefined();
    expect(getConversation(db, c1)).toMatchObject({
      closed_at: "2026-12-03T00:00:00.000Z",
      close_reason: "timeout",
    });
    expect(listOpenConversations(db).map((c) => c.id)).toEqual([c2]);
    // closing again keeps the first close
    closeConversation(db, c1, "stop", "2026-12-04T00:00:00.000Z");
    expect(getConversation(db, c1)).toMatchObject({
      closed_at: "2026-12-03T00:00:00.000Z",
      close_reason: "timeout",
    });
  });
});

describe("messages", () => {
  it("marks outbound status and stores llm json", () => {
    const db = testDb();
    const p = insertPerson(db, { firstName: "Maria" }, T0);
    const id = reserveOutbound(db, {
      personId: p,
      conversationId: null,
      body: "hi",
      templateId: "consent_ask",
      dedupeKey: "consent:1:ask",
      at: T0,
    })!;
    const row = () => ({ ...db.prepare("SELECT status, llm_json, direction FROM messages WHERE id = ?").get(id) });
    expect(row()).toEqual({ status: "queued", llm_json: null, direction: "out" });
    markOutbound(db, id, "sent");
    setLlmJson(db, id, '{"intent":"answer"}');
    expect(row()).toEqual({ status: "sent", llm_json: '{"intent":"answer"}', direction: "out" });
  });
});

describe("tasks", () => {
  it("lists tasks, records the sink id, and never dedupes person-less tasks", () => {
    const db = testDb();
    const p = insertPerson(db, { firstName: "Maria" }, T0);
    const a = openTask(db, { personId: p, type: "review", priority: "normal", note: "check wage" }, T0);
    const s1 = openTask(db, { personId: null, type: "sync_error", priority: "urgent" }, T0);
    const s2 = openTask(db, { personId: null, type: "sync_error", priority: "urgent" }, T0);
    expect(s1.created && s2.created).toBe(true);
    expect(s1.id).not.toBe(s2.id);
    setTaskExternal(db, a.id, "monday", "123");
    expect(getTask(db, a.id)).toMatchObject({ sink: "monday", external_id: "123", note: "check wage", created_at: T0 });
    expect(listTasks(db, { type: "sync_error" }).map((t) => t.id)).toEqual([s1.id, s2.id]);
    expect(listTasks(db, { status: "open" })).toHaveLength(3);
    expect(listTasks(db)).toHaveLength(3);
    expect(listTasks(db, { status: "done" })).toEqual([]);
  });
});
