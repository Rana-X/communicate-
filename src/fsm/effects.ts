/**
 * Effects runner: performs what the pure transition asked for. See docs/design.md §6.
 *
 * All non-SEND effects (and, via `commitStep`, the conversation's new state) are written in ONE
 * transaction; the SENDs run after the commit, in order, each through `sendTemplate` (the only
 * outbound gate). So consent changes (CONSENT / OPT_OUT / OPT_IN) are on file before the
 * confirmation text is gated, and a crash between commit and send is covered by dedupe keys.
 *
 * Dedupe key = prefix + effect key:
 *   - `checkin:<checkin_id>:` when the conversation has a check-in (a restarted check-in never
 *     re-sends its ask),
 *   - `consent:<person_id>:` for consent conversations (the consent ask goes out once, ever),
 *   - `conv:<id>:` otherwise.
 */
import type { DatabaseSync } from "node:sqlite";
import { applyStart, applyStop, recordConsent } from "../compliance/consent.js";
import { matchEmployer } from "../data/normalize.js";
import { getCheckin, updateCheckin, type CheckinPatchRow } from "../db/repos/checkins.js";
import { closeConversation, saveConversation } from "../db/repos/conversations.js";
import { openIntro } from "../db/repos/intros.js";
import { deactivateChannel, getPerson, listPartners, primaryChannel, setPersonStatus } from "../db/repos/people.js";
import { closePlacement, getOpenPlacement, openPlacement } from "../db/repos/placements.js";
import { openTask } from "../db/repos/tasks.js";
import type { ConversationRow, ReviewReason } from "../db/types.js";
import { localDate } from "../scheduler/quietHours.js";
import { enqueue } from "../sync/outbox.js";
import type { TaskType } from "../sync/taskSink.js";
import type { EngineDeps } from "./engine.js";
import { sendTemplate } from "./outbound.js";
import { TIMEOUTS, type CheckinPatch, type Effect } from "./states.js";
import type { TransitionResult } from "./transition.js";

type SendEffect = Extract<Effect, { type: "SEND" }>;

export function dedupePrefix(conv: Pick<ConversationRow, "id" | "kind" | "checkin_id" | "person_id">): string {
  if (conv.checkin_id !== null) return `checkin:${conv.checkin_id}:`;
  if (conv.kind === "consent") return `consent:${conv.person_id}:`;
  return `conv:${conv.id}:`;
}

/** Run `fn` in one transaction (BEGIN/COMMIT, ROLLBACK on throw). */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export async function runEffects(deps: EngineDeps, conv: ConversationRow, effects: Effect[], inboundMessageId?: number): Promise<void> {
  const sends = inTransaction(deps.db, () => applyRecords(deps, conv, effects, inboundMessageId));
  await runSends(deps, conv, sends);
}

/**
 * Save a transition result: conversation state + ctx + nudges and every non-SEND effect in one
 * transaction, then the SENDs. `prepare` runs first inside the same transaction (e.g. opening the
 * conversation) and returns the row the step belongs to.
 */
export async function commitStep(
  deps: EngineDeps,
  prepare: () => ConversationRow,
  result: TransitionResult,
  inboundMessageId?: number,
): Promise<ConversationRow> {
  const at = deps.clock.now().toISOString();
  let conv!: ConversationRow;
  const sends = inTransaction(deps.db, () => {
    conv = prepare();
    saveConversation(deps.db, conv.id, { state: result.state, ctxJson: JSON.stringify(result.ctx), nudgesSent: result.nudgesSent }, at);
    return applyRecords(deps, conv, result.effects, inboundMessageId);
  });
  await runSends(deps, conv, sends);
  return conv;
}

async function runSends(deps: EngineDeps, conv: ConversationRow, sends: SendEffect[]): Promise<void> {
  const prefix = dedupePrefix(conv);
  for (const e of sends) {
    await sendTemplate(deps, {
      personId: conv.person_id,
      conversationId: conv.id,
      template: e.template,
      dedupeKey: prefix + e.key,
      purpose: e.purpose,
    });
  }
}

/** Apply every non-SEND effect (caller holds the transaction). Returns the SENDs, in order. */
function applyRecords(deps: EngineDeps, conv: ConversationRow, effects: Effect[], inboundMessageId?: number): SendEffect[] {
  const { db } = deps;
  const now = deps.clock.now();
  const at = now.toISOString();
  const personId = conv.person_id;
  const sends: SendEffect[] = [];

  for (const e of effects) {
    switch (e.type) {
      case "SEND":
        sends.push(e);
        break;
      case "SAVE_ANSWER":
        // An inbound conversation has no check-in row behind it: nothing to save into.
        if (conv.checkin_id !== null) {
          updateCheckin(db, conv.checkin_id, patchRow(db, conv.checkin_id, e.patch));
          enqueue(db, "airtable", "checkins", conv.checkin_id);
        }
        break;
      case "CHECKIN_STATUS":
        if (conv.checkin_id !== null) {
          // First answer for this check-in -> staff send the gift card (the bot never touches money).
          const firstAnswer = e.status === "answered" && !getCheckin(db, conv.checkin_id)?.answered_at;
          const row: CheckinPatchRow = { status: e.status };
          if (e.status === "sent") row.sent_at = at;
          if (e.status === "answered") row.answered_at = at;
          updateCheckin(db, conv.checkin_id, row);
          enqueue(db, "airtable", "checkins", conv.checkin_id);
          if (firstAnswer) task(deps, conv, "gift_card", "low", "check-in answered", at);
        }
        break;
      case "TASK":
        task(deps, conv, e.task, e.priority, e.note, at);
        break;
      case "CONSENT":
        recordConsent(db, { personId, type: "texts", granted: e.granted, source: e.source, wording: e.wording, messageId: inboundMessageId }, at);
        break;
      case "OPT_OUT":
        applyStop(db, personId, at, inboundMessageId);
        closeOpenIntros(db, personId, at);
        break;
      case "OPT_IN":
        applyStart(db, personId, at, inboundMessageId);
        break;
      case "PAUSE": {
        const status = getPerson(db, personId)?.status;
        if (status === "active") setPersonStatus(db, personId, "paused", at);
        break;
      }
      case "WRONG_NUMBER": {
        const ch = primaryChannel(db, personId);
        if (ch) deactivateChannel(db, ch.id, at);
        const status = getPerson(db, personId)?.status;
        if (status !== "do_not_contact" && status !== "erased") setPersonStatus(db, personId, "unreachable", at);
        break;
      }
      case "NEW_JOB": {
        // Job history only; the check-in schedule counts from graduation and is unchanged.
        const tz = getPerson(db, personId)?.tz ?? "America/Los_Angeles";
        const open = getOpenPlacement(db, personId);
        if (open) closePlacement(db, open.id, localDate(now, tz), "changed_job", at);
        const match = matchEmployer(e.employerText, listPartners(db)).value;
        openPlacement(
          db,
          { personId, employerText: e.employerText, employerId: match?.employerId ?? undefined, source: "checkin" },
          at,
        );
        break;
      }
      case "CREATE_INTRO": {
        const expires = new Date(now.getTime() + TIMEOUTS.introStaffApproval * 3_600_000).toISOString();
        const introId = openIntro(db, personId, expires, at);
        if (introId !== null) task(deps, conv, "intro_approve", "normal", "intro requested", at, introId);
        break;
      }
      case "CLOSE":
        closeConversation(db, conv.id, e.reason, at);
        break;
      default: {
        const unhandled: never = e;
        throw new Error(`runEffects: unhandled effect ${JSON.stringify(unhandled)}`);
      }
    }
  }
  return sends;
}

function task(
  deps: EngineDeps,
  conv: ConversationRow,
  type: TaskType,
  priority: "urgent" | "normal" | "low",
  note: string,
  at: string,
  introId?: number,
): void {
  const t = openTask(
    deps.db,
    {
      personId: conv.person_id,
      type,
      priority,
      note,
      checkinId: conv.checkin_id ?? undefined,
      introId: introId ?? conv.intro_id ?? undefined,
    },
    at,
  );
  if (t.created) enqueue(deps.db, "task_sink", "tasks", t.id, priority === "urgent");
}

/** STOP closes everything open (design §6a): the person's open intro requests end as opt_out. */
function closeOpenIntros(db: DatabaseSync, personId: number, at: string): void {
  db.prepare(
    `UPDATE intros SET state = 'closed', close_reason = 'opt_out', updated_at = ?
     WHERE (requester_id = ? OR target_id = ?) AND state NOT IN ('connected', 'closed')`,
  ).run(at, personId, personId);
}

/**
 * CheckinPatch -> row columns. `null` employer / title = "not stated": never clears a value.
 * needs_review is sticky; the review reason is appended to the stored JSON list (deduped).
 * employer_id is set only on an exact normalized match to a partner (data-layer §3/§6).
 */
function patchRow(db: DatabaseSync, checkinId: number, p: CheckinPatch): CheckinPatchRow {
  const row: CheckinPatchRow = {};
  if (p.employed !== undefined) row.employed = p.employed;
  if (p.sameEmployer !== undefined) row.same_employer = p.sameEmployer;
  if (p.employerText !== undefined && p.employerText !== null) {
    row.employer_text = p.employerText.trim();
    const match = matchEmployer(p.employerText, listPartners(db)).value;
    row.employer_id = match?.employerId ?? null;
  }
  if (p.jobTitle !== undefined && p.jobTitle !== null) row.job_title = p.jobTitle.trim();
  if (p.wageCents !== undefined) row.wage_cents = p.wageCents;
  if (p.payBasis !== undefined) row.pay_basis = p.payBasis;
  if (p.payAmountCents !== undefined) row.pay_amount_cents = p.payAmountCents;
  if (p.hoursPerWeek !== undefined) row.hours_per_week = p.hoursPerWeek;
  if (p.needsHelp !== undefined) row.needs_help = p.needsHelp ? 1 : 0;
  if (p.confidence !== undefined) row.confidence = p.confidence;
  if (p.needsReview) {
    row.needs_review = 1;
    if (p.reviewReason) {
      const current = getCheckin(db, checkinId);
      const list = parseReasons(current?.review_reasons);
      if (!list.includes(p.reviewReason)) list.push(p.reviewReason);
      row.review_reasons = list;
    }
  }
  return row;
}

function parseReasons(json: string | undefined): ReviewReason[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as ReviewReason[]) : [];
  } catch {
    return [];
  }
}
