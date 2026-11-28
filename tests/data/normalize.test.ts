// Rules normalizer (docs/data-layer.md §6). All inputs are synthetic — Review Focus 7.
import { describe, expect, it } from "vitest";
import { CHECKIN_BLOCKS } from "../../src/config/airtableMap.js";
import {
  kindForClean,
  legacyDryRun,
  matchEmployer,
  normalizeCell,
  normalizeDate,
  normalizeEmployed,
  normalizeFtPt,
  normalizeHours,
  normalizeText,
  normalizeWage,
  normalizeYesNo,
  type LegacyCell,
} from "../../src/data/normalize.js";

describe("normalizeWage", () => {
  it.each([["$29", 2900], ["29", 2900], ["22.50", 2250], ["$24.00", 2400]])("wage %s -> %i cents/hour, confidence 1", (raw, c) =>
    expect(normalizeWage(raw)).toMatchObject({ value: { wageCents: c, payBasis: "hour" }, confidence: 1, needs_review: false }),
  );
  it("wage outside $16-$75 is kept but reviewed", () =>
    expect(normalizeWage("12")).toMatchObject({ value: { wageCents: 1200 }, needs_review: true, reasons: ["wage_out_of_band"] }));
  it("'150 per day' keeps the amount, never an hourly guess", () =>
    expect(normalizeWage("150 per day")).toMatchObject({ value: { wageCents: null, payBasis: "day", payAmountCents: 15000 }, reasons: ["pay_not_hourly"] }));
  it("a range takes the midpoint and goes to review", () =>
    expect(normalizeWage("130-150")).toMatchObject({ value: { payAmountCents: 14000 }, needs_review: true }));
  it.each(["depends", "varies", "percentage"])("%s -> gig, review", (raw) =>
    expect(normalizeWage(raw)).toMatchObject({ value: { payBasis: "gig", wageCents: null }, needs_review: true }));
  it("'not working' gives an employed=no hint", () =>
    expect(normalizeWage("not working").value).toMatchObject({ wageCents: null, employedHint: "no" }));
  it("letter o inside a number is fixed at 0.6", () =>
    expect(normalizeWage("2o")).toMatchObject({ value: { wageCents: 2000 }, confidence: 0.6, needs_review: true }));
  it("two jobs -> null, review", () =>
    expect(normalizeWage("18 at one, 22 at the other")).toMatchObject({ value: null, needs_review: true }));
  it.each(["", "n/a", "NA", "na/", "unknown", "-"])("null word %j -> null, confidence 1", (raw) =>
    expect(normalizeWage(raw)).toMatchObject({ value: null, confidence: 1, needs_review: false }));

  // extra rules
  it("hourly words count as exact hourly", () => {
    expect(normalizeWage("24/hr")).toMatchObject({ value: { wageCents: 2400, payBasis: "hour" }, confidence: 1, needs_review: false });
    expect(normalizeWage("$24.50 la hora")).toMatchObject({ value: { wageCents: 2450, payBasis: "hour" }, confidence: 1 });
  });
  it("'paid by day $130-150' -> day basis, midpoint, never hourly", () =>
    expect(normalizeWage("paid by day $130-150")).toMatchObject({
      value: { wageCents: null, payBasis: "day", payAmountCents: 14000 },
      needs_review: true,
      reasons: ["pay_not_hourly", "low_confidence"],
    }));
  it.each([
    ["$900 a week", "week", 90000],
    ["3000 monthly", "month", 300000],
    ["50k salary", "year", 5000000],
    ["$52,000 per year", "year", 5200000],
  ])("%s -> basis %s, amount kept", (raw, basis, cents) =>
    expect(normalizeWage(raw)).toMatchObject({ value: { wageCents: null, payBasis: basis, payAmountCents: cents }, reasons: ["pay_not_hourly"] }));
  it("hourly range keeps the midpoint as the stated amount only, reviewed", () =>
    expect(normalizeWage("18-20 an hour")).toMatchObject({
      value: { wageCents: null, payBasis: "hour", payAmountCents: 1900 },
      needs_review: true,
      reasons: ["low_confidence"],
    }));
  // review fix I1: counts, percentages and doubt marks are never an auto-accepted hourly wage
  it.each(["40 hrs", "32 hours", "24 h", "24?", "~24", "24+", "150 days", "2 years"])("wage %j -> unparsed, never auto-accepted", (raw) =>
    expect(normalizeWage(raw)).toMatchObject({ value: null, needs_review: true, reasons: ["unparsed"] }));
  it.each(["20%", "10-20%", "15 % of sales"])("wage %j -> gig, review", (raw) =>
    expect(normalizeWage(raw)).toMatchObject({ value: { payBasis: "gig", wageCents: null }, needs_review: true }));
  it.each(["24/hr", "24/h", "24 /hour", "24 per hour", "22 an hour", "24 hourly", "18 por hora"])("rate form %j -> hourly, confidence 1", (raw) =>
    expect(normalizeWage(raw)).toMatchObject({ value: { payBasis: "hour" }, confidence: 1, needs_review: false }));
  it("a bare range has unknown basis and no hourly wage", () =>
    expect(normalizeWage("130-150").value).toMatchObject({ wageCents: null, payBasis: "unknown" }));
  it("a number with free text around it is unparsed, not guessed", () =>
    expect(normalizeWage("about 24 i think")).toMatchObject({ value: null, needs_review: true, reasons: ["unparsed"] }));
  it("free text with no number is unparsed", () =>
    expect(normalizeWage("ZZ free note")).toMatchObject({ value: null, needs_review: true, reasons: ["unparsed"] }));
});

describe("normalizeDate", () => {
  const dctx = { checkinDate: "2026-12-01", today: "2026-12-01" };
  it.each(["2026-03-04", "3/4/2026", "03/04/2026", "March 4, 2026", "March 4,2026"])("date %s -> 2026-03-04, day", (raw) =>
    expect(normalizeDate(raw, dctx)).toMatchObject({ value: "2026-03-04", precision: "day", confidence: 1 }));
  it("'March 2024' -> first of month, month precision, 0.8", () =>
    expect(normalizeDate("March 2024", dctx)).toMatchObject({ value: "2024-03-01", precision: "month", confidence: 0.8 }));
  it("'9/2' takes the latest year on or before the check-in", () => {
    expect(normalizeDate("9/2", dctx).value).toBe("2026-09-02");
    expect(normalizeDate("9/2", { ...dctx, checkinDate: "2026-08-01" }).value).toBe("2025-09-02");
  });
  it("a date more than 30 days in the future -> null, review", () =>
    expect(normalizeDate("3/1/2027", dctx)).toMatchObject({ value: null, needs_review: true }));

  // extra rules
  it("an inferred year is confidence 0.6 and reviewed", () =>
    expect(normalizeDate("9/2", dctx)).toMatchObject({ confidence: 0.6, needs_review: true, reasons: ["low_confidence"], precision: "day" }));
  it("up to 30 days ahead is allowed", () => expect(normalizeDate("12/31/2026", dctx).value).toBe("2026-12-31"));
  it("before program start -> null, unparsed", () =>
    expect(normalizeDate("1/5/2020", { ...dctx, programStart: "2021-01-01" })).toMatchObject({ value: null, reasons: ["unparsed"] }));
  it("an impossible calendar date is unparsed", () => expect(normalizeDate("2/30/2026", dctx)).toMatchObject({ value: null, needs_review: true }));
  it("a dateTime takes the date in America/Los_Angeles", () =>
    expect(normalizeDate("2026-03-05T05:00:00.000Z", dctx)).toMatchObject({ value: "2026-03-04", precision: "day", confidence: 1 }));
  it("null words -> null, no review", () => expect(normalizeDate("n/a", dctx)).toMatchObject({ value: null, needs_review: false }));
  it("free text -> unparsed", () => expect(normalizeDate("sometime last spring", dctx)).toMatchObject({ value: null, reasons: ["unparsed"] }));
  it.each(["constructor 2024", "constructor 4, 2024"])("prototype keys are not months: %j -> unparsed", (raw) =>
    expect(normalizeDate(raw, dctx)).toMatchObject({ value: null, reasons: ["unparsed"] }));
});

describe("normalizeHours", () => {
  it.each([["40", 40], ["31.5", 31.5], ["10 hrs", 10]])("hours %s -> %d", (raw, h) => expect(normalizeHours(raw).value).toBe(h));
  it.each(["90", "9-5", "5 days a week", "varies"])("hours %s -> review, never computed", (raw) => expect(normalizeHours(raw).needs_review).toBe(true));

  // extra rules
  it("an exact in-range number is not reviewed", () => expect(normalizeHours("32 hours a week")).toMatchObject({ value: 32, confidence: 1, needs_review: false }));
  it("out of 1-80 keeps the number", () => expect(normalizeHours("90").value).toBe(90));
  it.each(["9-5", "5 days a week", "varies", "30-40"])("%s -> null", (raw) => expect(normalizeHours(raw)).toMatchObject({ value: null, reasons: ["unparsed"] }));
});

describe("yes/no and employed", () => {
  it.each([["Sí", "yes"], ["y", "yes"], ["no", "no"], ["maybe", "other"]])("yes/no %s -> %s", (raw, v) => expect(normalizeYesNo(raw).value).toBe(v));
  it("yes/no 'other' is reviewed", () => expect(normalizeYesNo("maybe").needs_review).toBe(true));
  it("any non-yes/no Employed option -> unclear, review", () =>
    expect(normalizeEmployed("Choice 7")).toMatchObject({ value: "unclear", needs_review: true }));
  it.each([["Yes", "yes"], ["No", "no"]])("Employed %s -> %s, not reviewed", (raw, v) =>
    expect(normalizeEmployed(raw)).toMatchObject({ value: v, confidence: 1, needs_review: false }));
});

describe("ft/pt and text", () => {
  it.each([["FT", "ft"], ["Part time", "pt"], ["Not Working", "not_working"]])("ft/pt %s -> %s", (raw, v) =>
    expect(normalizeFtPt(raw)).toMatchObject({ value: v, needs_review: false }));
  it("unknown ft/pt option -> null, unparsed", () => expect(normalizeFtPt("Choice 3")).toMatchObject({ value: null, reasons: ["unparsed"] }));
  it("text is trimmed and spaces collapsed", () => expect(normalizeText("  line   cook ").value).toBe("line cook"));
});

describe("matchEmployer", () => {
  it("employer: exact normalized match only, no fuzzy link", () => {
    const p = [{ id: 1, name: "Sunrise Bakery" }];
    expect(matchEmployer("Sunrise Bakery, Inc.", p).value?.employerId).toBe(1);
    expect(matchEmployer("Sunrise", p).value?.employerId).toBeNull();
  });
  it("keeps the free text and does not review an unknown employer", () =>
    expect(matchEmployer("Corner Deli", [{ id: 1, name: "Sunrise Bakery" }])).toMatchObject({ value: { employerId: null, text: "Corner Deli" }, needs_review: false }));
  it("LLC and case are ignored", () => expect(matchEmployer("sunrise bakery llc", [{ id: 4, name: "Sunrise Bakery, LLC" }]).value?.employerId).toBe(4));
  it("two partners with the same normalized name -> no link, review", () =>
    expect(matchEmployer("Sunrise Bakery", [{ id: 1, name: "Sunrise Bakery" }, { id: 2, name: "Sunrise Bakery Inc" }])).toMatchObject({ value: { employerId: null }, needs_review: true }));
});

describe("kindForClean, normalizeCell, legacyDryRun", () => {
  it("every RW block field has a normalizer kind", () => {
    for (const b of Object.values(CHECKIN_BLOCKS)) for (const f of Object.values(b)) if (f.access === "RW") expect(kindForClean(f.clean)).not.toBeNull();
  });
  it("non-check-in clean types have no kind", () => {
    expect(kindForClean("phone_e164")).toBeNull();
    expect(kindForClean("yes_no_unknown")).toBeNull();
  });
  it("normalizeCell dispatches by kind", () => {
    expect(normalizeCell("wage", "$24", { today: "2026-12-01" }).value).toMatchObject({ wageCents: 2400 });
    expect(normalizeCell("date", "3/4/2026", { today: "2026-12-01" }).value).toBe("2026-03-04");
  });
  it("the dry-run counts per field and never echoes a value", () => {
    const cells: LegacyCell[] = [
      { recordId: "rec1", fieldKey: "g3m.wage", kind: "wage", raw: "$24" },
      { recordId: "rec2", fieldKey: "g3m.wage", kind: "wage", raw: "ZZ free note" },
    ];
    const rows = legacyDryRun(cells, { today: "2026-12-01", partners: [] });
    expect(rows).toEqual([{ fieldKey: "g3m.wage", parsed: 1, review: 0, unparsed: 1, recordIds: ["rec2"] }]);
    expect(JSON.stringify(rows)).not.toMatch(/ZZ|\$24/);
  });
  it("the dry-run groups fields in first-seen order, lists review records, skips empty cells", () => {
    const cells: LegacyCell[] = [
      { recordId: "recA", fieldKey: "g3m.hours", kind: "hours", raw: "40" },
      { recordId: "recB", fieldKey: "g3m.wage", kind: "wage", raw: "150 per day" },
      { recordId: "recC", fieldKey: "g3m.hours", kind: "hours", raw: "9-5" },
      { recordId: "recD", fieldKey: "g3m.wage", kind: "wage", raw: "  " },
      { recordId: "recF", fieldKey: "g3m.wage", kind: "wage", raw: null },
      { recordId: "recE", fieldKey: "g3m.jobStart", kind: "date", raw: "9/2", checkinDate: "2026-10-01" },
    ];
    expect(legacyDryRun(cells, { today: "2026-12-01", partners: [] })).toEqual([
      { fieldKey: "g3m.hours", parsed: 1, review: 0, unparsed: 1, recordIds: ["recC"] },
      { fieldKey: "g3m.wage", parsed: 0, review: 1, unparsed: 0, recordIds: ["recB"] },
      { fieldKey: "g3m.jobStart", parsed: 0, review: 1, unparsed: 0, recordIds: ["recE"] },
    ]);
  });
});
