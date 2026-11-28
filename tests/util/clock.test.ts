import { describe, expect, it } from "vitest";
import { FakeClock, addDays, addMonths, offsetClock, systemClock } from "../../src/util/clock.js";
import { T0 } from "../helpers/db.js";

describe("clock", () => {
  it("FakeClock advances by hours", () => {
    const c = new FakeClock(T0);
    c.advanceHours(48);
    expect(c.now().toISOString()).toBe("2026-12-03T18:00:00.000Z");
  });

  it("FakeClock advances by days and can be set", () => {
    const c = new FakeClock(T0);
    c.advanceDays(2);
    expect(c.now().toISOString()).toBe("2026-12-03T18:00:00.000Z");
    c.set("2027-01-01T00:00:00.000Z");
    expect(c.now().toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("FakeClock.now() returns a copy that callers cannot mutate", () => {
    const c = new FakeClock(T0);
    c.now().setUTCFullYear(1999);
    expect(c.now().toISOString()).toBe(T0);
  });

  it("offsetClock starts at the target and runs with its base", () => {
    const base = new FakeClock("2026-01-01T00:00:00.000Z");
    const c = offsetClock(new Date(T0), base);
    expect(c.now().toISOString()).toBe(T0);
    base.advanceHours(1);
    expect(c.now().toISOString()).toBe("2026-12-01T19:00:00.000Z");
  });

  it("systemClock reads real time", () => {
    const before = Date.now();
    const t = systemClock.now().getTime();
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
  });

  it("addDays crosses month and leap boundaries", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it.each([
    ["2026-01-31", 1, "2026-02-28"],
    ["2027-11-30", 3, "2028-02-29"],
    ["2026-08-31", 3, "2026-11-30"],
    ["2026-09-01", 12, "2027-09-01"],
    ["2026-12-01", -3, "2026-09-01"],
  ])("addMonths(%s, %i) = %s (clamped)", (d, n, want) => expect(addMonths(d, n)).toBe(want));

  it("rejects malformed dates", () => {
    expect(() => addDays("12/01/2026", 1)).toThrow();
    expect(() => addMonths("2026-13-01", 1)).toThrow();
  });
});
