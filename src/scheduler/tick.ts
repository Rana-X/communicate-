/**
 * Periodic sweep: due milestones, timeouts (nudges / closes), check-ins and consent asks.
 * Time comes from deps.clock, so `--now` / `--days` time travel (app.ts) just swaps the clock.
 * See docs/design.md §6 / §6a.
 *
 * Order:
 *   1. generateMilestones (idempotent).
 *   2. Each open conversation: dueTimeout. A timeout that sends (SENDING_TIMEOUTS) is deferred
 *      while the person is outside the send window; the others (closes) fire any time.
 *   3. budget = maxSendsPerHour - consent/check-in conversations started in the last hour.
 *   4. Due check-ins (person active, no open conversation, in window) -> startCheckin.
 *   5. Active people with no texts consent on file, never asked before, no open conversation,
 *      in window -> startConsent.
 *   Steps 4-5 stop starting once the budget is spent (rateLimited++ per skipped person).
 *
 * Ruling R12: every bot-initiated send is gated by the send window HERE (canSend has no clock).
 * Replies to a person's own text go out immediately from handleInbound.
 * No jitter in the MVP. Running tick twice at the same instant sends nothing new.
 */
import { canSend, currentConsent } from "../compliance/consent.js";
import { countStartedSince, getActiveConversation, listOpenConversations } from "../db/repos/conversations.js";
import type { PersonRow } from "../db/types.js";
import { applyTimeout, startCheckin, startConsent, type EngineDeps } from "../fsm/engine.js";
import type { ConvCtx } from "../fsm/states.js";
import { dueTimeout, SENDING_TIMEOUTS } from "../fsm/timeouts.js";
import { generateMilestones, type MilestoneOpts } from "./milestones.js";
import { inSendWindow, localDate } from "./quietHours.js";

export interface TickReport {
  milestones: { created: number; stale: number; superseded: number };
  timeouts: number;
  deferredQuietHours: number;
  consentAsks: number;
  checkinsStarted: number;
  rateLimited: number;
}

const HOUR_MS = 3_600_000;

function parseCtx(json: string): ConvCtx {
  try {
    const v = JSON.parse(json) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return { seq: 0, ...(v as object) } as ConvCtx;
  } catch {
    /* corrupt ctx: no timestamps -> no timeout due */
  }
  return { seq: 0 };
}

export async function tick(deps: EngineDeps, opts: { milestones?: MilestoneOpts } = {}): Promise<TickReport> {
  const { db, cfg } = deps;
  const now = deps.clock.now();
  const report: TickReport = {
    milestones: { created: 0, stale: 0, superseded: 0 },
    timeouts: 0,
    deferredQuietHours: 0,
    consentAsks: 0,
    checkinsStarted: 0,
    rateLimited: 0,
  };

  // (1) Milestones.
  const m = generateMilestones(db, now, opts.milestones);
  report.milestones = { created: m.created, stale: m.stale, superseded: m.superseded };

  const tzOf = db.prepare("SELECT tz FROM people WHERE id = ?");
  const inWindow = (tz: string) => inSendWindow(now, tz, cfg.sendWindow);

  // (2) Timeouts on open conversations.
  for (const conv of listOpenConversations(db)) {
    const which = dueTimeout(
      { kind: conv.kind, state: conv.state, ctx: parseCtx(conv.ctx_json), nudgesSent: conv.nudges_sent, lastOutAt: conv.last_out_at },
      now,
    );
    if (!which) continue;
    const tz = (tzOf.get(conv.person_id) as { tz: string } | undefined)?.tz;
    if (SENDING_TIMEOUTS.has(which) && (!tz || !inWindow(tz))) {
      report.deferredQuietHours++;
      continue;
    }
    await applyTimeout(deps, conv.id, which);
    report.timeouts++;
  }

  // (3) Hourly budget for new bot-initiated conversations.
  const since = new Date(now.getTime() - HOUR_MS).toISOString();
  let budget = cfg.maxSendsPerHour - countStartedSince(db, since, ["consent", "checkin"]);

  // (4) Due check-ins, oldest first.
  const due = db
    .prepare(
      `SELECT c.id, c.person_id, c.due_on, p.tz FROM checkins c JOIN people p ON p.id = c.person_id
       WHERE c.status = 'due' AND c.milestone <> 'pulse' AND p.status = 'active'
       ORDER BY c.due_on, c.id`,
    )
    .all() as { id: number; person_id: number; due_on: string; tz: string }[];
  for (const c of due) {
    if (c.due_on > localDate(now, c.tz)) continue;
    if (getActiveConversation(db, c.person_id)) continue;
    if (!inWindow(c.tz)) continue;
    // Gate says no (e.g. consent declined): let startCheckin record the skip; it sends nothing.
    if (!canSend(db, c.person_id, "checkin").ok) {
      await startCheckin(deps, c.id);
      continue;
    }
    if (budget <= 0) {
      report.rateLimited++;
      continue;
    }
    if ((await startCheckin(deps, c.id)) === "started") {
      report.checkinsStarted++;
      budget--;
    }
  }

  // (5) First contact: the consent ask, once ever per person.
  const people = db
    .prepare(
      `SELECT p.id, p.tz FROM people p
       WHERE p.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.person_id = p.id AND c.kind = 'consent')
       ORDER BY p.id`,
    )
    .all() as Pick<PersonRow, "id" | "tz">[];
  for (const p of people) {
    if (currentConsent(db, p.id, "texts") !== null) continue;
    if (getActiveConversation(db, p.id)) continue;
    if (!inWindow(p.tz)) continue;
    if (!canSend(db, p.id, "consent_ask").ok) continue;
    if (budget <= 0) {
      report.rateLimited++;
      continue;
    }
    if ((await startConsent(deps, p.id)) === "started") {
      report.consentAsks++;
      budget--;
    }
  }

  return report;
}
