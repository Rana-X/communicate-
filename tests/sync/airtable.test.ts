import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BOT_CHECKINS,
  CHECKIN_BLOCKS,
  DENIED_FIELDS,
  resolveFieldIds,
  THEIR_TABLES,
  UNREAD_TABLES,
  type ResolvedFields,
  type SchemaSnapshot,
} from "../../src/config/airtableMap.js";
import { ensureCheckin, getCheckin, insertAnsweredCheckin, updateCheckin } from "../../src/db/repos/checkins.js";
import { addChannel, insertEmployer, insertPerson, setPersonStatus } from "../../src/db/repos/people.js";
import { getState, setState } from "../../src/db/repos/syncState.js";
import { listTasks } from "../../src/db/repos/tasks.js";
import {
  checkinRow,
  guardClient,
  isPushDue,
  pushCheckins,
  type AirtableClient,
  type AirtableRecord,
} from "../../src/sync/airtable.js";
import { enqueue, takeDue } from "../../src/sync/outbox.js";
import { FakeClock } from "../../src/util/clock.js";
import { sandboxTables } from "../../scripts/sandbox-base.js";
import { T0, testDb } from "../helpers/db.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../fixtures/airtable-schema.sanitized.json", import.meta.url), "utf8"),
) as SchemaSnapshot;

/** Fixture + a `Bot· Check-ins` table as sandbox:base would create it (new ids, resolved by name). */
function schemaWithBot(): SchemaSnapshot {
  const s = JSON.parse(JSON.stringify(fixture)) as SchemaSnapshot;
  s.tables.push({
    id: "tblBOTCHECKINS0001",
    name: BOT_CHECKINS.table,
    fields: Object.values(BOT_CHECKINS.fields).map((name, i) => ({
      id: `fldBOT${String(i).padStart(11, "0")}`,
      name,
      type: "singleLineText",
    })),
  });
  return s;
}

const resolved = resolveFieldIds(schemaWithBot());
const bot = (k: keyof typeof BOT_CHECKINS.fields) => resolved.ids[`bot.${k}`]!;
const BOT_TABLE = "tblBOTCHECKINS0001";

type Call =
  | { op: "create"; tableId: string; rows: { fields: Record<string, unknown> }[]; o: { typecast: boolean } }
  | { op: "update"; tableId: string; rows: AirtableRecord[]; o: { typecast: boolean } };

class FakeAirtable implements AirtableClient {
  calls: Call[] = [];
  next = 1;
  failWith: Error | null = null;
  async schema(): Promise<SchemaSnapshot> {
    return schemaWithBot();
  }
  async select(_tableId: string, _o: { fieldIds: string[]; filterByFormula?: string; recordIds?: string[] }): Promise<AirtableRecord[]> {
    return [];
  }
  async create(tableId: string, rows: { fields: Record<string, unknown> }[], o: { typecast: false }): Promise<string[]> {
    this.calls.push({ op: "create", tableId, rows, o });
    if (this.failWith) throw this.failWith;
    return rows.map(() => `recNEW${String(this.next++).padStart(11, "0")}`);
  }
  async update(tableId: string, rows: AirtableRecord[], o: { typecast: boolean }): Promise<void> {
    this.calls.push({ op: "update", tableId, rows, o });
    if (this.failWith) throw this.failWith;
  }
}

const SETUP = "2026-09-01T18:00:00.000Z";

/** One graduate with a partner job, answered g3m (2026-12-01), queued for push. */
function answered(db: DatabaseSync, o: { phone?: string; airtableId?: string | null; firstName?: string } = {}): number {
  const personId = insertPerson(
    db,
    {
      firstName: o.firstName ?? "Maria",
      graduatedOn: "2026-09-01",
      programStatus: "graduate",
      caseMgrOrg: "Org X",
      ...(o.airtableId === null ? {} : { airtableId: o.airtableId ?? "recAPPRENTICE0001" }),
    },
    SETUP,
  );
  addChannel(db, personId, o.phone ?? "+14155550101", SETUP);
  db.prepare("INSERT INTO messages(person_id, direction, body, at) VALUES (?, 'in', ?, ?)").run(
    personId,
    "still at Sunrise, 24 an hour, 32 hrs",
    T0,
  );
  const employerId = insertEmployer(db, { name: "Sunrise Bakery" });
  const id = insertAnsweredCheckin(db, {
    personId,
    milestone: "g3m",
    dueOn: "2026-12-01",
    answeredAt: T0,
    source: "text",
    patch: {
      employed: "yes",
      employer_id: employerId,
      employer_text: "Sunrise Bakery",
      job_title: "line cook",
      wage_cents: 2400,
      pay_basis: "hour",
      pay_amount_cents: 2400,
      hours_per_week: 32,
      same_employer: 1,
      confidence: 0.95,
      needs_help: 1,
      staff_employed: "no",
      staff_wage_cents: 9999,
      staff_decision: "approve",
      writeback_status: "pending",
    },
  });
  enqueue(db, "airtable", "checkins", id);
  return id;
}

describe("checkinRow", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = testDb();
  });

  it("maps a check-in to Bot· Check-ins fields keyed by resolved field id", () => {
    const id = answered(db);
    const f = checkinRow(db, id, resolved);
    expect(f[bot("checkIn")]).toBe("Maria · 3 months · 2026-12");
    expect(f[bot("apprentice")]).toEqual(["recAPPRENTICE0001"]);
    expect(f[bot("milestone")]).toBe("3 months");
    expect(f[bot("dueOn")]).toBe("2026-12-01");
    expect(f[bot("status")]).toBe("answered");
    expect(f[bot("answeredOn")]).toBe("2026-12-01");
    expect(f[bot("employed")]).toBe("Yes");
    expect(f[bot("employer")]).toBe("Sunrise Bakery");
    expect(f[bot("employerIsPartner")]).toBe(true);
    expect(f[bot("jobTitle")]).toBe("line cook");
    expect(f[bot("wagePerHour")]).toBe(24);
    expect(f[bot("payBasis")]).toBe("hour");
    expect(f[bot("hoursPerWeek")]).toBe(32);
    expect(f[bot("ftPt")]).toBe("FT");
    expect(f[bot("sameEmployer")]).toBe("Yes");
    expect(f[bot("source")]).toBe("text reply");
    expect(f[bot("confidence")]).toBe(0.95);
    expect(f[bot("needsReview")]).toBe(false);
    expect(f[bot("reviewReasons")]).toEqual([]);
    for (const k of ["staffEmployed", "staffWage", "decision", "writeBack", "writtenBackOn"] as const) {
      expect(bot(k) in f).toBe(false);
    }
  });

  it("omits Apprentice when the person has no Airtable record (seeded people)", () => {
    const id = answered(db, { airtableId: null });
    expect(bot("apprentice") in checkinRow(db, id, resolved)).toBe(false);
  });

  it("shows opted out for opted_out and do_not_contact people", () => {
    const id = answered(db);
    setPersonStatus(db, getCheckin(db, id)!.person_id, "opted_out", T0);
    expect(checkinRow(db, id, resolved)[bot("status")]).toBe("opted out");
    setPersonStatus(db, getCheckin(db, id)!.person_id, "do_not_contact", T0);
    expect(checkinRow(db, id, resolved)[bot("status")]).toBe("opted out");
  });

  it("derives FT/PT from hours, maps review reasons and same-employer unknown", () => {
    const id = answered(db);
    updateCheckin(db, id, {
      ft_pt: null,
      hours_per_week: 20,
      same_employer: null,
      needs_review: 1,
      review_reasons: ["low_confidence", "wage_out_of_band"],
      wage_cents: null,
      pay_basis: "week",
      pay_amount_cents: 90000,
    });
    const f = checkinRow(db, id, resolved);
    expect(f[bot("ftPt")]).toBe("PT");
    expect(f[bot("sameEmployer")]).toBe("Unknown");
    expect(f[bot("needsReview")]).toBe(true);
    expect(f[bot("reviewReasons")]).toEqual(["low confidence", "wage out of band"]);
    expect(f[bot("wagePerHour")]).toBeNull();
    expect(f[bot("payBasis")]).toBe("week");
    updateCheckin(db, id, { ft_pt: "ft" });
    expect(checkinRow(db, id, resolved)[bot("ftPt")]).toBe("FT");
  });

  it("an unanswered check-in has empty answer fields", () => {
    const personId = insertPerson(db, { firstName: "Luis", graduatedOn: "2026-09-01" }, SETUP);
    const id = ensureCheckin(db, { personId, milestone: "g1y", dueOn: "2027-09-01" })!;
    const f = checkinRow(db, id, resolved);
    expect(f[bot("checkIn")]).toBe("Luis · 1 year · 2027-09");
    expect(f[bot("status")]).toBe("due");
    expect(f[bot("answeredOn")]).toBeNull();
    expect(f[bot("employed")]).toBeNull();
    expect(f[bot("summary")]).toBe("1-year");
  });
});

describe("pushCheckins", () => {
  let db: DatabaseSync;
  let clock: FakeClock;
  let client: FakeAirtable;
  const push = () => pushCheckins({ db, client, clock, monthlyBudget: 900, resolved });

  beforeEach(() => {
    db = testDb();
    clock = new FakeClock(T0);
    client = new FakeAirtable();
  });

  it("creates one Bot· Check-ins row per check-in, then updates it by airtable_id", async () => {
    const id = answered(db);
    const r1 = await push();
    expect(r1).toEqual({ created: 1, updated: 0, calls: 1, stopped: false });
    expect(client.calls).toHaveLength(1);
    const c1 = client.calls[0]!;
    expect(c1.op).toBe("create");
    expect(c1.tableId).toBe(BOT_TABLE);
    expect(c1.rows).toHaveLength(1);
    const fields = c1.rows[0]!.fields;
    expect(Object.keys(fields).every((k) => k.startsWith("fldBOT"))).toBe(true);
    expect(fields[bot("employed")]).toBe("Yes");
    expect(fields[bot("wagePerHour")]).toBe(24);
    expect(getCheckin(db, id)!.airtable_id).toBe("recNEW00000000001");
    expect(takeDue(db, "airtable", T0, 50)).toEqual([]);

    updateCheckin(db, id, { hours_per_week: 30 });
    enqueue(db, "airtable", "checkins", id);
    const r2 = await push();
    expect(r2).toEqual({ created: 0, updated: 1, calls: 1, stopped: false });
    const c2 = client.calls[1]!;
    expect(c2.op).toBe("update");
    expect(c2.rows).toEqual([{ id: "recNEW00000000001", fields: expect.objectContaining({ [bot("hoursPerWeek")]: 30 }) }]);
    expect(getState(db, "airtable_calls:2026-12")).toBe("2");
  });

  it("every call has typecast false", async () => {
    const id = answered(db);
    await push();
    enqueue(db, "airtable", "checkins", id);
    await push();
    expect(client.calls).toHaveLength(2);
    for (const c of client.calls) expect(c.o.typecast).toBe(false);
  });

  it("batches 10 records per call", async () => {
    for (let i = 0; i < 23; i++) answered(db, { phone: `+1415555${1000 + i}`, airtableId: `recAPPRENTICE${String(i).padStart(4, "0")}` });
    const r = await push();
    expect(client.calls.map((c) => c.rows.length)).toEqual([10, 10, 3]);
    expect(r).toEqual({ created: 23, updated: 0, calls: 3, stopped: false });
    expect(getState(db, "airtable_calls:2026-12")).toBe("3");
  });

  it("never sends phone, text, case_mgr_org, Staff:, Decision or Write-back fields", async () => {
    answered(db);
    await push();
    const json = JSON.stringify(client.calls);
    expect(json).not.toContain("+1415");
    expect(json).not.toContain("4155550101");
    expect(json).not.toContain("Org X");
    expect(json).not.toContain("24 an hour");
    expect(json).not.toContain("9999");
    for (const k of ["staffEmployed", "staffWage", "decision", "writeBack", "writtenBackOn"] as const) {
      expect(json).not.toContain(bot(k));
    }
    for (const d of DENIED_FIELDS) expect(json).not.toContain(d.id);
  });

  it("Summary is the templated line", async () => {
    answered(db);
    await push();
    expect(client.calls[0]!.rows[0]!.fields[bot("summary")]).toBe(
      "3-month · employed · line cook @ partner · $24.00/h · 32 h/wk · answered 2026-12-01 · high confidence",
    );
  });

  it("stops at the monthly budget and opens one sync_error task", async () => {
    answered(db);
    setState(db, "airtable_calls:2026-12", "900");
    const r = await push();
    expect(r).toEqual({ created: 0, updated: 0, calls: 0, stopped: true });
    expect(client.calls).toHaveLength(0);
    expect(takeDue(db, "airtable", T0, 50)).toHaveLength(1);
    await push();
    const tasks = listTasks(db, { status: "open", type: "sync_error" });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ person_id: null, priority: "urgent", note: "Airtable monthly budget reached" });
    expect(getState(db, "airtable_calls:2026-12")).toBe("900");
  });

  it("stops mid-push when the budget runs out between batches", async () => {
    for (let i = 0; i < 15; i++) answered(db, { phone: `+1415555${1000 + i}`, airtableId: `recAPPRENTICE${String(i).padStart(4, "0")}` });
    setState(db, "airtable_calls:2026-12", "899");
    const r = await push();
    expect(r).toEqual({ created: 10, updated: 0, calls: 1, stopped: true });
    expect(takeDue(db, "airtable", T0, 50)).toHaveLength(5);
  });

  it("counts calls per UTC month", async () => {
    answered(db);
    clock.set("2027-01-01T07:30:00.000Z"); // still Dec 31 in LA; the counter is UTC
    await push();
    expect(getState(db, "airtable_calls:2027-01")).toBe("1");
  });

  it("an API error keeps the rows queued with a retry time and opens a sync_error task", async () => {
    answered(db);
    client.failWith = new Error("airtable POST failed: INVALID_VALUE_FOR_COLUMN (422)");
    const r = await push();
    expect(r).toEqual({ created: 0, updated: 0, calls: 1, stopped: false });
    expect(takeDue(db, "airtable", T0, 50)).toEqual([]); // held until retry time
    expect(takeDue(db, "airtable", "2026-12-02T00:00:00.000Z", 50)).toHaveLength(1);
    expect(listTasks(db, { status: "open", type: "sync_error" })).toHaveLength(1);
  });

  it("a missing Bot· Check-ins table stops the push with a sync_error task", async () => {
    answered(db);
    const bare = resolveFieldIds(fixture);
    const r = await pushCheckins({ db, client, clock, monthlyBudget: 900, resolved: bare });
    expect(r.stopped).toBe(true);
    expect(client.calls).toHaveLength(0);
    expect(listTasks(db, { status: "open", type: "sync_error" })[0]!.note).toBe("Bot· Check-ins table not found");
  });

  it("skips legacy and pulse check-ins (not run by the bot) and leaves other outbox rows alone", async () => {
    const personId = insertPerson(db, { firstName: "Ana", graduatedOn: "2026-09-01" }, SETUP);
    const legacy = insertAnsweredCheckin(db, { personId, milestone: "g1m", dueOn: "2026-10-01", answeredAt: T0, source: "legacy", patch: {} });
    const pulse = ensureCheckin(db, { personId, milestone: "pulse", dueOn: "2026-12-01" })!;
    enqueue(db, "airtable", "checkins", legacy);
    enqueue(db, "airtable", "checkins", pulse);
    enqueue(db, "airtable", "people", personId);
    const r = await push();
    expect(r).toEqual({ created: 0, updated: 0, calls: 0, stopped: false });
    expect(takeDue(db, "airtable", T0, 50).map((x) => x.table_name)).toEqual(["people"]);
  });

  it("records the push time", async () => {
    await push();
    expect(getState(db, "airtable_last_push")).toBe(T0);
    expect(isPushDue(db, new Date(T0), 720)).toBe(false);
    expect(isPushDue(db, new Date("2026-12-02T06:00:00.000Z"), 720)).toBe(true);
    expect(isPushDue(testDb(), new Date(T0), 720)).toBe(true);
  });
});

describe("sandbox:base table definitions", () => {
  it("a base built from them resolves every field by name, with nothing paused", () => {
    const defs = sandboxTables(fixture as never);
    let n = 0;
    const s: SchemaSnapshot = {
      tables: defs.map((t) => ({
        id: `tblSBX${String(n++).padStart(11, "0")}`,
        name: t.name,
        fields: t.fields.map((f) => ({ id: `fldSBX${String(n++).padStart(11, "0")}`, name: f.name, type: f.type })),
      })),
    };
    const r = resolveFieldIds(s);
    expect(r.paused).toEqual([]);
    for (const k of Object.keys(BOT_CHECKINS.fields)) expect(r.ids[`bot.${k}`]).toMatch(/^fldSBX/);
    // Unique names per table (Airtable requires it); no denied field name is created.
    for (const t of defs) expect(new Set(t.fields.map((f) => f.name)).size).toBe(t.fields.length);
    const created = new Set(defs.slice(0, 3).flatMap((t) => t.fields.map((f) => f.name)));
    for (const d of ["Case Notes", "Barrier", "Date of Birth ", "Baseline Income", "Housing at onboarding"]) expect(created.has(d)).toBe(false);
  });
});

describe("guardClient (wraps the real client)", () => {
  class RecordingInner extends FakeAirtable {
    selects: { tableId: string; o: { fieldIds: string[]; filterByFormula?: string; recordIds?: string[] } }[] = [];
    respond: AirtableRecord[] = [];
    override async select(tableId: string, o: { fieldIds: string[]; filterByFormula?: string; recordIds?: string[] }) {
      this.selects.push({ tableId, o });
      return this.respond;
    }
  }
  let inner: RecordingInner;
  let guarded: AirtableClient;
  const A = THEIR_TABLES.apprentices.id;
  beforeEach(() => {
    inner = new RecordingInner();
    guarded = guardClient(inner, { resolved });
  });

  it("refuses to request a denied field; the inner client is never called", async () => {
    for (const d of DENIED_FIELDS) {
      await expect(guarded.select(A, { fieldIds: [CHECKIN_BLOCKS.g3m.employed.id, d.id] })).rejects.toThrow(d.id);
    }
    expect(inner.selects).toHaveLength(0);
  });

  it("refuses an empty field list (Airtable would return every field)", async () => {
    await expect(guarded.select(A, { fieldIds: [] })).rejects.toThrow(/fieldIds/);
    expect(inner.selects).toHaveLength(0);
  });

  it("refuses unread tables and unknown tables", async () => {
    for (const t of UNREAD_TABLES) await expect(guarded.select(t.id, { fieldIds: [CHECKIN_BLOCKS.g3m.employed.id] })).rejects.toThrow();
    await expect(guarded.select("tblUNKNOWN0000000", { fieldIds: [CHECKIN_BLOCKS.g3m.employed.id] })).rejects.toThrow();
    expect(inner.selects).toHaveLength(0);
  });

  it("refuses formulas that reference fields (filters can leak denied fields)", async () => {
    const f = [CHECKIN_BLOCKS.g3m.employed.id];
    for (const formula of ["{Case Notes} = 'x'", "Barrier = 'x'", "FIND('a', {Notes})", "LEN(Barrier) > 0"]) {
      await expect(guarded.select(A, { fieldIds: f, filterByFormula: formula })).rejects.toThrow(/formula/);
    }
    await guarded.select(A, { fieldIds: f, filterByFormula: "IS_AFTER(LAST_MODIFIED_TIME(), '2026-11-01T00:00:00.000Z')" });
    expect(inner.selects).toHaveLength(1);
  });

  it("turns record ids into a RECORD_ID() formula and refuses malformed ids", async () => {
    const f = [CHECKIN_BLOCKS.g3m.employed.id];
    await guarded.select(A, { fieldIds: f, recordIds: ["recAAAAAAAAAAAAAA", "recBBBBBBBBBBBBBB"] });
    expect(inner.selects[0]!.o).toEqual({
      fieldIds: f,
      filterByFormula: "OR(RECORD_ID()='recAAAAAAAAAAAAAA',RECORD_ID()='recBBBBBBBBBBBBBB')",
    });
    await expect(guarded.select(A, { fieldIds: f, recordIds: ["rec' & {Case Notes} & '"] })).rejects.toThrow();
  });

  it("refuses a response holding a field that was not requested", async () => {
    inner.respond = [{ id: "recAAAAAAAAAAAAAA", fields: { [CHECKIN_BLOCKS.g3m.employed.id]: "Yes", fldMXNt2B5k0bYdxY: "secret" } }];
    const err = await guarded.select(A, { fieldIds: [CHECKIN_BLOCKS.g3m.employed.id] }).catch((e: Error) => e);
    expect((err as Error).message).toBe("field not allowed: fldMXNt2B5k0bYdxY");
    expect((err as Error).message).not.toContain("secret");
  });

  it("writes only allowed fields: creates go to Bot· Check-ins only", async () => {
    await expect(guarded.create(A, [{ fields: { [CHECKIN_BLOCKS.g3m.date.id]: "2026-12-01" } }], { typecast: false })).rejects.toThrow();
    await expect(guarded.create(BOT_TABLE, [{ fields: { [bot("decision")]: "Approve" } }], { typecast: false })).rejects.toThrow(bot("decision"));
    await guarded.create(BOT_TABLE, [{ fields: { [bot("summary")]: "1-year" } }], { typecast: false });
    await expect(
      guarded.update(A, [{ id: "recAAAAAAAAAAAAAA", fields: { [CHECKIN_BLOCKS.g3m.giftCard.id]: "Yes" } }], { typecast: false }),
    ).rejects.toThrow(CHECKIN_BLOCKS.g3m.giftCard.id);
    await guarded.update(A, [{ id: "recAAAAAAAAAAAAAA", fields: { [CHECKIN_BLOCKS.g3m.date.id]: "2026-12-01" } }], { typecast: false });
    expect(inner.calls.map((c) => c.op)).toEqual(["create", "update"]);
  });

  it("typecast true only for a request holding only open_select block fields", async () => {
    const rec = (fields: Record<string, unknown>) => [{ id: "recAAAAAAAAAAAAAA", fields }];
    await expect(guarded.update(A, rec({ [CHECKIN_BLOCKS.g3m.date.id]: "2026-12-01" }), { typecast: true })).rejects.toThrow(/typecast/);
    await expect(
      guarded.update(A, rec({ [CHECKIN_BLOCKS.g3m.wage.id]: "$24.00", [CHECKIN_BLOCKS.g3m.employed.id]: "Yes" }), { typecast: true }),
    ).rejects.toThrow(/typecast/);
    await expect(guarded.update(BOT_TABLE, rec({ [bot("summary")]: "x" }), { typecast: true })).rejects.toThrow(/typecast/);
    await guarded.update(A, rec({ [CHECKIN_BLOCKS.g3m.wage.id]: "$24.00", [CHECKIN_BLOCKS.g3m.hours.id]: "32" }), { typecast: true });
    expect(inner.calls).toHaveLength(1);
  });

  it("without a resolved map, it resolves from the live schema once", async () => {
    const lazy = guardClient(inner);
    await lazy.select(A, { fieldIds: [CHECKIN_BLOCKS.g3m.employed.id] });
    await expect(lazy.select(A, { fieldIds: ["fldMXNt2B5k0bYdxY"] })).rejects.toThrow("fldMXNt2B5k0bYdxY");
    expect(inner.selects).toHaveLength(1);
  });

  it("a paused field cannot be requested", async () => {
    const s = schemaWithBot();
    s.tables.find((t) => t.id === A)!.fields.find((f) => f.id === CHECKIN_BLOCKS.g3m.wage.id)!.type = "currency";
    const g = guardClient(inner, { resolved: resolveFieldIds(s) as ResolvedFields });
    await expect(g.select(A, { fieldIds: [CHECKIN_BLOCKS.g3m.wage.id] })).rejects.toThrow(CHECKIN_BLOCKS.g3m.wage.id);
  });
});
