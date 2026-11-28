import { describe, expect, it } from "vitest";
import { summaryLine, type SummaryInput } from "../../src/data/summary.js";

const full: SummaryInput = {
  milestone: "g3m",
  employed: "yes",
  jobTitle: "line cook",
  employerIsPartner: true,
  wageCents: 2400,
  payBasis: "hour",
  payAmountCents: 2400,
  hoursPerWeek: 32,
  answeredOn: "2026-12-01",
  confidence: 0.95,
  needsReview: false,
};

const empty: SummaryInput = {
  milestone: "g1y",
  employed: null,
  jobTitle: null,
  employerIsPartner: false,
  wageCents: null,
  payBasis: null,
  payAmountCents: null,
  hoursPerWeek: null,
  answeredOn: null,
  confidence: null,
  needsReview: false,
};

describe("summaryLine", () => {
  it("templates the Summary line", () => {
    expect(summaryLine(full)).toBe(
      "3-month · employed · line cook @ partner · $24.00/h · 32 h/wk · answered 2026-12-01 · high confidence",
    );
  });

  it("omits missing parts instead of guessing", () => {
    const s = summaryLine({ ...full, wageCents: null, payBasis: null, payAmountCents: null, jobTitle: null });
    expect(s).not.toContain("$");
    expect(s).not.toContain("@");
    expect(s).toBe("3-month · employed · 32 h/wk · answered 2026-12-01 · high confidence");
    expect(summaryLine(empty)).toBe("1-year");
  });

  it("labels each milestone, employment answer and confidence band", () => {
    expect(summaryLine({ ...empty, milestone: "g1m" })).toBe("1-month");
    expect(summaryLine({ ...empty, milestone: "g6m" })).toBe("6-month");
    expect(summaryLine({ ...empty, employed: "no" })).toBe("1-year · not working");
    expect(summaryLine({ ...empty, employed: "unclear" })).toBe("1-year · unclear");
    expect(summaryLine({ ...empty, confidence: 0.75 })).toBe("1-year · medium confidence");
    expect(summaryLine({ ...empty, confidence: 0.4 })).toBe("1-year · low confidence");
  });

  it("shows a non-partner employer as other, and non-hourly pay with its own basis", () => {
    const s = summaryLine({ ...full, employerIsPartner: false, wageCents: null, payBasis: "week", payAmountCents: 90000 });
    expect(s).toContain("line cook @ other");
    expect(s).toContain("$900.00/week");
    expect(s).not.toContain("/h ");
  });

  it("formats fractional hours with one decimal", () => {
    expect(summaryLine({ ...empty, hoursPerWeek: 27.5 })).toBe("1-year · 27.5 h/wk");
  });

  it("appends needs review", () => {
    expect(summaryLine({ ...full, needsReview: true, confidence: 0.5 })).toMatch(/· low confidence · needs review$/);
  });

  it("is deterministic", () => {
    expect(summaryLine({ ...full })).toBe(summaryLine({ ...full }));
  });
});
