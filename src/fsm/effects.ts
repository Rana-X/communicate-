/**
 * Effects runner: performs what the pure transition asked for. See docs/design.md §6.
 *
 * All non-SEND effects (and, via `commitStep`, the conversation's new state) are written in ONE
 * transaction; the SENDs run after the commit, in order, each through `sendTemplate` (the only
 * outbound gate). So consent changes (CONSENT / OPT_OUT / OPT_IN) are on file before the
 * confirmation text is gated, and a crash between commit and send is covered by dedupe keys.
 *
 * Dedupe keys:
 *   - the first ask of a check-in: `checkin:<checkin_id>:ask` (a restarted check-in never re-sends it),
 *   - the consent ask: `consent:<person_id>:ask` (the consent ask goes out once, ever),
 *   - everything else: `conv:<conversation_id>:<template>.<seq>`, so a second conversation for the
 *     same check-in or person never collides with the first one's replies (W3 review I3).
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
import type { TemplateId } from "../i18n/index.js";
import { sendTemplateDetailed, type SendFailureKind, type SendResult } from "./outbound.js";
import { TIMEOUTS, type CheckinPatch, type Effect } from "./states.js";
import type { TransitionResult } from "./transition.js";

type SendEffect = Extract<Effect, { type: "SEND" }>;

/** The dedupe key for one SEND of this conversation (see the header). */
export function dedupeKey(conv: Pick<ConversationRow, "id" | "kind" | "checkin_id" | "person_id">, e: SendEffect): string {
  if (conv.checkin_id !== null && (e.template === "checkin_ask" || e.template === "checkin_ask_open")) return `checkin:${conv.checkin_id}:ask`;
  if (conv.kind === "consent" && e.template === "consent_ask") return `consent:${conv.person_id}:ask`;
  return `conv:${conv.id}:${e.key}`;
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

export interface StepOutcome {
  conv: ConversationRow;
  /** One result per SEND effect, in order. */
  sends: { template: TemplateId; result: SendResult; failure?: SendFailureKind }[];
}

/**
 * Save a transition result: conversation state + ctx + nudges and every non-SEND effect in one
 * transaction, then the SENDs. `prepare` runs first inside the same transaction: it may re-check
 * the conversation (throw to abort), open one, and store the inbound message, so "message
 * received" and "message applied" commit together (W3 review C1).
 */
export async function commitStep(
  deps: EngineDeps,
  prepare: () => { conv: ConversationRow; inboundMessageId?: number },
  result: TransitionResult,
): Promise<StepOutcome> {
  const at = deps.clock.now().toISOString();
  let conv!: ConversationRow;
  const sends = inTransaction(deps.db, () => {
    const p = prepare();
    conv = p.conv;
    saveConversation(deps.db, conv.id, { state: result.state, ctxJson: JSON.stringify(result.ctx), nudgesSent: result.nudgesSent }, at);
    return applyRecords(deps, conv, result.effects, p.inboundMessageId);
  });
  return { conv, sends: await runSends(deps, conv, sends) };
}

/** Each SEND through the gate, in order. One throwing send (e.g. render) never drops the rest. */
async function runSends(deps: EngineDeps, conv: ConversationRow, sends: SendEffect[]): Promise<StepOutcome["sends"]> {
  const out: StepOutcome["sends"] = [];
  let counted = false; // at most one undeliverable failure counts per step (integration review C1)
  for (const e of sends) {
    let detail: { result: SendResult; failure?: SendFailureKind };
    try {
      detail = await sendTemplateDetailed(deps, {
        personId: conv.person_id,
        conversationId: conv.id,
        template: e.template,
        dedupeKey: dedupeKey(conv, e),
        purpose: e.purpose,
        countFailure: !counted,
      });
    } catch {
      detail = { result: "failed", failure: "transient" };
    }
    if (detail.failure === "undeliverable") counted = true;
    out.push({ template: e.template, ...detail });
  }
  return out;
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
  if (t.created) {
    enqueue(deps.db, "task_sink", "tasks", t.id, priority === "urgent");
    return;
  }
  // Already open (one per person + type): raise it when this one is more urgent (W3 review I4),
  // e.g. an open "asked for help" task when crisis words come in.
  const current = deps.db.prepare("SELECT priority FROM tasks WHERE id = ?").get(t.id) as { priority: keyof typeof RANK };
  if (RANK[priority] > RANK[current.priority]) {
    deps.db.prepare("UPDATE tasks SET priority = ?, note = ? WHERE id = ?").run(priority, note, t.id);
    enqueue(deps.db, "task_sink", "tasks", t.id, priority === "urgent");
  }
}

const RANK = { low: 0, normal: 1, urgent: 2 } as const;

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
