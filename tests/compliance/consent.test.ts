import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyAirtableSignals,
  applyStart,
  applyStop,
  canSend,
  currentConsent,
  recordConsent,
} from "../../src/compliance/consent.js";
import { getActiveConversation, getConversation, openConversation } from "../../src/db/repos/conversations.js";
import { insertInbound } from "../../src/db/repos/messages.js";
import {
  addChannel,
  deactivateChannel,
  getPerson,
  insertPerson,
  primaryChannel,
  setPersonStatus,
} from "../../src/db/repos/people.js";
import { T0, testDb } from "../helpers/db.js";

const T1 = "2026-12-02T18:00:00.000Z";
const T2 = "2026-12-03T18:00:00.000Z";

let db: DatabaseSync;
let p: number;

let grant: { personId: number; type: "texts"; granted: boolean; source: string };
const countConsent = () =>
  (db.prepare("SELECT count(*) AS n FROM consent_events").get() as { n: number }).n;

beforeEach(() => {
  db = testDb();
  p = insertPerson(db, { firstName: "Ana" }, T0);
  addChannel(db, p, "+14155550101", T0);
  grant = { personId: p, type: "texts", granted: true, source: "text_reply" };
});

describe("recordConsent / currentConsent", () => {
  it("null when there is no row", () => {
    expect(currentConsent(db, p, "texts")).toBeNull();
  });

  it("latest row wins (append-only)", () => {
    recordConsent(db, grant, T0);
    recordConsent(db, { ...grant, granted: false }, T1);
    expect(currentConsent(db, p, "texts")).toBe(false);
    expect(countConsent()).toBe(2);
  });

  it("stores the wording version", () => {
    recordConsent(db, { ...grant, wording: "consent-ask-v1" }, T0);
    expect(db.prepare("select wording from consent_events").get()).toEqual({
      wording: "consent-ask-v1",
    });
  });

  it("types are independent", () => {
    recordConsent(db, { ...grant, type: "outreach" }, T0);
    expect(currentConsent(db, p, "texts")).toBeNull();
    expect(currentConsent(db, p, "outreach")).toBe(true);
  });

  it("airtable_dnc texts rows are audit only", () => {
    recordConsent(db, { ...grant, granted: false, source: "airtable_dnc" }, T0);
    expect(currentConsent(db, p, "texts")).toBeNull();
  });
});

describe("canSend", () => {
  it("no consent row means no check-in send", () => {
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "no_consent" });
  });

  it("no consent row means no reply send", () => {
    expect(canSend(db, p, "reply")).toEqual({ ok: false, reason: "no_consent" });
  });

  it("no consent row allows exactly the consent ask", () => {
    expect(canSend(db, p, "consent_ask").ok).toBe(true);
  });

  it("a granted consent allows check-ins and replies but not another ask", () => {
    recordConsent(db, grant, T0);
    expect(canSend(db, p, "checkin")).toEqual({ ok: true });
    expect(canSend(db, p, "reply")).toEqual({ ok: true });
    expect(canSend(db, p, "consent_ask").ok).toBe(false);
  });

  it("a declined consent blocks the consent ask too", () => {
    recordConsent(db, { personId: p, type: "texts", granted: false, source: "no_reply" }, T0);
    expect(canSend(db, p, "consent_ask").ok).toBe(false);
  });

  it("STOP wins over a later intake-form grant", () => {
    applyStop(db, p, T0);
    recordConsent(
      db,
      { personId: p, type: "texts", granted: true, source: "intake_form", wording: "intake-2026-11" },
      T1,
    );
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "opted_out" });
  });

  it("opted-out people can get one stop confirmation", () => {
    applyStop(db, p, T0);
    expect(canSend(db, p, "stop_confirm").ok).toBe(true);
  });

  it("START restores sending", () => {
    applyStop(db, p, T0);
    applyStart(db, p, T1);
    expect(canSend(db, p, "checkin").ok).toBe(true);
  });

  it("paused people get nothing but a stop confirmation (kill switch)", () => {
    recordConsent(db, grant, T0);
    setPersonStatus(db, p, "paused", T1);
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "paused" });
    expect(canSend(db, p, "reply")).toEqual({ ok: false, reason: "paused" });
    expect(canSend(db, p, "consent_ask")).toEqual({ ok: false, reason: "paused" });
    expect(canSend(db, p, "stop_confirm").ok).toBe(true);
  });

  it("no channel means no send", () => {
    recordConsent(db, grant, T0);
    deactivateChannel(db, primaryChannel(db, p)!.id, T1);
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "no_channel" });
    expect(canSend(db, p, "stop_confirm")).toEqual({ ok: false, reason: "no_channel" });
  });

  it("Do Not Contact blocks everything, even the consent ask", () => {
    applyAirtableSignals(db, p, { doNotContact: true, hsaWaiver: false }, T0);
    expect(canSend(db, p, "consent_ask")).toEqual({ ok: false, reason: "do_not_contact" });
    expect(canSend(db, p, "stop_confirm")).toEqual({ ok: false, reason: "do_not_contact" });
    expect(canSend(db, p, "compliance")).toEqual({ ok: false, reason: "do_not_contact" });
  });

  it("Do Not Contact is checked before the channel", () => {
    applyAirtableSignals(db, p, { doNotContact: true, hsaWaiver: false }, T0);
    deactivateChannel(db, primaryChannel(db, p)!.id, T1);
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "do_not_contact" });
  });

  it("erased and unreachable block even a stop confirmation", () => {
    setPersonStatus(db, p, "erased", T0);
    expect(canSend(db, p, "stop_confirm")).toEqual({ ok: false, reason: "erased" });
    setPersonStatus(db, p, "unreachable", T0);
    expect(canSend(db, p, "stop_confirm")).toEqual({ ok: false, reason: "unreachable" });
  });

  it("unsupported language blocks sends", () => {
    const q = insertPerson(db, { firstName: "Bo", lang: "en", langSupported: false }, T0);
    addChannel(db, q, "+14155550102", T0);
    expect(canSend(db, q, "consent_ask")).toEqual({ ok: false, reason: "lang_unsupported" });
    expect(canSend(db, q, "stop_confirm").ok).toBe(true);
  });

  it("status is checked before language (R11)", () => {
    const q = insertPerson(db, { firstName: "Bo", langSupported: false, status: "paused" }, T0);
    addChannel(db, q, "+14155550102", T0);
    expect(canSend(db, q, "checkin")).toEqual({ ok: false, reason: "paused" });
  });

  it("compliance texts (HELP, crisis) reach people without a texts grant (R14)", () => {
    // no consent row
    expect(canSend(db, p, "compliance")).toEqual({ ok: true });
    // declined
    recordConsent(db, { ...grant, granted: false, source: "no_reply" }, T0);
    expect(canSend(db, p, "compliance")).toEqual({ ok: true });
    // opted out and paused
    applyStop(db, p, T1);
    expect(canSend(db, p, "compliance")).toEqual({ ok: true });
    setPersonStatus(db, p, "paused", T1);
    expect(canSend(db, p, "compliance")).toEqual({ ok: true });
    // unsupported language
    const q = insertPerson(db, { firstName: "Bo", langSupported: false }, T0);
    addChannel(db, q, "+14155550102", T0);
    expect(canSend(db, q, "compliance")).toEqual({ ok: true });
    // blocked only by do_not_contact, no_channel, erased, unreachable
    setPersonStatus(db, p, "erased", T2);
    expect(canSend(db, p, "compliance")).toEqual({ ok: false, reason: "erased" });
    setPersonStatus(db, p, "unreachable", T2);
    expect(canSend(db, p, "compliance")).toEqual({ ok: false, reason: "unreachable" });
    deactivateChannel(db, primaryChannel(db, q)!.id, T2);
    expect(canSend(db, q, "compliance")).toEqual({ ok: false, reason: "no_channel" });
  });

  it("throws for an unknown person", () => {
    expect(() => canSend(db, 9999, "checkin")).toThrow();
  });
});

describe("applyStop / applyStart", () => {
  it("STOP records texts=0 from text_reply with the message id", () => {
    const msgId = insertInbound(db, {
      personId: p,
      conversationId: null,
      body: "STOP",
      providerId: "g-1",
      at: T0,
    })!;
    applyStop(db, p, T0, msgId);
    expect(db.prepare("SELECT type, granted, source, message_id FROM consent_events").get()).toEqual({
      type: "texts",
      granted: 0,
      source: "text_reply",
      message_id: msgId,
    });
    expect(getPerson(db, p)!.status).toBe("opted_out");
  });

  it("START never lifts do_not_contact", () => {
    applyAirtableSignals(db, p, { doNotContact: true, hsaWaiver: false }, T0);
    applyStart(db, p, T1);
    expect(getPerson(db, p)!.status).toBe("do_not_contact");
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "do_not_contact" });
  });

  it("START does not lift a staff pause", () => {
    setPersonStatus(db, p, "paused", T0);
    applyStart(db, p, T1);
    expect(getPerson(db, p)!.status).toBe("paused");
  });

  it("STOP does not downgrade do_not_contact", () => {
    applyAirtableSignals(db, p, { doNotContact: true, hsaWaiver: false }, T0);
    applyStop(db, p, T1);
    expect(getPerson(db, p)!.status).toBe("do_not_contact");
    expect(currentConsent(db, p, "texts")).toBe(false);
  });
});

describe("applyAirtableSignals", () => {
  const none = { doNotContact: false, hsaWaiver: false };

  it("DNC writes an audit row, sets status and closes the open conversation", () => {
    openConversation(db, { personId: p, kind: "consent", state: "ASK_CONSENT" }, T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T1);
    expect(getPerson(db, p)!.status).toBe("do_not_contact");
    expect(getActiveConversation(db, p)).toBeUndefined();
    expect(db.prepare("SELECT type, granted, source FROM consent_events").get()).toEqual({
      type: "texts",
      granted: 0,
      source: "airtable_dnc",
    });
  });

  it("unchecking Do Not Contact returns to 'no consent on file'", () => {
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T0);
    applyAirtableSignals(db, p, none, T1);
    expect(getPerson(db, p)!.status).toBe("active");
    expect(currentConsent(db, p, "texts")).toBeNull();
    expect(canSend(db, p, "consent_ask").ok).toBe(true);
    expect(countConsent()).toBe(1);
  });

  it("is idempotent: repeated syncs write nothing new", () => {
    const s = { doNotContact: true, hsaWaiver: true, stayConnected: "yes" as const };
    applyAirtableSignals(db, p, s, T0);
    const n = countConsent();
    applyAirtableSignals(db, p, s, T1);
    applyAirtableSignals(db, p, s, T2);
    expect(countConsent()).toBe(n);
  });

  it("paused -> DNC on/off -> still paused", () => {
    recordConsent(db, grant, T0);
    setPersonStatus(db, p, "paused", T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T1);
    applyAirtableSignals(db, p, none, T2);
    expect(getPerson(db, p)!.status).toBe("paused");
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "paused" });
  });

  it("opted_out -> DNC on/off -> opted_out; a later intake-form grant is still blocked", () => {
    applyStop(db, p, T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T1);
    applyAirtableSignals(db, p, none, T2);
    expect(getPerson(db, p)!.status).toBe("opted_out");
    recordConsent(db, { ...grant, source: "intake_form", wording: "intake-2026-11" }, T2);
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "opted_out" });
  });

  it("unreachable -> DNC on/off -> unreachable", () => {
    setPersonStatus(db, p, "unreachable", T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T1);
    applyAirtableSignals(db, p, none, T2);
    expect(getPerson(db, p)!.status).toBe("unreachable");
  });

  it("STOP during DNC, then uncheck -> opted_out", () => {
    recordConsent(db, grant, T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T0);
    applyStop(db, p, T1);
    applyAirtableSignals(db, p, none, T2);
    expect(getPerson(db, p)!.status).toBe("opted_out");
  });

  it("START during DNC writes no consent row; uncheck keeps the old opt-out", () => {
    applyStop(db, p, T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T1);
    const n = countConsent();
    applyStart(db, p, T1);
    expect(countConsent()).toBe(n);
    applyAirtableSignals(db, p, none, T2);
    expect(getPerson(db, p)!.status).toBe("opted_out");
  });

  it("DNC closes the conversation as a staff action, not a STOP", () => {
    const c = openConversation(db, { personId: p, kind: "consent", state: "ASK_CONSENT" }, T0);
    applyAirtableSignals(db, p, { ...none, doNotContact: true }, T1);
    expect(getConversation(db, c)!.close_reason).toBe("staff_takeover");
  });

  it("an unchecked DNC on a person who never had it changes nothing", () => {
    setPersonStatus(db, p, "opted_out", T0);
    applyAirtableSignals(db, p, none, T1);
    expect(getPerson(db, p)!.status).toBe("opted_out");
    expect(countConsent()).toBe(0);
  });

  it("outreach and funder_share never allow a check-in", () => {
    applyAirtableSignals(db, p, { doNotContact: false, hsaWaiver: true, stayConnected: "yes" }, T0);
    expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "no_consent" });
    expect(canSend(db, p, "consent_ask").ok).toBe(true);
    expect(currentConsent(db, p, "funder_share")).toBe(true);
    expect(currentConsent(db, p, "outreach")).toBe(true);
  });

  it("'stay connected: no' means never sending the consent ask", () => {
    applyAirtableSignals(db, p, { ...none, stayConnected: "no" }, T0);
    expect(currentConsent(db, p, "texts")).toBe(false);
    expect(canSend(db, p, "consent_ask").ok).toBe(false);
  });

  it("a stale 'stay connected: no' does not override a later YES by text", () => {
    applyAirtableSignals(db, p, { ...none, stayConnected: "no" }, T0);
    recordConsent(db, grant, T1);
    applyAirtableSignals(db, p, { ...none, stayConnected: "no" }, T2);
    expect(currentConsent(db, p, "texts")).toBe(true);
  });

  it("null / missing stayConnected writes nothing", () => {
    applyAirtableSignals(db, p, { ...none, stayConnected: null }, T0);
    applyAirtableSignals(db, p, none, T0);
    expect(countConsent()).toBe(0);
  });
});
