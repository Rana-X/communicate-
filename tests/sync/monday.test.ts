import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { mondayMap } from "../../src/config/mondayMap.js";
import { getState, setState } from "../../src/db/repos/syncState.js";
import { MondayBudgetError, MondayTaskSink } from "../../src/sync/monday.js";
import type { TaskOut } from "../../src/sync/taskSink.js";
import { FakeClock } from "../../src/util/clock.js";
import { T0, testDb } from "../helpers/db.js";

type Req = { url: string; headers: Record<string, string>; body: { query: string; variables: Record<string, unknown> } };

let db: DatabaseSync;
let reqs: Req[];
let reply: (req: Req) => unknown;

const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const req: Req = {
    url: String(url),
    headers: init!.headers as Record<string, string>,
    body: JSON.parse(String(init!.body)) as Req["body"],
  };
  reqs.push(req);
  return new Response(JSON.stringify(reply(req)), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const sink = (o: { notifyUserIds?: string[]; budget?: number } = {}) =>
  new MondayTaskSink(
    { token: "tok", boardId: "123", notifyUserIds: o.notifyUserIds ?? [] },
    { db, clock: new FakeClock(T0), dailyBudget: o.budget ?? 150, fetchFn: fakeFetch },
  );

const t: TaskOut = {
  localId: 12,
  type: "lost_job",
  priority: "urgent",
  title: "Maria (Summer 2026) says they lost their job",
  createdAt: T0,
};

beforeEach(() => {
  db = testDb();
  reqs = [];
  reply = (req) =>
    req.body.query.includes("create_item")
      ? { data: { create_item: { id: "987" } } }
      : { data: { create_notification: { id: "n1" } } };
});

describe("MondayTaskSink", () => {
  it("creates an item with the token as the Authorization header", async () => {
    expect(await sink().push(t)).toEqual({ externalId: "987" });
    expect(reqs).toHaveLength(1);
    const req = reqs[0]!;
    expect(req.url).toBe("https://api.monday.com/v2");
    expect(req.headers.Authorization).toBe("tok");
    expect(req.headers["Content-Type"]).toBe("application/json");
    expect(req.body.query).toContain("create_item");
    expect(req.body.variables.board).toBe("123");
    expect(req.body.variables.name).toBe(t.title);
    const cols = JSON.parse(req.body.variables.cols as string) as Record<string, unknown>;
    expect(cols).toEqual({
      [mondayMap.columns.status]: { label: "Open" },
      [mondayMap.columns.type]: "lost_job",
      [mondayMap.columns.priority]: "urgent",
      [mondayMap.columns.localId]: "12",
    });
  });

  it("notifies each configured user about the item", async () => {
    await sink({ notifyUserIds: ["1", "2"] }).notify("987", "Maria needs a call");
    expect(reqs).toHaveLength(2);
    expect(reqs.every((r) => r.body.query.includes("create_notification"))).toBe(true);
    expect(reqs.map((r) => r.body.variables.user)).toEqual(["1", "2"]);
    expect(reqs.every((r) => r.body.variables.target === "987")).toBe(true);
    expect(reqs[0]!.body.variables.text).toBe("Maria needs a call");
  });

  it("counts every call against today's UTC budget", async () => {
    const s = sink({ notifyUserIds: ["1", "2"] });
    await s.push(t);
    await s.notify("987", "x");
    expect(getState(db, "monday_calls:2026-12-01")).toBe("3");
  });

  it("stops at the daily budget without calling fetch", async () => {
    setState(db, "monday_calls:2026-12-01", "150");
    await expect(sink().push(t)).rejects.toBeInstanceOf(MondayBudgetError);
    await expect(sink({ notifyUserIds: ["1"] }).notify("987", "x")).rejects.toBeInstanceOf(MondayBudgetError);
    expect(reqs).toHaveLength(0);
  });

  it("throws on a GraphQL errors body", async () => {
    reply = () => ({ errors: [{ message: "Column not found" }] });
    await expect(sink().push(t)).rejects.toThrow(/Column not found/);
  });

  it("throws on an HTTP error and never leaks the token", async () => {
    const failing = (async () => new Response("nope", { status: 500 })) as typeof fetch;
    const s = new MondayTaskSink(
      { token: "secret-tok", boardId: "123", notifyUserIds: [] },
      { db, clock: new FakeClock(T0), dailyBudget: 150, fetchFn: failing },
    );
    const err = (await s.push(t).then(
      () => null,
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/500/);
    expect(err.message).not.toContain("secret-tok");
  });

  it("pullUpdates is not part of the MVP", async () => {
    await expect(sink().pullUpdates(T0)).rejects.toThrow(/later plan/);
  });
});
