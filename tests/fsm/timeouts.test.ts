import { describe, expect, it } from "vitest";
import type { ConversationKind } from "../../src/db/types.js";
import { TIMEOUTS, type ConvCtx, type State } from "../../src/fsm/states.js";
import { dueTimeout, SENDING_TIMEOUTS } from "../../src/fsm/timeouts.js";
import { T0 } from "../helpers/db.js";

const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.parse(T0) + h * HOUR);

const conv = (kind: ConversationKind, state: State, over: { ctx?: ConvCtx; nudgesSent?: number; lastOutAt?: string | null } = {}) => ({
  kind,
  state,
  ctx: over.ctx ?? { seq: 1, firstAskAt: T0 },
  nudgesSent: over.nudgesSent ?? 0,
  lastOutAt: over.lastOutAt === undefined ? T0 : over.lastOutAt,
});

describe("TIMEOUTS", () => {
  it("TIMEOUTS are cumulative 48/144/312h", () => {
    expect([TIMEOUTS.nudge1, TIMEOUTS.nudge2, TIMEOUTS.noResponse]).toEqual([48, 144, 312]);
  });

  it("consent nudge 72h, give up 240h, mid-flow 72h", () => {
    expect([TIMEOUTS.consentNudge, TIMEOUTS.consentGiveUp, TIMEOUTS.midFlowSilence]).toEqual([72, 240, 72]);
  });
});

describe("dueTimeout: ASK_EMPLOYED", () => {
  const c = conv("checkin", "ASK_EMPLOYED");

  it.each([
    [47, 0, null],
    [48, 0, "nudge1"],
    [143, 1, null],
    [144, 1, "nudge2"],
    [311, 2, null],
    [312, 2, "noResponse"],
  ] as const)("ASK_EMPLOYED after %sh (nudgesSent %s) -> %s", (h, sent, want) => {
    expect(dueTimeout({ ...c, nudgesSent: sent }, at(h))).toBe(want);
  });

  it("does not repeat nudge1", () => {
    expect(dueTimeout({ ...c, nudgesSent: 1 }, at(60))).toBeNull();
  });

  it("does not repeat nudge2", () => {
    expect(dueTimeout({ ...c, nudgesSent: 2 }, at(200))).toBeNull();
  });

  it("a late tick past 144h with no nudge yet sends nudge2 (never two at once)", () => {
    expect(dueTimeout({ ...c, nudgesSent: 0 }, at(150))).toBe("nudge2");
  });

  it("noResponse wins at 312h whatever was sent", () => {
    expect(dueTimeout({ ...c, nudgesSent: 0 }, at(400))).toBe("noResponse");
  });

  it("counts from firstAskAt, not lastOutAt (cumulative)", () => {
    expect(dueTimeout({ ...c, nudgesSent: 1, lastOutAt: at(48).toISOString() }, at(144))).toBe("nudge2");
  });

  it("no firstAskAt -> nothing due", () => {
    expect(dueTimeout({ ...c, ctx: { seq: 1 } }, at(1000))).toBeNull();
  });
});

describe("dueTimeout: ASK_CONSENT", () => {
  const c = conv("consent", "ASK_CONSENT");

  it("consent: nudge at 72h, give up at 240h", () => {
    expect(dueTimeout(c, at(71))).toBeNull();
    expect(dueTimeout(c, at(72))).toBe("consentNudge");
    expect(dueTimeout({ ...c, nudgesSent: 1 }, at(100))).toBeNull();
    expect(dueTimeout({ ...c, nudgesSent: 1 }, at(239))).toBeNull();
    expect(dueTimeout({ ...c, nudgesSent: 1 }, at(240))).toBe("consentGiveUp");
    expect(dueTimeout({ ...c, nudgesSent: 0 }, at(240))).toBe("consentGiveUp");
  });
});

describe("dueTimeout: mid-flow silence", () => {
  it("mid-flow silence closes after 72h from last outbound", () => {
    const c = conv("checkin", "ASK_WAGE", { lastOutAt: T0 });
    expect(dueTimeout(c, at(71))).toBeNull();
    expect(dueTimeout(c, at(72))).toBe("midFlowSilence");
  });

  it.each([
    ["checkin", "ASK_JOB"],
    ["checkin", "ASK_HOW"],
    ["checkin", "OFFER"],
    ["inbound", "OFFER"],
    ["inbound", "IDLE"],
  ] as const)("%s / %s -> midFlowSilence at 72h", (kind, state) => {
    expect(dueTimeout(conv(kind, state), at(72))).toBe("midFlowSilence");
  });

  it("counts from lastOutAt, not firstAskAt", () => {
    const c = conv("checkin", "ASK_WAGE", { lastOutAt: at(10).toISOString() });
    expect(dueTimeout(c, at(72))).toBeNull();
    expect(dueTimeout(c, at(82))).toBe("midFlowSilence");
  });

  it("no outbound and no clock -> nothing due", () => {
    expect(dueTimeout(conv("inbound", "IDLE", { lastOutAt: null, ctx: { seq: 0 } }), at(1000))).toBeNull();
  });

  it("C2: every send blocked (lastOutAt null) -> counts from firstAskAt, still closes", () => {
    for (const state of ["IDLE", "OFFER"] as const) {
      const c = conv("inbound", state, { lastOutAt: null, ctx: { seq: 1, firstAskAt: T0 } });
      expect(dueTimeout(c, at(71))).toBeNull();
      expect(dueTimeout(c, at(72))).toBe("midFlowSilence");
    }
  });

  it("C2: inbound conversation waiting on the consent ask runs the consent clock", () => {
    const c = conv("inbound", "ASK_CONSENT", { ctx: { seq: 1, firstAskAt: T0 } });
    expect(dueTimeout(c, at(72))).toBe("consentNudge");
    expect(dueTimeout({ ...c, nudgesSent: 1 }, at(240))).toBe("consentGiveUp");
  });
});

describe("dueTimeout: nothing due", () => {
  it.each([
    ["checkin", "IDLE"],
    ["consent", "IDLE"],
    ["checkin", "CLOSED"],
    ["checkin", "OPTED_OUT"],
    ["intro_target", "INTRO_TARGET_ASKED"],
  ] as const)("%s / %s -> null", (kind, state) => {
    expect(dueTimeout(conv(kind, state), at(10_000))).toBeNull();
  });

  it("a bad timestamp never fires", () => {
    expect(dueTimeout(conv("checkin", "ASK_EMPLOYED", { ctx: { seq: 1, firstAskAt: "not a date" } }), at(1000))).toBeNull();
    expect(dueTimeout(conv("checkin", "ASK_WAGE", { lastOutAt: "nope" }), at(1000))).toBeNull();
  });

  it("is pure: input is not mutated", () => {
    const c = conv("checkin", "ASK_EMPLOYED");
    const snap = structuredClone(c);
    dueTimeout(c, at(48));
    expect(c).toEqual(snap);
  });
});

describe("SENDING_TIMEOUTS", () => {
  it("only the timeouts that send a text are deferred in quiet hours", () => {
    expect([...SENDING_TIMEOUTS].sort()).toEqual(["consentNudge", "nudge1", "nudge2"]);
  });
});
