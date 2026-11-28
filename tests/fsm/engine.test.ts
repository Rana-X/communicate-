import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { InboundMessage } from "../../src/channels/channel.js";
import { applyStop, canSend, currentConsent } from "../../src/compliance/consent.js";
import { ensureCheckin, getCheckin } from "../../src/db/repos/checkins.js";
import { closeConversation, getActiveConversation, getConversation } from "../../src/db/repos/conversations.js";
import { getPerson, primaryChannel } from "../../src/db/repos/people.js";
import { getOpenPlacement, openPlacement } from "../../src/db/repos/placements.js";
import { listTasks } from "../../src/db/repos/tasks.js";
import { applyTimeout, handleInbound, startCheckin, startConsent } from "../../src/fsm/engine.js";
import { sendTemplate } from "../../src/fsm/outbound.js";
import { render, type TemplateVars } from "../../src/i18n/index.js";
import type { ExtractFn, LlmSlice } from "../../src/nlu/index.js";
import type { ReplyExtraction } from "../../src/nlu/schemas.js";
import { takeDue } from "../../src/sync/outbox.js";
import { FakeClock } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";
import { undeliverable } from "../helpers/fakeChannel.js";
import { makeDeps, makePerson } from "../helpers/fixtures.js";
import { NoSpaceError } from "../../src/channels/imessage.js";

let db: DatabaseSync;
let clock: FakeClock;
let deps: ReturnType<typeof makeDeps>;

beforeEach(() => {
  db = testDb();
  clock = new FakeClock(T0);
  deps = makeDeps(db, clock);
});

const inMsg = (from: string, body: string, id: string = randomUUID()): InboundMessage => ({
  providerId: id,
  from,
  body,
  receivedAt: clock.now(),
});

const vEn: TemplateVars = {
  name: "Maria",
  staff: "Sam",
  org: "Farming Hope",
  staffPhone: "(415) 555-0100",
  employer: "Sunrise Bakery",
  months: "3 months",
};
const vEs: TemplateVars = { ...vEn, months: "3 meses" };

const g3m = (personId: number) => ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })!;

const bodies = () => deps.channel.sent.map((s) => s.body);

const extraction = (o: Partial<ReplyExtraction> = {}): ReplyExtraction => ({
  employed: "yes",
  employer: null,
  job_title: null,
  wage_per_hour: null,
  hours_per_week: null,
  pay_basis: null,
  pay_amount: null,
  language: "en",
  needs_help: false,
  intent: "answer",
  confidence: 0.95,
  ...o,
});

function messageRows() {
  return db.prepare("SELECT direction, template_id, dedupe_key, status, conversation_id, llm_json FROM messages ORDER BY id").all() as {
    direction: string;
    template_id: string | null;
    dedupe_key: string | null;
    status: string;
    conversation_id: number | null;
    llm_json: string | null;
  }[];
}

describe("check-in flows", () => {
  it("runs the EN happy path end to end", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    expect(await startCheckin(deps, id)).toBe("started");
    for (const b of ["yes", "$24", "pretty good", "3"]) expect(await handleInbound(deps, inMsg(phone, b))).toBe("handled");
    expect(bodies()).toEqual([
      render("checkin_ask", "en", vEn),
      render("ask_wage", "en", vEn),
      render("ask_how", "en", vEn),
      render("offer_menu", "en", vEn),
      render("intro_requested", "en", vEn),
    ]);
    expect(deps.channel.sent.every((s) => s.to === phone)).toBe(true);
    expect(getCheckin(db, id)).toMatchObject({ status: "answered", employed: "yes", same_employer: 1, wage_cents: 2400, pay_basis: "hour" });
    expect(getCheckin(db, id)!.sent_at).toBe(T0);
    expect(getCheckin(db, id)!.answered_at).toBe(T0);
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "intro_approve", person_id: personId }));
    expect(takeDue(db, "airtable", T0, 10).map((o) => o.row_id)).toEqual([id]);
    expect(getActiveConversation(db, personId)).toBeUndefined();
    // Every outbound row is marked sent, keyed by the check-in.
    const out = messageRows().filter((m) => m.direction === "out");
    expect(out.map((m) => m.status)).toEqual(["sent", "sent", "sent", "sent", "sent"]);
    expect(out[0]!.dedupe_key).toBe(`checkin:${id}:ask`);
  });

  it("runs the ES path with 'sí' and Spanish templates", async () => {
    const { personId, phone } = makePerson(db, { lang: "es" });
    const id = g3m(personId);
    expect(await startCheckin(deps, id)).toBe("started");
    for (const b of ["Sí", "18", "bien", "1"]) await handleInbound(deps, inMsg(phone, b));
    expect(bodies()).toEqual([
      render("checkin_ask", "es", vEs),
      render("ask_wage", "es", vEs),
      render("ask_how", "es", vEs),
      render("offer_menu", "es", vEs),
      render("offer_pay_soon", "es", vEs),
    ]);
    expect(bodies()[0]).toContain("3 meses");
    expect(getCheckin(db, id)).toMatchObject({ status: "answered", employed: "yes", wage_cents: 1800 });
  });

  it("employer unknown: open ask, then ask_job", async () => {
    const { personId, phone } = makePerson(db, { employerKnown: false });
    const id = g3m(personId);
    expect(await startCheckin(deps, id)).toBe("started");
    expect(bodies()).toEqual([render("checkin_ask_open", "en", vEn)]);
    await handleInbound(deps, inMsg(phone, "yes"));
    expect(bodies()[1]).toBe(render("ask_job", "en", vEn));
    expect(getActiveConversation(db, personId)!.state).toBe("ASK_JOB");
  });

  it("the LLM sees the redacted reply plus lang and question only", async () => {
    const calls: { text: string; slice: LlmSlice | undefined }[] = [];
    const extract: ExtractFn = async (text, slice) => {
      calls.push({ text, slice });
      return { ok: true, extraction: extraction({ wage_per_hour: 24, pay_basis: "hour" }), json: '{"x":1}' };
    };
    deps = makeDeps(db, clock, { extract });
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    const body = "still there, making 24 an hour now";
    await handleInbound(deps, inMsg(phone, body));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice).toEqual({ lang: "en", question: "checkin_ask" });
    expect(calls[0]!.text).toBe(body);
    expect(calls[0]!.text).not.toMatch(/Maria|Sunrise/);
    // The model's JSON is stored on the inbound row.
    expect(messageRows().find((m) => m.direction === "in")!.llm_json).toBe('{"x":1}');
  });

  it("stores the context-card slice in ctx_json", async () => {
    const { personId } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    const conv = getActiveConversation(db, personId)!;
    const ctx = JSON.parse(conv.ctx_json);
    expect(ctx.card.job.employer).toBe("Sunrise Bakery");
    expect(ctx.employerName).toBe("Sunrise Bakery");
    expect(ctx.milestone).toBe("g3m");
    expect(conv.kind).toBe("checkin");
    expect(conv.last_out_at).toBe(T0);
  });

  it("never calls channel.send when canSend fails", async () => {
    const { personId } = makePerson(db, { consent: null });
    const id = g3m(personId);
    deps.channel.onSend = () => {
      throw new Error("must not be called");
    };
    expect(await startCheckin(deps, id)).toBe("blocked");
    expect(deps.channel.sent).toHaveLength(0);
    expect(messageRows()).toEqual([]);
    expect(getActiveConversation(db, personId)).toBeUndefined();
    expect(getCheckin(db, id)!.status).toBe("due"); // nothing on file: not a "no"
  });

  it("consent explicitly declined: the check-in is skipped (no_consent)", async () => {
    const { personId } = makePerson(db, { consent: false });
    const id = g3m(personId);
    expect(await startCheckin(deps, id)).toBe("blocked");
    expect(getCheckin(db, id)).toMatchObject({ status: "skipped", skip_reason: "no_consent" });
    expect(deps.channel.sent).toHaveLength(0);
  });

  it("startCheckin is blocked while another conversation is open", async () => {
    const { personId } = makePerson(db);
    expect(await startCheckin(deps, g3m(personId))).toBe("started");
    const g6m = ensureCheckin(db, { personId, milestone: "g6m", dueOn: "2027-03-01" })!;
    expect(await startCheckin(deps, g6m)).toBe("blocked");
    expect(getCheckin(db, g6m)!.status).toBe("due");
    expect(deps.channel.sent).toHaveLength(1);
  });

  it("opted-out person: startCheckin is blocked", async () => {
    const { personId, phone } = makePerson(db);
    await handleInbound(deps, inMsg(phone, "STOP"));
    expect(await startCheckin(deps, g3m(personId))).toBe("blocked");
    expect(deps.channel.sent).toHaveLength(1); // the stop confirmation only
  });

  it("STOP mid-flow: one confirmation, conversation closed, partial answer kept", async () => {
    const { personId, phone } = makePerson(db, { lang: "es" });
    const id = g3m(personId);
    await startCheckin(deps, id);
    await handleInbound(deps, inMsg(phone, "yes"));
    await handleInbound(deps, inMsg(phone, "ALTO"));
    expect(bodies().at(-1)).toBe(render("stop_confirm", "es", vEs));
    expect(bodies().filter((b) => b === render("stop_confirm", "es", vEs))).toHaveLength(1);
    expect(getActiveConversation(db, personId)).toBeUndefined();
    expect(getCheckin(db, id)!.employed).toBe("yes");
    expect(getPerson(db, personId)!.status).toBe("opted_out");
    expect(currentConsent(db, personId, "texts")).toBe(false);
    // The consent row points at the inbound STOP message.
    const row = db.prepare("SELECT message_id FROM consent_events ORDER BY id DESC LIMIT 1").get() as { message_id: number };
    const msg = db.prepare("SELECT direction, body FROM messages WHERE id = ?").get(row.message_id) as { direction: string; body: string };
    expect(msg).toEqual({ direction: "in", body: "ALTO" });
  });

  it("ignores a replayed inbound provider id", async () => {
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    expect(await handleInbound(deps, inMsg(phone, "yes", "p-1"))).toBe("handled");
    const n = deps.channel.sent.length;
    expect(await handleInbound(deps, inMsg(phone, "yes", "p-1"))).toBe("duplicate");
    expect(deps.channel.sent).toHaveLength(n);
    expect(getActiveConversation(db, personId)!.state).toBe("ASK_WAGE");
  });

  it("startCheckin twice sends one ask (dedupe_key)", async () => {
    const { personId } = makePerson(db);
    const id = g3m(personId);
    expect(await startCheckin(deps, id)).toBe("started");
    closeConversation(db, getActiveConversation(db, personId)!.id, "timeout", T0);
    await startCheckin(deps, id);
    expect(deps.channel.sent).toHaveLength(1);
    expect(messageRows().filter((m) => m.direction === "out")).toHaveLength(1);
  });

  it("persists needs_review and the review reason as a list", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    await startCheckin(deps, id);
    await handleInbound(deps, inMsg(phone, "yes"));
    await handleInbound(deps, inMsg(phone, "$120")); // out of the hourly band
    const row = getCheckin(db, id)!;
    expect(row.needs_review).toBe(1);
    expect(JSON.parse(row.review_reasons)).toEqual(["wage_out_of_band"]);
    expect(row.wage_cents).toBeNull();
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "review", checkin_id: id }));
    expect(takeDue(db, "task_sink", T0, 10).length).toBeGreaterThan(0);
  });

  it("a new employer closes the old placement and opens a new one (job history only)", async () => {
    const extract: ExtractFn = async () => ({
      ok: true,
      extraction: extraction({ employer: "Tartine", wage_per_hour: 25, pay_basis: "hour" }),
      json: "{}",
    });
    deps = makeDeps(db, clock, { extract });
    const { personId, phone } = makePerson(db);
    const oldId = openPlacement(db, { personId, employerText: "Sunrise Bakery", source: "legacy" }, T0);
    const id = g3m(personId);
    await startCheckin(deps, id);
    await handleInbound(deps, inMsg(phone, "I moved to Tartine, 25 an hour"));
    const old = db.prepare("SELECT ended_on, end_reason FROM placements WHERE id = ?").get(oldId);
    expect(old).toEqual({ ended_on: "2026-12-01", end_reason: "changed_job" });
    expect(getOpenPlacement(db, personId)).toMatchObject({ employer_text: "Tartine", source: "checkin", started_on: null });
    expect(getCheckin(db, id)).toMatchObject({ same_employer: 0, employer_text: "Tartine", wage_cents: 2500 });
  });
});

describe("consent flow", () => {
  it("asks once, records a YES with its message id, and thanks them", async () => {
    const { personId, phone } = makePerson(db, { consent: null });
    expect(await startConsent(deps, personId)).toBe("started");
    expect(bodies()).toEqual([render("consent_ask", "en", vEn)]);
    expect(await handleInbound(deps, inMsg(phone, "SÍ"))).toBe("handled");
    expect(bodies()[1]).toBe(render("consent_yes", "en", vEn));
    expect(currentConsent(db, personId, "texts")).toBe(true);
    const row = db.prepare("SELECT message_id, wording FROM consent_events WHERE source = 'text_reply' ORDER BY id DESC LIMIT 1").get() as {
      message_id: number;
      wording: string;
    };
    expect(row.message_id).toBeGreaterThan(0);
    expect(row.wording).toBe("consent-ask-v1");
    // A consent ask is never sent twice, even if a second consent conversation is started.
    expect(await startConsent(deps, personId)).toBe("blocked");
  });

  it("a second consent conversation for the same person reuses the dedupe key", async () => {
    const { personId } = makePerson(db, { consent: null });
    await startConsent(deps, personId);
    closeConversation(db, getActiveConversation(db, personId)!.id, "timeout", T0);
    expect(await startConsent(deps, personId)).toBe("started");
    expect(deps.channel.sent).toHaveLength(1);
  });
});

describe("inbound routing", () => {
  it("unknown number: no reply, low system task", async () => {
    makePerson(db);
    expect(await handleInbound(deps, inMsg("+14155559999", "hola"))).toBe("unknown_number");
    expect(deps.channel.sent).toEqual([]);
    const tasks = listTasks(db);
    expect(tasks).toEqual([expect.objectContaining({ type: "system", priority: "low", person_id: null })]);
    expect(tasks[0]!.note).not.toMatch(/\d{3}/); // no phone number in the staff note
    expect(messageRows()).toEqual([expect.objectContaining({ direction: "in", conversation_id: null })]);
  });

  it("a replayed unknown-number text opens no second task", async () => {
    await handleInbound(deps, inMsg("+14155559999", "hola", "u-1"));
    expect(await handleInbound(deps, inMsg("+14155559999", "hola", "u-1"))).toBe("duplicate");
    expect(listTasks(db)).toHaveLength(1);
  });

  it("routes '(415) 555-0101'-style handles and drops email handles (Review Focus 1)", async () => {
    makePerson(db, { phone: "+14155550101" });
    expect(await handleInbound(deps, inMsg("+1 (415) 555-0101", "STOP"))).toBe("handled");
    expect(await handleInbound(deps, inMsg("x@icloud.com", "hi"))).toBe("unknown_number");
  });

  it("opted-out person texting 'ok' gets no reply", async () => {
    const { personId, phone } = makePerson(db);
    applyStop(db, personId, T0);
    expect(await handleInbound(deps, inMsg(phone, "ok"))).toBe("ignored_opted_out");
    expect(deps.channel.sent).toHaveLength(0);
    expect(messageRows()).toEqual([expect.objectContaining({ direction: "in" })]);
    expect(getActiveConversation(db, personId)).toBeUndefined();
  });

  it("opted-out person never reaches the LLM", async () => {
    let called = 0;
    deps = makeDeps(db, clock, {
      extract: async () => {
        called += 1;
        return { ok: false, reason: "failed" };
      },
    });
    const { personId, phone } = makePerson(db);
    applyStop(db, personId, T0);
    expect(await handleInbound(deps, inMsg(phone, "can you call me sometime"))).toBe("ignored_opted_out");
    expect(called).toBe(0);
  });

  it("opted-out person texting HELP gets the info text (R14)", async () => {
    const { personId, phone } = makePerson(db);
    applyStop(db, personId, T0);
    expect(await handleInbound(deps, inMsg(phone, "HELP"))).toBe("handled");
    expect(bodies()).toEqual([render("help_info", "en", vEn)]);
    expect(getPerson(db, personId)!.status).toBe("opted_out");
    expect(getActiveConversation(db, personId)).toBeUndefined();
  });

  it("START after STOP re-subscribes and confirms", async () => {
    const { personId, phone } = makePerson(db);
    expect(await handleInbound(deps, inMsg(phone, "STOP"))).toBe("handled");
    expect(bodies()).toEqual([render("stop_confirm", "en", vEn)]);
    expect(await handleInbound(deps, inMsg(phone, "START"))).toBe("handled");
    expect(bodies()[1]).toBe(render("start_confirm", "en", vEn));
    expect(canSend(db, personId, "checkin")).toEqual({ ok: true });
    expect(getActiveConversation(db, personId)).toBeUndefined();
  });

  it("STOP with no open conversation goes through transition from IDLE", async () => {
    const { personId, phone } = makePerson(db);
    expect(await handleInbound(deps, inMsg(phone, "stop"))).toBe("handled");
    expect(getPerson(db, personId)!.status).toBe("opted_out");
    const conv = db.prepare("SELECT kind, close_reason, closed_at FROM conversations").all();
    expect(conv).toEqual([{ kind: "inbound", close_reason: "stop", closed_at: T0 }]);
    // The inbound message is attached to the conversation it opened.
    expect(messageRows()[0]!.conversation_id).not.toBeNull();
  });

  it("grad texts first 'perdí mi trabajo' with no LLM -> review, never ignored", async () => {
    const { personId, phone } = makePerson(db);
    expect(await handleInbound(deps, inMsg(phone, "perdí mi trabajo"))).toBe("handled");
    const rows = db.prepare("SELECT kind FROM conversations WHERE person_id = ?").all(personId);
    expect(rows).toEqual([{ kind: "inbound" }]);
    // Never a dangling open conversation that would block check-ins.
    const active = getActiveConversation(db, personId);
    if (active) expect(active.state).not.toBe("IDLE");
    expect(listTasks(db).length).toBeGreaterThan(0);
  });

  it("group messages are ignored", async () => {
    const { phone } = makePerson(db);
    expect(await handleInbound(deps, { ...inMsg(phone, "hi"), isGroup: true })).toBe("ignored_group");
    expect(messageRows()).toEqual([]);
  });
});

describe("sendTemplate (the outbound gate)", () => {
  it("reserves the message row (queued) before calling the channel", async () => {
    const { personId } = makePerson(db);
    let seen: unknown;
    deps.channel.onSend = () => {
      seen = db.prepare("SELECT status, dedupe_key FROM messages").all();
    };
    expect(await sendTemplate(deps, { personId, conversationId: null, template: "help_info", dedupeKey: "k1", purpose: "compliance" })).toBe("sent");
    expect(seen).toEqual([{ status: "queued", dedupe_key: "k1" }]);
    expect(messageRows()[0]!.status).toBe("sent");
  });

  it("blocked: nothing written, nothing sent", async () => {
    const { personId } = makePerson(db, { consent: null });
    expect(await sendTemplate(deps, { personId, conversationId: null, template: "ask_how", dedupeKey: "k1", purpose: "reply" })).toBe("blocked");
    expect(messageRows()).toEqual([]);
    expect(deps.channel.sent).toEqual([]);
  });

  it("duplicate dedupe key: not sent again", async () => {
    const { personId } = makePerson(db);
    const req = { personId, conversationId: null, template: "help_info" as const, dedupeKey: "k1", purpose: "compliance" as const };
    expect(await sendTemplate(deps, req)).toBe("sent");
    expect(await sendTemplate(deps, req)).toBe("duplicate");
    expect(deps.channel.sent).toHaveLength(1);
  });

  it("an undeliverable send is marked failed and counted; a later success resets the count", async () => {
    const { personId } = makePerson(db);
    deps.channel.errors.push(undeliverable());
    expect(await sendTemplate(deps, { personId, conversationId: null, template: "help_info", dedupeKey: "k1", purpose: "compliance" })).toBe("failed");
    expect(messageRows()[0]!.status).toBe("failed");
    expect(primaryChannel(db, personId)!.fail_count).toBe(1);
    expect(await sendTemplate(deps, { personId, conversationId: null, template: "help_info", dedupeKey: "k2", purpose: "compliance" })).toBe("sent");
    expect(primaryChannel(db, personId)!.fail_count).toBe(0);
  });

  it("two undeliverable failures in a row: channel inactive, person unreachable, task (design §6a)", async () => {
    const { personId } = makePerson(db);
    for (const k of ["k1", "k2"]) {
      deps.channel.errors.push(undeliverable());
      await sendTemplate(deps, { personId, conversationId: null, template: "help_info", dedupeKey: k, purpose: "compliance" });
    }
    expect(primaryChannel(db, personId)).toBeUndefined();
    expect(getPerson(db, personId)!.status).toBe("unreachable");
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "system", person_id: personId }));
  });

  it("templates without {months} render outside a check-in (R19)", async () => {
    const { personId } = makePerson(db, { lang: "es" });
    expect(await sendTemplate(deps, { personId, conversationId: null, template: "start_confirm", dedupeKey: "k1", purpose: "reply" })).toBe("sent");
    expect(bodies()).toEqual([render("start_confirm", "es", vEs)]);
  });

  it("employer falls back to 'your job' / 'tu trabajo' when unknown", async () => {
    const { personId } = makePerson(db, { lang: "es", employerKnown: false });
    const id = g3m(personId);
    await startCheckin(deps, id);
    const conv = getActiveConversation(db, personId)!;
    expect(await sendTemplate(deps, { personId, conversationId: conv.id, template: "nudge1", dedupeKey: "n1", purpose: "checkin" })).toBe("sent");
    expect(bodies().at(-1)).toBe(render("nudge1", "es", { ...vEs, employer: "tu trabajo" }));
  });
});

describe("T7 effects: PAUSE, WRONG_NUMBER, no-reply CONSENT", () => {
  it("PAUSE: an unsure 'stop' pauses the person, opens review, closes; no text", async () => {
    deps = makeDeps(db, clock, {
      extract: async () => ({ ok: true, extraction: extraction({ intent: "stop", confidence: 0.5 }), json: "{}" }),
    });
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    await handleInbound(deps, inMsg(phone, "maybe stop these idk"));
    expect(getPerson(db, personId)!.status).toBe("paused");
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "review", person_id: personId }));
    expect(getActiveConversation(db, personId)).toBeUndefined();
    expect(deps.channel.sent).toHaveLength(1); // the ask only
    expect(canSend(db, personId, "checkin")).toEqual({ ok: false, reason: "paused" });
  });

  it("WRONG_NUMBER: channel off, person unreachable, wrong_number task, no reply", async () => {
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    expect(await handleInbound(deps, inMsg(phone, "wrong number"))).toBe("handled");
    expect(primaryChannel(db, personId)).toBeUndefined();
    expect(getPerson(db, personId)!.status).toBe("unreachable");
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "wrong_number", person_id: personId }));
    expect(deps.channel.sent).toHaveLength(1);
    // The number no longer routes to this person.
    expect(await handleInbound(deps, inMsg(phone, "hello?"))).toBe("unknown_number");
  });

  it("no-reply CONSENT: give-up records a 'no' (no_reply), closes, sends nothing", async () => {
    const { personId } = makePerson(db, { consent: null });
    await startConsent(deps, personId);
    const conv = getActiveConversation(db, personId)!;
    clock.advanceHours(72);
    await applyTimeout(deps, conv.id, "consentNudge");
    expect(bodies()).toEqual([render("consent_ask", "en", vEn), render("consent_nudge", "en", vEn)]);
    clock.advanceHours(168);
    await applyTimeout(deps, conv.id, "consentGiveUp");
    expect(deps.channel.sent).toHaveLength(2);
    expect(currentConsent(db, personId, "texts")).toBe(false);
    const row = db.prepare("SELECT source, message_id FROM consent_events ORDER BY id DESC LIMIT 1").get();
    expect(row).toEqual({ source: "no_reply", message_id: null });
    expect(getConversation(db, conv.id)!.close_reason).toBe("timeout");
    expect(await startConsent(deps, personId)).toBe("blocked"); // never asked again
  });
});

describe("crisis (R-crisis)", () => {
  it("STOP plus crisis words: opt out, urgent task, crisis text then stop confirmation", async () => {
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    expect(await handleInbound(deps, inMsg(phone, "STOP\nI want to die"))).toBe("handled");
    expect(getPerson(db, personId)!.status).toBe("opted_out");
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "needs_help", priority: "urgent", person_id: personId }));
    expect(bodies().slice(1)).toEqual([render("crisis", "en", vEn), render("stop_confirm", "en", vEn)]);
    expect(getActiveConversation(db, personId)).toBeUndefined();
  });

  it("STOP alone opens no crisis task", async () => {
    const { phone } = makePerson(db);
    await handleInbound(deps, inMsg(phone, "STOP\nok"));
    expect(listTasks(db).filter((t) => t.type === "needs_help")).toEqual([]);
    expect(bodies()).toEqual([render("stop_confirm", "en", vEn)]);
  });

  it("an opted-out person's crisis text still gets the crisis template and an urgent task", async () => {
    const { personId, phone } = makePerson(db);
    applyStop(db, personId, T0);
    expect(await handleInbound(deps, inMsg(phone, "no tengo donde dormir"))).toBe("handled");
    expect(bodies()).toEqual([render("crisis", "en", vEn)]);
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "needs_help", priority: "urgent" }));
    expect(getPerson(db, personId)!.status).toBe("opted_out");
  });

  it("an opted-out person's 'STOP + crisis' message is not ignored", async () => {
    const { personId, phone } = makePerson(db);
    applyStop(db, personId, T0);
    expect(await handleInbound(deps, inMsg(phone, "stop\nquiero morir"))).toBe("handled");
    expect(bodies()).toEqual([render("crisis", "en", vEn)]);
  });
});

describe("W3 review fixes", () => {
  it("C1: a throw before the step commits, then a replay of the same STOP, opts the person out", async () => {
    const { personId, phone } = makePerson(db);
    const real = deps.nlu;
    let calls = 0;
    deps.nlu = {
      parse: async (...args) => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
        return real.parse(...args);
      },
    };
    await expect(handleInbound(deps, inMsg(phone, "STOP", "p-stop"))).rejects.toThrow("boom");
    expect(messageRows()).toEqual([]); // nothing stored: the replay is not a duplicate
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "system", priority: "urgent", person_id: personId }));
    expect(await handleInbound(deps, inMsg(phone, "STOP", "p-stop"))).toBe("handled");
    expect(getPerson(db, personId)!.status).toBe("opted_out");
    expect(bodies()).toEqual([render("stop_confirm", "en", vEn)]);
  });

  it("C1: a throw inside the step transaction rolls the stored message back too", async () => {
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON consent_events BEGIN SELECT RAISE(ABORT, 'boom'); END;");
    await expect(handleInbound(deps, inMsg(phone, "ALTO", "p-alto"))).rejects.toThrow();
    expect(messageRows().filter((m) => m.direction === "in")).toEqual([]);
    expect(getActiveConversation(db, personId)!.state).toBe("ASK_EMPLOYED"); // state not half-applied
    db.exec("DROP TRIGGER boom");
    expect(await handleInbound(deps, inMsg(phone, "ALTO", "p-alto"))).toBe("handled");
    expect(getPerson(db, personId)!.status).toBe("opted_out");
    expect(bodies().at(-1)).toBe(render("stop_confirm", "en", vEn));
  });

  it("I1: two texts from one person at once are applied in order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = deps.nlu;
    deps.nlu = { parse: async (...args) => (await gate, real.parse(...args)) };
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    const a = handleInbound(deps, inMsg(phone, "yes"));
    const b = handleInbound(deps, inMsg(phone, "$24"));
    release();
    expect(await Promise.all([a, b])).toEqual(["handled", "handled"]);
    expect(bodies().slice(1)).toEqual([render("ask_wage", "en", vEn), render("ask_how", "en", vEn)]);
    expect(getActiveConversation(db, personId)!.state).toBe("ASK_HOW");
  });

  it("I2: a failed first ask leaves the check-in due and a later start re-sends it", async () => {
    const { personId } = makePerson(db);
    const id = g3m(personId);
    deps.channel.failNext = true;
    expect(await startCheckin(deps, id)).toBe("blocked");
    expect(getCheckin(db, id)).toMatchObject({ status: "due", sent_at: null });
    expect(getActiveConversation(db, personId)).toBeUndefined();
    expect(await startCheckin(deps, id)).toBe("started");
    expect(bodies()).toEqual([render("checkin_ask", "en", vEn)]);
    expect(getCheckin(db, id)!.status).toBe("sent");
    const out = messageRows().filter((m) => m.direction === "out");
    expect(out).toHaveLength(1);
    expect(out[0]!.status).toBe("sent");
  });

  it("I3: a restarted check-in re-uses only the ask key; later replies still go out", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    await startCheckin(deps, id);
    closeConversation(db, getActiveConversation(db, personId)!.id, "timeout", T0);
    db.prepare("UPDATE checkins SET status = 'due' WHERE id = ?").run(id);
    expect(await startCheckin(deps, id)).toBe("started");
    expect(deps.channel.sent).toHaveLength(1); // the ask is not repeated
    await handleInbound(deps, inMsg(phone, "yes"));
    expect(bodies()).toEqual([render("checkin_ask", "en", vEn), render("ask_wage", "en", vEn)]);
  });

  it("I4: crisis words raise an open normal needs_help task to urgent and queue the alert", async () => {
    const { personId, phone } = makePerson(db);
    const t = db
      .prepare("INSERT INTO tasks(person_id, type, priority, note, created_at) VALUES (?, 'needs_help', 'normal', 'asked for help', ?) RETURNING id")
      .get(personId, T0) as { id: number };
    expect(await handleInbound(deps, inMsg(phone, "I want to die"))).toBe("handled");
    expect(bodies()).toEqual([render("crisis", "en", vEn)]);
    const tasks = listTasks(db).filter((x) => x.type === "needs_help");
    expect(tasks).toEqual([expect.objectContaining({ id: t.id, priority: "urgent", note: "crisis words" })]);
    expect(takeDue(db, "task_sink", T0, 10)).toContainEqual(expect.objectContaining({ row_id: t.id, urgent: 1 }));
  });
});

describe("integration review 1 fixes", () => {
  const ask = (personId: number, k = "k1") =>
    sendTemplate(deps, { personId, conversationId: null, template: "help_info", dedupeKey: k, purpose: "compliance" });

  it("C1: NoSpaceError on the first ask: conversation waits, check-in not sent, never unreachable, key retryable", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    deps.channel.errors.push(new NoSpaceError(phone));
    expect(await startCheckin(deps, id)).toBe("started");
    expect(getActiveConversation(db, personId)).toMatchObject({ kind: "checkin", state: "ASK_EMPLOYED" });
    expect(getCheckin(db, id)).toMatchObject({ status: "due", sent_at: null });
    expect(getPerson(db, personId)!.status).toBe("active");
    expect(primaryChannel(db, personId)!.fail_count).toBe(0);
    // The nudge later fails the same way: still nothing counted.
    deps.channel.errors.push(new NoSpaceError(phone));
    clock.advanceHours(48);
    await applyTimeout(deps, getActiveConversation(db, personId)!.id, "nudge1");
    expect(primaryChannel(db, personId)).toMatchObject({ active: 1, fail_count: 0 });
    expect(getPerson(db, personId)!.status).toBe("active");
    // The ask's dedupe key was not burned: a retry with the same key goes out.
    const row = messageRows().find((m) => m.dedupe_key === `checkin:${id}:ask`)!;
    expect(row.status).toBe("failed");
    const convId = getActiveConversation(db, personId)!.id;
    expect(await sendTemplate(deps, { personId, conversationId: convId, template: "checkin_ask", dedupeKey: `checkin:${id}:ask`, purpose: "checkin" })).toBe("sent");
  });

  it("C1: transient errors never mark the number dead; the failed key is retried", async () => {
    const { personId } = makePerson(db);
    for (let i = 0; i < 3; i++) {
      deps.channel.failNext = true;
      expect(await ask(personId)).toBe("failed");
    }
    expect(primaryChannel(db, personId)).toMatchObject({ active: 1, fail_count: 0 });
    expect(getPerson(db, personId)!.status).toBe("active");
    expect(await ask(personId)).toBe("sent"); // same key k1, retaken
    expect(messageRows().filter((m) => m.dedupe_key === "k1")).toHaveLength(1);
  });

  it("C1: a transient failure of the first ask undoes the start so the next tick retries", async () => {
    const { personId } = makePerson(db);
    const id = g3m(personId);
    deps.channel.failNext = true;
    expect(await startCheckin(deps, id)).toBe("blocked");
    expect(getCheckin(db, id)!.status).toBe("due");
    expect(getActiveConversation(db, personId)).toBeUndefined();
  });

  it("C1: two undeliverable errors in ONE step count once (STOP + crisis)", async () => {
    const { personId, phone } = makePerson(db);
    deps.channel.errors.push(undeliverable(), undeliverable());
    await handleInbound(deps, inMsg(phone, "STOP\nI want to die"));
    expect(primaryChannel(db, personId)).toMatchObject({ active: 1, fail_count: 1 });
    expect(getPerson(db, personId)!.status).toBe("opted_out");
  });

  it("C3: crisis while a needs_help task is open -> that task is urgent and the alert is queued", async () => {
    const { personId, phone } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    for (const b of ["yes", "$24"]) await handleInbound(deps, inMsg(phone, b));
    // ASK_HOW: an LLM-free "how's it going" is free text, so open the help task the way ASK_HOW would.
    db.prepare("INSERT INTO tasks(person_id, type, priority, note, created_at) VALUES (?, 'needs_help', 'normal', 'asked for help', ?)").run(personId, T0);
    db.exec("DELETE FROM outbox WHERE target = 'task_sink'");
    await handleInbound(deps, inMsg(phone, "honestly I want to die"));
    const help = listTasks(db, { type: "needs_help", status: "open" });
    expect(help).toEqual([expect.objectContaining({ priority: "urgent", note: "crisis words" })]);
    expect(takeDue(db, "task_sink", T0, 10)).toEqual([expect.objectContaining({ row_id: help[0]!.id, urgent: 1 })]);
    expect(bodies().at(-1)).toBe(render("crisis", "en", vEn));
  });

  it("I4: a late answer after no_response is applied to that check-in and saved", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    await startCheckin(deps, id);
    clock.advanceHours(312);
    await applyTimeout(deps, getActiveConversation(db, personId)!.id, "noResponse");
    expect(getCheckin(db, id)!.status).toBe("no_response");
    clock.advanceHours(24);
    expect(await handleInbound(deps, inMsg(phone, "yes"))).toBe("handled");
    expect(bodies().at(-1)).toBe(render("ask_wage", "en", vEn));
    expect(getCheckin(db, id)).toMatchObject({ status: "answered", employed: "yes", same_employer: 1 });
    expect(getActiveConversation(db, personId)).toMatchObject({ kind: "checkin", checkin_id: id, state: "ASK_WAGE" });
    await handleInbound(deps, inMsg(phone, "$24"));
    expect(getCheckin(db, id)!.wage_cents).toBe(2400);
  });

  it("I4: an unclear late reply goes to staff on that check-in (review), never dropped", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    await startCheckin(deps, id);
    clock.advanceHours(312);
    await applyTimeout(deps, getActiveConversation(db, personId)!.id, "noResponse");
    await handleInbound(deps, inMsg(phone, "sorry been busy, things are complicated"));
    expect(getCheckin(db, id)!.status).toBe("review");
    expect(bodies().at(-1)).toBe(render("thanks_review", "en", vEn));
    expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "review", checkin_id: id }));
  });

  it("I4: a stale check-in is not reopened", async () => {
    const { personId, phone } = makePerson(db);
    const id = g3m(personId);
    await startCheckin(deps, id);
    clock.advanceHours(312);
    await applyTimeout(deps, getActiveConversation(db, personId)!.id, "noResponse");
    clock.advanceDays(40); // past g3m's 30-day stale window
    await handleInbound(deps, inMsg(phone, "yes"));
    expect(getCheckin(db, id)!.status).toBe("no_response");
  });
});

describe("applyTimeout", () => {
  it("nudge1 sends the nudge with the employer and counts it", async () => {
    const { personId } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    const conv = getActiveConversation(db, personId)!;
    clock.advanceHours(48);
    await applyTimeout(deps, conv.id, "nudge1");
    expect(bodies()[1]).toBe(render("nudge1", "en", vEn));
    expect(getConversation(db, conv.id)!.nudges_sent).toBe(1);
    await applyTimeout(deps, conv.id, "nudge1"); // already sent: no-op
    expect(deps.channel.sent).toHaveLength(2);
  });

  it("does nothing for a closed conversation", async () => {
    const { personId } = makePerson(db);
    await startCheckin(deps, g3m(personId));
    const conv = getActiveConversation(db, personId)!;
    closeConversation(db, conv.id, "timeout", T0);
    await applyTimeout(deps, conv.id, "nudge1");
    expect(deps.channel.sent).toHaveLength(1);
    expect(getConversation(db, conv.id)!.state).toBe("ASK_EMPLOYED");
  });
});
