/**
 * Build a SANDBOX Airtable base from fixtures/airtable-schema.sanitized.json (metadata only).
 *
 *   AIRTABLE_SANDBOX_TOKEN=… npm run sandbox:base -- --base <sandbox base id>
 *
 * Creates, in an existing empty base:
 * - `Apprentice Dashboard`: the allow-listed identity fields + the four check-in blocks (same
 *   names and types; select options get placeholder text, plus generic words the bot needs).
 * - `Employment Partnerships` and `Employment Follow-ups`: their allow-listed fields.
 * - `Bot· Check-ins` per docs/data-layer.md §3, with field descriptions.
 * New field ids are fine: resolveFieldIds falls back to names. Tables that already exist (by
 * name) are left alone. Never reads AIRTABLE_TOKEN. Refuses a base that holds Farming Hope's
 * real table ids. Token scopes: schema.bases:read + schema.bases:write.
 * Optional by hand afterwards: tick "Limit record selection to a single record" on `Apprentice`.
 */
// No dotenv here: the sandbox token comes from the command line only, and tests import this file.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  APPRENTICE_FIELDS,
  BOT_CHECKINS,
  CHECKIN_BLOCKS,
  FOLLOWUP_FIELDS,
  PARTNER_FIELDS,
  THEIR_TABLES,
  UNREAD_TABLES,
  type FieldSpec,
} from "../src/config/airtableMap.js";

interface FixtureField {
  id: string;
  name: string;
  type: string;
  options?: { choices?: unknown[] };
}
interface Fixture {
  tables: { id: string; name: string; fields: FixtureField[] }[];
}

/** Airtable "create field" body (Web API: POST /v0/meta/bases/{baseId}/tables). */
export interface FieldDef {
  name: string;
  type: string;
  description?: string;
  options?: Record<string, unknown>;
}
export interface TableDef {
  name: string;
  description?: string;
  fields: FieldDef[];
}

const LINK_PLACEHOLDER = "__APPRENTICE_TABLE_ID__";

/** Generic option words the bot itself relies on in a sandbox (never copied from their base). */
const SANDBOX_CHOICES: Record<string, readonly string[]> = {
  "apprentices.status": ["Graduate"],
  "apprentices.languages": ["English", "Spanish"],
};

const choices = (names: readonly string[]) => ({ choices: names.map((name) => ({ name })) });

function optionsFor(type: string, n: { precision?: number; choices?: readonly string[] } = {}): Record<string, unknown> | undefined {
  switch (type) {
    case "singleSelect":
    case "multipleSelects":
      return choices(n.choices && n.choices.length > 0 ? n.choices : ["Choice 1"]);
    case "date":
      return { dateFormat: { name: "iso" } };
    case "dateTime":
      return { dateFormat: { name: "iso" }, timeFormat: { name: "24hour" }, timeZone: "America/Los_Angeles" };
    case "currency":
      return { precision: 2, symbol: "$" };
    case "number":
      return { precision: n.precision ?? 1 };
    case "checkbox":
      return { icon: "check", color: "greenBright" };
    default:
      return undefined;
  }
}

/** Same name and type as their field; selects get placeholder options (count from the fixture). */
function fromSpec(spec: FieldSpec, fixture: Fixture): FieldDef {
  const live = fixture.tables.flatMap((t) => t.fields).find((f) => f.id === spec.id);
  const count = Math.max(1, live?.options?.choices?.length ?? 1);
  const generic = [...(SANDBOX_CHOICES[spec.key] ?? []), ...(spec.options ?? [])];
  const names = [...generic];
  for (let i = names.length + 1; i <= Math.max(count, generic.length); i++) names.push(`Choice ${i}`);
  const options = optionsFor(spec.type, { choices: names });
  return { name: spec.name, type: spec.type, ...(options ? { options } : {}) };
}

const BOT_FIELDS: Record<keyof typeof BOT_CHECKINS.fields, { type: string; description: string; options?: Record<string, unknown> }> = {
  checkIn: { type: "singleLineText", description: "<first name> · <milestone> · <due month>" },
  apprentice: { type: "multipleRecordLinks", description: "The person. Bot writes the record id; never reads through it.", options: { linkedTableId: LINK_PLACEHOLDER } },
  milestone: { type: "singleSelect", description: "From graduation (End Date).", options: choices(Object.values(BOT_CHECKINS.choices.milestone)) },
  dueOn: { type: "date", description: "Graduation + 1 / 3 / 6 / 12 calendar months." },
  status: { type: "singleSelect", description: "Where the check-in stands.", options: choices(Object.values(BOT_CHECKINS.choices.status)) },
  answeredOn: { type: "date", description: "Local date of the reply." },
  employed: { type: "singleSelect", description: "As answered.", options: choices(Object.values(BOT_CHECKINS.choices.yesNoUnclear)) },
  employer: { type: "singleLineText", description: "As the grad wrote it, trimmed." },
  employerIsPartner: { type: "checkbox", description: "Exact match to Employment Partnerships." },
  jobTitle: { type: "singleLineText", description: "Job title as answered." },
  wagePerHour: { type: "currency", description: "Only when pay basis is hourly, or converted by staff." },
  payBasis: { type: "singleSelect", description: "How the pay was stated.", options: choices(Object.values(BOT_CHECKINS.choices.payBasis)) },
  hoursPerWeek: { type: "number", description: "Hours per week (1 dp).", options: { precision: 1 } },
  ftPt: { type: "singleSelect", description: "Derived from hours (threshold: ask FH).", options: choices(Object.values(BOT_CHECKINS.choices.ftPt)) },
  jobStartDate: { type: "date", description: "Optional." },
  sameEmployer: { type: "singleSelect", description: "Retention signal.", options: choices(Object.values(BOT_CHECKINS.choices.yesNoUnknown)) },
  source: { type: "singleSelect", description: "Where the answer came from.", options: choices(Object.values(BOT_CHECKINS.choices.source)) },
  confidence: { type: "number", description: "0-1. Normalizer + NLU.", options: { precision: 2 } },
  needsReview: { type: "checkbox", description: "True when any review reason exists." },
  reviewReasons: { type: "multipleSelects", description: "Why staff should look.", options: choices(Object.values(BOT_CHECKINS.choices.reviewReasons)) },
  summary: { type: "multilineText", description: "Templated by code, not an LLM." },
  staffEmployed: { type: "singleSelect", description: "Staff correction. Wins over the bot value.", options: choices(["Yes", "No"]) },
  staffWage: { type: "currency", description: "Staff correction. Wins over the bot value." },
  decision: { type: "singleSelect", description: "Staff gate for write-back.", options: choices(Object.values(BOT_CHECKINS.choices.decision)) },
  writeBack: { type: "singleSelect", description: "Write-back state (bot).", options: choices(Object.values(BOT_CHECKINS.choices.writeBack)) },
  writtenBackOn: { type: "date", description: "When the bot wrote the approved values back." },
};

/** Table definitions in creation order. `Bot· Check-ins` links to the apprentice table (filled in at create time). */
export function sandboxTables(fixture: Fixture): TableDef[] {
  const blocks = Object.values(CHECKIN_BLOCKS).flatMap((b) => Object.values(b));
  return [
    { name: THEIR_TABLES.apprentices.name, fields: [...APPRENTICE_FIELDS, ...blocks].map((s) => fromSpec(s, fixture)) },
    { name: THEIR_TABLES.partners.name, fields: PARTNER_FIELDS.map((s) => fromSpec(s, fixture)) },
    {
      name: THEIR_TABLES.followups.name,
      // Their primary field is a denied one; the sandbox gets a neutral placeholder primary.
      fields: [{ name: "Row", type: "singleLineText" }, ...FOLLOWUP_FIELDS.map((s) => fromSpec(s, fixture))],
    },
    {
      name: BOT_CHECKINS.table,
      description: "One row per check-in the bot ran. Written by the Still There? bot; Staff:/Decision columns by staff.",
      fields: (Object.keys(BOT_FIELDS) as (keyof typeof BOT_FIELDS)[]).map((k) => {
        const f = BOT_FIELDS[k];
        const options = f.options ?? optionsFor(f.type);
        return { name: BOT_CHECKINS.fields[k], type: f.type, description: f.description, ...(options ? { options } : {}) };
      }),
    },
  ];
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { base: { type: "string" } } });
  const baseId = values.base;
  const token = process.env.AIRTABLE_SANDBOX_TOKEN ?? "";
  if (!baseId || !/^app[A-Za-z0-9]{14}$/.test(baseId)) throw new Error("usage: npm run sandbox:base -- --base <sandbox base id (app…)>");
  if (!token) throw new Error("AIRTABLE_SANDBOX_TOKEN is not set (needs schema.bases:read + schema.bases:write)");

  const url = `https://api.airtable.com/v0/meta/bases/${baseId}/tables`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`reading the base schema failed (${res.status}); does the token have schema.bases:read on this base?`);
  const existing = ((await res.json()) as { tables: { id: string; name: string }[] }).tables;
  const realIds = new Set<string>([...Object.values(THEIR_TABLES), ...UNREAD_TABLES].map((t) => t.id));
  if (existing.some((t) => realIds.has(t.id))) throw new Error("refusing: this base holds Farming Hope's real tables. Use a sandbox base.");

  const fixture = JSON.parse(readFileSync(new URL("../fixtures/airtable-schema.sanitized.json", import.meta.url), "utf8")) as Fixture;
  const byName = new Map(existing.map((t) => [t.name, t.id]));

  for (const def of sandboxTables(fixture)) {
    if (byName.has(def.name)) {
      console.log(`exists: ${def.name}`);
      continue;
    }
    const apprenticeId = byName.get(THEIR_TABLES.apprentices.name);
    const fields = def.fields.map((f) =>
      f.options?.linkedTableId === LINK_PLACEHOLDER ? { ...f, options: { linkedTableId: apprenticeId } } : f,
    );
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...def, fields }) });
    if (!r.ok) {
      const code = ((await r.json().catch(() => ({}))) as { error?: { type?: string } }).error?.type ?? "ERROR";
      throw new Error(`creating ${def.name} failed: ${code} (${r.status})`);
    }
    const created = (await r.json()) as { id: string };
    byName.set(def.name, created.id);
    console.log(`created: ${def.name} (${fields.length} fields)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : "sandbox:base failed");
    process.exitCode = 1;
  });
}
