import { describe, expect, it } from "vitest";
import { inSendWindow, localDate, localHour } from "../../src/scheduler/quietHours.js";

const LA = "America/Los_Angeles";
const W = { start: 9, end: 20 };

describe("send window (Review Focus 4: DST)", () => {
  it("9am PDT is in window, 8:30am PST is not", () => {
    expect(inSendWindow(new Date("2026-10-31T16:00:00Z"), LA, W)).toBe(true); // 09:00 PDT
    expect(inSendWindow(new Date("2026-11-02T16:30:00Z"), LA, W)).toBe(false); // 08:30 PST
    expect(inSendWindow(new Date("2026-11-02T17:00:00Z"), LA, W)).toBe(true); // 09:00 PST
  });

  it("20:00 local is outside (end exclusive)", () => {
    expect(inSendWindow(new Date("2026-12-02T04:00:00Z"), LA, W)).toBe(false);
    expect(inSendWindow(new Date("2026-12-02T03:59:00Z"), LA, W)).toBe(true); // 19:59 PST
  });

  it("midnight is hour 0, not 24", () => {
    expect(localHour(new Date("2026-12-02T08:00:00Z"), LA)).toBe(0);
  });

  it("an end of 24 allows the last hour of the day", () => {
    expect(inSendWindow(new Date("2026-12-02T07:30:00Z"), LA, { start: 9, end: 24 })).toBe(true); // 23:30
  });

  it("localDate uses the person's timezone", () => {
    expect(localDate(new Date("2026-12-02T05:00:00Z"), LA)).toBe("2026-12-01");
    expect(localDate(new Date("2026-12-02T05:00:00Z"), "America/New_York")).toBe("2026-12-02");
  });
});
