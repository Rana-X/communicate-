/**
 * Engine: wires inbound texts, scheduled check-ins, consent asks and timeouts to the pure
 * transition, then hands the result to the effects runner. See docs/design.md §6 / §6a / §13.
 *
 * Every text goes out through fsm/outbound.ts `sendTemplate` (consent gate + message row first).
 * The LLM (inside `nlu`) only ever sees the redacted reply plus `{ lang, question }` (R20).
 */
import type { DatabaseSync } from "node:sqlite";
import type { Channel, InboundMessage } from "../channels/channel.js";
import { canSend, currentConsent } from "../compliance/consent.js";
import { buildContextCard } from "../data/contextCard.js";
import { getCheckin, updateCheckin } from "../db/repos/checkins.js";
import { closeConversation, getActiveConversation, getConversation, openConversation } from "../db/repos/conversations.js";
import { insertInbound, setLlmJson } from "../db/repos/messages.js";
import { findPersonByNumber, getPerson } from "../db/repos/people.js";
import { openTask } from "../db/repos/tasks.js";
import type { ConversationKind, ConversationRow } from "../db/types.js";
import type { TemplateId } from "../i18n/index.js";
import { fastPath } from "../nlu/fastpath.js";
import type { LlmSlice, Nlu } from "../nlu/index.js";
import { enqueue } from "../sync/outbox.js";
import { localDate } from "../scheduler/quietHours.js";
import { addDays, type Clock } from "../util/clock.js";
import { normalizeUsPhone } from "../util/phone.js";
import { commitStep, inTransaction } from "./effects.js";
import { STALE_AFTER_DAYS, type CheckinMilestone, type ConvCtx, type Effect, type Event, type TimeoutKind } from "./states.js";
import { transition, type TransitionInput, type TransitionResult } from "./transition.js";

export interface AppConfig {
  staffName: string;
  staffPhone: string;
  orgName: string;
  sendWindow: { start: number; end: number };
  maxSendsPerHour: number;
}

export interface EngineDeps {
  db: DatabaseSync;
  channel: Channel;
  clock: Clock;
  nlu: Nlu;
  cfg: AppConfig;
}

export type InboundOutcome = "ignored_group" | "unknown_number" | "duplicate" | "ignored_opted_out" | "handled";

/** Events an opted-out person can still trigger: START, HELP (R14), and crisis words (safety). */
const OPTED_OUT_PASS: readonly Event["type"][] = ["START", "HELP", "CRISIS"];

/** ctx_json -> ConvCtx (extra keys such as `card` are kept and written back untouched). */
function parseCtx(json: string): ConvCtx {
  let parsed: Record<string, unknown> = {};
  try {
    const v = JSON.parse(json) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
  } catch {
    /* corrupt ctx: start over from seq 0 */
  }
  return { seq: 0, ...parsed } as ConvCtx;
}

function inputFor(conv: Pick<ConversationRow, "kind" | "state" | "ctx_json" | "nudges_sent">, now: string): TransitionInput {
  return { kind: conv.kind, state: conv.state, ctx: parseCtx(conv.ctx_json), nudgesSent: conv.nudges_sent, now };
}

/** Open a conversation in IDLE and return its row. Throws if one is already open (schema). */
function openIdle(deps: EngineDeps, personId: number, kind: ConversationKind, ctx: ConvCtx, at: string, checkinId?: number): ConversationRow {
  const id = openConversation(deps.db, { personId, kind, checkinId, state: "IDLE", ctxJson: JSON.stringify(ctx) }, at);
  return getConversation(deps.db, id)!;
}

/** The template of the conversation's last outbound text (R20): the question being answered. */
function lastQuestion(db: DatabaseSync, conversationId: number | undefined): TemplateId | null {
  if (conversationId === undefined) return null;
  const row = db
    .prepare(
      `SELECT template_id FROM messages
       WHERE conversation_id = ? AND direction = 'out' AND status <> 'failed' AND template_id IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get(conversationId) as { template_id: string } | undefined;
  return (row?.template_id as TemplateId | undefined) ?? null;
}

/**
 * R-crisis: "STOP" on one line plus crisis words elsewhere. The fast path returns STOP for the
 * whole message, so re-run it without the STOP lines and see whether crisis words remain.
 */
function crisisBesideStop(body: string): boolean {
  const kept = body.split(/\r\n|\r|\n/).filter((line) => fastPath(line, null)?.type !== "STOP");
  if (kept.length === 0) return false;
  return fastPath(kept.join("\n"), null)?.type === "CRISIS";
}

/** R-crisis: on top of the opt-out, open the urgent crisis task and send the crisis template first. */
function withCrisis(r: TransitionResult): TransitionResult {
  const ctx = { ...r.ctx, seq: r.ctx.seq + 1 };
  const crisisSend: Effect = { type: "SEND", template: "crisis", key: `crisis.${r.ctx.seq}`, purpose: "compliance" };
  const crisisTask: Effect = { type: "TASK", task: "needs_help", priority: "urgent", note: "crisis words" };
  const at = r.effects.findIndex((e) => e.type === "SEND");
  const effects = at === -1 ? [...r.effects, crisisTask, crisisSend] : [...r.effects.slice(0, at), crisisTask, crisisSend, ...r.effects.slice(at)];
  return { ...r, ctx, effects };
}

export async function handleInbound(deps: EngineDeps, msg: InboundMessage): Promise<InboundOutcome> {
  if (msg.isGroup) return "ignored_group";
  const { db } = deps;
  const at = deps.clock.now().toISOString();

  // Email handles and odd strings never route to a person (normalizeUsPhone -> null).
  const e164 = normalizeUsPhone(msg.from);
  const person = e164 ? findPersonByNumber(db, e164) : undefined;
  if (!person) {
    // Stored + task in one transaction: a replay after a failure is processed again.
    return inTransaction(db, () => {
      const stored = insertInbound(db, { personId: null, conversationId: null, body: msg.body, providerId: msg.providerId, at });
      if (stored === null) return "duplicate" as const;
      // No reply. The note never carries the number or the text.
      const t = openTask(db, { personId: null, type: "system", priority: "low", note: "unknown number texted" }, at);
      if (t.created) enqueue(db, "task_sink", "tasks", t.id);
      return "unknown_number" as const;
    });
  }

  const personId = person.id;
  return withPersonLock(db, personId, async () => {
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await inboundStep(deps, personId, msg);
        } catch (err) {
          if (err instanceof StaleStep && attempt < 2) continue; // changed under us (other process): redo
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof DuplicateInbound) return "duplicate";
      reportUnprocessed(deps, personId);
      throw err;
    }
  });
}

/**
 * One attempt at an inbound text. Nothing is written until the final transaction, which stores
 * the message (the dedupe marker), opens the conversation if needed, saves the new state and
 * applies the effects together. Any throw rolls all of it back, so a redelivery of the same
 * provider id is processed again instead of being dropped as a duplicate (W3 review C1).
 */
async function inboundStep(deps: EngineDeps, personId: number, msg: InboundMessage): Promise<InboundOutcome> {
  const { db } = deps;
  const at = deps.clock.now().toISOString();
  if (inboundExists(db, msg.providerId)) return "duplicate";
  const person = getPerson(db, personId)!;
  const active = getActiveConversation(db, personId);
  const store = (conversationId: number | null): number => {
    const id = insertInbound(db, { personId, conversationId, body: msg.body, providerId: msg.providerId, at });
    if (id === null) throw new DuplicateInbound();
    return id;
  };

  // A late answer to a check-in that timed out (no_response) reopens that check-in (integration I4).
  const late = active || person.status === "opted_out" ? null : lateCheckin(deps, personId, person.tz);
  const askState = active?.state ?? (late ? ("ASK_EMPLOYED" as const) : null);

  let event: Event;
  let crisis = false;
  let llmJson: string | undefined;
  if (person.status === "opted_out") {
    // Keywords only: an opted-out person's text never reaches the LLM.
    const fast = msg.nonText ? null : fastPath(msg.body, null);
    event = fast?.type === "STOP" && crisisBesideStop(msg.body) ? { type: "CRISIS" } : (fast ?? { type: "FREE_TEXT" });
    if (!OPTED_OUT_PASS.includes(event.type)) {
      store(active?.id ?? null); // kept for the record, no reply
      return "ignored_opted_out";
    }
  } else if (msg.nonText) {
    event = { type: "NON_TEXT" };
  } else {
    const question = late ? (late.ctx.employerName ? "checkin_ask" : "checkin_ask_open") : lastQuestion(db, active?.id);
    const slice: LlmSlice = { lang: person.lang, question };
    const parsed = await deps.nlu.parse(msg.body, askState, slice);
    event = parsed.event;
    llmJson = parsed.llmJson;
    crisis = event.type === "STOP" && crisisBesideStop(msg.body);
  }

  // No open conversation: the text goes through transition from IDLE in a new inbound conversation,
  // or, for a late answer, from ASK_EMPLOYED in a new conversation on the timed-out check-in.
  const inboundBase = { kind: "inbound" as const, state: "IDLE" as const, ctx_json: JSON.stringify({ seq: 0 }), nudges_sent: 0 };
  let reopen = late;
  let result: TransitionResult;
  if (active) {
    result = transition(inputFor(active, at), event);
  } else if (late) {
    const lateBase = { kind: "checkin" as const, state: "ASK_EMPLOYED" as const, ctx_json: JSON.stringify(late.ctx), nudges_sent: 2 };
    result = transition(inputFor(lateBase, at), event);
    if (result.effects.length === 0) {
      reopen = null; // not an answer to it: handle as a text-first message
      result = transition(inputFor(inboundBase, at), event);
    }
  } else {
    result = transition(inputFor(inboundBase, at), event);
  }
  if (crisis) result = withCrisis(result);
  if (!active && result.state === "IDLE" && result.effects.length === 0) {
    // Never ignore, and never leave an idle conversation open (it would block check-ins).
    result = {
      ...result,
      state: "CLOSED",
      effects: [
        { type: "TASK", task: "review", priority: "low", note: "inbound text not understood" },
        { type: "CLOSE", reason: "review" },
      ],
    };
  }

  await commitStep(
    deps,
    () => {
      // Re-check inside the transaction: the step was computed against `active` (W3 review I1).
      if (!sameConversation(getActiveConversation(db, personId), active)) throw new StaleStep();
      const conv =
        active ??
        (reopen ? openIdle(deps, personId, "checkin", reopen.ctx, at, reopen.checkinId) : openIdle(deps, personId, "inbound", { seq: 0 }, at));
      const inboundMessageId = store(conv.id);
      if (llmJson !== undefined) setLlmJson(db, inboundMessageId, llmJson);
      return { conv, inboundMessageId };
    },
    result,
  );
  return "handled";
}

/** First contact: send the one-time consent ask. */
export async function startConsent(deps: EngineDeps, personId: number): Promise<"started" | "blocked"> {
  const { db } = deps;
  return withPersonLock(db, personId, async () => {
    if (getActiveConversation(db, personId)) return "blocked";
    if (!canSend(db, personId, "consent_ask").ok) return "blocked";
    const at = deps.clock.now().toISOString();
    const ctx: ConvCtx = { seq: 0 };
    const result = transition({ kind: "consent", state: "IDLE", ctx, nudgesSent: 0, now: at }, { type: "BEGIN_CONSENT" });
    await commitStep(deps, () => ({ conv: openIdle(deps, personId, "consent", ctx, at) }), result);
    return "started";
  });
}

/**
 * Start a due check-in. Blocked while another conversation is open or the gate says no.
 * Consent explicitly declined -> the check-in is skipped (`no_consent`). Only a `due` check-in
 * starts. If the first ask fails or is blocked at send time, the conversation is closed and the
 * check-in goes back to `due` (not recorded as sent), so the next tick retries it (W3 review I2).
 */
export async function startCheckin(deps: EngineDeps, checkinId: number): Promise<"started" | "blocked"> {
  const { db } = deps;
  const first = getCheckin(db, checkinId);
  if (!first) return "blocked";
  const personId = first.person_id;
  return withPersonLock(db, personId, async () => {
    const checkin = getCheckin(db, checkinId)!;
    if (checkin.milestone === "pulse" || checkin.status !== "due") return "blocked";
    if (getActiveConversation(db, personId)) return "blocked";
    if (!canSend(db, personId, "checkin").ok) {
      if (currentConsent(db, personId, "texts") === false) {
        updateCheckin(db, checkinId, { status: "skipped", skip_reason: "no_consent" });
      }
      return "blocked";
    }

    const now = deps.clock.now();
    const at = now.toISOString();
    const card = buildContextCard(db, personId, now);
    // The slice this conversation used, kept for audit. Never sent to the LLM.
    const ctx = { seq: 0, employerName: card.job.employer, card: { program: card.program, job: card.job } } as ConvCtx;
    const result = transition({ kind: "checkin", state: "IDLE", ctx, nudgesSent: 0, now: at }, { type: "MILESTONE_DUE", milestone: checkin.milestone });
    const out = await commitStep(deps, () => ({ conv: openIdle(deps, personId, "checkin", ctx, at, checkinId) }), result);

    const ask = out.sends[0];
    if (ask?.failure === "no_space") {
      // The provider needs the person to text first: the conversation waits (their next text
      // opens the line); the ask's key stays retryable. Not recorded as sent (integration C1).
      updateCheckin(db, checkinId, { status: "due", sent_at: null });
      return "started";
    }
    if (ask?.result === "failed" || ask?.result === "blocked") {
      // Transient / undeliverable / gate said no at send time: undo, the next tick retries.
      inTransaction(db, () => {
        closeConversation(db, out.conv.id, "send_failed", at);
        updateCheckin(db, checkinId, { status: "due", sent_at: null });
      });
      return "blocked";
    }
    return "started";
  });
}

/**
 * Fire a timeout (tick decides which one is due, timeouts.ts `dueTimeout`). Closed conversation:
 * no-op. If the conversation changed between the read and the commit, the timeout is dropped;
 * the next tick re-decides it.
 */
export async function applyTimeout(deps: EngineDeps, conversationId: number, which: TimeoutKind): Promise<void> {
  const { db } = deps;
  const first = getConversation(db, conversationId);
  if (!first) return;
  await withPersonLock(db, first.person_id, async () => {
    const conv = getConversation(db, conversationId);
    if (!conv || conv.closed_at !== null) return;
    const at = deps.clock.now().toISOString();
    const result = transition(inputFor(conv, at), { type: "TIMEOUT", which });
    if (result.effects.length === 0 && result.state === conv.state && result.nudgesSent === conv.nudges_sent) return;
    try {
      await commitStep(
        deps,
        () => {
          if (!sameConversation(getConversation(db, conversationId), conv)) throw new StaleStep();
          return { conv };
        },
        result,
      );
    } catch (err) {
      if (!(err instanceof StaleStep)) throw err;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Per-person ordering and step integrity (W3 review C1 / I1)
// ---------------------------------------------------------------------------------------------

/** The conversation changed between computing a step and committing it. */
class StaleStep extends Error {}
/** The same provider id was stored by a concurrent delivery. */
class DuplicateInbound extends Error {}

const locks = new WeakMap<DatabaseSync, Map<number, Promise<unknown>>>();

/**
 * Run `fn` after every earlier engine call for the same person (in this process) has finished.
 * handleInbound awaits the NLU mid-step; without this a second text, or a timeout, could apply
 * against a stale conversation. A failed call never blocks the next one.
 */
export function withPersonLock<T>(db: DatabaseSync, personId: number, fn: () => Promise<T>): Promise<T> {
  let byPerson = locks.get(db);
  if (!byPerson) {
    byPerson = new Map();
    locks.set(db, byPerson);
  }
  const map = byPerson;
  const run = (map.get(personId) ?? Promise.resolve()).then(() => fn());
  const tail = run.catch(() => undefined);
  map.set(personId, tail);
  void tail.then(() => {
    if (map.get(personId) === tail) map.delete(personId);
  });
  return run;
}

/** Same open conversation, unchanged (state, ctx, nudges, open/closed)? Both absent counts as same. */
function sameConversation(a: ConversationRow | undefined, b: ConversationRow | undefined): boolean {
  if (!a || !b) return a === b;
  return a.id === b.id && a.state === b.state && a.ctx_json === b.ctx_json && a.nudges_sent === b.nudges_sent && a.closed_at === b.closed_at;
}

/**
 * The person's most recent check-in, if it timed out (`no_response`) and is not stale yet
 * (STALE_AFTER_DAYS after its due date). Returns the ctx to resume it with: the timed-out
 * conversation's own ctx (same employer wording), else one built from the context card.
 */
function lateCheckin(deps: EngineDeps, personId: number, tz: string): { checkinId: number; ctx: ConvCtx } | null {
  const { db } = deps;
  const c = db
    .prepare(
      `SELECT id, milestone, status, due_on, sent_at FROM checkins
       WHERE person_id = ? AND milestone <> 'pulse' AND status IN ('sent', 'answered', 'no_response', 'review')
       ORDER BY due_on DESC, id DESC LIMIT 1`,
    )
    .get(personId) as { id: number; milestone: CheckinMilestone; status: string; due_on: string; sent_at: string | null } | undefined;
  if (!c || c.status !== "no_response") return null;
  const now = deps.clock.now();
  if (localDate(now, tz) > addDays(c.due_on, STALE_AFTER_DAYS[c.milestone])) return null;

  const prev = db.prepare("SELECT ctx_json FROM conversations WHERE checkin_id = ? ORDER BY id DESC LIMIT 1").get(c.id) as
    | { ctx_json: string }
    | undefined;
  let ctx: ConvCtx;
  if (prev) {
    const { nonText: _n, ...rest } = parseCtx(prev.ctx_json);
    ctx = rest;
  } else {
    const card = buildContextCard(db, personId, now);
    ctx = { seq: 0, milestone: c.milestone, employerName: card.job.employer, card: { program: card.program, job: card.job } } as ConvCtx;
  }
  ctx.milestone = c.milestone;
  ctx.firstAskAt ??= c.sent_at ?? now.toISOString();
  return { checkinId: c.id, ctx };
}

function inboundExists(db: DatabaseSync, providerId: string): boolean {
  return db.prepare("SELECT 1 FROM messages WHERE provider_id = ?").get(providerId) !== undefined;
}

/** A text arrived but could not be applied: tell staff now (best effort; the error is rethrown). */
function reportUnprocessed(deps: EngineDeps, personId: number): void {
  try {
    const at = deps.clock.now().toISOString();
    const t = openTask(deps.db, { personId, type: "system", priority: "urgent", note: "inbound text not processed" }, at);
    if (t.created) enqueue(deps.db, "task_sink", "tasks", t.id, true);
  } catch {
    /* the database itself may be the problem; the caller still sees the original error */
  }
}
