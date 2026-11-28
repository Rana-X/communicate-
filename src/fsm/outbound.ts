/**
 * The single outbound gate. This is the ONLY module that calls the channel's send method
 * (tests/fsm/sendGuard.test.ts enforces it). Order, always:
 *   1. canSend (consent / status / language gate)  -> not ok: "blocked", nothing written
 *   2. render the template (every outbound text is a template)
 *   3. reserveOutbound: the message row, keyed by dedupe_key, BEFORE sending -> taken: "duplicate"
 *   4. channel send -> row marked sent / failed
 * See docs/design.md §6 and §13.
 */
import { canSend } from "../compliance/consent.js";
import { getConversation, saveConversation } from "../db/repos/conversations.js";
import { markOutbound, reserveOutbound } from "../db/repos/messages.js";
import { deactivateChannel, getPerson, primaryChannel, setPersonStatus } from "../db/repos/people.js";
import { openTask } from "../db/repos/tasks.js";
import type { Lang } from "../db/types.js";
import { render, type TemplateId, type TemplateVars } from "../i18n/index.js";
import { enqueue } from "../sync/outbox.js";
import type { EngineDeps } from "./engine.js";
import { MILESTONE_MONTHS, type CheckinMilestone, type ConvCtx, type SendPurpose } from "./states.js";

export interface SendRequest {
  personId: number;
  conversationId: number | null;
  template: TemplateId;
  dedupeKey: string;
  purpose: SendPurpose;
}

export type SendResult = "sent" | "blocked" | "duplicate" | "failed";

/** Consecutive failed sends before the number is treated as dead (design §6a). */
const MAX_FAILS = 2;

/** "1 month" / "3 months", "1 mes" / "3 meses". */
export function monthsLabel(m: CheckinMilestone, lang: Lang): string {
  const n = MILESTONE_MONTHS[m];
  if (lang === "es") return n === 1 ? "1 mes" : `${n} meses`;
  return n === 1 ? "1 month" : `${n} months`;
}

function convCtx(deps: EngineDeps, conversationId: number | null): Partial<ConvCtx> {
  if (conversationId === null) return {};
  const conv = getConversation(deps.db, conversationId);
  if (!conv) return {};
  try {
    return JSON.parse(conv.ctx_json) as Partial<ConvCtx>;
  } catch {
    return {};
  }
}

/**
 * Why a channel send threw (integration review C1 ruling):
 * - `no_space`: the provider refuses bot-initiated texts until the person texts first
 *   (`NoSpaceError` from channels/imessage.ts). Wait; never counts against the number.
 * - `undeliverable`: the provider says the number is invalid / unreachable (an error carrying
 *   `kind: "undeliverable"`). Only this counts; twice in a row marks the channel dead.
 * - `transient`: anything else (network, timeout, 5xx). Retry later; never counts.
 * In every case the row is marked `failed`, which keeps its dedupe key retryable (`retakeFailed`).
 */
export type SendFailureKind = "no_space" | "undeliverable" | "transient";

export function classifySendError(err: unknown): SendFailureKind {
  if (err && typeof err === "object") {
    if ((err as { name?: unknown }).name === "NoSpaceError") return "no_space";
    if ((err as { kind?: unknown }).kind === "undeliverable") return "undeliverable";
  }
  return "transient";
}

export interface SendDetail {
  result: SendResult;
  failure?: SendFailureKind;
}

export async function sendTemplate(deps: EngineDeps, req: SendRequest): Promise<SendResult> {
  return (await sendTemplateDetailed(deps, req)).result;
}

/**
 * `sendTemplate` plus why a failure happened. `countFailure: false` = an undeliverable error is
 * not counted again (the effects runner counts at most one per step).
 */
export async function sendTemplateDetailed(deps: EngineDeps, req: SendRequest & { countFailure?: boolean }): Promise<SendDetail> {
  const { db, cfg } = deps;
  const gate = canSend(db, req.personId, req.purpose);
  if (!gate.ok) return { result: "blocked" };
  const channel = primaryChannel(db, req.personId);
  const person = getPerson(db, req.personId);
  if (!channel || !person) return { result: "blocked" };

  const ctx = convCtx(deps, req.conversationId);
  const vars: TemplateVars = {
    name: person.first_name,
    staff: cfg.staffName,
    org: cfg.orgName,
    staffPhone: cfg.staffPhone,
    employer: ctx.employerName ?? (person.lang === "es" ? "tu trabajo" : "your job"),
    months: ctx.milestone ? monthsLabel(ctx.milestone, person.lang) : "", // R19
  };
  const body = render(req.template, person.lang, vars);

  const at = deps.clock.now().toISOString();
  const messageId =
    reserveOutbound(db, {
      personId: req.personId,
      conversationId: req.conversationId,
      body,
      templateId: req.template,
      dedupeKey: req.dedupeKey,
      at,
    }) ?? retakeFailed(deps, req, body, at);
  if (messageId === null) return { result: "duplicate" };

  try {
    await deps.channel.send(channel.e164, body);
  } catch (err) {
    markOutbound(db, messageId, "failed");
    const failure = classifySendError(err);
    if (failure === "undeliverable" && req.countFailure !== false) recordFailure(deps, req.personId, channel.id, at);
    return { result: "failed", failure };
  }
  markOutbound(db, messageId, "sent");
  db.prepare("UPDATE contact_channels SET fail_count = 0 WHERE id = ?").run(channel.id);
  if (req.conversationId !== null) saveConversation(db, req.conversationId, { lastOutAt: at }, at);
  return { result: "sent" };
}

/**
 * The key is taken, but by a send that FAILED (never reached the person): claim that row again
 * (back to queued) so the text can be retried (W3 review I2). Queued or sent rows stay duplicates.
 */
function retakeFailed(deps: EngineDeps, req: SendRequest, body: string, at: string): number | null {
  const row = deps.db
    .prepare(
      `UPDATE messages SET status = 'queued', body = ?, conversation_id = ?, at = ?
       WHERE dedupe_key = ? AND direction = 'out' AND status = 'failed'
       RETURNING id`,
    )
    .get(body, req.conversationId, at, req.dedupeKey) as { id: number } | undefined;
  return row?.id ?? null;
}

/** Undeliverable: fail_count + 1; two in a row -> channel inactive, person unreachable, staff task (design §6a). */
function recordFailure(deps: EngineDeps, personId: number, channelId: number, at: string): void {
  const { db } = deps;
  db.prepare("UPDATE contact_channels SET fail_count = fail_count + 1 WHERE id = ?").run(channelId);
  const row = db.prepare("SELECT fail_count FROM contact_channels WHERE id = ?").get(channelId) as { fail_count: number };
  if (row.fail_count < MAX_FAILS) return;
  deactivateChannel(db, channelId, at);
  const status = getPerson(db, personId)?.status;
  // Never overwrite a stronger status: an opt-out must survive a dead number (W3 review M6).
  if (status === "active" || status === "paused") setPersonStatus(db, personId, "unreachable", at);
  const task = openTask(db, { personId, type: "system", priority: "normal", note: "texts not delivering: number turned off" }, at);
  if (task.created) enqueue(db, "task_sink", "tasks", task.id);
}
