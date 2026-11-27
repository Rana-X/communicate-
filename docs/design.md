# Design: "Boardy for Farming Hope grads"

Status: approved direction, pre-build. Date: 2026-11-27.

## 1. Problem

Farming Hope (SF) runs a paid 12-week culinary apprenticeship for people who were
incarcerated, unhoused, or in recovery. They place **71% of grads in food jobs within
90 days**, then lose track of them.

- **Retention and wages are not tracked.** They are not published anywhere.
- **Funding depends on it.** The SF HSA contract ($2M+) targets **80% of grads employed
  within 3 months**.
- **The city flagged it.** An SF grant review said their data-tracking plan lacked detail.
- **They say so themselves.** 2026 job posts ask someone to "build systems" for alumni outcomes.
- **Root cause:** facts are captured late, by the wrong person, in the wrong channel. Grads
  change phones. Staff have no time to call 45+ grads every 30/90/180 days.

One-line pitch: *"Farming Hope places 71% of grads. Nobody knows if they stay. We built
the thing that finds out — and gives grads a reason to answer."*

## 2. What we build

A bilingual (EN/ES) **texting agent** for alumni, modeled on Boardy (AI superconnector):

1. **Check-ins** at day 30 / 90 / 180 / 365 after placement: still employed? employer? wage?
   how's it going? need help?
2. **Gives value back** so grads reply:
   - **Peer intros**, double opt-in, staff-approved.
   - **Job leads** from the ~12 employer partners.
   - **Pay averages**, aggregate only (group size k ≥ 5), never one person's wage.
   - **"Lost my job"** → instant staff alert.
3. **Employer pulse** (monthly): "Still have Maria, José?" (stubbed in v1).
4. **Staff view** inside their own Airtable: open tasks, at-risk list, retention by cohort,
   funder CSV export.

## 3. Goals / non-goals / anti-goals

**Goals**
- Retention at 90/180 days and wage after placement, captured without staff phone calls.
- Staff never leave Airtable.
- Survives after the volunteers leave (runbook, staff owner, fails loudly).

**Non-goals (v1)**
- Donors (they live in Salesforce).
- Food hub logistics, volunteers.
- Code Tenderloin (same core later; one slide).
- An app or portal for grads.

**Anti-goals (a failure even if it "works")**
- Storing parole/legal status, or asking about record, housing, or past.
- Any intro without staff approval and both sides saying yes.
- The LLM writing free-form messages to grads, or writing guesses into Airtable.
- Real client data in the demo.

## 4. Key decisions

| Decision | Choice | Why |
|---|---|---|
| Source of truth | **SQLite on the Mac**; Airtable gets a mirror | Every text needs a transaction; Airtable free = 1,000 API calls/month. Staff edits can't break our schema. Raw texts stay private. |
| Airtable sync | Bot-owned tables named `Bot·…` in their base. First load from CSV export. Batched push 4×/day; urgent tasks pushed immediately; daily pull of staff-edited fields. ~600 calls/month. | If the bot dies, reporting still works. |
| Messaging | **spectrum-ts** + `@spectrum-ts/imessage-local` on a Mac | Photon's `imessage-kit` was archived 2026-11-03. iMessage avoids the 5+ day A2P 10DLC wait. |
| SMS fallback | Twilio, stubbed in v1 | spectrum-ts has no SMS provider. Start 10DLC registration at the event. |
| LLM | OpenRouter free models via AI SDK `generateObject` + zod | Main: `nvidia/nemotron-3.5-super-vl:free` (strict JSON). Backups: `google/gemma-4-31b-it:free`, `nvidia/nemotron-3-ultra-550b-a55b:free` (tool calls). |
| LLM role | **Reads replies only.** Every outbound message is a template. | Safety, predictability, bilingual QA. |
| Conversation logic | Pure transition function + `state` enum in SQLite | No XState/LangGraph needed. Testable. |
| Intro matching | Simple rules in v1 (role, wage gap, language) | Embeddings later. |

## 5. Data model (SQLite)

Sync legend: **P** = pushed to Airtable, **L** = pulled from Airtable, **2W** = both, **local** = never synced.

| Table | Key fields | Sync |
|---|---|---|
| `people` | id, airtable_id, first_name, lang (en/es), cohort_id, case_mgr_org, status (active/paused/opted_out) | L new alumni, P status |
| `contact_channels` | person_id, kind (imessage/sms), e164, is_primary | local |
| `consent_events` | person_id, type (texts/intro/wage_stats), granted, source, message_id, at — **append-only** | local; P current flag only |
| `cohorts` | id, name, graduated_on | L |
| `employers` | id, name, pulse_contact_e164 | L |
| `job_leads` | employer_id, role, wage_cents, lang, active | L |
| `placements` | person_id, employer_id, role, started_on, ended_on, end_reason, wage_cents, wage_source | 2W |
| `checkins` | person_id, placement_id, milestone (d30/d90/d180/d365/pulse), due_at, status, employed, wage_cents, needs_help, confidence | P (read-only in Airtable) |
| `conversations` | person_id, state, ctx_json, expires_at — one active per person | local |
| `messages` | conversation_id, direction, body, llm_json, provider_id UNIQUE, at — deleted after 12 months | local |
| `intros` | requester_id, target_id, reason, state, staff_approved | P (+ staff_approved pulled) |
| `tasks` | person_id, type (lost_job/needs_help/review/intro_approve), priority, status | 2W |
| `outbox`, `sync_state` | Airtable sync queue and cursors | local |

**Never stored:** parole or legal status.

**Assumptions about their Airtable** (validate on site): one alumni table with name, phone,
cohort; maybe language and first employer. Placement dates and wages are spotty. Free or
nonprofit plan. All field mapping lives in `src/config/airtableMap.ts`.

## 6. Conversation flow

```
IDLE ──(milestone due, 9am–8pm PT, consent ok)──▶ ASK_EMPLOYED
ASK_EMPLOYED ── yes ──▶ ASK_WAGE ──▶ ASK_HOW ──▶ OFFER
             ── no  ──▶ urgent task + job leads ──▶ OFFER
             ── confidence < 0.7 ──▶ REVIEW (staff)
OFFER: 1 pay average · 2 job leads · 3 meet an alum
  3 ──▶ INTRO_MATCHING ──▶ (staff approve) ──▶ TARGET_ASKED
        ──(target yes)──▶ REQUESTER_CONFIRM ──▶ CONNECTED (group text) ──▶ CLOSED
        any no / expiry ──▶ CLOSED ("no match right now"; never reveal a decline)
ANY STATE: STOP / ALTO / BAJA ──▶ OPTED_OUT ;  HELP / AYUDA ──▶ info
```

Timeouts: no reply 48h → nudge 1; +4 days → nudge 2 ("1 sí / 2 no"); +7 days → `no_response`
(+ task if d90). Mid-flow silence 72h → CLOSED, partial answers kept. Intro consent expires
after 7 days.

### LLM extraction schema

```json
{
  "employed": "yes | no | unclear",
  "employer": "Tartine",
  "wage_per_hour": 24,
  "language": "es",
  "needs_help": false,
  "intent": "answer | stop | help | wants_raise | wants_intro | other",
  "confidence": 0.9
}
```

Rules: zod-validate every response; bad JSON → retry once → `review` task. `unclear` or
confidence < 0.7 → human. The LLM sees **only the reply text** (names/phones redacted).
A regex fast-path handles STOP/ALTO/BAJA/HELP/AYUDA and "1/2/3" before any LLM call.

## 7. Borrowed from Boardy (and not)

**Copy:** one double opt-in intro at a time · grad approves what's said about them ·
"no match right now" beats a weak intro · casual short texts in their language ·
fast first reply · STOP works on any message.

**Don't copy:** long retention / marketing opt-in by default · scraping LinkedIn or public
data · probing emotional questions about record, housing, or past.

## 8. Module layout

```
src/
  config/      env.ts, airtableMap.ts
  db/          schema.sql, db.ts, repos/
  channels/    channel.ts (interface), console.ts, imessage.ts, sms.stub.ts
  nlu/         schemas.ts, redact.ts, fastpath.ts, llm.ts
  i18n/        en.ts, es.ts
  fsm/         states.ts, transition.ts (pure), effects.ts
  scheduler/   tick.ts, milestones.ts, quietHours.ts
  features/    intros.ts, leads.ts, payStats.ts (k>=5), employerPulse.ts
  compliance/  consent.ts
  sync/        airtable.ts (5 req/s + monthly budget), outbox.ts, pull.ts, csvImport.ts
  dashboard/   metrics.ts, server.ts, export.ts
  index.ts
scripts/       seed.ts (20 fake alumni)
```

## 9. 4-hour build order

| Time | Build | Real or stub |
|---|---|---|
| 0:00 | Schema + 20 fake alumni | real |
| 0:30 | FSM + console channel + templates + tests | real |
| 1:30 | Real iMessage + STOP + consent check before every send | real |
| 2:15 | LLM extraction + review queue | real |
| 2:45 | Outbox push to a sandbox Airtable base | real |
| 3:15 | Dashboard + funder CSV | real |
| 3:45 | `tick --now` time-travel demo | real |

Stubbed: SMS, employer-pulse reply parsing, placement pull (CSV import instead), intro
matching (simple rule).

**Demo:** fast-forward to day 90 → judge's phone buzzes → they reply in Spanish → row lands
in Airtable → retention % moves → they pick "meet an alum" → staff approves → intro made.

## 10. Riskiest assumptions — ask the Farming Hope staffer

1. **Their Airtable + plan.** Screen-share the base, export a CSV, confirm the plan.
2. **Reachability.** How do you reach alumni today? iPhone, Android, or WhatsApp? What share reply?
3. **Consent.** Does intake paperwork cover follow-up texts? Role-play the Spanish copy.
4. **Intro safety.** Do parole terms limit grads contacting each other? Who owns alerts, how fast?
5. **Metric definitions.** "Employed within 3 months" from graduation or placement? Does
   part-time count? Get the last HSA report and match its columns.

## 11. Survival rules

- Runs under **Farming Hope's** accounts (Airtable token, Apple ID / number), not a volunteer's.
- **One named staff owner** + a one-page EN/ES runbook before we leave.
- **Fails loudly:** an email/task when a run or sync breaks.
- Read-only on their existing tables; we only write `Bot·` tables.

## 12. Later

Hosted Photon (SMS/WhatsApp fallback) · Twilio after 10DLC · employer pulse parsing ·
embeddings for matching · gift-card-per-reply incentive · QR consent at graduation ·
Code Tenderloin config (same core, Google Sheets backend).
