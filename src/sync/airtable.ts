/**
 * The one module that talks to Airtable. airtable.js + Bottleneck (5 req/s per base) + monthly
 * call budget. 429 => airtable.js backs off and retries. Every page of a list and every batch
 * of 10 records is one call: count them in sync_state ('airtable_calls:YYYY-MM', UTC) and stop
 * at AIRTABLE_MONTHLY_CALL_BUDGET. `typecast` off (one fenced exception: docs/data-layer.md §1).
 * Never logs a request or response body; errors carry the Airtable error code only.
 * Pushes `Bot· Check-ins` (docs/data-layer.md §3). Write-back: plan Task 16.
 *
 * Privacy guard (docs/data-layer.md §9): `guardClient` wraps the real client and checks every
 * request (`fields[]`, table, formula, typecast) and every response's field keys with
 * `assertAllowed` before anything leaves or enters this module.
 */
import Airtable from "airtable";
import Bottleneck from "bottleneck";
import type { DatabaseSync } from "node:sqlite";
import {
  assertAllowed,
  BOT_CHECKINS,
  CHECKIN_BLOCKS,
  resolveFieldIds,
  type ResolvedFields,
  type SchemaSnapshot,
} from "../config/airtableMap.js";
import { summaryLine } from "../data/summary.js";
import { getCheckin } from "../db/repos/checkins.js";
import { getPerson } from "../db/repos/people.js";
import { getState, incrCounter, setState } from "../db/repos/syncState.js";
import { listTasks, openTask } from "../db/repos/tasks.js";
import type { CheckinRow, ReviewReason } from "../db/types.js";
import type { CheckinMilestone } from "../fsm/states.js";
import { localDate } from "../scheduler/quietHours.js";
import type { Clock } from "../util/clock.js";
import { ack, fail, takeDue } from "./outbox.js";

/** Keys of `fields` are FIELD IDS (returnFieldsByFieldId). */
export interface AirtableRecord {
  id: string;
  fields: Record<string, unknown>;
  /** Record metadata (e.g. the follow-up form's answer date). Not a field. */
  createdTime?: string;
}

export interface AirtableClient {
  schema(): Promise<SchemaSnapshot>;
  select(tableId: string, o: { fieldIds: string[]; filterByFormula?: string; recordIds?: string[] }): Promise<AirtableRecord[]>;
  create(tableId: string, rows: { fields: Record<string, unknown> }[], o: { typecast: false }): Promise<string[]>;
  /** typecast true ONLY from Task 16's open_select request (enforced by guardClient). */
  update(tableId: string, rows: AirtableRecord[], o: { typecast: boolean }): Promise<void>;
}

/** TODO(FH, data-layer §11 Q7): full-time threshold. */
export const FULL_TIME_HOURS_PER_WEEK = 30;

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

const API = "https://api.airtable.com";

/**
 * Real client: airtable.js requests, one at a time, >= 200 ms apart (5 req/s per base),
 * wrapped in `guardClient`. Without `o.resolved` the guard resolves the live schema on first use.
 * `o.beforeCall` runs before every HTTP call (pages included); throw from it to stop (budget).
 */
export function airtableLibClient(
  token: string,
  baseId: string,
  o: { resolved?: ResolvedFields; beforeCall?: () => void } = {},
): AirtableClient {
  const base = new Airtable({ apiKey: token }).base(baseId);
  const limiter = new Bottleneck({ minTime: 200, maxConcurrent: 1 });

  const request = <T>(method: string, label: string, run: () => Promise<T>): Promise<T> =>
    limiter.schedule(async () => {
      o.beforeCall?.();
      try {
        return await run();
      } catch (err) {
        throw sanitized(method, label, err);
      }
    });

  const api = (method: "GET" | "POST" | "PATCH", tableId: string, opts: { qs?: Record<string, unknown>; body?: unknown }) =>
    request(method, "records", async () => {
      const r = await base.makeRequest({
        method,
        path: `/${encodeURIComponent(tableId)}`,
        ...(opts.qs ? { qs: opts.qs } : {}),
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      });
      return r.body as { records?: { id: string; fields?: Record<string, unknown>; createdTime?: string }[]; offset?: string };
    });

  const raw: AirtableClient = {
    async schema() {
      const body = await request("GET", "schema", async () => {
        const res = await fetch(`${API}/v0/meta/bases/${encodeURIComponent(baseId)}/tables`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw Object.assign(new Error("schema"), { statusCode: res.status, error: "SCHEMA_READ_FAILED" });
        return (await res.json()) as SchemaSnapshot;
      });
      // Keep ids, names and types only (select choices and descriptions are dropped).
      return {
        tables: body.tables.map((t) => ({
          id: t.id,
          name: t.name,
          fields: t.fields.map((f) => ({ id: f.id, name: f.name, type: f.type })),
        })),
      };
    },

    async select(tableId, q) {
      const out: AirtableRecord[] = [];
      let offset: string | undefined;
      do {
        const body = await api("GET", tableId, {
          qs: {
            fields: q.fieldIds,
            returnFieldsByFieldId: true,
            pageSize: 100,
            ...(q.filterByFormula ? { filterByFormula: q.filterByFormula } : {}),
            ...(offset ? { offset } : {}),
          },
        });
        for (const r of body.records ?? []) {
          out.push({ id: r.id, fields: r.fields ?? {}, ...(r.createdTime ? { createdTime: r.createdTime } : {}) });
        }
        offset = body.offset;
      } while (offset);
      return out;
    },

    async create(tableId, rows, c) {
      const body = await api("POST", tableId, { body: { records: rows, typecast: c.typecast, returnFieldsByFieldId: true } });
      const recs = body.records ?? [];
      checkResponseKeys(recs);
      return recs.map((r) => r.id);
    },

    async update(tableId, rows, c) {
      const body = await api("PATCH", tableId, {
        body: { records: rows.map((r) => ({ id: r.id, fields: r.fields })), typecast: c.typecast, returnFieldsByFieldId: true },
      });
      checkResponseKeys(body.records ?? []);
      // The response holds the whole record: dropped here, never logged.
    },
  };

  let resolved = o.resolved;
  const guarded = guardClient(raw, { getResolved: () => resolved, setResolved: (r) => (resolved = r) });
  function checkResponseKeys(recs: { fields?: Record<string, unknown> }[]) {
    if (!resolved) return;
    for (const r of recs) assertAllowed(Object.keys(r.fields ?? {}), "read", resolved);
  }
  return guarded;
}

/** Error code + status only: Airtable messages can quote a cell value. */
function sanitized(method: string, label: string, err: unknown): Error {
  const e = err as { error?: unknown; statusCode?: unknown };
  const code = typeof e?.error === "string" && /^[A-Z_]+$/.test(e.error) ? e.error : "ERROR";
  const status = typeof e?.statusCode === "number" ? e.statusCode : "?";
  return new Error(`airtable ${method} ${label} failed: ${code} (${status})`);
}

const RECORD_ID = /^rec[A-Za-z0-9]{14}$/;

/**
 * Wrap a client so it cannot request, write or accept a field outside the allow-list.
 * - select: non-empty `fieldIds`, all allowed for read; table must be one we read; formula may
 *   not reference fields (no `{…}`, no bare names): field references in a filter could probe
 *   denied fields. `recordIds` become a RECORD_ID() formula. Response keys must be requested.
 * - create: `Bot· Check-ins` only, write-allowed fields only, typecast false.
 * - update: `Bot· Check-ins` or `Apprentice Dashboard`, write-allowed fields only. typecast true
 *   only when every field is an `open_select` block field (docs/data-layer.md §1).
 * Without a resolved map it resolves the inner client's live schema once.
 */
export function guardClient(
  inner: AirtableClient,
  o: {
    resolved?: ResolvedFields;
    getResolved?: () => ResolvedFields | undefined;
    setResolved?: (r: ResolvedFields) => void;
  } = {},
): AirtableClient {
  let cached = o.resolved;
  const current = async (): Promise<ResolvedFields> => {
    const r = o.getResolved?.() ?? cached;
    if (r) return r;
    const fresh = resolveFieldIds(await inner.schema());
    cached = fresh;
    o.setResolved?.(fresh);
    return fresh;
  };
  const openSelect = new Set(
    Object.values(CHECKIN_BLOCKS)
      .flatMap((b) => Object.values(b))
      .filter((f) => f.write === "open_select")
      .map((f) => f.key),
  );

  return {
    schema: () => inner.schema(),

    async select(tableId, q) {
      const r = await current();
      const readable = ["table.apprentices", "table.partners", "table.followups", "table.bot"].map((k) => r.ids[k]);
      if (!readable.includes(tableId)) throw new Error("table not allowed");
      if (q.fieldIds.length === 0) throw new Error("select: fieldIds must not be empty");
      assertAllowed(q.fieldIds, "read", r);
      const formulas: string[] = [];
      if (q.filterByFormula !== undefined) {
        assertSafeFormula(q.filterByFormula);
        formulas.push(q.filterByFormula);
      }
      if (q.recordIds !== undefined) {
        for (const id of q.recordIds) if (!RECORD_ID.test(id)) throw new Error("select: malformed record id");
        formulas.push(`OR(${q.recordIds.map((id) => `RECORD_ID()='${id}'`).join(",")})`);
      }
      const filterByFormula = formulas.length > 1 ? `AND(${formulas.join(",")})` : formulas[0];
      const recs = await inner.select(tableId, { fieldIds: q.fieldIds, ...(filterByFormula ? { filterByFormula } : {}) });
      const requested = new Set(q.fieldIds);
      for (const rec of recs) {
        const keys = Object.keys(rec.fields);
        assertAllowed(keys, "read", r);
        for (const k of keys) if (!requested.has(k)) throw new Error(`field not allowed: ${k}`);
      }
      return recs;
    },

    async create(tableId, rows, c) {
      const r = await current();
      if (!r.ids["table.bot"] || tableId !== r.ids["table.bot"]) throw new Error("create: Bot· Check-ins only");
      if (c.typecast !== false) throw new Error("create: typecast must be false");
      for (const row of rows) assertAllowed(Object.keys(row.fields), "write", r);
      return inner.create(tableId, rows, { typecast: false });
    },

    async update(tableId, rows, c) {
      const r = await current();
      const writable = [r.ids["table.bot"], r.ids["table.apprentices"]].filter(Boolean);
      if (!writable.includes(tableId)) throw new Error("update: table not allowed");
      for (const row of rows) {
        if (!RECORD_ID.test(row.id)) throw new Error("update: malformed record id");
        assertAllowed(Object.keys(row.fields), "write", r);
      }
      if (c.typecast) {
        const allowed = new Set([...openSelect].map((k) => r.ids[k]).filter(Boolean));
        const ok =
          tableId === r.ids["table.apprentices"] &&
          rows.every((row) => Object.keys(row.fields).length > 0 && Object.keys(row.fields).every((k) => allowed.has(k)));
        if (!ok) throw new Error("update: typecast only for open_select fields");
      }
      return inner.update(tableId, rows, { typecast: c.typecast });
    },
  };
}

/**
 * A filter may use functions, literals and operators only. Field references (`{Name}` or a bare
 * name like `Barrier`) are refused: a filter on a denied field leaks it through which records
 * come back.
 */
function assertSafeFormula(formula: string): void {
  const noStrings = formula.replace(/'[^'\\]*'|"[^"\\]*"/g, "''");
  if (/[{}'"]/.test(noStrings.replace(/''/g, ""))) throw new Error("filter formula: field references are not allowed");
  const noCalls = noStrings.replace(/\b[A-Z_][A-Z0-9_]*\s*\(/g, "(");
  if (/[A-Za-z_]/.test(noCalls)) throw new Error("filter formula: field references are not allowed");
}

// ---------------------------------------------------------------------------------------------
// Bot· Check-ins row
// ---------------------------------------------------------------------------------------------

type BotKey = keyof typeof BOT_CHECKINS.fields;
const C = BOT_CHECKINS.choices;

/**
 * One `Bot· Check-ins` row, keyed by resolved field id (unresolved fields are left out).
 * Unset values are null so an update clears them; `Apprentice` is omitted when the person has
 * no Airtable record. Never: phone, message text, needs-help detail, consent wording,
 * case_mgr_org, `Staff:` columns, `Decision`, `Write-back`, `Written back on`.
 */
export function checkinRow(db: DatabaseSync, checkinId: number, resolved: ResolvedFields): Record<string, unknown> {
  const c = getCheckin(db, checkinId);
  if (!c) throw new Error(`checkinRow: no checkin ${checkinId}`);
  if (c.milestone === "pulse") throw new Error(`checkinRow: pulse check-ins are not pushed`);
  const p = getPerson(db, c.person_id);
  if (!p) throw new Error(`checkinRow: no person for checkin ${checkinId}`);
  const milestone: CheckinMilestone = c.milestone;

  const answeredOn = c.answered_at ? localDate(toInstant(c.answered_at), p.tz) : null;
  const employer =
    c.employer_text ??
    (c.employer_id !== null
      ? ((db.prepare("SELECT name FROM employers WHERE id = ?").get(c.employer_id) as { name: string } | undefined)?.name ?? null)
      : null);
  const reasons = parseReasons(c.review_reasons);
  const hours = c.hours_per_week === null ? null : Math.round(c.hours_per_week * 10) / 10;

  const out: Record<string, unknown> = {};
  const put = (key: BotKey, value: unknown) => {
    const id = resolved.ids[`bot.${key}`];
    if (id) out[id] = value;
  };

  put("checkIn", `${p.first_name} · ${C.milestone[milestone]} · ${c.due_on.slice(0, 7)}`);
  if (p.airtable_id) put("apprentice", [p.airtable_id]);
  put("milestone", C.milestone[milestone]);
  put("dueOn", c.due_on);
  put("status", p.status === "opted_out" || p.status === "do_not_contact" ? C.status.opted_out : C.status[c.status]);
  put("answeredOn", answeredOn);
  put("employed", c.employed ? C.yesNoUnclear[c.employed] : null);
  put("employer", employer);
  put("employerIsPartner", c.employer_id !== null);
  put("jobTitle", c.job_title);
  put("wagePerHour", c.wage_cents === null ? null : Math.round(c.wage_cents) / 100);
  put("payBasis", c.pay_basis ? C.payBasis[c.pay_basis] : null);
  put("hoursPerWeek", hours);
  put("ftPt", ftPt(c, hours));
  put("jobStartDate", c.job_started_on);
  put("sameEmployer", c.same_employer === 1 ? C.yesNoUnknown.yes : c.same_employer === 0 ? C.yesNoUnknown.no : C.yesNoUnknown.unknown);
  put("source", c.source === "text" ? C.source.text : c.source === "staff" ? C.source.staff : null);
  put("confidence", c.confidence === null ? null : Math.round(c.confidence * 100) / 100);
  put("needsReview", c.needs_review === 1);
  put("reviewReasons", reasons.map((r) => C.reviewReasons[r]));
  put(
    "summary",
    summaryLine({
      milestone,
      employed: c.employed,
      jobTitle: c.job_title,
      employerIsPartner: c.employer_id !== null,
      wageCents: c.wage_cents,
      payBasis: c.pay_basis,
      payAmountCents: c.pay_amount_cents,
      hoursPerWeek: hours,
      answeredOn,
      confidence: c.confidence,
      needsReview: c.needs_review === 1,
    }),
  );
  return out;
}

function ftPt(c: CheckinRow, hours: number | null): string | null {
  if (c.ft_pt) return C.ftPt[c.ft_pt];
  if (hours !== null && hours > 0) return hours >= FULL_TIME_HOURS_PER_WEEK ? C.ftPt.ft : C.ftPt.pt;
  if (c.employed === "no") return C.ftPt.not_working;
  return null;
}

function parseReasons(json: string): ReviewReason[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((r): r is ReviewReason => typeof r === "string" && r in C.reviewReasons) : [];
  } catch {
    return [];
  }
}

/** ISO instant, or SQLite datetime('now') text ('YYYY-MM-DD HH:MM:SS', UTC). */
function toInstant(s: string): Date {
  return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}Z` : s);
}

// ---------------------------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------------------------

const BATCH = 10;
const RETRY_MS = 30 * 60_000;
const NOTE_BUDGET = "Airtable monthly budget reached";
const NOTE_NO_TABLE = "Bot· Check-ins table not found";
const NOTE_FAILED = "Airtable push failed";

/** True when no push has run yet, or the last one was at least `intervalMin` minutes ago. */
export function isPushDue(db: DatabaseSync, now: Date, intervalMin: number): boolean {
  const last = getState(db, "airtable_last_push");
  return !last || now.getTime() - Date.parse(last) >= intervalMin * 60_000;
}

/**
 * Push queued check-ins to `Bot· Check-ins`: creates (no airtable_id yet) and updates, 10 per
 * call, typecast off. Before each call: budget check on 'airtable_calls:<UTC YYYY-MM>'; at the
 * limit, one urgent `sync_error` task and `stopped: true` (rows stay queued). A failed call
 * holds its rows for a retry and opens one `sync_error` task. Legacy and pulse rows are not
 * the bot's and are dropped from the queue. Records 'airtable_last_push'.
 */
export async function pushCheckins(d: {
  db: DatabaseSync;
  client: AirtableClient;
  clock: Clock;
  monthlyBudget: number;
  resolved: ResolvedFields;
}): Promise<{ created: number; updated: number; calls: number; stopped: boolean }> {
  const { db, client, resolved } = d;
  const now = d.clock.now();
  const nowIso = now.toISOString();
  const result = { created: 0, updated: 0, calls: 0, stopped: false };
  setState(db, "airtable_last_push", nowIso);

  const queued = takeDue(db, "airtable", nowIso, 50).filter((r) => r.table_name === "checkins");
  type Item = { outboxId: number; checkinId: number; airtableId: string | null; fields: Record<string, unknown> };
  const creates: Item[] = [];
  const updates: Item[] = [];
  for (const q of queued) {
    const c = getCheckin(db, q.row_id);
    if (!c || c.milestone === "pulse" || c.source === "legacy") {
      ack(db, q.id);
      continue;
    }
    (c.airtable_id ? updates : creates).push({ outboxId: q.id, checkinId: c.id, airtableId: c.airtable_id, fields: {} });
  }
  if (creates.length + updates.length === 0) return result;

  const tableId = resolved.ids["table.bot"];
  if (!tableId || !resolved.ids["bot.checkIn"]) {
    staffAlert(db, NOTE_NO_TABLE, nowIso);
    return { ...result, stopped: true };
  }

  const counter = `airtable_calls:${nowIso.slice(0, 7)}`;
  const batches: { kind: "create" | "update"; items: Item[] }[] = [];
  for (let i = 0; i < creates.length; i += BATCH) batches.push({ kind: "create", items: creates.slice(i, i + BATCH) });
  for (let i = 0; i < updates.length; i += BATCH) batches.push({ kind: "update", items: updates.slice(i, i + BATCH) });

  for (const batch of batches) {
    if (Number(getState(db, counter) ?? "0") + 1 > d.monthlyBudget) {
      staffAlert(db, NOTE_BUDGET, nowIso);
      return { ...result, stopped: true };
    }
    try {
      for (const it of batch.items) {
        it.fields = checkinRow(db, it.checkinId, resolved);
        assertAllowed(Object.keys(it.fields), "write", resolved);
      }
    } catch (err) {
      holdForRetry(db, batch.items, err, now);
      staffAlert(db, NOTE_FAILED, nowIso);
      return result;
    }

    incrCounter(db, counter);
    result.calls++;
    try {
      if (batch.kind === "create") {
        const ids = await client.create(tableId, batch.items.map((it) => ({ fields: it.fields })), { typecast: false });
        if (ids.length !== batch.items.length) throw new Error("create: record count mismatch");
        batch.items.forEach((it, i) => {
          db.prepare("UPDATE checkins SET airtable_id = ? WHERE id = ?").run(ids[i]!, it.checkinId);
        });
        result.created += batch.items.length;
      } else {
        await client.update(
          tableId,
          batch.items.map((it) => ({ id: it.airtableId!, fields: it.fields })),
          { typecast: false },
        );
        result.updated += batch.items.length;
      }
    } catch (err) {
      holdForRetry(db, batch.items, err, now);
      staffAlert(db, NOTE_FAILED, nowIso);
      return result;
    }
    // A row changed while the call was in flight stays queued for the next push.
    for (const it of batch.items) {
      if (JSON.stringify(checkinRow(db, it.checkinId, resolved)) === JSON.stringify(it.fields)) ack(db, it.outboxId);
    }
  }
  return result;
}

function holdForRetry(db: DatabaseSync, items: { outboxId: number }[], err: unknown, now: Date): void {
  const msg = (err instanceof Error ? err.message : "error").slice(0, 200);
  const next = new Date(now.getTime() + RETRY_MS).toISOString();
  for (const it of items) fail(db, it.outboxId, msg, next);
}

/** One open person-less sync_error task per note (openTask does not dedupe person-less tasks). */
function staffAlert(db: DatabaseSync, note: string, at: string): void {
  if (listTasks(db, { status: "open", type: "sync_error" }).some((t) => t.person_id === null && t.note === note)) return;
  openTask(db, { personId: null, type: "sync_error", priority: "urgent", note }, at);
}
