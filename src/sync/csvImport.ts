/**
 * First load from their `Apprentice Dashboard` CSV export (0 API calls). Reads allow-listed
 * columns only (`APPRENTICE_FIELDS` names); every other column is dropped right after parsing
 * and never stored. See docs/data-layer.md §5a, §8.
 *
 * - Full `Name` is read; only the first word of its first line is stored.
 * - No `texts` grant is written: existing alumni get the consent ask (design §13).
 * - Legacy check-in blocks are not imported here (later plan, through the T15 rules).
 * - Re-import is a no-op: a phone already on an active channel is skipped as "exists".
 * - Errors and skip reasons never carry a cell value.
 */
import type { DatabaseSync } from "node:sqlite";
import { applyAirtableSignals } from "../compliance/consent.js";
import { APPRENTICE_FIELDS, OPTION_RULES } from "../config/airtableMap.js";
import { addChannel, findCohortByName, findPersonByNumber, insertCohort, insertPerson } from "../db/repos/people.js";
import { openTask } from "../db/repos/tasks.js";
import type { Lang } from "../db/types.js";
import { normalizeUsPhone } from "../util/phone.js";

/**
 * RFC 4180: quoted cells, `""` escapes, commas / newlines inside quotes, CRLF or LF. A leading
 * BOM is stripped. Blank lines are skipped. Throws on an unterminated quote.
 */
export function parseCsv(text: string): string[][] {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;

  const endRow = () => {
    row.push(cell);
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
    cell = "";
  };

  while (i < s.length) {
    const ch = s[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        cell += ch;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && s[i + 1] === "\n") {
      endRow();
      i++;
    } else if (ch === "\n" || ch === "\r") {
      endRow();
    } else {
      cell += ch;
    }
    i++;
  }
  if (inQuotes) throw new Error("parseCsv: unterminated quoted cell");
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

type ApprenticeColumn = (typeof APPRENTICE_FIELDS)[number]["name"];
const REQUIRED: readonly ApprenticeColumn[] = ["Name", "Phone Number", "Status", "End Date"];

/**
 * Import people from an `Apprentice Dashboard` CSV export. `skipped[].row` is the CSV record
 * number (header = 1). Throws if `Name`, `Phone Number`, `Status` or `End Date` is missing.
 */
export function importApprenticeCsv(
  db: DatabaseSync,
  csv: string,
  o: { at: string; defaultTz: string },
): { imported: number; skipped: { row: number; reason: string }[]; ignoredColumns: number } {
  const parsed = parseCsv(csv);
  const header = parsed[0] ?? [];

  // Header -> index, allow-listed names only. Everything else is dropped right here.
  const allowed = new Set<string>(APPRENTICE_FIELDS.map((f) => f.name));
  const col = new Map<ApprenticeColumn, number>();
  header.forEach((h, idx) => {
    const name = h.trim();
    if (allowed.has(name) && !col.has(name as ApprenticeColumn)) col.set(name as ApprenticeColumn, idx);
  });
  const ignoredColumns = header.length - col.size;
  for (const name of REQUIRED) {
    if (!col.has(name)) throw new Error(`importApprenticeCsv: missing column "${name}"`);
  }
  const rows: Partial<Record<ApprenticeColumn, string>>[] = parsed.slice(1).map((cells) => {
    const out: Partial<Record<ApprenticeColumn, string>> = {};
    for (const [name, idx] of col) out[name] = cells[idx] ?? "";
    return out;
  });
  parsed.length = 0; // drop the raw cells (incl. non-allow-listed columns) now

  const skipped: { row: number; reason: string }[] = [];
  let imported = 0;

  db.exec("SAVEPOINT csv_import");
  try {
    rows.forEach((r, i) => {
      const rowNo = i + 2;
      const e164 = normalizeUsPhone(r["Phone Number"] ?? "");
      if (!e164) return void skipped.push({ row: rowNo, reason: "bad phone" });
      if (findPersonByNumber(db, e164)) return void skipped.push({ row: rowNo, reason: "exists" });
      const firstName = firstWord(r.Name ?? "");
      if (!firstName) return void skipped.push({ row: rowNo, reason: "no name" });

      const lang = col.has("Languages") ? classifyLanguages(r.Languages ?? "") : { lang: "en" as Lang, supported: true };
      const cohortName = (r.Cohort ?? "").trim();
      const cohortId = cohortName ? (findCohortByName(db, cohortName) ?? insertCohort(db, { name: cohortName })) : undefined;
      const graduatedOn = parseEndDate(r["End Date"] ?? "");

      const personId = insertPerson(
        db,
        {
          firstName,
          lang: lang.lang,
          langSupported: lang.supported,
          tz: o.defaultTz,
          ...(cohortId !== undefined ? { cohortId } : {}),
          ...(graduatedOn ? { graduatedOn } : {}),
          programStatus: OPTION_RULES.graduateStatus.test((r.Status ?? "").trim()) ? "graduate" : "other",
        },
        o.at,
      );
      addChannel(db, personId, e164, o.at, { source: "airtable" });
      if (!lang.supported) {
        openTask(db, { personId, type: "system", priority: "low", note: "no supported language" }, o.at);
      }
      applyAirtableSignals(
        db,
        personId,
        { doNotContact: isChecked(r["Do Not Contact"]), hsaWaiver: isChecked(r["HSA Consent Waiver"]) },
        o.at,
      );
      imported++;
    });
    db.exec("RELEASE csv_import");
  } catch (err) {
    db.exec("ROLLBACK TO csv_import");
    db.exec("RELEASE csv_import");
    throw err;
  }

  return { imported, skipped, ignoredColumns };
}

/** First word of the first line; the rest of the name is never kept. */
function firstWord(name: string): string {
  return (name.split(/\r?\n/)[0] ?? "").trim().split(/\s+/)[0] ?? "";
}

/** Spanish only -> es; any English -> en; neither -> not supported (staff task). */
function classifyLanguages(cell: string): { lang: Lang; supported: boolean } {
  const es = OPTION_RULES.spanish.test(cell);
  const en = OPTION_RULES.english.test(cell);
  if (en) return { lang: "en", supported: true };
  if (es) return { lang: "es", supported: true };
  return { lang: "en", supported: false };
}

/** Airtable exports a ticked checkbox as "checked". */
function isChecked(cell: string | undefined): boolean {
  return /^(checked|true)$/i.test((cell ?? "").trim());
}

/** `M/D/YYYY` or `YYYY-MM-DD` -> 'YYYY-MM-DD'; anything else (or an impossible date) -> null. */
function parseEndDate(cell: string): string | null {
  const s = cell.trim();
  let y: number, m: number, d: number;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) {
    [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    return null;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}
