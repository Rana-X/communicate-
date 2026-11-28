/**
 * Conversation states. See docs/design.md §6.
 * Transitions live in transition.ts as a pure function: (state, event) -> (state, effects).
 */
export const STATES = [
  "IDLE",
  "ASK_CONSENT", // first contact: no check-in until they reply YES / SÍ
  "ASK_EMPLOYED",
  "ASK_WAGE",
  "ASK_HOW",
  "OFFER",
  "REVIEW",
  "INTRO_MATCHING",
  "INTRO_AWAITING_STAFF",
  "INTRO_TARGET_ASKED",
  "INTRO_REQUESTER_CONFIRM",
  "INTRO_CONNECTED",
  "CLOSED",
  "OPTED_OUT",
] as const;

export type State = (typeof STATES)[number];

/**
 * Check-in milestones, counted from graduation (`End Date` in their Airtable).
 * One track for everyone, placed or not. See docs/data-layer.md §4.
 */
export const CHECKIN_MILESTONES = ["g1m", "g3m", "g6m", "g1y"] as const;
export type CheckinMilestone = (typeof CHECKIN_MILESTONES)[number];

/** Calendar months after graduation, clamped to month end (Jan 31 + 1 month = Feb 28). */
export const MILESTONE_MONTHS: Record<CheckinMilestone, number> = { g1m: 1, g3m: 3, g6m: 6, g1y: 12 };

/** Events the FSM reacts to. Inbound text becomes an event via nlu/. */
export type Event =
  | { type: "MILESTONE_DUE"; milestone: CheckinMilestone }
  | { type: "REPLY"; extraction: import("../nlu/schemas.js").ReplyExtraction }
  | { type: "CHOICE"; option: 1 | 2 | 3 }
  | { type: "STOP" }
  | { type: "START" } // re-subscribe after STOP; only ever triggered by the person
  | { type: "HELP" }
  | { type: "NON_TEXT" } // photo, voice memo, tapback: ask them to type or call
  | { type: "STAFF_TAKEOVER" } // a human typed in the thread: bot closes the conversation
  | { type: "STAFF_APPROVED"; introId: number }
  | { type: "STAFF_REJECTED"; introId: number }
  | { type: "TIMEOUT" };

/**
 * Timeouts in hours.
 * nudge1 / nudge2 / noResponse are CUMULATIVE from the first unanswered ask
 * (48h, then +4 days, then +7 days). The clock only runs toward the next allowed send
 * window: a nudge that falls in quiet hours goes out at the next window start.
 * midFlowSilence and introConsent count from the last outbound message.
 */
export const TIMEOUTS = {
  nudge1: 48,
  nudge2: 48 + 96,
  noResponse: 48 + 96 + 168,
  midFlowSilence: 72,
  introConsent: 168,
  /** Staff have this long to approve an intro before it closes as "no match right now". */
  introStaffApproval: 168,
  /** Consent ask with no reply: one nudge at 72h, then stop. Silence is never consent. */
  consentNudge: 72,
  consentGiveUp: 72 + 168,
} as const;

/**
 * A check-in is only worth sending near its milestone. Past this many days late it is
 * marked `skipped` (stale) instead of sent. Stops a backfill from firing g1m+g3m+g6m at once.
 */
export const STALE_AFTER_DAYS: Record<CheckinMilestone, number> = { g1m: 14, g3m: 30, g6m: 45, g1y: 60 };

/** Wait this long after an inbound text before parsing, to merge "sí" / "en Tartine" / "$24". */
export const INBOUND_DEBOUNCE_SECONDS = 25;
