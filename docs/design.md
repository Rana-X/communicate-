# Design: "Boardy for Farming Hope grads"

Status: approved direction, pre-build. Written 2026-11-27. **Hardened after independent
verification 2026-11-27** (see §17 for what was checked and what changed).

## 1. Problem

Farming Hope (SF) runs a paid 12-week culinary apprenticeship for people who were
incarcerated, unhoused, or in recovery. They place **71% of grads in food jobs within
90 days**, then lose track of them.

- **Retention and wages are not tracked.** They are not published anywhere.
- **Funding depends on it.** The SF HSA contract ($2M+) targets **80% of grads employed
  within 3 months**.
- **The city flagged it.** An SF grant review said their data-tracking plan lacked detail.
- **They say so themselves.** 2025 job posts (Apprentice Program & HR Director, Workforce
  Empowerment Manager) ask someone to build systems to track alumni outcomes.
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
3. **Employer pulse** (monthly): "Still have Maria, José?" (stubbed in v1; needs the grad's
   `employer_contact` consent before it is ever switched on).
4. **Staff view** in the tools they already use: **data in Airtable** (retention by cohort,
   at-risk list, funder CSV), **tasks and alerts in monday.com** (§4a).

## 3. Goals / non-goals / anti-goals

**Goals**
- Retention at 90/180 days and wage after placement, captured without staff phone calls.
- Staff never leave the tools they already open every day (Airtable + monday.com).
- Survives after the volunteers leave (runbook, staff owner, fails loudly).

**Non-goals (v1)**
- Donors (they live in Salesforce).
- Food hub logistics, volunteers.
- Code Tenderloin (same core later; one slide).
- An app or portal for grads.

**Anti-goals (a failure even if it "works")**
- Storing parole/legal status, or asking about record, housing, or past.
- Storing it **by proxy**: a case-manager org name (reentry, recovery, shelter) reveals the
  same thing. `case_mgr_org` stays local, optional, and never leaves the Mac.
- Any intro without staff approval and both sides saying yes.
- The LLM writing free-form messages to grads, or writing guesses into Airtable.
- Texting anyone who has not said yes to texts.
- Real client data in the demo, or in any free LLM endpoint.

## 4. Key decisions

| Decision | Choice | Why |
|---|---|---|
| Source of truth | **SQLite on the Mac**; Airtable gets a mirror | Every text needs a transaction; Airtable Free = 1,000 API calls/month. Staff edits can't break our schema. Raw texts stay private. |
| Airtable sync | Bot-owned tables named `Bot·…`. First load from CSV export. Push 2×/day; incremental pull 1×/day. **Wide** `Bot· Retention` (one row per placement). Budget ≤ 600 calls/month, hard stop at 900. | If the bot dies, reporting still works. Free plan also caps a base at **1,000 records**, so no row-per-check-in table. |
| Staff tasks + alerts | **monday.com board**, behind a `TaskSink` interface (§4a). Airtable `Bot· Tasks` is the fallback. | Staff notifications, mobile app, 200+ calls/day vs Airtable's 1,000/month. |
| Messaging (demo + pilot) | **spectrum-ts** + `@spectrum-ts/imessage-local` on a Mac | No 10DLC wait. **Caveat:** this provider wraps `@photon-ai/imessage-kit` v3, whose repo is archived. It works, but nobody will fix it when macOS changes. |
| Messaging (production) | **Twilio SMS** (10DLC or verified toll-free), behind the same `Channel` interface | iMessage only reaches iPhones. Many alumni will be on Android. Start registration on day 0; it takes days to weeks. |
| LLM | OpenRouter via AI SDK 7: **`generateText` + `Output.object`** + zod | `generateObject` is deprecated. Main: `nvidia/nemotron-3.5-super-vl:free` (strict structured outputs). Backups have JSON mode / tools only, so zod + one retry is the real guard. |
| LLM privacy | Free endpoints for **fake data only**. Real alumni: block "may train" providers in OpenRouter settings, or a paid model (< $1/month at this volume). | Free endpoints may log or train on prompts. |
| LLM role | **Reads replies only.** Every outbound message is a template. | Safety, predictability, bilingual QA. |
| Conversation logic | Pure transition function + `state` enum in SQLite | No XState/LangGraph needed. Testable. |
| Intro matching | Simple rules in v1 (role, wage gap, language) | Embeddings later. |
| Runtime | Node 24 LTS on the production Mac (`engines >= 22.13`), TypeScript 6, vitest 4, run with `tsx` | `node:sqlite` needs a flag before 22.13. `imessage-local` peer-depends on TS 5/6, so do not move to TS 7 yet. |

### 4a. Where staff tasks live: monday.com

**New fact:** Farming Hope uses monday.com as well as Airtable (programs) and Salesforce
(donors). We don't know what for. Public job posts and their site say nothing about it.
Likely: staff to-dos, catering/event ops, kitchen and delivery scheduling, hiring.

**Decision: tasks and alerts go to one monday.com board. Data stays in Airtable. Not both.**

| | monday.com board | Airtable `Bot· Tasks` |
|---|---|---|
| API budget | Free 200 calls/**day**; Basic/Standard 1,000; Pro 10,000 (the nonprofit offer is a Pro plan with 10 free seats) | Free 1,000 calls/**month**, shared with all data sync |
| Tell a human now | `create_notification` → bell + email; mobile app | Nothing built in; Airtable automations (100 runs/month on Free) |
| Staff close the task | Status column, native | Edit a cell |
| Approve an intro | "Decision" status column: Approve / Reject | Checkbox |
| Who did it | Activity log, per user | Revision history |
| Risk | Unknown who at FH opens monday daily | Alerts sit unseen in a grid |

Why not both: two inboxes means neither is trusted. One place staff act; one place data lives.

How it works:
- Local `tasks` row is the truth. `TaskSink.push()` creates a monday item; `notify()` pings
  the on-call staff; `pullUpdates()` polls status every 15 min, 8am–7pm PT.
- **Polling, not webhooks.** monday webhooks need a public URL that answers a challenge.
  The Mac has none.
- Budget: ~45 polls + 2 calls per task ≈ 60 calls/day. Hard stop at 150.
- **Privacy on the board:** first name + cohort + task type + link to the Airtable record.
  No phone, no message text, no wage, no case-manager org. Make the board **private** to
  program staff.
- Token: personal API token of a **staff-owned** monday account (it acts as that user).
- Swap with one env var: `TASK_SINK=console | monday | airtable`. Code: `src/sync/taskSink.ts`
  (interface), `src/sync/monday.ts`, `src/sync/airtable.ts`.

**Flip rule (decide on site, once):** if the program staff who would call a grad do not open
monday.com at least daily, set `TASK_SINK=airtable` and add `HEARTBEAT_URL` + email for
urgent alerts. Nothing else changes.

## 5. Data model (SQLite)

Sync legend: **P** = pushed to Airtable, **L** = pulled from Airtable, **T** = task sink,
**local** = never leaves the Mac.

| Table | Key fields | Sync |
|---|---|---|
| `people` | id, airtable_id, first_name, lang, **tz**, cohort_id, status (active/paused/opted_out/**unreachable/erased**), case_mgr_org (local, optional) | L new alumni; P status |
| `contact_channels` | person_id, kind, e164, is_primary, **active**, fail_count — old numbers are deactivated, never overwritten | local |
| `consent_events` | person_id, type (texts/intro/wage_stats/**employer_contact**), granted, source, **wording**, message_id, at — **append-only** | local; P current flag only |
| `cohorts` | id, name, graduated_on | L |
| `employers` | id, name, pulse_contact_e164 | L |
| `job_leads` | employer_id, role, wage_cents, lang, active, **expires_on** | L |
| `placements` | person_id, employer_id, **employer_text**, role, started_on, ended_on, end_reason, wage_cents, wage_source, **source** — **one open placement per person** | L from their table; P bot-found job changes to `Bot· Placements` |
| `checkins` | person_id, placement_id, milestone (d30/d90/d180/d365, **g30/g60/g90**, pulse), **due_on**, status, **skip_reason**, employed, **same_employer**, wage_cents, needs_help, confidence, **staff_employed, staff_wage_cents** | P as columns of `Bot· Retention`; L the two `Staff:` columns |
| `conversations` | person_id, **kind**, **checkin_id / intro_id**, state, ctx_json, **nudges_sent, last_out_at**, expires_at, **close_reason** — one active per person | local |
| `messages` | conversation_id, direction, body, **template_id**, llm_json, provider_id UNIQUE (inbound), **dedupe_key UNIQUE (outbound)**, status — body purged after 12 months | local |
| `intros` | requester_id, target_id, reason, state, staff_approved, **close_reason** (internal) | P counts only; approval via task |
| `tasks` | person_id, **checkin_id, intro_id**, type (lost_job/needs_help/review/intro_approve/**wrong_number**/sync_error/**system**), priority, status, **resolution, sink, external_id** | **T** |
| `outbox`, `sync_state` | queue (`target` = airtable or task_sink), cursors, API call counters | local |

**Never stored:** parole or legal status. **Never synced:** phone numbers, raw texts, case-manager org.

Rules that the schema now enforces:
- One active conversation per person. One open placement per person. One open intro per
  requester. A target is asked about one intro at a time. One open task per person per type.
- A number belongs to one active person. Outbound messages carry a `dedupe_key`
  (`checkin:42:nudge1`) written **before** sending, so a crash never double-texts.
- `db.ts` refuses to open a database with a different `SCHEMA_VERSION`.

**Time.** Timestamps are UTC. Milestone dates are local calendar dates. The send window is
checked in the person's `tz` (default `America/Los_Angeles`).

**Who wins when staff and bot disagree.** No last-write-wins anywhere.
- Identity fields (name, phone, cohort, language): Airtable wins. Bot only reads.
- Check-in facts: the bot writes its columns; staff correct in `Staff: Employed` /
  `Staff: Wage`. Reports use the staff value when present.
- Placements: their table wins. A job change the bot learns by text becomes a new local
  placement (`source = checkin`) shown in `Bot· Placements` for staff to confirm.

**Metric definitions** live in one place (`dashboard/metrics.ts`) and must match the HSA
report (§15 Q5). Two anchors exist and are both stored: days since **placement start**
(retention, d30–d365) and days since **cohort graduation** (placed within 90 days, g30–g90).
"Employed" (any job) and "retained" (`same_employer = 1`) are different numbers.

**Assumptions about their Airtable** (validate on site): one alumni table with name, phone,
cohort; maybe language and first employer. Placement dates and wages are spotty. Free or
nonprofit plan (nonprofit = 50% off Team, not free). If Free and their base is past ~500
records, put the `Bot·` tables in a second base. All field mapping lives in
`src/config/airtableMap.ts`.

**Airtable call budget (Free plan, 1,000/month per workspace):**

| Job | Calls | Per month |
|---|---|---|
| Pull, 1×/day, 5 tables, only rows modified since last pull | ~5/day | ~150 |
| Push, 2×/day, 3 tables, 10 records per call | ≤ 6/day, often 0 | ≤ 180 |
| One-time backfill (~350 placements) | ~35 | — |
| **Total** | | **~330, ceiling 600** |

Every page and every batch counts. The counter lives in `sync_state`. At 900 the sync stops
and opens a `sync_error` task. Going over 1,000 on Free blocks the API until the month resets.

## 6. Conversation flow

```
(no consent on file) ──▶ ASK_CONSENT ── YES/SÍ ──▶ consent row; check-ins may start
                                      ── no / silence ──▶ CLOSED; never texted again
IDLE ──(check-in due, in send window, consent ok, not stale, no open conversation)──▶ ASK_EMPLOYED
ASK_EMPLOYED ── yes ──▶ ASK_WAGE ──▶ ASK_HOW ──▶ OFFER
             ── no  ──▶ urgent task + job leads ──▶ OFFER
             ── confidence < 0.7 / unclear ──▶ thank-you text, CLOSED(review) + review task
OFFER: 1 pay average · 2 job leads · 3 meet an alum
  3 ──▶ intro row created, conversation CLOSED  (intro state lives in `intros`)
intro: matching ──▶ awaiting_staff ──(approve)──▶ target_asked ──(target yes)──▶
       requester_confirm ──(yes)──▶ connected (group text) ──▶ closed
       any no / expiry / opt-out ──▶ closed; requester hears "no match right now"
ANY STATE: STOP / ALTO / BAJA ──▶ OPTED_OUT ;  START ──▶ active ;  HELP / AYUDA ──▶ info
```

**Timeouts** (`src/fsm/states.ts` `TIMEOUTS`, hours, the first three are cumulative — verified
equal to this text): no reply 48h → nudge 1; +4 days (144h) → nudge 2 ("1 sí / 2 no");
+7 days (312h) → `no_response` (+ task if d90). Mid-flow silence 72h → CLOSED, partial answers
kept. Intro consent expires after 7 days. Staff approval expires after 7 days. A nudge that
falls in quiet hours goes at the next window start.

### 6a. Edge cases (each needs a test)

| Case | Rule |
|---|---|
| Two milestones due at once | One conversation per person. Send the **latest** due milestone; mark older ones `skipped (superseded)`. |
| First import / backfill | Never fire a backlog. Milestones past `STALE_AFTER_DAYS` → `skipped (stale)`. |
| Check-in due while an intro ask is open | Check-in waits (stays `due`) until the conversation closes or goes stale. |
| New job reported | Close old placement (`changed_job`), open new one, skip the old one's pending check-ins. Counts as employed, not retained. |
| Grad never placed | `g30/g60/g90` check-ins from graduation: "found work yet?" → new placement or `needs_help` task. |
| Grad texts first ("perdí mi trabajo") | Open an `inbound` conversation, run NLU, act (task) or send the menu. Never ignore. |
| Unknown number texts | No reply. Low-priority `system` task. |
| Wrong number / "who is this?" | Stop. Channel deactivated, person `unreachable`, `wrong_number` task. |
| Number changed in Airtable | Old channel deactivated, new one added. Consent stays with the **person**; re-confirm with one text. |
| STOP mid-flow | Opt out now, one confirmation text, close everything open, keep partial answers. |
| "No more texts please" (no keyword) | LLM intent `stop` ≥ 0.7 → opt out. Lower → pause sends + review task. |
| "me dieron de baja" | Means "I was let go". Keywords match the **whole message only**. |
| STOP during an intro | Intro closed (`opt_out`). The other side hears "no match right now" after a random delay. |
| Intro target opted out / no `intro` consent | Never matched. Eligibility re-checked at match, at approval, before the ask, before connect. |
| Target declines or stays silent | Requester told "no match right now" at a random delay, so timing does not reveal the "no". |
| Staff never approve | Expires at 7 days → "no match right now". |
| After `connected` | Bot leaves. It cannot dissolve a group text; the consent copy says numbers will be shared. |
| Three bubbles in a row ("sí" / "en Tartine" / "$24") | Wait 25 s after the last inbound, merge, then parse. |
| Photo, voice memo, tapback, emoji-only | Template: "can you type it, or call us at …?" Second time → review task. |
| Wage looks off (< $16 or > $75/h, or "1900 every two weeks") | Never auto-accept. Review task. |
| Crisis words (hurt myself, evicted tonight, unsafe) | Static template with staff phone + 988, urgent `needs_help` task. The bot is not monitored 24/7; the text says so. |
| Staff type in the same thread by hand | Bot closes the conversation (`staff_takeover`) and stays quiet. |
| Send fails / "Not Delivered" | `fail_count`+1. Two in a row → channel inactive, `unreachable`, task. |
| Restart or crash | Resume from the saved chat.db cursor. `dedupe_key` blocks double sends. |
| LLM down or daily cap hit | Reply saved, thank-you template sent, review task. Never a guess. |
| Erase request | Staff task → erase script: PII and message bodies removed, a hashed number kept so STOP is still honored. |

**Send discipline:** 9am–8pm in the person's timezone, at most `MAX_SENDS_PER_HOUR` (20) new
conversations, jittered. Best hour for kitchen workers is an open question (§15 Q9).

### LLM extraction schema

```json
{
  "employed": "yes | no | unclear",
  "employer": "Tartine",
  "wage_per_hour": 24,
  "language": "es",
  "needs_help": false,
  "intent": "answer | stop | help | wants_raise | wants_intro | wrong_number | other",
  "confidence": 0.9
}
```

Rules:
- `generateText({ model, output: Output.object({ schema }) })`, read `result.output`.
  Bad or missing object → retry once → next model → `review` task.
- `unclear` or confidence < 0.7 → human.
- The prompt holds **only the reply text**, minus phone/email/URL/address patterns. Names
  inside the reply cannot be reliably removed; the guarantee is that we never add identity.
- A whole-message regex fast-path handles STOP/START/HELP words and state-aware "1/2/3"
  before any LLM call.
- Daily cap `LLM_DAILY_CALL_BUDGET` (free tier = 50 requests/day without credits).

## 7. Borrowed from Boardy (and not)

**Copy:** one double opt-in intro at a time · grad approves what's said about them ·
"no match right now" beats a weak intro · casual short texts in their language ·
fast first reply · STOP works on any message.

**Don't copy:** long retention / marketing opt-in by default · scraping LinkedIn or public
data · probing emotional questions about record, housing, or past.

**Pay averages:** k ≥ 5 distinct people **and** ≥ 2 employers, rounded to the dollar, only from
people with `wage_stats` consent, recomputed monthly at most.

## 8. Module layout

```
src/
  config/      env.ts, airtableMap.ts
  db/          schema.sql, db.ts (SCHEMA_VERSION guard), repos/
  channels/    channel.ts (interface), console.ts, imessage.ts, sms.stub.ts
  nlu/         schemas.ts, redact.ts, fastpath.ts, llm.ts
  i18n/        en.ts, es.ts
  fsm/         states.ts, transition.ts (pure), effects.ts
  scheduler/   tick.ts, milestones.ts, quietHours.ts
  features/    intros.ts, leads.ts, payStats.ts (k>=5), employerPulse.ts
  compliance/  consent.ts
  sync/        taskSink.ts (interface), monday.ts (tasks), airtable.ts (data + fallback tasks),
               outbox.ts, pull.ts, csvImport.ts
  dashboard/   metrics.ts, server.ts, export.ts
  index.ts
scripts/       seed.ts (20 fake alumni)
```

## 9. 4-hour build order

| Time | Build | Real or stub |
|---|---|---|
| 0:00 | Schema + 20 fake alumni. **Someone starts Twilio 10DLC registration.** | real |
| 0:30 | FSM + console channel + templates + tests | real |
| 1:30 | Real iMessage + STOP + consent check before every send | real |
| 2:15 | LLM extraction + review queue | real |
| 2:45 | Outbox push to a sandbox Airtable base + tasks to a sandbox monday board | real |
| 3:15 | Dashboard + funder CSV | real |
| 3:45 | `tick --now` time-travel demo | real |

Stubbed: SMS, employer-pulse reply parsing, placement pull (CSV import instead), intro
matching (simple rule), g30–g90 check-ins.

**Demo:** fast-forward to day 90 → judge's phone buzzes → they reply in Spanish → row lands
in Airtable → retention % moves → they pick "meet an alum" → staff approves in monday.com →
intro made.

## 10. Riskiest assumptions

Now a full prioritized list in **§15**. The five that can sink the project: reachability on
Android, consent for the existing ~300, who owns alerts, their Airtable plan, metric definitions.

## 11. Survival rules

- Runs under **Farming Hope's** accounts (Airtable token, monday token, Apple ID / number,
  OpenRouter, Twilio), not a volunteer's.
- **One named staff owner** + a one-page EN/ES runbook before we leave.
- **Fails loudly:** a monday notification when a run or sync breaks, and an **outside**
  heartbeat (`HEARTBEAT_URL`) because a dead Mac cannot report its own death.
- Read-only on their existing tables; we only write `Bot·` tables and one monday board.
- Details in §14.

## 12. Later

Twilio after 10DLC (first, not last) · hosted Photon/Spectrum Cloud (paid, hosted iMessage) ·
employer pulse parsing · embeddings for matching · gift-card-per-reply incentive · QR consent
at graduation · WhatsApp · Code Tenderloin config (same core, Google Sheets backend).

## 13. Compliance (practical, not legal advice)

| Topic | What it means here |
|---|---|
| **TCPA** | Texts count as calls. Informational texts to a mobile need **prior express consent**; it does not have to be written for non-marketing texts, but get it in writing anyway. Being a nonprofit does not remove the consent rule for mobiles. Never add fundraising or marketing to these threads. |
| **Opt-out** | Any reasonable way of saying stop counts, not just the keyword. Honor at once (the rule allows up to 10 business days). One confirmation text is allowed. |
| **Wrong / reassigned numbers** | Consent belongs to the person, not the number. Stop on any "wrong number" signal. |
| **iMessage vs SMS** | 10DLC and carrier rules apply to SMS only. iMessage has no registration, but Apple can disable an Apple ID that people report as spam, with no appeal. Whether TCPA covers iMessage is untested: act as if it does. |
| **CCPA / CPRA** | Covers for-profit businesses. Farming Hope as a nonprofit is most likely outside it. California's breach-notification and reasonable-security laws still apply. |
| **City contract** | The HSA contract probably has its own confidentiality and data-retention terms. Ask (§15 Q7). |
| **Sensitive population** | Being a Farming Hope alum already implies a history. So: first name only, no status fields, no case-manager org off the Mac, neutral lock-screen text, private monday board, FileVault on. |
| **Employer pulse** | Asking an employer about a named grad needs that grad's `employer_contact` consent. |
| **LLM** | No real alumni text to an endpoint that may train on it. |
| **Retention** | Message bodies: 12 months, then purged. Structured outcomes: as long as the funder contract requires. Opt-out is not erasure; erasure is a separate staff-run script. |

**Consent copy at intake** (EN + ES, one page, separate checkboxes, a signed copy kept):
1. Who texts and from what number. That replies are read by software and by staff.
2. What: job check-ins at about 1, 3, 6 and 12 months. A few texts each time.
3. Why, and who sees it: staff see answers; funders see totals only.
4. It is optional. Saying no changes nothing about services.
5. Reply STOP / ALTO any time. Message and data rates may apply.
6. ☐ Okay to introduce me to another grad (my number is shared only if I say yes each time).
7. ☐ Okay to count my wage in group averages (never shown alone).
8. ☐ Okay to ask my employer if I still work there.

**The existing ~300 alumni** did not sign this. First text to each is a consent ask from a
named staff member (`ASK_CONSENT`). No YES, no check-ins. One nudge, then stop for good.

## 14. Survival and operations

**Recommendation: keep SQLite on the Mac.** While the channel is local iMessage, the Mac has
to be on anyway; a hosted database adds a second thing to break and moves sensitive texts to a
third party. Revisit only when Twilio replaces iMessage — then the whole app moves to one small
host, still with SQLite.

| Area | Rule |
|---|---|
| Hardware | A Farming Hope–owned **Mac mini** on wired power, not a laptop. Never sleeps. Restarts after power loss. |
| Apple ID | A dedicated Farming Hope Apple ID with a **phone number** (cheap iPhone + prepaid line). An email-only sender looks like spam. With Text Message Forwarding on, that iPhone also lets the Mac send green-bubble SMS to Android — pilot only, not a plan. |
| macOS | Dedicated user account. Full Disk Access + Automation (Messages) for the terminal/Node. Major OS updates off: they reset permissions and can break the archived iMessage kit. |
| Process | `launchd` **LaunchAgent** (needs the logged-in session), KeepAlive, logs to a file. |
| Node | Pin Node 24 LTS. `better-sqlite3` (used by the iMessage kit) is native: rebuild after any Node change. |
| Disk | **FileVault on.** Trade-off: after a power cut someone must log in. The heartbeat alert tells them to. |
| Backups | Nightly `VACUUM INTO` a dated file (never copy a live WAL database), encrypted, to a restricted Farming Hope cloud folder. Keep 30. Restore test each quarter. |
| Secrets | `.env`, mode 600, on the Mac only. All tokens belong to staff accounts. Rotate every token the day volunteers leave. |
| Monitoring | Heartbeat ping each tick. Daily monday digest: sent / answered / failed / open tasks / API calls used. Alert when Airtable calls pass 80% of budget. |
| Handoff | One-page EN/ES runbook: is it alive, restart it, pause all sends, add a grad, change a number, handle STOP by hand, restore a backup, who to call. |
| Kill switch | `people.status = paused` for one person; `CHANNEL=console` stops every send. |

## 15. Open questions for Farming Hope (priority order)

| # | Question | Why it matters | Blocks |
|---|---|---|---|
| 1 | **iPhone or Android?** How do you reach alumni today, and what share reply? | iMessage reaches iPhones only. Decides whether Twilio is day-1 work. | Channel |
| 2 | **Does intake paperwork cover follow-up texts?** Can we add the §13 copy for new cohorts? Okay to send a one-time consent ask to past alumni? | No consent, no texts. | Any real send |
| 3 | **Who gets a "lost my job" alert, and how fast do they act?** Evenings, weekends? | Sets task owner and what the bot may promise. | Tasks, templates |
| 4 | **What is monday.com used for, who opens it daily, which plan?** | Confirms or flips the §4a decision. | Task sink |
| 5 | **Metric definitions.** "Employed within 3 months" from graduation or from placement? Part-time? Any job or same employer? Can we see the last HSA report? | Wrong definition = wrong number to the city. | Dashboard, export |
| 6 | **Airtable: which plan, how many records, who can create a token?** Screen-share the base, export a CSV. | Free = 1,000 calls and 1,000 records. | Sync |
| 7 | **Does the HSA contract (or any funder) set data-privacy or record-retention terms?** | Sets retention and where data may live. | Compliance |
| 8 | **Intro safety.** Do supervision terms stop some grads contacting each other? Any pairs staff would never introduce? | An intro could harm someone. | Intros |
| 9 | **Best time of day to text kitchen workers?** | Reply rate. | Scheduler |
| 10 | **Who is the named owner, and where will the Mac live?** | Survival. | Handoff |
| 11 | **Whose name signs the texts?** A real staff first name grads know? | Trust and reply rate. | Templates |
| 12 | **What do you do today when a grad has no job?** | The "no" branch must hand off to something real. | Flow |
| 13 | **Is case-manager org needed by the bot at all?** | If not, we never import it. | Import |
| 14 | **Track second jobs?** Many cooks hold two. v1 tracks one open placement. | Data model. | Later |
| 15 | **Okay to ask employers about named grads?** | Employer pulse. | Later |

## 16. Development plan inputs

Ordered. Each epic lists what "done" means. Size: S ≤ 1 day, M 2–4 days, L 1–2 weeks (one dev).

| # | Epic | Size | Needs | Done when |
|---|---|---|---|---|
| E0 | **Decisions + accounts** | S | Q1–Q6 | Answers written in this doc. Farming Hope–owned Apple ID, Airtable token, monday token, OpenRouter. Twilio registration submitted. |
| E1 | **Data core** | M | — | Repos for every table. Seed makes 20 fake alumni. Tests prove each schema rule in §5. Erase script works. |
| E2 | **Consent gate** | S | E1 | One function, `canSend(person, purpose)`, called before every send. Tests: no row = no send; STOP wins; START restores. Intake-CSV import writes consent rows with wording version. |
| E3 | **FSM + templates (console)** | L | E1, E2 | Pure `transition()`. EN + ES templates reviewed by a native speaker. Every row of §6a has a passing test. Timeouts driven by a fake clock. |
| E4 | **Scheduler** | M | E3 | Milestones generated from placements and graduations. Send window per timezone incl. DST test. Stale and superseded rules. Rate cap. `tick --now` time travel. |
| E5 | **NLU** | M | E3 | Fast-path with whole-message matching. `generateText` + `Output.object`. A 60-reply EN/ES test set (incl. "me dieron de baja", wages in odd formats) ≥ 90% correct, 0 wrong auto-accepts. Daily cap and fallback chain. |
| E6 | **iMessage channel** | M | E3 | Send and receive on the real Mac. Cursor survives restart. Group chats ignored. Debounce. Failed send detected. Staff takeover detected. |
| E7 | **Task sink (monday)** | M | E1, Q4 | `MondayTaskSink` passes the same contract tests as the console sink. Urgent task reaches a phone in < 2 min. Approve/Reject flows back within one poll. Call counter stops at budget. |
| E8 | **Airtable sync** | M | E1, Q6 | CSV first load. Incremental pull. Wide `Bot· Retention` push. Staff override columns round-trip. A month simulation stays under 600 calls. Sync stops and alerts at budget. |
| E9 | **Metrics + funder export** | M | E8, Q5 | Numbers match a hand-computed sheet for the seed data. CSV columns match the HSA report. Small cells suppressed. |
| E10 | **Value-back features** | M | E3, E7 | Job leads by language. Pay average with the k and employer rules. Intro flow end to end with every close path; no path reveals a decline. |
| E11 | **Ops hardening** | M | E6 | LaunchAgent, heartbeat, nightly backup + a restore drill, daily digest, runbook in EN/ES, tokens rotated, a staff member restarts it unaided. |
| E12 | **Pilot** | M | all above, Q2 | One cohort (~15). Two weeks. Track consent rate, reply rate, review rate, spam flags. Go / no-go written down. |
| E13 | **SMS via Twilio** | M | E0 registration | `sms.ts` passes the channel contract tests. Android alumni reachable. STOP handled both by Twilio and by us. Then decide whether to retire the Mac. |

Critical path: E0 → E1 → E2 → E3 → (E4, E5, E6 in parallel) → E7/E8 → E11 → E12.
Cut line for the 4-hour event: E1, E3 (happy path), E5, E6, a thin E7 and E8.

## 17. Verification log (2026-11-27)

| # | Claim | Verdict | Fix made |
|---|---|---|---|
| 1 | spectrum-ts + imessage-local v12.16.0 send/receive iMessage on macOS | **OK, with caveats** | Provider wraps archived `@photon-ai/imessage-kit` v3. Needs a signed-in Apple ID, Full Disk Access, Automation; uses native `better-sqlite3` under Node. No published Apple limits; spam reports can kill the Apple ID. Archive of `photon-hq/imessage-kit` confirmed; exact date not confirmed. |
| 2 | OpenRouter free models | **Partly wrong** | All three exist. Only the primary supports strict structured outputs. Limits: 20 req/min, 50/day (1,000/day with ≥ $10 credits bought). Free endpoints may log/train. |
| 3 | AI SDK `generateObject` | **Wrong** | Deprecated; still exported in 7.0.183. Use `generateText` + `Output.object`. |
| 4 | Airtable limits | **OK + gap** | 1,000 calls/month, 5 req/s per base, 429 → wait 30 s, 10 records per write: confirmed. Missed: 1,000 **records** per base on Free. Nonprofit = 50% off Team (100,000 calls). ~600/month is realistic only with incremental pull and tasks moved out. |
| 5 | node:sqlite + schema | **OK + bugs** | Forward FK reference is fine. Partial unique index, WAL, FKs work (tested). Fixed: flag needed before Node 22.13; duplicate check-ins when `placement_id` is NULL; missing indexes; phone changes; re-placements; no-placement grads; timezone; staff overrides; outbound idempotency. |
| 6 | TS 7 / vitest 5 | **Not what is installed** | Repo pins TypeScript 6.0.3 and vitest 4.1.12; `tsc` passes. Stay there (imessage-local peer-depends on TS 5/6). `vitest run` failed with zero tests → `--passWithNoTests`. |
| 7 | Compliance | **Gaps** | Added §13: consent ask for existing alumni, natural-language opt-out, proxy status data, employer-contact consent, LLM privacy. |
| 8 | FSM + timeouts | **Timeouts OK, flow had holes** | `TIMEOUTS` match the text. Added §6a. REVIEW and intro-wait no longer hold the one conversation slot. |
| 9 | Survival | **Thin** | Added §14. SQLite on the Mac stays. |

Sources: developer.monday.com/api-reference/docs/rate-limits · /reference/notification ·
/reference/webhooks · /docs/authentication · support.airtable.com/docs/managing-api-call-limits-in-airtable ·
support.airtable.com/docs/airtable-plans · openrouter.ai/docs/api-reference/limits ·
openrouter.ai/api/v1/models · openrouter.ai/docs/guides/privacy/provider-logging ·
ai-sdk.dev/docs/ai-sdk-core/generating-structured-data · nodejs.org/docs/latest-v22.x/api/sqlite.html ·
api.github.com/repos/photon-hq/imessage-kit · govinfo.gov/content/pkg/FR-2024-03-05/html/2024-04587.htm
