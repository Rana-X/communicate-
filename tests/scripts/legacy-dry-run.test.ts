import { describe, expect, it } from "vitest";
import { cellsFromCsv, cellsFromRecords, report } from "../../scripts/legacy-dry-run.js";

// All values synthetic.
const CSV = [
  "Name,Phone Number,Wages at 3 month check-in (per hour),Job Title 2,Hours Per Week 2",
  "Zed Fake,(415) 555-0199,$24,ZZsecret title,40",
  "Yan Fake,(415) 555-0198,QQ free note,Cook,abc",
  "Xi Fake,(415) 555-0197,12,,",
].join("\n");

describe("legacy dry-run script", () => {
  it("keeps RW block columns only and labels rows", () => {
    const r = cellsFromCsv(CSV, "2026-12-01");
    expect(r.rows).toBe(3);
    expect([...r.found].sort()).toEqual(["g3m.hours", "g3m.jobTitle", "g3m.wage"]);
    expect(JSON.stringify(r.cells)).not.toMatch(/Fake|555/);
    expect(r.cells.find((c) => c.fieldKey === "g3m.wage")?.recordId).toBe("row:2");
  });

  it("prints counts, reasons and row ids, never a value by default", () => {
    const out = report(cellsFromCsv(CSV, "2026-12-01").cells, { today: "2026-12-01", partners: [] }).join("\n");
    expect(out).toMatch(/g3m\.wage parsed 1 review 1 unparsed 1/);
    expect(out).toMatch(/wage_out_of_band 1/);
    expect(out).toMatch(/fix: row:3, row:4/);
    expect(out).not.toMatch(/\$24|QQ|ZZ|Cook|abc|examples/);
  });

  it("--show-values shows structured examples only, never free text", () => {
    const out = report(cellsFromCsv(CSV, "2026-12-01").cells, { today: "2026-12-01", partners: [], showValues: true }).join("\n");
    expect(out).toMatch(/examples: .*QQ free note/);
    expect(out).not.toMatch(/ZZsecret|Cook/);
  });

  it("maps Airtable records by resolved field id", () => {
    const cells = cellsFromRecords(
      [{ id: "recAAAAAAAAAAAAAA1", fields: { fldW: 24, fldX: "n/a" } }],
      { "g1m.wage": "fldW", "g1m.hours": "fldX" },
      "2026-12-01",
    );
    expect(cells.map((c) => [c.fieldKey, c.raw])).toEqual([
      ["g1m.wage", "24"],
      ["g1m.hours", "n/a"],
    ]);
  });
});
