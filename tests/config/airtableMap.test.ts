import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  APPRENTICE_FIELDS,
  assertAllowed,
  BOT_CHECKINS,
  CHECKIN_BLOCKS,
  DENIED_FIELDS,
  PARTNER_FIELDS,
  READ_ALLOWLIST,
  resolveFieldIds,
  THEIR_TABLES,
  type SchemaSnapshot,
} from "../../src/config/airtableMap.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../fixtures/airtable-schema.sanitized.json", import.meta.url), "utf8"),
) as SchemaSnapshot;

const clone = (s: SchemaSnapshot): SchemaSnapshot => JSON.parse(JSON.stringify(s)) as SchemaSnapshot;

/** Fixture + a synthetic `Bot· Check-ins` table (ids are made up, resolved by name). */
function withBotTable(s: SchemaSnapshot): SchemaSnapshot {
  const out = clone(s);
  out.tables.push({
    id: "tblBOTCHECKINS0001",
    name: BOT_CHECKINS.table,
    fields: Object.entries(BOT_CHECKINS.fields).map(([key, name], i) => ({
      id: `fldBOT${String(i).padStart(11, "0")}`,
      name,
      type: key === "checkIn" ? "singleLineText" : "singleLineText",
    })),
  });
  return out;
}

const resolved = resolveFieldIds(withBotTable(fixture));

describe("resolveFieldIds", () => {
  it("every allow-listed field exists in the fixture with the same id and type", () => {
    const r = resolveFieldIds(fixture);
    expect(r.paused).toEqual([]);
    for (const f of READ_ALLOWLIST) expect(r.ids[f.key]).toBe(f.id);
  });

  it("resolves by name when ids differ (sandbox)", () => {
    const s = clone(fixture);
    let n = 0;
    for (const t of s.tables) {
      t.id = `tblNEW${String(n++).padStart(11, "0")}`;
      for (const f of t.fields) f.id = `fldNEW${String(n++).padStart(11, "0")}`;
    }
    const r = resolveFieldIds(s);
    expect(r.paused).toEqual([]);
    for (const f of READ_ALLOWLIST) {
      expect(r.ids[f.key]).toMatch(/^fldNEW/);
      expect(r.ids[f.key]).not.toBe(f.id);
    }
    // Names are matched inside the right table: "Employer Name" exists in two tables.
    const apprentices = s.tables.find((t) => t.name === THEIR_TABLES.apprentices.name)!;
    const partners = s.tables.find((t) => t.name === THEIR_TABLES.partners.name)!;
    expect(r.ids["g1m.employer"]).toBe(apprentices.fields.find((f) => f.name === "Employer Name")!.id);
    expect(r.ids["partners.employerName"]).toBe(partners.fields.find((f) => f.name === "Employer Name")!.id);
  });

  it("a deleted field or changed type is paused, not fatal", () => {
    const s = clone(fixture);
    const t = s.tables.find((x) => x.id === THEIR_TABLES.apprentices.id)!;
    t.fields = t.fields.filter((f) => f.id !== CHECKIN_BLOCKS.g3m.wage.id);
    t.fields.find((f) => f.id === CHECKIN_BLOCKS.g1m.wage.id)!.type = "singleLineText";
    const r = resolveFieldIds(s);
    expect(r.paused).toEqual(
      expect.arrayContaining([
        { key: "g3m.wage", reason: "missing" },
        { key: "g1m.wage", reason: "type_changed" },
      ]),
    );
    expect(r.paused).toHaveLength(2);
    // Paused fields cannot be requested.
    expect(r.ids["g3m.wage"]).toBeUndefined();
    expect(r.ids["g1m.wage"]).toBeUndefined();
    expect(() => assertAllowed([CHECKIN_BLOCKS.g1m.wage.id], "read", r)).toThrow();
  });

  it("never resolves a name onto a denied field id (rename attack)", () => {
    const s = clone(fixture);
    const t = s.tables.find((x) => x.id === THEIR_TABLES.apprentices.id)!;
    t.fields = t.fields.filter((f) => f.id !== APPRENTICE_FIELDS[2].id); // Cohort deleted
    t.fields.find((f) => f.name === "Case Notes")!.name = "Cohort"; // Case Notes renamed to Cohort
    t.fields.find((f) => f.name === "Cohort")!.type = "singleLineText";
    const r = resolveFieldIds(s);
    expect(r.ids["apprentices.cohort"]).toBeUndefined();
    expect(r.paused).toContainEqual({ key: "apprentices.cohort", reason: "missing" });
    expect(() => assertAllowed(["fldMXNt2B5k0bYdxY"], "read", r)).toThrow("fldMXNt2B5k0bYdxY");
  });

  it("resolves Bot· Check-ins fields by name as bot.<key>, and nothing when the table is absent", () => {
    for (const key of Object.keys(BOT_CHECKINS.fields)) expect(resolved.ids[`bot.${key}`]).toMatch(/^fldBOT/);
    expect(resolved.paused).toEqual([]);
    const bare = resolveFieldIds(fixture);
    expect(Object.keys(bare.ids).some((k) => k.startsWith("bot."))).toBe(false);
  });

  it("a Bot· Check-ins field missing from an existing table is paused", () => {
    const s = withBotTable(fixture);
    const bot = s.tables.find((t) => t.name === BOT_CHECKINS.table)!;
    bot.fields = bot.fields.filter((f) => f.name !== BOT_CHECKINS.fields.summary);
    expect(resolveFieldIds(s).paused).toEqual([{ key: "bot.summary", reason: "missing" }]);
  });

  it("hash is stable and changes when an allow-listed type changes", () => {
    const a = resolveFieldIds(fixture);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(resolveFieldIds(clone(fixture)).hash).toBe(a.hash);
    const s = clone(fixture);
    s.tables.find((x) => x.id === THEIR_TABLES.apprentices.id)!.fields.find((f) => f.id === CHECKIN_BLOCKS.g3m.hours.id)!.type = "number";
    expect(resolveFieldIds(s).hash).not.toBe(a.hash);
    // A change to a field outside the allow-list does not move the hash.
    const d = clone(fixture);
    d.tables.find((x) => x.id === THEIR_TABLES.apprentices.id)!.fields.find((f) => f.name === "Case Notes")!.type = "singleLineText";
    expect(resolveFieldIds(d).hash).toBe(a.hash);
  });
});

describe("assertAllowed", () => {
  it("allow-list and denial list never overlap", () => {
    const allowed = new Set(READ_ALLOWLIST.map((f) => f.id));
    for (const d of DENIED_FIELDS) expect(allowed.has(d.id)).toBe(false);
  });

  it.each(DENIED_FIELDS.map((d) => d.id))("assertAllowed rejects denied field %s for read and write", (id) => {
    expect(() => assertAllowed([id], "read", resolved)).toThrow(id);
    expect(() => assertAllowed([id], "write", resolved)).toThrow(id);
  });

  it("rejects any field of the fixture outside the allow-list", () => {
    const allowed = new Set(Object.values(resolved.ids));
    const other = fixture.tables.flatMap((t) => t.fields.map((f) => f.id)).filter((id) => !allowed.has(id));
    expect(other.length).toBeGreaterThan(50);
    for (const id of other) expect(() => assertAllowed([id], "read", resolved)).toThrow(id);
  });

  it("read mode allows every allow-listed field and every Bot· Check-ins field", () => {
    expect(() => assertAllowed(READ_ALLOWLIST.map((f) => f.id), "read", resolved)).not.toThrow();
    const bot = Object.keys(BOT_CHECKINS.fields).map((k) => resolved.ids[`bot.${k}`]!);
    expect(() => assertAllowed(bot, "read", resolved)).not.toThrow();
  });

  it("write mode allows bot-written Bot· Check-ins fields and RW block fields only", () => {
    const botWritten = Object.keys(BOT_CHECKINS.fields)
      .filter((k) => !(BOT_CHECKINS.staffFields as readonly string[]).includes(k))
      .map((k) => resolved.ids[`bot.${k}`]!);
    expect(() => assertAllowed(botWritten, "write", resolved)).not.toThrow();
    for (const k of BOT_CHECKINS.staffFields) {
      expect(() => assertAllowed([resolved.ids[`bot.${k}`]!], "write", resolved)).toThrow();
    }
    const rw = Object.values(CHECKIN_BLOCKS).flatMap((b) => Object.values(b)).filter((f) => f.access === "RW");
    expect(rw).toHaveLength(36);
    expect(() => assertAllowed(rw.map((f) => f.id), "write", resolved)).not.toThrow();
  });

  it("write mode rejects gift-card, Benefits and identity fields", () => {
    for (const k of ["g3m.giftCard", "g3m.benefits", "g1y.pto", "g6m.k401", "apprentices.name", "apprentices.phone", PARTNER_FIELDS[0].key]) {
      expect(() => assertAllowed([resolved.ids[k]!], "write", resolved)).toThrow();
    }
  });

  it("the error names the id, never a value", () => {
    let msg = "";
    try {
      assertAllowed([CHECKIN_BLOCKS.g1m.date.id, "fldMXNt2B5k0bYdxY"], "read", resolved);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/^field not allowed: fld\w+$/);
    expect(msg).toBe("field not allowed: fldMXNt2B5k0bYdxY");
    // A key that is not a field id (could be a name or a value) is never echoed.
    expect(() => assertAllowed(["Case Notes: secret"], "read", resolved)).toThrow(/^field not allowed: <not a field id>$/);
  });

  it("table-id keys never count as allowed fields", () => {
    for (const [k, v] of Object.entries(resolved.ids)) {
      if (k.startsWith("table.")) expect(() => assertAllowed([v], "read", resolved)).toThrow();
    }
  });
});
