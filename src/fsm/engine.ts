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
import { getActiveConversation, getConversation, openConversation } from "../db/repos/conversations.js";
import { insertInbound, setLlmJson } from "../db/repos/messages.js";
import { findPersonByNumber } from "../db/repos/people.js";
import { openTask } from "../db/repos/tasks.js";
import type { ConversationKind, ConversationRow } from "../db/types.js";
import type { TemplateId } from "../i18n/index.js";
import { fastPath } from "../nlu/fastpath.js";
import type { LlmSlice, Nlu } from "../nlu/index.js";
import { enqueue } from "../sync/outbox.js";
import type { Clock } from "../util/clock.js";
import { normalizeUsPhone } from "../util/phone.js";
import { commitStep } from "./effects.js";
import type { ConvCtx, Effect, Event, TimeoutKind } from "./states.js";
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
    const stored = insertInbound(db, { personId: null, conversationId: null, body: msg.body, providerId: msg.providerId, at });
    if (stored === null) return "duplicate";
    // No reply. The note never carries the number or the text.
    const t = openTask(db, { personId: null, type: "system", priority: "low", note: "unknown number texted" }, at);
    if (t.created) enqueue(db, "task_sink", "tasks", t.id);
    return "unknown_number";
  }

  const active = getActiveConversation(db, person.id);
  const messageId = insertInbound(db, { personId: person.id, conversationId: active?.id ?? null, body: msg.body, providerId: msg.providerId, at });
  if (messageId === null) return "duplicate";

  let event: Event;
  let crisis = false;
  if (person.status === "opted_out") {
    // Keywords only: an opted-out person's text never reaches the LLM.
    const fast = msg.nonText ? null : fastPath(msg.body, null);
    event = fast?.type === "STOP" && crisisBesideStop(msg.body) ? { type: "CRISIS" } : (fast ?? { type: "FREE_TEXT" });
    if (!OPTED_OUT_PASS.includes(event.type)) return "ignored_opted_out";
  } else if (msg.nonText) {
    event = { type: "NON_TEXT" };
  } else {
    const slice: LlmSlice = { lang: person.lang, question: lastQuestion(db, active?.id) };
    const parsed = await deps.nlu.parse(msg.body, active?.state ?? null, slice);
    event = parsed.event;
    if (parsed.llmJson !== undefined) setLlmJson(db, messageId, parsed.llmJson);
    crisis = event.type === "STOP" && crisisBesideStop(msg.body);
  }

  // No open conversation: the text goes through transition from IDLE in a new inbound conversation.
  const base = active ?? { kind: "inbound" as const, state: "IDLE" as const, ctx_json: JSON.stringify({ seq: 0 }), nudges_sent: 0 };
  let result = transition(inputFor(base, at), event);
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
      if (active) return active;
      const conv = openIdle(deps, person.id, "inbound", { seq: 0 }, at);
      db.prepare("UPDATE messages SET conversation_id = ? WHERE id = ?").run(conv.id, messageId);
      return conv;
    },
    result,
    messageId,
  );
  return "handled";
}

/** First contact: send the one-time consent ask. */
export async function startConsent(deps: EngineDeps, personId: number): Promise<"started" | "blocked"> {
  const { db } = deps;
  if (getActiveConversation(db, personId)) return "blocked";
  if (!canSend(db, personId, "consent_ask").ok) return "blocked";
  const at = deps.clock.now().toISOString();
  const ctx: ConvCtx = { seq: 0 };
  const result = transition({ kind: "consent", state: "IDLE", ctx, nudgesSent: 0, now: at }, { type: "BEGIN_CONSENT" });
  await commitStep(deps, () => openIdle(deps, personId, "consent", ctx, at), result);
  return "started";
}

/**
 * Start a due check-in. Blocked while another conversation is open or the gate says no.
 * Consent explicitly declined -> the check-in is skipped (`no_consent`). A check-in that already
 * ran (answered / no_response / review / skipped) is never restarted; a `sent` one may be (its
 * ask is deduped by `checkin:<id>:`).
 */
export async function startCheckin(deps: EngineDeps, checkinId: number): Promise<"started" | "blocked"> {
  const { db } = deps;
  const checkin = getCheckin(db, checkinId);
  if (!checkin || checkin.milestone === "pulse") return "blocked";
  if (checkin.status !== "due" && checkin.status !== "sent") return "blocked";
  const personId = checkin.person_id;
  if (getActiveConversation(db, personId)) return "blocked";
  if (!canSend(db, personId, "checkin").ok) {
    if (currentConsent(db, personId, "texts") === false && checkin.status === "due") {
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
  await commitStep(deps, () => openIdle(deps, personId, "checkin", ctx, at, checkinId), result);
  return "started";
}

/** Fire a timeout (tick decides which one is due, timeouts.ts `dueTimeout`). Closed conversation: no-op. */
export async function applyTimeout(deps: EngineDeps, conversationId: number, which: TimeoutKind): Promise<void> {
  const conv = getConversation(deps.db, conversationId);
  if (!conv || conv.closed_at !== null) return;
  const at = deps.clock.now().toISOString();
  const result = transition(inputFor(conv, at), { type: "TIMEOUT", which });
  if (result.effects.length === 0 && result.state === conv.state && result.nudgesSent === conv.nudges_sent) return;
  await commitStep(deps, () => conv, result);
}
