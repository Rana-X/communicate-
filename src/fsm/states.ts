/**
 * Conversation states. See docs/design.md §6.
 * Transitions live in transition.ts as a pure function: (state, event) -> (state, effects).
 */
import type { TemplateId } from "../i18n/index.js";
import type { TaskType } from "../sync/taskSink.js";

export const STATES = [
  "IDLE",
  "ASK_CONSENT", // first contact: no check-in until they reply YES / SÍ
  "ASK_EMPLOYED",
  "ASK_JOB", // open ask (employer unknown) said YES: where, and what job title?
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
  | { type: "BEGIN_CONSENT" } // first contact: send the consent ask
  | { type: "YES" }
  | { type: "NO" }
  /** Fast path read a bare hourly number ("22", "$24"), optionally with hours ("22, 30 hrs"). */
  | { type: "WAGE"; cents: number; hoursPerWeek?: number }
  | { type: "FREE_TEXT" }
  | { type: "CRISIS" }
  | { type: "WRONG_NUMBER" }
  | { type: "UNPARSED"; reason: "llm_unavailable" | "llm_failed" }
  | { type: "TIMEOUT"; which: TimeoutKind };

export type TimeoutKind = "nudge1" | "nudge2" | "noResponse" | "midFlowSilence" | "consentNudge" | "consentGiveUp";

/** Why a text is sent. The outbound gate decides per purpose (see compliance/consent.ts). */
export type SendPurpose =
  | "consent_ask"
  | "checkin"
  | "reply"
  | "stop_confirm"
  /** help_info and crisis: must reach people without a texts grant (R14). */
  | "compliance";

export type CloseReason = "done" | "timeout" | "stop" | "review" | "staff_takeover" | "superseded" | "declined" | "wrong_number";

import type { PayBasis } from "../data/normalize.js";
import type { ReviewReason } from "../db/types.js";
export type { PayBasis };

/** Per-conversation context the transition function reads. */
export interface ConvCtx {
  seq: number;
  milestone?: CheckinMilestone;
  /** null = unknown -> open ask (checkin_ask_open). */
  employerName?: string | null;
  firstAskAt?: string;
  nonText?: number;
}

/** What one reply adds to the check-in row. Money in integer cents. */
export interface CheckinPatch {
  employed?: "yes" | "no" | "unclear";
  sameEmployer?: 0 | 1;
  employerText?: string | null;
  jobTitle?: string | null;
  wageCents?: number;
  payBasis?: PayBasis;
  payAmountCents?: number;
  hoursPerWeek?: number;
  needsHelp?: boolean;
  /** A value in this reply went to review (not saved as-is). Sticky: never reset by a later patch. */
  needsReview?: boolean;
  /** Why it went to review; written with `needsReview` (T5 fix round 1, W2 review item 5). */
  reviewReason?: ReviewReason | null;
  confidence?: number;
}

/** Side effects the pure transition asks the engine to perform. */
export type Effect =
  | { type: "SEND"; template: TemplateId; key: string; purpose: SendPurpose }
  | { type: "SAVE_ANSWER"; patch: CheckinPatch }
  | { type: "CHECKIN_STATUS"; status: "sent" | "answered" | "no_response" | "review" }
  | { type: "TASK"; task: TaskType; priority: "urgent" | "normal" | "low"; note: string }
  | { type: "CONSENT"; granted: boolean; source: "text_reply" | "no_reply"; wording: string }
  | { type: "OPT_OUT" }
  | { type: "OPT_IN" }
  | { type: "PAUSE" }
  | { type: "WRONG_NUMBER" }
  | { type: "NEW_JOB"; employerText: string }
  | { type: "CREATE_INTRO" }
  | { type: "CLOSE"; reason: CloseReason };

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
