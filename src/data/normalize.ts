/**
 * Rules normalizer. Spec: docs/data-layer.md §6 (binding; rules applied in table order).
 *
 * Pure functions: one raw string in, a typed value + confidence + review flag out. No I/O, no
 * network, no LLM. Legacy Airtable cells never go to any LLM; a leftover goes to a human.
 * Raw cell text can hold sensitive free text: nothing here logs, throws or returns a raw value,
 * except `normalizeText` / `matchEmployer` (`text`), whose job is to return the cleaned text.
 */
import type { CleanType } from "../config/airtableMap.js";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

/** How a pay amount is stated. Only `hour` ever fills `wageCents`; nothing is converted. */
export type PayBasis = "hour" | "day" | "week" | "month" | "year" | "gig" | "unknown";

/** Matches `BOT_CHECKINS.choices.reviewReasons` keys. `conflict` is set by the write-back, not here. */
export type ReviewReason = "low_confidence" | "wage_out_of_band" | "pay_not_hourly" | "unparsed" | "conflict";

/** Below this confidence a value always goes to review (docs/data-layer.md §6). */
export const REVIEW_BELOW = 0.7;
/** Hourly band in dollars; outside → kept but `wage_out_of_band` (same as nlu WAGE_REVIEW_BAND). */
export const WAGE_BAND_USD = { min: 16, max: 75 } as const;
/** Hours per week outside this range → kept, but reviewed. */
export const HOURS_RANGE = { min: 1, max: 80 } as const;
/** A date more than this many days after `today` is rejected. */
export const FUTURE_SLACK_DAYS = 30;

export interface Normalized<T> {
  value: T | null;
  confidence: number;
  needs_review: boolean;
  reasons: ReviewReason[];
  precision?: "day" | "month";
}

export interface WageValue {
  /** Hourly wage in cents; null unless the pay is stated per hour. Never derived from another basis. */
  wageCents: number | null;
  payBasis: PayBasis;
  /** The amount as stated, cents per `payBasis` (equals `wageCents` when hourly). */
  payAmountCents: number | null;
  /** "unemployed" / "not working" in a wage cell. The caller reviews it if Employed says yes. */
  employedHint?: "no";
}

export interface DateContext {
  /** The check-in date (YYYY-MM-DD) a year-less date is placed on or before. */
  checkinDate: string;
  /** Today (YYYY-MM-DD). More than FUTURE_SLACK_DAYS ahead → rejected. */
  today: string;
  /** Optional program start (YYYY-MM-DD). Earlier dates → rejected. */
  programStart?: string;
}

export type FieldKind = "wage" | "date" | "hours" | "yes_no" | "employed" | "employer" | "ft_pt" | "text";

/** One legacy Airtable cell for the dry-run. `raw` is parsed in memory and never kept. */
export interface LegacyCell {
  recordId: string;
  /** Dictionary key, e.g. "g3m.wage". */
  fieldKey: string;
  kind: FieldKind;
  /** Null or empty → skipped (nothing to judge). */
  raw: string | null;
  /** For date kinds: the block's check-in date, if known (defaults to `today`). */
  checkinDate?: string;
  programStart?: string;
}

/** Counts per field + record ids to fix by hand. Never holds a cell value. */
export interface DryRunRow {
  fieldKey: string;
  parsed: number;
  review: number;
  unparsed: number;
  recordIds: string[];
}

export type Partner = { id: number; name: string };

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

/** trim, collapse spaces, lowercase, strip diacritics ("Sí" → "si"). For matching only. */
function clean(raw: string): string {
  return raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Lowercased, trimmed inputs that mean "no value": null with confidence 1. */
export const NULL_WORDS: readonly string[] = ["", "n/a", "na", "na/", "unknown", "-"];
const NULL_SET = new Set(NULL_WORDS);
const isNullWord = (s: string): boolean => NULL_SET.has(s);

function result<T>(value: T | null, confidence: number, reasons: ReviewReason[] = [], precision?: "day" | "month"): Normalized<T> {
  const r = [...reasons];
  if (value !== null && confidence < REVIEW_BELOW && !r.includes("low_confidence")) r.push("low_confidence");
  const out: Normalized<T> = { value, confidence, needs_review: confidence < REVIEW_BELOW || r.length > 0, reasons: r };
  if (precision && value !== null) out.precision = precision;
  return out;
}

const nullResult = <T>(): Normalized<T> => result<T>(null, 1);
const unparsed = <T>(): Normalized<T> => result<T>(null, 0, ["unparsed"]);

const toCents = (n: number): number => Math.round(n * 100);

// ---------------------------------------------------------------------------------------------
// Wage
// ---------------------------------------------------------------------------------------------

/**
 * Basis words. Hour basis comes only from a RATE form ("/hr", "per hour", "an hour", "hourly",
 * "la hora"), rewritten to the token `hourrate` first: a count ("40 hrs", "32 hours", "24 h") is
 * hours typed in a wage cell, not a wage. Plural counts ("days", "weeks", …) are unknown words.
 */
const BASIS_WORDS: Record<Exclude<PayBasis, "gig" | "unknown">, readonly string[]> = {
  hour: ["hourrate"],
  day: ["day", "daily", "dia", "diario"],
  week: ["week", "weekly", "wk", "semana", "semanal"],
  month: ["month", "monthly", "mo", "mes", "mensual"],
  year: ["year", "yearly", "yr", "annual", "annually", "salary", "salaried", "ano", "anual"],
};
const HOUR_RATE_RE = /\/\s*(?:hr|h|hour|hora)\b|\b(?:per|an|a|la|por|the|each)\s+(?:hour|hr|hora)\b|\bhourly\b/g;
/** Leftover characters that are fine next to an amount. Anything else (`?`, `~`, `+`, `*`, brackets…) → unparsed. */
const OK_CHARS_RE = /^[a-z0-9\s$\/.,\-–—]*$/;
/** Words allowed next to an amount without making it "free text". */
const FILLER = new Set(["paid", "pay", "by", "the", "per", "a", "an", "each", "every", "por", "la", "el", "al", "usd", "dollars", "dolares"]);
const GIG_RE = /\b(percentage|percent|gig|depends|varies|porcentaje|depende|varia)\b/;
const NOT_WORKING_RE = /\b(unemployed|not working|desempleado|desempleada|no trabajo|no trabaja|sin trabajo)\b/;

const AMT = String.raw`\$?\s*(\d+(?:\.\d+)?)\s*(k\b)?`;
const RANGE_RE = new RegExp(AMT + String.raw`\s*(?:-|–|—|to)\s*` + AMT);
const SINGLE_RE = new RegExp(AMT);

const amountCents = (num: string, k: string | undefined): number => toCents(Number(num) * (k ? 1000 : 1));

/** Fix look-alike letters inside a number token ("2o" → "20", "l8" → "18"). */
function fixLookAlikes(s: string): { text: string; fixed: boolean } {
  let fixed = false;
  const text = s.replace(/(?<![a-z0-9])[0-9ol]+(?:\.[0-9ol]+)?(?![a-z0-9])/g, (tok) => {
    if (!/\d/.test(tok) || !/[ol]/.test(tok)) return tok;
    fixed = true;
    return tok.replace(/o/g, "0").replace(/l/g, "1");
  });
  return { text, fixed };
}

/** Basis named by the words left after removing the amount; null if any word or symbol is unknown. */
function basisFromWords(rest: string): PayBasis | "none" | null {
  if (!OK_CHARS_RE.test(rest)) return null; // "24?", "~24", "24+": staff doubt or extra text
  const words = rest.replace(HOUR_RATE_RE, " hourrate ").split(/[^a-z0-9]+/).filter(Boolean);
  let basis: PayBasis | "none" = "none";
  for (const w of words) {
    if (FILLER.has(w)) continue;
    const hit = (Object.keys(BASIS_WORDS) as (keyof typeof BASIS_WORDS)[]).find((b) => BASIS_WORDS[b].includes(w));
    if (!hit) return null; // free text (or an hours count) next to the number
    if (basis !== "none" && basis !== hit) return null; // two bases named
    basis = hit;
  }
  return basis;
}

export function normalizeWage(raw: string): Normalized<WageValue> {
  const s0 = clean(raw);
  if (isNullWord(s0)) return nullResult();

  const { text, fixed } = fixLookAlikes(s0.replace(/(\d),(\d{3})\b/g, "$1$2"));
  const numbers = text.match(/\d+(?:\.\d+)?/g) ?? [];
  const gig = (): Normalized<WageValue> => result({ wageCents: null, payBasis: "gig", payAmountCents: null }, 1, ["pay_not_hourly"]);

  if (text.includes("%")) return gig(); // a percentage is never an hourly wage
  if (numbers.length === 0) {
    if (GIG_RE.test(text)) return gig();
    if (NOT_WORKING_RE.test(text)) return result({ wageCents: null, payBasis: "unknown", payAmountCents: null, employedHint: "no" }, 1);
    return unparsed();
  }

  const range = RANGE_RE.exec(text);
  const isRange = range !== null && numbers.length === 2;
  if (!isRange && numbers.length > 1) return unparsed(); // two jobs / two amounts: never pick one

  const m = isRange ? range : SINGLE_RE.exec(text);
  if (!m) return unparsed();
  const rest = text.slice(0, m.index) + " " + text.slice(m.index + m[0].length);
  const basis = basisFromWords(rest);
  if (basis === null) return unparsed();

  const amount = isRange
    ? Math.round((amountCents(m[1]!, m[2]) + amountCents(m[3]!, m[4])) / 2)
    : amountCents(m[1]!, m[2]);
  const fixUp = fixed || isRange;
  const confidence = fixUp ? 0.6 : 1;
  const reasons: ReviewReason[] = [];

  if (isRange && basis === "hour") {
    // hourly range: midpoint is the stated amount only; nobody stated that wage
    return result({ wageCents: null, payBasis: "hour", payAmountCents: amount }, confidence, ["low_confidence"]);
  }
  if (basis === "hour" || (basis === "none" && !isRange)) {
    if (amount < toCents(WAGE_BAND_USD.min) || amount > toCents(WAGE_BAND_USD.max)) reasons.push("wage_out_of_band");
    if (fixUp) reasons.push("low_confidence");
    return result({ wageCents: amount, payBasis: "hour", payAmountCents: amount }, confidence, reasons);
  }
  if (basis === "none") {
    // bare range: midpoint kept as the stated amount, basis unknown, no hourly guess
    return result({ wageCents: null, payBasis: "unknown", payAmountCents: amount }, confidence, ["low_confidence"]);
  }
  reasons.push("pay_not_hourly");
  if (fixUp) reasons.push("low_confidence");
  return result({ wageCents: null, payBasis: basis, payAmountCents: amount }, confidence, reasons);
}

// ---------------------------------------------------------------------------------------------
// Date
// ---------------------------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, enero: 1,
  february: 2, feb: 2, febrero: 2,
  march: 3, mar: 3, marzo: 3,
  april: 4, apr: 4, abril: 4,
  may: 5, mayo: 5,
  june: 6, jun: 6, junio: 6,
  july: 7, jul: 7, julio: 7,
  august: 8, aug: 8, agosto: 8,
  september: 9, sep: 9, sept: 9, septiembre: 9, setiembre: 9,
  october: 10, oct: 10, octubre: 10,
  november: 11, nov: 11, noviembre: 11,
  december: 12, dec: 12, diciembre: 12,
};

const pad = (n: number): string => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number): string => `${y}-${pad(m)}-${pad(d)}`;

function validYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

const LA_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });

/** Parse a date with an explicit year. Returns [iso, precision, confidence] or null. */
function parseFullDate(raw: string, s: string): [string, "day" | "month", number] | null {
  let m: RegExpExecArray | null;
  // dateTime (e.g. `Employment Start Date 4`): with Z / offset → date in America/Los_Angeles
  if ((m = /^(\d{4})-(\d{2})-(\d{2})t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(z|[+-]\d{2}:?\d{2})?$/.exec(s))) {
    if (!validYmd(+m[1]!, +m[2]!, +m[3]!)) return null;
    if (!m[4]) return [iso(+m[1]!, +m[2]!, +m[3]!), "day", 1];
    const t = new Date(raw.trim());
    return Number.isNaN(t.getTime()) ? null : [LA_DATE.format(t), "day", 1];
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) {
    return validYmd(+m[1]!, +m[2]!, +m[3]!) ? [iso(+m[1]!, +m[2]!, +m[3]!), "day", 1] : null;
  }
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) {
    return validYmd(+m[3]!, +m[1]!, +m[2]!) ? [iso(+m[3]!, +m[1]!, +m[2]!), "day", 1] : null;
  }
  if ((m = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})$/.exec(s))) {
    const mo = Object.hasOwn(MONTHS, m[1]!) ? MONTHS[m[1]!] : undefined;
    return mo && validYmd(+m[3]!, mo, +m[2]!) ? [iso(+m[3]!, mo, +m[2]!), "day", 1] : null;
  }
  if ((m = /^([a-z]+)\.?\s*,?\s*(\d{4})$/.exec(s))) {
    const mo = Object.hasOwn(MONTHS, m[1]!) ? MONTHS[m[1]!] : undefined;
    return mo ? [iso(+m[2]!, mo, 1), "month", 0.8] : null;
  }
  return null;
}

export function normalizeDate(raw: string, ctx: DateContext): Normalized<string> {
  const s = clean(raw);
  if (isNullWord(s)) return nullResult();

  let value: string;
  let precision: "day" | "month";
  let confidence: number;
  const reasons: ReviewReason[] = [];

  const full = parseFullDate(raw, s);
  const short = full ? null : /^(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (full) {
    [value, precision, confidence] = full;
  } else if (short) {
    // no year: the latest year that puts the date on or before the check-in date
    const mo = +short[1]!;
    const d = +short[2]!;
    let y = Number(ctx.checkinDate.slice(0, 4));
    let found: string | null = null;
    for (let i = 0; i < 8 && !found; i++, y--) {
      if (validYmd(y, mo, d) && iso(y, mo, d) <= ctx.checkinDate) found = iso(y, mo, d);
    }
    if (!found) return unparsed();
    value = found;
    precision = "day";
    confidence = 0.6;
    reasons.push("low_confidence");
  } else {
    return unparsed();
  }

  if (value > addDays(ctx.today, FUTURE_SLACK_DAYS)) return unparsed();
  if (ctx.programStart) {
    const tooEarly = precision === "month" ? value.slice(0, 7) < ctx.programStart.slice(0, 7) : value < ctx.programStart;
    if (tooEarly) return unparsed();
  }
  return result(value, confidence, reasons, precision);
}

// ---------------------------------------------------------------------------------------------
// Hours
// ---------------------------------------------------------------------------------------------

const HOURS_RE =
  /^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours|horas)?\.?\s*(?:(?:a|per|\/|por|a la|each)\s*(?:week|wk|semana)|weekly|\/wk|semanales)?$/;

export function normalizeHours(raw: string): Normalized<number> {
  const s = clean(raw);
  if (isNullWord(s)) return nullResult();
  // Clock ranges, "N days a week", "varies", ranges: never computed → no match below → unparsed.
  const m = HOURS_RE.exec(s);
  if (!m) return unparsed();
  const h = Number(m[1]);
  if (h < HOURS_RANGE.min || h > HOURS_RANGE.max) return result(h, 0.5, ["low_confidence"]);
  return result(h, 1);
}

// ---------------------------------------------------------------------------------------------
// Yes / no, employed, FT / PT, text
// ---------------------------------------------------------------------------------------------

export function normalizeYesNo(raw: string): Normalized<"yes" | "no" | "other"> {
  const s = clean(raw);
  if (isNullWord(s)) return nullResult();
  if (s === "yes" || s === "y" || s === "si") return result<"yes" | "no" | "other">("yes", 1);
  if (s === "no") return result<"yes" | "no" | "other">("no", 1);
  return result<"yes" | "no" | "other">("other", 1, ["unparsed"]);
}

/** Exact `Yes` / `No` option only. Anything else is `unclear` (listed apart, per FH's metric). */
export function normalizeEmployed(raw: string): Normalized<"yes" | "no" | "unclear"> {
  const s = clean(raw);
  if (isNullWord(s)) return nullResult();
  if (s === "yes") return result<"yes" | "no" | "unclear">("yes", 1);
  if (s === "no") return result<"yes" | "no" | "unclear">("no", 1);
  return result<"yes" | "no" | "unclear">("unclear", 1, ["unparsed"]);
}

const FT_PT: Record<string, "ft" | "pt" | "not_working"> = {
  ft: "ft", "full time": "ft", "full-time": "ft", fulltime: "ft",
  pt: "pt", "part time": "pt", "part-time": "pt", parttime: "pt",
  "not working": "not_working",
};

/** `FT` / `PT` / `Not Working` options (and their spelled-out forms). Anything else is unparsed. */
export function normalizeFtPt(raw: string): Normalized<"ft" | "pt" | "not_working"> {
  const s = clean(raw);
  if (isNullWord(s)) return nullResult();
  const v = FT_PT[s];
  return v ? result(v, 1) : unparsed();
}

/** Free text (job title): trimmed, spaces collapsed, case kept. */
export function normalizeText(raw: string): Normalized<string> {
  const t = raw.replace(/\s+/g, " ").trim();
  if (isNullWord(t.toLowerCase())) return nullResult();
  return result(t, 1);
}

// ---------------------------------------------------------------------------------------------
// Employer
// ---------------------------------------------------------------------------------------------

/** Strip punctuation and a trailing Inc / LLC; compare whole names only. */
function employerKey(name: string): string {
  return clean(name)
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:\s+(?:inc|llc))+$/, "")
    .trim();
}

export function matchEmployer(raw: string, partners: readonly Partner[]): Normalized<{ employerId: number | null; text: string }> {
  const text = raw.replace(/\s+/g, " ").trim();
  if (isNullWord(text.toLowerCase())) return nullResult();
  const key = employerKey(text);
  const ids = [...new Set(partners.filter((p) => key !== "" && employerKey(p.name) === key).map((p) => p.id))];
  if (ids.length === 1) return result({ employerId: ids[0]!, text }, 1);
  if (ids.length > 1) return result({ employerId: null, text }, 0.5, ["low_confidence"]); // ambiguous: no link
  return result({ employerId: null, text }, 1); // free text; no fuzzy auto-link
}

// ---------------------------------------------------------------------------------------------
// Dispatch + legacy dry-run
// ---------------------------------------------------------------------------------------------

/**
 * Normalizer kind for a dictionary clean type. Covers every RW check-in block field
 * (date, employed, ft_pt, wage, employer, text, hours) plus yes_no; others → null.
 */
export function kindForClean(clean: CleanType): FieldKind | null {
  switch (clean) {
    case "wage":
    case "date":
    case "hours":
    case "yes_no":
    case "employed":
    case "employer":
    case "ft_pt":
    case "text":
      return clean;
    default:
      return null;
  }
}

export interface CellContext {
  today: string;
  checkinDate?: string;
  programStart?: string;
  partners?: readonly Partner[];
}

/** Run the normalizer for `kind`. Date context defaults the check-in date to `today`. */
export function normalizeCell(kind: FieldKind, raw: string, ctx: CellContext): Normalized<unknown> {
  switch (kind) {
    case "wage":
      return normalizeWage(raw);
    case "date": {
      const dctx: DateContext = { checkinDate: ctx.checkinDate ?? ctx.today, today: ctx.today };
      if (ctx.programStart) dctx.programStart = ctx.programStart;
      return normalizeDate(raw, dctx);
    }
    case "hours":
      return normalizeHours(raw);
    case "yes_no":
      return normalizeYesNo(raw);
    case "employed":
      return normalizeEmployed(raw);
    case "employer":
      return matchEmployer(raw, ctx.partners ?? []);
    case "ft_pt":
      return normalizeFtPt(raw);
    case "text":
      return normalizeText(raw);
  }
}

/**
 * Legacy dry-run (docs/data-layer.md §6): per field, counts of parsed / review / unparsed and the
 * record ids to fix by hand (review + unparsed). Empty cells are skipped (nothing to judge).
 * Fields appear in first-seen order. The output never holds a cell value.
 */
export function legacyDryRun(cells: readonly LegacyCell[], ctx: { today: string; partners: readonly Partner[] }): DryRunRow[] {
  const rows = new Map<string, DryRunRow>();
  for (const cell of cells) {
    if (cell.raw === null || cell.raw.trim() === "") continue;
    let row = rows.get(cell.fieldKey);
    if (!row) {
      row = { fieldKey: cell.fieldKey, parsed: 0, review: 0, unparsed: 0, recordIds: [] };
      rows.set(cell.fieldKey, row);
    }
    const cellCtx: CellContext = { today: ctx.today, partners: ctx.partners };
    if (cell.checkinDate) cellCtx.checkinDate = cell.checkinDate;
    if (cell.programStart) cellCtx.programStart = cell.programStart;
    const n = normalizeCell(cell.kind, cell.raw, cellCtx);
    if (n.reasons.includes("unparsed")) row.unparsed++;
    else if (n.needs_review) row.review++;
    else {
      row.parsed++;
      continue;
    }
    if (!row.recordIds.includes(cell.recordId)) row.recordIds.push(cell.recordId);
  }
  return [...rows.values()];
}
