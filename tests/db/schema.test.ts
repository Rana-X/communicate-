import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../../src/db/db.js";
import {
  getCheckin,
  insertAnsweredCheckin,
  ensureCheckin,
  latestAnswered,
  listCheckins,
  updateCheckin,
} from "../../src/db/repos/checkins.js";
import { closeConversation, openConversation } from "../../src/db/repos/conversations.js";
import { openIntro } from "../../src/db/repos/intros.js";
import { insertInbound, reserveOutbound } from "../../src/db/repos/messages.js";
import {
  addChannel,
  deactivateChannel,
  findPersonByNumber,
  getPerson,
  insertPerson,
  primaryChannel,
} from "../../src/db/repos/people.js";
import { closePlacement, getOpenPlacement, openPlacement } from "../../src/db/repos/placements.js";
import { getTask, openTask } from "../../src/db/repos/tasks.js";
import { T0, testDb } from "../helpers/db.js";

type Db = ReturnType<typeof testDb>;

describe("schema v3 rules", () => {
  let db: Db;
  let personId: number;

  beforeEach(() => {
    db = testDb();
    personId = insertPerson(db, { firstName: "Maria", lang: "es" }, T0);
  });

  it("allows one active conversation per person", () => {
    const first = openConversation(db, { personId, kind: "checkin", state: "ASK_EMPLOYED" }, T0);
    expect(() =>
      openConversation(db, { personId, kind: "inbound", state: "IDLE" }, T0),
    ).toThrow();
    closeConversation(db, first, "done", T0);
    expect(openConversation(db, { personId, kind: "inbound", state: "IDLE" }, T0)).toBeTypeOf(
      "number",
    );
  });

  it("allows one open placement per person", () => {
    const first = openPlacement(db, { personId, employerText: "Sunrise Bakery", source: "checkin" }, T0);
    expect(() =>
      openPlacement(db, { personId, employerText: "Tartine", source: "checkin" }, T0),
    ).toThrow();
    closePlacement(db, first, "2026-11-30", "changed_job", T0);
    const second = openPlacement(db, { personId, employerText: "Tartine", source: "checkin" }, T0);
    expect(getOpenPlacement(db, personId)?.id).toBe(second);
  });

  it("maps an active number to one person", () => {
    const other = insertPerson(db, { firstName: "Luis" }, T0);
    const ch = addChannel(db, personId, "+14155550101", T0);
    expect(() => addChannel(db, other, "+14155550101", T0)).toThrow();
    deactivateChannel(db, ch, T0);
    addChannel(db, other, "+14155550101", T0);
    expect(findPersonByNumber(db, "+14155550101")?.id).toBe(other);
  });

  it("a failed addChannel leaves the old primary active", () => {
    const other = insertPerson(db, { firstName: "Luis" }, T0);
    addChannel(db, personId, "+14155550101", T0);
    const otherCh = addChannel(db, other, "+14155550102", T0);
    expect(() => addChannel(db, other, "+14155550101", T0)).toThrow();
    expect(primaryChannel(db, other)?.id).toBe(otherCh);
  });

  it("addChannel deactivates the old primary (numbers are never overwritten)", () => {
    const oldId = addChannel(db, personId, "+14155550101", T0);
    const newId = addChannel(db, personId, "+14155550199", T0, { kind: "sms", source: "staff" });
    const rows = db
      .prepare("SELECT id, e164, active FROM contact_channels WHERE person_id = ? ORDER BY id")
      .all(personId) as { id: number; e164: string; active: number }[];
    expect(rows).toEqual([
      { id: oldId, e164: "+14155550101", active: 0 },
      { id: newId, e164: "+14155550199", active: 1 },
    ]);
    expect(primaryChannel(db, personId)).toMatchObject({ id: newId, kind: "sms", is_primary: 1 });
    expect(findPersonByNumber(db, "+14155550101")).toBeUndefined();
  });

  it("rejects a duplicate outbound dedupe_key", () => {
    const m = { personId, conversationId: null, body: "hola", templateId: "checkin_ask", at: T0 };
    expect(reserveOutbound(db, { ...m, dedupeKey: "checkin:1:checkin_ask.0" })).toBeTypeOf("number");
    expect(reserveOutbound(db, { ...m, dedupeKey: "checkin:1:checkin_ask.0" })).toBeNull();
  });

  it("rejects a duplicate inbound provider id", () => {
    const m = { personId, conversationId: null, body: "sí", providerId: "guid-1", at: T0 };
    expect(insertInbound(db, m)).toBeTypeOf("number");
    expect(insertInbound(db, m)).toBeNull();
  });

  it("returns the existing open task per person and type", () => {
    const t = { personId, type: "lost_job" as const, priority: "urgent" as const };
    const a = openTask(db, t, T0);
    expect(a.created).toBe(true);
    const b = openTask(db, t, T0);
    expect(b).toEqual({ id: a.id, created: false });
  });

  it("keeps one check-in per person per milestone, with or without a placement", () => {
    const placementId = openPlacement(db, { personId, employerText: "Sunrise Bakery", source: "checkin" }, T0);
    expect(ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })).not.toBeNull();
    expect(
      ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-02", placementId }),
    ).toBeNull();
    expect(listCheckins(db, { personId })).toHaveLength(1);
  });

  it("lets pulse rows repeat", () => {
    expect(ensureCheckin(db, { personId, milestone: "pulse", dueOn: "2026-12-01" })).toBeTypeOf("number");
    expect(ensureCheckin(db, { personId, milestone: "pulse", dueOn: "2027-01-01" })).toBeTypeOf("number");
  });

  it("rejects the old d30-d365 milestones", () => {
    expect(() =>
      db.exec(
        `INSERT INTO checkins(person_id, milestone, due_on) VALUES (${personId}, 'd90', '2026-12-01')`,
      ),
    ).toThrow(/CHECK/);
  });

  it("accepts v3 values: do_not_contact, outreach, funder_share, gift_card, legacy", () => {
    const dnc = insertPerson(db, { firstName: "Ana", status: "do_not_contact" }, T0);
    expect(getPerson(db, dnc)?.status).toBe("do_not_contact");

    // consent_events writes belong to T3 (recordConsent); raw SQL checks the CHECK list.
    const consent = db.prepare(
      "INSERT INTO consent_events(person_id, type, granted, source, at) VALUES (?, ?, 1, ?, ?)",
    );
    expect(() => consent.run(personId, "outreach", "followup_form", T0)).not.toThrow();
    expect(() => consent.run(personId, "funder_share", "hsa_waiver", T0)).not.toThrow();

    const task = openTask(db, { personId, type: "gift_card", priority: "normal" }, T0);
    expect(getTask(db, task.id)?.type).toBe("gift_card");

    const id = insertAnsweredCheckin(db, {
      personId,
      milestone: "g1m",
      dueOn: "2026-11-01",
      answeredAt: T0,
      source: "legacy",
      patch: { employed: "yes", wage_cents: 2400 },
    });
    expect(getCheckin(db, id)).toMatchObject({
      status: "answered",
      source: "legacy",
      employed: "yes",
      wage_cents: 2400,
      answered_at: T0,
    });
  });

  it("round-trips review_reasons as a JSON array", () => {
    const id = ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })!;
    expect(JSON.parse(getCheckin(db, id)!.review_reasons)).toEqual([]);
    updateCheckin(db, id, { needs_review: 1, review_reasons: ["wage_out_of_band"] });
    expect(JSON.parse(getCheckin(db, id)!.review_reasons)).toEqual(["wage_out_of_band"]);
    expect(getCheckin(db, id)?.needs_review).toBe(1);
  });

  it("latestAnswered returns the newest answered check-in", () => {
    const g1m = insertAnsweredCheckin(db, {
      personId,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-01T18:00:00.000Z",
      source: "text",
      patch: { employed: "yes" },
    });
    const g3m = insertAnsweredCheckin(db, {
      personId,
      milestone: "g3m",
      dueOn: "2026-12-01",
      answeredAt: "2026-12-01T18:00:00.000Z",
      source: "text",
      patch: { employed: "no" },
    });
    ensureCheckin(db, { personId, milestone: "g6m", dueOn: "2027-03-01" });
    expect(g1m).not.toBe(g3m);
    expect(latestAnswered(db, personId)?.id).toBe(g3m);
    expect(latestAnswered(db, personId)?.milestone).toBe("g3m");
  });

  it("allows one open intro per requester", () => {
    expect(openIntro(db, personId, T0, T0)).not.toBeNull();
    expect(openIntro(db, personId, T0, T0)).toBeNull();
  });

  it("refuses a database with another SCHEMA_VERSION", () => {
    const dir = mkdtempSync(join(tmpdir(), "still-there-schema-"));
    const path = join(dir, "old.db");
    try {
      const raw = new DatabaseSync(path);
      // openDb treats a file with no tables as new, so give it one (Ruling R26).
      raw.exec("CREATE TABLE legacy (id INTEGER PRIMARY KEY)");
      raw.exec("PRAGMA user_version = 2");
      raw.close();
      expect(() => openDb(path)).toThrow(/schema version 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
