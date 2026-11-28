import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { recordConsent } from "../../src/compliance/consent.js";
import { buildContextCard, llmSafeSlice } from "../../src/data/contextCard.js";
import { ensureCheckin, insertAnsweredCheckin, updateCheckin } from "../../src/db/repos/checkins.js";
import { openConversation } from "../../src/db/repos/conversations.js";
import { addChannel, insertCohort, insertEmployer, insertPerson } from "../../src/db/repos/people.js";
import { openTask } from "../../src/db/repos/tasks.js";
import { T0, testDb } from "../helpers/db.js";

let db: DatabaseSync;
const NOW = new Date(T0); // 2026-12-01 10:00 in Los Angeles
const AT = "2026-09-01T18:00:00.000Z";

beforeEach(() => {
  db = testDb();
});

function person(o: { caseMgrOrg?: string; airtableId?: string; cohort?: string } = {}) {
  const cohortId = o.cohort ? insertCohort(db, { name: o.cohort, airtableId: "recCohort1" }) : undefined;
  const id = insertPerson(
    db,
    { firstName: "Maria", lang: "es", graduatedOn: "2026-09-01", programStatus: "graduate", caseMgrOrg: o.caseMgrOrg, airtableId: o.airtableId, cohortId },
    AT,
  );
  addChannel(db, id, "+14155550101", AT);
  return id;
}

describe("buildContextCard", () => {
  it("builds job fields from the latest answered check-in, staff values winning", () => {
    const id = person();
    insertAnsweredCheckin(db, {
      personId: id,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-02T18:00:00.000Z",
      source: "text",
      patch: { employed: "yes", employer_text: "Tartine", wage_cents: 2000, pay_basis: "hour", hours_per_week: 32, job_title: "line cook", confidence: 0.9 },
    });
    const g1m = db.prepare("SELECT id FROM checkins WHERE person_id = ?").get(id) as { id: number };
    updateCheckin(db, g1m.id, { staff_wage_cents: 2100 });
    const card = buildContextCard(db, id, NOW);
    expect(card.job).toMatchObject({
      employed: "yes",
      employer: "Tartine",
      employer_is_partner: false,
      title: "line cook",
      wage_cents: 2100,
      pay_basis: "hour",
      hours_per_week: 32,
      as_of: "2026-10-02",
      source: "staff",
      confidence: 0.9,
    });
    expect(card.last_checkin).toEqual({ milestone: "g1m", status: "answered", answered_on: "2026-10-02", needs_help: false });
  });

  it("staff 'no' wins over the bot's 'yes'", () => {
    const id = person();
    insertAnsweredCheckin(db, {
      personId: id,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-02T18:00:00.000Z",
      source: "text",
      patch: { employed: "yes", employer_text: "Tartine", staff_employed: "no" },
    });
    expect(buildContextCard(db, id, NOW).job).toMatchObject({ employed: "no", employer: null });
  });

  it("uses the partner employer's name when linked", () => {
    const id = person();
    const emp = insertEmployer(db, { name: "Sunrise Bakery" });
    insertAnsweredCheckin(db, {
      personId: id,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-02T18:00:00.000Z",
      source: "legacy",
      patch: { employed: "yes", employer_id: emp, employer_text: "sunrise bakery inc" },
    });
    expect(buildContextCard(db, id, NOW).job).toMatchObject({ employer: "Sunrise Bakery", employer_is_partner: true, source: "legacy" });
  });

  it("no answered check-in: job unknown, employer null", () => {
    const id = person();
    const card = buildContextCard(db, id, NOW);
    expect(card.job).toMatchObject({ employed: "unknown", employer: null, wage_cents: null, source: null });
    expect(card.last_checkin).toBeNull();
  });

  it("fills person, program, consent, next check-in, open items and contact", () => {
    const id = person({ cohort: "Spring 2026" });
    recordConsent(db, { personId: id, type: "texts", granted: true, source: "text_reply" }, "2026-09-02T18:00:00.000Z");
    recordConsent(db, { personId: id, type: "intro", granted: true, source: "text_reply" }, AT);
    recordConsent(db, { personId: id, type: "outreach", granted: true, source: "followup_form" }, AT);
    ensureCheckin(db, { personId: id, milestone: "g3m", dueOn: "2026-12-01" });
    ensureCheckin(db, { personId: id, milestone: "g6m", dueOn: "2027-03-01" });
    openConversation(db, { personId: id, kind: "inbound", state: "IDLE" }, AT);
    openTask(db, { personId: id, type: "gift_card", priority: "low" }, AT);
    openTask(db, { personId: id, type: "needs_help", priority: "normal" }, AT);
    const card = buildContextCard(db, id, NOW);
    expect(card.person).toEqual({ first_name: "Maria", lang: "es", tz: "America/Los_Angeles", status: "active" });
    expect(card.program).toEqual({ cohort: "Spring 2026", graduated_on: "2026-09-01", months_since_grad: 3 });
    expect(card.consent).toEqual({
      texts: { state: "granted", at: "2026-09-02T18:00:00.000Z" },
      intro: "granted",
      wage_stats: "none",
      employer_contact: "none",
      outreach_ok: "yes",
      do_not_contact: false,
    });
    expect(card.next_checkin).toEqual({ milestone: "g3m", due_on: "2026-12-01" });
    expect(card.open).toEqual({
      conversation: { kind: "inbound", state: "IDLE" },
      tasks: ["gift_card", "needs_help"],
      intro: null,
      gift_card_pending: true,
    });
    expect(card.contact).toEqual({ channel_kind: "imessage", reachable: true, fail_count: 0 });
  });

  it("months_since_grad counts whole calendar months in the person's timezone", () => {
    const id = person();
    // 2026-12-01T05:00Z is still Nov 30 in Los Angeles: 2 whole months, not 3.
    expect(buildContextCard(db, id, new Date("2026-12-01T05:00:00.000Z")).program.months_since_grad).toBe(2);
  });

  it("revoked texts consent reads as revoked", () => {
    const id = person();
    recordConsent(db, { personId: id, type: "texts", granted: false, source: "text_reply" }, AT);
    expect(buildContextCard(db, id, NOW).consent.texts).toEqual({ state: "revoked", at: AT });
  });

  it("never contains phone, case_mgr_org or Airtable ids", () => {
    const id = person({ caseMgrOrg: "Org X", airtableId: "recX", cohort: "Fall" });
    insertAnsweredCheckin(db, {
      personId: id,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-02T18:00:00.000Z",
      source: "text",
      patch: { employed: "yes", employer_text: "Tartine", airtable_id: "recCheckin" },
    });
    const json = JSON.stringify(buildContextCard(db, id, NOW));
    expect(json).not.toContain("4155550101");
    expect(json).not.toContain("Org X");
    expect(json).not.toMatch(/rec[A-Z]/);
    expect(json).not.toContain("e164");
    expect(json).not.toContain("airtable");
  });

  it("throws for an unknown person", () => {
    expect(() => buildContextCard(db, 999, NOW)).toThrow();
  });
});

describe("llmSafeSlice", () => {
  it("llmSafeSlice is lang + question only", () => {
    const id = person();
    const card = buildContextCard(db, id, NOW);
    expect(Object.keys(llmSafeSlice(card, "ask_wage"))).toEqual(["lang", "question"]);
    expect(llmSafeSlice(card, "ask_wage")).toEqual({ lang: "es", question: "ask_wage" });
  });
});
