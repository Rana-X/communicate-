/**
 * Which timeout (if any) is due for a conversation. Pure: `now` comes in, nothing is read or written.
 * See docs/design.md §6 "Timeouts" and `TIMEOUTS` in states.ts.
 *
 * - ASK_EMPLOYED (checkin): cumulative from `ctx.firstAskAt` — 48h nudge1, 144h nudge2, 312h noResponse.
 * - ASK_CONSENT (consent, or inbound after a text-first): from `ctx.firstAskAt` — 72h consentNudge,
 *   240h consentGiveUp.
 * - ASK_JOB / ASK_WAGE / ASK_HOW / OFFER / inbound IDLE: 72h after the last outbound -> midFlowSilence.
 *   No outbound at all (gate blocked every send): from `ctx.firstAskAt` instead.
 *
 * At most one timeout is returned per call; the latest one due wins (a late tick never sends two
 * nudges at once). Quiet hours are the caller's job: `SENDING_TIMEOUTS` are deferred to the next
 * send window, the others may fire any time.
 */
import type { ConversationKind } from "../db/types.js";
import { TIMEOUTS, type ConvCtx, type State, type TimeoutKind } from "./states.js";

export interface TimeoutSubject {
  kind: ConversationKind;
  state: State;
  ctx: ConvCtx;
  nudgesSent: number;
  lastOutAt: string | null;
}

/** Timeouts that send a text: deferred to the next allowed send window in quiet hours. */
export const SENDING_TIMEOUTS: ReadonlySet<TimeoutKind> = new Set<TimeoutKind>(["nudge1", "nudge2", "consentNudge"]);

const HOUR_MS = 3_600_000;

/** Hours from `since` to `now`; NaN when `since` is missing or unparseable (NaN >= x is false). */
function hoursSince(since: string | null | undefined, now: Date): number {
  if (!since) return Number.NaN;
  return (now.getTime() - Date.parse(since)) / HOUR_MS;
}

/** States closed by midFlowSilence (plus inbound IDLE). Shared with transition.ts timeoutRow. */
export const MID_FLOW_STATES: ReadonlySet<State> = new Set<State>(["ASK_JOB", "ASK_WAGE", "ASK_HOW", "OFFER"]);

export function dueTimeout(c: TimeoutSubject, now: Date): TimeoutKind | null {
  if (c.state === "ASK_EMPLOYED" && c.kind === "checkin") {
    const h = hoursSince(c.ctx.firstAskAt, now);
    if (h >= TIMEOUTS.noResponse) return "noResponse";
    if (h >= TIMEOUTS.nudge2 && c.nudgesSent < 2) return "nudge2";
    if (h >= TIMEOUTS.nudge1 && c.nudgesSent < 1) return "nudge1";
    return null;
  }
  // Consent ask: a consent conversation, or an inbound one when they texted first with nothing on file (C2).
  if (c.state === "ASK_CONSENT" && (c.kind === "consent" || c.kind === "inbound")) {
    const h = hoursSince(c.ctx.firstAskAt, now);
    if (h >= TIMEOUTS.consentGiveUp) return "consentGiveUp";
    if (h >= TIMEOUTS.consentNudge && c.nudgesSent < 1) return "consentNudge";
    return null;
  }
  if (MID_FLOW_STATES.has(c.state) || (c.state === "IDLE" && c.kind === "inbound")) {
    // No outbound ever (every send blocked by the gate): count from firstAskAt so it still closes (C2).
    return hoursSince(c.lastOutAt ?? c.ctx.firstAskAt, now) >= TIMEOUTS.midFlowSilence ? "midFlowSilence" : null;
  }
  return null;
}
