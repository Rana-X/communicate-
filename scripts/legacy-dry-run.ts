/**
 * Legacy dry-run (plan Task 15b, docs/data-layer.md §6). READ-ONLY: writes nothing anywhere.
 *
 *   npm run dry-run:legacy -- <export.csv> [--today YYYY-MM-DD] [--show-values]
 *   npm run dry-run:legacy -- [--today YYYY-MM-DD] [--show-values]      (Airtable, needs AIRTABLE_TOKEN + AIRTABLE_BASE_ID)
 *
 * Loads the RW fields of the four check-in blocks (`CHECKIN_BLOCKS`, allow-listed only; every
 * other column / field is dropped or never requested), runs the rules normalizer and prints, per
 * field, how many cells would be cleaned (parsed), sent to review, or left unparsed, the review
 * reasons, and the record ids (CSV: `row:N`, header = row 1) to fix by hand.
 *
 * Never prints a cell value, unless `--show-values`: then up to 10 example values per field of
 * cells that need review, for STRUCTURED kinds only (wage, date, hours, yes/no, employed, ft/pt).
 * Free text (job title, employer) is never printed.
 * Airtable mode makes only `schema` + `select` calls (guarded client; hard stop at MAX_CALLS).
 */
import { pathToFileURL } from "node:url";
import { CHECKIN_BLOCKS, PARTNER_FIELDS, THEIR_TABLES, type FieldSpec } from "../src/config/airtableMap.js";
import {
  kindForClean,
  legacyDryRun,
  normalizeCell,
  normalizeDate,
  type DryRunRow,
  type FieldKind,
  type LegacyCell,
  type Partner,
  type ReviewReason,
} from "../src/data/normalize.js";
import { localDate } from "../src/scheduler/quietHours.js";
import { parseCsv } from "../src/sync/csvImport.js";

/** RW block fields: the only fields this script ever looks at. */
export const RW_FIELDS: readonly FieldSpec[] = Object.values(CHECKIN_BLOCKS)
  .flatMap((b) => Object.values(b))
  .filter((f) => f.access === "RW");

/** Kinds whose example values may be shown with `--show-values` (no free text). */
const SHOWABLE: ReadonlySet<FieldKind> = new Set(["wage", "date", "hours", "yes_no", "employed", "ft_pt"]);
const MAX_EXAMPLES = 10;
const MAX_CALLS = 100;
const TZ = "America/Los_Angeles";

type RawRecord = { recordId: string; values: Map<string, string | null> };

/** The block's check-in date, only when it parses cleanly (used as date context). */
function blockDate(rec: RawRecord, milestone: string, today: string): string | undefined {
  const raw = rec.values.get(`${milestone}.date`);
  if (!raw) return undefined;
  const n = normalizeDate(raw, { checkinDate: today, today });
  return n.value && !n.needs_review ? n.value : undefined;
}

function toCells(records: readonly RawRecord[], today: string): LegacyCell[] {
  const cells: LegacyCell[] = [];
  for (const rec of records) {
    for (const spec of RW_FIELDS) {
      if (!rec.values.has(spec.key)) continue;
      const kind = kindForClean(spec.clean);
      if (!kind) continue;
      const cell: LegacyCell = { recordId: rec.recordId, fieldKey: spec.key, kind, raw: rec.values.get(spec.key) ?? null };
      const d = spec.milestone ? blockDate(rec, spec.milestone, today) : undefined;
      if (d && kind === "date") cell.checkinDate = d;
      cells.push(cell);
    }
  }
  return cells;
}

/**
 * CSV export of `Apprentice Dashboard` → legacy cells. Only RW block columns are kept (matched by
 * exact field name, then trimmed name); all other columns are dropped right after parsing.
 */
export function cellsFromCsv(csv: string, today: string): { cells: LegacyCell[]; rows: number; found: string[] } {
  const parsed = parseCsv(csv);
  const header = parsed[0] ?? [];
  const col = new Map<string, number>();
  for (const spec of RW_FIELDS) {
    let idx = header.indexOf(spec.name);
    if (idx < 0) idx = header.findIndex((h) => h.trim() === spec.name.trim());
    if (idx >= 0) col.set(spec.key, idx);
  }
  const records: RawRecord[] = parsed.slice(1).map((cells, i) => {
    const values = new Map<string, string | null>();
    for (const [key, idx] of col) values.set(key, cells[idx] ?? null);
    return { recordId: `row:${i + 2}`, values };
  });
  const rows = records.length;
  parsed.length = 0; // drop raw cells, incl. non-allow-listed columns
  return { cells: toCells(records, today), rows, found: [...col.keys()] };
}

/** Airtable cell (any JSON) → string for the normalizer, or null. Never logged. */
function cellText(v: unknown, spec: FieldSpec): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return String(v);
  if (typeof v === "string") {
    if (spec.type === "dateTime" && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? v : localDate(d, TZ);
    }
    return v;
  }
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string").join(", ") || null;
  return null;
}

/** Airtable records (keys = field ids) → legacy cells. `ids` maps dictionary key → live field id. */
export function cellsFromRecords(
  records: readonly { id: string; fields: Record<string, unknown> }[],
  ids: Record<string, string>,
  today: string,
): LegacyCell[] {
  const raw: RawRecord[] = records.map((r) => {
    const values = new Map<string, string | null>();
    for (const spec of RW_FIELDS) {
      const id = ids[spec.key];
      if (id) values.set(spec.key, cellText(r.fields[id], spec));
    }
    return { recordId: r.id, values };
  });
  return toCells(raw, today);
}

/** Printable report. Holds counts, reasons and record ids; raw values only with `showValues`. */
export function report(
  cells: readonly LegacyCell[],
  ctx: { today: string; partners: readonly Partner[]; showValues?: boolean },
): string[] {
  const rows: DryRunRow[] = legacyDryRun(cells, ctx);
  const reasons = new Map<string, Map<ReviewReason, number>>();
  const examples = new Map<string, Set<string>>();
  const total = new Map<ReviewReason, number>();
  for (const c of cells) {
    if (c.raw === null || c.raw.trim() === "") continue;
    const n = normalizeCell(c.kind, c.raw, { today: ctx.today, partners: ctx.partners, ...(c.checkinDate ? { checkinDate: c.checkinDate } : {}) });
    if (!n.needs_review && !n.reasons.includes("unparsed")) continue;
    const per = reasons.get(c.fieldKey) ?? new Map<ReviewReason, number>();
    reasons.set(c.fieldKey, per);
    for (const r of n.reasons) {
      per.set(r, (per.get(r) ?? 0) + 1);
      total.set(r, (total.get(r) ?? 0) + 1);
    }
    if (ctx.showValues && SHOWABLE.has(c.kind)) {
      const ex = examples.get(c.fieldKey) ?? new Set<string>();
      examples.set(c.fieldKey, ex);
      if (ex.size < MAX_EXAMPLES) ex.add(c.raw.trim());
    }
  }
  const fmt = (m: Map<ReviewReason, number> | undefined) =>
    m && m.size ? [...m].map(([r, n]) => `${r} ${n}`).join(", ") : "-";

  const out: string[] = [];
  const sum = { parsed: 0, review: 0, unparsed: 0 };
  for (const row of rows) {
    sum.parsed += row.parsed;
    sum.review += row.review;
    sum.unparsed += row.unparsed;
    out.push(`${row.fieldKey} parsed ${row.parsed} review ${row.review} unparsed ${row.unparsed}`);
    if (row.review + row.unparsed > 0) {
      out.push(`  reasons: ${fmt(reasons.get(row.fieldKey))}`);
      out.push(`  fix: ${row.recordIds.join(", ")}`);
    }
    const ex = examples.get(row.fieldKey);
    if (ex?.size) out.push(`  examples: ${[...ex].map((v) => JSON.stringify(v)).join(" | ")}`);
  }
  out.push(`TOTAL parsed ${sum.parsed} review ${sum.review} unparsed ${sum.unparsed}`);
  out.push(`review reasons: ${fmt(total)}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

async function main(argv: string[]): Promise<void> {
  const args = argv.filter((a) => a !== "--");
  const showValues = args.includes("--show-values");
  const todayIdx = args.indexOf("--today");
  const today = todayIdx >= 0 ? (args[todayIdx + 1] ?? "") : localDate(new Date(), process.env.DEFAULT_TZ || TZ);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("--today must be YYYY-MM-DD");
  const file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--today");

  console.log(`legacy dry-run: READ-ONLY, nothing is written. today=${today}${showValues ? " (--show-values: structured examples shown)" : ""}`);

  let cells: LegacyCell[];
  let partners: Partner[] = [];
  if (file) {
    const { readFileSync } = await import("node:fs");
    const r = cellsFromCsv(readFileSync(file, "utf8"), today);
    const missing = RW_FIELDS.filter((f) => !r.found.includes(f.key)).map((f) => f.key);
    console.log(`source: csv rows=${r.rows} fields=${r.found.length}/${RW_FIELDS.length}`);
    if (missing.length) console.log(`missing columns: ${missing.join(", ")}`);
    console.log("partners: none in CSV mode (employer cells are judged without the partner list)");
    cells = r.cells;
  } else {
    await import("dotenv/config");
    const { env } = await import("../src/config/env.js");
    if (!env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) {
      throw new Error("usage: npm run dry-run:legacy -- <export.csv>   (or set AIRTABLE_TOKEN + AIRTABLE_BASE_ID)");
    }
    const { airtableLibClient } = await import("../src/sync/airtable.js");
    const { resolveFieldIds, assertAllowed } = await import("../src/config/airtableMap.js");
    let calls = 0;
    const beforeCall = () => {
      if (++calls > MAX_CALLS) throw new Error(`dry-run stopped: more than ${MAX_CALLS} Airtable calls`);
    };
    const probe = airtableLibClient(env.AIRTABLE_TOKEN, env.AIRTABLE_BASE_ID, { beforeCall });
    const resolved = resolveFieldIds(await probe.schema());
    const client = airtableLibClient(env.AIRTABLE_TOKEN, env.AIRTABLE_BASE_ID, { resolved, beforeCall });
    const table = resolved.ids["table.apprentices"] ?? THEIR_TABLES.apprentices.id;
    const fieldIds = RW_FIELDS.map((f) => resolved.ids[f.key]).filter((x): x is string => !!x);
    assertAllowed(fieldIds, "read", resolved);
    const paused = resolved.paused.filter((p) => RW_FIELDS.some((f) => f.key === p.key));
    if (paused.length) console.log(`paused fields: ${paused.map((p) => `${p.key} (${p.reason})`).join(", ")}`);
    const records = await client.select(table, { fieldIds });
    const partnerId = resolved.ids[PARTNER_FIELDS[0].key];
    if (partnerId) {
      const pt = resolved.ids["table.partners"] ?? THEIR_TABLES.partners.id;
      const prs = await client.select(pt, { fieldIds: [partnerId] });
      partners = prs
        .map((p, i) => ({ id: i + 1, name: String(p.fields[partnerId] ?? "").split("\n")[0]!.trim() }))
        .filter((p) => p.name);
    }
    console.log(`source: airtable records=${records.length} fields=${fieldIds.length}/${RW_FIELDS.length} partners=${partners.length} calls=${calls}`);
    cells = cellsFromRecords(records, resolved.ids, today);
  }

  for (const line of report(cells, { today, partners, showValues })) console.log(line);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    // Errors name a field id / code, never a value.
    console.error(err instanceof Error ? err.message : "dry-run failed");
    process.exitCode = 1;
  });
}
