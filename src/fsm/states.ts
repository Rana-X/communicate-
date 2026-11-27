/**
 * Conversation states. See docs/design.md §6.
 * Transitions live in transition.ts as a pure function: (state, event) -> (state, effects).
 */
export const STATES = [
  "IDLE",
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

/** Events the FSM reacts to. Inbound text becomes an event via nlu/. */
export type Event =
  | { type: "MILESTONE_DUE"; milestone: "d30" | "d90" | "d180" | "d365" }
  | { type: "REPLY"; extraction: import("../nlu/schemas.js").ReplyExtraction }
  | { type: "CHOICE"; option: 1 | 2 | 3 }
  | { type: "STOP" }
  | { type: "HELP" }
  | { type: "STAFF_APPROVED"; introId: number }
  | { type: "STAFF_REJECTED"; introId: number }
  | { type: "TIMEOUT" };

/** Timeouts in hours. */
export const TIMEOUTS = {
  nudge1: 48,
  nudge2: 48 + 96,
  noResponse: 48 + 96 + 168,
  midFlowSilence: 72,
  introConsent: 168,
} as const;
