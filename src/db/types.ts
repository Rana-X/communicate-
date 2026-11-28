/**
 * Row types for schema v3 (src/db/schema.sql). Rows come from node:sqlite and are cast,
 * so keep these in step with the schema. Booleans are stored as 0/1 integers.
 */
import type { CheckinMilestone, State } from "../fsm/states.js";
import type { TaskType } from "../sync/taskSink.js";

/*
 * `PayBasis` and `ReviewReason` are owned by src/data/normalize.ts (T15a, built in parallel).
 * Until that lands they are declared here, structurally identical to the schema CHECK lists.
 * At the W1 merge: replace both with `import type { PayBasis, ReviewReason } from "../data/normalize.js"`.
 */
export type PayBasis = "hour" | "day" | "week" | "month" | "year" | "gig" | "unknown";
export type ReviewReason =
  | "low_confidence"
  | "wage_out_of_band"
  | "pay_not_hourly"
  | "unparsed"
  | "conflict";

export type Lang = "en" | "es";
export type PersonStatus =
  | "active"
  | "paused"
  | "opted_out"
  | "unreachable"
  | "do_not_contact"
  | "erased";
export type ConversationKind = "consent" | "checkin" | "inbound" | "intro_target" | "intro_confirm";
export type Milestone = CheckinMilestone | "pulse";
export type CheckinStatus = "due" | "sent" | "answered" | "no_response" | "review" | "skipped";
export type StaffDecision = "approve" | "approve_overwrite" | "reject";
export type WritebackStatus = "pending" | "done" | "conflict" | "skipped" | "error";

export interface PersonRow {
  id: number;
  airtable_id: string | null;
  first_name: string;
  lang: Lang;
  lang_supported: number;
  tz: string;
  cohort_id: number | null;
  graduated_on: string | null;
  program_status: "graduate" | "other" | null;
  case_mgr_org: string | null;
  status: PersonStatus;
}

export interface ChannelRow {
  id: number;
  person_id: number;
  kind: "imessage" | "sms";
  e164: string;
  is_primary: number;
  active: number;
  fail_count: number;
}

export interface PlacementRow {
  id: number;
  person_id: number;
  employer_id: number | null;
  employer_text: string | null;
  role: string | null;
  started_on: string | null;
  ended_on: string | null;
  end_reason: string | null;
  wage_cents: number | null;
  source: "airtable" | "checkin" | "staff" | "legacy";
}

export interface CheckinRow {
  id: number;
  person_id: number;
  placement_id: number | null;
  milestone: Milestone;
  due_on: string;
  status: CheckinStatus;
  skip_reason: string | null;
  employed: "yes" | "no" | "unclear" | null;
  same_employer: number | null;
  employer_id: number | null;
  employer_text: string | null;
  job_title: string | null;
  wage_cents: number | null;
  pay_basis: PayBasis | null;
  pay_amount_cents: number | null;
  hours_per_week: number | null;
  ft_pt: "ft" | "pt" | "not_working" | null;
  job_started_on: string | null;
  job_started_precision: "day" | "month" | null;
  needs_help: number | null;
  confidence: number | null;
  needs_review: number;
  review_reasons: string /* JSON ReviewReason[] */;
  source: "text" | "staff" | "employer" | "legacy";
  staff_employed: "yes" | "no" | null;
  staff_wage_cents: number | null;
  staff_decision: StaffDecision | null;
  staff_decided_at: string | null;
  writeback_status: WritebackStatus | null;
  written_back_at: string | null;
  airtable_id: string | null;
  sent_at: string | null;
  answered_at: string | null;
}

export interface ConversationRow {
  id: number;
  person_id: number;
  kind: ConversationKind;
  checkin_id: number | null;
  intro_id: number | null;
  state: State;
  ctx_json: string;
  nudges_sent: number;
  last_out_at: string | null;
  closed_at: string | null;
  close_reason: string | null;
  created_at: string;
}

export interface TaskRow {
  id: number;
  person_id: number | null;
  checkin_id: number | null;
  intro_id: number | null;
  type: TaskType;
  priority: "urgent" | "normal" | "low";
  status: "open" | "done" | "dismissed";
  note: string | null;
  sink: string | null;
  external_id: string | null;
  created_at: string;
}

export interface OutboxRow {
  id: number;
  target: "airtable" | "task_sink";
  table_name: string;
  row_id: number;
  urgent: number;
  attempts: number;
}
