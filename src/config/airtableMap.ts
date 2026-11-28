/**
 * Data dictionary: the ONLY place that knows Farming Hope's Airtable table and field names.
 * Spec: docs/data-layer.md §3 (Bot· Check-ins), §5 (dictionary), §9 (privacy rules).
 * Names, ids and types come from fixtures/airtable-schema.sanitized.json (metadata only).
 * Never put select-choice text, record values or view names in this file.
 *
 * Read rule: ALLOW-LIST. Only fields listed here are ever requested (`fields[]` by id). A
 * response holding any other field id stops the sync (`assertAllowed`).
 * Write rule: our own `Bot· Check-ins` table, plus the four check-in blocks of
 * `Apprentice Dashboard` — only after a staff Decision, empty cells only unless staff chose
 * overwrite, by field id. `typecast` is off except the one fenced use for `open_select` fields
 * (docs/data-layer.md §1).
 */
import { createHash } from "node:crypto";
import type { CheckinMilestone } from "../fsm/states.js";

export type AirtableFieldType =
  | "multilineText"
  | "singleLineText"
  | "singleSelect"
  | "multipleSelects"
  | "date"
  | "dateTime"
  | "phoneNumber"
  | "checkbox"
  | "currency"
  | "number"
  | "multipleRecordLinks";

/** What the normalizer turns the cell into before SQLite stores it. */
export type CleanType =
  | "first_name" // first word of the first line; full name never persisted
  | "program_status" // 'graduate' | 'other'
  | "text"
  | "date"
  | "phone_e164"
  | "lang" // en / es + lang_supported
  | "bool"
  | "yes_no" // yes / no / other
  | "employed" // yes / no / unclear
  | "ft_pt" // ft / pt / not_working
  | "wage" // cents/hour + pay basis
  | "hours" // number
  | "employer" // text + exact partner match
  | "yes_no_unknown"
  | "enum";

/** R = read only. RW = read (backfill, conflict check) and write-back target after approval. */
export type Access = "R" | "RW";

/**
 * How the writer fills an RW field. Chosen from the LIVE field type at write time, so a dirty
 * select converted to currency/date/number by Farming Hope needs no code change.
 * - typed: date / currency / text cell, `typecast` off.
 * - select_existing: value must already be one of `options`, `typecast` off.
 * - open_select: dirty select (wages, dates, hours stored as option text). Separate request,
 *   string built by code, after approval: the ONE fenced `typecast: true`.
 */
export type WriteStrategy = "typed" | "select_existing" | "open_select";

export interface FieldSpec {
  /** Unique dictionary key, e.g. "apprentices.endDate", "g3m.wage". */
  key: string;
  /** Field id in Farming Hope's base (pinned). Sandbox bases resolve by name instead. */
  id: string;
  /** Exact field name. Trailing / double spaces are real (gift-card fields). */
  name: string;
  type: AirtableFieldType;
  clean: CleanType;
  access: Access;
  write?: WriteStrategy;
  milestone?: CheckinMilestone;
  /** select_existing only: the generic option words the writer may pick. */
  options?: readonly string[];
}

export interface TableSpec {
  name: string;
  id: string;
}

// ---------------------------------------------------------------------------------------------
// Their tables (5 in the base). Two are never read at all.
// ---------------------------------------------------------------------------------------------

export const THEIR_TABLES = {
  apprentices: { name: "Apprentice Dashboard", id: "tblZktxDjMcnI8a80" },
  partners: { name: "Employment Partnerships", id: "tblgXjKHmWLVVjsLi" },
  followups: { name: "Employment Follow-ups", id: "tblQhQ8Eh9pG490C7" },
} as const satisfies Record<string, TableSpec>;

/** Never requested. `Demographic` duplicates sensitive identity data. */
export const UNREAD_TABLES = [
  { name: "Demographic", id: "tblMsHmu9SfZouE2t" },
  { name: "Narrative Reports", id: "tbl03QtvClGDcIQED" },
] as const satisfies readonly TableSpec[];

// §5a — Apprentice Dashboard: identity and eligibility (read only).
export const APPRENTICE_FIELDS = [
  { key: "apprentices.name", id: "fldxVGtUG6nwzWs71", name: "Name", type: "multilineText", clean: "first_name", access: "R" },
  { key: "apprentices.status", id: "fldfjYP6ndzHrolkH", name: "Status", type: "singleSelect", clean: "program_status", access: "R" },
  { key: "apprentices.cohort", id: "flduzlsgsVSTxwuTX", name: "Cohort", type: "singleLineText", clean: "text", access: "R" },
  { key: "apprentices.endDate", id: "fldv7J3KOQJ6wKNYq", name: "End Date", type: "date", clean: "date", access: "R" },
  { key: "apprentices.phone", id: "fldAgMZDeN3ZqmzkF", name: "Phone Number", type: "phoneNumber", clean: "phone_e164", access: "R" },
  { key: "apprentices.languages", id: "fldlRmucvzG4Eu2yZ", name: "Languages", type: "multipleSelects", clean: "lang", access: "R" },
  { key: "apprentices.doNotContact", id: "fldD04fEMqNqvcB4r", name: "Do Not Contact", type: "checkbox", clean: "bool", access: "R" },
  { key: "apprentices.hsaConsentWaiver", id: "fld2llUgyBIEmOhva", name: "HSA Consent Waiver", type: "checkbox", clean: "bool", access: "R" },
] as const satisfies readonly FieldSpec[];

/** Meanings inside one check-in block. `Notes…` is deliberately absent (denied). */
export type BlockField =
  | "date"
  | "employed"
  | "ftPt"
  | "wage"
  | "wageDup"
  | "employer"
  | "jobTitle"
  | "jobStart"
  | "hours"
  | "benefits"
  | "pto"
  | "k401"
  | "giftCard";

const YES_NO = ["Yes", "No"] as const;
const FT_PT = ["FT", "PT", "Not Working"] as const;

// §5b — the four check-in blocks. RW fields are write-back targets after staff approval.
// Benefits / PTO / 401K: read only in v1. Gift card: read only, forever (staff own money).
export const CHECKIN_BLOCKS: Record<CheckinMilestone, Record<BlockField, FieldSpec>> = {
  // "1 month post-graduation" block (no suffix)
  g1m: {
    date: { key: "g1m.date", id: "fld6ZpBsvwII3fLYa", name: "DATE at 1 month post-graduation", type: "date", clean: "date", access: "RW", write: "typed", milestone: "g1m" },
    employed: { key: "g1m.employed", id: "fldQ8zwV2h38Le6ac", name: "Employed within a month of graduation?", type: "singleSelect", clean: "employed", access: "RW", write: "select_existing", options: YES_NO, milestone: "g1m" },
    ftPt: { key: "g1m.ftPt", id: "fldduvF0GjcNErpKH", name: "Full time or part time post-FH job?", type: "singleSelect", clean: "ft_pt", access: "RW", write: "select_existing", options: FT_PT, milestone: "g1m" },
    wage: { key: "g1m.wage", id: "fldE9Wd0kRUryAgqi", name: "Wages post-FH (per hour)", type: "currency", clean: "wage", access: "RW", write: "typed", milestone: "g1m" },
    wageDup: { key: "g1m.wageDup", id: "fldFXH2EHow9FmpWo", name: "Hourly Wage", type: "currency", clean: "wage", access: "RW", write: "typed", milestone: "g1m" },
    employer: { key: "g1m.employer", id: "fldnzHBsgj5IiTl3o", name: "Employer Name", type: "singleLineText", clean: "employer", access: "RW", write: "typed", milestone: "g1m" },
    jobTitle: { key: "g1m.jobTitle", id: "fld45dqUsX7I6XxwE", name: "Job Title", type: "multilineText", clean: "text", access: "RW", write: "typed", milestone: "g1m" },
    jobStart: { key: "g1m.jobStart", id: "fld2YesZmfUVzcwTC", name: "Employment Start Date", type: "date", clean: "date", access: "RW", write: "typed", milestone: "g1m" },
    hours: { key: "g1m.hours", id: "fldgvVnoMHSGrM6Mv", name: "Hours Per Week", type: "multilineText", clean: "hours", access: "RW", write: "typed", milestone: "g1m" },
    benefits: { key: "g1m.benefits", id: "fldaR1QSpJTwqRJsr", name: "Benefits", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1m" },
    pto: { key: "g1m.pto", id: "fldJNgFRJ2uJOuHfI", name: "PTO", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1m" },
    k401: { key: "g1m.k401", id: "fldLyiwtSOx3kb7cc", name: "401K", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1m" },
    giftCard: { key: "g1m.giftCard", id: "fldYnIgTj2onF1wAi", name: "Visa Gifts Card sent? ", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1m" },
  },
  // "3 month check in" block (suffix 2; gift card has no number)
  g3m: {
    date: { key: "g3m.date", id: "fld3KiJ8gHcgR1aZI", name: "DATE for 3 month check in", type: "date", clean: "date", access: "RW", write: "typed", milestone: "g3m" },
    employed: { key: "g3m.employed", id: "fldW3y40HrHgyDKjv", name: "Employed at 3 month check in? (yes/no)", type: "singleSelect", clean: "employed", access: "RW", write: "select_existing", options: YES_NO, milestone: "g3m" },
    ftPt: { key: "g3m.ftPt", id: "fld3QWOqL9MJfUdUi", name: "Full time or part time 3 month check in", type: "singleSelect", clean: "ft_pt", access: "RW", write: "select_existing", options: FT_PT, milestone: "g3m" },
    wage: { key: "g3m.wage", id: "fldY8p3yWQ7XwUWax", name: "Wages at 3 month check-in (per hour)", type: "singleSelect", clean: "wage", access: "RW", write: "open_select", milestone: "g3m" },
    wageDup: { key: "g3m.wageDup", id: "flddPaq4gwZtl8q4S", name: "Hourly Wage 2", type: "singleSelect", clean: "wage", access: "RW", write: "open_select", milestone: "g3m" },
    employer: { key: "g3m.employer", id: "fldPnNnIbJBoRAZnp", name: "Employer Name 2", type: "singleSelect", clean: "employer", access: "RW", write: "open_select", milestone: "g3m" },
    jobTitle: { key: "g3m.jobTitle", id: "fldHdllQoUYK4VY5D", name: "Job Title 2", type: "singleSelect", clean: "text", access: "RW", write: "open_select", milestone: "g3m" },
    jobStart: { key: "g3m.jobStart", id: "fld9nlIizlfHQrq2m", name: "Employment Start Date 2", type: "singleSelect", clean: "date", access: "RW", write: "open_select", milestone: "g3m" },
    hours: { key: "g3m.hours", id: "fldgXVmKzUkoL5cQy", name: "Hours Per Week 2", type: "singleSelect", clean: "hours", access: "RW", write: "open_select", milestone: "g3m" },
    benefits: { key: "g3m.benefits", id: "fldp9NTBxAMeluTsp", name: "Benefits 2", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g3m" },
    pto: { key: "g3m.pto", id: "fld0ZgC4gRgRmZWxI", name: "PTO 2", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g3m" },
    k401: { key: "g3m.k401", id: "fld6TvQHGKR23ZlNk", name: "401K 2", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g3m" },
    giftCard: { key: "g3m.giftCard", id: "fldo7oizplIlr4e3q", name: "Visa Gift Card sent? ", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g3m" },
  },
  // "6 month check in" block (suffix 3; gift card is "…  2")
  g6m: {
    date: { key: "g6m.date", id: "fld71VDIpMiEP0hvi", name: "DATE for 6 month check in", type: "date", clean: "date", access: "RW", write: "typed", milestone: "g6m" },
    employed: { key: "g6m.employed", id: "fldDg6314IxFlwSF3", name: "Employed at 6 month check in? (yes/no)", type: "singleSelect", clean: "employed", access: "RW", write: "select_existing", options: YES_NO, milestone: "g6m" },
    ftPt: { key: "g6m.ftPt", id: "fldPOxAN3jalT61yW", name: "Full time or part time 6 month check in", type: "singleSelect", clean: "ft_pt", access: "RW", write: "select_existing", options: FT_PT, milestone: "g6m" },
    wage: { key: "g6m.wage", id: "fldABqWuUNIUYpaen", name: "Wages at 6 month check-in (per hour)", type: "singleSelect", clean: "wage", access: "RW", write: "open_select", milestone: "g6m" },
    wageDup: { key: "g6m.wageDup", id: "fldois0n6cgsUhOab", name: "Hourly Wage 3", type: "singleSelect", clean: "wage", access: "RW", write: "open_select", milestone: "g6m" },
    employer: { key: "g6m.employer", id: "fldGSo0oXWCQpTotN", name: "Employer Name 3", type: "singleSelect", clean: "employer", access: "RW", write: "open_select", milestone: "g6m" },
    jobTitle: { key: "g6m.jobTitle", id: "fldoFJosgRcYN8T4D", name: "Job Title 3", type: "singleSelect", clean: "text", access: "RW", write: "open_select", milestone: "g6m" },
    jobStart: { key: "g6m.jobStart", id: "fldVw0dNHnQGLhCpc", name: "Employment Start Date 3", type: "singleSelect", clean: "date", access: "RW", write: "open_select", milestone: "g6m" },
    hours: { key: "g6m.hours", id: "fldhC7P7QVHupfriI", name: "Hours Per Week 3", type: "singleSelect", clean: "hours", access: "RW", write: "open_select", milestone: "g6m" },
    benefits: { key: "g6m.benefits", id: "fld6KcddF7BgEYAc9", name: "Benefits 3", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g6m" },
    pto: { key: "g6m.pto", id: "fldm0L8R9FyIbxlOy", name: "PTO 3", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g6m" },
    k401: { key: "g6m.k401", id: "fldOi8H81NRqGHRwp", name: "401K 3", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g6m" },
    giftCard: { key: "g6m.giftCard", id: "fldcZGD6NZouqYiCm", name: "Visa Gift Card sent?  2", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g6m" },
  },
  // "1 year check in" block (suffix 4; gift card is "…  3"; start date is a dateTime -> date in LA tz)
  g1y: {
    date: { key: "g1y.date", id: "fldhgAvwQGLxSYpsn", name: "DATE for 1 year check in", type: "date", clean: "date", access: "RW", write: "typed", milestone: "g1y" },
    employed: { key: "g1y.employed", id: "fldxxPTvv0SDS95Uu", name: "Employed at 1 year check in? (yes/no)", type: "singleSelect", clean: "employed", access: "RW", write: "select_existing", options: YES_NO, milestone: "g1y" },
    ftPt: { key: "g1y.ftPt", id: "fldQ1TEivSM3xA4Ds", name: "Full time or part time 1 year check in", type: "singleSelect", clean: "ft_pt", access: "RW", write: "select_existing", options: FT_PT, milestone: "g1y" },
    wage: { key: "g1y.wage", id: "fldV7pE4uR91ZCrAw", name: "Wages at 1 year check-in (per hour)", type: "singleSelect", clean: "wage", access: "RW", write: "open_select", milestone: "g1y" },
    wageDup: { key: "g1y.wageDup", id: "fldOpSDXVD3qBIrLt", name: "Hourly Wage 4", type: "singleLineText", clean: "wage", access: "RW", write: "typed", milestone: "g1y" },
    employer: { key: "g1y.employer", id: "fldbiedoVPYoFu5HJ", name: "Employer Name 4", type: "multilineText", clean: "employer", access: "RW", write: "typed", milestone: "g1y" },
    jobTitle: { key: "g1y.jobTitle", id: "fldoaE0djsINwwLJw", name: "Job Title 4", type: "multilineText", clean: "text", access: "RW", write: "typed", milestone: "g1y" },
    jobStart: { key: "g1y.jobStart", id: "fld5SsAcZHtZy5bR5", name: "Employment Start Date 4", type: "dateTime", clean: "date", access: "RW", write: "typed", milestone: "g1y" },
    hours: { key: "g1y.hours", id: "fld6FWyc72F1dfk0j", name: "Hours Per Week 4", type: "multilineText", clean: "hours", access: "RW", write: "typed", milestone: "g1y" },
    benefits: { key: "g1y.benefits", id: "fldwHj8SvYzfYAaak", name: "Benefits 4", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1y" },
    pto: { key: "g1y.pto", id: "fld8GYBjUnfGwE2Pf", name: "PTO 4", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1y" },
    k401: { key: "g1y.k401", id: "fldMSwa8ftuh7dL2s", name: "401K 4", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1y" },
    giftCard: { key: "g1y.giftCard", id: "fldtLkSWOtgARyBzh", name: "Visa Gift Card sent?  3", type: "singleSelect", clean: "yes_no_unknown", access: "R", milestone: "g1y" },
  },
};

/** Block fields the write-back may fill (docs/data-layer.md §3 write-back algorithm). */
export const WRITE_BACK_FIELDS: readonly BlockField[] = [
  "date",
  "employed",
  "ftPt",
  "wage",
  "wageDup",
  "employer",
  "jobTitle",
  "jobStart",
  "hours",
];

// §5c — Employment Partnerships (read only).
export const PARTNER_FIELDS = [
  { key: "partners.employerName", id: "fldUFdV4qK33xBu1T", name: "Employer Name", type: "multilineText", clean: "employer", access: "R" },
  { key: "partners.partnershipLevel", id: "fldk0PkgMSzhBQsJE", name: "Partnership Level", type: "singleSelect", clean: "enum", access: "R" },
  { key: "partners.priority", id: "fldcvfG295NBtwI4w", name: "Priority", type: "singleSelect", clean: "enum", access: "R" },
] as const satisfies readonly FieldSpec[];

// §5d — Employment Follow-ups (read only). Phone is the ONLY join key; no name matching.
// The answer date is the record's createdTime (metadata, no field needed).
export const FOLLOWUP_FIELDS = [
  { key: "followups.phone", id: "fldaD5xxH6iLX0D4T", name: "Phone Number", type: "phoneNumber", clean: "phone_e164", access: "R" },
  {
    key: "followups.stayConnected",
    id: "fldoX7BeNBlYqZhMg",
    name: "Would you like to stay connected with Farming Hope for future events, outreach opportunities and alumni engagement?",
    type: "singleSelect",
    clean: "yes_no",
    access: "R",
  },
] as const satisfies readonly FieldSpec[];

/**
 * Option classifiers. Classify by pattern; never copy their option list into code.
 * - Status: the graduate option is the only one eligible for check-ins.
 * - Languages: Spanish only -> es; any English, no Spanish -> en; both -> en (bilingual first
 *   text); neither -> lang_supported = 0 (no bot texts, staff task).
 * - Partnership Level: the do-not-engage choice is pinned by id on site (staff point at it in
 *   the schema; its text is never copied here).
 */
export const OPTION_RULES = {
  graduateStatus: /^grad/i,
  spanish: /spanish|espa[nñ]ol/i,
  english: /english|ingl[eé]s/i,
  /** TODO(on site): choice id of the do-not-engage `Partnership Level`. Empty = no level blocks leads. */
  doNotEngageChoiceId: "",
} as const;

/**
 * Named denials (docs/data-layer.md §9). The allow-list already excludes them; this list exists
 * so a test can fail loudly if any of these ids ever appears in a request or response.
 */
export const DENIED_FIELDS: readonly { id: string; name: string }[] = [
  // Apprentice Dashboard
  { id: "fldMXNt2B5k0bYdxY", name: "Case Notes" },
  { id: "fldcrcM0F6Uclikln", name: "1st Infraction" },
  { id: "fldOYMbETBptEuEnu", name: "1st Infraction - Reason" },
  { id: "fldC7kEuo44muCfE9", name: "2nd Infraction" },
  { id: "flduw9tsBTx0pDShl", name: "2nd Infraction - Reason" },
  { id: "fldWVKvfToyATTkK5", name: "Final Written" },
  { id: "fldivTHDASWBUmh48", name: "Final Written - Reason" },
  { id: "fld0dObxxjzPkaK5W", name: "Barrier" },
  { id: "fldJsE0icGfBdQp3d", name: "Other barriers to employment? i.e. single parent, mental health struggles, etc." },
  { id: "fldNDablEZByY0IvB", name: 'If "other," than select one of the below. Also, if they have additional barriers select below.' },
  { id: "fldsOx93RNhCUqNdW", name: "Date of Birth " },
  { id: "fld83wbVNJWlKRjvF", name: "Housing at onboarding" },
  { id: "fldGIdgo6Npzd6fVk", name: "Baseline Income" },
  { id: "fldCGPzyebEjS4ZU7", name: "Gender" },
  { id: "fldgsiJGSaDEohEE5", name: "Pronouns" },
  { id: "fldLpNZAkV2lC588m", name: "Ethnicity" },
  { id: "fldYCDcfJodV6Ewht", name: "Parent" },
  { id: "fldNVDepLvYN0FYXK", name: "Household size" },
  { id: "fldmK45pEUBliVhmj", name: "Zip Code" },
  { id: "fldeionF1kE5KmGgz", name: "Email" },
  { id: "fld1oyEeP0kwO6jhy", name: "Referral Partner Agency" },
  { id: "fldkCiDHX3t9eVNXv", name: "Referral Partner Name" },
  { id: "fldH7CJVL09ILm7dw", name: "Referral Partner Phone Number" },
  { id: "fldnUb9d1Zx2Vxb3U", name: "Referral Partner Email" },
  { id: "fldpNWT6dKWiyfJhd", name: "Wellness & Wins" },
  { id: "fldq1oWPUQ8TT6LFh", name: "Monday.com Notes/Updates" },
  { id: "fldnHBQjnTIsdaNO3", name: "CCSF Student Number" },
  { id: "fldwqVAcqAeEw2Ydb", name: "REDF Client ID" },
  { id: "fldgGtX9QQ67rpnPi", name: "Application Number" },
  { id: "fldWYJtHh70JV9cq5", name: "Employment Verification on File" },
  { id: "fld9KovP1gDX5ujIU", name: "Notes" },
  { id: "fldS7R7D9KUx41D3q", name: "Notes 2" },
  { id: "fldWei9qWhOPrakPP", name: "Notes 3" },
  { id: "fldkEjud4cBrYez83", name: "Notes 4" },
  { id: "fld6d9oQwG83klOwD", name: "Notes 5" },
  { id: "fldRSDWndKCQ5KjnS", name: "Ready to clock out?" },
  { id: "fldVTe12KtH0UftdN", name: "Finished all tasks for the day?" },
  { id: "fldLRfK8SjQbtXoSX", name: "How did the day go?" },
  // Employment Partnerships
  { id: "fldsVQbsBNLjLWycL", name: "Contact Role" },
  { id: "fldNKIrQqdlhshszl", name: "Contact Person" },
  { id: "flduEwS6WTCJf29Ny", name: "Contact Phone" },
  { id: "fldfVOUXKmmwBoQsH", name: "Email" },
  { id: "fldiDnHYCaKhqJKWB", name: "Notes" },
  { id: "fldnFLFKtnGuuhjHF", name: "Location(s)" },
  { id: "fldbuPzczPWFWHwIC", name: "Previously Hired from FH?" },
  { id: "fldjz0h84VfAVwyKM", name: "Background Checks?" },
  // Employment Follow-ups
  { id: "fldtWMHXH1D4snAZ8", name: "Name" },
  { id: "fldEOIrX05eN6Sdf2", name: "Email" },
];

// ---------------------------------------------------------------------------------------------
// Our table: `Bot· Check-ins` (docs/data-layer.md §3). One row per check-in the bot ran.
// Field ids do not exist until the table is created: resolved by name at startup.
// ---------------------------------------------------------------------------------------------

export const BOT_CHECKINS = {
  table: "Bot· Check-ins",
  fields: {
    checkIn: "Check-in", // primary: "<first name> · <milestone> · <due month>"
    apprentice: "Apprentice", // link -> Apprentice Dashboard (record id written, never read through)
    milestone: "Milestone",
    dueOn: "Due on",
    status: "Status",
    answeredOn: "Answered on",
    employed: "Employed",
    employer: "Employer",
    employerIsPartner: "Employer is partner",
    jobTitle: "Job title",
    wagePerHour: "Wage per hour",
    payBasis: "Pay basis",
    hoursPerWeek: "Hours per week",
    ftPt: "FT/PT",
    jobStartDate: "Job start date",
    sameEmployer: "Same employer as last check-in",
    source: "Source",
    confidence: "Confidence",
    needsReview: "Needs review",
    reviewReasons: "Review reasons",
    summary: "Summary", // templated by code, never an LLM
    staffEmployed: "Staff: Employed",
    staffWage: "Staff: Wage",
    decision: "Decision",
    writeBack: "Write-back",
    writtenBackOn: "Written back on",
  },
  /** Written by staff, pulled 1x/day. Everything else is written by the bot. */
  staffFields: ["staffEmployed", "staffWage", "decision"],
  /** Our own option text (we create these options; typecast stays off). */
  choices: {
    milestone: { g1m: "1 month", g3m: "3 months", g6m: "6 months", g1y: "1 year" },
    status: {
      due: "due",
      sent: "sent",
      answered: "answered",
      no_response: "no response",
      review: "review",
      skipped: "skipped",
      opted_out: "opted out",
    },
    yesNoUnclear: { yes: "Yes", no: "No", unclear: "Unclear" },
    yesNoUnknown: { yes: "Yes", no: "No", unknown: "Unknown" },
    ftPt: { ft: "FT", pt: "PT", not_working: "Not working" },
    payBasis: { hour: "hour", day: "day", week: "week", month: "month", year: "year", gig: "gig", unknown: "unknown" },
    source: { text: "text reply", staff: "staff" },
    reviewReasons: {
      low_confidence: "low confidence",
      wage_out_of_band: "wage out of band",
      pay_not_hourly: "pay not hourly",
      unparsed: "unparsed",
      conflict: "conflict",
    },
    decision: { approve: "Approve", approve_overwrite: "Approve + overwrite", reject: "Reject" },
    writeBack: { pending: "pending", done: "done", conflict: "conflict", skipped: "skipped", error: "error" },
  },
} as const;

/** Only used when TASK_SINK=airtable (fallback). Default sink is monday.com (design §4a). */
export const BOT_TASKS_TABLE = "Bot· Tasks";

// ---------------------------------------------------------------------------------------------
// Guards (plan Task 13). Signatures are fixed.
// ---------------------------------------------------------------------------------------------

/** Every field the bot may request from their tables (allow-list). */
export const READ_ALLOWLIST: readonly FieldSpec[] = [
  ...APPRENTICE_FIELDS,
  ...Object.values(CHECKIN_BLOCKS).flatMap((block) => Object.values(block)),
  ...PARTNER_FIELDS,
  ...FOLLOWUP_FIELDS,
];

/** Shape of `GET /v0/meta/bases/{baseId}/tables` (only what we read). */
export interface SchemaSnapshot {
  tables: { id: string; name: string; fields: { id: string; name: string; type: string }[] }[];
}

export interface ResolvedFields {
  /** Dictionary key (FieldSpec.key, or "bot.<field>") -> live field id. */
  ids: Record<string, string>;
  /** Fields that cannot be used until a human looks: one `sync_error` task lists them. */
  paused: { key: string; reason: "missing" | "type_changed" }[];
  /** Hash of the allow-listed part of the schema, stored as 'airtable_schema_hash'. */
  hash: string;
}

/**
 * Pin every dictionary field to its live field id. Match by pinned id first (renames are
 * harmless), else by exact name (a sandbox base built from the fixture has new ids, and
 * `Bot· Check-ins` only has ids once created). A missing field or a changed type pauses that
 * field. Never reads a field outside READ_ALLOWLIST / BOT_CHECKINS.
 * Run at install and 1x/day (drift check); store the result in sync_state.
 *
 * - Names are matched inside the field's own table ("Employer Name" exists in two tables).
 * - A name match never lands on a DENIED_FIELDS id (renaming `Case Notes` to `Cohort` must not
 *   make it readable): that field is paused as missing.
 * - Paused fields get no id, so `assertAllowed` rejects them.
 * - `Bot· Check-ins` absent (not created yet): no `bot.*` ids, nothing paused. Present but a
 *   field missing: that `bot.<key>` is paused. Bot fields are matched by name only.
 * - Table ids come back as `ids["table.<apprentices|partners|followups|bot>"]`; they are never
 *   allowed as field ids.
 * - `hash` = sha256 of the sorted `id:type` pairs of every resolved field (allow-list + bot).
 */
export function resolveFieldIds(schema: SchemaSnapshot): ResolvedFields {
  const ids: Record<string, string> = {};
  const paused: ResolvedFields["paused"] = [];
  const pairs: string[] = [];
  const denied = new Set(DENIED_FIELDS.map((d) => d.id));

  const findTable = (t: { name: string; id?: string }) =>
    schema.tables.find((x) => t.id !== undefined && x.id === t.id) ??
    schema.tables.find((x) => x.name === t.name);

  const groups: [keyof typeof THEIR_TABLES, readonly FieldSpec[]][] = [
    ["apprentices", [...APPRENTICE_FIELDS, ...Object.values(CHECKIN_BLOCKS).flatMap((b) => Object.values(b))]],
    ["partners", PARTNER_FIELDS],
    ["followups", FOLLOWUP_FIELDS],
  ];
  for (const [tableKey, specs] of groups) {
    const table = findTable(THEIR_TABLES[tableKey]);
    if (table) ids[`table.${tableKey}`] = table.id;
    for (const spec of specs) {
      const live =
        table?.fields.find((f) => f.id === spec.id) ??
        table?.fields.find((f) => f.name === spec.name && !denied.has(f.id));
      if (!live) {
        paused.push({ key: spec.key, reason: "missing" });
      } else if (live.type !== spec.type) {
        paused.push({ key: spec.key, reason: "type_changed" });
      } else {
        ids[spec.key] = live.id;
        pairs.push(`${live.id}:${live.type}`);
      }
    }
  }

  const bot = findTable({ name: BOT_CHECKINS.table });
  if (bot) {
    ids["table.bot"] = bot.id;
    for (const [key, name] of Object.entries(BOT_CHECKINS.fields)) {
      const live = bot.fields.find((f) => f.name === name && !denied.has(f.id));
      if (!live) {
        paused.push({ key: `bot.${key}`, reason: "missing" });
      } else {
        ids[`bot.${key}`] = live.id;
        pairs.push(`${live.id}:${live.type}`);
      }
    }
  }

  const hash = createHash("sha256").update(pairs.sort().join("\n")).digest("hex");
  return { ids, paused, hash };
}

const FIELD_ID = /^fld[A-Za-z0-9]+$/;

/** Field ids the bot may read: resolved READ_ALLOWLIST + every resolved `bot.*` field. */
function readSet(resolved: ResolvedFields): Set<string> {
  const out = new Set<string>();
  for (const spec of READ_ALLOWLIST) {
    const id = resolved.ids[spec.key];
    if (id) out.add(id);
  }
  for (const key of Object.keys(BOT_CHECKINS.fields)) {
    const id = resolved.ids[`bot.${key}`];
    if (id) out.add(id);
  }
  return out;
}

/** Field ids the bot may write: bot-written `bot.*` fields + RW block fields in WRITE_BACK_FIELDS. */
function writeSet(resolved: ResolvedFields): Set<string> {
  const out = new Set<string>();
  const staff = new Set<string>(BOT_CHECKINS.staffFields);
  for (const key of Object.keys(BOT_CHECKINS.fields)) {
    if (staff.has(key)) continue;
    const id = resolved.ids[`bot.${key}`];
    if (id) out.add(id);
  }
  for (const block of Object.values(CHECKIN_BLOCKS)) {
    for (const f of WRITE_BACK_FIELDS) {
      const spec = block[f];
      const id = resolved.ids[spec.key];
      if (spec.access === "RW" && id) out.add(id);
    }
  }
  return out;
}

/**
 * Throw unless every id is allowed for `mode`. read: READ_ALLOWLIST + `Bot· Check-ins`.
 * write: `Bot· Check-ins` bot fields + RW block fields in WRITE_BACK_FIELDS. Called on every
 * request's `fields[]` and on every response's field keys; a throw stops the sync and opens a
 * `sync_error` task. Error messages name the field id only, never a value; a key that is not a
 * field id (could be a name or a value) is not echoed at all. DENIED_FIELDS always throw.
 */
export function assertAllowed(
  fieldIds: readonly string[],
  mode: "read" | "write",
  resolved: ResolvedFields,
): void {
  const allowed = mode === "read" ? readSet(resolved) : writeSet(resolved);
  const denied = new Set(DENIED_FIELDS.map((d) => d.id));
  for (const id of fieldIds) {
    if (!FIELD_ID.test(id)) throw new Error("field not allowed: <not a field id>");
    if (denied.has(id) || !allowed.has(id)) throw new Error(`field not allowed: ${id}`);
  }
}
