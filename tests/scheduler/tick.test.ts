import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { makeAppDeps, parseNowArgs, runCycle, serialize } from "../../src/app.js";
import { env } from "../../src/config/env.js";
import { listCheckins } from "../../src/db/repos/checkins.js";
import { getActiveConversation, getConversation, openConversation } from "../../src/db/repos/conversations.js";
import { listTasks } from "../../src/db/repos/tasks.js";
import { seedDemo } from "../../src/demo/seed.js";
import { handleInbound } from "../../src/fsm/engine.js";
import { localDate } from "../../src/scheduler/quietHours.js";
import { tick } from "../../src/scheduler/tick.js";
import { FakeClock } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";
import { makeDeps, makePerson } from "../helpers/fixtures.js";

const TZ = "America/Los_Angeles";

let db: DatabaseSync;
let clock: FakeClock;
let deps: ReturnType<typeof makeDeps>;

beforeEach(() => {
  db = testDb();
  clock = new FakeClock(T0); // 2026-12-01 10:00 PST
  deps = makeDeps(db, clock);
});

const say = (from: string, body: string) =>
  handleInbound(deps, { providerId: randomUUID(), from, body, receivedAt: clock.now() });

/** Outbound template ids by person id. */
function templatesByPerson(): Map<number, string[]> {
  const rows = db
    .prepare("SELECT person_id, template_id FROM messages WHERE direction = 'out' ORDER BY id")
    .all() as { person_id: number; template_id: string }[];
  const m = new Map<number, string[]>();
  for (const r of rows) m.set(r.person_id, [...(m.get(r.person_id) ?? []), r.template_id]);
  return m;
}

describe("tick", () => {
  it("3-month time travel sends exactly the demo person's check-in", async () => {
    // R4: binding ES copy is "¡Ya hace {months} que te graduaste! ¿Sigues trabajando en {employer}?"
    const today = localDate(clock.now(), TZ);
    seedDemo(db, { today, at: clock.now().toISOString(), demoPhone: "+14155550199" });
    const before = await tick(deps);
    expect(before.checkinsStarted).toBe(0);
    expect(deps.channel.sent).toEqual([]);

    clock.advanceDays(2);
    const r = await tick(deps);
    expect(r.checkinsStarted).toBe(1);
    expect(r.consentAsks).toBe(0);
    expect(deps.channel.sent).toEqual([
      { to: "+14155550199", body: expect.stringMatching(/3 meses.*Sigues trabajando en Sunrise Bakery/s) },
    ]);
  });

  it("asks consent before any check-in for people with no consent row, never Do Not Contact", async () => {
    const today = localDate(clock.now(), TZ);
    const { personIds } = seedDemo(db, { today, at: clock.now().toISOString() });
    const r = await tick(deps);
    expect(r.consentAsks).toBe(2);
    const t = templatesByPerson();
    expect(t.get(personIds[17]!)).toEqual(["consent_ask"]);
    expect(t.get(personIds[18]!)).toEqual(["consent_ask"]);
    expect(t.get(personIds[19]!)).toBeUndefined();
    for (const i of [17, 18, 19]) {
      expect(t.get(personIds[i]!) ?? []).not.toContain("checkin_ask");
      expect(t.get(personIds[i]!) ?? []).not.toContain("checkin_ask_open");
    }
  });

  it("asks consent only once, even after the consent conversation closed without an answer", async () => {
    const { personId } = makePerson(db, { consent: null });
    expect((await tick(deps)).consentAsks).toBe(1);
    db.prepare("UPDATE conversations SET closed_at = ?, close_reason = 'staff' WHERE person_id = ?").run(T0, personId);
    clock.advanceDays(1);
    expect((await tick(deps)).consentAsks).toBe(0);
    expect(deps.channel.sent).toHaveLength(1);
  });

  it("running tick twice at the same instant sends nothing new (Review Focus 3)", async () => {
    const today = localDate(clock.now(), TZ);
    seedDemo(db, { today, at: clock.now().toISOString() });
    makePerson(db, { phone: "+14155550177" });
    await tick(deps);
    const n = deps.channel.sent.length;
    expect(n).toBeGreaterThan(0);
    const again = await tick(deps);
    expect(deps.channel.sent.length).toBe(n);
    expect(again.checkinsStarted + again.consentAsks + again.timeouts).toBe(0);
  });

  it("sends nothing at 7am local but still closes timed-out conversations (Review Focus 4)", async () => {
    const a = makePerson(db, { phone: "+14155550101" });
    expect((await tick(deps)).checkinsStarted).toBe(1);
    await say(a.phone, "yes");
    const conv = getActiveConversation(db, a.personId)!;
    expect(conv.state).toBe("ASK_WAGE");

    makePerson(db, { phone: "+14155550102", firstName: "Dana" }); // g3m due, consent on file
    clock.set("2026-12-05T15:00:00.000Z"); // 07:00 PST, > 72h after the wage ask
    const sentBefore = deps.channel.sent.length;
    const r = await tick(deps);
    expect(r.checkinsStarted).toBe(0);
    expect(r.consentAsks).toBe(0);
    expect(r.timeouts).toBe(1);
    expect(deps.channel.sent.length).toBe(sentBefore);
    expect(getConversation(db, conv.id)!.closed_at).not.toBeNull();
  });

  it("defers a nudge that falls in quiet hours to the next window", async () => {
    const a = makePerson(db);
    await tick(deps); // ask at 10:00 PST
    expect(deps.channel.sent).toHaveLength(1);

    clock.advanceHours(48 + 11); // 21:00 PST
    const night = await tick(deps);
    expect(night.deferredQuietHours).toBe(1);
    expect(night.timeouts).toBe(0);
    expect(deps.channel.sent).toHaveLength(1);

    clock.advanceHours(12); // 09:00 PST next morning
    const morning = await tick(deps);
    expect(morning.timeouts).toBe(1);
    expect(morning.deferredQuietHours).toBe(0);
    expect(templatesByPerson().get(a.personId)).toEqual(["checkin_ask", "nudge1"]);
  });

  it("drives nudges and no_response with the fake clock", async () => {
    const a = makePerson(db);
    await tick(deps);
    clock.advanceHours(48);
    await tick(deps);
    expect(templatesByPerson().get(a.personId)).toEqual(["checkin_ask", "nudge1"]);
    clock.advanceHours(96); // 144h
    await tick(deps);
    expect(templatesByPerson().get(a.personId)).toEqual(["checkin_ask", "nudge1", "nudge2"]);
    clock.advanceHours(168); // 312h
    const r = await tick(deps);
    expect(r.timeouts).toBe(1);
    expect(templatesByPerson().get(a.personId)).toEqual(["checkin_ask", "nudge1", "nudge2"]);
    const g3m = listCheckins(db, { personId: a.personId }).find((c) => c.milestone === "g3m")!;
    expect(g3m.status).toBe("no_response");
    expect(getActiveConversation(db, a.personId)).toBeUndefined();
    expect(listTasks(db).some((t) => t.person_id === a.personId && t.type === "review" && /g3m/.test(t.note ?? ""))).toBe(true);
    // Closed and answered for: the next tick starts nothing new for them.
    const after = await tick(deps);
    expect(after.checkinsStarted).toBe(0);
  });

  it("a check-in waits while another conversation is open", async () => {
    const a = makePerson(db);
    // Grad texted first and got the menu: an inbound conversation is open.
    openConversation(db, { personId: a.personId, kind: "inbound", state: "OFFER", ctxJson: '{"seq":1}' }, T0);
    expect(getActiveConversation(db, a.personId)?.kind).toBe("inbound");
    const sentBefore = deps.channel.sent.length;
    const r = await tick(deps);
    expect(r.checkinsStarted).toBe(0);
    expect(deps.channel.sent.length).toBe(sentBefore);
    expect(listCheckins(db, { personId: a.personId }).find((c) => c.milestone === "g3m")!.status).toBe("due");
  });

  it("caps new conversations per hour", async () => {
    deps.cfg.maxSendsPerHour = 2;
    makePerson(db, { phone: "+14155550101" });
    makePerson(db, { phone: "+14155550102", firstName: "Dana" });
    makePerson(db, { phone: "+14155550103", firstName: "Leo" });
    const r = await tick(deps);
    expect(r.checkinsStarted).toBe(2);
    expect(r.rateLimited).toBe(1);
    // Inside the same hour the budget stays spent.
    clock.advanceHours(0.5);
    const r2 = await tick(deps);
    expect(r2.checkinsStarted).toBe(0);
    expect(r2.rateLimited).toBe(1);
    // An hour later the third one goes out.
    clock.advanceHours(0.6);
    expect((await tick(deps)).checkinsStarted).toBe(1);
  });

  it("reports milestone generation", async () => {
    makePerson(db);
    const r = await tick(deps);
    expect(r.milestones).toEqual({ created: 1, stale: 0, superseded: 0 });
  });
});

describe("app", () => {
  it("parseNowArgs handles --now and --days", () => {
    const real = new Date(T0);
    expect(parseNowArgs(["--days", "2"], real)?.toISOString()).toBe("2026-12-03T18:00:00.000Z");
    expect(parseNowArgs(["node", "x", "--days=2"], real)?.toISOString()).toBe("2026-12-03T18:00:00.000Z");
    expect(parseNowArgs(["--now", "2026-12-10T17:30:00Z"], real)?.toISOString()).toBe("2026-12-10T17:30:00.000Z");
    expect(parseNowArgs(["--now", "+2d"], real)?.toISOString()).toBe("2026-12-03T18:00:00.000Z");
    expect(parseNowArgs(["--now", "+3h"], real)?.toISOString()).toBe("2026-12-01T21:00:00.000Z");
    expect(parseNowArgs([], real)).toBeNull();
    expect(() => parseNowArgs(["--now", "nope"], real)).toThrow();
    expect(() => parseNowArgs(["--days", "x"], real)).toThrow();
  });

  it("makeAppDeps builds console deps with no keys, and runCycle ticks", async () => {
    const deps2 = await makeAppDeps(
      { ...env, DB_PATH: ":memory:", CHANNEL: "console", OPENROUTER_API_KEY: "", STAFF_FIRST_NAME: "Ana" },
      { now: new Date(T0) },
    );
    expect(deps2.channel.kind).toBe("console");
    expect(deps2.cfg).toEqual({
      staffName: "Ana",
      staffPhone: env.STAFF_PHONE,
      orgName: env.ORG_NAME,
      sendWindow: { start: env.SEND_WINDOW_START, end: env.SEND_WINDOW_END },
      maxSendsPerHour: env.MAX_SENDS_PER_HOUR,
    });
    expect(Math.abs(deps2.clock.now().getTime() - Date.parse(T0))).toBeLessThan(5_000);
    // Offline NLU: no key -> fast path only, no network.
    expect((await deps2.nlu.parse("sí", "ASK_EMPLOYED")).event.type).toBe("YES");
    const r = await runCycle(deps2);
    expect(r.checkinsStarted).toBe(0);
    deps2.db.close();
  });

  it("makeAppDeps with CHANNEL=imessage and no Spectrum creds throws (R6)", async () => {
    await expect(
      makeAppDeps({ ...env, DB_PATH: ":memory:", CHANNEL: "imessage", SPECTRUM_PROJECT_ID: "", SPECTRUM_PROJECT_SECRET: "" }, {}),
    ).rejects.toThrow();
  });

  it("serialize runs jobs one at a time, in order, and survives a failure", async () => {
    const run = serialize();
    const log: string[] = [];
    const job = (name: string, ms: number, fail = false) =>
      run(async () => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([job("a", 15), job("b", 1, true), job("c", 1)]);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});
