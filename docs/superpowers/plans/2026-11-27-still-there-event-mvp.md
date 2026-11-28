# Still There? — 4-Hour Event MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A bilingual texting agent that runs a 3-month-after-graduation (`g3m`) check-in end to end — console first, then real iMessage — with consent gating every send, LLM-read replies cleaned by a rules normalizer, staff tasks on monday.com, one clean row per check-in in `Bot· Check-ins`, a graduation-anchored report + funder CSV, and (stretch) staff Approve → Farming Hope's own 3-month columns fill in.

**Architecture:** SQLite (`node:sqlite`) is the truth; Airtable is read through an allow-list and written only as `Bot· Check-ins` rows (+ approved write-back). No LLM touches Airtable. A pure `transition()` turns (state, event) into effects; one effects runner applies them, and one function (`sendTemplate`) is the only path to `Channel.send`, always behind `canSend()`. Replies become events via a whole-message fast path, then the LLM (AI SDK 7 `generateText` + `Output.object`), else a review task. Integrations (iMessage, monday, Airtable, OpenRouter) sit behind small interfaces with console/fake versions, so every test runs offline.

**Tech Stack:** Node ≥ 22.13, TypeScript 6.0.3 (ESM/NodeNext), `node:sqlite`, zod 4.6.7, ai 7.0.183 + @openrouter/ai-sdk-provider 3.1.0, spectrum-ts 12.16.0 (Photon Spectrum cloud, `spectrum-ts/providers/imessage`), airtable 0.12.2 + bottleneck 2.19.5, vitest 4.1.12, tsx.

**Spec:** `docs/design.md` (esp. §4–§6a, §9, §13, §16) and `docs/data-layer.md` (wins on Airtable, milestones, consent signals, normalizer, context card).

## Global Constraints

- Runtime: Node `>=22.13`; TypeScript stays `6.0.3`; vitest `4.1.12`. ESM/NodeNext: every relative import ends in `.js`.
- DB: `node:sqlite` only. `SCHEMA_VERSION = 3`; `schema.sql` v3 is already in the repo (data-layer §10). No further schema change in this plan; if a task must change `schema.sql`, bump `SCHEMA_VERSION`.
- Milestones: `g1m / g3m / g6m / g1y` = `people.graduated_on` + 1 / 3 / 6 / 12 calendar months, clamped. `CHECKIN_MILESTONES`, `MILESTONE_MONTHS`, `STALE_AFTER_DAYS`, `CheckinMilestone` come from `src/fsm/states.ts` (already there). Placements are job history only; they never drive the schedule.
- **Every outbound message is a template** from `src/i18n`. The LLM reads replies only; it never writes a message, never sees an Airtable cell, never holds the Airtable token.
- **`canSend(person, purpose)` before every send.** Only `src/fsm/outbound.ts` (and `src/channels/*` internals) may call `.send(`. Sole exception: `scripts/imessage-smoke.ts`, a manual test to the developer's own phone.
- LLM prompt = the reply text, redacted of phone/email/URL/address, + `lang` + which question was asked. Never add names, employers, cohorts, phones or ids. LLM confidence is capped at 0.9.
- `MIN_CONFIDENCE = 0.7`; `WAGE_REVIEW_BAND = { min: 16, max: 75 }` $/h. Outside → review task, never auto-accept.
- Keywords `STOP / ALTO / BAJA`, `START`, `HELP / AYUDA` match the **whole message only** ("me dieron de baja" is not STOP).
- Send window `SEND_WINDOW_START=9`–`SEND_WINDOW_END=20` (end exclusive) in the person's `tz`, default `America/Los_Angeles`. `MAX_SENDS_PER_HOUR=20` new conversations.
- Timeouts from `src/fsm/states.ts` `TIMEOUTS` (48 / 144 / 312 h cumulative; mid-flow 72 h; consent nudge 72 h, give up 240 h). `STALE_AFTER_DAYS` from the same file.
- Time: all bot-written timestamps are `clock.now().toISOString()` from an injected `Clock` — never `new Date()` or `datetime('now')` in core logic. Dates are local `'YYYY-MM-DD'`. Money is integer cents per hour.
- Never synced anywhere: phone numbers, raw texts, `case_mgr_org`. Task sink gets first name + cohort + task type (+ link) only. Never store parole/legal status.
- Demo data is fake: phones `+14155550101`–`+14155550120` (555-01xx fictional range).
- Budgets: Airtable `AIRTABLE_MONTHLY_CALL_BUDGET=900` hard stop, 10 records per call, ≤ 5 req/s; monday `MONDAY_DAILY_CALL_BUDGET=150`; LLM `LLM_DAILY_CALL_BUDGET=45`.
- **Airtable reads:** only fields in `READ_ALLOWLIST` (`src/config/airtableMap.ts`), `fields[]` by id; `assertAllowed` on every request and every response. Never log a response body. Raw text of their cells is never stored, logged or sent to an LLM.
- **Airtable writes:** `Bot· Check-ins` rows; and (Task 16 only) the four check-in blocks of `Apprentice Dashboard`, only after a staff Decision, empty cells only unless "Approve + overwrite", by field id. Never `Notes…`, gift-card, Benefits / PTO / 401K or any other field.
- **`typecast: false` on every Airtable call**, except Task 16's separate request holding only `open_select` fields with code-built strings.
- Only `src/index.ts`, `src/app.ts` and `scripts/*` import `src/config/env.ts`. Everything else takes config as parameters.
- Tests: in `tests/` mirroring `src/`; `:memory:` SQLite via `openDb(":memory:")`; `FakeClock`; no network; pass with `CHANNEL=console`, `TASK_SINK=console`, no API keys. Airtable tests use `fixtures/airtable-schema.sanitized.json` + a fake `AirtableClient`; values in tests are synthetic.

## Review Focus

1. **Phone handles in odd formats** (`(415) 555-0101`, `4155550101`, `+1 415 555 0101`, an iMessage email handle) — import and inbound routing normalize to E.164; an unroutable handle gets no reply and a low-priority `system` task. → Task 1 (`normalizeUsPhone`), Task 6 (inbound routing test).
2. **Keyword noise** (`"Sí!!"`, `"STOP."`, `"si 👍"`, `"  alto "`) still hits the fast path; `"stop texting my cousin"` does not (goes to LLM). → Task 4.
3. **Double tick / restart mid-send** — running `tick` twice for the same instant never sends twice or opens a second conversation. → Task 9.
4. **`--now` into a quiet hour or across DST** — no sends outside 9–20 local; timeouts that close without sending still apply. → Task 8 (DST), Task 9 (quiet hours).
5. **Messy `Apprentice Dashboard` CSV export** (BOM, quoted commas, blank phone, multi-line `Name`, sensitive columns present, re-import of the same file) — bad rows skipped with a reason, re-import creates no duplicates, only allow-listed columns are read (a marker in `Case Notes` never reaches the DB). → Task 13.
6. **Denied field ids** — no request or response handled by the bot ever carries a `DENIED_FIELDS` id; a response with an unknown field stops the sync. → Task 13 (`assertAllowed`), Task 16.
7. **Dirty legacy cells** (`$29`, `130-150`, `150 per day`, `9/2`, `n/a`, letter o in a number, a free-text note in a wage cell) — rules give a clean value or `unparsed`; output never echoes the raw text. → Task 15.
8. **Write-back on a filled cell** — a different value is a `conflict` and nothing is written for that row; same value is skipped; only "Approve + overwrite" replaces. → Task 16.

---

## Parallel schedule (3 people: A, B, C)

| Time | A (critical path) | B | C |
|---|---|---|---|
| 0:00 | T1 Data core, schema v3 (40m) | T2 Contracts + templates (25m) | T11 iMessage channel + Mac permissions (45m) |
| 0:25 | | T4 NLU fast path (25m) | |
| 0:40 | T5 Transition happy path (35m) | | |
| 0:45 | | | T3 Consent gate + Airtable signals (20m) |
| 0:50 | | T10 LLM extraction (30m) | |
| 1:05 | | | T8 Graduation milestones + seed (35m) |
| 1:15 | T6 Engine + context card (45m) | | |
| 1:20 | | T7 Edge cases + timeouts (30m) | |
| 1:40 | | | T14 Metrics + funder CSV (30m) |
| 1:50 | | T13 CSV load + `Bot· Check-ins` push + allow-list (45m) | |
| 2:00 | **T9 Console demo + tick --now (30m)** | | |
| 2:10 | | | T15 Normalizer + legacy dry-run (25m) |
| 2:30 | T12 Task sink: monday + gift_card (30m) | | |
| 2:35 | | T16 *stretch* Approve → write-back g3m (35m) | sandbox base from fixture + monday board; rehearsal |
| 3:10–4:00 | integration, full demo run (§9), fixes | | |

Dependencies: T2∥T1∥T11 → T3,T4,T5 → T6∥T7∥T10 → T9 → T12. T8 needs T1+T3. T13 needs T1+T3 (wiring after T9). T14 needs T1+T8. T15 needs T1 (its script needs T13). T16 needs T13+T15.
Time risk vs the pre-data-layer plan: about +60–75 min across lanes B and C. **Cut order:** T16 first, then the dry-run half of T15.

---

### Task 1: Data core — clock, phone, row types, repos, outbox on schema v3 (E1, 40m, lane A)

**Files:**
- Create: `src/util/clock.ts`, `src/util/phone.ts`, `src/db/types.ts`
- Create: `src/db/repos/people.ts`, `placements.ts`, `checkins.ts`, `conversations.ts`, `messages.ts`, `tasks.ts`, `intros.ts`, `syncState.ts`
- Create: `src/sync/outbox.ts` (replace stub)
- Delete: `src/db/repos/.gitkeep`
- Modify: `tsconfig.json` — `"include": ["src", "scripts", "tests"]`
- Test: `tests/helpers/db.ts`, `tests/db/schema.test.ts`, `tests/db/repos.test.ts`, `tests/util/clock.test.ts`, `tests/util/phone.test.ts`

**Interfaces:**
- Consumes: `openDb(path)`, `SCHEMA_VERSION = 3` from `src/db/db.ts`; `State`, `CheckinMilestone` from `src/fsm/states.ts`; `TaskType` (includes `gift_card`) from `src/sync/taskSink.ts`; `ReviewReason`, `PayBasis` from `src/data/normalize.ts` (types only).
- Produces:
```ts
// src/util/clock.ts
export interface Clock { now(): Date }
export const systemClock: Clock;
export class FakeClock implements Clock { constructor(iso: string); now(): Date; set(iso: string): void; advanceHours(h: number): void; advanceDays(d: number): void }
export function offsetClock(target: Date, base?: Clock): Clock; // starts at `target`, then runs at real speed
export function addDays(date: string, n: number): string;        // 'YYYY-MM-DD' calendar math (UTC-based, no tz)
export function addMonths(date: string, n: number): string;      // calendar months, clamped to month end; n may be negative
// src/util/phone.ts
export function normalizeUsPhone(raw: string): string | null;    // -> '+1XXXXXXXXXX' | other '+E.164' kept | null
// src/db/types.ts
export type Lang = "en" | "es";
export type PersonStatus = "active" | "paused" | "opted_out" | "unreachable" | "do_not_contact" | "erased";
export type ConversationKind = "consent" | "checkin" | "inbound" | "intro_target" | "intro_confirm";
export type Milestone = CheckinMilestone | "pulse";
export type CheckinStatus = "due" | "sent" | "answered" | "no_response" | "review" | "skipped";
export type StaffDecision = "approve" | "approve_overwrite" | "reject";
export type WritebackStatus = "pending" | "done" | "conflict" | "skipped" | "error";
export interface PersonRow { id: number; airtable_id: string | null; first_name: string; lang: Lang; lang_supported: number; tz: string; cohort_id: number | null; graduated_on: string | null; program_status: "graduate" | "other" | null; case_mgr_org: string | null; status: PersonStatus }
export interface ChannelRow { id: number; person_id: number; kind: "imessage" | "sms"; e164: string; is_primary: number; active: number; fail_count: number }
export interface PlacementRow { id: number; person_id: number; employer_id: number | null; employer_text: string | null; role: string | null; started_on: string | null; ended_on: string | null; end_reason: string | null; wage_cents: number | null; source: "airtable" | "checkin" | "staff" | "legacy" }
export interface CheckinRow { id: number; person_id: number; placement_id: number | null; milestone: Milestone; due_on: string; status: CheckinStatus; skip_reason: string | null; employed: "yes" | "no" | "unclear" | null; same_employer: number | null; employer_id: number | null; employer_text: string | null; job_title: string | null; wage_cents: number | null; pay_basis: PayBasis | null; pay_amount_cents: number | null; hours_per_week: number | null; ft_pt: "ft" | "pt" | "not_working" | null; job_started_on: string | null; job_started_precision: "day" | "month" | null; needs_help: number | null; confidence: number | null; needs_review: number; review_reasons: string /* JSON ReviewReason[] */; source: "text" | "staff" | "employer" | "legacy"; staff_employed: "yes" | "no" | null; staff_wage_cents: number | null; staff_decision: StaffDecision | null; staff_decided_at: string | null; writeback_status: WritebackStatus | null; written_back_at: string | null; airtable_id: string | null; sent_at: string | null; answered_at: string | null }
export interface ConversationRow { id: number; person_id: number; kind: ConversationKind; checkin_id: number | null; intro_id: number | null; state: State; ctx_json: string; nudges_sent: number; last_out_at: string | null; closed_at: string | null; close_reason: string | null; created_at: string }
export interface TaskRow { id: number; person_id: number | null; checkin_id: number | null; intro_id: number | null; type: TaskType; priority: "urgent" | "normal" | "low"; status: "open" | "done" | "dismissed"; note: string | null; sink: string | null; external_id: string | null; created_at: string }
export interface OutboxRow { id: number; target: "airtable" | "task_sink"; table_name: string; row_id: number; urgent: number; attempts: number }
```
  Repos (all take `db: DatabaseSync` first; every write takes `at: string` ISO where the table has a timestamp; rows cast from `node:sqlite` results):
```ts
// people.ts
insertCohort(db, c: { name: string; graduatedOn?: string; airtableId?: string }): number
findCohortByName(db, name: string): number | null
insertEmployer(db, e: { name: string; airtableId?: string; partnershipLevel?: string; leadsOk?: boolean }): number
findEmployerByName(db, name: string): number | null
listPartners(db): { id: number; name: string }[]
insertPerson(db, p: { firstName: string; lang?: Lang; langSupported?: boolean; tz?: string; cohortId?: number; graduatedOn?: string; programStatus?: "graduate" | "other"; airtableId?: string; caseMgrOrg?: string; status?: PersonStatus }, at: string): number
getPerson(db, id: number): PersonRow | undefined
findPersonByAirtableId(db, airtableId: string): PersonRow | undefined
setPersonStatus(db, id: number, status: PersonStatus, at: string): void
addChannel(db, personId: number, e164: string, at: string, opts?: { kind?: "imessage" | "sms"; source?: string }): number // deactivates the current primary first
deactivateChannel(db, channelId: number, at: string): void
primaryChannel(db, personId: number): ChannelRow | undefined
findPersonByNumber(db, e164: string): PersonRow | undefined // active channels only
// placements.ts (job history; never drives the schedule)
openPlacement(db, p: { personId: number; employerId?: number; employerText?: string; role?: string; startedOn?: string; wageCents?: number; source: PlacementRow["source"]; airtableId?: string }, at: string): number
getOpenPlacement(db, personId: number): PlacementRow | undefined
closePlacement(db, id: number, endedOn: string, reason: string, at: string): void
employerName(db, p: PlacementRow): string | null // employers.name, else employer_text
// checkins.ts
ensureCheckin(db, c: { personId: number; milestone: Milestone; dueOn: string; placementId?: number }): number | null // INSERT OR IGNORE on (person_id, milestone); null = existed
insertAnsweredCheckin(db, c: { personId: number; milestone: CheckinMilestone; dueOn: string; answeredAt: string; source: "text" | "legacy" | "staff"; patch: CheckinPatchRow }): number // seed + legacy import
getCheckin(db, id: number): CheckinRow | undefined
listCheckins(db, f: { status?: CheckinStatus; personId?: number; milestone?: Milestone; writeback?: WritebackStatus }): CheckinRow[]
latestAnswered(db, personId: number): CheckinRow | undefined // highest answered_at among answered rows
updateCheckin(db, id: number, patch: CheckinPatchRow): void
export type CheckinPatchRow = Partial<Omit<CheckinRow, "id" | "person_id" | "milestone" | "due_on" | "review_reasons">> & { review_reasons?: ReviewReason[] } // JSON-encoded on write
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

// tests/db/schema.test.ts — one test per §5 rule (schema v3)
it("allows one active conversation per person", () => { /* 2nd openConversation throws; after closeConversation a new one opens */ });
it("allows one open placement per person", () => { /* 2nd openPlacement throws until closePlacement */ });
it("maps an active number to one person", () => { /* addChannel same e164 to 2nd person throws; after deactivateChannel it works */ });
it("addChannel deactivates the old primary (numbers are never overwritten)", () => { /* old row active=0, new row active=1 */ });
it("rejects a duplicate outbound dedupe_key", () => { expect(reserveOutbound(db, {...m, dedupeKey: "checkin:1:checkin_ask.0"})).toBeTypeOf("number"); expect(reserveOutbound(db, {...m, dedupeKey: "checkin:1:checkin_ask.0"})).toBeNull(); });
it("rejects a duplicate inbound provider id", () => { /* 2nd insertInbound -> null */ });
it("returns the existing open task per person and type", () => { const a = openTask(db, t, T0); const b = openTask(db, t, T0); expect(b).toEqual({ id: a.id, created: false }); });
it("keeps one check-in per person per milestone, with or without a placement", () => { expect(ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })).not.toBeNull(); expect(ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-02", placementId })).toBeNull(); });
it("lets pulse rows repeat", () => { /* two ensureCheckin pulse with different due_on -> both numbers */ });
it("rejects the old d30-d365 milestones", () => { expect(() => db.exec(`INSERT INTO checkins(person_id, milestone, due_on) VALUES (${personId}, 'd90', '2026-12-01')`)).toThrow(/CHECK/); });
it("accepts v3 values: do_not_contact, outreach, funder_share, gift_card, legacy", () => { /* insertPerson status do_not_contact; consent_events type outreach + funder_share; openTask gift_card; insertAnsweredCheckin source legacy */ });
it("round-trips review_reasons as a JSON array", () => { updateCheckin(db, id, { needs_review: 1, review_reasons: ["wage_out_of_band"] }); expect(JSON.parse(getCheckin(db, id)!.review_reasons)).toEqual(["wage_out_of_band"]); });
it("latestAnswered returns the newest answered check-in", () => { /* g1m answered 2026-10-01, g3m answered 2026-12-01 -> g3m */ });
it("allows one open intro per requester", () => { expect(openIntro(db, 1, T0, T0)).not.toBeNull(); expect(openIntro(db, 1, T0, T0)).toBeNull(); });
it("refuses a database with another SCHEMA_VERSION", () => { /* temp file, PRAGMA user_version = 2, openDb throws /schema version 2/ */ });

// tests/util/clock.test.ts
it("FakeClock advances by hours", () => { const c = new FakeClock(T0); c.advanceHours(48); expect(c.now().toISOString()).toBe("2026-12-03T18:00:00.000Z"); });
it("addDays crosses month and leap boundaries", () => { expect(addDays("2026-12-30", 3)).toBe("2027-01-02"); expect(addDays("2028-02-28", 1)).toBe("2028-02-29"); });
it.each([["2026-01-31", 1, "2026-02-28"], ["2027-11-30", 3, "2028-02-29"], ["2026-08-31", 3, "2026-11-30"], ["2026-09-01", 12, "2027-09-01"], ["2026-12-01", -3, "2026-09-01"]])("addMonths(%s, %i) = %s (clamped)", (d, n, want) => expect(addMonths(d, n)).toBe(want));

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

Plain prepared statements; cast rows with `as unknown as XRow`. `openConversation` and friends set `created_at`/`updated_at` from `at` (never the SQL default). `normalizeUsPhone`: strip non-digits except a leading `+`; 10 digits → `+1…`; 11 digits starting `1` → `+…`; leading `+` with 11–15 digits → keep; else `null`. `addMonths`: add to the month, then clamp the day to the target month's last day. `updateCheckin` JSON-encodes `review_reasons`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/db tests/util && npx tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/util src/db tests/helpers tests/db tests/util src/sync/outbox.ts tsconfig.json
git commit -m "feat(db): clock, phone normalizer, repos and outbox on schema v3 with rule tests"
```

---

### Task 2: FSM contracts + EN/ES templates (E3, 25m, lane B, parallel with T1)

**Files:**
- Modify: `src/fsm/states.ts` (extend `Event`, add `"ASK_JOB"` to `STATES` after `ASK_EMPLOYED`, add types below; keep existing exports unchanged — `CHECKIN_MILESTONES`, `CheckinMilestone`, `MILESTONE_MONTHS`, `STALE_AFTER_DAYS` already exist)
- Create: `src/i18n/index.ts`; replace stubs `src/i18n/en.ts`, `src/i18n/es.ts`
- Test: `tests/i18n/templates.test.ts`

**Interfaces:**
- Consumes: `ReplyExtraction` from `src/nlu/schemas.ts`; `TaskType` from `src/sync/taskSink.ts`; `CheckinMilestone` (existing, `MILESTONE_DUE` already uses it); `PayBasis` from `src/data/normalize.ts`.
- Produces (in `src/fsm/states.ts`):
```ts
export type TimeoutKind = "nudge1" | "nudge2" | "noResponse" | "midFlowSilence" | "consentNudge" | "consentGiveUp";
export type SendPurpose = "consent_ask" | "checkin" | "reply" | "stop_confirm";
export type CloseReason = "done" | "timeout" | "stop" | "review" | "staff_takeover" | "superseded" | "declined" | "wrong_number";
// Event gains (TIMEOUT changes shape; nothing uses it yet):
//   | { type: "BEGIN_CONSENT" } | { type: "YES" } | { type: "NO" } | { type: "WAGE"; cents: number }
//   | { type: "FREE_TEXT" } | { type: "CRISIS" } | { type: "WRONG_NUMBER" }
//   | { type: "UNPARSED"; reason: "llm_unavailable" | "llm_failed" }
//   | { type: "TIMEOUT"; which: TimeoutKind }
export interface ConvCtx { seq: number; milestone?: CheckinMilestone; employerName?: string | null /* null = unknown -> open ask */; firstAskAt?: string; nonText?: number }
export interface CheckinPatch { employed?: "yes" | "no" | "unclear"; sameEmployer?: 0 | 1; employerText?: string | null; jobTitle?: string | null; wageCents?: number; payBasis?: PayBasis; payAmountCents?: number; hoursPerWeek?: number; needsHelp?: boolean; confidence?: number }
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
export type TemplateId = "consent_ask" | "consent_nudge" | "consent_yes" | "checkin_ask" | "checkin_ask_open" | "ask_job" | "nudge1" | "nudge2" | "ask_wage" | "ask_how" | "offer_menu" | "lost_job_ack" | "offer_pay_soon" | "offer_leads_soon" | "intro_requested" | "thanks_review" | "stop_confirm" | "start_confirm" | "help_info" | "non_text" | "crisis";
export interface TemplateVars { name: string; staff: string; org: string; staffPhone: string; employer: string; months: string /* "3 months" | "3 meses", localized by the caller */ }
export const CONSENT_WORDING = "consent-ask-v1";
export function render(id: TemplateId, lang: Lang, vars: TemplateVars): string; // replaces {key}; throws if any {…} remains
```
  `en.ts` / `es.ts` export `en` / `es: Record<TemplateId, string>`. `Lang` from `src/db/types.ts` — if T1 has not landed, declare `type Lang = "en" | "es"` locally in `index.ts` and switch to the import when merging.

- [ ] **Step 1: Write the failing test**

```ts
const ids = Object.keys(en) as TemplateId[];
const vars = { name: "Maria", staff: "Sam", org: "Farming Hope", staffPhone: "(415) 555-0100", employer: "Sunrise Bakery", months: "3 months" };
it("has every template in both languages", () => { expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort()); });
it.each(ids)("%s renders with no leftover placeholders in en and es", (id) => { for (const l of ["en", "es"] as const) expect(render(id, l, vars)).not.toMatch(/\{\w+\}/); });
it("throws when a placeholder has no value", () => { expect(() => render("checkin_ask", "en", { ...vars, employer: undefined as unknown as string })).toThrow(); });
it("keeps every text under 400 characters", () => { /* all ids, both langs */ });
it("never mentions record, custody or recovery (neutral lock screen)", () => { for (const t of [...Object.values(en), ...Object.values(es)]) expect(t).not.toMatch(/parole|prison|jail|incarcerat|record|recovery|shelter|c[aá]rcel|prisi[oó]n|antecedentes|libertad condicional/i); });
it("offers STOP in the consent ask and nudge2 offers 1/2", () => { expect(en.consent_ask).toMatch(/STOP/); expect(es.consent_ask).toMatch(/ALTO/); expect(es.nudge2).toMatch(/1 sí \/ 2 no/); });
it("check-in asks name the time since graduation; the open ask names no employer", () => { expect(en.checkin_ask).toMatch(/\{months\} since you graduated/); expect(en.checkin_ask_open).not.toMatch(/\{employer\}/); });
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
| checkin_ask | Hi {name}, {staff} here. It's been {months} since you graduated! Are you still working at {employer}? Reply YES or NO. | Hola {name}, soy {staff}. ¡Ya pasaron {months} desde tu graduación! ¿Sigues trabajando en {employer}? Responde SÍ o NO. |
| checkin_ask_open | Hi {name}, {staff} here. It's been {months} since you graduated! Are you working right now? Reply YES or NO. | Hola {name}, soy {staff}. ¡Ya pasaron {months} desde tu graduación! ¿Estás trabajando ahora? Responde SÍ o NO. |
| ask_job | Great! Where are you working, and what's your job title? | ¡Qué bien! ¿Dónde trabajas y cuál es tu puesto? |
| nudge1 | Hi {name}, just checking: are you still working at {employer}? YES or NO is fine. | Hola {name}, solo para saber: ¿sigues trabajando en {employer}? Con SÍ o NO basta. |
| nudge2 | Last try from {staff}: still working at {employer}? Reply 1 yes / 2 no. | Último intento de {staff}: ¿sigues en {employer}? Responde 1 sí / 2 no. |
| ask_wage | Great! About how much do you make an hour, and about how many hours a week? (Like: 22, 30 hrs) | ¡Qué bien! ¿Más o menos cuánto ganas por hora y cuántas horas a la semana? (Por ejemplo: 22, 30 horas) |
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
- Consumes: `getPerson`, `setPersonStatus`, `primaryChannel`, `openTask` (T1); `SendPurpose` (T2).
- Produces:
```ts
export type ConsentType = "texts" | "intro" | "wage_stats" | "employer_contact" | "outreach" | "funder_share";
export function recordConsent(db, e: { personId: number; type: ConsentType; granted: boolean; source: string; wording?: string; messageId?: number }, at: string): void // append-only
export function currentConsent(db, personId: number, type: ConsentType): boolean | null // latest row; null = no row. For `texts`, rows with source 'airtable_dnc' are audit only and skipped (the block lives in people.status)
export type Gate = { ok: true } | { ok: false; reason: "do_not_contact" | "no_consent" | "opted_out" | "paused" | "unreachable" | "erased" | "lang_unsupported" | "no_channel" };
export function canSend(db, personId: number, purpose: SendPurpose): Gate;
export function applyStop(db, personId: number, at: string, messageId?: number): void  // texts=0 (source text_reply) + status opted_out
export function applyStart(db, personId: number, at: string, messageId?: number): void // texts=1 (source text_reply) + status active (never lifts do_not_contact)
// Airtable signals (data-layer §8). Idempotent: only writes on a change.
export function applyAirtableSignals(db, personId: number, s: { doNotContact: boolean; hsaWaiver: boolean; stayConnected?: "yes" | "no" | null }, at: string): void
```
  `applyAirtableSignals`: DNC checked → `texts` granted 0 source `airtable_dnc` + status `do_not_contact` + close any open conversation; DNC unchecked while status is `do_not_contact` → status `active`, no consent row ("no consent on file" again). HSA waiver checked → `funder_share` granted 1 source `hsa_waiver`. `stayConnected` yes → `outreach` granted 1, no → `texts` granted 0, both source `followup_form`.
  Rules for `canSend`, in order: `do_not_contact` → blocked, even `stop_confirm`; no active primary channel → `no_channel`; `erased` / `unreachable` → blocked; `lang_supported = 0` → `lang_unsupported` unless `stop_confirm`; `paused` → blocked unless `stop_confirm`; `opted_out` → blocked unless `stop_confirm`; `consent_ask` → ok only if `currentConsent(texts) === null`; `checkin` / `reply` → ok only if `currentConsent(texts) === true`; `stop_confirm` → ok.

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
it("Do Not Contact blocks everything, even the consent ask", () => { applyAirtableSignals(db, p, { doNotContact: true, hsaWaiver: false }, T0); expect(canSend(db, p, "consent_ask")).toEqual({ ok: false, reason: "do_not_contact" }); });
it("unchecking Do Not Contact returns to 'no consent on file'", () => { /* check then uncheck -> currentConsent(texts) === null, consent_ask ok */ });
it("outreach and funder_share never allow a check-in", () => { applyAirtableSignals(db, p, { doNotContact: false, hsaWaiver: true, stayConnected: "yes" }, T0); expect(canSend(db, p, "checkin")).toEqual({ ok: false, reason: "no_consent" }); expect(canSend(db, p, "consent_ask").ok).toBe(true); });
it("'stay connected: no' means never sending the consent ask", () => { /* stayConnected no -> consent_ask blocked */ });
it("unsupported language blocks sends", () => { /* insertPerson langSupported false -> 'lang_unsupported' */ });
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
git commit -m "feat(consent): canSend gate, Airtable signals, append-only consent, STOP/START"
```

---

### Task 4: NLU fast path, redaction, `createNlu` (E5, 25m, lane B, after T2)

**Files:**
- Modify: `src/nlu/fastpath.ts`, `src/nlu/redact.ts` (replace stubs)
- Create: `src/nlu/index.ts`
- Test: `tests/nlu/fastpath.test.ts`, `tests/nlu/redact.test.ts`, `tests/nlu/index.test.ts`

**Interfaces:**
- Consumes: `Event`, `State`, `TemplateId` (T2); `ReplyExtraction` (existing).
- Produces:
```ts
// fastpath.ts
export function normalize(s: string): string; // NFD, strip diacritics, lowercase, trim, collapse spaces, strip leading/trailing non-letter/digit chars (keep a leading "$")
export function fastPath(body: string, state: State | null): Event | null;
// redact.ts
export function redact(text: string): string; // phones -> "[phone]", emails -> "[email]", URLs -> "[url]", street addresses -> "[address]"
// index.ts
export type ExtractResult = { ok: true; extraction: ReplyExtraction; json: string } | { ok: false; reason: "budget" | "failed" };
export interface LlmSlice { lang: "en" | "es"; question: TemplateId | null } // the ONLY person context an LLM may see (data-layer §7)
export type ExtractFn = (redactedBody: string, slice?: LlmSlice) => Promise<ExtractResult>;
export interface ParseResult { event: Event; llmJson?: string }
export interface Nlu { parse(body: string, state: State | null, slice?: LlmSlice): Promise<ParseResult> }
export function createNlu(opts: { extract?: ExtractFn }): Nlu;
```
  `fastPath` order (on `normalize(body)`): 1) whole-message keyword in any state — STOP: `stop, stopall, unsubscribe, cancel, end, quit, alto, baja`; START: `start, unstop, empezar`; HELP: `help, info, ayuda`. 2) crisis substring in any state — `hurt myself, kill myself, suicid, end my life, want to die, evicted tonight, nowhere to sleep, not safe, unsafe, hacerme dano, matarme, quiero morir, no estoy a salvo, me desalojan hoy, no tengo donde dormir` → `CRISIS`. 3) whole-message wrong number — `wrong number, who is this, whos this, numero equivocado, quien es, quien eres` → `WRONG_NUMBER`. 4) state-aware: in `ASK_CONSENT`/`ASK_EMPLOYED` yes = `yes, y, yeah, yep, si, ok, okay, claro, 1` → `YES`; no = `no, nope, n, 2` → `NO`; in `ASK_WAGE` a bare hourly number (`24`, `$24`, `24/hr`, `$24.50 la hora`, `22 an hour`, `18 por hora`) → `WAGE{cents}`; in `OFFER`, `IDLE` or `null`, exactly `1|2|3` → `CHOICE`. Else `null`.
  `createNlu.parse`: `fastPath` hit → `{event}`. Else if `state === "ASK_HOW"` and (no `extract` or extract fails) → `FREE_TEXT`. Else no `extract` → `UNPARSED{llm_unavailable}`. Else `extract(redact(body), slice)`: ok → `{ event: { type: "REPLY", extraction }, llmJson: json }`; `budget` → `UNPARSED{llm_unavailable}`; `failed` → `UNPARSED{llm_failed}`.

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
- Consumes: `State` (incl. `ASK_JOB`), `Event`, `Effect`, `ConvCtx`, `CheckinPatch` (T2); `ConversationKind` (T1); `MIN_CONFIDENCE`, `WAGE_REVIEW_BAND` (existing); `CONSENT_WORDING` (T2).
- Produces:
```ts
export interface TransitionInput { kind: ConversationKind; state: State; ctx: ConvCtx; nudgesSent: number; now: string }
export interface TransitionResult { state: State; ctx: ConvCtx; nudgesSent: number; effects: Effect[] }
export function transition(input: TransitionInput, event: Event): TransitionResult; // pure; unknown (state, event) -> unchanged state, no effects, never throws
export function sameEmployer(reported: string | null, current: string | null | undefined): boolean; // null reported -> true; else accent/case-insensitive "either contains the other"
```
  **SEND key rule:** `key = \`${template}.${ctx.seq}\``, then `ctx.seq += 1`. (The runner prefixes `checkin:<id>:` or `conv:<id>:`.)
  `purpose`: `consent_ask` for consent_ask/consent_nudge; `checkin` for checkin_ask/checkin_ask_open/nudge1/nudge2; `stop_confirm` for stop_confirm; `reply` for everything else.

  **Rows (this task):**

| kind / state | event | → state | effects, in order |
|---|---|---|---|
| consent / IDLE | BEGIN_CONSENT | ASK_CONSENT | ctx.firstAskAt = now; SEND consent_ask |
| consent / ASK_CONSENT | YES | CLOSED | CONSENT granted, text_reply, CONSENT_WORDING; SEND consent_yes; CLOSE done |
| consent / ASK_CONSENT | NO | CLOSED | OPT_OUT (writes texts = 0); SEND stop_confirm; CLOSE declined |
| checkin / IDLE | MILESTONE_DUE m | ASK_EMPLOYED | ctx.milestone = m, ctx.firstAskAt = now; SEND checkin_ask (ctx.employerName set) or checkin_ask_open (null); CHECKIN_STATUS sent |
| checkin / ASK_EMPLOYED | YES, employer known | ASK_WAGE | SAVE_ANSWER {employed yes, sameEmployer 1, confidence 1}; CHECKIN_STATUS answered; SEND ask_wage |
| checkin / ASK_EMPLOYED | YES, employer unknown | ASK_JOB | SAVE_ANSWER {employed yes, confidence 1}; CHECKIN_STATUS answered; SEND ask_job |
| checkin / ASK_JOB | REPLY | ASK_WAGE, or ASK_HOW if wage in band | SAVE_ANSWER {employerText, jobTitle, wageCents if in band, hoursPerWeek}; SEND ask_wage or ask_how |
| checkin / ASK_JOB | FREE_TEXT or UNPARSED | ASK_WAGE | TASK review normal `job unclear (<m>)`; SEND ask_wage |
| checkin / ASK_EMPLOYED | NO | OFFER | SAVE_ANSWER {employed no, confidence 1}; CHECKIN_STATUS answered; TASK lost_job urgent `said not working (<m>)`; SEND lost_job_ack |
| checkin / ASK_EMPLOYED | REPLY employed yes, conf ≥ 0.7, intent answer | ASK_JOB if no employer known or named; else ASK_WAGE, or ASK_HOW if wage in band | SAVE_ANSWER {employed yes, confidence, employerText, jobTitle, hoursPerWeek, payBasis, sameEmployer = sameEmployer(employer, ctx.employerName) ? 1 : 0 (omitted when ctx.employerName is null), wageCents if in band and payBasis hour}; if sameEmployer 0 → NEW_JOB {employerText}; CHECKIN_STATUS answered; SEND ask_job / ask_wage / ask_how |
| checkin / ASK_EMPLOYED | REPLY employed no, conf ≥ 0.7 | OFFER | same as NO, with confidence |
| checkin / ASK_WAGE | WAGE c, or REPLY with wage_per_hour / hours_per_week | ASK_HOW | in band → SAVE_ANSWER {wageCents, hoursPerWeek}; pay not hourly → SAVE_ANSWER {payBasis, payAmountCents} + TASK review `pay not hourly`; out of band → TASK review normal `wage outside 16-75`; SEND ask_how |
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
  const r = transition(base("checkin", "IDLE", { seq: 0, employerName: "Sunrise Bakery" }), { type: "MILESTONE_DUE", milestone: "g3m" });
  expect(r.state).toBe("ASK_EMPLOYED");
  expect(r.effects).toEqual([{ type: "SEND", template: "checkin_ask", key: "checkin_ask.0", purpose: "checkin" }, { type: "CHECKIN_STATUS", status: "sent" }]);
  expect(r.ctx).toMatchObject({ seq: 1, milestone: "g3m", firstAskAt: T0 });
});
it("employer unknown: open ask, then YES -> ASK_JOB", () => { /* employerName null -> SEND checkin_ask_open; YES -> state ASK_JOB, SEND ask_job, no sameEmployer in SAVE_ANSWER */ });
it("ASK_JOB REPLY saves employer and title, then asks wage", () => { /* extraction employer "Mission Deli", job_title "prep cook" -> SAVE_ANSWER {employerText, jobTitle}; SEND ask_wage */ });
it("'$900 a week' is stored as pay basis week, never as an hourly wage", () => { /* REPLY wage null, pay_basis week -> SAVE_ANSWER {payBasis:"week", payAmountCents:90000}, no wageCents, TASK review */ });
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
- Files (added): Modify `src/data/contextCard.ts` (implement `buildContextCard`; stub signatures are fixed); Test `tests/data/contextCard.test.ts`.
- Consumes: repos + outbox + `normalizeUsPhone`, `addMonths` (T1); `canSend`, `recordConsent`, `applyStop`, `applyStart` (T3); `Nlu`, `LlmSlice` (T4); `transition` (T5); `render`, `TemplateVars` (T2); `Channel`, `InboundMessage` (existing); `ContextCard`, `buildContextCard`, `llmSafeSlice` (stub in `src/data/contextCard.ts`).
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
  `buildContextCard(db, personId, now)`: fields per data-layer §7; `job.*` from `latestAnswered` with `COALESCE(staff_*, bot)`; employer = employers.name else employer_text; `months_since_grad` from `graduated_on`. Never reads phone, `case_mgr_org`, message bodies or Airtable ids.
  `sendTemplate`: `canSend` → not ok: `"blocked"` (nothing written). No primary channel → `"blocked"`. Render with vars `{ name: first_name, staff, org, staffPhone, employer: ctx.employerName ?? (lang es ? "tu trabajo" : "your job"), months: MILESTONE_MONTHS[ctx.milestone] as "1 month"/"3 months"/… or "1 mes"/"3 meses"/… }`. `reserveOutbound` (status queued) **before** `channel.send`; null → `"duplicate"`. Send ok → `markOutbound sent` + `saveConversation(lastOutAt)`; throw → `markOutbound failed`, `fail_count + 1`, `"failed"`.
  `runEffects`: all non-SEND effects in one transaction (`BEGIN`/`COMMIT`), then SENDs in order. Dedupe prefix: `checkin:<checkin_id>:` if the conversation has a check-in, else `conv:<id>:`. Mapping: SAVE_ANSWER → `updateCheckin` + `enqueue("airtable","checkins",id)`; CHECKIN_STATUS → status + `sent_at`/`answered_at`; TASK → `openTask` (+ checkin/intro ids) + `enqueue("task_sink","tasks",id, priority==="urgent")` only if created; CONSENT → `recordConsent(texts, …, messageId)`; OPT_OUT/OPT_IN → `applyStop`/`applyStart`; PAUSE → status paused; WRONG_NUMBER → deactivate primary channel + status unreachable; NEW_JOB → job history only: close open placement (`changed_job`, local today), open a new placement (`source: "checkin"`, `employerText`, `startedOn` unset); the schedule is unchanged; CREATE_INTRO → `openIntro(expires now+168h)`, if created → TASK intro_approve normal with `introId`; CLOSE → `closeConversation`.
  `handleInbound`: the `LlmSlice` passed to `nlu.parse` is `{ lang, question: last SEND template of the conversation }` — nothing else. Group → `ignored_group`. `normalizeUsPhone(from)` → find person; none → store message (person null), `openTask(system, low, "unknown number texted")`, no reply → `unknown_number`. `insertInbound` null → `duplicate`. Person `opted_out` and event ≠ START → `ignored_opted_out` (message stored, no reply). Event = `NON_TEXT` if `msg.nonText`, else `nlu.parse(body, conv?.state ?? null)` (store `llmJson`). No active conversation → open `inbound` / `IDLE`. Run `transition`, save conversation (state, ctx, nudges) in the same transaction as the effects, then sends.
  `startCheckin`: blocked if an active conversation exists or `canSend(checkin)` fails; if consent is explicitly false → `updateCheckin(skipped, "no_consent")`. Else `card = buildContextCard(...)`; open `checkin` conversation with `ctx.employerName = card.job.employer` (null → open ask), save the card slice it used in `ctx_json.card`, and step `MILESTONE_DUE`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/helpers/fakeChannel.ts
export class FakeChannel implements Channel { kind = "console" as const; sent: { to: string; body: string }[] = []; failNext = false; async send(to, body) { if (this.failNext) { this.failNext = false; throw new Error("x"); } this.sent.push({ to, body }); return {}; } async *inbound() {} }
// tests/helpers/fixtures.ts
export function makePerson(db, o?: { lang?: Lang; consent?: boolean | null; phone?: string; employerKnown?: boolean }): { personId: number; phone: string } // graduated 2026-09-01 (g3m due 2026-12-01); employerKnown (default true) -> an answered legacy g1m at "Sunrise Bakery"
export function makeDeps(db, clock): EngineDeps & { channel: FakeChannel } // createNlu({}), cfg staff "Sam", phone "(415) 555-0100", org "Farming Hope", window 9-20, 20/h
const inMsg = (from, body, id = randomUUID()) => ({ providerId: id, from, body, receivedAt: clock.now() });

it("runs the EN happy path end to end", async () => {
  const id = ensureCheckin(db, { personId, milestone: "g3m", dueOn: "2026-12-01" })!;
  expect(await startCheckin(deps, id)).toBe("started");
  for (const b of ["yes", "$24", "pretty good", "3"]) await handleInbound(deps, inMsg(phone, b));
  expect(deps.channel.sent.map((s) => s.body)).toEqual([render("checkin_ask","en",v), render("ask_wage","en",v), render("ask_how","en",v), render("offer_menu","en",v), render("intro_requested","en",v)]);
  expect(getCheckin(db, id)).toMatchObject({ status: "answered", employed: "yes", same_employer: 1, wage_cents: 2400 });
  expect(listTasks(db)).toContainEqual(expect.objectContaining({ type: "intro_approve" }));
  expect(takeDue(db, "airtable", T0, 10).map((o) => o.row_id)).toEqual([id]);
});
it("runs the ES path with 'sí' and Spanish templates", async () => { /* lang es, replies "Sí", "18", "bien", "1" -> es copy */ });
it("employer unknown: open ask, then ask_job", async () => { /* makePerson employerKnown false -> first body = checkin_ask_open; "yes" -> ask_job */ });
it("the LLM sees the redacted reply plus lang and question only", async () => { /* fake extract records (text, slice) -> slice deep-equals { lang: "en", question: "checkin_ask" }; text has no name/employer added */ });
it("stores the context-card slice in ctx_json", async () => { /* JSON.parse(conv.ctx_json).card.job.employer === "Sunrise Bakery" */ });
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

// tests/data/contextCard.test.ts
it("builds job fields from the latest answered check-in, staff values winning", () => { /* g1m bot wage 2000, staff_wage 2100 -> card.job.wage_cents 2100 */ });
it("never contains phone, case_mgr_org or Airtable ids", () => { /* person phone +14155550101, case_mgr_org "Org X", airtable_id "recX" -> JSON has none */ });
it("llmSafeSlice is lang + question only", () => { expect(Object.keys(llmSafeSlice(card, "ask_wage"))).toEqual(["lang", "question"]); });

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
git add src/fsm src/data/contextCard.ts tests/fsm tests/data tests/helpers
git commit -m "feat(engine): consent-gated sendTemplate, effects runner, inbound router, context card"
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
  `dueTimeout`: ASK_EMPLOYED — hours since `ctx.firstAskAt`: ≥ `noResponse` → noResponse; ≥ `nudge2` and nudgesSent < 2 → nudge2; ≥ `nudge1` and nudgesSent < 1 → nudge1. ASK_CONSENT — ≥ `consentGiveUp` → consentGiveUp; ≥ `consentNudge` and nudgesSent < 1 → consentNudge. ASK_JOB / ASK_WAGE / ASK_HOW / OFFER / inbound IDLE — hours since `lastOutAt` ≥ `midFlowSilence` → midFlowSilence. Else null.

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
| ASK_EMPLOYED | TIMEOUT noResponse | CLOSED | CHECKIN_STATUS no_response; if ctx.milestone g3m → TASK review `no reply to g3m`; CLOSE timeout |
| ASK_CONSENT | TIMEOUT consentNudge | unchanged | SEND consent_nudge; nudgesSent = 1 |
| ASK_CONSENT | TIMEOUT consentGiveUp | CLOSED | CONSENT not granted, no_reply, CONSENT_WORDING; CLOSE timeout (no send) |
| ASK_JOB / ASK_WAGE / ASK_HOW / OFFER / inbound IDLE | TIMEOUT midFlowSilence | CLOSED | CLOSE timeout (answers kept) |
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
it("noResponse on g3m opens a review task; on g1m it does not", () => {});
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

### Task 8: Graduation milestones, send window, seed 20 fake alumni (E4-lite/E1, 35m, lane C, after T1+T3)

**Files:**
- Modify: `src/scheduler/milestones.ts`, `src/scheduler/quietHours.ts` (replace stubs), `scripts/seed.ts`
- Create: `src/demo/seed.ts`
- Modify: `package.json` scripts — `"seed": "tsx scripts/seed.ts"` (exists)
- Test: `tests/scheduler/milestones.test.ts`, `tests/scheduler/quietHours.test.ts`, `tests/demo/seed.test.ts`

**Interfaces:**
- Consumes: repos incl. `insertAnsweredCheckin` (T1), `recordConsent`, `applyAirtableSignals` (T3), `CHECKIN_MILESTONES`, `MILESTONE_MONTHS`, `STALE_AFTER_DAYS` (existing, `src/fsm/states.ts`), `addDays`, `addMonths` (T1).
- Produces:
```ts
// quietHours.ts
export function localDate(now: Date, tz: string): string;  // 'YYYY-MM-DD' via Intl.DateTimeFormat("en-CA", { timeZone: tz })
export function localHour(now: Date, tz: string): number;  // 0-23, hourCycle "h23"
export function inSendWindow(now: Date, tz: string, w: { start: number; end: number }): boolean; // start <= hour < end
// milestones.ts
export function milestoneDue(graduatedOn: string, m: CheckinMilestone): string; // addMonths(graduatedOn, MILESTONE_MONTHS[m])
export interface MilestoneOpts { staffDone?: (personId: number, m: CheckinMilestone) => boolean } // T13/T16 pass a lookup into their pulled block cells
export function generateMilestones(db: DatabaseSync, now: Date, o?: MilestoneOpts): { created: number; stale: number; superseded: number; staffDone: number; language: number };
// src/demo/seed.ts
export function seedDemo(db: DatabaseSync, o: { today: string; at: string; demoPhone?: string; demoLang?: Lang }): { personIds: number[]; demoPersonId: number };
```
  `generateMilestones`, per person with `program_status = 'graduate'`, `graduated_on` set and status ≠ `erased`, using `today = localDate(now, person.tz)`: (1) for each of `CHECKIN_MILESTONES` with `milestoneDue(...) <= today` → `ensureCheckin` (no placement needed). (2) every `due` check-in: `lang_supported = 0` → `skipped` / `language`; `staffDone(person, m)` → `skipped` / `staff_done`; `today > addDays(due_on, STALE_AFTER_DAYS[m])` → `skipped` / `stale`. (3) per person, among remaining `due` rows with `due_on <= today`, keep the latest `due_on`; others → `skipped` / `superseded`. Consent and `do_not_contact` are not checked here (`canSend` does that at send time).
  `seedDemo` (throws if `people` is non-empty), all names and numbers fake:
  - Cohorts: `Spring 2026` graduated `addMonths(today, -8)`; `Summer 2026` graduated `addDays(addMonths(today, -3), 2)` (g3m due in 2 days); `Fall 2026` graduated `addDays(today, -20)`. Every person gets their cohort date as `graduated_on`, `program_status 'graduate'`.
  - Employers `Sunrise Bakery`, `Mission Deli`, `Bay Kitchen Co`, `Green Table` (all `leads_ok`).
  - 20 people, every other one `es`, phones `+14155550101`…`+14155550120`, `case_mgr_org` NULL.
  - People 1–8 (Spring): answered `g1m` (1–6 yes at their employer, 7–8 no) and answered `g3m` (1–6 yes, same_employer 1, wages 1800–2600; 7 yes at a new employer, same_employer 0, wage 2000; 8 no), `source 'text'`. Their g6m is past its stale window.
  - Person 9 (Summer, **demo person**): answered `g1m` yes at `Sunrise Bakery`, wage 2000, `source 'legacy'` (as if read from their column) → the g3m ask names the employer. People 10–14: Summer, nothing answered. People 15–20: Fall.
  - Consent `texts` granted (`intake_form`, wording `demo-2026-11`) for people 1–17; none for 18–20. Person 20: `applyAirtableSignals({ doNotContact: true, hsaWaiver: false })`.
  - If `demoPhone`: person 9 gets that number and `demoLang` (default `es`), and **every other person is set `paused`** so only the demo phone is ever texted.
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
it("g3m is due 3 calendar months after End Date, clamped", () => { expect(milestoneDue("2026-08-31", "g3m")).toBe("2026-11-30"); expect(milestoneDue("2026-09-01", "g1y")).toBe("2027-09-01"); });
it("creates g3m on its due date and not before", () => { /* graduated 2026-09-01; now 2026-11-30 local -> no 'due' g3m (g1m created then skipped stale); 2026-12-01 -> g3m due */ });
it("first import never fires a backlog", () => { /* graduated 13 months ago: g1m, g3m, g6m skipped stale; g1y (1 month late, < 60 days) due */ });
it("two milestones due at once: latest wins, older superseded", () => { /* ensureCheckin g1m due yesterday + g3m due today, both inside their stale window -> g1m skipped superseded */ });
it("staff already filled their column -> skipped staff_done", () => { /* staffDone: () => true -> skip_reason 'staff_done', created count unchanged */ });
it("no bot check-ins for unsupported languages", () => { /* lang_supported 0 -> skipped 'language' */ });
it("non-graduates and people without End Date get nothing", () => {});
it("is idempotent", () => { generateMilestones(db, now); expect(generateMilestones(db, now).created).toBe(0); });

// seed
it("seeds 20 fake alumni with 555-01xx numbers and no case-manager org", () => { /* count 20; all e164 /^\+141555501\d\d$/; case_mgr_org all null; all graduate with graduated_on */ });
it("grants texts consent to 17 people with the demo wording; person 20 is do_not_contact", () => {});
it("puts 8 answered g3m check-ins in Spring 2026 (7 employed, 6 same employer)", () => {});
it("gives the demo person a known employer from a legacy g1m", () => { /* latestAnswered(9).employer_text "Sunrise Bakery", source legacy */ });
it("with a demo phone, only the demo person is active", () => { /* person 9 e164 = demoPhone, lang es; others paused or do_not_contact */ });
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
git commit -m "feat(scheduler): graduation milestones with stale/superseded/staff_done rules, send window, demo seed"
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
- Consumes: engine (T6), `currentConsent` (T3), `dueTimeout`/`SENDING_TIMEOUTS` (T7), `generateMilestones`/`MilestoneOpts`/`inSendWindow`/`localDate` (T8), `createNlu` (T4), `makeLlmExtract`/`openRouterModelCall` (T10), `IMessageChannel`/`debounceInbound` (T11), `offsetClock` (T1).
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
it("3-month time travel sends exactly the demo person's check-in", async () => { seedDemo(db, { today, at, demoPhone: "+14155550199" }); clock.advanceDays(2); const r = await tick(deps); expect(r.checkinsStarted).toBe(1); expect(deps.channel.sent).toEqual([{ to: "+14155550199", body: expect.stringMatching(/3 meses.*sigues trabajando en Sunrise Bakery/s) }]); });
it("asks consent before any check-in for people with no consent row, never Do Not Contact", async () => { /* seed without demo phone: consentAsks 2 (people 18, 19); person 20 gets nothing; none of 18-20 get checkin_ask */ });
it("running tick twice at the same instant sends nothing new (Review Focus 3)", async () => { await tick(deps); const n = deps.channel.sent.length; await tick(deps); expect(deps.channel.sent.length).toBe(n); });
it("sends nothing at 7am local but still closes timed-out conversations (Review Focus 4)", async () => { /* clock at 15:00Z (07:00 PST): checkinsStarted 0; an ASK_WAGE conversation 72h old is closed */ });
it("defers a nudge that falls in quiet hours to the next window", async () => { /* 48h lands 21:00 local -> deferred; next morning 09:00 -> nudge1 sent */ });
it("drives nudges and no_response with the fake clock", async () => { /* +48h nudge1, +144h nudge2, +312h checkin no_response + review task (g3m) */ });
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
Expected: Spanish ask naming "3 meses" and Sunrise Bakery → wage + hours → how → menu → intro text printed with `→`; the `TickReport` line shows `checkinsStarted: 1`.

- [ ] **Step 5: Commit**

```bash
git add src/channels src/scheduler/tick.ts src/app.ts src/index.ts src/config/env.ts .env.example scripts/tick.ts package.json tests/channels tests/scheduler
git commit -m "feat(app): console channel, tick with --now time travel, app loop"
```

---

### Task 10: LLM extraction — AI SDK 7 + OpenRouter, retry, fallback, daily cap (E5, 30m, lane B, after T4)

**Files:**
- Modify: `src/nlu/llm.ts` (replace stub), `src/nlu/schemas.ts` (`ReplyExtraction` gains three nullable fields)
- Test: `tests/nlu/llm.test.ts`

**Interfaces:**
- Consumes: `ExtractFn`, `ExtractResult`, `LlmSlice` (T4); `ReplyExtraction` (existing); `incrCounter`, `getState` (T1); `Clock` (T1).
- Produces:
```ts
// schemas.ts — ReplyExtraction gains (all nullable; same_employer is decided by CODE, not the model):
//   job_title: z.string().nullable(), hours_per_week: z.number().positive().max(100).nullable(),
//   pay_basis: z.enum(["hour","day","week","month","year","gig","unknown"]).nullable()
export const LLM_CONFIDENCE_CAP = 0.9;
export function buildPrompt(redactedBody: string, slice?: LlmSlice): string; // "Language: es\nQuestion asked: ask_wage\nReply: <text>" — nothing else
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
  `makeLlmExtract`: for each model, up to 2 attempts. Before each attempt: if `getState("llm_calls:<UTC YYYY-MM-DD>") >= dailyBudget` → `{ ok: false, reason: "budget" }`; else `incrCounter`. `call` throws or `ReplyExtraction.safeParse` fails → next attempt / next model. Success → confidence capped at `LLM_CONFIDENCE_CAP` → `{ ok: true, extraction, json: JSON.stringify(extraction) }`. The `ModelCall` text is `buildPrompt(redactedBody, slice)`. All fail → `{ ok: false, reason: "failed" }`.
  `EXTRACTION_INSTRUCTIONS` (exact):
  > You read ONE text message from a graduate of a job-training program, replying to a check-in about their job. Fill only the schema fields. employed: "yes" if they say they are working, "no" if not, else "unclear". employer: the workplace name if they name one, else null. job_title: their role if they name one, else null. wage_per_hour: hourly pay in US dollars only if stated as hourly or as a bare number, else null (never convert weekly or monthly pay). pay_basis: "hour" for hourly or a bare number; "day", "week", "month", "year" when they say so; "gig" for tips, percentage or per-job pay; else null. hours_per_week: a number only if they state hours per week, else null. language: "en" or "es". needs_help: true if they ask for help or describe a problem. intent: "stop" if they want no more texts; "wrong_number" if this is not the person; "wants_intro" if they want to meet another grad; "wants_raise" if they ask about raises; "help" if they ask what this is; "answer" for a normal reply; else "other". confidence: 0 to 1. In Spanish, "me dieron de baja" means they were let go (employed "no"), not a stop request.

- [ ] **Step 1: Write the failing test** (fake `ModelCall`, never the network)

```ts
const good = { employed: "yes", employer: "Tartine", job_title: null, wage_per_hour: 24, pay_basis: "hour", hours_per_week: null, language: "es", needs_help: false, intent: "answer", confidence: 0.85 };
it("returns a parsed extraction from the first model", async () => { const calls: string[] = []; const ex = makeLlmExtract({ call: async (m) => { calls.push(m); return good; }, models: ["a", "b"], db, clock, dailyBudget: 45 }); expect(await ex("sí, sigo en Tartine, $24")).toMatchObject({ ok: true, extraction: good }); expect(calls).toEqual(["a"]); });
it("caps model confidence at 0.9", async () => { /* model returns confidence 0.99 -> extraction.confidence 0.9 */ });
it("the prompt is the reply plus lang and question, nothing else", () => { expect(buildPrompt("sí, $24", { lang: "es", question: "ask_wage" })).toBe("Language: es\nQuestion asked: ask_wage\nReply: sí, $24"); });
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
git add src/nlu/llm.ts src/nlu/schemas.ts tests/nlu/llm.test.ts
git commit -m "feat(nlu): AI SDK 7 extraction with retry, model fallback and daily cap"
```

---

### Task 11: iMessage channel via Photon Spectrum cloud + debounce (E6-thin, 45m, lane C, starts at 0:00)

**Files:**
- Modify: `src/channels/imessage.ts` (replace stub)
- Create: `src/channels/debounce.ts`, `scripts/imessage-smoke.ts`
- Test: `tests/channels/imessage.test.ts`, `tests/channels/debounce.test.ts`

**Interfaces:**
- Consumes: `Channel`, `InboundMessage` (existing); `INBOUND_DEBOUNCE_SECONDS` (existing); env `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET`. Working reference: `scripts/spectrum-echo.ts` (verified 2026-11-27: inbound received and replied on the Free shared line).
- Produces:
```ts
// imessage.ts
export class IMessageChannel implements Channel {
  readonly kind = "imessage";
  static create(opts: { projectId: string; projectSecret: string }): Promise<IMessageChannel>; // Spectrum({ projectId, projectSecret, providers: [imessage.config()] })
  send(to: string, body: string): Promise<{ providerId?: string }>; // reply via the cached Space for `to` (from the last inbound); if none, try imessage(app).user(to) -> space.create -> send; throw a typed NoSpaceError if the plan refuses
  inbound(): AsyncIterable<InboundMessage>;           // for await (const [space, msg] of app.messages) -> cache space by sender -> toInbound
  stop(): Promise<void>;                              // app.stop()
}
export class NoSpaceError extends Error {}
export function toInbound(space: { id: string; type: "dm" | "group" }, msg: { id: string; direction: "inbound" | "outbound"; content: { type: string; text?: string }; sender?: { id: string }; timestamp: Date }): InboundMessage | null;
// debounce.ts
export function debounceInbound(source: AsyncIterable<InboundMessage>, quietMs: number): AsyncIterable<InboundMessage>;
```
  Read the installed `spectrum-ts` / `@spectrum-ts/imessage` type defs before coding; adjust field names in `toInbound` to the real `Message` shape and note any change in this task.
  `toInbound`: outbound or no sender -> null; `isGroup = space.type === "group"`; text -> `body = text`; any other content type -> `nonText: true`, `body: ""`; `providerId = msg.id`; `from = sender.id`.
  `debounceInbound`: per `from`, hold messages until `quietMs` passes with no new one from that sender; emit one merged message: bodies joined with `"\n"` (non-text parts dropped), `providerId` = ids joined with `"+"`, `nonText` true only if every part was non-text, `receivedAt` = last.
  **Plan limits (Free/Pro):** only phones on the Photon Users page can text; no cold outreach. The demo is **inbound-first**: the person texts first, the bot replies in that Space. Whether the bot can open a Space to an *added* user who never texted is unverified — the smoke test answers it; if refused, `send` throws `NoSpaceError` and the engine waits for the person to text first.

- [ ] **Step 1: Write the failing tests** (pure functions only; no network)

```ts
it("maps a DM text", () => { expect(toInbound({ id: "s1", type: "dm" }, { id: "g1", direction: "inbound", content: { type: "text", text: "sí" }, sender: { id: "+14155550109" }, timestamp: d })).toEqual({ providerId: "g1", from: "+14155550109", body: "sí", receivedAt: d, isGroup: false, nonText: false }); });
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

- [ ] **Step 3: Implement** both modules and `scripts/imessage-smoke.ts`: connect, print `ready`, wait for the next inbound, reply `"Still There? smoke test"` in that Space, then try `send(<same number>)` again outside the loop to learn whether a second, bot-initiated message works; print the result and exit.

- [ ] **Step 4: Run tests; then manual smoke**

Run: `npx vitest run tests/channels && npx tsc --noEmit`
Expected: PASS.
Manual (stop any other listener on this project first — two listeners split the stream): `npx tsx scripts/imessage-smoke.ts`, then text "hola" to +1 (628) 264-7656 from an added phone.
Expected: the script prints `{ from: "+1…", body: "hola", isGroup: false, nonText: false }`, the phone gets the smoke reply, and the script reports whether the follow-up send worked.

- [ ] **Step 5: Commit**

```bash
git add src/channels/imessage.ts src/channels/debounce.ts scripts/imessage-smoke.ts tests/channels
git commit -m "feat(channel): iMessage via Photon Spectrum cloud, inbound debounce"
```

---

### Task 12: Task sink — console + monday create/notify + outbox drain (E7-thin, 30m, lane A, after T9)

**Files:**
- Modify: `src/sync/monday.ts` (implement `push`, `notify`; `pullUpdates` stays a throw — later plan)
- Create: `src/sync/consoleSink.ts`, `src/sync/drainTasks.ts`, `src/config/mondayMap.ts`
- Modify: `src/app.ts` (`AppDeps.sink?: TaskSink`; `makeAppDeps` builds it; `runCycle` calls `drainTaskOutbox` after `tick`)
- Modify: `src/fsm/effects.ts` — the first `CHECKIN_STATUS answered` for a check-in also opens a `gift_card` task (low, `checkinId`), in the same transaction
- Test: `tests/sync/monday.test.ts`, `tests/sync/drainTasks.test.ts`, `tests/fsm/giftCard.test.ts`

**Interfaces:**
- Consumes: `TaskSink`, `TaskOut`, `TaskType` incl. `gift_card` (existing); outbox, tasks, people, syncState repos (T1); `runEffects` (T6).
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
  `taskTitle`: lost_job `"{name} ({cohort}) says they lost their job"`; needs_help `"{name} ({cohort}) may need help"`; review `"Review a reply from {name} ({cohort})"`; intro_approve `"{name} ({cohort}) wants to meet another grad"`; wrong_number `"Wrong number for {name} ({cohort})"`; gift_card `"Send {name} ({cohort}) the check-in gift card"` (never an amount); sync_error `"Bot sync stopped"`; system `"Bot notice"`. Missing cohort → `"no cohort"`.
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
// giftCard
it("an answered check-in opens one gift_card task", async () => { /* run the EN happy path -> exactly one open gift_card task with checkin_id; a second answer on the same check-in opens none */ });
it("the gift card title has no amount", () => { expect(taskTitle("gift_card", "Maria", "Summer 2026")).toBe("Send Maria (Summer 2026) the check-in gift card"); });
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
git add src/sync src/config/mondayMap.ts src/app.ts src/fsm/effects.ts tests/sync tests/fsm/giftCard.test.ts
git commit -m "feat(tasks): console + monday task sink, gift_card task, budget and privacy-safe titles"
```

---

### Task 13: Airtable — allow-list guard, CSV first load, `Bot· Check-ins` push (E8-thin, 45m, lane B, after T1+T3; wiring after T9)

**Files:**
- Modify: `src/config/airtableMap.ts` (implement `resolveFieldIds`, `assertAllowed`; data and signatures stay), `src/data/summary.ts` (implement `summaryLine`), `src/sync/csvImport.ts`, `src/sync/airtable.ts` (replace stubs), `src/config/env.ts` + `.env.example` (add `AIRTABLE_PUSH_INTERVAL_MIN`, default `720`; demo uses `1`)
- Create: `scripts/import-csv.ts` (`package.json` — `"import:csv": "tsx scripts/import-csv.ts"`), `scripts/sandbox-base.ts` (`"sandbox:base"`)
- Modify: `src/app.ts` (`AppDeps.airtable?: { client: AirtableClient; resolved: ResolvedFields }`; `runCycle` pushes when due; schema drift check 1×/day)
- Test: `tests/config/airtableMap.test.ts`, `tests/data/summary.test.ts`, `tests/sync/csvImport.test.ts`, `tests/sync/airtable.test.ts`

**Interfaces:**
- Consumes: repos, outbox, syncState, `normalizeUsPhone`, `openTask` (T1); `applyAirtableSignals` (T3); everything exported by `src/config/airtableMap.ts` (`APPRENTICE_FIELDS`, `READ_ALLOWLIST`, `DENIED_FIELDS`, `BOT_CHECKINS`, `OPTION_RULES`, `SchemaSnapshot`, `ResolvedFields`); `SummaryInput` (stub in `src/data/summary.ts`); `fixtures/airtable-schema.sanitized.json`.
- Produces:
```ts
// airtableMap.ts (signatures already in the file)
resolveFieldIds(schema: SchemaSnapshot): ResolvedFields
assertAllowed(fieldIds: readonly string[], mode: "read" | "write", resolved: ResolvedFields): void
// summary.ts
summaryLine(s: SummaryInput): string
// csvImport.ts
export function parseCsv(text: string): string[][]; // RFC 4180: quotes, "" escapes, commas/newlines in quotes, CRLF, BOM stripped
export function importApprenticeCsv(db: DatabaseSync, csv: string, o: { at: string; defaultTz: string }): { imported: number; skipped: { row: number; reason: string }[]; ignoredColumns: number };
// airtable.ts — the one module that talks to Airtable
export interface AirtableRecord { id: string; fields: Record<string, unknown> } // keys are FIELD IDS (returnFieldsByFieldId)
export interface AirtableClient {
  schema(): Promise<SchemaSnapshot>;
  select(tableId: string, o: { fieldIds: string[]; filterByFormula?: string; recordIds?: string[] }): Promise<AirtableRecord[]>;
  create(tableId: string, rows: { fields: Record<string, unknown> }[], o: { typecast: false }): Promise<string[]>;
  update(tableId: string, rows: AirtableRecord[], o: { typecast: boolean }): Promise<void>; // true ONLY from Task 16's open_select request
}
export function airtableLibClient(token: string, baseId: string): AirtableClient; // airtable.js inside new Bottleneck({ minTime: 200, maxConcurrent: 1 }); returnFieldsByFieldId; assertAllowed on every request and response; never logs a body
export const FULL_TIME_HOURS_PER_WEEK = 30; // TODO(FH, data-layer §11 Q7)
export function checkinRow(db: DatabaseSync, checkinId: number, resolved: ResolvedFields): Record<string, unknown>; // keyed by Bot· Check-ins field id
export function pushCheckins(d: { db: DatabaseSync; client: AirtableClient; clock: Clock; monthlyBudget: number; resolved: ResolvedFields }): Promise<{ created: number; updated: number; calls: number; stopped: boolean }>;
```
  `resolveFieldIds`: for each `READ_ALLOWLIST` spec, find the live field by pinned id, else by exact name; missing → `paused {missing}`; live type ≠ spec type → `paused {type_changed}`. `Bot· Check-ins` fields resolve by name as `bot.<key>`. `hash` = sha256 of the sorted allow-listed `id:type` pairs.
  `assertAllowed`: read set = resolved ids of `READ_ALLOWLIST` + `bot.*`; write set = resolved ids of bot-written `bot.*` (not `staffFields`) + RW block fields in `WRITE_BACK_FIELDS`. Any other id → throw `Error("field not allowed: <id>")` (id only, never a value).
  `importApprenticeCsv`: header → column index for the `APPRENTICE_FIELDS` names only; every other column is dropped right after parsing (count it in `ignoredColumns`). Missing `Name`, `Phone Number`, `Status` or `End Date` column → throw. Per row: blank/invalid phone → skip `"bad phone"`; phone already on an active channel → skip `"exists"` (re-import is a no-op); `Name` → first word of the first line; `Status` → `graduate` if `OPTION_RULES.graduateStatus` matches, else `other`; `End Date` (`M/D/YYYY` or `YYYY-MM-DD`) → `graduated_on`; cohort by name, else inserted; `Languages` → `es` (Spanish only) / `en` (any English) / `lang_supported = 0` + one low `system` task `"no supported language"`; `Do Not Contact` / `HSA Consent Waiver` (`checked`) → `applyAirtableSignals`. No `texts` grant is written (existing alumni get the consent ask, design §13). Legacy check-in blocks are not imported here (later plan, through the T15 rules).
  `summaryLine`: `"<N>-month|1-year · employed|not working|unclear · <title> @ partner|other · $<d.dd>/h · <h> h/wk · answered <date> · high|medium|low confidence"`; parts with no value are omitted; `needsReview` appends `· needs review`.
  `checkinRow` (`Bot· Check-ins`, data-layer §3): `Check-in` = `"<first name> · <milestone label> · <YYYY-MM of due_on>"`; `Apprentice` = `[people.airtable_id]` (omitted when null, e.g. seeded people); Milestone, Due on, Status (`opted out` when the person is `opted_out` / `do_not_contact`), Answered on, Employed, Employer, Employer is partner (`employer_id` set), Job title, Wage per hour (dollars, 2 dp), Pay basis, Hours per week, FT/PT (`ft_pt`, else from hours vs `FULL_TIME_HOURS_PER_WEEK`), Job start date, Same employer (Yes/No/Unknown), Source, Confidence, Needs review, Review reasons, Summary. **Never:** phone, message text, needs-help detail, consent wording, `case_mgr_org`, `Staff:` columns, `Decision`, `Write-back`.
  `pushCheckins`: `takeDue("airtable", now, 50)` for table `checkins`; split into creates (`airtable_id` null) and updates; chunks of 10; before each call: if `getState("airtable_calls:<UTC YYYY-MM>") + 1 > monthlyBudget` → `openTask(sync_error, urgent, "Airtable monthly budget reached")` (person null), return `stopped: true` (rows stay queued); else `incrCounter`, call with `typecast: false`, store returned ids in `checkins.airtable_id`, `ack`. `runCycle` calls it when `deps.airtable` is set and `now − getState("airtable_last_push") ≥ AIRTABLE_PUSH_INTERVAL_MIN`.
  `scripts/sandbox-base.ts --base <sandbox base id>`: reads `AIRTABLE_SANDBOX_TOKEN` (needs `schema.bases:write`; never `AIRTABLE_TOKEN`), creates from the fixture: `Apprentice Dashboard` with the allow-listed fields + the four blocks (same names and types; select options get placeholder text), `Employment Partnerships` (allow-listed fields), and `Bot· Check-ins` per data-layer §3 with field descriptions. New ids are fine: `resolveFieldIds` falls back to names.

- [ ] **Step 1: Write the failing tests**

```ts
// airtableMap — Review Focus 6 (fixture = fixtures/airtable-schema.sanitized.json)
it("every allow-listed field exists in the fixture with the same id and type", () => { const r = resolveFieldIds(fixture); expect(r.paused).toEqual([]); for (const f of READ_ALLOWLIST) expect(r.ids[f.key]).toBe(f.id); });
it("resolves by name when ids differ (sandbox)", () => { /* fixture with every id rewritten -> ids follow the new ones, paused [] */ });
it("a deleted field or changed type is paused, not fatal", () => { /* drop g3m.wage, retype g1m.wage to singleLineText -> paused has both */ });
it("allow-list and denial list never overlap", () => { const allowed = new Set(READ_ALLOWLIST.map((f) => f.id)); for (const d of DENIED_FIELDS) expect(allowed.has(d.id)).toBe(false); });
it.each(DENIED_FIELDS.map((d) => d.id))("assertAllowed rejects denied field %s for read and write", (id) => { expect(() => assertAllowed([id], "read", resolved)).toThrow(id); expect(() => assertAllowed([id], "write", resolved)).toThrow(id); });
it("write mode rejects gift-card, Benefits and identity fields", () => { for (const k of ["g3m.giftCard", "g3m.benefits", "apprentices.name"]) expect(() => assertAllowed([resolved.ids[k]!], "write", resolved)).toThrow(); });
it("the error names the id, never a value", () => { /* message matches /^field not allowed: fld\w+$/ */ });

// summary
it("templates the Summary line", () => { expect(summaryLine({ milestone: "g3m", employed: "yes", jobTitle: "line cook", employerIsPartner: true, wageCents: 2400, payBasis: "hour", payAmountCents: 2400, hoursPerWeek: 32, answeredOn: "2026-12-01", confidence: 0.95, needsReview: false })).toBe("3-month · employed · line cook @ partner · $24.00/h · 32 h/wk · answered 2026-12-01 · high confidence"); });
it("omits missing parts instead of guessing", () => { /* no wage, no title -> no "$", no "@" */ });

// csv — Review Focus 5
it("parses quotes, embedded commas/newlines, CRLF and a BOM", () => { expect(parseCsv('﻿a,b\r\n"x, y","line1\nline2"\r\n')).toEqual([["a", "b"], ["x, y", "line1\nline2"]]); });
it("reads only allow-listed columns: a Case Notes marker never reaches the DB", () => { /* csv has "Case Notes" = "ZZ-MARKER-1"; after import, every row of every table JSON-stringified has no "ZZ-MARKER-1"; ignoredColumns 1 */ });
it("stores the first word of the first line of Name only", () => { /* "Maria José Lopez\nsecond" -> first_name "Maria" */ });
it("imports End Date, Status and cohort; non-graduates are 'other'", () => {});
it("maps Do Not Contact and HSA Consent Waiver", () => { /* checked -> status do_not_contact; waiver -> funder_share row */ });
it("Spanish only -> es; English + Spanish -> en; neither -> lang_supported 0 + one task", () => {});
it("normalizes phones and skips bad rows with a reason", () => { /* "(415) 555-0101" ok; "" -> bad phone; "555-0101" -> bad phone */ });
it("re-importing the same file creates nothing and writes no texts grant", () => {});

// push (fake AirtableClient)
it("creates one Bot· Check-ins row per check-in, then updates it by airtable_id", async () => { /* 1st push: create with 1 row, keyed by resolved bot field ids, Employed "Yes", Wage per hour 24; 2nd push after a staff-irrelevant change: update with the stored rec id */ });
it("every call has typecast false", async () => { /* all recorded o.typecast === false */ });
it("batches 10 records per call", async () => { /* 23 check-ins -> create calls with 10, 10, 3 rows; calls 3 */ });
it("never sends phone, text, case_mgr_org, Staff:, Decision or Write-back fields", async () => { /* JSON of every call has no "+1415", no "Org X", none of the resolved ids of bot.staffEmployed / staffWage / decision / writeBack */ });
it("Summary is the templated line", async () => {});
it("stops at the monthly budget and opens one sync_error task", async () => { setState(db, "airtable_calls:2026-12", "900"); /* stopped true, client never called, sync_error task open, outbox rows kept */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/config tests/data/summary.test.ts tests/sync/csvImport.test.ts tests/sync/airtable.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the modules, scripts (`import:csv <file>` prints imported/skipped/ignored-column counts, never a cell value) and the `runCycle` hook.

- [ ] **Step 4: Run tests; then sandbox base check**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.
Manual (sandbox base only): `AIRTABLE_SANDBOX_TOKEN=… npm run sandbox:base -- --base <sandbox id>`, then `AIRTABLE_TOKEN=<sandbox token> AIRTABLE_BASE_ID=<sandbox id> AIRTABLE_PUSH_INTERVAL_MIN=1 npm start -- --days 2`, answer the check-in.
Expected: one `Bot· Check-ins` row appears with `Employed = Yes` and a templated `Summary` within ~1 minute.

- [ ] **Step 5: Commit**

```bash
git add src/sync src/config src/data/summary.ts scripts/import-csv.ts scripts/sandbox-base.ts src/app.ts package.json .env.example tests/config tests/data tests/sync
git commit -m "feat(airtable): allow-list guard, Apprentice Dashboard CSV load, Bot· Check-ins push under budget"
```

---

### Task 14: Graduation-anchored metrics + funder CSV (E9-min, 30m, lane C, after T1+T8)

**Files:**
- Modify: `src/dashboard/metrics.ts`, `src/dashboard/export.ts` (replace stubs)
- Create: `scripts/report.ts`; `package.json` — `"report": "tsx scripts/report.ts"`
- Test: `tests/dashboard/metrics.test.ts`

**Interfaces:**
- Consumes: DB (T1); `addMonths` (T1); `CHECKIN_MILESTONES` (existing); `seedDemo` (T8, for the hand-computed fixture).
- Produces:
```ts
export interface CohortMilestone { cohort: string; graduatedOn: string | null; milestone: CheckinMilestone; graduates: number; due: number; reached: number; employed: number; unclear: number; sameEmployer: number; responseRatePct: number | null; employedPctOfReached: number | null; employedPctOfGraduates: number | null; sameEmployerPct: number | null; avgWageUsd: number | null }
export function byCohortMilestone(db: DatabaseSync, milestone: CheckinMilestone): CohortMilestone[];
export interface Within3Months { cohort: string; graduates: number; reached: number; employed: number; pctOfGraduates: number | null; pctOfReached: number | null }
export function employedWithin3Months(db: DatabaseSync): Within3Months[]; // the HSA target
export const FUNDER_CSV_HEADER: "cohort,graduated_on,milestone,graduates,due,reached,response_rate_pct,employed,employed_pct_of_reached,employed_pct_of_graduates,same_employer,same_employer_pct,avg_wage_usd";
export function funderCsv(db: DatabaseSync): string; // per cohort: g1m, g3m, g6m, g1y rows, then a "within_3m" row (same columns; due/same_employer/wage blank)
```
  Definitions (one place, design §5, data-layer §4): `graduates` = people in the cohort with `program_status = 'graduate'`, `graduated_on` set, status ≠ `erased`. `due` = check-ins for that milestone with status ≠ `skipped`. Effective employed = `COALESCE(staff_employed, employed)`. `reached` = effective employed in (`yes`,`no`). `unclear` = effective `unclear` (listed apart, not in any denominator). `employed` = effective `yes`. `sameEmployer` = effective `yes` AND `same_employer = 1`. `responseRatePct` = reached / due. `employedPctOfReached` = employed / reached; `employedPctOfGraduates` = employed / graduates; `sameEmployerPct` = sameEmployer / reached. Within 3 months: a graduate counts as `employed` if effective `yes` at g1m or g3m, or any answered check-in has `job_started_on <= addMonths(graduated_on, 3)`; `reached` = graduates with an answered g1m or g3m. Percentages rounded to 1 dp, null when the denominator is 0. `avgWageUsd` = mean of `COALESCE(staff_wage_cents, wage_cents)` over employed rows with an hourly wage, rounded to the dollar, only when ≥ 5 values (k ≥ 5). CSV small-cell rule: when `reached < 5`, write `<5` for employed and same_employer and leave every pct and the wage blank. `scripts/report.ts` prints the tables and writes `data/funder-<YYYY-MM-DD>.csv`.

- [ ] **Step 1: Write the failing test** (hand-computed from `seedDemo`)

```ts
it("matches the hand count for Spring 2026 g3m", () => {
  seedDemo(db, { today: "2026-12-01", at: T0 });
  expect(byCohortMilestone(db, "g3m").find((r) => r.cohort === "Spring 2026")).toMatchObject({ graduates: 8, due: 8, reached: 8, employed: 7, sameEmployer: 6, responseRatePct: 100, employedPctOfReached: 87.5, employedPctOfGraduates: 87.5, sameEmployerPct: 75, avgWageUsd: expect.any(Number) });
});
it("Spring 2026 g1m: 6 of 8 employed", () => { /* employed 6, employedPctOfReached 75 */ });
it("employed within 3 months uses g1m OR g3m, with two denominators", () => {
  const rows = employedWithin3Months(db);
  expect(rows.find((r) => r.cohort === "Spring 2026")).toMatchObject({ graduates: 8, reached: 8, employed: 7, pctOfGraduates: 87.5, pctOfReached: 87.5 });
  expect(rows.find((r) => r.cohort === "Summer 2026")).toMatchObject({ graduates: 6, reached: 1, employed: 1, pctOfGraduates: 16.7, pctOfReached: 100 });
});
it("a job start within 3 months of graduation counts even without a g1m/g3m yes", () => { /* g6m answered yes with job_started_on = graduated_on + 2 months */ });
it("a staff correction overrides the bot value", () => { /* set staff_employed 'no' on one g3m 'yes' row -> employed 6 */ });
it("unclear answers are listed apart, not in the denominators", () => { /* one g3m row employed 'unclear' -> unclear 1, reached 7 */ });
it("cohorts with nothing due report nulls, not NaN", () => { /* Fall 2026 g3m: due 0, pct null */ });
it("CSV header matches exactly and suppresses small cells", () => { const lines = funderCsv(db).trim().split("\n"); expect(lines[0]).toBe(FUNDER_CSV_HEADER); /* Summer 2026 within_3m: reached 1 -> "<5" and blanks */ });
it("CSV contains no names or phones", () => { expect(funderCsv(db)).not.toMatch(/\+1415|Maria/); });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/dashboard`
Expected: FAIL.

- [ ] **Step 3: Implement** the two modules and the script.

- [ ] **Step 4: Run tests and the report**

Run: `npx vitest run tests/dashboard && npx tsc --noEmit && DB_PATH=./data/demo.db npm run report`
Expected: PASS; table shows Spring 2026 g3m employed 87.5%, same employer 75.0%, employed within 3 months 87.5%; CSV path printed.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard scripts/report.ts package.json tests/dashboard
git commit -m "feat(metrics): graduation-anchored employment by cohort, within-3-months, funder CSV with small-cell suppression"
```

---

### Task 15: Rules normalizer + legacy dry-run (E5-rest, 25m, lane C, after T1; script after T13)

**Files:**
- Modify: `src/data/normalize.ts` (implement the stub; signatures are fixed)
- Create: `scripts/legacy-dry-run.ts`; `package.json` — `"dry-run:legacy": "tsx scripts/legacy-dry-run.ts"`
- Test: `tests/data/normalize.test.ts`

**Interfaces:**
- Consumes: `CHECKIN_BLOCKS`, `FieldSpec`, `CleanType` (`src/config/airtableMap.ts`); `listPartners` (T1); script only: `airtableLibClient`, `resolveFieldIds`, `assertAllowed` (T13).
- Produces (all in `src/data/normalize.ts`, already declared):
```ts
normalizeWage(raw: string): Normalized<WageValue>
normalizeDate(raw: string, ctx: DateContext): Normalized<string>
normalizeHours(raw: string): Normalized<number>
normalizeYesNo(raw: string): Normalized<"yes" | "no" | "other">
normalizeEmployed(raw: string): Normalized<"yes" | "no" | "unclear">
matchEmployer(raw: string, partners: readonly { id: number; name: string }[]): Normalized<{ employerId: number | null; text: string }>
kindForClean(clean: CleanType): FieldKind | null   // wage/date/hours/yes_no/employed/employer; others null
legacyDryRun(cells: readonly LegacyCell[], ctx: { today: string; partners: readonly { id: number; name: string }[] }): DryRunRow[]
```
  Rules exactly as data-layer §6 (table order). Confidence: rule exact 1.0; fix-up ≤ 0.8; `needs_review` when confidence < `REVIEW_BELOW` or any reason. Reasons map: out-of-band wage → `wage_out_of_band`; non-hourly basis → `pay_not_hourly`; fix-ups and inferred years → `low_confidence`; nothing matched, future/too-early dates, two jobs, clock ranges → `unparsed`.
  `scripts/legacy-dry-run.ts`: reads the RW block fields of `CHECKIN_BLOCKS` (by resolved id, `assertAllowed` read) via `AirtableClient.select`, runs `legacyDryRun`, prints one line per field: `<fieldKey> parsed N review N unparsed N` and the record ids to fix. Never prints, logs or stores a cell value. Read-only.

- [ ] **Step 1: Write the failing tests** (all inputs synthetic — Review Focus 7)

```ts
it.each([["$29", 2900], ["29", 2900], ["22.50", 2250], ["$24.00", 2400]])("wage %s -> %i cents/hour, confidence 1", (raw, c) => expect(normalizeWage(raw)).toMatchObject({ value: { wageCents: c, payBasis: "hour" }, confidence: 1, needs_review: false }));
it("wage outside $16-$75 is kept but reviewed", () => expect(normalizeWage("12")).toMatchObject({ value: { wageCents: 1200 }, needs_review: true, reasons: ["wage_out_of_band"] }));
it("'150 per day' keeps the amount, never an hourly guess", () => expect(normalizeWage("150 per day")).toMatchObject({ value: { wageCents: null, payBasis: "day", payAmountCents: 15000 }, reasons: ["pay_not_hourly"] }));
it("a range takes the midpoint and goes to review", () => expect(normalizeWage("130-150")).toMatchObject({ value: { payAmountCents: 14000 }, needs_review: true }));
it.each(["depends", "varies", "percentage"])("%s -> gig, review", (raw) => expect(normalizeWage(raw)).toMatchObject({ value: { payBasis: "gig", wageCents: null }, needs_review: true }));
it("'not working' gives an employed=no hint", () => expect(normalizeWage("not working").value).toMatchObject({ wageCents: null, employedHint: "no" }));
it("letter o inside a number is fixed at 0.6", () => expect(normalizeWage("2o")).toMatchObject({ value: { wageCents: 2000 }, confidence: 0.6, needs_review: true }));
it("two jobs -> null, review", () => expect(normalizeWage("18 at one, 22 at the other")).toMatchObject({ value: null, needs_review: true }));
it.each(["", "n/a", "NA", "na/", "unknown", "-"])("null word %j -> null, confidence 1", (raw) => expect(normalizeWage(raw)).toMatchObject({ value: null, confidence: 1, needs_review: false }));
const dctx = { checkinDate: "2026-12-01", today: "2026-12-01" };
it.each(["2026-03-04", "3/4/2026", "03/04/2026", "March 4, 2026", "March 4,2026"])("date %s -> 2026-03-04, day", (raw) => expect(normalizeDate(raw, dctx)).toMatchObject({ value: "2026-03-04", precision: "day", confidence: 1 }));
it("'March 2024' -> first of month, month precision, 0.8", () => expect(normalizeDate("March 2024", dctx)).toMatchObject({ value: "2024-03-01", precision: "month", confidence: 0.8 }));
it("'9/2' takes the latest year on or before the check-in", () => { expect(normalizeDate("9/2", dctx).value).toBe("2026-09-02"); expect(normalizeDate("9/2", { ...dctx, checkinDate: "2026-08-01" }).value).toBe("2025-09-02"); });
it("a date more than 30 days in the future -> null, review", () => expect(normalizeDate("3/1/2027", dctx)).toMatchObject({ value: null, needs_review: true }));
it.each([["40", 40], ["31.5", 31.5], ["10 hrs", 10]])("hours %s -> %d", (raw, h) => expect(normalizeHours(raw).value).toBe(h));
it.each(["90", "9-5", "5 days a week", "varies"])("hours %s -> review, never computed", (raw) => expect(normalizeHours(raw).needs_review).toBe(true));
it.each([["Sí", "yes"], ["y", "yes"], ["no", "no"], ["maybe", "other"]])("yes/no %s -> %s", (raw, v) => expect(normalizeYesNo(raw).value).toBe(v));
it("any non-yes/no Employed option -> unclear, review", () => expect(normalizeEmployed("Choice 7")).toMatchObject({ value: "unclear", needs_review: true }));
it("employer: exact normalized match only, no fuzzy link", () => { const p = [{ id: 1, name: "Sunrise Bakery" }]; expect(matchEmployer("Sunrise Bakery, Inc.", p).value?.employerId).toBe(1); expect(matchEmployer("Sunrise", p).value?.employerId).toBeNull(); });
it("the dry-run counts per field and never echoes a value", () => {
  const cells = [{ recordId: "rec1", fieldKey: "g3m.wage", kind: "wage", raw: "$24" }, { recordId: "rec2", fieldKey: "g3m.wage", kind: "wage", raw: "ZZ free note" }];
  const rows = legacyDryRun(cells, { today: "2026-12-01", partners: [] });
  expect(rows).toEqual([{ fieldKey: "g3m.wage", parsed: 1, review: 0, unparsed: 1, recordIds: ["rec2"] }]);
  expect(JSON.stringify(rows)).not.toMatch(/ZZ|\$24/);
});
it("every RW block field has a normalizer kind", () => { for (const b of Object.values(CHECKIN_BLOCKS)) for (const f of Object.values(b)) if (f.access === "RW") expect(kindForClean(f.clean)).not.toBeNull(); });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/data/normalize.test.ts`
Expected: FAIL — "not implemented".

- [ ] **Step 3: Implement** the rules (pure, no I/O) and the script (after T13 lands).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/data && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/data/normalize.ts scripts/legacy-dry-run.ts package.json tests/data/normalize.test.ts
git commit -m "feat(data): rules normalizer for wages, dates, hours, yes/no, employers + legacy dry-run"
```

---

### Task 16 (stretch): Staff Decision → write back the g3m block (E8-rest, 35m, lane B, after T13+T15)

Cut first if time is short. Demo target: in the sandbox base, staff pick **Approve** on a `Bot· Check-ins` row → the person's `3 month check in` columns fill in.

**Files:**
- Create: `src/sync/writeBack.ts`
- Modify: `src/sync/airtable.ts` (add `pullDecisions`), `src/app.ts` (`runCycle`: push → pull decisions → write back, all under the same budget)
- Test: `tests/sync/writeBack.test.ts`

**Interfaces:**
- Consumes: `AirtableClient`, `ResolvedFields`, `assertAllowed`, `CHECKIN_BLOCKS`, `WRITE_BACK_FIELDS`, `BOT_CHECKINS`, `FieldSpec`, `WriteStrategy`, `SchemaSnapshot` (T13 / `airtableMap.ts`); `listCheckins`, `updateCheckin`, `getPerson`, `openTask`, syncState (T1).
- Produces:
```ts
// airtable.ts
export function pullDecisions(d: { db: DatabaseSync; client: AirtableClient; clock: Clock; monthlyBudget: number; resolved: ResolvedFields }): Promise<{ updated: number; calls: number }>;
// writeBack.ts
export interface CellWrite { fieldId: string; value: unknown; strategy: WriteStrategy }
export function effectiveValues(c: CheckinRow): { employed: "yes" | "no" | null; wageCents: number | null; employerText: string | null; jobTitle: string | null; hoursPerWeek: number | null; ftPt: string | null; jobStartedOn: string | null; checkinDate: string | null }; // Staff: wins; unclear -> null (never auto-picked)
export function formatForCell(spec: FieldSpec, liveType: string, value: unknown): unknown; // by LIVE type: currency -> number, date -> 'YYYY-MM-DD', text -> string, select -> option name; open_select -> code-built string ("$24.00", "06/01/2026", "32")
export function planBlockWrite(c: CheckinRow, current: Record<string, unknown>, block: Record<BlockField, FieldSpec>, resolved: ResolvedFields, schema: SchemaSnapshot, overwrite: boolean): { cells: CellWrite[]; conflict: boolean; error?: string };
export function writeBack(d: { db: DatabaseSync; client: AirtableClient; clock: Clock; monthlyBudget: number; resolved: ResolvedFields; schema: SchemaSnapshot }): Promise<{ done: number; conflict: number; skipped: number; error: number; calls: number }>;
```
  `pullDecisions`: one `select` on `Bot· Check-ins` with `fieldIds` = `staffEmployed`, `staffWage`, `decision` only, rows with a Decision or a Staff value → `checkins.staff_employed`, `staff_wage_cents`, `staff_decision`, `staff_decided_at`; Approve / Approve + overwrite → `writeback_status = 'pending'`; Reject → `'skipped'` (nothing touches their table).
  `writeBack` (data-layer §3): pending rows whose person has an `airtable_id` → `select` their `Apprentice Dashboard` records with `fieldIds` = that milestone's RW block ids only → per cell `planBlockWrite`: empty → write; same value → skip; different → write only if `approve_overwrite`, else the row is `conflict` and **nothing** is written for it. `select_existing` value not among the live options → row `error` (never typecast). Patch 10 records per call: one request with typed + select_existing cells (`typecast: false`); a separate request with only `open_select` cells (`typecast: true`, the one fenced use). `assertAllowed(..., "write")` before each request. Then update the `Bot· Check-ins` row: `Write-back` (done / conflict / error) + `Written back on`. Drop every response body; never log it. Each call counts toward the monthly budget; at the cap stop and open `sync_error`.

- [ ] **Step 1: Write the failing tests** (fake client; fixture schema — Review Focus 8)

```ts
it("Approve fills empty g3m cells and skips equal ones", async () => { /* current: employed empty, wage "$24.00" option; bot: yes, 2400 -> writes employed "Yes" only; Write-back done */ });
it("a different value is a conflict and nothing is written for that row", async () => { /* current employer "Mission Deli", bot "Sunrise Bakery", decision approve -> no update call to Apprentice Dashboard; checkin writeback_status conflict */ });
it("Approve + overwrite replaces a different value", async () => {});
it("Staff: Wage wins over the bot wage", async () => { /* staff_wage_cents 2500 -> "$25.00" written */ });
it("Reject never touches their table", async () => { /* pullDecisions Reject -> skipped; writeBack makes 0 calls to tblZktxDjMcnI8a80 */ });
it("typed and select fields go with typecast false; open_select fields go alone with typecast true", async () => { /* g3m: date + employed in one request (false); wage/hours/employer in another (true), values "$24.00", "32", "Sunrise Bakery" */ });
it("formats by the live type: a converted currency column gets a number and typecast false", () => { /* schema with g3m.wage retyped to currency -> value 24, strategy typed */ });
it("unclear employment is never written", () => { /* effective employed unclear -> no employed cell */ });
it("never writes Notes, gift-card, Benefits / PTO / 401K or any field outside the block", async () => { /* every update's field ids ⊆ resolved RW g3m ids */ });
it("a select_existing value missing from the live options is an error, not a typecast", async () => {});
it("does not log response bodies", async () => { /* spy console.* -> no calls containing a record id */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/sync/writeBack.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** `pullDecisions`, `writeBack.ts`, and the `runCycle` step.

- [ ] **Step 4: Run tests; then sandbox check**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.
Manual (sandbox base from T13, seeded with one apprentice record linked to the demo check-in): pick **Approve** on the `Bot· Check-ins` row, wait one cycle.
Expected: that record's `DATE for 3 month check in`, `Employed at 3 month check in? (yes/no)` and wage cells fill in; `Write-back = done`.

- [ ] **Step 5: Commit**

```bash
git add src/sync/writeBack.ts src/sync/airtable.ts src/app.ts tests/sync/writeBack.test.ts
git commit -m "feat(airtable): staff-approved write-back into the check-in block, fill-empty with conflicts"
```

---

## Demo run (§9) after all tasks

1. `npm run seed -- --reset --demo-phone <judge iPhone> --lang es`
2. `CHANNEL=imessage TASK_SINK=monday AIRTABLE_TOKEN=<sandbox> AIRTABLE_BASE_ID=<sandbox> AIRTABLE_PUSH_INTERVAL_MIN=1 OPENROUTER_API_KEY=… npm start -- --days 2`
3. Judge's phone buzzes (3-month ask in Spanish, naming their employer) → replies "sí, sigo en Sunrise, $24, 32 horas" (LLM + normalizer) → how/menu → clean row in `Bot· Check-ins` with a templated `Summary` → `gift_card` item on the monday board → (T16) staff pick **Approve** → **their own 3-month columns fill in** → `npm run report` shows "employed within 3 months" move → judge replies "3" → `intro_approve` item appears on the monday board.
   Stops there: approval flowing back from monday and the intro itself are the E7/E10 later plans.

## Later plans (out of scope here)

- **E0** — Farming Hope–owned accounts (Photon project, Airtable/monday/OpenRouter tokens), Twilio registration; FH answers to data-layer §11 (plan, record count, `Bot· Check-ins` okay, write-back okay, official wage column, `DATE…` meaning, full-time hours).
- **E1-rest** — erase script (PII + bodies removed, hashed number kept so STOP holds), message-body 12-month purge.
- **E2-rest** — intake-form consent import (wording version per cohort), consent re-confirm on number change.
- **E4** — send jitter, DST-heavy test matrix, resend of `queued` outbound after a crash.
- **E5-rest** — 60-reply EN/ES eval set (≥ 90% correct, 0 wrong auto-accepts) against the real models.
- **E6-rest** — restart catch-up via `@photon-ai/imessage-kit` `getMessages({ since })` + cursor in `sync_state`, failed-send and staff-takeover detection via `onFromMeMessage`.
- **E7-rest** — `pullUpdates` polling (Approve/Reject flows back), `TASK_SINK=airtable` fallback, task person links.
- **E8-rest** — incremental daily pull of `Apprentice Dashboard` (new alumni, number changes, `End Date`, consent signals), `Employment Partnerships` and `Employment Follow-ups` (phone-only join); legacy check-in backfill through the T15 rules (`source = legacy`); `staffDone` lookup from pulled blocks; write-back for all four blocks; month-call simulation (< 300); 80% budget alert; prune `Bot· Check-ins` rows 12 months after write-back if the base nears 1,000 records.
- **E8-later** — Farming Hope converts the dirty selects to currency/date/number (dry-run is the hand-off); option E (separate bot base fed by Airtable Sync).
- **E9** — full HSA export once metric definitions are confirmed (§15 Q5), local dashboard server; cohort summarizer (numbers + templated paragraph; LLM text only after a human-review step).
- **E10** — job leads by language (`leads_ok` respected), pay averages (k ≥ 5, ≥ 2 employers, `wage_stats` consent), full double opt-in intro flow with every close path; Benefits / PTO / 401K questions.
- **E11** — LaunchAgent, heartbeat, nightly `VACUUM INTO` backup + restore drill, daily digest, EN/ES runbook.
- **E12** — one-cohort pilot with go/no-go.
- **E13** — Twilio SMS channel passing the same `Channel` contract tests.
