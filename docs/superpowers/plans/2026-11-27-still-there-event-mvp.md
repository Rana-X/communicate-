# Still There? — 4-Hour Event MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A bilingual texting agent that runs a day-90 check-in end to end — console first, then real iMessage — with consent gating every send, LLM-read replies, staff tasks on monday.com, a wide `Bot· Retention` row in Airtable, and a retention-by-cohort report + funder CSV.

**Architecture:** SQLite (`node:sqlite`) is the truth. A pure `transition()` turns (state, event) into effects; one effects runner applies them, and one function (`sendTemplate`) is the only path to `Channel.send`, always behind `canSend()`. Replies become events via a whole-message fast path, then the LLM (AI SDK 7 `generateText` + `Output.object`), else a review task. Integrations (iMessage, monday, Airtable, OpenRouter) sit behind small interfaces with console/fake versions, so every test runs offline.

**Tech Stack:** Node ≥ 22.13, TypeScript 6.0.3 (ESM/NodeNext), `node:sqlite`, zod 4.6.7, ai 7.0.183 + @openrouter/ai-sdk-provider 3.1.0, spectrum-ts 12.16.0 + @spectrum-ts/imessage-local 12.16.0, airtable 0.12.2 + bottleneck 2.19.5, vitest 4.1.12, tsx.

**Spec:** `docs/design.md` (source of truth; esp. §4–§6a, §9, §13, §16).

## Global Constraints

- Runtime: Node `>=22.13`; TypeScript stays `6.0.3` (imessage-local peer-depends on TS 5/6); vitest `4.1.12`. ESM/NodeNext: every relative import ends in `.js`.
- DB: `node:sqlite` only. `SCHEMA_VERSION = 2` — no schema change in this plan. If a task must change `schema.sql`, bump `SCHEMA_VERSION`.
- **Every outbound message is a template** from `src/i18n`. The LLM reads replies only; it never writes a message or writes guesses to Airtable.
- **`canSend(person, purpose)` before every send.** Only `src/fsm/outbound.ts` (and `src/channels/*` internals) may call `.send(`. Sole exception: `scripts/imessage-smoke.ts`, a manual test to the developer's own phone.
- LLM prompt = the reply text only, redacted of phone/email/URL/address. Never add names, phones or ids.
- `MIN_CONFIDENCE = 0.7`; `WAGE_REVIEW_BAND = { min: 16, max: 75 }` $/h. Outside → review task, never auto-accept.
- Keywords `STOP / ALTO / BAJA`, `START`, `HELP / AYUDA` match the **whole message only** ("me dieron de baja" is not STOP).
- Send window `SEND_WINDOW_START=9`–`SEND_WINDOW_END=20` (end exclusive) in the person's `tz`, default `America/Los_Angeles`. `MAX_SENDS_PER_HOUR=20` new conversations.
- Timeouts from `src/fsm/states.ts` `TIMEOUTS` (48 / 144 / 312 h cumulative; mid-flow 72 h; consent nudge 72 h, give up 240 h). `STALE_AFTER_DAYS` from the same file.
- Time: all bot-written timestamps are `clock.now().toISOString()` from an injected `Clock` — never `new Date()` or `datetime('now')` in core logic. Dates are local `'YYYY-MM-DD'`. Money is integer cents per hour.
- Never synced anywhere: phone numbers, raw texts, `case_mgr_org`. Task sink gets first name + cohort + task type (+ link) only. Never store parole/legal status.
- Demo data is fake: phones `+14155550101`–`+14155550120` (555-01xx fictional range).
- Budgets: Airtable `AIRTABLE_MONTHLY_CALL_BUDGET=900` hard stop, 10 records per call, ≤ 5 req/s; monday `MONDAY_DAILY_CALL_BUDGET=150`; LLM `LLM_DAILY_CALL_BUDGET=45`. Write only `Bot·` Airtable tables.
- Only `src/index.ts`, `src/app.ts` and `scripts/*` import `src/config/env.ts`. Everything else takes config as parameters.
- Tests: in `tests/` mirroring `src/`; `:memory:` SQLite via `openDb(":memory:")`; `FakeClock`; no network; pass with `CHANNEL=console`, `TASK_SINK=console`, no API keys.

## Review Focus

1. **Phone handles in odd formats** (`(415) 555-0101`, `4155550101`, `+1 415 555 0101`, an iMessage email handle) — import and inbound routing normalize to E.164; an unroutable handle gets no reply and a low-priority `system` task. → Task 1 (`normalizeUsPhone`), Task 6 (inbound routing test).
2. **Keyword noise** (`"Sí!!"`, `"STOP."`, `"si 👍"`, `"  alto "`) still hits the fast path; `"stop texting my cousin"` does not (goes to LLM). → Task 4.
3. **Double tick / restart mid-send** — running `tick` twice for the same instant never sends twice or opens a second conversation. → Task 9.
4. **`--now` into a quiet hour or across DST** — no sends outside 9–20 local; timeouts that close without sending still apply. → Task 8 (DST), Task 9 (quiet hours).
5. **Messy CSV export** (BOM, quoted commas, blank phone, missing optional columns, re-import of the same file) — bad rows skipped with a reason, re-import creates no duplicates, `case_mgr_org` not imported by default. → Task 13.

---

## Parallel schedule (3 people: A, B, C)

| Time | A (critical path) | B | C |
|---|---|---|---|
| 0:00 | T1 Data core (35m) | T2 Contracts + templates (25m) | T11 iMessage channel + Mac permissions (45m) |
| 0:25 | | T4 NLU fast path (25m) | |
| 0:35 | T5 Transition happy path (35m) | | |
| 0:45 | | | T3 Consent gate (20m) |
| 0:50 | | T10 LLM extraction (30m) | |
| 1:05 | | | T8 Milestones + seed (30m) |
| 1:10 | T6 Engine (40m) | | |
| 1:20 | | T7 Edge cases + timeouts (30m) | |
| 1:35 | | | T14 Metrics + funder CSV (25m) |
| 1:50 | **T9 Console demo + tick --now (30m)** | T13 Airtable CSV + push (40m) | sandbox Airtable base + monday board setup |
| 2:20 | T12 Task sink: monday (30m) | | demo rehearsal on iMessage |
| 2:50–4:00 | integration, full demo run (§9), fixes | | |

Dependencies: T2∥T1∥T11 → T3,T4,T5 → T6∥T7∥T10 → T9 → T12, T13. T8 needs T1+T3. T14 needs T1+T8.

---

### Task 1: Data core — clock, phone, row types, repos, outbox (E1, 35m, lane A)

**Files:**
- Create: `src/util/clock.ts`, `src/util/phone.ts`, `src/db/types.ts`
- Create: `src/db/repos/people.ts`, `placements.ts`, `checkins.ts`, `conversations.ts`, `messages.ts`, `tasks.ts`, `intros.ts`, `syncState.ts`
- Create: `src/sync/outbox.ts` (replace stub)
- Delete: `src/db/repos/.gitkeep`
- Modify: `tsconfig.json` — `"include": ["src", "scripts", "tests"]`
- Test: `tests/helpers/db.ts`, `tests/db/schema.test.ts`, `tests/db/repos.test.ts`, `tests/util/clock.test.ts`, `tests/util/phone.test.ts`

**Interfaces:**
- Consumes: `openDb(path)` from `src/db/db.ts`; `State` from `src/fsm/states.ts`; `TaskType` from `src/sync/taskSink.ts`.
- Produces:
```ts
// src/util/clock.ts
export interface Clock { now(): Date }
export const systemClock: Clock;
export class FakeClock implements Clock { constructor(iso: string); now(): Date; set(iso: string): void; advanceHours(h: number): void; advanceDays(d: number): void }
export function offsetClock(target: Date, base?: Clock): Clock; // starts at `target`, then runs at real speed
export function addDays(date: string, n: number): string;        // 'YYYY-MM-DD' calendar math (UTC-based, no tz)
// src/util/phone.ts
export function normalizeUsPhone(raw: string): string | null;    // -> '+1XXXXXXXXXX' | other '+E.164' kept | null
// src/db/types.ts
export type Lang = "en" | "es";
export type PersonStatus = "active" | "paused" | "opted_out" | "unreachable" | "erased";
export type ConversationKind = "consent" | "checkin" | "inbound" | "intro_target" | "intro_confirm";
export type Milestone = "d30" | "d90" | "d180" | "d365" | "g30" | "g60" | "g90" | "pulse";
export type CheckinStatus = "due" | "sent" | "answered" | "no_response" | "review" | "skipped";
export interface PersonRow { id: number; airtable_id: string | null; first_name: string; lang: Lang; tz: string; cohort_id: number | null; case_mgr_org: string | null; status: PersonStatus }
export interface ChannelRow { id: number; person_id: number; kind: "imessage" | "sms"; e164: string; is_primary: number; active: number; fail_count: number }
export interface PlacementRow { id: number; person_id: number; employer_id: number | null; employer_text: string | null; role: string | null; started_on: string; ended_on: string | null; end_reason: string | null; wage_cents: number | null; source: "airtable" | "checkin" | "staff" }
export interface CheckinRow { id: number; person_id: number; placement_id: number | null; milestone: Milestone; due_on: string; status: CheckinStatus; skip_reason: string | null; employed: "yes" | "no" | "unclear" | null; same_employer: number | null; employer_text: string | null; wage_cents: number | null; needs_help: number | null; confidence: number | null; staff_employed: "yes" | "no" | null; staff_wage_cents: number | null; sent_at: string | null; answered_at: string | null }
export interface ConversationRow { id: number; person_id: number; kind: ConversationKind; checkin_id: number | null; intro_id: number | null; state: State; ctx_json: string; nudges_sent: number; last_out_at: string | null; closed_at: string | null; close_reason: string | null; created_at: string }
export interface TaskRow { id: number; person_id: number | null; checkin_id: number | null; intro_id: number | null; type: TaskType; priority: "urgent" | "normal" | "low"; status: "open" | "done" | "dismissed"; note: string | null; sink: string | null; external_id: string | null; created_at: string }
export interface OutboxRow { id: number; target: "airtable" | "task_sink"; table_name: string; row_id: number; urgent: number; attempts: number }
```
  Repos (all take `db: DatabaseSync` first; every write takes `at: string` ISO where the table has a timestamp; rows cast from `node:sqlite` results):
```ts
// people.ts
insertCohort(db, c: { name: string; graduatedOn?: string; airtableId?: string }): number
findCohortByName(db, name: string): number | null
insertEmployer(db, e: { name: string; airtableId?: string }): number
findEmployerByName(db, name: string): number | null
insertPerson(db, p: { firstName: string; lang?: Lang; tz?: string; cohortId?: number; airtableId?: string; caseMgrOrg?: string }, at: string): number
getPerson(db, id: number): PersonRow | undefined
setPersonStatus(db, id: number, status: PersonStatus, at: string): void
addChannel(db, personId: number, e164: string, at: string, opts?: { kind?: "imessage" | "sms"; source?: string }): number // deactivates the current primary first
deactivateChannel(db, channelId: number, at: string): void
primaryChannel(db, personId: number): ChannelRow | undefined
findPersonByNumber(db, e164: string): PersonRow | undefined // active channels only
// placements.ts
openPlacement(db, p: { personId: number; employerId?: number; employerText?: string; role?: string; startedOn: string; wageCents?: number; source: "airtable" | "checkin" | "staff"; airtableId?: string }, at: string): number
getOpenPlacement(db, personId: number): PlacementRow | undefined
closePlacement(db, id: number, endedOn: string, reason: string, at: string): void
employerName(db, p: PlacementRow): string | null // employers.name, else employer_text
// checkins.ts
ensureCheckin(db, c: { personId: number; placementId: number | null; milestone: Milestone; dueOn: string }): number | null // INSERT OR IGNORE; null = existed
getCheckin(db, id: number): CheckinRow | undefined
listCheckins(db, f: { status?: CheckinStatus; personId?: number; placementId?: number }): CheckinRow[]
updateCheckin(db, id: number, patch: Partial<Omit<CheckinRow, "id" | "person_id" | "placement_id" | "milestone" | "due_on">>): void
// conversations.ts
openConversation(db, c: { personId: number; kind: ConversationKind; checkinId?: number; introId?: number; state: State; ctxJson?: string }, at: string): number // throws on a 2nd active one
getConversation(db, id: number): ConversationRow | undefined
getActiveConversation(db, personId: number): ConversationRow | undefined
listOpenConversations(db): ConversationRow[]
saveConversation(db, id: number, patch: { state?: State; ctxJson?: string; nudgesSent?: number; lastOutAt?: string }, at: string): void
closeConversation(db, id: number, reason: string, at: string): void
countStartedSince(db, sinceIso: string, kinds: ConversationKind[]): number
// messages.ts
insertInbound(db, m: { personId: number | null; conversationId: number | null; body: string; providerId: string; at: string }): number | null // null = duplicate providerId
reserveOutbound(db, m: { personId: number; conversationId: number | null; body: string; templateId: string; dedupeKey: string; at: string }): number | null // status 'queued'; null = dedupeKey exists
markOutbound(db, id: number, status: "sent" | "failed"): void
setLlmJson(db, id: number, json: string): void
// tasks.ts
openTask(db, t: { personId: number | null; type: TaskType; priority: "urgent" | "normal" | "low"; note?: string; checkinId?: number; introId?: number }, at: string): { id: number; created: boolean } // returns the existing open task per (person, type)
getTask(db, id: number): TaskRow | undefined
listTasks(db, f?: { status?: "open" | "done" | "dismissed"; type?: TaskType }): TaskRow[]
setTaskExternal(db, id: number, sink: string, externalId: string): void
// intros.ts
openIntro(db, requesterId: number, expiresAt: string, at: string): number | null // state 'awaiting_staff'; null = requester already has an open intro
// syncState.ts
getState(db, key: string): string | undefined
setState(db, key: string, value: string): void
incrCounter(db, key: string, by?: number): number // returns new value
// src/sync/outbox.ts
enqueue(db, target: "airtable" | "task_sink", table: string, rowId: number, urgent?: boolean): void // INSERT OR IGNORE; upgrades urgent
takeDue(db, target: "airtable" | "task_sink", nowIso: string, limit: number): OutboxRow[] // next_attempt_at null or <= now; urgent first
ack(db, id: number): void // delete
fail(db, id: number, error: string, nextAttemptAt: string): void // attempts+1
```

- [ ] **Step 1: Write the failing tests**

```ts
// tests/helpers/db.ts
export const testDb = () => openDb(":memory:");
export const T0 = "2026-12-01T18:00:00.000Z"; // 10:00 PST

// tests/db/schema.test.ts — one test per §5 rule
it("allows one active conversation per person", () => { /* 2nd openConversation throws; after closeConversation a new one opens */ });
it("allows one open placement per person", () => { /* 2nd openPlacement throws until closePlacement */ });
it("maps an active number to one person", () => { /* addChannel same e164 to 2nd person throws; after deactivateChannel it works */ });
it("addChannel deactivates the old primary (numbers are never overwritten)", () => { /* old row active=0, new row active=1 */ });
it("rejects a duplicate outbound dedupe_key", () => { expect(reserveOutbound(db, {...m, dedupeKey: "checkin:1:checkin_ask.0"})).toBeTypeOf("number"); expect(reserveOutbound(db, {...m, dedupeKey: "checkin:1:checkin_ask.0"})).toBeNull(); });
it("rejects a duplicate inbound provider id", () => { /* 2nd insertInbound -> null */ });
it("returns the existing open task per person and type", () => { const a = openTask(db, t, T0); const b = openTask(db, t, T0); expect(b).toEqual({ id: a.id, created: false }); });
it("dedupes g* check-ins with a NULL placement", () => { expect(ensureCheckin(db, { personId, placementId: null, milestone: "g30", dueOn: "2026-12-01" })).not.toBeNull(); expect(ensureCheckin(db, same)).toBeNull(); });
it("allows one open intro per requester", () => { expect(openIntro(db, 1, T0, T0)).not.toBeNull(); expect(openIntro(db, 1, T0, T0)).toBeNull(); });
it("refuses a database with another SCHEMA_VERSION", () => { /* temp file, PRAGMA user_version = 1, openDb throws /schema version 1/ */ });

// tests/util/clock.test.ts
it("FakeClock advances by hours", () => { const c = new FakeClock(T0); c.advanceHours(48); expect(c.now().toISOString()).toBe("2026-12-03T18:00:00.000Z"); });
it("addDays crosses month and leap boundaries", () => { expect(addDays("2026-12-30", 3)).toBe("2027-01-02"); expect(addDays("2028-02-28", 1)).toBe("2028-02-29"); });

// tests/util/phone.test.ts  (Review Focus 1)
it.each([["(415) 555-0101", "+14155550101"], ["4155550101", "+14155550101"], ["+1 415 555 0101", "+14155550101"], ["1-415-555-0101", "+14155550101"], ["+525512345678", "+525512345678"], ["", null], ["555-0101", null], ["maria@example.com", null]])("normalizeUsPhone(%s)", (raw, want) => expect(normalizeUsPhone(raw)).toBe(want));

// tests/db/repos.test.ts
it("outbox takeDue returns urgent first and skips future retries", () => { /* enqueue a, b(urgent), c then fail(c, 'x', future); takeDue -> [b, a] */ });
it("incrCounter counts from zero", () => { expect(incrCounter(db, "k")).toBe(1); expect(incrCounter(db, "k", 2)).toBe(3); });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/db tests/util`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement the files listed above**

Plain prepared statements; cast rows with `as unknown as XRow`. `openConversation` and friends set `created_at`/`updated_at` from `at` (never the SQL default). `normalizeUsPhone`: strip non-digits except a leading `+`; 10 digits → `+1…`; 11 digits starting `1` → `+…`; leading `+` with 11–15 digits → keep; else `null`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/db tests/util && npx tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/util src/db tests/helpers tests/db tests/util src/sync/outbox.ts tsconfig.json
git commit -m "feat(db): clock, phone normalizer, repos and outbox with schema-rule tests"
```

---

### Task 2: FSM contracts + EN/ES templates (E3, 25m, lane B, parallel with T1)

**Files:**
- Modify: `src/fsm/states.ts` (extend `Event`, add types below; keep existing exports unchanged)
- Create: `src/i18n/index.ts`; replace stubs `src/i18n/en.ts`, `src/i18n/es.ts`
- Test: `tests/i18n/templates.test.ts`

**Interfaces:**
- Consumes: `ReplyExtraction` from `src/nlu/schemas.ts`; `TaskType` from `src/sync/taskSink.ts`.
- Produces (in `src/fsm/states.ts`):
```ts
export type CheckinMilestone = "d30" | "d90" | "d180" | "d365" | "g30" | "g60" | "g90"; // MILESTONE_DUE now uses this
export type TimeoutKind = "nudge1" | "nudge2" | "noResponse" | "midFlowSilence" | "consentNudge" | "consentGiveUp";
export type SendPurpose = "consent_ask" | "checkin" | "reply" | "stop_confirm";
export type CloseReason = "done" | "timeout" | "stop" | "review" | "staff_takeover" | "superseded" | "declined" | "wrong_number";
// Event gains (TIMEOUT changes shape; nothing uses it yet):
//   | { type: "BEGIN_CONSENT" } | { type: "YES" } | { type: "NO" } | { type: "WAGE"; cents: number }
//   | { type: "FREE_TEXT" } | { type: "CRISIS" } | { type: "WRONG_NUMBER" }
//   | { type: "UNPARSED"; reason: "llm_unavailable" | "llm_failed" }
//   | { type: "TIMEOUT"; which: TimeoutKind }
export interface ConvCtx { seq: number; milestone?: CheckinMilestone; employerName?: string | null; firstAskAt?: string; nonText?: number }
export interface CheckinPatch { employed?: "yes" | "no" | "unclear"; sameEmployer?: 0 | 1; employerText?: string | null; wageCents?: number; needsHelp?: boolean; confidence?: number }
export type Effect =
  | { type: "SEND"; template: TemplateId; key: string; purpose: SendPurpose }
  | { type: "SAVE_ANSWER"; patch: CheckinPatch }
  | { type: "CHECKIN_STATUS"; status: "sent" | "answered" | "no_response" | "review" }
  | { type: "TASK"; task: TaskType; priority: "urgent" | "normal" | "low"; note: string }
  | { type: "CONSENT"; granted: boolean; source: "text_reply" | "no_reply"; wording: string }
  | { type: "OPT_OUT" } | { type: "OPT_IN" } | { type: "PAUSE" } | { type: "WRONG_NUMBER" }
  | { type: "NEW_JOB"; employerText: string }
  | { type: "CREATE_INTRO" }
  | { type: "CLOSE"; reason: CloseReason };
```
  In `src/i18n/index.ts`:
```ts
export type TemplateId = "consent_ask" | "consent_nudge" | "consent_yes" | "checkin_ask" | "nudge1" | "nudge2" | "ask_wage" | "ask_how" | "offer_menu" | "lost_job_ack" | "offer_pay_soon" | "offer_leads_soon" | "intro_requested" | "thanks_review" | "stop_confirm" | "start_confirm" | "help_info" | "non_text" | "crisis";
export interface TemplateVars { name: string; staff: string; org: string; staffPhone: string; employer: string }
export const CONSENT_WORDING = "consent-ask-v1";
export function render(id: TemplateId, lang: Lang, vars: TemplateVars): string; // replaces {key}; throws if any {…} remains
```
  `en.ts` / `es.ts` export `en` / `es: Record<TemplateId, string>`. `Lang` from `src/db/types.ts` — if T1 has not landed, declare `type Lang = "en" | "es"` locally in `index.ts` and switch to the import when merging.

- [ ] **Step 1: Write the failing test**

```ts
const ids = Object.keys(en) as TemplateId[];
const vars = { name: "Maria", staff: "Sam", org: "Farming Hope", staffPhone: "(415) 555-0100", employer: "Sunrise Bakery" };
it("has every template in both languages", () => { expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort()); });
it.each(ids)("%s renders with no leftover placeholders in en and es", (id) => { for (const l of ["en", "es"] as const) expect(render(id, l, vars)).not.toMatch(/\{\w+\}/); });
it("throws when a placeholder has no value", () => { expect(() => render("checkin_ask", "en", { ...vars, employer: undefined as unknown as string })).toThrow(); });
it("keeps every text under 400 characters", () => { /* all ids, both langs */ });
it("never mentions record, custody or recovery (neutral lock screen)", () => { for (const t of [...Object.values(en), ...Object.values(es)]) expect(t).not.toMatch(/parole|prison|jail|incarcerat|record|recovery|shelter|c[aá]rcel|prisi[oó]n|antecedentes|libertad condicional/i); });
it("offers STOP in the consent ask and nudge2 offers 1/2", () => { expect(en.consent_ask).toMatch(/STOP/); expect(es.consent_ask).toMatch(/ALTO/); expect(es.nudge2).toMatch(/1 sí \/ 2 no/); });
it("crisis text gives 988 and says the line is not watched 24/7", () => { expect(en.crisis).toMatch(/988/); expect(en.crisis).toMatch(/24\/7/); expect(es.crisis).toMatch(/988/); });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/i18n`
Expected: FAIL — `src/i18n/index.ts` not found.

- [ ] **Step 3: Implement — exact copy (flag `es` for native-speaker review, spec E3)**

| id | en | es |
|---|---|---|
| consent_ask | Hi {name}, it's {staff} from {org}. Can we text you a few quick job check-ins (about 1, 3, 6 and 12 months)? Staff read replies; funders only see totals. It's optional. Reply YES or NO. Reply STOP anytime. Msg & data rates may apply. | Hola {name}, soy {staff} de {org}. ¿Podemos mandarte unos mensajes cortos sobre tu trabajo (más o menos a 1, 3, 6 y 12 meses)? El equipo lee las respuestas; los donantes solo ven totales. Es opcional. Responde SÍ o NO. Responde ALTO cuando quieras. Pueden aplicar tarifas de mensajes y datos. |
| consent_nudge | Hi {name}, {staff} again. OK to send you a few job check-in texts? Reply YES or NO. | Hola {name}, soy {staff} otra vez. ¿Está bien mandarte unos mensajes sobre tu trabajo? Responde SÍ o NO. |
| consent_yes | Thanks {name}! We'll check in now and then. Reply STOP anytime. | ¡Gracias {name}! Te escribiremos de vez en cuando. Responde ALTO cuando quieras. |
| checkin_ask | Hi {name}, {staff} here. Quick check-in: are you still working at {employer}? Reply YES or NO. | Hola {name}, soy {staff}. Pregunta rápida: ¿sigues trabajando en {employer}? Responde SÍ o NO. |
| nudge1 | Hi {name}, just checking: are you still working at {employer}? YES or NO is fine. | Hola {name}, solo para saber: ¿sigues trabajando en {employer}? Con SÍ o NO basta. |
| nudge2 | Last try from {staff}: still working at {employer}? Reply 1 yes / 2 no. | Último intento de {staff}: ¿sigues en {employer}? Responde 1 sí / 2 no. |
| ask_wage | Great! About how much do you make an hour? (Just the number, like 22) | ¡Qué bien! ¿Más o menos cuánto ganas por hora? (Solo el número, como 22) |
| ask_how | Thanks. How's it going there? Anything we can help with? | Gracias. ¿Cómo te va allí? ¿Te podemos ayudar en algo? |
| offer_menu | Thanks {name}! Want something back? Reply 1 for average pay of grads in similar jobs, 2 for job openings, 3 to meet another grad. | ¡Gracias {name}! ¿Quieres algo a cambio? Responde 1 para el pago promedio de otros egresados en trabajos parecidos, 2 para ofertas de trabajo, 3 para conocer a otro egresado. |
| lost_job_ack | Sorry to hear that, {name}. I've told the team and someone will reach out soon. Meanwhile: reply 1 for average pay, 2 for job openings, 3 to meet another grad. | Lo siento mucho, {name}. Ya le avisé al equipo y alguien te va a contactar pronto. Mientras tanto: responde 1 para el pago promedio, 2 para ofertas de trabajo, 3 para conocer a otro egresado. |
| offer_pay_soon | We don't have enough answers yet to share a fair average. We'll text you when we do. | Todavía no tenemos suficientes respuestas para dar un promedio justo. Te avisamos cuando lo tengamos. |
| offer_leads_soon | Got it. Staff will text you current openings from partner employers. | Listo. El equipo te va a mandar ofertas de trabajo de empleadores aliados. |
| intro_requested | Great! Staff will look for a good match. It can take about a week. If there's no match right now, we'll let you know. | ¡Qué bien! El equipo va a buscar a alguien compatible. Puede tardar una semana. Si no hay nadie por ahora, te avisamos. |
| thanks_review | Thanks, {name}! Someone from the team will read this and follow up if needed. | ¡Gracias, {name}! Alguien del equipo lo va a leer y te contacta si hace falta. |
| stop_confirm | You won't get more texts from us. Reply START if you change your mind. | Ya no te mandaremos más mensajes. Responde START si cambias de opinión. |
| start_confirm | Welcome back, {name}. Reply STOP anytime. | Bienvenido/a de nuevo, {name}. Responde ALTO cuando quieras. |
| help_info | This is {staff} from {org}, checking in about jobs. Call or text {staffPhone}. Reply STOP to end texts. | Soy {staff} de {org} y te escribo sobre tu trabajo. Llama o escribe al {staffPhone}. Responde ALTO para no recibir más mensajes. |
| non_text | Thanks! Can you type your answer, or call us at {staffPhone}? | ¡Gracias! ¿Puedes escribir tu respuesta, o llamarnos al {staffPhone}? |
| crisis | {name}, if you're in danger call 911. Call or text 988 anytime to talk to someone. This number isn't watched 24/7, but I've told the team and someone will reach out: {staffPhone}. | {name}, si estás en peligro llama al 911. Llama o escribe al 988 a cualquier hora para hablar con alguien. Este número no se revisa las 24 horas, pero ya le avisé al equipo y alguien te va a contactar: {staffPhone}. |

`render` substitutes only defined values; an undefined value leaves its `{key}` in place, which then throws.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/i18n && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/fsm/states.ts src/i18n tests/i18n
git commit -m "feat(fsm): event/effect contracts and EN/ES templates"
```

---

### Task 3: Consent gate (E2, 20m, lane C, after T1+T2)

**Files:**
- Modify: `src/compliance/consent.ts` (replace stub)
- Test: `tests/compliance/consent.test.ts`

**Interfaces:**
- Consumes: `getPerson`, `setPersonStatus`, `primaryChannel` (T1); `SendPurpose` (T2).
- Produces:
```ts
export type ConsentType = "texts" | "intro" | "wage_stats" | "employer_contact";
export function recordConsent(db, e: { personId: number; type: ConsentType; granted: boolean; source: string; wording?: string; messageId?: number }, at: string): void // append-only
export function currentConsent(db, personId: number, type: ConsentType): boolean | null // latest row; null = no row
export type Gate = { ok: true } | { ok: false; reason: "no_consent" | "opted_out" | "paused" | "unreachable" | "erased" | "no_channel" };
export function canSend(db, personId: number, purpose: SendPurpose): Gate;
export function applyStop(db, personId: number, at: string, messageId?: number): void  // texts=0 (source text_reply) + status opted_out
export function applyStart(db, personId: number, at: string, messageId?: number): void // texts=1 (source text_reply) + status active
```
  Rules for `canSend`, in order: no active primary channel → `no_channel`; `erased` / `unreachable` → blocked; `paused` → blocked unless `stop_confirm`; `opted_out` → blocked unless `stop_confirm`; `consent_ask` → ok only if `currentConsent(texts) === null`; `checkin` / `reply` → ok only if `currentConsent(texts) === true`; `stop_confirm` → ok.

- [ ] **Step 1: Write the failing test**

```ts
it("no consent row means no check-in send", () => { expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "no_consent" }); });
it("no consent row allows exactly the consent ask", () => { expect(canSend(db, p, "consent_ask").ok).toBe(true); });
it("a declined consent blocks the consent ask too", () => { recordConsent(db, { personId: p, type: "texts", granted: false, source: "no_reply" }, T0); expect(canSend(db, p, "consent_ask").ok).toBe(false); });
it("STOP wins over a later intake-form grant", () => { applyStop(db, p, T0); recordConsent(db, { personId: p, type: "texts", granted: true, source: "intake_form", wording: "intake-2026-11" }, T1); expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "opted_out" }); });
it("opted-out people can get one stop confirmation", () => { applyStop(db, p, T0); expect(canSend(db, p, "stop_confirm").ok).toBe(true); });
it("START restores sending", () => { applyStop(db, p, T0); applyStart(db, p, T1); expect(canSend(db, p, "checkin").ok).toBe(true); });
it("paused people get nothing but a stop confirmation (kill switch)", () => { /* setPersonStatus paused -> checkin blocked 'paused' */ });
it("stores the wording version", () => { recordConsent(db, { ...grant, wording: "consent-ask-v1" }, T0); expect(db.prepare("select wording from consent_events").get()).toEqual({ wording: "consent-ask-v1" }); });
it("no channel means no send", () => { /* deactivateChannel -> 'no_channel' */ });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/compliance`
Expected: FAIL — exports missing.

- [ ] **Step 3: Implement `src/compliance/consent.ts`** per the rules above. `currentConsent` = latest row by `id` for (person, type) (index `consent_latest`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/compliance && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/compliance/consent.ts tests/compliance
git commit -m "feat(consent): canSend gate, append-only consent, STOP/START"
```

---

### Task 4: NLU fast path, redaction, `createNlu` (E5, 25m, lane B, after T2)

**Files:**
- Modify: `src/nlu/fastpath.ts`, `src/nlu/redact.ts` (replace stubs)
- Create: `src/nlu/index.ts`
- Test: `tests/nlu/fastpath.test.ts`, `tests/nlu/redact.test.ts`, `tests/nlu/index.test.ts`

**Interfaces:**
- Consumes: `Event`, `State` (T2); `ReplyExtraction` (existing).
- Produces:
```ts
// fastpath.ts
export function normalize(s: string): string; // NFD, strip diacritics, lowercase, trim, collapse spaces, strip leading/trailing non-letter/digit chars (keep a leading "$")
export function fastPath(body: string, state: State | null): Event | null;
// redact.ts
export function redact(text: string): string; // phones -> "[phone]", emails -> "[email]", URLs -> "[url]", street addresses -> "[address]"
// index.ts
export type ExtractResult = { ok: true; extraction: ReplyExtraction; json: string } | { ok: false; reason: "budget" | "failed" };
export type ExtractFn = (redactedBody: string) => Promise<ExtractResult>;
export interface ParseResult { event: Event; llmJson?: string }
export interface Nlu { parse(body: string, state: State | null): Promise<ParseResult> }
export function createNlu(opts: { extract?: ExtractFn }): Nlu;
```
  `fastPath` order (on `normalize(body)`): 1) whole-message keyword in any state — STOP: `stop, stopall, unsubscribe, cancel, end, quit, alto, baja`; START: `start, unstop, empezar`; HELP: `help, info, ayuda`. 2) crisis substring in any state — `hurt myself, kill myself, suicid, end my life, want to die, evicted tonight, nowhere to sleep, not safe, unsafe, hacerme dano, matarme, quiero morir, no estoy a salvo, me desalojan hoy, no tengo donde dormir` → `CRISIS`. 3) whole-message wrong number — `wrong number, who is this, whos this, numero equivocado, quien es, quien eres` → `WRONG_NUMBER`. 4) state-aware: in `ASK_CONSENT`/`ASK_EMPLOYED` yes = `yes, y, yeah, yep, si, ok, okay, claro, 1` → `YES`; no = `no, nope, n, 2` → `NO`; in `ASK_WAGE` a bare hourly number (`24`, `$24`, `24/hr`, `$24.50 la hora`, `22 an hour`, `18 por hora`) → `WAGE{cents}`; in `OFFER`, `IDLE` or `null`, exactly `1|2|3` → `CHOICE`. Else `null`.
  `createNlu.parse`: `fastPath` hit → `{event}`. Else if `state === "ASK_HOW"` and (no `extract` or extract fails) → `FREE_TEXT`. Else no `extract` → `UNPARSED{llm_unavailable}`. Else `extract(redact(body))`: ok → `{ event: { type: "REPLY", extraction }, llmJson: json }`; `budget` → `UNPARSED{llm_unavailable}`; `failed` → `UNPARSED{llm_failed}`.

- [ ] **Step 1: Write the failing tests**

```ts
// fastpath — Review Focus 2
it.each(["STOP", "stop.", "  Alto ", "BAJA", "Baja!"])("%s is STOP anywhere", (b) => expect(fastPath(b, "ASK_WAGE")).toEqual({ type: "STOP" }));
it.each(["me dieron de baja", "stop texting my cousin", "no stop"])("%s is not STOP", (b) => expect(fastPath(b, "ASK_EMPLOYED")?.type).not.toBe("STOP"));
it.each(["Sí!!", "si 👍", "SI", "yes", "1"])("%s is YES in ASK_EMPLOYED", (b) => expect(fastPath(b, "ASK_EMPLOYED")).toEqual({ type: "YES" }));
it("'1' is CHOICE in OFFER, not YES", () => expect(fastPath("1", "OFFER")).toEqual({ type: "CHOICE", option: 1 }));
it.each([["24", 2400], ["$24", 2400], ["24/hr", 2400], ["$24.50 la hora", 2450], ["22 an hour", 2200]])("%s is a wage in ASK_WAGE", (b, c) => expect(fastPath(b, "ASK_WAGE")).toEqual({ type: "WAGE", cents: c }));
it("'1900 every two weeks' is not a wage", () => expect(fastPath("1900 every two weeks", "ASK_WAGE")).toBeNull());
it.each(["I want to hurt myself", "me quiero morir", "I'm getting evicted tonight"])("%s is CRISIS", (b) => expect(fastPath(b, "ASK_HOW")).toEqual({ type: "CRISIS" }));
it("STOP beats crisis words only when the whole message is STOP", () => expect(fastPath("STOP", "ASK_HOW")).toEqual({ type: "STOP" }));
it.each(["Who is this?", "número equivocado"])("%s is WRONG_NUMBER", (b) => expect(fastPath(b, "ASK_EMPLOYED")).toEqual({ type: "WRONG_NUMBER" }));
it("free text returns null", () => expect(fastPath("sí, sigo en Tartine, $24", "ASK_EMPLOYED")).toBeNull());

// redact
it("removes phone, email, url, address but keeps wages", () => {
  expect(redact("call 415-555-0123 or maria@x.com, see https://x.co, 123 Main St. I make $24"))
    .toBe("call [phone] or [email], see [url], [address]. I make $24");
});

// index
it("never sends unredacted text to the LLM", async () => { const seen: string[] = []; const nlu = createNlu({ extract: async (t) => { seen.push(t); return { ok: false, reason: "failed" }; } }); await nlu.parse("text me at 415 555 0123", "ASK_EMPLOYED"); expect(seen[0]).not.toMatch(/555/); });
it("without an LLM, unclear text is UNPARSED", async () => expect((await createNlu({}).parse("más o menos", "ASK_EMPLOYED")).event).toEqual({ type: "UNPARSED", reason: "llm_unavailable" }));
it("without an LLM, ASK_HOW text is accepted as FREE_TEXT", async () => expect((await createNlu({}).parse("todo bien", "ASK_HOW")).event).toEqual({ type: "FREE_TEXT" }));
it("an extraction becomes a REPLY with llmJson", async () => { /* extract returns ok -> event.type REPLY, llmJson === json */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/nlu`
Expected: FAIL — exports missing.

- [ ] **Step 3: Implement** per the rules above. Phone pattern: a run of `[+()\d][\d\s().-]{8,}\d` counted as a phone only if it holds ≥ 10 digits. Address: `\b\d{1,5}\s+(\w+\s){0,3}(st|street|ave|avenue|blvd|rd|road|dr|drive|calle|ave\.)\b\.?` (case-insensitive).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/nlu && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/nlu tests/nlu
git commit -m "feat(nlu): whole-message fast path, redaction, createNlu fallback chain"
```

---

### Task 5: Pure transition — happy path + keywords (E3, 35m, lane A, after T1+T2)

**Files:**
- Modify: `src/fsm/transition.ts` (replace stub)
- Test: `tests/fsm/transition.test.ts`

**Interfaces:**
- Consumes: `State`, `Event`, `Effect`, `ConvCtx`, `CheckinPatch` (T2); `ConversationKind` (T1); `MIN_CONFIDENCE`, `WAGE_REVIEW_BAND` (existing); `CONSENT_WORDING` (T2).
- Produces:
```ts
export interface TransitionInput { kind: ConversationKind; state: State; ctx: ConvCtx; nudgesSent: number; now: string }
export interface TransitionResult { state: State; ctx: ConvCtx; nudgesSent: number; effects: Effect[] }
export function transition(input: TransitionInput, event: Event): TransitionResult; // pure; unknown (state, event) -> unchanged state, no effects, never throws
export function sameEmployer(reported: string | null, current: string | null | undefined): boolean; // null reported -> true; else accent/case-insensitive "either contains the other"
```
  **SEND key rule:** `key = \`${template}.${ctx.seq}\``, then `ctx.seq += 1`. (The runner prefixes `checkin:<id>:` or `conv:<id>:`.)
  `purpose`: `consent_ask` for consent_ask/consent_nudge; `checkin` for checkin_ask/nudge1/nudge2; `stop_confirm` for stop_confirm; `reply` for everything else.

  **Rows (this task):**

| kind / state | event | → state | effects, in order |
|---|---|---|---|
| consent / IDLE | BEGIN_CONSENT | ASK_CONSENT | ctx.firstAskAt = now; SEND consent_ask |
| consent / ASK_CONSENT | YES | CLOSED | CONSENT granted, text_reply, CONSENT_WORDING; SEND consent_yes; CLOSE done |
| consent / ASK_CONSENT | NO | CLOSED | OPT_OUT (writes texts = 0); SEND stop_confirm; CLOSE declined |
| checkin / IDLE | MILESTONE_DUE m | ASK_EMPLOYED | ctx.milestone = m, ctx.firstAskAt = now; SEND checkin_ask; CHECKIN_STATUS sent |
| checkin / ASK_EMPLOYED | YES | ASK_WAGE | SAVE_ANSWER {employed yes, sameEmployer 1, confidence 1}; CHECKIN_STATUS answered; SEND ask_wage |
| checkin / ASK_EMPLOYED | NO | OFFER | SAVE_ANSWER {employed no, confidence 1}; CHECKIN_STATUS answered; TASK lost_job urgent `said not working (<m>)`; SEND lost_job_ack |
| checkin / ASK_EMPLOYED | REPLY employed yes, conf ≥ 0.7, intent answer | ASK_WAGE, or ASK_HOW if wage in band | SAVE_ANSWER {employed yes, confidence, employerText, sameEmployer = sameEmployer(employer, ctx.employerName) ? 1 : 0, wageCents if in band}; if sameEmployer 0 → NEW_JOB {employerText}; CHECKIN_STATUS answered; SEND ask_wage or ask_how |
| checkin / ASK_EMPLOYED | REPLY employed no, conf ≥ 0.7 | OFFER | same as NO, with confidence |
| checkin / ASK_WAGE | WAGE c, or REPLY with wage_per_hour | ASK_HOW | in band → SAVE_ANSWER {wageCents}; else TASK review normal `wage outside 16-75`; SEND ask_how |
| checkin / ASK_HOW | FREE_TEXT | OFFER | SEND offer_menu |
| checkin / ASK_HOW | REPLY | OFFER | SAVE_ANSWER {needsHelp}; if needs_help → TASK needs_help normal `asked for help`; SEND offer_menu |
| any / OFFER | CHOICE 1 | CLOSED | SEND offer_pay_soon; CLOSE done |
| any / OFFER | CHOICE 2 | CLOSED | SEND offer_leads_soon; CLOSE done |
| any / OFFER | CHOICE 3, or REPLY intent wants_intro | CLOSED | CREATE_INTRO; SEND intro_requested; CLOSE done |
| any / OFFER | anything else (not a global keyword) | CLOSED | CLOSE done (no send) |
| any open state | STOP | CLOSED | OPT_OUT; SEND stop_confirm; CLOSE stop |
| any / IDLE | START | CLOSED | OPT_IN; SEND start_confirm; CLOSE done |
| any open state | HELP | unchanged | SEND help_info |

  Intent rows (stop, wrong_number, help — Task 7) are checked before the `employed` rows. Notes are staff-facing, short, never quote the reply.

- [ ] **Step 1: Write the failing test** (table-driven; helper `run(kind, state, event, ctx?)`)

```ts
const base = (kind, state, ctx = { seq: 0 }) => ({ kind, state, ctx, nudgesSent: 0, now: T0 });
it("starts a check-in with the ask and marks it sent", () => {
  const r = transition(base("checkin", "IDLE"), { type: "MILESTONE_DUE", milestone: "d90" });
  expect(r.state).toBe("ASK_EMPLOYED");
  expect(r.effects).toEqual([{ type: "SEND", template: "checkin_ask", key: "checkin_ask.0", purpose: "checkin" }, { type: "CHECKIN_STATUS", status: "sent" }]);
  expect(r.ctx).toMatchObject({ seq: 1, milestone: "d90", firstAskAt: T0 });
});
it("YES -> ASK_WAGE, saves employed+retained", () => { /* effects[0] SAVE_ANSWER {employed:"yes", sameEmployer:1, confidence:1} */ });
it("NO -> urgent lost_job task + lost_job_ack, state OFFER", () => { /* TASK {task:"lost_job", priority:"urgent"} present; last SEND template lost_job_ack */ });
it("REPLY at a new employer opens a new job and counts as not retained", () => { /* ctx.employerName "Sunrise Bakery", extraction employer "Mission Deli" -> sameEmployer 0 + NEW_JOB */ });
it("REPLY with an in-band wage skips ASK_WAGE", () => { /* wage 24 -> state ASK_HOW, SAVE_ANSWER.wageCents 2400 */ });
it("wage 12/h is never auto-accepted", () => { /* ASK_WAGE + WAGE 1200 -> no SAVE_ANSWER, TASK review, SEND ask_how */ });
it("OFFER 3 creates an intro", () => { /* effects: CREATE_INTRO, SEND intro_requested, CLOSE done */ });
it("STOP mid-flow opts out, confirms once, closes, keeps answers", () => { /* from ASK_HOW: [OPT_OUT, SEND stop_confirm (purpose stop_confirm), CLOSE stop]; no SAVE_ANSWER removal effects */ });
it("consent YES records the wording version", () => { /* CONSENT {granted:true, source:"text_reply", wording:"consent-ask-v1"} */ });
it("an unknown (state, event) pair is a no-op", () => { const r = transition(base("checkin", "ASK_WAGE"), { type: "CHOICE", option: 2 }); expect(r.effects).toEqual([]); expect(r.state).toBe("ASK_WAGE"); });
it("is pure: same input, same output", () => { /* deep-equal two calls; input object not mutated */ });
it("sameEmployer ignores case and accents", () => { expect(sameEmployer("la cocina café", "La Cocina Cafe")).toBe(true); expect(sameEmployer(null, "X")).toBe(true); expect(sameEmployer("Mission Deli", "Sunrise Bakery")).toBe(false); });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/fsm/transition.test.ts`
Expected: FAIL — `transition` not exported.

- [ ] **Step 3: Implement `transition()`** as a `switch` on `state` then `event.type`, global keywords (STOP/HELP) checked first. Copy `ctx` (never mutate input).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/fsm && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/fsm/transition.ts tests/fsm/transition.test.ts
git commit -m "feat(fsm): pure transition for consent, check-in happy path and keywords"
```

---

### Task 6: Engine — outbound gate, effects runner, inbound router (E3/E2, 40m, lane A, after T3+T4+T5)

**Files:**
- Create: `src/fsm/outbound.ts`, `src/fsm/engine.ts`
- Modify: `src/fsm/effects.ts` (replace stub)
- Test: `tests/helpers/fakeChannel.ts`, `tests/helpers/fixtures.ts`, `tests/fsm/engine.test.ts`, `tests/fsm/sendGuard.test.ts`

**Interfaces:**
- Consumes: repos + outbox + `normalizeUsPhone` (T1); `canSend`, `recordConsent`, `applyStop`, `applyStart` (T3); `Nlu` (T4); `transition` (T5); `render`, `TemplateVars` (T2); `Channel`, `InboundMessage` (existing).
- Produces:
```ts
// src/fsm/engine.ts
export interface AppConfig { staffName: string; staffPhone: string; orgName: string; sendWindow: { start: number; end: number }; maxSendsPerHour: number }
export interface EngineDeps { db: DatabaseSync; channel: Channel; clock: Clock; nlu: Nlu; cfg: AppConfig }
export type InboundOutcome = "ignored_group" | "unknown_number" | "duplicate" | "ignored_opted_out" | "handled";
export function handleInbound(deps: EngineDeps, msg: InboundMessage): Promise<InboundOutcome>;
export function startConsent(deps: EngineDeps, personId: number): Promise<"started" | "blocked">;
export function startCheckin(deps: EngineDeps, checkinId: number): Promise<"started" | "blocked">;
export function applyTimeout(deps: EngineDeps, conversationId: number, which: TimeoutKind): Promise<void>;
// src/fsm/outbound.ts — the ONLY caller of Channel.send
export function sendTemplate(deps: EngineDeps, req: { personId: number; conversationId: number | null; template: TemplateId; dedupeKey: string; purpose: SendPurpose }): Promise<"sent" | "blocked" | "duplicate" | "failed">;
// src/fsm/effects.ts
export function runEffects(deps: EngineDeps, conv: ConversationRow, effects: Effect[], inboundMessageId?: number): Promise<void>;
```
  `sendTemplate`: `canSend` → not ok: `"blocked"` (nothing written). No primary channel → `"blocked"`. Render with vars `{ name: first_name, staff, org, staffPhone, employer: ctx.employerName ?? (lang es ? "tu trabajo" : "your job") }`. `reserveOutbound` (status queued) **before** `channel.send`; null → `"duplicate"`. Send ok → `markOutbound sent` + `saveConversation(lastOutAt)`; throw → `markOutbound failed`, `fail_count + 1`, `"failed"`.
  `runEffects`: all non-SEND effects in one transaction (`BEGIN`/`COMMIT`), then SENDs in order. Dedupe prefix: `checkin:<checkin_id>:` if the conversation has a check-in, else `conv:<id>:`. Mapping: SAVE_ANSWER → `updateCheckin` + `enqueue("airtable","checkins",id)`; CHECKIN_STATUS → status + `sent_at`/`answered_at`; TASK → `openTask` (+ checkin/intro ids) + `enqueue("task_sink","tasks",id, priority==="urgent")` only if created; CONSENT → `recordConsent(texts, …, messageId)`; OPT_OUT/OPT_IN → `applyStop`/`applyStart`; PAUSE → status paused; WRONG_NUMBER → deactivate primary channel + status unreachable; NEW_JOB → close open placement (`changed_job`, local today), skip its other `due` check-ins (`placement_ended`), open a new placement (`source: "checkin"`, `employerText`, started local today); CREATE_INTRO → `openIntro(expires now+168h)`, if created → TASK intro_approve normal with `introId`; CLOSE → `closeConversation`.
  `handleInbound`: group → `ignored_group`. `normalizeUsPhone(from)` → find person; none → store message (person null), `openTask(system, low, "unknown number texted")`, no reply → `unknown_number`. `insertInbound` null → `duplicate`. Person `opted_out` and event ≠ START → `ignored_opted_out` (message stored, no reply). Event = `NON_TEXT` if `msg.nonText`, else `nlu.parse(body, conv?.state ?? null)` (store `llmJson`). No active conversation → open `inbound` / `IDLE`. Run `transition`, save conversation (state, ctx, nudges) in the same transaction as the effects, then sends.
  `startCheckin`: blocked if an active conversation exists or `canSend(checkin)` fails; if consent is explicitly false → `updateCheckin(skipped, "no_consent")`. Else open `checkin` conversation with `ctx.employerName = employerName(open placement)` and step `MILESTONE_DUE`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/helpers/fakeChannel.ts
export class FakeChannel implements Channel { kind = "console" as const; sent: { to: string; body: string }[] = []; failNext = false; async send(to, body) { if (this.failNext) { this.failNext = false; throw new Error("x"); } this.sent.push({ to, body }); return {}; } async *inbound() {} }
// tests/helpers/fixtures.ts
export function makePerson(db, o?: { lang?: Lang; consent?: boolean | null; phone?: string }): { personId: number; placementId: number; phone: string } // employer "Sunrise Bakery", started 2026-09-02
export function makeDeps(db, clock): EngineDeps & { channel: FakeChannel } // createNlu({}), cfg staff "Sam", phone "(415) 555-0100", org "Farming Hope", window 9-20, 20/h
const inMsg = (from, body, id = randomUUID()) => ({ providerId: id, from, body, receivedAt: clock.now() });

it("runs the EN happy path end to end", async () => {
  const id = ensureCheckin(db, { personId, placementId, milestone: "d90", dueOn: "2026-12-01" })!;
  expect(await startCheckin(deps, id)).toBe("started");
  for (const b of ["yes", "$24", "pretty good", "3"]) await handleInbound(deps, inMsg(phone, b));
  expect(deps.channel.sent.map((s) => s.body)).toEqual([render("checkin_ask","en",v), render("ask_wage","en",v), render("ask_how","en",v), render("offer_menu","en",v), render("intro_requested","en",v)]);
  expect(getCheckin(db, id)).toMatchObject({ status: "answered", employed: "yes", same_employer: 1, wage_cents: 2400 });
  expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "intro_approve" }));
  expect(takeDue(db, "airtable", T0, 10).map((o) => o.row_id)).toEqual([id]);
});
it("runs the ES path with 'sí' and Spanish templates", async () => { /* lang es, replies "Sí", "18", "bien", "1" -> es copy */ });
it("never calls channel.send when canSend fails", async () => { /* consent null person: startCheckin -> "blocked", sent.length 0, no messages row */ });
it("STOP mid-flow: one confirmation, conversation closed, partial answer kept", async () => { /* after "yes" then "ALTO": last body = stop_confirm es; getActiveConversation undefined; checkin employed 'yes' */ });
it("ignores a replayed inbound provider id", async () => { /* same providerId twice -> 2nd 'duplicate', sent count unchanged */ });
it("startCheckin twice sends one ask (dedupe_key)", async () => { /* close the conversation by hand between calls; after the 2nd start channel.sent.length is still 1 */ });
it("unknown number: no reply, low system task", async () => { expect(await handleInbound(deps, inMsg("+14155559999", "hola"))).toBe("unknown_number"); expect(deps.channel.sent).toEqual([]); /* tasks: system, low, person_id null */ });
it("routes '(415) 555-0101'-style handles and drops email handles (Review Focus 1)", async () => { /* person phone +14155550101; from "+1 (415) 555-0101" -> handled; from "x@icloud.com" -> unknown_number */ });
it("opted-out person texting 'ok' gets no reply", async () => { /* applyStop then "ok" -> ignored_opted_out, sent 0 */ });
it("START after STOP re-subscribes and confirms", async () => { /* -> start_confirm, canSend checkin ok */ });
it("grad texts first 'perdí mi trabajo' with no LLM -> review, never ignored", async () => { /* UNPARSED -> handled by T7 rows; here assert outcome 'handled' and an inbound conversation was opened */ });
it("group messages are ignored", async () => { expect(await handleInbound(deps, { ...inMsg(phone, "hi"), isGroup: true })).toBe("ignored_group"); });

// tests/fsm/sendGuard.test.ts — structural guarantee for "every send calls canSend"
it("only outbound.ts and channels call .send(", () => {
  const offenders = walk("src").filter((f) => !f.startsWith("src/channels/") && f !== "src/fsm/outbound.ts").filter((f) => /\.send\(/.test(readFileSync(f, "utf8")));
  expect(offenders).toEqual([]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/fsm/engine.test.ts tests/fsm/sendGuard.test.ts`
Expected: FAIL — engine not found.

- [ ] **Step 3: Implement `outbound.ts`, `effects.ts`, `engine.ts`** per the Interfaces block.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS (whole suite).

- [ ] **Step 5: Commit**

```bash
git add src/fsm tests/fsm tests/helpers
git commit -m "feat(engine): consent-gated sendTemplate, effects runner, inbound router"
```

---

### Task 7: Transition edge cases + timeouts (E3, 30m, lane B, after T5; parallel with T6)

**Files:**
- Modify: `src/fsm/transition.ts`
- Create: `src/fsm/timeouts.ts`
- Test: `tests/fsm/transition.edge.test.ts`, `tests/fsm/timeouts.test.ts`

**Interfaces:**
- Consumes: T5 `transition`; `TIMEOUTS` (existing).
- Produces:
```ts
// src/fsm/timeouts.ts
export function dueTimeout(c: { kind: ConversationKind; state: State; ctx: ConvCtx; nudgesSent: number; lastOutAt: string | null }, now: Date): TimeoutKind | null;
export const SENDING_TIMEOUTS: ReadonlySet<TimeoutKind>; // nudge1, nudge2, consentNudge — deferred in quiet hours
```
  `dueTimeout`: ASK_EMPLOYED — hours since `ctx.firstAskAt`: ≥ `noResponse` → noResponse; ≥ `nudge2` and nudgesSent < 2 → nudge2; ≥ `nudge1` and nudgesSent < 1 → nudge1. ASK_CONSENT — ≥ `consentGiveUp` → consentGiveUp; ≥ `consentNudge` and nudgesSent < 1 → consentNudge. ASK_WAGE / ASK_HOW / OFFER / inbound IDLE — hours since `lastOutAt` ≥ `midFlowSilence` → midFlowSilence. Else null.

  **Rows added (spec §6a):**

| state | event | → state | effects |
|---|---|---|---|
| ASK_EMPLOYED (checkin) | REPLY conf < 0.7 or employed unclear, or UNPARSED | CLOSED | SEND thanks_review; TASK review normal `reply unclear (<m>)`; CHECKIN_STATUS review; CLOSE review |
| ASK_CONSENT | UNPARSED or low-confidence REPLY | CLOSED | SEND thanks_review; TASK review `consent reply unclear`; CLOSE review |
| ASK_WAGE | UNPARSED, or REPLY without wage | ASK_HOW | TASK review `wage unclear`; SEND ask_how |
| any open | REPLY intent stop, conf ≥ 0.7 | CLOSED | same as STOP |
| any open | REPLY intent stop, conf < 0.7 | CLOSED | PAUSE; TASK review `may want to stop`; CLOSE review (no send) |
| any open | WRONG_NUMBER, or REPLY intent wrong_number | CLOSED | WRONG_NUMBER; TASK wrong_number normal `says wrong number`; CLOSE wrong_number (no send) |
| any open | REPLY intent help | unchanged | SEND help_info |
| any open | CRISIS | CLOSED | SEND crisis; TASK needs_help urgent `crisis words`; CLOSE review |
| any open | NON_TEXT, ctx.nonText 0 | unchanged | ctx.nonText = 1; SEND non_text |
| any open | NON_TEXT, ctx.nonText ≥ 1 | unchanged | TASK review normal `sent media twice` |
| ASK_EMPLOYED | TIMEOUT nudge1 / nudge2 | unchanged | SEND nudge1 / nudge2; nudgesSent = 1 / 2 |
| ASK_EMPLOYED | TIMEOUT noResponse | CLOSED | CHECKIN_STATUS no_response; if ctx.milestone d90 → TASK review `no reply to d90`; CLOSE timeout |
| ASK_CONSENT | TIMEOUT consentNudge | unchanged | SEND consent_nudge; nudgesSent = 1 |
| ASK_CONSENT | TIMEOUT consentGiveUp | CLOSED | CONSENT not granted, no_reply, CONSENT_WORDING; CLOSE timeout (no send) |
| ASK_WAGE / ASK_HOW / OFFER / inbound IDLE | TIMEOUT midFlowSilence | CLOSED | CLOSE timeout (answers kept) |
| any open | STAFF_TAKEOVER | CLOSED | CLOSE staff_takeover |
| inbound / IDLE | REPLY employed no, conf ≥ 0.7 | OFFER | TASK lost_job urgent `texted: lost job`; SEND lost_job_ack |
| inbound / IDLE | CHOICE n, or REPLY wants_intro | as OFFER rows | as OFFER rows |
| inbound / IDLE | UNPARSED | CLOSED | SEND thanks_review; TASK review `inbound text unclear`; CLOSE review |
| inbound / IDLE | YES / NO / FREE_TEXT / other REPLY | OFFER | SEND offer_menu |

  Non-checkin conversations never emit SAVE_ANSWER or CHECKIN_STATUS.

- [ ] **Step 1: Write the failing tests**

```ts
it("TIMEOUTS are cumulative 48/144/312h", () => { expect([TIMEOUTS.nudge1, TIMEOUTS.nudge2, TIMEOUTS.noResponse]).toEqual([48, 144, 312]); });
it.each([[47, null], [48, "nudge1"], [144, "nudge2"], [312, "noResponse"]])("ASK_EMPLOYED after %sh -> %s", (h, want) => { /* nudgesSent matches what was already sent before h */ });
it("does not repeat nudge1", () => { expect(dueTimeout({ ...c, nudgesSent: 1 }, at(60))).toBeNull(); });
it("consent: nudge at 72h, give up at 240h", () => { /* consentNudge, consentGiveUp */ });
it("mid-flow silence closes after 72h from last outbound", () => { /* ASK_WAGE lastOutAt T0 -> at(72) midFlowSilence */ });
it("low-confidence reply -> thanks + review, never a guess", () => { /* REPLY conf 0.5 -> SEND thanks_review, TASK review, CHECKIN_STATUS review, CLOSE review; no SAVE_ANSWER */ });
it("'no more texts please' at 0.9 opts out; at 0.6 pauses + review", () => { /* two cases */ });
it("crisis sends the static template and an urgent needs_help task", () => {});
it("second photo opens a review task instead of re-asking", () => { /* ctx.nonText 1 -> TASK review, no SEND */ });
it("wrong number stops without replying", () => { /* effects contain WRONG_NUMBER, TASK wrong_number, no SEND */ });
it("noResponse on d90 opens a review task; on d30 it does not", () => {});
it("consent give-up records 'no' so nobody is asked again", () => { /* CONSENT {granted:false, source:"no_reply"} */ });
it("grad texting first with an LLM 'lost my job' -> urgent task + lost_job_ack", () => {});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/fsm/transition.edge.test.ts tests/fsm/timeouts.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the rows and `dueTimeout`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/fsm && npx tsc --noEmit`
Expected: PASS (T5 tests still green).

- [ ] **Step 5: Commit**

```bash
git add src/fsm/transition.ts src/fsm/timeouts.ts tests/fsm
git commit -m "feat(fsm): §6a edge cases and timeout schedule"
```

---

### Task 8: Milestones, send window, seed 20 fake alumni (E4-lite/E1, 30m, lane C, after T1+T3)

**Files:**
- Modify: `src/scheduler/milestones.ts`, `src/scheduler/quietHours.ts` (replace stubs), `scripts/seed.ts`
- Create: `src/demo/seed.ts`
- Modify: `package.json` scripts — `"seed": "tsx scripts/seed.ts"` (exists)
- Test: `tests/scheduler/milestones.test.ts`, `tests/scheduler/quietHours.test.ts`, `tests/demo/seed.test.ts`

**Interfaces:**
- Consumes: repos (T1), `recordConsent` (T3), `STALE_AFTER_DAYS` (existing), `addDays` (T1).
- Produces:
```ts
// quietHours.ts
export function localDate(now: Date, tz: string): string;  // 'YYYY-MM-DD' via Intl.DateTimeFormat("en-CA", { timeZone: tz })
export function localHour(now: Date, tz: string): number;  // 0-23, hourCycle "h23"
export function inSendWindow(now: Date, tz: string, w: { start: number; end: number }): boolean; // start <= hour < end
// milestones.ts
export const MILESTONE_DAYS: { d30: 30; d90: 90; d180: 180; d365: 365 };
export function generateMilestones(db: DatabaseSync, now: Date): { created: number; stale: number; superseded: number };
// src/demo/seed.ts
export function seedDemo(db: DatabaseSync, o: { today: string; at: string; demoPhone?: string; demoLang?: Lang }): { personIds: number[]; demoPersonId: number };
```
  `generateMilestones`, per active person with an open placement, using `today = localDate(now, person.tz)`: (1) for each d30/d90/d180/d365 with `due = addDays(started_on, N) <= today` → `ensureCheckin`. (2) every `due` check-in with `today > addDays(due_on, STALE_AFTER_DAYS[m])` → `skipped` / `stale`. (3) per person, among remaining `due` rows with `due_on <= today`, keep the latest `due_on`; others → `skipped` / `superseded`. g30–g90 are out of scope.
  `seedDemo` (throws if `people` is non-empty): cohorts `Spring 2026` (graduated today−200d) and `Summer 2026` (today−100d); employers `Sunrise Bakery`, `Mission Deli`, `Bay Kitchen Co`, `Green Table`; 20 people with fake first names, every other one `es`, phones `+14155550101`…`+14155550120`, `case_mgr_org` NULL. People 1–8 (Spring): placement started today−150d, plus a d90 check-in already `answered` — 6 × (yes, same_employer 1, wages 1800–2600), 1 × (yes, same_employer 0) — all 7 with wages between 1800 and 2600 cents — and 1 × (no). Person 9 (Summer, the demo person): started today−88d (d90 due in 2 days). People 10–20 (Summer): started today−60d. Consent `texts` granted (`intake_form`, wording `demo-2026-11`) for people 1–17; none for 18–20. If `demoPhone`: person 9 gets that number and `demoLang` (default `es`), and **every other person is set `paused`** so only the demo phone is ever texted.
  `scripts/seed.ts`: `npm run seed -- [--demo-phone +1…] [--lang es|en] [--reset]` — `--reset` deletes the DB file at `DB_PATH` first.

- [ ] **Step 1: Write the failing tests**

```ts
// quietHours — Review Focus 4 (DST)
it("9am PDT is in window, 8:30am PST is not", () => {
  expect(inSendWindow(new Date("2026-10-31T16:00:00Z"), "America/Los_Angeles", { start: 9, end: 20 })).toBe(true);  // 09:00 PDT
  expect(inSendWindow(new Date("2026-11-02T16:30:00Z"), "America/Los_Angeles", { start: 9, end: 20 })).toBe(false); // 08:30 PST
  expect(inSendWindow(new Date("2026-11-02T17:00:00Z"), "America/Los_Angeles", { start: 9, end: 20 })).toBe(true);  // 09:00 PST
});
it("20:00 local is outside (end exclusive)", () => { expect(inSendWindow(new Date("2026-12-02T04:00:00Z"), "America/Los_Angeles", { start: 9, end: 20 })).toBe(false); });
it("localDate uses the person's timezone", () => { expect(localDate(new Date("2026-12-02T05:00:00Z"), "America/Los_Angeles")).toBe("2026-12-01"); });

// milestones
it("creates d90 on its due date and not before", () => { /* started 2026-09-02; now 2026-11-30 -> no 'due' rows (d30 created then skipped stale); 2026-12-01 -> d90 due */ });
it("first import never fires a backlog", () => { /* started 400 days ago: d30,d90,d180 skipped stale; d365 (35 days late, < 60) due */ });
it("two milestones due at once: latest wins, older superseded", () => { /* insert by hand with ensureCheckin: d90 due_on yesterday, d180 due_on today (both inside their stale window) -> d90 skipped superseded */ });
it("is idempotent", () => { generateMilestones(db, now); expect(generateMilestones(db, now).created).toBe(0); });
it("ignores ended placements and opted-out people", () => {});

// seed
it("seeds 20 fake alumni with 555-01xx numbers and no case-manager org", () => { /* count 20; all e164 /^\+141555501\d\d$/; case_mgr_org all null */ });
it("grants texts consent to 17 people with the demo wording", () => {});
it("puts 8 answered d90 check-ins in Spring 2026", () => {});
it("with a demo phone, only the demo person is active", () => { /* person 9 e164 = demoPhone, lang es; others paused */ });
it("refuses to seed twice", () => { seedDemo(db, o); expect(() => seedDemo(db, o)).toThrow(/already/); });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/scheduler tests/demo`
Expected: FAIL.

- [ ] **Step 3: Implement** the three modules and the script (`dotenv/config`, `env.DB_PATH`, `openDb`, `seedDemo`, print a one-line summary).

- [ ] **Step 4: Run tests, then the script**

Run: `npx vitest run tests/scheduler tests/demo && npx tsc --noEmit && DB_PATH=./data/demo.db npm run seed -- --reset`
Expected: PASS; prints `seeded 20 alumni (demo person #9)`.

- [ ] **Step 5: Commit**

```bash
git add src/scheduler src/demo scripts/seed.ts tests/scheduler tests/demo
git commit -m "feat(scheduler): milestones with stale/superseded rules, send window, demo seed"
```

---

### Task 9: Console channel, tick, `--now` time travel, app loop — CONSOLE DEMO (E3/E4, 30m, lane A, after T6+T7+T8+T10+T11)

**Files:**
- Modify: `src/channels/console.ts`, `src/scheduler/tick.ts` (replace stubs), `src/index.ts`
- Create: `src/channels/index.ts`, `src/app.ts`, `scripts/tick.ts`
- Modify: `src/config/env.ts` — add `STAFF_FIRST_NAME` (default `"Sam"`), `STAFF_PHONE` (default `"(415) 555-0100"`), `ORG_NAME` (default `"Farming Hope"`); `.env.example` — same three keys with a "fill in on site (§15 Q11)" comment
- Modify: `package.json` — `"tick": "tsx scripts/tick.ts"`
- Test: `tests/channels/console.test.ts`, `tests/scheduler/tick.test.ts`

**Interfaces:**
- Consumes: engine (T6), `currentConsent` (T3), `dueTimeout`/`SENDING_TIMEOUTS` (T7), `generateMilestones`/`inSendWindow`/`localDate` (T8), `createNlu` (T4), `makeLlmExtract`/`openRouterModelCall` (T10), `IMessageChannel`/`debounceInbound` (T11), `offsetClock` (T1).
- Produces:
```ts
// src/channels/console.ts
export class ConsoleChannel implements Channel { readonly kind = "console"; constructor(io?: { input?: Readable; output?: Writable }); send(to: string, body: string): Promise<{ providerId?: string }>; inbound(): AsyncIterable<InboundMessage> }
// input line format: "+14155550109: sí"; "+14155550109: <photo>" -> nonText. Output: "→ +14155550109: <body>"
// src/channels/index.ts
export function makeChannel(kind: "console" | "imessage"): Promise<Channel>; // imessage -> IMessageChannel.create() wrapped so inbound() is debounced by INBOUND_DEBOUNCE_SECONDS
// src/scheduler/tick.ts
export interface TickReport { milestones: { created: number; stale: number; superseded: number }; timeouts: number; deferredQuietHours: number; consentAsks: number; checkinsStarted: number; rateLimited: number }
export function tick(deps: EngineDeps): Promise<TickReport>;
// src/app.ts
export type AppDeps = EngineDeps; // T12/T13 add optional `sink` and `airtable`
export function parseNowArgs(argv: string[], real: Date): Date | null; // "--now <ISO>" | "--days <N>" -> target date
export function makeAppDeps(env: Env, opts: { now?: Date | null }): Promise<AppDeps>;
export function runCycle(deps: AppDeps): Promise<TickReport>; // T9: tick only; T12/T13 extend
```
  `tick` order: (1) `generateMilestones`. (2) each open conversation: `dueTimeout`; if it is in `SENDING_TIMEOUTS` and the person is outside the window → `deferredQuietHours++`, skip; else `applyTimeout`. (3) budget = `maxSendsPerHour − countStartedSince(now−1h, ["consent","checkin"])`. (4) due check-ins (`status due`, `due_on <= localDate`, person active, no active conversation, in window) → `startCheckin`. (5) active people with `currentConsent(texts) === null`, no active conversation, in window → `startConsent`. Steps 4–5 stop when the budget is spent (`rateLimited++` per skipped person). No jitter in the MVP.
  `makeAppDeps`: `openDb(env.DB_PATH)`, `makeChannel(env.CHANNEL)`, clock = `opts.now ? offsetClock(opts.now) : systemClock`, nlu = `createNlu({ extract: env.OPENROUTER_API_KEY ? makeLlmExtract({ call: openRouterModelCall(env.OPENROUTER_API_KEY), models: [env.LLM_MODEL, ...env.LLM_FALLBACK_MODELS], db, clock, dailyBudget: env.LLM_DAILY_CALL_BUDGET }) : undefined })`, cfg from env.
  `src/index.ts`: `makeAppDeps(env, { now: parseNowArgs(process.argv, new Date()) })`; run `runCycle` now and every 60 s; concurrently `for await (const m of deps.channel.inbound()) await handleInbound(deps, m)`; log each `TickReport` line.
  `scripts/tick.ts`: one `runCycle` with `--now/--days`, print the report, exit.

- [ ] **Step 1: Write the failing tests**

```ts
// console
it("parses 'number: body' lines and marks <photo> as non-text", async () => { /* PassThrough input "+14155550109: sí\n+14155550109: <photo>\n" -> 2 messages, 2nd nonText true, body "" */ });
it("prints outbound lines", async () => { /* output contains "→ +14155550109: hola" */ });

// tick (FakeClock, FakeChannel, seedDemo with today = localDate(clock))
it("day-90 time travel sends exactly the demo person's check-in", async () => { seedDemo(db, { today, at, demoPhone: "+14155550199" }); clock.advanceDays(2); const r = await tick(deps); expect(r.checkinsStarted).toBe(1); expect(deps.channel.sent).toEqual([{ to: "+14155550199", body: expect.stringMatching(/sigues trabajando/) }]); });
it("asks consent before any check-in for people with no consent row", async () => { /* seed without demo phone: consentAsks 3; none of 18-20 get checkin_ask */ });
it("running tick twice at the same instant sends nothing new (Review Focus 3)", async () => { await tick(deps); const n = deps.channel.sent.length; await tick(deps); expect(deps.channel.sent.length).toBe(n); });
it("sends nothing at 7am local but still closes timed-out conversations (Review Focus 4)", async () => { /* clock at 15:00Z (07:00 PST): checkinsStarted 0; an ASK_WAGE conversation 72h old is closed */ });
it("defers a nudge that falls in quiet hours to the next window", async () => { /* 48h lands 21:00 local -> deferred; next morning 09:00 -> nudge1 sent */ });
it("drives nudges and no_response with the fake clock", async () => { /* +48h nudge1, +144h nudge2, +312h checkin no_response + review task (d90) */ });
it("a check-in waits while another conversation is open", async () => { /* open inbound conversation -> due checkin stays 'due' */ });
it("caps new conversations per hour", async () => { /* cfg.maxSendsPerHour 2 with 3 eligible -> started 2, rateLimited 1 */ });
it("parseNowArgs handles --now and --days", () => { expect(parseNowArgs(["--days", "2"], new Date(T0))?.toISOString()).toBe("2026-12-03T18:00:00.000Z"); });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/channels/console.test.ts tests/scheduler/tick.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the files above.

- [ ] **Step 4: Run tests, then the console demo by hand**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.
Run: `DB_PATH=./data/demo.db npm run seed -- --reset --demo-phone +14155550199 && DB_PATH=./data/demo.db npm start -- --days 2`, then type `+14155550199: sí`, `+14155550199: 24`, `+14155550199: bien`, `+14155550199: 3`.
Expected: Spanish ask → wage → how → menu → intro text printed with `→`; the `TickReport` line shows `checkinsStarted: 1`.

- [ ] **Step 5: Commit**

```bash
git add src/channels src/scheduler/tick.ts src/app.ts src/index.ts src/config/env.ts .env.example scripts/tick.ts package.json tests/channels tests/scheduler
git commit -m "feat(app): console channel, tick with --now time travel, app loop"
```

---

### Task 10: LLM extraction — AI SDK 7 + OpenRouter, retry, fallback, daily cap (E5, 30m, lane B, after T4)

**Files:**
- Modify: `src/nlu/llm.ts` (replace stub)
- Test: `tests/nlu/llm.test.ts`

**Interfaces:**
- Consumes: `ExtractFn`, `ExtractResult` (T4); `ReplyExtraction` (existing); `incrCounter`, `getState` (T1); `Clock` (T1).
- Produces:
```ts
export type ModelCall = (modelId: string, text: string) => Promise<unknown>; // raw object from the model
export const EXTRACTION_INSTRUCTIONS: string;
export function openRouterModelCall(apiKey: string): ModelCall;
export function makeLlmExtract(o: { call: ModelCall; models: string[]; db: DatabaseSync; clock: Clock; dailyBudget: number }): ExtractFn;
```
  `openRouterModelCall` — the API shape (verified against installed `ai@7.0.183` and `@openrouter/ai-sdk-provider@3.1.0` types):
```ts
const openrouter = createOpenRouter({ apiKey });
return async (modelId, text) => {
  const result = await generateText({
    model: openrouter.chat(modelId),
    output: Output.object({ schema: ReplyExtraction }),
    instructions: EXTRACTION_INSTRUCTIONS,
    prompt: text,
    maxRetries: 0,                         // we retry ourselves
    abortSignal: AbortSignal.timeout(15_000),
  });
  return result.output;
};
```
  `makeLlmExtract`: for each model, up to 2 attempts. Before each attempt: if `getState("llm_calls:<UTC YYYY-MM-DD>") >= dailyBudget` → `{ ok: false, reason: "budget" }`; else `incrCounter`. `call` throws or `ReplyExtraction.safeParse` fails → next attempt / next model. Success → `{ ok: true, extraction, json: JSON.stringify(extraction) }`. All fail → `{ ok: false, reason: "failed" }`.
  `EXTRACTION_INSTRUCTIONS` (exact):
  > You read ONE text message from a graduate of a job-training program, replying to a check-in about their job. Fill only the schema fields. employed: "yes" if they say they are working, "no" if not, else "unclear". employer: the workplace name if they name one, else null. wage_per_hour: hourly pay in US dollars only if stated as hourly or as a bare number, else null (never convert weekly or monthly pay). language: "en" or "es". needs_help: true if they ask for help or describe a problem. intent: "stop" if they want no more texts; "wrong_number" if this is not the person; "wants_intro" if they want to meet another grad; "wants_raise" if they ask about raises; "help" if they ask what this is; "answer" for a normal reply; else "other". confidence: 0 to 1. In Spanish, "me dieron de baja" means they were let go (employed "no"), not a stop request.

- [ ] **Step 1: Write the failing test** (fake `ModelCall`, never the network)

```ts
const good = { employed: "yes", employer: "Tartine", wage_per_hour: 24, language: "es", needs_help: false, intent: "answer", confidence: 0.92 };
it("returns a parsed extraction from the first model", async () => { const calls: string[] = []; const ex = makeLlmExtract({ call: async (m) => { calls.push(m); return good; }, models: ["a", "b"], db, clock, dailyBudget: 45 }); expect(await ex("sí, sigo en Tartine, $24")).toMatchObject({ ok: true, extraction: good }); expect(calls).toEqual(["a"]); });
it("retries once on a bad object, then succeeds", async () => { /* call returns {} then good -> calls ["a","a"] */ });
it("falls back to the next model after two failures", async () => { /* a throws twice -> calls ["a","a","b"] */ });
it("gives up with 'failed' after every model fails", async () => { /* 2 models x 2 attempts = 4 calls */ });
it("stops at the daily budget without calling the model", async () => { setState(db, "llm_calls:2026-12-01", "45"); /* reason 'budget', calls [] */ });
it("the budget resets on the next UTC day", async () => { /* clock.advanceDays(1) -> ok */ });
it("instructions explain 'me dieron de baja'", () => { expect(EXTRACTION_INSTRUCTIONS).toMatch(/me dieron de baja/); });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/nlu/llm.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/nlu/llm.ts`.**

- [ ] **Step 4: Run tests to verify they pass; optional live check**

Run: `npx vitest run tests/nlu && npx tsc --noEmit`
Expected: PASS.
Optional (fake text only, free endpoint): `OPENROUTER_API_KEY=… npx tsx -e "import('./src/nlu/llm.ts').then(async m => console.log(await m.openRouterModelCall(process.env.OPENROUTER_API_KEY!)('nvidia/nemotron-3.5-super-vl:free','sí, sigo en Tartine, \$24')))"`
Expected: an object with `employed: "yes"`, `wage_per_hour: 24`.

- [ ] **Step 5: Commit**

```bash
git add src/nlu/llm.ts tests/nlu/llm.test.ts
git commit -m "feat(nlu): AI SDK 7 extraction with retry, model fallback and daily cap"
```

---

### Task 11: iMessage channel via spectrum-ts + debounce (E6-thin, 45m, lane C, starts at 0:00)

**Files:**
- Modify: `src/channels/imessage.ts` (replace stub)
- Create: `src/channels/debounce.ts`, `scripts/imessage-smoke.ts`
- Test: `tests/channels/imessage.test.ts`, `tests/channels/debounce.test.ts`

**Interfaces:**
- Consumes: `Channel`, `InboundMessage` (existing); `INBOUND_DEBOUNCE_SECONDS` (existing).
- Produces:
```ts
// imessage.ts
export class IMessageChannel implements Channel {
  readonly kind = "imessage";
  static create(): Promise<IMessageChannel>;          // const app = await Spectrum({ providers: [localIMessage.config()] })
  send(to: string, body: string): Promise<{ providerId?: string }>; // await (await localIMessage(app).space.create(to)).send(body); return {}
  inbound(): AsyncIterable<InboundMessage>;           // for await (const [space, msg] of localIMessage(app).messages) -> toInbound
  stop(): Promise<void>;                              // app.stop()
}
export function toInbound(space: { id: string; type: "dm" | "group" }, msg: { id: string; direction: "inbound" | "outbound"; content: { type: string; text?: string }; sender?: { id: string }; timestamp: Date }): InboundMessage | null;
// debounce.ts
export function debounceInbound(source: AsyncIterable<InboundMessage>, quietMs: number): AsyncIterable<InboundMessage>;
```
  Verified (installed type defs, compiled in a scratch check): `Spectrum({ providers: [localIMessage.config()] })` needs no project id; `localIMessage(app).space.create("+1…")` → space with `.send(string)`; `localIMessage(app).messages` yields typed `[space, message]` with `space.type: "dm" | "group"`, `message.direction`, `message.sender?.id`, `message.content.type === "text"` → `.text`, `message.timestamp`.
  `toInbound`: outbound or no sender → null; `isGroup = space.type === "group"`; text → `body = text`; any other content type (attachment, voice, contact) → `nonText: true`, `body: ""`; `providerId = msg.id`; `from = sender.id`.
  `debounceInbound`: per `from`, hold messages until `quietMs` passes with no new one from that sender; emit one merged message: bodies joined with `"\n"` (non-text parts dropped), `providerId` = ids joined with `"+"`, `nonText` true only if every part was non-text, `receivedAt` = last.
  **Known limits of the local provider (not fixable in this plan, isolated behind `Channel`):** no restart catch-up (the watcher only sees new rows), no from-me events (so no staff-takeover or delivery-failure detection), tapbacks are dropped by the provider, local send returns no real id. These move to the E6 later plan (drop to `@photon-ai/imessage-kit` `getMessages({ since })` + `onFromMeMessage`).

- [ ] **Step 1: Write the failing tests**

```ts
it("maps a DM text", () => { expect(toInbound({ id: "any;-;+14155550109", type: "dm" }, { id: "g1", direction: "inbound", content: { type: "text", text: "sí" }, sender: { id: "+14155550109" }, timestamp: d })).toEqual({ providerId: "g1", from: "+14155550109", body: "sí", receivedAt: d, isGroup: false, nonText: false }); });
it("marks group chats", () => { /* type "group" -> isGroup true */ });
it("maps photos and voice memos to nonText", () => { /* content.type "attachment" / "voice" -> nonText true, body "" */ });
it("drops outbound echoes", () => { /* direction outbound -> null */ });
// debounce (vi.useFakeTimers + a pushable async queue helper)
it("merges three bubbles within 25s into one message", async () => { /* "sí","en Tartine","$24" at 0s/5s/9s -> one emit at 34s: body "sí\nen Tartine\n$24", providerId "a+b+c" */ });
it("keeps senders separate", async () => {});
it("a photo plus text is text", async () => { /* nonText false, body = text */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/channels/imessage.test.ts tests/channels/debounce.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** both modules and `scripts/imessage-smoke.ts` (`--to <e164>`: send `"Still There? smoke test"`, then print the next 3 mapped inbound messages and exit).

- [ ] **Step 4: Run tests; then manual smoke on the Mac**

Run: `npx vitest run tests/channels && npx tsc --noEmit`
Expected: PASS.
Manual (the Mac, Messages signed in, Full Disk Access + Automation granted to the terminal): `npx tsx scripts/imessage-smoke.ts --to <your iPhone>`; reply "hola" from the phone.
Expected: the text arrives; the script prints `{ from: "+1…", body: "hola", isGroup: false, nonText: false }`.

- [ ] **Step 5: Commit**

```bash
git add src/channels/imessage.ts src/channels/debounce.ts scripts/imessage-smoke.ts tests/channels
git commit -m "feat(channel): iMessage via spectrum-ts local provider, inbound debounce"
```

---

### Task 12: Task sink — console + monday create/notify + outbox drain (E7-thin, 30m, lane A, after T9)

**Files:**
- Modify: `src/sync/monday.ts` (implement `push`, `notify`; `pullUpdates` stays a throw — later plan)
- Create: `src/sync/consoleSink.ts`, `src/sync/drainTasks.ts`, `src/config/mondayMap.ts`
- Modify: `src/app.ts` (`AppDeps.sink?: TaskSink`; `makeAppDeps` builds it; `runCycle` calls `drainTaskOutbox` after `tick`)
- Test: `tests/sync/monday.test.ts`, `tests/sync/drainTasks.test.ts`

**Interfaces:**
- Consumes: `TaskSink`, `TaskOut` (existing); outbox, tasks, people, syncState repos (T1).
- Produces:
```ts
// mondayMap.ts — column ids filled on site after creating the board by hand
export const mondayMap = { columns: { status: "status", type: "text_type", priority: "text_priority", localId: "text_local_id" }, statusLabels: { open: "Open" } } as const;
// monday.ts
export class MondayBudgetError extends Error {}
// constructor gains: (cfg, deps: { db: DatabaseSync; clock: Clock; dailyBudget: number; fetchFn?: typeof fetch })
// consoleSink.ts
export class ConsoleTaskSink implements TaskSink { readonly kind = "console"; constructor(out?: Writable) } // push prints "[task 12] urgent lost_job — Maria (Summer 2026)", returns { externalId: "console-12" }; pullUpdates -> []
// drainTasks.ts
export function taskTitle(type: TaskType, firstName: string | null, cohort: string | null): string;
export function drainTaskOutbox(d: { db: DatabaseSync; sink: TaskSink; clock: Clock }): Promise<{ pushed: number; notified: number; failed: number }>;
// src/app.ts (only app.ts may read env)
export function makeTaskSink(env: Env, deps: { db: DatabaseSync; clock: Clock }): TaskSink; // "airtable" -> throws "TASK_SINK=airtable is in a later plan"
```
  monday calls (POST `https://api.monday.com/v2`, header `Authorization: <token>` — no "Bearer", `Content-Type: application/json`):
  - push: `mutation ($board: ID!, $name: String!, $cols: JSON!) { create_item (board_id: $board, item_name: $name, column_values: $cols) { id } }` with `cols = JSON.stringify({ [status]: { label: "Open" }, [type]: task.type, [priority]: task.priority, [localId]: String(task.localId) })`.
  - notify: per id in `notifyUserIds`: `mutation ($user: ID!, $target: ID!, $text: String!) { create_notification (user_id: $user, target_id: $target, target_type: Project, text: $text) { id } }`.
  - Every call: if `getState("monday_calls:<UTC date>") >= dailyBudget` → throw `MondayBudgetError` before fetching; else `incrCounter`. A JSON body with `errors` → throw.
  `taskTitle`: lost_job `"{name} ({cohort}) says they lost their job"`; needs_help `"{name} ({cohort}) may need help"`; review `"Review a reply from {name} ({cohort})"`; intro_approve `"{name} ({cohort}) wants to meet another grad"`; wrong_number `"Wrong number for {name} ({cohort})"`; sync_error `"Bot sync stopped"`; system `"Bot notice"`. Missing cohort → `"no cohort"`.
  `drainTaskOutbox`: `takeDue("task_sink", now, 20)`; for each: task already has `external_id` → ack. Else build `TaskOut { localId, type, priority, title, note, createdAt }` (no `personUrl` in the MVP) → `push` → `setTaskExternal` → if urgent `notify(externalId, title)` → `ack`. `MondayBudgetError` → stop the drain, leave rows queued. Other errors → `fail(id, msg, now + 2^attempts minutes)`.

- [ ] **Step 1: Write the failing tests**

```ts
// monday (fake fetch records requests)
it("creates an item with the token as the Authorization header", async () => { /* req.url "https://api.monday.com/v2"; headers.Authorization === "tok"; body.query contains "create_item"; variables.board "123"; returns { externalId: "987" } from data.create_item.id */ });
it("notifies each configured user about the item", async () => { /* notifyUserIds ["1","2"] -> 2 create_notification calls with target "987" */ });
it("stops at the daily budget without calling fetch", async () => { setState(db, "monday_calls:2026-12-01", "150"); await expect(sink.push(t)).rejects.toBeInstanceOf(MondayBudgetError); expect(fetchCalls).toBe(0); });
it("throws on a GraphQL errors body", async () => {});
// drain
it("pushes queued tasks once and notifies only urgent ones", async () => { /* lost_job urgent + review normal -> pushed 2, notified 1; rerun -> pushed 0 */ });
it("never sends phone, wage, message text or case-manager org to the sink", async () => {
  /* person phone +14155550101, case_mgr_org "Org X", checkin wage 2400, inbound body "perdí mi trabajo" */
  const payload = JSON.stringify(recordingSink.pushed);
  for (const s of ["4155550101", "555-0101", "2400", "$24", "perdí", "Org X"]) expect(payload).not.toContain(s);
});
it("backs off a failing push", async () => { /* sink throws -> outbox attempts 1, next_attempt_at in the future */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/sync/monday.test.ts tests/sync/drainTasks.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the files; wire `runCycle` → `tick` then `drainTaskOutbox` when `deps.sink` is set.

- [ ] **Step 4: Run tests; then sandbox board check**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.
Manual (sandbox board, columns created by hand and ids in `mondayMap`): `TASK_SINK=monday MONDAY_API_TOKEN=… MONDAY_BOARD_ID=… MONDAY_NOTIFY_USER_IDS=… npm start -- --days 2`, reply `no` from the demo phone.
Expected: a "says they lost their job" item appears and the bell/phone notifies within 2 minutes.

- [ ] **Step 5: Commit**

```bash
git add src/sync src/config/mondayMap.ts src/app.ts tests/sync
git commit -m "feat(tasks): console + monday task sink with budget and privacy-safe titles"
```

---

### Task 13: Airtable — CSV first load + wide `Bot· Retention` push (E8-thin, 40m, lane B, after T1; wiring after T9)

**Files:**
- Modify: `src/sync/csvImport.ts`, `src/sync/airtable.ts` (replace stubs), `src/config/airtableMap.ts` (add `retention` field names), `src/config/env.ts` + `.env.example` (add `AIRTABLE_PUSH_INTERVAL_MIN`, default `720`; demo uses `1`)
- Create: `scripts/import-csv.ts`; `package.json` — `"import:csv": "tsx scripts/import-csv.ts"`
- Modify: `src/app.ts` (`AppDeps.airtable?: AirtableClient`; `runCycle` pushes when due)
- Test: `tests/sync/csvImport.test.ts`, `tests/sync/airtable.test.ts`

**Interfaces:**
- Consumes: repos, outbox, syncState (T1); `normalizeUsPhone` (T1); `openTask` (T1); `airtableMap` (existing).
- Produces:
```ts
// airtableMap.ts additions
retention: { key: "Placement Key", firstName: "First Name", cohort: "Cohort", employer: "Employer", startedOn: "Started On" },
export function retentionField(m: "d30" | "d90" | "d180" | "d365", col: "Status" | "Employed" | "Same Employer" | "Wage" | "Answered On"): string; // e.g. "d90 Employed"
// csvImport.ts
export function parseCsv(text: string): string[][]; // RFC 4180: quotes, "" escapes, commas/newlines in quotes, CRLF, BOM stripped
export function importAlumniCsv(db: DatabaseSync, csv: string, o: { at: string; defaultTz: string; importCaseMgrOrg?: boolean }): { imported: number; skipped: { row: number; reason: string }[] };
// airtable.ts
export interface AirtableClient { create(table: string, rows: Record<string, unknown>[]): Promise<string[]>; update(table: string, rows: { id: string; fields: Record<string, unknown> }[]): Promise<void> }
export function airtableLibClient(token: string, baseId: string): AirtableClient; // new Airtable({ apiKey }).base(baseId).table(t).create/update(..., { typecast: true }) inside new Bottleneck({ minTime: 200, maxConcurrent: 1 }).schedule()
export function retentionRow(db: DatabaseSync, placementId: number): Record<string, string | number | null>;
export function pushRetention(d: { db: DatabaseSync; client: AirtableClient; clock: Clock; monthlyBudget: number }): Promise<{ created: number; updated: number; calls: number; stopped: boolean }>;
```
  `importAlumniCsv`: header row → column index by `airtableMap.alumni.fields` names (missing optional columns are fine; missing `First Name` or `Phone` column → throw). Per row: blank/invalid phone → skip `"bad phone"`; phone already on an active channel → skip `"exists"` (re-import is a no-op); cohort/employer looked up by name, else inserted; `Language` matching `/^(es|spa|español|spanish)/i` → `es`, else `en`; `case_mgr_org` only when `importCaseMgrOrg` is true; `Hire Date` (`M/D/YYYY` or `YYYY-MM-DD`) → open placement `source: "airtable"`. No consent rows are written (existing alumni get the consent ask, spec §13).
  `retentionRow`: key = placement id as string; first name; cohort name; employer name; started_on; for each d-milestone check-in of that placement: `Status`, `Employed` (`COALESCE` not applied — bot values only), `Same Employer` (`"yes"`/`"no"`/null), `Wage` (dollars, 2 dp, null if none), `Answered On` (date part). Never phone, never message text, never `Staff:` columns.
  `pushRetention`: `takeDue("airtable", now, 50)` for table `checkins` → distinct placement ids → rows; split by `getState("at:retention:<placementId>")` into creates and updates; chunks of 10; before each call: if `getState("airtable_calls:<UTC YYYY-MM>") + 1 > monthlyBudget` → `openTask(sync_error, urgent, "Airtable monthly budget reached")` (person null), return `stopped: true` (rows stay queued); else `incrCounter`, call, store returned ids, `ack` the rows. `runCycle` calls it when `deps.airtable` is set and `now − getState("airtable_last_push") ≥ AIRTABLE_PUSH_INTERVAL_MIN`.
  Sandbox setup (manual, once): create table `Bot· Retention` with the `retention` columns plus `d30…d365 × (Status, Employed, Same Employer, Wage, Answered On)` and staff columns `Staff: Employed`, `Staff: Wage`.

- [ ] **Step 1: Write the failing tests**

```ts
// csv — Review Focus 5
it("parses quotes, embedded commas/newlines, CRLF and a BOM", () => { expect(parseCsv('﻿a,b\r\n"x, y","line1\nline2"\r\n')).toEqual([["a", "b"], ["x, y", "line1\nline2"]]); });
it("imports alumni, normalizes phones and skips bad rows with a reason", () => { /* rows: "(415) 555-0101" ok; "" -> bad phone; "555-0101" -> bad phone */ });
it("re-importing the same file creates nothing", () => { importAlumniCsv(db, csv, o); expect(importAlumniCsv(db, csv, o).imported).toBe(0); });
it("does not import case-manager org unless asked", () => { /* column present -> people.case_mgr_org null */ });
it("works without optional columns (no Language, no Hire Date)", () => {});
it("writes no consent rows", () => { /* count consent_events = 0 */ });
// push (fake AirtableClient)
it("creates one wide row per placement, then updates it", async () => { /* 1st push: create called with 1 row containing "d90 Employed": "yes", "d90 Wage": 24; 2nd push after another answer: update with stored rec id */ });
it("batches 10 records per call", async () => { /* 23 placements -> create calls with 10, 10, 3 rows; calls 3 */ });
it("never sends phone, text or Staff columns", async () => { /* JSON of every create/update has no "+1415", no "Staff:" key */ });
it("stops at the monthly budget and opens one sync_error task", async () => { setState(db, "airtable_calls:2026-12", "900"); /* stopped true, client never called, sync_error task open, outbox rows kept */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/sync/csvImport.test.ts tests/sync/airtable.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the modules, script (`import:csv <file>` prints imported/skipped) and `runCycle` hook.

- [ ] **Step 4: Run tests; then sandbox base check**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.
Manual (sandbox base): `AIRTABLE_TOKEN=… AIRTABLE_BASE_ID=… AIRTABLE_PUSH_INTERVAL_MIN=1 npm start -- --days 2`, answer the check-in.
Expected: one `Bot· Retention` row appears with `d90 Employed = yes` within ~1 minute.

- [ ] **Step 5: Commit**

```bash
git add src/sync src/config scripts/import-csv.ts src/app.ts package.json .env.example tests/sync
git commit -m "feat(airtable): CSV first load and wide Bot· Retention push under budget"
```

---

### Task 14: Retention metrics + funder CSV (E9-min, 25m, lane C, after T1+T8)

**Files:**
- Modify: `src/dashboard/metrics.ts`, `src/dashboard/export.ts` (replace stubs)
- Create: `scripts/report.ts`; `package.json` — `"report": "tsx scripts/report.ts"`
- Test: `tests/dashboard/metrics.test.ts`

**Interfaces:**
- Consumes: DB (T1); `seedDemo` (T8, for the hand-computed fixture).
- Produces:
```ts
export interface CohortRetention { cohort: string; graduatedOn: string | null; milestone: "d90" | "d180"; due: number; answered: number; employed: number; retained: number; responseRatePct: number | null; employedPct: number | null; retainedPct: number | null; avgWageUsd: number | null }
export function retentionByCohort(db: DatabaseSync, milestone: "d90" | "d180"): CohortRetention[];
export const FUNDER_CSV_HEADER: "cohort,graduated_on,milestone,due,answered,response_rate_pct,employed,employed_pct,retained,retained_pct,avg_wage_usd";
export function funderCsv(db: DatabaseSync): string; // d90 rows then d180 rows, one per cohort
```
  Definitions (one place, spec §5): `due` = check-ins for that milestone with status ≠ `skipped`. Effective employed = `COALESCE(staff_employed, employed)`. `answered` = effective employed in (`yes`,`no`). `employed` = effective `yes`. `retained` = effective `yes` AND `same_employer = 1`. Percentages = count / answered (or answered / due for response rate), rounded to 1 dp, null when the denominator is 0. `avgWageUsd` = mean of `COALESCE(staff_wage_cents, wage_cents)` over employed rows, rounded to the dollar, only when ≥ 5 values (k ≥ 5), else null. CSV small-cell rule: when `answered < 5`, write `<5` for employed and retained and leave pct and wage blank. `scripts/report.ts` prints the table and writes `data/funder-<YYYY-MM-DD>.csv`.

- [ ] **Step 1: Write the failing test** (hand-computed from `seedDemo`)

```ts
it("matches the hand count for Spring 2026 d90", () => {
  seedDemo(db, { today: "2026-12-01", at: T0 });
  expect(retentionByCohort(db, "d90").find((r) => r.cohort === "Spring 2026")).toMatchObject({ due: 8, answered: 8, employed: 7, retained: 6, responseRatePct: 100, employedPct: 87.5, retainedPct: 75, avgWageUsd: expect.any(Number) });
});
it("a staff correction overrides the bot value", () => { /* set staff_employed 'no' on one 'yes' row -> employed 6 */ });
it("cohorts with nothing due report nulls, not NaN", () => { /* Summer 2026 d90: due 0, pct null */ });
it("CSV header matches exactly and suppresses small cells", () => { const lines = funderCsv(db).trim().split("\n"); expect(lines[0]).toBe(FUNDER_CSV_HEADER); /* a cohort with answered 3 -> "<5" and blanks */ });
it("CSV contains no names or phones", () => { expect(funderCsv(db)).not.toMatch(/\+1415|Maria/); });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/dashboard`
Expected: FAIL.

- [ ] **Step 3: Implement** the two modules and the script.

- [ ] **Step 4: Run tests and the report**

Run: `npx vitest run tests/dashboard && npx tsc --noEmit && DB_PATH=./data/demo.db npm run report`
Expected: PASS; table shows Spring 2026 d90 employed 87.5%, retained 75.0%; CSV path printed.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard scripts/report.ts package.json tests/dashboard
git commit -m "feat(metrics): retention by cohort and funder CSV with small-cell suppression"
```

---

## Demo run (§9) after all tasks

1. `npm run seed -- --reset --demo-phone <judge iPhone> --lang es`
2. `CHANNEL=imessage TASK_SINK=monday AIRTABLE_PUSH_INTERVAL_MIN=1 OPENROUTER_API_KEY=… npm start -- --days 2`
3. Judge's phone buzzes (d90 ask, Spanish) → replies "sí, sigo en Sunrise, $24" (LLM) → wage/how/menu → `npm run report` shows Spring + the new answer → `Bot· Retention` row lands → judge replies "3" → `intro_approve` item appears on the monday board.
   Stops there: approval flowing back from monday and the intro itself are the E7/E10 later plans.

## Later plans (out of scope here)

- **E0** — Farming Hope–owned accounts (Apple ID, Airtable/monday/OpenRouter tokens), Twilio registration.
- **E1-rest** — erase script (PII + bodies removed, hashed number kept so STOP holds), message-body 12-month purge.
- **E2-rest** — intake-form consent import (wording version per cohort), consent re-confirm on number change.
- **E4** — full scheduler: g30/g60/g90 for never-placed grads, send jitter, DST-heavy test matrix, resend of `queued` outbound after a crash.
- **E5-rest** — 60-reply EN/ES eval set (≥ 90% correct, 0 wrong auto-accepts) against the real models.
- **E6-rest** — restart catch-up via `@photon-ai/imessage-kit` `getMessages({ since })` + cursor in `sync_state`, failed-send and staff-takeover detection via `onFromMeMessage`.
- **E7-rest** — `pullUpdates` polling (Approve/Reject flows back), `TASK_SINK=airtable` fallback, task person links.
- **E8-rest** — incremental daily pull (new alumni, number changes, `Staff:` override columns), `Bot· Placements`, month-call simulation, 80% budget alert.
- **E9** — full HSA export once metric definitions are confirmed (§15 Q5), local dashboard server.
- **E10** — job leads by language, pay averages (k ≥ 5, ≥ 2 employers, `wage_stats` consent), full double opt-in intro flow with every close path.
- **E11** — LaunchAgent, heartbeat, nightly `VACUUM INTO` backup + restore drill, daily digest, EN/ES runbook.
- **E12** — one-cohort pilot with go/no-go.
- **E13** — Twilio SMS channel passing the same `Channel` contract tests.
