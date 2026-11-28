import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { findPersonByNumber, primaryChannel } from "../../src/db/repos/people.js";
import { listTasks } from "../../src/db/repos/tasks.js";
import { importApprenticeCsv, parseCsv } from "../../src/sync/csvImport.js";
import { T0, testDb } from "../helpers/db.js";

const o = { at: T0, defaultTz: "America/Los_Angeles" };

/** Build a CSV from rows of cells (quotes every cell). */
const csv = (rows: string[][]) => rows.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(",")).join("\r\n") + "\r\n";

const HEADER = ["Name", "Status", "Cohort", "End Date", "Phone Number", "Languages", "Do Not Contact", "HSA Consent Waiver"];

function row(p: Partial<Record<(typeof HEADER)[number], string>>): string[] {
  const d: Record<string, string> = {
    Name: "Ana Ruiz",
    Status: "Graduated",
    Cohort: "Fall 2026",
    "End Date": "9/1/2026",
    "Phone Number": "(415) 555-0101",
    Languages: "English",
    "Do Not Contact": "",
    "HSA Consent Waiver": "",
    ...p,
  };
  return HEADER.map((h) => d[h]!);
}

const allRowsJson = (db: DatabaseSync) => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join("\n");
};

describe("parseCsv", () => {
  it("parses quotes, embedded commas/newlines, CRLF and a BOM", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","line1\nline2"\r\n')).toEqual([["a", "b"], ["x, y", "line1\nline2"]]);
  });

  it('unescapes "" and handles empty cells, LF endings and no trailing newline', () => {
    expect(parseCsv('a,"say ""hi""",,\nb,c,d,e')).toEqual([
      ["a", 'say "hi"', "", ""],
      ["b", "c", "d", "e"],
    ]);
  });

  it("skips blank lines", () => {
    expect(parseCsv("a,b\r\n\r\nc,d\r\n\r\n")).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("throws on an unterminated quote", () => {
    expect(() => parseCsv('a,"open\n')).toThrow(/unterminated/i);
  });
});

describe("importApprenticeCsv", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = testDb();
  });

  it("reads only allow-listed columns: a Case Notes marker never reaches the DB", () => {
    const text = csv([
      [...HEADER, "Case Notes"],
      [...row({}), "ZZ-MARKER-1"],
    ]);
    const r = importApprenticeCsv(db, text, o);
    expect(r).toEqual({ imported: 1, skipped: [], ignoredColumns: 1 });
    expect(allRowsJson(db)).not.toContain("ZZ-MARKER-1");
  });

  it("stores the first word of the first line of Name only", () => {
    importApprenticeCsv(db, csv([HEADER, row({ Name: "Maria José Lopez\nsecond" })]), o);
    const p = findPersonByNumber(db, "+14155550101")!;
    expect(p.first_name).toBe("Maria");
    expect(allRowsJson(db)).not.toContain("Lopez");
    expect(allRowsJson(db)).not.toContain("José");
  });

  it("imports End Date, Status and cohort; non-graduates are 'other'", () => {
    importApprenticeCsv(
      db,
      csv([
        HEADER,
        row({}),
        row({ "Phone Number": "4155550102", Status: "Exited", "End Date": "2026-10-15", Cohort: "Fall 2026" }),
        row({ "Phone Number": "4155550103", "End Date": "", Cohort: "  Spring 2027 " }),
      ]),
      o,
    );
    const a = findPersonByNumber(db, "+14155550101")!;
    const b = findPersonByNumber(db, "+14155550102")!;
    const c = findPersonByNumber(db, "+14155550103")!;
    expect(a).toMatchObject({ program_status: "graduate", graduated_on: "2026-09-01", tz: "America/Los_Angeles", status: "active" });
    expect(b).toMatchObject({ program_status: "other", graduated_on: "2026-10-15" });
    expect(c.graduated_on).toBeNull();
    expect(a.cohort_id).toBe(b.cohort_id);
    const cohorts = db.prepare("SELECT name FROM cohorts ORDER BY id").all() as { name: string }[];
    expect(cohorts.map((x) => x.name)).toEqual(["Fall 2026", "Spring 2027"]);
  });

  it("maps Do Not Contact and HSA Consent Waiver", () => {
    importApprenticeCsv(
      db,
      csv([HEADER, row({ "Do Not Contact": "checked" }), row({ "Phone Number": "4155550102", "HSA Consent Waiver": "checked" })]),
      o,
    );
    const dnc = findPersonByNumber(db, "+14155550101")!;
    const waiver = findPersonByNumber(db, "+14155550102")!;
    expect(dnc.status).toBe("do_not_contact");
    expect(waiver.status).toBe("active");
    const fs = db.prepare("SELECT person_id, granted, source FROM consent_events WHERE type = 'funder_share'").all();
    expect(fs).toEqual([{ person_id: waiver.id, granted: 1, source: "hsa_waiver" }]);
  });

  it("Spanish only -> es; English + Spanish -> en; neither -> lang_supported 0 + one task", () => {
    importApprenticeCsv(
      db,
      csv([
        HEADER,
        row({ Languages: "Spanish" }),
        row({ "Phone Number": "4155550102", Languages: "English, Spanish" }),
        row({ "Phone Number": "4155550103", Languages: "Cantonese" }),
      ]),
      o,
    );
    expect(findPersonByNumber(db, "+14155550101")).toMatchObject({ lang: "es", lang_supported: 1 });
    expect(findPersonByNumber(db, "+14155550102")).toMatchObject({ lang: "en", lang_supported: 1 });
    const neither = findPersonByNumber(db, "+14155550103")!;
    expect(neither.lang_supported).toBe(0);
    const tasks = listTasks(db, { status: "open" });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ person_id: neither.id, type: "system", priority: "low", note: "no supported language" });
  });

  it("normalizes phones and skips bad rows with a reason", () => {
    const r = importApprenticeCsv(
      db,
      csv([HEADER, row({}), row({ "Phone Number": "" }), row({ "Phone Number": "555-0101" })]),
      o,
    );
    expect(r.imported).toBe(1);
    expect(r.skipped).toEqual([
      { row: 3, reason: "bad phone" },
      { row: 4, reason: "bad phone" },
    ]);
    const p = findPersonByNumber(db, "+14155550101")!;
    expect(primaryChannel(db, p.id)).toMatchObject({ e164: "+14155550101", active: 1 });
  });

  it("re-importing the same file creates nothing and writes no texts grant", () => {
    const text = csv([HEADER, row({}), row({ "Phone Number": "4155550102", "HSA Consent Waiver": "checked" })]);
    expect(importApprenticeCsv(db, text, o).imported).toBe(2);
    const before = allRowsJson(db);
    const again = importApprenticeCsv(db, text, o);
    expect(again.imported).toBe(0);
    expect(again.skipped).toEqual([
      { row: 2, reason: "exists" },
      { row: 3, reason: "exists" },
    ]);
    expect(allRowsJson(db)).toBe(before);
    expect(db.prepare("SELECT count(*) AS n FROM consent_events WHERE type = 'texts'").get()).toEqual({ n: 0 });
  });

  it("throws when a required column is missing, naming the column only", () => {
    for (const col of ["Name", "Phone Number", "Status", "End Date"]) {
      const header = HEADER.filter((h) => h !== col);
      expect(() => importApprenticeCsv(db, csv([header, header.map(() => "x")]), o)).toThrow(col);
    }
  });

  it("works without the optional columns", () => {
    const r = importApprenticeCsv(db, csv([["Phone Number", "Name", "End Date", "Status"], ["4155550101", "Ana", "9/1/2026", "Graduated"]]), o);
    expect(r).toEqual({ imported: 1, skipped: [], ignoredColumns: 0 });
    expect(findPersonByNumber(db, "+14155550101")).toMatchObject({ first_name: "Ana", lang: "en", lang_supported: 1, cohort_id: null });
  });

  it("skips a row with no name, and keeps an invalid End Date out", () => {
    const r = importApprenticeCsv(
      db,
      csv([HEADER, row({ Name: "  " }), row({ "Phone Number": "4155550102", "End Date": "13/45/2026" })]),
      o,
    );
    expect(r.skipped).toEqual([{ row: 2, reason: "no name" }]);
    expect(findPersonByNumber(db, "+14155550102")!.graduated_on).toBeNull();
  });
});
